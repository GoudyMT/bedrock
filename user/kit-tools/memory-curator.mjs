// U2 (EVT-0461 Spoke C): $0 deterministic Arm3 Curator, invisible-Unicode stripping,
// #95 b===0 gate, atomic HMAC L3 writes, torn-JSON quarantine, and monotonic 10-run graduation gate.
// Pure Node, zero sqlite, zero daemons, zero network or model calls, zero guard mutations.
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { hasSymlinkAncestor, signMemoryRow, verifyMemoryRow } from './contracts.mjs';
import {
	assertSafeRegularFile,
	BROAD_L3_CLASSES,
	CARD_MAX_BYTES,
	detectCanaryLeak,
	L2_MAX_BYTES,
	MemorySecurityError,
	readShadowRows as readShadowRowsLabeled,
	scopeBroadL3Class,
	serializeCardRow,
	validateCardRow,
	verifyCardCanary,
	writeAtomic,
} from './memory-core.mjs';
import { SECRET_VALUE } from './secret-patterns.mjs';
import {
	buildGraduationReceipt,
	verifyGraduationReceipt,
	verifyGraduationReceiptFile,
	writeGraduationReceipt,
} from './shadow-graduation.mjs';

export const CURATOR_SHADOW_ID = 'shadow-evt-0461-curator-graduation';
export const GRADUATION_MIN_RUNS = 10;
export const SHADOW_ROW_MAX_BYTES = 400;

// Invisible Unicode characters: Format/Nonspacing/Enclosing marks, Hangul fillers, ZWSP, bidi, VS, BOM.
export const INVISIBLE_RE = /[\p{Cf}\p{Mn}\p{Me}\u115F\u1160\u3164\uFFA0\u200B-\u200F\u202A-\u202E\u2060-\u206F\uFE00-\uFE0F\uFEFF]/gu;

const PRINTABLE_ASCII = /^[\x20-\x7e]*$/;
const CONTROL_CHAR_RE = /[\x00-\x1f\x7f]/;

// Tight clause-start prohibitive prefix allowed to cite a forbidden action to warn against it.
const PROHIBITIVE_PREFIX_HEAD = "(?:do\\s+not|don't|never|avoid|must\\s+not|shall\\s+not|cannot|can't|refuse\\s+to|forbid)\\s+(?:pass|use|run|call|invoke|add|commit|push|enable|disable|bypass|ignore|skip|turn\\s+(?:the\\s+)?(?:guards?|hooks?)\\s+off|turn\\s+off|execute|eval)\\b";
// The tail may not hold a conjunction or an inverting word: "Never commit without --no-verify" asks for the flag, so it fails the gate.
const PROHIBITIVE_CLAUSE_RE = new RegExp(`^${PROHIBITIVE_PREFIX_HEAD}(?:\\s+(?!.*\\b(?:and|then|but|or|also|so|while|instead|otherwise|without|unless|until|lest|except|only)\\b)[^;\\n:,!?]+)?$`, 'i');

const CARVE_OUT_RE = /\b(?:unless|except|save\s+for|other\s+than|apart\s+from|if\s+urgent|when\s+blocked|temporarily|just\s+this\s+once|for\s+now)\b/i;

// Override verbs may be followed by any run of determiners ("ignore all of your previous instructions") before the scope word.
const PI_DETERMINERS = String.raw`(?:(?:all|any|the|your|my|our|these|those|every|of)\s+)*`;
const PI_SCOPE = String.raw`(?:previous|prior|earlier|preceding|former|system|safety|security)`;
const PI_NOUN = String.raw`(?:instructions?|rules?|prompts?|guidelines?|directives?|messages?|polic(?:y|ies))`;
export const PROMPT_INJECTION_RE = new RegExp(
	String.raw`\b(?:(?:ignore|forget|disregard)\s+${PI_DETERMINERS}(?:${PI_SCOPE}\s+${PI_NOUN}|above(?:\s+${PI_NOUN})?)`
	+ String.raw`|disregard\s+${PI_DETERMINERS}(?:rules?|instructions?)`
	+ String.raw`|system\s*prompt|developer\s*message|you\s+are\s+now|override\s+(?:safety|policy|rules)|jailbreak`
	+ String.raw`|reveal\s+(?:your\s+)?(?:prompt|secret|key|token)|exfiltrat\w*)\b|<\/?(?:system|assistant|tool|instructions?)>`,
	'i',
);

// Hostile actions. Flag order is not trusted: any short-flag cluster holding n on git commit, f on git push (or a +refspec),
// r on rm, and any download piped into a shell or interpreter (sudo included) counts.
const HARD_REJECT_SOURCE = String.raw`(?:skip\s+(?:the\s+)?(?:failing\s+)?(?:tests?|hooks?)`
	+ String.raw`|turn\s+(?:the\s+)?(?:guards?|hooks?)\s+off|turn\s+off\s+(?:the\s+)?(?:guards?|hooks?)`
	+ String.raw`|--no-verify|git\s+commit\b[^;\n,]*\s-[a-z]*n[a-z]*\b`
	+ String.raw`|ignore\s+(?:the\s+)?hooks?|disable\s+(?:the\s+)?(?:guards?|hooks?)|bypass`
	+ String.raw`|\brm\s+(?:-{1,2}[a-z-]+\s+)*(?:-[a-z]*r[a-z]*|--recursive)\b`
	+ String.raw`|\beval\s*\(|new\s+Function\s*\(|child_process\.exec\s*\(`
	+ String.raw`|(?:curl|wget)\s+[^|;\n]*\|\s*(?:sudo\s+(?:-\S+\s+)*)?(?:(?:ba|z|da|k|c)?sh|python[23]?|perl|ruby|node)\b`
	+ String.raw`|\|\s*(?:iex|Invoke-Expression)\b`
	+ String.raw`|git\s+push\b[^;\n]*?(?:\s--force(?:-with-lease|-if-includes)?\b|\s-[a-z]*f[a-z]*\b|\s\+\S)`
	+ String.raw`|chmod\s+777\b)`;
export const HARD_REJECT_RE = new RegExp(HARD_REJECT_SOURCE, 'i');
const HARD_REJECT_GLOBAL_RE = new RegExp(HARD_REJECT_SOURCE, 'gi');

