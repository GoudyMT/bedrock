// A test cannot be saved or handed back without its why (K368, U21): the edit fence refuses a tester's test file whose
// new test( lacks a why line passing test-check's whyFault (Write, Edit and MultiEdit alike, the same verdict each time),
// refuses a file it cannot parse and logs it, and handoff-gate refuses a tester RECORD that does not list each new test
// with its why. Every case runs in a temp git repo with the home and Claude folders pointed at temp dirs.
import { test } from './harness.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import kitTemp from '../project/.claude/kit-temp.cjs';

kitTemp.sessionRoot();
const FENCE = path.resolve('user/kit-hooks/edit-fence.cjs');
const GIT_ID = { GIT_AUTHOR_NAME: 'Tester', GIT_AUTHOR_EMAIL: 'tester@example.invalid', GIT_COMMITTER_NAME: 'Tester', GIT_COMMITTER_EMAIL: 'tester@example.invalid' };
const NO_WHY = 'no why line: name the real use or failure it guards';
const BAD_SHAPE = 'its why line starts with neither guards nor catches';
const GOOD_WHY = '// why: catches a saved test that names no failure it guards';
const TEST_REL = 'tests/sample.test.mjs';

function isolatedEnv(extra = {}) {
	const home = kitTemp.makeTemp('why-home-');
	const config = path.join(home, '.claude');
	return { ...process.env, HOME: home, USERPROFILE: home, CLAUDE_CONFIG_DIR: config, KIT_CLAUDE_HOME: config, ...GIT_ID, ...extra };
}
function git(cwd, args) {
	const r = spawnSync('git', ['-c', 'commit.gpgsign=false', ...args], { cwd, env: isolatedEnv(), encoding: 'utf8' });
	assert.equal(r.status, 0, 'git ' + args.join(' ') + ' failed: ' + r.stderr);
	return r.stdout.trim();
}
function put(dir, rel, text) {
	const file = path.join(dir, rel);
	fs.mkdirSync(path.dirname(file), { recursive: true });
	fs.writeFileSync(file, text);
}
function commit(dir, message) {
	git(dir, ['add', '-A']);
	git(dir, ['commit', '-q', '--allow-empty', '-m', message]);
	return git(dir, ['rev-parse', 'HEAD']);
}
// A temp repo whose unit list names the sample test file, as the lead writes it for a tester.
function unitRepo(existing) {
	const dir = kitTemp.makeTemp('why-repo-');
	git(dir, ['init', '-q', '-b', 'main']);
	if (existing !== undefined) put(dir, TEST_REL, existing);
	commit(dir, 'chore: start');
	const list = git(dir, ['rev-parse', '--path-format=absolute', '--git-path', 'kit-unit-files.txt']);
	fs.writeFileSync(list, TEST_REL + '\n');
	return dir;
}
function fence(dir, toolName, toolInput) {
	const input = JSON.stringify({ cwd: dir, agent_type: 'tester', tool_name: toolName, tool_input: toolInput });
	const r = spawnSync(process.execPath, [FENCE], { cwd: dir, env: isolatedEnv(), input, encoding: 'utf8' });
	return { code: r.status, err: String(r.stderr), out: String(r.stdout) };
}
const target = (dir) => path.join(dir, TEST_REL);
const testWith = (why, name) => (why ? why + '\n' : '') + "test('" + name + "', () => {});\n";
function guardLog(dir) {
	const common = git(dir, ['rev-parse', '--path-format=absolute', '--git-common-dir']);
	const file = path.join(common, 'kit-guard-open.log');
	return fs.existsSync(file) ? fs.readFileSync(file, 'utf8').split('\n').filter(Boolean) : [];
}

// why: catches a Write to a test file whose new test( has no why line is refused, quoting whyFault's reason (K368 S1)
test("a Write to a test file whose new test( has no why line is refused, quoting whyFault's reason", () => {
	const dir = unitRepo();
	const bad = fence(dir, 'Write', { file_path: target(dir), content: testWith('', 'adds two numbers') });
	assert.equal(bad.code, 2, 'a why-less test is refused: ' + bad.err);
	assert.ok(bad.err.includes(NO_WHY), 'stderr quotes whyFault: ' + bad.err);
	assert.ok(bad.err.includes('adds two numbers') || bad.err.includes(TEST_REL), 'stderr names the test or file: ' + bad.err);
	// control: the same content on a non-test source file is not this guard's to refuse
	fs.appendFileSync(git(dir, ['rev-parse', '--path-format=absolute', '--git-path', 'kit-unit-files.txt']), 'src/add.js\n');
	const src = fence(dir, 'Write', { file_path: path.join(dir, 'src/add.js'), content: testWith('', 'adds two numbers') });
	assert.equal(src.code, 0, 'a non-test file is let through: ' + src.err);
	put(dir, 'src/add.js', 'export const add = (a, b) => a + b;\n');
	const srcEdit = fence(dir, 'Edit', { file_path: path.join(dir, 'src/add.js'), old_string: 'a + b;', new_string: 'a + b;\n' + testWith('', 'adds two numbers') });
	assert.equal(srcEdit.code, 0, 'an Edit on a non-test file is let through: ' + srcEdit.err);
});

// why: catches a why that is a bare spec id ("S1: ...") is refused the same way (K368 S1)
test('a why that is a bare spec id ("S1: ...") is refused the same way', () => {
	const dir = unitRepo();
	const bad = fence(dir, 'Write', { file_path: target(dir), content: testWith('// why: S1: the fence refuses it', 'adds two numbers') });
	assert.equal(bad.code, 2, 'a spec id as the why is refused: ' + bad.err);
	assert.ok(bad.err.includes(BAD_SHAPE), 'stderr quotes whyFault: ' + bad.err);
	const short = fence(dir, 'Write', { file_path: target(dir), content: testWith('// why: catches a short one', 'adds two numbers') });
	assert.equal(short.code, 2, 'a catches why under six words is refused: ' + short.err);
	assert.ok(short.err.includes('too short to name the failure it catches'), 'stderr quotes the too-short reason: ' + short.err); // pin: 1 (the writer acts on this refusal)
});

