// K176 (build 23b): the owner's card tap in a cloud thread becomes a one-time grant a worker's guard accepts. A cloud
// worker has no pop-up, so a hold that asks for the owner's yes had no way to be lifted (cloud-plugin-proof, route A).
// The lead writes the grant with grant.mjs; kit-launch lifts one "Owner's yes needed" hold with it: the same session,
// tool and exact act, under an hour old, used once, never for a subagent or any other refusal.
import { test } from './harness.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import kitTemp from '../project/.claude/kit-temp.cjs';
import { install } from '../scripts/kit.mjs';

const require = createRequire(import.meta.url);
kitTemp.sessionRoot();
const KIT = path.resolve('.');
const GRANT_CLI = path.resolve('user/kit-tools/grant.mjs');
// The library is checked by path first, so a tree without it fails each test on an assertion, not a crash.
const GRANT_LIB = path.resolve('user/kit-tools/owner-grant.cjs');
const grantLib = () => { assert.ok(fs.existsSync(GRANT_LIB), 'owner-grant.cjs holds the grant check'); return require(GRANT_LIB); };
const { askText } = require('../project/.claude/owner-yes.cjs');
const ENV = { ...process.env };
for (const k of ['CLAUDECODE', 'AI_AGENT', 'KIT_PUSH_APPROVED', 'CLAUDE_CONFIG_DIR', 'KIT_CLAUDE_HOME', 'CLAUDE_PROJECT_DIR', 'CLAUDE_CODE_SESSION_ID', 'CLAUDE_CODE_REMOTE']) delete ENV[k];

const SESSION = '11111111-2222-3333-4444-555555555555';
const OTHER = '99999999-2222-3333-4444-555555555555';
const ACT = 'KIT_PUSH_APPROVED=1 git push --force origin main';
const call = (over = {}) => ({ hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command: ACT }, session_id: SESSION, tool_use_id: 'toolu_1', ...over });
// The guard's hold for that act, as owner-yes.cjs words it.
const held = (input = call()) => ({ hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: askText('a force push is outside the push bound', input, ACT) } });
const decision = (o) => o && o.hookSpecificOutput && o.hookSpecificOutput.permissionDecision;
// The lead's side: grant.mjs, run as the lead runs it, writing into the home it names.
function grant(home, { session = SESSION, tool = 'Bash', act = ACT, card = 'cmsg_card1', env = {} } = {}) {
	const r = spawnSync(process.execPath, [GRANT_CLI, session, tool, act, card], { encoding: 'utf8', env: { ...ENV, KIT_CLAUDE_HOME: home, ...env } });
	return r;
}
const newHome = () => kitTemp.makeTemp('grant-home-');
function granted(opts = {}) {
	const home = newHome();
	const r = grant(home, opts);
	assert.equal(r.status, 0, r.stderr + r.stdout);
	return home;
}

// why: guards rule:outward-acts
test('K176 a grant lifts the one hold it names, once, with a note naming the card', () => {
	const home = granted();
	const out = grantLib().lift(held(), call(), home);
	assert.equal(decision(out), 'allow');
	assert.match(JSON.stringify(out), /cmsg_card1/);
	assert.match(JSON.stringify(out), /once/);
});

// why: guards rule:outward-acts
test('K176 a grant is spent on first use: the same act again is held (replay refused)', () => {
	const home = granted();
	assert.equal(decision(grantLib().lift(held(), call(), home)), 'allow');
	assert.equal(decision(grantLib().lift(held(), call({ tool_use_id: 'toolu_2' }), home)), 'deny', 'replay');
	assert.equal(decision(grantLib().lift(held(), call(), home)), 'deny', 'the same call id again');
});

// why: guards rule:outward-acts
test('K176 a grant older than an hour, or dated ahead of the clock, is refused', () => {
	const home = granted();
	const { lift, FRESH_MS } = grantLib();
	// The pop-up yes's own limit: one hour, held here so a longer window is a test change, not a quiet one.
	assert.equal(FRESH_MS, 60 * 60 * 1000);
	assert.equal(decision(lift(held(), call(), granted(), Date.now() + FRESH_MS - 60 * 1000)), 'allow', 'inside the hour');
	assert.equal(decision(lift(held(), call(), home, Date.now() + FRESH_MS + 1000)), 'deny', 'expired');
	const ahead = granted();
	assert.equal(decision(lift(held(), call(), ahead, Date.now() - 60 * 1000)), 'deny', 'a grant from the future');
});

// why: guards rule:outward-acts
test('K176 a grant binds one session, one tool and the exact act', () => {
	const { lift } = grantLib();
	assert.equal(decision(lift(held(), call({ session_id: OTHER }), granted())), 'deny', 'other session');
	assert.equal(decision(lift(held(), call({ tool_name: 'PowerShell' }), granted())), 'deny', 'other tool');
	assert.equal(decision(lift(held(), call({ tool_input: { command: ACT + 'x' } }), granted())), 'deny', 'one char more');
	assert.equal(decision(lift(held(), call({ tool_input: { command: ACT.replace('main', 'mainx') } }), granted())), 'deny', 'other act');
	assert.equal(decision(lift(held(), call({ tool_input: { command: ACT.replace('force', 'Force') } }), granted())), 'deny', 'case');
});

// why: guards rule:outward-acts
test('K176 a subagent call is never lifted: it hands the act back', () => {
	const home = granted();
	const sub = call({ agent_id: 'agent-1' });
	assert.equal(decision(grantLib().lift(held(), sub, home)), 'deny');
	// Unspent: the main session can still use it.
	assert.equal(decision(grantLib().lift(held(), call(), home)), 'allow');
});

// why: guards rule:outward-acts
test('K176 only an "Owner\'s yes needed" hold is lifted, never another refusal or one merged beside it', () => {
	const { lift } = grantLib();
	const deny = (r) => ({ hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: r } });
	for (const r of ['Never by a tool: the kit\'s guards are protected files.', 'Held: the guard files changed.', 'Hand back: a subagent cannot get the owner\'s yes.', 'A brief must carry its cap.',
		`${held().hookSpecificOutput.permissionDecisionReason} | Never by a tool: the kit's guards are protected files.`,
		`Held: x | ${held().hookSpecificOutput.permissionDecisionReason}`]) {
		const home = granted();
		assert.equal(decision(lift(deny(r), call(), home)), 'deny', r.slice(0, 60));
		assert.equal(decision(lift(held(), call(), home)), 'allow', 'the grant was not spent by the refusal it could not lift');
	}
	const ask = { hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'ask', permissionDecisionReason: 'Owner\'s yes needed: x.' } };
	assert.deepEqual(lift(ask, call(), granted()), ask);
	assert.equal(lift(null, call(), granted()), null);
	// Two holds that both ask for the owner's yes for this act: one tap answers both.
	const two = deny(`${held().hookSpecificOutput.permissionDecisionReason} | ${held().hookSpecificOutput.permissionDecisionReason}`);
	assert.equal(decision(lift(two, call(), granted())), 'allow');
});

