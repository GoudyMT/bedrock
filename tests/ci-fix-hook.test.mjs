// K399 U22 (patch 1.51.4): user/kit-hooks/ci-fix.cjs holds rules (a) to (d) on a red CI run, the Bash write forms, the
// after-sweep fence on the lead, gh unreachable (CI unknown, logged) and fail-closed. Each test calls the hook's check in a
// child process from a temp repo whose .git holds kit-ci-state.json, docs/builds/<VERSION>.cifix.jsonl and the sweep record
// kit-sweep-approvals.jsonl. A ticketed tester is one whose session holds a ticket row that the real agent-model.cjs wrote
// (kit-agent-model.log). gh is a fake on PATH (a copy of node under the gh name, whose preload records the call and fails as
// unreachable), as tests/release-check-buffer.test.mjs does; no network. The fail-closed test runs the real hook through
// guard.cjs's dispatch, as tests/guard-hook-error.test.mjs does.
import { test } from './harness.mjs';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import kitTemp from '../project/.claude/kit-temp.cjs';

kitTemp.sessionRoot();
const KIT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const HOOK = path.join(KIT, 'user', 'kit-hooks', 'ci-fix.cjs');
const HOOK_DIR = path.join(KIT, 'user', 'kit-hooks');
const AGENT_MODEL = path.join(HOOK_DIR, 'agent-model.cjs');
const GUARD_SRC = path.join(KIT, 'project', '.claude');
const VERSION = '1.51.4';
const CONTRACT = 'sweep-contract.json';
const RUN = 200;
const SIX = 'repair the parser so the edge passes';
const GUARDS = ['guard.cjs', 'owner-proof.cjs', 'task-gate.cjs', 'guard-outward.cjs', 'guard-delete.cjs', 'guard-read.cjs', 'owner-yes.cjs'];
const HELPERS = ['hold-mode.cjs', 'hook-error.cjs', 'holds.json', 'safe-spawn.cjs', 'prices.cjs'];
const ITEM_A = { n: 1, key: 'unit-tests (0)::fails thing', shape: 'test', job: 'unit-tests (0)', step: 'Run tests', file: 'tests/foo.test.mjs', line: 12, name: 'fails thing', message: 'expected 2 got 3', kind: 'diagnose' };
const ITEM_B = { n: 2, key: 'windows-tests::fast-cap', shape: 'gate', job: 'windows-tests', step: 'Run tests', file: 'scripts/test-run.mjs', line: 1, name: 'fast-cap', message: 'over the cap: 42940 ms (cap 30000 ms)', kind: 'diagnose' };
const FOO_OLD = "test('old', { timeout: 1000 }, () => {});\n";
// The agent folder agent-model.cjs reads for each role's model (as tests/sweep-lock.test.mjs writes it).
const CONFIG = (() => {
	const config = kitTemp.makeTemp('ci-fix-hook-config-');
	fs.mkdirSync(path.join(config, 'agents'), { recursive: true });
	for (const [name, model] of Object.entries({ checker: 'opus', tester: 'sonnet', writer: 'sonnet', builder: 'haiku', reviewer: 'sonnet', 'general-purpose': 'sonnet' })) fs.writeFileSync(path.join(config, 'agents', `${name}.md`), `---\nname: ${name}\nmodel: ${model}\n---\nrole\n`);
	return config;
})();

function isolatedEnv(extra = {}) {
	const home = kitTemp.makeTemp('ci-fix-hook-home-');
	const config = path.join(home, '.claude');
	// watch-off keeps the real hook's escalation from raising a desktop alert on the machine that runs the tests
	fs.mkdirSync(path.join(config, 'kit-watch'), { recursive: true });
	fs.writeFileSync(path.join(config, 'kit-watch', 'watch-off'), '');
	return { ...process.env, HOME: home, USERPROFILE: home, CLAUDE_CONFIG_DIR: config, KIT_CLAUDE_HOME: config, GIT_AUTHOR_NAME: 'T', GIT_AUTHOR_EMAIL: 't@example.com', GIT_COMMITTER_NAME: 'T', GIT_COMMITTER_EMAIL: 't@example.com', ...extra };
}
function git(cwd, args) {
	const r = spawnSync('git', args, { cwd, env: isolatedEnv(), encoding: 'utf8' });
	assert.equal(r.status, 0, `git ${args.join(' ')}: ${r.stderr}`);
	return r.stdout.trim();
}
const common = (root) => git(root, ['rev-parse', '--path-format=absolute', '--git-common-dir']);
const write = (root, rel, text) => { fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true }); fs.writeFileSync(path.join(root, rel), text); };
const readRows = (file) => (fs.existsSync(file) ? fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)) : []);
const logRows = (root) => readRows(path.join(common(root), 'kit-guard-open.log')).filter((r) => r.hook === 'ci-fix');
const cifixLine = (item, files, extra = {}) => ({ run: RUN, key: item.key, cause: 'code', fix: SIX, files, attempt: 1, ...extra });
const writeCifix = (root, lines) => write(root, `docs/builds/${VERSION}.cifix.jsonl`, lines.map((l) => JSON.stringify(l)).join('\n') + '\n');

// A repo on main with the kit's files committed. state: 'red' (the pushed head's red run, items A and B), 'none' (no state),
// 'dir' (kit-ci-state.json is a folder, so the hook cannot read it). sweep: the branch's sweep is recorded (U20's record).
// ticket: the closeout file lists finding F1 (high) in the working tree, and the tester list file is in place.
function mkRepo({ state = 'red', items = [ITEM_A, ITEM_B], cifix = [], sweep = false, ticket = false } = {}) {
	const root = kitTemp.makeTemp('ci-fix-hook-');
	git(root, ['init', '-q', '-b', 'main']);
	git(root, ['remote', 'add', 'origin', 'https://github.com/o/r.git']);
	write(root, 'VERSION', `${VERSION}\n`);
	write(root, 'src/a.mjs', '// a\n');
	write(root, 'src/b.mjs', '// b\n');
	write(root, 'tests/foo.test.mjs', FOO_OLD);
	write(root, 'scripts/test-run.mjs', 'const FAST_CAP_MS = 30000;\nconst RETRIES = 3;\n');
	write(root, 'scripts/test-check.mjs', 'const SCORE_FLOOR = 8;\n');
	write(root, `docs/builds/${VERSION}.json`, `${JSON.stringify({ version: VERSION })}\n`);
	write(root, 'docs/CHANGELOG.md', '# changes\n');
	git(root, ['add', '-A']);
	git(root, ['commit', '-q', '-m', 'base']);
	const head = git(root, ['rev-parse', 'HEAD']);
	const dir = common(root);
	if (sweep) {
		const contract = { kind: 'decision', contract: CONTRACT, branch: 'main', head, time: new Date().toISOString() };
		const outcome = { kind: 'outcome', contract: CONTRACT, findings: 2, real: 2, duplicates: 0, tokens: 100, budget: 1000 };
		fs.writeFileSync(path.join(dir, 'kit-sweep-approvals.jsonl'), `${JSON.stringify(contract)}\n${JSON.stringify(outcome)}\n`);
	}
	if (ticket) {
		write(root, `docs/builds/${VERSION}.closeout.json`, `${JSON.stringify({ version: VERSION, head, findings: [{ id: 'F1', severity: 'high', security: false, owner: false }], tickets: ['F1'] })}\n`);
		fs.writeFileSync(path.join(dir, 'kit-unit-files.txt'), 'tests/ci-fix-hook.test.mjs\n');
	}
	if (state === 'red') fs.writeFileSync(path.join(dir, 'kit-ci-state.json'), JSON.stringify({ sha: head, run: RUN, verdict: 'red', settled: true, failed: items, at: new Date().toISOString() }));
	if (state === 'dir') fs.mkdirSync(path.join(dir, 'kit-ci-state.json'));
	if (cifix.length) writeCifix(root, cifix);
	return root;
}

// The real agent-model.cjs writes the ticket row for an allowed ticketed tester spawn in this session (session_id matches).
function ticketRow(root, session) {
	const script = "const m = require(process.env.KIT_TEST_AM); const out = m.check({ tool_name: 'Agent', tool_input: { subagent_type: 'tester', prompt: 'Role: tester\\nTicket: F1\\nWrite the tests for the finding.' }, cwd: process.env.KIT_TEST_CWD, session_id: process.env.KIT_TEST_SESSION }); process.stdout.write(JSON.stringify(out === undefined ? null : out));";
	const r = spawnSync(process.execPath, ['-e', script], { cwd: root, encoding: 'utf8', env: isolatedEnv({ KIT_TEST_AM: AGENT_MODEL, KIT_TEST_CWD: root, KIT_TEST_SESSION: session, CLAUDE_CONFIG_DIR: CONFIG, KIT_CLAUDE_HOME: CONFIG }) });
	assert.equal(r.status, 0, `agent-model.cjs ran: ${r.stderr}`);
	assert.equal(r.stdout, 'null', 'the ticketed tester spawn is allowed by the sweep lock');
	const rows = readRows(path.join(common(root), 'kit-agent-model.log'));
	assert.ok(rows.some((x) => x.session === session && x.ticket === 'F1' && x.reason === undefined), 'the allowed ticket spawn wrote its row');
}

// The hook's check, run in a child process on one tool call. extra is merged into the input (agent_id, agent_type and session_id
// for a subagent call; none for the lead). Returns the decision object, or null when the call goes through.
function check(root, tool_name, tool_input, env = {}, extra = {}) {
	assert.ok(fs.existsSync(HOOK), 'ci-fix.cjs is missing: the U22 hook is not built yet');
	const script = "const m = require(process.env.KIT_TEST_HOOK); const i = JSON.parse(require('fs').readFileSync(0, 'utf8')); const out = m.check(i); process.stdout.write(JSON.stringify(out === undefined ? null : out));";
	const r = spawnSync(process.execPath, ['-e', script], { input: JSON.stringify({ hook_event_name: 'PreToolUse', tool_name, tool_input, cwd: root, ...extra }), cwd: root, encoding: 'utf8', env: isolatedEnv({ KIT_TEST_HOOK: HOOK, ...env }) });
	assert.equal(r.status, 0, `ci-fix.cjs check ran: ${r.stderr}`);
	return JSON.parse(r.stdout);
}
const deny = (d) => !!d && !!d.hookSpecificOutput && d.hookSpecificOutput.permissionDecision === 'deny';
const why = (d) => (d && d.hookSpecificOutput && d.hookSpecificOutput.permissionDecisionReason) || '';
// An Edit of one file with fixed old and new text; the file path is absolute, as the tool gives it.
const editOf = (root, file, oldText = 'x', newText = 'y') => ['Edit', { file_path: `${root}/${file}`, old_string: oldText, new_string: newText }];
const SUBAGENT = { agent_id: 'builder-1' };

// One fake gh folder for the file: a copy of node under the gh name (a hard link when the disk allows) and a preload that runs
// only under that name. It appends each call's argv to CI_FIX_GH_CALLS and exits 1 as unreachable; every other node child is
// untouched. Put first on PATH for the hook's child only.
const GH_PRELOAD = `const path = require('node:path');
const fs = require('node:fs');
if (/^gh(\\.exe)?$/i.test(path.basename(process.execPath))) {
	const a = [path.basename(process.argv[1]), ...process.argv.slice(2)];
	fs.appendFileSync(process.env.CI_FIX_GH_CALLS, JSON.stringify(a) + '\\n');
	// red-jobs / red-rollup: the head's run is red and its jobs read fine; the failed job is a unit job (red-jobs) or only the
	// rollup job (red-rollup, which the digest drops, so it yields no items)
	if (process.env.CI_FIX_GH_MODE === 'red-jobs' || process.env.CI_FIX_GH_MODE === 'red-rollup') {
		const name = process.env.CI_FIX_GH_MODE === 'red-rollup' ? 'kit-tests' : 'unit-tests (0)';
		if (a[0] === 'run' && a[1] === 'list') { process.stdout.write(JSON.stringify([{ databaseId: 200, name: 'CI', status: 'completed', conclusion: 'failure', url: 'https://example.test/run/200' }])); process.exit(0); }
		if (a[0] === 'run' && a[1] === 'view' && a[a.indexOf('--json') + 1] === 'jobs') { process.stdout.write(JSON.stringify({ jobs: [{ id: 1, databaseId: 1, name, status: 'completed', conclusion: 'failure', steps: [] }] })); process.exit(0); }
		if (a[0] === 'run' && a[1] === 'view') process.exit(0);
	}
	// red-slow: the head's run is red, and its log read outlasts the hook's time budget
	if (process.env.CI_FIX_GH_MODE === 'red-slow') {
		if (a[0] === 'run' && a[1] === 'list') { process.stdout.write(JSON.stringify([{ databaseId: 200, name: 'CI', status: 'completed', conclusion: 'failure', url: 'https://example.test/run/200' }])); process.exit(0); }
		if (a[0] === 'run' && a.includes('--log-failed')) { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 15000); process.exit(0); }
	}
	process.stderr.write('could not reach api.github.com\\n');
	process.exit(1);
}
`;
let GH_DIR = null;
function fakeGhEnv(callsFile, mode = '') {
	if (!GH_DIR) {
		const dir = kitTemp.makeTemp('ci-fix-hook-gh-');
		const exe = path.join(dir, process.platform === 'win32' ? 'gh.exe' : 'gh');
		try { fs.linkSync(process.execPath, exe); } catch { fs.copyFileSync(process.execPath, exe); }
		fs.writeFileSync(path.join(dir, 'gh-pre.cjs'), GH_PRELOAD);
		process.on('exit', () => kitTemp.removeTemp(dir));
		GH_DIR = dir;
	}
	const pre = path.join(GH_DIR, 'gh-pre.cjs').split(path.sep).join('/');
	return { PATH: GH_DIR + path.delimiter + (process.env.PATH || ''), NODE_OPTIONS: `--require ${pre}`, CI_FIX_GH_CALLS: callsFile, CI_FIX_GH_MODE: mode };
}

