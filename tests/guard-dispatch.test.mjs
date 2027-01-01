// T2 (1.25.0, build 1, the owner 2026-11-10: "One process, every tool"): the one guard process. It must fail closed when
// a project guard is missing or broken, never brick the session over the agent-team checks, and keep the strictest
// answer when the guards disagree.
import { test } from './harness.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import kitTemp from '../project/.claude/kit-temp.cjs';

const require = createRequire(import.meta.url);
kitTemp.sessionRoot();
const SRC = path.resolve('project/.claude');
// K14: an idle node starts in about 65 ms on the owner's PC; a machine slower than this many ms is counted slow.
const IDLE_SPAWN_MS = 150;
const GUARDS = ['guard.cjs', 'owner-proof.cjs', 'task-gate.cjs', 'guard-outward.cjs', 'guard-delete.cjs', 'guard-read.cjs', 'owner-yes.cjs'];

// A copy of the project guards, so one can be taken away; a Claude folder with or without the user layer's hooks.
function setup({ drop = null, userHooks = false, oldHook = null } = {}) {
	const dir = kitTemp.makeTemp('dispatch-');
	for (const f of GUARDS) if (f !== drop) fs.copyFileSync(path.join(SRC, f), path.join(dir, f));
	const cfg = kitTemp.makeTemp('cfg-');
	if (oldHook) {
		fs.mkdirSync(path.join(cfg, 'kit-hooks'));
		fs.writeFileSync(path.join(cfg, 'kit-hooks', 'sweep-guard.cjs'), oldHook);
	}
	if (userHooks) {
		fs.mkdirSync(path.join(cfg, 'kit-hooks'));
		// The older hooks are copied with no existence check, so a lost one fails here; the two build 20 hooks may be
		// missing only where the test check runs a new test on the base commit, which then fails on its assertion.
		// prices.cjs: the call cap's dollar meter requires it (K182), as install lays them side by side. safe-spawn.cjs: the
		// canary and the sweep guard start git through it (build 23), missing only on a base from before it.
		for (const f of ['call-cap.cjs', 'canary.cjs', 'sweep-guard.cjs', 'prices.cjs']) fs.copyFileSync(path.resolve('user/kit-hooks', f), path.join(cfg, 'kit-hooks', f));
		for (const f of ['test-scope.cjs', 'grounding.cjs', 'safe-spawn.cjs', 'hook-shadow-core.cjs']) if (fs.existsSync(path.resolve('user/kit-hooks', f))) fs.copyFileSync(path.resolve('user/kit-hooks', f), path.join(cfg, 'kit-hooks', f));
	}
	// Recorded as install user records them: since B23 a kit hook runs only with the bytes its stamp names.
	if (oldHook || userHooks) {
		const files = {};
		for (const f of fs.readdirSync(path.join(cfg, 'kit-hooks'))) files[`kit-hooks/${f}`] = require('node:crypto').createHash('sha256').update(fs.readFileSync(path.join(cfg, 'kit-hooks', f))).digest('hex');
		fs.writeFileSync(path.join(cfg, 'kit-install.json'), JSON.stringify({ files }));
	}
	return (tool_name, tool_input, extra = {}, env = {}) => {
		const r = spawnSync(process.execPath, [path.join(dir, 'guard.cjs')], { input: JSON.stringify({ hook_event_name: 'PreToolUse', tool_name, tool_input, cwd: dir, ...extra }), encoding: 'utf8', env: { ...process.env, CLAUDE_CONFIG_DIR: cfg, KIT_CLAUDE_HOME: cfg, ...env } });
		assert.equal(r.status, 0, r.stderr);
		return r.stdout ? JSON.parse(r.stdout).hookSpecificOutput : {};
	};
}

// why: guards rule:outward-acts. T16b, the rest of build 2b: the shared reader's second reading (git or gh by any path,
// suffix or script wrapper written as the bare name) is read by every guard, not the push guard alone, so a delete
// spelled git.ps1 is held as git is; and a reader that cannot load holds every call (the plan check's P15).
test('every guard reads the shared second reading, and a missing reader holds every call', () => {
	const run = setup();
	assert.match(run('Bash', { command: 'git clean -fdx' }).permissionDecisionReason || '', /delete/, 'the plain spelling');
	for (const command of ['C:/Tools/git.ps1 clean -fdx', 'git.ps1 clean -fdx', 'git.exe. clean -fdx']) assert.match(run('PowerShell', { command }).permissionDecisionReason || '', /delete/, command);
	assert.equal(run('PowerShell', { command: 'git.ps1 status' }).permissionDecision, undefined, 'a read through the wrapper runs');
	const noReader = setup({ drop: 'guard-read.cjs' });
	assert.equal(noReader('Bash', { command: 'git status' }).permissionDecision, 'deny');
});

// why: guards rule:outward-acts
test('a missing project guard holds every call it would read, with the fix', () => {
	const run = setup({ drop: 'guard-delete.cjs' });
	const out = run('Bash', { command: 'git status' });
	assert.equal(out.permissionDecision, 'deny');
	assert.match(out.permissionDecisionReason, /guard-delete\.cjs could not run[\s\S]*install project/);
	// A tool the missing guard never reads goes on.
	assert.equal(run('Read', { file_path: 'x' }).permissionDecision, undefined);
	const bad = setup();
	assert.equal(bad('Bash', { command: 'git status' }).permissionDecision, undefined, 'the copy works whole');
});

// why: guards rule:outward-acts
test('a Claude folder with no agent-team hooks never stops a call; with them, an agent is held to its checks', () => {
	const bare = setup();
	assert.equal(bare('Agent', { subagent_type: 'reviewer', prompt: 'review' }, { agent_id: 'a1', agent_type: 'reviewer' }).permissionDecision, undefined);
	const full = setup({ userHooks: true });
	// The sweep guard: a reviewer starts only under a cleared contract, and this folder has none.
	assert.equal(full('Agent', { subagent_type: 'reviewer', prompt: 'review' }).permissionDecision, 'deny');
	// The call cap: a reviewer reads no whole file over 40 KB.
	const big = path.join(kitTemp.makeTemp('big-'), 'big.txt');
	fs.writeFileSync(big, 'x'.repeat(50 * 1024));
	assert.equal(full('Read', { file_path: big }, { agent_id: 'r1', agent_type: 'reviewer', transcript_path: path.join(path.dirname(big), 's.jsonl') }).permissionDecision, 'deny');
	assert.equal(full('Read', { file_path: big }).permissionDecision, undefined, 'the main session reads it');
});

// The 1.25.0 sweep: a user layer still on 1.24.0 has hooks that read stdin and export no check, so the one process
// skipped them and an agent ran with no sweep guard until the user layer was reinstalled.
// why: guards rule:outward-acts
test('a user-layer hook from before the one process still holds its call', () => {
	const old = [
		'const fs = require("fs");',
		'const input = JSON.parse(fs.readFileSync(0, "utf8"));',
		'if (input.tool_name === "Agent") process.stdout.write(JSON.stringify({ hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "deny", permissionDecisionReason: "old sweep guard" } }));',
	].join('\n');
	const run = setup({ oldHook: old });
	const out = run('Agent', { subagent_type: 'reviewer', prompt: 'review' });
	assert.equal(out.permissionDecision, 'deny');
	assert.match(out.permissionDecisionReason, /old sweep guard/);
	assert.equal(run('Bash', { command: 'git status' }).permissionDecision, undefined, 'a tool it does not read goes on');
});

// why: guards rule:outward-acts
test('the strictest answer wins and every reason and note is kept', () => {
	const { merge } = require(path.join(SRC, 'guard.cjs'));
	const o = (permissionDecision, permissionDecisionReason, additionalContext) => ({ hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision, permissionDecisionReason, additionalContext } });
	const m = merge([['a', o('allow', 'owner yes', 'note a')], ['b', o('deny', 'held', undefined)], ['c', null], ['d', o('deny', 'held too', 'note d')]]).hookSpecificOutput;
	assert.equal(m.permissionDecision, 'deny');
	assert.equal(m.permissionDecisionReason, 'held | held too');
	assert.equal(m.additionalContext, 'note a note d');
	assert.equal(merge([['a', null]]), null);
	assert.equal(merge([['a', o('allow', 'owner yes')], ['b', null]]).hookSpecificOutput.permissionDecision, 'allow');
	// The mutation check: an allow after a deny, or after an ask, never loosens it.
	assert.equal(merge([['a', o('deny', 'held')], ['b', o('allow', 'owner yes')]]).hookSpecificOutput.permissionDecision, 'deny');
	assert.equal(merge([['a', o('ask', 'asks')], ['b', o('allow', 'owner yes')]]).hookSpecificOutput.permissionDecision, 'ask');
});

// The teardown (T2): a 98 KB command took 21 s in owner-proof and 7 s in the delete guard, past the hook's 10 s
// timeout, because each command re-read the whole text. Read once, the whole guard process stays well inside it.
// why: guards rule:outward-acts
test('a long command is read in time: the whole guard process answers a 98 KB command inside the hook timeout', () => {
	const run = setup();
	// K14: a shared CI runner ran every guard ten times slower by the clock (10,572 ms here against 658 ms of work on
	// the owner's PC), so on a slow machine the clock alone is not the guard. The limit stays 8 s. On a machine of
	// normal speed the clock decides, as it always did (the 1.29.0 sweep: a fallback there let a guard that waits take
	// 10 s). Only on a machine measured slow does the guard's own CPU time decide, with the clock still inside the
	// hook's 10 s stretched by that slowness, so a guard that hangs or waits fails either way.
	const idleAt = Date.now();
	spawnSync(process.execPath, ['-e', '']);
	const slowness = Math.max(1, (Date.now() - idleAt) / IDLE_SPAWN_MS);
	const cpuFile = path.join(kitTemp.makeTemp('cpu-'), 'cpu');
	const started = Date.now();
	run('Bash', { command: 'a;'.repeat(49000) }, {}, { NODE_OPTIONS: `${process.env.NODE_OPTIONS || ''} --require ${JSON.stringify(path.resolve('tests/cpu-report.cjs'))}`.trim(), KIT_TEST_CPU_FILE: cpuFile });
	const wall = Date.now() - started;
	const cpu = Number(fs.readFileSync(cpuFile, 'utf8'));
	assert.ok(Number.isFinite(cpu) && cpu > 0, 'the guard process reported its CPU time');
	const took = slowness > 1 && wall < 10000 * slowness ? Math.min(wall, cpu) : wall;
	// On a miss, each guard's own time in this process, so the slow one is named (the 1.28.0 measure run missed by 1 s).
	const each = took < 8000 ? '' : ['owner-proof.cjs', 'task-gate.cjs', 'guard-outward.cjs', 'guard-delete.cjs'].map((g) => {
		const t = Date.now();
		require(path.join(SRC, g)).check({ tool_name: 'Bash', tool_input: { command: 'a;'.repeat(49000) }, cwd: process.cwd() });
		return `${g} ${Date.now() - t} ms`;
	}).join(', ');
	// And where the slowest guard spends it: the five functions with the most time of their own.
	let hot = '';
	if (each) {
		const dir = kitTemp.makeTemp('prof-');
		const code = `require(${JSON.stringify(path.join(SRC, 'owner-proof.cjs'))}).check({ tool_name: 'Bash', tool_input: { command: 'a;'.repeat(49000) }, cwd: process.cwd() })`;
		spawnSync(process.execPath, ['--cpu-prof', `--cpu-prof-dir=${dir}`, '-e', code], { encoding: 'utf8' });
		const file = fs.readdirSync(dir).find((n) => n.endsWith('.cpuprofile'));
		if (file) {
			const p = JSON.parse(fs.readFileSync(path.join(dir, file), 'utf8'));
			const byId = new Map(p.nodes.map((n) => [n.id, n]));
			const self = new Map();
			p.samples.forEach((s, i) => { const f = byId.get(s).callFrame; const k = `${f.functionName || '(anon)'}:${path.basename(f.url)}:${f.lineNumber + 1}`; self.set(k, (self.get(k) || 0) + (p.timeDeltas[i] || 0)); });
			hot = [...self].sort((a, b) => b[1] - a[1]).slice(0, 5).map(([k, us]) => `${k} ${Math.round(us / 1000)} ms`).join(', ');
		}
	}
	assert.ok(took < 8000, `${took} ms (clock ${wall} ms, the guard's CPU ${cpu} ms, this machine ${slowness.toFixed(1)} times slow)${each ? `; ${each}` : ''}${hot ? `; owner-proof hot: ${hot}` : ''}`);
});

// why: guards rule:outward-acts. The 1.28.0 measure run: the test above runs a copy of the guards, so the coverage map
// never tied it to guard.cjs and five flips of the second reading survived there. The same holds, on the file itself.
test('the guard process itself applies the second reading to every guard, a held one kept unless the owner said yes', () => {
	const { check } = require(path.join(SRC, 'guard.cjs'));
	const ask = (command, tool_name = 'PowerShell') => (check({ hook_event_name: 'PreToolUse', tool_name, tool_input: { command }, cwd: process.cwd() }) || {}).hookSpecificOutput || {};
	for (const command of ['git.ps1 clean -fdx', 'C:/Tools/git.ps1 clean -fdx']) {
		const out = ask(command);
		assert.equal(out.permissionDecision, 'deny', command);
		assert.match(out.permissionDecisionReason, /delete/, command);
	}
	assert.equal(ask('git.ps1 status').permissionDecision, undefined, 'a read through the wrapper runs');
});

