// U2 (build 1, v1.52.0): the process-tier pause valve in guard.cjs. A hold whose tier is "process" (holds.json, in the
// Claude folder's kit-hooks) counts a strike per repeated call in <git common dir>/kit-process-strikes.json, and the
// third strike writes an owner-yes pause card instead of letting the loop go on. The held user hook here is an
// old-shape call-cap.cjs that always denies, so the strike path is the only thing the cases differ in.
import { test } from './harness.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawnSync } from 'node:child_process';
import kitTemp from '../project/.claude/kit-temp.cjs';

kitTemp.sessionRoot();

// The time of now, read from the stamp a file just written got, so no test here reads the clock (round zero's rule).
const stampNow = (dir) => {
	const file = path.join(dir, 'stamp-now');
	fs.writeFileSync(file, '');
	return fs.statSync(file).mtime.toISOString();
};

// why: guards rule:outward-acts (a third strike on a process-tier hold writes the owner-yes pause card, never a silent allow) (U2)
test('strike 3 on one process-tier hold writes the owner-yes pause card and keeps denying', () => {
	const root = kitTemp.makeTemp('valve-');
	try {
		const src = path.resolve('project/.claude');
		const guards = path.join(root, 'g');
		const repo = path.join(root, 'repo');
		const hooks = path.join(root, 'cfg', 'kit-hooks');
		fs.mkdirSync(guards);
		fs.mkdirSync(repo);
		fs.mkdirSync(hooks, { recursive: true });
		for (const f of fs.readdirSync(src)) if (f.endsWith('.cjs')) fs.copyFileSync(path.join(src, f), path.join(guards, f));
		assert.equal(spawnSync('git', ['init', '-q', '-b', 'main'], { cwd: repo }).status, 0, 'git init');
		const hold = 'process.stdout.write(JSON.stringify({hookSpecificOutput:{hookEventName:"PreToolUse",permissionDecision:"deny",permissionDecisionReason:"cap held"}}));';
		fs.writeFileSync(path.join(hooks, 'call-cap.cjs'), hold);
		fs.writeFileSync(path.join(hooks, 'holds.json'), JSON.stringify({ holds: [{ id: 'call-cap', hook: 'call-cap.cjs', mode: 'enforce', tier: 'process' }] }));
		fs.writeFileSync(path.join(root, 'cfg', 'kit-install.json'), JSON.stringify({ files: { 'kit-hooks/call-cap.cjs': crypto.createHash('sha256').update(hold).digest('hex') } }));
		const call = (sid) => {
			const input = { hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command: 'echo hi' }, cwd: repo, session_id: sid };
			const r = spawnSync(process.execPath, [path.join(guards, 'guard.cjs')], { input: JSON.stringify(input), encoding: 'utf8', env: { ...process.env, CLAUDE_CONFIG_DIR: path.join(root, 'cfg'), KIT_CLAUDE_HOME: path.join(root, 'cfg') } });
			assert.equal(r.status, 0, r.stderr);
			return r.stdout ? JSON.parse(r.stdout).hookSpecificOutput : {};
		};
		for (let n = 1; n <= 2; n++) {
			const out = call('sess-a');
			assert.equal(out.permissionDecision, 'deny', `strike ${n}`);
			assert.match(out.permissionDecisionReason, /cap held/, `strike ${n} keeps the hold's own reason`);
			assert.doesNotMatch(out.permissionDecisionReason, /pause card/i, `strike ${n} is no card yet`);
		}
		const third = call('sess-a');
		assert.equal(third.permissionDecision, 'deny');
		// The card: names the owner-yes and the hold; carries no rule or skill prose.
		assert.match(third.permissionDecisionReason, /^Owner's yes needed: a pause card: /);
		assert.match(third.permissionDecisionReason, /owner-yes/);
		assert.match(third.permissionDecisionReason, /call-cap/);
		assert.doesNotMatch(third.permissionDecisionReason, /rule:|skill/i);
		const strikes = JSON.parse(fs.readFileSync(path.join(repo, '.git', 'kit-process-strikes.json'), 'utf8'));
		assert.deepEqual(Object.values(strikes), [3]);
		assert.match(Object.keys(strikes)[0], /^[0-9a-f]{64}$/);
		const log = path.join(repo, '.git', 'kit-guard-open.log');
		assert.ok(fs.existsSync(log), 'the card is logged in kit-guard-open.log');
		const rows = fs.readFileSync(log, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));
		assert.ok(rows.some((x) => x.kind === 'pause-card' && x.holdId === 'call-cap'), 'a pause-card row names the hold');
		assert.equal(call('sess-a').permissionDecision, 'deny', 'a fourth call is still never a silent allow');
	} finally {
		fs.rmSync(root, { recursive: true, force: true });
	}
});

// why: guards rule:outward-acts (a security or high tier hold never counts a strike, so only process holds reach the valve) (U2)
test('a security or high tier hold is never counted as a strike, a process tier hold is', () => {
	const root = kitTemp.makeTemp('valve-');
	try {
		const src = path.resolve('project/.claude');
		const guards = path.join(root, 'g');
		const repo = path.join(root, 'repo');
		const hooks = path.join(root, 'cfg', 'kit-hooks');
		fs.mkdirSync(guards);
		fs.mkdirSync(repo);
		fs.mkdirSync(hooks, { recursive: true });
		for (const f of fs.readdirSync(src)) if (f.endsWith('.cjs')) fs.copyFileSync(path.join(src, f), path.join(guards, f));
		assert.equal(spawnSync('git', ['init', '-q', '-b', 'main'], { cwd: repo }).status, 0, 'git init');
		const hold = 'process.stdout.write(JSON.stringify({hookSpecificOutput:{hookEventName:"PreToolUse",permissionDecision:"deny",permissionDecisionReason:"cap held"}}));';
		fs.writeFileSync(path.join(hooks, 'call-cap.cjs'), hold);
		fs.writeFileSync(path.join(root, 'cfg', 'kit-install.json'), JSON.stringify({ files: { 'kit-hooks/call-cap.cjs': crypto.createHash('sha256').update(hold).digest('hex') } }));
		const tier = (t) => fs.writeFileSync(path.join(hooks, 'holds.json'), JSON.stringify({ holds: [{ id: 'call-cap', hook: 'call-cap.cjs', mode: 'enforce', tier: t }] }));
		const call = (sid) => {
			const input = { hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command: 'echo hi' }, cwd: repo, session_id: sid };
			const r = spawnSync(process.execPath, [path.join(guards, 'guard.cjs')], { input: JSON.stringify(input), encoding: 'utf8', env: { ...process.env, CLAUDE_CONFIG_DIR: path.join(root, 'cfg'), KIT_CLAUDE_HOME: path.join(root, 'cfg') } });
			assert.equal(r.status, 0, r.stderr);
			return r.stdout ? JSON.parse(r.stdout).hookSpecificOutput : {};
		};
		const file = path.join(repo, '.git', 'kit-process-strikes.json');
		for (const t of ['security', 'high']) {
			tier(t);
			for (let n = 1; n <= 4; n++) {
				const out = call('sess-a');
				assert.equal(out.permissionDecision, 'deny', `${t} call ${n}`);
				assert.doesNotMatch(out.permissionDecisionReason, /pause card/i, `${t} call ${n}`);
			}
			assert.equal(fs.existsSync(file), false, `a ${t} hold writes no strike`);
		}
		// Control: the same call under tier process does count.
		tier('process');
		call('sess-a');
		assert.ok(fs.existsSync(file), 'a process hold writes its strike');
		assert.deepEqual(Object.values(JSON.parse(fs.readFileSync(file, 'utf8'))), [1]);
	} finally {
		fs.rmSync(root, { recursive: true, force: true });
	}
});

