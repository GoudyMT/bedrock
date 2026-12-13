// V3 kit-guard sealed run/ path resolution for the kit's own .githooks scripts.
import { test } from './harness.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import kitTemp from '../project/.claude/kit-temp.cjs';
import { g, commitAll } from './kit-helpers.mjs';

kitTemp.sessionRoot();

function findBash() {
	if (process.platform !== 'win32') return 'bash';
	let d = g('.', '--exec-path').stdout.trim();
	for (let i = 0; i < 4 && !fs.existsSync(path.join(d, 'bin', 'bash.exe')); i++) d = path.dirname(d);
	return path.join(d, 'bin', 'bash.exe');
}

// why: guard proof: catches .githooks/pre-commit failing under V3 kit-guard sealed run/ dirs where secret-shapes.mjs lives in .claude/ with no project/ folder
test('.githooks/pre-commit finds .claude/secret-shapes.mjs from a sealed kit-guard run dir with no project/ folder', () => {
	const bash = findBash();
	const dir = kitTemp.makeTemp('pre-commit-kit-guard-');
	const sealed = path.join(dir, 'run', 'sealed-hash');
	fs.mkdirSync(path.join(sealed, '.githooks'), { recursive: true });
	fs.copyFileSync(path.resolve('.githooks/pre-commit'), path.join(sealed, '.githooks', 'pre-commit'));
	fs.cpSync(path.resolve('project/.claude'), path.join(sealed, '.claude'), { recursive: true });
	assert.equal(fs.existsSync(path.join(sealed, 'project')), false, 'sealed run dir has no project/ folder');

	const repo = path.join(dir, 'repo');
	fs.mkdirSync(repo, { recursive: true });
	assert.equal(g(repo, 'init', '-q', '-b', 'main').status, 0);

	const hookPath = path.join(sealed, '.githooks', 'pre-commit').replace(/\\/g, '/');

	fs.writeFileSync(path.join(repo, 'clean.txt'), 'plain content\n');
	assert.equal(g(repo, 'add', 'clean.txt').status, 0);
	const clean = spawnSync(bash, [hookPath], { cwd: repo, encoding: 'utf8', timeout: 60000 });
	assert.equal(clean.status, 0, `clean staged file should pass: ${clean.stdout}${clean.stderr}`);
	assert.match(clean.stdout, /NO SECRET SHAPES/, `secret scan ran on clean file: ${clean.stdout}${clean.stderr}`);

	fs.writeFileSync(path.join(repo, 'leak.txt'), ['AKIA', 'IOSFODNN7EXAMPLE'].join('') + '\n');
	assert.equal(g(repo, 'add', 'leak.txt').status, 0);
	const secret = spawnSync(bash, [hookPath], { cwd: repo, encoding: 'utf8', timeout: 60000 });
	assert.notEqual(secret.status, 0, `secret-shaped staged file must be blocked: ${secret.stdout}${secret.stderr}`);
	assert.match(secret.stderr, /secret-shaped/, `refusal names secret scan hit: ${secret.stderr}`);
});

// why: guard proof: catches .githooks/commit-msg failing under V3 kit-guard sealed run/ dirs where name-check.mjs lives in .claude/ with no project/ folder
test('.githooks/commit-msg finds .claude/name-check.mjs from a sealed kit-guard run dir with no project/ folder', () => {
	const bash = findBash();
	const dir = kitTemp.makeTemp('commit-msg-kit-guard-');
	const sealed = path.join(dir, 'run', 'sealed-hash');
	fs.mkdirSync(path.join(sealed, '.githooks'), { recursive: true });
	fs.copyFileSync(path.resolve('.githooks/commit-msg'), path.join(sealed, '.githooks', 'commit-msg'));
	fs.cpSync(path.resolve('project/.claude'), path.join(sealed, '.claude'), { recursive: true });
	assert.equal(fs.existsSync(path.join(sealed, 'project')), false, 'sealed run dir has no project/ folder');

	const repo = path.join(dir, 'repo');
	fs.mkdirSync(repo, { recursive: true });
	assert.equal(g(repo, 'init', '-q', '-b', 'main').status, 0);
	assert.equal(g(repo, 'config', 'user.name', 'Test Owner').status, 0);
	assert.equal(g(repo, 'config', 'user.email', 'owner@example.com').status, 0);

	const hookPath = path.join(sealed, '.githooks', 'commit-msg').replace(/\\/g, '/');
	const env = { ...process.env };
	for (const k of ['GIT_AUTHOR_NAME', 'GIT_AUTHOR_EMAIL', 'GIT_COMMITTER_NAME', 'GIT_COMMITTER_EMAIL']) delete env[k];

	const goodMsg = path.join(dir, 'good-msg.txt');
	fs.writeFileSync(goodMsg, 'fix: resolve hook path\n');
	const ok = spawnSync(bash, [hookPath, goodMsg.replace(/\\/g, '/')], { cwd: repo, encoding: 'utf8', env, timeout: 60000 });
	assert.equal(ok.status, 0, `valid commit message should pass: ${ok.stdout}${ok.stderr}`);

	const badMsg = path.join(dir, 'bad-msg.txt');
	fs.writeFileSync(badMsg, 'not a valid commit subject\n');
	const bad = spawnSync(bash, [hookPath, badMsg.replace(/\\/g, '/')], { cwd: repo, encoding: 'utf8', env, timeout: 60000 });
	assert.notEqual(bad.status, 0, `invalid commit message must be blocked: ${bad.stdout}${bad.stderr}`);
});