// The guard.cjs dispatch in a clean Claude folder with the real ci-fix hook, as the fail-closed test sets it up.
// extra: {relative path under the Claude folder: text}, written over the defaults (a stub digest, for one case).
function guardHome(extra = {}) {
	const dir = kitTemp.makeTemp('ci-fix-hook-guard-');
	for (const f of GUARDS) fs.copyFileSync(path.join(GUARD_SRC, f), path.join(dir, f));
	const cfg = kitTemp.makeTemp('ci-fix-hook-cfg-');
	const kit = path.join(cfg, 'kit-hooks');
	fs.mkdirSync(kit);
	for (const f of HELPERS) fs.copyFileSync(path.join(HOOK_DIR, f), path.join(kit, f));
	assert.ok(fs.existsSync(HOOK), 'ci-fix.cjs is missing: the U22 hook is not built yet');
	fs.copyFileSync(HOOK, path.join(kit, 'ci-fix.cjs'));
	// the digest the hook loads from kit-tools, beside kit-hooks: the real one unless a case stubs it
	fs.mkdirSync(path.join(cfg, 'kit-tools'));
	fs.copyFileSync(path.join(KIT, 'user', 'kit-tools', 'ci-digest.mjs'), path.join(cfg, 'kit-tools', 'ci-digest.mjs'));
	// owner-yes.cjs beside it, as install lays it out: the hook builds its owner-yes hold reason with its askText
	fs.copyFileSync(path.join(KIT, 'user', 'kit-tools', 'owner-yes.cjs'), path.join(cfg, 'kit-tools', 'owner-yes.cjs'));
	for (const [rel, text] of Object.entries(extra)) { fs.mkdirSync(path.dirname(path.join(cfg, rel)), { recursive: true }); fs.writeFileSync(path.join(cfg, rel), text); }
	const files = {};
	for (const f of fs.readdirSync(kit)) files[`kit-hooks/${f}`] = crypto.createHash('sha256').update(fs.readFileSync(path.join(kit, f))).digest('hex');
	fs.writeFileSync(path.join(cfg, 'kit-install.json'), JSON.stringify({ files }));
	return { dir, cfg };
}
// extra is merged into the call's input (transcript_path, session_id); env into the guard's environment (PATH for the fake gh).
function guardCall(home, root, tool_name, tool_input, extra = {}, env = {}) {
	const r = spawnSync(process.execPath, [path.join(home.dir, 'guard.cjs')], { input: JSON.stringify({ hook_event_name: 'PreToolUse', tool_name, tool_input, cwd: root, ...extra }), encoding: 'utf8', env: isolatedEnv({ CLAUDE_CONFIG_DIR: home.cfg, KIT_CLAUDE_HOME: home.cfg, ...env }) });
	assert.equal(r.status, 0, r.stderr);
	return r.stdout ? JSON.parse(r.stdout) : {};
}
// An answered pop-up as Claude Code writes it when the owner taps Yes on a question quoting `act` in one code span.
function writeYesTranscript(file, act) {
	const question = `May I run \`${act}\`?`;
	const askId = 'toolu_ask_owner';
	const questions = [{ question, header: 'Owner yes', multiSelect: false, options: [{ label: 'Yes', description: '' }, { label: 'No', description: '' }] }];
	const at = new Date().toISOString();
	const lines = [
		{ type: 'assistant', isSidechain: false, timestamp: at, message: { content: [{ type: 'tool_use', id: askId, name: 'AskUserQuestion', input: { questions } }] } },
		{ type: 'user', isSidechain: false, timestamp: at, permissionDecision: { decision: 'accept', source: 'user_temporary' }, toolUseResult: { questions, answers: { [question]: 'Yes' } }, message: { content: [{ type: 'tool_result', tool_use_id: askId, content: 'answered' }] } },
	];
	fs.mkdirSync(path.dirname(file), { recursive: true });
	fs.writeFileSync(file, lines.map((l) => JSON.stringify(l)).join('\n') + '\n');
}

// why: catches an edit refused while a failing item has no diagnosis, then only a diagnosed file taken; a Write or MultiEdit is an edit too; a state for another commit reads as no red run (K399 S1)
test('an edit is refused while a failing item has no diagnosis, and once all are diagnosed only a named file is taken', () => {
	const root = mkRepo();
	const first = check(root, ...editOf(root, 'src/a.mjs'));
	assert.ok(deny(first), 'an undiagnosed red item refuses the edit');
	assert.match(why(first), /ci-fix\.mjs list/, 'the refusal prints ci-fix.mjs list');
	// a Write and a MultiEdit to the same file are refused the same way
	const write1 = check(root, 'Write', { file_path: `${root}/src/a.mjs`, content: 'x\n' });
	assert.ok(deny(write1), 'a Write is refused with an undiagnosed item');
	assert.match(why(write1), /ci-fix\.mjs list/);
	const multi = check(root, 'MultiEdit', { file_path: `${root}/src/a.mjs`, edits: [{ old_string: 'x', new_string: 'y' }] });
	assert.ok(deny(multi), 'a MultiEdit is refused with an undiagnosed item');
	assert.match(why(multi), /ci-fix\.mjs list/);
	writeCifix(root, [cifixLine(ITEM_A, ['src/a.mjs'])]);
	assert.ok(deny(check(root, ...editOf(root, 'src/a.mjs'))), 'item B still has no diagnosis: refused');
	writeCifix(root, [cifixLine(ITEM_A, ['src/a.mjs']), cifixLine(ITEM_B, ['src/a.mjs'])]);
	assert.ok(!deny(check(root, ...editOf(root, 'src/a.mjs'))), 'the file the diagnoses name is taken');
	assert.ok(deny(check(root, ...editOf(root, 'src/b.mjs'))), 'a file no diagnosis names is refused');
	// a state for another commit than HEAD is no red run of this head: the same undiagnosed edit passes with no list refusal
	const other = mkRepo();
	const stateFile = path.join(common(other), 'kit-ci-state.json');
	fs.writeFileSync(stateFile, JSON.stringify({ ...JSON.parse(fs.readFileSync(stateFile, 'utf8')), sha: 'b'.repeat(40) }));
	const stale = check(other, ...editOf(other, 'src/a.mjs'));
	assert.ok(!deny(stale), `a state for another commit does not refuse: ${why(stale)}`);
	assert.doesNotMatch(why(stale), /ci-fix\.mjs list/);
	// the fence keys on the pushed head (the upstream ref), not local HEAD: a local commit on top leaves the red run in force
	const pushed = mkRepo();
	const pushedSha = git(pushed, ['rev-parse', 'HEAD']);
	git(pushed, ['update-ref', 'refs/remotes/origin/main', pushedSha]);
	git(pushed, ['commit', '-q', '--allow-empty', '-m', 'local']);
	assert.ok(deny(check(pushed, ...editOf(pushed, 'src/a.mjs'))), 'a local commit does not clear the red run on the pushed head');
});

// why: catches a sweep-recorded branch refusing a new test( or // planted: tag from a subagent, a hand edit of the build record, and a test( from a tester with no ticket row; a ticketed tester goes through (K399 S2)
test('with a sweep recorded, an edit adding a test( or // planted: tag is refused and a hand edit to the build record is refused', () => {
	const root = mkRepo({ state: 'none', sweep: true, ticket: true });
	ticketRow(root, 'sess-t');
	const builder = { agent_id: 'builder-1', agent_type: 'builder', session_id: 'sess-x' };
	const unticketed = { agent_id: 'tester-2', agent_type: 'tester', session_id: 'sess-x' };
	const ticketed = { agent_id: 'tester-1', agent_type: 'tester', session_id: 'sess-t' };
	const addTest = editOf(root, 'tests/foo.test.mjs', FOO_OLD, `${FOO_OLD}test('new one', () => {});\n`);
	const addTag = editOf(root, 'tests/foo.test.mjs', FOO_OLD, `${FOO_OLD}// planted: a tag\n`);
	const record = editOf(root, `docs/builds/${VERSION}.json`, '"1.51.4"', '"1.51.5"');
	const subTest = check(root, ...addTest, {}, builder);
	assert.ok(deny(subTest), 'a subagent with no ticket adding a test( is refused');
	assert.match(why(subTest), /closeout\.mjs defer/, 'the refusal prints closeout.mjs defer');
	assert.ok(deny(check(root, ...addTag, {}, builder)), 'a subagent adding a // planted: tag is refused');
	assert.ok(deny(check(root, ...record, {}, builder)), 'a subagent hand-editing the build record is refused');
	// a ticketed tester (its session holds the ticket row) adding a test( goes through
	assert.ok(!deny(check(root, ...addTest, {}, ticketed)), 'a ticketed tester adding a test( passes');
	// the same edit from a tester whose session holds no ticket row is refused
	assert.ok(deny(check(root, ...addTest, {}, unticketed)), 'an unticketed tester adding a test( is refused');
	// a session row that ticket no tester: ticket none, a role other than tester, or a time before the recorded sweep
	const rowsFile = path.join(common(root), 'kit-agent-model.log');
	const rowFor = (session, extra) => fs.appendFileSync(rowsFile, `${JSON.stringify({ at: new Date().toISOString(), hook: 'agent-model', mode: 'enforce', session, ...extra })}\n`);
	rowFor('sess-none', { type: 'tester', role: 'tester', unit: null, ticket: 'none' });
	rowFor('sess-role', { type: 'builder', role: 'builder', unit: null, ticket: 'F1' });
	rowFor('sess-old', { type: 'tester', role: 'tester', unit: null, ticket: 'F1', at: '2000-01-01T00:00:00.000Z' });
	for (const session of ['sess-none', 'sess-role', 'sess-old']) {
		assert.ok(deny(check(root, ...addTest, {}, { agent_id: 'tester-3', agent_type: 'tester', session_id: session })), `a tester whose session row is ${session} is not ticketed`);
	}
	// the build's cifix record is written only by ci-fix.mjs: an edit or a Bash append is refused for every caller, the lead too
	const cifix = `docs/builds/${VERSION}.cifix.jsonl`;
	assert.ok(deny(check(root, ...editOf(root, cifix, '', '{}\n'))), 'a lead edit to the cifix record is refused');
	assert.ok(deny(check(root, ...editOf(root, cifix, '', '{}\n'), {}, builder)), 'a subagent edit to the cifix record is refused');
	assert.ok(deny(check(root, 'Bash', { command: `echo {} >> ${cifix}` })), 'a lead Bash append to the cifix record is refused');
	// control: tests only go down, and an edit adding no tag goes through for a subagent
	assert.ok(!deny(check(root, ...editOf(root, 'tests/foo.test.mjs', FOO_OLD, ''), {}, builder)), 'removing a test is allowed');
	assert.ok(!deny(check(root, ...editOf(root, 'src/a.mjs'), {}, builder)), 'an edit adding no tag is allowed');
});

// why: guard proof: it catches a ticket row written between two recorded sweeps still ticketing a tester after the newer sweep, because sweepOf reads the oldest matching decision (sweep SH-R4)
test('SH-R4: with two sweeps recorded for the branch, only a ticket row after the newest decision ticket a tester', () => {
	const root = mkRepo({ state: 'none', ticket: true });
	const dir = common(root);
	const head = git(root, ['rev-parse', 'HEAD']);
	const at = (msAgo) => new Date(Date.now() - msAgo).toISOString();
	const decision = (contract, msAgo) => ({ kind: 'decision', contract, branch: 'main', head, time: at(msAgo) });
	const outcome = (contract) => ({ kind: 'outcome', contract, findings: 2, real: 2, duplicates: 0, tokens: 100, budget: 1000 });
	const records = [decision('sweep-old.json', 7200000), outcome('sweep-old.json'), decision('sweep-new.json', 60000), outcome('sweep-new.json')];
	fs.writeFileSync(path.join(dir, 'kit-sweep-approvals.jsonl'), `${records.map((r) => JSON.stringify(r)).join('\n')}\n`);
	const rowFor = (session, msAgo) => fs.appendFileSync(path.join(dir, 'kit-agent-model.log'), `${JSON.stringify({ at: at(msAgo), hook: 'agent-model', mode: 'enforce', session, type: 'tester', role: 'tester', unit: null, ticket: 'F1' })}\n`);
	rowFor('sess-between', 3600000);
	rowFor('sess-after', 1000);
	const addTest = editOf(root, 'tests/foo.test.mjs', FOO_OLD, `${FOO_OLD}test('new one', () => {});\n`);
	const tester = (session) => ({ agent_id: 'tester-1', agent_type: 'tester', session_id: session });
	const between = check(root, ...addTest, {}, tester('sess-between'));
	assert.ok(deny(between), `a ticket row older than the newest sweep's decision does not ticket the tester, got ${JSON.stringify(between)}`);
	assert.ok(!deny(check(root, ...addTest, {}, tester('sess-after'))), 'control: a ticket row after the newest decision ticket the tester');
});

