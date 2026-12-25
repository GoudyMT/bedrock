// U6 (SCANNERS-RECALL v2.5.0, Intake #172): Bedrock-native 10-run shadow graduation receipt staple.
// Pure Node, zero external deps, zero network/LLM calls. Fails closed on any ambiguity or tampering.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { hasSymlinkAncestor, readRedRunKey } from './contracts.mjs';

export const GRADUATION_MIN_RUNS = 10;
export const UNIQUE_SHA_MIN = 10;
export const RECEIPT_MAX_BYTES = 400;
// #194 S1b: a signed receipt is the 7 fields above plus the unique-SHA count and an hmac-sha256 under the red-run key kept outside
// the repo, still pure ASCII and at most 400 bytes.
export const SIGNED_RECEIPT_EXTRA = Object.freeze(['uniqueShas', 'alg', 'hmac']);
const SHA40_RE = /^[0-9a-f]{40}$/;
export const RECEIPT_FIELDS = Object.freeze([
	'gateId',
	'runs',
	'passedRuns',
	'consecutiveClean',
	'rollbackLatchPath',
	'rowSha256',
	'graduatedAt',
]);

const SHA64_RE = /^[0-9a-f]{64}$/;
const PRINTABLE_ASCII_RE = /^[\x20-\x7e]*$/;
const GATE_ID_RE = /^[A-Za-z0-9._:-]{1,64}$/;
const ISO_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z$/;
const RETRY_CODES = new Set(['EPERM', 'EACCES', 'EBUSY']);

const isPlainObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const isValidIso = (v) => typeof v === 'string' && ISO_RE.test(v) && !Number.isNaN(Date.parse(v));

