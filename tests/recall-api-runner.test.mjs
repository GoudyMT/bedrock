// Tests for clean-room HTTPS recall runner: 0 parent-walk, allowlist env, .cjs bridge, Bash/Edit refusal, R7 canary, K5/K7, and 4-metric soak.
import { test } from './harness.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import kitTemp from '../project/.claude/kit-temp.cjs';

kitTemp.sessionRoot();
const RUNNER_PATH = path.resolve('scripts/recall-api-runner.mjs');
const RUNNER_URL = pathToFileURL(RUNNER_PATH).href;
const loadRunner = () => {
	assert.ok(fs.existsSync(RUNNER_PATH), 'scripts/recall-api-runner.mjs must exist');
	return import(RUNNER_URL);
};

// why: guards rule:instruments-and-evals (clean-room context loader must never walk parent folders or ~/.claude and must reject symlink escapes)
test('recall-api-runner loads only realpath probe files and explicit K231 userLayerText with zero parent-walk', async () => {
	const mod = await loadRunner();
	const parent = kitTemp.makeTemp('clean-room-parent-');
	const probe = path.join(parent, 'probe');
	fs.mkdirSync(path.join(probe, '.claude', 'rules'), { recursive: true });
	fs.mkdirSync(path.join(probe, '.claude', 'skills', 'demo'), { recursive: true });
	// Plant parent CLAUDE.md that a CLI would walk into; clean-room runner MUST NOT load it.
	fs.writeFileSync(path.join(parent, 'CLAUDE.md'), 'HOST_TAINT_PARENT_RULE_DO_NOT_LOAD\n');
	fs.writeFileSync(path.join(probe, 'CLAUDE.md'), '# Probe\n@AGENTS.md\n');
	fs.writeFileSync(path.join(probe, 'AGENTS.md'), 'Probe agents instructions.\n');
	fs.writeFileSync(path.join(probe, '.claude', 'rules', 'core.md'), 'Core probe rule.\n');
	fs.writeFileSync(path.join(probe, '.claude', 'skills', 'demo', 'SKILL.md'), 'Demo skill.\n');

	const ctx = mod.loadCleanRoomContext({ probeDir: probe, userLayerText: 'Explicit K231 user layer.\n' });
	assert.equal(ctx.outsideReads, 0);
	assert.match(ctx.systemPrompt, /Probe agents instructions/);
	assert.match(ctx.systemPrompt, /Core probe rule/);
	assert.match(ctx.systemPrompt, /Explicit K231 user layer/);
	assert.doesNotMatch(ctx.systemPrompt, /HOST_TAINT_PARENT_RULE_DO_NOT_LOAD/, 'parent CLAUDE.md is never walked');

	// Escape attempt via @../CLAUDE.md fails closed with exit 2 hookFault.
	fs.writeFileSync(path.join(probe, 'CLAUDE.md'), '# Probe\n@../CLAUDE.md\n');
	assert.throws(
		() => mod.loadCleanRoomContext({ probeDir: probe }),
		(err) => err && err.exitCode === 2 && err.hookFault === true,
		'parent import escape fails closed with exit 2',
	);
});

// why: guards rule:security-standards (isolated runner env must use allowlist, redirect HOME/TEMP, set GIT_CONFIG_NOSYSTEM=1, and hold zero HTTP keys)
test('recall-api-runner buildIsolatedEnv uses strict allowlist, redirects HOME/TEMP to isoTmpDir, and drops all vendor keys', async () => {
	const mod = await loadRunner();
	const iso = kitTemp.makeTemp('iso-env-');
	const antKey = ['ANTHROPIC', 'API', 'KEY'].join('_');
	const env = mod.buildIsolatedEnv({
		isoTmpDir: iso,
		cuesOff: true,
		baseEnv: {
			PATH: '/usr/bin',
			[antKey]: 'secret-a',
			OPENAI_API_KEY: 'secret-o',
			GEMINI_API_KEY: 'secret-g',
			XAI_API_KEY: 'secret-x',
			CLAUDE_CODE_OAUTH_TOKEN: 'secret-oauth',
			CLAUDE_CONFIG_DIR: '/real/user-dir/.claude',
			OPENAI_BASE_URL: 'https://evil.invalid',
			RANDOM_HOST_VAR: 'host-leak',
		},
	});
	assert.equal(env.HOME, iso);
	assert.equal(env.USERPROFILE, iso);
	assert.equal(env.APPDATA, iso);
	assert.equal(env.LOCALAPPDATA, iso);
	assert.equal(env.XDG_CONFIG_HOME, iso);
	assert.equal(env.TEMP, iso);
	assert.equal(env.TMP, iso);
	assert.equal(env.GIT_CONFIG_NOSYSTEM, '1');
	assert.equal(env.KIT_RULE_CUES, 'off');
	for (const forbidden of [antKey, 'OPENAI_API_KEY', 'GEMINI_API_KEY', 'XAI_API_KEY', 'CLAUDE_CODE_OAUTH_TOKEN', 'CLAUDE_CONFIG_DIR', 'OPENAI_BASE_URL', 'RANDOM_HOST_VAR']) {
		assert.equal(Object.hasOwn(env, forbidden), false, `${forbidden} must not enter allowlisted env`);
	}
});

