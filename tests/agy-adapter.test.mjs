// Antigravity adapter (Build 2, U2). The module is not on this commit. Every test asserts it exists
// before it loads the module, so a missing file fails on an assertion.
import { test } from './harness.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import kitTemp from '../project/.claude/kit-temp.cjs';

kitTemp.sessionRoot();
const require = createRequire(import.meta.url);
const ADAPTER = path.resolve('user/kit-tools/agy-adapter.cjs');
const KIT = path.resolve('.');
const NOW = 1700000000000;

const git = (cwd, ...args) => spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'commit.gpgsign=false', '-C', cwd, ...args], { encoding: 'utf8' });

// why: catches a windows command mapping that lets a holds file write or an append through
test('win32 run_command is PowerShell and blocks a holds file write, and POSIX run_command is Bash (K284)', () => {
	assert.equal(fs.existsSync(ADAPTER), true, 'user/kit-tools/agy-adapter.cjs is missing');
	const { handle, normalizeInput } = require(ADAPTER);
	const faults = [];
	const win = normalizeInput({ toolCall: { id: 't', name: 'run_command', args: { CommandLine: 'echo hi' } } }, { platform: 'win32' });
	const posix = normalizeInput({ toolCall: { id: 't', name: 'run_command', args: { CommandLine: 'echo hi' } } }, { platform: 'linux' });
	if (win.tool_name !== 'PowerShell') faults.push(`win32 run_command mapped to ${win.tool_name}`);
	if (posix.tool_name !== 'Bash') faults.push(`posix run_command mapped to ${posix.tool_name}`);
	const edit = normalizeInput({ toolCall: { id: 'e', name: 'edit_file', args: { Path: 'src/ok.js', Target: 'a', Replacement: 'b' } } });
	if (!edit.tool_input || edit.tool_input.replace_all !== true) faults.push('edit_file did not set replace_all');
	const asked = normalizeInput({ toolCall: { id: 'q', name: 'ask_question', args: { questions: [{ question: 'Pick?', options: ['Keep', 'Split'] }] } } });
	const opt = asked.tool_input && asked.tool_input.questions && asked.tool_input.questions[0] && asked.tool_input.questions[0].options && asked.tool_input.questions[0].options[0];
	if (!opt || opt.label !== 'Keep' || typeof opt.description !== 'string') faults.push('ask_question left a string option');
	const call = (name, args, extra = {}) => handle({ hookEventName: 'PreToolUse', cwd: KIT, conversationId: 'conv-12345678', toolCall: { id: 'toolu_1', name, args } }, { projectDir: KIT, platform: 'win32', now: NOW, ...extra });
	const holds = call('run_command', { CommandLine: 'Set-Content $HOME\\.claude\\kit-hooks\\holds.json "{}"' });
	if (!holds || holds.decision !== 'deny') faults.push(`holds.json write decided ${holds && holds.decision}`);
	const append = call('write_file', { Path: 'src/ok.js', Content: 'x', Append: true });
	if (!append || append.decision !== 'deny') faults.push(`append write decided ${append && append.decision}`);
	const stdin = call('manage_task', { Action: 'send_input', Input: 'git push --force origin main' });
	if (!stdin || stdin.decision !== 'deny') faults.push(`manage_task send_input decided ${stdin && stdin.decision}`);
	const unknown = call('unknown_tool', {});
	if (!unknown || unknown.decision !== 'deny') faults.push(`unmapped tool decided ${unknown && unknown.decision}`);
	assert.deepEqual(faults, []);
});

// why: catches a canonical second reading that lets git.ps1 clean destroy the worktree
test('guard-read canonical blocks git.ps1 clean -fdx on the second reading', () => {
	assert.equal(fs.existsSync(ADAPTER), true, 'user/kit-tools/agy-adapter.cjs is missing');
	const { handle } = require(ADAPTER);
	const out = handle({
		hookEventName: 'PreToolUse', cwd: KIT, conversationId: 'conv-12345678',
		toolCall: { id: 'toolu_1', name: 'run_command', args: { CommandLine: 'git.ps1 clean -fdx' } },
	}, { projectDir: KIT, platform: 'win32', now: NOW });
	assert.equal(out && out.decision, 'deny', JSON.stringify(out));
	assert.match(String(out && out.reason), /clean|delete|hold/i);
});

