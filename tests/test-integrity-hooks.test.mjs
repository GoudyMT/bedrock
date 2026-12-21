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

function runStaged(script, dir, msgText) {
	const msgFile = path.join(dir, '.git', 'COMMIT_EDITMSG');
	fs.writeFileSync(msgFile, msgText);
	const r = spawnSync(process.execPath, [script, '--staged', msgFile], {
		cwd: dir,
		env: isolatedEnv(),
		encoding: 'utf8',
	});
	return { code: r.status, out: `${r.stdout}${r.stderr}` };
}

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

test('staged mode rejects retest commit that also stages non-test files', () => {
	const dir = makeRepo();
	put(dir, { 'tests/add.test.mjs': T0.replace('1 + 1, 2', '1 + 2, 3'), 'src/add.js': `${SRC0}// edit\n` });
	git(dir, ['add', '-A']);
	const r = runStaged(KIT_TI, dir, 'retest: mixed edit\n');
	assert.equal(r.code, 1, r.out);
	assert.match(r.out, /src\/add\.js/);
});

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

test('staged mode handles CRLF messages, spaced test paths, MERGE_HEAD, and unborn HEAD', () => {
	// Spaced path + CRLF message
	const dir = makeRepo({ 'tests/my spaced.test.mjs': T0.replace(/\n/g, '\r\n') });
	put(dir, { 'tests/my spaced.test.mjs': T0.replace('1 + 1, 2', '2 + 2, 4').replace(/\n/g, '\r\n') });
	git(dir, ['add', 'tests/my spaced.test.mjs']);
	const spacedBad = runStaged(KIT_TI, dir, 'fix: edit spaced test\r\n');
	assert.equal(spacedBad.code, 1, spacedBad.out);
	const spacedGood = runStaged(KIT_TI, dir, 'retest: update spaced test\r\n');
	assert.equal(spacedGood.code, 0, spacedGood.out);

	// MERGE_HEAD skips staged check (judged by --cc at push/CI)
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

test('ci-test-integrity twin exists and stays runnable', () => {
	assert.equal(fs.existsSync(CI_TI), true);
	const dir = makeRepo();
	const base = git(dir, ['rev-parse', 'main']).stdout.trim();
	const r = spawnSync(process.execPath, [CI_TI, base], { cwd: dir, env: isolatedEnv(), encoding: 'utf8' });
	assert.equal(r.status, 0, `${r.stdout}${r.stderr}`);
});
