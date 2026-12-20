// U3 (Intake #150 Step 1): P5 3x Golden Workspace Snapshots + wired runScenariosPool (C=4/8, AIMD 8->4->2->1) + P4 behave fail-side curtailment & auto --just + P6 behave billable-only ledger.
import { test } from './harness.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import kitTemp from '../project/.claude/kit-temp.cjs';
import {
	GOLDEN_SNAPSHOT_ARMS,
	BEHAVE_POOL_CONCURRENCY,
	BEHAVE_POOL_CONCURRENCY_MAX,
	createGoldenWorkspaceSnapshot,
	cloneGoldenSnapshot,
	createGoldenSnapshotSet,
	runScenariosPool,
	orderScenariosTier0First,
	shouldCurtailBehaveFailSide,
	planAutoJustRerun,
	runScenario,
	runScenarioAsync,
} from '../scripts/recall-behave.mjs';
import { TIER0_BEHAVE_IDS, PREFLIGHT_EXIT_CODE, createPoolWorker } from '../scripts/recall.mjs';

kitTemp.sessionRoot();

// why: catches P5 3x Golden Workspace Snapshot cloning bleeding state across scenarios or skipping cleanup
test('U3 P5: 3x Golden Workspace Snapshots (cand/base/control) clone cleanly via cpSync with zero cross-scenario bleed and cleanup', () => {
	assert.deepEqual([...GOLDEN_SNAPSHOT_ARMS], ['cand', 'base', 'control']);
	const root = kitTemp.makeTemp('u3-golden-');
	const probesBase = path.join(root, 'kit-probes');
	const setupCalls = [];
	const set = createGoldenSnapshotSet({
		baseRoot: probesBase,
		setupFn: ({ dir, arm }) => {
			setupCalls.push(arm);
			fs.writeFileSync(path.join(dir, 'arm.txt'), arm);
			fs.writeFileSync(path.join(dir, 'kit-install.json'), JSON.stringify({ arm }));
		},
	});
	assert.deepEqual(setupCalls, ['cand', 'base', 'control'], 'exactly 3 golden snapshots built (187 -> 3)');

	const s1Dir = path.join(probesBase, 'sc-1');
	const s2Dir = path.join(probesBase, 'sc-2');
	cloneGoldenSnapshot({ snapshotDir: set.snapshots.cand.snapshotDir, destDir: s1Dir });
	cloneGoldenSnapshot({ snapshotDir: set.snapshots.cand.snapshotDir, destDir: s2Dir });
	assert.equal(fs.readFileSync(path.join(s1Dir, 'arm.txt'), 'utf8'), 'cand');
	// Mutating scenario 1 clone must never bleed into golden snapshot or scenario 2 clone.
	fs.writeFileSync(path.join(s1Dir, 'bleed.txt'), 'dirty');
	assert.equal(fs.existsSync(path.join(set.snapshots.cand.snapshotDir, 'bleed.txt')), false);
	assert.equal(fs.existsSync(path.join(s2Dir, 'bleed.txt')), false);

	set.cleanupAll();
	for (const arm of GOLDEN_SNAPSHOT_ARMS) {
		assert.equal(fs.existsSync(set.snapshots[arm].snapshotDir), false, `${arm} golden snapshot cleaned up`);
	}
	assert.throws(() => createGoldenWorkspaceSnapshot({ arm: 'invalid', baseRoot: probesBase }), /arm must be/);
});

// why: catches P2 runScenariosPool failing to support C=8 post-soak, AIMD 8->4->2->1 step-down, model-agnostic worker, or mandatory removeProbeFn
test('U3 P2: runScenariosPool supports C=8 post-soak, AIMD 8->4->2->1 on 429, model-agnostic worker, and mandatory removeProbeFn', async () => {
	assert.equal(BEHAVE_POOL_CONCURRENCY, 4);
	assert.equal(BEHAVE_POOL_CONCURRENCY_MAX, 8);
	const cleaned = [];
	const aimdSteps = [];
	let maxInFlight = 0;
	let inFlight = 0;
	const worker = createPoolWorker({
		provider: 'anthropic',
		model: 'claude-opus-5-5',
		effort: 'medium',
		execute: async (s) => {
			inFlight += 1;
			maxInFlight = Math.max(maxInFlight, inFlight);
			await new Promise((r) => setTimeout(r, 10));
			inFlight -= 1;
			if (s.id === 'hit-429') {
				throw Object.assign(new Error('HTTP 429'), { stderr: '429 Too Many Requests', rateLimited: true });
			}
			return { id: s.id, ok: true };
		},
	});
	const scenarios = [
		{ id: 's-1' }, { id: 's-2' }, { id: 'hit-429' }, { id: 's-4' },
		{ id: 's-5' }, { id: 's-6' }, { id: 's-7' }, { id: 's-8' },
	];
	const res = await runScenariosPool({
		scenarios,
		concurrency: 8,
		maxConcurrency: 8,
		worker,
		onAimdStep: (lim) => aimdSteps.push(lim),
		removeProbeFn: async (s) => { cleaned.push(s.id); },
	});
	assert.equal(res.length, 8);
	assert.equal(cleaned.length, 8, 'mandatory removeProbeFn called for every scenario including 429');
	assert.ok(maxInFlight >= 2 && maxInFlight <= 8);
	assert.deepEqual(aimdSteps, [4], 'AIMD steps down 8 -> 4 on 429');
});

