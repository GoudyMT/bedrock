// Unified Golden Line Cache Keeper (C3): keeper state machine, Claude --fork-session ping cap,
// 200/250K shadow ladder, C200K -> C1M routing, and fail-closed g8-golden-rollback.json latch.
// Node built-ins only; pure ASCII; ready for live caller wiring from warm.mjs.
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const MAX_CLAUDE_PINGS = 9;
export const PING_ESTIMATED_TOKENS = 50;
export const CACHE_TTL_MS = 5 * 60 * 1000;
export const CHILD_OR_CI_TTL_MS = 2 * 60 * 60 * 1000;
export const DIRTY_WORKDAY_FACTOR = 0.85;
export const COLD_RECACHE_WRITE_USD = 1.25;
export const ROLLBACK_LATCH_FILE = 'g8-golden-rollback.json';
export const G8_GOLDEN_LINE_SHADOW_BASENAME = 'g8-golden-line-shadow.jsonl';
export const LATCH_MAX_BYTES = 4096;
const G8_SHADOW_ROW_MAX = 400;

const O_NOFOLLOW = fs.constants.O_NOFOLLOW || 0;
// #214 U7: this list is the core floor. user/kit-tools/agent-markers.json (toolMarkers + sessionMarkers + ciMarkers) can only
// add to it, so a rewritten registry can never drop a marker. A registry that is a link, not a plain file, unreadable or
// not valid fails closed (agentEnv throws and the caller refuses); an absent one (a lone copy of this file) leaves the floor.
const AGENT_ENV_FLOOR = [
	'CLAUDE_CODE_SESSION_ID',
	'ANTIGRAVITY_CONVERSATION_ID',
	'ANTIGRAVITY_AGENT',
	'GROK_SESSION_ID',
	'CLAUDECODE',
	'AI_AGENT',
	'CODEX_THREAD_ID',
	'CURSOR_AGENT',
	'GEMINI_CLI',
	'CI',
	'GITHUB_ACTIONS',
	'GITLAB_CI',
	'TF_BUILD',
];
const MARKERS_FILE = 'agent-markers.json';
const MARKERS_MAX_BYTES = 4096;
const MARKER_NAME = /^[A-Za-z_][A-Za-z0-9_]{0,63}$/;
const MARKER_CLASSES = ['toolMarkers', 'sessionMarkers', 'ciMarkers'];
const MARKERS_DIR = path.dirname(fileURLToPath(import.meta.url));

function markerFileFault(file, why) {
	return new Error(`${MARKERS_FILE} cannot be trusted (${why}): ${file}`);
}

// The file beside this one first; the source repo's copy only when this file sits in the kit source repo itself, so an
// installed copy never reads outside its own folder.
function markerCandidates() {
	const near = path.join(MARKERS_DIR, MARKERS_FILE);
	const repoRoot = path.resolve(MARKERS_DIR, '..', '..');
	if (!fs.existsSync(path.join(repoRoot, 'scripts', 'kit.mjs'))) return [near];
	return [near, path.join(repoRoot, 'user', 'kit-tools', MARKERS_FILE)];
}

function loadAgentMarkers() {
	for (const file of markerCandidates()) {
		let st;
		try {
			st = fs.lstatSync(file);
		} catch (e) {
			if (e && e.code === 'ENOENT') continue;
			throw markerFileFault(file, `stat ${e && e.code}`);
		}
		if (st.isSymbolicLink() || !st.isFile()) throw markerFileFault(file, 'not a plain file');
		if (st.size > MARKERS_MAX_BYTES) throw markerFileFault(file, 'too large');
		let parsed;
		let fd = null;
		try {
			fd = fs.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0));
			if (!fs.fstatSync(fd).isFile()) throw new Error('not a plain file');
			parsed = JSON.parse(fs.readFileSync(fd, 'utf8'));
		} catch (e) {
			throw markerFileFault(file, `read ${e && (e.code || e.message)}`);
		} finally {
			if (fd !== null) try { fs.closeSync(fd); } catch { /* ignore */ }
		}
		if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw markerFileFault(file, 'not an object');
		for (const k of MARKER_CLASSES) {
			const list = parsed[k];
			if (!Array.isArray(list) || list.length > 64 || !list.every((n) => typeof n === 'string' && MARKER_NAME.test(n))) {
				throw markerFileFault(file, `bad ${k}`);
			}
		}
		return parsed;
	}
	return null;
}