// why: guard proof: it catches an empty session_id or a subagent call getting a retry loop instead of an immediate pause card (U2)
test('a process-tier hold on a call from a subagent is denied at once with the card', () => {
	const root = kitTemp.makeTemp('valve-');
	try {
		const src = path.resolve('project/.claude');
		const guards = path.join(root, 'g');
		const repo = path.join(root, 'repo');
		const hooks = path.join(root, 'cfg', 'kit-hooks');
		fs.mkdirSync(guards);
		fs.mkdirSync(repo);
		fs.mkdirSync(hooks, { recursive: true });
		for (const f of fs.readdirSync(src)) if (f.endsWith('.cjs')) fs.copyFileSync(path.join(src, f), path.join(guards, f));
		assert.equal(spawnSync('git', ['init', '-q', '-b', 'main'], { cwd: repo }).status, 0, 'git init');
		const hold = 'process.stdout.write(JSON.stringify({hookSpecificOutput:{hookEventName:"PreToolUse",permissionDecision:"deny",permissionDecisionReason:"cap held"}}));';
		fs.writeFileSync(path.join(hooks, 'call-cap.cjs'), hold);
		fs.writeFileSync(path.join(hooks, 'holds.json'), JSON.stringify({ holds: [{ id: 'call-cap', hook: 'call-cap.cjs', mode: 'enforce', tier: 'process' }] }));
		fs.writeFileSync(path.join(root, 'cfg', 'kit-install.json'), JSON.stringify({ files: { 'kit-hooks/call-cap.cjs': crypto.createHash('sha256').update(hold).digest('hex') } }));
		const call = (extra) => {
			const input = { hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command: 'echo hi' }, cwd: repo, ...extra };
			const r = spawnSync(process.execPath, [path.join(guards, 'guard.cjs')], { input: JSON.stringify(input), encoding: 'utf8', env: { ...process.env, CLAUDE_CONFIG_DIR: path.join(root, 'cfg'), KIT_CLAUDE_HOME: path.join(root, 'cfg') } });
			assert.equal(r.status, 0, r.stderr);
			return r.stdout ? JSON.parse(r.stdout).hookSpecificOutput : {};
		};
		const file = path.join(repo, '.git', 'kit-process-strikes.json');
		for (const extra of [{ agent_id: 'a1', agent_type: 'builder', session_id: 'sess-a' }]) {
			const out = call(extra);
			assert.equal(out.permissionDecision, 'deny', JSON.stringify(extra));
			assert.match(out.permissionDecisionReason, /^Hand back: .*a pause card/, `${JSON.stringify(extra)} gets the card on the first call`);
			assert.equal(fs.existsSync(file), false, `${JSON.stringify(extra)} is never counted`);
		}
		// Control: a normal session's first call is the plain hold and one strike.
		const first = call({ session_id: 'sess-a' });
		assert.doesNotMatch(first.permissionDecisionReason, /pause card/i);
		assert.deepEqual(Object.values(JSON.parse(fs.readFileSync(file, 'utf8'))), [1]);
	} finally {
		fs.rmSync(root, { recursive: true, force: true });
	}
});

// why: guards rule:outward-acts (repeat: rotating session_id must not reset the strike count, so the key leaves it out) (U2)
test('repeat: the strike key ignores session_id, so new session ids still reach strike 3', () => {
	const root = kitTemp.makeTemp('valve-');
	try {
		const src = path.resolve('project/.claude');
		const guards = path.join(root, 'g');
		const repo = path.join(root, 'repo');
		const hooks = path.join(root, 'cfg', 'kit-hooks');
		fs.mkdirSync(guards);
		fs.mkdirSync(repo);
		fs.mkdirSync(hooks, { recursive: true });
		for (const f of fs.readdirSync(src)) if (f.endsWith('.cjs')) fs.copyFileSync(path.join(src, f), path.join(guards, f));
		assert.equal(spawnSync('git', ['init', '-q', '-b', 'main'], { cwd: repo }).status, 0, 'git init');
		const hold = 'process.stdout.write(JSON.stringify({hookSpecificOutput:{hookEventName:"PreToolUse",permissionDecision:"deny",permissionDecisionReason:"cap held"}}));';
		fs.writeFileSync(path.join(hooks, 'call-cap.cjs'), hold);
		fs.writeFileSync(path.join(hooks, 'holds.json'), JSON.stringify({ holds: [{ id: 'call-cap', hook: 'call-cap.cjs', mode: 'enforce', tier: 'process' }] }));
		fs.writeFileSync(path.join(root, 'cfg', 'kit-install.json'), JSON.stringify({ files: { 'kit-hooks/call-cap.cjs': crypto.createHash('sha256').update(hold).digest('hex') } }));
		const call = (sid) => {
			const input = { hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command: 'echo hi' }, cwd: repo, session_id: sid };
			const r = spawnSync(process.execPath, [path.join(guards, 'guard.cjs')], { input: JSON.stringify(input), encoding: 'utf8', env: { ...process.env, CLAUDE_CONFIG_DIR: path.join(root, 'cfg'), KIT_CLAUDE_HOME: path.join(root, 'cfg') } });
			assert.equal(r.status, 0, r.stderr);
			return r.stdout ? JSON.parse(r.stdout).hookSpecificOutput : {};
		};
		assert.doesNotMatch(call('sess-a').permissionDecisionReason, /pause card/i);
		assert.doesNotMatch(call('sess-b').permissionDecisionReason, /pause card/i);
		assert.match(call('sess-c').permissionDecisionReason, /^Owner's yes needed: a pause card: /, 'the third call, from a third session id, is strike 3');
		const strikes = JSON.parse(fs.readFileSync(path.join(repo, '.git', 'kit-process-strikes.json'), 'utf8'));
		assert.deepEqual(Object.values(strikes), [3], 'one key for the three session ids');
		assert.match(call('sess-d').permissionDecisionReason, /^Owner's yes needed: a pause card: /, 'a fourth new id stays on the card');
	} finally {
		fs.rmSync(root, { recursive: true, force: true });
	}
});

// why: guard proof: it catches an unreadable strike file letting the call through instead of holding it with a logged row (U2)
test('fail-closed: an unreadable strike file holds the call with the card and writes a log row', () => {
	const root = kitTemp.makeTemp('valve-');
	try {
		const src = path.resolve('project/.claude');
		const guards = path.join(root, 'g');
		const repo = path.join(root, 'repo');
		const hooks = path.join(root, 'cfg', 'kit-hooks');
		fs.mkdirSync(guards);
		fs.mkdirSync(repo);
		fs.mkdirSync(hooks, { recursive: true });
		for (const f of fs.readdirSync(src)) if (f.endsWith('.cjs')) fs.copyFileSync(path.join(src, f), path.join(guards, f));
		assert.equal(spawnSync('git', ['init', '-q', '-b', 'main'], { cwd: repo }).status, 0, 'git init');
		const hold = 'process.stdout.write(JSON.stringify({hookSpecificOutput:{hookEventName:"PreToolUse",permissionDecision:"deny",permissionDecisionReason:"cap held"}}));';
		fs.writeFileSync(path.join(hooks, 'call-cap.cjs'), hold);
		fs.writeFileSync(path.join(hooks, 'holds.json'), JSON.stringify({ holds: [{ id: 'call-cap', hook: 'call-cap.cjs', mode: 'enforce', tier: 'process' }] }));
		fs.writeFileSync(path.join(root, 'cfg', 'kit-install.json'), JSON.stringify({ files: { 'kit-hooks/call-cap.cjs': crypto.createHash('sha256').update(hold).digest('hex') } }));
		// A folder where the strike file belongs cannot be read as a file, on every platform.
		fs.mkdirSync(path.join(repo, '.git', 'kit-process-strikes.json'));
		const input = { hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command: 'echo hi' }, cwd: repo, session_id: 'sess-a' };
		const r = spawnSync(process.execPath, [path.join(guards, 'guard.cjs')], { input: JSON.stringify(input), encoding: 'utf8', env: { ...process.env, CLAUDE_CONFIG_DIR: path.join(root, 'cfg'), KIT_CLAUDE_HOME: path.join(root, 'cfg') } });
		assert.equal(r.status, 0, r.stderr);
		const out = JSON.parse(r.stdout).hookSpecificOutput;
		assert.equal(out.permissionDecision, 'deny');
		assert.match(out.permissionDecisionReason, /^Owner's yes needed: a pause card: /);
		const log = path.join(repo, '.git', 'kit-guard-open.log');
		assert.ok(fs.existsSync(log), 'the unreadable strike file is logged in kit-guard-open.log');
		const rows = fs.readFileSync(log, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));
		assert.ok(rows.some((x) => /strike file/i.test(x.cause || '')), 'a row names the strike file as the cause');
	} finally {
		fs.rmSync(root, { recursive: true, force: true });
	}
});

