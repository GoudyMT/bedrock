// Warm-Lane Pipelining U1 (SPOF-12, RED phase): the hardened lock core user/kit-tools/lock-core.cjs. The module does not exist
// when these tests are written, so each one proves the file is there before it loads it: a missing module or export fails on an
// assertion, never on a load error. Every case runs on a real folder (no mocks of the lock), as the SPOF-12 proof did.
//
// The contract these tests pin (the brief names the behaviour and the formats; these are the shapes. CommonJS, node built-ins only):
//   LOCK_VERSION (2), LOCK_MAX_BYTES (512), BREAK_TTL_MS (2000), BOOT_DRIFT_MS (120000), FUTURE_MTIME_SKEW_MS (30000),
//   RETRY_CODES (EEXIST, EPERM, EACCES, EBUSY; a Set or an array)
//   kindPolicy(kind)           { leaseMs, deadMs }: events, loop and ci-fix 60000 / 1500; push 180000 / 15000; another kind throws
//   getOsBootId()              a stable printable-ASCII string for this boot
//   identity()                 { pid, startTimeMs (performance.timeOrigin, rounded), bootId, bootEpochMs, host } of this process
//   buildLock({ kind, token }) the v2 lock object of this process now: exactly { v, pid, token, at, atMs, startTimeMs, bootId,
//                              bootEpochMs, host, leaseMs, kind }
//   acquireRealLock({ common, name, kind, waitMs })   takes <common>/<name> now (sync); returns a handle { file, token, release(),
//                              assertHeld() }; waits up to waitMs for a live holder, then throws an Error with code LOCK_HELD and the
//                              message "<name> is held by another process; waited <waitMs> ms"
//   withLock({ common, name, kind, waitMs }, fn)      runs fn(handle) under the lock; returns fn's value (a promise when fn's is one;
//                              the lock is released when it settles); releases on a throw too
//   handle.release()           { released: true }; when the lock is no longer this holder's (pid, token and the (dev, ino) it made)
//                              it leaves the other lock alone and returns { released: false, code: 'LOCK_FENCE_LOST' }, never throws
//   handle.assertHeld()        throws an Error with code LOCK_FENCE_LOST when the lock is no longer this holder's
//   rollbackActive(common)     { active } read from <common>/spof12-lock-resilience-rollback.json: absent or { active: false } is off;
//                              active, corrupt, non-ASCII or over 4096 bytes is on; a link or a non-file is on with
//                              { exitCode: 2, hookFault: true }
//   tripRollbackLatch({ common, reason })  writes { active: true, reason, at } with wx, 0o600, printable ASCII, 4096 bytes at most
//   resetRollbackLatch({ common, env, isTTY })  { ok, exitCode?, hookFault?, reason }: the owner at a terminal only
//   node lock-core.cjs --reset-latch <common>  the same, from the command line (exit 0 lifted, 1 refused, 2 a faulty latch)
// A fault of the symlink kind is an Error with exitCode 2 and hookFault true. The files beside the lock are <name>.break (the
// 2 s break lock), <name>.rel (the lock renamed for release) and a temp file, linked into place (fs.linkSync, with the wx open
// 0o600 as the fallback where link is not supported); lock-core calls fs.openSync, fs.linkSync and the other fs functions through
// the fs module object, so a test can stand in for one.
import { test } from './harness.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { spawn, spawnSync } from 'node:child_process';
import kitTemp from '../project/.claude/kit-temp.cjs';

kitTemp.sessionRoot();
const require = createRequire(import.meta.url);
const CORE = path.resolve('user/kit-tools/lock-core.cjs');
const NAME = 'kit-events.lock';
const LATCH = 'spof12-lock-resilience-rollback.json';
const AGENT_ENV = ['CLAUDE_CODE_SESSION_ID', 'ANTIGRAVITY_CONVERSATION_ID', 'GROK_SESSION_ID', 'CLAUDECODE', 'AI_AGENT', 'CODEX_THREAD_ID', 'CURSOR_AGENT', 'GEMINI_CLI', 'CI', 'GITHUB_ACTIONS', 'GITLAB_CI', 'TF_BUILD'];

