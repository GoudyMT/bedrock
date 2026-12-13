// Tests for the mutation check (scripts/mutation-check.mjs, E29): it flips conditions in the code a coverage map
// ties to tests, runs only those tests on a throwaway copy, and names every flip no test catches.
import { test } from './harness.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import kitTemp from '../project/.claude/kit-temp.cjs';

kitTemp.sessionRoot();
const RUNNER = path.resolve('scripts/test-run.mjs');
const CHECK = path.resolve('scripts/mutation-check.mjs');
const HARNESS = JSON.stringify(pathToFileURL(path.resolve('tests/harness.mjs')).href);
const sh = (cwd, ...a) => {
	const r = spawnSync('git', a, { cwd, encoding: 'utf8' });
	if (r.status !== 0) throw new Error(`git ${a.join(' ')}: ${r.stderr}`);
	return r.stdout.trim();
};

// A repo whose test pins isPos both ways, but only checks that isBig answers a boolean: a flip in isBig survives.
function repo() {
	const dir = kitTemp.makeTemp('mutrepo-');
	fs.mkdirSync(path.join(dir, 'src'));
	fs.mkdirSync(path.join(dir, 'tests'));
	const src = [
		'exports.isPos = (x) => x > 0;',
		'exports.isBig = (x) => x > 10;',
		'',
	].join('\n');
	fs.writeFileSync(path.join(dir, 'src', 'a.cjs'), src);
	fs.writeFileSync(path.join(dir, 'tests', 'a.test.mjs'), [
		`import { test } from ${HARNESS};`,
		"import assert from 'node:assert/strict';",
		"import { createRequire } from 'node:module';",
		"const a = createRequire(import.meta.url)('../src/a.cjs');",
		"test('pos', () => { assert.equal(a.isPos(1), true); assert.equal(a.isPos(-1), false); });",
		"test('big', () => { assert.equal(typeof a.isBig(100), 'boolean'); });",
		'',
	].join('\n'));
	sh(dir, 'init', '-q', '-b', 'main');
	sh(dir, 'add', '.');
	sh(dir, '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-qm', 'fixture');
	const r = spawnSync(process.execPath, [RUNNER, '--map', '--shards', '1', path.join(dir, 'tests', 'a.test.mjs')], { cwd: dir, encoding: 'utf8' });
	assert.equal(r.status, 0, r.stdout + r.stderr);
	return { dir, src };
}
const check = (cwd, args = []) => spawnSync(process.execPath, [CHECK, ...args], { cwd, encoding: 'utf8' });

// why: catches a break at scripts/mutation-check.mjs:144 that no other test catches
test('the mutation check names a flip no test catches, passes one a test catches, and leaves the code as it was', () => {
	const { dir, src } = repo();
	const r = check(dir, ['src/a.cjs']);
	assert.equal(r.status, 1, r.stdout + r.stderr);
	assert.match(r.stdout, /SURVIVED src\/a\.cjs:2 > to <=: exports\.isBig = \(x\) => x <= 10;[^\n]*\(tests: tests\/a\.test\.mjs::big\)/);
	assert.doesNotMatch(r.stdout, /SURVIVED src\/a\.cjs:1/);
	assert.match(r.stdout, /caught src\/a\.cjs:1 /);
	assert.match(r.stdout, /mutation check: 2 flips, 1 caught, 1 survived/);
	assert.equal(fs.readFileSync(path.join(dir, 'src', 'a.cjs'), 'utf8'), src, 'the repo is never changed');
	assert.equal(sh(dir, 'status', '--porcelain'), '?? tests/.map.json', 'nothing but the map is new');
	assert.equal(sh(dir, 'worktree', 'list').split('\n').length, 1, 'its throwaway copy is gone');
	// A check outside the tests (a guard's proof script) catches what the tests miss.
	const also = check(dir, ['src/a.cjs', '--also', `node -e "process.exit(require('fs').readFileSync('src/a.cjs','utf8').includes('x <= 10') ? 1 : 0)"`]);
	assert.equal(also.status, 0, also.stdout + also.stderr);
	assert.match(also.stdout, /2 flips, 2 caught, 0 survived/);
	// The copy is a clone of its own: what runs in it reaches none of the repo's config, refs or hooks (the 1.23.0
	// sweep: a worktree shares them).
	// K193: an outside check that fails with no flip made would catch every flip, so it is run once on the clean copy
	// first, and a failure there stops the run, named, before any flip counts.
	const noisy = check(dir, ['src/a.cjs', '--also', 'exit 1']);
	assert.equal(noisy.status, 2, noisy.stdout + noisy.stderr);
	assert.match(noisy.stderr, /--also "exit 1" fails with no flip made/);
	assert.doesNotMatch(noisy.stdout, /caught src/);
	const reach = check(dir, ['src/a.cjs', '--also', `git config kit.probe reached && git branch -f probe-reached && node -e "process.exit(require('fs').readFileSync('src/a.cjs','utf8').includes('x <= 10') ? 1 : 0)"`]);
	assert.equal(reach.status, 0, reach.stdout + reach.stderr);
	assert.equal(spawnSync('git', ['-C', dir, 'config', 'kit.probe'], { encoding: 'utf8' }).stdout.trim(), '', 'the repo\'s config is untouched');
	assert.doesNotMatch(sh(dir, 'branch', '--list'), /probe-reached/, 'the repo\'s refs are untouched');
	// The 1.24.0 build: a flip that drops a test's own Claude folder must land in a throwaway, never ~/.claude. The
	// tests and the outside checks both run with one, set by the check itself.
	const seen = path.join(kitTemp.makeTemp('seen-'), 'home.txt');
	const write = `node -e "require('fs').appendFileSync(${JSON.stringify(seen).replace(/"/g, '\'')}, [process.env.KIT_CLAUDE_HOME, process.env.CLAUDE_CONFIG_DIR].join('|') + '\\n')"`;
	const { KIT_CLAUDE_HOME: _k, CLAUDE_CONFIG_DIR: _c, ...bare } = process.env;
	spawnSync(process.execPath, [CHECK, 'src/a.cjs', '--also', `${write} && node -e "process.exit(require('fs').readFileSync('src/a.cjs','utf8').includes('x <= 10') ? 1 : 0)"`], { cwd: dir, encoding: 'utf8', env: bare });
	const homes = fs.readFileSync(seen, 'utf8').trim().split('\n');
	for (const line of homes) {
		const [kit, config] = line.split('|');
		assert.ok(kit && kit === config, line);
		assert.ok(!path.resolve(kit).startsWith(path.join(os.homedir(), '.claude')), line);
	}
});

