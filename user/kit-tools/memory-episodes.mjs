// #192 C2 (Hindsight AI -> Bedrock): the episode row. A kit writer (unit-close, build stage, ci-fix, phase-handoff) that
// finishes a step hands this module the event it saw and WHO called it; the row that comes back is one line of printable
// ASCII, 768 bytes at most, scrubbed of anything that looks like a secret, and it names its provider and session from the
// CALLER, never from a field of the event (an event cannot say whose episode it is: no row-prov). The epoch a row carries is
// clamped to an anchor kept outside the repo (intake-192-latch.anchor.json under <claude home>/kit-guard/<record>/): it may
// be at most the anchor plus one, so a forged high epoch can never win a tie-break and a lost anchor stops the writer.
// Pure node:*, no model call, no window, no clock but the one the caller passes (NG #412..#415: no /compact, no LLM, no
// row-prov, no cross-session idle, no unfenced .git/ latch).
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { hasSymlinkAncestor } from './contracts.mjs';
import { SECRET_VALUE } from './secret-patterns.mjs';

export const EPISODE_MAX_BYTES = 768;
export const MAX_OPEN = 8;
export const IDLE_MS = 15 * 60 * 1000;
export const LATCH_ANCHOR_FILE = 'intake-192-latch.anchor.json';
export const LATCH_ANCHOR_MAX_BYTES = 256;
export const EPISODE_KINDS = Object.freeze(['unit-close', 'build-stage', 'ci-fix', 'phase-handoff', 'fence-expand', 'verify', 'round', 'hook']);

