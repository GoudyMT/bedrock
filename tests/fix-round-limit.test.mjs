// NEW-4 (build 4, unit U5): one retry ledger and one number for every fix loop. The bounds file caps fix rounds, CI-fix
// rounds and debug tries at 2 and a bake-off at 1; loop.mjs, ci-fix.mjs and the ci-fix hook all write the same rows to
// <git common dir>/kit-fix-rounds.jsonl ({at, runId, logicalId, kind, attempt, limit, source}), so a count carries across
// commits and threads. One CI run is one round however many findings it holds. loop.mjs runs in a copy of the project's
// .claude folder inside a throwaway repo; ci-fix.mjs and the hook run on a throwaway repo with a red CI state.
import { test } from './harness.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import kitTemp from '../project/.claude/kit-temp.cjs';

kitTemp.sessionRoot();
const SID = '0aaaaaaa-1bbb-2ccc-3ddd-4eeeeeeeeeee';
const CI_FIX = path.resolve('user/kit-tools/ci-fix.mjs');
const HOOK = path.resolve('user/kit-hooks/ci-fix.cjs');
const VERSION = '1.51.4';
const ITEM_A = { n: 1, key: 'unit-tests (0)::fails thing', shape: 'test', job: 'unit-tests (0)', step: 'Run tests', file: 'tests/foo.test.mjs', line: 12, name: 'fails thing', message: 'expected 2 got 3', kind: 'diagnose' };
const ITEM_B = { n: 2, key: 'windows-tests::slow thing', shape: 'test', job: 'windows-tests', step: 'Run tests', file: 'tests/bar.test.mjs', line: 3, name: 'slow thing', message: 'expected 1 got 4', kind: 'diagnose' };
const ITEM_C = { n: 3, key: 'lint-job::style thing', shape: 'test', job: 'lint-job', step: 'Run lint', file: 'tests/baz.test.mjs', line: 7, name: 'style thing', message: 'expected 5 got 6', kind: 'diagnose' };
const SIX ='repair the parser so the edge passes';
const MAX_ROW = 512;

const isolatedEnv = () => {
	const home = kitTemp.makeTemp('fix-round-home-');
	const config = path.join(home, '.claude');
	// watch-off keeps an escalation from raising a desktop alert on the machine that runs the tests
	fs.mkdirSync(path.join(config, 'kit-watch'), { recursive: true });
	fs.writeFileSync(path.join(config, 'kit-watch', 'watch-off'), '');
	return { ...process.env, HOME: home, USERPROFILE: home, CLAUDE_CONFIG_DIR: config, KIT_CLAUDE_HOME: config, GIT_AUTHOR_NAME: 'T', GIT_AUTHOR_EMAIL: 't@example.com', GIT_COMMITTER_NAME: 'T', GIT_COMMITTER_EMAIL: 't@example.com' };
};
function git(cwd, args) {
	const r = spawnSync('git', args, { cwd, env: isolatedEnv(), encoding: 'utf8' });
	assert.equal(r.status, 0, `git ${args.join(' ')}: ${r.stderr}`);
	return r.stdout.trim();
}
const write = (root, rel, text) => { fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true }); fs.writeFileSync(path.join(root, rel), text); };
const readRows = (file) => (fs.existsSync(file) ? fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)) : []);

// A repo with the project's .claude folder copied in (loop.mjs reads its own folder's bounds file and keeps its log in this
// repo's git folder), the session the prompt hook records, and one run started.
function loopRepo() {
	const dir = kitTemp.makeTemp('fix-round-loop-');
	git(dir, ['init', '-q', '-b', 'main']);
	const src = path.resolve('project/.claude');
	fs.mkdirSync(path.join(dir, '.claude'));
	for (const e of fs.readdirSync(src, { withFileTypes: true })) if (e.isFile()) fs.copyFileSync(path.join(src, e.name), path.join(dir, '.claude', e.name));
	fs.writeFileSync(path.join(dir, '.git', 'kit-loop-session'), SID);
	const cfg = kitTemp.makeTemp('fix-round-cfg-');
	const r = { dir, cfg };
	assert.equal(loop(r, ['start', 'K1']).status, 0, 'a run starts on the shipped bounds file');
	return r;
}
const loop = ({ dir, cfg }, args) => spawnSync(process.execPath, [path.join(dir, '.claude', 'loop.mjs'), ...args], { cwd: dir, encoding: 'utf8', env: { ...process.env, CLAUDE_CONFIG_DIR: cfg, CLAUDE_CODE_SESSION_ID: SID } });
const count = (r, counter, unit) => loop(r, ['count', counter, '--unit', unit]);
const ledger = ({ dir }) => readRows(path.join(dir, '.git', 'kit-fix-rounds.jsonl'));
const runIdOf = ({ dir }) => readRows(path.join(dir, '.git', 'kit-loop.jsonl')).find((e) => e.kind === 'start').run;