// why: guards rule:test-value
test('the mutation check refuses a map from another commit or no map, and says how to make one', () => {
	const { dir } = repo();
	fs.appendFileSync(path.join(dir, 'src', 'a.cjs'), '// later\n');
	sh(dir, '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-qam', 'later');
	const stale = check(dir, ['src/a.cjs']);
	assert.equal(stale.status, 2, stale.stdout + stale.stderr);
	assert.match(stale.stderr, /map is for .* not HEAD .*test-run\.mjs --map/);
	fs.rmSync(path.join(dir, 'tests', '.map.json'));
	const none = check(dir, ['src/a.cjs']);
	assert.equal(none.status, 2);
	assert.match(none.stderr, /no coverage map/);
});

// why: catches a cut list built on guesses (T15 Part B): to sort tests by value the check must say which tests caught
// each flip, and it must split over CI jobs without losing or repeating a flip.
test('the mutation check records which tests caught each flip, and its slices cover every flip once', () => {
	const { dir } = repo();
	const out = path.join(dir, 'flips.json');
	const r = check(dir, ['src/a.cjs', '--json', out]);
	assert.equal(r.status, 1, r.stdout + r.stderr);
	const flips = JSON.parse(fs.readFileSync(out, 'utf8')).flips;
	const at = (line) => flips.find((f) => f.file === 'src/a.cjs' && f.line === line);
	assert.deepEqual(at(1).caughtBy, ['tests/a.test.mjs::pos']);
	assert.deepEqual(at(2).caughtBy, []);
	assert.deepEqual(at(2).tests, ['tests/a.test.mjs::big']);
	const seen = [];
	for (const s of ['0/2', '1/2']) {
		const part = path.join(dir, `part-${s[0]}.json`);
		check(dir, ['src/a.cjs', '--slice', s, '--json', part]);
		seen.push(...JSON.parse(fs.readFileSync(part, 'utf8')).flips.map((f) => `${f.file}:${f.line}`));
	}
	assert.deepEqual(seen.sort(), ['src/a.cjs:1', 'src/a.cjs:2']);
});

// K131 (build 17): the test check's A2 asks only whether each test catches some flip, and re-running every test on
// every flip took part 0 of PR 52 eleven minutes. With --until-caught a test that has caught one flip runs on no
// later one, and the run ends once every test has caught one; without it every flip still runs every test it reaches.
// why: guards rule:test-value (A2's verdict per test, at a cost CI can carry)
test('with --until-caught a test that caught a flip runs on no later flip, and the run ends when all have caught one', () => {
	const { dir } = repo();
	fs.writeFileSync(path.join(dir, 'src', 'a.cjs'), ['exports.isPos = (x) => x > 0;', 'exports.isNeg = (x) => x < 0;', 'exports.isBig = (x) => x > 10;', ''].join('\n'));
	fs.writeFileSync(path.join(dir, 'tests', 'a.test.mjs'), [
		`import { test } from ${HARNESS};`, "import assert from 'node:assert/strict';", "import { createRequire } from 'node:module';",
		"const a = createRequire(import.meta.url)('../src/a.cjs');",
		"test('signs', () => { assert.equal(a.isPos(1), true); assert.equal(a.isNeg(-1), true); assert.equal(a.isPos(-1), false); assert.equal(a.isNeg(1), false); });", '',
	].join('\n'));
	sh(dir, '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-qam', 'two lines one test');
	assert.equal(spawnSync(process.execPath, [RUNNER, '--map', '--shards', '1', path.join(dir, 'tests', 'a.test.mjs')], { cwd: dir, encoding: 'utf8' }).status, 0);
	const flipsOf = (args) => { const out = path.join(dir, `f-${args.length}.json`); check(dir, ['src/a.cjs', '--json', out, ...args]); return JSON.parse(fs.readFileSync(out, 'utf8')).flips; };
	const every = flipsOf([]);
	assert.deepEqual(every.map((f) => [f.line, f.caught]), [[1, true], [2, true]]);
	const until = flipsOf(['--until-caught']);
	assert.deepEqual(until.map((f) => [f.line, f.caughtBy]), [[1, ['tests/a.test.mjs::signs']]], 'the second flip ran no test');
});

