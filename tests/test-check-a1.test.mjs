// Intake #182 + Addendum 1 (M8) + Addendum 2 (M4b): CI-fix mechanical gates and test-check --a1-only parity.
import { test } from './harness.mjs';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import kitTemp from '../project/.claude/kit-temp.cjs';

kitTemp.sessionRoot();
const GATES_PATH = path.resolve('user/kit-tools/ci-fix-gates.mjs');
const TEST_CHECK_PATH = path.resolve('scripts/test-check.mjs');

const GIT_ID = {
	GIT_AUTHOR_NAME: 'Tester',
	GIT_AUTHOR_EMAIL: 'tester@example.invalid',
	GIT_COMMITTER_NAME: 'Tester',
	GIT_COMMITTER_EMAIL: 'tester@example.invalid',
};

function git(cwd, ...args) {
	const r = spawnSync('git', ['-c', 'user.name=Tester', '-c', 'user.email=tester@example.invalid', '-c', 'commit.gpgsign=false', ...args], {
		cwd,
		env: { ...process.env, ...GIT_ID },
		encoding: 'utf8',
		windowsHide: true,
	});
	assert.equal(r.status, 0, `git ${args.join(' ')} failed: ${r.stderr}`);
	return r.stdout.trim();
}

function writeFile(dir, rel, text) {
	const full = path.join(dir, rel);
	fs.mkdirSync(path.dirname(full), { recursive: true });
	fs.writeFileSync(full, text, 'utf8');
}

function makeGateRepo() {
	const dir = kitTemp.makeTemp('ci-fix-gates-');
	for (const f of ['scripts/test-run.mjs', 'scripts/mutation-check.mjs', 'tests/harness.mjs', 'tests/map-trace.cjs', 'project/.claude/kit-temp.cjs', 'project/standards/INDEX.md']) {
		writeFile(dir, f, fs.readFileSync(path.resolve(f), 'utf8'));
	}
	writeFile(dir, 'VERSION', '2.5.0\n');
	writeFile(dir, 'README.md', '# demo\n');
	writeFile(dir, 'kit.config.json', '{}\n');
	writeFile(dir, 'rules/core.md', '# core\n');
	writeFile(dir, 'scripts/app.mjs', 'export const isPos = (x) => x >= 0;\n');
	writeFile(dir, 'user/kit-tools/helper.mjs', 'export const ok = () => true;\n');
	writeFile(dir, 'tests/app.test.mjs', [
		"import { test } from './harness.mjs';",
		"import assert from 'node:assert/strict';",
		"import { isPos } from '../scripts/app.mjs';",
		"test('one is positive', () => { assert.equal(isPos(1), true); });",
		'',
	].join('\n'));
	git(dir, 'init', '-q', '-b', 'main');
	git(dir, 'add', '-A');
	git(dir, 'commit', '-q', '-m', 'chore: base');
	const baseSha = git(dir, 'rev-parse', 'HEAD');
	return { dir, baseSha };
}

async function loadGates() {
	assert.equal(fs.existsSync(GATES_PATH), true, 'user/kit-tools/ci-fix-gates.mjs is missing');
	return import(pathToFileURL(GATES_PATH).href);
}