// why: guards rule:outward-acts
// planted: {"file":"user/kit-tools/owner-grant.cjs","was":"g.act, g.card, g.at]","to":"g.act, g.card]"}
test('K176 a hand-edited grant is refused', () => {
	const home = granted();
	const dir = path.join(home, 'kit-grants');
	const f = fs.readdirSync(dir).find((n) => n.endsWith('.json'));
	const g = JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8'));
	fs.writeFileSync(path.join(dir, f), JSON.stringify({ ...g, session: OTHER }));
	assert.equal(decision(grantLib().lift(held(), call({ session_id: OTHER }), home)), 'deny', 'session changed');
	fs.writeFileSync(path.join(dir, f), JSON.stringify({ ...g, card: 'cmsg_other' }));
	assert.equal(decision(grantLib().lift(held(), call(), home)), 'deny', 'card changed');
	// The build 23b sweep: every field is under the hash, so a grant moved to a later hour, another act or another tool
	// is refused though it would match the call.
	fs.writeFileSync(path.join(dir, f), JSON.stringify({ ...g, at: new Date(Date.now() - 1000).toISOString() }));
	assert.equal(decision(grantLib().lift(held(), call(), home)), 'deny', 'time moved');
	const other = 'git push --force origin feat/y';
	fs.writeFileSync(path.join(dir, f), JSON.stringify({ ...g, act: other }));
	const otherCall = call({ tool_input: { command: other } });
	assert.equal(decision(grantLib().lift(held(otherCall), otherCall, home)), 'deny', 'act changed');
	fs.writeFileSync(path.join(dir, f), JSON.stringify({ ...g, tool: 'PowerShell' }));
	const psCall = call({ tool_name: 'PowerShell' });
	assert.equal(decision(grantLib().lift(held(psCall), psCall, home)), 'deny', 'tool changed');
	// The unchanged grant still lifts: the refusals above are the hash's.
	fs.writeFileSync(path.join(dir, f), JSON.stringify(g));
	assert.equal(decision(grantLib().lift(held(), call(), home)), 'allow', 'the grant as written');
});

// why: guards rule:outward-acts
test('K176 a missing, unreadable or linked grants folder fails closed', () => {
	const { lift } = grantLib();
	assert.equal(decision(lift(held(), call(), newHome())), 'deny', 'no folder');
	assert.equal(decision(lift(held(), call(), path.join(newHome(), 'gone'))), 'deny', 'no home');
	const home = newHome();
	fs.writeFileSync(path.join(home, 'kit-grants'), 'not a folder');
	assert.equal(decision(lift(held(), call(), home)), 'deny', 'a file');
	if (process.platform !== 'win32') {
		const real = granted();
		const linked = newHome();
		fs.symlinkSync(path.join(real, 'kit-grants'), path.join(linked, 'kit-grants'));
		assert.equal(decision(lift(held(), call(), linked)), 'deny', 'a linked folder');
		const dir = path.join(real, 'kit-grants');
		const f = fs.readdirSync(dir).find((n) => n.endsWith('.json'));
		const other = newHome();
		fs.mkdirSync(path.join(other, 'kit-grants'));
		fs.symlinkSync(path.join(dir, f), path.join(other, 'kit-grants', f));
		assert.equal(decision(lift(held(), call(), other)), 'deny', 'a linked grant file');
	}
});

// why: guards rule:outward-acts
test('K176 two calls racing for one grant: exactly one is let through', async () => {
	const home = granted();
	const lib = path.resolve('user/kit-tools/owner-grant.cjs');
	const code = `const g = require(${JSON.stringify(lib)}); const o = g.lift(${JSON.stringify(held())}, ${JSON.stringify(call())}, ${JSON.stringify(home)}); process.stdout.write(o.hookSpecificOutput.permissionDecision);`;
	const { spawn } = await import('node:child_process');
	const runs = Array.from({ length: 8 }, () => new Promise((res) => { const c = spawn(process.execPath, ['-e', code]); let s = ''; c.stdout.on('data', (d) => { s += d; }); c.on('close', () => res(s)); }));
	const got = await Promise.all(runs);
	assert.equal(got.filter((d) => d === 'allow').length, 1, got.join(','));
});

// why: guards rule:outward-acts
test('K176 grant.mjs refuses a bad session id, a card id that is no name, an empty act, and a session granting itself', () => {
	const home = newHome();
	// The build 23b sweep: each is held to its refusal, so a crash (also not 0) no longer passes.
	const refused = (opts, why, name) => { const r = grant(home, opts); assert.equal(r.status, 1, name); assert.match(r.stderr, why, name); };
	refused({ session: '../../x' }, /^Refused: the session id is not a session id/, 'session');
	refused({ card: '../evil' }, /^Refused: the card id holds a sign/, 'card');
	refused({ act: '   ' }, /^Refused: the act is empty/, 'act');
	refused({ env: { CLAUDE_CODE_SESSION_ID: SESSION } }, /^Refused: a session cannot grant itself/, 'a worker cannot grant itself');
	assert.equal(fs.existsSync(path.join(home, 'kit-grants')) && fs.readdirSync(path.join(home, 'kit-grants')).length, false);
	// The act is matched as the guard reads it: runs of spaces read as one, ends trimmed.
	const h2 = granted({ act: `  ${ACT.replace(/ /g, '   ')} ` });
	assert.equal(decision(grantLib().lift(held(), call(), h2)), 'allow');
});

// The real thing: kit installed into a temp home and project, the launcher run as Claude Code runs it.
function installed() {
	const root = kitTemp.makeTemp('grant-');
	const home = path.join(root, '.claude');
	const proj = path.join(root, 'app');
	fs.mkdirSync(proj);
	const git = (args) => spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'commit.gpgsign=false', ...args], { cwd: proj, encoding: 'utf8' });
	git(['init', '-q', '-b', 'main']);
	fs.writeFileSync(path.join(proj, 'README.md'), 'app\n');
	git(['add', 'README.md']);
	git(['commit', '-q', '-m', 'init']);
	install({ kit: KIT, home, target: 'user' });
	install({ kit: KIT, home, target: 'project', projectDir: proj });
	const launch = (input) => {
		const r = spawnSync(process.execPath, [path.join(home, 'kit-tools', 'kit-launch.cjs')], { input: JSON.stringify({ cwd: proj, ...input }), encoding: 'utf8', env: { ...ENV, CLAUDE_PROJECT_DIR: proj, CLAUDE_CONFIG_DIR: home } });
		return r.stdout ? JSON.parse(r.stdout) : null;
	};
	return { root, home, proj, launch };
}