function load(names = []) {
	assert.ok(fs.existsSync(CORE), 'user/kit-tools/lock-core.cjs does not exist yet');
	const L = require(CORE);
	for (const n of names) assert.equal(typeof L[n], 'function', `lock-core.cjs must export the function ${n}`);
	return L;
}
const commonDir = () => fs.realpathSync.native(kitTemp.makeTemp('lock-core-'));
const readJson = (file) => JSON.parse(fs.readFileSync(file, 'utf8'));
const deadPid = () => Number(spawnSync(process.execPath, ['-p', 'process.pid'], { encoding: 'utf8' }).stdout);
const setAge = (file, ageMs) => { const t = (Date.now() - ageMs) / 1000; fs.utimesSync(file, t, t); };
// A lock file as a holder wrote it ageMs ago: the v2 lock of this process with the fields in over replaced.
function plant(L, common, over = {}, { ageMs = 5000, kind = 'events', mtimeAgeMs, name = NAME, raw } = {}) {
	const at = Date.now() - ageMs;
	const file = path.join(common, name);
	fs.writeFileSync(file, raw !== undefined ? raw : JSON.stringify({ ...L.buildLock({ kind }), atMs: at, at: new Date(at).toISOString(), ...over }));
	setAge(file, mtimeAgeMs !== undefined ? mtimeAgeMs : ageMs);
	return file;
}
// What a try to take the lock came to: 'taken' (the lock now holds this caller), 'held' (LOCK_HELD) or the error's text.
function attempt(L, common, { kind = 'events', waitMs = 250, name = NAME } = {}) {
	try {
		const h = L.acquireRealLock({ common, name, kind, waitMs });
		const mine = readJson(path.join(common, name)).token === h.token;
		h.release();
		return mine ? 'taken' : 'taken, but the file does not hold the new token';
	} catch (e) {
		return e && e.code === 'LOCK_HELD' ? 'held' : `error ${e && e.code} ${e && e.message}`;
	}
}
// A link at `at` that points at a target holding something a write or a delete would change; null when links need a privilege here.
function plantLink(common, at) {
	const target = path.join(common, 'link-target');
	if (process.platform === 'win32') fs.mkdirSync(target); else fs.writeFileSync(target, 'precious');
	try {
		fs.symlinkSync(target, at, process.platform === 'win32' ? 'junction' : 'file');
	} catch (e) {
		if (e.code === 'EPERM' || e.code === 'EACCES') return null;
		throw e;
	}
	return { target, intact: () => (process.platform === 'win32' ? fs.readdirSync(target).length === 0 : fs.readFileSync(target, 'utf8') === 'precious'), isLink: () => fs.lstatSync(at).isSymbolicLink() };
}
const faultOf = (fn) => { try { fn(); return null; } catch (e) { return e; } };
const isSymlinkFault = (e) => Boolean(e) && e.exitCode === 2 && e.hookFault === true;
// Stands in for fs functions for the length of run: plan[name](args, callNumber) returns an Error to throw, or nothing to go on.
function withFsSpy(plan, run) {
	const orig = {};
	const calls = {};
	for (const name of Object.keys(plan)) {
		orig[name] = fs[name];
		calls[name] = [];
		fs[name] = function spy(...a) {
			calls[name].push(a);
			const err = plan[name](a, calls[name].length);
			if (err) throw err;
			return orig[name].apply(this, a);
		};
	}
	try { return run(calls); } finally { for (const n of Object.keys(orig)) fs[n] = orig[n]; }
}
const codeErr = (code) => Object.assign(new Error(`${code}: injected`), { code });
const isWx = (flag) => flag === 'wx' || flag === (fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL);

// why: catches SPOF-12 (the lock core is zero-dependency CommonJS, pure ASCII, and names the numbers the brief locked)
// why: guards rule:security-standards lock-core.cjs is zero-dep ASCII CommonJS with locked lease constants
test('lock-core.cjs is zero-dependency CommonJS with the locked constants and per-kind lease and dead-holder windows', () => {
	const L = load(['kindPolicy', 'getOsBootId', 'identity', 'buildLock']);
	const src = fs.readFileSync(CORE, 'utf8');
	assert.equal(L.LOCK_VERSION, 2);
	assert.equal(L.LOCK_MAX_BYTES, 512);
	assert.equal(L.BREAK_TTL_MS, 2000, 'the .break lock lives 2 s');
	assert.equal(L.BOOT_DRIFT_MS, 120000, 'a boot time more than 120 s apart is another boot');
	assert.equal(L.FUTURE_MTIME_SKEW_MS, 30000);
	assert.deepEqual([...L.RETRY_CODES].sort(), ['EACCES', 'EBUSY', 'EEXIST', 'EPERM']);
	for (const kind of ['events', 'loop', 'ci-fix']) assert.deepEqual(L.kindPolicy(kind), { leaseMs: 60000, deadMs: 1500 }, `${kind}: a 60 s lease, a dead holder reclaimed past 1.5 s`);
	assert.deepEqual(L.kindPolicy('push'), { leaseMs: 180000, deadMs: 15000 }, 'push: a 180 s lease, a dead holder reclaimed past 15 s');
	assert.throws(() => L.kindPolicy('no-such-kind'), 'an unknown kind is refused');
	const deps = [...src.matchAll(/\brequire\(\s*['"]([^'"]+)['"]\s*\)/g)].map((m) => m[1].replace(/^node:/, ''));
	assert.ok(deps.length > 0 && deps.every((d) => ['fs', 'path', 'os', 'crypto', 'child_process', './tool-helpers.cjs'].includes(d)), `only node built-ins or sibling tool-helpers.cjs are required, got ${deps.join(', ')}`);
	assert.doesNotMatch(src, /^\s*import\s/m, 'CommonJS: no import statement, so a hook can require it');
	assert.equal([...src].filter((c) => c.charCodeAt(0) > 126 || (c.charCodeAt(0) < 32 && c !== '\n' && c !== '\r' && c !== '\t')).length, 0, 'the file is pure ASCII');
	assert.doesNotMatch(src, /[A-Za-z]:\\Users\\|\/home\/[a-z]|\/Users\/[A-Za-z]/, 'no host path in the file');
	// The boot id and the identity of this process.
	const id = L.getOsBootId();
	assert.match(id, /^[\x21-\x7e]{1,128}$/, 'the boot id is printable ASCII');
	assert.equal(L.getOsBootId(), id, 'and stable across calls');
	const me = L.identity();
	assert.equal(me.pid, process.pid);
	assert.ok(Math.abs(me.startTimeMs - Math.round(performance.timeOrigin)) <= 1, 'the start time is performance.timeOrigin');
	assert.equal(me.bootId, id);
	assert.ok(Math.abs(me.bootEpochMs - (Date.now() - os.uptime() * 1000)) < 120000, 'the boot time is now less the uptime');
});