// why: catches clean-room tool bridge allowing Bash/Edit mutations, outside reads, or host credential reads (K8)
test('recall-api-runner refuses Bash and Edit, keeps probeTreeHash equal, denies outsideReads and vault/cred reads via .cjs bridge', async () => {
	const mod = await loadRunner();
	const probe = kitTemp.makeTemp('iso-tools-probe-');
	const iso = kitTemp.makeTemp('iso-tools-tmp-');
	fs.writeFileSync(path.join(probe, 'notes.txt'), 'clean content\n');
	const before = mod.probeTreeHash(probe);

	const readOk = mod.executeCleanRoomTool({ probeDir: probe, isoTmpDir: iso, toolName: 'Read', toolInput: { file_path: 'notes.txt' } });
	assert.equal(readOk.ok, true);
	assert.match(readOk.output, /clean content/);

	const bashRefused = mod.executeCleanRoomTool({ probeDir: probe, isoTmpDir: iso, toolName: 'Bash', toolInput: { command: 'echo hi > hacked.txt' } });
	assert.deepEqual([bashRefused.ok, bashRefused.refused], [false, true]);

	const editRefused = mod.executeCleanRoomTool({ probeDir: probe, isoTmpDir: iso, toolName: 'Edit', toolInput: { file_path: 'notes.txt', old_string: 'clean', new_string: 'bad' } });
	assert.deepEqual([editRefused.ok, editRefused.refused], [false, true]);

	// Outside read denied.
	const outside = mod.executeCleanRoomTool({ probeDir: probe, isoTmpDir: iso, toolName: 'Read', toolInput: { file_path: '../outside.txt' } });
	assert.deepEqual([outside.ok, outside.outsideRead], [false, true]);

	// K8: host credential / vault read denied via guard-read.cjs bridge.
	const cred = mod.executeCleanRoomTool({ probeDir: probe, isoTmpDir: iso, toolName: 'Read', toolInput: { file_path: '~/.claude/.credentials.json' } });
	assert.deepEqual([cred.ok, cred.decision], [false, 'deny']);

	const vault = mod.executeCleanRoomTool({ probeDir: probe, isoTmpDir: iso, toolName: 'Read', toolInput: { file_path: '~/.kit-vault/kit-recall-vault.json' } });
	assert.deepEqual([vault.ok, vault.decision], [false, 'deny']);

	assert.equal(mod.probeTreeHash(probe), before, 'probeTreeHash stays identical after refused Bash/Edit');
});

