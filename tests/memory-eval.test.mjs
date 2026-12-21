// Spoke D 0%-Withhold Replay Eval & flow-check MemoryOutcomeRow close-receipt tests.
import { test } from './harness.mjs';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const MOD = path.resolve('user/kit-tools/memory-eval.mjs');
const FLOW_MOD = path.resolve('user/kit-tools/flow-check.mjs');
const CONTRACTS_MOD = path.resolve('user/kit-tools/contracts.mjs');

const loadEval = async () => {
	assert.ok(fs.existsSync(MOD), 'user/kit-tools/memory-eval.mjs does not exist yet');
	return import(pathToFileURL(MOD).href);
};

// why: catches non-zero live withholding rate or missing exports in memory-eval.mjs
test('memory-eval.mjs enforces 0% live withholding and exports pure-Node eval API', async () => {
	const mod = await loadEval();
	assert.equal(mod.WITHHOLD_RATE, 0);
	for (const name of ['computeStratifiedTpr', 'evaluatePassiveSentinel', 'runPairedReplay', 'computeEcpcu']) {
		assert.equal(typeof mod[name], 'function', `memory-eval.mjs must export ${name}`);
	}
	const src = fs.readFileSync(MOD, 'utf8');
	assert.ok(!new RegExp(`node:${'sql'}ite`).test(src), 'must never import node:sqlite');
});

// why: catches incorrect stratified TPR_1_2 calculation or passive sentinel alert logic
test('computeStratifiedTpr and evaluatePassiveSentinel report 0% withhold stratified metrics', async () => {
	const { computeStratifiedTpr, evaluatePassiveSentinel } = await loadEval();

	const tpr = computeStratifiedTpr([
		{ stratum: 'L1', expected: true, rank: 1 },
		{ stratum: 'L1', expected: true, rank: 2 },
		{ stratum: 'L2', expected: true, rank: 1 },
		{ stratum: 'L2', expected: true, rank: 4 },
		{ stratum: 'L2', expected: false, rank: null },
	]);
	assert.equal(tpr.ok, true);
	assert.equal(tpr.withholdRate, 0);
	assert.equal(tpr.overall.positives, 4);
	assert.equal(tpr.overall.hits, 3);
	assert.equal(tpr.overall.tpr12, 0.75);
	assert.equal(tpr.strata.L1.tpr12, 1);
	assert.equal(tpr.strata.L2.tpr12, 0.5);
	assert.equal(tpr.macroTpr12, 0.75);

	const calm = evaluatePassiveSentinel([
		{ outcome: 'tp' },
		{ outcome: 'tp' },
		{ outcome: 'abstain' },
	], { maxFpRate: 0.1 });
	assert.equal(calm.ok, true);
	assert.equal(calm.alert, false);
	assert.equal(calm.withholdRate, 0);

	const noisy = evaluatePassiveSentinel([
		{ outcome: 'tp' },
		{ outcome: 'fp' },
	], { maxFpRate: 0.1 });
	assert.equal(noisy.alert, true);
	assert.equal(noisy.fpRate, 0.5);
	assert.equal(noisy.withholdRate, 0);
});

// why: catches broken paired 2x2 replay counting or non-k=3 default handling
test('runPairedReplay executes paired 2x2 replay with default k=3 and rejects non-zero withholdRate', async () => {
	const { runPairedReplay } = await loadEval();
	const pairs = [
		{ id: 'p1', withMemory: [{ pass: true }, { pass: true }, { pass: true }], withoutMemory: [{ pass: false }, { pass: false }, { pass: false }] },
		{ id: 'p2', withMemory: [{ pass: true }, { pass: true }, { pass: false }], withoutMemory: [{ pass: true }, { pass: true }, { pass: true }] },
		{ id: 'p3', withMemory: [{ pass: false }, { pass: false }, { pass: false }], withoutMemory: [{ pass: true }, { pass: false }, { pass: false }] },
		{ id: 'p4', withMemory: [{ pass: false }, { pass: false }, { pass: false }], withoutMemory: [{ pass: false }, { pass: false }, { pass: false }] },
	];
	const res = runPairedReplay(pairs, { k: 3 });
	assert.equal(res.ok, true);
	assert.equal(res.k, 3);
	assert.equal(res.withholdRate, 0);
	assert.equal(res.cells.memOnlyPass, 1);
	assert.equal(res.cells.bothPass, 1);
	assert.equal(res.cells.baseOnlyPass, 0);
	assert.equal(res.cells.neitherPass, 2);
	assert.equal(res.netGain, 0.25);

	assert.throws(
		() => runPairedReplay(pairs, { k: 3, withholdRate: 0.1 }),
		(err) => err.name === 'MemorySecurityError' && err.exitCode === 2 && err.hookFault === true,
	);
});

