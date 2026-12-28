// U17 (lane B): every build has a written plan file, and plan-check reads it before any unit runs, and reads the saved
// hand-back records against it.
import { test } from './harness.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import kitTemp from '../project/.claude/kit-temp.cjs';

kitTemp.sessionRoot();
const CHECK = fileURLToPath(new URL('../user/kit-tools/plan-check.mjs', import.meta.url));
const TEMPLATE = fileURLToPath(new URL('../user/skills/agent-team-build/templates/batch-plan.md', import.meta.url));
const SKILL = fileURLToPath(new URL('../user/skills/agent-team-build/SKILL.md', import.meta.url));

// The template's Units columns, in its order. `key` names the cell in a test; `head` is the header the template writes.
const COLS = [
	{ key: 'Id', head: 'Id' },
	{ key: 'Title', head: 'Title' },
	{ key: 'Files', head: 'Files (exact; mark new files)' },
	{ key: 'Tests', head: 'Tests to write first, and the failure each must show' },
	{ key: 'Done', head: 'Done when' },
	{ key: 'Risk', head: 'Risk' },
	{ key: 'Category', head: 'Category' },
	{ key: 'Tester', head: 'Tester' },
	{ key: 'Runs', head: 'Runs' },
	{ key: 'Built', head: 'Built by' },
];
const DEFAULTS = { Title: 't', Files: '`src/a.mjs`', Tests: 'x -> spec-1', Done: 'x', Risk: 'low', Category: 'logic', Tester: '', Runs: 'alone', Built: 'builder' };
const unit = (id, over = {}) => ({ Id: id, ...DEFAULTS, ...over });
// Builds a Units table from the given columns and rows; the separator row matches the header's width.
const planText = (rows, cols = COLS) => {
	const head = `| ${cols.map((c) => c.head).join(' | ')} |`;
	const sep = `|${cols.map(() => '---').join('|')}|`;
	const body = rows.map((r) => `| ${cols.map((c) => r[c.key]).join(' | ')} |`);
	return ['# Batch plan - x', '', '## Units', '', head, sep, ...body, '', '## Collision list', ''].join('\n');
};
// Runs plan-check on a plan text written to a temp git repo. A missing script fails here, with its name, not as a crash.
const run = (text) => {
	assert.ok(fs.existsSync(CHECK), 'user/kit-tools/plan-check.mjs is missing');
	const dir = kitTemp.makeTemp('plan-check-');
	spawnSync('git', ['init', '-q', '-b', 'main'], { cwd: dir });
	const file = path.join(dir, 'plan.md');
	fs.writeFileSync(file, text);
	return spawnSync(process.execPath, [CHECK, file], { cwd: dir, encoding: 'utf8' });
};
const out = (res) => res.stdout + res.stderr;

// why: catches a plan with no Units table passing, so a build starts with no written list of units to check.
test('P1 spec 1: a plan with no Units table is an error that names the Units table', () => {
	const res = run('# Batch plan - x\n\n## Collision list\n');
	assert.equal(res.status, 1, out(res));
	assert.match(out(res), /Units/);
});

// why: catches a Units table with a column missing passing, so a unit's files, runs, risk or tester goes unread.
for (const key of ['Id', 'Files', 'Runs', 'Risk', 'Tester']) {
	test(`P2 spec 1: a Units table without a ${key} column is an error that names the ${key} column`, () => {
		const res = run(planText([unit('U1')], COLS.filter((c) => c.key !== key)));
		assert.equal(res.status, 1, out(res));
		assert.match(out(res), new RegExp(`\\b${key}\\b`));
		assert.match(out(res), /column/i);
	});
}

// why: catches a unit with a blank Files cell passing, so a unit that names no file is built blind.
test('P3 spec 1: a unit row with an empty Files cell is an error that names the unit and Files', () => {
	const res = run(planText([unit('U1', { Files: '' })]));
	assert.equal(res.status, 1, out(res));
	assert.match(out(res), /U1/);
	assert.match(out(res), /Files/);
});

// why: catches a unit with a blank Runs cell passing, so its place among the parallel units is never decided.
test('P4 spec 1: a unit row with an empty Runs cell is an error that names the unit and Runs', () => {
	const res = run(planText([unit('U1', { Runs: '' })]));
	assert.equal(res.status, 1, out(res));
	assert.match(out(res), /U1/);
	assert.match(out(res), /Runs/);
});

// why: catches a Units table with no unit rows passing, so an empty plan starts a build with nothing in it.
test('P5 spec 1: a Units table with zero rows is an error that says no units', () => {
	const res = run(planText([]));
	assert.equal(res.status, 1, out(res));
	assert.match(out(res), /no units/i);
});

// why: catches a clean plan with two units kept apart by order and by running alone failing, which would block every correct plan.
test('P6 spec 1: a plan whose units all hold their cells and keep their files apart is ok', () => {
	const res = run(planText([
		unit('U1', { Files: '`src/a.mjs`', Runs: 'parallel' }),
		unit('U2', { Files: '`src/b.mjs`', Runs: 'parallel' }),
		unit('U3', { Files: '`src/a.mjs`', Runs: 'after U1' }),
	]));
	assert.equal(res.status, 0, out(res));
});

// why: catches two parallel units that share a file passing the plan, so the two builders collide on one file.
test('P7 spec 1: two parallel units that touch the same file are a fault that names both units and the file', () => {
	const res = run(planText([
		unit('U1', { Files: '`src/a.mjs`', Runs: 'parallel' }),
		unit('U2', { Files: '`src/a.mjs`', Runs: 'parallel' }),
	]));
	assert.equal(res.status, 1, out(res));
	assert.match(out(res), /U1 and U2/);
	assert.match(out(res), /src\/a\.mjs/);
});

// why: catches a unit that runs after a unit the plan does not hold passing, so its order points at nothing.
test('P8 spec 1: a unit that runs after an unknown unit is a fault that names it', () => {
	const res = run(planText([unit('U1', { Runs: 'after U9' })]));
	assert.equal(res.status, 1, out(res));
	assert.match(out(res), /U9/);
});

// why: catches a plan path that cannot be read being reported as a plan fault, which hides the real cause from the lead.
test('P9 spec 1: a plan file that cannot be read exits 2', () => {
	assert.ok(fs.existsSync(CHECK), 'user/kit-tools/plan-check.mjs is missing');
	const dir = kitTemp.makeTemp('plan-check-');
	const res = spawnSync(process.execPath, [CHECK, path.join(dir, 'no-such-plan.md')], { cwd: dir, encoding: 'utf8' });
	assert.equal(res.status, 2, out(res));
});

// why: catches the unfilled template passing, which would let a plan with blank Files cells start a build.
test('P10 spec 2: the batch-plan template as written is refused for its blank Files example row', () => {
	const res = run(fs.readFileSync(TEMPLATE, 'utf8'));
	assert.equal(res.status, 1, out(res));
	assert.match(out(res), /Files/);
});

// why: catches the template's own column layout drifting from what plan-check reads, which would refuse every plan built from it.
test('P11 spec 2: the batch-plan template with its example row filled passes plan-check', () => {
	const filled = fs.readFileSync(TEMPLATE, 'utf8').split('\n').map((l) => (l.startsWith('| U1 |')
		? '| U1 | t | `src/a.mjs` | x -> spec-2 | x | low | logic | | alone | builder |'
		: l)).join('\n');
	const res = run(filled);
	assert.equal(res.status, 0, out(res));
});


// why: guards rule:swarm-contract (SKILL.md drops the every-build-has-a-plan rule)
test('P13 spec 3: SKILL.md has one paragraph that says every build has a written plan file every agent reads', () => {
	const paragraphs = fs.readFileSync(SKILL, 'utf8').split(/\r?\n\s*\r?\n/);
	const hit = paragraphs.some((p) => /every build/i.test(p) && /plan file/i.test(p) && /every agent/i.test(p) && /\bread/i.test(p));
	assert.ok(hit, 'no paragraph says every build has a written plan file every agent reads');
});

// The records part (lead rulings): each record file is a whole hand-back, prose then RECORD: then JSONL. A record names
// its unit only by unit on its role line, compared exactly after trimming. A record with no unit is skipped with a
// warning line, not an error. An empty records folder passes; an unreadable one exits 2.
const RECORD_FIELDS = { id: 'K1', severity: 'low', status: 'red', where: '-', claim: 'c', proof: 'p', fix: '-' };
const handBack = (role, unit, clarity, extra = {}) => {
	const roleLine = { role, commit: '158ec54' };
	if (unit !== undefined) roleLine.unit = unit;
	if (clarity !== undefined) roleLine.clarity = clarity;
	return ['Prose the hand-back holds.', 'RECORD:', JSON.stringify(roleLine), JSON.stringify({ ...RECORD_FIELDS, ...extra })].join('\n');
};
// Runs plan-check with --records on a folder of .jsonl hand-backs, each written under its name. `folder` overrides the path.
const runWithRecords = (text, records, folder) => {
	assert.ok(fs.existsSync(CHECK), 'user/kit-tools/plan-check.mjs is missing');
	const dir = kitTemp.makeTemp('plan-check-rec-');
	spawnSync('git', ['init', '-q', '-b', 'main'], { cwd: dir });
	const file = path.join(dir, 'plan.md');
	fs.writeFileSync(file, text);
	const recDir = folder ?? path.join(dir, 'records');
	if (folder === undefined) {
		fs.mkdirSync(recDir);
		for (const [name, body] of Object.entries(records)) fs.writeFileSync(path.join(recDir, name), body);
	}
	return spawnSync(process.execPath, [CHECK, file, '--records', recDir], { cwd: dir, encoding: 'utf8' });
};

// why: catches a builder hand-back naming a unit the plan does not hold passing, so work outside the plan goes unseen.
test('R1 spec 1: a builder record naming a unit the plan does not hold is an error that names that unit', () => {
	const res = runWithRecords(planText([unit('U1')]), { 'rec1.jsonl': handBack('builder', 'U9') });
	assert.equal(res.status, 1, out(res));
	assert.match(out(res), /U9/);
});

// why: catches a tester hand-back naming a unit the plan does not hold passing, so a review of a missing unit goes unseen.
test('R2 spec 1: a tester record naming a unit the plan does not hold is an error that names that unit', () => {
	const res = runWithRecords(planText([unit('U1')]), { 'rec1.jsonl': handBack('tester', 'U9', 'clear') });
	assert.equal(res.status, 1, out(res));
	assert.match(out(res), /U9/);
});

// why: catches a checker hand-back naming a unit the plan does not hold passing, so a check of a missing unit goes unseen.
test('R3 spec 1: a checker record naming a unit the plan does not hold is an error that names that unit', () => {
	const res = runWithRecords(planText([unit('U1')]), { 'rec1.jsonl': handBack('checker', 'U9') });
	assert.equal(res.status, 1, out(res));
	assert.match(out(res), /U9/);
});

// why: catches a test-reviewer hand-back naming a unit the plan does not hold passing, so a review of a missing unit goes unseen.
test('R4 spec 1: a test-reviewer record naming a unit the plan does not hold is an error that names that unit', () => {
	const res = runWithRecords(planText([unit('U1')]), { 'rec1.jsonl': handBack('test-reviewer', 'U9', 'clear', { status: 'open' }) });
	assert.equal(res.status, 1, out(res));
	assert.match(out(res), /U9/);
});

// why: catches a builder that built U1 with no tester record for U1 passing, so an unreviewed unit ships untested.
test('R5 spec 1: a builder record for a unit with no tester record is an error that names the unit and the tester', () => {
	const res = runWithRecords(planText([unit('U1')]), { 'rec1.jsonl': handBack('builder', 'U1') });
	assert.equal(res.status, 1, out(res));
	assert.match(out(res), /U1/);
	assert.match(out(res), /tester/i);
});

// why: catches a complete set of builder and tester records for every unit being refused, which would block every good build.
test('R6 spec 1: a builder and a tester record for each unit in the plan is ok', () => {
	const res = runWithRecords(planText([unit('U1'), unit('U2')]), {
		'rec1.jsonl': handBack('builder', 'U1'),
		'rec2.jsonl': handBack('tester', 'U1', 'clear'),
		'rec3.jsonl': handBack('builder', 'U2'),
		'rec4.jsonl': handBack('tester', 'U2', 'clear'),
	});
	assert.equal(res.status, 0, out(res));
});

// why: catches a tester record alone for a unit being refused, when the rule only asks for a tester where a builder built it.
test('R7 spec 1: a tester record alone for U1 is ok', () => {
	const res = runWithRecords(planText([unit('U1')]), { 'rec1.jsonl': handBack('tester', 'U1', 'clear') });
	assert.equal(res.status, 0, out(res));
});

// why: catches two builders for one unit with one tester refused, which is a valid build with a rebuilt unit.
test('R8 spec 1: two builder records and one tester record for U1 are ok', () => {
	const res = runWithRecords(planText([unit('U1')]), {
		'rec1.jsonl': handBack('builder', 'U1'),
		'rec2.jsonl': handBack('builder', 'U1'),
		'rec3.jsonl': handBack('tester', 'U1', 'clear'),
	});
	assert.equal(res.status, 0, out(res));
});

// why: catches a unit id compared case-insensitively, which would let u1 pass as U1 and hide a record that names no unit in the plan.
test('R9 spec 1: a builder record naming u1 when the plan holds U1 is an error that names u1', () => {
	const res = runWithRecords(planText([unit('U1')]), { 'rec1.jsonl': handBack('builder', 'u1') });
	assert.equal(res.status, 1, out(res));
	assert.match(out(res), /u1/);
});

// why: catches a unit id with spaces around it being refused, when the rule trims the id before it compares.
test('R10 spec 1: a tester record whose unit has spaces around the id is ok when the id matches after trimming', () => {
	const res = runWithRecords(planText([unit('U1')]), { 'rec1.jsonl': handBack('tester', ' U1 ', 'clear') });
	assert.equal(res.status, 0, out(res));
});

// why: catches a hand-back with no unit on its role line being refused as a fault, when the lead ruled it is skipped.
test('R11 spec 1: a builder record with no unit is skipped with a warning line that names the file, and exits 0', () => {
	const res = runWithRecords(planText([unit('U1')]), { 'builder-u9.jsonl': handBack('builder', undefined) });
	assert.equal(res.status, 0, out(res));
	assert.match(out(res), /record without unit: builder-u9\.jsonl/);
});

// why: catches a file name that spells a unit being trusted over its role line, which would bind a record to the wrong unit.
test('R12 spec 1: a file named u9 whose tester role line says U1 is read as U1 and is ok', () => {
	const res = runWithRecords(planText([unit('U1')]), { 'u9.jsonl': handBack('tester', 'U1', 'clear') });
	assert.equal(res.status, 0, out(res));
});

// why: catches a unit named only in a finding line or in prose being read as the record's unit, which binds it to a unit the role line never named.
test('R13 spec 1: a record whose role line has no unit, but whose finding holds unit U9 and prose says U9, is skipped and exits 0', () => {
	const body = ['Prose that says Unit: U9 for this hand-back.', 'RECORD:', JSON.stringify({ role: 'builder', commit: '158ec54' }), JSON.stringify({ ...RECORD_FIELDS, unit: 'U9' })].join('\n');
	const res = runWithRecords(planText([unit('U1')]), { 'rec1.jsonl': body });
	assert.equal(res.status, 0, out(res));
	assert.match(out(res), /record without unit: rec1\.jsonl/);
});

// why: catches an empty records folder being refused, when a build with no records yet has nothing to check against.
test('R14 spec 1: an empty --records folder exits 0', () => {
	const res = runWithRecords(planText([unit('U1')]), {});
	assert.equal(res.status, 0, out(res));
});

// why: catches a records folder that cannot be read passing silently, which would show a clean check over records it never read.
test('R15 spec 1: an unreadable --records folder exits 2', () => {
	const dir = kitTemp.makeTemp('plan-check-rec-');
	const res = runWithRecords(planText([unit('U1')]), {}, path.join(dir, 'no-such-folder'));
	assert.equal(res.status, 2, out(res));
});

// why: guards the owner's pick of CI as the one source of any whole-branch measure, so no plan reruns it all (K356).
test('K356: a unit that measures the whole branch must name CI as its source, and is not locked without it', () => {
	const local = [
		['a local map run', { Done: 'whole-branch timings measured with node scripts/test-run.mjs --map' }],
		['a measure with no source', { Done: 'a whole-branch measure of every test is recorded' }],
		['a local map run in the test lines', { Tests: 'node scripts/test-run.mjs --map gives the whole-branch timings -> spec-1' }],
	];
	for (const [name, cells] of local) {
		const res = run(planText([unit('U1'), unit('U2', { ...cells, Files: '`src/b.mjs`', Runs: 'after U1' })]));
		assert.equal(res.status, 1, `${name}: ${out(res)}`);
		assert.match(out(res), /^fault: .*\bU2\b.*(\bCI\b|ci-measure)/m, name);
		assert.doesNotMatch(out(res), /^fault: .*\bU1\b/m, `${name}: the unit with no measure is faulted`);
	}
	// A CI source passes, and so do a run of named tests and a whole-branch step that measures nothing.
	for (const done of ['whole-branch timings measured in CI and merged by ci-measure.mjs', 'node --test tests/a.test.mjs passes', 'the whole-branch sweep report is filed']) {
		const res = run(planText([unit('U1', { Done: done })]));
		assert.equal(res.status, 0, `${done}: ${out(res)}`);
	}
	const dir = kitTemp.makeTemp('plan-check-measure-');
	spawnSync('git', ['init', '-q', '-b', 'main'], { cwd: dir });
	const file = path.join(dir, 'plan.md');
	fs.writeFileSync(file, planText([unit('U1', local[0][1])]));
	const locked = spawnSync(process.execPath, [CHECK, file, '--lock', 'U1'], { cwd: dir, encoding: 'utf8' });
	assert.equal(locked.status, 1, out(locked));
	assert.match(out(locked), /not locked: U1/);
	assert.equal(fs.existsSync(`${file}.locks.json`), false, 'a faulted plan wrote a lock');
});

// why: catches the bare word CI passing a local measure that says CI is not its source.
test('F10: a local map run that only mentions CI is not locked', () => {
	const lock = (done) => {
		const dir = kitTemp.makeTemp('plan-check-measure-');
		spawnSync('git', ['init', '-q', '-b', 'main'], { cwd: dir });
		const file = path.join(dir, 'plan.md');
		fs.writeFileSync(file, planText([unit('U1', { Done: done })]));
		const res = spawnSync(process.execPath, [CHECK, file, '--lock', 'U1'], { cwd: dir, encoding: 'utf8' });
		return { res, wrote: fs.existsSync(`${file}.locks.json`) };
	};
	for (const done of ['whole-branch timings from node user/kit-tools/ci-measure.mjs', 'whole-branch timings measured in CI']) {
		const control = lock(done);
		assert.equal(control.res.status, 0, `${done}: ${out(control.res)}`);
	}
	for (const done of [
		'node scripts/test-run.mjs --map locally, CI is not the source',
		'node scripts/test-run.mjs --map locally, ci-measure.mjs is not the source',
		'whole-branch timings measured locally, CI is not the source',
	]) {
		const { res, wrote } = lock(done);
		assert.equal(res.status, 1, `${done}: ${out(res)}`);
		assert.equal(wrote, false, `${done}: a faulted plan wrote a lock`);
	}
});

// why: catches a line break in a cell hiding a local whole-branch measure from the check.
test('F11: a whole-branch measure split by a line break in its cell is not locked', () => {
	const lock = (done) => {
		const dir = kitTemp.makeTemp('plan-check-measure-');
		spawnSync('git', ['init', '-q', '-b', 'main'], { cwd: dir });
		const file = path.join(dir, 'plan.md');
		fs.writeFileSync(file, planText([unit('U1', { Done: done })]));
		const res = spawnSync(process.execPath, [CHECK, file, '--lock', 'U1'], { cwd: dir, encoding: 'utf8' });
		return { res, wrote: fs.existsSync(`${file}.locks.json`) };
	};
	const split = lock('whole-branch<br>timings measured on this PC');
	assert.equal(split.res.status, 1, out(split.res));
	assert.equal(split.wrote, false, 'a faulted plan wrote a lock');
	// A line break between two clean clauses joins no measure out of them.
	for (const done of ['per-test timings recorded<br>the whole-branch sweep report is filed', 'the whole-branch sweep report is filed<br>per-test timings recorded']) {
		const clean = lock(done);
		assert.equal(clean.res.status, 0, `${done}: ${out(clean.res)}`);
	}
});

// why: catches plan-check run from another folder (U4 budgetFaults)
test('plan-check run from another folder', () => {
	const dir = kitTemp.makeTemp('plan-check-');
	spawnSync('git', ['init', '-q', '-b', 'main'], { cwd: dir });
	fs.mkdirSync(path.join(dir, 'src'));
	fs.writeFileSync(path.join(dir, 'src', 'dup.mjs'), 'aa\naa\nzz\n');
	const elsewhere = kitTemp.makeTemp('plan-check-cwd-');
	const at = (was) => {
		const file = path.join(dir, `plan-${was}.md`);
		fs.writeFileSync(file, planText([unit('U1', { Tests: `pin: x -> spec-1 [planted: src/dup.mjs \\| ${was} \\| bb]` })]));
		return spawnSync(process.execPath, [CHECK, file], { cwd: elsewhere, encoding: 'utf8' });
	};
	const twice = at('aa');
	assert.equal(twice.status, 1, out(twice));
	assert.match(out(twice), /fault: unit U1 .*src\/dup\.mjs occurs 2 times/);
	// Control: a was text that occurs once is no fault, from the same folder.
	const once = at('zz');
	assert.equal(once.status, 0, out(once));
	assert.doesNotMatch(out(once), /planted/);
});

// why: catches plan-check testOf on Pin, Guard, Doc and Behavioral lines and `bypass+repeat:` (U4 each)
test('plan-check testOf on Pin, Guard, Doc and Behavioral lines and `bypass+repeat:`', async () => {
	assert.ok(fs.existsSync(CHECK), 'user/kit-tools/plan-check.mjs is missing');
	const { pathToFileURL } = await import('node:url');
	const { testOf } = await import(pathToFileURL(CHECK).href);
	const plain = (name, rule, kind) => ({ name, rule, kind, tag: null, planted: null });
	assert.deepEqual(testOf('pin: a thing stays -> S1'), plain('pin: a thing stays', 'S1', 'pin'));
	assert.deepEqual(testOf('Guard proof: a refused call -> S2'), plain('Guard proof: a refused call', 'S2', 'guard'));
	assert.deepEqual(testOf('bypass: another shell -> S3'), plain('bypass: another shell', 'S3', 'guard'));
	assert.deepEqual(testOf('repeat: twice the same -> S4'), plain('repeat: twice the same', 'S4', 'guard'));
	assert.deepEqual(testOf('bypass+repeat: both in one -> S5'), plain('bypass+repeat: both in one', 'S5', 'guard'));
	assert.deepEqual(testOf('fail-closed: logged -> S6'), plain('fail-closed: logged', 'S6', 'guard'));
	assert.deepEqual(testOf('fail-open: logged -> S7'), plain('fail-open: logged', 'S7', 'guard'));
	assert.deepEqual(testOf('doc claim: the doc says it -> S8'), plain('doc claim: the doc says it', 'S8', 'wiring'));
	assert.deepEqual(testOf('a plain behaviour -> S9'), plain('a plain behaviour', 'S9', 'behavioral'));
	assert.deepEqual(
		testOf('[kind:guard] bypass: a case that still holds -> S1 [planted: src/x.mjs | old text | new text]'),
		{ name: 'bypass: a case that still holds', rule: 'S1', kind: 'guard', tag: 'guard', planted: { file: 'src/x.mjs', was: 'old text', to: 'new text' } },
	);
});

// why: catches plan-check `[kind:pin]` on a guard line (U4 mismatch)
test('plan-check `[kind:pin]` on a guard line', () => {
	const res = run(planText([unit('U1', { Tests: '[kind:pin] bypass: a case that holds -> spec-1' })]));
	assert.equal(res.status, 1, out(res));
	assert.match(out(res), /fault: unit U1 .*is tagged \[kind:pin\] .*reads as guard/);
	// Control: the matching tag is no fault.
	const same = run(planText([unit('U1', { Tests: '[kind:guard] bypass: a case that holds -> spec-1' })]));
	assert.doesNotMatch(out(same), /is tagged/);
});

// why: catches plan-check with a missing to.planted file (U4 fault)
test('plan-check with a missing to.planted file', () => {
	const res = run(planText([unit('U1', { Tests: 'pin: x -> spec-1 [planted: src/nope.mjs \\| aa \\| bb]' })]));
	assert.equal(res.status, 1, out(res));
	assert.match(out(res), /fault: unit U1 .*src\/nope\.mjs does not exist/);
});

// why: catches plan-check run with the --lock-rows flag (U4 writes)
test('plan-check run with the --lock-rows flag', () => {
	const make = (extra) => {
		const dir = kitTemp.makeTemp('plan-check-');
		spawnSync('git', ['init', '-q', '-b', 'main'], { cwd: dir });
		spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'commit.gpgsign=false', 'commit', '--allow-empty', '-q', '-m', 'x'], { cwd: dir });
		const file = path.join(dir, 'plan.md');
		fs.writeFileSync(file, `${planText([unit('U1')])}\n- **Rows: R1**\n${extra}`);
		const res = spawnSync(process.execPath, [CHECK, file, '--lock-rows'], { cwd: dir, encoding: 'utf8' });
		return { dir, file, res, gate: path.join(dir, '.git', 'kit-gate-lock.json') };
	};
	const none = make('\nScore gate: none\n');
	assert.equal(none.res.status, 0, out(none.res));
	assert.ok(fs.existsSync(`${none.file}.locks.json`), 'the rows lock is still written');
	assert.ok(fs.existsSync(none.gate), `the gate lock is written: ${out(none.res)}`);
	assert.deepEqual(JSON.parse(fs.readFileSync(none.gate, 'utf8')), { plan: 'none', branch: 'main' });
	// Control: a plan with no such line locks its rows and writes no gate lock.
	const absent = make('');
	assert.equal(absent.res.status, 0, out(absent.res));
	assert.equal(fs.existsSync(absent.gate), false, 'no Score gate: none line, no gate lock');
});

