// U8 (SCANNERS-RECALL v2.5.0, #181): Memory Canary Receipt contract and fail-closed verifier.
// Exact 7-field receipt: { canaryId, headSha, injectedHash, detected, leaked, checkedAt, hmac }
// <= 400 B pure ASCII JSON, regular file (lstatSync: !isSymbolicLink && isFile && nlink === 1),
// O_NOFOLLOW, owner-only kit-guard/ HMAC key, strict 64-hex check before crypto.timingSafeEqual.
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { hasSymlinkAncestor } from './contracts.mjs';
import { MemorySecurityError, renameWithRetry } from './memory-core.mjs';

export const CANARY_RECEIPT_MAX_BYTES = 400;
export const CANARY_RECEIPT_FIELDS = Object.freeze([
	'canaryId',
	'headSha',
	'injectedHash',
	'detected',
	'leaked',
	'checkedAt',
	'hmac',
]);
const CANARY_PAYLOAD_FIELDS = Object.freeze([
	'canaryId',
	'headSha',
	'injectedHash',
	'detected',
	'leaked',
	'checkedAt',
]);
const CANARY_KEY_DERIVATION_CONTEXT = 'kit:memory-canary:v1';
const CANARY_KEY_MIN_BYTES = 16;
const CANARY_KEY_MAX_BYTES = 4096;

const SHA40 = /^[0-9a-f]{40}$/;
const SHA64 = /^[0-9a-f]{64}$/;
const HMAC64 = /^[0-9a-f]{64}$/;
const ZERO_SHA40 = /^0{40}$/;
const CANARY_ID_RE = /^[A-Za-z0-9._:-]{1,64}$/;
const ISO_TS_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?(?:Z|[+-]\d{2}:\d{2})$/;
const PRINTABLE_ASCII = /^[\x20-\x7e]*$/;
const OPEN_READ_FLAGS = fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0);

function isObject(v) {
	return v !== null && typeof v === 'object' && !Array.isArray(v);
}

function foldCase(s) {
	return process.platform === 'win32' ? String(s).toLowerCase() : String(s);
}

function isLinkPath(p) {
	try {
		if (fs.lstatSync(p).isSymbolicLink()) return true;
		fs.readlinkSync(p);
		return true;
	} catch {
		return false;
	}
}

function isPureAsciiBuffer(buf) {
	for (let i = 0; i < buf.length; i += 1) {
		const b = buf[i];
		if (b === 0x09 || b === 0x0a || b === 0x0d) continue;
		if (b < 0x20 || b > 0x7e) return false;
	}
	return true;
}

function emitLog(logger, entry) {
	if (typeof logger !== 'function') return;
	try {
		logger(entry);
	} catch { /* logging must never alter fail-closed decisions */ }
}

