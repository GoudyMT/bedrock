// Build 4 (U2): the kit's lock-serialized event log, lease file and spend breaker, in pure node:fs. Every call is synchronous,
// so a hook that cannot wait on a promise (agent-model.cjs) can use it, and every write that more than one process may make
// goes through withEventsLock: <git common>/kit-events.lock, taken with wx and holding { pid, token, at }.
// The files it keeps in the git common folder: kit-events.jsonl (rows of 512 bytes at most), kit-leases.json (15 minute leases),
// kit-spend-state.json (20 spawns per HEAD, 64 per run, $35.00 per run).
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { BUILD_STAGE_MAX_BYTES, EVENT_MAX_BYTES, MSG_MAX, activeLeases, hasSymlinkAncestor, leaseCap, recordNameOf, validateEpisodeRow, validateEvent, validateTrajectoryRow } from './contracts.mjs';
import { advanceLatchAnchor, callerProvFromEnv, normalizeEpisodeEvent, readLatchAnchor } from './memory-episodes.mjs';
import { runDirectly as runDirectlyOf } from './tool-helpers.cjs';

export const LEASE_TTL_MS = 15 * 60 * 1000;
export const LOCK_TIMEOUT_MS = 3000;
export const MAX_PER_HEAD = 20;
export const MAX_PER_RUN = 64;
export const MAX_USD_RUN = 35;
const LOCK = 'kit-events.lock';
const EVENTS = 'kit-events.jsonl';
const EVENTS_ROT = 'kit-events.1.jsonl';
const TAIL_MAX_BYTES = 512 * 1024;
const OPEN_RDONLY_NOFOLLOW = fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0);
const LEASES = 'kit-leases.json';
const SPEND = 'kit-spend-state.json';
export const TRAJECTORY_LOG = 'kit-trajectory.jsonl';
const RETRY_CODES = new Set(['EPERM', 'EACCES', 'EBUSY']);
const PRINTABLE_ASCII = /^[\x20-\x7e]*$/;
const BEST_EFFORT_TRIES = 5;
const require = createRequire(import.meta.url);
const lockCore = require('./lock-core.cjs');
// A swarm call that only reads or renames starts no agent: it costs no spawn and writes no row.
const SKIPPED_ACTIONS = new Set(['status', 'models', 'title', 'kill']);
// The sign-ins whose spend is the subscription's, not a metered bill.
const SUB_SOURCES = new Set(['sub', 'oauth-tok']);

const sleep = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
const isoNow = () => new Date().toISOString();

/**
 * Runs fn while <common>/kit-events.lock is held by this process via lock-core.cjs (kind 'events').
 *
 * Args:
 *     common: the git common folder
 *     fn: the work, sync or async
 *
 * Returns:
 *     fn's value (a promise when fn's is one)
 */
export function withEventsLock(common, fn, opts = {}) {
	const waitMs = opts && Number.isFinite(opts.waitMs) && opts.waitMs >= 0 ? opts.waitMs : LOCK_TIMEOUT_MS;
	const acquire = opts && typeof opts._withLock === 'function' ? opts._withLock : lockCore.withLock;
	const deadline = Date.now() + waitMs;
	for (let attempt = 0; ; attempt++) {
		let ran = false;
		const remaining = Math.max(0, deadline - Date.now());
		try {
			return acquire({ common, name: LOCK, kind: 'events', waitMs: remaining }, (handle) => {
				ran = true;
				return fn(handle);
			});
		} catch (e) {
			if (ran || (e && e.hookFault) || !e || !RETRY_CODES.has(e.code) || Date.now() >= deadline) throw e;
			const backoff = Math.min(100, 10 * (attempt + 1) + Math.floor(Math.random() * 15));
			sleep(Math.min(backoff, Math.max(1, deadline - Date.now())));
		}
	}
}

function appendLineWithRetry(file, line) {
	for (let i = 0; ; i++) {
		try {
			fs.appendFileSync(file, line);
			return;
		} catch (e) {
			if (!e || !RETRY_CODES.has(e.code) || i >= 10) throw e;
			sleep(15 * (i + 1));
		}
	}
}

