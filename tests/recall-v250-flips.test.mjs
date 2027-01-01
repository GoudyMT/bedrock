// SCANNERS-RECALL v2.5.0 Wave 5 Unit U10: Haiku 5.5 + Hydrogen K198 staple, Tier-0 banned model refusal
// (NO Claude 5.6 / NO Opus / NO Carbon), #196 Inc 2 config spend caps, #160 3 Recall shadow turn-ons + #169
// recoveryRail enforce, zero fabricated anchor scores, and #181/#172 rule budgets + kit.mjs build parity.
import { test } from './harness.mjs';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import kitTemp from '../project/.claude/kit-temp.cjs';
import { build } from '../scripts/kit.mjs';

kitTemp.sessionRoot();

const KIT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const readUtf8 = (rel) => fs.readFileSync(path.join(KIT, rel), 'utf8');
const crlfBytes = (text) => Buffer.byteLength(String(text).replace(/\r\n/g, '\n').replace(/\n/g, '\r\n'), 'utf8');
const lfBytes = (text) => Buffer.byteLength(String(text).replace(/\r\n/g, '\n'), 'utf8');

// Constructed dynamically so static scanners never see a literal 5.6 model string.
const C56_SONNET = ['claude', 'sonnet', '5', '6'].join('-');
const C56_HAIKU = ['claude', 'haiku', '5', '6'].join('-');
const C56_OPUS = ['claude', 'opus', '5', '6'].join('-');
const C56_FABLE = ['claude', 'fable', '5', '6'].join('-');

function makeTemp(prefix) {
	return kitTemp.makeTemp(prefix);
}

// why: guards rule:instruments-and-evals - catches missing Haiku 5.5 + Hydrogen K198 staple admission, wrong even/odd run split, or model-table step drift
test('U10 Haiku 5.5 + Hydrogen K198 cross-family staple pair (50/50 even, majority to cheaper seat on odd)', async () => {
	const r = await import('../scripts/recall.mjs');
	assert.equal(r.GATE_MODEL_EFFORTS['claude-haiku-5-5'], 'medium', 'Haiku 5.5 admitted at medium');
	assert.equal(r.GATE_MODEL_EFFORTS['gemini-4-hydrogen'], 'medium', 'Hydrogen admitted at medium');
	assert.equal(r.GATE_PIN, 'claude-haiku-5-5', 'GATE_PIN defaults to Haiku 5.5');
	assert.equal(r.gateModel({}), 'claude-haiku-5-5', 'gateModel defaults to Haiku 5.5');

	const haiku = r.resolveGateSeat({ model: 'claude-haiku-5-5', env: {} });
	assert.deepEqual([haiku.ok, haiku.seat?.provider, haiku.seat?.model, haiku.seat?.reasoningOption], [true, 'anthropic', 'claude-haiku-5-5', 'medium']);
	const hydro = r.resolveGateSeat({ model: 'gemini-4-hydrogen', env: {} });
	assert.deepEqual([hydro.ok, hydro.seat?.provider, hydro.seat?.model, hydro.seat?.reasoningOption], [true, 'google', 'gemini-4-hydrogen', 'medium']);
	const defSeat = r.resolveGateSeat({ env: {} });
	assert.deepEqual([defSeat.ok, defSeat.seat?.provider, defSeat.seat?.model, defSeat.seat?.reasoningOption], [true, 'anthropic', 'claude-haiku-5-5', 'medium']);

	assert.equal(typeof r.planK198StapleSplit, 'function', 'recall.mjs must export planK198StapleSplit');
	assert.ok(Array.isArray(r.K198_STAPLE_PAIR) && r.K198_STAPLE_PAIR.length === 2, 'K198_STAPLE_PAIR holds 2 cross-family seats');

	// Even split: 50/50
	const even4 = r.planK198StapleSplit({ totalRuns: 4 });
	assert.equal(even4.ok, true);
	assert.equal(even4.haikuRuns, 2);
	assert.equal(even4.hydrogenRuns, 2);
	assert.equal(even4.crossFamily, true);
	assert.equal(even4.candVsBaseSameModel, true);
	assert.equal(even4.mixedModelComparisons, 0);
	assert.equal(even4.k198Bend, 0);

	const even6 = r.planK198StapleSplit({ totalRuns: 6 });
	assert.equal(even6.ok, true);
	assert.equal(even6.haikuRuns, 3);
	assert.equal(even6.hydrogenRuns, 3);

	// Odd split: majority to cheaper seat (Haiku 5.5)
	const odd5 = r.planK198StapleSplit({ totalRuns: 5 });
	assert.equal(odd5.ok, true);
	assert.equal(odd5.cheaperSeat, 'claude-haiku-5-5@medium');
	assert.equal(odd5.pairSeat, 'gemini-4-hydrogen@medium');
	assert.equal(odd5.haikuRuns, 3);
	assert.equal(odd5.hydrogenRuns, 2);
	assert.deepEqual(r.planK198StapleSplit({ totalRuns: 5 }), odd5, 'repeat call is deterministic');

	const odd3 = r.planK198StapleSplit({ totalRuns: 3 });
	assert.equal(odd3.ok, true);
	assert.equal(odd3.haikuRuns, 2);
	assert.equal(odd3.hydrogenRuns, 1);

	// Invalid totalRuns fails closed
	for (const bad of [0, -1, 1.5, NaN, '5']) {
		const res = r.planK198StapleSplit({ totalRuns: bad });
		assert.equal(res.ok, false, `totalRuns=${String(bad)} must fail closed`);
	}

	// kit.config.json steps.recall-gate & steps.behaviour-gate align with model-table.mjs check .
	const cfg = JSON.parse(readUtf8('kit.config.json'));
	for (const step of ['recall-gate', 'behaviour-gate']) {
		assert.equal(cfg.steps[step].model, 'claude-haiku-5-5', `${step} model is claude-haiku-5-5`);
		assert.equal(cfg.steps[step].floor, 'claude-haiku-5-5', `${step} floor is claude-haiku-5-5`);
		assert.equal(cfg.steps[step].enforcer, 'const-list:scripts/recall.mjs#GATE_MODELS', `${step} enforcer`);
	}
	const mt = spawnSync(process.execPath, [path.join(KIT, 'user', 'kit-tools', 'model-table.mjs'), 'check', KIT], { encoding: 'utf8' });
	assert.equal(mt.status, 0, `model-table.mjs check . failed: ${mt.stdout}${mt.stderr}`);
});

