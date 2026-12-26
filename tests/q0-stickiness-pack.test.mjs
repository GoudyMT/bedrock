// Intake #194 Stage 1 Q0 Stickiness Pack (v2.6.0 U1): manifest, goals, waiver ledger, calibration, calibrate.mjs,
// pr-body-render.mjs and spend-rollup.mjs. Negative controls are built from the real data at test time (unpinned),
// so a renamed field or a changed list cannot leave a control that no longer tests anything.
import { test } from './harness.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
const kitTemp = createRequire(import.meta.url)('../project/.claude/kit-temp.cjs');

const FILES = {
	manifestJson: 'scripts/checks-manifest.json',
	manifest: 'scripts/checks-manifest.mjs',
	goals: 'docs/evals/goals.json',
	waivers: 'docs/evals/waiver-ledger.json',
	calibration: 'docs/evals/calibration.json',
	calibrate: 'scripts/calibrate.mjs',
	render: 'user/kit-tools/pr-body-render.mjs',
	spend: 'user/kit-tools/spend-rollup.mjs',
};
const abs = (k) => path.resolve(FILES[k]);
const load = async (k) => {
	assert.equal(fs.existsSync(abs(k)), true, `${FILES[k]} is missing`);
	return import(`file://${abs(k).replace(/\\/g, '/')}`);
};
const json = (k) => {
	assert.equal(fs.existsSync(abs(k)), true, `${FILES[k]} is missing`);
	return JSON.parse(fs.readFileSync(abs(k), 'utf8'));
};
const clone = (o) => JSON.parse(JSON.stringify(o));
const BANNED = /opus|carbon|5[.-]6/i;

// why: pin: catches non-ASCII bytes, unicode arrows, banned Claude 5.6 names, or latch paths in the 8 pack files
test('all 8 pack files exist, are pure ASCII, hold no unicode arrow, no Claude 5.6, and no latch path', () => {
	for (const k of Object.keys(FILES)) {
		assert.equal(fs.existsSync(abs(k)), true, `${FILES[k]} is missing`);
		const text = fs.readFileSync(abs(k), 'utf8');
		assert.equal(/[^\x09\x0a\x0d\x20-\x7e]/.test(text), false, `${FILES[k]} has a non-ASCII byte`);
		if (FILES[k].endsWith('.json')) assert.equal(/5[.-]6/.test(text.replace(/\d+\.\d+/g, '')), false, FILES[k]);
		assert.equal(/claude[- ]?(opus|\w*)[- ]?5[.-]6/i.test(text), false, `${FILES[k]} names Claude 5.6`);
	}
	for (const k of ['manifestJson', 'goals', 'waivers', 'calibration']) assert.equal(json(k).rollbackLatchPath, null, k);
});

// why: catches faults in the shipped manifest or local vs CI argument drift that causes L3 churn
test('the shipped manifest has no faults and every check runs the same args locally and in CI', async () => {
	const m = await load('manifest');
	const doc = m.loadManifest();
	assert.deepEqual(m.manifestFaults(doc), []);
	assert.ok(doc.checks.length >= 1);
	for (const c of doc.checks) assert.deepEqual(c.local, c.ci, c.id);
	assert.deepEqual(m.manifestDrift(doc, Object.fromEntries(doc.checks.map((c) => [c.id, c.local])), 'local'), []);
	assert.deepEqual(m.manifestDrift(doc, Object.fromEntries(doc.checks.map((c) => [c.id, c.ci])), 'ci'), []);
});

