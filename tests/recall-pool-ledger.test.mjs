// U2 (Intake #150 Step 1): P0 6-arm SECOND_SWEEP_LOCK + base HEAD_BURN_CAP exemption + P2 flat M/G/C pool (C=4/8, AIMD 8->4->2->1) + overlapped blind scorers + P4 fail-side curtailment + P6 billable-only ledger.
import { test } from './harness.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import kitTemp from '../project/.claude/kit-temp.cjs';
import {
	POOL_CONCURRENCY_MAX,
	SWEEP_MIN_ARMS,
	AIMD_STEPS,
	HEAD_BURN_CAP,
	PREFLIGHT_EXIT_CODE,
	TIER0_WORDING_GATE_IDS,
	aimdStepDown,
	createPoolWorker,
	isBlockedNonAnswer,
	isAuthExpiryError,
	orderQuestionsTier0First,
	shouldCurtailWordingFailSide,
	planAutoOnlyRerun,
	quotaDecision,
	reserveQuota,
	recordSweep,
	reconcileQuotaCalls,
	classifyPreflightExit,
	holdQuotaHead,
	readQuota,
	askAll,
	askAllPool,
} from '../scripts/recall.mjs';
import { SCORER_MODEL, createBlindScorerWorker, overlapBlindScorers } from '../scripts/recall-score.mjs';

kitTemp.sessionRoot();

// why: catches P0 1-arm SECOND_SWEEP_LOCK blocking cand-2 (Run 2/5) and base arms burning candidate HEAD_BURN_CAP
test('U2 P0: SECOND_SWEEP_LOCK engages only after 6 completed arms and base arms are exempt from HEAD_BURN_CAP', () => {
	assert.equal(SWEEP_MIN_ARMS, 6);
	const commonDir = kitTemp.makeTemp('u2-p0-sweep-');
	const treeHash = 'a'.repeat(64);
	const headSha = 'b'.repeat(40);
	const now = 1797681600000;

	// Recording 1..5 arms must NOT engage SECOND_SWEEP_LOCK (fixes cand-1 blocking cand-2).
	for (let i = 1; i <= 5; i++) {
		const res = reserveQuota(commonDir, { plannedCalls: 29, headSha, gradedTreeHash: treeHash, runId: `cand-${i}`, arm: `cand-${i}`, nowMs: now, fullSweep: true, env: {} });
		assert.equal(res.ok, true, `arm cand-${i} must not be blocked: ${res.detail}`);
		recordSweep(commonDir, { gradedTreeHash: treeHash, runId: `cand-${i}`, arm: `cand-${i}`, completedArms: 1, nowMs: now });
	}
	// After 5 arms, 6th arm is still allowed.
	const sixth = reserveQuota(commonDir, { plannedCalls: 29, headSha, gradedTreeHash: treeHash, runId: 'base-1', arm: 'base', nowMs: now, fullSweep: true, env: {} });
	assert.equal(sixth.ok, true, '6th arm allowed before full 6-arm sweep completes');
	recordSweep(commonDir, { gradedTreeHash: treeHash, runId: 'base-1', arm: 'base-1', completedArms: 1, nowMs: now });

	// After 6 distinct arms complete, a 7th full sweep IS blocked by SECOND_SWEEP_LOCK.
	const seventh = reserveQuota(commonDir, { plannedCalls: 29, headSha, gradedTreeHash: treeHash, runId: 'cand-6', arm: 'cand-6', nowMs: now, fullSweep: true, isTTY: false, env: {} });
	assert.equal(seventh.ok, false);
	assert.equal(seventh.code, 'SECOND_SWEEP_LOCK');

	// Base arms are exempt from candidate HEAD_BURN_CAP (400) and never burn candidate HEAD_BURN_CAP.
	const burnLedger = {
		calls: [
			{ at: now - 1000, n: HEAD_BURN_CAP - 5, headSha, gradedTreeHash: treeHash, arm: 'cand' },
			{ at: now - 500, n: 150, headSha, gradedTreeHash: treeHash, arm: 'base' },
		],
		failedHeads: [],
	};
	const baseDecision = quotaDecision({ ledger: burnLedger, plannedCalls: 100, headSha, gradedTreeHash: treeHash, arm: 'base', nowMs: now });
	assert.equal(baseDecision.ok, true, 'base arm is exempt from candidate HEAD_BURN_CAP');
	assert.equal(baseDecision.baseArmExempt, true);
	// Candidate still fits 5 calls because the 150 base calls do not count against candidate HEAD_BURN_CAP.
	const candFits = quotaDecision({ ledger: burnLedger, plannedCalls: 5, headSha, gradedTreeHash: treeHash, arm: 'cand', nowMs: now });
	assert.equal(candFits.ok, true, 'base arm calls must not burn candidate HEAD_BURN_CAP');
	const candOver = quotaDecision({ ledger: burnLedger, plannedCalls: 6, headSha, gradedTreeHash: treeHash, arm: 'cand', nowMs: now });
	assert.equal(candOver.ok, false);
	assert.equal(candOver.code, 'HEAD_BURN_CAP');
});

