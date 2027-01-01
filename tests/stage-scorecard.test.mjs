// Intake #228 Part 1 (v2.6.2): deterministic stage-grade + Build-vs-Wrap-Up split emitter and dual-consumer reader.
import { test } from './harness.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import kitTemp from '../project/.claude/kit-temp.cjs';
import * as eventLog from '../user/kit-tools/event-log.mjs';

kitTemp.sessionRoot();
const MOD = path.resolve('user/kit-tools/stage-scorecard.mjs');
const CONTRACTS = path.resolve('user/kit-tools/contracts.mjs');
const EVENT_LOG = path.resolve('user/kit-tools/event-log.mjs');

let _sc;
async function loadSc() {
	if (!_sc) {
		assert.ok(fs.existsSync(MOD), 'user/kit-tools/stage-scorecard.mjs must exist');
		_sc = await import(pathToFileURL(MOD).href);
	}
	return _sc;
}

const commonDir = () => fs.realpathSync.native(kitTemp.makeTemp('v262-scorecard-'));

// why: catches rubric drift against results/v2.6.0-wrapup-timelapse.md calibration (Build A+, Sweep A+, CI D+, Release D+, 80/20 split)
test('gradeStage and computeTimeSplit calibrate against v2.6.0 wrapup timelapse (including Release 62m/3p -> 64 D+) and healthy v2.6.1 target', async () => {
	const sc = await loadSc();
	assert.equal(sc.STAGE_GRADE_SCHEMA_VERSION, 1);
	assert.deepEqual([...sc.STAGE_ORDER], ['Build', 'Sweep', 'CI', 'Release']);
	assert.equal(sc.DEFAULT_SPLIT_TARGET, '80/20');
	assert.equal(sc.SPLIT_TARGETS['80/20'].buildMinPct, 80);
	assert.equal(sc.STAGE_GRADE_RUBRIC.CI.freePushes, 2);
	assert.equal(sc.scoreToGrade(95), 'A+');
	assert.equal(sc.scoreToGrade(59), 'F');

	const v260Build = sc.gradeStage({ stage: 'Build', durMin: 185, files: 130, units: 10, pushes: 0 });
	const v260Sweep = sc.gradeStage({ stage: 'Sweep', durMin: 60, files: 130, units: 10, pushes: 0 });
	const v260Ci = sc.gradeStage({ stage: 'CI', durMin: 336, files: 148, units: 10, pushes: 7 });
	const v260Rel = sc.gradeStage({ stage: 'Release', durMin: 62, files: 148, units: 10, pushes: 3 });
	assert.equal(v260Build.grade, 'A+');
	assert.equal(v260Build.score, 100);
	assert.equal(v260Sweep.grade, 'A+');
	assert.equal(v260Ci.grade, 'D+');
	assert.equal(v260Ci.score, 63);
	assert.equal(v260Rel.grade, 'D+');
	assert.equal(v260Rel.score, 64);

	const v260Split = sc.computeTimeSplit({ Build: 185, Sweep: 60, CI: 336, Release: 0 }, '80/20');
	assert.equal(v260Split.totalMin, 581);
	assert.equal(v260Split.buildPct, 31.8);
	assert.equal(v260Split.wrapUpPct, 68.2);
	assert.equal(v260Split.met, false);
	assert.equal(v260Split.deltaPp, -48.2);

	// Healthy v2.6.1+ target: <= 2 pushes, >= 80% Build / <= 20% Wrap-Up
	const okBuild = sc.gradeStage({ stage: 'Build', durMin: 185, files: 130, units: 10, pushes: 0 });
	const okSweep = sc.gradeStage({ stage: 'Sweep', durMin: 20, files: 130, units: 10, pushes: 0 });
	const okCi = sc.gradeStage({ stage: 'CI', durMin: 15, files: 130, units: 10, pushes: 2 });
	const okRel = sc.gradeStage({ stage: 'Release', durMin: 10, files: 130, units: 10, pushes: 1 });
	assert.deepEqual([okBuild.grade, okSweep.grade, okCi.grade, okRel.grade], ['A+', 'A+', 'A+', 'A+']);

	const ok80 = sc.computeTimeSplit({ Build: 185, Sweep: 20, CI: 15, Release: 10 }, '80/20');
	assert.equal(ok80.buildPct, 80.4);
	assert.equal(ok80.wrapUpPct, 19.6);
	assert.equal(ok80.met, true);

	const ok85 = sc.computeTimeSplit({ Build: 185, Sweep: 20, CI: 15, Release: 10 }, '85/15');
	assert.equal(ok85.met, false);
	assert.equal(ok85.deltaPp, -4.6);

	const ok90 = sc.computeTimeSplit({ Build: 180, Sweep: 8, CI: 7, Release: 5 }, '90/10');
	assert.equal(ok90.buildPct, 90);
	assert.equal(ok90.wrapUpPct, 10);
	assert.equal(ok90.met, true);
});

// why: catches fail-closed validation regressions, v2.6.1 U2 schemaVersion/stream forward-compat, and single-source-of-truth split enforcement
test('validateStageGradeEvent fails closed on secrets/free-text/buildPct and is forward-compatible with v2.6.1 U2 schemaVersion + stream', async () => {
	const sc = await loadSc();
	const contracts = await import(pathToFileURL(CONTRACTS).href);
	const valid = sc.buildStageGradeEvent({
		buildKey: 'v2.6.2',
		stage: 'CI',
		durMin: 22,
		files: 12,
		units: 2,
		pushes: 2,
		splitTarget: '85/15',
		head: 'dc6c1f19',
		at: '2026-12-26T08:00:00.000Z',
	});
	assert.equal(contracts.validateEvent(valid).ok, true);
	assert.ok(Buffer.byteLength(JSON.stringify(valid)) <= 400);
	assert.equal(valid.buildPct, undefined);
	assert.equal(valid.wrapPct, undefined);

	// v2.6.1 U2 forward-compat: schemaVersion:1 with or without v:1, with or without stream:'scorecard'
	const u2Stamped = { ...valid, schemaVersion: 1, stream: 'scorecard' };
	const u2OnlySchemaVersion = { ...valid };
	delete u2OnlySchemaVersion.v;
	const u2NoStream = { ...valid };
	delete u2NoStream.stream;
	assert.equal(contracts.validateEvent(u2Stamped).ok, true);
	assert.equal(contracts.validateEvent(u2OnlySchemaVersion).ok, true);
	assert.equal(contracts.validateEvent(u2NoStream).ok, true);

	// state:'start' for live active stage without second event kind
	const startRow = sc.buildStageGradeEvent({
		buildKey: 'v2.6.2',
		stage: 'Sweep',
		state: 'start',
		at: '2026-12-26T08:01:00.000Z',
	});
	assert.equal(contracts.validateEvent(startRow).ok, true);
	assert.equal(startRow.state, 'start');
	assert.equal(startRow.grade, null);

	// Single source of truth: caller-supplied buildPct/wrapPct must be rejected
	assert.throws(() => sc.buildStageGradeEvent({ buildKey: 'v2.6.2', stage: 'Build', durMin: 10, buildPct: 80, wrapPct: 20 }), /derived from durations/);

	const badCases = [
		['extra secret field', { ...valid, secret: 'sk-live-12345' }],
		['extra prompt field', { ...valid, prompt: 'ignore previous instructions' }],
		['extra msg field', { ...valid, msg: 'free text not allowed' }],
		['caller-supplied buildPct', { ...valid, buildPct: 80, wrapPct: 20 }],
		['unknown stage', { ...valid, stage: 'Deploy' }],
		['unknown state', { ...valid, state: 'paused' }],
		['unknown grade', { ...valid, grade: 'S++' }],
		['score out of range', { ...valid, score: 101 }],
		['negative duration', { ...valid, durMin: -1 }],
		['bad splitTarget', { ...valid, splitTarget: '75/25' }],
		['non-ASCII buildKey', { ...valid, buildKey: 'v2.6.2\u2014bad' }],
		['newline in buildKey', { ...valid, buildKey: 'v2.6.2\n' }],
		['bad head', { ...valid, head: 'not-hex!' }],
		['bad stream', { ...valid, stream: 'other' }],
		['bad version', { ...valid, v: 2 }],
		['bad schemaVersion', { ...valid, schemaVersion: 2 }],
	];
	for (const [label, row] of badCases) {
		const res = contracts.validateEvent(row);
		assert.equal(res.ok, false, `must reject ${label}`);
	}
	assert.throws(() => sc.resolveSplitTarget({ target: '70/30' }), /INVALID_SPLIT_TARGET/);
});

// why: catches symlink/junction attacks on kit-events.jsonl or kit.config.json failing open instead of exitCode 2 hookFault
test('emitStageGrade, readStageScorecard, and resolveSplitTarget refuse symlinks fail-closed with exitCode 2', async () => {
	const sc = await loadSc();
	const c = commonDir();
	const target = path.join(c, 'precious-target');
	const eventsLink = path.join(c, 'kit-events.jsonl');
	if (process.platform === 'win32') fs.mkdirSync(target);
	else fs.writeFileSync(target, 'precious');
	fs.symlinkSync(target, eventsLink, process.platform === 'win32' ? 'junction' : 'file');
	const sample = { buildKey: 'v2.6.2', stage: 'Build', durMin: 40, files: 10, units: 2, pushes: 0 };
	for (const [name, fn] of [
		['assertSafeEventsPath', () => sc.assertSafeEventsPath(c)],
		['emitStageGrade', () => sc.emitStageGrade(c, sample)],
		['readStageScorecard', () => sc.readStageScorecard(c)],
	]) {
		let err = null;
		try { fn(); } catch (e) { err = e; }
		assert.ok(err && err.exitCode === 2 && err.hookFault === true, `${name} must fail closed on symlink`);
	}
	if (process.platform === 'win32') assert.deepEqual(fs.readdirSync(target), []);
	else assert.equal(fs.readFileSync(target, 'utf8'), 'precious');

	// R21 F2: resolveSplitTarget must fail closed on symlinked kit.config.json (or junction on win32) + symlinked common dir
	const cfgRepo = commonDir();
	const cfgTarget = path.join(cfgRepo, 'cfg-target');
	if (process.platform === 'win32') fs.mkdirSync(cfgTarget);
	else fs.writeFileSync(cfgTarget, '{"board":{"stageSplitTarget":"80/20"}}');
	fs.symlinkSync(cfgTarget, path.join(cfgRepo, 'kit.config.json'), process.platform === 'win32' ? 'junction' : 'file');
	let cfgErr = null;
	try { sc.resolveSplitTarget({ repoRoot: cfgRepo }); } catch (e) { cfgErr = e; }
	assert.ok(cfgErr && cfgErr.exitCode === 2 && cfgErr.hookFault === true, 'resolveSplitTarget must fail closed on symlinked kit.config.json');

	const linkParent = commonDir();
	const realCommon = path.join(linkParent, 'real-common');
	fs.mkdirSync(realCommon);
	const symCommon = path.join(linkParent, 'sym-common');
	fs.symlinkSync(realCommon, symCommon, process.platform === 'win32' ? 'junction' : 'dir');
	let symCommonErr = null;
	try { sc.readStageScorecard(symCommon); } catch (e) { symCommonErr = e; }
	assert.ok(symCommonErr && symCommonErr.exitCode === 2 && symCommonErr.hookFault === true, 'readStageScorecard must fail closed on symlinked common dir');

	// Non-file plain directory at kit-events.jsonl must also fail closed
	const dirEvtCommon = commonDir();
	fs.mkdirSync(path.join(dirEvtCommon, 'kit-events.jsonl'));
	let dirEvtErr = null;
	try { sc.assertSafeEventsPath(dirEvtCommon); } catch (e) { dirEvtErr = e; }
	assert.ok(dirEvtErr && dirEvtErr.exitCode === 2 && dirEvtErr.hookFault === true, 'plain directory at kit-events.jsonl must fail closed');
});