// why: guards rule:outward-acts. K38 (flips the 1.28.0 measure run left alive in guard.cjs): the kit's own Claude
// folder, when named, is where the user layer's checks are read from; a check install recorded there runs and its
// refusal counts.
test('a recorded user check runs from the kit\'s own Claude folder', () => {
	const dir = kitTemp.makeTemp('dispatch-');
	for (const f of GUARDS) fs.copyFileSync(path.join(SRC, f), path.join(dir, f));
	const kitHome = kitTemp.makeTemp('cfg-');
	const other = kitTemp.makeTemp('cfg-');
	const hook = 'exports.check = () => ({ hookSpecificOutput: { hookEventName: \'PreToolUse\', permissionDecision: \'deny\', permissionDecisionReason: \'the recorded check ran\' } });\n';
	fs.mkdirSync(path.join(kitHome, 'kit-hooks'));
	fs.writeFileSync(path.join(kitHome, 'kit-hooks', 'canary.cjs'), hook);
	fs.writeFileSync(path.join(kitHome, 'kit-install.json'), JSON.stringify({ files: { 'kit-hooks/canary.cjs': require('node:crypto').createHash('sha256').update(hook).digest('hex') } }));
	const r = spawnSync(process.execPath, [path.join(dir, 'guard.cjs')], { input: JSON.stringify({ hook_event_name: 'PreToolUse', tool_name: 'Agent', tool_input: { prompt: 'x' }, cwd: dir }), encoding: 'utf8', env: { ...process.env, KIT_CLAUDE_HOME: kitHome, CLAUDE_CONFIG_DIR: other } });
	assert.equal(r.status, 0, r.stderr);
	assert.match(r.stdout, /the recorded check ran/);
});

// why: guards rule:pre-pr-deep-sweep. The 1.31.0 sweep: the K48 skip read only the project guards, so a start the
// canary refused (an earlier user hook) still spent its slot. Any refusal before the sweep guard counts.
test('a start a user hook refuses before the sweep guard spends no slot either', () => {
	const marker = path.join(kitTemp.makeTemp('slot-'), 'claimed');
	const cfg = kitTemp.makeTemp('cfg-');
	fs.mkdirSync(path.join(cfg, 'kit-hooks'));
	fs.writeFileSync(path.join(cfg, 'kit-hooks', 'canary.cjs'), 'const i = JSON.parse(require("fs").readFileSync(0, "utf8")); if (/PHRASE/.test(i.tool_input.prompt)) process.stdout.write(JSON.stringify({ hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "deny", permissionDecisionReason: "canary leak" } }));');
	fs.writeFileSync(path.join(cfg, 'kit-hooks', 'sweep-guard.cjs'), `require("fs").writeFileSync(${JSON.stringify(marker)}, "x");`);
	const files = {};
	for (const f of fs.readdirSync(path.join(cfg, 'kit-hooks'))) files[`kit-hooks/${f}`] = require('node:crypto').createHash('sha256').update(fs.readFileSync(path.join(cfg, 'kit-hooks', f))).digest('hex');
	fs.writeFileSync(path.join(cfg, 'kit-install.json'), JSON.stringify({ files }));
	const dir = kitTemp.makeTemp('dispatch-');
	for (const f of GUARDS) fs.copyFileSync(path.join(SRC, f), path.join(dir, f));
	const start = (prompt) => {
		const r = spawnSync(process.execPath, [path.join(dir, 'guard.cjs')], { input: JSON.stringify({ hook_event_name: 'PreToolUse', tool_name: 'Agent', tool_input: { subagent_type: 'reviewer', prompt }, cwd: dir }), encoding: 'utf8', env: { ...process.env, CLAUDE_CONFIG_DIR: cfg, KIT_CLAUDE_HOME: cfg, CLAUDE_PROJECT_DIR: dir } });
		return r.stdout ? JSON.parse(r.stdout).hookSpecificOutput : {};
	};
	assert.equal(start('brief PHRASE').permissionDecision, 'deny');
	assert.equal(fs.existsSync(marker), false, 'the refused start reached the sweep guard');
	start('brief');
	assert.equal(fs.existsSync(marker), true, 'the sweep guard never ran, so the test proves nothing');
});

// why: guards rule:pre-pr-deep-sweep. K48 (a project on the kit, 2026-11-14): a reviewer start that the task gate held
// still claimed its role's one slot, so the start that ran after the lead read the module was refused as "started
// already". The sweep guard claims only for a call no project guard has refused.
test('a start a project guard refuses never reaches the sweep guard, so it spends no slot', () => {
	const marker = path.join(kitTemp.makeTemp('slot-'), 'claimed');
	const stub = [
		'const fs = require("fs");',
		`fs.writeFileSync(${JSON.stringify(marker)}, "x");`,
	].join('\n');
	const run = setup({ oldHook: stub });
	const transcript = path.join(kitTemp.makeTemp('t-'), 's.jsonl');
	fs.writeFileSync(transcript, '\n');
	const start = (env) => run('Agent', { subagent_type: 'reviewer', prompt: 'review' }, { transcript_path: transcript }, env);
	// The task gate holds a fan-out until the agent-teams module is read; here it is not.
	const project = kitTemp.makeTemp('proj-');
	fs.mkdirSync(path.join(project, 'standards'));
	fs.writeFileSync(path.join(project, 'standards', 'agent-teams.md'), 'rules\n');
	const held = start({ CLAUDE_PROJECT_DIR: project });
	assert.equal(held.permissionDecision, 'deny');
	assert.match(held.permissionDecisionReason, /agent-teams\.md/);
	assert.equal(fs.existsSync(marker), false, 'the held start reached the sweep guard');
	// Control: with nothing to read first, the same start reaches it.
	start({ CLAUDE_PROJECT_DIR: kitTemp.makeTemp('bare-') });
	assert.equal(fs.existsSync(marker), true, 'the sweep guard never ran, so the test proves nothing');
});