// why: guards rule:ci-gate (M4b rejects --static-only, --a1-only sans static, --slice, --budget, deadlineHit true, and bad receipts while skipping docs-only diffs)
test('ci-fix-gates: M4b rejects --static-only, --a1-only sans static, --slice, --budget, deadlineHit true, and bad HMAC receipts while skipping docs-only diffs -> S182', async () => {
	const gates = await loadGates();
	const { dir, baseSha } = makeGateRepo();

	// Docs-only diff: HEAD codeTestsTreeSha === base codeTestsTreeSha -> SKIP_DOCS_ONLY_DIFF without needing a receipt.
	writeFile(dir, 'README.md', '# demo updated docs\n');
	git(dir, 'add', 'README.md');
	git(dir, 'commit', '-q', '-m', 'docs: update readme');
	const docsOnly = gates.checkM4bPrePushParity(dir, { baseSha });
	assert.equal(docsOnly.ok, true, `docs-only diff should skip M4b: ${JSON.stringify(docsOnly)}`);
	assert.equal(docsOnly.skipped, true);
	assert.equal(docsOnly.code, 'SKIP_DOCS_ONLY_DIFF');

	// 1-byte code edit invalidates docs-only skip and requires a fresh full HMAC receipt.
	writeFile(dir, 'scripts/app.mjs', 'export const isPos = (x) => x > 0;\n');
	git(dir, 'add', 'scripts/app.mjs');
	git(dir, 'commit', '-q', '-m', 'fix: strict positive check');
	const headSha = git(dir, 'rev-parse', 'HEAD');
	const treeSha = gates.computeCodeTestsTreeSha(dir, 'HEAD');
	assert.match(treeSha, /^[0-9a-f]{64}$/);
	assert.notEqual(treeSha, gates.computeCodeTestsTreeSha(dir, baseSha));

	const key = gates.ensureHmacKey(dir);
	const receiptPath = path.join(dir, '.git', 'kit-ci-fix', 'm4b-receipt.json');
	const fullReceipt = gates.mintM4bReceipt({
		repoRoot: dir,
		baseSha,
		headSha,
		codeTestsTreeSha: treeSha,
		key,
		receiptPath,
	});
	assert.equal(fullReceipt.mode, 'full');
	assert.equal(gates.checkM4bPrePushParity(dir, { baseSha, receiptPath, key }).ok, true, 'valid full receipt must pass M4b');

	// Adding docs/builds/2.5.0.closeout.json (outside CODE_TEST_PATHS) preserves codeTestsTreeSha and keeps M4b passing.
	writeFile(dir, 'docs/builds/2.5.0.closeout.json', '{"version":"2.5.0"}\n');
	git(dir, 'add', 'docs/builds/2.5.0.closeout.json');
	git(dir, 'commit', '-q', '-m', 'chore: closeout json');
	assert.equal(gates.computeCodeTestsTreeSha(dir, 'HEAD'), treeSha, 'closeout json must not alter codeTestsTreeSha');
	assert.equal(gates.checkM4bPrePushParity(dir, { baseSha, receiptPath, key }).ok, true, 'closeout json edit keeps valid M4b receipt');

	// Reject every shortcut/partial receipt shape even with a valid HMAC signature.
	const badVariants = [
		['--static-only mode', { mode: 'static-only', a1Checked: false, plantedChecked: false }],
		['--a1-only sans static', { mode: 'a1-only', staticChecked: false }],
		['--slice set', { slice: '0/2' }],
		['--budget set', { budget: 120 }],
		['deadlineHit true', { deadlineHit: true }],
		['findingsCount > 0', { findingsCount: 1 }],
		['exitCode !== 0', { exitCode: 1 }],
		['plantedChecked false', { plantedChecked: false }],
		['stale codeTestsTreeSha', { codeTestsTreeSha: 'a'.repeat(64) }],
	];
	for (const [label, patch] of badVariants) {
		const signed = gates.signGateReceipt({ ...fullReceipt, ...patch }, key);
		const res = gates.verifyM4bReceipt(signed, { key, expectedBaseSha: baseSha, expectedCodeTestsTreeSha: treeSha });
		assert.equal(res.ok, false, `M4b must reject ${label}: ${JSON.stringify(res)}`);
	}

	// CLI flag validator rejects shortcuts directly.
	assert.equal(gates.validateTestCheckFlags(['main', '--strict']).ok, true);
	for (const badArgs of [['main', '--static-only'], ['main', '--a1-only'], ['main', '--slice', '0/2'], ['main', '--budget', '60']]) {
		assert.equal(gates.validateTestCheckFlags(badArgs).ok, false, `validateTestCheckFlags must reject ${badArgs.join(' ')}`);
	}

	// A 1-byte test edit invalidates the old receipt.
	writeFile(dir, 'tests/app.test.mjs', fs.readFileSync(path.join(dir, 'tests/app.test.mjs'), 'utf8') + '\n');
	git(dir, 'add', 'tests/app.test.mjs');
	git(dir, 'commit', '-q', '-m', 'test: newline');
	const afterEdit = gates.checkM4bPrePushParity(dir, { baseSha, receiptPath, key });
	assert.equal(afterEdit.ok, false, 'test edit must invalidate prior M4b receipt');
});