// why: catches a gate-file number raised on a cap line or lowered on a floor line held for the owner, with the other numbers free (K399 S3)
// renamed from: a cap raised, a floor lowered or a timeout raised in a gate file is held for Max; the loosening-free edits go through
test('a cap raised, a floor lowered or a timeout raised in a gate file is held for the owner; the loosening-free edits go through', () => {
	const root = mkRepo({ state: 'none' });
	const cap = check(root, ...editOf(root, 'scripts/test-run.mjs', 'FAST_CAP_MS = 30000', 'FAST_CAP_MS = 60000'));
	assert.ok(deny(cap), 'a cap raised is held');
	assert.match(why(cap), /the owner/, 'the hold names the owner');
	const floor = check(root, ...editOf(root, 'scripts/test-check.mjs', 'SCORE_FLOOR = 8', 'SCORE_FLOOR = 5'));
	assert.ok(deny(floor), 'a floor lowered is held');
	assert.match(why(floor), /the owner/);
	const timeout = check(root, ...editOf(root, 'tests/foo.test.mjs', '{ timeout: 1000 }', '{ timeout: 5000 }'));
	assert.ok(deny(timeout), 'a timeout: number raised in a test file is held');
	// a replace_all edit raises the cap on every match; a MultiEdit entry with replace_all does the same
	const all = check(root, 'Edit', { file_path: `${root}/scripts/test-run.mjs`, old_string: 'FAST_CAP_MS = 30000', new_string: 'FAST_CAP_MS = 60000', replace_all: true });
	assert.ok(deny(all), 'a replace_all edit raising a cap is held');
	const multi = check(root, 'MultiEdit', { file_path: `${root}/scripts/test-run.mjs`, edits: [{ old_string: 'FAST_CAP_MS = 30000', new_string: 'FAST_CAP_MS = 60000', replace_all: true }] });
	assert.ok(deny(multi), 'a MultiEdit entry with replace_all raising a cap is held');
	// a cap line or a floor line removed is held; a new timeout-minutes: cap line added is held; a Write that creates a gate file is held
	assert.ok(deny(check(root, ...editOf(root, 'scripts/test-run.mjs', 'FAST_CAP_MS = 30000\n', ''))), 'a cap line removed from a gate file is held');
	// the whole cap line with its newline, matched exactly, is removed: the removal rule itself holds it
	assert.ok(deny(check(root, ...editOf(root, 'scripts/test-run.mjs', 'const FAST_CAP_MS = 30000;\n', ''))), 'a whole cap line with its newline removed is held');
	assert.ok(deny(check(root, ...editOf(root, 'scripts/test-check.mjs', 'SCORE_FLOOR = 8\n', ''))), 'a floor line removed from a gate file is held');
	write(root, '.github/workflows/ci.yml', 'name: ci\n');
	assert.ok(deny(check(root, ...editOf(root, '.github/workflows/ci.yml', 'name: ci', 'name: ci\n    timeout-minutes: 30'))), 'a new timeout-minutes: cap line added to a workflow is held');
	assert.ok(deny(check(root, 'Write', { file_path: `${root}/.github/workflows/new.yml`, content: 'jobs:\n  t:\n    timeout-minutes: 30\n' })), 'a Write that creates a new gate file is held');
	// control: a cap lowered, a floor raised and a retry count raised (neither cap nor floor) go through
	assert.ok(!deny(check(root, ...editOf(root, 'scripts/test-run.mjs', 'FAST_CAP_MS = 30000', 'FAST_CAP_MS = 20000'))), 'a cap lowered is allowed');
	assert.ok(!deny(check(root, ...editOf(root, 'scripts/test-check.mjs', 'SCORE_FLOOR = 8', 'SCORE_FLOOR = 9'))), 'a floor raised is allowed');
	assert.ok(!deny(check(root, ...editOf(root, 'scripts/test-run.mjs', 'RETRIES = 3', 'RETRIES = 5'))), 'a retry count raised is allowed');
	// a line with two numbers where only the capped one rises is held: the cap is the second number
	write(root, 'scripts/test-run.mjs', 'const FAST_CAP_MS = 2 * 30000;\n');
	assert.ok(deny(check(root, ...editOf(root, 'scripts/test-run.mjs', 'FAST_CAP_MS = 2 * 30000', 'FAST_CAP_MS = 2 * 60000'))), 'a two-number cap line with the capped number raised is held');
	// a decimal cap that rises is held
	write(root, 'scripts/test-run.mjs', 'const RATIO_CAP = 1.3;\n');
	assert.ok(deny(check(root, ...editOf(root, 'scripts/test-run.mjs', 'RATIO_CAP = 1.3;', 'RATIO_CAP = 1.5;'))), 'a decimal cap that rises is held');
	// Math.min( reads as a cap: raised is held, lowered is taken
	write(root, 'scripts/test-check.mjs', 'const t = Math.min(600000, left());\n');
	assert.ok(deny(check(root, ...editOf(root, 'scripts/test-check.mjs', 'Math.min(600000', 'Math.min(900000'))), 'a Math.min cap raised is held');
	assert.ok(!deny(check(root, ...editOf(root, 'scripts/test-check.mjs', 'Math.min(600000', 'Math.min(300000'))), 'a Math.min cap lowered is taken');
	// a line holding both Math.max( and Math.min( is held on any number change, in either direction
	write(root, 'scripts/test-check.mjs', 'const t = Math.max(1000, Math.min(600000, left()));\n');
	assert.ok(deny(check(root, ...editOf(root, 'scripts/test-check.mjs', 'Math.min(600000', 'Math.min(900000'))), 'a mixed max and min line with its cap raised is held');
	assert.ok(deny(check(root, ...editOf(root, 'scripts/test-check.mjs', 'Math.min(600000', 'Math.min(300000'))), 'a mixed max and min line with its cap lowered is held too');
	// a held gate edit is the owner-yes hold through guard.cjs; once the owner's accepted pop-up quotes that change's code, the same edit goes through
	write(root, 'scripts/test-run.mjs', 'const FAST_CAP_MS = 30000;\n');
	const home = guardHome();
	const capIn = { file_path: `${root}/scripts/test-run.mjs`, old_string: 'FAST_CAP_MS = 30000', new_string: 'FAST_CAP_MS = 60000' };
	const held = guardCall(home, root, 'Edit', capIn);
	assert.ok(deny(held), 'the cap raise is held through guard.cjs');
	assert.ok(why(held).startsWith("Owner's yes needed: "), `the hold is the owner-yes hold: ${why(held)}`);
	const transcript = path.join(home.cfg, 'projects', 'C--proj', '5f1c2d3e-4a5b-4c6d-8e7f-900112233445.jsonl');
	writeYesTranscript(transcript, `Edit ${capIn.file_path}: ${capIn.old_string} => ${capIn.new_string}`);
	const yes = guardCall(home, root, 'Edit', capIn, { transcript_path: transcript, session_id: '5f1c2d3e-4a5b-4c6d-8e7f-900112233445' });
	assert.ok(!deny(yes), `the same edit goes through on the owner's accepted pop-up: ${why(yes)}`);
	// the accepted pop-up lifts only rule (c): the same gate edit under a red run with an undiagnosed item, or by the lead after a
	// sweep with no diagnosis, stays held
	const redRoot = mkRepo({ state: 'red' });
	write(redRoot, 'scripts/test-run.mjs', 'const FAST_CAP_MS = 30000;\n');
	const redIn = { file_path: `${redRoot}/scripts/test-run.mjs`, old_string: 'FAST_CAP_MS = 30000', new_string: 'FAST_CAP_MS = 60000' };
	const redT = path.join(home.cfg, 'projects', 'red', '6a2d3e4f-5b6c-4d7e-9f80-a11223344556.jsonl');
	writeYesTranscript(redT, `Edit ${redIn.file_path}: ${redIn.old_string} => ${redIn.new_string}`);
	assert.ok(deny(guardCall(home, redRoot, 'Edit', redIn, { transcript_path: redT, session_id: '6a2d3e4f-5b6c-4d7e-9f80-a11223344556' })), 'the gate edit stays held under a red run with an undiagnosed item');
	const swRoot = mkRepo({ state: 'none', sweep: true });
	write(swRoot, 'scripts/test-run.mjs', 'const FAST_CAP_MS = 30000;\n');
	const swIn = { file_path: `${swRoot}/scripts/test-run.mjs`, old_string: 'FAST_CAP_MS = 30000', new_string: 'FAST_CAP_MS = 60000' };
	const swT = path.join(home.cfg, 'projects', 'sweep', '7b3e4f50-6c7d-4e8f-8091-b22334455667.jsonl');
	writeYesTranscript(swT, `Edit ${swIn.file_path}: ${swIn.old_string} => ${swIn.new_string}`);
	assert.ok(deny(guardCall(home, swRoot, 'Edit', swIn, { transcript_path: swT, session_id: '7b3e4f50-6c7d-4e8f-8091-b22334455667' })), 'the gate edit by the lead after a sweep with no diagnosis stays held');
});

// why: catches a decoy test line with the old timeout pairing first so a raised timeout line gets through unheld
test('an edit that keeps the old timeout line and adds a second line with a higher timeout is held for the owner', () => {
	const root = mkRepo({ state: 'none' });
	const base = "test('slow', { timeout: 1000 }, async () => {";
	write(root, 'tests/x.test.mjs', `${base}\n});\n`);
	const decoy = check(root, ...editOf(root, 'tests/x.test.mjs', base, `${base}\n});\ntest('slow', { timeout: 60000 }, async () => {`));
	assert.ok(deny(decoy), 'a raised timeout line behind a decoy of the old line is held');
	assert.ok(why(decoy).startsWith("Owner's yes needed: "), `the hold is the owner-yes hold: ${why(decoy)}`);
	// control: the plain raise of the one line is held the same way
	assert.ok(deny(check(root, ...editOf(root, 'tests/x.test.mjs', '{ timeout: 1000 }', '{ timeout: 60000 }'))), 'the plain raise is held');
});

// why: catches a second red on an item held for the owner, its owner-ask logged, while another diagnosed item's file is still taken (K399 S4)
test('an edit to the files of an item red a second time is refused and logged as an owner-ask; the other item carries on', () => {
	// ITEM_A was diagnosed in run 100 and is red again in run 200; ITEM_B is diagnosed in run 200 and names src/b.mjs
	const root = mkRepo({ cifix: [cifixLine(ITEM_A, ['src/a.mjs'], { run: 100 }), cifixLine(ITEM_B, ['src/b.mjs'])] });
	const second = check(root, ...editOf(root, 'src/a.mjs'));
	assert.ok(deny(second), 'the second red on ITEM_A refuses its file');
	assert.match(why(second), /the owner/, 'the refusal stops and asks the owner');
	assert.ok(logRows(root).some((r) => String(r.cause || '').includes(ITEM_A.name)), `the owner-ask is logged: ${JSON.stringify(logRows(root))}`);
	// control: ITEM_A has left the count (it is the owner's now), so the other item's named file carries on
	assert.ok(!deny(check(root, ...editOf(root, 'src/b.mjs'))), 'ITEM_B carries on');

	// The owner is alerted once per repo for each red run. watch-off in the one Claude folder the repos share stops any
	// toast or push; each escalation still writes one owner-ask row to the watch log, so the rows count the alerts.
	const claude = kitTemp.makeTemp('ci-fix-hook-alerts-');
	write(claude, 'kit-watch/watch-off', '');
	const shared = { CLAUDE_CONFIG_DIR: claude, KIT_CLAUDE_HOME: claude };
	const act = `ci-fix attempt-2 ${ITEM_A.key}`;
	const alerts = () => readRows(path.join(claude, 'kit-watch', 'watch.log')).filter((r) => r.event === 'owner-ask' && String(r.act).includes(act));
	const redTwice = () => mkRepo({ cifix: [cifixLine(ITEM_A, ['src/a.mjs'], { run: 100 }), cifixLine(ITEM_B, ['src/b.mjs'])] });
	const hit = (repo, what) => assert.ok(deny(check(repo, ...editOf(repo, 'src/a.mjs'), shared)), `${what} is refused`);
	const faults = [];
	const counted = (n, what) => {
		if (alerts().length !== n) faults.push(`${what}: ${n} alert(s) expected, ${alerts().length} raised`);
	};

	const one = redTwice();
	hit(one, 'the first hit of the red run');
	counted(1, 'the first hit of a red run');
	hit(one, 'the second hit of the same red run');
	counted(1, 'the same repo and red run hit twice');
	const seenFile = path.join(claude, 'kit-watch', 'escalations-seen.json');
	assert.ok(fs.existsSync(seenFile) && fs.readFileSync(seenFile, 'utf8').includes(act), `the dedupe file records ${act}`);

	// The same item is red twice again in a later CI run of the same repo.
	const stateFile = path.join(common(one), 'kit-ci-state.json');
	fs.writeFileSync(stateFile, JSON.stringify({ ...JSON.parse(fs.readFileSync(stateFile, 'utf8')), run: 300 }));
	hit(one, 'the first hit of the later red run');
	counted(2, 'the same item red twice in a later run');
	hit(one, 'the second hit of the later red run');
	counted(2, 'the later red run hit twice');

	// Another repo that shares the Claude folder, with the same item key and run number as the first repo's first run.
	const other = redTwice();
	git(other, ['remote', 'set-url', 'origin', 'https://github.com/o/other.git']);
	hit(other, 'the other repo');
	counted(3, 'the same item in a second repo');
	hit(other, 'the second hit in the other repo');
	counted(3, 'the second repo hit twice');
	assert.deepEqual(faults, []);
});

// why: catches a Bash write form to a red tracked file refused as an edit is, while reads and writes to an untracked file or to a named file go through (K399 S5)
test('Bash write forms (sed -i, > and >>, tee, git apply, git checkout --, node -e writeFile) get the same refusal as an edit', () => {
	const root = mkRepo();
	const writes = ['sed -i "s/a/b/" src/a.mjs', 'echo x > src/a.mjs', 'echo x >> src/a.mjs', 'echo x | tee src/a.mjs', 'git apply fix.patch', 'git checkout -- src/a.mjs', 'node -e "require(\'fs\').writeFileSync(\'src/a.mjs\',\'x\')"'];
	for (const command of writes) {
		const d = check(root, 'Bash', { command });
		assert.ok(deny(d), `${command} is refused under the red run`);
		assert.match(why(d), /ci-fix\.mjs list/, command);
	}
	// PowerShell write forms to the red file get the same refusal as Bash
	for (const command of ['Set-Content src/a.mjs -Value x', 'Out-File -FilePath src/a.mjs', '"x" > src/a.mjs']) {
		const d = check(root, 'PowerShell', { command });
		assert.ok(deny(d), `PowerShell ${command} is refused under the red run`);
		assert.match(why(d), /ci-fix\.mjs list/, command);
	}
	// a glob target, a relative target after a folder change, PowerShell copy, move and .NET file calls, and git apply with an
	// unreadable patch are refused under the red run
	for (const [tool, command] of [['Bash', 'echo x > src/*.mjs'], ['Bash', 'cd src && echo x > a.mjs'], ['Bash', 'git apply missing.patch'], ['PowerShell', 'Copy-Item x.txt -Destination src/a.mjs'], ['PowerShell', 'Move-Item src/a.mjs b.mjs'], ['PowerShell', "[IO.File]::Copy('x.txt','src/a.mjs')"], ['PowerShell', "[IO.File]::Replace('x.txt','src/a.mjs','bak.txt')"], ['Bash', 'cd src & echo x > a.mjs'], ['Bash', 'cd /c/work/x && echo x > a.mjs'], ['Bash', 'pushd src; popd; echo x > a.mjs'], ['PowerShell', "[IO.File]::WriteAllText('src/a.mjs'"], ['PowerShell', 'Copy-Item -Path x.txt src/a.mjs'], ['PowerShell', 'Rename-Item src/a.mjs -NewName b.mjs'], ['PowerShell', 'Set-Content -Path x.txt, src/a.mjs -Value 1']]) {
		assert.ok(deny(check(root, tool, { command })), `${tool} ${command} is refused under the red run`);
	}
	// a PowerShell comma list names each target: src/a.mjs in it is refused under the red run
	assert.ok(deny(check(root, 'PowerShell', { command: 'Set-Content a.mjs,src/a.mjs -Value 1' })), 'a PowerShell comma list naming src/a.mjs is refused under the red run');
	// an unresolvable target is an unknown write to the call's repo: taken in a clear repo, and outside any repo; refused under a red run
	const clear = mkRepo({ state: 'none' });
	assert.ok(!deny(check(clear, 'Bash', { command: 'echo x > "$OUT"' })), 'an unresolvable target in a clear repo goes through');
	assert.ok(!deny(check(clear, 'PowerShell', { command: 'git status 2>$null' })), 'a PowerShell 2>$null with no write target goes through');
	const outside = kitTemp.makeTemp('ci-fix-hook-outside-');
	assert.ok(!deny(check(outside, 'Bash', { command: 'echo x > "$OUT"' })), 'an unresolvable write outside any repo goes through');
	assert.ok(deny(check(root, 'Bash', { command: 'echo x > "$OUT"' })), 'the same unclear write under a red run is refused');
	// an unclear write whose text names a gate file or a cifix record is held even in a clear repo
	assert.ok(deny(check(clear, 'Bash', { command: 'echo x > "$G"/scripts/test-run.mjs' })), 'an unclear write naming a gate file is held in a clear repo');
	assert.ok(deny(check(clear, 'Bash', { command: 'cp x "$D"/docs/builds/1.51.4.cifix.jsonl' })), 'an unclear write naming the cifix record is held in a clear repo');
	// an interpreter call carrying a write inside its argument is a write under a held state
	for (const command of ['bash -c "echo x > src/a.mjs"', 'pwsh -Command "Set-Content src/a.mjs 1"', "sh -c 'printf x > src/a.mjs'", 'echo $(echo x > src/a.mjs)']) {
		assert.ok(deny(check(root, 'Bash', { command })), `${command} is refused under the red run`);
	}
	// controls: reads go through, and so does a write to an untracked file
	for (const command of ['cat src/a.mjs', 'git status', 'node -e "console.log(1)"', 'echo x > out.log']) assert.ok(!deny(check(root, 'Bash', { command })), `${command} goes through on the red run`);
	// control: once the diagnoses name src/a.mjs, the same write to it is taken
	const named = mkRepo({ cifix: [cifixLine(ITEM_A, ['src/a.mjs']), cifixLine(ITEM_B, ['src/a.mjs'])] });
	assert.ok(!deny(check(named, 'Bash', { command: 'echo x > src/a.mjs' })), 'a write to a file the diagnoses name is taken');
});

