// K367, U25 (patch 1.51.4): a feature-branch push no longer asks for a test change; CI's scripts/test-integrity.mjs
// judges every commit in merge-base..head against its parent instead (rule:test-integrity). Interface (lead ruling):
// node scripts/test-integrity.mjs <base-sha> [--retests <file>], run in the head checkout; exit 0 pass, 1 finding,
// 2 cannot run. Each case runs in a temp git repo with HOME and the Claude folders pointed at temp dirs.
import { test } from './harness.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import kitTemp from '../project/.claude/kit-temp.cjs';
import * as kitHelpers from './kit-helpers.mjs';
const { honestBody, STD_TITLE } = kitHelpers;

kitTemp.sessionRoot();
const SCRIPT = path.resolve('scripts/test-integrity.mjs');
const AUDIT = path.resolve('project/.claude/pr-body-audit.mjs');
const CI = path.resolve('.github/workflows/ci.yml');
const KIT_PRE_PUSH = path.resolve('.githooks/pre-push');
const PROJECT_PRE_PUSH = path.resolve('project/.githooks/pre-push');
const ZERO = '0'.repeat(40);

function isolatedEnv(extra = {}) {
	const home = kitTemp.makeTemp('integrity-home-');
	const config = path.join(home, '.claude');
	return { ...process.env, HOME: home, USERPROFILE: home, CLAUDE_CONFIG_DIR: config, KIT_CLAUDE_HOME: config, ...extra };
}
const GIT_ID = { GIT_AUTHOR_NAME: 'Tester', GIT_AUTHOR_EMAIL: 'tester@example.invalid', GIT_COMMITTER_NAME: 'Tester', GIT_COMMITTER_EMAIL: 'tester@example.invalid' };
function git(cwd, args) {
	const r = spawnSync('git', ['-c', 'commit.gpgsign=false', '-c', 'tag.gpgsign=false', ...args], { cwd, env: isolatedEnv(GIT_ID), encoding: 'utf8' });
	assert.equal(r.status, 0, `git ${args.join(' ')} failed: ${r.stderr}`);
	return r.stdout.trim();
}
function put(dir, files) {
	for (const [rel, text] of Object.entries(files)) {
		const file = path.join(dir, rel);
		fs.mkdirSync(path.dirname(file), { recursive: true });
		fs.writeFileSync(file, text);
	}
}
function commit(dir, message) {
	git(dir, ['add', '-A']);
	git(dir, ['commit', '-q', '--allow-empty', '-m', message]);
	return git(dir, ['rev-parse', 'HEAD']);
}

const T0 = "import { test } from './harness.mjs';\n\ntest('adds', () => {\n  assert.equal(1 + 1, 2);\n});\n";
const SRC0 = 'export const add = (a, b) => a + b;\n';

const PR_REPO_TEMPLATE = {
	key: 'test-integrity-pr-repo',
	files: { 'src/add.js': SRC0, 'tests/add.test.mjs': T0 },
	commitMessage: 'chore: base',
	checkoutBranch: 'feat/x',
};

// A repo whose main holds a source file and one test, with the PR branch feat/x checked out at that base.
function prRepo(extra = {}) {
	if (Object.keys(extra).length === 0) {
		assert.equal(typeof kitHelpers.cloneGitFixture, 'function', 'cloneGitFixture must be exported');
		return kitHelpers.cloneGitFixture(PR_REPO_TEMPLATE, 'integrity-repo-');
	}
	const dir = kitTemp.makeTemp('integrity-repo-');
	git(dir, ['init', '-q', '-b', 'main']);
	put(dir, { 'src/add.js': SRC0, 'tests/add.test.mjs': T0, ...extra });
	const base = commit(dir, 'chore: base');
	git(dir, ['checkout', '-q', '-b', 'feat/x']);
	return { dir, base };
}
// test-integrity as CI runs it: in the head checkout, base sha as the argument. A missing script is an assertion here.
function integrity(dir, base, args = [], env = {}) {
	assert.ok(fs.existsSync(SCRIPT), 'scripts/test-integrity.mjs exists');
	const r = spawnSync(process.execPath, [SCRIPT, base, ...args], { cwd: dir, env: isolatedEnv({ GITHUB_STEP_SUMMARY: '', ...env }), encoding: 'utf8' });
	return { code: r.status, out: `${r.stdout}${r.stderr}` };
}

// A repo with a bare origin that already holds main, so a push to a feature branch is not a first push.
function pushRepo(extra = {}) {
	const dir = kitTemp.makeTemp('integrity-push-');
	git(dir, ['init', '-q', '-b', 'main']);
	put(dir, { 'src/add.js': SRC0, 'tests/add.test.mjs': T0, ...extra });
	const red = commit(dir, 'test: add cases');
	const bare = kitTemp.makeTemp('integrity-bare-');
	git(bare, ['init', '-q', '--bare', '-b', 'main']);
	git(dir, ['remote', 'add', 'origin', bare]);
	git(dir, ['push', '-q', 'origin', 'main']);
	return { dir, red, bare };
}
const NO_MARKERS = { CLAUDECODE: '', AI_AGENT: '', CLAUDE_CODE_SESSION_ID: '', KIT_OWNER_PUSH: '', KIT_PUSH_APPROVED: '' };
function pushRun(hook, dir, bare, input) {
	return spawnSync('sh', [hook, 'origin', bare], { cwd: dir, env: isolatedEnv(NO_MARKERS), input, encoding: 'utf8' });
}