// The floor plus whatever the registry adds. Throws when the registry cannot be trusted.
function agentEnv() {
	const reg = loadAgentMarkers();
	if (!reg) return AGENT_ENV_FLOOR;
	return [...new Set([...AGENT_ENV_FLOOR, ...reg.toolMarkers, ...reg.sessionMarkers, ...reg.ciMarkers])];
}

export const KEEPER_STATES = Object.freeze({
	CHILD_OR_CI: 'CHILD_OR_CI',
	DIRTY_WORKDAY: 'DIRTY_WORKDAY',
	DEAD_CUT: 'DEAD_CUT',
	ACTIVE_BURST: 'ACTIVE_BURST',
	KEY_WAKE: 'KEY_WAKE',
});

export const SHADOW_LADDER = Object.freeze({
	C1M: Object.freeze({
		family: 'C1M',
		softCap: 200000,
		hardCap: 250000,
		stopAt: 300000,
		promptCacheTtl: '5m',
		transport: 'claude-fork-ping',
		keeperEnabled: true,
	}),
	ACP: Object.freeze({
		family: 'ACP',
		softCap: 200000,
		hardCap: 250000,
		stopAt: 300000,
		promptCacheTtl: '5m',
		transport: 'acp-hooks',
		maxPings: 0,
		keeperEnabled: true,
	}),
	GAPI: Object.freeze({
		family: 'GAPI',
		softCap: 200000,
		hardCap: 250000,
		maxPass: 350000,
		stopAt: 400000,
		promptCacheTtl: '5m',
		transport: 'gapi-boot-cache',
		keeperEnabled: true,
	}),
	CDX: Object.freeze({
		family: 'CDX',
		softCap: 200000,
		hardCap: 200000,
		stopAt: 250000,
		dampingDependent: true,
		promptCacheTtl: '5m',
		transport: 'api-ram-sidecar',
		keeperEnabled: true,
	}),
	C200K: Object.freeze({
		family: 'C200K',
		noPassingCap: true,
		routeTo: 'C1M',
	}),
});

export const ROLLBACK_TARGETS = Object.freeze({
	hubs: Object.freeze({ softCap: 150000, hardCap: 185000 }),
	leads: Object.freeze({ softCap: 200000, hardCap: 235000 }),
	promptCacheTtl: '1h',
	keeperEnabled: false,
});

function isPrintableAsciiBuffer(buf) {
	for (let i = 0; i < buf.length; i += 1) {
		const b = buf[i];
		if (b >= 0x20 && b <= 0x7e) continue;
		if (b === 0x0a || b === 0x0d || b === 0x09) continue;
		return false;
	}
	return true;
}

function makeFault(message, code = 'ROLLBACK_LATCH_FAULT') {
	const err = new Error(message);
	err.code = code;
	err.exitCode = 2;
	err.hookFault = true;
	return err;
}

function cleanAscii(text, maxLen = 256) {
	return String(text || '').replace(/[^\x20-\x7e]/g, '?').slice(0, maxLen);
}

