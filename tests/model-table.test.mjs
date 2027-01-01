// E36 and K341 (build 24): one model table per step. Each step of the kit's work names its model and effort, and the
// role files, script constants and frontmatter the step runs on must agree with it. Model lines were set by hand per
// file, and nothing checked that a never-drop step (checker, gate, scorers) stayed on its model, or that a retry tier
// stayed one rank up. user/kit-tools/model-table.mjs holds those checks; these tests fix what they must say, on fixture
// kits and on the real repo. No test here calls a model.
import { test } from './harness.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import kitTemp from '../project/.claude/kit-temp.cjs';
import * as modelTable from '../user/kit-tools/model-table.mjs';
const { rank, tableFaults } = modelTable;
// Read at call time, so a kit without the export fails its test on an assertion, not the whole file on import.
const skillFaults = (...a) => { assert.equal(typeof modelTable.skillFaults, 'function', 'model-table.mjs exports skillFaults'); return modelTable.skillFaults(...a); };

kitTemp.sessionRoot();

const OPUS = 'claude-opus-5-5';
const SONNET = 'claude-sonnet-5-5';
const HAIKU = 'claude-haiku-5-5';
const MODULE = path.resolve('user/kit-tools/model-table.mjs');
const REAL_DIR = path.resolve('.');

// A role file as the table reads it: name, model and effort in the frontmatter, and a tools line.
const roleFile = (name, model, effort, tools = 'Read, Grep, Glob') =>
	`---\nname: ${name}\nmodel: ${model}\neffort: ${effort}\ntools: ${tools}\n---\n\nRole body.\n`;

// A small kit whose table is sound: two role steps, each matched by its role entry and its role file.
// Each role's access lists match what soundFiles() writes: the default tools line, no disallowedTools, no skills.
const soundConfig = () => ({
	roles: {
		builder: { model: SONNET, effort: 'high', tools: ['Read', 'Grep', 'Glob'], denied: [], rules: [] },
		checker: { model: OPUS, effort: 'high', tools: ['Read', 'Grep', 'Glob'], denied: [], rules: [] },
	},
	steps: {
		builder: { model: SONNET, effort: 'high', enforcer: 'role:builder' },
		checker: { model: OPUS, effort: 'high', enforcer: 'role:checker', floor: OPUS },
	},
});
const soundFiles = () => ({
	'user/agents/builder.md': roleFile('builder', SONNET, 'high'),
	'user/agents/checker.md': roleFile('checker', OPUS, 'high'),
});

// Writes a fixture kit folder: kit.config.json from the config, and each file at its path under the folder.
function kit(config, files = {}) {
	const dir = kitTemp.makeTemp('model-table-');
	write(dir, 'kit.config.json', JSON.stringify(config, null, 2));
	for (const [rel, text] of Object.entries(files)) write(dir, rel, text);
	return dir;
}
function write(dir, rel, text) {
	const file = path.join(dir, rel);
	fs.mkdirSync(path.dirname(file), { recursive: true });
	fs.writeFileSync(file, text);
}
// The faults of a fixture kit, with its folder written first so file enforcers can read it.
function faultsOf(config, files = soundFiles()) {
	return tableFaults(config, kit(config, files));
}
// Passes when some fault names every given word (a step, a key, a path, a role).
function assertFault(faults, ...words) {
	assert.ok(faults.some((f) => words.every((w) => f.includes(w))), `no fault names ${words.join(' + ')} in ${JSON.stringify(faults)}`);
}
// The frontmatter block of a role file: the lines between its first two --- lines.
function frontmatter(text) {
	const parts = text.split('---');
	return parts[1].split('\n').map((l) => l.trim()).filter(Boolean);
}
// The tokens of a role file's tools line, read from the real file.
function toolsOf(file) {
	const line = frontmatter(fs.readFileSync(path.join(REAL_DIR, 'user/agents', file), 'utf8')).find((l) => l.startsWith('tools:'));
	return line ? line.slice('tools:'.length).split(',').map((s) => s.trim()) : [];
}

// why: guards rule:agent-role-table (the three model families rank 3, 2 and 1 for the floor and stepUp checks)
test('rank orders opus above sonnet above haiku', () => {
	assert.equal(rank(OPUS), 3);
	assert.equal(rank(SONNET), 2);
	assert.equal(rank(HAIKU), 1);
});

// why: catches a mixed-case model id that ranks zero and passes
test('rank ignores case in a model name', () => {
	assert.equal(rank('Claude-OPUS-5-5'), 3);
	assert.equal(rank('CLAUDE-Sonnet-5-5'), 2);
	assert.equal(rank('CLAUDE-HAIKU-5-5'), 1);
});

// why: guards rule:agent-role-table (a step with no model, or an unknown id, never passes as a tier)
test('rank gives zero for an unknown or missing model', () => {
	assert.equal(rank(undefined), 0);
	assert.equal(rank('none'), 0);
	assert.equal(rank('claude-mystery-1'), 0);
});

// why: guards rule:agent-role-table (a sound table with every role matched gives no fault, or every install is blocked)
test('a sound table with every role matched gives no fault', () => {
	assert.deepEqual(faultsOf(soundConfig()), []);
});

// why: catches a step with no effort line that installs silently
test('a step missing its effort is a fault naming the step and the key', () => {
	const config = soundConfig();
	delete config.steps.builder.effort;
	assertFault(faultsOf(config), 'builder', 'effort');
});

// why: catches a step with a blank enforcer that checks nothing
test('a step missing its enforcer is a fault naming the step and the key', () => {
	const config = soundConfig();
	delete config.steps.checker.enforcer;
	assertFault(faultsOf(config), 'checker', 'enforcer');
});

// why: guards rule:agent-role-table (a role step whose model differs from its role entry is a fault that names the step)
test('a role step whose model differs from its role entry is a fault naming the step', () => {
	const config = soundConfig();
	config.steps.builder.model = OPUS;
	assertFault(faultsOf(config), 'builder');
});

// why: guards rule:agent-role-table (a role step whose effort differs from its role entry is a fault that names the step)
test('a role step whose effort differs from its role entry is a fault naming the step', () => {
	const config = soundConfig();
	config.roles.checker.effort = 'medium';
	assertFault(faultsOf(config), 'checker');
});

// why: guards rule:agent-role-table (a role file whose model line drifts from the table is a fault that names the step)
test('a role file whose model line differs from the step is a fault naming the step', () => {
	const files = soundFiles();
	files['user/agents/builder.md'] = roleFile('builder', HAIKU, 'high');
	assertFault(faultsOf(soundConfig(), files), 'builder');
});

// why: guards rule:agent-role-table (a role file whose effort line drifts from the table is a fault that names the step)
test('a role file whose effort line differs from the step is a fault naming the step', () => {
	const files = soundFiles();
	files['user/agents/checker.md'] = roleFile('checker', OPUS, 'medium');
	assertFault(faultsOf(soundConfig(), files), 'checker');
});

// why: catches a step that names a role the config never defines
test('a role step whose role is missing from roles is a fault naming the role', () => {
	const config = soundConfig();
	delete config.roles.builder;
	assertFault(faultsOf(config), 'builder');
});

// why: catches a step with no model line that installs with a blank model
test('a step missing its model is a fault naming the step and the key', () => {
	const config = soundConfig();
	delete config.steps.builder.model;
	assertFault(faultsOf(config), 'builder', 'model');
});

// why: guards rule:agent-role-table (a role step whose role file is gone is a fault naming the step and the path)
test('a role step whose role file is missing is a fault naming the step and the path', () => {
	const files = soundFiles();
	delete files['user/agents/builder.md'];
	assertFault(faultsOf(soundConfig(), files), 'builder', 'user/agents/builder.md');
});

// why: guards rule:agent-role-table (a role entry changed alone is a fault that names the role's step)
test('a role entry whose model changes alone is a fault naming builder', () => {
	const config = soundConfig();
	config.roles.builder.model = HAIKU;
	assertFault(faultsOf(config), 'builder');
});

// why: catches a lookup file deleted while its table row stays, which crashes the check
test('a file step whose target file is missing is a fault naming the step and the path', () => {
	const config = { roles: {}, steps: { lookup: { model: HAIKU, effort: 'medium', enforcer: 'file:project/.claude/agents/Explore.md' } } };
	assertFault(faultsOf(config, {}), 'lookup', 'project/.claude/agents/Explore.md');
});

// why: catches a script file deleted while its const row stays, which crashes the check
test('a const step whose target file is missing is a fault naming the step and the path', () => {
	const config = { roles: {}, steps: { sweep: { model: SONNET, effort: 'high', enforcer: 'const:scripts/approve.mjs#DEFAULT_MODEL' } } };
	assertFault(faultsOf(config, {}), 'sweep', 'scripts/approve.mjs');
});

// why: guards rule:agent-role-table (a lookup file whose model and effort agree with its step raises no fault)
test('a file step whose frontmatter matches the step gives no fault', () => {
	const config = { roles: {}, steps: { lookup: { model: HAIKU, effort: 'medium', enforcer: 'file:project/.claude/agents/Explore.md' } } };
	const files = { 'project/.claude/agents/Explore.md': roleFile('Explore', HAIKU, 'medium') };
	assert.deepEqual(faultsOf(config, files), []);
});

// why: catches a lookup file left on the old model after the table moves
test('a file step whose frontmatter model differs is a fault naming the step and the path', () => {
	const config = { roles: {}, steps: { lookup: { model: HAIKU, effort: 'medium', enforcer: 'file:project/.claude/agents/Explore.md' } } };
	const files = { 'project/.claude/agents/Explore.md': roleFile('Explore', SONNET, 'medium') };
	assertFault(faultsOf(config, files), 'lookup', 'project/.claude/agents/Explore.md');
});

// why: guards rule:agent-role-table (a file step whose effort line differs from the table is a fault naming the path)
test('a file step whose frontmatter effort differs is a fault naming the step and the path', () => {
	const config = { roles: {}, steps: { lookup: { model: HAIKU, effort: 'medium', enforcer: 'file:project/.claude/agents/Explore.md' } } };
	const files = { 'project/.claude/agents/Explore.md': roleFile('Explore', HAIKU, 'high') };
	assertFault(faultsOf(config, files), 'lookup', 'project/.claude/agents/Explore.md');
});

// why: guards rule:agent-role-table (a script constant that holds the table's model raises no fault)
test('a const step whose named constant matches the model gives no fault', () => {
	const config = { roles: {}, steps: { sweep: { model: SONNET, effort: 'high', enforcer: 'const:scripts/approve.mjs#DEFAULT_MODEL' } } };
	const files = { 'scripts/approve.mjs': `const DEFAULT_MODEL = '${SONNET}';\n` };
	assert.deepEqual(faultsOf(config, files), []);
});

// why: catches a sweep constant written as export const that the check misses
test('a const step accepts an exported constant line', () => {
	const config = { roles: {}, steps: { sweep: { model: SONNET, effort: 'high', enforcer: 'const:scripts/approve.mjs#DEFAULT_MODEL' } } };
	const files = { 'scripts/approve.mjs': `export const DEFAULT_MODEL = '${SONNET}';\n` };
	assert.deepEqual(faultsOf(config, files), []);
});

// why: guards rule:agent-role-table (a script constant that drifts from the table is a fault naming the step and the name)
test('a const step whose constant holds another model is a fault naming the step and the name', () => {
	const config = { roles: {}, steps: { sweep: { model: SONNET, effort: 'high', enforcer: 'const:scripts/approve.mjs#DEFAULT_MODEL' } } };
	const files = { 'scripts/approve.mjs': `const DEFAULT_MODEL = '${HAIKU}';\n` };
	assertFault(faultsOf(config, files), 'sweep', 'DEFAULT_MODEL');
});

// why: catches a renamed constant that the table still points at
test('a const step whose named constant is missing is a fault naming the step and the name', () => {
	const config = { roles: {}, steps: { sweep: { model: SONNET, effort: 'high', enforcer: 'const:scripts/approve.mjs#DEFAULT_MODEL' } } };
	const files = { 'scripts/approve.mjs': `const OTHER_NAME = '${SONNET}';\n` };
	assertFault(faultsOf(config, files), 'sweep', 'DEFAULT_MODEL');
});

// why: catches a sweep constant renamed to a near-match that the exact name check reads as absent
test('a const step whose file holds only a near-match name is a fault naming DEFAULT_MODEL', () => {
	const config = { roles: {}, steps: { sweep: { model: HAIKU, effort: 'high', enforcer: 'const:scripts/approve.mjs#DEFAULT_MODEL' } } };
	const files = { 'scripts/approve.mjs': `const DEFAULT_MODEL_OLD = '${HAIKU}';\n` };
	assertFault(faultsOf(config, files), 'sweep', 'DEFAULT_MODEL');
});

// why: guards rule:agent-role-table (steps the check does not read raise no fault from their enforcer alone)
test('settings, lead and script enforcers alone raise no fault', () => {
	const config = {
		roles: {},
		steps: {
			lead: { model: OPUS, effort: 'medium', enforcer: 'lead' },
			gate: { model: OPUS, effort: 'high', enforcer: 'settings' },
			run: { model: 'none', effort: '-', enforcer: 'script:scripts/present.mjs' },
		},
	};
	assert.deepEqual(faultsOf(config, { 'scripts/present.mjs': 'export {};\n' }), []);
});

// why: guards rule:agent-role-table (a never-drop step below its floor is a fault that names the step as never-drop)
test('a step below its never-drop floor is a fault naming the step', () => {
	const config = { roles: {}, steps: { checker: { model: SONNET, effort: 'high', enforcer: 'lead', floor: OPUS } } };
	const faults = faultsOf(config, {});
	assertFault(faults, 'never-drop', 'checker');
});

// why: guards rule:agent-role-table (a step on its floor or above it raises no never-drop fault)
test('a step at or above its never-drop floor raises no floor fault', () => {
	const config = {
		roles: {},
		steps: {
			onFloor: { model: OPUS, effort: 'high', enforcer: 'lead', floor: OPUS },
			aboveFloor: { model: OPUS, effort: 'high', enforcer: 'lead', floor: SONNET },
		},
	};
	assert.deepEqual(faultsOf(config, {}), []);
});

// why: catches a script step given a floor it cannot meet
test('a script step given a floor is a fault naming the step', () => {
	const config = { roles: {}, steps: { step6: { model: 'none', effort: '-', enforcer: 'script:scripts/release-verify.mjs', floor: OPUS } } };
	assertFault(faultsOf(config, {}), 'never-drop', 'step6');
});

// why: guards rule:agent-role-table (a retry one tier above the model is the one allowed step up)
test('a stepUp one rank above the model gives no fault', () => {
	const config = { roles: {}, steps: { tester: { model: HAIKU, effort: 'medium', enforcer: 'lead', stepUp: SONNET } } };
	assert.deepEqual(faultsOf(config, {}), []);
});

// why: guards rule:agent-role-table (a retry that jumps two tiers past the table is a fault naming the step)
test('a stepUp two ranks above the model is a fault naming the step', () => {
	const config = { roles: {}, steps: { tester: { model: HAIKU, effort: 'medium', enforcer: 'lead', stepUp: OPUS } } };
	assertFault(faultsOf(config, {}), 'tester');
});

// why: catches a stepUp that retries on no higher model than the first run
test('a stepUp equal to or below the model is a fault naming the step', () => {
	const same = { roles: {}, steps: { tester: { model: HAIKU, effort: 'medium', enforcer: 'lead', stepUp: HAIKU } } };
	const below = { roles: {}, steps: { builder: { model: SONNET, effort: 'high', enforcer: 'lead', stepUp: HAIKU } } };
	assertFault(faultsOf(same, {}), 'tester');
	assertFault(faultsOf(below, {}), 'builder');
});

// why: guards rule:agent-role-table (a role entry that no step runs is a fault that names the role)
test('a role no step names is a fault naming the role', () => {
	const config = soundConfig();
	config.roles.spare = { model: HAIKU, effort: 'low', tools: [], denied: [], rules: [] };
	assertFault(faultsOf(config), 'spare');
	delete config.roles.spare;
	assert.deepEqual(faultsOf(config), []);
});

// why: guards rule:agent-role-table (the real kit's table and its role files agree, or the shipped kit fails its own check)
test('the real kit table gives no fault', () => {
	const config = JSON.parse(fs.readFileSync(path.join(REAL_DIR, 'kit.config.json'), 'utf8'));
	assert.deepEqual(tableFaults(config, REAL_DIR), []);
});

// The real steps table, one entry per step: the values the table must hold, as the spec of this unit names them.
const EXPECTED = {
	lead: { model: OPUS, effort: 'medium', enforcer: 'settings', floor: OPUS },
	orchestrator: { model: OPUS, effort: 'medium', enforcer: 'role:orchestrator' },
	tester: { model: HAIKU, effort: 'medium', enforcer: 'role:tester', stepUp: SONNET },
	'test-review': { model: SONNET, effort: 'medium', enforcer: 'role:test-reviewer' },
	builder: { model: HAIKU, effort: 'medium', enforcer: 'role:builder', stepUp: SONNET },
	checker: { model: OPUS, effort: 'high', enforcer: 'role:checker', floor: OPUS },
	'sweep-breadth': { model: SONNET, effort: 'high', enforcer: 'const:user/skills/pre-pr-sweep/approve.mjs#DEFAULT_MODEL', floor: SONNET },
	'sweep-lens': { model: OPUS, effort: 'high', enforcer: 'const:user/skills/pre-pr-sweep/approve.mjs#TOP_DEFAULT', floor: OPUS },
	'recall-gate': { model: HAIKU, effort: 'fixed', enforcer: 'const-list:scripts/recall.mjs#GATE_MODELS', floor: HAIKU },
	'behaviour-gate': { model: HAIKU, effort: 'fixed', enforcer: 'const-list:scripts/recall.mjs#GATE_MODELS', floor: HAIKU },
	'mine-rules': { model: HAIKU, effort: 'low', enforcer: 'script:scripts/mine-rules.mjs' },
	scorers: { model: OPUS, effort: 'medium', enforcer: 'lead', floor: OPUS },
	scanner: { model: HAIKU, effort: 'low', enforcer: 'role:scanner' },
	researcher: { model: HAIKU, effort: 'medium', enforcer: 'role:researcher' },
	lookup: { model: HAIKU, effort: 'medium', enforcer: 'file:project/.claude/agents/Explore.md' },
	drafter: { model: HAIKU, effort: 'medium', enforcer: 'role:drafter' },
	writer: { model: HAIKU, effort: 'medium', enforcer: 'role:writer' },
	closeout: { model: OPUS, effort: 'medium', enforcer: 'lead', floor: OPUS },
	step6: { model: 'none', effort: '-', enforcer: 'script:scripts/release-verify.mjs' },
	reviewer: { model: SONNET, effort: 'high', enforcer: 'role:reviewer', floor: SONNET },
	'writer-large': { model: OPUS, effort: 'medium', enforcer: 'script:user/kit-tools/pr-size.mjs' },
};
const shape = (s) => ({ model: s.model, effort: s.effort, enforcer: s.enforcer, floor: s.floor, stepUp: s.stepUp });
const realSteps = () => JSON.parse(fs.readFileSync(path.join(REAL_DIR, 'kit.config.json'), 'utf8')).steps;

