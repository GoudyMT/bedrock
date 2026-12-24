// U2 (EVT-0461 P2 C3 + P3 S2): Guarded Utility Decay, Anti-Goodhart Revival,
// Stage-Routed Quotas, Negation-Aware Recipe Merge, and Base-Branch ADR North Stars.
// Pure Node, zero sqlite, zero daemons, fail-closed exitCode=2 (hookFault=true) on FS/TTY tamper.
import crypto from 'node:crypto';
import { createRequire } from 'node:module';
import { verifyMemoryRow } from './contracts.mjs';
const require = createRequire(import.meta.url);
const safeSpawn = require('./audits/safe-spawn.cjs');
import {
	assertSafeRegularFile,
	CARD_MAX_BYTES,
	L2_MAX_BYTES,
	MemorySecurityError,
	serializeCardRow,
	STAGE_CAPS,
} from './memory-core.mjs';
import { scanTextField } from './memory-curator.mjs';
import { verifyIntentCard, verifyIntentCardFile } from './memory-intent.mjs';
import { verifyCanaryReceipt, verifyCanaryReceiptFile } from './memory-canary.mjs';
import { triggerCanaryLeakKill } from './memory-kill.mjs';

export const REVIVAL_TRUST_THRESHOLD = 0.5;
export const REVIVAL_COOLDOWN_SESSIONS = 8;
export const REVIVAL_MAX_COUNT = 2;

export const QUOTA_RESERVE_BYTES = 450;
export const QUOTA_SPILL_SCORE = 10.5;

export const NORTH_STAR_MAX_PER_MODULE = 3;
export const NORTH_STAR_MAX_TOTAL = 20;
const NORTH_STAR_ROOT_MODULE = '__root__';
export const NORTH_STAR_PARA_MIN_BYTES = 24;
export const NORTH_STAR_PARA_MAX_BYTES = 400;
export const MUTE_HEADROOM_BYTES = 16;
export const MUTED_ADR_EDITED = 'muted_adr_edited';

const INVISIBLE_RE = /[\p{Cf}\p{Mn}\p{Me}\u115F\u1160\u3164\uFFA0\u200B-\u200F\u202A-\u202E\u2060-\u206F\uFE00-\uFE0F\uFEFF]/gu;
const SHA40 = /^[0-9a-f]{40}$/i;
const SHA64 = /^[0-9a-f]{64}$/i;
const FENCED_PATH_RE = /^(?:\/(?:opt|srv|var|cygdrive)\/|\/mnt\/[a-zA-Z]\/|smb:\/\/|file:\/\/|~(?:[\\/]|$)|\\\\|\/\/|[a-zA-Z]:|\/)/i;
const ADR_PATH_RE = /^docs\/(?:adr|adrs|decisions)\//i;
const CONTROL_CHAR_RE = /[\x00-\x1f\x7f]/;
const ACCEPTED_STATUS_RE = /^\s*(?:[-*]\s*)?(?:\*\*)?status(?:\*\*)?\s*:\s*(?:\*\*)?accepted(?:\*\*)?\s*$/im;

function isObject(v) {
	return v !== null && typeof v === 'object' && !Array.isArray(v);
}

function stripInv(text) {
	return String(text ?? '').replace(INVISIBLE_RE, '').normalize('NFKC').replace(INVISIBLE_RE, '');
}

function normCardText(card) {
	return stripInv(String(card?.cue || card?.do || '')).replace(/\s+/g, ' ').trim();
}

function round4(n) {
	return Math.round(n * 10000) / 10000;
}

function renderCardBlock(card) {
	const clean = (s) => String(s || '').replace(/[\x00-\x1f\x7f]/g, ' ').replace(/\s+/g, ' ').trim();
	const cue = clean(card.cue || card.do || '');
	const note = card.note ? clean(card.note) : '';
	let line = `[${clean(card.id)}|${clean(card.kind)}] ${cue}`;
	if (note) line += ` -- ${note}`;
	if (Buffer.byteLength(line, 'utf8') > QUOTA_RESERVE_BYTES) {
		line = `${line.slice(0, QUOTA_RESERVE_BYTES - 3)}...`;
	}
	return line;
}

// Which signed outcome rows may back which lifecycle event: a mem:miss row (or any other kind) never saves or revives a card.
const EVIDENCE_KINDS = Object.freeze(['mem:outcome', 'mem:ack']);
const EVIDENCE_OUTCOMES = Object.freeze({
	verified_save: Object.freeze(['verified_save']),
	revive: Object.freeze(['verified_save']),
	verified_failure: Object.freeze(['verified_failure']),
});
const ALL_EVIDENCE_OUTCOMES = Object.freeze([...new Set(Object.values(EVIDENCE_OUTCOMES).flat())]);

