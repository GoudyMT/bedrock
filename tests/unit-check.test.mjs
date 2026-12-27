// K309 and K312 (build 24): a unit's history proves test-first only when its commits have the right shape. Prose did
// not hold that record, so user/kit-tools/unit-check.mjs reads the commits in a range: a test-only red commit before
// each feat or fix, red tests that fail on their own tree and pass on the code's, refactors that leave tests alone,
// and retest commits that need the owner's yes. These tests build fixture repos in temp folders and drive the CLI.
// They fail until unit-check.mjs exists.
import { test } from './harness.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import kitTemp from '../project/.claude/kit-temp.cjs';

kitTemp.sessionRoot();
const MODULE = fileURLToPath(new URL('../user/kit-tools/unit-check.mjs', import.meta.url));

const BASE_SRC = 'export function add(a, b) {\n\treturn a;\n}\n';
const GOOD_SRC = 'export function add(a, b) {\n\treturn a + b;\n}\n';
const WRONG_SRC = 'export function add(a, b) {\n\treturn a - b;\n}\n';
const CASE_ONE = ['add case one', 'assert.equal(add(4, 0), 4);'];
const CASE_ONE_RED = ['add case one', 'assert.equal(add(4, 9), 13);'];
const ADDS = ['adds two numbers', 'assert.equal(add(1, 2), 3);'];
const NEGS = ['adds negatives', 'assert.equal(add(-1, -2), -3);'];
const CLAMP = ['clamps at zero', 'assert.equal(add(-1, -2), 0);'];
const CLAMP_SRC = 'export function add(a, b) {\n\treturn Math.max(0, a + b);\n}\n';
const REWORDED = ['add case one', 'assert.equal(add(5, 8), 13);'];
const testFile = (...cases) => [
	"import { test } from 'node:test';",
	"import assert from 'node:assert/strict';",
	"import { add } from '../src/add.mjs';",
	...cases.map(([name, body]) => `test(${JSON.stringify(name)}, () => { ${body} });`),
].join('\n') + '\n';
const BASE_FILE = testFile(CASE_ONE);
const RED_FILE = testFile(CASE_ONE_RED, ADDS);
const SUM_TEST = "import { test } from 'node:test';\nimport assert from 'node:assert/strict';\nimport { sum } from '../src/sum.mjs';\ntest('sums two numbers', () => { assert.equal(sum(1, 2), 3); });\n";
const SUM_SRC = 'export function sum(a, b) {\n\treturn a + b;\n}\n';
const SUM_BAD_SRC = 'export function total(a, b) {\n\treturn a + b;\n}\n';
const LEGACY_FILE = "import { test } from 'node:test';\nimport assert from 'node:assert/strict';\ntest('legacy case', () => { assert.equal(1, 2); });\n";

const gitRun = (dir, ...args) => spawnSync('git', ['-C', dir, ...args], { encoding: 'utf8' });
const gitOut = (dir, ...args) => {
	const r = gitRun(dir, ...args);
	if (r.status !== 0) throw new Error(`git ${args.join(' ')} failed: ${r.stderr}`);
	return r.stdout.trim();
};