function g8ShadowCanon(v) {
	if (v === null || typeof v === 'boolean' || typeof v === 'string') return JSON.stringify(v);
	if (typeof v === 'number') return Number.isFinite(v) ? JSON.stringify(v) : 'null';
	if (Array.isArray(v)) return `[${v.map(g8ShadowCanon).join(',')}]`;
	if (v && typeof v === 'object') {
		return `{${Object.keys(v).sort().filter((k) => v[k] !== undefined).map((k) => `${JSON.stringify(k)}:${g8ShadowCanon(v[k])}`).join(',')}}`;
	}
	return 'null';
}
function ensurePlainG8ShadowDir(dir) {
	const abs = path.resolve(dir);
	const parsed = path.parse(abs);
	const parts = abs.slice(parsed.root.length).split(/[\\/]+/).filter(Boolean);
	let cur = parsed.root;
	for (const part of parts) {
		cur = path.join(cur, part);
		if (process.platform === 'darwin' && (cur === '/var' || cur === '/tmp' || cur === '/etc')) continue;
		const st = fs.lstatSync(cur, { throwIfNoEntry: false });
		if (st) {
			if (st.isSymbolicLink() || !st.isDirectory()) return false;
		} else {
			try { fs.mkdirSync(cur, { mode: 0o700 }); } catch (e) { if (!e || e.code !== 'EEXIST') throw e; }
			const post = fs.lstatSync(cur);
			if (post.isSymbolicLink() || !post.isDirectory()) return false;
		}
	}
	return true;
}
function isG8ShadowTestIsolated() {
	if (process.env.NODE_TEST_CONTEXT || process.env.KIT_TEST_ARGS || process.env.KIT_TEST_RUN === '1' || process.env.NODE_ENV === 'test' || process.env.CI) return true;
	const tmp = path.resolve(os.tmpdir()).toLowerCase();
	const cfg = String(process.env.KIT_CLAUDE_HOME || process.env.CLAUDE_CONFIG_DIR || '');
	if (cfg && path.resolve(cfg).toLowerCase().startsWith(tmp)) return true;
	return false;
}
export function emitG8GoldenLineShadow(record = {}, opts = {}) {
	let fd = null;
	try {
		const override = opts.filePath || process.env.KIT_G8_SHADOW_PATH || '';
		if (!override && isG8ShadowTestIsolated()) return { ok: true, skipped: true, hookFault: false };
		const file = override || path.join(os.homedir(), '.t3', 'scratch', G8_GOLDEN_LINE_SHADOW_BASENAME);
		if (!ensurePlainG8ShadowDir(path.dirname(file))) return { ok: false, hookFault: true, reason: 'parent_not_plain_dir' };
		const pre = fs.lstatSync(file, { throwIfNoEntry: false, bigint: true });
		if (pre && (pre.isSymbolicLink() || !pre.isFile() || pre.nlink !== 1n)) {
			return { ok: false, hookFault: true, reason: 'target_symlink_or_non_regular_or_nlink' };
		}
		const clean = {
			at: cleanAscii(record.at || new Date().toISOString(), 40),
			source: cleanAscii(record.source || 'cache-keeper', 24) || 'cache-keeper',
			family: cleanAscii(record.family || 'C1M', 16) || 'C1M',
			state: cleanAscii(record.state || 'ACTIVE_BURST', 24) || 'ACTIVE_BURST',
			ok: record.ok !== false,
			canary: Boolean(record.canary),
			rollbackActive: Boolean(record.rollbackActive),
		};
		if (Number.isFinite(Number(record.pingCount))) clean.pingCount = Math.trunc(Number(record.pingCount));
		if (Number.isFinite(Number(record.hitRate))) clean.hitRate = Number(Number(record.hitRate).toFixed(4));
		if (record.probe) clean.probe = cleanAscii(record.probe, 48);
		let row = null;
		let line = '';
		for (const cap of [48, 32, 16]) {
			const trial = { ...clean };
			for (const k of ['probe', 'source', 'state']) {
				if (typeof trial[k] === 'string' && trial[k].length > cap) trial[k] = trial[k].slice(0, cap);
			}
			const digest = crypto.createHash('sha256').update(g8ShadowCanon(trial)).digest('hex');
			row = { ...trial, rowSha256: digest };
			line = JSON.stringify(row);
			if (Buffer.byteLength(line, 'utf8') <= G8_SHADOW_ROW_MAX && /^[\x20-\x7e]+$/.test(line)) break;
			row = null;
		}
		if (!row) return { ok: false, hookFault: true, reason: 'row_exceeds_400b_or_non_ascii' };
		const flags = pre
			? (fs.constants.O_APPEND | fs.constants.O_WRONLY | O_NOFOLLOW)
			: (fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_APPEND | fs.constants.O_WRONLY | O_NOFOLLOW);
		fd = fs.openSync(file, flags, 0o600);
		const fst = fs.fstatSync(fd, { bigint: true });
		if (!fst.isFile() || fst.nlink !== 1n) return { ok: false, hookFault: true, reason: 'fstat_nlink_or_non_file' };
		if (pre && (fst.dev !== pre.dev || fst.ino !== pre.ino)) return { ok: false, hookFault: true, reason: 'fstat_dev_ino_mismatch' };
		if (!pre) {
			const post = fs.lstatSync(file, { bigint: true });
			if (post.isSymbolicLink() || post.dev !== fst.dev || post.ino !== fst.ino) return { ok: false, hookFault: true, reason: 'post_create_mismatch' };
		}
		fs.writeSync(fd, `${line}\n`, undefined, 'utf8');
		if (process.platform !== 'win32') { try { fs.chmodSync(file, 0o600); } catch { /* best-effort */ } }
		return { ok: true, hookFault: false, file, row };
	} catch (err) {
		return { ok: false, hookFault: true, reason: cleanAscii((err && err.code) || (err && err.message) || 'write_error', 64) };
	} finally {
		if (fd !== null) { try { fs.closeSync(fd); } catch { /* ignore */ } }
	}
}