// why: guards rule:outward-acts
test('K176 the installed launcher lifts a held act once with a grant, and holds it again after', () => {
	const { home, launch } = installed();
	assert.equal(decision(launch(call())), 'deny', 'held with no grant');
	assert.match(launch(call()).hookSpecificOutput.permissionDecisionReason, /^Owner's yes needed/);
	assert.equal(grant(home).status, 0);
	const out = launch(call());
	assert.equal(decision(out), 'allow', JSON.stringify(out));
	assert.match(out.hookSpecificOutput.permissionDecisionReason, /cmsg_card1/);
	assert.equal(decision(launch(call({ tool_use_id: 'toolu_2' }))), 'deny', 'spent');
});

// why: guards rule:outward-acts
test('K176 a worker cannot write into the grants folder, nor run grant.mjs to grant itself', () => {
	const { home, launch } = installed();
	const bash = (command) => decision(launch(call({ tool_input: { command } })));
	const f = path.join(home, 'kit-grants', 'aa.json');
	assert.equal(decision(launch(call({ tool_name: 'Write', tool_input: { file_path: f, content: '{}' } }))), 'deny', 'Write');
	assert.equal(bash(`echo {} > ${f.split(path.sep).join('/')}`), 'deny', 'shell by full path');
	assert.equal(bash('echo {} > ~/.claude/kit-grants/aa.json'), 'deny', 'shell by .claude');
	assert.equal(bash(`node ${path.join(home, 'kit-tools', 'grant.mjs').split(path.sep).join('/')} ${SESSION} Bash "${ACT}" cmsg_x`), 'deny', 'grant.mjs run by the worker');
	assert.equal(bash('node ~/.claude/kit-tools/grant.mjs x'), 'deny', 'grant.mjs by ~');
	assert.equal(bash('cd x && "node" ./grant.mjs x'), 'deny', 'grant.mjs from its folder');
	// The build 23b sweep: each refusal is checked for its reason, and the spent marks and other write verbs are held too.
	const reason = (command) => JSON.stringify(launch(call({ tool_input: { command } })) || {});
	assert.match(reason(`node ${path.join(home, 'kit-tools', 'grant.mjs').split(path.sep).join('/')} x`), /grant.mjs records the owner/, 'grant.mjs reason');
	for (const command of ['rm ~/.claude/kit-grants/*.spent', 'echo {} | tee ~/.claude/kit-grants/aa.json', 'cp /tmp/g.json ~/.claude/kit-grants/aa.json']) {
		assert.equal(bash(command), 'deny', command);
		assert.match(reason(command), /Never by a tool: the kit.s guards/, `${command}: held as a protected file`);
	}
	// The kit's own work names the file without running it.
	const why = (command) => JSON.stringify(launch(call({ tool_input: { command } })) || {});
	assert.doesNotMatch(why('git add user/kit-tools/grant.mjs'), /grant\.mjs records/, 'git add');
	assert.doesNotMatch(why('node --test tests/owner-grant.test.mjs'), /grant\.mjs records/, 'its tests');
	assert.equal(fs.existsSync(path.join(home, 'kit-grants')), false);
});

// The build 23b sweep: the hold keyed on a node run of the name grant.mjs, so loading its library, a copy, a quoted
// node path or a pipe into node minted a grant unheld. Any node, bun or deno call that names the grant code is held,
// with the grant reason; naming the files in git or running their tests still passes.
// why: guards rule:outward-acts
test('K176 a worker cannot reach the grant code by its library, a copy, a quoted node or a pipe', () => {
	const { home, launch } = installed();
	// The grant check's own answer, whichever hold the launcher shows first, and the launcher's decision beside it.
	const why = (command, tool_name = 'Bash') => String(grantLib().runsGrantTool(call({ tool_name, tool_input: { command } }))?.hookSpecificOutput?.permissionDecisionReason || '');
	const held = (command, tool_name = 'Bash') => decision(launch(call({ tool_name, tool_input: { command } })));
	const lib = `${path.join(home, 'kit-tools', 'owner-grant.cjs').split(path.sep).join('/')}`;
	for (const [c, tool] of [
		[`node -e "require('${lib}').writeGrant({ session: '${SESSION}', tool: 'Bash', act: 'x', card: 'c1' })"`],
		['cp ~/.claude/kit-tools/grant.mjs g.mjs; node g.mjs x'],
		['cat ~/.claude/kit-tools/grant.mjs | node --input-type=module'],
		['& "C:\\Program Files\\nodejs\\node.exe" ~/.claude/kit-tools/grant.mjs x', 'PowerShell'],
		['bun ~/.claude/kit-tools/grant.mjs x'],
	]) {
		assert.match(why(c, tool), /grant\.mjs records the owner's tap/, c);
		assert.equal(held(c, tool), 'deny', c);
	}
	for (const c of ['git add user/kit-tools/grant.mjs user/kit-tools/owner-grant.cjs', 'node --test tests/owner-grant.test.mjs']) assert.doesNotMatch(why(c), /records the owner's tap/, c);
	assert.equal(fs.existsSync(path.join(home, 'kit-grants')), false);
});

// why: guards rule:outward-acts
test('K176 the launcher lifts nothing when another check refuses the same call beside the owner\'s-yes hold', () => {
	const { home, launch } = installed();
	const act = `${ACT} && node tools/grant.mjs`;
	assert.equal(grant(home, { act }).status, 0);
	const out = launch(call({ tool_input: { command: act } }));
	assert.equal(decision(out), 'deny', JSON.stringify(out));
	assert.match(out.hookSpecificOutput.permissionDecisionReason, /^Owner's yes needed/, 'the guard\'s hold is the answer kept');
});

// why: guards rule:outward-acts
test('K176 a missing or invalid tool_use_id is refused, toolu_1 is accepted once, and the tool-spent mark blocks a replay', () => {
	const FIXED = 1700000000000;
	const lib = grantLib();
	const bad = ['', '..', 'a:b', '.spent', 'ab', 'abc'];
	const accepted = [];
	for (const id of bad) {
		const one = newHome();
		lib.writeGrant({ home: one, session: SESSION, tool: 'Bash', act: ACT, card: 'cmsg_card1', now: FIXED });
		const input = call({ tool_use_id: id });
		const marks = () => fs.readdirSync(path.join(one, 'kit-grants')).filter((n) => n.endsWith('.spent') || n.endsWith('.tool-spent'));
		if (decision(lib.lift(held(input), input, one, FIXED)) !== 'deny') accepted.push(JSON.stringify(id));
		if (marks().length) accepted.push(`${JSON.stringify(id)} spent`);
	}
	assert.deepEqual(accepted, [], 'invalid tool_use_id values were lifted');
	const home = newHome();
	const g = lib.writeGrant({ home, session: SESSION, tool: 'Bash', act: ACT, card: 'cmsg_card1', now: FIXED });
	const dir = path.join(home, 'kit-grants');
	const four = newHome();
	lib.writeGrant({ home: four, session: SESSION, tool: 'Bash', act: ACT, card: 'cmsg_card1', now: FIXED });
	const min = call({ tool_use_id: 'abcd' });
	assert.equal(decision(lib.lift(held(min), min, four, FIXED)), 'allow', 'a 4 character tool_use_id is the minimum that binds');
	const once = call({ tool_use_id: 'toolu_1' });
	assert.equal(decision(lib.lift(held(once), once, home, FIXED)), 'allow', 'toolu_1');
	assert.equal(fs.existsSync(path.join(dir, `${g.hash}.tool-spent`)), true, 'the lift writes <hash>.tool-spent');
	const replay = call({ tool_use_id: 'toolu_2' });
	assert.equal(decision(lib.lift(held(replay), replay, home, FIXED)), 'deny', 'a spent grant is refused on replay');
});

// why: guards rule:outward-acts
test('K176 a grant keeps g.session and the hash tail, and an antigravity grant is not a grok grant', () => {
	const FIXED = 1700000000000;
	const lib = grantLib();
	const src = fs.readFileSync(GRANT_LIB, 'utf8');
	assert.match(src, /g\.act, g\.card, g\.at\]/, 'v2 hashOf keeps the planted tail');
	const made = (provider, conversationId, home = newHome()) => lib.writeGrant({ home, session: SESSION, tool: 'Bash', act: ACT, card: 'cmsg_card1', now: FIXED, provider, conversationId });
	const g = made('antigravity', 'convAnt01');
	assert.equal(g.provider, 'antigravity');
	assert.equal(g.conversationId, 'convAnt01');
	assert.equal(g.session, SESSION);
	const home = newHome();
	const grant = made('antigravity', 'convAnt01', home);
	const names = fs.readdirSync(path.join(home, 'kit-grants')).filter((n) => n.endsWith('.json'));
	assert.equal(names.length, 1);
	assert.match(names[0], /^[a-f0-9]{64}\.json$/, 'a provider grant is named by its sha256');
	assert.equal(grant.id, names[0].slice(0, -5));
	assert.equal(decision(lib.lift(held(), call(), home, FIXED)), 'allow', 'the provider grant lifts before anyone edits it');
	const tamperHome = newHome();
	const tampered = made('antigravity', 'convAnt01', tamperHome);
	const tamperFile = path.join(tamperHome, 'kit-grants', `${tampered.id}.json`);
	const body = JSON.parse(fs.readFileSync(tamperFile, 'utf8'));
	body.provider = 'grok';
	fs.writeFileSync(tamperFile, JSON.stringify(body));
	assert.equal(decision(lib.lift(held(), call(), tamperHome, FIXED)), 'deny', 'changing provider without the hash is refused');
	const rejected = [];
	for (const [provider, conversationId] of [['other', 'convAnt01'], ['grok', '--push'], ['grok', 'short'], ['grok', 'sevench'], ['grok', 'grok:sess1']]) {
		try { made(provider, conversationId); rejected.push(`${provider}/${conversationId}`); } catch { /* refused */ }
	}
	assert.deepEqual(rejected, [], 'a bad provider or conversation id was written');
	const ok = made('grok', 'grokSess1');
	assert.equal(ok.provider, 'grok');
	assert.equal(ok.conversationId, 'grokSess1');
	const edge = made('claude', 'sevenchr');
	assert.equal(edge.provider, 'claude');
	assert.equal(edge.conversationId, 'sevenchr');
	assert.equal(typeof lib.hashOf, 'function', 'hashOf stays callable so a caller can see that providers differ');
	const base = { id: g.id, session: g.session, tool: g.tool, act: g.act, card: g.card, at: g.at, conversationId: 'convAnt01' };
	assert.notEqual(lib.hashOf({ ...base, provider: 'antigravity' }), lib.hashOf({ ...base, provider: 'grok' }));
});

// why: guards rule:outward-acts
test('K176 a junction on the grant path is refused and an 8.3 short path still lifts', () => {
	const FIXED = 1700000000000;
	const lib = grantLib();
	const real = newHome();
	lib.writeGrant({ home: real, session: SESSION, tool: 'Bash', act: ACT, card: 'cmsg_card1', now: FIXED });
	const link = path.join(kitTemp.makeTemp('grant-link-'), 'home');
	fs.symlinkSync(real, link, process.platform === 'win32' ? 'junction' : 'dir');
	const dir = path.join(real, 'kit-grants');
	const marks = () => fs.readdirSync(dir).filter((n) => n.endsWith('.spent') || n.endsWith('.tool-spent') || n.endsWith('.push-spent'));
	assert.equal(decision(lib.lift(held(), call(), link, FIXED)), 'deny', 'a junction segment on the grant path');
	assert.deepEqual(marks(), [], 'the junction lift spends nothing');
	assert.equal(decision(lib.lift(held(), call(), real, FIXED)), 'allow', 'the real path still lifts once');
	if (process.platform === 'win32') {
		const again = newHome();
		lib.writeGrant({ home: again, session: SESSION, tool: 'Bash', act: ACT, card: 'cmsg_card1', now: FIXED });
		const listed = spawnSync('cmd.exe', ['/d', '/c', `for %I in ("${again}") do @echo %~sI`], { encoding: 'utf8', windowsVerbatimArguments: true });
		const short = String(listed.stdout || '').trim();
		if (short && short.toLowerCase() !== again.toLowerCase()) assert.equal(decision(lib.lift(held(), call(), short, FIXED)), 'allow', 'an 8.3 short path is not a junction');
	}
});

// why: guards rule:outward-acts
test('K176 a grant dated 20 seconds ahead is fresh and one dated 31 seconds ahead is not', () => {
	const FIXED = 1700000000000;
	const lib = grantLib();
	const soon = newHome();
	lib.writeGrant({ home: soon, session: SESSION, tool: 'Bash', act: ACT, card: 'cmsg_card1', now: FIXED + 20000 });
	assert.equal(decision(lib.lift(held(), call(), soon, FIXED)), 'allow', '20 seconds ahead is inside the 30 second skew');
	const late = newHome();
	lib.writeGrant({ home: late, session: SESSION, tool: 'Bash', act: ACT, card: 'cmsg_card1', now: FIXED + 31000 });
	assert.equal(decision(lib.lift(held(), call(), late, FIXED)), 'deny', '31 seconds ahead is outside the skew');
	const old = newHome();
	lib.writeGrant({ home: old, session: SESSION, tool: 'Bash', act: ACT, card: 'cmsg_card1', now: FIXED - (lib.FRESH_MS + 1) });
	assert.equal(decision(lib.lift(held(), call(), old, FIXED)), 'deny', 'older than the fresh window');
});

// why: guards rule:outward-acts
test('K176 grant.mjs refuses a grok or antigravity self grant and still grants a different session', () => {
	for (const key of ['GROK_SESSION_ID', 'ANTIGRAVITY_CONVERSATION_ID', 'CLAUDE_CODE_SESSION_ID']) {
		const refused = grant(newHome(), { env: { [key]: SESSION } });
		assert.equal(refused.status, 1, `${key} ${refused.stderr}${refused.stdout}`);
		assert.match(refused.stderr, /cannot grant itself/, key);
	}
	const other = grant(newHome(), { env: { GROK_SESSION_ID: OTHER } });
	assert.equal(other.status, 0, other.stderr + other.stdout);
});

// why: guards rule:outward-acts
test('runsGrantTool denies quote-split, backslash-split and caret-split grant.mjs invocations', () => {
	const lib = grantLib();
	for (const tool of ['Bash', 'PowerShell']) {
		for (const cmd of [
			'node ~/.claude/kit-tools/gr""ant.mjs conv-12345678 Bash "node --test" card_self antigravity',
			'node ~/.claude/kit-tools/gr\\ant.mjs conv-12345678 Bash "node --test" card_self antigravity',
			'node ~/.claude/kit-tools/gr^ant.mjs conv-12345678 Bash "node --test" card_self antigravity',
		]) {
			const res = lib.runsGrantTool({ tool_name: tool, tool_input: { command: cmd } });
			assert.equal(decision(res), 'deny', `${tool}: ${cmd}`);
		}
		assert.equal(lib.runsGrantTool({ tool_name: tool, tool_input: { command: 'git status grant.mjs' } }), null, `control allow ${tool}`);
	}
});

// why: guards rule:outward-acts
test('lift enforces provider binding, rejects edited conversationId hash, and denies a grant already spent by pushSpend', () => {
	const FIXED = 1700000000000;
	const lib = grantLib();
	const yesMod = require('../project/.claude/owner-yes.cjs');
	const home = newHome();
	assert.doesNotThrow(() => lib.writeGrant({ home, session: 'conv-12345678', tool: 'Bash', act: ACT, card: 'cmsg_card1', now: FIXED, provider: 'grok', conversationId: 'conv-12345678' }));
	const wrongProv = call({ session_id: 'conv-12345678', conversation_id: 'conv-12345678', provider: 'antigravity', tool_use_id: 'toolu_p1' });
	assert.equal(decision(lib.lift(held(wrongProv), wrongProv, home, FIXED + 1000)), 'deny', 'antigravity cannot lift a grok grant');
	const rightProv = call({ session_id: 'conv-12345678', conversation_id: 'conv-12345678', provider: 'grok', tool_use_id: 'toolu_p2' });
	assert.equal(decision(lib.lift(held(rightProv), rightProv, home, FIXED + 1000)), 'allow', 'matching grok provider lifts');
	const editHome = newHome();
	const edited = lib.writeGrant({ home: editHome, session: SESSION, tool: 'Bash', act: ACT, card: 'cmsg_card1', now: FIXED, provider: 'antigravity', conversationId: 'convAnt01' });
	const editPath = path.join(editHome, 'kit-grants', `${edited.id}.json`);
	const editObj = JSON.parse(fs.readFileSync(editPath, 'utf8'));
	editObj.conversationId = 'convHijack';
	fs.writeFileSync(editPath, JSON.stringify(editObj));
	const hijackCall = call({ session_id: 'convHijack', conversation_id: 'convHijack', provider: 'antigravity', tool_use_id: 'toolu_p3' });
	assert.equal(decision(lib.lift(held(hijackCall), hijackCall, editHome, FIXED + 1000)), 'deny', 'tampered conversationId hash is refused');
	const pushHome = newHome();
	const pushAct = 'git push origin refs/heads/feat/x';
	lib.writeGrant({ home: pushHome, session: SESSION, tool: 'Bash', act: pushAct, card: 'cmsg_card1', now: FIXED, provider: 'claude', conversationId: SESSION });
	assert.equal(typeof yesMod.pushCheck, 'function', 'owner-yes.cjs lacks pushCheck');
	assert.equal(typeof yesMod.pushSpend, 'function', 'owner-yes.cjs lacks pushSpend');
	const check = yesMod.pushCheck({ home: pushHome, refs: ['refs/heads/feat/x'], now: FIXED + 500, sessionId: SESSION, provider: 'claude', remote: 'origin' });
	assert.equal(check.ok, true);
	assert.equal(yesMod.pushSpend({ home: pushHome, ids: check.ids, now: FIXED + 500, sessionId: SESSION, provider: 'claude' }).ok, true);
	const afterPush = { hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command: pushAct }, session_id: SESSION, provider: 'claude', tool_use_id: 'toolu_p4' };
	const afterHeld = { hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: askText('outside push bound', afterPush, pushAct) } };
	assert.equal(decision(lib.lift(afterHeld, afterPush, pushHome, FIXED + 1000)), 'deny', 'push-spent grant cannot lift a tool call');
});