// why: catches plan-check run with the --unlock-gate flag (U4 removes)
test('plan-check run with the --unlock-gate flag', () => {
	const dir = kitTemp.makeTemp('plan-check-');
	spawnSync('git', ['init', '-q', '-b', 'main'], { cwd: dir });
	const file = path.join(dir, 'plan.md');
	fs.writeFileSync(file, planText([unit('U1')]));
	fs.mkdirSync(path.join(dir, '.kit'));
	const repoLock = path.join(dir, '.kit', 'gate-lock.json');
	const commonLock = path.join(dir, '.git', 'kit-gate-lock.json');
	fs.writeFileSync(repoLock, '{"plan":"none"}\n');
	fs.writeFileSync(commonLock, '{"plan":"none"}\n');
	const first = spawnSync(process.execPath, [CHECK, file, '--unlock-gate'], { cwd: dir, encoding: 'utf8' });
	assert.equal(first.status, 0, out(first));
	assert.match(first.stdout, /unlocked: .*gate-lock\.json/);
	assert.equal(first.stdout.match(/^unlocked: /gm).length, 2, first.stdout);
	assert.equal(fs.existsSync(repoLock) || fs.existsSync(commonLock), false, 'both gate lock files are removed');
	// Control: a second run finds none and still exits 0.
	const second = spawnSync(process.execPath, [CHECK, file, '--unlock-gate'], { cwd: dir, encoding: 'utf8' });
	assert.equal(second.status, 0, out(second));
	assert.match(second.stdout, /no gate lock/);
	// --predict-retests: one stdout line per retest line, nothing written, and a plan with none prints nothing.
	const retestFile = path.join(dir, 'retest-plan.md');
	fs.writeFileSync(retestFile, planText([
		unit('U7n'),
		unit('U2r', { Files: '`tests/a.test.mjs`', Tests: 'retest: ci-fix reruns clean -> spec-1' }),
	]));
	const listed = fs.readdirSync(dir).sort();
	const predicted = spawnSync(process.execPath, [CHECK, retestFile, '--predict-retests'], { cwd: dir, encoding: 'utf8' });
	assert.equal(predicted.status, 0, out(predicted));
	assert.match(predicted.stdout, /^retest: U2r: .*ci-fix.*$/m);
	assert.equal(predicted.stdout.match(/^retest: /gm).length, 1, predicted.stdout);
	assert.doesNotMatch(predicted.stdout, /U7n/);
	assert.deepEqual(fs.readdirSync(dir).sort(), listed, 'the prediction wrote a file');
	// Control: a plan with no retest line prints nothing and exits 0.
	const none = spawnSync(process.execPath, [CHECK, file, '--predict-retests'], { cwd: dir, encoding: 'utf8' });
	assert.equal(none.status, 0, out(none));
	assert.equal(none.stdout.trim(), '', 'no retest line, no output');
});

// why: catches repeat: plan-check --lock-rows run twice in a row (U4 same)
test('repeat: plan-check --lock-rows run twice in a row', () => {
	const dir = kitTemp.makeTemp('plan-check-');
	spawnSync('git', ['init', '-q', '-b', 'main'], { cwd: dir });
	spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'commit.gpgsign=false', 'commit', '--allow-empty', '-q', '-m', 'x'], { cwd: dir });
	const file = path.join(dir, 'plan.md');
	fs.writeFileSync(file, `${planText([unit('U1')])}\n- **Rows: R1**\n\nScore gate: none\n`);
	const gate = path.join(dir, '.git', 'kit-gate-lock.json');
	const lock = () => spawnSync(process.execPath, [CHECK, file, '--lock-rows'], { cwd: dir, encoding: 'utf8' });
	const first = lock();
	assert.equal(first.status, 0, out(first));
	assert.ok(fs.existsSync(gate), `the gate lock is written: ${out(first)}`);
	const before = [fs.readFileSync(gate), fs.readFileSync(`${file}.locks.json`)];
	const second = lock();
	assert.equal(second.status, 0, out(second));
	assert.ok(fs.readFileSync(gate).equals(before[0]), 'the gate lock changed on the second run');
	assert.ok(fs.readFileSync(`${file}.locks.json`).equals(before[1]), 'the rows lock changed on the second run');
});

// why: catches fail-closed: plan-check given an unreadable gate lock refuses and it is logged (U4 B3-5)
test('fail-closed: plan-check given an unreadable gate lock refuses and it is logged', () => {
	const bad = {
		'bad JSON': (p) => fs.writeFileSync(p, '{not json'),
		'an array': (p) => fs.writeFileSync(p, '[]'),
		'a folder': (p) => fs.mkdirSync(p),
	};
	for (const [what, plant] of Object.entries(bad)) {
		const dir = kitTemp.makeTemp('plan-check-');
		spawnSync('git', ['init', '-q', '-b', 'main'], { cwd: dir });
		spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'commit.gpgsign=false', 'commit', '--allow-empty', '-q', '-m', 'x'], { cwd: dir });
		const file = path.join(dir, 'plan.md');
		fs.writeFileSync(file, `${planText([unit('U1')])}\n- **Rows: R1**\n\nScore gate: none\n`);
		fs.mkdirSync(path.join(dir, '.kit'));
		plant(path.join(dir, '.kit', 'gate-lock.json'));
		const res = spawnSync(process.execPath, [CHECK, file, '--lock-rows'], { cwd: dir, encoding: 'utf8' });
		assert.equal(res.status, 1, `${what}: ${out(res)}`);
		assert.match(res.stdout, /fault: the gate lock .*gate-lock\.json is corrupt or unreadable/, what);
		assert.equal(fs.existsSync(`${file}.locks.json`), false, `${what}: a refused run wrote the rows lock`);
		assert.equal(fs.existsSync(path.join(dir, '.git', 'kit-gate-lock.json')), false, `${what}: a refused run wrote the gate lock`);
	}
});

// why: catches plan-check --lock-rows beside a gate lock that does not read plan none (U4c the)
// planted: {"file":"user/kit-tools/plan-check.mjs","was":"if (!isPlainGateLock(held)) return","to":"if (false) return"}
test('plan-check --lock-rows beside a gate lock that does not read plan none', () => {
	const make = (heldText) => {
		const dir = kitTemp.makeTemp('plan-check-');
		spawnSync('git', ['init', '-q', '-b', 'main'], { cwd: dir });
		spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'commit.gpgsign=false', 'commit', '--allow-empty', '-q', '-m', 'x'], { cwd: dir });
		const file = path.join(dir, 'plan.md');
		fs.writeFileSync(file, `${planText([unit('U1')])}\n- **Rows: R1**\n\nScore gate: none\n`);
		const gate = path.join(dir, '.git', 'kit-gate-lock.json');
		if (heldText !== null) fs.writeFileSync(gate, heldText);
		const res = spawnSync(process.execPath, [CHECK, file, '--lock-rows'], { cwd: dir, encoding: 'utf8' });
		return { res, gate };
	};
	const HELD = '{"plan":"x","startedCommit":"abc"}';
	const held = make(HELD);
	assert.equal(held.res.status, 0, out(held.res));
	assert.match(held.res.stdout, /not locked/);
	assert.equal(fs.readFileSync(held.gate, 'utf8'), HELD, 'the other plan\'s gate lock was changed');
	// Control: with no lock file, the plan none lock is written.
	const fresh = make(null);
	assert.equal(fresh.res.status, 0, out(fresh.res));
	assert.equal(JSON.parse(fs.readFileSync(fresh.gate, 'utf8')).plan, 'none');
});

// why: catches plan-check --unlock-gate with a lock of another plan or a corrupt lock beside a plan none lock (U4c the)
// planted: {"file":"user/kit-tools/plan-check.mjs","was":"held.plan === 'none' &&","to":"true &&"}
test('plan-check --unlock-gate with a lock of another plan or a corrupt lock beside a plan none lock', () => {
	const make = () => {
		const dir = kitTemp.makeTemp('plan-check-');
		spawnSync('git', ['init', '-q', '-b', 'main'], { cwd: dir });
		const file = path.join(dir, 'plan.md');
		fs.writeFileSync(file, planText([unit('U1')]));
		fs.mkdirSync(path.join(dir, '.kit'));
		return { dir, file };
	};
	const run = (r) => spawnSync(process.execPath, [CHECK, r.file, '--unlock-gate'], { cwd: r.dir, encoding: 'utf8' });
	const r = make();
	const plain = path.join(r.dir, '.kit', 'gate-lock.json');
	const other = path.join(r.dir, '.git', 'kit-gate-lock.json');
	const corrupt = path.join(r.dir, '.kit', 'kit-gate-lock.json');
	fs.writeFileSync(plain, '{"plan":"none"}\n');
	fs.writeFileSync(other, '{"plan":"x","startedCommit":"abc"}');
	fs.writeFileSync(corrupt, '{not json');
	const before = [fs.readFileSync(other), fs.readFileSync(corrupt)];
	const res = run(r);
	assert.equal(fs.existsSync(plain), false, `the plain lock stays: ${out(res)}`);
	assert.match(res.stdout, /^unlocked: .*[\\/]\.kit[\\/]gate-lock\.json$/m);
	assert.ok(fs.existsSync(other) && fs.readFileSync(other).equals(before[0]), 'the other plan\'s lock was changed or removed');
	assert.ok(fs.existsSync(corrupt) && fs.readFileSync(corrupt).equals(before[1]), 'the corrupt lock was changed or removed');
	assert.equal(res.stdout.match(/^not unlocked: /gm)?.length, 2, out(res));
	assert.match(res.stdout, /^not unlocked: .*[\\/]\.git[\\/]kit-gate-lock\.json$/m);
	assert.match(res.stdout, /^not unlocked: .*[\\/]\.kit[\\/]kit-gate-lock\.json$/m);
	assert.equal(res.status, 1, out(res));
	// Control: a repo with only the plain lock exits 0 and removes it.
	const solo = make();
	const soloLock = path.join(solo.dir, '.kit', 'gate-lock.json');
	fs.writeFileSync(soloLock, '{"plan":"none"}\n');
	const done = run(solo);
	assert.equal(done.status, 0, out(done));
	assert.equal(fs.existsSync(soloLock), false);
	// Foreign locks that must be kept: another plan with no startedCommit, and a plan none lock whose gate has started.
	for (const [what, text] of [['another plan', '{"plan":"x"}'], ['a started gate', '{"plan":"none","startedCommit":"abc"}']]) {
		const f = make();
		const keep = path.join(f.dir, '.git', 'kit-gate-lock.json');
		const plainOne = path.join(f.dir, '.kit', 'gate-lock.json');
		fs.writeFileSync(keep, text);
		fs.writeFileSync(plainOne, '{"plan":"none","branch":"main"}\n');
		const got = run(f);
		assert.ok(fs.existsSync(keep) && fs.readFileSync(keep, 'utf8') === text, `${what}: the lock was changed or removed: ${out(got)}`);
		assert.match(got.stdout, /^not unlocked: .*[\\/]\.git[\\/]kit-gate-lock\.json$/m, what);
		assert.equal(got.status, 1, `${what}: ${out(got)}`);
		assert.equal(fs.existsSync(plainOne), false, `${what}: the plain lock stays`);
		assert.match(got.stdout, /^unlocked: .*[\\/]\.kit[\\/]gate-lock\.json$/m, what);
	}
});

// why: catches --unlock-gate or --lock-rows removing or overwriting another branch's plain plan none lock
test('plan-check leaves another branch\'s plain plan none lock alone under --unlock-gate and --lock-rows', () => {
	const repo = (branch) => {
		const dir = kitTemp.makeTemp('plan-check-');
		spawnSync('git', ['init', '-q', '-b', branch], { cwd: dir });
		spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'commit.gpgsign=false', 'commit', '--allow-empty', '-q', '-m', 'x'], { cwd: dir });
		fs.mkdirSync(path.join(dir, '.kit'));
		const file = path.join(dir, 'plan.md');
		fs.writeFileSync(file, `${planText([unit('U1')])}\n- **Rows: R1**\n\nScore gate: none\n`);
		return { dir, file };
	};
	const unlock = (r) => spawnSync(process.execPath, [CHECK, r.file, '--unlock-gate'], { cwd: r.dir, encoding: 'utf8' });
	// a: HEAD is on main, the lock names other-branch: it stays, and the run says so and exits non-zero.
	const a = repo('main');
	const aLock = path.join(a.dir, '.kit', 'gate-lock.json');
	fs.writeFileSync(aLock, '{"plan":"none","branch":"other-branch"}\n');
	const resA = unlock(a);
	assert.ok(fs.existsSync(aLock), `another branch's plain lock was removed: ${out(resA)}`);
	assert.match(resA.stdout, /^not unlocked: .*[\\/]\.kit[\\/]gate-lock\.json$/m, out(resA));
	assert.notEqual(resA.status, 0, out(resA));
	// b: controls, a lock of the current branch and a lock with no branch field, are removed and say unlocked.
	for (const [what, text] of [['the current branch', '{"plan":"none","branch":"main"}\n'], ['no branch field', '{"plan":"none"}\n']]) {
		const r = repo('main');
		const lock = path.join(r.dir, '.kit', 'gate-lock.json');
		fs.writeFileSync(lock, text);
		const res = unlock(r);
		assert.equal(fs.existsSync(lock), false, `control, ${what}: the lock stays: ${out(res)}`);
		assert.match(res.stdout, /^unlocked: .*[\\/]\.kit[\\/]gate-lock\.json$/m, `control, ${what}: ${out(res)}`);
	}
	// c: --lock-rows on a plan that says Score gate: none leaves another branch's plain lock as its bytes are.
	const c = repo('main');
	const cLock = path.join(c.dir, '.git', 'kit-gate-lock.json');
	const OTHER = '{"plan":"none","branch":"other-branch"}\n';
	fs.writeFileSync(cLock, OTHER);
	const resC = spawnSync(process.execPath, [CHECK, c.file, '--lock-rows'], { cwd: c.dir, encoding: 'utf8' });
	assert.equal(fs.readFileSync(cLock, 'utf8'), OTHER, `--lock-rows overwrote another branch's plain lock: ${out(resC)}`);
	assert.match(resC.stdout, /not locked: gate/, out(resC));
});

// why: catches fail-closed: plan-check --lock-rows beside a plan none lock that carries a startedCommit (U4d the)
test('fail-closed: plan-check --lock-rows beside a plan none lock that carries a startedCommit', () => {
	const make = (heldText) => {
		const dir = kitTemp.makeTemp('plan-check-');
		spawnSync('git', ['init', '-q', '-b', 'main'], { cwd: dir });
		spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'commit.gpgsign=false', 'commit', '--allow-empty', '-q', '-m', 'x'], { cwd: dir });
		const file = path.join(dir, 'plan.md');
		fs.writeFileSync(file, `${planText([unit('U1')])}\n- **Rows: R1**\n\nScore gate: none\n`);
		const gate = path.join(dir, '.git', 'kit-gate-lock.json');
		if (heldText !== null) fs.writeFileSync(gate, heldText);
		const res = spawnSync(process.execPath, [CHECK, file, '--lock-rows'], { cwd: dir, encoding: 'utf8' });
		return { res, gate };
	};
	const HELD = '{"plan":"none","startedCommit":"abc"}';
	const held = make(HELD);
	assert.equal(fs.readFileSync(held.gate, 'utf8'), HELD, 'a started plan none lock was rewritten');
	assert.match(held.res.stdout, /^not locked/m, out(held.res));
	// Control: with no lock file, the plan none lock is written.
	const fresh = make(null);
	assert.equal(JSON.parse(fs.readFileSync(fresh.gate, 'utf8')).plan, 'none');
});

// why: catches repeat: plan-check --lock-rows run twice beside a started plan none lock (U4d the)
// planted: {"file":"user/kit-tools/plan-check.mjs","was":"if (!isPlainGateLock(held)) return","to":"if (false) return"}
test('repeat: plan-check --lock-rows run twice beside a started plan none lock', () => {
	const dir = kitTemp.makeTemp('plan-check-');
	spawnSync('git', ['init', '-q', '-b', 'main'], { cwd: dir });
	spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'commit.gpgsign=false', 'commit', '--allow-empty', '-q', '-m', 'x'], { cwd: dir });
	const file = path.join(dir, 'plan.md');
	fs.writeFileSync(file, `${planText([unit('U1')])}\n- **Rows: R1**\n\nScore gate: none\n`);
	const gate = path.join(dir, '.git', 'kit-gate-lock.json');
	const HELD = '{"plan":"none","startedCommit":"abc"}';
	fs.writeFileSync(gate, HELD);
	for (const round of ['first', 'second']) {
		const res = spawnSync(process.execPath, [CHECK, file, '--lock-rows'], { cwd: dir, encoding: 'utf8' });
		assert.equal(fs.readFileSync(gate, 'utf8'), HELD, `the started lock changed on the ${round} run`);
		assert.match(res.stdout, /^not locked: gate, .*kit-gate-lock\.json is another lock$/m, `${round} run: ${out(res)}`);
	}
});

// why: catches plan-check on a plan whose units change a graded file and that has no "Score gate:" line (U4b fault)
test('plan-check on a plan whose units change a graded file and that has no "Score gate:" line', () => {
	const dir = kitTemp.makeTemp('plan-check-');
	spawnSync('git', ['init', '-q', '-b', 'main'], { cwd: dir });
	fs.mkdirSync(path.join(dir, 'scripts'));
	fs.writeFileSync(path.join(dir, 'scripts', 'recall.mjs'), 'const GRADED = /^scripts\\//;\n');
	const file = path.join(dir, 'plan.md');
	fs.writeFileSync(file, planText([unit('U1', { Files: '`scripts/a.mjs`' })]));
	const res = spawnSync(process.execPath, [CHECK, file], { cwd: dir, encoding: 'utf8' });
	assert.equal(res.status, 1, out(res));
	assert.match(res.stdout, /^fault: .*Score gate: fires for U1/m, out(res));
});

// why: catches plan-check on a plan with "Score gate: none" and no graded file in its units (U4b no)
test('plan-check on a plan with "Score gate: none" and no graded file in its units', () => {
	const dir = kitTemp.makeTemp('plan-check-');
	spawnSync('git', ['init', '-q', '-b', 'main'], { cwd: dir });
	fs.mkdirSync(path.join(dir, 'scripts'));
	fs.writeFileSync(path.join(dir, 'scripts', 'recall.mjs'), 'const GRADED = /^scripts\\//;\n');
	const file = path.join(dir, 'plan.md');
	fs.writeFileSync(file, `${planText([unit('U1', { Files: '`src/a.mjs`' })])}\nScore gate: none\n`);
	const res = spawnSync(process.execPath, [CHECK, file], { cwd: dir, encoding: 'utf8' });
	assert.equal(res.status, 0, out(res));
	assert.doesNotMatch(out(res), /score gate/i, out(res));
	// A none line beside a graded file disagrees with the units.
	const graded = path.join(dir, 'graded.md');
	fs.writeFileSync(graded, `${planText([unit('U1', { Files: '`scripts/a.mjs`' })])}\nScore gate: none\n`);
	const bad = spawnSync(process.execPath, [CHECK, graded], { cwd: dir, encoding: 'utf8' });
	assert.equal(bad.status, 1, out(bad));
	assert.match(bad.stdout, /^fault: .*Score gate: fires for U1/m, out(bad));
});

// why: catches plan-check --list on a list where a Rows id repeats a closed idea under another id (U4b fault)
test('plan-check --list on a list where a Rows id repeats a closed idea under another id', () => {
	const dir = kitTemp.makeTemp('plan-check-');
	spawnSync('git', ['init', '-q', '-b', 'main'], { cwd: dir });
	fs.mkdirSync(path.join(dir, 'docs', 'evals'), { recursive: true });
	fs.writeFileSync(path.join(dir, 'docs', 'evals', 'rejected-ideas.jsonl'), `${JSON.stringify({ id: 'R9', title: 'Cap every build at one sweep', reason: 'x', source: 'x' })}\n`);
	const file = path.join(dir, 'plan.md');
	fs.writeFileSync(file, `${planText([unit('U1')])}\n- **Rows**: K1, K2\n`);
	const list = path.join(dir, 'list.jsonl');
	fs.writeFileSync(list, `${JSON.stringify({ id: 'K1', title: 'Something new' })}\n${JSON.stringify({ id: 'K2', title: 'cap every build at one sweep' })}\n`);
	const res = spawnSync(process.execPath, [CHECK, file, '--list', list], { cwd: dir, encoding: 'utf8' });
	assert.equal(res.status, 1, out(res));
	const faults = res.stdout.split('\n').filter((l) => l.startsWith('fault:'));
	assert.ok(faults.some((l) => /K2/.test(l) && /R9/.test(l)), `no fault names K2 and R9: ${out(res)}`);
	assert.ok(!faults.some((l) => /K1/.test(l)), `a fault names K1: ${out(res)}`);
});

// why: catches a hyphen or dotted Rows id such as K-12 or K12.1 escaping the --list repeat check, so its repeat passes
test('plan-check --list reports a hyphen or dotted Rows id that repeats a closed idea, as a plain id does', () => {
	const run = (rowId, title) => {
		const dir = kitTemp.makeTemp('plan-check-');
		spawnSync('git', ['init', '-q', '-b', 'main'], { cwd: dir });
		fs.mkdirSync(path.join(dir, 'docs', 'evals'), { recursive: true });
		fs.writeFileSync(path.join(dir, 'docs', 'evals', 'rejected-ideas.jsonl'), `${JSON.stringify({ id: 'R9', title: 'Cap every build at one sweep', reason: 'x', source: 'x' })}\n`);
		const file = path.join(dir, 'plan.md');
		fs.writeFileSync(file, `${planText([unit('U1')])}\n- **Rows**: ${rowId}\n`);
		const list = path.join(dir, 'list.jsonl');
		fs.writeFileSync(list, `${JSON.stringify({ id: rowId, title })}\n`);
		return spawnSync(process.execPath, [CHECK, file, '--list', list], { cwd: dir, encoding: 'utf8' });
	};
	const reports = (res, rowId) => res.status === 1 && res.stdout.split('\n').some((l) => l.startsWith('fault:') && l.includes(`row ${rowId} repeats a closed idea`) && l.includes('R9'));
	const repeated = 'cap every build at one sweep';
	const plain = run('K12', repeated);
	assert.ok(reports(plain, 'K12'), `the plain id K12 with a closed title was not reported: ${out(plain)}`);
	const hyphen = run('K-12', repeated);
	assert.ok(reports(hyphen, 'K-12'), `the hyphen id K-12 with a closed title was not reported: ${out(hyphen)}`);
	const dotted = run('K12.1', repeated);
	assert.ok(reports(dotted, 'K12.1'), `the dotted id K12.1 with a closed title was not reported: ${out(dotted)}`);
	const control = run('K-13', 'Something new');
	assert.equal(control.status, 0, `control: a new hyphen id with a new title was refused: ${out(control)}`);
	assert.doesNotMatch(control.stdout, /^fault:/m, `control: a new hyphen id with a new title was reported: ${out(control)}`);
});

// why: catches plan-check --list on a list where no Rows id repeats a closed idea (U4b no)
test('plan-check --list on a list where no Rows id repeats a closed idea', () => {
	const dir = kitTemp.makeTemp('plan-check-');
	spawnSync('git', ['init', '-q', '-b', 'main'], { cwd: dir });
	fs.mkdirSync(path.join(dir, 'docs', 'evals'), { recursive: true });
	fs.writeFileSync(path.join(dir, 'docs', 'evals', 'rejected-ideas.jsonl'), `${JSON.stringify({ id: 'R9', title: 'Cap every build at one sweep', reason: 'x', source: 'x' })}\n`);
	const file = path.join(dir, 'plan.md');
	fs.writeFileSync(file, `${planText([unit('U1')])}\n- **Rows**: K1, K2\n`);
	const list = path.join(dir, 'list.jsonl');
	// K3 repeats the closed idea but is not in the Rows line, so it is not this build's row.
	fs.writeFileSync(list, [{ id: 'K1', title: 'Something new' }, { id: 'K2', title: 'Another new thing' }, { id: 'K3', title: 'cap every build at one sweep' }].map((r) => `${JSON.stringify(r)}\n`).join(''));
	const res = spawnSync(process.execPath, [CHECK, file, '--list', list], { cwd: dir, encoding: 'utf8' });
	assert.equal(res.status, 0, out(res));
	assert.doesNotMatch(res.stdout, /^fault:/m, out(res));
});

// why: catches plan-check --list on a list row that has the ledger row's own id (U4b no)
test('plan-check --list on a list row that has the ledger row\'s own id', () => {
	const dir = kitTemp.makeTemp('plan-check-');
	spawnSync('git', ['init', '-q', '-b', 'main'], { cwd: dir });
	fs.mkdirSync(path.join(dir, 'docs', 'evals'), { recursive: true });
	fs.writeFileSync(path.join(dir, 'docs', 'evals', 'rejected-ideas.jsonl'), `${JSON.stringify({ id: 'R9', title: 'Cap every build at one sweep', reason: 'x', source: 'x' })}\n`);
	const file = path.join(dir, 'plan.md');
	fs.writeFileSync(file, `${planText([unit('U1')])}\n- **Rows**: R9, K1\n`);
	const list = path.join(dir, 'list.jsonl');
	fs.writeFileSync(list, `${JSON.stringify({ id: 'R9', title: 'Cap every build at one sweep' })}\n${JSON.stringify({ id: 'K1', title: 'Something new' })}\n`);
	const res = spawnSync(process.execPath, [CHECK, file, '--list', list], { cwd: dir, encoding: 'utf8' });
	assert.equal(res.status, 0, out(res));
	assert.doesNotMatch(res.stdout, /^fault:/m, out(res));
});

// why: catches plan-check --list on a list with a line that is not JSON (U4b unreadable)
test('plan-check --list on a list with a line that is not JSON', () => {
	const dir = kitTemp.makeTemp('plan-check-');
	spawnSync('git', ['init', '-q', '-b', 'main'], { cwd: dir });
	fs.mkdirSync(path.join(dir, 'docs', 'evals'), { recursive: true });
	fs.writeFileSync(path.join(dir, 'docs', 'evals', 'rejected-ideas.jsonl'), `${JSON.stringify({ id: 'R9', title: 'Cap every build at one sweep', reason: 'x', source: 'x' })}\n`);
	const file = path.join(dir, 'plan.md');
	fs.writeFileSync(file, `${planText([unit('U1')])}\n- **Rows**: K1, K2\n`);
	const list = path.join(dir, 'list.jsonl');
	fs.writeFileSync(list, `${JSON.stringify({ id: 'K1', title: 'Something new' })}\nnot json\n`);
	const res = spawnSync(process.execPath, [CHECK, file, '--list', list], { cwd: dir, encoding: 'utf8' });
	assert.equal(res.status, 2, out(res));
	assert.match(res.stderr, /line 2/, out(res));
	assert.match(res.stderr, /not a JSON object/, out(res));
});

// why: catches plan-check on a repo whose scripts/recall.mjs holds no GRADED line (U4b fault)
test('plan-check on a repo whose scripts/recall.mjs holds no GRADED line', () => {
	const dir = kitTemp.makeTemp('plan-check-');
	spawnSync('git', ['init', '-q', '-b', 'main'], { cwd: dir });
	fs.mkdirSync(path.join(dir, 'scripts'));
	fs.writeFileSync(path.join(dir, 'scripts', 'recall.mjs'), 'const OTHER = 1;\n');
	const file = path.join(dir, 'plan.md');
	fs.writeFileSync(file, planText([unit('U1')]));
	const res = spawnSync(process.execPath, [CHECK, file], { cwd: dir, encoding: 'utf8' });
	assert.equal(res.status, 1, out(res));
	assert.match(res.stdout, /^fault: .*score gate lines cannot be checked/m, out(res));
});