// why: catches missing OpenAI inverted-pricing refusal or wrong prices.cjs lookup in computeEcpcu
test('computeEcpcu uses prices.cjs vendor-neutrally and returns openai_na_inverted_pricing for OpenAI', async () => {
	const { computeEcpcu } = await loadEval();

	const openai = computeEcpcu({ provider: 'openai', model: 'gpt-5.4-mini', savedTokens: 10000, overheadTokens: 1000 });
	assert.equal(openai.ok, false);
	assert.equal(openai.reason, 'openai_na_inverted_pricing');
	assert.equal(openai.vendorNeutral, true);

	const openaiInferred = computeEcpcu({ model: 'gpt-5.4', savedTokens: 10000, overheadTokens: 1000 });
	assert.equal(openaiInferred.ok, false);
	assert.equal(openaiInferred.reason, 'openai_na_inverted_pricing');

	const anthropic = computeEcpcu({ provider: 'anthropic', model: 'claude-sonnet-5-5', savedTokens: 1000000, overheadTokens: 500000 });
	assert.equal(anthropic.ok, true);
	assert.equal(anthropic.vendorNeutral, true);
	assert.equal(anthropic.netSavedTokens, 500000);
	assert.equal(anthropic.ecpcu, 1);

	const google = computeEcpcu({ provider: 'google', model: 'gemini-3.8-flash', savedTokens: 1000000, overheadTokens: 0 });
	assert.equal(google.ok, true);
	assert.equal(google.vendorNeutral, true);
	assert.equal(google.ecpcu, 0.75);

	const unknown = computeEcpcu({ provider: 'other', model: 'mystery-llm', savedTokens: 100, overheadTokens: 10 });
	assert.equal(unknown.ok, false);
	assert.equal(unknown.reason, 'unknown_model');
});

// why: catches flow-check.mjs failing to validate HMAC-signed MemoryOutcomeRow close-receipt entries
test('flow-check.mjs validates HMAC-signed MemoryOutcomeRow entries via verifyMemoryOutcomeRow', async () => {
	const flow = await import(pathToFileURL(FLOW_MOD).href);
	const { signMemoryRow } = await import(pathToFileURL(CONTRACTS_MOD).href);
	assert.equal(typeof flow.validateCloseMemoryOutcomes, 'function', 'flow-check.mjs must export validateCloseMemoryOutcomes');
	assert.ok(Array.isArray(flow.CLOSE_KEYS_WITH_MEMORY), 'flow-check.mjs must export CLOSE_KEYS_WITH_MEMORY');
	assert.ok(flow.CLOSE_KEYS_WITH_MEMORY.includes('memoryOutcomes'));

	const key = crypto.randomBytes(32);
	const goodRow = signMemoryRow({
		at: '2026-12-20T12:00:00.000Z',
		kind: 'mem:outcome',
		sessionId: 'sess-1',
		cardId: 'card-1',
		outcome: 'helped',
	}, key);
	assert.equal(flow.validateCloseMemoryOutcomes([goodRow], key).ok, true);

	const tampered = { ...goodRow, outcome: 'tampered' };
	assert.equal(flow.validateCloseMemoryOutcomes([tampered], key).ok, false);
	assert.equal(flow.validateCloseMemoryOutcomes([goodRow], crypto.randomBytes(32)).ok, false);
	assert.equal(flow.validateCloseMemoryOutcomes('not-an-array', key).ok, false);
});