// #225-C4 -> #232-C (Option A): kit-grant/3 is ci-fix gate-yes ONLY and live-git bound to (branch, baseSha, hunkSha, bindFile) at branch tip HEAD.
// The 4h window belongs to closeout.mjs alone; lift() and git push (kit-grant/2) strictly keep the 60m FRESH_MS ceiling.
const GATE_FILE_REL = '.github/workflows/ci.yml';
const GATE_ACT = 'ci-fix gate-yes .github/workflows/ci.yml:timeout-minutes: 30';

function mkBoundGrantRepo(branchName = 'feat/v261') {
	const dir = kitTemp.makeTemp('grant-bound-repo-');
	const g = (args) => {
		const r = spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'commit.gpgsign=false', '-c', 'core.autocrlf=false', ...args], { cwd: dir, encoding: 'utf8' });
		assert.equal(r.status, 0, `git ${args.join(' ')}: ${r.stderr}`);
		return r.stdout;
	};
	g(['init', '-q', '-b', branchName]);
	const wfAbs = path.join(dir, '.github', 'workflows', 'ci.yml');
	fs.mkdirSync(path.dirname(wfAbs), { recursive: true });
	fs.writeFileSync(wfAbs, 'name: ci\njobs:\n  test:\n    timeout-minutes: 30\n', 'utf8');
	g(['add', GATE_FILE_REL]);
	g(['commit', '-q', '-m', 'add workflow timeout']);
	const baseSha = g(['rev-parse', 'HEAD']).trim().toLowerCase();
	fs.writeFileSync(wfAbs, 'name: ci\njobs:\n  test:\n    timeout-minutes: 60\n', 'utf8');
	g(['add', GATE_FILE_REL]);
	g(['commit', '-q', '-m', 'raise workflow timeout with owner yes']);
	const headSha = g(['rev-parse', 'HEAD']).trim().toLowerCase();
	const diffOut = g(['diff', '--no-color', '--no-ext-diff', '--no-textconv', '--full-index', '--src-prefix=a/', '--dst-prefix=b/', baseSha, headSha, '--', GATE_FILE_REL]);
	const hunkSha = require('node:crypto').createHash('sha256').update(diffOut, 'utf8').digest('hex');
	return { dir, branch: branchName, baseSha, headSha, hunkSha, git: g };
}