const PROVIDER_RE = /^[a-z][a-z0-9-]{1,23}$/;
const SESSION_RE = /^[A-Za-z0-9][A-Za-z0-9_.:-]{7,127}$/;
const REF_RE = /^[A-Za-z0-9._:/#@-]{1,80}$/;
const SHA_RE = /^[0-9a-f]{7,40}$/;
const PRINTABLE = /^[\x20-\x7e]*$/;
const INVISIBLE_RE = /[\p{Cf}\p{Mn}\p{Me}\u115F\u1160\u3164\uFFA0\u200B-\u200F\u202A-\u202E\u2060-\u206F\uFE00-\uFE0F\uFEFF]/gu;
// The keys an event may bring. Anything else (above all a provider or session key) is refused, not dropped: a writer that
// sends one is a writer that thinks the event decides whose episode it is.
const EVENT_KEYS = new Set(['kind', 'at', 'unit', 'head', 'base', 'stage', 'detail', 'epoch', 'files', 'attempt']);
const CALLER_ENV = [
	['CLAUDE_CODE_SESSION_ID', 'claude'],
	['ANTIGRAVITY_CONVERSATION_ID', 'antigravity'],
	['GROK_SESSION_ID', 'grok'],
	['CODEX_THREAD_ID', 'codex'],
];

export class EpisodeFault extends Error {
	constructor(message, code = 'EPISODE_FAULT') {
		super(message);
		this.name = 'EpisodeFault';
		this.code = code;
		this.exitCode = 2;
		this.hookFault = true;
	}
}

const isObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const clean = (v) => String(v ?? '').replace(INVISIBLE_RE, '').normalize('NFKC').replace(INVISIBLE_RE, '');
const sha = (text) => crypto.createHash('sha256').update(text, 'utf8').digest('hex');

/**
 * The caller of a kit writer, read from the shell the writer runs in. A provider is named by the variable its own shell sets,
 * so an event can never claim another one.
 *
 * Args:
 *     env: the environment to read (process.env by default)
 *
 * Returns:
 *     { provider, sessionId } or null when no provider's session variable is set
 */
export function callerProvFromEnv(env = process.env) {
	for (const [key, provider] of CALLER_ENV) {
		const v = env && env[key];
		if (typeof v === 'string' && SESSION_RE.test(v)) return { provider, sessionId: v };
	}
	return null;
}

/**
 * The epoch a row may carry: the row's own epoch, held to the anchor. At most the anchor plus one passes (the next epoch, once);
 * anything above is overbound and refused, never lowered, so a forged jump is seen.
 *
 * Args:
 *     epoch: the epoch an event asked for (a whole number >= 0)
 *     maxTrustedEpoch: the anchor's epoch
 *
 * Returns:
 *     { ok, epoch, status } where status is 'valid' (<= anchor), 'next' (anchor + 1) or 'overbound'
 */
export function clampEpoch(epoch, maxTrustedEpoch) {
	if (!Number.isSafeInteger(maxTrustedEpoch) || maxTrustedEpoch < 0) return { ok: false, epoch: 0, status: 'no-anchor' };
	if (!Number.isSafeInteger(epoch) || epoch < 0) return { ok: false, epoch: 0, status: 'invalid' };
	if (epoch <= maxTrustedEpoch) return { ok: true, epoch, status: 'valid' };
	if (epoch === maxTrustedEpoch + 1) return { ok: true, epoch, status: 'next' };
	return { ok: false, epoch: maxTrustedEpoch, status: 'overbound' };
}

/**
 * Reads the epoch anchor kept outside the repo. A missing, linked, hard-linked, oversized or malformed anchor throws (the writer
 * stops, exit 2): an anchor that can be deleted would be a latch that can be lifted.
 *
 * Args:
 *     guardDir: <claude home>/kit-guard/<record>
 *
 * Returns:
 *     { epoch }
 */
export function readLatchAnchor(guardDir) {
	const file = path.join(path.resolve(guardDir), LATCH_ANCHOR_FILE);
	if (hasSymlinkAncestor(file)) throw new EpisodeFault(`the epoch anchor is behind a link: ${file}`, 'ANCHOR_LINK');
	const st = fs.lstatSync(file, { throwIfNoEntry: false });
	if (!st) throw new EpisodeFault(`the epoch anchor is missing: ${file}`, 'ANCHOR_MISSING');
	if (st.isSymbolicLink() || !st.isFile() || st.nlink !== 1) throw new EpisodeFault('the epoch anchor is not a single plain file', 'ANCHOR_NOT_PLAIN');
	if (st.size > LATCH_ANCHOR_MAX_BYTES) throw new EpisodeFault('the epoch anchor is oversized', 'ANCHOR_OVERSIZE');
	let doc;
	try {
		doc = JSON.parse(fs.readFileSync(file, 'utf8'));
	} catch {
		throw new EpisodeFault('the epoch anchor is not JSON', 'ANCHOR_CORRUPT');
	}
	if (!isObject(doc) || !Number.isSafeInteger(doc.epoch) || doc.epoch < 0) throw new EpisodeFault('the epoch anchor has no epoch', 'ANCHOR_CORRUPT');
	return { epoch: doc.epoch };
}

/**
 * Raises the anchor by exactly one (never lowers it, never skips). The caller holds kit-memory-guard.lock.
 *
 * Args:
 *     guardDir: <claude home>/kit-guard/<record>
 *     toEpoch: the epoch to write, which must be the anchor plus one (0 only when no anchor exists yet)
 *
 * Returns:
 *     { epoch }
 */
export function advanceLatchAnchor(guardDir, toEpoch) {
	const dir = path.resolve(guardDir);
	if (hasSymlinkAncestor(dir)) throw new EpisodeFault('the guard folder is behind a link', 'ANCHOR_LINK');
	fs.mkdirSync(dir, { recursive: true });
	const file = path.join(dir, LATCH_ANCHOR_FILE);
	const has = fs.lstatSync(file, { throwIfNoEntry: false });
	const current = has ? readLatchAnchor(dir).epoch : -1;
	if (toEpoch !== current + 1) throw new EpisodeFault(`the anchor moves forward by one: ${current} -> ${toEpoch} is refused`, 'ANCHOR_STEP');
	const tmp = `${file}.${crypto.randomBytes(4).toString('hex')}.tmp`;
	fs.writeFileSync(tmp, JSON.stringify({ epoch: toEpoch }), { mode: 0o600 });
	fs.renameSync(tmp, file);
	return { epoch: toEpoch };
}

/**
 * One episode row from one event.
 *
 * Args:
 *     callerProv: { provider, sessionId } of the process that called the writer (callerProvFromEnv)
 *     ev: the event ({ kind, at, unit, head, base, stage, detail, epoch, files, attempt })
 *     opts: { maxTrustedEpoch } the anchor's epoch (required: no anchor, no row)
 *
 * Returns:
 *     { ok, row, errors }; row is { v, p, sk, ev, at, ep, ... } of printable ASCII, 768 bytes at most
 */
export function normalizeEpisodeEvent(callerProv, ev, { maxTrustedEpoch } = {}) {
	const errors = [];
	if (!isObject(callerProv) || !PROVIDER_RE.test(String(callerProv.provider)) || !SESSION_RE.test(String(callerProv.sessionId))) {
		return { ok: false, row: null, errors: ['the caller names no provider and session'] };
	}
	if (!isObject(ev)) return { ok: false, row: null, errors: ['the event is not an object'] };
	for (const k of Object.keys(ev)) if (!EVENT_KEYS.has(k)) errors.push(`the event key ${JSON.stringify(k)} is not an episode field`);
	if (!EPISODE_KINDS.includes(ev.kind)) errors.push('the event kind is not an episode kind');
	const atMs = typeof ev.at === 'string' && /^\d{4}-\d{2}-\d{2}T[\d:.]+Z$/.test(ev.at) ? Date.parse(ev.at) : Number.NaN;
	if (Number.isNaN(atMs)) errors.push('at is not an ISO UTC time');
	const clamp = clampEpoch(ev.epoch === undefined ? (Number.isSafeInteger(maxTrustedEpoch) ? maxTrustedEpoch : -1) : ev.epoch, maxTrustedEpoch);
	if (!clamp.ok) errors.push(`the epoch is refused (${clamp.status})`);
	const text = (key, re, max) => {
		if (ev[key] === undefined) return undefined;
		const v = clean(ev[key]).trim();
		if (v === '' || v.length > max || !re.test(v)) { errors.push(`${key} is not a short plain ${key}`); return undefined; }
		return v;
	};
	const unit = text('unit', REF_RE, 80);
	const head = text('head', SHA_RE, 40);
	const base = text('base', SHA_RE, 40);
	const stage = text('stage', REF_RE, 40);
	let detail;
	if (ev.detail !== undefined) {
		detail = clean(ev.detail).replace(/[^\x20-\x7e]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 96);
		if (SECRET_VALUE.some(([, re]) => re.test(detail))) errors.push('detail looks like a secret');
	}
	let files;
	if (ev.files !== undefined) {
		if (!Array.isArray(ev.files) || ev.files.length > 4) errors.push('files is not a list of at most 4');
		else {
			files = ev.files.map((f) => clean(f).replace(/\\/g, '/'));
			if (!files.every((f) => f !== '' && f.length <= 80 && PRINTABLE.test(f) && !f.split('/').includes('..') && !f.startsWith('/') && !f.startsWith('//'))) errors.push('a file is not a short relative path');
		}
	}
	const attempt = ev.attempt === undefined ? undefined : ev.attempt;
	if (attempt !== undefined && !(Number.isSafeInteger(attempt) && attempt >= 0 && attempt < 1000)) errors.push('attempt is not a small whole number');
	if (errors.length) return { ok: false, row: null, errors };
	const row = {
		v: 1,
		p: callerProv.provider,
		sk: sha(`${callerProv.provider}|${callerProv.sessionId}`).slice(0, 16),
		ev: ev.kind,
		at: ev.at,
		ep: clamp.epoch,
		...(unit ? { u: unit } : {}),
		...(head ? { h: head } : {}),
		...(base ? { b: base } : {}),
		...(stage ? { st: stage } : {}),
		...(attempt !== undefined ? { n: attempt } : {}),
		...(files ? { f: files } : {}),
		...(detail ? { d: detail } : {}),
	};
	const line = JSON.stringify(row);
	if (!PRINTABLE.test(line)) return { ok: false, row: null, errors: ['the row holds non-ASCII text'] };
	if (Buffer.byteLength(line, 'utf8') > EPISODE_MAX_BYTES) return { ok: false, row: null, errors: [`the row is over ${EPISODE_MAX_BYTES} bytes`] };
	return { ok: true, row, errors: [] };
}

/**
 * Folds rows into episodes: a session's rows with gaps of at most 15 minutes make one episode; a gap above that closes it
 * (idle is per session, never across sessions). An episode is keyed by its tuple (provider, session key, epoch); a newer
 * epoch in the same session abandons the older one (forward-only: a lower epoch after a higher one is dropped), and at most
 * MAX_OPEN episodes stay open (the least recently touched are abandoned first).
 *
 * Args:
 *     rows: episode rows (normalizeEpisodeEvent's), in file order
 *     opts: { now } epoch ms the open ones are judged at
 *
 * Returns:
 *     { open, closed, abandoned } lists of { key, p, sk, ep, first, last, count, units }
 */
export function foldEpisodes(rows, { now = Date.now() } = {}) {
	const open = new Map();
	const topEpoch = new Map();
	const closed = [];
	const abandoned = [];
	const finish = (list, e) => list.push({ key: e.key, p: e.p, sk: e.sk, ep: e.ep, first: e.first, last: e.last, count: e.count, units: [...e.units] });
	for (const r of Array.isArray(rows) ? rows : []) {
		if (!isObject(r) || r.v !== 1 || typeof r.p !== 'string' || typeof r.sk !== 'string' || !Number.isSafeInteger(r.ep)) continue;
		const at = Date.parse(r.at);
		if (Number.isNaN(at)) continue;
		const session = `${r.p}|${r.sk}`;
		if ((topEpoch.get(session) ?? -1) > r.ep) continue;
		topEpoch.set(session, r.ep);
		for (const [k, e] of [...open]) {
			if (`${e.p}|${e.sk}` === session && e.ep < r.ep) { finish(abandoned, e); open.delete(k); }
		}
		const key = `${session}|${r.ep}`;
		let e = open.get(key);
		if (e && at - e.lastMs > IDLE_MS) { finish(closed, e); open.delete(key); e = undefined; }
		if (!e) e = { key, p: r.p, sk: r.sk, ep: r.ep, first: r.at, firstMs: at, count: 0, units: new Set() };
		e.last = r.at;
		e.lastMs = Math.max(at, e.lastMs ?? at);
		e.count += 1;
		if (typeof r.u === 'string' && e.units.size < 16) e.units.add(r.u);
		open.set(key, e);
	}
	for (const [k, e] of [...open]) {
		if (now - e.lastMs > IDLE_MS) { finish(closed, e); open.delete(k); }
	}
	const live = [...open.values()].sort((a, b) => b.lastMs - a.lastMs);
	for (const e of live.slice(MAX_OPEN)) finish(abandoned, e);
	return { open: live.slice(0, MAX_OPEN).map((e) => ({ key: e.key, p: e.p, sk: e.sk, ep: e.ep, first: e.first, last: e.last, count: e.count, units: [...e.units] })), closed, abandoned };
}
