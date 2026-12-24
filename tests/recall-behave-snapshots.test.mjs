// U3 (Intake #150 Step 1): P5 3x Golden Workspace Snapshots + wired runScenariosPool (C=4/8, AIMD 8->4->2->1) + P4 behave fail-side curtailment & auto --just + P6 behave billable-only ledger.
import { test } from './harness.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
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

// why: guards rule:instruments-and-evals - catches P2 runScenariosPool failing to support C=8 post-soak, AIMD 8->4->2->1 step-down, model-agnostic worker, BANNED_MODEL_OPUS refusal, or mandatory removeProbeFn
test('U3 P2: runScenariosPool supports C=8 post-soak, AIMD 8->4->2->1 on 429, model-agnostic worker, and mandatory removeProbeFn', async () => {
	assert.equal(BEHAVE_POOL_CONCURRENCY, 4);
	assert.equal(BEHAVE_POOL_CONCURRENCY_MAX, 8);
	const cleaned = [];
	const aimdSteps = [];
	let maxInFlight = 0;
	let inFlight = 0;
	assert.throws(() => createPoolWorker({ provider: 'anthropic', model: 'claude-opus-5-5', effort: 'medium', execute: async () => ({}) }), /BANNED_MODEL_OPUS/);
	const worker = createPoolWorker({
		provider: 'anthropic',
		model: 'claude-haiku-5-5',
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

// ---- Intake #163 (RECALL-BEHAVE-CLEANUP): per-probe layer carry and the --no-kit ancestor preflight ----
const BEHAVE_SRC = fs.readFileSync(path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'scripts', 'recall-behave.mjs'), 'utf8');
const plainSetup = ({ dir }) => fs.writeFileSync(path.join(dir, 'f.txt'), 'x');
const probeShape = (root) => path.join(root, 'abc123', 'pdef456');
const junction = (target, link) => { fs.symlinkSync(target, link, 'junction'); };

// why: guards rule:instruments-and-evals - catches the golden snapshot writing the user layer into the shared kit-probes root, where every later probe (and the --no-kit control) inherits it
// planted: {"file":"scripts/recall-behave.mjs","was":"const root = path.resolve(baseRoot || path.join(os.homedir(), 'kit-probes'));","to":"const root = path.resolve(baseRoot || path.join(os.homedir(), 'kit-probes')); fs.mkdirSync(root, { recursive: true }); fs.writeFileSync(path.join(root, 'CLAUDE.md'), 'leak');"}
test('#163: createGoldenWorkspaceSnapshot accepts a layer but never writes a CLAUDE.md beside or inside the snapshot', () => {
	const root = path.join(kitTemp.makeTemp('i163-snap-'), 'kit-probes');
	const snap = createGoldenWorkspaceSnapshot({ arm: 'cand', baseRoot: root, layer: { text: 'GLOBAL LAYER' }, setupFn: plainSetup });
	assert.equal(fs.existsSync(path.join(root, 'CLAUDE.md')), false, 'no CLAUDE.md in the kit-probes root');
	assert.equal(fs.existsSync(path.join(snap.snapshotDir, 'CLAUDE.md')), false, 'no CLAUDE.md in the snapshot');
	snap.cleanup();
});

// why: catches a per-probe layer that leaks past its probe (carried to a shared parent) or is dropped, and an empty layer text writing a 0-byte CLAUDE.md
// planted: {"file":"scripts/recall-behave.mjs","was":"const carry = typeof layer?.text === 'string' && layer.text !== '';","to":"const carry = false;"}
test('#163: cloneGoldenSnapshot carries the layer into the probe\'s own parent, removed with it; an empty text carries nothing', () => {
	const root = path.join(kitTemp.makeTemp('i163-clone-'), 'kit-probes');
	const snap = createGoldenWorkspaceSnapshot({ arm: 'cand', baseRoot: root, setupFn: plainSetup });
	const dest = probeShape(root);
	cloneGoldenSnapshot({ snapshotDir: snap.snapshotDir, destDir: dest, layer: { text: 'GLOBAL LAYER' } });
	assert.equal(fs.existsSync(path.join(path.dirname(dest), 'CLAUDE.md')), true, 'layer CLAUDE.md exists');
	assert.equal(fs.readFileSync(path.join(path.dirname(dest), 'CLAUDE.md'), 'utf8'), 'GLOBAL LAYER');
	assert.equal(fs.existsSync(path.join(root, 'CLAUDE.md')), false, 'the shared root holds no layer');
	fs.rmSync(path.dirname(dest), { recursive: true, force: true });
	assert.equal(fs.existsSync(path.join(path.dirname(dest), 'CLAUDE.md')), false, 'removing the probe removes its layer');
	const dest2 = path.join(root, 'ffeedd', 'p001122');
	cloneGoldenSnapshot({ snapshotDir: snap.snapshotDir, destDir: dest2, layer: { text: '' } });
	assert.equal(fs.existsSync(path.join(path.dirname(dest2), 'CLAUDE.md')), false, 'an empty text is no layer');
	const dest3 = path.join(root, 'sibling-no-layer');
	cloneGoldenSnapshot({ snapshotDir: snap.snapshotDir, destDir: dest3 });
	assert.equal(fs.existsSync(path.join(root, 'CLAUDE.md')), false, 'a flat sibling clone without a layer writes nothing');
	snap.cleanup();
});

// why: catches a layer carried into a parent that already holds files (another probe's, or a stray CLAUDE.md) or is a link, which a control arm would then read
test('#163: cloneGoldenSnapshot with a layer refuses a non-empty or linked probe parent and writes nothing', () => {
	const root = path.join(kitTemp.makeTemp('i163-parent-'), 'kit-probes');
	const snap = createGoldenWorkspaceSnapshot({ arm: 'cand', baseRoot: root, setupFn: plainSetup });
	const busy = path.join(root, 'busy');
	fs.mkdirSync(busy, { recursive: true });
	fs.writeFileSync(path.join(busy, 'CLAUDE.md'), 'FOREIGN');
	assert.throws(() => cloneGoldenSnapshot({ snapshotDir: snap.snapshotDir, destDir: path.join(busy, 'p1'), layer: { text: 'L' } }), /own empty probe parent/);
	assert.equal(fs.readFileSync(path.join(busy, 'CLAUDE.md'), 'utf8'), 'FOREIGN', 'a foreign file is never overwritten');
	assert.equal(fs.existsSync(path.join(busy, 'p1')), false, 'nothing was copied');
	const target = path.join(root, 'elsewhere');
	fs.mkdirSync(target, { recursive: true });
	const link = path.join(root, 'linked');
	junction(target, link);
	assert.throws(() => cloneGoldenSnapshot({ snapshotDir: snap.snapshotDir, destDir: path.join(link, 'p1'), layer: { text: 'L' } }), /own empty probe parent/);
	assert.deepEqual(fs.readdirSync(target), [], 'nothing reached the link target');
	snap.cleanup();
});

// why: catches a failed arm build leaving the arms built before it as orphan folders under kit-probes
test('#163: createGoldenSnapshotSet removes the arms already built when a later arm fails', () => {
	const root = path.join(kitTemp.makeTemp('i163-set-'), 'kit-probes');
	assert.throws(() => createGoldenSnapshotSet({
		baseRoot: root,
		setupFn: ({ dir, arm }) => { if (arm === 'base') throw new Error('boom base'); fs.writeFileSync(path.join(dir, 'a.txt'), arm); },
	}), /boom base/);
	assert.deepEqual(fs.readdirSync(root).filter((n) => n.startsWith('golden-')), [], 'no golden-* folder is left behind');
});

// why: catches a --no-kit control that inherits a stray CLAUDE.md, CLAUDE.local.md, AGENTS.md or .claude from an ancestor of its probes, or a scan that follows links or reads the real home
test('#163: scanProbeAncestors flags instruction files above the probes, stops before the home, and fails closed', async () => {
	const { scanProbeAncestors } = await import('../scripts/recall-behave.mjs');
	assert.equal(typeof scanProbeAncestors, 'function', 'recall-behave.mjs exports scanProbeAncestors');
	const home = kitTemp.makeTemp('i163-scan-home-');
	fs.writeFileSync(path.join(home, 'CLAUDE.md'), 'real home layer');
	fs.mkdirSync(path.join(home, '.claude'));
	const probeRoot = path.join(home, 'kit-probes');
	fs.mkdirSync(probeRoot);
	assert.deepEqual(scanProbeAncestors({ probeRoot, osHome: home }), [], 'the home\'s own files are never in the chain');
	fs.writeFileSync(path.join(probeRoot, 'CLAUDE.md'), 'stray');
	fs.mkdirSync(path.join(probeRoot, '.claude'));
	fs.writeFileSync(path.join(probeRoot, 'AGENTS.md'), 'a');
	fs.writeFileSync(path.join(probeRoot, 'CLAUDE.local.md'), 'l');
	const names = scanProbeAncestors({ probeRoot, osHome: home }).map((f) => path.basename(f.path)).sort();
	assert.deepEqual(names, ['.claude', 'AGENTS.md', 'CLAUDE.local.md', 'CLAUDE.md']);
	// A root outside the home: only the root itself is scanned, never its parents.
	const outside = kitTemp.makeTemp('i163-scan-out-');
	fs.writeFileSync(path.join(outside, 'CLAUDE.md'), 'parent file');
	const sub = path.join(outside, 'probes');
	fs.mkdirSync(sub);
	assert.deepEqual(scanProbeAncestors({ probeRoot: sub, osHome: home }), [], 'the parent of an outside root is not scanned');
	fs.writeFileSync(path.join(sub, 'CLAUDE.md'), 'in root');
	assert.equal(scanProbeAncestors({ probeRoot: sub, osHome: home }).length, 1);
	// A link at the root is flagged, never followed.
	const real = kitTemp.makeTemp('i163-scan-real-');
	const linkHome = kitTemp.makeTemp('i163-scan-linkhome-');
	const linkRoot = path.join(linkHome, 'kit-probes');
	junction(real, linkRoot);
	assert.equal(scanProbeAncestors({ probeRoot: linkRoot, osHome: linkHome }).some((f) => f.path === linkRoot), true, 'a linked probe root is flagged');
	// A root that does not exist is clean (ENOENT).
	assert.deepEqual(scanProbeAncestors({ probeRoot: path.join(home, 'no-such-root'), osHome: home }), []);
});

// why: catches the --no-kit preflight not refusing with PREFLIGHT_LOCAL (exit 4) before booking, or refusing a kit-armed run
test('#163: assertNoKitProbeAncestors refuses a --no-kit run with preflightLocal, lets a kit arm through, and main() calls it after checkGateHome and before booking', async () => {
	const { assertNoKitProbeAncestors } = await import('../scripts/recall-behave.mjs');
	assert.equal(typeof assertNoKitProbeAncestors, 'function', 'recall-behave.mjs exports assertNoKitProbeAncestors');
	const home = kitTemp.makeTemp('i163-assert-home-');
	const probeRoot = path.join(home, 'kit-probes');
	fs.mkdirSync(probeRoot);
	fs.writeFileSync(path.join(probeRoot, 'CLAUDE.md'), 'stray');
	assert.throws(() => assertNoKitProbeAncestors({ noKit: true, probeRoot, osHome: home }), (e) => e.preflightLocal === true && /would inherit 1/.test(e.message));
	assert.doesNotThrow(() => assertNoKitProbeAncestors({ noKit: false, probeRoot, osHome: home }));
	fs.rmSync(path.join(probeRoot, 'CLAUDE.md'));
	assert.doesNotThrow(() => assertNoKitProbeAncestors({ noKit: true, probeRoot, osHome: home }));
	const callAt = BEHAVE_SRC.lastIndexOf('assertNoKitProbeAncestors({ noKit');
	assert.ok(BEHAVE_SRC.indexOf('checkGateHome(home)') > 0 && callAt > BEHAVE_SRC.indexOf('checkGateHome(home)'), 'called after checkGateHome');
	assert.ok(callAt < BEHAVE_SRC.indexOf('reserveQuota(common'), 'called before the quota booking');
	assert.match(BEHAVE_SRC, /cloneGoldenSnapshot\(\{[^}]*layer[^}]*\}\)/, 'main passes the layer to each clone');
});