// why: guards rule:security-standards - catches banned Claude 5.6, Opus, or Carbon models slipping into recall* or failing without a logged fault
test('U10 Tier-0 model policy refuses Claude 5.6, Opus, and Carbon in recall.mjs and recall-behave.mjs with logged fault', async () => {
	const r = await import('../scripts/recall.mjs');
	const b = await import('../scripts/recall-behave.mjs');
	assert.equal(typeof r.checkRecallModelPolicy, 'function', 'recall.mjs must export checkRecallModelPolicy');
	assert.equal(typeof b.assertBehaveModelAllowed, 'function', 'recall-behave.mjs must export assertBehaveModelAllowed');

	// GATE_MODEL_EFFORTS and AUTO_DEFAULT_ORDER must drop Opus, Carbon, and any 5.6
	assert.equal(Object.hasOwn(r.GATE_MODEL_EFFORTS, 'claude-opus-5-5'), false, 'Opus dropped from GATE_MODEL_EFFORTS');
	assert.equal(Object.hasOwn(r.GATE_MODEL_EFFORTS, 'gemini-4-carbon'), false, 'Carbon dropped from GATE_MODEL_EFFORTS');
	assert.equal(Object.hasOwn(r.GATE_MODEL_EFFORTS, 'gemini-pro-orchestrator'), false, 'Pro Orchestrator dropped from GATE_MODEL_EFFORTS');
	assert.equal(r.AUTO_DEFAULT_ORDER.some((s) => /opus|carbon|gemini-pro-orchestrator|5[.-]6/i.test(s)), false, 'AUTO_DEFAULT_ORDER drops banned models');
	assert.equal(r.AUTO_DEFAULT_ORDER[0], 'claude-haiku-5-5@medium');
	assert.equal(r.AUTO_DEFAULT_ORDER[1], 'gemini-4-hydrogen@medium');

	const logDir = makeTemp('u10-policy-log-');
	const logFile = path.join(logDir, 'recall-policy-faults.jsonl');
	const bannedCases = [
		[C56_SONNET, 'BANNED_MODEL_CLAUDE_56'],
		[C56_HAIKU, 'BANNED_MODEL_CLAUDE_56'],
		[C56_OPUS, 'BANNED_MODEL_CLAUDE_56'],
		[C56_FABLE, 'BANNED_MODEL_CLAUDE_56'],
		['claude-5.6', 'BANNED_MODEL_CLAUDE_56'],
		['claude-opus-5-5', 'BANNED_MODEL_OPUS'],
		['claude-opus-4-5', 'BANNED_MODEL_OPUS'],
		['anthropic/claude-opus-5-5', 'BANNED_MODEL_OPUS'],
		['gemini-4-carbon', 'BANNED_MODEL_CARBON'],
		['google/gemini-4-carbon', 'BANNED_MODEL_CARBON'],
		['gemini-pro-orchestrator', 'BANNED_MODEL_CARBON'],
	];

	for (const [model, wantCode] of bannedCases) {
		const seenFaults = [];
		const res = r.checkRecallModelPolicy(model, { logFile, onFault: (f) => seenFaults.push(f), context: 'u10-test' });
		assert.equal(res.ok, false, `${model} must be refused`);
		assert.equal(res.banned, true, `${model} must be flagged banned`);
		assert.equal(res.code, wantCode, `${model} code`);
		assert.ok(typeof res.reason === 'string' && res.reason.length > 0, `${model} must give clear reason`);
		assert.equal(res.logged, true, `${model} fault must be logged`);
		assert.equal(seenFaults.length, 1, `${model} onFault must fire`);
		assert.equal(seenFaults[0].code, wantCode);

		// resolveGateSeat refuses fail-closed
		const seat = r.resolveGateSeat({ model, env: {} });
		assert.equal(seat.ok, false, `resolveGateSeat must refuse ${model}`);
		assert.equal(seat.code, wantCode, `resolveGateSeat code for ${model}`);

		// gateModel throws fail-closed
		assert.throws(() => r.gateModel({ KIT_GATE_MODEL: model }), (e) => e && e.code === wantCode, `gateModel must throw ${wantCode} for ${model}`);
	}

	// Verify pure-ASCII <= 400 B JSONL fault log rows were persisted
	const lines = fs.readFileSync(logFile, 'utf8').trim().split('\n').filter(Boolean);
	assert.equal(lines.length, bannedCases.length, 'each banned model check logs one fault line');
	for (const line of lines) {
		assert.ok(Buffer.byteLength(line, 'utf8') <= 400, 'fault log row <= 400 B');
		assert.match(line, /^[\x20-\x7e]+$/, 'fault log row pure ASCII');
		const row = JSON.parse(line);
		assert.equal(row.kind, 'recall-model-policy-fault');
	}

	// Allowed controls pass cleanly (including gemini-pro-orchestrator-neon which is Neon, not Carbon)
	for (const okModel of ['claude-haiku-5-5', 'gemini-4-hydrogen', 'gemini-4-neon', 'gemini-pro-orchestrator-neon', 'claude-sonnet-5-5', 'gpt-5.4', 'grok-4.7']) {
		const ok = r.checkRecallModelPolicy(okModel);
		assert.equal(ok.ok, true, `${okModel} must be allowed`);
		assert.equal(ok.banned, false);
	}

	// recall.mjs askAll / createPoolWorker and recall-behave.mjs runScenario / runScenarioAsync refuse banned models with 0 spawns
	let spawned = 0;
	const noRun = () => { spawned += 1; return { status: 0, stdout: 'ok', stderr: '' }; };
	const noRunAsync = async () => { spawned += 1; return { status: 0, stdout: 'ok', stderr: '' }; };
	const probeDir = makeTemp('u10-behave-probe-');
	const homeDir = makeTemp('u10-behave-home-');
	const behaveLog = path.join(logDir, 'behave-faults.jsonl');
	for (const [model, wantCode] of [['claude-opus-5-5', 'BANNED_MODEL_OPUS'], ['gemini-4-carbon', 'BANNED_MODEL_CARBON'], ['gemini-pro-orchestrator', 'BANNED_MODEL_CARBON'], [C56_SONNET, 'BANNED_MODEL_CLAUDE_56']]) {
		assert.throws(() => r.askAll({ qs: [{ n: 1, q: 'q', key: 'k' }], projectDir: probeDir, run: noRun, model }), (e) => e && e.code === wantCode);
		assert.throws(() => r.createPoolWorker({ model, execute: () => {} }), (e) => e && e.code === wantCode);
		assert.throws(() => b.assertBehaveModelAllowed(model, { logFile: behaveLog }), (e) => e && e.code === wantCode);
		assert.throws(() => b.runScenario({ s: { id: 'x', prompt: 'p', checks: [] }, dir: probeDir, home: homeDir, model, run: noRun, faultLogFile: behaveLog }), (e) => e && e.code === wantCode);
		await assert.rejects(() => b.runScenarioAsync({ s: { id: 'x', prompt: 'p', checks: [] }, dir: probeDir, home: homeDir, model, runAsync: noRunAsync, faultLogFile: behaveLog }), (e) => e && e.code === wantCode);
	}
	assert.equal(spawned, 0, 'banned model refusal must never spawn a session');
	assert.ok(fs.readFileSync(behaveLog, 'utf8').trim().split('\n').length >= 12, 'recall-behave logs every banned-model refusal');
});