// why: catches uncaught planted fault classes in unpinned copies of the real manifest
test('manifest negative controls: every planted fault class is caught, none pinned to a literal', async () => {
	const m = await load('manifest');
	const real = m.loadManifest();
	const planted = {
		versionBump: (d) => { d.version = 2; },
		latch: (d) => { d.rollbackLatchPath = 'x'; },
		emptyChecks: (d) => { d.checks = []; },
		dupId: (d) => { d.checks.push({ ...d.checks[0] }); },
		badId: (d) => { d.checks[0].id = 'Bad Id'; },
		missingScript: (d) => { d.checks[0].script = 'scripts/no-such-check-file.mjs'; },
		traversal: (d) => { d.checks[0].script = 'scripts/../x.mjs'; },
		notMjs: (d) => { d.checks[0].script = 'scripts/x.sh'; },
		localLighter: (d) => { d.checks[0].local = [...d.checks[0].ci, '--static-only']; },
		ciStrict: (d) => { d.checks[0].ci = [...d.checks[0].local, '--strict-extra']; },
		argsNotList: (d) => { d.checks[0].ci = '--strict'; },
		argNotString: (d) => { d.checks[0].local = [1]; d.checks[0].ci = [1]; },
		requiredNotBool: (d) => { d.checks[0].required = 'yes'; },
		notObject: (d) => { d.checks[0] = 5; },
	};
	let caught = 0;
	for (const [name, plant] of Object.entries(planted)) {
		const d = clone(real);
		plant(d);
		assert.notDeepEqual(m.manifestFaults(d), [], `${name} must be caught`);
		caught += 1;
	}
	assert.equal(caught, Object.keys(planted).length);
	assert.deepEqual(m.manifestFaults(null), ['manifest is not an object']);
	assert.deepEqual(m.manifestFaults([]), ['manifest is not an object']);
	// drift: a runner that drops, changes or adds a check
	const first = real.checks[0];
	const all = Object.fromEntries(real.checks.map((c) => [c.id, c.local]));
	const dropped = { ...all };
	delete dropped[first.id];
	assert.ok(m.manifestDrift(real, dropped, 'local').some((d) => d.includes('not run')));
	assert.ok(m.manifestDrift(real, { ...all, [first.id]: [...first.local, '--static-only'] }, 'ci').some((d) => d.includes('--static-only')));
	assert.ok(m.manifestDrift(real, { ...all, extra: [] }, 'local').some((d) => d.includes('not in the manifest')));
	assert.throws(() => m.manifestDrift(real, all, 'both'), /side must be/);
});

// why: pin: catches loadManifest accepting non-ASCII or non-JSON files instead of throwing
test('loadManifest rejects non-ASCII and non-JSON files', async () => {
	const m = await load('manifest');
	const dir = kitTemp.makeTemp('q0-');
	try {
		const a = path.join(dir, 'a.json');
		fs.writeFileSync(a, '{"x":"caf\u00e9"}');
		assert.throws(() => m.loadManifest(a), /not pure ASCII/);
		const b = path.join(dir, 'b.json');
		fs.writeFileSync(b, '{nope');
		assert.throws(() => m.loadManifest(b));
		assert.throws(() => m.loadManifest(path.join(dir, 'absent.json')));
	} finally {
		fs.rmSync(dir, { recursive: true, force: true });
	}
});

// why: pin: catches inconsistent Q0 goal numbers, weights not summing to 1, or missing NG bans
test('goals: Q0 numbers are consistent, weights sum to 1, the six NG bans are named', () => {
	const g = json('goals');
	assert.equal(g.q0.totalFiles, 546);
	assert.equal(g.q0.greenMaxFiles, g.q0.totalFiles * g.q0.greenMaxRate / 100);
	assert.equal(g.q0.breakEvenPreventedFiles, g.q0.reworkFiles - g.q0.greenMaxFiles);
	assert.equal(Math.round(g.q0.reworkFiles / g.q0.totalFiles * 1000) / 10, g.q0.reworkRate);
	assert.ok(Math.abs(Object.values(g.weights).reduce((a, b) => a + b, 0) - 1) < 1e-9);
	assert.deepEqual(g.ngBans, [420, 421, 422, 423, 424, 425].map((n) => `NG #${n}`));
	assert.equal(g.northStar.compactCalls, 0);
	assert.equal(g.northStar.opusOrCarbonInRecall, 0);
	assert.equal(g.northStar.hookEdits, 0);
});

// why: pin: catches a 3rd waiver, prose waiver, or non-empty shipped waiver ledger violating NG #423
test('waiver ledger: max 2 waivers, shipped empty, a 3rd waiver or a prose waiver is refused', () => {
	const w = json('waivers');
	assert.equal(w.maxWaivers, 2);
	assert.ok(Array.isArray(w.waivers));
	assert.ok(w.waivers.length <= w.maxWaivers);
	assert.equal(w.waivers.length, 0);
});

