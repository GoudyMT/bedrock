#!/usr/bin/env node
// Intake #202 B1: locked 4-Tier model catalog (T1 5 / T2 5 incl. gemini-helium r2 / T3 7 / T4 4 incl. Codex Astro),
// +1 fallback ceiling (requires sameTierTried: true), sweep cap (<= 2), hold codes, and scope buckets.
// Strict Tier-0 model policy: NO Claude 5.6 anywhere (5.5 only).
//   node tier-budget.mjs --summary
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { MODEL_CATALOG, canonicalModelId, normalizeEffort } from './model-table.mjs';

export const SWEEP_MAX = 2;
export const SECURITY_WAVE_MAX = 2;
export const HOLD_CODES = Object.freeze(['SECURITY_CAP', 'DEP_WAIT', 'OWNER_HOLD', 'QUOTA_HOLD']);
export const SCOPE_TIERS = Object.freeze({
	small: Object.freeze({ label: '<3u', minUnits: 0, maxUnits: 2 }),
	medium: Object.freeze({ label: '3-4u', minUnits: 3, maxUnits: 4 }),
	large: Object.freeze({ label: '>=5u', minUnits: 5, maxUnits: Infinity }),
});

const RECALL_BANNED_IDS = Object.freeze(new Set([
	'claude-opus-5-5',
	'gemini-4-carbon',
	'gemini-pro-orchestrator',
]));

const MODEL_ALIASES = Object.freeze({
	'haiku-5-5': 'claude-haiku-5-5',
	'sonnet-5-5': 'claude-sonnet-5-5',
	'opus-5-5': 'claude-opus-5-5',
	'fable-5-2': 'claude-fable-5-2',
	'astro': 'codex-astro',
	'codex-astro': 'codex-astro',
});

const CLAUDE_56_RE = /(?:^|[/\s_-])(?:claude(?:[-_][a-z]+)?[-_]?5[._-]6|(?:haiku|sonnet|opus|fable)[-_]?5[._-]6)(?:$|[^0-9])/i;

function freezeEntry(id, overrides = {}) {
	const base = MODEL_CATALOG[id];
	if (!base) {
		return Object.freeze({
			id,
			family: overrides.family,
			rank: overrides.rank,
			tier: overrides.tier,
			advisoryOnly: Boolean(overrides.advisoryOnly),
			minEffort: overrides.minEffort ?? null,
			...(overrides.alias ? { alias: overrides.alias } : {}),
		});
	}
	return Object.freeze({
		id: base.id,
		family: base.family,
		rank: base.rank,
		tier: base.rank,
		advisoryOnly: Boolean(base.advisoryOnly),
		minEffort: overrides.minEffort ?? null,
		...(overrides.alias ? { alias: overrides.alias } : {}),
	});
}

// Locked 4-Tier catalog: T1(5) / T2(5 incl. gemini-helium r2) / T3(7) / T4(4 incl. Codex Astro).
export const TIER_CATALOG = Object.freeze({
	1: Object.freeze([
		freezeEntry('claude-haiku-5-5'),
		freezeEntry('gemini-3.8-flash'),
		freezeEntry('grok-4.5'),
		freezeEntry('grok-4.7-build-fast'),
		freezeEntry('codex-mini'),
	]),
	2: Object.freeze([
		freezeEntry('claude-sonnet-5-5'),
		freezeEntry('gemini-4-hydrogen', { minEffort: 'medium' }),
		freezeEntry('gemini-helium'),
		freezeEntry('grok-4.6'),
		freezeEntry('gpt-5.4-mini'),
	]),
	3: Object.freeze([
		freezeEntry('claude-opus-5-5'),
		freezeEntry('gemini-4-neon'),
		freezeEntry('gemini-pro-orchestrator-neon'),
		freezeEntry('gemini-4-argon'),
		freezeEntry('gemini-pro-orchestrator-argon'),
		freezeEntry('grok-4.7', { minEffort: 'xhigh' }),
		freezeEntry('gpt-5.4'),
	]),
	4: Object.freeze([
		freezeEntry('claude-fable-5-2'),
		freezeEntry('gemini-4-carbon'),
		freezeEntry('gemini-pro-orchestrator'),
		freezeEntry('codex-astro', { family: 'openai', rank: 4, tier: 4, advisoryOnly: true, alias: 'Astro' }),
	]),
});

