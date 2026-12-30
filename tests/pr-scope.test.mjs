// The owner's pick (2026-11-12, "Only what it touches"): a PR runs the tests its change reaches, and the whole suite
// whenever the selection cannot be trusted.
import { test } from './harness.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import kitTemp from '../project/.claude/kit-temp.cjs';
import { scope, installLane } from '../scripts/pr-scope.mjs';

kitTemp.sessionRoot();
const sh = (cwd, ...a) => spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'commit.gpgsign=false', ...a], { cwd, encoding: 'utf8' }).stdout.trim();

// why: guards the owner's rule never to lower a gate (2026-11-10): a PR that narrows its run must fall back to the whole
// suite when the narrowing has nothing sound to stand on.
test('a PR runs the reached tests only with a map for its base and no risky change; anything else runs everything', () => {
	const dir = kitTemp.makeTemp('scope-');
	sh(dir, 'init', '-q', '-b', 'main');
	fs.mkdirSync(path.join(dir, 'tests'));
	fs.mkdirSync(path.join(dir, 'scripts'));
	for (const f of ['scripts/a.mjs', 'scripts/b.mjs', 'tests/a.test.mjs']) fs.writeFileSync(path.join(dir, f), 'x\n');
	fs.writeFileSync(path.join(dir, '.gitignore'), 'tests/.map.json\n');
	sh(dir, 'add', '.');
	sh(dir, 'commit', '-qm', 'base');
	const base = sh(dir, 'rev-parse', 'HEAD');
	const change = (fn) => { sh(dir, 'checkout', '-q', base); sh(dir, 'checkout', '-q', '-B', 'pr'); fn(); sh(dir, 'add', '-A'); sh(dir, 'commit', '-qm', 'change'); return scope(dir, base); };
	const map = (sha) => fs.writeFileSync(path.join(dir, 'tests', '.map.json'), JSON.stringify({ sha, tests: {} }));
	map(base);
	assert.equal(change(() => fs.writeFileSync(path.join(dir, 'scripts', 'a.mjs'), 'y\n')).scope, 'changed');
	assert.equal(change(() => fs.rmSync(path.join(dir, 'scripts', 'b.mjs'))).scope, 'full', 'a deletion');
	assert.equal(change(() => fs.writeFileSync(path.join(dir, 'tests', 'harness.mjs'), 'h\n')).scope, 'full', 'the harness');
	assert.equal(change(() => { fs.mkdirSync(path.join(dir, '.github', 'workflows'), { recursive: true }); fs.writeFileSync(path.join(dir, '.github', 'workflows', 'ci.yml'), 'x\n'); }).scope, 'full', 'a workflow');
	// A map the PR commits would choose what the PR runs.
	assert.equal(change(() => { map(base); sh(dir, 'add', '-f', 'tests/.map.json'); }).scope, 'full', 'a committed map');
	map('0'.repeat(40));
	assert.equal(change(() => fs.writeFileSync(path.join(dir, 'scripts', 'a.mjs'), 'z\n')).scope, 'full', 'a map for another commit');
	fs.rmSync(path.join(dir, 'tests', '.map.json'));
	assert.equal(scope(dir, base).scope, 'full', 'no map');
	assert.equal(scope(dir, 'not-a-ref').scope, 'full', 'a base that is not a commit');
	// K9, the 1.27.0 sweep: every file the selection rests on, one row each, not three of ten.
	map(base);
	// The build 14 sweep: a .gitattributes in a subfolder (`*.mjs -diff`) hid that folder's changes from the selection.
	for (const f of ['scripts/test-run.mjs', 'scripts/pr-scope.mjs', 'scripts/ci-map-resolve.mjs', 'scripts/ci-install-check.mjs', 'tests/map-trace.cjs', 'package.json', 'package-lock.json', 'kit.config.json', '.gitattributes', 'scripts/.gitattributes', 'project/.claude/.gitattributes', 'project/.claude/kit-temp.cjs', 'project/.claude/guard-outward-check.cjs', 'project/.claude/guard-delete-check.cjs']) {
		// The map is written in each change: leaving the branch that committed one removes the untracked copy, and with no
		// map every row read full whatever its file (the build 14 sweep's probe).
		assert.equal(change(() => { map(base); fs.mkdirSync(path.dirname(path.join(dir, f)), { recursive: true }); fs.writeFileSync(path.join(dir, f), 'r\n'); }).scope, 'full', f);
	}
});

