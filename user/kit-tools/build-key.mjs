// #162 BOARD-OPEN-AUTO: the one build key and the one opened latch that board.mjs, unit-lock.mjs and plan-check.mjs share.
// A build is recorded in <git common dir>/kit-dashboard-builds.json, so every worktree of a repo sees the same file:
//   { version: 1, builds: { <key>: { anchor, openedAt, openReason, dismissedAt, updatedAt } }, updatedAt }
// The file is printable ASCII, at most 16384 bytes, a plain file with one link. It is changed under a lock file and replaced
// by an atomic rename. A symlink, junction, hard link, oversized or non-ASCII file is never read or written through.
// No environment variable and no flag chooses a key.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import safeSpawn from './safe-spawn.cjs';

export const BUILDS_FILE = 'kit-dashboard-builds.json';
export const BUILDS_CAP = 16384;
const LOCK_WAIT_MS = 10000;
const LOCK_STALE_MS = 5000;
const RECORDS_TRIED = 20;
const KEY_RE = /^[A-Za-z0-9._-]{1,64}$/;
const FORBIDDEN = new Set(['.', '..', '__proto__', 'constructor', 'prototype']);
const STAMP_RE = /^[0-9TZ:.+-]{1,40}$/;
const ASCII_TEXT = /^[\x20-\x7e\r\n]*$/;

const sleepMs = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
const isObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);

/** True for a key board.mjs would take: 1 to 64 of letters, digits, ".", "_", "-", no "..", no leading dash. */
export function isKey(key) {
	return typeof key === 'string' && KEY_RE.test(key) && !FORBIDDEN.has(key) && !key.includes('..') && !key.startsWith('-');
}

/** A branch or file name as a key, or '' when nothing valid is left. */
export function slugKey(name) {
	const s = String(name ?? '')
		.replace(/[^A-Za-z0-9._-]+/g, '-')
		.replace(/\.{2,}/g, '.')
		.replace(/^-+/, '')
		.slice(0, 64)
		.replace(/-+$/, '');
	return isKey(s) ? s : '';
}

const stamp = (v) => (typeof v === 'string' && STAMP_RE.test(v) ? v : null);
const reasonOf = (v) => {
	const s = typeof v === 'string' ? v.toLowerCase().replace(/[^a-z0-9_ -]/g, '').trim().slice(0, 32) : '';
	return s || null;
};
const entryOf = (raw) => {
	const e = isObject(raw) ? raw : {};
	return {
		anchor: typeof e.anchor === 'string' && /^[0-9a-f]{40}$/.test(e.anchor) ? e.anchor : null,
		openedAt: stamp(e.openedAt),
		openReason: reasonOf(e.openReason),
		dismissedAt: stamp(e.dismissedAt),
		updatedAt: stamp(e.updatedAt),
	};
};

// The folder's problem as a reason, or null when it is a real directory with no symlink/junction ancestors.
function dirProblem(dir) {
	if (typeof dir !== 'string' || !dir) return 'invalid_dir';
	let cur = path.resolve(dir);
	let first = true;
	for (;;) {
		let st;
		try {
			st = fs.lstatSync(cur);
		} catch (e) {
			return String((e && e.code) || 'unreadable').toLowerCase();
		}
		if (st.isSymbolicLink()) return 'link';
		if (first && !st.isDirectory()) return 'not_a_dir';
		first = false;
		const parent = path.dirname(cur);
		if (parent === cur) break;
		cur = parent;
	}
	return null;
}

// The file's problem as a reason, or null when it is absent or plain.
function fileProblem(file) {
	const st = fs.lstatSync(file, { throwIfNoEntry: false });
	if (!st) return null;
	if (st.isSymbolicLink()) return 'link';
	if (!st.isFile()) return 'not_a_file';
	if (st.nlink !== 1) return 'nlink';
	if (st.size > BUILDS_CAP) return 'oversized';
	return null;
}

/**
 * The builds recorded for this repo.
 *
 * Args:
 *     common: the git common dir
 *
 * Returns:
 *     { ok, builds, reason }: ok is false for a link, hard link, oversized or non-ASCII file (builds is then empty);
 *     a missing or damaged file holds no builds and is ok.
 */