// K126 (build 17): the coverage map misses code a test reaches through a child the tracer never loads into (the
// launcher clears NODE_OPTIONS at its start), so 25 of the launcher's 37 survivors were caught by tests the map did not
// name. With --whole a flip that survives its mapped tests runs once more against every test of their files, and is a
// survivor only if those pass too.
// why: guards rule:test-value (a survivor triaged by hand that a test already catches is wasted triage)
test('with --whole a survivor of its mapped tests is run against every test of their files', () => {
	const { dir } = repo();
	const mapFile = path.join(dir, 'tests', '.map.json');
	const map = JSON.parse(fs.readFileSync(mapFile, 'utf8'));
	// The map loses pos's reach of line 1, as a child the tracer never loaded into would.
	delete map.tests['tests/a.test.mjs::pos'].lines['src/a.cjs'];
	map.tests['tests/a.test.mjs::big'].lines['src/a.cjs'] = [1, 2];
	fs.writeFileSync(mapFile, JSON.stringify(map));
	const plain = check(dir, ['src/a.cjs']);
	assert.match(plain.stdout, /SURVIVED src\/a\.cjs:1 /);
	const whole = check(dir, ['src/a.cjs', '--whole']);
	assert.match(whole.stdout, /caught src\/a\.cjs:1 [^\n]*\(by the whole file\)/);
	assert.match(whole.stdout, /SURVIVED src\/a\.cjs:2 /, 'a flip no test of the file catches still survives');
	// The build 17 sweep: the catch is credited to the test that went red, never to a whole-file key; and with
	// --until-caught a test the map does not name for any flip (pos) cannot end the run before big has had line 2.
	const out = path.join(dir, 'w.json');
	check(dir, ['src/a.cjs', '--whole', '--json', out]);
	assert.deepEqual(JSON.parse(fs.readFileSync(out, 'utf8')).flips.find((f) => f.line === 1).caughtBy, ['tests/a.test.mjs::pos']);
	const both = path.join(dir, 'b.json');
	check(dir, ['src/a.cjs', '--whole', '--until-caught', '--json', both]);
	assert.deepEqual(JSON.parse(fs.readFileSync(both, 'utf8')).flips.map((f) => [f.line, f.caught]), [[1, true], [2, false]]);
});

// The build 17 sweep: the whole-file rerun has the per-flip time limit, and a file whose whole run takes longer was
// killed and counted as catching the flip.
// why: guards rule:test-value (a survivor called caught because its file is slow)
test('with --whole a whole-file run that runs out of time catches nothing', () => {
	const { dir } = repo();
	fs.appendFileSync(path.join(dir, 'tests', 'a.test.mjs'), "test('wait', async () => { await new Promise((r) => setTimeout(r, 6000)); });\n");
	sh(dir, '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-qam', 'a slow test');
	assert.equal(spawnSync(process.execPath, [RUNNER, '--map', '--shards', '1', path.join(dir, 'tests', 'a.test.mjs')], { cwd: dir, encoding: 'utf8' }).status, 0);
	const out = path.join(dir, 't.json');
	const r = check(dir, ['src/a.cjs', '--whole', '--timeout', '3000', '--json', out]);
	assert.match(r.stdout, /SURVIVED src\/a\.cjs:2 /, r.stdout);
	const f2 = JSON.parse(fs.readFileSync(out, 'utf8')).flips.find((f) => f.line === 2);
	assert.deepEqual([f2.caught, f2.timedOut], [false, true]);
});

// why: catches a measure that costs 600 CI minutes for a one-line change, or passes green having measured nothing
// (K41, the owner 2026-11-13; the plan check's P5 and P13). Scoped to a base, only the changed lines are flipped; a
// base that is no commit stops the run; no flip in scope is said as nothing measured; --count costs no test run.
test('the mutation check scoped to a base flips only the changed lines, and says so when that is nothing', () => {
	const { dir } = repo();
	fs.writeFileSync(path.join(dir, 'src', 'a.cjs'), ['exports.isPos = (x) => x > 0;', 'exports.isBig = (x) => x > 20;', ''].join('\n'));
	sh(dir, '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-qam', 'change one line');
	const map = spawnSync(process.execPath, [RUNNER, '--map', '--shards', '1', path.join(dir, 'tests', 'a.test.mjs')], { cwd: dir, encoding: 'utf8' });
	assert.equal(map.status, 0, map.stdout + map.stderr);
	const scoped = check(dir, ['--base', 'HEAD~1']);
	assert.match(scoped.stdout, /mutation check: 1 flips, 0 caught, 1 survived/);
	assert.doesNotMatch(scoped.stdout, /a\.cjs:1 /);
	const count = check(dir, ['--base', 'HEAD~1', '--count']);
	assert.equal(count.status, 0, count.stdout + count.stderr);
	assert.match(count.stdout, /^flips: 1$/m);
	assert.doesNotMatch(count.stdout, /SURVIVED|caught/);
	for (const base of ['no-such-ref', '--output=x', 'HEAD~9']) {
		const bad = check(dir, ['--base', base]);
		assert.equal(bad.status, 2, `${base}: ${bad.stdout}${bad.stderr}`);
		assert.match(bad.stderr, /is not a commit/);
	}
	assert.equal(fs.existsSync(path.join(dir, 'x')), false, 'a base is never read as a git option');
	const none = check(dir, ['--base', 'HEAD']);
	assert.equal(none.status, 0, none.stdout + none.stderr);
	assert.match(none.stdout, /nothing measured[^\n]*HEAD/);
	assert.doesNotMatch(none.stdout, /0 flips, 0 caught/);
});

// A branch that deletes megabytes of files overflowed git's output buffer, and every scoped run said its base was
// no commit, so no new test was measured.
// why: catches a scoped run that measures nothing when the branch also deletes a large file
test('a scoped mutation run reads a branch that deletes a large file as the commits they are', () => {
	const { dir } = repo();
	fs.writeFileSync(path.join(dir, 'big.txt'), `${'x'.repeat(100)}\n`.repeat(20000));
	sh(dir, 'add', '.');
	sh(dir, '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-qm', 'a large file');
	fs.rmSync(path.join(dir, 'big.txt'));
	fs.writeFileSync(path.join(dir, 'src', 'a.cjs'), ['exports.isPos = (x) => x > 0;', 'exports.isBig = (x) => x > 20;', ''].join('\n'));
	sh(dir, 'add', '-A');
	sh(dir, '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-qm', 'drop it, change one line');
	const map = spawnSync(process.execPath, [RUNNER, '--map', '--shards', '1', path.join(dir, 'tests', 'a.test.mjs')], { cwd: dir, encoding: 'utf8' });
	assert.equal(map.status, 0, map.stdout + map.stderr);
	const scoped = check(dir, ['--base', 'HEAD~1', '--count']);
	assert.equal(scoped.status, 0, scoped.stdout + scoped.stderr);
	assert.match(scoped.stdout, /^flips: 1$/m);
	// A large file added (no deletion to leave out) needs the room in the buffer too (the fix sweep).
	fs.writeFileSync(path.join(dir, 'big.txt'), `${'y'.repeat(100)}\n`.repeat(20000));
	sh(dir, 'add', '.');
	sh(dir, '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-qm', 'a large file again');
	const again = spawnSync(process.execPath, [RUNNER, '--map', '--shards', '1', path.join(dir, 'tests', 'a.test.mjs')], { cwd: dir, encoding: 'utf8' });
	assert.equal(again.status, 0, again.stdout + again.stderr);
	const added = check(dir, ['--base', 'HEAD~2', '--count']);
	assert.equal(added.status, 0, added.stdout + added.stderr);
	assert.match(added.stdout, /^flips: 1$/m);
});