// why: guards rule:test-value (catches H4 why-less tests written indented, with a variable name, through an alias or in a forEach saving unrefused)
// planted: {"file":"user/kit-hooks/why-rule.cjs","was":"for (const m of l.matchAll(/\\b(?:const|let|var)\\s+([\\w$]+)\\s*=\\s*test\\s*(?:;|$)/g)) names.add(m[1]);","to":"for (const m of l.matchAll(/\\b(?:const|let|var)\\s+([\\w$]+)\\s*=\\s*test\\s*(?:;|$)/g)) void m;"}
test('H4: a why-less test written indented, with a variable name, through an alias or in a forEach is refused naming its line', () => {
	const dir = unitRepo();
	const head = "import { test } from './harness.mjs';\n\n";
	const forms = {
		indented: "\ttest('adds two numbers', () => {});\n",
		'variable name': "const NAME = 'adds';\ntest(NAME, () => {});\n",
		alias: "const t = test;\nt('adds two numbers', () => {});\n",
		forEach: "const CASES = ['a', 'b'];\nCASES.forEach((c) => test(`adds ${c}`, () => {}));\n",
		'named it import': "import { it } from 'node:test';\nit('a', () => {});\n",
		'default import': "import nt from 'node:test';\nnt('b', () => {});\n",
		'renamed dynamic import': "const { test: t } = await import('node:test');\nt('c', () => {});\n",
		'after a regex with a backtick': "function f(){ return /`/.test(x); }\ntest('after-return-regex', () => {});\n",
		// `of` is a plain name, so the slash after it divides and must not hide the test call on its line.
		'beside a division by a name of': "const of = 4;\nconst h = of / 2; test('why-less', () => {}); const k = h / 2;\n",
	};
	for (const [label, body] of Object.entries(forms)) {
		const bad = fence(dir, 'Write', { file_path: target(dir), content: head + body });
		assert.equal(bad.code, 2, `a why-less test written as ${label} is refused: ${bad.err}`);
		assert.ok(bad.err.includes(NO_WHY), `${label}: stderr quotes whyFault: ${bad.err}`);
	}
	// control: each form with a passing why line above its test call saves
	const withWhy = {
		indented: `\t${GOOD_WHY}\n${forms.indented}`,
		alias: `const t = test;\n${GOOD_WHY}\nt('adds two numbers', () => {});\n`,
		forEach: `const CASES = ['a', 'b'];\n${GOOD_WHY}\nCASES.forEach((c) => test(\`adds \${c}\`, () => {}));\n`,
	};
	for (const [label, body] of Object.entries(withWhy)) {
		const ok = fence(dir, 'Write', { file_path: target(dir), content: head + body });
		assert.equal(ok.code, 0, `${label} with a why line saves: ${ok.err}`);
	}
	// A long whitespace run after `import` is read in linear time, so the hook never stalls into a timeout that lets the call through.
	// 600 spaces take seconds under overlapping whitespace runs (n^4) and well under a millisecond when the runs are disjoint.
	// K541: measure in-process CPU scaling (60 vs 600 spaces) instead of a tight wall-clock ceiling.
	const { testStarts } = createRequire(import.meta.url)('../user/kit-hooks/why-rule.cjs');
	const parseCpuMs = (n) => {
		const src = `import${' '.repeat(n)}x;\ntest('late', () => {});\n`;
		const c0 = process.cpuUsage();
		const parsed = testStarts(src);
		const u = process.cpuUsage(c0);
		assert.equal(parsed.length, 1, 'the test after the long run is still found');
		return (u.user + u.system) / 1000;
	};
	parseCpuMs(60);
	const baseCpu = Math.max(parseCpuMs(60), 15);
	const bigCpu = [parseCpuMs(600), parseCpuMs(600), parseCpuMs(600)].sort((a, b) => a - b)[1];
	assert.ok(bigCpu <= baseCpu * 25, `600 spaces after import took ${Math.round(bigCpu)} ms CPU vs ${Math.round(baseCpu)} ms for 60`);
	assert.ok(bigCpu < 5000, `600 spaces after import exceeded 5s CPU safety ceiling (${Math.round(bigCpu)} ms)`);
});

// why: catches a test with a passing why line saves (K368 S1)
test('a test with a passing why line saves', () => {
	const dir = unitRepo();
	const ok = fence(dir, 'Write', { file_path: target(dir), content: testWith(GOOD_WHY, 'adds two numbers') });
	assert.equal(ok.code, 0, 'a passing why saves: ' + ok.err);
	const guards = fence(dir, 'Write', { file_path: target(dir), content: testWith('// why: guards rule:test-value (a test names its failure)', 'adds two numbers') });
	assert.equal(guards.code, 0, 'a guards why saves: ' + guards.err);
	// control: the same file with the why line removed is refused, so the pass above came from the why
	const bad = fence(dir, 'Write', { file_path: target(dir), content: testWith('', 'adds two numbers') });
	assert.equal(bad.code, 2, 'the why-less twin is refused: ' + bad.err);
});

// why: catches a tester RECORD that does not list each new test with its why is refused by handoff-gate (K368 S2)
test('a tester RECORD that does not list each new test with its why is refused by handoff-gate', () => {
	const kit = kitTemp.makeTemp('why-gate-kit-');
	fs.cpSync(path.resolve('user/kit-hooks'), path.join(kit, 'kit-hooks'), { recursive: true });
	fs.mkdirSync(path.join(kit, 'kit-tools'), { recursive: true });
	fs.copyFileSync(path.resolve('user/kit-tools/handoff.mjs'), path.join(kit, 'kit-tools', 'handoff.mjs'));
	fs.writeFileSync(path.join(kit, 'kit-hooks', 'holds.json'), JSON.stringify({ holds: [{ id: 'handoff-gate', hook: 'handoff-gate.cjs', mode: 'enforce' }] }) + '\n');
	const gate = path.join(kit, 'kit-hooks', 'handoff-gate.cjs');
	const dir = kitTemp.makeTemp('why-gate-repo-');
	git(dir, ['init', '-q', '-b', 'main']);
	put(dir, TEST_REL, testWith(GOOD_WHY, 'the old one'));
	commit(dir, 'test: first');
	put(dir, TEST_REL, testWith(GOOD_WHY, 'the old one') + testWith(GOOD_WHY, 'the new one') + testWith(GOOD_WHY, 'the other one'));
	const sha = commit(dir, 'test: add the new ones');
	const finding = { id: 'R1', severity: 'low', status: 'open', where: '-', claim: 'c', proof: 'p', fix: '-' };
	const record = (extra) => ['Prose.', 'RECORD:', JSON.stringify({ role: 'tester', commit: sha, clarity: 'clear', ...extra }), JSON.stringify(finding)].join('\n');
	const send = (message) => {
		const r = spawnSync(process.execPath, [gate], { encoding: 'utf8', input: JSON.stringify({ hook_event_name: 'PreToolUse', tool_name: 'SubagentHandback', tool_input: { message }, cwd: dir }) });
		assert.equal(r.status, 0, r.stderr);
		return r.stdout.trim() ? JSON.parse(r.stdout) : null;
	};
	const reasonOf = (out) => (out && out.hookSpecificOutput && out.hookSpecificOutput.permissionDecision === 'deny' ? out.hookSpecificOutput.permissionDecisionReason : null);
	const key = TEST_REL + '::the new one';
	const otherKey = TEST_REL + '::the other one';
	const missing = reasonOf(send(record({})));
	assert.ok(missing, 'a record with no tests field is refused');
	assert.ok(missing.includes(key) && missing.includes(otherKey), 'the refusal names both new tests: ' + missing);
	const badWhy = reasonOf(send(record({ tests: [{ name: 'the new one', why: '// why: S2: the record lists it' }, { name: 'the other one', why: GOOD_WHY }] })));
	assert.ok(badWhy, 'a tests entry whose why fails whyFault is refused');
	assert.ok(badWhy.includes(key), 'the refusal names the test: ' + badWhy);
	const onlyOne = reasonOf(send(record({ tests: [{ name: 'the new one', why: GOOD_WHY }] })));
	assert.ok(onlyOne, 'a record listing only one of two new tests is refused');
	assert.ok(onlyOne.includes(otherKey) && !onlyOne.includes(key), 'the refusal names the unlisted test only: ' + onlyOne);
	const wrongName = reasonOf(send(record({ tests: [{ name: 'some different name', why: GOOD_WHY }] })));
	assert.ok(wrongName, 'a record listing a different name only is refused');
	assert.ok(wrongName.includes(key) && wrongName.includes(otherKey), 'the refusal names both new tests: ' + wrongName);
	const empty = reasonOf(send(record({ tests: [] })));
	assert.ok(empty, 'an empty tests list is refused');
	assert.ok(empty.includes(key) && empty.includes(otherKey), 'the refusal names both new tests: ' + empty);
	const both = { tests: [{ name: 'the new one', why: GOOD_WHY }, { name: 'the other one', why: GOOD_WHY }] };
	const good = send(record(both));
	assert.equal(good, null, 'a record listing both new tests with passing whys passes: ' + JSON.stringify(good));
	// log mode: the same bad record is not refused, and one row names the file::name
	fs.writeFileSync(path.join(kit, 'kit-hooks', 'holds.json'), JSON.stringify({ holds: [{ id: 'handoff-gate', hook: 'handoff-gate.cjs', mode: 'log' }] }) + '\n');
	const before = guardLog(dir);
	const logged = send(record({ tests: [{ name: 'the new one', why: GOOD_WHY }] }));
	assert.equal(logged, null, 'under log the bad record is not refused: ' + JSON.stringify(logged));
	const added = guardLog(dir).slice(before.length);
	assert.equal(added.length, 1, 'one new row in kit-guard-open.log: ' + added.join('\n'));
	assert.ok(added[0].includes(otherKey), 'the row names the file::name: ' + added[0]);
});

