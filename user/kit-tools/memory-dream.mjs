// U7 (SCANNERS-RECALL v2.5.0, Intake #172 Stage 2): REM consolidation using claude-haiku-5-5 ONLY.
// Pure Node, zero sqlite, zero direct network calls, zero env-var kill overrides.
// Enforces isMemoryKilled() L1 guard before any consolidation or model call, and $0 skip on empty queue.
import { isMemoryKilled } from './memory-kill.mjs';
import { canonicalModelId } from './model-table.mjs';
import {
	MemorySecurityError,
	NREM_MAX_PAIRS,
	prepareDreamQueue,
	verifyCardCanary,
} from './memory-core.mjs';
import { curateCandidate } from './memory-curator.mjs';
import { foldEpisodes } from './memory-episodes.mjs';
import {
	L1_CAP_BYTES,
	L3_CAP_BYTES,
	assessL1OverflowV2,
	evaluateDreamTriggers,
	executeDreamPass,
	runDreamPassV2,
} from './memory-dream-core.mjs';

export {
	L1_CAP_BYTES,
	L3_CAP_BYTES,
	assessL1OverflowV2,
	evaluateDreamTriggers,
	executeDreamPass,
	runDreamPassV2,
};

export const DREAM_MODEL = 'claude-haiku-5-5';
export const DREAM_ALLOWED_MODELS = Object.freeze([DREAM_MODEL]);
export const DREAM_MAX_PAIRS = NREM_MAX_PAIRS;

function isObject(v) {
	return v !== null && typeof v === 'object' && !Array.isArray(v);
}

function cleanAscii(text, maxLen = 240) {
	return String(text ?? '').replace(/[^\x20-\x7e]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, maxLen);
}

function resolveKillOpts(killOpts, shelfOpts) {
	const resolved = isObject(killOpts) ? { ...killOpts } : {};
	if (!resolved.repoRoot && !resolved.killPath && !resolved.recordName && shelfOpts && shelfOpts.repoRoot) {
		resolved.repoRoot = shelfOpts.repoRoot;
	}
	return resolved;
}

/**
 * #192 C2: the $0 grouper. Episode rows (memory-episodes.mjs) fold into per-session episodes by a deterministic rule (idle over
 * 15 minutes closes one, a newer epoch abandons an older one, at most 8 stay open), with no model call and no window, so a
 * dream can read what finished before it asks a model anything.
 *
 * Args:
 *     rows: episode rows in file order
 *     opts: { now } epoch ms
 *
 * Returns:
 *     { open, closed, abandoned } as foldEpisodes gives them
 */
export function groupEpisodesForDream(rows, opts = {}) {
	return foldEpisodes(rows, opts);
}

/**
 * Drop every queued pair that names a tombstoned card, so a retired card never reaches a model prompt.
 *
 * Args:
 *     queue: the pairs ({ a, b, files })
 *     tombstonedIds: a Set (or list) of retired card ids, or null
 *
 * Returns:
 *     the queue without those pairs
 */
export function dropTombstonedPairs(queue, tombstonedIds) {
	const gone = tombstonedIds instanceof Set ? tombstonedIds : new Set(Array.isArray(tombstonedIds) ? tombstonedIds : []);
	if (gone.size === 0 || !Array.isArray(queue)) return queue;
	return queue.filter((p) => !(isObject(p) && (gone.has(p.a) || gone.has(p.b))));
}

/**
 * Enforce strict REM model allowlist: claude-haiku-5-5 ONLY (0 Opus, 0 Carbon, 0 Claude 5.6).
 * Fails closed with MemorySecurityError (exitCode=2, hookFault=true) on any other model.
 */