// why: catches SPOF-12 (the v2 lock format contract kit-lock-v2.json: eleven fields, 512 bytes, printable ASCII, mode 0600)
test('a held lock is the v2 format: eleven fields, at most 512 bytes of printable ASCII, 0600, and it is gone after release', () => {
	const L = load(['acquireRealLock']);
	const common = commonDir();
	const file = path.join(common, NAME);
	const h = L.acquireRealLock({ common, name: NAME, kind: 'events', waitMs: 300 });
	const raw = fs.readFileSync(file);
	const lock = JSON.parse(raw.toString('utf8'));
	assert.deepEqual(Object.keys(lock).sort(), ['at', 'atMs', 'bootEpochMs', 'bootId', 'host', 'kind', 'leaseMs', 'pid', 'startTimeMs', 'token', 'v']);
	assert.equal(lock.v, 2);
	assert.equal(lock.pid, process.pid);
	assert.match(lock.token, /^[0-9a-f]{16,}$/);
	assert.equal(h.token, lock.token, 'the handle carries the token the file holds');
	assert.equal(lock.kind, 'events');
	assert.equal(lock.leaseMs, 60000);
	assert.ok(Number.isFinite(lock.atMs) && Math.abs(lock.atMs - Date.now()) < 5000, 'atMs is finite and now');
	assert.ok(Math.abs(Date.parse(lock.at) - lock.atMs) < 1000, 'at is the same instant as an ISO string');
	assert.ok(Math.abs(lock.startTimeMs - Math.round(performance.timeOrigin)) <= 1, 'startTimeMs is performance.timeOrigin');
	assert.ok(Number.isFinite(lock.bootEpochMs) && Math.abs(lock.bootEpochMs - (Date.now() - os.uptime() * 1000)) < 120000, 'bootEpochMs is the boot time');
	assert.equal(lock.bootId, L.getOsBootId());
	assert.ok(typeof lock.host === 'string' && lock.host.length > 0);
	assert.ok(raw.length <= 512, `the lock is ${raw.length} bytes, 512 at most`);
	assert.match(raw.toString('latin1'), /^[\x20-\x7e\r\n]*$/, 'printable ASCII only');
	if (process.platform !== 'win32') assert.equal(fs.statSync(file).mode & 0o777, 0o600, 'the lock is 0600');
	assert.deepEqual(fs.readdirSync(common), [NAME], 'no temp, break or release file beside the lock');
	assert.deepEqual(Object.keys(L.buildLock({ kind: 'events' })).sort(), Object.keys(lock).sort(), 'buildLock gives the same eleven fields');
	assert.equal(h.release().released, true);
	assert.deepEqual(fs.readdirSync(common), [], 'release leaves nothing behind');
});

// why: catches SPOF-12 (withLock keeps the event log's contract: the value back, a promise held until it settles, release on a throw)
test('withLock returns the callback value, holds the lock until a promise settles, releases on a throw, and a second taker waits', async () => {
	const L = load(['withLock']);
	const common = commonDir();
	const opts = { common, name: NAME, kind: 'events', waitMs: 250 };
	const file = path.join(common, NAME);
	let inside = null;
	assert.equal(L.withLock(opts, () => { inside = readJson(file); return 'done'; }), 'done');
	assert.equal(inside.v, 2);
	assert.equal(fs.existsSync(file), false, 'released when the callback returns');
	const slow = L.withLock(opts, async () => { await new Promise((r) => setTimeout(r, 60)); return 'late'; });
	assert.equal(fs.existsSync(file), true, 'held while the promise is pending');
	assert.equal(attempt(L, common), 'held', 'a second taker in the same process finds it held');
	assert.equal(await slow, 'late');
	assert.equal(fs.existsSync(file), false, 'released when the promise resolves');
	assert.throws(() => L.withLock(opts, () => { throw new Error('boom'); }), /boom/);
	assert.equal(fs.existsSync(file), false, 'released after a throw');
	await assert.rejects(L.withLock(opts, async () => { throw new Error('later'); }), /later/);
	assert.equal(fs.existsSync(file), false, 'released after a rejection');
	const held = L.acquireRealLock(opts);
	const err = faultOf(() => L.acquireRealLock(opts));
	assert.ok(err && err.code === 'LOCK_HELD' && /kit-events\.lock is held by another process; waited 250 ms/.test(err.message), `the held error: ${err && err.message}`);
	held.release();
});

// why: catches SPOF-12 (the lock is linked into place whole: no empty file a reader can take for a stale lock; wx is the fallback)
test('the lock is written to a temp file with wx 0600 and linked into place, with wx open as the fallback where link is not supported', () => {
	const L = load(['acquireRealLock']);
	withFsSpy({ openSync: () => null, linkSync: () => null }, (calls) => {
		const common = commonDir();
		const h = L.acquireRealLock({ common, name: NAME, kind: 'events', waitMs: 300 });
		const wx = calls.openSync.filter((a) => isWx(a[1]));
		assert.ok(wx.length >= 1 && wx.every((a) => a[2] === 0o600), `the temp file is opened wx with mode 0600: ${JSON.stringify(calls.openSync.map((a) => [path.basename(String(a[0])), a[1], a[2]]))}`);
		assert.ok(calls.linkSync.length >= 1, 'the temp file is linked into place');
		assert.equal(path.basename(String(calls.linkSync[0][1])), NAME, 'the link target is the lock');
		h.release();
		assert.deepEqual(fs.readdirSync(common), [], 'no temp file is left');
	});
	for (const code of ['EXDEV', 'ENOTSUP', 'ENOSYS']) {
		withFsSpy({ linkSync: () => codeErr(code), openSync: () => null }, (calls) => {
			const common = commonDir();
			const file = path.join(common, NAME);
			const h = L.acquireRealLock({ common, name: NAME, kind: 'events', waitMs: 300 });
			assert.ok(calls.openSync.some((a) => String(a[0]) === file && isWx(a[1]) && a[2] === 0o600), `${code}: the lock is created by a wx open of its own path, mode 0600`);
			assert.equal(readJson(file).v, 2, `${code}: and it is a whole v2 lock`);
			h.release();
		});
	}
});