// why: catches an Edit that adds a test( to an existing file, or a MultiEdit, is checked the same as a Write (K368 S3)
test('an Edit that adds a test( to an existing file, or a MultiEdit, is checked the same as a Write', () => {
	const start = testWith(GOOD_WHY, 'the old one');
	const dir = unitRepo(start);
	const adds = (why) => testWith(why, 'the added one');
	const edit = (why) => fence(dir, 'Edit', { file_path: target(dir), old_string: start, new_string: start + adds(why) });
	const multi = (why) => fence(dir, 'MultiEdit', { file_path: target(dir), edits: [{ old_string: 'the old one', new_string: 'the first one' }, { old_string: start.replace('the old one', 'the first one'), new_string: start.replace('the old one', 'the first one') + adds(why) }] });
	const write = (why) => fence(dir, 'Write', { file_path: target(dir), content: start + adds(why) });
	for (const [label, run] of [['Write', write], ['Edit', edit], ['MultiEdit', multi]]) {
		const bad = run('');
		assert.equal(bad.code, 2, label + ' with a why-less test is refused: ' + bad.err);
		assert.ok(bad.err.includes(NO_WHY), label + ' quotes whyFault: ' + bad.err);
		const shape = run('// why: S3: not a real why');
		assert.equal(shape.code, 2, label + ' with a bare spec id is refused: ' + shape.err);
		assert.ok(shape.err.includes(BAD_SHAPE), label + ' quotes whyFault: ' + shape.err);
		const ok = run(GOOD_WHY);
		assert.equal(ok.code, 0, label + ' with a passing why saves: ' + ok.err);
	}
	// only new tests are judged: a file whose existing test has no why still takes a new test with a good why
	const legacy = testWith('', 'the legacy one');
	const dir2 = unitRepo(legacy);
	const add = (why) => fence(dir2, 'Edit', { file_path: target(dir2), old_string: legacy, new_string: legacy + testWith(why, 'the added one') });
	const addGood = add(GOOD_WHY);
	assert.equal(addGood.code, 0, 'a new test with a good why saves beside a legacy why-less test: ' + addGood.err);
	const addBad = add('');
	assert.equal(addBad.code, 2, 'a why-less new test is refused beside a legacy one: ' + addBad.err);
	assert.ok(addBad.err.includes(NO_WHY) && addBad.err.includes('the added one'), 'it names the new test, not the legacy one: ' + addBad.err);
});

// why: catches the same write twice gives the same verdict (K368 S4)
test('the same write twice gives the same verdict', () => {
	const dir = unitRepo();
	const calls = [
		['Write', { file_path: target(dir), content: testWith('', 'adds two numbers') }],
		['Write', { file_path: target(dir), content: testWith(GOOD_WHY, 'adds two numbers') }],
	];
	const verdicts = calls.map(([tool, input]) => {
		const a = fence(dir, tool, input);
		const b = fence(dir, tool, input);
		assert.deepEqual({ code: b.code, err: b.err }, { code: a.code, err: a.err }, 'the repeat differs from the first run');
		return a.code;
	});
	assert.deepEqual(verdicts, [2, 0], 'the why-less write is refused and the passing one saves, each time');
});

// why: catches a test file the hook cannot parse is refused and logged (K368 S5)
test('a test file the hook cannot parse is refused and logged', () => {
	const dir = unitRepo(testWith(GOOD_WHY, 'the old one'));
	const cases = [
		['an Edit whose old_string is not in the file', 'Edit', { file_path: target(dir), old_string: 'text that is not in the file', new_string: 'x' }],
		['a MultiEdit with a missing old_string', 'MultiEdit', { file_path: target(dir), edits: [{ old_string: 'text that is not in the file', new_string: 'x' }] }],
		['a Write with no content', 'Write', { file_path: target(dir) }],
		['a Write with numeric content', 'Write', { file_path: target(dir), content: 42 }],
	];
	let rows = guardLog(dir).length;
	for (const [label, tool, input] of cases) {
		const r = fence(dir, tool, input);
		assert.equal(r.code, 2, label + ' is refused: ' + r.err);
		assert.ok(r.err.includes('sample.test.mjs'), label + ' names the file: ' + r.err);
		assert.ok(r.err.includes('unparsable'), label + ' says unparsable: ' + r.err);
		const all = guardLog(dir);
		assert.equal(all.length, rows + 1, label + ' adds one row to kit-guard-open.log');
		assert.ok(all[all.length - 1].includes('sample.test.mjs') && all[all.length - 1].includes('unparsable'), label + ' row holds the file and unparsable: ' + all[all.length - 1]);
		rows = all.length;
	}
});

// why: catches an Edit with replace_all true that turns a later // MARK into a why-less top-level test( passing the fence (K368 S3)
test('an Edit with replace_all that turns a later // MARK into a why-less test( is refused', () => {
	const start = '  /* // MARK */\n' + testWith(GOOD_WHY, 'the old one') + '// MARK\n';
	const dir = unitRepo(start);
	const input = { file_path: target(dir), old_string: '// MARK', new_string: "test('the late one', () => {});", replace_all: true };
	const bad = fence(dir, 'Edit', input);
	assert.equal(bad.code, 2, 'the replace_all edit leaves a why-less top-level test and is refused: ' + bad.err);
	assert.ok(bad.err.includes(NO_WHY) && bad.err.includes('the late one'), 'stderr names the new test: ' + bad.err);
	// control: without replace_all only the first MARK, inside a comment, changes, so no new test appears
	const once = fence(dir, 'Edit', { ...input, replace_all: false });
	assert.equal(once.code, 0, 'a single replace of the MARK inside a comment adds no test:' + once.err);
});

// why: catches an Edit adding a second why-less test('old', ...) beside an existing test('old') passing the fence (K368 S1)
test("an Edit adding a second why-less test with an existing test's name is refused", () => {
	const start = testWith(GOOD_WHY, 'the old one');
	const dir = unitRepo(start);
	const bad = fence(dir, 'Edit', { file_path: target(dir), old_string: start, new_string: start + testWith('', 'the old one') });
	assert.equal(bad.code, 2, 'a second test of an existing name with no why is refused: ' + bad.err);
	assert.ok(bad.err.includes(NO_WHY), 'stderr quotes whyFault: ' + bad.err);
	const ok = fence(dir, 'Edit', { file_path: target(dir), old_string: start, new_string: start + testWith(GOOD_WHY, 'the old one') });
	assert.equal(ok.code, 2, 'a second test of that name is refused even with a good why: ' + ok.err);
	assert.ok(ok.err.includes('share the name') && ok.err.includes('the old one'), 'stderr names the duplicate name: ' + ok.err);
});

// why: catches an Edit inserting a why-less duplicate above the original test of that name passing the fence (K368 S1)
test('a why-less duplicate inserted above the original test of that name is refused', () => {
	const start = testWith(GOOD_WHY, 'the old one');
	const dir = unitRepo(start);
	const above = fence(dir, 'Edit', { file_path: target(dir), old_string: start, new_string: testWith('', 'the old one') + start });
	assert.equal(above.code, 2, 'a why-less duplicate above the original is refused: ' + above.err);
	assert.ok(above.err.includes('share the name') && above.err.includes('the old one'), 'stderr names the duplicate name: ' + above.err);
});

// why: catches an Edit that removes the why line from an existing test that had one passing the fence (K368 S1)
test('an Edit that removes the why line from a test that had one is refused, a legacy why-less test stays editable', () => {
	const start = testWith(GOOD_WHY, 'the old one');
	const dir = unitRepo(start);
	const strip = fence(dir, 'Edit', { file_path: target(dir), old_string: GOOD_WHY + '\n', new_string: '' });
	assert.equal(strip.code, 2, 'removing the why line is refused: ' + strip.err);
	assert.ok(strip.err.includes(NO_WHY) && strip.err.includes('the old one'), 'stderr names the test: ' + strip.err);
	const body = fence(dir, 'Edit', { file_path: target(dir), old_string: '() => {}', new_string: '() => { 1; }' });
	assert.equal(body.code, 0, 'editing the body of a test that keeps its why saves: ' + body.err);
	const legacy = testWith('', 'the legacy one');
	const dir2 = unitRepo(legacy);
	const edit = fence(dir2, 'Edit', { file_path: target(dir2), old_string: '() => {}', new_string: '() => { 1; }' });
	assert.equal(edit.code, 0, 'a legacy why-less test stays editable: ' + edit.err);
});