function isPureAsciiBuffer(buf) {
	for (let i = 0; i < buf.length; i += 1) {
		if (buf[i] > 0x7f) return false;
	}
	return true;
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

/**
 * Returns true iff filePath is an existing regular file with nlink === 1, not a symlink,
 * and with no symlink or junction ancestor.
 */
export function isSafeReceiptFile(filePath) {
	if (typeof filePath !== 'string' || filePath === '') return false;
	try {
		if (hasSymlinkAncestor(filePath)) return false;
		if (isLinkPath(filePath)) return false;
		const st = fs.lstatSync(filePath, { throwIfNoEntry: false });
		return Boolean(st && !st.isSymbolicLink() && st.isFile() && st.nlink === 1);
	} catch {
		return false;
	}
}

/**
 * Canonical SHA-256 hex digest over the receipt's content fields (excluding rowSha256).
 */
export function computeRowSha256(receipt) {
	const canonical = JSON.stringify({
		consecutiveClean: receipt.consecutiveClean,
		gateId: receipt.gateId,
		graduatedAt: receipt.graduatedAt,
		passedRuns: receipt.passedRuns,
		rollbackLatchPath: receipt.rollbackLatchPath,
		runs: receipt.runs,
	});
	return crypto.createHash('sha256').update(canonical, 'utf8').digest('hex');
}

/**
 * Builds a canonical shadow graduation receipt object with computed rowSha256.
 * Call verifyGraduationReceipt() to enforce the ALLOW/DENY gate.
 */
export function buildGraduationReceipt(input = {}) {
	const receipt = {
		gateId: input.gateId,
		runs: input.runs,
		passedRuns: input.passedRuns,
		consecutiveClean: input.consecutiveClean,
		rollbackLatchPath: input.rollbackLatchPath === undefined ? null : input.rollbackLatchPath,
		rowSha256: '',
		graduatedAt: input.graduatedAt === undefined ? new Date().toISOString() : input.graduatedAt,
	};
	receipt.rowSha256 = computeRowSha256(receipt);
	return receipt;
}

/**
 * Validates an in-memory shadow graduation receipt object. Fail-closed: returns DENY on any violation.
 */
export function verifyGraduationReceipt(receipt, opts = {}) {
	const errors = [];
	const minRuns = Number.isInteger(opts.minRuns) && opts.minRuns >= GRADUATION_MIN_RUNS
		? opts.minRuns
		: GRADUATION_MIN_RUNS;

	if (!isPlainObject(receipt)) {
		return { ok: false, verdict: 'DENY', errors: ['receipt is not an object'] };
	}

	const keys = Object.keys(receipt);
	for (const k of keys) {
		if (!RECEIPT_FIELDS.includes(k)) errors.push(`unexpected field ${k}`);
	}
	for (const k of RECEIPT_FIELDS) {
		if (!Object.hasOwn(receipt, k)) errors.push(`missing required field ${k}`);
	}

	if (typeof receipt.gateId !== 'string' || !GATE_ID_RE.test(receipt.gateId)) {
		errors.push('gateId must be 1-64 printable ASCII identifier characters');
	} else if (opts.expectedGateId !== undefined && receipt.gateId !== opts.expectedGateId) {
		errors.push(`gateId ${receipt.gateId} does not match expected ${opts.expectedGateId}`);
	}

	if (!Number.isSafeInteger(receipt.runs) || receipt.runs < minRuns) {
		errors.push(`runs must be an integer >= ${minRuns}`);
	}
	if (!Number.isSafeInteger(receipt.passedRuns) || receipt.passedRuns < 0) {
		errors.push('passedRuns must be a non-negative integer');
	} else if (Number.isSafeInteger(receipt.runs) && receipt.passedRuns > receipt.runs) {
		errors.push('passedRuns cannot exceed runs');
	}
	if (!Number.isSafeInteger(receipt.consecutiveClean) || receipt.consecutiveClean < minRuns) {
		errors.push(`consecutiveClean must be an integer >= ${minRuns}`);
	} else if (Number.isSafeInteger(receipt.passedRuns) && receipt.consecutiveClean > receipt.passedRuns) {
		errors.push('consecutiveClean cannot exceed passedRuns');
	}

	if (receipt.rollbackLatchPath !== null) {
		errors.push('rollbackLatchPath must be null');
	}
	if (!isValidIso(receipt.graduatedAt)) {
		errors.push('graduatedAt must be a valid ISO-8601 UTC timestamp');
	}

	if (typeof receipt.rowSha256 !== 'string' || !SHA64_RE.test(receipt.rowSha256)) {
		errors.push('rowSha256 must be 64 lowercase hex characters');
	} else {
		const expected = computeRowSha256(receipt);
		const actualBuf = Buffer.from(receipt.rowSha256, 'hex');
		const expectedBuf = Buffer.from(expected, 'hex');
		if (actualBuf.length !== expectedBuf.length || !crypto.timingSafeEqual(actualBuf, expectedBuf)) {
			errors.push('rowSha256 does not match canonical receipt content');
		}
	}

	let serialized = '';
	try {
		serialized = JSON.stringify(receipt);
	} catch {
		errors.push('receipt is not JSON-serializable');
	}
	if (serialized) {
		const buf = Buffer.from(serialized, 'utf8');
		if (!isPureAsciiBuffer(buf) || !PRINTABLE_ASCII_RE.test(serialized)) {
			errors.push('receipt must be pure printable ASCII JSON');
		}
		if (buf.length > RECEIPT_MAX_BYTES) {
			errors.push(`receipt exceeds ${RECEIPT_MAX_BYTES} bytes (${buf.length})`);
		}
	}

	return errors.length === 0
		? { ok: true, verdict: 'ALLOW', receipt, errors: [] }
		: { ok: false, verdict: 'DENY', errors };
}

/**
 * Reads and verifies a shadow graduation receipt file. Enforces:
 * - No symlink/junction on target or ancestor
 * - Regular file with nlink === 1
 * - Raw size <= 400 bytes, pure ASCII bytes (<= 0x7f)
 * - Valid JSON and verifyGraduationReceipt() === ALLOW
 */
export function verifyGraduationReceiptFile(filePath, opts = {}) {
	if (typeof filePath !== 'string' || filePath === '') {
		return { ok: false, verdict: 'DENY', errors: ['receipt path is required'] };
	}
	try {
		if (hasSymlinkAncestor(filePath)) {
			return { ok: false, verdict: 'DENY', errors: ['receipt path or ancestor is a symlink/junction'] };
		}
		const st = fs.lstatSync(filePath, { throwIfNoEntry: false });
		if (!st) {
			return { ok: false, verdict: 'DENY', errors: ['receipt file does not exist'] };
		}
		if (st.isSymbolicLink()) {
			return { ok: false, verdict: 'DENY', errors: ['receipt file is a symlink'] };
		}
		if (!st.isFile()) {
			return { ok: false, verdict: 'DENY', errors: ['receipt path is not a regular file'] };
		}
		if (st.nlink !== 1) {
			return { ok: false, verdict: 'DENY', errors: [`receipt file hardlink count nlink=${st.nlink} (must be 1)`] };
		}
		if (st.size > RECEIPT_MAX_BYTES) {
			return { ok: false, verdict: 'DENY', errors: [`receipt file exceeds ${RECEIPT_MAX_BYTES} bytes (${st.size})`] };
		}

		const buf = fs.readFileSync(filePath);
		if (buf.length > RECEIPT_MAX_BYTES) {
			return { ok: false, verdict: 'DENY', errors: [`receipt file exceeds ${RECEIPT_MAX_BYTES} bytes (${buf.length})`] };
		}
		if (!isPureAsciiBuffer(buf)) {
			return { ok: false, verdict: 'DENY', errors: ['receipt file contains non-ASCII byte (> 0x7f)'] };
		}

		const text = buf.toString('ascii');
		let parsed;
		try {
			parsed = JSON.parse(text);
		} catch {
			return { ok: false, verdict: 'DENY', errors: ['receipt file is not valid JSON'] };
		}

		const verdict = verifyGraduationReceipt(parsed, opts);
		if (!verdict.ok) return verdict;
		return { ...verdict, bytes: buf.length };
	} catch (e) {
		return { ok: false, verdict: 'DENY', errors: [`receipt read failed: ${e.message}`] };
	}
}

/**
 * Validates and atomically writes a shadow graduation receipt file (pure ASCII, <= 400 B, mode 0600).
 */
export function writeGraduationReceipt(filePath, receiptInput, opts = {}) {
	if (typeof filePath !== 'string' || filePath === '') {
		return { ok: false, verdict: 'DENY', errors: ['receipt path is required'] };
	}
	if (hasSymlinkAncestor(filePath)) {
		return { ok: false, verdict: 'DENY', errors: ['receipt path or ancestor is a symlink/junction'] };
	}
	const existing = fs.lstatSync(filePath, { throwIfNoEntry: false });
	if (existing && (existing.isSymbolicLink() || !existing.isFile() || existing.nlink !== 1)) {
		return { ok: false, verdict: 'DENY', errors: ['existing receipt target is not a safe single-link regular file'] };
	}

	const receipt = receiptInput && receiptInput.rowSha256 ? receiptInput : buildGraduationReceipt(receiptInput);
	const verdict = verifyGraduationReceipt(receipt, opts);
	if (!verdict.ok) return verdict;

	const json = JSON.stringify(receipt);
	const buf = Buffer.from(json, 'utf8');
	if (!isPureAsciiBuffer(buf) || buf.length > RECEIPT_MAX_BYTES) {
		return { ok: false, verdict: 'DENY', errors: ['serialized receipt violates ASCII or 400-byte limit'] };
	}

	const dir = path.dirname(filePath);
	fs.mkdirSync(dir, { recursive: true });
	const tmp = `${filePath}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
	const fd = fs.openSync(tmp, 'wx', 0o600);
	try {
		fs.writeSync(fd, buf);
	} finally {
		fs.closeSync(fd);
	}
	for (let i = 0; ; i += 1) {
		try {
			fs.renameSync(tmp, filePath);
			break;
		} catch (e) {
			if (!RETRY_CODES.has(e.code) || i >= 10) {
				fs.rmSync(tmp, { force: true });
				throw e;
			}
			Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 15 * (i + 1));
		}
	}
	return { ok: true, verdict: 'ALLOW', path: filePath, receipt, bytes: buf.length, errors: [] };
}

const signedMac = (doc, key) => crypto.createHmac('sha256', key).update(JSON.stringify(['kit-graduation/1', doc.gateId, doc.runs, doc.passedRuns, doc.consecutiveClean, doc.rollbackLatchPath, doc.rowSha256, doc.graduatedAt, doc.uniqueShas]), 'utf8').digest('hex');

/**
 * Signs a graduation receipt with the red-run key (#194 S1b): the receipt plus the count of unique commits its clean runs ran on,
 * stamped alg hmac-sha256 and an hmac over every field. The receipt must already pass verifyGraduationReceipt, and
 * rollbackLatchPath stays null.
 *
 * Args:
 *     receipt: a buildGraduationReceipt result
 *     key: the red-run key (a Buffer)
 *     uniqueShas: how many different 40-hex commits the clean runs span (evaluateShadowWindow gives it)
 *
 * Returns:
 *     the signed receipt object
 */
export function signGraduationReceipt(receipt, key, uniqueShas) {
	if (!key || !(Buffer.isBuffer(key) || typeof key === 'string')) throw new TypeError('a signing key is required');
	const base = verifyGraduationReceipt(receipt);
	if (!base.ok) throw new Error(`receipt is not valid: ${base.errors.join('; ')}`);
	if (!Number.isSafeInteger(uniqueShas) || uniqueShas < UNIQUE_SHA_MIN) throw new Error(`a graduation needs at least ${UNIQUE_SHA_MIN} unique commits`);
	const stamped = { ...receipt, uniqueShas, alg: 'hmac-sha256' };
	const signed = { ...stamped, hmac: signedMac(stamped, key) };
	if (Buffer.byteLength(JSON.stringify(signed), 'utf8') > RECEIPT_MAX_BYTES) throw new Error(`the signed receipt exceeds ${RECEIPT_MAX_BYTES} bytes`);
	return signed;
}

/**
 * Verifies a signed graduation receipt fail-closed: the 7 base fields pass verifyGraduationReceipt, uniqueShas is at least 10,
 * alg is hmac-sha256, the hmac is 64 hex (checked before crypto.timingSafeEqual) and matches under the red-run key, and the
 * whole receipt is pure ASCII of at most 400 bytes. A key that cannot be read (null) is a DENY, never a pass.
 *
 * Args:
 *     doc: the receipt object
 *     opts: { key } or { dirs } (the project folders readRedRunKey names the record from), plus the minRuns / expectedGateId
 *         options verifyGraduationReceipt takes
 *
 * Returns:
 *     { ok, verdict, errors } as verifyGraduationReceipt answers
 */
export function verifySignedGraduationReceipt(doc, opts = {}) {
	const deny = (...errors) => ({ ok: false, verdict: 'DENY', errors });
	if (!isPlainObject(doc)) return deny('receipt is not an object');
	const allowed = [...RECEIPT_FIELDS, ...SIGNED_RECEIPT_EXTRA];
	const errors = [];
	for (const k of Object.keys(doc)) if (!allowed.includes(k)) errors.push(`unexpected field ${k}`);
	for (const k of SIGNED_RECEIPT_EXTRA) if (!Object.hasOwn(doc, k)) errors.push(`missing required field ${k}`);
	if (errors.length) return deny(...errors);
	const base = {};
	for (const k of RECEIPT_FIELDS) base[k] = doc[k];
	const inner = verifyGraduationReceipt(base, opts);
	if (!inner.ok) return inner;
	if (!Number.isSafeInteger(doc.uniqueShas) || doc.uniqueShas < UNIQUE_SHA_MIN) return deny(`uniqueShas must be an integer >= ${UNIQUE_SHA_MIN}`);
	if (doc.alg !== 'hmac-sha256') return deny('alg must be hmac-sha256');
	if (typeof doc.hmac !== 'string' || !SHA64_RE.test(doc.hmac)) return deny('hmac must be 64 lowercase hex characters');
	const key = opts.key || (Array.isArray(opts.dirs) ? readRedRunKey(opts.dirs, opts.claudeHome ? { claudeHome: opts.claudeHome } : {}) : null);
	if (!key) return deny('the red-run key cannot be read');
	const expected = Buffer.from(signedMac(doc, key), 'hex');
	const given = Buffer.from(doc.hmac, 'hex');
	if (given.length !== expected.length || !crypto.timingSafeEqual(given, expected)) return deny('hmac does not verify');
	const serialized = JSON.stringify(doc);
	if (!PRINTABLE_ASCII_RE.test(serialized)) return deny('receipt must be pure printable ASCII JSON');
	if (Buffer.byteLength(serialized, 'utf8') > RECEIPT_MAX_BYTES) return deny(`receipt exceeds ${RECEIPT_MAX_BYTES} bytes`);
	return { ok: true, verdict: 'ALLOW', receipt: doc, errors: [] };
}

/**
 * Reads and verifies a signed receipt file: one plain file (no link, nlink 1, no link ancestor), at most 400 bytes, pure ASCII.
 */
export function verifySignedGraduationReceiptFile(filePath, opts = {}) {
	if (!isSafeReceiptFile(filePath)) return { ok: false, verdict: 'DENY', errors: ['receipt is not a single plain file'] };
	try {
		if (fs.lstatSync(filePath).size > RECEIPT_MAX_BYTES) return { ok: false, verdict: 'DENY', errors: [`receipt file exceeds ${RECEIPT_MAX_BYTES} bytes`] };
		const buf = fs.readFileSync(filePath);
		if (!isPureAsciiBuffer(buf)) return { ok: false, verdict: 'DENY', errors: ['receipt file contains non-ASCII byte (> 0x7f)'] };
		let parsed;
		try { parsed = JSON.parse(buf.toString('ascii')); } catch { return { ok: false, verdict: 'DENY', errors: ['receipt file is not valid JSON'] }; }
		return verifySignedGraduationReceipt(parsed, opts);
	} catch (e) {
		return { ok: false, verdict: 'DENY', errors: [`receipt read failed: ${e.message}`] };
	}
}

/**
 * Evaluates a sequence of shadow run rows to compute eligibility for 10-run graduation.
 *
 * With opts.requireUniqueShas, the clean runs must also span at least 10 different commits (a row's `sha`, 40 hex): ten runs on
 * one commit prove one commit, and the result carries uniqueShas.
 */
export function evaluateShadowWindow(rows, opts = {}) {
	const gateId = typeof opts.gateId === 'string' && opts.gateId !== '' ? opts.gateId : 'shadow-default';
	const minRuns = Number.isInteger(opts.minRuns) && opts.minRuns >= GRADUATION_MIN_RUNS
		? opts.minRuns
		: GRADUATION_MIN_RUNS;
	if (!Array.isArray(rows)) {
		return {
			gateId,
			runs: 0,
			passedRuns: 0,
			consecutiveClean: 0,
			rollbackLatchPath: null,
			eligible: false,
			reasons: ['shadow rows must be an array'],
		};
	}

	let runs = 0;
	let passedRuns = 0;
	let consecutiveClean = 0;
	let rollbackLatchPath = null;
	const cleanShas = new Set();

	for (const row of rows) {
		if (!isPlainObject(row)) {
			runs += 1;
			consecutiveClean = 0;
			cleanShas.clear();
			continue;
		}
		runs += 1;
		if (row.rollbackLatchPath !== undefined && row.rollbackLatchPath !== null) {
			rollbackLatchPath = String(row.rollbackLatchPath);
		}
		const passed = row.ok === true || row.passed === true || row.status === 'pass';
		const clean = passed && row.clean !== false && (row.rollbackLatchPath === undefined || row.rollbackLatchPath === null);
		if (passed) passedRuns += 1;
		if (clean) {
			consecutiveClean += 1;
			if (typeof row.sha === 'string' && SHA40_RE.test(row.sha)) cleanShas.add(row.sha);
		} else {
			consecutiveClean = 0;
			cleanShas.clear();
		}
	}

	const reasons = [];
	if (runs < minRuns) reasons.push(`runs ${runs} < ${minRuns}`);
	if (consecutiveClean < minRuns) reasons.push(`consecutiveClean ${consecutiveClean} < ${minRuns}`);
	if (passedRuns > runs) reasons.push('passedRuns > runs');
	if (rollbackLatchPath !== null) reasons.push('rollbackLatchPath is non-null');
	if (opts.requireUniqueShas === true && cleanShas.size < UNIQUE_SHA_MIN) reasons.push(`uniqueShas ${cleanShas.size} < ${UNIQUE_SHA_MIN}`);

	return {
		gateId,
		runs,
		passedRuns,
		consecutiveClean,
		rollbackLatchPath,
		...(opts.requireUniqueShas === true ? { uniqueShas: cleanShas.size } : {}),
		eligible: reasons.length === 0,
		reasons,
	};
}
