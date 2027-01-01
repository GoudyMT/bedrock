// Unit U7 (#237 C14): worker.mjs modelUsage and actualModel telemetry recording.
import { test } from './harness.mjs';
import assert from 'node:assert/strict';
import * as workerMod from '../user/kit-tools/worker.mjs';

// why: guards rule:instruments-and-evals catches worker.mjs failing to extract actualModel and modelUsage when present in the stream
test('C14 meter records actualModel and modelUsage when present in stream events', () => {
	const mod = workerMod;
	assert.equal(typeof mod.meter, 'function', 'worker.mjs must export meter()');
	const m = mod.meter();
	m.feed({ type: 'system', subtype: 'init', model: 'claude-sonnet-4-6' });
	m.feed({
		type: 'assistant',
		message: {
			id: 'msg-1',
			model: 'claude-opus-4-8',
			usage: { input_tokens: 100, cache_read_input_tokens: 50, cache_creation_input_tokens: 0 },
		},
	});
	const modelUsage = {
		'claude-opus-4-8': { inputTokens: 100, outputTokens: 25, cacheReadInputTokens: 50, costUSD: 0.01 },
	};
	m.feed({
		type: 'result',
		subtype: 'success',
		is_error: false,
		modelUsage,
		total_cost_usd: 0.01,
	});
	const totals = m.totals();
	assert.equal(totals.actualModel, 'claude-opus-4-8');
	assert.deepEqual(totals.modelUsage, modelUsage);
	assert.equal(totals.liveTokens, 150);
	assert.equal(totals.coldMisses, 0);
	assert.equal(totals.retryCount, 0);
});

// why: guards rule:instruments-and-evals catches worker.mjs fabricating actualModel or modelUsage when stream events omit them
test('C14 meter omits actualModel and modelUsage when absent from stream events', () => {
	const mod = workerMod;
	assert.equal(typeof mod.meter, 'function', 'worker.mjs must export meter()');
	const m = mod.meter();
	m.feed({ type: 'system', subtype: 'init' });
	m.feed({
		type: 'assistant',
		message: {
			id: 'msg-2',
			usage: { input_tokens: 80, cache_read_input_tokens: 0, cache_creation_input_tokens: 20 },
		},
	});
	m.feed({
		type: 'result',
		subtype: 'success',
		is_error: false,
		total_cost_usd: 0.002,
	});
	const totals = m.totals();
	assert.equal(totals.actualModel, undefined);
	assert.equal(totals.modelUsage, undefined);
	assert.equal(totals.liveTokens, 100);
	assert.equal('actualModel' in totals, false);
	assert.equal('modelUsage' in totals, false);
});

// why: guards rule:instruments-and-evals catches worker.mjs falling back incorrectly when only init event carries model
test('C14 meter uses init model when assistant message omits model', () => {
	const mod = workerMod;
	assert.equal(typeof mod.meter, 'function', 'worker.mjs must export meter()');
	const m = mod.meter();
	m.feed({ type: 'system', subtype: 'init', model: 'claude-sonnet-4-6' });
	m.feed({
		type: 'assistant',
		message: {
			id: 'msg-3',
			usage: { input_tokens: 40, cache_read_input_tokens: 10, cache_creation_input_tokens: 0 },
		},
	});
	const totals = m.totals();
	assert.equal(totals.actualModel, 'claude-sonnet-4-6');
	assert.equal(totals.modelUsage, undefined);
});