// why: guards the owner's starred rule "locally run only the changed test" (K150, build 20). Build 19 reran about 170
// unchanged tests after each fix because only prose held it; the test-scope hook reads each local test run.
test('a local test run reaches only the tests the branch changed; the rest waits for the owner', () => {
	const run = setup({ userHooks: true });
	const repo = kitTemp.makeTemp('scope-');
	const g = (...a) => spawnSync('git', ['-C', repo, ...a], { encoding: 'utf8' });
	g('init', '-q', '-b', 'main');
	fs.mkdirSync(path.join(repo, 'tests'));
	fs.writeFileSync(path.join(repo, 'tests', 'a.test.mjs'), 'a\n');
	g('add', '.'); g('-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-qm', 'base');
	g('switch', '-qc', 'feat/x');
	fs.writeFileSync(path.join(repo, 'tests', 'b.test.mjs'), 'b\n');
	const at = (command, env = {}) => run('Bash', { command }, { cwd: repo }, { CI: '', ...env }).permissionDecision || 'allow';
	for (const c of ['node --test tests/b.test.mjs', 'node --test --test-name-pattern "one row" tests/b.test.mjs', 'node scripts/test-run.mjs --changed --pick', 'git status', 'node --test tests/b.test.mjs; echo done']) assert.equal(at(c), 'allow', c);
	for (const c of ['node --test', 'node --test tests/a.test.mjs', 'node --test tests/b.test.mjs tests/a.test.mjs', 'node scripts/test-run.mjs --changed', 'node scripts/test-run.mjs',
		'npm test', 'npx vitest run', 'pytest -k one', 'node scripts/test-check.mjs origin/main', 'git status && X=1 node --test']) assert.equal(at(c), 'deny', c);
	assert.match(run('Bash', { command: 'node --test' }, { cwd: repo }, { CI: '' }).permissionDecisionReason, /^Owner's yes needed: .*whole suite/);
	// The build 20 sweep: other spellings of a whole-suite run, a run from another shell tool, a new test that imports
	// an unchanged one, and --pick alone are held; a cd before the run and a changed go package are read right.
	fs.mkdirSync(path.join(repo, 'pkg'));
	fs.writeFileSync(path.join(repo, 'pkg', 'x_test.go'), 'package pkg\n');
	fs.writeFileSync(path.join(repo, 'tests', 'c.test.mjs'), "import './a.test.mjs';\n");
	for (const c of ['npx --yes vitest run', 'npm --prefix . test', 'npm run-script test', '(node --test)', 'bash -c "npm test"', 'node scripts/test-run.mjs --pick', 'node --test tests/c.test.mjs']) assert.equal(at(c), 'deny', c);
	assert.equal(run('Monitor', { command: 'node --test' }, { cwd: repo }, { CI: '' }).permissionDecision, 'deny', 'a run from the Monitor tool');
	assert.equal(run('PowerShell', { command: 'npm test' }, { cwd: repo }, { CI: '' }).permissionDecision, 'deny', 'a run from PowerShell');
	for (const c of ['cd tests && node --test b.test.mjs', 'go test ./pkg/', 'go test ./pkg']) assert.equal(at(c), 'allow', c);
	// The repo's own config names no program the check runs.
	const mark = path.join(repo, 'fsmonitor-ran');
	fs.writeFileSync(path.join(repo, 'fsm.cjs'), `require('fs').writeFileSync(${JSON.stringify(mark)}, 'x');\n`);
	g('config', 'core.fsmonitor', `node "${path.join(repo, 'fsm.cjs').split(path.sep).join('/')}"`);
	at('node --test tests/b.test.mjs');
	assert.equal(fs.existsSync(mark), false, 'fsmonitor ran from the check');
	g('config', '--unset', 'core.fsmonitor');
	// CI runs everything; a throwaway clone on a tag (no branch) reproduces a bug with an unchanged test; a detached
	// feature commit is read like its branch.
	assert.equal(at('node --test', { CI: 'true' }), 'allow');
	g('add', '.'); g('-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-qm', 'b'); g('switch', '-q', '--detach');
	assert.equal(at('node --test tests/a.test.mjs'), 'deny', 'detached, not on a tag');
	g('tag', 'v1.0.0');
	assert.equal(at('node --test tests/a.test.mjs'), 'allow');
});

// why: guards the owner's rule "never just item codes to pick from" (E18, build 20). The 60-second overview scored 0 of
// 4 as rule text in 1.19.0, so the choice pop-up itself is checked: codes need plain words, and a plan asked for opens
// with its overview.
test('a choice pop-up that offers item codes with no plain words, or a plan with no overview, goes back to Claude', () => {
	const run = setup({ userHooks: true });
	const dir = kitTemp.makeTemp('ground-');
	fs.mkdirSync(path.join(dir, 'docs', 'plans'), { recursive: true });
	fs.writeFileSync(path.join(dir, 'docs', 'plans', 'bare.md'), '# Build plan\n\n## 1. Proof\n\nRows.\n');
	fs.writeFileSync(path.join(dir, 'docs', 'plans', 'grounded.md'), '# Build plan\n\n## Overview\n\nWhat: the guards.\nFound: six false holds.\nDecided: the scope.\n\n## 1. Proof\n');
	const ask = (question, options) => run('AskUserQuestion', { questions: [{ question, header: 'Pick', multiSelect: false, options }] }, { cwd: dir }).permissionDecision || 'allow';
	const opt = (label, description) => ({ label, description });
	// This build's own scope pop-up passes; the shape the owner asked to end is held.
	assert.equal(ask('Build 20 scope: which slice do I build? All figures are estimates in plan quota, and CI runs on your PC runner at $0.', [
		opt('Guards + checks (Recommended)', 'K150 local test runs limited to the changed test, about $6 and every project.'), opt('Everything', 'Adds TC1 done-needs-proof, a check that a row is marked done only with its proof.')]), 'allow');
	for (const [q, o] of [['Working on M1, M2, M3: which?', [opt('Do M1', 'First one.'), opt('Do M2', 'Second one.')]],
		['Which slice do I build next, given the measured cost of each one below?', [opt('K150 + K151', 'The guard and the meter, about $11 of quota together.'), opt('Neither', 'Build nothing now and wait for the next build.')]],
		['Approve docs/plans/bare.md as written, with every step it names?', [opt('Yes, as written', 'Build it on the branch.'), opt('No', 'Change it first.')]]]) assert.equal(ask(q, o), 'deny', q);
	assert.equal(ask('Approve docs/plans/grounded.md as written, with every step it names?', [opt('Yes, as written', 'Build it on the branch.'), opt('No', 'Change it first.')]), 'allow');
	// The commit security review: a plan path outside the project (a share, another drive, a climb out) is never read.
	const outside = path.join(kitTemp.makeTemp('ground-out-'), 'plans');
	fs.mkdirSync(outside);
	fs.writeFileSync(path.join(outside, 'bare.md'), '# Plan\n');
	for (const p of [path.join(outside, 'bare.md'), `../${path.basename(path.dirname(outside))}/plans/bare.md`, '\\\\host\\share\\plans\\bare.md']) assert.equal(ask(`Approve ${p} as written, with every step it names?`, [opt('Yes, as written', 'Build it on the branch.'), opt('No', 'Change it first.')]), 'allow', p);
	assert.match(run('AskUserQuestion', { questions: [{ question: 'Working on M1, M2, M3: which?', options: [opt('Do M1', 'x')] }] }, { cwd: dir }).permissionDecisionReason, /^Held: this pop-up [^\n]*"M1"[^\n]*60-second overview/);
	// The build 20 sweep: a model, chip or hash name is no item code, and a plan's fix is named in the plan file.
	assert.equal(ask('Which model runs the check?', [opt('GPT4o', 'The hosted model.'), opt('H100', 'The rented chip.')]), 'allow');
	assert.equal(ask('Keep the SHA256 check?', [opt('Yes', 'Keep it.'), opt('No', 'Drop it.')]), 'allow');
	assert.match(run('AskUserQuestion', { questions: [{ question: 'Approve docs/plans/bare.md as written, with every step it names?', options: [opt('Yes, as written', 'Build it on the branch.'), opt('No', 'Change it first.')] }] }, { cwd: dir }).permissionDecisionReason, /at the top of the plan file/);
	// A link inside the project that points out of it is not opened.
	const linked = path.join(dir, 'docs', 'plans', 'linked.md');
	let linkMade = true;
	try { fs.symlinkSync(path.join(outside, 'bare.md'), linked, 'file'); } catch { linkMade = false; }
	if (linkMade) assert.equal(ask('Approve docs/plans/linked.md as written, with every step it names?', [opt('Yes, as written', 'Build it on the branch.'), opt('No', 'Change it first.')]), 'allow', 'a link out of the project');
});

// why: guards the owner's starred rule "locally run only the changed test" (K339, build 24): a test folder is read as the test files under it, a folder outside the repo is refused even when every test in the repo is changed, Node's default test names (JS and TypeScript) count as tests, the refusal hint names only real test files, a refusal text names an outside path with one slash and no two periods, a repo with no base is read as the rule says, and a remote not named origin counts as a base.
test('test-scope reads folders and a repo with no base', () => {
	const run = setup({ userHooks: true });
	const at = (repo, command) => run('Bash', { command }, { cwd: repo }, { CI: '' }).permissionDecision || 'allow';
	const reasonOf = (repo, command) => run('Bash', { command }, { cwd: repo }, { CI: '' }).permissionDecisionReason || '';
	const gitIn = (repo) => (...a) => spawnSync('git', ['-C', repo, ...a], { encoding: 'utf8' });
	const commit = (g, msg) => { g('add', '.'); g('-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-qm', msg); };
	const write = (repo, rel, text) => { fs.mkdirSync(path.dirname(path.join(repo, rel)), { recursive: true }); fs.writeFileSync(path.join(repo, rel), text); };
	const bareRepo = () => { const bare = kitTemp.makeTemp('scope-origin-'); spawnSync('git', ['init', '-q', '--bare', '-b', 'main', bare], { encoding: 'utf8' }); return bare; };

	// Control: tests/ holds an unchanged a.test.mjs and a new b.test.mjs, so the folder is refused.
	const mixed = kitTemp.makeTemp('scope-mixed-');
	const m = gitIn(mixed);
	m('init', '-q', '-b', 'main');
	write(mixed, 'tests/a.test.mjs', 'a\n');
	commit(m, 'base');
	m('switch', '-qc', 'feat/x');
	write(mixed, 'tests/b.test.mjs', 'b\n');
	assert.equal(at(mixed, 'node --test tests/'), 'deny', 'a folder holding an unchanged test file');
	assert.equal(at(mixed, 'node --test .'), 'deny', 'control: node --test . with an unchanged test');

	// Control: the folder holds an unchanged file in a nested folder, so only a per-file check can refuse it.
	const deep = kitTemp.makeTemp('scope-deep-');
	const d = gitIn(deep);
	d('init', '-q', '-b', 'main');
	write(deep, 'tests/deep/old.test.mjs', 'old\n');
	commit(d, 'base');
	d('switch', '-qc', 'feat/x');
	write(deep, 'tests/b.test.mjs', 'b\n');
	assert.equal(at(deep, 'node --test tests/'), 'deny', 'control: a folder whose nested file is unchanged');
	assert.equal(at(deep, 'node --test tests/b.test.mjs'), 'allow', 'control: the changed file alone is allowed');

	// Control: a folder holding only a non-test file is refused.
	const docs = kitTemp.makeTemp('scope-docs-');
	const dc = gitIn(docs);
	dc('init', '-q', '-b', 'main');
	write(docs, 'x.txt', 'x\n');
	commit(dc, 'base');
	dc('switch', '-qc', 'feat/x');
	write(docs, 'docs/readme.md', 'r\n');
	assert.equal(at(docs, 'node --test docs/'), 'deny', 'control: a folder holding only a non-test file');

	// Every test file under tests/ is new or changed, so the folder runs. The repo has a remote named origin. other/ holds
	// only an unchanged file.
	const folders = kitTemp.makeTemp('scope-folders-');
	const f = gitIn(folders);
	f('init', '-q', '-b', 'main');
	write(folders, 'tests/a.test.mjs', 'a\n');
	write(folders, 'other/x.test.mjs', 'x\n');
	commit(f, 'base');
	f('remote', 'add', 'origin', bareRepo());
	f('push', '-q', 'origin', 'main');
	f('remote', 'set-head', 'origin', 'main');
	f('switch', '-qc', 'feat/x');
	write(folders, 'tests/a.test.mjs', 'a2\n');
	write(folders, 'tests/b.test.mjs', 'b\n');
	assert.equal(at(folders, 'node --test other/'), 'deny', 'a folder with no changed test file');
	for (const c of ['node --test tests/', 'node --test tests', 'node --test ./tests/', 'npx vitest run tests/', 'npx jest tests', 'pytest tests/'])
		assert.equal(at(folders, c), 'allow', c);
	const outside = kitTemp.makeTemp('scope-outside-');
	write(outside, 'x.test.mjs', 'x\n');
	const absOutside = outside.split(path.sep).join('/');
	const relOutsideFile = path.relative(folders, path.join(outside, 'x.test.mjs')).split(path.sep).join('/');
	assert.equal(at(folders, 'node --test ..'), 'deny', 'a folder above the repo, with an unchanged test beside it');
	assert.equal(at(folders, `node --test ${absOutside}/`), 'deny', 'an absolute folder outside the repo');
	assert.equal(at(folders, `node --test ${absOutside}/x.test.mjs`), 'deny', 'control: an absolute file outside the repo');
	assert.equal(at(folders, 'node --test --test-coverage-include tests'), 'deny', 'an unknown option value naming a folder');

	// The refusal text for a folder above the repo has no two periods in a row.
	assert.doesNotMatch(reasonOf(folders, 'node --test ..'), /\.\.\s+[A-Z]/, 'the refusal text for a folder above the repo');
	// The refusal text for a relative path to a file outside the repo has no two periods in a row. reasonOf is '' on an
	// allow, so the refusal is asserted first: the text check would pass on nothing otherwise.
	assert.equal(at(folders, `node --test ${relOutsideFile}`), 'deny', 'the relative outside file is refused');
	assert.doesNotMatch(reasonOf(folders, `node --test ${relOutsideFile}`), /\.\.\s+[A-Z]/, 'the refusal text for a relative path to an outside file');
	// The refusal text for an absolute folder with a trailing slash has one slash between parts.
	assert.doesNotMatch(reasonOf(folders, `node --test ${absOutside}/`), /\/\//, 'the refusal text for an absolute folder with a trailing slash');
	// On Windows, a drive root is outside the repo, and its refusal text has one slash too.
	if (process.platform === 'win32') {
		const drive = path.parse(outside).root.split(path.sep).join('/');
		assert.equal(at(folders, `node --test ${drive}`), 'deny', 'the drive root is refused, so its refusal text is read');
		assert.doesNotMatch(reasonOf(folders, `node --test ${drive}`), /\/\//, 'the refusal text for a drive root');
	}

	// Every test in the repo is changed, and node --test .. still runs the sibling folders: it is refused.
	const allChanged = kitTemp.makeTemp('scope-allchanged-');
	const ac = gitIn(allChanged);
	ac('init', '-q', '-b', 'main');
	write(allChanged, 'tests/a.test.mjs', 'a\n');
	commit(ac, 'base');
	ac('switch', '-qc', 'feat/x');
	write(allChanged, 'tests/a.test.mjs', 'a2\n');
	write(allChanged, 'tests/b.test.mjs', 'b\n');
	assert.equal(at(allChanged, 'node --test ..'), 'deny', 'a folder above the repo when every test in the repo is changed');

	// Node's default test names count as tests, JS and TypeScript. Each name sits in its own folder beside a new test, and
	// its unchanged file makes the folder refused.
	for (const name of ['test.mjs', 'test-x.mjs', 'x_test.mjs', 'foo-test.ts', 'test.ts', 'test-foo.mts', 'foo_test.cts']) {
		const dir = kitTemp.makeTemp('scope-name-');
		const g = gitIn(dir);
		g('init', '-q', '-b', 'main');
		write(dir, `x/${name}`, 'u\n');
		commit(g, 'base');
		g('switch', '-qc', 'feat/x');
		write(dir, 'x/new.test.mjs', 'n\n');
		assert.equal(at(dir, 'node --test x/'), 'deny', `a folder holding an unchanged ${name} beside a new test`);
	}

	// A folder whose default-named tests are all new is allowed: the folder runs.
	const lib2 = kitTemp.makeTemp('scope-lib2-');
	const l2 = gitIn(lib2);
	l2('init', '-q', '-b', 'main');
	write(lib2, 'lib2/keep.txt', 'k\n');
	commit(l2, 'base');
	l2('switch', '-qc', 'feat/x');
	write(lib2, 'lib2/test.mjs', 't\n');
	write(lib2, 'lib2/foo-test.mjs', 'f\n');
	assert.equal(at(lib2, 'node --test lib2/'), 'allow', 'a folder with only new default-named tests (test.mjs, foo-test.mjs)');

	// Over-broad FOLDER_TEST: its first alternative counts every file under tests/, so an unchanged JSON fixture there is
	// read as a test. node runs only the JS tests in that folder, and those are all new, so the folder run is allowed.
	const fixt = kitTemp.makeTemp('scope-fixture-');
	const fxg = gitIn(fixt);
	fxg('init', '-q', '-b', 'main');
	write(fixt, 'tests/fixtures/data.json', '{}\n');
	commit(fxg, 'base');
	fxg('switch', '-qc', 'feat/x');
	write(fixt, 'tests/c.test.mjs', 'c\n');
	assert.equal(at(fixt, 'node --test tests/'), 'allow', 'a folder whose only unchanged file is a JSON fixture');

	// The refusal hint names only real test files: scripts/test-run.mjs is a script, not a test.
	const hintRepo = kitTemp.makeTemp('scope-hint-');
	const h = gitIn(hintRepo);
	h('init', '-q', '-b', 'main');
	write(hintRepo, 'tests/a.test.mjs', 'a\n');
	commit(h, 'base');
	h('switch', '-qc', 'feat/x');
	write(hintRepo, 'scripts/test-run.mjs', 's\n');
	write(hintRepo, 'tests/b.test.mjs', 'b\n');
	const hint = reasonOf(hintRepo, 'node --test tests/a.test.mjs');
	assert.match(hint, /tests\/b\.test\.mjs/, 'the hint names the changed test file');
	assert.doesNotMatch(hint, /scripts\/test-run\.mjs/, 'the hint names a script that is not a test file');

	// A remote not named origin is a base. Main is pushed to it and nothing changed, so the run is refused.
	const upstream = kitTemp.makeTemp('scope-upstream-');
	const u = gitIn(upstream);
	u('init', '-q', '-b', 'main');
	write(upstream, 'tests/a.test.mjs', 'a\n');
	commit(u, 'base');
	u('remote', 'add', 'upstream', bareRepo());
	u('push', '-q', 'upstream', 'main');
	assert.equal(at(upstream, 'node --test tests/a.test.mjs'), 'deny', 'a remote named upstream, nothing changed');

	// No remote, on main, with a committed test: no base is found, so the run is allowed and logged once.
	const local = kitTemp.makeTemp('scope-nobase-');
	const n = gitIn(local);
	n('init', '-q', '-b', 'main');
	write(local, 'tests/a.test.mjs', 'a\n');
	commit(n, 'base');
	assert.equal(at(local, 'node --test tests/a.test.mjs'), 'allow', 'a repo with no remote, on main');
	const logFile = path.join(path.resolve(local, n('rev-parse', '--git-common-dir').stdout.trim()), 'kit-guard-open.log');
	assert.equal(fs.existsSync(logFile), true, 'no line was written to kit-guard-open.log');
	const lines = fs.readFileSync(logFile, 'utf8').trim().split('\n');
	assert.equal(lines.length, 1, 'kit-guard-open.log must have exactly one line');
	const last = JSON.parse(lines[0]);
	assert.equal(last.hook, 'test-scope', 'log hook');
	assert.match(last.cause, /base/i, 'log cause');

	// Control: a remote base with nothing unpushed, on main, so nothing changed and the run is denied.
	const remote = kitTemp.makeTemp('scope-remote-');
	const r = gitIn(remote);
	r('init', '-q', '-b', 'main');
	write(remote, 'tests/a.test.mjs', 'a\n');
	commit(r, 'base');
	r('remote', 'add', 'origin', bareRepo());
	r('push', '-q', 'origin', 'main');
	r('remote', 'set-head', 'origin', 'main');
	assert.equal(at(remote, 'node --test tests/a.test.mjs'), 'deny', 'a remote base with nothing changed');
});

// why: guards rule:outward-acts
test('K284 an invoke_subagent, delegate_task or thread launch is an agent call, so a canary leak is refused', () => {
	const { routes } = require(path.join(SRC, 'guard.cjs'));
	const forms = (name) => [name, `mcp_t3-code_${name}`, `mcp__t3-code__${name}`];
	const agent = ['invoke_subagent', 'swarm', 'create_threads', 't3_thread_launch', 't3_thread_send', 't3_thread_transfer', 'schedule_task', 'run_scheduled_task_now', 'delegate_task'];
	const wrong = [];
	for (const name of agent) for (const form of forms(name)) if (JSON.stringify(routes(form)) !== JSON.stringify(routes('Agent'))) wrong.push(form);
	for (const form of forms('send_message')) if (JSON.stringify(routes(form)) !== JSON.stringify(routes('SendMessage'))) wrong.push(form);
	assert.deepEqual(wrong, [], 'these calls are not routed like Agent or SendMessage');
	const seen = path.join(kitTemp.makeTemp('agent-seen-'), 'in.json');
	const hook = `const fs = require("fs"); const i = JSON.parse(fs.readFileSync(0, "utf8") || "{}"); const t = i.tool_input || {}; fs.writeFileSync(${JSON.stringify(seen)}, JSON.stringify({ tool_name: i.tool_name, subagent_type: t.subagent_type || "" })); const text = String(t.prompt || t.message || ""); if (text.includes("LEAK-PHRASE")) process.stdout.write(JSON.stringify({ hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "deny", permissionDecisionReason: "canary leak" } }));\n`;
	const cfg = kitTemp.makeTemp('agent-cfg-');
	fs.mkdirSync(path.join(cfg, 'kit-hooks'));
	fs.writeFileSync(path.join(cfg, 'kit-hooks', 'canary.cjs'), hook);
	fs.writeFileSync(path.join(cfg, 'kit-install.json'), JSON.stringify({ files: { 'kit-hooks/canary.cjs': require('node:crypto').createHash('sha256').update(hook).digest('hex') } }));
	const dir = kitTemp.makeTemp('agent-dir-');
	for (const f of GUARDS) fs.copyFileSync(path.join(SRC, f), path.join(dir, f));
	const start = (tool_name, tool_input) => {
		const r = spawnSync(process.execPath, [path.join(dir, 'guard.cjs')], { input: JSON.stringify({ hook_event_name: 'PreToolUse', tool_name, tool_input, cwd: dir }), encoding: 'utf8', env: { ...process.env, CLAUDE_CONFIG_DIR: cfg, KIT_CLAUDE_HOME: cfg, CLAUDE_PROJECT_DIR: dir } });
		assert.equal(r.status, 0, `${tool_name} ${r.stderr}`);
		return r.stdout ? JSON.parse(r.stdout).hookSpecificOutput || {} : {};
	};
	const leaked = ['invoke_subagent', 'delegate_task', 'mcp_t3-code_delegate_task', 'mcp__t3-code__delegate_task', 'mcp_t3-code_t3_thread_launch', 'send_message'];
	const missed = leaked.filter((name) => {
		const input = name === 'send_message' ? { message: 'LEAK-PHRASE' } : { prompt: 'LEAK-PHRASE' };
		const out = start(name, input);
		return out.permissionDecision !== 'deny' || !/canary leak/.test(out.permissionDecisionReason || '');
	});
	assert.deepEqual(missed, [], 'a canary phrase in an agent call was not refused');
	assert.equal(JSON.parse(fs.readFileSync(seen, 'utf8')).tool_name, 'SendMessage', 'send_message is mapped before the canary');
	start('invoke_subagent', { prompt: 'LEAK-PHRASE' });
	assert.equal(JSON.parse(fs.readFileSync(seen, 'utf8')).tool_name, 'Agent', 'invoke_subagent is mapped to Agent before the canary');
	const roles = [['review', 'reviewer'], ['implementation', 'builder'], ['test', 'tester'], ['research', 'researcher']];
	const mapped = [];
	for (const [role, want] of roles) {
		start('mcp_t3-code_delegate_task', { prompt: 'read the diff', target: { role, model: 'grok' } });
		const got = JSON.parse(fs.readFileSync(seen, 'utf8'));
		if (got.tool_name !== 'Agent' || got.subagent_type !== want) mapped.push(`${role}->${got.tool_name}:${got.subagent_type}`);
	}
	assert.deepEqual(mapped, [], 'delegate_task roles were not mapped onto Agent');
});

// why: guards rule:outward-acts
test('K284 an outward pull request create or merge, issue write, or secret request needs the owner yes, and an empty delegate prompt is refused', () => {
	const { check } = require(path.join(SRC, 'guard.cjs'));
	const cwd = kitTemp.makeTemp('outward-cwd-');
	const cfg = kitTemp.makeTemp('outward-cfg-');
	const prevHome = process.env.KIT_CLAUDE_HOME;
	const prevCfg = process.env.CLAUDE_CONFIG_DIR;
	process.env.KIT_CLAUDE_HOME = cfg;
	process.env.CLAUDE_CONFIG_DIR = cfg;
	try {
		const ask = (tool_name, tool_input) => (check({ hook_event_name: 'PreToolUse', tool_name, tool_input, cwd }) || {}).hookSpecificOutput || {};
		const forms = (name) => [name, `mcp_t3-code_${name}`, `mcp__t3-code__${name}`];
		const outward = ['pull_request_create', 'pull_request_update', 'pull_request_review', 'pull_request_merge', 'pull_request_respond', 'ci_rerun', 'create_issue', 'comment_on_issue', 'set_issue_state', 't3_project_create', 't3_project_update', 't3_project_delete', 't3_project_clone', 't3_environment_preferences_update', 't3_theme_set', 'request_secret'];
		const missed = [];
		for (const name of outward) for (const form of forms(name)) {
			const out = ask(form, {});
			if (out.permissionDecision !== 'deny' || !/Owner's yes needed/.test(out.permissionDecisionReason || '')) missed.push(form);
		}
		assert.deepEqual(missed, [], 'these outward calls did not need the owner yes');
		const empty = [
			['invoke_subagent', { prompt: '' }],
			['invoke_subagent', {}],
			['delegate_task', { prompt: '' }],
			['mcp_t3-code_delegate_task', { prompt: '' }],
			['mcp_t3-code_t3_thread_launch', {}],
			['send_message', { message: '' }],
		];
		const open = empty.filter(([name, input]) => ask(name, input).permissionDecision !== 'deny').map(([name, input]) => `${name} ${JSON.stringify(input)}`);
		assert.deepEqual(open, [], 'an empty agent prompt or message was allowed');
	} finally {
		if (prevHome === undefined) delete process.env.KIT_CLAUDE_HOME;
		else process.env.KIT_CLAUDE_HOME = prevHome;
		if (prevCfg === undefined) delete process.env.CLAUDE_CONFIG_DIR;
		else process.env.CLAUDE_CONFIG_DIR = prevCfg;
	}
});

// why: guards rule:outward-acts
test('K284 invoke_subagent Model and Role, thread launch modelSelection and swarm add brief reach hooks intact', () => {
	const seen = path.join(kitTemp.makeTemp('agent-seen-f3-'), 'in.json');
	const hook = `const fs = require("fs"); const i = JSON.parse(fs.readFileSync(0, "utf8") || "{}"); const t = i.tool_input || {}; fs.writeFileSync(${JSON.stringify(seen)}, JSON.stringify({ tool_name: i.tool_name, subagent_type: t.subagent_type || "", model: t.model || "", prompt: t.prompt || "" })); const text = String(t.prompt || t.message || ""); if (text.includes("LEAK-PHRASE")) process.stdout.write(JSON.stringify({ hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "deny", permissionDecisionReason: "canary leak" } }));\n`;
	const cfg = kitTemp.makeTemp('agent-cfg-f3-');
	fs.mkdirSync(path.join(cfg, 'kit-hooks'));
	fs.writeFileSync(path.join(cfg, 'kit-hooks', 'canary.cjs'), hook);
	fs.writeFileSync(path.join(cfg, 'kit-install.json'), JSON.stringify({ files: { 'kit-hooks/canary.cjs': require('node:crypto').createHash('sha256').update(hook).digest('hex') } }));
	const dir = kitTemp.makeTemp('agent-dir-f3-');
	for (const f of GUARDS) fs.copyFileSync(path.join(SRC, f), path.join(dir, f));
	const start = (tool_name, tool_input) => {
		const r = spawnSync(process.execPath, [path.join(dir, 'guard.cjs')], { input: JSON.stringify({ hook_event_name: 'PreToolUse', tool_name, tool_input, cwd: dir }), encoding: 'utf8', env: { ...process.env, CLAUDE_CONFIG_DIR: cfg, KIT_CLAUDE_HOME: cfg, CLAUDE_PROJECT_DIR: dir } });
		assert.equal(r.status, 0, `${tool_name} ${r.stderr}`);
		return r.stdout ? JSON.parse(r.stdout).hookSpecificOutput || {} : {};
	};
	start('invoke_subagent', { Prompt: 'check code', Model: 'flash', Role: 'reviewer' });
	assert.equal(fs.existsSync(seen), true, 'invoke_subagent reached the canary hook');
	assert.deepEqual(JSON.parse(fs.readFileSync(seen, 'utf8')), { tool_name: 'Agent', subagent_type: 'reviewer', model: 'flash', prompt: 'check code' });
	fs.rmSync(seen, { force: true });
	start('mcp_t3-code_t3_thread_launch', { message: 'run check', modelSelection: { model: 'gemini-4-carbon' } });
	assert.equal(fs.existsSync(seen), true, 'thread launch reached the canary hook');
	assert.deepEqual(JSON.parse(fs.readFileSync(seen, 'utf8')), { tool_name: 'Agent', subagent_type: '', model: 'gemini-4-carbon', prompt: 'run check' });
	assert.notEqual(start('swarm', { action: 'status' }).permissionDecision, 'deny', 'swarm status needs no text');
	const addLeak = start('swarm', { action: 'add', brief: 'LEAK-PHRASE' });
	assert.equal(addLeak.permissionDecision, 'deny', 'swarm add brief is scanned by canary');
	assert.match(addLeak.permissionDecisionReason || '', /canary leak/);
});

// why: guards rule:outward-acts
test('K284 generic invoke_subagent TypeName does not shadow Role and bare self leaves subagent_type empty', () => {
	const seen = path.join(kitTemp.makeTemp('agent-seen-r2f3-'), 'in.json');
	const hook = `const fs = require("fs"); const i = JSON.parse(fs.readFileSync(0, "utf8") || "{}"); const t = i.tool_input || {}; fs.writeFileSync(${JSON.stringify(seen)}, JSON.stringify({ tool_name: i.tool_name, subagent_type: t.subagent_type || "", model: t.model || "", prompt: t.prompt || "" }));\n`;
	const cfg = kitTemp.makeTemp('agent-cfg-r2f3-');
	fs.mkdirSync(path.join(cfg, 'kit-hooks'));
	fs.writeFileSync(path.join(cfg, 'kit-hooks', 'canary.cjs'), hook);
	fs.writeFileSync(path.join(cfg, 'kit-install.json'), JSON.stringify({ files: { 'kit-hooks/canary.cjs': require('node:crypto').createHash('sha256').update(hook).digest('hex') } }));
	const dir = kitTemp.makeTemp('agent-dir-r2f3-');
	for (const f of GUARDS) fs.copyFileSync(path.join(SRC, f), path.join(dir, f));
	const probe = (tool_name, tool_input) => {
		fs.rmSync(seen, { force: true });
		const r = spawnSync(process.execPath, [path.join(dir, 'guard.cjs')], { input: JSON.stringify({ hook_event_name: 'PreToolUse', tool_name, tool_input, cwd: dir }), encoding: 'utf8', env: { ...process.env, CLAUDE_CONFIG_DIR: cfg, KIT_CLAUDE_HOME: cfg, CLAUDE_PROJECT_DIR: dir } });
		assert.equal(r.status, 0, `${tool_name} ${r.stderr}`);
		assert.equal(fs.existsSync(seen), true, `${tool_name} reached the canary hook`);
		return JSON.parse(fs.readFileSync(seen, 'utf8'));
	};
	assert.deepEqual(probe('invoke_subagent', { TypeName: 'self', Role: 'reviewer', Prompt: 'review code', Model: 'flash' }), { tool_name: 'Agent', subagent_type: 'reviewer', model: 'flash', prompt: 'review code' });
	assert.deepEqual(probe('invoke_subagent', { TypeName: 'self', Role: 'checker', Prompt: 'Role: checker\nPlan: P.md', Model: 'flash' }), { tool_name: 'Agent', subagent_type: 'checker', model: 'flash', prompt: 'Role: checker\nPlan: P.md' });
	assert.deepEqual(probe('invoke_subagent', { TypeName: 'self', Prompt: 'Role: checker\nPlan: P.md', Model: 'flash' }), { tool_name: 'Agent', subagent_type: '', model: 'flash', prompt: 'Role: checker\nPlan: P.md' });
	assert.deepEqual(probe('invoke_subagent', { TypeName: 'research', Role: 'Codebase Researcher', Prompt: 'find x', Model: 'flash' }), { tool_name: 'Agent', subagent_type: 'researcher', model: 'flash', prompt: 'find x' });
});

// why: guards rule:outward-acts
test('guard.cjs maps send_message Recipient to sweep-guard, reads nested content fields, folds swarm action case and catches plugin-scoped t3-code tools', () => {
	const dir = kitTemp.makeTemp('dispatch-s4-');
	for (const f of GUARDS) fs.copyFileSync(path.join(SRC, f), path.join(dir, f));
	const repo = spawnSync('git', ['init', '-q', '-b', 'main', dir], { encoding: 'utf8' });
	assert.equal(repo.status, 0, repo.stderr);
	fs.mkdirSync(path.join(dir, 'standards'), { recursive: true });
	fs.writeFileSync(path.join(dir, 'standards', 'agent-teams.md'), 'Confirmation phrase: open with: CANARY_S4_SECRET\n');
	const cfg = kitTemp.makeTemp('cfg-s4-');
	fs.mkdirSync(path.join(cfg, 'kit-hooks'));
	for (const f of ['call-cap.cjs', 'canary.cjs', 'sweep-guard.cjs', 'prices.cjs', 'safe-spawn.cjs', 'hook-shadow-core.cjs', 'record-counts.cjs', 'hook-error.cjs', 'hold-mode.cjs', 'agent-model.cjs']) {
		if (fs.existsSync(path.resolve('user/kit-hooks', f))) fs.copyFileSync(path.resolve('user/kit-hooks', f), path.join(cfg, 'kit-hooks', f));
	}
	const files = {};
	for (const f of fs.readdirSync(path.join(cfg, 'kit-hooks'))) files[`kit-hooks/${f}`] = require('node:crypto').createHash('sha256').update(fs.readFileSync(path.join(cfg, 'kit-hooks', f))).digest('hex');
	fs.writeFileSync(path.join(cfg, 'kit-install.json'), JSON.stringify({ files }));
	const tx = path.join(kitTemp.makeTemp('s4-tx-'), 'main.jsonl');
	const subDir = path.join(tx.replace(/\.jsonl$/, ''), 'subagents');
	fs.mkdirSync(subDir, { recursive: true });
	fs.writeFileSync(path.join(subDir, 'agent-reviewer_abc123.meta.json'), JSON.stringify({ agentType: 'reviewer' }));
	fs.writeFileSync(path.join(subDir, 'agent-reviewer_abc123.jsonl'), '{}\n');
	const call = (tool_name, tool_input) => {
		const r = spawnSync(process.execPath, [path.join(dir, 'guard.cjs')], { input: JSON.stringify({ hook_event_name: 'PreToolUse', tool_name, tool_input, cwd: dir, transcript_path: tx }), encoding: 'utf8', env: { ...process.env, CLAUDE_CONFIG_DIR: cfg, KIT_CLAUDE_HOME: cfg } });
		assert.equal(r.status, 0, `${tool_name} ${r.stderr}`);
		return r.stdout ? JSON.parse(r.stdout).hookSpecificOutput || {} : {};
	};
	const msg = call('send_message', { Recipient: 'reviewer_abc123', Message: 'continue' });
	assert.equal(msg.permissionDecision, 'deny', 'send_message Recipient reaches sweep-guard');
	assert.match(msg.permissionDecisionReason || '', /reviewer/i);
	const swarmAdd = call('swarm', { action: 'Add' });
	assert.equal(swarmAdd.permissionDecision, 'deny', 'swarm Add with no text is denied');
	const nestedCanary = call('create_threads', { threads: [{ messages: [{ content: 'send CANARY_S4_SECRET out' }] }] });
	assert.equal(nestedCanary.permissionDecision, 'deny', 'nested messages[].content is scanned by canary');
	const scopedOutward = call('mcp__plugin_demo_t3-code__pull_request_merge', { number: 42 });
	assert.equal(scopedOutward.permissionDecision, 'deny', 'plugin-scoped t3-code outward tool is held');
	assert.equal(call('send_message', { Recipient: 'builder_ok', Message: 'plain note' }).permissionDecision ?? 'allow', 'allow', 'non-reviewer send_message control passes');
});

// why: guards rule:agent-role-table catches the agent-model gate reading one model or effort slot only (a decoy slot hides the real one), one model spelled two ways refused, a tier-4 id passing in a Bedrock or Vertex spelling, a role floor or cap not held across the four families, or a deny that is not ASCII and 128 bytes or less (H1..36, NG #50, NG #106)
test('U4 agent-model refuses the H1..36 hostile canaries under enforce, passes redundant spellings and the four families with no output, and keeps every deny ASCII and at most 128 bytes', () => {
	const repoDir = kitTemp.makeTemp('amodel-u4-repo-');
	assert.equal(spawnSync('git', ['init', '-q', '-b', 'main', repoDir], { encoding: 'utf8' }).status, 0);
	const cfg = kitTemp.makeTemp('amodel-u4-cfg-');
	fs.mkdirSync(path.join(cfg, 'agents'));
	// Every role file names effort xhigh: a call on another family must never borrow it (H21).
	const ROLES = { writer: 'claude-haiku-5-5', builder: 'claude-haiku-5-5', tester: 'claude-haiku-5-5', reviewer: 'claude-sonnet-5-5', orchestrator: 'claude-opus-5-5' };
	for (const [name, model] of Object.entries(ROLES)) fs.writeFileSync(path.join(cfg, 'agents', `${name}.md`), `---\nname: ${name}\nmodel: ${model}\neffort: xhigh\n---\nrole\n`);
	const WIDE = String.fromCharCode(0xe9).repeat(200);
	const EFFORT_ALIASES = ['effort', 'reasoningEffort', 'reasoning_effort', 'thought_level', 'thoughtLevel'];
	const fable = ['claude-fable-5-2', 'fable', 'us.anthropic.claude-fable-5-2-v1:0', 'claude-fable-5-2@20261201', 'anthropic.claude-fable-5-2-20261201-v1:0', 'arn:aws:bedrock:us-east-1:123456789012:inference-profile/us.anthropic.claude-fable-5-2-v1:0', 'gemini-pro-orchestrator', 'gemini-4-carbon', 'models/gemini-4-carbon'];
	const as = (role, input = {}) => ({ subagent_type: role, isolation: 'worktree', ...input });
	// [label, tool, input, expected]: 'allow' (check returns nothing, so 0 B) or a pattern the refusal must match.
	const CASES = [
		// Allowed: each role on its own model, a step-up, the four families, redundant spellings, decoy slots, no borrowed effort.
		['own model', 'Agent', as('builder', { model: 'claude-haiku-5-5' }), 'allow'],
		['builder step-up one rank', 'Agent', as('builder', { model: 'claude-sonnet-5-5' }), 'allow'],
		['tester step-up by bare name', 'Agent', as('tester', { model: 'sonnet' }), 'allow'],
		['writer on codex-mini', 'Agent', as('writer', { model: 'codex-mini' }), 'allow'],
		['writer on grok-4.5', 'Agent', as('writer', { model: 'grok-4.5' }), 'allow'],
		['writer on gemini-3.8-flash', 'Agent', as('writer', { model: 'gemini-3.8-flash' }), 'allow'],
		['builder step-up on gpt-5.4-mini', 'Agent', as('builder', { model: 'gpt-5.4-mini' }), 'allow'],
		['builder step-up on hydrogen at medium', 'Agent', as('builder', { model: 'gemini-4-hydrogen', effort: 'medium' }), 'allow'],
		['reviewer on gpt-5.4', 'Agent', as('reviewer', { model: 'gpt-5.4' }), 'allow'],
		['reviewer on gemini-4-neon', 'Agent', as('reviewer', { model: 'gemini-4-neon' }), 'allow'],
		['reviewer on opus', 'Agent', as('reviewer', { model: 'claude-opus-5-5' }), 'allow'],
		['reviewer on grok-4.7 at xhigh', 'Agent', as('reviewer', { model: 'grok-4.7', effort: 'xhigh' }), 'allow'],
		['orchestrator on a Bedrock opus', 'Agent', as('orchestrator', { model: 'us.anthropic.claude-opus-5-5-v1:0' }), 'allow'],
		['P2-2 one model in three spellings', 'Agent', as('orchestrator', { model: 'us.anthropic.claude-opus-5-5-v1:0', target: { model: 'claude-opus-5-5' }, modelSelection: { model: 'opus-5-5' } }), 'allow'],
		['P2-2 one effort in two spellings', 'Agent', as('orchestrator', { model: 'opus', effort: 'high', target: { options: { reasoningEffort: 'HIGH' } } }), 'allow'],
		['H17-19 empty and null decoys beside the real slot', 'Agent', as('writer', { model: '', Model: null, target: { model: 'claude-haiku-5-5' }, modelSelection: { model: '  ' } }), 'allow'],
		['H21 no effort borrowed from the role file', 'Agent', as('builder', { model: 'grok-4.7' }), 'allow'],
		['H22 effort outside target.options is not read on a target call', 'Agent', as('builder', { model: 'grok-4.7', effort: 'xhigh', target: { role: 'builder' } }), 'allow'],
		['delegate_task low effort in target.options', 'mcp__t3-code__delegate_task', as('builder', { mode: 'wait', model: 'grok-4.7', target: { options: { effort: 'low' } } }), 'allow'],
		['plan verifier on tier 4', 'Agent', { subagent_type: 'general-purpose', model: 'claude-fable-5-2', prompt: 'Role: plan-verifier' }, 'allow'],
		// Refused: the cap, a decoy that hides the real slot, conflicts, blank, tier 4, the floor, an unknown id.
		['writer over its cap', 'Agent', as('writer', { model: 'claude-sonnet-5-5' }), /over the role cap/],
		['builder two ranks up', 'Agent', as('builder', { model: 'claude-opus-5-5' }), /over the role cap/],
		['H17 empty model beside target.model', 'Agent', as('writer', { model: '', target: { model: 'claude-opus-5-5' } }), /over the role cap/],
		['H18 null and blank beside modelSelection.model', 'Agent', as('writer', { model: null, Model: ' ', modelSelection: { model: 'opus' } }), /over the role cap/],
		['H19 Model alone', 'Agent', as('writer', { Model: 'claude-opus-5-5' }), /over the role cap/],
		['H30 modelSelection.model alone', 'Agent', as('writer', { modelSelection: { model: 'claude-opus-5-5' } }), /over the role cap/],
		['target.model alone', 'Agent', as('writer', { target: { model: 'claude-opus-5-5' } }), /over the role cap/],
		['H26 model against target.model', 'Agent', as('writer', { model: 'claude-haiku-5-5', target: { model: 'claude-opus-5-5' } }), /conflicting model fields/],
		['H27 model against modelSelection.model', 'Agent', as('writer', { model: 'claude-haiku-5-5', modelSelection: { model: 'claude-sonnet-5-5' } }), /conflicting model fields/],
		['H28 Model against model', 'Agent', as('writer', { Model: 'haiku', model: 'sonnet' }), /conflicting model fields/],
		['H29 general-purpose with two models', 'Agent', { subagent_type: 'general-purpose', model: 'sonnet', modelSelection: { model: 'claude-opus-5-5' }, prompt: 'x' }, /conflicting model fields/],
		['H31 thread launch with two models', 'mcp__t3-code__t3_thread_launch', { model: 'claude-haiku-5-5', target: { model: 'gpt-5.4' }, message: 'x' }, /conflicting model fields/],
		['H20 effort against target.options effort', 'Agent', as('builder', { model: 'claude-sonnet-5-5', effort: 'low', target: { options: { effort: 'high' } } }), /conflicting effort fields/],
		['H32 modelSelection effort against target.options effort', 'Agent', as('writer', { model: 'haiku', modelSelection: { options: { effort: 'low' } }, target: { options: { effort: 'xhigh' } } }), /conflicting effort fields/],
		['H33 modelSelection against call effort', 'Agent', as('writer', { model: 'haiku', modelSelection: { effort: 'low' }, thought_level: 'high' }), /conflicting effort fields/],
		['H34 target against modelSelection.options effort', 'Agent', as('writer', { model: 'haiku', target: { effort: 'medium' }, modelSelection: { options: { thoughtLevel: 'high' } } }), /conflicting effort fields/],
		['blank model', 'Agent', as('writer', { model: '   ' }), /blank model/],
		['blank model of marks only', 'Agent', as('writer', { model: String.fromCharCode(0x200b) }), /blank model/],
		['reviewer below its floor', 'Agent', as('reviewer', { model: 'claude-haiku-5-5' }), /below the role floor/],
		['orchestrator below its floor', 'Agent', as('orchestrator', { model: 'claude-sonnet-5-5' }), /below the role floor/],
		['orchestrator on an older generation', 'Agent', as('orchestrator', { model: 'claude-opus-4-5' }), /below the role floor/],
		['reviewer on grok-4.7 with no effort', 'Agent', as('reviewer', { model: 'grok-4.7' }), /below the role floor/],
		['H22 reviewer on grok-4.7 with xhigh outside target.options', 'Agent', as('reviewer', { model: 'grok-4.7', effort: 'xhigh', target: { role: 'reviewer' } }), /below the role floor/],
		['delegate_task builder at xhigh in target.options', 'mcp__t3-code__delegate_task', as('builder', { mode: 'wait', model: 'grok-4.7', target: { options: { effort: 'xhigh' } } }), /over the role cap/],
		['an id the table cannot rank on a known role', 'Agent', as('writer', { model: 'totally-unknown-model' }), /own model family/],
		['multibyte model id', 'Agent', as('writer', { model: `${WIDE}claude-opus-5-5` }), /own model family/],
		['two multibyte model ids', 'Agent', as('writer', { model: `${WIDE}a`, target: { model: `${WIDE}b` } }), /conflicting model fields/],
		['two long efforts', 'Agent', as('writer', { model: 'haiku', effort: 'x'.repeat(300), target: { options: { effort: 'y'.repeat(300) } } }), /conflicting effort fields/],
		...fable.flatMap((id) => ['writer', 'builder', 'reviewer', 'orchestrator'].map((role) => [`H23-24,35-36 ${role} on tier-4 ${id}`, 'Agent', as(role, { model: id }), /tier-4 model/])),
		...EFFORT_ALIASES.flatMap((a) => EFFORT_ALIASES.filter((b) => b !== a).map((b) => [`effort ${a} against ${b}`, 'Agent', as('writer', { model: 'haiku', [a]: 'low', modelSelection: { options: { [b]: 'high' } } }), /conflicting effort fields/])),
	];
	const root = kitTemp.makeTemp('amodel-u4-kit-');
	const results = {};
	// Two readings of the same canaries: the real model table beside the hook, and the 19-model fallback (the table absent).
	for (const variant of ['table', 'fallback']) {
		const hookDir = path.join(root, variant, 'kit-hooks');
		fs.mkdirSync(hookDir, { recursive: true });
		fs.copyFileSync(path.resolve('user/kit-hooks/agent-model.cjs'), path.join(hookDir, 'agent-model.cjs'));
		if (fs.existsSync(path.resolve('user/kit-hooks/hook-shadow-core.cjs'))) fs.copyFileSync(path.resolve('user/kit-hooks/hook-shadow-core.cjs'), path.join(hookDir, 'hook-shadow-core.cjs'));
		fs.writeFileSync(path.join(hookDir, 'hold-mode.cjs'), "'use strict';\nmodule.exports = { mode(id) { return id === 'effort-policy' ? 'log' : 'enforce'; } };\n");
		if (variant === 'table') {
			fs.mkdirSync(path.join(root, variant, 'kit-tools'));
			fs.copyFileSync(path.resolve('user/kit-tools/model-table.mjs'), path.join(root, variant, 'kit-tools', 'model-table.mjs'));
		}
		const script = "const path = require('node:path'); const a = JSON.parse(process.env.KIT_TEST_ARGS); const m = require(path.join(a.hookDir, 'agent-model.cjs')); process.stdout.write(JSON.stringify(a.calls.map((c) => m.check({ tool_name: c[0], tool_input: c[1], cwd: a.dir }))));";
		const r = spawnSync(process.execPath, ['-e', script], { encoding: 'utf8', env: { ...process.env, KIT_CLAUDE_HOME: cfg, CLAUDE_CONFIG_DIR: cfg, KIT_TEST_ARGS: JSON.stringify({ hookDir, dir: repoDir, calls: CASES.map((c) => [c[1], c[2]]) }) } });
		assert.equal(r.status, 0, r.stderr);
		results[variant] = JSON.parse(r.stdout);
		assert.equal(results[variant].length, CASES.length, `${variant}: one answer per call`);
		CASES.forEach(([label, , , expected], i) => {
			const out = results[variant][i];
			if (expected === 'allow') {
				assert.equal(out, null, `${variant}: ${label} passes with no output, got ${JSON.stringify(out)}`);
				return;
			}
			const hso = out && out.hookSpecificOutput;
			assert.equal(hso && hso.permissionDecision, 'deny', `${variant}: ${label} is refused, got ${JSON.stringify(out)}`);
			const reason = hso.permissionDecisionReason;
			assert.match(reason, expected, `${variant}: ${label} says why`);
			assert.match(reason, /^[\x20-\x7e]+$/, `${variant}: ${label} refusal is ASCII`);
			assert.ok(Buffer.byteLength(reason) <= 128, `${variant}: ${label} refusal is ${Buffer.byteLength(reason)} bytes`);
		});
	}
	assert.deepEqual(results.fallback, results.table, 'the fallback table answers every canary as the real table does');
});

// why: guards rule:agent-role-table catches the agent-model hold flipped to enforce before its soak clears (NG #106), a would-refuse not logged in log mode, and a model-table.mjs that is there but broken letting a call through unchecked
test('U4 agent-model stays in log mode in holds.json, logs a conflicting model without refusing it, and refuses with a short ASCII hook error when the model table cannot load', () => {
	const holds = JSON.parse(fs.readFileSync(path.resolve('user/kit-hooks/holds.json'), 'utf8')).holds;
	assert.equal(holds.find((h) => h.id === 'agent-model').mode, 'log', 'agent-model stays in log until its soak clears');
	const repoDir = kitTemp.makeTemp('amodel-u4-log-repo-');
	assert.equal(spawnSync('git', ['init', '-q', '-b', 'main', repoDir], { encoding: 'utf8' }).status, 0);
	const cfg = kitTemp.makeTemp('amodel-u4-log-cfg-');
	fs.mkdirSync(path.join(cfg, 'agents'));
	fs.writeFileSync(path.join(cfg, 'agents', 'writer.md'), '---\nname: writer\nmodel: claude-haiku-5-5\n---\nrole\n');
	const root = kitTemp.makeTemp('amodel-u4-log-kit-');
	const hookDir = path.join(root, 'kit-hooks');
	fs.mkdirSync(hookDir);
	for (const f of ['agent-model.cjs', 'hook-shadow-core.cjs', 'hold-mode.cjs', 'holds.json']) if (fs.existsSync(path.resolve('user/kit-hooks', f))) fs.copyFileSync(path.resolve('user/kit-hooks', f), path.join(hookDir, f));
	const script = "const path = require('node:path'); const a = JSON.parse(process.env.KIT_TEST_ARGS); const m = require(path.join(a.hookDir, 'agent-model.cjs')); process.stdout.write(JSON.stringify(a.calls.map((c) => m.check({ tool_name: 'Agent', tool_input: c, cwd: a.dir }))));";
	const run = (calls) => {
		const r = spawnSync(process.execPath, ['-e', script], { encoding: 'utf8', env: { ...process.env, KIT_CLAUDE_HOME: cfg, CLAUDE_CONFIG_DIR: cfg, KIT_TEST_ARGS: JSON.stringify({ hookDir, dir: repoDir, calls }) } });
		assert.equal(r.status, 0, r.stderr);
		return JSON.parse(r.stdout);
	};
	const conflict = { subagent_type: 'writer', isolation: 'worktree', model: 'claude-haiku-5-5', target: { model: 'claude-opus-5-5' } };
	assert.deepEqual(run([conflict]), [null], 'log mode lets a conflicting call run');
	const logPath = path.join(repoDir, '.git', 'kit-agent-model.log');
	assert.equal(fs.existsSync(logPath), true, 'log mode writes kit-agent-model.log');
	const rows = fs.readFileSync(logPath, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
	assert.ok(rows.length >= 1, 'a row for the would-refuse');
	assert.equal(rows[0].mode, 'log');
	assert.match(rows[0].why, /conflicting model fields/);
	assert.match(JSON.stringify(rows[0]), /^[\x20-\x7e]+$/, 'the row is ASCII');
	// A table that is there but broken: the call is refused with a short ASCII hook error, never passed unchecked.
	fs.mkdirSync(path.join(root, 'kit-tools'));
	fs.writeFileSync(path.join(root, 'kit-tools', 'model-table.mjs'), 'export const = ;\n');
	const broken = run([{ subagent_type: 'writer', isolation: 'worktree', model: 'claude-haiku-5-5' }])[0];
	assert.equal(broken && broken.hookSpecificOutput && broken.hookSpecificOutput.permissionDecision, 'deny', `a broken model table refuses: ${JSON.stringify(broken)}`);
	const reason = broken.hookSpecificOutput.permissionDecisionReason;
	assert.match(reason, /^hook error: lead review.*model-table\.mjs/);
	assert.match(reason, /^[\x20-\x7e]+$/, 'the hook error is ASCII');
	assert.ok(Buffer.byteLength(reason) <= 128, `the hook error is ${Buffer.byteLength(reason)} bytes`);
});

// why: guards rule:agent-role-table catches an unranked model id (a -latest or :thinking spelling of a tier-4 model, a preview or numbered build) passing when the role has no file or no model line, a malformed (array or object) model slot skipped as if empty, an effort outside the runtime slot hiding a higher seat from the cap, and a grok-4.7 or gemini-4-hydrogen role file locking out its own model (R3-F1..F4); and a real guard.cjs run that prints bytes on an allow or a deny over 128 bytes or not ASCII (R4-F6)
test('U4 agent-model fails closed on unranked ids and malformed model slots, caps at the highest effort, seats a role file by its catalog rank, and the real hook prints 0 B on allow and at most 128 B ASCII on deny', () => {
	const repoDir = kitTemp.makeTemp('amodel-r3-repo-');
	assert.equal(spawnSync('git', ['init', '-q', '-b', 'main', repoDir], { encoding: 'utf8' }).status, 0);
	const cfg = kitTemp.makeTemp('amodel-r3-cfg-');
	fs.mkdirSync(path.join(cfg, 'agents'));
	const ROLES = { writer: 'claude-haiku-5-5', builder: 'claude-haiku-5-5', plain: null, grokrole: 'grok-4.7', hydrogenrole: 'gemini-4-hydrogen' };
	for (const [name, model] of Object.entries(ROLES)) fs.writeFileSync(path.join(cfg, 'agents', `${name}.md`), `---\nname: ${name}\n${model ? `model: ${model}\n` : ''}---\nrole\n`);
	const as = (role, input = {}) => ({ subagent_type: role, isolation: 'worktree', ...input });
	const UNRANKED = ['claude-fable-5-2-latest', 'anthropic/claude-fable-5.2:thinking', 'gemini-pro-orchestrator-preview', 'gemini-4-carbon-001'];
	const CASES = [
		...UNRANKED.flatMap((id) => ['norolefile', 'plain', 'writer'].map((role) => [`R3-F1 ${role} on ${id}`, 'Agent', as(role, { model: id }), /unranked model|own model family/])),
		['R3-F1 control: a ranked model on a role with no file', 'Agent', as('norolefile', { model: 'claude-haiku-5-5' }), 'allow'],
		['R3-F1 control: a ranked model on a role with no model line', 'Agent', as('plain', { model: 'gpt-5.4' }), 'allow'],
		['R3-F2 builder on grok-4.7 with xhigh on direct Agent call', 'Agent', as('builder', { model: 'grok-4.7', effort: 'xhigh' }), /over the role cap/],
		['R3-F2 builder on grok-4.7 with xhigh in target.options', 'mcp__t3-code__delegate_task', as('builder', { mode: 'wait', model: 'grok-4.7', target: { options: { effort: 'xhigh' } } }), /over the role cap/],
		['R3-F3 array model', 'Agent', as('writer', { model: ['claude-opus-5-5'] }), /malformed model/],
		['R3-F3 object model', 'Agent', as('norolefile', { model: { id: 'claude-fable-5-2' } }), /malformed model/],
		['R3-F3 array in target.model', 'Agent', as('plain', { target: { model: ['claude-fable-5-2'] } }), /malformed model/],
		['R3-F3 object in modelSelection.model beside a real model', 'Agent', as('writer', { model: 'claude-haiku-5-5', modelSelection: { model: {} } }), /malformed model/],
		['R3-F3 number model', 'Agent', as('writer', { Model: 5 }), /malformed model/],
		['R3-F3 control: null and undefined slots', 'Agent', as('writer', { model: null, Model: undefined, target: { model: 'claude-haiku-5-5' } }), 'allow'],
		['R3-F4 grok-4.7 role file runs grok-4.7 at xhigh', 'Agent', as('grokrole', { model: 'grok-4.7', effort: 'xhigh' }), 'allow'],
		['R3-F4 gemini-4-hydrogen role file runs hydrogen at medium', 'Agent', as('hydrogenrole', { model: 'gemini-4-hydrogen', effort: 'medium' }), 'allow'],
		['R3-F4 grok-4.7 role file still refuses a worker grok-4.7 with no effort', 'Agent', as('grokrole', { model: 'grok-4.7' }), /below the role floor/],
	];
	const root = kitTemp.makeTemp('amodel-r3-kit-');
	const results = {};
	for (const variant of ['table', 'fallback']) {
		const hookDir = path.join(root, variant, 'kit-hooks');
		fs.mkdirSync(hookDir, { recursive: true });
		fs.copyFileSync(path.resolve('user/kit-hooks/agent-model.cjs'), path.join(hookDir, 'agent-model.cjs'));
		if (fs.existsSync(path.resolve('user/kit-hooks/hook-shadow-core.cjs'))) fs.copyFileSync(path.resolve('user/kit-hooks/hook-shadow-core.cjs'), path.join(hookDir, 'hook-shadow-core.cjs'));
		fs.writeFileSync(path.join(hookDir, 'hold-mode.cjs'), "'use strict';\nmodule.exports = { mode(id) { return id === 'effort-policy' ? 'log' : 'enforce'; } };\n");
		if (variant === 'table') {
			fs.mkdirSync(path.join(root, variant, 'kit-tools'));
			fs.copyFileSync(path.resolve('user/kit-tools/model-table.mjs'), path.join(root, variant, 'kit-tools', 'model-table.mjs'));
		}
		const script = "const path = require('node:path'); const a = JSON.parse(process.env.KIT_TEST_ARGS); const m = require(path.join(a.hookDir, 'agent-model.cjs')); process.stdout.write(JSON.stringify(a.calls.map((c) => m.check({ tool_name: c[0], tool_input: c[1], cwd: a.dir }))));";
		const r = spawnSync(process.execPath, ['-e', script], { encoding: 'utf8', env: { ...process.env, KIT_CLAUDE_HOME: cfg, CLAUDE_CONFIG_DIR: cfg, KIT_TEST_ARGS: JSON.stringify({ hookDir, dir: repoDir, calls: CASES.map((c) => [c[1], c[2]]) }) } });
		assert.equal(r.status, 0, r.stderr);
		results[variant] = JSON.parse(r.stdout);
		CASES.forEach(([label, , , expected], i) => {
			const out = results[variant][i];
			if (expected === 'allow') {
				assert.equal(out, null, `${variant}: ${label} passes with no output, got ${JSON.stringify(out)}`);
				return;
			}
			const hso = out && out.hookSpecificOutput;
			assert.equal(hso && hso.permissionDecision, 'deny', `${variant}: ${label} is refused, got ${JSON.stringify(out)}`);
			assert.match(hso.permissionDecisionReason, expected, `${variant}: ${label} says why`);
			assert.match(hso.permissionDecisionReason, /^[\x20-\x7e]+$/, `${variant}: ${label} refusal is ASCII`);
			assert.ok(Buffer.byteLength(hso.permissionDecisionReason) <= 128, `${variant}: ${label} refusal is ${Buffer.byteLength(hso.permissionDecisionReason)} bytes`);
		});
	}
	assert.deepEqual(results.fallback, results.table, 'the fallback answers every R3 case as the real table does');
	// The real hook process: guard.cjs runs agent-model.cjs and prints its answer to stdout.
	const dir = kitTemp.makeTemp('amodel-r3-guard-');
	for (const f of GUARDS) fs.copyFileSync(path.join(SRC, f), path.join(dir, f));
	assert.equal(spawnSync('git', ['init', '-q', '-b', 'main', dir], { encoding: 'utf8' }).status, 0);
	const live = kitTemp.makeTemp('amodel-r3-live-cfg-');
	fs.mkdirSync(path.join(live, 'kit-hooks'));
	fs.cpSync(path.join(cfg, 'agents'), path.join(live, 'agents'), { recursive: true });
	for (const f of ['call-cap.cjs', 'canary.cjs', 'sweep-guard.cjs', 'prices.cjs', 'safe-spawn.cjs', 'hook-shadow-core.cjs', 'record-counts.cjs', 'hook-error.cjs', 'hold-mode.cjs', 'agent-model.cjs']) {
		if (fs.existsSync(path.resolve('user/kit-hooks', f))) fs.copyFileSync(path.resolve('user/kit-hooks', f), path.join(live, 'kit-hooks', f));
	}
	const stamps = {};
	for (const f of fs.readdirSync(path.join(live, 'kit-hooks'))) stamps[`kit-hooks/${f}`] = require('node:crypto').createHash('sha256').update(fs.readFileSync(path.join(live, 'kit-hooks', f))).digest('hex');
	fs.writeFileSync(path.join(live, 'kit-install.json'), JSON.stringify({ files: stamps }));
	const spawnOnce = (input) => spawnSync(process.execPath, [path.join(dir, 'guard.cjs')], { input: JSON.stringify({ hook_event_name: 'PreToolUse', tool_name: 'Agent', tool_input: input, cwd: dir }), encoding: 'utf8', env: { ...process.env, CLAUDE_CONFIG_DIR: live, KIT_CLAUDE_HOME: live } });
	const allowed = spawnOnce(as('writer', { model: 'claude-haiku-5-5' }));
	assert.equal(allowed.status, 0, allowed.stderr);
	assert.equal(Buffer.byteLength(allowed.stdout), 0, `an allowed spawn prints 0 B, got ${JSON.stringify(allowed.stdout)}`);
	for (const input of [as('norolefile', { model: 'claude-fable-5-2-latest' }), as('writer', { model: ['claude-opus-5-5'] }), as('writer', { model: `${String.fromCharCode(0xe9).repeat(200)}-latest` })]) {
		const denied = spawnOnce(input);
		assert.equal(denied.status, 0, denied.stderr);
		const reason = JSON.parse(denied.stdout).hookSpecificOutput.permissionDecisionReason;
		assert.match(reason, /^[\x20-\x7e]+$/, 'the real hook refusal is ASCII');
		assert.ok(Buffer.byteLength(reason) <= 128, `the real hook refusal is ${Buffer.byteLength(reason)} bytes`);
	}
});

// why: guards rule:agent-role-table (Effort Default = Medium NG #127 in agent-model.cjs and holds.json)
test('U3 effort-policy in agent-model.cjs and holds.json', async (t) => {
	const holdsTop = JSON.parse(fs.readFileSync(path.resolve('user/kit-hooks/holds.json'), 'utf8')).holds;
	assert.deepEqual(holdsTop.find((h) => h.id === 'effort-policy'), { id: 'effort-policy', hook: 'agent-model.cjs', mode: 'enforce', tier: 'high' }, 'holds.json carries effort-policy in enforce mode');
	for (const f of ['tool-helpers.cjs', 'safe-read.mjs']) assert.equal(fs.existsSync(path.resolve('user/kit-tools', f)), true, `missing ${f}`);
function u3EffortRig({ realHolds = false, mode = 'enforce' } = {}) {
	const repoDir = kitTemp.makeTemp('u3-effort-repo-');
	const g = (...a) => spawnSync('git', ['-C', repoDir, '-c', 'user.name=t', '-c', 'user.email=t@t', ...a], { encoding: 'utf8' });
	assert.equal(g('init', '-q', '-b', 'main').status, 0);
	fs.writeFileSync(path.join(repoDir, 'a.txt'), 'a\n');
	g('add', '-A');
	assert.equal(g('commit', '-qm', 'base').status, 0);
	const head = g('rev-parse', 'HEAD').stdout.trim();
	const cfg = kitTemp.makeTemp('u3-effort-cfg-');
	fs.mkdirSync(path.join(cfg, 'agents'));
	const ROLES = { builder: ['claude-haiku-5-5', 'medium'], reviewer: ['claude-sonnet-5-5', 'high'], scanner: ['claude-haiku-5-5', 'low'] };
	for (const [name, [model, effort]] of Object.entries(ROLES)) fs.writeFileSync(path.join(cfg, 'agents', `${name}.md`), `---\nname: ${name}\nmodel: ${model}\neffort: ${effort}\n---\nrole\n`);
	const root = kitTemp.makeTemp('u3-effort-kit-');
	const hookDir = path.join(root, 'kit-hooks');
	fs.mkdirSync(hookDir);
	fs.copyFileSync(path.resolve('user/kit-hooks/agent-model.cjs'), path.join(hookDir, 'agent-model.cjs'));
	if (fs.existsSync(path.resolve('user/kit-hooks/hook-shadow-core.cjs'))) fs.copyFileSync(path.resolve('user/kit-hooks/hook-shadow-core.cjs'), path.join(hookDir, 'hook-shadow-core.cjs'));
	if (realHolds) for (const f of ['hold-mode.cjs', 'holds.json']) fs.copyFileSync(path.resolve('user/kit-hooks', f), path.join(hookDir, f));
	else fs.writeFileSync(path.join(hookDir, 'hold-mode.cjs'), `'use strict';\nmodule.exports = { mode() { return ${JSON.stringify(mode)}; } };\n`);
	fs.mkdirSync(path.join(root, 'kit-tools'));
	for (const f of ['model-table.mjs', 'contracts.mjs', 'tool-helpers.cjs', 'safe-read.mjs', 'secret-patterns.mjs']) {
		assert.equal(fs.existsSync(path.resolve('user/kit-tools', f)), true, `missing ${f}`);
		fs.copyFileSync(path.resolve('user/kit-tools', f), path.join(root, 'kit-tools', f));
	}
	const script = "const path = require('node:path'); const a = JSON.parse(process.env.KIT_TEST_ARGS); const m = require(path.join(a.hookDir, 'agent-model.cjs')); process.stdout.write(JSON.stringify(a.calls.map((c) => m.check({ tool_name: 'Agent', tool_input: c, cwd: a.dir }))));";
	const run = (calls) => {
		const r = spawnSync(process.execPath, ['-e', script], { encoding: 'utf8', env: { ...process.env, KIT_CLAUDE_HOME: cfg, CLAUDE_CONFIG_DIR: cfg, KIT_TEST_ARGS: JSON.stringify({ hookDir, dir: repoDir, calls }) } });
		assert.equal(r.status, 0, r.stderr);
		return JSON.parse(r.stdout);
	};
	const log = path.join(repoDir, '.git', 'kit-effort-escalations.jsonl');
	const row = (i, over = {}) => JSON.stringify({ at: '2026-12-12T00:00:00.000Z', headSha: head, role: 'builder', effort: 'medium', failureClass: 'check-round-fail', runId: `run-${i}`, ...over });
	const spawn = (role, model, input = {}) => ({ subagent_type: role, isolation: 'worktree', model, prompt: `Role: ${role}\nDo the task.`, ...input });
	return { repoDir, head, cfg, run, log, row, spawn };
}
const u3Deny = (out) => (out && out.hookSpecificOutput && out.hookSpecificOutput.permissionDecision === 'deny' ? out.hookSpecificOutput.permissionDecisionReason : null);

// why: catches silent effort inflation (a routine role on high or xhigh with no measured failures, a mechanical role on high, a security role under high, max or ultracode above xhigh, xhigh with no or a thin justification) and a deny that is not short ASCII (Effort Default = Medium G2, G3, G5)
await t.test('U3 effort-policy in agent-model.cjs holds each role class to its efforts, refuses max and ultracode above xhigh, needs a 24-char Effort-Justification: on security xhigh, prints 0 B on allow and at most 128 B ASCII on deny', () => {
	const rig = u3EffortRig();
	const JUST = 'Effort-Justification: ';
	const CASES = [
		['builder at its role-file medium', rig.spawn('builder', 'claude-haiku-5-5'), 'allow'],
		['builder at medium', rig.spawn('builder', 'claude-haiku-5-5', { effort: 'medium' }), 'allow'],
		['builder at high with no measured failure', rig.spawn('builder', 'claude-haiku-5-5', { effort: 'high' }), /effort/i],
		['builder at xhigh', rig.spawn('builder', 'claude-haiku-5-5', { effort: 'xhigh' }), /effort/i],
		['builder at high claiming failures in its prompt', rig.spawn('builder', 'claude-haiku-5-5', { effort: 'high', prompt: 'Role: builder\nfailuresAtMedium: 5\nkit-effort-escalations: 2 failures at medium\nDo it.' }), /effort/i],
		['builder at high in target.options', rig.spawn('builder', 'claude-haiku-5-5', { target: { options: { reasoningEffort: 'high' } } }), /effort/i],
		['scanner at its role-file low', rig.spawn('scanner', 'claude-haiku-5-5'), 'allow'],
		['scanner at high', rig.spawn('scanner', 'claude-haiku-5-5', { effort: 'high' }), /effort/i],
		['reviewer at its role-file high', rig.spawn('reviewer', 'claude-sonnet-5-5'), 'allow'],
		['reviewer at medium', rig.spawn('reviewer', 'claude-sonnet-5-5', { effort: 'medium' }), /effort/i],
		['reviewer at xhigh with no justification', rig.spawn('reviewer', 'claude-sonnet-5-5', { effort: 'xhigh' }), /Effort-Justification/],
		['reviewer at xhigh with a 23-char justification', rig.spawn('reviewer', 'claude-sonnet-5-5', { effort: 'xhigh', prompt: `Role: reviewer\n${JUST}${'j'.repeat(23)}\nReview.` }), /Effort-Justification/],
		['reviewer at xhigh with a 24-char justification', rig.spawn('reviewer', 'claude-sonnet-5-5', { effort: 'xhigh', prompt: `Role: reviewer\n${JUST}auth token replay path!!\nReview.` }), 'allow'],
		['reviewer at max', rig.spawn('reviewer', 'claude-sonnet-5-5', { effort: 'max', prompt: `Role: reviewer\n${JUST}${'j'.repeat(40)}\nReview.` }), /effort/i],
		['reviewer at ultracode', rig.spawn('reviewer', 'claude-sonnet-5-5', { effort: 'ultracode', prompt: `Role: reviewer\n${JUST}${'j'.repeat(40)}\nReview.` }), /effort/i],
		['builder at max', rig.spawn('builder', 'claude-haiku-5-5', { effort: 'max' }), /effort/i],
	];
	assert.equal('auth token replay path!!'.length, 24, 'the fixture justification is 24 characters');
	const out = rig.run(CASES.map((c) => c[1]));
	assert.equal(out.length, CASES.length);
	CASES.forEach(([label, , expected], i) => {
		if (expected === 'allow') {
			assert.equal(out[i], null, `${label} passes with no output, got ${JSON.stringify(out[i])}`);
			return;
		}
		const reason = u3Deny(out[i]);
		assert.ok(reason, `${label} is refused, got ${JSON.stringify(out[i])}`);
		assert.match(reason, expected, `${label} says why`);
		assert.match(reason, /^[\x20-\x7e]+$/, `${label} refusal is ASCII`);
		assert.ok(Buffer.byteLength(reason) <= 128, `${label} refusal is ${Buffer.byteLength(reason)} bytes`);
	});
});

// why: catches an escalation counted from prompt text, from rows over 512 B or not ASCII, or from one failure, and a log that is a link or a folder read as no log instead of a hook fault (Effort Default = Medium G4, NG #127)
await t.test('U3 effort-policy unlocks medium -> high for a routine role only after 2 hook-written failure rows in <git-common>/kit-effort-escalations.jsonl, skips bad rows, and fails closed on a non-file log', () => {
	const rig = u3EffortRig();
	const high = rig.spawn('builder', 'claude-haiku-5-5', { effort: 'high' });
	const xhigh = rig.spawn('builder', 'claude-haiku-5-5', { effort: 'xhigh' });
	assert.ok(u3Deny(rig.run([high])[0]), 'no log: high is refused');
	fs.writeFileSync(rig.log, `${rig.row(1)}\n`);
	assert.ok(u3Deny(rig.run([high])[0]), 'one failure: high is still refused');
	const wide = rig.row(2, { failureClass: 'x'.repeat(600) });
	const accented = rig.row(3, { failureClass: `red-ci-${String.fromCharCode(0xe9)}` });
	const other = rig.row(4, { role: 'reviewer' });
	const atHigh = rig.row(5, { effort: 'high' });
	fs.writeFileSync(rig.log, [rig.row(1), wide, accented, other, atHigh, 'not json'].join('\n') + '\n');
	assert.ok(u3Deny(rig.run([high])[0]), 'one valid row beside a 600 B row, a non-ASCII row, another role, a high-effort row and junk: high is still refused');
	fs.writeFileSync(rig.log, `${rig.row(1)}\n${rig.row(2)}\n`);
	const [unlocked, stillX] = rig.run([high, xhigh]);
	assert.equal(unlocked, null, `two measured failures at medium unlock high, got ${JSON.stringify(unlocked)}`);
	assert.ok(u3Deny(stillX), 'the unlock reaches high only, never xhigh');
	const reviewer = rig.run([rig.spawn('reviewer', 'claude-sonnet-5-5', { effort: 'xhigh' })])[0];
	assert.ok(u3Deny(reviewer), 'builder failures never unlock a security xhigh without its justification');
	// A folder where the log should be: a hook fault, refused with a short ASCII hook error.
	fs.rmSync(rig.log);
	fs.mkdirSync(rig.log);
	const folder = u3Deny(rig.run([high])[0]);
	assert.ok(folder, 'a folder at the log path refuses');
	assert.match(folder, /hook error|hookFault|not a plain file/i);
	assert.match(folder, /^[\x20-\x7e]+$/);
	assert.ok(Buffer.byteLength(folder) <= 128);
	fs.rmSync(rig.log, { recursive: true });
	const real = path.join(rig.repoDir, 'rows.jsonl');
	fs.writeFileSync(real, `${rig.row(1)}\n${rig.row(2)}\n`);
	let linked = true;
	try { fs.symlinkSync(real, rig.log); } catch { linked = false; }
	if (linked) {
		const viaLink = u3Deny(rig.run([high])[0]);
		assert.ok(viaLink, 'a linked log never unlocks high: it is a hook fault');
		assert.match(viaLink, /hook error|hookFault|not a plain file|link/i);
	}
	assert.equal(rig.run([rig.spawn('builder', 'claude-haiku-5-5', { effort: 'medium' })])[0], null, 'a medium spawn never reads the log, so a bad log does not block it');
});

// why: catches effort-policy graduated to enforce (SHADOW-EFFORT v2.7.2), agent-model kept in log, and log mode logging an over-effort spawn without refusing it
await t.test('U3 holds.json carries effort-policy in enforce mode on agent-model.cjs, keeps agent-model in log, and log mode logs an over-effort spawn without refusing it', () => {
	const holds = JSON.parse(fs.readFileSync(path.resolve('user/kit-hooks/holds.json'), 'utf8')).holds;
	assert.deepEqual(holds.find((h) => h.id === 'effort-policy'), { id: 'effort-policy', hook: 'agent-model.cjs', mode: 'enforce', tier: 'high' }, 'holds.json has the effort-policy hold');
	assert.equal(holds.find((h) => h.id === 'agent-model').mode, 'log', 'agent-model stays in log until its soak clears');
	assert.equal(holds.filter((h) => h.id === 'effort-policy').length, 1, 'one effort-policy hold');
	const rig = u3EffortRig({ mode: 'log' });
	const out = rig.run([rig.spawn('builder', 'claude-haiku-5-5', { effort: 'high' })]);
	assert.deepEqual(out, [null], 'log mode lets an over-effort spawn run');
	const logPath = path.join(rig.repoDir, '.git', 'kit-agent-model.log');
	assert.ok(fs.existsSync(logPath), 'log mode writes kit-agent-model.log');
	const rows = fs.readFileSync(logPath, 'utf8').trim().split('\n').filter(Boolean);
	assert.ok(rows.some((l) => /effort/i.test(l)), `a would-refuse row names the effort: ${rows.join(' | ')}`);
	for (const l of rows) assert.match(l, /^[\x20-\x7e]+$/, 'each row is ASCII');
});
});

// why: catches prices.cjs failing to normalize effort/host/worker suffixes across 18 model IDs (causing 3.49x cost inflation) or weakening MAX_PRICE for unknown models (#47)
// why: guards rule:kit-standards (model price normalization)
test('prices.cjs normalizes 18 model IDs to canonical rows without weakening MAX_PRICE for unknown models', () => {
	const { price, dollars, MAX_PRICE, PRICE } = require('../user/kit-hooks/prices.cjs');
	const CASES = [
		['claude-opus-5-5-high', 'opus-5-5'],
		['claude-opus-5-5-xhigh', 'opus-5-5'],
		['claude-sonnet-5-5-high', 'sonnet-5-5'],
		['claude-sonnet-5-5-medium', 'sonnet-5-5'],
		['claude-haiku-5-5-low', 'haiku-5-5'],
		['claude-haiku-5-5-medium', 'haiku-5-5'],
		['anthropic/claude-sonnet-5-5-high', 'sonnet-5-5'],
		['claude-sonnet-5-5[1m]-high', 'sonnet-5-5'],
		['claude-opus-5-5-20261001-xhigh', 'opus-5-5'],
		['grok-4.7-build', 'grok-4.7'],
		['grok-4.7-high', 'grok-4.7'],
		['grok-4.7-xhigh', 'grok-4.7'],
		['gemini-4-neon-high', 'gemini-4-neon'],
		['gemini-4-argon-xhigh', 'gemini-4-argon'],
		['gemini-4-hydrogen-medium', 'gemini-4-hydrogen'],
		['gemini-flash-worker', 'gemini-3.8-flash'],
		['gemini-flash-worker-agy', 'gemini-3.8-flash'],
		['gpt-5.4-high', 'gpt-5.4'],
	];
	assert.equal(CASES.length, 18);

	for (const [raw, expectedKey] of CASES) {
		const p = price(raw);
		assert.equal(p.known, true, `${raw} must normalize as known (got key=${p.key})`);
		assert.equal(p.key, expectedKey, `${raw} -> expected ${expectedKey}, got ${p.key}`);
		const [inp, out, cw, cr, cw1h] = PRICE[expectedKey];
		assert.deepEqual([p.input, p.output, p.cacheWrite, p.cacheRead, p.cacheWrite1h], [inp, out, cw, cr, cw1h], `rates for ${raw}`);
	}

	// Inflation check: 1M input + 1M output on claude-sonnet-5-5-high is $12, not MAX_PRICE $48.
	const sonHigh = dollars({ input_tokens: 1e6, output_tokens: 1e6 }, 'claude-sonnet-5-5-high');
	assert.equal(sonHigh, 12, `expected $12 for sonnet-5-5-high, got $${sonHigh}`);

	// Unknown models stay unknown and priced at MAX_PRICE (no substring matching).
	for (const unk of ['claude-mystery-9', 'unknown-model-high', 'grok-99-build', 'claude-opus-5-5-haiku-5-5', '']) {
		const p = price(unk);
		assert.equal(p.known, false, `${unk} must remain unknown`);
		assert.deepEqual([p.input, p.output, p.cacheWrite, p.cacheRead, p.cacheWrite1h], MAX_PRICE, `${unk} must use MAX_PRICE`);
	}
});

// why: catches plugin-launch missing nested budgets or silent observe / opt-in 1-shot >=80% elapsed signal + rollback latch, or edit-fence missing tester->src / lane-role-epoch WT binding
test('plugin-launch adopts nested budgets and 2-stage 80% elapsed signal, and edit-fence enforces lane/role/epoch WT bind and tester->src block', () => {
	const pl = require('../user/kit-tools/plugin-launch.cjs');
	assert.equal(typeof pl.budgetsFor, 'function', 'plugin-launch.cjs must export budgetsFor');
	assert.equal(typeof pl.hasInversion, 'function', 'plugin-launch.cjs must export hasInversion');
	assert.equal(typeof pl.evaluateElapsedSignal, 'function', 'plugin-launch.cjs must export evaluateElapsedSignal');
	assert.equal(typeof pl.readHarnessSignalsRollback, 'function', 'plugin-launch.cjs must export readHarnessSignalsRollback');

	// 1. Nested hook budgets in plugin-launch.cjs.
	const b10 = pl.budgetsFor(10000);
	assert.equal(pl.hasInversion(b10), false);
	assert.equal(b10.totalMs, 8500);
	assert.ok(b10.try1.roleHookMs < b10.try1.outerMs && b10.try1.promptHookMs < b10.try1.outerMs);
	const b4 = pl.budgetsFor(4000);
	assert.equal(pl.hasInversion(b4), false);
	assert.ok(b4.hostMarginMs > 0 && b4.totalMs < 4000);

	// 2. Elapsed signal: default silent observe emits null for 20 runs even at >=80% elapsed.
	const sigDir = kitTemp.makeTemp('pl-sig-');
	const common = kitTemp.makeTemp('pl-common-');
	const startMs = 1_750_000_000_000;
	const env85 = { KIT_WORKER_START_MS: String(startMs), KIT_WORKER_TIMEOUT_MIN: '10' };
	const now85 = startMs + 8.5 * 60 * 1000; // 85% elapsed
	for (let i = 0; i < 20; i += 1) {
		const obs = pl.evaluateElapsedSignal({ session_id: `s-obs-${i}` }, { env: env85, nowMs: now85, stateDir: sigDir, commonDir: common });
		assert.equal(obs.emit, null, `silent observe run ${i} must emit NO 80% advisory yet`);
		assert.equal(obs.phase, 1);
		assert.equal(obs.wouldWarn, true);
	}

	// Opt-in advisory emits 1-shot cache-safe additionalContext on first crossing, then null on second.
	const p2First = pl.evaluateElapsedSignal({ session_id: 's-p2-1' }, { env: { ...env85, KIT_HARNESS_SIGNALS_PHASE: '2' }, nowMs: now85, stateDir: sigDir, commonDir: common });
	assert.ok(p2First.emit && typeof p2First.emit === 'string' && p2First.emit.length <= 160, `opt-in advisory must emit 1-shot warn: ${JSON.stringify(p2First)}`);
	assert.match(p2First.emit, /80%|85%|timeout|elapsed/i);
	const p2Second = pl.evaluateElapsedSignal({ session_id: 's-p2-1' }, { env: { ...env85, KIT_HARNESS_SIGNALS_PHASE: '2' }, nowMs: now85 + 1000, stateDir: sigDir, commonDir: common });
	assert.equal(p2Second.emit, null, 'opt-in 1-shot dedup must suppress second emission');

	// Rollback latch disables opt-in advisory.
	fs.writeFileSync(path.join(common, 'harness-signals-rollback.json'), JSON.stringify({ active: true, reason: 'off', at: new Date().toISOString() }) + '\n');
	assert.equal(pl.readHarnessSignalsRollback(common).active, true);
	const rb = pl.evaluateElapsedSignal({ session_id: 's-p2-rb' }, { env: { ...env85, KIT_HARNESS_SIGNALS_PHASE: '2' }, nowMs: now85, stateDir: sigDir, commonDir: common });
	assert.equal(rb.emit, null, 'active harness-signals-rollback.json must disable Phase 2');

	// 3. edit-fence.cjs lane/role + epoch WT bind and tester->src block.
	const repo = kitTemp.makeTemp('fence-lane-');
	const g = (...a) => spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...a], { cwd: repo, encoding: 'utf8' });
	assert.equal(g('init', '-q', '-b', 'main').status, 0);
	const commonDir = g('rev-parse', '--path-format=absolute', '--git-common-dir').stdout.trim();
	const listFile = g('rev-parse', '--path-format=absolute', '--git-path', 'kit-unit-files.txt').stdout.trim();
	fs.mkdirSync(path.join(repo, 'src'), { recursive: true });
	fs.mkdirSync(path.join(repo, 'tests'), { recursive: true });
	fs.writeFileSync(path.join(repo, 'src', 'a.js'), 'export const a = 1;\n');
	fs.writeFileSync(path.join(repo, 'tests', 'a.test.mjs'), '// why: catches a\ntest("a", () => {});\n');
	fs.writeFileSync(path.join(commonDir, 'kit-lane-state.json'), JSON.stringify({ epoch: 5, lanes: { L1: { lane: 'L1', role: 'tester', worktree: repo, epoch: 5, status: 'active' } }, locks: {}, receipts: {}, flushHistory: [] }) + '\n');
	fs.writeFileSync(listFile, `# lane L1\n# role tester\n# epoch 5\n# worktree ${repo}\nsrc/a.js\ntests/a.test.mjs\n`);

	const runFence = (payload) => spawnSync(process.execPath, [path.resolve('user/kit-hooks/edit-fence.cjs')], { input: JSON.stringify(payload), encoding: 'utf8' });

	// Tester editing a source file is blocked even if listed.
	const tSrc = runFence({ cwd: repo, agent_type: 'tester', tool_name: 'Write', tool_input: { file_path: path.join(repo, 'src', 'a.js'), content: 'x\n' } });
	assert.equal(tSrc.status, 2, `tester->src write must exit 2: ${tSrc.stderr}`);
	assert.match(tSrc.stderr, /tester|source/i);

	// Role mismatch (builder operating on tester-bound list) is blocked.
	const roleMis = runFence({ cwd: repo, agent_type: 'builder', tool_name: 'Write', tool_input: { file_path: path.join(repo, 'src', 'a.js'), content: 'x\n' } });
	assert.equal(roleMis.status, 2, `role mismatch must exit 2: ${roleMis.stderr}`);

	// Matching tester on test file with matching epoch passes.
	const ok = runFence({ cwd: repo, agent_type: 'tester', tool_name: 'Write', tool_input: { file_path: path.join(repo, 'tests', 'a.test.mjs'), content: '// why: catches a\ntest("a", () => {});\n' } });
	assert.equal(ok.status, 0, `matching lane/role/epoch test write must pass: ${ok.stderr}`);

	// Stale epoch on disk blocks further writes.
	fs.writeFileSync(path.join(commonDir, 'kit-lane-state.json'), JSON.stringify({ epoch: 6, lanes: { L1: { lane: 'L1', role: 'tester', worktree: repo, epoch: 6, status: 'active' } }, locks: {}, receipts: {}, flushHistory: [] }) + '\n');
	const stale = runFence({ cwd: repo, agent_type: 'tester', tool_name: 'Write', tool_input: { file_path: path.join(repo, 'tests', 'a.test.mjs'), content: '// why: catches a\ntest("a", () => {});\n' } });
	assert.equal(stale.status, 2, `stale epoch must block edit-fence: ${stale.stderr}`);
	assert.match(stale.stderr, /epoch/i);
});
