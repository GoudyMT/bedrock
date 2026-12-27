'use strict';
// Shared small helpers for user/kit-tools/ (#221-P6 cleanup, v2.6.1): helpers that were copied byte for byte into many tool files.
// Pure CommonJS with Node built-ins only and pure ASCII, so an .mjs tool (a named import) and a .cjs tool (a require) load the
// same file, and a hook that requires a core file still works from an installed copy, where this file sits beside it.
// Nothing here reads the environment, a clock or a repo: every caller passes what is its own (a module URL, a folder, a floor).
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { fileURLToPath } = require('node:url');

const MARKERS_FILE = 'agent-markers.json';
const MARKERS_MAX_BYTES = 4096;
const MARKER_NAME = /^[A-Za-z_][A-Za-z0-9_]{0,63}$/;
const MARKER_CLASSES = ['toolMarkers', 'sessionMarkers', 'ciMarkers'];

// True when the file that called this is the one node was started on, not when another file imports it.
// importMetaUrl is the caller's own import.meta.url, because this file cannot see which module asked.
function runDirectly(importMetaUrl) {
	try {
		return fs.realpathSync(process.argv[1]) === fs.realpathSync(fileURLToPath(importMetaUrl));
	} catch {
		return false;
	}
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

// The same byte set as isPrintableAsciiBuffer (tab, LF, CR and 0x20-0x7e); two names for the two old call sites.
const isPureAsciiBuffer = isPrintableAsciiBuffer;

// A hook fault: exitCode 2 and hookFault set. Each caller keeps its own default code in a one-line wrapper.
function makeFault(message, code = 'HOOK_FAULT') {
	const err = new Error(message);
	err.code = code;
	err.exitCode = 2;
	err.hookFault = true;
	return err;
}

// lstat that reads a missing path as null and throws any other error.
function lstatOrNull(file) {
	try {
		return fs.lstatSync(file);
	} catch (e) {
		if (e && e.code === 'ENOENT') return null;
		throw e;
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

// JSON with the keys sorted at every depth and undefined left out: the wire form that receipts are signed over.
function canonJson(v) {
	if (Array.isArray(v)) return `[${v.map((x) => (x === undefined ? 'null' : canonJson(x))).join(',')}]`;
	if (v !== null && typeof v === 'object') {
		return `{${Object.keys(v).filter((k) => v[k] !== undefined).sort().map((k) => `${JSON.stringify(k)}:${canonJson(v[k])}`).join(',')}}`;
	}
	return JSON.stringify(v === undefined ? null : v);
}

// Two repo folders are one when their real paths match (case folded on Windows, either slash).
function sameRepo(a, b) {
	if (typeof a !== 'string' || typeof b !== 'string' || a === '' || b === '') return false;
	const norm = (p) => {
		let full = path.resolve(p);
		try { full = fs.realpathSync.native(full); } catch { /* a folder that is gone is read as written */ }
		full = full.replace(/\\/g, '/');
		return process.platform === 'win32' ? full.toLowerCase() : full;
	};
	return norm(a) === norm(b);
}

const NOT_A_LINK_CODES = new Set(['EINVAL', 'UNKNOWN', 'ENOENT', 'ENOTDIR', 'EISDIR']);

function isLinkPath(p) {
	try {
		if (fs.lstatSync(p).isSymbolicLink()) return true;
	} catch (err) {
		if (err && err.code === 'ENOENT') return false;
		return true;
	}
	if (process.platform === 'win32') {
		try {
			fs.readlinkSync(p);
			return true;
		} catch (err) {
			if (err && NOT_A_LINK_CODES.has(err.code)) return false;
			return true;
		}
	}
	return false;
}

// Writes beside the target, then renames over it, so a reader never sees a half-written file.
function writeAtomic(filePath, content) {
	const dir = path.dirname(filePath);
	fs.mkdirSync(dir, { recursive: true });
	const tmp = `${filePath}.${crypto.randomBytes(8).toString('hex')}.tmp`;
	try {
		const fd = fs.openSync(tmp, 'wx', 0o600);
		try {
			fs.writeFileSync(fd, content, 'utf8');
		} finally {
			fs.closeSync(fd);
		}
		fs.renameSync(tmp, filePath);
	} catch (err) {
		try { fs.unlinkSync(tmp); } catch { /* ignore cleanup failure */ }
		throw err;
	}
}

function foldCase(s) {
	return process.platform === 'win32' ? String(s).toLowerCase() : String(s);
}

function isInsideDir(targetAbs, dirAbs) {
	const rel = path.relative(dirAbs, targetAbs);
	return rel !== '' && !rel.startsWith('..') && !path.isAbsolute(rel);
}

function isWorkingTreeKeyPath(absKeyPath, { repoRoot = null, commonDir = null, stopAt = null } = {}) {
	if (repoRoot) {
		const absRepo = path.resolve(repoRoot);
		if (isInsideDir(absKeyPath, absRepo)) {
			const allowedCommon = commonDir ? path.resolve(commonDir) : path.join(absRepo, '.git');
			const allowedGuard = path.join(allowedCommon, 'kit-guard');
			if (!isInsideDir(absKeyPath, allowedGuard)) {
				return true;
			}
		}
	}
	// Walk up from parent of the kit-guard directory: reject if inside a git working tree (outside .git).
	let cur = path.dirname(absKeyPath);
	while (true) {
		const base = foldCase(path.basename(cur));
		if (base === 'kit-guard') {
			cur = path.dirname(cur);
			break;
		}
		const parent = path.dirname(cur);
		if (parent === cur) return false;
		cur = parent;
	}
	const stopAbs = stopAt ? path.resolve(stopAt) : null;
	while (true) {
		if (foldCase(path.basename(cur)) === '.git') return false;
		const dotGit = fs.lstatSync(path.join(cur, '.git'), { throwIfNoEntry: false });
		if (dotGit) return true;
		if (stopAbs && foldCase(cur) === foldCase(stopAbs)) break;
		const parent = path.dirname(cur);
		if (parent === cur) break;
		cur = parent;
	}
	return false;
}

// hasSymlinkAncestor is the caller's own (contracts.mjs is ESM, which this CommonJS file cannot load), passed in.
function validateKitGuardKeyPath(rawPath, opts = {}, hasSymlinkAncestor) {
	const safeOpts = opts || {};
	if (typeof rawPath !== 'string' || rawPath.trim() === '') {
		return { ok: false, reason: 'missing_key_path', code: 'MISSING_KEY_PATH', keyPath: null };
	}
	if (/(?:^|[\\/])\.\.(?:[\\/]|$)/.test(rawPath) || !path.isAbsolute(rawPath)) {
		return { ok: false, reason: 'invalid_key_path', code: 'INVALID_KEY_PATH', keyPath: null };
	}
	const abs = path.resolve(rawPath);
	const stopAt = safeOpts.stopAt ? path.resolve(safeOpts.stopAt) : null;
	if (hasSymlinkAncestor(abs, stopAt) || isLinkPath(abs)) {
		return { ok: false, reason: 'symlink_rejected', code: 'SYMLINK_REJECTED', keyPath: null };
	}
	const dirParts = abs.split(path.sep).filter(Boolean).slice(0, -1);
	if (!dirParts.some((seg) => foldCase(seg) === 'kit-guard')) {
		return { ok: false, reason: 'key_path_outside_kit_guard', code: 'INVALID_KEY_PATH', keyPath: null };
	}
	if (isWorkingTreeKeyPath(abs, safeOpts)) {
		return { ok: false, reason: 'working_tree_key_rejected', code: 'WORKING_TREE_KEY_REJECTED', keyPath: null };
	}
	return { ok: true, reason: null, code: null, keyPath: abs };
}

function defaultMarkerFault(file, why) {
	return new Error(`${MARKERS_FILE} cannot be trusted (${why}): ${file}`);
}

// The file beside the caller first; the source repo's copy only when the caller sits in the kit source repo itself, so an
// installed copy never reads outside its own folder. baseDir is the caller's own folder.
function markerCandidates(baseDir = __dirname) {
	const near = path.join(baseDir, MARKERS_FILE);
	const repoRoot = path.resolve(baseDir, '..', '..');
	if (!fs.existsSync(path.join(repoRoot, 'scripts', 'kit.mjs'))) return [near];
	return [near, path.join(repoRoot, 'user', 'kit-tools', MARKERS_FILE)];
}

// The agent-markers.json registry, or null when none is there. A link, a non-file, an unreadable or an invalid registry throws
// what markerFault builds, so the caller fails closed.
function loadAgentMarkers(baseDir = __dirname, markerFault = defaultMarkerFault) {
	for (const file of markerCandidates(baseDir)) {
		let st;
		try {
			st = fs.lstatSync(file);
		} catch (e) {
			if (e && e.code === 'ENOENT') continue;
			throw markerFault(file, `stat ${e && e.code}`);
		}
		if (st.isSymbolicLink() || !st.isFile()) throw markerFault(file, 'not a plain file');
		if (st.size > MARKERS_MAX_BYTES) throw markerFault(file, 'too large');
		let parsed;
		let fd = null;
		try {
			fd = fs.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0));
			if (!fs.fstatSync(fd).isFile()) throw new Error('not a plain file');
			parsed = JSON.parse(fs.readFileSync(fd, 'utf8'));
		} catch (e) {
			throw markerFault(file, `read ${e && (e.code || e.message)}`);
		} finally {
			if (fd !== null) try { fs.closeSync(fd); } catch { /* ignore */ }
		}
		if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw markerFault(file, 'not an object');
		for (const k of MARKER_CLASSES) {
			const list = parsed[k];
			if (!Array.isArray(list) || list.length > 64 || !list.every((n) => typeof n === 'string' && MARKER_NAME.test(n))) {
				throw markerFault(file, `bad ${k}`);
			}
		}
		return parsed;
	}
	return null;
}

// The caller's floor plus whatever the registry adds. Throws when the registry cannot be trusted.
function agentEnv(floor, baseDir = __dirname, markerFault = defaultMarkerFault) {
	const reg = loadAgentMarkers(baseDir, markerFault);
	if (!reg) return floor;
	return [...new Set([...floor, ...reg.toolMarkers, ...reg.sessionMarkers, ...reg.ciMarkers])];
}

module.exports = {
	runDirectly,
	isPrintableAsciiBuffer,
	isPureAsciiBuffer,
	makeFault,
	lstatOrNull,
	pidAlive,
	canonJson,
	sameRepo,
	isLinkPath,
	writeAtomic,
	isWorkingTreeKeyPath,
	validateKitGuardKeyPath,
	markerCandidates,
	loadAgentMarkers,
	agentEnv,
};