// why: guards rule:ci-gate (M1 twins, M3 diff-scoped lint, M5 protection, M6 nonce replay, and M8 closeout gate hold mechanically)
test('ci-fix-gates: M1 twins, M3 diff-scoped lint, M5 protection, M6 custody/replay, and M8 closeout gate -> S182', async () => {
	const gates = await loadGates();
	const { dir, baseSha } = makeGateRepo();

	// M1: detects byte/CRLF drift between twin pairs, warns-only on .githooks, refuses symlinked twin.
	writeFile(dir, 'project/.claude/kit-temp.cjs', 'module.exports = 1;\n');
	writeFile(dir, 'user/kit-tools/kit-temp.cjs', 'module.exports = 1;\r\n');
	const m1Drift = gates.checkM1Twins(dir);
	assert.equal(m1Drift.ok, false, 'M1 must catch CRLF drift between twins');
	writeFile(dir, 'user/kit-tools/kit-temp.cjs', 'module.exports = 1;\n');
	writeFile(dir, '.githooks/pre-push', '#!/bin/sh\necho a\n');
	writeFile(dir, 'project/.githooks/pre-push', '#!/bin/sh\necho b\n');
	const m1Clean = gates.checkM1Twins(dir);
	assert.equal(m1Clean.ok, true, `M1 should pass identical twins with warn-only .githooks: ${JSON.stringify(m1Clean)}`);
	assert.ok(m1Clean.warnings.length >= 1, 'M1 must emit warn-only notice for .githooks drift');

	// M3: diff-scoped lint catches incomplete multi-char sanitization on changed files only (0 FP on untouched legacy).
	writeFile(dir, 'scripts/legacy.mjs', "export const old = (s) => s.replace(/<script/gi, '');\n");
	git(dir, 'add', '-A');
	git(dir, 'commit', '-q', '-m', 'chore: add legacy and twins');
	const lintBase = git(dir, 'rev-parse', 'HEAD');
	writeFile(dir, 'scripts/clean.mjs', "export const clean = (s) => { let p; do { p = s; s = s.replace(/<script/gi, ''); } while (s !== p); return s; };\n");
	git(dir, 'add', 'scripts/clean.mjs');
	git(dir, 'commit', '-q', '-m', 'feat: loop-guarded sanitize');
	const m3Clean = gates.checkM3DiffLint(dir, { baseSha: lintBase });
	assert.equal(m3Clean.ok, true, `M3 diff-scoped must have 0 FP on untouched legacy and loop-guarded code: ${JSON.stringify(m3Clean)}`);

	writeFile(dir, 'scripts/bad.mjs', "export const bad = (s) => s.replace(/<script/gi, '');\n");
	git(dir, 'add', 'scripts/bad.mjs');
	git(dir, 'commit', '-q', '-m', 'feat: single-pass sanitize');
	const m3Bad = gates.checkM3DiffLint(dir, { baseSha: lintBase });
	assert.equal(m3Bad.ok, false, 'M3 must catch single-pass incomplete multi-char sanitization');

	// M5: classifies owner-proof and CI protected files.
	const m5 = gates.checkM5ProtectedFiles(['.github/workflows/ci.yml', 'project/.claude/guard.cjs', 'scripts/app.mjs']);
	assert.equal(m5.ok, false);
	assert.ok(m5.ciProtectedHits.includes('.github/workflows/ci.yml'));
	assert.ok(m5.ownerTtyHits.includes('project/.claude/guard.cjs'));

	// M8: closeout gate blocks docs/builds/<ver>.closeout.json without a fresh HMAC receipt, accepts valid receipt, blocks replay.
	const m8Base = git(dir, 'rev-parse', 'HEAD');
	writeFile(dir, 'docs/builds/2.5.0.closeout.json', '{"version":"2.5.0","ok":true}\n');
	git(dir, 'add', 'docs/builds/2.5.0.closeout.json');
	git(dir, 'commit', '-q', '-m', 'chore: closeout');
	const key = gates.ensureHmacKey(dir);
	const m8Missing = gates.checkM8CloseoutGate(dir, { baseSha: m8Base, key });
	assert.equal(m8Missing.ok, false, 'M8 must block closeout without HMAC receipt');

	const treeSha = gates.computeCodeTestsTreeSha(dir, 'HEAD');
	const headSha = git(dir, 'rev-parse', 'HEAD');
	const m8ReceiptPath = path.join(dir, '.git', 'kit-ci-fix', 'm8-receipt.json');
	gates.mintM4bReceipt({ repoRoot: dir, baseSha: m8Base, headSha, codeTestsTreeSha: treeSha, key, receiptPath: m8ReceiptPath });
	const m8Pass = gates.checkM8CloseoutGate(dir, { baseSha: m8Base, receiptPath: m8ReceiptPath, key, consumeNonce: true });
	assert.equal(m8Pass.ok, true, `M8 must accept valid closeout receipt: ${JSON.stringify(m8Pass)}`);
	const m8Replay = gates.checkM8CloseoutGate(dir, { baseSha: m8Base, receiptPath: m8ReceiptPath, key, consumeNonce: true });
	assert.equal(m8Replay.ok, false, 'M8 must reject replayed nonce');
});

