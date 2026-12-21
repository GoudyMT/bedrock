import { test } from './harness.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import kitTemp from '../project/.claude/kit-temp.cjs';

kitTemp.sessionRoot();
const KIT_TI = path.resolve('scripts/test-integrity.mjs');
const CI_TI = path.resolve('project/.claude/ci-test-integrity.mjs');
const T0 = "import { test } from './harness.mjs';\n\ntest('adds', () => {\n  assert.equal(1 + 1, 2);\n});\n";
const SRC0 = 'export const add = (a, b) => a + b;\n';
const GIT_ID = {
	GIT_AUTHOR_NAME: 'Tester',
	GIT_AUTHOR_EMAIL: 'tester@example.invalid',
	GIT_COMMITTER_NAME: 'Tester',
	GIT_COMMITTER_EMAIL: 'tester@example.invalid',
};

function isolatedEnv(extra = {}) {
	const home = kitTemp.makeTemp('ti-hooks-home-');
	const config = path.join(home, '.claude');
	return { ...process.env, HOME: home, USERPROFILE: home, CLAUDE_CONFIG_DIR: config, KIT_CLAUDE_HOME: config, GITHUB_STEP_SUMMARY: '', ...extra };
}

function git(cwd, args, ok = true) {
	const r = spawnSync('git', ['-c', 'commit.gpgsign=false', '-c', 'tag.gpgsign=false', ...args], {
		cwd,
		env: isolatedEnv(GIT_ID),
		encoding: 'utf8',
	});
	if (ok) assert.equal(r.status, 0, `git ${args.join(' ')} failed: ${r.stderr}`);
	return r;
}

function put(dir, files) {
	for (const [rel, content] of Object.entries(files)) {
		const full = path.join(dir, rel);
		fs.mkdirSync(path.dirname(full), { recursive: true });
		fs.writeFileSync(full, content);
	}
}

function makeRepo(extra = {}) {
	const dir = kitTemp.makeTemp('ti-hooks-repo-');
	git(dir, ['init', '-q', '-b', 'main']);
	put(dir, { 'src/add.js': SRC0, 'tests/add.test.mjs': T0, ...extra });
	git(dir, ['add', '-A']);
	git(dir, ['commit', '-q', '-m', 'chore: base']);
	git(dir, ['checkout', '-q', '-b', 'feat/work']);
	return dir;
}

function gitWith(cwd, args, env) {
	const r = spawnSync('git', ['-c', 'commit.gpgsign=false', ...args], { cwd, env: isolatedEnv({ ...GIT_ID, ...env }), encoding: 'utf8' });
	assert.equal(r.status, 0, `git ${args.join(' ')} failed: ${r.stderr}`);
	return r;
}

function runStaged(script, dir, msgText, env = {}) {
	const msgFile = path.join(dir, '.git', 'COMMIT_EDITMSG');
	fs.writeFileSync(msgFile, msgText);
	const r = spawnSync(process.execPath, [script, '--staged', msgFile], {
		cwd: dir,
		env: isolatedEnv(env),
		encoding: 'utf8',
	});
	return { code: r.status, out: `${r.stdout}${r.stderr}` };
}

// why: catches regression in staged mode blocks edited test under fix subject and passes under retest subject
test('staged mode blocks edited test under fix subject and passes under retest subject', () => {
	const dir = makeRepo();
	put(dir, { 'tests/add.test.mjs': T0.replace('1 + 1, 2', '1 + 2, 3') });
	git(dir, ['add', 'tests/add.test.mjs']);
	const blocked = runStaged(KIT_TI, dir, 'fix: change add test\n');
	assert.equal(blocked.code, 1, blocked.out);
	assert.match(blocked.out, /tests\/add\.test\.mjs/);

	const allowed = runStaged(KIT_TI, dir, 'retest: update add test expectation\n');
	assert.equal(allowed.code, 0, allowed.out);
});

// why: catches regression in staged mode rejects retest commit that also stages non-test files
test('staged mode rejects retest commit that also stages non-test files', () => {
	const dir = makeRepo();
	put(dir, { 'tests/add.test.mjs': T0.replace('1 + 1, 2', '1 + 2, 3'), 'src/add.js': `${SRC0}// edit\n` });
	git(dir, ['add', '-A']);
	const r = runStaged(KIT_TI, dir, 'retest: mixed edit\n');
	assert.equal(r.code, 1, r.out);
	assert.match(r.out, /src\/add\.js/);
});

