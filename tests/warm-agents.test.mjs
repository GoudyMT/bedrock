// K364 (patch 1.51.1, U18): warm agents and a logged context reset. agent-model.cjs (reached for Agent, Task and SendMessage
// through guard.cjs) holds a fresh tester or builder spawn while an open agent of the same lane and table role is under
// WARM_LIMIT (150000 tokens), and holds a SendMessage to an agent over it. user/kit-tools/warm.mjs reads context size the
// way call-cap.cjs does and logs each reset. Fixtures are fake transcripts: <session>.jsonl beside
// <session>/subagents/agent-<id>.jsonl; the hook input carries transcript_path. Each test runs the real files in a child
// process against temp folders.
import { test } from './harness.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { createRequire } from 'node:module';
import { spawnSync } from 'node:child_process';
import kitTemp from '../project/.claude/kit-temp.cjs';

kitTemp.sessionRoot();
const require = createRequire(import.meta.url);
const HOOK_DIR = path.resolve('user/kit-hooks');
const WARM = path.resolve('user/kit-tools/warm.mjs');
const LIMIT = 110000;

function isolatedEnv(extra = {}) {
	const home = kitTemp.makeTemp('warm-home-');
	const config = path.join(home, '.claude');
	return { ...process.env, HOME: home, USERPROFILE: home, CLAUDE_CONFIG_DIR: config, KIT_CLAUDE_HOME: config, ...extra };
}

function git(cwd, args) {
	const r = spawnSync('git', args, { cwd, env: isolatedEnv(), encoding: 'utf8' });
	assert.equal(r.status, 0, `git ${args.join(' ')} failed: ${r.stderr}`);
	return r.stdout.trim();
}

function repo() {
	const dir = kitTemp.makeTemp('warm-repo-');
	git(dir, ['init', '-q', '-b', 'main']);
	fs.writeFileSync(git(dir, ['rev-parse', '--path-format=absolute', '--git-path', 'kit-unit-files.txt']), 'tests/warm-agents.test.mjs\n');
	return dir;
}
const openLog = (dir) => path.join(git(dir, ['rev-parse', '--path-format=absolute', '--git-common-dir']), 'kit-guard-open.log');
const readRows = (file) => (fs.existsSync(file) ? fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)) : []);

// A fake session: the transcript file and its subagents folder.
function session() {
	const root = kitTemp.makeTemp('warm-session-');
	const transcript = path.join(root, 'session.jsonl');
	fs.writeFileSync(transcript, '');
	const subagents = path.join(root, 'session', 'subagents');
	fs.mkdirSync(subagents, { recursive: true });
	return { transcript, subagents };
}

const usage = (input, cacheRead = 0, cacheCreate = 0, output = 0) => ({ input_tokens: input, cache_read_input_tokens: cacheRead, cache_creation_input_tokens: cacheCreate, output_tokens: output });
const user = (text) => JSON.stringify({ message: { role: 'user', content: text } });
const assistant = (id, u) => JSON.stringify({ message: { role: 'assistant', id, usage: u, content: [{ type: 'text', text: 'x' }] } });

// An agent's transcript: its brief, then one assistant call whose context is `tokens`.
// With calls (a list of context sizes) the transcript streams several calls, the last one setting the size.
function agent(s, id, { role, lane, tokens, calls }) {
	const brief = `${role ? `Role: ${role}\n` : ''}${lane ? `Lane: ${lane}\n` : ''}Do the unit.`;
	const sizes = calls || [tokens];
	const lines = [user(brief), ...sizes.map((t, i) => assistant(`m-${id}-${i}`, usage(t)))];
	fs.writeFileSync(path.join(s.subagents, `agent-${id}.jsonl`), `${lines.join('\n')}\n`);
}

// The real guard.cjs as Claude Code runs it: a copy of the project guards, a Claude folder holding agent-model.cjs with
// its hold files and warm.mjs (stamped as install user records them), and the call on stdin. Returns the hook output.
function guardRun(cwd, s, tool_name, tool_input) {
	const dir = kitTemp.makeTemp('warm-guard-');
	for (const f of ['guard.cjs', 'owner-proof.cjs', 'task-gate.cjs', 'guard-outward.cjs', 'guard-delete.cjs', 'guard-read.cjs', 'owner-yes.cjs']) fs.copyFileSync(path.resolve('project/.claude', f), path.join(dir, f));
	const cfg = kitTemp.makeTemp('warm-cfg-');
	fs.mkdirSync(path.join(cfg, 'kit-hooks'));
	for (const f of ['agent-model.cjs', 'hold-mode.cjs', 'holds.json', 'safe-spawn.cjs']) if (fs.existsSync(path.join(HOOK_DIR, f))) fs.copyFileSync(path.join(HOOK_DIR, f), path.join(cfg, 'kit-hooks', f));
	fs.mkdirSync(path.join(cfg, 'kit-tools'));
	if (fs.existsSync(WARM)) fs.copyFileSync(WARM, path.join(cfg, 'kit-tools', 'warm.mjs'));
	fs.copyFileSync(path.resolve('user/kit-tools/tool-helpers.cjs'), path.join(cfg, 'kit-tools', 'tool-helpers.cjs'));
	const files = {};
	for (const f of fs.readdirSync(path.join(cfg, 'kit-hooks'))) files[`kit-hooks/${f}`] = require('node:crypto').createHash('sha256').update(fs.readFileSync(path.join(cfg, 'kit-hooks', f))).digest('hex');
	fs.writeFileSync(path.join(cfg, 'kit-install.json'), JSON.stringify({ files }));
	const r = spawnSync(process.execPath, [path.join(dir, 'guard.cjs')], { input: JSON.stringify({ hook_event_name: 'PreToolUse', tool_name, tool_input, cwd, transcript_path: s.transcript }), encoding: 'utf8', env: { ...process.env, CLAUDE_CONFIG_DIR: cfg, KIT_CLAUDE_HOME: cfg, CLAUDE_PROJECT_DIR: dir } });
	assert.equal(r.status, 0, r.stderr);
	return r.stdout ? JSON.parse(r.stdout).hookSpecificOutput : {};
}

// Runs the real agent-model.cjs once per input in order; one decision per input, null when it lets the call through.
function checkInputs(cwd, s, inputs, hookDir = HOOK_DIR) {
	const script = "const a = JSON.parse(process.env.KIT_TEST_ARGS); const m = require(path.join(a.hookDir, 'agent-model.cjs')); process.stdout.write(JSON.stringify(a.inputs.map((i) => m.check({ ...i, cwd: a.cwd, transcript_path: a.transcript }))));";
	const args = JSON.stringify({ hookDir, inputs, cwd, transcript: s.transcript });
	const r = spawnSync(process.execPath, ['-e', `const path = require('node:path'); ${script}`], { env: isolatedEnv({ KIT_TEST_ARGS: args }), encoding: 'utf8' });
	assert.equal(r.status, 0, `agent-model.cjs check ran: ${r.stderr}`);
	return JSON.parse(r.stdout);
}

const spawn = (type, lane, extra = '') => ({ tool_name: 'Agent', tool_input: { subagent_type: type, prompt: `${extra}${lane ? `Lane: ${lane}\n` : ''}Write the tests.` } });
const message = (to) => ({ tool_name: 'SendMessage', tool_input: { to, message: 'next unit' } });
const denied = (d) => d && d.hookSpecificOutput && d.hookSpecificOutput.permissionDecision === 'deny';
const reason = (d) => (d && d.hookSpecificOutput && d.hookSpecificOutput.permissionDecisionReason) || '';

// why: catches a fresh tester spawn is held while a tester of that lane is open and under the limit (K364 S1)
// planted: {"file":"user/kit-hooks/holds.json","was":"{ \"id\": \"agent-model\", \"hook\": \"agent-model.cjs\", \"mode\": \"log\", \"tier\": \"high\" }","to":"{ \"id\": \"agent-model\", \"hook\": \"agent-model.cjs\", \"mode\": \"enforce\", \"tier\": \"high\" }"}
test('a fresh tester spawn is held while a tester of that lane is open and under the limit', () => {
	const s = session();
	agent(s, 'a1', { role: 'tester', lane: 'A', tokens: 50000 });
	const dir = repo();
	const [held, otherLane, noLane, builder] = checkInputs(dir, s, [spawn('tester', 'A'), spawn('tester', 'B'), spawn('tester', null), spawn('builder', 'A')]);
	assert.ok(denied(held), `the fresh tester is held, got ${JSON.stringify(held)}`);
	assert.match(reason(held), /a tester of lane A is open \(agent a1, 50000 tokens, under 110000\): continue it with SendMessage/); // pin: 1 (the lead acts on this hold)
	assert.equal(otherLane, null, 'another lane is not held');
	assert.equal(noLane, null, 'a spawn with no Lane line is not held');
	assert.equal(builder, null, 'a builder is not held by an open tester');
	const [checker, general, planless] = checkInputs(dir, s, [spawn('checker', 'A'), spawn('general-purpose', 'A'), spawn('checker', 'A')]);
	assert.equal(checker, null, 'a checker spawn is not held by an open tester');
	assert.equal(general, null, 'a general-purpose spawn with no Role line is not held');
	assert.equal(planless, null, 'a planless checker is not held by warm-agents while agent-model stays log');
	const over = session();
	agent(over, 'a9', { role: 'tester', lane: 'A', tokens: 200000 });
	const [fresh] = checkInputs(dir, over, [spawn('tester', 'A')]);
	assert.equal(fresh, null, 'an open tester over the limit does not hold a fresh spawn');
	// At the limit counts as over: 149999 holds, 150000 and 150001 do not.
	const edge = session();
	agent(edge, 'e1', { role: 'tester', lane: 'D', tokens: LIMIT - 1 });
	agent(edge, 'e2', { role: 'tester', lane: 'E', tokens: LIMIT });
	agent(edge, 'e3', { role: 'tester', lane: 'F', tokens: LIMIT + 1 });
	const [justUnder, atLimit, past] = checkInputs(dir, edge, [spawn('tester', 'D'), spawn('tester', 'E'), spawn('tester', 'F')]);
	assert.ok(denied(justUnder), `149999 tokens is under the limit and holds, got ${JSON.stringify(justUnder)}`);
	assert.equal(atLimit, null, '150000 tokens is over and holds nothing');
	assert.equal(past, null, '150001 tokens holds nothing');
	// A streamed agent follows its last call, not the sum of its calls.
	const streamed = session();
	agent(streamed, 's1', { role: 'tester', lane: 'C', calls: [100000, 90000, 80000] });
	const [byLast] = checkInputs(dir, streamed, [spawn('tester', 'C')]);
	assert.ok(denied(byLast), `the last call (80000) is under the limit, so the spawn is held, got ${JSON.stringify(byLast)}`);
	assert.match(reason(byLast), /agent s1, 80000 tokens/);
});

// why: catches a SendMessage to an agent over the limit is held and says reset (K364 S2)
test('a SendMessage to an agent over the limit is held and says reset', () => {
	const s = session();
	agent(s, 'a1', { role: 'tester', lane: 'A', tokens: 50000 });
	agent(s, 'a2', { role: 'builder', lane: 'A', tokens: 200000 });
	const dir = repo();
	const [over, under] = checkInputs(dir, s, [message('a2'), message('a1')]);
	assert.ok(denied(over), `the message to the agent over the limit is held, got ${JSON.stringify(over)}`);
	assert.match(reason(over), /agent a2 is at 200000 tokens, over 110000: reset it \(spawn a fresh one and log the reset with warm\.mjs reset\)/); // pin: 1 (the lead acts on this hold)
	assert.equal(under, null, 'a message to an agent under the limit goes through');
	const edge = session();
	agent(edge, 'e2', { role: 'tester', lane: 'E', tokens: LIMIT });
	agent(edge, 's1', { role: 'tester', lane: 'C', calls: [100000, 90000, 80000] });
	const [atLimit, byLast] = checkInputs(dir, edge, [message('e2'), message('s1')]);
	assert.ok(denied(atLimit), `a message to an agent at 110000 is refused, got ${JSON.stringify(atLimit)}`);
	assert.match(reason(atLimit), /agent e2 is at 110000 tokens, over 110000/);
	assert.equal(byLast, null, 'a streamed agent whose last call is 80000 is under the limit, whatever the sum');
	const viaGuard = guardRun(dir, s, 'SendMessage', { to: 'a2', message: 'next unit' });
	assert.equal(viaGuard.permissionDecision, 'deny', `guard.cjs routes SendMessage to agent-model.cjs, got ${JSON.stringify(viaGuard)}`);
	assert.match(viaGuard.permissionDecisionReason || '', /agent a2 is at 200000 tokens, over 110000: reset it/);
	assert.equal(guardRun(dir, s, 'SendMessage', { to: 'a1', message: 'next unit' }).permissionDecision, undefined, 'a message under the limit passes through guard.cjs');
	const holds = JSON.parse(fs.readFileSync(path.join(HOOK_DIR, 'holds.json'), 'utf8')).holds;
	assert.deepEqual(holds.filter((h) => h.id === 'warm-agents').map((h) => h.mode), ['enforce'], 'holds.json lists warm-agents in enforce mode');
});

