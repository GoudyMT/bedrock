// Intake #229-C1 (RUNS-LEDGER): auto-append runs.jsonl at closeout, elapsedMs + firstPassPct within 512 B,
// build-scoped live events, merge-gate sweep binding parity, and deterministic Pure-Node KPI equations.
import { test } from './harness.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import kitTemp from '../project/.claude/kit-temp.cjs';
import {
	DEFAULT_COST_CAP_USD,
	KPI_EQUATIONS,
	computeElapsedMs,
	computeFirstPassPct,
	computeKpis,
	computeTotals,
	deriveStageMetrics,
	normalizeBuildKey,
	recordBuildRun,
} from '../user/kit-tools/build-totals.mjs';
import { ROW_MAX_BYTES, readLedger, validateLedgerRow } from '../user/kit-tools/ledger.mjs';
import { RECORD_PATHS as CLOSEOUT_RECORD_PATHS } from '../user/kit-tools/closeout.mjs';
import { AFTER_SWEEP, RECORD_PATHS as GATE_RECORD_PATHS, bindKey, sweepBindFaults } from '../user/kit-tools/merge-gate.mjs';

kitTemp.sessionRoot();
const SRC = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const CLOSEOUT = path.join(SRC, 'user', 'kit-tools', 'closeout.mjs');
const TOTALS = path.join(SRC, 'user', 'kit-tools', 'build-totals.mjs');
const T0 = '2026-12-26T10:00:00.000Z';
const T1 = '2026-12-26T10:12:30.500Z';

const git = (cwd, ...args) => {
	const r = spawnSync('git', ['-c', 'core.hooksPath=/dev/null', '-c', 'user.name=T', '-c', 'user.email=t@example.com', '-c', 'commit.gpgsign=false', ...args], { cwd, encoding: 'utf8', windowsHide: true });
	assert.equal(r.status, 0, `git ${args.join(' ')}: ${r.stderr}`);
	return r.stdout.trim();
};
const write = (root, rel, text) => {
	fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
	fs.writeFileSync(path.join(root, rel), text, 'utf8');
};
const jsonl = (rows) => `${rows.map((r) => JSON.stringify(r)).join('\n')}\n`;

function makeFixtureRepo(ver = '2.6.2') {
	const root = kitTemp.makeTemp('runs-ledger-repo-');
	git(root, 'init', '-q', '-b', 'main');
	write(root, 'VERSION', `${ver}\n`);
	write(root, 'docs/ledger/runs.jsonl', '');
	write(root, 'docs/builds/' + ver + '.json', JSON.stringify({ version: ver, buildTitle: 'Runs Ledger Piping' }) + '\n');
	git(root, 'add', '-A');
	git(root, 'commit', '-q', '-m', 'init');
	return root;
}

// why: catches elapsedMs counting build-stage rows (EVT-0434) or firstPassPct fabricating zeros on live unit-close rows
test('C1 computeElapsedMs excludes build-stage rows and computeFirstPassPct stays honest when unmeasured', () => {
	assert.equal(computeElapsedMs([]), null);
	assert.equal(computeElapsedMs([{ kind: 'spawn', at: T0 }]), null);
	// build-stage rows are excluded so adding them never alters computeTotals output (EVT-0434).
	assert.equal(computeElapsedMs([
		{ kind: 'unit-close', unit: 'U1', at: T0 },
		{ kind: 'build-stage', buildKey: 'v262', stage: 'S0', detail: 'armed', at: T1 },
	]), null);
	assert.equal(computeElapsedMs([{ kind: 'spawn', at: T0 }, { kind: 'unit-close', unit: 'U1', base: 'a', head: 'b', testIntegrity: 0, unitCheck: 0, at: T1 }]), 750500);
	assert.equal(computeElapsedMs([], 1234.6), 1235);
	assert.throws(() => computeElapsedMs([], -1), /non-negative/);

	// Real live unit-close rows (flow-check.mjs:556) have no firstPass/attempts -> honest null (unmeasured).
	const liveClose = [{ kind: 'unit-close', unit: 'U1', base: 'a', head: 'b', testIntegrity: 0, unitCheck: 0, at: T1 }];
	assert.equal(computeFirstPassPct([]), null);
	assert.equal(computeFirstPassPct(liveClose), null);
	assert.equal(computeFirstPassPct([{ kind: 'spawn', firstPassPct: 80 }, { kind: 'handback', firstPassPct: 100 }]), 90);
	assert.equal(computeFirstPassPct(liveClose, { repPct: 12.5 }), 87.5);
	assert.equal(computeFirstPassPct([], { explicitPct: 92.345 }), 92.35);
	assert.throws(() => computeFirstPassPct([], { explicitPct: 101 }), /0\.\.100/);
});

// why: catches build-stage-only live builds dropping elapsedMs/cleanRun or splitting paired build-name and branch keys
test('C1 deriveStageMetrics and normalizeBuildKey handle stage-only live builds and paired build-name/branch keys', () => {
	assert.equal(normalizeBuildKey('V260-OPEN-RAILS'), 'v260-open-rails');
	assert.equal(normalizeBuildKey('feat-v260-open-rails'), 'v260-open-rails');
	assert.equal(normalizeBuildKey('fix-v242-foundation-first'), normalizeBuildKey('V242-FOUNDATION-FIRST'));
	assert.equal(normalizeBuildKey('chore/foo_bar'), 'foo-bar');
	assert.equal(normalizeBuildKey('build'), 'build');
	assert.equal(normalizeBuildKey('feat-'), 'feat');

	// Clean stage-only build with passing sweep-outcome recovers from earlier hook/unit-check fails.
	const cleanStages = deriveStageMetrics([
		{ kind: 'build-stage', buildKey: 'V260-OPEN-RAILS', stage: 'S0', detail: 'wave0 ensure', at: T0 },
		{ kind: 'build-stage', buildKey: 'feat-v260-open-rails', stage: 'name-check', detail: 'message:fail', at: '2026-12-26T10:02:00.000Z' },
		{ kind: 'build-stage', buildKey: 'feat-v260-open-rails', stage: 'sweep', detail: 'hold', at: '2026-12-26T10:05:00.000Z' },
		{ kind: 'build-stage', buildKey: 'feat-v260-open-rails', stage: 'sweep', detail: 'pass', at: '2026-12-26T10:08:00.000Z' },
		{ kind: 'build-stage', buildKey: 'feat-v260-open-rails', stage: 'sweep-outcome', detail: 'pass', at: '2026-12-26T10:10:00.000Z' },
		{ kind: 'build-stage', buildKey: 'feat-v260-open-rails', stage: 'name-check', detail: 'branch:pass', at: T1 },
	]);
	assert.equal(cleanStages.elapsedMs, 750500);
	assert.equal(cleanStages.cleanRun, true);

	// Terminal sweep-outcome hold/fail, unresolved stage fail, error/rework, or contract fault sets cleanRun=false.
	assert.equal(deriveStageMetrics([
		{ kind: 'build-stage', buildKey: 'v262', stage: 'S0', detail: 'armed', at: T0 },
		{ kind: 'build-stage', buildKey: 'v262', stage: 'sweep-outcome', detail: 'hold', at: T1 },
	]).cleanRun, false);
	assert.equal(deriveStageMetrics([
		{ kind: 'build-stage', buildKey: 'v262', stage: 'S0', detail: 'armed', at: T0 },
		{ kind: 'build-stage', buildKey: 'v262', stage: 'S1', detail: 'fail', at: T1 },
	]).cleanRun, false);
	assert.equal(deriveStageMetrics([
		{ kind: 'build-stage', buildKey: 'v262', stage: 'S0', detail: 'armed', at: T0 },
		{ kind: 'build-stage', buildKey: 'v262', stage: 'S2', detail: 'error', at: T1 },
	]).cleanRun, false);
	assert.equal(deriveStageMetrics([
		{ kind: 'build-stage', buildKey: 'v262', stage: 'S0', detail: 'armed', at: T0 },
		{ kind: 'contract', at: T1 },
	]).cleanRun, false);
	assert.equal(deriveStageMetrics([
		{ kind: 'build-stage', buildKey: 'v262', stage: 'S0', detail: 'armed', at: T0 },
		{ kind: 'build-stage', buildKey: 'v262', stage: 'S6', detail: 'done', at: T0 },
	]).elapsedMs, null);

	// Paired build-name (V260-OPEN-RAILS) + branch slug (feat-v260-open-rails) match as one build in both directions.
	const pairedLog = [
		{ kind: 'build-stage', buildKey: 'V252-SPEED-HYGIENE', stage: 'S0', detail: 'wave0 ensure', at: '2026-12-25T10:00:00.000Z' },
		{ kind: 'build-stage', buildKey: 'V260-OPEN-RAILS', stage: 'S0', detail: 'wave0 ensure', at: T0 },
		{ kind: 'build-stage', buildKey: 'feat-v260-open-rails', stage: 'commit-msg', detail: 'pass', at: '2026-12-26T10:05:00.000Z' },
		{ kind: 'build-stage', buildKey: 'build', stage: 'name-check', detail: 'branch:fail', at: '2026-12-26T10:06:00.000Z' },
		{ kind: 'build-stage', buildKey: 'feat-v260-open-rails', stage: 'sweep-outcome', detail: 'pass', at: T1 },
		{ kind: 'build-stage', buildKey: 'main', stage: 'pre-push', detail: 'pass', at: '2026-12-26T12:00:00.000Z' },
	];
	const rName = makeFixtureRepo('2.6.0');
	fs.writeFileSync(path.join(rName, '.git', 'kit-events.jsonl'), jsonl(pairedLog));
	const byName = recordBuildRun({ root: rName, buildKey: 'V260-OPEN-RAILS' });
	const rBranch = makeFixtureRepo('2.6.0');
	fs.writeFileSync(path.join(rBranch, '.git', 'kit-events.jsonl'), jsonl(pairedLog));
	const byBranch = recordBuildRun({ root: rBranch, buildKey: 'feat-v260-open-rails' });
	assert.equal(byName.row.elapsedMs, 750500);
	assert.equal(byBranch.row.elapsedMs, 750500);
	assert.equal(byName.row.cleanRun, true);
	assert.equal(byBranch.row.cleanRun, true);
	assert.equal(byName.kpis.cost.status, 'unmeasured');
	assert.equal(byBranch.kpis.cost.status, 'unmeasured');
});