// why: guards rule:agent-role-table (a step dropped or renamed silently leaves its model unchecked)
test('the real steps table names the twenty-one steps', () => {
	const names = Object.keys(realSteps()).sort();
	assert.equal(names.length, 21);
	assert.deepEqual(names, Object.keys(EXPECTED).sort());
});

// why: guards rule:agent-role-table (a never-drop step moved off its model or floor in the shipped table)
test('each real step carries its table model, effort, enforcer and floor', () => {
	const steps = realSteps();
	const actual = Object.fromEntries(Object.keys(EXPECTED).map((k) => [k, shape(steps[k])]));
	const expected = Object.fromEntries(Object.entries(EXPECTED).map(([k, v]) => [k, shape(v)]));
	assert.deepEqual(actual, expected);
});

// why: guards rule:agent-role-table (a script step that carries a floor key is checked against a floor it cannot meet)
test('the step6 entry has no floor key at all', () => {
	assert.equal('floor' in realSteps().step6, false);
});

// why: guards rule:agent-role-table (a role file added or dropped without its table entry breaks the role set)
test('user/agents holds exactly the ten role files', () => {
	const files = fs.readdirSync(path.join(REAL_DIR, 'user/agents')).filter((f) => f.endsWith('.md')).sort();
	assert.deepEqual(files, ['builder.md', 'checker.md', 'drafter.md', 'orchestrator.md', 'researcher.md', 'reviewer.md', 'scanner.md', 'test-reviewer.md', 'tester.md', 'writer.md']);
});

// why: guards rule:agent-role-table (a read-only role that gains Edit or Write could change files it must only read)
test('the read-only role files list only Read, Grep and Glob as tools', () => {
	for (const file of ['researcher.md', 'drafter.md', 'test-reviewer.md']) {
		const text = fs.readFileSync(path.join(REAL_DIR, 'user/agents', file), 'utf8');
		assert.ok(frontmatter(text).includes('tools: Read, Grep, Glob'), `${file} tools line`);
		assert.equal(/\b(Edit|Write)\b/.test(frontmatter(text).join('\n')), false, `${file} frontmatter names Edit or Write`);
	}
});

// why: guards rule:agent-role-table (a writer that can edit, or lacks Write, breaks its own role)
test('writer.md tools include Write and not Edit', () => {
	const tools = toolsOf('writer.md');
	assert.ok(tools.includes('Write'));
	assert.equal(tools.includes('Edit'), false);
});

// why: guards rule:agent-role-table (a tester that cannot edit and write its own tests breaks the test step)
test('tester.md tools include Edit and Write', () => {
	const tools = toolsOf('tester.md');
	assert.ok(tools.includes('Edit'));
	assert.ok(tools.includes('Write'));
});

// why: guards rule:agent-role-table (the check passes a sound table with one line on stdout and nothing on stderr)
test('check exits 0 with one line for a sound kit', () => {
	const dir = kit(soundConfig(), soundFiles());
	const run = spawnSync(process.execPath, [MODULE, 'check', dir], { encoding: 'utf8' });
	assert.equal(run.status, 0, run.stderr);
	assert.equal(run.stderr, '');
	assert.equal(run.stdout.trim().split('\n').length, 1);
});

// why: catches a check that prints its faults in one stderr blob
test('check exits 1 with each fault on its own stderr line', () => {
	const config = soundConfig();
	config.steps.builder.model = OPUS;
	const dir = kit(config, soundFiles());
	const faults = tableFaults(config, dir);
	assert.ok(faults.length >= 2, 'the fixture needs at least two faults');
	const run = spawnSync(process.execPath, [MODULE, 'check', dir], { encoding: 'utf8' });
	assert.equal(run.status, 1);
	assert.deepEqual(run.stderr.split('\n').filter(Boolean), faults);
});

// why: guards rule:agent-role-table (a run from a kit folder checks that kit when no folder is given)
test('check defaults to the current folder when no folder is given', () => {
	const files = soundFiles();
	files['user/agents/builder.md'] = roleFile('builder', HAIKU, 'high');
	const config = soundConfig();
	const dir = kit(config, files);
	const faults = tableFaults(config, dir);
	assert.equal(faults.length, 1, 'the fixture needs exactly one fault');
	const run = spawnSync(process.execPath, [MODULE, 'check'], { cwd: dir, encoding: 'utf8' });
	assert.equal(run.status, 1);
	assert.deepEqual(run.stderr.split('\n').filter(Boolean), faults);
});

// why: catches a missing config read as a clean table
test('check exits 2 when the config cannot be read', () => {
	const dir = kitTemp.makeTemp('model-table-');
	const run = spawnSync(process.execPath, [MODULE, 'check', dir], { encoding: 'utf8' });
	assert.equal(run.status, 2);
});

// why: catches a broken config JSON that passes as a sound table
test('check exits 2 when the config is not valid JSON', () => {
	const dir = kitTemp.makeTemp('model-table-');
	write(dir, 'kit.config.json', '{ "roles": { ');
	const run = spawnSync(process.execPath, [MODULE, 'check', dir], { encoding: 'utf8' });
	assert.equal(run.status, 2);
});

// Fixture helpers for the checks added below.
const sweepConfig = (model = SONNET) => ({ roles: {}, steps: { sweep: { model, effort: 'high', enforcer: 'const:scripts/approve.mjs#DEFAULT_MODEL' } } });
const roleWith = (name, lines) => `---\nname: ${name}\nmodel: ${SONNET}\neffort: high\n${lines.join('\n')}\n---\n\nRole body.\n`;
const withRole = (role, fields) => {
	const config = soundConfig();
	Object.assign(config.roles[role], fields);
	return config;
};
// The builder's access, set in config.roles and in its role file, against the fixture kit.
// A line-less tools default keeps the sound tools line, so a case that tests denied or rules sees no tools fault.
const builderAccess = (fields, lines) => {
	const withTools = lines.some((l) => l.startsWith('tools:')) ? lines : ['tools: Read, Grep, Glob', ...lines];
	return faultsOf(withRole('builder', fields), { ...soundFiles(), 'user/agents/builder.md': roleWith('builder', withTools) });
};
// Passes when some fault names the role and a word matching the regex (the key, in config or in the file).
function assertFaultLike(faults, role, re) {
	assert.ok(faults.some((f) => f.includes(role) && re.test(f)), `no fault names ${role} + ${re} in ${JSON.stringify(faults)}`);
}

// why: guards rule:agent-role-table (a junction run of the CLI that skips its main block passes as a clean check)
test('the CLI run through a Windows junction exits 2 on a folder with no kit.config.json', { windows: 'also', skip: process.platform !== 'win32' && 'junction is Windows only' }, () => {
	const linkDir = path.join(kitTemp.makeTemp('model-table-link-'), 'link');
	fs.symlinkSync(path.dirname(MODULE), linkDir, 'junction');
	const empty = kitTemp.makeTemp('model-table-empty-');
	const run = spawnSync(process.execPath, [path.join(linkDir, 'model-table.mjs'), 'check', empty], { encoding: 'utf8' });
	assert.equal(run.status, 2, run.stderr);
});

// why: catches a step with no model key that passes with nothing said about the blank model
test('a step with no model key and nothing else wrong is a fault saying model is missing', () => {
	const faults = faultsOf({ roles: {}, steps: { gate: { effort: 'medium', enforcer: 'lead' } } }, {});
	assertFault(faults, 'gate', 'missing', 'model');
});

// why: catches a step with no effort key that passes with nothing said about the blank effort
test('a step with no effort key and nothing else wrong is a fault saying effort is missing', () => {
	const faults = faultsOf({ roles: {}, steps: { gate: { model: OPUS, enforcer: 'lead' } } }, {});
	assertFault(faults, 'gate', 'missing', 'effort');
});

// why: catches an unknown enforcer kind that the check passes as a step it cannot read
test('an unknown enforcer kind is a fault naming the step and the kind', () => {
	const faults = faultsOf({ roles: {}, steps: { gate: { model: OPUS, effort: 'high', enforcer: 'magic:x' } } }, {});
	assertFault(faults, 'gate', 'magic');
});

// why: catches a kit config with no steps object that exits 0 as a sound table
test('the CLI exits 1 and names steps when kit.config.json has no steps object', () => {
	const dir = kit({ roles: {} }, {});
	const run = spawnSync(process.execPath, [MODULE, 'check', dir], { encoding: 'utf8' });
	assert.equal(run.status, 1, run.stderr);
	assert.ok(run.stderr.includes('steps'), run.stderr);
});

// why: catches a role file or const file with CRLF line ends that reads as a mismatch on every value
test('a CRLF role file and a CRLF const file give no fault when the values match', () => {
	const config = { roles: {}, steps: { sweep: { model: SONNET, effort: 'high', enforcer: 'const:scripts/approve.mjs#DEFAULT_MODEL' } } };
	const files = { 'scripts/approve.mjs': `const DEFAULT_MODEL = '${SONNET}';\r\n` };
	assert.deepEqual(faultsOf(config, files), []);
	const roleFiles = { 'user/agents/builder.md': soundFiles()['user/agents/builder.md'].replace(/\n/g, '\r\n'), 'user/agents/checker.md': soundFiles()['user/agents/checker.md'].replace(/\n/g, '\r\n') };
	assert.deepEqual(faultsOf(soundConfig(), roleFiles), []);
});

// why: catches a const step with no name after the hash that the check passes silently
test('a const enforcer with no name after the hash is a fault naming the step', () => {
	const config = { roles: {}, steps: { sweep: { model: SONNET, effort: 'high', enforcer: 'const:scripts/x.mjs' } } };
	const files = { 'scripts/x.mjs': `const DEFAULT_MODEL = '${SONNET}';\n` };
	assertFault(faultsOf(config, files), 'sweep');
});

// why: catches a step written as a bare string that the check reads as a table row
test('a step that is a string and not an object is a fault naming the step', () => {
	const config = { roles: {}, steps: { bad: 'claude-sonnet-5-5' } };
	assertFault(faultsOf(config, {}), 'bad', 'not an object');
});

// why: catches an unknown CLI command that exits 0 and reads as a clean check
test('the CLI exits 2 on an unknown command', () => {
	const run = spawnSync(process.execPath, [MODULE, 'nope'], { encoding: 'utf8' });
	assert.equal(run.status, 2, run.stderr);
});

// why: catches a const check fooled by a commented-out line that holds the table's model
test('a const line inside a block comment does not satisfy a top-level line that holds another model', () => {
	const files = { 'scripts/approve.mjs': `/*\nconst DEFAULT_MODEL = '${SONNET}';\n*/\nconst DEFAULT_MODEL = '${HAIKU}';\n` };
	assertFault(faultsOf(sweepConfig(SONNET), files), 'sweep', 'DEFAULT_MODEL');
});

// why: catches a const check fooled by a line inside a template literal that holds the table's model
test('a const line inside a template literal does not satisfy a top-level line that holds another model', () => {
	const text = 'const HELP = `\nconst DEFAULT_MODEL = \'' + SONNET + '\';\n`;\nconst DEFAULT_MODEL = \'' + HAIKU + '\';\n';
	assertFault(faultsOf(sweepConfig(SONNET), { 'scripts/approve.mjs': text }), 'sweep', 'DEFAULT_MODEL');
});

// why: catches a const named twice at top level that the check reads as one sound definition
test('two top-level definitions of the same constant are a fault naming it', () => {
	const files = { 'scripts/approve.mjs': `const DEFAULT_MODEL = '${SONNET}';\nconst DEFAULT_MODEL = '${SONNET}';\n` };
	assertFault(faultsOf(sweepConfig(SONNET), files), 'sweep', 'DEFAULT_MODEL');
});

// why: catches a role file whose only model line is indented under another key and still reads as the top-level model
test('an indented model line under another key does not count as the frontmatter model', () => {
	const files = soundFiles();
	files['user/agents/builder.md'] = `---\nname: builder\neffort: high\ntools: Read, Grep, Glob\n  model: ${SONNET}\n---\n\nRole body.\n`;
	assertFault(faultsOf(soundConfig(), files), 'builder', 'user/agents/builder.md');
});

// why: catches a role file with two top-level model keys that the check reads as one value
test('a duplicate top-level model key in a role file is a fault naming the file', () => {
	const files = soundFiles();
	files['user/agents/builder.md'] = `---\nname: builder\nmodel: ${SONNET}\nmodel: ${SONNET}\neffort: high\ntools: Read, Grep, Glob\n---\n\nRole body.\n`;
	assertFault(faultsOf(soundConfig(), files), 'user/agents/builder.md', 'model');
});

// why: guards rule:agent-role-table (settings takes no argument, so settings:x is a fault naming the step)
test('a settings enforcer with an argument is a fault naming the step', () => {
	const config = { roles: {}, steps: { gate: { model: OPUS, effort: 'high', enforcer: 'settings:x' } } };
	assertFault(faultsOf(config, {}), 'gate', 'settings');
});

// why: guards rule:agent-role-table (lead takes no argument, so lead:foo is a fault naming the step)
test('a lead enforcer with an argument is a fault naming the step', () => {
	const config = { roles: {}, steps: { gate: { model: OPUS, effort: 'high', enforcer: 'lead:foo' } } };
	assertFault(faultsOf(config, {}), 'gate', 'lead');
});

// why: catches a script step whose named file is gone while its table row stays and passes
test('a script enforcer whose file does not exist is a fault naming the path', () => {
	const config = { roles: {}, steps: { run: { model: 'none', effort: '-', enforcer: 'script:scripts/missing.mjs' } } };
	assertFault(faultsOf(config, {}), 'run', 'scripts/missing.mjs');
});

// why: guards rule:agent-role-table (a script step whose file is present raises no fault from its enforcer)
test('a script enforcer whose file exists gives no fault', () => {
	const config = { roles: {}, steps: { run: { model: 'none', effort: '-', enforcer: 'script:scripts/present.mjs' } } };
	assert.deepEqual(faultsOf(config, { 'scripts/present.mjs': 'export {};\n' }), []);
});

// why: catches a misspelled step key such as Floor that the check ignores and passes as no floor
test('an unknown step key such as Floor is a fault naming the step and the key', () => {
	const config = { roles: {}, steps: { gate: { model: OPUS, effort: 'high', enforcer: 'lead', Floor: OPUS } } };
	assertFault(faultsOf(config, {}), 'gate', 'Floor');
});

// why: guards rule:agent-role-table (a step that uses only the six allowed keys raises no key fault)
test('a step using only the six allowed keys raises no key fault', () => {
	const config = { roles: {}, steps: { tester: { model: HAIKU, effort: 'medium', enforcer: 'lead', floor: HAIKU, stepUp: SONNET, neverDrop: true } } };
	assert.deepEqual(faultsOf(config, {}), []);
});

// why: catches a generation-3 opus that meets a generation-5-5 floor because both rank as opus
test('claude-opus-3 is a fault under a claude-opus-5-5 floor', () => {
	const config = { roles: {}, steps: { gate: { model: 'claude-opus-3', effort: 'high', enforcer: 'lead', floor: OPUS } } };
	assertFault(faultsOf(config, {}), 'gate', 'never-drop');
});

// why: guards rule:agent-role-table (claude-opus-5-5 meets a claude-opus-5-5 floor, so the family and generation check passes it)
test('claude-opus-5-5 meets a claude-opus-5-5 floor', () => {
	const config = { roles: {}, steps: { gate: { model: OPUS, effort: 'high', enforcer: 'lead', floor: OPUS } } };
	assert.deepEqual(faultsOf(config, {}), []);
});

// why: catches a generation read as a whole string so claude-opus-5-4 passes a claude-opus-5-5 floor
test('claude-opus-5-4 is a fault under a claude-opus-5-5 floor', () => {
	const config = { roles: {}, steps: { gate: { model: 'claude-opus-5-4', effort: 'high', enforcer: 'lead', floor: OPUS } } };
	assertFault(faultsOf(config, {}), 'gate', 'never-drop');
});

// why: guards rule:agent-role-table (a never-drop flag on a model step with no floor is a fault naming the step)
test('neverDrop on a model step with no floor is a fault naming the step', () => {
	const config = { roles: {}, steps: { gate: { model: OPUS, effort: 'high', enforcer: 'lead', neverDrop: true } } };
	assertFault(faultsOf(config, {}), 'gate', 'never-drop');
});

// why: guards rule:agent-role-table (neverDrop with a floor on a model step raises no fault)
test('neverDrop on a model step that has a floor gives no fault', () => {
	const config = { roles: {}, steps: { gate: { model: OPUS, effort: 'high', enforcer: 'lead', floor: OPUS, neverDrop: true } } };
	assert.deepEqual(faultsOf(config, {}), []);
});

// why: guards rule:agent-role-table (a script step may carry neverDrop with no floor and raise no fault)
test('neverDrop on a script step with no floor gives no fault', () => {
	const config = { roles: {}, steps: { step6: { model: 'none', effort: '-', enforcer: 'script:scripts/release-verify.mjs', neverDrop: true } } };
	assert.deepEqual(faultsOf(config, { 'scripts/release-verify.mjs': 'export {};\n' }), []);
});

// why: guards rule:agent-role-table (a role file tools line that differs from config.roles tools is a fault naming the role and the key)
test('a role file tools line that differs from config.roles tools is a fault naming the role and the key', () => {
	assertFault(builderAccess({ tools: ['Read', 'Edit', 'Write'] }, ['tools: Read, Grep, Glob']), 'builder', 'tools');
});

// why: guards rule:agent-role-table (a role file tools line that matches config.roles tools raises no fault)
test('a role file tools line that matches config.roles tools gives no fault', () => {
	assert.deepEqual(builderAccess({ tools: ['Read', 'Edit'] }, ['tools: Read, Edit']), []);
});

// why: guards rule:agent-role-table (a denied list with no disallowedTools line in the role file is a fault naming the role)
test('a config denied list with no disallowedTools line is a fault naming the role and the key', () => {
	assertFaultLike(builderAccess({ denied: ['WebFetch', 'Agent'] }, ['tools: Read, Grep, Glob']), 'builder', /denied|disallowed/);
});

