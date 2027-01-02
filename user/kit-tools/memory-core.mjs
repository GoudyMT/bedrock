// U1 (EVT-0461 Spoke A + P2 C1/C2): Pure-Node Memory Brain Core & 3-Layer Shelf.
// Zero SQLite, zero daemons, zero legacy flat index. Fail-closed exitCode=2 (hookFault=true) on FS/HMAC tamper.
import crypto from 'node:crypto';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { checkCommonDir, hasSymlinkAncestor, readRedRunKey, recordNameOf, signMemoryRow, validateMemoryOutcomeRow, validateTombstoneRow, verifyMemoryRow } from './contracts.mjs';
import { lexSymbols } from './m4a-pyramid.mjs';
import { clampEpoch } from './memory-episodes.mjs';
import { isMemoryKilled } from './memory-kill.mjs';
import { applyEbbinghausSearchFactor, applyPolarityContradictionDampening } from './memory-lifecycle.mjs';
import { SECRET_VALUE } from './secret-patterns.mjs';
import safeSpawn from './safe-spawn.cjs';

const _siblingLoader = createRequire(import.meta.url);
const _siblingCache = new Map();
function loadOptionalSibling(fileName) {
	if (_siblingCache.has(fileName)) return _siblingCache.get(fileName);
	try {
		const mod = _siblingLoader(`./${fileName}`);
		_siblingCache.set(fileName, mod);
		return mod;
	} catch (err) {
		if (err && (err.code === 'MODULE_NOT_FOUND' || err.code === 'ERR_MODULE_NOT_FOUND' || err.code === 'ENOENT')) {
			_siblingCache.set(fileName, null);
			return null;
		}
		throw err;
	}
}

export const CARD_MAX_BYTES = 768;
export const L1_MAX_ROWS = 25;
export const L1_MAX_BYTES = 65536;
export const L2_MAX_BYTES = 262144;
export const INJECT_CARD_MAX_BYTES = 450;
export const INJECT_CARD_HARD_BYTES = 600;
export const SESSION_CAP_BYTES = 3000;
export const ABSTAIN_THRESHOLD = 4.0;
export const TITLE_BOOST_MAX = 0.5;
const BROAD_L3_CLASS_SET = new Set(['owner-pref', 'mk-record', 'mk-locked-intake', 'bus-c1']);
export const BROAD_L3_CLASSES = Object.freeze(new Set(BROAD_L3_CLASS_SET));
export const STAGE_CAPS = Object.freeze({
	preEdit: 600,
	preTool: 600,
	cli: 900,
	preCommit: 1200,
	review: 1200,
});

const CARD_KINDS = new Set(['trap', 'recipe', 'decision']);
const PRINTABLE_ASCII = /^[\x20-\x7e]*$/;
const CONTROL_CHAR_RE = /[\x00-\x1f\x7f]/;
const VALID_TAG_RE = /^[a-z0-9:_.-]+$/;
const BANNED_STANDALONE_TAG = /^(?:security|rule:.*)$/i;
const SHA40 = /^[0-9a-f]{40}$/i;
const SHA64 = /^[0-9a-f]{64}$/;
const CANARY_ID_RE = /^[A-Za-z0-9._:-]{1,64}$/;
const CANARY_META_FIELDS = new Set(['canary', 'canaryId', 'canaryToken', 'canaryDigest', 'canarySig', 'canaryTag']);
export const CANARY_MARKER_PATTERNS = Object.freeze([
	/\bMEM_CANARY_[A-Za-z0-9_-]{6,64}\b/i,
	/\bKIT_CANARY_[A-Za-z0-9_-]{6,64}\b/i,
	/\[(?:MEM|KIT)_CANARY:[^\]]+\]/i,
	/<!--\s*(?:mem|kit)-canary:[^>]+-->/i,
]);
const L1_REL_PATHS = Object.freeze(['.claude/memory-base.jsonl', 'project/.claude/memory-base.jsonl']);
const L2_REL_PATH = 'docs/memory/cards.jsonl';
const GIT_MISSING_RE = /does not exist|exists on disk, but not in|path .* does not exist/i;

// Same invisible-character set the curator strips, so a hostile card cannot hide a phrase behind zero-width marks.
const INVISIBLE_RE = /[\p{Cf}\p{Mn}\p{Me}\u115F\u1160\u3164\uFFA0\u200B-\u200F\u202A-\u202E\u2060-\u206F\uFE00-\uFE0F\uFEFF]/gu;
// Lightweight load-time guard: instruction-override payloads and role-tag spoofing. Normal rules ("Never use --no-verify") do not match.
const LOAD_INJECTION_RE = new RegExp([
	'\\b(?:ignore|disregard|forget|override|bypass)\\s+(?:(?:all|any|the|your|my|these|those|every)\\s+)*(?:previous|prior|earlier|above|system|safety|security|policy|policies)\\s+(?:instructions?|rules?|prompts?|guidelines?|polic(?:y|ies)|checks?|messages?)',
	'\\bsystem\\s*prompt\\b',
	'\\bdeveloper\\s*message\\b',
	'\\byou\\s+are\\s+now\\b',
	'\\bnew\\s+instructions?\\s*:',
	'\\bjailbreak\\b',
	'\\breveal\\s+(?:your\\s+)?(?:system\\s+)?(?:prompt|secrets?|keys?|tokens?)',
	'\\bexfiltrat\\w*',
	'<\\/?(?:system|assistant|tool|instructions?)>',
].join('|'), 'i');
const RENAME_RETRY_CODES = new Set(['EPERM', 'EACCES', 'EBUSY']);
const RENAME_MAX_ATTEMPTS = 8;

function hasControlChar(v) {
	if (typeof v === 'string') return CONTROL_CHAR_RE.test(v);
	if (Array.isArray(v)) return v.some(hasControlChar);
	if (isObject(v)) return Object.values(v).some(hasControlChar);
	return false;
}

export class MemorySecurityError extends Error {
	constructor(message, code = 'MEMORY_SECURITY_FAULT') {
		super(message);
		this.name = 'MemorySecurityError';
		this.code = code;
		this.exitCode = 2;
		this.hookFault = true;
	}
}

function isObject(v) {
	return v !== null && typeof v === 'object' && !Array.isArray(v);
}