// why: guards rule:test-value (test-check --a1-only uses git cat-file --batch and strict allowlist env without leaking host credentials)
test('test-check: --a1-only uses git cat-file --batch and allowlist env cleanly -> S182', async () => {
	const tc = await import(pathToFileURL(TEST_CHECK_PATH).href);
	assert.equal(typeof tc.batchReadBaseBlobs, 'function', 'scripts/test-check.mjs must export batchReadBaseBlobs');
	assert.equal(typeof tc.buildAllowlistEnv, 'function', 'scripts/test-check.mjs must export buildAllowlistEnv');

	const { dir, baseSha } = makeGateRepo();
	const blobs = tc.batchReadBaseBlobs(dir, baseSha, ['tests/app.test.mjs', 'tests/missing.test.mjs']);
	assert.ok(blobs.has('tests/app.test.mjs'), 'batchReadBaseBlobs must read existing base blob');
	assert.match(blobs.get('tests/app.test.mjs'), /one is positive/);
	assert.equal(blobs.has('tests/missing.test.mjs'), false, 'missing blob must not be present');

	// Allowlist env strips all 14 credential/host vars and isolates HOME/USERPROFILE/TMP/TEMP + git config.
	const fakeTemp = kitTemp.makeTemp('a1-env-');
	const forbiddenVars = [
		'GH_TOKEN',
		'GITHUB_TOKEN',
		'SSH_AUTH_SOCK',
		'ANTHROPIC_' + 'API_KEY',
		'OPENAI_API_KEY',
		'GEMINI_API_KEY',
		'KIT_OWNER_PUSH',
		'AWS_SECRET_ACCESS_KEY',
	];
	const dirtyEnv = {
		PATH: process.env.PATH || process.env.Path || '/usr/bin',
		SYSTEMROOT: 'C:\\Windows',
		NODE_ENV: 'test',
		HOME: '/tmp/test-home',
		USERPROFILE: 'C:\\Temp\\TestUser',
		APPDATA: 'C:\\Temp\\TestUser\\AppData',
		...Object.fromEntries(forbiddenVars.map((k) => [k, 'v'])),
	};
	const iso = tc.buildAllowlistEnv({}, dirtyEnv, fakeTemp);
	assert.equal(iso.HOME, fakeTemp);
	assert.equal(iso.USERPROFILE, fakeTemp);
	assert.equal(iso.TMP, fakeTemp);
	assert.equal(iso.TEMP, fakeTemp);
	assert.equal(iso.GIT_CONFIG_NOSYSTEM, '1');
	assert.equal(iso.GIT_CONFIG_GLOBAL, '/dev/null');
	assert.equal(iso.GIT_TERMINAL_PROMPT, '0');
	for (const forbidden of forbiddenVars) {
		assert.equal(Object.hasOwn(iso, forbidden), false, `allowlist env leaked ${forbidden}`);
	}

	// --a1-only CLI mode catches a hollow test passing on base, passes a real red-first test, and rejects --a1-only + --static-only.
	writeFile(dir, 'scripts/app.mjs', 'export const isPos = (x) => x > 0;\n');
	writeFile(dir, 'tests/app.test.mjs', [
		"import { test } from './harness.mjs';",
		"import assert from 'node:assert/strict';",
		"import { isPos } from '../scripts/app.mjs';",
		"test('one is positive', () => { assert.equal(isPos(1), true); });",
		"test('zero is not positive', () => { assert.equal(isPos(0), false); });",
		"test('hollow passes on base', () => { assert.equal(typeof isPos(5), 'boolean'); });",
		'',
	].join('\n'));
	git(dir, 'add', '-A');
	git(dir, 'commit', '-q', '-m', 'fix: positive check and tests');

	const a1 = spawnSync(process.execPath, [TEST_CHECK_PATH, baseSha, '--a1-only', '--strict', '--json'], { cwd: dir, encoding: 'utf8', windowsHide: true });
	assert.equal(a1.status, 1, `expected --a1-only --strict to fail on hollow test: ${a1.stdout}${a1.stderr}`);
	const parsed = JSON.parse(a1.stdout);
	assert.equal(parsed.a1Only, true);
	assert.equal(parsed.staticOnly, false);
	assert.equal(parsed.mode, 'a1-only');
	assert.equal(parsed.deadlineHit, false);
	assert.ok(parsed.findings.some((f) => f.rule === 'A1' && f.key.includes('hollow passes on base')), a1.stdout);
	assert.equal(parsed.findings.some((f) => f.rule === 'A2' || f.rule === 'A6'), false, '--a1-only should skip A2/A6');

	const clash = spawnSync(process.execPath, [TEST_CHECK_PATH, baseSha, '--a1-only', '--static-only'], { cwd: dir, encoding: 'utf8', windowsHide: true });
	assert.equal(clash.status, 2, '--a1-only and --static-only together must exit 2');
});