// why: catches the warm-agents hold at log still refusing the held spawn, or logging nothing about it (K364 S1 hold mode)
test('with warm-agents set to log the held spawn passes and its log row is written', () => {
	const root = kitTemp.makeTemp('warm-logmode-');
	fs.cpSync(HOOK_DIR, path.join(root, 'kit-hooks'), { recursive: true });
	fs.cpSync(path.resolve('user/kit-tools'), path.join(root, 'kit-tools'), { recursive: true });
	const holdsFile = path.join(root, 'kit-hooks', 'holds.json');
	const holds = JSON.parse(fs.readFileSync(holdsFile, 'utf8'));
	holds.holds = holds.holds.map((h) => (h.id === 'warm-agents' ? { ...h, mode: 'log' } : h));
	fs.writeFileSync(holdsFile, JSON.stringify(holds));
	const s = session();
	agent(s, 'a1', { role: 'tester', lane: 'A', tokens: 50000 });
	const dir = repo();
	const [held] = checkInputs(dir, s, [spawn('tester', 'A')], path.join(root, 'kit-hooks'));
	assert.equal(held, null, `under log the held spawn passes, got ${JSON.stringify(held)}`);
	const file = path.join(git(dir, ['rev-parse', '--path-format=absolute', '--git-common-dir']), 'kit-agent-model.log');
	const rows = readRows(file);
	assert.ok(rows.some((r) => /warm|SendMessage/i.test(JSON.stringify(r)) && r.mode === 'log'), `the would-be hold is logged with its mode, got ${JSON.stringify(rows)}`);
	const [enforced] = checkInputs(dir, s, [spawn('tester', 'A')]);
	assert.ok(denied(enforced), 'the shipped hold still refuses the same spawn');
});

// why: catches every reset writes one JSON line with agent, role, tokens and reason (K364 S3)
test('every reset writes one JSON line with agent, role, tokens and reason', () => {
	assert.ok(fs.existsSync(WARM), 'user/kit-tools/warm.mjs is missing');
	const log = path.join(kitTemp.makeTemp('warm-log-'), 'checklist.jsonl');
	const run = (args) => spawnSync(process.execPath, [WARM, 'reset', ...args], { env: isolatedEnv(), encoding: 'utf8' });
	const first = run(['--agent', 'a2', '--role', 'tester', '--tokens', '200000', '--reason', 'over the limit', '--log', log]);
	assert.equal(first.status, 0, first.stderr);
	const rows = readRows(log);
	assert.equal(rows.length, 1, 'one line per reset');
	assert.equal(rows[0].kind, 'reset');
	assert.equal(rows[0].agent, 'a2');
	assert.equal(rows[0].role, 'tester');
	assert.equal(rows[0].tokens, 200000);
	assert.equal(rows[0].reason, 'over the limit');
	assert.ok(rows[0].at && !Number.isNaN(Date.parse(rows[0].at)), 'the row carries its time');
	assert.deepEqual(JSON.parse(first.stdout.trim()), rows[0], 'the row is printed');
	run(['--agent', 'b1', '--role', 'builder', '--tokens', '160000', '--reason', 'drift', '--log', log]);
	assert.equal(readRows(log).length, 2, 'the next reset appends');
	const flags = { '--agent': 'b2', '--role': 'builder', '--tokens': '1', '--reason': 'drift', '--log': log };
	for (const omit of Object.keys(flags)) {
		const args = Object.entries(flags).filter(([k]) => k !== omit).flat();
		assert.equal(run(args).status, 2, `a missing ${omit} exits 2`);
		assert.equal(readRows(log).length, 2, `a reset missing ${omit} writes nothing`);
	}
});

// A transcript with streamed lines: m1 twice, m2 twice (the last line of each message holds its final usage), then a user line.
function sizedTranscript() {
	const file = path.join(kitTemp.makeTemp('warm-size-'), 'agent-s1.jsonl');
	const lines = [user('Role: tester\nLane: A\nbrief'), assistant('m1', usage(1, 10, 100, 5)), assistant('m1', usage(1, 10, 100, 1000)), assistant('m2', usage(5, 20, 200, 2)), assistant('m2', usage(5, 20, 200, 3000)), user('a tool answer')];
	fs.writeFileSync(file, `${lines.join('\n')}\n`);
	return file;
}

// why: catches the context size is the last call's input plus cache plus output tokens, as call-cap.cjs reads it (K364 S4)
test("the context size is the last call's input plus cache plus output tokens, as call-cap.cjs reads it", async () => {
	assert.ok(fs.existsSync(WARM), 'user/kit-tools/warm.mjs is missing');
	const warm = await import(pathToFileURL(WARM).href);
	assert.equal(typeof warm.contextSize, 'function', 'warm.mjs exports contextSize');
	assert.equal(warm.contextSize(sizedTranscript()), 5 + 20 + 200 + 3000, 'the last message, at its last line: input + cache read + cache creation + output');
	const shrinking = path.join(kitTemp.makeTemp('warm-shrink-'), 'agent-s2.jsonl');
	fs.writeFileSync(shrinking, `${[user('brief'), assistant('m1', usage(100000)), assistant('m2', usage(500))].join('\n')}\n`);
	assert.equal(warm.contextSize(shrinking), 500, 'the last message sets the size, even when an earlier one was larger');
	assert.throws(() => warm.contextSize(path.join(kitTemp.makeTemp('warm-none-'), 'agent-none.jsonl')), 'an unreadable file throws');
});

// why: catches a fresh spawn under another role name of the same table role is still held (K364 S5)
test('a fresh spawn under another role name of the same table role is still held', () => {
	const s = session();
	agent(s, 'a1', { role: 'tester', lane: 'A', tokens: 50000 });
	agent(s, 'b1', { role: 'implementer', lane: 'A', tokens: 60000 });
	const dir = repo();
	const [alias, plugin, briefed, builder, implementer] = checkInputs(dir, s, [spawn('test-writer', 'A'), spawn('kit:tester', 'A'), spawn('general-purpose', 'A', 'Role: test-writer\n'), spawn('builder', 'A'), spawn('implementer', 'A')]);
	assert.ok(denied(alias), `test-writer is held by the open tester, got ${JSON.stringify(alias)}`);
	assert.ok(denied(plugin), `kit:tester is held, got ${JSON.stringify(plugin)}`);
	assert.ok(denied(briefed), `a general agent with Role: test-writer is held, got ${JSON.stringify(briefed)}`);
	assert.ok(denied(builder), `a builder spawn is held by the open implementer, got ${JSON.stringify(builder)}`);
	assert.ok(denied(implementer), `an implementer spawn is held too, got ${JSON.stringify(implementer)}`);
	assert.match(reason(alias), /a tester of lane A is open \(agent a1/, 'the refusal names the table role');
});

// why: catches M1 a typed agent or a marked-up Role line being missed as an open warm agent
test('M1 a typed tester and a bold-marked Role brief are open warm agents', () => {
	const s = session();
	// Agent a1 has no Role line: its type is in agent-a1.meta.json, as sweep-guard.cjs reads it.
	fs.writeFileSync(path.join(s.subagents, 'agent-a1.jsonl'), `${[user('Lane: A\nDo the unit.'), assistant('m-a1', usage(50000))].join('\n')}\n`);
	fs.writeFileSync(path.join(s.subagents, 'agent-a1.meta.json'), JSON.stringify({ agentType: 'tester' }));
	fs.writeFileSync(path.join(s.subagents, 'agent-a2.jsonl'), `${[user('- **Role:** Tester for U3 (lane B)\n- **Lane:** B\nDo the unit.'), assistant('m-a2', usage(50000))].join('\n')}\n`);
	fs.writeFileSync(path.join(s.subagents, 'agent-a3.jsonl'), `${[user('Lane: C\nDo the unit.'), assistant('m-a3', usage(50000))].join('\n')}\n`);
	fs.writeFileSync(path.join(s.subagents, 'agent-a3.meta.json'), JSON.stringify({ agentType: 'kit:tester' }));
	const [typed, marked, plugin] = checkInputs(repo(), s, [spawn('tester', 'A'), spawn('tester', 'B'), spawn('tester', 'C')]);
	assert.ok(denied(plugin), `a kit:tester agent of lane C holds a fresh tester, got ${JSON.stringify(plugin)}`);
	assert.ok(denied(typed), `a typed tester of lane A with no Role line holds a fresh tester, got ${JSON.stringify(typed)}`);
	assert.ok(denied(marked), `a "- **Role:** Tester" brief of lane B holds a fresh tester, got ${JSON.stringify(marked)}`);
});

// why: catches two reads of one transcript give one size (K364 S6)
test('two reads of one transcript give one size', async () => {
	assert.ok(fs.existsSync(WARM), 'user/kit-tools/warm.mjs is missing');
	const warm = await import(pathToFileURL(WARM).href);
	const file = sizedTranscript();
	assert.equal(typeof warm.contextSize, 'function', 'warm.mjs exports contextSize');
	assert.equal(warm.contextSize(file), warm.contextSize(file));
	const s = session();
	agent(s, 'a1', { role: 'tester', lane: 'A', tokens: 50000 });
	const [one] = warm.openAgents(path.join(path.dirname(s.transcript), 'session', 'subagents'));
	const [two] = warm.openAgents(path.join(path.dirname(s.transcript), 'session', 'subagents'));
	assert.deepEqual(two, one);
	assert.equal(one.id, 'a1');
	assert.equal(one.lane, 'A');
	assert.equal(one.tokens, 50000, 'the hook and the size read agree');
	assert.ok(String(one.file).endsWith('agent-a1.jsonl'));
	const [held] = checkInputs(repo(), s, [spawn('tester', 'A')]);
	assert.match(reason(held), /agent a1, 50000 tokens/, 'the hook reports the same size');
});

// why: catches an unreadable transcript lets the call through and is logged (K364 S7)
test('an unreadable transcript lets the call through and is logged', () => {
	const s = session();
	agent(s, 'a1', { role: 'tester', lane: 'A', tokens: 50000 });
	fs.mkdirSync(path.join(s.subagents, 'agent-bad.jsonl'));
	const dir = repo();
	const [decision, sent] = checkInputs(dir, s, [spawn('tester', 'A'), message('bad')]);
	assert.equal(decision, null, 'an unreadable transcript does not hold the spawn');
	assert.equal(sent, null, 'nor the message');
	const rows = readRows(openLog(dir));
	assert.ok(rows.length >= 1, 'the fail-open is logged in kit-guard-open.log');
	assert.equal(rows[0].hook, 'agent-model');
	assert.ok(rows[0].cause && rows[0].at, 'the row carries its cause and time');
});

// Build 4 (U4): the three-provider context meter, the knee fence and the role ceilings. New exports are loaded by dynamic
// import and asserted before use, so a file without them fails on an assertion and never on loading. Each test below
// holds its own helpers: a new test block may add no line outside itself (scripts/test-integrity.mjs).

// why: catches a context meter that reads only Claude transcripts, or drops Gemini's last positive count when a usage block comes back empty
test('NEW-8 warm.mjs liveContextMeter reads Claude JSONL, Gemini PLANNER_RESPONSE preserving prior positive counts, and Grok signals or usage files', async () => {
	const warm = await import(pathToFileURL(WARM).href);
	assert.equal(typeof warm.liveContextMeter, 'function', 'warm.mjs exports liveContextMeter');
	const lines = (...rows) => `${rows.join('\n')}\n`;
	// Claude: the last call's input + cache read + cache creation + output, as contextSize reads it.
	const claude = warm.liveContextMeter(sizedTranscript());
	assert.equal(claude.tokens, 5 + 20 + 200 + 3000);
	assert.equal(claude.provider, 'claude');
	// Gemini: a PLANNER_RESPONSE line is input + cache read + output tokens; a block with no counts keeps the last positive size.
	const gemini = path.join(kitTemp.makeTemp('warm-gemini-'), 'transcript.jsonl');
	const planner = (extra) => JSON.stringify({ source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', model: 'gemini-4-neon', ...extra });
	fs.writeFileSync(gemini, lines(JSON.stringify({ source: 'USER_EXPLICIT', type: 'USER_INPUT', content: 'hi' }), planner({ input_tokens: 1000, cache_read_tokens: 200, output_tokens: 300 })));
	assert.equal(warm.liveContextMeter(gemini).tokens, 1500);
	assert.equal(warm.liveContextMeter(gemini).provider, 'gemini');
	fs.appendFileSync(gemini, lines(planner({ usageMetadata: {} })));
	assert.equal(warm.liveContextMeter(gemini).tokens, 1500, 'an empty usage block keeps the prior positive count');
	fs.appendFileSync(gemini, lines(planner({ input_tokens: 0, cache_read_tokens: 0, output_tokens: 0 })));
	assert.equal(warm.liveContextMeter(gemini).tokens, 1500, 'a block of zeros keeps it too');
	fs.appendFileSync(gemini, lines(planner({ input_tokens: 5000, cache_read_tokens: 1000, output_tokens: 500 })));
	assert.equal(warm.liveContextMeter(gemini).tokens, 6500, 'a later positive count replaces it');
	// Grok: signals.json contextTokensUsed, from the folder or the file; usage.json's last turn when signals holds none.
	const grok = kitTemp.makeTemp('warm-grok-');
	fs.writeFileSync(path.join(grok, 'signals.json'), JSON.stringify({ turnCount: 3, contextTokensUsed: 42000, contextWindowTokens: 1000000 }));
	assert.equal(warm.liveContextMeter(grok).tokens, 42000, 'a session folder is read through its signals.json');
	assert.equal(warm.liveContextMeter(grok).provider, 'grok');
	assert.equal(warm.liveContextMeter(path.join(grok, 'signals.json')).tokens, 42000, 'so is the file itself');
	// The last turn's totalTokens (41200) differs from its parts (33500) and from the session total, so the reading is
	// pinned to the formula: the last turn's totalTokens when it is positive.
	const turn = { inputTokens: 1000, cachedReadTokens: 30000, cacheCreationTokens: 2000, outputTokens: 500, reasoningTokens: 7700, totalTokens: 41200 };
	fs.writeFileSync(path.join(grok, 'usage.json'), JSON.stringify({ session: { totalTokens: 90000 }, turns: [{ ...turn, turnNumber: 1, totalTokens: 9000 }, { ...turn, turnNumber: 2 }] }));
	fs.writeFileSync(path.join(grok, 'signals.json'), JSON.stringify({ turnCount: 2, contextTokensUsed: 0 }));
	assert.equal(warm.liveContextMeter(grok).tokens, 41200, 'signals with no size falls back to the last turn of usage.json');
	fs.rmSync(path.join(grok, 'signals.json'));
	assert.equal(warm.liveContextMeter(grok).tokens, 41200, 'a folder with only usage.json is read from it');
	// With no positive totalTokens the size is input + cache read + cache creation + output; reasoning is not counted.
	fs.writeFileSync(path.join(grok, 'usage.json'), JSON.stringify({ turns: [{ ...turn, turnNumber: 1 }, { ...turn, turnNumber: 2, totalTokens: 0 }] }));
	assert.equal(warm.liveContextMeter(grok).tokens, 33500, 'the parts of the last turn when its total is zero');
	assert.throws(() => warm.liveContextMeter(path.join(kitTemp.makeTemp('warm-none-'), 'nothing.jsonl')), 'an unreadable source throws, as contextSize does');
});

// why: catches a meter that re-reads a whole transcript each call, or counts a half-written last line, or a growth summary that counts tool answers as turns
test('warm.mjs readContextIncremental tracks byte cursor and summarizeTurnGrowth returns turns, tokTurn, callTurn, and shChars', async () => {
	const warm = await import(pathToFileURL(WARM).href);
	assert.equal(typeof warm.readContextIncremental, 'function', 'warm.mjs exports readContextIncremental');
	assert.equal(typeof warm.summarizeTurnGrowth, 'function', 'warm.mjs exports summarizeTurnGrowth');
	const lines = (...rows) => `${rows.join('\n')}\n`;
	const file = path.join(kitTemp.makeTemp('warm-incr-'), 'agent-i1.jsonl');
	const first = lines(user('Role: tester\nbrief'), assistant('m1', usage(1000)));
	fs.writeFileSync(file, first);
	const one = warm.readContextIncremental(file);
	assert.equal(one.tokens, 1000);
	assert.equal(one.cursor, Buffer.byteLength(first), 'the cursor is the byte after the last whole line');
	// A half-written last line is not read: the cursor stays and the size holds.
	const second = assistant('m2', usage(2500));
	fs.appendFileSync(file, second.slice(0, 40));
	const half = warm.readContextIncremental(file, one);
	assert.equal(half.cursor, one.cursor, 'the cursor stops before a line with no newline');
	assert.equal(half.tokens, 1000);
	fs.appendFileSync(file, `${second.slice(40)}\n`);
	const two = warm.readContextIncremental(file, half);
	assert.equal(two.tokens, 2500, 'the finished line sets the size');
	assert.equal(two.cursor, fs.statSync(file).size);
	// A line that holds no usage moves the cursor and keeps the size.
	fs.appendFileSync(file, lines(user('a tool answer')));
	const three = warm.readContextIncremental(file, two);
	assert.equal(three.tokens, 2500);
	assert.equal(three.cursor, fs.statSync(file).size);
	assert.deepEqual(warm.readContextIncremental(file, three), three, 'a read with nothing new returns the same state');
	// F9.3: the bytes read are only the ones appended since the cursor, never the whole file again.
	const meterReads = (fn) => {
		const real = fs.readSync;
		let bytes = 0;
		fs.readSync = function patched(...args) { const n = real.apply(this, args); bytes += n; return n; };
		try { return [fn(), bytes]; } finally { fs.readSync = real; }
	};
	const [same, noBytes] = meterReads(() => warm.readContextIncremental(file, three));
	assert.deepEqual(same, three);
	assert.equal(noBytes, 0, 'nothing new: no byte is read');
	const appended = `${assistant('m3', usage(4000))}\n`;
	fs.appendFileSync(file, appended);
	const [four, newBytes] = meterReads(() => warm.readContextIncremental(file, three));
	assert.equal(four.tokens, 4000);
	assert.equal(newBytes, Buffer.byteLength(appended), `only the appended line is read, got ${newBytes} of a ${fs.statSync(file).size}-byte file`);
	// F9.3: a file cut below the cursor (rewritten, rotated) is read from its start and its size starts over at zero.
	fs.writeFileSync(file, lines(user('Role: tester\nnew brief')));
	const reset = warm.readContextIncremental(file, four);
	assert.equal(reset.tokens, 0, 'a truncated file drops the old size');
	assert.equal(reset.cursor, fs.statSync(file).size);
	fs.writeFileSync(file, lines(assistant('m9', usage(700))));
	assert.ok(fs.statSync(file).size < four.cursor, 'the rewrite is shorter than the old cursor');
	assert.deepEqual(warm.readContextIncremental(file, four), { cursor: fs.statSync(file).size, tokens: 700 }, 'a truncated file with a call is read from its start');
	// Growth: two turns (user prompts; a tool answer is no turn), six calls, 10000 -> 60000 tokens, 350 shell characters.
	const call = (id, size, uses = []) => JSON.stringify({ message: { role: 'assistant', id, usage: usage(size), content: [{ type: 'text', text: 'x' }, ...uses.map(([uid, name]) => ({ type: 'tool_use', id: uid, name, input: {} }))] } });
	const answer = (id, content) => JSON.stringify({ message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: id, content }] } });
	const growth = path.join(kitTemp.makeTemp('warm-growth-'), 'session.jsonl');
	fs.writeFileSync(growth, lines(
		user('first prompt'), call('a1', 10000, [['u1', 'Bash']]), answer('u1', 'x'.repeat(100)),
		call('a2', 20000, [['u2', 'Read']]), answer('u2', 'y'.repeat(999)), call('a3', 30000),
		user('second prompt'), call('a4', 40000, [['u3', 'PowerShell']]), answer('u3', [{ type: 'text', text: 'z'.repeat(250) }]),
		call('a5', 50000), call('a6', 60000),
	));
	assert.deepEqual(warm.summarizeTurnGrowth(growth), { turns: 2, tokTurn: 25000, callTurn: 3, shChars: 350 });
	const empty = path.join(kitTemp.makeTemp('warm-empty-'), 'session.jsonl');
	fs.writeFileSync(empty, '');
	assert.deepEqual(warm.summarizeTurnGrowth(empty), { turns: 0, tokTurn: 0, callTurn: 0, shChars: 0 }, 'a transcript with no turn is all zeros, never NaN');
});