// Fail-closed reader for <git-common>/g8-golden-rollback.json.
export function readRollbackLatch(commonDir) {
	if (!commonDir || typeof commonDir !== 'string') {
		return { active: false, present: false };
	}
	const latchPath = path.join(commonDir, ROLLBACK_LATCH_FILE);
	let st;
	try {
		st = fs.lstatSync(latchPath);
	} catch (e) {
		if (e && e.code === 'ENOENT') return { active: false, present: false };
		return { active: true, present: true, exitCode: 2, hookFault: true, reason: 'stat_error', targets: ROLLBACK_TARGETS };
	}

	if (st.isSymbolicLink() || !st.isFile()) {
		return {
			active: true,
			present: true,
			exitCode: 2,
			hookFault: true,
			reason: 'symlink_or_non_file',
			targets: ROLLBACK_TARGETS,
		};
	}

	if (st.size > LATCH_MAX_BYTES) {
		return { active: true, present: true, reason: 'size_exceeded', targets: ROLLBACK_TARGETS };
	}

	let fd;
	try {
		fd = fs.openSync(latchPath, fs.constants.O_RDONLY | O_NOFOLLOW);
		const buf = fs.readFileSync(fd);
		if (buf.length > LATCH_MAX_BYTES) {
			return { active: true, present: true, reason: 'size_exceeded', targets: ROLLBACK_TARGETS };
		}
		if (!isPrintableAsciiBuffer(buf)) {
			return { active: true, present: true, reason: 'non_ascii', targets: ROLLBACK_TARGETS };
		}
		const doc = JSON.parse(buf.toString('utf8'));
		if (!doc || typeof doc !== 'object' || typeof doc.active !== 'boolean') {
			return { active: true, present: true, reason: 'corrupt_json', targets: ROLLBACK_TARGETS };
		}
		if (!doc.active) {
			return { active: false, present: true, reason: cleanAscii(doc.reason || ''), at: cleanAscii(doc.at || '', 64) };
		}
		return {
			active: true,
			present: true,
			reason: cleanAscii(doc.reason || 'rollback_active'),
			at: cleanAscii(doc.at || ''),
			targets: ROLLBACK_TARGETS,
		};
	} catch (e) {
		if (e && e.code === 'ELOOP') {
			return {
				active: true,
				present: true,
				exitCode: 2,
				hookFault: true,
				reason: 'symlink_or_non_file',
				targets: ROLLBACK_TARGETS,
			};
		}
		// A parse failure is a corrupt latch (active); an open or read failure is a hook fault (exit 2).
		if (e instanceof SyntaxError) return { active: true, present: true, reason: 'corrupt_json', targets: ROLLBACK_TARGETS };
		return { active: true, present: true, exitCode: 2, hookFault: true, reason: 'read_error', targets: ROLLBACK_TARGETS };
	} finally {
		if (fd !== undefined) {
			try { fs.closeSync(fd); } catch { /* ignore */ }
		}
	}
}

