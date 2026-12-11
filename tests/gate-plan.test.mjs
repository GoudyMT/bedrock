// The score gate lines of a build plan, read by user/kit-tools/gate-plan.mjs. Each test loads the module itself, so a
// missing module fails on an assertion. The graded pattern is the kit's own, read from scripts/recall.mjs.
import { test } from './harness.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import kitTemp from '../project/.claude/kit-temp.cjs';

kitTemp.sessionRoot();
const KIT_ROOT = fileURLToPath(new URL('..', import.meta.url));
const GATE_PLAN = new URL('../user/kit-tools/gate-plan.mjs', import.meta.url).href;
const MISSING = 'gate-plan.mjs cannot be loaded';

const FIRES = 'Score gate: fires for U1, U3';
const ORDERED = ['- [ ] U1 built', '- [ ] run the score gate', '- [ ] CI green on the pushed branch'];
const HEADER = [
	'| Id | Title | Files (exact; mark new files) | Tests to write first, and the failure each must show | Done when |',
	'|---|---|---|---|---|',
];
// U1 and U3 hold a graded file in Files. U2 names graded paths only in its Tests cell. Its cells also say "score gate"
// and "CI green", which are table text and no checklist item.
const UNIT_ROWS = [
	'| U1 | Rule text | `./rules/../rules/core.md` (new), `tests/a.test.mjs` | a call -> fault | done |',
	'| U2 | Docs | `docs/x.md`, `rules/../docs/y.md` | score gate reads `memory/y.md` -> fault | CI green |',
	'| U3 | Kit | `scripts/kit.mjs` | a call -> fault | done |',
];

function planText({ gate = FIRES, checklist = ORDERED, rows = UNIT_ROWS } = {}) {
	return [
		'# Batch plan',
		'',
		'Prose that names `rules/prose.md` before the tables; the score gate is explained here.',
		...(gate === null ? [] : ['', gate]),
		'',
		'## Execution approach',
		'',
		'| Phase | Files |',
		'|---|---|',
		'| Wave 1 | `rules/phase.md` |',
		'',
		'## Units',
		'',
		...HEADER,
		...rows,
		'',
		'lead ruling: the file `memory/ruling.md` is only talked about.',
		'',
		'## Collision list',
		'',
		'| Unit | Files |',
		'|---|---|',
		'| U2 | `rules/collision.md` |',
		'',
		'## Progress',
		'',
		...checklist,
		'',
	].join('\n');
}

// why: catches gate-plan isGradedFile on a dotted path `./rules/../rules/x.md` (U3 graded)
test('gate-plan isGradedFile on a dotted path `./rules/../rules/x.md`', async () => {
	const gp = await import(GATE_PLAN).catch(() => null);
	assert.ok(gp, MISSING);
	const graded = gp.gradedFrom(KIT_ROOT);
	assert.ok(graded instanceof RegExp, 'gradedFrom(kit root): no RegExp');
	assert.equal(gp.isGradedFile('./rules/../rules/x.md', graded), true, 'dotted path: expected graded');
	assert.equal(gp.isGradedFile('.\\rules\\..\\rules\\x.md', graded), true, 'backslash path: expected graded');
	assert.equal(gp.isGradedFile('./rules/../docs/x.md', graded), false, 'dotted path into docs: not graded');
	assert.equal(gp.isGradedFile('rules/../docs/x.md', graded), false, 'rules/.. into docs: not graded');

	// The pattern comes from the given repo, so a copy held in the module would answer wrong here.
	const root = kitTemp.makeTemp('gate-plan-');
	assert.equal(gp.gradedFrom(root), null, 'no recall.mjs: expected null');
	fs.mkdirSync(path.join(root, 'scripts'));
	const recall = path.join(root, 'scripts', 'recall.mjs');
	fs.writeFileSync(recall, 'const GRADED = /^only\\//i;\n');
	const own = gp.gradedFrom(root);
	assert.ok(own instanceof RegExp, 'fixture recall.mjs: no RegExp');
	assert.equal(own.test('ONLY/a.md'), true, 'fixture pattern: its own path must match');
	assert.equal(own.test('rules/x.md'), false, 'fixture pattern: kit path must not match');
	fs.writeFileSync(recall, 'const OTHER = 1;\n');
	assert.throws(() => gp.gradedFrom(root), 'recall.mjs with no GRADED line: expected a throw');
});