// A repo for ci-fix.mjs and the hook: the kit's VERSION, two source files, and a settled red CI state for HEAD at `run` that
// lists items A and B. `rounds` seeds the ledger with one ciFix row per earlier run. `diagnosed` writes the cifix line of
// item A for the state's run.
function ciRepo({ run = 200, rounds = [], diagnosed = false } = {}) {
	const root = kitTemp.makeTemp('fix-round-ci-');
	git(root, ['init', '-q', '-b', 'main']);
	git(root, ['remote', 'add', 'origin', 'https://github.com/o/r.git']);
	write(root, 'VERSION', `${VERSION}\n`);
	write(root, 'src/a.mjs', '// a\n');
	write(root, 'tests/foo.test.mjs', "test('x', () => {});\n");
	write(root, `docs/builds/${VERSION}.json`, `${JSON.stringify({ version: VERSION })}\n`);
	git(root, ['add', '-A']);
	git(root, ['commit', '-q', '-m', 'base']);
	const head = git(root, ['rev-parse', 'HEAD']);
	const common = git(root, ['rev-parse', '--path-format=absolute', '--git-common-dir']);
	setRun(root, run);
	if (rounds.length) {
		const rows = rounds.map((r, i) => ({ at: '2026-12-03T00:00:00.000Z', runId: String(r), logicalId: ITEM_A.key, kind: 'ciFix', attempt: i + 1, limit: 2, source: 'ci-fix' }));
		fs.writeFileSync(path.join(common, 'kit-fix-rounds.jsonl'), rows.map((x) => JSON.stringify(x)).join('\n') + '\n');
	}
	if (diagnosed) write(root, `docs/builds/${VERSION}.cifix.jsonl`, [ITEM_A, ITEM_B, ITEM_C].map((item) => JSON.stringify({ run, key: item.key, cause: 'code', fix: SIX, files: ['src/a.mjs'], attempt: 1 })).join('\n') + '\n');
	return { root, head, common };
}
// The red CI state for HEAD at a run number.
function setRun(root, run) {
	const common = git(root, ['rev-parse', '--path-format=absolute', '--git-common-dir']);
	const head = git(root, ['rev-parse', 'HEAD']);
	fs.writeFileSync(path.join(common, 'kit-ci-state.json'), JSON.stringify({ sha: head, run, verdict: 'red', settled: true, failed: [ITEM_A, ITEM_B, ITEM_C], at: '2026-12-03T00:00:00.000Z' }));
}
const diagnose = (root, n, files = 'src/a.mjs') => spawnSync(process.execPath, [CI_FIX, 'diagnose', String(n), '--cause', 'code', '--fix', SIX, '--files', files], { cwd: root, encoding: 'utf8', env: isolatedEnv() });
const ciRows = ({ common }) => readRows(path.join(common, 'kit-fix-rounds.jsonl')).filter((r) => r.kind === 'ciFix');
const cifixFile = ({ root }) => path.join(root, 'docs', 'builds', `${VERSION}.cifix.jsonl`);

// The hook's check on one Edit of a source file, in a child process, as tests/ci-fix-hook.test.mjs runs it.
function hookEdit({ root }, file = 'src/a.mjs') {
	assert.ok(fs.existsSync(HOOK), 'ci-fix.cjs is missing');
	const script = "const m = require(process.env.KIT_TEST_HOOK); const i = JSON.parse(require('fs').readFileSync(0, 'utf8')); const out = m.check(i); process.stdout.write(JSON.stringify(out === undefined ? null : out));";
	const input = { hook_event_name: 'PreToolUse', tool_name: 'Edit', tool_input: { file_path: `${root}/${file}`, old_string: 'x', new_string: 'y' }, cwd: root };
	const r = spawnSync(process.execPath, ['-e', script], { input: JSON.stringify(input), cwd: root, encoding: 'utf8', env: { ...isolatedEnv(), KIT_TEST_HOOK: HOOK } });
	assert.equal(r.status, 0, `ci-fix.cjs check ran: ${r.stderr}`);
	const d = JSON.parse(r.stdout);
	return { deny: !!d && !!d.hookSpecificOutput && d.hookSpecificOutput.permissionDecision === 'deny', why: (d && d.hookSpecificOutput && d.hookSpecificOutput.permissionDecisionReason) || '' };
}