export function readSharedBuilds(common) {
	const none = (ok, reason = '') => ({ ok, builds: {}, reason });
	try {
		const dp = dirProblem(common);
		if (dp !== null) return none(false, dp);
		const file = path.join(common, BUILDS_FILE);
		const problem = fileProblem(file);
		if (problem !== null) return none(false, problem);
		if (!fs.existsSync(file)) return none(true);
		const text = fs.readFileSync(file, 'latin1');
		if (!ASCII_TEXT.test(text)) return none(false, 'non_ascii');
		let doc = null;
		try { doc = JSON.parse(text); } catch { return none(true, 'damaged'); }
		if (!isObject(doc) || !isObject(doc.builds)) return none(true, 'damaged');
		const builds = {};
		for (const [key, raw] of Object.entries(doc.builds)) if (isKey(key) && isObject(raw)) builds[key] = entryOf(raw);
		return { ok: true, builds, reason: '' };
	} catch (e) {
		return none(false, String(e.code || 'unreadable').toLowerCase());
	}
}

// Runs fn while this process alone holds the lock file; null when the lock cannot be taken.
function withLock(common, fn) {
	const lock = path.join(common, `${BUILDS_FILE}.lock`);
	let fd = null;
	for (let waited = 0; fd === null && waited < LOCK_WAIT_MS; waited += 20) {
		try {
			fd = fs.openSync(lock, 'wx');
		} catch (e) {
			if (!['EEXIST', 'EPERM', 'EACCES'].includes(e.code)) throw e;
			try {
				if (Date.now() - fs.lstatSync(lock).mtimeMs > LOCK_STALE_MS) fs.rmSync(lock, { force: true });
			} catch { /* gone already */ }
			sleepMs(20);
		}
	}
	if (fd === null) return null;
	try {
		return fn();
	} finally {
		fs.closeSync(fd);
		try { fs.rmSync(lock, { force: true }); } catch { /* taken over once stale */ }
	}
}

const ageOf = (e) => Math.max(0, ...[e.openedAt, e.dismissedAt, e.updatedAt].map((t) => Date.parse(t) || 0));

/**
 * Changes one build's entry under the lock and writes the file whole (temp file, then rename).
 *
 * Args:
 *     common: the git common dir
 *     key: a valid build key
 *     change: called with the entry { anchor, openedAt, openReason, dismissedAt, updatedAt } to change in place
 *
 * Returns:
 *     The new entry, or null when the file cannot be read or written safely (a link, hard link, oversized or
 *     non-ASCII file, a held lock, a bad key).
 */
