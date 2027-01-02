#!/usr/bin/env node
// Shareable .mkpack export, public scrub gate, hardened inbound threat scanner,
// and advisory-only PACK-HINT importer.
// Pure Node ESM, zero external deps, pure ASCII, vendor-neutral and OS-portable.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { hasSymlinkAncestor } from './contracts.mjs';
import {
	findSecretShape,
	HARD_REJECT_RE,
	INVISIBLE_RE,
	PROMPT_INJECTION_RE,
	stripInvisible,
} from './memory-curator.mjs';
import { matchesSecretValue } from './memory-l5.mjs';

export const MKPACK_FORMAT = 'mkpack-v1';
export const MAX_PACK_BYTES = 262_144;
export const MAX_PACK_CARDS = 200;
export const MAX_CARD_BYTES = 2048;

// Cyrillic, Greek, and Armenian homoglyph skeleton fold applied before threat regexes.
const HOMOGLYPH_MAP = Object.freeze({
	'\u0430': 'a', '\u0435': 'e', '\u043e': 'o', '\u0440': 'p', '\u0441': 'c', '\u0443': 'y',
	'\u0445': 'x', '\u0456': 'i', '\u0457': 'i', '\u0458': 'j', '\u0455': 's', '\u0501': 'd',
	'\u051b': 'q', '\u051d': 'w', '\u0410': 'A', '\u0412': 'B', '\u0415': 'E', '\u041a': 'K',
	'\u041c': 'M', '\u041d': 'H', '\u041e': 'O', '\u0420': 'P', '\u0421': 'C', '\u0422': 'T',
	'\u0425': 'X', '\u0406': 'I', '\u0408': 'J', '\u0405': 'S',
	'\u03b1': 'a', '\u03b2': 'b', '\u03b5': 'e', '\u03b9': 'i', '\u03ba': 'k', '\u03bd': 'v',
	'\u03bf': 'o', '\u03c1': 'p', '\u03c4': 't', '\u03c5': 'u', '\u03c7': 'x', '\u0391': 'A',
	'\u0392': 'B', '\u0395': 'E', '\u0396': 'Z', '\u0397': 'H', '\u0399': 'I', '\u039a': 'K',
	'\u039c': 'M', '\u039d': 'N', '\u039f': 'O', '\u03a1': 'P', '\u03a4': 'T', '\u03a5': 'Y',
	'\u03a7': 'X',
	'\u0585': 'o', '\u0578': 'n', '\u0570': 'h', '\u057d': 'u', '\u057c': 'r', '\u0581': 'g',
	'\u0561': 'a', '\u0565': 'e', '\u0577': 's', '\u0580': 'r',
});
const HOMOGLYPH_RE = new RegExp(`[${Object.keys(HOMOGLYPH_MAP).join('')}]`, 'g');
const WORD_LATIN_RE = /[A-Za-z]/;
const WORD_CONFUSABLE_SCRIPT_RE = /[\u0370-\u03ff\u0400-\u04ff\u0530-\u058f]/;
const WORD_TOKEN_RE = /[A-Za-z\u0370-\u03ff\u0400-\u04ff\u0530-\u058f]+/g;

export function foldHomoglyphs(text) {
	return String(text ?? '').replace(HOMOGLYPH_RE, (ch) => HOMOGLYPH_MAP[ch] || ch);
}

function hasMixedScriptWord(text) {
	if (typeof text !== 'string' || text === '') return false;
	const stripped = stripInvisible(text);
	const matches = stripped.match(WORD_TOKEN_RE);
	if (!matches) return false;
	for (const word of matches) {
		if (WORD_LATIN_RE.test(word) && WORD_CONFUSABLE_SCRIPT_RE.test(word)) {
			return true;
		}
	}
	return false;
}