// why: catches a cap that stays at the old numbers, or a counter with no limit, so a loop runs past two rounds unseen
test('NEW-4 bounds.json sets unified limits fixRound 2, ciFix 2, debugTries 2, bakeoff 1 and loop.mjs preserves planted invariants', () => {
	const shipped = JSON.parse(fs.readFileSync(path.resolve('project/.claude/bounds.json'), 'utf8'));
	assert.deepEqual(shipped.limits, { fixRound: 2, canaryMiss: 2, gateRerun: 2, visual: 3, ciFix: 2, debugTries: 2, bakeoff: 1 }, "the owner's unified caps");
	// A fix round halts on its second count, per unit, and one unit by any spelling (case, a trailing space) is one count.
	const fix = loopRepo();
	assert.equal(count(fix, 'fix-round', 'U1').status, 0, 'the first fix round');
	assert.equal(count(fix, 'fix-round', 'U2').status, 0, 'another unit has its own count');
	assert.equal(count(fix, 'fix-round', 'u1 ').status, 3, 'the second round of one unit, by another spelling, halts');
	// The same two-round stop for a CI-fix round and for a debug try.
	const ci = loopRepo();
	assert.equal(loop(ci, ['count', 'ci-fix']).status, 0, 'the first ci-fix round');
	assert.equal(loop(ci, ['count', 'ci-fix']).status, 3, 'the second ci-fix round halts');
	const dbg = loopRepo();
	assert.equal(count(dbg, 'debug-tries', 'U1').status, 0, 'the first debug try');
	assert.equal(count(dbg, 'debug-tries', 'U1').status, 3, 'the second debug try halts');
	// A bake-off is one round: the first count already halts.
	const bake = loopRepo();
	const first = count(bake, 'bakeoff', 'U1');
	assert.equal(first.status, 3, `the first bake-off round halts: ${first.stdout}`);
	assert.match(first.stdout, /LOOP STOP/, 'a halt prints the stop card');
});

// why: catches a count that lives only in one thread's memory, so a fix loop restarts at zero in the next commit or run
test('loop.mjs, ci-fix.cjs, and ci-fix.mjs persist unified counts to kit-fix-rounds.jsonl and deduplicate multi-finding CI runs', () => {
	// loop.mjs: one row per count, in the shape of the ledger's format contract, tagged source loop.
	const fix = loopRepo();
	count(fix, 'fix-round', 'U1');
	count(fix, 'fix-round', 'U2');
	count(fix, 'fix-round', 'u1 ');
	const rows = ledger(fix);
	assert.equal(rows.length, 3, `one row per fix-round count: ${JSON.stringify(rows)}`);
	assert.deepEqual(rows.map((r) => [r.kind, r.attempt, r.limit, r.source]), [['fixRound', 1, 2, 'loop'], ['fixRound', 1, 2, 'loop'], ['fixRound', 2, 2, 'loop']]);
	assert.equal(rows[0].logicalId, rows[2].logicalId, 'one unit by any spelling is one logical id');
	assert.notEqual(rows[0].logicalId, rows[1].logicalId, 'another unit is another logical id');
	for (const r of rows) {
		assert.ok(typeof r.logicalId === 'string' && r.logicalId !== '', 'a row names what it counts');
		assert.equal(r.runId, runIdOf(fix), "a row carries the loop run's id");
		assert.ok(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z$/.test(r.at), 'a row carries a time');
		assert.ok(Buffer.byteLength(JSON.stringify(r)) <= MAX_ROW, 'a row fits the 512 byte line');
	}
	const bake = loopRepo();
	count(bake, 'bakeoff', 'U1');
	assert.deepEqual(ledger(bake).map((r) => [r.kind, r.attempt, r.limit, r.source]), [['bakeoff', 1, 1, 'loop']], 'a bake-off row carries its limit of 1');
	const ci = loopRepo();
	loop(ci, ['count', 'ci-fix']);
	loop(ci, ['count', 'ci-fix']);
	assert.deepEqual(ledger(ci).map((r) => [r.kind, r.attempt, r.limit, r.source]), [['ciFix', 1, 2, 'loop'], ['ciFix', 2, 2, 'loop']]);

	// ci-fix.mjs: two findings diagnosed in one CI run are one round, one row.
	const repo = ciRepo({ run: 200 });
	assert.equal(diagnose(repo.root, 1).status, 0, 'item 1 is diagnosed');
	assert.equal(diagnose(repo.root, 2, 'src/a.mjs').status, 0, 'item 2 of the same run is diagnosed');
	const mine = ciRows(repo);
	assert.equal(mine.length, 1, `two findings of one run are one round: ${JSON.stringify(mine)}`);
	assert.deepEqual([mine[0].runId, mine[0].attempt, mine[0].limit, mine[0].source], ['200', 1, 2, 'ci-fix']);
	assert.ok(Buffer.byteLength(JSON.stringify(mine[0])) <= MAX_ROW, 'the row fits the 512 byte line');
	// A later red run is the next round, and still one row for its findings.
	setRun(repo.root, 300);
	assert.equal(diagnose(repo.root, 3, 'src/a.mjs').status, 0, 'a new finding of the next run');
	assert.deepEqual(ciRows(repo).map((r) => [r.runId, r.attempt]), [['200', 1], ['300', 2]]);
});

