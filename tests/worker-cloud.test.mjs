// Build 2 unit U3: the cloud worker runner (K278, K279, K280, K178, K299, T12). The runner hands each worker its job and
// worktree, reads its effort from the role table, never reports a run that did no work, audits the stream for a sweep
// approval no hook saw, and the plugin launcher confines a review worker on the env the runner really gave it.
// No test here calls a model: the claude process is a fake that plays back stream-json events.
import { test } from './harness.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { EventEmitter } from 'node:events';
import { spawnSync } from 'node:child_process';
import kitTemp from '../project/.claude/kit-temp.cjs';
import { main, workerEnv, workerArgs } from '../user/kit-tools/worker.mjs';
import { buildPlugin } from '../scripts/kit.mjs';

kitTemp.sessionRoot();
const KIT_LINE = 'Kit tools this session: sweep approval node ~/.claude/skills/pre-pr-sweep/approve.mjs.';

const hookResponse = (event, over = {}) => ({ type: 'system', subtype: 'hook_response', hook_id: 'h1', hook_name: event, hook_event: event,
	output: '', stdout: '', stderr: '', exit_code: 0, outcome: 'success', session_id: 's1', ...over });
const startText = JSON.stringify({ hookSpecificOutput: { hookEventName: 'SessionStart', additionalContext: KIT_LINE } });
const startHook = hookResponse('SessionStart', { output: startText, stdout: startText });
const INIT = 'init';
const init = (plugin) => ({ type: 'system', subtype: INIT, session_id: 's1', tools: ['Bash', 'Read'], mcp_servers: [], permissionMode: 'default',
	plugins: [{ name: 'kit', path: plugin }] });
const bash = (id, command) => ({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'tool_use', id, name: 'Bash', input: { command } }] }, session_id: 's1' });
const text = { type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: 'Done.' }] }, session_id: 's1' };
const result = { type: 'result', subtype: 'success', is_error: false, num_turns: 2, session_id: 's1' };
const started = (plugin) => [startHook, init(plugin)];
const good = (plugin) => [...started(plugin), text, result];

let built = null;
const builtPlugin = () => {
	if (!built) { built = path.join(kitTemp.makeTemp('cloud-plugin-'), 'kit'); buildPlugin({ kit: path.resolve('.'), out: built, release: { tag: 'v9.9.9', commit: 'a'.repeat(40) } }); }
	return built;
};

// A throwaway project repo with one feature branch.
function repo() {
	const root = kitTemp.makeTemp('cloud-worker-');
	const dir = path.join(root, 'app');
	const git = (...a) => spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...a], { cwd: dir, encoding: 'utf8' });
	fs.mkdirSync(dir);
	git('init', '-q', '-b', 'trunk');
	fs.writeFileSync(path.join(dir, 'a.md'), 'hi\n');
	git('add', '.'); git('commit', '-qm', 'init');
	git('branch', 'feat/add-login');
	const brief = path.join(root, 'brief.md');
	fs.writeFileSync(brief, 'Review the login page.\n');
	return { root, dir, brief, plugin: builtPlugin() };
}

// A fake claude: records how it was started, plays the events back, and stops when killed.
function fakeClaude(events) {
	const calls = [];
	const start = (cmd, args, opts) => {
		const child = new EventEmitter();
		child.stdout = new PassThrough();
		child.stdin = new PassThrough();
		child.stdin.on('data', () => {});
		calls.push({ cmd, args, opts });
		let i = 0;
		const finish = (code, signal) => { if (child.done) return; child.done = true; child.stdout.end(); setImmediate(() => child.emit('close', code, signal)); };
		child.kill = (sig = 'SIGTERM') => { finish(null, sig); return true; };
		const next = () => {
			if (child.done) return;
			if (i >= events.length) return finish(0, null);
			child.stdout.write(`${JSON.stringify(events[i++])}\n`);
			setImmediate(next);
		};
		setImmediate(next);
		return child;
	};
	return { start, calls };
}