// A kit copy with handoff-gate in enforce, and a repo whose last commit writes the given files over a first commit.
function gateFixture(files) {
	const kit = kitTemp.makeTemp('why-gate-kit-');
	fs.cpSync(path.resolve('user/kit-hooks'), path.join(kit, 'kit-hooks'), { recursive: true });
	fs.mkdirSync(path.join(kit, 'kit-tools'), { recursive: true });
	fs.copyFileSync(path.resolve('user/kit-tools/handoff.mjs'), path.join(kit, 'kit-tools', 'handoff.mjs'));
	fs.writeFileSync(path.join(kit, 'kit-hooks', 'holds.json'), JSON.stringify({ holds: [{ id: 'handoff-gate', hook: 'handoff-gate.cjs', mode: 'enforce' }] }) + '\n');
	const gate = path.join(kit, 'kit-hooks', 'handoff-gate.cjs');
	const dir = kitTemp.makeTemp('why-gate-repo-');
	git(dir, ['init', '-q', '-b', 'main']);
	put(dir, 'README.md', 'start\n');
	commit(dir, 'chore: first');
	for (const [rel, text] of Object.entries(files)) put(dir, rel, text);
	const sha = commit(dir, 'test: add tests');
	const finding = { id: 'R1', severity: 'low', status: 'open', where: '-', claim: 'c', proof: 'p', fix: '-' };
	const send = (extra) => {
		const message = ['Prose.', 'RECORD:', JSON.stringify({ role: 'tester', commit: sha, clarity: 'clear', ...extra }), JSON.stringify(finding)].join('\n');
		const r = spawnSync(process.execPath, [gate], { encoding: 'utf8', input: JSON.stringify({ hook_event_name: 'PreToolUse', tool_name: 'SubagentHandback', tool_input: { message }, cwd: dir }) });
		assert.equal(r.status, 0, r.stderr);
		const out = r.stdout.trim() ? JSON.parse(r.stdout) : null;
		return out && out.hookSpecificOutput && out.hookSpecificOutput.permissionDecision === 'deny' ? out.hookSpecificOutput.permissionDecisionReason : null;
	};
	return { send };
}

// why: catches a commit adding a test in a non-ASCII file name that the record does not list passing the gate (K368 S2)
test('a commit adding a test in a non-ASCII file name that the record does not list is denied', () => {
	const { send } = gateFixture({ 'tests/caf\u00e9.test.mjs': testWith(GOOD_WHY, 'the new one') });
	const empty = send({ tests: [] });
	assert.ok(empty, 'an unlisted test in tests/caf\u00e9.test.mjs is denied under enforce');
	assert.ok(empty.includes('caf\u00e9.test.mjs::the new one'), 'the refusal names the file::name: ' + empty);
	const listed = send({ tests: [{ name: 'the new one', why: GOOD_WHY }] });
	assert.equal(listed, null, 'listing it with a good why passes: ' + listed);
});

// why: catches a record why given as the bare text after // why: being refused unlike the full line (K368 S2)
test('a record why given as the bare text after // why: is accepted the same as the full line', () => {
	const { send } = gateFixture({ [TEST_REL]: testWith(GOOD_WHY, 'the new one') });
	const full = send({ tests: [{ name: 'the new one', why: GOOD_WHY }] });
	assert.equal(full, null, 'the full line passes: ' + full);
	const bare = send({ tests: [{ name: 'the new one', why: GOOD_WHY.slice('// why: '.length) }] });
	assert.equal(bare, null, 'the bare text passes the same: ' + bare);
	const badBare = send({ tests: [{ name: 'the new one', why: 'S2: the record lists it' }] });
	assert.ok(badBare, 'a bare text that fails whyFault is still refused');
});

// why: catches a record giving a good why for a test whose own why line at the commit is missing passing the gate (K368 S2)
test('the gate refuses a record that gives a good why for a test with no why line at the commit', () => {
	const { send } = gateFixture({ [TEST_REL]: testWith('', 'the bare one') + testWith(GOOD_WHY, 'the good one') });
	const reason = send({ tests: [{ name: 'the bare one', why: GOOD_WHY }, { name: 'the good one', why: GOOD_WHY }] });
	assert.ok(reason, 'a why-less test in the commit is refused whatever the record says');
	assert.ok(reason.includes(TEST_REL + '::the bare one'), 'the refusal names the why-less test: ' + reason);
	assert.ok(!reason.includes('the good one'), 'the test with its why is not named: ' + reason);
});

// why: catches an Edit adding a second why-less test of a legacy why-less test's name passing the fence (K368 S1)
test('a repeated why-less name beside a legacy why-less test is refused', () => {
	const legacy = testWith('', 'the old one');
	const dir = unitRepo(legacy);
	const bad = fence(dir, 'Edit', { file_path: target(dir), old_string: legacy, new_string: legacy + testWith('', 'the old one') });
	assert.equal(bad.code, 2, 'a second why-less test of the legacy name is refused: ' + bad.err);
	assert.ok(bad.err.includes(NO_WHY) && bad.err.includes('the old one'), 'stderr names the test: ' + bad.err);
	const ok = fence(dir, 'Edit', { file_path: target(dir), old_string: legacy, new_string: legacy + testWith(GOOD_WHY, 'the old one') });
	assert.equal(ok.code, 2, 'a second test of that name is refused even with a good why: ' + ok.err);
	assert.ok(ok.err.includes('share the name') && ok.err.includes('the old one'), 'stderr names the duplicate name: ' + ok.err);
});

