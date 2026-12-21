#!/usr/bin/env node
// Warm-lane controller: bounded active lanes (<=4), all-or-none file locks, race-free temp-write + linkSync lock
// with UUID ownership, creation grace window, monotonic disk epoch counter, interface-freeze flush requiring fresh
// checker review, signed single-use rotate-capsule receipts (<=4096 B), commit-msg verifier, and fail-closed rollback
// latch (<git-common>/evt-0401-rollback.json). Pure ASCII, Node built-ins only.
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { readRedRunKey } from './contracts.mjs';
import safeSpawn from './safe-spawn.cjs';
import { verifyTwoPhaseRedReceipt } from './unit-check.mjs';

export const MAX_LANES = 4;
export const MAX_LOOKAHEAD = 1;
export const STATE_MAX_BYTES = 16384;
export const CAPSULE_MAX_BYTES = 4096;
export const LATCH_MAX_BYTES = 4096;
export const RECEIPT_TTL_MS = 30 * 60 * 1000;
export const MAX_UNUSED_RECEIPTS = 8;
export const LATCH_FILE = 'evt-0401-rollback.json';
export const EVT_0401_SHADOW_BASENAME = 'evt-0401-warm-lane-shadow.jsonl';
export const STATE_FILE = 'kit-lane-state.json';
export const LOCK_FILE = 'kit-lane-state.lock';
export const DEFAULT_LOCK_GRACE_MS = 1500;
export const DEFAULT_LOCK_STALE_MS = 15000;
const EVT_0401_SHADOW_ROW_MAX = 400;