// why: guard proof: it catches a strike key built from the hold alone, so two different commands wrongly share one count (U2)
test('the strike key holds the canonical args: echo a twice and echo b once count 2 and 1, with no card', () => {
	const root = kitTemp.makeTemp('valve-');
	try {
		const src = path.resolve('project/.claude');
		const guards = path.join(root, 'g');
		const repo = path.join(root, 'repo');
		const hooks = path.join(root, 'cfg', 'kit-hooks');
		fs.mkdirSync(guards);
		fs.mkdirSync(repo);
		fs.mkdirSync(hooks, { recursive: true });
		for (const f of fs.readdirSync(src)) if (f.endsWith('.cjs')) fs.copyFileSync(path.join(src, f), path.join(guards, f));
		assert.equal(spawnSync('git', ['init', '-q', '-b', 'main'], { cwd: repo }).status, 0, 'git init');
		const hold = 'process.stdout.write(JSON.stringify({hookSpecificOutput:{hookEventName:"PreToolUse",permissionDecision:"deny",permissionDecisionReason:"cap held"}}));';
		fs.writeFileSync(path.join(hooks, 'call-cap.cjs'), hold);
		fs.writeFileSync(path.join(hooks, 'holds.json'), JSON.stringify({ holds: [{ id: 'call-cap', hook: 'call-cap.cjs', mode: 'enforce', tier: 'process' }] }));
		fs.writeFileSync(path.join(root, 'cfg', 'kit-install.json'), JSON.stringify({ files: { 'kit-hooks/call-cap.cjs': crypto.createHash('sha256').update(hold).digest('hex') } }));
		const call = (command) => {
			const input = { hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command }, cwd: repo, session_id: 'sess-a' };
			const r = spawnSync(process.execPath, [path.join(guards, 'guard.cjs')], { input: JSON.stringify(input), encoding: 'utf8', env: { ...process.env, CLAUDE_CONFIG_DIR: path.join(root, 'cfg'), KIT_CLAUDE_HOME: path.join(root, 'cfg') } });
			assert.equal(r.status, 0, r.stderr);
			return r.stdout ? JSON.parse(r.stdout).hookSpecificOutput : {};
		};
		for (const command of ['echo a', 'echo a', 'echo b']) {
			const out = call(command);
			assert.equal(out.permissionDecision, 'deny', command);
			assert.doesNotMatch(out.permissionDecisionReason, /pause card/i, command);
		}
		const file = path.join(repo, '.git', 'kit-process-strikes.json');
		assert.ok(fs.existsSync(file), 'the strikes are written');
		assert.deepEqual(Object.values(JSON.parse(fs.readFileSync(file, 'utf8'))).sort(), [1, 2]);
	} finally {
		fs.rmSync(root, { recursive: true, force: true });
	}
});

// why: guard proof: it catches a hook shared by two holds counting its strikes against the wrong hold, so a process hold never pauses (U2)
test('two holds sharing one hook file: the deny names its hold by kitHold, and only the process one reaches the card', () => {
	const root = kitTemp.makeTemp('valve-');
	try {
		const src = path.resolve('project/.claude');
		const guards = path.join(root, 'g');
		const repo = path.join(root, 'repo');
		const hooks = path.join(root, 'cfg', 'kit-hooks');
		fs.mkdirSync(guards);
		fs.mkdirSync(repo);
		fs.mkdirSync(hooks, { recursive: true });
		for (const f of fs.readdirSync(src)) if (f.endsWith('.cjs')) fs.copyFileSync(path.join(src, f), path.join(guards, f));
		assert.equal(spawnSync('git', ['init', '-q', '-b', 'main'], { cwd: repo }).status, 0, 'git init');
		// One hook file (call-cap.cjs is a file the guard loads) that answers for two holds, naming the hold in kitHold.
		const hold = 'const i=JSON.parse(require("fs").readFileSync(0,"utf8"));const id=/proc/.test(i.tool_input.command)?"b-proc":"a-high";process.stdout.write(JSON.stringify({kitHold:id,hookSpecificOutput:{hookEventName:"PreToolUse",permissionDecision:"deny",permissionDecisionReason:"cap held"}}));';
		fs.writeFileSync(path.join(hooks, 'call-cap.cjs'), hold);
		fs.writeFileSync(path.join(hooks, 'holds.json'), JSON.stringify({ holds: [{ id: 'a-high', hook: 'call-cap.cjs', mode: 'enforce', tier: 'high' }, { id: 'b-proc', hook: 'call-cap.cjs', mode: 'enforce', tier: 'process' }] }));
		fs.writeFileSync(path.join(root, 'cfg', 'kit-install.json'), JSON.stringify({ files: { 'kit-hooks/call-cap.cjs': crypto.createHash('sha256').update(hold).digest('hex') } }));
		const call = (command) => {
			const input = { hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command }, cwd: repo, session_id: 'sess-a' };
			const r = spawnSync(process.execPath, [path.join(guards, 'guard.cjs')], { input: JSON.stringify(input), encoding: 'utf8', env: { ...process.env, CLAUDE_CONFIG_DIR: path.join(root, 'cfg'), KIT_CLAUDE_HOME: path.join(root, 'cfg') } });
			assert.equal(r.status, 0, r.stderr);
			return r.stdout ? JSON.parse(r.stdout).hookSpecificOutput : {};
		};
		// Control: the high hold, asked four times, is never a card.
		for (let n = 1; n <= 4; n++) assert.doesNotMatch(call('echo high').permissionDecisionReason, /pause card/i, `a-high call ${n}`);
		assert.doesNotMatch(call('echo proc').permissionDecisionReason, /pause card/i, 'b-proc strike 1');
		assert.doesNotMatch(call('echo proc').permissionDecisionReason, /pause card/i, 'b-proc strike 2');
		const third = call('echo proc');
		assert.equal(third.permissionDecision, 'deny');
		assert.match(third.permissionDecisionReason, /^Owner's yes needed: a pause card: /, 'strike 3 of the process hold is the card');
		assert.match(third.permissionDecisionReason, /b-proc/);
	} finally {
		fs.rmSync(root, { recursive: true, force: true });
	}
});

// why: guard proof: it catches the pause card refusing the owner's own pop-up yes, or a subagent borrowing that yes (U2)
test('after strike 3 a 4th call carrying the owner pop-up yes is let through, and the same call from an agent is still the card', () => {
	const root = kitTemp.makeTemp('valve-');
	try {
		const src = path.resolve('project/.claude');
		const guards = path.join(root, 'g');
		const repo = path.join(root, 'repo');
		const cfg = path.join(root, 'cfg');
		const hooks = path.join(cfg, 'kit-hooks');
		fs.mkdirSync(guards);
		fs.mkdirSync(repo);
		fs.mkdirSync(hooks, { recursive: true });
		for (const f of fs.readdirSync(src)) if (f.endsWith('.cjs')) fs.copyFileSync(path.join(src, f), path.join(guards, f));
		assert.equal(spawnSync('git', ['init', '-q', '-b', 'main'], { cwd: repo }).status, 0, 'git init');
		const hold = 'process.stdout.write(JSON.stringify({hookSpecificOutput:{hookEventName:"PreToolUse",permissionDecision:"deny",permissionDecisionReason:"cap held"}}));';
		fs.writeFileSync(path.join(hooks, 'call-cap.cjs'), hold);
		fs.writeFileSync(path.join(hooks, 'holds.json'), JSON.stringify({ holds: [{ id: 'call-cap', hook: 'call-cap.cjs', mode: 'enforce', tier: 'process' }] }));
		fs.writeFileSync(path.join(cfg, 'kit-install.json'), JSON.stringify({ files: { 'kit-hooks/call-cap.cjs': crypto.createHash('sha256').update(hold).digest('hex') } }));
		const transcript = path.join(cfg, 'projects', 'proj', 'sess-a.jsonl');
		const call = (extra) => {
			const input = { hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command: 'echo hi' }, cwd: repo, session_id: 'sess-a', transcript_path: transcript, tool_use_id: 'toolu_fourth', ...extra };
			const r = spawnSync(process.execPath, [path.join(guards, 'guard.cjs')], { input: JSON.stringify(input), encoding: 'utf8', env: { ...process.env, CLAUDE_CONFIG_DIR: cfg, KIT_CLAUDE_HOME: cfg } });
			assert.equal(r.status, 0, r.stderr);
			return r.stdout ? JSON.parse(r.stdout).hookSpecificOutput : {};
		};
		for (let n = 1; n <= 2; n++) assert.doesNotMatch(call({}).permissionDecisionReason, /pause card/i, `strike ${n}`);
		assert.match(call({}).permissionDecisionReason, /^Owner's yes needed: a pause card: /, 'strike 3');
		// The owner taps Yes on a pop-up quoting the act, written the way Claude Code writes it. Its time is the clock of
		// the folder just made, so the yes is fresh without the test reading a clock.
		fs.mkdirSync(path.dirname(transcript), { recursive: true });
		const at = fs.statSync(path.dirname(transcript)).mtime.toISOString();
		const question = 'May I run this in Bash: `echo hi`?';
		const questions = [{ question, header: 'Owner yes', multiSelect: false, options: [{ label: 'Yes', description: '' }, { label: 'No', description: '' }] }];
		fs.writeFileSync(transcript, [
			{ type: 'assistant', isSidechain: false, timestamp: at, message: { content: [{ type: 'tool_use', id: 'toolu_ask', name: 'AskUserQuestion', input: { questions } }] } },
			{ type: 'user', isSidechain: false, timestamp: at, permissionDecision: { decision: 'accept', source: 'user_temporary' }, toolUseResult: { questions, answers: { [question]: 'Yes' } }, message: { content: [{ type: 'tool_result', tool_use_id: 'toolu_ask', content: 'answered' }] } },
		].map((l) => JSON.stringify(l)).join('\n') + '\n');
		const agent = call({ agent_id: 'a1', agent_type: 'builder' });
		assert.equal(agent.permissionDecision, 'deny', 'a subagent never takes the owner yes');
		assert.match(agent.permissionDecisionReason, /^Hand back: .*a pause card/);
		const owner = call({});
		assert.equal(owner.permissionDecision, undefined, 'the owner yes lets the fourth call through');
	} finally {
		fs.rmSync(root, { recursive: true, force: true });
	}
});