/**
 * Anti-Goodhart evidence check: requires a valid HMAC-signed evRef that names the same session, the same card
 * (evRef.cardId must equal the card under change), a mem:outcome or mem:ack row, and the outcome the event type needs;
 * rejects duplicate sessions when seenSessions is supplied.
 *
 * Args:
 *     event: lifecycle event carrying sessionId and a signed evRef
 *     keyOrRing: HMAC key, Map or object ring of keys by kid
 *     opts: { seenSessions, cardId, eventType } - cardId defaults to event.cardId, eventType to event.type
 *
 * Returns:
 *     { ok, reason }
 */
export function verifyEvidenceEvent(event, keyOrRing, { seenSessions = null, cardId = null, eventType = null } = {}) {
	if (!isObject(event)) return { ok: false, reason: 'event_not_object' };
	if (typeof event.sessionId !== 'string' || event.sessionId.trim() === '') {
		return { ok: false, reason: 'missing_session_id' };
	}
	if (!isObject(event.evRef)) {
		return { ok: false, reason: 'missing_ev_ref' };
	}
	if (keyOrRing === null || keyOrRing === undefined) {
		return { ok: false, reason: 'missing_signing_key' };
	}
	if (!verifyMemoryRow(event.evRef, keyOrRing)) {
		return { ok: false, reason: 'invalid_ev_ref_hmac' };
	}
	if (event.evRef.sessionId !== event.sessionId) {
		return { ok: false, reason: 'session_id_mismatch' };
	}
	if (event.evRef.cardId === undefined) {
		return { ok: false, reason: 'missing_ev_ref_card_id' };
	}
	if (typeof event.evRef.cardId !== 'string' || event.evRef.cardId.trim() === '') {
		return { ok: false, reason: 'invalid_ev_ref_card_id' };
	}
	const expectedCardId = cardId ?? event.cardId;
	if (typeof expectedCardId !== 'string' || expectedCardId === '') {
		return { ok: false, reason: 'missing_expected_card_id' };
	}
	if (event.evRef.cardId !== expectedCardId) {
		return { ok: false, reason: 'ev_ref_card_id_mismatch' };
	}
	if (!EVIDENCE_KINDS.includes(event.evRef.kind)) {
		return { ok: false, reason: 'ev_ref_kind_mismatch' };
	}
	const type = eventType ?? event.type;
	const allowedOutcomes = Object.hasOwn(EVIDENCE_OUTCOMES, type) ? EVIDENCE_OUTCOMES[type] : ALL_EVIDENCE_OUTCOMES;
	if (typeof event.evRef.outcome !== 'string' || !allowedOutcomes.includes(event.evRef.outcome)) {
		return { ok: false, reason: 'ev_ref_outcome_mismatch' };
	}
	if (seenSessions && seenSessions.has(event.sessionId)) {
		return { ok: false, reason: 'duplicate_session' };
	}
	return { ok: true, reason: null };
}

function computeRevivalAnchor(card) {
	const vals = [card.lastDemote, card.lastRevive, card.mutedAt].filter((v) => typeof v === 'number' && Number.isFinite(v));
	return vals.length > 0 ? Math.max(...vals) : null;
}

/**
 * U8 (#176 C2 + #181): Verify owner intent HMAC card and memory-canary receipt fail-closed
 * before lifecycle transitions. Trips the L1 kill switch when canary fails/leaks and killPath/killOpts is set.
 */