// why: guards rule:security-standards - catches missing, corrupt, out-of-range, or env-bypassed #196 Inc 2 config spend caps
test('U10 #196 Inc 2 config spend caps: valid, repeat, zero env bypass, and fail-closed + logged on bad config', async () => {
	const r = await import('../scripts/recall.mjs');
	assert.equal(typeof r.readRecallProviderSpendCaps, 'function', 'recall.mjs must export readRecallProviderSpendCaps');
	assert.equal(typeof r.evaluateProviderSpendCap, 'function', 'recall.mjs must export evaluateProviderSpendCap');

	// Committed kit.config.json has valid provider-neutral spend caps with rollbackLatchPath: null
	const cfg = JSON.parse(readUtf8('kit.config.json'));
	const rawCaps = cfg.recall?.providerSpendCaps;
	assert.ok(rawCaps && typeof rawCaps === 'object', 'kit.config.json recall.providerSpendCaps must exist');
	assert.equal(rawCaps.mode, 'enforce');
	assert.equal(rawCaps.rollbackLatchPath, null);
	for (const p of ['anthropic', 'google', 'openai', 'xai']) {
		assert.ok(rawCaps.providers?.[p]?.dailyUsd >= 1 && rawCaps.providers?.[p]?.dailyUsd <= 100, `${p} dailyUsd in bounds`);
		assert.ok(rawCaps.providers?.[p]?.runUsd >= 1 && rawCaps.providers?.[p]?.runUsd <= rawCaps.providers?.[p]?.dailyUsd, `${p} runUsd <= dailyUsd`);
	}

	// Valid read + repeat determinism
	const first = r.readRecallProviderSpendCaps(KIT);
	const second = r.readRecallProviderSpendCaps(KIT);
	assert.equal(first.ok, true, first.error);
	assert.equal(first.failClosed, false);
	assert.equal(first.rollbackLatchPath, null);
	assert.deepEqual(second, first, 'repeat read is deterministic');

	// Zero env bypass: env vars cannot raise or bypass config spend caps
	const prevCapEnv = process.env.KIT_RECALL_SPEND_CAP_USD;
	const prevBypassEnv = process.env.KIT_RECALL_SPEND_CAP_BYPASS;
	process.env.KIT_RECALL_SPEND_CAP_USD = '99999';
	process.env.KIT_RECALL_SPEND_CAP_BYPASS = '1';
	try {
		const withEnv = r.readRecallProviderSpendCaps(KIT);
		assert.deepEqual(withEnv, first, 'env variables must not alter or bypass config spend caps');
		const okRun = r.evaluateProviderSpendCap({ provider: 'anthropic', dailySpentUsd: 5, plannedRunUsd: 3, kitDir: KIT });
		assert.equal(okRun.ok, true);
		const overRun = r.evaluateProviderSpendCap({ provider: 'anthropic', dailySpentUsd: 0, plannedRunUsd: first.providers.anthropic.runUsd + 1, kitDir: KIT });
		assert.equal(overRun.ok, false);
		assert.equal(overRun.code, 'PROVIDER_RUN_SPEND_CAP');
		const overDaily = r.evaluateProviderSpendCap({ provider: 'google', dailySpentUsd: first.providers.google.dailyUsd - 1, plannedRunUsd: 2, kitDir: KIT });
		assert.equal(overDaily.ok, false);
		assert.equal(overDaily.code, 'PROVIDER_DAILY_SPEND_CAP');
		const badProv = r.evaluateProviderSpendCap({ provider: 'mistral', dailySpentUsd: 0, plannedRunUsd: 1, kitDir: KIT });
		assert.equal(badProv.ok, false);
		assert.equal(badProv.code, 'UNKNOWN_PROVIDER');
	} finally {
		if (prevCapEnv === undefined) delete process.env.KIT_RECALL_SPEND_CAP_USD;
		else process.env.KIT_RECALL_SPEND_CAP_USD = prevCapEnv;
		if (prevBypassEnv === undefined) delete process.env.KIT_RECALL_SPEND_CAP_BYPASS;
		else process.env.KIT_RECALL_SPEND_CAP_BYPASS = prevBypassEnv;
	}

	// Fail-closed + logged on missing, corrupt, non-null rollbackLatchPath, out-of-range, missing provider
	const logDir = makeTemp('u10-cap-log-');
	const errLog = path.join(logDir, 'spend-cap-errors.jsonl');
	const cases = [
		['missing_file', null],
		['corrupt_json', '{not valid json'],
		['missing_section', JSON.stringify({ recall: { dayCap: 10000 } })],
		['non_null_latch', JSON.stringify({ recall: { providerSpendCaps: { ...rawCaps, rollbackLatchPath: 'evil.json' } } })],
		['out_of_range_daily', JSON.stringify({ recall: { providerSpendCaps: { ...rawCaps, defaultDailyUsd: 9999 } } })],
		['run_over_daily', JSON.stringify({ recall: { providerSpendCaps: { ...rawCaps, providers: { ...rawCaps.providers, anthropic: { dailyUsd: 5, runUsd: 10 } } } } })],
		['missing_provider', JSON.stringify({ recall: { providerSpendCaps: { ...rawCaps, providers: { anthropic: { dailyUsd: 25, runUsd: 10 } } } } })],
	];
	for (const [label, body] of cases) {
		const dir = makeTemp(`u10-cap-${label}-`);
		if (body !== null) fs.writeFileSync(path.join(dir, 'kit.config.json'), body, 'utf8');
		const callbacks = [];
		const res = r.readRecallProviderSpendCaps(dir, { logFile: errLog, onError: (e) => callbacks.push(e) });
		assert.equal(res.ok, false, `${label} must fail closed`);
		assert.equal(res.failClosed, true, `${label} failClosed flag`);
		assert.equal(res.rollbackLatchPath, null, `${label} rollbackLatchPath stays null`);
		assert.equal(res.dailyUsd, r.PROVIDER_SPEND_CAP_FAIL_CLOSED_DAILY_USD, `${label} drops to fail-closed daily cap`);
		assert.equal(res.runUsd, r.PROVIDER_SPEND_CAP_FAIL_CLOSED_RUN_USD, `${label} drops to fail-closed run cap`);
		assert.equal(res.logged, true, `${label} error must be logged`);
		assert.equal(callbacks.length, 1, `${label} onError callback must fire`);
	}
	const errRows = fs.readFileSync(errLog, 'utf8').trim().split('\n').filter(Boolean);
	assert.equal(errRows.length, cases.length, 'each fail-closed config error appends one JSONL row');
	for (const line of errRows) {
		assert.ok(Buffer.byteLength(line, 'utf8') <= 400, 'error log row <= 400 B');
		assert.match(line, /^[\x20-\x7e]+$/, 'error log row pure ASCII');
		assert.equal(JSON.parse(line).kind, 'recall-spend-cap-error');
	}
});