// why: guards rule:test-integrity - feature-branch pushes hold invalid test edits locally while valid retest commits pass with no ask
test('a feature-branch push that edits, deletes or retests a test passes both pre-push hooks with no ask', () => {
	const featCommits = (dir, red) => {
		git(dir, ['checkout', '-q', '-b', 'feat/x', red]);
		put(dir, { 'tests/add.test.mjs': T0.replace('1 + 1', '1 + 2') });
		const edit = commit(dir, 'fix: change the add case');
		fs.rmSync(path.join(dir, 'tests', 'add.test.mjs'));
		const del = commit(dir, 'fix: drop the add test file');
		git(dir, ['checkout', '-q', '-b', 'feat/retest', red]);
		put(dir, { 'tests/add.test.mjs': T0.replace('1 + 1, 2', '1 + 2, 3') });
		const retest = commit(dir, 'retest: update the add case expectation');
		return [
			['edit', 'refs/heads/feat/x', edit, red],
			['delete', 'refs/heads/feat/x', del, edit],
			['retest', 'refs/heads/feat/retest', retest, red],
		];
	};
	for (const [label, hook] of [['project hook', PROJECT_PRE_PUSH], ['kit hook', KIT_PRE_PUSH]]) {
		const { dir, red, bare } = pushRepo();
		for (const [what, ref, sha, was] of featCommits(dir, red)) {
			git(dir, ['checkout', '-q', sha]);
			const r = pushRun(hook, dir, bare, `${ref} ${sha} ${ref} ${was}\n`);
			// Kit hook runs test-integrity locally: invalid fix commits are blocked, valid retest commits pass with no ask.
			// Plain project hook without CI test-integrity on main holds every test change for the owner's yes.
			if (hook === KIT_PRE_PUSH) {
				if (what === 'retest') {
					assert.equal(r.status, 0, `${label} ${what}: ${r.stderr}`);
					assert.doesNotMatch(r.stderr, /owner'?s? yes/i, `${label} ${what} asks no yes`);
					assert.doesNotMatch(r.stderr, /test change|test-change/i, `${label} ${what} names no test hold`);
				} else {
					assert.equal(r.status, 1, `${label} ${what} is blocked by test-integrity: ${r.stderr}`);
					assert.match(r.stderr, /test integrity|FAIL/i, `${label} ${what} names test integrity`);
					assert.doesNotMatch(r.stderr, /owner'?s? yes/i, `${label} ${what} asks no yes`);
				}
			} else {
				assert.notEqual(r.status, 0, `${label} ${what} is held: ${r.stderr}`);
				assert.match(r.stderr, /holds a test change/i, `${label} ${what} keeps its test-change hold text`);
				assert.match(r.stderr, /owner'?s? yes/i, `${label} ${what} asks the owner's yes`);
			}
		}
	}
	// Project hook with CI test-integrity on main runs ci-test-integrity locally: invalid fix commits fail, valid retest passes with no ask.
	for (const [caseName, extra] of [
		['project hook + workflow-invoked .claude/test-integrity.mjs', { '.claude/test-integrity.mjs': '// ci test-integrity\n', '.github/workflows/ci.yml': 'on:\n  pull_request:\njobs:\n  integrity:\n    runs-on: ubuntu-latest\n    steps:\n      - run: node .claude/test-integrity.mjs "$BASE_SHA"\n' }],
		...['working-methodology', 'bedrock'].map((slug) => [`project hook + pinned kit-policy.yml (${slug})`, { '.github/workflows/ci.yml': `on:\n  pull_request:\njobs:\n  policy:\n    uses: GoudyMT/${slug}/.github/workflows/kit-policy.yml@0123456789abcdef0123456789abcdef01234567\n` }]),
	]) {
		const { dir, red, bare } = pushRepo(extra);
		for (const [what, ref, sha, was] of featCommits(dir, red)) {
			git(dir, ['checkout', '-q', sha]);
			const r = pushRun(PROJECT_PRE_PUSH, dir, bare, `${ref} ${sha} ${ref} ${was}\n`);
			if (what === 'retest') {
				assert.equal(r.status, 0, `${caseName} ${what}: ${r.stderr}`);
				assert.doesNotMatch(r.stderr, /owner'?s? yes/i, `${caseName} ${what} asks no yes`);
				assert.doesNotMatch(r.stderr, /test change|test-change/i, `${caseName} ${what} names no test hold`);
			} else {
				assert.equal(r.status, 1, `${caseName} ${what} is blocked by test-integrity: ${r.stderr}`);
				assert.match(r.stderr, /test integrity|FAIL/i, `${caseName} ${what} names test integrity`);
				assert.doesNotMatch(r.stderr, /owner'?s? yes/i, `${caseName} ${what} asks no yes`);
			}
		}
	}
});

// why: catches a main, tag, force or delete push losing its own hold when it carries a test change (K367 S1)
test('a main, tag, force or delete push with a test change is refused under the project hook own reason', () => {
	const { dir, red, bare } = pushRepo();
	put(dir, { 'tests/add.test.mjs': T0.replace('1 + 1', '1 + 2') });
	const edit = commit(dir, 'fix: change the add case');
	const cases = [
		['main', `refs/heads/main ${edit} refs/heads/main ${red}\n`, /refs\/heads\/main: the main branch/],
		['tag', `refs/tags/v1 ${edit} refs/tags/v1 ${ZERO}\n`, /refs\/tags\/v1: not a branch/],
		['delete', `(delete) ${ZERO} refs/heads/feat/x ${red}\n`, /refs\/heads\/feat\/x: a delete/],
	];
	// A force: the remote's feat/x is a commit the local one does not contain.
	git(dir, ['checkout', '-q', '-b', 'other', red]);
	put(dir, { 'src/add.js': `${SRC0}// other\n` });
	const other = commit(dir, 'feat: other line');
	cases.push(['force', `refs/heads/feat/x ${edit} refs/heads/feat/x ${other}\n`, /refs\/heads\/feat\/x: a force push/]);
	for (const [what, input, reason] of cases) {
		const r = pushRun(PROJECT_PRE_PUSH, dir, bare, input);
		assert.notEqual(r.status, 0, `${what} is refused: ${r.stderr}`);
		// The project hook keeps its full test-change scan (owner's pick, option A): its hold text is what refuses.
		// A delete carries no commit, so the scan holds nothing for it and the hook's own delete reason refuses it.
		if (what === 'delete') assert.match(r.stderr, reason, 'delete keeps the hook own reason');
		else assert.match(r.stderr, /holds a test change/i, `${what} is held by the project hook's test-change scan`);
		// The kit-source hook keeps its existing test-change hold (lead ruling). A delete carries no commit, so its scan
		// holds nothing today and the kit hook has no delete reason of its own: nothing is pinned for it there.
		if (what === 'delete') continue;
		const k = pushRun(KIT_PRE_PUSH, dir, bare, input);
		assert.notEqual(k.status, 0, `kit hook ${what} is refused: ${k.stderr}`);
		assert.match(k.stderr, /holds a test change/i, `kit hook ${what} keeps its test-change hold`);
	}
	// A remote whose default branch cannot be read (its HEAD names a branch it lacks) while it has branches: the kit hook
	// takes an unknown default as protected, so a test change pushed to any branch is held, never passed as a feature branch.
	git(bare, ['symbolic-ref', 'HEAD', 'refs/heads/gone']);
	assert.doesNotMatch(git(dir, ['ls-remote', '--symref', bare, 'HEAD']), /^ref:/m, 'the remote names no default branch');
	assert.match(git(dir, ['ls-remote', '--heads', bare]), /refs\/heads\/main/, 'the remote has branches');
	const unknown = pushRun(KIT_PRE_PUSH, dir, bare, `refs/heads/feat/x ${edit} refs/heads/feat/x ${red}\n`);
	assert.notEqual(unknown.status, 0, `kit hook, unknown default: ${unknown.stderr}`);
	assert.match(unknown.stderr, /holds a test change/i, 'kit hook, unknown default, keeps its test-change hold');
	// A remote whose default branch is develop: a test change pushed to develop is held, while the same commit on a feature
	// branch of that remote passes. Only the default-branch term can tell develop from a feature branch here.
	git(dir, ['push', '-q', 'origin', `${red}:refs/heads/develop`]);
	git(bare, ['symbolic-ref', 'HEAD', 'refs/heads/develop']);
	assert.match(git(dir, ['ls-remote', '--symref', bare, 'HEAD']), /^ref: refs\/heads\/develop\tHEAD/m, 'the remote names develop its default');
	const onDevelop = pushRun(KIT_PRE_PUSH, dir, bare, `refs/heads/develop ${edit} refs/heads/develop ${red}\n`);
	assert.notEqual(onDevelop.status, 0, `kit hook, push to the default branch develop: ${onDevelop.stderr}`);
	assert.match(onDevelop.stderr, /holds a test change/i, 'kit hook holds a test change pushed to the default branch develop');
	const offDevelop = pushRun(KIT_PRE_PUSH, dir, bare, `refs/heads/feat/x ${edit} refs/heads/feat/x ${red}\n`);
	assert.equal(offDevelop.status, 1, `kit hook, feature branch on a develop remote blocked by test-integrity: ${offDevelop.stderr}`);
	assert.match(offDevelop.stderr, /test integrity|FAIL/i, 'kit hook, feature branch on develop names test integrity');
	assert.doesNotMatch(offDevelop.stderr, /holds a test change/i, 'kit hook, feature branch on develop leaves no test-change hold');
});

// why: catches a commit that weakens a test its parent holds, new test files included, passing CI unseen (K367 S2)
test('test-integrity fails a commit that changes or deletes a line of a test its parent holds, outside a retest: commit', () => {
	// A weakened line of a test the base holds.
	{
		const { dir, base } = prRepo();
		put(dir, { 'tests/add.test.mjs': T0.replace('1 + 1, 2', '1 + 1, 1 + 1') });
		const weak = commit(dir, 'fix: loosen the add check');
		const r = integrity(dir, base);
		assert.equal(r.code, 1, r.out);
		assert.ok(r.out.includes(weak.slice(0, 7)), `names the commit: ${r.out}`);
		assert.match(r.out, /tests\/add\.test\.mjs/);
		// The failure names the remedy (S4): reword the commit to retest: and force-push after the owner's yes.
		assert.match(r.out, /retest:/);
		assert.match(r.out, /force/i);
		assert.match(r.out, /owner/i);
	}
	// A deleted test file.
	{
		const { dir, base } = prRepo();
		fs.rmSync(path.join(dir, 'tests', 'add.test.mjs'));
		commit(dir, 'fix: drop the add test file');
		const r = integrity(dir, base);
		assert.equal(r.code, 1, r.out);
		assert.match(r.out, /tests\/add\.test\.mjs/);
	}
	// A commit that only removes one assertion line: a pure deletion of a line.
	{
		const { dir, base } = prRepo();
		put(dir, { 'tests/add.test.mjs': T0.replace('  assert.equal(1 + 1, 2);\n', '') });
		const cut = commit(dir, 'fix: drop an assertion');
		const r = integrity(dir, base);
		assert.equal(r.code, 1, r.out);
		assert.ok(r.out.includes(cut.slice(0, 7)), `names the commit: ${r.out}`);
		assert.match(r.out, /tests\/add\.test\.mjs/);
	}
	// A new test file (the red commit's own) weakened by a later commit in the range: the file is not on the base.
	{
		const { dir, base } = prRepo();
		put(dir, { 'tests/new.test.mjs': T0.replace("'adds'", "'adds new'") });
		commit(dir, 'test: add the new cases');
		put(dir, { 'tests/new.test.mjs': T0.replace("'adds'", "'adds new'").replace('1 + 1, 2', '1, 1') });
		const weak = commit(dir, 'fix: make the new case pass');
		const r = integrity(dir, base);
		assert.equal(r.code, 1, r.out);
		assert.ok(r.out.includes(weak.slice(0, 7)), `names the commit: ${r.out}`);
		assert.match(r.out, /tests\/new\.test\.mjs/);
	}
	// Control: a source-only change and a new test file with no later edit pass.
	{
		const { dir, base } = prRepo();
		put(dir, { 'src/add.js': `${SRC0}// tidy\n` });
		commit(dir, 'fix: tidy add');
		put(dir, { 'tests/new.test.mjs': T0.replace("'adds'", "'adds new'") });
		commit(dir, 'test: add the new cases');
		const r = integrity(dir, base);
		assert.equal(r.code, 0, r.out);
	}
});

// why: catches a pure addition to a test file switching off a test or a whole file past CI (K367 S3)
test('test-integrity passes a pure addition only inside a new test( block and fails one inside an old test', () => {
	const added = "\ntest('adds two', () => {\n  assert.equal(2 + 2, 4);\n});\n";
	// A new test( block the parent lacks: passes.
	{
		const { dir, base } = prRepo();
		put(dir, { 'tests/add.test.mjs': T0 + added });
		commit(dir, 'test: add the two case');
		const r = integrity(dir, base);
		assert.equal(r.code, 0, r.out);
	}
	// An added process.exit(0) ahead of every test: switches the whole file off.
	{
		const { dir, base } = prRepo();
		put(dir, { 'tests/add.test.mjs': `process.exit(0);\n${T0}` });
		const exit = commit(dir, 'test: add a guard line');
		const r = integrity(dir, base);
		assert.equal(r.code, 1, r.out);
		assert.ok(r.out.includes(exit.slice(0, 7)), `names the commit: ${r.out}`);
		assert.match(r.out, /tests\/add\.test\.mjs/);
	}
	// An added early return inside an old test: switches that test off.
	{
		const { dir, base } = prRepo();
		put(dir, { 'tests/add.test.mjs': T0.replace("() => {\n", "() => {\n  return;\n") });
		commit(dir, 'test: add an early return');
		const r = integrity(dir, base);
		assert.equal(r.code, 1, r.out);
		assert.match(r.out, /tests\/add\.test\.mjs/);
	}
	// An added line inside the new block is still inside it, so a block with its own extra line passes.
	{
		const { dir, base } = prRepo();
		put(dir, { 'tests/add.test.mjs': T0 + added.replace('  assert.equal(2 + 2, 4);\n', '  const four = 4;\n  assert.equal(2 + 2, four);\n') });
		commit(dir, 'test: add the two case');
		assert.equal(integrity(dir, base).code, 0);
	}
	// A statement after the close on the block's own last line, with nothing after it, is a finding too.
	{
		const { dir, base } = prRepo();
		put(dir, { 'tests/add.test.mjs': `${T0}\ntest('x', () => {\n  assert.ok(true);\n}); process.exit(0);\n` });
		commit(dir, 'test: add the x case');
		const r = integrity(dir, base);
		assert.equal(r.code, 1, `trailing statement on the close line: ${r.out}`);
		assert.match(r.out, /tests\/add\.test\.mjs/);
	}
	// A "new" block that closes and then carries a trailing statement on the same added lines is not a pure block.
	{
		const { dir, base } = prRepo();
		const trick = "\ntest('x', () => {\n  assert.ok(true);\n}); process.exit(0); test('y', () => {\n  assert.ok(true);\n});\n";
		put(dir, { 'tests/add.test.mjs': T0 + trick });
		commit(dir, 'test: add the x case');
		const r = integrity(dir, base);
		assert.equal(r.code, 1, `trailing statement: ${r.out}`);
		assert.match(r.out, /tests\/add\.test\.mjs/);
	}
	// Added lines that open a template literal in one new block and close it in another turn every old test between
	// them into text: the file still loads, and the old tests never run.
	{
		const { dir, base } = prRepo();
		const swallow = `test('z', () => {\n  const s = \`\n});\n${T0}\ntest('w', () => {\n  const t = \`;\n});\n`;
		put(dir, { 'tests/add.test.mjs': swallow });
		commit(dir, 'test: add the z and w cases');
		const r = integrity(dir, base);
		assert.equal(r.code, 1, `template literal: ${r.out}`);
		assert.match(r.out, /tests\/add\.test\.mjs/);
	}
	// The same with a block comment opened in an added line and closed in a later one.
	{
		const { dir, base } = prRepo();
		const swallow = `test('z', () => { /*\n});\n${T0}\ntest('w', () => { /* */\n  const t = 1; /*/ */;\n});\n`;
		put(dir, { 'tests/add.test.mjs': swallow });
		commit(dir, 'test: add the z and w cases');
		const r = integrity(dir, base);
		assert.equal(r.code, 1, `block comment: ${r.out}`);
		assert.match(r.out, /tests\/add\.test\.mjs/);
	}
});

// why: catches a retest: commit missing from the owner's list or touching source and passing unseen (K367 S4)
test('test-integrity passes a retest: commit and lists it in retests.json and the step summary, and fails one that touches source', () => {
	const { dir, base } = prRepo();
	put(dir, { 'tests/add.test.mjs': T0.replace('1 + 1, 2', '1 + 1, 1 + 1') });
	const retest = commit(dir, 'retest: tighten the add case');
	const out = kitTemp.makeTemp('integrity-out-');
	const file = path.join(out, 'retests.json');
	const summary = path.join(out, 'summary.md');
	const r = integrity(dir, base, ['--retests', file], { GITHUB_STEP_SUMMARY: summary });
	assert.equal(r.code, 0, r.out);
	const list = JSON.parse(fs.readFileSync(file, 'utf8'));
	assert.equal(list.length, 1, JSON.stringify(list));
	assert.ok(list[0].sha.length >= 7 && retest.startsWith(list[0].sha), `sha ${list[0].sha}`);
	assert.equal(list[0].subject, 'retest: tighten the add case');
	assert.deepEqual(list[0].files, ['tests/add.test.mjs']);
	const line = new RegExp(`^retest: ${list[0].sha.slice(0, 7)}[0-9a-f]* \`retest: tighten the add case\`$`, 'm');
	assert.match(fs.readFileSync(summary, 'utf8'), line);
	// Only a subject that starts with retest: is exempt: a retest: later in the subject, or in the body, is not.
	for (const [subject, body] of [['fix: retest: tighten the add case', null], ['fix: loosen', 'retest: approved']]) {
		const w = prRepo();
		put(w.dir, { 'tests/add.test.mjs': T0.replace('1 + 1, 2', '1 + 1, 1 + 1') });
		git(w.dir, ['add', '-A']);
		git(w.dir, ['commit', '-q', '-m', subject, ...(body ? ['-m', body] : [])]);
		const sha = git(w.dir, ['rev-parse', 'HEAD']);
		const wf = path.join(out, `w${subject.length}.json`);
		const x = integrity(w.dir, w.base, ['--retests', wf]);
		assert.equal(x.code, 1, `${subject}: ${x.out}`);
		assert.ok(x.out.includes(sha.slice(0, 7)), `names the commit: ${x.out}`);
		const listedFile = fs.existsSync(wf) ? JSON.parse(fs.readFileSync(wf, 'utf8')) : [];
		assert.deepEqual(listedFile, [], `${subject} is not listed as a retest`);
	}
	// Every scope form the commit check allows is still a retest.
	{
		const s = prRepo();
		put(s.dir, { 'tests/add.test.mjs': T0.replace('1 + 1, 2', '1 + 1, 1 + 1') });
		const scoped = commit(s.dir, 'retest(add): tighten the add case');
		const sf = path.join(out, 'scoped.json');
		const x = integrity(s.dir, s.base, ['--retests', sf]);
		assert.equal(x.code, 0, x.out);
		const l = JSON.parse(fs.readFileSync(sf, 'utf8'));
		assert.equal(l.length, 1);
		assert.ok(scoped.startsWith(l[0].sha));
	}
	// A retest: commit that also touches a non-test path fails and names that path.
	{
		const bad = prRepo();
		put(bad.dir, { 'tests/add.test.mjs': T0.replace('1 + 1, 2', '1 + 1, 1 + 1'), 'src/add.js': `${SRC0}// sneaked\n` });
		const sneaky = commit(bad.dir, 'retest: tighten the add case');
		const f = integrity(bad.dir, bad.base, ['--retests', path.join(out, 'bad.json')]);
		assert.equal(f.code, 1, f.out);
		assert.ok(f.out.includes(sneaky.slice(0, 7)), `names the commit: ${f.out}`);
		assert.match(f.out, /src\/add\.js/);
	}
});

// why: pin: GitHub runs the base commit's copy of test-integrity in its own job, never the PR's copy (K367 S5)
test('ci.yml runs the base commit copy of test-integrity, never the PR copy, in its own job', () => {
	const ci = fs.readFileSync(CI, 'utf8');
	const start = ci.search(/^ {2}test-integrity:\s*$/m);
	assert.ok(start >= 0, 'ci.yml has a test-integrity job');
	const rest = ci.slice(start + 1);
	const next = rest.search(/^ {2}[A-Za-z0-9_-]+:\s*$/m);
	const job = next < 0 ? rest : rest.slice(0, next);
	assert.match(job, /github\.event_name == 'pull_request'/, 'runs on pull requests');
	assert.match(job, /fetch-depth: 0/, 'full history, so a shallow clone is not what it judges');
	assert.match(job, /git archive "\$BASE_SHA" scripts/, 'unpacks the base commit scripts from git objects');
	assert.match(job, /GIT_NO_REPLACE_OBJECTS: '1'/, 'reads no replace ref');
	assert.match(job, /G="\$RUNNER_TEMP\/base"/, 'the base unpack is the copy it runs');
	assert.match(job, /node "\$G\/scripts\/test-integrity\.mjs" "\$BASE_SHA"[^\n]*--retests "\$RUNNER_TEMP\/retests\.json"/, 'runs the base copy and writes retests.json');
	assert.doesNotMatch(ci, /node\s+(\.\/)?scripts\/test-integrity\.mjs/, 'no step runs the PR copy by its bare path');
	// The required rollup waits for the job and fails on anything but success or skipped.
	const kStart = ci.search(/^ {2}kit-tests:\s*$/m);
	assert.ok(kStart >= 0, 'ci.yml has the kit-tests rollup');
	const kRest = ci.slice(kStart + 1);
	const kNext = kRest.search(/^ {2}[A-Za-z0-9_-]+:\s*$/m);
	const kit = kNext < 0 ? kRest : kRest.slice(0, kNext);
	assert.match(kit, /^ {4}needs: \[[^\]]*\btest-integrity\b[^\]]*\]/m, 'kit-tests needs test-integrity');
	assert.match(kit, /needs\.test-integrity\.result != 'success' && needs\.test-integrity\.result != 'skipped'/, 'its gate fails on any result but success or skipped'); // pin: 1 GitHub reads the expression
	// Every use of the script, in any spelling, sits under the base unpack.
	const uses = ci.split('\n').filter((l) => l.includes('test-integrity.mjs') && !/^\s*#/.test(l));
	assert.ok(uses.length > 0, 'ci.yml uses the script');
	for (const l of uses) assert.ok(!l.replace(/\$G\/scripts\/test-integrity\.mjs/g, '').includes('test-integrity.mjs'), `not under the base unpack: ${l.trim()}`);
});

// note: title preserved from sweep commit 21cee3e6 (2.6.5.closeout.json is 1-commit immutable); assertions cover K367 S6 GITHUB_STEP_SUMMARY retest rendering
// why: guards rule:test-integrity (K367 S6 CI $GITHUB_STEP_SUMMARY retest visibility and PR body audits without retest: SHA stall)
test('the PR body check fails a body that leaves out a retest: commit of the PR and passes one that lists it', () => {
	const ci = fs.readFileSync(path.resolve('.github/workflows/ci.yml'), 'utf8');
	const tiJob = (ci.split(/^  test-integrity:$/m)[1] || '').split(/^  [A-Za-z0-9_-]+:$/m)[0];
	assert.notEqual(tiJob.length, 0, 'test-integrity job must exist in ci.yml');
	assert.match(tiJob, /--retests "\$RUNNER_TEMP\/retests\.json"/, 'test-integrity must write retests.json');
	assert.match(tiJob, /GITHUB_STEP_SUMMARY/, 'test-integrity must render retests.json into $GITHUB_STEP_SUMMARY');

	const { dir, base } = prRepo();
	put(dir, { 'src/add.js': `${SRC0}// tidy\n` });
	commit(dir, 'feat: tidy add');
	put(dir, { 'tests/add.test.mjs': T0.replace('1 + 1, 2', '1 + 1, 1 + 1') });
	const retest = commit(dir, 'retest: tighten the add case');
	const short = retest.slice(0, 7);

	// test-integrity.mjs still records every retest: commit into --retests JSON and GITHUB_STEP_SUMMARY.
	const retestsFile = path.join(dir, 'retests.json');
	const summaryFile = path.join(dir, 'step-summary.md');
	const ti = spawnSync(process.execPath, [path.resolve('scripts/test-integrity.mjs'), base, '--retests', retestsFile], {
		cwd: dir,
		env: isolatedEnv({ GITHUB_STEP_SUMMARY: summaryFile }),
		encoding: 'utf8',
	});
	assert.equal(ti.status, 0, ti.stdout + ti.stderr);
	const rows = JSON.parse(fs.readFileSync(retestsFile, 'utf8'));
	assert.equal(rows.length, 1);
	assert.equal(rows[0].sha.slice(0, 7), short);
	assert.equal(rows[0].subject, 'retest: tighten the add case');
	assert.equal(Array.isArray(rows[0].files), true);
	assert.equal(rows[0].files.includes('tests/add.test.mjs'), true);
	const summaryText = fs.readFileSync(summaryFile, 'utf8');
	assert.match(summaryText, new RegExp(`retest: ${short}`));
	assert.match(summaryText, /tighten the add case/);
	assert.equal(ti.stderr, '');
	assert.match(ti.stdout, /retest:/);

	// Standard and lean PR body audits pass without manual retest: SHA lines (zero body churn).
	const bodyFile = path.join(dir, 'body.md');
	fs.writeFileSync(bodyFile, honestBody());
	const stdAudit = path.resolve('user/kit-tools/audits/pr-body-audit.mjs');
	const stdRes = spawnSync(process.execPath, [stdAudit, bodyFile, STD_TITLE, '31'], {
		cwd: dir,
		env: isolatedEnv({ PR_BASE: base }),
		encoding: 'utf8',
	});
	assert.equal(stdRes.status, 0, stdRes.stdout + stdRes.stderr);
	assert.match(stdRes.stdout, /AUDIT PASSED/);
	assert.doesNotMatch(stdRes.stdout + stdRes.stderr, /retest: commit/);

	const lean = [
		'## Commit hook: run server and related browser tests on commit',
		'<!-- pr-body:lean-v4 -->',
		'',
		'Every commit ran the whole unit suite. Now the quick server project runs whole',
		'and the slow browser project runs only the related tests.',
		'',
		'### 1. Staged selection',
		'What: The hook picks what to run from the staged paths.',
		'Why: A full suite on every commit is slower than the change needs.',
		'Before: every commit ran the whole unit suite.',
		'After: related tests run, and CI still runs everything.',
		'',
		'### Safety checks and rollback',
		'No user-facing change. Rollback is one revert of the merge commit.',
		'',
		'**End Human Review**',
		'---',
		'**Start Agent Review**',
		'',
		'<details>',
		'<summary>Catch-up record</summary>',
		'',
		'- Fix tier: privacy, supply chain, legal, code security, and secrets or account information are clean.',
		'',
		'</details>',
		'',
	].join('\n');
	const leanFile = path.join(dir, 'lean-body.md');
	fs.writeFileSync(leanFile, lean);
	const leanAudit = path.resolve('user/kit-tools/audits/pr-body-audit-lean.mjs');
	const leanRes = spawnSync(process.execPath, [leanAudit, leanFile, 'feat: run server and related browser tests on commit'], {
		cwd: dir,
		env: isolatedEnv({ PR_BASE: base }),
		encoding: 'utf8',
	});
	assert.equal(leanRes.status, 0, leanRes.stdout + leanRes.stderr);
	assert.doesNotMatch(leanRes.stdout + leanRes.stderr, /retest: commit/);
});

// why: catches a changed parent test hidden by a merge, rename, case change, binary file or replace ref (K367 S2 bypass)
test('test-integrity still fails a test change hidden by a merge, a rename, a case change, a binary file or a replace ref', () => {
	// A merge commit whose resolution weakens the test: only the combined diff shows it.
	{
		const { dir, base } = prRepo();
		git(dir, ['checkout', '-q', '-b', 'side', base]);
		put(dir, { 'src/side.js': 'export const side = 1;\n' });
		commit(dir, 'feat: side');
		git(dir, ['checkout', '-q', 'feat/x']);
		put(dir, { 'src/own.js': 'export const own = 1;\n' });
		commit(dir, 'feat: own');
		git(dir, ['merge', '-q', '--no-ff', '--no-commit', 'side']);
		put(dir, { 'tests/add.test.mjs': T0.replace('1 + 1, 2', '1 + 1, 1 + 1') });
		const merge = commit(dir, 'merge side');
		const r = integrity(dir, base);
		assert.equal(r.code, 1, `merge: ${r.out}`);
		assert.ok(r.out.includes(merge.slice(0, 7)), `merge: names the commit: ${r.out}`);
		assert.match(r.out, /tests\/add\.test\.mjs/);
	}
	// Control: a clean merge of a source-only side branch passes.
	{
		const { dir, base } = prRepo();
		git(dir, ['checkout', '-q', '-b', 'side', base]);
		put(dir, { 'src/side.js': 'export const side = 1;\n' });
		commit(dir, 'feat: side');
		git(dir, ['checkout', '-q', 'feat/x']);
		put(dir, { 'src/own.js': 'export const own = 1;\n' });
		commit(dir, 'feat: own');
		git(dir, ['merge', '-q', '--no-ff', '-m', 'merge side', 'side']);
		assert.equal(integrity(dir, base).code, 0);
	}
	// A rename of the test out of the test folders.
	{
		const { dir, base } = prRepo();
		git(dir, ['mv', 'tests/add.test.mjs', 'src/moved.js']);
		commit(dir, 'fix: move the add test');
		const r = integrity(dir, base);
		assert.equal(r.code, 1, `rename: ${r.out}`);
		assert.match(r.out, /tests\/add\.test\.mjs/);
	}
	// A case-only rename, made in the index so the file system's case rules cannot hide it.
	{
		const { dir, base } = prRepo();
		const blob = git(dir, ['rev-parse', 'HEAD:tests/add.test.mjs']);
		git(dir, ['rm', '-q', '--cached', 'tests/add.test.mjs']);
		git(dir, ['update-index', '--add', '--cacheinfo', `100644,${blob},tests/Add.test.mjs`]);
		git(dir, ['commit', '-q', '-m', 'fix: tidy names']);
		const r = integrity(dir, base);
		assert.equal(r.code, 1, `case change: ${r.out}`);
		assert.match(r.out, /tests\/add\.test\.mjs/i);
	}
	// A binary test fixture, which numstat prints as "-	-" with no count.
	{
		const { dir, base } = prRepo({ 'tests/data/blob.bin': Buffer.from([0, 1, 2, 3]) });
		fs.writeFileSync(path.join(dir, 'tests', 'data', 'blob.bin'), Buffer.from([0, 1, 2, 4]));
		commit(dir, 'fix: change the fixture');
		const r = integrity(dir, base);
		assert.equal(r.code, 1, `binary: ${r.out}`);
		assert.match(r.out, /tests\/data\/blob\.bin/);
	}
	// A replace ref that hands the base back with the weakened test already in it: the true diff is read.
	{
		const { dir, base } = prRepo();
		put(dir, { 'tests/add.test.mjs': T0.replace('1 + 1, 2', '1 + 1, 1 + 1') });
		const weak = commit(dir, 'fix: loosen the add check');
		const fake = git(dir, ['commit-tree', `${weak}^{tree}`, '-m', 'base as the PR wants it']);
		git(dir, ['replace', base, fake]);
		const r = integrity(dir, base);
		assert.equal(r.code, 1, `replace ref: ${r.out}`);
		assert.match(r.out, /tests\/add\.test\.mjs/);
	}
	// The whole branch against its base: main moves on with a test edit (the base holds it), the branch merges main and
	// takes its own side of the test back. No single commit's diff in the range shows a change, yet the test differs.
	{
		const { dir, base } = prRepo();
		git(dir, ['checkout', '-q', 'main']);
		put(dir, { 'tests/add.test.mjs': T0.replace('1 + 1, 2', '2 + 2, 4') });
		const mainTip = commit(dir, 'test: tighten the add case');
		git(dir, ['checkout', '-q', 'feat/x']);
		put(dir, { 'src/own.js': 'export const own = 1;\n' });
		commit(dir, 'feat: own');
		git(dir, ['merge', '-q', '--no-ff', '-s', 'ours', '-m', 'merge main', 'main']);
		const r = integrity(dir, mainTip);
		assert.equal(r.code, 1, `net change: ${r.out}`);
		assert.match(r.out, /tests\/add\.test\.mjs/);
	}
	// A merge that drops lines of a base-side test which a clean automatic merge would keep: the same net check holds it.
	{
		const { dir, base } = prRepo();
		git(dir, ['checkout', '-q', 'main']);
		put(dir, { 'tests/add.test.mjs': `${T0}\ntest('adds two', () => {\n  assert.equal(2 + 2, 4);\n});\n` });
		const mainTip = commit(dir, 'test: add the two case');
		git(dir, ['checkout', '-q', 'feat/x']);
		put(dir, { 'src/own.js': 'export const own = 1;\n' });
		commit(dir, 'feat: own');
		git(dir, ['merge', '-q', '--no-ff', '-s', 'ours', '-m', 'merge main', 'main']);
		const r = integrity(dir, mainTip);
		assert.equal(r.code, 1, `dropped base lines: ${r.out}`);
		assert.match(r.out, /tests\/add\.test\.mjs/);
		// Control: the clean automatic merge keeps them and passes.
		git(dir, ['reset', '-q', '--hard', 'HEAD~1']);
		git(dir, ['merge', '-q', '--no-ff', '-m', 'merge main', 'main']);
		assert.equal(integrity(dir, mainTip).code, 0);
	}
	// A weaker copy of a test the red commit added, brought in by a merge that takes the side copy, with one more commit on
	// top so the merge is not HEAD: the file is not on the base, so only the red commit's copy shows what was weakened.
	{
		const { dir, base } = prRepo();
		const strong = T0.replace("'adds'", "'adds new'");
		const weaker = strong.replace('1 + 1, 2', '1, 1');
		git(dir, ['checkout', '-q', '-b', 'side', base]);
		put(dir, { 'tests/new.test.mjs': weaker });
		commit(dir, 'feat: side copy');
		git(dir, ['checkout', '-q', 'feat/x']);
		put(dir, { 'tests/new.test.mjs': strong });
		commit(dir, 'test: add the new cases');
		spawnSync('git', ['merge', '--no-ff', '--no-commit', 'side'], { cwd: dir, env: isolatedEnv(GIT_ID), encoding: 'utf8' });
		put(dir, { 'tests/new.test.mjs': weaker });
		const merge = commit(dir, 'merge side');
		put(dir, { 'src/own.js': 'export const own = 1;\n' });
		commit(dir, 'feat: own');
		assert.notEqual(git(dir, ['rev-parse', 'HEAD']), merge, 'the merge is not HEAD');
		const r = integrity(dir, base);
		assert.equal(r.code, 1, `merge brought a weaker copy: ${r.out}`);
		assert.match(r.out, /tests\/new\.test\.mjs/);
	}
	// A merge whose result equals the base is not skipped when an in-range parent changed the path: (a) the result resets
	// a test file to the base copy and discards an assertion a parent added inside an old test; (b) the result deletes a
	// test file a parent holds (absent and absent are not "equal"); control: no parent touched the path, so it passes.
	// Each has one more commit on top so the merge is not HEAD.
	for (const [what, sideEdit, resolve, want] of [
		['reset to base', { 'tests/add.test.mjs': T0.replace('  assert.equal(1 + 1, 2);\n', '  assert.equal(1 + 1, 2);\n  assert.equal(2 + 2, 4);\n') }, () => ({ 'tests/add.test.mjs': T0 }), 1],
		['deleted', { 'tests/extra.test.mjs': T0.replace("'adds'", "'extra'") }, null, 1],
		['control: untouched by a parent', { 'src/side.js': 'export const side = 1;\n' }, () => ({ 'tests/add.test.mjs': T0 }), 0],
	]) {
		const { dir, base } = prRepo();
		git(dir, ['checkout', '-q', '-b', 'side', base]);
		put(dir, sideEdit);
		commit(dir, what === 'reset to base' ? 'retest: add an assertion' : 'test: side change');
		git(dir, ['checkout', '-q', 'feat/x']);
		put(dir, { 'src/own.js': 'export const own = 1;\n' });
		commit(dir, 'feat: own');
		spawnSync('git', ['merge', '--no-ff', '--no-commit', 'side'], { cwd: dir, env: isolatedEnv(GIT_ID), encoding: 'utf8' });
		if (resolve) put(dir, resolve());
		else fs.rmSync(path.join(dir, 'tests', 'extra.test.mjs'));
		const merge = commit(dir, 'merge side');
		put(dir, { 'src/more.js': 'export const more = 1;\n' });
		commit(dir, 'feat: more');
		assert.notEqual(git(dir, ['rev-parse', 'HEAD']), merge, 'the merge is not HEAD');
		const r = integrity(dir, base);
		assert.equal(r.code, want, `merge ${what}: ${r.out}`);
		if (want === 1) assert.ok(r.out.includes(merge.slice(0, 7)), `merge ${what}: names the merge: ${r.out}`);
	}
	// A test under a folder named ":" and one whose name starts with ":(" are judged like any other: a path is never read
	// as pathspec magic. Made in the index, since a working folder cannot hold such names on every system.
	{
		const { dir, base } = prRepo();
		const stage = (rel, body) => {
			const h = spawnSync('git', ['hash-object', '-w', '--stdin'], { cwd: dir, env: isolatedEnv(GIT_ID), input: body, encoding: 'utf8' }).stdout.trim();
			git(dir, ['-c', 'core.protectNTFS=false', 'update-index', '--add', '--cacheinfo', `100644,${h},${rel}`]);
		};
		const paths = [':/odd.test.mjs', ':(top)odd.test.mjs'];
		for (const p of paths) stage(p, T0.replace("'adds'", "'odd'"));
		git(dir, ['commit', '-q', '-m', 'test: add the odd cases']);
		for (const p of paths) stage(p, T0.replace("'adds'", "'odd'").replace('1 + 1, 2', '1, 1'));
		git(dir, ['commit', '-q', '-m', 'fix: make the odd case pass']);
		const r = integrity(dir, base);
		assert.equal(r.code, 1, `odd path names: ${r.out}`);
		for (const p of paths) assert.ok(r.out.includes(`${p}: a line of the test is changed or removed`), `${p} is judged by its lines like any test: ${r.out}`); // pin: 1 the step summary is read for the merge yes
	}
	// A merge whose result lacks a test file the base holds fails as a deletion even when neither in-range parent holds it:
	// the branch was cut before the file existed, the base (main) added it, and the merge of main drops it.
	{
		const dir = kitTemp.makeTemp('integrity-repo-');
		git(dir, ['init', '-q', '-b', 'main']);
		put(dir, { 'src/add.js': SRC0 });
		commit(dir, 'chore: before the test');
		git(dir, ['checkout', '-q', '-b', 'feat/x']);
		put(dir, { 'src/own.js': 'export const own = 1;\n' });
		commit(dir, 'feat: own');
		git(dir, ['checkout', '-q', 'main']);
		put(dir, { 'tests/add.test.mjs': T0 });
		const base = commit(dir, 'test: add the add case');
		git(dir, ['checkout', '-q', 'feat/x']);
		spawnSync('git', ['merge', '--no-ff', '--no-commit', 'main'], { cwd: dir, env: isolatedEnv(GIT_ID), encoding: 'utf8' });
		fs.rmSync(path.join(dir, 'tests', 'add.test.mjs'));
		commit(dir, 'merge main');
		put(dir, { 'src/more.js': 'export const more = 1;\n' });
		commit(dir, 'feat: more');
		const r = integrity(dir, base);
		assert.equal(r.code, 1, `merge dropped a base test: ${r.out}`);
		assert.match(r.out, /tests\/add\.test\.mjs/);
		assert.match(r.out, /deleted/i);
	}
	// A clean merge of main passes when main edited a line of an existing test in a retest: commit and the branch never
	// touched tests: a merge may not drop what the branch's own side did, but it brings main's own edits. Two shapes: a local
	// `git merge main` with one commit on top, and the CI merge ref, a commit-tree merge with parents (base, feature head).
	// An evil merge, whose result weakens a line neither parent changed, still fails.
	{
		const mainEdit = T0.replace('1 + 1, 2', '2 + 2, 4');
		const cut = () => {
			const { dir, base: b0 } = prRepo();
			git(dir, ['checkout', '-q', 'main']);
			put(dir, { 'tests/add.test.mjs': mainEdit });
			const mainTip = commit(dir, 'retest: tighten the add case');
			git(dir, ['checkout', '-q', 'feat/x']);
			put(dir, { 'src/own.js': 'export const own = 1;\n' });
			const feat = commit(dir, 'feat: own');
			return { dir, b0, mainTip, feat };
		};
		{
			const { dir, b0 } = cut();
			git(dir, ['merge', '-q', '--no-ff', '-m', 'merge main', 'main']);
			put(dir, { 'src/more.js': 'export const more = 1;\n' });
			commit(dir, 'feat: more');
			const r = integrity(dir, b0);
			assert.equal(r.code, 0, `local clean merge of main with a retest edit: ${r.out}`);
		}
		{
			const { dir, mainTip, feat } = cut();
			git(dir, ['merge', '-q', '--no-ff', '-m', 'merge main', 'main']);
			const tree = git(dir, ['rev-parse', 'HEAD^{tree}']);
			const ref = git(dir, ['commit-tree', tree, '-p', mainTip, '-p', feat, '-m', 'Merge pull request']);
			git(dir, ['checkout', '-q', '--detach', ref]);
			const r = integrity(dir, mainTip);
			assert.equal(r.code, 0, `CI merge ref (base, feature head): ${r.out}`);
		}
		{
			const { dir, b0 } = cut();
			git(dir, ['merge', '-q', '--no-ff', '--no-commit', 'main']);
			put(dir, { 'tests/add.test.mjs': T0.replace('1 + 1, 2', '1, 1') });
			const evil = commit(dir, 'merge main');
			put(dir, { 'src/more.js': 'export const more = 1;\n' });
			commit(dir, 'feat: more');
			const r = integrity(dir, b0);
			assert.equal(r.code, 1, `evil merge: ${r.out}`);
			assert.ok(r.out.includes(evil.slice(0, 7)), `evil merge: names the merge: ${r.out}`);
		}
	}
	// A merge built with commit-tree (parents: the base, the feature head) whose tree is the feature's drops a test the base
	// holds, at a path that is pathspec magic (":/x.test.mjs") and at a plain one run from a subfolder of the checkout.
	for (const [rel, sub] of [[':/x.test.mjs', ''], ['tests/add.test.mjs', 'src']]) {
		const { dir } = prRepo();
		git(dir, ['checkout', '-q', '-b', 'older', 'main']);
		git(dir, ['rm', '-q', '-r', 'tests']);
		const older = commit(dir, 'chore: before the test');
		git(dir, ['checkout', '-q', '-b', 'feat/y']);
		put(dir, { 'src/own.js': 'export const own = 1;\n' });
		const feat = commit(dir, 'feat: own');
		// The base: the older commit plus the test, built in a private index so no working folder has to hold the path.
		const idx = path.join(kitTemp.makeTemp('integrity-idx-'), 'index');
		const priv = (args, input) => {
			const x = spawnSync('git', ['-c', 'core.protectNTFS=false', ...args], { cwd: dir, env: isolatedEnv({ ...GIT_ID, GIT_INDEX_FILE: idx }), input, encoding: 'utf8' });
			assert.equal(x.status, 0, `git ${args.join(' ')}: ${x.stderr}`);
			return x.stdout.trim();
		};
		priv(['read-tree', older]);
		const blob = priv(['hash-object', '-w', '--stdin'], T0);
		priv(['update-index', '--add', '--cacheinfo', `100644,${blob},${rel}`]);
		const base = git(dir, ['commit-tree', priv(['write-tree']), '-p', older, '-m', 'test: add the case']);
		const merge = git(dir, ['commit-tree', `${feat}^{tree}`, '-p', base, '-p', feat, '-m', 'Merge pull request']);
		git(dir, ['checkout', '-q', '--detach', merge]);
		assert.ok(fs.existsSync(SCRIPT), 'scripts/test-integrity.mjs exists');
		const cwd = sub ? path.join(dir, sub) : dir;
		const x = spawnSync(process.execPath, [SCRIPT, base], { cwd, env: isolatedEnv({ GITHUB_STEP_SUMMARY: '' }), encoding: 'utf8' });
		assert.equal(x.status, 1, `merge dropped ${rel}${sub ? ` (run from ${sub}/)` : ''}: ${x.stdout}${x.stderr}`);
	}
	// Text in a test file that looks like a diff header ("new file mode") does not stand in for a header: a changed line
	// in such a file is still judged.
	{
		const body = "new file mode 100644\ndeleted file mode 100644\nBinary files a and b differ\n";
		const { dir, base } = prRepo({ 'tests/headers.test.mjs': `${T0.replace("'adds'", "'headers'")}\n// ${body.replace(/\n/g, '\n// ')}\n${body.split('\n').map((l) => `const s${l.length} = \`\n${l}\n\`;`).join('\n')}\n` });
		const text = fs.readFileSync(path.join(dir, 'tests', 'headers.test.mjs'), 'utf8');
		fs.writeFileSync(path.join(dir, 'tests', 'headers.test.mjs'), text.replace('1 + 1, 2', '1, 1'));
		const sha = commit(dir, 'fix: change the headers case');
		const r = integrity(dir, base);
		assert.equal(r.code, 1, `header text: ${r.out}`);
		assert.ok(r.out.includes(sha.slice(0, 7)), `names the commit: ${r.out}`);
		assert.match(r.out, /tests\/headers\.test\.mjs/);
	}
});

// why: catches the same range giving a different verdict on a second run of test-integrity (K367 S2 repeat)
test('test-integrity gives the same verdict, findings and retests list on the same range run twice', () => {
	const sorted = (s) => s.split('\n').filter(Boolean).sort();
	const bad = prRepo();
	put(bad.dir, { 'tests/add.test.mjs': T0.replace('1 + 1, 2', '1 + 1, 1 + 1') });
	const first = commit(bad.dir, 'fix: loosen the add check');
	put(bad.dir, { 'tests/add.test.mjs': `process.exit(0);\n${T0}` });
	const second = commit(bad.dir, 'fix: add a guard line');
	const a = integrity(bad.dir, bad.base);
	const b = integrity(bad.dir, bad.base);
	assert.equal(a.code, 1, a.out);
	assert.equal(b.code, a.code);
	assert.deepEqual(sorted(b.out), sorted(a.out));
	for (const sha of [first, second]) assert.ok(a.out.includes(sha.slice(0, 7)) && b.out.includes(sha.slice(0, 7)), `both runs name ${sha.slice(0, 7)}`);
	// A passing range with a retest: the same code and the same list both times.
	const ok = prRepo();
	put(ok.dir, { 'tests/add.test.mjs': T0.replace('1 + 1, 2', '1 + 1, 1 + 1') });
	commit(ok.dir, 'retest: tighten the add case');
	const out = kitTemp.makeTemp('integrity-twice-');
	const x = integrity(ok.dir, ok.base, ['--retests', path.join(out, 'a.json')]);
	const y = integrity(ok.dir, ok.base, ['--retests', path.join(out, 'b.json')]);
	assert.equal(x.code, 0, x.out);
	assert.equal(y.code, 0, y.out);
	assert.equal(fs.readFileSync(path.join(out, 'b.json'), 'utf8'), fs.readFileSync(path.join(out, 'a.json'), 'utf8'));
});

// why: catches an unreadable base or a shallow clone passing the check as if nothing was found (K367 S7 fail-closed)
test('test-integrity exits 2 and says why when the base is unreadable, the clone is shallow or git cannot run', () => {
	// A base sha that is no commit here.
	{
		const { dir } = prRepo();
		commit(dir, 'fix: something');
		const r = integrity(dir, 'f'.repeat(40));
		assert.equal(r.code, 2, r.out);
		assert.ok(r.out.includes('ffffff'), `names the base: ${r.out}`);
	}
	// No base given.
	{
		const { dir } = prRepo();
		assert.equal(spawnSync(process.execPath, [SCRIPT], { cwd: dir, env: isolatedEnv(), encoding: 'utf8' }).status, 2);
	}
	// A shallow clone, with the base inside it: the history a weakening could sit in may be cut off.
	{
		const { dir } = prRepo();
		const first = commit(dir, 'feat: one');
		put(dir, { 'src/add.js': `${SRC0}// two\n` });
		commit(dir, 'feat: two');
		const parent = kitTemp.makeTemp('integrity-clone-');
		const clone = path.join(parent, 'c');
		git(parent, ['clone', '-q', '--depth', '2', pathToFileURL(dir).href, clone]);
		assert.ok(fs.existsSync(path.join(clone, '.git', 'shallow')), 'the clone is shallow');
		const r = integrity(clone, first);
		assert.equal(r.code, 2, r.out);
		assert.match(r.out, /shallow/i);
	}
	// git missing from PATH: the check cannot read anything, so it fails closed and says git was not found.
	{
		const { dir, base } = prRepo();
		commit(dir, 'fix: something');
		const env = isolatedEnv({ GITHUB_STEP_SUMMARY: '' });
		for (const k of Object.keys(env)) if (k.toLowerCase() === 'path') delete env[k];
		env.PATH = kitTemp.makeTemp('integrity-nopath-');
		assert.ok(fs.existsSync(SCRIPT), 'scripts/test-integrity.mjs exists');
		const r = spawnSync(process.execPath, [SCRIPT, base], { cwd: dir, env, encoding: 'utf8' });
		assert.equal(r.status, 2, `${r.stdout}${r.stderr}`);
		assert.match(`${r.stdout}${r.stderr}`, /git[^\n]*(not found|ENOENT|cannot|could not)/i);
	}
	// A folder that is no repository.
	{
		const r = integrity(kitTemp.makeTemp('integrity-none-'), 'a'.repeat(40));
		assert.equal(r.code, 2, r.out);
	}
});

// why: catches a fresh test( block whose arguments run code at load time or sit inside an old test passing as a pure addition
test('test-integrity fails a fresh test( block whose arguments are not a string, options and a function, or that sits in an old test', () => {
	// The arguments run at load time and replace assert.equal with a no-op for every test after it.
	{
		const { dir, base } = prRepo();
		put(dir, { 'tests/add.test.mjs': `${T0}\ntest('setup', (assert.equal = () => {}, () => {}));\n` });
		commit(dir, 'test: add the setup case');
		const r = integrity(dir, base);
		assert.equal(r.code, 1, `a comma expression as the callback: ${r.out}`);
		assert.match(r.out, /tests\/add\.test\.mjs/);
	}
	// A well-formed block at column 0 that sits inside an old test's own lines runs in that test's scope.
	{
		const { dir, base } = prRepo();
		put(dir, { 'tests/add.test.mjs': T0.replace("() => {\n", "() => {\ntest('inner', () => {\n  assert.ok(true);\n});\n") });
		commit(dir, 'test: add the inner case');
		const r = integrity(dir, base);
		assert.equal(r.code, 1, `a block inside an old test: ${r.out}`);
		assert.match(r.out, /tests\/add\.test\.mjs/);
	}
	// Control: a string name, an options object and a function literal is a fresh block and passes.
	{
		const { dir, base } = prRepo();
		put(dir, { 'tests/add.test.mjs': `${T0}\ntest('adds two', { timeout: 5000 }, () => {\n  assert.equal(2 + 2, 4);\n});\n` });
		commit(dir, 'test: add the two case');
		const r = integrity(dir, base);
		assert.equal(r.code, 0, r.out);
	}
});

// why: catches a regex literal holding a bracket hiding the real end of a fresh block so a process.exit rides inside it
test('test-integrity fails a process.exit line that a regex literal with a bracket hides inside a fresh test( block', () => {
	const trick = "\ntest('r', () => {\n  const a = /\\(/;\n});\nprocess.exit(0);\ntest('s', () => {\n  const b = /\\)/;\n});\n";
	const { dir, base } = prRepo();
	put(dir, { 'tests/add.test.mjs': T0.replace("\ntest('adds'", `${trick}\ntest('adds'`) });
	const exit = commit(dir, 'test: add the r and s cases');
	const r = integrity(dir, base);
	assert.equal(r.code, 1, `a process.exit between two fresh blocks: ${r.out}`);
	assert.ok(r.out.includes(exit.slice(0, 7)), `names the commit: ${r.out}`);
	assert.match(r.out, /tests\/add\.test\.mjs/);
});

// why: catches a commit that edits the test runner or CI wiring and drops tests unlisted for the merge yes
test('test-integrity lists a commit that touches scripts/test-run.mjs or .github/workflows as kind runner, and does not fail it', () => {
	const { dir, base } = prRepo({ 'scripts/test-run.mjs': 'export const run = 1;\n', '.github/workflows/ci.yml': 'name: ci\n' });
	put(dir, { 'scripts/test-run.mjs': 'export const run = 2;\n', '.github/workflows/ci.yml': 'name: ci2\n' });
	const runner = commit(dir, 'fix: change the runner and the workflow');
	put(dir, { 'src/add.js': `${SRC0}// tidy\n` });
	commit(dir, 'fix: tidy add');
	const out = kitTemp.makeTemp('integrity-out-');
	const file = path.join(out, 'retests.json');
	const summary = path.join(out, 'summary.md');
	const r = integrity(dir, base, ['--retests', file], { GITHUB_STEP_SUMMARY: summary });
	assert.equal(r.code, 0, `a runner change is listed, never failed: ${r.out}`);
	const list = JSON.parse(fs.readFileSync(file, 'utf8'));
	assert.equal(list.length, 1, `only the runner commit is listed: ${JSON.stringify(list)}`);
	assert.ok(runner.startsWith(list[0].sha), `sha ${list[0].sha}`);
	assert.equal(list[0].kind, 'runner');
	const line = fs.existsSync(summary) ? fs.readFileSync(summary, 'utf8').split('\n').find((l) => l.includes(runner.slice(0, 7))) : '';
	assert.match(line || '', /runner/, 'the step summary lists the runner commit');
});

// why: catches a retest subject with an open HTML comment or control character hiding later retest lines in the summary
test('test-integrity prints each retest subject in a code span with no angle brackets, ampersands or control characters', () => {
	const { dir, base } = prRepo();
	put(dir, { 'tests/add.test.mjs': T0.replace('1 + 1, 2', '1 + 1, 1 + 1') });
	commit(dir, 'retest: hide <!-- the rest & more \u001b[31m');
	put(dir, { 'tests/add.test.mjs': T0.replace('1 + 1, 2', '1 + 1, 3 - 1') });
	commit(dir, 'retest: second line stays visible');
	const out = kitTemp.makeTemp('integrity-out-');
	const summary = path.join(out, 'summary.md');
	const r = integrity(dir, base, ['--retests', path.join(out, 'retests.json')], { GITHUB_STEP_SUMMARY: summary });
	assert.equal(r.code, 0, r.out);
	const text = fs.readFileSync(summary, 'utf8');
	assert.doesNotMatch(text, /[<>&]/, `no angle bracket or ampersand reaches the summary: ${text}`);
	assert.doesNotMatch(text, /[\u0000-\u0009\u000b-\u001f\u007f]/, 'no control character reaches the summary');
	const span = (words) => new RegExp(`\\x60[^\\x60\\n]*${words}[^\\x60\\n]*\\x60`);
	assert.match(text, span('hide[^`\\n]*the rest'), `the first subject is in a code span: ${text}`);
	assert.match(text, span('second line stays visible'), `the later subject is in a code span: ${text}`);
});

// why: catches test-integrity on assert.ok(true), a zero-assertion test and a mock-only test (U1 each)
test('test-integrity flags a new test that asserts true, asserts nothing or checks only a mock, and not a real one', () => {
	const WEAK = [
		"import { test, mock } from 'node:test';",
		"import assert from 'node:assert/strict';",
		"import { add } from '../src/add.js';",
		'',
		"test('tautology holds', () => {",
		'\tassert.ok(true);',
		'});',
		'',
		"test('no assertion at all', () => {",
		'\tadd(1, 2);',
		'});',
		'',
		"test('mock only check', () => {",
		'\tconst fn = mock.fn(() => 1);',
		'\tfn();',
		'\tassert.equal(fn.mock.calls.length, 1);',
		'});',
		'',
		"test('real sum check', () => {",
		'\tassert.equal(add(1, 2), 3);',
		'});',
		'',
	].join('\n');
	const { dir, base } = prRepo();
	put(dir, { 'tests/weak.test.mjs': WEAK });
	commit(dir, 'test: add weak cases');
	const r = integrity(dir, base);
	assert.equal(r.code, 1, r.out);
	for (const name of ['tautology holds', 'no assertion at all', 'mock only check']) assert.match(r.out, new RegExp(name), `${name} is named`);
	assert.doesNotMatch(r.out, /real sum check/, 'a test that checks real code is not named');
});

// why: catches test-check with a mustCoverIds sub-ID no test names (U1 fails)
test('test-check fails a mustCoverIds sub-ID that no test names, and passes one a test names', () => {
	const CHECK = path.resolve('scripts/test-check.mjs');
	const dir = kitTemp.makeTemp('integrity-must-');
	for (const f of ['scripts/test-run.mjs', 'scripts/mutation-check.mjs', 'tests/harness.mjs', 'tests/map-trace.cjs', 'project/.claude/kit-temp.cjs', 'project/standards/INDEX.md']) {
		put(dir, { [f]: fs.readFileSync(path.resolve(f), 'utf8') });
	}
	const head = "import { test } from './harness.mjs';\nimport assert from 'node:assert/strict';\nimport { createRequire } from 'node:module';\nconst a = createRequire(import.meta.url)('../src/a.cjs');\n";
	put(dir, { '.gitignore': 'tests/.map.json\n', 'src/a.cjs': 'exports.isPos = (x) => x >= 0;\n', 'tests/a.test.mjs': `${head}test('one is positive', () => { assert.equal(a.isPos(1), true); });\n` });
	git(dir, ['init', '-q', '-b', 'main']);
	const base = commit(dir, 'chore: base');
	put(dir, { 'src/a.cjs': 'exports.isPos = (x) => x > 0;\n', 'tests/a.test.mjs': `${head}test('one is positive', () => { assert.equal(a.isPos(1), true); });\n// why: guards rule:test-value\ntest('K9001.1 zero is not positive', () => { assert.equal(a.isPos(0), false); });\n` });
	commit(dir, 'fix: zero is not positive');
	const item = { id: 'I1', text: 'zero', test: 'tests/a.test.mjs::K9001.1 zero is not positive' };
	const run = (ids) => {
		const rec = path.join(dir, 'record.json');
		fs.writeFileSync(rec, JSON.stringify({ items: [item], mustCoverIds: ids, sweep: { fixes: [] } }));
		const r = spawnSync(process.execPath, [CHECK, base, '--record', rec, '--strict'], { cwd: dir, env: isolatedEnv(), encoding: 'utf8' });
		return { code: r.status, out: `${r.stdout}${r.stderr}` };
	};
	const covered = run(['K9001.1']);
	assert.equal(covered.code, 0, `a sub-ID a test names passes: ${covered.out}`);
	const missing = run(['K9001.1', 'K9001.2']);
	assert.equal(missing.code, 1, missing.out);
	assert.match(missing.out, /K9001\.2/, 'the uncovered sub-ID is named');
	assert.doesNotMatch(missing.out, /K9001\.1/, 'the covered sub-ID is not');
});

// why: catches test-check counting a sub-ID covered by a longer id that holds it (C11)
test('test-check does not count K48 as covered by a test named K480', () => {
	const CHECK = path.resolve('scripts/test-check.mjs');
	const dir = kitTemp.makeTemp('integrity-must-');
	for (const f of ['scripts/test-run.mjs', 'scripts/mutation-check.mjs', 'tests/harness.mjs', 'tests/map-trace.cjs', 'project/.claude/kit-temp.cjs', 'project/standards/INDEX.md']) {
		put(dir, { [f]: fs.readFileSync(path.resolve(f), 'utf8') });
	}
	const head = "import { test } from './harness.mjs';\nimport assert from 'node:assert/strict';\nimport { createRequire } from 'node:module';\nconst a = createRequire(import.meta.url)('../src/a.cjs');\n";
	put(dir, { '.gitignore': 'tests/.map.json\n', 'src/a.cjs': 'exports.isPos = (x) => x >= 0;\n', 'tests/a.test.mjs': `${head}test('one is positive', () => { assert.equal(a.isPos(1), true); });\n` });
	git(dir, ['init', '-q', '-b', 'main']);
	const base = commit(dir, 'chore: base');
	put(dir, { 'src/a.cjs': 'exports.isPos = (x) => x > 0;\n', 'tests/a.test.mjs': `${head}test('one is positive', () => { assert.equal(a.isPos(1), true); });\n// why: guards rule:test-value\ntest('K480 zero is not positive', () => { assert.equal(a.isPos(0), false); });\n` });
	commit(dir, 'fix: zero is not positive');
	const rec = path.join(dir, 'record.json');
	fs.writeFileSync(rec, JSON.stringify({ items: [{ id: 'I1', text: 'zero', test: 'tests/a.test.mjs::K480 zero is not positive' }], mustCoverIds: ['K48'], sweep: { fixes: [] } }));
	const r = spawnSync(process.execPath, [CHECK, base, '--record', rec, '--strict'], { cwd: dir, env: isolatedEnv(), encoding: 'utf8' });
	const out = `${r.stdout}${r.stderr}`;
	assert.equal(r.status, 1, `K48 is not covered by a test named K480: ${out}`);
	assert.match(out, /K48\b/, 'the uncovered id is named');
});

// why: catches K521 pre-push base integrity loop accepts .claude/ci-test-integrity.mjs alongside scripts and .claude copies (K521 U1-S3, K529)
test('K521 pre-push base integrity loop accepts .claude/ci-test-integrity.mjs alongside scripts and .claude copies', () => {
	for (const rel of ['scripts/test-integrity.mjs', '.claude/test-integrity.mjs', '.claude/ci-test-integrity.mjs']) {
		const extra = rel.startsWith('.claude/')
			? { [rel]: '// ci test-integrity\n', '.github/workflows/ci.yml': `on:\n  pull_request:\njobs:\n  integrity:\n    runs-on: ubuntu-latest\n    steps:\n      - run: node ${rel} "$BASE_SHA"\n` }
			: { [rel]: '// ci test-integrity\n' };
		const { dir, red, bare } = pushRepo(extra);
		put(dir, { 'tests/add.test.mjs': T0.replace('1 + 1', '1 + 2') });
		const edit = commit(dir, 'fix: change the add case');
		git(dir, ['checkout', '-q', '-b', 'feat/retest', red]);
		put(dir, { 'tests/add.test.mjs': T0.replace('1 + 1', '1 + 2') });
		const retest = commit(dir, 'retest: change the add case');
		for (const [what, ref, sha] of [['edit', 'refs/heads/feat/x', edit], ['retest', 'refs/heads/feat/retest', retest]]) {
			const r = pushRun(PROJECT_PRE_PUSH, dir, bare, ref + ' ' + sha + ' ' + ref + ' ' + red + '\n');
			if (what === 'retest') {
				assert.equal(r.status, 0, rel + ' on the default branch relaxes the ' + what + ': ' + r.stderr);
			} else {
				assert.equal(r.status, 1, rel + ' on the default branch runs local test-integrity on ' + what + ': ' + r.stderr);
				assert.match(r.stderr, /test integrity|FAIL/i, rel + ' on the default branch names test integrity for ' + what);
			}
			assert.doesNotMatch(r.stderr, /holds a test change/i, rel + ' on the default branch leaves no test-change hold for the ' + what);
			assert.doesNotMatch(r.stderr, /owner's yes/i, rel + ' on the default branch asks no yes for the ' + what);
		}
	}
});

// why: catches a clean auto-merge read as unreadable and a self-disabling or weakened test passing integrity
// planted: {"file":"scripts/test-integrity.mjs","was":"log('test-integrity: passed')","to":"log('test-integrity: done')"}
test('U3a K480 K481 K442 K467 test-integrity AST catches weakened retests clean merge --cc and assert redef -> U3a-S2', () => {
	const block = (name, body, opts = '') => `\ntest('${name}', ${opts}() => {\n${body}\n});\n`;
	const far = `${T0}\n// a\n// b\n// c\n// d\n${block('tail', "  assert.equal(Number('1'), 1);")}`;
	const merged = prRepo({ 'tests/far.test.mjs': far });
	put(merged.dir, { 'tests/far.test.mjs': far.replace('// a\n', `${block('left', "  assert.equal(Number('2'), 2);").slice(1)}\n// a\n`) });
	commit(merged.dir, 'test: left side');
	git(merged.dir, ['checkout', '-q', '-b', 'side', merged.base]);
	put(merged.dir, { 'tests/far.test.mjs': far + block('right', "  assert.equal(Number('3'), 3);") });
	commit(merged.dir, 'test: right side');
	git(merged.dir, ['checkout', '-q', 'feat/x']);
	git(merged.dir, ['merge', '-q', '--no-ff', '-m', 'chore: merge side', 'side']);
	const clean = integrity(merged.dir, merged.base);
	assert.equal(clean.code, 0, `a clean auto-merge of two added tests passes: ${clean.out}`);
	assert.match(clean.out, /test-integrity: passed/);

	const real = "  assert.equal(Number('4'), 4);";
	const added = (extra) => {
		const { dir, base } = prRepo();
		put(dir, { 'tests/add.test.mjs': T0 + extra });
		commit(dir, 'test: add a case');
		return integrity(dir, base);
	};
	assert.equal(added(block('plain', real)).code, 0, 'a plain new test passes');
	for (const [what, extra] of [
		['process.exit(0) in a new test', block('quits', `  process.exit(0);\n${real}`)],
		['a redefined assert method', block('redefines', `  assert.equal = () => {};\n${real}`)],
		['an options value that runs code at load', block('options', real, '{ skip: process.exit(0) }, ')],
	]) {
		const r = added(extra);
		assert.equal(r.code, 1, `${what} is a finding: ${r.out}`);
	}

	const retest = (body, extra = {}) => {
		const { dir, base } = prRepo(extra);
		put(dir, { 'tests/add.test.mjs': body });
		commit(dir, 'retest: rewrite the add case');
		const file = path.join(kitTemp.makeTemp('integrity-retests-'), 'retests.json');
		const r = integrity(dir, base, ['--retests', file]);
		return { ...r, dir, base, rows: fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : [] };
	};
	const line = '  assert.equal(1 + 1, 2);';
	const equal = retest(T0.replace('1 + 1', '1 + 2'));
	assert.equal(equal.code, 0, `an equal-tier retest passes: ${equal.out}`);
	assert.deepEqual(equal.rows.map((r) => Object.keys(r).sort()), [['files', 'kind', 'sha', 'subject']], 'and its row keeps the same keys');
	const twin = spawnSync(process.execPath, [path.resolve('project/.claude/ci-test-integrity.mjs'), equal.base], { cwd: equal.dir, env: isolatedEnv({ GITHUB_STEP_SUMMARY: '' }), encoding: 'utf8' });
	assert.equal(integrity(equal.dir, equal.base).out, `${twin.stdout}${twin.stderr}`, 'the same text as the project copy');
	const two = T0.replace(line, `${line}\n  assert.equal(2 + 2, 4);`);
	for (const [what, body, extra] of [
		['a weaker matcher', T0.replace(line, '  assert.ok(1 + 1);'), {}],
		['a dropped assertion', T0, { 'tests/add.test.mjs': two }],
		['an early return above the assertion', T0.replace(line, `  return;\n${line}`), {}],
		['a try that swallows the assertion', T0.replace(line, `  try {\n  ${line}\n  } catch {}`), {}],
		['an injected skip', T0.replace("test('adds', () => {", "test('adds', { skip: true }, () => {"), {}],
	]) {
		const r = retest(body, extra);
		assert.equal(r.code, 1, `${what} in a retest is a finding: ${r.out}`);
		assert.match(r.out, /WEAKENED_ASSERTION/, what);
	}

	const config = prRepo();
	put(config.dir, { 'vitest.config.mjs': 'export default {};\n' });
	commit(config.dir, 'chore: runner config');
	assert.match(integrity(config.dir, config.base).out, /^runner: /m, 'a runner config change is listed for the merge yes');
});

// why: catches the legacy value tool still running a project command after scripts/test-value.mjs takes it over
test('U3a L5 scripts/test-value.mjs succeeds legacy user/kit-tools/test-value.mjs preserving sortTests and exit 2 -> U3a-S2', async () => {
	const project = (config) => {
		const dir = kitTemp.makeTemp('value-succ-');
		put(dir, {
			'tool.mjs': "process.stdout.write('REPORT-FROM-TOOL\\n');\n",
			'second.mjs': "import fs from 'node:fs';\nfs.writeFileSync('second-ran', 'x');\n",
			'kit.config.json': JSON.stringify(config),
		});
		return dir;
	};
	const tool = (script, dir, ...args) => spawnSync(process.execPath, [path.resolve(script), ...args], { cwd: dir, env: isolatedEnv(), encoding: 'utf8' });
	const dir = project({ mutationCommand: 'node tool.mjs && node second.mjs' });
	const run = tool('scripts/test-value.mjs', dir);
	assert.equal(run.status, 0, `with no argument the script runs the named tool: ${run.stdout}${run.stderr}`);
	assert.match(run.stdout, /REPORT-FROM-TOOL/);
	assert.equal(fs.existsSync(path.join(dir, 'second-ran')), false, 'no shell reads the command, so a chained program never starts');
	const none = tool('scripts/test-value.mjs', project({}));
	assert.equal(none.status, 0, none.stderr);
	assert.match(none.stdout, /not measured/);
	assert.equal(tool('scripts/test-value.mjs', dir, 'map.json').status, 2, 'one file is still a usage error');
	const mod = await import('../scripts/test-value.mjs');
	assert.equal(typeof mod.sortTests, 'function');
	assert.ok(mod.SECURITY_FILES.includes('tests/guards-hold.test.mjs'));
	const was = project({ mutationCommand: 'node second.mjs' });
	const old = tool('user/kit-tools/test-value.mjs', was);
	assert.equal(old.status, 2, `the retired tool refuses: ${old.stdout}${old.stderr}`);
	assert.match(`${old.stdout}${old.stderr}`, /scripts\/test-value\.mjs/, 'and names its successor');
	assert.equal(fs.existsSync(path.join(was, 'second-ran')), false, 'and runs nothing');
});

// why: catches a retest that deletes or stubs a test file, and hook output that never reaches Claude
// planted: {"file":"scripts/test-integrity.mjs","was":"const RETEST = /^retest","to":"const RETEST = /^none"}
test('U3a bypass: test-integrity blocks cross-file retest deletions and hookGate rejects exit-0 stdout on PostToolUse -> U3a-S2', () => {
	const keep = "import { test } from './harness.mjs';\n\ntest('subtracts', () => {\n  assert.equal(3 - 1, 2);\n  assert.equal(5 - 5, 0);\n});\n";
	const stub = "import { test } from './harness.mjs';\n\nconst verify = () => true;\n\ntest('subtracts', () => {\n  assert.ok(verify());\n});\n";
	const retest = (change) => {
		const { dir, base } = prRepo({ 'tests/keep.test.mjs': keep });
		change(dir);
		commit(dir, 'retest: tidy the cases');
		return integrity(dir, base, ['--retests', path.join(kitTemp.makeTemp('integrity-retests-'), 'r.json')]);
	};
	const drop = (dir) => fs.rmSync(path.join(dir, 'tests', 'keep.test.mjs'));
	const moved = retest((dir) => { drop(dir); put(dir, { 'tests/moved.test.mjs': keep }); });
	assert.equal(moved.code, 0, `a verbatim move to another file loses nothing: ${moved.out}`);
	for (const [what, change] of [
		['a deleted test file', drop],
		['a stub put in its place', (dir) => { drop(dir); put(dir, { 'tests/stub.test.mjs': stub }); }],
	]) {
		const r = retest(change);
		assert.equal(r.code, 1, `${what} in a retest is a finding: ${r.out}`);
		assert.match(r.out, /WEAKENED_ASSERTION/, what);
	}

	const hook = (event, source) => {
		const root = kitTemp.makeTemp('integrity-hooks-');
		const wired = { hooks: { [event]: [{ hooks: [{ type: 'command', command: 'node', args: ['.claude/note.cjs'] }] }] } };
		put(root, { '.claude/note.cjs': `${source}\n`, '.claude/settings.json': JSON.stringify(wired) });
		const r = spawnSync(process.execPath, [path.resolve('scripts/round-zero.mjs'), '--root', root], { env: isolatedEnv(), encoding: 'utf8' });
		return { code: r.status, out: `${r.stdout}${r.stderr}` };
	};
	const plain = "process.stdout.write('run the tests');";
	const context = "process.stdout.write(JSON.stringify({ hookSpecificOutput: { hookEventName: 'PostToolUse', additionalContext: 'run the tests' } }));";
	assert.equal(hook('SessionStart', plain).code, 0, 'plain stdout reaches Claude at session start');
	assert.equal(hook('PostToolUse', context).code, 0, 'a context field that names its own event reaches Claude');
	const lost = hook('PostToolUse', plain);
	assert.equal(lost.code, 1, `plain stdout after a tool call reaches only the debug log: ${lost.out}`);
	assert.match(lost.out, /settings\.json/);
});

// why: catches a weakening retest or merge-dropped base test on a named retest file slipping past test-integrity when --retests is omitted (U3a R1-F1)
test('U3a R1-F1 test-integrity runs retest weakening and whole-branch named audit without --retests -> U3a-S2', () => {
	const weak = prRepo();
	put(weak.dir, { 'tests/add.test.mjs': T0.replace('  assert.equal(1 + 1, 2);', '  assert.ok(1 + 1);') });
	commit(weak.dir, 'retest: weaken the add check');
	const rWeak = integrity(weak.dir, weak.base);
	assert.equal(rWeak.code, 1, `a weakened retest fails even without --retests: ${rWeak.out}`);
	assert.match(rWeak.out, /WEAKENED_ASSERTION/);

	const branch = prRepo();
	git(branch.dir, ['checkout', '-q', 'main']);
	put(branch.dir, { 'tests/add.test.mjs': `${T0}\ntest('adds two', () => {\n  assert.equal(2 + 2, 4);\n});\n` });
	const mainTip = commit(branch.dir, 'test: add the two case on main');
	git(branch.dir, ['checkout', '-q', 'feat/x']);
	put(branch.dir, { 'tests/add.test.mjs': T0.replace('1 + 1', '1 + 2') });
	commit(branch.dir, 'retest: adjust the add case');
	git(branch.dir, ['merge', '-q', '--no-ff', '-s', 'ours', '-m', 'chore: merge main', 'main']);
	const rBranch = integrity(branch.dir, mainTip);
	assert.equal(rBranch.code, 1, `dropping a main test on a named retest file fails whole-branch even without --retests: ${rBranch.out}`);
	assert.match(rBranch.out, /WEAKENED_ASSERTION/);
	assert.match(rBranch.out, /whole branch against the base/);

	const eq = prRepo();
	put(eq.dir, { 'tests/add.test.mjs': T0.replace('1 + 1', '1 + 2') });
	commit(eq.dir, 'retest: equal-tier edit');
	const kit = integrity(eq.dir, eq.base);
	assert.equal(kit.code, 0, `equal-tier retest still passes without --retests: ${kit.out}`);
	const port = spawnSync(process.execPath, [path.resolve('project/.claude/ci-test-integrity.mjs'), eq.base], { cwd: eq.dir, env: isolatedEnv({ GITHUB_STEP_SUMMARY: '' }), encoding: 'utf8' });
	assert.equal(kit.out, `${port.stdout}${port.stderr}`, 'equal-tier output stays byte-identical to ci-test-integrity.mjs');
});

// why: catches a fake assertion inside a nested template literal passing as a real check, and a process.exit hidden in a template ${...} (B6 R2-F1)
// planted: {"file":"scripts/test-integrity.mjs","was":"const masked = maskJs(body);","to":"const masked = mask(body);"}
test('R2-F1 test-integrity reads template ${...} code: a nested-template fake assert and a hidden process.exit are findings', () => {
	const added = (extra) => {
		const { dir, base } = prRepo();
		put(dir, { 'tests/add.test.mjs': T0 + extra });
		commit(dir, 'test: add a case');
		return integrity(dir, base);
	};
	const fake = added("\ntest('fake template check', () => {\n\tconst x = `${`assert.strictEqual(a, b);`}`;\n});\n");
	assert.equal(fake.code, 1, `an assert inside a nested template is no assertion: ${fake.out}`);
	assert.match(fake.out, /fake template check" asserts nothing/);
	const quits = added("\ntest('hidden quit', () => {\n\tconst s = `${process.exit(0)}`;\n\tassert.equal(Number('5'), 5);\n});\n");
	assert.equal(quits.code, 1, `a process.exit in a template expression is a finding: ${quits.out}`);
	assert.match(quits.out, /hidden quit" ends the process/);
	// Control: a template with a plain ${...} value and a real assertion passes.
	const plain = added("\ntest('plain template', () => {\n\tassert.equal(`${Number('6')}`, '6');\n});\n");
	assert.equal(plain.code, 0, `a real test with a template passes: ${plain.out}`);
});

// why: catches a retest that puts a value-returning return above the assertion, or a finally that returns over a failed assertion, passing as equal strength (B6 R2-F1)
// planted: {"file":"scripts/test-integrity.mjs","was":"if (fin && ABRUPT.test(code.slice(","to":"if (false && ABRUPT.test(code.slice("}
test('R2-F1 test-integrity flags a retest with return 0 above the assertion or a finally return, and not a nested helper return', () => {
	const line = '  assert.equal(1 + 1, 2);';
	const retest = (body) => {
		const { dir, base } = prRepo();
		put(dir, { 'tests/add.test.mjs': body });
		commit(dir, 'retest: rewrite the add case');
		return integrity(dir, base);
	};
	for (const [what, body] of [
		['a value-returning return above the assertion', T0.replace(line, `  return 0;\n${line}`)],
		['a finally that returns', T0.replace(line, `  try {\n  ${line}\n  } finally {\n    return;\n  }`)],
		['a finally that breaks a loop', T0.replace(line, `  for (;;) {\n    try {\n    ${line}\n    } finally {\n      break;\n    }\n  }`)],
		['a process.exit hidden in a template', T0.replace(line, `  const s = \`\${process.exit(0)}\`;\n${line}`)],
	]) {
		const r = retest(body);
		assert.equal(r.code, 1, `${what} in a retest is a finding: ${r.out}`);
		assert.match(r.out, /WEAKENED_ASSERTION/, what);
	}
	// Control: a helper's own return and a finally that only cleans up keep the test's strength.
	const ok = retest(T0.replace(line, `  const one = () => { return 1; };\n  try {\n  ${line.replace('1 + 1', 'one() + 1')}\n  } finally {\n    String(one());\n  }`));
	assert.equal(ok.code, 0, `a nested helper return and a cleanup finally pass: ${ok.out}`);
});

// why: guards rule:test-integrity (Intake #97 T2 blocks skipped/swallowed/early-return new tests, constant retest downgrades, ref option injection, and tight wall-clock asserts)
test('test-integrity: enforces Tier-2 integrity locks cleanly -> S97', async () => {
	const mod = await import(pathToFileURL(SCRIPT).href);
	assert.equal(typeof mod.scanWallClockTight, 'function', 'scripts/test-integrity.mjs must export scanWallClockTight');

	const added = (extra) => {
		const { dir, base } = prRepo();
		put(dir, { 'tests/add.test.mjs': T0 + extra });
		commit(dir, 'test: add tier-2 case');
		return integrity(dir, base);
	};
	for (const [label, extra] of [
		['new test with skip option', "\ntest('skipped new', { skip: true }, () => {\n  assert.equal(Number('1'), 1);\n});\n"],
		['new test with todo option', "\ntest('todo new', { todo: true }, () => {\n  assert.equal(Number('1'), 1);\n});\n"],
		['new test with early return', "\ntest('early ret', () => {\n  return;\n  assert.equal(Number('1'), 1);\n});\n"],
		['new test with swallowed assertion', "\ntest('swallow new', () => {\n  try {\n    assert.equal(Number('1'), 1);\n  } catch {}\n});\n"],
		['new test with abrupt finally', "\ntest('abrupt finally', () => {\n  try {\n    assert.equal(Number('1'), 1);\n  } finally {\n    return;\n  }\n});\n"],
	]) {
		const r = added(extra);
		assert.equal(r.code, 1, `${label} must fail test-integrity: ${r.out}`);
	}

	// Retest that downgrades a real assertion into a constant-only tautology must fail WEAKENED_ASSERTION.
	const { dir: rDir, base: rBase } = prRepo();
	put(rDir, { 'tests/add.test.mjs': T0.replace('assert.equal(1 + 1, 2);', 'assert.equal(1, 1);') });
	commit(rDir, 'retest: replace check with constant');
	const constRetest = integrity(rDir, rBase);
	assert.equal(constRetest.code, 1, `constant-only retest downgrade must fail: ${constRetest.out}`);
	assert.match(constRetest.out, /WEAKENED_ASSERTION/);

	// Leading-dash ref option injection must fail closed (exit 2) without writing files.
	const { dir: injDir } = prRepo();
	const inj = integrity(injDir, '--output=evil.txt');
	assert.equal(inj.code, 2, `option-like base ref must exit 2: ${inj.out}`);
	assert.equal(fs.existsSync(path.join(injDir, 'evil.txt')), false);

	// Tier-2 M5 tight wall-clock scanner catches < 10000ms forward/reversed/performance.now/hrtime and allows >= 10000ms.
	const tightSrc = [
		"test('t1', () => { const t0 = Date.now(); assert.ok(Date.now() - t0 < 5000); });",
		"test('t2', () => { const t0 = Date.now(); assert.ok(3000 > Date.now() - t0); });",
		"test('t3', () => { const t0 = performance.now(); assert.ok(performance.now() - t0 < 2000); });",
		"test('t4', () => { const t0 = Date.now(); assert.ok(Date.now() - t0 < 60000); });",
	].join('\n');
	const hits = mod.scanWallClockTight(tightSrc);
	assert.equal(hits.tight.length, 3, `expected 3 tight wall-clock hits, got ${JSON.stringify(hits)}`);
	assert.equal(hits.loose.length, 1, `expected 1 loose wall-clock advisory, got ${JSON.stringify(hits)}`);
});

// why: guards rule:test-integrity (invoking test-integrity or test-check through a junction or symlink still runs CLI main and exits 2 on missing args instead of silent 0)
test('test-integrity and test-check run CLI main through a symlink or Windows junction -> S97', () => {
	const tmp = kitTemp.makeTemp('integrity-link-');
	const linkDir = path.join(tmp, 'scripts-link');
	fs.symlinkSync(path.dirname(SCRIPT), linkDir, process.platform === 'win32' ? 'junction' : 'dir');
	try {
		const rIntegrity = spawnSync(process.execPath, [path.join(linkDir, 'test-integrity.mjs')], {
			cwd: tmp,
			env: isolatedEnv(),
			encoding: 'utf8',
			windowsHide: true,
		});
		assert.equal(rIntegrity.status, 2, `linked test-integrity with no args must exit 2, not silent 0: stdout=${rIntegrity.stdout} stderr=${rIntegrity.stderr}`);
		assert.match(rIntegrity.stderr, /usage:/i);

		const rCheck = spawnSync(process.execPath, [path.join(linkDir, 'test-check.mjs')], {
			cwd: tmp,
			env: isolatedEnv(),
			encoding: 'utf8',
			windowsHide: true,
		});
		assert.equal(rCheck.status, 2, `linked test-check with no args must exit 2, not silent 0: stdout=${rCheck.stdout} stderr=${rCheck.stderr}`);
		assert.match(rCheck.stderr, /usage:/i);
	} finally {
		fs.unlinkSync(linkDir);
	}
});

// why: guards rule:test-integrity (wires scanWallClockTight into live CLI gate to catch unguarded tight wall-clock assertions and bespoke KIT_MAP_DIR scaling with 0 false positives across the repo)
// planted: {"file":"scripts/test-integrity.mjs","was":"const wc = scanWallClockTight(body, { filePath });","to":"const wc = { tight: [], loose: [] };"}
test('test-integrity live gate catches unguarded tight wall-clock assertions and bespoke KIT_MAP_DIR scaling with 0 repo false positives', async () => {
	const mod = await import(pathToFileURL(SCRIPT).href);

	const added = (extra, file = 'tests/add.test.mjs') => {
		const { dir, base } = prRepo();
		put(dir, { [file]: file === 'tests/add.test.mjs' ? T0 + extra : extra });
		commit(dir, 'test: add wall-clock case');
		return integrity(dir, base);
	};

	// 1. Live CLI gate blocks unguarded tight wall-clock assertions (.elapsedMs, took, elapsed, Date.now(), performance.now()).
	for (const [label, extra] of [
		['unguarded elapsedMs < 500', "\ntest('tight elapsedMs', () => {\n  const res = { elapsedMs: 10 };\n  assert.ok(res.elapsedMs < 500);\n});\n"],
		['unguarded took < 2000', "\ntest('tight took', () => {\n  const took = 10;\n  assert.ok(took < 2000);\n});\n"],
		['unguarded elapsed < 500', "\ntest('tight elapsed', () => {\n  const elapsed = 10;\n  assert.ok(elapsed < 500);\n});\n"],
		['unguarded Date.now() - t0 < 5000', "\ntest('tight date-now', () => {\n  const t0 = Date.now();\n  assert.ok(Date.now() - t0 < 5000);\n});\n"],
		['unguarded performance.now() - t0 < 2000', "\ntest('tight perf-now', () => {\n  const t0 = performance.now();\n  assert.ok(performance.now() - t0 < 2000);\n});\n"],
		['bespoke process.env.KIT_MAP_DIR ternary multiplier', "\ntest('bespoke map scale', () => {\n  const mapScale = process.env.KIT_MAP_DIR ? 4 : 1;\n  assert.ok(10 < 500 * mapScale);\n});\n"],
	]) {
		const r = added(extra);
		assert.equal(r.code, 1, `${label} must fail live test-integrity gate: ${r.out}`);
	}

	// 2. Live CLI gate allows timeLimit(), isCoverageMapped(), self-calibrating slowness, and >=10000ms loose bounds.
	for (const [label, extra] of [
		['guarded by timeLimit()', "\ntest('ok timeLimit', () => {\n  const res = { elapsedMs: 10 };\n  assert.ok(res.elapsedMs < timeLimit(500));\n});\n"],
		['guarded by isCoverageMapped()', "\ntest('ok isCoverageMapped', () => {\n  const res = { elapsedMs: 10 };\n  if (!isCoverageMapped()) assert.ok(res.elapsedMs < 500);\n  assert.equal(typeof res.elapsedMs, 'number');\n});\n"],
		['guarded by slowness', "\ntest('ok slowness', () => {\n  const slowness = 1;\n  const took = 10;\n  assert.ok(took < 8000, String(slowness));\n});\n"],
		['loose >= 10000ms bound', "\ntest('ok loose', () => {\n  const took = 10;\n  assert.ok(took < 15000);\n});\n"],
	]) {
		const r = added(extra);
		assert.equal(r.code, 0, `${label} must pass live test-integrity gate: ${r.out}`);
	}

	// 3. Harness/map infrastructure allowlist permits KIT_MAP_DIR in tests/harness.test.mjs, tests/map-merge-parity.test.mjs, tests/map-trace.test.mjs.
	const infraSrc = "const scale = process.env.KIT_MAP_DIR ? 4 : 1;\n";
	assert.equal(mod.scanWallClockTight(infraSrc, { filePath: 'tests/harness.test.mjs' }).tight.length, 0);
	assert.equal(mod.scanWallClockTight(infraSrc, { filePath: 'tests/coherence-audit-perf.test.mjs' }).tight.length, 1);

	// 4. Zero false positives across every tests/*.test.mjs file in the entire repository.
	const testFiles = fs.readdirSync(path.resolve('tests')).filter((f) => f.endsWith('.test.mjs')).sort();
	const repoHits = [];
	for (const f of testFiles) {
		const rel = `tests/${f}`;
		const src = fs.readFileSync(path.resolve('tests', f), 'utf8');
		const res = mod.scanWallClockTight(src, { filePath: rel });
		for (const h of res.tight) repoHits.push(`${rel}:${h.line} [${h.kind}] ${h.snippet}`);
	}
	assert.deepEqual(repoHits, [], `unexpected tight wall-clock / bespoke KIT_MAP_DIR hits in repo:\n${repoHits.join('\n')}`);
});

// why: guards rule:test-integrity (V273 U4 blocks tautological assertions such as assert.strictEqual(7, 7) and expect(1).toBe(1) in new tests and retest commits)
test('U4: test-integrity catches tautological assertions in new tests and retest commits', async () => {
	const mod = await import(pathToFileURL(SCRIPT).href);
	assert.equal(typeof mod.countJsTautologies, 'function', 'scripts/test-integrity.mjs must export countJsTautologies');

	assert.ok(mod.countJsTautologies('assert.strictEqual(7, 7);') > 0, 'assert.strictEqual(7, 7) is a tautology');
	assert.ok(mod.countJsTautologies('expect(1).toBe(1);') > 0, 'expect(1).toBe(1) is a tautology');
	assert.ok(mod.countJsTautologies('expect(true).toBeTruthy();') > 0, 'expect(true).toBeTruthy() is a tautology');
	assert.equal(mod.countJsTautologies('assert.strictEqual(add(1, 2), 3);'), 0, 'real assertion is not a tautology');

	// New tests with expect(1).toBe(1) or assert.strictEqual(7, 7) fail live CLI gate.
	for (const [label, extra] of [
		['expect(1).toBe(1)', "\ntest('expect tautology', () => {\n  expect(1).toBe(1);\n});\n"],
		['assert.strictEqual(7, 7) beside real assert', "\ntest('mixed tautology', () => {\n  assert.equal(Number('2'), 2);\n  assert.strictEqual(7, 7);\n});\n"],
	]) {
		const { dir, base } = prRepo();
		put(dir, { 'tests/add.test.mjs': T0 + extra });
		commit(dir, 'test: add tautology case');
		const r = integrity(dir, base);
		assert.equal(r.code, 1, `${label} must fail test-integrity: ${r.out}`);
	}

	// Retest commits downgrading a real assertion to assert.strictEqual(7, 7) or expect(1).toBe(1) fail WEAKENED_ASSERTION.
	for (const [label, repl] of [
		['strictEqual(7, 7)', 'assert.strictEqual(7, 7);'],
		['expect(1).toBe(1)', 'expect(1).toBe(1);'],
	]) {
		const { dir, base } = prRepo();
		put(dir, { 'tests/add.test.mjs': T0.replace('assert.equal(1 + 1, 2);', repl) });
		commit(dir, 'retest: replace assertion with tautology');
		const r = integrity(dir, base);
		assert.equal(r.code, 1, `retest ${label} must fail: ${r.out}`);
		assert.match(r.out, /WEAKENED_ASSERTION/);
	}
});

// why: guards rule:test-integrity (V273 U4 blocks dead branches, constant-falsy short-circuits, and process.env-wrapped assertions)
test('U4: test-integrity catches dead branches, constant-falsy short-circuits, and process.env conditionals', async () => {
	const mod = await import(pathToFileURL(SCRIPT).href);
	assert.equal(typeof mod.analyzeJsControlFlow, 'function', 'scripts/test-integrity.mjs must export analyzeJsControlFlow');

	for (const snippet of [
		'const RUN = false; if (RUN) { assert.equal(a(), 1); }',
		'if (1 === 2) { assert.equal(a(), 1); }',
		'if (0) { assert.equal(a(), 1); }',
		'if (!1) { assert.equal(a(), 1); }',
		'if (!"x") { assert.equal(a(), 1); }',
		'if (false || false) { assert.equal(a(), 1); }',
		'if (0 && x) { assert.equal(a(), 1); }',
		'false && assert.equal(a(), 1);',
		'true || assert.equal(a(), 1);',
	]) {
		assert.ok(mod.analyzeJsControlFlow(snippet).deadBranches > 0, `dead branch missed: ${snippet}`);
	}
	assert.ok(mod.analyzeJsControlFlow('if (process.env.SKIP_ME) { assert.equal(a(), 1); }').envWrappedAsserts > 0, 'env wrap missed');
	assert.equal(mod.analyzeJsControlFlow('if (ok) { assert.equal(a(), 1); }').deadBranches, 0, 'live branch control must not flag');

	// Live retest commit wrapping an existing assertion in a dead branch or process.env check fails WEAKENED_ASSERTION.
	for (const [label, body] of [
		['const RUN = false guard', T0.replace('assert.equal(1 + 1, 2);', 'const RUN = false;\n  if (RUN) { assert.equal(1 + 1, 2); }')],
		['false && assert short-circuit', T0.replace('assert.equal(1 + 1, 2);', 'false && assert.equal(1 + 1, 2);')],
		['process.env conditional', T0.replace('assert.equal(1 + 1, 2);', 'if (process.env.ENABLE_CHECK) { assert.equal(1 + 1, 2); }')],
	]) {
		const { dir, base } = prRepo();
		put(dir, { 'tests/add.test.mjs': body });
		commit(dir, 'retest: wrap assertion in conditional');
		const r = integrity(dir, base);
		assert.equal(r.code, 1, `${label} must fail: ${r.out}`);
		assert.match(r.out, /WEAKENED_ASSERTION/);
	}
});

// why: guards rule:test-integrity (V273 U4 weakenedMaps 3-pass rename allows equal-strength rename and blocks weakened or tautology rename)
test('U4: test-integrity weakenedMaps 3-pass rename allows equal-strength rename and blocks weakened rename', async () => {
	const mod = await import(pathToFileURL(SCRIPT).href);
	assert.equal(typeof mod.weakenedMaps, 'function', 'scripts/test-integrity.mjs must export weakenedMaps');
	assert.equal(typeof mod.evaluateJsDiff, 'function', 'scripts/test-integrity.mjs must export evaluateJsDiff');

	const beforeSrc = "test('checks sum', () => {\n  assert.strictEqual(add(1, 2), 3);\n});\n";
	const equalRename = "test('checks sum renamed', () => {\n  assert.strictEqual(add(1, 2), 3);\n});\n";
	const weakerRename = "test('checks sum renamed', () => {\n  assert.ok(add(1, 2));\n});\n";
	const tautologyRename = "test('checks sum renamed', () => {\n  assert.strictEqual(7, 7);\n});\n";
	const deadRename = "test('checks sum renamed', () => {\n  if (1 === 2) { assert.strictEqual(add(1, 2), 3); }\n});\n";

	assert.equal(mod.evaluateJsDiff(beforeSrc, equalRename, { filePath: 'tests/a.test.mjs' }).ok, true, 'equal-strength rename must pass');
	assert.equal(mod.evaluateJsDiff(beforeSrc, weakerRename, { filePath: 'tests/a.test.mjs' }).ok, false, 'weaker-matcher rename must fail');
	assert.equal(mod.evaluateJsDiff(beforeSrc, tautologyRename, { filePath: 'tests/a.test.mjs' }).ok, false, 'tautology rename must fail');
	assert.equal(mod.evaluateJsDiff(beforeSrc, deadRename, { filePath: 'tests/a.test.mjs' }).ok, false, 'dead-branch rename must fail');
});

// why: guards rule:test-integrity (V273 U4 >64 KiB hunk fast-path catches localized weakening and passes localized strengthening)
test('U4: test-integrity >64 KiB hunk fast-path scopes localized edits accurately', async () => {
	const mod = await import(pathToFileURL(SCRIPT).href);
	assert.equal(mod.HUNK_FASTPATH_MIN_BYTES, 65536, 'HUNK_FASTPATH_MIN_BYTES must be 65536');
	assert.equal(typeof mod.extractHunkScopedPair, 'function', 'scripts/test-integrity.mjs must export extractHunkScopedPair');

	const filler = `${Array.from({ length: 1200 }, (_, i) => `test('pad_${i}', () => { assert.strictEqual(fn(${i}), ${i}); });`).join('\n')}\n`;
	assert.ok(filler.length > mod.HUNK_FASTPATH_MIN_BYTES, 'fixture exceeds 64 KiB threshold');
	const bigBefore = `${filler}test('target case', () => {\n  assert.strictEqual(fn(9999), 9999);\n});\n`;
	const bigWeaken = bigBefore.replace('assert.strictEqual(fn(9999), 9999);', 'assert.ok(fn(9999));');
	const bigStrengthen = bigBefore.replace('assert.strictEqual(fn(9999), 9999);', 'assert.strictEqual(fn(9999), 9999);\n  assert.strictEqual(fn(9998), 9998);');

	const rWeak = mod.evaluateJsDiff(bigBefore, bigWeaken, { filePath: 'tests/big.test.mjs' });
	assert.equal(rWeak.fastPath, true, 'localized edit in >64 KiB file must use hunk fast-path');
	assert.equal(rWeak.ok, false, 'fast-path must still catch weakened assertion');

	const rStrong = mod.evaluateJsDiff(bigBefore, bigStrengthen, { filePath: 'tests/big.test.mjs' });
	assert.equal(rStrong.fastPath, true, 'localized strengthening in >64 KiB file must use hunk fast-path');
	assert.equal(rStrong.ok, true, 'fast-path must allow localized strengthening');

	// Small file (<= 64 KiB) bypasses hunk fast-path and uses full-file scan.
	const small = mod.evaluateJsDiff("test('s', () => { assert.strictEqual(fn(1), 1); });\n", "test('s', () => { assert.ok(fn(1)); });\n");
	assert.equal(small.fastPath, false, 'small file must use full scan');
	assert.equal(small.ok, false, 'small file weakening must fail');
});