// why: catches the lead's source or test edit taken after a sweep only when a diagnosis names it, and refused with no red run at all (K399 S6)
test('after the sweep the lead\'s source or test edit is refused unless a diagnosis names the file', () => {
	// a red run with a diagnosis naming src/a.mjs, and a pin diagnosis naming tests/foo.test.mjs
	const root = mkRepo({ sweep: true, cifix: [cifixLine(ITEM_A, ['src/a.mjs']), cifixLine(ITEM_B, ['tests/foo.test.mjs'], { cause: 'pin' })] });
	assert.ok(!deny(check(root, ...editOf(root, 'src/a.mjs'))), 'the file a diagnosis names is taken');
	assert.ok(!deny(check(root, ...editOf(root, 'tests/foo.test.mjs'))), 'the test file a pin diagnosis names is taken');
	// control: the lead's free write, the changelog, goes through
	assert.ok(!deny(check(root, ...editOf(root, 'docs/CHANGELOG.md'))), 'the changelog is a free write');
	// the diagnose command, and a commit whose message holds an arrow, are not writes the lead is refused after the sweep
	assert.ok(!deny(check(root, 'Bash', { command: 'node user/kit-tools/ci-fix.mjs diagnose 1 --cause code --fix "x -> y" --files src/a.mjs' })), 'the diagnose command goes through after the sweep');
	assert.ok(!deny(check(root, 'Bash', { command: 'git commit -m "a -> b"' })), 'a git commit with an arrow in its message goes through after the sweep');
	// after a sweep the lead's free writes are the PR body, the changelog and script-made records; another docs/ file is refused
	assert.ok(deny(check(root, ...editOf(root, 'docs/NOTES.md'))), 'a lead edit to another docs/ file after the sweep is refused');
	// a recorded sweep with no red run: no diagnosis can name the file, so the lead's source edit is refused
	const quiet = mkRepo({ state: 'none', sweep: true });
	assert.ok(deny(check(quiet, ...editOf(quiet, 'src/a.mjs'))), 'the lead\'s source edit is refused after a sweep with no red run');
});

// why: guard proof: it catches the after-sweep fence lifting on a detached HEAD or a new branch at the swept commit, where the sweep lock still holds (sweep S13F1 K479)
test('K479: after the sweep the lead\'s source edit stays refused on a detached HEAD and on a new branch at the swept commit', () => {
	const detached = mkRepo({ state: 'none', sweep: true });
	assert.ok(deny(check(detached, ...editOf(detached, 'src/a.mjs'))), 'control: on the swept branch the edit is refused');
	git(detached, ['checkout', '-q', '--detach']);
	assert.ok(deny(check(detached, ...editOf(detached, 'src/a.mjs'))), 'a detached HEAD keeps the fence');
	const moved = mkRepo({ state: 'none', sweep: true });
	git(moved, ['checkout', '-q', '-b', 'other-name']);
	assert.ok(deny(check(moved, ...editOf(moved, 'src/a.mjs'))), 'a new branch at the swept commit keeps the fence');
	const clear = mkRepo({ state: 'none' });
	git(clear, ['checkout', '-q', '--detach']);
	assert.ok(!deny(check(clear, ...editOf(clear, 'src/a.mjs'))), 'control: with no sweep recorded a detached HEAD changes nothing');
});

// why: catches gh unreachable reading as CI unknown and letting the edit through with one log line, not a crash (K399 S7)
test('gh unreachable reads as CI unknown: the edit goes through, one log line, and every gh call names -R o/r', () => {
	const root = mkRepo({ state: 'none' });
	const calls = path.join(kitTemp.makeTemp('ci-fix-hook-calls-'), 'calls.jsonl');
	const out = check(root, ...editOf(root, 'src/a.mjs'), fakeGhEnv(calls));
	assert.ok(!deny(out), `gh unreachable lets the edit through: ${why(out)}`);
	const made = fs.existsSync(calls) ? fs.readFileSync(calls, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)) : [];
	assert.ok(made.length >= 1, 'the hook asked gh for the run');
	for (const args of made) assert.equal(args[args.indexOf('-R') + 1], 'o/r', `gh call without -R o/r: ${args.join(' ')}`);
	assert.equal(logRows(root).length, 1, 'one log line for the unknown CI');
	// a red head whose log read outlasts the time budget: the next call, inside the 60 s throttle, is refused as red, not let through
	const slow = mkRepo({ state: 'none' });
	const slowCalls = path.join(kitTemp.makeTemp('ci-fix-hook-slow-'), 'calls.jsonl');
	check(slow, ...editOf(slow, 'src/a.mjs'), fakeGhEnv(slowCalls, 'red-slow'));
	const again = check(slow, ...editOf(slow, 'src/a.mjs'), fakeGhEnv(slowCalls, 'red-slow'));
	assert.ok(deny(again), `a red head with timed-out logs is refused inside the throttle: ${why(again)}`);
	assert.doesNotMatch(why(again), /unknown/i, 'it is refused as red, never read as unknown');
});

// why: catches a hook error on the red-run hook blocking with "hook error: lead review" and logged, under holds.json enforce tier high (K399 S7)
test('fail-closed: a hook error blocks with "hook error: lead review", logged, with ci-fix enforce at tier high in holds.json', () => {
	const holds = JSON.parse(fs.readFileSync(path.join(HOOK_DIR, 'holds.json'), 'utf8')).holds;
	const entry = holds.find((h) => h.id === 'ci-fix');
	assert.ok(entry, 'holds.json names ci-fix');
	assert.equal(entry.mode, 'enforce');
	assert.equal(entry.tier, 'high');
	// the real hook through guard.cjs's dispatch; a state folder makes the hook's read throw
	const root = mkRepo({ state: 'dir' });
	const dir = kitTemp.makeTemp('ci-fix-hook-guard-');
	for (const f of GUARDS) fs.copyFileSync(path.join(GUARD_SRC, f), path.join(dir, f));
	const cfg = kitTemp.makeTemp('ci-fix-hook-cfg-');
	const kit = path.join(cfg, 'kit-hooks');
	fs.mkdirSync(kit);
	for (const f of HELPERS) fs.copyFileSync(path.join(HOOK_DIR, f), path.join(kit, f));
	assert.ok(fs.existsSync(HOOK), 'ci-fix.cjs is missing: the U22 hook is not built yet');
	fs.copyFileSync(HOOK, path.join(kit, 'ci-fix.cjs'));
	const files = {};
	for (const f of fs.readdirSync(kit)) files[`kit-hooks/${f}`] = crypto.createHash('sha256').update(fs.readFileSync(path.join(kit, f))).digest('hex');
	fs.writeFileSync(path.join(cfg, 'kit-install.json'), JSON.stringify({ files }));
	const r = spawnSync(process.execPath, [path.join(dir, 'guard.cjs')], { input: JSON.stringify({ hook_event_name: 'PreToolUse', tool_name: 'Edit', tool_input: { file_path: `${root}/src/a.mjs`, old_string: 'x', new_string: 'y' }, cwd: root }), encoding: 'utf8', env: isolatedEnv({ CLAUDE_CONFIG_DIR: cfg, KIT_CLAUDE_HOME: cfg }) });
	assert.equal(r.status, 0, r.stderr);
	const out = r.stdout ? JSON.parse(r.stdout) : {};
	assert.ok(deny(out), `a broken hook blocks the edit: ${JSON.stringify(out)}`);
	assert.match(why(out), /hook error: lead review: ci-fix/);
	const rows = readRows(path.join(common(root), 'kit-guard-open.log')).filter((x) => x.kind === 'hook-error');
	assert.equal(rows.length, 1, 'one hook-error row');
	assert.equal(rows[0].id, 'ci-fix');
	assert.equal(rows[0].tier, 'high');
	// one PowerShell Set-Content to a red file goes through the same guard dispatch and is refused as an edit is
	const red = mkRepo({ state: 'red' });
	const ps = spawnSync(process.execPath, [path.join(dir, 'guard.cjs')], { input: JSON.stringify({ hook_event_name: 'PreToolUse', tool_name: 'PowerShell', tool_input: { command: 'Set-Content src/a.mjs -Value x' }, cwd: red }), encoding: 'utf8', env: isolatedEnv({ CLAUDE_CONFIG_DIR: cfg, KIT_CLAUDE_HOME: cfg }) });
	assert.equal(ps.status, 0, ps.stderr);
	const psOut = ps.stdout ? JSON.parse(ps.stdout) : {};
	assert.ok(deny(psOut), `a PowerShell write to a red file is refused through guard.cjs: ${JSON.stringify(psOut)}`);
	assert.match(why(psOut), /ci-fix\.mjs list/, 'the refusal is the ci-fix refusal');
	// F13: a Node that cannot load the digest (ERR_REQUIRE_ESM) leaves a red head provisional: the next edit is held, not let through, not a crash
	const esm = guardHome({ 'kit-tools/ci-digest.mjs': "throw Object.assign(new Error('require() of an ES module'), { code: 'ERR_REQUIRE_ESM' });\n" });
	const esmRoot = mkRepo({ state: 'none' });
	const esmCalls = path.join(kitTemp.makeTemp('ci-fix-hook-esm-'), 'calls.jsonl');
	const esmEdit = guardCall(esm, esmRoot, 'Edit', { file_path: `${esmRoot}/src/a.mjs`, old_string: 'x', new_string: 'y' }, {}, fakeGhEnv(esmCalls, 'red-jobs'));
	assert.ok(deny(esmEdit), `a red head whose digest cannot load is held: ${JSON.stringify(esmEdit)}`);
	assert.doesNotMatch(why(esmEdit), /hook error/, 'the load failure is held as provisional, not a crash');
	const esmState = path.join(common(esmRoot), 'kit-ci-state.json');
	const es = fs.existsSync(esmState) ? JSON.parse(fs.readFileSync(esmState, 'utf8')) : null;
	assert.ok(es && es.provisional === true && es.settled === false, `the red head stays provisional and unsettled: ${JSON.stringify(es)}`);
	// the hook's own red fill with zero digested items (only the rollup job failed) keeps the state provisional and holds the edit
	const zero = guardHome();
	const zeroRoot = mkRepo({ state: 'none' });
	const zeroCalls = path.join(kitTemp.makeTemp('ci-fix-hook-zero-'), 'calls.jsonl');
	const zeroEdit = guardCall(zero, zeroRoot, 'Edit', { file_path: `${zeroRoot}/src/a.mjs`, old_string: 'x', new_string: 'y' }, {}, fakeGhEnv(zeroCalls, 'red-rollup'));
	assert.ok(deny(zeroEdit), `a red head that digests to no items is held: ${JSON.stringify(zeroEdit)}`);
	const zeroState = path.join(common(zeroRoot), 'kit-ci-state.json');
	const zs = fs.existsSync(zeroState) ? JSON.parse(fs.readFileSync(zeroState, 'utf8')) : null;
	assert.ok(zs && zs.provisional === true && zs.settled === false, `the zero-item red head stays provisional and unsettled: ${JSON.stringify(zs)}`);
});

// why: catches a bypass spelling of a red-run file (./ path, backslash, another case) taken where the plain path is refused (K399 S1)
test('bypass: a ./ path, a backslash path or another case is held the same as the plain path', () => {
	const root = mkRepo({ cifix: [cifixLine(ITEM_A, ['src/a.mjs']), cifixLine(ITEM_B, ['src/a.mjs'])] });
	// src/a.mjs is named by both diagnoses; src/b.mjs is named by none
	assert.ok(!deny(check(root, ...editOf(root, 'src/a.mjs'))), 'the plain named path is taken');
	assert.ok(!deny(check(root, 'Edit', { file_path: `${root}/./src/a.mjs`, old_string: 'x', new_string: 'y' })), 'a ./ spelling of the named path is taken');
	assert.ok(deny(check(root, ...editOf(root, 'src/b.mjs'))), 'the plain unnamed path is refused');
	// a relative file_path from a subfolder cwd (cwd = <repo>/src) names the same file as the plain path
	const fromSrc = (file_path) => check(root, 'Edit', { file_path, old_string: 'x', new_string: 'y' }, {}, { cwd: `${root}/src` });
	assert.ok(!deny(fromSrc('a.mjs')), 'a.mjs from src is the named src/a.mjs and is taken');
	assert.ok(deny(fromSrc('b.mjs')), 'b.mjs from src is src/b.mjs and is refused');
	// a Bash write whose target sits in another repo is judged by that repo: a red state there refuses it; an unresolvable target is refused
	const elsewhere = mkRepo({ state: 'red' });
	assert.ok(deny(check(root, 'Bash', { command: `echo x > ${elsewhere}/src/a.mjs` })), 'a write into another red repo is refused by that repo');
	assert.ok(deny(check(root, 'Bash', { command: 'echo x > "$KIT_NO_SUCH_DIR/a.mjs"' })), 'a write to an unresolvable target is refused');
	assert.ok(!deny(check(root, 'Bash', { command: 'echo x > out.log' })), 'an untracked write in the call repo goes through');
	// A backslash is a path separator, and another case the same file, only on Windows; on Linux each names another file.
	const spellings = [`${root}/./src/b.mjs`, `${root}/src/../src/b.mjs`, ...(process.platform === 'win32' ? [`${root}\\src\\b.mjs`, `${root}/SRC/B.MJS`] : [])];
	for (const file_path of spellings) {
		assert.ok(deny(check(root, 'Edit', { file_path, old_string: 'x', new_string: 'y' })), `${file_path} is held the same as the plain path`);
	}
});

// why: catches the same refused edit giving a different refusal on the second call, so a retry reads as a new verdict (K399 S1)
test('repeat: the same refused edit twice gives the same refusal', () => {
	const root = mkRepo();
	const one = check(root, ...editOf(root, 'src/a.mjs'));
	const two = check(root, ...editOf(root, 'src/a.mjs'));
	assert.ok(deny(one) && deny(two), 'both calls are refused');
	assert.equal(why(two), why(one), 'the refusal text is the same');
	assert.deepEqual(two, one, 'the whole decision is the same');
});

// why: catches a test file's timeout: line rewritten or removed with its test kept, so the hook lets a loosened limit through
test('the hook holds a rewritten timeout: line and a removed one whose test stays, and allows a removed one that goes with its test', () => {
	const root = mkRepo({ state: 'none' });
	const two = "test('a', { timeout: 1000 }, () => {});\ntest('b', () => {});\n";
	write(root, 'tests/foo.test.mjs', two);
	for (const next of ['{ timeout: 1e4 }', '{ timeout: 1000 * 60 }']) {
		assert.ok(deny(check(root, ...editOf(root, 'tests/foo.test.mjs', '{ timeout: 1000 }', next))), `a timeout: line rewritten as ${next} is held`);
	}
	assert.ok(deny(check(root, ...editOf(root, 'tests/foo.test.mjs', "{ timeout: 1000 }, () => {});\ntest('b'", "() => {});\ntest('b'"))), 'a timeout: line removed with its test kept is held');
	// control: the test goes with its timeout: line, so the count of test( calls drops and the removal is allowed
	assert.ok(!deny(check(root, ...editOf(root, 'tests/foo.test.mjs', "test('a', { timeout: 1000 }, () => {});\n", ''))), 'a timeout: line removed with its test is allowed');
});

// why: catches the hook letting two lost timeout: lines through when only one test is deleted
test('the hook holds two removed timeout: lines when only one test is deleted, and allows one removed with its test', () => {
	const root = mkRepo({ state: 'none' });
	const three = "test('a', { timeout: 1000 }, () => {});\ntest('b', { timeout: 2000 }, () => {});\ntest('c', () => {});\n";
	write(root, 'tests/foo.test.mjs', three);
	assert.ok(!deny(check(root, ...editOf(root, 'tests/foo.test.mjs', "test('a', { timeout: 1000 }, () => {});\n", ''))), 'control: one timeout: line removed with its test is allowed');
	assert.ok(deny(check(root, ...editOf(root, 'tests/foo.test.mjs', "test('a', { timeout: 1000 }, () => {});\ntest('b', { timeout: 2000 }, () => {});\n", "test('b', () => {});\n"))), 'two timeout: lines gone with one test deleted are held');
});