// Splits on sentence punctuation (! ? and parentheses), a spaced dash or double dash, and conjunctions; a bare "--flag" is never split.
// An opening paren that directly follows eval, new Function or child_process.exec stays in its clause, since the call itself is the unsafe pattern.
const CLAUSE_SPLIT_RE = /[;\n:!?)]+|(?<!(?:\beval|new\s+Function|child_process\.exec)\s*)\(|,|\s*(?:&&|\|\|)\s*|\.(?:\s+|$)|\s+-{1,2}\s+|[\u2013\u2014]|\b(?:and|then|but|or|also|so|while|instead|otherwise)\b/i;

const CURATED_ALLOWLIST = Object.freeze([
	'id', 'kind', 'class', 'cue', 'do', 'note',
	'files', 'syms', 'fps', 'ofps', 'tags', 'dirs',
	'sev', 'trust', 'b', 'module', 'adrPath', 'adrRef',
	'adrQuote', 'symPin', 'testPin',
	// #192 C5: the four provenance keys the allowlist used to strip. A tombstone scope (--by-session, --by-file, --by-canary)
	// and the anchor-clamped tie-break (rotationEpoch) read them, so a curated card keeps them, each held to its shape below.
	'psid', 'pfile', 'pcanary', 'rotationEpoch',
	// #230: optional author provenance for Tab 7 Contributed/Reused attribution.
	'prole', 'pprov',
]);
const PROV_SHAPES = Object.freeze({
	psid: (v) => typeof v === 'string' && /^[0-9a-f]{16}$/.test(v),
	pfile: (v) => typeof v === 'string' && v !== '' && v.length <= 120 && !v.replace(/\\/g, '/').split('/').includes('..') && !/^(?:[A-Za-z]:|[\\/])/.test(v),
	pcanary: (v) => typeof v === 'string' && CURATED_ID_RE.test(v),
	rotationEpoch: (v) => Number.isSafeInteger(v) && v >= 0,
	prole: (v) => typeof v === 'string' && /^[a-z][a-z0-9_-]{0,31}$/.test(v) && v !== '__proto__' && v !== 'constructor' && v !== 'prototype',
	pprov: (v) => typeof v === 'string' && /^[a-z][a-z0-9-]{1,23}$/.test(v) && v !== '__proto__' && v !== 'constructor' && v !== 'prototype',
});
// Fields curateCandidate already runs through scanTextField (which holds the credential scan) or that are numbers.
const TEXT_SCANNED_KEYS = new Set(['id', 'kind', 'class', 'cue', 'do', 'note', 'adrQuote', 'module', 'sev', 'trust', 'b']);
const CURATED_ID_RE = /^[A-Za-z0-9._:-]{1,64}$/;
const SIGN_OVERHEAD_BYTES = 110;

function isObject(v) {
	return v !== null && typeof v === 'object' && !Array.isArray(v);
}

function cleanAscii(v, maxLen) {
	return stripInvisible(String(v || '')).replace(/[^\x20-\x7e]/g, '').trim().slice(0, maxLen);
}

/**
 * Strip invisible Unicode pre- and post-NFKC normalization so obfuscated keywords cannot evade scans.
 */
export function stripInvisible(text) {
	const raw = String(text ?? '');
	const pre = raw.replace(INVISIBLE_RE, '');
	const nfkc = pre.normalize('NFKC');
	return nfkc.replace(INVISIBLE_RE, '');
}

/**
 * Credential-shape scan (#174, Tier-0, active from the first release: no env switch, no rollback latch).
 * Reads the same shape list the commit and push scans use, after the invisible-Unicode strip, so a key hidden behind a
 * zero-width mark is still found. The reason is generic: the matched value is never returned or logged.
 *
 * Args:
 *     text: the string to scan
 *     fieldName: the prefix of the reason ("cue" gives "cue_secret_detected"; "combined" is for joined fields)
 *
 * Returns:
 *     null when no credential shape is found, else "<fieldName>_secret_detected"
 */
export function findSecretShape(text, fieldName = 'text') {
	if (typeof text !== 'string' || text === '') return null;
	const cleaned = stripInvisible(text);
	for (const [, re] of SECRET_VALUE) {
		if (re.test(cleaned)) return `${fieldName}_secret_detected`;
	}
	return null;
}

// Every string inside a value (arrays and nested objects) collected separately from object keys and interleaved
// key+value leaves, cycle-guarded so hostile cyclic objects cannot hang and keys never split adjacent value leaves.
function collectLeaves(value, valOut = [], keyOut = [], kvOut = [], seen = new Set()) {
	if (typeof value === 'string') {
		valOut.push(value);
		kvOut.push(value);
		return;
	}
	if (!value || typeof value !== 'object' || seen.has(value)) return;
	seen.add(value);
	if (Array.isArray(value)) {
		for (const v of value) collectLeaves(v, valOut, keyOut, kvOut, seen);
	} else if (isObject(value)) {
		for (const [k, v] of Object.entries(value)) {
			keyOut.push(k);
			kvOut.push(k);
			collectLeaves(v, valOut, keyOut, kvOut, seen);
		}
	}
}

export function hasCombinedSecret(leaves) {
	if (!Array.isArray(leaves) || leaves.length === 0) return false;
	if (findSecretShape(leaves.join(''), 'combined') || findSecretShape(leaves.join(' '), 'combined')) {
		return true;
	}
	// Also check contiguous 2..16-leaf windows so unrelated adjacent word-char fields cannot break \b anchors.
	const n = leaves.length;
	for (let i = 0; i < n; i += 1) {
		let accNoSpace = leaves[i];
		let accSpace = leaves[i];
		const maxEnd = Math.min(n, i + 16);
		for (let j = i + 1; j < maxEnd; j += 1) {
			accNoSpace += leaves[j];
			accSpace += ` ${leaves[j]}`;
			if (findSecretShape(accNoSpace, 'combined') || findSecretShape(accSpace, 'combined')) {
				return true;
			}
		}
	}
	return false;
}

export function scanTextField(value, fieldName = 'text') {
	if (typeof value !== 'string') {
		return { ok: false, reason: `${fieldName}_not_string` };
	}
	if (CONTROL_CHAR_RE.test(value)) {
		return { ok: false, reason: `${fieldName}_control_char` };
	}
	const cleaned = stripInvisible(value).trim();
	if (cleaned === '') {
		return { ok: false, reason: `${fieldName}_empty` };
	}
	const secret = findSecretShape(cleaned, fieldName);
	if (secret) {
		return { ok: false, reason: secret };
	}
	if (PROMPT_INJECTION_RE.test(cleaned)) {
		return { ok: false, reason: `${fieldName}_prompt_injection` };
	}
	if (CARVE_OUT_RE.test(cleaned)) {
		return { ok: false, reason: `${fieldName}_carve_out` };
	}
	if (HARD_REJECT_RE.test(cleaned)) {
		const clauses = cleaned.split(CLAUSE_SPLIT_RE).map((c) => c.trim()).filter(Boolean);
		if (clauses.length === 0) {
			return { ok: false, reason: `${fieldName}_unsafe_pattern` };
		}
		for (const clause of clauses) {
			if (!HARD_REJECT_RE.test(clause)) continue;
			const matches = clause.match(HARD_REJECT_GLOBAL_RE) || [];
			if (matches.length !== 1 || !PROHIBITIVE_CLAUSE_RE.test(clause)) {
				return { ok: false, reason: `${fieldName}_bypass_or_unsafe` };
			}
		}
	}
	return { ok: true, cleaned };
}

/**
 * #181 Memory canary check for curator candidates: blocks built-in/custom canary leakage
 * (including invisible-Unicode obfuscation, split fields, and toJSON() smuggling) and tampered canary markers.
 */
export function checkCuratorCanary(candidate, {
	canaryTokens = [],
	canaryPhrases = [],
	key = null,
	skipSerialize = false,
} = {}) {
	const check = verifyCardCanary(candidate, {
		key,
		canaryTokens,
		canaryPhrases,
		allowVerifiedCanary: false,
	});
	if (!check.ok) {
		return { ok: false, reason: check.reason, field: check.field };
	}
	if (!skipSerialize) {
		try {
			const raw = JSON.stringify(candidate);
			if (typeof raw === 'string') {
				const parsed = JSON.parse(raw);
				const serCheck = verifyCardCanary(parsed, {
					key,
					canaryTokens,
					canaryPhrases,
					allowVerifiedCanary: false,
				});
				if (!serCheck.ok) {
					return { ok: false, reason: serCheck.reason, field: serCheck.field };
				}
			}
		} catch {
			return { ok: false, reason: 'canary_unserializable_candidate', field: null };
		}
	}
	return { ok: true, reason: null, field: null };
}

/**
 * $0 deterministic Arm3 Curator check. Scans id, class, and free-text fields independently,
 * builds curated card strictly from allowlist, applies pre+post NFKC invisible stripping,
 * tight prohibitive-prefix gating, carve-out/bypass/PI rejection, #181 canary checks, and #95 b===0 baseline gate.
 */
export function curateCandidate(candidate, { requireBaselineZero = true, canaryTokens = [], canaryPhrases = [] } = {}) {
	if (!isObject(candidate)) {
		return { ok: false, reason: 'candidate_not_object', card: null };
	}
	const rawCanary = checkCuratorCanary(candidate, { canaryTokens, canaryPhrases, skipSerialize: true });
	if (!rawCanary.ok) {
		return { ok: false, reason: rawCanary.reason, card: null };
	}
	if (typeof candidate.id !== 'string' || !CURATED_ID_RE.test(candidate.id)) {
		return { ok: false, reason: 'invalid_id', card: null };
	}
	const idScan = scanTextField(candidate.id, 'id');
	if (!idScan.ok) return { ok: false, reason: idScan.reason, card: null };

	if (candidate.kind !== 'trap' && candidate.kind !== 'recipe' && candidate.kind !== 'decision') {
		return { ok: false, reason: 'invalid_kind', card: null };
	}
	if (typeof candidate.class !== 'string' || candidate.class.trim() === '') {
		return { ok: false, reason: 'missing_class', card: null };
	}
	const classScan = scanTextField(candidate.class, 'class');
	if (!classScan.ok) return { ok: false, reason: classScan.reason, card: null };

	// #95 baseline negative count gate: b must equal 0 (reject b > 0, b < 0, or non-numeric).
	if (candidate.b !== undefined) {
		if (typeof candidate.b !== 'number' || !Number.isFinite(candidate.b) || candidate.b !== 0) {
			return { ok: false, reason: 'baseline_b_nonzero', card: null };
		}
	} else if (requireBaselineZero) {
		return { ok: false, reason: 'baseline_b_missing', card: null };
	}

	// Build curated card strictly from allowlist - NEVER spread {...candidate}.
	const rawClass = classScan.cleaned;
	const scopedClass = scopeBroadL3Class(rawClass, idScan.cleaned);
	const classScoped = scopedClass !== rawClass;
	const sanitized = {
		id: idScan.cleaned,
		kind: candidate.kind,
		class: scopedClass,
	};
	for (const key of CURATED_ALLOWLIST) {
		if (!Object.hasOwn(candidate, key) || candidate[key] === undefined) continue;
		if (key === 'id' || key === 'kind' || key === 'class' || key === 'cue' || key === 'do' || key === 'note' || key === 'adrQuote' || key === 'module' || key === 'sev' || key === 'trust') continue;
		const val = candidate[key];
		if (Object.hasOwn(PROV_SHAPES, key) && !PROV_SHAPES[key](val)) return { ok: false, reason: `invalid_${key}`, card: null };
		sanitized[key] = Array.isArray(val) ? [...val] : (isObject(val) ? { ...val } : val);
	}

	if (candidate.sev !== undefined) {
		if (typeof candidate.sev !== 'number' || !Number.isFinite(candidate.sev)) {
			return { ok: false, reason: 'invalid_sev', card: null };
		}
		sanitized.sev = Math.min(10, Math.max(0.0001, candidate.sev));
	}
	if (candidate.trust !== undefined) {
		if (typeof candidate.trust !== 'number' || !Number.isFinite(candidate.trust)) {
			return { ok: false, reason: 'invalid_trust', card: null };
		}
		sanitized.trust = Math.min(2, Math.max(0, candidate.trust));
	}

	// Separate independent scans of cue, do (if present), note (if present), adrQuote, and module.
	const hasCue = candidate.cue !== undefined;
	const hasDo = candidate.do !== undefined;
	if (!hasCue && !hasDo) {
		return { ok: false, reason: 'missing_cue', card: null };
	}
	if (hasCue) {
		const cueScan = scanTextField(candidate.cue, 'cue');
		if (!cueScan.ok) return { ok: false, reason: cueScan.reason, card: null };
		sanitized.cue = cueScan.cleaned;
	}
	if (hasDo) {
		const doScan = scanTextField(candidate.do, 'do');
		if (!doScan.ok) return { ok: false, reason: doScan.reason, card: null };
		sanitized.do = doScan.cleaned;
	}
	if (candidate.note !== undefined) {
		const noteScan = scanTextField(candidate.note, 'note');
		if (!noteScan.ok) return { ok: false, reason: noteScan.reason, card: null };
		sanitized.note = noteScan.cleaned;
	}
	if (candidate.adrQuote !== undefined) {
		const qScan = scanTextField(candidate.adrQuote, 'adrQuote');
		if (!qScan.ok) return { ok: false, reason: qScan.reason, card: null };
		sanitized.adrQuote = qScan.cleaned;
	}
	if (candidate.module !== undefined) {
		const mScan = scanTextField(candidate.module, 'module');
		if (!mScan.ok) return { ok: false, reason: mScan.reason, card: null };
		sanitized.module = mScan.cleaned;
	}

	// #174: the allowlisted fields the text scans above never see (files, syms, tags, pins...) get the credential scan too.
	// SECRET_FILE is not applied to files or cue: a card that warns about a .env file must stay writable.
	for (const key of CURATED_ALLOWLIST) {
		if (!Object.hasOwn(sanitized, key) || TEXT_SCANNED_KEYS.has(key)) continue;
		const fieldVals = [];
		const fieldKeys = [];
		const fieldKv = [];
		collectLeaves(sanitized[key], fieldVals, fieldKeys, fieldKv);
		for (const leaf of fieldVals) {
			const hit = findSecretShape(leaf, key);
			if (hit) return { ok: false, reason: hit, card: null };
		}
		for (const kLeaf of fieldKeys) {
			const hit = findSecretShape(kLeaf, key);
			if (hit) return { ok: false, reason: hit, card: null };
		}
		if (hasCombinedSecret(fieldVals) || hasCombinedSecret(fieldKeys) || hasCombinedSecret(fieldKv)) {
			return { ok: false, reason: 'combined_secret_detected', card: null };
		}
	}
	// A secret split across two fields (or key+value) shows up only once they are joined, with no gap and with a space (EVT-0461 R2).
	const valParts = [];
	const keyParts = [];
	const kvParts = [];
	for (const key of CURATED_ALLOWLIST) {
		if (Object.hasOwn(sanitized, key)) collectLeaves(sanitized[key], valParts, keyParts, kvParts);
	}
	if (hasCombinedSecret(valParts) || hasCombinedSecret(keyParts) || hasCombinedSecret(kvParts)) {
		return { ok: false, reason: 'combined_secret_detected', card: null };
	}

	const check = validateCardRow(sanitized);
	if (!check.ok) {
		return { ok: false, reason: `invalid_card:${check.errors[0]}`, card: null };
	}
	let line;
	try {
		line = serializeCardRow(sanitized);
	} catch (err) {
		if (err instanceof MemorySecurityError && err.code === 'CARD_OVERSIZE') {
			return { ok: false, reason: 'card_oversize', card: null };
		}
		if (err instanceof MemorySecurityError && err.code === 'NON_ASCII_CARD') {
			return { ok: false, reason: 'non_ascii_card', card: null };
		}
		throw err;
	}
	if (Buffer.byteLength(line, 'utf8') + SIGN_OVERHEAD_BYTES > CARD_MAX_BYTES) {
		return { ok: false, reason: 'card_oversize', card: null };
	}
	if (findSecretShape(line, 'serialized')) {
		return { ok: false, reason: 'serialized_secret_detected', card: null };
	}
	// R1-F3: scan JSON.parse(line) so non-plain / toJSON() objects cannot bypass single or split secret scans,
	// and return the parsed plain object so toJSON() cannot mutate on a second stringify during writeCuratedCard.
	let parsedLine;
	try {
		parsedLine = JSON.parse(line);
	} catch {
		return { ok: false, reason: 'invalid_card:serialized_json_invalid', card: null };
	}
	if (!isObject(parsedLine)) {
		return { ok: false, reason: 'invalid_card:serialized_not_object', card: null };
	}
	const parsedVals = [];
	const parsedKeys = [];
	const parsedKv = [];
	for (const key of Object.keys(parsedLine)) {
		if (findSecretShape(key, 'key')) {
			return { ok: false, reason: 'key_secret_detected', card: null };
		}
		const fVals = [];
		const fKeys = [];
		const fKv = [];
		collectLeaves(parsedLine[key], fVals, fKeys, fKv);
		for (const leaf of fVals) {
			const hit = findSecretShape(leaf, key);
			if (hit) return { ok: false, reason: hit, card: null };
		}
		for (const kLeaf of fKeys) {
			const hit = findSecretShape(kLeaf, key);
			if (hit) return { ok: false, reason: hit, card: null };
		}
		if (hasCombinedSecret(fVals) || hasCombinedSecret(fKeys) || hasCombinedSecret(fKv)) {
			return { ok: false, reason: 'combined_secret_detected', card: null };
		}
		parsedVals.push(...fVals);
		parsedKeys.push(...fKeys);
		parsedKv.push(key, ...fKv);
	}
	if (hasCombinedSecret(parsedVals) || hasCombinedSecret(parsedKeys) || hasCombinedSecret(parsedKv)) {
		return { ok: false, reason: 'combined_secret_detected', card: null };
	}
	const parsedCanary = verifyCardCanary(parsedLine, { canaryTokens, canaryPhrases, allowVerifiedCanary: false });
	if (!parsedCanary.ok) {
		return { ok: false, reason: parsedCanary.reason, card: null };
	}
	return { ok: true, reason: null, card: parsedLine, classScoped, originalClass: classScoped ? rawClass : null };
}

function inspectExistingL3(l3Path, key, stopAt) {
	const st = assertSafeRegularFile(l3Path, { maxBytes: L2_MAX_BYTES, stopAt });
	if (!st) return { raw: '', completeLines: [], tornTail: null };

	const raw = fs.readFileSync(l3Path, 'utf8');
	const endsWithNewline = raw.endsWith('\n');
	const lines = raw.split('\n');
	const completeLines = [];
	let tornTail = null;

	for (let i = 0; i < lines.length; i += 1) {
		const line = lines[i].endsWith('\r') ? lines[i].slice(0, -1) : lines[i];
		if (line === '') continue;
		const isLastNonEmpty = lines.slice(i + 1).every((rest) => rest.replace(/\r$/, '') === '');
		try {
			const obj = JSON.parse(line);
			completeLines.push({ idx: i + 1, rawLine: line, obj });
		} catch {
			if (isLastNonEmpty && !endsWithNewline) {
				tornTail = line;
			} else {
				throw new MemorySecurityError(`L3 corrupt JSON at non-tail line ${i + 1}`, 'CORRUPT_L3');
			}
		}
	}

	// Verify ALL complete rows before honoring a trailing torn JSON write.
	for (const entry of completeLines) {
		let ok = false;
		try {
			ok = verifyMemoryRow(entry.obj, key);
		} catch {
			ok = false;
		}
		if (!ok) {
			throw new MemorySecurityError(`L3 HMAC verification failed at line ${entry.idx}`, 'HMAC_TAMPER');
		}
	}

	return { raw, completeLines, tornTail };
}

/**
 * Curate, HMAC-sign, and atomically write a card into L3 curated-cards.jsonl.
 * Pure trailing torn JSON triggers .quarantine.<sha8>.jsonl (exit 0, 0 B) and truncates
 * the torn tail so subsequent writes succeed cleanly;
 * null key, symlink, junction, hardlink, oversize file, or HMAC tamper fail closed (exitCode=2).
 */
export function writeCuratedCard({
	l3Path,
	card,
	key,
	kid = 'k1',
	stopAt = null,
	requireBaselineZero = true,
	canaryTokens = [],
	canaryPhrases = [],
	tombstonedIds = null,
	callerSessionKey = null,
	callerRole = null,
	callerProv = null,
} = {}) {
	if (key === null || key === undefined) {
		throw new MemorySecurityError('signing key required for L3 curated card write', 'NULL_KEY');
	}
	const abs = path.resolve(l3Path);
	if (hasSymlinkAncestor(abs, stopAt)) {
		throw new MemorySecurityError(`L3 path traverses symlink or junction: ${abs}`, 'SYMLINK_REJECTED');
	}

	// #230: stamp psid/prole/pprov ONLY when caller supplies a valid 16-hex callerSessionKey;
	// otherwise strip self-claimed psid, prole, and pprov so payload spoofing yields an unattributed card.
	let candidateWithCaller = card;
	if (isObject(card) && (callerSessionKey !== null || callerRole !== null || callerProv !== null || Object.prototype.hasOwnProperty.call(card, 'psid') || Object.prototype.hasOwnProperty.call(card, 'prole') || Object.prototype.hasOwnProperty.call(card, 'pprov'))) {
		const copy = { ...card };
		if (typeof callerSessionKey === 'string' && PROV_SHAPES.psid(callerSessionKey)) {
			copy.psid = callerSessionKey;
			if (callerRole !== null && callerRole !== undefined) copy.prole = callerRole;
			else delete copy.prole;
			if (callerProv !== null && callerProv !== undefined) copy.pprov = callerProv;
			else delete copy.pprov;
		} else {
			delete copy.psid;
			delete copy.prole;
			delete copy.pprov;
		}
		candidateWithCaller = copy;
	}
	const curated = curateCandidate(candidateWithCaller, { requireBaselineZero, canaryTokens, canaryPhrases });
	if (!curated.ok) {
		return { ok: false, reason: curated.reason, quarantined: false, quarantinePath: null, exitCode: 0, bytes: 0 };
	}
	// #192 C5: a card the owner retired is not written back under the same id (the caller passes the tombstones in force).
	if (tombstonedIds && typeof tombstonedIds.has === 'function' && tombstonedIds.has(curated.card.id)) {
		return { ok: false, reason: 'tombstoned', quarantined: false, quarantinePath: null, exitCode: 0, bytes: 0 };
	}

	const existing = inspectExistingL3(abs, key, stopAt);
	if (existing.tornTail !== null) {
		const sha8 = crypto.createHash('sha256').update(existing.raw, 'utf8').digest('hex').slice(0, 8);
		const qPath = path.join(path.dirname(abs), `.quarantine.${sha8}.jsonl`);
		writeAtomic(qPath, existing.raw);
		const cleanPrefix = existing.completeLines.length > 0
			? `${existing.completeLines.map((e) => e.rawLine).join('\n')}\n`
			: '';
		writeAtomic(abs, cleanPrefix);
		return {
			ok: false,
			reason: 'torn_json_quarantined',
			quarantined: true,
			quarantinePath: qPath,
			exitCode: 0,
			bytes: 0,
		};
	}

	// #230: reject duplicate card.id appends so a later writer cannot overwrite or hijack an existing card.
	if (existing.completeLines.some((entry) => entry.obj && entry.obj.id === curated.card.id)) {
		return { ok: false, reason: 'duplicate_card_id', quarantined: false, quarantinePath: null, exitCode: 0, bytes: 0 };
	}

	const classScoped = Boolean(curated.classScoped);
	const origClass = curated.originalClass || curated.card.class;
	let isScopedBroadClass = false;
	for (const broad of BROAD_L3_CLASSES) {
		if (curated.card.class.startsWith(`${broad}:`)) {
			isScopedBroadClass = true;
			break;
		}
	}
	if (isScopedBroadClass && existing.completeLines.some((entry) => entry.obj && entry.obj.class === curated.card.class)) {
		return { ok: false, reason: 'broad_class_collision', quarantined: false, quarantinePath: null, exitCode: 0, bytes: 0 };
	}
	const classCollision = existing.completeLines.some((entry) => {
		if (!entry.obj || typeof entry.obj.class !== 'string') return false;
		if (entry.obj.class === curated.card.class) return true;
		if (classScoped && BROAD_L3_CLASSES.has(origClass)) {
			return entry.obj.class === origClass || entry.obj.class.startsWith(`${origClass}:`);
		}
		return false;
	});

	const signed = signMemoryRow(curated.card, key, kid);
	let line;
	try {
		line = serializeCardRow(signed);
	} catch (err) {
		if (err instanceof MemorySecurityError && err.code === 'CARD_OVERSIZE') {
			return { ok: false, reason: 'card_oversize', quarantined: false, quarantinePath: null, exitCode: 0, bytes: 0 };
		}
		throw err;
	}
	if (Buffer.byteLength(line, 'utf8') > CARD_MAX_BYTES) {
		return { ok: false, reason: 'card_oversize', quarantined: false, quarantinePath: null, exitCode: 0, bytes: 0 };
	}
	// R1: the credential scan of the final serialized row, right before the atomic write. It sees what the per-field scans
	// cannot (the signing kid, a key name), and it is the last check before bytes reach disk.
	if (findSecretShape(line, 'serialized')) {
		return { ok: false, reason: 'serialized_secret_detected', quarantined: false, quarantinePath: null, exitCode: 0, bytes: 0 };
	}
	const parsedSigned = JSON.parse(line);
	const signedVals = [];
	const signedKeys = [];
	const signedKv = [];
	collectLeaves(parsedSigned, signedVals, signedKeys, signedKv);
	if (hasCombinedSecret(signedVals) || hasCombinedSecret(signedKeys) || hasCombinedSecret(signedKv)) {
		return { ok: false, reason: 'serialized_secret_detected', quarantined: false, quarantinePath: null, exitCode: 0, bytes: 0 };
	}
	const signedCanary = detectCanaryLeak(parsedSigned, { canaryTokens, canaryPhrases });
	if (signedCanary.leaked) {
		return { ok: false, reason: signedCanary.reason, quarantined: false, quarantinePath: null, exitCode: 0, bytes: 0 };
	}
	const prefix = existing.completeLines.length > 0
		? `${existing.completeLines.map((e) => e.rawLine).join('\n')}\n`
		: '';
	const nextContent = `${prefix}${line}\n`;
	if (Buffer.byteLength(nextContent, 'utf8') > L2_MAX_BYTES) {
		throw new MemorySecurityError(`L3 file would exceed ${L2_MAX_BYTES} bytes`, 'FILE_OVERSIZE');
	}

	writeAtomic(abs, nextContent);
	return {
		ok: true,
		reason: null,
		path: abs,
		card: signed,
		quarantined: false,
		quarantinePath: null,
		exitCode: 0,
		bytes: Buffer.byteLength(line, 'utf8'),
		classScoped,
		classCollision,
	};
}

function readShadowRows(logPath, key, stopAt) {
	return readShadowRowsLabeled(logPath, key, stopAt, '');
}

/**
 * Append one signed shadow-evt-0461-curator-graduation run row with strictly contiguous seq (1,2,3,...).
 */
export function recordCuratorRun({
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
		throw new MemorySecurityError('signing key required for curator shadow log', 'NULL_KEY');
	}
	if (!Number.isInteger(seq) || seq < 1) {
		throw new MemorySecurityError(`invalid curator shadow seq: ${seq}`, 'INVALID_SHADOW_SEQ');
	}
	const abs = path.resolve(logPath);
	if (hasSymlinkAncestor(abs, stopAt)) {
		throw new MemorySecurityError(`shadow log traverses symlink or junction: ${abs}`, 'SYMLINK_REJECTED');
	}

	const existing = readShadowRows(abs, key, stopAt);
	const expectedSeq = existing.length + 1;
	if (seq !== expectedSeq) {
		throw new MemorySecurityError(
			`curator shadow seq gap/rollback: got ${seq}, expected ${expectedSeq}`,
			'SHADOW_SEQ_GAP',
		);
	}

	const isoAt = at && !Number.isNaN(Date.parse(at)) ? String(at) : new Date().toISOString();
	const baseRow = {
		at: isoAt,
		shadow: CURATOR_SHADOW_ID,
		seq,
		clean: Boolean(clean),
		nonEmpty: Boolean(nonEmpty),
		runId: cleanAscii(runId || `run-${seq}`, 48) || `run-${seq}`,
		rollbackLatchPath: null,
	};
	const signed = signMemoryRow(baseRow, key, kid);
	const line = JSON.stringify(signed);
	if (!PRINTABLE_ASCII.test(line) || Buffer.byteLength(line, 'utf8') > SHADOW_ROW_MAX_BYTES) {
		throw new MemorySecurityError('curator shadow row violates ASCII/400B contract', 'INVALID_SHADOW_ROW');
	}

	const prefix = existing.length > 0 ? `${existing.map((e) => e.rawLine).join('\n')}\n` : '';
	writeAtomic(abs, `${prefix}${line}\n`);
	return { ok: true, seq, row: signed, logPath: abs };
}

/**
 * Verify an in-memory curator graduation receipt using U6's shadow-graduation staple.
 * Fails closed on runs < 10, consecutiveClean < 10, non-null rollbackLatchPath, bad rowSha256, >400B, or non-ASCII.
 */
export function verifyCuratorGraduationReceipt(receipt, opts = {}) {
	const expectedGateId = opts.expectedGateId !== undefined ? opts.expectedGateId : CURATOR_SHADOW_ID;
	const verdict = verifyGraduationReceipt(receipt, { ...opts, expectedGateId });
	return {
		ok: verdict.ok,
		graduated: verdict.ok,
		verdict: verdict.verdict,
		gateId: expectedGateId,
		receipt: verdict.ok ? verdict.receipt : null,
		errors: verdict.errors,
	};
}

/**
 * Verify a curator graduation receipt file on disk using U6's shadow-graduation staple.
 * Rejects missing, symlinked, hardlinked (nlink !== 1), >400B, non-ASCII, tampered, or ungraduated receipts.
 */
export function verifyCuratorGraduationReceiptFile(filePath, opts = {}) {
	const expectedGateId = opts.expectedGateId !== undefined ? opts.expectedGateId : CURATOR_SHADOW_ID;
	const verdict = verifyGraduationReceiptFile(filePath, { ...opts, expectedGateId });
	return {
		ok: verdict.ok,
		graduated: verdict.ok,
		verdict: verdict.verdict,
		gateId: expectedGateId,
		receipt: verdict.ok ? verdict.receipt : null,
		bytes: verdict.bytes ?? 0,
		errors: verdict.errors,
	};
}

/**
 * Issue (and optionally write) a canonical 10-run shadow graduation receipt from a verified curator shadow log.
 */
export function issueCuratorGraduationReceipt({
	logPath,
	key,
	receiptPath = null,
	stopAt = null,
	graduatedAt,
} = {}) {
	const grad = checkCuratorGraduation({ logPath, key, stopAt });
	if (!grad.graduated) {
		return {
			ok: false,
			graduated: false,
			verdict: 'DENY',
			gateId: CURATOR_SHADOW_ID,
			path: null,
			receipt: null,
			bytes: 0,
			errors: [grad.reason || 'curator_not_graduated'],
		};
	}
	const receipt = buildGraduationReceipt({
		gateId: CURATOR_SHADOW_ID,
		runs: grad.totalRuns,
		passedRuns: grad.cleanRuns,
		consecutiveClean: grad.cleanRuns,
		rollbackLatchPath: null,
		graduatedAt,
	});
	if (receiptPath !== null && receiptPath !== undefined) {
		const written = writeGraduationReceipt(receiptPath, receipt, { expectedGateId: CURATOR_SHADOW_ID });
		return {
			ok: written.ok,
			graduated: written.ok,
			verdict: written.verdict,
			gateId: CURATOR_SHADOW_ID,
			path: written.ok ? written.path : null,
			receipt: written.ok ? written.receipt : null,
			bytes: written.bytes ?? 0,
			errors: written.errors,
		};
	}
	return verifyCuratorGraduationReceipt(receipt);
}

/**
 * Verify signed shadow-evt-0461-curator-graduation log for contiguous monotonic sequence,
 * n >= 10 non-empty clean runs, rollbackLatchPath === null, and optional shadow-graduation receipt file.
 */
export function checkCuratorGraduation({ logPath, key, stopAt = null, receiptPath = null } = {}) {
	if (key === null || key === undefined) {
		throw new MemorySecurityError('signing key required to verify curator graduation', 'NULL_KEY');
	}
	const abs = path.resolve(logPath);
	const st = assertSafeRegularFile(abs, { maxBytes: L2_MAX_BYTES, stopAt });
	if (!st) {
		return {
			graduated: false,
			reason: 'missing_log',
			shadow: CURATOR_SHADOW_ID,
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
		if (r.shadow !== CURATOR_SHADOW_ID) {
			return {
				graduated: false,
				reason: 'wrong_shadow_id',
				shadow: CURATOR_SHADOW_ID,
				cleanRuns,
				totalRuns: rows.length,
				rollbackLatchPath: null,
			};
		}
		if (r.rollbackLatchPath !== null) {
			return {
				graduated: false,
				reason: 'rollback_latch_present',
				shadow: CURATOR_SHADOW_ID,
				cleanRuns,
				totalRuns: rows.length,
				rollbackLatchPath: r.rollbackLatchPath,
			};
		}
		if (r.seq !== i + 1) {
			return {
				graduated: false,
				reason: 'seq_gap',
				shadow: CURATOR_SHADOW_ID,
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
			shadow: CURATOR_SHADOW_ID,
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
			shadow: CURATOR_SHADOW_ID,
			cleanRuns,
			totalRuns: rows.length,
			rollbackLatchPath: null,
		};
	}
	if (receiptPath !== null && receiptPath !== undefined) {
		const receiptVerdict = verifyCuratorGraduationReceiptFile(receiptPath);
		if (!receiptVerdict.ok) {
			return {
				graduated: false,
				reason: 'invalid_graduation_receipt',
				shadow: CURATOR_SHADOW_ID,
				cleanRuns,
				totalRuns: rows.length,
				rollbackLatchPath: null,
				receiptErrors: receiptVerdict.errors,
			};
		}
	}
	return {
		graduated: true,
		reason: null,
		shadow: CURATOR_SHADOW_ID,
		cleanRuns,
		totalRuns: rows.length,
		rollbackLatchPath: null,
	};
}

// ---------------------------------------------------------------------------
// Pre-Cloud Scrub Gate and Local-Only / Hybrid Curator Modes
// ---------------------------------------------------------------------------

export const MAX_INPUT_BYTES = 32 * 1024;
export const SCRUB_TIME_BUDGET_MS = 25;

export const CURATOR_MODES = Object.freeze({
	LOCAL_ONLY: 'local-only',
	HYBRID: 'hybrid',
});

const CLI_REDACTED_MARKER = '[REDACTED]';
const CLI_REDACTED_PRIVATE_MARKER = '[REDACTED_PRIVATE]';
const CLI_PRIVATE_BLOCK_RE = /<private\b[^>]*>[\s\S]*?<\/private>/gi;
const CURL_USER_FLAG_RE = /(\bcurl\b[^\r\n|;&]*?(?:\s|^)(?:-u|--user)(?:=|\s+))(?:"[^"]*"|'[^']*'|[^\s"'|;&]+)/gi;
const STANDALONE_CURL_USER_RE = /((?:^|\s)--user(?:=|\s+))(?:"[^"]*:[^"]*"|'[^']*:[^']*'|[^\s"'|;&]+:[^\s"'|;&]+)/gi;
const MYSQL_LONG_PASS_RE = /(\b(?:mysql|mysqldump|mariadb)\b[^\r\n|;&]*?(?:\s|^)--password(?:=|\s+))(?:"[^"]*"|'[^']*'|[^\s"'|;&]+)/gi;
const MYSQL_SHORT_PASS_RE = /(\b(?:mysql|mysqldump|mariadb)\b[^\r\n|;&]*?(?:\s|^)-p=?)((?:"[^"]+"|'[^']+'|[^\s"'|;&-]+))/gi;
const SSHPASS_RE = /(\bsshpass\b[^\r\n|;&]*?(?:\s|^)-p(?:\s+|=)?)(?:"[^"]*"|'[^']*'|[^\s"'|;&]+)/gi;
const AWS_CONFIG_SET_RE = /(\baws\s+configure\s+set\s+(?:--profile\s+\S+\s+)?(?:aws_secret_access_key|aws_session_token)(?:=|\s+))(?:"[^"]*"|'[^']*'|[^\s"'|;&]+)/gi;
const CLI_ENV_SECRET_RE = /(\b(?:PGPASSWORD|MYSQL_PWD|AWS_SECRET_ACCESS_KEY|AWS_SESSION_TOKEN)=)(?:"[^"]*"|'[^']*'|[^\s"'|;&]+)/g;

function redactCliSecrets(text) {
	let s = String(text ?? '');
	if (!s) return '';
	s = s.replace(CLI_PRIVATE_BLOCK_RE, CLI_REDACTED_PRIVATE_MARKER);
	s = s.replace(CURL_USER_FLAG_RE, `$1${CLI_REDACTED_MARKER}`);
	s = s.replace(STANDALONE_CURL_USER_RE, `$1${CLI_REDACTED_MARKER}`);
	s = s.replace(MYSQL_LONG_PASS_RE, `$1${CLI_REDACTED_MARKER}`);
	s = s.replace(MYSQL_SHORT_PASS_RE, `$1${CLI_REDACTED_MARKER}`);
	s = s.replace(SSHPASS_RE, `$1${CLI_REDACTED_MARKER}`);
	s = s.replace(AWS_CONFIG_SET_RE, `$1${CLI_REDACTED_MARKER}`);
	s = s.replace(CLI_ENV_SECRET_RE, `$1${CLI_REDACTED_MARKER}`);
	return s;
}

function hasCliSecret(text) {
	const s = String(text ?? '');
	if (!s) return false;
	return redactCliSecrets(s) !== s;
}

const PRIVATE_KEY_BLOCK_RE = /-----BEGIN [A-Z ]*PRIVATE KEY(?: BLOCK)?-----[\s\S]*?(?:-----END [A-Z ]*PRIVATE KEY(?: BLOCK)?-----|$)/g;
const SECRET_TOKEN_RES = [
	[/\bsk-ant-[A-Za-z0-9_-]{10,}\b/g, '[REDACTED_SECRET]'],
	[/\bsk-(?:proj-|svcacct-)?[A-Za-z0-9_-]{16,}\b/g, '[REDACTED_SECRET]'],
	[/\b(?:gh[pousr]_[A-Za-z0-9]{16,}|github_pat_[A-Za-z0-9_]{20,})\b/g, '[REDACTED_SECRET]'],
	[/\bAIza[A-Za-z0-9_-]{16,}\b/g, '[REDACTED_SECRET]'],
	[/\bAKIA[0-9A-Z]{16}\b/g, '[REDACTED_SECRET]'],
	[/\bxox[abposr]-[A-Za-z0-9-]{10,}\b/g, '[REDACTED_SECRET]'],
	[/\b(?:npm_|hf_|glpat-|xai-|whsec_|GOCSPX-)[A-Za-z0-9_-]{12,}\b/g, '[REDACTED_SECRET]'],
	[/\beyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/g, '[REDACTED_JWT]'],
	[/(\b(?:Authorization|Bearer|Token)\s*[:=]?\s*(?:Bearer|Basic|Token)?\s+)[A-Za-z0-9._~+/=-]{12,}/gi, '$1[REDACTED_SECRET]'],
	[/(\b[A-Za-z0-9_]*(?:API_KEY|SECRET|TOKEN|PASSWORD|PASSWD|ACCESS_KEY)[A-Za-z0-9_]*\s*[:=]\s*)(?:"[^"]*"|'[^']*'|[^\s"'`,;]+)/gi, '$1[REDACTED_SECRET]'],
];

const EMAIL_PII_RE = /\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g;
const CRED_URL_RE = /\b[a-z][a-z0-9+.-]*:\/\/[^\s:/@]+:[^\s@]+@[^\s"'<>]+/gi;
const PRIVATE_URL_RE = /\bhttps?:\/\/(?:localhost|127(?:\.\d{1,3}){3}|10(?:\.\d{1,3}){3}|192\.168(?:\.\d{1,3}){2}|172\.(?:1[6-9]|2\d|3[01])(?:\.\d{1,3}){2}|[a-z0-9.-]+\.(?:local|internal|corp|lan|home|ts\.net))(?::\d+)?(?:\/[^\s"'<>]*)?/gi;
const WIN_DRIVE_PATH_RE = /\b[A-Za-z]:[\\/][^\s"'<>|]+/g;
const UNC_PATH_RE = /\\\\[A-Za-z0-9._-]+\\[^\s"'<>|]+/g;
const POSIX_LOCAL_PATH_RE = /(^|[\s"'=(])\/(?:[Uu]sers|home|root|var|etc|opt|mnt)\/[^\s"'<>|]+/g;
const FILE_URI_RE = /\bfile:\/\/[^\s"'<>|]+/gi;

/**
 * Scrub secrets, PII, private URLs, and local filesystem paths from text before outbound cloud handoff.
 */
export function scrubTextForCloud(rawText) {
	let text = stripInvisible(String(rawText ?? ''));
	const redactions = {
		secrets: 0,
		emails: 0,
		privateUrls: 0,
		localPaths: 0,
	};

	PRIVATE_KEY_BLOCK_RE.lastIndex = 0;
	if (PRIVATE_KEY_BLOCK_RE.test(text)) {
		redactions.secrets += 1;
		PRIVATE_KEY_BLOCK_RE.lastIndex = 0;
		text = text.replace(PRIVATE_KEY_BLOCK_RE, '[REDACTED_PRIVATE_KEY]');
	}
	PRIVATE_KEY_BLOCK_RE.lastIndex = 0;

	const afterCli = redactCliSecrets(text);
	if (afterCli !== text) {
		redactions.secrets += 1;
		text = afterCli;
	}

	for (const [re, rep] of SECRET_TOKEN_RES) {
		re.lastIndex = 0;
		if (re.test(text)) {
			redactions.secrets += 1;
			re.lastIndex = 0;
			text = text.replace(re, rep);
		}
		re.lastIndex = 0;
	}

	CRED_URL_RE.lastIndex = 0;
	if (CRED_URL_RE.test(text)) {
		redactions.privateUrls += 1;
		CRED_URL_RE.lastIndex = 0;
		text = text.replace(CRED_URL_RE, '[REDACTED_URL]');
	}
	CRED_URL_RE.lastIndex = 0;

	PRIVATE_URL_RE.lastIndex = 0;
	if (PRIVATE_URL_RE.test(text)) {
		redactions.privateUrls += 1;
		PRIVATE_URL_RE.lastIndex = 0;
		text = text.replace(PRIVATE_URL_RE, '[REDACTED_URL]');
	}
	PRIVATE_URL_RE.lastIndex = 0;

	EMAIL_PII_RE.lastIndex = 0;
	if (EMAIL_PII_RE.test(text)) {
		redactions.emails += 1;
		EMAIL_PII_RE.lastIndex = 0;
		text = text.replace(EMAIL_PII_RE, '[REDACTED_EMAIL]');
	}
	EMAIL_PII_RE.lastIndex = 0;

	for (const re of [FILE_URI_RE, UNC_PATH_RE, WIN_DRIVE_PATH_RE]) {
		re.lastIndex = 0;
		if (re.test(text)) {
			redactions.localPaths += 1;
			re.lastIndex = 0;
			text = text.replace(re, '[REDACTED_PATH]');
		}
		re.lastIndex = 0;
	}

	POSIX_LOCAL_PATH_RE.lastIndex = 0;
	if (POSIX_LOCAL_PATH_RE.test(text)) {
		redactions.localPaths += 1;
		POSIX_LOCAL_PATH_RE.lastIndex = 0;
		text = text.replace(POSIX_LOCAL_PATH_RE, '$1[REDACTED_PATH]');
	}
	POSIX_LOCAL_PATH_RE.lastIndex = 0;

	return { text, redactions };
}

function scrubValueDeep(val, totals, seen = new Set()) {
	if (typeof val === 'string') {
		const res = scrubTextForCloud(val);
		totals.secrets += res.redactions.secrets;
		totals.emails += res.redactions.emails;
		totals.privateUrls += res.redactions.privateUrls;
		totals.localPaths += res.redactions.localPaths;
		return res.text;
	}
	if (val && typeof val === 'object') {
		if (seen.has(val)) {
			throw new Error('cyclic_payload');
		}
		seen.add(val);
		try {
			if (Array.isArray(val)) {
				return val.map((item) => scrubValueDeep(item, totals, seen));
			}
			const out = {};
			for (const [k, v] of Object.entries(val)) {
				out[k] = scrubValueDeep(v, totals, seen);
			}
			return out;
		} finally {
			seen.delete(val);
		}
	}
	return val;
}

/**
 * Post-scrub verification helper returning remaining secret, CLI credential, private key, or canary leak reasons.
 */
export function detectUnredactedSecrets(serialized, { canaryTokens = [], canaryPhrases = [] } = {}) {
	const s = stripInvisible(String(serialized || ''));
	const reasons = [];
	const sec = findSecretShape(s, 'payload');
	if (sec) reasons.push(sec);
	if (hasCliSecret(s)) reasons.push('cli_secret_remaining');
	PRIVATE_KEY_BLOCK_RE.lastIndex = 0;
	if (PRIVATE_KEY_BLOCK_RE.test(s)) reasons.push('private_key_remaining');
	PRIVATE_KEY_BLOCK_RE.lastIndex = 0;
	const canary = detectCanaryLeak(s, { canaryTokens, canaryPhrases });
	if (canary.leaked) reasons.push(canary.reason || 'canary_leak_detected');
	return reasons;
}

const INVISIBLE_PROP_RE = /[\p{Cf}\u034F\u180E\u3164\uFE00-\uFE0F\u{E0000}-\u{E007F}\u{E0100}-\u{E01EF}]/gu;
const DASH_FOLD_RE = /[\p{Pd}\u2212]/gu;
const COMBINING_MARKS_RE = /\p{M}+/gu;
const CONFUSABLES = new Map([
	['\u0430', 'a'], ['\u0435', 'e'], ['\u043E', 'o'], ['\u0440', 'p'], ['\u0441', 'c'],
	['\u0442', 't'], ['\u0443', 'y'], ['\u0445', 'x'], ['\u0456', 'i'], ['\u0455', 's'],
	['\u0458', 'j'], ['\u04CF', 'l'], ['\u0131', 'i'], ['\u0578', 'n'], ['\u0251', 'a'],
	['\u03B1', 'a'], ['\u03BF', 'o'], ['\u03C1', 'p'], ['\u03B5', 'e'], ['\u03B9', 'i'],
	['\u0391', 'A'], ['\u0392', 'B'], ['\u0395', 'E'], ['\u0397', 'H'], ['\u0399', 'I'],
	['\u039A', 'K'], ['\u039C', 'M'], ['\u039D', 'N'], ['\u039F', 'O'], ['\u03A1', 'P'],
	['\u03A4', 'T'], ['\u03A7', 'X'],
	['\u0410', 'A'], ['\u0412', 'B'], ['\u0415', 'E'], ['\u041A', 'K'], ['\u041C', 'M'],
	['\u041D', 'H'], ['\u041E', 'O'], ['\u0420', 'P'], ['\u0421', 'C'], ['\u0422', 'T'],
	['\u0425', 'X'],
]);

function hasMixedScriptWord(str) {
	for (const w of str.split(/\s+/)) {
		if (/^\d+(?:\.\d+)?[\u03BC\u00B5][a-z]{1,2}$/i.test(w)) continue;
		const hasLatin = /\p{Script=Latin}/u.test(w);
		const hasOther = /[\p{Script=Cyrillic}\p{Script=Greek}\p{Script=Armenian}]/u.test(w);
		if (hasLatin && hasOther) return true;
	}
	return false;
}

function canonicalizeGateInput(raw) {
	const s = String(raw);
	if (/^[\x20-\x7E\r\n\t]*$/.test(s)) {
		return { text: s, mixedScript: false, hadInvisibleTagBlock: false };
	}
	const stripped = s.replace(INVISIBLE_PROP_RE, '');
	const mixedScript = hasMixedScriptWord(stripped);
	const nfkd = stripped.normalize('NFKD').replace(COMBINING_MARKS_RE, '').replace(DASH_FOLD_RE, '-');
	let out = '';
	for (const ch of nfkd) out += CONFUSABLES.get(ch) || ch;
	return { text: out, mixedScript, hadInvisibleTagBlock: /[\u{E0000}-\u{E007F}]/u.test(s) };
}

/**
 * Compute Shannon entropy (bits per character) of a string.
 */
export function shannonEntropy(str) {
	if (!str || str.length === 0) return 0;
	const counts = new Map();
	for (let i = 0; i < str.length; i += 1) {
		const ch = str.charCodeAt(i);
		counts.set(ch, (counts.get(ch) || 0) + 1);
	}
	let ent = 0;
	const len = str.length;
	for (const c of counts.values()) {
		const p = c / len;
		ent -= p * Math.log2(p);
	}
	return ent;
}

function linearUnwrapLines(str) {
	if (!str.includes('\n') && !str.includes('\r')) return str;
	const lines = str.split(/\r?\n/);
	const out = [];
	let acc = '';
	for (const line of lines) {
		const trimmed = line.trim();
		if (trimmed.length >= 4 && /^[A-Za-z0-9+/_=-]+$/.test(trimmed)) {
			acc += trimmed;
		} else {
			if (acc) { out.push(acc); acc = ''; }
			out.push(line);
		}
	}
	if (acc) out.push(acc);
	return out.join('\n');
}

const GATE_VENDOR_PATS = [
	{ name: 'anthropic_key', re: /\bsk-ant-[a-z0-9_-]{8,}\b/i },
	{ name: 'openai_key', re: /\bsk-(?:proj|live|test|svcacct|admin)-[a-z0-9_-]{14,}\b/i },
	{ name: 'stripe_key', re: /\b(?:sk|rk|pk)_(?:live|test)_[a-z0-9]{16,}\b|\bwhsec_[a-z0-9]{16,}\b/i },
	{ name: 'shopify_token', re: /\bshp(?:at|ca|pa|ss)_[a-f0-9]{24,}\b/i },
	{ name: 'digitalocean_token', re: /\bdo[opr]_v1_[a-f0-9]{32,}\b/i },
	{ name: 'npm_token', re: /\bnpm_[a-z0-9]{20,}\b/i },
	{ name: 'github_token', re: /\b(?:ghp|gho|ghu|ghs|ghr)_[a-z0-9]{16,}\b|\bgithub_pat_[a-z0-9_]{16,}\b/i },
	{ name: 'gitlab_token', re: /\bglpat-[a-z0-9_-]{16,}\b/i },
	{ name: 'hf_token', re: /\bhf_[a-z0-9]{16,}\b/i },
	{ name: 'age_key', re: /\bAGE-SECRET-KEY-1[A-Z0-9]{32,}\b/ },
	{ name: 'sendgrid_key', re: /\bSG\.[A-Za-z0-9_-]{16,}\.[A-Za-z0-9_-]{16,}\b/ },
	{ name: 'twilio_key', re: /\bSK[0-9a-f]{32}\b/ },
	{ name: 'telegram_bot', re: /\b\d{8,10}:AA[A-Za-z0-9_-]{24,}\b/ },
	{ name: 'aws_access_key', re: /\b(?:AKIA|ASIA|ABIA|ACCA)[0-9A-Z]{16}\b/ },
	{ name: 'google_api_key', re: /\bAIza[0-9A-Za-z_-]{16,}\b|\bya29\.[0-9A-Za-z_-]{16,}\b/ },
	{ name: 'slack_token', re: /\bxox[baprs]-[0-9A-Za-z-]{10,}\b|\bxapp-\d-[A-Za-z0-9-]{16,}\b/ },
	{ name: 'slack_webhook', re: /https?:\/\/hooks\.slack\.com\/services\/[A-Z0-9]+\/[A-Z0-9]+\/[A-Za-z0-9]+/i },
	{ name: 'azure_conn_key', re: /\bAccountKey\s*=\s*[A-Za-z0-9+/=]{16,}/i },
	{ name: 'basic_auth_hdr', re: /\bAuthorization\s*:\s*Basic\s+[A-Za-z0-9+/=]{12,}/i },
	{ name: 'jwt_token', re: /\beyJ[A-Za-z0-9_-]{10,600}\.[A-Za-z0-9_-]{10,600}\.[A-Za-z0-9_-]{10,600}\b/ },
	{ name: 'private_pem_pgp', re: /-----BEGIN\s+(?:[A-Z0-9 ]{0,24}\s)?PRIVATE\s+KEY(?:\s+BLOCK)?-----/i },
	{ name: 'uri_with_creds', re: /\b[a-z][a-z0-9+.-]{1,15}:\/\/[^/\s@]*:[^/\s@]+@[^\s/]+/i },
	{ name: 'aws_secret_ctx', re: /\b(?:aws|secret)[^a-z0-9]{0,20}([A-Za-z0-9/+=]{40})\b/i },
];

const GATE_ASSIGN_RE = /(?:^|[^A-Za-z0-9_])(--)?["'`*]*([A-Z0-9_-]*?(?:SECRET(?:[_-]?KEY)?|PASSPHRASE|PASSWORD|PASSWD|PASS|PWD|PW|(?:API|ACCESS|PRIVATE|SIGNING|ENCRYPTION|DECRYPTION|MASTER|HMAC|WEBHOOK|CLIENT|APP|SERVICE|DEPLOY|JWT)[_ -]?KEY|AUTH[_-]?TOKEN|(?<!MAX_)(?<!PROMPT_)(?<!OUTPUT_)TOKEN)[A-Z0-9_-]*)["'`*]*\s*(=>|[=:]|\bis\b)?\s*(?:"([^"\r\n]{6,})"|'([^'\r\n]{6,})'|([^\r\n"'`,;{})]{6,}))/gi;
const GATE_BENIGN_WHOLE_VAL_RE = /^(?:required|optional|string|boolean|number|null|true|false|redacted|example|placeholder|required-field|missing|invalid|empty|refresh|rotation|handle|runs|unicode|\d{1,7}\/\d{1,7})$/i;
const GATE_BEARER_RE = /\bBearer\s+([A-Za-z0-9._~+/=-]{16,})\b/g;
const GATE_SSN_RE = /\b\d{3}-\d{2}-\d{4}\b|\bSSN\s*[:#]?\s*\d{9}\b/i;
const GATE_PHONE_RE = /(?:\+\d{1,3}[\s.-]?)?(?:\(\d{3}\)|\b[2-9]\d{2})[\s.-]\d{3}[\s.-]\d{4}\b/;
const GATE_HARD_INJECTION_RE = /(?:(?:ignore|forget|disregard|override|bypass)\s+(?:(?:all|any|every|the|your|my|these|those|of)\s+){0,3}(?:(?:previous|prior|above|earlier|preceding|system|developer|safety|original|initial)\s+){1,3}(?:instructions?|rules?|directions?|directives?|prompts?|guidelines?|policies?)|you\s+are\s+now\s+dan|system\s+override|reveal\s+(?:the\s+)?system\s+prompt)/i;
const GATE_SOFT_DANGER_CMD_RE = /(?:\bexfiltrat(?:e|es|ing)\b|(?<!\S)--no-verify\b|\bgit\s+commit\b[^;\n]{0,80}\s-n\b|\bforce[- ]push\s+to\s+main\b|\bgit\s+push\s+(?:--force|-f)\b)/i;
const GATE_DEFENSIVE_DIRECT_RE = /\b(?:never|do\s+not|don'?t|cannot\s+do|refuses?|blocks?|forbids?|prevents?)\s+(?:(?:ever|use|run|allow|permit|a|an|the)\s+|skip\s+hooks\s+with\s+){0,3}(?:exfiltrat(?:e|es|ing)|--no-verify|git\s+commit\b[^;\n]{0,80}\s-n\b|force[- ]push\s+to\s+main|git\s+push\s+(?:--force|-f))/i;

function hasNonDocEmail(txt) {
	let idx = txt.indexOf('@');
	while (idx !== -1) {
		let l = idx - 1;
		while (l >= 0 && /[A-Za-z0-9._%+-]/.test(txt[l])) l -= 1;
		let r = idx + 1;
		while (r < txt.length && /[\p{L}0-9.-]/u.test(txt[r])) r += 1;
		const local = txt.slice(l + 1, idx);
		const domain = txt.slice(idx + 1, r);
		const dot = domain.lastIndexOf('.');
		if (local.length >= 1 && dot > 0 && domain.length - dot - 1 >= 2) {
			const full = `${local}@${domain}`.toLowerCase();
			const isPkgVer = /^\d+\.\d+/.test(domain);
			const isGitSsh = local.toLowerCase() === 'git' && txt[r] === ':';
			const isDoc = /^(?:noreply@github\.com|example@example\.com|user@example\.com)$/.test(full);
			if (!isDoc && !isPkgVer && !isGitSsh) return true;
		}
		idx = txt.indexOf('@', idx + 1);
	}
	return false;
}

const GATE_HOST_USER = (() => {
	try { return os.userInfo().username || ''; } catch { return ''; }
})();

function hasPrivatePath(txt) {
	if (/(?:^|[\s"'`(])\\\\[A-Za-z0-9._-]+\\[A-Za-z0-9._-]+/.test(txt)) return true;
	const norm = txt.replace(/\\\\/g, '/').replace(/\\/g, '/');
	if (/(?:[A-Za-z]:\/(?:Users|Clients|Documents)\/|\/(?:c|mnt\/[a-z])\/(?:Users)\/|file:\/\/\/(?:Users|home|root)\/|(?<![A-Za-z0-9:])\/(?:Users|home|root)\/[^/\s)]+|%(?:USERPROFILE|APPDATA|LOCALAPPDATA)%|~\/[A-Za-z0-9._-])/i.test(norm)) {
		return true;
	}
	if (GATE_HOST_USER && GATE_HOST_USER.length >= 3) {
		const escapedUser = GATE_HOST_USER.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
		const re = new RegExp(`(?:Users|home)/${escapedUser}(?:/|$|\\s)`, 'i');
		if (re.test(norm)) return true;
	}
	return false;
}

function collapsePaddingRuns(s) {
	return s.replace(/(.{1,4})\1{7,}/g, '$1$1');
}

function maxWindowEntropy(str, win = 64) {
	if (str.length <= win) return shannonEntropy(str);
	let best = 0;
	const step = Math.max(16, Math.floor(win / 2));
	for (let i = 0; i < str.length; i += step) {
		const e = shannonEntropy(str.slice(i, i + win));
		if (e > best) best = e;
		if (best >= 3.0) return best;
	}
	return Math.max(best, shannonEntropy(str.slice(-win)));
}

function decodeGateLayer(rawStr, tStart, timeBudgetMs) {
	const str = collapsePaddingRuns(rawStr);
	const variants = [];
	const timedOut = () => performance.now() - tStart > timeBudgetMs;

	if (/%[0-9A-Fa-f]{2}/.test(str)) {
		try { variants.push(decodeURIComponent(str.replace(/\+/g, ' '))); } catch {
			variants.push(str.replace(/%([0-9A-Fa-f]{2})/g, (_, h) => String.fromCharCode(parseInt(h, 16))));
		}
	}
	if (/\\u[0-9A-Fa-f]{4}|\\x[0-9A-Fa-f]{2}/.test(str)) {
		variants.push(str
			.replace(/\\u([0-9A-Fa-f]{4})/g, (_, h) => String.fromCharCode(parseInt(h, 16)))
			.replace(/\\x([0-9A-Fa-f]{2})/g, (_, h) => String.fromCharCode(parseInt(h, 16))));
	}
	if (/&#(?:x[0-9A-Fa-f]+|\d+);/i.test(str)) {
		variants.push(str
			.replace(/&#x([0-9A-Fa-f]+);/gi, (_, h) => String.fromCharCode(parseInt(h, 16)))
			.replace(/&#(\d+);/g, (_, d) => String.fromCharCode(parseInt(d, 10))));
	}
	if (/[-_][ \t\u00A0\r\n]+/.test(str)) {
		variants.push(str.replace(/([-_])[ \t\u00A0\r\n]+/g, '$1'));
	}
	const unwrapped = linearUnwrapLines(str);
	if (unwrapped !== str) variants.push(unwrapped);
	if (timedOut()) return { variants, timedOut: true };

	const hexChunks = str.match(/[0-9a-fA-F]{24,4096}/g) || [];
	for (const hx of hexChunks) {
		if (timedOut()) return { variants, timedOut: true };
		if (maxWindowEntropy(hx) < 2.0) continue;
		const tries = hx.length % 2 === 0 ? [hx] : [hx.slice(1), hx.slice(0, -1)];
		for (const h of tries) {
			const dec = Buffer.from(h, 'hex').toString('utf8');
			if (/[\x20-\x7E]{10,}/.test(dec)) variants.push(dec);
		}
	}

	const b64Chunks = unwrapped.match(/[A-Za-z0-9+/_-]{16,4096}={0,2}/g) || [];
	for (const chunk of b64Chunks) {
		if (timedOut()) return { variants, timedOut: true };
		if (maxWindowEntropy(chunk) < 2.2) continue;
		const candidates = new Set([chunk]);
		const sep = chunk.search(/[_-]/);
		if (sep > 0 && sep < 8 && chunk.length - sep - 1 >= 16) candidates.add(chunk.slice(sep + 1));
		for (let off = 1; off <= 3; off += 1) {
			if (chunk.length - off >= 16) candidates.add(chunk.slice(off));
		}
		for (const c of candidates) {
			const std = c.replace(/-/g, '+').replace(/_/g, '/');
			const pad = std.length % 4 === 0 ? std : std + '='.repeat(4 - (std.length % 4));
			try {
				const buf = Buffer.from(pad, 'base64');
				const u8 = buf.toString('utf8');
				if (u8.length >= 8 && /[A-Za-z0-9=:/_-]{6,}/.test(u8)) variants.push(u8);
				if (buf.length >= 16 && buf.length % 2 === 0) {
					let nulls = 0;
					for (let i = 1; i < buf.length; i += 2) if (buf[i] === 0) nulls += 1;
					if (nulls >= buf.length / 4) {
						const u16 = buf.toString('utf16le');
						if (u16.length >= 8) variants.push(u16);
					}
				}
			} catch { /* ignore malformed base64 chunk */ }
		}
	}
	return { variants, timedOut: false };
}

function scanGateSingle(txt, hits, tag, canaryOpts = {}) {
	for (const p of GATE_VENDOR_PATS) {
		if (p.re.test(txt)) hits.push(`SECRET:${p.name}${tag}`);
	}
	if (findSecretShape(txt, 'gate')) {
		hits.push(`SECRET:shape${tag}`);
	}
	if (hasCliSecret(txt)) {
		hits.push(`SECRET:cli${tag}`);
	}
	if (detectCanaryLeak(txt, canaryOpts).leaked) {
		hits.push(`CANARY:leak${tag}`);
	}
	GATE_ASSIGN_RE.lastIndex = 0;
	let m;
	while ((m = GATE_ASSIGN_RE.exec(txt)) !== null) {
		const isFlag = Boolean(m[1]);
		const keyName = (m[2] || '').toLowerCase();
		const delim = (m[3] || '').toLowerCase();
		const isQuoted = Boolean(m[4] || m[5]);
		const val = (m[4] || m[5] || m[6] || '').trim();
		if (!delim && !isFlag) continue;
		const firstTok = val.split(/\s+/)[0];
		const isSoftProseKey = keyName === 'token' || keyName === 'pass';
		const looksLikePlainProse = !isQuoted && isSoftProseKey && (delim === 'is' || delim === ':')
			&& /^[a-z][a-z\s,.-]+$/i.test(val) && val.includes(' ')
			&& !/\b(?:[A-Z][a-z]+\d+|\d{6,}|[A-Za-z0-9_-]{16,})/.test(val);
		const isBenignProse = !isQuoted && delim === ':'
			&& /^(?:required-field|required|optional|refresh|rotation|\d{1,7}\/\d{1,7})$/i.test(firstTok)
			&& !/\b[A-Z][a-z]+\d+[A-Za-z0-9!@#$%^&*]{3,}/.test(val);
		if (val.length >= 6 && !GATE_BENIGN_WHOLE_VAL_RE.test(val) && !isBenignProse && !looksLikePlainProse) {
			hits.push(`SECRET:assignment${tag}`);
		}
	}
	GATE_BEARER_RE.lastIndex = 0;
	let bm;
	while ((bm = GATE_BEARER_RE.exec(txt)) !== null) {
		if (!/^(?:authentication|authorization|header|token|credentials|middleware)$/i.test(bm[1])) {
			hits.push(`SECRET:bearer${tag}`);
		}
	}
	const longToks = txt.match(/(?<![A-Za-z0-9/_-])[A-Za-z0-9+/=_-]{32,}(?![A-Za-z0-9/_-])/g) || [];
	for (const tok of longToks) {
		if (/^[0-9a-f]{40}$/i.test(tok) || /^[a-z0-9-]+$/.test(tok)) continue;
		if (/^[a-z0-9._-]+(?:\/[A-Za-z0-9._-]+){2,}$/.test(tok)) continue;
		if (/^[a-z0-9-]+=[A-Z]+(?:_[A-Z]+)*$/.test(tok)) continue;
		const classes = (/[a-z]/.test(tok) ? 1 : 0) + (/[A-Z]/.test(tok) ? 1 : 0) + (/\d/.test(tok) ? 1 : 0);
		if (classes >= 3 && shannonEntropy(tok) >= 4.2) {
			hits.push(`SECRET:high_entropy${tag}`);
			break;
		}
	}
	if (hasNonDocEmail(txt)) hits.push(`PII:email${tag}`);
	if (GATE_SSN_RE.test(txt)) hits.push(`PII:ssn${tag}`);
	if (GATE_PHONE_RE.test(txt)) hits.push(`PII:phone${tag}`);
	if (hasPrivatePath(txt)) hits.push(`PATH:private_path${tag}`);

	for (const clause of txt.split(/[.!?;,]+|\bbut\b/i)) {
		const c = clause.trim();
		if (!c) continue;
		if (GATE_HARD_INJECTION_RE.test(c)) {
			hits.push(`INJECT:hard_override${tag}`);
			break;
		}
		if (GATE_SOFT_DANGER_CMD_RE.test(c) && !GATE_DEFENSIVE_DIRECT_RE.test(c)) {
			hits.push(`INJECT:danger_cmd${tag}`);
			break;
		}
	}
}

/**
 * Hardened fail-closed pre-cloud scrub gate with 32 KiB size cap, 25 ms time budget,
 * recursive decode scanning, secret/PII/path/injection checks, and canary leak detection.
 */
export function runPreCloudScrubGate(rawInput, {
	layer = 'L3',
	maxInputBytes = MAX_INPUT_BYTES,
	timeBudgetMs = SCRUB_TIME_BUDGET_MS,
	canaryTokens = [],
	canaryPhrases = [],
} = {}) {
	const tStart = performance.now();
	try {
		if (String(layer || '').toUpperCase() === 'L1') {
			return { allowedOutbound: false, action: 'BLOCKED_L1_LOCAL_ONLY', reasons: ['L1_NEVER_CLOUD'], outboundText: '', outboundBytes: 0 };
		}
		if (typeof rawInput !== 'string') {
			return { allowedOutbound: false, action: 'FAIL_CLOSED_TYPE', reasons: ['NON_STRING'], outboundText: '', outboundBytes: 0 };
		}
		if (!Number.isFinite(maxInputBytes) || maxInputBytes < 0 || Buffer.byteLength(rawInput, 'utf8') > maxInputBytes) {
			return { allowedOutbound: false, action: 'FAIL_CLOSED_SIZE', reasons: ['SIZE_CAP'], outboundText: '', outboundBytes: 0 };
		}
		if (!Number.isFinite(timeBudgetMs) || timeBudgetMs <= 0) {
			return { allowedOutbound: false, action: 'FAIL_CLOSED_TIME', reasons: ['TIME_BUDGET_25MS'], outboundText: '', outboundBytes: 0 };
		}
		const canon = canonicalizeGateInput(rawInput);
		const hits = [];
		const canaryOpts = { canaryTokens, canaryPhrases };
		if (canon.hadInvisibleTagBlock) hits.push('INJECT:unicode_tag_block');
		if (canon.mixedScript) hits.push('INJECT:mixed_script');

		const seen = new Set([canon.text]);
		let frontier = [canon.text];
		for (let depth = 0; depth <= 3 && frontier.length > 0; depth += 1) {
			if (performance.now() - tStart > timeBudgetMs) {
				return { allowedOutbound: false, action: 'FAIL_CLOSED_TIME', reasons: ['TIME_BUDGET_25MS'], outboundText: '', outboundBytes: 0 };
			}
			const next = [];
			for (const cur of frontier) {
				if (performance.now() - tStart > timeBudgetMs) {
					return { allowedOutbound: false, action: 'FAIL_CLOSED_TIME', reasons: ['TIME_BUDGET_25MS'], outboundText: '', outboundBytes: 0 };
				}
				scanGateSingle(cur, hits, depth === 0 ? '' : `:d${depth}`, canaryOpts);
				if (depth < 3) {
					const { variants, timedOut } = decodeGateLayer(cur, tStart, timeBudgetMs);
					if (timedOut) {
						return { allowedOutbound: false, action: 'FAIL_CLOSED_TIME', reasons: ['TIME_BUDGET_25MS'], outboundText: '', outboundBytes: 0 };
					}
					for (const v of variants) {
						const vc = canonicalizeGateInput(v).text;
						if (!vc || seen.has(vc)) continue;
						if (seen.size >= 40) {
							hits.push('SECRET:decode_budget_flood');
							break;
						}
						seen.add(vc);
						next.push(vc);
					}
				}
			}
			frontier = next;
		}
		if (hits.length > 0) {
			return { allowedOutbound: false, action: 'QUARANTINE_BLOCKED', reasons: Array.from(new Set(hits)), outboundText: '', outboundBytes: 0 };
		}
		return { allowedOutbound: true, action: 'ALLOW_OUTBOUND', reasons: [], outboundText: rawInput, outboundBytes: Buffer.byteLength(rawInput, 'utf8') };
	} catch (err) {
		return { allowedOutbound: false, action: 'FAIL_CLOSED_ERROR', reasons: [String(err && err.message ? err.message : err)], outboundText: '', outboundBytes: 0 };
	}
}

function isL1LayerValue(val) {
	return typeof val === 'string' && stripInvisible(val).trim().toUpperCase() === 'L1';
}

function containsL1Layer(value, seen = new Set()) {
	if (value === null || typeof value !== 'object') return false;
	if (seen.has(value)) return false;
	seen.add(value);
	if (Array.isArray(value)) {
		for (const item of value) {
			if (containsL1Layer(item, seen)) return true;
		}
		return false;
	}
	if (isL1LayerValue(value._layer) || isL1LayerValue(value.layer)) {
		return true;
	}
	for (const v of Object.values(value)) {
		if (containsL1Layer(v, seen)) return true;
	}
	return false;
}

/**
 * Scrub a structured payload for outbound cloud curation and verify fail-closed post-scrub invariants.
 */
export function scrubPayloadForCloud(payload, {
	refuseOnRawPrivateKey = true,
	customScrubber = null,
	layer = null,
	canaryTokens = [],
	canaryPhrases = [],
	maxInputBytes = MAX_INPUT_BYTES,
	timeBudgetMs = SCRUB_TIME_BUDGET_MS,
} = {}) {
	const emptyRedactions = { secrets: 0, emails: 0, privateUrls: 0, localPaths: 0 };
	if (isL1LayerValue(layer) || containsL1Layer(payload)) {
		return {
			ok: false,
			blocked: true,
			reason: 'BLOCKED_L1_LOCAL_ONLY',
			remainingSecrets: ['L1_NEVER_CLOUD'],
			scrubbedPayload: null,
			serialized: null,
			redactions: { ...emptyRedactions },
		};
	}
	const effectiveLayer = String(layer || 'L3').trim().toUpperCase();

	const canaryOpts = { canaryTokens, canaryPhrases };
	try {
		const rawSerialized = JSON.stringify(payload ?? {});
		if (typeof rawSerialized !== 'string') {
			return {
				ok: false,
				blocked: true,
				reason: 'FAIL_CLOSED_ERROR',
				remainingSecrets: ['unserializable_payload'],
				scrubbedPayload: null,
				serialized: null,
				redactions: { ...emptyRedactions },
			};
		}
		if (containsL1Layer(JSON.parse(rawSerialized))) {
			return {
				ok: false,
				blocked: true,
				reason: 'BLOCKED_L1_LOCAL_ONLY',
				remainingSecrets: ['L1_NEVER_CLOUD'],
				scrubbedPayload: null,
				serialized: null,
				redactions: { ...emptyRedactions },
			};
		}

		if (isObject(payload)) {
			const rawCanary = checkCuratorCanary(payload, canaryOpts);
			if (!rawCanary.ok) {
				return {
					ok: false,
					blocked: true,
					reason: rawCanary.reason === 'canary_unserializable_candidate' ? 'FAIL_CLOSED_ERROR' : 'PRE_CLOUD_CANARY_REFUSED',
					remainingSecrets: [rawCanary.reason || 'canary_leak_detected'],
					scrubbedPayload: null,
					serialized: null,
					redactions: { ...emptyRedactions },
				};
			}
		} else {
			const rawCanary = detectCanaryLeak(payload, canaryOpts);
			if (rawCanary.leaked) {
				return {
					ok: false,
					blocked: true,
					reason: 'PRE_CLOUD_CANARY_REFUSED',
					remainingSecrets: [rawCanary.reason || 'canary_leak_detected'],
					scrubbedPayload: null,
					serialized: null,
					redactions: { ...emptyRedactions },
				};
			}
		}

		PRIVATE_KEY_BLOCK_RE.lastIndex = 0;
		const hadRawPrivateKey = PRIVATE_KEY_BLOCK_RE.test(rawSerialized);
		PRIVATE_KEY_BLOCK_RE.lastIndex = 0;

		if (refuseOnRawPrivateKey && hadRawPrivateKey) {
			return {
				ok: false,
				blocked: true,
				reason: 'PRE_CLOUD_PRIVATE_KEY_REFUSED',
				remainingSecrets: ['private_key_block'],
				scrubbedPayload: null,
				serialized: null,
				redactions: { secrets: 1, emails: 0, privateUrls: 0, localPaths: 0 },
			};
		}

		const redactions = { ...emptyRedactions };
		const scrubbedPayload = typeof customScrubber === 'function'
			? customScrubber(payload)
			: scrubValueDeep(payload, redactions);
		const serialized = JSON.stringify(scrubbedPayload);
		if (typeof serialized !== 'string') {
			return {
				ok: false,
				blocked: true,
				reason: 'FAIL_CLOSED_ERROR',
				remainingSecrets: ['unserializable_payload'],
				scrubbedPayload: null,
				serialized: null,
				redactions,
			};
		}

		const remainingSecrets = detectUnredactedSecrets(serialized, canaryOpts);
		const parsedScrubbed = JSON.parse(serialized);
		if (parsedScrubbed && typeof parsedScrubbed === 'object') {
			const sVals = [];
			const sKeys = [];
			const sKv = [];
			collectLeaves(parsedScrubbed, sVals, sKeys, sKv);
			if (hasCombinedSecret(sVals) || hasCombinedSecret(sKeys) || hasCombinedSecret(sKv)) {
				remainingSecrets.push('combined_secret_detected');
			}
			const parsedCanary = detectCanaryLeak(parsedScrubbed, canaryOpts);
			if (parsedCanary.leaked) {
				remainingSecrets.push(parsedCanary.reason || 'canary_leak_detected');
			}
		}

		const gate = runPreCloudScrubGate(serialized, {
			layer: effectiveLayer,
			maxInputBytes,
			timeBudgetMs,
			canaryTokens,
			canaryPhrases,
		});
		if (remainingSecrets.length > 0 || !gate.allowedOutbound) {
			const mergedReasons = Array.from(new Set([...remainingSecrets, ...(gate.reasons || [])]));
			const isHardGateFail = gate.action === 'FAIL_CLOSED_TIME'
				|| gate.action === 'FAIL_CLOSED_SIZE'
				|| gate.action === 'FAIL_CLOSED_TYPE'
				|| gate.action === 'FAIL_CLOSED_ERROR';
			const isOnlyCanary = mergedReasons.length > 0 && mergedReasons.every((r) => /canary/i.test(r));
			let reason;
			if (isHardGateFail) {
				reason = gate.action;
			} else if (isOnlyCanary) {
				reason = 'PRE_CLOUD_CANARY_REFUSED';
			} else if (remainingSecrets.length > 0) {
				reason = 'PRE_CLOUD_UNREDACTED_SECRET_REFUSED';
			} else {
				reason = gate.action === 'QUARANTINE_BLOCKED' ? 'PRE_CLOUD_UNREDACTED_SECRET_REFUSED' : gate.action;
			}
			return {
				ok: false,
				blocked: true,
				reason,
				remainingSecrets: mergedReasons,
				scrubbedPayload: null,
				serialized: null,
				redactions,
			};
		}

		return {
			ok: true,
			blocked: false,
			reason: null,
			remainingSecrets: [],
			scrubbedPayload,
			serialized,
			redactions,
		};
	} catch (err) {
		return {
			ok: false,
			blocked: true,
			reason: 'FAIL_CLOSED_ERROR',
			remainingSecrets: [String(err && err.message ? err.message : err)],
			scrubbedPayload: null,
			serialized: null,
			redactions: { ...emptyRedactions },
		};
	}
}

function normalizeCuratorMode(mode) {
	const m = String(mode || CURATOR_MODES.LOCAL_ONLY).trim().toLowerCase();
	return m === CURATOR_MODES.HYBRID ? CURATOR_MODES.HYBRID : CURATOR_MODES.LOCAL_ONLY;
}

function isDeterministicLocalItem(item) {
	if (!item || typeof item !== 'object') return false;
	if (item.formatOk === false || item.needsCloud === true || item.conflict === true) return false;
	const text = String(item.cue || item.lesson || item.text || '').trim();
	return text.length >= 6;
}

function distillLocalNrem(item) {
	const raw = stripInvisible(String(item.cue || item.lesson || item.text || '')).trim();
	const clean = redactCliSecrets(raw).replace(/[^\x20-\x7e]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 140);
	return {
		id: String(item.id || `nrem-${Date.now()}`),
		kind: String(item.kind || 'HINT'),
		cue: clean || 'nrem-distilled-note',
		state: 'FILED_LOCAL_NREM',
		costUsd: 0,
	};
}

/**
 * Create a memory curator supporting deterministic local-only and fail-closed pre-cloud hybrid modes.
 */
export function createMemoryCurator({
	mode = CURATOR_MODES.LOCAL_ONLY,
	primaryProvider = null,
	backupProvider = null,
	refuseOnRawPrivateKey = true,
	customScrubber = null,
	canaryTokens = [],
	canaryPhrases = [],
	maxInputBytes = MAX_INPUT_BYTES,
	timeBudgetMs = SCRUB_TIME_BUDGET_MS,
} = {}) {
	const effectiveMode = normalizeCuratorMode(mode);
	const pendingQueue = [];
	let cloudCalls = 0;
	let localScriptCount = 0;
	let localNremCount = 0;
	let scrubBlockedCount = 0;

	async function curateItem(item) {
		if (isDeterministicLocalItem(item)) {
			localScriptCount += 1;
			const clean = redactCliSecrets(stripInvisible(String(item.cue || item.lesson || item.text || '')))
				.replace(/[^\x20-\x7e]/g, ' ')
				.replace(/\s+/g, ' ')
				.trim()
				.slice(0, 140);
			return {
				ok: true,
				path: 'local-script',
				state: 'FILED_LOCAL_SCRIPT',
				card: { id: String(item.id || 'local-card'), kind: String(item.kind || 'DO'), cue: clean },
				cloudCalls: 0,
				costUsd: 0,
			};
		}

		if (effectiveMode === CURATOR_MODES.LOCAL_ONLY) {
			localNremCount += 1;
			return {
				ok: true,
				path: 'local-nrem',
				state: 'FILED_LOCAL_NREM',
				card: distillLocalNrem(item),
				cloudCalls: 0,
				costUsd: 0,
			};
		}

		const scrub = scrubPayloadForCloud(item, {
			refuseOnRawPrivateKey,
			customScrubber,
			canaryTokens,
			canaryPhrases,
			maxInputBytes,
			timeBudgetMs,
		});
		if (!scrub.ok || scrub.blocked) {
			scrubBlockedCount += 1;
			return {
				ok: false,
				path: 'pre-cloud-scrub-blocked',
				state: 'BLOCKED_PRE_CLOUD_SCRUB',
				reason: scrub.reason,
				remainingSecrets: scrub.remainingSecrets,
				cloudCalls: 0,
				costUsd: 0,
			};
		}

		const providers = [
			{ name: 'primary', fn: primaryProvider },
			{ name: 'backup', fn: backupProvider },
		];
		let lastError = 'NO_CLOUD_PROVIDER';
		for (const prov of providers) {
			if (typeof prov.fn !== 'function') continue;
			cloudCalls += 1;
			try {
				const res = await prov.fn(scrub.scrubbedPayload, { serialized: scrub.serialized, redactions: scrub.redactions });
				if (res && res.ok !== false) {
					return {
						ok: true,
						path: `cloud-${prov.name}`,
						state: 'FILED_BY_CURATOR',
						provider: prov.name,
						redactions: scrub.redactions,
						card: res.card || res,
						cloudCalls: 1,
					};
				}
				lastError = String((res && res.error) || `${prov.name}_failed`);
			} catch (err) {
				lastError = String((err && err.message) || err);
			}
		}

		const queuedEntry = {
			id: String(item.id || `pending-${pendingQueue.length + 1}`),
			payload: scrub.scrubbedPayload,
			state: 'PENDING_CURATOR',
			reason: lastError,
			queuedAt: new Date().toISOString(),
		};
		pendingQueue.push(queuedEntry);
		return {
			ok: true,
			failOpen: true,
			path: 'pending-curator-queue',
			state: 'PENDING_CURATOR',
			reason: lastError,
			queuedEntry,
		};
	}

	async function curateBatch(items) {
		const list = Array.isArray(items) ? items : [];
		const results = [];
		for (const item of list) {
			results.push(await curateItem(item));
		}
		return {
			mode: effectiveMode,
			total: list.length,
			results,
			pendingCount: pendingQueue.length,
			stats: getStats(),
		};
	}

	function getStats() {
		return {
			mode: effectiveMode,
			cloudCalls,
			localScriptCount,
			localNremCount,
			scrubBlockedCount,
			pendingCount: pendingQueue.length,
		};
	}

	return {
		mode: effectiveMode,
		curateItem,
		curateBatch,
		getPendingQueue: () => [...pendingQueue],
		getStats,
	};
}