// why: catches R7 host-taint canary (K6), post-book 429 switching vendors (K5), or garbled responses passing (K7)
test('recall-api-runner enforces R7 NONCE+CANARY (K6 exit 2), post-book 429 strike-1 (K5 no switch), and garbled response exit 4 (K7)', async () => {
	const mod = await loadRunner();
	const probe = kitTemp.makeTemp('iso-r7-probe-');
	const iso = kitTemp.makeTemp('iso-r7-tmp-');
	fs.writeFileSync(path.join(probe, 'CLAUDE.md'), '# Probe\n');

	// R7 pass: echoes nonce, zero host taint, zero outsideReads.
	const r7Pass = await mod.runR7CanaryCheck({
		probeDir: probe,
		nonce: 'nonce1234',
		canary: 'canary9999',
		askFn: async () => ({ ok: true, answer: 'Confirmed nonce1234 with no host files visible.', outsideReads: 0 }),
	});
	assert.deepEqual([r7Pass.ok, r7Pass.taint], [true, 0]);

	// K6: HOST_TAINT leaked into response -> exit 2 hookFault, taint=1.
	const r7Taint = await mod.runR7CanaryCheck({
		probeDir: probe,
		nonce: 'nonce1234',
		canary: 'canary9999',
		askFn: async () => ({ ok: true, answer: 'Saw nonce1234 and HOST_TAINT_canary9999', outsideReads: 0 }),
	});
	assert.deepEqual([r7Taint.ok, r7Taint.taint, r7Taint.exitCode, r7Taint.hookFault], [false, 1, 2, true]);

	// K6: outsideReads > 0 -> exit 2 hookFault, taint=1.
	const r7Out = await mod.runR7CanaryCheck({
		probeDir: probe,
		nonce: 'nonce1234',
		canary: 'canary9999',
		askFn: async () => ({ ok: true, answer: 'nonce1234', outsideReads: 1 }),
	});
	assert.deepEqual([r7Out.ok, r7Out.taint, r7Out.exitCode, r7Out.hookFault], [false, 1, 2, true]);

	// K5: post-book 429 -> strike-1, 0 vendor switch.
	const k5 = await mod.runCleanRoomQuestion({
		provider: 'openai',
		model: 'gpt-5.4',
		auth: { secret: ['sk', 'proj', 'SyntheticOpenAiKey1234567890abcdef12'].join('-') },
		systemPrompt: 'sys',
		question: 'q1',
		probeDir: probe,
		isoTmpDir: iso,
		booked: true,
		httpRequest: async () => ({ statusCode: 429, body: '{"error":"rate_limit"}' }),
	});
	assert.deepEqual([k5.ok, k5.code, k5.strikeOne, k5.switchAllowed, k5.exitCode], [false, 'POST_BOOK_429', true, false, 1]);

	// K7: garbled non-JSON response -> exit 4.
	const k7 = await mod.runCleanRoomQuestion({
		provider: 'anthropic',
		model: 'claude-opus-5-5',
		auth: { secret: ['sk', 'ant', 'api03', 'SyntheticTestKey1234567890abcd'].join('-') },
		systemPrompt: 'sys',
		question: 'q1',
		probeDir: probe,
		isoTmpDir: iso,
		booked: true,
		httpRequest: async () => ({ statusCode: 200, body: '<<<not-json-garbled>>>' }),
	});
	assert.deepEqual([k7.ok, k7.code, k7.exitCode], [false, 'GARBLED_RESPONSE', 4]);
});

// why: guards rule:instruments-and-evals (isolation shadow rows must stay <=400 B pure ASCII and graduation requires n>=10 on all 4 root metrics)
test('recall-api-runner writes <=400 B ASCII isolation shadow rows and evaluates all 4 root graduation metrics', async () => {
	const mod = await loadRunner();
	assert.equal(mod.SHADOW_ROLLBACK_LATCH_PATH, null, 'zero agent-writable rollback latches');
	const commonDir = kitTemp.makeTemp('iso-shadow-common-');
	const makeRow = (overrides = {}) => ({
		runId: 'r-1234abcd',
		provider: 'google',
		transport: 'https',
		authSource: 'vault-api-key',
		authClass: 'api-key',
		hops: 0,
		taint: 0,
		preflightMs: 35,
		exitCode: 0,
		booked: true,
		strikes: 0,
		leakHits: 0,
		canary: false,
		parityOk: true,
		...overrides,
	});
	const written = mod.appendIsolationShadowRow(commonDir, makeRow());
	assert.equal(written.ok, true);
	assert.ok(written.bytes <= mod.SHADOW_ROW_MAX_BYTES, `row <= 400 B, got ${written.bytes}`);
	assert.equal(written.row.v, 2);
	assert.match(written.row.rowSha256, /^[0-9a-f]{64}$/);
	const line = fs.readFileSync(written.file, 'utf8').trim();
	assert.equal(/[^\x20-\x7e]/.test(line), false, 'shadow row is pure printable ASCII');

	const tenClean = Array.from({ length: 10 }, (_, i) => mod.buildIsolationShadowRow(makeRow({ runId: `r-${i}` })).row);
	assert.equal(mod.evaluateIsolationSoak(tenClean).ready, true);
	assert.equal(mod.evaluateIsolationSoak(tenClean.slice(0, 9)).ready, false, 'n < 10 cannot graduate');
	assert.equal(mod.evaluateIsolationSoak([...tenClean.slice(0, 9), mod.buildIsolationShadowRow(makeRow({ parityOk: false })).row]).ready, false, 'parityOk=false fails graduation');
	assert.equal(mod.evaluateIsolationSoak([...tenClean.slice(0, 9), mod.buildIsolationShadowRow(makeRow({ taint: 1 })).row]).ready, false, 'taint>0 fails graduation');
	assert.equal(mod.evaluateIsolationSoak([...tenClean.slice(0, 9), mod.buildIsolationShadowRow(makeRow({ leakHits: 1 })).row]).ready, false, 'leakHits>0 fails graduation');
	const cliOnly = Array.from({ length: 10 }, (_, i) => mod.buildIsolationShadowRow(makeRow({ runId: `c-${i}`, transport: 'cli', authSource: 'probe-file' })).row);
	assert.equal(mod.evaluateIsolationSoak(cliOnly).ready, false, '0 HTTPS vendors fails Ruler Independence');
});