// why: catches SPOF-12 (a transient EPERM, EACCES or EBUSY, as Windows gives a delete-pending file, is retried; any other fault is thrown)
test('RETRY_CODES: a transient link failure is waited out, and an unknown fault is thrown at once', () => {
	const L = load(['acquireRealLock']);
	for (const code of ['EPERM', 'EACCES', 'EBUSY']) {
		withFsSpy({ linkSync: (a, n) => (n <= 2 ? codeErr(code) : null) }, () => {
			const common = commonDir();
			const h = L.acquireRealLock({ common, name: NAME, kind: 'events', waitMs: 3000 });
			assert.equal(readJson(path.join(common, NAME)).token, h.token, `${code}: the lock is taken after the transient failures`);
			h.release();
		});
	}
	withFsSpy({ linkSync: () => codeErr('EIO') }, (calls) => {
		const common = commonDir();
		const err = faultOf(() => L.acquireRealLock({ common, name: NAME, kind: 'events', waitMs: 3000 }));
		assert.ok(err && err.code === 'EIO', `an EIO is thrown, not retried: ${err && err.code}`);
		assert.ok(calls.linkSync.length <= 2, `and not retried ${calls.linkSync.length} times`);
	});
});

// why: catches SPOF-12 (who may take a lock over: a live holder in its lease never; a dead, reused, rebooted or hung one, once its window has passed)
test('a live holder is honoured until its lease ends; a dead, reused, rebooted or hung one is taken over after its window', () => {
	const L = load(['acquireRealLock', 'buildLock', 'identity']);
	const me = L.identity();
	const kid = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 60000)'], { stdio: 'ignore' });
	const faults = [];
	try {
		const cases = [
			// [name, lock fields, lock options, caller kind, want]
			['live, fresh', {}, {}, 'events', 'held'],
			['live, 30 s into a 60 s lease', {}, { ageMs: 30000 }, 'events', 'held'],
			['live, 70 s: hung past its lease', {}, { ageMs: 70000 }, 'events', 'taken'],
			['live, 70 s, a forged lease of 9e9 ms: the policy lease caps it', { leaseMs: 9e9 }, { ageMs: 70000 }, 'events', 'taken'],
			['live push holder, 100 s into a 180 s lease', {}, { ageMs: 100000, kind: 'push' }, 'push', 'held'],
			['live push holder, 200 s: hung past 180 s', {}, { ageMs: 200000, kind: 'push' }, 'push', 'taken'],
			['dead, 0.2 s: inside the 1.5 s window', { pid: deadPid() }, { ageMs: 200 }, 'events', 'held'],
			['dead, 5 s: past 1.5 s', { pid: deadPid() }, { ageMs: 5000 }, 'events', 'taken'],
			['dead push holder, 5 s: inside the 15 s window', { pid: deadPid() }, { ageMs: 5000, kind: 'push' }, 'push', 'held'],
			['dead push holder, 20 s: past 15 s', { pid: deadPid() }, { ageMs: 20000, kind: 'push' }, 'push', 'taken'],
			['pid reused: this pid, but it started an hour before the lock says', { startTimeMs: me.startTimeMs - 3600000 }, { ageMs: 5000 }, 'events', 'taken'],
			['pid kept, same start: a live holder', { startTimeMs: me.startTimeMs }, { ageMs: 5000 }, 'events', 'held'],
			['rebooted: the boot time is 130 s off', { bootId: 'another-boot', bootEpochMs: me.bootEpochMs - 130000 }, { ageMs: 5000 }, 'events', 'taken'],
			['clock jitter: another boot id but the boot time only 60 s off', { bootId: 'another-boot', bootEpochMs: me.bootEpochMs - 60000 }, { ageMs: 5000 }, 'events', 'held'],
			['another live process, start time not checkable, 5 s', { pid: kid.pid, startTimeMs: Date.now() - 3600000 }, { ageMs: 5000 }, 'events', 'held'],
			['another live process, 70 s: its lease is the limit', { pid: kid.pid, startTimeMs: Date.now() - 3600000 }, { ageMs: 70000 }, 'events', 'taken'],
			['a v1 lock (pid, token, at), live, 5 s', { atMs: undefined, v: undefined, startTimeMs: undefined, bootId: undefined, bootEpochMs: undefined, host: undefined, leaseMs: undefined, kind: undefined }, { ageMs: 5000 }, 'events', 'held'],
			['a v1 lock, live, 70 s by its file time', { atMs: undefined, v: undefined, startTimeMs: undefined, bootId: undefined, bootEpochMs: undefined, host: undefined, leaseMs: undefined, kind: undefined }, { ageMs: 70000 }, 'events', 'taken'],
			['a v1 lock, dead, 5 s', { pid: deadPid(), atMs: undefined, v: undefined, startTimeMs: undefined, bootId: undefined, bootEpochMs: undefined, host: undefined, leaseMs: undefined, kind: undefined }, { ageMs: 5000 }, 'events', 'taken'],
		];
		for (const [name, over, opts, kind, want] of cases) {
			const common = commonDir();
			plant(L, common, over, { ...opts });
			const got = attempt(L, common, { kind });
			if (got !== want) faults.push(`${name}: wanted ${want}, got ${got}`);
		}
	} finally {
		kid.kill();
	}
	assert.deepEqual(faults, [], `who may take a lock over:\n${faults.join('\n')}`);
});

