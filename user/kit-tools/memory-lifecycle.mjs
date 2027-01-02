// U2 (EVT-0461 P2 C3 + P3 S2): Guarded Utility Decay, Anti-Goodhart Revival,
// Stage-Routed Quotas, Negation-Aware Recipe Merge, and Base-Branch ADR North Stars.
// Pure Node, zero sqlite, zero daemons, fail-closed exitCode=2 (hookFault=true) on FS/TTY tamper.
import crypto from 'node:crypto';
import fs from 'node:fs';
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

// ---------------------------------------------------------------------------
// U4 Single-Source Shared Helpers (consumed by memory-lifecycle & memory-hybrid)
// ---------------------------------------------------------------------------

export const MS_PER_DAY = 86_400_000;

const IMMUTABLE_CORE_CLASSES = new Set([
	'hard-rule', 'l1-core',
]);

const SCOPED_LOCK_CLASSES = new Set([
	'mk-locked-intake', 'owner-lock',
]);

const SUBJECT_STOP_WORDS = new Set([
	'the', 'and', 'for', 'with', 'from', 'that', 'this', 'what', 'when', 'where',
	'which', 'how', 'are', 'was', 'were', 'not', 'use', 'our', 'your', 'about',
	'show', 'tell', 'have', 'does', 'did', 'can', 'will', 'all', 'any', 'into',
	'out', 'using', 'used', 'should', 'must', 'always', 'never', 'only', 'make',
	'keep', 'set', 'run', 'runs', 'running', 'new', 'old', 'more', 'less', 'also',
	'than', 'then', 'over', 'under', 'each', 'every', 'both', 'after', 'before',
]);

const REPLACED_TARGET_PATTERNS = [
	/\binstead\s+of\s+([a-z0-9_./-]+(?:\s+[a-z0-9_./-]+){0,2})/i,
	/\bswitch(?:ed|ing)?\s+from\s+([a-z0-9_./-]+(?:\s+[a-z0-9_./-]+){0,2})\s+to\b/i,
	/\breplace(?:d|s|ing)?\s+([a-z0-9_./-]+(?:\s+[a-z0-9_./-]+){0,2})\s+with\b/i,
	/\bmigrat(?:ed?|ing)\s+from\s+([a-z0-9_./-]+(?:\s+[a-z0-9_./-]+){0,2})\s+to\b/i,
	/\bmov(?:ed?|ing)\s+from\s+([a-z0-9_./-]+(?:\s+[a-z0-9_./-]+){0,2})\s+to\b/i,
	/\bprefer\s+\S+(?:\s+\S+){0,2}\s+over\s+([a-z0-9_./-]+(?:\s+[a-z0-9_./-]+){0,2})/i,
	/\b(?:no\s+longer\s+use|stop\s+using|drop(?:ped)?|deprecat(?:ed?|ing))\s+([a-z0-9_./-]+(?:\s+[a-z0-9_./-]+){0,2})/i,
	/\brather\s+than\s+([a-z0-9_./-]+(?:\s+[a-z0-9_./-]+){0,2})/i,
	/\bnot\s+([a-z0-9_./-]+)\b/i,
];

const ORDINAL_SCOPE_RE = /\b(phase|stage|step|wave|tier|layer|round|pass|level|sprint|milestone)\s*#?\s*(\d+)\b/gi;