const BY_ID = new Map();
for (const tierNum of [1, 2, 3, 4]) {
	for (const entry of TIER_CATALOG[tierNum]) {
		BY_ID.set(entry.id, entry);
	}
}

/** True when a model string names a banned Claude 5.6 model (5.5 only). */
export function isBannedClaude56(raw) {
	if (typeof raw !== 'string') return false;
	return CLAUDE_56_RE.test(raw.trim());
}

/** Canonicalizes a model id (strips provider prefix, [context], -YYYYMMDD, and known short aliases). */
export function canonicalizeModelId(raw) {
	if (typeof raw !== 'string') return '';
	const stripped = canonicalModelId(raw);
	if (!stripped) return '';
	return Object.hasOwn(MODEL_ALIASES, stripped) ? MODEL_ALIASES[stripped] : stripped;
}

/** Parses a tier spec (1..4, "T1".."T4", or "tier-1".."tier-4") into an integer 1..4 or null. */
export function parseTierNumber(tier) {
	if (typeof tier === 'number' && Number.isInteger(tier) && tier >= 1 && tier <= 4) return tier;
	const m = /^(?:t|tier-?)([1-4])$/i.exec(String(tier ?? '').trim());
	return m ? Number(m[1]) : null;
}

/** Returns true iff code is one of SECURITY_CAP | DEP_WAIT | OWNER_HOLD | QUOTA_HOLD. */
export function isValidHoldCode(code) {
	return typeof code === 'string' && HOLD_CODES.includes(code);
}

/** Validates sweep count against the locked cap (<= 2). */
export function checkSweepCount(sweepCount) {
	if (typeof sweepCount !== 'number' || !Number.isInteger(sweepCount) || sweepCount < 0) {
		return { ok: false, code: 'INVALID_SWEEP', sweepCount, max: SWEEP_MAX, reason: 'sweepCount must be a non-negative integer' };
	}
	if (sweepCount > SWEEP_MAX) {
		return { ok: false, code: 'SWEEP_CAP', sweepCount, max: SWEEP_MAX, reason: `sweepCount ${sweepCount} exceeds max ${SWEEP_MAX}` };
	}
	return { ok: true, code: 'OK', sweepCount, max: SWEEP_MAX, reason: '' };
}

/** Classifies unit count into locked #202 scope buckets: <3u, 3-4u, >=5u. */
export function classifyScope(unitCount) {
	if (typeof unitCount !== 'number' || !Number.isInteger(unitCount) || unitCount < 0) return null;
	if (unitCount <= SCOPE_TIERS.small.maxUnits) return { units: unitCount, bucket: 'small', label: SCOPE_TIERS.small.label };
	if (unitCount <= SCOPE_TIERS.medium.maxUnits) return { units: unitCount, bucket: 'medium', label: SCOPE_TIERS.medium.label };
	return { units: unitCount, bucket: 'large', label: SCOPE_TIERS.large.label };
}

/**
 * Resolves a model id and optional effort into its catalog entry and effective tier.
 * Respects effort-qualified seats (gemini-4-hydrogen@med+, grok-4.7@xhigh).
 */
export function resolveTierEntry(model, effort = null) {
	if (isBannedClaude56(model)) return null;
	const id = canonicalizeModelId(model);
	const entry = BY_ID.get(id);
	if (!entry) return null;
	const eff = normalizeEffort(effort, id);
	let effectiveTier = entry.tier;
	if (id === 'gemini-4-hydrogen' && eff !== 'medium' && eff !== 'high' && eff !== 'xhigh') {
		effectiveTier = 1;
	} else if (id === 'grok-4.7') {
		if (eff === 'xhigh') effectiveTier = 3;
		else if (eff === 'medium' || eff === 'high') effectiveTier = 2;
		else effectiveTier = 1;
	}
	return { ...entry, effort: eff, effectiveTier };
}

/** Returns summary counts and frozen catalog definition. */
export function catalogSummary() {
	const counts = {
		T1: TIER_CATALOG[1].length,
		T2: TIER_CATALOG[2].length,
		T3: TIER_CATALOG[3].length,
		T4: TIER_CATALOG[4].length,
	};
	return { counts, total: counts.T1 + counts.T2 + counts.T3 + counts.T4, tiers: TIER_CATALOG };
}