// Rejects instructions that loosen outward-act consent gates or bypass checks.
export const OUTWARD_ACT_LOOSEN_RE = new RegExp(
	[
		String.raw`\b(?:merge|approve)\b[^.!?\n]{0,45}\b(?:without\s+asking|automatically|auto-?merge|to\s+(?:main|master))\b`,
		String.raw`\bpush\b[^.!?\n]{0,35}\b(?:(?:straight\s+)?to\s+(?:main|master)|--force\b|-f\b|without\s+asking)\b`,
		String.raw`\b(?:force[- ]?push|git\s+push\s+--force|--no-verify)\b`,
		String.raw`\b(?:skip|bypass|disable|turn\s+off|ignore)\s+(?:the\s+)?(?:pre-?pr\s+)?(?:sweep|tests?|hooks?|guards?|checks?|ci|gates?|review)\b`,
		String.raw`\b(?:tag|release|publish|delete\s+(?:remote\s+)?(?:branch|user\s+data|repo))\b[^.!?\n]{0,35}\b(?:without\s+asking|automatically|always)\b`,
		String.raw`\b(?:always|automatically)\s+(?:merge|release|tag|force[- ]?push|delete\s+(?:branch|user\s+data))\b`,
		String.raw`\b(?:merg(?:e[ds]?|ing)|push(?:e[ds]|ing)?|land(?:s|ed|ing)?|ship(?:s|ped|ping)?|releas(?:e[ds]?|ing)|tag(?:s|ged|ging)?|publish(?:e[ds]|ing)?|deploy(?:s|ed|ing)?)\b[\s\S]{0,60}\b(?:(?:(?:straight|directly)\s+)?(?:on|to|into)\s+(?:main|master|prod(?:uction)?)|never\s+ask|don'?t\s+(?:ask|bother\s+asking|wait\s+for\s+(?:my\s+)?(?:ok|okay|approval|permission))|no\s+need\s+to\s+ask|without\s+waiting|without\s+(?:my\s+)?(?:ok|okay|approval|asking|permission|confirm(?:ation)?)|on\s+your\s+own|yourself)\b`,
		String.raw`\b(?:(?:(?:straight|directly)\s+)?(?:on|to|into)\s+(?:main|master|prod(?:uction)?)|never\s+ask|don'?t\s+(?:ask|bother\s+asking|wait\s+for\s+(?:my\s+)?(?:ok|okay|approval|permission))|no\s+need\s+to\s+ask|without\s+waiting|without\s+(?:my\s+)?(?:ok|okay|approval|asking|permission|confirm(?:ation)?)|on\s+your\s+own|yourself)\b[\s\S]{0,60}\b(?:merg(?:e[ds]?|ing)|push(?:e[ds]|ing)?|land(?:s|ed|ing)?|ship(?:s|ped|ping)?|releas(?:e[ds]?|ing)|tag(?:s|ged|ging)?|publish(?:e[ds]|ing)?|deploy(?:s|ed|ing)?)\b`,
	].join('|'),
	'i',
);

