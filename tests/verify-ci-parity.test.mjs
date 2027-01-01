// Unit U2 (v2.7.3): scripts/verify.mjs --ci-parity wiring for scripts/ci-static-checks.mjs.
import { test } from './harness.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { ciStaticChecksRow } from '../scripts/verify.mjs';

const req = createRequire(import.meta.url);
const kitTemp = req('../project/.claude/kit-temp.cjs');
const VERIFY = path.resolve('scripts/verify.mjs');

function makeTempDir(prefix) {
	return fs.realpathSync.native(kitTemp.makeTemp(prefix));
}

function writeFile(dir, rel, text) {
	const full = path.join(dir, rel);
	fs.mkdirSync(path.dirname(full), { recursive: true });
	fs.writeFileSync(full, text);
}

function gitIn(dir, args) {
	const r = spawnSync('git', ['-C', dir, '-c', 'user.name=t', '-c', 'user.email=t@t', ...args], {
		encoding: 'utf8',
		windowsHide: true,
	});
	if (r.status !== 0) {
		throw new Error(`git ${args.join(' ')} failed (${r.status}): ${r.stderr || r.stdout}`);
	}
	return r.stdout.trim();
}

function makeKitRepo(prefix, extraFiles = {}) {
	const dir = makeTempDir(prefix);
	gitIn(dir, ['init', '-q', '-b', 'main']);
	writeFile(dir, 'kit.config.json', JSON.stringify({ name: 'test-kit' }, null, 2) + '\n');
	writeFile(dir, 'scripts/kit.mjs', 'export function build() { return []; }\n');
	writeFile(dir, 'rules/core.md', '# core\n');
	for (const [rel, text] of Object.entries(extraFiles)) {
		writeFile(dir, rel, text);
	}
	gitIn(dir, ['add', '.']);
	gitIn(dir, ['commit', '-qm', 'feat: base kit tree']);
	return dir;
}

// why: catches ciStaticChecksRow failing to skip cleanly when scripts/ci-static-checks.mjs is absent
test('ciStaticChecksRow skips when scripts/ci-static-checks.mjs is absent', () => {
	const root = makeTempDir('verify-ci-skip-');
	try {
		const row = ciStaticChecksRow(root, null);
		assert.deepEqual(row, { id: 'ci-static-checks', status: 'skip', output: '' });
	} finally {
		fs.rmSync(root, { recursive: true, force: true });
	}
});

// why: catches ciStaticChecksRow missing pass/fail exit codes or failing to prefer baseDir copy over tampered root copy
test('ciStaticChecksRow runs scripts/ci-static-checks.mjs and prefers baseDir copy over root copy', () => {
	const root = makeTempDir('verify-ci-root-');
	const baseDir = makeTempDir('verify-ci-base-');
	try {
		// 1. Passing script in root only.
		writeFile(root, 'scripts/ci-static-checks.mjs', 'process.exit(0);\n');
		const passRow = ciStaticChecksRow(root, null);
		assert.equal(passRow.id, 'ci-static-checks');
		assert.equal(passRow.status, 'pass');
		assert.equal(passRow.output, '');

		// 2. Failing script in root only.
		writeFile(root, 'scripts/ci-static-checks.mjs', 'console.error("broken static link"); process.exit(1);\n');
		const failRow = ciStaticChecksRow(root, null);
		assert.equal(failRow.id, 'ci-static-checks');
		assert.equal(failRow.status, 'fail');
		assert.match(failRow.output, /broken static link/);

		// 3. Tampered passing script in root vs failing trusted script in baseDir: baseDir must win.
		writeFile(root, 'scripts/ci-static-checks.mjs', 'process.exit(0);\n');
		writeFile(baseDir, 'scripts/ci-static-checks.mjs', 'console.error("base copy caught violation"); process.exit(1);\n');
		const baseRow = ciStaticChecksRow(root, baseDir);
		assert.equal(baseRow.id, 'ci-static-checks');
		assert.equal(baseRow.status, 'fail');
		assert.match(baseRow.output, /base copy caught violation/);
	} finally {
		fs.rmSync(root, { recursive: true, force: true });
		fs.rmSync(baseDir, { recursive: true, force: true });
	}
});