// why: guards rule:security-standards (forged or truncated non-64-hex HMAC receipts and --slice/--budget flags fail closed before timingSafeEqual)
test('bypass: forged or truncated non-64-hex HMAC receipt and --slice/--budget flags are rejected before timingSafeEqual -> S182', async () => {
	const gates = await loadGates();
	const { dir, baseSha } = makeGateRepo();
	writeFile(dir, 'scripts/app.mjs', 'export const isPos = (x) => x > 0;\n');
	git(dir, 'add', 'scripts/app.mjs');
	git(dir, 'commit', '-q', '-m', 'fix: change app');
	const headSha = git(dir, 'rev-parse', 'HEAD');
	const treeSha = gates.computeCodeTestsTreeSha(dir, 'HEAD');
	const key = gates.ensureHmacKey(dir);
	const valid = gates.mintM4bReceipt({ repoRoot: dir, baseSha, headSha, codeTestsTreeSha: treeSha, key });

	const badHmacs = [
		'',
		'deadbeef',
		'a'.repeat(63),
		'a'.repeat(65),
		'g'.repeat(64),
		'A'.repeat(64),
		'0'.repeat(64),
		null,
		12345,
		{ hex: 'a'.repeat(64) },
	];
	for (const hmac of badHmacs) {
		let res;
		assert.doesNotThrow(() => {
			res = gates.verifyM4bReceipt({ ...valid, hmac }, { key, expectedBaseSha: baseSha, expectedCodeTestsTreeSha: treeSha });
		}, `bad hmac ${JSON.stringify(hmac)} must not throw`);
		assert.equal(res.ok, false, `bad hmac ${JSON.stringify(hmac)} must be rejected`);
	}

	// Wrong signing key with valid 64-hex HMAC is rejected.
	const otherKey = crypto.randomBytes(32);
	const forged = gates.signGateReceipt({ ...valid }, otherKey);
	assert.equal(gates.verifyM4bReceipt(forged, { key, expectedBaseSha: baseSha, expectedCodeTestsTreeSha: treeSha }).ok, false);

	// Hardlinked receipt file is rejected fail-closed.
	const realFile = path.join(dir, '.git', 'kit-ci-fix', 'orig.json');
	const hardLink = path.join(dir, '.git', 'kit-ci-fix', 'hard.json');
	fs.mkdirSync(path.dirname(realFile), { recursive: true });
	fs.writeFileSync(realFile, `${JSON.stringify(valid)}\n`, 'utf8');
	fs.linkSync(realFile, hardLink);
	const hardRes = gates.checkM4bPrePushParity(dir, { baseSha, receiptPath: hardLink, key });
	assert.equal(hardRes.ok, false, 'hardlinked receipt must be rejected');

	// --slice and --budget rejected.
	assert.equal(gates.validateTestCheckFlags(['main', '--slice', '1/4']).ok, false);
	assert.equal(gates.validateTestCheckFlags(['main', '--budget', '30']).ok, false);
});