// why: catches regression in staged mode fast-paths non-test commits and blocks git mv of test files
test('staged mode fast-paths non-test commits and blocks git mv of test files', () => {
	const dir = makeRepo();
	put(dir, { 'src/add.js': `${SRC0}// clean\n` });
	git(dir, ['add', 'src/add.js']);
	const clean = runStaged(KIT_TI, dir, 'feat: tweak add\n');
	assert.equal(clean.code, 0, clean.out);

	git(dir, ['mv', 'tests/add.test.mjs', 'tests/moved.test.mjs']);
	const moved = runStaged(KIT_TI, dir, 'refactor: rename test\n');
	assert.equal(moved.code, 1, moved.out);
	assert.match(moved.out, /deleted or moved/);
});

// why: catches regression in staged mode handles CRLF messages, spaced test paths, MERGE_HEAD, and unborn HEAD
test('staged mode handles CRLF messages, spaced test paths, MERGE_HEAD, and unborn HEAD', () => {
	// Spaced path + CRLF message
	const dir = makeRepo({ 'tests/my spaced.test.mjs': T0.replace(/\n/g, '\r\n') });
	put(dir, { 'tests/my spaced.test.mjs': T0.replace('1 + 1, 2', '2 + 2, 4').replace(/\n/g, '\r\n') });
	git(dir, ['add', 'tests/my spaced.test.mjs']);
	const spacedBad = runStaged(KIT_TI, dir, 'fix: edit spaced test\r\n');
	assert.equal(spacedBad.code, 1, spacedBad.out);
	const spacedGood = runStaged(KIT_TI, dir, 'retest: update spaced test\r\n');
	assert.equal(spacedGood.code, 0, spacedGood.out);

	// A merge in progress is judged on the branch's own side only: a test path HEAD did not change since the merge-base passes
	fs.writeFileSync(path.join(dir, '.git', 'MERGE_HEAD'), `${git(dir, ['rev-parse', 'HEAD']).stdout.trim()}\n`);
	const duringMerge = runStaged(KIT_TI, dir, 'fix: merge commit\n');
	assert.equal(duringMerge.code, 0, duringMerge.out);
	fs.rmSync(path.join(dir, '.git', 'MERGE_HEAD'));

	// Unborn HEAD still runs weakTests on staged new test files
	const unborn = kitTemp.makeTemp('ti-hooks-unborn-');
	git(unborn, ['init', '-q', '-b', 'main']);
	put(unborn, { 'tests/weak.test.mjs': "import { test } from './harness.mjs';\n\ntest('weak', () => {\n  assert.ok(true);\n});\n" });
	git(unborn, ['add', 'tests/weak.test.mjs']);
	const weak = runStaged(KIT_TI, unborn, 'test: initial weak test\n');
	assert.equal(weak.code, 1, weak.out);
	assert.match(weak.out, /constant/);
});

// why: catches regression in staged mode honors testIntegrityHook shadow rollback locally while CI stays fail-closed
test('staged mode honors testIntegrityHook shadow rollback locally while CI stays fail-closed', () => {
	const dir = makeRepo({ 'kit.config.json': JSON.stringify({ testIntegrityHook: 'shadow' }) + '\n' });
	put(dir, { 'tests/add.test.mjs': T0.replace('1 + 1, 2', '1 + 2, 3') });
	git(dir, ['add', 'tests/add.test.mjs']);
	const shadowStaged = runStaged(KIT_TI, dir, 'fix: edit under shadow\n');
	assert.equal(shadowStaged.code, 0, shadowStaged.out);

	// Commit it and verify CI mode (without --hook/--staged) still fails closed
	const base = git(dir, ['rev-parse', 'main']).stdout.trim();
	git(dir, ['commit', '-q', '-m', 'fix: edit under shadow']);
	const ci = spawnSync(process.execPath, [KIT_TI, base], { cwd: dir, env: isolatedEnv(), encoding: 'utf8' });
	assert.equal(ci.status, 1, `${ci.stdout}${ci.stderr}`);

	// Hook mode (--hook) honors shadow rollback
	const hook = spawnSync(process.execPath, [KIT_TI, base, '--hook'], { cwd: dir, env: isolatedEnv(), encoding: 'utf8' });
	assert.equal(hook.status, 0, `${hook.stdout}${hook.stderr}`);
});

// why: catches regression in ci-test-integrity twin exists and stays runnable
test('ci-test-integrity twin exists and stays runnable', () => {
	assert.equal(fs.existsSync(CI_TI), true);
	const dir = makeRepo();
	const base = git(dir, ['rev-parse', 'main']).stdout.trim();
	const r = spawnSync(process.execPath, [CI_TI, base], { cwd: dir, env: isolatedEnv(), encoding: 'utf8' });
	assert.equal(r.status, 0, `${r.stdout}${r.stderr}`);
});

const EDITED_T0 = T0.replace('1 + 1, 2', '1 + 2, 3');
const T1 = `${T0}\ntest('subtracts', () => {\n  assert.equal(3 - 1, 2);\n});\n`;