// U5 (build 4, 1.55.0): the plan gates plan-check grows, each proved from the outside. Each case builds what it needs and
// reaches the modules it names by a dynamic import, so this file still loads and a missing export fails on its own assertion.

// why: catches a third security unit, a security unit with no Threat-Bar, or a new source module with no Dual-Horizon passing the plan.
test('K419b plan-check.mjs enforces max 2 security units with mandatory Threat-Bar and evaluateHorizon requiring ## Dual-Horizon', () => {
	const par = (id, file, over = {}) => unit(id, { Files: `\`${file}\``, Runs: 'parallel', ...over });
	const sec = (id, n) => par(id, `src/${id.toLowerCase()}.mjs`, { Title: `guard hardening (tier: security, ${n}/2)` });
	const bar = (id) => `- **${id} Threat-Bar (Security):** Scope: the guard. Limit: text matching only.`;
	const withBars = (rows, ids) => `${planText(rows)}\n## Security Threat-Bars\n\n${ids.map(bar).join('\n')}\n`;
	const two = run(withBars([sec('U1', 1), sec('U2', 2)], ['U1', 'U2']));
	assert.equal(two.status, 0, `two security units with a bar each: ${out(two)}`);
	const three = run(withBars([sec('U1', 1), sec('U2', 2), sec('U3', 3)], ['U1', 'U2', 'U3']));
	assert.equal(three.status, 1, `a third security unit passed: ${out(three)}`);
	assert.match(out(three), /security/i);
	assert.match(out(three), /\b2\b/);
	const bare = run(withBars([sec('U1', 1), sec('U2', 2)], ['U1']));
	assert.equal(bare.status, 1, `a security unit with no Threat-Bar passed: ${out(bare)}`);
	assert.match(out(bare), /U2/);
	assert.match(out(bare), /Threat-Bar/);
	// A new source module asks for the Dual-Horizon block; with the block the plan is clean.
	const fresh = par('U1', 'user/kit-tools/new-thing.mjs', { Files: '`user/kit-tools/new-thing.mjs` (new)' });
	const noBlock = run(planText([fresh]));
	assert.equal(noBlock.status, 1, `a new source module with no Dual-Horizon passed: ${out(noBlock)}`);
	assert.match(out(noBlock), /Dual-Horizon/);
	const block = run(`${planText([fresh])}\n## Dual-Horizon\n\n- Impact now: one more tool.\n- Impact later: a place to grow.\n`);
	assert.equal(block.status, 0, out(block));
	assert.doesNotMatch(out(block), /Dual-Horizon/);
});

// why: catches a preflight that passes units sharing a file, a created file that already exists, an edited file that is absent, or a stale baseline.
test('plan-check.mjs --preflight checks disjoint units, CREATE absent and EDIT present at --base, test-pin graph conflicts, and baseline cache', () => {
	const par = (id, file, over = {}) => unit(id, { Files: `\`${file}\``, Runs: 'parallel', ...over });
	const created = (id, file) => par(id, file, { Files: `\`${file}\` [CREATE]` });
	const git = (dir, ...a) => spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'commit.gpgsign=false', ...a], { cwd: dir, encoding: 'utf8' });
	// A repo with a source file, a test that imports it, and the baseline cache the preflight reads.
	const dir = kitTemp.makeTemp('plan-check-pre-');
	git(dir, 'init', '-q', '-b', 'main');
	fs.mkdirSync(path.join(dir, 'src'));
	fs.mkdirSync(path.join(dir, 'tests'));
	fs.writeFileSync(path.join(dir, 'src', 'keep.mjs'), 'export const keep = 1;\n');
	fs.writeFileSync(path.join(dir, 'tests', 'keep.test.mjs'), "import { keep } from '../src/keep.mjs';\nconsole.log(keep);\n");
	git(dir, 'add', '-A');
	assert.equal(git(dir, 'commit', '-q', '-m', 'x').status, 0);
	const sha = git(dir, 'rev-parse', 'HEAD').stdout.trim();
	const cache = path.join(dir, '.git', 'kit-baseline-head.json');
	const seed = (base) => fs.writeFileSync(cache, JSON.stringify({ ok: true, baseSha: base, baselineHeadSha: base, checkedAt: '2026-12-03T00:00:00.000Z' }));
	seed(sha);
	const pre = (rows) => {
		fs.writeFileSync(path.join(dir, 'plan.md'), planText(rows));
		return spawnSync(process.execPath, [CHECK, path.join(dir, 'plan.md'), '--preflight', '--base', sha], { cwd: dir, encoding: 'utf8' });
	};
	const clean = pre([par('U1', 'src/keep.mjs'), created('U2', 'src/new.mjs')]);
	assert.equal(clean.status, 0, `a disjoint plan with a new file absent and an edited file present: ${out(clean)}`);
	const exists = pre([created('U1', 'src/keep.mjs')]);
	assert.equal(exists.status, 1, `a CREATE file that exists passed: ${out(exists)}`);
	assert.match(out(exists), /src\/keep\.mjs/);
	const absent = pre([par('U1', 'src/ghost.mjs')]);
	assert.equal(absent.status, 1, `an EDIT file that is absent passed: ${out(absent)}`);
	assert.match(out(absent), /src\/ghost\.mjs/);
	const shared = pre([par('U1', 'src/keep.mjs'), par('U2', 'src/keep.mjs')]);
	assert.equal(shared.status, 1, `two units on one file passed: ${out(shared)}`);
	assert.match(out(shared), /U1/);
	assert.match(out(shared), /U2/);
	// U2 edits a test that imports the file U1 edits: the two meet in the import graph.
	const pinned = pre([par('U1', 'src/keep.mjs'), par('U2', 'tests/keep.test.mjs')]);
	assert.equal(pinned.status, 1, `a test pinned to another unit's file passed: ${out(pinned)}`);
	assert.match(out(pinned), /U1/);
	assert.match(out(pinned), /U2/);
	// Ordered after U1, the same test edit is no conflict: the units never run at once.
	const ordered = pre([par('U1', 'src/keep.mjs'), unit('U2', { Files: '`tests/keep.test.mjs`', Runs: 'after U1' })]);
	assert.equal(ordered.status, 0, `an ordered test edit is no conflict: ${out(ordered)}`);
	// A file marked (new) must be absent at the base, as one marked [CREATE] must.
	const fresh = pre([par('U1', 'src/new2.mjs', { Files: '`src/new2.mjs` (new)' })]);
	assert.equal(fresh.status, 0, `a (new) file that is absent passed: ${out(fresh)}`);
	const reborn = pre([par('U1', 'src/keep.mjs', { Files: '`src/keep.mjs` (new)' })]);
	assert.equal(reborn.status, 1, `a (new) file that exists passed: ${out(reborn)}`);
	assert.match(out(reborn), /src\/keep\.mjs/);
	// The baseline cache must be there and must name this base.
	seed('a'.repeat(40));
	const other = pre([par('U1', 'src/keep.mjs')]);
	assert.equal(other.status, 1, `a baseline cache for another base passed: ${out(other)}`);
	assert.match(out(other), /baseline/i);
	fs.rmSync(cache);
	const missing = pre([par('U1', 'src/keep.mjs')]);
	assert.equal(missing.status, 1, `a missing baseline cache passed: ${out(missing)}`);
	assert.match(out(missing), /baseline/i);
});

// why: catches a preflight lock that is missing, names another base or another plan, or is written for a plan that failed the preflight.
test('plan-check.mjs --preflight writes kit-preflight-lock.json anchored at baseSha and planSha256', async () => {
	const { pathToFileURL } = await import('node:url');
	const { createHash } = await import('node:crypto');
	const contractsPath = fileURLToPath(new URL('../user/kit-tools/contracts.mjs', import.meta.url));
	assert.ok(fs.existsSync(contractsPath), 'user/kit-tools/contracts.mjs must exist');
	const contracts = await import(pathToFileURL(contractsPath).href);
	assert.equal(typeof contracts.validatePreflightReceipt, 'function', 'contracts.mjs must export validatePreflightReceipt');
	const par = (id, file, over = {}) => unit(id, { Files: `\`${file}\``, Runs: 'parallel', ...over });
	const git = (dir, ...a) => spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'commit.gpgsign=false', ...a], { cwd: dir, encoding: 'utf8' });
	const dir = kitTemp.makeTemp('plan-check-pre-');
	git(dir, 'init', '-q', '-b', 'main');
	fs.mkdirSync(path.join(dir, 'src'));
	fs.writeFileSync(path.join(dir, 'src', 'keep.mjs'), 'export const keep = 1;\n');
	git(dir, 'add', '-A');
	assert.equal(git(dir, 'commit', '-q', '-m', 'x').status, 0);
	const sha = git(dir, 'rev-parse', 'HEAD').stdout.trim();
	fs.writeFileSync(path.join(dir, '.git', 'kit-baseline-head.json'), JSON.stringify({ ok: true, baseSha: sha, baselineHeadSha: sha, checkedAt: '2026-12-03T00:00:00.000Z' }));
	const pre = (text) => {
		fs.writeFileSync(path.join(dir, 'plan.md'), text);
		return spawnSync(process.execPath, [CHECK, path.join(dir, 'plan.md'), '--preflight', '--base', sha], { cwd: dir, encoding: 'utf8' });
	};
	const text = planText([par('U1', 'src/keep.mjs'), par('U2', 'src/new.mjs', { Files: '`src/new.mjs` [CREATE]' })]);
	const res = pre(text);
	assert.equal(res.status, 0, out(res));
	const lockPath = path.join(dir, '.git', 'kit-preflight-lock.json');
	assert.ok(fs.existsSync(lockPath), `the preflight lock is written: ${out(res)}`);
	const lock = JSON.parse(fs.readFileSync(lockPath, 'utf8'));
	const planSha = createHash('sha256').update(text).digest('hex');
	assert.equal(lock.baseSha, sha);
	assert.equal(lock.planSha256, planSha);
	const verdict = contracts.validatePreflightReceipt(lock, { cwd: dir, planSha256: planSha });
	assert.equal(verdict.ok, true, JSON.stringify(verdict.errors));
	// A plan that fails the preflight writes no lock.
	fs.rmSync(lockPath);
	const bad = pre(planText([par('U1', 'src/ghost.mjs')]));
	assert.equal(bad.status, 1, out(bad));
	assert.equal(fs.existsSync(lockPath), false, 'a failed preflight wrote a lock');
});

// why: catches --lock-rows locking a batch plan with no valid plan lock, or refusing the one-unit fixtures that never had one.
test('plan-check.mjs --lock-rows requires valid kit-plan-lock.json on Project/batch plans, exempts 1-unit Quick/Small fixtures, and gates --degraded-deliberation', async () => {
	const { pathToFileURL } = await import('node:url');
	const { createHash } = await import('node:crypto');
	const contractsPath = fileURLToPath(new URL('../user/kit-tools/contracts.mjs', import.meta.url));
	assert.ok(fs.existsSync(contractsPath), 'user/kit-tools/contracts.mjs must exist');
	const contracts = await import(pathToFileURL(contractsPath).href);
	assert.equal(typeof contracts.validatePlanLockReceipt, 'function', 'contracts.mjs must export validatePlanLockReceipt');
	const par = (id, file) => unit(id, { Files: `\`${file}\``, Runs: 'parallel' });
	const dir = kitTemp.makeTemp('plan-check-lock-');
	spawnSync('git', ['init', '-q', '-b', 'main'], { cwd: dir });
	spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'commit.gpgsign=false', 'commit', '--allow-empty', '-q', '-m', 'x'], { cwd: dir });
	const sha = spawnSync('git', ['rev-parse', 'HEAD'], { cwd: dir, encoding: 'utf8' }).stdout.trim();
	const lockFile = path.join(dir, '.git', 'kit-plan-lock.json');
	const rowsLock = path.join(dir, 'plan.md.locks.json');
	const lockRows = (text, ...flags) => {
		fs.writeFileSync(path.join(dir, 'plan.md'), text);
		return spawnSync(process.execPath, [CHECK, path.join(dir, 'plan.md'), '--lock-rows', ...flags], { cwd: dir, encoding: 'utf8' });
	};
	const batch = `${planText([par('U1', 'src/a.mjs'), par('U2', 'src/b.mjs')])}\n- **Rows: R1**\n`;
	const receipt = (over = {}) => ({
		baseSha: sha,
		planSha256: createHash('sha256').update(batch).digest('hex'),
		seats: [{ tier: 4, model: 'claude-fable-5-2' }, { tier: 4, model: 'gemini-pro-orchestrator' }],
		peerCrossCheck: [{ from: 'A', to: 'B', verdict: 'agree' }, { from: 'B', to: 'A', verdict: 'agree' }],
		deliberator: { tier: 3, model: 'grok-4.7' },
		openEscalations: 0,
		degradedDeliberation: false,
		lockedAt: '2026-12-03T00:00:00.000Z',
		...over,
	});
	assert.equal(contracts.validatePlanLockReceipt(receipt()).ok, true, 'the fixture receipt is valid');
	// A one-unit plan is a Quick or Small fixture: no plan lock is asked of it.
	const single = lockRows(`${planText([unit('U1')])}\n- **Rows: R1**\n`);
	assert.equal(single.status, 0, `a 1-unit plan needs no plan lock: ${out(single)}`);
	fs.rmSync(rowsLock, { force: true });
	fs.rmSync(path.join(dir, 'plan.md.rows.txt'), { force: true });
	// A batch plan with no plan lock is refused and locks nothing.
	const none = lockRows(batch);
	assert.equal(none.status, 1, `a batch plan with no plan lock passed: ${out(none)}`);
	assert.match(out(none), /kit-plan-lock\.json/);
	assert.equal(fs.existsSync(rowsLock), false, 'a refused run wrote the rows lock');
	// A plan lock for another plan is refused too.
	fs.writeFileSync(lockFile, JSON.stringify(receipt({ planSha256: 'b'.repeat(64) })));
	const other = lockRows(batch);
	assert.equal(other.status, 1, `a plan lock for another plan passed: ${out(other)}`);
	assert.equal(fs.existsSync(rowsLock), false, 'a refused run wrote the rows lock');
	// The matching lock lets the rows lock.
	fs.writeFileSync(lockFile, JSON.stringify(receipt()));
	const held = lockRows(batch);
	assert.equal(held.status, 0, `a batch plan with its plan lock: ${out(held)}`);
	assert.ok(fs.existsSync(rowsLock), 'the rows lock is written');
	// --degraded-deliberation is allowed only where the active models name fewer than three families.
	const models = (measured) => fs.writeFileSync(path.join(dir, 'kit.config.json'), JSON.stringify({ models: { measured } }));
	fs.rmSync(rowsLock, { force: true });
	models(['claude-opus-5-5', 'gemini-4-neon', 'grok-4.7']);
	const wide = lockRows(batch, '--degraded-deliberation');
	assert.equal(wide.status, 1, `the flag passed with three active families: ${out(wide)}`);
	assert.equal(fs.existsSync(rowsLock), false, 'a refused run wrote the rows lock');
	// A degraded plan lock (no deliberator, a single-family notice) is taken only with the flag, on one active family.
	const degradedReceipt = receipt({ degradedDeliberation: true, singleFamilyNotice: 'Single active model family (anthropic): cross-family review and full deliberation are unavailable.' });
	delete degradedReceipt.deliberator;
	assert.equal(contracts.validatePlanLockReceipt(degradedReceipt).ok, true, 'the degraded fixture receipt is valid');
	fs.writeFileSync(lockFile, JSON.stringify(degradedReceipt));
	models(['claude-opus-5-5', 'claude-sonnet-5-5']);
	const bare = lockRows(batch);
	assert.equal(bare.status, 1, `a degraded plan lock passed without the flag: ${out(bare)}`);
	assert.equal(fs.existsSync(rowsLock), false, 'a refused run wrote the rows lock');
	const flagged = lockRows(batch, '--degraded-deliberation');
	assert.equal(flagged.status, 0, `the flag on one active family: ${out(flagged)}`);
	assert.ok(fs.existsSync(rowsLock), 'the rows lock is written');
	assert.match(flagged.stdout, /Single active model family/);
});

// why: catches a dispatch summary that counts alone or file-less units as workers, or sizes the swarm from the wrong wave.
test('plan-check.mjs L1 dispatchSummary computes maxWaveWidth and readyWaveWidth via plan-graph, dropping alone and empty-file rows', async () => {
	const { pathToFileURL } = await import('node:url');
	const mod = await import(pathToFileURL(CHECK).href);
	assert.equal(typeof mod.dispatchSummary, 'function', 'plan-check.mjs exports dispatchSummary');
	const par = (id, file) => unit(id, { Files: `\`${file}\``, Runs: 'parallel' });
	const serial0 = { mode: 'DIRECT_SERIAL', workers: 1, hardCap: 8, isolation: 'none', maxWaveWidth: 0, readyWaveWidth: 0, line: 'DISPATCH_MODE: DIRECT_SERIAL' };
	// Wave 0 holds U1 alone (U4 runs alone and U5 names no file); wave 1 holds U2 and U3, so the peak is wider than the ready wave.
	const wide = planText([par('U1', 'src/a.mjs'), unit('U2', { Files: '`src/b.mjs`', Runs: 'after U1' }), unit('U3', { Files: '`src/c.mjs`', Runs: 'after U1' }), unit('U4', { Files: '`src/d.mjs`', Runs: 'alone' }), unit('U5', { Files: '', Runs: 'parallel' })]);
	assert.deepEqual(mod.dispatchSummary(wide), { mode: 'PARALLEL_SWARM', workers: 2, hardCap: 8, isolation: 'worktree', maxWaveWidth: 2, readyWaveWidth: 1, line: 'DISPATCH_MODE: PARALLEL_SWARM (workers=2, hardCap=8, isolation=worktree)' });
	// Five disjoint units at once: the workers are capped at 4, the hard cap stays 8.
	const five = planText([1, 2, 3, 4, 5].map((n) => par(`U${n}`, `src/f${n}.mjs`)));
	assert.deepEqual(mod.dispatchSummary(five), { mode: 'PARALLEL_SWARM', workers: 4, hardCap: 8, isolation: 'worktree', maxWaveWidth: 5, readyWaveWidth: 5, line: 'DISPATCH_MODE: PARALLEL_SWARM (workers=4, hardCap=8, isolation=worktree)' });
	// One unit is serial, with the real widths.
	assert.deepEqual(mod.dispatchSummary(planText([par('U1', 'src/a.mjs')])), { mode: 'DIRECT_SERIAL', workers: 1, hardCap: 8, isolation: 'none', maxWaveWidth: 1, readyWaveWidth: 1, line: 'DISPATCH_MODE: DIRECT_SERIAL' });
	// No Units table, no rows, or a fault in the graph fall back to serial without throwing.
	assert.deepEqual(mod.dispatchSummary('# Batch plan - x\n'), serial0);
	assert.deepEqual(mod.dispatchSummary(planText([])), serial0);
	assert.deepEqual(mod.dispatchSummary(planText([par('U1', 'src/a.mjs'), par('U2', 'src/a.mjs')])), serial0);
});

// why: catches the dispatch line missing, misplaced or taken from plan prose, so the lead dispatches from a line the plan can forge.
test('plan-check.mjs L1 prints PARALLEL_SWARM or DIRECT_SERIAL after plan check line and ignores injected body text', () => {
	const par = (id, file) => unit(id, { Files: `\`${file}\``, Runs: 'parallel' });
	const dir = kitTemp.makeTemp('plan-check-l1-');
	spawnSync('git', ['init', '-q', '-b', 'main'], { cwd: dir });
	const go = (text, ...flags) => {
		fs.writeFileSync(path.join(dir, 'plan.md'), text);
		return spawnSync(process.execPath, [CHECK, path.join(dir, 'plan.md'), ...flags], { cwd: dir, encoding: 'utf8' });
	};
	const after = (res) => {
		const lines = res.stdout.split('\n');
		const i = lines.findIndex((l) => l.startsWith('plan check:'));
		return { i, next: lines[i + 1], modes: lines.filter((l) => l.startsWith('DISPATCH_MODE')) };
	};
	const swarm = go(planText([par('U1', 'src/a.mjs'), par('U2', 'src/b.mjs')]));
	assert.equal(swarm.status, 0, out(swarm));
	assert.ok(after(swarm).i >= 0, `the plan check line is printed: ${out(swarm)}`);
	// pin: 1 machine-read L1 dispatch line
	assert.equal(after(swarm).next, 'DISPATCH_MODE: PARALLEL_SWARM (workers=2, hardCap=8, isolation=worktree)');
	assert.equal(after(swarm).modes.length, 1, 'one dispatch line');
	const serial = go(planText([unit('U1')]));
	assert.equal(serial.status, 0, out(serial));
	assert.equal(after(serial).next, 'DISPATCH_MODE: DIRECT_SERIAL');
	// A faulted plan prints the serial line, never a swarm.
	const faulted = go(planText([par('U1', 'src/a.mjs'), par('U2', 'src/a.mjs')]));
	assert.equal(faulted.status, 1, out(faulted));
	assert.equal(after(faulted).next, 'DISPATCH_MODE: DIRECT_SERIAL');
	// Prose that names a swarm changes nothing.
	const claim = 'DISPATCH_MODE: PARALLEL_SWARM (workers=8, hardCap=99, isolation=worktree)';
	const injected = go(`${planText([unit('U1', { Done: claim })])}\n${claim}\n`);
	assert.equal(injected.status, 0, out(injected));
	assert.deepEqual(after(injected).modes, ['DISPATCH_MODE: DIRECT_SERIAL']);
	// The lead-facing prints (--whys) carry no dispatch line.
	assert.deepEqual(after(go(planText([par('U1', 'src/a.mjs'), par('U2', 'src/b.mjs')]), '--whys')).modes, []);
});

// why: catches a Must-cover id with no test title passing the plan, so the sweep locks its A7 list over a row nothing tests.
test('plan-check.mjs --check-coverage resolves Must-cover IDs pre-U8 and catches missing test titles before Pre-PR Sweep locks A7', () => {
	const dir = kitTemp.makeTemp('plan-check-cover-');
	spawnSync('git', ['init', '-q', '-b', 'main'], { cwd: dir });
	fs.mkdirSync(path.join(dir, 'tests'));
	const tests = path.join(dir, 'tests', 'a.test.mjs');
	fs.writeFileSync(tests, "test('K1 something works', () => {});\n// K2 is named in this comment only\n");
	fs.writeFileSync(path.join(dir, 'plan.md'), `${planText([unit('U1', { Files: '`src/a.mjs`', Runs: 'parallel' })])}\n- **Must-cover:** K1, K2\n`);
	const cover = () => spawnSync(process.execPath, [CHECK, path.join(dir, 'plan.md'), '--check-coverage'], { cwd: dir, encoding: 'utf8' });
	const faultsOf = (res) => res.stdout.split('\n').filter((l) => l.startsWith('fault:'));
	const miss = cover();
	assert.equal(miss.status, 1, `a Must-cover id with no test title passed: ${out(miss)}`);
	assert.ok(faultsOf(miss).some((l) => l.includes('K2')), `a fault names K2: ${out(miss)}`);
	assert.ok(!faultsOf(miss).some((l) => l.includes('K1')), `no fault names K1: ${out(miss)}`);
	fs.appendFileSync(tests, "test('K2 other thing works', () => {});\n");
	const full = cover();
	assert.equal(full.status, 0, out(full));
	assert.deepEqual(faultsOf(full), []);
});

// why: catches the dispatch summary or the sweep taxonomy giving a different answer on the same input twice, so a plan reads differently on a rerun.
test('repeat: plan-check dispatchSummary and approve.validateSweepTaxonomy run twice on identical input return identical results', async () => {
	const { pathToFileURL } = await import('node:url');
	const mod = await import(pathToFileURL(CHECK).href);
	assert.equal(typeof mod.dispatchSummary, 'function', 'plan-check.mjs exports dispatchSummary');
	const par = (id, file) => unit(id, { Files: `\`${file}\``, Runs: 'parallel' });
	const text = planText([par('U1', 'src/a.mjs'), par('U2', 'src/b.mjs')]);
	const first = mod.dispatchSummary(text);
	assert.deepEqual(mod.dispatchSummary(text), first);
	assert.equal(first.mode, 'PARALLEL_SWARM');
	// approve.mjs is imported in a child process: before it guards its main, importing it runs the approval and sets an exit code.
	const approve = pathToFileURL(fileURLToPath(new URL('../user/skills/pre-pr-sweep/approve.mjs', import.meta.url))).href;
	const input = { round: 2, findings: [{ id: 'F1', severity: 'High', downgradedTo: 'Nit' }, { id: 'F2', severity: 'Important', open: true }, { id: 'F3', severity: 'Nit', preExisting: true }] };
	const script = [
		`const m = await import(${JSON.stringify(approve)});`,
		"console.log('TYPE ' + typeof m.validateSweepTaxonomy);",
		"if (typeof m.validateSweepTaxonomy === 'function') {",
		`  const once = () => { try { return JSON.stringify(m.validateSweepTaxonomy(JSON.parse(${JSON.stringify(JSON.stringify(input))}))); } catch (e) { return 'throw ' + e.message; } };`,
		"  console.log('FIRST ' + once());",
		"  console.log('SECOND ' + once());",
		'}',
	].join('\n');
	const res = spawnSync(process.execPath, ['--input-type=module', '-e', script], { cwd: kitTemp.makeTemp('approve-repeat-'), encoding: 'utf8' });
	const lines = res.stdout.split('\n');
	assert.ok(lines.includes('TYPE function'), `approve.mjs exports validateSweepTaxonomy: ${out(res)}`);
	const pick = (tag) => lines.find((l) => l.startsWith(`${tag} `));
	assert.ok(!pick('FIRST').startsWith('FIRST throw '), `validateSweepTaxonomy threw: ${pick('FIRST')}`);
	assert.equal(JSON.parse(pick('FIRST').slice(6)).exit, 3, 'a downgraded High and an open Important at round 2 end in FIX_EXIT');
	assert.equal(pick('SECOND').slice(7), pick('FIRST').slice(6));
});