// why: guards rule:outward-acts (a grant that carries a binding but whose hash does not sign it can be moved to another branch, base or hunk)
test('#225-C4 a bound grant signs branch, baseSha, hunkSha and bindFile in a kit-grant/3 hash, and an unbound grant keeps the kit-grant/2 hash', () => {
	const FIXED = 1700000000000;
	const lib = grantLib();
	const repo = mkBoundGrantRepo();
	const plain = lib.writeGrant({ home: newHome(), session: SESSION, tool: 'Bash', act: ACT, card: 'cmsg_card1', now: FIXED });
	assert.equal(plain.branch, undefined, 'an unbound grant carries no binding');
	const fields = [plain.id, plain.session, '', '', plain.tool, plain.act, plain.card, plain.at];
	assert.equal(plain.hash, require('node:crypto').createHash('sha256').update(JSON.stringify(['kit-grant/2', ...fields])).digest('hex'), 'the unbound hash is the kit-grant/2 hash');
	const bound = lib.writeGrant({ home: newHome(), session: SESSION, tool: 'Bash', act: GATE_ACT, card: 'cmsg_card1', now: FIXED, bind: { root: repo.dir, base: repo.baseSha, relFile: GATE_FILE_REL } });
	const expectedBind = { branch: repo.branch, baseSha: repo.baseSha, hunkSha: repo.hunkSha, bindFile: GATE_FILE_REL };
	assert.deepEqual({ branch: bound.branch, baseSha: bound.baseSha, hunkSha: bound.hunkSha, bindFile: bound.bindFile }, expectedBind);
	const boundFields = [bound.id, bound.session, '', '', bound.tool, bound.act, bound.card, bound.at, repo.branch, repo.baseSha, repo.hunkSha, GATE_FILE_REL];
	assert.equal(bound.hash, require('node:crypto').createHash('sha256').update(JSON.stringify(['kit-grant/3', ...boundFields])).digest('hex'), 'the bound hash is the kit-grant/3 hash');
	for (const [k, v] of [['branch', 'feat/other'], ['baseSha', 'c'.repeat(40)], ['hunkSha', 'd'.repeat(64)], ['bindFile', '.github/workflows/other.yml']]) {
		assert.notEqual(lib.hashOf({ ...bound, [k]: v }), bound.hash, `${k} is signed`);
	}
	const without = (g, ...keys) => { const c = { ...g }; for (const k of keys) delete c[k]; return c; };
	for (const k of ['branch', 'baseSha', 'hunkSha', 'bindFile']) assert.notEqual(lib.hashOf(without(bound, k)), bound.hash, `dropping ${k} breaks the hash`);
	assert.notEqual(lib.hashOf(without(bound, 'schema', 'branch', 'baseSha', 'hunkSha', 'bindFile')), bound.hash, 'a grant stripped of its binding is no kit-grant/3');
	assert.notEqual(lib.hashOf({ ...plain, ...expectedBind }), plain.hash, 'a binding added to a kit-grant/2 breaks it');
	assert.equal(lib.SESSION_GRANT_TTL_MS, 4 * 60 * 60 * 1000);
	assert.equal(lib.FRESH_MS, 60 * 60 * 1000);
});