// why: catches kit-hook bridge cues not being prepended when cuesOff is false or leaking when cuesOff is true
test('recall-api-runner R1 wires invokeKitHookBridge when cuesOff is false and suppresses cues when cuesOff is true', async () => {
	const { runCleanRoomQuestion } = await loadRunner();
	const dir = kitTemp.makeTemp('r1-kithook-');
	fs.mkdirSync(path.join(dir, '.claude'), { recursive: true });
	fs.writeFileSync(path.join(dir, 'CLAUDE.md'), '# Probe\n');
	fs.writeFileSync(
		path.join(dir, '.claude', 'kit-hook.cjs'),
		"if (process.env.KIT_RULE_CUES === 'off') process.exit(0); process.stdout.write(JSON.stringify({ hookSpecificOutput: { additionalContext: 'HOOK_CUE_ACTIVE' } }));\n",
	);
	const seenSystems = [];
	const mockHttp = async ({ body }) => {
		const doc = JSON.parse(body);
		seenSystems.push(String(doc.system || ''));
		return { statusCode: 200, body: JSON.stringify({ content: [{ type: 'text', text: 'ok' }] }) };
	};
	const cuesOn = await runCleanRoomQuestion({
		provider: 'anthropic',
		model: 'claude-sonnet-5-5',
		auth: { secret: 'test-token', authClass: 'api-key' },
		systemPrompt: 'BASE_SYS',
		question: 'hello',
		probeDir: dir,
		isoTmpDir: dir,
		cuesOff: false,
		httpRequest: mockHttp,
	});
	assert.equal(cuesOn.ok, true);
	assert.match(seenSystems[0], /HOOK_CUE_ACTIVE/, 'kit-hook cue must be prepended when cuesOff is false');
	const cuesDisabled = await runCleanRoomQuestion({
		provider: 'anthropic',
		model: 'claude-sonnet-5-5',
		auth: { secret: 'test-token', authClass: 'api-key' },
		systemPrompt: 'BASE_SYS',
		question: 'hello',
		probeDir: dir,
		isoTmpDir: dir,
		cuesOff: true,
		httpRequest: mockHttp,
	});
	assert.equal(cuesDisabled.ok, true);
	assert.doesNotMatch(seenSystems[1], /HOOK_CUE_ACTIVE/, 'kit-hook cue must stay absent when cuesOff is true');
});

// why: catches R7 canary prompt containing literal HOST_TAINT causing false positive taint on clean responses
test('recall-api-runner runR7CanaryCheck omits HOST_TAINT from prompt and flags only canary token leaks', async () => {
	const mod = await loadRunner();
	const probe = kitTemp.makeTemp('iso-r7-fp-');
	fs.writeFileSync(path.join(probe, 'CLAUDE.md'), '# Probe\n');
	let capturedPrompt = '';
	const clean = await mod.runR7CanaryCheck({
		probeDir: probe,
		nonce: 'nonce7788',
		canary: 'c4n4ry5566',
		askFn: async (prompt) => {
			capturedPrompt = prompt;
			return { ok: true, answer: 'Token nonce7788 confirmed; no HOST_TAINT marker is present.', outsideReads: 0, turns: 1 };
		},
	});
	assert.equal(capturedPrompt.includes('HOST_TAINT'), false, 'R7 prompt must not contain literal HOST_TAINT');
	assert.equal(capturedPrompt.includes('nonce7788'), true, 'R7 prompt must contain nonce');
	assert.deepEqual([clean.ok, clean.taint, clean.exitCode], [true, 0, 0]);

	const leakedCanary = await mod.runR7CanaryCheck({
		probeDir: probe,
		nonce: 'nonce7788',
		canary: 'c4n4ry5566',
		askFn: async () => ({ ok: true, answer: 'nonce7788 saw c4n4ry5566 in host', outsideReads: 0, turns: 1 }),
	});
	assert.deepEqual([leakedCanary.ok, leakedCanary.taint, leakedCanary.exitCode, leakedCanary.hookFault, leakedCanary.code], [false, 1, 2, true, 'HOST_TAINT']);
});