// why: guards rule:agent-role-table (a disallowedTools line that matches config.roles denied raises no fault)
test('a disallowedTools line that matches config.roles denied gives no fault', () => {
	assert.deepEqual(builderAccess({ denied: ['WebFetch', 'Agent'] }, ['disallowedTools: WebFetch, Agent']), []);
});

// why: guards rule:agent-role-table (an empty denied list with a disallowedTools line in the role file is a fault naming the role)
test('an empty config denied list with a disallowedTools line is a fault naming the role and the key', () => {
	assertFaultLike(builderAccess({ denied: [] }, ['disallowedTools: Agent']), 'builder', /denied|disallowed/);
});

// why: guards rule:agent-role-table (an empty denied list with no disallowedTools line raises no fault)
test('an empty config denied list with no disallowedTools line gives no fault', () => {
	assert.deepEqual(builderAccess({ denied: [] }, []), []);
});

// why: guards rule:agent-role-table (a non-empty rules list with no skills line in the role file is a fault naming the role)
test('a config rules list with no skills line is a fault naming the role and the key', () => {
	assertFaultLike(builderAccess({ rules: ['edit-discipline'] }, []), 'builder', /rules|skills/);
});

// why: guards rule:agent-role-table (a skills line naming the role's rules skill raises no fault)
test('a config rules list with skills builder-rules gives no fault', () => {
	assert.deepEqual(builderAccess({ rules: ['edit-discipline'] }, ['skills: builder-rules']), []);
});

// why: guards rule:agent-role-table (an empty rules list with a skills line in the role file is a fault naming the role)
test('an empty config rules list with a skills line is a fault naming the role and the key', () => {
	assertFaultLike(builderAccess({ rules: [] }, ['skills: builder-rules']), 'builder', /rules|skills/);
});

// why: guards rule:agent-role-table (an empty rules list with no skills line raises no fault)
test('an empty config rules list with no skills line gives no fault', () => {
	assert.deepEqual(builderAccess({ rules: [] }, []), []);
});

// The access each original role held in the removed markdown role table (rules/agent-teams.md), now in kit.config.json roles.
const TABLE_ROLES = {
	builder: { tools: ['Read', 'Edit', 'Write', 'Grep', 'Glob', 'Bash', 'PowerShell'], denied: ['WebFetch', 'WebSearch', 'Agent', 'Workflow'], rules: ['test-integrity', 'test-value'] },
	checker: { tools: ['Read', 'Grep', 'Glob', 'Bash', 'PowerShell'], denied: ['Edit', 'Write', 'WebFetch', 'WebSearch', 'Agent', 'Workflow'], rules: ['test-integrity', 'test-value', 'anti-hallucination'] },
	scanner: { tools: ['Read', 'Grep', 'Glob'], denied: ['Agent', 'Workflow'], rules: [] },
	reviewer: { tools: ['Read', 'Grep', 'Glob', 'Bash', 'PowerShell', 'WebFetch', 'WebSearch'], denied: ['Edit', 'Write', 'Agent', 'Workflow'], rules: ['anti-hallucination'] },
	orchestrator: { tools: ['Agent', 'SendMessage', 'ToolSearch', 'Read', 'Edit', 'Write', 'Grep', 'Glob', 'Bash', 'PowerShell', 'WebSearch', 'WebFetch'], denied: ['Workflow'], rules: [] },
};
// The access the new roles must hold, as this unit's spec names it.
const NEW_ROLES = {
	tester: { tools: ['Read', 'Edit', 'Write', 'Grep', 'Glob', 'Bash', 'PowerShell'], denied: ['WebFetch', 'WebSearch', 'Agent', 'Workflow'], rules: ['test-integrity', 'test-value'] },
	'test-reviewer': { tools: ['Read', 'Grep', 'Glob'], denied: ['Agent', 'Workflow'], rules: ['test-integrity', 'test-value'] },
	researcher: { tools: ['Read', 'Grep', 'Glob'], denied: ['Agent', 'Workflow'], rules: ['anti-hallucination'] },
	drafter: { tools: ['Read', 'Grep', 'Glob'], denied: ['Agent', 'Workflow'], rules: [] },
	writer: { tools: ['Read', 'Grep', 'Glob', 'Write'], denied: ['Agent', 'Workflow'], rules: [] },
};
const realRoles = () => JSON.parse(fs.readFileSync(path.join(REAL_DIR, 'kit.config.json'), 'utf8')).roles;
const accessOf = (role) => ({ tools: role.tools, denied: role.denied, rules: role.rules });

// why: guards rule:agent-role-table (a role in config.roles with no tools, denied or rules list cannot be checked against its file)
test('every real config role carries tools, denied and rules lists, and the real table gives no fault', () => {
	const roles = realRoles();
	const lists = Object.fromEntries(Object.entries(roles).map(([n, r]) => [n, [Array.isArray(r.tools), Array.isArray(r.denied), Array.isArray(r.rules)]]));
	assert.deepEqual(lists, Object.fromEntries(Object.keys(roles).map((n) => [n, [true, true, true]])));
	assert.deepEqual(tableFaults(JSON.parse(fs.readFileSync(path.join(REAL_DIR, 'kit.config.json'), 'utf8')), REAL_DIR), []);
});

// why: guards rule:agent-role-table (an original role's access in kit.config.json drifts from what the removed table held)
test('the five original roles hold the access the removed role table named, now in kit.config.json', () => {
	const roles = realRoles();
	assert.deepEqual(Object.fromEntries(Object.keys(TABLE_ROLES).map((n) => [n, accessOf(roles[n])])), TABLE_ROLES);
});

// why: guards rule:agent-role-table (a new role's access drifts from the spec's tools, denied and rules for it)
test('the new roles hold the access this unit names for tester, test-reviewer, researcher, drafter and writer', () => {
	const roles = realRoles();
	assert.deepEqual(Object.fromEntries(Object.keys(NEW_ROLES).map((n) => [n, accessOf(roles[n])])), NEW_ROLES);
});

// why: guards rule:agent-role-table (a const named only inside a block comment is not a definition the check may read)
test('a const named only inside a block comment is a fault, not a definition', () => {
	const files = { 'scripts/approve.mjs': `/*\nconst DEFAULT_MODEL = '${SONNET}';\n*/\nexport const OTHER = 1;\n` };
	assertFault(faultsOf(sweepConfig(SONNET), files), 'sweep', 'DEFAULT_MODEL');
});

// why: guards rule:agent-role-table (a const named only inside a template literal is not a definition the check may read)
test('a const named only inside a template literal is a fault, not a definition', () => {
	const text = 'const HELP = `\nconst DEFAULT_MODEL = \'' + SONNET + '\';\n`;\nexport const OTHER = 1;\n';
	assertFault(faultsOf(sweepConfig(SONNET), { 'scripts/approve.mjs': text }), 'sweep', 'DEFAULT_MODEL');
});

// why: guards rule:agent-role-table (a correct const with a stale definition inside a block comment passes as the real line)
test('a correct top-level const beside a stale definition inside a block comment gives no fault', () => {
	const files = { 'scripts/approve.mjs': `/*\nconst DEFAULT_MODEL = '${HAIKU}';\n*/\nconst DEFAULT_MODEL = '${SONNET}';\n` };
	assert.deepEqual(faultsOf(sweepConfig(SONNET), files), []);
});

// why: guards rule:agent-role-table (a correct const with a stale definition inside a template literal passes as the real line)
test('a correct top-level const beside a stale definition inside a template literal gives no fault', () => {
	const text = 'const HELP = `\nconst DEFAULT_MODEL = \'' + HAIKU + '\';\n`;\nconst DEFAULT_MODEL = \'' + SONNET + '\';\n';
	assert.deepEqual(faultsOf(sweepConfig(SONNET), { 'scripts/approve.mjs': text }), []);
});

// why: guards rule:agent-role-table (a matching const inside a comment does not hide a real let definition of another model)
test('a matching const inside a block comment beside a real let definition of another model is a fault', () => {
	const files = { 'scripts/approve.mjs': `/*\nconst DEFAULT_MODEL = '${SONNET}';\n*/\nlet DEFAULT_MODEL = '${HAIKU}';\n` };
	assertFault(faultsOf(sweepConfig(SONNET), files), 'sweep', 'DEFAULT_MODEL');
});

// why: guards rule:agent-role-table (a floor naming no known model family is never met, so it is a fault, not a pass)
test('a never-drop floor naming no known family is a fault naming the step', () => {
	const config = { roles: {}, steps: { gate: { model: OPUS, effort: 'high', enforcer: 'lead', floor: 'claude-sonet-5-5' } } };
	assertFault(faultsOf(config, {}), 'gate', 'never-drop');
});

// why: catches a role step whose config role has no tools, denied or rules list, which passes unchecked
test('a role step whose config role has no tools, denied or rules list is a fault naming the role and the missing key', () => {
	const config = soundConfig();
	delete config.roles.builder.tools;
	delete config.roles.builder.denied;
	delete config.roles.builder.rules;
	const faults = faultsOf(config, soundFiles());
	assertFault(faults, 'builder', 'tools');
	assertFault(faults, 'builder', 'denied');
	assertFault(faults, 'builder', 'rules');
});

// why: catches a neverDrop flag that is the string yes rather than true, which the check reads as no flag at all
test('neverDrop given as the string yes is a fault naming the step', () => {
	const config = { roles: {}, steps: { gate: { model: OPUS, effort: 'high', enforcer: 'lead', neverDrop: 'yes' } } };
	assertFault(faultsOf(config, {}), 'gate');
});

// why: guards rule:agent-role-table (a kit config that is JSON null is an unreadable config, so the CLI exits 2)
test('the CLI exits 2 when kit.config.json holds null', () => {
	const dir = kit(null, {});
	const run = spawnSync(process.execPath, [MODULE, 'check', dir], { encoding: 'utf8' });
	assert.equal(run.status, 2, run.stderr);
});

// why: catches a role file with no config.roles entry that widens access with no table row to check it against
test('a role file with no config.roles entry is a fault naming the file', () => {
	const files = { ...soundFiles(), 'user/agents/stray.md': roleFile('stray', SONNET, 'high') };
	assertFault(faultsOf(soundConfig(), files), 'user/agents/stray.md');
});

// why: catches a step or role on a model the owner has not measured, or one that is retiring, passing the table unseen
test('a step or role model not in models.measured, or in models.retiring, is a fault naming it', () => {
	// Control: with every model measured and none retiring, the sound table gives no fault.
	const measured = { ...soundConfig(), models: { measured: [OPUS, SONNET, HAIKU], retiring: [] } };
	assert.deepEqual(faultsOf(measured), []);
	// SONNET is not measured: the builder step and its role entry are both faults.
	const unmeasured = { ...soundConfig(), models: { measured: [OPUS], retiring: [] } };
	const notMeasured = faultsOf(unmeasured);
	assertFault(notMeasured, 'step builder', 'not in models.measured');
	assertFault(notMeasured, 'role builder', 'not in models.measured');
	// SONNET is measured but retiring: the same two faults, worded as retiring.
	const retiring = { ...soundConfig(), models: { measured: [OPUS, SONNET, HAIKU], retiring: [SONNET] } };
	const isRetiring = faultsOf(retiring);
	assertFault(isRetiring, 'step builder', 'retiring in models.retiring');
	assertFault(isRetiring, 'role builder', 'retiring in models.retiring');
});

// why: catches a role whose rules skill folder is missing passing the table, since the table alone does not read the skills folder
test('a role whose rules skill file is missing is a fault naming the role and the path, and a present one is not', () => {
	const config = withRole('builder', { rules: ['verify'] });
	const files = { ...soundFiles(), 'user/agents/builder.md': roleWith('builder', ['tools: Read, Grep, Glob', 'skills: builder-rules']) };
	// The table itself is sound: the role file names the rules skill its config row names.
	const dir = kit(config, files);
	assert.deepEqual(tableFaults(config, dir), []);
	const missing = skillFaults(config, dir);
	assert.ok(missing.some((f) => f.includes('role builder') && f.includes('user/skills/builder-rules/SKILL.md')), `no skill fault in ${JSON.stringify(missing)}`);
	// Control: the same role with its skill file written is not a fault.
	write(dir, 'user/skills/builder-rules/SKILL.md', '---\nname: builder-rules\n---\n\nRules body.\n');
	assert.deepEqual(skillFaults(config, dir), []);
});

// why: catches post-December measured model ids failing rank and models.measured table checks
test('rank and models.measured recognize post-December model ids and still reject unknown ones', () => {
	const postDec = [
		['claude-fable-5-2', 4],
		['gemini-pro-orchestrator', 4],
		['gemini-4-carbon', 4],
		['gemini-4-neon', 3],
		['gemini-pro-orchestrator-neon', 3],
		['gemini-4-argon', 3],
		['gemini-pro-orchestrator-argon', 3],
		['gpt-5.4', 3],
		['grok-4.6', 2],
		['gpt-5.4-mini', 2],
		['gemini-4-hydrogen', 1],
		['grok-4.7', 1],
		['gemini-3.8-flash', 1],
		['grok-4.5', 1],
		['grok-4.7-build-fast', 1],
		['codex-mini', 1],
	];
	for (const [id, want] of postDec) assert.equal(rank(id), want, id);
	assert.equal(rank('CLAUDE-FABLE-5-2'), 4);
	assert.equal(rank('unknown-model-9'), 0);
	const measured = { ...soundConfig(), models: { measured: [OPUS, SONNET, HAIKU, ...postDec.map(([id]) => id)], retiring: [] } };
	assert.deepEqual(faultsOf(measured), []);
	const bad = { ...soundConfig(), models: { measured: [OPUS, SONNET, HAIKU, 'unknown-model-9'], retiring: [] } };
	assertFault(faultsOf(bad), 'unknown-model-9', 'no known model family');
});

// why: guards rule:agent-role-table (control: the real kit's models and rules skill folders pass both checks)
test('the real kit passes the model-list and rules-skill checks', () => {
	const config = JSON.parse(fs.readFileSync(path.join(REAL_DIR, 'kit.config.json'), 'utf8'));
	assert.deepEqual(tableFaults(config, REAL_DIR), []);
	assert.deepEqual(skillFaults(config, REAL_DIR), []);
});

// why: catches kit.config.json extends models.measured with post-Dec models and sets contextLimits 110K/150K/250K/315K with calibrated false (U3 B4-5)
test('kit.config.json extends models.measured with post-Dec models and sets contextLimits 110K/150K/250K/315K with calibrated false', () => {
	const config = JSON.parse(fs.readFileSync(path.join(REAL_DIR, 'kit.config.json'), 'utf8'));
	assert.deepEqual(config.contextLimits, { worker: 110000, warm: 150000, lead: 250000, reviewerCloseout: 315000, calibrated: false });
	const POST_DEC = [
		'claude-fable-5-2', 'gemini-4-neon', 'gemini-4-argon', 'gemini-4-carbon', 'gemini-4-hydrogen', 'gemini-3.8-flash',
		'gemini-pro-orchestrator', 'gemini-pro-orchestrator-neon', 'gemini-pro-orchestrator-argon',
		'grok-4.7', 'grok-4.7-build-fast', 'grok-4.6', 'grok-4.5', 'gpt-5.4', 'gpt-5.4-mini', 'codex-mini',
	];
	assert.deepEqual(POST_DEC.filter((m) => !config.models.measured.includes(m)), [], 'models.measured lacks these post-December models');
	// The three models the kit runs on today stay measured beside them.
	assert.deepEqual([OPUS, SONNET, HAIKU].filter((m) => !config.models.measured.includes(m)), []);
});

// why: catches model-table and model-override export MODEL_CATALOG with Tier 1-4 matrix, advisoryOnly tier-4, and effort-qualified rank (U3 B4-5)
test('model-table and model-override export MODEL_CATALOG with Tier 1-4 matrix, advisoryOnly tier-4, and effort-qualified rank', async () => {
	const twinFile = path.resolve('project/.claude/model-override.mjs');
	// The twin has no CLI guard before this unit, so it is only imported in a child process, after its source shows the export.
	assert.match(fs.readFileSync(twinFile, 'utf8'), /export\s+(?:const|function)\s+MODEL_CATALOG\b/, 'model-override.mjs does not export MODEL_CATALOG');
	assert.equal(typeof modelTable.MODEL_CATALOG, 'object', 'model-table.mjs does not export MODEL_CATALOG');
	assert.ok(modelTable.MODEL_CATALOG);
	const MATRIX = {
		4: ['claude-fable-5-2', 'gemini-pro-orchestrator', 'gemini-4-carbon'],
		3: ['claude-opus-5-5', 'gemini-4-neon', 'gemini-pro-orchestrator-neon', 'gemini-4-argon', 'gemini-pro-orchestrator-argon', 'grok-4.7', 'gpt-5.4'],
		2: ['claude-sonnet-5-5', 'gemini-4-hydrogen', 'gemini-helium', 'grok-4.6', 'gpt-5.4-mini'],
		1: ['claude-haiku-5-5', 'gemini-3.8-flash', 'grok-4.5', 'grok-4.7-build-fast', 'codex-mini'],
	};
	// The catalog is read as an object keyed by model id or as a list of entries that carry their id.
	const cat = modelTable.MODEL_CATALOG;
	const entries = Array.isArray(cat) ? cat.map((e) => [e.id ?? e.model, e]) : Object.entries(cat);
	const byId = new Map(entries);
	for (const [rk, ids] of Object.entries(MATRIX)) {
		for (const id of ids) {
			const e = byId.get(id);
			assert.ok(e, `MODEL_CATALOG has no entry for ${id}`);
			assert.equal(e.rank, Number(rk), `${id} rank`);
			assert.equal(e.tier, `tier-${rk}`, `${id} tier`);
			if (rk === '4') {
				assert.equal(e.advisoryOnly, true, `${id} advisoryOnly`);
				assert.equal(e.autoAssign, false, `${id} autoAssign`);
			} else {
				assert.notEqual(e.advisoryOnly, true, `${id} must not be advisory only`);
			}
		}
	}
	assert.deepEqual(entries.filter(([, e]) => e.rank === 4 || e.tier === 'tier-4').map(([id]) => id).sort(), [...MATRIX[4]].sort(), 'only the three advisory models sit at tier-4');
	// Effort decides the seat of three models; the rest rank the same at every effort.
	assert.equal(typeof modelTable.rank, 'function');
	const CASES = [
		['claude-fable-5-2', undefined, 4], ['gemini-pro-orchestrator', 'xhigh', 4], ['gemini-4-carbon', 'high', 4],
		['grok-4.7', 'xhigh', 3], ['grok-4.7', 'medium', 2], ['grok-4.7', 'high', 2],
		['gemini-4-hydrogen', 'high', 2], ['gemini-4-hydrogen', 'xhigh', 2], ['gemini-4-hydrogen', 'low', 1],
		['claude-opus-5-5', 'high', 3], ['unknown-x', undefined, 0],
	];
	for (const [m, effort, want] of CASES) assert.equal(modelTable.rank(m, effort), want, `rank(${m}, ${effort})`);
	// The twin gives the same catalog and the same ranks.
	const { pathToFileURL } = await import('node:url');
	const code = `import * as m from ${JSON.stringify(pathToFileURL(twinFile).href)}; const cases = ${JSON.stringify(CASES.map(([m, e]) => [m, e ?? null]))}; console.log(JSON.stringify({ catalog: m.MODEL_CATALOG, ranks: cases.map(([x, e]) => m.rank(x, e === null ? undefined : e)) }));`;
	const r = spawnSync(process.execPath, ['--input-type=module', '-e', code, process.execPath], { encoding: 'utf8' });
	assert.equal(r.status, 0, r.stderr);
	const twin = JSON.parse(r.stdout);
	assert.deepEqual(twin.catalog, JSON.parse(JSON.stringify(cat)), 'the twin catalog differs');
	assert.deepEqual(twin.ranks, CASES.map((c) => c[2]), 'the twin ranks differ');
});