// why: catches a timeout: line lost from a kept test passing because another test was deleted, so the count alone decides
test('the hook allows a lost timeout: line only when the test that held it is gone from the new text', () => {
	const root = mkRepo({ state: 'none' });
	const three = "test('a', { timeout: 1000 }, () => {});\ntest('b', { timeout: 2000 }, () => {});\ntest('c', () => {});\n";
	write(root, 'tests/foo.test.mjs', three);
	// A loses its timeout and stays; C is deleted: the count dropped by one and one line was lost, but the line was A's
	const swap = check(root, ...editOf(root, 'tests/foo.test.mjs', three, "test('a', () => {});\ntest('b', { timeout: 2000 }, () => {});\n"));
	assert.ok(deny(swap), 'a timeout: line lost from a kept test is held although another test was deleted');
	// control: A deleted together with its timeout: line passes
	assert.ok(!deny(check(root, ...editOf(root, 'tests/foo.test.mjs', "test('a', { timeout: 1000 }, () => {});\n", ''))), 'control: a test deleted with its own timeout: line is allowed');
});

// why: catches a timeout: rewrite passing because the same edit deletes another test, so the rewrite branch is never reached
test('the hook holds a timeout: rewrite even when the same edit deletes another test', () => {
	const root = mkRepo({ state: 'none' });
	const three = "test('a', { timeout: 1000 }, () => {});\ntest('b', () => {});\ntest('c', () => {});\n";
	write(root, 'tests/foo.test.mjs', three);
	assert.ok(deny(check(root, ...editOf(root, 'tests/foo.test.mjs', "test('a', { timeout: 1000 }, () => {});\ntest('b', () => {});\n", "test('a', { timeout: 1e4 }, () => {});\n"))), 'a rewritten timeout: line is held although a test was deleted');
});

// why: catches a lost timeout: line allowed by the name check alone when the test is renamed, skipped or the line sat outside a test
test('the hook holds a lost timeout: line when its test is renamed or skipped or the line sat outside any test, and allows a deleted test', () => {
	const root = mkRepo({ state: 'none' });
	const base = "test('a', { timeout: 1000 }, () => {});\ntest('b', { timeout: 2000 }, () => {});\ntest('c', () => {});\n";
	write(root, 'tests/foo.test.mjs', base);
	const aLine = "test('a', { timeout: 1000 }, () => {});\n";
	assert.ok(!deny(check(root, ...editOf(root, 'tests/foo.test.mjs', aLine, ''))), 'control: test a deleted with its timeout: line is allowed');
	assert.ok(deny(check(root, ...editOf(root, 'tests/foo.test.mjs', aLine, "test('a2', () => {});\n"))), 'a renamed test with its timeout: line removed, nothing deleted, is held');
	assert.ok(deny(check(root, ...editOf(root, 'tests/foo.test.mjs', aLine, "test.skip('a', () => {});\n"))), 'a test changed to test.skip with its timeout: line removed is held');
	const outside = "test('a', () => {});\nconst POLL = { timeout: 3000 };\ntest('b', () => {});\n";
	write(root, 'tests/foo.test.mjs', outside);
	assert.ok(deny(check(root, ...editOf(root, 'tests/foo.test.mjs', 'const POLL = { timeout: 3000 };\n', ''))), 'a timeout: line after a test\'s close removed, its test kept, is held');
	assert.ok(deny(check(root, ...editOf(root, 'tests/foo.test.mjs', "test('a', () => {});\nconst POLL = { timeout: 3000 };\n", ''))), 'a timeout: line outside any test is held even when the test above it is deleted');
});

// why: catches a rename with its timeout: line dropped passing when the same edit deletes an unrelated test, so count alone clears it
test('the hook holds a renamed test whose timeout: line is removed in the same edit that deletes an unrelated test', () => {
	const root = mkRepo({ state: 'none' });
	write(root, 'tests/foo.test.mjs', "test('a', { timeout: 1000 }, () => {});\ntest('b', () => {});\ntest('c', () => {});\n");
	const renamed = "test('a', { timeout: 1000 }, () => {});\ntest('b', () => {});\n";
	assert.ok(!deny(check(root, ...editOf(root, 'tests/foo.test.mjs', renamed, "test('b', () => {});\n"))), 'control: a deleted with its timeout: line and unrelated b kept is allowed');
	assert.ok(deny(check(root, ...editOf(root, 'tests/foo.test.mjs', renamed, "test('a2', () => {});\n"))), 'a renamed to a2 with its timeout: line removed while b is deleted (drop 1, lost 1) is held');
});

// why: catches a lost timeout: line allowed when its test is renamed to a name another test already has, so no new name shows
test('the hook holds a timeout: line lost when its test is renamed to the name of another test, where only the count of tests can hold it', () => {
	const root = mkRepo({ state: 'none' });
	write(root, 'tests/foo.test.mjs', "test('a', { timeout: 1000 }, () => {});\ntest('b', () => {});\ntest('c', () => {});\n");
	assert.ok(deny(check(root, ...editOf(root, 'tests/foo.test.mjs', "test('a', { timeout: 1000 }, () => {});\n", "test('c', () => {});\n"))), 'a renamed to the existing name c with its timeout: line removed (drop 0, lost 1) is held');
});

// why: catches a test kept under another spelling (todo, space before the dot, name on the next line) losing its timeout: line
test('the hook holds a lost timeout: line when its test name still appears as test.todo, test .skip or a name on the next line', () => {
	const root = mkRepo({ state: 'none' });
	write(root, 'tests/foo.test.mjs', "test('a', { timeout: 1000 }, () => {});\ntest('b', () => {});\n");
	const aLine = "test('a', { timeout: 1000 }, () => {});\n";
	const forms = { 'test.todo': "test.todo('a', () => {});\n", 'test .skip': "test .skip('a', () => {});\n", 'a name on the next line': "test.skip(\n  'a', () => {});\n" };
	for (const [what, next] of Object.entries(forms)) {
		assert.ok(deny(check(root, ...editOf(root, 'tests/foo.test.mjs', aLine, next))), `a kept as ${what} with its timeout: line removed is held`);
	}
});

// why: catches a kept test whose name holds an escaped quote losing its timeout: line because the name search misses it
test('the hook holds a lost timeout: line when its kept test has an escaped quote in its name', () => {
	const root = mkRepo({ state: 'none' });
	const withTimeout = "test('the owner\\'s yes', { timeout: 1000 }, () => {});\n";
	write(root, 'tests/foo.test.mjs', `${withTimeout}test('b', () => {});\n`);
	// an unrelated test b is deleted in the same edit, so the count bound (drop 1, lost 1) is met and only the name check is left
	assert.ok(deny(check(root, ...editOf(root, 'tests/foo.test.mjs', `${withTimeout}test('b', () => {});\n`, "test('the owner\\'s yes', () => {});\n"))), 'a test named with an escaped quote, kept, with its timeout: line removed while b is deleted is held');
});

// why: catches the owner-yes hold for a gate edit naming no way to ask, so a session cannot learn the quote form or the hand-back
test('the (c) owner-yes hold for a gate edit says how to ask: the quote form for the lead and the hand-back note for a subagent', () => {
	const root = mkRepo({ state: 'none' });
	write(root, 'scripts/test-run.mjs', 'const FAST_CAP_MS = 30000;\n');
	const [tool, input] = editOf(root, 'scripts/test-run.mjs', 'FAST_CAP_MS = 30000', 'FAST_CAP_MS = 60000');
	const lead = why(check(root, tool, input));
	assert.ok(lead.startsWith("Owner's yes needed: "), `the hold is the owner-yes hold: ${lead}`);
	assert.ok(lead.includes('Edit <file>: <old text> => <new text>'), `the lead's hold gives the quote form: ${lead}`);
	assert.match(lead, /AskUserQuestion/, 'the lead is told to ask with the pop-up');
	const sub = why(check(root, tool, input, {}, SUBAGENT));
	assert.match(sub, /subagent cannot get/i, `a subagent's hold is the hand-back note: ${sub}`);
});

// why: catches an interpreter call writing an untracked file passing a red run once its unclear entry is removed
test('an interpreter call carrying a write is held as an unclear write under a red run and allowed in a clear repo', () => {
	const root = mkRepo();
	const clear = mkRepo({ state: 'none' });
	for (const command of ['bash -c "echo x > out.log"', "sh -c 'echo x > out.log'", 'pwsh -Command "Set-Content out.log 1"', 'echo $(echo x > out.log)']) {
		const d = check(root, 'Bash', { command });
		assert.ok(deny(d), `${command} is held under the red run`);
		assert.match(why(d), /interpreter call or substitution/i, `${command}: the hold names the interpreter call`);
		assert.ok(!deny(check(clear, 'Bash', { command })), `${command} goes through in a clear repo`);
	}
	// control: the same write with no interpreter is an untracked write and goes through
	assert.ok(!deny(check(root, 'Bash', { command: 'echo x > out.log' })), 'a plain untracked write goes through');
});

// planted: {"file":"user/kit-hooks/ci-fix.cjs","was":"baseKeys.has(y.key) || lost.length > 0 || y.kind === 'mixed'","to":"baseKeys.has(y.key) || y.kind === 'mixed'"}
// why: guard proof: K441 isolating timeout rewrite alongside deleted test in ci-fix hook
test('K441: timeout rewrite to new key alongside deleted test stays held', () => {
	const root = mkRepo({ cifix: [cifixLine(ITEM_A, ['tests/foo.test.mjs'])] });
	write(root, 'tests/foo.test.mjs', "test('old_timed', { timeout: 1000 }, () => {});\ntest('removed', () => {});\n");
	git(root, ['add', 'tests/foo.test.mjs']);
	git(root, ['commit', '-qm', 'add timeout rewrite fixture']);
	const head = git(root, ['rev-parse', 'HEAD']);
	fs.writeFileSync(path.join(common(root), 'kit-ci-state.json'), JSON.stringify({ sha: head, run: RUN, verdict: 'red', settled: true, failed: [ITEM_A], at: new Date().toISOString() }));
	const res = check(root, ...editOf(root, 'tests/foo.test.mjs', "test('old_timed', { timeout: 1000 }, () => {});\ntest('removed', () => {});", "test('removed', { label: 'new', timeout: 2000 }, () => {});"));
	assert.equal(deny(res), true, 'timeout rewrite to new key while deleting another test must be held');
});

// why: catches scanJs on nested template literals, else and do before a regex, and an escaped bracket in a class (U2 one)
test('the hook reads test names and starts past nested templates, regexes with a quote in them and division, in one scan', () => {
	const root = mkRepo({ state: 'none' });
	// the fake gh cannot reach its server, so no call here runs the real gh on PATH
	const noGh = fakeGhEnv(path.join(common(root), 'gh-calls.jsonl'));
	const aLine = "test('a', { timeout: 1000 }, () => {});\n";
	const before = `${aLine}test('b', () => {});\n`;
	const kept = "register('a', () => {});";
	const noise = {
		'a nested template holding an apostrophe': "const m = `${`it's`}`;",
		'else before a regex': "if (s) s = 1; else /'/.test(s);",
		'do before a regex': "do /'/.test(s); while (s);",
		'the ) of an if condition before a regex': "if (s) /'/.test(s);",
		'an escaped bracket inside a regex class': "const r = /[\\]']/;",
		'division after a regex': "const n = /'/ / 2;",
	};
	write(root, 'tests/foo.test.mjs', before);
	for (const [what, line] of Object.entries(noise)) {
		assert.equal(deny(check(root, ...editOf(root, 'tests/foo.test.mjs', before, `${line} ${kept}\n`), noGh)), true, `after ${what}, the literal 'a' is still read, so the lost timeout: line is held`);
		assert.equal(deny(check(root, ...editOf(root, 'tests/foo.test.mjs', before, `${line}\n`), noGh)), false, `after ${what}, with 'a' gone, the deleted test's timeout: line is allowed`);
	}
	const divisions = { 'a keyword value': 'const h = this / 2;', '++': 'i++ / 2;', '--': 'i-- / 2;', 'a ) that closes no condition': 'const h = (s) / 2;' };
	for (const [what, line] of Object.entries(divisions)) {
		assert.equal(deny(check(root, ...editOf(root, 'tests/foo.test.mjs', before, `${line} ${kept} // half/\n`), noGh)), true, `a / after ${what} divides, so the literal 'a' is still read`);
	}
	// a is renamed to the existing name c, so only the count of test starts can hold it: b must be found after each noise
	const three = `${aLine}test('b', () => {});\ntest('c', () => {});\n`;
	write(root, 'tests/foo.test.mjs', three);
	for (const [what, line] of Object.entries(noise)) {
		assert.equal(deny(check(root, ...editOf(root, 'tests/foo.test.mjs', three, `test('c', () => {});\n${line} test('b', () => {});\ntest('c', () => {});\n`), noGh)), true, `after ${what}, the start of b is found`);
	}
	// read as a regex, the / would run to the // and hide b's start
	for (const [what, line] of Object.entries(divisions)) {
		const after = `test('c', () => {});\n${line} test('b', () => {}); // half/\ntest('c', () => {});\n`;
		assert.equal(deny(check(root, ...editOf(root, 'tests/foo.test.mjs', three, after), noGh)), true, `a / after ${what} divides, so the start of b is counted`);
	}

	// a removed test whose name is still quoted in a comment: only the search of the raw text can see it
	write(root, 'tests/foo.test.mjs', before);
	const inComment = check(root, ...editOf(root, 'tests/foo.test.mjs', before, "// 'a' moved\ntest('b', () => {});\n"), noGh);
	assert.equal(deny(inComment), true, 'a removed test whose name stays quoted in a comment keeps its lost timeout: line held');
	assert.match(why(inComment), /removes a cap line/, 'the comment case is refused as a lost timeout: line');
	assert.equal(deny(check(root, ...editOf(root, 'tests/foo.test.mjs', before, "// a moved\ntest('b', () => {});\n"), noGh)), false, 'control: with the name unquoted in the comment, the deleted test\'s timeout: line is allowed');

	// the kept name is written with an escape, so only the unescaped literal matches it; the comment's apostrophe before it
	// must not pair with the literal's opening quote
	const escaped = "test('the owner\\'s yes', { timeout: 1000 }, () => {});\n";
	const escapedBase = `${escaped}test('b', () => {});\n`;
	write(root, 'tests/foo.test.mjs', escapedBase);
	const apostrophe = "/* the runner's list */ register(";
	const heldEscaped = check(root, ...editOf(root, 'tests/foo.test.mjs', escapedBase, `${apostrophe}'the owner\\'s yes', () => {});\ntest('b', () => {});\n`), noGh);
	assert.equal(deny(heldEscaped), true, 'an escaped name kept as a string literal after a comment apostrophe is still read, so the lost timeout: line is held');
	assert.match(why(heldEscaped), /removes a cap line/, 'the escaped name case is refused as a lost timeout: line');
	assert.equal(deny(check(root, ...editOf(root, 'tests/foo.test.mjs', escapedBase, `${apostrophe}'another name', () => {});\ntest('b', () => {});\n`), noGh)), false, 'control: with another literal on that line, the deleted test\'s timeout: line is allowed');
});