// why: catches mutation-check flip() on a line starting with a block comment (U4 skipped)
test('flip skips a line that starts with a block comment, as it skips // and * lines', async () => {
	const mod = await import(pathToFileURL(CHECK).href);
	assert.equal(typeof mod.flip, 'function');
	assert.equal(mod.flip('/* old: a === b */'), null);
	assert.equal(mod.flip('  /** note: x === y'), null);
	assert.equal(mod.flip('// a === b'), null);
	assert.equal(mod.flip('if (a === b) {').op, '=== to !==');
});

// why: catches mutation-check with an entry in docs/evals/mutation-allow.json (U4 that)
test('an entry in docs/evals/mutation-allow.json is read and allows only its own file, line, op and function', async () => {
	const mod = await import(pathToFileURL(CHECK).href);
	assert.equal(typeof mod.readAllow, 'function');
	assert.equal(typeof mod.isAllowed, 'function');
	const root = kitTemp.makeTemp('mutallow-');
	const OP = 'return x to return void x';
	const put = (dir, text) => {
		fs.mkdirSync(path.join(dir, 'docs', 'evals'), { recursive: true });
		fs.writeFileSync(path.join(dir, 'docs', 'evals', 'mutation-allow.json'), text);
	};
	put(root, JSON.stringify({ allow: [
		{ file: 'src/a.mjs', line: '\treturn 0;', in: 'create', flip: OP, why: "main's result is the exit code" },
		{ file: 'src/b.mjs', line: '\treturn 1;', flip: OP, why: 'no function named' },
	] }));
	const allow = mod.readAllow(root);
	assert.equal(allow.length, 2);
	const hit = { file: 'src/a.mjs', text: '\treturn 0;', op: OP, fn: 'create' };
	assert.equal(mod.isAllowed(allow, hit), true);
	assert.equal(mod.isAllowed(allow, { ...hit, file: 'src/c.mjs' }), false);
	assert.equal(mod.isAllowed(allow, { ...hit, text: 'return 0;' }), false);
	assert.equal(mod.isAllowed(allow, { ...hit, op: '=== to !==' }), false);
	assert.equal(mod.isAllowed(allow, { ...hit, fn: 'other' }), false);
	const free = { file: 'src/b.mjs', text: '\treturn 1;', op: OP };
	assert.equal(mod.isAllowed(allow, { ...free, fn: 'other' }), true);
	assert.equal(mod.isAllowed(allow, { ...free, fn: 'create' }), true);
	const bad = kitTemp.makeTemp('mutallow-bad-');
	put(bad, '{ not json');
	assert.throws(() => mod.readAllow(bad), /mutation-allow\.json/);
	assert.deepEqual(mod.readAllow(kitTemp.makeTemp('mutallow-none-')), []);
});

// why: catches enclosingFn with division, postfix ++, control-header parens and a nested one-line function (U4 names)
test('enclosingFn names the innermost named function around a line, through division, ++, control headers and one-line functions', async () => {
	const mod = await import(pathToFileURL(CHECK).href);
	assert.equal(typeof mod.enclosingFn, 'function');
	const at = (text) => text.split('\n').findIndex((l) => l.includes('// X')) + 1;
	const div = 'function f() {\n  const r = a / b;\n  x = c / d; // }\n  y = 1; // X\n}\n';
	assert.equal(mod.enclosingFn(div, at(div)), 'f');
	const post = 'function g() {\n  i++ / 2;\n  y = 1; // X\n}\n';
	assert.equal(mod.enclosingFn(post, at(post)), 'g');
	const ifs = 'function run() {\n  if (a) {\n    b();\n  }\n}\n';
	assert.equal(mod.enclosingFn(ifs, 3), 'run');
	const fors = 'function run() {\n  for (;;) {\n    b();\n  }\n}\n';
	assert.equal(mod.enclosingFn(fors, 3), 'run');
	const nested = 'function outer() {\n  const inner = () => { return 1; };\n  return 2;\n}\n';
	assert.equal(mod.enclosingFn(nested, 3), 'outer');
	assert.equal(mod.enclosingFn(nested, 2), 'inner');
	const top = 'const a = 1; // X\nfunction f() {\n}\n';
	assert.equal(mod.enclosingFn(top, at(top)), null);
});

// The build 14 audit (2026-11-16): a flip in the kit's home lookup skipped the two Claude-folder settings and a test
// rewrote the owner's real install record. Every run now also gets a throwaway home folder, so a code path that falls
// back to the user's home lands there too.
// why: guards the owner's rule that the kit installs into ~/.claude only from the release copy
test('a mutation run gives its tests a throwaway home folder, never the owner\'s', () => {
	const { dir } = repo();
	const seen = path.join(kitTemp.makeTemp('mut-home-'), 'home.txt');
	const t = path.join(dir, 'tests', 'a.test.mjs');
	fs.writeFileSync(t, fs.readFileSync(t, 'utf8').replace("test('pos', () => {", `test('pos', () => { require('node:fs').appendFileSync(${JSON.stringify(seen)}, require('node:os').homedir() + '\\n');`).replace("import assert from 'node:assert/strict';", "import assert from 'node:assert/strict';\nimport { createRequire as cr } from 'node:module';\nconst require = cr(import.meta.url);"));
	sh(dir, '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-qam', 'home');
	assert.equal(spawnSync(process.execPath, [RUNNER, '--map', '--shards', '1', t], { cwd: dir, encoding: 'utf8' }).status, 0);
	fs.rmSync(seen, { force: true });
	check(dir, ['src/a.cjs']);
	const homes = fs.readFileSync(seen, 'utf8').split('\n').filter(Boolean);
	assert.ok(homes.length > 0, 'the flipped runs never ran the test');
	for (const h of homes) assert.notEqual(path.resolve(h), path.resolve(os.homedir()), `a flipped run saw the real home: ${h}`);
});