// why: catches P2 POOL_CONCURRENCY_MAX < 8, broken AIMD 8->4->2->1 step-down, bare tmpdir slots missing kit-install.json, or broken model-agnostic worker
test('U2 P1/P2: flat M/G/C pool C=8, AIMD 8->4->2->1, ~/kit-probes/ cpSync slots carrying kit-install.json, and model-agnostic worker', async () => {
	assert.equal(POOL_CONCURRENCY_MAX, 8);
	assert.deepEqual([...AIMD_STEPS], [8, 4, 2, 1]);
	assert.equal(aimdStepDown(8), 4);
	assert.equal(aimdStepDown(4), 2);
	assert.equal(aimdStepDown(2), 1);
	assert.equal(aimdStepDown(1), 1);

	const root = kitTemp.makeTemp('u2-pool-slots-');
	const srcHome = path.join(root, 'source-home');
	const probesBase = path.join(root, 'kit-probes');
	fs.mkdirSync(srcHome, { recursive: true });
	fs.writeFileSync(path.join(srcHome, '.credentials.json'), JSON.stringify({ claudeAiOauth: { refreshToken: 'rt' } }));
	fs.writeFileSync(path.join(srcHome, 'kit-install.json'), JSON.stringify({ version: '2.3.4' }));

	const seenSlots = new Set();
	let allHadInstall = true;
	let billable = 0;
	const worker = createPoolWorker({
		provider: 'anthropic',
		model: 'claude-opus-5-5',
		effort: 'medium',
		execute: async (_cmd, _args, opts) => {
			const cfgDir = opts.env.CLAUDE_CONFIG_DIR;
			seenSlots.add(cfgDir);
			if (!fs.existsSync(path.join(cfgDir, 'kit-install.json'))) allHadInstall = false;
			return { status: 0, stdout: 'Clean answer', stderr: '' };
		},
	});
	const qs = Array.from({ length: 8 }, (_, i) => ({ n: i + 1, q: `Q${i + 1}`, key: `K${i + 1}` }));
	const lines = await askAllPool({
		qs,
		projectDir: root,
		worker,
		concurrency: 8,
		jitterRangeMs: [0, 0],
		sourceConfigDir: srcHome,
		probesBaseDir: probesBase,
		onBillable: () => { billable += 1; },
	});
	assert.equal(lines.length, 8 * 10);
	assert.equal(billable, 8);
	assert.equal(allHadInstall, true, 'every kit slot must carry kit-install.json via cpSync');
	assert.ok([...seenSlots].every((d) => d.startsWith(probesBase)), 'slots created under kit-probes, never bare os.tmpdir()');

	// Verify AIMD step-down callback fires 8 -> 4 on HTTP 429.
	const steps = [];
	await assert.rejects(
		() => askAllPool({
			qs: [{ n: 1, q: 'Q1', key: 'K1' }],
			projectDir: root,
			concurrency: 8,
			jitterRangeMs: [0, 0],
			onAimdStep: (lim) => steps.push(lim),
			runAsync: async () => ({ status: 1, stdout: '', stderr: 'HTTP 429 Too Many Requests' }),
		}),
		/429/,
	);
	assert.deepEqual(steps, [4]);
});