export function verifyLifecycleGuards(opts = {}) {
	const checkIntent = opts.requireIntent === true || opts.intentPath !== undefined || opts.intentCard !== undefined;
	const checkCanary = opts.requireCanary === true || opts.canaryReceiptPath !== undefined || opts.canaryReceipt !== undefined;

	let canaryRes = null;
	let killResult = null;
	if (checkCanary) {
		const canaryOpts = {
			expectedHeadSha: opts.expectedHeadSha,
			keyPath: opts.canaryKeyPath !== undefined ? opts.canaryKeyPath : opts.keyPath,
			commonDir: opts.commonDir,
			claudeHome: opts.claudeHome,
			homeDir: opts.homeDir,
			repoRoot: opts.repoRoot,
			recordName: opts.recordName,
			stopAt: opts.stopAt,
			logger: opts.logger,
		};
		if (opts.canaryReceiptPath !== undefined && opts.canaryReceiptPath !== null) {
			canaryRes = verifyCanaryReceiptFile(opts.canaryReceiptPath, canaryOpts);
		} else if (opts.canaryReceipt !== undefined && opts.canaryReceipt !== null) {
			canaryRes = verifyCanaryReceipt(opts.canaryReceipt, canaryOpts);
		} else {
			canaryRes = {
				ok: false,
				allowed: false,
				leaked: false,
				reason: 'missing_receipt',
				code: 'MISSING_RECEIPT',
				receipt: null,
			};
		}

		if (!canaryRes.ok && (opts.killPath || opts.killOpts)) {
			const kOpts = isObject(opts.killOpts) ? opts.killOpts : {};
			killResult = triggerCanaryLeakKill({
				...kOpts,
				killPath: opts.killPath || kOpts.killPath,
				receiptPath: opts.canaryReceiptPath,
				receipt: opts.canaryReceipt,
				expectedHeadSha: opts.expectedHeadSha,
				keyPath: canaryOpts.keyPath,
				commonDir: opts.commonDir,
				claudeHome: opts.claudeHome,
				homeDir: opts.homeDir,
				repoRoot: opts.repoRoot,
				recordName: opts.recordName,
				stopAt: opts.stopAt,
				logger: opts.logger,
			});
		}
	}

	let intentRes = null;
	if (checkIntent) {
		const intentOpts = {
			keyPath: opts.intentKeyPath !== undefined ? opts.intentKeyPath : opts.keyPath,
			commonDir: opts.commonDir,
			claudeHome: opts.claudeHome,
			homeDir: opts.homeDir,
			repoRoot: opts.repoRoot,
			recordName: opts.recordName,
			stopAt: opts.stopAt,
			now: opts.now,
			requiredScope: opts.requiredScope,
			logger: opts.logger,
		};
		if (opts.intentPath !== undefined && opts.intentPath !== null) {
			intentRes = verifyIntentCardFile(opts.intentPath, intentOpts);
		} else if (opts.intentCard !== undefined && opts.intentCard !== null) {
			intentRes = verifyIntentCard(opts.intentCard, intentOpts);
		} else {
			intentRes = {
				ok: false,
				allowed: false,
				reason: 'missing_intent',
				code: 'MISSING_INTENT',
				card: null,
			};
		}
	}

	if (intentRes && !intentRes.ok) {
		return {
			ok: false,
			allowed: false,
			blocked: true,
			leaked: Boolean(canaryRes && canaryRes.leaked),
			reason: `intent_denied:${intentRes.reason}`,
			code: intentRes.code || 'INTENT_DENIED',
			intent: intentRes,
			canary: canaryRes,
			killResult,
		};
	}

	if (canaryRes && !canaryRes.ok) {
		return {
			ok: false,
			allowed: false,
			blocked: true,
			leaked: Boolean(canaryRes.leaked),
			reason: `canary_denied:${canaryRes.reason}`,
			code: canaryRes.code || 'CANARY_DENIED',
			intent: intentRes,
			canary: canaryRes,
			killResult,
		};
	}

	return {
		ok: true,
		allowed: true,
		blocked: false,
		leaked: false,
		reason: null,
		code: null,
		intent: intentRes,
		canary: canaryRes,
		killResult: null,
	};
}

/**
 * Apply a lifecycle event with BOTH owner intent card and memory-canary receipt unconditionally required.
 */
export function applyGuardedLifecycleEvent(card, event, opts = {}) {
	return applyLifecycleEvent(card, event, {
		...opts,
		requireIntent: true,
		requireCanary: true,
	});
}

/**
 * P2 C3 Arm2 Guarded Utility Decay transition.
 * - everMm is persistent and never cleared once set.
 * - pendingMm is cleared on BOTH demotion and revival.
 * - verified_failure demotes identically across receipt and sim paths (Fable R4 #4).
 * - Revival requires trust < 0.5, 8-session cooldown from max(lastDemote, lastRevive, mutedAt), and cap <= 2.
 */