// Writes the files, commits them with a fixed identity, and returns the new commit's short hash.
function commit(dir, subject, files) {
	for (const [rel, body] of Object.entries(files)) {
		const abs = path.join(dir, rel);
		fs.mkdirSync(path.dirname(abs), { recursive: true });
		fs.writeFileSync(abs, body);
		gitOut(dir, 'add', '--', rel);
	}
	gitOut(dir, '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '-m', subject);
	return gitOut(dir, 'rev-parse', '--short', 'HEAD');
}

// A fixture repo on branch main: one base commit (outside the checked range) and the tag `base` on it.
function repo(extra = {}) {
	const dir = kitTemp.makeTemp('unit-check-');
	gitOut(dir, 'init', '-q', '-b', 'main');
	commit(dir, 'chore: base', { 'src/add.mjs': BASE_SRC, 'tests/add.test.mjs': BASE_FILE, ...extra });
	gitOut(dir, 'tag', 'base');
	return dir;
}
const redCommit = (dir, body = RED_FILE) => commit(dir, 'test: adds two numbers', { 'tests/add.test.mjs': body });
const featCommit = (dir, src = GOOD_SRC) => commit(dir, 'feat: add two numbers', { 'src/add.mjs': src });
const runCheck = (dir, range = 'base..HEAD') => spawnSync(process.execPath, [MODULE, range, '--repo', dir], { encoding: 'utf8' });
const faultLines = (r) => r.stderr.split('\n').map((s) => s.trim()).filter(Boolean);
// The fault lines are an unordered set: exactly one line names this hash and matches this rule.
const faultFor = (r, hash, rule) => {
	const hits = faultLines(r).filter((l) => l.includes(hash) && rule.test(l));
	assert.equal(hits.length, 1, `expected one line for ${hash} matching ${rule}; stderr:\n${r.stderr}`);
};

// why: catches a run with no range argument passing as a clean check.
test('CLI: no range argument exits 2 for bad use', () => {
	const dir = repo();
	const r = spawnSync(process.execPath, [MODULE, '--repo', dir], { encoding: 'utf8' });
	assert.equal(r.status, 2, r.stderr);
});

// why: catches an empty range reading as a pass with nothing checked.
test('CLI: a range with no commits exits 2 for bad use', () => {
	const dir = repo();
	const r = runCheck(dir, 'HEAD..HEAD');
	assert.equal(r.status, 2, r.stderr);
});

// why: catches a folder with no git history being checked and passed silently.
test('CLI: a folder that is not a git repo exits 2 for bad use', () => {
	const dir = kitTemp.makeTemp('unit-check-nogit-');
	const r = runCheck(dir);
	assert.equal(r.status, 2, r.stderr);
});

// why: catches a clean good history that exits non-zero on the way.
test('CLI: a good range exits 0 with nothing on stderr', () => {
	const dir = repo();
	redCommit(dir);
	featCommit(dir);
	const r = runCheck(dir);
	assert.equal(r.status, 0, r.stderr);
	assert.equal(r.stderr, '');
});

// why: catches a check that needs --repo even when run inside the repo.
test('CLI: repo defaults to the current folder when --repo is left out', () => {
	const dir = repo();
	redCommit(dir);
	featCommit(dir);
	const r = spawnSync(process.execPath, [MODULE, 'base..HEAD'], { cwd: dir, encoding: 'utf8' });
	assert.equal(r.status, 0, r.stderr);
});

// why: catches a run that merges two faults into one stderr line.
test('CLI: one stderr line per fault, each naming its short hash and rule', () => {
	const dir = repo();
	const feat = featCommit(dir);
	const chore = commit(dir, 'chore: change add and its test', { 'src/add.mjs': WRONG_SRC, 'tests/add.test.mjs': RED_FILE });
	const r = runCheck(dir);
	assert.equal(r.status, 1, r.stderr);
	const lines = faultLines(r);
	assert.equal(lines.length, 2, r.stderr);
	faultFor(r, feat, /no red commit before it/);
	faultFor(r, chore, /mixed/);
});

// why: catches a commit mixing source and test files passing unflagged.
test('classing: a chore commit touching src and a test file is mixed and exits 1', () => {
	const dir = repo();
	const mixed = commit(dir, 'chore: change add and its test', { 'src/add.mjs': GOOD_SRC, 'tests/add.test.mjs': RED_FILE });
	const r = runCheck(dir);
	assert.equal(r.status, 1, r.stderr);
	const lines = faultLines(r);
	assert.equal(lines.length, 1, r.stderr);
	assert.ok(lines[0].includes(mixed) && /mixed/.test(lines[0]), lines[0]);
});

// why: catches a helper under a test folder passing as test-only, not mixed.
for (const folder of ['test', 'tests', '__tests__', 'spec']) {
	test(`classing: a commit adding ${folder}/helper.mjs with a src change is mixed`, () => {
		const dir = repo();
		const mixed = commit(dir, 'chore: add a helper under a test folder', {
			[`${folder}/helper.mjs`]: 'export const helper = 1;\n',
			'src/add.mjs': GOOD_SRC,
		});
		const r = runCheck(dir);
		assert.equal(r.status, 1, r.stderr);
		faultFor(r, mixed, /mixed/);
	});
}

// why: catches a spec or test named file with a src change passing as test-only.
for (const file of ['src/add.spec.mjs', 'lib/add.test.js']) {
	test(`classing: a commit adding ${file} with a src change is mixed`, () => {
		const dir = repo();
		const mixed = commit(dir, 'chore: add a spec-named file', { [file]: 'export const x = 1;\n', 'src/add.mjs': GOOD_SRC });
		const r = runCheck(dir);
		assert.equal(r.status, 1, r.stderr);
		faultFor(r, mixed, /mixed/);
	});
}

// why: catches a feature commit with no test before it passing unflagged.
test('red-green: a good red then feat pair exits 0', () => {
	const dir = repo();
	redCommit(dir);
	featCommit(dir);
	const r = runCheck(dir);
	assert.equal(r.status, 0, r.stderr);
});

// why: catches a feature commit with no test before it passing unflagged.
test('red-green: a feat commit with no red commit before it exits 1', () => {
	const dir = repo();
	const feat = featCommit(dir);
	const r = runCheck(dir);
	assert.equal(r.status, 1, r.stderr);
	const lines = faultLines(r);
	assert.equal(lines.length, 1, r.stderr);
	assert.ok(lines[0].includes(feat) && /no red commit before it/.test(lines[0]), lines[0]);
});

// why: catches a fix commit with no test before it passing unflagged.
test('red-green: a fix commit with no red commit before it exits 1', () => {
	const dir = repo();
	const fix = commit(dir, 'fix: add two numbers', { 'src/add.mjs': GOOD_SRC });
	const r = runCheck(dir);
	assert.equal(r.status, 1, r.stderr);
	faultFor(r, fix, /no red commit before it/);
});

// why: catches a test written after its code satisfying the red rule.
test('red-green: a test committed after its feat does not count as the red commit', () => {
	const dir = repo();
	const feat = featCommit(dir);
	redCommit(dir);
	const r = runCheck(dir);
	assert.equal(r.status, 1, r.stderr);
	faultFor(r, feat, /no red commit before it/);
});

// why: catches a second feature riding on the first pair's red commit.
test('red-green: a second feat after a green pair needs its own red commit', () => {
	const dir = repo();
	redCommit(dir);
	featCommit(dir);
	const second = commit(dir, 'feat: document add', { 'src/add.mjs': `${GOOD_SRC}// sums\n` });
	const r = runCheck(dir);
	assert.equal(r.status, 1, r.stderr);
	faultFor(r, second, /no red commit before it/);
});

// why: catches a new test that passes on its red tree unflagged.
test('red-green: a red commit whose new test passes on its own tree is a fault', () => {
	const dir = repo();
	const red = redCommit(dir, testFile(CASE_ONE, ['passes early', 'assert.equal(add(4, 0), 4);']));
	featCommit(dir);
	const r = runCheck(dir);
	assert.equal(r.status, 1, r.stderr);
	faultFor(r, red, /passed before the code/);
});

// why: catches a red check reading an old failing test as red.
test('red-green: a new passing test is a fault even when an old test in the file fails', () => {
	const dir = repo({ 'tests/add.test.mjs': testFile(CASE_ONE, ['already failing', 'assert.equal(1, 2);']) });
	const red = redCommit(dir, testFile(CASE_ONE, ['already failing', 'assert.equal(1, 2);'], ['passes early', 'assert.equal(add(4, 0), 4);']));
	featCommit(dir);
	const r = runCheck(dir);
	assert.equal(r.status, 1, r.stderr);
	faultFor(r, red, /passed before the code/);
});

// why: catches a green step that leaves a red test failing unflagged.
test('red-green: a feat that leaves a red test failing is a fault', () => {
	const dir = repo();
	redCommit(dir, testFile(ADDS));
	const feat = featCommit(dir, WRONG_SRC);
	const r = runCheck(dir);
	assert.equal(r.status, 1, r.stderr);
	faultFor(r, feat, /still fails after the code/);
});

// why: catches a changed existing test that fails on red wrongly faulted.
test('red-green: a changed existing test that fails on its red tree is a good pair', () => {
	const dir = repo();
	redCommit(dir, testFile(CASE_ONE_RED));
	featCommit(dir);
	const r = runCheck(dir);
	assert.equal(r.status, 0, r.stderr);
});

// why: catches a changed test that already passes on the red tree going unflagged.
test('red-green: a changed existing test that passes on its red tree is a fault', () => {
	const dir = repo();
	const red = redCommit(dir, testFile(['add case one', 'assert.equal(add(5, 0), 5);']));
	featCommit(dir);
	const r = runCheck(dir);
	assert.equal(r.status, 1, r.stderr);
	faultFor(r, red, /passed before the code/);
});

// why: catches a red commit whose test cannot load faulted as untested.
test('red-green: a red commit whose new test file cannot load counts as red', () => {
	const dir = repo();
	commit(dir, 'test: add sum', { 'tests/sum.test.mjs': SUM_TEST });
	commit(dir, 'feat: add sum', { 'src/sum.mjs': SUM_SRC });
	const r = runCheck(dir);
	assert.equal(r.status, 0, r.stderr);
});

// why: catches a file that still cannot load after code passing.
test('red-green: a new test file that still cannot load after the feat is a fault', () => {
	const dir = repo();
	commit(dir, 'test: add sum', { 'tests/sum.test.mjs': SUM_TEST });
	const feat = commit(dir, 'feat: add sum', { 'src/sum.mjs': SUM_BAD_SRC });
	const r = runCheck(dir);
	assert.equal(r.status, 1, r.stderr);
	faultFor(r, feat, /still fails after the code/);
});

// why: catches a check that faults a unit for an untouched old failing file.
test('red-green: a failing old test file the range never touches does not fault the unit', () => {
	const dir = repo({ 'tests/legacy.test.mjs': LEGACY_FILE });
	redCommit(dir);
	featCommit(dir);
	const r = runCheck(dir);
	assert.equal(r.status, 0, r.stderr);
});

// why: catches a check reading the dirty working tree, not the commit trees.
test('red-green: uncommitted working-tree edits do not change the verdict', () => {
	const dir = repo();
	redCommit(dir);
	featCommit(dir);
	fs.writeFileSync(path.join(dir, 'src', 'add.mjs'), WRONG_SRC);
	const r = runCheck(dir);
	assert.equal(r.status, 0, r.stderr);
});

// why: catches a check that writes into the repo or its working tree.
test('red-green: the check leaves HEAD, the index and the working tree as they were', () => {
	const dir = repo();
	redCommit(dir);
	featCommit(dir);
	fs.writeFileSync(path.join(dir, 'src', 'add.mjs'), WRONG_SRC);
	fs.writeFileSync(path.join(dir, 'scratch.txt'), 'owner scratch\n');
	const headBefore = gitOut(dir, 'rev-parse', 'HEAD');
	const statusBefore = gitOut(dir, 'status', '--porcelain');
	const r = runCheck(dir);
	assert.equal(r.status, 0, r.stderr);
	assert.equal(gitOut(dir, 'rev-parse', 'HEAD'), headBefore);
	assert.equal(gitOut(dir, 'status', '--porcelain'), statusBefore);
	assert.equal(fs.readFileSync(path.join(dir, 'src', 'add.mjs'), 'utf8'), WRONG_SRC);
});

// why: catches a red commit with no code after it faulted as bad.
test('red-green: a test commit followed by no source commit is fine', () => {
	const dir = repo();
	redCommit(dir);
	const r = runCheck(dir);
	assert.equal(r.status, 0, r.stderr);
});

// why: catches a reformat-only refactor faulted for touching source.
test('refactor: a source-only refactor that keeps the tests green exits 0', () => {
	const dir = repo();
	redCommit(dir);
	featCommit(dir);
	commit(dir, 'refactor: parenthesize the sum', { 'src/add.mjs': 'export function add(a, b) {\n\treturn (a + b);\n}\n' });
	const r = runCheck(dir);
	assert.equal(r.status, 0, r.stderr);
});

// why: catches a refactor that edits a test file passing unflagged.
test('refactor: a refactor that changes a test file is a fault', () => {
	const dir = repo();
	redCommit(dir);
	featCommit(dir);
	const refactor = commit(dir, 'refactor: rename the adds case', {
		'tests/add.test.mjs': testFile(CASE_ONE_RED, ['adds two integers', 'assert.equal(add(1, 2), 3);']),
	});
	const r = runCheck(dir);
	assert.equal(r.status, 1, r.stderr);
	faultFor(r, refactor, /refactor changed a test file/);
});

// why: catches a refactor that breaks a green test passing unflagged.
test('refactor: a source refactor that turns a green test red is a fault', () => {
	const dir = repo();
	redCommit(dir);
	featCommit(dir);
	const refactor = commit(dir, 'refactor: special-case one', {
		'src/add.mjs': 'export function add(a, b) {\n\tif (a === 1) return 4;\n\treturn a + b;\n}\n',
	});
	const r = runCheck(dir);
	assert.equal(r.status, 1, r.stderr);
	faultFor(r, refactor, /refactor changed which tests pass/);
});

// why: catches a refactor that turns a red test green unflagged.
test('refactor: a refactor that turns a previously failing test green is a fault', () => {
	const dir = repo();
	redCommit(dir);
	commit(dir, 'chore: reformat the add source', { 'src/add.mjs': `${BASE_SRC}\n` });
	const refactor = commit(dir, 'refactor: move to a plain sum', { 'src/add.mjs': GOOD_SRC });
	const r = runCheck(dir);
	assert.equal(r.status, 1, r.stderr);
	faultFor(r, refactor, /refactor changed which tests pass/);
});

// why: catches a build commit mixing source and test passing unflagged.
test('unchecked types: a build commit that mixes source and test is a mixed fault', () => {
	const dir = repo();
	const build = commit(dir, 'build: pin add', { 'src/add.mjs': GOOD_SRC, 'tests/add.test.mjs': RED_FILE });
	const r = runCheck(dir);
	assert.equal(r.status, 1, r.stderr);
	faultFor(r, build, /mixed/);
});

// why: catches a retest commit refused for changing a test after green.
test('retest: a retest commit after green exits 0 and prints its owner yes line', () => {
	const dir = repo();
	redCommit(dir);
	featCommit(dir);
	commit(dir, 'retest: add a negatives case', { 'tests/add.test.mjs': testFile(CASE_ONE_RED, ADDS, NEGS) });
	const r = runCheck(dir);
	assert.equal(r.status, 0, r.stderr);
	assert.match(r.stdout, /retest, listed for the merge yes: [0-9a-f]{7,40} retest: add a negatives case/, r.stdout); // pin: 1 the lead and the push hook read this line
});

// why: catches retest commits sharing one owner yes line.
test('retest: two retest commits print two owner yes lines', () => {
	const dir = repo();
	redCommit(dir);
	featCommit(dir);
	commit(dir, 'retest: add a negatives case', { 'tests/add.test.mjs': testFile(CASE_ONE_RED, ADDS, NEGS) });
	commit(dir, 'retest: tighten the negatives case', { 'tests/add.test.mjs': testFile(CASE_ONE_RED, ADDS, ['adds negatives', 'assert.equal(add(-2, -2), -4);']) });
	const r = runCheck(dir);
	assert.equal(r.status, 0, r.stderr);
	const lines = r.stdout.split('\n').filter((l) => /^retest, listed for the merge yes: /.test(l));
	assert.equal(lines.length, 2, r.stdout);
});

// why: catches a new failing test after green wrongly refused as no red.
test('test-red: a test, feat, new failing test, fix sequence exits 0', () => {
	const dir = repo();
	redCommit(dir);
	featCommit(dir);
	commit(dir, 'test: clamp the sum at zero', { 'tests/add.test.mjs': testFile(CASE_ONE_RED, ADDS, CLAMP) });
	commit(dir, 'fix: clamp the sum at zero', { 'src/add.mjs': CLAMP_SRC });
	const r = runCheck(dir);
	assert.equal(r.status, 0, r.stderr);
});

// why: catches a test edit with no failing test passing unflagged.
test('test-red: a test commit that rewords a passing assertion faults for use retest', () => {
	const dir = repo();
	redCommit(dir);
	featCommit(dir);
	const reword = commit(dir, 'test: reword the case one assertion', { 'tests/add.test.mjs': testFile(REWORDED, ADDS) });
	const r = runCheck(dir);
	assert.equal(r.status, 1, r.stderr);
	faultFor(r, reword, /test changed without a red test; use retest:/);
});

// why: guards rule:test-integrity (a retest commit that rewords a passing assertion passes and prints its owner yes line).
test('test-red: the same reword as retest exits 0 and prints its owner yes line', () => {
	const dir = repo();
	redCommit(dir);
	featCommit(dir);
	commit(dir, 'retest: reword the case one assertion', { 'tests/add.test.mjs': testFile(REWORDED, ADDS) });
	const r = runCheck(dir);
	assert.equal(r.status, 0, r.stderr);
	assert.match(r.stdout, /retest, listed for the merge yes: [0-9a-f]{7,40} retest: reword the case one assertion/, r.stdout); // pin: 1 the lead and the push hook read this line
});

// why: catches a chore source commit with no red faulted anyway.
test('unchecked types: a chore source commit with no red before it exits 0', () => {
	const dir = repo();
	commit(dir, 'chore: tidy the add source', { 'src/add.mjs': GOOD_SRC });
	const r = runCheck(dir);
	assert.equal(r.status, 0, r.stderr);
});

// why: catches a docs-only commit faulted as an untested change.
test('unchecked types: a docs-only commit exits 0', () => {
	const dir = repo();
	commit(dir, 'docs: describe add', { 'docs/add.md': '# add\n\nSums two numbers.\n' });
	const r = runCheck(dir);
	assert.equal(r.status, 0, r.stderr);
});

// why: catches a docs commit that edits a test file passing unflagged.
test('unchecked types: a docs commit that also touches a test file is a mixed fault', () => {
	const dir = repo();
	const docs = commit(dir, 'docs: describe add', { 'docs/add.md': '# add\n', 'tests/add.test.mjs': RED_FILE });
	const r = runCheck(dir);
	assert.equal(r.status, 1, r.stderr);
	faultFor(r, docs, /mixed/);
});

// why: catches a ci commit mixing source and test passing unflagged.
test('unchecked types: a ci commit that mixes source and test is a mixed fault', () => {
	const dir = repo();
	const ci = commit(dir, 'ci: pin add', { 'src/add.mjs': GOOD_SRC, 'tests/add.test.mjs': RED_FILE });
	const r = runCheck(dir);
	assert.equal(r.status, 1, r.stderr);
	faultFor(r, ci, /mixed/);
});

// ---- review rows: names, skips, timeouts, merges (checker findings 1 to 16) ----
const LOOP_RED_FILE = testFile(CASE_ONE) + "for (const x of ['one', 'two']) {\n\ttest(`adds ${x}`, () => { assert.equal(add(1, 2), 3); });\n}\n";
const LOOP_KEEP_FILE = testFile(CASE_ONE) + "for (const x of ['one', 'two']) {\n\ttest(`keeps ${x}`, () => { assert.equal(add(4, 0), 4); });\n}\n";
const nestedFile = (...cases) => "import { describe, test } from 'node:test';\nimport assert from 'node:assert/strict';\nimport { add } from '../src/add.mjs';\ndescribe('add', () => {\n"
	+ cases.map(([n, b]) => `\ttest(${JSON.stringify(n)}, () => { ${b} });\n`).join('') + '});\n';
const ESCAPE_FILE = testFile(CASE_ONE) + String.raw`test('adds #1 to two', () => { assert.equal(add(1, 2), 3); });
${'te' + 'st'}('says \'hi\' to add', () => { assert.equal(add(1, 2), 3); });
`;
const SKIP_FILE = "import { existsSync } from 'node:fs';\nimport { test } from 'node:test';\nimport assert from 'node:assert/strict';\nimport { add } from '../src/add.mjs';\n"
	+ 'test("add case one", () => { assert.equal(add(4, 0), 4); });\n'
	+ "test('adds two numbers', { skip: existsSync(new URL('../src/flag.mjs', import.meta.url)) }, () => { assert.equal(add(1, 2), 3); });\n";
const HANG_FILE = "import { test } from 'node:test';\nimport assert from 'node:assert/strict';\nimport { add } from '../src/add.mjs';\n"
	+ "test('never resolves', () => new Promise(() => { setInterval(() => {}, 1000); }));\n";
const NODE = process.execPath;

// control: passes on the current module; pins that the run leaves the index alone.
// why: catches a check that unstages or restages a file in the repo.
test('review: a staged file stays staged across a run', () => {
	const dir = repo();
	redCommit(dir);
	featCommit(dir);
	fs.writeFileSync(path.join(dir, 'staged.txt'), 'staged\n');
	gitOut(dir, 'add', '--', 'staged.txt');
	const before = gitOut(dir, 'status', '--porcelain');
	assert.ok(before.includes('A  staged.txt'), before);
	const r = runCheck(dir);
	assert.equal(r.status, 0, r.stderr);
	assert.equal(gitOut(dir, 'status', '--porcelain'), before);
});

// control: passes on the current module; pins that the run cleans its own temp folders.
// why: catches a check that leaves unit-check temp folders behind it.
test('review: no unit-check temp folder is left in the temp dir after a run', () => {
	const dir = repo();
	redCommit(dir);
	featCommit(dir);
	const tmp = kitTemp.makeTemp('owner-tmp-');
	const r = spawnSync(NODE, [MODULE, 'base..HEAD', '--repo', dir], {
		encoding: 'utf8',
		timeout: 60000,
		env: { ...process.env, TMPDIR: tmp, TEMP: tmp, TMP: tmp },
	});
	assert.equal(r.status, 0, r.stderr);
	assert.deepEqual(fs.readdirSync(tmp).filter((n) => n.startsWith('unit-check-')), []);
});

// why: catches a test file that never exits stalling the check with no budget.
test('review: a test file that never exits is a timed out fault within 20 seconds', () => {
	const dir = repo();
	const hang = commit(dir, 'test: add a case that never resolves', { 'tests/hang.test.mjs': HANG_FILE });
	const started = Date.now();
	const r = spawnSync(NODE, [MODULE, 'base..HEAD', '--repo', dir, '--timeout', '5000'], { encoding: 'utf8', timeout: 60000 });
	const took = Date.now() - started;
	assert.equal(r.status, 1, r.stderr);
	assert.ok(took < 20000, `the run took ${took} ms`);
	faultFor(r, hang, /timed out/);
	assert.ok(r.stderr.includes('tests/hang.test.mjs'), r.stderr);
});

// why: catches a loop-named test with a template literal never matching its TAP line.
test('review: a red then green pair built from loop-named tests exits 0', () => {
	const dir = repo();
	commit(dir, 'test: add the loop cases', { 'tests/add.test.mjs': LOOP_RED_FILE });
	featCommit(dir);
	const r = runCheck(dir);
	assert.equal(r.status, 0, r.stderr);
});

// why: catches a passing loop-named test added alone passing unflagged.
test('review: a test commit adding only a passing loop test faults for use retest', () => {
	const dir = repo();
	const loop = commit(dir, 'test: add the passing loop cases', { 'tests/add.test.mjs': LOOP_KEEP_FILE });
	const r = runCheck(dir);
	assert.equal(r.status, 1, r.stderr);
	faultFor(r, loop, /use retest:/);
});

// why: catches a new passing test marked by its why line counted as an old test.
test('review: a new failing test with a why line and blank line after a passing test is a good pair', () => {
	const dir = repo();
	commit(dir, 'test: add a case after a why line', {
		'tests/add.test.mjs': `${testFile(CASE_ONE)}\n// why: catches a new add case passing too early.\n\ntest("adds two numbers", () => { assert.equal(add(1, 2), 3); });\n`,
	});
	featCommit(dir);
	const r = runCheck(dir);
	assert.equal(r.status, 0, r.stderr);
});

// why: catches a red then green pair with a describe block read as no test.
test('review: a red then green pair with a test inside describe exits 0', () => {
	const dir = repo({ 'tests/add.test.mjs': nestedFile(CASE_ONE) });
	commit(dir, 'test: add a nested red case', { 'tests/add.test.mjs': nestedFile(CASE_ONE, ADDS) });
	featCommit(dir);
	const r = runCheck(dir);
	assert.equal(r.status, 0, r.stderr);
});

// why: catches a passing nested test added alone passing unflagged.
test('review: a test commit adding only a passing nested test faults for use retest', () => {
	const dir = repo({ 'tests/add.test.mjs': nestedFile(CASE_ONE) });
	const nested = commit(dir, 'test: add a nested passing case', {
		'tests/add.test.mjs': nestedFile(CASE_ONE, ['keeps the second', 'assert.equal(add(5, 0), 5);']),
	});
	const r = runCheck(dir);
	assert.equal(r.status, 1, r.stderr);
	faultFor(r, nested, /use retest:/);
});

// why: catches a test name with a hash or escaped quote never matching its TAP line.
test('review: test names with a hash and an escaped quote match their TAP results', () => {
	const dir = repo();
	commit(dir, 'test: add two named cases', { 'tests/add.test.mjs': ESCAPE_FILE });
	featCommit(dir);
	const r = runCheck(dir);
	assert.equal(r.status, 0, r.stderr);
});

// why: catches a test skipped on the green tree counted as passing.
test('review: a test skipped on the green tree is a fault, skipped after the code', () => {
	const dir = repo();
	redCommit(dir, SKIP_FILE);
	const feat = commit(dir, 'feat: add two numbers', { 'src/add.mjs': GOOD_SRC, 'src/flag.mjs': 'export const flag = true;\n' });
	const r = runCheck(dir);
	assert.equal(r.status, 1, r.stderr);
	faultFor(r, feat, /skipped after the code/);
});

// why: catches a first test commit passing early unchecked behind a second one.
test('review: two test commits before a feat: the first one passing early faults', () => {
	const dir = repo();
	const first = redCommit(dir, testFile(CASE_ONE, ['first early', 'assert.equal(add(4, 0), 4);'], ADDS));
	redCommit(dir, testFile(CASE_ONE, ['first early', 'assert.equal(add(4, 0), 4);'], ADDS, ['second red', 'assert.equal(add(1, 1), 2);']));
	featCommit(dir);
	const r = runCheck(dir);
	assert.equal(r.status, 1, r.stderr);
	faultFor(r, first, /passed before the code/);
});

// control: passes on the current module; pins that a mixed commit resets the red window.
// why: catches a mixed commit between a red and its feat leaving the feat with a red it should not have.
test('review: a mixed commit resets the red window, so the feat faults no red', () => {
	const dir = repo();
	redCommit(dir);
	const mixed = commit(dir, 'chore: tidy add and its test', { 'src/add.mjs': `${BASE_SRC}\n`, 'tests/add.test.mjs': `${RED_FILE}// tidy\n` });
	const feat = featCommit(dir);
	const r = runCheck(dir);
	assert.equal(r.status, 1, r.stderr);
	faultFor(r, mixed, /mixed/);
	faultFor(r, feat, /no red commit before it/);
});

// control: passes on the current module; pins that a swapped passing test name is caught.
// why: guards rule:test-integrity (a refactor that swaps one passing test name for another faults).
test('review: a refactor that swaps one passing test name for another faults', () => {
	const dir = repo({ 'tests/add.test.mjs': testFile(['keeps the first operand', 'assert.equal(add(4, 9), 4);'], ADDS) });
	commit(dir, 'retest: add a comment to the add tests', {
		'tests/add.test.mjs': `${testFile(['keeps the first operand', 'assert.equal(add(4, 9), 4);'], ADDS)}// note\n`,
	});
	const refactor = commit(dir, 'refactor: move to a plain sum', { 'src/add.mjs': GOOD_SRC });
	const r = runCheck(dir);
	assert.equal(r.status, 1, r.stderr);
	faultFor(r, refactor, /refactor changed which tests pass/);
});

// control: passes on the current module; pins the exit 2 for a range with no double dot.
// why: catches a range with no double dot read as a valid range.
test('review: a range with no double dot exits 2', () => {
	const dir = repo();
	redCommit(dir);
	featCommit(dir);
	const r = spawnSync(NODE, [MODULE, 'base', '--repo', dir], { encoding: 'utf8', timeout: 60000 });
	assert.equal(r.status, 2, r.stderr);
});

// why: catches a test-only commit of an unchecked type passing with no retest.
for (const type of ['chore', 'docs', 'build', 'ci']) {
	test(`review: a ${type}: commit changing only test files faults for use retest`, () => {
		const dir = repo();
		const only = commit(dir, `${type}: add a passing case to the add tests`, { 'tests/add.test.mjs': testFile(CASE_ONE, ['keeps case two', 'assert.equal(add(5, 0), 5);']) });
		const r = runCheck(dir);
		assert.equal(r.status, 1, r.stderr);
		faultFor(r, only, /use retest:/);
	});
}

// why: catches a test commit deleting a block passing beside a new red test.
test('review: a test commit that deletes a test block faults for use retest even beside a red test', () => {
	const dir = repo({ 'tests/add.test.mjs': testFile(CASE_ONE, ['to delete', 'assert.equal(add(6, 0), 6);']) });
	const drop = commit(dir, 'test: drop one case and add the sum', { 'tests/add.test.mjs': testFile(CASE_ONE, ADDS) });
	const r = runCheck(dir);
	assert.equal(r.status, 1, r.stderr);
	faultFor(r, drop, /use retest:/);
});

// why: catches a merge commit in a range read as an ordinary commit.
test('review: a range holding a merge commit exits 2 and names the merge', () => {
	const dir = repo();
	gitOut(dir, 'checkout', '-q', '-b', 'side');
	commit(dir, 'chore: side change', { 'docs/side.md': 'side\n' });
	gitOut(dir, 'checkout', '-q', 'main');
	commit(dir, 'chore: main change', { 'docs/main.md': 'main\n' });
	gitOut(dir, '-c', 'user.name=t', '-c', 'user.email=t@t', 'merge', '-q', '--no-ff', '-m', 'merge side', 'side');
	const merge = gitOut(dir, 'rev-parse', '--short', 'HEAD');
	const r = runCheck(dir);
	assert.equal(r.status, 2, r.stderr);
	assert.ok(r.stderr.includes(merge) && /merge/i.test(r.stderr), r.stderr);
});

// why: guards rule:test-integrity (usage text names the node:test scope of the tool).
test('review: usage text with no arguments says the tool covers node:test projects', () => {
	const r = spawnSync(NODE, [MODULE], { encoding: 'utf8', timeout: 60000 });
	assert.equal(r.status, 2, r.stderr);
	assert.match(r.stderr, /node:test/);
});

// ---- round 3 rows: root paths, deleted touched tests, fixtures, regex, names on next line, comments ----
const ADDS_LINE = 'test("adds two numbers", () => { assert.equal(add(1, 2), 3); });\n';
const MULTI_LINE = "test('multi line body', () => {\n\tconst sum = add(4, 0);\n\tassert.equal(sum, 4);\n});\n";
const REGEX_BASE = String.raw`import { test } from 'node:test';
import assert from 'node:assert/strict';
import { add } from '../src/add.mjs';
${'te' + 'st'}('parses a paren', () => { assert.match('(', /\(/); });
${'te' + 'st'}("add case one", () => { assert.equal(add(4, 0), 4); });
`;
const WHY_BASE = testFile(['first passing', 'assert.equal(add(4, 0), 4);']) + '// why: catches an old add case.\ntest("add case one", () => { assert.equal(add(4, 0), 4); });\n';
const FAKE_LINE = String.raw`const FAKE = "test('fake inside a string', () => {});";` + '\n';

// why: catches a test reading a source file from the project root failing on the pair.
test('review: a test reading a file from the project root is a good red then green pair', () => {
	const dir = repo();
	commit(dir, 'test: add a root-read case', {
		'tests/add.test.mjs': testFile(CASE_ONE)
			+ "test('reads the source from the project root', async () => { const { readFileSync } = await import('node:fs'); const { resolve } = await import('node:path'); const src = readFileSync(resolve('src/add.mjs'), 'utf8'); assert.ok(src.includes('return a + b')); });\n",
	});
	featCommit(dir);
	const r = runCheck(dir);
	assert.equal(r.status, 0, r.stderr);
});

// why: catches a test deleted later in the window reported as still failing on the feat.
test('review: a test deleted later in the window is not read on the feat', () => {
	const dir = repo();
	commit(dir, 'test: add a case that will be removed', { 'tests/add.test.mjs': testFile(CASE_ONE, ['gone soon', 'assert.equal(add(1, 2), 4);']) });
	const drop = commit(dir, 'test: remove the case and add a new red', { 'tests/add.test.mjs': testFile(CASE_ONE, ADDS) });
	const feat = featCommit(dir);
	const r = runCheck(dir);
	assert.equal(r.status, 1, r.stderr);
	faultFor(r, drop, /use retest:/);
	const featLines = faultLines(r).filter((l) => l.includes(feat));
	assert.ok(featLines.every((l) => !l.includes('gone soon')), r.stderr);
});

// why: catches a test( call inside a fixture string read as a real test of the file.
test('review: a test( call inside a fixture string is not read as a test', () => {
	const dir = repo();
	commit(dir, 'test: add a fixture string and a red case', { 'tests/add.test.mjs': testFile(CASE_ONE, ADDS) + FAKE_LINE });
	featCommit(dir);
	const r = runCheck(dir);
	assert.equal(r.status, 0, r.stderr);
});

// why: catches an import added above the first test counted as part of that test.
test('review: an import added above the first test is not part of that test', () => {
	const dir = repo();
	commit(dir, 'test: add an import and a red case', { 'tests/add.test.mjs': `import fs from 'node:fs';\n${testFile(CASE_ONE, ADDS)}` });
	featCommit(dir);
	const r = runCheck(dir);
	assert.equal(r.status, 0, r.stderr);
});

// control: passes on the current code; pins that a lone-paren regex does not hide a later test.
// why: catches a regex with a lone paren swallowing a later passing test unflagged.
test('review: a regex with a lone paren does not swallow a later passing test', () => {
	const dir = repo({ 'tests/add.test.mjs': REGEX_BASE });
	const after = commit(dir, 'test: add a case after the regex', { 'tests/add.test.mjs': `${REGEX_BASE}test("keeps after the regex", () => { assert.equal(add(4, 0), 4); });\n` });
	const r = runCheck(dir);
	assert.equal(r.status, 1, r.stderr);
	faultFor(r, after, /use retest:/);
});

// why: catches a test whose name sits on the next line never read as a test.
test('review: a test whose name sits on the next line is a good red then green pair', () => {
	const dir = repo();
	commit(dir, 'test: add a red case with the name on its own line', {
		'tests/add.test.mjs': `${testFile(CASE_ONE)}test(\n\t'adds on its own line',\n\t() => { assert.equal(add(1, 2), 3); },\n);\n`,
	});
	featCommit(dir);
	const r = runCheck(dir);
	assert.equal(r.status, 0, r.stderr);
});

// control: passes on the current code; pins that a multi-line body is not touched by a new test.
// why: catches a multi-line test body before a new red test breaking the pair.
test('review: a multi-line test body followed by a new red test is a good pair', () => {
	const dir = repo({ 'tests/add.test.mjs': testFile(CASE_ONE) + MULTI_LINE });
	commit(dir, 'test: add a red case after a multi-line body', { 'tests/add.test.mjs': testFile(CASE_ONE) + MULTI_LINE + ADDS_LINE });
	featCommit(dir);
	const r = runCheck(dir);
	assert.equal(r.status, 0, r.stderr);
});

// why: catches a reworded why line on an old test counted as a change to that test.
test('review: a reworded why line on an old test beside a new red test is a good pair', () => {
	const dir = repo({ 'tests/add.test.mjs': WHY_BASE });
	commit(dir, 'test: reword the why line and add a red case', {
		'tests/add.test.mjs': WHY_BASE.replace('catches an old add case.', 'catches an old add case, reworded.') + ADDS_LINE,
	});
	featCommit(dir);
	const r = runCheck(dir);
	assert.equal(r.status, 0, r.stderr);
});

// why: catches unit-check TAP YAML with ERR_ASSERTION read as a plain failure or a crash
test('unit-check TAP YAML with ERR_ASSERTION', async () => {
	const mod = await import(new URL('../user/kit-tools/unit-check.mjs', import.meta.url).href);
	assert.equal(typeof mod.parseTap, 'function');
	const tap = [
		'TAP version 13',
		'not ok 1 - wrong sum',
		'  ---',
		'  duration_ms: 0.4',
		"  failureType: 'testCodeFailure'",
		"  error: 'Expected values to be strictly equal'",
		"  code: 'ERR_ASSERTION'",
		"  name: 'AssertionError'",
		'  ...',
		'not ok 2 - bad call',
		'  ---',
		'  duration_ms: 0.3',
		"  failureType: 'testCodeFailure'",
		"  error: 'x is not a function'",
		"  code: 'ERR_TEST_FAILURE'",
		"  name: 'TypeError'",
		'  ...',
		'not ok 3 - bare failure',
		'ok 4 - fine',
		'ok 5 - later # SKIP not now',
		'',
	].join('\n');
	const states = mod.parseTap(tap);
	assert.equal(states.get('wrong sum'), 'assertion');
	assert.equal(states.get('bad call'), 'crash');
	assert.equal(states.get('bare failure'), 'fail');
	assert.equal(states.get('fine'), 'pass');
	assert.equal(states.get('later'), 'skip');
});

// why: catches sortRetestExpectation with nested parens in another order giving unequal lists
test('sortRetestExpectation with nested parens in another order', async () => {
	const mod = await import(new URL('../user/kit-tools/unit-check.mjs', import.meta.url).href);
	assert.equal(typeof mod.sortRetestExpectation, 'function');
	const one = mod.sortRetestExpectation('a(b, c(d, e)), f, g(h)');
	assert.deepEqual(one, ['a(b, c(d, e))', 'f', 'g(h)']);
	assert.deepEqual(mod.sortRetestExpectation('g(h), a(b, c(d, e)), f'), one);
	assert.notDeepEqual(mod.sortRetestExpectation('a(b, c(d, e)), f, g(i)'), one);
	// Text after an inner call's close is still inside the outer call: a comma there is no split. A tracker that keeps one
	// inside flag, cleared at the first close, splits this part in two; a depth counter keeps it whole.
	assert.deepEqual(mod.sortRetestExpectation('a(b(c) x, y), f'), ['a(b(c) x, y)', 'f']);
	assert.deepEqual(mod.sortRetestExpectation('f, a(b(c) x, y)'), ['a(b(c) x, y)', 'f']);
});

// why: catches shouldSampleRerun called twice with one seed giving two different answers
test('shouldSampleRerun called twice with one seed', async () => {
	const mod = await import(new URL('../user/kit-tools/unit-check.mjs', import.meta.url).href);
	assert.equal(typeof mod.shouldSampleRerun, 'function');
	const names = Array.from({ length: 300 }, (_, i) => `t${i}`);
	for (const name of names) {
		assert.equal(mod.shouldSampleRerun('seed-a', name), mod.shouldSampleRerun('seed-a', name), name);
	}
	const picked = names.filter((name) => mod.shouldSampleRerun('seed-a', name));
	assert.ok(picked.length >= 15 && picked.length <= 45, `picked ${picked.length}`);
	const other = names.filter((name) => mod.shouldSampleRerun('seed-b', name));
	assert.notDeepEqual(other, picked);
});

// why: catches shouldSampleRerun over 300 names with one seed (U4c picks)
// planted: {"file":"user/kit-tools/unit-check.mjs","was":"% 10 === 0","to":"% 11 === 0"}
test('shouldSampleRerun over 300 names with one seed', async () => {
	const mod = await import(new URL('../user/kit-tools/unit-check.mjs', import.meta.url).href);
	assert.equal(typeof mod.shouldSampleRerun, 'function', 'shouldSampleRerun exists');
	const names = Array.from({ length: 300 }, (_, i) => `t${i}`);
	const picked = names.filter((name) => mod.shouldSampleRerun('seed-a', name));
	assert.deepEqual(picked, ['t5', 't8', 't12', 't31', 't33', 't100', 't111', 't124', 't134', 't137', 't148', 't150', 't173', 't177', 't179', 't185', 't189', 't194', 't201', 't222', 't227', 't229', 't235', 't240', 't263', 't271', 't279', 't291']);
	// Control: another seed picks another list.
	assert.notDeepEqual(names.filter((name) => mod.shouldSampleRerun('seed-b', name)), picked);
});

// why: catches unit-check TAP YAML with code ERR_ASSERTION and no name line (U4c read)
// planted: {"file":"user/kit-tools/unit-check.mjs","was":"=== 'ERR_ASSERTION'","to":"=== 'ERR_ASSERTIONX'"}
test('unit-check TAP YAML with code ERR_ASSERTION and no name line', async () => {
	const mod = await import(new URL('../user/kit-tools/unit-check.mjs', import.meta.url).href);
	assert.equal(typeof mod.parseTap, 'function', 'parseTap exists');
	const tap = [
		'TAP version 13',
		'not ok 1 - code only',
		'  ---',
		'  duration_ms: 0.4',
		"  failureType: 'testCodeFailure'",
		"  code: 'ERR_ASSERTION'",
		'  ...',
		'not ok 2 - other code only',
		'  ---',
		'  duration_ms: 0.3',
		"  failureType: 'testCodeFailure'",
		"  code: 'ERR_TEST_FAILURE'",
		'  ...',
		'',
	].join('\n');
	const states = mod.parseTap(tap);
	assert.equal(states.get('code only'), 'assertion');
	// Control: a different code with no name line stays a plain failure.
	assert.equal(states.get('other code only'), 'fail');
});

// why: catches H1 count-gate.mjs closes initial count at first feat, allows at most 2 paired test-fix rounds and retest commits, and blocks backfill or trailing orphan test commits (U2 B4-5)
test('H1 count-gate.mjs closes initial count at first feat, allows at most 2 paired test-fix rounds and retest commits, and blocks backfill or trailing orphan test commits', async () => {
	const crypto = await import('node:crypto');
	const mod = await import(new URL('../user/kit-tools/count-gate.mjs', import.meta.url).href);
	assert.equal(typeof mod.countGate, 'function', 'countGate exists');
	const HEAD = '| Id | Title | Files (exact; mark new files) | Tests to write first, and the failure each must show | Done when | Risk | Tester | Runs | Built by |';
	const ROW = '| U1 | t | `src/add.mjs`, `tests/add.test.mjs` | one<br>two | x | low | | alone | builder |';
	const planDir = kitTemp.makeTemp('unit-check-plan-');
	const plan = path.join(planDir, 'plan.md');
	fs.writeFileSync(plan, ['# Batch plan - x', '', '## Units', '', HEAD, '|---|---|---|---|---|---|---|---|---|', ROW, '', '## Collision list', ''].join('\n'));
	fs.writeFileSync(`${plan}.locks.json`, JSON.stringify({ U1: crypto.createHash('sha256').update(ROW).digest('hex') }));
	// Each scenario is a list of steps after the repo's base commit; the unit's locked row has 2 Tests lines.
	const scenario = (steps) => {
		const dir = repo();
		const cases = [CASE_ONE];
		let src = GOOD_SRC;
		let round = 0;
		const doStep = {
			red2: () => { cases.push(ADDS, NEGS); commit(dir, 'test: add two cases', { 'tests/add.test.mjs': testFile(...cases) }); },
			red1: () => { cases.push(ADDS); commit(dir, 'test: add one case', { 'tests/add.test.mjs': testFile(...cases) }); },
			feat: () => commit(dir, 'feat: add two numbers', { 'src/add.mjs': src }),
			test: () => { round++; cases.push([`extra ${round}`, 'assert.equal(add(0, 0), 0);']); commit(dir, `test: extra case ${round}`, { 'tests/add.test.mjs': testFile(...cases) }); },
			fix: () => { src += `// round ${round}\n`; commit(dir, `fix: handle extra case ${round}`, { 'src/add.mjs': src }); },
			feat2: () => { src += '// late\n'; commit(dir, 'feat: late addition', { 'src/add.mjs': src }); },
			retest: () => { cases[0] = ['add case one', 'assert.equal(add(5, 0), 5);']; commit(dir, 'retest: reword the first case', { 'tests/add.test.mjs': testFile(...cases) }); },
		};
		for (const s of steps) doStep[s]();
		const hashes = gitOut(dir, 'rev-list', '--reverse', 'base..HEAD').split('\n').filter(Boolean);
		return mod.countGate(dir, hashes, plan, 'U1');
	};
	// The plain good history is clean, so a fault below is the rule under test and not the fixture.
	assert.deepEqual(scenario(['red2', 'feat']), [], 'red then feat with the locked count is clean');
	// Paired post-feat rounds (test: then fix:) do not count against the initial lock, up to 2 of them.
	assert.deepEqual(scenario(['red2', 'feat', 'test', 'fix']), [], 'one paired round after feat is allowed');
	assert.deepEqual(scenario(['red2', 'feat', 'test', 'fix', 'test', 'fix']), [], 'two paired rounds after feat are allowed');
	const third = scenario(['red2', 'feat', 'test', 'fix', 'test', 'fix', 'test', 'fix']);
	assert.ok(third.some((f) => /round/i.test(f)), `a third paired round is refused naming rounds, got ${JSON.stringify(third)}`);
	// A retest: commit after feat is exempt from the count.
	assert.deepEqual(scenario(['red2', 'feat', 'retest']), [], 'a retest: commit after feat is not counted');
	// Backfill: the initial red short of the locked count, topped up by a test: after feat.
	const backfill = scenario(['red1', 'feat', 'test', 'fix']);
	assert.ok(backfill.some((f) => /backfill/i.test(f)), `a count topped up after feat is refused as backfill, got ${JSON.stringify(backfill)}`);
	// A trailing test: commit with no fix: after it is an orphan.
	const orphan = scenario(['red2', 'feat', 'test']);
	assert.ok(orphan.some((f) => /orphan/i.test(f)), `a trailing test: with no fix: is refused as an orphan, got ${JSON.stringify(orphan)}`);
	// A second feat: after the first is a late feat.
	const late = scenario(['red2', 'feat', 'feat2']);
	assert.ok(late.some((f) => /feat/i.test(f)), `a second feat: commit is refused, got ${JSON.stringify(late)}`);
});

// why: catches H2 unit-check.mjs supports bounded --workers, default hybrid-sharded mode, and HMAC-gated --mode kit-only via kit-precheck-pass.jsonl (U2 B4-5)
test('H2 unit-check.mjs supports bounded --workers, default hybrid-sharded mode, and HMAC-gated --mode kit-only via kit-precheck-pass.jsonl', async () => {
	const { createRequire } = await import('node:module');
	const crypto = await import('node:crypto');
	const { recordName } = createRequire(import.meta.url)('../user/kit-tools/kit-launch.cjs');
	assert.equal(typeof recordName, 'function', 'recordName exists');
	const home = path.join(kitTemp.makeTemp('unit-check-home-'), '.claude');
	const dir = repo();
	redCommit(dir);
	featCommit(dir);
	const run = (...extra) => spawnSync(process.execPath, [MODULE, 'base..HEAD', '--repo', dir, ...extra], { encoding: 'utf8', env: { ...process.env, KIT_CLAUDE_HOME: home, CLAUDE_CONFIG_DIR: home } });
	// Workers: a bounded pool, a whole number from 1 to min(cpus, 8).
	const two = run('--workers', '2');
	assert.equal(two.status, 0, `--workers 2 is accepted on a good range: ${two.stderr}`);
	for (const bad of ['0', '9', 'abc', '1.5', '-1']) {
		const r = run('--workers', bad);
		assert.equal(r.status, 2, `--workers ${bad} is bad use: ${r.stderr}`);
		assert.match(r.stderr, /workers/i);
	}
	// Mode: hybrid-sharded is the default and may be named; an unknown mode is bad use.
	const hybrid = run('--mode', 'hybrid-sharded');
	assert.equal(hybrid.status, 0, `--mode hybrid-sharded is accepted: ${hybrid.stderr}`);
	const unknown = run('--mode', 'bogus');
	assert.equal(unknown.status, 2, `an unknown --mode is bad use: ${unknown.stderr}`);
	// Hybrid-sharded runs the whole file set after the code: five test files, four of them (a to d) untouched by the unit.
	// The unit's feat: fixes add; in the broken repo it also breaks shared(), which only the untouched tests/d.test.mjs reads.
	const SHARED_BASE = 'export function add(a, b) {\n\treturn a;\n}\nexport function shared() {\n\treturn 1;\n}\n';
	const sharedSrc = (sum, one) => `export function add(a, b) {\n\treturn ${sum};\n}\nexport function shared() {\n\treturn ${one};\n}\n`;
	const okTest = (name) => "import { test } from 'node:test';\nimport assert from 'node:assert/strict';\ntest('" + name + " ok', () => { assert.equal(1, 1); });\n";
	const sharedTest = (name) => `import { test } from 'node:test';\nimport assert from 'node:assert/strict';\nimport { shared } from '../src/add.mjs';\ntest('${name} sees shared one', () => { assert.equal(shared(), 1); });\n`;
	const multi = (feat) => {
		const m = repo({ 'src/add.mjs': SHARED_BASE, 'tests/a.test.mjs': okTest('a'), 'tests/b.test.mjs': okTest('b'), 'tests/c.test.mjs': okTest('c'), 'tests/d.test.mjs': sharedTest('d') });
		redCommit(m);
		featCommit(m, feat);
		return m;
	};
	const runIn = (d, ...extra) => spawnSync(process.execPath, [MODULE, 'base..HEAD', '--repo', d, ...extra], { encoding: 'utf8', env: { ...process.env, KIT_CLAUDE_HOME: home, CLAUDE_CONFIG_DIR: home } });
	const passing = multi(sharedSrc('a + b', 1));
	const byDefault = runIn(passing);
	assert.equal(byDefault.status, 0, `the default mode passes a good 5-file repo: ${byDefault.stderr}`);
	const sharded = runIn(passing, '--mode', 'hybrid-sharded', '--workers', '2');
	assert.equal(sharded.status, 0, `hybrid-sharded with 2 workers passes a good 5-file repo: ${sharded.stderr}`);
	const broken = runIn(multi(sharedSrc('a + b', 2)), '--mode', 'hybrid-sharded', '--workers', '2');
	assert.equal(broken.status, 1, `a feat that breaks shared() fails the untouched tests/d.test.mjs after the code: ${broken.stdout}${broken.stderr}`);
	assert.match(broken.stderr, /d\.test|shared/);
	// kit-only needs an HMAC-verified pass receipt for the live HEAD in the git common dir.
	const common = path.join(dir, '.git');
	const keyDir = path.join(home, 'kit-guard', recordName(dir));
	fs.mkdirSync(keyDir, { recursive: true });
	const key = crypto.randomBytes(32);
	fs.writeFileSync(path.join(keyDir, 'red-run.key'), key, { mode: 0o600 });
	const sign = (row, k) => {
		const body = {};
		for (const f of Object.keys(row).filter((x) => x !== 'hmac').sort()) body[f] = row[f];
		return { ...row, hmac: crypto.createHmac('sha256', k).update(JSON.stringify(body)).digest('hex') };
	};
	const live = gitOut(dir, 'rev-parse', 'HEAD');
	const stale = gitOut(dir, 'rev-parse', 'base');
	const AT = '2026-12-02T00:00:00.000Z';
	const row = { unit: 'U1', head: live, at: AT, alg: 'hmac-sha256' };
	const put = (r) => fs.writeFileSync(path.join(common, 'kit-precheck-pass.jsonl'), `${JSON.stringify(r)}\n`);
	const kitOnly = () => run('--mode', 'kit-only');
	const none = kitOnly();
	assert.notEqual(none.status, 0, 'kit-only with no receipt is refused');
	assert.match(none.stderr, /kit-only|precheck/i);
	const refused = {
		unsigned: row,
		tampered: { ...sign(row, key), at: '2026-12-03T00:00:00.000Z' },
		'wrong key': sign(row, crypto.randomBytes(32)),
		'stale head': sign({ ...row, head: stale }, key),
		'extra key': sign({ ...row, note: 'x' }, key),
	};
	for (const [name, r] of Object.entries(refused)) {
		put(r);
		const res = kitOnly();
		assert.notEqual(res.status, 0, `kit-only with a ${name} receipt is refused: ${res.stdout}${res.stderr}`);
	}
	put(sign(row, key));
	const ok = kitOnly();
	assert.equal(ok.status, 0, `kit-only with a signed receipt at HEAD passes: ${ok.stderr}`);
});

// why: catches unit-check.mjs adds plantsOfTest and verifyPlantedForTest matching test-check.mjs // planted: mutation proofs (U2 B4-5)
test('unit-check.mjs adds plantsOfTest and verifyPlantedForTest matching test-check.mjs // planted: mutation proofs', async () => {
	const mod = await import(new URL('../user/kit-tools/unit-check.mjs', import.meta.url).href);
	assert.equal(typeof mod.plantsOfTest, 'function', 'plantsOfTest exists');
	assert.equal(typeof mod.verifyPlantedForTest, 'function', 'verifyPlantedForTest exists');
	const TAG = ['//', 'planted:'].join(' ');
	const plant = (o) => `${TAG} ${JSON.stringify(o)}`;
	const good = { file: 'src/add.mjs', was: 'return a + b;', to: 'return a - b;' };
	const BODY = ["test('adds two numbers', () => {", '\tassert.equal(add(1, 2), 3);', '});', ''];
	const withHead = (...lines) => [...lines, ...BODY].join('\n');
	// plantsOfTest reads the tags in the comment head: parsed objects, null for a tag that is not JSON naming file, was and to.
	assert.deepEqual(mod.plantsOfTest(withHead('// why: catches a wrong sum', plant(good))), [good]);
	assert.deepEqual(mod.plantsOfTest(withHead(plant(good), plant({ ...good, os: 'win32' }))), [good, { ...good, os: 'win32' }]);
	assert.deepEqual(mod.plantsOfTest(withHead(`${TAG} {not json`)), [null]);
	assert.deepEqual(mod.plantsOfTest(withHead(plant({ file: 'src/add.mjs', was: 'a' }))), [null]);
	assert.deepEqual(mod.plantsOfTest(withHead('// why: no tag')), []);
	// A tag inside the test's body is no tag of the head.
	assert.deepEqual(mod.plantsOfTest(["test('t', () => {", `\t${TAG} ${JSON.stringify(good)}`, '});', ''].join('\n')), []);
	// verifyPlantedForTest(root, testFile, testName): the faults of the test's planted proof, [] when each planted bug turns it red.
	const root = kitTemp.makeTemp('unit-check-plant-');
	const SRC = 'export function add(a, b) {\n\treturn a + b;\n}\n';
	fs.mkdirSync(path.join(root, 'src'), { recursive: true });
	fs.mkdirSync(path.join(root, 'tests'), { recursive: true });
	fs.writeFileSync(path.join(root, 'src/add.mjs'), SRC);
	const writeTest = (...lines) => fs.writeFileSync(path.join(root, 'tests/add.test.mjs'), ["import { test } from 'node:test';", "import assert from 'node:assert/strict';", "import { add } from '../src/add.mjs';", withHead(...lines)].join('\n'));
	const verify = () => mod.verifyPlantedForTest(root, 'tests/add.test.mjs', 'adds two numbers');
	writeTest(plant(good));
	const proven = verify();
	assert.deepEqual(proven, [], 'a planted bug the test catches leaves no fault');
	assert.equal(fs.readFileSync(path.join(root, 'src/add.mjs'), 'utf8'), SRC, 'the planted source is restored after the proof');
	writeTest(plant({ ...good, was: 'return a * b;' }));
	assert.ok(verify().some((f) => /not found once/.test(f)), 'a was text that is not in the file once is a fault');
	writeTest(plant({ ...good, to: 'return b + a;' }));
	assert.ok(verify().some((f) => /passes with its planted bug/.test(f)), 'a planted bug the test survives is a fault');
	writeTest(`${TAG} {not json`);
	assert.ok(verify().some((f) => /not JSON/.test(f)), 'a tag that is not JSON is a fault');
	assert.equal(fs.readFileSync(path.join(root, 'src/add.mjs'), 'utf8'), SRC, 'the source is untouched after every proof');
});

// why: guards rule:test-value (Intake #27 U0a Security Hybrid in unit-check.mjs: auto-proof with stop-on-first-kill for general JS, planted tag on security paths)
test('U4 unit-check autoProveForTest proves a general JS test by its first assertion kill, refuses a crash-only proof, and routes a security path to a planted tag', async (t) => {
	assert.match(fs.readFileSync(path.resolve('user/kit-tools/unit-check.mjs'), 'utf8'), /export function autoProveForTest/);
	const mod = await import(new URL('../user/kit-tools/unit-check.mjs', import.meta.url).href);
	const tree = (files) => {
		const root = kitTemp.makeTemp('unit-check-auto-');
		for (const [rel, text] of Object.entries(files)) {
			fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
			fs.writeFileSync(path.join(root, rel), text);
		}
		return root;
	};
	const HEAD = ["import { test } from 'node:test';", "import assert from 'node:assert/strict';", "import { createRequire } from 'node:module';"];

	// why: catches an auto-proof that keeps flipping after the first kill (B3-04 ran 5,488 ms where stop-on-first-kill took 1,119 ms) or leaves a flip in the source
	await t.test('a general JS test is proved on its first assertion kill and the source is restored', () => {
		assert.equal(typeof mod.autoProveForTest, 'function', 'unit-check.mjs exports autoProveForTest');
		const SRC = 'exports.isPos = (x) => x > 0;\nexports.isNeg = (x) => x < 0;\nexports.isBig = (x) => x > 10;\n';
		const root = tree({
			'src/g.cjs': SRC,
			'tests/g.test.mjs': [...HEAD, "const g = createRequire(import.meta.url)('../src/g.cjs');", "test('pos', () => { assert.equal(g.isPos(1), true); assert.equal(g.isNeg(-1), true); assert.equal(g.isBig(11), true); });", ''].join('\n'),
		});
		const r = mod.autoProveForTest(root, 'tests/g.test.mjs', 'pos', ['src/g.cjs']);
		assert.equal(r.route, 'auto');
		assert.deepEqual(r.faults, [], JSON.stringify(r));
		assert.equal(r.flipsRun, 1, 'the run stops at the first flip that kills');
		assert.equal(fs.readFileSync(path.join(root, 'src/g.cjs'), 'utf8'), SRC, 'the source is restored');
	});

	// why: catches ADV-3: a test whose only flips crash it (TypeError) auto-proved as if it had caught a bug on an assertion
	await t.test('a test whose flips only crash it is not proved', () => {
		const SRC = 'exports.mk = (x) => { return { n: x }; };\n';
		const root = tree({
			'src/m.cjs': SRC,
			'tests/m.test.mjs': [...HEAD, "const m = createRequire(import.meta.url)('../src/m.cjs');", "test('mk', () => { const n = m.mk(3).n; assert.ok(n !== null); });", ''].join('\n'),
		});
		const r = mod.autoProveForTest(root, 'tests/m.test.mjs', 'mk', ['src/m.cjs']);
		assert.equal(r.route, 'auto');
		assert.ok(r.faults.length > 0, `a crash-only flip proved the test: ${JSON.stringify(r)}`);
		assert.equal(fs.readFileSync(path.join(root, 'src/m.cjs'), 'utf8'), SRC, 'the source is restored');
	});

	// why: catches ADV-4: a hollow guard test auto-proved by a lucky flip instead of the planted invariant a security path needs
	await t.test('a security path is routed to a planted tag and no flip is run', () => {
		const SRC = 'exports.on = (x) => x > 0;\n';
		const root = tree({
			'user/kit-hooks/hold-mode.cjs': SRC,
			'tests/hm.test.mjs': [...HEAD, "const hm = createRequire(import.meta.url)('../user/kit-hooks/hold-mode.cjs');", "test('on', () => { assert.equal(hm.on(1), true); });", ''].join('\n'),
		});
		const r = mod.autoProveForTest(root, 'tests/hm.test.mjs', 'on', ['user/kit-hooks/hold-mode.cjs']);
		assert.equal(r.route, 'planted');
		assert.equal(r.flipsRun, 0, 'no flip is run on a security path');
		assert.ok(r.faults.some((f) => f.includes(['//', 'planted:'].join(' '))), `the fault names the planted tag: ${JSON.stringify(r)}`);
		assert.equal(fs.readFileSync(path.join(root, 'user/kit-hooks/hold-mode.cjs'), 'utf8'), SRC);
	});

	// why: catches the unit-check route table drifting from test-check.mjs's, so one tool auto-proves what the other demands a planted tag for
	await t.test('proofRoute matches the test-check.mjs table', () => {
		assert.equal(typeof mod.proofRoute, 'function', 'unit-check.mjs exports proofRoute');
		const ROUTES = [
			[['src/a.cjs'], 'auto'],
			[['src/a.cjs', 'project/.claude/kit-temp.cjs', 'tests/harness.mjs'], 'auto'],
			[['user/kit-tools/ci-fix.mjs'], 'auto'],
			[['user/kit-hooks/guard-bash.cjs'], 'planted'],
			[['project/.claude/guard.cjs'], 'planted'],
			[['project/.claude/owner-proof.cjs'], 'planted'],
			[['user/kit-tools/agy-adapter.mjs'], 'planted'],
			[['user/kit-hooks/agent-model.cjs'], 'planted'],
			[['user/kit-tools/kit-launch.cjs'], 'planted'],
			[['user/kit-tools/plugin-launch.cjs'], 'planted'],
			[['user/kit-hooks/edit-fence.cjs'], 'planted'],
			[['user/kit-hooks/why-rule.cjs'], 'planted'],
			[['src/hold-mode.cjs'], 'planted'],
			[['user/kit-hooks/test-scope.cjs'], 'planted'],
			[['user/kit-hooks/ci-fix.cjs'], 'planted'],
			[['.githooks/pre-push'], 'planted'],
			[['project/.githooks/commit-msg'], 'planted'],
			[[], 'planted'],
			[['kit.config.json'], 'planted'],
			[['tests/harness.mjs', 'project/.claude/kit-temp.cjs'], 'planted'],
			[['src/a.cjs', 'user/kit-hooks/guard-read.cjs'], 'planted'],
		];
		for (const [reached, want] of ROUTES) assert.equal(mod.proofRoute('tests/x.test.mjs', reached), want, `${JSON.stringify(reached)} routes ${want}`);
	});

	// why: catches autoProveForTest passing an already-red test, failing on Windows backslashes in reached/only, or flipping string literals
	await t.test('M-S3 autoProveForTest checks baseline pass, normalizes backslashes, and skips string-literal flips', () => {
		// 1. Baseline pass check: a test that already fails before any flip cannot be proved.
		const redRoot = tree({
			'src/r.cjs': 'exports.isPos = (x) => x > 0;\n',
			'tests/r.test.mjs': [...HEAD, "const r = createRequire(import.meta.url)('../src/r.cjs');", "test('already red', () => { assert.equal(r.isPos(1), false); });", ''].join('\n'),
		});
		const redRes = mod.autoProveForTest(redRoot, 'tests/r.test.mjs', 'already red', ['src/r.cjs']);
		assert.equal(redRes.flipsRun, 0, 'no flip runs when the baseline test already fails');
		assert.equal(redRes.kill, null);
		assert.ok(redRes.faults.some((f) => /unflipped|pass/i.test(f)), JSON.stringify(redRes));

		// 2. Backslash normalization on reached, testFile and only.
		const winRoot = tree({
			'tests/harness.mjs': 'export const ok = true;\n',
			'project/.claude/kit-temp.cjs': 'module.exports = { ok: true };\n',
			'src/w.cjs': 'exports.isPos = (x) => x > 0;\nexports.unused = (x) => x < 0;\n',
			'tests/w.test.mjs': [...HEAD, "const w = createRequire(import.meta.url)('../src/w.cjs');", "test('win', () => { assert.equal(w.isPos(1), true); assert.equal(w.isPos(-1), false); });", ''].join('\n'),
		});
		const winRes = mod.autoProveForTest(
			winRoot,
			'tests\\w.test.mjs',
			'win',
			['tests\\harness.mjs', 'project\\.claude\\kit-temp.cjs', 'src\\w.cjs'],
			{ 'src\\w.cjs': new Set([1]) },
		);
		assert.deepEqual(winRes.faults, [], JSON.stringify(winRes));
		assert.equal(winRes.flipsRun, 1);
		assert.equal(winRes.kill, '> to <= at src/w.cjs:1');

		// 3. String-literal flips are skipped so they neither burn the 8-flip cap nor prove a string-echo test.
		const strLines = Array.from({ length: 10 }, (_, i) => `const s${i} = 'a === b && true || false > 0';`);
		const strRoot = tree({
			'src/s.cjs': [...strLines, 'exports.msg = () => s0;', 'exports.isPos = (x) => x > 0;', ''].join('\n'),
			'tests/s.test.mjs': [
				...HEAD,
				"const s = createRequire(import.meta.url)('../src/s.cjs');",
				"test('real check', () => { assert.equal(s.isPos(1), true); assert.equal(s.isPos(-1), false); });",
				"test('echo string', () => { assert.equal(s.msg(), 'a === b && true || false > 0'); });",
				'',
			].join('\n'),
		});
		const realRes = mod.autoProveForTest(strRoot, 'tests/s.test.mjs', 'real check', ['src/s.cjs']);
		assert.deepEqual(realRes.faults, [], `10 string lines burned maxFlips before reaching code: ${JSON.stringify(realRes)}`);
		assert.equal(realRes.flipsRun, 1, 'only the real code line was flipped');
		const echoRes = mod.autoProveForTest(strRoot, 'tests/s.test.mjs', 'echo string', ['src/s.cjs']);
		assert.ok(echoRes.faults.length > 0, `a string-literal flip falsely proved echo string: ${JSON.stringify(echoRes)}`);
	});
}); // U4

// why: catches missing --closure or --ci-parity flags in verify.mjs or replace-ref bypass during base parity unpack
test('U6 verify.mjs supports --closure, --base-parity, and --ci-parity with replace-ref guard and 11 checks', () => {
	const verifyScript = fileURLToPath(new URL('../scripts/verify.mjs', import.meta.url));
	const src = fs.readFileSync(verifyScript, 'utf8');
	assert.match(src, /--closure/, 'verify.mjs must support --closure');
	assert.match(src, /--base-parity/, 'verify.mjs must support --base-parity');
	assert.match(src, /--ci-parity/, 'verify.mjs must support --ci-parity');
	assert.match(src, /GIT_NO_REPLACE_OBJECTS/, 'verify.mjs --ci-parity must guard unpack with GIT_NO_REPLACE_OBJECTS=1');

	const dir = repo();
	const closure = spawnSync(process.execPath, [verifyScript, '--closure', '--json'], { cwd: dir, encoding: 'utf8' });
	assert.notEqual(closure.status, 2, `verify.mjs --closure exited 2 (unsupported): ${closure.stdout}${closure.stderr}`);

	const parity = spawnSync(process.execPath, [verifyScript, '--ci-parity', 'HEAD', '--json'], { cwd: dir, encoding: 'utf8' });
	assert.notEqual(parity.status, 2, `verify.mjs --ci-parity exited 2 (unsupported): ${parity.stdout}${parity.stderr}`);
	const combined = `${parity.stdout}\n${parity.stderr}`;
	assert.doesNotMatch(combined, /"id"\s*:\s*"build-record"/, '--ci-parity tracked-tree checks must exclude build-record');
});

// why: catches unit-check.mjs omitting #38 springboard formatting on failures or missing --ci-parity closeout support
test('U6 unit-check.mjs formats failures via springboard-core <=250B and supports --ci-parity closeout wiring', () => {
	const dir = repo();
	commit(dir, 'feat: mixed source and test change', { 'src/add.mjs': GOOD_SRC, 'tests/add.test.mjs': RED_FILE });

	const fail = spawnSync(process.execPath, [MODULE, 'base..HEAD', '--repo', dir], { encoding: 'utf8' });
	assert.equal(fail.status, 1, `expected fault exit 1: ${fail.stdout}${fail.stderr}`);
	const outLines = `${fail.stdout}\n${fail.stderr}`.split(/\r?\n/).filter(Boolean);
	const sbLine = outLines.find((l) => l.includes(' | at ') && l.includes(' | fix: ') && l.includes(' | next: '));
	assert.ok(sbLine, `unit-check failure must emit #38 springboard line (what | at | fix: | next:): ${fail.stdout}${fail.stderr}`);
	assert.ok(Buffer.byteLength(sbLine, 'utf8') <= 250, `springboard line exceeds 250 B (${Buffer.byteLength(sbLine, 'utf8')} B): ${sbLine}`);

	const parity = spawnSync(process.execPath, [MODULE, 'base..HEAD', '--repo', dir, '--ci-parity'], { encoding: 'utf8' });
	assert.notEqual(parity.status, 2, `unit-check.mjs must accept --ci-parity without usage error: ${parity.stdout}${parity.stderr}`);
});

// why: catches R2-F8 unit-check leaking BASE_SHA to child runs or silently skipping ci-parity on a kit tree when verify.mjs is absent
test('R2-F8 unit-check childEnv strips BASE_SHA and parityFaults fails closed on kit tree when verify.mjs is absent', async () => {
	const mod = await import(new URL('../user/kit-tools/unit-check.mjs', import.meta.url).href);
	assert.equal(typeof mod.childEnv, 'function', 'unit-check.mjs must export childEnv');
	assert.equal(typeof mod.parityFaults, 'function', 'unit-check.mjs must export parityFaults');
	const prev = process.env.BASE_SHA;
	process.env.BASE_SHA = 'HEAD';
	try {
		const env = mod.childEnv();
		assert.equal(env.BASE_SHA, undefined, 'childEnv must strip BASE_SHA');
		assert.equal(env.KIT_MAP_OFF, '1');
	} finally {
		if (prev === undefined) delete process.env.BASE_SHA;
		else process.env.BASE_SHA = prev;
	}

	const kitDir = kitTemp.makeTemp('r2f8-kit-');
	fs.mkdirSync(path.join(kitDir, 'scripts'), { recursive: true });
	fs.mkdirSync(path.join(kitDir, 'rules'), { recursive: true });
	fs.writeFileSync(path.join(kitDir, 'kit.config.json'), '{}\n');
	fs.writeFileSync(path.join(kitDir, 'scripts', 'kit.mjs'), 'export const x = 1;\n');
	const kitFaults = mod.parityFaults(kitDir, 'HEAD', '');
	assert.ok(kitFaults.length > 0 && /verify\.mjs is missing/i.test(kitFaults[0]), `kit tree with absent verify.mjs must fail closed: ${JSON.stringify(kitFaults)}`);

	const nonKitDir = kitTemp.makeTemp('r2f8-nonkit-');
	assert.deepEqual(mod.parityFaults(nonKitDir, 'HEAD', ''), [], 'non-kit tree with absent verify.mjs skips cleanly');

	const stubVerify = path.join(nonKitDir, 'verify.mjs');
	const outPath = path.join(nonKitDir, 'seen.json');
	fs.writeFileSync(stubVerify, `import fs from 'node:fs'; fs.writeFileSync(${JSON.stringify(outPath)}, JSON.stringify({ baseSha: process.env.BASE_SHA || null, args: process.argv.slice(2) }));\n`);
	process.env.BASE_SHA = 'HEAD';
	try {
		assert.deepEqual(mod.parityFaults(kitDir, 'abc1234', stubVerify), []);
	} finally {
		if (prev === undefined) delete process.env.BASE_SHA;
		else process.env.BASE_SHA = prev;
	}
	const seen = JSON.parse(fs.readFileSync(outPath, 'utf8'));
	assert.equal(seen.baseSha, null, 'verify.mjs child must not inherit BASE_SHA');
	assert.deepEqual(seen.args, ['--ci-parity', 'abc1234']);
});

// why: catches R12-F1 verify.mjs --ci-parity omitting commit author/committer ident check in names
test('R12-F1 verify.mjs --ci-parity names check catches AI author identity via name-check ident', () => {
	const verifyScript = fileURLToPath(new URL('../scripts/verify.mjs', import.meta.url));
	const dir = kitTemp.makeTemp('r12f1-ident-');
	const g = (...a) => spawnSync('git', ['-c', 'commit.gpgsign=false', ...a], { cwd: dir, encoding: 'utf8' });
	g('init', '-q', '-b', 'main');
	g('config', 'user.name', 'Owner');
	g('config', 'user.email', 'owner@example.com');
	fs.mkdirSync(path.join(dir, 'scripts'), { recursive: true });
	fs.mkdirSync(path.join(dir, 'rules'), { recursive: true });
	fs.mkdirSync(path.join(dir, 'project', '.claude'), { recursive: true });
	fs.writeFileSync(path.join(dir, 'kit.config.json'), '{}\n');
	fs.writeFileSync(path.join(dir, 'scripts', 'kit.mjs'), 'export function build() { return []; }\n');
	fs.copyFileSync(path.resolve('project/.claude/name-check.mjs'), path.join(dir, 'project', '.claude', 'name-check.mjs'));
	fs.copyFileSync(path.resolve('project/.claude/safe-spawn.cjs'), path.join(dir, 'project', '.claude', 'safe-spawn.cjs'));
	g('add', '-A');
	g('commit', '-q', '-m', 'feat: initial commit');
	const base = g('rev-parse', 'HEAD').stdout.trim();
	g('checkout', '-q', '-b', 'feat/check-ident');
	fs.writeFileSync(path.join(dir, 'note.txt'), 'hi\n');
	g('add', 'note.txt');
	const badCommit = spawnSync('git', ['-c', 'commit.gpgsign=false', 'commit', '-q', '-m', 'feat: add note'], {
		cwd: dir,
		encoding: 'utf8',
		env: { ...process.env, GIT_AUTHOR_NAME: 'Claude', GIT_AUTHOR_EMAIL: 'claude@anthropic.com', GIT_COMMITTER_NAME: 'Owner', GIT_COMMITTER_EMAIL: 'owner@example.com' },
	});
	assert.equal(badCommit.status, 0, badCommit.stderr);
	const res = spawnSync(process.execPath, [verifyScript, '--ci-parity', base, '--json'], { cwd: dir, encoding: 'utf8' });
	assert.ok(res.stdout.trim().startsWith('{'), `verify --ci-parity --json must emit JSON: ${res.stdout}${res.stderr}`);
	const parsed = JSON.parse(res.stdout);
	const names = parsed.checks.find((c) => c.id === 'names');
	assert.ok(names, `names check missing: ${res.stdout}`);
	assert.equal(names.status, 'fail', `names check must fail on AI author identity: ${JSON.stringify(names)}`);
	assert.match(names.output, /names an AI tool/i, names.output);
});

// why: catches unit-check missing Two-Phase RED assertion re-prove receipt or ci-unit-check mode, or unit-lock missing lane/role/epoch WT bind
test('unit-check supports Two-Phase RED assertion re-prove receipts and ci-unit-check mode, and unit-lock binds lane/role/epoch per worktree', async () => {
	const mod = await import(new URL('../user/kit-tools/unit-check.mjs', import.meta.url).href);
	assert.equal(typeof mod.proveTwoPhaseRed, 'function', 'unit-check.mjs must export proveTwoPhaseRed');
	assert.equal(typeof mod.verifyTwoPhaseRedReceipt, 'function', 'unit-check.mjs must export verifyTwoPhaseRedReceipt');

	const dir = repo();
	const common = spawnSync('git', ['rev-parse', '--path-format=absolute', '--git-common-dir'], { cwd: dir, encoding: 'utf8' }).stdout.trim();
	const baseSha = spawnSync('git', ['rev-parse', 'HEAD'], { cwd: dir, encoding: 'utf8' }).stdout.trim();
	const key = Buffer.from('0123456789abcdef0123456789abcdef', 'utf8');

	// Write a crashing test (TypeError) -> Two-Phase RED re-prove MUST reject (crash != assertion).
	fs.mkdirSync(path.join(dir, 'tests'), { recursive: true });
	fs.writeFileSync(path.join(dir, 'tests', 'reprove.test.mjs'), "import { test } from 'node:test';\ntest('crashes', () => { const x = null; x.foo(); });\n");
	const badCrash = mod.proveTwoPhaseRed({ repo: dir, testFiles: ['tests/reprove.test.mjs'], baseSha, headSha: baseSha, commonDir: common, key });
	assert.equal(badCrash.ok, false, `crash must not prove Two-Phase RED: ${JSON.stringify(badCrash)}`);

	// Write a real assertion failure -> Two-Phase RED re-prove signs receipt and verifies cleanly.
	fs.writeFileSync(path.join(dir, 'tests', 'reprove.test.mjs'), "import { test } from 'node:test';\nimport assert from 'node:assert/strict';\ntest('asserts red', () => { assert.equal(1, 2); });\n");
	const goodRed = mod.proveTwoPhaseRed({ repo: dir, testFiles: ['tests/reprove.test.mjs'], baseSha, headSha: baseSha, commonDir: common, key });
	assert.equal(goodRed.ok, true, `assertion failure must issue signed receipt: ${JSON.stringify(goodRed)}`);
	const verified = mod.verifyTwoPhaseRedReceipt(common, { baseSha, headSha: baseSha, key });
	assert.equal(verified.ok, true, `receipt must verify: ${JSON.stringify(verified)}`);
	const wrongHead = mod.verifyTwoPhaseRedReceipt(common, { baseSha, headSha: 'f'.repeat(40), key });
	assert.equal(wrongHead.ok, false, 'receipt must not verify for a different headSha');

	// ci-unit-check mode runs commit-range discipline without requiring local kit-precheck-pass.jsonl.
	const ciDir = repo();
	commit(ciDir, 'test: add red test', { 'tests/add.test.mjs': RED_FILE });
	commit(ciDir, 'feat: make test pass', { 'src/add.mjs': GOOD_SRC });
	const ciPass = spawnSync(process.execPath, [MODULE, 'base..HEAD', '--repo', ciDir, '--mode', 'ci-unit-check'], { encoding: 'utf8' });
	assert.equal(ciPass.status, 0, `ci-unit-check must pass valid red->green range: ${ciPass.stdout}${ciPass.stderr}`);

	const ciBad = repo();
	commit(ciBad, 'feat: source without red test', { 'src/add.mjs': GOOD_SRC });
	const ciFail = spawnSync(process.execPath, [MODULE, 'base..HEAD', '--repo', ciBad, '--mode', 'ci-unit-check'], { encoding: 'utf8' });
	assert.equal(ciFail.status, 1, `ci-unit-check must reject green without red: ${ciFail.stdout}${ciFail.stderr}`);

	// unit-lock.mjs binds lane, role, epoch, and worktree into kit-unit-files.txt (1 list per WT).
	const LOCK_MOD = path.resolve('user/kit-tools/unit-lock.mjs');
	const lockDir = repo();
	const redSha = spawnSync('git', ['rev-parse', 'HEAD'], { cwd: lockDir, encoding: 'utf8' }).stdout.trim();
	const locked = spawnSync(process.execPath, [LOCK_MOD, redSha, '--files', 'src/add.mjs', '--lane', 'L1', '--epoch', '3'], { cwd: lockDir, encoding: 'utf8' });
	assert.equal(locked.status, 0, `unit-lock with --lane/--epoch failed: ${locked.stderr}`);
	const listFile = spawnSync('git', ['rev-parse', '--path-format=absolute', '--git-path', 'kit-unit-files.txt'], { cwd: lockDir, encoding: 'utf8' }).stdout.trim();
	const listText = fs.readFileSync(listFile, 'utf8');
	assert.match(listText, /^# red [0-9a-f]{40}/m);
	assert.match(listText, /^# lane L1$/m);
	assert.match(listText, /^# role builder$/m);
	assert.match(listText, /^# epoch 3$/m);
	assert.match(listText, /^# worktree /m);

	// Rebinding same worktree to a different lane without --force-rebind is refused (1 list/WT).
	const rebind = spawnSync(process.execPath, [LOCK_MOD, redSha, '--files', 'src/add.mjs', '--lane', 'L2', '--epoch', '4'], { cwd: lockDir, encoding: 'utf8' });
	assert.equal(rebind.status, 1, `conflicting lane rebind on same WT must exit 1: ${rebind.stdout}${rebind.stderr}`);
});

// why: catches unit-check failing to emit build-stage outside CI/test or emitting rows under NODE_TEST_CONTEXT
test('unit-check emits a build-stage event outside CI and test and is a no-op under NODE_TEST_CONTEXT', () => {
	const dir = kitTemp.makeTemp('uc-emit-');
	const g = (...a) => spawnSync('git', ['-C', dir, '-c', 'user.name=T', '-c', 'user.email=t@example.com', ...a], { encoding: 'utf8' });
	assert.equal(spawnSync('git', ['init', '-q', '-b', 'feat/uc-emit'], { cwd: dir, encoding: 'utf8' }).status, 0);
	fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
	fs.mkdirSync(path.join(dir, 'tests'), { recursive: true });
	fs.writeFileSync(path.join(dir, 'src', 'add.mjs'), BASE_SRC);
	fs.writeFileSync(path.join(dir, 'tests', 'add.test.mjs'), BASE_FILE);
	assert.equal(g('add', '.').status, 0);
	assert.equal(g('commit', '-q', '-m', 'chore: base').status, 0);
	assert.equal(g('tag', 'base').status, 0);
	fs.writeFileSync(path.join(dir, 'tests', 'add.test.mjs'), RED_FILE);
	assert.equal(g('add', '.').status, 0);
	assert.equal(g('commit', '-q', '-m', 'test: add case').status, 0);
	fs.writeFileSync(path.join(dir, 'src', 'add.mjs'), GOOD_SRC);
	assert.equal(g('add', '.').status, 0);
	assert.equal(g('commit', '-q', '-m', 'fix: implement add').status, 0);

	const eventsFile = path.join(dir, '.git', 'kit-events.jsonl');
	const envTest = { ...process.env, NODE_TEST_CONTEXT: '1' };
	delete envTest.CI;
	delete envTest.GITHUB_ACTIONS;
	delete envTest.KIT_NO_DASHBOARD;
	const rSkip = spawnSync(process.execPath, [MODULE, 'base..HEAD', '--repo', dir], { encoding: 'utf8', env: envTest });
	assert.equal(rSkip.status, 0, rSkip.stdout + rSkip.stderr);
	assert.equal(fs.existsSync(eventsFile), false, 'unit-check must not write kit-events.jsonl under NODE_TEST_CONTEXT');

	const envLive = { ...process.env };
	for (const k of ['CI', 'GITHUB_ACTIONS', 'NODE_TEST_CONTEXT', 'KIT_NO_DASHBOARD']) delete envLive[k];
	const rLive = spawnSync(process.execPath, [MODULE, 'base..HEAD', '--repo', dir], { encoding: 'utf8', env: envLive });
	assert.equal(rLive.status, 0, rLive.stdout + rLive.stderr);
	assert.equal(fs.existsSync(eventsFile), true, 'unit-check must emit build-stage event outside CI/test');
	const rows = fs.readFileSync(eventsFile, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
	const row = rows.find((e) => e.kind === 'build-stage' && e.stage === 'unit-check');
	assert.ok(row, 'must emit unit-check build-stage row');
	assert.equal(row.buildKey, 'feat-uc-emit');
	assert.equal(row.detail, 'pass');
});

// U7 (#221-P10 W1): a fixture harness that reads KIT_ONLY the way tests/harness.mjs does and logs each load and each
// test it runs, so a test sees which names a run asked for and which tests ran. The corrupt one registers nothing when
// KIT_ONLY is set, standing in for a list whose keys miss every test.
const onlyHarness = (log, corrupt = false) => [
	"import { test as nodeTest } from 'node:test';",
	"import fs from 'node:fs';",
	"import path from 'node:path';",
	`const LOG = ${JSON.stringify(log)};`,
	"const ONLY = process.env.KIT_ONLY ? JSON.parse(fs.readFileSync(process.env.KIT_ONLY, 'utf8')) : null;",
	"const FILE = path.relative(fs.realpathSync(process.env.KIT_REPO || process.cwd()), fs.realpathSync(process.argv[1])).split(path.sep).join('/');",
	"fs.appendFileSync(LOG, JSON.stringify({ only: process.env.KIT_ONLY || null, repo: process.env.KIT_REPO || null, keys: ONLY }) + '\\n');",
	'export function test(name, fn) {',
	corrupt ? '\tif (ONLY) return;' : "\tif (ONLY && !ONLY.includes(`${FILE}::${name}`) && !ONLY.includes(`${FILE}::*`)) return;",
	"\treturn nodeTest(name, () => { fs.appendFileSync(LOG, JSON.stringify({ ran: name }) + '\\n'); return fn(); });",
	'}',
].join('\n') + '\n';
const OTHER = ['other untouched', 'assert.ok(true);'];
const PASSES_ON_BASE = ['already passes', 'assert.equal(add(4, 0), 4);'];
const harnessFile = (...cases) => [
	"import { test } from './h.mjs';",
	"import assert from 'node:assert/strict';",
	"import { add } from '../src/add.mjs';",
	...cases.map(([name, body]) => `test(${JSON.stringify(name)}, () => { ${body} });`),
].join('\n') + '\n';
const readLog = (log) => (fs.existsSync(log) ? fs.readFileSync(log, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)) : []);
const harnessRepo = (corrupt = false) => {
	const log = path.join(kitTemp.makeTemp('uc-only-log-'), 'log.jsonl');
	const dir = repo({ 'tests/h.mjs': onlyHarness(log, corrupt), 'tests/add.test.mjs': harnessFile(CASE_ONE, OTHER) });
	return { dir, log };
};
const runCiMode = (dir) => spawnSync(process.execPath, [MODULE, 'base..HEAD', '--repo', dir, '--mode', 'ci-unit-check'], { encoding: 'utf8' });

// why: catches unit-check running whole test files when KIT_ONLY could narrow each run to the touched literal tests
test('KIT_ONLY: a red and green pair runs only the touched literal test, with the list written outside the commit tree', () => {
	const { dir, log } = harnessRepo();
	commit(dir, 'test: adds two numbers', { 'tests/add.test.mjs': harnessFile(CASE_ONE, OTHER, ADDS) });
	featCommit(dir);
	const r = runCiMode(dir);
	assert.equal(r.status, 0, r.stdout + r.stderr);
	const rows = readLog(log);
	const loads = rows.filter((x) => 'only' in x);
	assert.ok(loads.length > 0, `the fixture harness loaded: ${JSON.stringify(rows)}`);
	assert.ok(loads.every((x) => x.only !== null), `every run of the touched file sets KIT_ONLY: ${JSON.stringify(loads)}`);
	for (const x of loads) {
		assert.deepEqual(x.keys, ['tests/add.test.mjs::adds two numbers'], 'the list names the touched literal test alone');
		assert.ok(x.repo, 'KIT_REPO names the tree');
		assert.equal(path.dirname(x.only), path.dirname(x.repo), 'the list sits beside the tree, outside it');
		assert.match(path.basename(x.only), /^\.uc-only-.*\.json$/, 'the list is a .uc-only-*.json file');
		const rel = path.relative(x.repo, x.only);
		assert.ok(rel.startsWith('..'), `the list is outside the commit tree: ${rel}`);
	}
	assert.equal(rows.some((x) => x.ran === 'other untouched'), false, 'an untouched test in the touched file never ran');
	assert.ok(rows.some((x) => x.ran === 'adds two numbers'), 'the touched test ran');
});

// why: guards rule:test-integrity: a KIT_ONLY list that misses its tests reruns the whole file, so no fake red passes
// planted: {"file":"user/kit-tools/unit-check.mjs","was":"if (!r.timedOut && only.some((n) => !states.has(n))) {","to":"if (false) {"}
test('KIT_ONLY: a list that runs none of its tests falls back to the whole file, fail-closed', () => {
	const good = harnessRepo(true);
	commit(good.dir, 'test: adds two numbers', { 'tests/add.test.mjs': harnessFile(CASE_ONE, OTHER, ADDS) });
	featCommit(good.dir);
	const ok = runCiMode(good.dir);
	assert.equal(ok.status, 0, `a real red and green pair still passes: ${ok.stdout}${ok.stderr}`);
	const loads = readLog(good.log).filter((x) => 'only' in x);
	assert.ok(loads.some((x) => x.only !== null), `a KIT_ONLY run was tried: ${JSON.stringify(loads)}`);
	assert.ok(loads.some((x) => x.only === null), `the whole file was rerun after the list ran nothing: ${JSON.stringify(loads)}`);
	// A test that passes on its own red tree is no red, even when the list misses it.
	const fake = harnessRepo(true);
	const h = commit(fake.dir, 'test: already passes', { 'tests/add.test.mjs': harnessFile(CASE_ONE, OTHER, PASSES_ON_BASE) });
	const bad = runCiMode(fake.dir);
	assert.equal(bad.status, 1, bad.stdout + bad.stderr);
	faultFor(bad, h, /use retest:/);
	assert.ok(readLog(fake.log).some((x) => x.only !== null), 'a KIT_ONLY run was tried on the fake red');
});

// why: guards rule:test-integrity: a loop name with ${...} never goes into KIT_ONLY; its file runs whole (NG #499)
// planted: {"file":"user/kit-tools/unit-check.mjs","was":"[...names].every((n) => n !== '' && !n.includes('${'))","to":"[...names].every((n) => n !== '')"}
test('KIT_ONLY: a touched loop name with a ${...} slot runs its whole file, never a KIT_ONLY list', () => {
	const { dir, log } = harnessRepo();
	const loop = harnessFile(CASE_ONE, OTHER) + "for (const x of ['one', 'two']) {\n\ttest(`adds ${x}`, () => { assert.equal(add(1, 2), 3); });\n}\n";
	commit(dir, 'test: adds in a loop', { 'tests/add.test.mjs': loop });
	featCommit(dir);
	const r = runCiMode(dir);
	assert.equal(r.status, 0, r.stdout + r.stderr);
	const loads = readLog(log).filter((x) => 'only' in x);
	assert.ok(loads.length > 0, 'the fixture harness loaded');
	assert.ok(loads.every((x) => x.only === null), `no KIT_ONLY list for a loop name: ${JSON.stringify(loads)}`);
});

// why: catches a memoized KIT_ONLY run reused as a whole-file run, so a refactor after a red commit faults falsely
// planted: {"file":"user/kit-tools/unit-check.mjs","was":"const key = `${rev}|${files.join(',')}|${JSON.stringify(only)}`;","to":"const key = `${rev}|${files.join(',')}`;"}
test('KIT_ONLY: a refactor right after a red commit compares whole-file runs, not the red commit\'s narrowed run', () => {
	const { dir, log } = harnessRepo();
	commit(dir, 'test: adds two numbers', { 'tests/add.test.mjs': harnessFile(CASE_ONE, OTHER, ADDS) });
	commit(dir, 'refactor: reword add', { 'src/add.mjs': 'export function add(a, b) {\n\treturn (a);\n}\n' });
	const r = runCiMode(dir);
	assert.equal(r.status, 0, r.stdout + r.stderr);
	assert.ok(readLog(log).some((x) => x.only !== null), 'the red commit ran a KIT_ONLY list');
});

// #225-C1 (Per-Unit test-check): at unit exit, a kit tree's own test files are graded by the TRUSTED test-check.mjs
// (R5-F7: never repo/scripts), from the default main's merge-base, with a K24 --budget, and no switch turns it off.
const TC_DEPS = ['scripts/test-check.mjs', 'scripts/mutation-check.mjs', 'scripts/test-run.mjs', 'user/kit-hooks/why-rule.cjs', 'project/.claude/kit-temp.cjs', 'user/kit-tools/unit-check.mjs'];
const UC_URL = new URL('../user/kit-tools/unit-check.mjs', import.meta.url).href;

// A stand-in for test-check.mjs: logs its arguments, prints a line on each stream, then exits with `exit` or hangs.
const stubSource = (log, { exit = 0, hang = false } = {}) => [
	"import fs from 'node:fs';",
	`fs.appendFileSync(${JSON.stringify(log)}, JSON.stringify({ argv: process.argv.slice(2) }) + '\\n');`,
	"console.log('stub out');",
	"console.error('stub err');",
	hang ? 'setInterval(() => {}, 1000);' : `process.exitCode = ${exit};`,
].join('\n') + '\n';
const outsideStub = (opts) => {
	const d = kitTemp.makeTemp('uc-stub-');
	const log = path.join(d, 'log.jsonl');
	const script = path.join(d, 'test-check.mjs');
	fs.writeFileSync(script, stubSource(log, opts));
	return { script, log };
};
const stubRows = (log) => (fs.existsSync(log) ? fs.readFileSync(log, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)) : []);

// A kit-shaped repo: main holds the six trusted-tool files, then branch `unit` holds one red test commit and is checked out.
function tcRepo({ config = '{}\n', deps = {} } = {}) {
	const dir = kitTemp.makeTemp('unit-check-tc-');
	gitOut(dir, 'init', '-q', '-b', 'main');
	commit(dir, 'chore: base', {
		'kit.config.json': config,
		'scripts/kit.mjs': '// kit\n',
		'rules/README.md': 'rules\n',
		'src/add.mjs': BASE_SRC,
		'tests/add.test.mjs': BASE_FILE,
		...Object.fromEntries(TC_DEPS.map((f) => [f, `// ${f}\n`])),
		...deps,
	});
	gitOut(dir, 'checkout', '-q', '-b', 'unit');
	commit(dir, 'test: adds two numbers', { 'tests/add.test.mjs': RED_FILE });
	return dir;
}

// why: catches the trusted test-check run on the wrong base or files, or without the K24 --budget that lets a big suite degrade instead of being killed
// planted: {"file":"user/kit-tools/unit-check.mjs","was":"const budget = Math.floor(timeoutMs * 0.8 / 1000);","to":"const budget = Math.floor(timeoutMs / 1000);"}
test('unitTestCheckFaults runs the trusted test-check at the main merge-base, strict, with --budget 80 percent of the timeout and the unit\'s files', async () => {
	const mod = await import(UC_URL);
	assert.equal(typeof mod.unitTestCheckFaults, 'function', 'unitTestCheckFaults is exported');
	const dir = tcRepo();
	const pointOfBranch = gitOut(dir, 'rev-parse', 'main');
	// main moves on after the unit branched: the base stays the branch point, not main's new tip.
	gitOut(dir, 'checkout', '-q', 'main');
	commit(dir, 'chore: main moves on', { 'NOTES.md': 'later\n' });
	gitOut(dir, 'checkout', '-q', 'unit');
	const stub = outsideStub();
	assert.deepEqual(mod.unitTestCheckFaults(dir, { files: ['tests/add.test.mjs', 'tests/sum.test.mjs'], candidates: [stub.script] }), []);
	assert.deepEqual(stubRows(stub.log).map((r) => r.argv), [[pointOfBranch, '--strict', '--budget', '144', '--files', 'tests/add.test.mjs', '--files', 'tests/sum.test.mjs']], '180 s -> 144 s');
	const other = outsideStub();
	assert.deepEqual(mod.unitTestCheckFaults(dir, { files: ['tests/add.test.mjs'], candidates: [other.script], timeoutMs: 100000 }), []);
	assert.equal(stubRows(other.log)[0].argv[3], '80', 'floor(100000 * 0.8 / 1000)');
	const idle = outsideStub();
	assert.deepEqual(mod.unitTestCheckFaults(dir, { files: [], candidates: [idle.script] }), []);
	assert.equal(stubRows(idle.log).length, 0, 'a unit with no test file under tests/ grades nothing');
});

// why: catches a timed-out run reported as findings or as "could not run", so a slow suite looks like a bad test
// planted: {"file":"user/kit-tools/unit-check.mjs","was":"if (r.error?.code === 'ETIMEDOUT' || (r.status === null && r.signal)) return [","to":"if (false) return ["}
test('unitTestCheckFaults names findings (exit 1), a run that could not start (exit 2) and a timeout each on its own line', async () => {
	const mod = await import(UC_URL);
	assert.equal(typeof mod.unitTestCheckFaults, 'function', 'unitTestCheckFaults is exported');
	const dir = tcRepo();
	const found = mod.unitTestCheckFaults(dir, { files: ['tests/add.test.mjs'], candidates: [outsideStub({ exit: 1 }).script] });
	assert.match(found[0], /^unit test check: findings in the unit's tests/); // pin: 2
	assert.match(found.join('\n'), /stub out/, 'the check\'s own output is kept');
	const broke = mod.unitTestCheckFaults(dir, { files: ['tests/add.test.mjs'], candidates: [outsideStub({ exit: 2 }).script] });
	assert.match(broke[0], /^unit test check: could not run \(exit 2\)/);
	const slow = mod.unitTestCheckFaults(dir, { files: ['tests/add.test.mjs'], candidates: [outsideStub({ hang: true }).script], timeoutMs: 2000 });
	assert.match(slow[0], /^unit test check: timed out, killed after 2s \(budget 1s\)/); // pin: 2
	assert.doesNotMatch(slow[0], /findings|could not run/, 'a timeout has its own line');
});

// why: catches a missing trusted test-check.mjs passing the unit instead of failing closed
// planted: {"file":"user/kit-tools/unit-check.mjs","was":"if (!script) return [","to":"if (false) return ["}
test('unitTestCheckFaults fails closed when no trusted test-check.mjs exists beside the tool', async () => {
	const mod = await import(UC_URL);
	assert.equal(typeof mod.unitTestCheckFaults, 'function', 'unitTestCheckFaults is exported');
	const dir = tcRepo();
	const faults = mod.unitTestCheckFaults(dir, { files: ['tests/add.test.mjs'], candidates: [path.join(dir, 'nowhere', 'test-check.mjs')] });
	assert.equal(faults.length, 1);
	assert.match(faults[0], /no trusted test-check\.mjs beside unit-check\.mjs/);
});

// why: catches R5-F7 self-grading: a unit that edits test-check.mjs or one of its 5 helpers being graded by its own edit
// planted: {"file":"user/kit-tools/unit-check.mjs","was":"if (moved.size) return [","to":"if (false) return ["}
test('R5-F7: a trusted copy inside the repo is refused when any of its 6 files changed since the base or is dirty', async () => {
	const mod = await import(UC_URL);
	assert.equal(typeof mod.unitTestCheckFaults, 'function', 'unitTestCheckFaults is exported');
	const run = (dir, script) => mod.unitTestCheckFaults(dir, { files: ['tests/add.test.mjs'], candidates: [script] });
	const inRepo = () => {
		const log = path.join(kitTemp.makeTemp('uc-stub-'), 'log.jsonl');
		const dir = tcRepo({ deps: { 'scripts/test-check.mjs': stubSource(log) } });
		return { dir, log, script: path.join(dir, 'scripts', 'test-check.mjs') };
	};
	// Control: nothing changed, so the in-repo copy is the base's own and runs.
	const clean = inRepo();
	assert.deepEqual(run(clean.dir, clean.script), []);
	assert.equal(stubRows(clean.log).length, 1, 'an unchanged in-repo copy runs');
	for (const dep of TC_DEPS) {
		const committed = inRepo();
		commit(committed.dir, 'chore: touch a trusted file', { [dep]: `${fs.readFileSync(path.join(committed.dir, dep), 'utf8')}// unit edit\n` });
		const a = run(committed.dir, committed.script);
		assert.match(a.join('\n'), /cannot grade itself/, `${dep} changed in a commit`);
		assert.ok(a.join('\n').includes(dep), `names ${dep}`);
		assert.equal(stubRows(committed.log).length, 0, `${dep}: the edited tool never ran`);
		const dirty = inRepo();
		fs.appendFileSync(path.join(dirty.dir, dep), '// dirty edit\n');
		const b = run(dirty.dir, dirty.script);
		assert.match(b.join('\n'), /cannot grade itself/, `${dep} dirty in the working tree`);
		assert.equal(stubRows(dirty.log).length, 0, `${dep}: dirty, the tool never ran`);
	}
	// A copy outside the repo is the installed kit's own: the unit's edits to the repo's copies do not matter.
	const outside = outsideStub();
	const edited = tcRepo();
	commit(edited, 'chore: touch a trusted file', { 'scripts/test-check.mjs': '// unit edit\n' });
	assert.deepEqual(run(edited, outside.script), []);
	assert.equal(stubRows(outside.log).length, 1, 'an installed copy runs whatever the repo edited');
});

// why: catches --test-check-base accepting HEAD or a commit off HEAD's history, which grades no change or the wrong one
// planted: {"file":"user/kit-tools/unit-check.mjs","was":"if (sha === head.stdout.trim()) return {","to":"if (false) return {"}
test('resolveTestCheckBase takes the main merge-base by default and refuses HEAD, a non-ancestor and a non-commit', async () => {
	const mod = await import(UC_URL);
	assert.equal(typeof mod.resolveTestCheckBase, 'function', 'resolveTestCheckBase is exported');
	const dir = tcRepo();
	const tip = gitOut(dir, 'rev-parse', 'main');
	assert.deepEqual(mod.resolveTestCheckBase(dir, undefined), { base: tip });
	assert.deepEqual(mod.resolveTestCheckBase(dir, 'main'), { base: tip });
	assert.match(mod.resolveTestCheckBase(dir, 'HEAD').error, /is HEAD/);
	assert.match(mod.resolveTestCheckBase(dir, gitOut(dir, 'rev-parse', 'HEAD')).error, /is HEAD/);
	gitOut(dir, 'checkout', '-q', '-b', 'side', 'main');
	const sibling = commit(dir, 'chore: side work', { 'SIDE.md': 'x\n' });
	gitOut(dir, 'checkout', '-q', 'unit');
	assert.match(mod.resolveTestCheckBase(dir, sibling).error, /not an ancestor of HEAD/);
	assert.match(mod.resolveTestCheckBase(dir, 'no-such-ref').error, /not a commit/);
	const stub = outsideStub();
	const faults = mod.unitTestCheckFaults(dir, { files: ['tests/add.test.mjs'], candidates: [stub.script], explicitBase: 'HEAD' });
	assert.match(faults[0], /--test-check-base is HEAD/);
	assert.equal(stubRows(stub.log).length, 0, 'a refused base never runs the check');
});

// why: catches the rollback read from HEAD or from --test-check-base, which lets a unit switch off the check that grades it
// planted: {"file":"user/kit-tools/unit-check.mjs","was":"const shown = gitRun(repo, ['show', `${mb}:kit.config.json`]);","to":"const shown = gitRun(repo, ['show', 'HEAD:kit.config.json']);"}
test('unitTestCheck: false rolls the check back only when the default main\'s merge-base says so', async () => {
	const mod = await import(UC_URL);
	assert.equal(typeof mod.unitTestCheckFaults, 'function', 'unitTestCheckFaults is exported');
	const files = ['tests/add.test.mjs'];
	// Main says false: nothing runs.
	const off = tcRepo({ config: '{ "unitTestCheck": false }\n' });
	const offStub = outsideStub();
	assert.deepEqual(mod.unitTestCheckFaults(off, { files, candidates: [offStub.script] }), []);
	assert.equal(stubRows(offStub.log).length, 0, 'rolled back at main: not run');
	// The unit sets false on its own branch: main still says nothing, so it runs.
	const own = tcRepo();
	commit(own, 'chore: switch the check off', { 'kit.config.json': '{ "unitTestCheck": false }\n' });
	const ownStub = outsideStub();
	mod.unitTestCheckFaults(own, { files, candidates: [ownStub.script] });
	assert.equal(stubRows(ownStub.log).length, 1, 'false on the unit\'s own HEAD is no rollback');
	// An explicit base whose config says false is never read for the rollback.
	const viaBase = tcRepo();
	gitOut(viaBase, 'checkout', '-q', 'main');
	gitOut(viaBase, 'checkout', '-q', '-b', 'mid');
	const mid = commit(viaBase, 'chore: config false on a branch commit', { 'kit.config.json': '{ "unitTestCheck": false }\n' });
	commit(viaBase, 'test: adds two numbers again', { 'tests/add.test.mjs': RED_FILE });
	const baseStub = outsideStub();
	mod.unitTestCheckFaults(viaBase, { files, candidates: [baseStub.script], explicitBase: mid });
	assert.equal(stubRows(baseStub.log).length, 1, '--test-check-base cannot carry the rollback');
	// Anything but a plain false keeps the check on: true, absent, a string, a broken file.
	for (const config of ['{ "unitTestCheck": true }\n', '{}\n', '{ "unitTestCheck": "false" }\n', '{ not json\n']) {
		const on = tcRepo({ config });
		const onStub = outsideStub();
		mod.unitTestCheckFaults(on, { files, candidates: [onStub.script] });
		assert.equal(stubRows(onStub.log).length, 1, `${JSON.stringify(config)} keeps the check on`);
	}
});

// why: catches --no-test-check read as a harmless flag, which lets a unit skip the check that grades its tests
// planted: {"file":"user/kit-tools/unit-check.mjs","was":"if (a === '--no-test-check') return {","to":"if (false) return {"}
test('CLI: --no-test-check exits 2 and runs no check', () => {
	const dir = repo();
	redCommit(dir);
	featCommit(dir);
	const r = spawnSync(process.execPath, [MODULE, 'base..HEAD', '--repo', dir, '--no-test-check'], { encoding: 'utf8' });
	assert.equal(r.status, 2, r.stdout + r.stderr);
	assert.match(r.stderr, /--no-test-check is refused/);
	assert.equal(runCheck(dir).status, 0, 'the same range passes without the flag');
});

// why: catches KIT_UNIT_TEST_CHECK in the environment switching the unit test check off or being ignored
// planted: {"file":"user/kit-tools/unit-check.mjs","was":"if (process.env.KIT_UNIT_TEST_CHECK !== undefined) {","to":"if (false) {"}
test('CLI: KIT_UNIT_TEST_CHECK in the environment exits 1, whatever its value', () => {
	const dir = repo();
	redCommit(dir);
	featCommit(dir);
	for (const value of ['0', '1', 'off']) {
		const r = spawnSync(process.execPath, [MODULE, 'base..HEAD', '--repo', dir], { encoding: 'utf8', env: { ...process.env, KIT_UNIT_TEST_CHECK: value } });
		assert.equal(r.status, 1, `${JSON.stringify(value)}: ${r.stdout}${r.stderr}`);
		assert.match(r.stderr, /KIT_UNIT_TEST_CHECK is refused/);
	}
});

// why: catches --test-check-base at HEAD, off HEAD's history or with no value passing as a base for the unit test check
// planted: {"file":"user/kit-tools/unit-check.mjs","was":"if (gitRun(repo, ['merge-base', '--is-ancestor', sha, 'HEAD']).status !== 0) return {","to":"if (false) return {"}
test('CLI: --test-check-base at HEAD, off the history, not a commit or with no value exits 2; an ancestor is accepted', () => {
	const dir = repo();
	redCommit(dir);
	featCommit(dir);
	gitOut(dir, 'checkout', '-q', '-b', 'side', 'base');
	const sibling = commit(dir, 'chore: side work', { 'SIDE.md': 'x\n' });
	gitOut(dir, 'checkout', '-q', 'main');
	const withBase = (...extra) => spawnSync(process.execPath, [MODULE, 'base..HEAD', '--repo', dir, ...extra], { encoding: 'utf8' });
	const head = withBase('--test-check-base', 'HEAD');
	assert.equal(head.status, 2, head.stdout + head.stderr);
	assert.match(head.stderr, /is HEAD/);
	const off = withBase('--test-check-base', sibling);
	assert.equal(off.status, 2, off.stdout + off.stderr);
	assert.match(off.stderr, /not an ancestor of HEAD/);
	assert.equal(withBase('--test-check-base', 'no-such-ref').status, 2);
	assert.equal(withBase('--test-check-base').status, 2, 'no value is bad use');
	const ok = withBase('--test-check-base', 'base');
	assert.equal(ok.status, 0, `an ancestor of HEAD is a valid base: ${ok.stdout}${ok.stderr}`);
});

// why: catches the test check never being wired into unit exit on a kit tree, so the trusted check is defined but unused
// planted: {"file":"user/kit-tools/unit-check.mjs","was":"if (isKitTree(repo)) faults.push(...unitTestCheckFaults(","to":"if (false) faults.push(...unitTestCheckFaults("}
test('CLI: a kit tree reaches the unit test check at unit exit, and main\'s unitTestCheck: false is its one rollback', () => {
	const kit = { 'kit.config.json': '{ "unitTestCheck": false }\n', 'scripts/kit.mjs': '// kit\n', 'rules/README.md': 'rules\n' };
	const dir = repo(kit);
	redCommit(dir);
	featCommit(dir);
	const r = runCheck(dir);
	assert.equal(r.status, 0, r.stdout + r.stderr);
	assert.match(r.stdout, /unit test check: rolled back by kit\.config\.json unitTestCheck: false/); // pin: 2
	// A tree that is no kit tree never reaches it.
	const plain = repo();
	redCommit(plain);
	featCommit(plain);
	assert.doesNotMatch(runCheck(plain).stdout, /unit test check/);
});
