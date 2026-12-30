// Consolidation Target 3 (v2.6.6 U1): unified single-pass read-only live snapshot reader over the 7 shared
// live logs in <commonDir>. Built directly on Target 1 user/kit-tools/safe-read.mjs (512 KiB hard ceiling,
// O_NOFOLLOW, hasSymlinkAncestor, lstat/fstat dev/ino + nlink===1, scrubText) so Wave 2 stream-readers (U4)
// and gap-telemetry (U5) read those 7 logs once and emit identical numbers.
// Read-only: 0 writes, 0 network, 0 gh spawns, pure ASCII, rollbackLatchPath: null.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {
	HOST_PATH_RE,
	REDACTED_PATH,
	REDACTED_SECRET,
	SAFE_READ_MAX_BYTES,
	SafeReadError,
	hasSymlinkAncestor,
	readBoundedFile,
	scrubText,
} from './safe-read.mjs';

export const LIVE_SNAPSHOT_SCHEMA_VERSION = 1;
export const LIVE_SNAPSHOT_MAX_BYTES = SAFE_READ_MAX_BYTES;
export const LIVE_SNAPSHOT_ROLLBACK_CONFIG = Object.freeze({
	rollbackLatchPath: null,
});
export { HOST_PATH_RE, REDACTED_PATH, REDACTED_SECRET, SAFE_READ_MAX_BYTES };

// Non-global traversal matcher: matches ../ or ..\ path segments (including prefixed or trailing /..) without
// mangling benign git ranges like c357e6cb..HEAD or U1..U7.
export const TRAVERSAL_PATH_RE = /(?<![^\s"'(=:,;<>|])(?:[^\s"'<>|]*[\\/]\.\.(?:[\\/][^\s"'<>|]*)*|\.\.(?:[\\/][^\s"'<>|]*)+)/;
const TRAVERSAL_PATH_RE_G = new RegExp(TRAVERSAL_PATH_RE.source, 'g');

export const LIVE_LOG_FILES = Object.freeze({
	events: Object.freeze({ key: 'events', filename: 'kit-events.jsonl', format: 'jsonl' }),
	leases: Object.freeze({ key: 'leases', filename: 'kit-leases.json', format: 'json' }),
	sweepApprovals: Object.freeze({ key: 'sweepApprovals', filename: 'kit-sweep-approvals.jsonl', format: 'jsonl' }),
	laneState: Object.freeze({ key: 'laneState', filename: 'kit-lane-state.json', format: 'json' }),
	spendState: Object.freeze({ key: 'spendState', filename: 'kit-spend-state.json', format: 'json' }),
	mergeGate: Object.freeze({ key: 'mergeGate', filename: 'kit-merge-gate.log', format: 'text' }),
	fixRounds: Object.freeze({ key: 'fixRounds', filename: 'kit-fix-rounds.jsonl', format: 'jsonl' }),
});
export const LIVE_LOG_KEYS = Object.freeze(Object.keys(LIVE_LOG_FILES));

const OPEN_READ_FLAGS = fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0);
const MAX_SCRUB_DEPTH = 16;
const SAFE_CONTRACT_BASE_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,95}\.json$/;
const PROTO_CTOR_KEY = 'cons' + 'tructor';

const isPlainObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const isProtoKey = (k) => k === '__proto__' || k === 'prototype' || k === PROTO_CTOR_KEY;
const foldCase = (p, platform) => (platform === 'win32' || platform === 'darwin' ? p.toLowerCase() : p);

function capFor(maxBytes, upper = SAFE_READ_MAX_BYTES) {
	const ceiling = Math.min(SAFE_READ_MAX_BYTES, Math.max(0, Math.floor(upper)));
	if (maxBytes == null || maxBytes === '' || typeof maxBytes === 'boolean') return ceiling;
	const n = Number(maxBytes);
	return Number.isFinite(n) && n >= 0 ? Math.min(Math.floor(n), ceiling) : ceiling;
}

