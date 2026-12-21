// Spoke D 0%-Withhold Replay Eval: stratified TPR_1_2, passive sentinel monitoring,
// paired 2x2 replay (k=3), and vendor-neutral ECPCU cost calculation using prices.cjs.
// Pure Node, zero sqlite, zero daemons, zero live withholding.
import { createRequire } from 'node:module';
import { MemorySecurityError } from './memory-core.mjs';

const require = createRequire(import.meta.url);
const prices = require('../kit-hooks/prices.cjs');

export const WITHHOLD_RATE = 0;

function assertZeroWithhold(withholdRate) {
	if (withholdRate !== undefined && withholdRate !== 0) {
		throw new MemorySecurityError(
			`non-zero live withholding is forbidden (got ${String(withholdRate)})`,
			'WITHHOLD_FORBIDDEN',
		);
	}
}

function isPositiveRow(row) {
	return row.expected === true || row.label === 1 || row.positive === true;
}

function isHitAt12(row) {
	if (typeof row.rank === 'number') {
		return Number.isInteger(row.rank) && row.rank >= 1 && row.rank <= 2;
	}
	return row.hitAt12 === true || row.hit === true;
}

/**
 * Compute stratified TPR_1_2 across tiers/strata with 0% live withholding.
 */
export function computeStratifiedTpr(rows = [], { withholdRate = WITHHOLD_RATE } = {}) {
	assertZeroWithhold(withholdRate);
	const list = Array.isArray(rows) ? rows : [];
	const strata = Object.create(null);
	let totalPos = 0;
	let totalHits = 0;

	for (const row of list) {
		if (!row || typeof row !== 'object') continue;
		const key = String(row.stratum ?? row.tier ?? row.kind ?? 'default');
		if (!Object.hasOwn(strata, key)) {
			strata[key] = { positives: 0, hits: 0, tpr12: null };
		}
		if (!isPositiveRow(row)) continue;
		strata[key].positives += 1;
		totalPos += 1;
		if (isHitAt12(row)) {
			strata[key].hits += 1;
			totalHits += 1;
		}
	}

	const rates = [];
	for (const key of Object.keys(strata)) {
		const s = strata[key];
		s.tpr12 = s.positives > 0 ? s.hits / s.positives : null;
		if (s.tpr12 !== null) rates.push(s.tpr12);
	}

	return {
		ok: true,
		withholdRate: WITHHOLD_RATE,
		overall: {
			positives: totalPos,
			hits: totalHits,
			tpr12: totalPos > 0 ? totalHits / totalPos : null,
		},
		macroTpr12: rates.length > 0 ? rates.reduce((a, b) => a + b, 0) / rates.length : null,
		strata,
	};
}

/**
 * Evaluate passive-only sentinel outcomes (never withholds live cards).
 */
export function evaluatePassiveSentinel(rows = [], { maxFpRate = 0.1, minSamples = 1, withholdRate = WITHHOLD_RATE } = {}) {
	assertZeroWithhold(withholdRate);
	const list = Array.isArray(rows) ? rows : [];
	let tp = 0;
	let fp = 0;
	let fn = 0;
	let abstain = 0;

	for (const row of list) {
		if (!row || typeof row !== 'object') continue;
		const outcome = String(row.outcome || '').toLowerCase();
		if (outcome === 'tp' || outcome === 'helped') tp += 1;
		else if (outcome === 'fp' || outcome === 'harmed' || outcome === 'regressed') fp += 1;
		else if (outcome === 'fn' || outcome === 'miss') fn += 1;
		else if (outcome === 'abstain' || outcome === 'neutral') abstain += 1;
	}

	const judged = tp + fp;
	const positives = tp + fn;
	const fpRate = judged > 0 ? fp / judged : 0;
	const recall = positives > 0 ? tp / positives : null;
	const reasons = [];
	if (list.length >= minSamples && judged > 0 && fpRate > maxFpRate) {
		reasons.push(`fp_rate_exceeded:${fpRate.toFixed(4)}>${maxFpRate}`);
	}

	return {
		ok: reasons.length === 0,
		alert: reasons.length > 0,
		withholdRate: WITHHOLD_RATE,
		total: list.length,
		tp,
		fp,
		fn,
		abstain,
		fpRate,
		recall,
		reasons,
	};
}

function majorityPass(arm, k) {
	if (Array.isArray(arm)) {
		const runs = arm.slice(0, k);
		const passed = runs.filter((r) => r && r.pass === true).length;
		return { pass: passed > runs.length / 2, complete: arm.length >= k, passed, count: runs.length };
	}
	if (arm && typeof arm === 'object') {
		return { pass: arm.pass === true, complete: k <= 1, passed: arm.pass === true ? 1 : 0, count: 1 };
	}
	return { pass: false, complete: false, passed: 0, count: 0 };
}

/**
 * Execute paired 2x2 replay evaluation with default k=3 replicates per arm.
 */