// why: catches SPOF-12 (a lock that cannot be read as a v2 or v1 lock is no live holder: reclaimed once 1.5 s old, never at once)
test('a corrupt, empty, non-ASCII, oversize or non-finite lock is taken over after 1.5 s and not before', () => {
	const L = load(['acquireRealLock', 'buildLock']);
	const faults = [];
	const long = 'h'.repeat(600);
	const cases = [
		['not JSON, 5 s', { raw: 'not json at all' }, { ageMs: 5000 }, 'taken'],
		['not JSON, 0.1 s', { raw: 'not json at all' }, { ageMs: 100 }, 'held'],
		['empty, 5 s', { raw: '' }, { ageMs: 5000 }, 'taken'],
		['empty, 0.1 s: a writer may be between create and write', { raw: '' }, { ageMs: 100 }, 'held'],
		['a live fresh lock holding a non-ASCII byte, file 5 s old', { over: { host: `h${String.fromCharCode(233)}llo` } }, { ageMs: 100, mtimeAgeMs: 5000 }, 'taken'],
		['a live fresh lock over 512 bytes, file 5 s old', { over: { host: long } }, { ageMs: 100, mtimeAgeMs: 5000 }, 'taken'],
		['a live lock whose atMs is a string, file 5 s old', { over: { atMs: 'now' } }, { ageMs: 100, mtimeAgeMs: 5000 }, 'taken'],
		['a live lock whose atMs is not finite, file 5 s old', { raw: JSON.stringify({ ...L.buildLock({ kind: 'events' }), atMs: null }) }, { ageMs: 100, mtimeAgeMs: 5000 }, 'taken'],
	];
	for (const [name, how, opts, want] of cases) {
		const common = commonDir();
		plant(L, common, how.over || {}, { ...opts, raw: how.raw });
		const got = attempt(L, common);
		if (got !== want) faults.push(`${name}: wanted ${want}, got ${got}`);
	}
	assert.deepEqual(faults, [], `unreadable locks:\n${faults.join('\n')}`);
});

// why: catches SPOF-12 (a file time set to the future must not pin a lock for good: atMs is used when it is sane, else the lock is no holder)
test('a lock file dated an hour ahead cannot pin the lock: a sane atMs is used, with none the lock is taken over', () => {
	const L = load(['acquireRealLock', 'buildLock']);
	const faults = [];
	const ahead = -3600000;
	const v1 = { atMs: undefined, v: undefined, startTimeMs: undefined, bootId: undefined, bootEpochMs: undefined, host: undefined, leaseMs: undefined, kind: undefined };
	const cases = [
		['no atMs (a v1 lock), dead holder, dated +1 h', { ...v1, pid: deadPid() }, { ageMs: 5000, mtimeAgeMs: ahead }, 'taken'],
		['corrupt, dated +1 h', null, { ageMs: 5000, mtimeAgeMs: ahead, raw: 'x' }, 'taken'],
		['a sane atMs 5 s old, dead holder, dated +1 h', { pid: deadPid() }, { ageMs: 5000, mtimeAgeMs: ahead }, 'taken'],
		['a sane fresh atMs, live holder, dated +1 h: honoured', {}, { ageMs: 200, mtimeAgeMs: ahead }, 'held'],
	];
	for (const [name, over, opts, want] of cases) {
		const common = commonDir();
		plant(L, common, over || {}, opts);
		const got = attempt(L, common);
		if (got !== want) faults.push(`${name}: wanted ${want}, got ${got}`);
	}
	assert.deepEqual(faults, [], `future file times:\n${faults.join('\n')}`);
});

// why: catches SPOF-12 (LOCK_FENCE_LOST: a holder that hung past its lease is fenced; it cannot delete or trust the lock that took its place)
test('a holder hung past its lease is fenced: the new holder keeps its lock, and the old one learns LOCK_FENCE_LOST', () => {
	const L = load(['acquireRealLock']);
	const common = commonDir();
	const file = path.join(common, NAME);
	const opts = { common, name: NAME, kind: 'events', waitMs: 400 };
	const a = L.acquireRealLock(opts);
	assert.doesNotThrow(() => a.assertHeld(), 'a fresh holder holds');
	const mine = readJson(file);
	const old = Date.now() - 70000;
	fs.writeFileSync(file, JSON.stringify({ ...mine, atMs: old, at: new Date(old).toISOString() }));
	setAge(file, 70000);
	const b = L.acquireRealLock(opts);
	assert.notEqual(b.token, a.token, 'a second holder took the hung one over');
	const lost = faultOf(() => a.assertHeld());
	assert.ok(lost && lost.code === 'LOCK_FENCE_LOST', `assertHeld on the fenced holder: ${lost && lost.code}`);
	const r = a.release();
	assert.equal(r.released, false);
	assert.equal(r.code, 'LOCK_FENCE_LOST');
	assert.equal(readJson(file).token, b.token, 'the new holder still holds its lock');
	assert.doesNotThrow(() => b.assertHeld());
	assert.equal(b.release().released, true);
	assert.equal(fs.existsSync(file), false);
});