// why: catches KPI equations drifting from Pure-Node math, accepting negative costs, or mishandling exp===null drift
test('C1 computeKpis and KPI_EQUATIONS evaluate Accuracy, Time, Cost, and Drift deterministically', () => {
	assert.deepEqual(Object.keys(KPI_EQUATIONS).sort(), ['accuracy', 'cost', 'drift', 'time']);
	assert.equal(DEFAULT_COST_CAP_USD, 35);

	const empty = computeKpis(null);
	for (const k of ['accuracy', 'time', 'cost', 'drift']) {
		assert.equal(empty[k].value, null);
		assert.equal(empty[k].status, 'unmeasured');
	}
	const nullOpts = computeKpis({ cleanRun: true, elapsedMs: 1000 }, null);
	assert.equal(nullOpts.time.value, 1000);
	assert.equal(nullOpts.cost.status, 'unmeasured');

	const good = computeKpis({
		cleanRun: true, streak: 4, firstPassPct: 95, repPct: 5, contractFaults: 0,
		elapsedMs: 600000, apiUsd: 4.5, subEqUsd: 10.5, exp: 0,
	}, { budgetMs: 900000 });
	assert.equal(good.accuracy.value, 95);
	assert.equal(good.accuracy.status, 'good');
	assert.equal(good.time.value, 600000);
	assert.equal(good.time.vsPlanPct, 66.67);
	assert.equal(good.time.status, 'good');
	assert.equal(good.cost.value, 15);
	assert.equal(good.cost.capPct, 42.86);
	assert.equal(good.cost.status, 'good');
	assert.equal(good.drift.value, 0);
	assert.equal(good.drift.status, 'good');

	const crit = computeKpis({
		cleanRun: false, streak: 0, firstPassPct: 60, contractFaults: 1,
		elapsedMs: 1200000, apiUsd: 20, subEqUsd: 20, exp: 2,
	}, { budgetMs: 900000, driftFindings: 2, driftAsks: 1 });
	assert.equal(crit.accuracy.status, 'critical');
	assert.equal(crit.time.status, 'critical');
	assert.equal(crit.cost.value, 40);
	assert.equal(crit.cost.status, 'critical');
	assert.equal(crit.drift.value, 5);
	assert.equal(crit.drift.status, 'critical');

	// Negative apiUsd/subEqUsd treated as unmeasured; exp===null falls back to findings+asks when >0 else unmeasured.
	const negCost = computeKpis({ cleanRun: true, apiUsd: -5, subEqUsd: -2, exp: null }, { driftFindings: 1, driftAsks: 1 });
	assert.equal(negCost.cost.value, null);
	assert.equal(negCost.cost.status, 'unmeasured');
	assert.equal(negCost.drift.value, 2);
	assert.equal(negCost.drift.status, 'watch');
});

// why: catches runs.jsonl exceeding ROW_MAX_BYTES when all metrics including elapsedMs and firstPassPct are populated
test('C1 computeTotals trims non-KPI telemetry to stay within 512 B while keeping all KPI_EQUATIONS fields', () => {
	const events = [
		{ kind: 'spawn', at: T0, evRef: 'evt-20261226-full', auth: 'subscription', apiUsd: 12.34, subEqUsd: 18.91, tokTurn: 45678, callTurn: 19, shChars: 8192, subHitPct: 91.5, subCwTok: 180000, repPct: 8, singleFamilyRoots: 2, redRejectedFp: 1 },
		{ kind: 'hook', at: T0, evRef: 'evt-20261226-full', ms: 14.5 },
		{ kind: 'ctx-knee', at: T0, evRef: 'evt-20261226-full', pct: 78 },
		{ kind: 'phase-handoff', at: T1, evRef: 'evt-20261226-full' },
		{ kind: 'unit-close', at: T1, evRef: 'evt-20261226-full', unit: 'U1', base: 'a', head: 'b', testIntegrity: 0, unitCheck: 0, repN: 2, repUsd: 1.75 },
	];
	const row = computeTotals({
		events,
		drift: { addedLines: 12345, deletedLines: 6789, codeAdded: 8000, testAdded: 4345, expandedCount: 0, driftClean: true },
		build: 'Runs Ledger Piping Full',
		ver: '2.6.2',
		evRef: 'evt-20261226-full',
		ts: T1,
		priorStreak: 9,
		l4: 1,
	});
	const bytes = Buffer.byteLength(JSON.stringify(row));
	assert.ok(bytes <= ROW_MAX_BYTES, `row exceeded 512 B: ${bytes}`);
	assert.equal(row.elapsedMs, 750500);
	assert.equal(row.firstPassPct, 92);
	assert.equal(row.apiUsd, 12.34);
	assert.equal(row.subEqUsd, 18.91);
	assert.deepEqual(validateLedgerRow('runs', row).errors, []);
});