// why: catches gate-plan reads only the Units table Files column; a backticked path in prose (U3 ignored)
test('gate-plan reads only the Units table Files column; a backticked path in prose', async () => {
	const gp = await import(GATE_PLAN).catch(() => null);
	assert.ok(gp, MISSING);
	const graded = gp.gradedFrom(KIT_ROOT);
	const rows = gp.extractUnitRows(planText()).map(({ id, files }) => ({ id, files }));
	assert.deepEqual(rows, [
		{ id: 'U1', files: ['rules/core.md', 'tests/a.test.mjs'] },
		{ id: 'U2', files: ['docs/x.md', 'docs/y.md'] },
		{ id: 'U3', files: ['scripts/kit.mjs'] },
	], 'Units rows: only the Files cells count');
	assert.equal(gp.scoreGateLine(planText(), graded), FIRES, 'U2 names graded paths outside Files only');
	const ungraded = planText({ rows: [UNIT_ROWS[1]] });
	assert.equal(gp.scoreGateLine(ungraded, graded), 'Score gate: none', 'graded paths outside Files must be ignored');
});

// why: catches gate-plan checklist with "score gate" after "CI green" (U3 fault)
test('gate-plan checklist with "score gate" after "CI green"', async () => {
	const gp = await import(GATE_PLAN).catch(() => null);
	assert.ok(gp, MISSING);
	const graded = gp.gradedFrom(KIT_ROOT);
	const orderFault = (faults) => faults.some((f) => f.includes('score gate') && f.includes('CI green'));
	// The Units table and the prose both say "score gate" above the checklist; neither is a checklist item.
	const late = gp.gatePlanFaults(planText({ checklist: ['- [ ] U1 built', '- [ ] CI green on the pushed branch', '- [ ] run the Score Gate'] }), graded);
	assert.ok(orderFault(late), `gate item after CI: no order fault in ${JSON.stringify(late)}`);

	const early = gp.gatePlanFaults(planText({ checklist: ORDERED }), graded);
	assert.deepEqual(early, [], 'gate item before CI: expected no fault');
	const firstCounts = gp.gatePlanFaults(planText({ checklist: [...ORDERED, '- [ ] read the score gate result'] }), graded);
	assert.deepEqual(firstCounts, [], 'a later second gate item: expected no fault');

	// A line that records a finished unit is no plan step, whatever its text mentions: it opens with the unit's id.
	for (const id of ['U2', '**U2**']) {
		const built = `- [x] ${id} - recall gate pre-run checks built`;
		const hidden = gp.gatePlanFaults(planText({ checklist: [built, '- [ ] CI green on the pushed branch', '- [ ] run the score gate'] }), graded);
		assert.ok(orderFault(hidden), `${built}: it hid the late gate step: ${JSON.stringify(hidden)}`);
	}
	const unitSaysCi = ['- [x] U2 - CI green on the unit branch', '- [ ] run the score gate', '- [ ] CI green on the pushed branch'];
	assert.deepEqual(gp.gatePlanFaults(planText({ checklist: unitSaysCi }), graded), [], 'a unit line saying CI green: expected no fault');

	// U1b only starts like U1 and is no unit, so its line is a plan step and the late gate must still be seen.
	const nearId = ['- [ ] U1 built', '- [ ] CI green on the pushed branch', '- [ ] U1b: run the score gate'];
	const nearFaults = gp.gatePlanFaults(planText({ checklist: nearId }), graded);
	assert.ok(orderFault(nearFaults), `a label that only starts like a unit id hid the late gate step: ${JSON.stringify(nearFaults)}`);
});

