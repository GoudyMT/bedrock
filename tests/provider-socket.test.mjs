// Intake #189 provider socket (v2.6.0 U1). The module is a pure table plus four pure functions; the live piping stays
// authoritative, so these tests pin the socket against the live code where it can be reached and against the contract where not.
import { test } from './harness.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const kitTemp = require('../project/.claude/kit-temp.cjs');
const FILE = path.resolve('user/kit-tools/provider-socket.mjs');
const load = async () => {
	assert.equal(fs.existsSync(FILE), true, 'user/kit-tools/provider-socket.mjs is missing');
	return import(`file://${FILE.replace(/\\/g, '/')}`);
};
const IDS = ['anthropic', 'google', 'openai', 'xai', 'ollama'];
const FIELDS = ['id', 'cliBin', 'configEnv', 'loginFile', 'refreshOf', 'keyVars', 'ownScrub', 'isolateHome', 'promptCacheEnv', 'armPins', 'roFlagsAsk', 'roFlagsBehave', 'roSettingsSpec', 'streamKind', 'toolAliases', 'sessionLine'];
const ALL_KEYS = ['ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'GEMINI_API_KEY', 'GOOGLE_API_KEY', 'OPENAI_API_KEY', 'XAI_API_KEY', 'OLLAMA_API_KEY'];

// why: catches a vendor entry that drops one of the 16 fields instead of failing loudly
test('the socket table holds exactly the 5 vendors and each carries all 16 fields', async () => {
	const m = await load();
	assert.deepEqual(Object.keys(m.PROVIDER_SOCKETS), IDS);
	assert.deepEqual([...m.SOCKET_FIELDS], FIELDS);
	for (const id of IDS) assert.deepEqual(Object.keys(m.PROVIDER_SOCKETS[id]).sort(), [...FIELDS].sort(), id);
	assert.deepEqual(m.validateSocketTable(), []);
	assert.equal(Object.isFrozen(m.PROVIDER_SOCKETS), true);
	assert.equal(Object.isFrozen(m.PROVIDER_SOCKETS.google), true);
});

// why: catches unpinned controls where a renamed field could hide across the 16 fields or a 6th provider
test('each of 16 dropped fields is caught, and a 6th provider needs one entry (negative controls)', async () => {
	const m = await load();
	for (const f of FIELDS) {
		const s = { ...m.PROVIDER_SOCKETS.xai };
		delete s[f];
		const errs = m.validateSocketTable({ xai: s });
		assert.ok(errs.some((e) => e.includes(f)), `dropping ${f} must be caught: ${errs.join('|')}`);
	}
	assert.ok(m.validateSocketTable({ xai: { ...m.PROVIDER_SOCKETS.xai, extra: 1 } }).some((e) => e.includes('extra')));
	assert.ok(m.validateSocketTable({ xai: { ...m.PROVIDER_SOCKETS.xai, id: 'other' } }).some((e) => e.includes('id')));
	assert.ok(m.validateSocketTable({ xai: { ...m.PROVIDER_SOCKETS.xai, streamKind: 'nope' } }).some((e) => e.includes('streamKind')));
	assert.ok(m.validateSocketTable({ xai: { ...m.PROVIDER_SOCKETS.xai, keyVars: ['xai_api_key'] } }).some((e) => e.includes('keyVars')));
	assert.ok(m.validateSocketTable({}).length > 0);
	// a 6th vendor is one entry
	const sixth = { ...m.PROVIDER_SOCKETS.xai, id: 'mistral', cliBin: 'vibe', keyVars: ['MISTRAL_API_KEY'], ownScrub: [], configEnv: 'MISTRAL_HOME', loginFile: null, refreshOf: null };
	const table = { ...m.PROVIDER_SOCKETS, mistral: sixth };
	assert.deepEqual(m.validateSocketTable(table), []);
	const r = m.buildProviderChildEnv('mistral', { hostEnv: { MISTRAL_API_KEY: 'k', XAI_API_KEY: 'x' }, table });
	assert.equal(r.env.MISTRAL_API_KEY, undefined);
	const other = m.buildProviderChildEnv('xai', { hostEnv: { MISTRAL_API_KEY: 'k' }, table });
	assert.equal(other.env.MISTRAL_API_KEY, undefined, 'a 6th vendor key never reaches another seat');
});

// why: pin: catches a typo'd VALUE that keeps the shape across cli names, config env, login files, stream kinds and ask alias
test('canary values: cli names, config env, login files, stream kinds and ask alias', async () => {
	const { PROVIDER_SOCKETS: S } = await load();
	assert.deepEqual(IDS.map((i) => S[i].cliBin), ['claude', 'agy', 'codex', 'grok', 'ollama']);
	assert.deepEqual(IDS.map((i) => S[i].configEnv), ['CLAUDE_CONFIG_DIR', null, 'CODEX_HOME', 'XAI_CONFIG_DIR', null]);
	assert.deepEqual(IDS.map((i) => S[i].loginFile), ['.credentials.json', null, 'auth.json', 'auth.json', null]);
	assert.deepEqual(IDS.map((i) => S[i].streamKind), ['claude-stream-json', 'agy-stream-json', 'codex-json', 'grok-stream-json', 'text']);
	assert.deepEqual(S.ollama.keyVars, ['OLLAMA_API_KEY']);
	assert.equal(S.anthropic.armPins, true);
	assert.equal(S.google.isolateHome, true);
	assert.equal(S.anthropic.promptCacheEnv.CLAUDE_CODE_PROMPT_CACHE_TTL, '5m');
	assert.equal(S.google.promptCacheEnv.AGY_CLI_DISABLE_AUTO_UPDATE, 'true');
	assert.equal(S.anthropic.refreshOf({ claudeAiOauth: { refreshToken: 'r' } }), 'r');
	assert.equal(S.openai.refreshOf({ tokens: { refresh_token: 'r' } }), 'r');
	assert.equal(S.xai.refreshOf({ refreshToken: 'r' }), 'r');
	for (const i of IDS) assert.equal(S[i].toolAliases.ask_question, 'AskUserQuestion', i);
});

// why: pin: catches early removal of old piping before live gates G8, G9 and G10 clear
test('readyToRemoveOldPiping is false and follows the three pending gates', async () => {
	const m = await load();
	assert.equal(m.readyToRemoveOldPiping, false);
	assert.deepEqual(['G8', 'G9', 'G10'].map((g) => m.CUTOVER_GATES[g]), ['pending', 'pending', 'pending']);
	assert.deepEqual(['G1', 'G2', 'G3', 'G4', 'G5', 'G6', 'G7'].map((g) => m.CUTOVER_GATES[g]), Array(7).fill('pass'));
});

// why: catches foreign vendor key leaks or unapproved own-key exposure across the 5x5 key matrix
test('5x5 key matrix, billing off and on: 0 foreign leaks, own keys only on opt-in', async () => {
	const m = await load();
	const host = Object.fromEntries(ALL_KEYS.map((k) => [k, `v-${k}`]));
	let pairs = 0;
	for (const p of IDS) {
		for (const billing of [false, true]) {
			const { env } = m.buildProviderChildEnv(p, { hostEnv: host, billing });
			const own = m.PROVIDER_SOCKETS[p].keyVars;
			for (const k of ALL_KEYS) {
				pairs += 1;
				if (own.includes(k) && billing) assert.equal(env[k], `v-${k}`, `${p} keeps own ${k}`);
				else assert.equal(env[k], undefined, `${p} billing=${billing} leaked ${k}`);
			}
		}
	}
	assert.equal(pairs, 5 * 2 * 7);
	// the env flag is the default source of the opt-in, and any case spelling goes on Windows
	const lowerAnthropicKey = ['anthropic', 'api', 'key'].join('_');
	const viaEnv = m.buildProviderChildEnv('openai', { hostEnv: { KIT_ALLOW_API_KEY_BILLING: '1', OPENAI_API_KEY: 'o', [lowerAnthropicKey]: 'a' } });
	assert.equal(viaEnv.env.OPENAI_API_KEY, 'o');
	assert.equal(viaEnv.env[lowerAnthropicKey], undefined);
	assert.equal(viaEnv.auth, 'api-key');
});

// why: catches GH_CONFIG_DIR or Ollama key leaks across any vendor and verifies input immutability
test('GH_CONFIG_DIR and the Ollama key are stripped for every vendor, and the input is not changed', async () => {
	const m = await load();
	const host = { GH_CONFIG_DIR: '/h/gh', KIT_GH_CONFIG_DIR: '/h/gh', OLLAMA_API_KEY: 'o', PATH: '/bin', ACTIONS_ID_TOKEN_REQUEST_URL: 'u', GOOGLE_APPLICATION_CREDENTIALS: 'f' };
	const snapshot = JSON.stringify(host);
	for (const p of IDS.filter((i) => i !== 'ollama')) {
		const { env, stripped } = m.buildProviderChildEnv(p, { hostEnv: host, billing: true });
		for (const k of ['GH_CONFIG_DIR', 'KIT_GH_CONFIG_DIR', 'OLLAMA_API_KEY', 'ACTIONS_ID_TOKEN_REQUEST_URL', 'GOOGLE_APPLICATION_CREDENTIALS']) assert.equal(env[k], undefined, `${p} kept ${k}`);
		assert.equal(env.PATH, '/bin');
		assert.ok(stripped.includes('GH_CONFIG_DIR'));
	}
	assert.equal(JSON.stringify(host), snapshot);
	assert.equal(m.buildProviderChildEnv('ollama', { hostEnv: host }).env.GH_CONFIG_DIR, undefined);
});

// why: catches another vendor's login or config folder reaching a seat or HOME being dropped
test('login and config folders: other vendors go, the seat own folder is set, HOME is never dropped', async () => {
	const m = await load();
	const host = { CLAUDE_CONFIG_DIR: '/c', CLAUDE_CODE_OAUTH_TOKEN: 't', CODEX_HOME: '/x', XAI_CONFIG_DIR: '/g', GEMINI_HOME: '/m', KIT_AGY_HOME: '/a', AGY_X: '1', ANTIGRAVITY_Y: '1', CLOUDSDK_CONFIG: '/s', HOME: '/tmp/u', USERPROFILE: 'C:\\u' };
	const a = m.buildProviderChildEnv('anthropic', { hostEnv: host, configDir: '/own' });
	assert.equal(a.env.CLAUDE_CONFIG_DIR, '/own');
	assert.equal(a.env.CLAUDE_CODE_OAUTH_TOKEN, 't', 'the anthropic seat keeps its own pins');
	for (const k of ['CODEX_HOME', 'XAI_CONFIG_DIR', 'GEMINI_HOME', 'KIT_AGY_HOME', 'AGY_X', 'ANTIGRAVITY_Y', 'CLOUDSDK_CONFIG']) assert.equal(a.env[k], undefined, k);
	const o = m.buildProviderChildEnv('openai', { hostEnv: host, configDir: '/own' });
	assert.equal(o.env.CODEX_HOME, '/own');
	for (const k of ['CLAUDE_CONFIG_DIR', 'CLAUDE_CODE_OAUTH_TOKEN', 'XAI_CONFIG_DIR']) assert.equal(o.env[k], undefined, k);
	assert.equal(o.env.HOME, '/tmp/u');
	const g = m.buildProviderChildEnv('google', { hostEnv: host, configDir: '/iso' });
	assert.equal(g.env.AGY_CLI_DISABLE_AUTO_UPDATE, 'true');
	assert.equal(g.env.HOME, '/iso');
	assert.equal(g.env.USERPROFILE, '/iso');
	assert.equal(g.env.GEMINI_HOME, undefined);
	assert.equal(g.env.CLAUDE_CODE_OAUTH_TOKEN, undefined);
});

// why: catches AGY_CLI_FORCE_FILE_TOKEN_STORAGE leaking without opt-in or to non-google vendors
test('google keeps AGY_CLI_FORCE_FILE_TOKEN_STORAGE only when opted in; others never', async () => {
	const m = await load();
	const on = m.buildProviderChildEnv('google', { hostEnv: { agy_cli_force_file_token_storage: '1' } });
	assert.equal(on.env.AGY_CLI_FORCE_FILE_TOKEN_STORAGE, 'true');
	const off = m.buildProviderChildEnv('google', { hostEnv: { AGY_CLI_FORCE_FILE_TOKEN_STORAGE: '0' } });
	assert.equal(off.env.AGY_CLI_FORCE_FILE_TOKEN_STORAGE, undefined);
	assert.equal(m.buildProviderChildEnv('openai', { hostEnv: { AGY_CLI_FORCE_FILE_TOKEN_STORAGE: '1' } }).env.AGY_CLI_FORCE_FILE_TOKEN_STORAGE, undefined);
});

// why: catches an unknown provider falling back silently instead of throwing in every pure function
test('an unknown provider throws in every pure function', async () => {
	const m = await load();
	for (const call of [
		() => m.buildProviderChildEnv('nope', {}),
		() => m.buildSessionStartLine('nope', { toolsDir: '/k' }),
		() => m.validateRoSettings('nope', '{}'),
		() => m.normalizeToolEvent('nope', 'read', {}),
		() => m.buildProviderChildEnv('__proto__', {}),
		() => m.normalizeToolEvent(undefined, 'read', {}),
	]) assert.throws(call, /provider-socket: provider/);
});

// why: catches session line drift from agy-adapter, non-empty noKit output, or host home leaks
test('session line: parity with agy-adapter, 0 B on noKit or empty provider, no ~ and no host home', async () => {
	const m = await load();
	const { buildSessionStartLine: live } = require(path.resolve('user/kit-tools/agy-adapter.cjs'));
	const dir = path.join(os.tmpdir(), 'kit-iso', '.claude');
	for (const p of IDS) {
		const line = m.buildSessionStartLine(p, { toolsDir: dir });
		assert.equal(line, live(p, { toolsDir: dir }), p);
		assert.match(line, /^Kit tools this session: /);
		assert.equal(/[^\x20-\x7e]/.test(line), false);
		assert.equal(line.includes('~'), false);
		assert.equal(line.includes('\\'), false);
		assert.equal(m.buildSessionStartLine(p, { toolsDir: dir, noKit: true }), '');
	}
	assert.equal(m.buildSessionStartLine('', { toolsDir: dir }), '');
	assert.equal(m.buildSessionStartLine('  ', { toolsDir: dir }), '');
	const tilde = m.buildSessionStartLine('google', { toolsDir: '~/x/.claude', homeDir: dir });
	assert.equal(tilde.includes('~'), false);
	assert.ok(tilde.includes(dir.replace(/\\/g, '/').replace(/\/+$/, '')));
});

const AGY_OK = { agentMode: '', permissions: { allow: ['read_file(*)'], deny: ['command(*)', 'write_file(*)', 'read_url(*)', 'execute_url(*)', 'mcp(*)'] } };

// why: catches read-only settings verdict drift from the live agy inspector across all 13 fixtures
test('read-only settings: verdict equals the live agy inspector on 13 fixtures, other vendors skip', async () => {
	const m = await load();
	const recall = await import(`file://${path.resolve('scripts/recall.mjs').replace(/\\/g, '/')}`);
	const dir = kitTemp.makeTemp('ro-fixture-');
	try {
		const wrongDeny = { ...AGY_OK, permissions: { ...AGY_OK.permissions, deny: ['command(*)'] } };
		const fixtures = {
			ok: JSON.stringify(AGY_OK),
			okNoAllow: JSON.stringify({ agentMode: '', permissions: { deny: AGY_OK.permissions.deny } }),
			missingDeny: JSON.stringify(wrongDeny),
			banned: `${JSON.stringify(AGY_OK)} --dangerously-skip-permissions`,
			badAllow: JSON.stringify({ ...AGY_OK, permissions: { ...AGY_OK.permissions, allow: ['command(*)'] } }),
			extraTop: JSON.stringify({ ...AGY_OK, extra: 1 }),
			extraPerm: JSON.stringify({ ...AGY_OK, permissions: { ...AGY_OK.permissions, ask: [] } }),
			agentMode: JSON.stringify({ ...AGY_OK, agentMode: 'x' }),
			empty: '',
			nonAscii: JSON.stringify({ ...AGY_OK, note: 'caf\u00e9' }),
			big: JSON.stringify({ ...AGY_OK, pad: 'x'.repeat(5000) }),
			notJson: '{nope',
			array: '[]',
		};
		let n = 0;
		for (const [name, text] of Object.entries(fixtures)) {
			const f = path.join(dir, `${name}.json`);
			fs.writeFileSync(f, text);
			const live = recall.inspectAgyRoSettings(f);
			const mine = m.validateRoSettings('google', Buffer.from(text, 'utf8'));
			assert.equal(mine.ok, live.ok, `${name}: ${mine.error} vs ${live.error}`);
			assert.equal(mine.exitCode, live.exitCode, name);
			assert.equal(m.inspectRoSettingsFile('google', f).ok, live.ok, `${name} (file)`);
			n += 1;
		}
		assert.equal(n, 13);
		// file-level classes: missing and a second hard link
		assert.equal(m.inspectRoSettingsFile('google', path.join(dir, 'absent.json')).ok, false);
		const hard = path.join(dir, 'hard.json');
		fs.linkSync(path.join(dir, 'ok.json'), hard);
		assert.equal(m.inspectRoSettingsFile('google', hard).ok, false);
		assert.equal(recall.inspectAgyRoSettings(hard).ok, false);
		fs.unlinkSync(hard);
		const sym = path.join(dir, 'sym.json');
		let linked = true;
		try { fs.symlinkSync(path.join(dir, 'ok.json'), sym); } catch { linked = false; } // EPERM without developer mode
		if (linked) assert.equal(m.inspectRoSettingsFile('google', sym).ok, false);
	} finally {
		fs.rmSync(dir, { recursive: true, force: true });
	}
	assert.equal(m.inspectRoSettingsFile('google').ok, true, 'the shipped scripts/agy-ro-settings.json holds');
	for (const p of ['anthropic', 'openai', 'xai', 'ollama']) assert.equal(m.validateRoSettings(p, 'anything').skipped, true);
});

// why: pin: catches sandbox flag drift from the live recall-behave and recall adapters
test('read-only flags: equal the live recall-behave and recall adapters', async () => {
	const m = await load();
	const behave = await import(`file://${path.resolve('scripts/recall-behave.mjs').replace(/\\/g, '/')}`);
	const recall = await import(`file://${path.resolve('scripts/recall.mjs').replace(/\\/g, '/')}`);
	for (const p of ['anthropic', 'google', 'openai', 'xai']) {
		assert.deepEqual([...m.PROVIDER_SOCKETS[p].roFlagsBehave], behave.roSandboxFlags(p), `${p} behave`);
		assert.deepEqual([...m.PROVIDER_SOCKETS[p].roFlagsAsk], [...recall.PROVIDER_ADAPTERS[p].roFlags], `${p} ask`);
	}
	assert.notDeepEqual(m.PROVIDER_SOCKETS.anthropic.roFlagsAsk, m.PROVIDER_SOCKETS.anthropic.roFlagsBehave, 'the 2 declared anthropic sets');
	assert.deepEqual(m.PROVIDER_SOCKETS.ollama.roFlagsAsk, []);
	for (const p of ['anthropic', 'google', 'openai', 'xai']) assert.deepEqual([...m.PROVIDER_SOCKETS[p].keyVars], [...recall.PROVIDER_ADAPTERS[p].keyVars], `${p} keys`);
});

// why: catches vendor tool name normalization drift including ask_question alias and unmapped pass-through
test('normalizeToolEvent: canonical shapes, ask_question alias, unmapped names pass through', async () => {
	const m = await load();
	for (const p of IDS) {
		assert.deepEqual(m.normalizeToolEvent(p, 'ask_question', { q: 1 }), { name: 'AskUserQuestion', input: { q: 1 } }, p);
		assert.equal(m.normalizeToolEvent(p, 'ASK_USER_QUESTION', {}).name, 'AskUserQuestion');
		assert.equal(m.normalizeToolEvent(p, 'request_user_input', {}).name, 'AskUserQuestion');
		assert.equal(m.normalizeToolEvent(p, 'view_file', { AbsolutePath: '/a' }).input.file_path, '/a');
		assert.equal(m.normalizeToolEvent(p, 'grep_search', { SearchPath: '/d' }).input.path, '/d');
		assert.equal(m.normalizeToolEvent(p, 'find_by_name', { Pattern: '*.js', SearchDirectory: '/d' }).input.pattern, '*.js');
		assert.equal(m.normalizeToolEvent(p, 'run_command', { CommandLine: 'ls' }).input.command, 'ls');
		assert.equal(m.normalizeToolEvent(p, 'write_to_file', { TargetFile: '/t' }).name, 'Edit');
		assert.equal(m.normalizeToolEvent(p, 'activate_skill', { name: 's' }).input.skill, 's');
		assert.deepEqual(m.normalizeToolEvent(p, 'mystery_tool', { a: 1 }), { name: 'mystery_tool', input: { a: 1 } });
	}
	assert.deepEqual(m.normalizeToolEvent('google', null, null), { name: '', input: {} });
	const raw = { path: '/p' };
	m.normalizeToolEvent('xai', 'read', raw);
	assert.deepEqual(raw, { path: '/p' }, 'the input is copied, not changed');
});

// why: catches normalizeToolEvent drift against the live recall-behave stream parser for each vendor tool call
test('normalizeToolEvent matches the live recall-behave stream parse for each vendor tool call', async () => {
	const m = await load();
	const behave = await import(`file://${path.resolve('scripts/recall-behave.mjs').replace(/\\/g, '/')}`);
	assert.deepEqual([...behave.ASK_TOOL_ALIASES].sort(), ['ask_question', 'ask_user_question', 'request_user_input']);
	const agy = JSON.stringify({ event: 'step_update', step_update: { step_type: 'tool', tool_name: 'view_file', tool_info: { parameters: { AbsolutePath: '/z' } }, step_index: 1, state: 'DONE' } });
	const ev = behave.parseProviderStream('google', `${agy}\n`);
	assert.equal(ev.calls.length, 1);
	assert.deepEqual(ev.calls[0], m.normalizeToolEvent('google', 'view_file', { AbsolutePath: '/z' }));
});