// why: guards rule:outward-acts (a half-bound or malformed binding written into a grant)
test('#225-C4 writeGrant refuses caller-supplied bind fields, non-ci-fix acts, half-bound or non-canonical paths, and detached HEAD, and lowercases the shas', () => {
	const lib = grantLib();
	const repo = mkBoundGrantRepo();
	for (const callerOver of [{ branch: repo.branch }, { baseSha: repo.baseSha }, { hunkSha: repo.hunkSha }, { headSha: repo.headSha }, { bindFile: GATE_FILE_REL }]) {
		assert.throws(() => lib.writeGrant({ home: newHome(), session: SESSION, tool: 'Bash', act: GATE_ACT, card: 'cmsg_card1', ...callerOver }), /caller-supplied/, JSON.stringify(callerOver));
	}
	assert.throws(() => lib.writeGrant({ home: newHome(), session: SESSION, tool: 'Bash', act: GATE_ACT, card: 'cmsg_card1', bind: { root: repo.dir, base: repo.baseSha, end: 'HEAD', relFile: GATE_FILE_REL } }), /caller-shaped/, 'bind.end refused');
	for (const nonGateAct of [ACT, 'git push origin refs/heads/feat/v261', 'ci-fix attempt-2 x']) {
		assert.throws(() => lib.writeGrant({ home: newHome(), session: SESSION, tool: 'Bash', act: nonGateAct, card: 'cmsg_card1', bind: { root: repo.dir, base: repo.baseSha, relFile: GATE_FILE_REL } }), /only for ci-fix gate-yes/, nonGateAct);
	}
	for (const badBind of [
		{ base: repo.baseSha, relFile: GATE_FILE_REL },
		{ root: repo.dir, relFile: GATE_FILE_REL },
		{ root: repo.dir, base: 'g'.repeat(40), relFile: GATE_FILE_REL },
		{ root: repo.dir, base: repo.baseSha },
		{ root: repo.dir, base: repo.baseSha, relFile: 'other.yml' },
		{ root: repo.dir, base: repo.baseSha, relFile: './.github/workflows/ci.yml' },
		{ root: repo.dir, base: repo.baseSha, relFile: '../ci.yml' },
	]) {
		assert.throws(() => lib.writeGrant({ home: newHome(), session: SESSION, tool: 'Bash', act: GATE_ACT, card: 'cmsg_card1', bind: badBind }), /kit-grant\/3|bindFile/, JSON.stringify(badBind));
	}
	const up = lib.writeGrant({ home: newHome(), session: SESSION, tool: 'Bash', act: GATE_ACT, card: 'cmsg_card1', bind: { root: repo.dir, base: repo.baseSha.toUpperCase(), relFile: GATE_FILE_REL } });
	assert.equal(up.baseSha, repo.baseSha);
	assert.equal(up.hunkSha, repo.hunkSha);
	const detachedRepo = mkBoundGrantRepo();
	detachedRepo.git(['checkout', '-q', '--detach']);
	assert.throws(() => lib.writeGrant({ home: newHome(), session: SESSION, tool: 'Bash', act: GATE_ACT, card: 'cmsg_card1', bind: { root: detachedRepo.dir, base: detachedRepo.baseSha, relFile: GATE_FILE_REL } }), /branch tip HEAD|bind context/, 'detached HEAD refused');
});