// why: catches a preflight that faults a shared helper import, a faulted plan sent to a swarm, a coverage id found in a comment or a body, or a lock folder ignored.
test('plan-check.mjs Round 1 preflight scopes test-pin faults to dedicated stems and defaults --base, L1 and coverage ignore faulted or commented ids, and lock folders refuse', () => {
	const par = (id, file, over = {}) => unit(id, { Files: `\`${file}\``, Runs: 'parallel', ...over });
	const git = (dir, ...a) => spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'commit.gpgsign=false', ...a], { cwd: dir, encoding: 'utf8' });
	const trace = /\n\s+at /;
	// A repo with a dedicated pair (src/keep.mjs and tests/keep.test.mjs), a shared helper (scripts/build-record.mjs) and a test that is not its own.
	const dir = kitTemp.makeTemp('plan-check-r1-');
	git(dir, 'init', '-q', '-b', 'main');
	for (const d of ['src', 'tests', 'scripts']) fs.mkdirSync(path.join(dir, d));
	fs.writeFileSync(path.join(dir, 'src', 'keep.mjs'), 'export const keep = 1;\n');
	fs.writeFileSync(path.join(dir, 'scripts', 'build-record.mjs'), 'export const record = 1;\n');
	fs.writeFileSync(path.join(dir, 'tests', 'keep.test.mjs'), "import { keep } from '../src/keep.mjs';\nconsole.log(keep);\n");
	fs.writeFileSync(path.join(dir, 'tests', 'closeout.test.mjs'), "import { record } from '../scripts/build-record.mjs';\nconsole.log(record);\n");
	git(dir, 'add', '-A');
	assert.equal(git(dir, 'commit', '-q', '-m', 'x').status, 0);
	const sha = git(dir, 'rev-parse', 'HEAD').stdout.trim();
	fs.writeFileSync(path.join(dir, '.git', 'kit-baseline-head.json'), JSON.stringify({ ok: true, baseSha: sha, baselineHeadSha: sha, checkedAt: '2026-12-03T00:00:00.000Z' }));
	const lockPath = path.join(dir, '.git', 'kit-preflight-lock.json');
	const pre = (rows, ...flags) => {
		fs.writeFileSync(path.join(dir, 'plan.md'), planText(rows));
		return spawnSync(process.execPath, [CHECK, path.join(dir, 'plan.md'), '--preflight', ...flags], { cwd: dir, encoding: 'utf8' });
	};
	// 1. Control: a test of its own stem still meets the file it is named for, when the two may run at once.
	const dedicated = pre([par('U1', 'src/keep.mjs'), par('U3', 'tests/keep.test.mjs')], '--base', sha);
	assert.equal(dedicated.status, 1, `a dedicated test pinned to another unit's file passed: ${out(dedicated)}`);
	assert.match(out(dedicated), /src\/keep\.mjs/);
	// 2. F2: a test that only imports a shared helper another unit edits is no conflict: the helper is not the test's own.
	const shared = pre([par('U2', 'scripts/build-record.mjs'), par('U6', 'tests/closeout.test.mjs')], '--base', sha);
	assert.equal(shared.status, 0, `a test importing a shared helper was faulted: ${out(shared)}`);
	assert.ok(fs.existsSync(lockPath), 'the clean preflight wrote its lock');
	fs.rmSync(lockPath);
	// 3. F5.3: --preflight with no --base is run at HEAD.
	const bare = pre([par('U1', 'src/keep.mjs')]);
	assert.equal(bare.status, 0, `--preflight with no --base was refused: ${out(bare)}`);
	assert.equal(JSON.parse(fs.readFileSync(lockPath, 'utf8')).baseSha, sha, 'the lock is anchored at HEAD');
	fs.rmSync(lockPath);
	// 4. F6: a folder where the preflight lock is written is a refusal that names the lock, never a crash or a lock.
	fs.mkdirSync(lockPath);
	const folder = pre([par('U1', 'src/keep.mjs')], '--base', sha);
	assert.notEqual(folder.status, 0, `a folder at the preflight lock passed: ${out(folder)}`);
	assert.doesNotMatch(out(folder), trace, `a folder at the preflight lock crashed the tool: ${out(folder)}`);
	assert.match(out(folder), /kit-preflight-lock/);
	assert.doesNotMatch(folder.stdout, /^locked:/m, 'a folder at the preflight lock was reported locked');
	// 5. F6: a folder where the plan lock sits is refused by --lock-rows, as an unreadable lock, with no rows lock written.
	const repo = kitTemp.makeTemp('plan-check-r1-lock-');
	git(repo, 'init', '-q', '-b', 'main');
	git(repo, 'commit', '--allow-empty', '-q', '-m', 'x');
	fs.mkdirSync(path.join(repo, '.git', 'kit-plan-lock.json'));
	fs.writeFileSync(path.join(repo, 'plan.md'), `${planText([par('U1', 'src/a.mjs'), par('U2', 'src/b.mjs')])}\n- **Rows: R1**\n`);
	const locked = spawnSync(process.execPath, [CHECK, path.join(repo, 'plan.md'), '--lock-rows'], { cwd: repo, encoding: 'utf8' });
	assert.notEqual(locked.status, 0, `a folder at the plan lock passed --lock-rows: ${out(locked)}`);
	assert.match(out(locked), /kit-plan-lock\.json/);
	assert.equal(fs.existsSync(path.join(repo, 'plan.md.locks.json')), false, 'a refused run wrote the rows lock');
	// 6. F5.1: a plan that fails a check outside the graph prints the serial line, never a swarm.
	const bar = (id) => `- **${id} Threat-Bar (Security):** Scope: the guard. Limit: text matching only.`;
	const sec = (id, n) => par(id, `src/${id.toLowerCase()}.mjs`, { Title: `guard hardening (tier: security, ${n}/2)` });
	const withBars = (ids) => `${planText([sec('U1', 1), sec('U2', 2)])}\n## Security Threat-Bars\n\n${ids.map(bar).join('\n')}\n`;
	const spawnPlan = (text, ...flags) => {
		const home = kitTemp.makeTemp('plan-check-r1-plan-');
		spawnSync('git', ['init', '-q', '-b', 'main'], { cwd: home });
		fs.writeFileSync(path.join(home, 'plan.md'), text);
		return spawnSync(process.execPath, [CHECK, path.join(home, 'plan.md'), ...flags], { cwd: home, encoding: 'utf8' });
	};
	const modes = (res) => res.stdout.split('\n').filter((l) => l.startsWith('DISPATCH_MODE'));
	const whole = spawnPlan(withBars(['U1', 'U2']));
	assert.equal(whole.status, 0, `two security units with a bar each: ${out(whole)}`);
	assert.deepEqual(modes(whole), ['DISPATCH_MODE: PARALLEL_SWARM (workers=2, hardCap=8, isolation=worktree)']);
	const faulted = spawnPlan(withBars(['U1']));
	assert.equal(faulted.status, 1, `a security unit with no Threat-Bar passed: ${out(faulted)}`);
	const lines = faulted.stdout.split('\n');
	assert.deepEqual(modes(faulted), ['DISPATCH_MODE: DIRECT_SERIAL'], `a faulted plan was sent to a swarm: ${out(faulted)}`);
	assert.equal(lines[lines.findIndex((l) => l.startsWith('plan check:')) + 1], 'DISPATCH_MODE: DIRECT_SERIAL', 'the serial line follows the plan check line');
	// 7. F5.2: an id named in a commented-out test, or only in the body of a test on one line, covers nothing.
	const cover = kitTemp.makeTemp('plan-check-r1-cover-');
	spawnSync('git', ['init', '-q', '-b', 'main'], { cwd: cover });
	fs.mkdirSync(path.join(cover, 'tests'));
	fs.writeFileSync(path.join(cover, 'plan.md'), `${planText([par('U1', 'src/a.mjs')])}\n- **Must-cover:** K99\n`);
	const checkCover = (body) => {
		fs.writeFileSync(path.join(cover, 'tests', 'a.test.mjs'), body);
		return spawnSync(process.execPath, [CHECK, path.join(cover, 'plan.md'), '--check-coverage'], { cwd: cover, encoding: 'utf8' });
	};
	const real = checkCover("test('K99 does the thing', () => {});\n");
	assert.equal(real.status, 0, `an id in a real test title: ${out(real)}`);
	const commented = checkCover("// test('K99 does the thing', () => {});\n");
	assert.equal(commented.status, 1, `an id in a commented-out test covered it: ${out(commented)}`);
	assert.match(commented.stdout, /K99/);
	const inBody = checkCover("test('unrelated', () => { const K99 = 1; });\n");
	assert.equal(inBody.status, 1, `an id in a test body covered it: ${out(inBody)}`);
	assert.match(inBody.stdout, /K99/);
	const both = checkCover("// test('K99 does the thing', () => {});\ntest('unrelated', () => { const K99 = 1; });\ntest('K99 does the real thing', () => {});\n");
	assert.equal(both.status, 0, `the real title beside the decoys: ${out(both)}`);
});

// why: catches evaluateHorizon and preflight crashing on valid 7-column plans without a Title column
test('plan-check evaluateHorizon, CLI, and --preflight accept a 7-column Units table with no Title column', async () => {
	const { pathToFileURL } = await import('node:url');
	const mod = await import(pathToFileURL(CHECK).href);
	assert.equal(typeof mod.evaluateHorizon, 'function', 'evaluateHorizon is exported');
	const plain7 = [
		'# plan',
		'',
		'## Units',
		'',
		'| Id | Files | Runs | Risk | Category | Tests | Tester |',
		'|---|---|---|---|---|---|---|',
		'| U1 | `a.txt` | parallel | low | logic | check 1 -> S1 | |',
		'| U2 | `b.txt` | parallel | low | logic | check 1 -> S1 | |',
	].join('\n');
	const horizon7 = [
		'# plan',
		'',
		'## Units',
		'',
		'| Id | Files | Runs | Risk | Category | Tests | Tester |',
		'|---|---|---|---|---|---|---|',
		'| U1 | `a.txt` | parallel | low | logic | check 1 -> S1 | |',
		'| U2 | `src/new-mod.mjs` (new) | parallel | low | logic | check 1 -> S1 | |',
	].join('\n');
	assert.deepEqual(mod.evaluateHorizon(plain7), { triggers: [], faults: [] });
	const hz = mod.evaluateHorizon(horizon7);
	assert.ok(hz.triggers.includes('new-source-module'), `expected new-source-module trigger: ${JSON.stringify(hz)}`);
	assert.equal(hz.faults.length, 1, `expected missing Dual-Horizon fault: ${JSON.stringify(hz)}`);
	const dir = kitTemp.makeTemp('plan-check-7col-');
	const git = (...a) => spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'commit.gpgsign=false', ...a], { cwd: dir, encoding: 'utf8' });
	assert.equal(git('init', '-q', '-b', 'main').status, 0);
	const planFile = path.join(dir, 'plan.md');
	fs.writeFileSync(planFile, plain7);
	const cliRes = spawnSync(process.execPath, [CHECK, planFile], { cwd: dir, encoding: 'utf8' });
	assert.equal(cliRes.status, 0, out(cliRes));
	assert.match(cliRes.stdout, /^DISPATCH_MODE: PARALLEL_SWARM/m);
	fs.writeFileSync(path.join(dir, 'a.txt'), 'hello\n');
	assert.equal(git('add', 'a.txt').status, 0);
	assert.equal(git('commit', '-q', '-m', 'init').status, 0);
	const sha = git('rev-parse', 'HEAD').stdout.trim();
	fs.writeFileSync(path.join(dir, '.git', 'kit-baseline-head.json'), JSON.stringify({ ok: true, baseSha: sha, baselineHeadSha: sha, checkedAt: '2026-12-03T00:00:00.000Z' }));
	const pre7 = [
		'# plan',
		'',
		'## Units',
		'',
		'| Id | Files | Runs | Risk | Category | Tests | Tester |',
		'|---|---|---|---|---|---|---|',
		'| U1 | `a.txt` | parallel | low | logic | check 1 -> S1 | |',
		'| U2 | `b.txt` (new) | parallel | low | logic | check 1 -> S1 | |',
	].join('\n');
	fs.writeFileSync(planFile, pre7);
	const preRes = spawnSync(process.execPath, [CHECK, planFile, '--preflight', '--base', sha], { cwd: dir, encoding: 'utf8' });
	assert.equal(preRes.status, 0, out(preRes));
});

// why: catches F3.3 two rows under one unit id read as one unit, so the plan lock, the security cap, the preflight and the dispatch mode each see a row less
test('F3.3 plan-check faults duplicate unit ids in any case, counts every row for the plan lock and the security cap, checks every row at preflight, and dispatches serial', async () => {
	const { pathToFileURL } = await import('node:url');
	const mod = await import(pathToFileURL(CHECK).href);
	const par = (id, file, over = {}) => unit(id, { Files: `\`${file}\``, Runs: 'parallel', ...over });
	const git = (dir, ...a) => spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'commit.gpgsign=false', ...a], { cwd: dir, encoding: 'utf8' });
	// 1. The default check names the repeated id, whatever its case.
	const twice = run(planText([par('U1', 'src/a.mjs'), par('u1', 'src/b.mjs')]));
	assert.equal(twice.status, 1, `a repeated unit id passed: ${out(twice)}`);
	assert.match(twice.stdout, /^fault: unit id U1 is on 2 rows/m);
	assert.match(twice.stdout, /^DISPATCH_MODE: DIRECT_SERIAL$/m);
	assert.equal(mod.dispatchSummary(planText([par('U1', 'src/a.mjs'), par('U1', 'src/b.mjs'), par('U2', 'src/c.mjs')])).mode, 'DIRECT_SERIAL', 'a repeated id dispatches serial');
	// 2. Three security rows under two ids are three security units, over the cap of two.
	const sec = (id, n) => par(id, `src/sec-${n}.mjs`, { Title: 'guard hardening (tier: security)' });
	const bars = '\n## Security Threat-Bars\n\n- **U1 Threat-Bar (Security):** Scope: the guard.\n- **U2 Threat-Bar (Security):** Scope: the guard.\n';
	const capped = run(`${planText([sec('U1', 1), sec('U1', 2), sec('U2', 3)])}${bars}`);
	assert.equal(capped.status, 1, out(capped));
	assert.match(capped.stdout, /the plan has 3 security units/);
	// 3. Two rows under one id are two units: --lock-rows needs the plan lock.
	const repo = kitTemp.makeTemp('plan-check-dup-lock-');
	git(repo, 'init', '-q', '-b', 'main');
	git(repo, 'commit', '--allow-empty', '-q', '-m', 'x');
	fs.writeFileSync(path.join(repo, 'plan.md'), `${planText([par('U1', 'src/a.mjs'), par('U1', 'src/b.mjs')])}\n- **Rows: R1**\n`);
	const locked = spawnSync(process.execPath, [CHECK, path.join(repo, 'plan.md'), '--lock-rows'], { cwd: repo, encoding: 'utf8' });
	assert.equal(locked.status, 1, out(locked));
	assert.match(locked.stdout, /2 units.*valid kit-plan-lock\.json/);
	assert.equal(fs.existsSync(path.join(repo, 'plan.md.locks.json')), false, 'a refused run wrote the rows lock');
	// 4. The preflight checks the files of every row: the second row's missing file is named.
	const dir = kitTemp.makeTemp('plan-check-dup-pre-');
	git(dir, 'init', '-q', '-b', 'main');
	fs.mkdirSync(path.join(dir, 'src'));
	fs.writeFileSync(path.join(dir, 'src', 'keep.mjs'), 'export const keep = 1;\n');
	git(dir, 'add', '-A');
	git(dir, 'commit', '-q', '-m', 'x');
	const sha = git(dir, 'rev-parse', 'HEAD').stdout.trim();
	fs.writeFileSync(path.join(dir, '.git', 'kit-baseline-head.json'), JSON.stringify({ ok: true, baseSha: sha, baselineHeadSha: sha, checkedAt: '2026-12-03T00:00:00.000Z' }));
	fs.writeFileSync(path.join(dir, 'plan.md'), planText([par('U1', 'src/ghost.mjs'), par('U1', 'src/keep.mjs')]));
	const pre = spawnSync(process.execPath, [CHECK, path.join(dir, 'plan.md'), '--preflight', '--base', sha], { cwd: dir, encoding: 'utf8' });
	assert.equal(pre.status, 1, out(pre));
	assert.match(pre.stdout, /unit U1 edits src\/ghost\.mjs.*not at/);
	assert.match(pre.stdout, /unit id U1 is on 2 rows/);
	// Control: distinct ids check clean and dispatch as a swarm.
	assert.equal(run(planText([par('U1', 'src/a.mjs'), par('U2', 'src/b.mjs')])).status, 0);
});

// why: catches F3.4 a path written outside backticks beside backticked ones being skipped, so a shared file, a missing file or a new module goes unseen
test('F3.4 plan-check fileMarks reads every comma part of a Files cell, faults paths outside backticks beside backticked ones, and checks overlap and the horizon over every path', async () => {
	const { pathToFileURL } = await import('node:url');
	const mod = await import(pathToFileURL(CHECK).href);
	assert.equal(typeof mod.fileMarks, 'function', 'plan-check.mjs must export fileMarks');
	// Every part is read, in or outside backticks, with its (new) or [CREATE] mark.
	assert.deepEqual(mod.fileMarks('`src/a.mjs` (new), src/b.mjs, ./src/c.mjs [CREATE], `src/d.mjs` [CREATE]'), [
		{ file: 'src/a.mjs', isNew: true },
		{ file: 'src/b.mjs', isNew: false },
		{ file: 'src/c.mjs', isNew: true },
		{ file: 'src/d.mjs', isNew: true },
	]);
	assert.deepEqual(mod.fileMarks('`src/a.mjs` (new), `src/b.mjs` (the helper, shared), see the notes'), [{ file: 'src/a.mjs', isNew: true }, { file: 'src/b.mjs', isNew: false }], 'a note is no path');
	// A cell that mixes a bare path beside backticked ones is a fault, and the bare path still counts for overlap.
	const mixed = planText([unit('U1', { Files: '`src/a.mjs`, src/shared.mjs', Runs: 'parallel' }), unit('U2', { Files: '`src/shared.mjs`', Runs: 'parallel' })]);
	const res = run(mixed);
	assert.equal(res.status, 1, out(res));
	assert.match(res.stdout, /unit U1 names src\/shared\.mjs.*outside backticks/);
	assert.match(res.stdout, /U1 and U2.*run at once.*src\/shared\.mjs/);
	assert.equal(mod.dispatchSummary(mixed).mode, 'DIRECT_SERIAL');
	// The horizon reads the bare path too: a new source module outside backticks still asks for the Dual-Horizon block.
	const hz = mod.evaluateHorizon(planText([unit('U1', { Files: '`docs/a.md`, user/kit-tools/new-thing.mjs (new)', Runs: 'parallel' })]));
	assert.ok(hz.triggers.includes('new-source-module'), JSON.stringify(hz));
	// Controls: marks after backticked paths are no bare paths.
	for (const cell of ['`src/a.mjs` (new), `src/b.mjs`', '`src/a.mjs` [CREATE]']) {
		const clean = run(`${planText([unit('U1', { Files: cell, Runs: 'parallel' })])}\n## Dual-Horizon\n\n- Impact now: one module.\n`);
		assert.equal(clean.status, 0, `${cell}: ${out(clean)}`);
		assert.doesNotMatch(clean.stdout, /outside backticks/);
	}
});

// why: catches F3.8 a skipped, todo or block-commented test, a longer id with the same start, or an annotated or second-line Must-cover id passing coverage
test('F3.8 plan-check --check-coverage reads every Must-cover line, faults annotated entries, and ignores skipped, todo and block-commented tests and longer ids', () => {
	const dir = kitTemp.makeTemp('plan-check-f38-');
	spawnSync('git', ['init', '-q', '-b', 'main'], { cwd: dir });
	fs.mkdirSync(path.join(dir, 'tests'));
	fs.writeFileSync(path.join(dir, 'tests', 'a.test.mjs'), [
		"test('K1 real title', () => {});",
		"test.skip('K2 skipped by modifier', () => {});",
		"it.todo('K3 a todo');",
		"test('K4 skipped by option', { skip: true }, () => {});",
		"test('K5 todo by option', { todo: 'later' }, () => {});",
		'/*',
		"test('K6 inside a block comment', () => {});",
		'*/',
		"test('MC-3-99 a longer id', () => {});",
		"const url = 'http://example.test/*'; // a quoted /* opens no comment",
		"test('K7 after a string with slashes', () => {});",
		"test('K8 real title with a pattern', () => { assert.match('a', /\\/*/); });",
		"test('K9 real title after the pattern', () => {});",
	].join('\n'));
	fs.writeFileSync(path.join(dir, 'plan.md'), `${planText([unit('U1', { Files: '`src/a.mjs`', Runs: 'parallel' })])}\n- **Must-cover:** K1, K2; K3, K4\n- **Must-cover:** K5, K6, MC-3, K7, K8, K9, K10 (the cache)\n`);
	const res = spawnSync(process.execPath, [CHECK, path.join(dir, 'plan.md'), '--check-coverage'], { cwd: dir, encoding: 'utf8' });
	const faults = res.stdout.split('\n').filter((l) => l.startsWith('fault:')).sort();
	assert.equal(res.status, 1, out(res));
	assert.deepEqual(faults, [
		'fault: Must-cover K2 is in no test title under tests/*.test.mjs',
		'fault: Must-cover K3 is in no test title under tests/*.test.mjs',
		'fault: Must-cover K4 is in no test title under tests/*.test.mjs',
		'fault: Must-cover K5 is in no test title under tests/*.test.mjs',
		'fault: Must-cover K6 is in no test title under tests/*.test.mjs',
		'fault: Must-cover MC-3 is in no test title under tests/*.test.mjs',
		'fault: the Must-cover entry "K10 (the cache)" is not a plain id (letters, digits, ".", "_" or "-"): write the id alone',
	]);
	assert.match(res.stdout, /coverage check: 10 must-cover id\(s\), 7 fault\(s\)/);
});

// why: catches F3.9 a Runs cell that is no way to run read as parallel, a unit after an alone unit put in the first wave, or a security tier, Threat-Bar or Dual-Horizon hidden by markdown, a code block, a comment or an empty heading
test('F3.9 plan-check faults non-canonical Runs cells, waves units after alone units, and reads tier security, Threat-Bar and Dual-Horizon only from written prose', async () => {
	const { pathToFileURL } = await import('node:url');
	const mod = await import(pathToFileURL(CHECK).href);
	const par = (id, file, over = {}) => unit(id, { Files: `\`${file}\``, Runs: 'parallel', ...over });
	// 1. Runs: "serial" is no way to run; "**alone**" is alone; "after U1 (uses its types)" orders.
	const serialRuns = planText([par('U1', 'src/a.mjs'), par('U2', 'src/b.mjs', { Runs: 'serial' })]);
	const bad = run(serialRuns);
	assert.equal(bad.status, 1, out(bad));
	assert.match(bad.stdout, /unit U2.*Runs cell "serial".*parallel, alone or after/);
	assert.equal(mod.dispatchSummary(serialRuns).mode, 'DIRECT_SERIAL');
	const bold = planText([par('U1', 'src/a.mjs'), par('U2', 'src/a.mjs', { Runs: '**alone**' }), par('U3', 'src/b.mjs'), par('U4', 'src/c.mjs', { Runs: 'after U1 (uses its types)' })]);
	const boldRun = run(`${bold}\n## Dual-Horizon\n\n- Impact now: three files.\n`);
	assert.equal(boldRun.status, 0, out(boldRun));
	assert.deepEqual(mod.dispatchSummary(bold), { mode: 'PARALLEL_SWARM', workers: 2, hardCap: 8, isolation: 'worktree', maxWaveWidth: 2, readyWaveWidth: 2, line: 'DISPATCH_MODE: PARALLEL_SWARM (workers=2, hardCap=8, isolation=worktree)' });
	// 2. Waves run over the whole graph: U3 after the alone U2 waits a wave, so the ready wave is U1 and U4.
	const barrier = planText([par('U1', 'src/a.mjs'), par('U2', 'src/b.mjs', { Runs: 'alone' }), par('U3', 'src/c.mjs', { Runs: 'after U2' }), par('U4', 'src/d.mjs')]);
	const waves = mod.dispatchSummary(barrier);
	assert.equal(waves.readyWaveWidth, 2, JSON.stringify(waves));
	assert.equal(waves.maxWaveWidth, 2, JSON.stringify(waves));
	// 3. tier: security written in markdown still counts toward the cap.
	const sec = (id) => par(id, `src/${id.toLowerCase()}.mjs`, { Title: 'guard (**tier:** `security`)' });
	const bar = (id) => `- **${id} Threat-Bar (Security):** Scope: the guard.`;
	const three = run(`${planText([sec('U1'), sec('U2'), sec('U3')])}\n## Bars\n\n${['U1', 'U2', 'U3'].map(bar).join('\n')}\n`);
	assert.equal(three.status, 1, out(three));
	assert.match(three.stdout, /the plan has 3 security units/);
	// 4. A Threat-Bar inside a code block, inside a comment, or a bare heading with nothing under it is no bar.
	const twoSec = planText([sec('U1'), sec('U2')]);
	for (const hidden of ['```\n- U2 Threat-Bar: Scope: the guard.\n```', '<!-- U2 Threat-Bar: Scope: the guard. -->', '### U2 Threat-Bar\n\n## Next']) {
		const r = run(`${twoSec}\n## Bars\n\n${bar('U1')}\n${hidden}\n`);
		assert.equal(r.status, 1, `${hidden}: ${out(r)}`);
		assert.match(r.stdout, /security unit U2 has no "U2 Threat-Bar" line/);
	}
	assert.equal(run(`${twoSec}\n## Bars\n\n${bar('U1')}\n### U2 Threat-Bar\n\nScope: the parser only.\n`).status, 0, 'control: a bar heading with its scope under it');
	// 5. A Dual-Horizon heading in a code block, in a comment, or with nothing under it is no section.
	const fresh = planText([par('U1', 'user/kit-tools/new-thing.mjs', { Files: '`user/kit-tools/new-thing.mjs` (new)' })]);
	for (const hidden of ['```\n## Dual-Horizon\n\n- Impact now: one tool.\n```', '<!--\n## Dual-Horizon\n\n- Impact now: one tool.\n-->', '## Dual-Horizon\n\n<!-- to write -->\n\n## Next\n']) {
		const r = run(`${fresh}\n${hidden}\n`);
		assert.equal(r.status, 1, `${hidden}: ${out(r)}`);
		assert.match(r.stdout, /no "## Dual-Horizon" section/);
	}
	assert.equal(run(`${fresh}\n## Dual-Horizon\n\n- Impact now: one tool.\n`).status, 0, 'control: a Dual-Horizon section with its impact');
});