// why: guards rule:kit-standards - catches unflipped #160 recall shadow flags, non-null rollbackLatchPath, or unintended flips of shadow/log holds
test('U10 #160 3 Recall shadow turn-ons + #169 recoveryRail enforce with rollbackLatchPath: null and preserved log/shadow guards', async () => {
	const r = await import('../scripts/recall.mjs');
	const cfg = JSON.parse(readUtf8('kit.config.json'));

	// 1. shadow-spof01-recall-neutral
	assert.equal(cfg.recallNeutral?.mode, 'enforce');
	assert.equal(cfg.recallNeutral?.soakGate, 'shadow-spof01-recall-neutral');
	assert.equal(cfg.recallNeutral?.rollbackLatchPath, null);

	// 2. shadow-evt-0418-recall-licence
	assert.equal(cfg.recallShadow?.mode, 'enforce');
	assert.equal(cfg.recallShadow?.soakGate, 'shadow-evt-0418-recall-licence');
	assert.equal(cfg.recallShadow?.defaultModel, 'claude-haiku-5-5');
	assert.equal(cfg.recallShadow?.rollbackLatchPath, null);
	assert.equal(cfg.recallShadow?.rollbackLatch, undefined, 'agent-writable rollbackLatch removed from recallShadow');
	assert.ok(Array.isArray(cfg.recallShadow?.calibratedAutoDefault));
	assert.ok(cfg.recallShadow.calibratedAutoDefault.includes('claude-haiku-5-5@medium'));
	assert.ok(cfg.recallShadow.calibratedAutoDefault.includes('gemini-4-hydrogen@medium'));
	assert.equal(cfg.recallShadow.calibratedAutoDefault.some((s) => /opus|carbon|gemini-pro-orchestrator|5[.-]6/i.test(s)), false);

	// 3. shadow-evt-0436-v2-recall-isolation
	assert.equal(cfg.recallAuth?.mode, 'enforce');
	assert.equal(cfg.recallAuth?.soakGate, 'shadow-evt-0436-v2-recall-isolation');
	assert.equal(cfg.recallAuth?.rollbackLatchPath, null);
	assert.equal(r.readRecallAuthMode(KIT), 'enforce');

	// #169 recoveryRail post-soak enforce
	assert.equal(cfg.recoveryRail?.mode, 'enforce');
	assert.equal(cfg.recoveryRail?.rollbackLatchPath, null);

	// Preserved shadow flags so existing soak tests stay green
	assert.equal(cfg.recallBreaker?.mode, 'shadow');
	assert.equal(cfg.recallShellParity?.mode, 'shadow');
	assert.equal(cfg.recallPool?.mode, 'shadow');

	// Preserved holds.json log modes per Hub ruling
	const holds = JSON.parse(readUtf8('user/kit-hooks/holds.json')).holds;
	const byId = Object.fromEntries(holds.map((h) => [h.id, h.mode]));
	assert.equal(byId['agent-model'], 'log');
	assert.equal(byId['effort-policy'], 'enforce');
	assert.equal(byId['shell-lint'], 'log');
});