// why: guard proof: it catches the pause card on a warm-agents or grounding hold quoting no act, so the owner's yes can never lift it (sweep S4OOR S11F1)
test('strike 3 on a held Agent, SendMessage or AskUserQuestion quotes an act the owner yes lifts once and no other act', () => {
	const root = kitTemp.makeTemp('valve-');
	try {
		const src = path.resolve('project/.claude');
		const shapes = [
			{ tool: 'Agent', hook: 'agent-model.cjs', id: 'warm-agents', input: (n) => ({ subagent_type: 'tester', description: `unit ${n}`, prompt: `Role: tester\nLane: L\nbrief ${n}` }) },
			{ tool: 'SendMessage', hook: 'agent-model.cjs', id: 'warm-agents', input: (n) => ({ to: 'a2', message: `next unit ${n}` }) },
			{ tool: 'AskUserQuestion', hook: 'grounding.cjs', id: 'grounding', input: (n) => ({ questions: [{ question: `Which way ${n}?`, header: 'h', multiSelect: false, options: [{ label: 'A', description: '' }, { label: 'B', description: '' }] }] }) },
		];
		for (const shape of shapes) {
			const dir = path.join(root, shape.tool);
			const guards = path.join(dir, 'g');
			const repo = path.join(dir, 'repo');
			const cfg = path.join(dir, 'cfg');
			const hooks = path.join(cfg, 'kit-hooks');
			fs.mkdirSync(guards, { recursive: true });
			fs.mkdirSync(repo);
			fs.mkdirSync(hooks, { recursive: true });
			for (const f of fs.readdirSync(src)) if (f.endsWith('.cjs')) fs.copyFileSync(path.join(src, f), path.join(guards, f));
			assert.equal(spawnSync('git', ['init', '-q', '-b', 'main'], { cwd: repo }).status, 0, 'git init');
			const hold = `process.stdout.write(JSON.stringify({kitHold:"${shape.id}",hookSpecificOutput:{hookEventName:"PreToolUse",permissionDecision:"deny",permissionDecisionReason:"${shape.id} held"}}));`;
			fs.writeFileSync(path.join(hooks, shape.hook), hold);
			fs.writeFileSync(path.join(hooks, 'holds.json'), JSON.stringify({ holds: [{ id: shape.id, hook: shape.hook, mode: 'enforce', tier: 'process' }] }));
			fs.writeFileSync(path.join(cfg, 'kit-install.json'), JSON.stringify({ files: { [`kit-hooks/${shape.hook}`]: crypto.createHash('sha256').update(hold).digest('hex') } }));
			const transcript = path.join(cfg, 'projects', 'proj', 'sess-a.jsonl');
			let id = 0;
			const call = (n, extra = {}) => {
				const input = { hook_event_name: 'PreToolUse', tool_name: shape.tool, tool_input: shape.input(n), cwd: repo, session_id: 'sess-a', transcript_path: transcript, tool_use_id: `toolu_${++id}`, ...extra };
				const r = spawnSync(process.execPath, [path.join(guards, 'guard.cjs')], { input: JSON.stringify(input), encoding: 'utf8', env: { ...process.env, CLAUDE_CONFIG_DIR: cfg, KIT_CLAUDE_HOME: cfg } });
				assert.equal(r.status, 0, r.stderr);
				return r.stdout ? JSON.parse(r.stdout).hookSpecificOutput : {};
			};
			const label = shape.tool;
			for (let n = 1; n <= 2; n++) assert.doesNotMatch(call('A').permissionDecisionReason, /pause card/i, `${label} strike ${n}`);
			const card = call('A');
			assert.equal(card.permissionDecision, 'deny', label);
			assert.match(card.permissionDecisionReason, /^Owner's yes needed: a pause card: /, label);
			// The card must quote the act in one code span, the way every other owner-yes hold does.
			const span = /one code span: `([^`]+)`/.exec(card.permissionDecisionReason);
			assert.ok(span, `${label}: the card quotes the held act in one code span: ${card.permissionDecisionReason}`);
			const act = span[1];
			// The owner taps Yes on a pop-up quoting that act.
			fs.mkdirSync(path.dirname(transcript), { recursive: true });
			const at = stampNow(path.dirname(transcript));
			const question = `May I run this in ${shape.tool}: \`${act}\`?`;
			const questions = [{ question, header: 'Owner yes', multiSelect: false, options: [{ label: 'Yes', description: '' }, { label: 'No', description: '' }] }];
			fs.writeFileSync(transcript, [
				{ type: 'assistant', isSidechain: false, timestamp: at, message: { content: [{ type: 'tool_use', id: 'toolu_ask', name: 'AskUserQuestion', input: { questions } }] } },
				{ type: 'user', isSidechain: false, timestamp: at, permissionDecision: { decision: 'accept', source: 'user_temporary' }, toolUseResult: { questions, answers: { [question]: 'Yes' } }, message: { content: [{ type: 'tool_result', tool_use_id: 'toolu_ask', content: 'answered' }] } },
			].map((l) => JSON.stringify(l)).join('\n') + '\n');
			// A subagent never takes the yes.
			const agent = call('A', { agent_id: 'a1', agent_type: 'builder' });
			assert.equal(agent.permissionDecision, 'deny', `${label}: a subagent never takes the owner yes`);
			assert.match(agent.permissionDecisionReason, /^Hand back: /, label);
			// A different act reaches its own strike 3 and the yes for the first act does not lift it.
			for (let n = 1; n <= 2; n++) assert.equal(call('B').permissionDecision, 'deny', `${label}: other act strike ${n}`);
			const other = call('B');
			assert.equal(other.permissionDecision, 'deny', `${label}: a yes for one act never lifts a different act`);
			assert.match(other.permissionDecisionReason, /^Owner's yes needed: a pause card: /, label);
			// The exact act is lifted once.
			assert.equal(call('A').permissionDecision, undefined, `${label}: the owner yes on the exact act lifts the hold`);
			assert.equal(call('A').permissionDecision, 'deny', `${label}: a second call is held again`);
			assert.equal(call('A').permissionDecision, 'deny', `${label}: still held on the next call`);
			const again = call('A');
			assert.equal(again.permissionDecision, 'deny', `${label}: the spent yes lifts nothing a second time`);
			assert.match(again.permissionDecisionReason, /^Owner's yes needed: a pause card: /, `${label}: the card is back`);
		}
	} finally {
		fs.rmSync(root, { recursive: true, force: true });
	}
});

// why: guard proof: it catches a lifted warm-agents deny skipping the sweep-lock ticket row, so one finding ticket can spawn twice (sweep S4F1)
test('a warm-agents spawn lifted by the owner yes still writes its sweep ticket row', () => {
	const root = kitTemp.makeTemp('valve-');
	try {
		const src = path.resolve('project/.claude');
		const hookSrc = path.resolve('user/kit-hooks');
		const guards = path.join(root, 'g');
		const repo = path.join(root, 'repo');
		const cfg = path.join(root, 'cfg');
		const hooks = path.join(cfg, 'kit-hooks');
		fs.mkdirSync(guards);
		fs.mkdirSync(repo);
		fs.mkdirSync(hooks, { recursive: true });
		fs.mkdirSync(path.join(cfg, 'kit-tools'));
		for (const f of fs.readdirSync(src)) if (f.endsWith('.cjs')) fs.copyFileSync(path.join(src, f), path.join(guards, f));
		for (const f of ['agent-model.cjs', 'hold-mode.cjs', 'holds.json', 'safe-spawn.cjs', 'hook-error.cjs']) if (fs.existsSync(path.join(hookSrc, f))) fs.copyFileSync(path.join(hookSrc, f), path.join(hooks, f));
		fs.copyFileSync(path.resolve('user/kit-tools/warm.mjs'), path.join(cfg, 'kit-tools', 'warm.mjs'));
		assert.equal(fs.existsSync(path.resolve('user/kit-tools/tool-helpers.cjs')), true, 'missing tool-helpers.cjs');
		fs.copyFileSync(path.resolve('user/kit-tools/tool-helpers.cjs'), path.join(cfg, 'kit-tools', 'tool-helpers.cjs'));
		const files = {};
		for (const f of fs.readdirSync(hooks)) files[`kit-hooks/${f}`] = crypto.createHash('sha256').update(fs.readFileSync(path.join(hooks, f))).digest('hex');
		fs.writeFileSync(path.join(cfg, 'kit-install.json'), JSON.stringify({ files }));
		const git = (args) => {
			const r = spawnSync('git', args, { cwd: repo, encoding: 'utf8', env: { ...process.env, GIT_AUTHOR_NAME: 'T', GIT_AUTHOR_EMAIL: 't@example.com', GIT_COMMITTER_NAME: 'T', GIT_COMMITTER_EMAIL: 't@example.com' } });
			assert.equal(r.status, 0, `git ${args.join(' ')}: ${r.stderr}`);
			return r.stdout.trim();
		};
		git(['init', '-q', '-b', 'main']);
		fs.writeFileSync(path.join(repo, 'VERSION'), '1.51.4\n');
		git(['add', '-A']);
		git(['commit', '-q', '-m', 'start']);
		const common = git(['rev-parse', '--path-format=absolute', '--git-common-dir']);
		fs.writeFileSync(git(['rev-parse', '--path-format=absolute', '--git-path', 'kit-unit-files.txt']), 'tests/escape-valve.test.mjs\n');
		fs.mkdirSync(path.join(repo, 'docs', 'builds'), { recursive: true });
		fs.writeFileSync(path.join(repo, 'docs', 'builds', '1.51.4.closeout.json'), JSON.stringify({ version: '1.51.4', head: 'abc', findings: [{ id: 'F1', severity: 'high', security: false, owner: false }], tickets: ['F1'] }));
		fs.writeFileSync(path.join(common, 'kit-sweep-approvals.jsonl'), [{ kind: 'decision', contract: 'c.json', branch: 'main', head: git(['rev-parse', 'HEAD']), time: stampNow(common) }, { kind: 'outcome', contract: 'c.json', findings: 1, real: 1, duplicates: 0, tokens: 100, budget: 1000 }].map((l) => JSON.stringify(l)).join('\n') + '\n');
		// An open tester of lane L under the warm limit holds a fresh spawn of that lane.
		const transcript = path.join(cfg, 'projects', 'proj', 'sess-a.jsonl');
		const subagents = path.join(cfg, 'projects', 'proj', 'sess-a', 'subagents');
		fs.mkdirSync(subagents, { recursive: true });
		const usage = { input_tokens: 100000, cache_read_input_tokens: 0, cache_creation_input_tokens: 0, output_tokens: 0 };
		fs.writeFileSync(path.join(subagents, 'agent-a1.jsonl'), [{ message: { role: 'user', content: 'Role: tester\nLane: L\nDo the unit.' } }, { message: { role: 'assistant', id: 'm1', usage, content: [{ type: 'text', text: 'x' }] } }].map((l) => JSON.stringify(l)).join('\n') + '\n');
		const spawn = { subagent_type: 'tester', description: 'ticket F1', prompt: 'Role: tester\nLane: L\nTicket: F1\nUnit: SB\nWrite the tests for the finding.' };
		let id = 0;
		const call = () => {
			const input = { hook_event_name: 'PreToolUse', tool_name: 'Agent', tool_input: spawn, cwd: repo, session_id: 'sess-a', transcript_path: transcript, tool_use_id: `toolu_${++id}` };
			const r = spawnSync(process.execPath, [path.join(guards, 'guard.cjs')], { input: JSON.stringify(input), encoding: 'utf8', env: { ...process.env, CLAUDE_CONFIG_DIR: cfg, KIT_CLAUDE_HOME: cfg } });
			assert.equal(r.status, 0, r.stderr);
			return r.stdout ? JSON.parse(r.stdout).hookSpecificOutput : {};
		};
		const ticketRows = () => {
			const log = path.join(common, 'kit-agent-model.log');
			return fs.existsSync(log) ? fs.readFileSync(log, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)).filter((x) => x.ticket === 'F1' && x.reason === undefined) : [];
		};
		for (let n = 1; n <= 2; n++) assert.match(call().permissionDecisionReason, /warm|open/i, `strike ${n} is the warm hold`);
		const card = call();
		assert.match(card.permissionDecisionReason || '', /^Owner's yes needed: a pause card: /, `strike 3 is the card, got ${JSON.stringify(card)}`);
		assert.equal(ticketRows().length, 0, 'a held spawn writes no ticket row');
		const span = /one code span: `([^`]+)`/.exec(card.permissionDecisionReason);
		assert.ok(span, 'the card quotes the spawn in one code span (S4OOR)');
		fs.mkdirSync(path.dirname(transcript), { recursive: true });
		const at = stampNow(path.dirname(transcript));
		const question = `May I run this in Agent: \`${span[1]}\`?`;
		const questions = [{ question, header: 'Owner yes', multiSelect: false, options: [{ label: 'Yes', description: '' }, { label: 'No', description: '' }] }];
		fs.writeFileSync(transcript, [
			{ type: 'assistant', isSidechain: false, timestamp: at, message: { content: [{ type: 'tool_use', id: 'toolu_ask', name: 'AskUserQuestion', input: { questions } }] } },
			{ type: 'user', isSidechain: false, timestamp: at, permissionDecision: { decision: 'accept', source: 'user_temporary' }, toolUseResult: { questions, answers: { [question]: 'Yes' } }, message: { content: [{ type: 'tool_result', tool_use_id: 'toolu_ask', content: 'answered' }] } },
		].map((l) => JSON.stringify(l)).join('\n') + '\n');
		assert.equal(call().permissionDecision, undefined, 'the owner yes lifts the spawn');
		assert.equal(ticketRows().length, 1, 'the lifted spawn records its ticket row, so the same ticket cannot spawn again');
	} finally {
		fs.rmSync(root, { recursive: true, force: true });
	}
});