function isInsideDir(parentDir, childPath, platform) {
	const rel = path.relative(foldCase(parentDir, platform), foldCase(childPath, platform));
	return rel !== '' && rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel);
}

function sha16(text) {
	return crypto.createHash('sha256').update(String(text), 'utf8').digest('hex').slice(0, 16);
}

/**
 * Scrub secrets (SECRET_VALUE via safe-read.mjs), host paths (HOST_PATH_RE), path traversal segments (../, ..\),
 * and non-printable-ASCII bytes from text. Optional maxLength is applied after scrubbing.
 *
 * Args:
 *     text: any value converted to string
 *     opts: optional { maxLength }
 *
 * Returns:
 *     Pure printable ASCII scrubbed string
 */
export function scrubLiveText(text, opts = {}) {
	let out = scrubText(String(text ?? ''));
	out = out.replace(TRAVERSAL_PATH_RE_G, REDACTED_PATH);
	out = out.replace(/[^\x20-\x7e]/g, ' ');
	const max = opts && Number.isFinite(opts.maxLength) ? opts.maxLength : null;
	return max !== null && out.length > max ? out.slice(0, Math.max(0, max)) : out;
}

function scrubContractBasename(raw, opts) {
	const norm = String(raw).trim().replace(/\\/g, '/');
	const base = path.posix.basename(norm);
	if (SAFE_CONTRACT_BASE_RE.test(base) && !base.includes('..') && scrubLiveText(base) === base) {
		return base;
	}
	return scrubLiveText(raw, opts);
}

/**
 * Recursively scrub a parsed JSON value (strings, object keys, nested objects/arrays), dropping prototype-pollution
 * keys and capping recursion depth.
 *
 * Args:
 *     value: parsed JSON value
 *     opts: optional { maxLength, preserveContractBasename }
 *     depth: internal recursion counter
 *
 * Returns:
 *     Scrubbed clone safe for telemetry output
 */
export function scrubValue(value, opts = {}, depth = 0) {
	if (depth > MAX_SCRUB_DEPTH) return '[truncated]';
	if (value === undefined) return undefined;
	if (value === null) return null;
	if (typeof value === 'string') return scrubLiveText(value, opts);
	if (typeof value === 'number') return Number.isFinite(value) ? value : null;
	if (typeof value === 'boolean') return value;
	if (Array.isArray(value)) {
		return value.map((item) => scrubValue(item, opts, depth + 1));
	}
	if (typeof value === 'object') {
		const out = {};
		const keepContract = Boolean(opts && opts.preserveContractBasename === true);
		let contractIdVal = null;
		for (const k of Object.keys(value)) {
			if (isProtoKey(k)) continue;
			const cleanKey = scrubLiveText(k);
			if (!cleanKey || isProtoKey(cleanKey)) continue;
			const rawVal = value[k];
			let cleanVal;
			if (keepContract && cleanKey === 'contract' && typeof rawVal === 'string') {
				cleanVal = scrubContractBasename(rawVal, opts);
				if (rawVal.trim().length > 0) {
					contractIdVal = sha16(rawVal);
				}
			} else {
				cleanVal = scrubValue(rawVal, opts, depth + 1);
			}
			Object.defineProperty(out, cleanKey, {
				value: cleanVal,
				enumerable: true,
				writable: true,
				configurable: true,
			});
		}
		if (contractIdVal !== null) {
			Object.defineProperty(out, 'contractId', {
				value: contractIdVal,
				enumerable: true,
				writable: true,
				configurable: true,
			});
		}
		return out;
	}
	return scrubLiveText(String(value), opts);
}