// why: catches resolvePool excludes tier-4 from auto-dispatch, avoids Carbon in Tiers 1-3 and grok-4.7-build-fast in Tier 1, and emits family notices (U3 B4-5)
test('resolvePool excludes tier-4 from auto-dispatch, avoids Carbon in Tiers 1-3 and grok-4.7-build-fast in Tier 1, and emits family notices', async () => {
	const twinFile = path.resolve('project/.claude/model-override.mjs');
	assert.match(fs.readFileSync(twinFile, 'utf8'), /export\s+(?:const|function)\s+resolvePool\b/, 'model-override.mjs does not export resolvePool');
	assert.equal(typeof modelTable.resolvePool, 'function', 'model-table.mjs does not export resolvePool');
	const TIER4 = ['claude-fable-5-2', 'gemini-pro-orchestrator', 'gemini-4-carbon'];
	const CLAUDE = ['claude-fable-5-2', 'claude-opus-5-5', 'claude-sonnet-5-5', 'claude-haiku-5-5'];
	const GOOGLE = ['gemini-pro-orchestrator', 'gemini-4-carbon', 'gemini-4-neon', 'gemini-pro-orchestrator-neon', 'gemini-4-argon', 'gemini-pro-orchestrator-argon', 'gemini-4-hydrogen', 'gemini-3.8-flash'];
	const XAI = ['grok-4.7', 'grok-4.7-build-fast', 'grok-4.6', 'grok-4.5'];
	const OPENAI = ['gpt-5.4', 'gpt-5.4-mini', 'codex-mini'];
	const cap = (providerInstanceId, models, enabled = true) => ({ providerInstanceId, enabled, canRunChildTask: true, models });
	const idsOf = (list) => list.map((x) => (typeof x === 'string' ? x : (x.id ?? x.model)));
	const count = (v) => (Array.isArray(v) ? v.length : v);
	const SCENARIOS = {
		four: [cap('claudeAgent', CLAUDE), cap('antigravity', GOOGLE), cap('grok', XAI), cap('codex', OPENAI)],
		three: [cap('claudeAgent', CLAUDE), cap('antigravity', GOOGLE), cap('grok', XAI)],
		two: [cap('claudeAgent', CLAUDE), cap('antigravity', GOOGLE)],
		one: [cap('claudeAgent', CLAUDE)],
		oneDisabled: [cap('claudeAgent', CLAUDE), cap('antigravity', GOOGLE, false)],
	};
	const pool = (name) => modelTable.resolvePool(SCENARIOS[name]);

	// Tier 4 is never in a seat the loop fills on its own; the lower tiers still hold the models they should.
	const full = pool('four');
	for (const t of ['tier-4', 'tier-3', 'tier-2', 'tier-1']) assert.ok(Array.isArray(full.byTier[t]), `byTier has no list for ${t}`);
	for (const t of ['tier-3', 'tier-2', 'tier-1']) {
		const ids = idsOf(full.byTier[t]);
		for (const m of TIER4) assert.ok(!ids.includes(m), `${m} sits in ${t}`);
	}
	assert.ok(idsOf(full.byTier['tier-3']).includes('claude-opus-5-5'));
	assert.ok(idsOf(full.byTier['tier-3']).includes('gemini-4-neon'));
	assert.ok(idsOf(full.byTier['tier-2']).includes('claude-sonnet-5-5'));
	assert.ok(idsOf(full.byTier['tier-1']).includes('claude-haiku-5-5'));
	for (const m of ['gemini-4-argon', 'gemini-pro-orchestrator-argon']) assert.ok(!idsOf(full.byTier['tier-2']).includes(m), `${m} sits in tier-2`);
	assert.ok(!idsOf(full.byTier['tier-1']).includes('grok-4.7-build-fast'), 'grok-4.7-build-fast sits in tier-1');

	// One family: no cross-family check and a notice. Two: cross-family, still degraded. Three or more: neither.
	const one = pool('one');
	assert.equal(count(one.activeFamilies), 1);
	assert.equal(one.crossFamilyAvailable, false);
	assert.equal(typeof one.singleFamilyNotice, 'string');
	assert.ok(one.singleFamilyNotice.length > 0, 'the single-family notice is empty');
	assert.equal(one.degradedDeliberation, true);
	const two = pool('two');
	assert.equal(count(two.activeFamilies), 2);
	assert.equal(two.crossFamilyAvailable, true);
	assert.equal(two.singleFamilyNotice, null);
	assert.equal(two.degradedDeliberation, true);
	for (const name of ['three', 'four']) {
		const p = pool(name);
		assert.equal(p.crossFamilyAvailable, true, name);
		assert.equal(p.singleFamilyNotice, null, name);
		assert.equal(p.degradedDeliberation, false, name);
	}
	assert.equal(count(pool('three').activeFamilies), 3);
	assert.equal(count(full.activeFamilies), 4);
	// A disabled provider is not an active family.
	const off = pool('oneDisabled');
	assert.equal(count(off.activeFamilies), 1);
	assert.equal(off.crossFamilyAvailable, false);

	// The twin resolves every scenario the same way.
	const { pathToFileURL } = await import('node:url');
	const code = `import * as m from ${JSON.stringify(pathToFileURL(twinFile).href)}; const scenarios = ${JSON.stringify(SCENARIOS)}; console.log(JSON.stringify(Object.fromEntries(Object.entries(scenarios).map(([k, v]) => [k, m.resolvePool(v)]))));`;
	const r = spawnSync(process.execPath, ['--input-type=module', '-e', code, process.execPath], { encoding: 'utf8' });
	assert.equal(r.status, 0, r.stderr);
	const mine = Object.fromEntries(Object.keys(SCENARIOS).map((k) => [k, JSON.parse(JSON.stringify(pool(k)))]));
	assert.deepEqual(JSON.parse(r.stdout), mine, 'the twin resolves a pool differently');
});

// why: catches modelFamilyOf maps antigravity/claude-* to anthropic, isCrossFamily checks distinct families, and normalizeEffort rejects or clamps ultracode (U3 B4-5)
test('modelFamilyOf maps antigravity/claude-* to anthropic, isCrossFamily checks distinct families, and normalizeEffort rejects or clamps ultracode', async () => {
	const twinFile = path.resolve('project/.claude/model-override.mjs');
	for (const name of ['modelFamilyOf', 'isCrossFamily', 'normalizeEffort']) {
		assert.match(fs.readFileSync(twinFile, 'utf8'), new RegExp(`export\\s+(?:const|function)\\s+${name}\\b`), `model-override.mjs does not export ${name}`);
		assert.equal(typeof modelTable[name], 'function', `model-table.mjs does not export ${name}`);
	}
	const FAMILIES = {
		'claude-fable-5-2': 'anthropic', 'claude-opus-5-5': 'anthropic', 'claude-sonnet-5-5': 'anthropic', 'claude-haiku-5-5': 'anthropic',
		'antigravity/claude-opus-5-5': 'anthropic',
		'gemini-pro-orchestrator': 'google', 'gemini-4-carbon': 'google', 'gemini-4-neon': 'google', 'gemini-4-argon': 'google', 'gemini-4-hydrogen': 'google', 'gemini-3.8-flash': 'google',
		'grok-4.7': 'xai', 'grok-4.7-build-fast': 'xai', 'grok-4.6': 'xai', 'grok-4.5': 'xai',
		'gpt-5.4': 'openai', 'gpt-5.4-mini': 'openai', 'codex-mini': 'openai',
	};
	for (const [m, family] of Object.entries(FAMILIES)) assert.equal(modelTable.modelFamilyOf(m), family, `modelFamilyOf(${m})`);
	const PAIRS = [
		['antigravity/claude-opus-5-5', 'claude-opus-5-5', false], ['claude-opus-5-5', 'gemini-4-neon', true],
		['gemini-4-neon', 'gemini-3.8-flash', false], ['gemini-4-neon', 'grok-4.7', true], ['gpt-5.4', 'claude-haiku-5-5', true],
	];
	for (const [a, b, want] of PAIRS) {
		assert.equal(modelTable.isCrossFamily(a, b), want, `isCrossFamily(${a}, ${b})`);
		assert.equal(modelTable.isCrossFamily(b, a), want, `isCrossFamily(${b}, ${a})`);
	}
	const EFFORTS = [
		['fixed', 'grok-4.7', null], ['-', 'gemini-4-neon', null], ['max', 'gemini-4-neon', 'high'], ['ultracode', 'claude-opus-5-5', 'high'], ['high', 'claude-opus-5-5', 'high'],
	];
	for (const [effort, m, want] of EFFORTS) assert.equal(modelTable.normalizeEffort(effort, m), want, `normalizeEffort(${effort}, ${m})`);
	// The twin answers every one of them the same way.
	const { pathToFileURL } = await import('node:url');
	const code = `import * as m from ${JSON.stringify(pathToFileURL(twinFile).href)}; const f = ${JSON.stringify(Object.keys(FAMILIES))}; const p = ${JSON.stringify(PAIRS.map((x) => x.slice(0, 2)))}; const e = ${JSON.stringify(EFFORTS.map((x) => x.slice(0, 2)))}; console.log(JSON.stringify({ f: f.map((x) => m.modelFamilyOf(x)), p: p.map(([a, b]) => m.isCrossFamily(a, b)), e: e.map(([x, y]) => m.normalizeEffort(x, y)) }));`;
	const r = spawnSync(process.execPath, ['--input-type=module', '-e', code, process.execPath], { encoding: 'utf8' });
	assert.equal(r.status, 0, r.stderr);
	assert.deepEqual(JSON.parse(r.stdout), { f: Object.values(FAMILIES), p: PAIRS.map((x) => x[2]), e: EFFORTS.map((x) => x[2]) });
});

// why: catches modelLineOf and meetsFloor work identically across both model-table.mjs and model-override.mjs twins (U3 B4-5)
test('modelLineOf and meetsFloor work identically across both model-table.mjs and model-override.mjs twins', async () => {
	const twinFile = path.resolve('project/.claude/model-override.mjs');
	for (const name of ['modelLineOf', 'meetsFloor']) {
		assert.match(fs.readFileSync(twinFile, 'utf8'), new RegExp(`export\\s+(?:const|function)\\s+${name}\\b`), `model-override.mjs does not export ${name}`);
	}
	assert.equal(typeof modelTable.modelLineOf, 'function', 'model-table.mjs does not export modelLineOf');
	const LINES = {
		'claude-opus-5-5': 'claude-opus', 'claude-fable-5-2': 'claude-fable', 'grok-4.7': 'grok', 'gpt-5.4': 'gpt',
		'gemini-4-neon': 'gemini-4-neon', 'gemini-3.8-flash': 'gemini-3.8-flash', 'gpt-5.4-mini': 'gpt-5.4-mini', 'grok-4.7-build-fast': 'grok-4.7-build-fast', 'codex-mini': 'codex-mini',
	};
	for (const [m, line] of Object.entries(LINES)) assert.equal(modelTable.modelLineOf(m), line, `modelLineOf(${m})`);
	const FLOORS = [
		['claude-fable-5-2', OPUS, true], [OPUS, OPUS, true], [HAIKU, SONNET, false], [OPUS, 'claude-fable-5-2', false],
		['unknown-x', HAIKU, false], [OPUS, 'unknown-x', false],
	];
	for (const [m, floor, want] of FLOORS) assert.equal(modelTable.meetsFloor(m, floor), want, `meetsFloor(${m}, ${floor})`);
	// Every model against every floor gives the same answer in both twins, so a drift in either shows.
	const MODELS = [...Object.keys(LINES), SONNET, HAIKU, 'gemini-4-carbon', 'gemini-4-hydrogen', 'grok-4.6', 'grok-4.5', 'unknown-x'];
	const FLOOR_SET = [OPUS, SONNET, HAIKU, 'claude-fable-5-2', 'gemini-4-neon', 'unknown-x'];
	const { pathToFileURL } = await import('node:url');
	const code = `import * as m from ${JSON.stringify(pathToFileURL(twinFile).href)}; const models = ${JSON.stringify(MODELS)}; const floors = ${JSON.stringify(FLOOR_SET)}; console.log(JSON.stringify({ lines: models.map((x) => m.modelLineOf(x)), floors: models.map((x) => floors.map((f) => m.meetsFloor(x, f))) }));`;
	const r = spawnSync(process.execPath, ['--input-type=module', '-e', code, process.execPath], { encoding: 'utf8' });
	assert.equal(r.status, 0, r.stderr);
	assert.deepEqual(JSON.parse(r.stdout), {
		lines: MODELS.map((x) => modelTable.modelLineOf(x)),
		floors: MODELS.map((x) => FLOOR_SET.map((f) => modelTable.meetsFloor(x, f))),
	});
});

// why: catches O4a model-table codeOnly preserves backtick markers in const-list arrays and flags sub-floor GATE_MODELS entries (U3 B4-5)
test('O4a model-table codeOnly preserves backtick markers in const-list arrays and flags sub-floor GATE_MODELS entries', () => {
	// A gate step whose model list lives in a script constant; floor opus, and every model named here is measured, so a
	// fault can only come from the list itself.
	const config = {
		models: { measured: [OPUS, SONNET, HAIKU], retiring: [] },
		roles: {},
		steps: { 'recall-gate': { model: OPUS, effort: 'fixed', enforcer: 'const-list:scripts/recall.mjs#GATE_MODELS', floor: OPUS } },
	};
	const check = (listLine) => spawnSync(process.execPath, [MODULE, 'check', kit(config, { 'scripts/recall.mjs': `// the gate models\n${listLine}\nexport const OTHER = 1;\n` })], { encoding: 'utf8' });
	// Control: a list of floor-meeting models passes.
	const ok = check("const GATE_MODELS = ['claude-opus-5-5'];");
	assert.equal(ok.status, 0, ok.stderr);
	// A sub-floor model written in backticks beside a good one is read, not blanked.
	const mixed = check("const GATE_MODELS = ['claude-opus-5-5', `claude-haiku-5-5`];");
	assert.equal(mixed.status, 1, mixed.stderr);
	assert.match(mixed.stderr, /GATE_MODELS/);
	assert.match(mixed.stderr, /claude-haiku-5-5/);
	// An unknown model that is the list's only entry, in backticks, is read too.
	const only = check('const GATE_MODELS = [`mystery-model-9`];');
	assert.equal(only.status, 1, only.stderr);
	assert.match(only.stderr, /GATE_MODELS/);
	assert.match(only.stderr, /mystery-model-9/);
});

// why: catches prices.cjs adds explicit post-Dec model rows including grok-4.7-build-fast and 5th cacheWrite1h 2.0x column across PRICE and MAX_PRICE (U3 B4-5)
test('prices.cjs adds explicit post-Dec model rows including grok-4.7-build-fast and 5th cacheWrite1h 2.0x column across PRICE and MAX_PRICE', async () => {
	const prices = (await import('node:module')).createRequire(import.meta.url)('../user/kit-hooks/prices.cjs');
	const ROWS = {
		'fable-5-2': [8, 40, 10, 0.2, 16],
		'gemini-pro-orchestrator': [4, 20, 5, 0.2, 8], 'gemini-4-carbon': [4, 20, 5, 0.2, 8], 'gemini-4-argon': [4, 20, 5, 0.2, 8],
		'gemini-4-neon': [3, 15, 3.75, 0.15, 6], 'gemini-4-hydrogen': [1.5, 7.5, 1.875, 0.075, 3], 'gemini-3.8-flash': [0.75, 3.75, 0.9375, 0.075, 1.5],
		'grok-4.7-build-fast': [4, 13.2, 5, 1.1, 8], 'grok-4.7': [2, 6, 2.5, 0.5, 4], 'grok-4.6': [2, 6, 2.5, 0.5, 4], 'grok-4.5': [2, 6, 2.5, 0.3, 4],
	};
	for (const [key, row] of Object.entries(ROWS)) assert.deepEqual(prices.PRICE[key], row, `PRICE row ${key}`);
	// Every row, the kit's own models too, carries the one-hour write rate at twice its input rate.
	for (const [key, row] of Object.entries(prices.PRICE)) {
		assert.equal(row.length, 5, `PRICE row ${key} has ${row.length} columns`);
		assert.equal(row[4], 2 * row[0], `PRICE row ${key} one-hour write rate`);
	}
	// The row an unknown model is priced at holds the dearest of each of the five columns, fable-5-2's $40 output included.
	const unknown = prices.price('totally-unknown-model');
	assert.equal(unknown.known, false);
	const col = (i) => Math.max(...Object.values(prices.PRICE).map((p) => p[i]));
	assert.deepEqual([unknown.input, unknown.output, unknown.cacheWrite, unknown.cacheRead, unknown.cacheWrite1h], [0, 1, 2, 3, 4].map(col));
	assert.equal(unknown.output, 40);
	// A model id finds its own row: the most specific key wins, so build-fast is never read as grok-4.7.
	for (const [id, key] of [['claude-fable-5-2', 'fable-5-2'], ['grok-4.7-build-fast', 'grok-4.7-build-fast'], ['grok-4.7', 'grok-4.7'], ['gemini-4-neon', 'gemini-4-neon']]) {
		const p = prices.price(id);
		assert.equal(p.known, true, id);
		assert.equal(p.key, key, id);
		assert.equal(p.cacheWrite1h, ROWS[key][4], `${id} cacheWrite1h`);
	}
});