// why: guards the owner's rule never to lower a gate. K8, the 1.27.0 sweep: the install lane matched a list of paths,
// so a rename out of them, a name git quotes (non-ASCII) or an input outside the list skipped the install check.
test('the install check is skipped only when every changed file is one install never reads', () => {
	const dir = kitTemp.makeTemp('lane-');
	sh(dir, 'init', '-q', '-b', 'main');
	for (const f of ['user/a.md', 'tests/a.test.mjs', 'project/x.md']) { fs.mkdirSync(path.dirname(path.join(dir, f)), { recursive: true }); fs.writeFileSync(path.join(dir, f), 'x\n'); }
	sh(dir, 'add', '.');
	sh(dir, 'commit', '-qm', 'base');
	const base = sh(dir, 'rev-parse', 'HEAD');
	const lane = (fn) => { sh(dir, 'checkout', '-q', base); sh(dir, 'checkout', '-q', '-B', 'pr'); fn(); sh(dir, 'add', '-A'); sh(dir, 'commit', '-qm', 'c'); return installLane(dir, base); };
	assert.equal(lane(() => fs.writeFileSync(path.join(dir, 'tests', 'a.test.mjs'), 'y\n')), false, 'a test only');
	assert.equal(lane(() => fs.renameSync(path.join(dir, 'user', 'a.md'), path.join(dir, 'tests', 'moved.md'))), true, 'a rename out of user/');
	const name = 'project/' + String.fromCharCode(0xe9) + '.md';
	assert.equal(lane(() => fs.writeFileSync(path.join(dir, name), 'n\n')), true, 'a non-ASCII name');
	assert.equal(lane(() => fs.writeFileSync(path.join(dir, 'VERSION'), '1.0.0\n')), true, 'an input outside any list');
	assert.equal(installLane(dir, 'not-a-ref'), true, 'a base that is not a commit');
});

// why: guards rule:outward-acts (RELEASE_PATHS drive the install lane; docs/ and workflows stay install-safe)
test('docs/untagged-allowlist.json is install-safe while RELEASE_PATHS still run the install lane', () => {
	const dir = kitTemp.makeTemp('lane-allowlist-');
	sh(dir, 'init', '-q', '-b', 'main');
	fs.mkdirSync(path.join(dir, 'docs', 'builds'), { recursive: true });
	fs.mkdirSync(path.join(dir, 'scripts'), { recursive: true });
	fs.writeFileSync(path.join(dir, 'docs', 'untagged-allowlist.json'), '{}\n');
	fs.writeFileSync(path.join(dir, 'scripts', 'kit.mjs'), '// kit\n');
	fs.writeFileSync(path.join(dir, 'README.md'), '# Kit\n');
	sh(dir, 'add', '.');
	sh(dir, 'commit', '-qm', 'base');
	const base = sh(dir, 'rev-parse', 'HEAD');
	const lane = (fn) => { sh(dir, 'checkout', '-q', base); sh(dir, 'checkout', '-q', '-B', 'pr'); fn(); sh(dir, 'add', '-A'); sh(dir, 'commit', '-qm', 'c'); return installLane(dir, base); };
	assert.equal(lane(() => fs.writeFileSync(path.join(dir, 'docs', 'untagged-allowlist.json'), '{"2.3.0":{"commit":"' + 'a'.repeat(40) + '","reason":"reverted release commit"}}\n')), false, 'docs/untagged-allowlist.json is install-safe');
	assert.equal(lane(() => fs.writeFileSync(path.join(dir, 'docs', 'builds', '2.3.0.json'), '{}\n')), false, 'docs/builds/ is outside RELEASE_PATHS so install-safe');
	assert.equal(lane(() => fs.writeFileSync(path.join(dir, 'scripts', 'kit.mjs'), '// changed\n')), true, 'scripts/kit.mjs is inside RELEASE_PATHS so NOT install-safe');
	assert.equal(lane(() => fs.writeFileSync(path.join(dir, 'README.md'), '# Updated\n')), false, 'existing INSTALL_SAFE entries remain safe');
});