// why: guard proof: it catches a hook with several holds being read as its first row, so a high hold listed after a process hold becomes a strike loop (sweep S4F2)
// planted: {"file":"project/.claude/guard.cjs","was":"rows.sort((a, b) => (order.indexOf(a.tier) + 1 || 99) - (order.indexOf(b.tier) + 1 || 99))[0]","to":"rows[0]"}
test('a hook with a process row and a high row and no kitHold counts no strike and never reaches the card', () => {
	const root = kitTemp.makeTemp('valve-');
	try {
		const src = path.resolve('project/.claude');
		const guards = path.join(root, 'g');
		const repo = path.join(root, 'repo');
		const hooks = path.join(root, 'cfg', 'kit-hooks');
		fs.mkdirSync(guards);
		fs.mkdirSync(repo);
		fs.mkdirSync(hooks, { recursive: true });
		for (const f of fs.readdirSync(src)) if (f.endsWith('.cjs')) fs.copyFileSync(path.join(src, f), path.join(guards, f));
		assert.equal(spawnSync('git', ['init', '-q', '-b', 'main'], { cwd: repo }).status, 0, 'git init');
		const hold = 'process.stdout.write(JSON.stringify({hookSpecificOutput:{hookEventName:"PreToolUse",permissionDecision:"deny",permissionDecisionReason:"cap held"}}));';
		fs.writeFileSync(path.join(hooks, 'call-cap.cjs'), hold);
		fs.writeFileSync(path.join(hooks, 'holds.json'), JSON.stringify({ holds: [{ id: 'x-proc', hook: 'call-cap.cjs', mode: 'enforce', tier: 'process' }, { id: 'y-high', hook: 'call-cap.cjs', mode: 'enforce', tier: 'high' }] }));
		fs.writeFileSync(path.join(root, 'cfg', 'kit-install.json'), JSON.stringify({ files: { 'kit-hooks/call-cap.cjs': crypto.createHash('sha256').update(hold).digest('hex') } }));
		const call = () => {
			const input = { hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command: 'echo hi' }, cwd: repo, session_id: 'sess-a' };
			const r = spawnSync(process.execPath, [path.join(guards, 'guard.cjs')], { input: JSON.stringify(input), encoding: 'utf8', env: { ...process.env, CLAUDE_CONFIG_DIR: path.join(root, 'cfg'), KIT_CLAUDE_HOME: path.join(root, 'cfg') } });
			assert.equal(r.status, 0, r.stderr);
			return r.stdout ? JSON.parse(r.stdout).hookSpecificOutput : {};
		};
		for (let n = 1; n <= 4; n++) {
			const out = call();
			assert.equal(out.permissionDecision, 'deny', `call ${n}`);
			assert.doesNotMatch(out.permissionDecisionReason, /pause card/i, `call ${n}: the strictest row is high, which is never a card`);
		}
		assert.equal(fs.existsSync(path.join(repo, '.git', 'kit-process-strikes.json')), false, 'no strike is written for the high tier');
	} finally {
		fs.rmSync(root, { recursive: true, force: true });
	}
});