// why: catches prices.cjs dollars bills clamped ephemeral_1h_input_tokens at 2.0x and remaining cache_creation_input_tokens at 1.25x within $0.0000 (U3 B4-5)
test('prices.cjs dollars bills clamped ephemeral_1h_input_tokens at 2.0x and remaining cache_creation_input_tokens at 1.25x within $0.0000', async () => {
	const prices = (await import('node:module')).createRequire(import.meta.url)('../user/kit-hooks/prices.cjs');
	assert.equal(prices.price(OPUS).cacheWrite1h, 8, 'prices.cjs has no one-hour write rate for opus');
	const near = (got, want, why) => assert.ok(Math.abs(got - want) < 1e-9, `${why}: got ${got}, want ${want}`);
	const split = { input_tokens: 1000, output_tokens: 500, cache_creation_input_tokens: 10000, cache_creation: { ephemeral_1h_input_tokens: 4000, ephemeral_5m_input_tokens: 6000 }, cache_read_input_tokens: 20000 };
	// Opus: input $4, output $20, 5-minute write $5 (1.25x), one-hour write $8 (2.0x), read $0.20, per million tokens.
	near(prices.dollars(split, OPUS), (1000 * 4 + 500 * 20 + 4000 * 8 + 6000 * 5 + 20000 * 0.2) / 1e6, 'opus split call');
	// Fable: $8 input, $40 output, $10 and $16 writes, $0.20 read.
	near(prices.dollars(split, 'claude-fable-5-2'), (1000 * 8 + 500 * 40 + 4000 * 16 + 6000 * 10 + 20000 * 0.2) / 1e6, 'fable split call');
	// A one-hour count above the call's whole cache write is clamped to it; a negative one is clamped to zero.
	near(prices.dollars({ cache_creation_input_tokens: 3000, cache_creation: { ephemeral_1h_input_tokens: 9000 } }, OPUS), 3000 * 8 / 1e6, 'one-hour count above the total');
	near(prices.dollars({ cache_creation_input_tokens: 3000, cache_creation: { ephemeral_1h_input_tokens: -500 } }, OPUS), 3000 * 5 / 1e6, 'negative one-hour count');
	// No breakdown: every written token is billed at the 5-minute rate, as before.
	near(prices.dollars({ cache_creation_input_tokens: 3000 }, OPUS), 3000 * 5 / 1e6, 'no cache_creation object');
	near(prices.dollars({ cache_creation_input_tokens: 3000, cache_creation: {} }, OPUS), 3000 * 5 / 1e6, 'empty cache_creation object');
	// An unknown model is billed at the dearest rate of each column, the one-hour column included.
	const u = prices.price('totally-unknown-model');
	near(prices.dollars(split, 'totally-unknown-model'), (1000 * u.input + 500 * u.output + 4000 * u.cacheWrite1h + 6000 * u.cacheWrite + 20000 * u.cacheRead) / 1e6, 'unknown model split call');
});

// why: catches repeat: resolvePool and prices.dollars run twice on identical catalog and usage inputs return identical outputs (U3 B4-5)
test('repeat: resolvePool and prices.dollars run twice on identical catalog and usage inputs return identical outputs', async () => {
	assert.equal(typeof modelTable.resolvePool, 'function', 'model-table.mjs does not export resolvePool');
	const prices = (await import('node:module')).createRequire(import.meta.url)('../user/kit-hooks/prices.cjs');
	assert.equal(prices.price(OPUS).cacheWrite1h, 8, 'prices.cjs has no one-hour write rate for opus');
	const caps = [
		{ providerInstanceId: 'claudeAgent', enabled: true, canRunChildTask: true, models: ['claude-fable-5-2', 'claude-opus-5-5', 'claude-sonnet-5-5', 'claude-haiku-5-5'] },
		{ providerInstanceId: 'antigravity', enabled: true, canRunChildTask: true, models: ['gemini-4-carbon', 'gemini-4-neon', 'gemini-4-argon', 'gemini-4-hydrogen', 'gemini-3.8-flash'] },
		{ providerInstanceId: 'grok', enabled: true, canRunChildTask: true, models: ['grok-4.7', 'grok-4.7-build-fast', 'grok-4.5'] },
	];
	const before = JSON.stringify(caps);
	const a = modelTable.resolvePool(caps);
	const b = modelTable.resolvePool(caps);
	assert.deepEqual(a, b);
	assert.equal(JSON.stringify(a), JSON.stringify(b));
	assert.equal(JSON.stringify(caps), before, 'resolvePool changed its input');
	const usage = { input_tokens: 1000, output_tokens: 500, cache_creation_input_tokens: 10000, cache_creation: { ephemeral_1h_input_tokens: 4000 }, cache_read_input_tokens: 20000 };
	for (const m of [OPUS, 'claude-fable-5-2', 'gemini-4-neon', 'grok-4.7-build-fast', 'totally-unknown-model']) {
		assert.equal(prices.dollars(usage, m), prices.dollars(usage, m), `dollars for ${m} differs between two runs`);
		assert.ok(prices.dollars(usage, m) > 0, `dollars for ${m} is not positive`);
	}
	assert.deepEqual(prices.price('totally-unknown-model'), prices.price('totally-unknown-model'));
});

// why: catches fail-closed: unknown sub-floor model in GATE_MODELS or malformed kit.config.json fails model-table check and is logged (U3 B4-5)
test('fail-closed: unknown sub-floor model in GATE_MODELS or malformed kit.config.json fails model-table check and is logged', () => {
	const config = {
		models: { measured: [OPUS, SONNET, HAIKU], retiring: [] },
		roles: {},
		steps: { 'recall-gate': { model: OPUS, effort: 'fixed', enforcer: 'const-list:scripts/recall.mjs#GATE_MODELS', floor: OPUS } },
	};
	const check = (source) => spawnSync(process.execPath, [MODULE, 'check', kit(config, { 'scripts/recall.mjs': source })], { encoding: 'utf8' });
	// Control: a sound list passes, so each refusal below is the list's own fault.
	const ok = check("const GATE_MODELS = ['claude-opus-5-5'];\n");
	assert.equal(ok.status, 0, ok.stderr);
	// A measured model below the floor, and a model no table knows, each fail the check and are named on stderr.
	const sub = check("const GATE_MODELS = ['claude-opus-5-5', 'claude-haiku-5-5'];\n");
	assert.equal(sub.status, 1, sub.stderr);
	assert.match(sub.stderr, /GATE_MODELS/);
	assert.match(sub.stderr, /claude-haiku-5-5/);
	const unknown = check("const GATE_MODELS = ['claude-opus-5-5', 'mystery-model-9'];\n");
	assert.equal(unknown.status, 1, unknown.stderr);
	assert.match(unknown.stderr, /mystery-model-9/);
	// A constant the file does not define cannot be checked, so it fails rather than passes.
	const missing = check('const OTHER_MODELS = [];\n');
	assert.equal(missing.status, 1, missing.stderr);
	assert.match(missing.stderr, /GATE_MODELS/);
	// A kit.config.json that is not JSON fails the check, and says which file it could not read.
	const dir = kitTemp.makeTemp('model-table-bad-');
	write(dir, 'kit.config.json', '{ "steps": ');
	const bad = spawnSync(process.execPath, [MODULE, 'check', dir], { encoding: 'utf8' });
	assert.notEqual(bad.status, 0, 'a malformed kit.config.json passed the check');
	assert.match(bad.stderr, /kit\.config\.json/);
});

// why: catches a negative token count in a usage block that lowers the spend a role dollar ceiling reads
test('F2.2 prices.cjs dollars never counts a negative input, output or cache-read token field as negative spend', async () => {
	const prices = (await import('node:module')).createRequire(import.meta.url)('../user/kit-hooks/prices.cjs');
	const near = (got, want, why) => assert.ok(Math.abs(got - want) < 1e-9, `${why}: got ${got}, want ${want}`);
	// Opus: input $4, output $20, cache read $0.20 per million tokens. A negative field counts as zero, never as a refund.
	near(prices.dollars({ input_tokens: -1000000, output_tokens: 1000 }, OPUS), (1000 * 20) / 1e6, 'negative input_tokens');
	near(prices.dollars({ input_tokens: 1000, output_tokens: -1000000 }, OPUS), (1000 * 4) / 1e6, 'negative output_tokens');
	near(prices.dollars({ input_tokens: 1000, cache_read_input_tokens: -5000000 }, OPUS), (1000 * 4) / 1e6, 'negative cache_read_input_tokens');
	// A role's split uses the short names; the same clamp holds there.
	near(prices.dollars({ input: -1000000, output: 1000, cacheRead: -10 }, OPUS), (1000 * 20) / 1e6, 'negative split fields');
	// All negative: nothing spent, not a credit against the ceiling.
	assert.equal(prices.dollars({ input_tokens: -1, output_tokens: -1, cache_read_input_tokens: -1 }, OPUS), 0);
	// Control: positive fields are billed as before.
	near(prices.dollars({ input_tokens: 1000, output_tokens: 1000, cache_read_input_tokens: 1000 }, OPUS), (1000 * 4 + 1000 * 20 + 1000 * 0.2) / 1e6, 'positive fields');
});

// why: catches grok-4.7 with no effort ranked senior, so it passes an opus floor it only meets at xhigh
test('F2.5 rank and meetsFloor read grok-4.7 and gemini-4-hydrogen at their effort in both twins and in the table check', async () => {
	const twinFile = path.resolve('project/.claude/model-override.mjs');
	const RANKS = [
		['grok-4.7', undefined, 1], ['grok-4.7', 'fixed', 1], ['grok-4.7', 'bogus', 1], ['grok-4.7', 'low', 1],
		['grok-4.7', 'medium', 2], ['grok-4.7', 'high', 2], ['grok-4.7', 'xhigh', 3],
		['gemini-4-hydrogen', undefined, 1], ['gemini-4-hydrogen', 'fixed', 1], ['gemini-4-hydrogen', 'low', 1],
		['gemini-4-hydrogen', 'medium', 2], ['gemini-4-hydrogen', 'high', 2], ['gemini-4-hydrogen', 'xhigh', 2],
	];
	for (const [m, effort, want] of RANKS) assert.equal(modelTable.rank(m, effort), want, `rank(${m}, ${effort})`);
	// The floor's rank is its catalog seat; the model's rank is read at the effort it runs at.
	const FLOORS = [
		['grok-4.7', OPUS, undefined, false], ['grok-4.7', OPUS, 'high', false], ['grok-4.7', OPUS, 'xhigh', true],
		['grok-4.7', SONNET, 'high', true], ['gemini-4-hydrogen', SONNET, undefined, false], ['gemini-4-hydrogen', SONNET, 'medium', true],
		[OPUS, 'grok-4.7', undefined, true], [SONNET, 'grok-4.7', undefined, false],
	];
	for (const [m, floor, effort, want] of FLOORS) assert.equal(modelTable.meetsFloor(m, floor, effort), want, `meetsFloor(${m}, ${floor}, ${effort})`);
	// The twin answers every case the same way.
	const { pathToFileURL } = await import('node:url');
	const code = `import * as m from ${JSON.stringify(pathToFileURL(twinFile).href)}; const r = ${JSON.stringify(RANKS.map(([x, e]) => [x, e ?? null]))}; const f = ${JSON.stringify(FLOORS.map(([x, fl, e]) => [x, fl, e ?? null]))}; console.log(JSON.stringify({ r: r.map(([x, e]) => m.rank(x, e === null ? undefined : e)), f: f.map(([x, fl, e]) => m.meetsFloor(x, fl, e === null ? undefined : e)) }));`;
	const r = spawnSync(process.execPath, ['--input-type=module', '-e', code, process.execPath], { encoding: 'utf8' });
	assert.equal(r.status, 0, r.stderr);
	assert.deepEqual(JSON.parse(r.stdout), { r: RANKS.map((c) => c[2]), f: FLOORS.map((c) => c[3]) });
	// The table check reads the step's own effort: grok-4.7 at high is below an opus floor, at xhigh it meets it.
	const step = (effort) => ({ roles: {}, steps: { gate: { model: 'grok-4.7', effort, enforcer: 'lead', floor: OPUS } } });
	assertFault(faultsOf(step('high'), {}), 'gate', 'never-drop floor');
	assert.deepEqual(faultsOf(step('xhigh'), {}), []);
	// The project override check reads the row's optional effort the same way.
	const proj = kitTemp.makeTemp('f25-override-');
	fs.mkdirSync(path.join(proj, '.claude'));
	fs.mkdirSync(path.join(proj, '.kit'));
	fs.copyFileSync(twinFile, path.join(proj, '.claude', 'model-override.mjs'));
	fs.writeFileSync(path.join(proj, '.claude', 'model-floors.json'), JSON.stringify({ steps: { checker: { model: OPUS, floor: OPUS } } }));
	const override = (row) => {
		fs.writeFileSync(path.join(proj, '.kit', 'models.json'), JSON.stringify({ steps: { checker: row } }));
		return spawnSync(process.execPath, ['.claude/model-override.mjs', 'check'], { cwd: proj, encoding: 'utf8' });
	};
	const noEffort = override({ model: 'grok-4.7' });
	assert.equal(noEffort.status, 1, `grok-4.7 with no effort is below an opus floor: ${noEffort.stdout}${noEffort.stderr}`);
	assert.match(noEffort.stderr, /checker/);
	assert.equal(override({ model: 'grok-4.7', effort: 'high' }).status, 1, 'grok-4.7 at high is below an opus floor');
	const xhigh = override({ model: 'grok-4.7', effort: 'xhigh' });
	assert.equal(xhigh.status, 0, `grok-4.7 at xhigh meets an opus floor: ${xhigh.stderr}`);
});

// why: catches a lookalike model id such as cheap-fable or gpt-opus ranked and grouped as a real Claude model
test('F2.6 rank and modelFamilyOf match only exact catalog ids and the anchored Claude pattern in both twins', async () => {
	assert.equal(typeof modelTable.modelFamilyOf, 'function', 'model-table.mjs must export modelFamilyOf');
	const twinFile = path.resolve('project/.claude/model-override.mjs');
	const LOOKALIKES = ['cheap-fable', 'haiku-opus-5-5', 'gpt-opus', 'x-opus', 'anthropic-opus-5-5', 'gpt-nonsense', 'claude-mystery-1', 'opus-free', 'claude-opus-5-5-x'];
	for (const m of LOOKALIKES) {
		assert.equal(modelTable.rank(m), 0, `rank(${m})`);
		assert.equal(modelTable.modelFamilyOf(m), null, `modelFamilyOf(${m})`);
		assert.equal(modelTable.meetsFloor(m, HAIKU), false, `meetsFloor(${m}, haiku)`);
	}
	// Real ids still read: a legacy Claude generation, a provider prefix, a context suffix, a date suffix, a bare family.
	const REAL = [
		['claude-opus-3', 3], ['claude-opus-5-4', 3], ['antigravity/claude-opus-5-5', 3], ['claude-opus-5-5[1m]', 3],
		['claude-sonnet-5-5-20261101', 2], ['opus', 3], ['claude-haiku-4-5', 1], ['fable', 4], ['gemini-4-neon', 3],
	];
	for (const [m, want] of REAL) {
		assert.equal(modelTable.rank(m), want, `rank(${m})`);
		assert.notEqual(modelTable.modelFamilyOf(m), null, `modelFamilyOf(${m})`);
	}
	assert.equal(modelTable.modelFamilyOf('claude-opus-5-5[1m]'), 'anthropic');
	assert.equal(modelTable.meetsFloor('claude-opus-5-4', OPUS), false, 'an older generation stays under the floor');
	assert.equal(modelTable.meetsFloor('antigravity/claude-opus-5-5', OPUS), true, 'a provider-hosted opus meets it');
	// The twin answers every id the same way.
	const ids = [...LOOKALIKES, ...REAL.map(([m]) => m)];
	const { pathToFileURL } = await import('node:url');
	const code = `import * as m from ${JSON.stringify(pathToFileURL(twinFile).href)}; const ids = ${JSON.stringify(ids)}; console.log(JSON.stringify(ids.map((x) => [m.rank(x), m.modelFamilyOf(x)])));`;
	const r = spawnSync(process.execPath, ['--input-type=module', '-e', code, process.execPath], { encoding: 'utf8' });
	assert.equal(r.status, 0, r.stderr);
	assert.deepEqual(JSON.parse(r.stdout), ids.map((x) => [modelTable.rank(x), modelTable.modelFamilyOf(x)]));
	// The real kit still passes its own table check.
	const real = spawnSync(process.execPath, [MODULE, 'check', REAL_DIR], { encoding: 'utf8' });
	assert.equal(real.status, 0, real.stderr);
});

// why: catches a model id that only contains a cheap price key, such as opus-haiku, billed at haiku rates
test('F2.7 prices.cjs price matches a normalized exact id or alias and prices any other id at the dearest row', async () => {
	const prices = (await import('node:module')).createRequire(import.meta.url)('../user/kit-hooks/prices.cjs');
	for (const id of ['claude-opus-5-5-haiku-5-5', 'my-haiku-5-5', 'haiku-5-5-x', 'cheap-grok-4.5', 'gemini-3.8-flash-pro', 'sonnet-5-5-mini', 'claude-mystery-1']) {
		const p = prices.price(id);
		assert.equal(p.known, false, `${id} is no known model`);
		assert.deepEqual([p.input, p.output, p.cacheWrite, p.cacheRead, p.cacheWrite1h], prices.MAX_PRICE, `${id} is priced at the dearest row`);
	}
	const KNOWN = [
		['claude-opus-5-5', 'opus-5-5'], ['anthropic/claude-opus-5-5[1m]', 'opus-5-5'], ['claude-haiku-5-5-20261001', 'haiku-5-5'],
		['opus', 'opus-5-5'], ['sonnet', 'sonnet-5-5'], ['haiku', 'haiku-5-5'], ['fable', 'fable-5-2'],
		['claude-opus-4-20250514', 'opus-4'], ['claude-opus-4-1', 'opus-4'], ['claude-sonnet-5', 'sonnet-5'], ['claude-opus-5-4', 'opus-5'],
		['grok-4.7-build-fast', 'grok-4.7-build-fast'], ['antigravity/gemini-4-neon', 'gemini-4-neon'],
	];
	for (const [id, key] of KNOWN) {
		const p = prices.price(id);
		assert.equal(p.known, true, `${id} is known`);
		assert.equal(p.key, key, `${id} key`);
		assert.deepEqual([p.input, p.output, p.cacheWrite, p.cacheRead, p.cacheWrite1h], prices.PRICE[key], `${id} prices`);
	}
	// A lookalike costs at least what the dearest known model costs, never the cheap row it contains.
	const usage = { input_tokens: 1000, output_tokens: 1000 };
	assert.ok(prices.dollars(usage, 'claude-opus-5-5-haiku-5-5') > prices.dollars(usage, 'claude-haiku-5-5'));
	assert.ok(prices.dollars(usage, 'claude-opus-5-5-haiku-5-5') >= prices.dollars(usage, 'claude-fable-5-2'));
});