// Writes a file whole: a temp file in the same folder, then a rename over the target, retried where Windows holds the target.
function writeAtomic(file, text) {
	const tmp = `${file}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
	fs.writeFileSync(tmp, text);
	for (let i = 0; ; i++) {
		try {
			fs.renameSync(tmp, file);
			return;
		} catch (e) {
			if (!RETRY_CODES.has(e.code) || i >= 10) {
				fs.rmSync(tmp, { force: true });
				throw e;
			}
			sleep(15 * (i + 1));
		}
	}
}

const readJsonOr = (file, empty) => {
	try {
		return JSON.parse(fs.readFileSync(file, 'utf8'));
	} catch (e) {
		if (e.code === 'ENOENT') return empty;
		throw e;
	}
};

/** Writes <common>/kit-leases.json whole (temp file, then rename). The caller holds the lock when it read the file first. */
export function writeLeases(common, obj) {
	writeAtomic(path.join(common, LEASES), `${JSON.stringify(obj)}\n`);
}

/** The lease file's content; { leases: [] } when there is none. A corrupt file throws, so a caller fails closed. */
export function readLeases(common) {
	const doc = readJsonOr(path.join(common, LEASES), { leases: [] });
	if (!doc || !Array.isArray(doc.leases)) throw new Error(`${LEASES} holds no leases list`);
	return doc;
}

const countOf = (n) => (Number.isInteger(n) && n >= 1 ? n : 1);

// Adds one spend to kit-spend-state.json under the lock, or refuses it; count is the spawns it adds (0 for a cost alone).
// tx (a subagent's transcript key) books only what its running total grew by since the last flush, and recordOverCap books
// money already spent past the run's cap instead of refusing it, so the next spawn is the one the breaker stops.
function applySpend(common, { head, usd, source, count, lifted, run, tx, flush, recordOverCap }) {
	const file = path.join(common, SPEND);
	return withEventsLock(common, () => {
		let s = readJsonOr(file, {});
		// A run is a lead session: a new session id starts the counts again, so one long-lived repo never fills the run cap.
		if (run !== undefined && s.run !== run) s = { run };
		const heads = s.heads && typeof s.heads === 'object' ? s.heads : {};
		// A call with no run (a priced cost, a caller that has no session id) keeps the run the state already holds.
		const runId = run !== undefined ? run : s.run;
		const agentUsd = s.agentUsd && typeof s.agentUsd === 'object' && !Array.isArray(s.agentUsd) ? { ...s.agentUsd } : {};
		const state = { ...(runId !== undefined ? { run: runId } : {}), runSpawns: Number(s.runSpawns) || 0, usdRun: Number(s.usdRun) || 0, apiUsdRun: Number(s.apiUsdRun) || 0, subEqUsdRun: Number(s.subEqUsdRun) || 0, heads };
		const key = String(head || 'unknown');
		const onHead = (Number(heads[key]) || 0) + count;
		let cost = Number.isFinite(usd) && usd > 0 ? usd : 0;
		if (tx !== undefined) {
			const was = Number(agentUsd[tx]) || 0;
			cost = Math.max(0, cost - was);
			// A small delta waits for the next flush, unless it is the last one or the run is at its cap.
			if (flush !== true && cost < 0.05 && state.usdRun + cost <= MAX_USD_RUN + 1e-9) return { ok: true, skipped: 'throttled' };
			agentUsd[tx] = was + cost;
		}
		if (Object.keys(agentUsd).length) state.agentUsd = agentUsd;
		if (recordOverCap === true) {
			state.usdRun += cost;
			if (SUB_SOURCES.has(source)) state.subEqUsdRun += cost;
			else state.apiUsdRun += cost;
			writeAtomic(file, `${JSON.stringify(state)}\n`);
			return { ok: true, runSpawns: state.runSpawns, usdRun: state.usdRun, ...(state.usdRun > MAX_USD_RUN + 1e-9 ? { overCap: true } : {}) };
		}
		let reason = null;
		if (onHead > MAX_PER_HEAD) reason = `${onHead} spawns on HEAD ${key.slice(0, 12)}, the limit is ${MAX_PER_HEAD} per HEAD`;
		else if (state.runSpawns + count > MAX_PER_RUN) reason = `${state.runSpawns + count} spawns in this run, the limit is ${MAX_PER_RUN} per run`;
		else if (state.usdRun + cost > MAX_USD_RUN + 1e-9) reason = `$${(state.usdRun + cost).toFixed(2)} in this run, the limit is $${MAX_USD_RUN.toFixed(2)} per run`;
		if (reason !== null && lifted !== true) return { ok: false, reason };
		heads[key] = onHead;
		state.runSpawns += count;
		state.usdRun += cost;
		if (SUB_SOURCES.has(source)) state.subEqUsdRun += cost;
		else state.apiUsdRun += cost;
		writeAtomic(file, `${JSON.stringify(state)}\n`);
		return { ok: true, spawnsOnHead: onHead, runSpawns: state.runSpawns, usdRun: state.usdRun };
	});
}

/**
 * Counts one spawn call against the run's breaker: 20 per HEAD, 64 per run and $35.00 per run, a swarm call of n agents counting n.
 * A refused call changes nothing. A swarm status, models, title or kill call starts no agent and is skipped.
 *
 * Args:
 *     common: the git common folder
 *     spawn: { head, usd, source, _kitSwarmCount, _kitSwarmAction, lifted }
 *
 * Returns:
 *     { ok: true, ... } or { ok: false, reason }
 */
export function recordSpawn(common, spawn) {
	const s = spawn || {};
	if (SKIPPED_ACTIONS.has(s._kitSwarmAction)) return { ok: true, skipped: true };
	return applySpend(common, { head: s.head, usd: Number(s.usd) || 0, source: s.source, count: countOf(s._kitSwarmCount), lifted: s.lifted, run: typeof s.run === 'string' && s.run !== '' ? s.run : undefined });
}

/**
 * Books a subagent's own spend, keyed by a hash of its transcript path, so a flush adds only what the transcript grew by since
 * the last one and no role name is ever a key. A delta under $0.05 waits unless flush is set; spend past the $35 run cap is
 * booked (overCap: true) so the next spawn is refused. It counts no spawn and never changes the lead's run.
 *
 * Args:
 *     common: the git common folder
 *     call: { tx (the subagent's transcript path), usd (its total so far), source, head, flush }
 *
 * Returns:
 *     { ok: true, ... }, { ok: true, skipped: 'throttled' } or { ok: false, reason }
 */
export function recordSubagentSpend(common, call) {
	const c = call || {};
	if (typeof c.tx !== 'string' || c.tx === '') return { ok: false, reason: 'a subagent spend names its transcript' };
	const tx = `tx:${crypto.createHash('sha256').update(c.tx).digest('hex').slice(0, 24)}`;
	return applySpend(common, { head: c.head, usd: Number(c.usd) || 0, source: c.source, count: 0, run: undefined, tx, flush: c.flush === true, recordOverCap: true });
}

/**
 * Adds the cost of a finished delegated call to the run's spend, priced by prices.cjs (its 1h-aware dollars), with no spawn counted.
 *
 * Args:
 *     common: the git common folder
 *     call: { head, model, usage, source }
 *
 * Returns:
 *     { ok, usd, ... } as recordSpawn answers, with the dollars priced
 */
export function recordDelegateCost(common, call) {
	const c = call || {};
	const prices = require('../kit-hooks/prices.cjs');
	const usd = prices.dollars(c.usage, c.model);
	const spent = applySpend(common, { head: c.head, usd, source: c.source, count: 0, run: typeof c.run === 'string' && c.run !== '' ? c.run : undefined });
	const cache = computeCacheMetrics(c.usage);
	if (cache.subHitPct !== null || cache.subCwTok !== null || usd > 0) {
		const isSub = SUB_SOURCES.has(c.source);
		emitScorecardMetrics(common, {
			kind: 'handback',
			role: c.role,
			unit: c.unit,
			buildKey: c.buildKey,
			evRef: c.evRef,
			subHitPct: cache.subHitPct,
			subCwTok: cache.subCwTok,
			...(usd > 0 ? (isSub ? { subEqUsd: Math.round(usd * 100) / 100 } : { apiUsd: Math.round(usd * 100) / 100 }) : {}),
		}, { bestEffort: true });
	}
	return { ...spent, usd };
}

const cleanTokenCount = (v) => (typeof v === 'number' && Number.isFinite(v) && v > 0 ? v : 0);
const round1 = (n) => Math.round(n * 10) / 10;
const round2 = (n) => Math.round(n * 100) / 100;
const clampPct = (n) => Math.max(0, Math.min(100, n));
const METRIC_FIELDS = Object.freeze(['subHitPct', 'subCwTok', 'tokTurn', 'callTurn', 'shChars', 'repPct', 'repN', 'repUsd', 'apiUsd', 'subEqUsd']);

/**
 * Computes prompt-cache hit percentage and cache-write tokens from a Claude-style usage object.
 * Returns { subHitPct, subCwTok } with nulls when no prompt tokens are present.
 */
export function computeCacheMetrics(usage) {
	if (!usage || typeof usage !== 'object') return { subHitPct: null, subCwTok: null };
	const input = cleanTokenCount(usage.input_tokens);
	const cacheRead = cleanTokenCount(usage.cache_read_input_tokens);
	const cacheCreation = cleanTokenCount(usage.cache_creation_input_tokens);
	const denom = input + cacheRead + cacheCreation;
	if (denom <= 0) return { subHitPct: null, subCwTok: null };
	return {
		subHitPct: round1((cacheRead / denom) * 100),
		subCwTok: Math.round(cacheCreation),
	};
}

function attachCommonMeta(row, input) {
	if (typeof input.role === 'string' && input.role.trim() !== '') row.role = input.role.replace(/[\r\n]+/g, ' ').trim().slice(0, 32);
	if (typeof input.unit === 'string' && input.unit.trim() !== '') row.unit = input.unit.replace(/[\r\n]+/g, ' ').trim().slice(0, 32);
	if (typeof input.buildKey === 'string' && input.buildKey.trim() !== '') row.buildKey = input.buildKey.replace(/[\r\n]+/g, ' ').trim().slice(0, 64);
	if (typeof input.evRef === 'string' && input.evRef.trim() !== '') row.evRef = input.evRef.replace(/[\r\n]+/g, ' ').trim().slice(0, 48);
	if (typeof input.msg === 'string' && input.msg.trim() !== '') row.msg = input.msg.replace(/[\r\n]+/g, ' ').trim().slice(0, MSG_MAX);
}

/**
 * Emits a contracts-valid ctx-knee event carrying .pct (plus tokens/limit when present).
 */
export function emitCtxKnee(common, input = {}, opts = {}) {
	const tokens = typeof input.tokens === 'number' && Number.isFinite(input.tokens) ? Math.max(0, Math.trunc(input.tokens)) : 0;
	const limit = typeof input.limit === 'number' && Number.isFinite(input.limit) ? Math.max(0, Math.trunc(input.limit)) : 0;
	const pct = typeof input.pct === 'number' && Number.isFinite(input.pct)
		? Math.trunc(clampPct(input.pct))
		: (limit > 0 ? Math.trunc(clampPct(Math.floor((tokens * 100) / limit))) : null);
	if (pct === null) return { ok: false, skipped: true, reason: 'no pct or limit provided' };
	const row = {
		kind: 'ctx-knee',
		at: input.at !== undefined ? input.at : isoNow(),
		tokens,
		limit,
		pct,
	};
	attachCommonMeta(row, input);
	while (Buffer.byteLength(JSON.stringify(row)) > EVENT_MAX_BYTES && typeof row.msg === 'string' && row.msg.length > 0) {
		row.msg = row.msg.slice(0, Math.max(0, row.msg.length - 8));
	}
	if (opts.bestEffort === true) return appendEventBestEffort(common, row, { env: opts.env, tries: opts.tries, _append: opts._append });
	return { ok: true, row: appendEvent(common, row) };
}

/**
 * Emits a compact contracts-valid event carrying whichever finite numeric Scorecard metrics are supplied
 * (subHitPct, subCwTok, tokTurn, callTurn, shChars, repPct, repN, repUsd, apiUsd, subEqUsd).
 */
export function emitScorecardMetrics(common, metrics = {}, opts = {}) {
	const m = metrics && typeof metrics === 'object' ? metrics : {};
	const kind = typeof m.kind === 'string' && m.kind.trim() !== '' ? m.kind.trim() : 'handback';
	const row = { kind, at: m.at !== undefined ? m.at : isoNow() };
	attachCommonMeta(row, m);
	let count = 0;
	for (const key of METRIC_FIELDS) {
		const raw = m[key];
		if (typeof raw !== 'number' || !Number.isFinite(raw)) continue;
		if (key === 'subHitPct' || key === 'repPct') row[key] = round1(clampPct(raw));
		else if (key === 'tokTurn' || key === 'callTurn' || key === 'repUsd' || key === 'apiUsd' || key === 'subEqUsd') row[key] = round2(Math.max(0, raw));
		else row[key] = Math.round(Math.max(0, raw));
		count += 1;
	}
	if (count === 0) return { ok: false, skipped: true, reason: 'no metrics provided' };
	if (opts.bestEffort === true) return appendEventBestEffort(common, row, { env: opts.env, tries: opts.tries, _append: opts._append });
	return { ok: true, row: appendEvent(common, row) };
}

/**
 * Appends one row to <common>/kit-events.jsonl under the lock after contracts.validateEvent passes it (a closed kind, at most
 * 512 bytes, no newline). A row that does not pass, or a log that cannot be written, throws.
 */
export function appendEvent(common, row) {
	const full = { ...row, at: row && row.at !== undefined ? row.at : isoNow() };
	const verdict = validateEvent(full);
	if (!verdict.ok) throw new Error(`event refused: ${verdict.errors.join('; ')}`);
	withEventsLock(common, () => appendLineWithRetry(path.join(common, EVENTS), `${JSON.stringify(full)}\n`));
	return full;
}

/**
 * Best-effort event writer for mechanical build-stage hooks: never throws, skips CI/test/KIT_NO_DASHBOARD=1,
 * enforces pure ASCII <= 400 B rows, and retries transient lock timeouts or Windows EPERM/EACCES/EBUSY up to 5 times.
 *
 * Args:
 *     common: the git common folder
 *     row: the event row object
 *     opts: optional { env, tries, _append }
 *
 * Returns:
 *     { ok: true, row }, { ok: false, skipped: true }, or { ok: false, reason }
 */
export function appendEventBestEffort(common, row, opts = {}) {
	try {
		const env = opts && typeof opts === 'object' && opts.env ? opts.env : process.env;
		if (env.CI || env.GITHUB_ACTIONS || env.NODE_TEST_CONTEXT || env.KIT_NO_DASHBOARD === '1') {
			return { ok: false, skipped: true };
		}
		if (typeof common !== 'string' || common === '') return { ok: false, reason: 'no common directory' };
		if (!row || typeof row !== 'object' || Array.isArray(row)) return { ok: false, reason: 'event is not an object' };
		const full = { ...row, at: row.at !== undefined ? row.at : isoNow() };
		const verdict = validateEvent(full);
		if (!verdict.ok) return { ok: false, reason: verdict.errors.join('; ') };
		const line = JSON.stringify(full);
		if (!PRINTABLE_ASCII.test(line)) return { ok: false, reason: 'event holds non-ASCII text' };
		if (Buffer.byteLength(line) > BUILD_STAGE_MAX_BYTES) return { ok: false, reason: `event exceeds ${BUILD_STAGE_MAX_BYTES} bytes` };
		const tries = opts && Number.isInteger(opts.tries) && opts.tries >= 1 ? opts.tries : BEST_EFFORT_TRIES;
		const writeFn = opts && typeof opts._append === 'function' ? opts._append : appendEvent;
		for (let i = 0; i < tries; i++) {
			try {
				const written = writeFn(common, full);
				return { ok: true, row: written };
			} catch (e) {
				if (e && e.hookFault) return { ok: false, reason: String(e.message || e.code || 'hook fault') };
				const retryable = Boolean(e && (
					RETRY_CODES.has(e.code)
					|| e.code === 'LOCK_HELD'
					|| e.code === 'ETIMEDOUT'
					|| /waited|timed?\s*out/i.test(String(e.message || ''))
				));
				if (!retryable || i + 1 >= tries) return { ok: false, reason: e ? String(e.message || e.code || 'write failed') : 'write failed' };
				sleep(20 + Math.floor(Math.random() * 101));
			}
		}
		return { ok: false, reason: 'write failed' };
	} catch (e) {
		return { ok: false, reason: e ? String(e.message || e.code || 'write failed') : 'write failed' };
	}
}

function faultErr(msg, code) {
	return Object.assign(new Error(msg), { code, hookFault: true, exitCode: 2 });
}

function matchesTailFilter(row, filter) {
	if (!filter) return true;
	if (typeof filter === 'function') return Boolean(filter(row));
	if (typeof filter === 'object') {
		if (filter.kind !== undefined && row.kind !== filter.kind) return false;
		if (filter.stream !== undefined && row.stream !== filter.stream) return false;
		if (filter.buildKey !== undefined && row.buildKey !== filter.buildKey) return false;
		return true;
	}
	return true;
}

function readSafeTailChunk(file, stopAt, offset, maxBytes) {
	if (hasSymlinkAncestor(file, stopAt)) throw faultErr(`symlink rejected: ${file}`, 'SYMLINK_REJECTED');
	let lst;
	try {
		lst = fs.lstatSync(file, { bigint: true });
	} catch (e) {
		if (e && e.code === 'ENOENT') return { rows: [], offset: 0, missing: true };
		throw e;
	}
	if (lst.isSymbolicLink() || !lst.isFile() || lst.nlink !== 1n) {
		throw faultErr(`unsafe event log: ${file}`, 'UNSAFE_FILE');
	}
	const size = Number(lst.size);
	const from = offset > size ? 0 : Math.max(0, offset);
	if (from === size) return { rows: [], offset: size, missing: false };
	let fd;
	try {
		fd = fs.openSync(file, OPEN_RDONLY_NOFOLLOW);
	} catch (e) {
		if (e && e.code === 'ENOENT') return { rows: [], offset: 0, missing: true };
		if (e && e.code === 'ELOOP') throw faultErr(`symlink rejected: ${file}`, 'SYMLINK_REJECTED');
		throw e;
	}
	let buf;
	try {
		const fst = fs.fstatSync(fd, { bigint: true });
		if (!fst.isFile() || fst.nlink !== 1n || fst.dev !== lst.dev || fst.ino !== lst.ino) {
			throw faultErr(`event log changed during open: ${file}`, 'FILE_CHANGED');
		}
		const toRead = Math.min(size - from, maxBytes);
		buf = Buffer.alloc(toRead);
		const n = fs.readSync(fd, buf, 0, toRead, from);
		buf = buf.subarray(0, n);
	} finally {
		fs.closeSync(fd);
	}
	const end = buf.lastIndexOf(0x0a) + 1;
	const rows = [];
	for (const line of buf.subarray(0, end).toString('utf8').split('\n')) {
		if (!line.trim()) continue;
		try { rows.push(JSON.parse(line)); } catch { /* a damaged line is skipped */ }
	}
	return { rows, offset: from + end, missing: false };
}

/**
 * Rotates <common>/kit-events.jsonl to kit-events.1.jsonl under withEventsLock when its size exceeds maxBytes.
 * Fails closed (exitCode 2, hookFault true) on symlink ancestors, symlinks, non-regular files, or hardlinks.
 */
export function rotateEventsIfNeeded(common, maxBytes = 256 * 1024) {
	const cap = Number.isFinite(Number(maxBytes)) && Number(maxBytes) > 0 ? Math.floor(Number(maxBytes)) : 256 * 1024;
	return withEventsLock(common, () => {
		const active = path.join(common, EVENTS);
		const rot = path.join(common, EVENTS_ROT);
		if (hasSymlinkAncestor(active, common)) throw faultErr(`symlink rejected: ${active}`, 'SYMLINK_REJECTED');
		if (hasSymlinkAncestor(rot, common)) throw faultErr(`symlink rejected: ${rot}`, 'SYMLINK_REJECTED');
		let st;
		try {
			st = fs.lstatSync(active, { bigint: true });
		} catch (e) {
			if (e && e.code === 'ENOENT') return { rotated: false };
			throw e;
		}
		if (st.isSymbolicLink() || !st.isFile() || st.nlink !== 1n) {
			throw faultErr(`unsafe event log: ${active}`, 'UNSAFE_FILE');
		}
		if (Number(st.size) <= cap) return { rotated: false };
		const prevRot = fs.lstatSync(rot, { throwIfNoEntry: false });
		if (prevRot && (prevRot.isSymbolicLink() || !prevRot.isFile() || prevRot.nlink !== 1)) {
			throw faultErr(`unsafe rotated event log: ${rot}`, 'UNSAFE_FILE');
		}
		for (let i = 0; ; i++) {
			try {
				if (fs.existsSync(rot)) fs.rmSync(rot, { force: true });
				fs.renameSync(active, rot);
				break;
			} catch (e) {
				if (!e || !RETRY_CODES.has(e.code) || i >= 6) throw e;
				sleep(10 * (i + 1));
			}
		}
		const rotSt = fs.lstatSync(rot, { bigint: true });
		const swappedOk = !rotSt.isSymbolicLink() && rotSt.isFile() && rotSt.nlink === 1n && rotSt.dev === st.dev && rotSt.ino === st.ino;
		return { rotated: true, bytes: Number(st.size), swappedOk };
	});
}

/**
 * The rows after a byte offset of kit-events.jsonl, and the offset after the last whole line read. A half-written last line
 * waits for the next read. Lock-free read using O_RDONLY|O_NOFOLLOW, lstat/fstat dev/ino + nlink===1 verification,
 * hasSymlinkAncestor check (fail-closed exitCode=2), 512 KiB per-read cap, optional .1.jsonl drainRotated, and filter.
 *
 * Args:
 *     common: the git common folder
 *     offsetOrOpts: byte offset (default 0) or options object { offset, maxBytes, drainRotated, filter }
 *     opts: optional { maxBytes, drainRotated, filter } when offsetOrOpts is a number
 *
 * Returns:
 *     { rows, offset }
 */
export function tailEvents(common, offsetOrOpts = 0, opts = {}) {
	const cfg = (offsetOrOpts && typeof offsetOrOpts === 'object') ? offsetOrOpts : (opts && typeof opts === 'object' ? opts : {});
	const rawOffset = typeof offsetOrOpts === 'number' ? offsetOrOpts : Number(cfg.offset);
	const offset = Number.isFinite(rawOffset) && rawOffset >= 0 ? Math.floor(rawOffset) : 0;
	const reqMax = Number(cfg.maxBytes);
	const maxBytes = Number.isFinite(reqMax) && reqMax > 0 ? Math.min(TAIL_MAX_BYTES, Math.floor(reqMax)) : TAIL_MAX_BYTES;
	const filter = cfg.filter || null;
	const outRows = [];
	if (cfg.drainRotated === true && offset === 0) {
		const rotRes = readSafeTailChunk(path.join(common, EVENTS_ROT), common, 0, maxBytes);
		for (const r of rotRes.rows) if (matchesTailFilter(r, filter)) outRows.push(r);
	}
	const activeRes = readSafeTailChunk(path.join(common, EVENTS), common, offset, maxBytes);
	for (const r of activeRes.rows) if (matchesTailFilter(r, filter)) outRows.push(r);
	return { rows: outRows, offset: activeRes.offset };
}

// An id kept short and newline-free, so a lease row never passes 512 bytes.
const slotText = (id) => String(id).replace(/[\r\n]+/g, ' ').slice(0, 64);
const leaseRow = (verb, slot, role, unit) => ({ kind: 'lease', at: isoNow(), role: String(role || '').slice(0, 32), unit: String(unit || '').slice(0, 32), msg: `${verb} ${slotText(slot)}`.slice(0, MSG_MAX) });

/**
 * Takes a lease slot for a role under the lock: refused (ok false) when the role's active leases are at its cap (3 test-reviewers,
 * 2 checkers, 1 e40, 3 of any other); else a 15 minute lease is written and a lease row logged.
 *
 * Args:
 *     common: the git common folder
 *     want: { id, role, unit, session, ttlMs, queuedStart }
 *
 * Returns:
 *     { ok: true, slotId } or { ok: false, reason }
 */
export function acquireSlot(common, want) {
	const w = want || {};
	return withEventsLock(common, () => {
		const now = Date.now();
		const doc = readLeases(common);
		const live = activeLeases(doc.leases, now);
		const same = live.filter((l) => l.role === w.role);
		const cap = leaseCap(w.role, w.queuedStart === true ? [...same, { role: 'checker', queuedStart: true }] : same);
		if (same.length >= cap) return { ok: false, reason: `${same.length} ${w.role} agents are running, the cap is ${cap}` };
		const slotId = String(w.id || `${w.role}-${crypto.randomBytes(4).toString('hex')}`);
		const end = now + (Number(w.ttlMs) > 0 ? Number(w.ttlMs) : LEASE_TTL_MS);
		const lease = { id: slotId, role: w.role, unit: w.unit || null, session: w.session || null, expiresAt: new Date(end).toISOString(), expiresAtMs: end, ...(w.queuedStart === true ? { queuedStart: true } : {}) };
		writeLeases(common, { leases: [...live, lease] });
		fs.appendFileSync(path.join(common, EVENTS), `${JSON.stringify(leaseRow('acquire', slotId, w.role, w.unit))}\n`);
		return { ok: true, slotId };
	});
}

/** Frees a lease slot under the lock and logs the release; the slot id is cut so the row stays within 512 bytes. */
export function releaseSlot(common, slotId) {
	return withEventsLock(common, () => {
		const doc = readLeases(common);
		const gone = doc.leases.find((l) => l && l.id === slotId);
		writeLeases(common, { leases: doc.leases.filter((l) => !(l && l.id === slotId)) });
		const row = leaseRow('release', slotId, gone && gone.role, gone && gone.unit);
		if (Buffer.byteLength(JSON.stringify(row)) <= EVENT_MAX_BYTES) fs.appendFileSync(path.join(common, EVENTS), `${JSON.stringify(row)}\n`);
		return { ok: true, released: gone !== undefined };
	});
}

export const EPISODES_LOG = 'kit-episodes.jsonl';

/**
 * #192 C2: the guard folder an episode anchor lives in: <claude home>/kit-guard/<record of the project>, the folder the red-run
 * key is kept in. The project is the one whose .git is the common folder.
 *
 * Args:
 *     common: the git common folder
 *     env: where the claude home is read from
 *
 * Returns:
 *     the folder's path (it may not exist yet)
 */
export function episodeGuardDir(common, env = process.env) {
	const top = path.basename(common) === '.git' ? path.dirname(common) : common;
	const home = env.KIT_CLAUDE_HOME || env.CLAUDE_CONFIG_DIR || path.join(process.env.USERPROFILE || process.env.HOME || '', '.claude');
	return path.join(path.resolve(home), 'kit-guard', recordNameOf(top));
}

/**
 * #192 C2 and the #194 S2 / #189 seam: appends one episode row to <common>/kit-memory/kit-episodes.jsonl under the events lock.
 * Who called is read from the caller's own shell (callerProv, or the provider session variables), never from the event, and the
 * row's epoch is held to the anchor. A missing or damaged anchor, or a folder behind a link, throws (exit 2, hookFault).
 *
 * Args:
 *     common: the git common folder
 *     ev: the event (memory-episodes.mjs lists its keys)
 *     opts: { callerProv, env, guardDir }
 *
 * Returns:
 *     { ok: true, row }, or { ok: false, reason } when the caller or the event is refused
 */
export function appendEpisode(common, ev, opts = {}) {
	const env = opts && opts.env ? opts.env : process.env;
	const prov = opts && opts.callerProv ? opts.callerProv : callerProvFromEnv(env);
	if (!prov) return { ok: false, reason: 'no provider session variable is set' };
	const guardDir = opts && opts.guardDir ? opts.guardDir : episodeGuardDir(common, env);
	const anchor = readLatchAnchor(guardDir);
	const full = { ...ev, at: ev && ev.at !== undefined ? ev.at : isoNow() };
	const res = normalizeEpisodeEvent(prov, full, { maxTrustedEpoch: anchor.epoch });
	if (!res.ok) return { ok: false, reason: res.errors.join('; ') };
	const shape = validateEpisodeRow(res.row);
	if (!shape.ok) return { ok: false, reason: shape.errors.join('; ') };
	const dir = path.join(common, 'kit-memory');
	if (hasSymlinkAncestor(dir, common)) throw Object.assign(new Error(`kit-memory is behind a link: ${dir}`), { code: 'SYMLINK_REJECTED', hookFault: true, exitCode: 2 });
	fs.mkdirSync(dir, { recursive: true });
	withEventsLock(common, () => appendLineWithRetry(path.join(dir, EPISODES_LOG), `${JSON.stringify(res.row)}\n`));
	return { ok: true, row: res.row };
}

/**
 * The episode writer for a tool that must never fail because of it (unit-close, build stage, ci-fix, phase-handoff): skips under
 * CI, tests and KIT_NO_DASHBOARD=1 like appendEventBestEffort, and returns a reason instead of throwing, a fault included.
 */
export function appendEpisodeBestEffort(common, ev, opts = {}) {
	try {
		const env = opts && opts.env ? opts.env : process.env;
		if (env.CI || env.GITHUB_ACTIONS || env.NODE_TEST_CONTEXT || env.KIT_NO_DASHBOARD === '1') return { ok: false, skipped: true };
		if (typeof common !== 'string' || common === '') return { ok: false, reason: 'no common directory' };
		return appendEpisode(common, ev, opts);
	} catch (e) {
		return { ok: false, reason: e ? String(e.message || e.code || 'write failed') : 'write failed' };
	}
}

/**
 * Creates the epoch anchor at epoch 0 on a fresh project only (no anchor and no episode log yet): the owner's install step. An
 * anchor that was there and is gone is a fault for every writer, never recreated here.
 */
export function initEpisodeAnchor(common, opts = {}) {
	const guardDir = opts && opts.guardDir ? opts.guardDir : episodeGuardDir(common, opts && opts.env ? opts.env : process.env);
	if (fs.existsSync(path.join(common, 'kit-memory', EPISODES_LOG))) return { ok: false, reason: 'episodes exist: a missing anchor is repaired by the owner, not recreated' };
	try {
		readLatchAnchor(guardDir);
		return { ok: true, created: false };
	} catch (e) {
		if (!e || e.code !== 'ANCHOR_MISSING') throw e;
	}
	advanceLatchAnchor(guardDir, 0);
	return { ok: true, created: true };
}

/**
 * Intake #141: appends one validated trajectory row to <common>/kit-trajectory.jsonl under the events lock.
 */
export function appendTrajectoryEvent(common, row) {
	const full = { ...row, at: row && row.at !== undefined ? row.at : isoNow() };
	const verdict = validateTrajectoryRow(full);
	if (!verdict.ok) throw new Error(`trajectory event refused: ${verdict.errors.join('; ')}`);
	withEventsLock(common, () => appendLineWithRetry(path.join(common, TRAJECTORY_LOG), `${JSON.stringify(full)}\n`));
	return full;
}

/**
 * Intake #141: reads trajectory rows from <common>/kit-trajectory.jsonl, skipping malformed lines and optionally
 * filtering by runId or gateId.
 */
export function readTrajectoryEvents(common, opts = {}) {
	const file = path.join(common, TRAJECTORY_LOG);
	let text;
	try {
		text = fs.readFileSync(file, 'utf8');
	} catch (e) {
		if (e.code === 'ENOENT') return { rows: [], malformed: 0 };
		throw e;
	}
	const runId = opts && typeof opts.runId === 'string' && opts.runId !== '' ? opts.runId : null;
	const gateId = opts && typeof opts.gateId === 'string' && opts.gateId !== '' ? opts.gateId : null;
	const rows = [];
	let malformed = 0;
	for (const line of text.split(/\r?\n/)) {
		if (!line.trim()) continue;
		let parsed;
		try {
			parsed = JSON.parse(line);
		} catch {
			malformed += 1;
			continue;
		}
		if (!validateTrajectoryRow(parsed).ok) {
			malformed += 1;
			continue;
		}
		if (runId !== null && parsed.runId !== runId) continue;
		if (gateId !== null && parsed.gateId !== gateId) continue;
		rows.push(parsed);
	}
	return { rows, malformed };
}

const CLI_USAGE = 'usage: node event-log.mjs append <common> <json> | tail <common> [offset] | acquire <common> <json> | release <common> <slotId> | spend <common> <json> | cost <common> <json> | episode <common> <json> | episode-init <common>';

// The command line: each verb is one export, its result printed as JSON. Exit 0 when the result is not { ok: false }, 1 when it is,
// 2 for a usage, parse or runtime error.
function cli(argv) {
	const [verb, common, arg] = argv;
	const verbs = { append: 1, tail: 1, acquire: 1, release: 1, spend: 1, cost: 1, episode: 1, 'episode-init': 1 };
	if (!verbs[verb] || !common || (verb !== 'tail' && verb !== 'episode-init' && arg === undefined)) {
		process.stderr.write(`${CLI_USAGE}\n`);
		return 2;
	}
	try {
		let out;
		if (verb === 'tail') {
			if (arg !== undefined && !/^\d+$/.test(arg)) throw new Error('the offset is a whole number of bytes');
			out = tailEvents(common, arg === undefined ? 0 : Number(arg));
		} else if (verb === 'release') out = releaseSlot(common, arg);
		else if (verb === 'episode-init') out = initEpisodeAnchor(common);
		else {
			const doc = JSON.parse(arg);
			if (doc === null || typeof doc !== 'object' || Array.isArray(doc)) throw new Error('the json argument is not an object');
			out = { append: appendEvent, acquire: acquireSlot, spend: recordSpawn, cost: recordDelegateCost, episode: appendEpisode }[verb](common, doc);
		}
		process.stdout.write(`${JSON.stringify(out)}\n`);
		return out && out.ok === false ? 1 : 0;
	} catch (e) {
		process.stderr.write(`event-log: ${verb}: ${e.message}\n`);
		return 2;
	}
}

// Run as a command, not when another file imports this one.
function runDirectly() {
	return runDirectlyOf(import.meta.url);
}

if (runDirectly()) process.exitCode = cli(process.argv.slice(2));
