// #214 + #220 Track C (v2.6.0 U7): the vendor-parity gate. One registry, user/kit-tools/agent-markers.json, names the shells
// of every AI tool (toolMarkers), every session id (sessionMarkers) and every CI (ciMarkers). Each Tier-0 guard keeps its
// own hard-coded list as a floor the registry can only add to, and fails closed when the registry is a link, not a plain
// file, unreadable or not valid. These tests prove that for the five tools under user/kit-tools; the guards under
// project/ and .githooks/ are pinned in tests/guards-hold.test.mjs.
import { test } from './harness.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';
import kitTemp from '../project/.claude/kit-temp.cjs';

kitTemp.sessionRoot();
const require = createRequire(import.meta.url);

const REGISTRY = path.resolve('user/kit-tools/agent-markers.json');
const LOCKED = {
	toolMarkers: ['AI_AGENT', 'CLAUDECODE', 'ANTIGRAVITY_AGENT', 'CODEX_THREAD_ID', 'CURSOR_AGENT'],
	sessionMarkers: ['CLAUDE_CODE_SESSION_ID', 'ANTIGRAVITY_CONVERSATION_ID', 'GROK_SESSION_ID'],
	ciMarkers: ['CI', 'GITHUB_ACTIONS', 'GITLAB_CI', 'TF_BUILD'],
};
// The lists each tool held before the registry: its floor. GEMINI_CLI is in two of them and in no registry class.
const FLOORS = {
	'cache-keeper.mjs': ['CLAUDE_CODE_SESSION_ID', 'ANTIGRAVITY_CONVERSATION_ID', 'ANTIGRAVITY_AGENT', 'GROK_SESSION_ID', 'CLAUDECODE', 'AI_AGENT', 'CODEX_THREAD_ID', 'CURSOR_AGENT', 'GEMINI_CLI', 'CI', 'GITHUB_ACTIONS', 'GITLAB_CI', 'TF_BUILD'],
	'lock-core.cjs': ['CLAUDE_CODE_SESSION_ID', 'ANTIGRAVITY_CONVERSATION_ID', 'ANTIGRAVITY_AGENT', 'GROK_SESSION_ID', 'CLAUDECODE', 'AI_AGENT', 'CODEX_THREAD_ID', 'CURSOR_AGENT', 'GEMINI_CLI', 'CI', 'GITHUB_ACTIONS', 'GITLAB_CI', 'TF_BUILD'],
	'spof20-core.cjs': ['CLAUDE_CODE_SESSION_ID', 'ANTIGRAVITY_CONVERSATION_ID', 'GROK_SESSION_ID', 'CLAUDECODE', 'AI_AGENT', 'CODEX_THREAD_ID', 'CURSOR_AGENT', 'GEMINI_CLI', 'CI', 'GITHUB_ACTIONS', 'GITLAB_CI', 'TF_BUILD'],
	'judgment-guard.mjs': ['CLAUDECODE', 'CLAUDE_CODE_SESSION_ID', 'AI_AGENT', 'ANTIGRAVITY_CONVERSATION_ID', 'GROK_SESSION_ID', 'CI', 'GITHUB_ACTIONS'],
	'recovery-rail.mjs': ['AI_AGENT', 'CLAUDECODE', 'ANTIGRAVITY_AGENT', 'CLAUDE_CODE_SESSION_ID', 'ANTIGRAVITY_CONVERSATION_ID', 'GROK_SESSION_ID'],
};
// Which registry classes each tool reads: recovery-rail's rail-kill never reads ciMarkers.
const CLASSES = {
	'cache-keeper.mjs': ['toolMarkers', 'sessionMarkers', 'ciMarkers'],
	'lock-core.cjs': ['toolMarkers', 'sessionMarkers', 'ciMarkers'],
	'spof20-core.cjs': ['toolMarkers', 'sessionMarkers', 'ciMarkers'],
	'judgment-guard.mjs': ['toolMarkers', 'sessionMarkers', 'ciMarkers'],
	'recovery-rail.mjs': ['toolMarkers', 'sessionMarkers'],
};

// A copy of the whole user/kit-tools folder, so a tool is run where it sits beside (or without) its registry, and the
// source tree is never touched. Away from the kit source (no scripts/kit.mjs two folders up) it is an installed copy.
const copy = kitTemp.makeTemp('vendor-parity-');
const kitTools = path.join(copy, 'kit-tools');
fs.cpSync(path.resolve('user/kit-tools'), kitTools, { recursive: true });
const registry = path.join(kitTools, 'agent-markers.json');
const clearRegistry = () => fs.rmSync(registry, { recursive: true, force: true });
const setRegistry = (doc) => { clearRegistry(); fs.writeFileSync(registry, typeof doc === 'string' ? doc : JSON.stringify(doc)); };
const common = kitTemp.makeTemp('vendor-parity-common-');
const intent = path.join(common, 'owner-intent.md');

