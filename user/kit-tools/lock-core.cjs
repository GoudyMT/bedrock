#!/usr/bin/env node
// SPOF-12 (v2.3.0): zero-dependency pure-CommonJS hardened lock core for event-log.mjs, loop.mjs, ci-fix.mjs,
// call-cap.cjs and both pre-push hooks. Uses v2 lock metadata with performance.timeOrigin, getOsBootId(),
// direct bootEpochMs drift > 120 s reboot detection, atomic wx(0o600)+linkSync creation (with wx fallback),
// lstatSync/O_NOFOLLOW symlink denial (exitCode 2, hookFault true), .break 2 s TTL serialized break/release
// with pre+post rename-to-.rel (dev, ino, pid, token) verification, LOCK_FENCE_LOST fencing, and fail-closed
// rollback latch (<common>/spof12-lock-resilience-rollback.json) with owner local-TTY-only --reset-latch.
'use strict';

const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const crypto = require('node:crypto');

const LOCK_VERSION = 2;
const LOCK_MAX_BYTES = 512;
const BREAK_TTL_MS = 2000;
const BOOT_DRIFT_MS = 120000;
const FUTURE_MTIME_SKEW_MS = 30000;
const V1_STALE_MS = 30000;
const LATCH_FILE = 'spof12-lock-resilience-rollback.json';
const LATCH_MAX_BYTES = 4096;
const RETRY_CODES = new Set(['EEXIST', 'EPERM', 'EACCES', 'EBUSY']);
const LINK_FALLBACK_CODES = new Set(['EXDEV', 'ENOTSUP', 'ENOSYS']);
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

function markerFileFault(file, why) {
	return new Error(`${MARKERS_FILE} cannot be trusted (${why}): ${file}`);
}