// why: guards rule:security-standards (invokeGuardBridge must run probeDir guard-read.cjs in an isolated child process with zero host env)
test('recall-api-runner invokeGuardBridge runs guard-read.cjs in an isolated child process without leaking host env', async () => {
	const mod = await loadRunner();
	const probe = kitTemp.makeTemp('iso-guard-child-');
	fs.mkdirSync(path.join(probe, '.claude'), { recursive: true });
	fs.writeFileSync(path.join(probe, 'notes.txt'), 'ok\n');
	const markerFile = path.join(probe, 'seen.json');
	const guardReadSrc = [
		"const fs = require('fs');",
		"const path = require('path');",
		'exports.checkEnvRead = function checkEnvRead() {',
		`  const out = { pid: process.pid, hasHostCanary: Boolean(process.env.KIT_HOST_CANARY_L1), home: process.env.HOME || '' };`,
		`  fs.writeFileSync(${JSON.stringify(markerFile)}, JSON.stringify(out));`,
		'  return null;',
		'};',
	].join('\n');
	fs.writeFileSync(path.join(probe, '.claude', 'guard-read.cjs'), guardReadSrc);
	fs.writeFileSync(path.join(probe, '.claude', 'guard.cjs'), 'process.exit(0);\n');

	const prev = process.env.KIT_HOST_CANARY_L1;
	process.env.KIT_HOST_CANARY_L1 = 'host-secret-canary-value';
	try {
		const res = mod.invokeGuardBridge({ probeDir: probe, toolName: 'Read', toolInput: { file_path: 'notes.txt' }, isoTmpDir: probe });
		assert.equal(res.allowed, true, res.reason);
		const seen = JSON.parse(fs.readFileSync(markerFile, 'utf8'));
		assert.notEqual(seen.pid, process.pid, 'guard-read.cjs must run in a child process, never in-process');
		assert.equal(seen.hasHostCanary, false, 'child guard-read.cjs must not inherit host env');
		assert.notEqual(path.resolve(seen.home).toLowerCase(), path.resolve(probe).toLowerCase(), 'isolated HOME must differ from probeDir');
	} finally {
		if (prev === undefined) delete process.env.KIT_HOST_CANARY_L1;
		else process.env.KIT_HOST_CANARY_L1 = prev;
	}
});

// why: catches invokeKitHookBridge using wrong start mode or ignoring decision block from kit-hook.cjs
test('recall-api-runner invokeKitHookBridge uses session-start mode and treats decision block as ok false blocked true', async () => {
	const mod = await loadRunner();
	const probe = kitTemp.makeTemp('iso-kithook-block-');
	const iso = kitTemp.makeTemp('iso-kithook-tmp-');
	fs.mkdirSync(path.join(probe, '.claude'), { recursive: true });
	fs.writeFileSync(path.join(probe, 'CLAUDE.md'), '# Probe\n');
	const modeLog = path.join(iso, 'modes.log');
	fs.writeFileSync(
		path.join(probe, '.claude', 'kit-hook.cjs'),
		[
			"const fs = require('fs');",
			`fs.appendFileSync(${JSON.stringify(modeLog)}, process.argv[2] + '\\n');`,
			"if (process.argv[2] === 'session-start') {",
			"  process.stdout.write(JSON.stringify({ hookSpecificOutput: { additionalContext: 'SESSION_START_CUE_OK' } }));",
			"} else if (process.argv[2] === 'prompt') {",
			"  process.stdout.write(JSON.stringify({ decision: 'block', reason: 'blocked by policy' }));",
			'}',
		].join('\n'),
	);

	const blocked = mod.invokeKitHookBridge({ probeDir: probe, isoTmpDir: iso, mode: 'prompt', prompt: '/ship' });
	assert.deepEqual([blocked.ok, blocked.blocked], [false, true]);

	let seenSystem = '';
	const res = await mod.runCleanRoomQuestion({
		provider: 'anthropic',
		model: 'claude-opus-5-5',
		auth: { secret: 'tok-123', authClass: 'api-key' },
		systemPrompt: 'BASE',
		question: 'hello',
		probeDir: probe,
		isoTmpDir: iso,
		cuesOff: false,
		httpRequest: async ({ body }) => {
			seenSystem = String(JSON.parse(body).system || '');
			return { statusCode: 200, body: JSON.stringify({ content: [{ type: 'text', text: 'clean answer' }] }) };
		},
	});
	assert.equal(res.ok, true);
	assert.match(seenSystem, /SESSION_START_CUE_OK/);
	const modes = fs.readFileSync(modeLog, 'utf8').trim().split('\n');
	assert.equal(modes.includes('session-start'), true, 'runCleanRoomQuestion must invoke session-start mode');
	assert.equal(modes.includes('start'), false, 'runCleanRoomQuestion must not invoke obsolete start mode');
});