// why: catches ledger.mjs accepting negative elapsedMs, apiUsd, subEqUsd, or out-of-range firstPassPct
test('C1 ledger.mjs validates elapsedMs, firstPassPct, apiUsd, and subEqUsd bounds while preserving legacy runs rows', () => {
	const base = { ver: '2.6.2', build: 'B1', ts: T0, evRef: 'EVT-1', cleanRun: true };
	assert.equal(validateLedgerRow('runs', base).ok, true);
	assert.equal(validateLedgerRow('runs', { ...base, elapsedMs: 0, firstPassPct: 100, apiUsd: 0, subEqUsd: 0 }).ok, true);
	assert.equal(validateLedgerRow('runs', { ...base, elapsedMs: null, firstPassPct: null }).ok, true);
	assert.equal(validateLedgerRow('runs', { ...base, elapsedMs: -5 }).ok, false);
	assert.equal(validateLedgerRow('runs', { ...base, firstPassPct: -0.1 }).ok, false);
	assert.equal(validateLedgerRow('runs', { ...base, firstPassPct: 100.1 }).ok, false);
	assert.equal(validateLedgerRow('runs', { ...base, apiUsd: -0.01 }).ok, false);
	assert.equal(validateLedgerRow('runs', { ...base, subEqUsd: -1 }).ok, false);
});

// why: catches untagged live events from prior builds poisoning elapsedMs/cleanRun, or missing buildKey scoping on cold-start 0 B ledger
test('C1 recordBuildRun and closeout.mjs record scope via --since, prior ts, and --build-key with live build-stage shapes', () => {
	const root = makeFixtureRepo('2.6.2');
	const eventsPath = path.join(root, '.git', 'kit-events.jsonl');
	// Real live event shapes: NO evRef field; build-stage rows carry buildKey (board.mjs:262-269).
	fs.writeFileSync(eventsPath, jsonl([
		// Old build 20+ days earlier (v260) on cold-start 0 B runs.jsonl.
		{ kind: 'build-stage', buildKey: 'v260', stage: 'S0', detail: 'armed', at: '2026-12-01T09:00:00.000Z' },
		{ kind: 'spawn', role: 'builder', unit: 'U1', apiUsd: 9.0, at: '2026-12-01T09:01:00.000Z' },
		{ kind: 'fence-expand', unit: 'U1', file: 'old.mjs', at: '2026-12-01T09:05:00.000Z' },
		{ kind: 'unit-close', unit: 'U1', base: 'a0', head: 'b0', testIntegrity: 0, unitCheck: 0, at: '2026-12-01T09:10:00.000Z' },
		// Current build (v262): build-stage S0/S6 + untagged live spawn/unit-close (no apiUsd/subEqUsd).
		{ kind: 'build-stage', buildKey: 'v262', stage: 'S0', detail: 'armed', at: '2026-12-26T10:00:00.000Z' },
		{ kind: 'spawn', role: 'builder', unit: 'U2', at: '2026-12-26T10:01:00.000Z' },
		{ kind: 'unit-close', unit: 'U2', base: 'b0', head: 'c0', testIntegrity: 0, unitCheck: 0, at: '2026-12-26T10:06:00.000Z' },
		{ kind: 'build-stage', buildKey: 'v262', stage: 'S6', detail: 'done', at: '2026-12-26T10:07:00.000Z' },
		// Later build (v263) must not leak into v262.
		{ kind: 'build-stage', buildKey: 'v263', stage: 'S0', detail: 'armed', at: '2026-12-26T12:00:00.000Z' },
		{ kind: 'spawn', role: 'builder', unit: 'U3', apiUsd: 4.0, at: '2026-12-26T12:01:00.000Z' },
		{ kind: 'unit-close', unit: 'U3', base: 'c0', head: 'd0', testIntegrity: 0, unitCheck: 0, at: '2026-12-26T12:05:00.000Z' },
	]));

	// Cold-start 0 B runs.jsonl with --build-key v262 scopes out both Dec-01 v260 and later v263, and keeps unmeasured cost null.
	const rec1 = spawnSync(process.execPath, [CLOSEOUT, 'record', '--root', root, '--build-key', 'v262', '--json'], { cwd: root, encoding: 'utf8', windowsHide: true });
	assert.equal(rec1.status, 0, rec1.stderr);
	const out1 = JSON.parse(rec1.stdout);
	assert.equal(out1.appended, true);
	assert.equal(out1.row.elapsedMs, 420000);
	assert.equal(out1.row.cleanRun, true);
	assert.equal(out1.row.exp, 0);
	assert.equal(out1.row.apiUsd ?? null, null);
	assert.equal(out1.row.subEqUsd ?? null, null);
	assert.equal(out1.kpis.cost.value, null);
	assert.equal(out1.kpis.cost.status, 'unmeasured');
	assert.equal(out1.row.firstPassPct, undefined);
	assert.equal(out1.kpis.accuracy.status, 'unmeasured');

	// Next build (2.6.3) with NO --since/--build-key auto-derives floor from prior runs.jsonl row's ts (10:07:00Z).
	const rec2 = spawnSync(process.execPath, [CLOSEOUT, 'record', '--root', root, '--ver', '2.6.3', '--json'], { cwd: root, encoding: 'utf8', windowsHide: true });
	assert.equal(rec2.status, 0, rec2.stderr);
	const out2 = JSON.parse(rec2.stdout);
	assert.equal(out2.appended, true);
	assert.equal(out2.row.elapsedMs, 300000);
	assert.equal(out2.row.cleanRun, true);
	assert.equal(out2.row.streak, 2);
	assert.equal(out2.row.apiUsd, 4);
	assert.equal(out2.row.subEqUsd ?? null, null);
	assert.equal(out2.kpis.cost.value, 4);
	assert.equal(out2.kpis.cost.status, 'good');

	// --base <validRef> happy path scopes events after base commit timestamp and measures real git diff drift.
	const baseRepo = makeFixtureRepo('2.6.2');
	write(baseRepo, 'src.mjs', 'export const a = 1;\n');
	git(baseRepo, 'add', 'src.mjs');
	git(baseRepo, 'commit', '-q', '-m', 'base point');
	const baseSha = git(baseRepo, 'rev-parse', 'HEAD');
	const baseCommitIso = git(baseRepo, 'show', '-s', '--format=%cI', baseSha);
	const baseMs = Date.parse(baseCommitIso);
	write(baseRepo, 'src.mjs', 'export const a = 1;\nexport const b = 2;\n');
	git(baseRepo, 'add', 'src.mjs');
	git(baseRepo, 'commit', '-q', '-m', 'post-base change');
	fs.writeFileSync(path.join(baseRepo, '.git', 'kit-events.jsonl'), jsonl([
		{ kind: 'spawn', role: 'builder', unit: 'U0', apiUsd: 99, at: new Date(baseMs - 3600000).toISOString() },
		{ kind: 'spawn', role: 'builder', unit: 'U1', apiUsd: 2.5, at: new Date(baseMs + 5000).toISOString() },
		{ kind: 'unit-close', unit: 'U1', base: baseSha, head: 'HEAD', testIntegrity: 0, unitCheck: 0, at: new Date(baseMs + 65000).toISOString() },
	]));
	const baseRec = spawnSync(process.execPath, [CLOSEOUT, 'record', '--root', baseRepo, '--base', baseSha, '--json'], { cwd: baseRepo, encoding: 'utf8', windowsHide: true });
	assert.equal(baseRec.status, 0, baseRec.stderr);
	const baseOut = JSON.parse(baseRec.stdout);
	assert.equal(baseOut.appended, true);
	assert.equal(baseOut.row.elapsedMs, 60000);
	assert.equal(baseOut.row.apiUsd, 2.5);
	assert.equal(baseOut.row.add, 1);
	assert.equal(baseOut.row.exp, 0);
	assert.equal(baseOut.row.cleanRun, true);
	// Repeating the same --base command is idempotent (duplicate: true).
	const baseDup = spawnSync(process.execPath, [CLOSEOUT, 'record', '--root', baseRepo, '--base', baseSha, '--json'], { cwd: baseRepo, encoding: 'utf8', windowsHide: true });
	assert.equal(baseDup.status, 0, baseDup.stderr);
	assert.equal(JSON.parse(baseDup.stdout).duplicate, true);
});