const NAMED_SCOPE_DIMENSIONS = [
	['env', [
		['staging', /\bstaging\b/i],
		['prod', /\bprod(?:uction)?\b/i],
		['dev', /\bdev(?:elopment)?\b/i],
		['local', /\blocal\b/i],
		['ci', /\bci\b/i],
	]],
	['rw', [
		['read', /\bread(?:s|only|ing)?\b/i],
		['write', /\bwrit(?:e|es|ing)\b/i],
	]],
	['side', [
		['client', /\b(?:client|frontend)\b/i],
		['server', /\b(?:server|backend)\b/i],
	]],
	['os', [
		['windows', /\bwindows\b/i],
		['linux', /\blinux\b/i],
		['macos', /\bmacos\b/i],
	]],
	['device', [
		['mobile', /\b(?:mobile|phone)\b/i],
		['desktop', /\bdesktop\b/i],
	]],
	['visibility', [
		['public', /\bpublic\b/i],
		['private', /\b(?:private|internal)\b/i],
	]],
	['test_tier', [
		['unit', /\bunit\b/i],
		['integration', /\bintegration\b/i],
		['e2e', /\be2e\b/i],
	]],
	['direction', [
		['inbound', /\b(?:inbound|ingress)\b/i],
		['outbound', /\b(?:outbound|egress)\b/i],
	]],
	['storage_tier', [
		['hot', /\bhot\b/i],
		['cold', /\bcold\b/i],
	]],
	['role', [
		['admin', /\badmin\b/i],
		['guest', /\bguest\b/i],
	]],
];

export function isImmutableCoreCard(card) {
	if (!card || typeof card !== 'object') return true;
	if (card._layer === 'L1' || card._layer === 'L2') return true;
	const id = String(card.id || '').trim().toLowerCase();
	if (id.startsWith('mk-l1-') || id.startsWith('mk-pref-')) return true;
	if (card.pinned === true || String(card.kind || '').trim().toLowerCase() === 'preference') return true;
	const cls = String(card.class || '').trim().toLowerCase();
	for (const p of IMMUTABLE_CORE_CLASSES) {
		if (cls === p || cls.startsWith(`${p}:`)) return true;
	}
	if (Array.isArray(card.tags) && card.tags.some((t) => IMMUTABLE_CORE_CLASSES.has(String(t || '').trim().toLowerCase()))) {
		return true;
	}
	return false;
}

export function isProtectedCard(card) {
	if (isImmutableCoreCard(card)) return true;
	const cls = String(card.class || '').trim().toLowerCase();
	for (const p of SCOPED_LOCK_CLASSES) {
		if (cls === p || cls.startsWith(`${p}:`)) return true;
	}
	if (Array.isArray(card.tags) && card.tags.some((t) => SCOPED_LOCK_CLASSES.has(String(t || '').trim().toLowerCase()))) {
		return true;
	}
	return false;
}

export function tokenizeSubject(text) {
	return String(text || '')
		.toLowerCase()
		.split(/[^a-z0-9]+/)
		.filter((t) => t.length >= 2 && !SUBJECT_STOP_WORDS.has(t));
}

function extractScopeFacets(card) {
	const text = `${card?.cue || ''} ${(Array.isArray(card?.tags) ? card.tags.join(' ') : '')}`;
	const facets = new Map();

	ORDINAL_SCOPE_RE.lastIndex = 0;
	let m;
	while ((m = ORDINAL_SCOPE_RE.exec(text)) !== null) {
		const dim = `ordinal:${m[1].toLowerCase()}`;
		const val = m[2];
		if (!facets.has(dim)) facets.set(dim, new Set());
		facets.get(dim).add(val);
	}

	for (const [dim, pairs] of NAMED_SCOPE_DIMENSIONS) {
		for (const [val, re] of pairs) {
			if (re.test(text)) {
				if (!facets.has(dim)) facets.set(dim, new Set());
				facets.get(dim).add(val);
			}
		}
	}
	return facets;
}

function extractReplacedTokens(text) {
	const s = String(text || '');
	const out = new Set();
	for (const re of REPLACED_TARGET_PATTERNS) {
		const m = s.match(re);
		if (m && m[1]) {
			for (const tok of tokenizeSubject(m[1])) out.add(tok);
		}
	}
	return out;
}