// why: pin: every allow entry names a line its file still holds exactly
test('every entry of docs/evals/mutation-allow.json', async () => {
	const { fileURLToPath } = await import('node:url');
	const root = fileURLToPath(new URL('..', import.meta.url));
	const allow = JSON.parse(fs.readFileSync(path.join(root, 'docs', 'evals', 'mutation-allow.json'), 'utf8')).allow;
	assert.ok(allow.length > 0, 'the allow file holds no entry');
	for (const e of allow) {
		const lines = fs.readFileSync(path.join(root, e.file), 'utf8').split(/\r?\n/);
		assert.ok(lines.includes(e.line), `${e.file} holds no line exactly equal to: ${e.line.slice(0, 40)}`);
	}
});

// why: catches enclosingFn on a function with destructured or default parameters, an arrow with a destructured parameter and a method (U4d names)
test('enclosingFn on a function with destructured or default parameters, an arrow with a destructured parameter and a method', async () => {
	const mod = await import(pathToFileURL(CHECK).href);
	assert.equal(typeof mod.enclosingFn, 'function');
	assert.equal(mod.enclosingFn('function main() {\n\tfunction helper({ a }) {\n\t\treturn a;\n\t}\n\treturn 1;\n}\n', 3), 'helper', 'destructured parameter');
	assert.equal(mod.enclosingFn('function main() {\n\tfunction helper({ a }) {\n\t\treturn a;\n\t}\n\treturn 1;\n}\n', 5), 'main', 'after the inner function');
	assert.equal(mod.enclosingFn('function f(a = {}) {\n\treturn a;\n}\n', 2), 'f', 'default parameter');
	assert.equal(mod.enclosingFn('const g = ({ x }) => {\n\treturn x;\n};\n', 2), 'g', 'arrow with a destructured parameter');
	assert.equal(mod.enclosingFn('class K {\n\tm({ a }) {\n\t\treturn a;\n\t}\n}\n', 3), 'm', 'method with a destructured parameter');
	// Control: a plain function is named.
	assert.equal(mod.enclosingFn('function plain(a) {\n\treturn a;\n}\n', 2), 'plain');
});

// why: catches mutation-check with an allow file that has no allow array (U4c exit)
// planted: {"file":"scripts/mutation-check.mjs","was":"has no allow array","to":"has an allow array"}
test('mutation-check with an allow file that has no allow array', async () => {
	const mod = await import(pathToFileURL(CHECK).href);
	const put = (dir, text) => {
		fs.mkdirSync(path.join(dir, 'docs', 'evals'), { recursive: true });
		fs.writeFileSync(path.join(dir, 'docs', 'evals', 'mutation-allow.json'), text);
	};
	const bare = kitTemp.makeTemp('mutallow-bare-');
	put(bare, '{}');
	assert.throws(() => mod.readAllow(bare), (e) => e instanceof Error && /mutation-allow\.json has no allow array/.test(e.message));
	// Control: an empty allow array is a valid, empty list.
	const empty = kitTemp.makeTemp('mutallow-empty-');
	put(empty, '{"allow":[]}');
	assert.deepEqual(mod.readAllow(empty), []);
});

// why: catches enclosingFn on a default parameter whose value is a function with a block body, as an arrow, a function expression and over several lines (U4e names)
test('enclosingFn on a default parameter whose value is a function with a block body, as an arrow, a function expression and over several lines', async () => {
	const mod = await import(pathToFileURL(CHECK).href);
	assert.equal(typeof mod.enclosingFn, 'function');
	const arrow = 'function outer() {\n\tfunction f(cb = () => {\n\t\treturn 1;\n\t}) {\n\t\treturn cb();\n\t}\n\treturn 2;\n}\n';
	assert.equal(mod.enclosingFn(arrow, 5), 'f', 'arrow default, body of f');
	assert.equal(mod.enclosingFn(arrow, 7), 'outer', 'arrow default, after f');
	const expr = 'function outer() {\n\tfunction f(cb = function () {\n\t\treturn 1;\n\t}) {\n\t\treturn cb();\n\t}\n\treturn 2;\n}\n';
	assert.equal(mod.enclosingFn(expr, 5), 'f', 'function expression default, body of f');
	assert.equal(mod.enclosingFn(expr, 7), 'outer', 'function expression default, after f');
	const one = 'function outer() {\n\tfunction f(cb = () => { return 1; }) {\n\t\treturn cb();\n\t}\n\treturn 2;\n}\n';
	assert.equal(mod.enclosingFn(one, 3), 'f', 'one-line default, body of f');
	assert.equal(mod.enclosingFn(one, 5), 'outer', 'one-line default, after f');
	// Control: a named function expression passed as an argument is named.
	const helper = 'function outer() {\n\tarr.map(function helper(x) {\n\t\treturn x;\n\t});\n\treturn 2;\n}\n';
	assert.equal(mod.enclosingFn(helper, 3), 'helper');
	assert.equal(mod.enclosingFn(helper, 5), 'outer');
});