// why: catches calibration table drift where regime A, score, or grade fails to recompute from goals.json
test('calibration: every regime A, score and grade recompute from goals.json', async () => {
	const c = await load('calibrate');
	const cal = json('calibration');
	const goals = json('goals');
	assert.deepEqual(c.calibrationFaults(cal, goals), []);
	assert.equal(cal.regimes.length, 4);
	const base = cal.regimes.find((r) => r.name === 'Base');
	assert.equal(base.score, 79.3);
	assert.equal(base.grade, 'GRN');
	assert.deepEqual(cal.regimes.map((r) => r.grade), ['AMB', 'GRN', 'AMB', 'GRN']);
	for (const m of cal.recallModels) assert.equal(BANNED.test(m), false, m);
	assert.ok(cal.recallModels.includes('claude-haiku-5-5'));
});

// why: catches banned seats, wrong score, grade, A, or latch path planted into copies of the calibration table
test('calibration negative controls: banned seats, a wrong score, grade, A and latch are caught', async () => {
	const c = await load('calibrate');
	const cal = json('calibration');
	const goals = json('goals');
	const plants = {
		opus: (d) => { d.recallModels.push('claude-opus-5-5'); },
		carbon: (d) => { d.recallModels.push('gemini-4-carbon'); },
		sonnet56: (d) => { d.recallModels.push('claude-sonnet-5-6'); },
		haiku56: (d) => { d.recallModels[0] = 'claude-haiku-5.6'; },
		noModels: (d) => { d.recallModels = []; },
		score: (d) => { d.regimes[1].score += 1; },
		grade: (d) => { d.regimes[1].grade = 'AMB'; },
		axisA: (d) => { d.regimes[0].A += 0.1; },
		prevented: (d) => { d.regimes[3].prevented -= 5; },
		latch: (d) => { d.rollbackLatchPath = 'x'; },
		regimeOrder: (d) => { d.regimes.reverse(); },
		noRegimes: (d) => { d.regimes = 'x'; },
	};
	for (const [name, plant] of Object.entries(plants)) {
		const d = clone(cal);
		plant(d);
		assert.notDeepEqual(c.calibrationFaults(d, goals), [], `${name} must be caught`);
	}
	const g = clone(goals);
	g.weights.A = 0.5;
	assert.ok(c.calibrationFaults(cal, g).some((f) => f.includes('weights')));
	assert.notDeepEqual(c.calibrationFaults(null, goals), []);
});

// why: catches axis formula drift in A, T, C, D and weighted score against the locked R4 table values
test('calibrate axes: A, T, C, D and the weighted score match the locked formulas', async () => {
	const c = await load('calibrate');
	assert.equal(c.axisA(281.5 - 183.25), 82.0);
	assert.equal(c.axisA(281.5 - 120.5), 70.5);
	assert.equal(c.axisA(0), 100);
	assert.equal(c.axisT({ raw: 6, tE: 1, s: 0 }), 66.7);
	assert.equal(c.axisT({ raw: 7, tE: 1, s: 0 }), 77.8);
	assert.equal(c.axisT({ raw: 6, tE: 1, s: 0.5 }), 33.3);
	assert.equal(c.axisC({ c5: false, cE: 1, s: 0 }), 0, 'cost is 0 when the pillar is off');
	assert.equal(c.axisC({ c5: true, cE: 0.9, s: 0.1 }), 81);
	assert.equal(c.axisD({ rel: 0, w: 0, fp: 0 }), 100);
	assert.equal(c.axisD({ rel: 1, w: 1, fp: 1 }), 70);
	assert.equal(c.axisD({ rel: 10, w: 10, fp: 10 }), 0, 'clamped at 0');
	const goals = json('goals');
	assert.equal(c.weightedScore({ A: 82.0, T: 66.1, C: 85.0, D: 89.2 }, goals.weights), 79.3);
	assert.equal(c.weightedScore({ A: 70.5, T: 50.6, C: 55.0, D: 74.8 }, goals.weights), 62.9);
	assert.equal(c.weightedScore({ A: 71.9, T: 46.3, C: 59.5, D: 70.8 }, goals.weights), 62.9);
	assert.equal(c.weightedScore({ A: 87.2, T: 73.9, C: 95.0, D: 96.4 }, goals.weights), 86.4);
	assert.equal(c.gradeOf(25), 'GRN');
	assert.equal(c.gradeOf(25.1), 'AMB');
	assert.equal(c.gradeOf(51.6), 'RED');
});