export function hasDisjointScopeFacet(newCard, oldCard) {
	const newFacets = extractScopeFacets(newCard);
	const oldFacets = extractScopeFacets(oldCard);
	const replacedToks = extractReplacedTokens(`${newCard?.cue || ''} ${newCard?.note || ''}`);

	for (const [dim, newVals] of newFacets.entries()) {
		const oldVals = oldFacets.get(dim);
		if (!oldVals || oldVals.size === 0) continue;
		let overlap = false;
		for (const v of newVals) {
			if (oldVals.has(v)) { overlap = true; break; }
		}
		if (overlap) continue;
		let explicitlyReplaced = false;
		for (const ov of oldVals) {
			if (replacedToks.has(ov.toLowerCase())) { explicitlyReplaced = true; break; }
		}
		if (!explicitlyReplaced) return true;
	}
	return false;
}

function parseTimestampMs(ts) {
	if (typeof ts === 'number') return Number.isFinite(ts) ? ts : NaN;
	if (ts instanceof Date) return Number.isFinite(ts.getTime()) ? ts.getTime() : NaN;
	if (typeof ts === 'string' && ts.trim()) {
		const parsed = Date.parse(ts);
		return Number.isFinite(parsed) ? parsed : NaN;
	}
	return NaN;
}

export function computeActivityRelativeAgeDays(cardTs, newestProjectTs) {
	const cardMs = parseTimestampMs(cardTs);
	const newestMs = parseTimestampMs(newestProjectTs);
	if (!Number.isFinite(cardMs) || !Number.isFinite(newestMs)) return NaN;
	if (cardMs >= newestMs) return 0;
	return Math.round(((newestMs - cardMs) / MS_PER_DAY) * 1000) / 1000;
}

export function isArchivableByActivity(cardTs, newestProjectTs, { maxInactiveDays = 60 } = {}) {
	const ageDays = computeActivityRelativeAgeDays(cardTs, newestProjectTs);
	if (!Number.isFinite(ageDays)) return false;
	return ageDays > maxInactiveDays;
}

function docSearchableText(doc) {
	if (!doc || typeof doc !== 'object') return String(doc || '');
	if (typeof doc.text === 'string' && !doc.cue) return doc.text;
	const parts = [
		doc.id || '',
		doc.cue || '',
		doc.note || '',
		doc.class || '',
		...(Array.isArray(doc.tags) ? doc.tags : []),
		...(Array.isArray(doc.files) ? doc.files : []),
		...(Array.isArray(doc.fps) ? doc.fps : []),
	];
	return parts.join(' ');
}

export function scoreBm25Saturating(query, docs, {
	k1 = 1.2,
	b = 0.75,
	abstainCoverageFloor = 0.15,
	saturateScale = 0.3,
	saturateK = 3.0,
} = {}) {
	const queryTokens = [...new Set(tokenizeSubject(query))];
	if (queryTokens.length === 0 || !Array.isArray(docs) || docs.length === 0) {
		return { queryTokens, abstain: true, results: [] };
	}

	const N = docs.length;
	const tokenizedDocs = docs.map((doc) => {
		const tokens = tokenizeSubject(docSearchableText(doc));
		const tf = new Map();
		for (const t of tokens) tf.set(t, (tf.get(t) || 0) + 1);
		return { doc, dl: tokens.length, tf };
	});

	const avgdl = tokenizedDocs.reduce((sum, d) => sum + d.dl, 0) / Math.max(1, N);
	const df = new Map();
	for (const qt of queryTokens) {
		let count = 0;
		for (const d of tokenizedDocs) {
			if (d.tf.has(qt)) count += 1;
		}
		df.set(qt, count);
	}

	const results = [];
	for (const d of tokenizedDocs) {
		if (d.dl === 0) continue;
		let bm25 = 0;
		let matchedCount = 0;
		const matchedTokens = [];
		for (const qt of queryTokens) {
			const f = d.tf.get(qt) || 0;
			if (f === 0) continue;
			matchedCount += 1;
			matchedTokens.push(qt);
			const docFreq = df.get(qt) || 0;
			const idf = Math.log(1 + (N - docFreq + 0.5) / (docFreq + 0.5));
			const denom = f + k1 * (1 - b + b * (d.dl / Math.max(1, avgdl)));
			bm25 += idf * ((f * (k1 + 1)) / denom);
		}

		const coverage = matchedCount / queryTokens.length;
		if (bm25 <= 0 || coverage < abstainCoverageFloor) continue;

		const saturated = saturateScale * (bm25 / (bm25 + saturateK));
		results.push({
			id: d.doc && d.doc.id ? d.doc.id : undefined,
			doc: d.doc,
			bm25: Math.round(bm25 * 10000) / 10000,
			saturated: Math.round(saturated * 10000) / 10000,
			coverage: Math.round(coverage * 10000) / 10000,
			matchedCount,
			matchedTokens,
			abstain: false,
		});
	}

	results.sort((a, b) => b.bm25 - a.bm25 || (String(a.id || '') < String(b.id || '') ? -1 : 1));
	return {
		queryTokens,
		abstain: results.length === 0,
		results,
	};
}