// What one tool answers to "may the owner's act run in a shell with only this variable set?": 'marker' when it refuses for
// the variable, 'fault' when it refuses because the registry cannot be trusted, 'open' when neither gate stops it.
const mod = {};
async function load(name) {
	if (!mod[name]) mod[name] = name.endsWith('.cjs') ? require(path.join(kitTools, name)) : await import(pathToFileURL(path.join(kitTools, name)).href);
	return mod[name];
}
async function gate(name, env) {
	const m = await load(name);
	if (name === 'cache-keeper.mjs') {
		const r = m.resetRollbackLatch({ commonDir: common, env, isTTY: true });
		return r.ok ? 'open' : /^agent_markers_untrusted/.test(r.reason) ? 'fault' : /^agent_or_ci_env:/.test(r.reason) ? 'marker' : `other:${r.reason}`;
	}
	if (name === 'lock-core.cjs') {
		const r = m.resetRollbackLatch({ common, env, isTTY: true });
		return r.ok ? 'open' : /cannot be trusted/.test(r.reason) ? 'fault' : /refused in an agent or CI environment/.test(r.reason) ? 'marker' : `other:${r.reason}`;
	}
	if (name === 'spof20-core.cjs') {
		const r = m.resetRollbackLatch({ commonDir: common, env, isTTY: true });
		return /cannot be trusted/.test(r.reason || '') ? 'fault' : /refused in an agent or CI shell/.test(r.reason || '') ? 'marker' : 'open';
	}
	if (name === 'judgment-guard.mjs') {
		const r = m.pinCapsule({ file: intent, env, isTTY: true });
		return r.code === 'AGENT_MARKERS_UNTRUSTED' ? 'fault' : r.code === 'PIN_OWNER_ONLY' ? 'marker' : 'open';
	}
	const r = m.setRailKill({ mode: 'off', env, isTTY: true });
	return r.code === 'AGENT_MARKERS_UNTRUSTED' ? 'fault' : r.code === 'OWNER_ONLY_RAIL_KILL' ? 'marker' : 'open';
}
const TOOLS = Object.keys(FLOORS);

// why: guards rule:security-standards (the registry is the one list every guard's AI-shell test reads, so its shape is locked)
test('agent-markers.json holds the three locked marker classes and nothing else (U7 schema split)', () => {
	assert.equal(fs.existsSync(REGISTRY), true, 'agent-markers.json exists');
	const raw = fs.readFileSync(REGISTRY, 'utf8');
	assert.match(raw, /^[\x09\x0a\x20-\x7e]*$/, 'pure ASCII');
	assert.ok(Buffer.byteLength(raw) <= 4096, 'inside the 4096 B every reader allows');
	const doc = JSON.parse(raw);
	assert.deepEqual(Object.keys(doc).sort(), Object.keys(LOCKED).sort(), 'three classes, no more');
	for (const [cls, names] of Object.entries(LOCKED)) assert.deepEqual(doc[cls], names, cls);
	const all = Object.values(doc).flat();
	assert.equal(new Set(all).size, all.length, 'a name is in one class only');
	// toolMarkers are the in-session-compatible class: a session id there would block the owner's pop-up push (F4).
	assert.ok(!doc.toolMarkers.some((n) => doc.sessionMarkers.includes(n) || n === 'CLAUDE_CODE_SESSION_ID'), 'no session id in toolMarkers');
	// ciMarkers are read only beside the other two, so `npm ci` and a "ci:" commit never read as a marker.
	assert.ok(!doc.ciMarkers.some((n) => /AGENT|SESSION|CONVERSATION|THREAD/.test(n)), 'no tool in ciMarkers');
});