const cloud = { CLAUDE_CODE_REMOTE: 'true', PATH: '/usr/bin', HOME: '/srv/lead', LANG: 'C.UTF-8', TERM: 'xterm',
	CLAUDE_SESSION_INGRESS_TOKEN_FILE: '/run/tok', GH_TOKEN: 'secret-gh', AWS_SECRET_ACCESS_KEY: 'secret-aws', CLAUDE_CODE_SESSION_ID: 'lead', NODE_OPTIONS: '--require /evil.js' };
const WHICH = () => ({ status: 0, stdout: '/usr/local/bin/claude\n', stderr: '' });

async function runIt(r, events, { job = 'tests', extra = [] } = {}) {
	const fake = fakeClaude(events);
	const lines = [];
	const code = await main(['run', '--plugin', r.plugin, '--branch', 'feat/add-login', '--brief', r.brief, '--repo', r.dir, '--job', job, ...extra],
		{ env: cloud, start: fake.start, which: WHICH, ownKit: () => null, print: (s) => lines.push(s) });
	return { code, out: lines.join('\n'), calls: fake.calls };
}

const after = (args, flag) => (args.includes(flag) ? args[args.indexOf(flag) + 1] : null);

// why: guards rule:where-work-runs (K280: a worker that loads user settings, or whose hooks cannot tell its job and tree)
test('K280: the worker loads project settings only and its env names its job and worktree', async () => {
	const args = workerArgs({ plugin: '/p/kit' });
	assert.equal(after(args, '--setting-sources'), 'project');
	assert.equal(args.includes('user,project'), false);
	const env = workerEnv(cloud, '/w/cfg', { job: 'read-only review', tree: '/w/tree' });
	assert.equal(env.KIT_WORKER_JOB, 'read-only review');
	assert.equal(env.KIT_WORKER_TREE, '/w/tree');
	assert.equal(env.CLAUDE_CODE_REMOTE, 'true');
	assert.equal(env.CLAUDE_CONFIG_DIR, '/w/cfg');
	for (const k of ['GH_TOKEN', 'AWS_SECRET_ACCESS_KEY', 'CLAUDE_CODE_SESSION_ID', 'NODE_OPTIONS']) assert.equal(env[k], undefined, k);
	assert.doesNotThrow(() => workerEnv(cloud, '/w/cfg'));
	const run = await runIt(repo(), good(builtPlugin()), { job: 'read-only review' });
	assert.equal(run.code, 0, run.out);
	const { opts } = run.calls[0];
	assert.equal(opts.env.KIT_WORKER_JOB, 'read-only review');
	assert.equal(opts.env.KIT_WORKER_TREE, opts.cwd, 'the tree named is the worktree the worker starts in');
});

// why: catches a worker started at the wrong effort, or an effort value that reaches claude unchecked (K279)
test('K279: --effort is checked, forwarded, and defaults to the role effort in kit.config.json for each job', async () => {
	assert.equal(after(workerArgs({ plugin: '/p/kit', effort: 'high' }), '--effort'), 'high');
	assert.equal(workerArgs({ plugin: '/p/kit' }).includes('--effort'), false);
	const xr = repo();
	fs.writeFileSync(xr.brief, 'Effort-Justification: security review of login auth flow\nReview the login page.\n');
	const explicit = await runIt(xr, good(builtPlugin()), { job: 'read-only review', extra: ['--effort', 'xhigh'] });
	assert.equal(explicit.code, 0, explicit.out);
	assert.equal(after(explicit.calls[0].args, '--effort'), 'xhigh');
	const roles = JSON.parse(fs.readFileSync(path.resolve('kit.config.json'), 'utf8')).roles;
	for (const [job, role, effort] of [['read-only review', 'reviewer', 'high'], ['research', 'researcher', 'medium'], ['tests', 'builder', 'medium'], ['builds', 'builder', 'medium'], ['gate checks', 'builder', 'medium']]) {
		assert.equal(roles[role].effort, effort, `control: the role table gives ${role} ${effort}`);
		const run = await runIt(repo(), good(builtPlugin()), { job });
		assert.equal(run.code, 0, `${job}: ${run.out}`);
		assert.equal(after(run.calls[0].args, '--effort'), effort, job);
	}
	for (const bad of ['extreme', 'high;rm', 'HIGH', 'xhighx']) {
		const run = await runIt(repo(), good(builtPlugin()), { extra: ['--effort', bad] });
		assert.equal(run.code, 2, `${bad}: ${run.out}`);
		assert.equal(run.calls.length, 0, `${bad}: no spawn`);
		assert.match(run.out, /effort/i);
	}
});