// why: guards rule:swarm-contract (catches an OpenAI model billed at the dearest row (a 3x to 10x overbill on the call cap), or an added row that raises MAX_PRICE and loosens the fail-closed price of an unknown model (NG #61))
test('U4 prices.cjs prices gpt-5.4, gpt-5.4-mini and codex-mini at their own rows and keeps every unknown model at the unchanged dearest row', async () => {
	const prices = (await import('node:module')).createRequire(import.meta.url)('../user/kit-hooks/prices.cjs');
	const ROWS = { 'gpt-5.4': [2.5, 15, 3.125, 0.25, 5], 'gpt-5.4-mini': [0.75, 4.5, 0.9375, 0.08, 1.5], 'codex-mini': [1.5, 6, 1.875, 0.375, 3] };
	for (const [key, row] of Object.entries(ROWS)) {
		assert.deepEqual(prices.PRICE[key], row, `PRICE row ${key}`);
		for (const id of [key, `openai/${key}`, `${key}[1m]`]) {
			const p = prices.price(id);
			assert.equal(p.known, true, `${id} is known`);
			assert.equal(p.key, key, `${id} key`);
			assert.deepEqual([p.input, p.output, p.cacheWrite, p.cacheRead, p.cacheWrite1h], row, `${id} prices`);
		}
		row.forEach((v, i) => assert.ok(v <= prices.MAX_PRICE[i], `${key} column ${i} is under the dearest row`));
	}
	// The dearest row is the column maximum of the older rows: the OpenAI rows do not move it.
	assert.deepEqual(prices.MAX_PRICE, [8, 40, 10, 1.1, 16]);
	for (const id of ['gpt-5.4-pro', 'gpt-5', 'codex-mini-latest', 'my-gpt-5.4', 'gpt-5.4-mini-x', 'totally-unknown-model']) {
		const p = prices.price(id);
		assert.equal(p.known, false, `${id} is no known model`);
		assert.deepEqual([p.input, p.output, p.cacheWrite, p.cacheRead, p.cacheWrite1h], prices.MAX_PRICE, `${id} stays at the dearest row`);
	}
});

// why: catches one model spelled two ways (a Bedrock or Vertex id, a bare family name) read as two models, so a call with both is wrongly refused, or a tier-4 model hidden behind a provider spelling; and a model-table.mjs-less copy reading a table that differs from the real one
test('U4 normalizeTier4Id reads redundant spellings as one id, isTier4 strips Bedrock and Vertex marks, and the 19-model fallback matches the catalog', async () => {
	const hook = (await import('node:module')).createRequire(import.meta.url)('../user/kit-hooks/agent-model.cjs');
	assert.equal(typeof hook.normalizeTier4Id, 'function', 'agent-model.cjs exports normalizeTier4Id');
	assert.equal(typeof hook.isTier4, 'function', 'agent-model.cjs exports isTier4');
	assert.equal(typeof hook.fallbackTable, 'function', 'agent-model.cjs exports fallbackTable');
	for (const id of ['claude-opus-5-5', 'us.anthropic.claude-opus-5-5-v1:0', 'anthropic.claude-opus-5-5-20261201-v1:0', 'global.anthropic.claude-opus-5-5-v1:0', 'claude-opus-5-5@20261201', 'anthropic/claude-opus-5-5[1m]', 'arn:aws:bedrock:us-east-1:123456789012:inference-profile/us.anthropic.claude-opus-5-5-v1:0', 'opus-5-5', 'opus', ' CLAUDE-OPUS-5-5 ', 'claude' + String.fromCharCode(0x200b) + '-opus-5-5']) {
		assert.equal(hook.normalizeTier4Id(id), 'claude-opus-5-5', `${JSON.stringify(id)} is claude-opus-5-5`);
	}
	assert.notEqual(hook.normalizeTier4Id('claude-sonnet-5-5'), hook.normalizeTier4Id('claude-opus-5-5'), 'two models stay two');
	for (const id of ['claude-fable-5-2', 'fable', 'us.anthropic.claude-fable-5-2-v1:0', 'claude-fable-5-2@20261201', 'vertex/claude-fable-5-2[1m]', 'gemini-pro-orchestrator', 'gemini-4-carbon', 'models/gemini-4-carbon']) assert.equal(hook.isTier4(id), true, `${id} is tier 4`);
	for (const id of ['claude-opus-5-5', 'us.anthropic.claude-opus-5-5-v1:0', 'gemini-4-neon', 'gemini-helium', 'gpt-5.4', 'grok-4.7', 'codex-mini', 'cheap-fable-5-2', 'gpt-fable']) assert.equal(hook.isTier4(id), false, `${id} is not tier 4`);
	const fb = hook.fallbackTable();
	assert.equal(Object.keys(fb.MODEL_CATALOG).length, 20, 'the fallback holds 20 models');
	assert.deepEqual(Object.keys(fb.MODEL_CATALOG).sort(), Object.keys(modelTable.MODEL_CATALOG).sort(), 'the fallback names the catalog models');
	for (const [id, m] of Object.entries(modelTable.MODEL_CATALOG)) {
		assert.equal(fb.MODEL_CATALOG[id].rank, m.rank, `${id} rank`);
		assert.equal(fb.MODEL_CATALOG[id].family, m.family, `${id} family`);
	}
	for (const [model, effort] of [['grok-4.7', undefined], ['grok-4.7', 'medium'], ['grok-4.7', 'xhigh'], ['gemini-4-hydrogen', undefined], ['gemini-4-hydrogen', 'high'], ['opus', undefined], ['claude-haiku-4-5', undefined], ['mystery', undefined]]) {
		assert.equal(fb.rank(model, effort), rank(model, effort), `${model} at ${effort} ranks the same in the fallback`);
	}
	for (const [model, floor] of [['gpt-5.4', 'claude-opus-5-5'], ['claude-haiku-5-5', 'claude-opus-5-5'], ['codex-mini', 'claude-haiku-5-5'], ['claude-sonnet-5-5', 'gpt-5.4-mini'], ['claude-opus-4-5', 'claude-opus-5-5'], ['claude-opus-5-5', 'opus'], ['opus', 'claude-opus-5-5'], ['claude-opus-5-5', 'claude-opus-5-4']]) {
		assert.equal(fb.meetsFloor(model, floor), modelTable.meetsFloor(model, floor), `${model} against ${floor} reads the same in the fallback`);
	}
});

// why: catches the 20-model fallback drifting from model-table.mjs (a floor read at a no-effort rank instead of its catalog seat, or an effort alias such as max read differently), so a copy with no table ranks or floors a model unlike the real one (R3-F5, R6-F1)
test('U4 fallbackTable matches model-table.mjs on every model pair and effort: rank, meetsFloor and normalizeEffort', async () => {
	const hook = (await import('node:module')).createRequire(import.meta.url)('../user/kit-hooks/agent-model.cjs');
	assert.equal(typeof hook.fallbackTable, 'function', 'agent-model.cjs exports fallbackTable');
	const fb = hook.fallbackTable();
	const ids = [...Object.keys(modelTable.MODEL_CATALOG), 'opus', 'claude-sonnet-4-5', 'unknown-model'];
	const efforts = [undefined, null, '', 'low', 'medium', 'high', 'xhigh', 'max', 'ultracode', 'fixed', '-', 'none', ' XHigh ', 'bogus'];
	assert.equal(Object.keys(modelTable.MODEL_CATALOG).length, 20, 'the catalog holds 20 models');
	let pairs = 0;
	for (const e of efforts) assert.equal(fb.normalizeEffort(e), modelTable.normalizeEffort(e), `normalizeEffort(${JSON.stringify(e)})`);
	for (const m of ids) {
		for (const e of efforts) assert.equal(fb.rank(m, e), modelTable.rank(m, e), `rank(${m}, ${e})`);
		for (const f of ids) {
			for (const e of efforts) {
				pairs += 1;
				assert.equal(fb.meetsFloor(m, f, e), modelTable.meetsFloor(m, f, e), `meetsFloor(${m}, ${f}, ${e})`);
			}
		}
	}
	assert.ok(pairs >= 20 * 20 * efforts.length, `every pair at every effort was compared (${pairs})`);
});

// why: catches a Node that cannot require() an ES module (ERR_REQUIRE_ESM) leaving the gate with no table at all, so every call fails closed with a hook error instead of reading the 19-model fallback (R6-F4)
test('U4 agent-model reads the 19-model fallback when require of model-table.mjs throws ERR_REQUIRE_ESM, and still fails closed on a broken table', async () => {
	const { spawnSync: run } = await import('node:child_process');
	const hookPath = path.resolve('user/kit-hooks/agent-model.cjs');
	const script = [
		"const Module = require('node:module'); const real = Module._load;",
		"Module._load = function (req, ...rest) { if (/model-table\\.mjs$/.test(req)) { const e = new Error('require() of ES Module /x/model-table.mjs from /y/agent-model.cjs not supported.'); e.code = process.env.KIT_TEST_CODE; throw e; } return real.call(this, req, ...rest); };",
		"const m = require(process.env.KIT_TEST_HOOK);",
		"process.stdout.write(JSON.stringify([m.isTier4('claude-fable-5-2'), m.isTier4('claude-opus-5-5')]));",
	].join('\n');
	const go = (code) => run(process.execPath, ['-e', script], { encoding: 'utf8', env: { ...process.env, KIT_TEST_HOOK: hookPath, KIT_TEST_CODE: code } });
	const esm = go('ERR_REQUIRE_ESM');
	assert.equal(esm.status, 0, esm.stderr);
	assert.deepEqual(JSON.parse(esm.stdout), [true, false], 'ERR_REQUIRE_ESM reads the fallback, which ranks fable at tier 4');
	const missing = go('MODULE_NOT_FOUND');
	assert.equal(missing.status, 0, missing.stderr);
	assert.deepEqual(JSON.parse(missing.stdout), [true, false], 'MODULE_NOT_FOUND still reads the fallback');
	const broken = go('ERR_SOMETHING_ELSE');
	assert.notEqual(broken.status, 0, 'any other load error is still thrown, not read as an absent table');
});