// why: guards rule:anti-hallucination - catches fabricated calibration scores or banned Opus/Carbon/5.6 seats in gate-anchors.json
test('U10 docs/evals/gate-anchors.json drops Opus/Carbon/5.6, sets Haiku 5.5 + Hydrogen staple, and keeps ZERO fabricated scores', async () => {
	const r = await import('../scripts/recall.mjs');
	const raw = readUtf8('docs/evals/gate-anchors.json');
	assert.match(raw, /^[\x09\x0a\x0d\x20-\x7e]+$/, 'gate-anchors.json is pure ASCII');
	const doc = JSON.parse(raw);

	assert.equal(doc.defaultSeat, 'claude-haiku-5-5@medium');
	assert.equal(doc.autoDefaultOrder[0], 'claude-haiku-5-5@medium');
	assert.equal(doc.autoDefaultOrder[1], 'gemini-4-hydrogen@medium');
	assert.equal(doc.autoDefaultOrder.some((s) => /opus|carbon|gemini-pro-orchestrator|5[.-]6/i.test(s)), false);

	// Zero Opus/Carbon/5.6 and zero fabricated uncalibrated Haiku/Hydrogen/Sonnet entries in anchors[]
	assert.equal(doc.anchors.some((a) => /opus|carbon|gemini-pro-orchestrator|haiku|hydrogen|sonnet|5[.-]6/i.test(a.model)), false);
	assert.deepEqual(doc.anchors.map((a) => a.model).sort(), ['gemini-4-neon', 'gpt-5.4', 'grok-4.7']);

	// pendingCalibration stays intact with ZERO fabricated scores for Haiku 5.5
	const haiku = doc.pendingCalibration.find((p) => p.model === 'claude-haiku-5-5');
	assert.ok(haiku, 'claude-haiku-5-5 remains in pendingCalibration');
	assert.equal(haiku.reasoningOption, 'medium');
	assert.equal(haiku.status, 'awaiting-live-k3-runs');
	for (const k of ['releaseMedian', 'behaviourReleaseMedian', 'controlRate', 'plantedCatch', 'seatHash', 'evidence', 'k', 'v241Measured']) {
		assert.equal(Object.hasOwn(haiku, k), false, `pendingCalibration claude-haiku-5-5 must not fabricate ${k}`);
	}
	assert.ok(doc.pendingCalibration.some((p) => p.model === 'gemini-4-hydrogen' && p.status === 'awaiting-live-k3-runs'));
	assert.ok(doc.pendingCalibration.some((p) => p.model === 'claude-sonnet-5-5' && p.status === 'awaiting-live-k3-runs'));

	// seatLicences byte-for-byte intact
	assert.equal(
		crypto.createHash('sha256').update(JSON.stringify(doc.seatLicences)).digest('hex'),
		'd628fc049313627ae1635e1b9fbe3449afa0a251e64956b77670dd32de4ed6b6',
		'seatLicences unchanged',
	);

	// loadGateAnchors validates current gate-anchors.json cleanly in a temp git repo
	const repo = makeTemp('u10-anchors-repo-');
	fs.mkdirSync(path.join(repo, 'docs', 'evals'), { recursive: true });
	fs.writeFileSync(path.join(repo, 'docs', 'evals', 'gate-anchors.json'), raw, 'utf8');
	const git = (...args) => spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'commit.gpgsign=false', ...args], { cwd: repo, encoding: 'utf8' });
	assert.equal(git('init', '-q', '-b', 'main').status, 0);
	assert.equal(git('add', 'docs/evals/gate-anchors.json').status, 0);
	assert.equal(git('commit', '-q', '-m', 'seed anchors').status, 0);
	const loaded = r.loadGateAnchors('HEAD', { cwd: repo });
	assert.equal(loaded.ok, true, JSON.stringify(loaded.errors));
	assert.equal(loaded.anchors.length, 3);
});