// ---------------------------------------------------------------------------
// U4 Ebbinghaus Retention Decay & Polarity Contradiction Dampening
// ---------------------------------------------------------------------------

export const DEFAULT_BASE_STABILITY_DAYS = 30;
export const DEFAULT_REINFORCEMENT_ALPHA = 0.75;
export const DEFAULT_DECAY_THRESHOLD = 0.37; // exp(-1) ~= 0.3679 -> unaccessed card decays at t >= baseStabilityDays
export const DEFAULT_SEARCH_RETENTION_WEIGHT = 0.25;
export const DEFAULT_CONTRADICTION_DAMPEN_FACTOR = 0.35;
export const MAX_METRIC_HIT_IDS = 4;

const POLARITY_STOP_WORDS = new Set([
	'always', 'never', 'avoid', 'forbid', 'forbidden', 'forbids', 'disable', 'disabled',
	'disables', 'enable', 'enabled', 'enables', 'require', 'required', 'requires',
	'enforce', 'enforced', 'enforces', 'prefer', 'prefers', 'use', 'uses', 'using',
	'used', 'must', 'should', 'shall', 'not', 'dont', 'don', 'stop', 'longer',
	'ban', 'banned', 'prohibit', 'prohibited', 'prohibits', 'allow', 'allowed',
	'permit', 'permitted', 'please', 'make', 'sure', 'keep',
]);

const GENERIC_CONTRA_TAGS = new Set([
	'owner-pref', 'mk-record', 'mk-locked-intake', 'bus-c1', 'handoff', 'decision',
	'recipe', 'trap', 'preference', 'pref', 'general', 'note', 'fix-loop', 'red-green',
	'memory', 'auto-intake', 'style-pin',
]);