// Bounded tail reader used ONLY when readBoundedFile throws FILE_OVERSIZE on a JSONL or text log and
// tailOnOversize is enabled. Enforces the exact same safe-read.mjs security invariants (hasSymlinkAncestor,
// lstatSync, nlink===1, O_NOFOLLOW, fstatSync dev/ino + nlink===1, post-open ancestor & realpath re-check)
// and never allocates more than maxBytes <= SAFE_READ_MAX_BYTES (512 KiB).
function readSafeTailBytes(abs, maxBytes, opts) {
	const { stopAt = null, platform = process.platform } = opts || {};
	const fsImpl = (opts && opts.fs) || fs;
	if (hasSymlinkAncestor(abs, stopAt, opts)) {
		return { ok: false, missing: false, present: false, symlinkBlocked: true, readError: null, truncated: false, bytes: 0, text: '' };
	}
	let st;
	try {
		st = fsImpl.lstatSync(abs);
	} catch (err) {
		if (err && err.code === 'ENOENT') {
			return { ok: false, missing: true, present: false, symlinkBlocked: false, readError: null, truncated: false, bytes: 0, text: '' };
		}
		return { ok: false, missing: false, present: false, symlinkBlocked: false, readError: 'READ_FAULT', truncated: false, bytes: 0, text: '' };
	}
	if (st.isSymbolicLink() || st.nlink !== 1) {
		return { ok: false, missing: false, present: false, symlinkBlocked: true, readError: null, truncated: false, bytes: 0, text: '' };
	}
	if (!st.isFile()) {
		return { ok: false, missing: false, present: false, symlinkBlocked: false, readError: 'NOT_REGULAR_FILE', truncated: false, bytes: 0, text: '' };
	}
	const realNative = fsImpl.realpathSync && (fsImpl.realpathSync.native || fsImpl.realpathSync);
	let preRealAbs = null;
	if (typeof realNative === 'function' && typeof fsImpl.statSync === 'function') {
		try {
			preRealAbs = realNative(abs);
			if (stopAt !== null && !isInsideDir(realNative(stopAt), preRealAbs, platform)) {
				return { ok: false, missing: false, present: false, symlinkBlocked: true, readError: null, truncated: false, bytes: 0, text: '' };
			}
		} catch {
			return { ok: false, missing: false, present: false, symlinkBlocked: false, readError: 'FILE_CHANGED', truncated: false, bytes: 0, text: '' };
		}
	}

	let fd;
	try {
		fd = fsImpl.openSync(abs, OPEN_READ_FLAGS);
		const fst = fsImpl.fstatSync(fd);
		if (!fst.isFile()) {
			return { ok: false, missing: false, present: false, symlinkBlocked: false, readError: 'NOT_REGULAR_FILE', truncated: false, bytes: 0, text: '' };
		}
		if (fst.nlink !== 1) {
			return { ok: false, missing: false, present: false, symlinkBlocked: true, readError: null, truncated: false, bytes: 0, text: '' };
		}
		if (fst.dev !== st.dev || fst.ino !== st.ino) {
			return { ok: false, missing: false, present: false, symlinkBlocked: false, readError: 'FILE_CHANGED', truncated: false, bytes: 0, text: '' };
		}
		if (hasSymlinkAncestor(abs, stopAt, opts)) {
			return { ok: false, missing: false, present: false, symlinkBlocked: false, readError: 'FILE_CHANGED', truncated: false, bytes: 0, text: '' };
		}
		if (preRealAbs !== null) {
			let realAbs;
			let rst;
			try {
				realAbs = realNative(abs);
				rst = fsImpl.statSync(realAbs);
			} catch {
				return { ok: false, missing: false, present: false, symlinkBlocked: false, readError: 'FILE_CHANGED', truncated: false, bytes: 0, text: '' };
			}
			if (foldCase(realAbs, platform) !== foldCase(preRealAbs, platform) || rst.dev !== fst.dev || rst.ino !== fst.ino) {
				return { ok: false, missing: false, present: false, symlinkBlocked: false, readError: 'FILE_CHANGED', truncated: false, bytes: 0, text: '' };
			}
		}
		const readLen = Math.min(fst.size, maxBytes);
		const offset = fst.size - readLen;
		const truncated = offset > 0;
		let startsAtLineBoundary = !truncated;
		if (truncated) {
			const peek = Buffer.allocUnsafe(1);
			const pn = fsImpl.readSync(fd, peek, 0, 1, offset - 1);
			startsAtLineBoundary = pn === 1 && peek[0] === 0x0a;
		}
		const buf = Buffer.allocUnsafe(readLen);
		let off = 0;
		while (off < readLen) {
			const n = fsImpl.readSync(fd, buf, off, readLen - off, offset + off);
			if (n <= 0) break;
			off += n;
		}
		const text = buf.subarray(0, off).toString('utf8');
		return {
			ok: true,
			missing: false,
			present: true,
			symlinkBlocked: false,
			readError: null,
			truncated,
			startsAtLineBoundary,
			bytes: off,
			text,
		};
	} catch (err) {
		if (err && err.code === 'ENOENT') {
			return { ok: false, missing: true, present: false, symlinkBlocked: false, readError: null, truncated: false, bytes: 0, text: '' };
		}
		if (err && (err.code === 'ELOOP' || err.code === 'EMLINK' || err.code === 'EINVAL')) {
			return { ok: false, missing: false, present: false, symlinkBlocked: true, readError: null, truncated: false, bytes: 0, text: '' };
		}
		return { ok: false, missing: false, present: false, symlinkBlocked: false, readError: 'READ_FAULT', truncated: false, bytes: 0, text: '' };
	} finally {
		if (fd !== undefined) {
			try { fsImpl.closeSync(fd); } catch { /* ignore close error */ }
		}
	}
}