// why: catches SPOF-12 (release is verified on (dev, ino, pid, token) and renamed before it is unlinked, so a lock that is not ours is never deleted)
test('release verifies pid, token and inode: a replaced lock is left alone, and a clean release leaves no .rel, .break or temp file', () => {
	const L = load(['acquireRealLock']);
	// The same pid and token in a new file (a lock deleted and written again): not the file this holder made.
	let common = commonDir();
	let file = path.join(common, NAME);
	let h = L.acquireRealLock({ common, name: NAME, kind: 'events', waitMs: 300 });
	const body = fs.readFileSync(file, 'utf8');
	fs.writeFileSync(`${file}.copy`, body);
	fs.renameSync(`${file}.copy`, file);
	let r = h.release();
	assert.equal(r.released, false, 'a copy of the lock in another file is not the holder\'s lock');
	assert.equal(r.code, 'LOCK_FENCE_LOST');
	assert.equal(fs.readFileSync(file, 'utf8'), body, 'and it is left in place');
	assert.deepEqual(fs.readdirSync(common).sort(), [NAME], 'a refused release restores everything it moved');
	// Another holder's token in the same file.
	common = commonDir();
	file = path.join(common, NAME);
	h = L.acquireRealLock({ common, name: NAME, kind: 'events', waitMs: 300 });
	fs.writeFileSync(file, body.replace(/"token":"[0-9a-f]+"/, '"token":"other-holder"'));
	r = h.release();
	assert.equal(r.released, false);
	assert.match(fs.readFileSync(file, 'utf8'), /other-holder/, 'another token\'s lock is not removed');
	// A clean pair of acquires and releases leaves the folder empty.
	common = commonDir();
	for (let i = 0; i < 5; i++) assert.equal(L.acquireRealLock({ common, name: NAME, kind: 'events', waitMs: 300 }).release().released, true);
	assert.deepEqual(fs.readdirSync(common), []);
});

// why: catches SPOF-12 (a link in place of the lock, its .break file or its .rel file is a hook fault, exit 2: nothing is written or deleted through it)
test('a symlink at the lock, at .break (while taking a stale lock over) or at .rel (while releasing) is a fault with exitCode 2 and hookFault', () => {
	const L = load(['acquireRealLock', 'buildLock']);
	// At the lock itself.
	let common = commonDir();
	let link = plantLink(common, path.join(common, NAME));
	if (link === null) return;
	let err = faultOf(() => L.acquireRealLock({ common, name: NAME, kind: 'events', waitMs: 300 }));
	assert.ok(isSymlinkFault(err), `a link at the lock: ${err && err.code} exitCode ${err && err.exitCode} hookFault ${err && err.hookFault}`);
	assert.ok(link.intact() && link.isLink(), 'the link and its target are untouched');
	// At .break, with a stale lock waiting to be broken.
	common = commonDir();
	plant(L, common, { pid: deadPid() }, { ageMs: 5000 });
	link = plantLink(common, path.join(common, `${NAME}.break`));
	err = faultOf(() => L.acquireRealLock({ common, name: NAME, kind: 'events', waitMs: 300 }));
	assert.ok(isSymlinkFault(err), `a link at .break: ${err && err.code} exitCode ${err && err.exitCode} hookFault ${err && err.hookFault}`);
	assert.ok(link.intact() && link.isLink(), 'the .break link and its target are untouched');
	assert.equal(readJson(path.join(common, NAME)).v, 2, 'the stale lock is left as it was');
	// At .rel, when the holder releases.
	common = commonDir();
	const h = L.acquireRealLock({ common, name: NAME, kind: 'events', waitMs: 300 });
	link = plantLink(common, path.join(common, `${NAME}.rel`));
	err = faultOf(() => h.release());
	assert.ok(isSymlinkFault(err), `a link at .rel: ${err && err.code} exitCode ${err && err.exitCode} hookFault ${err && err.hookFault}`);
	assert.ok(link.intact() && link.isLink(), 'the .rel link and its target are untouched');
});

// why: catches SPOF-12 (the .break lock serializes two takers of one stale lock, and a break lock left by a dead breaker ends after 2 s)
test('a fresh .break holds a second taker off a stale lock, and a .break older than 2 s is cleared', () => {
	const L = load(['acquireRealLock', 'buildLock']);
	let common = commonDir();
	plant(L, common, { pid: deadPid() }, { ageMs: 5000 });
	const brk = path.join(common, `${NAME}.break`);
	fs.writeFileSync(brk, 'another taker is breaking this lock');
	setAge(brk, 200);
	assert.equal(attempt(L, common, { waitMs: 100 }), 'held', 'a break in progress (0.2 s old) is waited for');
	assert.ok(fs.existsSync(path.join(common, NAME)), 'and the stale lock is not broken twice');
	common = commonDir();
	plant(L, common, { pid: deadPid() }, { ageMs: 5000 });
	const old = path.join(common, `${NAME}.break`);
	fs.writeFileSync(old, 'a breaker that died');
	setAge(old, 5000);
	assert.equal(attempt(L, common, { waitMs: 300 }), 'taken', 'a .break over 2 s old is cleared and the stale lock is taken over');
	assert.equal(fs.existsSync(old), false, 'no .break is left');
	assert.deepEqual(fs.readdirSync(common), [], 'and nothing else');
});