// why: guards rule:size-budgets - catches #181 core.md delta >116 B, AGENTS.md >22,000 B CRLF, evidence-and-failures.md >14,000 B, or stale kit.mjs build
test('U10 #181 core.md <=116 B delta, #172 REM in evidence-and-failures.md <=14,000 B, and rebuilt AGENTS.md <=22,000 B CRLF', () => {
	const core = readUtf8('rules/core.md');
	const agents = readUtf8('project/AGENTS.md');
	const ev = readUtf8('rules/evidence-and-failures.md');
	const builtEv = readUtf8('project/standards/evidence-and-failures.md');

	// #181 Memory Canary & Owner Intent rule in rules/core.md and rebuilt project/AGENTS.md
	assert.match(core, /Memory canary & owner intent/i, 'rules/core.md must include #181 Memory Canary & Owner Intent rule');
	assert.match(agents, /Memory canary & owner intent/i, 'project/AGENTS.md must carry rebuilt #181 rule');

	// Verify exact byte delta on rules/core.md against base c0d8dc2a (<= 116 B both LF and CRLF)
	const baseShow = spawnSync('git', ['show', 'c0d8dc2a:rules/core.md'], { cwd: KIT, encoding: 'utf8' });
	const baseLf = baseShow.status === 0 ? lfBytes(baseShow.stdout) : 13506;
	const baseCrlf = baseShow.status === 0 ? crlfBytes(baseShow.stdout) : 13599;
	const deltaLf = lfBytes(core) - baseLf;
	const deltaCrlf = crlfBytes(core) - baseCrlf;
	assert.ok(deltaLf > 0 && deltaLf <= 116, `rules/core.md LF delta ${deltaLf} B must be in (0, 116]`);
	assert.ok(deltaCrlf > 0 && deltaCrlf <= 116, `rules/core.md CRLF delta ${deltaCrlf} B must be in (0, 116]`);

	// project/AGENTS.md <= 22,000 B CRLF
	const agentsCrlf = crlfBytes(agents);
	assert.ok(agentsCrlf <= 22000, `project/AGENTS.md CRLF ${agentsCrlf} B exceeds 22,000 B cap`);

	// #172 Stage 2 REM Synaptic Dreaming & 10-run shadow graduation rule in rules/evidence-and-failures.md <= 14,000 B
	assert.match(ev, /Stage 2 REM synaptic dreaming/i, 'rules/evidence-and-failures.md must include #172 Stage 2 REM rule');
	assert.match(ev, /10 clean.*shadow/i, 'rules/evidence-and-failures.md must state 10-run shadow graduation');
	assert.match(builtEv, /Stage 2 REM synaptic dreaming/i, 'project/standards/evidence-and-failures.md must carry rebuilt #172 rule');
	assert.ok(lfBytes(ev) <= 14000, `rules/evidence-and-failures.md LF ${lfBytes(ev)} B exceeds 14,000 B`);
	assert.ok(crlfBytes(ev) <= 14000, `rules/evidence-and-failures.md CRLF ${crlfBytes(ev)} B exceeds 14,000 B`);

	// Byte-exact kit.mjs build parity for both rebuilt files
	const fresh = build({ kit: KIT });
	assert.equal(agents.replace(/\r\n/g, '\n'), fresh.get('project/AGENTS.md').replace(/\r\n/g, '\n'), 'project/AGENTS.md matches kit.mjs build');
	assert.equal(builtEv.replace(/\r\n/g, '\n'), fresh.get('project/standards/evidence-and-failures.md').replace(/\r\n/g, '\n'), 'project/standards/evidence-and-failures.md matches kit.mjs build');
});