function readSafeRaw(filePath, opts = {}, allowTail = false) {
	if (typeof filePath !== 'string' || !filePath.trim() || filePath.includes('\0')) {
		return { ok: false, missing: true, present: false, symlinkBlocked: false, readError: null, truncated: false, bytes: 0, text: '' };
	}
	const platform = (opts && opts.platform) || process.platform;
	const fsImpl = (opts && opts.fs) || fs;
	const maxBytes = capFor(opts && opts.maxBytes);
	const abs = path.resolve(filePath);
	const stopAt = opts && opts.stopAt ? path.resolve(opts.stopAt) : null;
	if (stopAt !== null && !isInsideDir(stopAt, abs, platform)) {
		return { ok: false, missing: false, present: false, symlinkBlocked: false, readError: 'PATH_TRAVERSAL', truncated: false, bytes: 0, text: '' };
	}
	const readOpts = { maxBytes, stopAt, platform, fs: fsImpl };
	try {
		const buf = readBoundedFile(abs, readOpts);
		const realNative = fsImpl.realpathSync && (fsImpl.realpathSync.native || fsImpl.realpathSync);
		if (stopAt !== null && typeof realNative === 'function') {
			try {
				if (!isInsideDir(realNative(stopAt), realNative(abs), platform)) {
					return { ok: false, missing: false, present: false, symlinkBlocked: true, readError: null, truncated: false, bytes: 0, text: '' };
				}
			} catch {
				return { ok: false, missing: false, present: false, symlinkBlocked: false, readError: 'FILE_CHANGED', truncated: false, bytes: 0, text: '' };
			}
		}
		return {
			ok: true,
			missing: false,
			present: true,
			symlinkBlocked: false,
			readError: null,
			truncated: false,
			startsAtLineBoundary: true,
			bytes: buf.length,
			text: buf.toString('utf8'),
		};
	} catch (err) {
		if (err instanceof SafeReadError) {
			if (err.code === 'MISSING_FILE') {
				return { ok: false, missing: true, present: false, symlinkBlocked: false, readError: null, truncated: false, bytes: 0, text: '' };
			}
			if (err.code === 'SYMLINK_REJECTED' || err.code === 'HARDLINK_REJECTED') {
				return { ok: false, missing: false, present: false, symlinkBlocked: true, readError: null, truncated: false, bytes: 0, text: '' };
			}
			if (err.code === 'FILE_OVERSIZE') {
				if (allowTail) return readSafeTailBytes(abs, maxBytes, readOpts);
				return { ok: false, missing: false, present: true, symlinkBlocked: false, readError: 'FILE_OVERSIZE', truncated: true, bytes: 0, text: '' };
			}
			const safeCode = scrubLiveText(err.code || 'READ_FAULT', { maxLength: 48 }) || 'READ_FAULT';
			return { ok: false, missing: false, present: false, symlinkBlocked: false, readError: safeCode, truncated: false, bytes: 0, text: '' };
		}
		return { ok: false, missing: false, present: false, symlinkBlocked: false, readError: 'READ_FAULT', truncated: false, bytes: 0, text: '' };
	}
}

