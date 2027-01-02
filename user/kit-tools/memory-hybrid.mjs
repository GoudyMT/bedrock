#!/usr/bin/env node
// Hybrid Memory Provenance, Superseding Detection, Adaptive Local Recall, and Lexical RRF.
// Pure Node ESM, zero external deps, pure ASCII, zero network or LLM calls.
import fs from 'node:fs';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { hasSymlinkAncestor } from './contracts.mjs';
import {
	addRuleToBranch,
	createTrunk,
	normalizeBranchTags,
	tokenizeRecall,
} from './memory-v2.mjs';
import {
	createGoldenLineEngine,
	hasSafetyObject,
	isDirectiveNegation,
} from './memory-golden-line.mjs';
import {
	hasDisjointScopeFacet,
	isArchivableByActivity,
	isImmutableCoreCard,
	isProtectedCard,
	MS_PER_DAY,
	scoreBm25Saturating,
	tokenizeSubject,
} from './memory-lifecycle.mjs';

export {
	addRuleToBranch,
	createGoldenLineEngine,
	createTrunk,
	hasSafetyObject,
	isDirectiveNegation,
	normalizeBranchTags,
	tokenizeRecall,
};

export const CARD_MAX_BYTES = 768;
export const SIGN_OVERHEAD_BYTES = 116;
export const MAX_SOURCE_SPAN_IDS = 6;
export const MAX_SUPERSEDES_IDS = 4;
export const DEFAULT_ARCHIVAL_INACTIVE_DAYS = 60;
export const DEFAULT_HORIZON_DAYS = 75;
export const EDGES_FILENAME = 'edges.jsonl';

export const STICKY_MAX_PER_DISTILL = 3;
export const STICKY_MAX_PER_CARD = 5;
export const STICKY_MIN_CONTENT_WORDS = 2;
export const STICKY_MAX_CONTENT_WORDS = 4;
export const STICKY_MAX_CHARS = 40;
export const STICKY_PRUNE_DF_RATIO = 0.15;

const SPAN_TAG_PREFIX = 'sp:';
const SUPERSEDES_TAG_PREFIX = 'sup:';
const VALID_TO_TAG_PREFIX = 'vt:';
const ISO_TS_RE = /^\d{4}-\d{2}-\d{2}(?:T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z)?$/;
const BROAD_CLASS_PREFIXES = Object.freeze([
	'owner-pref:', 'mk-record:', 'mk-locked-intake:', 'bus-c1:',
]);
const BROAD_CLASSES = Object.freeze(new Set([
	'owner-pref', 'mk-record', 'mk-locked-intake', 'bus-c1',
]));
const RETIRED_STATUSES = Object.freeze(new Set([
	'retired', 'archived', 'superseded',
]));