// why: catches a CI-fix cap that counts per finding or per commit, so a third red run is fixed with no owner and the loop never stops
test('ci-fix.cjs and ci-fix.mjs enforce the unified 2-round ciFix cap across commits using kit-fix-rounds.jsonl while keeping later-run escalate alerts', () => {
	// ci-fix.mjs: two rounds are on the ledger (runs 100 and 200), so a finding of run 300 is not diagnosed.
	const capped = ciRepo({ run: 300, rounds: [100, 200] });
	const refused = diagnose(capped.root, 1);
	assert.equal(refused.status, 1, `a third round is refused: ${refused.stdout}`);
	assert.match(refused.stderr, /\b2 rounds\b/, 'the refusal names the cap');
	assert.ok(!fs.existsSync(cifixFile(capped)), 'a refused diagnosis writes no cifix line');
	assert.equal(ciRows(capped).length, 2, 'a refused diagnosis adds no ledger row');
	// A finding of a round already on the ledger is still that round, so it is not refused.
	setRun(capped.root, 200);
	assert.equal(diagnose(capped.root, 1).status, 0, 'another finding of run 200');
	assert.equal(ciRows(capped).length, 2, 'run 200 is still one row');
	// Control: with one earlier round, run 300 is the second round and is allowed.
	const open = ciRepo({ run: 300, rounds: [100] });
	assert.equal(diagnose(open.root, 1).status, 0, 'the second round is allowed');
	assert.deepEqual(ciRows(open).map((r) => [r.runId, r.attempt]), [['100', 1], ['300', 2]]);

	// ci-fix.cjs: an edit under a diagnosis written by hand for a third round is held for the owner and logged; the same
	// edit with one earlier round goes through.
	const heldRepo = ciRepo({ run: 300, rounds: [100, 200], diagnosed: true });
	const held = hookEdit(heldRepo);
	assert.ok(held.deny, 'an edit of a third round is held');
	assert.match(held.why, /\b2 rounds\b/, `the hold names the cap: ${held.why}`);
	assert.match(held.why, /owner/i, 'the hold is the owner\'s');
	const logged = readRows(path.join(heldRepo.common, 'kit-guard-open.log')).filter((r) => r.hook === 'ci-fix');
	assert.ok(logged.some((r) => /\b2 rounds\b/.test(String(r.cause || ''))), `the hold is logged: ${JSON.stringify(logged)}`);
	const okRepo = ciRepo({ run: 300, rounds: [100], diagnosed: true });
	assert.ok(!hookEdit(okRepo).deny, 'the second round edits its diagnosed file');

	// A linked worktree shares the one ledger: a round taken in either checkout is a round of both, so two checkouts of one repo
	// cannot take two rounds each.
	const shared = ciRepo({ run: 100 });
	const linked = path.join(kitTemp.makeTemp('fix-round-wt-'), 'wt');
	git(shared.root, ['worktree', 'add', '-q', '-b', 'wt-branch', linked]);
	assert.equal(path.resolve(git(linked, ['rev-parse', '--path-format=absolute', '--git-common-dir'])), path.resolve(shared.common), 'the worktree shares the common git folder');
	assert.equal(diagnose(shared.root, 1).status, 0, 'run 100 is diagnosed in the main checkout');
	setRun(shared.root, 200);
	assert.equal(diagnose(linked, 1).status, 0, 'run 200 is diagnosed in the linked worktree');
	assert.deepEqual(ciRows(shared).map((r) => [r.runId, r.attempt]), [['100', 1], ['200', 2]], 'one ledger holds the rows of both checkouts');
	setRun(shared.root, 300);
	for (const [where, root] of [['main checkout', shared.root], ['linked worktree', linked]]) {
		const third = diagnose(root, 1);
		assert.equal(third.status, 1, `a third round from the ${where} is refused: ${third.stdout}`);
		assert.match(third.stderr, /\b2 rounds\b/, `the ${where} refusal names the cap`);
	}
	assert.equal(ciRows(shared).length, 2, 'a refused third round adds no row');
});