// why: catches P2 overlapped blind scorers waiting for all arms instead of streaming completed arms into 2 blind Opus K198 scorers
test('U2 P2: overlapBlindScorers streams completed arms into two blind Opus K198 scorers via model-agnostic worker', async () => {
	const order = [];
	const scorerA = createBlindScorerWorker({
		model: SCORER_MODEL,
		execute: async ({ arm, runId }) => {
			order.push(`A:${arm}:${runId}`);
			return { 1: 1 };
		},
	});
	const scorerB = createBlindScorerWorker({
		model: SCORER_MODEL,
		execute: async ({ arm, runId }) => {
			order.push(`B:${arm}:${runId}`);
			return { 1: 1 };
		},
	});
	async function* armStream() {
		yield { arm: 'cand', runId: 'cand-1', payload: 'a1' };
		await new Promise((r) => setTimeout(r, 15));
		yield { arm: 'base', runId: 'base-1', payload: 'b1' };
	}
	const res = await overlapBlindScorers({ armStream: armStream(), scorers: [scorerA, scorerB] });
	assert.equal(res.overlapped, true);
	assert.equal(res.totalArms, 2);
	assert.deepEqual(res.scored[0].models, [SCORER_MODEL, SCORER_MODEL]);
	assert.ok(order.indexOf('A:cand:cand-1') < order.indexOf('A:base:base-1'), 'first arm scored as it arrives');
});

// why: guards rule:instruments-and-evals (NG #307 P4 wording Tier-0-first scheduling, fail-side-only exact curtailment t0_fails>=3 with 0.0000% K198 div, never pass-side <5 curtail, and auto --only fluke rerun)
test('U2 P4: orderQuestionsTier0First, fail-side-only curtailment (t0_fails>=3, 0% div), and planAutoOnlyRerun', () => {
	const gateIdMap = Object.fromEntries(TIER0_WORDING_GATE_IDS.map((id, i) => [id, 20 + i]));
	const qs = Array.from({ length: 29 }, (_, i) => ({ n: i + 1, q: `Q${i + 1}`, key: `K${i + 1}` }));
	const ordered = orderQuestionsTier0First(qs, gateIdMap);
	assert.equal(ordered.length, 29);
	const firstNums = ordered.slice(0, TIER0_WORDING_GATE_IDS.length).map((x) => x.n);
	for (const id of TIER0_WORDING_GATE_IDS) {
		assert.ok(firstNums.includes(gateIdMap[id]), `Tier-0 question ${id} (#${gateIdMap[id]}) scheduled first`);
	}

	// Fail-side-only curtailment: < 3 does NOT curtail; >= 3 curtails with 0% K198 divergence and passSideAllowed=false.
	assert.equal(shouldCurtailWordingFailSide({ tier0FailCount: 0 }).curtail, false);
	assert.equal(shouldCurtailWordingFailSide({ tier0FailCount: 2 }).curtail, false);
	const cut = shouldCurtailWordingFailSide({ tier0FailCount: 3 });
	assert.deepEqual(cut, { curtail: true, reason: 't0_fails=3 >= 3', passSideAllowed: false, k198Divergence: 0 });

	// Auto --only fluke rerun.
	const rerun = planAutoOnlyRerun({ lower: [4, 17], tier0Failed: false, candMedian: 28, floor: 28 });
	assert.deepEqual(rerun, { needed: true, only: [4, 17], flag: '--only 4,17' });
	assert.equal(planAutoOnlyRerun({ lower: [4], tier0Failed: true, candMedian: 28, floor: 28 }).needed, false);
	assert.equal(planAutoOnlyRerun({ lower: [4], tier0Failed: false, candMedian: 27, floor: 28 }).needed, false);
});

