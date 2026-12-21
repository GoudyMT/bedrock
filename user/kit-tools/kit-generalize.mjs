// P3 S4 $0 Read-Only L1 Domain/Language Packs: strict allowlist, secret/email/URL/path/name scrub,
// L1 caps (<=25 cards, <=64KB, <=768B/row), ownerReviewRequired: true, and
// shadow-evt-0461-p3-domain-lang-packs 10-run graduation gate.
// Pure Node, zero sqlite, zero daemons, zero network or model calls.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { hasSymlinkAncestor, signMemoryRow, verifyMemoryRow } from './contracts.mjs';
import {
	assertSafeRegularFile,
	CARD_MAX_BYTES,
	L1_MAX_BYTES,
	L1_MAX_ROWS,
	L2_MAX_BYTES,
	MemorySecurityError,
	validateCardRow,
} from './memory-core.mjs';
import { stripInvisible } from './memory-curator.mjs';

export const PACK_SHADOW_ID = 'shadow-evt-0461-p3-domain-lang-packs';
export const PACK_MAX_CARDS = L1_MAX_ROWS;
export const PACK_MAX_BYTES = L1_MAX_BYTES;
export const PACK_ROW_MAX_BYTES = CARD_MAX_BYTES;
export const GRADUATION_MIN_RUNS = 10;
export const SHADOW_ROW_MAX_BYTES = 400;

const PRINTABLE_ASCII = /^[\x20-\x7e]*$/;
const PACK_NAME_RE = /^[a-zA-Z0-9._-]{1,64}$/;
const DOMAIN_RE = /^[a-zA-Z0-9._:-]{1,48}$/;
const CARD_ID_RE = /^[A-Za-z0-9._:-]{1,64}$/;
const VALID_KINDS = new Set(['trap', 'recipe', 'decision']);
const PACK_CARD_ALLOWLIST = new Set([
	'id', 'kind', 'class', 'cue', 'do', 'note', 'tags', 'domain', 'lang', 'sev', 'trust', 'ownerReviewRequired',
]);