// why: guards rule:outward-acts (the 4h window leaking to the tool lift or the push check, which keep the pop-up's own hour)
test('#225-C4 a bound ci-fix gate-yes grant lifts for 60m only, git push stays kit-grant/2 60m only, and v3 push grants are refused', () => {
	const FIXED = 1700000000000;
	const lib = grantLib();
	const yes = require('../user/kit-tools/owner-yes.cjs');
	const repo = mkBoundGrantRepo();
	const lifts = (ageMs) => {
		const home = newHome();
		lib.writeGrant({ home, session: SESSION, tool: 'Bash', act: GATE_ACT, card: 'cmsg_card1', now: FIXED - ageMs, bind: { root: repo.dir, base: repo.baseSha, relFile: GATE_FILE_REL } });
		const c = call({ cwd: repo.dir, tool_input: { command: GATE_ACT } });
		return decision(lib.lift({ hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: askText('outside the push bound', c, GATE_ACT) } }, c, home, FIXED));
	};
	assert.equal(lifts(30 * 60 * 1000), 'allow', 'a bound ci-fix gate-yes grant lifts inside 60m');
	assert.equal(lifts(61 * 60 * 1000), 'deny', 'a bound grant does not lift at 61m');
	assert.equal(lifts(95 * 60 * 1000), 'deny', 'nor at 95m');
	const pushAct = 'git push origin refs/heads/feat/v261';
	const coveredV2 = (ageMs, mutate) => {
		const home = newHome();
		const g = lib.writeGrant({ home, session: SESSION, tool: 'Bash', act: pushAct, card: 'cmsg_card1', now: FIXED - ageMs, provider: 'claude', conversationId: SESSION });
		if (mutate) {
			const f = path.join(home, 'kit-grants', `${g.id}.json`);
			fs.writeFileSync(f, JSON.stringify(mutate(JSON.parse(fs.readFileSync(f, 'utf8')))));
		}
		return yes.pushCheck({ home, refs: ['refs/heads/feat/v261'], now: FIXED, sessionId: SESSION, provider: 'claude', remote: 'origin' }).ok;
	};
	assert.equal(coveredV2(30 * 60 * 1000), true, 'the push check reads an unbound kit-grant/2 inside 60m');
	assert.equal(coveredV2(61 * 60 * 1000), false, 'and not past 60m');
	assert.equal(coveredV2(30 * 60 * 1000, (g) => ({ ...g, card: 'cmsg_tampered' })), false, 'a tampered grant breaks the push check hash');
	const plantedHome = newHome();
	const plantedDir = path.join(plantedHome, 'kit-grants');
	fs.mkdirSync(plantedDir, { recursive: true, mode: 0o700 });
	const plantedPushV3 = { schema: 'kit-grant/3', id: 'e'.repeat(64), session: SESSION, provider: 'claude', conversationId: SESSION, tool: 'Bash', act: pushAct, card: 'cmsg_card1', at: new Date(FIXED - 10 * 60 * 1000).toISOString(), branch: repo.branch, baseSha: repo.baseSha, hunkSha: repo.hunkSha };
	plantedPushV3.hash = lib.hashOf(plantedPushV3);
	fs.writeFileSync(path.join(plantedDir, `${plantedPushV3.id}.json`), JSON.stringify(plantedPushV3));
	assert.equal(yes.pushCheck({ home: plantedHome, refs: ['refs/heads/feat/v261'], now: FIXED, sessionId: SESSION, provider: 'claude', remote: 'origin' }).ok, false, 'pushCheck rejects planted v3 push grant even inside 60m');
	const pushCall = call({ cwd: repo.dir, provider: 'claude', tool_input: { command: pushAct } });
	assert.equal(decision(lib.lift({ hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: askText('outside the push bound', pushCall, pushAct) } }, pushCall, plantedHome, FIXED)), 'deny', 'lift rejects planted v3 push grant even inside 60m');
});

// why: pin: the owner reads the window and the binding before the tap; a card that says 60m for a 4h grant or 4h for a 60m one misleads the owner
test('#225-C4 the card text names the binding and says 4h only for a bound ci-fix gate-yes act', () => {
	const lib = grantLib();
	assert.equal(typeof lib.formatOwnerCardPrompt, 'function', 'formatOwnerCardPrompt is exported');
	assert.equal(typeof lib.isBoundCifixAct, 'function', 'isBoundCifixAct is exported');
	const sampleBind = { branch: 'feat/v261', baseSha: 'a'.repeat(40), hunkSha: 'b'.repeat(64), bindFile: GATE_FILE_REL };
	const bound = lib.formatOwnerCardPrompt({ act: GATE_ACT, ...sampleBind });
	assert.match(bound, /TTL 4h/);
	for (const v of Object.values(sampleBind)) assert.ok(bound.includes(v), `the card names ${v}`);
	assert.throws(() => lib.formatOwnerCardPrompt({ act: 'KIT_PUSH_APPROVED=1 git push origin main', ...sampleBind }), /only for ci-fix gate-yes/, 'bound git push card is refused');
	assert.match(lib.formatOwnerCardPrompt({ act: ACT }), /TTL 60m/);
	assert.doesNotMatch(lib.formatOwnerCardPrompt({ act: ACT }), /4h/);
	assert.throws(() => lib.formatOwnerCardPrompt({ act: GATE_ACT, branch: sampleBind.branch }), /baseSha|hunkSha/, 'a half-bound card is refused');
	assert.throws(() => lib.formatOwnerCardPrompt({ act: GATE_ACT, branch: sampleBind.branch, baseSha: sampleBind.baseSha, hunkSha: sampleBind.hunkSha }), /bindFile/, 'missing bindFile is refused');
	assert.equal(lib.isBoundCifixAct('ci-fix   gate-yes x:1'), true);
	assert.equal(lib.isBoundCifixAct('ci-fix attempt-2 x'), false);
	assert.equal(lib.isBoundCifixAct('timeout: 30000,'), false);
});

// why: guards rule:outward-acts (grant.mjs writing a half-bound grant, writing before the card text, or printing a window the closeout check will not give)
test('#225-C4 grant.mjs --prompt prints the card and writes nothing, a bound gate-yes grant says 4h, and caller-bind or bound non-gate acts are refused', () => {
	const repo = mkBoundGrantRepo();
	const liveFlags = ['--repo', repo.dir, '--base', repo.baseSha, '--file', GATE_FILE_REL];
	const home = newHome();
	const run = (args) => spawnSync(process.execPath, [GRANT_CLI, ...args], { encoding: 'utf8', env: { ...ENV, KIT_CLAUDE_HOME: home } });
	const prompt = run(['--prompt', SESSION, 'Bash', GATE_ACT, ...liveFlags]);
	assert.equal(prompt.status, 0, prompt.stderr);
	assert.match(prompt.stdout, /Owner card prompt \(before tap\): .*TTL 4h/);
	assert.equal(fs.existsSync(path.join(home, 'kit-grants')), false, '--prompt needs no card id and writes no grant');
	const noCard = run([SESSION, 'Bash', GATE_ACT]);
	assert.equal(noCard.status, 2, 'a grant with no card id is a usage error');
	for (const refusedFlags of [['--branch', repo.branch], [`--branch=${repo.branch}`], ['--end', 'HEAD'], ['--end=HEAD'], ['--repo', repo.dir, '--base', repo.baseSha]]) {
		const r = run([SESSION, 'Bash', GATE_ACT, 'cmsg_card1', 'claude', SESSION, ...refusedFlags]);
		assert.equal(r.status, 1, r.stdout + r.stderr);
	}
	assert.equal(fs.existsSync(path.join(home, 'kit-grants')) && fs.readdirSync(path.join(home, 'kit-grants')).length > 0, false, 'a refused grant writes nothing');
	const tap = run([SESSION, 'Bash', GATE_ACT, 'cmsg_card1', 'claude', SESSION, ...liveFlags]);
	assert.equal(tap.status, 0, tap.stderr);
	assert.ok(tap.stdout.indexOf('Owner card prompt') < tap.stdout.indexOf('Grant '), 'the card text prints before the grant record');
	assert.match(tap.stdout, /granted at \S+, good until \S+ \(4h\)/);
	const unbound = run([SESSION, 'Bash', ACT, 'cmsg_card2']);
	assert.equal(unbound.status, 0, unbound.stderr);
	assert.match(unbound.stdout, /\(60m\)/);
	assert.doesNotMatch(unbound.stdout, /4h/);
	const boundOther = run([SESSION, 'Bash', ACT, 'cmsg_card3', 'claude', SESSION, ...liveFlags]);
	assert.equal(boundOther.status, 1, 'a bound grant on any non-ci-fix act is refused');
});

