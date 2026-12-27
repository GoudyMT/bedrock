// Shared bounded safe file-reader and redactor (Consolidation Target 1, v2.6.1). One home for what the kit tools each
// copied: a symlink/junction ancestor check, a bounded read that cannot be tricked by a swapped link or a hardlink, and a
// scrub that removes secret values and host paths from text before it is logged or shown. Zero dependencies beyond the
// kit's own secret-patterns.mjs, pure Node, and the same on Windows, Linux and macOS.
import fs from 'node:fs';
import path from 'node:path';
import { SECRET_VALUE } from './secret-patterns.mjs';

// No read through this module may exceed 512 KiB, whatever a caller asks for: a hostile or runaway file is refused
// before it is read, so a gate never allocates memory from a size it did not choose.
export const SAFE_READ_MAX_BYTES = 512 * 1024;

// readlink codes that mean "this path is not a link" (as opposed to an access or I/O fault, which fails closed).
const NOT_A_LINK_CODES = new Set(['EINVAL', 'ENOENT', 'ENOTDIR', 'EISDIR']);
// macOS keeps /var, /tmp and /etc as links into /private; they are the system's, not a planted link.
const DARWIN_SYSTEM_LINKS = Object.freeze(['/var', '/tmp', '/etc']);
const OPEN_READ_FLAGS = fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0);

export class SafeReadError extends Error {
	constructor(message, code = 'SAFE_READ_FAULT') {
		super(message);
		this.name = 'SafeReadError';
		this.code = code;
	}
}

/**
 * True for the three macOS system links, on darwin only.
 *
 * Args:
 *     p: absolute path
 *     platform: process.platform by default
 *
 * Returns:
 *     boolean
 */
export function isDarwinSystemLink(p, platform = process.platform) {
	return platform === 'darwin' && DARWIN_SYSTEM_LINKS.includes(p);
}

// True when p is a link, false when it is plain or absent. Anything else (EACCES, EIO, ELOOP, ...) is "cannot tell", and an
// unknown answer on a security check is a refusal, so it counts as a link.
function isLinkOrUnknown(p, fsImpl, platform) {
	if (isDarwinSystemLink(p, platform)) return false;
	let st;
	try {
		st = fsImpl.lstatSync(p);
	} catch (err) {
		return !(err && err.code === 'ENOENT');
	}
	if (st.isSymbolicLink()) return true;
	// A Windows junction can be reported as a plain directory by lstat; readlink answers for it.
	if (platform !== 'win32') return false;
	try {
		fsImpl.readlinkSync(p);
		return true;
	} catch (err) {
		return !(err && NOT_A_LINK_CODES.has(err.code));
	}
}

/**
 * Whether the path, or any folder above it up to stopAt, is a symlink or junction. The walk starts at the path itself and
 * ends at stopAt (inclusive) or the filesystem root. A missing component is not a link. Any other error is a refusal.
 *
 * Args:
 *     targetPath: path to check
 *     stopAt: optional folder where the walk ends (checked, then stops); compared case-insensitively on win32 and darwin only
 *     opts: optional { platform, fs } test seam; defaults to the running platform and node:fs
 *
 * Returns:
 *     true when a link is found or the state of a component cannot be read; false when the chain is plain
 */
export function hasSymlinkAncestor(targetPath, stopAt = null, opts = {}) {
	const platform = (opts && opts.platform) || process.platform;
	const fsImpl = (opts && opts.fs) || fs;
	const fold = (s) => (platform === 'win32' || platform === 'darwin' ? s.toLowerCase() : s);
	const stop = stopAt ? fold(path.resolve(stopAt)) : null;
	let cur = path.resolve(targetPath);
	for (;;) {
		if (isLinkOrUnknown(cur, fsImpl, platform)) return true;
		if (stop !== null && fold(cur) === stop) return false;
		const up = path.dirname(cur);
		if (up === cur) return false;
		cur = up;
	}
}

function capFor(maxBytes) {
	if (maxBytes == null || maxBytes === '' || typeof maxBytes === 'boolean') return SAFE_READ_MAX_BYTES;
	const n = Number(maxBytes);
	return Number.isFinite(n) && n >= 0 ? Math.min(Math.floor(n), SAFE_READ_MAX_BYTES) : SAFE_READ_MAX_BYTES;
}

/**
 * Read a plain, single-link regular file of at most maxBytes (never more than 512 KiB). No link in the path, opened with
 * O_NOFOLLOW where the OS has it, and the opened handle must be the same file (dev and ino) the lstat saw, still plain,
 * still one link, still under the cap, with a post-open ancestor and realpath re-check to catch parent swaps.
 *
 * Args:
 *     file: path to read
 *     opts: { maxBytes, stopAt, platform, fs } maxBytes is capped at 512 KiB; stopAt ends the ancestor walk
 *
 * Returns:
 *     A Buffer
 *
 * Throws:
 *     SafeReadError with code SYMLINK_REJECTED, MISSING_FILE, NOT_REGULAR_FILE, HARDLINK_REJECTED, FILE_OVERSIZE,
 *     FILE_CHANGED or READ_FAULT
 */