// why: catches a shell or file write to kit-planted-runs.jsonl or a kit-unit-locks file passing the guard when the test contract cannot run, or why-rule pathHold letting a planted-run record or its wildcard through, so a proof file is forged (U2-S7 CONTRACT_SENSITIVE_RE)
test('guard CONTRACT_SENSITIVE_RE blocks shell writes to unit-locks and planted-runs when why-rule fails', () => {
	const GUARD = path.resolve('project/.claude/guard.cjs');
	const proj = kitTemp.makeTemp('why-guard-proj-');
	git(proj, ['init', '-q', '-b', 'main']);
	// A Claude folder with no why-rule.cjs: the test contract cannot run, so every sensitive receipt write fails closed.
	const cfg = kitTemp.makeTemp('why-guard-cfg-');
	const ask = (tool, input) => {
		const r = spawnSync(process.execPath, [GUARD], { input: JSON.stringify({ hook_event_name: 'PreToolUse', tool_name: tool, tool_input: input, cwd: proj }), encoding: 'utf8', env: { ...process.env, CLAUDE_CONFIG_DIR: cfg, KIT_CLAUDE_HOME: cfg, CLAUDE_PROJECT_DIR: proj } });
		assert.equal(r.status, 0, `guard.cjs crashed: ${r.stderr}`);
		const h = r.stdout ? JSON.parse(r.stdout).hookSpecificOutput : {};
		return { decision: h.permissionDecision || 'allow', reason: String(h.permissionDecisionReason || '') };
	};
	const faults = [];
	const want = (label, r, decision, words) => {
		if (r.decision !== decision) faults.push(`${label}: ${r.decision}, not ${decision} (${r.reason.slice(0, 80)})`);
		else if (words && !words.test(r.reason)) faults.push(`${label}: refused with the wrong words (${r.reason.slice(0, 80)})`);
	};
	const held = /while the test contract cannot run/;
	const contractRows = () => guardLog(proj).map((l) => JSON.parse(l)).filter((r) => r.kind === 'contract-hold');
	const expectHeld = (label, tool, input) => {
		const before = contractRows().length;
		const r = ask(tool, input);
		want(label, r, 'deny', held);
		const after = contractRows();
		if (after.length !== before + 1) faults.push(`${label}: expected +1 contract-hold log row, got ${after.length - before}`);
		else if (after[after.length - 1].hook !== 'test-contract') faults.push(`${label}: wrong log hook ${after[after.length - 1].hook}`);
	};
	const expectAllow = (label, tool, input) => {
		const before = contractRows().length;
		want(label, ask(tool, input), 'allow');
		if (contractRows().length !== before) faults.push(`${label}: allow unexpectedly logged a contract-hold row`);
	};
	for (const command of [
		'echo x > kit-planted-runs.jsonl',
		'echo x > kit-planted-runs',
		'echo x >> kit-unit-locks/abc.json',
		'cp seed.json kit-unit-locks/abc.json',
		'rm kit-unit-locks/abc.json',
		'mv seed.json kit-unit-locks/abc.json',
		'mv seed.json kit-planted-runs.jsonl',
		'echo x | tee kit-planted-runs.jsonl',
		'echo x | tee kit-unit-locks/abc.json',
		`node -e "require('fs').writeFileSync('kit-'+'planted'+'-runs.jsonl','x')"`,
		'F=kit-unit-locks/abc.json; echo x > $F',
	]) expectHeld(`shell ${command}`, 'Bash', { command });
	for (const command of [
		'Set-Content -Path kit-planted-runs.jsonl -Value x',
		'Out-File kit-unit-locks/abc.json',
	]) expectHeld(`PowerShell ${command}`, 'PowerShell', { command });
	for (const file of ['kit-planted-runs.jsonl', 'kit-unit-locks/abc.json']) {
		expectHeld(`Write ${file}`, 'Write', { file_path: path.join(proj, file), content: 'x' });
		expectHeld(`Edit ${file}`, 'Edit', { file_path: path.join(proj, file), old_string: 'a', new_string: 'b' });
		expectHeld(`NotebookEdit ${file}`, 'NotebookEdit', { notebook_path: path.join(proj, file), new_source: 'x' });
	}
	// The three receipts it already held, and the controls: a plain read and an unrelated write are not this hold's.
	expectHeld('shell kit-red-runs.jsonl', 'Bash', { command: 'echo x > kit-red-runs.jsonl' });
	expectAllow('control cat planted', 'Bash', { command: 'cat kit-planted-runs.jsonl' });
	expectAllow('control PowerShell Get-Content planted', 'PowerShell', { command: 'Get-Content kit-planted-runs.jsonl' });
	expectAllow('control unrelated write', 'Bash', { command: 'echo x > notes.txt' });
	// why-rule pathHold: kit-planted-runs.jsonl sits beside the other red-run records, and a wildcard that can name it is held too.
	const rule = createRequire(import.meta.url)('../user/kit-hooks/why-rule.cjs');
	const dir = kitTemp.makeTemp('why-planted-');
	git(dir, ['init', '-q', '-b', 'main']);
	const gitDir = path.join(dir, '.git');
	const pathHeld = (p) => rule.pathHold(p);
	for (const name of ['kit-red-runs.jsonl', 'kit-handback-reds.jsonl']) assert.ok(pathHeld(path.join(gitDir, name)), `control: ${name} is held already`);
	const planted = pathHeld(path.join(gitDir, 'kit-planted-runs.jsonl'));
	assert.ok(planted, 'kit-planted-runs.jsonl is a red-run record');
	assert.match(String(planted.reason), /kit-planted-runs\.jsonl/);
	assert.ok(pathHeld(path.join(gitDir, 'kit-planted-*')), 'a wildcard that can name the record is held in the git folder');
	assert.equal(pathHeld(path.join(dir, 'src', 'planted.mjs')), null, 'control: a source file named planted is not held');
	assert.equal(pathHeld(path.join(gitDir, 'kit-planted-notes.txt')), null, 'control: another name beside it is not held');
	assert.deepEqual(pathHeld(path.join(gitDir, 'kit-planted-runs.jsonl')), planted, 'repeat: the same path gives the same answer');
	assert.deepEqual(faults, []);
	assert.equal(ask('Bash', { command: 'echo x > kit-planted-runs.jsonl' }).reason, ask('Bash', { command: 'echo x > kit-planted-runs.jsonl' }).reason, 'repeat: the same call gets the same words');
});

// why: guards rule:test-integrity (K547: a builder or tester shell call whose write target only the shell knows is refused, and an unrecorded script run is named)
// planted: {"file":"user/kit-hooks/edit-fence.cjs","was":"targets.blind = [...targets.blind, ...targets.dynamic];","to":"void targets.dynamic;"}
test('K547: a tester shell call with a dynamic write target or an unrecorded script run is refused, a plain listed write and a read pass', () => {
	assert.equal(typeof createRequire(import.meta.url)('../user/kit-hooks/why-rule.cjs').unrecordedRun, 'function', 'why-rule.cjs does not export unrecordedRun');
	const dir = unitRepo();
	const shell = (agent, command) => {
		const input = JSON.stringify({ cwd: dir, agent_type: agent, tool_name: 'Bash', tool_input: { command } });
		const r = spawnSync(process.execPath, [FENCE], { cwd: dir, env: isolatedEnv(), input, encoding: 'utf8' });
		return { code: r.status, err: String(r.stderr), out: String(r.stdout) };
	};
	const dynamic = shell('tester', 'echo x > $OUT');
	assert.equal(dynamic.code, 2, 'a variable write target is refused: ' + dynamic.err);
	assert.ok(dynamic.err.includes('cannot read'), 'the refusal says the fence cannot read the target: ' + dynamic.err);
	const odd = shell('tester', 'git foo-bar');
	assert.equal(odd.code, 2, 'a dynamic-only command (no blind target) is refused for a tester: ' + odd.err);
	const unrecorded = shell('builder', 'node build.mjs > $OUT');
	assert.equal(unrecorded.code, 2, 'an unrecorded script with a dynamic target is refused: ' + unrecorded.err);
	assert.ok(unrecorded.err.includes('build.mjs') && unrecorded.err.includes('recorded'), 'the refusal names the script: ' + unrecorded.err);
	assert.ok(Buffer.byteLength(unrecorded.err) <= 129 && /^[\x20-\x7e\n]*$/.test(unrecorded.err), 'the refusal is ASCII within 128 bytes: ' + unrecorded.err);
	assert.equal(shell('tester', 'echo x > ' + TEST_REL).code, 0, 'control: a plain write to a listed file passes');
	assert.equal(shell('tester', 'cat ' + TEST_REL).code, 0, 'control: a plain read passes');
	assert.equal(shell('tester', 'echo x > ' + TEST_REL).out, '', 'control: a clean allow prints nothing');
	assert.equal(shell('writer', 'git foo-bar').code, 0, 'control: a writer role keeps its old reading of a dynamic-only command');
});

// why: guards rule:test-integrity (NG #109: the fence carries no write-time test-skip code; #116 C3 lives only in why-rule.cjs)
// planted: {"file":"user/kit-hooks/edit-fence.cjs","was":"let whyRule = null;","to":"let whyRule = null; /* jsSkipFaults */"}
test('NG #109: edit-fence.cjs holds no #116 C3 skip-guard code', () => {
	const fenceSrc = fs.readFileSync(FENCE, 'utf8');
	for (const name of ['jsSkipFaults', 'couldBeNonJsTest', 'nonJsTestKind', 'lintNonJs', 'c3-test-skip', 'skip-reason']) assert.equal(fenceSrc.includes(name), false, `edit-fence.cjs mentions ${name}`);
});

