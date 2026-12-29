// U2 (EVT-0461 Spoke C): $0 deterministic Arm3 Curator, invisible-Unicode stripping,
// #95 b===0 gate, atomic HMAC L3 writes, torn-JSON quarantine, and monotonic 10-run graduation gate.
// Pure Node, zero sqlite, zero daemons, zero network or model calls, zero guard mutations.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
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