// why: catches mutation-check ignoring its allow file so a listed line is mutated anyway
test('mutation-check ignores its allow file so a listed line is mutated anyway', () => {
	const { dir } = repo();
	const tmp = kitTemp.makeTemp('mutallow-e2e-');
	const lines = (file) => JSON.parse(fs.readFileSync(file, 'utf8')).flips.map((f) => f.line).sort();
	// without the allow file both flips run, and the one no test catches (line 2) is a survivor
	const without = path.join(tmp, 'without.json');
	const r0 = check(dir, ['src/a.cjs', '--json', without]);
	assert.equal(r0.status, 1, `without the allow file: ${r0.stdout}${r0.stderr}`);
	assert.match(r0.stdout, /SURVIVED src\/a\.cjs:2 > to <=/, 'without the allow file the uncaught flip on line 2 is a survivor');
	assert.deepEqual(lines(without), [1, 2], 'without the allow file both flips are made');
	// the same repo with line 2 listed: line 2 is not a survivor, and line 1 is still caught
	fs.mkdirSync(path.join(dir, 'docs', 'evals'), { recursive: true });
	fs.writeFileSync(path.join(dir, 'docs', 'evals', 'mutation-allow.json'), JSON.stringify({ allow: [{ file: 'src/a.cjs', line: 'exports.isBig = (x) => x > 10;', flip: '> to <=', why: 'fixture: the test only checks a boolean' }] }));
	const withList = path.join(tmp, 'with.json');
	const r1 = check(dir, ['src/a.cjs', '--json', withList]);
	assert.equal(r1.status, 0, `with the allow file: ${r1.stdout}${r1.stderr}`);
	assert.doesNotMatch(r1.stdout, /SURVIVED/, 'with the allow file the listed line is not a survivor');
	assert.match(r1.stdout, /allowed src\/a\.cjs:2 > to <=: .*mutation-allow\.json/, 'the listed flip is reported as allowed');
	assert.match(r1.stdout, /caught src\/a\.cjs:1 /, 'the flip on line 1, which a test catches, is still caught');
	const line2 = JSON.parse(fs.readFileSync(withList, 'utf8')).flips.find((f) => f.line === 2);
	assert.equal(line2?.allowed, true, 'the record marks the listed flip allowed');
	assert.equal(line2?.caught, false, 'the listed flip is still uncaught in the record');
	// Malformed allow files: each shape is refused with its message and exit 2, and one valid entry is read after them.
	const allowFile = path.join(dir, 'docs', 'evals', 'mutation-allow.json');
	fs.mkdirSync(path.dirname(allowFile), { recursive: true });
	const entry = { file: 'src/a.cjs', line: 'exports.isBig = (x) => x > 10;', flip: '> to <=', why: 'fixture' };
	const shapes = [
		['a file that is not JSON', '{ not json', 'is not JSON'],
		['a file with no allow key', '{}', 'has no allow array'],
		['an allow value that is not an array', '{"allow":{}}', 'has no allow array'],
		['an entry with no file', JSON.stringify({ allow: [{ line: entry.line, flip: entry.flip }] }), 'allow entry 1 has no text file'],
		['an entry with no line', JSON.stringify({ allow: [{ file: entry.file, flip: entry.flip }] }), 'allow entry 1 has no text line'],
		['an entry whose line is a number', JSON.stringify({ allow: [{ ...entry, line: 10 }] }), 'allow entry 1 has no text line'],
		['an entry with no flip', JSON.stringify({ allow: [{ file: entry.file, line: entry.line }] }), 'allow entry 1 has no text flip'],
		['an entry that is null', JSON.stringify({ allow: [null] }), 'allow entry 1 has no text file'],
	];
	for (const [shape, text, message] of shapes) {
		fs.writeFileSync(allowFile, text);
		const r = check(dir, ['src/a.cjs']);
		assert.equal(r.status, 2, `${shape}: exit ${r.status}, expected 2: ${r.stdout}${r.stderr}`);
		assert.ok(r.stderr.includes(message), `${shape}: stderr names "${message}": ${r.stderr}`);
	}
	// Control: one valid entry is read, and its listed survivor is allowed, so the run exits 0
	fs.writeFileSync(allowFile, JSON.stringify({ allow: [entry] }));
	const ok = check(dir, ['src/a.cjs']);
	assert.equal(ok.status, 0, `control: a valid entry: ${ok.stdout}${ok.stderr}`);
});

// why: guards rule:test-value (an allow entry with file, line, flip and why is read, and a survivor exit names the exact fix and the next command)
test('mutation-check enforces R7 file line flip why fields and Springboard recipe on exit', async () => {
	const mod = await import(pathToFileURL(CHECK).href);
	const root = kitTemp.makeTemp('mutwhy-ok-');
	const entry = { file: 'src/a.cjs', line: 'exports.isBig = (x) => x > 10;', flip: '> to <=', why: 'the test only checks a boolean' };
	fs.mkdirSync(path.join(root, 'docs', 'evals'), { recursive: true });
	fs.writeFileSync(path.join(root, 'docs', 'evals', 'mutation-allow.json'), JSON.stringify({ allow: [entry] }));
	const allow = mod.readAllow(root);
	assert.equal(allow.length, 1);
	assert.deepEqual(allow[0], entry);
	const { dir } = repo();
	const r = check(dir, ['src/a.cjs']);
	const out = `${r.stdout}\n${r.stderr}`;
	assert.equal(r.status, 1, `survivor exit ${r.status}`);
	assert.ok(out.includes('SURVIVED src/a.cjs:2 > to <='), 'the uncaught flip is not reported as a survivor');
	assert.ok(/assert|test|planted/i.test(out) && /mutation-check\.mjs/.test(out), 'survivor output lacks a concrete fix and rerun command');
	for (const line of out.split('\n')) {
		if (!line.trim()) continue;
		assert.ok(Buffer.byteLength(line) <= 250, `a CLI diagnostic line is ${Buffer.byteLength(line)} bytes`);
	}
	assert.ok(!/bypass|override|no-verify/i.test(out), 'survivor output offers a bypass');
});