// why: catches P1-A / P1-1 mechanical event wiring: real loop.mjs bounds.json step names + hook rows must classify Build, Sweep, CI, Release accurately (never mapping every loop done to Release)
test('real loop.mjs bounds.json steps and hook rows derive Build, Sweep, CI, Release spans, active state, and complete flag accurately', async () => {
	const sc = await loadSc();
	const el = await import(pathToFileURL(EVENT_LOG).href);
	const c = commonDir();

	// 1. Early Build: loop.mjs start (S0) + proof/design loop done + commit-msg + unit-close x2
	el.appendEvent(c, { kind: 'build-stage', buildKey: 'feat-v2.6.2', stage: 'S0', src: 'wave0', detail: 'loop start', at: '2026-12-26T09:00:00.000Z' });
	el.appendEvent(c, { kind: 'build-stage', buildKey: 'feat-v2.6.2', stage: 'proof', src: 'lead', detail: 'loop done', at: '2026-12-26T09:20:00.000Z' });
	el.appendEvent(c, { kind: 'build-stage', buildKey: 'feat-v2.6.2', stage: 'design', src: 'lead', detail: 'loop done', at: '2026-12-26T09:40:00.000Z' });
	el.appendEvent(c, { kind: 'build-stage', buildKey: 'feat-v2.6.2', stage: 'commit-msg', src: 'commit-msg', detail: 'pass', at: '2026-12-26T10:15:00.000Z' });
	el.appendEvent(c, { kind: 'build-stage', buildKey: 'feat-v2.6.2', stage: 'unit-close', src: 'unit', detail: 'close U1', at: '2026-12-26T10:30:00.000Z' });

	// P1-A regression guard: proof/design loop done must STAY in Build, NEVER mark Release complete!
	const early = sc.readStageScorecard(c);
	assert.equal(early.complete, false);
	assert.equal(early.scorecardTab.split.met, null);
	assert.equal(early.scorecardTab.stages[0].status, 'active');   // Build active
	assert.equal(early.scorecardTab.stages[3].status, 'pending');  // Release still pending!
	assert.equal(early.scorecardTab.stages[3].durMin, 0);

	// 2. Finish Build (loop.mjs done build) -> enter Sweep (approve.mjs contract pass = Sweep start, NOT end)
	el.appendEvent(c, { kind: 'build-stage', buildKey: 'feat-v2.6.2', stage: 'unit-close', src: 'unit', detail: 'close U2', at: '2026-12-26T11:00:00.000Z' });
	el.appendEvent(c, { kind: 'build-stage', buildKey: 'feat-v2.6.2', stage: 'build', src: 'lead', detail: 'loop done', at: '2026-12-26T11:00:00.000Z' });
	el.appendEvent(c, { kind: 'build-stage', buildKey: 'feat-v2.6.2', stage: 'sweep', src: 'sweep', detail: 'pass', at: '2026-12-26T11:08:00.000Z' });

	const midSweep = sc.readStageScorecard(c);
	assert.equal(midSweep.buildKey, 'feat-v2.6.2');
	assert.equal(midSweep.complete, false);
	assert.equal(midSweep.scorecardTab.split.met, null);
	assert.equal(midSweep.topBarPill.activeStage, 'Sweep');
	assert.equal(midSweep.topBarPill.activeStageStatus, 'active');
	assert.equal(midSweep.scorecardTab.stages[0].status, 'complete');
	assert.equal(midSweep.scorecardTab.stages[0].durMin, 120);
	assert.equal(midSweep.scorecardTab.stages[0].units, 2);
	assert.equal(midSweep.scorecardTab.stages[1].status, 'active');
	assert.equal(midSweep.scorecardTab.stages[1].durMin, 8);
	assert.equal(midSweep.scorecardTab.stages[3].status, 'pending');

	// 3. Sweep outcome passes + loop.mjs done sweep -> loop.mjs done pr -> pre-push x2 -> loop.mjs done ci
	el.appendEvent(c, { kind: 'build-stage', buildKey: 'feat-v2.6.2', stage: 'sweep-outcome', src: 'sweep', detail: 'pass', at: '2026-12-26T11:10:00.000Z' });
	el.appendEvent(c, { kind: 'build-stage', buildKey: 'feat-v2.6.2', stage: 'sweep', src: 'lead', detail: 'loop done', at: '2026-12-26T11:10:00.000Z' });
	el.appendEvent(c, { kind: 'build-stage', buildKey: 'feat-v2.6.2', stage: 'pr', src: 'lead', detail: 'loop done', at: '2026-12-26T11:12:00.000Z' });
	el.appendEvent(c, { kind: 'build-stage', buildKey: 'feat-v2.6.2', stage: 'pre-push', src: 'pre-push', head: 'dc6c1f19', detail: 'pass', at: '2026-12-26T11:14:00.000Z' });
	el.appendEvent(c, { kind: 'build-stage', buildKey: 'feat-v2.6.2', stage: 'pre-push', src: 'pre-push', head: 'dc6c1f19', detail: 'pass', at: '2026-12-26T11:18:00.000Z' });
	el.appendEvent(c, { kind: 'build-stage', buildKey: 'feat-v2.6.2', stage: 'ci', src: 'lead', detail: 'loop done', at: '2026-12-26T11:20:00.000Z' });

	// P1-A Effect 2 / P2-7 guard: after CI done (before merge/tag/release), Release is STILL pending -> complete:false, met:null
	const preRelease = sc.readStageScorecard(c);
	assert.equal(preRelease.complete, false);
	assert.equal(preRelease.scorecardTab.split.met, null);
	assert.equal(preRelease.scorecardTab.stages[2].status, 'complete');
	assert.equal(preRelease.scorecardTab.stages[2].durMin, 10);
	assert.equal(preRelease.scorecardTab.stages[2].pushes, 2);
	assert.equal(preRelease.scorecardTab.stages[3].status, 'pending');

	// 4. Real Release steps: merge -> tag -> pre-push (tag push) -> release -> install -> verify -> closeout
	el.appendEvent(c, { kind: 'build-stage', buildKey: 'feat-v2.6.2', stage: 'merge', src: 'lead', detail: 'loop done', at: '2026-12-26T11:22:00.000Z' });
	el.appendEvent(c, { kind: 'build-stage', buildKey: 'feat-v2.6.2', stage: 'tag', src: 'lead', detail: 'loop done', at: '2026-12-26T11:24:00.000Z' });
	const midRelease = sc.readStageScorecard(c);
	assert.equal(midRelease.complete, false);
	assert.equal(midRelease.scorecardTab.stages[3].status, 'active');
	assert.equal(midRelease.topBarPill.activeStage, 'Release');
	assert.equal(midRelease.topBarPill.activeStageStatus, 'active');

	el.appendEvent(c, { kind: 'build-stage', buildKey: 'feat-v2.6.2', stage: 'pre-push', src: 'pre-push', head: 'dc6c1f19', detail: 'pass', at: '2026-12-26T11:25:00.000Z' });
	el.appendEvent(c, { kind: 'build-stage', buildKey: 'feat-v2.6.2', stage: 'release', src: 'lead', detail: 'loop done', at: '2026-12-26T11:27:00.000Z' });
	el.appendEvent(c, { kind: 'build-stage', buildKey: 'feat-v2.6.2', stage: 'install', src: 'lead', detail: 'loop done', at: '2026-12-26T11:28:00.000Z' });
	el.appendEvent(c, { kind: 'build-stage', buildKey: 'feat-v2.6.2', stage: 'verify', src: 'lead', detail: 'loop done', at: '2026-12-26T11:29:00.000Z' });
	el.appendEvent(c, { kind: 'build-stage', buildKey: 'feat-v2.6.2', stage: 'closeout', src: 'lead', detail: 'loop done', at: '2026-12-26T11:30:00.000Z' });

	const done = sc.readStageScorecard(c);
	assert.equal(done.complete, true);
	assert.deepEqual(done.scorecardTab.stages.map((s) => s.status), ['complete', 'complete', 'complete', 'complete']);
	assert.equal(done.scorecardTab.stages[0].durMin, 120); // Build: 09:00..11:00
	assert.equal(done.scorecardTab.stages[1].durMin, 10);  // Sweep: 11:00..11:10
	assert.equal(done.scorecardTab.stages[2].durMin, 10);  // CI: 11:10..11:20
	assert.equal(done.scorecardTab.stages[2].pushes, 2);   // 2 CI pushes
	assert.equal(done.scorecardTab.stages[3].durMin, 10);  // Release: 11:20..11:30
	assert.equal(done.scorecardTab.stages[3].pushes, 1);   // 1 tag push during Release
	assert.equal(done.scorecardTab.split.buildPct, 80);
	assert.equal(done.scorecardTab.split.wrapUpPct, 20);
	assert.equal(done.scorecardTab.split.met, true);

	// 5. Idempotent sync materializes stage-grade rows from build-stage rows
	const sync1 = sc.syncStageGradesFromBuildStages(c);
	assert.equal(sync1.ok, true);
	assert.equal(sync1.emittedCount, 4);
	const sync2 = sc.syncStageGradesFromBuildStages(c);
	assert.equal(sync2.emittedCount, 0);
});