// why: guards rule:ci-gate - catches C5b classifying RISKY paths as TEST instead of CODE before TEST_RE runs
test('C5b classifyFile checks RISKY before TEST_RE so risky paths are always CODE', async () => {
	const mod = await import('../scripts/pr-scope.mjs');
	assert.equal(typeof mod.classifyFile, 'function', 'pr-scope.mjs must export classifyFile');
	const { classifyFile, RISKY, TEST_RE } = mod;
	for (const p of [
		'tests/harness.mjs',
		'tests/map-trace.cjs',
		'tests/.map.json',
		'tests/.gitattributes',
		'scripts/test-run.mjs',
		'scripts/pr-scope.mjs',
		'.github/workflows/ci.yml',
		'kit.config.json',
		'package.json',
		'project/.claude/kit-temp.cjs',
	]) {
		assert.equal(RISKY.test(p), true, `${p} should match RISKY`);
		assert.equal(classifyFile(p), 'CODE', `${p} must classify as CODE`);
	}
	assert.equal(TEST_RE.test('tests/example.test.mjs'), true);
	assert.equal(classifyFile('tests/example.test.mjs'), 'TEST');
	assert.equal(classifyFile('tests\\example.test.mjs'), 'TEST');
	assert.equal(classifyFile('scripts/example.mjs'), 'CODE');
});

// why: guards rule:ci-gate - catches INSTALL_SAFE refusing untagged test-harness paths or admitting unrelated production paths
test('INSTALL_SAFE allows untagged test-harness files without opening unrelated paths', async () => {
	const mod = await import('../scripts/pr-scope.mjs');
	assert.ok(mod.INSTALL_SAFE instanceof RegExp, 'pr-scope.mjs must export INSTALL_SAFE');
	const { INSTALL_SAFE } = mod;
	for (const safe of [
		'scripts/recall.mjs',
		'scripts/recall-behave.mjs',
		'scripts/recall-arms.mjs',
		'scripts/recall-score.mjs',
		'scripts/agy-ro-settings.json',
		'docs/evals/recall-questions.md',
		'docs/evals/results/recall-scores.md',
		'tests/ci-size.test.mjs',
		'docs/untagged-allowlist.json',
		'README.md',
	]) {
		assert.equal(INSTALL_SAFE.test(safe), true, `${safe} should be INSTALL_SAFE`);
	}
	for (const gated of [
		'scripts/kit.mjs',
		'scripts/recall-sub/helper.mjs',
		'scripts/agy-ro-settings.json.bak',
		'VERSION',
		'kit.config.json',
		'project/AGENTS.md',
		'user/kit-hooks/why-rule.cjs',
	]) {
		assert.equal(INSTALL_SAFE.test(gated), false, `${gated} must NOT be INSTALL_SAFE`);
	}
});

// why: guards rule:security-standards - pr-scope RISKY matches the 4 gate scripts (U0 S197)
test('pr-scope: RISKY matches the 4 gate scripts, red at base', async () => {
	const { RISKY, classifyFile } = await import('../scripts/pr-scope.mjs');
	const gates = [
		'scripts/ci-map-resolve.mjs',
		'scripts/ci-install-check.mjs',
		'project/.claude/guard-outward-check.cjs',
		'project/.claude/guard-delete-check.cjs',
	];
	for (const g of gates) {
		assert.equal(RISKY.test(g), true, `${g} must match RISKY`);
		assert.equal(classifyFile(g), 'CODE', `${g} must classify as CODE`);
	}
	assert.equal(RISKY.test('scripts/other.mjs'), false, 'unrelated scripts remain non-RISKY');
	assert.equal(RISKY.test('project/.claude/other-check.cjs'), false, 'unrelated .claude scripts remain non-RISKY');
});