// why: catches startsOf on dot and bracket forms with whitespace (`it . skip`, `test['only']`) (U2 each)
test('a kept test written in a spaced dot form or a bracket form still counts, and one named in a string or comment does not', () => {
	const root = mkRepo({ state: 'none' });
	const noGh = fakeGhEnv(path.join(common(root), 'gh-calls.jsonl'));
	const before = "test('a', { timeout: 1000 }, () => {});\ntest('b', () => {});\ntest('c', () => {});\n";
	write(root, 'tests/foo.test.mjs', before);
	// a is renamed to the existing name c, so only the count of test starts can hold its lost timeout: line
	const forms = ["it . skip('b', () => {});", "it['only']('b', () => {});", "test['only']('b', () => {});", 'test [ "skip" ] (\'b\', () => {});', "test . only ('b', () => {});"];
	for (const form of forms) {
		const after = `test('c', () => {});\n${form}\ntest('c', () => {});\n`;
		assert.equal(deny(check(root, ...editOf(root, 'tests/foo.test.mjs', before, after), noGh)), true, `b kept as ${form} is a start, so no test left and the lost timeout: line is held`);
	}
	// two starts on one line: the second one counts too
	for (const second of ["test('b', () => {});", "it . skip('b', () => {});", "test['only']('b', () => {});"]) {
		const after = `test('c', () => {}); ${second}\ntest('c', () => {});\n`;
		assert.equal(deny(check(root, ...editOf(root, 'tests/foo.test.mjs', before, after), noGh)), true, `b kept as ${second} after another start on its line still counts`);
	}
	// control: a really is deleted; the starts named only inside a string or a comment add nothing to the count or the names
	const decoys = ['const one = "test.skip(\'w\', f)";', 'const two = "it . skip(\'x\', f)";', "// test['only']('y', f)", "/* test.skip('z', f) */"];
	for (const decoy of decoys) {
		const after = `${decoy}\ntest('b', () => {});\ntest('c', () => {});\n`;
		assert.equal(deny(check(root, ...editOf(root, 'tests/foo.test.mjs', before, after), noGh)), false, `${decoy} is no test start, so a deleted with its timeout: line is allowed`);
	}
	// two tests start on the line that holds the timeout: each of them holds it, not only the last
	const shared = "test('a', { timeout: 1000 }, () => {}); test('c', () => {});\ntest('b', () => {});\n";
	write(root, 'tests/foo.test.mjs', shared);
	const firstKept = check(root, ...editOf(root, 'tests/foo.test.mjs', shared, "test('a', () => {});\ntest('b', () => {});\n"), noGh);
	assert.equal(deny(firstKept), true, 'the first of two tests on a timeout: line also holds it, so keeping it without the line is held');
	assert.match(why(firstKept), /removes a cap line/, 'the shared line case is refused as a lost timeout: line');
	assert.equal(deny(check(root, ...editOf(root, 'tests/foo.test.mjs', shared, "test('b', () => {});\n"), noGh)), false, 'control: with both tests of the line gone, its timeout: line is allowed');

	// A test written over several lines is one start, read by its name: the start reader closeout.mjs shares.
	const { startsOf } = createRequire(import.meta.url)(HOOK);
	assert.equal(typeof startsOf, 'function', 'the hook exports the start reader');
	const namesIn = (text) => startsOf(text).map((s) => s.name);
	const spread = (name) => `test(\n  '${name}',\n  () => {},\n);\n`;
	assert.deepEqual(namesIn("test('one', () => {}); test('two', () => {});\n"), ['one', 'two'], 'control: two tests on one line are two starts');
	assert.deepEqual(namesIn(spread('spread name')), ['spread name'], 'a test spread over lines is one start, named by its name');
	assert.deepEqual(namesIn(`${spread('first spread')}${spread('second spread')}`), ['first spread', 'second spread'], 'two spread-out tests are two starts with their own names');
	// Only a start whose name is on a later line is the one testStarts could not name: a call named on its own line is
	// another start than the aliased nameless call beside it.
	const aliased = 'import { test as t } from "node:test";\nt(); test("x", () => {});\n';
	assert.deepEqual(namesIn(aliased).sort(), ['?', 'x'], 'an aliased nameless call and a named test( on one line are two starts');
});

// why: catches ci-fix.cjs and watch.mjs given a relative KIT_CLAUDE_HOME (U2 ignored)
test('a relative KIT_CLAUDE_HOME is ignored by the red-twice escalation and by watch.mjs, and an absolute one is used', () => {
	const watch = path.join(KIT, 'user', 'kit-tools', 'watch.mjs');
	const act = `ci-fix attempt-2 ${ITEM_A.key}`;
	// watch-off in a folder stops any desktop alert there, whichever folder the code picks
	const quiet = (claude) => { write(claude, 'kit-watch/watch-off', ''); return path.join(claude, 'kit-watch'); };
	const seen = (dir) => { const f = path.join(dir, 'escalations-seen.json'); return fs.existsSync(f) && fs.readFileSync(f, 'utf8').includes(act); };
	const redTwice = () => mkRepo({ cifix: [cifixLine(ITEM_A, ['src/a.mjs'], { run: 100 }), cifixLine(ITEM_B, ['src/b.mjs'])] });
	const addPr = (cwd, env) => {
		const r = spawnSync(process.execPath, [watch, 'add', 'o/r', '7'], { cwd, encoding: 'utf8', env: isolatedEnv(env) });
		assert.equal(r.status, 0, `watch.mjs add ran: ${r.stderr}`);
	};

	const home = kitTemp.makeTemp('ci-fix-hook-rel-');
	const fallback = quiet(path.join(home, '.claude'));
	const root = redTwice();
	const relative = quiet(path.join(root, 'rel-home'));
	const relEnv = { HOME: home, USERPROFILE: home, CLAUDE_CONFIG_DIR: undefined, KIT_CLAUDE_HOME: 'rel-home' };
	assert.equal(deny(check(root, ...editOf(root, 'src/a.mjs'), relEnv)), true, 'the second red is refused');
	assert.equal(seen(fallback), true, 'the hook escalates under <home>/.claude when KIT_CLAUDE_HOME is relative');
	assert.deepEqual(fs.readdirSync(relative), ['watch-off'], 'the hook writes nothing under the relative folder');
	addPr(root, relEnv);
	assert.equal(fs.existsSync(path.join(fallback, 'watch.json')), true, 'watch.mjs writes under <home>/.claude when KIT_CLAUDE_HOME is relative');
	assert.deepEqual(fs.readdirSync(relative), ['watch-off'], 'watch.mjs writes nothing under the relative folder');

	const otherHome = kitTemp.makeTemp('ci-fix-hook-abs-');
	const unused = quiet(path.join(otherHome, '.claude'));
	const config = kitTemp.makeTemp('ci-fix-hook-abs-config-');
	const configWatch = quiet(config);
	const absolute = kitTemp.makeTemp('ci-fix-hook-abs-kit-');
	const used = quiet(absolute);
	const absEnv = { HOME: otherHome, USERPROFILE: otherHome, CLAUDE_CONFIG_DIR: config, KIT_CLAUDE_HOME: absolute };
	const second = redTwice();
	assert.equal(deny(check(second, ...editOf(second, 'src/a.mjs'), absEnv)), true, 'the second red is refused with an absolute home too');
	assert.equal(seen(used), true, 'the hook escalates under an absolute KIT_CLAUDE_HOME');
	addPr(second, absEnv);
	assert.equal(fs.existsSync(path.join(used, 'watch.json')), true, 'watch.mjs writes under an absolute KIT_CLAUDE_HOME');
	for (const dir of [unused, configWatch]) assert.deepEqual(fs.readdirSync(dir), ['watch-off'], `nothing is written in ${dir}`);

	// a relative KIT_CLAUDE_HOME falls through to an absolute CLAUDE_CONFIG_DIR, not straight to <home>/.claude
	const thirdHome = kitTemp.makeTemp('ci-fix-hook-fall-');
	const passed = quiet(path.join(thirdHome, '.claude'));
	const next = kitTemp.makeTemp('ci-fix-hook-fall-config-');
	const nextWatch = quiet(next);
	const third = redTwice();
	const skipped = quiet(path.join(third, 'rel-home'));
	const fallEnv = { HOME: thirdHome, USERPROFILE: thirdHome, CLAUDE_CONFIG_DIR: next, KIT_CLAUDE_HOME: 'rel-home' };
	assert.equal(deny(check(third, ...editOf(third, 'src/a.mjs'), fallEnv)), true, 'the second red is refused when the home falls through');
	assert.equal(seen(nextWatch), true, 'the hook escalates under the absolute CLAUDE_CONFIG_DIR');
	addPr(third, fallEnv);
	assert.equal(fs.existsSync(path.join(nextWatch, 'watch.json')), true, 'watch.mjs writes under the absolute CLAUDE_CONFIG_DIR');
	for (const dir of [passed, skipped]) assert.deepEqual(fs.readdirSync(dir), ['watch-off'], `nothing is written in ${dir}`);

	// an escalation that cannot be done (the seen file is a folder) leaves the verdict and its log row as they are
	const brokenHome = kitTemp.makeTemp('ci-fix-hook-broken-');
	const brokenWatch = quiet(brokenHome);
	fs.mkdirSync(path.join(brokenWatch, 'escalations-seen.json'));
	const fourth = redTwice();
	const held = check(fourth, ...editOf(fourth, 'src/a.mjs'), { HOME: brokenHome, USERPROFILE: brokenHome, CLAUDE_CONFIG_DIR: brokenHome, KIT_CLAUDE_HOME: brokenHome });
	assert.equal(deny(held), true, 'a failed escalation still refuses the second red');
	assert.match(why(held), /red a second time/);
	assert.equal(logRows(fourth).some((r) => String(r.cause).startsWith('owner-ask:') && r.cause.includes(ITEM_A.key)), true, `the owner-ask is still logged: ${JSON.stringify(logRows(fourth))}`);

	// the hook's alert starts `watch.mjs deliver <text>`. A copy of the hook in the kit's layout starts a stub in place of
	// watch.mjs, which only writes what it was started with, so no toast and no push can be raised.
	const copy = kitTemp.makeTemp('ci-fix-hook-deliver-');
	for (const rel of ['kit-hooks/ci-fix.cjs', 'kit-hooks/why-rule.cjs', 'kit-tools/ci-digest.mjs']) write(copy, rel, fs.readFileSync(path.join(KIT, 'user', rel), 'utf8'));
	const sent = path.join(copy, 'sent.json');
	write(copy, 'kit-tools/watch.mjs', [
		"import fs from 'node:fs';",
		'export function escalate(item, deps) { deps.alert(item.text); return true; }',
		"if (process.argv[2] === 'deliver') {",
		'	Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 500);',
		`	fs.writeFileSync(${JSON.stringify(`${sent}.tmp`)}, JSON.stringify(process.argv.slice(1)));`,
		`	fs.renameSync(${JSON.stringify(`${sent}.tmp`)}, ${JSON.stringify(sent)});`,
		'}',
		'',
	].join('\n'));
	const fifth = redTwice();
	// As in real use, the hook's process ends as soon as it has written its verdict. The stub writes only after a short
	// wait, so a delivery that is ended together with the hook's process (a child on Windows that is not detached) leaves
	// no file. This process then waits, for a bounded time, for the file of a delivery that lives on.
	const [tool_name, tool_input] = editOf(fifth, 'src/a.mjs');
	const script = "const m = require(process.env.KIT_TEST_HOOK); const out = m.check(JSON.parse(require('fs').readFileSync(0, 'utf8'))); process.stdout.write(JSON.stringify(out ?? null));";
	const ran = spawnSync(process.execPath, ['-e', script], { input: JSON.stringify({ hook_event_name: 'PreToolUse', tool_name, tool_input, cwd: fifth }), cwd: fifth, encoding: 'utf8', env: isolatedEnv({ KIT_TEST_HOOK: path.join(copy, 'kit-hooks', 'ci-fix.cjs') }) });
	assert.equal(ran.status, 0, `the copied hook ran: ${ran.stderr}`);
	assert.match(why(JSON.parse(ran.stdout)), /red a second time/, 'control: the copied hook raises the red-twice hold');
	assert.deepEqual(logRows(fifth).filter((r) => String(r.cause).startsWith('owner-ask not alerted')), [], 'control: the copied hook loaded all that its alert needs');
	const until = Date.now() + 15000;
	while (!fs.existsSync(sent) && Date.now() < until) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 50);
	assert.equal(fs.existsSync(sent), true, 'the red-twice alert is delivered after the hook\'s process has exited');
	const [script1, verb, text, ...more] = JSON.parse(fs.readFileSync(sent, 'utf8'));
	assert.deepEqual([path.basename(script1), verb, more], ['watch.mjs', 'deliver', []], 'the process the alert starts is watch.mjs deliver with one text');
	assert.equal(String(text).includes(ITEM_A.key), true, `the delivered alert names the held item's key: ${text}`);
});

// why: catches ci-fix list with a cancelled PR-body run newer than the failed CI run (U2 picks)
test('of the red runs on the head the hook takes the failed CI run over a cancelled one, and ci-fix list prints it', () => {
	const run = (databaseId, name, conclusion) => ({ databaseId, name, status: 'completed', conclusion });
	// This preload replaces the one of the file's fake gh, so the run list can hold any runs; the gh program is the same.
	const preload = path.join(kitTemp.makeTemp('ci-fix-hook-pick-'), 'gh-pick.cjs');
	fs.writeFileSync(preload, [
		"const path = require('node:path');",
		'if (/^gh(\\.exe)?$/i.test(path.basename(process.execPath))) {',
		'	const a = [path.basename(process.argv[1]), ...process.argv.slice(2)];',
		"	if (a[0] === 'run' && a[1] === 'list') process.stdout.write(process.env.CI_FIX_GH_RUNS);",
		"	else if (a[0] === 'run' && a[1] === 'view' && a.includes('--json')) process.stdout.write(JSON.stringify({ jobs: [{ id: 1, databaseId: 1, name: 'job-of-run-' + a[2], status: 'completed', conclusion: 'failure', steps: [{ name: 'Run tests', number: 1, status: 'completed', conclusion: 'failure' }] }] }));",
		"	else if (a[0] === 'run' && a[1] === 'view') process.stdout.write('not ok 1 - red in run ' + a[2] + '\\n');",
		'	process.exit(0);',
		'}',
	].join('\n'));
	const stateAfter = (runs) => {
		const root = mkRepo({ state: 'none' });
		const env = { ...fakeGhEnv(path.join(common(root), 'gh-calls.jsonl')), NODE_OPTIONS: `--require ${preload.split(path.sep).join('/')}`, CI_FIX_GH_RUNS: JSON.stringify(runs) };
		check(root, ...editOf(root, 'src/a.mjs'), env);
		const file = path.join(common(root), 'kit-ci-state.json');
		assert.equal(fs.existsSync(file), true, 'the hook wrote a red state from gh');
		return { root, state: JSON.parse(fs.readFileSync(file, 'utf8')) };
	};

	// gh lists runs newest first, with falling ids; the run to take sits first in some lists and last in others
	const { root, state } = stateAfter([run(302, 'PR body', 'cancelled'), run(301, 'CI', 'failure')]);
	assert.equal(state.run, 301, 'the state names the failed CI run, not the newer cancelled PR body run');
	const listed = spawnSync(process.execPath, [path.join(KIT, 'user', 'kit-tools', 'ci-fix.mjs'), 'list'], { cwd: root, encoding: 'utf8', env: isolatedEnv() });
	assert.equal(listed.status, 0, `ci-fix.mjs list ran: ${listed.stderr}`);
	assert.match(listed.stdout, /CI run 301 on [0-9a-f]{12}: red/);
	assert.match(listed.stdout, /red in run 301/, 'list prints the CI run\'s failing item');

	assert.equal(stateAfter([run(304, 'CI', 'failure'), run(303, 'PR body', 'failure')]).state.run, 304, 'of two failed runs the one named CI is taken');
	assert.equal(stateAfter([run(306, 'PR body', 'failure'), run(305, 'CI', 'cancelled')]).state.run, 306, 'a failed run is taken over a cancelled CI run');
	assert.equal(stateAfter([run(310, 'PR body', 'cancelled'), run(309, 'CI', 'timed_out')]).state.run, 309, 'a CI run that timed out is taken over a cancelled run');
	const only = stateAfter([run(308, 'docs', 'success'), run(307, 'PR body', 'cancelled')]).state;
	assert.deepEqual([only.run, only.verdict], [307, 'red'], 'when every red is cancelled the cancelled run is still taken as red');
});