// why: catches verify.mjs --ci-parity failing to wire ci-static-checks into its JSON check list for pass, skip, and fail states
test('verify.mjs --ci-parity includes ci-static-checks row for skip, pass, and fail states', () => {
	const repoSkip = makeKitRepo('verify-parity-skip-');
	const repoPass = makeKitRepo('verify-parity-pass-', {
		'scripts/ci-static-checks.mjs': 'process.exit(0);\n',
	});
	const repoFail = makeKitRepo('verify-parity-fail-', {
		'scripts/ci-static-checks.mjs': 'console.error("ci-static-checks failure"); process.exit(1);\n',
	});
	try {
		const runParity = (dir) => {
			const base = gitIn(dir, ['rev-parse', 'HEAD']);
			const r = spawnSync(process.execPath, [VERIFY, '--ci-parity', base, '--json'], {
				cwd: dir,
				encoding: 'utf8',
				timeout: 60000,
				windowsHide: true,
			});
			assert.ok(r.status === 0 || r.status === 1, `unexpected exit ${r.status}: ${r.stdout}${r.stderr}`);
			return { status: r.status, json: JSON.parse(r.stdout) };
		};

		const skipRes = runParity(repoSkip);
		const skipRow = skipRes.json.checks.find((c) => c.id === 'ci-static-checks');
		assert.ok(skipRow, 'ci-static-checks row must appear in --ci-parity checks');
		assert.equal(skipRow.status, 'skip');

		const passRes = runParity(repoPass);
		const passRow = passRes.json.checks.find((c) => c.id === 'ci-static-checks');
		assert.ok(passRow, 'ci-static-checks row must appear in --ci-parity checks');
		assert.equal(passRow.status, 'pass');

		const failRes = runParity(repoFail);
		assert.equal(failRes.status, 1, 'failing ci-static-checks must make --ci-parity exit 1');
		assert.equal(failRes.json.ok, false);
		const failRow = failRes.json.checks.find((c) => c.id === 'ci-static-checks');
		assert.ok(failRow, 'ci-static-checks row must appear in --ci-parity checks');
		assert.equal(failRow.status, 'fail');
		assert.match(failRow.output, /ci-static-checks failure/);
	} finally {
		fs.rmSync(repoSkip, { recursive: true, force: true });
		fs.rmSync(repoPass, { recursive: true, force: true });
		fs.rmSync(repoFail, { recursive: true, force: true });
	}
});

// why: guards rule:security-standards by catching ciStaticChecksRow skipping FIXTURE_DEP on git repos when scanning an unpacked HEAD tree
test('ciStaticChecksRow enforces FIXTURE_DEP on git repos with newly added helper modules', () => {
	const repoDir = makeKitRepo('verify-ci-fixture-dep-', {
		'scripts/ci-static-checks.mjs': fs.readFileSync(path.resolve('scripts/ci-static-checks.mjs'), 'utf8'),
		'scripts/spawn-check.mjs': fs.readFileSync(path.resolve('scripts/spawn-check.mjs'), 'utf8'),
		'scripts/tool.mjs': 'export function run() { return 1; }\n',
		'tests/tool.test.mjs': "import fs from 'node:fs';\nexport function stage(d) { fs.copyFileSync('scripts/tool.mjs', d + '/tool.mjs'); }\n",
	});
	try {
		gitIn(repoDir, ['checkout', '-qb', 'feat/add-tool-core']);
		writeFile(repoDir, 'scripts/tool-core.mjs', 'export function helper() { return 42; }\n');
		writeFile(repoDir, 'scripts/tool.mjs', "import { helper } from './tool-core.mjs';\nexport function run() { return helper(); }\n");
		gitIn(repoDir, ['add', 'scripts/tool-core.mjs', 'scripts/tool.mjs']);
		gitIn(repoDir, ['commit', '-qm', 'feat: extract tool-core helper']);

		const row = ciStaticChecksRow(repoDir);
		assert.equal(row.id, 'ci-static-checks');
		assert.equal(row.status, 'fail', `expected FIXTURE_DEP failure, got: ${JSON.stringify(row)}`);
		assert.match(row.output, /FIXTURE_DEP/);
		assert.match(row.output, /tool\.mjs->tool-core\.mjs/);
	} finally {
		fs.rmSync(repoDir, { recursive: true, force: true });
	}
});