// why: guards rule:instruments-and-evals (NG #308 P6 rejects Full stop:/Blocked: as non-answers exit 4 with 0 booking, billable-only reconcile, and 0 strikes on 0-spawn/auth expiry)
test('U2 P6: rejects Full stop:/Blocked: non-answers exit 4, billable-only reconcile, and 0 strikes on 0-spawn/auth expiry', async () => {
	assert.equal(typeof isBlockedNonAnswer, 'function', 'recall.mjs must export isBlockedNonAnswer');
	assert.equal(typeof isAuthExpiryError, 'function', 'recall.mjs must export isAuthExpiryError');
	assert.equal(isBlockedNonAnswer('Full stop: kit-install.json missing'), true);
	assert.equal(isBlockedNonAnswer('Blocked: hook refused prompt'), true);
	assert.equal(isBlockedNonAnswer('Normal answer about Full stop: inside text'), false);
	assert.equal(isAuthExpiryError({ stderr: 'invalid_grant: token expired' }), true);

	// askAll rejects "Full stop:" and "Blocked:" with PREFLIGHT_LOCAL exit 4 and 0 billable calls.
	const dir = kitTemp.makeTemp('u2-p6-nonans-');
	let billable = 0;
	assert.throws(
		() => askAll({
			qs: [{ n: 1, q: 'Q1', key: 'K1' }],
			projectDir: dir,
			onBillable: () => { billable += 1; },
			run: () => ({ status: 0, stdout: 'Full stop: local hook blocked prompt', stderr: '' }),
		}),
		(err) => err.exitCode === PREFLIGHT_EXIT_CODE && err.blockedPrompt === true && err.billable === false,
	);
	assert.equal(billable, 0, 'blocked non-answer must book 0 billable calls');

	// askAllPool rejects "Blocked:" with PREFLIGHT_LOCAL exit 4 and 0 billable calls.
	await assert.rejects(
		() => askAllPool({
			qs: [{ n: 1, q: 'Q1', key: 'K1' }],
			projectDir: dir,
			concurrency: 2,
			jitterRangeMs: [0, 0],
			onBillable: () => { billable += 1; },
			runAsync: async () => ({ status: 0, stdout: 'Blocked: UserPromptSubmit denied', stderr: '' }),
		}),
		(err) => err.exitCode === PREFLIGHT_EXIT_CODE && err.blockedPrompt === true && err.billable === false,
	);
	assert.equal(billable, 0);

	// Billable-only reconcileQuotaCalls never books 0-Opus phantom calls.
	const common = kitTemp.makeTemp('u2-p6-ledger-');
	const now = 1797681600000;
	const head = 'd'.repeat(40);
	reserveQuota(common, { plannedCalls: 29, headSha: head, runId: 'phantom-1', nowMs: now });
	reconcileQuotaCalls(common, { runId: 'phantom-1', actualBillableCalls: 0, actualSpawnedCalls: 5, nowMs: now + 100 });
	const rec = readQuota(common).ledger.calls.find((c) => c.runId === 'phantom-1');
	assert.equal(rec?.n, 0, 'reconcileQuotaCalls uses actualBillableCalls (0 phantom booking)');

	// NG #308: 0-spawn and auth-expiry NEVER strike holdQuotaHead.
	const zeroSpawnCls = classifyPreflightExit({ booked: true, spawnedCalls: 0, error: new Error('local fail') });
	assert.deepEqual([zeroSpawnCls.exitCode, zeroSpawnCls.tripBreaker], [4, false]);
	const authCls = classifyPreflightExit({ booked: true, spawnedCalls: 2, error: new Error('Not logged in / invalid_grant') });
	assert.deepEqual([authCls.exitCode, authCls.tripBreaker], [4, false]);
	const hZero = holdQuotaHead(common, head, { runnerHash: '1'.repeat(64), spawnedCalls: 0, stderr: 'local error', nowMs: now });
	assert.equal(hZero.tripped, false);
	const hAuth = holdQuotaHead(common, head, { runnerHash: '1'.repeat(64), spawnedCalls: 3, authExpired: true, stderr: 'token expired', nowMs: now });
	assert.equal(hAuth.tripped, false);
	assert.equal(readQuota(common).ledger.failedHeads.includes(head), false);
});