export function updateSharedBuild(common, key, change) {
	if (!isKey(key) || typeof common !== 'string') return null;
	try {
		if (dirProblem(common) !== null) return null;
		return withLock(common, () => {
			const read = readSharedBuilds(common);
			if (!read.ok) return null;
			const builds = new Map(Object.entries(read.builds));
			const entry = entryOf(builds.get(key));
			change(entry);
			const clean = entryOf(entry);
			clean.updatedAt = new Date().toISOString();
			builds.set(key, clean);
			const serialize = () => `${JSON.stringify({ version: 1, builds: Object.fromEntries(builds), updatedAt: clean.updatedAt })}\n`;
			let text = serialize();
			if (Buffer.byteLength(text) > BUILDS_CAP) {
				for (const old of [...builds.keys()].filter((k) => k !== key).sort((a, b) => ageOf(builds.get(a)) - ageOf(builds.get(b)))) {
					builds.delete(old);
					text = serialize();
					if (Buffer.byteLength(text) <= BUILDS_CAP) break;
				}
			}
			if (Buffer.byteLength(text) > BUILDS_CAP || !ASCII_TEXT.test(text)) return null;
			const file = path.join(common, BUILDS_FILE);
			const tmp = `${file}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
			fs.writeFileSync(tmp, text, { flag: 'wx', mode: 0o600 });
			try {
				for (let tries = 0; ; tries++) {
					if (fileProblem(file) !== null) { fs.rmSync(tmp, { force: true }); return null; }
					try {
						fs.renameSync(tmp, file);
						break;
					} catch (e) {
						// Windows refuses a rename over a file another process is reading; it lets go within moments.
						if (tries >= 100 || !['EPERM', 'EACCES', 'EBUSY'].includes(e.code)) throw e;
						sleepMs(20);
					}
				}
			} catch {
				fs.rmSync(tmp, { force: true });
				return null;
			}
			return clean;
		});
	} catch {
		return null;
	}
}

/**
 * Claims the one open of a build's page: set under the lock before the browser starts.
 *
 * Args:
 *     common: the git common dir
 *     key: the build key
 *     reason: why it opens ("auto" or "flag")
 *     opts: { anchor } the commit to record for a new build
 *
 * Returns:
 *     { claimed, entry, reason }: reason is "already_opened", "dismissed" or "state_unwritable" when not claimed
 */
export function claimOpen(common, key, reason, opts = {}) {
	let lost = '';
	const entry = updateSharedBuild(common, key, (e) => {
		if (!e.anchor && opts.anchor) e.anchor = opts.anchor;
		if (e.dismissedAt) { lost = 'dismissed'; return; }
		if (e.openedAt) { lost = 'already_opened'; return; }
		e.openedAt = new Date().toISOString();
		e.openReason = reason;
	});
	if (entry === null) return { claimed: false, entry: null, reason: 'state_unwritable' };
	return { claimed: lost === '', entry, reason: lost };
}

/** Gives a claim back after the browser failed to start, so the next start tries again. */
export function releaseOpen(common, key) {
	return updateSharedBuild(common, key, (e) => { e.openedAt = null; e.openReason = null; });
}

const gitIn = (root, args) => {
	const r = safeSpawn.gitRead(root, args, { encoding: 'utf8', timeout: 20000 });
	return r.status === 0 ? (r.stdout || '').trim() : null;
};
const lines = (text) => (text ? text.split(/\r?\n/).filter(Boolean) : []);

/**
 * The one key a build has, whichever worktree or branch asks: this branch's record; else the record that shares the most
 * commits not on main; else, in a linked worktree with no commit of its own, the record made at this commit; else the
 * branch name (or the fallback on main or a detached HEAD).
 *
 * Args:
 *     root: a folder of the repo (a worktree)
 *     branch: the branch HEAD is on, or null
 *     fallback: the key to use on main or a detached HEAD
 *     common: the git common dir
 *
 * Returns:
 *     { key, via }: via is "record", "shared", "anchor" or "name"
 */
export function resolveBuildKey({ root, branch = null, fallback = '', common } = {}) {
	const named = branch && !/^(?:main|master)$/.test(branch) ? slugKey(branch) : '';
	const own = named || slugKey(fallback) || 'build';
	try {
		const { builds } = readSharedBuilds(common);
		if (named && builds[named]) return { key: named, via: 'record' };
		const records = Object.entries(builds).filter(([, e]) => e.anchor).sort((a, b) => ageOf(b[1]) - ageOf(a[1])).slice(0, RECORDS_TRIED);
		if (records.length === 0) return { key: own, via: 'name' };
		const base = ['origin/main', 'main', 'origin/master', 'master'].find((ref) => gitIn(root, ['rev-parse', '--verify', '--quiet', `${ref}^{commit}`]) !== null);
		const head = gitIn(root, ['rev-parse', '--verify', '--quiet', 'HEAD']);
		if (!base || !head) return { key: own, via: 'name' };
		const mine = new Set(lines(gitIn(root, ['rev-list', '--max-count=2000', 'HEAD', '--not', base])));
		if (mine.size > 0) {
			let best = null;
			let bestShared = 0;
			for (const [key, e] of records) {
				const theirs = lines(gitIn(root, ['rev-list', '--max-count=2000', e.anchor, '--not', base]));
				const shared = theirs.filter((sha) => mine.has(sha)).length;
				if (shared > bestShared) { best = key; bestShared = shared; }
			}
			if (best !== null) return { key: best, via: 'shared' };
		} else {
			const gitDir = gitIn(root, ['rev-parse', '--path-format=absolute', '--git-dir']);
			const commonDir = gitIn(root, ['rev-parse', '--path-format=absolute', '--git-common-dir']);
			if (gitDir && commonDir && path.resolve(gitDir) !== path.resolve(commonDir)) {
				const at = records.find(([, e]) => e.anchor === head);
				if (at) return { key: at[0], via: 'anchor' };
			}
		}
	} catch { /* the name below */ }
	return { key: own, via: 'name' };
}