// why: catches bypass: the watch home given through a relative CLAUDE_CONFIG_DIR in mixed case (U2 still)
test('bypass: a relative mixed-case CLAUDE_CONFIG_DIR is still ignored by the red-twice escalation and by watch.mjs', () => {
	const watch = path.join(KIT, 'user', 'kit-tools', 'watch.mjs');
	const act = `ci-fix attempt-2 ${ITEM_A.key}`;
	const quiet = (claude) => { write(claude, 'kit-watch/watch-off', ''); return path.join(claude, 'kit-watch'); };
	const seen = (dir) => { const f = path.join(dir, 'escalations-seen.json'); return fs.existsSync(f) && fs.readFileSync(f, 'utf8').includes(act); };
	const redTwice = () => mkRepo({ cifix: [cifixLine(ITEM_A, ['src/a.mjs'], { run: 100 }), cifixLine(ITEM_B, ['src/b.mjs'])] });
	const addPr = (cwd, env) => {
		const r = spawnSync(process.execPath, [watch, 'add', 'o/r', '7'], { cwd, encoding: 'utf8', env: isolatedEnv(env) });
		assert.equal(r.status, 0, `watch.mjs add ran: ${r.stderr}`);
	};

	const home = kitTemp.makeTemp('ci-fix-hook-mixed-');
	const fallback = quiet(path.join(home, '.claude'));
	const root = redTwice();
	const relative = quiet(path.join(root, 'Rel-Home', '.Claude'));
	const relEnv = { HOME: home, USERPROFILE: home, CLAUDE_CONFIG_DIR: 'Rel-Home/.Claude', KIT_CLAUDE_HOME: undefined };
	assert.equal(deny(check(root, ...editOf(root, 'src/a.mjs'), relEnv)), true, 'the second red is refused');
	assert.equal(seen(fallback), true, 'the hook escalates under <home>/.claude when CLAUDE_CONFIG_DIR is relative');
	addPr(root, relEnv);
	assert.equal(fs.existsSync(path.join(fallback, 'watch.json')), true, 'watch.mjs writes under <home>/.claude when CLAUDE_CONFIG_DIR is relative');
	assert.deepEqual(fs.readdirSync(relative), ['watch-off'], 'nothing is written under the relative folder');

	// control: an absolute CLAUDE_CONFIG_DIR, with KIT_CLAUDE_HOME unset, is used by both
	const config = kitTemp.makeTemp('ci-fix-hook-mixed-config-');
	const used = quiet(config);
	const absEnv = { ...relEnv, CLAUDE_CONFIG_DIR: config };
	const second = redTwice();
	assert.equal(deny(check(second, ...editOf(second, 'src/a.mjs'), absEnv)), true, 'the second red is refused with an absolute folder too');
	assert.equal(seen(used), true, 'the hook escalates under an absolute CLAUDE_CONFIG_DIR');
	addPr(second, absEnv);
	assert.equal(fs.existsSync(path.join(used, 'watch.json')), true, 'watch.mjs writes under an absolute CLAUDE_CONFIG_DIR');
});

// why: guards rule:agent-role-table (Effort Default = Medium in ci-fix.cjs: a red CI run the hook reads is the hook-written measured failure that agent-model.cjs counts, never a brief's claim)
test('U4 ci-fix.cjs appends one medium builder failure row per red CI run it reads from gh', async (t) => {
	assert.match(fs.readFileSync(path.resolve('user/kit-hooks/ci-fix.cjs'), 'utf8'), /kit-effort-escalations\.jsonl/);
	const preload = path.join(kitTemp.makeTemp('ci-fix-hook-u4-'), 'gh-u4.cjs');
	fs.writeFileSync(preload, [
		"const path = require('node:path');",
		'if (/^gh(\\.exe)?$/i.test(path.basename(process.execPath))) {',
		'	const a = [path.basename(process.argv[1]), ...process.argv.slice(2)];',
		"	if (a[0] === 'run' && a[1] === 'list') process.stdout.write(process.env.CI_FIX_GH_RUNS);",
		"	else if (a[0] === 'run' && a[1] === 'view' && a.includes('--json')) process.stdout.write(JSON.stringify({ jobs: [{ id: 1, databaseId: 1, name: 'unit-tests (0)', status: 'completed', conclusion: 'failure', steps: [{ name: 'Run tests', number: 1, status: 'completed', conclusion: 'failure' }] }] }));",
		"	else if (a[0] === 'run' && a[1] === 'view') process.stdout.write('not ok 1 - red in run ' + a[2] + '\\n');",
		'	process.exit(0);',
		'}',
	].join('\n'));
	const redRun = (id) => [{ databaseId: id, name: 'CI', status: 'completed', conclusion: 'failure' }];
	const readRed = (root, id) => {
		const env = { ...fakeGhEnv(path.join(common(root), 'gh-calls.jsonl')), NODE_OPTIONS: `--require ${preload.split(path.sep).join('/')}`, CI_FIX_GH_RUNS: JSON.stringify(redRun(id)) };
		check(root, ...editOf(root, 'src/a.mjs'), env);
	};
	const effortFile = (root) => path.join(common(root), 'kit-effort-escalations.jsonl');
	const rawRows = (root) => (fs.existsSync(effortFile(root)) ? fs.readFileSync(effortFile(root), 'latin1').split('\n').filter(Boolean) : []);
	// The rows agent-model.cjs measuredFailures counts: builder, medium, a non-empty runId and failureClass, at most 512 B of ASCII.
	const counted = (root) => new Set(rawRows(root).filter((l) => l.length <= 512 && /^[\x20-\x7e]+$/.test(l)).map((l) => JSON.parse(l)).filter((r) => r.role === 'builder' && r.effort === 'medium' && typeof r.runId === 'string' && r.runId !== '' && typeof r.failureClass === 'string' && r.failureClass !== '').map((r) => r.runId)).size;

	// why: catches a red run the hook records in kit-ci-state.json but never logs as a medium failure, so high stays locked forever
	await t.test('the first red run read from gh adds one row naming the run and the head', () => {
		const root = mkRepo({ state: 'none' });
		readRed(root, 301);
		const rows = rawRows(root).map((l) => JSON.parse(l));
		assert.equal(rows.length, 1, rawRows(root).join('\n'));
		assert.deepEqual(Object.keys(rows[0]).sort(), ['at', 'effort', 'failureClass', 'headSha', 'role', 'runId']);
		assert.equal(rows[0].runId, '301');
		assert.equal(rows[0].headSha, git(root, ['rev-parse', 'HEAD']));
		assert.equal(rows[0].role, 'builder');
		assert.equal(rows[0].effort, 'medium');
		assert.equal(counted(root), 1, 'one red run is one measured failure: high stays locked');
		// The same run read again is the same failure, not a second one.
		readRed(root, 301);
		assert.equal(counted(root), 1, 'a run read twice is counted once');
	});

	// why: catches a second red run on a new head that never reaches the log, so the 2-failure unlock in agent-model.cjs cannot fire
	await t.test('a second red run on a new head adds a second distinct run, the two rows agent-model.cjs needs for high', () => {
		const root = mkRepo({ state: 'none' });
		readRed(root, 301);
		write(root, 'src/a.mjs', '// a fixed once\n');
		git(root, ['add', '-A']);
		git(root, ['commit', '-q', '-m', 'fix one']);
		readRed(root, 302);
		const rows = rawRows(root).map((l) => JSON.parse(l));
		assert.deepEqual(rows.map((r) => r.runId), ['301', '302']);
		assert.notEqual(rows[0].headSha, rows[1].headSha, 'each row names the head its run failed on');
		assert.equal(counted(root), 2);
	});

	// why: catches a hook that writes through a folder or a link planted at the log path
	await t.test('a folder at the log path is never written into', () => {
		const root = mkRepo({ state: 'none' });
		fs.mkdirSync(effortFile(root));
		readRed(root, 301);
		assert.ok(fs.statSync(effortFile(root)).isDirectory());
		assert.deepEqual(fs.readdirSync(effortFile(root)), []);
		assert.ok(logRows(root).some((r) => /kit-effort-escalations/.test(String(r.cause))), 'the fault is logged by hook ci-fix');
	});
}); // U4

// #202-E2E R1 (B5, B6): the lead is read-only after a sweep and while CI is red; a diagnosis or a free write no longer unlocks it.
// why: catches a diagnosis (or the free changelog) still unlocking the lead's own edits once the lead fence is enforced
test('ci-fix hook: the lead is refused a free or diagnosed file while CI is red under leadEditFence enforce; shadow logs a row and passes', () => {
	const enforce = { KIT_LEAD_EDIT_FENCE: 'enforce' };
	const root = mkRepo({ state: 'red', cifix: [cifixLine(ITEM_A, ['src/a.mjs']), cifixLine(ITEM_B, ['src/a.mjs'])] });
	assert.ok(deny(check(root, ...editOf(root, 'src/a.mjs'), enforce)), 'a diagnosed file is refused to the lead under enforce');
	assert.match(why(check(root, ...editOf(root, 'src/a.mjs'), enforce)), /the lead is read-only/);
	assert.ok(deny(check(root, ...editOf(root, 'docs/CHANGELOG.md', '# changes', '# changes\nx'), enforce)), 'the free changelog is refused to the lead under enforce');
	assert.ok(!deny(check(root, ...editOf(root, 'src/a.mjs'), enforce, SUBAGENT)), 'a builder still edits the diagnosed file');
	assert.ok(!deny(check(root, ...editOf(root, 'docs/CHANGELOG.md', '# changes', '# changes\nx'), enforce, SUBAGENT)), 'a builder still writes the free changelog');

	// Shadow, the default: the same lead edits pass, and each writes a lead-ro-shadow row.
	assert.ok(!deny(check(root, ...editOf(root, 'src/a.mjs'))), 'shadow lets the diagnosed edit through');
	assert.ok(!deny(check(root, ...editOf(root, 'docs/CHANGELOG.md', '# changes', '# changes\nx'))), 'shadow lets the free write through');
	const shadowRows = logRows(root).filter((r) => /lead-ro-shadow/.test(String(r.cause)));
	assert.ok(shadowRows.length >= 2, `one shadow row per would-be refusal, got ${shadowRows.length}`);
	assert.ok(shadowRows.some((r) => /src\/a\.mjs/.test(String(r.cause))));
	assert.ok(shadowRows.some((r) => /CHANGELOG/i.test(String(r.cause))));
	assert.equal(logRows(root).filter((r) => /lead-ro-shadow/.test(String(r.cause)) && /src\/b\.mjs/.test(String(r.cause))).length, 0, 'no row for a file nobody touched');

	// After a sweep with CI not red the same rule holds (the sweep half of B5).
	const swept = mkRepo({ state: 'none', sweep: true, cifix: [cifixLine(ITEM_A, ['src/a.mjs'])] });
	assert.ok(deny(check(swept, ...editOf(swept, 'docs/CHANGELOG.md', '# changes', '# changes\nx'), enforce)), 'the free changelog is refused to the lead after a sweep under enforce');
	assert.ok(!deny(check(swept, ...editOf(swept, 'docs/CHANGELOG.md', '# changes', '# changes\nx'), {}, {})), 'shadow leaves it as it was');
});

// why: catches pairGateLines spilling unchanged 30m/30000ms lines when a tighter new job timeout or test timeout is added
test('#223-C2: exact-match-first pairing allows bounded new workflow job timeout and tighter test cap without spilling unchanged lines', () => {
	const root = mkRepo({ state: 'none' });
	const wfBase = [
		'name: CI',
		'on: [pull_request]',
		'jobs:',
		'  a:',
		'    runs-on: ubuntu-latest',
		'    timeout-minutes: 15',
		'    steps:',
		'      - run: echo ok',
		'  b:',
		'    runs-on: ubuntu-latest',
		'    timeout-minutes: 30',
		'    steps:',
		'      - run: echo ok',
		'',
	].join('\n');
	const wfAdd10 = `${wfBase}  c:\n    runs-on: ubuntu-latest\n    timeout-minutes: 10\n    steps:\n      - run: echo ok\n`;
	const wfAdd30 = `${wfBase}  c:\n    runs-on: ubuntu-latest\n    timeout-minutes: 30\n    steps:\n      - run: echo ok\n`;
	write(root, '.github/workflows/ci.yml', wfBase);
	assert.equal(deny(check(root, ...editOf(root, '.github/workflows/ci.yml', wfBase, wfAdd10))), false, 'new job with timeout-minutes: 10 <= 30 passes');
	assert.equal(deny(check(root, ...editOf(root, '.github/workflows/ci.yml', wfBase, wfAdd30))), false, 'new job with timeout-minutes: 30 <= 30 passes');

	const testBase = "test('slow', { timeout: 30000 }, () => {});\n";
	const testAdd10 = `${testBase}test('fast', { timeout: 10 }, () => {});\n`;
	write(root, 'tests/foo.test.mjs', testBase);
	assert.equal(deny(check(root, ...editOf(root, 'tests/foo.test.mjs', testBase, testAdd10))), false, 'adding tighter timeout: 10 beside 30000 passes');

	const testTwo = "test('short', { timeout: 1000 }, () => {});\ntest('slow', { timeout: 30000 }, () => {});\n";
	write(root, 'tests/bar.test.mjs', testTwo);
	assert.equal(deny(check(root, ...editOf(root, 'tests/bar.test.mjs', testTwo, testBase))), false, 'deleting short test with timeout: 1000 beside 30000 passes');
});