/**
 * Bounded, no-follow JSONL reader. Tolerates corrupt lines and torn tails, counts skippedLines exactly,
 * records per-row raw line sha16 hashes (for approve.mjs open-round matching without exposing raw text),
 * and scrubs every parsed object value.
 *
 * Args:
 *     filePath: path to JSONL file
 *     opts: optional { maxBytes, stopAt, tailOnOversize = true, scrub = true, preserveContractBasename = false, platform, fs }
 *
 * Returns:
 *     { present, missing, symlinkBlocked, readError, truncated, tornTail, skippedLines, bytes, rows, lineSha16s }
 */
export function readSafeJsonl(filePath, opts = {}) {
	const allowTail = !(opts && opts.tailOnOversize === false);
	const raw = readSafeRaw(filePath, opts, allowTail);
	if (!raw.ok) {
		return {
			present: raw.present,
			missing: raw.missing,
			symlinkBlocked: raw.symlinkBlocked,
			readError: raw.readError,
			truncated: raw.truncated,
			tornTail: false,
			skippedLines: 0,
			bytes: raw.bytes,
			rows: [],
			lineSha16s: [],
		};
	}

	let text = raw.text;
	if (raw.truncated && !raw.startsAtLineBoundary) {
		const firstNl = text.indexOf('\n');
		text = firstNl >= 0 ? text.slice(firstNl + 1) : '';
	}

	const doScrub = !(opts && opts.scrub === false);
	const scrubOpts = { preserveContractBasename: Boolean(opts && opts.preserveContractBasename === true) };
	const rows = [];
	const lineSha16s = [];
	let skippedLines = 0;
	let tornTail = false;

	const endsWithNewline = text.endsWith('\n');
	const parts = text.split('\n');
	const completeCount = endsWithNewline ? parts.length : Math.max(0, parts.length - 1);

	for (let i = 0; i < completeCount; i += 1) {
		const exactLine = parts[i];
		const parseLine = exactLine.endsWith('\r') ? exactLine.slice(0, -1) : exactLine;
		const trimmed = parseLine.trim();
		if (!trimmed) continue;
		try {
			const parsed = JSON.parse(trimmed);
			if (isPlainObject(parsed)) {
				lineSha16s.push(sha16(exactLine));
				rows.push(doScrub ? scrubValue(parsed, scrubOpts) : parsed);
			} else {
				skippedLines += 1;
			}
		} catch {
			skippedLines += 1;
		}
	}

	if (!endsWithNewline && parts.length > 0) {
		const rawLast = parts[parts.length - 1];
		if (rawLast.replace(/\r$/, '').trim().length > 0) {
			tornTail = true;
		}
	}

	return {
		present: true,
		missing: false,
		symlinkBlocked: false,
		readError: null,
		truncated: raw.truncated || tornTail,
		tornTail,
		skippedLines,
		bytes: raw.bytes,
		rows,
		lineSha16s,
	};
}

/**
 * Bounded, no-follow JSON reader. Refuses oversized files (> maxBytes, max 512 KiB) with FILE_OVERSIZE
 * and truncated: true, refuses invalid JSON with INVALID_JSON, and scrubs parsed object values.
 *
 * Args:
 *     filePath: path to JSON file
 *     opts: optional { maxBytes, stopAt, allowArray = false, scrub = true, platform, fs }
 *
 * Returns:
 *     { present, missing, symlinkBlocked, readError, truncated, skippedLines, bytes, data }
 */