// why: catches Cost KPI misattributing unscoped kit-spend-state.json or fabricating $0 = good when scoped events omit cost
test('C1 Cost KPI uses scoped events only and never misattributes unscoped kit-spend-state.json', () => {
	const root = makeFixtureRepo('2.6.2');
	fs.writeFileSync(path.join(root, '.git', 'kit-events.jsonl'), jsonl([
		{ kind: 'spawn', role: 'builder', unit: 'U1', at: T0 },
		{ kind: 'unit-close', unit: 'U1', base: 'a', head: 'b', testIntegrity: 0, unitCheck: 0, at: T1 },
	]));

	// Even when per-lead-session kit-spend-state.json has spend, unscoped session spend is NEVER attributed to the build.
	fs.writeFileSync(path.join(root, '.git', 'kit-spend-state.json'), JSON.stringify({ runSpawns: 2, usdRun: 19.5, apiUsdRun: 7.5, subEqUsdRun: 12.0 }) + '\n');
	const unpriced = recordBuildRun({ root, ver: '2.6.1', evRef: 'EVT-UNPRICED', since: T0 });
	assert.equal(unpriced.row.apiUsd ?? null, null);
	assert.equal(unpriced.row.subEqUsd ?? null, null);
	assert.equal(unpriced.kpis.cost.value, null);
	assert.equal(unpriced.kpis.cost.status, 'unmeasured');

	// Scoped event rows with apiUsd/subEqUsd populate Cost KPI accurately.
	fs.appendFileSync(path.join(root, '.git', 'kit-events.jsonl'), jsonl([
		{ kind: 'spawn', role: 'builder', unit: 'U2', evRef: 'EVT-PRICED', apiUsd: 1.25, subEqUsd: 3.5, at: '2026-12-26T11:00:00.000Z' },
		{ kind: 'unit-close', unit: 'U2', evRef: 'EVT-PRICED', base: 'b', head: 'c', testIntegrity: 0, unitCheck: 0, at: '2026-12-26T11:05:00.000Z' },
	]));
	const priced = recordBuildRun({ root, ver: '2.6.2', evRef: 'EVT-PRICED', since: '2026-12-26T11:00:00.000Z' });
	assert.equal(priced.row.apiUsd, 1.25);
	assert.equal(priced.row.subEqUsd, 3.5);
	assert.equal(priced.kpis.cost.value, 4.75);
	assert.equal(priced.kpis.cost.status, 'good');
});

// why: catches empty scope, unscoped cold-start, bad --base ref/injection, or invalid --since appending a permanent bad row
test('C1 recordBuildRun and closeout.mjs record fail closed (exit 2) on empty scope, cold start, bad --base, and invalid --since', () => {
	const root = makeFixtureRepo('2.6.2');
	const eventsPath = path.join(root, '.git', 'kit-events.jsonl');
	fs.writeFileSync(eventsPath, jsonl([
		{ kind: 'spawn', at: '2026-12-25T09:00:00.000Z', evRef: 'EVT-PRIOR-BUILD' },
		{ kind: 'spawn', at: T0, evRef: '   ' },
		{ kind: 'unit-close', unit: 'U1', base: 'a', head: 'b', testIntegrity: 0, unitCheck: 0, at: T1 },
	]));

	// 1. Cold-start 0 B runs.jsonl with NO scope flag fails closed (exit 2).
	assert.throws(() => recordBuildRun({ root }), (e) => e.exitCode === 2 && /cold-start/i.test(e.message));
	const coldCli = spawnSync(process.execPath, [CLOSEOUT, 'record', '--root', root], { cwd: root, encoding: 'utf8', windowsHide: true });
	assert.equal(coldCli.status, 2);

	// 2. Mistyped --build-key or future --since (0 scoped events) fails closed (exit 2).
	assert.throws(() => recordBuildRun({ root, buildKey: 'typo-no-such-build' }), (e) => e.exitCode === 2 && /no scoped events/i.test(e.message));
	const emptyKey = spawnSync(process.execPath, [CLOSEOUT, 'record', '--root', root, '--build-key', 'typo-no-such-build'], { cwd: root, encoding: 'utf8', windowsHide: true });
	assert.equal(emptyKey.status, 2);
	const futureSince = spawnSync(process.execPath, [CLOSEOUT, 'record', '--root', root, '--since', '2099-01-01T00:00:00.000Z'], { cwd: root, encoding: 'utf8', windowsHide: true });
	assert.equal(futureSince.status, 2);

	// 3. --base option injection (--output=pwn.txt) and unresolvable --base ref fail closed (exit 2) without writing files.
	const pwnFile = path.join(root, 'pwn.txt');
	assert.throws(() => recordBuildRun({ root, baseRef: '--output=pwn.txt', since: T0 }), (e) => e.exitCode === 2 && /dash|baseRef/i.test(e.message));
	assert.equal(fs.existsSync(pwnFile), false);
	const badBase = spawnSync(process.execPath, [CLOSEOUT, 'record', '--root', root, '--base', '--output=pwn.txt', '--since', T0], { cwd: root, encoding: 'utf8', windowsHide: true });
	assert.equal(badBase.status, 2);
	assert.equal(fs.existsSync(pwnFile), false);

	assert.throws(() => recordBuildRun({ root, baseRef: 'nonexistent-ref-xyz' }), (e) => e.exitCode === 2 && /git show/i.test(e.message));
	const missingBase = spawnSync(process.execPath, [CLOSEOUT, 'record', '--root', root, '--base', 'nonexistent-ref-xyz'], { cwd: root, encoding: 'utf8', windowsHide: true });
	assert.equal(missingBase.status, 2);

	// 4. Invalid --since fails closed (exit 2) without appending anything to runs.jsonl.
	assert.throws(() => recordBuildRun({ root, since: 'not-a-timestamp' }), (e) => e.exitCode === 2 && /since/i.test(e.message));
	const badSince = spawnSync(process.execPath, [CLOSEOUT, 'record', '--root', root, '--since', 'not-a-timestamp'], { cwd: root, encoding: 'utf8', windowsHide: true });
	assert.equal(badSince.status, 2);
	assert.equal(fs.readFileSync(path.join(root, 'docs', 'ledger', 'runs.jsonl'), 'utf8'), '');

	// 5. Prior-build evRef (before --since) and blank evRef ('   ') are ignored; falls back to build-2.6.2.
	const ok = recordBuildRun({ root, since: T0 });
	assert.equal(ok.appended, true);
	assert.equal(ok.row.evRef, 'build-2.6.2');
	assert.notEqual(ok.row.evRef, 'EVT-PRIOR-BUILD');
});