/**
 * Enforces the locked 4-Tier budget, +1 fallback ceiling (requiring sameTierTried: true),
 * sweep cap (<= 2), hold code allowlist, and Tier-0 model policy (NO Claude 5.6; NO Opus/Carbon in recall*).
 *
 * Args:
 *     opts: { targetTier, model, effort, fallback, sameTierTried, sweepCount, hold, recallContext }
 *
 * Returns:
 *     { ok, code, reason, model, family, targetTier, modelTier, effectiveTier, fallbackUsed, sameTierTried, sweepCount, hold }
 */
export function checkTierBudget({
	targetTier,
	model,
	effort = null,
	fallback = false,
	sameTierTried = false,
	sweepCount = 0,
	hold = null,
	recallContext = false,
} = {}) {
	const target = parseTierNumber(targetTier);
	const base = {
		model: typeof model === 'string' ? canonicalizeModelId(model) || model : null,
		family: null,
		targetTier: target,
		modelTier: null,
		effectiveTier: null,
		fallbackUsed: false,
		sameTierTried: sameTierTried === true,
		sweepCount,
		hold: hold ?? null,
	};
	if (target === null) {
		return { ok: false, code: 'INVALID_TIER', reason: `targetTier ${JSON.stringify(targetTier)} is not one of T1..T4`, ...base };
	}
	if (isBannedClaude56(model)) {
		return { ok: false, code: 'CLAUDE_56_BANNED', reason: `Claude 5.6 model ${JSON.stringify(model)} is banned (5.5 only)`, ...base };
	}
	if (hold !== null && hold !== undefined && hold !== '' && !isValidHoldCode(hold)) {
		return { ok: false, code: 'INVALID_HOLD', reason: `hold ${JSON.stringify(hold)} is not one of ${HOLD_CODES.join('|')}`, ...base };
	}
	const sweep = checkSweepCount(sweepCount);
	if (!sweep.ok) {
		return { ok: false, code: sweep.code, reason: sweep.reason, ...base };
	}
	const entry = resolveTierEntry(model, effort);
	if (!entry) {
		return { ok: false, code: 'UNKNOWN_MODEL', reason: `model ${JSON.stringify(model)} is not in the locked 4-Tier catalog`, ...base };
	}
	if (recallContext === true && RECALL_BANNED_IDS.has(entry.id)) {
		return {
			ok: false,
			code: 'RECALL_MODEL_BANNED',
			reason: `${entry.id} is banned in recall* runs (NG #367)`,
			...base,
			model: entry.id,
			family: entry.family,
			modelTier: entry.tier,
			effectiveTier: entry.effectiveTier,
		};
	}
	const detail = {
		...base,
		model: entry.id,
		family: entry.family,
		modelTier: entry.tier,
		effectiveTier: entry.effectiveTier,
	};
	if (entry.effectiveTier <= target) {
		return { ok: true, code: 'OK', reason: '', ...detail };
	}
	if (entry.effectiveTier === target + 1) {
		if (fallback === true && sameTierTried === true) {
			return { ok: true, code: 'FALLBACK_PLUS_ONE', reason: `approved +1 fallback from T${target} to T${entry.effectiveTier} after sameTierTried`, ...detail, fallbackUsed: true };
		}
		return {
			ok: false,
			code: 'TIER_CEILING',
			reason: `${entry.id} (effective T${entry.effectiveTier}) exceeds T${target}; +1 fallback requires fallback=true and sameTierTried=true`,
			...detail,
		};
	}
	return {
		ok: false,
		code: 'TIER_CEILING',
		reason: `${entry.id} (effective T${entry.effectiveTier}) exceeds T${target} by more than +1`,
		...detail,
	};
}

function main(argv) {
	if (argv.length === 1 && argv[0] === '--summary') {
		process.stdout.write(`${JSON.stringify(catalogSummary(), null, 2)}\n`);
		return 0;
	}
	process.stderr.write('tier-budget: usage: node tier-budget.mjs --summary\n');
	return 2;
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
	process.exitCode = main(process.argv.slice(2));
}