function installCommitMsgHook(dir, script) {
	const slashed = (p) => p.replace(/\\/g, '/');
	const hook = path.join(dir, '.git', 'hooks', 'commit-msg');
	fs.mkdirSync(path.dirname(hook), { recursive: true });
	fs.writeFileSync(hook, `#!/bin/sh\nexec "${slashed(process.execPath)}" "${slashed(script)}" --staged "$1"\n`, { mode: 0o755 });
}

// why: catches the staged check reading the real index when git commit -a or git commit -- <path> hands the hook a temporary one, so an edited test slips through
test('staged mode reads the temporary GIT_INDEX_FILE a path commit uses, not the real index', () => {
	const dir = makeRepo();
	const tmpIndex = path.join(dir, '.git', 'tmp-staged-index');
	const env = { GIT_INDEX_FILE: tmpIndex };
	gitWith(dir, ['read-tree', 'HEAD'], env);
	put(dir, { 'tests/add.test.mjs': EDITED_T0 });
	gitWith(dir, ['add', 'tests/add.test.mjs'], env);
	assert.equal(git(dir, ['diff', '--cached', '--name-only']).stdout.trim(), '', 'the real index holds nothing');

	const viaTemp = runStaged(KIT_TI, dir, 'fix: edit test through the temporary index\n', env);
	assert.equal(viaTemp.code, 1, viaTemp.out);
	assert.match(viaTemp.out, /tests\/add\.test\.mjs/);
	const viaReal = runStaged(KIT_TI, dir, 'fix: edit test through the temporary index\n');
	assert.equal(viaReal.code, 0, `the real index is clean: ${viaReal.out}`);
	const retest = runStaged(KIT_TI, dir, 'retest: update add test expectation\n', env);
	assert.equal(retest.code, 0, retest.out);
});

// why: catches a real git commit -- <path> whose commit-msg hook judges the wrong index: the other staged file would pass and the edited test would land under a fix subject
test('commit-msg hook under git commit -- <path> blocks the edited test and lets a retest through', () => {
	const dir = makeRepo();
	installCommitMsgHook(dir, KIT_TI);
	put(dir, { 'src/add.js': `${SRC0}// staged elsewhere\n`, 'tests/add.test.mjs': EDITED_T0 });
	git(dir, ['add', 'src/add.js']);
	const head = git(dir, ['rev-parse', 'HEAD']).stdout.trim();

	const blocked = git(dir, ['commit', '-q', '-m', 'fix: edit test by path', '--', 'tests/add.test.mjs'], false);
	assert.notEqual(blocked.status, 0, `${blocked.stdout}${blocked.stderr}`);
	assert.match(`${blocked.stdout}${blocked.stderr}`, /tests\/add\.test\.mjs/);
	assert.equal(git(dir, ['rev-parse', 'HEAD']).stdout.trim(), head, 'nothing was committed');

	const allowed = git(dir, ['commit', '-q', '-m', 'retest: update add test expectation', '--', 'tests/add.test.mjs'], false);
	assert.equal(allowed.status, 0, `${allowed.stdout}${allowed.stderr}`);
	assert.match(git(dir, ['diff', '--cached', '--name-only']).stdout, /src\/add\.js/, 'the other staged file is left staged');
});

// why: catches a merge commit that deletes or rewrites a test its own branch changed, which no subject line or staged diff of the other side would flag
test('staged merge commit with MERGE_HEAD blocks deleting or weakening a test the branch changed', () => {
	const startMerge = () => {
		const dir = makeRepo();
		put(dir, { 'tests/add.test.mjs': T1 });
		git(dir, ['commit', '-q', '-am', 'retest: add subtracts']);
		git(dir, ['checkout', '-q', '-b', 'side', 'main']);
		put(dir, { 'src/other.js': 'export const other = 1;\n' });
		git(dir, ['add', '-A']);
		git(dir, ['commit', '-q', '-m', 'feat: other side']);
		git(dir, ['checkout', '-q', 'feat/work']);
		git(dir, ['merge', '--no-commit', '--no-ff', 'side']);
		assert.equal(fs.existsSync(path.join(dir, '.git', 'MERGE_HEAD')), true, 'a merge is in progress');
		return dir;
	};

	const clean = startMerge();
	const passes = runStaged(KIT_TI, clean, 'merge: bring in the other side\n');
	assert.equal(passes.code, 0, `the other side's own files pass: ${passes.out}`);

	const deleted = startMerge();
	git(deleted, ['rm', '-q', 'tests/add.test.mjs']);
	const del = runStaged(KIT_TI, deleted, 'merge: bring in the other side\n');
	assert.equal(del.code, 1, del.out);
	assert.match(del.out, /deleted or moved/);
	assert.match(del.out, /merge in progress/);

	const dropped = startMerge();
	put(dropped, { 'tests/add.test.mjs': T0 });
	git(dropped, ['add', 'tests/add.test.mjs']);
	const drop = runStaged(KIT_TI, dropped, 'merge: bring in the other side\n');
	assert.equal(drop.code, 1, drop.out);
	assert.match(drop.out, /tests\/add\.test\.mjs/);
	assert.match(drop.out, /merge in progress/);

	const edited = startMerge();
	put(edited, { 'tests/add.test.mjs': T1.replace('3 - 1, 2', '3 - 1, 5') });
	git(edited, ['add', 'tests/add.test.mjs']);
	const edit = runStaged(KIT_TI, edited, 'merge: bring in the other side\n');
	assert.equal(edit.code, 1, edit.out);
	assert.match(edit.out, /changed or removed/);
});