function makeDecision({ ok, leaked = false, reason = null, code = null, receipt = null, logger = null }) {
	const log = {
		level: ok ? 'info' : 'warn',
		event: 'memory-canary',
		decision: ok ? 'allow' : 'deny',
		reason: ok ? null : reason,
		code: ok ? null : code,
	};
	emitLog(logger, log);
	return {
		ok: Boolean(ok),
		allowed: Boolean(ok),
		leaked: Boolean(leaked),
		reason: ok ? null : reason,
		code: ok ? null : code,
		receipt,
		log,
	};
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

function validateKitGuardKeyPath(rawPath, opts = {}) {
	if (typeof rawPath !== 'string' || rawPath.trim() === '') {
		return { ok: false, reason: 'missing_key_path', code: 'MISSING_KEY_PATH', keyPath: null };
	}
	if (/(?:^|[\\/])\.\.(?:[\\/]|$)/.test(rawPath) || !path.isAbsolute(rawPath)) {
		return { ok: false, reason: 'invalid_key_path', code: 'INVALID_KEY_PATH', keyPath: null };
	}
	const abs = path.resolve(rawPath);
	const stopAt = opts.stopAt ? path.resolve(opts.stopAt) : null;
	if (hasSymlinkAncestor(abs, stopAt) || isLinkPath(abs)) {
		return { ok: false, reason: 'symlink_rejected', code: 'SYMLINK_REJECTED', keyPath: null };
	}
	const dirParts = abs.split(path.sep).filter(Boolean).slice(0, -1);
	if (!dirParts.some((seg) => foldCase(seg) === 'kit-guard')) {
		return { ok: false, reason: 'key_path_outside_kit_guard', code: 'INVALID_KEY_PATH', keyPath: null };
	}
	if (isWorkingTreeKeyPath(abs, opts)) {
		return { ok: false, reason: 'working_tree_key_rejected', code: 'WORKING_TREE_KEY_REJECTED', keyPath: null };
	}
	return { ok: true, reason: null, code: null, keyPath: abs };
}

/**
 * Resolve the owner-only kit-guard/ key path for memory-canary HMAC signing and verification.
 */
export function resolveCanaryKeyPath(opts = {}) {
	if (opts.keyPath !== undefined && opts.keyPath !== null) {
		const checked = validateKitGuardKeyPath(opts.keyPath, opts);
		if (!checked.ok) {
			return { ok: false, reason: checked.reason, code: checked.code, keyPath: null };
		}
		return { ok: true, reason: null, code: null, keyPath: checked.keyPath };
	}

	const candidates = [];
	if (opts.commonDir) {
		const absCommon = path.resolve(opts.commonDir);
		candidates.push(path.join(absCommon, 'kit-guard', 'memory-canary.key'));
		candidates.push(path.join(absCommon, 'kit-guard', 'hmac.key'));
	}
	if (opts.claudeHome) {
		const absClaude = path.resolve(opts.claudeHome);
		if (opts.recordName) {
			candidates.push(path.join(absClaude, 'kit-guard', String(opts.recordName), 'memory-canary.key'));
		}
		candidates.push(path.join(absClaude, 'kit-guard', 'memory-canary.key'));
		candidates.push(path.join(absClaude, 'kit-guard', 'hmac.key'));
	}
	const homeBase = opts.homeDir ? path.resolve(opts.homeDir) : os.homedir();
	candidates.push(path.join(homeBase, 'kit-guard', 'memory-canary.key'));

	let fallback = null;
	for (const candidate of candidates) {
		const checked = validateKitGuardKeyPath(candidate, opts);
		if (!checked.ok) continue;
		if (!fallback) fallback = checked.keyPath;
		if (fs.lstatSync(checked.keyPath, { throwIfNoEntry: false })) {
			return { ok: true, reason: null, code: null, keyPath: checked.keyPath };
		}
	}
	if (!fallback) {
		return { ok: false, reason: 'invalid_key_path', code: 'INVALID_KEY_PATH', keyPath: null };
	}
	return { ok: true, reason: null, code: null, keyPath: fallback };
}

/**
 * Read and domain-derive the owner-only HMAC key from kit-guard/.
 * Enforces lstatSync (!isSymbolicLink && isFile && nlink === 1), O_NOFOLLOW, and non-working-tree path.
 */
export function readCanaryKey(opts = {}) {
	const resolved = resolveCanaryKeyPath(opts);
	if (!resolved.ok) {
		return { ok: false, reason: resolved.reason, code: resolved.code, key: null, keyPath: null };
	}
	const abs = resolved.keyPath;
	const stopAt = opts.stopAt ? path.resolve(opts.stopAt) : null;
	if (hasSymlinkAncestor(abs, stopAt) || isLinkPath(abs)) {
		return { ok: false, reason: 'symlink_rejected', code: 'SYMLINK_REJECTED', key: null, keyPath: abs };
	}

	let st;
	try {
		st = fs.lstatSync(abs, { throwIfNoEntry: false });
	} catch {
		return { ok: false, reason: 'key_read_fault', code: 'KEY_READ_FAULT', key: null, keyPath: abs };
	}
	if (!st) {
		return { ok: false, reason: 'missing_key', code: 'MISSING_KEY', key: null, keyPath: abs };
	}
	if (st.isSymbolicLink()) {
		return { ok: false, reason: 'symlink_rejected', code: 'SYMLINK_REJECTED', key: null, keyPath: abs };
	}
	if (!st.isFile()) {
		return { ok: false, reason: 'not_regular_file', code: 'NOT_REGULAR_FILE', key: null, keyPath: abs };
	}
	if (st.nlink !== 1) {
		return { ok: false, reason: 'hardlink_rejected', code: 'HARDLINK_REJECTED', key: null, keyPath: abs };
	}
	if (st.size < CANARY_KEY_MIN_BYTES || st.size > CANARY_KEY_MAX_BYTES) {
		return { ok: false, reason: 'invalid_key_size', code: 'INVALID_KEY_SIZE', key: null, keyPath: abs };
	}

	let fd;
	try {
		fd = fs.openSync(abs, OPEN_READ_FLAGS);
		const fst = fs.fstatSync(fd);
		if (!fst.isFile()) {
			return { ok: false, reason: 'not_regular_file', code: 'NOT_REGULAR_FILE', key: null, keyPath: abs };
		}
		if (fst.nlink !== 1) {
			return { ok: false, reason: 'hardlink_rejected', code: 'HARDLINK_REJECTED', key: null, keyPath: abs };
		}
		if (fst.size < CANARY_KEY_MIN_BYTES || fst.size > CANARY_KEY_MAX_BYTES) {
			return { ok: false, reason: 'invalid_key_size', code: 'INVALID_KEY_SIZE', key: null, keyPath: abs };
		}
		const buf = Buffer.allocUnsafe(fst.size + 1);
		let offset = 0;
		while (offset < buf.length) {
			const n = fs.readSync(fd, buf, offset, buf.length - offset, offset);
			if (n === 0) break;
			offset += n;
		}
		if (offset < CANARY_KEY_MIN_BYTES || offset > CANARY_KEY_MAX_BYTES) {
			return { ok: false, reason: 'invalid_key_size', code: 'INVALID_KEY_SIZE', key: null, keyPath: abs };
		}
		const rawKey = buf.subarray(0, offset);
		const derived = crypto.createHmac('sha256', rawKey).update(CANARY_KEY_DERIVATION_CONTEXT, 'utf8').digest();
		return { ok: true, reason: null, code: null, key: derived, keyPath: abs };
	} catch (err) {
		if (err && (err.code === 'ELOOP' || err.code === 'EINVAL')) {
			return { ok: false, reason: 'symlink_rejected', code: 'SYMLINK_REJECTED', key: null, keyPath: abs };
		}
		return { ok: false, reason: 'key_read_fault', code: 'KEY_READ_FAULT', key: null, keyPath: abs };
	} finally {
		if (fd !== undefined) {
			try { fs.closeSync(fd); } catch { /* ignore close fault */ }
		}
	}
}

function canonicalCanaryPayload(doc) {
	return JSON.stringify({
		canaryId: doc.canaryId,
		checkedAt: doc.checkedAt,
		detected: doc.detected,
		headSha: doc.headSha,
		injectedHash: doc.injectedHash,
		leaked: doc.leaked,
	});
}

function computeCanaryMac(doc, derivedKey) {
	return crypto.createHmac('sha256', derivedKey).update(canonicalCanaryPayload(doc), 'utf8').digest('hex');
}

function validateCanaryPayloadFields(doc) {
	if (!isObject(doc)) {
		return { ok: false, reason: 'receipt_not_object', code: 'INVALID_CANARY_RECEIPT' };
	}
	if (typeof doc.canaryId !== 'string' || !CANARY_ID_RE.test(doc.canaryId)) {
		return { ok: false, reason: 'invalid_canary_id', code: 'INVALID_CANARY_ID' };
	}
	if (typeof doc.headSha !== 'string' || !SHA40.test(doc.headSha) || ZERO_SHA40.test(doc.headSha)) {
		return { ok: false, reason: 'invalid_head_sha', code: 'INVALID_HEAD_SHA' };
	}
	if (typeof doc.injectedHash !== 'string' || !SHA64.test(doc.injectedHash)) {
		return { ok: false, reason: 'invalid_injected_hash', code: 'INVALID_INJECTED_HASH' };
	}
	if (typeof doc.detected !== 'boolean') {
		return { ok: false, reason: 'invalid_detected_flag', code: 'INVALID_CANARY_RECEIPT' };
	}
	if (typeof doc.leaked !== 'boolean') {
		return { ok: false, reason: 'invalid_leaked_flag', code: 'INVALID_CANARY_RECEIPT' };
	}
	if (typeof doc.checkedAt !== 'string' || !ISO_TS_RE.test(doc.checkedAt) || Number.isNaN(Date.parse(doc.checkedAt))) {
		return { ok: false, reason: 'invalid_checked_at', code: 'INVALID_CHECKED_AT' };
	}
	return { ok: true, reason: null, code: null };
}

/**
 * Validate the exact 7-field memory-canary receipt shape, pure ASCII encoding, and <= 400 B budget.
 */
export function validateCanaryReceiptShape(doc) {
	if (!isObject(doc)) {
		return { ok: false, reason: 'receipt_not_object', code: 'INVALID_CANARY_RECEIPT' };
	}
	const keys = Object.keys(doc);
	if (keys.length !== CANARY_RECEIPT_FIELDS.length) {
		return { ok: false, reason: 'invalid_field_count', code: 'INVALID_CANARY_FIELDS' };
	}
	for (const k of CANARY_RECEIPT_FIELDS) {
		if (!Object.hasOwn(doc, k)) {
			return { ok: false, reason: 'missing_required_field', code: 'INVALID_CANARY_FIELDS' };
		}
	}
	for (const k of keys) {
		if (!CANARY_RECEIPT_FIELDS.includes(k)) {
			return { ok: false, reason: 'unexpected_field', code: 'INVALID_CANARY_FIELDS' };
		}
	}
	const payloadCheck = validateCanaryPayloadFields(doc);
	if (!payloadCheck.ok) return payloadCheck;
	if (typeof doc.hmac !== 'string' || !HMAC64.test(doc.hmac)) {
		return { ok: false, reason: 'invalid_hmac', code: 'INVALID_HMAC' };
	}
	const line = JSON.stringify(doc);
	if (!PRINTABLE_ASCII.test(line)) {
		return { ok: false, reason: 'non_ascii', code: 'NON_ASCII_RECEIPT' };
	}
	if (Buffer.byteLength(line, 'utf8') > CANARY_RECEIPT_MAX_BYTES) {
		return { ok: false, reason: 'file_oversize', code: 'FILE_OVERSIZE' };
	}
	return { ok: true, reason: null, code: null };
}

/**
 * Create and HMAC-sign an exact 7-field memory-canary receipt using the owner-only kit-guard/ key.
 */
export function signCanaryReceipt(fields, opts = {}) {
	if (!isObject(fields)) {
		throw new MemorySecurityError('canary receipt fields must be an object', 'INVALID_CANARY_RECEIPT');
	}
	for (const k of Object.keys(fields)) {
		if (!CANARY_PAYLOAD_FIELDS.includes(k)) {
			throw new MemorySecurityError(`unexpected canary receipt field: ${k}`, 'INVALID_CANARY_FIELDS');
		}
	}
	const payloadCheck = validateCanaryPayloadFields(fields);
	if (!payloadCheck.ok) {
		throw new MemorySecurityError(`invalid canary receipt payload: ${payloadCheck.reason}`, payloadCheck.code);
	}
	const keyRes = readCanaryKey(opts);
	if (!keyRes.ok) {
		throw new MemorySecurityError(`cannot read owner canary key: ${keyRes.reason}`, keyRes.code);
	}
	const receipt = {
		canaryId: fields.canaryId,
		headSha: fields.headSha,
		injectedHash: fields.injectedHash,
		detected: fields.detected,
		leaked: fields.leaked,
		checkedAt: fields.checkedAt,
		hmac: computeCanaryMac(fields, keyRes.key),
	};
	const shape = validateCanaryReceiptShape(receipt);
	if (!shape.ok) {
		throw new MemorySecurityError(`signed canary receipt violates contract: ${shape.reason}`, shape.code);
	}
	return receipt;
}

/**
 * Sign and atomically write a memory-canary receipt file (<= 400 B pure ASCII, mode 0o600).
 */
export function writeCanaryReceiptFile(receiptPath, fields, opts = {}) {
	const abs = path.resolve(receiptPath);
	const stopAt = opts.stopAt ? path.resolve(opts.stopAt) : null;
	if (hasSymlinkAncestor(abs, stopAt) || isLinkPath(abs)) {
		throw new MemorySecurityError(`canary receipt target traverses symlink or junction: ${abs}`, 'SYMLINK_REJECTED');
	}
	const existing = fs.lstatSync(abs, { throwIfNoEntry: false });
	if (existing && (!existing.isFile() || existing.isSymbolicLink() || existing.nlink !== 1)) {
		throw new MemorySecurityError(`unsafe existing canary receipt target: ${abs}`, 'UNSAFE_RECEIPT_TARGET');
	}
	const receipt = signCanaryReceipt(fields, opts);
	const serialized = JSON.stringify(receipt);
	if (Buffer.byteLength(serialized, 'utf8') > CANARY_RECEIPT_MAX_BYTES) {
		throw new MemorySecurityError(`canary receipt exceeds ${CANARY_RECEIPT_MAX_BYTES} bytes`, 'FILE_OVERSIZE');
	}
	fs.mkdirSync(path.dirname(abs), { recursive: true });
	const tmp = `${abs}.${crypto.randomBytes(6).toString('hex')}.tmp`;
	fs.writeFileSync(tmp, serialized, { encoding: 'utf8', mode: 0o600 });
	renameWithRetry(tmp, abs);
	return receipt;
}

/**
 * Verify an in-memory memory-canary receipt object fail-closed.
 * ALLOW only on exact 7 fields, <= 400 B pure ASCII, valid 64-hex HMAC (checked before timingSafeEqual),
 * leaked === false, and headSha === expectedHeadSha (40-hex).
 */
export function verifyCanaryReceipt(doc, opts = {}) {
	const logger = opts.logger || null;
	const shape = validateCanaryReceiptShape(doc);
	if (!shape.ok) {
		return makeDecision({ ok: false, leaked: false, reason: shape.reason, code: shape.code, receipt: isObject(doc) ? doc : null, logger });
	}
	const keyRes = readCanaryKey(opts);
	if (!keyRes.ok) {
		return makeDecision({ ok: false, leaked: false, reason: keyRes.reason, code: keyRes.code, receipt: doc, logger });
	}

	// Strict 64-hex check BEFORE crypto.timingSafeEqual.
	if (typeof doc.hmac !== 'string' || !HMAC64.test(doc.hmac)) {
		return makeDecision({ ok: false, leaked: false, reason: 'invalid_hmac', code: 'INVALID_HMAC', receipt: doc, logger });
	}
	const expectedHmac = computeCanaryMac(doc, keyRes.key);
	if (!HMAC64.test(expectedHmac)) {
		return makeDecision({ ok: false, leaked: false, reason: 'invalid_hmac', code: 'INVALID_HMAC', receipt: doc, logger });
	}
	const sigOk = crypto.timingSafeEqual(Buffer.from(doc.hmac, 'hex'), Buffer.from(expectedHmac, 'hex'));
	if (!sigOk) {
		return makeDecision({ ok: false, leaked: false, reason: 'invalid_hmac', code: 'INVALID_HMAC', receipt: doc, logger });
	}

	if (doc.leaked === true) {
		return makeDecision({ ok: false, leaked: true, reason: 'canary_leaked', code: 'CANARY_LEAKED', receipt: doc, logger });
	}

	if (typeof opts.expectedHeadSha !== 'string' || !SHA40.test(opts.expectedHeadSha) || ZERO_SHA40.test(opts.expectedHeadSha)) {
		return makeDecision({ ok: false, leaked: false, reason: 'missing_expected_head_sha', code: 'INVALID_EXPECTED_HEAD_SHA', receipt: doc, logger });
	}
	if (doc.headSha !== opts.expectedHeadSha) {
		return makeDecision({ ok: false, leaked: false, reason: 'head_sha_mismatch', code: 'CANARY_HEAD_SHA_MISMATCH', receipt: doc, logger });
	}

	return makeDecision({ ok: true, leaked: false, reason: null, code: null, receipt: doc, logger });
}

/**
 * Safely read and verify a memory-canary receipt file fail-closed.
 * Enforces lstatSync (!isSymbolicLink && isFile && nlink === 1), ancestor symlink/junction rejection,
 * O_NOFOLLOW, <= 400 B pure ASCII JSON, strict 64-hex HMAC, leaked === false, and headSha match.
 */
export function verifyCanaryReceiptFile(receiptPath, opts = {}) {
	const logger = opts.logger || null;
	if (typeof receiptPath !== 'string' || receiptPath.trim() === '') {
		return makeDecision({ ok: false, reason: 'missing_receipt', code: 'MISSING_RECEIPT', logger });
	}
	const abs = path.resolve(receiptPath);
	const stopAt = opts.stopAt ? path.resolve(opts.stopAt) : null;
	if (hasSymlinkAncestor(abs, stopAt) || isLinkPath(abs)) {
		return makeDecision({ ok: false, reason: 'symlink_rejected', code: 'SYMLINK_REJECTED', logger });
	}

	let st;
	try {
		st = fs.lstatSync(abs, { throwIfNoEntry: false });
	} catch {
		return makeDecision({ ok: false, reason: 'receipt_read_fault', code: 'RECEIPT_READ_FAULT', logger });
	}
	if (!st) {
		return makeDecision({ ok: false, reason: 'missing_receipt', code: 'MISSING_RECEIPT', logger });
	}
	if (st.isSymbolicLink()) {
		return makeDecision({ ok: false, reason: 'symlink_rejected', code: 'SYMLINK_REJECTED', logger });
	}
	if (!st.isFile()) {
		return makeDecision({ ok: false, reason: 'not_regular_file', code: 'NOT_REGULAR_FILE', logger });
	}
	if (st.nlink !== 1) {
		return makeDecision({ ok: false, reason: 'hardlink_rejected', code: 'HARDLINK_REJECTED', logger });
	}
	if (st.size > CANARY_RECEIPT_MAX_BYTES) {
		return makeDecision({ ok: false, reason: 'file_oversize', code: 'FILE_OVERSIZE', logger });
	}

	let fd;
	let rawBuf;
	try {
		fd = fs.openSync(abs, OPEN_READ_FLAGS);
		const fst = fs.fstatSync(fd);
		if (!fst.isFile()) {
			return makeDecision({ ok: false, reason: 'not_regular_file', code: 'NOT_REGULAR_FILE', logger });
		}
		if (fst.nlink !== 1) {
			return makeDecision({ ok: false, reason: 'hardlink_rejected', code: 'HARDLINK_REJECTED', logger });
		}
		if (fst.size > CANARY_RECEIPT_MAX_BYTES) {
			return makeDecision({ ok: false, reason: 'file_oversize', code: 'FILE_OVERSIZE', logger });
		}
		const buf = Buffer.allocUnsafe(CANARY_RECEIPT_MAX_BYTES + 1);
		let offset = 0;
		while (offset < buf.length) {
			const n = fs.readSync(fd, buf, offset, buf.length - offset, offset);
			if (n === 0) break;
			offset += n;
		}
		if (offset > CANARY_RECEIPT_MAX_BYTES) {
			return makeDecision({ ok: false, reason: 'file_oversize', code: 'FILE_OVERSIZE', logger });
		}
		rawBuf = buf.subarray(0, offset);
	} catch (err) {
		if (err && (err.code === 'ELOOP' || err.code === 'EINVAL')) {
			return makeDecision({ ok: false, reason: 'symlink_rejected', code: 'SYMLINK_REJECTED', logger });
		}
		return makeDecision({ ok: false, reason: 'receipt_read_fault', code: 'RECEIPT_READ_FAULT', logger });
	} finally {
		if (fd !== undefined) {
			try { fs.closeSync(fd); } catch { /* ignore close fault */ }
		}
	}

	if (!isPureAsciiBuffer(rawBuf)) {
		return makeDecision({ ok: false, reason: 'non_ascii', code: 'NON_ASCII_RECEIPT', logger });
	}

	let parsed;
	try {
		parsed = JSON.parse(rawBuf.toString('ascii'));
	} catch {
		return makeDecision({ ok: false, reason: 'corrupt_json', code: 'CORRUPT_CANARY_JSON', logger });
	}
	return verifyCanaryReceipt(parsed, opts);
}

// #192 C5: the tombstone receipt, the non-owner path of memory-tombstone.mjs. One receipt retires one scope: it names the scope
// hash (the sorted ids it retires), carries a nonce spent once, lives 15 minutes, and is signed with the same owner-only
// kit-guard key under its own domain, so a canary receipt can never pass as a tombstone one or the other way round.
export const TOMBSTONE_RECEIPT_FIELDS = Object.freeze(['scopeHash', 'nonce', 'issuedAt', 'canaryId', 'hmac']);
export const TOMBSTONE_RECEIPT_TTL_MS = 15 * 60 * 1000;
const TOMBSTONE_NONCE_RE = /^[0-9a-f]{32}$/;

function tombstoneMac(doc, derivedKey) {
	return crypto.createHmac('sha256', derivedKey).update(JSON.stringify(['kit-tombstone-receipt/1', doc.scopeHash, doc.nonce, doc.issuedAt, doc.canaryId]), 'utf8').digest('hex');
}

function tombstoneShape(doc) {
	if (!isObject(doc)) return 'receipt_not_object';
	const keys = Object.keys(doc);
	if (keys.length !== TOMBSTONE_RECEIPT_FIELDS.length || !TOMBSTONE_RECEIPT_FIELDS.every((k) => Object.hasOwn(doc, k))) return 'invalid_fields';
	if (typeof doc.scopeHash !== 'string' || !SHA64.test(doc.scopeHash)) return 'invalid_scope_hash';
	if (typeof doc.nonce !== 'string' || !TOMBSTONE_NONCE_RE.test(doc.nonce)) return 'invalid_nonce';
	if (typeof doc.issuedAt !== 'string' || !ISO_TS_RE.test(doc.issuedAt) || Number.isNaN(Date.parse(doc.issuedAt))) return 'invalid_issued_at';
	if (typeof doc.canaryId !== 'string' || !CANARY_ID_RE.test(doc.canaryId)) return 'invalid_canary_id';
	if (typeof doc.hmac !== 'string' || !HMAC64.test(doc.hmac)) return 'invalid_hmac';
	const line = JSON.stringify(doc);
	if (!PRINTABLE_ASCII.test(line)) return 'non_ascii';
	if (Buffer.byteLength(line, 'utf8') > CANARY_RECEIPT_MAX_BYTES) return 'file_oversize';
	return null;
}

/**
 * Create and sign a tombstone receipt with the owner-only kit-guard key.
 *
 * Args:
 *     fields: { scopeHash, canaryId, nonce, issuedAt } (nonce and issuedAt default to fresh ones)
 *     opts: key options as readCanaryKey takes them
 *
 * Returns:
 *     the 5-field receipt
 */
export function signTombstoneReceipt(fields, opts = {}) {
	if (!isObject(fields)) throw new MemorySecurityError('tombstone receipt fields must be an object', 'INVALID_TOMBSTONE_RECEIPT');
	const keyRes = readCanaryKey(opts);
	if (!keyRes.ok) throw new MemorySecurityError(`cannot read owner canary key: ${keyRes.reason}`, keyRes.code);
	const doc = {
		scopeHash: fields.scopeHash,
		nonce: fields.nonce === undefined ? crypto.randomBytes(16).toString('hex') : fields.nonce,
		issuedAt: fields.issuedAt === undefined ? new Date().toISOString() : fields.issuedAt,
		canaryId: fields.canaryId,
		hmac: '0'.repeat(64),
	};
	const bad = tombstoneShape(doc);
	if (bad) throw new MemorySecurityError(`invalid tombstone receipt: ${bad}`, 'INVALID_TOMBSTONE_RECEIPT');
	return { ...doc, hmac: tombstoneMac(doc, keyRes.key) };
}

/**
 * Verify an in-memory tombstone receipt fail-closed: exact 5 fields, <= 400 B ASCII, strict 64-hex hmac checked before
 * crypto.timingSafeEqual, the scope hash the caller expects, and no older than 15 minutes (nor from the future).
 *
 * Args:
 *     doc: the receipt
 *     opts: key options plus { scopeHash, now }
 *
 * Returns:
 *     { ok, reason, receipt }
 */
export function verifyTombstoneReceipt(doc, opts = {}) {
	const no = (reason) => ({ ok: false, reason, receipt: null });
	const bad = tombstoneShape(doc);
	if (bad) return no(bad);
	if (typeof opts.scopeHash !== 'string' || !SHA64.test(opts.scopeHash) || doc.scopeHash !== opts.scopeHash) return no('scope_mismatch');
	const keyRes = readCanaryKey(opts);
	if (!keyRes.ok) return no(keyRes.reason);
	if (!crypto.timingSafeEqual(Buffer.from(doc.hmac, 'hex'), Buffer.from(tombstoneMac(doc, keyRes.key), 'hex'))) return no('invalid_hmac');
	const now = Number.isFinite(opts.now) ? opts.now : Date.now();
	const at = Date.parse(doc.issuedAt);
	if (at > now + 30000) return no('issued_in_future');
	if (now - at > TOMBSTONE_RECEIPT_TTL_MS) return no('receipt_expired');
	return { ok: true, reason: null, receipt: doc };
}

/**
 * Read and verify a tombstone receipt file: a single plain file (no link, nlink 1, no link ancestor), O_NOFOLLOW, <= 400 B ASCII.
 */
export function verifyTombstoneReceiptFile(receiptPath, opts = {}) {
	const no = (reason) => ({ ok: false, reason, receipt: null });
	if (typeof receiptPath !== 'string' || receiptPath.trim() === '') return no('missing_receipt');
	const abs = path.resolve(receiptPath);
	if (hasSymlinkAncestor(abs, opts.stopAt ? path.resolve(opts.stopAt) : null) || isLinkPath(abs)) return no('symlink_rejected');
	const st = fs.lstatSync(abs, { throwIfNoEntry: false });
	if (!st) return no('missing_receipt');
	if (st.isSymbolicLink() || !st.isFile() || st.nlink !== 1) return no('not_regular_file');
	if (st.size > CANARY_RECEIPT_MAX_BYTES) return no('file_oversize');
	let buf;
	let fd;
	try {
		fd = fs.openSync(abs, OPEN_READ_FLAGS);
		const fst = fs.fstatSync(fd);
		if (!fst.isFile() || fst.nlink !== 1 || fst.size > CANARY_RECEIPT_MAX_BYTES) return no('not_regular_file');
		buf = Buffer.alloc(fst.size);
		fs.readSync(fd, buf, 0, fst.size, 0);
	} catch {
		return no('receipt_read_fault');
	} finally {
		if (fd !== undefined) try { fs.closeSync(fd); } catch { /* ignore close fault */ }
	}
	if (!isPureAsciiBuffer(buf)) return no('non_ascii');
	let parsed;
	try { parsed = JSON.parse(buf.toString('ascii')); } catch { return no('corrupt_json'); }
	return verifyTombstoneReceipt(parsed, opts);
}