// why: pin: the pause card and its open-log row carry the hold's own reason text (sweep S11F4)
test('the pause card and its open-log row carry the hold own reason', () => {
	const root = kitTemp.makeTemp('valve-');
	try {
		const src = path.resolve('project/.claude');
		const guards = path.join(root, 'g');
		const repo = path.join(root, 'repo');
		const hooks = path.join(root, 'cfg', 'kit-hooks');
		fs.mkdirSync(guards);
		fs.mkdirSync(repo);
		fs.mkdirSync(hooks, { recursive: true });
		for (const f of fs.readdirSync(src)) if (f.endsWith('.cjs')) fs.copyFileSync(path.join(src, f), path.join(guards, f));
		assert.equal(spawnSync('git', ['init', '-q', '-b', 'main'], { cwd: repo }).status, 0, 'git init');
		const hold = 'process.stdout.write(JSON.stringify({hookSpecificOutput:{hookEventName:"PreToolUse",permissionDecision:"deny",permissionDecisionReason:"quota zzq exceeded at 7"}}));';
		fs.writeFileSync(path.join(hooks, 'call-cap.cjs'), hold);
		fs.writeFileSync(path.join(hooks, 'holds.json'), JSON.stringify({ holds: [{ id: 'call-cap', hook: 'call-cap.cjs', mode: 'enforce', tier: 'process' }] }));
		fs.writeFileSync(path.join(root, 'cfg', 'kit-install.json'), JSON.stringify({ files: { 'kit-hooks/call-cap.cjs': crypto.createHash('sha256').update(hold).digest('hex') } }));
		let last;
		for (let n = 1; n <= 3; n++) {
			const input = { hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command: 'echo hi' }, cwd: repo, session_id: 'sess-a' };
			const r = spawnSync(process.execPath, [path.join(guards, 'guard.cjs')], { input: JSON.stringify(input), encoding: 'utf8', env: { ...process.env, CLAUDE_CONFIG_DIR: path.join(root, 'cfg'), KIT_CLAUDE_HOME: path.join(root, 'cfg') } });
			assert.equal(r.status, 0, r.stderr);
			last = JSON.parse(r.stdout).hookSpecificOutput;
		}
		assert.match(last.permissionDecisionReason, /^Owner's yes needed: a pause card: /);
		assert.match(last.permissionDecisionReason, /quota zzq exceeded at 7/, 'the card names why the hold stopped the call');
		const rows = fs.readFileSync(path.join(repo, '.git', 'kit-guard-open.log'), 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));
		const row = rows.find((x) => x.kind === 'pause-card' && x.holdId === 'call-cap');
		assert.ok(row, 'a pause-card row is written');
		assert.match(JSON.stringify(row), /quota zzq exceeded at 7/, 'the open-log row carries the hold reason');
	} finally {
		fs.rmSync(root, { recursive: true, force: true });
	}
});

// why: guard proof: it catches a main session whose hook input lacks session_id being told to "Hand back" like a subagent (sweep S11F5)
test('a main session call with no session_id gets the hold own deny worded for a lead, never the subagent hand back card', () => {
	const root = kitTemp.makeTemp('valve-');
	try {
		const src = path.resolve('project/.claude');
		const guards = path.join(root, 'g');
		const repo = path.join(root, 'repo');
		const hooks = path.join(root, 'cfg', 'kit-hooks');
		fs.mkdirSync(guards);
		fs.mkdirSync(repo);
		fs.mkdirSync(hooks, { recursive: true });
		for (const f of fs.readdirSync(src)) if (f.endsWith('.cjs')) fs.copyFileSync(path.join(src, f), path.join(guards, f));
		assert.equal(spawnSync('git', ['init', '-q', '-b', 'main'], { cwd: repo }).status, 0, 'git init');
		const hold = 'process.stdout.write(JSON.stringify({hookSpecificOutput:{hookEventName:"PreToolUse",permissionDecision:"deny",permissionDecisionReason:"cap held"}}));';
		fs.writeFileSync(path.join(hooks, 'call-cap.cjs'), hold);
		fs.writeFileSync(path.join(hooks, 'holds.json'), JSON.stringify({ holds: [{ id: 'call-cap', hook: 'call-cap.cjs', mode: 'enforce', tier: 'process' }] }));
		fs.writeFileSync(path.join(root, 'cfg', 'kit-install.json'), JSON.stringify({ files: { 'kit-hooks/call-cap.cjs': crypto.createHash('sha256').update(hold).digest('hex') } }));
		const call = (extra) => {
			const input = { hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command: 'echo hi' }, cwd: repo, ...extra };
			const r = spawnSync(process.execPath, [path.join(guards, 'guard.cjs')], { input: JSON.stringify(input), encoding: 'utf8', env: { ...process.env, CLAUDE_CONFIG_DIR: path.join(root, 'cfg'), KIT_CLAUDE_HOME: path.join(root, 'cfg') } });
			assert.equal(r.status, 0, r.stderr);
			return r.stdout ? JSON.parse(r.stdout).hookSpecificOutput : {};
		};
		for (const extra of [{}, { session_id: '' }]) {
			const out = call(extra);
			assert.equal(out.permissionDecision, 'deny', JSON.stringify(extra));
			assert.doesNotMatch(out.permissionDecisionReason, /Hand back|subagent/i, `${JSON.stringify(extra)}: a lead is not told to hand back`);
			assert.match(out.permissionDecisionReason, /cap held/, `${JSON.stringify(extra)}: the hold's own reason is kept`);
			assert.equal(fs.existsSync(path.join(repo, '.git', 'kit-process-strikes.json')), false, `${JSON.stringify(extra)} is never counted`);
		}
		// Control: a real subagent call still gets the hand back card.
		assert.match(call({ agent_id: 'a1', agent_type: 'builder', session_id: 'sess-a' }).permissionDecisionReason, /^Hand back: /);
	} finally {
		fs.rmSync(root, { recursive: true, force: true });
	}
});

