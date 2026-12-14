// Speed and Flow U2 (#51): Stage-1 warn-only FreeHand form budget meter.
//
// Contract pinned here (scripts/form-budget.mjs):
//   classifyLine(line) -> 'BOUNDARY' | 'STRATEGY' | 'SLOT' | 'DESCRIPTIVE'
//   isProtectedForm(relPath) -> boolean   true for Haiku/Sonnet worker briefs and untouchable forms
//   measureForms(rootDir) -> { mode: 'warn-only', autoCut: 0, forms, families, totalBytes, boundaryCount, strategyCount }
//   diffFormBudget(before, after) -> { netBytes, newStrategyLines, boundaryDelta, protectedTouched, warnings }
//   CLI: node scripts/form-budget.mjs [--json]   exits 0 (warn-only), prints pure ASCII, 0 file mutations
import { test } from './harness.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import kitTemp from '../project/.claude/kit-temp.cjs';

kitTemp.sessionRoot();
const SRC = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SCRIPT = path.join(SRC, 'scripts', 'form-budget.mjs');
const load = async () => {
	assert.ok(fs.existsSync(SCRIPT), 'scripts/form-budget.mjs is missing');
	return import(pathToFileURL(SCRIPT).href);
};

// why: catches form-budget gaining external dependencies or non-ASCII bytes
// why: guards rule:kit-standards (zero-dep pure ASCII)
test('form-budget.mjs is zero-dep (node built-ins only) and pure ASCII', async () => {
	await load();
	const src = fs.readFileSync(SCRIPT, 'utf8');
	const specs = [...src.matchAll(/(?:\bfrom\s+|\bimport\s*\(\s*|\brequire\s*\(\s*|^\s*import\s+)['"]([^'"]+)['"]/gm)].map((m) => m[1]);
	assert.deepEqual(specs.filter((s) => !s.startsWith('node:')), [], 'a non built-in import');
	assert.ok([...src].every((c) => c.charCodeAt(0) < 128), 'the script is pure ASCII');
});

// why: catches BOUNDARY directives being misclassified as trimmable STRATEGY lines or Haiku/Sonnet worker briefs losing protection
test('classifyLine protects BOUNDARY lines and isProtectedForm protects all Haiku/Sonnet worker briefs', async () => {
	const mod = await load();
	assert.equal(typeof mod.classifyLine, 'function');
	assert.equal(typeof mod.isProtectedForm, 'function');

	// BOUNDARY lines: owner locks, gates, budgets, security, test integrity, install steps.
	for (const line of [
		'7. Lock it with the owner before its status is accepted.',
		'Never weaken an existing test or bypass the pre-push gate.',
		'Must stay within the dollar ceiling and call cap budget.',
		'Refuse any symlink or secret-shaped value outside the project.',
	]) {
		assert.equal(mod.classifyLine(line), 'BOUNDARY', `expected BOUNDARY for: ${line}`);
	}

	// STRATEGY lines: advisory Opus prose without a hard boundary.
	for (const line of [
		'Aim for 5-7 distinct ideas before judging any.',
		'Consider varying the framing along two or three axes.',
	]) {
		assert.equal(mod.classifyLine(line), 'STRATEGY', `expected STRATEGY for: ${line}`);
	}

	// Haiku/Sonnet worker briefs and agent definitions are strictly protected.
	for (const p of [
		'user/skills/agent-team-build/templates/builder-brief.md',
		'user/skills/agent-team-build/templates/tester-brief.md',
		'user/skills/agent-team-build/templates/common-brief.md',
		'user/skills/agent-team-build/templates/checker-brief.md',
		'user/agents/builder.md',
		'user/agents/tester.md',
		'user/agents/writer.md',
		'user/agents/reviewer.md',
		'project/_Templates/_Worker Brief Template.md',
	]) {
		assert.equal(mod.isProtectedForm(p), true, `${p} must be protected`);
	}

	// Opus-only reference form is not a protected worker brief.
	assert.equal(mod.isProtectedForm('user/skills/brainstorm/references/question-craft.md'), false);
});

// why: catches form-budget missing kit forms/families or auto-cutting any file
test('measureForms tracks net bytes and STRATEGY/BOUNDARY lines across kit forms and families with 0 auto-cut', async () => {
	const mod = await load();
	assert.equal(typeof mod.measureForms, 'function');
	const res = mod.measureForms(SRC);
	assert.equal(res.mode, 'warn-only');
	assert.equal(res.autoCut, 0);
	assert.ok(Array.isArray(res.forms) && res.forms.length >= 40, `expected >= 40 forms, got ${res.forms?.length}`);
	assert.ok(res.families && Object.keys(res.families).length >= 10, `expected >= 10 families, got ${Object.keys(res.families || {}).length}`);
	assert.ok(res.totalBytes > 50000, `expected totalBytes > 50000, got ${res.totalBytes}`);
	assert.ok(res.boundaryCount > 0, 'must count BOUNDARY lines');
	assert.ok(res.strategyCount > 0, 'must count STRATEGY lines');
	for (const f of res.forms) {
		assert.equal(typeof f.path, 'string');
		assert.equal(typeof f.family, 'string');
		assert.ok(Number.isInteger(f.bytes) && f.bytes >= 0);
		assert.equal(typeof f.protected, 'boolean');
	}
});

// why: catches diffFormBudget failing to warn on net byte growth, new STRATEGY lines, BOUNDARY drops, or worker brief edits
test('diffFormBudget reports net bytes, new STRATEGY lines, BOUNDARY drops, and protected worker brief touches', async () => {
	const mod = await load();
	assert.equal(typeof mod.diffFormBudget, 'function');

	const before = {
		totalBytes: 10000,
		boundaryCount: 222,
		strategyCount: 76,
		forms: [
			{ path: 'user/skills/brainstorm/references/question-craft.md', family: 'brainstorm', bytes: 2000, boundaryCount: 5, strategyCount: 4, protected: false },
			{ path: 'user/skills/agent-team-build/templates/builder-brief.md', family: 'teamWorker', bytes: 3000, boundaryCount: 12, strategyCount: 2, protected: true },
		],
	};
	const after = {
		totalBytes: 10450,
		boundaryCount: 221,
		strategyCount: 79,
		forms: [
			{ path: 'user/skills/brainstorm/references/question-craft.md', family: 'brainstorm', bytes: 2350, boundaryCount: 4, strategyCount: 7, protected: false },
			{ path: 'user/skills/agent-team-build/templates/builder-brief.md', family: 'teamWorker', bytes: 3100, boundaryCount: 12, strategyCount: 2, protected: true },
		],
	};

	const diff = mod.diffFormBudget(before, after);
	assert.equal(diff.netBytes, 450);
	assert.equal(diff.newStrategyLines, 3);
	assert.equal(diff.boundaryDelta, -1);
	assert.deepEqual(diff.protectedTouched, ['user/skills/agent-team-build/templates/builder-brief.md']);
	assert.ok(Array.isArray(diff.warnings) && diff.warnings.length >= 2, JSON.stringify(diff.warnings));
});

// why: catches the Stage-1 CLI exiting non-zero, printing non-ASCII, or mutating any form file
test('form-budget.mjs CLI runs Stage-1 warn-only (exit 0), emits pure ASCII JSON, and mutates 0 files', () => {
	assert.ok(fs.existsSync(SCRIPT), 'scripts/form-budget.mjs is missing');
	const fixture = kitTemp.makeTemp('form-budget-');
	const formDir = path.join(fixture, 'user', 'skills', 'brainstorm', 'references');
	fs.mkdirSync(formDir, { recursive: true });
	const formFile = path.join(formDir, 'question-craft.md');
	const original = '# Question craft\n\nAim for 5-7 distinct ideas before judging any.\nNever skip owner approval.\n';
	fs.writeFileSync(formFile, original);

	const r = spawnSync(process.execPath, [SCRIPT, '--json', '--root', fixture], { encoding: 'utf8', timeout: 15000 });
	assert.equal(r.status, 0, `Stage-1 meter must exit 0 warn-only: ${r.stderr}`);
	assert.ok([...r.stdout].every((c) => c.charCodeAt(0) < 128), 'stdout must be pure ASCII');
	const data = JSON.parse(r.stdout);
	assert.equal(data.mode, 'warn-only');
	assert.equal(data.autoCut, 0);
	assert.equal(fs.readFileSync(formFile, 'utf8'), original, 'Stage-1 meter must never modify form files');
});

// why: catches form-budget.mjs CLI ignoring --root and silently measuring the repository root instead of the fixture
test('form-budget.mjs CLI --root measures only the fixture directory and reports its exact relative form path', () => {
	assert.ok(fs.existsSync(SCRIPT), 'scripts/form-budget.mjs is missing');
	const fixture = kitTemp.makeTemp('form-budget-root-');
	const formDir = path.join(fixture, 'user', 'skills', 'brainstorm', 'references');
	fs.mkdirSync(formDir, { recursive: true });
	const formFile = path.join(formDir, 'question-craft.md');
	const original = '# Question craft\n\nAim for 5-7 distinct ideas before judging any.\nNever skip owner approval.\n';
	fs.writeFileSync(formFile, original);

	const r = spawnSync(process.execPath, [SCRIPT, '--json', '--root', fixture], { encoding: 'utf8', timeout: 15000 });
	assert.equal(r.status, 0, `CLI exited ${r.status}: ${r.stderr}`);
	const data = JSON.parse(r.stdout);
	assert.equal(data.forms.length, 1, `expected exactly 1 form under --root fixture, got ${data.forms.length}`);
	assert.equal(data.forms[0].path, 'user/skills/brainstorm/references/question-craft.md');
	assert.equal(data.forms[0].family, 'brainstorm');
	assert.equal(data.totalBytes, Buffer.byteLength(original, 'utf8'));
	assert.ok(data.boundaryCount >= 1, 'fixture must count BOUNDARY line');
	assert.ok(data.strategyCount >= 1, 'fixture must count STRATEGY line');
});