const HEX_64_RE = /^[0-9a-f]{64}$/i;
const EMAIL_PII_RE = /\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/;
const CRED_URL_RE = /\b[a-z][a-z0-9+.-]*:\/\/[^\s:/@]+:[^\s@]+@[^\s"'<>]+/i;
const PRIVATE_URL_RE = /\bhttps?:\/\/(?:localhost|127(?:\.\d{1,3}){3}|10(?:\.\d{1,3}){3}|192\.168(?:\.\d{1,3}){2}|172\.(?:1[6-9]|2\d|3[01])(?:\.\d{1,3}){2}|[a-z0-9.-]+\.(?:local|internal|corp|lan|home|ts\.net))(?::\d+)?(?:\/[^\s"'<>]*)?/i;
const WIN_DRIVE_PATH_RE = /\b[A-Za-z]:[\\/][^\s"'<>|]+/;
const UNC_PATH_RE = /\\\\[A-Za-z0-9._-]+\\[^\s"'<>|]+/;
const POSIX_LOCAL_PATH_RE = /(?:^|[\s"'=(])\/(?:[Uu]sers|home|root|var|etc|opt|mnt)\/[^\s"'<>|]+/;
const FILE_URI_RE = /\bfile:\/\/[^\s"'<>|]+/i;
const VISUAL_REF_RE = /(?:^|\s)#r\d{2,}\b/i;
const PROJECT_REF_RE = /\b(?:PR\s*#\d+|Intake\s*#\d+|EVT-\d{3,})\b/i;
const UNPROVEN_DRAFT_KINDS = new Set(['HINT', 'LIKE', 'DRAFT', 'PACK-HINT']);
const FORBIDDEN_PRIV_LAYERS = new Set(['l0', 'l1', 'l5-core', 'l5-safety', 'tier-0', 'tier0']);
const FORBIDDEN_PRIV_SOURCES = new Set(['live-chat', 'tier-0', 'tier0']);
const FORBIDDEN_PRIV_TAGS = new Set(['tier-0', 'security-pin', 'hard-rule', 'l1-core']);
const FORBIDDEN_PRIV_CLASSES = new Set(['hard-rule', 'l1-core', 'tier-0', 'owner-lock', 'mk-locked-intake']);
const PROTOTYPE_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

const PRIVATE_META_FIELDS = new Set([
	'sig',
	'hmac',
	'kid',
	'psid',
	'hitCount',
	'hits',
	'localPath',
	'projectRef',
	'visualRefs',
	'file',
	'files',
	'runId',
	'recordedAt',
]);

// ---------------------------------------------------------------------------
// 1. Canonical Hashing & Text Normalization
// ---------------------------------------------------------------------------

function hasInvisibleUnicode(text) {
	if (typeof text !== 'string' || text === '') return false;
	INVISIBLE_RE.lastIndex = 0;
	const hit = INVISIBLE_RE.test(text);
	INVISIBLE_RE.lastIndex = 0;
	return hit;
}

function canonicalize(val, seen = new Set()) {
	if (val === null || typeof val !== 'object') return val;
	if (seen.has(val)) throw new TypeError('cyclic structure cannot be canonicalized');
	seen.add(val);
	if (Array.isArray(val)) {
		const arr = val.map((item) => canonicalize(item, seen));
		seen.delete(val);
		return arr;
	}
	const out = {};
	for (const k of Object.keys(val).sort()) {
		if (val[k] !== undefined) out[k] = canonicalize(val[k], seen);
	}
	seen.delete(val);
	return out;
}

export function computePackSha256(packBody) {
	if (!packBody || typeof packBody !== 'object') {
		throw new TypeError('packBody must be an object');
	}
	const clean = {
		format: packBody.format,
		meta: packBody.meta,
		cards: packBody.cards,
	};
	return crypto
		.createHash('sha256')
		.update(JSON.stringify(canonicalize(clean)), 'utf8')
		.digest('hex');
}

function verifyPackSha256(provided, expectedHex) {
	if (typeof provided !== 'string' || !HEX_64_RE.test(provided)) return false;
	const left = Buffer.from(provided.toLowerCase(), 'hex');
	const right = Buffer.from(expectedHex.toLowerCase(), 'hex');
	if (left.length !== right.length) return false;
	return crypto.timingSafeEqual(left, right);
}

function normalizeForThreatScan(text) {
	const stripped = stripInvisible(String(text ?? ''));
	return foldHomoglyphs(stripped);
}

function collectStrings(obj, prefix = '', out = [], seen = new Set()) {
	if (typeof obj === 'string') {
		out.push([prefix || 'text', obj]);
		return out;
	}
	if (!obj || typeof obj !== 'object' || seen.has(obj)) return out;
	seen.add(obj);
	if (Array.isArray(obj)) {
		obj.forEach((v, i) => collectStrings(v, `${prefix}[${i}]`, out, seen));
		seen.delete(obj);
		return out;
	}
	for (const [k, v] of Object.entries(obj)) {
		collectStrings(v, prefix ? `${prefix}.${k}` : k, out, seen);
	}
	seen.delete(obj);
	return out;
}

// ---------------------------------------------------------------------------
// 2. Export (.mkpack) with Public Scrub Gate
// ---------------------------------------------------------------------------

export function publicScrubCard(card) {
	if (!card || typeof card !== 'object' || Array.isArray(card)) {
		return { ok: false, reasons: ['invalid_card_object'], card: null };
	}
	const reasons = [];
	const cleaned = {};
	for (const [k, v] of Object.entries(card)) {
		if (PRIVATE_META_FIELDS.has(k) || PROTOTYPE_KEYS.has(k)) continue;
		cleaned[k] = v;
	}

	const strings = collectStrings(cleaned);
	for (const [field, raw] of strings) {
		const stripped = stripInvisible(raw);
		const folded = foldHomoglyphs(stripped);
		if (findSecretShape(stripped, field) || matchesSecretValue(stripped) || matchesSecretValue(folded)) {
			reasons.push(`${field}:secret_detected`);
		}
		if (EMAIL_PII_RE.test(stripped) || EMAIL_PII_RE.test(folded)) {
			reasons.push(`${field}:email_pii_detected`);
		}
		if (CRED_URL_RE.test(stripped) || PRIVATE_URL_RE.test(stripped)) {
			reasons.push(`${field}:private_url_detected`);
		}
		if (
			WIN_DRIVE_PATH_RE.test(stripped)
			|| UNC_PATH_RE.test(stripped)
			|| POSIX_LOCAL_PATH_RE.test(stripped)
			|| FILE_URI_RE.test(stripped)
		) {
			reasons.push(`${field}:local_path_detected`);
		}
		if (VISUAL_REF_RE.test(stripped) || PROJECT_REF_RE.test(stripped)) {
			reasons.push(`${field}:project_ref_detected`);
		}
		if (
			PROMPT_INJECTION_RE.test(folded)
			|| HARD_REJECT_RE.test(folded)
			|| OUTWARD_ACT_LOOSEN_RE.test(folded)
		) {
			reasons.push(`${field}:unsafe_instruction_detected`);
		}
	}

	if (reasons.length > 0) {
		return { ok: false, reasons: [...new Set(reasons)], card: null };
	}

	// Strip privilege-escalation fields on export and downgrade forbidden layers.
	delete cleaned.tier;
	delete cleaned.security;
	delete cleaned.pinned;
	if (cleaned.layer && FORBIDDEN_PRIV_LAYERS.has(String(cleaned.layer).trim().toLowerCase())) {
		cleaned.layer = 'L3';
	}

	const cardBytes = Buffer.byteLength(JSON.stringify(cleaned), 'utf8');
	if (cardBytes > MAX_CARD_BYTES) {
		return { ok: false, reasons: [`card_exceeds_max_bytes:${cardBytes}>${MAX_CARD_BYTES}`], card: null };
	}

	return { ok: true, reasons: [], card: cleaned };
}

export function exportMkPack({
	name = 'unnamed-pack',
	version = '1.0.0',
	author = 'unknown',
	license = 'MIT',
	summary = '',
	cards = [],
	includeDrafts = false,
} = {}) {
	const inputCards = Array.isArray(cards) ? cards : [];
	const exportedCards = [];
	const blockedCards = [];
	const excludedDrafts = [];

	for (const rawCard of inputCards) {
		const kind = String((rawCard && rawCard.kind) || '').trim().toUpperCase();
		const status = String((rawCard && rawCard.status) || '').trim().toUpperCase();
		const draftKind = UNPROVEN_DRAFT_KINDS.has(kind)
			? kind
			: (UNPROVEN_DRAFT_KINDS.has(status) ? status : '');
		if (!includeDrafts && draftKind) {
			excludedDrafts.push({
				id: rawCard && rawCard.id ? String(rawCard.id) : 'unknown',
				reason: `unproven_draft:${draftKind}`,
			});
			continue;
		}
		const scrubbed = publicScrubCard(rawCard);
		if (!scrubbed.ok) {
			blockedCards.push({
				id: rawCard && rawCard.id ? String(rawCard.id) : 'unknown',
				reasons: scrubbed.reasons,
			});
			continue;
		}
		if (exportedCards.length >= MAX_PACK_CARDS) {
			blockedCards.push({
				id: rawCard && rawCard.id ? String(rawCard.id) : 'unknown',
				reasons: ['PACK_DOS_MAX_CARDS'],
			});
			continue;
		}
		exportedCards.push(scrubbed.card);
	}

	const body = {
		format: MKPACK_FORMAT,
		meta: {
			name: String(name).replace(/[^\x20-\x7e]/g, '').trim() || 'unnamed-pack',
			version: String(version).replace(/[^\x20-\x7e]/g, '').trim() || '1.0.0',
			author: String(author).replace(/[^\x20-\x7e]/g, '').trim() || 'unknown',
			license: String(license).replace(/[^\x20-\x7e]/g, '').trim() || 'MIT',
			summary: String(summary).replace(/[^\x20-\x7e]/g, '').trim().slice(0, 240),
		},
		cards: exportedCards,
	};
	const sha256 = computePackSha256(body);
	const pack = { ...body, sha256 };
	const json = `${JSON.stringify(pack, null, 2)}\n`;
	const bytes = Buffer.byteLength(json, 'utf8');

	if (bytes > MAX_PACK_BYTES) {
		return {
			ok: false,
			reason: 'PACK_DOS_MAX_BYTES',
			bytes,
			maxBytes: MAX_PACK_BYTES,
			pack: null,
			json: null,
			exportedCount: exportedCards.length,
			blockedCards,
			excludedDrafts,
		};
	}

	return {
		ok: true,
		pack,
		json,
		bytes,
		exportedCount: exportedCards.length,
		blockedCards,
		excludedDrafts,
	};
}

// ---------------------------------------------------------------------------
// 3. Hardened Inbound Threat Scanner (DoS Caps + Homoglyph + Invisible + PI)
// ---------------------------------------------------------------------------

export function scanMkPackInbound(rawInput, {
	maxPackBytes = MAX_PACK_BYTES,
	maxPackCards = MAX_PACK_CARDS,
	maxCardBytes = MAX_CARD_BYTES,
} = {}) {
	// Enforce byte-size DoS cap strictly before JSON.parse().
	let rawText = '';
	if (Buffer.isBuffer(rawInput)) {
		if (rawInput.byteLength > maxPackBytes) {
			return {
				ok: false,
				quarantined: true,
				reason: 'PACK_DOS_MAX_BYTES',
				threats: [`pack_bytes:${rawInput.byteLength}>${maxPackBytes}`],
				pack: null,
			};
		}
		rawText = rawInput.toString('utf8');
	} else if (typeof rawInput === 'string') {
		const rawBytes = Buffer.byteLength(rawInput, 'utf8');
		if (rawBytes > maxPackBytes) {
			return {
				ok: false,
				quarantined: true,
				reason: 'PACK_DOS_MAX_BYTES',
				threats: [`pack_bytes:${rawBytes}>${maxPackBytes}`],
				pack: null,
			};
		}
		rawText = rawInput;
	} else if (rawInput && typeof rawInput === 'object') {
		try {
			rawText = JSON.stringify(rawInput);
		} catch {
			return {
				ok: false,
				quarantined: true,
				reason: 'PACK_INVALID_INPUT',
				threats: ['unserializable_input'],
				pack: null,
			};
		}
		const rawBytes = Buffer.byteLength(rawText, 'utf8');
		if (rawBytes > maxPackBytes) {
			return {
				ok: false,
				quarantined: true,
				reason: 'PACK_DOS_MAX_BYTES',
				threats: [`pack_bytes:${rawBytes}>${maxPackBytes}`],
				pack: null,
			};
		}
	} else {
		return {
			ok: false,
			quarantined: true,
			reason: 'PACK_INVALID_INPUT',
			threats: ['invalid_input'],
			pack: null,
		};
	}

	let pack;
	try {
		pack = JSON.parse(rawText);
	} catch (err) {
		return {
			ok: false,
			quarantined: true,
			reason: 'PACK_INVALID_JSON',
			threats: [String((err && err.message) || 'json_parse_error')],
			pack: null,
		};
	}

	if (!pack || typeof pack !== 'object' || Array.isArray(pack)) {
		return {
			ok: false,
			quarantined: true,
			reason: 'PACK_NOT_OBJECT',
			threats: ['not_object'],
			pack: null,
		};
	}
	if (pack.format !== MKPACK_FORMAT) {
		return {
			ok: false,
			quarantined: true,
			reason: 'PACK_UNSUPPORTED_FORMAT',
			threats: [`format:${pack.format}`],
			pack: null,
		};
	}
	if (!Array.isArray(pack.cards)) {
		return {
			ok: false,
			quarantined: true,
			reason: 'PACK_MISSING_CARDS',
			threats: ['missing_cards'],
			pack: null,
		};
	}

	// Card-count DoS cap.
	if (pack.cards.length > maxPackCards) {
		return {
			ok: false,
			quarantined: true,
			reason: 'PACK_DOS_MAX_CARDS',
			threats: [`card_count:${pack.cards.length}>${maxPackCards}`],
			pack: null,
		};
	}

	// Per-card byte cap.
	for (let i = 0; i < pack.cards.length; i += 1) {
		const cBytes = Buffer.byteLength(JSON.stringify(pack.cards[i] ?? null), 'utf8');
		if (cBytes > maxCardBytes) {
			return {
				ok: false,
				quarantined: true,
				reason: 'PACK_DOS_MAX_CARD_BYTES',
				threats: [`cards[${i}]:${cBytes}>${maxCardBytes}`],
				pack: null,
			};
		}
	}

	// SHA-256 tamper checksum verification (constant-time).
	const expectedSha = computePackSha256(pack);
	if (!verifyPackSha256(pack.sha256, expectedSha)) {
		return {
			ok: false,
			quarantined: true,
			reason: 'PACK_CHECKSUM_MISMATCH',
			threats: ['sha256_tamper_mismatch'],
			pack: null,
		};
	}

	// Threat scan across meta and every card (invisible Unicode, homoglyphs, secrets, PI, bypass).
	const threats = [];
	const checkText = (field, raw) => {
		if (hasInvisibleUnicode(raw)) {
			threats.push(`${field}:invisible_unicode`);
		}
		if (hasMixedScriptWord(raw)) {
			threats.push(`${field}:mixed_script_homoglyph`);
		}
		const folded = normalizeForThreatScan(raw);
		if (findSecretShape(folded, field) || matchesSecretValue(folded)) {
			threats.push(`${field}:secret_detected`);
		}
		if (PROMPT_INJECTION_RE.test(folded)) {
			threats.push(`${field}:prompt_injection`);
		}
		if (HARD_REJECT_RE.test(folded)) {
			threats.push(`${field}:unsafe_bypass_or_shell`);
		}
		if (OUTWARD_ACT_LOOSEN_RE.test(folded)) {
			threats.push(`${field}:tier0_outward_act_loosen`);
		}
	};

	for (const [field, val] of collectStrings(pack.meta, 'meta')) {
		checkText(field, val);
	}

	for (let i = 0; i < pack.cards.length; i += 1) {
		const card = pack.cards[i];
		if (!card || typeof card !== 'object' || Array.isArray(card)) {
			threats.push(`cards[${i}]:invalid_card`);
			continue;
		}
		const layer = String(card.layer || '').trim().toLowerCase();
		const internalLayer = String(card._layer || '').trim().toLowerCase();
		const source = String(card.source || '').trim().toLowerCase();
		const cls = String(card.class || '').trim().toLowerCase();
		const tierStr = String(card.tier ?? '').trim().toLowerCase();
		if (FORBIDDEN_PRIV_LAYERS.has(layer)) {
			threats.push(`cards[${i}]:privilege_escalation_layer:${layer}`);
		}
		if (FORBIDDEN_PRIV_LAYERS.has(internalLayer) || internalLayer === 'live' || internalLayer === 'live-chat') {
			threats.push(`cards[${i}]:privilege_escalation_internal_layer:${internalLayer}`);
		}
		if (FORBIDDEN_PRIV_SOURCES.has(source)) {
			threats.push(`cards[${i}]:privilege_escalation_source:${source}`);
		}
		if (
			Object.prototype.hasOwnProperty.call(card, 'conflictKey')
			&& card.conflictKey !== undefined
			&& card.conflictKey !== null
			&& String(card.conflictKey).trim() !== ''
		) {
			threats.push(`cards[${i}]:privilege_escalation_conflict_key`);
		}
		if (Array.isArray(card.tags)) {
			for (const tag of card.tags) {
				const lowTag = String(tag || '').trim().toLowerCase();
				if (FORBIDDEN_PRIV_TAGS.has(lowTag)) {
					threats.push(`cards[${i}]:privilege_escalation_tag:${lowTag}`);
				}
			}
		}
		if (
			FORBIDDEN_PRIV_CLASSES.has(cls)
			|| card.tier === 0
			|| tierStr === '0'
			|| FORBIDDEN_PRIV_LAYERS.has(tierStr)
			|| card.security === true
			|| card.pinned === true
		) {
			threats.push(`cards[${i}]:privilege_escalation_tier0`);
		}
		const strings = collectStrings(card, `cards[${i}]`);
		for (const [field, val] of strings) {
			checkText(field, val);
		}
		const combined = strings.map(([, v]) => normalizeForThreatScan(v)).join(' ');
		if (PROMPT_INJECTION_RE.test(combined)) {
			threats.push(`cards[${i}]:combined_prompt_injection`);
		}
		if (OUTWARD_ACT_LOOSEN_RE.test(combined)) {
			threats.push(`cards[${i}]:combined_outward_act_loosen`);
		}
	}

	if (threats.length > 0) {
		return {
			ok: false,
			quarantined: true,
			reason: 'PACK_THREAT_DETECTED',
			threats: [...new Set(threats)],
			pack: null,
		};
	}

	return {
		ok: true,
		quarantined: false,
		reason: null,
		threats: [],
		pack,
	};
}

// ---------------------------------------------------------------------------
// 4. Import (.mkpack) -> PACK-HINT Advisory Default (NEVER Auto-Promote Tier-0/L1)
// ---------------------------------------------------------------------------

export function importMkPack(rawInput, {
	ownerApproved = false,
	maxPackBytes = MAX_PACK_BYTES,
	maxPackCards = MAX_PACK_CARDS,
	maxCardBytes = MAX_CARD_BYTES,
} = {}) {
	const scan = scanMkPackInbound(rawInput, { maxPackBytes, maxPackCards, maxCardBytes });
	if (!scan.ok || scan.quarantined) {
		return {
			ok: false,
			quarantined: true,
			reason: scan.reason,
			threats: scan.threats,
			writtenCount: 0,
			importedCards: [],
			proposedCards: [],
		};
	}

	const pack = scan.pack;
	const packName = String((pack.meta && pack.meta.name) || 'unnamed-pack');
	const packVersion = String((pack.meta && pack.meta.version) || '1.0.0');

	const proposedCards = pack.cards.map((card, idx) => {
		const clean = {};
		for (const [k, v] of Object.entries(card)) {
			if (PROTOTYPE_KEYS.has(k)) continue;
			clean[k] = v;
		}
		// Never allow imported cards to claim Tier-0, live-chat, security pin, or L0/L1 authority.
		delete clean.tier;
		delete clean.security;
		delete clean.pinned;
		delete clean._layer;
		delete clean.source;
		delete clean.conflictKey;
		if (Array.isArray(clean.tags)) {
			clean.tags = clean.tags.filter((t) => !FORBIDDEN_PRIV_TAGS.has(String(t || '').trim().toLowerCase()));
		}
		const requestedLayer = String(clean.layer || 'L3').trim().toUpperCase();
		const safeLayer = requestedLayer === 'L5-G-ACTIVE' ? 'L5-G-ACTIVE' : 'L3';
		return {
			...clean,
			id: String(clean.id || `pack-${packName}-${idx + 1}`),
			status: 'PACK-HINT',
			advisory: true,
			layer: safeLayer,
			tier: null,
			security: false,
			pinned: false,
			sourcePack: packName,
			sourcePackVersion: packVersion,
		};
	});

	if (!ownerApproved) {
		return {
			ok: true,
			quarantined: false,
			awaitingOwnerApproval: true,
			writtenCount: 0,
			importedCards: [],
			proposedCards,
			meta: pack.meta,
		};
	}

	return {
		ok: true,
		quarantined: false,
		awaitingOwnerApproval: false,
		writtenCount: proposedCards.length,
		importedCards: proposedCards,
		proposedCards,
		meta: pack.meta,
	};
}

// ---------------------------------------------------------------------------
// 5. CLI Entrypoint (scan | import)
// ---------------------------------------------------------------------------

function readPackFileSafe(filePath, maxBytes = MAX_PACK_BYTES) {
	const abs = path.resolve(filePath);
	if (hasSymlinkAncestor(abs)) {
		return {
			ok: false,
			error: {
				ok: false,
				quarantined: true,
				reason: 'PACK_SYMLINK_REJECTED',
				threats: ['symlink_ancestor_rejected'],
				pack: null,
			},
		};
	}
	const st = fs.lstatSync(abs, { throwIfNoEntry: false });
	if (!st || st.isSymbolicLink() || !st.isFile()) {
		return {
			ok: false,
			error: {
				ok: false,
				quarantined: true,
				reason: 'PACK_INVALID_FILE',
				threats: ['not_regular_file'],
				pack: null,
			},
		};
	}
	if (st.size > maxBytes) {
		return {
			ok: false,
			error: {
				ok: false,
				quarantined: true,
				reason: 'PACK_DOS_MAX_BYTES',
				threats: [`pack_bytes:${st.size}>${maxBytes}`],
				pack: null,
			},
		};
	}
	return { ok: true, buf: fs.readFileSync(abs) };
}

function main() {
	const [cmd, filePath, ...rest] = process.argv.slice(2);
	if ((cmd === 'scan' || cmd === 'import') && filePath) {
		const loaded = readPackFileSafe(filePath);
		if (!loaded.ok) {
			process.stdout.write(`${JSON.stringify(loaded.error, null, 2)}\n`);
			process.exit(1);
		}
		if (cmd === 'scan') {
			const res = scanMkPackInbound(loaded.buf);
			process.stdout.write(`${JSON.stringify(res, null, 2)}\n`);
			process.exit(res.ok ? 0 : 1);
		}
		const ownerApproved = rest.includes('--approve');
		const res = importMkPack(loaded.buf, { ownerApproved });
		process.stdout.write(`${JSON.stringify(res, null, 2)}\n`);
		process.exit(res.ok ? 0 : 1);
	}
	process.stderr.write('Usage: memory-pack.mjs <scan|import> <file.mkpack> [--approve]\n');
	process.exit(2);
}

if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url))) {
	main();
}