// why: catches post-sweep closeout record appending docs/ledger/runs.jsonl tripping closeout.mjs check (real sweep block) or merge-gate sweepBindFaults
test('C1 post-sweep closeout.mjs record in closeout commit passes real closeout.mjs check (with sweep block) and merge-gate parity', () => {
	assert.deepEqual(GATE_RECORD_PATHS('2.6.2'), CLOSEOUT_RECORD_PATHS('2.6.2'));
	for (const p of ['docs/ledger/runs.jsonl', 'docs/ledger/findings.jsonl', 'docs/ledger/asks.jsonl']) {
		assert.ok(GATE_RECORD_PATHS('2.6.2').includes(p), `RECORD_PATHS includes ${p}`);
		assert.ok(AFTER_SWEEP.includes(p), `AFTER_SWEEP includes ${p}`);
	}

	// 1. Post-sweep AFTER_SWEEP parity: appending docs/ledger/runs.jsonl after sweepSha keeps sweepBindFaults empty & codeTreeSha identical.
	const root = makeFixtureRepo('2.6.1');
	const gitRun = (...a) => spawnSync('git', ['-c', 'core.hooksPath=/dev/null', ...a], { cwd: root, encoding: 'utf8', windowsHide: true });
	write(root, 'tests/a.test.mjs', "import { test } from './harness.mjs';\n\n// why: catches old one in a fixture file\ntest('old one', () => {});\n");
	write(root, 'src.mjs', 'export const x = 1;\n');
	git(root, 'add', '-A');
	git(root, 'commit', '-q', '-m', 'base commit');
	const base = git(root, 'rev-parse', 'HEAD');

	write(root, 'src.mjs', 'export const x = 2;\n');
	write(root, 'VERSION', '2.6.2\n');
	git(root, 'add', '-A');
	git(root, 'commit', '-q', '-m', 'feature commit');
	const sweepSha = git(root, 'rev-parse', 'HEAD');
	const beforeBind = bindKey(gitRun, sweepSha, base);

	fs.writeFileSync(path.join(root, '.git', 'kit-events.jsonl'), jsonl([
		{ kind: 'build-stage', buildKey: 'v262', stage: 'S0', detail: 'armed', at: T0 },
		{ kind: 'spawn', role: 'builder', unit: 'U1', apiUsd: 1.0, at: T0 },
		{ kind: 'unit-close', unit: 'U1', base, head: sweepSha, testIntegrity: 0, unitCheck: 0, at: T1 },
		{ kind: 'build-stage', buildKey: 'v262', stage: 'S6', detail: 'done', at: T1 },
	]));
	const rec = spawnSync(process.execPath, [CLOSEOUT, 'record', '--root', root, '--build-key', 'v262', '--json'], { cwd: root, encoding: 'utf8', windowsHide: true });
	assert.equal(rec.status, 0, rec.stderr);
	git(root, 'add', 'docs/ledger/runs.jsonl');
	git(root, 'commit', '-q', '-m', 'post-sweep runs.jsonl append');
	const ledgerHead = git(root, 'rev-parse', 'HEAD');
	assert.equal(bindKey(gitRun, ledgerHead, base).codeTreeSha, beforeBind.codeTreeSha);
	assert.deepEqual(sweepBindFaults({ git: gitRun, head: ledgerHead, sweepSha, baseRef: base }).faults, []);

	// 2. End-to-end closeout.mjs check with a real sweep block + post-sweep runs.jsonl committed in the closeout commit.
	const root2 = makeFixtureRepo('2.6.2');
	const gitRun2 = (...a) => spawnSync('git', ['-c', 'core.hooksPath=/dev/null', ...a], { cwd: root2, encoding: 'utf8', windowsHide: true });
	write(root2, 'tests/a.test.mjs', "import { test } from './harness.mjs';\n\n// why: catches old one in a fixture file\ntest('old one', () => {});\n");
	write(root2, 'src.mjs', 'export const x = 1;\n');
	git(root2, 'add', '-A');
	git(root2, 'commit', '-q', '-m', 'base commit');
	const base2 = git(root2, 'rev-parse', 'HEAD');

	write(root2, 'src.mjs', 'export const x = 2;\n');
	git(root2, 'add', '-A');
	git(root2, 'commit', '-q', '-m', 'feature commit');
	const sweepSha2 = git(root2, 'rev-parse', 'HEAD');
	const beforeBind2 = bindKey(gitRun2, sweepSha2, base2);

	write(root2, 'docs/builds/2.6.2.closeout.json', JSON.stringify({
		version: '2.6.2',
		head: sweepSha2,
		findings: [{ id: 'F1', severity: 'high', security: false, owner: false }],
		tickets: ['F1'],
	}, null, 2) + '\n');
	fs.writeFileSync(path.join(root2, '.git', 'kit-events.jsonl'), jsonl([
		{ kind: 'build-stage', buildKey: 'v262', stage: 'S0', detail: 'armed', at: T0 },
		{ kind: 'spawn', role: 'builder', unit: 'U1', apiUsd: 1.0, at: T0 },
		{ kind: 'unit-close', unit: 'U1', base: base2, head: sweepSha2, testIntegrity: 0, unitCheck: 0, at: T1 },
		{ kind: 'build-stage', buildKey: 'v262', stage: 'S6', detail: 'done', at: T1 },
	]));
	const rec2 = spawnSync(process.execPath, [CLOSEOUT, 'record', '--root', root2, '--build-key', 'v262', '--json'], { cwd: root2, encoding: 'utf8', windowsHide: true });
	assert.equal(rec2.status, 0, rec2.stderr);
	git(root2, 'add', 'docs/builds/2.6.2.closeout.json', 'docs/ledger/runs.jsonl');
	git(root2, 'commit', '-q', '-m', 'closeout commit with runs.jsonl');

	write(root2, 'docs/builds/2.6.2.json', JSON.stringify({
		version: '2.6.2',
		date: '2026-12-26',
		level: 'patch',
		area: 'Runs ledger',
		title: 'feat: record build runs at closeout',
		headline: 'Post-sweep runs.jsonl stays clean.',
		items: [{ id: 'T1', kind: 'changed', text: 'Appends runs.jsonl at closeout.', evidence: 'src.mjs', where: 'kit-tools', before: 'empty', after: 'recorded' }],
		decisions: [{ decision: 'Append at closeout', why: 'keeps check read-only' }],
		verification: ['All checks pass.'],
		sweep: {
			tier: 'Feature',
			commit: sweepSha2,
			dimensions: ['Privacy', 'Supply chain', 'Legal', 'Code security', 'Gaps, scaling, test value', 'Alignment'].map((name) => ({ name, result: 'clean' })),
			findings: { critical: 0, high: 1, medium: 0, low: 0 },
			fixes: [{ id: 'F1', finding: 'F1', severity: 'high', text: 'verified fix', commit: sweepSha2, test: 'tests/a.test.mjs::old one' }],
		},
		tests: { before: 1, after: 1 },
	}, null, 2) + '\n');
	write(root2, 'CHANGELOG.md', '# Changelog\n\n## 2.6.2\n');
	git(root2, 'add', 'docs/builds/2.6.2.json', 'CHANGELOG.md');
	git(root2, 'commit', '-q', '-m', 'build record commit');
	const head2 = git(root2, 'rev-parse', 'HEAD');

	const beforeLedger = fs.readFileSync(path.join(root2, 'docs', 'ledger', 'runs.jsonl'), 'utf8');
	const chk = spawnSync(process.execPath, [CLOSEOUT, 'check', '--root', root2], { cwd: root2, encoding: 'utf8', windowsHide: true });
	assert.equal(chk.status, 0, chk.stderr);
	assert.equal(chk.stderr, '');
	assert.equal(fs.readFileSync(path.join(root2, 'docs', 'ledger', 'runs.jsonl'), 'utf8'), beforeLedger);
	assert.equal(bindKey(gitRun2, head2, base2).codeTreeSha, beforeBind2.codeTreeSha);
});