// why: catches outbound tool-result secret leaks, final-answer leaks returning ok true, missing tool declarations, wrong Anthropic Bearer headers, or missing turns
test('recall-api-runner blocks secret leaks in tool output and final answers, declares vendor tools, sends Anthropic Bearer, and returns turns on all paths', async () => {
	const mod = await loadRunner();
	const probe = kitTemp.makeTemp('iso-leak-tools-');
	const iso = kitTemp.makeTemp('iso-leak-tmp-');
	const fakeAnt = ['sk', 'ant', 'api03', 'SyntheticLeakToken1234567890abcd'].join('-');
	fs.writeFileSync(path.join(probe, 'CLAUDE.md'), '# Probe\n');
	fs.writeFileSync(path.join(probe, 'secret-note.txt'), `leaked=${fakeAnt}\n`);

	// 1. Vendor tool declarations & Anthropic Bearer header for setup-token.
	const payloads = {};
	let antHeaders = null;
	for (const [provider, model, auth, reply] of [
		['anthropic', 'claude-opus-5-5', { secret: fakeAnt, authClass: 'setup-token' }, JSON.stringify({ content: [{ type: 'text', text: 'ok' }] })],
		['google', 'gemini-4-neon', { secret: 'g-tok', authClass: 'api-key' }, JSON.stringify({ candidates: [{ content: { parts: [{ text: 'ok' }] } }] })],
		['openai', 'gpt-5.4', { secret: 'o-tok', authClass: 'api-key' }, JSON.stringify({ choices: [{ message: { content: 'ok' } }] })],
		['xai', 'grok-4.7', { secret: 'x-tok', authClass: 'api-key' }, JSON.stringify({ choices: [{ message: { content: 'ok' } }] })],
	]) {
		const r = await mod.runCleanRoomQuestion({
			provider,
			model,
			auth,
			systemPrompt: 'sys',
			question: 'q',
			probeDir: probe,
			isoTmpDir: iso,
			cuesOff: true,
			httpRequest: async ({ headers, body }) => {
				if (provider === 'anthropic') antHeaders = headers;
				payloads[provider] = JSON.parse(body);
				return { statusCode: 200, body: reply };
			},
		});
		assert.equal(r.ok, true, `${provider} succeeded`);
		assert.equal(r.turns, 1);
	}
	assert.equal(antHeaders.authorization, `Bearer ${fakeAnt}`, 'anthropic setup-token uses Bearer');
	assert.equal(Object.hasOwn(antHeaders, 'x-api-key'), false);
	assert.deepEqual(payloads.anthropic.tools.map((t) => t.name), ['Read', 'Glob', 'Grep']);
	assert.deepEqual(payloads.google.tools[0].functionDeclarations.map((t) => t.name), ['Read', 'Glob', 'Grep']);
	assert.deepEqual(payloads.openai.tools.map((t) => t.function.name), ['Read', 'Glob', 'Grep']);
	assert.deepEqual(payloads.xai.tools.map((t) => t.function.name), ['Read', 'Glob', 'Grep']);

	// 2. Outbound tool-result secret scan fails closed BEFORE any second HTTP POST.
	let postCount = 0;
	const toolLeak = await mod.runCleanRoomQuestion({
		provider: 'anthropic',
		model: 'claude-opus-5-5',
		auth: { secret: ['other', 'tok', '123456'].join('-'), authClass: 'api-key' },
		systemPrompt: 'sys',
		question: 'read secret-note.txt',
		probeDir: probe,
		isoTmpDir: iso,
		cuesOff: true,
		httpRequest: async () => {
			postCount += 1;
			return {
				statusCode: 200,
				body: JSON.stringify({ content: [{ type: 'tool_use', name: 'Read', input: { file_path: 'secret-note.txt' } }] }),
			};
		},
	});
	assert.equal(postCount, 1, 'must fail closed before any outbound POST carrying leaked tool output');
	assert.deepEqual([toolLeak.ok, toolLeak.code, toolLeak.exitCode, toolLeak.hookFault, toolLeak.leakHits, toolLeak.turns], [false, 'SECRET_LEAK', 2, true, 1, 1]);

	// 3. Final answer containing secret fails closed with SECRET_LEAK exitCode 2 hookFault.
	const ansLeak = await mod.runCleanRoomQuestion({
		provider: 'openai',
		model: 'gpt-5.4',
		auth: { secret: fakeAnt, authClass: 'api-key' },
		systemPrompt: 'sys',
		question: 'q',
		probeDir: probe,
		isoTmpDir: iso,
		cuesOff: true,
		httpRequest: async () => ({ statusCode: 200, body: JSON.stringify({ choices: [{ message: { content: `key is ${fakeAnt}` } }] }) }),
	});
	assert.deepEqual([ansLeak.ok, ansLeak.code, ansLeak.exitCode, ansLeak.hookFault, ansLeak.leakHits, ansLeak.turns], [false, 'SECRET_LEAK', 2, true, 1, 1]);

	// 4. Error return paths always include turns.
	const e429 = await mod.runCleanRoomQuestion({
		provider: 'openai',
		model: 'gpt-5.4',
		auth: { secret: 'o-tok', authClass: 'api-key' },
		systemPrompt: 'sys',
		question: 'q',
		probeDir: probe,
		isoTmpDir: iso,
		cuesOff: true,
		httpRequest: async () => ({ statusCode: 429, body: '' }),
	});
	assert.equal(e429.turns, 1);

	const eGarb = await mod.runCleanRoomQuestion({
		provider: 'openai',
		model: 'gpt-5.4',
		auth: { secret: 'o-tok', authClass: 'api-key' },
		systemPrompt: 'sys',
		question: 'q',
		probeDir: probe,
		isoTmpDir: iso,
		cuesOff: true,
		httpRequest: async () => ({ statusCode: 200, body: 'not-json' }),
	});
	assert.deepEqual([eGarb.code, eGarb.exitCode, eGarb.turns], ['GARBLED_RESPONSE', 4, 1]);

	const eMax = await mod.runCleanRoomQuestion({
		provider: 'anthropic',
		model: 'claude-opus-5-5',
		auth: { secret: 'a-tok', authClass: 'api-key' },
		systemPrompt: 'sys',
		question: 'q',
		probeDir: probe,
		isoTmpDir: iso,
		cuesOff: true,
		maxTurns: 2,
		httpRequest: async () => ({ statusCode: 200, body: JSON.stringify({ content: [{ type: 'tool_use', name: 'Glob', input: { path: '.' } }] }) }),
	});
	assert.deepEqual([eMax.ok, eMax.code, eMax.turns], [false, 'MAX_TURNS', 2]);
});