export function applyLifecycleEvent(card, event, opts = {}) {
	if (opts.statePath) {
		assertSafeRegularFile(opts.statePath, { maxBytes: L2_MAX_BYTES * 4, stopAt: opts.stopAt || null });
	}
	if (opts.requireTty && opts.isTty !== true) {
		throw new MemorySecurityError('non-TTY lifecycle mutation rejected', 'NON_TTY_REJECTED');
	}
	if (!isObject(card)) {
		return { ok: false, reason: 'card_not_object', card: null };
	}
	if (!isObject(event) || typeof event.type !== 'string') {
		return { ok: false, reason: 'invalid_event', card: { ...card } };
	}

	const hasIntentGuard = opts.requireIntent === true || opts.intentPath !== undefined || opts.intentCard !== undefined;
	const hasCanaryGuard = opts.requireCanary === true || opts.canaryReceiptPath !== undefined || opts.canaryReceipt !== undefined;
	if (hasIntentGuard || hasCanaryGuard) {
		const guard = verifyLifecycleGuards(opts);
		if (!guard.ok) {
			return {
				ok: false,
				blocked: true,
				leaked: guard.leaked,
				reason: guard.reason,
				code: guard.code,
				intent: guard.intent,
				canary: guard.canary,
				killResult: guard.killResult,
				card: { ...card },
			};
		}
	}

	const next = {
		...card,
		trust: Number.isFinite(card.trust) ? card.trust : 1.0,
		everMm: Boolean(card.everMm),
		pendingMm: Boolean(card.pendingMm),
		muted: Boolean(card.muted),
		mutedAt: typeof card.mutedAt === 'number' ? card.mutedAt : null,
		lastDemote: typeof card.lastDemote === 'number' ? card.lastDemote : null,
		lastRevive: typeof card.lastRevive === 'number' ? card.lastRevive : null,
		revivalCount: Number.isInteger(card.revivalCount) && card.revivalCount >= 0 ? card.revivalCount : 0,
		verifiedSessions: Array.isArray(card.verifiedSessions) ? [...card.verifiedSessions] : [],
	};
	const validSessionNumber = typeof event.session === 'number' && Number.isFinite(event.session) && event.session >= 0 && event.session <= Number.MAX_SAFE_INTEGER;
	const validSessionString = typeof event.session === 'string' && event.session.trim().length > 0 && event.session.length <= 64 && !CONTROL_CHAR_RE.test(event.session);
	if (event.session !== undefined && !validSessionNumber && !validSessionString) {
		return { ok: false, reason: 'invalid_session', card: next };
	}
	if ((event.type === 'verified_failure' || event.type === 'verified_save' || event.type === 'revive') && !validSessionNumber && !validSessionString) {
		return { ok: false, reason: 'missing_or_invalid_session', card: next };
	}
	const sessionNum = validSessionNumber
		? event.session
		: (validSessionString && /^\d+$/.test(event.session.trim()) ? Number(event.session.trim()) : null);
	if (event.type === 'revive' && sessionNum === null) {
		return { ok: false, reason: 'invalid_session', card: next };
	}
	const session = sessionNum !== null ? sessionNum : 0;

	// C3-exempt North Stars backed by validated base-branch ADRs ignore utility decay.
	// NEVER trust card.adrPinned - require caller-validated opts.northStar.c3Exempt === true.
	if (next.kind === 'decision' && opts.northStar && opts.northStar.c3Exempt === true && event.type === 'verified_failure') {
		return { ok: true, exempted: true, reason: 'adr_north_star_exempt', card: next };
	}

	const requiresEvidence = event.type === 'verified_save'
		|| event.type === 'revive'
		|| (event.type === 'verified_failure' && opts.sim !== true);
	if (requiresEvidence) {
		const seenSet = new Set(next.verifiedSessions);
		const evCheck = verifyEvidenceEvent(event, opts.key, { seenSessions: seenSet, cardId: next.id });
		if (!evCheck.ok) {
			return { ok: false, reason: evCheck.reason, card: next };
		}
	}

	if (event.type === 'pending_miss' || event.type === 'miss') {
		next.everMm = true;
		next.pendingMm = true;
		return { ok: true, reason: null, card: next };
	}

	if (event.type === 'verified_failure') {
		// Identical demotion semantics for both receipt and sim paths (Fable R4 #4 parity).
		next.everMm = true;
		next.pendingMm = false; // Cleared on demotion; everMm stays true forever.
		next.trust = next.trust >= REVIVAL_TRUST_THRESHOLD
			? Math.max(0, round4(Math.min(next.trust - 0.6, 0.4)))
			: Math.max(0, round4(next.trust - 0.2));
		next.muted = true;
		next.mutedAt = session;
		next.lastDemote = session;
		next.demoteReason = 'verified_failure';
		if (event.sessionId && !next.verifiedSessions.includes(event.sessionId)) {
			next.verifiedSessions.push(event.sessionId);
		}
		return { ok: true, demoted: true, reason: null, card: next };
	}

	if (event.type === 'verified_save') {
		next.trust = Math.min(2.0, round4(next.trust + 0.1));
		if (event.sessionId && !next.verifiedSessions.includes(event.sessionId)) {
			next.verifiedSessions.push(event.sessionId);
		}
		return { ok: true, reason: null, card: next };
	}

	if (event.type === 'revive') {
		if (next.trust >= REVIVAL_TRUST_THRESHOLD) {
			return { ok: false, reason: 'trust_not_below_threshold', card: next };
		}
		if (next.muted !== true) {
			return { ok: false, reason: 'card_not_muted', card: next };
		}
		if (next.revivalCount >= REVIVAL_MAX_COUNT) {
			return { ok: false, reason: 'revival_cap_reached', card: next };
		}
		const anchor = computeRevivalAnchor(next);
		if (anchor !== null && session - anchor < REVIVAL_COOLDOWN_SESSIONS) {
			return { ok: false, reason: 'cooldown_active', card: next };
		}
		next.muted = false;
		next.pendingMm = false; // Cleared on revival; everMm stays true forever.
		next.lastRevive = session;
		next.revivalCount += 1;
		next.trust = Math.max(next.trust, 0.6);
		if (event.sessionId && !next.verifiedSessions.includes(event.sessionId)) {
			next.verifiedSessions.push(event.sessionId);
		}
		return { ok: true, revived: true, reason: null, card: next };
	}

	return { ok: false, reason: `unknown_event_type:${event.type}`, card: next };
}

