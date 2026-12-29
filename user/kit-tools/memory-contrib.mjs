// Intake #230 (v2.6.2 Piping, MEM-CONTRIB): Proven-value memory contribution attribution.
// Pure Node (node:* + kit modules), pure ASCII, zero deps, $0 LLM cost, rollbackLatchPath: null.
// Joins HMAC-verified curated shelf cards (psid/prole/pprov) against HMAC-verified cross-session mem:use events.
import { deriveCanonicalSessionKey, normalizeProvider, verifyMemoryRow } from './contracts.mjs';

export { deriveCanonicalSessionKey, normalizeProvider };

export const ROLLBACK_LATCH_PATH = null;
export const CONTRIB_KINDS = Object.freeze(['trap', 'recipe']);
export const ROLE_RE = /^[a-z][a-z0-9_-]{0,31}$/;
export const PSID_RE = /^[0-9a-f]{16}$/;
const PROHIBITED_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

function isObject(v) {
	return v !== null && typeof v === 'object' && !Array.isArray(v);
}

function round4(n) {
	return Math.round(n * 10000) / 10000;
}

export function isSafeRole(role) {
	return typeof role === 'string' && ROLE_RE.test(role) && !PROHIBITED_KEYS.has(role);
}

/**
 * Backward-compatible alias for deriveCanonicalSessionKey.
 */
export function deriveSessionKey192(provider, sessionId) {
	return deriveCanonicalSessionKey(provider, sessionId);
}

/**
 * Strictly require canonical 16-hex session key so raw UUIDs or unnormalized IDs
 * can never silently bypass self-citation detection.
 */
function extractConsumerSession(ev) {
	const raw = ev.sk ?? ev.sessionKey ?? '';
	if (typeof raw !== 'string') return '';
	const trimmed = raw.trim();
	return PSID_RE.test(trimmed) ? trimmed : '';
}

function isUseEvent(ev) {
	return isObject(ev) && ev.kind === 'mem:use';
}

/**
 * Deterministically attribute proven-value memory contributions (Contributed / Reused)
 * per agent role at $0 LLM cost, with strict anti-gaming invariants:
 * - When requireSigned is true, every L3 card and event must pass HMAC verifyMemoryRow(row, key).
 * - Runtime-attached _layer === 'L3' metadata from loadShelf() is stripped on a shallow copy before
 *   HMAC verification without weakening verification on any persisted card field; L1/L2 seed IDs are
 *   collected into seedIds first so an L3 card can never squat a live L1/L2 card ID.
 * - First-writer-wins per card.id prevents duplicate-id attribution hijacking, while all observed
 *   author psids for an id are tracked so self-citations against any author are blocked.
 * - Only curated trap|recipe cards with valid psid + prole (and b === 0 when present) count.
 * - Tombstoned cards are excluded from both Contributed and Reused.
 * - Only HMAC-verified cross-session mem:use events with verified === true, canonical 16-hex sk, and
 *   absent or 'L3' ev.layer count (non-L3 ev.layer events are ignored once #208 emits layer).
 * - Per-session deduplication ensures repeated cites in one session count at most once per card.
 */