// why: catches a ci-green count that resets the ciFix cap while CI is red or unread, and a folder read as an empty ledger, so a loop runs past its cap.
test('loop.mjs count ci-green writes its reset row only beside a verified green kit-ci-state.json, and a folder at kit-fix-rounds.jsonl refuses a count', () => {
	const GREEN_AT = '2026-12-03T00:00:00.000Z';
	const rowsIn = (repo) => readRows(path.join(repo.common, 'kit-fix-rounds.jsonl'));
	// A ciRepo that also holds a copy of the project's .claude folder and one started loop run, so loop.mjs counts beside ci-fix.mjs.
	const withLoop = (repo) => {
		const src = path.resolve('project/.claude');
		fs.mkdirSync(path.join(repo.root, '.claude'));
		for (const e of fs.readdirSync(src, { withFileTypes: true })) if (e.isFile()) fs.copyFileSync(path.join(src, e.name), path.join(repo.root, '.claude', e.name));
		fs.writeFileSync(path.join(repo.common, 'kit-loop-session'), SID);
		const run = { dir: repo.root, cfg: kitTemp.makeTemp('fix-round-cfg-') };
		assert.equal(loop(run, ['start', 'K1']).status, 0, 'a run starts');
		return run;
	};
	// 1. Control: a settled green state for HEAD resets the cap, and the next red run is attempt 1 again.
	const green = ciRepo({ run: 400, rounds: [100, 200] });
	const greenLoop = withLoop(green);
	fs.writeFileSync(path.join(green.common, 'kit-ci-state.json'), JSON.stringify({ sha: green.head, run: 400, verdict: 'green', settled: true, failed: [], at: GREEN_AT }));
	const counted = loop(greenLoop, ['count', 'ci-green']);
	assert.equal(counted.status, 0, `a green count is taken: ${counted.stdout}${counted.stderr}`);
	const resets = rowsIn(green).filter((r) => r.kind === 'reset');
	assert.equal(resets.length, 1, `a verified green writes one reset row: ${JSON.stringify(rowsIn(green))}`);
	assert.equal(resets[0].logicalId, 'ciFix');
	setRun(green.root, 500);
	const next = diagnose(green.root, 1);
	assert.equal(next.status, 0, `a red run after a green is a new streak: ${next.stdout}${next.stderr}`);
	assert.deepEqual(ciRows(green).map((r) => [r.runId, r.attempt]), [['100', 1], ['200', 2], ['500', 1]]);
	// 2. Two rounds are used and CI is still red: the count writes no reset row, and a third round is still refused.
	const red = ciRepo({ run: 300, rounds: [100, 200] });
	const redLoop = withLoop(red);
	loop(redLoop, ['count', 'ci-green']);
	assert.deepEqual(rowsIn(red).map((r) => r.kind), ['ciFix', 'ciFix'], `a red state reset the cap: ${JSON.stringify(rowsIn(red))}`);
	// 3. The same with no CI state at all.
	fs.rmSync(path.join(red.common, 'kit-ci-state.json'));
	loop(redLoop, ['count', 'ci-green']);
	assert.deepEqual(rowsIn(red).map((r) => r.kind), ['ciFix', 'ciFix'], `a missing state reset the cap: ${JSON.stringify(rowsIn(red))}`);
	setRun(red.root, 300);
	const third = diagnose(red.root, 1);
	assert.equal(third.status, 1, `a third round is still refused: ${third.stdout}`);
	assert.match(third.stderr, /\b2 rounds\b/, 'the refusal names the cap');
	// 3b. A state that is no settled green of this HEAD never ends the streak, whatever the thread counts: each is refused, no reset
	// row is written, and a third round is still refused.
	const notGreen = ciRepo({ run: 300, rounds: [100, 200] });
	const notGreenLoop = withLoop(notGreen);
	const statePath = path.join(notGreen.common, 'kit-ci-state.json');
	const variants = {
		'a green of another commit': () => fs.writeFileSync(statePath, JSON.stringify({ sha: 'a'.repeat(40), run: 400, verdict: 'green', settled: true, failed: [], at: GREEN_AT })),
		'a green that has not settled': () => fs.writeFileSync(statePath, JSON.stringify({ sha: notGreen.head, run: 400, verdict: 'green', settled: false, failed: [], at: GREEN_AT })),
		'a provisional green': () => fs.writeFileSync(statePath, JSON.stringify({ sha: notGreen.head, run: 400, verdict: 'green', settled: true, provisional: true, failed: [], at: GREEN_AT })),
		'a state that is not JSON': () => fs.writeFileSync(statePath, '{"sha": '),
		'a folder where the state sits': () => fs.mkdirSync(statePath),
	};
	for (const [what, plant] of Object.entries(variants)) {
		fs.rmSync(statePath, { recursive: true, force: true });
		plant();
		const tried = loop(notGreenLoop, ['count', 'ci-green']);
		assert.equal(tried.status, 1, `ci-green beside ${what}: ${tried.stdout}${tried.stderr}`);
		assert.deepEqual(rowsIn(notGreen).map((r) => r.kind), ['ciFix', 'ciFix'], `${what} wrote a reset row: ${JSON.stringify(rowsIn(notGreen))}`);
	}
	fs.rmSync(statePath, { recursive: true, force: true });
	setRun(notGreen.root, 300);
	const stillThird = diagnose(notGreen.root, 1);
	assert.equal(stillThird.status, 1, `a third round after the refused ci-green counts: ${stillThird.stdout}`);
	assert.match(stillThird.stderr, /\b2 rounds\b/, 'the refusal names the cap');
	// 4. A folder where the ledger sits is an unreadable ledger, not an empty one: the count is refused and nothing is written.
	const folder = loopRepo();
	fs.mkdirSync(path.join(folder.dir, '.git', 'kit-fix-rounds.jsonl'));
	const stuck = count(folder, 'fix-round', 'U1');
	assert.equal(stuck.status, 1, `a count past a folder ledger: ${stuck.stdout}${stuck.stderr}`);
	assert.match(stuck.stdout, /refused/, 'the refusal is the loop\'s own, not a crash');
	assert.match(stuck.stdout, /kit-fix-rounds/, 'the refusal names the ledger');
	const counts = readRows(path.join(folder.dir, '.git', 'kit-loop.jsonl')).filter((e) => e.kind === 'count');
	assert.equal(counts.length, 0, `a refused count wrote a log row: ${JSON.stringify(counts)}`);
	// 5. Every ledger line the readers refuse holds ci-fix.mjs: no diagnosis, no cifix line, and the refusal names the ledger. A
	// folder where the ledger sits is held the same way.
	const GOOD = { at: GREEN_AT, runId: '100', logicalId: ITEM_A.key, kind: 'ciFix', attempt: 1, limit: 2, source: 'ci-fix' };
	const without = (k) => { const o = { ...GOOD }; delete o[k]; return o; };
	const invalid = {
		'an attempt under 1': JSON.stringify({ ...GOOD, attempt: 0 }),
		'a fractional attempt': JSON.stringify({ ...GOOD, attempt: 1.5 }),
		'a text attempt': JSON.stringify({ ...GOOD, attempt: '1' }),
		'a missing key': JSON.stringify(without('logicalId')),
		'an extra key': JSON.stringify({ ...GOOD, extra: 1 }),
		'an empty at': JSON.stringify({ ...GOOD, at: '' }),
		'an empty runId': JSON.stringify({ ...GOOD, runId: '' }),
		'a blank source': JSON.stringify({ ...GOOD, source: '  ' }),
		'a line that is not an object': '[1, 2]',
		'a line that is not JSON': 'not json',
	};
	for (const [what, text] of Object.entries(invalid)) {
		const bad = ciRepo({ run: 300 });
		fs.writeFileSync(path.join(bad.common, 'kit-fix-rounds.jsonl'), `${text}\n`);
		const tried = diagnose(bad.root, 1);
		assert.equal(tried.status, 1, `diagnose beside ${what}: ${tried.stdout}${tried.stderr}`);
		assert.match(tried.stderr, /kit-fix-rounds/, `the refusal for ${what} names the ledger`);
		assert.ok(!fs.existsSync(cifixFile(bad)), `${what} still wrote a cifix line`);
	}
	const folderLedger = ciRepo({ run: 300 });
	fs.mkdirSync(path.join(folderLedger.common, 'kit-fix-rounds.jsonl'));
	assert.equal(diagnose(folderLedger.root, 1).status, 1, 'diagnose beside a folder ledger is refused');
	// The hook holds an edit of a diagnosed red repo beside the same ledgers, and logs the hold.
	for (const [what, text] of [['an attempt under 1', invalid['an attempt under 1']], ['a line that is not an object', invalid['a line that is not an object']]]) {
		const heldBad = ciRepo({ run: 300, diagnosed: true });
		fs.writeFileSync(path.join(heldBad.common, 'kit-fix-rounds.jsonl'), `${text}\n`);
		const hold = hookEdit(heldBad);
		assert.ok(hold.deny, `an edit beside ${what} is held`);
		assert.match(hold.why, /kit-fix-rounds/, `the hold for ${what} names the ledger: ${hold.why}`);
		const logged = readRows(path.join(heldBad.common, 'kit-guard-open.log')).filter((r) => r.hook === 'ci-fix');
		assert.ok(logged.some((r) => /kit-fix-rounds/.test(String(r.cause || ''))), `the hold for ${what} is logged: ${JSON.stringify(logged)}`);
	}
});