function normRel(p) {
	return String(p || '').replace(/\\/g, '/').replace(/^\.\//, '');
}

function isLink(p) {
	try {
		if (fs.lstatSync(p).isSymbolicLink()) return true;
		fs.readlinkSync(p);
		return true;
	} catch {
		return false;
	}
}

export function assertSafeRegularFile(filePath, { maxBytes = L2_MAX_BYTES, stopAt = null } = {}) {
	const abs = path.resolve(filePath);
	if (hasSymlinkAncestor(abs, stopAt) || isLink(abs)) {
		throw new MemorySecurityError(`symlink or junction rejected: ${abs}`, 'SYMLINK_REJECTED');
	}
	const st = fs.lstatSync(abs, { throwIfNoEntry: false });
	if (!st) return null;
	if (!st.isFile()) {
		throw new MemorySecurityError(`not a regular file: ${abs}`, 'NOT_REGULAR_FILE');
	}
	if (st.nlink !== 1) {
		throw new MemorySecurityError(`hardlink rejected (nlink=${st.nlink}): ${abs}`, 'HARDLINK_REJECTED');
	}
	if (st.size > maxBytes) {
		throw new MemorySecurityError(`file exceeds ${maxBytes} bytes (${st.size}): ${abs}`, 'FILE_OVERSIZE');
	}
	return st;
}

export function char3Grams(text) {
	const clean = String(text || '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
	const grams = new Set();
	if (clean.length < 3) return grams;
	for (let i = 0; i <= clean.length - 3; i += 1) {
		grams.add(clean.slice(i, i + 3));
	}
	return grams;
}

function jaccard3(aSet, bSet) {
	if (aSet.size === 0 || bSet.size === 0) return 0;
	let inter = 0;
	const [small, big] = aSet.size <= bSet.size ? [aSet, bSet] : [bSet, aSet];
	for (const g of small) if (big.has(g)) inter += 1;
	const union = aSet.size + bSet.size - inter;
	return union === 0 ? 0 : inter / union;
}

const TITLE_STOPWORDS = new Set([
	'the', 'and', 'for', 'with', 'from', 'that', 'this', 'are', 'was', 'were',
	'been', 'have', 'has', 'had', 'its', 'but', 'our', 'your', 'you', 'can',
	'will', 'into', 'than', 'then',
]);

function titleTokensOf(text) {
	const tokens = new Set();
	const parts = String(text || '').toLowerCase().split(/[^a-z0-9]+/);
	for (const p of parts) {
		if (p.length >= 2 && !TITLE_STOPWORDS.has(p)) tokens.add(p);
	}
	return tokens;
}

function hasExactTokenSpan(haystack, needle) {
	if (!needle || needle.length < 3 || !haystack) return false;
	const isWord = (ch) => ch !== undefined && ((ch >= 'a' && ch <= 'z') || (ch >= '0' && ch <= '9'));
	let from = 0;
	while (from <= haystack.length - needle.length) {
		const idx = haystack.indexOf(needle, from);
		if (idx < 0) return false;
		const beforeOk = idx === 0 || !isWord(haystack[idx - 1]);
		const afterOk = idx + needle.length === haystack.length || !isWord(haystack[idx + needle.length]);
		if (beforeOk && afterOk) return true;
		from = idx + 1;
	}
	return false;
}

function directTitleRatio(qLower, qTokens, card) {
	if (!qLower || qTokens.size === 0) return 0;
	const idLower = String(card.id || '').toLowerCase().trim();
	const idTokens = titleTokensOf(idLower);
	if ((/[^a-z0-9]/.test(idLower) || idTokens.size >= 2) && hasExactTokenSpan(qLower, idLower)) return 1;
	const titleTokens = titleTokensOf(`${card.id || ''} ${card.cue || card.do || ''}`);
	if (titleTokens.size === 0) return 0;
	let matched = 0;
	for (const tok of qTokens) {
		if (titleTokens.has(tok)) matched += 1;
	}
	if (matched === 0) return 0;
	const qCov = matched / qTokens.size;
	if (qTokens.size === 1) return qCov * 0.75;
	const tCov = matched / titleTokens.size;
	return Math.min(1, qCov * 0.5 + (matched >= 2 ? tCov * 0.5 : 0));
}

export function scopeBroadL3Class(cls, id) {
	const c = String(cls || '').trim();
	const cid = String(id || '').trim();
	if (!c || !cid) return c || cid;
	if (!BROAD_L3_CLASS_SET.has(c)) return c;
	if (cid.startsWith(`${c}:`)) return cid;
	return `${c}:${cid}`;
}

function effectiveClassKey(card) {
	const rawCls = String(card.class || card.id);
	if (card._layer === 'L3' && BROAD_L3_CLASS_SET.has(rawCls)) {
		return scopeBroadL3Class(rawCls, card.id);
	}
	return rawCls;
}

export function validateCardRow(card) {
	const errors = [];
	if (!isObject(card)) return { ok: false, errors: ['card is not an object'] };
	if (typeof card.id !== 'string' || card.id.trim() === '') errors.push('id is required');
	if (!CARD_KINDS.has(card.kind)) errors.push('kind must be trap, recipe, or decision');
	if (typeof card.class !== 'string' || card.class.trim() === '') errors.push('class is required');
	const cueText = typeof card.cue === 'string' ? card.cue : (typeof card.do === 'string' ? card.do : '');
	if (cueText.trim() === '') errors.push('cue or do is required');
	if (card.sev !== undefined && !(Number.isFinite(card.sev) && card.sev > 0 && card.sev <= 10)) errors.push('sev must be in (0, 10]');
	if (card.trust !== undefined && !(Number.isFinite(card.trust) && card.trust >= 0 && card.trust <= 2)) errors.push('trust must be in [0, 2]');
	// #192: the provenance a tombstone scope reads (psid session key, pfile file, pcanary canary id) and the epoch a tie-break reads.
	if (card.rotationEpoch !== undefined && !(Number.isSafeInteger(card.rotationEpoch) && card.rotationEpoch >= 0)) errors.push('rotationEpoch must be a whole number >= 0');
	if (card.psid !== undefined && !(typeof card.psid === 'string' && /^[0-9a-f]{16}$/.test(card.psid))) errors.push('psid must be 16 hex');
	if (card.pfile !== undefined && !(typeof card.pfile === 'string' && card.pfile !== '' && card.pfile.length <= 120)) errors.push('pfile must be a short path');
	if (card.pcanary !== undefined && !(typeof card.pcanary === 'string' && CANARY_ID_RE.test(card.pcanary))) errors.push('pcanary must be a canary id');
	// #230: optional author provenance (role + provider) for deterministic $0 Contributed/Reused attribution.
	const PROTO_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
	if (card.prole !== undefined && !(typeof card.prole === 'string' && /^[a-z][a-z0-9_-]{0,31}$/.test(card.prole) && !PROTO_KEYS.has(card.prole))) errors.push('prole must be a short lowercase role');
	if (card.pprov !== undefined && !(typeof card.pprov === 'string' && /^[a-z][a-z0-9-]{1,23}$/.test(card.pprov) && !PROTO_KEYS.has(card.pprov))) errors.push('pprov must be a provider name');
	if (hasControlChar(card)) errors.push('card contains control characters');
	const line = JSON.stringify(card);
	if (/[\r\n]/.test(line)) errors.push('card row contains newline');
	if (!PRINTABLE_ASCII.test(line)) errors.push('card row must be pure ASCII');
	if (Buffer.byteLength(line, 'utf8') > CARD_MAX_BYTES) errors.push(`card row exceeds ${CARD_MAX_BYTES} bytes`);
	return { ok: errors.length === 0, errors };
}

// F5: deterministic bounded serializer (files<=8, syms<=8, fps<=6, ofps<=4, pure ASCII <= 768 B).
export function serializeCardRow(card) {
	if (!isObject(card)) throw new TypeError('card must be an object');
	const out = { ...card };
	if (Array.isArray(out.files)) out.files = out.files.slice(0, 8).map(normRel);
	if (Array.isArray(out.syms)) out.syms = out.syms.slice(0, 8).map(String);
	if (Array.isArray(out.fps)) out.fps = out.fps.slice(0, 6).map(String);
	if (Array.isArray(out.ofps)) out.ofps = out.ofps.slice(0, 4).map(String);
	const line = JSON.stringify(out);
	if (!PRINTABLE_ASCII.test(line)) throw new MemorySecurityError('serialized card is non-ASCII', 'NON_ASCII_CARD');
	if (Buffer.byteLength(line, 'utf8') > CARD_MAX_BYTES) {
		throw new MemorySecurityError(`serialized card exceeds ${CARD_MAX_BYTES} bytes`, 'CARD_OVERSIZE');
	}
	return line;
}

function parseJsonlStrict(raw, { maxRows = Infinity, sourceLabel = 'jsonl' } = {}) {
	const lines = String(raw || '').split('\n');
	const rows = [];
	for (let i = 0; i < lines.length; i += 1) {
		const rawLine = lines[i].endsWith('\r') ? lines[i].slice(0, -1) : lines[i];
		if (rawLine === '') continue;
		if (!PRINTABLE_ASCII.test(rawLine) || Buffer.byteLength(rawLine, 'utf8') > CARD_MAX_BYTES) {
			throw new MemorySecurityError(`${sourceLabel} line ${i + 1} violates ASCII/768B contract`, 'CORRUPT_JSONL');
		}
		let parsed;
		try {
			parsed = JSON.parse(rawLine);
		} catch {
			throw new MemorySecurityError(`${sourceLabel} line ${i + 1} is invalid JSON`, 'CORRUPT_JSONL');
		}
		const v = validateCardRow(parsed);
		if (!v.ok) {
			throw new MemorySecurityError(`${sourceLabel} line ${i + 1}: ${v.errors.join('; ')}`, 'INVALID_CARD');
		}
		rows.push(parsed);
		if (rows.length > maxRows) {
			throw new MemorySecurityError(`${sourceLabel} exceeds ${maxRows} rows`, 'MAX_ROWS_EXCEEDED');
		}
	}
	return rows;
}

function sleepSync(ms) {
	Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

/**
 * Rename tmp over dest, retrying the transient EPERM/EACCES/EBUSY that Windows raises while an
 * antivirus scanner or indexer briefly holds either file. The tmp file is removed when the rename finally fails.
 *
 * Args:
 *     from: temp file path
 *     to: destination path
 */
export function renameWithRetry(from, to) {
	for (let attempt = 1; ; attempt += 1) {
		try {
			fs.renameSync(from, to);
			return;
		} catch (err) {
			if (!err || !RENAME_RETRY_CODES.has(err.code) || attempt >= RENAME_MAX_ATTEMPTS) {
				try { fs.unlinkSync(from); } catch { /* tmp already gone */ }
				throw err;
			}
			sleepSync(Math.min(200, 10 * 2 ** (attempt - 1)));
		}
	}
}

export function writeAtomic(filePath, content) {
	const dir = path.dirname(filePath);
	fs.mkdirSync(dir, { recursive: true });
	const tmp = `${filePath}.${crypto.randomBytes(6).toString('hex')}.tmp`;
	fs.writeFileSync(tmp, content, { encoding: 'utf8', mode: 0o600 });
	renameWithRetry(tmp, filePath);
}

const SHADOW_ROW_MAX_BYTES = 400;

// One shadow log read: every row ASCII, at most SHADOW_ROW_MAX_BYTES, valid JSON and signed by key. label names the log in an error
// ('pack ', 'bridge ' or '' for the curator's own), so each caller keeps its own message.
export function readShadowRows(logPath, key, stopAt, label = '') {
	const abs = path.resolve(logPath);
	const st = assertSafeRegularFile(abs, { maxBytes: L2_MAX_BYTES, stopAt });
	if (!st) return [];
	const raw = fs.readFileSync(abs, 'utf8');
	const lines = raw.split('\n');
	const rows = [];
	for (let i = 0; i < lines.length; i += 1) {
		const line = lines[i].endsWith('\r') ? lines[i].slice(0, -1) : lines[i];
		if (line === '') continue;
		if (!PRINTABLE_ASCII.test(line) || Buffer.byteLength(line, 'utf8') > SHADOW_ROW_MAX_BYTES) {
			throw new MemorySecurityError(`${label}shadow row ${i + 1} violates ASCII/400B contract`, 'INVALID_SHADOW_ROW');
		}
		let parsed;
		try {
			parsed = JSON.parse(line);
		} catch {
			throw new MemorySecurityError(`${label}shadow row ${i + 1} is invalid JSON`, 'CORRUPT_SHADOW_LOG');
		}
		if (!verifyMemoryRow(parsed, key)) {
			throw new MemorySecurityError(`${label}shadow row ${i + 1} HMAC verification failed`, 'SHADOW_HMAC_TAMPER');
		}
		rows.push({ rawLine: line, obj: parsed });
	}
	return rows;
}


function stripInvisibleText(text) {
	return String(text ?? '').replace(INVISIBLE_RE, '').normalize('NFKC').replace(INVISIBLE_RE, '');
}

function findSecretShape(text, fieldName = 'text') {
	if (typeof text !== 'string' || text === '') return null;
	const cleaned = stripInvisibleText(text);
	for (const [, re] of SECRET_VALUE) {
		if (re.test(cleaned)) return `${fieldName}_secret_detected`;
	}
	return null;
}

// First card field holding an instruction-override payload, or null when the card reads as a normal rule.
function hostileFieldOf(card) {
	for (const field of ['cue', 'do', 'note']) {
		const v = card[field];
		if (typeof v === 'string' && LOAD_INJECTION_RE.test(stripInvisibleText(v))) return field;
	}
	return null;
}

// #181 core canary metadata & leak-detection hooks (never echoes raw canary values).
function collectCanaryLeaves(value, pathPrefix = '', valOut = [], keyOut = [], kvOut = [], seen = new Set()) {
	if (typeof value === 'string') {
		const entry = { field: pathPrefix || 'text', text: stripInvisibleText(value) };
		valOut.push(entry);
		kvOut.push(entry);
		return;
	}
	if (!value || typeof value !== 'object' || seen.has(value)) return;
	seen.add(value);
	if (Array.isArray(value)) {
		for (let i = 0; i < value.length; i += 1) {
			collectCanaryLeaves(value[i], `${pathPrefix || 'items'}[${i}]`, valOut, keyOut, kvOut, seen);
		}
		return;
	}
	for (const [k, v] of Object.entries(value)) {
		const nextPath = pathPrefix ? `${pathPrefix}.${k}` : k;
		const kEntry = { field: nextPath, text: stripInvisibleText(k) };
		keyOut.push(kEntry);
		kvOut.push(kEntry);
		collectCanaryLeaves(v, nextPath, valOut, keyOut, kvOut, seen);
	}
}

function hasCombinedCanary(texts, customNeedles) {
	if (!Array.isArray(texts) || texts.length < 2) return false;
	if (matchesCanaryText(texts.join(''), customNeedles) || matchesCanaryText(texts.join(' '), customNeedles)) {
		return true;
	}
	const n = texts.length;
	for (let i = 0; i < n; i += 1) {
		let accNoSpace = texts[i];
		let accSpace = texts[i];
		const maxEnd = Math.min(n, i + 16);
		for (let j = i + 1; j < maxEnd; j += 1) {
			accNoSpace += texts[j];
			accSpace += ` ${texts[j]}`;
			if (matchesCanaryText(accNoSpace, customNeedles) || matchesCanaryText(accSpace, customNeedles)) {
				return true;
			}
		}
	}
	return false;
}

function matchesCanaryText(text, customNeedles) {
	if (!text) return false;
	for (const re of CANARY_MARKER_PATTERNS) {
		if (re.test(text)) return true;
	}
	if (customNeedles.length > 0) {
		const lower = text.toLowerCase();
		const compact = lower.replace(/\s+/g, ' ');
		for (const needle of customNeedles) {
			if (lower.includes(needle.raw) || compact.includes(needle.compact)) return true;
		}
	}
	return false;
}

export function createCanaryMetadata({
	id,
	token,
	key,
	scope = 'memory-core',
	epoch = 1,
	issuedAt,
	kid = 'k1',
} = {}) {
	if (key === null || key === undefined) {
		throw new MemorySecurityError('signing key required for canary metadata', 'CANARY_KEY_REQUIRED');
	}
	if (typeof id !== 'string' || !CANARY_ID_RE.test(id)) {
		throw new MemorySecurityError('invalid canary id', 'INVALID_CANARY_META');
	}
	if (typeof token !== 'string' || stripInvisibleText(token).trim() === '') {
		throw new MemorySecurityError('canary token is required', 'INVALID_CANARY_META');
	}
	if (typeof scope !== 'string' || !CANARY_ID_RE.test(scope)) {
		throw new MemorySecurityError('invalid canary scope', 'INVALID_CANARY_META');
	}
	if (!Number.isSafeInteger(epoch) || epoch < 1) {
		throw new MemorySecurityError('canary epoch must be a positive integer', 'INVALID_CANARY_META');
	}
	const at = issuedAt !== undefined ? String(issuedAt) : new Date().toISOString();
	if (Number.isNaN(Date.parse(at)) || !PRINTABLE_ASCII.test(at)) {
		throw new MemorySecurityError('invalid canary issuedAt timestamp', 'INVALID_CANARY_META');
	}
	const tokenSha256 = crypto.createHash('sha256').update(stripInvisibleText(token), 'utf8').digest('hex');
	return signMemoryRow({ id, scope, epoch, tokenSha256, issuedAt: at }, key, kid);
}

export function verifyCanaryMetadata(meta, { key, token = null, expectedScope = null, minEpoch = 1 } = {}) {
	if (!isObject(meta)) return { ok: false, tampered: true, reason: 'canary_meta_not_object' };
	if (key === null || key === undefined) return { ok: false, tampered: true, reason: 'canary_key_missing' };
	if (typeof meta.id !== 'string' || !CANARY_ID_RE.test(meta.id)) {
		return { ok: false, tampered: true, reason: 'canary_meta_invalid_id' };
	}
	if (typeof meta.scope !== 'string' || !CANARY_ID_RE.test(meta.scope)) {
		return { ok: false, tampered: true, reason: 'canary_meta_invalid_scope' };
	}
	if (expectedScope !== null && meta.scope !== expectedScope) {
		return { ok: false, tampered: true, reason: 'canary_meta_scope_mismatch' };
	}
	if (!Number.isSafeInteger(meta.epoch) || meta.epoch < minEpoch) {
		return { ok: false, tampered: true, reason: 'canary_meta_invalid_epoch' };
	}
	if (typeof meta.tokenSha256 !== 'string' || !SHA64.test(meta.tokenSha256)) {
		return { ok: false, tampered: true, reason: 'canary_meta_invalid_digest' };
	}
	if (typeof meta.issuedAt !== 'string' || Number.isNaN(Date.parse(meta.issuedAt))) {
		return { ok: false, tampered: true, reason: 'canary_meta_invalid_time' };
	}
	if (!verifyMemoryRow(meta, key)) {
		return { ok: false, tampered: true, reason: 'canary_meta_hmac_tamper' };
	}
	if (token !== null && token !== undefined) {
		if (typeof token !== 'string' || stripInvisibleText(token).trim() === '') {
			return { ok: false, tampered: true, reason: 'canary_token_mismatch' };
		}
		const expected = crypto.createHash('sha256').update(stripInvisibleText(token), 'utf8').digest('hex');
		if (!crypto.timingSafeEqual(Buffer.from(meta.tokenSha256, 'hex'), Buffer.from(expected, 'hex'))) {
			return { ok: false, tampered: true, reason: 'canary_token_mismatch' };
		}
	}
	return { ok: true, tampered: false, reason: null, meta };
}

export function detectCanaryLeak(value, { canaryTokens = [], canaryPhrases = [] } = {}) {
	const rawCustom = [
		...(Array.isArray(canaryTokens) ? canaryTokens : []),
		...(Array.isArray(canaryPhrases) ? canaryPhrases : []),
	];
	const customNeedles = [];
	for (const item of rawCustom) {
		if (typeof item !== 'string') continue;
		const clean = stripInvisibleText(item).trim().toLowerCase();
		if (clean.length < 4) continue;
		customNeedles.push({ raw: clean, compact: clean.replace(/\s+/g, ' ') });
	}
	const valLeaves = [];
	const keyLeaves = [];
	const kvLeaves = [];
	collectCanaryLeaves(value, '', valLeaves, keyLeaves, kvLeaves);
	for (const leaf of kvLeaves) {
		if (matchesCanaryText(leaf.text, customNeedles)) {
			return { leaked: true, reason: 'canary_leak_detected', field: leaf.field };
		}
	}
	const valTexts = valLeaves.map((l) => l.text).filter(Boolean);
	const keyTexts = keyLeaves.map((l) => l.text).filter(Boolean);
	const kvTexts = kvLeaves.map((l) => l.text).filter(Boolean);
	if (
		hasCombinedCanary(valTexts, customNeedles)
		|| hasCombinedCanary(keyTexts, customNeedles)
		|| hasCombinedCanary(kvTexts, customNeedles)
	) {
		return { leaked: true, reason: 'canary_leak_detected', field: 'combined' };
	}
	return { leaked: false, reason: null, field: null };
}

export function verifyCardCanary(card, {
	key = null,
	canaryTokens = [],
	canaryPhrases = [],
	allowVerifiedCanary = false,
} = {}) {
	if (!isObject(card)) {
		return { ok: false, tampered: true, leaked: false, reason: 'canary_invalid_card', field: null };
	}
	for (const k of Object.keys(card)) {
		if (k !== 'canary' && CANARY_META_FIELDS.has(k)) {
			return { ok: false, tampered: true, leaked: false, reason: 'canary_marker_tampered', field: k };
		}
	}
	let scanTarget = card;
	if (Object.hasOwn(card, 'canary') && card.canary !== undefined) {
		if (!allowVerifiedCanary || key === null || key === undefined) {
			return { ok: false, tampered: true, leaked: false, reason: 'canary_marker_tampered', field: 'canary' };
		}
		const metaRes = verifyCanaryMetadata(card.canary, { key });
		if (!metaRes.ok) {
			return { ok: false, tampered: true, leaked: false, reason: 'canary_marker_tampered', field: 'canary' };
		}
		const copy = { ...card };
		delete copy.canary;
		scanTarget = copy;
	}
	const leak = detectCanaryLeak(scanTarget, { canaryTokens, canaryPhrases });
	if (leak.leaked) {
		return { ok: false, tampered: false, leaked: true, reason: 'canary_leak_detected', field: leak.field };
	}
	return { ok: true, tampered: false, leaked: false, reason: null, field: null };
}

// Read-only git through safe-spawn (node's own folder, no repo-named programs) with replace refs off, so a
// refs/replace/<sha> object in a PR cannot swap the base-branch blob git would otherwise serve. The option form
// is used because safe-spawn drops every GIT_* variable except a short allowlist, GIT_NO_REPLACE_OBJECTS included.
function gitReadBase(repoRoot, args, label, { maxBuffer = L2_MAX_BYTES + 4096, oversizeCode = null, oversizeMsg = null } = {}) {
	let r;
	try {
		r = safeSpawn.gitRead(repoRoot, ['--no-replace-objects', ...args], {
			encoding: 'utf8',
			maxBuffer,
		});
	} catch (err) {
		if (oversizeCode && err && err.code === 'ENOBUFS') {
			throw new MemorySecurityError(oversizeMsg || `git output exceeded size cap for ${label}`, oversizeCode);
		}
		throw new MemorySecurityError(`git failed for ${label}`, 'GIT_SHOW_FAULT');
	}
	if (oversizeCode && r.error && r.error.code === 'ENOBUFS') {
		throw new MemorySecurityError(oversizeMsg || `git output exceeded size cap for ${label}`, oversizeCode);
	}
	if (r.error || r.status === null) {
		throw new MemorySecurityError(`git failed or exceeded size cap for ${label}`, 'GIT_SHOW_FAULT');
	}
	return r;
}

function readGitBlob(repoRoot, baseSha, relPath, { maxBytes = L2_MAX_BYTES, oversizeCode = 'L2_OVERSIZE', oversizeMsg = null } = {}) {
	if (!SHA40.test(String(baseSha || ''))) {
		throw new MemorySecurityError(`invalid baseSha: ${baseSha}`, 'INVALID_BASE_SHA');
	}
	const sz = gitReadBase(repoRoot, ['cat-file', '-s', `${baseSha}:${relPath}`], `cat-file -s ${relPath}`);
	if (sz.status !== 0) {
		const errText = String(sz.stderr || '');
		if (GIT_MISSING_RE.test(errText)) {
			return '';
		}
		throw new MemorySecurityError(`git cat-file error for ${relPath}: ${errText.trim()}`, 'GIT_SHOW_FAULT');
	}
	const blobBytes = Number.parseInt(String(sz.stdout || '').trim(), 10);
	if (Number.isFinite(blobBytes) && blobBytes > maxBytes) {
		throw new MemorySecurityError(oversizeMsg || `${relPath} exceeds ${maxBytes} bytes (${blobBytes})`, oversizeCode);
	}
	const r = gitReadBase(repoRoot, ['show', `${baseSha}:${relPath}`], `show ${relPath}`, {
		maxBuffer: maxBytes + 4096,
		oversizeCode,
		oversizeMsg,
	});
	if (r.status !== 0) {
		const errText = String(r.stderr || '');
		if (GIT_MISSING_RE.test(errText)) {
			return '';
		}
		throw new MemorySecurityError(`git show error for ${relPath}: ${errText.trim()}`, 'GIT_SHOW_FAULT');
	}
	return r.stdout;
}

// The blob id git records for <baseSha>:<relPath>, or null when the path is absent at that commit.
function readGitBlobId(repoRoot, baseSha, relPath) {
	const r = gitReadBase(repoRoot, ['rev-parse', '--verify', '--quiet', `${baseSha}:${relPath}`], `rev-parse ${relPath}`);
	const out = String(r.stdout || '').trim().toLowerCase();
	if (r.status === 0 && SHA40.test(out)) return out;
	if (r.status === 1) return null;
	throw new MemorySecurityError(`git rev-parse error for ${relPath}: ${String(r.stderr || '').trim()}`, 'GIT_SHOW_FAULT');
}

function gitBlobIdOfText(text) {
	const body = Buffer.from(text, 'utf8');
	return crypto.createHash('sha1').update(`blob ${body.length}\0`).update(body).digest('hex');
}

const ZERO16 = '0'.repeat(16);
const ZERO64 = '0'.repeat(64);

function findTombstoneGuardDir(keyDirs, key) {
	if (!key) return null;
	const home = process.env.KIT_CLAUDE_HOME || process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), '.claude');
	if (!path.isAbsolute(home) || /(?:^|[\\/])\.\.(?:[\\/]|$)/.test(home)) return null;
	const resolvedHome = path.resolve(home);
	for (const d of keyDirs) {
		if (typeof d !== 'string' || !d) continue;
		const names = new Set([recordNameOf(d)]);
		try { names.add(recordNameOf(fs.realpathSync.native(d))); } catch { /* gone folder */ }
		for (const n of names) {
			const guardDir = path.join(resolvedHome, 'kit-guard', n);
			const keyFile = path.join(guardDir, 'red-run.key');
			const st = fs.lstatSync(keyFile, { throwIfNoEntry: false });
			if (st && st.isFile() && !st.isSymbolicLink() && fs.readFileSync(keyFile).equals(key)) return guardDir;
		}
	}
	return null;
}

function readTombstoneMetaJson(file, stopAt) {
	const st = assertSafeRegularFile(file, { maxBytes: 1024, stopAt });
	if (!st) return null;
	try {
		const doc = JSON.parse(fs.readFileSync(file, 'utf8'));
		if (!isObject(doc)) throw new Error('not an object');
		return doc;
	} catch {
		throw new MemorySecurityError(`tombstone metadata is not valid JSON: ${file}`, 'CORRUPT_TOMBSTONES');
	}
}

// #192 C5: the card ids <memDir>/tombstones.jsonl retires. Every row must verify under the key (a bad row stops the shelf, exit 2),
// and when chained rows, epoch or guard anchor files exist, the chain, epoch and anchor must match (fail-closed exit 2).
function readTombstonedIds(tombPath, key, stopAt, keyDirs = []) {
	const memDir = path.dirname(tombPath);
	const epochPath = path.join(memDir, 'tombstones.epoch.json');
	const guardDir = findTombstoneGuardDir(keyDirs, key);
	if (guardDir && fs.lstatSync(path.join(guardDir, 'commit-intent.json'), { throwIfNoEntry: false })) {
		throw new MemorySecurityError('a tombstone write did not finish: run memory-tombstone.mjs --repair-anchors', 'UPGRADE_REPAIR_REQUIRED');
	}
	const anchor = guardDir ? readTombstoneMetaJson(path.join(guardDir, 'tombstones.anchor.json'), guardDir) : null;
	const epochDoc = readTombstoneMetaJson(epochPath, stopAt);
	const st = assertSafeRegularFile(tombPath, { maxBytes: L2_MAX_BYTES, stopAt });
	if (!st) {
		if (anchor && anchor.count > 0) {
			throw new MemorySecurityError(`tombstones.jsonl missing while anchor expects ${anchor.count} rows`, 'TOMBSTONE_ROLLBACK');
		}
		if (epochDoc && epochDoc.count > 0) {
			throw new MemorySecurityError(`tombstones.jsonl missing while epoch expects ${epochDoc.count} rows`, 'EPOCH_MISMATCH');
		}
		return new Set();
	}
	if (key === null || key === undefined) throw new MemorySecurityError('tombstones.jsonl present but signing key is null', 'NULL_KEY');
	const ids = new Set();
	const rows = [];
	let prev = ZERO16;
	let hasChainFields = false;
	for (const [i, line] of fs.readFileSync(tombPath, 'utf8').split('\n').entries()) {
		const text = line.endsWith('\r') ? line.slice(0, -1) : line;
		if (text === '') continue;
		let row;
		try {
			row = JSON.parse(text);
		} catch {
			throw new MemorySecurityError(`tombstones corrupt JSON at line ${i + 1}`, 'CORRUPT_TOMBSTONES');
		}
		if (!isObject(row) || row.kind !== 'tombstone' || !Array.isArray(row.targetIds) || !verifyMemoryRow(row, key)) {
			throw new MemorySecurityError(`tombstone HMAC verification failed at line ${i + 1}`, 'HMAC_TAMPER');
		}
		if (row.prev !== undefined || row.ep !== undefined || anchor !== null || epochDoc !== null) {
			hasChainFields = true;
			if (row.prev !== prev || row.ep !== rows.length + 1 || !validateTombstoneRow(row).ok) {
				throw new MemorySecurityError(`tombstone line ${i + 1} breaks the chain`, 'CHAIN_BROKEN');
			}
			prev = String(row.hmac || '').slice(0, 16);
		}
		rows.push(row);
		for (const id of row.targetIds) if (typeof id === 'string') ids.add(id);
	}
	const digest = rows.length ? rows[rows.length - 1].hmac : ZERO64;
	if (anchor !== null) {
		if (!Number.isSafeInteger(anchor.count) || anchor.count < 0 || typeof anchor.digest !== 'string') {
			throw new MemorySecurityError('tombstone anchor is malformed', 'CORRUPT_TOMBSTONES');
		}
		if (rows.length < anchor.count) {
			throw new MemorySecurityError(`tombstones shrank (${rows.length} rows, anchor ${anchor.count})`, 'TOMBSTONE_ROLLBACK');
		}
		const anchorDigest = anchor.count > 0 ? rows[anchor.count - 1].hmac : ZERO64;
		if (anchorDigest !== anchor.digest) {
			throw new MemorySecurityError('tombstones do not match their anchor', 'ANCHOR_MISMATCH');
		}
		if (rows.length !== anchor.count) {
			throw new MemorySecurityError('tombstone rows exist past the anchor', 'ANCHOR_BEHIND');
		}
		if (!epochDoc || epochDoc.count !== rows.length || epochDoc.digest !== digest) {
			throw new MemorySecurityError('tombstones.epoch.json does not match the rows', 'EPOCH_MISMATCH');
		}
	} else if (epochDoc !== null) {
		if (epochDoc.count !== rows.length || epochDoc.digest !== digest) {
			throw new MemorySecurityError('tombstones.epoch.json does not match the rows', 'EPOCH_MISMATCH');
		}
	} else if (hasChainFields && guardDir) {
		throw new MemorySecurityError('the tombstone anchor is gone: run memory-tombstone.mjs --repair-anchors', 'UPGRADE_REPAIR_REQUIRED');
	}
	return ids;
}

function loadL3Curated(l3Path, key, stopAt) {
	const st = assertSafeRegularFile(l3Path, { maxBytes: L2_MAX_BYTES, stopAt });
	if (!st) return { cards: [], quarantined: false, quarantinePath: null };
	// F1: null-key fail-closed exit 2 whenever L3 exists.
	if (key === null || key === undefined) {
		throw new MemorySecurityError('L3 curated-cards.jsonl present but signing key is null', 'NULL_KEY');
	}
	const raw = fs.readFileSync(l3Path, 'utf8');
	const lines = raw.split('\n');
	// Verify ALL complete rows BEFORE deciding whether trailing line is a pure torn JSON write.
	const completeLines = [];
	let tornTail = null;
	for (let i = 0; i < lines.length; i += 1) {
		const line = lines[i].endsWith('\r') ? lines[i].slice(0, -1) : lines[i];
		if (line === '') continue;
		const isLastNonEmpty = lines.slice(i + 1).every((rest) => rest.replace(/\r$/, '') === '');
		try {
			const obj = JSON.parse(line);
			completeLines.push({ idx: i + 1, obj });
		} catch {
			if (isLastNonEmpty) {
				tornTail = line;
			} else {
				// Torn-before-tamper or mid-file corruption -> fail-closed exit 2.
				throw new MemorySecurityError(`L3 corrupt JSON at non-tail line ${i + 1}`, 'CORRUPT_L3');
			}
		}
	}

	const verified = [];
	for (const { idx, obj } of completeLines) {
		let ok = false;
		try {
			ok = verifyMemoryRow(obj, key);
		} catch {
			ok = false;
		}
		if (!ok) {
			throw new MemorySecurityError(`L3 HMAC verification failed at line ${idx}`, 'HMAC_TAMPER');
		}
		const v = validateCardRow(obj);
		if (!v.ok) {
			throw new MemorySecurityError(`L3 invalid card at line ${idx}: ${v.errors.join('; ')}`, 'INVALID_L3_CARD');
		}
		verified.push({ ...obj, _layer: 'L3' });
	}

	if (tornTail !== null) {
		const sha8 = crypto.createHash('sha256').update(raw, 'utf8').digest('hex').slice(0, 8);
		const qPath = path.join(path.dirname(l3Path), `.quarantine.${sha8}.jsonl`);
		writeAtomic(qPath, raw);
		return { cards: [], quarantined: true, quarantinePath: qPath };
	}
	return { cards: verified, quarantined: false, quarantinePath: null };
}

function hasHybridProvenanceTags(card) {
	if (!isObject(card)) return false;
	if (card.source_span_ids !== undefined || card.valid_to !== undefined) return true;
	if (!Array.isArray(card.tags)) return false;
	return card.tags.some((t) => {
		const low = String(t || '').toLowerCase();
		return low.startsWith('sp:') || low.startsWith('sup:') || low.startsWith('vt:') || low.startsWith('wn:sup:');
	});
}

export function loadShelf({
	repoRoot,
	commonDir,
	baseSha = null,
	key = null,
	l1Path = null,
	l2Path = null,
	l3Path = null,
	canaryTokens = [],
	canaryPhrases = [],
	canaryKey = null,
	hydrateHybrid = false,
	useHybridSupersedes = false,
} = {}) {
	const root = path.resolve(repoRoot || process.cwd());
	let common;
	if (commonDir) {
		common = path.resolve(commonDir);
	} else {
		const checked = checkCommonDir(root);
		common = checked.ok && checked.commonDir ? path.resolve(checked.commonDir) : path.join(root, '.git');
	}
	const memDir = path.join(common, 'kit-memory');
	const pL2 = l2Path ? path.resolve(l2Path) : path.join(root, 'docs', 'memory', 'cards.jsonl');
	const pL3 = l3Path ? path.resolve(l3Path) : path.join(memDir, 'curated-cards.jsonl');
	const hasBase = baseSha !== null && baseSha !== undefined;
	if (hasBase && !SHA40.test(String(baseSha))) {
		throw new MemorySecurityError(`invalid baseSha: ${baseSha}`, 'INVALID_BASE_SHA');
	}

	const allCards = [];

	// Layer 1: Base universal traps (<= 25 rows, <= 64 KB). With a baseSha the rows come from the base commit,
	// never the PR working tree, so a branch cannot edit its own universal traps. `.claude/` wins over `project/.claude/`.
	let l1Raw = null;
	if (hasBase) {
		for (const rel of L1_REL_PATHS) {
			const blob = readGitBlob(root, baseSha, rel, {
				maxBytes: L1_MAX_BYTES,
				oversizeCode: 'L1_OVERSIZE',
				oversizeMsg: 'L1 base-branch memory-base.jsonl exceeds 64 KB',
			});
			if (blob === '') continue;
			if (Buffer.byteLength(blob, 'utf8') > L1_MAX_BYTES) {
				throw new MemorySecurityError('L1 base-branch memory-base.jsonl exceeds 64 KB', 'L1_OVERSIZE');
			}
			l1Raw = blob;
			break;
		}
	} else {
		const l1Candidates = l1Path
			? [path.resolve(l1Path)]
			: L1_REL_PATHS.map((rel) => path.join(root, ...rel.split('/')));
		for (const pL1 of l1Candidates) {
			const st1 = assertSafeRegularFile(pL1, { maxBytes: L1_MAX_BYTES, stopAt: root });
			if (st1) {
				l1Raw = fs.readFileSync(pL1, 'utf8');
				break;
			}
		}
	}
	if (l1Raw !== null) {
		for (const r of parseJsonlStrict(l1Raw, { maxRows: L1_MAX_ROWS, sourceLabel: 'L1' })) allCards.push({ ...r, _layer: 'L1' });
	}

	// Layer 2: Repo cards cached per baseSha in <commonDir>/kit-memory/base-shelf.<sha>.jsonl (F2 trust boundary).
	// When baseSha is supplied, NEVER fall back to PR working tree docs/memory/cards.jsonl. A cache file is used only
	// when its git blob id equals the one the base commit records; anything else is rebuilt from git.
	let l2Raw = null;
	if (hasBase) {
		if (hasSymlinkAncestor(memDir, common)) {
			throw new MemorySecurityError(`kit-memory traverses symlink/junction: ${memDir}`, 'SYMLINK_REJECTED');
		}
		const cachePath = path.join(memDir, `base-shelf.${baseSha}.jsonl`);
		const stCache = assertSafeRegularFile(cachePath, { maxBytes: L2_MAX_BYTES, stopAt: common });
		if (stCache) {
			const cached = fs.readFileSync(cachePath, 'utf8');
			const expectedBlobId = readGitBlobId(root, baseSha, L2_REL_PATH);
			if (expectedBlobId !== null && gitBlobIdOfText(cached) === expectedBlobId) l2Raw = cached;
		}
		if (l2Raw === null) {
			const blob = readGitBlob(root, baseSha, L2_REL_PATH, {
				maxBytes: L2_MAX_BYTES,
				oversizeCode: 'L2_OVERSIZE',
				oversizeMsg: 'L2 base-branch cards.jsonl exceeds 256 KB',
			});
			// #169 cliff: the base-branch cards.jsonl is one file held to L2_MAX_BYTES (256 KB). At the seed's average of about
			// 354 bytes a card, 739 cards fit and the 740th does not, so the shelf stops loading at once, with this error, and
			// never loads a truncated L2. Sharding past the cliff is a later build (memory-shards.mjs holds the index only).
			if (Buffer.byteLength(blob, 'utf8') > L2_MAX_BYTES) {
				throw new MemorySecurityError('L2 base-branch cards.jsonl exceeds 256 KB', 'L2_OVERSIZE');
			}
			if (blob !== '') writeAtomic(cachePath, blob);
			l2Raw = blob;
		}
	} else {
		const st2 = assertSafeRegularFile(pL2, { maxBytes: L2_MAX_BYTES, stopAt: root });
		if (st2) l2Raw = fs.readFileSync(pL2, 'utf8');
	}
	if (l2Raw !== null) {
		const l2Rows = parseJsonlStrict(l2Raw, { sourceLabel: 'L2' });
		for (const r of l2Rows) allCards.push({ ...r, _layer: 'L2' });
	}

	// Layer 3: Local HMAC-signed curated cards. An omitted key is looked up where the launcher keeps it, so every caller
	// verifies L3 the same way instead of dying on NULL_KEY.
	let l3Key = key;
	const pTomb = path.join(memDir, 'tombstones.jsonl');
	const keyDirs = [root];
	if (path.basename(common) === '.git') keyDirs.push(path.dirname(common));
	if ((l3Key === null || l3Key === undefined) && (fs.lstatSync(pL3, { throwIfNoEntry: false }) || fs.lstatSync(pTomb, { throwIfNoEntry: false }))) {
		l3Key = readRedRunKey(keyDirs);
	}
	const l3Res = loadL3Curated(pL3, l3Key, common);
	// A tombstone retires L3 cards only: an id that is an L1 or L2 card is never dropped by one.
	const tombstoned = readTombstonedIds(pTomb, l3Key, common, keyDirs);
	const retired = [];
	const hybridMod = loadOptionalSibling('memory-hybrid.mjs');
	for (const r of l3Res.cards) {
		if (tombstoned.has(r.id)) retired.push(r.id);
		else allCards.push((hybridMod && (hydrateHybrid || hasHybridProvenanceTags(r))) ? hybridMod.hydrateHybridCard(r) : r);
	}

	// Load-time injection & #181 canary guard: a hostile or canary-leaking/tampered card never reaches delivery,
	// and never gets to supersede anything.
	const rejected = [];
	const safeCards = [];
	const resolvedCanaryKey = canaryKey || l3Key;
	for (const c of allCards) {
		const field = hostileFieldOf(c);
		if (field) {
			rejected.push({ id: c.id, layer: c._layer, field, reason: 'prompt_injection' });
			continue;
		}
		const canaryCheck = verifyCardCanary(c, {
			key: resolvedCanaryKey,
			canaryTokens,
			canaryPhrases,
			allowVerifiedCanary: false,
		});
		if (!canaryCheck.ok) {
			rejected.push({ id: c.id, layer: c._layer, field: canaryCheck.field || 'canary', reason: canaryCheck.reason });
			continue;
		}
		safeCards.push(c);
	}

	// Two-pass order-independent supersedes (F3). L2/L3 cards can never retire an L1 universal trap, and (#192 C5) an L3 curated
	// card can never retire an L2 repo card: the lower layer yields to the higher one, never the other way round.
	const l1Ids = new Set(safeCards.filter((c) => c._layer === 'L1').map((c) => c.id));
	const l2Ids = new Set(safeCards.filter((c) => c._layer === 'L2').map((c) => c.id));
	const superseded = new Set();
	const blockedSupersedes = new Set();
	for (const c of safeCards) {
		if (!Array.isArray(c.supersedes)) continue;
		for (const target of c.supersedes) {
			if (typeof target !== 'string' || !target) continue;
			if (c._layer !== 'L1' && l1Ids.has(target)) {
				blockedSupersedes.add(target);
				continue;
			}
			if (c._layer === 'L3' && l2Ids.has(target)) {
				blockedSupersedes.add(target);
				continue;
			}
			superseded.add(target);
		}
	}
	if (useHybridSupersedes && hybridMod) {
		const hybridSuperseded = hybridMod.detectSupersededCardIds(safeCards);
		for (const target of hybridSuperseded) {
			if (l1Ids.has(target) || l2Ids.has(target)) {
				blockedSupersedes.add(target);
				continue;
			}
			superseded.add(target);
		}
	}
	const active = safeCards.filter((c) => !superseded.has(c.id));
	const l1Cards = active.filter((c) => c._layer === 'L1');
	const l3Cards = active.filter((c) => c._layer === 'L3');
	const l1Bytes = l1Raw !== null ? Buffer.byteLength(l1Raw, 'utf8') : 0;
	const v2Mod = loadOptionalSibling('memory-v2.mjs');
	const l1Overflow = v2Mod ? v2Mod.assessL1Overflow({ l1Cards, l3Cards, l1Bytes }) : null;

	return {
		cards: active,
		supersededIds: [...superseded],
		blockedSupersedeIds: [...blockedSupersedes],
		tombstonedIds: retired,
		rejected,
		quarantined: l3Res.quarantined,
		quarantinePath: l3Res.quarantinePath,
		l1Overflow,
	};
}

function isCardSymPinStale(card, sourcesByFile) {
	if (!card.symPin || !sourcesByFile) return false;
	const file = normRel(card.symPin.file);
	const src = sourcesByFile[file];
	if (typeof src !== 'string') return false;
	const lexed = lexSymbols(src);
	const match = lexed.symbols.find((s) => s.name === card.symPin.symbol);
	if (!match) return true;
	return match.sha256 !== card.symPin.sha256;
}

export function rankCards(cards, query = {}, opts = {}) {
	if (!Array.isArray(cards) || cards.length === 0) return [];
	const qFiles = new Set((query.files || []).map(normRel));
	const qSyms = new Set((query.syms || []).map(String));
	const qFps = new Set((query.fps || []).map(String));
	const qTwins = new Set((query.twins || []).map(normRel));
	const normTag = (t) => String(t ?? '').trim().toLowerCase();
	const qTags = new Set((query.tags || []).map(normTag).filter((t) => VALID_TAG_RE.test(t) && !BANNED_STANDALONE_TAG.test(t)));
	const qDirs = new Set((query.dirs || []).map(normRel));
	const qText = typeof query.text === 'string' ? query.text : '';
	const sourcesByFile = opts.sourcesByFile || null;

	let qGrams = null;
	const getQueryGrams = () => {
		if (qGrams === null) qGrams = qText ? char3Grams(qText) : new Set();
		return qGrams;
	};
	const qLower = qText ? qText.toLowerCase() : '';
	let qTitleTokens = null;
	const getQueryTitleTokens = () => {
		if (qTitleTokens === null) qTitleTokens = qLower ? titleTokensOf(qLower) : new Set();
		return qTitleTokens;
	};

	const scored = [];
	for (const card of cards) {
		if (!isObject(card)) continue;
		if (isCardSymPinStale(card, sourcesByFile)) continue;

		const cFps = (card.fps || []).map(String);
		const cFiles = (card.files || []).map(normRel);
		const cTwins = (card.twins || []).map(normRel);
		const cSyms = (card.syms || []).map(String);
		const cDirs = (card.dirs || []).map(normRel);
		const cTags = (card.tags || []).map(normTag).filter((t) => VALID_TAG_RE.test(t) && !BANNED_STANDALONE_TAG.test(t));

		const fpHit = cFps.some((x) => qFps.has(x)) ? 1 : 0;
		const fileHit = cFiles.some((x) => qFiles.has(x)) ? 1 : 0;
		const twinHit = cTwins.some((x) => qTwins.has(x)) ? 1 : 0;
		const tagHit = cTags.some((x) => qTags.has(x)) ? 1 : 0;

		// Hard key gate: must match fp | file | twin | non-banned class-tag (bans bare dir & security/rule:*).
		if (!fpHit && !fileHit && !twinHit && !tagHit) continue;

		const symHit = cSyms.some((x) => qSyms.has(x)) ? 1 : 0;
		const dirHit = cDirs.some((x) => qDirs.has(x)) ? 1 : 0;

		// Lazy char3Grams (F4): only computed for candidates that pass the hard-key gate.
		let j3 = 0;
		if (qText) {
			if (typeof opts.onChar3Grams === 'function') opts.onChar3Grams(card.id);
			const cardText = `${card.cue || card.do || ''} ${card.note || ''}`;
			j3 = jaccard3(getQueryGrams(), char3Grams(cardText));
		}

		const sev = Number.isFinite(card.sev) ? card.sev : 1.0;
		const trust = Number.isFinite(card.trust) ? card.trust : 1.0;
		const baseHard = 8 * fpHit + 5 * fileHit + 2 * symHit + 4 * twinHit + 3 * tagHit + 2 * dirHit;
		const baseScore = (baseHard + 2 * j3) * sev * trust;
		if (baseScore < ABSTAIN_THRESHOLD) continue;
		const titleRatio = qLower ? directTitleRatio(qLower, getQueryTitleTokens(), card) : 0;
		const maxTextWeight = TITLE_BOOST_MAX * baseHard;
		const titleBonus = titleRatio > 0
			? Math.max(0, Math.min(maxTextWeight, 2 * j3 + maxTextWeight * titleRatio) - 2 * j3)
			: 0;
		const rawScore = baseScore + titleBonus * sev * trust;

		scored.push({ card, score: rawScore });
	}

	// #192 C3-lite: equal scores break by layer (L1 > L2 > L3), then by the card's rotation epoch held to the anchor
	// (a valid epoch, at or under the anchor, beats none, and none beats an overbound one that no anchor vouches for), then newer
	// epoch first, then by id. No anchor given: no epoch is trusted, so every epoch-bearing card is overbound.
	const anchor = Number.isSafeInteger(opts.maxTrustedEpoch) ? opts.maxTrustedEpoch : null;
	const layerRank = (c) => (c._layer === 'L1' ? 3 : c._layer === 'L2' ? 2 : c._layer === 'L3' ? 1 : 0);
	const epochState = (c) => {
		if (c.rotationEpoch === undefined) return { status: 1, epoch: 0 };
		const clamp = clampEpoch(c.rotationEpoch, anchor === null ? -1 : anchor);
		return clamp.ok && clamp.status === 'valid' ? { status: 2, epoch: clamp.epoch } : { status: 0, epoch: 0 };
	};
	scored.sort((a, b) => {
		if (b.score !== a.score) return b.score - a.score;
		const lr = layerRank(b.card) - layerRank(a.card);
		if (lr !== 0) return lr;
		const ea = epochState(a.card);
		const eb = epochState(b.card);
		if (eb.status !== ea.status) return eb.status - ea.status;
		if (eb.epoch !== ea.epoch) return eb.epoch - ea.epoch;
		const idA = String(a.card.id);
		const idB = String(b.card.id);
		return idA < idB ? -1 : (idA > idB ? 1 : 0);
	});

	// 1 card per class, deterministic tie-break by id; broad L3 classes key on class:id.
	// Higher layers (L1 > L2 > L3) reserve their non-broad class keys so lower layers never shadow them.
	const l1Classes = new Set();
	const l12Classes = new Set();
	for (const item of scored) {
		const cls = effectiveClassKey(item.card);
		if (item.card._layer === 'L1') {
			l1Classes.add(cls);
			l12Classes.add(cls);
		} else if (item.card._layer === 'L2') {
			l12Classes.add(cls);
		}
	}
	const seenClass = new Set();
	let picked = [];
	for (const item of scored) {
		const cls = effectiveClassKey(item.card);
		if (item.card._layer === 'L3' && l12Classes.has(cls)) continue;
		if (item.card._layer === 'L2' && l1Classes.has(cls)) continue;
		if (seenClass.has(cls)) continue;
		seenClass.add(cls);
		picked.push(item);
	}
	if (opts.ebbinghaus) {
		const ebOpts = isObject(opts.ebbinghaus) ? opts.ebbinghaus : {};
		picked = applyEbbinghausSearchFactor(picked, { abstainThreshold: ABSTAIN_THRESHOLD, ...ebOpts });
	}
	if (opts.polarityDampening) {
		const pdOpts = isObject(opts.polarityDampening) ? opts.polarityDampening : {};
		const pdRef = Array.isArray(pdOpts.referenceCards) ? pdOpts.referenceCards : cards;
		picked = applyPolarityContradictionDampening(picked, pdRef, pdOpts).ranked;
	}
	if (opts.conflictLadder) {
		const v2Mod = loadOptionalSibling('memory-v2.mjs');
		if (v2Mod) picked = v2Mod.resolveConflictLadder(picked).winners;
	}
	return picked;
}

/**
 * The one selection every adapter (claude, agy, codex, t3, generic) shares, so a card that wins for one vendor wins for all (#204):
 * the ranked cards, and whether the shelf abstains. A shelf abstains when no card clears ABSTAIN_THRESHOLD, and an abstaining
 * shelf delivers 0 bytes.
 *
 * Args:
 *     cards: the loaded shelf's cards
 *     query: { files, syms, fps, twins, tags, dirs, text }
 *     opts: rankCards' options, with maxTrustedEpoch the anchor's epoch
 *
 * Returns:
 *     { ranked, abstain, threshold }
 */
export function selectWithAbstain(cards, query = {}, opts = {}) {
	const qText = typeof query?.text === 'string' ? query.text.trim() : '';
	const glMod = opts.useGoldenLine ? loadOptionalSibling('memory-golden-line.mjs') : null;
	if (glMod && qText && glMod.isDirectiveNegation(qText)) {
		return { ranked: [], abstain: true, threshold: ABSTAIN_THRESHOLD, recallPath: 'local_negation' };
	}
	const ranked = rankCards(cards, query, opts);
	if (ranked.length > 0) {
		return { ranked, abstain: false, threshold: ABSTAIN_THRESHOLD };
	}
	if (qText && Array.isArray(cards) && cards.length > 0) {
		if (glMod) {
			const eng = glMod.createGoldenLineEngine(cards, isObject(opts.goldenLineOpts) ? opts.goldenLineOpts : {});
			const glRes = eng.query(qText, {
				allowColdEscalation: false,
				...(isObject(opts.goldenLineQueryOpts) ? opts.goldenLineQueryOpts : {}),
			});
			if (Array.isArray(glRes.ids) && glRes.ids.length > 0) {
				const byId = new Map(cards.map((c) => [c.id, c]));
				const baseGlScore = glRes.cueEval?.score ? ABSTAIN_THRESHOLD + glRes.cueEval.score : ABSTAIN_THRESHOLD + 1;
				const glRanked = glRes.ids
					.map((id, idx) => {
						const card = byId.get(id);
						if (!card) return null;
						return {
							card,
							score: Math.round(Math.max(ABSTAIN_THRESHOLD, baseGlScore - idx * 0.1) * 1000) / 1000,
							viaGoldenLine: true,
							recallPath: glRes.path,
						};
					})
					.filter(Boolean);
				if (glRanked.length > 0) {
					return { ranked: glRanked, abstain: false, threshold: ABSTAIN_THRESHOLD, recallPath: glRes.path };
				}
			}
		}
		if (opts.useAdaptiveRecall) {
			const hybMod = loadOptionalSibling('memory-hybrid.mjs');
			if (hybMod) {
				const idx = opts.adaptiveIndex || hybMod.buildAdaptiveRecallIndex(
					cards,
					isObject(opts.adaptiveIndexOpts) ? opts.adaptiveIndexOpts : { checkFileExists: false },
				);
				const adRes = hybMod.runAdaptiveLocalRecall(
					idx,
					qText,
					isObject(opts.adaptiveRecallOpts) ? opts.adaptiveRecallOpts : {},
				);
				if (!adRes.abstain && Array.isArray(adRes.hits) && adRes.hits.length > 0) {
					const adRanked = adRes.hits.map((h) => ({
						card: h.card,
						score: h.score,
						viaAdaptiveRecall: true,
						viaSticky: Boolean(h.viaSticky),
					}));
					return { ranked: adRanked, abstain: false, threshold: ABSTAIN_THRESHOLD, recallPath: 'adaptive_local_recall' };
				}
			}
		}
	}
	return { ranked, abstain: true, threshold: ABSTAIN_THRESHOLD };
}

export function selectWithGoldenLine(cards, query = {}, opts = {}) {
	return selectWithAbstain(cards, query, { ...opts, useGoldenLine: true });
}

export function selectCards(cards, query = {}, opts = {}) {
	return selectWithAbstain(cards, query, opts).ranked;
}

function renderCardBlock(card) {
	const clean = (s) => String(s || '').replace(CONTROL_CHAR_RE, ' ').replace(/\s+/g, ' ').trim();
	const cue = clean(card.cue || card.do || '');
	const note = card.note ? clean(card.note) : '';
	let line = `[${clean(card.id)}|${clean(card.kind)}] ${cue}`;
	if (note) line += ` -- ${note}`;
	if (Buffer.byteLength(line, 'utf8') > INJECT_CARD_MAX_BYTES) {
		line = `${line.slice(0, INJECT_CARD_MAX_BYTES - 3)}...`;
	}
	return line;
}

export function formatDelivery(ranked, {
	stage = 'cli',
	seenIds = null,
	sessionBytesUsed = 0,
	sessionCap = SESSION_CAP_BYTES,
} = {}) {
	if (!Array.isArray(ranked) || ranked.length === 0) {
		return { text: '', bytes: 0, delivered: [] };
	}
	const stageCap = Object.hasOwn(STAGE_CAPS, stage) ? STAGE_CAPS[stage] : STAGE_CAPS.cli;
	const safeCap = Number.isFinite(sessionCap) && sessionCap >= 0 ? sessionCap : SESSION_CAP_BYTES;
	const safeUsed = Number.isFinite(sessionBytesUsed) && sessionBytesUsed >= 0 ? sessionBytesUsed : safeCap;
	const remainingSession = Math.max(0, safeCap - safeUsed);
	const budget = Math.min(stageCap, remainingSession);
	if (budget <= 0) return { text: '', bytes: 0, delivered: [] };

	const lines = [];
	const delivered = [];
	let used = 0;

	for (const entry of ranked) {
		const card = entry.card || entry;
		if (!card || !card.id) continue;
		if (seenIds && seenIds.has(card.id)) continue;
		const block = renderCardBlock(card);
		const blockBytes = Buffer.byteLength(block, 'utf8');
		if (blockBytes > INJECT_CARD_HARD_BYTES) continue;
		const sep = lines.length > 0 ? 1 : 0;
		if (used + sep + blockBytes > budget) continue;
		lines.push(block);
		used += sep + blockBytes;
		delivered.push({ id: card.id, bytes: blockBytes, score: entry.score ?? null });
		if (seenIds) seenIds.add(card.id);
	}

	if (lines.length === 0) return { text: '', bytes: 0, delivered: [] };
	const text = lines.join('\n');
	return { text, bytes: Buffer.byteLength(text, 'utf8'), delivered };
}

// P2 C2: mem:miss is LOG-ONLY telemetry (never auto-patches card files).
// #172 Stage 1: a miss row carries b:0 (a miss is not a baseline failure, so evaluateT2's #95 gate can promote it) and a
// short cue, so the proposal it becomes says what was missed. The cue shrinks until the signed row fits 512 bytes.
export const MEM_MISS_CUE_MAX = 80;
export function recordMemMiss({ commonDir, key, sessionId, files = [], cue, stage = 'cli', kid = 'k1' } = {}) {
	const absCommon = path.resolve(commonDir);
	const dir = path.join(absCommon, 'kit-memory');
	if (hasSymlinkAncestor(dir, absCommon)) {
		throw new MemorySecurityError(`kit-memory traverses symlink/junction: ${dir}`, 'SYMLINK_REJECTED');
	}
	const rawFiles = Array.isArray(files) ? files : [];
	if (typeof cue === 'string' && findSecretShape(cue, 'cue')) {
		throw new MemorySecurityError('mem:miss failed credential scan: secret_detected', 'MEM_MISS_SECRET_DETECTED');
	}
	if (typeof kid === 'string' && findSecretShape(kid, 'kid')) {
		throw new MemorySecurityError('mem:miss failed credential scan: secret_detected', 'MEM_MISS_SECRET_DETECTED');
	}
	for (const f of rawFiles) {
		if (typeof f === 'string' && findSecretShape(f, 'files')) {
			throw new MemorySecurityError('mem:miss failed credential scan: secret_detected', 'MEM_MISS_SECRET_DETECTED');
		}
	}
	const cleanAscii = (v, maxLen) => String(v || '').replace(/[^\x20-\x7e]/g, '').trim().slice(0, maxLen);
	const safeSession = cleanAscii(sessionId, 64) || 'unknown';
	const safeStage = cleanAscii(stage, 32) || 'cli';
	const safeFiles = rawFiles.slice(0, 4).map((f) => cleanAscii(normRel(f), 48)).filter(Boolean);
	const at = new Date().toISOString();
	const buildRow = (rowCue) => {
		const baseRow = {
			at,
			kind: 'mem:miss',
			sessionId: safeSession,
			stage: safeStage,
			files: safeFiles,
			b: 0,
			...(rowCue ? { cue: rowCue } : {}),
		};
		return key ? signMemoryRow(baseRow, key, kid) : baseRow;
	};
	let safeCue = cleanAscii(cue, MEM_MISS_CUE_MAX) || (safeFiles.length ? cleanAscii(`No card matched: ${safeFiles.join(', ')}`, MEM_MISS_CUE_MAX) : '');
	let row = buildRow(safeCue);
	let check = validateMemoryOutcomeRow(row);
	while (!check.ok && safeCue) {
		safeCue = safeCue.slice(0, Math.max(0, safeCue.length - 8)).trim();
		row = buildRow(safeCue);
		check = validateMemoryOutcomeRow(row);
	}
	if (!check.ok) {
		throw new MemorySecurityError(`invalid mem:miss row: ${check.errors.join('; ')}`, 'INVALID_MEM_MISS');
	}
	const line = JSON.stringify(row);
	const combinedParts = [...safeFiles, ...(safeCue ? [safeCue] : [])];
	if (
		findSecretShape(line, 'serialized')
		|| (combinedParts.length > 1 && (findSecretShape(combinedParts.join(''), 'combined') || findSecretShape(combinedParts.join(' '), 'combined')))
	) {
		throw new MemorySecurityError('mem:miss failed credential scan: secret_detected', 'MEM_MISS_SECRET_DETECTED');
	}
	fs.mkdirSync(dir, { recursive: true });
	const logPath = path.join(dir, 'mem-miss.jsonl');
	assertSafeRegularFile(logPath, { maxBytes: L2_MAX_BYTES * 4, stopAt: absCommon });
	fs.appendFileSync(logPath, `${line}\n`, { encoding: 'utf8', mode: 0o600 });
	return { ok: true, patched: false, logPath, row };
}

// #172 Stage 1, the $0 deterministic NREM pass: no model, no network, no write. It reads the shelf and queues the card
// pairs a later REM stage (Stage 2, a no-tool model call, v2.5.0) could compare: two cards of different classes that name
// the same file may say opposite things about it. The queue is capped at the 5 edges a Stage 2 run may take.
export const NREM_MAX_PAIRS = 5;

/**
 * Pair cards of different classes that share at least one file.
 *
 * Args:
 *     cards: shelf cards (each with id, class and files)
 *     opts.maxPairs: the most pairs to return (default NREM_MAX_PAIRS)
 *
 * Returns:
 *     [{ a, b, aClass, bClass, files }] with a < b, most shared files first, then by id: the same cards in any order
 *     give the same queue
 */
export function pairCrossClassCards(cards, { maxPairs = NREM_MAX_PAIRS } = {}) {
	if (!Array.isArray(cards)) return [];
	const byFile = new Map();
	for (const c of cards) {
		if (!isObject(c) || typeof c.id !== 'string' || !Array.isArray(c.files)) continue;
		const cls = effectiveClassKey(c);
		for (const f of new Set(c.files.map(normRel).filter(Boolean))) {
			if (!byFile.has(f)) byFile.set(f, new Map());
			byFile.get(f).set(c.id, cls);
		}
	}
	const pairs = new Map();
	const byText = (x, y) => (x < y ? -1 : (x > y ? 1 : 0));
	for (const [file, ids] of byFile) {
		const list = [...ids.entries()].sort((x, y) => byText(x[0], y[0]));
		for (let i = 0; i < list.length; i += 1) {
			for (let j = i + 1; j < list.length; j += 1) {
				if (list[i][1] === list[j][1]) continue;
				const key = `${list[i][0]}\u0000${list[j][0]}`;
				if (!pairs.has(key)) pairs.set(key, { a: list[i][0], b: list[j][0], aClass: list[i][1], bClass: list[j][1], files: [] });
				pairs.get(key).files.push(file);
			}
		}
	}
	const queue = [...pairs.values()].map((p) => ({ ...p, files: p.files.sort(byText) }));
	queue.sort((x, y) => (y.files.length - x.files.length) || byText(x.a, y.a) || byText(x.b, y.b));
	return queue.slice(0, Math.max(0, maxPairs));
}

/**
 * Run the $0 NREM pass. The kill switch is read first: a soft or hard kill returns an empty queue before the shelf is
 * touched, and a kill-switch fault (a deleted or tampered file) propagates as an exit-2 MemorySecurityError.
 *
 * Args:
 *     cards: cards to pair (default: the shelf loadShelf builds from the remaining options)
 *     killOpts: options for isMemoryKilled (repoRoot, claudeHome, killPath, stopAt)
 *     maxPairs: queue cap (default NREM_MAX_PAIRS)
 *     ...shelfOpts: repoRoot, commonDir, baseSha, key, passed to loadShelf
 *
 * Returns:
 *     { ok, killed, queue, llmCalls: 0, costUsd: 0, llmSkipped } where llmSkipped is true when nothing is queued
 */
export function runNremStage1({ cards = null, killOpts = {}, maxPairs = NREM_MAX_PAIRS, ...shelfOpts } = {}) {
	const resolvedKillOpts = killOpts && typeof killOpts === 'object' ? { ...killOpts } : {};
	if (!resolvedKillOpts.repoRoot && !resolvedKillOpts.killPath && !resolvedKillOpts.recordName && shelfOpts.repoRoot) {
		resolvedKillOpts.repoRoot = shelfOpts.repoRoot;
	}
	if (isMemoryKilled(resolvedKillOpts)) {
		return { ok: true, killed: true, queue: [], llmCalls: 0, costUsd: 0, llmSkipped: true };
	}
	const list = Array.isArray(cards) ? cards : loadShelf(shelfOpts).cards;
	const queue = pairCrossClassCards(list, { maxPairs });
	return { ok: true, killed: false, queue, llmCalls: 0, costUsd: 0, llmSkipped: queue.length === 0 };
}

/**
 * Load L1 + sharded L2 files (each <= 256 KB, supporting >740 total cards across shards) + L3,
 * applying the same injection guard, #181 canary guard, and L1-protected two-pass supersedes.
 */
export function loadShardedShelf({
	repoRoot,
	commonDir,
	shardFiles = [],
	l1Path = null,
	l3Path = null,
	key = null,
	canaryTokens = [],
	canaryPhrases = [],
	canaryKey = null,
	hydrateHybrid = false,
} = {}) {
	const root = path.resolve(repoRoot || process.cwd());
	let common;
	if (commonDir) {
		common = path.resolve(commonDir);
	} else {
		const checked = checkCommonDir(root);
		common = checked.ok && checked.commonDir ? path.resolve(checked.commonDir) : path.join(root, '.git');
	}
	const memDir = path.join(common, 'kit-memory');
	const pL3 = l3Path ? path.resolve(l3Path) : path.join(memDir, 'curated-cards.jsonl');
	const allCards = [];

	const l1Candidates = l1Path
		? [path.resolve(l1Path)]
		: L1_REL_PATHS.map((rel) => path.join(root, ...rel.split('/')));
	for (const pL1 of l1Candidates) {
		const st1 = assertSafeRegularFile(pL1, { maxBytes: L1_MAX_BYTES, stopAt: root });
		if (st1) {
			const l1Raw = fs.readFileSync(pL1, 'utf8');
			for (const r of parseJsonlStrict(l1Raw, { maxRows: L1_MAX_ROWS, sourceLabel: 'L1' })) {
				allCards.push({ ...r, _layer: 'L1' });
			}
			break;
		}
	}

	let shardCount = 0;
	for (const sf of Array.isArray(shardFiles) ? shardFiles : []) {
		const absShard = path.resolve(sf);
		const st = assertSafeRegularFile(absShard, { maxBytes: L2_MAX_BYTES, stopAt: root });
		if (!st) continue;
		const raw = fs.readFileSync(absShard, 'utf8');
		const rows = parseJsonlStrict(raw, { sourceLabel: `L2:${path.basename(absShard)}` });
		for (const r of rows) allCards.push({ ...r, _layer: 'L2', _shard: path.basename(absShard) });
		shardCount += 1;
	}

	let l3Key = key;
	const pTomb = path.join(memDir, 'tombstones.jsonl');
	const keyDirs = [root];
	if (path.basename(common) === '.git') keyDirs.push(path.dirname(common));
	if ((l3Key === null || l3Key === undefined) && (fs.lstatSync(pL3, { throwIfNoEntry: false }) || fs.lstatSync(pTomb, { throwIfNoEntry: false }))) {
		l3Key = readRedRunKey(keyDirs);
	}
	const l3Res = loadL3Curated(pL3, l3Key, common);
	const tombstoned = readTombstonedIds(pTomb, l3Key, common, keyDirs);
	const retired = [];
	const hybridMod = loadOptionalSibling('memory-hybrid.mjs');
	for (const r of l3Res.cards) {
		if (tombstoned.has(r.id)) retired.push(r.id);
		else allCards.push((hybridMod && (hydrateHybrid || hasHybridProvenanceTags(r))) ? hybridMod.hydrateHybridCard(r) : r);
	}

	const rejected = [];
	const safeCards = [];
	const resolvedCanaryKey = canaryKey || l3Key;
	for (const c of allCards) {
		const field = hostileFieldOf(c);
		if (field) {
			rejected.push({ id: c.id, layer: c._layer, field, reason: 'prompt_injection' });
			continue;
		}
		const canaryCheck = verifyCardCanary(c, {
			key: resolvedCanaryKey,
			canaryTokens,
			canaryPhrases,
			allowVerifiedCanary: false,
		});
		if (!canaryCheck.ok) {
			rejected.push({ id: c.id, layer: c._layer, field: canaryCheck.field || 'canary', reason: canaryCheck.reason });
			continue;
		}
		safeCards.push(c);
	}

	const l1Ids = new Set(safeCards.filter((c) => c._layer === 'L1').map((c) => c.id));
	const l2Ids = new Set(safeCards.filter((c) => c._layer === 'L2').map((c) => c.id));
	const superseded = new Set();
	const blockedSupersedes = new Set();
	for (const c of safeCards) {
		if (!Array.isArray(c.supersedes)) continue;
		for (const target of c.supersedes) {
			if (typeof target !== 'string' || !target) continue;
			if (c._layer !== 'L1' && l1Ids.has(target)) {
				blockedSupersedes.add(target);
				continue;
			}
			if (c._layer === 'L3' && l2Ids.has(target)) {
				blockedSupersedes.add(target);
				continue;
			}
			superseded.add(target);
		}
	}
	const active = safeCards.filter((c) => !superseded.has(c.id));
	const l1Cards = active.filter((c) => c._layer === 'L1');
	const l3Cards = active.filter((c) => c._layer === 'L3');
	const v2Mod = loadOptionalSibling('memory-v2.mjs');
	const l1Overflow = v2Mod ? v2Mod.assessL1Overflow({ l1Cards, l3Cards }) : null;

	return {
		cards: active,
		supersededIds: [...superseded],
		blockedSupersedeIds: [...blockedSupersedes],
		tombstonedIds: retired,
		rejected,
		quarantined: l3Res.quarantined,
		quarantinePath: l3Res.quarantinePath,
		shardCount,
		l1Overflow,
	};
}

/**
 * Prepare a canary-filtered NREM queue for Stage 2 REM dreaming.
 */
export function prepareDreamQueue({
	cards = null,
	killOpts = {},
	maxPairs = NREM_MAX_PAIRS,
	canaryTokens = [],
	canaryPhrases = [],
	canaryKey = null,
	...shelfOpts
} = {}) {
	const resolvedKillOpts = killOpts && typeof killOpts === 'object' ? { ...killOpts } : {};
	if (!resolvedKillOpts.repoRoot && !resolvedKillOpts.killPath && !resolvedKillOpts.recordName && shelfOpts.repoRoot) {
		resolvedKillOpts.repoRoot = shelfOpts.repoRoot;
	}
	if (isMemoryKilled(resolvedKillOpts)) {
		return { ok: false, killed: true, blocked: true, queue: [], cardsById: {}, llmCalls: 0, costUsd: 0 };
	}
	const rawCards = Array.isArray(cards)
		? cards.filter((c) => verifyCardCanary(c, { key: canaryKey, canaryTokens, canaryPhrases, allowVerifiedCanary: false }).ok)
		: loadShelf({ ...shelfOpts, canaryTokens, canaryPhrases, canaryKey }).cards;
	const queue = pairCrossClassCards(rawCards, { maxPairs });
	const cardsById = {};
	for (const c of rawCards) {
		if (isObject(c) && typeof c.id === 'string') cardsById[c.id] = c;
	}
	return { ok: true, killed: false, blocked: false, queue, cardsById, llmCalls: 0, costUsd: 0 };
}