export function summarizeContributions({
	cards = [],
	events = [],
	tombstonedIds = null,
	key = null,
	requireSigned = true,
} = {}) {
	const byRole = Object.create(null);
	const byCard = Object.create(null);
	const totals = {
		contributed: 0,
		reused: 0,
		provenCards: 0,
		unattributedCards: 0,
		duplicateCardRows: 0,
		ignoredSeedIdCollision: 0,
		ignoredTampered: 0,
		ignoredSelfCite: 0,
		ignoredDuplicate: 0,
		ignoredUnverified: 0,
		ignoredNonUse: 0,
		ignoredNonL3Event: 0,
		ignoredTombstoned: 0,
		ignoredUnknownCard: 0,
	};

	if (requireSigned && (key === null || key === undefined)) {
		return { ok: false, fault: 'NULL_KEY', byRole, byCard, totals, rollbackLatchPath: ROLLBACK_LATCH_PATH };
	}

	const gone = tombstonedIds instanceof Set
		? tombstonedIds
		: new Set(Array.isArray(tombstonedIds) ? tombstonedIds : []);

	const cardList = Array.isArray(cards) ? cards : [];
	const seedIds = new Set();
	for (const card of cardList) {
		if (!isObject(card)) continue;
		if (card._layer === 'L1' || card._layer === 'L2') {
			if (typeof card.id === 'string' && card.id.trim() !== '') {
				seedIds.add(card.id.trim());
			}
		}
	}

	const seenCardIds = new Set();
	const cardIndex = new Map();
	const authorPsidsByCard = new Map();
	for (const card of cardList) {
		if (!isObject(card)) {
			totals.ignoredTampered += 1;
			continue;
		}
		if (card._layer === 'L1' || card._layer === 'L2') continue;
		let verifyTarget = card;
		if (card._layer === 'L3') {
			verifyTarget = { ...card };
			delete verifyTarget._layer;
		}
		if (requireSigned && !verifyMemoryRow(verifyTarget, key)) {
			totals.ignoredTampered += 1;
			continue;
		}
		if (typeof card.id !== 'string' || card.id.trim() === '') continue;
		const id = card.id.trim();
		if (PROHIBITED_KEYS.has(id)) continue;
		if (seedIds.has(id)) {
			totals.ignoredSeedIdCollision += 1;
			continue;
		}
		if (gone.has(id)) {
			cardIndex.delete(id);
			continue;
		}
		if (typeof card.psid === 'string' && PSID_RE.test(card.psid)) {
			let psids = authorPsidsByCard.get(id);
			if (!psids) {
				psids = new Set();
				authorPsidsByCard.set(id, psids);
			}
			psids.add(card.psid);
		}
		if (seenCardIds.has(id)) {
			totals.duplicateCardRows += 1;
			continue;
		}
		seenCardIds.add(id);
		if (!CONTRIB_KINDS.includes(card.kind)) continue;
		if (card.b !== undefined && card.b !== 0) continue;
		cardIndex.set(id, verifyTarget);
	}

	const attributedCards = new Map();
	for (const [id, card] of cardIndex.entries()) {
		const hasPsid = typeof card.psid === 'string' && PSID_RE.test(card.psid);
		const hasRole = isSafeRole(card.prole);
		if (!hasPsid || !hasRole) {
			totals.unattributedCards += 1;
			continue;
		}
		const role = card.prole;
		const prov = normalizeProvider(card.pprov);
		if (!Object.hasOwn(byRole, role)) {
			byRole[role] = {
				role,
				contributed: 0,
				reused: 0,
				provenCards: 0,
				reuseRate: 0,
				providers: Object.create(null),
			};
		}
		byRole[role].contributed += 1;
		if (prov) byRole[role].providers[prov] = (byRole[role].providers[prov] || 0) + 1;
		totals.contributed += 1;
		byCard[id] = {
			id,
			kind: card.kind,
			prole: role,
			pprov: prov,
			psid: card.psid,
			reusedSessions: 0,
		};
		attributedCards.set(id, byCard[id]);
	}

	const seenCardSession = new Set();
	for (const ev of Array.isArray(events) ? events : []) {
		if (!isObject(ev)) {
			totals.ignoredUnverified += 1;
			continue;
		}
		if (!isUseEvent(ev)) {
			totals.ignoredNonUse += 1;
			continue;
		}
		if (ev.layer !== undefined && ev.layer !== 'L3') {
			totals.ignoredNonL3Event += 1;
			continue;
		}
		if (ev.verified !== true) {
			totals.ignoredUnverified += 1;
			continue;
		}
		if (requireSigned && !verifyMemoryRow(ev, key)) {
			totals.ignoredUnverified += 1;
			continue;
		}
		const cardId = typeof ev.cardId === 'string' ? ev.cardId.trim() : '';
		if (!cardId || PROHIBITED_KEYS.has(cardId)) {
			totals.ignoredUnverified += 1;
			continue;
		}
		if (gone.has(cardId)) {
			totals.ignoredTombstoned += 1;
			continue;
		}
		const entry = attributedCards.get(cardId);
		if (!entry) {
			totals.ignoredUnknownCard += 1;
			continue;
		}

		const consumerSk = extractConsumerSession(ev);
		if (!consumerSk) {
			totals.ignoredUnverified += 1;
			continue;
		}
		const knownAuthors = authorPsidsByCard.get(cardId);
		if (consumerSk === entry.psid || (knownAuthors && knownAuthors.has(consumerSk))) {
			totals.ignoredSelfCite += 1;
			continue;
		}
		const dedupKey = `${cardId}\0${consumerSk}`;
		if (seenCardSession.has(dedupKey)) {
			totals.ignoredDuplicate += 1;
			continue;
		}
		seenCardSession.add(dedupKey);
		if (entry.reusedSessions === 0) {
			byRole[entry.prole].provenCards += 1;
			totals.provenCards += 1;
		}
		entry.reusedSessions += 1;
		byRole[entry.prole].reused += 1;
		totals.reused += 1;
	}

	for (const role of Object.keys(byRole)) {
		const row = byRole[role];
		row.reuseRate = row.contributed > 0 ? round4(row.reused / row.contributed) : 0;
	}

	return { ok: true, fault: null, byRole, byCard, totals, rollbackLatchPath: ROLLBACK_LATCH_PATH };
}

/**
 * Plain-ASCII Tab 7 Agent hit rates cell formatter ("Contributed / Reused").
 */
export function formatContribCell(entry) {
	if (!isObject(entry)) return '--';
	const c = Number.isSafeInteger(entry.contributed) && entry.contributed >= 0 ? entry.contributed : 0;
	const r = Number.isSafeInteger(entry.reused) && entry.reused >= 0 ? entry.reused : 0;
	return `${c} / ${r}`;
}