// why: guard proof: it catches a builder spawn with no kit-unit-files.txt passing the spawn-time list gate (sweep S11F3)
test('a builder spawn naming a worktree with no kit-unit-files.txt is held with the list command, an isolated one passes', () => {
	const root = kitTemp.makeTemp('valve-');
	try {
		const hookDir = path.resolve('user/kit-hooks');
		const home = path.join(root, 'home');
		const config = path.join(home, '.claude');
		fs.mkdirSync(path.join(config, 'agents'), { recursive: true });
		for (const [name, model] of Object.entries({ tester: 'sonnet', builder: 'haiku', 'general-purpose': 'sonnet' })) fs.writeFileSync(path.join(config, 'agents', `${name}.md`), `---\nname: ${name}\nmodel: ${model}\n---\nrole\n`);
		const bare = path.join(root, 'bare');
		const listed = path.join(root, 'listed');
		for (const d of [bare, listed]) {
			fs.mkdirSync(d);
			assert.equal(spawnSync('git', ['init', '-q', '-b', 'main'], { cwd: d }).status, 0, 'git init');
		}
		fs.writeFileSync(path.join(listed, '.git', 'kit-unit-files.txt'), 'tests/escape-valve.test.mjs\n');
		const calls = [
			{ subagent_type: 'builder', prompt: `Role: builder\nWorktree: ${bare}\nBuild the unit.` },
			{ subagent_type: 'general-purpose', prompt: `Role: builder\nWorktree: ${bare}\nBuild the unit.` },
			{ subagent_type: 'builder', isolation: 'worktree', prompt: `Role: builder\nWorktree: ${bare}\nBuild the unit.` },
			{ subagent_type: 'builder', prompt: `Role: builder\nWorktree: ${listed}\nBuild the unit.` },
		];
		const script = "const a = JSON.parse(process.env.KIT_TEST_ARGS); const m = require(path.join(a.hookDir, 'agent-model.cjs')); process.stdout.write(JSON.stringify(a.calls.map((c) => m.check({ tool_name: 'Agent', tool_input: c, cwd: a.cwd }))));";
		const r = spawnSync(process.execPath, ['-e', `const path = require('node:path'); ${script}`], { encoding: 'utf8', env: { ...process.env, HOME: home, USERPROFILE: home, CLAUDE_CONFIG_DIR: config, KIT_CLAUDE_HOME: config, KIT_TEST_ARGS: JSON.stringify({ hookDir, calls, cwd: bare }) } });
		assert.equal(r.status, 0, r.stderr);
		const [typed, general, isolated, withList] = JSON.parse(r.stdout);
		const reason = (d) => (d && d.hookSpecificOutput && d.hookSpecificOutput.permissionDecisionReason) || '';
		for (const [name, d] of [['typed', typed], ['general', general]]) {
			assert.ok(d && d.hookSpecificOutput.permissionDecision === 'deny', `a ${name} builder spawn with no list is held, got ${JSON.stringify(d)}`);
			assert.match(reason(d), /unit-lock\.mjs" --tester --files/, `${name}: the refusal names the list command`);
		}
		assert.equal(isolated, null, 'an isolated builder spawn keeps its worktree skip');
		assert.equal(withList, null, 'a builder spawn whose worktree holds the list passes');
	} finally {
		fs.rmSync(root, { recursive: true, force: true });
	}
});

// why: guard proof: it catches a yes on spawn A lifting spawn B that shares A's first 120 characters of prompt or message (sweep SB-C2)
test('a call B sharing the first 120 characters with A is held after the owner yes on A', () => {
	const root = kitTemp.makeTemp('valve-');
	try {
		const src = path.resolve('project/.claude');
		const head = 'shared start of the brief '.repeat(6);
		assert.ok(head.length > 120, 'the shared start is longer than the 120 character excerpt');
		const shapes = [
			{ tool: 'Agent', input: (n) => ({ subagent_type: 'tester', description: 'unit', prompt: `${head}tail ${n}` }) },
			{ tool: 'SendMessage', input: (n) => ({ to: 'a2', message: `${head}tail ${n}` }) },
		];
		for (const shape of shapes) {
			const dir = path.join(root, shape.tool);
			const guards = path.join(dir, 'g');
			const repo = path.join(dir, 'repo');
			const cfg = path.join(dir, 'cfg');
			const hooks = path.join(cfg, 'kit-hooks');
			fs.mkdirSync(guards, { recursive: true });
			fs.mkdirSync(repo);
			fs.mkdirSync(hooks, { recursive: true });
			for (const f of fs.readdirSync(src)) if (f.endsWith('.cjs')) fs.copyFileSync(path.join(src, f), path.join(guards, f));
			assert.equal(spawnSync('git', ['init', '-q', '-b', 'main'], { cwd: repo }).status, 0, 'git init');
			const hold = 'process.stdout.write(JSON.stringify({kitHold:"warm-agents",hookSpecificOutput:{hookEventName:"PreToolUse",permissionDecision:"deny",permissionDecisionReason:"warm-agents held"}}));';
			fs.writeFileSync(path.join(hooks, 'agent-model.cjs'), hold);
			fs.writeFileSync(path.join(hooks, 'holds.json'), JSON.stringify({ holds: [{ id: 'warm-agents', hook: 'agent-model.cjs', mode: 'enforce', tier: 'process' }] }));
			fs.writeFileSync(path.join(cfg, 'kit-install.json'), JSON.stringify({ files: { 'kit-hooks/agent-model.cjs': crypto.createHash('sha256').update(hold).digest('hex') } }));
			const transcript = path.join(cfg, 'projects', 'proj', 'sess-a.jsonl');
			let id = 0;
			const call = (n) => {
				const input = { hook_event_name: 'PreToolUse', tool_name: shape.tool, tool_input: shape.input(n), cwd: repo, session_id: 'sess-a', transcript_path: transcript, tool_use_id: `toolu_${++id}` };
				const r = spawnSync(process.execPath, [path.join(guards, 'guard.cjs')], { input: JSON.stringify(input), encoding: 'utf8', env: { ...process.env, CLAUDE_CONFIG_DIR: cfg, KIT_CLAUDE_HOME: cfg } });
				assert.equal(r.status, 0, r.stderr);
				return r.stdout ? JSON.parse(r.stdout).hookSpecificOutput : {};
			};
			const spanOf = (card) => /one code span: `([^`]+)`/.exec(card.permissionDecisionReason);
			for (let n = 1; n <= 2; n++) call('A');
			const actA = spanOf(call('A'));
			assert.ok(actA, `${shape.tool}: card A quotes its act`);
			for (let n = 1; n <= 2; n++) call('B');
			const actB = spanOf(call('B'));
			assert.ok(actB, `${shape.tool}: card B quotes its act`);
			assert.notEqual(actA[1], actB[1], `${shape.tool}: the two acts differ though their first 120 characters match`);
			fs.mkdirSync(path.dirname(transcript), { recursive: true });
			const at = stampNow(path.dirname(transcript));
			const question = `May I run this in ${shape.tool}: \`${actA[1]}\`?`;
			const questions = [{ question, header: 'Owner yes', multiSelect: false, options: [{ label: 'Yes', description: '' }, { label: 'No', description: '' }] }];
			fs.writeFileSync(transcript, [
				{ type: 'assistant', isSidechain: false, timestamp: at, message: { content: [{ type: 'tool_use', id: 'toolu_ask', name: 'AskUserQuestion', input: { questions } }] } },
				{ type: 'user', isSidechain: false, timestamp: at, permissionDecision: { decision: 'accept', source: 'user_temporary' }, toolUseResult: { questions, answers: { [question]: 'Yes' } }, message: { content: [{ type: 'tool_result', tool_use_id: 'toolu_ask', content: 'answered' }] } },
			].map((l) => JSON.stringify(l)).join('\n') + '\n');
			const other = call('B');
			assert.equal(other.permissionDecision, 'deny', `${shape.tool}: the yes on A never lifts B`);
			assert.match(other.permissionDecisionReason, /^Owner's yes needed: a pause card: /, shape.tool);
			assert.equal(call('A').permissionDecision, undefined, `${shape.tool}: the yes still lifts A itself`);
		}
	} finally {
		fs.rmSync(root, { recursive: true, force: true });
	}
});