/**
 * P3 S2 Arm 2 Stage-Routed Quotas with spillover.
 * - preCommit is strictly trap-only.
 * - Other stages reserve 1 slot per represented kind (up to reserveBytes), then spill
 *   remaining items ONLY when score >= spillScore (10.5) and budget allows.
 */
export function applyStageQuotas(ranked, {
	stage = 'cli',
	budgetBytes = null,
	reserveBytes = QUOTA_RESERVE_BYTES,
	spillScore = QUOTA_SPILL_SCORE,
} = {}) {
	if (typeof stage !== 'string' || !Object.hasOwn(STAGE_CAPS, stage)) {
		throw new MemorySecurityError(`unknown delivery stage: ${JSON.stringify(stage)}`, 'UNKNOWN_STAGE');
	}
	const stageBudget = budgetBytes !== null && budgetBytes !== undefined
		? budgetBytes
		: STAGE_CAPS[stage];

	if (!Array.isArray(ranked) || ranked.length === 0 || stageBudget <= 0) {
		return { selected: [], bytes: 0, stage, droppedReasons: {} };
	}

	const entries = ranked
		.map((item) => {
			const card = item.card || item;
			const score = Number.isFinite(item.score) ? item.score : 0;
			const block = renderCardBlock(card);
			return { entry: item, card, score, bytes: Buffer.byteLength(block, 'utf8') };
		})
		.filter((x) => x.card && x.card.id);

	const sortDesc = (a, b) => {
		if (b.score !== a.score) return b.score - a.score;
		return String(a.card.id) < String(b.card.id) ? -1 : (String(a.card.id) > String(b.card.id) ? 1 : 0);
	};

	const droppedReasons = {};
	let pool = entries;
	if (stage === 'preCommit') {
		pool = [];
		for (const x of entries) {
			if (x.card.kind === 'trap') pool.push(x);
			else droppedReasons[x.card.id] = 'precommit_trap_only';
		}
		pool.sort(sortDesc);
		const selected = [];
		let used = 0;
		for (const x of pool) {
			const sep = selected.length > 0 ? 1 : 0;
			if (used + sep + x.bytes > stageBudget) {
				droppedReasons[x.card.id] = 'budget_exceeded';
				continue;
			}
			selected.push(x.entry);
			used += sep + x.bytes;
		}
		return { selected, bytes: used, stage, droppedReasons };
	}

	const byKind = { trap: [], recipe: [], decision: [] };
	for (const x of pool) {
		if (byKind[x.card.kind]) byKind[x.card.kind].push(x);
	}

	const selected = [];
	const selectedIds = new Set();
	let used = 0;

	// Reserve one slot quota per represented kind in caller's ranked order (trap -> recipe -> decision).
	for (const kind of ['trap', 'recipe', 'decision']) {
		const top = byKind[kind][0];
		if (!top) continue;
		const sep = selected.length > 0 ? 1 : 0;
		if (top.bytes <= reserveBytes && used + sep + top.bytes <= stageBudget) {
			selected.push(top.entry);
			selectedIds.add(top.card.id);
			used += sep + top.bytes;
		}
	}

	// Spillover only for remaining candidates with score >= spillScore (10.5).
	const leftovers = pool.filter((x) => !selectedIds.has(x.card.id)).sort(sortDesc);
	for (const x of leftovers) {
		if (x.score < spillScore) {
			droppedReasons[x.card.id] = 'below_spill_score';
			continue;
		}
		const sep = selected.length > 0 ? 1 : 0;
		if (used + sep + x.bytes > stageBudget) {
			droppedReasons[x.card.id] = 'budget_exceeded';
			continue;
		}
		selected.push(x.entry);
		selectedIds.add(x.card.id);
		used += sep + x.bytes;
	}

	return { selected, bytes: used, stage, droppedReasons };
}