export function assertDreamModel(model = DREAM_MODEL) {
	if (typeof model !== 'string' || model.trim() === '') {
		throw new MemorySecurityError('REM model must be claude-haiku-5-5', 'DREAM_MODEL_FORBIDDEN');
	}
	const canonical = canonicalModelId(model);
	if (!DREAM_ALLOWED_MODELS.includes(canonical)) {
		throw new MemorySecurityError(
			`REM consolidation forbids model ${cleanAscii(model, 64)}; only ${DREAM_MODEL} is allowed`,
			'DREAM_MODEL_FORBIDDEN',
		);
	}
	return DREAM_MODEL;
}

/**
 * Build a bounded pure-ASCII no-tool REM consolidation prompt for one cross-class card pair.
 */
export function buildRemPrompt(pair, cardsById = {}) {
	if (!isObject(pair) || typeof pair.a !== 'string' || typeof pair.b !== 'string') {
		throw new MemorySecurityError('invalid REM pair in queue', 'INVALID_DREAM_PAIR');
	}
	const cardA = isObject(cardsById) && isObject(cardsById[pair.a]) ? cardsById[pair.a] : null;
	const cardB = isObject(cardsById) && isObject(cardsById[pair.b]) ? cardsById[pair.b] : null;
	const files = Array.isArray(pair.files) ? pair.files.slice(0, 8).map((f) => cleanAscii(f, 80)).join(', ') : '';
	const cueA = cardA ? cleanAscii(cardA.cue || cardA.do || '', 200) : cleanAscii(pair.a, 80);
	const cueB = cardB ? cleanAscii(cardB.cue || cardB.do || '', 200) : cleanAscii(pair.b, 80);
	const prompt = [
		'Compare two memory cards that touch the same file(s) and detect contradictions or consolidation opportunities.',
		`Files: ${files || 'none'}`,
		`Card A (${cleanAscii(pair.a, 64)}): ${cueA}`,
		`Card B (${cleanAscii(pair.b, 64)}): ${cueB}`,
		'Respond with concise JSON proposals only. Tools are disabled.',
	].join('\n');
	return { pair, prompt, model: DREAM_MODEL, tools: [] };
}

/**
 * Run #172 Stage 2 REM consolidation.
 * Order of guards:
 * 1. isMemoryKilled() L1 fail-closed check (never overridable by env vars).
 * 2. Strict claude-haiku-5-5 model allowlist check.
 * 3. Empty-queue $0 skip (never invokes model/provider).
 * 4. No-tool bounded consolidation via injected invokeModel, with #181 canary & Arm3 curator gating on outputs.
 */