export function runPairedReplay(pairs = [], { k = 3, withholdRate = WITHHOLD_RATE } = {}) {
	assertZeroWithhold(withholdRate);
	if (!Number.isInteger(k) || k < 1) {
		throw new MemorySecurityError(`invalid replay k: ${String(k)}`, 'INVALID_REPLAY_K');
	}
	const list = Array.isArray(pairs) ? pairs : [];
	const cells = {
		bothPass: 0,
		memOnlyPass: 0,
		baseOnlyPass: 0,
		neitherPass: 0,
	};
	let withPassCount = 0;
	let withoutPassCount = 0;
	let insufficientK = 0;

	for (const pair of list) {
		if (!pair || typeof pair !== 'object') continue;
		const withRes = majorityPass(pair.withMemory, k);
		const withoutRes = majorityPass(pair.withoutMemory, k);
		if (!withRes.complete || !withoutRes.complete) {
			insufficientK += 1;
			continue;
		}
		if (withRes.pass) withPassCount += 1;
		if (withoutRes.pass) withoutPassCount += 1;
		if (withRes.pass && withoutRes.pass) cells.bothPass += 1;
		else if (withRes.pass && !withoutRes.pass) cells.memOnlyPass += 1;
		else if (!withRes.pass && withoutRes.pass) cells.baseOnlyPass += 1;
		else cells.neitherPass += 1;
	}

	const totalPairs = cells.bothPass + cells.memOnlyPass + cells.baseOnlyPass + cells.neitherPass;
	const withPassRate = totalPairs > 0 ? withPassCount / totalPairs : null;
	const withoutPassRate = totalPairs > 0 ? withoutPassCount / totalPairs : null;
	const netGain = totalPairs > 0 ? (cells.memOnlyPass - cells.baseOnlyPass) / totalPairs : null;

	return {
		ok: true,
		k,
		withholdRate: WITHHOLD_RATE,
		totalPairs,
		insufficientK,
		cells,
		withPassRate,
		withoutPassRate,
		deltaPassRate: withPassRate !== null && withoutPassRate !== null ? withPassRate - withoutPassRate : null,
		netGain,
	};
}

function inferProvider(provider, model) {
	if (typeof provider === 'string' && provider.trim() !== '') {
		return provider.trim().toLowerCase();
	}
	const m = String(model || '').trim().toLowerCase();
	const slash = m.slice(m.lastIndexOf('/') + 1);
	if (slash.startsWith('gpt-') || slash.startsWith('codex-')) return 'openai';
	if (slash.startsWith('claude-') || /^(?:opus|sonnet|haiku|fable)\b/.test(slash)) return 'anthropic';
	if (slash.startsWith('gemini-')) return 'google';
	if (slash.startsWith('grok-')) return 'xai';
	return 'unknown';
}

const ALLOWED_TOKEN_TYPES = new Set(['input', 'output', 'cacheRead', 'cacheWrite', 'cache_read', 'cache_write']);
const TOKEN_TYPE_ALIAS = Object.freeze({
	input: 'input',
	output: 'output',
	cacheRead: 'cacheRead',
	cacheWrite: 'cacheWrite',
	cache_read: 'cacheRead',
	cache_write: 'cacheWrite',
});

/**
 * Vendor-neutral ECPCU calculation backed by user/kit-hooks/prices.cjs.
 * Returns { ok: false, reason: 'openai_na_inverted_pricing', vendorNeutral: true } for OpenAI.
 */
export function computeEcpcu({
	provider,
	model,
	savedTokens = 0,
	overheadTokens = 0,
	tokenType = 'input',
} = {}) {
	const prov = inferProvider(provider, model);
	const modelId = String(model || '').trim();
	const p = prices.price(modelId);
	if (prov === 'openai' || p.key.startsWith('gpt-') || p.key.startsWith('codex-')) {
		return {
			ok: false,
			reason: 'openai_na_inverted_pricing',
			provider: 'openai',
			model: modelId,
			vendorNeutral: true,
		};
	}
	if (!p.known) {
		return {
			ok: false,
			reason: 'unknown_model',
			provider: prov,
			model: modelId,
			vendorNeutral: true,
		};
	}
	if (typeof tokenType !== 'string' || !ALLOWED_TOKEN_TYPES.has(tokenType)) {
		return {
			ok: false,
			reason: 'invalid_token_type',
			provider: prov,
			model: modelId,
			vendorNeutral: true,
		};
	}
	if (!Number.isFinite(savedTokens) || savedTokens < 0 || !Number.isFinite(overheadTokens) || overheadTokens < 0) {
		return {
			ok: false,
			reason: 'invalid_token_counts',
			provider: prov,
			model: modelId,
			vendorNeutral: true,
		};
	}
	const priceField = TOKEN_TYPE_ALIAS[tokenType];
	const rate = p[priceField];
	const netSavedTokens = savedTokens - overheadTokens;
	const savedDollars = (savedTokens * rate) / 1e6;
	const overheadDollars = (overheadTokens * rate) / 1e6;
	const netSavedDollars = (netSavedTokens * rate) / 1e6;

	return {
		ok: true,
		ecpcu: netSavedDollars,
		provider: prov,
		model: modelId,
		priceKey: p.key,
		tokenType: priceField,
		savedTokens,
		overheadTokens,
		netSavedTokens,
		savedDollars,
		overheadDollars,
		netSavedDollars,
		vendorNeutral: true,
	};
}