function pinsConflict(pinA, pinB) {
	if (!pinA || !pinB) return false;
	return pinA.file !== pinB.file || pinA.symbol !== pinB.symbol || pinA.sha256 !== pinB.sha256;
}

function extractContrastPair(text) {
	const m = /\b([a-z0-9_-]+)\s*,\s*not\s+([a-z0-9_-]+)\b/i.exec(text);
	if (!m) return null;
	return [m[1].toLowerCase(), m[2].toLowerCase()];
}

function extractPolarityAction(text) {
	const clean = String(text ?? '').replace(/\u2019/g, "'").toLowerCase().replace(/[.!?]+$/g, '').trim();
	const neg = /^(?:(?:always|please|must)\s+)?(?:do\s+not|don't|never|avoid|must\s+not|shall\s+not)\s+([a-z0-9_-]+(?:\s+[a-z0-9_./-]+)*)$/.exec(clean);
	if (neg) return { polarity: -1, action: neg[1].replace(/\s+/g, ' ').trim() };
	const pos = /^(?:(?:always|please|must)\s+)?([a-z0-9_-]+(?:\s+[a-z0-9_./-]+)*)$/.exec(clean);
	if (pos) return { polarity: 1, action: pos[1].replace(/\s+/g, ' ').trim() };
	return null;
}

function hasPolarityConflict(textA, textB) {
	// 1. Contrast pair inversion: "fail closed, not open" vs "fail open, not closed".
	const pairA = extractContrastPair(textA);
	const pairB = extractContrastPair(textB);
	if (pairA && pairB && pairA[0] === pairB[1] && pairA[1] === pairB[0]) {
		return true;
	}

	// 2. Direct negation polarity veto: "Run X" vs "Do not run X" / "Never run X".
	const actA = extractPolarityAction(textA);
	const actB = extractPolarityAction(textB);
	if (actA && actB && actA.polarity !== actB.polarity && actA.action === actB.action) {
		return true;
	}

	return false;
}

function dedupeCap(arrA, arrB, cap) {
	const out = [];
	const seen = new Set();
	for (const x of [...(arrA || []), ...(arrB || [])]) {
		const s = String(x);
		if (!seen.has(s)) {
			seen.add(s);
			out.push(s);
		}
		if (out.length >= cap) break;
	}
	return out;
}

/**
 * P3 S2 Arm B recipe merge with symbol/test pin matching and negation-aware polarity veto.
 */
export function mergeRecipes(a, b) {
	if (!isObject(a) || !isObject(b)) {
		return { ok: false, reason: 'invalid_recipe_object', merged: null };
	}
	if (pinsConflict(a.symPin, b.symPin)) {
		return { ok: false, reason: 'sym_pin_mismatch', merged: null };
	}
	if (a.testPin && b.testPin && JSON.stringify(a.testPin) !== JSON.stringify(b.testPin)) {
		return { ok: false, reason: 'test_pin_mismatch', merged: null };
	}

	const textA = normCardText(a);
	const textB = normCardText(b);
	if (hasPolarityConflict(textA, textB)) {
		return { ok: false, reason: 'polarity_conflict', merged: null };
	}

	const noteA = a.note ? stripInv(a.note).trim() : '';
	const noteB = b.note ? stripInv(b.note).trim() : '';
	if (noteA && noteB && hasPolarityConflict(noteA, noteB)) {
		return { ok: false, reason: 'polarity_conflict', merged: null };
	}

	const merged = {
		id: `merged-${a.id}-${b.id}`,
		kind: 'recipe',
		class: a.class || b.class,
		cue: textA.length >= textB.length ? textA : textB,
		files: dedupeCap(a.files, b.files, 8),
		syms: dedupeCap(a.syms, b.syms, 8),
		fps: dedupeCap(a.fps, b.fps, 6),
		ofps: dedupeCap(a.ofps, b.ofps, 4),
		supersedes: [...new Set([a.id, b.id])],
		sev: Math.max(Number.isFinite(a.sev) ? a.sev : 1.0, Number.isFinite(b.sev) ? b.sev : 1.0),
		trust: Math.min(Number.isFinite(a.trust) ? a.trust : 1.0, Number.isFinite(b.trust) ? b.trust : 1.0),
	};
	if (a.symPin || b.symPin) merged.symPin = a.symPin || b.symPin;
	if (a.testPin || b.testPin) merged.testPin = a.testPin || b.testPin;

	let line;
	try {
		line = serializeCardRow(merged);
	} catch (err) {
		if (err instanceof MemorySecurityError && err.code === 'CARD_OVERSIZE') {
			return { ok: false, reason: 'merged_oversize', merged: null };
		}
		throw err;
	}
	if (Buffer.byteLength(line, 'utf8') > CARD_MAX_BYTES) {
		return { ok: false, reason: 'merged_oversize', merged: null };
	}
	return { ok: true, reason: null, merged };
}

// The text a reader of the rendered ADR sees: fenced code blocks and HTML comments removed in one pass, so a
// "Status: accepted" line or a quotable paragraph hidden in either can never count. A fence marker inside a comment,
// or a comment marker inside a fence, is plain text of that block and changes nothing.
function visibleAdrText(text) {
	const lines = String(text ?? '').replace(/\r\n/g, '\n').split('\n');
	const out = [];
	let inFence = false;
	let fenceChar = '';
	let fenceLen = 0;
	let inComment = false;
	for (const line of lines) {
		if (!inComment) {
			const m = /^\s{0,3}(`{3,}|~{3,})/.exec(line);
			if (m) {
				const marker = m[1];
				if (!inFence) {
					inFence = true;
					fenceChar = marker[0];
					fenceLen = marker.length;
				} else if (marker[0] === fenceChar && marker.length >= fenceLen) {
					inFence = false;
					fenceChar = '';
					fenceLen = 0;
				}
				continue;
			}
		}
		if (inFence) continue;
		let rest = line;
		let kept = '';
		while (rest.length > 0) {
			if (inComment) {
				const close = rest.indexOf('-->');
				if (close === -1) { rest = ''; break; }
				rest = rest.slice(close + 3);
				inComment = false;
			} else {
				const open = rest.indexOf('<!--');
				if (open === -1) { kept += rest; rest = ''; break; }
				kept += rest.slice(0, open);
				rest = rest.slice(open + 4);
				inComment = true;
			}
		}
		out.push(kept);
	}
	return out.join('\n');
}

function readAdrFromBase(repoRoot, baseSha, adrPath) {
	if (!SHA40.test(String(baseSha || ''))) {
		throw new MemorySecurityError(`invalid baseSha for ADR lookup: ${baseSha}`, 'INVALID_BASE_SHA');
	}
	const norm = String(adrPath || '').replace(/\\/g, '/').replace(/^\.\//, '');
	if (!norm || FENCED_PATH_RE.test(norm) || /(?:^|\/)\.\.(?:\/|$)/.test(norm) || !ADR_PATH_RE.test(norm)) {
		throw new MemorySecurityError(`unsafe ADR path rejected: ${adrPath}`, 'UNSAFE_ADR_PATH');
	}
	const r = safeSpawn.gitRead(repoRoot, ['--no-replace-objects', 'show', `${baseSha}:${norm}`], {
		encoding: 'utf8',
		timeout: 5000,
		maxBuffer: L2_MAX_BYTES + 4096,
	});
	if (r.error || r.status === null) {
		throw new MemorySecurityError(`git show failed for ADR ${norm}`, 'GIT_SHOW_FAULT');
	}
	if (r.status !== 0) {
		const errText = String(r.stderr || '');
		if (/does not exist|exists on disk, but not in|path .* does not exist/i.test(errText)) {
			return null;
		}
		throw new MemorySecurityError(`git show error for ADR ${norm}: ${errText.trim()}`, 'GIT_SHOW_FAULT');
	}
	return r.stdout;
}

/**
 * P3 S2 Arm B North Star Decision validator.
 * C3-exempt ONLY with a 64-hex adrRef matching an Accepted base-branch ADR read strictly
 * from `git show <baseSha>:<adrPath>`, <=3/module, <=20 total, whole-paragraph 24..400 B,
 * uncropped do === adrQuote, hostile-phrase scrub, >=16 B headroom, muted_adr_edited on drift.
 * L3 decisions without a valid base-branch ADR decay like traps until the ADR lands.
 */
export function validateNorthStarDecision(card, { repoRoot, baseSha, existingDecisions = [] } = {}) {
	if (!isObject(card)) {
		return { ok: false, c3Exempt: false, decayMode: 'trap', reason: 'card_not_object' };
	}

	// Unpinned L3 decisions decay like traps until an Accepted base-branch ADR lands.
	if (typeof card.adrRef !== 'string' || !SHA64.test(card.adrRef) || typeof card.adrPath !== 'string' || card.adrPath.trim() === '') {
		return { ok: false, c3Exempt: false, decayMode: 'trap', reason: 'missing_or_invalid_adr_ref' };
	}

	const adrText = readAdrFromBase(repoRoot, baseSha, card.adrPath);
	if (adrText === null) {
		return { ok: false, c3Exempt: false, decayMode: 'trap', reason: 'adr_not_in_base' };
	}

	const actualSha256 = crypto.createHash('sha256').update(adrText, 'utf8').digest('hex');
	if (card.adrRef.toLowerCase() !== actualSha256) {
		return {
			ok: false,
			c3Exempt: false,
			decayMode: 'trap',
			muted: true,
			muteReason: MUTED_ADR_EDITED,
			reason: MUTED_ADR_EDITED,
			adrSha256: actualSha256,
		};
	}

	const visibleText = visibleAdrText(adrText);
	if (!ACCEPTED_STATUS_RE.test(visibleText)) {
		return { ok: false, c3Exempt: false, decayMode: 'trap', reason: 'adr_not_accepted' };
	}

	// The card's delivered text is cue || do, so a differing cue would smuggle unvetted text past the do === adrQuote check.
	const doText = typeof card.do === 'string' ? card.do : '';
	const quoteText = typeof card.adrQuote === 'string' ? card.adrQuote : '';
	if (doText === '' || doText !== quoteText) {
		return { ok: false, c3Exempt: false, decayMode: 'trap', reason: 'do_quote_mismatch' };
	}
	if (card.cue !== undefined && card.cue !== quoteText) {
		return { ok: false, c3Exempt: false, decayMode: 'trap', reason: 'cue_quote_mismatch' };
	}

	const scrub = scanTextField(quoteText, 'adrQuote');
	if (!scrub.ok) {
		return { ok: false, c3Exempt: false, decayMode: 'trap', reason: 'hostile_phrase_scrubbed' };
	}

	const quoteBytes = Buffer.byteLength(quoteText, 'utf8');
	if (quoteBytes < NORTH_STAR_PARA_MIN_BYTES || quoteBytes > NORTH_STAR_PARA_MAX_BYTES) {
		return { ok: false, c3Exempt: false, decayMode: 'trap', reason: 'quote_length_out_of_range' };
	}

	// Whole-paragraph match prevents partial or wrapped-line spoofing.
	const paragraphs = visibleText.split(/\n{2,}/).map((p) => p.trim()).filter(Boolean);
	if (!paragraphs.includes(quoteText.trim())) {
		return { ok: false, c3Exempt: false, decayMode: 'trap', reason: 'quote_not_whole_paragraph' };
	}

	const others = (Array.isArray(existingDecisions) ? existingDecisions : []).filter((d) => d && d.id !== card.id);
	if (others.length >= NORTH_STAR_MAX_TOTAL) {
		return { ok: false, c3Exempt: false, decayMode: 'trap', reason: 'total_cap_exceeded' };
	}
	// A decision with no module shares one sentinel bucket, so omitting module never escapes the per-module cap.
	const moduleBucket = (d) => String(d?.module || '') || NORTH_STAR_ROOT_MODULE;
	const modName = moduleBucket(card);
	const modCount = others.filter((d) => moduleBucket(d) === modName).length;
	if (modCount >= NORTH_STAR_MAX_PER_MODULE) {
		return { ok: false, c3Exempt: false, decayMode: 'trap', reason: 'module_cap_exceeded' };
	}

	const cardBytes = Buffer.byteLength(JSON.stringify(card), 'utf8');
	const headroomBytes = CARD_MAX_BYTES - cardBytes;
	if (headroomBytes < MUTE_HEADROOM_BYTES) {
		return {
			ok: false,
			c3Exempt: false,
			decayMode: 'trap',
			reason: 'insufficient_mute_headroom',
			headroomBytes,
		};
	}

	return {
		ok: true,
		c3Exempt: true,
		decayMode: 'exempt',
		reason: null,
		adrSha256: actualSha256,
		headroomBytes,
	};
}