const NEGATIVE_DIRECTIVE_RE = /\b(?:never|avoid(?:\s+using)?|forbid(?:den|s)?|do\s+not|don['’]?t|must\s+not|should\s+not|shall\s+not|disable(?:d|s)?|ban(?:ned)?|prohibit(?:ed|s)?|stop\s+using|no\s+longer\s+use)(?:\s+(?:use|using|enable|require|enforce|run|call|allow|permit|add|commit|push|ship))?\b/gi;
const POSITIVE_DIRECTIVE_RE = /\b(?:always|require(?:d|s)?|must\s+use|enable(?:d|s)?|enforce(?:d|s)?|prefer|use)\b/gi;

const SCOPED_TAG_PREFIXES = ['tool:', 'env:', 'scope:', 'os:', 'stage:', 'tier:', 'repo:', 'path:'];

export function isDecayExemptCard(card) {
	if (!card || typeof card !== 'object') return true;
	if (card._layer === 'L1' || card._layer === 'L2') return true;
	const id = String(card.id || '').trim();
	if (/^mk-(l1|pref)-/i.test(id)) return true;
	if (card.pinned === true || String(card.kind || '').trim().toLowerCase() === 'preference') return true;
	return isProtectedCard(card);
}

export function sanitizeHitIds(hitIds, { maxIds = MAX_METRIC_HIT_IDS, maxIdLen = 48 } = {}) {
	if (!Array.isArray(hitIds) || hitIds.length === 0) return [];
	const seen = new Set();
	const out = [];
	for (const raw of hitIds) {
		const clean = String(raw || '').replace(/[^\x20-\x7e]/g, '').trim().slice(0, maxIdLen);
		if (!clean || seen.has(clean)) continue;
		seen.add(clean);
		out.push(clean);
		if (out.length >= maxIds) break;
	}
	return out;
}

export function collectAccessStats(metricRows) {
	const stats = new Map();
	if (!Array.isArray(metricRows) || metricRows.length === 0) return stats;
	for (const row of metricRows) {
		if (!row || typeof row !== 'object') continue;
		const ids = Array.isArray(row.hitIds)
			? row.hitIds
			: (row.cardId ? [row.cardId] : []);
		if (ids.length === 0) continue;
		const atStr = typeof row.at === 'string' && !Number.isNaN(Date.parse(row.at)) ? row.at : null;
		const atMs = atStr ? Date.parse(atStr) : NaN;
		for (const rawId of ids) {
			const id = String(rawId || '').trim();
			if (!id) continue;
			let entry = stats.get(id);
			if (!entry) {
				entry = { hitCount: 0, lastHitAt: null, _lastHitMs: -Infinity };
				stats.set(id, entry);
			}
			entry.hitCount += 1;
			if (Number.isFinite(atMs) && atMs > entry._lastHitMs) {
				entry._lastHitMs = atMs;
				entry.lastHitAt = atStr;
			}
		}
	}
	for (const entry of stats.values()) {
		delete entry._lastHitMs;
	}
	return stats;
}

export function readAccessStatsFromMetricsFile(metricsPath) {
	if (!metricsPath || !fs.existsSync(metricsPath)) return new Map();
	const rows = [];
	try {
		const raw = fs.readFileSync(metricsPath, 'utf8');
		for (const line of raw.split(/\r?\n/)) {
			const t = line.trim();
			if (!t) continue;
			try { rows.push(JSON.parse(t)); } catch { /* skip malformed line */ }
		}
	} catch {
		return new Map();
	}
	return collectAccessStats(rows);
}

export function getCardAnchorMs(card) {
	if (!card || typeof card !== 'object') return NaN;
	const fields = [card.updatedAt, card.recordedAt, card.eventAt, card.createdAt, card.at];
	let best = NaN;
	for (const v of fields) {
		if (typeof v !== 'string' || !v) continue;
		const ms = Date.parse(v);
		if (Number.isFinite(ms) && (!Number.isFinite(best) || ms > best)) {
			best = ms;
		}
	}
	return best;
}

function resolveCardStats(card, accessStats) {
	if (!accessStats) return { hitCount: 0, lastHitAt: null };
	if (accessStats instanceof Map) {
		const entry = accessStats.get(card && card.id);
		return entry ? { hitCount: Math.max(0, Number(entry.hitCount) || 0), lastHitAt: entry.lastHitAt || null } : { hitCount: 0, lastHitAt: null };
	}
	if (typeof accessStats === 'object') {
		if ('hitCount' in accessStats || 'lastHitAt' in accessStats) {
			return {
				hitCount: Math.max(0, Number(accessStats.hitCount) || 0),
				lastHitAt: typeof accessStats.lastHitAt === 'string' ? accessStats.lastHitAt : null,
			};
		}
		const entry = card && card.id ? accessStats[card.id] : null;
		if (entry && typeof entry === 'object') {
			return {
				hitCount: Math.max(0, Number(entry.hitCount) || 0),
				lastHitAt: typeof entry.lastHitAt === 'string' ? entry.lastHitAt : null,
			};
		}
	}
	return { hitCount: 0, lastHitAt: null };
}

export function computeEbbinghausRetention(
	card,
	nowIso = new Date().toISOString(),
	accessStats = null,
	{
		baseStabilityDays = DEFAULT_BASE_STABILITY_DAYS,
		alpha = DEFAULT_REINFORCEMENT_ALPHA,
		threshold = DEFAULT_DECAY_THRESHOLD,
	} = {},
) {
	const { hitCount, lastHitAt } = resolveCardStats(card, accessStats);
	if (isDecayExemptCard(card)) {
		return {
			exempt: true,
			retention: 1,
			stabilityDays: Infinity,
			tDays: 0,
			hitCount,
			lastHitAt,
			decayed: false,
		};
	}

	const nowMs = typeof nowIso === 'number' ? nowIso : Date.parse(nowIso || new Date().toISOString());
	const effectiveNowMs = Number.isFinite(nowMs) ? nowMs : Date.now();
	const cardAnchorMs = getCardAnchorMs(card);
	const lastHitMs = lastHitAt ? Date.parse(lastHitAt) : NaN;

	let anchorMs = cardAnchorMs;
	if (Number.isFinite(lastHitMs) && (!Number.isFinite(anchorMs) || lastHitMs > anchorMs)) {
		anchorMs = lastHitMs;
	}

	const tDaysRaw = Number.isFinite(anchorMs)
		? Math.max(0, (effectiveNowMs - anchorMs) / MS_PER_DAY)
		: 0;

	const baseS = Math.max(1, Number(baseStabilityDays) || DEFAULT_BASE_STABILITY_DAYS);
	const effAlpha = Math.max(0, Number.isFinite(Number(alpha)) ? Number(alpha) : DEFAULT_REINFORCEMENT_ALPHA);
	const stabilityDaysRaw = baseS * (1 + effAlpha * Math.log1p(hitCount));
	const retentionRaw = Math.exp(-tDaysRaw / stabilityDaysRaw);

	const retention = Math.round(retentionRaw * 10000) / 10000;
	const stabilityDays = Math.round(stabilityDaysRaw * 100) / 100;
	const tDays = Math.round(tDaysRaw * 100) / 100;

	return {
		exempt: false,
		retention,
		stabilityDays,
		tDays,
		hitCount,
		lastHitAt,
		decayed: retention < threshold,
	};
}

export function applyEbbinghausSearchFactor(
	ranked,
	{
		nowIso = new Date().toISOString(),
		accessStats = null,
		weight = DEFAULT_SEARCH_RETENTION_WEIGHT,
		baseStabilityDays = DEFAULT_BASE_STABILITY_DAYS,
		alpha = DEFAULT_REINFORCEMENT_ALPHA,
		abstainThreshold = 1.0,
	} = {},
) {
	if (!Array.isArray(ranked) || ranked.length === 0) return ranked || [];
	const effWeight = Math.max(0, Number(weight) || DEFAULT_SEARCH_RETENTION_WEIGHT);
	const out = ranked.map((item) => {
		if (!item || !item.card || isDecayExemptCard(item.card)) {
			return item;
		}
		const eb = computeEbbinghausRetention(item.card, nowIso, accessStats, {
			baseStabilityDays,
			alpha,
		});
		const retentionDelta = effWeight * (eb.retention - 0.5);
		const reinforcementBonus = Math.min(effWeight, 0.08 * Math.log1p(eb.hitCount));
		const adjusted = item.score + retentionDelta + reinforcementBonus;
		const floored = item.score >= abstainThreshold ? Math.max(abstainThreshold, adjusted) : adjusted;
		return {
			...item,
			score: Math.round(floored * 1000) / 1000,
			ebbinghaus: {
				retention: eb.retention,
				stabilityDays: eb.stabilityDays,
				hitCount: eb.hitCount,
			},
		};
	});
	out.sort((a, b) => b.score - a.score || (a.card.id < b.card.id ? -1 : (a.card.id > b.card.id ? 1 : 0)));
	return out;
}

export function classifyDirectivePolarity(text) {
	const raw = String(text || '').trim();
	if (!raw) return 'neutral';
	NEGATIVE_DIRECTIVE_RE.lastIndex = 0;
	const hasNeg = NEGATIVE_DIRECTIVE_RE.test(raw);
	NEGATIVE_DIRECTIVE_RE.lastIndex = 0;
	const withoutNeg = raw.replace(NEGATIVE_DIRECTIVE_RE, ' ');
	POSITIVE_DIRECTIVE_RE.lastIndex = 0;
	const hasPos = POSITIVE_DIRECTIVE_RE.test(withoutNeg);

	if (hasNeg && !hasPos) return 'negative';
	if (hasPos && !hasNeg) return 'positive';
	if (hasNeg && hasPos) return 'mixed';
	return 'neutral';
}

function subjectTokensOf(card) {
	const toks = tokenizeSubject(card && card.cue ? card.cue : '');
	return new Set(toks.filter((t) => t.length >= 3 && !POLARITY_STOP_WORDS.has(t)));
}

function nonGenericTagsOf(card) {
	if (!card || !Array.isArray(card.tags)) return new Set();
	return new Set(
		card.tags
			.map((t) => String(t || '').trim().toLowerCase())
			.filter((t) => t && !t.startsWith('c3:') && !t.startsWith('wn:') && !GENERIC_CONTRA_TAGS.has(t)),
	);
}

function normalizeFileList(card) {
	if (!card || !Array.isArray(card.files)) return new Set();
	return new Set(
		card.files
			.map((f) => String(f || '').replace(/\\/g, '/').replace(/^\.\//, '').trim().toLowerCase())
			.filter((f) => f && f !== 'hub-handoff.md'),
	);
}

function hasDisjointScopedTags(cardA, cardB) {
	const tagsA = Array.isArray(cardA && cardA.tags) ? cardA.tags.map((t) => String(t || '').trim().toLowerCase()) : [];
	const tagsB = Array.isArray(cardB && cardB.tags) ? cardB.tags.map((t) => String(t || '').trim().toLowerCase()) : [];
	for (const prefix of SCOPED_TAG_PREFIXES) {
		const setA = new Set(tagsA.filter((t) => t.startsWith(prefix)));
		const setB = new Set(tagsB.filter((t) => t.startsWith(prefix)));
		if (setA.size > 0 && setB.size > 0) {
			let overlap = false;
			for (const v of setA) {
				if (setB.has(v)) { overlap = true; break; }
			}
			if (!overlap) return true;
		}
	}
	return false;
}

export function hasDisjointContradictionScope(newerCard, olderCard) {
	if (hasDisjointScopeFacet(newerCard, olderCard)) return true;
	if (hasDisjointScopeFacet({ cue: newerCard && newerCard.cue, tags: [] }, { cue: olderCard && olderCard.cue, tags: [] })) {
		return true;
	}
	if (hasDisjointScopedTags(newerCard, olderCard)) return true;
	const filesA = normalizeFileList(newerCard);
	const filesB = normalizeFileList(olderCard);
	if (filesA.size > 0 && filesB.size > 0) {
		let overlap = false;
		for (const f of filesA) {
			if (filesB.has(f)) { overlap = true; break; }
		}
		if (!overlap) return true;
	}
	return false;
}

export function detectPolarityContradictions(targetCards, referenceCards = null) {
	if (!Array.isArray(targetCards) || targetCards.length === 0) return new Map();
	const pool = Array.isArray(referenceCards) && referenceCards.length > 0 ? referenceCards : targetCards;
	const dampenedById = new Map();

	for (const older of targetCards) {
		if (!older || !older.id) continue;
		if (isDecayExemptCard(older)) continue;
		const oldPol = classifyDirectivePolarity(older.cue || '');
		if (oldPol !== 'positive' && oldPol !== 'negative') continue;
		const oldMs = getCardAnchorMs(older);
		if (!Number.isFinite(oldMs)) continue;

		const oldToks = subjectTokensOf(older);
		if (oldToks.size === 0) continue;
		const oldTags = nonGenericTagsOf(older);

		let bestContradictor = null;
		for (const newer of pool) {
			if (!newer || !newer.id || newer.id === older.id) continue;
			const newPol = classifyDirectivePolarity(newer.cue || '');
			if ((oldPol === 'positive' && newPol !== 'negative') || (oldPol === 'negative' && newPol !== 'positive')) {
				continue;
			}
			const newMs = getCardAnchorMs(newer);
			if (!Number.isFinite(newMs) || newMs <= oldMs) continue;
			if (hasDisjointContradictionScope(newer, older)) continue;

			const newToks = subjectTokensOf(newer);
			const sharedToks = [...oldToks].filter((t) => newToks.has(t));
			if (sharedToks.length === 0) continue;

			const newTags = nonGenericTagsOf(newer);
			const sharedTags = [...oldTags].filter((t) => newTags.has(t));
			const unionSize = new Set([...oldToks, ...newToks]).size;
			const jaccard = unionSize > 0 ? sharedToks.length / unionSize : 0;

			const strongOverlap = sharedToks.length >= 2
				|| (sharedToks.length >= 1 && sharedTags.length >= 1)
				|| (sharedToks.length >= 1 && jaccard >= 0.4);
			if (!strongOverlap) continue;

			if (!bestContradictor || newMs > bestContradictor.newMs || (newMs === bestContradictor.newMs && newer.id < bestContradictor.newerId)) {
				bestContradictor = {
					olderId: older.id,
					newerId: newer.id,
					olderPolarity: oldPol,
					newerPolarity: newPol,
					sharedTokens: sharedToks.sort(),
					sharedTags: sharedTags.sort(),
					newMs,
				};
			}
		}

		if (bestContradictor) {
			dampenedById.set(older.id, {
				olderId: bestContradictor.olderId,
				newerId: bestContradictor.newerId,
				olderPolarity: bestContradictor.olderPolarity,
				newerPolarity: bestContradictor.newerPolarity,
				sharedTokens: bestContradictor.sharedTokens,
				sharedTags: bestContradictor.sharedTags,
			});
		}
	}

	return dampenedById;
}

export function applyPolarityContradictionDampening(
	ranked,
	referenceCards = null,
	{ dampenFactor = DEFAULT_CONTRADICTION_DAMPEN_FACTOR } = {},
) {
	if (!Array.isArray(ranked) || ranked.length === 0) {
		return { ranked: ranked || [], dampenedIds: [], contradictions: [] };
	}
	const targetCards = ranked.map((r) => r.card).filter(Boolean);
	const pool = Array.isArray(referenceCards) && referenceCards.length > 0 ? referenceCards : targetCards;
	const byId = detectPolarityContradictions(targetCards, pool);
	if (byId.size === 0) {
		return { ranked, dampenedIds: [], contradictions: [] };
	}
	const factor = Math.max(0.05, Math.min(0.95, Number(dampenFactor) || DEFAULT_CONTRADICTION_DAMPEN_FACTOR));
	const dampenedIds = [];
	const contradictions = [];
	const updated = ranked.map((item) => {
		const info = item && item.card ? byId.get(item.card.id) : null;
		if (!info) return item;
		dampenedIds.push(item.card.id);
		contradictions.push(info);
		return {
			...item,
			score: Math.round(item.score * factor * 1000) / 1000,
			contradictionDampened: true,
			contradictedBy: info.newerId,
		};
	});
	updated.sort((a, b) => b.score - a.score || (a.card.id < b.card.id ? -1 : (a.card.id > b.card.id ? 1 : 0)));
	return { ranked: updated, dampenedIds, contradictions };
}