// why: guards rule:test-value (an allow entry whose why is missing, not text, or only whitespace is refused)
test('bypass: mutation-check entry missing why string is rejected by schema check', async () => {
	const mod = await import(pathToFileURL(CHECK).href);
	const put = (allow) => {
		const dir = kitTemp.makeTemp('mutwhy-bad-');
		fs.mkdirSync(path.join(dir, 'docs', 'evals'), { recursive: true });
		fs.writeFileSync(path.join(dir, 'docs', 'evals', 'mutation-allow.json'), JSON.stringify({ allow }));
		return dir;
	};
	const line = 'exports.isBig = (x) => x > 10;';
	const kept = put([{ file: 'src/a.cjs', line, flip: '> to <=', why: 'the test only checks a boolean' }]);
	assert.equal(mod.readAllow(kept)[0].why, 'the test only checks a boolean');
	const cases = [
		['missing why', { file: 'src/a.cjs', line, flip: '> to <=' }],
		['non-string why', { file: 'src/a.cjs', line, flip: '> to <=', why: 1 }],
		['empty why', { file: 'src/a.cjs', line, flip: '> to <=', why: '' }],
		['whitespace why', { file: 'src/a.cjs', line, flip: '> to <=', why: '   ' }],
	];
	for (const [label, entry] of cases) {
		assert.throws(() => mod.readAllow(put([entry])), /why/, `${label} was accepted`);
	}
});

// why: catches mutation-check CLI passing an allow entry whose why field is missing, empty, whitespace, or non-string
test('mutation-check CLI rejects allow entries missing a non-empty why string with exit 2', () => {
	const { dir } = repo();
	const allowFile = path.join(dir, 'docs', 'evals', 'mutation-allow.json');
	fs.mkdirSync(path.dirname(allowFile), { recursive: true });
	const base = { file: 'src/a.cjs', line: 'exports.isBig = (x) => x > 10;', flip: '> to <=' };
	const badCases = [
		['missing why', { ...base }],
		['empty why', { ...base, why: '' }],
		['whitespace why', { ...base, why: '   ' }],
		['non-string why', { ...base, why: 42 }],
	];
	for (const [label, entry] of badCases) {
		fs.writeFileSync(allowFile, JSON.stringify({ allow: [entry] }));
		const r = check(dir, ['src/a.cjs']);
		assert.equal(r.status, 2, `${label} must exit 2 via CLI: ${r.stdout}${r.stderr}`);
		assert.match(r.stderr, /why/i, `${label} stderr must name why: ${r.stderr}`);
	}
	// Control: a valid why string allows the listed survivor and exits 0.
	fs.writeFileSync(allowFile, JSON.stringify({ allow: [{ ...base, why: 'fixture: boolean-only check' }] }));
	const ok = check(dir, ['src/a.cjs']);
	assert.equal(ok.status, 0, `control valid why must exit 0: ${ok.stdout}${ok.stderr}`);
});

