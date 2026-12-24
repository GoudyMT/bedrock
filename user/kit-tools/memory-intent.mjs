// U8 (SCANNERS-RECALL v2.5.0, #176 C2): Owner Intent HMAC Card contract and fail-closed verifier.
// Exact 6-field card: { intentId, scope, ownerSig, issuedAt, expiresAt, hmac }
// <= 512 B pure ASCII JSON, regular file (lstatSync: !isSymbolicLink && isFile && nlink === 1),
// O_NOFOLLOW, owner-only kit-guard/ HMAC key derivation, strict 64-hex check before timingSafeEqual,
// strict TTL (issuedAt <= now < expiresAt), and explicit non-wildcard scope (zero '*' anywhere).
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { hasSymlinkAncestor } from './contracts.mjs';
import { MemorySecurityError, renameWithRetry } from './memory-core.mjs';

export const INTENT_CARD_MAX_BYTES = 512;
export const INTENT_CARD_FIELDS = Object.freeze([
	'intentId',
	'scope',
	'ownerSig',
	'issuedAt',
	'expiresAt',
	'hmac',
]);
const INTENT_PAYLOAD_FIELDS = Object.freeze([
	'intentId',
	'scope',
	'ownerSig',
	'issuedAt',
	'expiresAt',
]);
export const INTENT_KEY_DERIVATION_CONTEXT = 'kit:memory-intent:v1';
const INTENT_KEY_MIN_BYTES = 16;
const INTENT_KEY_MAX_BYTES = 4096;

const HMAC64 = /^[0-9a-f]{64}$/;
const INTENT_ID_RE = /^[A-Za-z0-9._:-]{1,64}$/;
const OWNER_SIG_RE = /^[A-Za-z0-9._:+/=-]{8,128}$/;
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