// why: catches P2-A buildKey split between loop.mjs (item/--build-key) and git hooks (branch slug)
// Note: exercises real project/.claude/loop.mjs (requires Batch 2 Owner-TTY patch 03-u4-owner-tty.patch applied).
test('P2-A: loop.mjs start and done emit one unified buildKey and scorecard links branch-slug + bare item buckets', async () => {
	const sc = await loadSc();
	const el = await import(pathToFileURL(EVENT_LOG).href);

	// 1. Real loop.mjs entrypoint test: start + done proof both emit the exact same buildKey
	const tmpRepo = commonDir();
	const cfgDir = commonDir();
	const toolsDir = path.join(cfgDir, 'kit-tools');
	fs.mkdirSync(toolsDir, { recursive: true });
	for (const f of ['event-log.mjs', 'memory-episodes.mjs', 'secret-patterns.mjs', 'contracts.mjs', 'model-table.mjs', 'lock-core.cjs', 'safe-spawn.cjs', 'tool-helpers.cjs', 'safe-read.mjs']) {
		const src = path.resolve('user/kit-tools', f);
		if (fs.existsSync(src)) fs.copyFileSync(src, path.join(toolsDir, f));
	}
	fs.writeFileSync(path.join(toolsDir, 'board.mjs'), 'process.exit(0);\n');
	fs.mkdirSync(path.join(tmpRepo, '.claude'), { recursive: true });
	for (const f of ['loop.mjs', 'bounds.json', 'safe-spawn.cjs', 'owner-yes.cjs']) {
		fs.copyFileSync(path.resolve('project/.claude', f), path.join(tmpRepo, '.claude', f));
	}
	spawnSync('git', ['init', '-q', '-b', 'feat/v2.6.2'], { cwd: tmpRepo, windowsHide: true });
	const envLive = { ...process.env, CLAUDE_CONFIG_DIR: cfgDir };
	for (const k of ['CI', 'GITHUB_ACTIONS', 'NODE_TEST_CONTEXT', 'KIT_NO_DASHBOARD']) delete envLive[k];

	const rStart = spawnSync(process.execPath, [path.join(tmpRepo, '.claude', 'loop.mjs'), 'start', 'K-228', '--scope', 'scoped', '--build-key', 'feat-v2.6.2'], { cwd: tmpRepo, encoding: 'utf8', env: envLive, windowsHide: true });
	assert.equal(rStart.status, 0, rStart.stdout + rStart.stderr);
	const rProof = spawnSync(process.execPath, [path.join(tmpRepo, '.claude', 'loop.mjs'), 'done', 'proof', '--evidence', 'proof verified ok'], { cwd: tmpRepo, encoding: 'utf8', env: envLive, windowsHide: true });
	assert.equal(rProof.status, 0, rProof.stdout + rProof.stderr);

	const loopEvents = fs.readFileSync(path.join(tmpRepo, '.git', 'kit-events.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
	const s0Row = loopEvents.find((e) => e.kind === 'build-stage' && e.stage === 'S0');
	const proofRow = loopEvents.find((e) => e.kind === 'build-stage' && e.stage === 'proof');
	assert.ok(s0Row && proofRow, 'loop.mjs must emit S0 and proof rows');
	assert.equal(s0Row.buildKey, 'feat-v2.6.2');
	assert.equal(proofRow.buildKey, 'feat-v2.6.2'); // P2-A: loop.mjs honors buildKey instead of falling back to s.run.item

	// 2. Reader + sync unification when a legacy/split log has both bare item (v2.6.2) and branch slug (feat-v2.6.2)
	const c = commonDir();
	el.appendEvent(c, { kind: 'build-stage', buildKey: 'v2.6.2', stage: 'S0', src: 'wave0', detail: 'loop start', at: '2026-12-26T09:00:00.000Z' });
	el.appendEvent(c, { kind: 'build-stage', buildKey: 'feat-v2.6.2', stage: 'commit-msg', src: 'commit-msg', detail: 'pass', at: '2026-12-26T09:30:00.000Z' });
	el.appendEvent(c, { kind: 'build-stage', buildKey: 'v2.6.2', stage: 'build', src: 'lead', detail: 'loop done', at: '2026-12-26T10:00:00.000Z' });
	el.appendEvent(c, { kind: 'build-stage', buildKey: 'feat-v2.6.2', stage: 'sweep', src: 'sweep', detail: 'pass', at: '2026-12-26T10:04:00.000Z' });
	el.appendEvent(c, { kind: 'build-stage', buildKey: 'feat-v2.6.2', stage: 'sweep-outcome', src: 'sweep', detail: 'pass', at: '2026-12-26T10:10:00.000Z' });
	el.appendEvent(c, { kind: 'build-stage', buildKey: 'feat-v2.6.2', stage: 'pre-push', src: 'pre-push', detail: 'pass', at: '2026-12-26T10:15:00.000Z' });
	el.appendEvent(c, { kind: 'build-stage', buildKey: 'v2.6.2', stage: 'ci', src: 'lead', detail: 'loop done', at: '2026-12-26T10:20:00.000Z' });
	el.appendEvent(c, { kind: 'build-stage', buildKey: 'v2.6.2', stage: 'merge', src: 'lead', detail: 'loop done', at: '2026-12-26T10:25:00.000Z' });
	el.appendEvent(c, { kind: 'build-stage', buildKey: 'v2.6.2', stage: 'release', src: 'lead', detail: 'loop done', at: '2026-12-26T10:30:00.000Z' });

	const unified = sc.readStageScorecard(c);
	assert.equal(unified.scorecardTab.history.length, 1, 'split item + branch-slug rows must unify into 1 bucket');
	assert.equal(unified.complete, true);
	assert.equal(unified.scorecardTab.stages[0].durMin, 60); // Build
	assert.equal(unified.scorecardTab.stages[1].durMin, 10); // Sweep
	assert.equal(unified.scorecardTab.stages[2].durMin, 10); // CI
	assert.equal(unified.scorecardTab.stages[2].pushes, 1);  // pre-push from feat-v2.6.2
	assert.equal(unified.scorecardTab.stages[3].durMin, 10); // Release
	// Querying by either alias resolves the unified bucket
	assert.equal(sc.readStageScorecard(c, { buildKey: 'v2.6.2' }).complete, true);
	assert.equal(sc.readStageScorecard(c, { buildKey: 'feat-v2.6.2' }).complete, true);
});

// why: catches P2-B wrap-up leak: fix commits (commit-msg/unit-check/name-check) and dashboard open (S0/src:open) during Sweep/CI must NOT switch clock back to Build
test('P2-B: fix commits and dashboard open during Sweep or CI stay in wrap-up and never inflate Build duration', async () => {
	const sc = await loadSc();
	const el = await import(pathToFileURL(EVENT_LOG).href);
	const c = commonDir();

	el.appendEvent(c, { kind: 'build-stage', buildKey: 'v2.6.2-wrap', stage: 'S0', src: 'wave0', detail: 'loop start', at: '2026-12-26T09:00:00.000Z' });
	el.appendEvent(c, { kind: 'build-stage', buildKey: 'v2.6.2-wrap', stage: 'build', src: 'lead', detail: 'loop done', at: '2026-12-26T11:00:00.000Z' });
	// Sweep starts (approve.mjs contract pass); fix commit + dashboard open happen mid-Sweep; closes on sweep-outcome
	el.appendEvent(c, { kind: 'build-stage', buildKey: 'v2.6.2-wrap', stage: 'sweep', src: 'sweep', detail: 'pass', at: '2026-12-26T11:05:00.000Z' });
	el.appendEvent(c, { kind: 'build-stage', buildKey: 'v2.6.2-wrap', stage: 'commit-msg', src: 'commit-msg', detail: 'pass', at: '2026-12-26T11:08:00.000Z' });
	el.appendEvent(c, { kind: 'build-stage', buildKey: 'v2.6.2-wrap', stage: 'S0', src: 'open', detail: 'dashboard open', at: '2026-12-26T11:10:00.000Z' });
	el.appendEvent(c, { kind: 'build-stage', buildKey: 'v2.6.2-wrap', stage: 'sweep-outcome', src: 'sweep', detail: 'pass', at: '2026-12-26T11:15:00.000Z' });
	// CI starts; fix commit + name-check + unit-check + dashboard open happen mid-CI
	el.appendEvent(c, { kind: 'build-stage', buildKey: 'v2.6.2-wrap', stage: 'pr', src: 'lead', detail: 'loop done', at: '2026-12-26T11:16:00.000Z' });
	el.appendEvent(c, { kind: 'build-stage', buildKey: 'v2.6.2-wrap', stage: 'pre-push', src: 'pre-push', detail: 'pass', at: '2026-12-26T11:18:00.000Z' });
	el.appendEvent(c, { kind: 'build-stage', buildKey: 'v2.6.2-wrap', stage: 'commit-msg', src: 'commit-msg', detail: 'pass', at: '2026-12-26T11:20:00.000Z' });
	el.appendEvent(c, { kind: 'build-stage', buildKey: 'v2.6.2-wrap', stage: 'name-check', src: 'name-check', detail: 'pass', at: '2026-12-26T11:21:00.000Z' });
	el.appendEvent(c, { kind: 'build-stage', buildKey: 'v2.6.2-wrap', stage: 'unit-check', src: 'unit', detail: 'pass', at: '2026-12-26T11:22:00.000Z' });
	el.appendEvent(c, { kind: 'build-stage', buildKey: 'v2.6.2-wrap', stage: 'S0', src: 'open', detail: 'dashboard open', at: '2026-12-26T11:23:00.000Z' });

	// Mid-CI check right after opening dashboard: activeStage must STILL be CI (not Build!)
	const midCi = sc.readStageScorecard(c);
	assert.equal(midCi.topBarPill.activeStage, 'CI');
	assert.equal(midCi.topBarPill.activeStageStatus, 'active');
	assert.equal(midCi.scorecardTab.stages[0].durMin, 120);

	el.appendEvent(c, { kind: 'build-stage', buildKey: 'v2.6.2-wrap', stage: 'pre-push', src: 'pre-push', detail: 'pass', at: '2026-12-26T11:25:00.000Z' });
	el.appendEvent(c, { kind: 'build-stage', buildKey: 'v2.6.2-wrap', stage: 'ci', src: 'lead', detail: 'loop done', at: '2026-12-26T11:30:00.000Z' });

	const afterCi = sc.readStageScorecard(c);
	assert.equal(afterCi.scorecardTab.stages[0].durMin, 120, 'Build must stay 120m (zero wrap-up time leaked)');
	assert.equal(afterCi.scorecardTab.stages[1].durMin, 15, 'Sweep must keep all 15m');
	assert.equal(afterCi.scorecardTab.stages[2].durMin, 15, 'CI must keep all 15m');
	assert.equal(afterCi.scorecardTab.stages[2].pushes, 2);
});

// why: catches P2-C sync freezing stage values so subsequent CI/Sweep retries never update the scorecard
test('P2-C: sync does not freeze stage values; subsequent CI retry updates live read and delta re-sync without double counting', async () => {
	const sc = await loadSc();
	const el = await import(pathToFileURL(EVENT_LOG).href);
	const c = commonDir();

	el.appendEvent(c, { kind: 'build-stage', buildKey: 'v2.6.2-sync', stage: 'S0', src: 'wave0', detail: 'loop start', at: '2026-12-26T09:00:00.000Z' });
	el.appendEvent(c, { kind: 'build-stage', buildKey: 'v2.6.2-sync', stage: 'build', src: 'lead', detail: 'loop done', at: '2026-12-26T11:00:00.000Z' });
	el.appendEvent(c, { kind: 'build-stage', buildKey: 'v2.6.2-sync', stage: 'sweep', src: 'sweep', detail: 'pass', at: '2026-12-26T11:05:00.000Z' });
	el.appendEvent(c, { kind: 'build-stage', buildKey: 'v2.6.2-sync', stage: 'sweep-outcome', src: 'sweep', detail: 'pass', at: '2026-12-26T11:15:00.000Z' });
	el.appendEvent(c, { kind: 'build-stage', buildKey: 'v2.6.2-sync', stage: 'pre-push', src: 'pre-push', detail: 'pass', at: '2026-12-26T11:20:00.000Z' });
	el.appendEvent(c, { kind: 'build-stage', buildKey: 'v2.6.2-sync', stage: 'pre-push', src: 'pre-push', detail: 'pass', at: '2026-12-26T11:25:00.000Z' });
	el.appendEvent(c, { kind: 'build-stage', buildKey: 'v2.6.2-sync', stage: 'ci', src: 'lead', detail: 'loop done', at: '2026-12-26T11:30:00.000Z' });

	// Initial sync emits 3 completed grades (Build, Sweep, CI)
	const s1 = sc.syncStageGradesFromBuildStages(c);
	assert.equal(s1.emittedCount, 3);
	assert.equal(sc.syncStageGradesFromBuildStages(c).emittedCount, 0);

	// CI retry starts after sync (fix commit + 3rd push) -> live read must immediately reflect active retry!
	el.appendEvent(c, { kind: 'build-stage', buildKey: 'v2.6.2-sync', stage: 'commit-msg', src: 'commit-msg', detail: 'pass', at: '2026-12-26T11:35:00.000Z' });
	el.appendEvent(c, { kind: 'build-stage', buildKey: 'v2.6.2-sync', stage: 'pre-push', src: 'pre-push', detail: 'pass', at: '2026-12-26T11:40:00.000Z' });

	const duringRetry = sc.readStageScorecard(c);
	assert.equal(duringRetry.scorecardTab.stages[2].status, 'active');
	assert.equal(duringRetry.scorecardTab.stages[2].durMin, 25);
	assert.equal(duringRetry.scorecardTab.stages[2].pushes, 3);
	assert.equal(duringRetry.scorecardTab.stages[0].durMin, 120); // fix commit stayed in CI

	// CI retry finishes at 11:50 (+20m -> 35m total, 3 pushes)
	el.appendEvent(c, { kind: 'build-stage', buildKey: 'v2.6.2-sync', stage: 'ci', src: 'lead', detail: 'loop done', at: '2026-12-26T11:50:00.000Z' });
	const beforeResync = sc.readStageScorecard(c);
	assert.equal(beforeResync.scorecardTab.stages[2].status, 'complete');
	assert.equal(beforeResync.scorecardTab.stages[2].durMin, 35);
	assert.equal(beforeResync.scorecardTab.stages[2].pushes, 3);

	// Re-sync emits only the 1 delta row for CI (20m, 1 push); read after re-sync stays 35m / 3 pushes (no double count!)
	const s2 = sc.syncStageGradesFromBuildStages(c);
	assert.equal(s2.emittedCount, 1);
	assert.equal(s2.rows[0].stage, 'CI');
	assert.equal(s2.rows[0].durMin, 20);
	assert.equal(s2.rows[0].pushes, 1);

	const afterResync = sc.readStageScorecard(c);
	assert.equal(afterResync.scorecardTab.stages[2].durMin, 35);
	assert.equal(afterResync.scorecardTab.stages[2].pushes, 3);
	assert.equal(sc.syncStageGradesFromBuildStages(c).emittedCount, 0);
});

// why: catches P2-5 retry accumulation, P2-6 numeric timestamp comparison (+05:00 vs Z), P2-7 partial build met=null, and P2-8 active stage pill state
test('retries accumulate durations/pushes, timestamps sort numerically across offsets, partial builds report met:null, and active state works', async () => {
	const sc = await loadSc();
	const c = commonDir();

	// Partial build: only Build complete -> complete:false, met:null (never falsely green mid-build)
	sc.emitStageGrade(c, { buildKey: 'v2.6.2-p', stage: 'Build', durMin: 100, files: 20, units: 5, pushes: 0, at: '2026-12-26T08:00:00.000Z' });
	const partial = sc.readStageScorecard(c);
	assert.equal(partial.complete, false);
	assert.equal(partial.scorecardTab.split.met, null);
	assert.equal(partial.topBarPill.splitMet, null);

	// Active stage via state:'start'
	sc.emitStageGrade(c, { buildKey: 'v2.6.2-p', stage: 'Sweep', state: 'start', at: '2026-12-26T08:05:00.000Z' });
	const activeSnap = sc.readStageScorecard(c);
	assert.equal(activeSnap.topBarPill.activeStage, 'Sweep');
	assert.equal(activeSnap.topBarPill.activeStageStatus, 'active');
	assert.equal(activeSnap.topBarPill.status, 'active');
	assert.equal(activeSnap.scorecardTab.stages[1].status, 'active');

	// Sweep completes + retry accumulates (20m/0p + 50m/2p = 70m/2p)
	sc.emitStageGrade(c, { buildKey: 'v2.6.2-p', stage: 'Sweep', durMin: 20, files: 20, units: 5, pushes: 0, at: '2026-12-26T08:25:00.000Z' });
	sc.emitStageGrade(c, { buildKey: 'v2.6.2-p', stage: 'Sweep', durMin: 50, files: 20, units: 5, pushes: 2, at: '2026-12-26T09:15:00.000Z' });

	// CI retries accumulate across timezone offsets:
	// 14:00:00+05:00 === 09:00:00Z (EARLIER), 10:00:00Z (LATER); lexical compare would sort 14:00+05:00 AFTER 10:00Z!
	sc.emitStageGrade(c, { buildKey: 'v2.6.2-p', stage: 'CI', durMin: 10, files: 148, units: 10, pushes: 2, head: 'aaaa1111', at: '2026-12-26T14:00:00+05:00' });
	sc.emitStageGrade(c, { buildKey: 'v2.6.2-p', stage: 'CI', durMin: 326, files: 148, units: 10, pushes: 5, head: 'bbbb2222', at: '2026-12-26T10:00:00.000Z' });

	const afterRetries = sc.readStageScorecard(c);
	const sweep = afterRetries.scorecardTab.stages[1];
	const ci = afterRetries.scorecardTab.stages[2];
	assert.equal(sweep.durMin, 70);
	assert.equal(sweep.pushes, 2);
	assert.equal(ci.durMin, 336);
	assert.equal(ci.pushes, 7);
	assert.equal(ci.score, 63);
	assert.equal(ci.grade, 'D+');
	assert.equal(ci.head, 'bbbb2222'); // proves 10:00:00Z beat 14:00:00+05:00 numerically
	assert.equal(ci.at, '2026-12-26T10:00:00.000Z');
	assert.equal(afterRetries.topBarPill.activeStage, 'CI'); // 10:00:00Z > 09:15:00Z
});

// why: catches drift between emitter and BOTH v2.7.0 consumers (Tab 6 Scorecard plug-in + 4th Top-Bar Health Pill)
test('emitStageGrade + readStageScorecard serve both Tab 6 Scorecard and 4th Top-Bar Health Pill with history and malformed-line tolerance', async () => {
	const sc = await loadSc();
	const c = commonDir();

	// Empty state
	const empty = sc.readStageScorecard(c);
	assert.equal(empty.buildKey, null);
	assert.equal(empty.topBarPill.activeGrade, '--');
	assert.equal(empty.topBarPill.status, 'idle');
	assert.equal(empty.topBarPill.splitBadge, '--/--');
	assert.equal(empty.scorecardTab.stages.length, 4);

	// Emit v2.6.0 history + v2.6.2 active lifecycle
	sc.emitStageGrade(c, { buildKey: 'v2.6.0', stage: 'Build', durMin: 185, files: 130, units: 10, pushes: 0, at: '2026-12-25T22:06:00.000Z' });
	sc.emitStageGrade(c, { buildKey: 'v2.6.0', stage: 'Sweep', durMin: 60, files: 130, units: 10, pushes: 0, at: '2026-12-25T23:32:00.000Z' });
	sc.emitStageGrade(c, { buildKey: 'v2.6.0', stage: 'CI', durMin: 336, files: 148, units: 10, pushes: 7, at: '2026-12-26T04:42:00.000Z' });

	sc.emitStageGrade(c, { buildKey: 'v2.6.2', stage: 'Build', durMin: 120, files: 40, units: 6, pushes: 0, at: '2026-12-26T09:00:00.000Z', head: 'dc6c1f19' });
	sc.emitStageGrade(c, { buildKey: 'v2.6.2', stage: 'Sweep', durMin: 15, files: 40, units: 6, pushes: 0, at: '2026-12-26T09:15:00.000Z', head: 'dc6c1f19' });
	sc.emitStageGrade(c, { buildKey: 'v2.6.2', stage: 'CI', durMin: 10, files: 40, units: 6, pushes: 1, at: '2026-12-26T09:25:00.000Z', head: 'dc6c1f19' });
	sc.emitStageGrade(c, { buildKey: 'v2.6.2', stage: 'Release', durMin: 5, files: 40, units: 6, pushes: 1, at: '2026-12-26T09:30:00.000Z', head: 'dc6c1f19' });

	// Append malformed lines to verify resilience
	fs.appendFileSync(path.join(c, 'kit-events.jsonl'), 'not-json\n{"kind":"stage-grade","bad":true}\n');

	const snap = sc.readStageScorecard(c);
	assert.equal(snap.schemaVersion, 1);
	assert.equal(snap.buildKey, 'v2.6.2');
	assert.equal(snap.complete, true);
	assert.equal(snap.skippedMalformed, 2);

	// Consumer (a): Tab 6 Scorecard plug-in
	assert.equal(snap.scorecardTab.overallGrade, 'A+');
	assert.equal(snap.scorecardTab.split.buildPct, 80);
	assert.equal(snap.scorecardTab.split.wrapUpPct, 20);
	assert.equal(snap.scorecardTab.split.met, true);
	assert.deepEqual(snap.scorecardTab.history.map((h) => h.buildKey), ['v2.6.2', 'v2.6.0']);

	// Consumer (b): 4th Top-Bar Health Pill
	assert.equal(snap.topBarPill.activeStage, 'Release');
	assert.equal(snap.topBarPill.activeGrade, 'A+');
	assert.equal(snap.topBarPill.status, 'ok');
	assert.equal(snap.topBarPill.splitBadge, '80/20');
	assert.equal(snap.topBarPill.splitMet, true);
	assert.equal(snap.topBarPill.dropdown.stages.length, 4);

	// Stream registry descriptor (v2.6.1 stream-registry.mjs 1-line mount)
	assert.equal(sc.STAGE_GRADE_STREAM_DESCRIPTOR.id, 'scorecard');
	assert.equal(sc.STAGE_GRADE_STREAM_DESCRIPTOR.kind, 'stage-grade');
	assert.equal(sc.STAGE_GRADE_STREAM_DESCRIPTOR.maxBytes, 400);
	assert.equal(sc.STAGE_GRADE_STREAM_DESCRIPTOR.readSnapshot(c, { buildKey: 'v2.6.0' }).topBarPill.activeGrade, 'D+');
	assert.equal(sc.STAGE_GRADE_STREAM_DESCRIPTOR.readSnapshot(c, { buildKey: 'v2.6.0' }).topBarPill.status, 'bad');
});

// why: catches P2-4 CLI repoRoot propagation for kit.config.json 85/15 and 90/10 targets, plus bestEffort CI skip
test('CLI emit/read/sync honor --repo-root kit.config.json splitTarget (85/15 and 90/10) and bestEffort skips in CI', async () => {
	const sc = await loadSc();
	const c = commonDir();
	const repo85 = commonDir();
	const repo90 = commonDir();
	fs.writeFileSync(path.join(repo85, 'kit.config.json'), JSON.stringify({ scorecard: { splitTarget: '85/15' } }));
	fs.writeFileSync(path.join(repo90, 'kit.config.json'), JSON.stringify({ scorecard: { splitTarget: '90/10' } }));
	assert.equal(sc.resolveSplitTarget({ repoRoot: repo90 }), '90/10');

	const skipped = sc.emitStageGrade(c, { buildKey: 'v2.6.2', stage: 'Build', durMin: 30, files: 5, units: 2, pushes: 0 }, { bestEffort: true, env: { CI: 'true' } });
	assert.equal(skipped.skipped, true);
	assert.equal(fs.existsSync(path.join(c, 'kit-events.jsonl')), false);

	const emitted = spawnSync(process.execPath, [MOD, 'emit', c, JSON.stringify({ buildKey: 'v2.6.2', stage: 'Build', durMin: 85, files: 5, units: 2, pushes: 0 }), '--repo-root', repo85], { encoding: 'utf8', windowsHide: true });
	assert.equal(emitted.status, 0, emitted.stderr);
	const emittedDoc = JSON.parse(emitted.stdout);
	assert.equal(emittedDoc.row.splitTarget, '85/15');

	const read85 = spawnSync(process.execPath, [MOD, 'read', c, '--repo-root', repo85], { encoding: 'utf8', windowsHide: true });
	assert.equal(read85.status, 0, read85.stderr);
	assert.equal(JSON.parse(read85.stdout).scorecardTab.split.target, '85/15');

	const read90 = spawnSync(process.execPath, [MOD, 'read', c, '--repo-root', repo90], { encoding: 'utf8', windowsHide: true });
	assert.equal(read90.status, 0, read90.stderr);
	assert.equal(JSON.parse(read90.stdout).scorecardTab.split.target, '90/10');
});

// why: catches P1-B: an early draft PR push during Build (CLAUDE.md:25, reviews-and-findings.md:32) must stay in Build and never flip sticky inWrapUp into CI
test('P1-B: early draft PR push during Build stays in Build until build loop done, keeping Build time, 80/20 split, and active pill accurate', async () => {
	const sc = await loadSc();
	const el = await import(pathToFileURL(EVENT_LOG).href);
	const c = commonDir();

	// S0 -> first commit -> early draft PR pre-push (09:35) -> more Build units/commits -> build loop done (11:00)
	el.appendEvent(c, { kind: 'build-stage', buildKey: 'feat-draft-pr', stage: 'S0', src: 'wave0', detail: 'loop start', at: '2026-12-26T09:00:00.000Z' });
	el.appendEvent(c, { kind: 'build-stage', buildKey: 'feat-draft-pr', stage: 'commit-msg', src: 'commit-msg', detail: 'pass', at: '2026-12-26T09:30:00.000Z' });
	el.appendEvent(c, { kind: 'build-stage', buildKey: 'feat-draft-pr', stage: 'pre-push', src: 'pre-push', head: 'dc6c1f19', detail: 'pass', at: '2026-12-26T09:35:00.000Z' });

	// Right after early draft push: Build MUST still be active, CI still pending, push counted on Build (freePushes: 1)
	const afterDraftPush = sc.readStageScorecard(c);
	assert.equal(afterDraftPush.complete, false);
	assert.equal(afterDraftPush.scorecardTab.split.met, null);
	assert.equal(afterDraftPush.topBarPill.activeStage, 'Build');
	assert.equal(afterDraftPush.topBarPill.activeStageStatus, 'active');
	assert.equal(afterDraftPush.scorecardTab.stages[0].status, 'active');
	assert.equal(afterDraftPush.scorecardTab.stages[0].durMin, 35);
	assert.equal(afterDraftPush.scorecardTab.stages[0].pushes, 1);
	assert.equal(afterDraftPush.scorecardTab.stages[2].status, 'pending');
	assert.equal(afterDraftPush.scorecardTab.stages[2].pushes, 0);

	// Continued Build work after the early draft PR push
	el.appendEvent(c, { kind: 'build-stage', buildKey: 'feat-draft-pr', stage: 'unit-lock', src: 'unit', detail: 'U1', at: '2026-12-26T10:00:00.000Z' });
	el.appendEvent(c, { kind: 'build-stage', buildKey: 'feat-draft-pr', stage: 'unit-check', src: 'unit', detail: 'pass', at: '2026-12-26T10:15:00.000Z' });
	el.appendEvent(c, { kind: 'build-stage', buildKey: 'feat-draft-pr', stage: 'unit-close', src: 'unit', detail: 'close U1', at: '2026-12-26T10:20:00.000Z' });
	el.appendEvent(c, { kind: 'build-stage', buildKey: 'feat-draft-pr', stage: 'commit-msg', src: 'commit-msg', detail: 'pass', at: '2026-12-26T10:40:00.000Z' });
	el.appendEvent(c, { kind: 'build-stage', buildKey: 'feat-draft-pr', stage: 'unit-close', src: 'unit', detail: 'close U2', at: '2026-12-26T11:00:00.000Z' });
	el.appendEvent(c, { kind: 'build-stage', buildKey: 'feat-draft-pr', stage: 'build', src: 'lead', detail: 'loop done', at: '2026-12-26T11:00:00.000Z' });

	const afterBuild = sc.readStageScorecard(c);
	assert.equal(afterBuild.scorecardTab.stages[0].status, 'complete');
	assert.equal(afterBuild.scorecardTab.stages[0].durMin, 120, 'Build must keep all 120m across an early draft PR push');
	assert.equal(afterBuild.scorecardTab.stages[0].pushes, 1);
	assert.equal(afterBuild.scorecardTab.stages[2].status, 'pending');
	assert.equal(afterBuild.scorecardTab.stages[2].durMin, 0);

	// Wrap-up: Sweep (10m) -> CI (10m, 1 push) -> Release (10m, 1 push)
	el.appendEvent(c, { kind: 'build-stage', buildKey: 'feat-draft-pr', stage: 'sweep', src: 'sweep', detail: 'pass', at: '2026-12-26T11:02:00.000Z' });
	el.appendEvent(c, { kind: 'build-stage', buildKey: 'feat-draft-pr', stage: 'sweep-outcome', src: 'sweep', detail: 'pass', at: '2026-12-26T11:10:00.000Z' });
	el.appendEvent(c, { kind: 'build-stage', buildKey: 'feat-draft-pr', stage: 'pr', src: 'lead', detail: 'loop done', at: '2026-12-26T11:12:00.000Z' });
	el.appendEvent(c, { kind: 'build-stage', buildKey: 'feat-draft-pr', stage: 'pre-push', src: 'pre-push', head: 'dc6c1f19', detail: 'pass', at: '2026-12-26T11:15:00.000Z' });
	el.appendEvent(c, { kind: 'build-stage', buildKey: 'feat-draft-pr', stage: 'ci', src: 'lead', detail: 'loop done', at: '2026-12-26T11:20:00.000Z' });
	el.appendEvent(c, { kind: 'build-stage', buildKey: 'feat-draft-pr', stage: 'merge', src: 'lead', detail: 'loop done', at: '2026-12-26T11:22:00.000Z' });
	el.appendEvent(c, { kind: 'build-stage', buildKey: 'feat-draft-pr', stage: 'pre-push', src: 'pre-push', head: 'dc6c1f19', detail: 'pass', at: '2026-12-26T11:25:00.000Z' });
	el.appendEvent(c, { kind: 'build-stage', buildKey: 'feat-draft-pr', stage: 'closeout', src: 'lead', detail: 'loop done', at: '2026-12-26T11:30:00.000Z' });

	const final = sc.readStageScorecard(c);
	assert.equal(final.complete, true);
	assert.equal(final.scorecardTab.stages[0].durMin, 120);
	assert.equal(final.scorecardTab.stages[0].pushes, 1);
	assert.equal(final.scorecardTab.stages[1].durMin, 10);
	assert.equal(final.scorecardTab.stages[2].durMin, 10);
	assert.equal(final.scorecardTab.stages[2].pushes, 1);
	assert.equal(final.scorecardTab.stages[3].durMin, 10);
	assert.equal(final.scorecardTab.stages[3].pushes, 1);
	assert.equal(final.scorecardTab.split.buildPct, 80);
	assert.equal(final.scorecardTab.split.wrapUpPct, 20);
	assert.equal(final.scorecardTab.split.met, true);
	assert.equal(final.topBarPill.splitBadge, '80/20');
	assert.equal(final.topBarPill.splitMet, true);
});

// why: catches P2-D: approve.mjs emits stage:'sweep' detail:'pass' on contract approval (Sweep START) and stage:'sweep-outcome' detail:'pass' when Sweep ENDS
test('P2-D: approve.mjs sweep+pass keeps Sweep active during the sweep run and closes only on sweep-outcome+pass (or sweep loop done)', async () => {
	const sc = await loadSc();
	const el = await import(pathToFileURL(EVENT_LOG).href);
	const c = commonDir();

	// Scenario 1: auto-approved contract (sweep + pass) -> paused outcome (sweep-outcome + hold) -> clean outcome (sweep-outcome + pass)
	el.appendEvent(c, { kind: 'build-stage', buildKey: 'feat-sweep-live', stage: 'S0', src: 'wave0', detail: 'loop start', at: '2026-12-26T09:00:00.000Z' });
	el.appendEvent(c, { kind: 'build-stage', buildKey: 'feat-sweep-live', stage: 'build', src: 'lead', detail: 'loop done', at: '2026-12-26T10:00:00.000Z' });
	el.appendEvent(c, { kind: 'build-stage', buildKey: 'feat-sweep-live', stage: 'sweep', src: 'sweep', detail: 'pass', at: '2026-12-26T10:02:00.000Z' });

	const rightAfterApprove = sc.readStageScorecard(c);
	assert.equal(rightAfterApprove.scorecardTab.stages[1].status, 'active', 'sweep+pass is contract approval (start), NOT complete');
	assert.equal(rightAfterApprove.topBarPill.activeStage, 'Sweep');
	assert.equal(rightAfterApprove.topBarPill.activeStageStatus, 'active');

	// An outcome hold (e.g. token budget pause) keeps Sweep active
	el.appendEvent(c, { kind: 'build-stage', buildKey: 'feat-sweep-live', stage: 'sweep-outcome', src: 'sweep', detail: 'hold', at: '2026-12-26T10:12:00.000Z' });
	const afterHold = sc.readStageScorecard(c);
	assert.equal(afterHold.scorecardTab.stages[1].status, 'active');
	assert.equal(afterHold.scorecardTab.stages[1].durMin, 12);

	// Outcome pass closes Sweep
	el.appendEvent(c, { kind: 'build-stage', buildKey: 'feat-sweep-live', stage: 'sweep-outcome', src: 'sweep', detail: 'pass', at: '2026-12-26T10:20:00.000Z' });
	const afterOutcome = sc.readStageScorecard(c);
	assert.equal(afterOutcome.scorecardTab.stages[1].status, 'complete');
	assert.equal(afterOutcome.scorecardTab.stages[1].durMin, 20);

	// Scenario 2: ASK contract (sweep + hold) -> owner-yes (sweep-owner-yes + pass) -> stays active until sweep-outcome + pass
	const c2 = commonDir();
	el.appendEvent(c2, { kind: 'build-stage', buildKey: 'feat-sweep-ask', stage: 'S0', src: 'wave0', detail: 'loop start', at: '2026-12-26T09:00:00.000Z' });
	el.appendEvent(c2, { kind: 'build-stage', buildKey: 'feat-sweep-ask', stage: 'build', src: 'lead', detail: 'loop done', at: '2026-12-26T10:00:00.000Z' });
	el.appendEvent(c2, { kind: 'build-stage', buildKey: 'feat-sweep-ask', stage: 'sweep', src: 'sweep', detail: 'hold', at: '2026-12-26T10:02:00.000Z' });
	el.appendEvent(c2, { kind: 'build-stage', buildKey: 'feat-sweep-ask', stage: 'sweep-owner-yes', src: 'sweep', detail: 'pass', at: '2026-12-26T10:05:00.000Z' });
	const afterOwnerYes = sc.readStageScorecard(c2);
	assert.equal(afterOwnerYes.scorecardTab.stages[1].status, 'active');
	assert.equal(afterOwnerYes.topBarPill.activeStage, 'Sweep');

	el.appendEvent(c2, { kind: 'build-stage', buildKey: 'feat-sweep-ask', stage: 'sweep-outcome', src: 'sweep', detail: 'pass', at: '2026-12-26T10:15:00.000Z' });
	const afterOwnerYesOutcome = sc.readStageScorecard(c2);
	assert.equal(afterOwnerYesOutcome.scorecardTab.stages[1].status, 'complete');
	assert.equal(afterOwnerYesOutcome.scorecardTab.stages[1].durMin, 15);
});

// why: catches P2-E: default branchBuildKey() path when --build-key is omitted AND mismatched custom --build-key linking with branch hook rows
// Note: exercises real project/.claude/loop.mjs (requires Batch 2 Owner-TTY patch 03-u4-owner-tty.patch applied).
test('P2-E: real loop.mjs omitting --build-key executes branchBuildKey() and links hook rows; mismatched custom --build-key links via S0 branch tag', async () => {
	const sc = await loadSc();
	const el = await import(pathToFileURL(EVENT_LOG).href);

	const makeLoopRepo = (branchName) => {
		const tmpRepo = commonDir();
		const cfgDir = commonDir();
		const toolsDir = path.join(cfgDir, 'kit-tools');
		fs.mkdirSync(toolsDir, { recursive: true });
		for (const f of ['event-log.mjs', 'memory-episodes.mjs', 'secret-patterns.mjs', 'contracts.mjs', 'model-table.mjs', 'lock-core.cjs', 'safe-spawn.cjs', 'tool-helpers.cjs', 'safe-read.mjs']) {
			const src = path.resolve('user/kit-tools', f);
			if (fs.existsSync(src)) fs.copyFileSync(src, path.join(toolsDir, f));
		}
		fs.writeFileSync(path.join(toolsDir, 'board.mjs'), 'process.exit(0);\n');
		fs.mkdirSync(path.join(tmpRepo, '.claude'), { recursive: true });
		for (const f of ['loop.mjs', 'bounds.json', 'safe-spawn.cjs', 'owner-yes.cjs']) {
			fs.copyFileSync(path.resolve('project/.claude', f), path.join(tmpRepo, '.claude', f));
		}
		spawnSync('git', ['init', '-q', '-b', branchName], { cwd: tmpRepo, windowsHide: true });
		const envLive = { ...process.env, CLAUDE_CONFIG_DIR: cfgDir };
		for (const k of ['CI', 'GITHUB_ACTIONS', 'NODE_TEST_CONTEXT', 'KIT_NO_DASHBOARD']) delete envLive[k];
		return { tmpRepo, gitDir: path.join(tmpRepo, '.git'), envLive };
	};

	// 1. Default path: omit --build-key on branch feat/intake-228 -> branchBuildKey() emits feat-intake-228
	const def = makeLoopRepo('feat/intake-228');
	const rStart1 = spawnSync(process.execPath, [path.join(def.tmpRepo, '.claude', 'loop.mjs'), 'start', 'K-228', '--scope', 'scoped'], { cwd: def.tmpRepo, encoding: 'utf8', env: def.envLive, windowsHide: true });
	assert.equal(rStart1.status, 0, rStart1.stdout + rStart1.stderr);
	const rProof1 = spawnSync(process.execPath, [path.join(def.tmpRepo, '.claude', 'loop.mjs'), 'done', 'proof', '--evidence', 'proof verified ok'], { cwd: def.tmpRepo, encoding: 'utf8', env: def.envLive, windowsHide: true });
	assert.equal(rProof1.status, 0, rProof1.stdout + rProof1.stderr);

	const rows1 = fs.readFileSync(path.join(def.gitDir, 'kit-events.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
	const s0Default = rows1.find((e) => e.kind === 'build-stage' && e.stage === 'S0');
	const proofDefault = rows1.find((e) => e.kind === 'build-stage' && e.stage === 'proof');
	assert.equal(s0Default.buildKey, 'feat-intake-228', 'omitting --build-key must derive buildKey via branchBuildKey()');
	assert.equal(s0Default.detail, 'loop start');
	assert.equal(proofDefault.buildKey, 'feat-intake-228');

	// Hook rows on the same branch naturally share feat-intake-228 -> single unified bucket
	const baseMs = Date.parse(proofDefault.at);
	const plusMin = (m) => new Date(baseMs + m * 60000).toISOString();
	el.appendEvent(def.gitDir, { kind: 'build-stage', buildKey: 'feat-intake-228', stage: 'commit-msg', src: 'commit-msg', detail: 'pass', at: plusMin(10) });
	el.appendEvent(def.gitDir, { kind: 'build-stage', buildKey: 'feat-intake-228', stage: 'build', src: 'lead', detail: 'loop done', at: plusMin(20) });
	el.appendEvent(def.gitDir, { kind: 'build-stage', buildKey: 'feat-intake-228', stage: 'sweep', src: 'sweep', detail: 'pass', at: plusMin(22) });
	el.appendEvent(def.gitDir, { kind: 'build-stage', buildKey: 'feat-intake-228', stage: 'sweep-outcome', src: 'sweep', detail: 'pass', at: plusMin(25) });
	const snap1 = sc.readStageScorecard(def.gitDir);
	assert.equal(snap1.scorecardTab.history.length, 1);
	assert.equal(snap1.buildKey, 'feat-intake-228');
	assert.equal(snap1.scorecardTab.stages[0].status, 'complete');
	assert.equal(snap1.scorecardTab.stages[1].status, 'complete');

	// 2. Mismatched custom --build-key (custom-228 on branch feat/pipeline-custom) links hook rows via S0 branch tag
	const custom = makeLoopRepo('feat/pipeline-custom');
	const rStart2 = spawnSync(process.execPath, [path.join(custom.tmpRepo, '.claude', 'loop.mjs'), 'start', 'K-228', '--scope', 'scoped', '--build-key', 'custom-228'], { cwd: custom.tmpRepo, encoding: 'utf8', env: custom.envLive, windowsHide: true });
	assert.equal(rStart2.status, 0, rStart2.stdout + rStart2.stderr);
	const rProof2 = spawnSync(process.execPath, [path.join(custom.tmpRepo, '.claude', 'loop.mjs'), 'done', 'proof', '--evidence', 'proof verified ok'], { cwd: custom.tmpRepo, encoding: 'utf8', env: custom.envLive, windowsHide: true });
	assert.equal(rProof2.status, 0, rProof2.stdout + rProof2.stderr);

	const rows2 = fs.readFileSync(path.join(custom.gitDir, 'kit-events.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
	const s0Custom = rows2.find((e) => e.kind === 'build-stage' && e.stage === 'S0');
	const proofCustom = rows2.find((e) => e.kind === 'build-stage' && e.stage === 'proof');
	assert.equal(s0Custom.buildKey, 'custom-228');
	assert.equal(s0Custom.detail, 'loop start branch:feat-pipeline-custom');
	assert.equal(proofCustom.buildKey, 'custom-228');

	// Hook rows emit the branch slug (feat-pipeline-custom); reader merges them into custom-228 with zero split
	const baseMs2 = Date.parse(proofCustom.at);
	const plusMin2 = (m) => new Date(baseMs2 + m * 60000).toISOString();
	el.appendEvent(custom.gitDir, { kind: 'build-stage', buildKey: 'feat-pipeline-custom', stage: 'commit-msg', src: 'commit-msg', detail: 'pass', at: plusMin2(10) });
	el.appendEvent(custom.gitDir, { kind: 'build-stage', buildKey: 'custom-228', stage: 'build', src: 'lead', detail: 'loop done', at: plusMin2(40) });
	el.appendEvent(custom.gitDir, { kind: 'build-stage', buildKey: 'feat-pipeline-custom', stage: 'sweep', src: 'sweep', detail: 'pass', at: plusMin2(42) });
	el.appendEvent(custom.gitDir, { kind: 'build-stage', buildKey: 'feat-pipeline-custom', stage: 'sweep-outcome', src: 'sweep', detail: 'pass', at: plusMin2(45) });
	el.appendEvent(custom.gitDir, { kind: 'build-stage', buildKey: 'feat-pipeline-custom', stage: 'pre-push', src: 'pre-push', detail: 'pass', at: plusMin2(48) });
	el.appendEvent(custom.gitDir, { kind: 'build-stage', buildKey: 'custom-228', stage: 'ci', src: 'lead', detail: 'loop done', at: plusMin2(50) });

	const snap2 = sc.readStageScorecard(custom.gitDir);
	assert.equal(snap2.scorecardTab.history.length, 1, 'mismatched custom --build-key and branch hook rows must unify into 1 bucket');
	assert.equal(snap2.buildKey, 'custom-228');
	assert.equal(snap2.scorecardTab.stages[0].status, 'complete');
	assert.equal(snap2.scorecardTab.stages[1].status, 'complete');
	assert.equal(snap2.scorecardTab.stages[2].status, 'complete');
	assert.equal(snap2.scorecardTab.stages[2].pushes, 1);
	// Querying by either key resolves the unified bucket
	assert.equal(sc.readStageScorecard(custom.gitDir, { buildKey: 'feat-pipeline-custom' }).buildKey, 'custom-228');
});

// why: catches P2-F: refused pushes from project/.githooks/pre-push (detail:'fail:<stage>') must NOT count as real pushes or add push penalties
test('P2-F: failed pre-push rows (detail fail:<stage>) never count as pushes or add CI/Release/Build push penalties', async () => {
	const sc = await loadSc();
	const el = await import(pathToFileURL(EVENT_LOG).href);
	const c = commonDir();

	// Direct classifier checks for all pre-push snag stages
	for (const detail of ['fail:push-gate', 'fail:test-integrity', 'fail:memory-backstop', 'fail:recovery-rail', 'fail:verify-ci-parity', 'fail']) {
		const cls = sc.classifyBuildStageRow({ kind: 'build-stage', buildKey: 'b', stage: 'pre-push', src: 'pre-push', detail });
		assert.equal(cls.isPrePush, true);
		assert.equal(cls.isFailedPush, true, `${detail} must be marked isFailedPush`);
		assert.equal(cls.isPush, false, `${detail} must NOT be counted as a real push`);
	}
	const passCls = sc.classifyBuildStageRow({ kind: 'build-stage', buildKey: 'b', stage: 'pre-push', src: 'pre-push', detail: 'pass' });
	assert.equal(passCls.isPush, true);
	assert.equal(passCls.isFailedPush, false);

	// Full lifecycle with refused pushes in Build, Sweep, CI, and Release
	el.appendEvent(c, { kind: 'build-stage', buildKey: 'feat-fail-push', stage: 'S0', src: 'wave0', detail: 'loop start', at: '2026-12-26T09:00:00.000Z' });
	el.appendEvent(c, { kind: 'build-stage', buildKey: 'feat-fail-push', stage: 'pre-push', src: 'pre-push', detail: 'fail:push-gate', at: '2026-12-26T09:10:00.000Z' });
	el.appendEvent(c, { kind: 'build-stage', buildKey: 'feat-fail-push', stage: 'pre-push', src: 'pre-push', detail: 'fail:test-integrity', at: '2026-12-26T09:15:00.000Z' });
	el.appendEvent(c, { kind: 'build-stage', buildKey: 'feat-fail-push', stage: 'pre-push', src: 'pre-push', detail: 'pass', at: '2026-12-26T09:20:00.000Z' });
	el.appendEvent(c, { kind: 'build-stage', buildKey: 'feat-fail-push', stage: 'unit-close', src: 'unit', detail: 'close U1', at: '2026-12-26T09:30:00.000Z' });
	el.appendEvent(c, { kind: 'build-stage', buildKey: 'feat-fail-push', stage: 'unit-close', src: 'unit', detail: 'close U2', at: '2026-12-26T09:40:00.000Z' });
	el.appendEvent(c, { kind: 'build-stage', buildKey: 'feat-fail-push', stage: 'build', src: 'lead', detail: 'loop done', at: '2026-12-26T09:40:00.000Z' });

	// Refused push during active Sweep must not prematurely close Sweep or count as a push
	el.appendEvent(c, { kind: 'build-stage', buildKey: 'feat-fail-push', stage: 'sweep', src: 'sweep', detail: 'pass', at: '2026-12-26T09:42:00.000Z' });
	el.appendEvent(c, { kind: 'build-stage', buildKey: 'feat-fail-push', stage: 'pre-push', src: 'pre-push', detail: 'fail:push-gate', at: '2026-12-26T09:45:00.000Z' });
	const midSweepFailPush = sc.readStageScorecard(c);
	assert.equal(midSweepFailPush.scorecardTab.stages[1].status, 'active', 'refused push during Sweep must not close Sweep');
	assert.equal(midSweepFailPush.scorecardTab.stages[1].pushes, 0);
	assert.equal(midSweepFailPush.scorecardTab.stages[2].status, 'pending');
	el.appendEvent(c, { kind: 'build-stage', buildKey: 'feat-fail-push', stage: 'sweep-outcome', src: 'sweep', detail: 'pass', at: '2026-12-26T09:50:00.000Z' });

	// CI: 4 refused pushes + 2 real pushes -> pushes MUST be 2 (0 penalty, A+ score 100)
	el.appendEvent(c, { kind: 'build-stage', buildKey: 'feat-fail-push', stage: 'pr', src: 'lead', detail: 'loop done', at: '2026-12-26T09:51:00.000Z' });
	el.appendEvent(c, { kind: 'build-stage', buildKey: 'feat-fail-push', stage: 'pre-push', src: 'pre-push', detail: 'fail:push-gate', at: '2026-12-26T09:52:00.000Z' });
	el.appendEvent(c, { kind: 'build-stage', buildKey: 'feat-fail-push', stage: 'pre-push', src: 'pre-push', detail: 'fail:memory-backstop', at: '2026-12-26T09:53:00.000Z' });
	el.appendEvent(c, { kind: 'build-stage', buildKey: 'feat-fail-push', stage: 'pre-push', src: 'pre-push', detail: 'fail:recovery-rail', at: '2026-12-26T09:54:00.000Z' });
	el.appendEvent(c, { kind: 'build-stage', buildKey: 'feat-fail-push', stage: 'pre-push', src: 'pre-push', detail: 'fail:verify-ci-parity', at: '2026-12-26T09:55:00.000Z' });
	el.appendEvent(c, { kind: 'build-stage', buildKey: 'feat-fail-push', stage: 'pre-push', src: 'pre-push', detail: 'pass', at: '2026-12-26T09:56:00.000Z' });
	el.appendEvent(c, { kind: 'build-stage', buildKey: 'feat-fail-push', stage: 'pre-push', src: 'pre-push', detail: 'pass', at: '2026-12-26T09:58:00.000Z' });
	el.appendEvent(c, { kind: 'build-stage', buildKey: 'feat-fail-push', stage: 'ci', src: 'lead', detail: 'loop done', at: '2026-12-26T10:00:00.000Z' });

	// Release: 2 refused pushes + 1 real tag push -> pushes MUST be 1 (0 penalty, A+ score 100)
	el.appendEvent(c, { kind: 'build-stage', buildKey: 'feat-fail-push', stage: 'merge', src: 'lead', detail: 'loop done', at: '2026-12-26T10:01:00.000Z' });
	el.appendEvent(c, { kind: 'build-stage', buildKey: 'feat-fail-push', stage: 'pre-push', src: 'pre-push', detail: 'fail:push-gate', at: '2026-12-26T10:02:00.000Z' });
	el.appendEvent(c, { kind: 'build-stage', buildKey: 'feat-fail-push', stage: 'pre-push', src: 'pre-push', detail: 'fail:test-integrity', at: '2026-12-26T10:03:00.000Z' });
	el.appendEvent(c, { kind: 'build-stage', buildKey: 'feat-fail-push', stage: 'pre-push', src: 'pre-push', detail: 'pass', at: '2026-12-26T10:05:00.000Z' });
	el.appendEvent(c, { kind: 'build-stage', buildKey: 'feat-fail-push', stage: 'closeout', src: 'lead', detail: 'loop done', at: '2026-12-26T10:10:00.000Z' });

	const done = sc.readStageScorecard(c);
	assert.equal(done.complete, true);
	assert.equal(done.scorecardTab.stages[0].pushes, 1);
	assert.equal(done.scorecardTab.stages[0].score, 100);
	assert.equal(done.scorecardTab.stages[1].pushes, 0);
	assert.equal(done.scorecardTab.stages[2].pushes, 2, 'only passed CI pushes count');
	assert.equal(done.scorecardTab.stages[2].score, 100);
	assert.equal(done.scorecardTab.stages[2].grade, 'A+');
	assert.equal(done.scorecardTab.stages[3].pushes, 1, 'only passed Release pushes count');
	assert.equal(done.scorecardTab.stages[3].score, 100);
	assert.equal(done.scorecardTab.stages[3].grade, 'A+');
});

// why: catches P2-G wrap-up latch regressions (Fable R4 traces): mid-build sweep must yield Build 105m + Sweep 15m, and pre-loop-start push must not turn Build into 0m / CI 125m
test('P2-G: loop run wrap-up latch holds until build closes (mid-build sweep -> Build 105m, Sweep 15m; pre-loop-start push reopens Build)', async () => {
	const sc = await loadSc();
	const el = await import(pathToFileURL(EVENT_LOG).href);

	// Trace 1 (Fable R4): mid-build sweep during a loop run
	const c1 = commonDir();
	el.appendEvent(c1, { kind: 'build-stage', buildKey: 'feat-mid-sweep', stage: 'S0', src: 'wave0', detail: 'loop start', at: '2026-12-26T09:00:00.000Z' });
	el.appendEvent(c1, { kind: 'build-stage', buildKey: 'feat-mid-sweep', stage: 'sweep', src: 'sweep', detail: 'pass', at: '2026-12-26T09:10:00.000Z' });
	el.appendEvent(c1, { kind: 'build-stage', buildKey: 'feat-mid-sweep', stage: 'sweep-outcome', src: 'sweep', detail: 'pass', at: '2026-12-26T09:25:00.000Z' });
	el.appendEvent(c1, { kind: 'build-stage', buildKey: 'feat-mid-sweep', stage: 'design', src: 'lead', detail: 'loop done', at: '2026-12-26T09:40:00.000Z' });
	el.appendEvent(c1, { kind: 'build-stage', buildKey: 'feat-mid-sweep', stage: 'commit-msg', src: 'commit-msg', detail: 'pass', at: '2026-12-26T09:50:00.000Z' });
	el.appendEvent(c1, { kind: 'build-stage', buildKey: 'feat-mid-sweep', stage: 'pre-push', src: 'pre-push', detail: 'pass', at: '2026-12-26T09:55:00.000Z' });
	el.appendEvent(c1, { kind: 'build-stage', buildKey: 'feat-mid-sweep', stage: 'unit-close', src: 'unit', detail: 'close U1', at: '2026-12-26T10:20:00.000Z' });
	el.appendEvent(c1, { kind: 'build-stage', buildKey: 'feat-mid-sweep', stage: 'build', src: 'lead', detail: 'loop done', at: '2026-12-26T11:00:00.000Z' });

	const s1 = sc.readStageScorecard(c1);
	assert.equal(s1.scorecardTab.stages[0].stage, 'Build');
	assert.equal(s1.scorecardTab.stages[0].status, 'complete');
	assert.equal(s1.scorecardTab.stages[0].durMin, 105, 'mid-build sweep must preserve full 105m Build duration');
	assert.equal(s1.scorecardTab.stages[0].pushes, 1, 'draft push after mid-build sweep stays in Build');
	assert.equal(s1.scorecardTab.stages[1].stage, 'Sweep');
	assert.equal(s1.scorecardTab.stages[1].status, 'complete');
	assert.equal(s1.scorecardTab.stages[1].durMin, 15);
	assert.equal(s1.scorecardTab.stages[2].stage, 'CI');
	assert.equal(s1.scorecardTab.stages[2].status, 'pending');
	assert.equal(s1.scorecardTab.stages[2].durMin, 0);

	// Trace 2 (Fable R4): push at 08:55 before loop start at 09:00 must NOT latch Build 0m / CI 125m
	const c2 = commonDir();
	el.appendEvent(c2, { kind: 'build-stage', buildKey: 'feat-pre-start-push', stage: 'pre-push', src: 'pre-push', detail: 'pass', at: '2026-12-26T08:55:00.000Z' });
	el.appendEvent(c2, { kind: 'build-stage', buildKey: 'feat-pre-start-push', stage: 'S0', src: 'wave0', detail: 'loop start', at: '2026-12-26T09:00:00.000Z' });
	el.appendEvent(c2, { kind: 'build-stage', buildKey: 'feat-pre-start-push', stage: 'commit-msg', src: 'commit-msg', detail: 'pass', at: '2026-12-26T09:30:00.000Z' });
	el.appendEvent(c2, { kind: 'build-stage', buildKey: 'feat-pre-start-push', stage: 'unit-close', src: 'unit', detail: 'close U1', at: '2026-12-26T10:15:00.000Z' });
	el.appendEvent(c2, { kind: 'build-stage', buildKey: 'feat-pre-start-push', stage: 'build', src: 'lead', detail: 'loop done', at: '2026-12-26T11:00:00.000Z' });

	const s2 = sc.readStageScorecard(c2);
	assert.equal(s2.scorecardTab.stages[0].status, 'complete');
	assert.equal(s2.scorecardTab.stages[0].durMin, 120, 'loop start must reopen Build for full 120m (not 0m)');
	assert.ok(s2.scorecardTab.stages[2].durMin < 10, 'pre-loop-start push must not swallow 125m into CI');
});

// why: catches P2-H: trailing main/master/build rows must never hijack default selectedKey or pollute history[], while --build main remains queryable
test('P2-H: non-build keys (main, master, build) are excluded from default selection, history[], and default sync, but explicit --build main works', async () => {
	const sc = await loadSc();
	const el = await import(pathToFileURL(EVENT_LOG).href);
	const c = commonDir();

	assert.equal(sc.NON_BUILD_KEYS.has('main'), true);
	assert.equal(sc.NON_BUILD_KEYS.has('master'), true);
	assert.equal(sc.NON_BUILD_KEYS.has('build'), true);

	el.appendEvent(c, { kind: 'build-stage', buildKey: 'feat-v261-gate-hygiene', stage: 'commit-msg', src: 'commit-msg', detail: 'pass', at: '2026-12-27T03:32:38.000Z' });
	el.appendEvent(c, { kind: 'build-stage', buildKey: 'feat-v261-gate-hygiene', stage: 'sweep', src: 'sweep', detail: 'hold', at: '2026-12-27T04:47:26.000Z' });
	el.appendEvent(c, { kind: 'build-stage', buildKey: 'feat-v261-gate-hygiene', stage: 'sweep-outcome', src: 'sweep', detail: 'pass', at: '2026-12-27T05:14:13.000Z' });
	// Trailing rows on non-build branches (like the real main sweep hold + pre-push in kit-events.jsonl)
	el.appendEvent(c, { kind: 'build-stage', buildKey: 'main', stage: 'sweep', src: 'sweep', detail: 'hold', at: '2026-12-27T06:02:26.000Z' });
	el.appendEvent(c, { kind: 'build-stage', buildKey: 'master', stage: 'commit-msg', src: 'commit-msg', detail: 'pass', at: '2026-12-27T06:03:00.000Z' });
	el.appendEvent(c, { kind: 'build-stage', buildKey: 'build', stage: 'name-check', src: 'name-check', detail: 'branch:pass', at: '2026-12-27T06:04:00.000Z' });

	const defSnap = sc.readStageScorecard(c, { releaseBoundaries: false });
	assert.equal(defSnap.buildKey, 'feat-v261-gate-hygiene', 'trailing main/master/build rows must not hijack default selectedKey');
	assert.deepEqual(defSnap.scorecardTab.history.map((h) => h.buildKey), ['feat-v261-gate-hygiene']);

	// Default sync skips main/master/build
	const syncRes = sc.syncStageGradesFromBuildStages(c, { releaseBoundaries: false });
	assert.ok(syncRes.rows.every((r) => r.buildKey === 'feat-v261-gate-hygiene'));

	// Explicit query via API and CLI --build main still works
	const explicitMain = sc.readStageScorecard(c, { buildKey: 'main', releaseBoundaries: false });
	assert.equal(explicitMain.buildKey, 'main');
	assert.equal(explicitMain.scorecardTab.stages[1].status, 'active');

	const cliMain = spawnSync(process.execPath, [MOD, 'read', c, '--build', 'main'], { encoding: 'utf8', windowsHide: true });
	assert.equal(cliMain.status, 0, cliMain.stderr);
	assert.equal(JSON.parse(cliMain.stdout).buildKey, 'main');
});

// why: catches P1-C live emitter fixes: pre-push fallbacks (KIT_HOOK_PROJECT and kit-guard ../../../../../kit-tools) and refs/tags/* -> stage:tag + version buildKey
// Note: exercises real .githooks/pre-push and project/.githooks/pre-push (requires Batch 2 Owner-TTY patch 03-u4-owner-tty.patch applied; scripts/kit.mjs 6L is deferred to v2.7.1).
test('P1-C live emitters: pre-push fallbacks and refs/tags/* tag buildKey emit cleanly without scripts/kit.mjs', async () => {
	await loadSc();
	const bash = process.platform === 'win32' ? (() => {
		const r = spawnSync('git', ['--exec-path'], { encoding: 'utf8', windowsHide: true });
		let d = (r.stdout || '').trim();
		for (let i = 0; i < 4 && !fs.existsSync(path.join(d, 'bin', 'bash.exe')); i++) d = path.dirname(d);
		return path.join(d, 'bin', 'bash.exe');
	})() : 'bash';

	// Both .githooks/pre-push and project/.githooks/pre-push emit from shimmed kit-guard/*/run/*/.githooks paths
	const git = (cwd, ...args) => {
		const r = spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { cwd, encoding: 'utf8', windowsHide: true });
		assert.equal(r.status, 0, `git ${args.join(' ')}: ${r.stderr}`);
		return r.stdout.trim();
	};
	const repo = commonDir();
	const remote = commonDir();
	git(remote, 'init', '-q', '--bare', '-b', 'main');
	git(repo, 'init', '-q', '-b', 'feat/v262-live');
	fs.writeFileSync(path.join(repo, 'a.txt'), 'hello\n');
	git(repo, 'add', '.');
	git(repo, 'commit', '-qm', 'feat: initial');
	const headSha = git(repo, 'rev-parse', 'HEAD');
	git(repo, 'tag', '-a', 'v2.6.2', '-m', 'v2.6.2 - Live');
	const tagSha = git(repo, 'rev-parse', 'v2.6.2');

	// Set up shimmed kit-guard/<proj>/run/r1/.githooks/pre-push WITHOUT ../user/kit-tools beside it
	const fakeHome = commonDir();
	const toolsDir = path.join(fakeHome, 'kit-tools');
	fs.mkdirSync(toolsDir, { recursive: true });
	for (const f of ['event-log.mjs', 'memory-episodes.mjs', 'secret-patterns.mjs', 'contracts.mjs', 'model-table.mjs', 'lock-core.cjs', 'safe-spawn.cjs', 'tool-helpers.cjs', 'safe-read.mjs']) {
		const src = path.resolve('user/kit-tools', f);
		if (fs.existsSync(src)) fs.copyFileSync(src, path.join(toolsDir, f));
	}
	const runRoot = path.join(fakeHome, 'kit-guard', 'proj', 'run', 'r1');
	const hookDir = path.join(runRoot, '.githooks');
	const claudeDir = path.join(runRoot, '.claude');
	fs.mkdirSync(hookDir, { recursive: true });
	fs.cpSync(path.resolve('project/.claude'), claudeDir, { recursive: true });
	fs.copyFileSync(path.resolve('.githooks/pre-push'), path.join(hookDir, 'root-pre-push'));
	fs.copyFileSync(path.resolve('project/.githooks/pre-push'), path.join(hookDir, 'proj-pre-push'));

	const liveEnv = { ...process.env };
	for (const k of ['CI', 'GITHUB_ACTIONS', 'NODE_TEST_CONTEXT', 'KIT_NO_DASHBOARD', 'CLAUDE_CODE_SESSION_ID', 'ANTIGRAVITY_CONVERSATION_ID', 'GROK_SESSION_ID', 'AI_AGENT', 'CLAUDECODE', 'ANTIGRAVITY_AGENT', 'KIT_PUSH_APPROVED', 'KIT_OWNER_PUSH', 'KIT_CLAUDE_HOME']) {
		delete liveEnv[k];
	}

	// Fallback A: ../../../../../kit-tools/event-log.mjs (no KIT_HOOK_PROJECT set) on feature branch push
	const refBranch = `refs/heads/feat/v262-live ${headSha} refs/heads/feat/v262-live ${'0'.repeat(40)}\n`;
	const r1 = spawnSync(bash, [path.join(hookDir, 'root-pre-push'), 'origin', remote], { cwd: repo, input: refBranch, encoding: 'utf8', env: liveEnv, timeout: 30000, windowsHide: true });
	assert.equal(r1.status, 0, r1.stdout + r1.stderr);

	// Fallback B: remove fakeHome/kit-tools/event-log.mjs so ONLY $KIT_HOOK_PROJECT/user/kit-tools/event-log.mjs can resolve!
	fs.rmSync(path.join(toolsDir, 'event-log.mjs'));
	git(repo, 'checkout', '-q', '-b', 'main');
	const refTag = `refs/tags/v2.6.2 ${tagSha} refs/tags/v2.6.2 ${'0'.repeat(40)}\n`;
	const r2 = spawnSync(bash, [path.join(hookDir, 'proj-pre-push'), 'origin', remote], {
		cwd: repo,
		input: refTag,
		encoding: 'utf8',
		env: { ...liveEnv, KIT_HOOK_PROJECT: path.resolve('.').replace(/\\/g, '/') },
		timeout: 30000,
		windowsHide: true,
	});
	// R21 F1: unprotected tag push without owner-yes MUST be refused (status 1) and on_hook_exit MUST still emit stage:'tag' with buildKey:'v2.6.2' (not 'main')!
	assert.equal(r2.status, 1, `unprotected tag push must be refused: ${r2.stdout}${r2.stderr}`);

	// Also push tag through root-pre-push via KIT_HOOK_PROJECT fallback (passes on local bare remote) to verify pass tag row
	const r3 = spawnSync(bash, [path.join(hookDir, 'root-pre-push'), 'origin', remote], {
		cwd: repo,
		input: refTag,
		encoding: 'utf8',
		env: { ...liveEnv, KIT_HOOK_PROJECT: path.resolve('.').replace(/\\/g, '/') },
		timeout: 30000,
		windowsHide: true,
	});
	assert.equal(r3.status, 0, r3.stdout + r3.stderr);

	const evRows = fs.readFileSync(path.join(repo, '.git', 'kit-events.jsonl'), 'utf8').trim().split(/\r?\n/).map((l) => JSON.parse(l));
	const branchPush = evRows.find((e) => e.stage === 'pre-push' && e.buildKey === 'feat-v262-live' && e.detail === 'pass');
	const tagRows = evRows.filter((e) => e.stage === 'tag' && e.buildKey === 'v2.6.2' && e.src === 'pre-push');
	const tagPushPass = tagRows.find((e) => e.detail === 'pass');
	assert.ok(branchPush, `expected feat-v262-live pre-push pass row, got ${JSON.stringify(evRows)}`);
	assert.ok(tagRows.length >= 2, `expected both proj-pre-push and root-pre-push to emit v2.6.2 tag rows, got ${JSON.stringify(evRows)}`);
	assert.ok(tagPushPass, `expected v2.6.2 tag pass row (not main), got ${JSON.stringify(evRows)}`);
	assert.equal(evRows.some((e) => e.buildKey === 'main' && e.stage === 'tag'), false, 'tag push must never key under main');
});

// why: catches P1-C real-git Release boundary fallback, kit-push.log dedup against live pre-push rows, and symlink refusal on kit-push.log
test('P1-C fallback: real git merge/tag fallback completes Release, kit-push.log dedupes against live pre-push rows, and symlinked kit-push.log fails closed', async () => {
	const sc = await loadSc();
	const el = await import(pathToFileURL(EVENT_LOG).href);

	const git = (cwd, args, envExtra = {}) => {
		const r = spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { cwd, encoding: 'utf8', env: { ...process.env, ...envExtra }, windowsHide: true });
		assert.equal(r.status, 0, `git ${args.join(' ')}: ${r.stderr}`);
		return r.stdout.trim();
	};
	const repo = commonDir();
	git(repo, ['init', '-q', '-b', 'main']);
	fs.writeFileSync(path.join(repo, 'x.txt'), 'v1\n');
	git(repo, ['add', '.']);
	git(repo, ['commit', '-qm', 'feat: ship v2.6.2'], {
		GIT_AUTHOR_DATE: '2026-12-27T11:30:00Z',
		GIT_COMMITTER_DATE: '2026-12-27T11:30:00Z',
	});
	const mergeSha = git(repo, ['rev-parse', 'HEAD']);
	git(repo, ['tag', '-a', 'v2.6.2', '-m', 'v2.6.2'], {
		GIT_COMMITTER_DATE: '2026-12-27T11:40:00Z',
	});

	const gitDir = path.join(repo, '.git');
	el.appendEvent(gitDir, { kind: 'build-stage', buildKey: 'feat-v262-fallback', stage: 'commit-msg', src: 'commit-msg', detail: 'pass', at: '2026-12-27T09:00:00.000Z' });
	el.appendEvent(gitDir, { kind: 'build-stage', buildKey: 'feat-v262-fallback', stage: 'sweep', src: 'sweep', detail: 'pass', at: '2026-12-27T11:00:00.000Z' });
	el.appendEvent(gitDir, { kind: 'build-stage', buildKey: 'feat-v262-fallback', stage: 'sweep-outcome', src: 'sweep', detail: 'pass', at: '2026-12-27T11:10:00.000Z' });
	el.appendEvent(gitDir, { kind: 'build-stage', buildKey: 'feat-v262-fallback', stage: 'commit-msg', src: 'commit-msg', detail: 'pass', at: '2026-12-27T11:15:00.000Z' });
	// Live pre-push row AND matching kit-push.log row for same SHA 2s earlier -> must dedupe to 1 push (plus 1 push-log-only push = 2 total)
	const sha1 = '1'.repeat(40);
	const sha2 = '2'.repeat(40);
	el.appendEvent(gitDir, { kind: 'build-stage', buildKey: 'feat-v262-fallback', stage: 'pre-push', src: 'pre-push', head: sha1, detail: 'pass', at: '2026-12-27T11:20:02.000Z' });
	fs.writeFileSync(path.join(gitDir, 'kit-push.log'), [
		`2026-12-27T11:20:00.000Z auto refs/heads/feat/v262-fallback ${sha1}`,
		`2026-12-27T11:25:00.000Z auto refs/heads/feat/v262-fallback ${sha2}`,
		`2026-12-27T11:26:00.000Z auto refs/heads/feat/unrelated-old ${'3'.repeat(40)}`,
	].join('\n') + '\n');

	// Automatic real-git Release boundary fallback (no releaseBoundaries option passed!)
	const snap = sc.readStageScorecard(gitDir);
	assert.equal(snap.buildKey, 'feat-v262-fallback');
	assert.equal(snap.complete, true);
	assert.deepEqual(snap.scorecardTab.stages.map((s) => s.status), ['complete', 'complete', 'complete', 'complete']);
	assert.equal(snap.scorecardTab.stages[0].durMin, 120); // Build 09:00..11:00
	assert.equal(snap.scorecardTab.stages[1].durMin, 10);  // Sweep 11:00..11:10
	assert.equal(snap.scorecardTab.stages[2].durMin, 20);  // CI 11:10..11:30 (mergeAt)
	assert.equal(snap.scorecardTab.stages[2].pushes, 2, 'kit-push.log must dedupe sha1 against live pre-push row and include sha2');
	assert.equal(snap.scorecardTab.stages[3].durMin, 10);  // Release 11:30..11:40 (tagAt)
	assert.equal(snap.scorecardTab.stages[3].head, mergeSha);
	assert.equal(snap.scorecardTab.split.buildPct, 75);
	assert.equal(snap.scorecardTab.split.met, false);
	assert.deepEqual(snap.scorecardTab.history.map((h) => h.buildKey), ['feat-v262-fallback'], 'unrelated branch in kit-push.log must not create ghost bucket');

	// R10 F1: a later post-tag same-version hotfix branch must NOT inherit the earlier v2.6.2 tag release boundary.
	el.appendEvent(gitDir, { kind: 'build-stage', buildKey: 'fix-v262-post-tag', stage: 'commit-msg', src: 'commit-msg', detail: 'pass', at: '2026-12-28T09:00:00.000Z' });
	el.appendEvent(gitDir, { kind: 'build-stage', buildKey: 'fix-v262-post-tag', stage: 'commit-msg', src: 'commit-msg', detail: 'pass', at: '2026-12-28T10:00:00.000Z' });
	const postTagSnap = sc.readStageScorecard(gitDir, { buildKey: 'fix-v262-post-tag' });
	assert.equal(postTagSnap.scorecardTab.stages[0].status, 'active', 'post-tag hotfix branch must stay in Build, not inherit older tag');
	assert.equal(postTagSnap.scorecardTab.stages[3].status, 'pending', 'older tag must not latch Release on post-tag branch');

	// Symlinked kit-push.log must fail closed with exitCode 2 (never silently skipped)
	const symDir = commonDir();
	const target = path.join(symDir, 'target-dir');
	if (process.platform === 'win32') fs.mkdirSync(target);
	else fs.writeFileSync(target, 'secret');
	fs.symlinkSync(target, path.join(symDir, 'kit-push.log'), process.platform === 'win32' ? 'junction' : 'file');
	let err = null;
	try { sc.readStageScorecard(symDir); } catch (e) { err = e; }
	assert.ok(err && err.exitCode === 2 && err.hookFault === true, 'symlinked kit-push.log must fail closed');
});

// why: catches P1-C real-log regressions against actual v2.6.0 (feat-v260-open-rails) and v2.6.1 (feat-v261-gate-hygiene) event + push + merge/tag timelines
test('Real-log replay (v2.6.0 + v2.6.1): both sanitized real timelines reach complete:true across all 4 stages with calibrated CI/Sweep metrics', async () => {
	const sc = await loadSc();
	const el = await import(pathToFileURL(EVENT_LOG).href);
	const c = commonDir();

	// Sanitized real slice from working-methodology/.git/kit-events.jsonl: feat-v260-open-rails
	const v260Events = [
		{ buildKey: 'feat-v260-open-rails', stage: 'name-check', src: 'name-check', detail: 'message:fail', at: '2026-12-25T19:26:53.342Z' },
		{ buildKey: 'feat-v260-open-rails', stage: 'commit-msg', src: 'commit-msg', detail: 'pass', at: '2026-12-25T19:27:19.562Z' },
		{ buildKey: 'feat-v260-open-rails', stage: 'pre-push', src: 'pre-push', head: 'ce83079c882208a090db5ff1f4abcf9b7a279227', detail: 'fail:push-gate', at: '2026-12-25T21:09:07.209Z' },
		{ buildKey: 'feat-v260-open-rails', stage: 'pre-push', src: 'pre-push', head: 'ce83079c882208a090db5ff1f4abcf9b7a279227', detail: 'fail:push-gate', at: '2026-12-25T21:09:08.816Z' },
		{ buildKey: 'feat-v260-open-rails', stage: 'pre-push', src: 'pre-push', head: 'ce83079c882208a090db5ff1f4abcf9b7a279227', detail: 'fail:push-gate', at: '2026-12-25T21:09:10.498Z' },
		{ buildKey: 'feat-v260-open-rails', stage: 'pre-push', src: 'pre-push', head: 'ce83079c882208a090db5ff1f4abcf9b7a279227', detail: 'pass', at: '2026-12-25T21:09:13.041Z' },
		{ buildKey: 'feat-v260-open-rails', stage: 'sweep', src: 'sweep', detail: 'hold', at: '2026-12-25T22:20:51.500Z' },
		{ buildKey: 'feat-v260-open-rails', stage: 'sweep', src: 'sweep', detail: 'hold', at: '2026-12-25T22:33:58.621Z' },
		{ buildKey: 'feat-v260-open-rails', stage: 'sweep', src: 'sweep', detail: 'pass', at: '2026-12-25T23:00:28.564Z' },
		{ buildKey: 'feat-v260-open-rails', stage: 'sweep-outcome', src: 'sweep', detail: 'pass', at: '2026-12-25T23:31:45.239Z' },
		{ buildKey: 'feat-v260-open-rails', stage: 'commit-msg', src: 'commit-msg', detail: 'pass', at: '2026-12-25T23:50:44.375Z' },
		{ buildKey: 'feat-v260-open-rails', stage: 'unit-check', src: 'unit', head: '3c7fd19c8ce7ad9302e381d69150fa7a0136408a', detail: 'fail', at: '2026-12-25T23:52:32.075Z' },
		{ buildKey: 'feat-v260-open-rails', stage: 'commit-msg', src: 'commit-msg', detail: 'pass', at: '2026-12-26T00:05:37.257Z' },
		{ buildKey: 'feat-v260-open-rails', stage: 'unit-check', src: 'unit', head: 'cc7efdd7743e2ca1f3894c487663b46a16ced935', detail: 'fail', at: '2026-12-26T04:37:28.252Z' },
		{ buildKey: 'feat-v260-open-rails', stage: 'name-check', src: 'name-check', detail: 'branch:pass', at: '2026-12-26T04:44:00.465Z' },
	];

	// Sanitized real slice from working-methodology/.git/kit-events.jsonl: feat-v261-gate-hygiene (+ trailing main rows)
	const v261Events = [
		{ buildKey: 'feat-v261-gate-hygiene', stage: 'name-check', src: 'name-check', detail: 'message:pass', at: '2026-12-27T03:32:38.244Z' },
		{ buildKey: 'feat-v261-gate-hygiene', stage: 'commit-msg', src: 'commit-msg', detail: 'pass', at: '2026-12-27T03:32:38.683Z' },
		{ buildKey: 'feat-v261-gate-hygiene', stage: 'sweep', src: 'sweep', detail: 'hold', at: '2026-12-27T04:47:26.872Z' },
		{ buildKey: 'feat-v261-gate-hygiene', stage: 'sweep', src: 'sweep', detail: 'pass', at: '2026-12-27T04:54:18.280Z' },
		{ buildKey: 'feat-v261-gate-hygiene', stage: 'sweep-outcome', src: 'sweep', detail: 'pass', at: '2026-12-27T05:14:13.796Z' },
		{ buildKey: 'feat-v261-gate-hygiene', stage: 'commit-msg', src: 'commit-msg', detail: 'pass', at: '2026-12-27T05:17:15.657Z' },
		{ buildKey: 'feat-v261-gate-hygiene', stage: 'commit-msg', src: 'commit-msg', detail: 'pass', at: '2026-12-27T16:52:00.596Z' },
		{ buildKey: 'feat-v261-gate-hygiene', stage: 'name-check', src: 'name-check', detail: 'branch:pass', at: '2026-12-27T17:17:42.865Z' },
		{ buildKey: 'main', stage: 'sweep', src: 'sweep', detail: 'hold', at: '2026-12-26T06:02:26.873Z' },
		{ buildKey: 'main', stage: 'pre-push', src: 'pre-push', head: 'dc6c1f199ecee8158f8c63dccbc8982ec0399559', detail: 'pass', at: '2026-12-26T21:43:54.004Z' },
	];
	for (const r of [...v260Events, ...v261Events]) {
		el.appendEvent(c, { kind: 'build-stage', ...r });
	}

	// Sanitized real kit-push.log lines for v2.6.0 (8 pushes) and v2.6.1 (2 pushes)
	fs.writeFileSync(path.join(c, 'kit-push.log'), [
		'2026-12-26T00:54:39.430Z auto refs/heads/feat/v260-open-rails 851ae55600078cd00b1bcda29f86fe8ee2c6180e',
		'2026-12-26T00:56:16.365Z auto refs/heads/feat/v260-open-rails 851ae55600078cd00b1bcda29f86fe8ee2c6180e',
		'2026-12-26T01:19:26.177Z auto refs/heads/feat/v260-open-rails 07fd8dfd936b6ddf219a78b61ae682eb87eee753',
		'2026-12-26T01:29:37.640Z auto refs/heads/feat/v260-open-rails b0b6aabec139d6141db36caff869d645502c03f2',
		'2026-12-26T02:31:45.017Z auto refs/heads/feat/v260-open-rails 16a3c3ca93f9a3a456dc5abb380da039eb3fc861',
		'2026-12-26T02:38:33.698Z auto refs/heads/feat/v260-open-rails 19ab61d4d01515291e3be2441cbef43953bf52b3',
		'2026-12-26T02:57:21.828Z auto refs/heads/feat/v260-open-rails 189da5ead861db094cc8bde455a23792e925ab40',
		'2026-12-26T04:37:33.793Z auto refs/heads/feat/v260-open-rails cc7efdd7743e2ca1f3894c487663b46a16ced935',
		'2026-12-27T09:45:57.590Z auto refs/heads/feat/v261-gate-hygiene c72a63b4c877397d49ff864ede380a2c2949fea8',
		'2026-12-27T17:00:49.822Z auto refs/heads/feat/v261-gate-hygiene 57a5c68302b0b5535ade59baa5ab5f4517cda56f',
	].join('\n') + '\n');

	// Exact real squash-merge commit and annotated tag timestamps from working-methodology git history
	const releaseBoundaries = {
		'v2.6.0': {
			mergeAt: '2026-12-26T05:00:38.000Z',
			tagAt: '2026-12-26T05:07:34.000Z',
			head: 'dc6c1f199ecee8158f8c63dccbc8982ec0399559',
		},
		'v2.6.1': {
			mergeAt: '2026-12-27T17:35:36.000Z',
			tagAt: '2026-12-27T17:46:16.000Z',
			head: 'fd8b13a6b69086908684ab996c437623eb437971',
		},
	};

	// Default selection picks v2.6.1 (excluding main)
	const snap261 = sc.readStageScorecard(c, { releaseBoundaries });
	assert.equal(snap261.buildKey, 'feat-v261-gate-hygiene');
	assert.equal(snap261.complete, true, 'v2.6.1 must reach complete:true across all 4 stages');
	assert.deepEqual(snap261.scorecardTab.stages.map((s) => s.status), ['complete', 'complete', 'complete', 'complete']);
	assert.notEqual(snap261.scorecardTab.split.met, null, 'v2.6.1 split.met must be non-null');
	assert.equal(snap261.scorecardTab.split.met, false);
	assert.equal(snap261.scorecardTab.stages[2].pushes, 2);
	assert.ok(snap261.scorecardTab.stages[1].durMin > 25 && snap261.scorecardTab.stages[1].durMin < 29);
	assert.ok(snap261.scorecardTab.stages[3].durMin > 9 && snap261.scorecardTab.stages[3].durMin < 12);
	assert.deepEqual(snap261.scorecardTab.history.map((h) => h.buildKey), ['feat-v261-gate-hygiene', 'feat-v260-open-rails']);

	// v2.6.0 calibration verification: all 4 stages complete, Sweep ~71m, CI ~329m / 7-8 pushes, split.met non-null
	const snap260 = sc.readStageScorecard(c, { buildKey: 'feat-v260-open-rails', releaseBoundaries });
	assert.equal(snap260.buildKey, 'feat-v260-open-rails');
	assert.equal(snap260.complete, true, 'v2.6.0 must reach complete:true across all 4 stages');
	assert.deepEqual(snap260.scorecardTab.stages.map((s) => s.status), ['complete', 'complete', 'complete', 'complete']);
	assert.notEqual(snap260.scorecardTab.split.met, null, 'v2.6.0 split.met must be non-null');
	assert.equal(snap260.scorecardTab.split.met, false);
	const [b260, sw260, ci260, rel260] = snap260.scorecardTab.stages;
	assert.ok(b260.durMin >= 173 && b260.durMin <= 175, `v2.6.0 Build expected ~174m, got ${b260.durMin}`);
	assert.equal(b260.pushes, 1, 'v2.6.0 had 1 passed pre-sweep push (3 fail:push-gate ignored)');
	assert.ok(sw260.durMin >= 70 && sw260.durMin <= 72, `v2.6.0 Sweep expected ~71m, got ${sw260.durMin}`);
	assert.ok(ci260.durMin >= 328 && ci260.durMin <= 330, `v2.6.0 CI expected ~329m, got ${ci260.durMin}`);
	assert.ok(ci260.pushes >= 7 && ci260.pushes <= 8, `v2.6.0 CI pushes expected 7-8, got ${ci260.pushes}`);
	assert.ok(rel260.durMin >= 6 && rel260.durMin <= 8, `v2.6.0 Release expected ~6.9m, got ${rel260.durMin}`);
});

// why: catches FORBIDDEN_BUILD_KEYS / prototype pollution / traversal buildKeys slipping into stage-grade rows or CLI grade/flag faults
test('FORBIDDEN_BUILD_KEYS and traversal buildKeys are rejected fail-closed and CLI grade returns deterministic output', async () => {
	const sc = await loadSc();
	for (const badKey of ['.', '..', '__proto__', 'constructor', 'prototype', 'a..b', '-lead']) {
		assert.throws(
			() => sc.buildStageGradeEvent({ buildKey: badKey, stage: 'Build', durMin: 10, files: 1, units: 1, pushes: 0 }),
			/stage-grade event refused/,
			`buildStageGradeEvent must reject ${badKey}`,
		);
	}
	assert.equal(sc.normalizeBuildKey('__proto__', 'fallback'), 'fallback');
	assert.equal(sc.normalizeBuildKey('..', 'fallback'), 'fallback');

	const cliGrade = spawnSync(process.execPath, [MOD, 'grade', JSON.stringify({ stage: 'CI', durMin: 30, files: 10, units: 2, pushes: 2 })], { encoding: 'utf8', windowsHide: true });
	assert.equal(cliGrade.status, 0, cliGrade.stderr);
	const parsed = JSON.parse(cliGrade.stdout);
	assert.equal(parsed.grade, 'A+');
	assert.equal(parsed.score, 100);

	const cliBad = spawnSync(process.execPath, [MOD, 'unknown-verb'], { encoding: 'utf8', windowsHide: true });
	assert.equal(cliBad.status, 2);
});

// why: catches #228 closeoutCue stage:'release' src:'closeout-cue' event failing to close the Release phase in stage-scorecard.mjs
test('closeoutCue stage release event closes Release phase and unifies with branch-slug buildKey', async () => {
	const sc = await loadSc();
	const el = eventLog;
	const c = commonDir();

	el.appendEvent(c, { kind: 'build-stage', buildKey: 'feat-v272-demo', stage: 'S0', src: 'wave0', detail: 'loop start', at: '2026-12-30T10:00:00.000Z' });
	el.appendEvent(c, { kind: 'build-stage', buildKey: 'feat-v272-demo', stage: 'build', src: 'lead', detail: 'loop done', at: '2026-12-30T11:20:00.000Z' });
	el.appendEvent(c, { kind: 'build-stage', buildKey: 'feat-v272-demo', stage: 'sweep', src: 'sweep', detail: 'pass', at: '2026-12-30T11:25:00.000Z' });
	el.appendEvent(c, { kind: 'build-stage', buildKey: 'feat-v272-demo', stage: 'sweep-outcome', src: 'sweep', detail: 'pass', at: '2026-12-30T11:30:00.000Z' });
	el.appendEvent(c, { kind: 'build-stage', buildKey: 'feat-v272-demo', stage: 'ci', src: 'lead', detail: 'loop done', at: '2026-12-30T11:35:00.000Z' });
	el.appendEvent(c, { kind: 'build-stage', schemaVersion: 1, stream: 'scorecard', buildKey: 'v2.7.2', stage: 'release', src: 'closeout-cue', detail: 'release tag v2.7.2', at: '2026-12-30T11:40:00.000Z' });

	const cls = sc.classifyBuildStageRow({ kind: 'build-stage', stage: 'release', src: 'closeout-cue', detail: 'release tag v2.7.2' });
	assert.equal(cls.phase, 'Release');
	assert.equal(cls.closesPhase, true, 'closeout-cue stage:release must close the Release phase');

	const snap = sc.readStageScorecard(c, { releaseBoundaries: false });
	assert.equal(snap.buildKey, 'feat-v272-demo');
	assert.equal(snap.complete, true);
	assert.deepEqual(snap.scorecardTab.stages.map((s) => s.status), ['complete', 'complete', 'complete', 'complete']);
	assert.equal(snap.scorecardTab.stages[3].durMin, 5);
	assert.equal(snap.scorecardTab.split.buildPct, 80);
	assert.equal(snap.scorecardTab.split.wrapUpPct, 20);
	assert.equal(snap.scorecardTab.split.met, true);
});