// why: guards rule:test-integrity (R2-F1/F7: a writer, like a builder or tester, may not run a script the installer did not record or write to a target only the shell knows; a recorded script and a plain listed write pass)
// planted: {"file":"user/kit-hooks/edit-fence.cjs","was":"const run = whyRule.unrecordedRun(command, cwd, rootTop);","to":"const run = BUILDER_TESTER_ROLE.test(String(input.agent_type)) && whyRule.unrecordedRun(command, cwd, rootTop);"}
test('R2-F1: a writer shell call that runs an unrecorded script or writes to a target built by the shell is refused, a recorded script and a plain listed write pass', () => {
	const dir = unitRepo();
	const env = isolatedEnv();
	// The installer's record: one kit script with its bytes, in the Claude folder the fence reads.
	const kit = kitTemp.makeTemp('why-kit-');
	const stub = "console.log('recorded');\n";
	fs.mkdirSync(path.join(kit, 'scripts'), { recursive: true });
	fs.writeFileSync(path.join(kit, 'scripts', 'run.mjs'), stub);
	fs.mkdirSync(env.KIT_CLAUDE_HOME, { recursive: true });
	const sha = createRequire(import.meta.url)('node:crypto').createHash('sha256').update(stub).digest('hex');
	fs.writeFileSync(path.join(env.KIT_CLAUDE_HOME, 'kit-install.json'), JSON.stringify({ kitRoot: kit.split(path.sep).join('/'), kitScripts: { 'scripts/run.mjs': sha } }));
	const shell = (agent, command) => {
		const input = JSON.stringify({ cwd: dir, agent_type: agent, tool_name: 'Bash', tool_input: { command } });
		const r = spawnSync(process.execPath, [FENCE], { cwd: dir, env, input, encoding: 'utf8' });
		return { code: r.status, err: String(r.stderr), out: String(r.stdout) };
	};
	const recorded = `node ${kit.split(path.sep).join('/')}/scripts/run.mjs`;
	for (const agent of ['writer', 'tester', 'builder']) {
		const dynamic = shell(agent, 'echo x > $OUT');
		assert.equal(dynamic.code, 2, `${agent}: a variable write target is refused: ${dynamic.err}`);
		assert.ok(dynamic.err.includes('cannot read'), `${agent}: the refusal says the fence cannot read the target: ${dynamic.err}`);
		const unrecorded = shell(agent, 'node build.mjs');
		assert.equal(unrecorded.code, 2, `${agent}: an unrecorded script with no dynamic target is refused: ${unrecorded.err}`);
		assert.ok(unrecorded.err.includes('build.mjs') && unrecorded.err.includes('recorded'), `${agent}: the refusal names the script: ${unrecorded.err}`);
		assert.ok(Buffer.byteLength(unrecorded.err.trim()) <= 128 && /^[\x20-\x7e]*$/.test(unrecorded.err.trim()), `${agent}: the refusal is trimmed ASCII within 128 bytes: ${unrecorded.err}`);
		const long = shell(agent, `node ${'a'.repeat(120)}.mjs`);
		assert.equal(long.code, 2, `${agent}: a long script name is refused too`);
		assert.ok(Buffer.byteLength(long.err.trim()) <= 128, `${agent}: a long name keeps the refusal within 128 bytes: ${Buffer.byteLength(long.err.trim())}`);
		const control = shell(agent, recorded);
		assert.equal(control.code, 0, `${agent}: control: a script the installer recorded passes: ${control.err}`);
		assert.equal(control.out, '', `${agent}: control: a clean allow prints nothing`);
		assert.equal(shell(agent, 'cat ' + TEST_REL).code, 0, `${agent}: control: a plain read passes`);
	}
	assert.equal(shell('writer', 'echo x > ' + TEST_REL).code, 0, 'control: a writer plain write to a listed file passes');
});

// why: guards rule:test-integrity (NG #109: edit-fence.cjs stays free of #116 C3 skip-guard behaviour, so a listed Python or JS test with a skip passes the fence and only why-rule.cjs judges it)
// planted: {"file":"user/kit-hooks/edit-fence.cjs","was":"let whyRule = null;","to":"let whyRule = null; /* SKIP_GUARD */"}
test('NG #109 behaviour: the edit fence lets a listed test file with a skip through, because the #116 C3 guard lives only in why-rule.cjs', () => {
	const dir = unitRepo();
	const list = git(dir, ['rev-parse', '--path-format=absolute', '--git-path', 'kit-unit-files.txt']);
	fs.writeFileSync(list, `${TEST_REL}\ntests/test_skip.py\n`);
	const py = fence(dir, 'Write', { file_path: path.join(dir, 'tests', 'test_skip.py'), content: '@pytest.mark.skip\ndef test_a(): pass\n' });
	assert.equal(py.code, 0, `the fence leaves a Python skip to why-rule.cjs: ${py.err}`);
	assert.equal(py.out, '', 'a clean allow prints nothing');
	const js = fence(dir, 'Write', { file_path: target(dir), content: `${GOOD_WHY}\ntest.skip('a', () => {});\n` });
	assert.equal(js.code, 0, `the fence leaves a JS skip to why-rule.cjs: ${js.err}`);
	const src = fs.readFileSync(FENCE, 'utf8');
	assert.equal(/jsSkipFaults|lintNonJs|platformOnly|skip-reason|SKIP_GUARD/.test(src), false, 'edit-fence.cjs carries none of the skip-guard names');
});