// why: catches closeout record failing to append idempotently or mutating runs.jsonl during closeout check
test('C1 closeout.mjs record is idempotent per ver+evRef while closeout.mjs check stays read-only', () => {
	const root = makeFixtureRepo('2.6.2');
	const eventsPath = path.join(root, '.git', 'kit-events.jsonl');
	fs.writeFileSync(eventsPath, jsonl([
		{ kind: 'spawn', at: T0, evRef: 'EVT-262', apiUsd: 1.5, subEqUsd: 2.5, repPct: 5 },
		{ kind: 'unit-close', at: T1, evRef: 'EVT-262', unit: 'U1', base: 'a', head: 'b', testIntegrity: 0, unitCheck: 0 },
	]));

	const chk = spawnSync(process.execPath, [CLOSEOUT, 'check', '--root', root], { cwd: root, encoding: 'utf8', windowsHide: true });
	assert.equal(chk.status, 0, chk.stderr);
	assert.equal(fs.readFileSync(path.join(root, 'docs', 'ledger', 'runs.jsonl'), 'utf8'), '');

	const rec1 = spawnSync(process.execPath, [CLOSEOUT, 'record', '--root', root, '--since', T0, '--json'], { cwd: root, encoding: 'utf8', windowsHide: true });
	assert.equal(rec1.status, 0, rec1.stderr);
	const out1 = JSON.parse(rec1.stdout);
	assert.equal(out1.appended, true);
	assert.equal(out1.duplicate, false);
	assert.equal(out1.row.elapsedMs, 750500);
	assert.equal(out1.row.firstPassPct, 95);
	assert.equal(out1.row.streak, 1);
	assert.equal(out1.kpis.cost.value, 4);

	const rec2 = spawnSync(process.execPath, [CLOSEOUT, 'record', '--root', root, '--since', T0, '--json'], { cwd: root, encoding: 'utf8', windowsHide: true });
	assert.equal(rec2.status, 0, rec2.stderr);
	const out2 = JSON.parse(rec2.stdout);
	assert.equal(out2.appended, false);
	assert.equal(out2.duplicate, true);
	const rec2Bare = spawnSync(process.execPath, [CLOSEOUT, 'record', '--root', root, '--json'], { cwd: root, encoding: 'utf8', windowsHide: true });
	assert.equal(rec2Bare.status, 0, rec2Bare.stderr);
	assert.equal(JSON.parse(rec2Bare.stdout).duplicate, true);
	// R4 F1: trailing untagged event after prior row must NOT cause a bare closeout record rerun to append a duplicate ver row
	const savedEventsBeforeTrailing = fs.readFileSync(eventsPath, 'utf8');
	fs.appendFileSync(eventsPath, jsonl([{ kind: 'spawn', at: '2026-12-26T10:30:00.000Z', apiUsd: 0.1 }]));
	const rec2Trailing = spawnSync(process.execPath, [CLOSEOUT, 'record', '--root', root, '--json'], { cwd: root, encoding: 'utf8', windowsHide: true });
	assert.equal(rec2Trailing.status, 0, rec2Trailing.stderr);
	assert.equal(JSON.parse(rec2Trailing.stdout).duplicate, true);
	assert.equal(readLedger(path.join(root, 'docs', 'ledger', 'runs.jsonl'), 'runs').rows.length, 1);
	fs.writeFileSync(eventsPath, savedEventsBeforeTrailing);

	fs.appendFileSync(eventsPath, jsonl([
		{ kind: 'spawn', at: '2026-12-26T11:00:00.000Z', evRef: 'EVT-263', apiUsd: 0.5, subEqUsd: 1.0 },
		{ kind: 'unit-close', at: '2026-12-26T11:05:00.000Z', evRef: 'EVT-263', unit: 'U2', base: 'b', head: 'c', testIntegrity: 0, unitCheck: 0 },
	]));
	const wr = spawnSync(process.execPath, [TOTALS, '--write', '--root', root, '--ver', '2.6.3', '--evref', 'EVT-263', '--json'], { cwd: root, encoding: 'utf8', windowsHide: true });
	assert.equal(wr.status, 0, wr.stderr);
	const out3 = JSON.parse(wr.stdout);
	assert.equal(out3.appended, true);
	assert.equal(out3.row.streak, 2);
	assert.equal(out3.row.elapsedMs, 300000);
});

// why: catches recordBuildRun writing through a symlink, reading a shadow file, appending onto corrupt ledger, or exceeding ledgerMaxBytes (incl. +1 B missing LF)
test('C1 recordBuildRun fails closed on symlinked ledger, shadow events, corrupt runs.jsonl, and exact ledgerMaxBytes cap', () => {
	const r1 = makeFixtureRepo('2.6.2');
	write(r1, 'docs/ledger/runs.jsonl', '{corrupt\n');
	assert.throws(() => recordBuildRun({ root: r1, events: [{ kind: 'spawn', at: T0, evRef: 'E1' }], ver: '2.6.2', evRef: 'E1' }), /corrupt/i);

	const r2 = makeFixtureRepo('2.6.2');
	const shadow = path.join(r2, 'triage-spans.jsonl');
	fs.writeFileSync(shadow, jsonl([{ kind: 'spawn', at: T0, evRef: 'E2' }]));
	assert.throws(() => recordBuildRun({ root: r2, eventsFile: shadow, ver: '2.6.2', evRef: 'E2' }), /shadow/i);

	const r3 = makeFixtureRepo('2.6.2');
	write(r3, 'kit.config.json', JSON.stringify({ caps: { ledgerMaxBytes: 64 } }) + '\n');
	assert.throws(() => recordBuildRun({ root: r3, events: [{ kind: 'spawn', at: T0, evRef: 'E3' }], ver: '2.6.2', evRef: 'E3', since: T0 }), /ledgerMaxBytes/);
	assert.equal(fs.readFileSync(path.join(r3, 'docs', 'ledger', 'runs.jsonl'), 'utf8'), '');

	// Exact +1 B leading newline accounting when existing non-empty runs.jsonl lacks a trailing LF.
	const r3b = makeFixtureRepo('2.6.2');
	const firstRow = JSON.stringify({ ver: '2.6.1', build: 'v2.6.1', ts: T0, evRef: 'E3A', cleanRun: true });
	write(r3b, 'docs/ledger/runs.jsonl', firstRow); // intentionally NO trailing \n
	const previewRow = computeTotals({ events: [{ kind: 'spawn', at: T1, evRef: 'E3B' }], build: 'Runs Ledger Piping', ver: '2.6.2', evRef: 'E3B', ts: T1, priorStreak: 0 });
	const exactWithoutLeadingLf = Buffer.byteLength(firstRow) + Buffer.byteLength(JSON.stringify(previewRow) + '\n');
	write(r3b, 'kit.config.json', JSON.stringify({ caps: { ledgerMaxBytes: exactWithoutLeadingLf } }) + '\n');
	assert.throws(() => recordBuildRun({ root: r3b, events: [{ kind: 'spawn', at: T1, evRef: 'E3B' }], ver: '2.6.2', evRef: 'E3B', ts: T1 }), /ledgerMaxBytes/);
	assert.equal(fs.readFileSync(path.join(r3b, 'docs', 'ledger', 'runs.jsonl'), 'utf8'), firstRow);

	const r4 = makeFixtureRepo('2.6.2');
	const outside = kitTemp.makeTemp('runs-outside-');
	fs.rmSync(path.join(r4, 'docs', 'ledger'), { recursive: true, force: true });
	fs.symlinkSync(outside, path.join(r4, 'docs', 'ledger'), 'junction');
	assert.throws(() => recordBuildRun({ root: r4, events: [{ kind: 'spawn', at: T0, evRef: 'E4' }], ver: '2.6.2', evRef: 'E4' }), /plain directory/i);
});

// why: catches untagged gap rows after lastMatchMs masking stage failures, or non-stage step rows overriding stageMetrics.cleanRun=false
test('C1 build-key bounds untagged rows to [startMs, lastMatchMs], unions stage+non-stage elapsedMs, and always ANDs stage cleanRun', () => {
	// 1. Gap untagged spawn rows AFTER lastMatchMs (before next build) must be excluded so unit-check fail stays cleanRun=false.
	const rGap = makeFixtureRepo('2.6.2');
	fs.writeFileSync(path.join(rGap, '.git', 'kit-events.jsonl'), jsonl([
		{ kind: 'build-stage', buildKey: 'fix-ci-budget', stage: 'name-check', detail: 'message:pass', at: '2026-12-22T21:55:29.183Z' },
		{ kind: 'build-stage', buildKey: 'fix-ci-budget', stage: 'unit-check', detail: 'fail', at: '2026-12-22T21:58:35.059Z' },
		// Gap rows 42 minutes after lastMatchMs must NOT be pulled into fix-ci-budget.
		{ kind: 'spawn', role: 'researcher', at: '2026-12-22T22:40:00.988Z' },
		{ kind: 'spawn', role: 'researcher', at: '2026-12-22T22:40:41.120Z' },
		{ kind: 'build-stage', buildKey: 'fix-next-build', stage: 'name-check', detail: 'message:pass', at: '2026-12-23T00:41:37.393Z' },
	]));
	const gapRes = recordBuildRun({ root: rGap, buildKey: 'fix-ci-budget' });
	assert.equal(gapRes.appended, true);
	assert.equal(gapRes.row.elapsedMs, 185876);
	assert.equal(gapRes.row.cleanRun, false);
	assert.equal(gapRes.row.streak, 0);

	// 2. When non-stage step rows exist INSIDE [startMs, lastMatchMs], elapsedMs is the union span and cleanRun ANDs stageMetrics.cleanRun.
	const rMixedFail = makeFixtureRepo('2.6.2');
	fs.writeFileSync(path.join(rMixedFail, '.git', 'kit-events.jsonl'), jsonl([
		{ kind: 'build-stage', buildKey: 'v262-fail', stage: 'S0', detail: 'armed', at: '2026-12-26T10:00:00.000Z' },
		{ kind: 'spawn', role: 'builder', unit: 'U1', at: '2026-12-26T10:01:00.000Z' },
		{ kind: 'unit-close', unit: 'U1', base: 'a', head: 'b', testIntegrity: 0, unitCheck: 0, at: '2026-12-26T10:03:00.000Z' },
		{ kind: 'build-stage', buildKey: 'v262-fail', stage: 'unit-check', detail: 'fail', at: '2026-12-26T10:05:00.000Z' },
	]));
	const mixedFail = recordBuildRun({ root: rMixedFail, buildKey: 'v262-fail' });
	assert.equal(mixedFail.row.elapsedMs, 300000);
	assert.equal(mixedFail.row.cleanRun, false);
	assert.equal(mixedFail.row.streak, 0);
});