export function readBoundedFile(file, opts = {}) {
	const { stopAt = null, platform = process.platform } = opts || {};
	const fsImpl = (opts && opts.fs) || fs;
	const max = capFor(opts && opts.maxBytes);
	const abs = path.resolve(file);
	if (hasSymlinkAncestor(abs, stopAt, opts)) throw new SafeReadError(`symlink or junction rejected: ${abs}`, 'SYMLINK_REJECTED');
	let st;
	try {
		st = fsImpl.lstatSync(abs);
	} catch (err) {
		if (err && err.code === 'ENOENT') throw new SafeReadError(`file is missing: ${abs}`, 'MISSING_FILE');
		throw new SafeReadError(`cannot stat ${abs}: ${err && err.message}`, 'READ_FAULT');
	}
	if (st.isSymbolicLink() || !st.isFile()) throw new SafeReadError(`not a regular file: ${abs}`, 'NOT_REGULAR_FILE');
	if (st.nlink !== 1) throw new SafeReadError(`hardlink rejected (nlink=${st.nlink}): ${abs}`, 'HARDLINK_REJECTED');
	if (st.size > max) throw new SafeReadError(`file exceeds ${max} bytes (${st.size}): ${abs}`, 'FILE_OVERSIZE');
	const realNative = fsImpl.realpathSync && (fsImpl.realpathSync.native || fsImpl.realpathSync);
	let preRealAbs = null;
	if (typeof realNative === 'function' && typeof fsImpl.statSync === 'function') {
		try {
			preRealAbs = realNative(abs);
		} catch {
			throw new SafeReadError(`file changed between check and open: ${abs}`, 'FILE_CHANGED');
		}
	}
	let fd;
	try {
		fd = fsImpl.openSync(abs, OPEN_READ_FLAGS);
		const fst = fsImpl.fstatSync(fd);
		if (!fst.isFile()) throw new SafeReadError(`not a regular file: ${abs}`, 'NOT_REGULAR_FILE');
		if (fst.nlink !== 1) throw new SafeReadError(`hardlink rejected (nlink=${fst.nlink}): ${abs}`, 'HARDLINK_REJECTED');
		if (fst.size > max) throw new SafeReadError(`file exceeds ${max} bytes (${fst.size}): ${abs}`, 'FILE_OVERSIZE');
		if (fst.dev !== st.dev || fst.ino !== st.ino) throw new SafeReadError(`file changed between check and open: ${abs}`, 'FILE_CHANGED');
		if (hasSymlinkAncestor(abs, stopAt, opts)) throw new SafeReadError(`ancestor changed between check and open: ${abs}`, 'FILE_CHANGED');
		if (preRealAbs !== null) {
			let realAbs;
			let rst;
			try {
				realAbs = realNative(abs);
				rst = fsImpl.statSync(realAbs);
			} catch {
				throw new SafeReadError(`file changed between check and open: ${abs}`, 'FILE_CHANGED');
			}
			const fold = (p) => (platform === 'win32' || platform === 'darwin' ? p.toLowerCase() : p);
			if (fold(realAbs) !== fold(preRealAbs)) throw new SafeReadError(`path resolved outside checked location: ${abs}`, 'FILE_CHANGED');
			if (rst.dev !== fst.dev || rst.ino !== fst.ino) throw new SafeReadError(`file changed between check and open: ${abs}`, 'FILE_CHANGED');
		}
		const buf = Buffer.allocUnsafe(fst.size);
		let off = 0;
		while (off < fst.size) {
			const n = fsImpl.readSync(fd, buf, off, fst.size - off, off);
			if (n <= 0) break;
			off += n;
		}
		return buf.subarray(0, off);
	} catch (err) {
		if (err instanceof SafeReadError) throw err;
		// O_NOFOLLOW on a link: ELOOP on Linux and macOS (EMLINK on some BSDs), EINVAL on others.
		if (err && ['ELOOP', 'EMLINK', 'EINVAL'].includes(err.code)) throw new SafeReadError(`O_NOFOLLOW rejected symlink: ${abs}`, 'SYMLINK_REJECTED');
		throw new SafeReadError(`failed reading ${abs}: ${err && err.message}`, 'READ_FAULT');
	} finally {
		if (fd !== undefined) {
			try { fsImpl.closeSync(fd); } catch { /* a failed close leaves nothing to read */ }
		}
	}
}

/** readBoundedFile, decoded as UTF-8. Same options, same errors. */
export function readBoundedText(file, opts = {}) {
	return readBoundedFile(file, opts).toString('utf8');
}

// A host path: a drive path (C:\ or C:/), a UNC path, or a home-folder path on macOS and Linux. Non-global so .test() is
// stateless; the scrub below builds its own global copy.
export const HOST_PATH_RE = /(?:\b[A-Za-z]:[\\/]|\\\\[^\\/\s"'<>|]+[\\/]|(?<![\w.~-])\/(?:Users|home|root)(?=\/))[^\s"'<>|]*/;
const HOST_PATH_RE_G = new RegExp(HOST_PATH_RE.source, 'g');
const SECRET_RES_G = SECRET_VALUE.map(([, re]) => new RegExp(re.source, re.flags.includes('g') ? re.flags : `${re.flags}g`));

export const REDACTED_SECRET = '[redacted]';
export const REDACTED_PATH = '<path>';

/**
 * Remove secret values and host paths from text, so it is safe to log or show. A secret goes first (it can sit inside a
 * path or a URL), then paths. The replacements contain neither pattern, so one pass per pattern is enough.
 *
 * Args:
 *     text: any value; it is read as a string
 *     opts: optional { maxLength } to cut the result (after scrubbing, so a cut never splits a secret into a shorter one)
 *
 * Returns:
 *     The scrubbed string
 */
export function scrubText(text, opts = {}) {
	let out = String(text ?? '');
	for (const re of SECRET_RES_G) out = out.replace(re, REDACTED_SECRET);
	out = out.replace(HOST_PATH_RE_G, REDACTED_PATH);
	const max = opts && Number.isFinite(opts.maxLength) ? opts.maxLength : null;
	return max !== null && out.length > max ? out.slice(0, Math.max(0, max)) : out;
}