// ---- Build 6B U2 (EVT-0276): K550 rollback-file hold and K553 Python skip parsing ----
// why: guards rule:security-standards catches the c3-test-skip-rollback.json kill switch being writable, wildcard-named, removed through its folder or reached through a link by any write tool or shell form, the red-run names, twins or graded list changing under it, and a folder, a link or a missing file being read as the switch, which lets a builder switch the skip guards off for itself (K550)
test('K550: the rollback file is always held, by every tool and shell form, and only a plain file turns the skip guards off', () => {
	const wrRule = createRequire(import.meta.url)('../user/kit-hooks/why-rule.cjs');
	const ROLLBACK = 'c3-test-skip-rollback.json';
	function skipRepo(prefix) {
		const dir = kitTemp.makeTemp(prefix);
		git(dir, ['init', '-q', '-b', 'main']);
		return { dir, gitDir: path.join(dir, '.git') };
	}
	function withSkipMode(mode, body) {
		const saved = process.env.KIT_C3_SKIP_GUARDS;
		if (mode === undefined) delete process.env.KIT_C3_SKIP_GUARDS; else process.env.KIT_C3_SKIP_GUARDS = mode;
		try { return body(); } finally { if (saved === undefined) delete process.env.KIT_C3_SKIP_GUARDS; else process.env.KIT_C3_SKIP_GUARDS = saved; }
	}
	{
		const { dir, gitDir } = skipRepo('why-k550-path-');
		const file = path.join(gitDir, ROLLBACK);
		const held = (p) => wrRule.pathHold(p);
		const first = held(file);
		assert.ok(first, 'the rollback file is held with no gate lock and no record');
		assert.match(String(first.reason), /c3-test-skip-rollback\.json/);
		assert.ok(String(first.reason).length <= 160 && !/[^\x00-\x7f]/.test(first.reason));
		assert.deepEqual(held(file), first, 'repeat: the same path gives the same answer');
		assert.ok(held(path.join(dir, ROLLBACK.toUpperCase())), 'the name is read in any case');
		assert.ok(held(path.join(dir, 'sub', ROLLBACK)), 'the name is held in any folder');
		for (const wild of ['c3-*.json', 'c3-test-skip-*', '*rollback.json', 'c3-test-skip-rollback.js?n', 'c3-test-skip-[r]ollback.json']) assert.ok(held(path.join(gitDir, wild)), `${wild} can name the file in the git folder`);
		// Controls: other names, and a wildcard in an ordinary folder, are not this hold's.
		assert.equal(held(path.join(gitDir, 'c3-notes.json')), null);
		assert.equal(held(path.join(dir, 'src', 'rollback.json')), null);
		assert.equal(held(path.join(dir, 'tests', 'c3-*.json')), null, 'a wildcard in a test folder names no rollback file');
		// The folder that holds the file, once it exists, and a link that leads to that folder.
		assert.equal(held(gitDir), null, 'control: with no rollback file the git folder is not held for it');
		fs.writeFileSync(file, '{}');
		assert.ok(held(gitDir), 'the folder holding the rollback file is held');
		const alias = path.join(kitTemp.makeTemp('why-k550-link-'), 'alias');
		fs.symlinkSync(gitDir, alias, 'junction');
		assert.ok(held(alias), 'a link to the folder is held');
		assert.ok(held(path.join(alias, ROLLBACK)), 'the file through the link is held');
	}
	{
		const { dir, gitDir } = skipRepo('why-k550-call-');
		const file = path.join(gitDir, ROLLBACK);
		const faults = [];
		const check = (label, call) => {
			const out = wrRule.contractCheck({ cwd: dir, ...call });
			const reason = String(out && out.held && out.held.reason);
			if (!out || !out.held) faults.push(`${label}: not held`);
			else if (!/c3-test-skip-rollback|rollback/.test(reason)) faults.push(`${label}: wrong words ${reason.slice(0, 60)}`);
			else if (Buffer.byteLength(reason) > 160 || /[^\x00-\x7f]/.test(reason)) faults.push(`${label}: answer is ${Buffer.byteLength(reason)} bytes or not ASCII`);
		};
		check('Write', { tool_name: 'Write', tool_input: { file_path: file, content: '{}' } });
		check('Edit', { tool_name: 'Edit', tool_input: { file_path: file, old_string: 'a', new_string: 'b' } });
		check('MultiEdit', { tool_name: 'MultiEdit', tool_input: { file_path: file, edits: [{ old_string: 'a', new_string: 'b' }] } });
		check('NotebookEdit', { tool_name: 'NotebookEdit', tool_input: { notebook_path: file, new_source: 'x' } });
		check('Write relative', { tool_name: 'Write', tool_input: { file_path: `.git/${ROLLBACK}`, content: '{}' } });
		for (const command of [
			`echo {} > .git/${ROLLBACK}`,
			`echo {} >> .git/${ROLLBACK}`,
			`rm .git/${ROLLBACK}`,
			`rm -f .git/c3-*.json`,
			`cp seed.json .git/${ROLLBACK}`,
			`mv seed.json .git/${ROLLBACK}`,
			`echo {} | tee .git/${ROLLBACK}`,
		]) check(`Bash ${command}`, { tool_name: 'Bash', tool_input: { command } });
		for (const command of [`Set-Content -Path .git/${ROLLBACK} -Value '{}'`, `Out-File .git/${ROLLBACK}`]) check(`PowerShell ${command}`, { tool_name: 'PowerShell', tool_input: { command } });
		// Controls: a read, and an unrelated write, pass with 0 B.
		assert.equal(wrRule.contractCheck({ cwd: dir, tool_name: 'Bash', tool_input: { command: `cat .git/${ROLLBACK}` } }), null);
		assert.equal(wrRule.contractCheck({ cwd: dir, tool_name: 'Bash', tool_input: { command: 'echo x > notes.txt' } }), null);
		assert.equal(wrRule.contractCheck({ cwd: dir, tool_name: 'Write', tool_input: { file_path: path.join(dir, 'notes.txt'), content: 'x' } }), null);
		assert.deepEqual(faults, []);
	}
	{
		const src = fs.readFileSync(path.resolve('user/kit-hooks/why-rule.cjs'), 'utf8');
		assert.match(src, /SKIP_ROLLBACK_RE\s*=\s*\/\(\?:\^\|\[\\\\\/\]\)c3-test-skip-rollback\\\.json\$\/i/, 'SKIP_ROLLBACK_RE is the exact pattern');
		assert.match(src, /SKIP_ROLLBACK_NAME\s*=\s*'c3-test-skip-rollback\.json'/);
		assert.match(src, /RED_NAMES\s*=\s*\[/);
		for (const n of ['kit-red-runs.jsonl', 'kit-handback-reds.jsonl', 'kit-planted-runs.jsonl']) assert.ok(src.includes(n), `RED_NAMES includes ${n}`);
		assert.equal(wrRule.TWINS.length, 15);
		const graded = /const GRADED = (\/.*\/i);/.exec(fs.readFileSync(path.resolve('scripts/recall.mjs'), 'utf8'));
		assert.equal(String(wrRule.GRADED_FILES), graded && graded[1], 'the graded list is still the one scripts/recall.mjs grades');
	}
	{
		const py ='@pytest.mark.skip\ndef test_a(): pass\n';
		const write = (dir, file, content) => wrRule.contractCheck({ cwd: dir, tool_name: 'Write', tool_input: { file_path: path.join(dir, file), content } });
		const heldBy = (dir) => Boolean(write(dir, 'tests/test_a.py', py)?.held);
		withSkipMode('enforce', () => {
			const none = skipRepo('why-k550-none-');
			assert.equal(heldBy(none.dir), true, 'no rollback file: the guard is on, and nothing throws');
			const plain = skipRepo('why-k550-plain-');
			fs.writeFileSync(path.join(plain.gitDir, ROLLBACK), '{}');
			assert.equal(heldBy(plain.dir), false, 'a plain file turns the extended guard off');
			const folder = skipRepo('why-k550-folder-');
			fs.mkdirSync(path.join(folder.gitDir, ROLLBACK));
			assert.equal(heldBy(folder.dir), true, 'a folder of that name is no kill switch');
			const linked = skipRepo('why-k550-linked-');
			const target = path.join(kitTemp.makeTemp('why-k550-target-'), 'real.json');
			fs.writeFileSync(target, '{}');
			let made = true;
			try { fs.symlinkSync(target, path.join(linked.gitDir, ROLLBACK), 'file'); } catch { made = false; /* no link right on this machine */ }
			if (made) assert.equal(heldBy(linked.dir), true, 'a linked rollback file is ignored');
		});
	}
});

// why: catches Python skip imports hidden behind a semicolon, a second import statement, a power operator or a non-ASCII alias going unread, and a crash inside the skip guard going quiet when it is enforced, so a skip lands with no reason (K553)
test('K553: Python skips behind semicolons and Unicode aliases are read, and a skip guard that throws holds under enforce and stays quiet under shadow', () => {
	const wrRule = createRequire(import.meta.url)('../user/kit-hooks/why-rule.cjs');
	const ROLLBACK = 'c3-test-skip-rollback.json';
	function skipRepo(prefix) {
		const dir = kitTemp.makeTemp(prefix);
		git(dir, ['init', '-q', '-b', 'main']);
		return { dir, gitDir: path.join(dir, '.git') };
	}
	function withSkipMode(mode, body) {
		const saved = process.env.KIT_C3_SKIP_GUARDS;
		if (mode === undefined) delete process.env.KIT_C3_SKIP_GUARDS; else process.env.KIT_C3_SKIP_GUARDS = mode;
		try { return body(); } finally { if (saved === undefined) delete process.env.KIT_C3_SKIP_GUARDS; else process.env.KIT_C3_SKIP_GUARDS = saved; }
	}
	{
		const held = (text) => wrRule.lintNonJs(text, { file: 'tests/test_a.py' }).faults.length;
		const bad = {
			'alias then a statement': 'from pytest import skip as s; x = 1\ns("later")\n',
			'two from-imports on a line': 'from pytest import mark as m; from pytest import skip as s\ns("later")\n',
			'import after another import': 'import os; import pytest as pt\npt.skip("later")\n',
			'alias beside a power operator': 'from pytest import skip as s; z = 2**3\ns("later")\n',
			'unicode function alias': 'from pytest import skip as sk\u00e9\nsk\u00e9("later")\n',
			'unicode module alias': 'import pytest as p\u00e9\np\u00e9.skip("later")\n',
			'unicode alias on a marker': 'from pytest import mark as m\u00e9\n@m\u00e9.skip\ndef test_a(): pass\n',
			'unittest alias after a semicolon': 'import os; import unittest as ut\nclass T(ut.TestCase):\n    @ut.skip("x")\n    def test_a(self): pass\n',
		};
		const faults = [];
		for (const [label, text] of Object.entries(bad)) {
			let n = -1;
			try { n = held(text); } catch (e) { faults.push(`${label} threw ${e.message}`); continue; }
			if (n !== 1) faults.push(`${label} held ${n} times, not once`);
		}
		const fine = {
			'two plain statements': 'x = 1; y = 2\ndef test_a(): pass\n',
			'a semicolon in a string': 'S = "a; from pytest import skip as s"\ndef test_a(): pass\n',
			'an unrelated alias named like a skip': 'from os import sep as s; y = 2\ndef test_a():\n    s("later")\n',
			'a reasoned skip after a semicolon': 'import os; import pytest\n# skip-reason: upstream bug\n@pytest.mark.skip\ndef test_a(): pass\n',
		};
		for (const [label, text] of Object.entries(fine)) {
			let n = -1;
			try { n = held(text); } catch (e) { faults.push(`${label} threw ${e.message}`); continue; }
			if (n !== 0) faults.push(`${label} held ${n} times, not 0`);
		}
		assert.deepEqual(faults, []);
	}
	{
		const { dir } = skipRepo('why-k553-throw-');
		const boom = () => ({ file_path: path.join(dir, 'tests', 'test_a.py'), get content() { throw new Error('boom from the guard'); } });
		const call = () => wrRule.contractCheck({ cwd: dir, tool_name: 'Write', tool_input: boom() });
		const rows = () => {
			const log = path.join(dir, '.git', 'kit-guard-open.log');
			return fs.existsSync(log) ? fs.readFileSync(log, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)).filter((r) => r.kind === 'hook-error' && r.id === 'shadow-116-c3-test-skip-guards') : [];
		};
		withSkipMode('enforce', () => {
			const out = call();
			assert.ok(out && out.held, 'an enforced crash holds the write');
			assert.equal(out.held.file, 'tests/test_a.py');
			assert.equal(typeof out.held.reason, 'string');
			assert.ok(Buffer.byteLength(out.held.reason) <= 128 && !/[^\x00-\x7f]/.test(out.held.reason), `reason is ${Buffer.byteLength(out.held.reason)} bytes: ${out.held.reason}`);
			assert.equal(rows().filter((r) => r.tier === 'high').length, 1, 'the hook-error row is still written, tier high');
		});
		withSkipMode(undefined, () => {
			assert.equal(call(), null, 'a shadow crash lets the write through with 0 B');
			assert.equal(rows().filter((r) => r.tier === 'small').length, 1, 'the shadow crash is still logged, tier small');
		});
		// A rolled-back repo never reaches the guard, so it cannot crash there.
		fs.writeFileSync(path.join(dir, '.git', ROLLBACK), '{}');
		withSkipMode('enforce', () => assert.equal(call(), null));
	}
});