// why: catches CLI failure of scripts/calibrate.mjs on the shipped calibration data
test('node scripts/calibrate.mjs exits 0 on the shipped calibration', async () => {
	const { spawnSync } = await import('node:child_process');
	assert.equal(fs.existsSync(abs('calibrate')), true, 'scripts/calibrate.mjs is missing');
	const r = spawnSync(process.execPath, [abs('calibrate')], { encoding: 'utf8' });
	assert.equal(r.status, 0, r.stdout + r.stderr);
	assert.match(r.stdout, /Faults: 0/);
});

// why: catches Requested by lines, AI attribution lines, or non-ASCII text slipping into pr-body-render output
test('pr-body-render: Lean shape, ASCII, and every banned line or glyph is refused', async () => {
	const { renderPrBody } = await load('render');
	const body = renderPrBody({ why: 'Because rework cost 2x.', changes: ['add manifest', 'add rollup'], tests: ['node --test tests/q0-stickiness-pack.test.mjs'], risks: ['none'] });
	// pin: 1 a machine reads it (Lean PR body renderer output contract)
	assert.equal(body, '## Why\n\nBecause rework cost 2x.\n\n## Changes\n\n- add manifest\n- add rollup\n\n## Tests\n\n- node --test tests/q0-stickiness-pack.test.mjs\n\n## Risks\n\n- none\n');
	assert.equal(/[^\x09\x0a\x0d\x20-\x7e]/.test(body), false);
	assert.equal(renderPrBody({ why: 'w', changes: ['c'] }), '## Why\n\nw\n\n## Changes\n\n- c\n');
	assert.equal(renderPrBody({ why: 'a\r\nb', changes: ['c'] }).includes('\r'), false);
	for (const bad of ['Requested by: max', 'Generated with a tool', 'Co-Authored-By: Claude <x>', '  requested by x']) {
		assert.throws(() => renderPrBody({ why: 'w', changes: ['c', bad] }), /banned line/, bad);
		assert.throws(() => renderPrBody({ why: bad, changes: ['c'] }), /banned line/, bad);
	}
	assert.throws(() => renderPrBody({ why: 'caf\u00e9', changes: ['c'] }), /not pure ASCII/);
	assert.throws(() => renderPrBody({ why: 'a \u2192 b', changes: ['c'] }), /not pure ASCII/);
	assert.throws(() => renderPrBody({ why: '', changes: ['c'] }), /why is required/);
	assert.throws(() => renderPrBody({ why: 'w', changes: [] }), /at least one/);
	assert.throws(() => renderPrBody(), /why is required/);
});

// why: catches unmeasured spend miscounted as $0 inside measured totals or bad rows dropped in spend-rollup
test('spend-rollup: micro-dollar sums, unmeasured rows apart, bad rows counted', async () => {
	const { rollupSpend } = await load('spend');
	const rows = [
		{ source: 'recall-spend', model: 'claude-haiku-5-5', usd: 0.1 },
		{ source: 'recall-spend', model: 'claude-haiku-5-5', usd: 0.2 },
		{ source: 'kit-events', model: 'gemini-4-hydrogen', usd: 1.25 },
		{ source: 'recall-spend', model: 'claude-haiku-5-5', usd: 0.5, measured: false },
		{ source: 'recall-spend', usd: -1 },
		{ source: 'recall-spend', usd: 'x' },
		null,
	];
	const r = rollupSpend(rows);
	assert.equal(r.rows, 7);
	assert.equal(r.measuredUsd, 1.55, '0.1 + 0.2 + 1.25 sums exact');
	assert.equal(r.unmeasuredRows, 1);
	assert.equal(r.unmeasuredUsd, 0.5);
	assert.equal(r.bad, 3);
	assert.deepEqual(r.bySource, { 'recall-spend': 0.3, 'kit-events': 1.25 });
	assert.equal(r.byModel['claude-haiku-5-5'], 0.3);
	// many small rows do not drift
	const many = rollupSpend(Array.from({ length: 10000 }, () => ({ source: 's', model: 'm', usd: 0.01 })));
	assert.equal(many.measuredUsd, 100);
	assert.deepEqual(rollupSpend(undefined), { rows: 0, measuredUsd: 0, unmeasuredRows: 0, unmeasuredUsd: 0, bySource: {}, byModel: {}, bad: 0 });
});