function makeDecision({ ok, reason = null, code = null, card = null, logger = null }) {
	const log = {
		level: ok ? 'info' : 'warn',
		event: 'memory-intent',
		decision: ok ? 'allow' : 'deny',
		reason: ok ? null : reason,
		code: ok ? null : code,
	};
	emitLog(logger, log);
	return {
		ok: Boolean(ok),
		allowed: Boolean(ok),
		reason: ok ? null : reason,
		code: ok ? null : code,
		card,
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
 * Resolve the owner-only kit-guard/ key path for memory-intent HMAC key derivation.
 * Rejects any caller-supplied key path outside kit-guard/, inside a working tree, or symlinked.
 */
export function resolveIntentKeyPath(opts = {}) {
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
		candidates.push(path.join(absCommon, 'kit-guard', 'memory-intent.key'));
		candidates.push(path.join(absCommon, 'kit-guard', 'hmac.key'));
	}
	if (opts.claudeHome) {
		const absClaude = path.resolve(opts.claudeHome);
		if (opts.recordName) {
			candidates.push(path.join(absClaude, 'kit-guard', String(opts.recordName), 'memory-intent.key'));
		}
		candidates.push(path.join(absClaude, 'kit-guard', 'memory-intent.key'));
		candidates.push(path.join(absClaude, 'kit-guard', 'hmac.key'));
	}
	const homeBase = opts.homeDir ? path.resolve(opts.homeDir) : os.homedir();
	candidates.push(path.join(homeBase, 'kit-guard', 'memory-intent.key'));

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
 * Derive the 32-byte owner-only intent HMAC key from a kit-guard/ key file.
 * Enforces lstatSync (!isSymbolicLink && isFile && nlink === 1), O_NOFOLLOW, and non-working-tree path.
 */
export function deriveIntentKey(opts = {}) {
	const resolved = resolveIntentKeyPath(opts);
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
	if (st.size < INTENT_KEY_MIN_BYTES || st.size > INTENT_KEY_MAX_BYTES) {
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
		if (fst.size < INTENT_KEY_MIN_BYTES || fst.size > INTENT_KEY_MAX_BYTES) {
			return { ok: false, reason: 'invalid_key_size', code: 'INVALID_KEY_SIZE', key: null, keyPath: abs };
		}
		const buf = Buffer.allocUnsafe(fst.size + 1);
		let offset = 0;
		while (offset < buf.length) {
			const n = fs.readSync(fd, buf, offset, buf.length - offset, offset);
			if (n === 0) break;
			offset += n;
		}
		if (offset < INTENT_KEY_MIN_BYTES || offset > INTENT_KEY_MAX_BYTES) {
			return { ok: false, reason: 'invalid_key_size', code: 'INVALID_KEY_SIZE', key: null, keyPath: abs };
		}
		const rawKey = buf.subarray(0, offset);
		const derived = crypto.createHmac('sha256', rawKey).update(INTENT_KEY_DERIVATION_CONTEXT, 'utf8').digest();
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

function canonicalIntentPayload(doc) {
	return JSON.stringify({
		expiresAt: doc.expiresAt,
		intentId: doc.intentId,
		issuedAt: doc.issuedAt,
		ownerSig: doc.ownerSig,
		scope: doc.scope,
	});
}

function computeIntentMac(doc, derivedKey) {
	return crypto.createHmac('sha256', derivedKey).update(canonicalIntentPayload(doc), 'utf8').digest('hex');
}

function validateScope(scope) {
	if (typeof scope !== 'string') {
		return { ok: false, reason: 'invalid_scope', code: 'INVALID_SCOPE' };
	}
	if (scope.includes('*')) {
		return { ok: false, reason: 'wildcard_scope_rejected', code: 'WILDCARD_SCOPE_REJECTED' };
	}
	if (scope.trim() === '' || scope !== scope.trim() || !PRINTABLE_ASCII.test(scope) || scope.length > 160) {
		return { ok: false, reason: 'invalid_scope', code: 'INVALID_SCOPE' };
	}
	return { ok: true, reason: null, code: null };
}

function validateIntentPayloadFields(doc) {
	if (!isObject(doc)) {
		return { ok: false, reason: 'intent_not_object', code: 'INVALID_INTENT_CARD' };
	}
	const scopeCheck = validateScope(doc.scope);
	if (!scopeCheck.ok) return scopeCheck;
	if (typeof doc.intentId !== 'string' || !INTENT_ID_RE.test(doc.intentId)) {
		return { ok: false, reason: 'invalid_intent_id', code: 'INVALID_INTENT_ID' };
	}
	if (typeof doc.ownerSig !== 'string' || !OWNER_SIG_RE.test(doc.ownerSig)) {
		return { ok: false, reason: 'invalid_owner_sig', code: 'INVALID_OWNER_SIG' };
	}
	if (typeof doc.issuedAt !== 'string' || !ISO_TS_RE.test(doc.issuedAt) || Number.isNaN(Date.parse(doc.issuedAt))) {
		return { ok: false, reason: 'invalid_issued_at', code: 'INVALID_TTL' };
	}
	if (typeof doc.expiresAt !== 'string' || !ISO_TS_RE.test(doc.expiresAt) || Number.isNaN(Date.parse(doc.expiresAt))) {
		return { ok: false, reason: 'invalid_expires_at', code: 'INVALID_TTL' };
	}
	const issuedMs = Date.parse(doc.issuedAt);
	const expiresMs = Date.parse(doc.expiresAt);
	if (!Number.isFinite(issuedMs) || !Number.isFinite(expiresMs) || expiresMs <= issuedMs) {
		return { ok: false, reason: 'invalid_ttl', code: 'INVALID_TTL' };
	}
	return { ok: true, reason: null, code: null, issuedMs, expiresMs };
}

/**
 * Validate the exact 6-field memory-intent card shape, explicit non-wildcard scope,
 * pure ASCII encoding, and <= 512 B budget.
 */
export function validateIntentCardShape(doc) {
	if (!isObject(doc)) {
		return { ok: false, reason: 'intent_not_object', code: 'INVALID_INTENT_CARD' };
	}
	const keys = Object.keys(doc);
	if (keys.length !== INTENT_CARD_FIELDS.length) {
		return { ok: false, reason: 'invalid_field_count', code: 'INVALID_INTENT_FIELDS' };
	}
	for (const k of INTENT_CARD_FIELDS) {
		if (!Object.hasOwn(doc, k)) {
			return { ok: false, reason: 'missing_required_field', code: 'INVALID_INTENT_FIELDS' };
		}
	}
	for (const k of keys) {
		if (!INTENT_CARD_FIELDS.includes(k)) {
			return { ok: false, reason: 'unexpected_field', code: 'INVALID_INTENT_FIELDS' };
		}
	}
	const payloadCheck = validateIntentPayloadFields(doc);
	if (!payloadCheck.ok) return payloadCheck;
	if (typeof doc.hmac !== 'string' || !HMAC64.test(doc.hmac)) {
		return { ok: false, reason: 'invalid_hmac', code: 'INVALID_HMAC' };
	}
	const line = JSON.stringify(doc);
	if (!PRINTABLE_ASCII.test(line)) {
		return { ok: false, reason: 'non_ascii', code: 'NON_ASCII_INTENT' };
	}
	if (Buffer.byteLength(line, 'utf8') > INTENT_CARD_MAX_BYTES) {
		return { ok: false, reason: 'file_oversize', code: 'FILE_OVERSIZE' };
	}
	return { ok: true, reason: null, code: null, issuedMs: payloadCheck.issuedMs, expiresMs: payloadCheck.expiresMs };
}

/**
 * Create and HMAC-sign an exact 6-field owner intent card using the derived kit-guard/ key.
 */
export function signIntentCard(fields, opts = {}) {
	if (!isObject(fields)) {
		throw new MemorySecurityError('intent card fields must be an object', 'INVALID_INTENT_CARD');
	}
	for (const k of Object.keys(fields)) {
		if (!INTENT_PAYLOAD_FIELDS.includes(k)) {
			throw new MemorySecurityError(`unexpected intent card field: ${k}`, 'INVALID_INTENT_FIELDS');
		}
	}
	const payloadCheck = validateIntentPayloadFields(fields);
	if (!payloadCheck.ok) {
		throw new MemorySecurityError(`invalid intent card payload: ${payloadCheck.reason}`, payloadCheck.code);
	}
	const keyRes = deriveIntentKey(opts);
	if (!keyRes.ok) {
		throw new MemorySecurityError(`cannot derive owner intent key: ${keyRes.reason}`, keyRes.code);
	}
	const card = {
		intentId: fields.intentId,
		scope: fields.scope,
		ownerSig: fields.ownerSig,
		issuedAt: fields.issuedAt,
		expiresAt: fields.expiresAt,
		hmac: computeIntentMac(fields, keyRes.key),
	};
	const shape = validateIntentCardShape(card);
	if (!shape.ok) {
		throw new MemorySecurityError(`signed intent card violates contract: ${shape.reason}`, shape.code);
	}
	return card;
}

/**
 * Sign and atomically write an owner intent card file (<= 512 B pure ASCII, mode 0o600).
 */
export function writeIntentCardFile(cardPath, fields, opts = {}) {
	const abs = path.resolve(cardPath);
	const stopAt = opts.stopAt ? path.resolve(opts.stopAt) : null;
	if (hasSymlinkAncestor(abs, stopAt) || isLinkPath(abs)) {
		throw new MemorySecurityError(`intent card target traverses symlink or junction: ${abs}`, 'SYMLINK_REJECTED');
	}
	const existing = fs.lstatSync(abs, { throwIfNoEntry: false });
	if (existing && (!existing.isFile() || existing.isSymbolicLink() || existing.nlink !== 1)) {
		throw new MemorySecurityError(`unsafe existing intent card target: ${abs}`, 'UNSAFE_INTENT_TARGET');
	}
	const card = signIntentCard(fields, opts);
	const serialized = JSON.stringify(card);
	if (Buffer.byteLength(serialized, 'utf8') > INTENT_CARD_MAX_BYTES) {
		throw new MemorySecurityError(`intent card exceeds ${INTENT_CARD_MAX_BYTES} bytes`, 'FILE_OVERSIZE');
	}
	fs.mkdirSync(path.dirname(abs), { recursive: true });
	const tmp = `${abs}.${crypto.randomBytes(6).toString('hex')}.tmp`;
	fs.writeFileSync(tmp, serialized, { encoding: 'utf8', mode: 0o600 });
	renameWithRetry(tmp, abs);
	return card;
}

/**
 * Verify an in-memory owner intent HMAC card fail-closed.
 * ALLOW only on exact 6 fields, explicit non-wildcard scope, <= 512 B pure ASCII,
 * valid 64-hex owner-derived HMAC (checked before timingSafeEqual), and issuedAt <= now < expiresAt.
 */
export function verifyIntentCard(doc, opts = {}) {
	const logger = opts.logger || null;
	const shape = validateIntentCardShape(doc);
	if (!shape.ok) {
		return makeDecision({ ok: false, reason: shape.reason, code: shape.code, card: isObject(doc) ? doc : null, logger });
	}
	const keyRes = deriveIntentKey(opts);
	if (!keyRes.ok) {
		return makeDecision({ ok: false, reason: keyRes.reason, code: keyRes.code, card: doc, logger });
	}

	// Strict 64-hex check BEFORE crypto.timingSafeEqual.
	if (typeof doc.hmac !== 'string' || !HMAC64.test(doc.hmac)) {
		return makeDecision({ ok: false, reason: 'invalid_hmac', code: 'INVALID_HMAC', card: doc, logger });
	}
	const expectedHmac = computeIntentMac(doc, keyRes.key);
	if (!HMAC64.test(expectedHmac)) {
		return makeDecision({ ok: false, reason: 'invalid_hmac', code: 'INVALID_HMAC', card: doc, logger });
	}
	const sigOk = crypto.timingSafeEqual(Buffer.from(doc.hmac, 'hex'), Buffer.from(expectedHmac, 'hex'));
	if (!sigOk) {
		return makeDecision({ ok: false, reason: 'invalid_hmac', code: 'INVALID_HMAC', card: doc, logger });
	}

	const nowMs = opts.now !== undefined && opts.now !== null
		? (typeof opts.now === 'number' ? opts.now : Date.parse(opts.now))
		: Date.now();
	if (!Number.isFinite(nowMs)) {
		return makeDecision({ ok: false, reason: 'invalid_now', code: 'INVALID_NOW', card: doc, logger });
	}
	if (shape.issuedMs > nowMs) {
		return makeDecision({ ok: false, reason: 'intent_not_yet_valid', code: 'INTENT_NOT_YET_VALID', card: doc, logger });
	}
	if (nowMs >= shape.expiresMs) {
		return makeDecision({ ok: false, reason: 'intent_expired', code: 'INTENT_EXPIRED', card: doc, logger });
	}

	if (opts.requiredScope !== undefined && opts.requiredScope !== null) {
		const reqScopeCheck = validateScope(opts.requiredScope);
		if (!reqScopeCheck.ok) {
			return makeDecision({ ok: false, reason: reqScopeCheck.reason, code: reqScopeCheck.code, card: doc, logger });
		}
		if (doc.scope !== opts.requiredScope) {
			return makeDecision({ ok: false, reason: 'scope_mismatch', code: 'SCOPE_MISMATCH', card: doc, logger });
		}
	}

	return makeDecision({ ok: true, reason: null, code: null, card: doc, logger });
}

/**
 * Safely read and verify an owner intent card file fail-closed.
 * Enforces lstatSync (!isSymbolicLink && isFile && nlink === 1), ancestor symlink/junction rejection,
 * O_NOFOLLOW, <= 512 B pure ASCII JSON, owner-derived kit-guard/ HMAC, strict TTL, and no '*' scope.
 */
export function verifyIntentCardFile(cardPath, opts = {}) {
	const logger = opts.logger || null;
	if (typeof cardPath !== 'string' || cardPath.trim() === '') {
		return makeDecision({ ok: false, reason: 'missing_intent', code: 'MISSING_INTENT', logger });
	}
	const abs = path.resolve(cardPath);
	const stopAt = opts.stopAt ? path.resolve(opts.stopAt) : null;
	if (hasSymlinkAncestor(abs, stopAt) || isLinkPath(abs)) {
		return makeDecision({ ok: false, reason: 'symlink_rejected', code: 'SYMLINK_REJECTED', logger });
	}

	let st;
	try {
		st = fs.lstatSync(abs, { throwIfNoEntry: false });
	} catch {
		return makeDecision({ ok: false, reason: 'intent_read_fault', code: 'INTENT_READ_FAULT', logger });
	}
	if (!st) {
		return makeDecision({ ok: false, reason: 'missing_intent', code: 'MISSING_INTENT', logger });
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
	if (st.size > INTENT_CARD_MAX_BYTES) {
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
		if (fst.size > INTENT_CARD_MAX_BYTES) {
			return makeDecision({ ok: false, reason: 'file_oversize', code: 'FILE_OVERSIZE', logger });
		}
		const buf = Buffer.allocUnsafe(INTENT_CARD_MAX_BYTES + 1);
		let offset = 0;
		while (offset < buf.length) {
			const n = fs.readSync(fd, buf, offset, buf.length - offset, offset);
			if (n === 0) break;
			offset += n;
		}
		if (offset > INTENT_CARD_MAX_BYTES) {
			return makeDecision({ ok: false, reason: 'file_oversize', code: 'FILE_OVERSIZE', logger });
		}
		rawBuf = buf.subarray(0, offset);
	} catch (err) {
		if (err && (err.code === 'ELOOP' || err.code === 'EINVAL')) {
			return makeDecision({ ok: false, reason: 'symlink_rejected', code: 'SYMLINK_REJECTED', logger });
		}
		return makeDecision({ ok: false, reason: 'intent_read_fault', code: 'INTENT_READ_FAULT', logger });
	} finally {
		if (fd !== undefined) {
			try { fs.closeSync(fd); } catch { /* ignore close fault */ }
		}
	}

	if (!isPureAsciiBuffer(rawBuf)) {
		return makeDecision({ ok: false, reason: 'non_ascii', code: 'NON_ASCII_INTENT', logger });
	}

	let parsed;
	try {
		parsed = JSON.parse(rawBuf.toString('ascii'));
	} catch {
		return makeDecision({ ok: false, reason: 'corrupt_json', code: 'CORRUPT_INTENT_JSON', logger });
	}
	return verifyIntentCard(parsed, opts);
}