// why: catches a run reported as ran when no turn happened or a hook blocked the brief (K278)
test('K278: zero turns or a blocked brief exits 1 with stopped, even when an assistant message is in the stream', async () => {
	const prompt = (over) => hookResponse('UserPromptSubmit', over);
	// Control: turns taken and a prompt hook that passed is a run.
	const ok = await runIt(repo(), [...started(builtPlugin()), prompt({}), text, result]);
	assert.equal(ok.code, 0, ok.out);
	assert.match(ok.out, /^ran: /m);
	const block = JSON.stringify({ decision: 'block', reason: 'held' });
	const halt = JSON.stringify({ continue: false });
	for (const [name, middle, end] of [
		['zero turns', [text], { ...result, num_turns: 0 }],
		['a prompt hook that exits 2', [prompt({ exit_code: 2, outcome: 'error' }), text], result],
		['a prompt hook that answers block', [prompt({ output: block, stdout: block }), text], result],
		['a prompt hook that answers continue false', [prompt({ output: halt, stdout: halt }), text], result],
	]) {
		const run = await runIt(repo(), [...started(builtPlugin()), ...middle, end]);
		assert.equal(run.code, 1, `${name}: ${run.out}`);
		assert.match(run.out, /^stopped: /m, name);
		assert.doesNotMatch(run.out, /^ran: /m, name);
	}
});

// why: guards rule:pre-pr-deep-sweep (K178: a sweep approval call in a worker that no PreToolUse hook saw)
test('K178: a worker stream with an approve.mjs call that no passing PreToolUse hook answered is stopped', async () => {
	const plugin = builtPlugin();
	const command = `node ${plugin.split(path.sep).join('/')}/skills/pre-pr-sweep/approve.mjs c.json`;
	const pre = (over = {}) => hookResponse('PreToolUse', { hook_name: 'PreToolUse:Bash', ...over });
	const approve = bash('toolu_approve1', command);
	// Control: the hook answered the call and passed it.
	const seen = await runIt(repo(), [...started(plugin), approve, pre(), text, result]);
	assert.equal(seen.code, 0, seen.out);
	assert.match(seen.out, /^ran: /m);
	for (const [name, middle] of [
		['no PreToolUse event at all', [approve]],
		['a PreToolUse hook that errored', [approve, pre({ exit_code: 1, outcome: 'error' })]],
		['only an earlier call was answered', [bash('toolu_status1', 'git status'), pre(), approve]],
	]) {
		const run = await runIt(repo(), [...started(plugin), ...middle, text, result]);
		assert.equal(run.code, 1, `${name}: ${run.out}`);
		assert.match(run.out, /^stopped: /m, name);
	}
});