// Trip the rollback latch atomically (pure ASCII, <= 4096 B, 0o600, symlink refusal).
export function tripRollbackLatch({ commonDir, reason = 'manual_trip', at = new Date().toISOString() } = {}) {
	if (!commonDir || typeof commonDir !== 'string') {
		throw new Error('commonDir is required');
	}
	const latchPath = path.join(commonDir, ROLLBACK_LATCH_FILE);
	try {
		const st = fs.lstatSync(latchPath);
		if (st.isSymbolicLink() || !st.isFile()) {
			throw makeFault('rollback latch target is a symlink or non-file');
		}
	} catch (e) {
		if (!e || e.code !== 'ENOENT') throw e;
	}

	const payload = JSON.stringify({
		active: true,
		reason: cleanAscii(reason, 512),
		at: cleanAscii(at, 64),
	}) + '\n';
	const buf = Buffer.from(payload, 'utf8');
	if (buf.length > LATCH_MAX_BYTES || !isPrintableAsciiBuffer(buf)) {
		throw new Error('rollback latch payload exceeds bounds or contains non-ASCII');
	}

	const tmpPath = `${latchPath}.${process.pid}.${Date.now()}.tmp`;
	const fd = fs.openSync(tmpPath, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | O_NOFOLLOW, 0o600);
	try {
		fs.writeSync(fd, buf);
	} finally {
		fs.closeSync(fd);
	}
	try {
		fs.renameSync(tmpPath, latchPath);
	} catch (e) {
		try { fs.unlinkSync(tmpPath); } catch { /* ignore */ }
		throw e;
	}
	return { ok: true, path: latchPath };
}

// Owner local-TTY-only latch reset.
export function resetRollbackLatch({ commonDir, env = process.env, isTTY = Boolean(process.stdin && process.stdin.isTTY && process.stdout && process.stdout.isTTY) } = {}) {
	if (!commonDir || typeof commonDir !== 'string') {
		return { ok: false, reason: 'missing_common_dir' };
	}
	if (!isTTY) {
		return { ok: false, reason: 'tty_required' };
	}
	let markers;
	try {
		markers = agentEnv();
	} catch (e) {
		return { ok: false, exitCode: 2, hookFault: true, reason: `agent_markers_untrusted:${e.message}` };
	}
	for (const k of markers) {
		if (env && env[k]) {
			return { ok: false, reason: `agent_or_ci_env:${k}` };
		}
	}
	const latchPath = path.join(commonDir, ROLLBACK_LATCH_FILE);
	let st;
	try {
		st = fs.lstatSync(latchPath);
	} catch (e) {
		if (e && e.code === 'ENOENT') return { ok: true, existed: false };
		return { ok: false, exitCode: 2, hookFault: true, reason: 'stat_error' };
	}
	if (st.isSymbolicLink() || !st.isFile()) {
		return { ok: false, exitCode: 2, hookFault: true, reason: 'symlink_or_non_file' };
	}
	fs.unlinkSync(latchPath);
	return { ok: true, existed: true };
}

// Resolve effective policy for a model family, honoring rollback latch if active.
export function resolveFamilyPolicy(family, { commonDir = null, rollback = null } = {}) {
	const latch = rollback !== null ? rollback : (commonDir ? readRollbackLatch(commonDir) : { active: false });
	if (latch && latch.active) {
		return {
			family: cleanAscii(family || 'C1M'),
			rollbackActive: true,
			exitCode: latch.exitCode,
			hookFault: latch.hookFault,
			hubs: { ...ROLLBACK_TARGETS.hubs },
			leads: { ...ROLLBACK_TARGETS.leads },
			softCap: ROLLBACK_TARGETS.leads.softCap,
			hardCap: ROLLBACK_TARGETS.leads.hardCap,
			promptCacheTtl: ROLLBACK_TARGETS.promptCacheTtl,
			keeperEnabled: false,
		};
	}

	const key = String(family || 'C1M').toUpperCase();
	const entry = Object.prototype.hasOwnProperty.call(SHADOW_LADDER, key)
		? SHADOW_LADDER[key]
		: SHADOW_LADDER.C1M;
	if (entry.routeTo && Object.prototype.hasOwnProperty.call(SHADOW_LADDER, entry.routeTo)) {
		const target = SHADOW_LADDER[entry.routeTo];
		return {
			...target,
			routedFrom: entry.family,
			routeTo: entry.routeTo,
			noPassingCap: Boolean(entry.noPassingCap),
			rollbackActive: false,
		};
	}
	return { ...entry, rollbackActive: false };
}

