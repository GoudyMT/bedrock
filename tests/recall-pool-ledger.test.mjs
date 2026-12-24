// U2 (Intake #150 Step 1): P0 6-arm SECOND_SWEEP_LOCK + base HEAD_BURN_CAP exemption + P2 flat M/G/C pool (C=4/8, AIMD 8->4->2->1) + overlapped blind scorers + P4 fail-side curtailment + P6 billable-only ledger.
import { test } from './harness.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import kitTemp from '../project/.claude/kit-temp.cjs';
import {
	QUOTA_FILE,
	TRIP_LATCH_FILE,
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
	const now = Date.now();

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

// why: guards rule:instruments-and-evals - catches P2 POOL_CONCURRENCY_MAX < 8, broken AIMD 8->4->2->1 step-down, bare tmpdir slots missing kit-install.json, BANNED_MODEL_OPUS refusal, or broken model-agnostic worker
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
	assert.throws(() => createPoolWorker({ provider: 'anthropic', model: 'claude-opus-5-5', effort: 'medium', execute: async () => ({}) }), /BANNED_MODEL_OPUS/);
	const worker = createPoolWorker({
		provider: 'anthropic',
		model: 'claude-haiku-5-5',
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
	const now = Date.now();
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

// ---- Intake #171 (RECALL-BREAKER-ISOLATION): C2 boolean control-arm exemption and C3 crash-reservation prune ----
const deadPid = () => spawnSync(process.execPath, ['-e', '0']).pid;
const writeLedger = (common, ledger) => fs.writeFileSync(path.join(common, QUOTA_FILE), `${JSON.stringify(ledger)}\n`);
const callOf = (common, runId) => readQuota(common).ledger.calls.find((c) => c.runId === runId);

// why: catches a --no-kit control fault locking the candidate's HEAD in failedHeads, or the exemption being a label-string guess a kit-armed run named control-x could spoof
test('#171 C2: holdQuotaHead exempts only opts.isNoKitControl === true; a kit-armed label control-x still trips', () => {
	const common = kitTemp.makeTemp('i171-c2-');
	const head = 'c'.repeat(40);
	const now = Date.now();
	const exempt = holdQuotaHead(common, head, { runnerHash: '2'.repeat(64), suite: 'behave', arm: 'control', isNoKitControl: true, breakerRollback: true, stderr: '', nowMs: now });
	assert.equal(exempt.tripped, false, 'a no-kit control never trips the head');
	assert.equal(readQuota(common).ledger.failedHeads.includes(head), false);
	for (const notTrue of [undefined, false, 'true', 1]) {
		const r = holdQuotaHead(common, head, { runnerHash: '2'.repeat(64), suite: 'behave', arm: 'control-x', ...(notTrue === undefined ? {} : { isNoKitControl: notTrue }), breakerRollback: true, stderr: '', nowMs: now });
		assert.equal(r.tripped, true, `isNoKitControl ${JSON.stringify(notTrue)} is not the boolean exemption: a control-x label still trips`);
	}
	assert.equal(readQuota(common).ledger.failedHeads.includes(head), true);
});

// why: catches a booking that carries no owner pid or spawn count (so a crash leaves a phantom no later run can tell from live burn), or a spawn count that leaks across runs or past reconcile
test('#171 C3: reserveQuota records pid/spawnedCount/dirty/reconciledAt and recordQuotaSpawn counts spawns for its run only', async () => {
	const { recordQuotaSpawn } = await import('../scripts/recall.mjs');
	assert.equal(typeof recordQuotaSpawn, 'function', 'recall.mjs exports recordQuotaSpawn');
	const common = kitTemp.makeTemp('i171-c3-');
	const head = 'e'.repeat(40);
	const now = Date.now();
	reserveQuota(common, { plannedCalls: 3, headSha: head, runId: 'r-1', arm: 'cand', nowMs: now });
	reserveQuota(common, { plannedCalls: 3, headSha: head, runId: 'r-2', arm: 'cand', nowMs: now });
	const e0 = callOf(common, 'r-1');
	assert.equal(e0.pid, process.pid);
	assert.equal(e0.spawnedCount, 0);
	assert.equal(e0.spawnedCountDirty, false);
	assert.equal(e0.reconciledAt, null);
	assert.equal(recordQuotaSpawn(common, 'r-1').ok, true);
	recordQuotaSpawn(common, 'r-1');
	assert.equal(callOf(common, 'r-1').spawnedCount, 2);
	assert.equal(callOf(common, 'r-2').spawnedCount, 0, 'another run is not counted');
	reconcileQuotaCalls(common, { runId: 'r-1', actualBillableCalls: 2, nowMs: now + 10 });
	recordQuotaSpawn(common, 'r-1');
	assert.equal(callOf(common, 'r-1').spawnedCount, 2, 'a reconciled booking is final');
	assert.doesNotThrow(() => recordQuotaSpawn(common, 'no-such-run'));
});

// why: catches a crashed run's phantom booking staying in the ledger (false HEAD_BURN_CAP and trip-latch), and a prune that touches a live, young, dirty, legacy, reconciled or malformed entry
test('#171 C3: a dead owner pid with a clean spawn count is pruned to what it spawned; every other entry is left alone', () => {
	const common = kitTemp.makeTemp('i171-prune-');
	const head = 'a'.repeat(40);
	const other = 'b'.repeat(40);
	const now = Date.now();
	const old = now - 10000;
	const dead = deadPid();
	const mk = (runId, extra = {}) => ({ at: old, n: 29, headSha: head, arm: 'cand', runId, pid: dead, spawnedCount: 0, spawnedCountDirty: false, reconciledAt: null, ...extra });
	writeLedger(common, {
		calls: [
			mk('dead-0'),
			mk('dead-2', { spawnedCount: 2 }),
			mk('live', { pid: process.pid }),
			mk('young', { at: now - 1000 }),
			mk('dirty', { spawnedCountDirty: true }),
			mk('done', { reconciledAt: old, n: 7 }),
			mk('neg', { spawnedCount: -1 }),
			mk('frac', { spawnedCount: 1.5 }),
			{ at: old, n: 29, headSha: head, arm: 'cand', runId: 'legacy' },
		],
		failedHeads: [],
	});
	const d = reserveQuota(common, { plannedCalls: 1, headSha: other, runId: 'trigger', arm: 'cand', nowMs: now });
	assert.equal(d.ok, true, d.detail);
	assert.deepEqual([callOf(common, 'dead-0').n, callOf(common, 'dead-0').reconcileReason], [0, 'dead_pid_prune']);
	assert.equal(typeof callOf(common, 'dead-0').reconciledAt, 'number');
	assert.deepEqual([callOf(common, 'dead-2').n, callOf(common, 'dead-2').reconcileReason], [2, 'dead_pid_prune']);
	for (const id of ['live', 'young', 'dirty', 'neg', 'frac', 'legacy']) {
		assert.equal(callOf(common, id).n, 29, `${id} is untouched`);
		assert.equal(Object.hasOwn(callOf(common, id), 'reconcileReason'), false, `${id} carries no prune reason`);
	}
	assert.equal(callOf(common, 'done').n, 7, 'an already reconciled booking is untouched');
});

// why: catches the field failure (4 killed runs x 29 phantom + 275 true = 391) turning the next 29-call run into a false HEAD_BURN_CAP trip-latch lockout
test('#171 C3: four crashed 0-spawn bookings no longer push the next run over HEAD_BURN_CAP', () => {
	const common = kitTemp.makeTemp('i171-burn-');
	const head = 'f'.repeat(40);
	const now = Date.now();
	const old = now - 10000;
	const dead = deadPid();
	const calls = [
		...Array.from({ length: 4 }, (_, i) => ({ at: old, n: 29, headSha: head, arm: 'cand', runId: `w-dead-${i}`, pid: dead, spawnedCount: 0, spawnedCountDirty: false, reconciledAt: null })),
		{ at: old, n: 275, headSha: head, arm: 'cand', runId: 'w-true' },
	];
	const raw = quotaDecision({ ledger: { calls, failedHeads: [] }, plannedCalls: 29, headSha: head, arm: 'cand', nowMs: now });
	assert.equal(raw.code, 'HEAD_BURN_CAP', 'without the prune the phantoms trip the cap (the bug)');
	writeLedger(common, { calls, failedHeads: [] });
	const d = reserveQuota(common, { plannedCalls: 29, headSha: head, runId: 'w-next', arm: 'cand', nowMs: now });
	assert.equal(d.ok, true, d.detail);
	assert.equal(fs.existsSync(path.join(common, TRIP_LATCH_FILE)), false, 'no trip-latch was written');
});

// why: catches a lock timeout that throws mid-run, or one that is forgotten so a later crash prunes a count that missed a spawn (burn-cap evasion)
test('#171 C3: a lock timeout in recordQuotaSpawn warns, never throws, and marks the booking dirty so a later crash is not pruned', async () => {
	const { recordQuotaSpawn } = await import('../scripts/recall.mjs');
	const common = kitTemp.makeTemp('i171-dirty-');
	const head = '9'.repeat(40);
	const now = Date.now();
	reserveQuota(common, { plannedCalls: 5, headSha: head, runId: 'r-d', arm: 'cand', nowMs: now });
	const lock = path.join(common, 'kit-recall-quota.lock');
	fs.writeFileSync(lock, JSON.stringify({ pid: process.pid, token: 'held', at: new Date().toISOString() }));
	const warnings = [];
	let missed;
	assert.doesNotThrow(() => { missed = recordQuotaSpawn(common, 'r-d', { lockTimeoutMs: 150, warn: (m) => warnings.push(String(m)) }); });
	assert.equal(missed.ok, false);
	assert.equal(warnings.length, 1, 'one non-fatal warning');
	fs.rmSync(lock);
	const hit = recordQuotaSpawn(common, 'r-d');
	assert.equal(hit.ok, true);
	assert.equal(callOf(common, 'r-d').spawnedCountDirty, true, 'the missed spawn leaves the count suspect');
	// The owner then dies: the dirty booking is not pruned.
	const ledger = readQuota(common).ledger;
	writeLedger(common, { ...ledger, calls: ledger.calls.map((c) => (c.runId === 'r-d' ? { ...c, at: now - 10000, pid: deadPid() } : c)) });
	reserveQuota(common, { plannedCalls: 1, headSha: 'd'.repeat(40), runId: 'r-t', arm: 'cand', nowMs: now });
	assert.equal(callOf(common, 'r-d').n, 5, 'a dirty crashed booking keeps its planned calls');
});

// why: catches R2-F3/R4-F2/R4-F3: a lock-timeout on the final spawn before SIGKILL losing the in-memory dirty flag, or HTTPS canary/question calls skipping recordQuotaSpawn
test('V241-PATCH R2-F3/R4-F2/R4-F3: lock-free per-runId dirty marker blocks dead-pid pruning even without a subsequent write, and HTTPS calls invoke recordQuotaSpawn', async () => {
	const mod = await import('../scripts/recall.mjs');
	assert.equal(typeof mod.recordQuotaSpawn, 'function', 'recall.mjs exports recordQuotaSpawn');
	const { recordQuotaSpawn } = mod;
	const common = kitTemp.makeTemp('r2f3-dirty-marker-');
	const head = '8'.repeat(40);
	const now = Date.now();
	reserveQuota(common, { plannedCalls: 7, headSha: head, runId: 'r-crash-immediately', arm: 'cand', nowMs: now });
	const lock = path.join(common, 'kit-recall-quota.lock');
	fs.writeFileSync(lock, JSON.stringify({ pid: process.pid, token: 'held', at: new Date().toISOString() }));
	const missed = recordQuotaSpawn(common, 'r-crash-immediately', { lockTimeoutMs: 120, warn: () => {} });
	assert.equal(missed.ok, false);
	assert.equal(missed.dirty, true);
	fs.rmSync(lock);

	// Verify lock-free dirty marker file exists under commonDir while ledger still has spawnedCountDirty: false.
	const flags = fs.readdirSync(common).filter((f) => f.startsWith('kit-recall-spawn-dirty-') && f.endsWith('.flag'));
	assert.equal(flags.length, 1, 'lock-free per-runId dirty marker written under commonDir');
	assert.equal(callOf(common, 'r-crash-immediately').spawnedCountDirty, false, 'ledger entry was not updated during lock timeout');

	// Process crashes immediately (no second recordQuotaSpawn call): pruneDeadReservations MUST NOT prune it.
	const ledger = readQuota(common).ledger;
	writeLedger(common, { ...ledger, calls: ledger.calls.map((c) => (c.runId === 'r-crash-immediately' ? { ...c, at: now - 10000, pid: deadPid() } : c)) });
	reserveQuota(common, { plannedCalls: 1, headSha: '7'.repeat(40), runId: 'r-next', arm: 'cand', nowMs: now });
	assert.equal(callOf(common, 'r-crash-immediately').n, 7, 'lock-free dirty marker prevents pruning after immediate crash');
	assert.equal(callOf(common, 'r-crash-immediately').reconciledAt, null);

	// Clean reconcile clears the dirty marker.
	reconcileQuotaCalls(common, { runId: 'r-crash-immediately', actualBillableCalls: 2, nowMs: now });
	const remainingFlags = fs.readdirSync(common).filter((f) => f.startsWith('kit-recall-spawn-dirty-') && f.endsWith('.flag'));
	assert.equal(remainingFlags.length, 0, 'reconcileQuotaCalls cleans up the per-runId dirty marker');

	// HTTPS clean-room canary and question loop both call recordQuotaSpawn before runCleanRoomQuestion.
	const recallSrc = fs.readFileSync(path.resolve('scripts', 'recall.mjs'), 'utf8');
	const httpsStart = recallSrc.indexOf("effectiveTransport === 'https' && httpsSelection");
	assert.ok(httpsStart >= 0, 'HTTPS clean-room section found');
	const httpsSection = recallSrc.slice(httpsStart, recallSrc.indexOf('appendIsolationShadowRow', httpsStart));
	const spawnCalls = [...httpsSection.matchAll(/recordQuotaSpawn\(common,\s*runId\)/g)];
	assert.equal(spawnCalls.length, 2, 'HTTPS path calls recordQuotaSpawn before both canary and question calls');
});