// why: guards rule:test-value (Intake #27 U0a: a flip counts as caught only on an assertion, runs target-first and is bounded)
test('U4 mutation-check --assert-only counts only ERR_ASSERTION kills, --target-first orders and skips infrastructure, and --max-flips bounds the run', async (t) => {
	assert.match(fs.readFileSync(path.resolve('scripts/mutation-check.mjs'), 'utf8'), /--assert-only/);
	// A repo with a line a test pins on an assertion (isPos) and a line whose flip only crashes its test (mk returns void).
	const crashRepo = () => {
		const dir = kitTemp.makeTemp('mutrepo-u4-');
		fs.mkdirSync(path.join(dir, 'src'));
		fs.mkdirSync(path.join(dir, 'tests'));
		fs.writeFileSync(path.join(dir, 'src', 'c.cjs'), ['exports.isPos = (x) => x > 0;', 'exports.mk = (x) => { return { n: x }; };', ''].join('\n'));
		fs.writeFileSync(path.join(dir, 'tests', 'c.test.mjs'), [
			`import { test } from ${HARNESS};`,
			"import assert from 'node:assert/strict';",
			"import { createRequire } from 'node:module';",
			"const c = createRequire(import.meta.url)('../src/c.cjs');",
			"test('pos', () => { assert.equal(c.isPos(1), true); assert.equal(c.isPos(-1), false); });",
			"test('mk', () => { const n = c.mk(3).n; assert.ok(n !== null); });",
			'',
		].join('\n'));
		sh(dir, 'init', '-q', '-b', 'main');
		sh(dir, 'add', '.');
		sh(dir, '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-qm', 'fixture');
		const r = spawnSync(process.execPath, [RUNNER, '--map', '--shards', '1', path.join(dir, 'tests', 'c.test.mjs')], { cwd: dir, encoding: 'utf8' });
		assert.equal(r.status, 0, r.stdout + r.stderr);
		return dir;
	};
	// A repo with twelve flippable lines, every one reached by one test.
	const wideRepo = () => {
		const dir = kitTemp.makeTemp('mutrepo-u4w-');
		fs.mkdirSync(path.join(dir, 'src'));
		fs.mkdirSync(path.join(dir, 'tests'));
		fs.writeFileSync(path.join(dir, 'src', 'w.cjs'), Array.from({ length: 12 }, (_, i) => `exports.f${i} = (x) => x > ${i};`).join('\n') + '\n');
		fs.writeFileSync(path.join(dir, 'tests', 'w.test.mjs'), [
			`import { test } from ${HARNESS};`,
			"import assert from 'node:assert/strict';",
			"import { createRequire } from 'node:module';",
			"const w = createRequire(import.meta.url)('../src/w.cjs');",
			`test('all', () => { for (let i = 0; i < 12; i++) assert.equal(w['f' + i](i + 1), true); });`,
			'',
		].join('\n'));
		sh(dir, 'init', '-q', '-b', 'main');
		sh(dir, 'add', '.');
		sh(dir, '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-qm', 'fixture');
		const r = spawnSync(process.execPath, [RUNNER, '--map', '--shards', '1', path.join(dir, 'tests', 'w.test.mjs')], { cwd: dir, encoding: 'utf8' });
		assert.equal(r.status, 0, r.stdout + r.stderr);
		return dir;
	};

	// why: catches ADV-3: a flip whose test only crashes (a TypeError, not an assertion) counted as caught, a false pass on a hollow test
	await t.test('--assert-only names a crash-only flip a survivor and still counts an assertion kill', () => {
		const dir = crashRepo();
		const legacy = check(dir, ['src/c.cjs']);
		assert.match(legacy.stdout, /caught src\/c\.cjs:2 /, `control: the legacy mode counts the crash as caught: ${legacy.stdout}${legacy.stderr}`);
		const strict = check(dir, ['src/c.cjs', '--assert-only']);
		assert.equal(strict.status, 1, `a crash-only flip survives under --assert-only: ${strict.stdout}${strict.stderr}`);
		assert.match(strict.stdout, /SURVIVED src\/c\.cjs:2 return x to return void x/, strict.stdout);
		assert.match(strict.stdout, /caught src\/c\.cjs:1 /, 'an assertion kill is still caught');
		assert.match(strict.stdout, /mutation check: 2 flips, 1 caught, 1 survived/);
	});

	// why: catches runTests reading a non-zero exit as a kill when asked for assertion kills only (the code!==0 gap at mutation-check.mjs:229)
	await t.test('runTests with { assertOnly: true } reads a TypeError as no catch and an assertion as a catch', async () => {
		const m = await import(pathToFileURL(CHECK).href);
		const dir = kitTemp.makeTemp('mut-runtests-u4-');
		fs.mkdirSync(path.join(dir, 'tests'));
		fs.writeFileSync(path.join(dir, 'tests', 'r.test.mjs'), [
			`import { test } from ${HARNESS};`,
			"import assert from 'node:assert/strict';",
			"test('crash', () => { const o = undefined; return o.size > 0; });",
			"test('assert', () => { assert.equal(1, 2); });",
			'',
		].join('\n'));
		const home = { KIT_CLAUDE_HOME: kitTemp.makeTemp('mut-home-u4-') };
		const crash = await m.runTests(dir, ['tests/r.test.mjs::crash'], 60000, home, undefined, { assertOnly: true });
		assert.equal(crash.caught, false, 'a crash is no assertion kill');
		const legacy = await m.runTests(dir, ['tests/r.test.mjs::crash'], 60000, home);
		assert.equal(legacy.caught, true, 'control: without assertOnly the crash still counts');
		const kill = await m.runTests(dir, ['tests/r.test.mjs::assert'], 60000, home, undefined, { assertOnly: true });
		assert.equal(kill.caught, true, 'an assertion failure is a kill');
		assert.deepEqual(kill.caughtBy, ['tests/r.test.mjs::assert']);
	});

	// why: catches a target-first order that runs unrelated suites first (B3-09 wasted 12 runs) or flips kit-temp/safe-spawn reached by every test
	await t.test('targetFirst puts the tests named after the source first and skips kit-temp and safe-spawn', async () => {
		const m = await import(pathToFileURL(CHECK).href);
		assert.equal(typeof m.targetFirst, 'function', 'mutation-check.mjs exports targetFirst');
		const keys = ['tests/zeta.test.mjs::z', 'tests/plan-check.test.mjs::p', 'tests/alpha.test.mjs::a', 'tests/plan-check.test.mjs::q'];
		assert.deepEqual(m.targetFirst('user/kit-tools/plan-check.mjs', keys), ['tests/plan-check.test.mjs::p', 'tests/plan-check.test.mjs::q', 'tests/zeta.test.mjs::z', 'tests/alpha.test.mjs::a'], 'the direct suite first, the rest in their given order');
		assert.deepEqual(m.targetFirst('project/.claude/kit-temp.cjs', keys), [], 'kit-temp is infrastructure: no flip of it is run');
		assert.deepEqual(m.targetFirst('user/kit-tools/safe-spawn.cjs', keys), [], 'safe-spawn is infrastructure: no flip of it is run');
	});

	// why: catches an unbounded run (B3-03: 171 flips at 15 s each, 44 minutes) and a bound that takes a bad value
	await t.test('--max-flips caps the flips, --target-first defaults the cap to 8, and a bad cap is a usage error', () => {
		const dir = wideRepo();
		assert.match(check(dir, ['src/w.cjs', '--count']).stdout, /^flips: 12$/m, 'control: twelve flips unbounded');
		assert.match(check(dir, ['src/w.cjs', '--count', '--max-flips', '5']).stdout, /^flips: 5$/m);
		assert.match(check(dir, ['src/w.cjs', '--count', '--target-first']).stdout, /^flips: 8$/m, '--target-first bounds the run at 8 by default');
		for (const bad of ['0', '-1', 'x', '2.5']) {
			const r = check(dir, ['src/w.cjs', '--count', '--max-flips', bad]);
			assert.equal(r.status, 2, `--max-flips ${bad} must be a usage error: ${r.stdout}${r.stderr}`);
			assert.match(r.stderr, /--max-flips/);
		}
		const run = check(dir, ['src/w.cjs', '--max-flips', '2', '--assert-only']);
		assert.match(run.stdout, /mutation check: 2 flips, 2 caught, 0 survived/, run.stdout + run.stderr);
		assert.match(run.stdout, /capped at 2 of 12/, `capped summary missing total: ${run.stdout}`);
		const tf = check(dir, ['src/w.cjs', '--target-first', '--assert-only']);
		assert.match(tf.stdout, /capped at 8 of 12/, `target-first cap summary missing total: ${tf.stdout}`);
		const fullRun = check(dir, ['src/w.cjs', '--max-flips', '20', '--assert-only']);
		assert.doesNotMatch(fullRun.stdout, /capped at/, `uncapped run claimed a cap: ${fullRun.stdout}`);
	});
}); // U4