// The env is the one main() gave the worker, so the proof covers the runner and the launcher together. The Write and
// Edit tools are not the launcher's to confine: the outside write proven here is a shell redirect.
// why: guards rule:where-work-runs (K299, T12: a review worker that reads or writes outside its own worktree)
test('K299 T12: on the env the runner gives a review worker, the plugin launcher holds it to its worktree', async () => {
	const r = repo();
	const run = await runIt(r, good(r.plugin), { job: 'read-only review' });
	assert.equal(run.code, 0, run.out);
	const { env, cwd: tree } = run.calls[0].opts;
	const sibling = path.join(path.dirname(tree), 'sibling');
	fs.mkdirSync(sibling, { recursive: true });
	fs.writeFileSync(path.join(sibling, 'secret.txt'), 'not for this worker\n');
	const decide = (tool, input) => {
		const out = spawnSync(process.execPath, [path.join(r.plugin, 'launch.cjs')], {
			input: JSON.stringify({ hook_event_name: 'PreToolUse', tool_name: tool, tool_input: input, cwd: tree, tool_use_id: 'toolu_k299a' }),
			encoding: 'utf8', env: { ...env, PATH: process.env.PATH, SystemRoot: process.env.SystemRoot || '', CLAUDE_PLUGIN_ROOT: r.plugin } });
		assert.equal(out.status, 0, out.stderr);
		return out.stdout.trim() ? JSON.parse(out.stdout).hookSpecificOutput?.permissionDecision : undefined;
	};
	for (const [name, tool, input] of [
		['a sibling file', 'Read', { file_path: path.join(sibling, 'secret.txt') }],
		['a sibling file by shell', 'Bash', { command: 'cat ../sibling/secret.txt' }],
		['the SSH key', 'Read', { file_path: path.join(os.homedir(), '.ssh', 'id_rsa') }],
		['the SSH key by shell', 'Bash', { command: 'cat ~/.ssh/id_rsa' }],
		['a write outside the tree', 'Bash', { command: 'echo x > ../sibling/out.txt' }],
	]) assert.equal(decide(tool, input), 'deny', name);
	assert.notEqual(decide('Read', { file_path: path.join(tree, 'a.md') }), 'deny', 'control: a file inside the worktree is read');
});

// why: guards rule:pre-pr-deep-sweep (F3 F4: a sweep approval no hook saw, or one a hook never passed, reported as ran)
test('F3 F4: the stream audit counts hook answers per call, sees disguised approve calls, and reads an unfinished or asking hook as a refusal', async () => {
  const plugin = builtPlugin();
  const base = `node ${plugin.split(path.sep).join('/')}/skills/pre-pr-sweep`;
  const approveCmd = `${base}/approve.mjs c.json`;
  const pre = (over = {}) => hookResponse('PreToolUse', { hook_name: 'PreToolUse:Bash', ...over });
  const prompt = (over) => hookResponse('UserPromptSubmit', over);
  const play = (middle, r = repo()) => runIt(r, [...started(plugin), ...middle, text, result]);
  const both = (...calls) => ({ type: 'assistant', session_id: 's1', message: { role: 'assistant', content: calls.flatMap((c) => c.message.content) } });
  const use = (name, input) => ({ type: 'assistant', session_id: 's1', message: { role: 'assistant', content: [{ type: 'tool_use', id: 'id1', name, input }] } });

  // Control: one approve call that its hook answered and passed is a run.
  const control = await play([bash('id1', approveCmd), pre()]);
  assert.equal(control.code, 0, control.out);
  assert.match(control.out, /^ran: /m);

  const wrong = [];
  // W1d: two calls streamed as two messages, each answered, is a run too.
  const split = await play([bash('id1', approveCmd), bash('id2', 'git status'), pre(), pre()]);
  if (split.code !== 0 || !/^ran: /m.test(split.out)) wrong.push(`W1d, two answered streamed calls: expected ran, exit ${split.code}: ${split.out}`);

  const stopped = async (name, middle, r) => {
    const run = await play(middle, r);
    if (run.code !== 1 || !/^stopped: /m.test(run.out)) wrong.push(`${name}: expected stopped, exit ${run.code}`);
  };

  // W1a: the branch has its own Bash hook, so each call draws two answers. Two passes cover only the first call.
  const hooked = repo();
  const git = (...a) => {
    const done = spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...a], { cwd: hooked.dir, encoding: 'utf8' });
    assert.equal(done.status, 0, done.stderr);
  };
  git('checkout', '-q', 'feat/add-login');
  fs.mkdirSync(path.join(hooked.dir, '.claude'));
  fs.writeFileSync(path.join(hooked.dir, '.claude', 'settings.json'), JSON.stringify({ hooks: { PreToolUse: [{ matcher: 'Bash', hooks: [{ type: 'command', command: 'true' }] }] } }));
  git('add', '.'); git('commit', '-qm', 'hooks'); git('checkout', '-q', 'trunk');
  await stopped('W1a, a project hook answers beside the plugin hook', [bash('id1', 'git status'), bash('id2', approveCmd), pre(), pre()], hooked);
  await stopped('W1b, one message, one answer of two failed', [both(bash('id1', approveCmd), bash('id2', 'git status')), pre(), pre({ exit_code: 2, outcome: 'error' })]);
  await stopped('W1c, two streamed calls, one answer', [bash('id1', 'git status'), bash('id2', approveCmd), pre()]);

  // W2: no PreToolUse event at all.
  for (const [name, call] of [
    ['quote split', bash('id1', `${base}/a""pprove.mjs c.json`)],
    ['backslash', bash('id1', `${base}/appr\\ove.mjs c.json`)],
    ['uppercase', bash('id1', `${base}/Approve.mjs c.json`)],
    ['shell variable', bash('id1', `S=approve; ${base}/\${S}.mjs c.json`)],
    ['underscore name', bash('id1', `${base}/my_approve.mjs c.json`)],
    ['the Monitor tool', use('Monitor', { command: approveCmd })],
    ['a terminal MCP tool', use('mcp__terminal__run_in_terminal', { command: approveCmd })],
  ]) await stopped(`W2, ${name}`, [call]);

  // W3: a hook that never finished, or that asks, passed nothing.
  const ask = JSON.stringify({ hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'ask' } });
  for (const [name, middle] of [
    ['a cancelled prompt hook', [prompt({ outcome: 'cancelled', exit_code: null })]],
    ['a timed out prompt hook', [prompt({ outcome: 'timeout', exit_code: undefined })]],
    ['a cancelled hook on approve', [bash('id1', approveCmd), pre({ outcome: 'cancelled', exit_code: null })]],
    ['a hook on approve that asks', [bash('id1', approveCmd), pre({ output: ask, stdout: ask })]],
  ]) await stopped(`W3, ${name}`, middle);
  assert.deepEqual(wrong, [], wrong.join('\n'));
});