// why: guards rule:ci-gate - 3-lane S/M/L classifier routes small/medium/large accurately and keeps installLane decoupled from VERSION
test('U4 classifyLane routes small, medium, and large PRs and exposes --lane CLI', async () => {
	const mod = await import('../scripts/pr-scope.mjs');
	assert.equal(typeof mod.classifyLane, 'function', 'pr-scope.mjs must export classifyLane');
	const { classifyLane } = mod;

	const dir = kitTemp.makeTemp('pr-lane-');
	sh(dir, 'init', '-q', '-b', 'main');
	fs.mkdirSync(path.join(dir, 'scripts'), { recursive: true });
	fs.mkdirSync(path.join(dir, 'docs'), { recursive: true });
	fs.mkdirSync(path.join(dir, 'tests'), { recursive: true });
	fs.writeFileSync(path.join(dir, 'VERSION'), '2.6.4\n');
	fs.writeFileSync(path.join(dir, 'docs', 'a.md'), 'hi\n');
	sh(dir, 'add', '.');
	sh(dir, 'commit', '-qm', 'base');
	const base = sh(dir, 'rev-parse', 'HEAD');

	const runLane = (fn) => {
		sh(dir, 'checkout', '-q', base);
		sh(dir, 'checkout', '-q', '-B', 'pr');
		fs.mkdirSync(path.join(dir, 'scripts'), { recursive: true });
		fs.mkdirSync(path.join(dir, 'tests'), { recursive: true });
		fn();
		sh(dir, 'add', '-A');
		sh(dir, 'commit', '-qm', 'change');
		return classifyLane(dir, base);
	};

	// Small lane: <=3 changed code files (docs/tests excluded), VERSION unchanged, 0 Tier-0 security files.
	assert.equal(runLane(() => {
		fs.writeFileSync(path.join(dir, 'scripts', 'a.mjs'), 'export const a = 1;\n');
		fs.writeFileSync(path.join(dir, 'scripts', 'b.mjs'), 'export const b = 2;\n');
		fs.writeFileSync(path.join(dir, 'tests', 'a.test.mjs'), '// test\n');
		fs.writeFileSync(path.join(dir, 'docs', 'a.md'), 'updated\n');
	}).lane, 'small');

	// Medium lane: 4-25 changed code files, VERSION unchanged, 0 Tier-0 security files.
	assert.equal(runLane(() => {
		for (let i = 0; i < 5; i++) fs.writeFileSync(path.join(dir, 'scripts', `m${i}.mjs`), `export const m = ${i};\n`);
	}).lane, 'medium');

	// Large lane: >25 changed code files.
	assert.equal(runLane(() => {
		for (let i = 0; i < 26; i++) fs.writeFileSync(path.join(dir, 'scripts', `l${i}.mjs`), `export const l = ${i};\n`);
	}).lane, 'large');

	// Large lane: VERSION bump escalates even with 1 file.
	assert.equal(runLane(() => {
		fs.writeFileSync(path.join(dir, 'VERSION'), '2.6.5\n');
	}).lane, 'large');

	// Large lane: Tier-0 security-surface file (e.g. .github/workflows/ci.yml) escalates even with 1 file.
	assert.equal(runLane(() => {
		fs.mkdirSync(path.join(dir, '.github', 'workflows'), { recursive: true });
		fs.writeFileSync(path.join(dir, '.github', 'workflows', 'ci.yml'), 'name: ci\n');
	}).lane, 'large');

	// CLI --lane outputs lane=<small|medium|large>.
	const cli = spawnSync(process.execPath, [path.resolve('scripts/pr-scope.mjs'), '--lane', base], { cwd: dir, encoding: 'utf8' });
	assert.equal(cli.status, 0, cli.stderr);
	assert.match(cli.stdout, /^lane=large\b/m);
});