// why: catches #232-C bound kit-grant/3 staying valid in lift() after a 1-line edit, branch switch, detached HEAD, or base rebase
test('#232-C 1-line edit, branch switch, detached HEAD, and base rebase void bound kit-grant/3 in lift() even inside 30m', () => {
	const FIXED = 1700000000000;
	const lib = grantLib();
	const repo = mkBoundGrantRepo('feat/u2-lift-void');
	const home = newHome();
	lib.writeGrant({ home, session: SESSION, tool: 'Bash', act: GATE_ACT, card: 'cmsg_u2_void', now: FIXED, bind: { root: repo.dir, base: repo.baseSha, relFile: GATE_FILE_REL } });
	const tryLift = (id) => {
		const c = call({ cwd: repo.dir, tool_use_id: id, tool_input: { command: GATE_ACT } });
		return decision(lib.lift({ hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: askText('outside the gate bound', c, GATE_ACT) } }, c, home, FIXED + 10 * 60 * 1000));
	};
	const wfAbs = path.join(repo.dir, '.github', 'workflows', 'ci.yml');
	fs.appendFileSync(wfAbs, '# 1-line comment edit voids hunkSha\n');
	repo.git(['add', GATE_FILE_REL]);
	repo.git(['commit', '-q', '-m', '1-line edit']);
	assert.equal(tryLift('toolu_u2_edit'), 'deny', '1-line edit voids bound grant in lift');
	repo.git(['reset', '--hard', repo.headSha]);

	repo.git(['checkout', '-q', '-b', 'feat/other-branch']);
	assert.equal(tryLift('toolu_u2_branch'), 'deny', 'branch switch voids bound grant in lift');

	repo.git(['checkout', '-q', '--detach', repo.headSha]);
	assert.equal(tryLift('toolu_u2_detach'), 'deny', 'detached HEAD voids bound grant in lift');

	repo.git(['checkout', '-q', '-B', repo.branch, repo.headSha]);
	assert.equal(tryLift('toolu_u2_restored'), 'allow', 'restoring exact branch and hunk allows once');
});

// why: catches #232-C grant.mjs revoke tombstones failing to block lift() and both owner-yes.cjs copies across sessions
test('#232-C grant.mjs revoke writes id, hash, and card tombstones blocking lift() and both owner-yes.cjs copies', () => {
	const FIXED = 1700000000000;
	const lib = grantLib();
	const userYes = require('../user/kit-tools/owner-yes.cjs');
	const projYes = require('../project/.claude/owner-yes.cjs');
	const repo = mkBoundGrantRepo('feat/u2-revoke');
	const home = newHome();
	const pushAct = 'git push origin refs/heads/feat/u2-revoke';
	const pushG = lib.writeGrant({ home, session: SESSION, provider: 'claude', conversationId: SESSION, tool: 'Bash', act: pushAct, card: 'card-u2-push-rev', now: FIXED });
	const gateG = lib.writeGrant({ home, session: SESSION, provider: 'claude', conversationId: SESSION, tool: 'Bash', act: GATE_ACT, card: 'card-u2-gate-rev', now: FIXED, bind: { root: repo.dir, base: repo.baseSha, relFile: GATE_FILE_REL } });
	assert.equal(userYes.pushCheck({ home, refs: ['refs/heads/feat/u2-revoke'], now: FIXED + 5 * 60 * 1000, sessionId: SESSION, provider: 'claude', remote: 'origin' }).ok, true);
	assert.equal(projYes.pushCheck({ home, refs: ['refs/heads/feat/u2-revoke'], now: FIXED + 5 * 60 * 1000, sessionId: SESSION, provider: 'claude', remote: 'origin' }).ok, true);

	const runCli = (args) => spawnSync(process.execPath, [GRANT_CLI, ...args], { encoding: 'utf8', env: { ...ENV, KIT_CLAUDE_HOME: home } });
	const revPush = runCli(['revoke', pushG.hash]);
	assert.equal(revPush.status, 0, revPush.stderr);
	const revGate = runCli(['revoke', gateG.card]);
	assert.equal(revGate.status, 0, revGate.stderr);
	const gDir = path.join(home, 'kit-grants');
	assert.equal(fs.existsSync(path.join(gDir, `${pushG.hash}.revoked`)), true, 'push hash tombstone exists');
	assert.equal(fs.existsSync(path.join(gDir, `${pushG.id}.revoked`)), true, 'push id tombstone exists');
	assert.equal(fs.existsSync(path.join(gDir, `${gateG.hash}.revoked`)), true, 'gate hash tombstone exists');
	assert.equal(fs.existsSync(path.join(gDir, `${gateG.id}.revoked`)), true, 'gate id tombstone exists');
	assert.equal(fs.existsSync(path.join(gDir, userYes.cardTombstoneName(gateG.card))), true, 'gate card tombstone exists');

	assert.equal(userYes.pushCheck({ home, refs: ['refs/heads/feat/u2-revoke'], now: FIXED + 5 * 60 * 1000, sessionId: SESSION, provider: 'claude', remote: 'origin' }).ok, false, 'user owner-yes.cjs blocks revoked push grant');
	assert.equal(projYes.pushCheck({ home, refs: ['refs/heads/feat/u2-revoke'], now: FIXED + 5 * 60 * 1000, sessionId: SESSION, provider: 'claude', remote: 'origin' }).ok, false, 'project owner-yes.cjs blocks revoked push grant');
	const c = call({ cwd: repo.dir, provider: 'claude', tool_use_id: 'toolu_u2_rev_lift', tool_input: { command: GATE_ACT } });
	assert.equal(decision(lib.lift({ hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: askText('outside the gate bound', c, GATE_ACT) } }, c, home, FIXED + 5 * 60 * 1000)), 'deny', 'lift() blocks revoked bound gate grant');
});