export function readSafeJson(filePath, opts = {}) {
	const raw = readSafeRaw(filePath, opts, false);
	if (!raw.ok) {
		return {
			present: raw.present,
			missing: raw.missing,
			symlinkBlocked: raw.symlinkBlocked,
			readError: raw.readError,
			truncated: raw.truncated,
			skippedLines: 0,
			bytes: raw.bytes,
			data: null,
		};
	}
	const allowArray = Boolean(opts && opts.allowArray === true);
	const doScrub = !(opts && opts.scrub === false);
	try {
		const parsed = JSON.parse(raw.text);
		const validRoot = isPlainObject(parsed) || (allowArray && Array.isArray(parsed));
		if (!validRoot) {
			return {
				present: true,
				missing: false,
				symlinkBlocked: false,
				readError: 'INVALID_JSON',
				truncated: false,
				skippedLines: 0,
				bytes: raw.bytes,
				data: null,
			};
		}
		return {
			present: true,
			missing: false,
			symlinkBlocked: false,
			readError: null,
			truncated: false,
			skippedLines: 0,
			bytes: raw.bytes,
			data: doScrub ? scrubValue(parsed) : parsed,
		};
	} catch {
		return {
			present: true,
			missing: false,
			symlinkBlocked: false,
			readError: 'INVALID_JSON',
			truncated: false,
			skippedLines: 0,
			bytes: raw.bytes,
			data: null,
		};
	}
}

/**
 * Bounded, no-follow plain-text log reader (e.g. kit-merge-gate.log). Reads at most maxBytes (<= 512 KiB),
 * drops a partial leading line when tail-truncated, and scrubs every non-empty line.
 *
 * Args:
 *     filePath: path to text log file
 *     opts: optional { maxBytes, stopAt, tailOnOversize = true, scrub = true, platform, fs }
 *
 * Returns:
 *     { present, missing, symlinkBlocked, readError, truncated, skippedLines, bytes, lines }
 */
export function readSafeTextLog(filePath, opts = {}) {
	const allowTail = !(opts && opts.tailOnOversize === false);
	const raw = readSafeRaw(filePath, opts, allowTail);
	if (!raw.ok) {
		return {
			present: raw.present,
			missing: raw.missing,
			symlinkBlocked: raw.symlinkBlocked,
			readError: raw.readError,
			truncated: raw.truncated,
			skippedLines: 0,
			bytes: raw.bytes,
			lines: [],
		};
	}

	let text = raw.text;
	if (raw.truncated && !raw.startsAtLineBoundary) {
		const firstNl = text.indexOf('\n');
		text = firstNl >= 0 ? text.slice(firstNl + 1) : '';
	}

	const doScrub = !(opts && opts.scrub === false);
	const lines = [];
	for (const part of text.split('\n')) {
		const line = part.replace(/\r$/, '').trim();
		if (!line) continue;
		lines.push(doScrub ? scrubLiveText(line) : line);
	}

	return {
		present: true,
		missing: false,
		symlinkBlocked: false,
		readError: null,
		truncated: raw.truncated,
		skippedLines: 0,
		bytes: raw.bytes,
		lines,
	};
}

function emptyEntryFor(spec, overrides = {}) {
	const base = {
		key: spec.key,
		filename: spec.filename,
		format: spec.format,
		present: false,
		missing: true,
		symlinkBlocked: false,
		readError: null,
		truncated: false,
		skippedLines: 0,
		bytes: 0,
		...overrides,
	};
	if (spec.format === 'jsonl') {
		return { ...base, tornTail: false, rows: [], lineSha16s: [] };
	}
	if (spec.format === 'json') {
		return { ...base, data: null };
	}
	return { ...base, lines: [] };
}