// why: catches a ci-green count taken with no settled green state, a ci-fix count that ignores the shared ledger, and a folder at the ledger read as empty, so a red streak is reset by a word and the cap is bypassed (F4.1)
test('F4.1 loop.mjs refuses ci-green with no green state and counts ci-fix against the shared ledger, and a folder at kit-fix-rounds.jsonl holds ci-fix.mjs and the hook', () => {
	const rowsIn = (repo) => readRows(path.join(repo.common, 'kit-fix-rounds.jsonl'));
	const withLoop = (repo) => {
		const src = path.resolve('project/.claude');
		fs.mkdirSync(path.join(repo.root, '.claude'));
		for (const e of fs.readdirSync(src, { withFileTypes: true })) if (e.isFile()) fs.copyFileSync(path.join(src, e.name), path.join(repo.root, '.claude', e.name));
		fs.writeFileSync(path.join(repo.common, 'kit-loop-session'), SID);
		const run = { dir: repo.root, cfg: kitTemp.makeTemp('fix-round-cfg-') };
		assert.equal(loop(run, ['start', 'K1']).status, 0, 'a run starts');
		return run;
	};
	const loopCounts = (repo) => readRows(path.join(repo.common, 'kit-loop.jsonl')).filter((e) => e.kind === 'count');
	// 1. A red state: the ci-green count is refused flat and writes nothing, in the loop log or the ledger.
	const red = ciRepo({ run: 300, rounds: [100, 200] });
	const redLoop = withLoop(red);
	const refused = loop(redLoop, ['count', 'ci-green']);
	assert.equal(refused.status, 1, `ci-green beside a red state: ${refused.stdout}${refused.stderr}`);
	assert.match(refused.stdout, /refused: ci-green.*settled green.*HEAD/, 'the refusal says what is missing');
	assert.equal(loopCounts(red).length, 0, `a refused ci-green wrote a count row: ${JSON.stringify(loopCounts(red))}`);
	assert.deepEqual(rowsIn(red).map((r) => r.kind), ['ciFix', 'ciFix'], 'a refused ci-green adds no ledger row');
	// 2. Two ciFix rounds are on the ledger: the next ci-fix count halts, though this loop log counts only one.
	const capped = ciRepo({ run: 300, rounds: [100, 200] });
	const cappedLoop = withLoop(capped);
	const halted = loop(cappedLoop, ['count', 'ci-fix']);
	assert.equal(halted.status, 3, `a ci-fix count past two ledger rounds: ${halted.stdout}${halted.stderr}`);
	assert.match(halted.stdout, /LOOP STOP/, 'the halt prints the stop card');
	// 3. A folder where the ledger sits is no empty ledger: ci-fix.mjs refuses to diagnose and the hook holds the edit.
	const folder = ciRepo({ run: 300 });
	fs.mkdirSync(path.join(folder.common, 'kit-fix-rounds.jsonl'));
	const stuck = diagnose(folder.root, 1);
	assert.equal(stuck.status, 1, `diagnose past a folder ledger: ${stuck.stdout}${stuck.stderr}`);
	assert.match(stuck.stderr, /kit-fix-rounds/, 'the refusal names the ledger');
	assert.ok(!fs.existsSync(cifixFile(folder)), 'a refused diagnosis writes no cifix line');
	const heldRepo = ciRepo({ run: 300, diagnosed: true });
	fs.mkdirSync(path.join(heldRepo.common, 'kit-fix-rounds.jsonl'));
	const held = hookEdit(heldRepo);
	assert.ok(held.deny, 'an edit beside a folder ledger is held');
	assert.match(held.why, /kit-fix-rounds/, `the hold names the ledger: ${held.why}`);
});