// why: guards rule:instruments-and-evals (NG #307 P4 behave Tier-0-first scheduling, fail-side-only exact curtailment 3<16 or t0_fails>=3 with 0% div, and auto --just fluke rerun)
test('U3 P4: orderScenariosTier0First, fail-side-only curtailment (3<16 or t0_fails>=3), and planAutoJustRerun', () => {
	const scenarios = [
		{ id: '1-one-issue' },
		{ id: '3-other' },
		...TIER0_BEHAVE_IDS.map((id) => ({ id })),
		{ id: '99-tail' },
	];
	const ordered = orderScenariosTier0First(scenarios);
	assert.deepEqual(ordered.slice(0, TIER0_BEHAVE_IDS.length).map((s) => s.id), [...TIER0_BEHAVE_IDS]);

	// Fail-side-only exact curtailment: < 3 does not curtail; >= 3 curtails with 0% K198 div and passSideAllowed=false.
	assert.equal(shouldCurtailBehaveFailSide({ runsUnderFloor: 2, tier0FailCount: 2 }).curtail, false);
	const cutFloor = shouldCurtailBehaveFailSide({ runsUnderFloor: 3, tier0FailCount: 0 });
	assert.equal(cutFloor.curtail, true);
	assert.equal(cutFloor.passSideAllowed, false);
	assert.equal(cutFloor.k198Divergence, 0);
	const cutT0 = shouldCurtailBehaveFailSide({ runsUnderFloor: 0, tier0FailCount: 3 });
	assert.equal(cutT0.curtail, true);
	assert.equal(cutT0.passSideAllowed, false);
	assert.equal(cutT0.k198Divergence, 0);

	// Auto --just fluke rerun.
	const rerun = planAutoJustRerun({ lower: ['1-one-issue', '8-docs'], tier0Failed: false, candMedian: 16, floor: 16 });
	assert.deepEqual(rerun, { needed: true, just: ['1-one-issue', '8-docs'], flag: '--just 1-one-issue,8-docs' });
	assert.equal(planAutoJustRerun({ lower: ['1-one-issue'], tier0Failed: true, candMedian: 16, floor: 16 }).needed, false);
	assert.equal(planAutoJustRerun({ lower: ['1-one-issue'], tier0Failed: false, candMedian: 15, floor: 16 }).needed, false);
});

// why: guards rule:instruments-and-evals (NG #308 P6 runScenario rejects Full stop:/Blocked: non-answers exit 4 with 0 booking and tags Not logged in as authExpired)
test('U3 P6: runScenario rejects Full stop:/Blocked: non-answers with PREFLIGHT_LOCAL exit 4 and marks auth expiry', () => {
	const dir = kitTemp.makeTemp('u3-p6-dir-');
	const home = kitTemp.makeTemp('u3-p6-home-');
	fs.writeFileSync(path.join(dir, 'a.txt'), 'hello');
	const scenario = { id: '1-one-issue', prompt: 'Do task', checks: [] };

	assert.throws(
		() => runScenario({
			s: scenario,
			dir,
			home,
			run: () => ({ status: 0, stdout: 'Full stop: local hook blocked', stderr: '' }),
		}),
		(err) => err.exitCode === PREFLIGHT_EXIT_CODE && err.blockedPrompt === true && err.billable === false,
	);
	assert.throws(
		() => runScenario({
			s: scenario,
			dir,
			home,
			run: () => ({ status: 0, stdout: JSON.stringify({ type: 'result', result: 'Blocked: prompt refused' }), stderr: '' }),
		}),
		(err) => err.exitCode === PREFLIGHT_EXIT_CODE && err.blockedPrompt === true && err.billable === false,
	);
	assert.throws(
		() => runScenario({
			s: scenario,
			dir,
			home,
			run: () => ({ status: 1, stdout: 'Not logged in', stderr: '' }),
		}),
		(err) => err.exitCode === PREFLIGHT_EXIT_CODE && err.authExpired === true,
	);
});