// Build Claude --fork-session keep-warm ping CLI arguments (never in-thread pings).
export function buildForkPingArgs({ sessionId, model = '', effort = 'low' } = {}) {
	if (!sessionId || typeof sessionId !== 'string') {
		throw new Error('sessionId is required for --fork-session ping');
	}
	const args = ['--fork-session', '--resume', cleanAscii(sessionId, 128), '-p', 'ping'];
	if (model) args.push('--model', cleanAscii(model, 64));
	if (effort) args.push('--effort', cleanAscii(effort, 16));
	return args;
}

export class CacheKeeper {
	constructor({
		sessionId = '',
		family = 'C1M',
		commonDir = null,
		rollback = null,
		maxPings = MAX_CLAUDE_PINGS,
		minPingIntervalMs = 3 * 60 * 1000,
		bufferBytes = 64,
	} = {}) {
		this.sessionId = cleanAscii(sessionId, 128);
		this.family = String(family || 'C1M').toUpperCase();
		this.commonDir = commonDir;
		this.rollback = rollback;
		const pol = resolveFamilyPolicy(this.family, { rollback: { active: false } });
		const familyMax = Number.isInteger(pol.maxPings) ? pol.maxPings : MAX_CLAUDE_PINGS;
		const reqMax = Number.isFinite(Number(maxPings)) ? Number(maxPings) : MAX_CLAUDE_PINGS;
		this.maxPings = Math.min(MAX_CLAUDE_PINGS, familyMax, Math.max(0, reqMax));
		this.minPingIntervalMs = Math.max(0, Number(minPingIntervalMs) || 0);
		this.state = KEEPER_STATES.ACTIVE_BURST;
		this.pingCount = 0;
		this.lastCacheWarmMs = 0;
		this.lastHitRate = null;
		this.horizonMs = 0;
		this.horizonStartMs = null;
		this.buffer = new Uint8Array(Math.max(1, Number(bufferBytes) || 64));
	}

	classifyState({ isDeadCut = false, isActiveBurst = false, isChildOrCi = false, isDirtyWorkday = false, breakEvenMs = 0, nowMs = null } = {}) {
		if (isDeadCut) {
			this.state = KEEPER_STATES.DEAD_CUT;
			this.horizonMs = 0;
			this.horizonStartMs = null;
			return { state: this.state, horizonMs: 0, maxPings: 0 };
		}
		if (isActiveBurst) {
			this.state = KEEPER_STATES.ACTIVE_BURST;
			this.horizonMs = 0;
			this.horizonStartMs = null;
			return { state: this.state, horizonMs: 0, maxPings: 0 };
		}
		if (isChildOrCi) {
			this.state = KEEPER_STATES.CHILD_OR_CI;
			this.horizonMs = CHILD_OR_CI_TTL_MS;
			this.horizonStartMs = Number.isFinite(nowMs) ? nowMs : null;
			return { state: this.state, horizonMs: this.horizonMs, maxPings: this.maxPings };
		}
		if (isDirtyWorkday) {
			this.state = KEEPER_STATES.DIRTY_WORKDAY;
			const be = Math.max(0, Number(breakEvenMs) || 0);
			this.horizonMs = Math.round(DIRTY_WORKDAY_FACTOR * be);
			this.horizonStartMs = Number.isFinite(nowMs) ? nowMs : null;
			return { state: this.state, horizonMs: this.horizonMs, maxPings: this.maxPings };
		}
		this.state = KEEPER_STATES.ACTIVE_BURST;
		this.horizonMs = 0;
		this.horizonStartMs = null;
		return { state: this.state, horizonMs: 0, maxPings: 0 };
	}

	deadCut() {
		this.state = KEEPER_STATES.DEAD_CUT;
		this.buffer.fill(0);
		return {
			state: KEEPER_STATES.DEAD_CUT,
			durationMs: 0,
			costUsd: 0,
			bufferZeroed: true,
		};
	}