// why: catches new workflow job timeouts exceeding min(maxBaseTimeout, 30), 0-timeout, or non-numeric expressions bypassing the ceiling
test('#223-C2: workflow ceiling holds >30m in recall/test-value, >maxBase in pr-body, 0-timeout, and non-numeric expressions', () => {
	const root = mkRepo({ state: 'none' });
	const recallBase = 'name: Recall\non: [workflow_dispatch]\njobs:\n  arm:\n    runs-on: ubuntu-latest\n    timeout-minutes: 120\n    steps:\n      - run: echo ok\n';
	write(root, '.github/workflows/recall.yml', recallBase);
	assert.equal(deny(check(root, ...editOf(root, '.github/workflows/recall.yml', recallBase, `${recallBase}  extra:\n    runs-on: ubuntu-latest\n    timeout-minutes: 120\n    steps:\n      - run: echo ok\n`))), true, 'new 120m job in recall.yml is held by 30m cap');
	assert.equal(deny(check(root, ...editOf(root, '.github/workflows/recall.yml', recallBase, `${recallBase}  extra:\n    runs-on: ubuntu-latest\n    timeout-minutes: 30\n    steps:\n      - run: echo ok\n`))), false, 'new 30m job in recall.yml passes');

	const prBase = 'name: PR\non: [pull_request]\njobs:\n  check:\n    runs-on: ubuntu-latest\n    timeout-minutes: 5\n    steps:\n      - run: echo ok\n';
	write(root, '.github/workflows/pr-body.yml', prBase);
	assert.equal(deny(check(root, ...editOf(root, '.github/workflows/pr-body.yml', prBase, `${prBase}  extra:\n    runs-on: ubuntu-latest\n    timeout-minutes: 10\n    steps:\n      - run: echo ok\n`))), true, 'new 10m job in pr-body.yml (>5m maxBase) is held');

	const ciBase = 'name: CI\non: [pull_request]\njobs:\n  a:\n    runs-on: ubuntu-latest\n    timeout-minutes: 30\n    steps:\n      - run: echo ok\n';
	write(root, '.github/workflows/ci.yml', ciBase);
	for (const bad of ['60', '0', '${{ fromJSON(env.T) }}', '${{ inputs.t || 10 }}', '"10"']) {
		const next = `${ciBase}  extra:\n    runs-on: ubuntu-latest\n    timeout-minutes: ${bad}\n    steps:\n      - run: echo ok\n`;
		assert.equal(deny(check(root, ...editOf(root, '.github/workflows/ci.yml', ciBase, next))), true, `new job with timeout-minutes: ${bad} must be held`);
	}
});

// why: catches job-to-step relocation, zero-indent step decoy, block scalar decoy, or expression swap hiding a raised job timeout
test('#223-C2: YAML job/step scoping blocks job-to-step relocation, zero-indent step, block scalar, and expression swap', () => {
	const root = mkRepo({ state: 'none' });
	const base = 'name: CI\non: [pull_request]\njobs:\n  minimal:\n    runs-on: ubuntu-latest\n    timeout-minutes: 4\n    steps:\n      - run: echo ok\n';
	write(root, '.github/workflows/ci.yml', base);

	const stepReloc = 'name: CI\non: [pull_request]\njobs:\n  minimal:\n    runs-on: ubuntu-latest\n    steps:\n      - run: echo ok\n        timeout-minutes: 4\n';
	assert.equal(deny(check(root, ...editOf(root, '.github/workflows/ci.yml', base, stepReloc))), true, 'moving job timeout-minutes into a step must be held');

	const zeroIndentStep = 'name: CI\non: [pull_request]\njobs:\n  minimal:\n    runs-on: ubuntu-latest\n    steps:\n    - timeout-minutes: 4\n      run: echo ok\n';
	assert.equal(deny(check(root, ...editOf(root, '.github/workflows/ci.yml', base, zeroIndentStep))), true, 'zero-indent step - timeout-minutes: 4 must be held');

	const exprSwap = 'name: CI\non: [pull_request]\njobs:\n  minimal:\n    runs-on: ubuntu-latest\n    timeout-minutes: ${{ fromJSON(env.T) }}\n    steps:\n      - run: echo ok\n        timeout-minutes: 4\n';
	assert.equal(deny(check(root, ...editOf(root, '.github/workflows/ci.yml', base, exprSwap))), true, 'replacing job timeout with expression + step decoy must be held');

	const blockDecoy = 'name: CI\non: [pull_request]\njobs:\n  minimal:\n    runs-on: ubuntu-latest\n    steps:\n      - run: |\n          timeout-minutes: 4\n';
	assert.equal(deny(check(root, ...editOf(root, '.github/workflows/ci.yml', base, blockDecoy))), true, 'block scalar timeout-minutes decoy must be held');
});

// planted: {"file":"user/kit-hooks/ci-fix.cjs","was":"if (/^[\"']/.test(noExpr) || hasUnclosedYamlQuote(noExpr)) trusted = false;","to":"if (false) trusted = false;"}
// why: guard proof: catches Opus R2/R3 YAML bypasses (flow collections, explicit keys, merges, anchors, dup jobs, and quote-decoys)
test('#223-C2: YAML fail-closed blocks Opus R2/R3 flow, explicit-key, merge, anchor, duplicate, and quote-decoy attacks', () => {
	const root = mkRepo({ state: 'none' });
	const base = 'name: CI\non: [pull_request]\njobs:\n  a:\n    runs-on: ubuntu-latest\n    timeout-minutes: 10\n    steps:\n      - run: echo ok\n';
	write(root, '.github/workflows/ci.yml', base);

	const attacks = [
		['flow + explicit key', 'name: CI\non: [pull_request]\njobs:\n  a:\n    runs-on: ubuntu-latest\n    env: { timeout-minutes: 10 }\n    ? timeout-minutes\n    : 360\n    steps:\n      - run: echo ok\n'],
		['multiline flow brace', `${base}  b:\n    runs-on: ubuntu-latest\n    env: {\n      X: 1\n    }\n    timeout-minutes: 5\n    steps:\n      - run: echo ok\n`],
		['multiline flow bracket', `${base}  b:\n    runs-on: ubuntu-latest\n    needs: [\n      a\n    ]\n    timeout-minutes: 5\n    steps:\n      - run: echo ok\n`],
		['merge key <<:', `${base}  b:\n    <<: *a\n    runs-on: ubuntu-latest\n    timeout-minutes: 5\n    steps:\n      - run: echo ok\n`],
		['duplicate job id', `${base}  a:\n    runs-on: ubuntu-latest\n    timeout-minutes: 5\n    steps:\n      - run: echo ok\n`],
		['Opus R3 double-quote decoy on new job', `${base}  b:\n    runs-on: ubuntu-latest\n    name: "decoy\n    timeout-minutes: 5\n    "\n    steps:\n      - run: echo ok\n`],
		['Opus R3 single-quote decoy on new job', `${base}  b:\n    runs-on: ubuntu-latest\n    name: 'decoy\n    timeout-minutes: 5\n    '\n    steps:\n      - run: echo ok\n`],
		['Opus R3 leading-quote key', 'name: CI\non: [pull_request]\njobs:\n  a:\n    runs-on: ubuntu-latest\n    timeout-minutes: 10\n    "timeout-minutes": 360\n    steps:\n      - run: echo ok\n'],
	];
	for (const [label, next] of attacks) {
		assert.equal(deny(check(root, ...editOf(root, '.github/workflows/ci.yml', base, next))), true, `attack "${label}" must be held`);
	}
});

// why: catches tighterTestCap permitting zero timeout, mid-range caps above min, S3F1 decoys, or loosening strict JS gate files
test('#223-C2: tighterTestCap blocks timeout: 0, mid-range cap above min, S3F1 decoy, and keeps strict JS files 100% strict', () => {
	const root = mkRepo({ state: 'none' });
	const zeroTo = ['time', 'out: 0'].join('');
	const testBase = "test('fast', {\n  timeout: 10,\n}, () => {});\ntest('slow', {\n  timeout: 30000,\n}, () => {});\n";
	write(root, 'tests/foo.test.mjs', testBase);
	assert.equal(deny(check(root, ...editOf(root, 'tests/foo.test.mjs', testBase, `${testBase}test('zero', {\n  ${zeroTo},\n}, () => {});\n`))), true, 'zero timeout must be held');
	assert.equal(deny(check(root, ...editOf(root, 'tests/foo.test.mjs', testBase, `${testBase}test('zero2', { ${zeroTo} }, () => {});\n`))), true, 'new-key zero timeout must be held');
	assert.equal(deny(check(root, ...editOf(root, 'tests/foo.test.mjs', testBase, `${testBase}test('mid', {\n  timeout: 15000,\n}, () => {});\n`))), true, 'mid-range 15000 > min(10, 30000) must be held');
	assert.equal(deny(check(root, ...editOf(root, 'tests/foo.test.mjs', testBase, `${testBase}test('tight', {\n  timeout: 10,\n}, () => {});\n`))), false, 'timeout: 10 <= min(10, 30000) passes');

	const decoyBase = "test('a', {\n  timeout: 1000,\n}, () => {});\n";
	write(root, 'tests/decoy.test.mjs', decoyBase);
	assert.equal(deny(check(root, ...editOf(root, 'tests/decoy.test.mjs', decoyBase, `${decoyBase}test('b', {\n  timeout: 2000,\n}, () => {});\n`))), true, 'S3F1 decoy adding 2000 beside 1000 must be held');

	const strictBase = 'const FAST_CAP_MS = 100;\n';
	write(root, 'scripts/test-run.mjs', strictBase);
	assert.equal(deny(check(root, ...editOf(root, 'scripts/test-run.mjs', strictBase, `${strictBase}const FAST_CAP_MS = 50;\n`))), true, 'strict JS gate file still holds added cap even when tighter');
});

// why: catches #232-A/B false positives on pure single/multi-line test renames or top insertions, or dropping multi-change batch reporting in ci-fix.cjs
test('#232-A/B: pure in-place test renames and top-of-file test insertions pass while multi-loss edits report all gate changes in one batch', () => {
	const root = mkRepo({ state: 'none' });
	const TO = ['time', 'out'].join('');
	const renameBefore = [
		"import test from 'node:test';",
		"import assert from 'node:assert/strict';",
		`test('old-single-line', { ${TO}: 1000 }, () => { assert.ok(true); });`,
		"test('old-multi-line', {",
		`  ${TO}: 1000,`,
		'}, () => { assert.ok(true); });',
		'',
	].join('\n');
	const renameAfter = [
		"import test from 'node:test';",
		"import assert from 'node:assert/strict';",
		`test('renamed-single-line-longer', { ${TO}: 1000 }, () => { assert.ok(true); });`,
		"test('renamed-multi-line-longer', {",
		`  ${TO}: 1000,`,
		'}, () => { assert.ok(true); });',
		'',
	].join('\n');
	write(root, 'tests/u2-rename.test.mjs', renameBefore);
	assert.equal(deny(check(root, ...editOf(root, 'tests/u2-rename.test.mjs', renameBefore, renameAfter))), false, 'pure single and multi-line test renames pass');

	const insBefore = [
		"import test from 'node:test';",
		"import assert from 'node:assert/strict';",
		"test('kept-below', {",
		`  ${TO}: 2000,`,
		'}, () => { assert.ok(true); });',
		'',
	].join('\n');
	const insAfter = [
		"import test from 'node:test';",
		"import assert from 'node:assert/strict';",
		"test('inserted-above', () => { assert.ok(true); });",
		"test('kept-below', {",
		`  ${TO}: 2000,`,
		'}, () => { assert.ok(true); });',
		'',
	].join('\n');
	write(root, 'tests/u2-insert.test.mjs', insBefore);
	assert.equal(deny(check(root, ...editOf(root, 'tests/u2-insert.test.mjs', insBefore, insAfter))), false, 'top-of-file test insertion above untouched timed test passes');

	const batchBefore = [
		"import test from 'node:test';",
		"import assert from 'node:assert/strict';",
		`test('alpha', {\n  ${TO}: 0,\n}, () => { assert.ok(true); });`,
		`test('beta', {\n  ${TO}: 0,\n}, () => { assert.ok(true); });`,
		`test('gamma', { ${TO}: 0 }, () => { assert.ok(true); });`,
		'',
	].join('\n');
	const batchAfter = [
		"import test from 'node:test';",
		"import assert from 'node:assert/strict';",
		"test('alpha', () => { assert.ok(true); });",
		"test('beta', () => { assert.ok(true); });",
		"test('gamma', () => { assert.ok(true); });",
		'',
	].join('\n');
	write(root, 'tests/u2-batch.test.mjs', batchBefore);
	const batchRes = check(root, ...editOf(root, 'tests/u2-batch.test.mjs', batchBefore, batchAfter));
	assert.equal(deny(batchRes), true, 'dropping 3 timeout lines is held');
	const reason = String(batchRes?.hookSpecificOutput?.permissionDecisionReason || '');
	assert.match(reason, /\[3 gate changes\]/, `batch header reports all 3 changes: ${reason}`);
	assert.equal((reason.match(/removes a cap line/g) || []).length, 3, `all 3 removed cap lines reported: ${reason}`);
});

// why: catches #232-A rename-pairing bypasses via cross-test move, dual-rename move/swap/reorder, duplicate-title move, or rename+raise
test('#232-A: scopedKey and pairRenamedTestLines block move, dual-rename move/swap/reorder, dup-title move, and rename+raise attacks', () => {
	const root = mkRepo({ state: 'none' });
	const TO = ['time', 'out'].join('');
	const attacks = [
		[
			'equal-length move',
			'tests/u2-move.test.mjs',
			`test('alpha', { ${TO}: 1000 }, () => {});\ntest('bravo', () => {});\n`,
			`test('alpha', () => {});\ntest('bravo', { ${TO}: 1000 }, () => {});\n`,
		],
		[
			'dual-rename cap-move',
			'tests/u2-dual-move.test.mjs',
			`test('old-a', {\n  ${TO}: 1000,\n}, () => {});\ntest('old-b', () => {});\n`,
			`test('new-a', () => {});\ntest('new-b', {\n  ${TO}: 1000,\n}, () => {});\n`,
		],
		[
			'dual-rename cap-swap',
			'tests/u2-dual-swap.test.mjs',
			`test('old-a', { ${TO}: 1000 }, () => { assert.equal('a', 'a'); });\ntest('old-b', { ${TO}: 5000 }, () => { assert.equal('b', 'b'); });\n`,
			`test('new-a', { ${TO}: 5000 }, () => { assert.equal('a', 'a'); });\ntest('new-b', { ${TO}: 1000 }, () => { assert.equal('b', 'b'); });\n`,
		],
		[
			'dual-rename reorder cap-move',
			'tests/u2-dual-reorder.test.mjs',
			`test('old-a', {\n  ${TO}: 1000,\n}, () => { assert.equal('a', 'a'); });\ntest('old-b', () => { assert.equal('b', 'b'); });\n`,
			`test('new-b', {\n  ${TO}: 1000,\n}, () => { assert.equal('b', 'b'); });\ntest('new-a', () => { assert.equal('a', 'a'); });\n`,
		],
		[
			'duplicate-title cap-move',
			'tests/u2-dup-move.test.mjs',
			`test('dup', {\n  ${TO}: 1000,\n}, () => { assert.equal('a', 'a'); });\ntest('dup', () => { assert.equal('b', 'b'); });\n`,
			`test('dup', () => { assert.equal('a', 'a'); });\ntest('dup', {\n  ${TO}: 1000,\n}, () => { assert.equal('b', 'b'); });\n`,
		],
		[
			'pure rename + cap raise',
			'tests/u2-rename-raise.test.mjs',
			`test('old-raise', { ${TO}: 1000 }, () => {});\n`,
			`test('new-raise', { ${TO}: 5000 }, () => {});\n`,
		],
	];
	for (const [label, rel, beforeTxt, afterTxt] of attacks) {
		write(root, rel, beforeTxt);
		assert.equal(deny(check(root, ...editOf(root, rel, beforeTxt, afterTxt))), true, `attack "${label}" must be held`);
	}
});