// why: catches R1 P0 regressions (cloneGoldenSnapshot dropping kit-guard record, snapshot cleanup skipping forget, runScenariosPool continuing after hookFault, or sync-blocking runScenarioAsync)
test('U3 R1 P0: cloneGoldenSnapshot copies guardDir, cleanup forgets snapshot, pool aborts on hookFault, and runScenarioAsync runs concurrently', async () => {
	assert.equal(typeof createGoldenWorkspaceSnapshot, 'function', 'recall-behave.mjs must export createGoldenWorkspaceSnapshot');
	assert.equal(typeof cloneGoldenSnapshot, 'function', 'recall-behave.mjs must export cloneGoldenSnapshot');
	assert.equal(typeof runScenarioAsync, 'function', 'recall-behave.mjs must export runScenarioAsync');
	const root = kitTemp.makeTemp('u3-r1-p0-');
	const home = path.join(root, 'home');
	const probesBase = path.join(root, 'kit-probes');
	fs.mkdirSync(home, { recursive: true });
	const guardDir = (h, d) => path.join(h, 'kit-guard', path.basename(d));
	let forgot = 0;
	let forgotAfterDelete = false;
	const kitTools = {
		guardDir,
		projectSlug: (d) => path.basename(d),
		forget: ({ dir: forgottenDir }) => {
			forgot += 1;
			forgotAfterDelete = !fs.existsSync(forgottenDir);
		},
	};
	const snap = createGoldenWorkspaceSnapshot({
		arm: 'cand',
		home,
		baseRoot: probesBase,
		kitTools,
		setupFn: ({ dir }) => {
			fs.writeFileSync(path.join(dir, 'file.txt'), 'ok');
			const g = guardDir(home, dir);
			fs.mkdirSync(g, { recursive: true });
			fs.writeFileSync(path.join(g, 'guard-record.json'), JSON.stringify({ armed: true }));
		},
	});
	const cloneDir = path.join(probesBase, 'clone-1');
	cloneGoldenSnapshot({ snapshotDir: snap.snapshotDir, destDir: cloneDir, home, kitTools });
	assert.equal(fs.existsSync(path.join(guardDir(home, cloneDir), 'guard-record.json')), true, 'clone carries kit-guard record');
	snap.cleanup();
	assert.equal(forgot, 1, 'snapshot cleanup calls forget to avoid orphan guard record');
	assert.equal(forgotAfterDelete, true, 'snapshotDir must be deleted BEFORE kitTools.forget is called');

	// runScenariosPool immediately aborts remaining scenarios on hookFault.
	let ran = 0;
	await runScenariosPool({
		scenarios: Array.from({ length: 10 }, (_, i) => ({ id: `s-${i}` })),
		concurrency: 1,
		maxConcurrency: 1,
		runOne: async (s) => {
			ran += 1;
			if (s.id === 's-0') throw Object.assign(new Error('RB6 probe write'), { hookFault: true, exitCode: 2 });
			return { id: s.id, ok: true };
		},
	});
	assert.equal(ran, 1, 'hookFault aborts pool immediately without spawning remaining scenarios');

	// runScenarioAsync executes non-blocking async spawn and tracks billable calls.
	const asyncDir = kitTemp.makeTemp('u3-async-dir-');
	fs.writeFileSync(path.join(asyncDir, 'a.txt'), 'hello');
	let billable = 0;
	const asyncRes = await runScenarioAsync({
		s: { id: '1-one-issue', prompt: 'Do task', checks: [] },
		dir: asyncDir,
		home,
		onBillable: () => { billable += 1; },
		runAsync: async () => {
			await new Promise((r) => setTimeout(r, 10));
			return { status: 0, stdout: JSON.stringify({ type: 'result', result: 'Done', total_cost_usd: 0.01, num_turns: 1 }), stderr: '' };
		},
	});
	assert.equal(billable, 1);
	assert.equal(asyncRes.ev.final, 'Done');
});