	keyWake({ snapshot = null, nowMs = Date.now() } = {}) {
		if (!snapshot || typeof snapshot !== 'object' || !Number.isFinite(snapshot.lastCacheWarmMs)) {
			return { ok: false, state: KEEPER_STATES.KEY_WAKE, reason: 'missing_snapshot' };
		}
		this.state = KEEPER_STATES.KEY_WAKE;
		const elapsedFromWarmMs = Math.max(0, nowMs - snapshot.lastCacheWarmMs);
		const coldReCache = elapsedFromWarmMs > CACHE_TTL_MS;
		return {
			ok: true,
			state: KEEPER_STATES.KEY_WAKE,
			elapsedFromWarmMs,
			coldReCache,
			writeCostUsd: coldReCache ? COLD_RECACHE_WRITE_USD : 0,
		};
	}

	planPing({ nowMs = Date.now(), state = this.state, commonDir = this.commonDir, rollback = this.rollback, requireCommonDir = false, model = '', effort = 'low' } = {}) {
		if (requireCommonDir && !commonDir && rollback === null) {
			return { allow: false, pings: 0, reason: 'no_common_dir' };
		}
		const policy = resolveFamilyPolicy(this.family, { commonDir, rollback });
		if (policy.rollbackActive || !policy.keeperEnabled) {
			return {
				allow: false,
				pings: 0,
				reason: 'rollback_active',
				rollback: ROLLBACK_TARGETS,
				exitCode: policy.exitCode,
				hookFault: policy.hookFault,
			};
		}

		if (policy.transport !== 'claude-fork-ping') {
			return {
				allow: false,
				pings: 0,
				reason: 'transport_not_claude',
				transport: policy.transport,
			};
		}

		if (state === KEEPER_STATES.DEAD_CUT) {
			const cut = this.deadCut();
			return { allow: false, pings: 0, costUsd: 0, reason: 'dead_cut', cut };
		}

		if (state === KEEPER_STATES.ACTIVE_BURST) {
			return { allow: false, pings: 0, reason: 'active_burst' };
		}

		if (state === KEEPER_STATES.KEY_WAKE) {
			return { allow: false, pings: 0, reason: 'key_wake' };
		}

		if (this.horizonMs > 0) {
			if (this.horizonStartMs === null) {
				this.horizonStartMs = nowMs;
			} else if (nowMs - this.horizonStartMs >= this.horizonMs) {
				return {
					allow: false,
					pings: 0,
					reason: 'horizon_elapsed',
					elapsedMs: nowMs - this.horizonStartMs,
					horizonMs: this.horizonMs,
				};
			}
		}

		if (this.pingCount >= this.maxPings) {
			return { allow: false, pings: 0, reason: 'max_pings_reached', pingCount: this.pingCount };
		}

		if (this.lastCacheWarmMs > 0 && nowMs - this.lastCacheWarmMs < this.minPingIntervalMs) {
			return { allow: false, pings: 0, reason: 'within_warm_window' };
		}

		return {
			allow: true,
			estimatedTokens: PING_ESTIMATED_TOKENS,
			pingNumber: this.pingCount + 1,
			transport: policy.transport,
			args: buildForkPingArgs({ sessionId: this.sessionId || 'session', model, effort }),
		};
	}

	recordPing({ nowMs = Date.now(), cacheHitRate = null, shadowLogPath = '' } = {}) {
		this.pingCount += 1;
		this.lastCacheWarmMs = nowMs;
		if (Number.isFinite(cacheHitRate)) this.lastHitRate = cacheHitRate;
		try {
			emitG8GoldenLineShadow({
				source: 'cache-keeper',
				family: this.family,
				state: this.state,
				pingCount: this.pingCount,
				hitRate: Number.isFinite(cacheHitRate) ? cacheHitRate : undefined,
				ok: true,
				canary: false,
				rollbackActive: false,
			}, shadowLogPath ? { filePath: shadowLogPath } : {});
		} catch { /* fail-open shadow telemetry */ }
		return {
			pingCount: this.pingCount,
			lastCacheWarmMs: this.lastCacheWarmMs,
			lastHitRate: this.lastHitRate,
		};
	}
}