// why: catches a ready queue that ignores chain length, lists more than five lanes, starts two units that share a file, or is no flag of plan-check at all (K411 U2-S4)
test('K411 plan-check enforces chain-length lane ordering and maxParallelLanes five cap', () => {
	// Contract: plan-check.mjs <plan> --ready-queue prints, on stdout, the ids of the units that may start now (no unmerged
	// "after" unit before them), longest remaining chain first, plan order among equals, at most 5 of them (maxParallelLanes).
	// The queue is lock-disjoint: two ready units that name one file never start together, the one first in that order wins the file
	// and the other waits (and takes no slot of the five).
	// Each section runs on its own, so one failing section never hides the others; the faults are asserted once at the end.
	const faults = [];
	const soft = (label, fn) => {
		try { fn(); } catch (e) { if (e && e.code === 'ERR_ASSERTION') faults.push(`${label}: ${e.message}`); else throw e; }
	};
	const queue = (rows) => {
		const dir = kitTemp.makeTemp('plan-ready-');
		spawnSync('git', ['init', '-q', '-b', 'main'], { cwd: dir });
		const file = path.join(dir, 'plan.md');
		fs.writeFileSync(file, planText(rows));
		return spawnSync(process.execPath, [CHECK, file, '--ready-queue'], { cwd: dir, encoding: 'utf8' });
	};
	const ids = (r) => [...new Set(r.stdout.match(/\bU\d+\b/g) || [])];
	const par = (id, file) => unit(id, { Files: `\`src/${file}.mjs\``, Runs: 'parallel' });
	const after = (id, file, prior) => unit(id, { Files: `\`src/${file}.mjs\``, Runs: `after ${prior}` });
	const nine = [par('U1', 'a'), par('U2', 'b'), after('U3', 'c', 'U2'), after('U4', 'd', 'U3'), par('U5', 'e'), par('U6', 'f'), par('U7', 'g'), par('U8', 'h'), par('U9', 'i')];
	soft('chain length first, five at most', () => {
		// Seven units can start; U2 heads a chain of three, so it leads, and the cap keeps five of the seven.
		const seven = queue(nine);
		assert.equal(seven.status, 0, `--ready-queue is a plan-check flag: ${seven.stderr}`);
		assert.deepEqual(ids(seven), ['U2', 'U1', 'U5', 'U6', 'U7'], `chain length first, then plan order, five at most: ${seven.stdout}`);
		// Exactly five can start: all five are listed, deepest chain first (U4 heads 3, U7 heads 2).
		const five = queue([par('U1', 'a'), par('U2', 'b'), par('U3', 'c'), par('U4', 'd'), after('U5', 'e', 'U4'), after('U6', 'f', 'U5'), par('U7', 'g'), after('U8', 'h', 'U7')]);
		assert.equal(five.status, 0, five.stderr);
		assert.deepEqual(ids(five), ['U4', 'U7', 'U1', 'U2', 'U3'], five.stdout);
		// Four can start: four are listed, never padded to five with units that wait.
		const four = queue([par('U1', 'a'), par('U2', 'b'), par('U3', 'c'), par('U4', 'd'), after('U5', 'e', 'U4')]);
		assert.deepEqual(ids(four), ['U4', 'U1', 'U2', 'U3'], four.stdout);
		assert.equal(queue(nine).stdout, seven.stdout, 'repeat: the same plan gives the same queue');
	});
	soft('lock-disjoint: two ready units that share a file', () => {
		// U1 and U2 both name src/a.mjs: only U1 (first in plan order) starts, U3 on its own file starts beside it.
		const shared = queue([par('U1', 'a'), par('U2', 'a'), par('U3', 'b')]);
		assert.equal(shared.status, 0, shared.stderr);
		assert.deepEqual(ids(shared), ['U1', 'U3'], `a file is locked to one unit at a time: ${shared.stdout}`);
		// The longer chain wins the file: U2 heads a chain of two (U3 waits on it), so U2 starts and U1 waits.
		const chain = queue([par('U1', 'x'), par('U2', 'x'), after('U3', 'c', 'U2')]);
		assert.deepEqual(ids(chain), ['U2'], `the deeper chain takes the shared file: ${chain.stdout}`);
		// A unit that waits on a shared file takes no slot: five other units still start, a sixth is cut by the cap.
		const room = queue([par('U1', 'a'), par('U2', 'a'), par('U3', 'c'), par('U4', 'd'), par('U5', 'e'), par('U6', 'f'), par('U7', 'g')]);
		assert.deepEqual(ids(room), ['U1', 'U3', 'U4', 'U5', 'U6'], `U2 waits on U1's file and costs no slot: ${room.stdout}`);
		assert.equal(queue([par('U1', 'a'), par('U2', 'a'), par('U3', 'b')]).stdout, shared.stdout, 'repeat: the same plan gives the same queue');
	});
	assert.deepEqual(faults, []);
});


// why: catches nine prod files in one unit passing without stepUp: true, a split recipe or next command missing, a hand-back whose collisionAttest is not HEAD or that prints on allow, an escaped finding that does not hold V2.1, Gemini usage double counted or its caps and thought parts missed, and a rollover granted to the wrong agent (Intake 37 38 43 47 48 U2-S10)
test('Intake 37 38 43 47 48 add Springboard checks Gemini metering and readyQueue', async () => {
	// Each section runs on its own, so one failing section never hides the others; the faults are asserted once at the end.
	const faults = [];
	const soft = (label, fn) => {
		try { fn(); } catch (e) { if (e && e.code === 'ERR_ASSERTION') faults.push(`${label}: ${e.message}`); else throw e; }
	};
	const helpers = await import('./kit-helpers.mjs');
	const warm = await import('../user/kit-tools/warm.mjs');
	const jsonl = (rows) => `${rows.map((r) => JSON.stringify(r)).join('\n')}\n`;
	const prod = (n) => Array.from({ length: n }, (_, i) => `\`src/m${i + 1}.mjs\``).join(', ');
	const dual = '\n## Dual-Horizon\n\n- Impact now: one more tool.\n- Impact later: a place to grow.\n';
	const check = (row) => run(`${planText([row])}${dual}`);
	// SB1: more than 8 prod files in a unit fail closed, unless the unit's row carries stepUp: true.
	soft('SB1 prod file cap', () => {
		const nine = check(unit('U1', { Files: prod(9) }));
		assert.equal(nine.status, 1, `9 prod files without stepUp: true: ${out(nine)}`);
		assert.match(out(nine), /U1/);
		assert.match(out(nine), /\b9\b/, 'it names the count');
		assert.match(out(nine), /stepUp: true/, 'it names the exact fix');
		assert.match(out(nine), /split/i, 'it names the folder split');
		assert.match(out(nine), /plan-check\.mjs/, 'it names the next command');
		for (const line of out(nine).split('\n').filter((l) => l.startsWith('fault:'))) assert.ok(Buffer.byteLength(line) <= 250, `a CLI diagnostic is at most 250 bytes: ${line.length} ${line}`);
		assert.equal(check(unit('U1', { Files: prod(8) })).status, 0, 'exactly 8 prod files pass (the cap is > 8)');
		assert.equal(check(unit('U1', { Files: `${prod(8)}, \`tests/a.test.mjs\`, \`tests/b.test.mjs\`` })).status, 0, 'test files are not prod files');
		assert.equal(check(unit('U1', { Files: prod(9), Done: 'x, stepUp: true' })).status, 0, 'stepUp: true lifts the cap');
		assert.equal(check(unit('U1', { Files: prod(9), Done: 'x, StepUp:  TRUE' })).status, 0, 'the token is read in any case and spacing');
		assert.equal(check(unit('U1', { Files: prod(9), Done: 'x, stepUp: false' })).status, 1, 'stepUp: false lifts nothing');
		assert.equal(check(unit('U1', { Files: prod(9), Done: 'x, nostepUp: true' })).status, 1, 'the token is a whole word');
	});
	// Intake 48: plan-check exports readyQueue.
	const planMod = await import(`${new URL('../user/kit-tools/plan-check.mjs', import.meta.url).href}`);
	soft('readyQueue export', () => {
		assert.equal(typeof planMod.readyQueue, 'function', 'plan-check.mjs exports readyQueue');
	});
	// SB2 (handoff.mjs): a hand-back's role line may carry collisionAttest, the HEAD its collision check ran on. HEAD itself is the allow,
	// and an allow prints nothing (0 B on stdout and stderr); another commit is refused on stderr, naming collisionAttest.
	soft('SB2 collisionAttest', () => {
		const repo = helpers.gitTree();
		const head = helpers.g(repo, 'rev-parse', 'HEAD').stdout.trim();
		const file = path.join(repo, 'handback.txt');
		const finding = JSON.stringify({ id: 'K1', severity: 'low', status: 'red', where: 'tests/a.test.mjs:1', claim: 'c', proof: 'p', fix: '-' });
		const attest = (extra) => {
			fs.writeFileSync(file, ['Prose the model wrote.', 'RECORD:', JSON.stringify({ role: 'builder', commit: head.slice(0, 7), ...extra }), finding].join('\n'));
			return spawnSync(process.execPath, [fileURLToPath(new URL('../user/kit-tools/handoff.mjs', import.meta.url)), 'check', file], { cwd: repo, encoding: 'utf8' });
		};
		const match = attest({ collisionAttest: head });
		assert.equal(match.status, 0, `a collisionAttest equal to HEAD is the allow: ${match.stderr}`);
		assert.equal(Buffer.byteLength(match.stdout), 0, 'the allow prints 0 B on stdout');
		assert.equal(Buffer.byteLength(match.stderr), 0, 'and 0 B on stderr');
		const stale = attest({ collisionAttest: '0'.repeat(40) });
		assert.equal(stale.status, 1, `a collisionAttest that is not HEAD is refused: ${stale.stdout}${stale.stderr}`);
		assert.match(stale.stderr, /collisionAttest/, stale.stderr);
		const bare = attest({});
		assert.equal(bare.status, 0, `control: a role line with no collisionAttest still passes: ${bare.stderr}`);
		assert.equal(Buffer.byteLength(bare.stdout) + Buffer.byteLength(bare.stderr), 0, 'control: and prints nothing');
		assert.equal(attest({ collisionAttest: head }).stdout, match.stdout, 'repeat: the same record gives the same answer');
	});
	// SB3 (plan-check --records): a record's role line may carry escapedFindings, the findings that got past the checks. Any above 0 is
	// HOLD V2.1: rc 1 and the words HOLD V2.1; 0 is rc 0 and no hold.
	soft('SB3 HOLD V2.1', () => {
		const roleRecord = (escapedFindings) => ['Prose the hand-back holds.', 'RECORD:', JSON.stringify({ role: 'tester', commit: '158ec54', unit: 'U1', clarity: 'clear', escapedFindings }), JSON.stringify(RECORD_FIELDS)].join('\n');
		const none = runWithRecords(planText([unit('U1')]), { 'rec1.jsonl': roleRecord(0) });
		assert.equal(none.status, 0, `0 escaped findings: no hold: ${out(none)}`);
		assert.doesNotMatch(out(none), /HOLD V2\.1/, 'no hold is printed at 0');
		const one = runWithRecords(planText([unit('U1')]), { 'rec1.jsonl': roleRecord(1) });
		assert.equal(one.status, 1, `1 escaped finding holds V2.1: ${out(one)}`);
		assert.match(out(one), /HOLD V2\.1/);
		assert.equal(runWithRecords(planText([unit('U1')]), { 'rec1.jsonl': roleRecord(1) }).status, one.status, 'repeat: the same records give the same rc');
	});
	// Intake 43: Gemini usage is the prompt (which already holds the cached tokens) + candidates + thoughts, counted once.
	soft('Gemini metering', () => {
		const dir = kitTemp.makeTemp('warm-gemini-');
		const planner = (usageMetadata) => ({ type: 'PLANNER_RESPONSE', usageMetadata });
		const big = path.join(dir, 'big.jsonl');
		fs.writeFileSync(big, jsonl([{ type: 'USER_INPUT' }, planner({ promptTokenCount: 100000, cachedContentTokenCount: 60000, candidatesTokenCount: 2000, thoughtsTokenCount: 14000 })]));
		const meter = warm.liveContextMeter(big);
		assert.equal(meter.tokens, 116000, `prompt 100000 + candidates 2000 + thoughts 14000, cached 60000 not added: ${JSON.stringify(meter)}`);
		assert.equal(meter.provider, 'gemini');
		assert.equal(warm.readContextIncremental(big).tokens, 116000, 'the incremental reader sizes the same row the same way');
		// A flat row names input, cache read and output apart: those stay additive.
		const flat = path.join(dir, 'flat.jsonl');
		fs.writeFileSync(flat, jsonl([{ type: 'PLANNER_RESPONSE', input_tokens: 1000, cache_read_tokens: 500, output_tokens: 100 }]));
		assert.equal(warm.liveContextMeter(flat).tokens, 1600);
		// Turn growth on Gemini rows: two prompt turns, the size going from 1100 to 3100 tokens.
		const grow = path.join(dir, 'grow.jsonl');
		fs.writeFileSync(grow, jsonl([{ type: 'USER_INPUT' }, planner({ promptTokenCount: 1000, candidatesTokenCount: 100 }), { type: 'USER_INPUT' }, planner({ promptTokenCount: 3000, cachedContentTokenCount: 2000, candidatesTokenCount: 100 })]));
		const growth = warm.summarizeTurnGrowth(grow);
		assert.equal(growth.turns, 2);
		assert.equal(growth.tokTurn, 1000, `(3100 - 1100) / 2 turns: ${JSON.stringify(growth)}`);
		assert.equal(growth.callTurn, 1, '2 model calls over 2 turns');
	});
	// Intake 43: call-cap.cjs reads Gemini transcripts for its caps. A Gemini subagent is stopped at 60 calls or $1 of list price
	// (59 calls and $0.99 go on), and the Lead's context watch crosses at 360000 tokens, not the 350000 a Claude Lead crosses at.
	const GEMINI_ROW = (usageMetadata) => ({ source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', model: 'gemini-4-neon', usageMetadata });
	soft('Gemini subagent caps', () => {
		const repo = helpers.gitTree();
		const dir = kitTemp.makeTemp('cap-gemini-caps-');
		const call = (name, rows) => {
			const transcript = path.join(dir, `${name}.jsonl`);
			fs.writeFileSync(transcript, jsonl(rows));
			const r = helpers.runHook('user/kit-hooks/call-cap.cjs', { hook_event_name: 'PreToolUse', cwd: repo, transcript_path: transcript, agent_id: `g-${name}`, agent_type: 'builder', tool_name: 'Write', tool_input: { file_path: 'src/a.txt', content: 'x' } });
			assert.equal(r.status, 0, r.stderr);
			return r.stdout ? JSON.parse(r.stdout).hookSpecificOutput : null;
		};
		const calls = (n) => Array.from({ length: n }, () => GEMINI_ROW({ candidatesTokenCount: 1 }));
		const stopped = (o) => Boolean(o) && o.permissionDecision === 'deny';
		assert.equal(stopped(call('calls59', calls(59))), false, '59 Gemini calls go on');
		const sixty = call('calls60', calls(60));
		assert.equal(stopped(sixty), true, `60 Gemini calls stop the subagent: ${JSON.stringify(sixty)}`);
		assert.match(String(sixty.permissionDecisionReason), /60/, 'the stop names the 60-call cap');
		// $15 per million output tokens at gemini-4-neon: 66000 tokens are $0.99, 66667 are $1.000005.
		assert.equal(stopped(call('usd099', [GEMINI_ROW({ candidatesTokenCount: 66000 })])), false, '$0.99 of Gemini output goes on');
		const dollar = call('usd100', [GEMINI_ROW({ candidatesTokenCount: 66667 })]);
		assert.equal(stopped(dollar), true, `$1.00 of Gemini output stops the subagent: ${JSON.stringify(dollar)}`);
		assert.match(String(dollar.permissionDecisionReason), /\$1\.00|dollar/i, 'the stop names the $1 cap');
	});
	soft('Gemini Lead 360K watch', () => {
		const repo = helpers.gitTree();
		const tmp = kitTemp.makeTemp('cap-gemini-lead-tmp-');
		const dir = kitTemp.makeTemp('cap-gemini-lead-');
		const env = { TEMP: tmp, TMP: tmp, TMPDIR: tmp };
		// With no lead-state record the watch has nothing to write, but a crossing still leaves its once-per-crossing marker in the temp folder.
		const crossed = (name, rows, session) => {
			const transcript = path.join(dir, `${name}.jsonl`);
			fs.writeFileSync(transcript, jsonl(rows));
			const r = helpers.runHook('user/kit-hooks/call-cap.cjs', { hook_event_name: 'PreToolUse', cwd: repo, session_id: session, transcript_path: transcript, tool_name: 'Read', tool_input: { file_path: 'x', limit: 5 } }, env);
			assert.equal(r.status, 0, r.stderr);
			return fs.existsSync(path.join(tmp, 'kit-context-watch', session));
		};
		const gemini = (prompt) => [GEMINI_ROW({ promptTokenCount: prompt, candidatesTokenCount: 0 })];
		const claude = (tokens) => [{ message: { role: 'user', content: 'go' } }, { message: { role: 'assistant', id: `m-${tokens}`, model: 'claude-sonnet-5-5', usage: { input_tokens: tokens, output_tokens: 1 } } }];
		assert.equal(crossed('c349', claude(349999), 'lead-claude-under'), false, 'control: a Claude Lead under 350000 has not crossed');
		assert.equal(crossed('c350', claude(350000), 'lead-claude-at'), true, 'control: a Claude Lead crosses at 350000');
		assert.equal(crossed('g355', gemini(355000), 'lead-gemini-355'), false, 'a Gemini Lead at 355000 has not crossed: its line is 360000');
		assert.equal(crossed('g359', gemini(359999), 'lead-gemini-under'), false, 'a Gemini Lead one token under 360000 has not crossed');
		assert.equal(crossed('g360', gemini(360000), 'lead-gemini-at'), true, 'a Gemini Lead crosses at 360000');
	});
	// Intake 43: canary.cjs reads a Gemini agent's final report from the last model row's content parts (a Vertex response row:
	// candidates[0].content.parts, finishReason): thought: true parts are the model thinking aloud and never the report, and a row whose
	// parts hold a functionCall is a tool call (finishReason STOP or not), not a final report.
	soft('Gemini parts skip thought: true', () => {
		const dir = helpers.canaryRepo();
		const row = (parts, finishReason = 'STOP') => ({ source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', model: 'gemini-4-neon', candidates: [{ content: { role: 'model', parts }, finishReason }] });
		let n = 0;
		const stop = (rows) => {
			const transcript = path.join(dir, `gemini-${++n}.jsonl`);
			fs.writeFileSync(transcript, jsonl(rows));
			return helpers.canary({ cwd: dir, hook_event_name: 'SubagentStop', agent_type: 'builder', agent_id: `gem${n}`, agent_transcript_path: transcript }).status;
		};
		const PHRASE = helpers.FAKE_PHRASE;
		assert.equal(stop([row([{ text: `${PHRASE} thinking it over`, thought: true }, { text: 'All done, nothing more to say.' }])]), 2, 'the phrase only in a thought part: the report (the visible text) does not open with it, so the stop is held');
		assert.equal(stop([row([{ text: 'plan the answer', thought: true }, { text: `${PHRASE} Closed out U1.` }])]), 0, 'a thought part first, then a report that opens with the phrase: allowed');
		assert.equal(stop([row([{ text: 'I will read the file.' }, { functionCall: { name: 'Read', args: { file_path: 'a.txt' } } }])]), 0, 'a STOP row that carries a functionCall is no final report: nothing to hold');
		assert.equal(stop([row([{ text: 'I will read the file.' }, { functionCall: { name: 'Read', args: { file_path: 'a.txt' } } }]), row([{ text: 'done, no phrase' }])]), 2, 'the final row after a tool call is the report, and it does not open with the phrase');
		assert.equal(stop([row([{ text: 'hidden', thought: true }], 'STOP')]), 0, 'a row of thought parts alone has no report: unchecked, not held');
	});
	// Intake 48: rolloverEligible({ tokens, compactions, retries, rollovers, role, lane, nextRole, nextLane }) is true only for a live context
	// under 75000 tokens (strictly), with no compaction, no retry and no earlier rollover, the next unit in the same role and lane as the
	// agent's own, and never for a cold test-reviewer or checker.
	soft('rolloverEligible', () => {
		assert.equal(typeof warm.rolloverEligible, 'function', 'warm.mjs exports rolloverEligible');
		const base = { tokens: 74999, compactions: 0, retries: 0, rollovers: 0, role: 'builder', lane: 'A', nextRole: 'builder', nextLane: 'A' };
		const got = (over) => warm.rolloverEligible({ ...base, ...over });
		const wrong = [];
		const expectTrue = (what, over) => { if (got(over) !== true) wrong.push(`${what}: not eligible`); };
		const expectFalse = (what, over) => { if (got(over) !== false) wrong.push(`${what}: eligible`); };
		expectTrue('74999 tokens, no compaction, retry or rollover, same role and lane', {});
		expectFalse('75000 tokens (the cap is strict)', { tokens: 75000 });
		expectFalse('a compaction', { compactions: 1 });
		expectFalse('a retry', { retries: 1 });
		expectFalse('a second rollover (at most one)', { rollovers: 1 });
		expectFalse('a different lane for the next unit', { nextLane: 'B' });
		expectFalse('a different role for the next unit', { nextRole: 'tester' });
		expectTrue('the same role in another case', { nextRole: 'Builder' });
		expectFalse('a cold test-reviewer', { role: 'test-reviewer', nextRole: 'test-reviewer' });
		expectFalse('a cold Test-Reviewer in any case', { role: 'Test-Reviewer', nextRole: 'Test-Reviewer' });
		expectFalse('a cold checker', { role: 'checker', nextRole: 'checker' });
		expectFalse('a cold Checker in any case', { role: 'Checker', nextRole: 'Checker' });
		expectTrue('a tester in its own lane', { role: 'tester', nextRole: 'tester' });
		assert.deepEqual(wrong, [], 'the rollover rule');
	});
	assert.deepEqual(faults, []);
});

// why: catches plan-check ready-queue accepting graph faults, bad plan locks, missing Units, alone concurrency, unknownAfter, unnormalized paths, or invalid escapedFindings
test('plan-check ready-queue refuses faults and respects alone, unknownAfter, --merged, path normalization, and strict escapedFindings', async () => {
	const { pathToFileURL } = await import('node:url');
	const mod = await import(pathToFileURL(CHECK).href);
	const par = (id, file, over = {}) => unit(id, { Files: `\`${file}\``, Runs: 'parallel', ...over });
	const alone = (id, file, over = {}) => unit(id, { Files: `\`${file}\``, Runs: 'alone', ...over });
	const after = (id, file, prior, over = {}) => unit(id, { Files: `\`${file}\``, Runs: `after ${prior}`, ...over });
	const runQueue = (text, extraArgs = [], setupDir = null) => {
		const dir = kitTemp.makeTemp('plan-ready-hard-');
		spawnSync('git', ['init', '-q', '-b', 'main'], { cwd: dir });
		spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '--allow-empty', '-q', '-m', 'init'], { cwd: dir });
		const file = path.join(dir, 'plan.md');
		fs.writeFileSync(file, text);
		if (setupDir) setupDir(dir, file);
		return spawnSync(process.execPath, [CHECK, file, '--ready-queue', ...extraArgs], { cwd: dir, encoding: 'utf8' });
	};
	const listOf = (r) => r.stdout.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);

	// 1. Missing Units table and structural graphFaults (cycle, unknownAfter, duplicate id, bad Runs) are refused with rc=1.
	assert.equal(runQueue('# Plan with no units\n').status, 1, 'missing ## Units must fail');
	assert.equal(runQueue(planText([after('U1', 'src/a.mjs', 'U2'), after('U2', 'src/b.mjs', 'U1')])).status, 1, 'cycle must fail');
	assert.equal(runQueue(planText([after('U1', 'src/a.mjs', 'U99')])).status, 1, 'unknownAfter must fail');
	assert.equal(runQueue(planText([par('U1', 'src/a.mjs'), par('u1', 'src/b.mjs')])).status, 1, 'duplicate unit id must fail');
	assert.equal(runQueue(planText([par('U1', 'src/a.mjs', { Runs: 'serial' })])).status, 1, 'invalid Runs cell must fail');
	assert.equal(runQueue(planText([par('U1', 'src/a.mjs', { Files: '`src/a.mjs`, src/b.mjs' })])).status, 1, 'mixed backticks must fail');

	// 2. Corrupt or mismatched kit-plan-lock.json when present is refused by --ready-queue.
	const badPlanLock = runQueue(planText([par('U1', 'src/a.mjs'), par('U2', 'src/b.mjs')]), [], (dir) => {
		fs.writeFileSync(path.join(dir, '.git', 'kit-plan-lock.json'), JSON.stringify({ planSha256: 'b'.repeat(64) }));
	});
	assert.equal(badPlanLock.status, 1, `bad kit-plan-lock.json must fail: ${out(badPlanLock)}`);
	assert.match(out(badPlanLock), /kit-plan-lock\.json/);

	// 3. Runs: alone never runs concurrently with parallel units.
	const aloneFirst = runQueue(planText([alone('U1', 'src/a.mjs'), par('U2', 'src/b.mjs'), par('U3', 'src/c.mjs')]));
	assert.equal(aloneFirst.status, 0, out(aloneFirst));
	assert.deepEqual(listOf(aloneFirst), ['U1'], 'when alone unit leads, it starts alone');
	const parFirst = runQueue(planText([par('U1', 'src/a.mjs'), par('U2', 'src/b.mjs'), alone('U3', 'src/c.mjs')]));
	assert.equal(parFirst.status, 0, out(parFirst));
	assert.deepEqual(listOf(parFirst), ['U1', 'U2'], 'alone unit waits when parallel units start first');

	// 4. --merged advances the ready queue and unlocks downstream or waiting alone units; bad --merged exits 2.
	const mergedStep = runQueue(planText([par('U1', 'src/a.mjs'), after('U2', 'src/b.mjs', 'U1'), alone('U3', 'src/c.mjs')]), ['--merged', 'U1']);
	assert.equal(mergedStep.status, 0, out(mergedStep));
	assert.deepEqual(listOf(mergedStep), ['U2'], 'after U1 is merged, U2 starts and alone U3 waits');
	const mergedBoth = runQueue(planText([par('U1', 'src/a.mjs'), after('U2', 'src/b.mjs', 'U1'), alone('U3', 'src/c.mjs')]), ['--merged', 'U1,U2']);
	assert.equal(mergedBoth.status, 0, out(mergedBoth));
	assert.deepEqual(listOf(mergedBoth), ['U3'], 'once U1 and U2 are merged, alone U3 starts');
	assert.equal(runQueue(planText([par('U1', 'src/a.mjs')]), ['--merged', '']).status, 2, 'empty --merged exits 2');
	assert.equal(runQueue(planText([par('U1', 'src/a.mjs')]), ['--merged', '--whys']).status, 2, 'flag-like --merged exits 2');

	// 5. Direct readyQueue() excludes unknownAfter and normalizes paths (./, ../, \, case).
	assert.deepEqual(mod.readyQueue(planText([after('U1', 'src/a.mjs', 'U99'), par('U2', 'src/b.mjs')])), ['U2'], 'unknownAfter is never startable');
	const unnorm = planText([
		par('U1', 'src/a.mjs'),
		par('U2', 'src/sub/../a.mjs'),
		par('U3', './src/a.mjs'),
		par('U4', 'SRC\\A.MJS'),
		par('U5', 'src/b.mjs'),
	]);
	assert.deepEqual(mod.readyQueue(unnorm), ['U1', 'U5'], 'normalized paths collide as one file');

	// 6. SB3 escapedFindings holds (rc=1, HOLD V2.1) on ANY non-zero or non-non-negative-integer value.
	const recWith = (escapedFindings) => ['Prose.', 'RECORD:', JSON.stringify({ role: 'tester', commit: '158ec54', unit: 'U1', clarity: 'clear', escapedFindings }), JSON.stringify(RECORD_FIELDS)].join('\n');
	assert.equal(runWithRecords(planText([unit('U1')]), { 'rec1.jsonl': recWith(0) }).status, 0, '0 passes');
	for (const badVal of [-1, 0.5, 1.5, '0', '1', 'NaN', null, false]) {
		const res = runWithRecords(planText([unit('U1')]), { 'rec1.jsonl': recWith(badVal) });
		assert.equal(res.status, 1, `escapedFindings=${JSON.stringify(badVal)} must hold: ${out(res)}`);
		assert.match(out(res), /HOLD V2\.1/, `escapedFindings=${JSON.stringify(badVal)} must emit HOLD V2.1`);
	}
});

// why: catches build-record --draft-tests mis-mapping shared files, ignoring corrupt or forged close logs, taking bad flags, or mangling closeout IDs
test('build-record --draft-tests enforces full-plan ownership, close-log HMAC and ancestry, strict flags, and safe closeout ID matching', async () => {
	const { pathToFileURL } = await import('node:url');
	const contracts = await import(pathToFileURL(fileURLToPath(new URL('../user/kit-tools/contracts.mjs', import.meta.url))).href);
	const BUILD_RECORD = fileURLToPath(new URL('../scripts/build-record.mjs', import.meta.url));
	const dir = kitTemp.makeTemp('draft-hard-');
	const home = kitTemp.makeTemp('draft-home-');
	const gitEnv = { ...process.env, GIT_AUTHOR_DATE: '2026-12-05T12:00:00Z', GIT_COMMITTER_DATE: '2026-12-05T12:00:00Z', KIT_CLAUDE_HOME: home, CLAUDE_CONFIG_DIR: home, KIT_RECORD_ROOT: dir };
	const git = (...a) => spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'commit.gpgsign=false', ...a], { cwd: dir, encoding: 'utf8', env: gitEnv });
	const draft = (...a) => spawnSync(process.execPath, [BUILD_RECORD, '--draft-tests', ...a], { cwd: dir, encoding: 'utf8', env: gitEnv });

	assert.equal(git('init', '-q', '-b', 'main').status, 0);
	fs.mkdirSync(path.join(dir, 'tests'));
	fs.mkdirSync(path.join(dir, 'docs', 'plans'), { recursive: true });
	const planPath = path.join(dir, 'docs', 'plans', 'plan.md');
	fs.writeFileSync(planPath, [
		'# Batch plan - hard',
		'',
		'## Units',
		'',
		'| Id | Title | Files | Tests | Done when | Risk | Tester | Runs | Built by |',
		'|---|---|---|---|---|---|---|---|---|',
		'| U1 | first | `./tests/a.test.mjs`, `tests/sub/../a.test.mjs`, `tests/shared.test.mjs` | x | done | low | tester | alone | builder |',
		'| U2 | second | `tests/shared.test.mjs`, `tests/b.test.mjs` | y | done | low | tester | alone | builder |',
		'',
	].join('\n'));
	fs.writeFileSync(path.join(dir, 'tests', 'a.test.mjs'), "test('base a', () => {});\n");
	fs.writeFileSync(path.join(dir, 'tests', 'b.test.mjs'), "test('base b', () => {});\n");
	fs.writeFileSync(path.join(dir, 'tests', 'shared.test.mjs'), "test('base shared', () => {});\n");
	assert.equal(git('add', '.').status, 0);
	assert.equal(git('commit', '-qm', 'base').status, 0);
	assert.equal(git('update-ref', 'refs/remotes/origin/main', 'HEAD').status, 0);
	const baseSha = git('rev-parse', 'HEAD').stdout.trim();

	// Create an orphan commit on a side branch whose SHA is NOT an ancestor of HEAD.
	assert.equal(git('checkout', '-q', '-b', 'side').status, 0);
	fs.writeFileSync(path.join(dir, 'side.txt'), 'side\n');
	assert.equal(git('add', 'side.txt').status, 0);
	assert.equal(git('commit', '-qm', 'side').status, 0);
	const sideSha = git('rev-parse', 'HEAD').stdout.trim();
	assert.equal(git('checkout', '-q', 'main').status, 0);

	// Add new tests on main.
	fs.appendFileSync(path.join(dir, 'tests', 'a.test.mjs'), "test('new a', () => {});\n");
	fs.appendFileSync(path.join(dir, 'tests', 'b.test.mjs'), "test('new b', () => {});\n");
	fs.appendFileSync(path.join(dir, 'tests', 'shared.test.mjs'), "test('new shared', () => {});\n");
	fs.writeFileSync(path.join(dir, 'tests', 'fix.test.mjs'), [
		"test('handles F1.2 and F1-2 safely', () => {});",
		"test('covers F1 and F2 together', () => {});",
		'',
	].join('\n'));
	assert.equal(git('add', '.').status, 0);
	assert.equal(git('commit', '-qm', 'new tests').status, 0);
	const headSha = git('rev-parse', 'HEAD').stdout.trim();

	// 1. Empty or flag-like values for --plan / --closeout exit 2.
	for (const bad of [['--plan', ''], ['--plan', '--closeout'], ['--closeout', ''], ['--closeout', '--plan']]) {
		const r = draft(...bad);
		assert.equal(r.status, 2, `${JSON.stringify(bad)} must exit 2: ${r.stdout}${r.stderr}`);
	}

	// 2. Corrupt kit-unit-close.jsonl fails closed with exit 2.
	const closeLog = path.join(dir, '.git', 'kit-unit-close.jsonl');
	fs.writeFileSync(closeLog, '{not json\n');
	const corrupt = draft('--plan', planPath);
	assert.equal(corrupt.status, 2, `corrupt close log must exit 2: ${corrupt.stdout}${corrupt.stderr}`);
	assert.equal(corrupt.stdout.trim(), '');

	// 3. HMAC verification with red-run.key + head ancestry + full-plan owners map before eligibility filter.
	const key = Buffer.alloc(32, 7);
	const keyDir = path.join(home, 'kit-guard', contracts.recordNameOf(dir));
	fs.mkdirSync(keyDir, { recursive: true });
	fs.writeFileSync(path.join(keyDir, 'red-run.key'), key);
	const validU1 = contracts.signProofRow({ unit: 'U1', base: baseSha, head: headSha, testIntegrity: 0, unitCheck: 0, at: '2026-12-05T12:00:00Z' }, key);
	const nonAncestorU2 = contracts.signProofRow({ unit: 'U2', base: baseSha, head: sideSha, testIntegrity: 0, unitCheck: 0, at: '2026-12-05T12:00:00Z' }, key);
	const forgedU2 = { unit: 'U2', base: baseSha, head: headSha, testIntegrity: 0, unitCheck: 0, at: '2026-12-05T12:00:00Z', alg: 'hmac-sha256', hmac: '0'.repeat(64) };
	fs.writeFileSync(closeLog, [validU1, nonAncestorU2, forgedU2].map((r) => JSON.stringify(r)).join('\n') + '\n');

	const closeoutPath = path.join(dir, 'closeout.json');
	fs.writeFileSync(closeoutPath, JSON.stringify({
		findings: [
			{ id: 'F1', severity: 'high' },
			{ id: 'F1.2', severity: 'high' },
			{ id: 'F1-2', severity: 'medium' },
			{ id: 'F2', severity: 'low' },
		],
	}));
	const res = draft('--plan', planPath, '--closeout', closeoutPath);
	assert.equal(res.status, 0, `draft-tests failed: ${res.stdout}${res.stderr}`);
	const parsed = JSON.parse(res.stdout);
	// U1 has normalized/deduped tests/a.test.mjs -> mapped to U1; tests/shared.test.mjs is owned by U1 & U2 -> unmapped even though U2 is ineligible!
	// U2's tests/b.test.mjs is unmapped because U2's close rows failed ancestry / HMAC.
	assert.deepEqual(parsed.items, [{ id: 'U1', tests: ['tests/a.test.mjs::new a'] }]);
	assert.deepEqual(parsed.unmapped, ['tests/b.test.mjs::new b', 'tests/shared.test.mjs::new shared']);
	// Closeout matching: F1 does NOT match F1.2 or F1-2; ALL matching IDs per test are emitted; each row includes finding:id.
	assert.deepEqual(parsed.fixes, [
		{ id: 'F1', finding: 'F1', test: 'tests/fix.test.mjs::covers F1 and F2 together' },
		{ id: 'F1-2', finding: 'F1-2', test: 'tests/fix.test.mjs::handles F1.2 and F1-2 safely' },
		{ id: 'F1.2', finding: 'F1.2', test: 'tests/fix.test.mjs::handles F1.2 and F1-2 safely' },
		{ id: 'F2', finding: 'F2', test: 'tests/fix.test.mjs::covers F1 and F2 together' },
	]);
});