// why: catches the change under judgement switching off its own check: a working-tree or staged kit.config.json shadow toggle must never beat a blocking HEAD config
test('a working-tree kit.config.json shadow toggle is ignored while HEAD config is blocking', () => {
	const blocking = `${JSON.stringify({ testIntegrityHook: 'enforce' })}\n`;
	const shadow = `${JSON.stringify({ testIntegrityHook: 'shadow' })}\n`;
	const dir = makeRepo({ 'kit.config.json': blocking });
	put(dir, { 'tests/add.test.mjs': EDITED_T0, 'kit.config.json': shadow });
	git(dir, ['add', 'tests/add.test.mjs']);
	const unstaged = runStaged(KIT_TI, dir, 'fix: edit test with a shadow working tree\n');
	assert.equal(unstaged.code, 1, unstaged.out);
	assert.match(unstaged.out, /tests\/add\.test\.mjs/);
	assert.doesNotMatch(unstaged.out, /test-integrity: shadow/);

	git(dir, ['add', 'kit.config.json']);
	const staged = runStaged(KIT_TI, dir, 'fix: edit test with a staged shadow toggle\n');
	assert.equal(staged.code, 1, staged.out);
	assert.doesNotMatch(staged.out, /test-integrity: shadow/);

	// Committed on the branch, the toggle still loses to the config at the base of the push.
	const base = git(dir, ['rev-parse', 'main']).stdout.trim();
	git(dir, ['commit', '-q', '-m', 'fix: toggle shadow and edit test']);
	const hook = spawnSync(process.execPath, [KIT_TI, base, '--hook'], { cwd: dir, env: isolatedEnv(), encoding: 'utf8' });
	assert.equal(hook.status, 1, `${hook.stdout}${hook.stderr}`);
	assert.doesNotMatch(hook.stdout, /test-integrity: shadow/);

	// A HEAD with no config at all is blocking too.
	const bare = makeRepo();
	put(bare, { 'tests/add.test.mjs': EDITED_T0, 'kit.config.json': shadow });
	git(bare, ['add', 'tests/add.test.mjs']);
	const noConfig = runStaged(KIT_TI, bare, 'fix: edit test with no committed config\n');
	assert.equal(noConfig.code, 1, noConfig.out);
});

// why: catches the CI twin (the copy that ships to projects) going quiet on an edited test while the kit script still blocks it
test('ci-test-integrity twin blocks an edited test in range mode and staged mode, and ignores a shadow toggle without --hook', () => {
	const dir = makeRepo();
	const base = git(dir, ['rev-parse', 'main']).stdout.trim();
	put(dir, { 'tests/add.test.mjs': EDITED_T0 });
	git(dir, ['add', '-A']);
	const staged = runStaged(CI_TI, dir, 'fix: change add test\n');
	assert.equal(staged.code, 1, staged.out);
	assert.match(staged.out, /tests\/add\.test\.mjs/);
	const stagedRetest = runStaged(CI_TI, dir, 'retest: update add test expectation\n');
	assert.equal(stagedRetest.code, 0, stagedRetest.out);

	git(dir, ['commit', '-q', '-m', 'fix: change add test']);
	const range = spawnSync(process.execPath, [CI_TI, base], { cwd: dir, env: isolatedEnv(), encoding: 'utf8' });
	assert.equal(range.status, 1, `${range.stdout}${range.stderr}`);
	assert.match(range.stdout, /tests\/add\.test\.mjs/);

	const shadowRepo = makeRepo({ 'kit.config.json': `${JSON.stringify({ testIntegrityHook: 'shadow' })}\n` });
	const shadowBase = git(shadowRepo, ['rev-parse', 'main']).stdout.trim();
	put(shadowRepo, { 'tests/add.test.mjs': EDITED_T0 });
	git(shadowRepo, ['commit', '-q', '-am', 'fix: change add test']);
	const ci = spawnSync(process.execPath, [CI_TI, shadowBase], { cwd: shadowRepo, env: isolatedEnv(), encoding: 'utf8' });
	assert.equal(ci.status, 1, `CI stays fail-closed: ${ci.stdout}${ci.stderr}`);
});