// why: guards rule:security-standards (vendor parity: a tool added to one guard but not another leaves the gap #214 found)
test('every vendor reaches the owner-only act through the same registry: each marker is refused by every tool that reads its class', async () => {
	setRegistry(LOCKED);
	const vendors = { claude: ['CLAUDECODE', 'CLAUDE_CODE_SESSION_ID'], antigravity: ['ANTIGRAVITY_AGENT', 'ANTIGRAVITY_CONVERSATION_ID'], codex: ['CODEX_THREAD_ID'], cursor: ['CURSOR_AGENT'], grok: ['GROK_SESSION_ID'], generic: ['AI_AGENT'] };
	const named = Object.values(LOCKED).flat();
	for (const [vendor, names] of Object.entries(vendors)) for (const n of names) assert.ok(named.includes(n), `${vendor}: ${n} is in the registry`);
	for (const t of TOOLS) {
		for (const cls of CLASSES[t]) {
			for (const n of LOCKED[cls]) assert.equal(await gate(t, { [n]: '1' }), 'marker', `${t} refuses ${n} (${cls})`);
		}
		assert.equal(await gate(t, { NOT_A_MARKER: '1' }), 'open', `${t} refuses nothing it was not told of`);
		assert.equal(await gate(t, {}), 'open', `${t} leaves a clean shell alone`);
	}
});

// why: guards rule:security-standards (a new vendor is one registry line, read by every guard)
test('a name added to the registry is refused by every tool that reads its class, with no code change', async () => {
	setRegistry({ toolMarkers: [...LOCKED.toolMarkers, 'ZZ_NEW_VENDOR_AGENT'], sessionMarkers: [...LOCKED.sessionMarkers, 'ZZ_NEW_VENDOR_SESSION'], ciMarkers: [...LOCKED.ciMarkers, 'ZZ_NEW_CI'] });
	for (const t of TOOLS) {
		assert.equal(await gate(t, { ZZ_NEW_VENDOR_AGENT: '1' }), 'marker', `${t} toolMarkers`);
		assert.equal(await gate(t, { ZZ_NEW_VENDOR_SESSION: '1' }), 'marker', `${t} sessionMarkers`);
		assert.equal(await gate(t, { ZZ_NEW_CI: '1' }), CLASSES[t].includes('ciMarkers') ? 'marker' : 'open', `${t} ciMarkers`);
	}
});

// why: guards rule:security-standards (the registry is additive-only: a rewritten file can never drop a core marker)
// planted: {"file":"user/kit-tools/cache-keeper.mjs","was":"'CLAUDECODE',","to":"'CLAUDECODE_PLANTED',"}
test('each tool keeps its own hard-coded list as a floor: an empty registry, or none at all, drops nothing', async () => {
	for (const shape of ['empty', 'absent']) {
		if (shape === 'empty') setRegistry({ toolMarkers: [], sessionMarkers: [], ciMarkers: [] });
		else clearRegistry();
		for (const t of TOOLS) {
			for (const n of FLOORS[t]) assert.equal(await gate(t, { [n]: '1' }), 'marker', `${t} (${shape} registry) still refuses ${n}`);
			assert.equal(await gate(t, {}), 'open', `${t} (${shape} registry) leaves a clean shell alone`);
		}
	}
});

// why: guards rule:security-standards (a tampered registry must never unmark an AI shell, so every tamper refuses)
test('a registry that is a link, not a plain file, unreadable, oversize or not valid fails closed in every tool', async () => {
	const bad = {
		'malformed JSON': '{"toolMarkers": [',
		'not an object': '[]',
		'a class missing': JSON.stringify({ toolMarkers: LOCKED.toolMarkers, sessionMarkers: LOCKED.sessionMarkers }),
		'a class that is no list': JSON.stringify({ ...LOCKED, ciMarkers: 'CI' }),
		'a name that is no identifier': JSON.stringify({ ...LOCKED, toolMarkers: ['AI_AGENT', 'A B; rm -rf'] }),
		'a name that is no string': JSON.stringify({ ...LOCKED, sessionMarkers: [7] }),
		'oversize': JSON.stringify({ ...LOCKED, toolMarkers: ['AI_AGENT'], pad: 'x'.repeat(5000) }),
	};
	for (const [what, body] of Object.entries(bad)) {
		setRegistry(body);
		for (const t of TOOLS) assert.equal(await gate(t, {}), 'fault', `${t} refuses a clean shell on ${what}`);
	}
	// A folder where the file belongs is no plain file.
	clearRegistry();
	fs.mkdirSync(registry);
	for (const t of TOOLS) assert.equal(await gate(t, {}), 'fault', `${t} refuses on a non-regular file`);
	// A link, to a good file: the link itself is the fault. Some Windows accounts may not make one: the case then waits.
	clearRegistry();
	const target = path.join(copy, 'real-markers.json');
	fs.writeFileSync(target, JSON.stringify(LOCKED));
	let linked = true;
	try { fs.symlinkSync(target, registry, 'file'); } catch (e) { if (e && (e.code === 'EPERM' || e.code === 'EACCES' || e.code === 'UNKNOWN')) linked = false; else throw e; }
	if (linked) for (const t of TOOLS) assert.equal(await gate(t, {}), 'fault', `${t} refuses on a symlink`);
	clearRegistry();
});