// The retired rule tags left in a text, read from the migration map. results/t12/RESULT.md sits outside the pre-grade
// scan, so these cases are what holds it.
function retiredTags(root, text) {
	const mapFile = path.join(root, 'docs/migrations/2.0.0-retired.json');
	assert.ok(fs.existsSync(mapFile), 'docs/migrations/2.0.0-retired.json exists');
	const ids = JSON.parse(fs.readFileSync(mapFile, 'utf8')).retired.map((e) => e.id);
	assert.ok(ids.length > 0, 'the migration map lists retired ids');
	return text.match(new RegExp(`\\brule:(${ids.join('|')})(?![a-z0-9-])`, 'g'));
}

// why: doc claim: move destination reference files receive complete ASCII content, balanced fences, and zero retired tags
test('U2 move destinations receive tiers craft-floor diagrams handoff-template and patterns-and-dispatch with balanced fences', () => {
	const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
	const required = [
		['user/skills/pre-pr-sweep/references/tiers.md', /Sweep Tiers/, /After the sweep:/],
		['user/skills/ui-craft/references/craft-floor.md', /Craft Floor/, /"looks fine" is not a bar/],
		['user/skills/ui-craft/references/diagrams.md', /Diagrams That Explain/, /a figure that names parts without showing/],
		['user/skills/closeout/references/handoff-template.md', /Handoff Message Structure/, /How: the closeout skill/],
		['user/skills/agent-team-build/references/patterns-and-dispatch.md', /Parallel read-only agents/, /Direct default & one session per prong/],
	];
	const faults = [];
	for (const [rel, pattern, last] of required) {
		const abs = path.join(root, rel);
		if (!fs.existsSync(abs)) { faults.push(`missing ${rel}`); continue; }
		const text = fs.readFileSync(abs, 'utf8');
		if (!pattern.test(text)) faults.push(`${rel} missing expected moved content`);
		if (!last.test(text)) faults.push(`${rel} is cut short: its last section is gone`);
		if (!/^[\x00-\x7f]*$/.test(text)) faults.push(`${rel} has non-ASCII bytes`);
		const fences = text.split(/\r?\n/).filter((l) => /^\s*```/.test(l)).length;
		if (fences % 2 !== 0) faults.push(`${rel} has unbalanced code fences (${fences})`);
		if (rel.endsWith('handoff-template.md') && (text.split(/\r?\n/).length < 20 || fences < 2)) {
			faults.push(`handoff-template.md truncated (${text.split(/\r?\n/).length} lines, ${fences} fences)`);
		}
		const left = retiredTags(root, text);
		if (left) faults.push(`${rel} still holds retired tags: ${left.join(', ')}`);
	}
	assert.deepEqual(faults, []);
});

// why: doc claim: FORMAT_SKILLS pr-body, release-notes, and adr SKILL.md receive moved guidance under 14000 B with zero retired tags
test('U2 FORMAT_SKILLS pr-body release-notes and adr SKILL.md receive moved guidance cleanly', () => {
	const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
	const targets = [
		['user/skills/pr-body/SKILL.md', 'Every outward piece starts from its format'],
		['user/skills/release-notes/SKILL.md', 'Tag the full SHA CI tested'],
		['user/skills/adr/SKILL.md', 'Engineering Decisions Documents'],
	];
	const faults = [];
	for (const [rel, needle] of targets) {
		const abs = path.join(root, rel);
		if (!fs.existsSync(abs)) { faults.push(`missing ${rel}`); continue; }
		const text = fs.readFileSync(abs, 'utf8');
		if (!text.includes(needle)) faults.push(`${rel} missing ${JSON.stringify(needle)}`);
		if (Buffer.byteLength(text, 'utf8') > 14000) faults.push(`${rel} exceeds 14000 B`);
		const left = retiredTags(root, text);
		if (left) faults.push(`${rel} still holds retired tags: ${left.join(', ')}`);
	}
	assert.deepEqual(faults, []);
});

// why: doc claim: memory/agent-teams.md, reviewer.md, and non-rules docs repoint all retired tags and keep skills under 14000 B
test('U2 memory/agent-teams.md and non-rules docs repoint all retired tags preserving G3-10..G3-24 G3-38 pins', () => {
	const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
	const docs = [
		'memory/agent-teams.md', 'user/agents/reviewer.md', 'standards/agent-team-adapter.md',
		'NEW-PROJECT.md', 'TRIALS.md', 'EXISTING-PROJECT.md', 'results/t12/RESULT.md',
		'user/skills/plan-feature/SKILL.md', 'user/skills/plan-feature/SOURCES.md',
		'user/skills/plan-feature/references/design-doc.md', 'user/skills/plan-feature/references/executing.md',
		'user/skills/plan-feature/references/plan-format.md', 'user/skills/pre-pr-sweep/SKILL.md',
		'user/skills/pre-pr-sweep/references/angles.md', 'user/skills/pre-pr-sweep/references/SOURCES.md',
		'user/skills/agent-team-build/SKILL.md', 'user/skills/agent-team-build/orchestrated.md',
		'user/skills/agent-team-build/references/SOURCES.md', 'user/skills/agent-team-build/references/finishing-a-branch.md',
		'user/skills/agent-team-build/references/parallel-dispatch.md', 'user/skills/agent-team-build/references/worktrees.md',
		'user/skills/agent-team-build/templates/builder-brief.md', 'user/skills/agent-team-build/templates/checker-brief.md',
		'user/skills/agent-team-build/templates/orchestrator-brief.md', 'user/skills/agent-team-build/templates/project-adapter.md',
		'user/skills/agent-team-build/templates/tester-brief.md', 'user/skills/brainstorm/SKILL.md',
		'user/skills/closeout/SKILL.md', 'user/skills/debugging/SKILL.md', 'user/skills/debugging/references/defense-and-waiting.md',
		'user/skills/human-factor/SKILL.md', 'user/skills/methodology-kit/SKILL.md',
		'user/skills/ui-craft/SKILL.md', 'user/skills/ui-craft/SOURCES.md',
		'user/skills/ui-review/SKILL.md', 'user/skills/ui-review/SOURCES.md',
	];
	const faults = [];
	for (const rel of docs) {
		const abs = path.join(root, rel);
		if (!fs.existsSync(abs)) { faults.push(`missing ${rel}`); continue; }
		const text = fs.readFileSync(abs, 'utf8');
		const left = retiredTags(root, text);
		if (left) faults.push(`${rel} still holds retired tags: ${left.join(', ')}`);
		if (rel.endsWith('SKILL.md') && Buffer.byteLength(text, 'utf8') > 14000) faults.push(`${rel} > 14000 B`);
	}
	const reviewerPath = path.join(root, 'user/agents/reviewer.md');
	if (!fs.existsSync(reviewerPath)) faults.push('missing user/agents/reviewer.md');
	else if (!/rule:pre-pr-deep-sweep/.test(fs.readFileSync(reviewerPath, 'utf8'))) faults.push('user/agents/reviewer.md missing rule:pre-pr-deep-sweep');
	assert.deepEqual(faults, []);
});

// why: doc claim: exact-copy twins canary-phrase.mjs and visuals.mjs stay identical and U2 scripts hold zero retired tags
test('U2 exact-copy twins canary-phrase and visuals plus comment-only scripts stay identical and base-compatible', () => {
	const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
	const faults = [];
	for (const [a, b] of [
		['project/.claude/canary-phrase.mjs', 'user/kit-tools/audits/canary-phrase.mjs'],
		['project/.claude/visuals.mjs', 'user/kit-tools/audits/visuals.mjs'],
	]) {
		const pa = path.join(root, a);
		const pb = path.join(root, b);
		if (!fs.existsSync(pa) || !fs.existsSync(pb)) { faults.push(`missing twin: ${a} vs ${b}`); continue; }
		if (!fs.readFileSync(pa).equals(fs.readFileSync(pb))) {
			faults.push(`twin mismatch: ${a} vs ${b}`);
		}
	}
	const scripts = [
		'project/.claude/tracking-check.mjs', 'project/.claude/project-map.mjs', 'project/.claude/release-check.mjs',
		'project/.claude/visuals.mjs', 'user/kit-tools/audits/visuals.mjs', 'project/.claude/canary-phrase.mjs',
		'user/kit-tools/audits/canary-phrase.mjs', 'scripts/build-record.mjs', 'scripts/pr-scope.mjs',
		'user/skills/closeout/audit.mjs', 'user/skills/pre-pr-sweep/audit.mjs', 'user/skills/release-notes/audit.mjs',
		'user/skills/pre-pr-sweep/approve.mjs', 'user/kit-hooks/canary.cjs', 'user/kit-hooks/call-cap.cjs',
		'user/kit-hooks/sweep-guard.cjs',
	];
	for (const rel of scripts) {
		const abs = path.join(root, rel);
		if (!fs.existsSync(abs)) { faults.push(`missing ${rel}`); continue; }
		const text = fs.readFileSync(abs, 'utf8');
		const left = retiredTags(root, text);
		if (left) faults.push(`${rel} still holds retired tags: ${left.join(', ')}`);
	}
	assert.deepEqual(faults, []);
});

// why: guards rule:dual-horizon (Weekly #1 O-0 rewrite-or-port differential shadow and SPOF-05 signed outage receipt in plan-check.mjs)
test('U4 plan-check.mjs owes a Differential Shadow section on rewrite-or-port, and takes --degraded-deliberation on a 3+ family repo only with a verified outage receipt', async (t) => {
	assert.match(fs.readFileSync(path.resolve('user/kit-tools/plan-check.mjs'), 'utf8'), /Differential Shadow/);
	const { pathToFileURL } = await import('node:url');
	const { createHash } = await import('node:crypto');
	const par = (id, file, over = {}) => unit(id, { Files: `\`${file}\``, Runs: 'parallel', ...over });
	const DUAL = '\n## Dual-Horizon\n\n- Impact now: one more module.\n- Impact later: a place to grow.\n';
	const SHADOW = '\n## Differential Shadow\n\n- Corpus: 240 recorded inputs, old vs new through scripts/diff-shadow.mjs, parity before merge.\n';

	// why: catches a planned -core split or port that locks with no differential shadow section, so its parity is never proven
	await t.test('a planned -core file meets rewrite-or-port and needs a Differential Shadow section beside Dual-Horizon', async () => {
		const m = await import(pathToFileURL(CHECK).href);
		const split = par('U1', 'user/kit-tools/plan-core.mjs', { Files: '`user/kit-tools/plan-core.mjs` (new)' });
		const plain = planText([split]);
		assert.ok(m.evaluateHorizon(plain).triggers.includes('rewrite-or-port'), 'a new -core file meets rewrite-or-port');
		const dualOnly = run(`${plain}${DUAL}`);
		assert.equal(dualOnly.status, 1, `a -core split with no Differential Shadow section passed: ${out(dualOnly)}`);
		assert.match(out(dualOnly), /Differential Shadow/);
		const both = run(`${plain}${DUAL}${SHADOW}`);
		assert.equal(both.status, 0, out(both));
		const emptyShadow = run(`${plain}${DUAL}\n## Differential Shadow\n\n## Collision notes\n`);
		assert.equal(emptyShadow.status, 1, `an empty Differential Shadow section passed: ${out(emptyShadow)}`);
		// control: a new plain module owes Dual-Horizon only
		const fresh = par('U1', 'user/kit-tools/new-thing.mjs', { Files: '`user/kit-tools/new-thing.mjs` (new)' });
		const plainNew = run(`${planText([fresh])}${DUAL}`);
		assert.equal(plainNew.status, 0, `a plain new module asked for a shadow: ${out(plainNew)}`);
	});

	// A 2-unit batch plan in a repo whose committed kit.config.json measures all four families, a degraded plan lock for it,
	// and a red-run key in a throwaway Claude folder: what --lock-rows --degraded-deliberation reads.
	const contracts = await import(pathToFileURL(fileURLToPath(new URL('../user/kit-tools/contracts.mjs', import.meta.url))).href);
	const rig = () => {
		const dir = kitTemp.makeTemp('plan-check-u4-');
		const g = (...a) => spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'commit.gpgsign=false', ...a], { cwd: dir, encoding: 'utf8' });
		g('init', '-q', '-b', 'main');
		fs.writeFileSync(path.join(dir, 'kit.config.json'), JSON.stringify({ models: { measured: ['claude-opus-5-5', 'gemini-4-carbon', 'gpt-5.4', 'grok-4.7'] } }));
		g('add', '-A');
		g('commit', '-q', '-m', 'config');
		const sha = g('rev-parse', 'HEAD').stdout.trim();
		const batch = `${planText([par('U1', 'src/a.mjs'), par('U2', 'src/b.mjs')])}\n- **Rows: R1**\n`;
		fs.writeFileSync(path.join(dir, 'plan.md'), batch);
		const planSha256 = createHash('sha256').update(batch).digest('hex');
		const lock = {
			baseSha: sha, planSha256,
			seats: [{ tier: 4, model: 'gemini-4-carbon' }, { tier: 3, model: 'grok-4.7', effort: 'xhigh' }],
			deliberator: { tier: 3, model: 'grok-4.7', effort: 'xhigh' },
			peerCrossCheck: [{ from: 'A', to: 'B', verdict: 'agree' }, { from: 'B', to: 'A', verdict: 'agree' }],
			openEscalations: 0, degradedDeliberation: true,
			singleFamilyNotice: 'Degraded deliberation: two senior families are down.',
			lockedAt: '2026-12-03T00:00:00.000Z',
		};
		assert.equal(contracts.validatePlanLockReceipt(lock, { livePool: { tier4ModelsByFamily: { google: ['gemini-4-carbon'] }, tier3ModelsByFamily: { xai: ['grok-4.7'] } } }).ok, true, 'the degraded fixture plan lock is valid');
		const common = path.join(dir, '.git');
		fs.writeFileSync(path.join(common, 'kit-plan-lock.json'), JSON.stringify(lock));
		const home = kitTemp.makeTemp('plan-check-u4-home-');
		const key = Buffer.alloc(32, 7);
		const keyDir = path.join(home, 'kit-guard', contracts.recordNameOf(dir));
		fs.mkdirSync(keyDir, { recursive: true });
		fs.writeFileSync(path.join(keyDir, 'red-run.key'), key);
		const now = Date.now();
		const body = (over = {}) => ({
			schema: 'kit-outage-receipt/v1', repoRoot: fs.realpathSync.native(dir), planSha256, downFamilies: ['anthropic', 'openai'],
			probeEvidence: [{ family: 'anthropic', status: 'down', at: new Date(now - 120000).toISOString() }, { family: 'openai', status: 'down', at: new Date(now - 120000).toISOString() }],
			ownerAck: { method: 'local-tty', at: new Date(now - 90000).toISOString() },
			issuedAt: new Date(now - 60000).toISOString(), expiresAt: new Date(now + 3600000).toISOString(), nonce: 'u4-plan-check', ...over,
		});
		const receipt = (signWith = key, over = {}) => fs.writeFileSync(path.join(common, 'kit-outage-receipt.json'), JSON.stringify(contracts.signOutageReceipt(body(over), signWith)));
		const livePool = (t3 = { xai: ['grok-4.7'] }) => fs.writeFileSync(path.join(common, 'kit-live-pool.json'), JSON.stringify({ tier4ModelsByFamily: { google: ['gemini-4-carbon'] }, tier3ModelsByFamily: t3 }));
		const latch = (doc) => fs.writeFileSync(path.join(common, 'spof05-degraded-seats-rollback.json'), JSON.stringify(doc));
		const rowsLock = path.join(dir, 'plan.md.locks.json');
		const lockRows = () => {
			fs.rmSync(rowsLock, { force: true });
			fs.rmSync(path.join(dir, 'plan.md.rows.txt'), { force: true });
			return spawnSync(process.execPath, [CHECK, path.join(dir, 'plan.md'), '--lock-rows', '--degraded-deliberation'], { cwd: dir, encoding: 'utf8', env: { ...process.env, KIT_CLAUDE_HOME: home, CLAUDE_CONFIG_DIR: home } });
		};
		return { dir, common, receipt, livePool, latch, lockRows, rowsLock };
	};

	// why: catches the 100% deadlock: a real two-family outage on a four-family repo refused even with a verified owner-acked receipt
	await t.test('a verified outage receipt with 2 live senior families lets --degraded-deliberation lock the rows', () => {
		const r = rig();
		r.receipt();
		r.livePool();
		const ok = r.lockRows();
		assert.equal(ok.status, 0, `a verified receipt with 2 live senior families was refused: ${out(ok)}`);
		assert.ok(fs.existsSync(r.rowsLock), 'the rows lock is written');
	});

	// why: catches a degraded lock taken on no receipt, a forged or wrong-key receipt, a receipt the live probe contradicts, or with the rollback latch on
	await t.test('no receipt, a wrong-key receipt, a contradicted receipt, an active latch or a latch that is a folder all refuse', () => {
		const refused = (label, r) => {
			const res = r.lockRows();
			assert.equal(res.status, 1, `${label} passed: ${out(res)}`);
			assert.equal(fs.existsSync(r.rowsLock), false, `${label} wrote the rows lock`);
		};
		const none = rig();
		none.livePool();
		refused('no receipt', none);
		const forged = rig();
		forged.receipt(Buffer.alloc(32, 9));
		forged.livePool();
		refused('a receipt signed with another key', forged);
		const contradicted = rig();
		contradicted.receipt();
		contradicted.livePool({ xai: ['grok-4.7'], openai: ['gpt-5.4'] });
		refused('a receipt whose down family the live pool still lists', contradicted);
		const latched = rig();
		latched.receipt();
		latched.livePool();
		latched.latch({ active: true });
		refused('an active spof05 rollback latch', latched);
		const folder = rig();
		folder.receipt();
		folder.livePool();
		fs.mkdirSync(path.join(folder.common, 'spof05-degraded-seats-rollback.json'));
		refused('a rollback latch that is a folder', folder);
		// control: a latch written off ({ active: false }) leaves the verified receipt standing
		const off = rig();
		off.receipt();
		off.livePool();
		off.latch({ active: false });
		assert.equal(off.lockRows().status, 0, 'an inactive latch keeps the receipt path open');
	});

	// why: catches the F3.2 bypass coming back: a deleted working-tree kit.config.json read as no models while HEAD measures four families
	await t.test('a deleted working-tree kit.config.json is still read from HEAD, so no receipt still refuses', () => {
		const r = rig();
		r.livePool();
		fs.rmSync(path.join(r.dir, 'kit.config.json'));
		const res = r.lockRows();
		assert.equal(res.status, 1, `the HEAD fallback was lost: ${out(res)}`);
		assert.equal(fs.existsSync(r.rowsLock), false);
	});
}); // U4