const O_NOFOLLOW = fs.constants.O_NOFOLLOW || 0;
const RETRY_CODES = new Set(['EEXIST', 'EPERM', 'EACCES', 'EBUSY']);
const LINK_FALLBACK_CODES = new Set(['EXDEV', 'ENOTSUP', 'ENOSYS']);
const SHA64_RE = /^[0-9a-f]{64}$/;
const SHA40_RE = /^[0-9a-f]{40}$/i;
const LANE_ID_RE = /^[A-Za-z0-9._-]{1,32}$/;
const CHECKER_ROLE_RE = /^(?:checker|test-reviewer)$/i;
const AGENT_ENV = [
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

const SLEEP_BUF = new Int32Array(new SharedArrayBuffer(4));
function sleepMs(ms) {
	if (ms > 0) Atomics.wait(SLEEP_BUF, 0, 0, ms);
}

function makeFault(message, code = 'LANE_SYMLINK_FAULT') {
	const err = new Error(message);
	err.code = code;
	err.exitCode = 2;
	err.hookFault = true;
	return err;
}

function makeCodeError(message, code) {
	const err = new Error(message);
	err.code = code;
	return err;
}

function isPrintableAsciiBuffer(buf) {
	for (let i = 0; i < buf.length; i += 1) {
		const b = buf[i];
		if (b >= 0x20 && b <= 0x7e) continue;
		if (b === 0x0a || b === 0x0d || b === 0x09) continue;
		return false;
	}
	return true;
}

function cleanAscii(text, maxLen = 256) {
	return String(text || '').replace(/[^\x20-\x7e]/g, '?').slice(0, maxLen);
}

function evt0401ShadowCanon(v) {
	if (v === null || typeof v === 'boolean' || typeof v === 'string') return JSON.stringify(v);
	if (typeof v === 'number') return Number.isFinite(v) ? JSON.stringify(v) : 'null';
	if (Array.isArray(v)) return `[${v.map(evt0401ShadowCanon).join(',')}]`;
	if (v && typeof v === 'object') {
		return `{${Object.keys(v).sort().filter((k) => v[k] !== undefined).map((k) => `${JSON.stringify(k)}:${evt0401ShadowCanon(v[k])}`).join(',')}}`;
	}
	return 'null';
}
function ensurePlainEvt0401ShadowDir(dir) {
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
function isEvt0401ShadowTestIsolated() {
	if (process.env.NODE_TEST_CONTEXT || process.env.KIT_TEST_ARGS || process.env.KIT_TEST_RUN === '1' || process.env.NODE_ENV === 'test' || process.env.CI) return true;
	const tmp = path.resolve(os.tmpdir()).toLowerCase();
	const cfg = String(process.env.KIT_CLAUDE_HOME || process.env.CLAUDE_CONFIG_DIR || '');
	if (cfg && path.resolve(cfg).toLowerCase().startsWith(tmp)) return true;
	return false;
}
export function emitEvt0401Shadow(record = {}, opts = {}) {
	let fd = null;
	try {
		const override = opts.filePath || process.env.KIT_EVT_0401_SHADOW_PATH || '';
		if (!override && isEvt0401ShadowTestIsolated()) return { ok: true, skipped: true, hookFault: false };
		const file = override || path.join(os.homedir(), '.t3', 'scratch', EVT_0401_SHADOW_BASENAME);
		if (!ensurePlainEvt0401ShadowDir(path.dirname(file))) return { ok: false, hookFault: true, reason: 'parent_not_plain_dir' };
		const pre = fs.lstatSync(file, { throwIfNoEntry: false, bigint: true });
		if (pre && (pre.isSymbolicLink() || !pre.isFile() || pre.nlink !== 1n)) {
			return { ok: false, hookFault: true, reason: 'target_symlink_or_non_regular_or_nlink' };
		}
		const clean = {
			at: cleanAscii(record.at || new Date().toISOString(), 40),
			source: cleanAscii(record.source || 'lane-ctl', 24) || 'lane-ctl',
			op: cleanAscii(record.op || 'unknown', 24) || 'unknown',
			ok: record.ok !== false,
			canary: Boolean(record.canary),
			hookFault: Boolean(record.hookFault),
		};
		if (record.lane) clean.lane = cleanAscii(record.lane, 32);
		if (record.role) clean.role = cleanAscii(record.role, 32);
		if (record.probe) clean.probe = cleanAscii(record.probe, 48);
		let row = null;
		let line = '';
		for (const cap of [48, 32, 16]) {
			const trial = { ...clean };
			for (const k of ['probe', 'lane', 'role', 'op', 'source']) {
				if (typeof trial[k] === 'string' && trial[k].length > cap) trial[k] = trial[k].slice(0, cap);
			}
			const digest = crypto.createHash('sha256').update(evt0401ShadowCanon(trial)).digest('hex');
			row = { ...trial, rowSha256: digest };
			line = JSON.stringify(row);
			if (Buffer.byteLength(line, 'utf8') <= EVT_0401_SHADOW_ROW_MAX && /^[\x20-\x7e]+$/.test(line)) break;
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

function normRelPath(p) {
	const raw = String(p || '').trim().replace(/\\/g, '/').replace(/^(\.\/)+/, '');
	return process.platform === 'win32' ? raw.toLowerCase() : raw;
}

function lstatOrNull(file) {
	try {
		return fs.lstatSync(file);
	} catch (e) {
		if (e && e.code === 'ENOENT') return null;
		throw e;
	}
}

function readRegularFileSafe(file, maxBytes) {
	let st;
	try {
		st = fs.lstatSync(file);
	} catch (e) {
		if (e && e.code === 'ENOENT') return { missing: true };
		return { error: e };
	}
	if (st.isSymbolicLink()) return { symlink: true, stat: st };
	if (st.isDirectory()) return { directory: true, stat: st };
	if (!st.isFile()) return { nonFile: true, stat: st };
	if (st.size > maxBytes) return { oversize: true, stat: st };
	let fd;
	try {
		fd = fs.openSync(file, fs.constants.O_RDONLY | O_NOFOLLOW);
		const fst = fs.fstatSync(fd);
		if (!fst.isFile()) return { nonFile: true, stat: fst };
		if (fst.size > maxBytes) return { oversize: true, stat: fst };
		const buf = fs.readFileSync(fd);
		return { buf, stat: fst };
	} catch (e) {
		if (e && e.code === 'ENOENT') return { missing: true };
		if (e && e.code === 'ELOOP') return { symlink: true };
		return { error: e };
	} finally {
		if (fd !== undefined) {
			try { fs.closeSync(fd); } catch { /* ignore */ }
		}
	}
}

function pidAlive(pid) {
	if (!Number.isInteger(pid) || pid <= 0) return false;
	try {
		process.kill(pid, 0);
		return true;
	} catch (e) {
		return Boolean(e && e.code === 'EPERM');
	}
}

// Fail-closed reader for <git-common>/evt-0401-rollback.json.
export function readRollbackLatch(commonDir) {
	if (!commonDir || typeof commonDir !== 'string') {
		return { active: false, present: false };
	}
	const file = path.join(commonDir, LATCH_FILE);
	const res = readRegularFileSafe(file, LATCH_MAX_BYTES);
	if (res.missing) return { active: false, present: false };
	if (res.symlink || res.directory || res.nonFile) {
		return { active: true, present: true, exitCode: 2, hookFault: true, reason: 'symlink_or_non_file' };
	}
	if (res.oversize) return { active: true, present: true, reason: 'size_exceeded' };
	if (res.error) return { active: true, present: true, exitCode: 2, hookFault: true, reason: 'read_error' };
	if (!isPrintableAsciiBuffer(res.buf)) return { active: true, present: true, reason: 'non_ascii' };
	let doc;
	try {
		doc = JSON.parse(res.buf.toString('utf8'));
	} catch {
		return { active: true, present: true, reason: 'corrupt_json' };
	}
	if (!doc || typeof doc !== 'object' || Array.isArray(doc) || typeof doc.active !== 'boolean') {
		return { active: true, present: true, reason: 'corrupt_json' };
	}
	if (!doc.active) {
		return { active: false, present: true, reason: cleanAscii(doc.reason || ''), at: cleanAscii(doc.at || '') };
	}
	return { active: true, present: true, reason: cleanAscii(doc.reason || 'rollback_active'), at: cleanAscii(doc.at || '') };
}

export function tripRollbackLatch({ commonDir, reason = 'manual_trip', at = new Date().toISOString() } = {}) {
	if (!commonDir || typeof commonDir !== 'string') {
		throw new Error('commonDir is required');
	}
	const file = path.join(commonDir, LATCH_FILE);
	const existing = lstatOrNull(file);
	if (existing && (existing.isSymbolicLink() || !existing.isFile())) {
		throw makeFault('rollback latch target is a symlink or non-file');
	}
	const payload = `${JSON.stringify({ active: true, reason: cleanAscii(reason, 512), at: cleanAscii(at, 64) })}\n`;
	const buf = Buffer.from(payload, 'utf8');
	if (buf.length > LATCH_MAX_BYTES || !isPrintableAsciiBuffer(buf)) {
		throw new Error('rollback latch payload exceeds bounds or contains non-ASCII');
	}
	const tmp = `${file}.${process.pid}.${crypto.randomBytes(6).toString('hex')}.tmp`;
	const fd = fs.openSync(tmp, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | O_NOFOLLOW, 0o600);
	try {
		fs.writeSync(fd, buf);
	} finally {
		fs.closeSync(fd);
	}
	try {
		fs.renameSync(tmp, file);
	} catch (e) {
		try { fs.unlinkSync(tmp); } catch { /* ignore */ }
		throw e;
	}
	return { ok: true, path: file };
}

export function resetRollbackLatch({ commonDir, env = process.env, isTTY = Boolean(process.stdin && process.stdin.isTTY && process.stdout && process.stdout.isTTY) } = {}) {
	if (!commonDir || typeof commonDir !== 'string') return { ok: false, reason: 'missing_common_dir' };
	if (isTTY !== true) return { ok: false, reason: 'tty_required' };
	for (const k of AGENT_ENV) {
		if (env && env[k]) return { ok: false, reason: `agent_or_ci_env:${k}` };
	}
	const file = path.join(commonDir, LATCH_FILE);
	const st = lstatOrNull(file);
	if (!st) return { ok: true, existed: false };
	if (st.isSymbolicLink() || !st.isFile()) {
		return { ok: false, exitCode: 2, hookFault: true, reason: 'symlink_or_non_file' };
	}
	fs.unlinkSync(file);
	return { ok: true, existed: true };
}

function inspectLaneLock(lockPath, nowMs, graceMs, staleMs) {
	const res = readRegularFileSafe(lockPath, 1024);
	if (res.missing) return { missing: true, stale: false };
	if (res.symlink || res.directory || res.nonFile) {
		throw makeFault(`symlink or non-file at lane lock: ${path.basename(lockPath)}`);
	}
	if (res.oversize || res.error || !res.buf || !isPrintableAsciiBuffer(res.buf)) {
		const age = nowMs - (res.stat ? res.stat.mtimeMs : nowMs);
		return { missing: false, stale: age > Math.max(graceMs, staleMs), stat: res.stat };
	}
	let doc;
	try {
		doc = JSON.parse(res.buf.toString('utf8'));
	} catch {
		const age = nowMs - res.stat.mtimeMs;
		return { missing: false, stale: age > Math.max(graceMs, staleMs), stat: res.stat };
	}
	const createdAtMs = Number.isFinite(Number(doc && doc.createdAtMs)) ? Number(doc.createdAtMs) : res.stat.mtimeMs;
	const age = Math.max(0, nowMs - createdAtMs);
	// Creation grace window protects a newly created lock against premature stale reclaim.
	if (age < graceMs) {
		return { missing: false, stale: false, inGrace: true, stat: res.stat, doc };
	}
	const alive = pidAlive(doc && doc.pid);
	const stale = !alive ? age >= staleMs : age > Math.max(staleMs * 4, 60000);
	return { missing: false, stale, inGrace: false, stat: res.stat, doc };
}

function releaseLaneLockVerified(lockPath, uuid, dev, ino) {
	const res = readRegularFileSafe(lockPath, 1024);
	if (res.missing) return { released: false, code: 'LANE_LOCK_FENCE_LOST' };
	if (res.symlink || res.directory || res.nonFile) {
		throw makeFault(`symlink or non-file at lane lock: ${path.basename(lockPath)}`);
	}
	if (!res.buf || !res.stat) return { released: false, code: 'LANE_LOCK_FENCE_LOST' };
	let doc;
	try {
		doc = JSON.parse(res.buf.toString('utf8'));
	} catch {
		return { released: false, code: 'LANE_LOCK_FENCE_LOST' };
	}
	if (!doc || doc.uuid !== uuid) {
		return { released: false, code: 'LANE_LOCK_FENCE_LOST' };
	}
	if (dev !== undefined && ino !== undefined && (res.stat.dev !== dev || res.stat.ino !== ino)) {
		return { released: false, code: 'LANE_LOCK_FENCE_LOST' };
	}
	const relPath = `${lockPath}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.rel`;
	try {
		fs.renameSync(lockPath, relPath);
	} catch (e) {
		if (e && e.code === 'ENOENT') return { released: false, code: 'LANE_LOCK_FENCE_LOST' };
		throw e;
	}
	const post = readRegularFileSafe(relPath, 1024);
	let postDoc = null;
	try { postDoc = post.buf ? JSON.parse(post.buf.toString('utf8')) : null; } catch { postDoc = null; }
	if (!postDoc || postDoc.uuid !== uuid) {
		// Put the other holder's lock back without clobbering: link fails with EEXIST when a newer lock already took the path.
		let restored = false;
		try { fs.linkSync(relPath, lockPath); restored = true; } catch (e) { restored = !!e && e.code === 'EEXIST'; }
		// Drop the side copy only once the path holds a lock again; otherwise leave it for the stale sweep.
		if (restored) { try { fs.unlinkSync(relPath); } catch { /* best-effort */ } }
		return { released: false, code: 'LANE_LOCK_FENCE_LOST' };
	}
	try { fs.unlinkSync(relPath); } catch { /* best-effort */ }
	return { released: true };
}

// Race-free temp-write + linkSync lock with UUID, creation grace window, and deterministic interleaving hooks.
export function acquireLaneLock(commonDir, {
	waitMs = 3000,
	graceMs = DEFAULT_LOCK_GRACE_MS,
	staleMs = DEFAULT_LOCK_STALE_MS,
	now = () => Date.now(),
	pid = process.pid,
	hooks = null,
} = {}) {
	if (!commonDir || typeof commonDir !== 'string') {
		throw new Error('acquireLaneLock requires commonDir');
	}
	const lockPath = path.join(commonDir, LOCK_FILE);
	const uuid = crypto.randomUUID();
	const startReal = Date.now();
	const deadlineReal = startReal + Math.max(0, Number(waitMs) || 0);
	let hookFired = false;

	for (;;) {
		const existing = lstatOrNull(lockPath);
		if (existing && (existing.isSymbolicLink() || !existing.isFile())) {
			throw makeFault(`symlink or non-file at lane lock: ${LOCK_FILE}`);
		}
		const createdAtMs = now();
		const payload = JSON.stringify({ uuid, pid, createdAtMs }) + '\n';
		const tmpPath = `${lockPath}.${process.pid}.${crypto.randomBytes(6).toString('hex')}.tmp`;
		const fd = fs.openSync(tmpPath, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | O_NOFOLLOW, 0o600);
		let created = false;
		let st = null;
		try {
			fs.writeSync(fd, payload);
		} finally {
			fs.closeSync(fd);
		}
		if (hooks && !hookFired && typeof hooks.afterWriteTmp === 'function') {
			hooks.afterWriteTmp({ tmpPath, lockPath, uuid });
		}
		if (hooks && !hookFired && typeof hooks.beforeLink === 'function') {
			hookFired = true;
			hooks.beforeLink({ tmpPath, lockPath, uuid });
		}
		try {
			fs.linkSync(tmpPath, lockPath);
			try { fs.unlinkSync(tmpPath); } catch { /* ignore */ }
			st = fs.lstatSync(lockPath);
			if (st.isSymbolicLink() || !st.isFile()) {
				throw makeFault(`symlink or non-file at lane lock: ${LOCK_FILE}`);
			}
			created = true;
		} catch (e) {
			try { fs.unlinkSync(tmpPath); } catch { /* ignore */ }
			if (e && LINK_FALLBACK_CODES.has(e.code)) {
				try {
					const fd2 = fs.openSync(lockPath, 'wx', 0o600);
					try {
						fs.writeSync(fd2, payload);
						st = fs.fstatSync(fd2);
					} finally {
						fs.closeSync(fd2);
					}
					created = true;
				} catch (e2) {
					const lst2 = lstatOrNull(lockPath);
					if (lst2 && (lst2.isSymbolicLink() || !lst2.isFile())) {
						throw makeFault(`symlink or non-file at lane lock: ${LOCK_FILE}`);
					}
					if (!e2 || !RETRY_CODES.has(e2.code)) throw e2;
				}
			} else {
				const lst = lstatOrNull(lockPath);
				if (lst && (lst.isSymbolicLink() || !lst.isFile())) {
					throw makeFault(`symlink or non-file at lane lock: ${LOCK_FILE}`);
				}
				if (!e || !RETRY_CODES.has(e.code)) throw e;
			}
		}

		if (created) {
			const handle = {
				lockPath,
				uuid,
				pid,
				dev: st.dev,
				ino: st.ino,
				createdAtMs,
				release() {
					if (hooks && typeof hooks.beforeRelease === 'function') hooks.beforeRelease(handle);
					return releaseLaneLockVerified(lockPath, uuid, st.dev, st.ino);
				},
			};
			if (hooks && typeof hooks.afterAcquire === 'function') hooks.afterAcquire(handle);
			return handle;
		}

		const info = inspectLaneLock(lockPath, now(), graceMs, staleMs);
		if (info.stale && info.doc && info.doc.uuid) {
			const broke = releaseLaneLockVerified(lockPath, info.doc.uuid, info.stat && info.stat.dev, info.stat && info.stat.ino);
			if (broke.released) continue;
		}
		if (Date.now() >= deadlineReal) {
			throw makeCodeError(`lane lock held (${LOCK_FILE})`, 'LANE_LOCK_HELD');
		}
		sleepMs(Math.min(15, Math.max(1, deadlineReal - Date.now())));
	}
}

export function withLaneLock(commonDir, fn, opts = {}) {
	const handle = acquireLaneLock(commonDir, opts);
	try {
		return fn(handle);
	} finally {
		handle.release();
	}
}

function emptyState() {
	return { epoch: 0, lanes: {}, locks: {}, receipts: {}, flushHistory: [] };
}

export function readLaneState(commonDir) {
	if (!commonDir || typeof commonDir !== 'string') return emptyState();
	const file = path.join(commonDir, STATE_FILE);
	const res = readRegularFileSafe(file, STATE_MAX_BYTES);
	if (res.missing) return emptyState();
	if (res.symlink || res.directory || res.nonFile) {
		throw makeFault(`${STATE_FILE} is a symlink or non-file`);
	}
	if (res.oversize) throw makeFault(`${STATE_FILE} exceeds ${STATE_MAX_BYTES} bytes`, 'LANE_STATE_OVERSIZE');
	if (res.error) throw makeFault(`${STATE_FILE} unreadable`, 'LANE_STATE_UNREADABLE');
	if (!isPrintableAsciiBuffer(res.buf)) throw makeFault(`${STATE_FILE} contains non-ASCII bytes`, 'LANE_STATE_NON_ASCII');
	let doc;
	try {
		doc = JSON.parse(res.buf.toString('utf8'));
	} catch {
		throw makeFault(`${STATE_FILE} is corrupt JSON`, 'LANE_STATE_CORRUPT');
	}
	if (!doc || typeof doc !== 'object' || Array.isArray(doc) || !Number.isInteger(doc.epoch) || doc.epoch < 0) {
		throw makeFault(`${STATE_FILE} has invalid schema`, 'LANE_STATE_CORRUPT');
	}
	return {
		epoch: doc.epoch,
		lanes: doc.lanes && typeof doc.lanes === 'object' && !Array.isArray(doc.lanes) ? doc.lanes : {},
		locks: doc.locks && typeof doc.locks === 'object' && !Array.isArray(doc.locks) ? doc.locks : {},
		receipts: doc.receipts && typeof doc.receipts === 'object' && !Array.isArray(doc.receipts) ? doc.receipts : {},
		flushHistory: Array.isArray(doc.flushHistory) ? doc.flushHistory : [],
	};
}

export function writeLaneState(commonDir, state) {
	const file = path.join(commonDir, STATE_FILE);
	const st = lstatOrNull(file);
	if (st && (st.isSymbolicLink() || !st.isFile())) {
		throw makeFault(`${STATE_FILE} is a symlink or non-file`);
	}
	// Trim oldest consumed receipts and flushHistory if nearing 16 KB cap.
	const trimmed = {
		epoch: state.epoch,
		lanes: state.lanes || {},
		locks: state.locks || {},
		receipts: state.receipts || {},
		flushHistory: Array.isArray(state.flushHistory) ? state.flushHistory.slice(-32) : [],
	};
	let payload = `${JSON.stringify(trimmed)}\n`;
	if (Buffer.byteLength(payload, 'utf8') > STATE_MAX_BYTES) {
		const keep = {};
		for (const [id, r] of Object.entries(trimmed.receipts)) {
			if (r && r.used === false) keep[id] = r;
		}
		trimmed.receipts = keep;
		trimmed.flushHistory = trimmed.flushHistory.slice(-10);
		payload = `${JSON.stringify(trimmed)}\n`;
	}
	const buf = Buffer.from(payload, 'utf8');
	if (buf.length > STATE_MAX_BYTES) {
		throw makeFault(`${STATE_FILE} exceeds ${STATE_MAX_BYTES} bytes`, 'LANE_STATE_OVERSIZE');
	}
	if (!isPrintableAsciiBuffer(buf)) {
		throw makeFault(`${STATE_FILE} contains non-ASCII bytes`, 'LANE_STATE_NON_ASCII');
	}
	const tmp = `${file}.${process.pid}.${crypto.randomBytes(6).toString('hex')}.tmp`;
	const fd = fs.openSync(tmp, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | O_NOFOLLOW, 0o600);
	try {
		fs.writeSync(fd, buf);
	} finally {
		fs.closeSync(fd);
	}
	try {
		fs.renameSync(tmp, file);
	} catch (e) {
		try { fs.unlinkSync(tmp); } catch { /* ignore */ }
		throw e;
	}
	return trimmed;
}

export function openLane(commonDir, {
	lane,
	worktree,
	role,
	files = [],
	lookahead = 0,
	deps = [],
	pinnedInterfaces = {},
	provisional = false,
} = {}) {
	const latch = readRollbackLatch(commonDir);
	if (latch.active) {
		return { ok: false, coldMode: true, reason: latch.reason || 'rollback_active', exitCode: latch.exitCode, hookFault: latch.hookFault };
	}
	const laneId = String(lane || '').trim();
	if (!LANE_ID_RE.test(laneId)) return { ok: false, reason: 'invalid_lane_id' };
	const cleanRole = String(role || '').trim().toLowerCase();
	if (!cleanRole || CHECKER_ROLE_RE.test(cleanRole)) {
		return { ok: false, reason: CHECKER_ROLE_RE.test(cleanRole) ? 'checker_zero_rollover' : 'missing_role' };
	}
	const ahead = Number(lookahead) || 0;
	if (!Number.isInteger(ahead) || ahead < 0 || ahead > MAX_LOOKAHEAD) {
		return { ok: false, reason: 'lookahead_limit_exceeded' };
	}
	const wt = String(worktree || '').trim();
	if (!wt) return { ok: false, reason: 'missing_worktree' };

	// Interface-freeze check: any lookahead > 0 requires all declared deps to be pinned with 64-hex sha256.
	const depList = Array.isArray(deps) ? deps.map((d) => cleanAscii(d, 128)).filter(Boolean) : [];
	const pinned = pinnedInterfaces && typeof pinnedInterfaces === 'object' ? pinnedInterfaces : {};
	if (ahead > 0 && depList.length > 0) {
		const unpinned = depList.filter((d) => typeof pinned[d] !== 'string' || !SHA64_RE.test(pinned[d]));
		if (unpinned.length > 0) {
			return { ok: false, reason: 's3_unpinned_dep', unpinned };
		}
	}

	const normFiles = [...new Set((Array.isArray(files) ? files : []).map(normRelPath).filter(Boolean))];

	return withLaneLock(commonDir, () => {
		const state = readLaneState(commonDir);
		const activeCount = Object.keys(state.lanes).filter((k) => k !== laneId).length;
		if (activeCount >= MAX_LANES) {
			return { ok: false, reason: 'max_lanes_exceeded', maxLanes: MAX_LANES };
		}
		// All-or-none file lock conflict check.
		const conflicts = [];
		for (const f of normFiles) {
			const holder = state.locks[f];
			if (holder && holder !== laneId) conflicts.push({ file: f, heldBy: holder });
		}
		if (conflicts.length > 0) {
			return { ok: false, reason: 'file_lock_conflict', conflicts };
		}
		// Release any prior locks owned by this lane before re-assigning.
		for (const [f, holder] of Object.entries(state.locks)) {
			if (holder === laneId) delete state.locks[f];
		}
		for (const f of normFiles) state.locks[f] = laneId;
		state.epoch += 1;
		const cleanPins = {};
		for (const d of depList) {
			if (typeof pinned[d] === 'string' && SHA64_RE.test(pinned[d])) cleanPins[d] = pinned[d];
		}
		state.lanes[laneId] = {
			lane: laneId,
			worktree: cleanAscii(wt, 512),
			role: cleanRole,
			files: normFiles,
			lookahead: ahead,
			deps: depList,
			pinnedInterfaces: cleanPins,
			epoch: state.epoch,
			status: 'active',
			provisional: Boolean(provisional),
			freshCheckerRequired: false,
			usedCheckers: [],
			openedAt: new Date().toISOString(),
		};
		writeLaneState(commonDir, state);
		return { ok: true, lane: laneId, epoch: state.epoch };
	});
}

export function closeLane(commonDir, { lane } = {}) {
	const laneId = String(lane || '').trim();
	if (!laneId) return { ok: false, reason: 'invalid_lane_id' };
	return withLaneLock(commonDir, () => {
		const state = readLaneState(commonDir);
		delete state.lanes[laneId];
		for (const [f, holder] of Object.entries(state.locks)) {
			if (holder === laneId) delete state.locks[f];
		}
		state.epoch += 1;
		writeLaneState(commonDir, state);
		return { ok: true, lane: laneId, epoch: state.epoch };
	});
}

// Interface-freeze verification: any pinned dependency mutation flushes the lookahead tree, fails closed,
// and requires a fresh cross-family Checker review before commits can proceed.
export function checkInterfaceFreeze(commonDir, { lane, currentInterfaces = {} } = {}) {
	const laneId = String(lane || '').trim();
	return withLaneLock(commonDir, () => {
		const state = readLaneState(commonDir);
		const entry = state.lanes[laneId];
		if (!entry) return { ok: false, reason: 'unknown_lane', failClosed: true };
		const pins = entry.pinnedInterfaces || {};
		const cur = currentInterfaces && typeof currentInterfaces === 'object' ? currentInterfaces : {};
		const changedKeys = [];
		for (const [k, expectedSha] of Object.entries(pins)) {
			if (cur[k] !== expectedSha) changedKeys.push(k);
		}
		if (changedKeys.length === 0) {
			return { ok: true, flushed: false, failClosed: false, freshCheckerRequired: Boolean(entry.freshCheckerRequired), changedKeys: [] };
		}
		entry.lookahead = 0;
		entry.status = 'flushed';
		entry.freshCheckerRequired = true;
		// The lane's own epoch stays put: it must keep matching the worktree unit-lock header, or flush -> review -> commit never unblocks.
		state.epoch += 1;
		state.flushHistory.push({
			lane: laneId,
			at: new Date().toISOString(),
			reason: 's3_interface_change',
			flushed: true,
			changedKeys,
		});
		writeLaneState(commonDir, state);
		return {
			ok: false,
			flushed: true,
			failClosed: true,
			freshCheckerRequired: true,
			changedKeys,
			epoch: state.epoch,
		};
	});
}

export function recordFreshCheckerReview(commonDir, { lane, checkerAgentId, commitSha } = {}) {
	const laneId = String(lane || '').trim();
	const chkId = cleanAscii(checkerAgentId || '', 64).trim();
	const sha = String(commitSha || '').trim();
	if (!laneId || !chkId || !SHA40_RE.test(sha)) {
		return { ok: false, reason: 'invalid_review_args' };
	}
	return withLaneLock(commonDir, () => {
		const state = readLaneState(commonDir);
		const entry = state.lanes[laneId];
		if (!entry) return { ok: false, reason: 'unknown_lane' };
		const used = Array.isArray(entry.usedCheckers) ? entry.usedCheckers : [];
		if (used.includes(chkId)) {
			return { ok: false, reason: 'checker_not_fresh' };
		}
		used.push(chkId);
		entry.usedCheckers = used;
		entry.freshCheckerRequired = false;
		if (entry.status === 'flushed') entry.status = 'active';
		entry.lastCheckerSha = sha.toLowerCase();
		// The lane's own epoch stays put: it must keep matching the worktree unit-lock header, or flush -> review -> commit never unblocks.
		state.epoch += 1;
		writeLaneState(commonDir, state);
		return { ok: true, lane: laneId, epoch: state.epoch };
	});
}

function resolveSigningKey(commonDir, secret) {
	if (secret) return Buffer.isBuffer(secret) ? secret : Buffer.from(String(secret), 'utf8');
	const fromRepo = commonDir ? readRedRunKey([path.dirname(commonDir), commonDir]) : null;
	return fromRepo || null;
}

function receiptMacPayload(r) {
	return JSON.stringify({
		id: r.id,
		lane: r.lane,
		role: r.role,
		oldAgentId: r.oldAgentId,
		epoch: r.epoch,
		capsuleSha256: r.capsuleSha256,
		capsuleBytes: r.capsuleBytes,
		issuedAt: r.issuedAt,
	});
}

function signReceipt(r, key) {
	return crypto.createHmac('sha256', key).update(receiptMacPayload(r)).digest('hex');
}

// Signed single-use rotateCapsule receipt (<=4096 B pure ASCII, bound to oldAgentId, Checker banned).
export function issueRotateCapsule(commonDir, { lane, role, oldAgentId, capsule, secret } = {}) {
	const latch = readRollbackLatch(commonDir);
	if (latch.active) {
		return { ok: false, coldMode: true, reason: latch.reason || 'rollback_active', exitCode: latch.exitCode, hookFault: latch.hookFault };
	}
	const laneId = String(lane || '').trim();
	const cleanRole = String(role || '').trim().toLowerCase();
	const oldId = String(oldAgentId || '').trim();
	if (!LANE_ID_RE.test(laneId)) return { ok: false, reason: 'invalid_lane_id' };
	if (!cleanRole || CHECKER_ROLE_RE.test(cleanRole)) return { ok: false, reason: 'checker_zero_rollover' };
	if (!oldId || !/^[\x21-\x7e]{1,64}$/.test(oldId)) return { ok: false, reason: 'invalid_old_agent_id' };
	if (typeof capsule !== 'string' || capsule.length === 0) return { ok: false, reason: 'empty_capsule' };
	const capBuf = Buffer.from(capsule, 'utf8');
	if (capBuf.length > CAPSULE_MAX_BYTES) return { ok: false, reason: 'capsule_oversize' };
	if (!isPrintableAsciiBuffer(capBuf)) return { ok: false, reason: 'capsule_non_ascii' };
	const key = resolveSigningKey(commonDir, secret);
	if (!key) return { ok: false, reason: 'missing_signing_key' };

	return withLaneLock(commonDir, () => {
		const state = readLaneState(commonDir);
		const laneEntry = state.lanes[laneId];
		if (!laneEntry) return { ok: false, reason: 'unknown_lane' };

		// Prune expired unused receipts and supersede older unused receipts for the same (lane, role, oldAgentId).
		const nowMs = Date.now();
		let unusedCount = 0;
		for (const [rid, r] of Object.entries(state.receipts)) {
			if (!r || r.used) continue;
			const issuedMs = r.issuedAt ? Date.parse(r.issuedAt) : NaN;
			const expired = Number.isFinite(issuedMs) && (nowMs - issuedMs > RECEIPT_TTL_MS);
			const sameBinding = r.lane === laneId && r.role === cleanRole && r.oldAgentId === oldId;
			if (expired || sameBinding) {
				delete state.receipts[rid];
				continue;
			}
			unusedCount += 1;
		}
		if (unusedCount >= MAX_UNUSED_RECEIPTS) {
			return { ok: false, reason: 'unused_receipt_cap_reached' };
		}

		const id = `rc-${crypto.randomBytes(8).toString('hex')}`;
		const base = {
			id,
			lane: laneId,
			role: cleanRole,
			oldAgentId: oldId,
			epoch: laneEntry.epoch,
			capsuleSha256: crypto.createHash('sha256').update(capBuf).digest('hex'),
			capsuleBytes: capBuf.length,
			issuedAt: new Date(nowMs).toISOString(),
		};
		const hmac = signReceipt(base, key);
		const receipt = { ...base, alg: 'hmac-sha256', hmac };
		state.receipts[id] = {
			id,
			lane: laneId,
			role: cleanRole,
			oldAgentId: oldId,
			epoch: laneEntry.epoch,
			capsuleSha256: base.capsuleSha256,
			issuedAt: base.issuedAt,
			used: false,
		};
		writeLaneState(commonDir, state);
		return { ok: true, receipt };
	});
}

export function verifyAndConsumeRotateCapsule(commonDir, { receipt, expectedOldAgentId, lane, role, secret } = {}) {
	const latch = readRollbackLatch(commonDir);
	if (latch.active) {
		return { ok: false, coldMode: true, reason: latch.reason || 'rollback_active', exitCode: latch.exitCode, hookFault: latch.hookFault };
	}
	if (!receipt || typeof receipt !== 'object') return { ok: false, reason: 'missing_receipt' };
	const wantOld = String(expectedOldAgentId || '').trim();
	const wantLane = String(lane || '').trim();
	const cleanRole = String(role || '').trim().toLowerCase();
	if (!wantOld || !wantLane || !cleanRole) return { ok: false, reason: 'missing_binding_args' };
	if (CHECKER_ROLE_RE.test(cleanRole)) return { ok: false, reason: 'checker_zero_rollover' };
	if (typeof receipt.hmac !== 'string' || !SHA64_RE.test(receipt.hmac)) return { ok: false, reason: 'invalid_hmac' };
	if (!Number.isInteger(receipt.capsuleBytes) || receipt.capsuleBytes <= 0 || receipt.capsuleBytes > CAPSULE_MAX_BYTES) {
		return { ok: false, reason: 'capsule_oversize' };
	}
	if (receipt.oldAgentId !== wantOld) return { ok: false, reason: 'old_agent_mismatch' };
	if (receipt.lane !== wantLane) return { ok: false, reason: 'lane_mismatch' };
	if (receipt.role !== cleanRole) return { ok: false, reason: 'role_mismatch' };
	const key = resolveSigningKey(commonDir, secret);
	if (!key) return { ok: false, reason: 'missing_signing_key' };
	const expectedMac = signReceipt(receipt, key);
	const a = Buffer.from(receipt.hmac, 'hex');
	const b = Buffer.from(expectedMac, 'hex');
	if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) {
		return { ok: false, reason: 'hmac_mismatch' };
	}

	return withLaneLock(commonDir, () => {
		const state = readLaneState(commonDir);
		const laneEntry = state.lanes[receipt.lane];
		if (!laneEntry) return { ok: false, reason: 'unknown_lane' };
		const rec = state.receipts[receipt.id];
		if (!rec) return { ok: false, reason: 'unknown_receipt' };
		if (rec.used) return { ok: false, reason: 'reused_receipt' };
		const issuedMs = Date.parse(rec.issuedAt);
		if (!Number.isFinite(issuedMs) || Date.now() - issuedMs > RECEIPT_TTL_MS || receipt.issuedAt !== rec.issuedAt) {
			return { ok: false, reason: 'expired_receipt' };
		}
		if (receipt.epoch !== laneEntry.epoch || rec.epoch !== laneEntry.epoch) {
			return { ok: false, reason: 'stale_epoch' };
		}
		if (rec.oldAgentId !== receipt.oldAgentId || rec.lane !== receipt.lane || rec.role !== receipt.role || rec.capsuleSha256 !== receipt.capsuleSha256) {
			return { ok: false, reason: 'receipt_binding_mismatch' };
		}
		rec.used = true;
		rec.usedAt = new Date().toISOString();
		writeLaneState(commonDir, state);
		return { ok: true, id: receipt.id, lane: receipt.lane, role: receipt.role, epoch: laneEntry.epoch };
	});
}

function commonDirFs(startDir) {
	let dir = path.resolve(String(startDir || process.cwd()));
	for (;;) {
		const dotGit = path.join(dir, '.git');
		let st = null;
		try { st = fs.statSync(dotGit); } catch { st = null; }
		if (st && st.isDirectory()) return { root: dir, gitDir: dotGit, common: dotGit };
		if (st && st.isFile()) {
			const m = /^gitdir:\s*(.+)$/m.exec(fs.readFileSync(dotGit, 'utf8'));
			if (!m) return null;
			const gitDir = path.resolve(dir, m[1].trim());
			let common = gitDir;
			try {
				const c = fs.readFileSync(path.join(gitDir, 'commondir'), 'utf8').trim();
				if (c) common = path.resolve(gitDir, c);
			} catch { /* same dir */ }
			return { root: dir, gitDir, common };
		}
		const up = path.dirname(dir);
		if (up === dir) return null;
		dir = up;
	}
}

function parseListMeta(listPath) {
	if (!listPath || !fs.existsSync(listPath)) return null;
	const meta = {};
	for (const line of fs.readFileSync(listPath, 'utf8').split(/\r?\n/)) {
		const t = line.trim();
		if (!t.startsWith('#')) continue;
		const m = /^#\s*(lane|role|epoch|worktree)\s+(.+)$/i.exec(t);
		if (m) meta[m[1].toLowerCase()] = m[2].trim();
	}
	return Object.keys(meta).length ? meta : null;
}

function gitRevParse(cwd, rev) {
	const r = safeSpawn.gitRead(cwd, ['rev-parse', '--verify', rev], { encoding: 'utf8', timeout: 10000 });
	if (r.status !== 0) return '';
	const sha = String(r.stdout || '').trim();
	return SHA40_RE.test(sha) ? sha.toLowerCase() : '';
}

// commit-msg verifier invoked by .githooks/commit-msg and project/.githooks/commit-msg twins.
export function verifyCommitMsg(msgFile, { cwd = process.cwd(), commonDir = null, baseSha = '', headSha = '', key = null } = {}) {
	if (!msgFile || !fs.existsSync(msgFile)) {
		return { exitCode: 2, reason: 'commit message file is missing' };
	}
	const info = commonDirFs(cwd);
	const common = commonDir || (info && info.common) || null;
	if (!common) return { exitCode: 0 };

	const listPath = info ? path.join(info.gitDir, 'kit-unit-files.txt') : null;
	const meta = parseListMeta(listPath);
	if (!meta || !meta.lane) {
		// Non-warm-lane checkout: pass cleanly, whatever the rollback latch reads.
		return { exitCode: 0 };
	}

	const latch = readRollbackLatch(common);
	if (latch.hookFault) {
		return { exitCode: 2, reason: `warm-lane rollback latch fault: ${latch.reason}` };
	}

	let state;
	try {
		state = readLaneState(common);
	} catch (e) {
		return { exitCode: 2, reason: `lane state fault: ${e.message}` };
	}

	if (latch.active) {
		// Cold mode lifts the lane checks, but never a lane still owed a fresh checker review or a provisional RED receipt.
		const held = state.lanes[meta.lane];
		if (held && (held.status === 'flushed' || held.freshCheckerRequired || held.provisional)) {
			return { exitCode: 1, coldMode: true, reason: `lane ${meta.lane} is flushed, owed a fresh checker review, or provisional: cold mode does not lift it` };
		}
		return { exitCode: 0, coldMode: true };
	}

	const entry = state.lanes[meta.lane];
	if (!entry) {
		return { exitCode: 1, reason: `lane ${meta.lane} is not active in ${STATE_FILE}` };
	}
	if (meta.epoch !== undefined && Number(meta.epoch) !== entry.epoch) {
		return { exitCode: 1, reason: `stale lane epoch (${meta.epoch} != ${entry.epoch}) for lane ${meta.lane}` };
	}
	if (entry.status === 'flushed' || entry.freshCheckerRequired) {
		return { exitCode: 1, reason: `lane ${meta.lane} was flushed by interface change and requires fresh checker review` };
	}

	const text = fs.readFileSync(msgFile, 'utf8');
	if (/(?:^|\s)\/compact(?:\s|$)/i.test(text)) {
		return { exitCode: 1, reason: 'warm-lane commits must not reference /compact' };
	}
	if (entry.provisional && /^test(?:\([^)]*\))?:/m.test(text)) {
		const resolvedHead = SHA40_RE.test(String(headSha)) ? String(headSha).toLowerCase() : gitRevParse(cwd, 'HEAD');
		const resolvedBase = SHA40_RE.test(String(baseSha))
			? String(baseSha).toLowerCase()
			: (SHA40_RE.test(String(entry.lastCheckerSha || '')) ? String(entry.lastCheckerSha).toLowerCase() : gitRevParse(cwd, 'HEAD~1'));
		const vr = verifyTwoPhaseRedReceipt(common, { baseSha: resolvedBase, headSha: resolvedHead, key });
		if (!vr.ok) {
			return { exitCode: vr.exitCode || 1, reason: `provisional lookahead test commit on lane ${meta.lane} requires valid two-phase RED receipt (${vr.reason})` };
		}
	}
	return { exitCode: 0 };
}

function flagVal(args, flag) {
	const i = args.indexOf(flag);
	return i >= 0 && i + 1 < args.length ? args[i + 1] : '';
}

function cli(argv) {
	const [cmd, ...rest] = argv;
	if (cmd === 'commit-msg' && rest[0]) {
		const r = verifyCommitMsg(rest[0], { cwd: process.cwd() });
		try { emitEvt0401Shadow({ source: 'lane-ctl', op: 'commit-msg', ok: r.exitCode === 0, canary: false, hookFault: Boolean(r.hookFault) }); } catch { /* fail-open */ }
		if (r.exitCode !== 0 && r.reason) {
			process.stderr.write(`lane-ctl: commit blocked: ${r.reason}\n`);
		}
		return r.exitCode;
	}
	if (cmd === '--reset-latch' && rest[0]) {
		const r = resetRollbackLatch({ commonDir: rest[0] });
		if (r.ok) {
			process.stdout.write('lane-ctl: rollback latch lifted\n');
			return 0;
		}
		process.stderr.write(`lane-ctl: not lifted: ${r.reason}\n`);
		return r.exitCode || 1;
	}
	const info = commonDirFs(process.cwd());
	const common = flagVal(rest, '--common') || (info && info.common) || '';
	if (cmd === 'open' && common) {
		const filesRaw = flagVal(rest, '--files');
		const depsRaw = flagVal(rest, '--deps');
		const pinnedRaw = flagVal(rest, '--pinned');
		const lane = flagVal(rest, '--lane');
		const role = flagVal(rest, '--role') || 'builder';
		const r = openLane(common, {
			lane,
			worktree: flagVal(rest, '--worktree') || process.cwd(),
			role,
			files: filesRaw ? filesRaw.split(',').filter(Boolean) : [],
			lookahead: Number(flagVal(rest, '--lookahead') || 0),
			deps: depsRaw ? depsRaw.split(',').filter(Boolean) : [],
			pinnedInterfaces: pinnedRaw ? JSON.parse(pinnedRaw) : {},
			provisional: rest.includes('--provisional'),
		});
		try { emitEvt0401Shadow({ source: 'lane-ctl', op: 'open', lane, role, ok: Boolean(r.ok), canary: false, hookFault: Boolean(r.hookFault) }); } catch { /* fail-open */ }
		process.stdout.write(`${JSON.stringify(r)}\n`);
		return r.ok ? 0 : (r.exitCode || 1);
	}
	if (cmd === 'close' && common) {
		const lane = flagVal(rest, '--lane');
		const r = closeLane(common, { lane });
		try { emitEvt0401Shadow({ source: 'lane-ctl', op: 'close', lane, ok: Boolean(r.ok), canary: false, hookFault: Boolean(r.hookFault) }); } catch { /* fail-open */ }
		process.stdout.write(`${JSON.stringify(r)}\n`);
		return r.ok ? 0 : (r.exitCode || 1);
	}
	if (cmd === 'freeze-check' && common) {
		const curRaw = flagVal(rest, '--current');
		const lane = flagVal(rest, '--lane');
		const r = checkInterfaceFreeze(common, {
			lane,
			currentInterfaces: curRaw ? JSON.parse(curRaw) : {},
		});
		try { emitEvt0401Shadow({ source: 'lane-ctl', op: 'freeze-check', lane, ok: Boolean(r.ok), canary: false, hookFault: Boolean(r.hookFault) }); } catch { /* fail-open */ }
		process.stdout.write(`${JSON.stringify(r)}\n`);
		return r.ok ? 0 : (r.exitCode || 1);
	}
	if (cmd === 'review' && common) {
		const lane = flagVal(rest, '--lane');
		const r = recordFreshCheckerReview(common, {
			lane,
			checkerAgentId: flagVal(rest, '--checker'),
			commitSha: flagVal(rest, '--sha'),
		});
		try { emitEvt0401Shadow({ source: 'lane-ctl', op: 'review', lane, ok: Boolean(r.ok), canary: false, hookFault: Boolean(r.hookFault) }); } catch { /* fail-open */ }
		process.stdout.write(`${JSON.stringify(r)}\n`);
		return r.ok ? 0 : (r.exitCode || 1);
	}
	if (cmd === 'rotate' && common) {
		const lane = flagVal(rest, '--lane');
		const role = flagVal(rest, '--role');
		const r = issueRotateCapsule(common, {
			lane,
			role,
			oldAgentId: flagVal(rest, '--old-agent'),
			capsule: flagVal(rest, '--capsule'),
		});
		try { emitEvt0401Shadow({ source: 'lane-ctl', op: 'rotate', lane, role, ok: Boolean(r.ok), canary: false, hookFault: Boolean(r.hookFault) }); } catch { /* fail-open */ }
		process.stdout.write(`${JSON.stringify(r)}\n`);
		return r.ok ? 0 : (r.exitCode || 1);
	}
	if (cmd === 'verify-rotate' && common) {
		const recRaw = flagVal(rest, '--receipt');
		const lane = flagVal(rest, '--lane');
		const role = flagVal(rest, '--role');
		const r = verifyAndConsumeRotateCapsule(common, {
			receipt: recRaw ? JSON.parse(recRaw) : null,
			expectedOldAgentId: flagVal(rest, '--old-agent'),
			lane,
			role,
		});
		try { emitEvt0401Shadow({ source: 'lane-ctl', op: 'verify-rotate', lane, role, ok: Boolean(r.ok), canary: false, hookFault: Boolean(r.hookFault) }); } catch { /* fail-open */ }
		process.stdout.write(`${JSON.stringify(r)}\n`);
		return r.ok ? 0 : (r.exitCode || 1);
	}
	process.stderr.write('usage: node lane-ctl.mjs commit-msg <msg> | --reset-latch <common> | open | close | freeze-check | review | rotate | verify-rotate\n');
	return 2;
}

function runDirectly() {
	try {
		return fs.realpathSync(process.argv[1]) === fs.realpathSync(fileURLToPath(import.meta.url));
	} catch {
		return false;
	}
}
if (runDirectly()) process.exitCode = cli(process.argv.slice(2));