function buildSummary(logs) {
	let presentCount = 0;
	let missingCount = 0;
	let symlinkBlockedCount = 0;
	let readErrorCount = 0;
	let truncatedCount = 0;
	let skippedLines = 0;
	let totalBytes = 0;
	let firstReadError = null;
	const readErrors = {};

	for (const key of LIVE_LOG_KEYS) {
		const e = logs[key];
		if (e.present) presentCount += 1;
		if (e.missing) missingCount += 1;
		if (e.symlinkBlocked) symlinkBlockedCount += 1;
		if (e.readError) {
			readErrorCount += 1;
			readErrors[key] = e.readError;
			if (firstReadError === null) firstReadError = e.readError;
		}
		if (e.truncated) truncatedCount += 1;
		skippedLines += e.skippedLines || 0;
		totalBytes += e.bytes || 0;
	}

	return {
		totalFiles: LIVE_LOG_KEYS.length,
		presentCount,
		missingCount,
		symlinkBlockedCount,
		readErrorCount,
		truncatedCount,
		skippedLines,
		totalBytes,
		symlinkBlocked: symlinkBlockedCount > 0,
		truncated: truncatedCount > 0,
		readError: firstReadError,
		readErrors,
	};
}

function checkCommonDir(absCommon, fsImpl, platform) {
	if (hasSymlinkAncestor(absCommon, absCommon, { platform, fs: fsImpl })) {
		return { status: 'symlink' };
	}
	let st;
	try {
		st = fsImpl.lstatSync(absCommon);
	} catch (err) {
		if (err && err.code === 'ENOENT') return { status: 'missing' };
		return { status: 'error', code: 'READ_FAULT' };
	}
	if (st.isSymbolicLink()) return { status: 'symlink' };
	if (!st.isDirectory()) return { status: 'error', code: 'NOT_A_DIRECTORY' };
	return { status: 'ok' };
}

/**
 * Single-pass read-only snapshot over all 7 shared live logs in <commonDir>.
 * Never leaks host paths (commonDir / repoRoot are not stored in output), performs 0 writes, 0 network,
 * and opens each log file at most once so Wave 2 U4 (stream-readers) and U5 (gap-telemetry) emit identical numbers.
 *
 * Args:
 *     opts: {
 *         commonDir (or common): path to git common dir,
 *         repoRoot (or root): optional repo root (unused for I/O; never echoed into output),
 *         maxBytes: per-file cap clamped to <= 512 KiB,
 *         laneStateMaxBytes: optional smaller cap for kit-lane-state.json (clamped to <= maxBytes),
 *         tailOnOversize: boolean (default true) for JSONL and text logs,
 *         nowMs: epoch ms timestamp (default Date.now()),
 *         platform, fs: optional test seams
 *     }
 *
 * Returns:
 *     { schemaVersion, readOnly, rollbackLatchPath, capturedAt, capturedAtMs, maxBytes, logs, summary }
 */