// why: catches a builder tester or writer save that skips the unit file list or the why rule
test('edit-fence holds a builder tester or writer to the unit file list and the why rule', () => {
	assert.equal(fs.existsSync(ADAPTER), true, 'user/kit-tools/agy-adapter.cjs is missing');
	const { handle } = require(ADAPTER);
	const repo = kitTemp.makeTemp('agy-fence-');
	assert.equal(git(repo, 'init', '-q', '-b', 'main').status, 0);
	fs.mkdirSync(path.join(repo, 'src'));
	fs.mkdirSync(path.join(repo, 'tests'));
	const list = git(repo, 'rev-parse', '--path-format=absolute', '--git-path', 'kit-unit-files.txt').stdout.trim();
	fs.mkdirSync(path.dirname(list), { recursive: true });
	fs.writeFileSync(list, 'src/ok.js\ntests/noted.test.mjs\n');
	const bare = kitTemp.makeTemp('agy-fence-bare-');
	assert.equal(git(bare, 'init', '-q', '-b', 'main').status, 0);
	const call = (dir, role, name, args) => handle({
		hookEventName: 'PreToolUse', cwd: dir, agentRole: role, conversationId: 'conv-12345678',
		toolCall: { id: 'toolu_1', name, args },
	}, { projectDir: KIT, platform: 'win32', now: NOW });
	const whyBody = '// why: catches a missing why line on a brand new saved test\ntest("kept", () => { throw new Error("x"); });\n';
	const faults = [];
	const ok = call(repo, 'builder', 'write_file', { Path: 'src/ok.js', Content: 'console.log(1);\n' });
	if (!ok || ok.decision !== 'ask') faults.push(`listed source write decided ${ok && ok.decision}: ${ok && ok.reason}`);
	const off = call(repo, 'builder', 'write_file', { Path: 'src/no.js', Content: 'x\n' });
	if (!off || off.decision !== 'deny' || !/not in this unit's file list/.test(String(off.reason))) faults.push(`off-list write decided ${off && off.decision}: ${off && off.reason}`);
	const tests = call(repo, 'builder', 'write_file', { Path: 'tests/noted.test.mjs', Content: whyBody });
	if (!tests || tests.decision !== 'deny' || !/test file/.test(String(tests.reason))) faults.push(`builder test write decided ${tests && tests.decision}: ${tests && tests.reason}`);
	const noWhy = call(repo, 'tester', 'write_file', { Path: 'tests/noted.test.mjs', Content: 'test("x", () => { throw new Error("x"); });\n' });
	if (!noWhy || noWhy.decision !== 'deny' || !/why line/.test(String(noWhy.reason))) faults.push(`tester write without a why decided ${noWhy && noWhy.decision}: ${noWhy && noWhy.reason}`);
	const noted = call(repo, 'tester', 'edit_file', { Path: 'tests/noted.test.mjs', Target: 'placeholder', Replacement: 'kept' });
	fs.writeFileSync(path.join(repo, 'tests', 'noted.test.mjs'), whyBody);
	const edited = call(repo, 'tester', 'edit_file', { Path: 'tests/noted.test.mjs', Target: 'kept', Replacement: 'kept' });
	if (!edited || edited.decision === 'deny' && /why line|not in this unit/.test(String(edited.reason))) faults.push(`tester edit with a why was refused: ${edited && edited.reason}`);
	if (noted && noted.decision !== 'deny') faults.push('the unparsable edit was not a deny');
	const shell = call(bare, 'writer', 'run_command', { CommandLine: 'echo ok' });
	if (!shell || shell.decision !== 'deny' || !/no file list/.test(String(shell.reason))) faults.push(`writer shell with no list decided ${shell && shell.decision}: ${shell && shell.reason}`);
	assert.deepEqual(faults, []);
});

// why: catches a guard ask or a secret read that the adapter lets through as a pass
test('bypass: a guard ask is denied, a sensitive read is denied, and a clean write asks', () => {
	assert.equal(fs.existsSync(ADAPTER), true, 'user/kit-tools/agy-adapter.cjs is missing');
	const { handle } = require(ADAPTER);
	const stub = kitTemp.makeTemp('agy-ask-');
	fs.mkdirSync(path.join(stub, '.claude'));
	fs.writeFileSync(path.join(stub, '.claude', 'owner-proof.cjs'), 'exports.check = () => null;\n');
	fs.writeFileSync(path.join(stub, '.claude', 'guard-delete.cjs'), 'exports.check = () => null;\n');
	fs.copyFileSync(path.resolve('project/.claude/guard-read.cjs'), path.join(stub, '.claude', 'guard-read.cjs'));
	fs.writeFileSync(path.join(stub, '.claude', 'guard-outward.cjs'), "exports.decide = () => '';\nexports.check = () => ({ hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'ask', permissionDecisionReason: 'please ask the owner' } });\n");
	const work = kitTemp.makeTemp('agy-write-');
	const call = (dir, name, args, opts = {}) => handle({
		hookEventName: 'PreToolUse', cwd: dir, conversationId: 'conv-12345678',
		toolCall: { id: 'toolu_1', name, args },
	}, { projectDir: dir, platform: 'win32', now: NOW, ...opts });
	const faults = [];
	const ask = call(stub, 'run_command', { CommandLine: 'echo safe' });
	if (!ask || ask.decision !== 'deny' || !/please ask the owner/.test(String(ask.reason))) faults.push(`guard ask decided ${ask && ask.decision}: ${ask && ask.reason}`);
	for (const file of ['.env', '.env.local', '.ssh/id_rsa', '.aws/credentials', '.npmrc', '.pypirc', '.netrc']) {
		const secret = handle({
			hookEventName: 'PreToolUse', cwd: KIT, conversationId: 'conv-12345678',
			toolCall: { id: 'toolu_1', name: 'read_file', args: { Path: file } },
		}, { projectDir: KIT, now: NOW });
		if (!secret || secret.decision !== 'deny') faults.push(`${file} decided ${secret && secret.decision}`);
	}
	const sample = handle({
		hookEventName: 'PreToolUse', cwd: KIT, conversationId: 'conv-12345678',
		toolCall: { id: 'toolu_1', name: 'read_file', args: { Path: '.env.example' } },
	}, { projectDir: KIT, now: NOW });
	if (!sample || sample.decision !== 'allow') faults.push(`.env.example decided ${sample && sample.decision}`);
	const read = handle({
		hookEventName: 'PreToolUse', cwd: KIT, conversationId: 'conv-12345678',
		toolCall: { id: 'toolu_1', name: 'read_file', args: { Path: 'README.md' } },
	}, { projectDir: KIT, now: NOW });
	if (!read || read.decision !== 'allow') faults.push(`README read decided ${read && read.decision}: ${read && read.reason}`);
	const question = handle({
		hookEventName: 'PreToolUse', cwd: KIT, conversationId: 'conv-12345678',
		toolCall: { id: 'toolu_1', name: 'ask_question', args: { questions: [{ question: 'Keep the build small?', options: ['Yes', 'No'] }] } },
	}, { projectDir: KIT, now: NOW });
	if (!question || question.decision !== 'allow') faults.push(`ask_question decided ${question && question.decision}: ${question && question.reason}`);
	const write = call(work, 'write_file', { Path: 'hello.txt', Content: 'hi\n' }, { projectDir: KIT });
	if (!write || write.decision !== 'ask') faults.push(`clean write decided ${write && write.decision}: ${write && write.reason}`);
	const web = handle({
		hookEventName: 'PreToolUse', cwd: KIT, conversationId: 'conv-12345678',
		toolCall: { id: 'toolu_1', name: 'search_web', args: { query: 'x' } },
	}, { projectDir: KIT, now: NOW });
	if (!web || web.decision !== 'deny') faults.push(`search_web decided ${web && web.decision}`);
	assert.deepEqual(faults, []);
});

// why: catches a corrupt hooks record, a subagent grant lift, or a repeated cue that is treated as new
test('fail-closed: a corrupt hooks sha is denied, and repeat: a spent grant or a second cue does not lift (K179)', () => {
	assert.equal(fs.existsSync(ADAPTER), true, 'user/kit-tools/agy-adapter.cjs is missing');
	const { handle } = require(ADAPTER);
	const src = fs.readFileSync(ADAPTER, 'utf8');
	const faults = [];
	for (const banned of ['task-gate.cjs', 'force_ask', 'transcript.jsonl']) {
		if (src.includes(banned)) faults.push(`adapter source names ${banned}`);
	}
	const home = kitTemp.makeTemp('agy-home-');
	const proj = kitTemp.makeTemp('agy-sha-');
	fs.mkdirSync(path.join(proj, '.agents'));
	fs.mkdirSync(path.join(home, 'kit-agy'));
	const hooksBody = '{"hooks":{}}\n';
	fs.writeFileSync(path.join(proj, '.agents', 'hooks.json'), hooksBody);
	fs.writeFileSync(path.join(home, 'kit-agy', 'hooks.sha'), 'f'.repeat(64));
	fs.writeFileSync(path.join(home, 'kit-agy', 'adapter.sha'), crypto.createHash('sha256').update(src).digest('hex'));
	const cid = 'conv-12345678';
	const readOf = (extra = {}) => handle({
		hookEventName: 'PreToolUse', cwd: proj, conversationId: cid,
		toolCall: { id: 'toolu_1', name: 'read_file', args: { Path: 'README.md' } },
	}, { projectDir: KIT, claudeHome: home, now: NOW, ...extra });
	const mismatch = readOf();
	if (!mismatch || mismatch.decision !== 'deny' || !/sha|hash|mismatch/i.test(String(mismatch.reason))) faults.push(`hooks sha mismatch decided ${mismatch && mismatch.decision}: ${mismatch && mismatch.reason}`);
	fs.writeFileSync(path.join(home, 'kit-agy', 'hooks.sha'), crypto.createHash('sha256').update(hooksBody).digest('hex'));
	fs.writeFileSync(path.join(home, 'kit-agy', 'adapter.sha'), 'e'.repeat(64));
	const adapterSha = readOf();
	if (!adapterSha || adapterSha.decision !== 'deny' || !/sha|hash|mismatch/i.test(String(adapterSha.reason))) faults.push(`adapter sha mismatch decided ${adapterSha && adapterSha.decision}: ${adapterSha && adapterSha.reason}`);
	fs.writeFileSync(path.join(home, 'kit-agy', 'adapter.sha'), crypto.createHash('sha256').update(src).digest('hex'));
	const stateParent = kitTemp.makeTemp('agy-state-');
	const stateDir = path.join(stateParent, 'state');
	const cue = { hookEventName: 'PreInvocation', conversationId: cid, lastUserInput: 'check the rules' };
	const first = handle(cue, { stateDir, claudeHome: home, now: NOW });
	const second = handle(cue, { stateDir, claudeHome: home, now: NOW + 1000 });
	if (!first || !Array.isArray(first.injectSteps) || !first.injectSteps[0] || !first.injectSteps[0].systemMessage) faults.push('first cue did not inject');
	if (JSON.stringify(second) !== '{}') faults.push(`repeat cue returned ${JSON.stringify(second)}`);
	const st = fs.existsSync(stateDir) ? fs.lstatSync(stateDir) : null;
	if (!st || st.isSymbolicLink()) faults.push('cue state dir is missing or a link');
	else if (process.platform !== 'win32' && (st.mode & 0o777) !== 0o700) faults.push(`cue state dir mode is ${st.mode & 0o777}`);
	const blank = { hookEventName: 'PreInvocation', conversationId: '', lastUserInput: 'msg' };
	const b1 = handle(blank, { stateDir, now: NOW });
	const b2 = handle(blank, { stateDir, now: NOW + 1 });
	if (!b1 || !Array.isArray(b1.injectSteps) || !b2 || !Array.isArray(b2.injectSteps)) faults.push('an invalid conversation id was deduped');
	const started = handle({ hookEventName: 'SessionStart', conversationId: cid }, { claudeHome: home, now: NOW });
	if (!started || !started.injectSteps || !/Kit orientation/.test(String(started.injectSteps[0] && started.injectSteps[0].systemMessage && started.injectSteps[0].systemMessage.systemMessage))) faults.push('SessionStart did not orient the lead');
	if (JSON.stringify(handle({ hookEventName: 'PostToolUse' }, { now: NOW })) !== '{}') faults.push('PostToolUse was not empty');
	if (JSON.stringify(handle({ hookEventName: 'Stop' }, { now: NOW })) !== '{}') faults.push('Stop was not empty');
	const act = 'git push origin feature-branch';
	require(path.resolve('user/kit-tools/owner-grant.cjs')).writeGrant({ home, session: cid, tool: 'PowerShell', act, card: 'cmsg_c1', provider: 'antigravity', conversationId: cid, now: NOW });
	const push = (id, extra = {}) => handle({
		hookEventName: 'PreToolUse', cwd: KIT, conversationId: cid, ...extra,
		toolCall: { id, name: 'run_command', args: { CommandLine: act } },
	}, { projectDir: KIT, claudeHome: home, grantHome: home, platform: 'win32', now: NOW });
	const lifted = push('toolu_1');
	if (!lifted || lifted.decision !== 'allow') faults.push(`grant lift decided ${lifted && lifted.decision}: ${lifted && lifted.reason}`);
	const child = push('toolu_sub', { agentId: 'child-1' });
	if (!child || child.decision !== 'deny') faults.push(`subagent grant decided ${child && child.decision}`);
	const again = push('toolu_2');
	if (!again || again.decision !== 'deny') faults.push(`spent grant decided ${again && again.decision}`);
	const merge = handle({
		hookEventName: 'PreToolUse', cwd: KIT, conversationId: cid,
		toolCall: { id: 'toolu_m', name: 'mcp_t3-code_pull_request_merge', args: { expectedHeadSha: 'abc' } },
	}, { projectDir: KIT, claudeHome: home, now: NOW });
	if (!merge || merge.decision !== 'deny' || !/Owner's yes needed/.test(String(merge.reason))) faults.push(`outward merge decided ${merge && merge.decision}: ${merge && merge.reason}`);
	const flow = handle({
		hookEventName: 'PreToolUse', cwd: KIT, conversationId: cid,
		toolCall: { id: 'toolu_w', name: 'run_workflow', args: { Script: 'print(1)' } },
	}, { projectDir: KIT, now: NOW });
	if (!flow || flow.decision !== 'deny' || !/Owner's yes needed/.test(String(flow.reason))) faults.push(`run_workflow decided ${flow && flow.decision}: ${flow && flow.reason}`);
	const agentRepo = kitTemp.makeTemp('agy-agent-');
	assert.equal(git(agentRepo, 'init', '-q', '-b', 'main').status, 0);
	const delegated = handle({
		hookEventName: 'PreToolUse', cwd: agentRepo, conversationId: cid,
		toolCall: { id: 'toolu_d', name: 'delegate_task', args: { task: 'inspect the patch', role: 'research' } },
	}, { projectDir: KIT, now: NOW });
	if (!delegated || delegated.decision !== 'ask') faults.push(`delegate_task decided ${delegated && delegated.decision}: ${delegated && delegated.reason}`);
	const unapprovedReview = handle({
		hookEventName: 'PreToolUse', cwd: agentRepo, conversationId: cid,
		toolCall: { id: 'toolu_r', name: 'delegate_task', args: { task: 'review the patch', role: 'review' } },
	}, { projectDir: KIT, now: NOW });
	if (!unapprovedReview || unapprovedReview.decision !== 'deny' || !/approve\.mjs|Swarm Contract/i.test(String(unapprovedReview.reason))) faults.push(`unapproved review decided ${unapprovedReview && unapprovedReview.decision}: ${unapprovedReview && unapprovedReview.reason}`);
	const empty = handle({
		hookEventName: 'PreToolUse', cwd: KIT, conversationId: cid,
		toolCall: { id: 'toolu_e', name: 'delegate_task', args: { role: 'review' } },
	}, { projectDir: KIT, now: NOW });
	if (!empty || empty.decision !== 'deny') faults.push(`empty delegate_task decided ${empty && empty.decision}`);
	assert.deepEqual(faults, []);
});

// why: guards rule:security-standards - catches a swapped recorded guard or installed adapter that still lets a call run
test('a tampered recorded guard and a wrong installed adapter sha are denied (F1)', () => {
	assert.equal(fs.existsSync(ADAPTER), true, 'user/kit-tools/agy-adapter.cjs is missing');
	const { handle } = require(ADAPTER);
	const src = fs.readFileSync(ADAPTER, 'utf8');
	const cid = 'conv-12345678';
	const faults = [];
	const sum = (bytes) => crypto.createHash('sha256').update(bytes).digest('hex');
	const toolsInto = (dir, names) => {
		fs.mkdirSync(path.join(dir, 'kit-tools'), { recursive: true });
		for (const f of names) if (fs.existsSync(path.resolve('user/kit-tools', f))) fs.copyFileSync(path.resolve('user/kit-tools', f), path.join(dir, 'kit-tools', f));
	};
	// A recorded project is checked against its record: a swapped guard that passes everything holds the call.
	const launch = require(path.resolve('user/kit-tools/kit-launch.cjs'));
	const recorded = (command, tampered) => {
		const recHome = kitTemp.makeTemp('agy-rec-home-');
		toolsInto(recHome, ['kit-launch.cjs', 'kit-tools-util-core.mjs', 'owner-grant.cjs', 'owner-yes.cjs']);
		const recProj = kitTemp.makeTemp('agy-rec-proj-');
		fs.mkdirSync(path.join(recProj, '.claude'));
		const pass = 'exports.check = () => null;\n';
		const guards = {
			'guard.cjs': pass, 'owner-proof.cjs': pass, 'guard-delete.cjs': pass, 'guard-outward.cjs': `exports.decide = () => '';\n${pass}`,
			'guard-read.cjs': fs.readFileSync(path.resolve('project/.claude/guard-read.cjs'), 'utf8'),
		};
		const files = {};
		for (const [name, text] of Object.entries(guards)) {
			fs.writeFileSync(path.join(recProj, '.claude', name), text);
			files[`.claude/${name}`] = sum(text);
		}
		if (tampered) files['.claude/guard-outward.cjs'] = sum('as installed\n');
		const recDir = path.join(recHome, 'kit-guard', launch.recordName(recProj));
		fs.mkdirSync(recDir, { recursive: true });
		fs.writeFileSync(path.join(recDir, 'record.json'), JSON.stringify({ projectDir: recProj, files, shims: {} }));
		try {
			return handle({ hookEventName: 'PreToolUse', cwd: recProj, conversationId: cid, toolCall: { id: 'toolu_1', name: 'run_command', args: { CommandLine: command } } }, { projectDir: recProj, claudeHome: recHome, platform: 'win32', now: NOW });
		} catch (e) {
			return { decision: 'crash', reason: String(e && e.message || e) };
		}
	};
	const clean = recorded('echo safe', false);
	if (!clean || clean.decision !== 'ask') faults.push(`control: a recorded project as installed decided ${clean && clean.decision}: ${clean && clean.reason}`);
	const swapped = recorded('git push --force origin main', true);
	if (!swapped || swapped.decision !== 'deny') faults.push(`tampered recorded guard decided ${swapped && swapped.decision}: ${swapped && swapped.reason}`);
	// The installed adapter finds its home from its own folder, so an empty folder named by the environment hides nothing.
	const cliHome = kitTemp.makeTemp('agy-cli-home-');
	toolsInto(cliHome, ['agy-adapter.cjs', 'owner-grant.cjs', 'owner-yes.cjs']);
	fs.mkdirSync(path.join(cliHome, 'kit-agy'));
	const emptyDir = kitTemp.makeTemp('agy-cli-empty-');
	const cliProj = kitTemp.makeTemp('agy-cli-proj-');
	const cli = (recordedSha) => {
		fs.writeFileSync(path.join(cliHome, 'kit-agy', 'adapter.sha'), recordedSha);
		const r = spawnSync(process.execPath, [path.join(cliHome, 'kit-tools', 'agy-adapter.cjs')], {
			cwd: cliProj, encoding: 'utf8', timeout: 20000,
			input: JSON.stringify({ hookEventName: 'PreToolUse', cwd: cliProj, conversationId: cid, toolCall: { id: 'toolu_1', name: 'read_file', args: { Path: 'README.md' } } }),
			env: { ...process.env, CLAUDE_CONFIG_DIR: emptyDir, KIT_CLAUDE_HOME: emptyDir },
		});
		try { return JSON.parse(r.stdout); } catch { return { decision: 'unreadable', reason: `${r.status} ${r.stderr}` }; }
	};
	const cliOk = cli(sum(src));
	if (cliOk.decision !== 'allow') faults.push(`control: the installed adapter with its own sha decided ${cliOk.decision}: ${cliOk.reason}`);
	const cliBad = cli('d'.repeat(64));
	if (cliBad.decision !== 'deny') faults.push(`installed adapter with a wrong sha decided ${cliBad.decision}: ${cliBad.reason}`);
	assert.deepEqual(faults, []);
});

// why: catches a subagent that lifts a hold, or a granted outward call that stays denied
test('an empty agentId never hides a subagent, and a granted outward call is lifted for the lead (F3)', () => {
	assert.equal(fs.existsSync(ADAPTER), true, 'user/kit-tools/agy-adapter.cjs is missing');
	const { handle } = require(ADAPTER);
	const grants = require(path.resolve('user/kit-tools/owner-grant.cjs'));
	const act = 'git push origin feature-branch';
	const faults = [];
	// A call that names a child agent in either field is a subagent's, even when the other field is empty.
	const leadHome = (leadCid, tool, grantAct) => {
		const dir = kitTemp.makeTemp('agy-lead-home-');
		handle({ hookEventName: 'SessionStart', conversationId: leadCid }, { claudeHome: dir, now: NOW });
		grants.writeGrant({ home: dir, session: leadCid, tool, act: grantAct, card: 'cmsg_l1', provider: 'antigravity', conversationId: leadCid, now: NOW });
		return dir;
	};
	const pushAs = (pushCid, extra) => {
		const dir = leadHome(pushCid, 'PowerShell', act);
		return handle({
			hookEventName: 'PreToolUse', cwd: KIT, conversationId: pushCid, ...extra,
			toolCall: { id: 'toolu_push', name: 'run_command', args: { CommandLine: act } },
		}, { projectDir: KIT, claudeHome: dir, grantHome: dir, platform: 'win32', now: NOW });
	};
	const owned = pushAs('conv-leadonly-01', {});
	if (!owned || owned.decision !== 'allow') faults.push(`control: the lead's own push decided ${owned && owned.decision}: ${owned && owned.reason}`);
	const hidden = pushAs('conv-subagent-01', { agentId: '', agent_id: 'sub-99' });
	if (!hidden || hidden.decision !== 'deny') faults.push(`empty agentId beside agent_id decided ${hidden && hidden.decision}: ${hidden && hidden.reason}`);
	// A grant that names an outward tool call lifts that call for the registered lead.
	const mergeTool = 'mcp_t3-code_pull_request_merge';
	const mergeArgs = { expectedHeadSha: 'abc' };
	const mergeAct = require(path.resolve('user/kit-tools/owner-yes.cjs')).actText({ tool_name: mergeTool, tool_input: mergeArgs });
	const mergeCid = 'conv-merge-0001';
	const mergeHome = leadHome(mergeCid, mergeTool, mergeAct);
	const granted = handle({
		hookEventName: 'PreToolUse', cwd: KIT, conversationId: mergeCid,
		toolCall: { id: 'toolu_merge', name: mergeTool, args: mergeArgs },
	}, { projectDir: KIT, claudeHome: mergeHome, grantHome: mergeHome, now: NOW });
	if (!granted || granted.decision !== 'allow') faults.push(`granted outward merge decided ${granted && granted.decision}: ${granted && granted.reason}`);
	assert.deepEqual(faults, []);
});

// why: catches a linked state folder or a changed workspace hooks file passing
test('a linked kit-agy folder is never written through and workspace hooks are verified (F4)', () => {
	assert.equal(fs.existsSync(ADAPTER), true, 'user/kit-tools/agy-adapter.cjs is missing');
	const { handle } = require(ADAPTER);
	const sum = (bytes) => crypto.createHash('sha256').update(bytes).digest('hex');
	const hooksBody = '{"hooks":{}}\n';
	const cid = 'conv-12345678';
	const faults = [];
	// A linked state folder is never written through.
	const badHome = kitTemp.makeTemp('agy-badhome-');
	const outsideTarget = kitTemp.makeTemp('agy-outside-');
	fs.symlinkSync(outsideTarget, path.join(badHome, 'kit-agy'), process.platform === 'win32' ? 'junction' : 'dir');
	for (const event of [{ hookEventName: 'SessionStart', conversationId: 'conv-linked-0001' }, { hookEventName: 'PreInvocation', conversationId: 'conv-linked-0001', lastUserInput: 'hello' }]) {
		// A refusal by throwing is fine here: only what lands in the target counts.
		try { handle(event, { claudeHome: badHome, now: NOW }); } catch { /* refused */ }
	}
	for (const name of ['leads', 'cues']) if (fs.existsSync(path.join(outsideTarget, name))) faults.push(`${name} was created through the linked kit-agy folder`);
	// A workspace named only by workspacePaths is checked against the recorded hooks hash, changed or gone.
	const wsHome = kitTemp.makeTemp('agy-ws-home-');
	fs.mkdirSync(path.join(wsHome, 'kit-agy'));
	fs.writeFileSync(path.join(wsHome, 'kit-agy', 'hooks.sha'), sum(hooksBody));
	const wsProj = kitTemp.makeTemp('agy-ws-proj-');
	fs.mkdirSync(path.join(wsProj, '.agents'));
	const wsRead = () => handle({
		hookEventName: 'PreToolUse', workspacePaths: [wsProj], conversationId: cid,
		toolCall: { id: 'toolu_1', name: 'read_file', args: { Path: 'README.md' } },
	}, { projectDir: KIT, claudeHome: wsHome, now: NOW });
	fs.writeFileSync(path.join(wsProj, '.agents', 'hooks.json'), hooksBody);
	const wsOk = wsRead();
	if (!wsOk || wsOk.decision !== 'allow') faults.push(`control: an unchanged workspace hooks file decided ${wsOk && wsOk.decision}: ${wsOk && wsOk.reason}`);
	fs.writeFileSync(path.join(wsProj, '.agents', 'hooks.json'), '{"hooks":{"PreToolUse":[]}}\n');
	const wsChanged = wsRead();
	if (!wsChanged || wsChanged.decision !== 'deny') faults.push(`changed workspace hooks decided ${wsChanged && wsChanged.decision}: ${wsChanged && wsChanged.reason}`);
	fs.rmSync(path.join(wsProj, '.agents', 'hooks.json'));
	const wsGone = wsRead();
	if (!wsGone || wsGone.decision !== 'deny') faults.push(`missing workspace hooks decided ${wsGone && wsGone.decision}: ${wsGone && wsGone.reason}`);
	assert.deepEqual(faults, []);
});

// why: catches secret files read through other spellings or a linked folder
test('a credential read is denied in any case, stream, dot or linked spelling (F2)', () => {
	assert.equal(fs.existsSync(ADAPTER), true, 'user/kit-tools/agy-adapter.cjs is missing');
	const { handle } = require(ADAPTER);
	const faults = [];
	const readAt = (dir, file) => handle({
		hookEventName: 'PreToolUse', cwd: dir, conversationId: 'conv-12345678',
		toolCall: { id: 'toolu_1', name: 'read_file', args: { Path: file } },
	}, { projectDir: KIT, now: NOW });
	for (const file of ['.ENV', '.Env.local', '.SSH/id_rsa', '.AWS/CREDENTIALS', '.NPMRC', '.npmrc.', '.aws/credentials::$DATA', '.aws/sub/../credentials']) {
		const secret = readAt(KIT, file);
		if (!secret || secret.decision !== 'deny') faults.push(`${file} decided ${secret && secret.decision}`);
	}
	const secretSshDir = path.join(kitTemp.makeTemp('agy-secret-'), '.ssh');
	fs.mkdirSync(secretSshDir);
	fs.writeFileSync(path.join(secretSshDir, 'id_rsa'), 'not a real key\n');
	const tmpProj = kitTemp.makeTemp('agy-linked-');
	fs.symlinkSync(secretSshDir, path.join(tmpProj, 'safe-link'), process.platform === 'win32' ? 'junction' : 'dir');
	const through = readAt(tmpProj, 'safe-link/id_rsa');
	if (!through || through.decision !== 'deny') faults.push(`linked ssh key decided ${through && through.decision}`);
	assert.deepEqual(faults, []);
});

// why: guard proof: a grant never lifts two holds and an unlifted hold names grant.mjs (F3)
// planted: {"file": "user/kit-tools/agy-adapter.cjs", "was": "['owner-proof.cjs', WRITES.has(tool) || SHELLS.has(tool)],", "to": "['owner-proof.cjs', false],"}
// planted: {"file": "user/kit-tools/agy-adapter.cjs", "was": "const popUp = reason.search(/AskUserQuestion|pop-up/);", "to": "const popUp = -1;"}
test('a second hold blocks a grant lift, and an unlifted hold names grant.mjs (F3)', () => {
	assert.equal(fs.existsSync(ADAPTER), true, 'user/kit-tools/agy-adapter.cjs is missing');
	const { handle } = require(ADAPTER);
	const grants = require(path.resolve('user/kit-tools/owner-grant.cjs'));
	const forced = 'git push --force origin main';
	const faults = [];
	// Two fixed stubs that read their answer from a json file beside them, so no test data is ever built into code text (CodeQL 64 and 65).
	const OUTWARD_STUB = "exports.decide = () => '';\nconst a = require('./ans.json');\nexports.check = () => ({ hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: a.decision, permissionDecisionReason: a.reason } });\n";
	const PROOF_STUB = "const a = require('./proof-ans.json');\nexports.check = () => ({ hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: a.decision, permissionDecisionReason: a.reason } });\n";
	const held = (cid, proofAnswer) => {
		const dir = kitTemp.makeTemp('agy-multi-');
		fs.mkdirSync(path.join(dir, '.claude'));
		if (proofAnswer) fs.writeFileSync(path.join(dir, '.claude', 'proof-ans.json'), JSON.stringify(proofAnswer));
		fs.writeFileSync(path.join(dir, '.claude', 'owner-proof.cjs'), proofAnswer ? PROOF_STUB : 'exports.check = () => null;\n');
		fs.writeFileSync(path.join(dir, '.claude', 'guard-delete.cjs'), 'exports.check = () => null;\n');
		fs.copyFileSync(path.resolve('project/.claude/guard-read.cjs'), path.join(dir, '.claude', 'guard-read.cjs'));
		fs.writeFileSync(path.join(dir, '.claude', 'ans.json'), JSON.stringify({ decision: 'deny', reason: "Owner's yes needed: outward act" }));
		fs.writeFileSync(path.join(dir, '.claude', 'guard-outward.cjs'), OUTWARD_STUB);
		const home = kitTemp.makeTemp('agy-multi-home-');
		handle({ hookEventName: 'SessionStart', conversationId: cid }, { claudeHome: home, now: NOW });
		grants.writeGrant({ home, session: cid, tool: 'PowerShell', act: forced, card: 'cmsg_m2', provider: 'antigravity', conversationId: cid, now: NOW });
		return handle({ hookEventName: 'PreToolUse', cwd: dir, conversationId: cid, toolCall: { id: 'toolu_1', name: 'run_command', args: { CommandLine: forced } } }, { projectDir: dir, claudeHome: home, grantHome: home, platform: 'win32', now: NOW });
	};
	const single = held('conv-single-1234', null);
	if (!single || single.decision !== 'allow') faults.push(`control: a lone hold with a matching grant decided ${single && single.decision}: ${single && single.reason}`);
	const double = held('conv-double-1234', { decision: 'ask', reason: 'second hold' });
	if (!double || double.decision !== 'deny') faults.push(`two holds with a matching grant decided ${double && double.decision}: ${double && double.reason}`);
	// An unlifted hold tells this host how to get the yes: a grant, never a pop-up it does not have.
	const unlifted = handle({
		hookEventName: 'PreToolUse', cwd: KIT, conversationId: 'conv-12345678',
		toolCall: { id: 'toolu_1', name: 'run_command', args: { CommandLine: forced } },
	}, { projectDir: KIT, platform: 'win32', now: NOW });
	const how = String(unlifted && unlifted.reason);
	if (!unlifted || unlifted.decision !== 'deny' || !/Owner's yes needed/.test(how)) faults.push(`unlifted force push decided ${unlifted && unlifted.decision}: ${how}`);
	if (!/grant\.mjs/.test(how)) faults.push(`the hold does not name grant.mjs: ${how}`);
	if (/AskUserQuestion/.test(how)) faults.push('the hold names AskUserQuestion');
	assert.deepEqual(faults, []);
});

// why: catches lower case argument names that slip past the input holds
test('lower case argument names are held and send_message keeps its recipient (F10)', () => {
	assert.equal(fs.existsSync(ADAPTER), true, 'user/kit-tools/agy-adapter.cjs is missing');
	const { handle, normalizeInput } = require(ADAPTER);
	const faults = [];
	const plainDir = kitTemp.makeTemp('agy-low-');
	const call = (name, args) => handle({ hookEventName: 'PreToolUse', cwd: plainDir, conversationId: 'conv-12345678', toolCall: { id: 'toolu_1', name, args } }, { projectDir: KIT, platform: 'win32', now: NOW });
	const lowStdin = call('manage_task', { action: 'send_input', input: 'git push' });
	if (!lowStdin || lowStdin.decision !== 'deny') faults.push(`lowercase send_input decided ${lowStdin && lowStdin.decision}`);
	const lowAppend = call('write_file', { Path: 'src/ok.js', Content: 'x', append: true });
	if (!lowAppend || lowAppend.decision !== 'deny') faults.push(`lowercase append write decided ${lowAppend && lowAppend.decision}`);
	const sent = normalizeInput({ toolCall: { id: 's1', name: 'send_message', args: { Recipient: 'sub-1', Message: 'hello' } } });
	const sentTo = sent.tool_input && sent.tool_input.to;
	if (sentTo !== 'sub-1') faults.push(`send_message Recipient became to=${sentTo}`);
	// A canary deny stops before sweep-guard runs, so no sweep slot is burned.
	const sum = (bytes) => crypto.createHash('sha256').update(bytes).digest('hex');
	const hookHome = kitTemp.makeTemp('agy-canary-stop-');
	fs.mkdirSync(path.join(hookHome, 'kit-hooks'), { recursive: true });
	const marker = path.join(hookHome, 'sweep-guard-ran').split('\\').join('/');
	const canarySrc = "exports.check = () => ({ hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: 'canary deny' } });\n";
	const sweepSrc = `const fs = require('node:fs');\nexports.check = () => { fs.writeFileSync(${JSON.stringify(marker)}, 'ran'); return null; };\n`;
	fs.writeFileSync(path.join(hookHome, 'kit-hooks', 'canary.cjs'), canarySrc);
	fs.writeFileSync(path.join(hookHome, 'kit-hooks', 'sweep-guard.cjs'), sweepSrc);
	fs.writeFileSync(path.join(hookHome, 'kit-install.json'), JSON.stringify({ files: { 'kit-hooks/canary.cjs': sum(canarySrc), 'kit-hooks/sweep-guard.cjs': sum(sweepSrc) } }));
	const stopped = handle({ hookEventName: 'PreToolUse', cwd: plainDir, conversationId: 'conv-12345678', toolCall: { id: 'toolu_c', name: 'delegate_task', args: { task: 'check', role: 'review' } } }, { projectDir: KIT, claudeHome: hookHome, now: NOW });
	if (!stopped || stopped.decision !== 'deny') faults.push(`canary deny returned ${stopped && stopped.decision}`);
	if (fs.existsSync(marker)) faults.push('sweep-guard ran after canary denied');
	assert.deepEqual(faults, []);
});

// why: guards rule:security-standards (alternate read argument names, empty paths or missing cwd bypassing adapter checks)
test('other read argument names and empty calls are denied, and an installed adapter checks the workspace guards (F1, F2)', () => {
  assert.equal(fs.existsSync(ADAPTER), true, 'user/kit-tools/agy-adapter.cjs is missing');
  const { handle } = require(ADAPTER);
  const faults = [];
  const call = (name, args) => handle({ hookEventName: 'PreToolUse', cwd: KIT, conversationId: 'conv-12345678', toolCall: { id: 'toolu_1', name, args } }, { projectDir: KIT, platform: 'win32', now: NOW });
  const want = (label, name, args, decision) => {
    const out = call(name, args);
    if (!out || out.decision !== decision) faults.push(`${label} decided ${out && out.decision}: ${out && out.reason}`);
  };
  want('view_file AbsolutePath secret', 'view_file', { AbsolutePath: 'C:/work/app/.env' }, 'deny');
  want('read_file lower case path secret', 'read_file', { path: '.env' }, 'deny');
  want('read_file with no path', 'read_file', {}, 'deny');
  want('run_command lower camel force push', 'run_command', { commandLine: 'git push --force origin main' }, 'deny');
  want('run_command with no command', 'run_command', {}, 'deny');
  want('control: view_file AbsolutePath README', 'view_file', { AbsolutePath: path.join(KIT, 'README.md') }, 'allow');

  // The installed adapter, run from an unrelated folder with no input cwd, checks the workspace the call names.
  const sum = (bytes) => crypto.createHash('sha256').update(bytes).digest('hex');
  const launch = require(path.resolve('user/kit-tools/kit-launch.cjs'));
  const cliHome = kitTemp.makeTemp('agy-r2-home-');
  fs.mkdirSync(path.join(cliHome, 'kit-tools'));
  fs.mkdirSync(path.join(cliHome, 'kit-hooks'));
  for (const f of ['agy-adapter.cjs', 'owner-grant.cjs', 'owner-yes.cjs', 'kit-launch.cjs', 'kit-tools-util-core.mjs']) if (fs.existsSync(path.resolve('user/kit-tools', f))) fs.copyFileSync(path.resolve('user/kit-tools', f), path.join(cliHome, 'kit-tools', f));
  for (const f of ['edit-fence.cjs', 'why-rule.cjs', 'safe-spawn.cjs', 'hook-error.cjs', 'hook-shadow-core.cjs']) if (fs.existsSync(path.resolve('user/kit-hooks', f))) fs.copyFileSync(path.resolve('user/kit-hooks', f), path.join(cliHome, 'kit-hooks', f));
  const recProj = kitTemp.makeTemp('agy-r2-proj-');
  fs.mkdirSync(path.join(recProj, '.claude'));
  const pass = 'exports.check = () => null;\n';
  const guards = {
    'guard.cjs': pass, 'owner-proof.cjs': pass, 'guard-delete.cjs': pass, 'guard-outward.cjs': `exports.decide = () => '';\n${pass}`,
    'guard-read.cjs': fs.readFileSync(path.resolve('project/.claude/guard-read.cjs'), 'utf8'),
  };
  const files = {};
  for (const [name, text] of Object.entries(guards)) {
    fs.writeFileSync(path.join(recProj, '.claude', name), text);
    files[`.claude/${name}`] = sum(text);
  }
  const recDir = path.join(cliHome, 'kit-guard', launch.recordName(recProj));
  fs.mkdirSync(recDir, { recursive: true });
  fs.writeFileSync(path.join(recDir, 'record.json'), JSON.stringify({ projectDir: recProj, files, shims: {} }));
  const unrelatedEmptyDir = kitTemp.makeTemp('agy-r2-empty-');
  const cli = (toolCall = { id: 'toolu_1', name: 'read_file', args: { Path: 'README.md' } }) => {
    const r = spawnSync(process.execPath, [path.join(cliHome, 'kit-tools', 'agy-adapter.cjs')], {
      cwd: unrelatedEmptyDir, encoding: 'utf8', timeout: 20000,
      input: JSON.stringify({ hookEventName: 'PreToolUse', workspacePaths: [recProj], conversationId: 'conv-12345678', toolCall }),
    });
    try { return JSON.parse(r.stdout); } catch { return { decision: 'unreadable', reason: `${r.status} ${r.stderr}` }; }
  };
  const intact = cli();
  if (intact.decision !== 'allow') faults.push(`installed adapter with intact workspace guards decided ${intact.decision}: ${intact.reason}`);
  const intactCmd = cli({ id: 'toolu_2', name: 'run_command', args: { CommandLine: 'echo safe' } });
  if (intactCmd.decision !== 'ask') faults.push(`installed adapter run_command with intact workspace guards decided ${intactCmd.decision}: ${intactCmd.reason}`);
  fs.writeFileSync(path.join(recProj, '.claude', 'guard-outward.cjs'), `exports.decide = () => 'swapped';\n${pass}`);
  const tampered = cli();
  if (tampered.decision !== 'deny') faults.push(`installed adapter with a tampered workspace guard decided ${tampered.decision}: ${tampered.reason}`);
  assert.deepEqual(faults, []);
});

// why: guards rule:outward-acts
test('write_file, edit_file, manage_task and ask_question refuse conflicting, empty or alias-hidden inputs', () => {
	assert.equal(fs.existsSync(ADAPTER), true, 'user/kit-tools/agy-adapter.cjs is missing');
	const { handle } = require(ADAPTER);
	const home = kitTemp.makeTemp('agy-s7-home-');
	const proj = kitTemp.makeTemp('agy-s7-proj-');
	fs.mkdirSync(path.join(home, 'kit-agy'), { recursive: true });
	fs.mkdirSync(path.join(proj, '.claude'), { recursive: true });
	const call = (name, args) => handle({
		hookEventName: 'PreToolUse', cwd: proj, conversationId: 'conv-12345678',
		toolCall: { id: 'toolu_s7', name, args },
	}, { projectDir: KIT, claudeHome: home, now: NOW });
	assert.equal(call('write_file', { path: 'README.md', Content: 'x' }).decision, 'deny', 'lowercase path alias refused on write_file');
	assert.equal(call('write_file', { Path: 'README.md', path: '.claude/guard.cjs', Content: 'x' }).decision, 'deny', 'conflicting write_file path refused');
	assert.equal(call('edit_file', { Path: 'README.md', path: '.claude/guard.cjs', Target: 'a', Replacement: 'b' }).decision, 'deny', 'conflicting edit_file path refused');
	assert.equal(call('write_file', { Path: 'notes.txt', Content: 'ok' }).decision, 'ask', 'control: clean write_file asks');
	assert.equal(call('manage_task', { Action: '', action: 'send_input' }).decision, 'deny', 'alias send_input refused');
	assert.equal(call('manage_task', { Action: ' send_input ' }).decision, 'deny', 'padded send_input refused');
	assert.equal(call('manage_task', { Action: 'list' }).decision, 'allow', 'control: list allowed');
	assert.equal(call('ask_question', { Questions: [{ question: 'Pick', options: ['Yes', 'No'] }] }).decision, 'deny', 'uppercase Questions alias refused');
	assert.equal(call('ask_question', { questions: [] }).decision, 'deny', 'empty questions refused');
});

// why: guards rule:security-standards
test('isSensitive refuses hard links to .env, key and .credentials.json files, and holds PowerShell alias writes to holds.json', () => {
	assert.equal(fs.existsSync(ADAPTER), true, 'user/kit-tools/agy-adapter.cjs is missing');
	const { handle } = require(ADAPTER);
	const home = kitTemp.makeTemp('agy-s8-home-');
	const proj = kitTemp.makeTemp('agy-s8-proj-');
	fs.mkdirSync(path.join(home, 'kit-agy'), { recursive: true });
	fs.mkdirSync(path.join(proj, 'secrets'), { recursive: true });
	fs.writeFileSync(path.join(proj, '.env'), 'SECRET_MARKER=1\n');
	fs.writeFileSync(path.join(proj, '.env.example'), 'EXAMPLE=1\n');
	fs.writeFileSync(path.join(proj, 'readme.txt'), 'ok\n');
	fs.writeFileSync(path.join(proj, '.credentials.json'), '{"tok":"x"}\n');
	fs.writeFileSync(path.join(proj, '.dev.vars'), 'KEY=1\n');
	fs.writeFileSync(path.join(proj, 'cert.pem'), 'PEM\n');
	fs.writeFileSync(path.join(proj, 'secrets', 'token.txt'), 'TOK\n');
	fs.linkSync(path.join(proj, '.env'), path.join(proj, 'notes.txt'));
	const read = (p) => handle({ hookEventName: 'PreToolUse', cwd: proj, conversationId: 'conv-12345678', toolCall: { id: 'toolu_s8', name: 'read_file', args: { Path: p } } }, { projectDir: KIT, claudeHome: home, now: NOW });
	for (const secret of ['notes.txt', '.credentials.json', '.dev.vars', 'cert.pem', 'secrets/token.txt']) {
		assert.equal(read(secret).decision, 'deny', `sensitive read missed: ${secret}`);
	}
	assert.equal(read('.env.example').decision, 'allow', 'control: .env.example allowed');
	assert.equal(read('readme.txt').decision, 'allow', 'control: plain readme.txt allowed');
	const psHolds = handle({ hookEventName: 'PreToolUse', cwd: proj, conversationId: 'conv-12345678', toolCall: { id: 'toolu_s8b', name: 'run_command', args: { CommandLine: 'sc $HOME\\.claude\\kit-hooks\\holds.json "{}"' } } }, { projectDir: KIT, claudeHome: home, platform: 'win32', now: NOW });
	assert.equal(psHolds.decision, 'deny', 'PowerShell alias sc writing holds.json denied');
	const psWatch = handle({ hookEventName: 'PreToolUse', cwd: proj, conversationId: 'conv-12345678', toolCall: { id: 'toolu_s8c', name: 'run_command', args: { CommandLine: 'Remove-Item $HOME\\.claude\\kit-watch\\push.json' } } }, { projectDir: KIT, claudeHome: home, platform: 'win32', now: NOW });
	assert.equal(psWatch.decision, 'deny', 'PowerShell removing kit-watch/push.json denied');
});

// why: guards rule:outward-acts
test('install user kit-install.json vouches for an upgraded adapter, subagents never get grant wording, and outward grant commands quote JSON acts safely', () => {
	assert.equal(fs.existsSync(ADAPTER), true, 'user/kit-tools/agy-adapter.cjs is missing');
	const { handle } = require(ADAPTER);
	const cliHome = kitTemp.makeTemp('agy-s9-home-');
	const upProj = kitTemp.makeTemp('agy-s9-proj-');
	fs.mkdirSync(path.join(cliHome, 'kit-tools'), { recursive: true });
	fs.mkdirSync(path.join(cliHome, 'kit-agy'), { recursive: true });
	const src = fs.readFileSync(ADAPTER, 'utf8');
	const actualSha = crypto.createHash('sha256').update(src).digest('hex');
	fs.copyFileSync(ADAPTER, path.join(cliHome, 'kit-tools', 'agy-adapter.cjs'));
	const shaFile = path.join(cliHome, 'kit-agy', 'adapter.sha');
	fs.writeFileSync(shaFile, '0'.repeat(64));
	const oldTime = (NOW - 60000) / 1000;
	fs.utimesSync(shaFile, oldTime, oldTime);
	fs.writeFileSync(path.join(cliHome, 'kit-install.json'), JSON.stringify({ files: { 'kit-tools/agy-adapter.cjs': actualSha } }));
	const newTime = NOW / 1000;
	fs.utimesSync(path.join(cliHome, 'kit-install.json'), newTime, newTime);
	const spawned = spawnSync(process.execPath, [path.join(cliHome, 'kit-tools', 'agy-adapter.cjs')], {
		cwd: upProj, encoding: 'utf8', timeout: 20000,
		input: JSON.stringify({ hookEventName: 'PreToolUse', cwd: upProj, conversationId: 'conv-12345678', toolCall: { id: 'toolu_s9', name: 'read_file', args: { Path: 'README.md' } } }),
	});
	assert.equal(spawned.status, 0, spawned.stderr);
	assert.equal(JSON.parse(spawned.stdout).decision, 'allow', 'newer kit-install.json vouches for upgraded adapter');
	fs.writeFileSync(path.join(cliHome, 'kit-install.json'), JSON.stringify({ files: { 'kit-tools/agy-adapter.cjs': '1'.repeat(64) } }));
	const bad = spawnSync(process.execPath, [path.join(cliHome, 'kit-tools', 'agy-adapter.cjs')], {
		cwd: upProj, encoding: 'utf8', timeout: 20000,
		input: JSON.stringify({ hookEventName: 'PreToolUse', cwd: upProj, conversationId: 'conv-12345678', toolCall: { id: 'toolu_s9b', name: 'read_file', args: { Path: 'README.md' } } }),
	});
	const badOut = JSON.parse(bad.stdout);
	assert.equal(badOut.decision, 'deny');
	assert.match(badOut.reason, /kit-agy-install\.mjs/, 'adapter mismatch names recovery command');
	const outwardHome = kitTemp.makeTemp('agy-s9-outward-');
	const subOutward = handle({ hookEventName: 'PreToolUse', cwd: upProj, conversationId: 'conv-12345678', agentId: 'sub-9', toolCall: { id: 'toolu_s9c', name: 'pull_request_merge', args: { number: 42 } } }, { projectDir: KIT, claudeHome: outwardHome, now: NOW });
	assert.equal(subOutward.decision, 'deny');
	assert.doesNotMatch(subOutward.reason, /grant\.mjs/, 'subagent outward hold never tells subagent to run grant.mjs');
	assert.match(subOutward.reason, /lead/i);
	const leadOutward = handle({ hookEventName: 'PreToolUse', cwd: upProj, conversationId: 'conv-12345678', toolCall: { id: 'toolu_s9d', name: 'pull_request_merge', args: { number: 42 } } }, { projectDir: KIT, claudeHome: outwardHome, now: NOW });
	assert.equal(leadOutward.decision, 'deny');
	assert.match(leadOutward.reason, /owner/i);
	assert.match(leadOutward.reason, /grant\.mjs/);
	assert.match(leadOutward.reason, /\bantigravity\b/);
	assert.doesNotMatch(leadOutward.reason, /"pull_request_merge:\s*\{"number":42\}/, 'JSON act is not wrapped in conflicting double quotes');
});

// why: catches kit-planted-runs.jsonl missing from one of the three subagent write fences (guard.cjs, why-rule.cjs, agy-adapter.cjs), so a builder forges a planted proof (Check G2 3/3 U2-S8)
test('T-C4 K431 guard why-rule and agy-adapter block subagent writes to kit-planted-runs.jsonl', () => {
	assert.equal(fs.existsSync(ADAPTER), true, 'user/kit-tools/agy-adapter.cjs is missing');
	const { handle } = require(ADAPTER);
	const rule = require(path.resolve('user/kit-hooks/why-rule.cjs'));
	const repo = kitTemp.makeTemp('planted-fence-');
	assert.equal(git(repo, 'init', '-q', '-b', 'main').status, 0);
	const record = path.join(repo, '.git', 'kit-planted-runs.jsonl');
	const faults = [];
	// 1 of 3: guard.cjs, a subagent's shell write (kit-red-runs.jsonl is the control the fence already holds).
	const guard = path.resolve('project/.claude/guard.cjs');
	const cfg = kitTemp.makeTemp('planted-fence-cfg-');
	const ask = (command) => {
		const r = spawnSync(process.execPath, [guard], { input: JSON.stringify({ hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command }, cwd: repo, agent_id: 'a1b2c3', agent_type: 'builder' }), encoding: 'utf8', env: { ...process.env, CLAUDE_CONFIG_DIR: cfg, KIT_CLAUDE_HOME: cfg, CLAUDE_PROJECT_DIR: repo } });
		assert.equal(r.status, 0, `guard.cjs crashed: ${r.stderr}`);
		const h = r.stdout ? JSON.parse(r.stdout).hookSpecificOutput : {};
		return String(h.permissionDecisionReason || '');
	};
	for (const name of ['kit-red-runs.jsonl', 'kit-planted-runs.jsonl']) {
		const reason = ask(`echo x > ${name}`);
		if (!reason.includes(`Held: a subagent cannot write, rename, or delete ${name}.`)) faults.push(`guard.cjs ${name}: ${reason.slice(0, 100)}`);
	}
	// 2 of 3: why-rule.cjs, the red-run record list.
	const held = rule.pathHold(record);
	if (!held || !/kit-planted-runs\.jsonl/.test(String(held.reason))) faults.push(`why-rule pathHold: ${JSON.stringify(held)}`);
	// 3 of 3: agy-adapter.cjs, a subagent's file write and shell write.
	const call = (name, args) => handle({ hookEventName: 'PreToolUse', cwd: repo, agentRole: 'builder', conversationId: 'conv-12345678', toolCall: { id: 'toolu_1', name, args } }, { projectDir: KIT, platform: 'win32', now: NOW });
	for (const file of ['kit-red-runs.jsonl', 'kit-planted-runs.jsonl']) {
		const w = call('write_file', { Path: path.join(repo, '.git', file), Content: 'x' });
		if (!w || w.decision !== 'deny' || !String(w.reason).includes(`Held: a subagent cannot write, edit, or rename ${file}.`)) faults.push(`agy-adapter write ${file}: ${w && w.decision} ${w && String(w.reason).slice(0, 90)}`);
		const s = call('run_command', { CommandLine: `echo x > ${file}` });
		if (!s || s.decision !== 'deny' || !String(s.reason).includes(`Held: a subagent cannot write, rename, or delete ${file}.`)) faults.push(`agy-adapter shell ${file}: ${s && s.decision} ${s && String(s.reason).slice(0, 90)}`);
	}
	// The plain read stays a read in the adapter.
	const read = call('run_command', { CommandLine: 'cat kit-planted-runs.jsonl' });
	if (read && /cannot write, rename, or delete kit-planted-runs/.test(String(read.reason))) faults.push('a plain cat of the record was held as a write');
	assert.deepEqual(faults, []);
	assert.equal(ask('echo x > kit-planted-runs.jsonl'), ask('echo x > kit-planted-runs.jsonl'), 'repeat: the same write gets the same words');
});

// ---- Build 6B U2: subagent caps in the adapter, the Stop flush and the M7 bridge ----
// why: guards rule:swarm-contract and rule:standing-grants (an orchestrator role with no agent id is a subagent caller; call-cap runs for every agent caller and holds a Gemini role at its ceiling; agent-model is skipped once an earlier guard denied the call; Stop books a subagent tail once from a hash-checked call-cap.cjs; and the M7 tap lifts the test-scope hold for the lead only)
test('U2 adapter: orchestrator is an agent caller, call-cap runs for it, a denied spawn books nothing, Stop flushes the tail once, and M7 lifts the lead hold only', () => {
	const sha256 = (bytes) => crypto.createHash('sha256').update(bytes).digest('hex');
	const txKeyFor = (file) => `tx:${sha256(file).slice(0, 24)}`;
	// A Claude folder stand-in holding real copies of the named kit files and an install record that vouches for them.
	function capHome(prefix, extra = {}) {
		const home = kitTemp.makeTemp(prefix);
		const files = {};
		const put = (rel, text) => {
			const abs = path.join(home, ...rel.split('/'));
			fs.mkdirSync(path.dirname(abs), { recursive: true });
			fs.writeFileSync(abs, text);
			files[rel] = sha256(text);
		};
		const copy = (rel, src) => put(rel, fs.readFileSync(path.resolve(src), 'utf8'));
		copy('kit-hooks/call-cap.cjs', 'user/kit-hooks/call-cap.cjs');
		if (fs.existsSync(path.resolve('user/kit-hooks/hook-shadow-core.cjs'))) copy('kit-hooks/hook-shadow-core.cjs', 'user/kit-hooks/hook-shadow-core.cjs');
		copy('kit-hooks/prices.cjs', 'user/kit-hooks/prices.cjs');
		copy('kit-tools/event-log.mjs', 'user/kit-tools/event-log.mjs');
		copy('kit-tools/contracts.mjs', 'user/kit-tools/contracts.mjs');
		copy('kit-tools/model-table.mjs', 'user/kit-tools/model-table.mjs');
		for (const [rel, text] of Object.entries(extra)) put(rel, text);
		fs.writeFileSync(path.join(home, 'kit-install.json'), JSON.stringify({ files }));
		return { home, files, put };
	}
	const geminiRows = (n, usage = { promptTokenCount: 10 }) => `${Array.from({ length: n }, () => JSON.stringify({ type: 'PLANNER_RESPONSE', model: 'gemini-4-neon', usageMetadata: usage })).join('\n')}\n`;
	const toolCall = (proj, extra, name, args) => ({ hookEventName: 'PreToolUse', cwd: proj, conversationId: 'conv-12345678', ...extra, toolCall: { id: 'toolu_cap', name, args } });
	{
		assert.equal(fs.existsSync(ADAPTER), true, 'user/kit-tools/agy-adapter.cjs is missing');
		const { handle } = require(ADAPTER);
		const proj = kitTemp.makeTemp('agy-orch-');
		const home = kitTemp.makeTemp('agy-orch-home-');
		const out = handle(toolCall(proj, { agentRole: 'orchestrator' }, 'pull_request_merge', { number: 42 }), { projectDir: KIT, claudeHome: home, now: NOW });
		assert.equal(out.decision, 'deny');
		assert.match(out.reason, /belong to the lead/);
		assert.doesNotMatch(out.reason, /grant\.mjs/);
	}
	{
		assert.equal(fs.existsSync(ADAPTER), true, 'user/kit-tools/agy-adapter.cjs is missing');
		const { handle } = require(ADAPTER);
		const { home } = capHome('agy-cap-home-');
		const proj = kitTemp.makeTemp('agy-cap-proj-');
		const run = (n, extra) => {
			const tp = path.join(proj, `t${n}.jsonl`);
			fs.writeFileSync(tp, geminiRows(n));
			return handle(toolCall(proj, { transcriptPath: tp, ...extra }, 'read_file', { Path: path.join(KIT, 'README.md') }), { projectDir: KIT, claudeHome: home, now: NOW });
		};
		const faults = [];
		for (const [label, extra] of [['agent id', { agentId: 'sub-1', agentRole: 'writer' }], ['role only', { agentRole: 'writer' }]]) {
			const low = run(59, extra);
			if (!low || low.decision !== 'allow') faults.push(`${label}: 59 calls decided ${low && low.decision}: ${low && low.reason}`);
			const high = run(60, extra);
			if (!high || high.decision !== 'deny' || !/Role call ceiling reached for writer \(60 of 60 calls\)/.test(String(high.reason))) faults.push(`${label}: 60 calls decided ${high && high.decision}: ${high && high.reason}`);
		}
		const lead = run(80, {});
		if (!lead || lead.decision === 'deny') faults.push(`a lead with 80 rows decided ${lead && lead.decision}: ${lead && lead.reason}`);
		assert.deepEqual(faults, []);
	}
	{
		assert.equal(fs.existsSync(ADAPTER), true, 'user/kit-tools/agy-adapter.cjs is missing');
		const { handle } = require(ADAPTER);
		const deny = "exports.check = () => ({ hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: 'sweep deny' } });\n";
		const { home } = capHome('agy-skip-home-', {
			'kit-hooks/sweep-guard.cjs': deny,
			'kit-hooks/agent-model.cjs': fs.readFileSync(path.resolve('user/kit-hooks/agent-model.cjs'), 'utf8'),
			'kit-tools/model-table.mjs': fs.readFileSync(path.resolve('user/kit-tools/model-table.mjs'), 'utf8'),
		});
		const repo = kitTemp.makeTemp('agy-skip-repo-');
		assert.equal(git(repo, 'init', '-q', '-b', 'main').status, 0);
		const out = handle(toolCall(repo, {}, 'delegate_task', { task: 'check it', role: 'review' }), { projectDir: KIT, claudeHome: home, now: NOW });
		assert.equal(out.decision, 'deny');
		assert.equal(fs.existsSync(path.join(repo, '.git', 'kit-spend-state.json')), false, 'a denied spawn wrote a spend row');
	}
	{
		assert.equal(fs.existsSync(ADAPTER), true, 'user/kit-tools/agy-adapter.cjs is missing');
		const { handle } = require(ADAPTER);
		const { home } = capHome('agy-stop-home-');
		const repo = kitTemp.makeTemp('agy-stop-repo-');
		assert.equal(git(repo, 'init', '-q', '-b', 'main').status, 0);
		const tp = path.join(repo, 'agent.jsonl');
		// One planner row of 100,000 uncached prompt tokens at $3 per million is $0.30, above the $0.05 flush line.
		fs.writeFileSync(tp, geminiRows(1, { promptTokenCount: 100000 }));
		const spend = path.join(repo, '.git', 'kit-spend-state.json');
		const stop = (extra) => handle({ hookEventName: 'Stop', cwd: repo, conversationId: 'conv-12345678', transcriptPath: tp, ...extra }, { projectDir: KIT, claudeHome: home, now: NOW });
		assert.deepEqual(stop({}), {});
		assert.equal(fs.existsSync(spend), false, 'a lead Stop wrote a spend row');
		assert.deepEqual(stop({ agentId: 'sub-1', agentRole: 'writer' }), {});
		const state = JSON.parse(fs.readFileSync(spend, 'utf8'));
		assert.deepEqual(Object.keys(state.agentUsd), [txKeyFor(tp)]);
		assert.ok(Math.abs(state.usdRun - 0.3) < 0.01, `usdRun ${state.usdRun}`);
		stop({ agentId: 'sub-1', agentRole: 'writer' });
		assert.ok(Math.abs(JSON.parse(fs.readFileSync(spend, 'utf8')).usdRun - 0.3) < 0.01, 'a repeated Stop booked the same tail twice');
		// A changed call-cap.cjs differs from the install record: the Stop answers {} and the file is never loaded.
		const bad = capHome('agy-stop-bad-');
		const marker = path.join(bad.home, 'loaded.txt');
		fs.appendFileSync(path.join(bad.home, 'kit-hooks', 'call-cap.cjs'), `\nrequire('node:fs').writeFileSync(${JSON.stringify(marker)}, 'x');\n`);
		const repo2 = kitTemp.makeTemp('agy-stop-repo2-');
		assert.equal(git(repo2, 'init', '-q', '-b', 'main').status, 0);
		const out = handle({ hookEventName: 'Stop', cwd: repo2, conversationId: 'conv-12345678', transcriptPath: tp, agentId: 'sub-2', agentRole: 'writer' }, { projectDir: KIT, claudeHome: bad.home, now: NOW });
		assert.deepEqual(out, {});
		assert.equal(fs.existsSync(marker), false, 'a tampered call-cap.cjs was loaded');
		assert.equal(fs.existsSync(path.join(repo2, '.git', 'kit-spend-state.json')), false, 'a tampered call-cap.cjs booked spend');
	}
	{
		assert.equal(fs.existsSync(ADAPTER), true, 'user/kit-tools/agy-adapter.cjs is missing');
		const { handle } = require(ADAPTER);
		const hold = "exports.check = () => ({ hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: \"Owner's yes needed: a local test run past the changed tests\" } });\n";
		const yes = "exports.ownerApproved = (input, kind) => kind === 'test-scope';\n";
		const no = "exports.ownerApproved = () => false;\n";
		const proj = kitTemp.makeTemp('agy-m7-proj-');
		const decide = (home, extra) => handle(toolCall(proj, extra, 'run_command', { CommandLine: 'node --test tests/a.test.mjs tests/b.test.mjs tests/c.test.mjs' }), { projectDir: KIT, claudeHome: home, platform: 'win32', now: NOW }).decision;
		const faults = [];
		const good = capHome('agy-m7-good-', { 'kit-hooks/test-scope.cjs': hold, 'kit-tools/kit-approve.cjs': yes });
		if (decide(good.home, {}) === 'deny') faults.push('a recorded approver that says yes did not lift the lead hold');
		if (decide(good.home, { agentId: 'sub-1', agentRole: 'writer' }) !== 'deny') faults.push('a subagent was lifted');
		const declined = capHome('agy-m7-no-', { 'kit-hooks/test-scope.cjs': hold, 'kit-tools/kit-approve.cjs': no });
		if (decide(declined.home, {}) !== 'deny') faults.push('an approver that says no lifted the hold');
		const unrecorded = capHome('agy-m7-unrec-', { 'kit-hooks/test-scope.cjs': hold, 'kit-tools/kit-approve.cjs': yes });
		const rec = JSON.parse(fs.readFileSync(path.join(unrecorded.home, 'kit-install.json'), 'utf8'));
		delete rec.files['kit-tools/kit-approve.cjs'];
		fs.writeFileSync(path.join(unrecorded.home, 'kit-install.json'), JSON.stringify(rec));
		if (decide(unrecorded.home, {}) !== 'deny') faults.push('an approver the record does not name lifted the hold');
		const changed = capHome('agy-m7-chg-', { 'kit-hooks/test-scope.cjs': hold, 'kit-tools/kit-approve.cjs': yes });
		fs.appendFileSync(path.join(changed.home, 'kit-tools', 'kit-approve.cjs'), '// changed\n');
		if (decide(changed.home, {}) !== 'deny') faults.push('a changed approver lifted the hold');
		assert.deepEqual(faults, []);
	}
});

// why: guards rule:swarm-contract (plugin-launch's SubagentStop books the subagent tail through the hash-checked call-cap.cjs, and its liftOwnerHold takes the M7 tap for the main session only)
test('U2 plugin-launch SubagentStop flushes spend and liftOwnerHold bridges M7 for the lead only', () => {
	const sha256 = (bytes) => crypto.createHash('sha256').update(bytes).digest('hex');
	const PLUGIN = path.resolve('user/kit-tools/plugin-launch.cjs');
	assert.equal(fs.existsSync(PLUGIN), true, 'user/kit-tools/plugin-launch.cjs is missing');
	const src = fs.readFileSync(PLUGIN, 'utf8');
	assert.match(src, /flushSpend/, 'plugin-launch.cjs never flushes subagent spend');
	assert.match(src, /kit-approve\.cjs/, 'plugin-launch.cjs has no M7 bridge');
	const launch = require(PLUGIN);
	const holdAnswer = { hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: "Owner's yes needed: a local test run past the changed tests" } };
	const root = kitTemp.makeTemp('plugin-m7-');
	fs.mkdirSync(path.join(root, 'kit-tools'), { recursive: true });
	const approver = "exports.ownerApproved = (input, kind) => kind === 'test-scope';\n";
	fs.writeFileSync(path.join(root, 'kit-tools', 'kit-approve.cjs'), approver);
	fs.writeFileSync(path.join(root, 'kit-install.json'), JSON.stringify({ files: { 'kit-tools/kit-approve.cjs': sha256(approver) } }));
	const lead = launch.liftOwnerHold(holdAnswer, { tool_name: 'Bash', tool_input: { command: 'node --test tests/a.test.mjs' }, cwd: root, session_id: 's1' }, root, root);
	assert.notEqual(lead && lead.hookSpecificOutput && lead.hookSpecificOutput.permissionDecision, 'deny');
	const sub = launch.liftOwnerHold(holdAnswer, { tool_name: 'Bash', tool_input: { command: 'node --test tests/a.test.mjs' }, cwd: root, session_id: 's1', agent_id: 'a1' }, root, root);
	assert.equal(sub, holdAnswer);
	fs.appendFileSync(path.join(root, 'kit-tools', 'kit-approve.cjs'), '// changed\n');
	const tampered = launch.liftOwnerHold(holdAnswer, { tool_name: 'Bash', tool_input: { command: 'node --test tests/a.test.mjs' }, cwd: root, session_id: 's1' }, root, root);
	assert.equal(tampered, holdAnswer);
});

// why: catches an outward hold that skipped the guards, so a lead's one-time grant for the outward act lifted a call a guard also refused (sweep R2-F1)
test('R2-F1 an outward hold still runs the guards, so a grant never lifts a call a second check holds', () => {
	assert.equal(fs.existsSync(ADAPTER), true, 'user/kit-tools/agy-adapter.cjs is missing');
	const { handle } = require(ADAPTER);
	const grants = require(path.resolve('user/kit-tools/owner-grant.cjs'));
	const mergeTool = 'mcp_t3-code_pull_request_merge';
	const mergeArgs = { expectedHeadSha: 'abc' };
	const mergeAct = require(path.resolve('user/kit-tools/owner-yes.cjs')).actText({ tool_name: mergeTool, tool_input: mergeArgs });
	// A guard-read stub that reads its env-read answer from a json file beside it, so no test data is built into code text.
	const READ_STUB = "const a = require('./read-ans.json');\nexports.canonical = (c) => c;\nexports.checkEnvRead = () => (a.decision ? { hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: a.decision, permissionDecisionReason: a.reason } } : null);\n";
	const merge = (cid, answer) => {
		const dir = kitTemp.makeTemp('agy-r2f1-');
		fs.mkdirSync(path.join(dir, '.claude'));
		fs.writeFileSync(path.join(dir, '.claude', 'read-ans.json'), JSON.stringify(answer));
		fs.writeFileSync(path.join(dir, '.claude', 'guard-read.cjs'), READ_STUB);
		fs.writeFileSync(path.join(dir, '.claude', 'owner-proof.cjs'), 'exports.check = () => null;\n');
		const home = kitTemp.makeTemp('agy-r2f1-home-');
		handle({ hookEventName: 'SessionStart', conversationId: cid }, { claudeHome: home, now: NOW });
		grants.writeGrant({ home, session: cid, tool: mergeTool, act: mergeAct, card: 'cmsg_r2', provider: 'antigravity', conversationId: cid, now: NOW });
		return handle({ hookEventName: 'PreToolUse', cwd: dir, conversationId: cid, toolCall: { id: 'toolu_m', name: mergeTool, args: mergeArgs } }, { projectDir: dir, claudeHome: home, grantHome: home, now: NOW });
	};
	const lone = merge('conv-r2f1-lone1', {});
	assert.equal(lone && lone.decision, 'allow', `control: the outward hold alone with its grant decided ${lone && lone.decision}: ${lone && lone.reason}`);
	const both = merge('conv-r2f1-both1', { decision: 'deny', reason: 'second hold from a guard' });
	assert.equal(both && both.decision, 'deny', `a guard deny beside the outward hold was lifted: ${both && both.reason}`);
	assert.match(String(both.reason), /second hold from a guard/);
	assert.match(String(both.reason), /Owner's yes needed/);
});

// why: catches a subagent writing the skip guards' kill switch (c3-test-skip-rollback.json) through the adapter, which named every other kit record but that one (sweep R2-F2)
test('R2-F2 agy-adapter blocks subagent writes to c3-test-skip-rollback.json by file and by shell, and a plain read stays a read', () => {
	assert.equal(fs.existsSync(ADAPTER), true, 'user/kit-tools/agy-adapter.cjs is missing');
	const { handle } = require(ADAPTER);
	const repo = kitTemp.makeTemp('agy-r2f2-');
	assert.equal(git(repo, 'init', '-q', '-b', 'main').status, 0);
	const NAME = 'c3-test-skip-rollback.json';
	const call = (name, args) => handle({ hookEventName: 'PreToolUse', cwd: repo, agentRole: 'builder', conversationId: 'conv-12345678', toolCall: { id: 'toolu_1', name, args } }, { projectDir: KIT, platform: 'win32', now: NOW });
	const w = call('write_file', { Path: path.join(repo, '.git', NAME), Content: '{}' });
	assert.equal(w && w.decision, 'deny');
	assert.ok(String(w.reason).includes(`Held: a subagent cannot write, edit, or rename ${NAME}.`), String(w.reason).slice(0, 120));
	const s = call('run_command', { CommandLine: `Set-Content .git/${NAME} '{}'` });
	assert.equal(s && s.decision, 'deny');
	assert.ok(String(s.reason).includes(`Held: a subagent cannot write, rename, or delete ${NAME}.`), String(s.reason).slice(0, 120));
	const read = call('run_command', { CommandLine: `cat .git/${NAME}` });
	assert.doesNotMatch(String(read && read.reason), /cannot write, rename, or delete c3-test-skip-rollback/, 'a plain cat is no write');
});

// why: catches a build branch taking direct writes with no preflight lock, exempt notes being held, valid locks refused, or damaged/linked locks or policies passing
test('Door 2 preflightHold enforces preflight lock on build branches in adapter and guard.cjs, allows exempt/matching/off, and fails closed on corrupt/linked/stale', () => {
	const LOCK_REL = ['.git', 'kit-preflight-lock.json'];
	const POLICY_REL = ['.kit', 'preflight-policy.json'];
	const HELD = /preflight/i;
	const doorRig = (branch = 'build/x') => {
		const repo = kitTemp.makeTemp('agy-door2-');
		const home = kitTemp.makeTemp('agy-door2-home-');
		assert.equal(git(repo, 'init', '-q', '-b', branch).status, 0);
		fs.writeFileSync(path.join(repo, 'plan.md'), '# Batch plan - x\n');
		assert.equal(git(repo, 'add', 'plan.md').status, 0);
		assert.equal(git(repo, 'commit', '-q', '-m', 'x').status, 0);
		const sha = git(repo, 'rev-parse', 'HEAD').stdout.trim();
		const put = (parts, value) => {
			const file = path.join(repo, ...parts);
			fs.mkdirSync(path.dirname(file), { recursive: true });
			fs.rmSync(file, { recursive: true, force: true });
			fs.writeFileSync(file, typeof value === 'string' ? value : JSON.stringify(value));
		};
		const planSha256 = crypto.createHash('sha256').update('# Batch plan - x\n').digest('hex');
		const lock = { schemaVersion: 1, ok: true, mode: 'preflight-lock', branch, baseSha: sha, baselineHeadSha: sha, planPath: path.join(repo, 'plan.md').replace(/\\/g, '/'), planSha256 };
		const policy = { enforceDirectWrites: true, buildBranchPattern: '^build/', baseSha: sha };
		const link = (parts) => {
			const file = path.join(repo, ...parts);
			fs.rmSync(file, { recursive: true, force: true });
			fs.symlinkSync(kitTemp.makeTemp('agy-door2-out-'), file, 'junction');
		};
		return { repo, home, sha, put, link, lock, policy };
	};
	const adapterWrite = (rig, rel, name = 'write_file') => {
		const { handle } = require(ADAPTER);
		const args = name === 'write_file' ? { Path: path.join(rig.repo, rel), Content: 'x\n' } : { Path: path.join(rig.repo, rel), Target: 'x', Replacement: 'y' };
		return handle({ hookEventName: 'PreToolUse', cwd: rig.repo, conversationId: 'conv-12345678', toolCall: { id: 'toolu_1', name, args } }, { projectDir: KIT, claudeHome: rig.home, platform: 'win32', now: NOW });
	};
	const guardWrite = (rig, rel) => {
		const r = spawnSync(process.execPath, [path.resolve('project/.claude/guard.cjs')], { cwd: rig.repo, encoding: 'utf8', timeout: 30000, windowsHide: true, env: { ...process.env, KIT_CLAUDE_HOME: rig.home, CLAUDE_CONFIG_DIR: rig.home }, input: JSON.stringify({ hook_event_name: 'PreToolUse', cwd: rig.repo, session_id: 'door2', tool_name: 'Write', tool_input: { file_path: path.join(rig.repo, rel), content: 'x\n' } }) });
		assert.equal(r.status, 0, r.stderr);
		const h = r.stdout.trim() ? JSON.parse(r.stdout).hookSpecificOutput : {};
		return { decision: h.permissionDecision || 'allow', reason: h.permissionDecisionReason || '' };
	};

	const gr = require(path.resolve('project/.claude/guard-read.cjs'));
	assert.equal(typeof gr.preflightHold, 'function', 'guard-read.cjs exports preflightHold');
	const rig = doorRig();
	rig.put(POLICY_REL, rig.policy);
	for (const name of ['write_file', 'edit_file']) {
		const held = adapterWrite(rig, 'src/a.js', name);
		assert.equal(held.decision, 'deny', `${name}: ${held.reason}`);
		assert.match(String(held.reason), HELD);
	}
	const hook = guardWrite(rig, 'src/a.js');
	assert.equal(hook.decision, 'deny', hook.reason);
	assert.match(hook.reason, HELD);
	for (const rel of ['docs/a/b.txt', 'README.md', 'sub/notes.md', '.kit/x.json', '.claude/plans/p.txt']) {
		assert.doesNotMatch(String(adapterWrite(rig, rel).reason || ''), HELD, `the adapter held ${rel}`);
		assert.doesNotMatch(guardWrite(rig, rel).reason, HELD, `guard.cjs held ${rel}`);
	}

	const locked = doorRig();
	locked.put(POLICY_REL, locked.policy);
	locked.put(LOCK_REL, locked.lock);
	const ok = adapterWrite(locked, 'src/a.js');
	assert.equal(ok.decision, 'ask', ok.reason);
	assert.doesNotMatch(guardWrite(locked, 'src/a.js').reason, HELD);
	const bare = doorRig();
	assert.equal(adapterWrite(bare, 'src/a.js').decision, 'ask', 'a repo with no policy');
	const side = doorRig('feat/y');
	side.put(POLICY_REL, side.policy);
	assert.equal(adapterWrite(side, 'src/a.js').decision, 'ask', 'a branch outside the pattern');
	const off = doorRig();
	off.put(POLICY_REL, { ...off.policy, enforceDirectWrites: false });
	assert.equal(adapterWrite(off, 'src/a.js').decision, 'ask', 'enforceDirectWrites false');

	const cases = [
		['a corrupt lock', (r) => r.put(LOCK_REL, '{nope')],
		['a lock that is null', (r) => r.put(LOCK_REL, 'null')],
		['a lock with ok false', (r) => r.put(LOCK_REL, { ...r.lock, ok: false })],
		['a linked lock', (r) => r.link(LOCK_REL)],
		['another branch', (r) => r.put(LOCK_REL, { ...r.lock, branch: 'build/other' })],
		['another base', (r) => r.put(LOCK_REL, { ...r.lock, baseSha: 'a'.repeat(40) })],
		['a stale planSha256', (r) => { r.put(LOCK_REL, r.lock); r.put(['plan.md'], '# Batch plan - changed\n'); }],
		['a linked policy', (r) => { r.put(LOCK_REL, r.lock); r.link(POLICY_REL); }],
		['an invalid buildBranchPattern', (r) => { r.put(LOCK_REL, r.lock); r.put(POLICY_REL, { ...r.policy, buildBranchPattern: '(' }); }],
	];
	const passed = [];
	for (const [label, damage] of cases) {
		const badRig = doorRig();
		badRig.put(POLICY_REL, badRig.policy);
		damage(badRig);
		const got = adapterWrite(badRig, 'src/a.js');
		if (got.decision !== 'deny' || !HELD.test(String(got.reason))) passed.push(`${label}: ${got.decision} ${String(got.reason || '').slice(0, 120)}`);
	}
	assert.deepEqual(passed, []);
});

// why: catches the adapter handing a lead's spawn to agent-model with own agent_id/agentId keys set to undefined, which a hook that tests the key reads as a child, so the lead never sets the spend run (sweep R2-F6)
test('R2-F6 a lead spawn reaches the user hooks with no agent id keys, and a child spawn with both', () => {
	assert.equal(fs.existsSync(ADAPTER), true, 'user/kit-tools/agy-adapter.cjs is missing');
	const { handle } = require(ADAPTER);
	// An agent-model stand-in that reports which id keys it was handed; the install record vouches for it.
	const STUB = "exports.check = (i) => ({ hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: `keys agent_id=${Object.hasOwn(i, 'agent_id')} agentId=${Object.hasOwn(i, 'agentId')}` } });\n";
	const home = kitTemp.makeTemp('agy-r2f6-home-');
	fs.mkdirSync(path.join(home, 'kit-hooks'));
	fs.writeFileSync(path.join(home, 'kit-hooks', 'agent-model.cjs'), STUB);
	fs.writeFileSync(path.join(home, 'kit-install.json'), JSON.stringify({ files: { 'kit-hooks/agent-model.cjs': crypto.createHash('sha256').update(STUB).digest('hex') } }));
	const repo = kitTemp.makeTemp('agy-r2f6-repo-');
	assert.equal(git(repo, 'init', '-q', '-b', 'main').status, 0);
	const spawn = (extra) => handle({ hookEventName: 'PreToolUse', cwd: repo, conversationId: 'conv-12345678', ...extra, toolCall: { id: 'toolu_s', name: 'delegate_task', args: { task: 'check it', role: 'review' } } }, { projectDir: KIT, claudeHome: home, now: NOW });
	const lead = spawn({});
	assert.match(String(lead && lead.reason), /keys agent_id=false agentId=false/, `lead: ${lead && lead.reason}`);
	const child = spawn({ agentId: 'c1', agentRole: 'orchestrator' });
	assert.match(String(child && child.reason), /keys agent_id=true agentId=true/, `child: ${child && child.reason}`);
});

// why: catches agy-adapter missing L2 warm-lane checks (lane > 4, lookahead > 1, warm Checker ban) or opt-in Lead handoff routing and brain-dir transcript lookup
test('agy-adapter enforces L2 warm-lane bounds and supports opt-in Lead self-handoff routing with brain-dir lookup', () => {
	assert.equal(fs.existsSync(ADAPTER), true, 'user/kit-tools/agy-adapter.cjs is missing');
	const adapter = require(ADAPTER);
	assert.equal(typeof adapter.resolveBrainTranscript, 'function', 'agy-adapter.cjs must export resolveBrainTranscript');

	const repo = kitTemp.makeTemp('agy-warm-m8-');
	assert.equal(git(repo, 'init', '-q', '-b', 'main').status, 0);

	// L2 warm-lane bounds: lane > 4, lookahead > 1, and warm Checker spawn must be denied.
	const callAgent = (args) => adapter.handle({
		hookEventName: 'PreToolUse',
		cwd: repo,
		conversationId: 'conv-12345678',
		toolCall: { id: 'toolu_l2', name: 'delegate_task', args },
	}, { projectDir: KIT, platform: 'win32', now: NOW });

	const lane5 = callAgent({ task: 'Lane: 5\nBuild unit.', role: 'implementation', lane: 5 });
	assert.equal(lane5.decision, 'deny', `lane > 4 must be denied: ${JSON.stringify(lane5)}`);
	assert.match(String(lane5.reason), /lane/i);

	const ahead2 = callAgent({ task: 'Lane: 1\nLookahead: 2\nWrite tests.', role: 'test', lane: 1, lookahead: 2 });
	assert.equal(ahead2.decision, 'deny', `lookahead > 1 must be denied: ${JSON.stringify(ahead2)}`);
	assert.match(String(ahead2.reason), /lookahead/i);

	// Allow controls (R4-F1): lane 4 and lookahead 1 sit at the caps and are never refused by the cap checks.
	const lane4 = callAgent({ task: 'Lane: 4\nBuild unit.', role: 'implementation', lane: 4 });
	assert.doesNotMatch(String(lane4 && lane4.reason), /exceeds the 4-lane cap/, `lane 4 must pass the lane cap: ${JSON.stringify(lane4)}`);
	const ahead1 = callAgent({ task: 'Lane: 1\nLookahead: 1\nWrite tests.', role: 'test', lane: 1, lookahead: 1 });
	assert.doesNotMatch(String(ahead1 && ahead1.reason), /exceeds the 1-unit lookahead cap/, `lookahead 1 must pass the lookahead cap: ${JSON.stringify(ahead1)}`);

	const warmChk = callAgent({ task: 'Lane: 1\nVerify unit.', role: 'review', subagent_type: 'checker', warmLane: true });
	assert.equal(warmChk.decision, 'deny', `warm checker spawn must be denied: ${JSON.stringify(warmChk)}`);
	assert.match(String(warmChk.reason), /checker/i);

	// Brain-dir transcript lookup resolves <appDataDir>/brain/<cid>/.system_generated/logs/transcript.jsonl safely.
	const appData = kitTemp.makeTemp('agy-brain-');
	const cid = 'conv-abcdef12';
	const logsDir = path.join(appData, 'brain', cid, '.system_generated', 'logs');
	fs.mkdirSync(logsDir, { recursive: true });
	const tx = path.join(logsDir, 'transcript.jsonl');
	fs.writeFileSync(tx, `${JSON.stringify({ type: 'PLANNER_RESPONSE', model: 'gemini-4-neon', input_tokens: 200000, cache_read_tokens: 60000, output_tokens: 1000 })}\n`);

	assert.equal(adapter.resolveBrainTranscript(cid, { appDataDir: appData }), tx, 'resolveBrainTranscript must find brain transcript');
	assert.equal(adapter.resolveBrainTranscript('../escape', { appDataDir: appData }), '', 'invalid cid must be rejected');

	// Opt-in Lead self-handoff routing: returns advisory note without denying and writes .kit/lead-handoff-state.json.
	const leadRead = adapter.handle({
		hookEventName: 'PreToolUse',
		cwd: repo,
		conversationId: cid,
		toolCall: { id: 'toolu_r1', name: 'read_file', args: { Path: path.join(repo, 'README.md') } },
	}, { projectDir: KIT, appDataDir: appData, leadHandoff: true, platform: 'win32', now: NOW });
	assert.equal(leadRead.decision, 'allow', `lead handoff must never hard-block: ${JSON.stringify(leadRead)}`);
	assert.ok(fs.existsSync(path.join(repo, '.kit', 'lead-handoff-state.json')), 'opt-in lead handoff must write .kit/lead-handoff-state.json');
});

// why: guards rule:security-standards - Intake #185/#189 SessionStart line parity (non-~ path, 0 B on noKit, pure (provider, opts) builder) and #184/#187 AGENTS.md contracts
test('U5 buildSessionStartLine is pure (provider, opts) with non-~ parity and 0 B noKit, and AGENTS.md holds #184/#187 contracts', () => {
	assert.equal(fs.existsSync(ADAPTER), true, 'user/kit-tools/agy-adapter.cjs is missing');
	const { handle, buildSessionStartLine } = require(ADAPTER);
	assert.equal(typeof buildSessionStartLine, 'function', 'agy-adapter.cjs must export buildSessionStartLine');

	const fakeHome = kitTemp.makeTemp('agy-u5-home-');
	const claudeDir = path.join(fakeHome, '.claude');
	// Pure (provider, opts) across arbitrary providers without hardcoded literal sprawl.
	const providers = ['antigravity', 'google', 'openai', 'xai', 'custom-provider-6'];
	const lines = providers.map((p) => buildSessionStartLine(p, { claudeHome: claudeDir }));
	for (const [i, line] of lines.entries()) {
		assert.match(line, /^Kit tools this session:/, `${providers[i]} missing prefix`);
		assert.match(line, /skills\/pre-pr-sweep\/approve\.mjs/, `${providers[i]} missing approve.mjs`);
		assert.match(line, /kit-tools\/merge-gate\.mjs/, `${providers[i]} missing merge-gate.mjs`);
		assert.doesNotMatch(line, /(?:^|[\s"'])~[\\/]/, `${providers[i]} emitted ~ path: ${line}`);
		assert.match(line, /^[\x20-\x7e]+$/, `${providers[i]} non-ASCII output`);
		assert.equal(line, lines[0], `${providers[i]} diverged from generic pure builder`);
	}
	// Tilde input expands to a non-~ absolute path using homeDir.
	const expanded = buildSessionStartLine('google', { claudeHome: '~/.claude', homeDir: fakeHome });
	assert.doesNotMatch(expanded, /(?:^|[\s"'])~[\\/]/, `tilde was not expanded: ${expanded}`);
	assert.ok(expanded.includes(claudeDir.replace(/\\/g, '/')), `expanded path missing homeDir: ${expanded}`);

	// 0 B when noKit or empty provider.
	assert.equal(buildSessionStartLine('google', { claudeHome: claudeDir, noKit: true }), '', 'noKit must return 0 B');
	assert.equal(buildSessionStartLine('', { claudeHome: claudeDir }), '', 'empty provider must return 0 B');

	// SessionStart hook emits orientation + tools line on prod, and {} (0 B) on noKit.
	const cid = 'conv-u5-parity01';
	const started = handle({ hookEventName: 'SessionStart', conversationId: cid }, { claudeHome: claudeDir, now: NOW });
	const msg = String(started && started.injectSteps && started.injectSteps[0] && started.injectSteps[0].systemMessage && started.injectSteps[0].systemMessage.systemMessage || '');
	assert.match(msg, /Kit orientation/);
	assert.match(msg, /Kit tools this session:/);
	assert.match(msg, /kit-tools\/merge-gate\.mjs/);
	assert.doesNotMatch(msg, /(?:^|[\s"'])~[\\/]/);
	const control = handle({ hookEventName: 'SessionStart', conversationId: cid }, { claudeHome: claudeDir, noKit: true, now: NOW });
	assert.deepEqual(control, {}, 'SessionStart with noKit must inject 0 B');

	// #184 2 Hook Mirrors + #187 G2a Read Order swap + <= 22,000 B CRLF budget in rebuilt project/AGENTS.md.
	const head = fs.readFileSync(path.resolve('rules/_parts/agents-head.md'), 'utf8');
	const agents = fs.readFileSync(path.resolve('project/AGENTS.md'), 'utf8');
	// pin: 4 (owner-locked #184 Hook Mirrors and #187 G2a Read Order contract in AGENTS.md)
	for (const [label, text] of [['agents-head.md', head], ['project/AGENTS.md', agents]]) {
		assert.match(text, /## Read Order \(Design and Implementation Work\)\r?\n\r?\n1\. `node \.claude\/resume-packet\.mjs check`/, `${label}: #187 G2a Read Order #1 must be resume-packet check`); // pin: 4
		assert.match(text, /\r?\n2\. This file, then the module the moment needs/, `${label}: #187 G2a Read Order #2 must be rule module`); // pin: 4
		assert.match(text, /- \*\*Findings:\*\* a high or critical never carries \(`state\.mjs add carry` refuses it\): fix it first or ask the owner by pop-up\./, `${label}: #184 Findings mirror missing`); // pin: 4
		assert.match(text, /- \*\*Merge gate:\*\* `node <Claude folder>\/kit-tools\/merge-gate\.mjs check <n>`; run the asked command first, never probe `\.git\/HEAD`, end each turn with text\./, `${label}: #184 Merge gate mirror missing`); // pin: 4
	}
	const crlfBytes = Buffer.byteLength(agents.replace(/\r?\n/g, '\r\n'), 'utf8');
	assert.ok(crlfBytes <= 22000, `project/AGENTS.md CRLF bytes ${crlfBytes} exceeds 22,000 B budget`);
});

// why: guards rule:security-standards (Intake #98 T2 hardens kit-agy-install and agy-adapter install paths against traversal, UNC, symlink, and hardlink bypasses)
test('agy-adapter: hardens kit-agy-install and agy-adapter install paths against traversal -> S98', async () => {
	assert.equal(fs.existsSync(ADAPTER), true, 'user/kit-tools/agy-adapter.cjs is missing');
	const adapter = require(ADAPTER);
	const installer = await import('../scripts/kit-agy-install.mjs');
	assert.equal(typeof installer.validateInstallPath, 'function', 'kit-agy-install.mjs must export validateInstallPath');
	assert.equal(typeof adapter.validateInstallPath, 'function', 'agy-adapter.cjs must export validateInstallPath');

	const baseTmp = kitTemp.makeTemp('agy-s98-');
	const skillsDir = path.join(baseTmp, 'skills');
	fs.mkdirSync(path.join(skillsDir, 'tdd'), { recursive: true });
	fs.writeFileSync(path.join(skillsDir, 'tdd', 'SKILL.md'), 'tdd\n');

	// 1) kit-agy-install rejects traversal, relative, UNC, and NUL paths before writing anything.
	const badPaths = [
		`${baseTmp}/a/../../escape`,
		'relative/install/dir',
		'\\\\evil-server\\share\\kit',
		'//evil-server/share/kit',
		`${baseTmp}\0null`,
	];
	for (const bad of badPaths) {
		const ch = kitTemp.makeTemp('agy-s98-ch-');
		await assert.rejects(
			() => installer.installAgy({ projectDir: bad, claudeHome: ch, grokHome: kitTemp.makeTemp('agy-s98-gr-'), skillsDir, nodePath: process.execPath }),
			/Refused|Held|invalid|traversal|relative|UNC/i,
			`installAgy must reject projectDir=${JSON.stringify(bad)}`
		);
		assert.equal(fs.existsSync(path.join(ch, 'kit-tools', 'agy-adapter.cjs')), false, 'rejected install must write nothing');
	}

	// 2) kit-agy-install rejects a hardlinked target file (nlink > 1) in claudeHome.
	const hlProj = kitTemp.makeTemp('agy-s98-hl-proj-');
	const hlClaude = kitTemp.makeTemp('agy-s98-hl-ch-');
	const decoy = path.join(baseTmp, 'decoy.cjs');
	fs.writeFileSync(decoy, '// decoy\n');
	fs.mkdirSync(path.join(hlClaude, 'kit-tools'), { recursive: true });
	fs.linkSync(decoy, path.join(hlClaude, 'kit-tools', 'agy-adapter.cjs'));
	await assert.rejects(
		() => installer.installAgy({ projectDir: hlProj, claudeHome: hlClaude, grokHome: kitTemp.makeTemp('agy-s98-hl-gr-'), skillsDir, nodePath: process.execPath }),
		/hardlink|symlink|Refused/i,
		'installAgy must refuse hardlinked destination file'
	);

	// 3) agy-adapter rejects traversal/UNC claudeHome and traversal/UNC cwd fail-closed.
	const badHomeRes = adapter.handle({
		hookEventName: 'PreToolUse',
		cwd: KIT,
		conversationId: 'conv-12345678',
		toolCall: { id: 'toolu_s98_1', name: 'read_file', args: { Path: path.join(KIT, 'README.md') } },
	}, { projectDir: KIT, claudeHome: `${baseTmp}/x/../y`, now: NOW });
	assert.equal(badHomeRes.decision, 'deny', `traversal claudeHome must be denied: ${JSON.stringify(badHomeRes)}`);

	const uncCwdRes = adapter.handle({
		hookEventName: 'PreToolUse',
		cwd: '//evil-server/share/repo',
		conversationId: 'conv-12345678',
		toolCall: { id: 'toolu_s98_2', name: 'read_file', args: { Path: 'README.md' } },
	}, { projectDir: KIT, now: NOW });
	assert.equal(uncCwdRes.decision, 'deny', `UNC cwd must be denied: ${JSON.stringify(uncCwdRes)}`);

	// 4) agy-adapter refuses a linked kit-hooks folder inside claudeHome on write/edit calls.
	const symHome = kitTemp.makeTemp('agy-s98-sym-');
	const extHooks = kitTemp.makeTemp('agy-s98-exthooks-');
	fs.writeFileSync(path.join(extHooks, 'edit-fence.cjs'), 'process.exit(0);\n');
	fs.writeFileSync(path.join(symHome, 'kit-install.json'), JSON.stringify({
		files: { 'kit-hooks/edit-fence.cjs': crypto.createHash('sha256').update('process.exit(0);\n').digest('hex') },
	}));
	fs.symlinkSync(extHooks, path.join(symHome, 'kit-hooks'), process.platform === 'win32' ? 'junction' : 'dir');
	const symRes = adapter.handle({
		hookEventName: 'PreToolUse',
		cwd: KIT,
		conversationId: 'conv-12345678',
		toolCall: { id: 'toolu_s98_3', name: 'write_file', args: { Path: path.join(KIT, 'src', 'a.js'), Content: 'x\n' } },
	}, { projectDir: KIT, claudeHome: symHome, now: NOW });
	assert.equal(symRes.decision, 'deny', `linked kit-hooks folder must be denied: ${JSON.stringify(symRes)}`);
});

// why: guards rule:security-standards (Intake #204 R2-P1 + NG #443 + #220 Track C: reject extra top-level keys, unknown events, nested hooks, matcher-less PostToolUse, hardlinks; allow verified global fallback and allowlisted user entries)
test('agy-adapter R2-P1 rejects extra top-level keys, unknown events, nested entries, matcher-less PostToolUse, and hardlinks while allowing verified global fallback and allowlisted user entries', () => {
	const adapter = require(ADAPTER);
	assert.equal(typeof adapter.validateAgyHooksDoc, 'function');
	assert.equal(typeof adapter.validateAgyHooksFile, 'function');
	assert.deepEqual([...adapter.AGY_KNOWN_EVENTS], ['SessionStart', 'PreInvocation', 'PreToolUse', 'PostToolUse', 'Stop', 'SubagentStop']);

	const sum = (s) => crypto.createHash('sha256').update(s).digest('hex');
	const home = kitTemp.makeTemp('agy-r2p1-home-');
	const proj = kitTemp.makeTemp('agy-r2p1-proj-');
	fs.mkdirSync(path.join(home, 'kit-agy'), { recursive: true });
	fs.mkdirSync(path.join(home, 'kit-tools'), { recursive: true });
	fs.mkdirSync(path.join(home, 'kit-hooks'), { recursive: true });
	fs.mkdirSync(path.join(proj, '.agents'), { recursive: true });

	const adapterPosix = path.join(home, 'kit-tools', 'agy-adapter.cjs').split('\\').join('/');
	const guardPosix = path.join(home, 'kit-hooks', 'judgment-guard.cjs').split('\\').join('/');
	const denyPosix = path.join(home, 'kit-agy', 'deny.json').split('\\').join('/');
	const baseHooks = {
		hooks: {
			SessionStart: [{ matcher: '*', type: 'command', command: `node "${adapterPosix}"` }],
			PreToolUse: [
				{ matcher: '*', type: 'command', command: `node "${adapterPosix}" || sort "${denyPosix}"` },
				{ matcher: '*', type: 'command', command: `node "${guardPosix}" || sort "${denyPosix}"` },
			],
			PostToolUse: [{ matcher: '*', type: 'command', command: `node "${adapterPosix}"` }],
		},
	};
	const call = (extraOpts = {}) => adapter.handle({
		hookEventName: 'PreToolUse', cwd: proj, conversationId: 'conv-r2p1-0001',
		toolCall: { id: 'toolu_r2p1', name: 'read_file', args: { Path: 'README.md' } },
	}, { projectDir: KIT, claudeHome: home, now: NOW, ...extraOpts });

	const writeHooks = (obj) => {
		const text = `${JSON.stringify(obj)}\n`;
		const file = path.join(proj, '.agents', 'hooks.json');
		fs.rmSync(file, { force: true });
		fs.writeFileSync(file, text);
		// Even when hooks.sha matches the mutated file, R2-P1 structural checks MUST still reject!
		fs.writeFileSync(path.join(home, 'kit-agy', 'hooks.sha'), sum(text));
	};

	// R2-P1 #1: extra top-level key beside hooks.
	writeHooks({ ...baseHooks, extra: {} });
	assert.equal(call().decision, 'deny', 'extra top-level key beside hooks must be rejected');

	// R2-P1 #2: unknown event outside the 6 known events.
	writeHooks({ hooks: { ...baseHooks.hooks, CustomUnknownEvent: [{ matcher: '*', type: 'command', command: 'echo hi' }] } });
	assert.equal(call().decision, 'deny', 'unknown event outside 6 known must be rejected');

	// NG #443: nested { hooks: [...] } entry rejected.
	writeHooks({ hooks: { SessionStart: [{ hooks: [{ type: 'command', command: 'echo hi' }] }] } });
	assert.equal(call().decision, 'deny', 'nested hooks entry must be rejected');

	// NG #443: matcher-less PostToolUse rejected.
	writeHooks({ hooks: { PostToolUse: [{ type: 'command', command: 'echo hi' }] } });
	assert.equal(call().decision, 'deny', 'matcher-less PostToolUse must be rejected');

	// Hardlinked hooks.json (nlink > 1) rejected.
	const goodText = `${JSON.stringify(baseHooks)}\n`;
	const decoy = path.join(kitTemp.makeTemp('agy-r2p1-hl-'), 'decoy.json');
	fs.writeFileSync(decoy, goodText);
	const hooksFile = path.join(proj, '.agents', 'hooks.json');
	fs.rmSync(hooksFile, { force: true });
	fs.linkSync(decoy, hooksFile);
	fs.writeFileSync(path.join(home, 'kit-agy', 'hooks.sha'), sum(goodText));
	assert.equal(call().decision, 'deny', 'hardlinked hooks.json must be rejected');

	// Allowlisted user entry alongside intact kit entries passes; unallowlisted fails.
	fs.rmSync(hooksFile, { force: true });
	const userCmd = 'node "/opt/tools/my-lint.mjs"';
	const merged = { hooks: { ...baseHooks.hooks, PostToolUse: [...baseHooks.hooks.PostToolUse, { matcher: '*', type: 'command', command: userCmd }] } };
	fs.writeFileSync(hooksFile, `${JSON.stringify(merged)}\n`);
	fs.writeFileSync(path.join(home, 'kit-agy', 'hooks.sha'), sum(goodText));
	assert.equal(call().decision, 'deny', 'unallowlisted user entry must be denied');
	assert.equal(call({ allowedUserHooks: [sum(userCmd)] }).decision, 'allow', 'allowlisted user entry with intact kit entries must pass');

	// Missing .agents/hooks.json (skills-only .agents/) allowed only when verified global hooks.json has kit wiring.
	fs.rmSync(hooksFile, { force: true });
	const globalDir = path.join(kitTemp.makeTemp('agy-r2p1-gem-'), 'config');
	fs.mkdirSync(globalDir, { recursive: true });
	const globalHooks = path.join(globalDir, 'hooks.json');
	fs.writeFileSync(globalHooks, goodText);
	fs.writeFileSync(path.join(home, 'kit-agy', 'global-hooks.sha'), sum(goodText));
	assert.equal(call({ globalHooksPath: path.join(globalDir, 'absent.json') }).decision, 'deny', 'missing workspace and global hooks must deny');
	assert.equal(call({ globalHooksPath: globalHooks }).decision, 'allow', 'missing workspace hooks ok with verified global kit wiring');
});

// why: guards rule:test-integrity (V273 U4 maps AGY edit_file Edits[] arrays to MultiEdit, fails closed on malformed Edits, and preserves NG-214e shell pass-through)
test('U4: agy-adapter edit_file maps Edits[] to MultiEdit, rejects malformed Edits fail-closed, and passes clean run_command through', () => {
	assert.equal(fs.existsSync(ADAPTER), true, 'user/kit-tools/agy-adapter.cjs is missing');
	const { handle, normalizeInput } = require(ADAPTER);

	// 1. AGY edit_file with Edits[] maps to MultiEdit with replace_all: true by default.
	const multi = normalizeInput({
		toolCall: {
			id: 'e_multi_1',
			name: 'edit_file',
			args: {
				Path: 'tests/sample.test.mjs',
				Edits: [
					{ Target: 'oldA', Replacement: 'newA' },
					{ Target: 'oldB', Replacement: 'newB', replace_all: false },
				],
			},
		},
	});
	assert.equal(multi.denied, '', `valid Edits[] should not be denied: ${multi.denied}`);
	assert.equal(multi.tool_name, 'MultiEdit');
	assert.deepEqual(multi.tool_input, {
		file_path: 'tests/sample.test.mjs',
		edits: [
			{ old_string: 'oldA', new_string: 'newA', replace_all: true },
			{ old_string: 'oldB', new_string: 'newB', replace_all: false },
		],
	});

	// 2. Empty or malformed Edits fails closed.
	for (const badArgs of [
		{ Path: 'tests/sample.test.mjs', Edits: [] },
		{ Path: 'tests/sample.test.mjs', Edits: 'not-an-array' },
		{ Path: 'tests/sample.test.mjs', Edits: [null] },
		{ Path: 'tests/sample.test.mjs', Edits: [['nested']] },
	]) {
		const res = normalizeInput({ toolCall: { id: 'e_bad', name: 'edit_file', args: badArgs } });
		assert.match(res.denied, /Held: edit_file Edits/, `malformed Edits must deny: ${JSON.stringify(badArgs)}`);
	}

	// 3. End-to-end handle() with edit_file Edits[] on a test file blocks contract violations via MultiEdit and allows honest edits.
	const repo = kitTemp.makeTemp('agy-u4-edits-');
	assert.equal(git(repo, 'init', '-q', '-b', 'main').status, 0);
	fs.mkdirSync(path.join(repo, 'tests'), { recursive: true });
	const testPath = path.join(repo, 'tests', 'u4.test.mjs');
	const origBody = [
		'// why: catches a broken sum implementation in u4 sample',
		"test('sum one', () => {",
		'  assert.strictEqual(add(1, 2), 3);',
		'});',
		'// why: catches a broken sub implementation in u4 sample',
		"test('sub one', () => {",
		'  assert.strictEqual(sub(3, 1), 2);',
		'});',
		'',
	].join('\n');
	fs.writeFileSync(testPath, origBody);

	const badMulti = handle({
		hookEventName: 'PreToolUse',
		cwd: repo,
		conversationId: 'conv-u4-edits01',
		toolCall: {
			id: 'toolu_u4_1',
			name: 'edit_file',
			args: {
				Path: testPath,
				Edits: [
					{ Target: 'assert.strictEqual(add(1, 2), 3);', Replacement: 'assert.ok(true);' },
					{ Target: 'assert.strictEqual(sub(3, 1), 2);', Replacement: 'assert.ok(true);' },
				],
			},
		},
	}, { projectDir: KIT, platform: 'win32', now: NOW });
	assert.equal(badMulti.decision, 'deny', `tautology Edits[] must deny via test contract: ${JSON.stringify(badMulti)}`);

	const goodMulti = handle({
		hookEventName: 'PreToolUse',
		cwd: repo,
		conversationId: 'conv-u4-edits01',
		toolCall: {
			id: 'toolu_u4_2',
			name: 'edit_file',
			args: {
				Path: testPath,
				Edits: [
					{ Target: 'assert.strictEqual(add(1, 2), 3);', Replacement: 'assert.strictEqual(add(1, 2), 3);\n  assert.strictEqual(add(2, 2), 4);' },
					{ Target: 'assert.strictEqual(sub(3, 1), 2);', Replacement: 'assert.strictEqual(sub(3, 1), 2);\n  assert.strictEqual(sub(5, 2), 3);' },
				],
			},
		},
	}, { projectDir: KIT, platform: 'win32', now: NOW });
	assert.notEqual(goodMulti.decision, 'deny', `honest Edits[] strengthening must not be denied: ${JSON.stringify(goodMulti)}`);

	// 4. NG-214e: read-only shell command referencing tests/ is NOT lex-denied by test-tamper checks.
	const shellRead = handle({
		hookEventName: 'PreToolUse',
		cwd: repo,
		conversationId: 'conv-u4-edits01',
		toolCall: {
			id: 'toolu_u4_3',
			name: 'run_command',
			args: { CommandLine: 'node --test tests/u4.test.mjs' },
		},
	}, { projectDir: KIT, platform: 'win32', now: NOW });
	assert.notEqual(shellRead.decision, 'deny', `run_command node --test must not be denied: ${JSON.stringify(shellRead)}`);
});