// why: catches a knee fence that stops a role before 100 percent or lets a write, an agent or a git read told to write a file through at the limit
test('warm.mjs evaluateKneeFence warns at 85% and denies mutating tools at 100% while allowing reads, safe git queries, and handoff phase-write', async () => {
	const warm = await import(pathToFileURL(WARM).href);
	assert.equal(typeof warm.evaluateKneeFence, 'function', 'warm.mjs exports evaluateKneeFence');
	const LIMIT_TOKENS = 10000;
	const fence = (tokens, tool_name, tool_input = {}) => warm.evaluateKneeFence({ tokens, limit: LIMIT_TOKENS, tool_name, tool_input });
	const write = { file_path: 'src/a.txt', content: 'x' };
	assert.equal(fence(8499, 'Write', write).decision, 'allow', 'under 85% nothing is said');
	const warned = fence(8500, 'Write', write);
	assert.equal(warned.decision, 'warn', '85% warns');
	assert.equal(warned.pct, 85);
	assert.ok(typeof warned.msg === 'string' && warned.msg.length > 0 && warned.msg.length <= 160, 'the warning is one short line');
	assert.equal(fence(9999, 'Write', write).decision, 'warn', 'one token under the limit still only warns');
	const denied100 = fence(10000, 'Write', write);
	assert.equal(denied100.decision, 'deny', '100% denies a write');
	assert.equal(denied100.pct, 100);
	assert.ok(denied100.msg.length > 0 && denied100.msg.length <= 160);
	assert.equal(fence(12000, 'Write', write).decision, 'deny');
	assert.equal(fence(12000, 'Write', write).pct, 120);
	const mutating = [['Edit', { file_path: 'a', old_string: 'x', new_string: 'y' }], ['MultiEdit', { file_path: 'a', edits: [] }], ['NotebookEdit', { notebook_path: 'n.ipynb', new_source: 'x' }], ['Agent', { subagent_type: 'builder', prompt: 'x' }], ['Task', { subagent_type: 'builder', prompt: 'x' }],
		['Bash', { command: 'rm -rf build' }], ['Bash', { command: 'git commit -m x' }], ['Bash', { command: 'echo x > out.txt' }], ['PowerShell', { command: 'git push origin feat' }],
		['Bash', { command: 'node other/evil.mjs phase-write' }],
		// git status runs the repo's clean filter, and a git diff or log without its no-textconv guards runs a repo-set program.
		['Bash', { command: 'git status' }], ['Bash', { command: 'git diff --stat' }], ['Bash', { command: 'git diff --no-textconv --stat' }], ['Bash', { command: 'git log --oneline -3' }]];
	for (const [tool, input] of mutating) assert.equal(fence(10000, tool, input).decision, 'deny', `${tool} ${JSON.stringify(input)} is denied at 100%`);
	const reads = [['Read', { file_path: '_Active Plan.md' }], ['Grep', { pattern: 'x' }], ['Glob', { pattern: '*.md' }], ['Bash', { command: 'git diff --no-ext-diff --no-textconv --stat' }], ['Bash', { command: 'git log --no-textconv --oneline -3' }],
		['Bash', { command: 'node user/kit-tools/handoff.mjs phase-write --unit U4' }]];
	for (const [tool, input] of reads) assert.notEqual(fence(10000, tool, input).decision, 'deny', `${tool} ${JSON.stringify(input)} is allowed at 100%`);
});