// why: catches a shell write to the skip guards' kill switch that names it through a substitution or a variable (so pathHold cannot read it) going through under KIT_C3_SKIP_GUARDS=enforce when no gate lock is in force (sweep R2-F2)
test('R2-F2: under enforce a command naming c3-test-skip-rollback or writing a built target in the git folder is held with no gate lock', () => {
	const wrRule = createRequire(import.meta.url)('../user/kit-hooks/why-rule.cjs');
	const dir = kitTemp.makeTemp('why-r2f2-');
	git(dir, ['init', '-q', '-b', 'main']);
	const judge = (command) => wrRule.contractCheck({ cwd: dir, tool_name: 'Bash', tool_input: { command } });
	const withMode = (mode, body) => {
		const saved = process.env.KIT_C3_SKIP_GUARDS;
		if (mode === undefined) delete process.env.KIT_C3_SKIP_GUARDS; else process.env.KIT_C3_SKIP_GUARDS = mode;
		try { return body(); } finally { if (saved === undefined) delete process.env.KIT_C3_SKIP_GUARDS; else process.env.KIT_C3_SKIP_GUARDS = saved; }
	};
	const held = [
		'echo {} > "$(git rev-parse --git-common-dir)/c3-test-skip-rollback.json"',
		'D=.git; echo {} > $D/c3-test-skip-rollback.json',
		'echo {} > "$(git rev-parse --git-dir)/notes.json"',
		'cp seed.json $ROOT/.git/notes.json',
	];
	withMode('enforce', () => {
		const faults = [];
		for (const command of held) {
			const out = judge(command);
			if (!out || !out.held) faults.push(`not held: ${command}`);
			else if (Buffer.byteLength(out.held.reason) > 160 || /[^\x00-\x7f]/.test(out.held.reason)) faults.push(`bad words: ${out.held.reason}`);
		}
		assert.deepEqual(faults, []);
		assert.deepEqual(judge(held[0]), judge(held[0]), 'repeat: the same command gets the same answer');
		// Controls: a plain write, and a built target outside the git folder, pass with 0 B.
		assert.equal(judge('echo x > notes.txt'), null);
		assert.equal(judge('echo x > $OUT/notes.txt'), null);
	});
	// Shadow mode keeps the old answer: with no gate lock a built target is not this hold's.
	withMode(undefined, () => { for (const command of held) assert.equal(judge(command), null, `shadow: ${command}`); });
});

// why: catches Python skips hidden by an aliased SkipTest, a Unicode alias that \b cannot end, an import split by a backslash continuation, or an import from unittest.case or _pytest.outcomes, so a skip lands with no reason (sweep R2-F3)
test('R2-F3: aliased SkipTest, Unicode plain aliases, continued imports and the defining modules are read as skips', () => {
	const wrRule = createRequire(import.meta.url)('../user/kit-hooks/why-rule.cjs');
	const faultsOf = (text) => wrRule.lintNonJs(text, { file: 'tests/test_a.py' }).faults;
	const bad = {
		'raise an aliased SkipTest': ['from unittest import SkipTest as ST\ndef test_a():\n    raise ST("later")\n', 3],
		'a Unicode plain alias': ['from unittest import skip as sk\u00e9\n@sk\u00e9("x")\ndef test_a(): pass\n', 2],
		'a backslash-continued import': ['from unittest import \\\n    skip as s\n@s("x")\ndef test_a(): pass\n', 3],
		'from unittest.case': ['from unittest.case import skip as s\n@s("x")\ndef test_a(): pass\n', 2],
		'import unittest.case as a module alias': ['import unittest.case as uc\n@uc.skip("x")\ndef test_a(): pass\n', 2],
		'from _pytest.outcomes': ['from _pytest.outcomes import skip as s\ndef test_a():\n    s("later")\n', 3],
	};
	const faults = [];
	for (const [label, [text, line]] of Object.entries(bad)) {
		let got = [];
		try { got = faultsOf(text); } catch (e) { faults.push(`${label} threw ${e.message}`); continue; }
		if (!got.some((f) => f.startsWith(`line ${line}:`))) faults.push(`${label}: line ${line} not held: ${JSON.stringify(got)}`);
	}
	const fine = {
		'a name that only starts with the SkipTest alias': 'from unittest import SkipTest as ST\ndef test_a():\n    STX = 1\n    raise STX\n',
		'a Unicode alias used as a longer name': 'from unittest import skip as sk\u00e9\ndef test_a():\n    sk\u00e9x = 1\n',
		'a backslash continuation in plain code': 'x = 1 + \\\n    2\ndef test_a(): pass\n',
	};
	for (const [label, text] of Object.entries(fine)) {
		let got = [];
		try { got = faultsOf(text); } catch (e) { faults.push(`${label} threw ${e.message}`); continue; }
		// The import line itself is read as a use of the alias (an older reading kept as is); no later line may be held.
		if (got.some((f) => !f.startsWith('line 1:'))) faults.push(`${label} held a use line: ${JSON.stringify(got)}`);
	}
	assert.deepEqual(faults, []);
});
