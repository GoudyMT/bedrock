// EVT-0421: real-tree verify.mjs --ci-parity smoke on a detached PR checkout normalized by ci.yml's PR main ref parity.
import { test } from './harness.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import kitTemp from '../project/.claude/kit-temp.cjs';

kitTemp.sessionRoot();
const KIT = fileURLToPath(new URL('..', import.meta.url));
const VERIFY = path.join(KIT, 'scripts', 'verify.mjs');

function cleanEnv() {
	const env = {};
	for (const [k, v] of Object.entries(process.env)) {
		if (!/^(?:GIT_|KIT_|NODE_TEST_CONTEXT$)/i.test(k)) env[k] = v;
	}
	return env;
}

function findBash() {
	if (process.platform !== 'win32') return 'bash';
	let d = spawnSync('git', ['--exec-path'], { encoding: 'utf8' }).stdout.trim();
	for (let i = 0; i < 4 && !fs.existsSync(path.join(d, 'bin', 'bash.exe')); i++) d = path.dirname(d);
	return path.join(d, 'bin', 'bash.exe');
}

function extractRefParityScript(ciText) {
	const unitJob = ciText.split(/^  unit-tests:$/m)[1]?.split(/^  [a-z-]+:$/m)[0] || '';
	const stepBody = unitJob.split('- name: PR main ref parity\n')[1]?.split(/\n\s+- (?:name|uses):/)[0] || '';
	const lines = stepBody.split('\n');
	const at = lines.findIndex((l) => /^\s+run: \|$/.test(l));
	if (at < 0) return '';
	const indent = lines[at].match(/^\s*/)[0].length + 2;
	const block = [];
	for (const l of lines.slice(at + 1)) {
		if (l.trim() === '') { block.push(''); continue; }
		if (l.length < indent || l.slice(0, indent).trim() !== '') break;
		block.push(l.slice(indent));
	}
	return block.join('\n').trim();
}