// why: guard proof: ci-fix.mjs caps ledger rows, takes over stale kit-fix-rounds.lock, and reads the ciFix cap from bounds.json (F4.3)
// planted: {"file":"user/kit-tools/ci-fix.mjs","was":"{ fs.unlinkSync(lock); continue; }","to":"{ break; }"}
test('F4.3 ci-fix.mjs keeps every ledger row inside 512 bytes, appends under kit-fix-rounds.lock, and reads the ciFix cap from bounds.json in ci-fix.mjs and the hook', async () => {
	const { spawn } = await import('node:child_process');
	const withKey = (repo, key) => {
		const state = JSON.parse(fs.readFileSync(path.join(repo.common, 'kit-ci-state.json'), 'utf8'));
		state.failed[0] = { ...state.failed[0], key };
		fs.writeFileSync(path.join(repo.common, 'kit-ci-state.json'), JSON.stringify(state));
	};
	const lines = (repo) => {
		const file = path.join(repo.common, 'kit-fix-rounds.jsonl');
		assert.ok(fs.existsSync(file), 'diagnose writes kit-fix-rounds.jsonl');
		return fs.readFileSync(file, 'utf8').split('\n').filter(Boolean);
	};
	// 1. A key of 200 CJK letters (3 bytes each) and a key of 200 quotes (escaped to 2 bytes each) both give a row that fits.
	for (const key of ['\u8bd5'.repeat(200), '"'.repeat(200)]) {
		const repo = ciRepo({ run: 200 });
		withKey(repo, key);
		const made = diagnose(repo.root, 1);
		assert.equal(made.status, 0, `a long key is diagnosed: ${made.stdout}${made.stderr}`);
		const rows = lines(repo);
		assert.equal(rows.length, 1, 'one round, one row');
		assert.ok(Buffer.byteLength(rows[0]) <= MAX_ROW, `the row is ${Buffer.byteLength(rows[0])} bytes`);
		const row = JSON.parse(rows[0]);
		assert.ok(row.logicalId !== '' && key.startsWith(row.logicalId), 'the logical id is a cut of the key');
		// The next run is read past that row, so the ledger is still one the readers trust.
		setRun(repo.root, 300);
		assert.equal(diagnose(repo.root, 1).status, 0, 'a later run reads the cut row');
	}
	// 2. A lock held by a live writer stops a diagnosis and writes nothing; a dead writer's old lock is taken over and removed.
	const held = ciRepo({ run: 200 });
	const lock = path.join(held.common, 'kit-fix-rounds.lock');
	fs.writeFileSync(lock, '');
	const busy = diagnose(held.root, 1);
	assert.equal(busy.status, 1, `a diagnosis beside a held lock: ${busy.stdout}${busy.stderr}`);
	assert.match(busy.stderr, /kit-fix-rounds\.lock/, 'the refusal names the lock');
	assert.equal(ciRows(held).length, 0, 'a refused diagnosis adds no ledger row');
	assert.ok(fs.existsSync(lock), 'a live writer\'s lock is left alone');
	const old = fs.statSync(lock).mtimeMs / 1000 - 600;
	fs.utimesSync(lock, old, old);
	assert.equal(diagnose(held.root, 1).status, 0, 'a stale lock is taken over');
	assert.ok(!fs.existsSync(lock), 'the lock is removed when the diagnosis ends');
	assert.equal(ciRows(held).length, 1, 'one row after the takeover');
	// Control: diagnoses of one run started together leave one round on the ledger and no lock behind.
	const race = ciRepo({ run: 200 });
	const kids = [1, 2, 1, 2, 1, 2].map((n) => new Promise((resolve) => {
		const k = spawn(process.execPath, [CI_FIX, 'diagnose', String(n), '--cause', 'code', '--fix', SIX, '--files', 'src/a.mjs'], { cwd: race.root, env: isolatedEnv() });
		k.on('close', resolve);
	}));
	{
		const codes = await Promise.all(kids);
		assert.ok(codes.every((c) => c === 0), `every parallel diagnosis ends well: ${codes}`);
		assert.equal(ciRows(race).length, 1, `one round for one run: ${JSON.stringify(ciRows(race))}`);
		assert.ok(!fs.existsSync(path.join(race.common, 'kit-fix-rounds.lock')), 'no lock is left behind');
		// 3. The cap follows limits.ciFix of the project's bounds file: 3 lets a third round in and holds a fourth; a bad value is 2.
		const bounds = (repo, limits) => { write(repo.root, '.claude/bounds.json', JSON.stringify({ limits })); };
		const three = ciRepo({ run: 300, rounds: [100, 200] });
		bounds(three, { ciFix: 3 });
		assert.equal(diagnose(three.root, 1).status, 0, 'a third round under a cap of 3');
		setRun(three.root, 400);
		const fourth = diagnose(three.root, 1);
		assert.equal(fourth.status, 1, `a fourth round under a cap of 3: ${fourth.stdout}`);
		assert.match(fourth.stderr, /\b3 rounds\b/, 'the refusal names the cap of 3');
		const bad = ciRepo({ run: 300, rounds: [100, 200] });
		bounds(bad, { ciFix: 0 });
		assert.equal(diagnose(bad.root, 1).status, 1, 'a cap under 1 falls back to 2');
		const hookThree = ciRepo({ run: 300, rounds: [100, 200], diagnosed: true });
		bounds(hookThree, { ciFix: 3 });
		assert.ok(!hookEdit(hookThree).deny, 'the hook lets a third round edit under a cap of 3');
		const hookBad = ciRepo({ run: 300, rounds: [100, 200], diagnosed: true });
		bounds(hookBad, { ciFix: 'many' });
		assert.ok(hookEdit(hookBad).deny, 'the hook falls back to 2 on a bad cap');
		// The cap is the main checkout's file: a linked worktree that carries a bounds file of its own cannot raise it.
		const mainRepo = ciRepo({ run: 300, rounds: [100, 200] });
		const wt = path.join(kitTemp.makeTemp('fix-round-cap-'), 'wt');
		git(mainRepo.root, ['worktree', 'add', '-q', '-b', 'cap-branch', wt]);
		bounds({ root: wt }, { ciFix: 9 });
		assert.equal(diagnose(wt, 1).status, 1, 'a linked worktree\'s own bounds file does not lift the cap');
		assert.equal(diagnose(mainRepo.root, 1).status, 1, 'nor does it lift the main checkout\'s');
	}
});