const SPAN_ID_CLEAN_RE = /[^A-Za-z0-9_.:/#@-]+/g;
const CARD_ID_CLEAN_RE = /[^A-Za-z0-9._:-]+/g;
const STICKY_MULTI_SENTENCE_RE = /[\r\n]|[.!?;]\s+\S|[.!?;]{2,}/;

export const NEGATION_SUPPRESS_RE = /^(?:do\s+not|don['\u2019]?t|skip|ignore|no\s+need\s+(?:for|to)|we\s+are\s+not|stop\s+using)\b/i;

export const STRICT_VAGUE_WORDS = Object.freeze(new Set([
	'up', 'down', 'after', 'before', 'over', 'under', 'back', 'off', 'small', 'big', 'local',
	'good', 'bad', 'fast', 'slow', 'long', 'short', 'clean', 'full', 'next', 'last', 'first',
	'second', 'third', 'new', 'old', 'main', 'core', 'high', 'low', 'real', 'live', 'only',
	'rule', 'rules', 'card', 'cards', 'fix', 'bug', 'issue', 'help', 'work', 'thing',
	'code', 'file', 'files', 'step', 'steps', 'use', 'using', 'used', 'check', 'run', 'running',
	'make', 'way', 'how', 'system', 'project', 'tool', 'tools', 'data', 'info', 'note',
	'notes', 'task', 'tasks', 'update', 'updates', 'change', 'changes', 'process', 'method',
	'standard', 'default', 'mode', 'status', 'report', 'list', 'wrap', 'pick', 'grab', 'keep',
	'set', 'add', 'stop', 'start', 'open', 'close', 'block', 'allow', 'send', 'read', 'write',
	'create', 'delete', 'remove', 'enable', 'disable', 'app', 'page', 'view', 'item', 'entry',
	'value', 'name', 'type', 'line', 'time', 'size', 'count', 'without', 'instead', 'always',
	'never', 'every', 'each', 'handle', 'avoid', 'prevent', 'ensure', 'configure', 'setup',
]));

export const CASUAL_BASELINE = Object.freeze([
	'This looks too good to be true, why is it so good?',
	'Sounds good, grab a coffee and we will pick up after lunch.',
	'Let us pause for a second and think through whether this is realistic.',
	'Can you take a look at this and tell me what you think?',
	'Yeah that looks good to me, let us keep going.',
	'Okay, remind me to look at that later when we have time.',
	'What is the weather like in Seattle today?',
	'Um, alright, let us start some feedback on this.',
	'Just one thing at a time, looking at the next step.',
	'That ran super fast, can we double check the numbers?',
]);

// ---------------------------------------------------------------------------
// 1. source_span_ids & supersedes Tag Codec + Inheritance + Archival Guard
// ---------------------------------------------------------------------------

export function normalizeSpanId(raw) {
	const s = String(raw ?? '')
		.replace(/\\/g, '/')
		.replace(/[^\x20-\x7e]/g, '')
		.trim()
		.replace(/\s+/g, '_')
		.replace(SPAN_ID_CLEAN_RE, '')
		.slice(0, 48);
	return s || null;
}

export function normalizeSpanIds(rawSpans, { maxSpans = MAX_SOURCE_SPAN_IDS } = {}) {
	if (!rawSpans) return [];
	const arr = Array.isArray(rawSpans)
		? rawSpans
		: (typeof rawSpans === 'string' ? rawSpans.split(',') : []);
	const out = [];
	const seen = new Set();
	for (const item of arr) {
		const clean = normalizeSpanId(item);
		if (!clean || seen.has(clean)) continue;
		seen.add(clean);
		out.push(clean);
		if (out.length >= maxSpans) break;
	}
	return out;
}

export function normalizeSupersedesIds(rawIds, { maxIds = MAX_SUPERSEDES_IDS } = {}) {
	if (!rawIds) return [];
	const arr = Array.isArray(rawIds)
		? rawIds
		: (typeof rawIds === 'string' ? rawIds.split(',') : []);
	const out = [];
	const seen = new Set();
	for (const item of arr) {
		const clean = String(item ?? '')
			.replace(/[^\x20-\x7e]/g, '')
			.trim()
			.replace(CARD_ID_CLEAN_RE, '')
			.slice(0, 64);
		if (!clean || seen.has(clean)) continue;
		seen.add(clean);
		out.push(clean);
		if (out.length >= maxIds) break;
	}
	return out;
}

export function isBroadScopedClass(cls) {
	const s = String(cls || '').trim().toLowerCase();
	if (!s) return true;
	if (BROAD_CLASSES.has(s)) return true;
	return BROAD_CLASS_PREFIXES.some((p) => s.startsWith(p));
}

export function encodeHybridProvenanceTags(tags, {
	sourceSpanIds = [],
	supersedes = [],
	baseCard = null,
	maxBytes = CARD_MAX_BYTES,
} = {}) {
	const baseTags = (Array.isArray(tags) ? tags : []).filter((t) => {
		const low = String(t || '').toLowerCase();
		return !low.startsWith(SPAN_TAG_PREFIX) && !low.startsWith(SUPERSEDES_TAG_PREFIX);
	});

	const spans = normalizeSpanIds(sourceSpanIds);
	const sups = normalizeSupersedesIds(supersedes);

	const fits = (candidateTags) => {
		if (!baseCard || typeof baseCard !== 'object') return true;
		const probe = { ...baseCard, tags: candidateTags };
		delete probe.source_span_ids;
		delete probe.supersedes;
		delete probe.inferred;
		delete probe.eventAt;
		delete probe.recordedAt;
		const bytes = Buffer.byteLength(JSON.stringify(probe), 'utf8') + SIGN_OVERHEAD_BYTES;
		return bytes <= maxBytes;
	};

	const result = [...baseTags];
	for (const sid of sups) {
		const tag = `${SUPERSEDES_TAG_PREFIX}${sid}`;
		if (result.includes(tag)) continue;
		if (fits([...result, tag])) result.push(tag);
	}
	for (const sp of spans) {
		const tag = `${SPAN_TAG_PREFIX}${sp}`;
		if (result.includes(tag)) continue;
		if (fits([...result, tag])) result.push(tag);
	}
	return result;
}

export function hydrateHybridCard(card) {
	if (!card || typeof card !== 'object') return card;
	const rawTags = Array.isArray(card.tags) ? card.tags : [];
	const spans = normalizeSpanIds(card.source_span_ids);
	const spanSet = new Set(spans);
	const sups = normalizeSupersedesIds(card.supersedes);
	const supSet = new Set(sups);
	let validTo = (typeof card.valid_to === 'string' && ISO_TS_RE.test(card.valid_to) && !Number.isNaN(Date.parse(card.valid_to)))
		? card.valid_to
		: undefined;
	const keptTags = [];

	for (const t of rawTags) {
		const s = String(t || '');
		const low = s.toLowerCase();
		if (low.startsWith(SPAN_TAG_PREFIX)) {
			const val = normalizeSpanId(s.slice(SPAN_TAG_PREFIX.length));
			if (val && !spanSet.has(val) && spans.length < MAX_SOURCE_SPAN_IDS) {
				spanSet.add(val);
				spans.push(val);
			}
			continue;
		}
		if (low.startsWith(SUPERSEDES_TAG_PREFIX)) {
			const val = s.slice(SUPERSEDES_TAG_PREFIX.length).trim();
			if (val && !supSet.has(val) && sups.length < MAX_SUPERSEDES_IDS) {
				supSet.add(val);
				sups.push(val);
			}
			continue;
		}
		if (low.startsWith(VALID_TO_TAG_PREFIX)) {
			const iso = low.slice(VALID_TO_TAG_PREFIX.length).replace(/t/g, 'T').replace(/z$/g, 'Z');
			if (!validTo && ISO_TS_RE.test(iso) && !Number.isNaN(Date.parse(iso))) {
				validTo = iso;
			}
			continue;
		}
		if (low.startsWith('wn:sup:')) {
			const val = s.slice(7).trim();
			if (val && !supSet.has(val) && sups.length < MAX_SUPERSEDES_IDS) {
				supSet.add(val);
				sups.push(val);
			}
			keptTags.push(s);
			continue;
		}
		keptTags.push(s);
	}

	return {
		...card,
		tags: keptTags,
		...(spans.length > 0 ? { source_span_ids: spans } : {}),
		...(sups.length > 0 ? { supersedes: sups } : {}),
		...(validTo ? { valid_to: validTo } : {}),
	};
}

export function inheritSourceSpanIds(newCard, priorCards = [], { maxSpans = MAX_SOURCE_SPAN_IDS } = {}) {
	const ownSpans = normalizeSpanIds(newCard && newCard.source_span_ids, { maxSpans });
	const explicitSups = new Set(normalizeSupersedesIds(newCard && newCard.supersedes));
	const inheritedSups = new Set(explicitSups);
	const mergedSpans = [...ownSpans];
	const seenSpans = new Set(ownSpans);

	const newCls = String((newCard && newCard.class) || '').trim();
	const hasExactClass = Boolean(newCls) && !isBroadScopedClass(newCls);

	if (Array.isArray(priorCards)) {
		for (const oldRaw of priorCards) {
			if (!oldRaw || typeof oldRaw !== 'object' || !oldRaw.id) continue;
			if (newCard && oldRaw.id === newCard.id) continue;
			if (isProtectedCard(oldRaw)) continue;
			const oldCard = hydrateHybridCard(oldRaw);
			const isExplicit = explicitSups.has(oldCard.id);
			const isSameClass = hasExactClass
				&& String(oldCard.class || '').trim() === newCls
				&& !hasDisjointScopeFacet(newCard, oldCard);
			if (!isExplicit && !isSameClass) continue;

			if (isSameClass) inheritedSups.add(oldCard.id);
			const oldSpans = normalizeSpanIds(oldCard.source_span_ids, { maxSpans });
			for (const sp of oldSpans) {
				if (seenSpans.has(sp)) continue;
				if (mergedSpans.length >= maxSpans) break;
				seenSpans.add(sp);
				mergedSpans.push(sp);
			}
		}
	}

	return {
		source_span_ids: mergedSpans,
		supersedes: [...inheritedSups].slice(0, MAX_SUPERSEDES_IDS),
	};
}

function cardOrderTsMs(card) {
	if (!card || typeof card !== 'object') return NaN;
	const ev = card.eventAt ? Date.parse(card.eventAt) : NaN;
	if (Number.isFinite(ev)) return ev;
	const rec = card.recordedAt ? Date.parse(card.recordedAt) : NaN;
	if (Number.isFinite(rec)) return rec;
	return NaN;
}

/**
 * Detect superseded L3 card IDs via:
 *  (a) explicit supersedes links,
 *  (b) overlapping source_span_ids on non-protected L3 cards (newer wins),
 *  (c) exact same non-broad class on non-protected L3 cards (newer wins).
 * L1, L2, and protected cards are never marked superseded.
 */
export function detectSupersededCardIds(cards) {
	const superseded = new Set();
	if (!Array.isArray(cards) || cards.length === 0) return superseded;

	const hydrated = cards.map((c, idx) => ({ card: hydrateHybridCard(c), idx }));
	const byId = new Map(hydrated.map((x) => [x.card.id, x]));

	for (const { card } of hydrated) {
		if (!Array.isArray(card.supersedes)) continue;
		for (const targetId of card.supersedes) {
			if (!targetId || targetId === card.id) continue;
			const target = byId.get(targetId);
			if (target && isImmutableCoreCard(target.card)) continue;
			superseded.add(targetId);
		}
	}

	const pickOlder = (a, b) => {
		const tA = cardOrderTsMs(a.card);
		const tB = cardOrderTsMs(b.card);
		if (Number.isFinite(tA) && Number.isFinite(tB) && tA !== tB) {
			return tA < tB ? a : b;
		}
		return a.idx < b.idx ? a : b;
	};

	const l3Mutable = hydrated.filter(({ card }) => card && card.id && !isProtectedCard(card));

	const bySpan = new Map();
	for (const entry of l3Mutable) {
		const spans = Array.isArray(entry.card.source_span_ids) ? entry.card.source_span_ids : [];
		for (const sp of spans) {
			if (!bySpan.has(sp)) bySpan.set(sp, []);
			bySpan.get(sp).push(entry);
		}
	}
	for (const group of bySpan.values()) {
		if (group.length < 2) continue;
		for (let i = 0; i < group.length; i += 1) {
			for (let j = i + 1; j < group.length; j += 1) {
				const a = group[i];
				const b = group[j];
				if (a.card.id === b.card.id) continue;
				if (hasDisjointScopeFacet(a.card, b.card)) continue;
				const older = pickOlder(a, b);
				superseded.add(older.card.id);
			}
		}
	}

	const byClass = new Map();
	for (const entry of l3Mutable) {
		const cls = String(entry.card.class || '').trim();
		if (!cls || isBroadScopedClass(cls)) continue;
		if (!byClass.has(cls)) byClass.set(cls, []);
		byClass.get(cls).push(entry);
	}
	for (const group of byClass.values()) {
		if (group.length < 2) continue;
		let winner = group[0];
		for (let i = 1; i < group.length; i += 1) {
			const candidate = group[i];
			if (hasDisjointScopeFacet(winner.card, candidate.card)) continue;
			const older = pickOlder(winner, candidate);
			superseded.add(older.card.id);
			winner = older === winner ? candidate : winner;
		}
	}

	return superseded;
}

/**
 * Activity-relative archival check with provenance cliff protection (+75d durability).
 * - L1/L2 and protected cards are never archivable.
 * - Unanchored or superseded L3 cards archive after maxInactiveDays (default 60d).
 * - Non-superseded L3 cards anchored by source_span_ids resist the 60-day archival cliff.
 */
export function isArchivableWithProvenance(card, newestProjectTs, {
	maxInactiveDays = DEFAULT_ARCHIVAL_INACTIVE_DAYS,
	supersededIds = null,
	minSpansForProtection = 1,
} = {}) {
	if (!card || typeof card !== 'object') return false;
	if (isProtectedCard(card)) return false;

	const hydrated = hydrateHybridCard(card);
	const cardTs = hydrated.recordedAt || hydrated.eventAt;
	const pastCliff = isArchivableByActivity(cardTs, newestProjectTs, { maxInactiveDays });
	if (!pastCliff) return false;

	const isSuperseded = Boolean(hydrated.superseded_by)
		|| (supersededIds instanceof Set && supersededIds.has(hydrated.id));
	if (isSuperseded) return true;

	const spans = Array.isArray(hydrated.source_span_ids) ? hydrated.source_span_ids : [];
	if (spans.length >= minSpansForProtection) {
		return false;
	}
	return true;
}

export function filterActiveCardsAtHorizon(cards, horizonTs, {
	maxInactiveDays = DEFAULT_ARCHIVAL_INACTIVE_DAYS,
	minSpansForProtection = 1,
} = {}) {
	const list = Array.isArray(cards) ? cards : [];
	const supersededIds = detectSupersededCardIds(list);
	const activeCards = [];
	const archivedCards = [];

	for (const raw of list) {
		const card = hydrateHybridCard(raw);
		if (isArchivableWithProvenance(card, horizonTs, { maxInactiveDays, supersededIds, minSpansForProtection })) {
			archivedCards.push(card);
		} else if (!supersededIds.has(card.id) || isImmutableCoreCard(card)) {
			activeCards.push(card);
		} else {
			archivedCards.push(card);
		}
	}
	return { activeCards, archivedCards, supersededIds };
}

// ---------------------------------------------------------------------------
// 2. Adaptive Local Recall ($0 Local Inverted Index + Sticky Trigger Guard)
// ---------------------------------------------------------------------------

export function isCardRecallActive(card, {
	nowIso = new Date().toISOString(),
	checkFileExists = true,
	baseDir = null,
} = {}) {
	if (!card || typeof card !== 'object') return false;
	const st = String(card.status || 'active').trim().toLowerCase();
	if (RETIRED_STATUSES.has(st)) return false;
	if (card.valid_to && !isProtectedCard(card)) {
		const vt = Date.parse(String(card.valid_to));
		const now = Date.parse(String(nowIso));
		if (Number.isFinite(vt) && Number.isFinite(now) && vt <= now) return false;
	}
	if (checkFileExists && card.file) {
		const filePath = path.isAbsolute(String(card.file))
			? String(card.file)
			: (baseDir ? path.resolve(baseDir, String(card.file)) : String(card.file));
		if (hasSymlinkAncestor(filePath, baseDir || null)) return false;
		if (!fs.existsSync(filePath)) return false;
	}
	if (String(card.id || '').startsWith('mk-cap-EVT-')) return false;
	return true;
}

export function isValidStickyTriggerPhrase(phrase, {
	casualTokenSets = null,
	activeDf = null,
	activeCount = 0,
	maxChars = STICKY_MAX_CHARS,
	minWords = STICKY_MIN_CONTENT_WORDS,
	maxWords = STICKY_MAX_CONTENT_WORDS,
	maxDfRatio = STICKY_PRUNE_DF_RATIO,
} = {}) {
	const clean = String(phrase || '').replace(/\s+/g, ' ').trim();
	if (!clean || clean.length > maxChars) return { ok: false, reason: 'too_long_or_empty', clean, toks: [] };
	if (STICKY_MULTI_SENTENCE_RE.test(clean)) return { ok: false, reason: 'multi_sentence', clean, toks: [] };
	const toks = [...new Set(tokenizeRecall(clean))];
	if (toks.length < minWords || toks.length > maxWords) {
		return { ok: false, reason: 'word_count_out_of_range', clean, toks };
	}
	const nonVague = toks.filter((t) => !STRICT_VAGUE_WORDS.has(t));
	if (nonVague.length < minWords) {
		return { ok: false, reason: 'too_vague', clean, toks };
	}
	const cSets = casualTokenSets || CASUAL_BASELINE.map((q) => new Set(tokenizeRecall(q)));
	if (cSets.some((cs) => toks.filter((t) => cs.has(t)).length >= 2)) {
		return { ok: false, reason: 'casual_baseline_overlap', clean, toks };
	}
	if (activeDf && activeCount > 0) {
		const bloated = toks.some((t) => {
			const dfVal = activeDf.get(t) || 0;
			return dfVal >= 2 && (dfVal / activeCount) > maxDfRatio;
		});
		if (bloated) return { ok: false, reason: 'df_over_15pct', clean, toks };
	}
	return { ok: true, reason: null, clean, toks };
}

export function sanitizeStickyPhrases(phrases, {
	existingPhrases = [],
	maxPerDistill = STICKY_MAX_PER_DISTILL,
	maxPerCard = STICKY_MAX_PER_CARD,
	activeDf = null,
	activeCount = 0,
} = {}) {
	const casualTokenSets = CASUAL_BASELINE.map((q) => new Set(tokenizeRecall(q)));
	const seenKeys = new Set();
	const keptExisting = [];
	for (const ep of (Array.isArray(existingPhrases) ? existingPhrases : [])) {
		const check = isValidStickyTriggerPhrase(ep, { casualTokenSets, activeDf, activeCount });
		if (!check.ok) continue;
		const key = [...check.toks].sort().join(' ');
		if (seenKeys.has(key)) continue;
		seenKeys.add(key);
		keptExisting.push(check.clean);
		if (keptExisting.length >= maxPerCard) break;
	}

	const added = [];
	const rejected = [];
	for (const raw of (Array.isArray(phrases) ? phrases : [])) {
		if (added.length >= maxPerDistill || (keptExisting.length + added.length) >= maxPerCard) {
			rejected.push({ phrase: raw, reason: 'cap_exceeded' });
			continue;
		}
		const check = isValidStickyTriggerPhrase(raw, { casualTokenSets, activeDf, activeCount });
		if (!check.ok) {
			rejected.push({ phrase: raw, reason: check.reason });
			continue;
		}
		const key = [...check.toks].sort().join(' ');
		if (seenKeys.has(key)) {
			rejected.push({ phrase: raw, reason: 'duplicate' });
			continue;
		}
		seenKeys.add(key);
		added.push(check.clean);
	}
	return {
		phrases: [...keptExisting, ...added].slice(0, maxPerCard),
		added,
		rejected,
	};
}

export function buildAdaptiveRecallIndex(cards, {
	stickyNotes = {},
	nowIso = new Date().toISOString(),
	checkFileExists = true,
	baseDir = null,
} = {}) {
	const list = Array.isArray(cards) ? cards : [];
	const activeCards = list.filter((c) => isCardRecallActive(c, { nowIso, checkFileExists, baseDir }));
	const N = activeCards.length || 1;
	const effectiveN = Math.max(N, 20);
	const casualTokenSets = CASUAL_BASELINE.map((q) => new Set(tokenizeRecall(q)));

	const baseDf = new Map();
	const postings = new Map();
	const shelfSize = new Map();
	const shelfDf = new Map();

	const docs = activeCards.map((c, idx) => {
		const shelf = String(c.shelf || c._layer || 'default');
		shelfSize.set(shelf, (shelfSize.get(shelf) || 0) + 1);
		const titleToks = tokenizeRecall(`${c.id || ''} ${c.cue || ''} ${c.do || ''} ${(c.tags || []).join(' ')}`);
		const bodyToks = tokenizeRecall(`${c.note || ''} ${(c.files || []).join(' ')}`);
		const titleSet = new Set(titleToks);
		const allSet = new Set([...titleToks, ...bodyToks]);
		const titleBigrams = new Set();
		for (let i = 0; i < titleToks.length - 1; i += 1) {
			titleBigrams.add(`${titleToks[i]} ${titleToks[i + 1]}`);
		}
		for (const t of allSet) {
			baseDf.set(t, (baseDf.get(t) || 0) + 1);
			let arr = postings.get(t);
			if (!arr) { arr = []; postings.set(t, arr); }
			arr.push(idx);
			const sk = `${shelf}\0${t}`;
			shelfDf.set(sk, (shelfDf.get(sk) || 0) + 1);
		}
		return { idx, shelf, card: c, titleSet, allSet, titleBigrams, stickyPhrases: [] };
	});

	const getRawPhrases = (card) => {
		const fromMap = stickyNotes && Array.isArray(stickyNotes[card.id]) ? stickyNotes[card.id] : [];
		const fromCard = Array.isArray(card.stickyNotes)
			? card.stickyNotes
			: (Array.isArray(card.sticky) ? card.sticky : []);
		return [...fromMap, ...fromCard];
	};

	const phraseCount = new Map();
	for (const doc of docs) {
		const seen = new Set();
		for (const p of getRawPhrases(doc.card)) {
			const k = [...new Set(tokenizeRecall(p))].sort().join(' ');
			if (k && !seen.has(k)) {
				seen.add(k);
				phraseCount.set(k, (phraseCount.get(k) || 0) + 1);
			}
		}
	}

	let droppedCasual = 0;
	let droppedBloat = 0;
	for (const doc of docs) {
		const seenCardKeys = new Set();
		for (const p of getRawPhrases(doc.card)) {
			if (doc.stickyPhrases.length >= STICKY_MAX_PER_CARD) {
				droppedBloat += 1;
				break;
			}
			const check = isValidStickyTriggerPhrase(p, {
				casualTokenSets,
				activeDf: baseDf,
				activeCount: activeCards.length,
			});
			if (!check.ok) {
				if (check.reason === 'casual_baseline_overlap') droppedCasual += 1;
				else droppedBloat += 1;
				continue;
			}
			const key = [...check.toks].sort().join(' ');
			if (seenCardKeys.has(key) || (phraseCount.get(key) || 0) > 3) {
				droppedBloat += 1;
				continue;
			}
			seenCardKeys.add(key);
			doc.stickyPhrases.push({ raw: check.clean, toks: check.toks });
		}
	}

	const df = new Map(baseDf);
	for (const doc of docs) {
		const extra = new Set();
		for (const sp of doc.stickyPhrases) {
			for (const t of sp.toks) extra.add(t);
		}
		for (const t of extra) {
			if (!doc.allSet.has(t)) {
				df.set(t, (df.get(t) || 0) + 1);
				let arr = postings.get(t);
				if (!arr) { arr = []; postings.set(t, arr); }
				arr.push(doc.idx);
				const sk = `${doc.shelf}\0${t}`;
				shelfDf.set(sk, (shelfDf.get(sk) || 0) + 1);
			}
		}
	}
	const idf = (t) => Math.log((effectiveN + 1) / ((df.get(t) || 0) + 1)) + 0.5;
	const shelfIdf = (shelf, t) => {
		const shN = shelfSize.get(shelf) || N;
		const shEffN = Math.max(shN, 20);
		const localDf = shelfDf.get(`${shelf}\0${t}`) || 0;
		return Math.log((shEffN + 1) / (localDf + 1)) + 0.5;
	};
	return { docs, postings, shelfSize, shelfDf, df, idf, shelfIdf, N, effectiveN, droppedCasual, droppedBloat };
}

function computeMetadataWeight(card, { nowMs, recencyWeight, severityWeight, trustWeight }) {
	let bonus = 0;
	if (severityWeight) {
		const sev = Number(card.sev);
		if (Number.isFinite(sev) && sev > 1.0) {
			bonus += Math.min(0.6, (sev - 1.0) * 0.25);
		}
	}
	if (recencyWeight) {
		const tsRaw = card.eventAt || card.recordedAt;
		const ts = tsRaw ? Date.parse(String(tsRaw)) : NaN;
		if (Number.isFinite(ts)) {
			const ageDays = Math.max(0, (nowMs - ts) / MS_PER_DAY);
			bonus += Math.max(0, 0.35 * Math.exp(-ageDays / 30));
		}
	}
	let trustMult = 1.0;
	if (trustWeight) {
		const tr = Number(card.trust);
		if (Number.isFinite(tr)) {
			trustMult = Math.max(0.85, Math.min(1.05, 0.90 + tr * 0.10));
		}
	}
	return { bonus, trustMult };
}

export function runAdaptiveLocalRecall(index, queryText, {
	shelf = null,
	topK = 3,
	minScore = 10.5,
	nowMs = Date.now(),
	recencyWeight = true,
	severityWeight = true,
	trustWeight = true,
} = {}) {
	const t0 = performance.now();
	const q = String(queryText || '').trim();
	if (!index || !Array.isArray(index.docs) || index.docs.length === 0 || !q) {
		return { abstain: true, hits: [], latencyMs: performance.now() - t0 };
	}
	if (isDirectiveNegation(q) || (NEGATION_SUPPRESS_RE.test(q) && !hasSafetyObject(q))) {
		return { abstain: true, hits: [], latencyMs: performance.now() - t0 };
	}

	const qToks = tokenizeRecall(q);
	const qUnique = [...new Set(qToks)];
	if (qUnique.length === 0) {
		return { abstain: true, hits: [], latencyMs: performance.now() - t0 };
	}
	const qSet = new Set(qUnique);
	const qBigrams = new Set();
	for (let i = 0; i < qToks.length - 1; i += 1) {
		qBigrams.add(`${qToks[i]} ${qToks[i + 1]}`);
	}

	const hasInvertedIndex = index.postings instanceof Map && index.shelfSize instanceof Map && index.shelfDf instanceof Map;
	const maxDfRatio = index.N <= 5 ? 1.0 : (index.N < 15 ? 0.65 : 0.30);

	let candidateDocs;
	if (hasInvertedIndex) {
		const candidateIdxSet = new Set();
		for (const t of qUnique) {
			const list = index.postings.get(t);
			if (!list) continue;
			for (let j = 0; j < list.length; j += 1) {
				candidateIdxSet.add(list[j]);
			}
		}
		if (candidateIdxSet.size === 0) {
			return { abstain: true, hits: [], latencyMs: performance.now() - t0 };
		}
		candidateDocs = [];
		for (const idx of candidateIdxSet) {
			const d = index.docs[idx];
			if (!d) continue;
			if (shelf && d.shelf !== shelf) continue;
			candidateDocs.push(d);
		}
	} else {
		const rareQueryToksLegacy = qUnique.filter((t) => {
			const r = (index.df.get(t) || 0) / index.N;
			return r > 0 && r <= maxDfRatio;
		});
		if (rareQueryToksLegacy.length === 0) {
			return { abstain: true, hits: [], latencyMs: performance.now() - t0 };
		}
		candidateDocs = index.docs;
	}

	const scored = [];
	for (const doc of candidateDocs) {
		const docShelf = doc.shelf || 'default';
		const shN = hasInvertedIndex ? (index.shelfSize.get(docShelf) || index.N) : index.N;
		const shMaxDfRatio = shN <= 5 ? 1.0 : (shN < 15 ? 0.65 : 0.30);
		const getLocalDf = (t) => (hasInvertedIndex
			? (index.shelfDf.get(`${docShelf}\0${t}`) || 0)
			: (index.df.get(t) || 0));
		const getLocalIdf = (t) => (hasInvertedIndex && typeof index.shelfIdf === 'function'
			? index.shelfIdf(docShelf, t)
			: index.idf(t));

		const rareQueryToks = qUnique.filter((t) => {
			const ldf = getLocalDf(t);
			return ldf > 0 && (ldf / shN) <= shMaxDfRatio;
		});
		if (rareQueryToks.length === 0) continue;

		const titleHits = rareQueryToks.filter((t) => doc.titleSet.has(t));
		const allHits = rareQueryToks.filter((t) => doc.allSet.has(t));
		let bestPhraseScore = 0;
		let phraseAnchorPass = false;
		for (const sp of doc.stickyPhrases) {
			const matched = sp.toks.filter((t) => qSet.has(t));
			const nonVagueMatched = matched.filter((t) => !STRICT_VAGUE_WORDS.has(t));
			const rareMatched = matched.filter((t) => {
				const ldf = getLocalDf(t);
				return ldf > 0 && (ldf / shN) <= shMaxDfRatio;
			});
			if (matched.length >= 2 && nonVagueMatched.length >= 2 && rareMatched.length >= 1) {
				const cov = matched.length / sp.toks.length;
				const pIdf = matched.reduce((s, t) => s + getLocalIdf(t), 0);
				const pScore = pIdf * (1.2 + cov * 0.8);
				if (pScore > bestPhraseScore) {
					bestPhraseScore = pScore;
					if (pIdf >= 5.2 && (cov >= 0.5 || matched.length >= 3)) phraseAnchorPass = true;
				}
			}
		}
		if (allHits.length === 0 && bestPhraseScore === 0) continue;

		const titleIdfSum = titleHits.reduce((s, t) => s + getLocalIdf(t), 0);
		const bodyIdfSum = allHits.reduce((s, t) => s + getLocalIdf(t), 0);
		let bigramHits = 0;
		for (const bg of qBigrams) {
			if (doc.titleBigrams.has(bg)) bigramHits += 1;
		}
		const hasExactRareEntity = titleHits.some(
			(t) => (getLocalDf(t) || 99) <= 2 && (t.includes('-') || t.includes('_') || /\d/.test(t) || t.length >= 9),
		);
		const lexicalAnchorPass = (titleHits.length >= 2 && titleIdfSum >= 5.2)
			|| (bigramHits >= 1 && titleIdfSum >= 4.5)
			|| (hasExactRareEntity && allHits.length >= 2);
		if (!lexicalAnchorPass && !phraseAnchorPass) continue;

		const lexicalScore = titleIdfSum * 1.4 + bodyIdfSum * 0.4 + bigramHits * 3.0 + (hasExactRareEntity ? 2.5 : 0);
		const baseScore = Math.max(lexicalScore, bestPhraseScore * 1.35 + lexicalScore * 0.25);
		const { bonus, trustMult } = computeMetadataWeight(doc.card, { nowMs, recencyWeight, severityWeight, trustWeight });
		const finalScore = Math.round(((baseScore + bonus) * trustMult) * 1000) / 1000;
		scored.push({
			id: doc.card.id,
			card: doc.card,
			score: finalScore,
			matchedTokens: allHits,
			viaSticky: phraseAnchorPass && !lexicalAnchorPass,
		});
	}

	if (scored.length === 0) {
		return { abstain: true, hits: [], latencyMs: performance.now() - t0 };
	}
	scored.sort((a, b) => b.score - a.score || (a.id < b.id ? -1 : 1));
	if (scored[0].score < minScore) {
		return { abstain: true, hits: [], latencyMs: performance.now() - t0 };
	}
	const hits = scored.filter((s, i) => i === 0 || (i < topK && s.score >= scored[0].score * 0.78));
	return { abstain: false, hits, latencyMs: performance.now() - t0 };
}

// ---------------------------------------------------------------------------
// 3. Gated Lexical RRF (Bedrock char3Grams + Saturating BM25)
// ---------------------------------------------------------------------------

const RRF_GENERIC_NOISE_WORDS = new Set([
	'unrelated', 'query', 'queries', 'word', 'words', 'text', 'thing', 'things', 'stuff',
	'random', 'test', 'tests', 'testing', 'check', 'checks', 'checking', 'file', 'files',
	'code', 'line', 'lines', 'issue', 'issues', 'error', 'errors', 'help', 'info', 'data',
	'item', 'items', 'note', 'notes', 'card', 'cards', 'rule', 'rules', 'change', 'changes',
	'update', 'value', 'values', 'list', 'name', 'names', 'path', 'paths', 'type', 'types',
	'mode', 'state', 'time', 'today', 'tomorrow', 'hello', 'thanks', 'please', 'something',
	'anything', 'nothing', 'question', 'answer', 'problem', 'generic', 'noise', 'example',
	'sample', 'dummy', 'other', 'another', 'work', 'works', 'working', 'need', 'needs',
	'want', 'wants', 'good', 'bad', 'best', 'why', 'status', 'detail', 'details', 'plain',
	'short', 'long', 'first', 'last', 'next', 'back', 'still', 'hey', 'morning', 'sounds',
]);

export function extractQuerySignalTokens(text) {
	return [...new Set(
		tokenizeSubject(text).filter((t) => t.length >= 3 && !RRF_GENERIC_NOISE_WORDS.has(t)),
	)];
}

export function cardSearchText(c) {
	if (!c || typeof c !== 'object') return '';
	return `${c.id || ''} ${c.cue || c.do || ''} ${c.note || ''} ${(Array.isArray(c.tags) ? c.tags : []).join(' ')} ${(Array.isArray(c.files) ? c.files : []).join(' ')}`.trim();
}

export function buildBedrockChar3Index(cards, char3GramsFn) {
	const list = Array.isArray(cards) ? cards : [];
	if (typeof char3GramsFn !== 'function' || list.length === 0) {
		return { query: () => [] };
	}
	const N = list.length || 1;
	const df = new Map();
	const docGrams = [];
	for (const c of list) {
		const gSet = char3GramsFn(cardSearchText(c));
		docGrams.push({ card: c, gSet });
		for (const g of gSet) df.set(g, (df.get(g) || 0) + 1);
	}
	const docs = docGrams.map(({ card, gSet }) => {
		let normSq = 0;
		const weights = new Map();
		for (const g of gSet) {
			const idf = Math.log((N + 1) / ((df.get(g) || 0) + 1)) + 1;
			weights.set(g, idf);
			normSq += idf * idf;
		}
		return { card, gSet, weights, norm: Math.sqrt(normSq) || 1 };
	});

	function query(queryText, { topK = 10, allowedIds = null } = {}) {
		const qSet = char3GramsFn(queryText);
		if (!qSet || qSet.size === 0) return [];
		let qNormSq = 0;
		const qWeights = new Map();
		for (const g of qSet) {
			const d = df.get(g);
			if (!d) continue;
			const idf = Math.log((N + 1) / (d + 1)) + 1;
			qWeights.set(g, idf);
			qNormSq += idf * idf;
		}
		const qNorm = Math.sqrt(qNormSq);
		if (qNorm === 0) return [];

		const out = [];
		for (const d of docs) {
			if (allowedIds && !allowedIds.has(d.card.id)) continue;
			let dot = 0;
			let inter = 0;
			for (const [g, qw] of qWeights.entries()) {
				const dw = d.weights.get(g);
				if (dw) {
					dot += qw * dw;
					inter += 1;
				}
			}
			if (dot > 0) {
				const cos = dot / (qNorm * d.norm);
				const jaccard = inter / (qSet.size + d.gSet.size - inter);
				out.push({ id: d.card.id, card: d.card, score: cos, jaccard, inter });
			}
		}
		out.sort((a, b) => b.score - a.score || (a.id < b.id ? -1 : 1));
		return out.slice(0, topK);
	}

	return { query };
}

export function fuseGatedLexicalRrf({
	queryText,
	activeCards,
	primaryAbstain = true,
	primaryRanked = [],
	char3GramsFn,
	isChitchatFn = null,
	abstainThreshold = 4.0,
	topK = 5,
	char3Index = null,
} = {}) {
	const qStr = String(queryText || '').trim();
	if (!qStr || (typeof isChitchatFn === 'function' && isChitchatFn(qStr))) {
		return { abstain: true, ranked: [], usedRrf: false };
	}

	const signalTokens = extractQuerySignalTokens(qStr);
	if (signalTokens.length === 0) {
		return { abstain: true, ranked: [], usedRrf: false };
	}

	const cards = Array.isArray(activeCards) ? activeCards : [];
	if (cards.length === 0) {
		return { abstain: true, ranked: [], usedRrf: false };
	}

	const activeIdSet = new Set(cards.map((c) => c.id));
	const byId = new Map(cards.map((c) => [c.id, c]));

	const bm25Res = scoreBm25Saturating(qStr, cards, { abstainCoverageFloor: 0.12 });
	const c3Idx = char3Index || buildBedrockChar3Index(cards, char3GramsFn);
	const c3Hits = c3Idx.query(qStr, { topK: 10, allowedIds: activeIdSet });

	const wordSetOf = (c) => new Set(cardSearchText(c).toLowerCase().split(/[^a-z0-9_./-]+/).filter(Boolean));
	const sigOverlap = (c) => {
		const ws = wordSetOf(c);
		return signalTokens.filter((tok) => ws.has(tok) || (tok.length >= 5 && [...ws].some((w) => w.startsWith(tok.slice(0, 5))))).length;
	};

	const c3ScoreById = new Map(c3Hits.map((h) => [h.id, h.score]));
	const bm25ById = new Map(bm25Res.results.map((h) => [h.id, h]));

	const pRanked = primaryAbstain ? [] : (Array.isArray(primaryRanked) ? primaryRanked : []);
	const topPrimary = pRanked[0];

	if (
		!primaryAbstain
		&& pRanked.length === 1
		&& topPrimary
		&& topPrimary.card
		&& !topPrimary.viaBm25
		&& topPrimary.score >= 5.5
		&& sigOverlap(topPrimary.card) >= Math.min(2, signalTokens.length)
	) {
		return { abstain: false, ranked: pRanked, usedRrf: false };
	}

	const validPrimary = pRanked.filter((rItem) => {
		if (!rItem || !rItem.card) return false;
		const c = rItem.card;
		const ov = sigOverlap(c);
		const c3s = c3ScoreById.get(c.id) || 0;
		const bms = bm25ById.get(c.id)?.bm25 || 0;
		if (!rItem.viaBm25 && ov >= 1 && (c3s >= 0.10 || bms >= 2.0)) return true;
		return (ov >= 2 && (c3s >= 0.10 || bms >= 2.5)) || (ov >= 1 && c3s >= 0.20 && bms >= 3.0);
	});

	const strongBm25 = bm25Res.results.filter((h) => {
		const ov = sigOverlap(h.doc);
		return (ov >= 2 && h.bm25 >= 1.8) || (ov >= 1 && h.bm25 >= 3.5 && (c3ScoreById.get(h.id) || 0) >= 0.14);
	});

	const strongC3 = c3Hits.filter((h) => {
		const ov = sigOverlap(h.card);
		return (h.score >= 0.22 && ov >= 1)
			|| (h.score >= 0.14 && ov >= 2)
			|| (h.score >= 0.30 && h.jaccard >= 0.14);
	});

	if (validPrimary.length === 0 && strongBm25.length === 0 && strongC3.length === 0) {
		return { abstain: true, ranked: [], usedRrf: true };
	}

	const RRF_K = 20;
	const rrf = new Map();
	const addRrf = (id, rank, weight) => {
		if (!activeIdSet.has(id)) return;
		rrf.set(id, (rrf.get(id) || 0) + weight / (RRF_K + rank + 1));
	};

	validPrimary.forEach((rItem, idx) => addRrf(rItem.card.id, idx, 1.35));
	strongBm25.slice(0, 6).forEach((h, idx) => addRrf(h.id, idx, 1.0));
	strongC3.slice(0, 6).forEach((h, idx) => addRrf(h.id, idx, 1.25));

	const primaryById = new Map(validPrimary.map((r) => [r.card.id, r]));
	const fused = [...rrf.entries()]
		.map(([id, score]) => {
			const card = byId.get(id);
			const ov = sigOverlap(card);
			const c3s = c3ScoreById.get(id) || 0;
			const orig = primaryById.get(id);
			return { id, card, score, ov, c3s, orig };
		})
		.filter((x) => x.ov >= 1 || x.c3s >= 0.28)
		.sort((a, b) => b.score - a.score || b.c3s - a.c3s || (a.id < b.id ? -1 : 1));

	if (fused.length === 0) {
		return { abstain: true, ranked: [], usedRrf: true };
	}

	const topScore = fused[0].score;
	const selected = fused.filter((x, i) => i === 0 || (i < topK && x.score >= topScore * 0.72));
	const ranked = selected.map((x) => ({
		...(x.orig || {}),
		card: x.card,
		score: Math.round((abstainThreshold + x.score * 20) * 1000) / 1000,
		viaRrf: true,
		rrfScore: Math.round(x.score * 10000) / 10000,
	}));

	return { abstain: ranked.length === 0, ranked, usedRrf: true };
}