// why: catches a knee fence in call-cap.cjs that never stops a subagent past its limit, writes an oversize or unlocked ctx-knee row, or holds the lead's Read
test('call-cap.cjs applies 3-provider kneeFenceCheck, logs ctx-knee rows under withKneeEventsLock within 512 B, and keeps lead Read exemption', async () => {
	const { spawn } = await import('node:child_process');
	const contractsPath = path.resolve('user/kit-tools/contracts.mjs');
	assert.ok(fs.existsSync(contractsPath), 'user/kit-tools/contracts.mjs must exist');
	const { validateEvent } = await import(pathToFileURL(contractsPath).href);
	assert.equal(typeof validateEvent, 'function', 'contracts.mjs must export validateEvent');
	const CALL_CAP = path.join(HOOK_DIR, 'call-cap.cjs');
	const lines = (...rows) => `${rows.join('\n')}\n`;
	const modelCall = (id, u) => JSON.stringify({ message: { role: 'assistant', id, model: 'claude-opus-5-5', usage: u, content: [{ type: 'text', text: 'x' }] } });
	const stops = (o) => Boolean(o) && o.permissionDecision === 'deny';
	// call-cap.cjs as the dispatcher runs it: the call on stdin; no output is a pass.
	const capRun = (cwd, s, input) => {
		const r = spawnSync(process.execPath, [CALL_CAP], { input: JSON.stringify({ hook_event_name: 'PreToolUse', cwd, transcript_path: s.transcript, ...input }), encoding: 'utf8', env: isolatedEnv() });
		assert.equal(r.status, 0, r.stderr);
		return r.stdout ? JSON.parse(r.stdout).hookSpecificOutput : null;
	};
	const dir = repo();
	const common = git(dir, ['rev-parse', '--path-format=absolute', '--git-common-dir']);
	const s = session();
	// 400000 cache-read tokens is over every role's context limit, and costs far under every dollar ceiling.
	const big = { input_tokens: 0, output_tokens: 0, cache_read_input_tokens: 400000 };
	fs.writeFileSync(path.join(s.subagents, 'agent-b1.jsonl'), lines(user('Role: builder\nDo the unit.'), modelCall('m-b1-0', big)));
	fs.writeFileSync(path.join(s.subagents, 'agent-s1.jsonl'), lines(user('Role: builder\nDo the unit.'), modelCall('m-s1-0', { input_tokens: 1000, output_tokens: 0 })));
	const call = (id, tool_name, tool_input) => ({ agent_id: id, agent_type: 'builder', tool_name, tool_input });
	const stopped = capRun(dir, s, call('b1', 'Write', { file_path: 'src/a.txt', content: 'x' }));
	assert.ok(stops(stopped), `a builder over its context limit cannot write, got ${JSON.stringify(stopped)}`);
	assert.match(stopped.permissionDecisionReason, /context/i);
	assert.equal(capRun(dir, s, call('b1', 'Read', { file_path: 'src/a.txt' })), null, 'a read still goes through at 100%');
	assert.equal(capRun(dir, s, call('b1', 'Bash', { command: 'git diff --no-ext-diff --no-textconv --stat' })), null, 'a guarded git diff still goes through');
	assert.ok(stops(capRun(dir, s, call('b1', 'Bash', { command: 'git status' }))), 'a git status runs the clean filter, so it does not');
	assert.ok(stops(capRun(dir, s, call('b1', 'Bash', { command: 'git status --output=out.txt' }))), 'a git status told to write a file does not');
	assert.equal(capRun(dir, s, call('s1', 'Write', { file_path: 'src/a.txt', content: 'x' })), null, 'a builder far under its limit writes');
	// A Gemini subagent: its transcript.jsonl holds PLANNER_RESPONSE rows, and no subagents/agent-<id>.jsonl sits beside it.
	const planner = (extra) => JSON.stringify({ source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', model: 'gemini-4-neon', ...extra });
	const geminiDir = kitTemp.makeTemp('cap-gemini-');
	const geminiHigh = path.join(geminiDir, 'transcript.jsonl');
	const geminiLow = path.join(geminiDir, 'transcript-low.jsonl');
	fs.writeFileSync(geminiHigh, lines(planner({ input_tokens: 100000, cache_read_tokens: 300000, output_tokens: 0 })));
	fs.writeFileSync(geminiLow, lines(planner({ input_tokens: 500, cache_read_tokens: 200, output_tokens: 300 })));
	const geminiStop = capRun(dir, { transcript: geminiHigh }, call('g1', 'Write', { file_path: 'src/a.txt', content: 'x' }));
	assert.ok(stops(geminiStop), `a Gemini subagent at 400000 tokens cannot write, got ${JSON.stringify(geminiStop)}`);
	assert.equal(capRun(dir, { transcript: geminiHigh }, call('g1', 'Read', { file_path: 'src/a.txt' })), null, 'a Gemini subagent still reads at 100%');
	assert.equal(capRun(dir, { transcript: geminiLow }, call('g2', 'Write', { file_path: 'src/a.txt', content: 'x' })), null, 'a Gemini subagent far under its limit writes');
	// A Grok subagent: its signals.json holds contextTokensUsed, again with no agent-<id>.jsonl beside it.
	const grokDir = kitTemp.makeTemp('cap-grok-');
	const grokHigh = path.join(grokDir, 'signals.json');
	fs.writeFileSync(grokHigh, JSON.stringify({ turnCount: 4, contextTokensUsed: 400000, contextWindowTokens: 1000000 }));
	fs.mkdirSync(path.join(grokDir, 'low'));
	const grokLow = path.join(grokDir, 'low', 'signals.json');
	fs.writeFileSync(grokLow, JSON.stringify({ turnCount: 1, contextTokensUsed: 1000 }));
	const grokStop = capRun(dir, { transcript: grokHigh }, call('x1', 'Write', { file_path: 'src/a.txt', content: 'x' }));
	assert.ok(stops(grokStop), `a Grok subagent at 400000 tokens cannot write, got ${JSON.stringify(grokStop)}`);
	assert.equal(capRun(dir, { transcript: grokHigh }, call('x1', 'Read', { file_path: 'src/a.txt' })), null, 'a Grok subagent still reads at 100%');
	assert.equal(capRun(dir, { transcript: grokLow }, call('x2', 'Write', { file_path: 'src/a.txt', content: 'x' })), null, 'a Grok subagent far under its limit writes');
	// The lead's Read is never held, whatever its own context holds.
	fs.writeFileSync(s.transcript, lines(modelCall('lead-1', { input_tokens: 600000, output_tokens: 0 })));
	assert.equal(capRun(dir, s, { tool_name: 'Read', tool_input: { file_path: 'src/a.txt' }, session_id: 'lead-knee' }), null, 'the lead reads at any context size');
	// The rows: one JSON object a line, at most 512 bytes, a short msg, the contract's own fields.
	const file = path.join(common, 'kit-events.jsonl');
	const rowLines = fs.readFileSync(file, 'utf8').split('\n').filter(Boolean);
	const rows = rowLines.map((l) => JSON.parse(l)).filter((r) => r.ev === 'ctx-knee');
	assert.ok(rows.length >= 3, `each provider's stop is logged as a ctx-knee row, got ${rows.length}`);
	for (const line of rowLines) assert.ok(Buffer.byteLength(line) <= 512, `a row is at most 512 bytes, got ${Buffer.byteLength(line)}`);
	for (const r of rows) {
		assert.equal(r.role, 'builder');
		assert.equal(r.tokens, 400000);
		assert.ok(Number.isFinite(r.limit) && r.limit > 0 && r.pct >= 100, `limit and pct are numbers, got ${JSON.stringify(r)}`);
		assert.ok(typeof r.msg === 'string' && r.msg.length <= 160, 'msg is at most 160 characters');
		assert.equal(validateEvent(r).ok, true, `contracts.validateEvent takes the row, got ${JSON.stringify(validateEvent(r))}`);
	}
	assert.equal(fs.existsSync(path.join(common, 'kit-events.lock')), false, 'the lock is released');
	// F9.5: a reviewer's knee is its own 315000: at 200000 it writes where a builder at the same 200000 is stopped
	// (110000), and at 320000 it is past its own. A repo of its own keeps these rows out of the builder rows above.
	const rdir = repo();
	const rs = session();
	const reviewerAt = (id, tokens) => fs.writeFileSync(path.join(rs.subagents, `agent-${id}.jsonl`), lines(user('Call cap: 40\nDollar ceiling: $5.00\nReview it.'), modelCall(`m-${id}-0`, { input_tokens: 0, output_tokens: 0, cache_read_input_tokens: tokens })));
	reviewerAt('r200', 200000);
	reviewerAt('r320', 320000);
	const rcall = (id, type) => ({ agent_id: id, agent_type: type, tool_name: 'Write', tool_input: { file_path: 'src/a.txt', content: 'x' } });
	assert.equal(capRun(rdir, rs, rcall('r200', 'reviewer')), null, 'a reviewer at 200000 tokens is under its 315000 limit');
	assert.ok(stops(capRun(rdir, rs, rcall('r200', 'builder'))), 'a builder at the same 200000 is past its 110000');
	const reviewerStop = capRun(rdir, rs, rcall('r320', 'reviewer'));
	assert.ok(stops(reviewerStop), `a reviewer at 320000 tokens is past its 315000, got ${JSON.stringify(reviewerStop)}`);
	assert.match(reviewerStop.permissionDecisionReason, /315,000/);
	// The append waits for kit-events.lock: with a live holder, no row lands until it lets go.
	const eventsOf = (commonDir) => path.join(commonDir, 'kit-events.jsonl');
	const hasRow = (file) => fs.existsSync(file) && fs.readFileSync(file, 'utf8').includes('"ctx-knee"');
	const hookInput = (cwd) => JSON.stringify({ hook_event_name: 'PreToolUse', cwd, transcript_path: s.transcript, ...call('b1', 'Write', { file_path: 'src/a.txt', content: 'x' }) });
	// How long one unblocked run takes on this machine: the wait below is a multiple of it, not a fixed guess.
	const timed = repo();
	const t0 = Date.now();
	assert.ok(stops(capRun(timed, s, call('b1', 'Write', { file_path: 'src/a.txt', content: 'x' }))), 'the timing run is stopped too');
	const oneRun = Date.now() - t0;
	const other = repo();
	const otherCommon = git(other, ['rev-parse', '--path-format=absolute', '--git-common-dir']);
	const lock = path.join(otherCommon, 'kit-events.lock');
	fs.writeFileSync(lock, JSON.stringify({ pid: process.pid, at: '2026-12-03T00:00:00.000Z' }));
	const child = spawn(process.execPath, [CALL_CAP], { env: isolatedEnv(), stdio: ['pipe', 'pipe', 'pipe'] });
	child.stdin.end(hookInput(other));
	let closed = false;
	const exited = new Promise((resolve) => child.on('close', (code) => { closed = true; resolve(code); }));
	const eventsFile = eventsOf(otherCommon);
	// Bounded polling: three unblocked runs' time (at least 700 ms, at most 3500, under the hook's 5000 ms lock wait).
	// Through all of it the child stays alive and writes no row; a child that exits early never waited on the lock.
	const watchUntil = Date.now() + Math.min(3500, Math.max(700, 3 * oneRun));
	while (Date.now() < watchUntil) {
		assert.equal(hasRow(eventsFile), false, 'no row is written while another process holds the lock');
		assert.equal(closed, false, 'the hook waits on the held lock instead of finishing');
		await new Promise((resolve) => setTimeout(resolve, 25));
	}
	// The holder lets go by renaming its lock away: on Windows a delete leaves the name pending for a moment, and an
	// exclusive create racing it gets EPERM, not EEXIST (about 1 in 9 tight races measured), which the hook does not retry.
	fs.renameSync(lock, `${lock}.released`);
	assert.equal(await exited, 0);
	assert.ok(fs.readFileSync(eventsFile, 'utf8').includes('"ctx-knee"'), 'the row lands once the lock is free');
	// A stale lock (older than 30 s, its holder's process gone) is reclaimed: the row lands and the lock is released.
	const stale = repo();
	const staleCommon = git(stale, ['rev-parse', '--path-format=absolute', '--git-common-dir']);
	const gone = spawnSync(process.execPath, ['-e', 'process.stdout.write(String(process.pid))'], { encoding: 'utf8' });
	const deadPid = Number(gone.stdout);
	assert.ok(Number.isInteger(deadPid) && deadPid > 0, 'a finished process gives a pid no one holds');
	const staleLock = path.join(staleCommon, 'kit-events.lock');
	fs.writeFileSync(staleLock, JSON.stringify({ pid: deadPid, token: 'old', at: Date.now() - 120000 }));
	const old = new Date(Date.now() - 120000);
	fs.utimesSync(staleLock, old, old);
	assert.ok(stops(capRun(stale, s, call('b1', 'Write', { file_path: 'src/a.txt', content: 'x' }))), 'the stop still stands');
	// A lock it could not take would leave no row and the old lock file in place.
	assert.ok(hasRow(eventsOf(staleCommon)), 'the row lands through the reclaimed lock');
	assert.equal(fs.existsSync(staleLock), false, 'and the reclaimed lock is released');
});

// why: catches a non-reviewer agent that runs past its role's call or dollar ceiling, a 1-hour cache write billed as a 5-minute one, or an external MCP wait that idles past 5 minutes
test('call-cap.cjs enforces role-scaled non-reviewer call and dollar ceilings using 1h-aware prices.dollars and blocks external MCP task waits >5m', () => {
	const modelCall = (id, u) => JSON.stringify({ message: { role: 'assistant', id, model: 'claude-opus-5-5', usage: u, content: [{ type: 'text', text: 'x' }] } });
	const stops = (o) => Boolean(o) && o.permissionDecision === 'deny';
	const capRun = (cwd, s, input) => {
		const r = spawnSync(process.execPath, [path.join(HOOK_DIR, 'call-cap.cjs')], { input: JSON.stringify({ hook_event_name: 'PreToolUse', cwd, transcript_path: s.transcript, ...input }), encoding: 'utf8', env: isolatedEnv() });
		assert.equal(r.status, 0, r.stderr);
		return r.stdout ? JSON.parse(r.stdout).hookSpecificOutput : null;
	};
	// A subagent transcript of `count` calls, each with this usage; the brief names no cap, so only the role's own ceilings apply.
	const manyCalls = (s, id, count, u) => fs.writeFileSync(path.join(s.subagents, `agent-${id}.jsonl`), `${[user('Do the unit.'), ...Array.from({ length: count }, (_, i) => modelCall(`m-${id}-${i}`, u))].join('\n')}\n`);
	const dir = repo();
	const s = session();
	const tiny = { input_tokens: 1, output_tokens: 1 };
	const grep = (id, type) => ({ agent_id: id, agent_type: type, tool_name: 'Grep', tool_input: { pattern: 'x' } });
	// Calls: builder and tester 120, checker and scanner 60, Explore and researcher 40. Margins are wide of any off-by-one.
	manyCalls(s, 'b60', 60, tiny);
	manyCalls(s, 'b135', 135, tiny);
	manyCalls(s, 'c30', 30, tiny);
	manyCalls(s, 'c65', 65, tiny);
	manyCalls(s, 'e20', 20, tiny);
	manyCalls(s, 'e45', 45, tiny);
	assert.equal(capRun(dir, s, grep('b60', 'builder')), null, 'a builder at 60 calls is under 120');
	assert.ok(stops(capRun(dir, s, grep('b135', 'builder'))), 'a builder past 120 calls is stopped');
	assert.ok(stops(capRun(dir, s, grep('b135', 'tester'))), 'so is a tester');
	assert.equal(capRun(dir, s, grep('c30', 'checker')), null, 'a checker at 30 calls is under 60');
	assert.ok(stops(capRun(dir, s, grep('c65', 'checker'))), 'a checker past 60 calls is stopped, where a builder at 65 is not');
	assert.equal(capRun(dir, s, grep('c65', 'builder')), null, 'the builder ceiling is not the checker one');
	assert.ok(stops(capRun(dir, s, grep('c65', 'scanner'))), 'a scanner past 60 calls is stopped');
	assert.equal(capRun(dir, s, grep('e20', 'Explore')), null, 'Explore at 20 calls is under 40');
	assert.ok(stops(capRun(dir, s, grep('e45', 'Explore'))), 'Explore past 40 calls is stopped');
	assert.ok(stops(capRun(dir, s, grep('e45', 'researcher'))), 'so is a researcher');
	// F9.5: the bounds pinned one call either side of each real ceiling, and on it (the count at the ceiling is stopped).
	for (const n of [119, 120, 121, 59, 60, 61, 39, 40, 41]) manyCalls(s, `n${n}`, n, tiny);
	for (const [type, ceiling] of [['builder', 120], ['tester', 120], ['checker', 60], ['scanner', 60], ['Explore', 40], ['researcher', 40]]) {
		assert.equal(capRun(dir, s, grep(`n${ceiling - 1}`, type)), null, `a ${type} at ${ceiling - 1} calls is under ${ceiling}`);
		assert.ok(stops(capRun(dir, s, grep(`n${ceiling}`, type))), `a ${type} at ${ceiling} calls is at its ceiling and stopped`);
		const over = capRun(dir, s, grep(`n${ceiling + 1}`, type));
		assert.ok(stops(over), `a ${type} at ${ceiling + 1} calls is past ${ceiling}`);
		assert.match(over.permissionDecisionReason, new RegExp(`${ceiling + 1} of ${ceiling} calls`));
	}
	// Dollars at list price: 34 calls of a 10,000-token cache write. As a 1-hour write each is $0.08 (2.72 in all, over a
	// builder's $2.50); as a 5-minute write each is $0.05 (1.70 in all: under it, over a checker's $1.00 and Explore's $0.25).
	const oneHour = { input_tokens: 0, output_tokens: 0, cache_creation_input_tokens: 10000, cache_creation: { ephemeral_1h_input_tokens: 10000, ephemeral_5m_input_tokens: 0 } };
	const fiveMin = { input_tokens: 0, output_tokens: 0, cache_creation_input_tokens: 10000 };
	const { dollars } = require(path.join(HOOK_DIR, 'prices.cjs'));
	assert.ok(Math.abs(34 * dollars(oneHour, 'claude-opus-5-5') - 2.72) < 1e-9 && Math.abs(34 * dollars(fiveMin, 'claude-opus-5-5') - 1.7) < 1e-9, 'the fixture prices as planned');
	manyCalls(s, 'h34', 34, oneHour);
	manyCalls(s, 'f34', 34, fiveMin);
	const stopped = capRun(dir, s, grep('h34', 'builder'));
	assert.ok(stops(stopped), `a builder at $2.72 of 1-hour writes is over $2.50, got ${JSON.stringify(stopped)}`);
	assert.match(stopped.permissionDecisionReason, /\$|dollar/i);
	assert.equal(capRun(dir, s, grep('f34', 'builder')), null, 'the same writes as 5-minute ones cost $1.70 and pass');
	assert.ok(stops(capRun(dir, s, grep('f34', 'checker'))), 'a checker is over its $1.00 at $1.70');
	assert.ok(stops(capRun(dir, s, grep('f34', 'researcher'))), 'a researcher is over its $0.25 at $1.70');
	// F9.5: dollars pinned one $0.08 write either side of each ceiling: $2.48 / $2.56 against $2.50, $0.96 / $1.04 against
	// $1.00, $0.24 / $0.32 against $0.25.
	for (const n of [31, 32, 12, 13, 3, 4]) manyCalls(s, `h${n}`, n, oneHour);
	for (const [type, under, over, ceiling] of [['builder', 31, 32, '2.50'], ['checker', 12, 13, '1.00'], ['Explore', 3, 4, '0.25']]) {
		assert.equal(capRun(dir, s, grep(`h${under}`, type)), null, `a ${type} at $${(under * 0.08).toFixed(2)} is under $${ceiling}`);
		const past = capRun(dir, s, grep(`h${over}`, type));
		assert.ok(stops(past), `a ${type} at $${(over * 0.08).toFixed(2)} is past $${ceiling}`);
		assert.match(past.permissionDecisionReason, new RegExp(`\\$${(over * 0.08).toFixed(2)} of \\$${ceiling.replace('.', '\\.')}`));
	}
	// An external MCP wait past 5 minutes idles the agent while its cache expires; t3-code's own tools and the lead are not held.
	const wait = (name, timeout, extra = { agent_id: 'b60', agent_type: 'builder' }) => ({ ...extra, tool_name: name, tool_input: { timeout } });
	assert.ok(stops(capRun(dir, s, wait('mcp__acme__task_wait', 600000))), 'a 10-minute external wait is refused');
	assert.equal(capRun(dir, s, wait('mcp__acme__task_wait', 60000)), null, 'a 1-minute one is not');
	assert.equal(capRun(dir, s, wait('mcp__t3-code__t3_thread_wait', 600000)), null, 't3-code waits are not held here');
	assert.equal(capRun(dir, s, wait('mcp__acme__task_wait', 600000, {})), null, 'the lead is not held');
});

// why: catches a subagent that runs code in the REPL sandbox past every call-cap check, or the lead's own REPL held by the same rule
test('call-cap.cjs denies subagent REPL calls while leaving top-level Lead REPL calls exempt', () => {
	const modelCall = (id, u) => JSON.stringify({ message: { role: 'assistant', id, model: 'claude-opus-5-5', usage: u, content: [{ type: 'text', text: 'x' }] } });
	const capRun = (cwd, s, input) => {
		const r = spawnSync(process.execPath, [path.join(HOOK_DIR, 'call-cap.cjs')], { input: JSON.stringify({ hook_event_name: 'PreToolUse', cwd, transcript_path: s.transcript, ...input }), encoding: 'utf8', env: isolatedEnv() });
		assert.equal(r.status, 0, r.stderr);
		return r.stdout ? JSON.parse(r.stdout).hookSpecificOutput : null;
	};
	const dir = repo();
	const s = session();
	const small = { input_tokens: 1, output_tokens: 1 };
	fs.writeFileSync(path.join(s.subagents, 'agent-r1.jsonl'), `${[user('Do the unit.'), modelCall('m-r1-0', small)].join('\n')}\n`);
	fs.writeFileSync(path.join(s.subagents, 'agent-rv.jsonl'), `${[user('Call cap: 40\nDollar ceiling: $5.00\nReview it.'), modelCall('m-rv-0', small)].join('\n')}\n`);
	for (const [id, type] of [['r1', 'builder'], ['r1', 'checker'], ['r1', ''], ['rv', 'reviewer']]) {
		const out = capRun(dir, s, { agent_id: id, agent_type: type, tool_name: 'REPL', tool_input: { code: '1 + 1' } });
		assert.ok(out && out.permissionDecision === 'deny', `a ${type || 'typeless'} subagent's REPL call is refused, got ${JSON.stringify(out)}`);
		assert.match(out.permissionDecisionReason, /REPL/);
	}
	assert.equal(capRun(dir, s, { tool_name: 'REPL', tool_input: { code: '1 + 1' } }), null, 'the lead\'s REPL call passes this hook');
});

// why: catches an MCP server name that only starts like t3-code passing as t3-code, a subagent judged by the lead's transcript, or a context warning that carries an allow decision
test('call-cap.cjs blocks MCP prefix spoofs, stops Claude fallback onto Lead transcript, and omits allow on 85% warn', () => {
	const modelCall = (id, u) => JSON.stringify({ message: { role: 'assistant', id, model: 'claude-opus-5-5', usage: u, content: [{ type: 'text', text: 'x' }] } });
	const stops = (o) => Boolean(o) && o.permissionDecision === 'deny';
	const capRun = (cwd, s, input) => {
		const r = spawnSync(process.execPath, [path.join(HOOK_DIR, 'call-cap.cjs')], { input: JSON.stringify({ hook_event_name: 'PreToolUse', cwd, transcript_path: s.transcript, ...input }), encoding: 'utf8', env: isolatedEnv() });
		assert.equal(r.status, 0, r.stderr);
		return r.stdout ? JSON.parse(r.stdout).hookSpecificOutput : null;
	};
	const dir = repo();
	const s = session();
	const small = { input_tokens: 1, output_tokens: 1 };
	const write = { file_path: 'src/a.txt', content: 'x' };
	// A: only the server named exactly t3-code is exempt from the 5-minute wait rule; a name that starts like it is not.
	fs.writeFileSync(path.join(s.subagents, 'agent-b60.jsonl'), `${[user('Do the unit.'), modelCall('m-b60-0', small)].join('\n')}\n`);
	const wait = (name) => ({ agent_id: 'b60', agent_type: 'builder', tool_name: name, tool_input: { timeoutMs: 600000 } });
	for (const name of ['mcp__t3-code_evil__wait', 'mcp__t3_code__wait', 'mcp__T3-CODE__wait']) assert.ok(stops(capRun(dir, s, wait(name))), `${name} is an external server and its 10-minute wait is refused`);
	assert.equal(capRun(dir, s, wait('mcp__t3-code__t3_thread_wait')), null, 'the real t3-code wait is not held here');
	// B: a subagent with no transcript of its own is never read from the lead's file, whatever the lead holds.
	const lead = Array.from({ length: 134 }, (_, i) => modelCall(`lead-${i}`, small));
	lead.push(modelCall('lead-134', { input_tokens: 0, output_tokens: 0, cache_read_input_tokens: 400000 }));
	fs.writeFileSync(s.transcript, `${[user('Lead brief.'), ...lead].join('\n')}\n`);
	const orphan = (type, tool_name, tool_input) => ({ agent_id: 'zz', agent_type: type, tool_name, tool_input });
	assert.equal(capRun(dir, s, orphan('builder', 'Write', write)), null, 'the lead\'s 400000 tokens are not the builder\'s');
	assert.equal(capRun(dir, s, orphan('Explore', 'Grep', { pattern: 'x' })), null, 'the lead\'s 135 calls are not the Explore agent\'s');
	const logFile = path.join(git(dir, ['rev-parse', '--path-format=absolute', '--git-common-dir']), 'kit-guard-open.log');
	assert.ok(readRows(logFile).some((r) => r.hook === 'call-cap' && r.agent === 'zz'), `the missing subagent transcript is logged, got ${JSON.stringify(readRows(logFile))}`);
	// A non-Claude subagent is still read from the transcript it is given.
	const gemini = path.join(kitTemp.makeTemp('cap-spoof-gemini-'), 'transcript.jsonl');
	fs.writeFileSync(gemini, `${JSON.stringify({ source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', model: 'gemini-4-neon', input_tokens: 100000, cache_read_tokens: 300000, output_tokens: 0 })}\n`);
	assert.ok(stops(capRun(dir, { transcript: gemini }, { agent_id: 'g9', agent_type: 'builder', tool_name: 'Write', tool_input: write })), 'a Gemini subagent at 400000 tokens is still stopped');
	// C: at 85 percent the agent is told, and nothing is decided for it: no permissionDecision, so no allow.
	fs.writeFileSync(path.join(s.subagents, 'agent-w85.jsonl'), `${[user('Do the unit.'), modelCall('m-w85-0', { input_tokens: 0, output_tokens: 0, cache_read_input_tokens: 96000 })].join('\n')}\n`);
	const warned = capRun(dir, s, { agent_id: 'w85', agent_type: 'builder', tool_name: 'Write', tool_input: write });
	assert.ok(warned, 'a builder at 87% of its limit is warned');
	assert.ok(typeof warned.additionalContext === 'string' && warned.additionalContext.length > 0, `the warning is context for the agent, got ${JSON.stringify(warned)}`);
	assert.equal(warned.permissionDecision, undefined, 'a warning is never an allow');
});

// why: catches a negative usage field or a Gemini-shaped line shrinking a Claude context size below the knee fence
test('F2.1 warm.mjs clamps negative usage fields and never lets a Gemini-shaped line zero a Claude context size', async () => {
	const warm = await import(pathToFileURL(WARM).href);
	assert.equal(typeof warm.liveContextMeter, 'function', 'warm.mjs must export liveContextMeter');
	assert.equal(typeof warm.evaluateKneeFence, 'function', 'warm.mjs must export evaluateKneeFence');
	assert.equal(typeof warm.readContextIncremental, 'function', 'warm.mjs must export readContextIncremental');
	const lines = (...rows) => `${rows.join('\n')}\n`;
	const dir = kitTemp.makeTemp('warm-f21-');
	// A Claude agent at 400000 tokens, then a line shaped like a Gemini USER_INPUT row and one like a PLANNER_RESPONSE row.
	const claude = path.join(dir, 'agent-c1.jsonl');
	fs.writeFileSync(claude, lines(user('Role: builder\nbrief'), assistant('m1', usage(0, 400000))));
	assert.deepEqual(warm.liveContextMeter(claude), { tokens: 400000, provider: 'claude' }, 'control: the Claude size');
	fs.appendFileSync(claude, lines(JSON.stringify({ source: 'USER_EXPLICIT', type: 'USER_INPUT', content: 'x' })));
	assert.deepEqual(warm.liveContextMeter(claude), { tokens: 400000, provider: 'claude' }, 'a USER_INPUT line keeps the Claude size');
	fs.appendFileSync(claude, lines(JSON.stringify({ source: 'MODEL', type: 'PLANNER_RESPONSE', input_tokens: 10, output_tokens: 0 })));
	assert.deepEqual(warm.liveContextMeter(claude), { tokens: 400000, provider: 'claude' }, 'a small PLANNER_RESPONSE line keeps it too');
	assert.equal(warm.evaluateKneeFence({ tokens: warm.liveContextMeter(claude).tokens, limit: 110000, tool_name: 'Write', tool_input: { file_path: 'a', content: 'x' } }).decision, 'deny', 'so the fence still stops a write');
	// A real Gemini transcript still reads as Gemini, its larger size winning.
	const geminiOnly = path.join(dir, 'transcript.jsonl');
	fs.writeFileSync(geminiOnly, lines(JSON.stringify({ source: 'USER_EXPLICIT', type: 'USER_INPUT', content: 'hi' }), JSON.stringify({ source: 'MODEL', type: 'PLANNER_RESPONSE', input_tokens: 1000, cache_read_tokens: 200, output_tokens: 300 })));
	assert.deepEqual(warm.liveContextMeter(geminiOnly), { tokens: 1500, provider: 'gemini' });
	// A negative field counts as zero: it never offsets the others.
	const neg = path.join(dir, 'agent-n1.jsonl');
	fs.writeFileSync(neg, lines(user('brief'), assistant('m1', usage(-500000, 400000, -1, -1))));
	assert.equal(warm.liveContextMeter(neg).tokens, 400000, 'liveContextMeter on a negative Claude field');
	assert.equal(warm.readContextIncremental(neg).tokens, 400000, 'readContextIncremental on a negative Claude field');
	const gemNeg = path.join(kitTemp.makeTemp('warm-f21-gem-'), 'transcript.jsonl');
	fs.writeFileSync(gemNeg, lines(JSON.stringify({ source: 'MODEL', type: 'PLANNER_RESPONSE', input_tokens: -300000, cache_read_tokens: 300000, output_tokens: 100 })));
	assert.deepEqual(warm.liveContextMeter(gemNeg), { tokens: 300100, provider: 'gemini' }, 'liveContextMeter on a negative Gemini field');
	assert.equal(warm.readContextIncremental(gemNeg).tokens, 300100, 'readContextIncremental on a negative Gemini field');
	const gemMeta = path.join(kitTemp.makeTemp('warm-f21-meta-'), 'transcript.jsonl');
	fs.writeFileSync(gemMeta, lines(JSON.stringify({ source: 'MODEL', type: 'PLANNER_RESPONSE', usageMetadata: { promptTokenCount: -300000, cachedContentTokenCount: 300000, candidatesTokenCount: 5 } })));
	assert.equal(warm.liveContextMeter(gemMeta).tokens, 300005, 'a negative usageMetadata field');
	const grok = kitTemp.makeTemp('warm-f21-grok-');
	fs.writeFileSync(path.join(grok, 'usage.json'), JSON.stringify({ turns: [{ inputTokens: -200000, cachedReadTokens: 250000, cacheCreationTokens: -5, outputTokens: 0 }] }));
	assert.deepEqual(warm.liveContextMeter(grok), { tokens: 250000, provider: 'grok' }, 'a negative Grok usage field');
	// An incremental read that carried a negative size forward starts from zero, not below it.
	const inc = path.join(dir, 'agent-i1.jsonl');
	fs.writeFileSync(inc, lines(user('brief')));
	assert.equal(warm.readContextIncremental(inc, { cursor: 0, tokens: -5000 }).tokens, 0);
});

// why: catches assistant usage lines with no message id left out of a role's call and dollar ceilings
test('F2.8 call-cap.cjs counts assistant usage lines with no message id toward role call and dollar ceilings', () => {
	const anonCall = (u) => JSON.stringify({ message: { role: 'assistant', model: 'claude-opus-5-5', usage: u, content: [{ type: 'text', text: 'x' }] } });
	const idCall = (id, u) => JSON.stringify({ message: { role: 'assistant', id, model: 'claude-opus-5-5', usage: u, content: [{ type: 'text', text: 'x' }] } });
	const stops = (o) => Boolean(o) && o.permissionDecision === 'deny';
	const capRun = (cwd, s, input) => {
		const r = spawnSync(process.execPath, [path.join(HOOK_DIR, 'call-cap.cjs')], { input: JSON.stringify({ hook_event_name: 'PreToolUse', cwd, transcript_path: s.transcript, ...input }), encoding: 'utf8', env: isolatedEnv() });
		assert.equal(r.status, 0, r.stderr);
		return r.stdout ? JSON.parse(r.stdout).hookSpecificOutput : null;
	};
	const write = (s, id, rows) => fs.writeFileSync(path.join(s.subagents, `agent-${id}.jsonl`), `${[user('Do the unit.'), ...rows].join('\n')}\n`);
	const dir = repo();
	const s = session();
	const tiny = { input_tokens: 1, output_tokens: 1 };
	const grep = (id, type) => ({ agent_id: id, agent_type: type, tool_name: 'Grep', tool_input: { pattern: 'x' } });
	// A builder's ceiling is 120 calls: 135 calls with no id are 135 calls.
	write(s, 'n60', Array.from({ length: 60 }, () => anonCall(tiny)));
	write(s, 'n135', Array.from({ length: 135 }, () => anonCall(tiny)));
	assert.equal(capRun(dir, s, grep('n60', 'builder')), null, 'control: 60 id-less calls are under 120');
	const many = capRun(dir, s, grep('n135', 'builder'));
	assert.ok(stops(many), `135 id-less calls are past a builder's 120, got ${JSON.stringify(many)}`);
	assert.match(many.permissionDecisionReason, /135 of 120 calls/);
	// Mixed: 100 calls with an id and 25 without are 125 calls.
	write(s, 'mix', [...Array.from({ length: 100 }, (_, i) => idCall(`m-mix-${i}`, tiny)), ...Array.from({ length: 25 }, () => anonCall(tiny))]);
	assert.ok(stops(capRun(dir, s, grep('mix', 'builder'))), 'id and id-less calls add up past 120');
	// Dollars: 34 one-hour cache writes of 10,000 tokens are $2.72, past a builder's $2.50, with or without ids.
	const oneHour = { input_tokens: 0, output_tokens: 0, cache_creation_input_tokens: 10000, cache_creation: { ephemeral_1h_input_tokens: 10000, ephemeral_5m_input_tokens: 0 } };
	write(s, 'd34', Array.from({ length: 34 }, () => anonCall(oneHour)));
	const spent = capRun(dir, s, grep('d34', 'builder'));
	assert.ok(stops(spent), `34 id-less one-hour writes are $2.72, past $2.50, got ${JSON.stringify(spent)}`);
	assert.match(spent.permissionDecisionReason, /dollar/i);
});

// why: catches lanes.mjs printing no DISPATCH_MODE line on --dispatch, running its CLI on import, changing its default JSONL bytes, a collision missed when two lanes spell one file with ./, a backslash or another case, --max-findings/--max-prod packing nothing or splitting a one-file lane, or a warm continue on a stale head or a tester more than one unit ahead of its lane builder (U2-S3 G3-1 Intake 47 P2 K405)
test('lanes --dispatch emits DISPATCH_MODE while default JSONL stays byte-identical', async () => {
	// Each section runs on its own, so one failing section never hides the others; the faults are asserted once at the end.
	const faults = [];
	const soft = (label, fn) => {
		try { fn(); } catch (e) { if (e && e.code === 'ERR_ASSERTION') faults.push(`${label}: ${e.message}`); else throw e; }
	};
	const LANES = path.resolve('user/kit-tools/lanes.mjs');
	const finding = (id, where, severity = 'high') => ({ id, severity, status: 'open', where, claim: 'c', proof: 'p', fix: 'f' });
	const dirOf = kitTemp.makeTemp('lanes-dispatch-');
	const cli = (findings, ...flags) => {
		const f = path.join(dirOf, 'findings.jsonl');
		fs.writeFileSync(f, `${findings.map((x) => JSON.stringify(x)).join('\n')}\n`);
		return spawnSync(process.execPath, [LANES, f, ...flags], { cwd: dirOf, encoding: 'utf8' });
	};
	const swarm = (n) => `DISPATCH_MODE: PARALLEL_SWARM (workers=${n}, hardCap=8, isolation=worktree)`;
	const serial = { mode: 'DIRECT_SERIAL', workers: 1, hardCap: 8, isolation: 'none', fileLanes: 1, line: 'DISPATCH_MODE: DIRECT_SERIAL' };
	const parallel = (n) => ({ mode: 'PARALLEL_SWARM', workers: n, hardCap: 8, isolation: 'worktree', fileLanes: n, line: swarm(n) });
	const disjoint = [finding('F1', 'src/a.js:1'), finding('F2', 'src/b.js:2'), finding('F3', 'src/c.js:3')];
	soft('default JSONL and --dispatch', () => {
		// Default stdout, byte for byte, with no opt-in flag (G3-1).
		const plain = cli(disjoint);
		assert.equal(plain.status, 0, plain.stderr);
		const want = [['L1', ['F1'], ['src/a.js']], ['L2', ['F2'], ['src/b.js']], ['L3', ['F3'], ['src/c.js']]].map(([lane, findings, files]) => `${JSON.stringify({ lane, findings, files })}\n`).join('');
		assert.equal(plain.stdout, want, 'the default JSONL is unchanged');
		// --dispatch keeps those lane lines and adds exactly one DISPATCH_MODE line.
		const asked = cli(disjoint, '--dispatch');
		assert.equal(asked.status, 0, `--dispatch is an opt-in flag: ${asked.stderr}`);
		const lines = asked.stdout.split('\n').filter(Boolean);
		assert.equal(lines.filter((l) => l.startsWith('DISPATCH_MODE:')).length, 1, asked.stdout);
		assert.ok(lines.includes(swarm(3)), `3 disjoint file lanes, 3 workers: ${asked.stdout}`);
		assert.equal(lines.filter((l) => l.startsWith('{')).map((l) => `${l}\n`).join(''), want, 'the lane lines are the default lines');
		// Workers are the file lanes, never more than 4; one file lane is serial; a lane with no file is no worker.
		const five = ['a', 'b', 'c', 'd', 'e'].map((x, i) => finding(`F${i + 1}`, `src/${x}.js:1`));
		assert.ok(cli(five, '--dispatch').stdout.split('\n').includes(swarm(4)), 'five file lanes still start 4 workers');
		const oneFile = [finding('F1', 'src/a.js:1'), finding('F2', 'src/a.js:9')];
		assert.ok(cli(oneFile, '--dispatch').stdout.split('\n').includes('DISPATCH_MODE: DIRECT_SERIAL'), 'findings that share a file are one lane: serial');
		const noFile = [finding('F1', 'src/a.js:1'), finding('F2', '-'), finding('F3', 'src/b.js:1')];
		assert.ok(cli(noFile, '--dispatch').stdout.split('\n').includes(swarm(2)), 'a lane with no file is no worker');
		assert.equal(cli(disjoint, '--dispatch').stdout, asked.stdout, 'repeat: the same findings give the same output');
	});
	// The pure export, read in a child (importing the file must not run its CLI: no usage on stderr, exit 0). The lanes go in as JSON
	// so no backslash is read twice. A file spelled ./src/a.js, src\a.js or SRC/A.JS is the file src/a.js, so lanes that spell one
	// file three ways collide into one; a name that only starts like another (src/a.js, src/ab.js) is no collision.
	const L = (lane, files, extra = {}) => ({ lane, findings: [lane], files, ...extra });
	const cases = {
		three: [L('L1', ['a']), L('L2', ['b']), L('L3', ['c'])],
		joined: [L('L1', ['a']), L('L2', ['a', 'b']), L('L3', ['c'])],
		same: [L('L1', ['a']), L('L2', ['a'])],
		none: [L('L1', [], { nofile: true })],
		dot: [L('L1', ['src/a.js']), L('L2', ['./src/a.js'])],
		back: [L('L1', ['src/a.js']), L('L2', ['src\\a.js'])],
		upper: [L('L1', ['src/a.js']), L('L2', ['SRC/A.JS'])],
		all: [L('L1', ['./src/a.js']), L('L2', ['src\\A.js']), L('L3', ['SRC/a.JS'])],
		mixed: [L('L1', ['./src/a.js']), L('L2', ['src\\A.js']), L('L3', ['src/b.js'])],
		apart: [L('L1', ['src/a.js']), L('L2', ['src/ab.js'])],
	};
	const probe = spawnSync(process.execPath, ['--input-type=module', '-e', `const m = await import(${JSON.stringify(pathToFileURL(LANES).href)});
const cases = JSON.parse(process.env.KIT_LANES_CASES);
const out = { type: typeof m.dispatchForLanes };
if (out.type === 'function') for (const [name, lanes] of Object.entries(cases)) out[name] = m.dispatchForLanes(lanes);
process.stdout.write(JSON.stringify(out));`], { cwd: dirOf, encoding: 'utf8', env: { ...process.env, KIT_LANES_CASES: JSON.stringify(cases) } });
	soft('dispatchForLanes import', () => {
		assert.equal(probe.stderr, '', `importing lanes.mjs runs no CLI: ${probe.stderr}`);
		assert.equal(probe.status, 0, probe.stderr);
	});
	const got = probe.status === 0 && probe.stdout ? JSON.parse(probe.stdout) : {};
	soft('dispatchForLanes export', () => assert.equal(got.type, 'function', 'lanes.mjs exports dispatchForLanes(lanes)'));
	soft('dispatchForLanes verdicts', () => {
		assert.deepEqual(got.three, parallel(3));
		assert.deepEqual(got.joined, parallel(2), 'lanes that share a file collapse to one (union-find)');
		assert.deepEqual(got.same, serial);
		assert.equal(got.none.mode, 'DIRECT_SERIAL');
		assert.equal(got.none.fileLanes, 0);
	});
	soft('dispatchForLanes folds ./ \\ and case', () => {
		const seen = {};
		for (const name of ['dot', 'back', 'upper', 'all']) if (JSON.stringify(got[name]) !== JSON.stringify(serial)) seen[name] = got[name];
		assert.deepEqual(seen, {}, 'a leading ./, a backslash and a case difference each name the same file: one lane, serial');
		assert.deepEqual(got.mixed, parallel(2), 'three spellings of src/a.js and src/b.js are two file lanes');
		assert.deepEqual(got.apart, parallel(2), 'control: a name that only starts like another is no collision');
	});
	// Intake 47 P2: --max-findings 8 --max-prod 4 packs disjoint file lanes into bigger lanes; the default stays one lane per file group.
	const packCli = (findings, ...flags) => {
		const r = cli(findings, ...flags);
		return { ...r, lanes: r.stdout.split('\n').filter((l) => l.startsWith('{')).map((l) => JSON.parse(l)) };
	};
	soft('--max-findings and --max-prod packing', () => {
		// Six files, two findings each: 12 findings in 6 file lanes by default.
		const six = [];
		for (let i = 1; i <= 6; i++) six.push(finding(`F${2 * i - 1}`, `src/p${i}.js:1`), finding(`F${2 * i}`, `src/p${i}.js:9`));
		const plain = packCli(six);
		assert.equal(plain.status, 0, plain.stderr);
		assert.equal(plain.lanes.length, 6, 'default: one lane per file group');
		const packed = packCli(six, '--max-findings', '8', '--max-prod', '4');
		assert.equal(packed.status, 0, `the packing flags are opt-in flags: ${packed.stderr}`);
		assert.equal(packed.lanes.length, 2, packed.stdout);
		assert.deepEqual(packed.lanes[0].findings, ['F1', 'F2', 'F3', 'F4', 'F5', 'F6', 'F7', 'F8'], 'at most 8 findings and 4 prod files in a lane');
		assert.deepEqual(packed.lanes[0].files, ['src/p1.js', 'src/p2.js', 'src/p3.js', 'src/p4.js']);
		assert.deepEqual(packed.lanes[1].findings, ['F9', 'F10', 'F11', 'F12']);
		// The findings cap binds alone when each file group is big: 3 files, 4 findings each.
		const big = [];
		for (let i = 1; i <= 3; i++) for (let k = 0; k < 4; k++) big.push(finding(`B${i}${k}`, `src/q${i}.js:${k + 1}`));
		const bigPacked = packCli(big, '--max-findings', '8', '--max-prod', '4');
		assert.equal(bigPacked.lanes.length, 2, bigPacked.stdout);
		assert.equal(bigPacked.lanes[0].findings.length, 8);
		assert.equal(bigPacked.lanes[1].findings.length, 4);
		// A file group over the cap is never split (no file in two lanes) and rides alone.
		const over = [];
		for (let k = 0; k < 9; k++) over.push(finding(`O${k}`, `src/o.js:${k + 1}`));
		over.push(finding('S1', 'src/s.js:1'));
		const overPacked = packCli(over, '--max-findings', '8', '--max-prod', '4');
		assert.equal(overPacked.lanes.length, 2, overPacked.stdout);
		assert.equal(overPacked.lanes[0].findings.length, 9);
		assert.equal(new Set(overPacked.lanes.flatMap((l) => l.files)).size, overPacked.lanes.flatMap((l) => l.files).length, 'no file sits in two lanes');
	});
	// K405. warmContinue(agent, next, state) holds a continue whose head is not the repo head, and a same-lane tester whose
	// next unit is more than one unit ahead of that lane's builder. The caps alone are not this rule.
	const warm = await import(pathToFileURL(WARM).href);
	try {
		assert.equal(typeof warm.warmContinue, 'function', 'warm.mjs exports warmContinue(agent, next, state)');
		const HEAD = 'a'.repeat(40);
		const agent = { role: 'tester', lane: 'A', unit: 'U3', tokens: 100000, head: HEAD };
		const next = (over = {}) => ({ role: 'tester', lane: 'A', unit: 'U4', ...over });
		const state = (over = {}) => ({ head: HEAD, builderUnit: 'U3', ...over });
		const held = [];
		const expectOk = (what, a, n, s) => { const r = warm.warmContinue(a, n, s); if (!r || r.ok !== true) held.push(`${what}: ${JSON.stringify(r)}`); };
		const expectHold = (what, a, n, s, reason) => { const r = warm.warmContinue(a, n, s); if (!r || r.ok !== false || !reason.test(String(r.reason))) held.push(`${what}: ${JSON.stringify(r)}`); };
		expectOk('a same-lane tester one unit ahead of its builder', agent, next(), state());
		expectHold('a same-lane tester two units ahead of its builder', agent, next({ unit: 'U5' }), state(), /one unit ahead/i);
		expectOk('control: the same two-unit gap once the builder has moved up', agent, next({ unit: 'U5' }), state({ builderUnit: 'U4' }));
		expectHold('a stale head (the agent last saw an older commit)', { ...agent, head: 'b'.repeat(40) }, next(), state(), /stale head/i);
		expectOk('control: the current head', { ...agent, head: HEAD }, next(), state());
		assert.deepEqual(held, [], 'the K405 continue rules');
		assert.deepEqual(warm.warmContinue({ ...agent, head: 'b'.repeat(40) }, next(), state()), warm.warmContinue({ ...agent, head: 'b'.repeat(40) }, next(), state()), 'repeat: the same stale head gets the same answer');
	} catch (e) {
		if (e && e.code === 'ERR_ASSERTION') faults.push(`K405 warm continue: ${e.message}`);
		else throw e;
	}
	assert.deepEqual(faults, []);
});

// why: catches lanes.mjs missing path normalization, ignoring files-only 5x1 packing cap, accepting bad flags, or miscounting workers on combined dispatch+packing
test('lanes.mjs normalizes lane paths, enforces 5x1 files-only cap, rejects bad flags, and combines --dispatch with packing', () => {
	const LANES = path.resolve('user/kit-tools/lanes.mjs');
	const dir = kitTemp.makeTemp('lanes-hard-');
	const finding = (id, where, severity = 'high') => ({ id, severity, status: 'open', where, claim: 'c', proof: 'p', fix: 'f' });
	const cli = (findings, ...flags) => {
		const f = path.join(dir, 'findings.jsonl');
		fs.writeFileSync(f, `${findings.map((x) => JSON.stringify(x)).join('\n')}\n`);
		return spawnSync(process.execPath, [LANES, f, ...flags], { cwd: dir, encoding: 'utf8' });
	};

	// 1. normLaneFile via dispatchForLanes folds ../, ././, //, and backslashes into one canonical path.
	const normLanes = [
		{ lane: 'L1', findings: ['F1'], files: ['src/a.js'] },
		{ lane: 'L2', findings: ['F2'], files: ['src/sub/../a.js'] },
		{ lane: 'L3', findings: ['F3'], files: ['././src//A.js'] },
		{ lane: 'L4', findings: ['F4'], files: ['src\\sub\\..\\a.js'] },
	];
	const probe = spawnSync(process.execPath, ['--input-type=module', '-e', `const m = await import(${JSON.stringify(pathToFileURL(LANES).href)});
const out = { type: typeof m.dispatchForLanes };
if (out.type === 'function') out.collapsed = m.dispatchForLanes(JSON.parse(process.env.KIT_LANES_NORM));
process.stdout.write(JSON.stringify(out));`], { cwd: dir, encoding: 'utf8', env: { ...process.env, KIT_LANES_NORM: JSON.stringify(normLanes) } });
	assert.equal(probe.status, 0, `lanes.mjs must import cleanly without CLI exit: ${probe.stderr}`);
	const parsed = JSON.parse(probe.stdout);
	assert.equal(parsed.type, 'function', 'lanes.mjs must export dispatchForLanes');
	const collapsed = parsed.collapsed;
	assert.equal(collapsed.mode, 'DIRECT_SERIAL', `equivalent paths must collide into one lane: ${JSON.stringify(collapsed)}`);
	assert.equal(collapsed.fileLanes, 1);

	// 2. Files-only binding cap (5x1): 5 files, 1 finding each, with --max-findings 8 --max-prod 4 -> 2 lanes (4 files + 1 file).
	const fiveByOne = [1, 2, 3, 4, 5].map((i) => finding(`F${i}`, `src/f${i}.js:1`));
	const plain = cli(fiveByOne);
	assert.equal(plain.status, 0, plain.stderr);
	const wantPlain = [1, 2, 3, 4, 5].map((i) => `${JSON.stringify({ lane: `L${i}`, findings: [`F${i}`], files: [`src/f${i}.js`] })}\n`).join('');
	assert.equal(plain.stdout, wantPlain, 'default JSONL without --dispatch stays byte-identical');

	const packed = cli(fiveByOne, '--max-findings', '8', '--max-prod', '4');
	assert.equal(packed.status, 0, packed.stderr);
	const packedLanes = packed.stdout.split('\n').filter(Boolean).map((l) => JSON.parse(l));
	assert.equal(packedLanes.length, 2, packed.stdout);
	assert.deepEqual(packedLanes[0].files, ['src/f1.js', 'src/f2.js', 'src/f3.js', 'src/f4.js']);
	assert.deepEqual(packedLanes[1].files, ['src/f5.js']);

	// 3. Combined --dispatch + --max-findings + --max-prod emits 2 workers (matching packed lanes, not 4).
	const combined = cli(fiveByOne, '--dispatch', '--max-findings', '8', '--max-prod', '4');
	assert.equal(combined.status, 0, combined.stderr);
	const lines = combined.stdout.split('\n').filter(Boolean);
	assert.equal(lines.filter((l) => l.startsWith('{')).length, 2);
	// pin: 1 a machine reads it
	assert.equal(lines[lines.length - 1], 'DISPATCH_MODE: PARALLEL_SWARM (workers=2, hardCap=8, isolation=worktree)');

	// 4. Bad flags exit 2 with empty stdout.
	const badFlags = [
		['--max-findings', '0', '--max-prod', '4'],
		['--max-findings', '-1', '--max-prod', '4'],
		['--max-findings', '1.5', '--max-prod', '4'],
		['--max-findings', 'abc', '--max-prod', '4'],
		['--max-findings', '8'],
		['--max-prod', '4'],
		['--files'],
		['--files', '--dispatch'],
		['--unknown'],
	];
	for (const flags of badFlags) {
		const r = cli(fiveByOne, ...flags);
		assert.equal(r.status, 2, `${JSON.stringify(flags)} must exit 2: ${r.stdout}${r.stderr}`);
		assert.equal(r.stdout.trim(), '', `${JSON.stringify(flags)} must print nothing to stdout`);
	}
});

// why: catches warmContinue and rolloverEligible failing open on missing, empty, non-finite, or malformed inputs
test('warm.mjs warmContinue and rolloverEligible fail closed on missing, non-finite, or malformed fields', async () => {
	const warm = await import(pathToFileURL(WARM).href);
	assert.equal(typeof warm.warmContinue, 'function', 'warm.mjs exports warmContinue');
	assert.equal(typeof warm.rolloverEligible, 'function', 'warm.mjs exports rolloverEligible');
	const HEAD = 'a'.repeat(40);
	const baseAgent = { role: 'tester', lane: 'A', unit: 'U3', tokens: 10000, head: HEAD };
	const baseNext = { role: 'tester', lane: 'A', unit: 'U4' };
	const baseState = { head: HEAD, builderUnit: 'U3' };
	assert.equal(warm.warmContinue(baseAgent, baseNext, baseState).ok, true, 'control warmContinue passes');

	const badContinue = [
		['empty objects', {}, {}, {}],
		['empty role', { ...baseAgent, role: '' }, { ...baseNext, role: '' }, baseState],
		['empty lane', { ...baseAgent, lane: '  ' }, { ...baseNext, lane: '  ' }, baseState],
		['NaN tokens', { ...baseAgent, tokens: Number.NaN }, baseNext, baseState],
		['negative tokens', { ...baseAgent, tokens: -1 }, baseNext, baseState],
		['Infinity tokens', { ...baseAgent, tokens: Number.POSITIVE_INFINITY }, baseNext, baseState],
		['string tokens', { ...baseAgent, tokens: '1000' }, baseNext, baseState],
		['short head', { ...baseAgent, head: 'abc1234' }, baseNext, { ...baseState, head: 'abc1234' }],
		['missing head', { ...baseAgent, head: undefined }, baseNext, { ...baseState, head: undefined }],
		['invalid next unit', baseAgent, { ...baseNext, unit: 'bad' }, baseState],
		['invalid builder unit', baseAgent, baseNext, { ...baseState, builderUnit: 'bad' }],
		['missing builder unit', baseAgent, baseNext, { ...baseState, builderUnit: undefined }],
	];
	for (const [label, a, n, s] of badContinue) {
		const res = warm.warmContinue(a, n, s);
		assert.equal(res.ok, false, `warmContinue must fail closed on ${label}, got ${JSON.stringify(res)}`);
		assert.ok(typeof res.reason === 'string' && res.reason.length > 0, `reason missing for ${label}`);
	}

	const baseRoll = { tokens: 10000, compactions: 0, retries: 0, rollovers: 0, role: 'builder', lane: 'A', nextRole: 'builder', nextLane: 'A' };
	assert.equal(warm.rolloverEligible(baseRoll), true, 'control rolloverEligible passes');
	const badRoll = [
		['null input', null],
		['empty object', {}],
		['empty role', { ...baseRoll, role: '', nextRole: '' }],
		['empty lane', { ...baseRoll, lane: '', nextLane: '' }],
		['missing lane', { ...baseRoll, lane: undefined, nextLane: undefined }],
		['whitespace nextLane', { ...baseRoll, lane: ' ', nextLane: ' ' }],
		['negative tokens', { ...baseRoll, tokens: -5 }],
		['NaN tokens', { ...baseRoll, tokens: Number.NaN }],
		['null tokens', { ...baseRoll, tokens: null }],
		['string tokens', { ...baseRoll, tokens: '100' }],
		['null compactions', { ...baseRoll, compactions: null }],
		['false retries', { ...baseRoll, retries: false }],
		['string rollovers', { ...baseRoll, rollovers: '0' }],
	];
	for (const [label, input] of badRoll) {
		assert.equal(warm.rolloverEligible(input), false, `rolloverEligible must fail closed on ${label}`);
	}
});

// why: catches warm.mjs missing trackPrefixAffinity or failing to compute prefix hits, coldMisses, hitRate, prefixChurn, and cacheThrash
test('warm.mjs trackPrefixAffinity tracks hits, coldMisses, hitRate, prefixChurn, cacheThrash, empty input, and TTL expiry', async () => {
	const warm = await import(pathToFileURL(WARM).href);
	assert.equal(typeof warm.trackPrefixAffinity, 'function', 'warm.mjs exports trackPrefixAffinity');

	// 1. Empty events handled cleanly
	const empty = warm.trackPrefixAffinity([], { cacheTtlMs: 300_000 });
	assert.equal(empty.hits, 0, 'empty events have 0 hits');
	assert.equal(empty.coldMisses, 0, 'empty events have 0 coldMisses');
	assert.ok(empty.hitRate === 0 || empty.hitRate === 1, `empty hitRate must be 0 or 1, got ${empty.hitRate}`);
	assert.equal(empty.prefixChurn, 0, 'empty events have 0 prefixChurn');
	assert.equal(empty.cacheThrash, false, 'empty events have cacheThrash false');

	// 2. Warm prefix affinity sequence: 1 initial cold miss followed by 4 hits within TTL
	const t0 = 1_700_000_000_000;
	const warmEvents = [
		{ at: t0, prefixHash: 'p-stable' },
		{ at: t0 + 10_000, prefixHash: 'p-stable' },
		{ at: t0 + 20_000, prefixHash: 'p-stable' },
		{ at: t0 + 30_000, prefixHash: 'p-stable' },
		{ at: t0 + 40_000, prefixHash: 'p-stable' },
	];
	const warmRes = warm.trackPrefixAffinity(warmEvents, { cacheTtlMs: 300_000 });
	assert.equal(warmRes.hits, 4, `expected 4 hits, got ${JSON.stringify(warmRes)}`);
	assert.equal(warmRes.coldMisses, 1, `expected 1 cold miss, got ${JSON.stringify(warmRes)}`);
	assert.ok(warmRes.hitRate > 0.5 && warmRes.hitRate <= 1, `warm hitRate should be >0.5, got ${warmRes.hitRate}`);
	assert.equal(warmRes.prefixChurn, 0, 'stable prefix has 0 prefixChurn');
	assert.equal(warmRes.cacheThrash, false, 'stable prefix does not thrash');

	// 3. Thrashing sequence: rapidly changing prefixHash triggers prefixChurn and cacheThrash
	const thrashEvents = [
		{ at: t0, prefixHash: 'p-1' },
		{ at: t0 + 5_000, prefixHash: 'p-2' },
		{ at: t0 + 10_000, prefixHash: 'p-3' },
		{ at: t0 + 15_000, prefixHash: 'p-4' },
		{ at: t0 + 20_000, prefixHash: 'p-5' },
		{ at: t0 + 25_000, prefixHash: 'p-6' },
	];
	const thrashRes = warm.trackPrefixAffinity(thrashEvents, { cacheTtlMs: 300_000 });
	assert.equal(thrashRes.hits, 0, 'changing prefixes yield 0 hits');
	assert.equal(thrashRes.coldMisses, 6, 'every new prefix is a cold miss');
	assert.equal(thrashRes.hitRate, 0, 'hitRate is 0 when all calls miss');
	assert.ok(thrashRes.prefixChurn >= 5, `expected prefixChurn >= 5, got ${thrashRes.prefixChurn}`);
	assert.equal(thrashRes.cacheThrash, true, 'high cold miss ratio/count must flag cacheThrash true');

	// 4. TTL expiry cold miss when gap > cacheTtlMs even with matching prefixHash
	const ttlEvents = [
		{ at: t0, prefixHash: 'p-same' },
		{ at: t0 + 301_000, prefixHash: 'p-same' }, // gap > 300_000 -> TTL expired -> cold miss
		{ at: t0 + 311_000, prefixHash: 'p-same' }, // gap 10_000 <= 300_000 -> hit
	];
	const ttlRes = warm.trackPrefixAffinity(ttlEvents, { cacheTtlMs: 300_000 });
	assert.equal(ttlRes.coldMisses, 2, `TTL expiry must record a cold miss even with matching prefixHash: ${JSON.stringify(ttlRes)}`);
	assert.equal(ttlRes.hits, 1, `subsequent in-TTL call with matching prefixHash is a hit: ${JSON.stringify(ttlRes)}`);
	assert.equal(ttlRes.prefixChurn, 0, 'matching prefixHash across TTL expiry is not prefixChurn');
});

// why: catches warm.mjs missing 110K warm-lane cap, amended rolloverEligible, 3-branch Keep-Warm/Rotate/DEAD_CUT rule, Checker zero-rollover ban, evt-0401-rollback.json, or live cache-keeper caller wiring
test('warm.mjs enforces 110K warm-lane cap, amended rolloverEligible, 3-branch Keep-Warm/Rotate/DEAD_CUT, Checker ban, rollback latch, and live cache-keeper wiring', async () => {
	const warm = await import(pathToFileURL(WARM).href);
	assert.equal(typeof warm.decideWarmLaneAction, 'function', 'warm.mjs must export decideWarmLaneAction');
	assert.equal(typeof warm.planWarmLaneKeepAlive, 'function', 'warm.mjs must export planWarmLaneKeepAlive');
	assert.equal(typeof warm.readWarmLaneRollbackLatch, 'function', 'warm.mjs must export readWarmLaneRollbackLatch');
	assert.ok(warm.WARM_LANE_LIMITS && warm.WARM_LANE_LIMITS.workerCap === 110000, 'warm.mjs must export WARM_LANE_LIMITS with workerCap=110000');
	assert.equal(warm.WARM_LANE_LIMITS.checkerCap, 60000);

	// 1. warmContinue enforces 110K cap and Checker zero-rollover ban.
	const HEAD = 'a'.repeat(40);
	assert.equal(warm.warmContinue({ role: 'builder', lane: 'A', unit: 'U1', tokens: 109999, head: HEAD }, { role: 'builder', lane: 'A', unit: 'U2' }, { head: HEAD }).ok, true);
	assert.equal(warm.warmContinue({ role: 'builder', lane: 'A', unit: 'U1', tokens: 110000, head: HEAD }, { role: 'builder', lane: 'A', unit: 'U2' }, { head: HEAD }).ok, false, '110K must stop warmContinue');
	assert.equal(warm.warmContinue({ role: 'checker', lane: 'A', unit: 'U1', tokens: 10000, head: HEAD }, { role: 'checker', lane: 'A', unit: 'U2' }, { head: HEAD }).ok, false, 'checker never rolls over');

	// 2. Amended rolloverEligible in warm-lane mode lifts cap to <110K and allows bounded multi-rollover gated by (ctx-C) < 12.5*C/T.
	const base = { warmLane: true, role: 'builder', nextRole: 'builder', lane: 'A', nextLane: 'A', compactions: 0, retries: 0, rollovers: 2, capsuleTokens: 15900, remainingTurns: 2 };
	assert.equal(warm.rolloverEligible({ ...base, tokens: 90000 }), true, 'builder under 110K with favorable (ctx-C) < 12.5*C/T is eligible');
	assert.equal(warm.rolloverEligible({ ...base, tokens: 110000 }), false, 'builder at 110K is ineligible');
	assert.equal(warm.rolloverEligible({ ...base, tokens: 90000, remainingTurns: 10 }), false, 'when (ctx-C) >= 12.5*C/T capsule beats warm carry-over');
	assert.equal(warm.rolloverEligible({ ...base, role: 'checker', nextRole: 'checker', tokens: 20000 }), false, 'checker zero-rollover ban holds');

	// 3. 3-branch Keep-Warm / Rotate / DEAD_CUT rule.
	assert.equal(warm.decideWarmLaneAction({ role: 'builder', ctxTokens: 50000, remainingInLaneRoleUnits: 0 }).action, 'DEAD_CUT');
	assert.equal(warm.decideWarmLaneAction({ role: 'checker', ctxTokens: 20000, remainingInLaneRoleUnits: 2 }).action, 'DEAD_CUT');
	assert.equal(warm.decideWarmLaneAction({ role: 'builder', ctxTokens: 110000, remainingInLaneRoleUnits: 2 }).action, 'ROTATE_CAPSULE');
	assert.equal(warm.decideWarmLaneAction({ role: 'builder', ctxTokens: 50000, lastUnitRetried: true, remainingInLaneRoleUnits: 2 }).action, 'ROTATE_CAPSULE');
	assert.equal(warm.decideWarmLaneAction({ role: 'tester', provider: 'agy', ctxTokens: 50000, idleMs: 5 * 60 * 1000 + 1, remainingInLaneRoleUnits: 2 }).action, 'ROTATE_CAPSULE');
	assert.equal(warm.decideWarmLaneAction({ role: 'builder', provider: 'claude', ctxTokens: 50000, idleMs: 40.5 * 60 * 1000 + 1, remainingInLaneRoleUnits: 2 }).action, 'ROTATE_CAPSULE');
	assert.equal(warm.decideWarmLaneAction({ role: 'builder', provider: 'claude', ctxTokens: 50000, pingsSent: 9, remainingInLaneRoleUnits: 2 }).action, 'ROTATE_CAPSULE');
	assert.equal(warm.decideWarmLaneAction({ role: 'builder', provider: 'claude', ctxTokens: 50000, capsuleTokens: 15900, remainingTurns: 2, remainingInLaneRoleUnits: 2, idleMs: 60000, pingsSent: 1 }).action, 'KEEP_WARM');

	// 4. Live caller wiring warm.mjs -> cache-keeper.mjs + rollback latch (both evt-0401-rollback.json and g8-golden-rollback.json).
	const common = kitTemp.makeTemp('warm-live-keeper-');
	const plan = warm.planWarmLaneKeepAlive({
		sessionId: 'sess-warm-1',
		family: 'C1M',
		provider: 'claude',
		commonDir: common,
		role: 'builder',
		ctxTokens: 50000,
		capsuleTokens: 15900,
		remainingTurns: 2,
		remainingInLaneRoleUnits: 2,
		idleMs: 240000,
		pingsSent: 1,
	});
	assert.equal(plan.action, 'KEEP_WARM');
	assert.equal(plan.keeperPlan.allow, true, `cache-keeper live call must allow fork ping: ${JSON.stringify(plan)}`);
	assert.ok(Array.isArray(plan.keeperPlan.args) && plan.keeperPlan.args.includes('--fork-session'));

	// Active evt-0401-rollback.json reverts to DEAD_CUT / cold mode.
	fs.writeFileSync(path.join(common, 'evt-0401-rollback.json'), JSON.stringify({ active: true, reason: 'revert', at: new Date().toISOString() }) + '\n');
	assert.equal(warm.readWarmLaneRollbackLatch(common).active, true);
	const rolled = warm.planWarmLaneKeepAlive({ sessionId: 'sess-warm-1', family: 'C1M', commonDir: common, role: 'builder', ctxTokens: 50000, remainingInLaneRoleUnits: 2 });
	assert.equal(rolled.action, 'DEAD_CUT');
	assert.equal(rolled.coldMode, true);
});


// why: catches verifies warm.mjs keep-alive CLI subcommand invokes cache-keeper.mjs live path
test('warm.mjs keep-alive CLI subcommand returns keep-alive plan JSON', () => {
	const r = spawnSync(process.execPath, [path.resolve('user/kit-tools/warm.mjs'), 'keep-alive', '--role', 'builder', '--tokens', '40000', '--remaining-units', '1'], { encoding: 'utf8' });
	assert.equal(r.status, 0, r.stdout + r.stderr);
	const out = JSON.parse(r.stdout.trim());
	assert.equal(out.action, 'KEEP_WARM');
	assert.ok(out.keeperPlan && typeof out.keeperPlan === 'object');
});

// why: catches keep-alive exiting 0 on a latch hook fault, giving non-Claude providers Claude --fork-session args, or accepting NaN flags
test('warm.mjs keep-alive exits 2 on a latch fault or bad numeric flag, and a non-Claude provider gets no fork-session args', () => {
	const run = (args) => spawnSync(process.execPath, [WARM, 'keep-alive', ...args], { encoding: 'utf8' });
	const common = kitTemp.makeTemp('warm-keepalive-fault-');

	// A latch that is a folder, not a file, is a hook fault: exit 2.
	fs.mkdirSync(path.join(common, 'evt-0401-rollback.json'));
	const fault = run(['--common', common, '--role', 'builder', '--tokens', '40000', '--remaining-units', '2']);
	assert.equal(fault.status, 2, `latch hook fault must exit 2: ${fault.stdout}${fault.stderr}`);
	fs.rmSync(path.join(common, 'evt-0401-rollback.json'), { recursive: true, force: true });

	// Non-Claude provider with no --family: ACP transport, never Claude fork-session ping args.
	const agy = run(['--common', common, '--provider', 'agy', '--role', 'builder', '--tokens', '40000', '--remaining-units', '2', '--idle-ms', '60000']);
	assert.equal(agy.status, 0, agy.stdout + agy.stderr);
	const agyOut = JSON.parse(agy.stdout.trim());
	const agyArgs = (agyOut.keeperPlan && agyOut.keeperPlan.args) || [];
	assert.equal(agyArgs.includes('--fork-session'), false, `non-Claude provider must not get --fork-session: ${agy.stdout}`);

	// Numeric flags must be finite and >= 0.
	for (const bad of [['--tokens', 'abc'], ['--idle-ms', '-5'], ['--pings', 'NaN'], ['--capsule-tokens', 'Infinity']]) {
		const r = run(['--common', common, '--role', 'builder', ...bad]);
		assert.equal(r.status, 2, `${bad.join(' ')} must exit 2: ${r.stdout}${r.stderr}`);
	}
});
