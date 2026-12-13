// Intake #1 Row 2 (v2.1.0 U4): scripts/diff-residue.mjs is the diagnostic-only DRA-SubHunk report. It splits the
// production lines a branch added (base...HEAD) into sub-hunks, reverts each one alone in a scratch clone, skips a revert
// that no longer parses (vm.Script), runs the map's tests that reach it, and names the sub-hunks whose tests all still pass:
// code the branch added that no test needs. It never reverts anything in the repo and never fails the run (the dropped
// blind auto-prune reverted a needed path-guard line). The CI wiring is pinned here too.
import { test } from './harness.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import kitTemp from '../project/.claude/kit-temp.cjs';

kitTemp.sessionRoot();
const TOOL = path.resolve('scripts/diff-residue.mjs');
const HARNESS = JSON.stringify(pathToFileURL(path.resolve('tests/harness.mjs')).href);
const sh = (cwd, ...a) => {
	const r = spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'commit.gpgsign=false', ...a], { cwd, encoding: 'utf8' });
	if (r.status !== 0) throw new Error(`git ${a.join(' ')}: ${r.stderr}`);
	return r.stdout.trim();
};
const put = (dir, files) => {
	for (const [rel, text] of Object.entries(files)) {
		fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
		fs.writeFileSync(path.join(dir, rel), text);
	}
};

// A branch that adds one needed sub-hunk (isNeg, which a test pins), one unneeded sub-hunk (unused, which no test needs),
// and a wrap in b.cjs whose two added lines each fail to parse when reverted alone.
function residueRepo() {
	const dir = kitTemp.makeTemp('diff-residue-');
	sh(dir, 'init', '-q', '-b', 'main');
	fs.writeFileSync(path.join(dir, '.gitignore'), 'tests/.map.json\n');
	put(dir, {
		'src/a.cjs': 'exports.isPos = (x) => x > 0;\n// keep\n',
		'src/b.cjs': 'exports.f = () => {\n\treturn 1;\n};\n',
	});
	sh(dir, 'add', '-A');
	sh(dir, 'commit', '-qm', 'base');
	const base = sh(dir, 'rev-parse', 'HEAD');
	put(dir, {
		'src/a.cjs': 'exports.isPos = (x) => x > 0;\nexports.isNeg = (x) => x < 0;\n// keep\nexports.unused = () => 42;\n',
		'src/b.cjs': 'exports.f = () => {\n\tif (true) {\n\treturn 1;\n\t}\n};\n',
		'tests/a.test.mjs': [
			`import { test } from ${HARNESS};`,
			"import assert from 'node:assert/strict';",
			"import { createRequire } from 'node:module';",
			"const a = createRequire(import.meta.url)('../src/a.cjs');",
			"const b = createRequire(import.meta.url)('../src/b.cjs');",
			"test('neg', () => { assert.equal(a.isNeg(-1), true); assert.equal(a.isPos(1), true); });",
			"test('f', () => { assert.equal(b.f(), 1); });",
			'',
		].join('\n'),
	});
	sh(dir, 'add', '-A');
	sh(dir, 'commit', '-qm', 'head');
	const head = sh(dir, 'rev-parse', 'HEAD');
	fs.writeFileSync(path.join(dir, 'tests', '.map.json'), JSON.stringify({ sha: head, tests: {
		'tests/a.test.mjs::neg': { ms: 5, lines: { 'src/a.cjs': [1, 2, 4] } },
		'tests/a.test.mjs::f': { ms: 5, lines: { 'src/b.cjs': [1, 2, 3, 4] } },
	} }));
	return { dir, base, head };
}
const residue = (dir, args) => spawnSync(process.execPath, [TOOL, ...args], { cwd: dir, encoding: 'utf8' });