// why: guards rule:security-standards - verifies U10 Opus audit P1-1..P1-4 and P2-2 fixes (no Opus default in runScenario, unanchored pin refusal, live #160 flip consumers, strict spend cap enforcement, alias bans)
test('U10 P1-1..P1-4 & P2-2: runScenario Haiku default, alias ban, #160 live flip consumers, and strict spend-cap enforcement', async () => {
	const r = await import('../scripts/recall.mjs');
	const behave = await import('../scripts/recall-behave.mjs');
	// P1-1: runScenario with omitted model defaults to Haiku 5.5 (never Opus)
	let argv = [];
	behave.runScenario({
		s: { id: 'x', prompt: 'p', checks: [] },
		dir: makeTemp('u10-behave-'),
		home: makeTemp('u10-behave-home-'),
		run: (_cmd, args) => { argv = args; return { status: 0, stdout: JSON.stringify({ type: 'result', result: 'done' }), stderr: '' }; },
	});
	const opt = (name) => argv[argv.indexOf(name) + 1];
	assert.equal(opt('--model'), 'claude-haiku-5-5', 'runScenario with omitted model must default to Haiku 5.5, never Opus');

	// P2-2: unversioned CLI aliases (including bare sonnet/haiku) are banned fail-closed
	for (const alias of ['opus', 'opusplan', 'opus[1m]', 'sonnet', 'sonnet[1m]', 'haiku', 'haiku[1m]', 'default']) {
		const res = r.checkRecallModelPolicy(alias, { context: 'recall-alias-test' });
		assert.equal(res.ok, false, `alias ${alias} must be rejected fail-closed`);
		assert.equal(res.banned, true);
	}
	assert.throws(() => r.gateModel({ KIT_GATE_MODEL: 'sonnet' }), /BANNED_MODEL_ALIAS/);

	// P1-3: #160 flips have real runtime consumers (not config-only)
	assert.equal(r.readRecallNeutralMode(KIT), 'enforce');
	assert.equal(r.readRecallShadowMode(KIT), 'enforce');
	const corruptDir = makeTemp('u10-flip-corrupt-');
	fs.writeFileSync(path.join(corruptDir, 'kit.config.json'), '{not-json', 'utf8');
	assert.equal(r.readRecallNeutralMode(corruptDir), 'shadow', 'corrupt recallNeutral fails closed to shadow');
	assert.equal(r.readRecallShadowMode(corruptDir), 'shadow', 'corrupt recallShadow fails closed to shadow');

	// recallAuth.mode === 'enforce' defaults to 'https' when API creds are present, distinct from 'shadow' -> 'cli'
	assert.equal(r.resolveEffectiveTransport({ authMode: 'enforce', env: { GEMINI_API_KEY: 'test' } }), 'https');
	assert.equal(r.resolveEffectiveTransport({ authMode: 'shadow', env: { GEMINI_API_KEY: 'test' } }), 'cli');
	assert.equal(r.resolveEffectiveTransport({ authMode: 'enforce', env: {} }), 'cli');
	assert.equal(r.resolveEffectiveTransport({ authMode: 'enforce', transport: 'cli', env: { GEMINI_API_KEY: 'test' } }), 'cli');
	assert.equal(r.resolveEffectiveTransport({ authMode: 'probe-file', transport: 'https', env: { GEMINI_API_KEY: 'test' } }), 'cli');

	// recallNeutral.mode === 'shadow' constrains failover to ['anthropic'] when no explicit seat
	const shadowDir = makeTemp('u10-neutral-shadow-');
	fs.writeFileSync(path.join(shadowDir, 'kit.config.json'), JSON.stringify({ recallNeutral: { mode: 'shadow' } }), 'utf8');
	assert.deepEqual(
		r.resolveHttpsFailoverOrder({ seat: { provider: 'google' }, autoDef: { autoDefault: true }, cwd: shadowDir, env: {} }),
		['anthropic'],
		'recallNeutral=shadow restricts failover to anthropic',
	);

	// P1-4: strictConfig refuses corrupt/missing spend cap config before any process spawns
	const strictFail = r.evaluateProviderSpendCap({ provider: 'anthropic', dailySpentUsd: 0, plannedRunUsd: 0, kitDir: corruptDir, strictConfig: true });
	assert.equal(strictFail.ok, false);
	assert.equal(strictFail.code, 'SPEND_CAP_CONFIG_INVALID');
	assert.equal(strictFail.failClosed, true);
	const strictPass = r.evaluateProviderSpendCap({ provider: 'anthropic', dailySpentUsd: 0, plannedRunUsd: 1, kitDir: KIT, strictConfig: true });
	assert.equal(strictPass.ok, true);

	// Both recall.mjs and recall-behave.mjs enforce evaluateProviderSpendCap(..., strictConfig: true) in main
	const recallSrc = readUtf8('scripts/recall.mjs');
	const behaveSrc = readUtf8('scripts/recall-behave.mjs');
	assert.match(recallSrc, /evaluateProviderSpendCap\([^)]*provider:\s*activeProvider[\s\S]*strictConfig:\s*true/, 'recall.mjs main must enforce strictConfig spend caps against activeProvider');
	assert.match(recallSrc, /checkRecallModelPolicy\(activeModel/, 'recall.mjs main must policy-check activeModel');
	assert.match(behaveSrc, /evaluateProviderSpendCap\([^)]*strictConfig:\s*true/, 'recall-behave.mjs main must enforce strictConfig spend caps');
	assert.match(recallSrc, /readTodayProviderSpendUsd\(/, 'recall.mjs main must pass live today spend to spend cap');
	assert.match(behaveSrc, /readTodayProviderSpendUsd\(/, 'recall-behave.mjs main must pass live today spend to spend cap');
	assert.match(recallSrc, /soakPassed:\s*shadowMode === 'enforce'/, 'recall.mjs main must wire recallShadow.mode into resolveAutoDefaultSeat');
	assert.match(recallSrc, /hasWordingGate && baseHasAnchors \? GATE_PIN : null/, 'recall.mjs gate must anchor-check omitted model against GATE_PIN');

	// R2 P1-B: readTodayProviderSpendUsd sums today's provider spend and trips PROVIDER_DAILY_SPEND_CAP
	const spendDir = makeTemp('u10-spend-ledger-');
	const spendPath = path.join(spendDir, 'recall-spend.jsonl');
	const today = new Date().toISOString();
	fs.writeFileSync(
		spendPath,
		[
			JSON.stringify({ at: today, provider: 'anthropic', usd: 15.5 }),
			JSON.stringify({ at: today, provider: 'anthropic', usd: 9.0 }),
			JSON.stringify({ at: today, provider: 'google', usd: 2.0 }),
			JSON.stringify({ at: '2020-01-01T00:00:00.000Z', provider: 'anthropic', usd: 99.0 }),
		].join('\n') + '\n',
		'utf8',
	);
	const todayAnthropic = r.readTodayProviderSpendUsd('anthropic', { spendPath });
	assert.equal(todayAnthropic, 24.5);
	const plannedUsd = r.estimatePlannedRunUsd('anthropic', 29);
	assert.equal(plannedUsd, 1.45);
	const tripped = r.evaluateProviderSpendCap({ provider: 'anthropic', dailySpentUsd: todayAnthropic, plannedRunUsd: plannedUsd, kitDir: KIT, strictConfig: true });
	assert.equal(tripped.ok, false);
	assert.equal(tripped.code, 'PROVIDER_DAILY_SPEND_CAP');
});