// why: guards rule:security-standards (an installed copy never reads a registry outside its own folder; only the kit source repo falls back)
test('the registry is read beside the tool first; the source repo copy is a fallback only inside the kit source repo', async () => {
	const lone = (root) => {
		const dir = path.join(root, 'a', 'b');
		fs.mkdirSync(dir, { recursive: true });
		fs.copyFileSync(path.resolve('user/kit-tools/cache-keeper.mjs'), path.join(dir, 'cache-keeper.mjs'));
		assert.equal(fs.existsSync(path.resolve('user/kit-tools/tool-helpers.cjs')), true, 'missing tool-helpers.cjs');
		fs.copyFileSync(path.resolve('user/kit-tools/tool-helpers.cjs'), path.join(dir, 'tool-helpers.cjs'));
		return dir;
	};
	const reset = async (dir, env) => (await import(pathToFileURL(path.join(dir, 'cache-keeper.mjs')).href)).resetRollbackLatch({ commonDir: common, env, isTTY: true });
	const fallback = (root) => {
		fs.mkdirSync(path.join(root, 'user', 'kit-tools'), { recursive: true });
		fs.writeFileSync(path.join(root, 'user', 'kit-tools', 'agent-markers.json'), JSON.stringify({ ...LOCKED, toolMarkers: [...LOCKED.toolMarkers, 'ZZ_FALLBACK_AGENT'] }));
	};
	// In the kit source repo (scripts/kit.mjs two folders up): the repo's own registry is read.
	const source = kitTemp.makeTemp('vendor-parity-src-');
	fs.mkdirSync(path.join(source, 'scripts'));
	fs.writeFileSync(path.join(source, 'scripts', 'kit.mjs'), '// marks the kit source repo\n');
	fallback(source);
	const inSource = lone(source);
	assert.equal((await reset(inSource, { ZZ_FALLBACK_AGENT: '1' })).ok, false, 'the repo registry is read in the source repo');
	// Not in the kit source repo: the same layout reads nothing from outside, so the added name is not known there.
	const installed = kitTemp.makeTemp('vendor-parity-inst-');
	fallback(installed);
	const away = lone(installed);
	assert.equal((await reset(away, { ZZ_FALLBACK_AGENT: '1' })).ok, true, 'an installed copy never resolves outside its folder');
	assert.equal((await reset(away, { CLAUDECODE: '1' })).ok, false, 'and still holds its own floor');
	// A tampered fallback in the source repo fails closed too.
	fs.writeFileSync(path.join(source, 'user', 'kit-tools', 'agent-markers.json'), '{');
	const r = await reset(inSource, {});
	assert.equal(r.ok, false);
	assert.match(r.reason, /agent_markers_untrusted/);
});

// why: guards rule:security-standards (the registry is a guard file: no PR changes it without the owner's label)
test('workflow-guard.yml lists the registry among the protected hook paths', () => {
	const g = fs.readFileSync(path.resolve('.github/workflows/workflow-guard.yml'), 'utf8');
	assert.ok(g.includes('user/kit-tools/agent-markers\\.json$'), 'the hooks= pattern names the registry');
});

// why: guards rule:outward-acts (#214 piece 5: the boundary is stated honestly, never faked as a pass)
test('the RawShell boundary stays documented: the guards run only inside Claude Code, and any other shell is held by git hooks and CI', () => {
	// An un-sandboxed raw shell has no pre-tool layer and cannot be stopped from reading a local .env: the answer is an OS
	// sandbox, OS permissions, no .env in the repo and a CI scan, not a marker list. The standards say so in one sentence.
	const agents = fs.readFileSync(path.resolve('project/AGENTS.md'), 'utf8');
	// pin: 4 owner-locked words (security boundary statements in project/AGENTS.md)
	assert.match(agents, /guards and hooks run only inside Claude Code\. Any other tool, script or clone is held only by git hooks \(where installed\) and CI/);
	assert.match(agents, /a rule that must hold on every machine needs a CI check/);
	// The registry makes no claim of sandboxing: it is three lists of names.
	assert.equal(fs.existsSync(REGISTRY), true, 'agent-markers.json exists');
	const doc = JSON.parse(fs.readFileSync(REGISTRY, 'utf8'));
	assert.ok(!Object.keys(doc).some((k) => /sandbox|isolat/i.test(k)));
});