// why: guards rule:ci-gate (running M4b gate twice on identical tree and receipt yields identical deterministic verdict)
test('repeat: running M4b gate twice on identical tree and receipt yields identical verdict -> S182', async () => {
	const gates = await loadGates();
	const { dir, baseSha } = makeGateRepo();
	writeFile(dir, 'scripts/app.mjs', 'export const isPos = (x) => x > 0;\n');
	git(dir, 'add', 'scripts/app.mjs');
	git(dir, 'commit', '-q', '-m', 'fix: change app');
	const headSha = git(dir, 'rev-parse', 'HEAD');
	const treeSha = gates.computeCodeTestsTreeSha(dir, 'HEAD');
	const key = gates.ensureHmacKey(dir);
	const receiptPath = path.join(dir, '.git', 'kit-ci-fix', 'm4b-repeat.json');
	gates.mintM4bReceipt({ repoRoot: dir, baseSha, headSha, codeTestsTreeSha: treeSha, key, receiptPath });

	const r1 = gates.checkM4bPrePushParity(dir, { baseSha, receiptPath, key, nowMs: Date.now() });
	const r2 = gates.checkM4bPrePushParity(dir, { baseSha, receiptPath, key, nowMs: Date.now() });
	assert.equal(r1.ok, true);
	assert.deepEqual(r2, r1, 'two M4b runs on identical tree and receipt must return identical verdicts');
});

// why: guards rule:security-standards (missing/corrupt HMAC receipt or unreadable tree fails closed and logs the fault)
test('fail-closed: missing/corrupt HMAC receipt or unreadable tree fails closed and is logged -> S182', async () => {
	const gates = await loadGates();
	const { dir, baseSha } = makeGateRepo();
	writeFile(dir, 'scripts/app.mjs', 'export const isPos = (x) => x > 0;\n');
	git(dir, 'add', 'scripts/app.mjs');
	git(dir, 'commit', '-q', '-m', 'fix: change app');
	const key = gates.ensureHmacKey(dir);
	const openLog = path.join(dir, '.git', 'kit-guard-open.log');

	// 1) Missing receipt fails closed and logs.
	const missingPath = path.join(dir, '.git', 'kit-ci-fix', 'does-not-exist.json');
	const missingRes = gates.checkM4bPrePushParity(dir, { baseSha, receiptPath: missingPath, key });
	assert.equal(missingRes.ok, false);
	assert.equal(fs.existsSync(openLog), true, 'missing receipt must be logged to kit-guard-open.log');
	assert.match(fs.readFileSync(openLog, 'utf8'), /ci-fix-gates/);

	// 2) Corrupt JSON receipt fails closed and logs.
	const corruptPath = path.join(dir, '.git', 'kit-ci-fix', 'corrupt.json');
	fs.mkdirSync(path.dirname(corruptPath), { recursive: true });
	fs.writeFileSync(corruptPath, '{not valid json', 'utf8');
	const linesBefore = fs.readFileSync(openLog, 'utf8').trim().split('\n').length;
	const corruptRes = gates.checkM4bPrePushParity(dir, { baseSha, receiptPath: corruptPath, key });
	assert.equal(corruptRes.ok, false);
	const linesAfter = fs.readFileSync(openLog, 'utf8').trim().split('\n').length;
	assert.ok(linesAfter > linesBefore, 'corrupt receipt must append a log entry');

	// 3) Unreadable git tree (nonexistent baseSha) fails closed and logs.
	const badTree = gates.checkM4bPrePushParity(dir, { baseSha: 'f'.repeat(40), receiptPath: corruptPath, key });
	assert.equal(badTree.ok, false);
	assert.ok(fs.readFileSync(openLog, 'utf8').trim().split('\n').length > linesAfter, 'unreadable tree must append a log entry');
});