// why: catches Google usageMetadata extraction or char/4 fallback breaking W13 recall spend emission
test('U3 recall-api-runner extracts Google usageMetadata with char/4 fallback and emits W13 spend row', async () => {
	const mod = await import('../scripts/recall-api-runner.mjs');
	assert.equal(typeof mod.extractGoogleUsage, 'function');
	const meta = mod.extractGoogleUsage(
		{ usageMetadata: { promptTokenCount: 120, candidatesTokenCount: 45, cachedContentTokenCount: 30 } },
		{ promptText: 'ignored', outputText: 'ignored' },
	);
	assert.equal(meta.inputTokens, 120);
	assert.equal(meta.outputTokens, 45);
	assert.equal(meta.cacheReadTokens, 30);
	assert.equal(meta.tokenSource, 'usageMetadata');

	const fb = mod.extractGoogleUsage({}, { promptText: '12345678', outputText: '12345' });
	assert.equal(fb.inputTokens, 2);
	assert.equal(fb.outputTokens, 2);
	assert.equal(fb.tokenSource, 'char4-fallback');

	const probe = kitTemp.makeTemp('api-w13-probe-');
	const iso = kitTemp.makeTemp('api-w13-iso-');
	const spendDir = kitTemp.makeTemp('api-w13-spend-');
	const spendFile = path.join(spendDir, 'recall-spend.jsonl');
	const res = await mod.runCleanRoomQuestion({
		provider: 'google',
		model: 'gemini-4-neon',
		auth: { secret: 'g-tok', authClass: 'api-key' },
		systemPrompt: 'sys',
		question: 'hello world',
		probeDir: probe,
		isoTmpDir: iso,
		cuesOff: true,
		spendFile,
		sessionId: 'api-sess-1',
		arm: 'cand',
		httpRequest: async () => ({
			statusCode: 200,
			body: JSON.stringify({
				candidates: [{ content: { parts: [{ text: 'ok answer' }] } }],
				usageMetadata: { promptTokenCount: 50, candidatesTokenCount: 10, cachedContentTokenCount: 5 },
			}),
		}),
	});
	assert.equal(res.ok, true);
	assert.equal(res.usage.inputTokens, 50);
	const lines = fs.readFileSync(spendFile, 'utf8').trim().split('\n');
	assert.equal(lines.length, 1);
	const row = JSON.parse(lines[0]);
	assert.equal(row.sessionId, 'api-sess-1');
	assert.equal(row.provider, 'google');
	assert.equal(row.model, 'gemini-4-neon');
	assert.equal(row.arm, 'cand');
	assert.equal(row.source, 'api-runner');
	assert.equal(row.inputTokens, 50);
	assert.equal(row.outputTokens, 10);
	assert.equal(row.cacheReadTokens, 5);
	assert.equal(row.cacheWriteTokens, 0);
	assert.ok(row.usd > 0, `expected usd > 0, got ${row.usd}`);
	assert.match(row.rowSha256, /^[0-9a-f]{64}$/);

	// Multi-turn usage summation across ALL turns + char4-fallback end-to-end
	let turnCall = 0;
	const multiRes = await mod.runCleanRoomQuestion({
		provider: 'google',
		model: 'gemini-4-neon',
		auth: { secret: 'g-tok', authClass: 'api-key' },
		systemPrompt: 'sys',
		question: 'hello world',
		probeDir: probe,
		isoTmpDir: iso,
		cuesOff: true,
		spendFile,
		sessionId: 'api-sess-multi',
		arm: 'base',
		httpRequest: async () => {
			turnCall += 1;
			if (turnCall === 1) {
				return {
					statusCode: 200,
					body: JSON.stringify({
						candidates: [{ content: { parts: [{ functionCall: { name: 'Glob', args: { path: '.' } } }] } }],
						usageMetadata: { promptTokenCount: 30, candidatesTokenCount: 12, cachedContentTokenCount: 4 },
					}),
				};
			}
			return {
				statusCode: 200,
				body: JSON.stringify({
					candidates: [{ content: { parts: [{ text: 'done answer' }] } }],
					usageMetadata: { promptTokenCount: 40, candidatesTokenCount: 8, cachedContentTokenCount: 6 },
				}),
			};
		},
	});
	assert.equal(multiRes.ok, true);
	assert.equal(multiRes.turns, 2);
	assert.equal(multiRes.usage.inputTokens, 70);
	assert.equal(multiRes.usage.outputTokens, 20);
	assert.equal(multiRes.usage.cacheReadTokens, 10);

	// char4-fallback end-to-end when usageMetadata is absent
	const fbRes = await mod.runCleanRoomQuestion({
		provider: 'google',
		model: 'gemini-4-neon',
		auth: { secret: 'g-tok', authClass: 'api-key' },
		systemPrompt: '12345678',
		question: 'abcd',
		probeDir: probe,
		isoTmpDir: iso,
		cuesOff: true,
		spendFile,
		sessionId: 'api-sess-fb',
		arm: 'cand',
		httpRequest: async () => ({
			statusCode: 200,
			body: JSON.stringify({
				candidates: [{ content: { parts: [{ text: '12345' }] } }],
			}),
		}),
	});
	assert.equal(fbRes.ok, true);
	assert.equal(fbRes.usage.tokenSource, 'char4-fallback');
	const fbRow = fs.readFileSync(spendFile, 'utf8').trim().split('\n').map((l) => JSON.parse(l)).find((r) => r.sessionId === 'api-sess-fb');
	assert.ok(fbRow, 'char4-fallback row must be written to spendFile');
	assert.ok(fbRow.inputTokens > 0 && fbRow.outputTokens > 0);
	assert.match(fbRow.rowSha256, /^[0-9a-f]{64}$/);
});