// Secret, email, URL, local path, and attribution-name scrubbing patterns.
const URL_RE = /https?:\/\/[^\s"'<>)]+/gi;
const EMAIL_RE = /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g;
const JWT_RE = /eyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+/g;
const SECRET_TOKEN_RE = /\b(?:sk-[A-Za-z0-9_-]{12,}|gh[pousr]_[A-Za-z0-9]{12,}|github_pat_[A-Za-z0-9_]{20,}|AKIA[0-9A-Z]{16}|xox[baprs]-[A-Za-z0-9-]{10,}|AIza[0-9A-Za-z_-]{20,})\b/g;
const BEARER_RE = /\bBearer\s+[A-Za-z0-9._~+/=-]{8,}/gi;
const KV_SECRET_RE = /\b(?:api[_-]?key|access[_-]?token|auth[_-]?token|secret|password)\s*[:=]\s*['"]?[A-Za-z0-9._~+/=-]{6,}['"]?/gi;
const WIN_USER_PATH_RE = /[A-Za-z]:\\Users\\[^\s"'<>|\\/:]+(?:\\[^\s"'<>|]+)*/gi;
const WIN_USER_ROOT_RE = /[A-Za-z]:\\Users\\[^\\]+(?:\\[^\s"',;)]+)*/gi;
const WIN_USER_SLASH_PATH_RE = /[A-Za-z]:\/Users\/[^\s"'<>|/:]+(?:\/[^\s"'<>|]+)*/gi;
const WIN_PATH_RE = /[A-Za-z]:\\[^\s"',;)]+/g;
const UNC_PATH_RE = /\\\\[^\s]+/g;
const POSIX_USER_PATH_RE = /\/(?:Users|home)\/[^\s"'<>/:]+(?:\/[^\s"'<>]+)*/g;
const ROOT_PATH_RE = /\/root\/[^\s"',;)]*/g;
const TILDE_PATH_RE = /~\/[^\s"',;)]*/g;
const ATTR_NAME_RE = /\b(author|owner|maintainer|written\s+by|owned\s+by|reviewed\s+by|contact)\s*[: ]\s*([A-Z][a-z]+(?:\s+[A-Z][a-z]+)+)\b/g;

function escapeRegex(s) {
	return String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function cleanAscii(v, maxLen) {
	return stripInvisible(String(v || '')).replace(/[^\x20-\x7e]/g, '').trim().slice(0, maxLen);
}

function writeAtomic(filePath, content) {
	const dir = path.dirname(filePath);
	fs.mkdirSync(dir, { recursive: true });
	const tmp = `${filePath}.${crypto.randomBytes(8).toString('hex')}.tmp`;
	const fd = fs.openSync(tmp, 'wx', 0o600);
	try {
		fs.writeFileSync(fd, content, 'utf8');
	} finally {
		fs.closeSync(fd);
	}
	fs.renameSync(tmp, filePath);
}

/**
 * Scrub secrets, API keys, tokens, JWTs, emails, URLs, local paths, and personal names from text.
 * Strips invisible Unicode and non-ASCII bytes FIRST to prevent secret-stitching bypasses,
 * then runs scrub regexes to a fixed point (up to 3 passes).
 */
export function scrubPackText(text, knownNames = []) {
	let out = stripInvisible(String(text ?? '')).replace(/[\r\n\t]+/g, ' ').replace(/[^\x20-\x7e]/g, '');
	const nameRegexes = (Array.isArray(knownNames) ? knownNames : [])
		.map((n) => String(n || '').trim())
		.filter((n) => n.length >= 2)
		.map((n) => new RegExp(escapeRegex(n), 'gi'));

	for (let pass = 0; pass < 3; pass += 1) {
		const prev = out;
		for (const re of nameRegexes) {
			out = out.replace(re, '[REDACTED_NAME]');
		}
		out = out.replace(URL_RE, '[REDACTED_URL]');
		out = out.replace(EMAIL_RE, '[REDACTED_EMAIL]');
		out = out.replace(JWT_RE, '[REDACTED_SECRET]');
		out = out.replace(SECRET_TOKEN_RE, '[REDACTED_SECRET]');
		out = out.replace(BEARER_RE, '[REDACTED_SECRET]');
		out = out.replace(KV_SECRET_RE, '[REDACTED_SECRET]');
		out = out.replace(WIN_USER_ROOT_RE, '[REDACTED_PATH]');
		out = out.replace(WIN_USER_PATH_RE, '[REDACTED_PATH]');
		out = out.replace(WIN_USER_SLASH_PATH_RE, '[REDACTED_PATH]');
		out = out.replace(WIN_PATH_RE, '[REDACTED_PATH]');
		out = out.replace(UNC_PATH_RE, '[REDACTED_PATH]');
		out = out.replace(POSIX_USER_PATH_RE, '[REDACTED_PATH]');
		out = out.replace(ROOT_PATH_RE, '[REDACTED_PATH]');
		out = out.replace(TILDE_PATH_RE, '[REDACTED_PATH]');
		out = out.replace(ATTR_NAME_RE, (_, label) => `${label} [REDACTED_NAME]`);
		out = out.replace(/\s{2,}/g, ' ').trim();
		if (out === prev) break;
	}
	return out;
}

function sanitizeCardForPack(card, { domain, lang, knownNames }) {
	if (!card || typeof card !== 'object' || Array.isArray(card)) return null;
	if (typeof card.id !== 'string') return null;
	const id = cleanAscii(card.id, 64);
	if (!CARD_ID_RE.test(id)) return null;
	if (scrubPackText(card.id, knownNames) !== card.id) return null;
	if (!VALID_KINDS.has(card.kind)) return null;
	const cls = scrubPackText(card.class, knownNames).slice(0, 64);
	if (!cls) return null;

	const out = {
		id,
		kind: card.kind,
		class: cls,
		domain,
		...(lang ? { lang } : {}),
		ownerReviewRequired: true,
	};
	for (const key of Object.keys(card)) {
		if (!PACK_CARD_ALLOWLIST.has(key)) continue;
		if (key === 'id' || key === 'kind' || key === 'class' || key === 'domain' || key === 'lang' || key === 'ownerReviewRequired') continue;
		const val = card[key];
		if (val === undefined) continue;
		if (key === 'cue' || key === 'do' || key === 'note') {
			if (typeof val !== 'string') return null;
			const scrubbed = scrubPackText(val, knownNames);
			if (scrubbed) out[key] = scrubbed;
		} else if (key === 'tags' && Array.isArray(val)) {
			const cleanTags = val
				.filter((t) => typeof t === 'string')
				.map((t) => scrubPackText(t, knownNames).toLowerCase().slice(0, 32))
				.filter((t) => /^[a-z0-9:_.-]+$/.test(t))
				.slice(0, 8);
			if (cleanTags.length > 0) out.tags = cleanTags;
		} else if (key === 'sev' && typeof val === 'number' && Number.isFinite(val)) {
			out.sev = Math.min(10, Math.max(0.0001, val));
		} else if (key === 'trust' && typeof val === 'number' && Number.isFinite(val)) {
			out.trust = Math.min(2, Math.max(0, val));
		}
	}

	if (!out.cue && !out.do) return null;
	const valid = validateCardRow(out);
	if (!valid.ok) return null;
	const line = JSON.stringify(out);
	if (!PRINTABLE_ASCII.test(line) || Buffer.byteLength(line, 'utf8') > PACK_ROW_MAX_BYTES) {
		return null;
	}
	return Object.freeze(out);
}

/**
 * Pure $0 builder for read-only L1 domain/language packs.
 * Enforces <=25 cards, <=64KB total, <=768B/row, pure ASCII, ownerReviewRequired: true,
 * strict field allowlist, and secret/email/URL/path/name scrubbing.
 */
export function buildDomainPack(cards, { packName, domain, lang = null, knownNames = [] } = {}) {
	if (typeof packName !== 'string' || !PACK_NAME_RE.test(packName)) {
		throw new MemorySecurityError(`invalid packName: ${String(packName)}`, 'INVALID_PACK_NAME');
	}
	if (typeof domain !== 'string' || !DOMAIN_RE.test(domain)) {
		throw new MemorySecurityError(`invalid domain: ${String(domain)}`, 'INVALID_PACK_DOMAIN');
	}
	const safeLang = lang ? cleanAscii(lang, 24) : null;
	if (!Array.isArray(cards)) {
		throw new MemorySecurityError('cards must be an array', 'INVALID_PACK_CARDS');
	}

	const picked = [];
	const lines = [];
	const seenIds = new Set();
	let totalBytes = 0;
	let skipped = 0;
	let truncated = 0;

	for (const raw of cards) {
		const sanitized = sanitizeCardForPack(raw, { domain, lang: safeLang, knownNames });
		if (!sanitized || seenIds.has(sanitized.id)) {
			skipped += 1;
			continue;
		}
		if (picked.length >= PACK_MAX_CARDS) {
			truncated += 1;
			continue;
		}
		const line = JSON.stringify(sanitized);
		const lineBytes = Buffer.byteLength(line, 'utf8') + 1;
		if (totalBytes + lineBytes > PACK_MAX_BYTES) {
			truncated += 1;
			continue;
		}
		seenIds.add(sanitized.id);
		picked.push(sanitized);
		lines.push(line);
		totalBytes += lineBytes;
	}

	const jsonl = lines.length > 0 ? `${lines.join('\n')}\n` : '';
	return Object.freeze({
		ok: true,
		packName,
		domain,
		lang: safeLang,
		layer: 'L1',
		readOnly: true,
		ownerReviewRequired: true,
		shadow: PACK_SHADOW_ID,
		cardCount: picked.length,
		bytes: Buffer.byteLength(jsonl, 'utf8'),
		cards: Object.freeze(picked),
		jsonl,
		skipped,
		truncated,
	});
}

function readShadowRows(logPath, key, stopAt) {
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
			throw new MemorySecurityError(`pack shadow row ${i + 1} violates ASCII/400B contract`, 'INVALID_SHADOW_ROW');
		}
		let parsed;
		try {
			parsed = JSON.parse(line);
		} catch {
			throw new MemorySecurityError(`pack shadow row ${i + 1} is invalid JSON`, 'CORRUPT_SHADOW_LOG');
		}
		if (!verifyMemoryRow(parsed, key)) {
			throw new MemorySecurityError(`pack shadow row ${i + 1} HMAC verification failed`, 'SHADOW_HMAC_TAMPER');
		}
		rows.push({ rawLine: line, obj: parsed });
	}
	return rows;
}

/**
 * Append one signed shadow-evt-0461-p3-domain-lang-packs run row with strictly contiguous seq 1..N.
 */
export function recordPackShadowRun({
	logPath,
	key,
	kid = 'k1',
	seq,
	clean = true,
	nonEmpty = true,
	runId,
	at,
	stopAt = null,
} = {}) {
	if (key === null || key === undefined) {
		throw new MemorySecurityError('signing key required for pack shadow log', 'NULL_KEY');
	}
	if (!Number.isInteger(seq) || seq < 1) {
		throw new MemorySecurityError(`invalid pack shadow seq: ${seq}`, 'INVALID_SHADOW_SEQ');
	}
	const abs = path.resolve(logPath);
	if (hasSymlinkAncestor(abs, stopAt)) {
		throw new MemorySecurityError(`shadow log traverses symlink or junction: ${abs}`, 'SYMLINK_REJECTED');
	}
	const existing = readShadowRows(abs, key, stopAt);
	const expectedSeq = existing.length + 1;
	if (seq !== expectedSeq) {
		throw new MemorySecurityError(
			`pack shadow seq gap/rollback: got ${seq}, expected ${expectedSeq}`,
			'SHADOW_SEQ_GAP',
		);
	}
	const isoAt = at && !Number.isNaN(Date.parse(at)) ? String(at) : new Date().toISOString();
	const baseRow = {
		at: isoAt,
		shadow: PACK_SHADOW_ID,
		seq,
		clean: Boolean(clean),
		nonEmpty: Boolean(nonEmpty),
		runId: cleanAscii(runId || `run-${seq}`, 48) || `run-${seq}`,
		rollbackLatchPath: null,
	};
	const signed = signMemoryRow(baseRow, key, kid);
	const line = JSON.stringify(signed);
	if (!PRINTABLE_ASCII.test(line) || Buffer.byteLength(line, 'utf8') > SHADOW_ROW_MAX_BYTES) {
		throw new MemorySecurityError('pack shadow row violates ASCII/400B contract', 'INVALID_SHADOW_ROW');
	}
	const prefix = existing.length > 0 ? `${existing.map((e) => e.rawLine).join('\n')}\n` : '';
	writeAtomic(abs, `${prefix}${line}\n`);
	return { ok: true, seq, row: signed, logPath: abs };
}

/**
 * Verify signed shadow-evt-0461-p3-domain-lang-packs log: contiguous monotonic seq 1..N,
 * n >= 10 clean non-empty runs, and rollbackLatchPath === null.
 */
export function checkPackGraduation({ logPath, key, stopAt = null } = {}) {
	if (key === null || key === undefined) {
		throw new MemorySecurityError('signing key required to verify pack graduation', 'NULL_KEY');
	}
	const abs = path.resolve(logPath);
	const st = assertSafeRegularFile(abs, { maxBytes: L2_MAX_BYTES, stopAt });
	if (!st) {
		return {
			graduated: false,
			reason: 'missing_log',
			shadow: PACK_SHADOW_ID,
			cleanRuns: 0,
			totalRuns: 0,
			rollbackLatchPath: null,
		};
	}
	const rows = readShadowRows(abs, key, stopAt);
	let cleanRuns = 0;
	let dirtyRuns = 0;
	for (let i = 0; i < rows.length; i += 1) {
		const r = rows[i].obj;
		if (r.shadow !== PACK_SHADOW_ID) {
			return {
				graduated: false,
				reason: 'wrong_shadow_id',
				shadow: PACK_SHADOW_ID,
				cleanRuns,
				totalRuns: rows.length,
				rollbackLatchPath: null,
			};
		}
		if (r.rollbackLatchPath !== null) {
			return {
				graduated: false,
				reason: 'rollback_latch_present',
				shadow: PACK_SHADOW_ID,
				cleanRuns,
				totalRuns: rows.length,
				rollbackLatchPath: r.rollbackLatchPath,
			};
		}
		if (r.seq !== i + 1) {
			return {
				graduated: false,
				reason: 'seq_gap',
				shadow: PACK_SHADOW_ID,
				cleanRuns,
				totalRuns: rows.length,
				rollbackLatchPath: null,
			};
		}
		if (r.clean !== true) {
			dirtyRuns += 1;
		} else if (r.nonEmpty === true) {
			cleanRuns += 1;
		}
	}
	if (dirtyRuns > 0) {
		return {
			graduated: false,
			reason: 'unclean_run',
			shadow: PACK_SHADOW_ID,
			cleanRuns,
			dirtyRuns,
			totalRuns: rows.length,
			rollbackLatchPath: null,
		};
	}
	if (cleanRuns < GRADUATION_MIN_RUNS) {
		return {
			graduated: false,
			reason: 'insufficient_clean_runs',
			shadow: PACK_SHADOW_ID,
			cleanRuns,
			totalRuns: rows.length,
			rollbackLatchPath: null,
		};
	}
	return {
		graduated: true,
		reason: null,
		shadow: PACK_SHADOW_ID,
		cleanRuns,
		totalRuns: rows.length,
		rollbackLatchPath: null,
	};
}