// why: catches gate-plan on a graded unit with no "Score gate:" line (U3 fault)
test('gate-plan on a graded unit with no "Score gate:" line', async () => {
	const gp = await import(GATE_PLAN).catch(() => null);
	assert.ok(gp, MISSING);
	const graded = gp.gradedFrom(KIT_ROOT);
	const faults = gp.gatePlanFaults(planText({ gate: null }), graded);
	assert.ok(faults.some((f) => f.includes(FIRES)), `no line: expected "${FIRES}" in ${JSON.stringify(faults)}`);
	// The ids follow the table, not their numbers.
	const swapped = planText({ gate: null, rows: [UNIT_ROWS[2], UNIT_ROWS[1], UNIT_ROWS[0]] });
	assert.equal(gp.scoreGateLine(swapped, graded), 'Score gate: fires for U3, U1', 'unit ids: expected table order');
	const noneFaults = gp.gatePlanFaults(planText({ gate: null, rows: [UNIT_ROWS[1]] }), graded);
	assert.ok(noneFaults.some((f) => f.includes('Score gate: none')), `no line, nothing graded: ${JSON.stringify(noneFaults)}`);

	assert.deepEqual(gp.gatePlanFaults(planText(), graded), [], 'right line: expected no fault');
	assert.deepEqual(gp.gatePlanFaults(planText({ gate: `- ${FIRES}` }), graded), [], 'dashed line: expected no fault');
	assert.deepEqual(gp.gatePlanFaults(planText({ gate: null }), null), [], 'null pattern: expected no fault');
});

// why: catches gate-plan on a "Score gate:" line that disagrees with the units (U3 fault)
test('gate-plan on a "Score gate:" line that disagrees with the units', async () => {
	const gp = await import(GATE_PLAN).catch(() => null);
	assert.ok(gp, MISSING);
	const graded = gp.gradedFrom(KIT_ROOT);
	for (const gate of ['Score gate: none', 'Score gate: fires for U1', '- Score gate: fires for U1, U2, U3', 'Score gate: none; starts before the first push']) {
		const faults = gp.gatePlanFaults(planText({ gate }), graded);
		assert.ok(faults.some((f) => f.includes(FIRES)), `${gate}: expected "${FIRES}" in ${JSON.stringify(faults)}`);
	}
	const overClaim = gp.gatePlanFaults(planText({ rows: [UNIT_ROWS[1]] }), graded);
	assert.ok(overClaim.some((f) => f.includes('Score gate: none')), `nothing graded: ${JSON.stringify(overClaim)}`);

	const agreed = gp.gatePlanFaults(planText({ rows: [UNIT_ROWS[1]], gate: 'Score gate: none' }), graded);
	assert.deepEqual(agreed, [], 'matching none line: expected no fault');
});

// why: catches gate-plan on a "Score gate:" start after CI green (U3 refused)
test('gate-plan on a "Score gate:" start after CI green', async () => {
	const gp = await import(GATE_PLAN).catch(() => null);
	assert.ok(gp, MISSING);
	const graded = gp.gradedFrom(KIT_ROOT);
	for (const gate of [`${FIRES}; starts after CI green`, `- ${FIRES}; starts after CI green`]) {
		const faults = gp.gatePlanFaults(planText({ gate }), graded);
		assert.ok(faults.some((f) => f.includes('after CI green')), `${gate}: start not refused: ${JSON.stringify(faults)}`);
	}
	const allowed = gp.gatePlanFaults(planText({ gate: `${FIRES}; starts before the first push` }), graded);
	assert.deepEqual(allowed, [], 'start before first push: expected no fault');
});