// why: catches a build starting on an unfinished release, unaccounted rollover rows, scope >15 without P0 receipt, short Contracts, backward layers, non-ancestor base, or --lock-rows skipping Wave-0 board
test('plan-check --preflight validates prior release, rollover, scope cap, contracts, layers, ancestor base, and --lock-rows triggers board ensure --wave0', async () => {
	const PRIOR = '1.2.3';
	const flowGit = (dir, ...a) => {
		const r = spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'commit.gpgsign=false', '-c', 'tag.gpgsign=false', '-c', 'core.autocrlf=false', ...a], { cwd: dir, encoding: 'utf8' });
		assert.equal(r.status, 0, `git ${a.join(' ')}: ${r.stderr}`);
		return r.stdout.trim();
	};
	const flowRig = ({ deferred = [] } = {}) => {
		const dir = kitTemp.makeTemp('plan-check-flow-');
		const put = (rel, text) => {
			fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
			fs.writeFileSync(path.join(dir, rel), text);
		};
		flowGit(dir, 'init', '-q', '-b', 'main');
		put('src/keep.mjs', 'export const keep = 1;\n');
		put(`docs/builds/${PRIOR}.json`, `${JSON.stringify({ version: PRIOR, sweep: { deferred } })}\n`);
		flowGit(dir, 'add', '-A');
		flowGit(dir, 'commit', '-q', '-m', 'release');
		const sha = flowGit(dir, 'rev-parse', 'HEAD');
		flowGit(dir, 'tag', `v${PRIOR}`);
		const lockPath = path.join(dir, '.git', 'kit-preflight-lock.json');
		put('.git/kit-baseline-head.json', JSON.stringify({ ok: true, baseSha: sha, baselineHeadSha: sha, checkedAt: '2026-12-03T00:00:00.000Z' }));
		const releaseRows = (rows) => put('.git/kit-release-checks.jsonl', rows.map((r) => `${JSON.stringify(r)}\n`).join(''));
		releaseRows([{ at: '2026-12-02T00:00:00.000Z', tag: `v${PRIOR}`, version: PRIOR }]);
		const gh = (over = {}) => put('gh.json', JSON.stringify({ [`v${PRIOR}`]: { published: true, draft: false, mergeCommitSha: sha, ...over } }));
		gh();
		const pre = (text, extra = [], base = sha) => {
			put('plan.md', text);
			fs.rmSync(lockPath, { force: true });
			return spawnSync(process.execPath, [CHECK, path.join(dir, 'plan.md'), '--preflight', '--base', base, '--skip-local-gate', ...extra], { cwd: dir, encoding: 'utf8', timeout: 60000, windowsHide: true });
		};
		const prior = () => ['--prior-version', PRIOR, '--gh-mock', path.join(dir, 'gh.json')];
		return { dir, sha, lockPath, put, releaseRows, gh, pre, prior };
	};
	const par = (id, file, over = {}) => unit(id, { Files: `\`${file}\``, Runs: 'parallel', ...over });
	const withSections = (text, sections) => text.replace('## Units', `${sections.join('\n')}\n\n## Units`);
	const ROLLOVER = ['## Prior Rollover Accounting', '', '| Ref | Disposition | Target |', '|---|---|---|', '| D1 | carried | U1 |', '| D2 | closed-invalid | - |'];

	const rig = flowRig();
	const text = planText([par('U1', 'src/keep.mjs')]);
	const ok = rig.pre(text, rig.prior());
	assert.equal(ok.status, 0, out(ok));
	const lock = JSON.parse(fs.readFileSync(rig.lockPath, 'utf8'));
	assert.equal(lock.schemaVersion, 1);
	assert.equal(lock.ok, true);
	assert.equal(lock.mode, 'preflight-lock');
	assert.equal(lock.branch, 'main');
	assert.equal(lock.baseSha, rig.sha);
	assert.equal(lock.baselineHeadSha, rig.sha);
	assert.match(lock.planPath, /plan\.md$/);
	assert.match(lock.planSha256, /^[0-9a-f]{64}$/);
	for (const key of ['unitShas', 'layerSummary', 'priorRollover', 'p0Overrides']) assert.ok(Object.hasOwn(lock, key), `the lock lacks ${key}`);
	assert.deepEqual(lock.priorRelease, { version: PRIOR, tag: `v${PRIOR}`, ok: true });

	const refused = (label, res) => {
		assert.equal(res.status, 1, `${label} passed: ${out(res)}`);
		assert.match(out(res), /1\.2\.3/, `${label} does not name the version`);
		assert.equal(fs.existsSync(rig.lockPath), false, `${label} wrote a lock`);
	};
	rig.releaseRows([]);
	refused('no release row', rig.pre(text, rig.prior()));
	rig.releaseRows([{ at: '2026-12-02T00:00:00.000Z', tag: `v${PRIOR}`, version: PRIOR }]);
	rig.gh({ draft: true });
	refused('a draft release', rig.pre(text, rig.prior()));
	rig.gh({ published: false });
	refused('an unpublished release', rig.pre(text, rig.prior()));
	rig.gh();
	flowGit(rig.dir, 'tag', '-d', `v${PRIOR}`);
	refused('a missing tag', rig.pre(text, rig.prior()));
	rig.put('src/other.mjs', 'export const other = 1;\n');
	flowGit(rig.dir, 'add', 'src/other.mjs');
	flowGit(rig.dir, 'commit', '-q', '-m', 'other');
	flowGit(rig.dir, 'tag', `v${PRIOR}`);
	refused('a tag whose tree is not the merge commit tree', rig.pre(text, rig.prior()));

	const rigRoll = flowRig({ deferred: ['first note', 'second note'] });
	const rows = [par('U1', 'src/keep.mjs')];
	const none = rigRoll.pre(planText(rows), rigRoll.prior());
	assert.equal(none.status, 1, out(none));
	assert.match(out(none), /\bD1\b/);
	assert.match(out(none), /\bD2\b/);
	const all = rigRoll.pre(withSections(planText(rows), ROLLOVER), rigRoll.prior());
	assert.equal(all.status, 0, out(all));
	assert.deepEqual(JSON.parse(fs.readFileSync(rigRoll.lockPath, 'utf8')).priorRollover, { version: PRIOR, total: 2, accounted: 2 });

	const rigCap = flowRig();
	const many = (n) => planText(Array.from({ length: n }, (_, i) => par(`U${i + 1}`, `src/new${i + 1}.mjs`, { Files: `\`src/new${i + 1}.mjs\` (new)` })));
	const fifteen = rigCap.pre(many(15));
	assert.equal(fifteen.status, 0, out(fifteen));
	const over = rigCap.pre(many(16));
	assert.equal(over.status, 1, `16 units passed with no receipt: ${out(over)}`);
	assert.match(out(over), /P0/);
	rigCap.put('p0.json', JSON.stringify({ id: 'P0-1', severity: 'P0', reason: 'a live hole', approvedBy: 'owner', addedUnitIds: ['U16'] }));
	const covered = rigCap.pre(many(16), ['--p0-receipt', path.join(rigCap.dir, 'p0.json')]);
	assert.equal(covered.status, 0, out(covered));
	assert.equal(JSON.parse(fs.readFileSync(rigCap.lockPath, 'utf8')).p0Overrides[0].id, 'P0-1');

	const rigFaults = flowRig();
	const short = rigFaults.pre(withSections(planText([par('U1', 'src/keep.mjs')]), ['## Contracts', '', '- CI 6.1a: node --test tests/a.test.mjs', '- CI 6.1b: node scripts/test-run.mjs', '- Pre-build Micro-PR: none', '- mustCoverIds: MC-1']));
	assert.equal(short.status, 1, out(short));
	assert.match(out(short), /Budgets/);
	const layerCols = [...COLS, { key: 'Layer', head: 'Layer' }];
	const layers = planText([unit('U1', { Files: '`src/keep.mjs`', Layer: 'L2' }), unit('U2', { Files: '`src/two.mjs` (new)', Runs: 'after U1', Layer: 'L0' })], layerCols);
	const back = rigFaults.pre(layers);
	assert.equal(back.status, 1, `a backward layer passed: ${out(back)}`);
	assert.match(out(back), /layer|L0/i);
	const side = flowGit(rigFaults.dir, 'commit-tree', `${rigFaults.sha}^{tree}`, '-m', 'side');
	const stray = rigFaults.pre(planText([par('U1', 'src/keep.mjs')]), [], side);
	assert.equal(stray.status, 1, `a base outside HEAD's history passed: ${out(stray)}`);
	assert.match(out(stray), /ancestor/i);

	const { createHash } = await import('node:crypto');
	const kit = kitTemp.makeTemp('plan-check-board-');
	for (const folder of ['kit-tools', 'kit-hooks']) fs.cpSync(fileURLToPath(new URL(`../user/${folder}`, import.meta.url)), path.join(kit, folder), { recursive: true });
	const seen = path.join(kit, 'kit-tools', 'board-argv.jsonl');
	fs.writeFileSync(path.join(kit, 'kit-tools', 'board.mjs'), "import fs from 'node:fs';\nfs.appendFileSync(new URL('./board-argv.jsonl', import.meta.url), JSON.stringify(process.argv.slice(2)) + '\\n');\nprocess.exitCode = 1;\n");
	const rigBoard = flowRig();
	const batch = `${planText([par('U1', 'src/a.mjs'), par('U2', 'src/b.mjs')])}\n- **Rows: R1**\n`;
	rigBoard.put('plan.md', batch);
	rigBoard.put('.git/kit-plan-lock.json', JSON.stringify({
		baseSha: rigBoard.sha,
		planSha256: createHash('sha256').update(batch).digest('hex'),
		seats: [{ tier: 4, model: 'claude-fable-5-2' }, { tier: 4, model: 'gemini-pro-orchestrator' }],
		peerCrossCheck: [{ from: 'A', to: 'B', verdict: 'agree' }, { from: 'B', to: 'A', verdict: 'agree' }],
		deliberator: { tier: 3, model: 'grok-4.7' },
		openEscalations: 0,
		degradedDeliberation: false,
		lockedAt: '2026-12-03T00:00:00.000Z',
	}));
	const env = { ...process.env };
	for (const key of ['CI', 'GITHUB_ACTIONS', 'NODE_TEST_CONTEXT', 'KIT_NO_DASHBOARD']) delete env[key];
	const res = spawnSync(process.execPath, [path.join(kit, 'kit-tools', 'plan-check.mjs'), path.join(rigBoard.dir, 'plan.md'), '--lock-rows'], { cwd: rigBoard.dir, encoding: 'utf8', timeout: 60000, windowsHide: true, env });
	assert.equal(res.status, 0, out(res));
	assert.ok(fs.existsSync(path.join(rigBoard.dir, 'plan.md.locks.json')), 'the rows lock is written');
	assert.ok(fs.existsSync(seen), 'board.mjs was never run');
	const argv = JSON.parse(fs.readFileSync(seen, 'utf8').split('\n')[0]);
	assert.equal(argv[0], 'ensure');
	assert.ok(argv.includes('--wave0'), JSON.stringify(argv));
	assert.match(argv[argv.indexOf('--build-key') + 1] || '', /^[A-Za-z0-9._\/-]+$/);
});

// why: catches R1-F1 fake .git root bypasses via exempt .md writes and R1-F2 linked-worktree lock forgery into main .git or commonDir
test('Door 2 preflightHold blocks fake .git roots, .git path exemptions, linked-worktree lock forgery, and commonDir writes', async () => {
	const { createRequire } = await import('node:module');
	const require = createRequire(import.meta.url);
	const { preflightHold } = require('../project/.claude/guard-read.cjs');
	assert.equal(typeof preflightHold, 'function', 'guard-read.cjs must export preflightHold');
	const g = (cwd, ...args) => {
		const r = spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'commit.gpgsign=false', ...args], { cwd, encoding: 'utf8' });
		assert.equal(r.status, 0, `git ${args.join(' ')}: ${r.stderr}`);
		return r.stdout.trim();
	};
	const callWrite = (cwd, filePath) => preflightHold({ tool_name: 'Write', tool_input: { file_path: filePath, content: 'x\n' }, cwd });
	const isHeld = (res) => Boolean(res && res.hookSpecificOutput && res.hookSpecificOutput.permissionDecision === 'deny');

	// 1. R1-F1: build branch with Door 2 enforced and no preflight lock.
	const repo = kitTemp.makeTemp('door2-r1f1-');
	g(repo, 'init', '-q', '-b', 'build/door2');
	fs.writeFileSync(path.join(repo, 'plan.md'), '# Batch plan - x\n');
	g(repo, 'add', 'plan.md');
	g(repo, 'commit', '-q', '-m', 'init');
	const sha = g(repo, 'rev-parse', 'HEAD');
	fs.mkdirSync(path.join(repo, '.kit'), { recursive: true });
	fs.writeFileSync(path.join(repo, '.kit', 'preflight-policy.json'), JSON.stringify({ enforceDirectWrites: true, buildBranchPattern: '^build/', baseSha: sha }));

	// Exempt .md / docs paths still pass when they do not contain a .git segment.
	assert.equal(callWrite(repo, path.join(repo, 'docs', 'notes.md')), null, 'docs/notes.md stays exempt');
	assert.equal(callWrite(repo, path.join(repo, 'src', 'README.md')), null, 'src/README.md stays exempt');

	// Any path containing a .git segment is never exempt, even if it ends with .md or sits under docs/.
	for (const badRel of ['src/.git/n.md', 'docs/.git/n.md', '.git/notes.md', 'src/.git']) {
		assert.ok(isHeld(callWrite(repo, path.join(repo, badRel))), `${badRel} must be held`);
	}

	// A pre-existing fake src/.git directory (no HEAD file) or fake .git file (no valid gitdir:) must not shadow the real repo root.
	fs.mkdirSync(path.join(repo, 'src', '.git'), { recursive: true });
	assert.ok(isHeld(callWrite(repo, path.join(repo, 'src', 'a.js'))), 'fake src/.git dir without HEAD must not bypass Door 2');
	fs.rmSync(path.join(repo, 'src', '.git'), { recursive: true, force: true });
	fs.writeFileSync(path.join(repo, 'src', '.git'), 'not a gitdir\n');
	assert.ok(isHeld(callWrite(repo, path.join(repo, 'src', 'a.js'))), 'fake src/.git file without gitdir: must not bypass Door 2');
	fs.writeFileSync(path.join(repo, 'src', '.git'), 'gitdir: ./missing-dir\n');
	assert.ok(isHeld(callWrite(repo, path.join(repo, 'src', 'a.js'))), 'fake src/.git file with missing gitdir target must not bypass Door 2');

	// 2. R1-F2: linked worktree on build/wt whose main worktree is on main (no policy on main).
	const mainRepo = kitTemp.makeTemp('door2-r1f2-main-');
	const wtRepo = kitTemp.makeTemp('door2-r1f2-wt-');
	fs.rmSync(wtRepo, { recursive: true, force: true });
	g(mainRepo, 'init', '-q', '-b', 'main');
	fs.writeFileSync(path.join(mainRepo, 'plan.md'), '# Batch plan - x\n');
	g(mainRepo, 'add', 'plan.md');
	g(mainRepo, 'commit', '-q', '-m', 'init');
	g(mainRepo, 'worktree', 'add', '-q', '-b', 'build/wt', wtRepo);
	const wtSha = g(wtRepo, 'rev-parse', 'HEAD');
	fs.mkdirSync(path.join(wtRepo, '.kit'), { recursive: true });
	fs.writeFileSync(path.join(wtRepo, '.kit', 'preflight-policy.json'), JSON.stringify({ enforceDirectWrites: true, buildBranchPattern: '^build/', baseSha: wtSha }));

	// Writing main's .git/kit-preflight-lock.json from the linked worktree (or from main itself) must be held regardless of branch.
	const mainLock = path.join(mainRepo, '.git', 'kit-preflight-lock.json');
	assert.ok(isHeld(callWrite(wtRepo, mainLock)), 'linked worktree writing main .git/kit-preflight-lock.json must be held');
	assert.ok(isHeld(callWrite(mainRepo, mainLock)), 'main branch writing .git/kit-preflight-lock.json must be held');
	assert.ok(isHeld(callWrite(mainRepo, path.join(mainRepo, 'kit-preflight-lock.json'))), 'direct write to kit-preflight-lock.json anywhere must be held');
	assert.ok(isHeld(callWrite(wtRepo, path.join(mainRepo, '.git', 'HEAD'))), 'linked worktree writing main .git/HEAD must be held');

	// Custom non-.git commonDir is also held regardless of branch.
	const customStore = kitTemp.makeTemp('door2-r1f2-store-');
	const customWt = kitTemp.makeTemp('door2-r1f2-cwt-');
	fs.mkdirSync(path.join(customStore, 'worktrees', 'wt'), { recursive: true });
	fs.writeFileSync(path.join(customStore, 'HEAD'), 'ref: refs/heads/main\n');
	fs.writeFileSync(path.join(customStore, 'worktrees', 'wt', 'HEAD'), 'ref: refs/heads/main\n');
	fs.writeFileSync(path.join(customStore, 'worktrees', 'wt', 'commondir'), '../..\n');
	fs.writeFileSync(path.join(customWt, '.git'), `gitdir: ${path.join(customStore, 'worktrees', 'wt').replace(/\\/g, '/')}\n`);
	assert.ok(isHeld(callWrite(customWt, path.join(customStore, 'config'))), 'writing inside custom commonDir must be held regardless of branch');
});

// why: catches R1-F3/R13-F3 omission of skipLocalGate and ghMock flags in kit-preflight-lock.json
test('plan-check.mjs --preflight records skipLocalGate and ghMock flags in kit-preflight-lock.json', () => {
	const PRIOR = '1.2.3';
	const g = (cwd, ...args) => {
		const r = spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'commit.gpgsign=false', '-c', 'tag.gpgsign=false', ...args], { cwd, encoding: 'utf8' });
		assert.equal(r.status, 0, `git ${args.join(' ')}: ${r.stderr}`);
		return r.stdout.trim();
	};
	const dir = kitTemp.makeTemp('plan-check-r1f3-');
	const put = (rel, text) => {
		fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
		fs.writeFileSync(path.join(dir, rel), text);
	};
	g(dir, 'init', '-q', '-b', 'main');
	put('src/keep.mjs', 'export const keep = 1;\n');
	put(`docs/builds/${PRIOR}.json`, `${JSON.stringify({ version: PRIOR, sweep: { deferred: [] } })}\n`);
	g(dir, 'add', '-A');
	g(dir, 'commit', '-q', '-m', 'init');
	const sha = g(dir, 'rev-parse', 'HEAD');
	g(dir, 'tag', `v${PRIOR}`);
	put('.git/kit-baseline-head.json', JSON.stringify({ ok: true, baseSha: sha, baselineHeadSha: sha, checkedAt: '2026-12-03T00:00:00.000Z' }));
	put('.git/kit-release-checks.jsonl', `${JSON.stringify({ at: '2026-12-02T00:00:00.000Z', tag: `v${PRIOR}`, version: PRIOR })}\n`);
	put('gh.json', JSON.stringify({ [`v${PRIOR}`]: { published: true, draft: false, mergeCommitSha: sha } }));
	put('plan.md', planText([unit('U1', { Files: '`src/keep.mjs`', Runs: 'parallel' })]));
	const lockPath = path.join(dir, '.git', 'kit-preflight-lock.json');
	const runPre = (...extra) => {
		fs.rmSync(lockPath, { force: true });
		const res = spawnSync(process.execPath, [CHECK, path.join(dir, 'plan.md'), '--preflight', '--base', sha, ...extra], { cwd: dir, encoding: 'utf8', timeout: 60000, windowsHide: true });
		assert.equal(res.status, 0, out(res));
		return JSON.parse(fs.readFileSync(lockPath, 'utf8'));
	};

	const plain = runPre();
	assert.equal(plain.skipLocalGate, false, 'default preflight records skipLocalGate: false');
	assert.equal(plain.ghMock, false, 'default preflight records ghMock: false');

	const skipped = runPre('--skip-local-gate');
	assert.equal(skipped.skipLocalGate, true, '--skip-local-gate records skipLocalGate: true');
	assert.equal(skipped.ghMock, false, '--skip-local-gate alone records ghMock: false');

	const mocked = runPre('--skip-local-gate', '--prior-version', PRIOR, '--gh-mock', path.join(dir, 'gh.json'));
	assert.equal(mocked.skipLocalGate, true, 'combined run records skipLocalGate: true');
	assert.equal(mocked.ghMock, true, '--gh-mock records ghMock: true');
});