// why: guards rule:ci-gate (EVT-0421: real-tree verify.mjs --ci-parity unpacks HEAD so dirty working-tree stubs never fail build-fresh, and ci.yml normalizes refs/heads/main on PR checkouts)
// planted: {"file":"scripts/verify.mjs","was":"BUILD_FRESH, kitScript, headDir]","to":"BUILD_FRESH, kitScript, root]"}
test('EVT-0421 real-tree verify.mjs --ci-parity passes build-fresh with dirty owner-yes.cjs stub after PR main ref parity', () => {
	const ciText = fs.readFileSync(path.join(KIT, '.github', 'workflows', 'ci.yml'), 'utf8').replace(/\r\n/g, '\n');
	const refScript = extractRefParityScript(ciText);
	assert.ok(refScript.includes('git branch -f main'), 'ci.yml unit-tests must carry the PR main ref parity step');

	const dir = kitTemp.makeTemp('evt0421-real-tree-');
	const clone = path.join(dir, 'repo');
	const git = (cwd, ...args) => spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid', '-c', 'core.hooksPath=.none', ...args], {
		cwd,
		env: cleanEnv(),
		encoding: 'utf8',
		timeout: 120000,
		maxBuffer: 1 << 26,
	});

	const cl = git(dir, 'clone', '--quiet', '--no-hardlinks', KIT, clone);
	assert.equal(cl.status, 0, `clone failed: ${cl.stderr}`);
	const headSha = git(clone, 'rev-parse', 'HEAD').stdout.trim();
	assert.match(headSha, /^[0-9a-f]{40}$/);

	// Simulate a GitHub Actions PR checkout: detached HEAD, no local refs/heads/main.
	assert.equal(git(clone, 'checkout', '--quiet', '--detach', 'HEAD').status, 0);
	const curBranch = git(clone, 'for-each-ref', '--format=%(refname:short)', 'refs/heads').stdout.trim().split('\n').filter(Boolean);
	for (const b of curBranch) assert.equal(git(clone, 'branch', '-D', b).status, 0);
	assert.notEqual(git(clone, 'rev-parse', '--verify', '--quiet', 'refs/heads/main').status, 0, 'PR checkout starts with no refs/heads/main');

	const parityRun = spawnSync(findBash(), ['-c', refScript], {
		cwd: clone,
		env: { ...cleanEnv(), GITHUB_ACTIONS: 'true', GITHUB_SHA: headSha, KIT_PR_REF_PARITY: '' },
		encoding: 'utf8',
		timeout: 60000,
	});
	assert.equal(parityRun.status, 0, `PR ref parity step failed: ${parityRun.stdout}${parityRun.stderr}`);
	assert.equal(git(clone, 'rev-parse', '--verify', 'refs/heads/main').stdout.trim(), headSha, 'refs/heads/main must match GITHUB_SHA');
	assert.equal(git(clone, 'rev-parse', '--abbrev-ref', 'HEAD').stdout.trim(), 'HEAD', 'runner must stay on detached HEAD');

	// Dirty working-tree stub on project/.claude/owner-yes.cjs (uncommitted): HEAD tree remains fresh.
	const ownerYes = path.join(clone, 'project', '.claude', 'owner-yes.cjs');
	fs.appendFileSync(ownerYes, '\n// ci-parity-real-tree-stub\n', 'utf8');

	// Run checkout's scripts/verify.mjs with cwd=clone so verify.mjs reads root=cwd and catches planted bugs on checkout's verify.mjs.
	const res = spawnSync(process.execPath, [VERIFY, '--ci-parity', 'HEAD', '--json'], {
		cwd: clone,
		env: cleanEnv(),
		encoding: 'utf8',
		timeout: 120000,
		maxBuffer: 1 << 26,
	});
	assert.notEqual(res.status, 2, `verify.mjs --ci-parity could not run: ${res.stdout}${res.stderr}`);
	assert.ok(res.stdout.trim().startsWith('{'), `verify.mjs --ci-parity --json must print JSON: ${res.stdout}${res.stderr}`);
	const parsed = JSON.parse(res.stdout);
	assert.ok(Array.isArray(parsed.checks) && parsed.checks.length >= 11, `expected >= 11 checks, got ${parsed.checks?.length}`);
	const buildFresh = parsed.checks.find((c) => c.id === 'build-fresh');
	assert.ok(buildFresh, `build-fresh check missing: ${res.stdout}`);
	assert.equal(buildFresh.status, 'pass', `build-fresh must inspect HEAD tree, not dirty working tree: ${buildFresh.output}`);
	// Push drift: the delta-parity build-record check runs with PR_BASE and PR_HEAD, as CI's does (the counts need both).
	const verifyText = fs.readFileSync(VERIFY, 'utf8');
	assert.match(verifyText, /'check'\], \{ KIT_RECORD_ROOT: root, PR_BASE: base, PR_HEAD: 'HEAD' \}/, 'verify.mjs passes PR_BASE and PR_HEAD to build-record check'); // pin: 1
	// Push #3 parity: ci.yml's observe-only unit-check backstop runs in the delta parity too and never fails the run.
	const unitCheck = parsed.checks.find((c) => c.id === 'unit-check');
	assert.ok(unitCheck && unitCheck.status !== 'fail', `unit-check parity row missing or failing: ${JSON.stringify(unitCheck)}`);
	assert.match(verifyText, /'--mode', 'ci-unit-check'/, 'verify.mjs runs unit-check in ci-unit-check mode like ci.yml');
	for (const id of ['names', 'secret-scan', 'scrub', 'word-check', 'project-map', 'link-scan', 'model-table', 'hold-check']) {
		const row = parsed.checks.find((c) => c.id === id);
		assert.ok(row && row.status === 'pass', `${id} check failed on real-tree clone: ${JSON.stringify(row)}`);
	}
});