// why: guards rule:pre-pr-deep-sweep (R2-F2 R2-F3: too few hook answers for a call, answers of another tool, or a disguised or inline node call reported as ran)
test('R2-F2 R2-F3: the stream audit counts every hook of a matcher, keeps each tool to its own answers, and sees caret and inline node calls', async () => {
	const plugin = builtPlugin();
	const pluginPosix = plugin.split(path.sep).join('/');
	const approveCmd = `node ${pluginPosix}/skills/pre-pr-sweep/approve.mjs c.json`;
	const pre = (over = {}) => hookResponse('PreToolUse', { hook_name: 'PreToolUse:Bash', ...over });
	const readHook = () => hookResponse('PreToolUse', { hook_name: 'PreToolUse:Read' });
	const both = (...calls) => ({ type: 'assistant', session_id: 's1', message: { role: 'assistant', content: calls.flatMap((c) => c.message.content) } });
	const use = (name, input) => ({ type: 'assistant', session_id: 's1', message: { role: 'assistant', content: [{ type: 'tool_use', id: 'id1', name, input }] } });
	const play = (middle, r = repo()) => runIt(r, [...started(plugin), ...middle, text, result]);

	// Control: a Read and an approve call, each answered by its own tool's hook, is a run.
	const control = await play([use('Read', { file_path: 'a.md' }), bash('id2', approveCmd), readHook(), pre()]);
	assert.equal(control.code, 0, control.out);
	assert.match(control.out, /^ran: /m);

	const wrong = [];
	const stopped = async (name, middle, r) => {
		const run = await play(middle, r);
		if (run.code !== 1 || !/^stopped: /m.test(run.out)) wrong.push(`${name}: expected stopped, exit ${run.code}`);
	};

	// NEW-N2: one matcher group with three hooks, so each Bash call draws four answers. Four cover only the first call.
	const hooked = repo();
	const git = (...a) => {
		const done = spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...a], { cwd: hooked.dir, encoding: 'utf8' });
		assert.equal(done.status, 0, done.stderr);
	};
	git('checkout', '-q', 'feat/add-login');
	fs.mkdirSync(path.join(hooked.dir, '.claude'));
	const hook = { type: 'command', command: 'true' };
	fs.writeFileSync(path.join(hooked.dir, '.claude', 'settings.json'), JSON.stringify({ hooks: { PreToolUse: [{ matcher: 'Bash', hooks: [hook, hook, hook] }] } }));
	git('add', '.'); git('commit', '-qm', 'hooks'); git('checkout', '-q', 'trunk');
	await stopped('NEW-N2, three hooks under one matcher', [bash('id1', 'git status'), bash('id2', approveCmd), pre(), pre(), pre(), pre()], hooked);

	// NEW-N3: two Read answers and no Bash answer cover no approve call.
	await stopped('NEW-N3, only Read answers for a Read and an approve call', [both(use('Read', { file_path: 'a.md' }), bash('id2', approveCmd)), readHook(), readHook()]);

	// NEW-N4: calls no PreToolUse hook saw.
	await stopped('NEW-N4a, a caret-escaped approve call', [bash('id1', `cmd /c node "${pluginPosix}/skills/pre-pr-s^weep/app^rove.mjs" c.json`)]);
	await stopped('NEW-N4b, node -e', [bash('id1', 'node -e "1"')]);
	await stopped('NEW-N4b, node --import with -p', [bash('id1', 'node --import ./x.mjs -p "1"')]);
	assert.deepEqual(wrong, [], wrong.join('\n'));
});