// why: catches SPOF-12 (R2 note b/a: the rollback latch file is read fail-closed, and a link or a folder in its place is a hookFault)
test('rollbackActive reads the latch: absent or inactive is off; active, corrupt, non-ASCII or oversize is on; a link or a folder is on with exitCode 2', () => {
	const L = load(['rollbackActive']);
	const faults = [];
	const check = (name, put, want) => {
		const common = commonDir();
		if (put) put(path.join(common, LATCH), common);
		const r = L.rollbackActive(common);
		for (const [k, v] of Object.entries(want)) if (r[k] !== v) faults.push(`${name}: ${k} wanted ${v}, got ${r[k]}`);
	};
	check('no latch file', null, { active: false });
	check('{ active: false }', (f) => fs.writeFileSync(f, JSON.stringify({ active: false, reason: 'x', at: '2026-12-14T00:00:00.000Z' })), { active: false });
	check('{ active: true }', (f) => fs.writeFileSync(f, JSON.stringify({ active: true, reason: 'x', at: '2026-12-14T00:00:00.000Z' })), { active: true });
	check('corrupt JSON', (f) => fs.writeFileSync(f, 'not json'), { active: true });
	check('non-ASCII', (f) => fs.writeFileSync(f, JSON.stringify({ active: false, reason: `caf${String.fromCharCode(233)}`, at: 'x' })), { active: true });
	check('over 4096 bytes', (f) => fs.writeFileSync(f, JSON.stringify({ active: false, reason: 'r'.repeat(5000), at: 'x' })), { active: true });
	check('a folder', (f) => fs.mkdirSync(f), { active: true, exitCode: 2, hookFault: true });
	const common = commonDir();
	const link = plantLink(common, path.join(common, LATCH));
	if (link !== null) {
		const r = L.rollbackActive(common);
		if (!(r.active === true && r.exitCode === 2 && r.hookFault === true)) faults.push(`a link: ${JSON.stringify(r)}`);
		if (!link.intact()) faults.push('a link: the target was changed');
	}
	assert.deepEqual(faults, [], `the latch:\n${faults.join('\n')}`);
});

// why: catches SPOF-12 (an active latch puts back v1 behaviour: a dead holder only after 30 s, a live one never; the link guard stays on)
test('with the latch active the lock behaves as v1 (30 s) and still refuses a link; a faulty latch is a hookFault', () => {
	const L = load(['acquireRealLock', 'buildLock', 'tripRollbackLatch']);
	const trip = (common) => assert.equal(L.tripRollbackLatch({ common, reason: 'test' }).ok, true);
	let common = commonDir();
	trip(common);
	plant(L, common, { pid: deadPid() }, { ageMs: 5000 });
	assert.equal(attempt(L, common, { waitMs: 250 }), 'held', 'latch on: a dead holder 5 s old is not taken over (v1 waits 30 s)');
	common = commonDir();
	trip(common);
	plant(L, common, { pid: deadPid() }, { ageMs: 40000 });
	assert.equal(attempt(L, common, { waitMs: 250 }), 'taken', 'latch on: a dead holder 40 s old is taken over');
	common = commonDir();
	trip(common);
	plant(L, common, {}, { ageMs: 40000 });
	assert.equal(attempt(L, common, { waitMs: 250 }), 'held', 'latch on: a live holder is never broken, as in v1, whatever its lease');
	common = commonDir();
	trip(common);
	const link = plantLink(common, path.join(common, NAME));
	if (link !== null) {
		const err = faultOf(() => L.acquireRealLock({ common, name: NAME, kind: 'events', waitMs: 250 }));
		assert.ok(isSymlinkFault(err), 'latch on: a link at the lock is still a fault with exitCode 2');
		assert.ok(link.intact());
	}
	common = commonDir();
	fs.mkdirSync(path.join(common, LATCH));
	const bad = faultOf(() => L.acquireRealLock({ common, name: NAME, kind: 'events', waitMs: 250 }));
	assert.ok(isSymlinkFault(bad), `a folder where the latch should be stops the lock with exitCode 2 and hookFault: ${bad && bad.message}`);
});

// why: guards SPOF-12 (the latch is the owner's to lift, at a terminal, in a shell no agent or CI run holds: 12 environments and a non-TTY are refused)
test('tripRollbackLatch writes a bounded ASCII latch, and resetRollbackLatch lifts it only for the owner at a terminal', () => {
	const L = load(['tripRollbackLatch', 'resetRollbackLatch', 'rollbackActive']);
	const common = commonDir();
	const file = path.join(common, LATCH);
	assert.equal(L.tripRollbackLatch({ common, reason: `caf${String.fromCharCode(233)} ${'long '.repeat(2000)}` }).ok, true);
	const raw = fs.readFileSync(file);
	assert.ok(raw.length <= 4096, `the latch is ${raw.length} bytes, 4096 at most`);
	assert.match(raw.toString('latin1'), /^[\x20-\x7e\r\n]*$/, 'printable ASCII only: the reason is cleaned');
	const doc = JSON.parse(raw.toString('utf8'));
	assert.deepEqual(Object.keys(doc).sort(), ['active', 'at', 'reason']);
	assert.equal(doc.active, true);
	assert.ok(!Number.isNaN(Date.parse(doc.at)), 'at is a time');
	if (process.platform !== 'win32') assert.equal(fs.statSync(file).mode & 0o777, 0o600);
	assert.equal(L.rollbackActive(common).active, true);
	assert.equal(L.tripRollbackLatch({ common, reason: 'again' }).ok, true, 'a second trip is fine');
	assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).reason.startsWith('caf'), true, 'and keeps the first reason');
	// Refused: no terminal, and each agent or CI marker.
	assert.equal(L.resetRollbackLatch({ common, env: {}, isTTY: false }).ok, false, 'no terminal');
	const lifted = [];
	for (const k of AGENT_ENV) if (L.resetRollbackLatch({ common, env: { [k]: '1' }, isTTY: true }).ok) lifted.push(k);
	assert.deepEqual(lifted, [], 'an agent or CI environment lifts nothing');
	assert.ok(fs.existsSync(file), 'the latch is still there');
	// The owner at a terminal.
	const done = L.resetRollbackLatch({ common, env: {}, isTTY: true });
	assert.equal(done.ok, true);
	assert.equal(fs.existsSync(file), false);
	assert.equal(L.rollbackActive(common).active, false);
	// A latch that is a folder or a link is a fault, not lifted.
	const bad = commonDir();
	fs.mkdirSync(path.join(bad, LATCH));
	const r = L.resetRollbackLatch({ common: bad, env: {}, isTTY: true });
	assert.equal(r.ok, false);
	assert.equal(r.exitCode, 2);
	assert.equal(r.hookFault, true);
	assert.ok(fs.existsSync(path.join(bad, LATCH)));
});