export function readLiveSnapshot(opts = {}) {
	const cfg = opts && typeof opts === 'object' ? opts : {};
	const commonDir = typeof cfg.commonDir === 'string'
		? cfg.commonDir
		: (typeof cfg.common === 'string' ? cfg.common : null);
	const platform = cfg.platform || process.platform;
	const fsImpl = cfg.fs || fs;
	const maxBytes = capFor(cfg.maxBytes);
	const laneMax = cfg.laneStateMaxBytes !== undefined ? capFor(cfg.laneStateMaxBytes, maxBytes) : maxBytes;
	const tailOnOversize = cfg.tailOnOversize !== false;
	const nowMs = Number.isFinite(cfg.nowMs) ? cfg.nowMs : Date.now();
	const capturedAt = new Date(nowMs).toISOString();

	const logs = {};
	const hasCommon = typeof commonDir === 'string' && commonDir.trim() !== '' && !commonDir.includes('\0');
	if (!hasCommon) {
		for (const key of LIVE_LOG_KEYS) {
			logs[key] = emptyEntryFor(LIVE_LOG_FILES[key], { missing: true, present: false });
		}
		return {
			schemaVersion: LIVE_SNAPSHOT_SCHEMA_VERSION,
			readOnly: true,
			rollbackLatchPath: null,
			commonSha16: null,
			capturedAt,
			capturedAtMs: nowMs,
			maxBytes,
			logs,
			summary: buildSummary(logs),
		};
	}

	const absCommon = path.resolve(commonDir);
	const commonSha16 = sha16(absCommon);
	const dirState = checkCommonDir(absCommon, fsImpl, platform);
	if (dirState.status !== 'ok') {
		const overrides = dirState.status === 'missing'
			? { missing: true, present: false, symlinkBlocked: false, readError: null }
			: (dirState.status === 'symlink'
				? { missing: false, present: false, symlinkBlocked: true, readError: null }
				: { missing: false, present: false, symlinkBlocked: false, readError: dirState.code });
		for (const key of LIVE_LOG_KEYS) {
			logs[key] = emptyEntryFor(LIVE_LOG_FILES[key], overrides);
		}
		return {
			schemaVersion: LIVE_SNAPSHOT_SCHEMA_VERSION,
			readOnly: true,
			rollbackLatchPath: null,
			commonSha16,
			capturedAt,
			capturedAtMs: nowMs,
			maxBytes,
			logs,
			summary: buildSummary(logs),
		};
	}

	for (const key of LIVE_LOG_KEYS) {
		const spec = LIVE_LOG_FILES[key];
		const filePath = path.join(absCommon, spec.filename);
		const fileMax = key === 'laneState' ? laneMax : maxBytes;
		const commonOpts = { maxBytes: fileMax, stopAt: absCommon, platform, fs: fsImpl };

		let parsed;
		if (spec.format === 'jsonl') {
			parsed = readSafeJsonl(filePath, {
				...commonOpts,
				tailOnOversize,
				preserveContractBasename: key === 'sweepApprovals',
			});
		} else if (spec.format === 'json') {
			parsed = readSafeJson(filePath, commonOpts);
		} else {
			parsed = readSafeTextLog(filePath, { ...commonOpts, tailOnOversize });
		}
		logs[key] = {
			key: spec.key,
			filename: spec.filename,
			format: spec.format,
			...parsed,
		};
	}

	return {
		schemaVersion: LIVE_SNAPSHOT_SCHEMA_VERSION,
		readOnly: true,
		rollbackLatchPath: null,
		commonSha16,
		capturedAt,
		capturedAtMs: nowMs,
		maxBytes,
		logs,
		summary: buildSummary(logs),
	};
}

/** True when value is a valid readLiveSnapshot result. */
export function isLiveSnapshot(value) {
	if (!isPlainObject(value)) return false;
	if (value.schemaVersion !== LIVE_SNAPSHOT_SCHEMA_VERSION || value.readOnly !== true) return false;
	if (value.commonSha16 !== null && (typeof value.commonSha16 !== 'string' || !/^[0-9a-f]{16}$/.test(value.commonSha16))) {
		return false;
	}
	if (!isPlainObject(value.logs)) return false;
	return LIVE_LOG_KEYS.every((k) => Object.hasOwn(value.logs, k) && isPlainObject(value.logs[k]));
}

/**
 * Reuse a pre-read snapshot when opts.snapshot is already a valid live snapshot matching commonDir provenance,
 * otherwise read once. Enables Wave 2 stream-readers (U4) and gap-telemetry (U5) to share one single-pass snapshot.
 */
export function resolveLiveSnapshot(opts = {}) {
	const cfg = opts && typeof opts === 'object' ? opts : {};
	if (isLiveSnapshot(cfg.snapshot)) {
		const commonDir = typeof cfg.commonDir === 'string'
			? cfg.commonDir
			: (typeof cfg.common === 'string' ? cfg.common : null);
		const hasCommon = typeof commonDir === 'string' && commonDir.trim() !== '' && !commonDir.includes('\0');
		if (!hasCommon || cfg.snapshot.commonSha16 === sha16(path.resolve(commonDir))) {
			return cfg.snapshot;
		}
	}
	return readLiveSnapshot(cfg);
}