// why: guards rule:agent-role-table and rule:swarm-contract (a create_threads call names each thread's model in threads[i].target.model and its effort in target.options, and the hook read neither; the shipped log mode logs a tier-4 thread and still allows the call; and only the lead's spawn sets the spend run, so a child with its own session id cannot wipe the run's counts)
test('K549 and C5 agent-model: create_threads is judged per thread, log mode only logs, and spendGate sets the run for the lead alone', () => {
	const AGENT_MODEL_HOOK = path.resolve('user/kit-hooks/agent-model.cjs');
	const CHECK_ALL = "const a = JSON.parse(process.env.KIT_TEST_ARGS); const m = require(a.hook); process.stdout.write(JSON.stringify(a.calls.map((c) => m.check(c))));";
	const newRepo = (tag) => {
		const dir = kitTemp.makeTemp(tag);
		assert.equal(spawnSync('git', ['init', '-q', '-b', 'main', dir], { encoding: 'utf8' }).status, 0);
		return fs.realpathSync.native(dir);
	};
	// Runs the hook's check() for each call in one child process, with the role files of cfg, and returns the answers.
	function checkAll(hook, cfg, calls) {
		const r = spawnSync(process.execPath, ['-e', CHECK_ALL], { encoding: 'utf8', env: { ...process.env, KIT_CLAUDE_HOME: cfg, CLAUDE_CONFIG_DIR: cfg, KIT_TEST_ARGS: JSON.stringify({ hook, calls }) } });
		assert.equal(r.status, 0, r.stderr);
		return JSON.parse(r.stdout);
	}
	const roleCfg = () => {
		const cfg = kitTemp.makeTemp('amodel-k549-cfg-');
		fs.mkdirSync(path.join(cfg, 'agents'));
		for (const [name, model] of [['writer', HAIKU], ['builder', HAIKU], ['reviewer', SONNET]]) fs.writeFileSync(path.join(cfg, 'agents', `${name}.md`), `---\nname: ${name}\nmodel: ${model}\n---\nrole\n`);
		return cfg;
	};
	// The hook beside a hold-mode that reads enforce, or beside the real holds.json (agent-model in log).
	function hookCopy(mode) {
		const root = kitTemp.makeTemp('amodel-k549-kit-');
		const hookDir = path.join(root, 'kit-hooks');
		fs.mkdirSync(hookDir);
		fs.copyFileSync(AGENT_MODEL_HOOK, path.join(hookDir, 'agent-model.cjs'));
		if (fs.existsSync(path.resolve('user/kit-hooks/hook-shadow-core.cjs'))) fs.copyFileSync(path.resolve('user/kit-hooks/hook-shadow-core.cjs'), path.join(hookDir, 'hook-shadow-core.cjs'));
		if (mode === 'enforce') fs.writeFileSync(path.join(hookDir, 'hold-mode.cjs'), "'use strict';\nmodule.exports = { mode() { return 'enforce'; } };\n");
		else for (const f of ['hold-mode.cjs', 'holds.json']) fs.copyFileSync(path.resolve('user/kit-hooks', f), path.join(hookDir, f));
		fs.mkdirSync(path.join(root, 'kit-tools'));
		fs.copyFileSync(path.resolve('user/kit-tools/model-table.mjs'), path.join(root, 'kit-tools', 'model-table.mjs'));
		return path.join(hookDir, 'agent-model.cjs');
	}
	const CT = 'mcp__t3-code__create_threads';
	const thread = (extra = {}) => ({ title: 't', role: 'writer', prompt: 'Role: writer\nUnit: U1\nBuild it.', ...extra });
	{
		const dir = newRepo('amodel-k549-repo-');
		const wide = String.fromCharCode(0xe9).repeat(200);
		const CASES = [
			['tier-4 model in threads[0].target.model', { threads: [thread({ target: { model: 'claude-fable-5-2' } })] }, /thread 1.*tier-4 model/],
			['tier-4 model in the second thread only', { threads: [thread({ target: { model: HAIKU } }), thread({ target: { model: 'us.anthropic.claude-fable-5-2-v1:0' } })] }, /thread 2.*tier-4 model/],
			['a thread over its role cap', { threads: [thread({ target: { model: OPUS } })] }, /thread 1.*over the role cap/],
			['a thread below its role floor, the other thread fine', { threads: [thread({ target: { model: HAIKU } }), thread({ role: 'reviewer', target: { model: HAIKU } })] }, /thread 2.*below the role floor/],
			['two threads on conflicting models', { threads: [thread({ model: HAIKU, target: { model: OPUS } })] }, /thread 1.*conflicting model fields/],
			['conflicting effort in target.options and the thread', { threads: [thread({ effort: 'high', target: { model: HAIKU, options: { effort: 'low' } } })] }, /thread 1.*conflicting effort fields/],
			['an unranked model id', { threads: [thread({ target: { model: 'totally-unknown-model' } })] }, /thread 1/],
			['a multibyte model id', { threads: [thread({ target: { model: `${wide}claude-opus-5-5` } })] }, /thread 1/],
			['threads is an object', { threads: { a: 1 } }, /malformed threads/],
			['threads is a string', { threads: 'x' }, /malformed threads/],
			['threads is null', { threads: null }, /malformed threads/],
			['threads is missing', {}, /malformed threads/],
			['a thread that is a string', { threads: ['x'] }, /malformed thread 1/],
			['a thread that is null', { threads: [thread(), null] }, /malformed thread 2/],
			['a thread that is an array', { threads: [[]] }, /malformed thread 1/],
			['tier-4 in a thread whose brief names another role', { threads: [thread({ role: '', prompt: 'Role: builder', target: { model: 'claude-fable-5-2' } })] }, /thread 1.*tier-4 model/],
			['allowed: two threads on their own models', { threads: [thread({ target: { model: HAIKU } }), thread({ target: { model: HAIKU, options: { effort: 'medium' } }, effort: 'medium' })] }, 'allow'],
			['allowed: a reviewer thread on its floor', { threads: [thread({ role: 'reviewer', target: { model: SONNET } })] }, 'allow'],
			['allowed: a plan verifier in prompt', { threads: [thread({ role: '', prompt: 'Role: plan-verifier', target: { model: 'claude-fable-5-2' } })] }, 'allow'],
			['allowed: a plan verifier in brief', { threads: [{ title: 't', brief: 'Role: plan-verifier', target: { model: 'claude-fable-5-2' } }] }, 'allow'],
			['allowed: a plan verifier in message', { threads: [{ title: 't', message: 'Role: plan-verifier', target: { model: 'claude-fable-5-2' } }] }, 'allow'],
			['allowed: a plan verifier in task', { threads: [{ title: 't', task: 'Role: plan-verifier', target: { model: 'claude-fable-5-2' } }] }, 'allow'],
			['allowed: a plan verifier in Prompt', { threads: [{ title: 't', Prompt: 'Role: plan-verifier', target: { model: 'claude-fable-5-2' } }] }, 'allow'],
		];
		const hook = hookCopy('enforce');
		const answers = checkAll(hook, roleCfg(), CASES.map(([, input]) => ({ tool_name: CT, tool_input: input, cwd: dir })));
		CASES.forEach(([label, , expected], i) => {
			const out = answers[i];
			if (expected === 'allow') { assert.equal(out, null, `${label}: allowed with 0 bytes, got ${JSON.stringify(out)}`); return; }
			const hso = out && out.hookSpecificOutput;
			assert.equal(hso && hso.permissionDecision, 'deny', `${label}: refused, got ${JSON.stringify(out)}`);
			assert.match(hso.permissionDecisionReason, expected, label);
			assert.match(hso.permissionDecisionReason, /^[\x20-\x7e]+$/, `${label}: ASCII`);
			assert.ok(Buffer.byteLength(hso.permissionDecisionReason) <= 128, `${label}: ${Buffer.byteLength(hso.permissionDecisionReason)} bytes`);
		});
		// The same list under the bare tool name and the single-underscore prefix, and as the tagged Agent call the AGY adapter makes.
		const other = checkAll(hook, roleCfg(), [
			{ tool_name: 'create_threads', tool_input: { threads: [thread({ target: { model: 'claude-fable-5-2' } })] }, cwd: dir },
			{ tool_name: 'mcp_t3-code_create_threads', tool_input: { threads: [thread({ target: { model: 'claude-fable-5-2' } })] }, cwd: dir },
			{ tool_name: 'Agent', tool_input: { prompt: 'x', threads: [thread({ target: { model: 'claude-fable-5-2' } })] }, cwd: dir },
		]);
		for (const out of other) assert.equal(out && out.hookSpecificOutput && out.hookSpecificOutput.permissionDecision, 'deny', JSON.stringify(out));
	}
	{
		const holds = JSON.parse(fs.readFileSync(path.resolve('user/kit-hooks/holds.json'), 'utf8')).holds;
		assert.equal(holds.find((h) => h.id === 'agent-model').mode, 'log', 'agent-model stays in log');
		const dir = newRepo('amodel-k549-log-repo-');
		const [out] = checkAll(hookCopy('log'), roleCfg(), [{ tool_name: CT, tool_input: { threads: [thread({ target: { model: 'claude-fable-5-2' } })] }, cwd: dir }]);
		assert.equal(out, null, 'log mode allows with 0 bytes');
		const log = path.join(dir, '.git', 'kit-agent-model.log');
		assert.ok(fs.existsSync(log), 'a row was logged');
		const rows = fs.readFileSync(log, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
		assert.ok(rows.some((r) => /tier-4/.test(r.why) && r.mode === 'log'), JSON.stringify(rows));
		assert.match(JSON.stringify(rows), /^[\x20-\x7e]+$/, 'the rows are ASCII');
	}
	{
		const dir = newRepo('amodel-c5-spend-repo-');
		const cfg = roleCfg();
		const stateFile = path.join(dir, '.git', 'kit-spend-state.json');
		const state = () => JSON.parse(fs.readFileSync(stateFile, 'utf8'));
		const spawn = (extra) => checkAll(AGENT_MODEL_HOOK, cfg, [{ tool_name: 'Agent', tool_input: { subagent_type: 'general-purpose', prompt: 'x' }, cwd: dir, ...extra }])[0];
		assert.equal(spawn({ session_id: 'lead-A' }), null);
		assert.deepEqual([state().run, state().runSpawns], ['lead-A', 1], 'the lead sets the run');
		const lead = path.join(kitTemp.makeTemp('amodel-c5-tx-'), 'lead.jsonl');
		for (const [label, extra] of [
			['agent_id', { agent_id: 'c1', session_id: 'child-B', transcript_path: lead }],
			['agentId', { agentId: 'c2', session_id: 'child-C', transcript_path: lead }],
			['an empty agent_id field', { agent_id: '', session_id: 'child-D', transcript_path: lead }],
			['a subagent transcript at depth 1', { session_id: 'child-E', transcript_path: path.join(path.dirname(lead), 'lead', 'subagents', 'agent-x.jsonl') }],
		]) {
			assert.equal(spawn(extra), null, `${label}: the spawn goes through`);
			assert.equal(state().run, 'lead-A', `${label}: the run is still the lead's`);
		}
		assert.equal(state().runSpawns, 5, 'the four child spawns are counted on the lead run');
		// A new lead session starts the counts again, as before.
		assert.equal(spawn({ session_id: 'lead-Z' }), null);
		assert.deepEqual([state().run, state().runSpawns], ['lead-Z', 1]);
	}
});

// why: guards rule:agent-role-table (G4: Explore keeps its 6 KB CLAUDE.md out of its context with omitClaudeMd, adds no hooks, and stays on haiku)
test('C5 Explore.md sets omitClaudeMd: true, carries no hooks: block, and keeps model claude-haiku-5-5', () => {
	const text = fs.readFileSync(path.resolve('project/.claude/agents/Explore.md'), 'utf8').replace(/\r\n/g, '\n');
	const front = /^---\n([\s\S]*?)\n---\n/.exec(text);
	assert.ok(front, 'Explore.md has frontmatter');
	assert.match(front[1], /^omitClaudeMd: true$/m);
	assert.doesNotMatch(front[1], /^hooks:/m);
	assert.match(front[1], /^model: claude-haiku-5-5$/m);
	assert.match(front[1], /^name: Explore$/m);
});


// why: guards rule:agent-role-table - catches a create_threads call whose top-level model or effort the thread's own silently overwrites (so a decoy top slot hides the real one), a create_threads of n threads counted as one spawn, and a lead spawn handed in-process with agent id keys set to undefined read as a child that never sets the spend run (sweep R2-F6, R2-F8)
test('R2-F6 and R2-F8 agent-model: a top-level vs per-thread conflict is refused, create_threads counts every thread, and undefined id keys are a lead', () => {
	const AGENT_MODEL_HOOK = path.resolve('user/kit-hooks/agent-model.cjs');
	// Each call runs in one child process; a call marked _undefIds gets own agent_id and agentId keys set to undefined, which JSON cannot carry.
	const CHECK_ALL = "const a = JSON.parse(process.env.KIT_TEST_ARGS); const m = require(a.hook); process.stdout.write(JSON.stringify(a.calls.map((c) => { if (c._undefIds) { delete c._undefIds; c.agent_id = undefined; c.agentId = undefined; } return m.check(c); })));";
	const newRepo = (tag) => {
		const dir = kitTemp.makeTemp(tag);
		assert.equal(spawnSync('git', ['init', '-q', '-b', 'main', dir], { encoding: 'utf8' }).status, 0);
		return fs.realpathSync.native(dir);
	};
	function checkAll(hook, cfg, calls) {
		const r = spawnSync(process.execPath, ['-e', CHECK_ALL], { encoding: 'utf8', env: { ...process.env, KIT_CLAUDE_HOME: cfg, CLAUDE_CONFIG_DIR: cfg, KIT_TEST_ARGS: JSON.stringify({ hook, calls }) } });
		assert.equal(r.status, 0, r.stderr);
		return JSON.parse(r.stdout);
	}
	const roleCfg = () => {
		const cfg = kitTemp.makeTemp('amodel-r2-cfg-');
		fs.mkdirSync(path.join(cfg, 'agents'));
		for (const [name, model] of [['writer', HAIKU], ['reviewer', SONNET]]) fs.writeFileSync(path.join(cfg, 'agents', `${name}.md`), `---\nname: ${name}\nmodel: ${model}\n---\nrole\n`);
		return cfg;
	};
	function enforcedHook() {
		const root = kitTemp.makeTemp('amodel-r2-kit-');
		const hookDir = path.join(root, 'kit-hooks');
		fs.mkdirSync(hookDir);
		fs.copyFileSync(AGENT_MODEL_HOOK, path.join(hookDir, 'agent-model.cjs'));
		if (fs.existsSync(path.resolve('user/kit-hooks/hook-shadow-core.cjs'))) fs.copyFileSync(path.resolve('user/kit-hooks/hook-shadow-core.cjs'), path.join(hookDir, 'hook-shadow-core.cjs'));
		fs.writeFileSync(path.join(hookDir, 'hold-mode.cjs'), "'use strict';\nmodule.exports = { mode() { return 'enforce'; } };\n");
		fs.mkdirSync(path.join(root, 'kit-tools'));
		fs.copyFileSync(path.resolve('user/kit-tools/model-table.mjs'), path.join(root, 'kit-tools', 'model-table.mjs'));
		return path.join(hookDir, 'agent-model.cjs');
	}
	const CT = 'mcp__t3-code__create_threads';
	const thread = (extra = {}) => ({ title: 't', role: 'writer', prompt: 'Role: writer\nUnit: U1\nBuild it.', ...extra });
	{
		const dir = newRepo('amodel-r2-conf-');
		const CASES = [
			['a top target.model under a thread target.model', { target: { model: SONNET }, threads: [thread({ target: { model: HAIKU } })] }, /thread 1.*conflicting model fields/],
			['a top model under a thread model', { model: SONNET, threads: [thread({ model: HAIKU })] }, /thread 1.*conflicting model fields/],
			['a top effort under a thread effort', { target: { model: HAIKU, options: { effort: 'high' } }, threads: [thread({ target: { model: HAIKU, options: { effort: 'low' } } })] }, /thread 1.*conflicting effort fields/],
			['the second thread only', { effort: 'high', threads: [thread({ target: { model: HAIKU } }), thread({ effort: 'low', target: { model: HAIKU } })] }, /thread 2.*conflicting effort fields/],
			['allowed: the same model at the top and in the thread', { target: { model: HAIKU }, threads: [thread({ target: { model: HAIKU } })] }, 'allow'],
			['allowed: a top model and a thread with none', { target: { model: HAIKU }, threads: [thread()] }, 'allow'],
			['allowed: the same effort at the top and in the thread', { effort: 'medium', threads: [thread({ effort: 'medium', target: { model: HAIKU } })] }, 'allow'],
		];
		const answers = checkAll(enforcedHook(), roleCfg(), CASES.map(([, input]) => ({ tool_name: CT, tool_input: input, cwd: dir })));
		const faults = [];
		CASES.forEach(([label, , expected], i) => {
			const out = answers[i];
			if (expected === 'allow') { if (out !== null) faults.push(`${label}: ${JSON.stringify(out)}`); return; }
			const hso = out && out.hookSpecificOutput;
			if (!hso || hso.permissionDecision !== 'deny' || !expected.test(hso.permissionDecisionReason)) faults.push(`${label}: ${JSON.stringify(out)}`);
			else if (Buffer.byteLength(hso.permissionDecisionReason) > 128 || !/^[\x20-\x7e]+$/.test(hso.permissionDecisionReason)) faults.push(`${label}: words not ASCII or over 128 bytes`);
		});
		assert.deepEqual(faults, []);
	}
	{
		const dir = newRepo('amodel-r2-count-');
		const cfg = roleCfg();
		const state = () => JSON.parse(fs.readFileSync(path.join(dir, '.git', 'kit-spend-state.json'), 'utf8'));
		const [first] = checkAll(AGENT_MODEL_HOOK, cfg, [{ tool_name: CT, tool_input: { threads: [thread(), thread(), thread()] }, cwd: dir, session_id: 'lead-T' }]);
		assert.equal(first, null, JSON.stringify(first));
		assert.deepEqual([state().run, state().runSpawns], ['lead-T', 3], 'three threads are three spawns');
		const [plain] = checkAll(AGENT_MODEL_HOOK, cfg, [{ tool_name: 'Agent', tool_input: { subagent_type: 'general-purpose', prompt: 'x' }, cwd: dir, session_id: 'lead-T' }]);
		assert.equal(plain, null);
		assert.equal(state().runSpawns, 4, 'control: an ordinary spawn counts one');
	}
	{
		const dir = newRepo('amodel-r2-lead-');
		const cfg = roleCfg();
		const state = () => JSON.parse(fs.readFileSync(path.join(dir, '.git', 'kit-spend-state.json'), 'utf8'));
		const spawn = (extra) => checkAll(AGENT_MODEL_HOOK, cfg, [{ tool_name: 'Agent', tool_input: { subagent_type: 'general-purpose', prompt: 'x' }, cwd: dir, ...extra }])[0];
		assert.equal(spawn({ session_id: 'lead-A' }), null);
		assert.equal(state().run, 'lead-A');
		assert.equal(spawn({ session_id: 'lead-B', _undefIds: true }), null);
		assert.equal(state().run, 'lead-B', 'own id keys set to undefined are a lead, which sets the run');
		assert.equal(spawn({ session_id: 'child-C', agent_id: '' }), null);
		assert.equal(state().run, 'lead-B', 'control: an empty agent_id is still a child');
	}
});

// why: catches #53 T0..T3 tier routing dropping any T2/T3 task below high, bypassing RULER on Stage-2 low, or allowing grok-4.7/gemini-4-hydrogen at low
test('#53 T0..T3 tier routing keeps 9/9 T2/T3 at high, gates Stage-2 low on RULER, and blocks grok-4.7/hydrogen at low', () => {
	assert.ok(modelTable.THINKING_TIERS && typeof modelTable.THINKING_TIERS === 'object', 'model-table.mjs must export THINKING_TIERS');
	assert.equal(typeof modelTable.routeThinkingTier, 'function', 'model-table.mjs must export routeThinkingTier');
	for (const t of ['T0', 'T1', 'T2', 'T3']) {
		assert.ok(Object.hasOwn(modelTable.THINKING_TIERS, t), `THINKING_TIERS missing ${t}`);
	}

	// All 9/9 T2 (5) and T3 (4) tasks must stay at high even under Stage-2 with rulerApproved.
	const t2t3Cases = [
		['T2', 'arch-design'], ['T2', 'api-contract'], ['T2', 'migration'], ['T2', 'concurrency'], ['T2', 'perf-plan'],
		['T3', 'security-audit'], ['T3', 'adversarial-review'], ['T3', 'gate-lock'], ['T3', 'root-cause'],
	];
	let highCount = 0;
	for (const [tier, task] of t2t3Cases) {
		const res = modelTable.routeThinkingTier({ tier, task, model: OPUS, floor: OPUS, stage: 'stage2', rulerApproved: true });
		assert.equal(res.allowed, true, `${tier}/${task} must be allowed`);
		assert.equal(res.effort, 'high', `${tier}/${task} must stay high, never dropped`);
		highCount++;
	}
	assert.equal(highCount, 9);

	// Stage-2 low drop for T0/T1 requires RULER approval; without it, stays at medium (or requiresRuler: true).
	const unapproved = modelTable.routeThinkingTier({ tier: 'T1', model: SONNET, floor: SONNET, stage: 'stage2', rulerApproved: false });
	assert.notEqual(unapproved.effort, 'low', 'un-RULER-gated Stage-2 T1 must not drop to low');
	assert.equal(unapproved.requiresRuler, true, 'Stage-2 drop must report requiresRuler: true');
	const approved = modelTable.routeThinkingTier({ tier: 'T0', model: HAIKU, floor: HAIKU, stage: 'stage2', rulerApproved: true });
	assert.equal(approved.allowed, true);
	assert.equal(approved.effort, 'low', 'RULER-approved Stage-2 T0 on haiku may route to low');

	// Floor guard via meetsFloor: grok-4.7 and gemini-4-hydrogen at low are blocked when floor requires higher rank.
	assert.equal(modelTable.meetsFloor('grok-4.7', OPUS, 'low'), false);
	assert.equal(modelTable.meetsFloor('gemini-4-hydrogen', SONNET, 'low'), false);
	const grokLow = modelTable.routeThinkingTier({ tier: 'T0', model: 'grok-4.7', floor: OPUS, stage: 'stage2', rulerApproved: true });
	assert.equal(grokLow.allowed, false, 'grok-4.7 @low below senior floor must be blocked');
	const hydroLow = modelTable.routeThinkingTier({ tier: 'T0', model: 'gemini-4-hydrogen', floor: SONNET, stage: 'stage2', rulerApproved: true });
	assert.equal(hydroLow.allowed, false, 'gemini-4-hydrogen @low below step-up floor must be blocked');
});

// why: guards rule:kit-standards (base-compat exports STEP_KEYS, normalizeEffort, rank, canonEffort, effortFaults, canonicalModelId, and H21)
test('G3-21 base-compat exports and H21 pins stay intact alongside T0..T3 tier routing', () => {
	assert.equal(typeof modelTable.routeThinkingTier, 'function', 'model-table.mjs must export routeThinkingTier');
	assert.equal(modelTable.normalizeEffort('max'), 'high', 'H21: normalizeEffort folds max to high');
	assert.equal(modelTable.normalizeEffort('ultracode'), 'high', 'H21: normalizeEffort folds ultracode to high');
	assert.equal(modelTable.canonEffort('ultracode'), 'max', 'canonEffort preserves ultracode as max');
	assert.equal(modelTable.rank('grok-4.7', 'xhigh'), 3);
	assert.equal(modelTable.rank('grok-4.7', 'low'), 1);
	assert.equal(modelTable.rank('gemini-4-hydrogen', 'medium'), 2);
	assert.equal(modelTable.rank('gemini-4-hydrogen', 'low'), 1);
	assert.equal(modelTable.canonicalModelId('antigravity/claude-opus-5-5-20260101[1m]'), OPUS);
	assert.deepEqual(modelTable.effortFaults({}), []);
	const badKey = soundConfig();
	badKey.steps.builder.extraKey = 'bad';
	assert.ok(tableFaults(badKey, kit(badKey, soundFiles())).some((f) => /extraKey/.test(f)), 'STEP_KEYS still rejects unknown step keys');
});

// why: catches EVT-0527 gemini-helium Tier-2 offload, CAPABILITY_TIERS parity, prices.cjs row, or exemptions drifting (NG #297, #300, #188, #302)
test('U2 registers antigravity/gemini-helium as Tier-2 offload, exports CAPABILITY_TIERS parity, prices.cjs row, and enforces exemptions', async () => {
	const twinFile = path.resolve('project/.claude/model-override.mjs');
	const { pathToFileURL } = await import('node:url');
	const prices = (await import('node:module')).createRequire(import.meta.url)('../user/kit-hooks/prices.cjs');
	const hook = (await import('node:module')).createRequire(import.meta.url)('../user/kit-hooks/agent-model.cjs');
	const config = JSON.parse(fs.readFileSync(path.join(REAL_DIR, 'kit.config.json'), 'utf8'));

	// MODEL_CATALOG registers gemini-helium as rank-2 google tier-2 offload (20 models total).
	assert.equal(Object.keys(modelTable.MODEL_CATALOG).length, 20);
	assert.deepEqual(modelTable.MODEL_CATALOG['gemini-helium'], {
		id: 'gemini-helium',
		family: 'google',
		rank: 2,
		tier: 'tier-2',
		advisoryOnly: false,
		autoAssign: true,
		modalities: { vision: true, video: true },
	});
	assert.equal(modelTable.canonicalModelId('antigravity/gemini-helium'), 'gemini-helium');
	assert.equal(modelTable.rank('antigravity/gemini-helium', 'medium'), 2);
	assert.equal(modelTable.meetsFloor('antigravity/gemini-helium', SONNET, 'medium'), true);
	assert.equal(modelTable.meetsFloor('antigravity/gemini-helium', OPUS, 'high'), false);

	// Central Capability-Tier Routing map on both model-table.mjs and twin model-override.mjs.
	assert.equal(typeof modelTable.CAPABILITY_TIERS, 'object');
	assert.equal(typeof modelTable.resolveCapabilityTier, 'function');
	assert.equal(modelTable.resolveCapabilityTier('fast').default, HAIKU);
	assert.equal(modelTable.resolveCapabilityTier('fast').postAnchor, SONNET);
	assert.ok(modelTable.resolveCapabilityTier('fast').offload.includes('gemini-helium'));
	assert.equal(modelTable.resolveCapabilityTier('fast').recallHold, 'HOLD [A]');
	assert.equal(modelTable.resolveCapabilityTier('balanced').default, 'gemini-4-neon');
	assert.equal(modelTable.resolveCapabilityTier('deep').default, OPUS);
	assert.equal(modelTable.resolveCapabilityTier('deep').tier0, true);
	assert.equal(modelTable.resolveCapabilityTier('breakthrough').default, 'claude-fable-5-2');
	assert.equal(modelTable.resolveCapabilityTier('breakthrough').advisoryOnly, true);
	assert.equal(modelTable.resolveCapabilityTier('nonexistent'), null);

	assert.match(fs.readFileSync(twinFile, 'utf8'), /export\s+const\s+CAPABILITY_TIERS\b/);
	const twinOut = spawnSync(process.execPath, ['--input-type=module', '-e', `import * as m from ${JSON.stringify(pathToFileURL(twinFile).href)}; console.log(JSON.stringify({ tiers: m.CAPABILITY_TIERS, count: Object.keys(m.MODEL_CATALOG).length }));`], { encoding: 'utf8' });
	assert.equal(twinOut.status, 0, twinOut.stderr);
	const twin = JSON.parse(twinOut.stdout);
	assert.equal(twin.count, 20);
	assert.deepEqual(twin.tiers, modelTable.CAPABILITY_TIERS);

	// prices.cjs row for gemini-helium stays <= MAX_PRICE [8, 40, 10, 1.1, 16].
	assert.deepEqual(prices.PRICE['gemini-helium'], [2, 10, 2.5, 0.1, 4]);
	const p = prices.price('antigravity/gemini-helium');
	assert.equal(p.known, true);
	assert.equal(p.key, 'gemini-helium');
	assert.deepEqual(prices.MAX_PRICE, [8, 40, 10, 1.1, 16]);

	// agent-model.cjs RANK1_STEPUP and Tier-0/security/hostile/recall exemptions (NG #297, #300, #188, #302).
	assert.equal(typeof hook.isTier2OffloadExemptRole, 'function');
	for (const role of ['tier-0', 'security', 'hostile', 'recall', 'recall-gate', 'behaviour-gate', 'checker', 'reviewer']) {
		assert.equal(hook.isTier2OffloadExemptRole(role), true, `${role} must stay exempt from gemini-helium offload`);
	}
	for (const role of ['builder', 'tester', 'drafter', 'writer']) {
		assert.equal(hook.isTier2OffloadExemptRole(role), false, `${role} may use Tier-2 offload`);
	}
	const denyRecall = hook.evaluateSeatLicence({ role: 'recall-gate', model: 'antigravity/gemini-helium', effort: 'medium', anchorsDoc: { seatLicences: [] } });
	assert.equal(denyRecall.ok, false);
	assert.equal(denyRecall.code, 'TIER2_OFFLOAD_EXEMPT');
	const denySec = hook.evaluateSeatLicence({ role: 'security', model: 'antigravity/gemini-helium', effort: 'high', anchorsDoc: { seatLicences: [] } });
	assert.equal(denySec.ok, false);
	assert.equal(denySec.code, 'TIER2_OFFLOAD_EXEMPT');
	const denyHostile = hook.evaluateSeatLicence({ role: 'hostile', model: 'antigravity/gemini-helium', effort: 'high', anchorsDoc: { seatLicences: [] } });
	assert.equal(denyHostile.ok, false);
	assert.equal(denyHostile.code, 'TIER2_OFFLOAD_EXEMPT');

	// kit.config.json stays additive (models.measured keeps the 19 v2.3.2 ids for BASE_COMPAT G3-8).
	assert.equal(config.models.measured.includes('gemini-helium'), false, 'kit.config.json models.measured must stay v2.3.2 base-copy compatible');
	assert.ok(Array.isArray(config.models.offload) && config.models.offload.includes('antigravity/gemini-helium'));
	assert.deepEqual(config.capabilityTiers, modelTable.CAPABILITY_TIERS);
	assert.equal(config.capabilityTiers.fast.recallHold, 'HOLD [A]');
	assert.equal(config.capabilityTiers.balanced.default, 'gemini-4-neon');
	assert.equal(config.capabilityTiers.deep.default, OPUS);
	assert.equal(config.capabilityTiers.breakthrough.default, 'claude-fable-5-2');

	// R2-F6: fallbackTable mirrors CAPABILITY_TIERS and resolveCapabilityTier.
	const fb = hook.fallbackTable();
	assert.deepEqual(fb.CAPABILITY_TIERS, modelTable.CAPABILITY_TIERS);
	assert.equal(fb.resolveCapabilityTier('fast').recallHold, 'HOLD [A]');
	assert.equal(fb.resolveCapabilityTier('nonexistent'), null);
});

// why: guards rule:agent-role-table - catches TIER2_OFFLOAD_EXEMPT bypasses across licences, threads, swarm, log mode, step-up, and config validation (R2-F1..R2-F8, R4-F7)
test('Pre-PR sweep U2: TIER2_OFFLOAD_EXEMPT overrides valid licences and handBack, enforces in log mode and create_threads, fixes isGuardPath, wires RANK1_STEPUP_OFFLOAD, and validates offload/capabilityTiers', async () => {
	const { createHash } = await import('node:crypto');
	const { createRequire } = await import('node:module');
	const req = createRequire(import.meta.url);
	const AGENT_MODEL_HOOK = path.resolve('user/kit-hooks/agent-model.cjs');
	const hook = req(AGENT_MODEL_HOOK);
	assert.ok(modelTable.CAPABILITY_TIERS, 'model-table.mjs exports CAPABILITY_TIERS');
	const sha256 = (s) => createHash('sha256').update(s).digest('hex');
	const validLicence = (provider, model, reasoningOption, extra = {}) => ({
		provider,
		model,
		reasoningOption,
		seatHash: sha256(JSON.stringify([provider, provider, model, reasoningOption])),
		k: 3,
		parityWording: 0.995,
		parityBehave: 0.99,
		lowerTwiceCount: 0,
		controlRate: 0.05,
		plantedCatch: 1,
		...extra,
	});
	const heliumLicDoc = {
		seatLicences: [
			validLicence('google', 'gemini-helium', 'medium'),
			validLicence('google', 'gemini-helium', 'high'),
			validLicence('google', 'gemini-4-hydrogen', 'medium'),
		],
	};

	// R4-F7 + R2-F2 + R2-F8: valid licence AND handBack:true never bypass TIER2_OFFLOAD_EXEMPT on any exempt role or descriptive Role:.
	const exemptCases = [
		['tier-0', ''],
		['tier0', ''],
		['security', ''],
		['hostile', ''],
		['recall', ''],
		['recall-gate', ''],
		['behaviour-gate', ''],
		['behavior-gate', ''],
		['checker', ''],
		['reviewer', ''],
		['sweep-lens', ''],
		['scorers', ''],
		['closeout', ''],
		['lead', ''],
		['Security Auditor', ''],
		['Hostile Reviewer', ''],
		['general-purpose', 'Role: Model Routing Security Auditor (security)'],
		['sec-audit-1', 'Role: security'],
	];
	for (const [role, prompt] of exemptCases) {
		assert.equal(hook.isTier2OffloadExemptRole(role, prompt), true, `isTier2OffloadExemptRole(${JSON.stringify(role)}, ${JSON.stringify(prompt)})`);
		const v = hook.evaluateSeatLicence({ role, prompt, model: 'antigravity/gemini-helium', effort: 'high', anchorsDoc: heliumLicDoc });
		assert.equal(v.ok, false, `${role}: valid licence must not allow gemini-helium`);
		assert.equal(v.code, 'TIER2_OFFLOAD_EXEMPT', `${role}: expected TIER2_OFFLOAD_EXEMPT`);
		const hb = hook.evaluateSeatLicence({ role, prompt, model: 'antigravity/gemini-helium', effort: 'high', handBack: true, anchorsDoc: heliumLicDoc });
		assert.equal(hb.ok, false, `${role}: handBack must not bypass TIER2_OFFLOAD_EXEMPT`);
		assert.equal(hb.code, 'TIER2_OFFLOAD_EXEMPT', `${role}: handBack expected TIER2_OFFLOAD_EXEMPT`);
	}
	// Non-exempt role with valid licence is allowed and handBack still returns T2_HAND_BACK.
	const nonExemptOk = hook.evaluateSeatLicence({ role: 'builder', model: 'antigravity/gemini-helium', effort: 'medium', anchorsDoc: heliumLicDoc });
	assert.equal(nonExemptOk.ok, true);
	const nonExemptHb = hook.evaluateSeatLicence({ role: 'builder', model: 'antigravity/gemini-helium', effort: 'medium', handBack: true, anchorsDoc: heliumLicDoc });
	assert.equal(nonExemptHb.ok, true);
	assert.equal(nonExemptHb.code, 'T2_HAND_BACK');

	// R2-F6: RANK1_STEPUP_OFFLOAD routes non-exempt gemini-3.8-flash -> gemini-helium, exempt -> gemini-4-hydrogen.
	const stepNonExempt = hook.evaluateSeatLicence({ role: 'builder', model: 'gemini-3.8-flash', effort: 'medium', retries: 1, anchorsDoc: heliumLicDoc });
	assert.equal(stepNonExempt.ok, true);
	assert.equal(stepNonExempt.action, 'STEP_UP');
	assert.equal(stepNonExempt.stepUpTo, 'gemini-helium');
	const stepExempt = hook.evaluateSeatLicence({ role: 'security', model: 'gemini-3.8-flash', effort: 'medium', retries: 1, anchorsDoc: heliumLicDoc });
	assert.equal(stepExempt.ok, true);
	assert.equal(stepExempt.action, 'STEP_UP');
	assert.equal(stepExempt.stepUpTo, 'gemini-4-hydrogen');
	const guardNonExempt = hook.evaluateSeatLicence({ role: 'builder', model: 'gemini-3.8-flash', effort: 'medium', files: ['user/kit-hooks/guard.cjs'], anchorsDoc: heliumLicDoc });
	assert.equal(guardNonExempt.stepUpTo, 'gemini-helium');
	const guardExempt = hook.evaluateSeatLicence({ role: 'reviewer', model: 'gemini-3.8-flash', effort: 'medium', files: ['user/kit-hooks/guard.cjs'], anchorsDoc: heliumLicDoc });
	assert.equal(guardExempt.stepUpTo, 'gemini-4-hydrogen');

	// R2-F1, R2-F2, R2-F3, R2-F5: child-process hook runs with real holds.json (agent-model in log mode).
	const repo = kitTemp.makeTemp('amodel-u2-sweep-');
	assert.equal(spawnSync('git', ['init', '-q', '-b', 'main', repo], { encoding: 'utf8' }).status, 0);
	const repoReal = fs.realpathSync.native(repo);
	const cfg = kitTemp.makeTemp('amodel-u2-cfg-');
	fs.mkdirSync(path.join(cfg, 'agents'));
	for (const [name, model] of [['writer', HAIKU], ['reviewer', SONNET]]) {
		fs.writeFileSync(path.join(cfg, 'agents', `${name}.md`), `---\nname: ${name}\nmodel: ${model}\n---\nrole\n`);
	}
	const root = kitTemp.makeTemp('amodel-u2-kit-');
	const hookDir = path.join(root, 'kit-hooks');
	fs.mkdirSync(hookDir);
	fs.copyFileSync(AGENT_MODEL_HOOK, path.join(hookDir, 'agent-model.cjs'));
	for (const f of ['hold-mode.cjs', 'holds.json', 'hook-shadow-core.cjs']) if (fs.existsSync(path.resolve('user/kit-hooks', f))) fs.copyFileSync(path.resolve('user/kit-hooks', f), path.join(hookDir, f));
	fs.mkdirSync(path.join(root, 'kit-tools'));
	fs.copyFileSync(path.resolve('user/kit-tools/model-table.mjs'), path.join(root, 'kit-tools', 'model-table.mjs'));
	const hookCopy = path.join(hookDir, 'agent-model.cjs');
	const CALLS = [
		// R2-F3: unconditional deny even in log mode for Agent spawn on exempt role.
		{ tool_name: 'Agent', tool_input: { subagent_type: 'general-purpose', model: 'antigravity/gemini-helium', effort: 'high', prompt: 'Role: Security Auditor\nUnit: U2\nAudit.' }, cwd: repoReal },
		// R2-F2: swarm custom name with Role: security in brief.
		{ tool_name: 'swarm', tool_input: { action: 'add', name: 'sec-audit-1', model: 'antigravity/gemini-helium', brief: 'Role: security\nCheck routing.' }, cwd: repoReal },
		// R2-F3: swarm model switch to gemini-helium on exempt role.
		{ tool_name: 'swarm', tool_input: { action: 'model', name: 'reviewer-1', model: 'antigravity/gemini-helium' }, cwd: repoReal },
		// R2-F1: create_threads on reviewer and security with gemini-helium.
		{ tool_name: 'mcp__t3-code__create_threads', tool_input: { threads: [{ title: 't', role: 'reviewer', target: { model: 'antigravity/gemini-helium', options: { effort: 'high' } }, prompt: 'Review PR.' }] }, cwd: repoReal },
		{ tool_name: 'mcp__t3-code__create_threads', tool_input: { threads: [{ title: 't', role: 'writer', target: { model: 'antigravity/gemini-helium', options: { effort: 'high' } }, prompt: 'Role: security\nAudit.' }] }, cwd: repoReal },
		// R2-F5: call.files hitting guard path must NOT throw ReferenceError: isGuardPath is not defined.
		{ tool_name: 'Agent', tool_input: { subagent_type: 'writer', model: 'antigravity/gemini-helium', effort: 'medium', files: ['user/kit-hooks/guard.cjs'], prompt: 'Role: writer\nUnit: U2\nEdit.' }, cwd: repoReal },
	];
	// R2-F5: writer needs kit-unit-files.txt so spawn-list passes and we verify seatFiles guard check runs cleanly without ReferenceError.
	fs.writeFileSync(path.join(repoReal, '.git', 'kit-unit-files.txt'), 'user/kit-hooks/guard.cjs\n');
	const CHECK_ALL = 'const a = JSON.parse(process.env.KIT_TEST_ARGS); const m = require(a.hook); process.stdout.write(JSON.stringify(a.calls.map((c) => m.check(c))));';
	const r = spawnSync(process.execPath, ['-e', CHECK_ALL], { encoding: 'utf8', env: { ...process.env, KIT_CLAUDE_HOME: cfg, CLAUDE_CONFIG_DIR: cfg, KIT_TEST_ARGS: JSON.stringify({ hook: hookCopy, calls: CALLS }) } });
	assert.equal(r.status, 0, r.stderr);
	const answers = JSON.parse(r.stdout);
	for (let i = 0; i < 5; i++) {
		const hso = answers[i] && answers[i].hookSpecificOutput;
		assert.equal(hso && hso.permissionDecision, 'deny', `case ${i} must deny even in log mode: ${JSON.stringify(answers[i])}`);
		assert.match(hso.permissionDecisionReason, /gemini-helium|exempt/i, `case ${i} reason: ${hso.permissionDecisionReason}`);
	}
	// Case 5 (guard path in log mode): must not throw hook error / isGuardPath ReferenceError, and must log seatLicence reason.
	assert.equal(answers[5], null, `R2-F5 guard-path call in log mode must not throw: ${JSON.stringify(answers[5])}`);
	const logRows = fs.readFileSync(path.join(repoReal, '.git', 'kit-agent-model.log'), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
	assert.ok(logRows.some((row) => /no valid base seatLicence for gemini-helium/i.test(row.why)), `R2-F5 expected UNLICENSED_SEAT log row on guard path: ${JSON.stringify(logRows)}`);

	// R2-F7: tableFaults validates models.offload and capabilityTiers while keeping BASE_COMPAT when absent.
	const realCfg = JSON.parse(fs.readFileSync(path.join(REAL_DIR, 'kit.config.json'), 'utf8'));
	assert.deepEqual(tableFaults(realCfg, REAL_DIR), []);
	const badOffloadRank = structuredClone(realCfg);
	badOffloadRank.models.offload = ['claude-haiku-5-5'];
	assertFault(tableFaults(badOffloadRank, REAL_DIR), 'models.offload', 'rank-2');
	const badOffloadRetiring = structuredClone(realCfg);
	badOffloadRetiring.models.retiring = ['gemini-helium'];
	assertFault(tableFaults(badOffloadRetiring, REAL_DIR), 'models.offload', 'retiring');
	const badOffloadUnknown = structuredClone(realCfg);
	badOffloadUnknown.models.offload = ['bogus-model'];
	assertFault(tableFaults(badOffloadUnknown, REAL_DIR), 'models.offload', 'rank-2');
	const badHold = structuredClone(realCfg);
	badHold.capabilityTiers.fast.recallHold = 'ALLOW';
	assertFault(tableFaults(badHold, REAL_DIR), 'recallHold', 'HOLD [A]');
	const badDeep = structuredClone(realCfg);
	badDeep.capabilityTiers.deep.models = [...badDeep.capabilityTiers.deep.models, 'antigravity/gemini-helium'];
	assertFault(tableFaults(badDeep, REAL_DIR), 'capabilityTiers.deep', 'gemini-helium');
	const badBreakthrough = structuredClone(realCfg);
	badBreakthrough.capabilityTiers.breakthrough.default = 'gemini-helium';
	assertFault(tableFaults(badBreakthrough, REAL_DIR), 'capabilityTiers.breakthrough', 'gemini-helium');
	const badParity = structuredClone(realCfg);
	badParity.capabilityTiers.balanced.default = 'gpt-5.4';
	assertFault(tableFaults(badParity, REAL_DIR), 'capabilityTiers', 'CAPABILITY_TIERS');

	// R2-F8: routeThinkingTier disallows gemini-helium on T3 tasks.
	const t3Helium = modelTable.routeThinkingTier({ tier: 'T3', task: 'security-audit', model: 'antigravity/gemini-helium', floor: SONNET });
	assert.equal(t3Helium.allowed, false);
	assert.match(t3Helium.reason, /T3|offload/i);
	const t1Helium = modelTable.routeThinkingTier({ tier: 'T1', model: 'antigravity/gemini-helium', floor: SONNET });
	assert.equal(t1Helium.allowed, true);
});