// why: guards rule:test-value (Intake #1 Row 2: DRA-SubHunk names unneeded added code with 0 auto-revert)
test('U4 diff-residue names an added sub-hunk no test needs, keeps a needed one, skips a revert that cannot parse, and changes nothing', async (t) => {
	assert.equal(fs.existsSync(path.resolve('scripts/diff-residue.mjs')), true, 'scripts/diff-residue.mjs exists');
	// why: catches sub-hunk splitting that merges two separate added runs into one, so a needed line hides an unneeded one
	await t.test('subHunks splits the added lines of a -U0 diff into contiguous HEAD-side runs per file', async () => {
		assert.ok(fs.existsSync(TOOL), 'scripts/diff-residue.mjs is not built yet');
		const m = await import(pathToFileURL(TOOL).href);
		assert.equal(typeof m.subHunks, 'function', 'diff-residue.mjs exports subHunks');
		const diff = [
			'diff --git a/src/a.cjs b/src/a.cjs',
			'--- a/src/a.cjs',
			'+++ b/src/a.cjs',
			'@@ -1,0 +2 @@',
			'+exports.isNeg = (x) => x < 0;',
			'@@ -2,0 +4,2 @@',
			'+exports.unused = () => 42;',
			'+exports.more = 1;',
			'diff --git a/src/c.cjs b/src/c.cjs',
			'--- /dev/null',
			'+++ b/src/c.cjs',
			'@@ -0,0 +1 @@',
			'+exports.c = 1;',
			'',
		].join('\n');
		assert.deepEqual(m.subHunks(diff), [
			{ file: 'src/a.cjs', start: 2, end: 2 },
			{ file: 'src/a.cjs', start: 4, end: 5 },
			{ file: 'src/c.cjs', start: 1, end: 1 },
		]);
	});

	// why: catches a residue report that names needed code, misses unneeded code, or reverts the repo or fails the run
	await t.test('the report names only the unneeded sub-hunk, skips unparsable reverts, exits 0 and leaves the repo as it was', () => {
		assert.ok(fs.existsSync(TOOL), 'scripts/diff-residue.mjs is not built yet');
		const { dir, base } = residueRepo();
		const before = { a: fs.readFileSync(path.join(dir, 'src', 'a.cjs'), 'utf8'), b: fs.readFileSync(path.join(dir, 'src', 'b.cjs'), 'utf8') };
		const r = residue(dir, ['--base', base]);
		assert.equal(r.status, 0, `advisory only: ${r.stdout}${r.stderr}`);
		assert.match(r.stdout, /^residue: src\/a\.cjs:4\b/m, `the unused export is residue: ${r.stdout}`);
		assert.doesNotMatch(r.stdout, /^residue: src\/a\.cjs:2\b/m, 'the needed isNeg line is no residue');
		assert.doesNotMatch(r.stdout, /^residue: src\/b\.cjs/m, 'an unparsable revert is never named residue');
		assert.match(r.stdout, /^skipped: src\/b\.cjs:2\b[^\n]*syntax/m, 'the revert that cannot parse is named skipped for syntax');
		assert.equal(fs.readFileSync(path.join(dir, 'src', 'a.cjs'), 'utf8'), before.a, 'the repo is never reverted');
		assert.equal(fs.readFileSync(path.join(dir, 'src', 'b.cjs'), 'utf8'), before.b, 'the repo is never reverted');
		assert.equal(sh(dir, 'status', '--porcelain'), '', 'the working tree is clean');
	});

	// why: catches a dash base passed to git as an option, or a missing base read as a clean report
	await t.test('no --base or a dash --base is a usage error, exit 2', () => {
		assert.ok(fs.existsSync(TOOL), 'scripts/diff-residue.mjs is not built yet');
		const { dir } = residueRepo();
		assert.equal(residue(dir, []).status, 2, 'no --base');
		const evil = path.join(dir, 'injected.txt');
		const r = residue(dir, ['--base', `--output=${evil}`]);
		assert.equal(r.status, 2, 'a dash base');
		assert.equal(fs.existsSync(evil), false, 'the dash base never ran as a git option');
	});

	// why: catches diff-residue mislabeling newly added sub-hunks as residue when tests/.map.json is from base (map.sha != HEAD)
	await t.test('M-S3 when map.sha is not HEAD, added sub-hunks with no mapped test are marked unmapped instead of residue', () => {
		const { dir, base } = residueRepo();
		fs.writeFileSync(path.join(dir, 'tests', '.map.json'), JSON.stringify({
			sha: base,
			tests: { 'tests/a.test.mjs::pos': { ms: 5, lines: { 'src/a.cjs': [1] } } },
		}));
		const r = residue(dir, ['--base', base]);
		assert.equal(r.status, 0, r.stdout + r.stderr);
		assert.match(r.stdout, /^unmapped: src\/a\.cjs:2\b/m, r.stdout);
		assert.match(r.stdout, /^unmapped: src\/a\.cjs:4\b/m, r.stdout);
		assert.doesNotMatch(r.stdout, /^residue: src\/a\.cjs:[24]\b/m, `stale map mislabeled unmapped hunk as residue:\n${r.stdout}`);
		assert.match(r.stdout, /residue total: 0 of \d+ sub-hunk\(s\), 2 unmapped \(report only\)/, r.stdout);
	});
});

// why: guards rule:ci-gate (Intake #1 Rows 1 and 6: CI runs the residue report beside the flips, and it never fails the job)
test('U4 ci.yml minimal-code runs diff-residue.mjs as a report-only step', () => {
	const ci = fs.readFileSync(path.resolve('.github/workflows/ci.yml'), 'utf8');
	const at = ci.indexOf('\n  minimal-code:');
	assert.ok(at >= 0, 'ci.yml has the minimal-code job');
	const next = ci.slice(at + 1).search(/\n {2}[A-Za-z][\w-]*:\s*\n/);
	const job = next < 0 ? ci.slice(at) : ci.slice(at, at + 1 + next);
	const line = job.split('\n').find((l) => /node\s+scripts\/diff-residue\.mjs\b/.test(l));
	assert.ok(line, 'the minimal-code job runs node scripts/diff-residue.mjs');
	assert.match(line, /--base\b/, 'the residue step names its base');
	assert.ok(/\|\|\s*echo\b/.test(line) || /continue-on-error:\s*true/.test(job), 'the residue step is report only: it never fails the job');
});