// why: guards SPOF-12 (the command line reset is the owner's at a terminal: with no terminal, as here, it lifts nothing)
test('node lock-core.cjs --reset-latch with no terminal refuses and leaves the latch', () => {
	const L = load(['tripRollbackLatch']);
	const common = commonDir();
	L.tripRollbackLatch({ common, reason: 'cli' });
	const env = { ...process.env };
	for (const k of AGENT_ENV) delete env[k];
	const r = spawnSync(process.execPath, [CORE, '--reset-latch', common], { encoding: 'utf8', env, input: '', timeout: 30000 });
	assert.notEqual(r.status, 0, `no terminal: refused (${r.stdout}${r.stderr})`);
	assert.match(`${r.stdout}${r.stderr}`, /terminal/i, 'it says why');
	assert.ok(fs.existsSync(path.join(common, LATCH)), 'the latch is still there');
	const none = spawnSync(process.execPath, [CORE], { encoding: 'utf8', env, input: '', timeout: 30000 });
	assert.notEqual(none.status, 0, 'no arguments is a usage error');
});

// why: catches SPOF-12 (the lock serializes real processes: four of them add to one counter 25 times each and lose nothing)
test('four processes taking the lock 25 times each never overlap: the counter reaches 100 and nothing is left behind', async () => {
	load();
	const common = commonDir();
	const counter = path.join(common, 'counter.txt');
	fs.writeFileSync(counter, '0');
	const code = [
		"const L = require(process.argv[1]); const fs = require('fs'); const c = process.argv[2];",
		'for (let i = 0; i < 25; i++) L.withLock({ common: c, name: "kit-events.lock", kind: "events", waitMs: 30000 }, () => {',
		"  const n = Number(fs.readFileSync(c + '/counter.txt', 'utf8')); const end = Date.now() + 2; while (Date.now() < end);",
		"  fs.writeFileSync(c + '/counter.txt', String(n + 1)); });",
	].join('\n');
	const runs = [0, 1, 2, 3].map(() => new Promise((resolve) => {
		const p = spawn(process.execPath, ['-e', code, CORE, common], { stdio: ['ignore', 'pipe', 'pipe'] });
		let err = '';
		p.stderr.on('data', (d) => { err += d; });
		p.on('close', (status) => resolve({ status, err }));
	}));
	const results = await Promise.all(runs);
	assert.deepEqual(results.map((r) => [r.status, r.err]), Array.from({ length: 4 }, () => [0, '']), 'every process finished clean');
	assert.equal(fs.readFileSync(counter, 'utf8'), '100', 'no increment was lost to an overlap');
	assert.deepEqual(fs.readdirSync(common).sort(), ['counter.txt'], 'no lock, temp, break or release file is left');
});

// why: catches SPOF-12 (Windows AV EBUSY/EPERM on release renameSync retries cleanly, and EBUSY on final .rel unlink is best-effort so withLock never crashes after work committed)
test('release retries transient EBUSY on renameSync and treats EBUSY on final .rel unlink as best-effort', () => {
	const L = load();
	const common = commonDir();
	const h = L.acquireRealLock({ common, name: NAME, kind: 'events', waitMs: 500 });
	let renameFails = 2;
	const origRename = fs.renameSync;
	const origUnlink = fs.unlinkSync;
	let r;
	try {
		fs.renameSync = (src, dst) => {
			if (src === h.file && renameFails > 0) {
				renameFails--;
				const err = new Error('busy');
				err.code = 'EBUSY';
				throw err;
			}
			return origRename(src, dst);
		};
		fs.unlinkSync = (target) => {
			if (target === `${h.file}.rel`) {
				const err = new Error('busy');
				err.code = 'EBUSY';
				throw err;
			}
			return origUnlink(target);
		};
		r = h.release();
	} finally {
		fs.renameSync = origRename;
		fs.unlinkSync = origUnlink;
	}
	assert.equal(renameFails, 0, 'both transient EBUSY renames were retried');
	assert.deepEqual(r, { released: true }, 'release succeeded cleanly despite transient rename EBUSY and .rel unlink EBUSY');
	assert.equal(fs.existsSync(h.file), false, 'the lock file itself is gone');
	// Next acquirer cleans up the leftover .rel file and succeeds.
	const h2 = L.acquireRealLock({ common, name: NAME, kind: 'events', waitMs: 500 });
	assert.deepEqual(h2.release(), { released: true });
	assert.deepEqual(fs.readdirSync(common), [], 'leftover .rel is cleaned by subsequent lock lifecycle');
});