// The file beside this one first; the source repo's copy only when this file sits in the kit source repo itself, so an
// installed copy never reads outside its own folder.
function markerCandidates() {
	const near = path.join(__dirname, MARKERS_FILE);
	const repoRoot = path.resolve(__dirname, '..', '..');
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

const POLICIES = {
	events: { leaseMs: 60000, deadMs: 1500 },
	loop: { leaseMs: 60000, deadMs: 1500 },
	'ci-fix': { leaseMs: 60000, deadMs: 1500 },
	push: { leaseMs: 180000, deadMs: 15000 },
};

const SLEEP_BUF = new Int32Array(new SharedArrayBuffer(4));
function sleepMs(ms) {
	if (ms > 0) Atomics.wait(SLEEP_BUF, 0, 0, ms);
}

function makeFault(message, code = 'LOCK_SYMLINK_FAULT') {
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

function kindPolicy(kind) {
	if (typeof kind !== 'string' || !Object.prototype.hasOwnProperty.call(POLICIES, kind)) {
		throw new Error(`unknown lock kind: ${String(kind)}`);
	}
	const p = POLICIES[kind];
	return { leaseMs: p.leaseMs, deadMs: p.deadMs };
}

let cachedBootId = null;

function cleanHost() {
	const raw = String(os.hostname() || 'unknown').replace(/[^\x21-\x7e]/g, '_').slice(0, 64);
	return raw || 'unknown';
}

function getOsBootId() {
	if (cachedBootId !== null) return cachedBootId;
	if (process.platform === 'linux') {
		try {
			const raw = fs.readFileSync('/proc/sys/kernel/random/boot_id', 'utf8').trim();
			if (/^[\x21-\x7e]{1,128}$/.test(raw)) {
				cachedBootId = raw;
				return cachedBootId;
			}
		} catch { /* fallback below */ }
	}
	const bootMinute = Math.round((Date.now() - os.uptime() * 1000) / 60000);
	const digest = crypto.createHash('sha256').update(`${cleanHost()}:${bootMinute}`).digest('hex').slice(0, 24);
	cachedBootId = `boot-${digest}`;
	return cachedBootId;
}

function identity() {
	return {
		pid: process.pid,
		startTimeMs: Math.round(performance.timeOrigin),
		bootId: getOsBootId(),
		bootEpochMs: Math.round(Date.now() - os.uptime() * 1000),
		host: cleanHost(),
	};
}

function buildLock({ kind, token } = {}) {
	const policy = kindPolicy(kind);
	const me = identity();
	const now = Date.now();
	const tok = typeof token === 'string' && token.length > 0 && /^[\x21-\x7e]{1,64}$/.test(token)
		? token
		: crypto.randomBytes(12).toString('hex');
	return {
		v: LOCK_VERSION,
		pid: me.pid,
		token: tok,
		at: new Date(now).toISOString(),
		atMs: now,
		startTimeMs: me.startTimeMs,
		bootId: me.bootId,
		bootEpochMs: me.bootEpochMs,
		host: me.host,
		leaseMs: policy.leaseMs,
		kind,
	};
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
	const flags = fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0);
	let fd;
	try {
		fd = fs.openSync(file, flags);
	} catch (e) {
		if (e && e.code === 'ENOENT') return { missing: true };
		if (e && e.code === 'ELOOP') return { symlink: true };
		return { error: e };
	}
	try {
		const fst = fs.fstatSync(fd);
		if (!fst.isFile()) return { nonFile: true, stat: fst };
		if (fst.size > maxBytes) return { oversize: true, stat: fst };
		const buf = Buffer.alloc(fst.size);
		let off = 0;
		while (off < fst.size) {
			const n = fs.readSync(fd, buf, off, fst.size - off, off);
			if (n <= 0) break;
			off += n;
		}
		return { buf: off === fst.size ? buf : buf.subarray(0, off), stat: fst };
	} finally {
		try { fs.closeSync(fd); } catch { /* ignore */ }
	}
}

function rollbackActive(common) {
	if (!common) return { active: true, reason: 'no common directory' };
	const file = path.join(String(common), LATCH_FILE);
	const res = readRegularFileSafe(file, LATCH_MAX_BYTES);
	if (res.missing) return { active: false };
	if (res.symlink || res.directory || res.nonFile) {
		return { active: true, exitCode: 2, hookFault: true, reason: `${LATCH_FILE} is a symlink or non-file` };
	}
	if (res.oversize) return { active: true, reason: `${LATCH_FILE} exceeds ${LATCH_MAX_BYTES} bytes` };
	if (res.error) return { active: true, exitCode: 2, hookFault: true, reason: `${LATCH_FILE} cannot be read (${res.error.code || res.error.message})` };
	if (!isPrintableAsciiBuffer(res.buf)) return { active: true, reason: `${LATCH_FILE} contains non-ASCII bytes` };
	let doc;
	try {
		doc = JSON.parse(res.buf.toString('utf8'));
	} catch {
		return { active: true, reason: `${LATCH_FILE} is not valid JSON` };
	}
	if (!doc || typeof doc !== 'object' || Array.isArray(doc)) {
		return { active: true, reason: `${LATCH_FILE} is not a JSON object` };
	}
	if (doc.active === false) return { active: false };
	return { active: true, reason: typeof doc.reason === 'string' ? doc.reason : 'rollback latch active' };
}

function tripRollbackLatch({ common, reason = '' } = {}) {
	if (!common) return { ok: false, reason: 'no common directory' };
	const file = path.join(String(common), LATCH_FILE);
	let st = null;
	try {
		st = fs.lstatSync(file);
	} catch (e) {
		if (!e || e.code !== 'ENOENT') {
			return { ok: false, exitCode: 2, hookFault: true, reason: `${LATCH_FILE} cannot be inspected (${e && e.code})` };
		}
	}
	if (st) {
		if (st.isSymbolicLink() || !st.isFile()) {
			return { ok: false, exitCode: 2, hookFault: true, reason: `${LATCH_FILE} is a symlink or non-file` };
		}
		return { ok: true };
	}
	let clean = String(reason || '').replace(/[^\x20-\x7e]/g, '?').slice(0, 3800);
	const at = new Date().toISOString();
	let payload = `${JSON.stringify({ active: true, reason: clean, at })}\n`;
	while (Buffer.byteLength(payload) > LATCH_MAX_BYTES && clean.length > 0) {
		const over = Buffer.byteLength(payload) - LATCH_MAX_BYTES;
		clean = clean.slice(0, Math.max(0, clean.length - over));
		payload = `${JSON.stringify({ active: true, reason: clean, at })}\n`;
	}
	try {
		const fd = fs.openSync(file, 'wx', 0o600);
		try {
			fs.writeSync(fd, payload);
		} finally {
			fs.closeSync(fd);
		}
		return { ok: true };
	} catch (e) {
		if (e && e.code === 'EEXIST') {
			try {
				const again = fs.lstatSync(file);
				if (again.isSymbolicLink() || !again.isFile()) {
					return { ok: false, exitCode: 2, hookFault: true, reason: `${LATCH_FILE} is a symlink or non-file` };
				}
			} catch { /* ignore */ }
			return { ok: true };
		}
		return { ok: false, reason: `${LATCH_FILE} could not be written (${e && e.code})` };
	}
}

function resetRollbackLatch({ common, env = process.env, isTTY = Boolean(process.stdin.isTTY && process.stdout.isTTY) } = {}) {
	if (isTTY !== true) {
		return { ok: false, reason: 'the rollback latch can only be lifted by the owner at an interactive terminal' };
	}
	let markers;
	try {
		markers = agentEnv();
	} catch (e) {
		return { ok: false, exitCode: 2, hookFault: true, reason: e.message };
	}
	const marker = markers.find((k) => env && env[k]);
	if (marker) {
		return { ok: false, reason: `refused in an agent or CI environment (${marker} is set)` };
	}
	if (!common) return { ok: false, reason: 'no common directory' };
	const file = path.join(String(common), LATCH_FILE);
	let st = null;
	try {
		st = fs.lstatSync(file);
	} catch (e) {
		if (e && e.code === 'ENOENT') return { ok: true };
		return { ok: false, exitCode: 2, hookFault: true, reason: `${LATCH_FILE} cannot be inspected (${e && e.code})` };
	}
	if (st.isSymbolicLink() || !st.isFile()) {
		return { ok: false, exitCode: 2, hookFault: true, reason: `${LATCH_FILE} is a symlink or non-file` };
	}
	try {
		fs.unlinkSync(file);
	} catch (e) {
		if (!e || e.code !== 'ENOENT') return { ok: false, reason: `${LATCH_FILE} could not be removed (${e && e.code})` };
	}
	return { ok: true };
}

function parseLockBuffer(buf) {
	if (!buf || buf.length === 0 || buf.length > LOCK_MAX_BYTES) return { valid: false };
	if (!isPrintableAsciiBuffer(buf)) return { valid: false };
	let doc;
	try {
		doc = JSON.parse(buf.toString('utf8'));
	} catch {
		return { valid: false };
	}
	if (!doc || typeof doc !== 'object' || Array.isArray(doc)) return { valid: false };
	const hasV2Field = doc.v !== undefined || doc.atMs !== undefined || doc.startTimeMs !== undefined
		|| doc.bootId !== undefined || doc.bootEpochMs !== undefined || doc.host !== undefined
		|| doc.leaseMs !== undefined || doc.kind !== undefined;
	if (hasV2Field) {
		const validV2 = doc.v === LOCK_VERSION
			&& Number.isInteger(doc.pid) && doc.pid > 0
			&& typeof doc.token === 'string' && doc.token.length > 0
			&& typeof doc.at === 'string' && !Number.isNaN(Date.parse(doc.at))
			&& typeof doc.atMs === 'number' && Number.isFinite(doc.atMs)
			&& typeof doc.startTimeMs === 'number' && Number.isFinite(doc.startTimeMs)
			&& typeof doc.bootId === 'string' && doc.bootId.length > 0
			&& typeof doc.bootEpochMs === 'number' && Number.isFinite(doc.bootEpochMs)
			&& typeof doc.host === 'string' && doc.host.length > 0
			&& typeof doc.leaseMs === 'number' && Number.isFinite(doc.leaseMs) && doc.leaseMs > 0
			&& typeof doc.kind === 'string' && doc.kind.length > 0;
		return validV2 ? { valid: true, version: 2, lock: doc } : { valid: false };
	}
	const validV1 = Number.isInteger(doc.pid) && doc.pid > 0
		&& typeof doc.token === 'string' && doc.token.length > 0
		&& typeof doc.at === 'string' && doc.at.length > 0;
	return validV1 ? { valid: true, version: 1, lock: doc } : { valid: false };
}

function inspectLock(file, kind, policy, rolledBack, me) {
	const res = readRegularFileSafe(file, LOCK_MAX_BYTES);
	if (res.missing) return { missing: true };
	if (res.symlink) throw makeFault(`symlink at lock path: ${path.basename(file)}`);
	if (res.directory) {
		if (kind !== 'push') throw makeFault(`non-file directory at lock path: ${path.basename(file)}`);
		const ownerPath = path.join(file, 'owner');
		const ownerRes = readRegularFileSafe(ownerPath, 256);
		if (ownerRes.symlink || ownerRes.directory || ownerRes.nonFile) {
			throw makeFault(`symlink or non-file at legacy push lock owner: ${path.basename(file)}/owner`);
		}
		let pid = NaN;
		if (ownerRes.buf) {
			const m = /^\s*(\d+)\b/.exec(ownerRes.buf.toString('utf8'));
			if (m) pid = Number(m[1]);
		}
		const now = Date.now();
		const mtimeAge = now - res.stat.mtimeMs;
		if (mtimeAge < -FUTURE_MTIME_SKEW_MS) {
			return { stale: true, legacyDir: true, stat: res.stat };
		}
		const alive = pidAlive(pid);
		if (rolledBack) {
			return { stale: !alive && mtimeAge > V1_STALE_MS, legacyDir: true, stat: res.stat };
		}
		const stale = alive ? mtimeAge > policy.leaseMs : mtimeAge > policy.deadMs;
		return { stale, legacyDir: true, stat: res.stat };
	}
	if (res.nonFile) throw makeFault(`non-file at lock path: ${path.basename(file)}`);
	if (res.error) return { missing: false, stale: false };

	const now = Date.now();
	const mtimeAge = now - res.stat.mtimeMs;
	const futureMtime = mtimeAge < -FUTURE_MTIME_SKEW_MS;
	const parsed = res.oversize ? { valid: false } : parseLockBuffer(res.buf);

	if (!parsed.valid) {
		if (futureMtime) return { stale: true, stat: res.stat };
		const threshold = rolledBack ? V1_STALE_MS : (kind === 'ci-fix' && res.buf && res.buf.length === 0 ? Math.max(policy.deadMs, V1_STALE_MS) : policy.deadMs);
		return { stale: mtimeAge > threshold, stat: res.stat };
	}

	const lock = parsed.lock;
	if (parsed.version === 1) {
		if (futureMtime) return { stale: true, stat: res.stat };
		const alive = pidAlive(lock.pid);
		if (rolledBack) {
			return { stale: !alive && mtimeAge > V1_STALE_MS, stat: res.stat };
		}
		const stale = alive ? mtimeAge > policy.leaseMs : mtimeAge > policy.deadMs;
		return { stale, stat: res.stat };
	}

	const atSane = lock.atMs <= now + FUTURE_MTIME_SKEW_MS;
	let age;
	if (futureMtime) {
		if (!atSane) return { stale: true, stat: res.stat };
		age = Math.max(0, now - lock.atMs);
	} else {
		age = atSane ? Math.max(mtimeAge, now - lock.atMs) : mtimeAge;
	}

	const alive = pidAlive(lock.pid);
	if (rolledBack) {
		return { stale: !alive && age > V1_STALE_MS, stat: res.stat };
	}
	const sameHost = lock.host === me.host;
	const rebooted = sameHost && Math.abs(lock.bootEpochMs - me.bootEpochMs) > BOOT_DRIFT_MS;
	const reused = sameHost && lock.pid === me.pid && Math.abs(lock.startTimeMs - me.startTimeMs) > 2000;
	const dead = !alive || rebooted || reused;
	if (dead) {
		return { stale: age > policy.deadMs, stat: res.stat };
	}
	const effectiveLeaseMs = Math.min(lock.leaseMs, policy.leaseMs);
	return { stale: age > effectiveLeaseMs, stat: res.stat };
}

function acquireBreak(breakPath) {
	for (let attempt = 0; attempt < 2; attempt += 1) {
		const existing = lstatOrNull(breakPath);
		if (existing) {
			if (existing.isSymbolicLink() || !existing.isFile()) {
				throw makeFault(`symlink or non-file at break lock: ${path.basename(breakPath)}`);
			}
		}
		const token = crypto.randomBytes(8).toString('hex');
		const body = JSON.stringify({ pid: process.pid, token, atMs: Date.now() });
		try {
			const fd = fs.openSync(breakPath, 'wx', 0o600);
			let fst;
			try {
				fs.writeSync(fd, body);
				fst = fs.fstatSync(fd);
			} finally {
				fs.closeSync(fd);
			}
			return { path: breakPath, token, pid: process.pid, dev: fst.dev, ino: fst.ino };
		} catch (e) {
			if (e && e.code === 'EEXIST') {
				const st = lstatOrNull(breakPath);
				if (!st) continue;
				if (st.isSymbolicLink() || !st.isFile()) {
					throw makeFault(`symlink or non-file at break lock: ${path.basename(breakPath)}`);
				}
				const age = Date.now() - st.mtimeMs;
				if (age > BREAK_TTL_MS || age < -FUTURE_MTIME_SKEW_MS) {
					const staleRel = `${breakPath}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.rel`;
					try {
						fs.renameSync(breakPath, staleRel);
						const moved = lstatOrNull(staleRel);
						if (!moved || moved.isSymbolicLink() || moved.dev !== st.dev || moved.ino !== st.ino) {
							try { fs.renameSync(staleRel, breakPath); } catch { /* ignore */ }
						} else {
							try { fs.unlinkSync(staleRel); } catch { /* best-effort */ }
						}
					} catch { /* raced */ }
					continue;
				}
				return null;
			}
			if (e && RETRY_CODES.has(e.code)) return null;
			throw e;
		}
	}
	return null;
}

function releaseBreak(brk) {
	if (!brk) return;
	const res = readRegularFileSafe(brk.path, LOCK_MAX_BYTES);
	if (res.missing) return;
	if (res.symlink || res.directory || res.nonFile) {
		throw makeFault(`symlink or non-file at break lock: ${path.basename(brk.path)}`);
	}
	if (!res.buf || !res.stat) return;
	if (res.stat.dev !== brk.dev || res.stat.ino !== brk.ino) return;
	try {
		const doc = JSON.parse(res.buf.toString('utf8'));
		if (doc && doc.pid === brk.pid && doc.token === brk.token) {
			const relBrk = `${brk.path}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.rel`;
			try {
				fs.renameSync(brk.path, relBrk);
				const post = readRegularFileSafe(relBrk, LOCK_MAX_BYTES);
				if (post.stat && post.stat.dev === brk.dev && post.stat.ino === brk.ino) {
					try { fs.unlinkSync(relBrk); } catch { /* best-effort */ }
				} else {
					try { fs.renameSync(relBrk, brk.path); } catch { /* ignore */ }
				}
			} catch { /* raced */ }
		}
	} catch { /* ignore */ }
}

function checkNotSymlinkRel(relPath) {
	const st = lstatOrNull(relPath);
	if (st && (st.isSymbolicLink() || !st.isFile())) {
		throw makeFault(`symlink or non-file at release path: ${path.basename(relPath)}`);
	}
	return st;
}

function verifyMatches(file, expected) {
	const res = readRegularFileSafe(file, LOCK_MAX_BYTES);
	if (res.symlink) throw makeFault(`symlink at lock path: ${path.basename(file)}`);
	if (res.missing || res.directory || res.nonFile || res.oversize || res.error || !res.buf) {
		return { ok: false };
	}
	if (expected.dev !== undefined && res.stat.dev !== expected.dev) return { ok: false };
	if (expected.ino !== undefined && res.stat.ino !== expected.ino) return { ok: false };
	let doc;
	try {
		doc = JSON.parse(res.buf.toString('utf8'));
	} catch {
		return { ok: false };
	}
	if (!doc || typeof doc !== 'object') return { ok: false };
	if (doc.pid !== expected.pid || doc.token !== expected.token) return { ok: false };
	return { ok: true, stat: res.stat };
}

function releaseLockVerified(file, expected) {
	const breakPath = `${file}.break`;
	const relPath = `${file}.rel`;
	checkNotSymlinkRel(relPath);
	const initSt = lstatOrNull(file);
	if (initSt && initSt.isSymbolicLink()) {
		throw makeFault(`symlink at lock path: ${path.basename(file)}`);
	}
	if (!initSt) return { released: false, code: 'LOCK_FENCE_LOST' };

	const deadline = Date.now() + BREAK_TTL_MS + 500;
	let brk = null;
	for (;;) {
		brk = acquireBreak(breakPath);
		if (brk) break;
		if (Date.now() >= deadline) return { released: false, code: 'LOCK_FENCE_LOST' };
		sleepMs(15);
	}
	try {
		const pre = verifyMatches(file, expected);
		if (!pre.ok) return { released: false, code: 'LOCK_FENCE_LOST' };
		const bound = {
			pid: expected.pid,
			token: expected.token,
			dev: expected.dev !== undefined ? expected.dev : pre.stat.dev,
			ino: expected.ino !== undefined ? expected.ino : pre.stat.ino,
		};
		const relSt = checkNotSymlinkRel(relPath);
		if (relSt) {
			try { fs.unlinkSync(relPath); } catch { /* ignore */ }
		}
		const renameDeadline = Date.now() + 180;
		for (;;) {
			try {
				fs.renameSync(file, relPath);
				break;
			} catch (e) {
				if (e && e.code === 'ENOENT') return { released: false, code: 'LOCK_FENCE_LOST' };
				if (e && RETRY_CODES.has(e.code) && Date.now() < renameDeadline) {
					sleepMs(15);
					continue;
				}
				throw e;
			}
		}
		const post = verifyMatches(relPath, bound);
		if (!post.ok) {
			try { fs.renameSync(relPath, file); } catch { /* ignore */ }
			return { released: false, code: 'LOCK_FENCE_LOST' };
		}
		try {
			fs.unlinkSync(relPath);
		} catch (e) {
			if (!e || e.code === 'ENOENT' || RETRY_CODES.has(e.code)) {
				/* best-effort: next acquirer or breaker cleans stale .rel */
			} else {
				throw e;
			}
		}
		return { released: true };
	} finally {
		releaseBreak(brk);
	}
}

function tryBreakStale(file, kind, policy, rolledBack, me) {
	const info = inspectLock(file, kind, policy, rolledBack, me);
	if (info.missing || !info.stale) return false;
	const breakPath = `${file}.break`;
	const relPath = `${file}.rel`;
	const brk = acquireBreak(breakPath);
	if (!brk) return false;
	try {
		const again = inspectLock(file, kind, policy, rolledBack, me);
		if (again.missing || !again.stale) return false;
		const relSt = lstatOrNull(relPath);
		if (relSt && relSt.isSymbolicLink()) {
			throw makeFault(`symlink at release path: ${path.basename(relPath)}`);
		}
		if (relSt) {
			try { fs.rmSync(relPath, { recursive: true, force: true }); } catch { /* ignore */ }
		}
		if (again.legacyDir) {
			try {
				fs.renameSync(file, relPath);
			} catch (e) {
				if (e && e.code === 'ENOENT') return true;
				return false;
			}
			const moved = lstatOrNull(relPath);
			if (!moved || moved.isSymbolicLink() || !moved.isDirectory() || moved.dev !== again.stat.dev || moved.ino !== again.stat.ino) {
				try { fs.renameSync(relPath, file); } catch { /* ignore */ }
				return false;
			}
			const ownerSt = lstatOrNull(path.join(relPath, 'owner'));
			if (!ownerSt || !ownerSt.isSymbolicLink()) {
				fs.rmSync(relPath, { recursive: true, force: true });
			}
			return true;
		}
		try {
			fs.renameSync(file, relPath);
		} catch (e) {
			if (e && e.code === 'ENOENT') return true;
			return false;
		}
		const moved = lstatOrNull(relPath);
		if (!moved || moved.isSymbolicLink() || moved.dev !== again.stat.dev || moved.ino !== again.stat.ino) {
			try { fs.renameSync(relPath, file); } catch { /* ignore */ }
			return false;
		}
		try { fs.unlinkSync(relPath); } catch { /* ignore */ }
		return true;
	} finally {
		releaseBreak(brk);
	}
}

function tryCreateLock(file, payload) {
	const existing = lstatOrNull(file);
	if (existing && existing.isSymbolicLink()) {
		throw makeFault(`symlink at lock path: ${path.basename(file)}`);
	}
	const tmp = `${file}.${process.pid}.${crypto.randomBytes(6).toString('hex')}.tmp`;
	const tmpSt = lstatOrNull(tmp);
	if (tmpSt && tmpSt.isSymbolicLink()) {
		throw makeFault(`symlink at temp lock path: ${path.basename(tmp)}`);
	}
	const fd = fs.openSync(tmp, 'wx', 0o600);
	let createdStat;
	try {
		fs.writeSync(fd, payload);
		createdStat = fs.fstatSync(fd);
	} finally {
		fs.closeSync(fd);
	}
	try {
		fs.linkSync(tmp, file);
		try { fs.unlinkSync(tmp); } catch { /* ignore */ }
		const st = fs.lstatSync(file);
		if (st.isSymbolicLink() || !st.isFile()) {
			throw makeFault(`symlink or non-file at lock path: ${path.basename(file)}`);
		}
		return { created: true, dev: st.dev, ino: st.ino };
	} catch (e) {
		try { fs.unlinkSync(tmp); } catch { /* ignore */ }
		if (e && LINK_FALLBACK_CODES.has(e.code)) {
			try {
				const fd2 = fs.openSync(file, 'wx', 0o600);
				try {
					fs.writeSync(fd2, payload);
					createdStat = fs.fstatSync(fd2);
				} finally {
					fs.closeSync(fd2);
				}
				return { created: true, dev: createdStat.dev, ino: createdStat.ino };
			} catch (e2) {
				const lst2 = lstatOrNull(file);
				if (lst2 && lst2.isSymbolicLink()) {
					throw makeFault(`symlink at lock path: ${path.basename(file)}`);
				}
				if (e2 && RETRY_CODES.has(e2.code)) return { created: false, code: e2.code };
				throw e2;
			}
		}
		const lst = lstatOrNull(file);
		if (lst && lst.isSymbolicLink()) {
			throw makeFault(`symlink at lock path: ${path.basename(file)}`);
		}
		if (e && RETRY_CODES.has(e.code)) return { created: false, code: e.code };
		throw e;
	}
}

function acquireRealLock({ common, name, kind, waitMs = 3000, token, pid } = {}) {
	const policy = kindPolicy(kind);
	if (!common || !name) throw new Error('acquireRealLock requires common and name');
	const latch = rollbackActive(common);
	if (latch.hookFault) throw makeFault(latch.reason || 'rollback latch fault', 'LOCK_LATCH_FAULT');
	const rolledBack = latch.active === true;

	const file = path.join(String(common), String(name));
	const lockObj = buildLock({ kind, token });
	if (Number.isInteger(pid) && pid > 0) lockObj.pid = pid;
	const payload = JSON.stringify(lockObj);
	if (Buffer.byteLength(payload, 'utf8') > LOCK_MAX_BYTES) {
		throw makeFault(`serialized v2 lock exceeds ${LOCK_MAX_BYTES} bytes`, 'LOCK_OVERSIZE');
	}
	const me = identity();
	const wait = Math.max(0, Number(waitMs) || 0);
	const deadline = Date.now() + wait;

	for (;;) {
		const res = tryCreateLock(file, payload);
		if (res.created) {
			const expected = { pid: lockObj.pid, token: lockObj.token, dev: res.dev, ino: res.ino };
			return {
				file,
				token: lockObj.token,
				dev: res.dev,
				ino: res.ino,
				pid: lockObj.pid,
				assertHeld() {
					const check = verifyMatches(file, expected);
					if (!check.ok) throw makeCodeError(`lock fence lost for ${name}`, 'LOCK_FENCE_LOST');
				},
				release() {
					return releaseLockVerified(file, expected);
				},
			};
		}
		const broke = tryBreakStale(file, kind, policy, rolledBack, me);
		if (broke) continue;
		if (Date.now() >= deadline) {
			throw makeCodeError(`${name} is held by another process; waited ${waitMs} ms`, 'LOCK_HELD');
		}
		sleepMs(Math.min(20, Math.max(1, deadline - Date.now())));
	}
}

function withLock(opts, fn) {
	const handle = acquireRealLock(opts);
	let out;
	try {
		out = fn(handle);
	} catch (e) {
		try { handle.release(); } catch { /* keep callback error */ }
		throw e;
	}
	if (out && typeof out.then === 'function') {
		return out.finally(() => {
			handle.release();
		});
	}
	handle.release();
	return out;
}

function cli(argv) {
	const [mode, ...rest] = argv;
	if (mode === '--reset-latch' && rest.length === 1) {
		const res = resetRollbackLatch({ common: rest[0] });
		if (res.ok) {
			process.stdout.write('lock-core: rollback latch lifted\n');
			return 0;
		}
		process.stderr.write(`lock-core: not lifted: ${res.reason}\n`);
		return res.exitCode || 1;
	}
	if (mode === '--acquire-push' && rest.length >= 3) {
		const [common, name, pidArg] = rest;
		const holderPid = /^\d+$/.test(String(pidArg || '')) && Number(pidArg) > 0 ? Number(pidArg) : process.ppid;
		try {
			const h = acquireRealLock({ common, name, kind: 'push', waitMs: 250, pid: holderPid });
			process.stdout.write(`${h.pid}:${h.token}:${h.dev}:${h.ino}\n`);
			return 0;
		} catch (e) {
			if (e && e.hookFault && e.exitCode === 2) {
				process.stderr.write(`Push blocked: ${e.message}\n`);
				return 2;
			}
			return 1;
		}
	}
	if (mode === '--release-push' && rest.length >= 3) {
		const [common, name, handleStr] = rest;
		const parts = String(handleStr || '').trim().split(':');
		if (parts.length !== 4) return 1;
		const expected = { pid: Number(parts[0]), token: parts[1], dev: Number(parts[2]), ino: Number(parts[3]) };
		try {
			releaseLockVerified(path.join(String(common), String(name)), expected);
			return 0;
		} catch (e) {
			if (e && e.hookFault && e.exitCode === 2) {
				process.stderr.write(`Push blocked: ${e.message}\n`);
				return 2;
			}
			return 1;
		}
	}
	process.stderr.write('usage: node lock-core.cjs --reset-latch <common>\n');
	return 2;
}

module.exports = {
	LOCK_VERSION,
	LOCK_MAX_BYTES,
	BREAK_TTL_MS,
	BOOT_DRIFT_MS,
	FUTURE_MTIME_SKEW_MS,
	RETRY_CODES,
	kindPolicy,
	getOsBootId,
	identity,
	buildLock,
	acquireRealLock,
	withLock,
	rollbackActive,
	tripRollbackLatch,
	resetRollbackLatch,
};

if (require.main === module) process.exitCode = cli(process.argv.slice(2));