// why: guard proof: catches .githooks/pre-push failing under V3 kit-guard sealed run/ dirs where test-push-scan.mjs, owner-yes.cjs and secret-shapes.mjs live in .claude/ with no project/ folder
test('.githooks/pre-push finds .claude/ scripts from a sealed kit-guard run dir with no project/ folder', () => {
	const bash = findBash();
	const dir = kitTemp.makeTemp('pre-push-kit-guard-');
	const sealed = path.join(dir, 'run', 'sealed-hash');
	fs.mkdirSync(path.join(sealed, '.githooks'), { recursive: true });
	fs.copyFileSync(path.resolve('.githooks/pre-push'), path.join(sealed, '.githooks', 'pre-push'));
	fs.cpSync(path.resolve('project/.claude'), path.join(sealed, '.claude'), { recursive: true });
	assert.equal(fs.existsSync(path.join(sealed, 'project')), false, 'sealed run dir has no project/ folder');

	const repo = path.join(dir, 'repo');
	const remote = path.join(dir, 'origin.git');
	fs.mkdirSync(repo, { recursive: true });
	assert.equal(g(dir, 'init', '-q', '-b', 'main', '--bare', remote).status, 0);
	assert.equal(g(repo, 'init', '-q', '-b', 'main').status, 0);
	assert.equal(g(repo, 'config', 'commit.gpgsign', 'false').status, 0);
	fs.writeFileSync(path.join(repo, 'a.txt'), 'one\n');
	commitAll(repo, 'feat: start');
	assert.equal(g(repo, 'push', '-q', remote, 'main').status, 0);
	assert.equal(g(repo, 'checkout', '-q', '-b', 'feat/x').status, 0);
	assert.equal(g(repo, 'push', '-q', remote, 'feat/x').status, 0);
	const old = g(repo, 'rev-parse', 'HEAD').stdout.trim();

	fs.writeFileSync(path.join(repo, 'a.txt'), 'two\n');
	commitAll(repo, 'fix: clean change');
	const cleanHead = g(repo, 'rev-parse', 'HEAD').stdout.trim();

	const hookPath = path.join(sealed, '.githooks', 'pre-push').replace(/\\/g, '/');
	const env = { ...process.env, KIT_LOAD_GUARD_OFF: '1' };
	for (const k of ['CLAUDE_CODE_SESSION_ID', 'ANTIGRAVITY_CONVERSATION_ID', 'GROK_SESSION_ID', 'AI_AGENT', 'CLAUDECODE', 'KIT_PUSH_APPROVED', 'KIT_OWNER_PUSH']) delete env[k];

	const stub = ['const fs = require("node:fs");', 'fs.appendFileSync(process.env.YES_LOG, process.argv.slice(2).join(" ") + "\\n");', 'process.exit(1);', ''].join('\n');
	fs.writeFileSync(path.join(sealed, '.claude', 'owner-yes.cjs'), stub);
	const yesLog = path.join(dir, 'yes.log');

	const clean = spawnSync(bash, [hookPath, 'origin', remote], {
		cwd: repo,
		encoding: 'utf8',
		input: `refs/heads/feat/x ${cleanHead} refs/heads/feat/x ${old}\n`,
		timeout: 60000,
		env: { ...env, CLAUDE_CODE_SESSION_ID: 'sealed-session', YES_LOG: yesLog },
	});
	assert.equal(clean.status, 0, `clean feature-branch push should pass: ${clean.stdout}${clean.stderr}`);
	const logged = fs.existsSync(yesLog) ? fs.readFileSync(yesLog, 'utf8') : '';
	assert.match(logged, /--push-check/, `sealed .claude/owner-yes.cjs was invoked: ${logged}`);

	fs.writeFileSync(path.join(repo, 'leak.txt'), ['AKIA', 'IOSFODNN7EXAMPLE'].join('') + '\n');
	commitAll(repo, 'fix: accidental secret');
	const secretHead = g(repo, 'rev-parse', 'HEAD').stdout.trim();
	const secret = spawnSync(bash, [hookPath, 'origin', remote], {
		cwd: repo,
		encoding: 'utf8',
		input: `refs/heads/feat/x ${secretHead} refs/heads/feat/x ${old}\n`,
		timeout: 60000,
		env,
	});
	assert.notEqual(secret.status, 0, `secret-shaped push must be blocked: ${secret.stdout}${secret.stderr}`);
	assert.match(secret.stderr, /secret-shaped/, `refusal names secret scan hit: ${secret.stderr}`);
});