// why: catches a Files cell that hides a graded file behind a separator, a note, a line suffix or a root, so the score gate says none
test('gate-plan fires for each Files cell that hides a graded path behind a separator, note, line suffix or root', async () => {
	const gp = await import(GATE_PLAN).catch(() => null);
	assert.ok(gp, MISSING);
	const graded = gp.gradedFrom(KIT_ROOT);
	// U1-U13 each hide a graded file in their Files cell; C1-C5 are controls that name no graded file.
	const rows = [
		'| U1 | Two ticked paths | `src/a.js`<br>`rules/core.md` | a call -> fault | done |',
		'| U2 | Semicolon, unticked | src/a.js; rules/core.md | a call -> fault | done |',
		'| U3 | Space, unticked | src/a.js rules/core.md | a call -> fault | done |',
		'| U4 | Trailing note | rules/core.md (edited) | a call -> fault | done |',
		'| U5 | Line suffix | rules/core.md:12 | a call -> fault | done |',
		'| U6 | Ticked line range | `rules/core.md:12-30` | a call -> fault | done |',
		'| U7 | Absolute drive path | C:/work/repo/rules/core.md | a call -> fault | done |',
		'| U8 | Rooted path | /work/repo/rules/core.md | a call -> fault | done |',
		'| C1 | Control: note on src | src/a.js; src/b.js (note) | a call -> fault | done |',
		'| C2 | Control: line suffix on src | src/a.js:12 | a call -> fault | done |',
		'| C3 | Control: docs only | docs/readme.md | a call -> fault | done |',
		'| U9 | Line suffix on a path that ends the pattern | scripts/recall.mjs:12 | a call -> fault | done |',
		'| U10 | Ticked suffix range | `docs/evals/behaviour-scenarios.json:5-9` | a call -> fault | done |',
		'| U11 | Semicolon, no space | src/a.js;rules/core.md | a call -> fault | done |',
		'| U12 | Note glued on, no space | user/CLAUDE.md(edited) | a call -> fault | done |',
		'| U13 | Line break, ticked, end-anchored target | `src/a.js`<br>`scripts/kit.mjs` | a call -> fault | done |',
		'| C4 | Control: suffixed backup file | scripts/recall.mjs.bak:3 | a call -> fault | done |',
		'| C5 | Control: semicolon, both src | src/a.js;src/b.js | a call -> fault | done |',
	];
	assert.equal(
		gp.scoreGateLine(planText({ rows }), graded),
		'Score gate: fires for U1, U2, U3, U4, U5, U6, U7, U8, U9, U10, U11, U12, U13',
		'a Files cell hiding a graded path, or a control firing, must match this exact line',
	);
});

// why: catches an early checklist item that mentions the score gate in passing, which hides the real gate item after CI green
test('gate-plan checklist with an early "score gate" mention still reports the real gate item after CI green', async () => {
	const gp = await import(GATE_PLAN).catch(() => null);
	assert.ok(gp, MISSING);
	const graded = gp.gradedFrom(KIT_ROOT);
	const orderFault = (faults) => faults.some((f) => f.includes('the checklist puts the score gate item after the CI green item'));
	const late = gp.gatePlanFaults(planText({ checklist: ['- [ ] Rehearse the score gate dry run', '- [ ] U1 built', '- [ ] CI green on the pushed branch', '- [ ] run the score gate'] }), graded);
	assert.ok(orderFault(late), `an early mention hid the gate item after CI green: ${JSON.stringify(late)}`);
	const early = gp.gatePlanFaults(planText({ checklist: ['- [ ] Rehearse the score gate dry run', '- [ ] U1 built', '- [ ] run the score gate', '- [ ] CI green on the pushed branch'] }), graded);
	assert.deepEqual(early, [], 'the real gate item before CI green, with an early mention: expected no fault');
});

// why: catches the unused filesOf import left in gate-plan.mjs, which loads test-budget.mjs for nothing (Build 6B U2 dead-surface delete)
test('gate-plan.mjs holds no unused filesOf import from test-budget.mjs', () => {
	const src = fs.readFileSync(fileURLToPath(new URL('../user/kit-tools/gate-plan.mjs', import.meta.url)), 'utf8');
	assert.doesNotMatch(src, /import \{ filesOf \} from '\.\/test-budget\.mjs';/, 'filesOf is called nowhere in gate-plan.mjs');
	assert.match(src, /gatePlanFaults/, 'the module keeps its gate-plan checks');
});