// why: catches --base failing on annotated tags (tag header breaking Date.parse) or warm-ledger bare record mixing multiple build keys
test('C1 --base dereferences annotated git tags and warm-ledger bare record refuses multi-build-key scopes (exit 2)', () => {
	// 1. Annotated tag passed to --base resolves to commit timestamp and measures real git diff drift.
	const tagRepo = makeFixtureRepo('2.6.2');
	write(tagRepo, 'src.mjs', 'export const a = 1;\n');
	git(tagRepo, 'add', 'src.mjs');
	git(tagRepo, 'commit', '-q', '-m', 'base commit for tag');
	git(tagRepo, '-c', 'tag.gpgsign=false', 'tag', '-a', 'v2.6.0', '-m', 'Release v2.6.0');
	const tagCommitIso = git(tagRepo, 'show', '-s', '--format=%cI', 'v2.6.0^{commit}');
	const tagMs = Date.parse(tagCommitIso);
	write(tagRepo, 'src.mjs', 'export const a = 1;\nexport const b = 2;\n');
	git(tagRepo, 'add', 'src.mjs');
	git(tagRepo, 'commit', '-q', '-m', 'post-tag commit');
	fs.writeFileSync(path.join(tagRepo, '.git', 'kit-events.jsonl'), jsonl([
		{ kind: 'spawn', role: 'builder', unit: 'U0', apiUsd: 50, at: new Date(tagMs - 60000).toISOString() },
		{ kind: 'spawn', role: 'builder', unit: 'U1', apiUsd: 1.5, at: new Date(tagMs + 5000).toISOString() },
		{ kind: 'unit-close', unit: 'U1', base: 'v2.6.0', head: 'HEAD', testIntegrity: 0, unitCheck: 0, at: new Date(tagMs + 95000).toISOString() },
	]));
	const tagRec = spawnSync(process.execPath, [CLOSEOUT, 'record', '--root', tagRepo, '--base', 'v2.6.0', '--json'], { cwd: tagRepo, encoding: 'utf8', windowsHide: true });
	assert.equal(tagRec.status, 0, tagRec.stderr);
	const tagOut = JSON.parse(tagRec.stdout);
	assert.equal(tagOut.appended, true);
	assert.equal(tagOut.row.elapsedMs, 90000);
	assert.equal(tagOut.row.apiUsd, 1.5);
	assert.equal(tagOut.row.add, 1);
	assert.equal(tagOut.row.cleanRun, true);

	// 2. Warm ledger bare record refuses (exit 2) when scoped events after prior ts span >1 distinct normalized build keys.
	const warmRepo = makeFixtureRepo('2.6.2');
	const eventsPath = path.join(warmRepo, '.git', 'kit-events.jsonl');
	fs.writeFileSync(eventsPath, jsonl([
		{ kind: 'build-stage', buildKey: 'v262', stage: 'S0', detail: 'armed', at: '2026-12-26T10:00:00.000Z' },
		{ kind: 'build-stage', buildKey: 'v262', stage: 'S6', detail: 'done', at: '2026-12-26T10:05:00.000Z' },
	]));
	assert.equal(recordBuildRun({ root: warmRepo, buildKey: 'v262' }).appended, true);
	// Append two unrelated builds after 10:05:00Z.
	fs.appendFileSync(eventsPath, jsonl([
		{ kind: 'build-stage', buildKey: 'feat-v263-alpha', stage: 'S0', detail: 'armed', at: '2026-12-26T11:00:00.000Z' },
		{ kind: 'build-stage', buildKey: 'feat-v263-alpha', stage: 'S6', detail: 'done', at: '2026-12-26T11:05:00.000Z' },
		{ kind: 'build-stage', buildKey: 'fix-v264-beta', stage: 'S0', detail: 'armed', at: '2026-12-26T12:00:00.000Z' },
		{ kind: 'build-stage', buildKey: 'fix-v264-beta', stage: 'S6', detail: 'done', at: '2026-12-26T12:05:00.000Z' },
	]));
	assert.throws(() => recordBuildRun({ root: warmRepo, ver: '2.6.3' }), (e) => e.exitCode === 2 && /distinct build keys/i.test(e.message));
	const multiCli = spawnSync(process.execPath, [CLOSEOUT, 'record', '--root', warmRepo, '--ver', '2.6.3'], { cwd: warmRepo, encoding: 'utf8', windowsHide: true });
	assert.equal(multiCli.status, 2);
	assert.equal(readLedger(path.join(warmRepo, 'docs', 'ledger', 'runs.jsonl'), 'runs').rows.length, 1);

	// Control: paired build-name + branch slug normalize to 1 build key and succeed on warm-ledger bare record.
	const pairedWarm = makeFixtureRepo('2.6.2');
	const pairedEvents = path.join(pairedWarm, '.git', 'kit-events.jsonl');
	fs.writeFileSync(pairedEvents, jsonl([
		{ kind: 'build-stage', buildKey: 'v262', stage: 'S0', detail: 'armed', at: '2026-12-26T10:00:00.000Z' },
		{ kind: 'build-stage', buildKey: 'v262', stage: 'S6', detail: 'done', at: '2026-12-26T10:05:00.000Z' },
	]));
	assert.equal(recordBuildRun({ root: pairedWarm, buildKey: 'v262' }).appended, true);
	fs.appendFileSync(pairedEvents, jsonl([
		{ kind: 'build-stage', buildKey: 'V263-ALPHA', stage: 'S0', detail: 'armed', at: '2026-12-26T11:00:00.000Z' },
		{ kind: 'build-stage', buildKey: 'feat-v263-alpha', stage: 'S6', detail: 'done', at: '2026-12-26T11:05:00.000Z' },
	]));
	const pairedOk = recordBuildRun({ root: pairedWarm, ver: '2.6.3' });
	assert.equal(pairedOk.appended, true);
	assert.equal(pairedOk.row.elapsedMs, 300000);
	assert.equal(pairedOk.row.cleanRun, true);
});