// why: catches plan-check buildKeyOf producing slash-bearing or over-64-char keys that board.mjs --build-key rejects
test('plan-check buildKeyOf normalizes slashes, double dots, and long branch names to valid board build keys', async () => {
	const mod = await import('../user/kit-tools/plan-check.mjs');
	const boardMod = await import('../user/kit-tools/board.mjs');
	assert.equal(typeof mod.buildKeyOf, 'function', 'plan-check.mjs must export buildKeyOf');
	const dir = kitTemp.makeTemp('plan-key-');
	spawnSync('git', ['init', '-q', '-b', 'fix/v231-post-wlp..immediate-patch-' + 'x'.repeat(80)], { cwd: dir, encoding: 'utf8' });
	const planFile = path.join(dir, 'plan.md');
	fs.writeFileSync(planFile, '# Plan\n');
	const key = mod.buildKeyOf(planFile);
	assert.equal(boardMod.isValidBuildKey(key), true, `normalized buildKey must pass board.isValidBuildKey, got ${JSON.stringify(key)}`);
	assert.doesNotMatch(key, /\//, `buildKey must not contain slashes: ${key}`);
	assert.ok(key.length <= 64, `buildKey must be <= 64 chars, got ${key.length}`);
});

// why: catches plan-check failing to emit build-stage events via appendEventBestEffort outside CI/test or leaking rows under NODE_TEST_CONTEXT
test('plan-check lock-rows and preflight emit build-stage events outside CI and test and skip inside NODE_TEST_CONTEXT', () => {
	const dir = kitTemp.makeTemp('plan-emit-');
	const g = (d, ...a) => spawnSync('git', ['-C', d, '-c', 'user.name=T', '-c', 'user.email=t@example.com', ...a], { encoding: 'utf8' });
	assert.equal(spawnSync('git', ['init', '-q', '-b', 'feat/emit-check'], { cwd: dir, encoding: 'utf8' }).status, 0);
	fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
	fs.writeFileSync(path.join(dir, 'src', 'a.mjs'), 'export const a = 1;\n');
	assert.equal(g(dir, 'add', 'src/a.mjs').status, 0);
	assert.equal(g(dir, 'commit', '-q', '-m', 'chore: init').status, 0);
	const sha = g(dir, 'rev-parse', 'HEAD').stdout.trim();
	fs.writeFileSync(path.join(dir, '.git', 'kit-baseline-head.json'), JSON.stringify({ ok: true, baseSha: sha, baselineHeadSha: sha, checkedAt: '2026-12-03T00:00:00.000Z' }));
	const planFile = path.join(dir, 'plan.md');
	fs.writeFileSync(planFile, planText([unit('U1', { Files: '`src/a.mjs`', Runs: 'alone' })]));

	// Under NODE_TEST_CONTEXT it must be a no-op (no kit-events.jsonl created)
	const envTest = { ...process.env, NODE_TEST_CONTEXT: '1' };
	delete envTest.CI;
	delete envTest.GITHUB_ACTIONS;
	delete envTest.KIT_NO_DASHBOARD;
	const rSkip = spawnSync(process.execPath, [CHECK, planFile, '--preflight', '--base', sha, '--skip-local-gate'], { cwd: dir, encoding: 'utf8', env: envTest });
	assert.equal(rSkip.status, 0, rSkip.stdout + rSkip.stderr);
	const eventsFile = path.join(dir, '.git', 'kit-events.jsonl');
	assert.equal(fs.existsSync(eventsFile), false, 'plan-check must not emit under NODE_TEST_CONTEXT');

	// Outside CI/test it emits a valid build-stage row
	fs.rmSync(path.join(dir, '.git', 'kit-preflight-lock.json'), { force: true });
	const envLive = { ...process.env };
	for (const k of ['CI', 'GITHUB_ACTIONS', 'NODE_TEST_CONTEXT', 'KIT_NO_DASHBOARD']) delete envLive[k];
	const rLive = spawnSync(process.execPath, [CHECK, planFile, '--preflight', '--base', sha, '--skip-local-gate'], { cwd: dir, encoding: 'utf8', env: envLive });
	assert.equal(rLive.status, 0, rLive.stdout + rLive.stderr);
	assert.equal(fs.existsSync(eventsFile), true, 'plan-check preflight must emit kit-events.jsonl outside CI/test');
	const rows = fs.readFileSync(eventsFile, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
	const stage = rows.find((r) => r.kind === 'build-stage');
	assert.ok(stage, 'must emit a build-stage event');
	assert.equal(stage.stage, 'S0');
	assert.equal(stage.buildKey, 'feat-emit-check');
});

// why: guards rule:outward-acts - catches R2 P1 portable C7 reader accepting an unsigned, forged, oversized, non-ASCII, hard-linked or unbound-run release row for a v2.4.2+ prior release, and the post-tag C7 freeze to a 5 file hotfix
test('plan-check --preflight reads a v2.4.2+ prior release only from an HMAC-signed row bound to a green release-tag-install.yml run on the tag commit, and freezes a failed post-tag C7 to a 5 file hotfix', async () => {
	const { createHmac, randomBytes } = await import('node:crypto');
	const PRIOR = '2.4.2';
	const WORKFLOW = '.github/workflows/release-tag-install.yml';
	const g = (cwd, ...args) => {
		const r = spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'commit.gpgsign=false', '-c', 'tag.gpgsign=false', '-c', 'core.autocrlf=false', ...args], { cwd, encoding: 'utf8' });
		assert.equal(r.status, 0, `git ${args.join(' ')}: ${r.stderr}`);
		return r.stdout.trim();
	};
	const dir = kitTemp.makeTemp('plan-check-c7-');
	const put = (rel, text) => {
		fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
		fs.writeFileSync(path.join(dir, rel), text);
	};
	g(dir, 'init', '-q', '-b', 'main');
	put('src/keep.mjs', 'export const keep = 1;\n');
	put(`docs/builds/${PRIOR}.json`, `${JSON.stringify({ version: PRIOR, sweep: { deferred: [] } })}\n`);
	g(dir, 'add', '-A');
	g(dir, 'commit', '-q', '-m', 'release');
	const sha = g(dir, 'rev-parse', 'HEAD');
	g(dir, 'tag', `v${PRIOR}`);
	put('.git/kit-baseline-head.json', JSON.stringify({ ok: true, baseSha: sha, baselineHeadSha: sha, checkedAt: '2026-12-03T00:00:00.000Z' }));
	const keyFile = path.join(dir, '.git', 'kit-guard', 'hmac.key');
	const logFile = path.join(dir, '.git', 'kit-release-checks.jsonl');
	const key = randomBytes(32);
	fs.mkdirSync(path.dirname(keyFile), { recursive: true });
	fs.writeFileSync(keyFile, key, { mode: 0o600 });
	const FIELDS = ['at', 'tag', 'sha', 'ciRunId', 'carvedOut', 'wouldBlock', 'full'];
	const row = (over = {}) => ({ at: '2026-12-22T00:00:00.000Z', tag: `v${PRIOR}`, sha, ciRunId: '4242', carvedOut: null, wouldBlock: false, full: true, ...over });
	const sign = (r, k = key) => { const body = {}; for (const f of FIELDS) body[f] = r[f]; return JSON.stringify({ ...body, hmac: createHmac('sha256', k).update(JSON.stringify(body)).digest('hex') }); };
	const rows = (...lines) => fs.writeFileSync(logFile, `${lines.join('\n')}\n`);
	const run = (over = {}) => ({ id: 4242, path: WORKFLOW, head_sha: sha, status: 'completed', conclusion: 'success', event: 'push', ...over });
	const gh = (ciRun = run()) => put('gh.json', JSON.stringify({ [`v${PRIOR}`]: { published: true, draft: false, mergeCommitSha: sha, ciRun } }));
	const lockPath = path.join(dir, '.git', 'kit-preflight-lock.json');
	const pre = (text) => {
		put('plan.md', text);
		fs.rmSync(lockPath, { force: true });
		return spawnSync(process.execPath, [CHECK, path.join(dir, 'plan.md'), '--preflight', '--base', sha, '--skip-local-gate', '--prior-version', PRIOR, '--gh-mock', path.join(dir, 'gh.json')], { cwd: dir, encoding: 'utf8', timeout: 60000, windowsHide: true });
	};
	const one = planText([unit('U1', { Files: '`src/keep.mjs`', Runs: 'parallel' })]);
	const refused = (label, res, re) => {
		assert.equal(res.status, 1, `${label} passed: ${out(res)}`);
		assert.match(out(res), re, `${label}: ${out(res)}`);
		assert.equal(fs.existsSync(lockPath), false, `${label} wrote a lock`);
	};

	rows(sign(row()));
	gh();
	const ok = pre(one);
	assert.equal(ok.status, 0, out(ok));
	assert.deepEqual(JSON.parse(fs.readFileSync(lockPath, 'utf8')).priorRelease, { version: PRIOR, tag: `v${PRIOR}`, ok: true });

	// An unsigned row, in the old shape, never counts for a v2.4.2+ release.
	rows(JSON.stringify({ at: '2026-12-22T00:00:00.000Z', tag: `v${PRIOR}`, version: PRIOR, full: true }));
	refused('an unsigned row', pre(one), /no signed complete release check row/);
	// A forged row: right shape, wrong key.
	rows(sign(row(), randomBytes(32)));
	refused('a row signed with another key', pre(one), /bad HMAC/);
	// A row edited after it was signed.
	rows(sign(row()).replace('4242', '4243'));
	refused('an edited row', pre(one), /bad HMAC/);
	// A row of another commit than the tag's.
	rows(sign(row({ sha: 'a'.repeat(40) })));
	refused('a row of another commit', pre(one), /not the tag's commit/);
	// A line over 400 bytes, or not plain ASCII, anywhere in the log stops the reader.
	rows(sign(row()), JSON.stringify({ pad: 'x'.repeat(420) }));
	refused('a line over 400 bytes', pre(one), /over 400 bytes or not plain ASCII/);
	rows(sign(row()), JSON.stringify({ note: 'caf\u00e9' }));
	refused('a non-ASCII line', pre(one), /over 400 bytes or not plain ASCII/);
	// carvedOut or wouldBlock set means the install check did not pass: the row does not count.
	rows(sign(row({ wouldBlock: true })));
	refused('a row with wouldBlock', pre(one), /no signed complete release check row/);
	rows(sign(row({ carvedOut: 'tmpdir' })));
	refused('a carved-out row', pre(one), /no signed complete release check row/);
	// A hard link to the log (nlink 2) is a second name for it.
	rows(sign(row()));
	fs.linkSync(logFile, path.join(dir, 'second-name.jsonl'));
	refused('a hard-linked log', pre(one), /more than one name/);
	fs.rmSync(path.join(dir, 'second-name.jsonl'));
	// The key must be a plain file with one name, and present.
	fs.linkSync(keyFile, path.join(dir, 'second-key'));
	refused('a hard-linked key', pre(one), /hmac\.key is missing or not a plain/);
	fs.rmSync(path.join(dir, 'second-key'));
	fs.rmSync(keyFile);
	refused('a missing key', pre(one), /hmac\.key is missing or not a plain/);
	fs.writeFileSync(keyFile, key, { mode: 0o600 });
	assert.equal(pre(one).status, 0, 'the restored key and row pass again');

	// The run must be release-tag-install.yml, on the tag commit, finished and green, and the row's own run id.
	gh(run({ path: '.github/workflows/ci.yml' }));
	refused('another workflow', pre(one), /not a run of release-tag-install\.yml/);
	gh(run({ head_sha: 'b'.repeat(40) }));
	refused('a run of another commit', pre(one), /did not run on the tag's commit/);
	gh(run({ id: 9999 }));
	refused('another run id', pre(one), /is not the run GitHub returned/);
	gh(run({ status: 'in_progress', conclusion: null }));
	refused('an unfinished run', pre(one), /not finished/);
	gh(null);
	refused('an unreadable run', pre(one), /could not be read from GitHub/);

	// A failed post-tag C7 freezes the next plan: a plan of more than 5 files is refused; a hotfix of 5 or fewer goes on, with a note.
	gh(run({ conclusion: 'failure' }));
	const many = (n) => planText(Array.from({ length: n }, (_, i) => unit(`U${i + 1}`, { Files: `\`src/new${i + 1}.mjs\` (new)`, Runs: 'parallel' })));
	refused('a failed C7 and a 6 file plan', pre(many(6)), /post-tag C7 failed.*next plan is frozen.*at most 5 files/);
	const hotfix = pre(many(5));
	assert.equal(hotfix.status, 0, out(hotfix));
	assert.match(out(hotfix), /note: hotfix lane: .*post-tag C7 failed/);
	// The hotfix lane lets the plan on but never records the prior release as ok (R1 P1-3).
	assert.deepEqual(JSON.parse(fs.readFileSync(lockPath, 'utf8')).priorRelease, { version: PRIOR, tag: `v${PRIOR}`, ok: false, hotfix: true, c7Failed: true });
	// A tampered row is never a hotfix lane, however small the plan.
	rows(sign(row(), randomBytes(32)));
	refused('a forged row in a 1 file plan', pre(one), /bad HMAC/);

	// R1 P1-1: no signed row at all (release-check writes none for a failed install) still reaches the hotfix lane when the
	// newest completed release-tag-install.yml run on the tag's commit failed. The mock's ciRuns is the runs list GitHub returns.
	const ghRuns = (ciRuns) => put('gh.json', JSON.stringify({ [`v${PRIOR}`]: { published: true, draft: false, mergeCommitSha: sha, ciRuns } }));
	fs.rmSync(logFile, { force: true });
	ghRuns([run({ id: 5000, conclusion: 'failure' })]);
	refused('no row, a failed run and a 6 file plan', pre(many(6)), /post-tag C7 failed.*next plan is frozen.*at most 5 files/);
	const noRowHotfix = pre(many(5));
	assert.equal(noRowHotfix.status, 0, out(noRowHotfix));
	assert.match(out(noRowHotfix), /note: hotfix lane: .*post-tag C7 failed/);
	assert.deepEqual(JSON.parse(fs.readFileSync(lockPath, 'utf8')).priorRelease, { version: PRIOR, tag: `v${PRIOR}`, ok: false, hotfix: true, c7Failed: true });
	// Only the newest completed run counts, and only a run of the right workflow on the right commit.
	ghRuns([run({ id: 5000, conclusion: 'failure' }), run({ id: 5001, conclusion: 'success' })]);
	refused('no row, a newer green run', pre(one), /no signed complete release check row/);
	ghRuns([run({ id: 5000, conclusion: 'failure', path: '.github/workflows/ci.yml' }), run({ id: 5002, conclusion: 'failure', head_sha: 'b'.repeat(40) })]);
	refused('no row, failed runs of another workflow or commit', pre(one), /no signed complete release check row/);
	// Tampering never reaches the hotfix lane, even with a failed run on the commit and a 1 file plan.
	ghRuns([run({ id: 5000, conclusion: 'failure' })]);
	rows(sign(row(), randomBytes(32)));
	refused('a forged row beside a failed run', pre(one), /bad HMAC/);
	rows(sign(row()), JSON.stringify({ pad: 'x'.repeat(420) }));
	refused('an oversized line beside a failed run', pre(one), /over 400 bytes or not plain ASCII/);

	// R1 P2-3 edge cases: a key over 4096 bytes, a symlinked key or log, and CRLF line endings.
	gh();
	rows(sign(row()));
	fs.writeFileSync(keyFile, randomBytes(5000), { mode: 0o600 });
	refused('a key over 4096 bytes', pre(one), /hmac\.key is missing or not a plain/);
	fs.writeFileSync(keyFile, key, { mode: 0o600 });
	fs.writeFileSync(logFile, `${sign(row())}\r\n`);
	assert.equal(pre(one).status, 0, 'a CRLF line ending is read as the row');
	const tryLink = (target, at) => { try { fs.symlinkSync(target, at); return true; } catch { return false; } };
	fs.rmSync(logFile);
	fs.writeFileSync(path.join(dir, 'real-log.jsonl'), `${sign(row())}\n`);
	if (tryLink(path.join(dir, 'real-log.jsonl'), logFile)) refused('a symlinked log', pre(one), /is a link, not a plain file/);
	fs.rmSync(logFile, { force: true });
	rows(sign(row()));
	fs.rmSync(keyFile);
	fs.writeFileSync(path.join(dir, 'real.key'), key, { mode: 0o600 });
	if (tryLink(path.join(dir, 'real.key'), keyFile)) refused('a symlinked key', pre(one), /hmac\.key is missing or not a plain/);
});

// why: guards rule:outward-acts - catches sweep regressions in C7 hotfix lane: timed_out runs must open the hotfix lane and trailing-slash dirs must not bypass the 5-file cap
test('sweep fixes: C7 timed_out run opens hotfix lane and trailing-slash dir is refused from hotfix lane', () => {
	const PRIOR = '2.4.2';
	const g = (cwd, ...args) => {
		const r = spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'commit.gpgsign=false', '-c', 'tag.gpgsign=false', '-c', 'core.autocrlf=false', ...args], { cwd, encoding: 'utf8' });
		assert.equal(r.status, 0, `git ${args.join(' ')}: ${r.stderr}`);
		return r.stdout.trim();
	};
	const dir = kitTemp.makeTemp('plan-check-c7-sweep-');
	const put = (rel, text) => { fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true }); fs.writeFileSync(path.join(dir, rel), text); };
	g(dir, 'init', '-q', '-b', 'main');
	put('src/keep.mjs', 'export const keep = 1;\n');
	put(`docs/builds/${PRIOR}.json`, `${JSON.stringify({ version: PRIOR, sweep: { deferred: [] } })}\n`);
	g(dir, 'add', '-A');
	g(dir, 'commit', '-q', '-m', 'release');
	const sha = g(dir, 'rev-parse', 'HEAD');
	g(dir, 'tag', `v${PRIOR}`);
	put('.git/kit-baseline-head.json', JSON.stringify({ ok: true, baseSha: sha, baselineHeadSha: sha, checkedAt: '2026-12-03T00:00:00.000Z' }));
	const run = { id: 9001, path: '.github/workflows/release-tag-install.yml', head_sha: sha, status: 'completed', conclusion: 'timed_out', event: 'push' };
	put('gh.json', JSON.stringify({ [`v${PRIOR}`]: { published: true, draft: false, mergeCommitSha: sha, ciRuns: [run] } }));
	const pre = (text) => {
		put('plan.md', text);
		return spawnSync(process.execPath, [CHECK, path.join(dir, 'plan.md'), '--preflight', '--base', sha, '--skip-local-gate', '--prior-version', PRIOR, '--gh-mock', path.join(dir, 'gh.json')], { cwd: dir, encoding: 'utf8', timeout: 60000, windowsHide: true });
	};
	const ok = pre(planText([unit('U1', { Files: '`src/keep.mjs`', Runs: 'parallel' })]));
	assert.equal(ok.status, 0, `timed_out C7 run opens <=5-file hotfix lane: ${out(ok)}`);
	assert.match(out(ok), /hotfix lane:.*ended timed_out/);
	const blocked = pre(planText([unit('U1', { Files: '`src/`', Runs: 'parallel' })]));
	assert.equal(blocked.status, 1, 'trailing-slash directory entry must not bypass the 5-file hotfix cap');
	assert.match(out(blocked), /the next plan is frozen/);
});

// why: catches #202 B1 reverting SECURITY_MAX=2 back to per-plan or ignoring non-security steps in wave calculation
test('U2 #202 B1 plan-check enforces SECURITY_MAX=2 per wave using the whole-build graph', () => {
	const par = (id, file, over = {}) => unit(id, { Files: `\`${file}\``, Runs: 'parallel', ...over });
	const sec = (id, over = {}) => par(id, `src/${id.toLowerCase()}.mjs`, { Title: 'hardening (tier: security)', ...over });
	const bar = (id) => `- **${id} Threat-Bar (Security):** Scope: ${id} guard.`;
	const withBars = (rows, ids) => `${planText(rows)}\n## Security Threat-Bars\n\n${ids.map(bar).join('\n')}\n\n## Dual-Horizon\n\n- Impact now: per-wave security check.\n`;

	// 4 security units across 2 waves (2 in wave 0, 2 in wave 1) pass.
	const twoWaves = run(withBars([
		sec('U1'),
		sec('U2'),
		sec('U3', { Runs: 'after U1' }),
		sec('U4', { Runs: 'after U2' }),
	], ['U1', 'U2', 'U3', 'U4']));
	assert.equal(twoWaves.status, 0, out(twoWaves));

	// Whole-build graph: non-security U3 separates wave 0 (U1, U2) from wave 2 (U4, U5).
	const thruCore = run(withBars([
		sec('U1'),
		sec('U2'),
		par('U3', 'src/core.mjs', { Runs: 'after U1' }),
		sec('U4', { Runs: 'after U3' }),
		sec('U5', { Runs: 'after U3' }),
	], ['U1', 'U2', 'U4', 'U5']));
	assert.equal(thruCore.status, 0, out(thruCore));

	// 3 security units in wave 1 fail and name wave 1.
	const overWave1 = run(withBars([
		par('U0', 'src/base.mjs'),
		sec('U1', { Runs: 'after U0' }),
		sec('U2', { Runs: 'after U0' }),
		sec('U3', { Runs: 'after U0' }),
	], ['U1', 'U2', 'U3']));
	assert.equal(overWave1.status, 1, out(overWave1));
	assert.match(out(overWave1), /the plan has 3 security units in wave 1/);
	assert.match(out(overWave1), /per wave/);

	// Threat-Bar is still mandatory on later waves.
	const missingBar = run(withBars([
		sec('U1'),
		sec('U2', { Runs: 'after U1' }),
	], ['U1']));
	assert.equal(missingBar.status, 1, out(missingBar));
	assert.match(out(missingBar), /security unit U2 has no "U2 Threat-Bar"/);
});

// why: catches #190 S2 gating adopter repos by default or failing to enforce --check-live-base and Bedrock >= 2.5.1
test('U2 #190 S2 plan-check --preflight gates live-base check on --check-live-base or Bedrock >= 2.5.1 only', async () => {
	assert.equal(fs.existsSync(path.resolve('user/kit-tools/live-base-check.mjs')), true, 'live-base-check.mjs exists');
	const { seatHashOf, NG125_PARITY_WORDING, NG125_PARITY_BEHAVE } = await import('../user/kit-tools/live-base-check.mjs');
	const g = (cwd, ...args) => {
		const r = spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'commit.gpgsign=false', ...args], { cwd, encoding: 'utf8' });
		assert.equal(r.status, 0, `git ${args.join(' ')}: ${r.stderr}`);
		return r.stdout.trim();
	};
	const make = (files) => {
		const dir = kitTemp.makeTemp('plan-check-livebase-');
		const put = (rel, body) => {
			fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
			fs.writeFileSync(path.join(dir, rel), body);
		};
		g(dir, 'init', '-q', '-b', 'main');
		put('src/keep.mjs', 'export const keep = 1;\n');
		for (const [k, v] of Object.entries(files)) put(k, v);
		g(dir, 'add', '-A');
		g(dir, 'commit', '-q', '-m', 'init');
		const sha = g(dir, 'rev-parse', 'HEAD');
		put('.git/kit-baseline-head.json', JSON.stringify({ ok: true, baseSha: sha, baselineHeadSha: sha, checkedAt: '2026-12-03T00:00:00.000Z' }));
		return { dir, sha, put };
	};
	const anchors = JSON.stringify({
		schema: 'kit-gate-anchors/v1',
		floors: { wording: 29, behaviour: 17 },
		minK: 3,
		maxControlRate: 0.25,
		anchors: [{
			provider: 'google',
			model: 'gemini-4-neon',
			reasoningOption: 'high',
			seatHash: seatHashOf({ provider: 'google', modelFamily: 'google', model: 'gemini-4-neon', reasoningOption: 'high' }),
			k: 3,
			releaseMedian: 29,
			behaviourReleaseMedian: 17,
			controlRate: 0.1765,
			plantedCatch: 1,
		}],
		seatLicences: [{
			provider: 'anthropic',
			model: 'claude-haiku-5-5',
			reasoningOption: 'medium',
			seatHash: seatHashOf({ provider: 'anthropic', modelFamily: 'anthropic', model: 'claude-haiku-5-5', reasoningOption: 'medium' }),
			k: 3,
			parityWording: NG125_PARITY_WORDING,
			parityBehave: NG125_PARITY_BEHAVE,
			lowerTwiceCount: 0,
			controlRate: 0.1765,
			plantedCatch: 1,
		}],
	});
	const pre = (rig, text, extra = []) => {
		rig.put('plan.md', text);
		fs.rmSync(path.join(rig.dir, '.git', 'kit-preflight-lock.json'), { force: true });
		return spawnSync(process.execPath, [CHECK, path.join(rig.dir, 'plan.md'), '--preflight', '--base', rig.sha, '--skip-local-gate', ...extra], { cwd: rig.dir, encoding: 'utf8', timeout: 60000, windowsHide: true });
	};
	const basePlan = (verLine = '') => `${planText([unit('U1', { Files: '`src/keep.mjs`', Runs: 'parallel' })])}\n${verLine}`;

	// Adopter repos stay green under default --preflight (even with mismatched declared version).
	for (const ver of ['1.0.0', '1.0.0-beta.1', 'v2.6.0']) {
		const adopter = make({ VERSION: `${ver}\n` });
		const ok = pre(adopter, basePlan('liveBaseVersion: 9.9.9\n'));
		assert.equal(ok.status, 0, `${ver}: ${out(ok)}`);
	}
	// Explicit --check-live-base enforces on adopter repos.
	const adopterFlag = make({ VERSION: '1.0.0\n' });
	const badFlag = pre(adopterFlag, basePlan('liveBaseVersion: 2.0.0\n'), ['--check-live-base']);
	assert.equal(badFlag.status, 1, out(badFlag));
	assert.match(out(badFlag), /does not match/);

	// Bedrock < 2.5.1 is skipped; Bedrock >= 2.5.1 auto-enforces.
	const oldBedrock = make({ VERSION: '2.5.0\n', 'scripts/kit.mjs': '// kit\n', 'docs/evals/gate-anchors.json': anchors });
	assert.equal(pre(oldBedrock, basePlan('liveBaseVersion: 9.9.9\n')).status, 0);

	const bedrock = make({ VERSION: '2.5.1\n', 'scripts/kit.mjs': '// kit\n', 'docs/evals/gate-anchors.json': anchors });
	assert.equal(pre(bedrock, basePlan('liveBaseVersion: 2.5.1\n')).status, 0);
	const mismatch = pre(bedrock, basePlan('liveBaseVersion: 2.5.0\n'));
	assert.equal(mismatch.status, 1, out(mismatch));
	assert.match(out(mismatch), /does not match/);
	assert.match(out(mismatch), /remediation:/);

	// --check-live-base outside --preflight is bad usage (exit 2).
	const badUsage = spawnSync(process.execPath, [CHECK, path.join(bedrock.dir, 'plan.md'), '--check-live-base'], { cwd: bedrock.dir, encoding: 'utf8' });
	assert.equal(badUsage.status, 2, out(badUsage));
});

// why: catches #231-D planned GATE_FILE edits (like scripts/test-check.mjs) slipping past plan-check or --preflight without surfacing required gate-yes approvals
test('#231-D: plan-check and --preflight refuse undeclared GATE_FILE edits and record plannedGateFiles + baseline gate-line count when declared', () => {
	const g = (cwd, ...args) => {
		const r = spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'commit.gpgsign=false', ...args], { cwd, encoding: 'utf8' });
		assert.equal(r.status, 0, `git ${args.join(' ')}: ${r.stderr}`);
		return r.stdout.trim();
	};
	const dir = kitTemp.makeTemp('plan-check-231d-');
	g(dir, 'init', '-q', '-b', 'main');
	fs.mkdirSync(path.join(dir, 'scripts'), { recursive: true });
	fs.writeFileSync(path.join(dir, 'scripts', 'test-check.mjs'), 'const FAST_BUDGET_MS = 5000;\nconst MIN_SCORE_FLOOR = 14;\n');
	g(dir, 'add', '-A');
	g(dir, 'commit', '-q', '-m', 'init');
	const sha = g(dir, 'rev-parse', 'HEAD');
	fs.writeFileSync(path.join(dir, '.git', 'kit-baseline-head.json'), JSON.stringify({ ok: true, baseSha: sha, baselineHeadSha: sha, checkedAt: '2026-12-03T00:00:00.000Z' }));
	const planFile = path.join(dir, 'plan.md');
	const lockPath = path.join(dir, '.git', 'kit-preflight-lock.json');

	// 1. Undeclared scripts/test-check.mjs edit fails both default plan-check and --preflight.
	const rawPlan = planText([unit('U1', { Files: '`scripts/test-check.mjs`', Category: 'guard', Tests: 'guard proof: x -> s1<br>bypass+repeat: y -> s1<br>fail-closed: z logged -> s1', Runs: 'alone' })]);
	fs.writeFileSync(planFile, rawPlan);
	const defFail = spawnSync(process.execPath, [CHECK, planFile], { cwd: dir, encoding: 'utf8' });
	assert.equal(defFail.status, 1, out(defFail));
	assert.match(out(defFail), /planned GATE_FILE edit in U1 \(scripts\/test-check\.mjs\)/);

	const preFail = spawnSync(process.execPath, [CHECK, planFile, '--preflight', '--base', sha, '--skip-local-gate'], { cwd: dir, encoding: 'utf8' });
	assert.equal(preFail.status, 1, out(preFail));
	assert.match(out(preFail), /planned GATE_FILE edit in U1 \(scripts\/test-check\.mjs\)/);
	assert.equal(fs.existsSync(lockPath), false, 'failed GATE_FILE preflight must not write lock');

	// 2. Evasive path spelling and fenced Gate approvals spoof both fail closed without writing lock.
	const evasivePlan = planText([unit('U1', { Files: '`./scripts\\test-check.mjs`', Category: 'guard', Tests: 'guard proof: x -> s1<br>bypass+repeat: y -> s1<br>fail-closed: z logged -> s1', Runs: 'alone' })]);
	fs.writeFileSync(planFile, `${evasivePlan}\n\`\`\`\nGate approvals: required for U1 (scripts/test-check.mjs) via ci-fix gate-yes\n\`\`\`\n`);
	const evasiveFail = spawnSync(process.execPath, [CHECK, planFile, '--preflight', '--base', sha, '--skip-local-gate'], { cwd: dir, encoding: 'utf8' });
	assert.equal(evasiveFail.status, 1, out(evasiveFail));
	assert.equal(fs.existsSync(lockPath), false, 'fenced spoof must not write lock');

	// 3. Declared Gate approvals passes both default plan-check and --preflight, printing notes and recording plannedGateFiles.
	const declPlan = `${rawPlan}\n- **Gate approvals:** required for U1 (\`scripts/test-check.mjs\`) via \`ci-fix gate-yes\`\n`;
	fs.writeFileSync(planFile, declPlan);
	const defOk = spawnSync(process.execPath, [CHECK, planFile], { cwd: dir, encoding: 'utf8' });
	assert.equal(defOk.status, 0, out(defOk));
	assert.match(out(defOk), /note: gate-yes preflight: unit U1 touches GATE_FILE scripts\/test-check\.mjs/);

	const preOk = spawnSync(process.execPath, [CHECK, planFile, '--preflight', '--base', sha, '--skip-local-gate'], { cwd: dir, encoding: 'utf8' });
	assert.equal(preOk.status, 0, out(preOk));
	assert.match(out(preOk), /note: gate-yes preflight: unit U1 touches GATE_FILE scripts\/test-check\.mjs/);
	assert.match(out(preOk), /note: gate-yes baseline: scripts\/test-check\.mjs holds 2 active cap\/floor gate line\(s\)/);
	const lock = JSON.parse(fs.readFileSync(lockPath, 'utf8'));
	assert.deepEqual(lock.plannedGateFiles, [{ id: 'U1', files: ['scripts/test-check.mjs'] }]);
});