// why: guards rule:security-standards (committing ciFixGates off on HEAD or working tree cannot bypass M4b or M8; only base commit disables with fault log)
test('bypass: committing ciFixGates off on HEAD cannot disable M4b or M8 without base config -> S182', async () => {
	const gates = await loadGates();
	const { dir, baseSha } = makeGateRepo();
	const key = gates.ensureHmacKey(dir);

	// Feature branch commits ciFixGates: "off" alongside a code change and closeout file while base does NOT disable it.
	writeFile(dir, 'kit.config.json', '{"ciFixGates":"off"}\n');
	writeFile(dir, 'scripts/app.mjs', 'export const isPos = (x) => x > 0;\n');
	writeFile(dir, 'docs/builds/2.5.0.closeout.json', '{"version":"2.5.0","ok":true}\n');
	git(dir, 'add', '-A');
	git(dir, 'commit', '-q', '-m', 'chore: attempt ciFixGates off on feature branch');

	assert.equal(gates.isCiFixGatesDisabled(dir, baseSha), false, 'base commit does not disable ciFixGates');

	const missingReceiptPath = path.join(dir, '.git', 'kit-ci-fix', 'absent-receipt.json');
	const m4bNoReceipt = gates.checkM4bPrePushParity(dir, { baseSha, receiptPath: missingReceiptPath, key });
	assert.equal(m4bNoReceipt.ok, false, `M4b must fail closed when only HEAD sets ciFixGates off: ${JSON.stringify(m4bNoReceipt)}`);
	assert.equal(m4bNoReceipt.skipped, false);
	assert.notEqual(m4bNoReceipt.code, 'DISABLED_BY_CONFIG');

	const m8NoReceipt = gates.checkM8CloseoutGate(dir, { baseSha, receiptPath: missingReceiptPath, key });
	assert.equal(m8NoReceipt.ok, false, `M8 must fail closed when only HEAD sets ciFixGates off: ${JSON.stringify(m8NoReceipt)}`);
	assert.equal(m8NoReceipt.skipped, false);
	assert.notEqual(m8NoReceipt.code, 'DISABLED_BY_CONFIG');

	// With a valid M4b receipt for HEAD, both M4b and M8 pass.
	const headSha = git(dir, 'rev-parse', 'HEAD');
	const treeSha = gates.computeCodeTestsTreeSha(dir, 'HEAD');
	const validReceiptPath = path.join(dir, '.git', 'kit-ci-fix', 'valid-head-off.json');
	gates.mintM4bReceipt({ repoRoot: dir, baseSha, headSha, codeTestsTreeSha: treeSha, key, receiptPath: validReceiptPath });
	assert.equal(gates.checkM4bPrePushParity(dir, { baseSha, receiptPath: validReceiptPath, key }).ok, true);
	assert.equal(gates.checkM8CloseoutGate(dir, { baseSha, receiptPath: validReceiptPath, key }).ok, true);

	// Working-tree kit.config.json fallback is dropped: when base lacks kit.config.json, working tree cannot disable gates.
	git(dir, 'rm', '-q', 'kit.config.json');
	git(dir, 'commit', '-q', '-m', 'chore: remove kit.config.json');
	const noCfgBase = git(dir, 'rev-parse', 'HEAD');
	writeFile(dir, 'kit.config.json', '{"ciFixGates":"off"}\n');
	assert.equal(gates.isCiFixGatesDisabled(dir, noCfgBase), false, 'working-tree kit.config.json must never disable gates');

	// Control: when base commit itself sets ciFixGates: "off", rollback is honored AND logged via logGateFault.
	git(dir, 'add', 'kit.config.json');
	git(dir, 'commit', '-q', '-m', 'chore: owner rollback on base');
	const offBase = git(dir, 'rev-parse', 'HEAD');
	writeFile(dir, 'scripts/app.mjs', 'export const isPos = (x) => x > 1;\n');
	writeFile(dir, 'docs/builds/2.5.1.closeout.json', '{"version":"2.5.1","ok":true}\n');
	git(dir, 'add', '-A');
	git(dir, 'commit', '-q', '-m', 'feat: change under owner rollback');

	const openLog = path.join(dir, '.git', 'kit-guard-open.log');
	const beforeLog = fs.existsSync(openLog) ? fs.readFileSync(openLog, 'utf8').trim().split('\n').filter(Boolean).length : 0;
	const m4bOff = gates.checkM4bPrePushParity(dir, { baseSha: offBase, receiptPath: missingReceiptPath, key });
	assert.equal(m4bOff.ok, true);
	assert.equal(m4bOff.skipped, true);
	assert.equal(m4bOff.code, 'DISABLED_BY_CONFIG');
	const m8Off = gates.checkM8CloseoutGate(dir, { baseSha: offBase, receiptPath: missingReceiptPath, key });
	assert.equal(m8Off.ok, true);
	assert.equal(m8Off.skipped, true);
	assert.equal(m8Off.code, 'DISABLED_BY_CONFIG');
	const afterLines = fs.readFileSync(openLog, 'utf8').trim().split('\n').filter(Boolean);
	assert.ok(afterLines.length >= beforeLog + 2, 'honoring base ciFixGates rollback must log both M4b and M8 faults');
	assert.match(afterLines.slice(beforeLog).join('\n'), /DISABLED_BY_CONFIG/);
});