// why: catches sweep-outcome pass forgiving post-sweep stage fails, out-of-order timestamps mis-ordering lastByStage, or --since+--build-key using pre-since window bounds
test('C1 deriveStageMetrics scopes sweep forgiveness by timestamp, orders lastByStage by max at, and --since filters before buildKeyWindow', () => {
	// 1. Pre-sweep unit-check fail (at <= lastSweepPassMs) is forgiven by a later sweep-outcome pass -> cleanRun === true.
	const preSweepFail = deriveStageMetrics([
		{ kind: 'build-stage', buildKey: 'v262', stage: 'S0', detail: 'armed', at: '2026-12-26T10:00:00.000Z' },
		{ kind: 'build-stage', buildKey: 'v262', stage: 'unit-check', detail: 'fail', at: '2026-12-26T10:04:00.000Z' },
		{ kind: 'build-stage', buildKey: 'v262', stage: 'sweep-outcome', detail: 'pass', at: '2026-12-26T10:10:00.000Z' },
	]);
	assert.equal(preSweepFail.cleanRun, true);
	assert.equal(preSweepFail.elapsedMs, 600000);

	// 2. Post-sweep unit-check fail (at > lastSweepPassMs) is NEVER forgiven -> cleanRun === false.
	const postSweepFail = deriveStageMetrics([
		{ kind: 'build-stage', buildKey: 'v262', stage: 'S0', detail: 'armed', at: '2026-12-26T10:00:00.000Z' },
		{ kind: 'build-stage', buildKey: 'v262', stage: 'sweep-outcome', detail: 'pass', at: '2026-12-26T10:10:00.000Z' },
		{ kind: 'build-stage', buildKey: 'v262', stage: 'unit-check', detail: 'fail', at: '2026-12-26T10:15:00.000Z' },
	]);
	assert.equal(postSweepFail.cleanRun, false);
	assert.equal(postSweepFail.elapsedMs, 900000);

	// 3. Out-of-order rows: lastByStage picks max Date.parse(at), not raw file order.
	const oooClean = deriveStageMetrics([
		{ kind: 'build-stage', buildKey: 'v262', stage: 'unit-check', detail: 'pass', at: '2026-12-26T10:08:00.000Z' },
		{ kind: 'build-stage', buildKey: 'v262', stage: 'unit-check', detail: 'fail', at: '2026-12-26T10:02:00.000Z' },
	]);
	assert.equal(oooClean.cleanRun, true);
	const oooFail = deriveStageMetrics([
		{ kind: 'build-stage', buildKey: 'v262', stage: 'unit-check', detail: 'fail', at: '2026-12-26T10:15:00.000Z' },
		{ kind: 'build-stage', buildKey: 'v262', stage: 'sweep-outcome', detail: 'pass', at: '2026-12-26T10:10:00.000Z' },
	]);
	assert.equal(oooFail.cleanRun, false);

	// 4. Combined --since + --build-key computes buildKeyWindow on the since-filtered slice only.
	const combinedRepo = makeFixtureRepo('2.6.2');
	fs.writeFileSync(path.join(combinedRepo, '.git', 'kit-events.jsonl'), jsonl([
		// Earlier run of same key before --since; must not widen buildKeyWindow to include untagged rows between runs.
		{ kind: 'build-stage', buildKey: 'v262-retry', stage: 'S0', detail: 'armed', at: '2026-12-25T09:00:00.000Z' },
		{ kind: 'spawn', role: 'builder', unit: 'U0', apiUsd: 77, at: '2026-12-26T09:30:00.000Z' },
		{ kind: 'build-stage', buildKey: 'v262-retry', stage: 'S0', detail: 'armed', at: '2026-12-26T10:00:00.000Z' },
		{ kind: 'spawn', role: 'builder', unit: 'U1', apiUsd: 2, at: '2026-12-26T10:02:00.000Z' },
		{ kind: 'build-stage', buildKey: 'v262-retry', stage: 'S6', detail: 'done', at: '2026-12-26T10:05:00.000Z' },
	]));
	const combined = recordBuildRun({ root: combinedRepo, since: '2026-12-26T09:00:00.000Z', buildKey: 'v262-retry' });
	assert.equal(combined.appended, true);
	assert.equal(combined.row.elapsedMs, 300000);
	assert.equal(combined.row.apiUsd, 2);
	assert.equal(combined.row.cleanRun, true);
});

// why: catches hardlinked runs.jsonl bypassing single-link check or 30% slip batch leaking duplicates, secrets, or shadow rows
test('C1 recordBuildRun refuses hardlinked runs.jsonl and holds 30% slip (70 clean, 10 dup, 10 bad/secret, 10 shadow)', () => {
	const rHard = makeFixtureRepo('2.6.2');
	const runsPath = path.join(rHard, 'docs', 'ledger', 'runs.jsonl');
	const hardLinkPath = path.join(rHard, 'docs', 'ledger', 'runs-hardlink.jsonl');
	fs.linkSync(runsPath, hardLinkPath);
	assert.throws(
		() => recordBuildRun({ root: rHard, events: [{ kind: 'spawn', at: T0, evRef: 'E-HARD' }], ver: '2.6.2', evRef: 'E-HARD', since: T0 }),
		/single-link/i,
	);
	assert.equal(fs.readFileSync(runsPath, 'utf8'), '');

	const slipRepo = makeFixtureRepo('2.6.2');
	const slipRuns = path.join(slipRepo, 'docs', 'ledger', 'runs.jsonl');
	const shadowFile = path.join(slipRepo, 'triage-spans.jsonl');
	fs.writeFileSync(shadowFile, jsonl([{ kind: 'spawn', at: T0, evRef: 'E-SH' }]));
	const syntheticSecret = ['sk', 'ant', 'a'.repeat(24)].join('-');
	let appended = 0;
	let deduped = 0;
	let blocked = 0;

	for (let i = 0; i < 70; i++) {
		const ver = `2.6.${100 + i}`;
		const evRef = `EVT-SLIP-${i}`;
		const start = new Date(Date.parse(T0) + i * 60000).toISOString();
		const end = new Date(Date.parse(T0) + i * 60000 + 30000).toISOString();
		const res = recordBuildRun({
			root: slipRepo,
			events: [
				{ kind: 'spawn', at: start, evRef, apiUsd: 1.25 },
				{ kind: 'unit-close', at: end, evRef, unit: 'U1', base: 'a', head: 'b', testIntegrity: 0, unitCheck: 0 },
			],
			ver,
			build: `Slip ${i}`,
			evRef,
			since: start,
		});
		assert.equal(res.appended, true);
		assert.ok(res.bytes <= ROW_MAX_BYTES, `row ${i} exceeded 512 B: ${res.bytes}`);
		appended++;
	}
	for (let i = 0; i < 10; i++) {
		const ver = `2.6.${100 + i}`;
		const evRef = `EVT-SLIP-${i}`;
		const start = new Date(Date.parse(T0) + i * 60000).toISOString();
		const res = recordBuildRun({
			root: slipRepo,
			events: [{ kind: 'spawn', at: start, evRef, apiUsd: 1.25 }],
			ver,
			build: `Slip ${i}`,
			evRef,
			since: start,
		});
		assert.equal(res.appended, false);
		assert.equal(res.duplicate, true);
		deduped++;
	}
	for (let i = 0; i < 10; i++) {
		const ver = `2.6.${200 + i}`;
		const evRef = `EVT-BAD-${i}`;
		let threw = false;
		try {
			recordBuildRun({
				root: slipRepo,
				events: [{ kind: 'spawn', at: T0, evRef }],
				ver,
				build: i < 5 ? syntheticSecret : `Bad ${i}`,
				evRef,
				since: T0,
				elapsedMs: i < 5 ? undefined : -5,
			});
		} catch {
			threw = true;
		}
		assert.equal(threw, true, `bad run ${i} should be blocked`);
		blocked++;
	}
	for (let i = 0; i < 10; i++) {
		let threw = false;
		try {
			recordBuildRun({ root: slipRepo, eventsFile: shadowFile, ver: `2.6.${300 + i}`, evRef: `EVT-SH-${i}`, since: T0 });
		} catch (e) {
			threw = /shadow/i.test(e.message);
		}
		assert.equal(threw, true, `shadow run ${i} should be blocked`);
		blocked++;
	}

	assert.equal(appended, 70);
	assert.equal(deduped, 10);
	assert.equal(blocked, 20);
	const check = readLedger(slipRuns, 'runs');
	assert.equal(check.ok, true, check.errors.join('; '));
	assert.equal(check.rows.length, 70);
});