export async function runRemStage2({
	model = DREAM_MODEL,
	queue = null,
	cards = null,
	cardsById = null,
	invokeModel = null,
	killOpts = {},
	maxPairs = DREAM_MAX_PAIRS,
	canaryTokens = [],
	canaryPhrases = [],
	canaryKey = null,
	tombstonedIds = null,
	...shelfOpts
} = {}) {
	const resolvedKillOpts = resolveKillOpts(killOpts, shelfOpts);

	// 1. L1 Kill-Switch guard BEFORE any consolidation, shelf read, or model call.
	// Propagates MemorySecurityError (exitCode=2) on tamper/deletion; returns blocked fail-closed when killed.
	if (isMemoryKilled(resolvedKillOpts)) {
		return {
			ok: false,
			killed: true,
			blocked: true,
			skipped: true,
			reason: 'memory-killed',
			model: DREAM_MODEL,
			consolidated: [],
			rejected: [],
			queue: [],
			llmCalls: 0,
			costUsd: 0,
		};
	}

	// 2. Enforce claude-haiku-5-5 ONLY.
	const lockedModel = assertDreamModel(model);

	// 3. Resolve consolidation queue and card map.
	const cap = Number.isInteger(maxPairs) && maxPairs >= 0 ? Math.min(maxPairs, DREAM_MAX_PAIRS) : DREAM_MAX_PAIRS;
	let activeQueue;
	let cardMap = isObject(cardsById) ? { ...cardsById } : {};

	if (Array.isArray(queue)) {
		activeQueue = queue.slice(0, cap);
	} else {
		const prep = prepareDreamQueue({
			cards,
			killOpts: resolvedKillOpts,
			maxPairs: cap,
			canaryTokens,
			canaryPhrases,
			canaryKey,
			...shelfOpts,
		});
		if (prep.killed) {
			return {
				ok: false,
				killed: true,
				blocked: true,
				skipped: true,
				reason: 'memory-killed',
				model: lockedModel,
				consolidated: [],
				rejected: [],
				queue: [],
				llmCalls: 0,
				costUsd: 0,
			};
		}
		activeQueue = prep.queue;
		cardMap = { ...prep.cardsById, ...cardMap };
	}

	// 3b. #192 C5: a pair naming a tombstoned card is never prompted.
	activeQueue = dropTombstonedPairs(activeQueue, tombstonedIds);

	// 4. Empty-queue $0 skip without invoking any model/provider.
	if (activeQueue.length === 0) {
		return {
			ok: true,
			killed: false,
			blocked: false,
			skipped: true,
			reason: 'empty-queue',
			model: lockedModel,
			consolidated: [],
			rejected: [],
			queue: [],
			llmCalls: 0,
			costUsd: 0,
		};
	}

	// 5. Fail closed when no model provider callback is supplied (zero ad-hoc network calls).
	if (typeof invokeModel !== 'function') {
		return {
			ok: false,
			killed: false,
			blocked: true,
			skipped: true,
			reason: 'missing-model-provider',
			model: lockedModel,
			consolidated: [],
			rejected: [],
			queue: activeQueue,
			llmCalls: 0,
			costUsd: 0,
		};
	}

	// 6. Execute bounded no-tool claude-haiku-5-5 consolidation per queued pair.
	const consolidated = [];
	const rejected = [];
	let llmCalls = 0;
	let costUsd = 0;

	for (const pair of activeQueue) {
		// Defense-in-depth: re-verify kill switch before each model call.
		if (isMemoryKilled(resolvedKillOpts)) {
			return {
				ok: false,
				killed: true,
				blocked: true,
				skipped: true,
				reason: 'memory-killed',
				model: lockedModel,
				consolidated,
				rejected,
				queue: activeQueue,
				llmCalls,
				costUsd,
			};
		}

		const req = buildRemPrompt(pair, cardMap);
		const resp = await invokeModel({
			model: lockedModel,
			tools: [],
			pair: req.pair,
			prompt: req.prompt,
			cardsById: cardMap,
		});
		llmCalls += 1;
		if (isObject(resp) && typeof resp.costUsd === 'number' && Number.isFinite(resp.costUsd) && resp.costUsd >= 0) {
			costUsd = Math.round((costUsd + resp.costUsd) * 1000000) / 1000000;
		}

		const proposals = isObject(resp) && Array.isArray(resp.proposals) ? resp.proposals : [];
		for (const candidate of proposals) {
			const canaryRes = verifyCardCanary(candidate, {
				key: canaryKey,
				canaryTokens,
				canaryPhrases,
				allowVerifiedCanary: false,
			});
			if (!canaryRes.ok) {
				rejected.push({ id: isObject(candidate) ? candidate.id : null, pair: [pair.a, pair.b], reason: canaryRes.reason });
				continue;
			}
			const curated = curateCandidate(candidate, { canaryTokens, canaryPhrases });
			if (!curated.ok) {
				rejected.push({ id: isObject(candidate) ? candidate.id : null, pair: [pair.a, pair.b], reason: curated.reason });
				continue;
			}
			consolidated.push({ pair: [pair.a, pair.b], card: curated.card });
		}
	}

	return {
		ok: true,
		killed: false,
		blocked: false,
		skipped: false,
		reason: null,
		model: lockedModel,
		consolidated,
		rejected,
		queue: activeQueue,
		llmCalls,
		costUsd,
	};
}