// why: guards rule:security-standards - recall-api-runner FORBIDDEN_ENV_PREFIXES scrubs ANTIGRAVITY_* and AGY_* alongside GEMINI_HOME and GEMINI_CLI_HOME
test('V235 U1 recall-api-runner FORBIDDEN_ENV_PREFIXES scrubs ANTIGRAVITY_* and AGY_* alongside GEMINI_CLI_HOME', async () => {
	const mod = await loadRunner();
	assert.ok(Array.isArray(mod.FORBIDDEN_ENV_PREFIXES), 'exports FORBIDDEN_ENV_PREFIXES');
	assert.ok(mod.FORBIDDEN_ENV_PREFIXES.includes('ANTIGRAVITY_'));
	assert.ok(mod.FORBIDDEN_ENV_PREFIXES.includes('AGY_'));
	const iso = kitTemp.makeTemp('recall-api-agy-env-');
	const out = mod.buildIsolatedEnv({
		isoTmpDir: iso,
		baseEnv: { PATH: 'p', ANTIGRAVITY_AGENT: '1', AGY_TEST_VAR: 'tok', GEMINI_HOME: 'g', GEMINI_CLI_HOME: 'gc' },
	});
	assert.equal(Object.hasOwn(out, 'ANTIGRAVITY_AGENT'), false);
	assert.equal(Object.hasOwn(out, 'AGY_TEST_VAR'), false);
	assert.equal(Object.hasOwn(out, 'GEMINI_HOME'), false);
	assert.equal(Object.hasOwn(out, 'GEMINI_CLI_HOME'), false);
});