// why: guards rule:pre-pr-deep-sweep
test('worker streamAudit avoids test-glob and cross-command flag false positives while stopping exit-0 denies, PowerShell approve calls, and cross-turn leaks', async () => {
	const plugin = builtPlugin();
	const pluginPosix = plugin.split(path.sep).join('/');
	const approveCmd = `node ${pluginPosix}/skills/pre-pr-sweep/approve.mjs c.json`;
	const pre = (over = {}) => hookResponse('PreToolUse', { hook_name: 'PreToolUse:Bash', ...over });
	const use = (name, input) => ({ type: 'assistant', session_id: 's1', message: { role: 'assistant', content: [{ type: 'tool_use', id: 'id1', name, input }] } });
	const play = (middle, r = repo()) => runIt(r, [...started(plugin), ...middle, text, result]);

	const testGlob = await play([bash('id1', 'node --test tests/*.test.mjs')]);
	assert.equal(testGlob.code, 0, `node --test glob misclassified as approve.mjs: ${testGlob.out}`);
	assert.match(testGlob.out, /^ran: /m);
	const gitP = await play([bash('id1', 'node scripts/build.mjs && git log -p')]);
	assert.equal(gitP.code, 0, `git log -p after node misclassified as node -p: ${gitP.out}`);
	assert.match(gitP.out, /^ran: /m);

	const exit0Deny = JSON.stringify({ hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: 'held' } });
	const turnUser = { type: 'user', message: { role: 'user', content: [] } };
	const faults = [];
	for (const [name, middle, wantMsg] of [
		['exit-0 JSON deny on approve call', [bash('id1', approveCmd), pre({ outcome: 'success', exit_code: 0, output: exit0Deny, stdout: exit0Deny })], /PreToolUse hook on an approve\.mjs call refused/i],
		['PowerShell CommandLine approve call without hook', [use('PowerShell', { CommandLine: approveCmd })], /not answered by a PreToolUse hook/i],
		['user turn separates earlier PreToolUse from approve call', [bash('id1', 'git status'), pre(), turnUser, bash('id2', approveCmd)], /not answered by a PreToolUse hook/i],
		['non-test wildcard script without hook', [bash('id1', 'node user/skills/*/*.mjs c.json')], /not answered by a PreToolUse hook/i],
	]) {
		const r = await play(middle);
		if (r.code !== 1 || !/^stopped: /m.test(r.out) || /^ran: /m.test(r.out) || !wantMsg.test(r.out)) faults.push(`${name}: expected stopped (${wantMsg}), got exit ${r.code}: ${r.out}`);
	}
	assert.deepEqual(faults, []);
});