// why: guard proof: it catches a pop-up with filled-in answers getting an act, or a card that hides the prompt it holds (sweep SB-C3)
test('a held pop-up with answers filled in has no act in its card and the card shows the prompt excerpt', () => {
	const root = kitTemp.makeTemp('valve-');
	try {
		const src = path.resolve('project/.claude');
		const guards = path.join(root, 'g');
		const repo = path.join(root, 'repo');
		const cfg = path.join(root, 'cfg');
		const hooks = path.join(cfg, 'kit-hooks');
		fs.mkdirSync(guards);
		fs.mkdirSync(repo);
		fs.mkdirSync(hooks, { recursive: true });
		for (const f of fs.readdirSync(src)) if (f.endsWith('.cjs')) fs.copyFileSync(path.join(src, f), path.join(guards, f));
		assert.equal(spawnSync('git', ['init', '-q', '-b', 'main'], { cwd: repo }).status, 0, 'git init');
		const hold = 'process.stdout.write(JSON.stringify({kitHold:"grounding",hookSpecificOutput:{hookEventName:"PreToolUse",permissionDecision:"deny",permissionDecisionReason:"grounding held"}}));';
		fs.writeFileSync(path.join(hooks, 'grounding.cjs'), hold);
		fs.writeFileSync(path.join(hooks, 'holds.json'), JSON.stringify({ holds: [{ id: 'grounding', hook: 'grounding.cjs', mode: 'enforce', tier: 'process' }] }));
		fs.writeFileSync(path.join(cfg, 'kit-install.json'), JSON.stringify({ files: { 'kit-hooks/grounding.cjs': crypto.createHash('sha256').update(hold).digest('hex') } }));
		const question = 'Which storage engine should the cache use?';
		const toolInput = { questions: [{ question, header: 'h', multiSelect: false, options: [{ label: 'A', description: '' }, { label: 'B', description: '' }] }], answers: { [question]: 'A' } };
		const call = () => {
			const input = { hook_event_name: 'PreToolUse', tool_name: 'AskUserQuestion', tool_input: toolInput, cwd: repo, session_id: 'sess-a', transcript_path: path.join(cfg, 'projects', 'proj', 'sess-a.jsonl'), tool_use_id: 'toolu_x' };
			const r = spawnSync(process.execPath, [path.join(guards, 'guard.cjs')], { input: JSON.stringify(input), encoding: 'utf8', env: { ...process.env, CLAUDE_CONFIG_DIR: cfg, KIT_CLAUDE_HOME: cfg } });
			assert.equal(r.status, 0, r.stderr);
			return r.stdout ? JSON.parse(r.stdout).hookSpecificOutput : {};
		};
		for (let n = 1; n <= 2; n++) call();
		const card = call();
		assert.equal(card.permissionDecision, 'deny');
		assert.match(card.permissionDecisionReason, /^Owner's yes needed: a pause card: /);
		assert.doesNotMatch(card.permissionDecisionReason, /code span: `/, 'answers filled in: the card quotes no act');
		assert.ok(card.permissionDecisionReason.includes('Which storage engine'), `the card shows the prompt excerpt: ${card.permissionDecisionReason}`);
	} finally {
		fs.rmSync(root, { recursive: true, force: true });
	}
});

// why: pin: the act digest in a held Agent card stays 32 hex characters (sweep SB-C4)
test('the act digest in a held Agent card is 32 hex characters', () => {
	const root = kitTemp.makeTemp('valve-');
	try {
		const src = path.resolve('project/.claude');
		const guards = path.join(root, 'g');
		const repo = path.join(root, 'repo');
		const cfg = path.join(root, 'cfg');
		const hooks = path.join(cfg, 'kit-hooks');
		fs.mkdirSync(guards);
		fs.mkdirSync(repo);
		fs.mkdirSync(hooks, { recursive: true });
		for (const f of fs.readdirSync(src)) if (f.endsWith('.cjs')) fs.copyFileSync(path.join(src, f), path.join(guards, f));
		assert.equal(spawnSync('git', ['init', '-q', '-b', 'main'], { cwd: repo }).status, 0, 'git init');
		const hold = 'process.stdout.write(JSON.stringify({kitHold:"warm-agents",hookSpecificOutput:{hookEventName:"PreToolUse",permissionDecision:"deny",permissionDecisionReason:"warm-agents held"}}));';
		fs.writeFileSync(path.join(hooks, 'agent-model.cjs'), hold);
		fs.writeFileSync(path.join(hooks, 'holds.json'), JSON.stringify({ holds: [{ id: 'warm-agents', hook: 'agent-model.cjs', mode: 'enforce', tier: 'process' }] }));
		fs.writeFileSync(path.join(cfg, 'kit-install.json'), JSON.stringify({ files: { 'kit-hooks/agent-model.cjs': crypto.createHash('sha256').update(hold).digest('hex') } }));
		const call = () => {
			const input = { hook_event_name: 'PreToolUse', tool_name: 'Agent', tool_input: { subagent_type: 'tester', description: 'unit', prompt: 'Role: tester' }, cwd: repo, session_id: 'sess-a', transcript_path: path.join(cfg, 'projects', 'proj', 'sess-a.jsonl'), tool_use_id: 'toolu_x' };
			const r = spawnSync(process.execPath, [path.join(guards, 'guard.cjs')], { input: JSON.stringify(input), encoding: 'utf8', env: { ...process.env, CLAUDE_CONFIG_DIR: cfg, KIT_CLAUDE_HOME: cfg } });
			assert.equal(r.status, 0, r.stderr);
			return r.stdout ? JSON.parse(r.stdout).hookSpecificOutput : {};
		};
		for (let n = 1; n <= 2; n++) call();
		const span = /one code span: `([^`]+)`/.exec(call().permissionDecisionReason);
		assert.ok(span, 'the card quotes the act');
		assert.match(span[1], / #[0-9a-f]{32}$/, 'the act ends in a 32 hex digest');
	} finally {
		fs.rmSync(root, { recursive: true, force: true });
	}
});

// K494 (build 4, U1): the strike key was a hash of the whole tool_input, so a loop that changed a field the act does not
// depend on (a description, a timeout, a background flag) started a fresh count at one every time and never reached the card.
// why: catches K494 guard.cjs normalizes pause strike key so tweaking an extra tool_input field never resets strike counts (U1 B4-5)
test('K494 guard.cjs normalizes pause strike key so tweaking an extra tool_input field never resets strike counts', () => {
	const root = kitTemp.makeTemp('valve-');
	try {
		const src = path.resolve('project/.claude');
		const guards = path.join(root, 'g');
		const repo = path.join(root, 'repo');
		const hooks = path.join(root, 'cfg', 'kit-hooks');
		fs.mkdirSync(guards);
		fs.mkdirSync(repo);
		fs.mkdirSync(hooks, { recursive: true });
		for (const f of fs.readdirSync(src)) if (f.endsWith('.cjs')) fs.copyFileSync(path.join(src, f), path.join(guards, f));
		assert.equal(spawnSync('git', ['init', '-q', '-b', 'main'], { cwd: repo }).status, 0, 'git init');
		const hold = 'process.stdout.write(JSON.stringify({hookSpecificOutput:{hookEventName:"PreToolUse",permissionDecision:"deny",permissionDecisionReason:"cap held"}}));';
		fs.writeFileSync(path.join(hooks, 'call-cap.cjs'), hold);
		fs.writeFileSync(path.join(hooks, 'holds.json'), JSON.stringify({ holds: [{ id: 'call-cap', hook: 'call-cap.cjs', mode: 'enforce', tier: 'process' }] }));
		fs.writeFileSync(path.join(root, 'cfg', 'kit-install.json'), JSON.stringify({ files: { 'kit-hooks/call-cap.cjs': crypto.createHash('sha256').update(hold).digest('hex') } }));
		const call = (tool_input) => {
			const input = { hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input, cwd: repo, session_id: 'sess-a' };
			const r = spawnSync(process.execPath, [path.join(guards, 'guard.cjs')], { input: JSON.stringify(input), encoding: 'utf8', env: { ...process.env, CLAUDE_CONFIG_DIR: path.join(root, 'cfg'), KIT_CLAUDE_HOME: path.join(root, 'cfg') } });
			assert.equal(r.status, 0, r.stderr);
			return r.stdout ? JSON.parse(r.stdout).hookSpecificOutput : {};
		};
		// The same command three times, each with another extra field: one act, so the third is the card.
		assert.doesNotMatch(call({ command: 'echo hi' }).permissionDecisionReason, /pause card/i, 'strike 1');
		assert.doesNotMatch(call({ command: 'echo hi', description: 'first look' }).permissionDecisionReason, /pause card/i, 'strike 2');
		const third = call({ command: 'echo hi', description: 'second look', timeout: 5000, run_in_background: false });
		assert.match(third.permissionDecisionReason, /^Owner's yes needed: a pause card: /, 'strike 3 after two changed fields');
		const file = path.join(repo, '.git', 'kit-process-strikes.json');
		assert.deepEqual(Object.values(JSON.parse(fs.readFileSync(file, 'utf8'))), [3], 'one key for the three field sets');
		// A different command is still its own act and counts alone.
		assert.doesNotMatch(call({ command: 'echo other', description: 'first look' }).permissionDecisionReason, /pause card/i);
		assert.deepEqual(Object.values(JSON.parse(fs.readFileSync(file, 'utf8'))).sort(), [1, 3], 'a second command counts apart');
	} finally {
		fs.rmSync(root, { recursive: true, force: true });
	}
});
