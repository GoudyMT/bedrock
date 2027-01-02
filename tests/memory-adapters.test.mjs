// Unit U2 (v2.6.4): Memory adapter forwarding parity (turnId/role/tool_name),
// AGY #239 ReDoS-safe <t3_code_instructions> stripping, NG #443, and kill-tamper exitCode=2.
import { test } from './harness.mjs';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import kitTemp from '../user/kit-tools/kit-temp.cjs';
import { PROVIDER as AGY_PROVIDER, runAgyMemoryHook, stripT3CodeInstructions } from '../user/kit-tools/memory-adapters/agy.mjs';
import { PROVIDER as CLAUDE_PROVIDER, runClaudeMemoryHook } from '../user/kit-tools/memory-adapters/claude.mjs';
import { PROVIDER as CODEX_PROVIDER, runCodexMemoryHook } from '../user/kit-tools/memory-adapters/codex.mjs';
import { PROVIDER as T3_PROVIDER, runT3MemoryHook } from '../user/kit-tools/memory-adapters/t3.mjs';
import { PROVIDER as GENERIC_PROVIDER, runGenericMemoryHook } from '../user/kit-tools/memory-adapters/generic.mjs';
import * as memoryHookCore from '../user/kit-tools/memory-hook-core.mjs';
const { computeSessionKey } = memoryHookCore;

kitTemp.sessionRoot();

const ADAPTER_NAMES = ['agy', 'codex', 't3', 'generic'];
const ADAPTERS_DIR = path.resolve('user', 'kit-tools', 'memory-adapters');

const TEST_CARD = {
	id: 'repo-901',
	kind: 'trap',
	class: 'adapter-forwarding-check',
	cue: 'Forward turnId, role, and tool_name cleanly across every thin adapter',
	note: 'Keep thin adapters within 150 LOC and pure ASCII.',
	files: ['src/adapter-sample.mjs'],
	syms: ['runSample'],
	tags: ['adapter-routing', 'memory-adapter-parity'],
	sev: 2,
	trust: 1,
	security: true,
};

const real = (p) => fs.realpathSync.native(p);

function git(cwd, ...args) {
	const r = spawnSync(
		'git',
		['-C', cwd, '-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'core.autocrlf=false', '-c', 'commit.gpgsign=false', ...args],
		{ encoding: 'utf8', windowsHide: true },
	);
	assert.equal(r.status, 0, `git ${args.join(' ')}: ${r.stderr}`);
	return r.stdout.trim();
}

function recordNameOf(dir) {
	const full = process.platform === 'win32' ? path.resolve(dir).toLowerCase() : path.resolve(dir);
	const hash = crypto.createHash('sha256').update(full, 'utf8').digest('hex').slice(0, 10);
	return `${full.replace(/[^A-Za-z0-9]/g, '-').slice(0, 100)}-${hash}`;
}

function makeSandboxRepo(configObj = { memoryPromptRoute: 'enforce' }) {
	const root = real(kitTemp.makeTemp('mem-adapt-repo-'));
	const bare = real(kitTemp.makeTemp('mem-adapt-bare-'));
	const home = real(kitTemp.makeTemp('mem-adapt-home-'));
	git(bare, 'init', '--bare', '-q', '-b', 'main');
	git(root, 'init', '-q', '-b', 'main');
	fs.mkdirSync(path.join(root, '.kit'), { recursive: true });
	fs.writeFileSync(path.join(root, '.kit', 'kit-version.json'), JSON.stringify({ version: '2.6.4' }));
	fs.writeFileSync(path.join(root, 'kit.config.json'), `${JSON.stringify(configObj, null, 2)}\n`);
	const memDocsDir = path.join(root, 'docs', 'memory');
	fs.mkdirSync(memDocsDir, { recursive: true });
	const cardsFile = 'cards.jsonl';
	fs.writeFileSync(path.join(memDocsDir, cardsFile), `${JSON.stringify(TEST_CARD)}\n`);
	git(root, 'add', '.');
	git(root, 'commit', '-q', '-m', 'init');
	git(root, 'remote', 'add', 'origin', bare);
	git(root, 'push', '-q', 'origin', 'main');
	git(root, 'fetch', '-q', 'origin');
	const recDir = path.join(home, 'kit-guard', recordNameOf(root));
	fs.mkdirSync(recDir, { recursive: true });
	const key = crypto.randomBytes(32);
	fs.writeFileSync(path.join(recDir, 'red-run.key'), key, { mode: 0o600 });
	return { root, bare, home, recDir, commonDir: path.join(root, '.git'), key };
}

function withEnv(overrides, fn) {
	const keys = Object.keys(overrides);
	const saved = new Map();
	for (const k of keys) saved.set(k, process.env[k]);
	try {
		for (const k of keys) {
			if (overrides[k] === undefined) delete process.env[k];
			else process.env[k] = overrides[k];
		}
		return fn();
	} finally {
		for (const [k, v] of saved.entries()) {
			if (v === undefined) delete process.env[k];
			else process.env[k] = v;
		}
	}
}

function readMemEvents(commonDir) {
	const p = path.join(commonDir, 'kit-memory', 'mem-events.jsonl');
	if (!fs.existsSync(p)) return [];
	return fs.readFileSync(p, 'utf8').trim().split('\n').filter(Boolean).map((line) => JSON.parse(line));
}

// why: guard proof: thin memory adapters stay <= 150 LOC, pure ASCII, and LF-only
test('all 4 memory adapters stay <= 150 LOC, pure ASCII, and LF-only', () => {
	assert.equal(AGY_PROVIDER, 'agy');
	assert.equal(CODEX_PROVIDER, 'codex');
	assert.equal(T3_PROVIDER, 't3');
	assert.equal(GENERIC_PROVIDER, 'generic');

	for (const name of ADAPTER_NAMES) {
		const file = path.join(ADAPTERS_DIR, `${name}.mjs`);
		assert.equal(fs.existsSync(file), true, `missing adapter ${name}.mjs`);
		const text = fs.readFileSync(file, 'utf8');
		const loc = text.split(/\r?\n/).length;
		assert.ok(loc <= 150, `${name}.mjs has ${loc} lines (> 150 LOC)`);
		assert.equal(text.includes('\r'), false, `${name}.mjs must use LF only`);
		assert.match(text, /^[\x09\x0a\x20-\x7e]*$/, `${name}.mjs must be pure ASCII`);
	}
});

// why: catches missing turnId, role, or tool_name forwarding across agy, codex, t3, and generic adapters
test('all 4 adapters forward turnId, role, and tool_name into memory hook core and mem-events', () => {
	const { root, home, commonDir } = makeSandboxRepo({ memoryPromptRoute: 'enforce' });
	const envOpts = { CLAUDE_CODE_SESSION_ID: 'sess-u2-forward-0001' };

	withEnv({ KIT_CLAUDE_HOME: home, CLAUDE_CODE_SESSION_ID: 'sess-u2-forward-0001' }, () => {
		// 1. agy: canonical + alias forwarding (turn_id, agentRole, toolCall.name)
		const agyRes = runAgyMemoryHook(
			{
				hookEventName: 'PreToolUse',
				cwd: root,
				conversationId: 'conv-agy-fwd-0001',
				turn_id: 'turn-agy-1',
				agentRole: 'builder',
				toolCall: { name: 'edit_file' },
				files: ['src/adapter-sample.mjs'],
			},
			{ claudeHome: home, env: envOpts },
		);
		assert.ok(agyRes.bytes > 0, 'agy PreToolUse should match test card');
		assert.equal(agyRes.turnId, 'turn-agy-1');
		assert.equal(agyRes.role, 'builder');
		assert.equal(agyRes.toolName, 'edit_file');

		// 2. codex: canonical + alias forwarding (turnId, agent_role, toolName)
		const codexRes = runCodexMemoryHook(
			{
				event: 'PreToolUse',
				cwd: root,
				thread_id: 'codex-thread-0002',
				turnId: 'turn-codex-2',
				agent_role: 'lead',
				toolName: 'apply_patch',
				files: ['src/adapter-sample.mjs'],
			},
			{ claudeHome: home, env: envOpts },
		);
		assert.ok(codexRes.bytes > 0, 'codex PreToolUse should match test card');
		assert.equal(codexRes.turnId, 'turn-codex-2');
		assert.equal(codexRes.role, 'lead');
		assert.equal(codexRes.toolName, 'apply_patch');

		// 3. t3: canonical forwarding (turnId, role, tool_name)
		const t3Res = runT3MemoryHook(
			{
				event: 'PreToolUse',
				cwd: root,
				threadId: 't3-thread-0003',
				turnId: 'turn-t3-3',
				role: 'verifier',
				tool_name: 'Write',
				files: ['src/adapter-sample.mjs'],
			},
			{ claudeHome: home, env: envOpts },
		);
		assert.ok(t3Res.bytes > 0, 't3 PreToolUse should match test card');
		assert.equal(t3Res.turnId, 'turn-t3-3');
		assert.equal(t3Res.role, 'verifier');
		assert.equal(t3Res.toolName, 'Write');

		// 4. generic: alias forwarding (turn_id, agent_role, toolName)
		const genRes = runGenericMemoryHook(
			{
				event: 'PreToolUse',
				cwd: root,
				session_id: 'gen-sess-0004',
				turn_id: 'turn-gen-4',
				agent_role: 'tester',
				toolName: 'Edit',
				files: ['src/adapter-sample.mjs'],
			},
			{ claudeHome: home, env: envOpts },
		);
		assert.ok(genRes.bytes > 0, 'generic PreToolUse should match test card');
		assert.equal(genRes.turnId, 'turn-gen-4');
		assert.equal(genRes.role, 'tester');
		assert.equal(genRes.toolName, 'Edit');

		// Verify persisted mem-events.jsonl rows captured turnId and role for all 4 adapters.
		const rows = readMemEvents(commonDir);
		assert.equal(rows.length, 4, `expected 4 mem:use rows, got ${rows.length}`);
		const byAdapter = new Map(rows.map((r) => [r.adapter, r]));
		assert.equal(byAdapter.get('agy')?.turnId, 'turn-agy-1');
		assert.equal(byAdapter.get('agy')?.role, 'builder');
		assert.equal(byAdapter.get('codex')?.turnId, 'turn-codex-2');
		assert.equal(byAdapter.get('codex')?.role, 'lead');
		assert.equal(byAdapter.get('t3')?.turnId, 'turn-t3-3');
		assert.equal(byAdapter.get('t3')?.role, 'verifier');
		assert.equal(byAdapter.get('generic')?.turnId, 'turn-gen-4');
		assert.equal(byAdapter.get('generic')?.role, 'tester');
	});
});

// why: catches broken #239 AGY <t3_code_instructions> stripping or super-linear ReDoS backtracking
test('AGY #239 strips <t3_code_instructions> blocks safely in linear time without altering untagged prompts', () => {
	// Prompt with no tags is returned unchanged.
	const plain = '  Keep this prompt unchanged without tags  ';
	assert.equal(stripT3CodeInstructions(plain), plain);

	// Single block.
	assert.equal(
		stripT3CodeInstructions('<t3_code_instructions>internal</t3_code_instructions>  Check adapter routing  '),
		'Check adapter routing',
	);

	// Multiline block.
	assert.equal(
		stripT3CodeInstructions('<t3_code_instructions>\nline one\nline two\n</t3_code_instructions>\n\nExplain adapter routing'),
		'Explain adapter routing',
	);

	// Multiple blocks.
	assert.equal(
		stripT3CodeInstructions(
			'First part\n<t3_code_instructions>skip 1</t3_code_instructions>\nMiddle\n<t3_code_instructions>skip 2</t3_code_instructions>\nLast part',
		),
		'First part\n\nMiddle\n\nLast part',
	);

	// Mixed case tags.
	assert.equal(
		stripT3CodeInstructions('<T3_CODE_INSTRUCTIONS>UPPER</t3_code_instructions>  <t3_Code_Instructions>MiXeD</T3_CODE_INSTRUCTIONS>  User ask'),
		'User ask',
	);

	// Empty blocks.
	assert.equal(stripT3CodeInstructions('<t3_code_instructions></t3_code_instructions>'), '');
	assert.equal(stripT3CodeInstructions('<t3_code_instructions></t3_code_instructions>\n  Keep me  '), 'Keep me');

	// Non-ASCII character whose full Unicode toLowerCase() expands length (\u0130) must not shift slice offsets.
	assert.equal(
		stripT3CodeInstructions('\u0130<T3_CODE_INSTRUCTIONS>drop</T3_CODE_INSTRUCTIONS>after'),
		'\u0130after',
	);

	// Unclosed tag does not drop user text and finishes cleanly.
	const unclosed = 'Keep user text <t3_code_instructions> no closing tag here';
	assert.equal(stripT3CodeInstructions(unclosed), unclosed);

	// Pathological 55KB+ adversarial input of unclosed open tags must complete in linear time (well under 10s).
	const adversarialLower = '<t3_code_instructions>'.repeat(2500);
	const adversarialMixed = '<T3_CODE_INSTRUCTIONS>'.repeat(2500);
	assert.ok(Buffer.byteLength(adversarialLower, 'utf8') > 50000);
	const t0 = performance.now();
	const outLower = stripT3CodeInstructions(adversarialLower);
	const outMixed = stripT3CodeInstructions(adversarialMixed);
	const elapsedMs = performance.now() - t0;
	assert.equal(outLower, adversarialLower);
	assert.equal(outMixed, adversarialMixed);
	assert.ok(elapsedMs < 10000, `ReDoS guard failed: stripped 110KB adversarial input in ${elapsedMs.toFixed(2)}ms (>= 10000ms)`);

	// Live integration through runAgyMemoryHook:
	// 1. A path inside <t3_code_instructions> must be stripped so the pathless user prompt is NOT deferred.
	const { root, home } = makeSandboxRepo({ memoryPromptRoute: 'enforce' });
	withEnv({ KIT_CLAUDE_HOME: home }, () => {
		const wrapped = [
			'<T3_CODE_INSTRUCTIONS>',
			'Do not edit src/fake/nested/path.mjs directly.',
			'</t3_code_instructions>',
			'',
			'<t3_code_instructions></t3_code_instructions>',
			'Explain adapter-routing safeguards for memory hooks',
		].join('\n');
		const delivered = runAgyMemoryHook(
			{
				hookEventName: 'PreInvocation',
				cwd: root,
				conversationId: 'conv-agy-strip-0001',
				lastUserInput: wrapped,
			},
			{ claudeHome: home },
		);
		assert.ok(delivered.bytes > 0, 'stripped prompt must match card instead of deferring on boilerplate path');
		assert.equal(delivered.output.injectSteps.length, 1);
		assert.match(delivered.output.injectSteps[0].systemMessage.systemMessage, /repo-901/);

		// 2. Prompt containing ONLY a <t3_code_instructions> block (even with card tags inside) yields 0 B.
		const onlyInstr = runAgyMemoryHook(
			{
				hookEventName: 'PreInvocation',
				cwd: root,
				conversationId: 'conv-agy-strip-0002',
				lastUserInput: '<t3_code_instructions>adapter-routing memory-adapter-parity</t3_code_instructions>',
			},
			{ claudeHome: home },
		);
		assert.equal(onlyInstr.bytes, 0, 'instructions-only prompt must strip to empty and deliver 0 B');
		assert.equal(onlyInstr.reason, 'short_prompt');
		assert.deepEqual(onlyInstr.output, {});
	});
});

// why: catches NG #443 regression if agy emits injectSteps on PreToolUse or drops them on PreInvocation/SessionStart
test('NG #443: agy emits 0 injectSteps on PreToolUse while emitting injectSteps on PreInvocation and SessionStart', () => {
	const { root, home } = makeSandboxRepo({ memoryPromptRoute: 'enforce' });

	withEnv({ KIT_CLAUDE_HOME: home }, () => {
		const preTool = runAgyMemoryHook(
			{
				hookEventName: 'PreToolUse',
				cwd: root,
				conversationId: 'conv-agy-ng443-01',
				files: ['src/adapter-sample.mjs'],
				turnId: 'turn-ng443-1',
				role: 'builder',
				tool_name: 'edit_file',
			},
			{ claudeHome: home },
		);
		assert.ok(preTool.bytes > 0, 'PreToolUse should retrieve matching card');
		assert.equal(preTool.output.injectSteps, undefined, 'PreToolUse must emit 0 injectSteps');
		assert.deepEqual(preTool.output, {});

		const preInv = runAgyMemoryHook(
			{
				hookEventName: 'PreInvocation',
				cwd: root,
				conversationId: 'conv-agy-ng443-01',
				lastUserInput: 'Review adapter-routing behavior carefully',
			},
			{ claudeHome: home },
		);
		assert.ok(preInv.bytes > 0);
		assert.equal(Array.isArray(preInv.output.injectSteps), true);
		assert.equal(preInv.output.injectSteps.length, 1);
		assert.match(preInv.output.injectSteps[0].systemMessage.systemMessage, /repo-901/);

		const sessStart = runAgyMemoryHook(
			{
				hookEventName: 'SessionStart',
				cwd: root,
				conversationId: 'conv-agy-ng443-01',
				prompt: 'Check memory-adapter-parity at session boot',
			},
			{ claudeHome: home },
		);
		assert.ok(sessStart.bytes > 0);
		assert.equal(Array.isArray(sessStart.output.injectSteps), true);
		assert.equal(sessStart.output.injectSteps.length, 1);
		assert.match(sessStart.output.injectSteps[0].systemMessage.systemMessage, /repo-901/);
	});
});

// why: catches fail-open behavior instead of exitCode=2 on kill-file tamper across all 4 adapters
test('all 4 adapters fail closed with exitCode = 2 on kill-file tamper in-process and via CLI', () => {
	const { root, home, recDir } = makeSandboxRepo({ memoryPromptRoute: 'enforce' });
	// Tamper scenario: corrupt kill JSON under isolated sandbox recDir (never touches real user home).
	const killFile = path.join(recDir, 'memory-kill.json');
	fs.writeFileSync(killFile, '{corrupt json\n');

	const runners = [
		{ name: 'agy', fn: runAgyMemoryHook, payload: { hookEventName: 'PreInvocation', cwd: root, conversationId: 'conv-kill-01', lastUserInput: 'Check adapter-routing rules' } },
		{ name: 'codex', fn: runCodexMemoryHook, payload: { event: 'prompt', cwd: root, thread_id: 'codex-kill-01', prompt: 'Check adapter-routing rules' } },
		{ name: 't3', fn: runT3MemoryHook, payload: { event: 'prompt', cwd: root, threadId: 't3-kill-01', prompt: 'Check adapter-routing rules' } },
		{ name: 'generic', fn: runGenericMemoryHook, payload: { event: 'prompt', cwd: root, session_id: 'gen-kill-01', prompt: 'Check adapter-routing rules' } },
	];

	withEnv({ KIT_CLAUDE_HOME: home }, () => {
		for (const { name, fn, payload } of runners) {
			let caught = null;
			try {
				fn(payload, { claudeHome: home });
			} catch (err) {
				caught = err;
			}
			assert.ok(caught && caught.exitCode === 2, `${name} in-process must throw exitCode=2 on kill tamper, got ${caught && caught.exitCode}`);

			const cli = spawnSync(process.execPath, [path.join(ADAPTERS_DIR, `${name}.mjs`)], {
				input: JSON.stringify(payload),
				encoding: 'utf8',
				env: { ...process.env, KIT_CLAUDE_HOME: home },
				windowsHide: true,
			});
			assert.equal(cli.status, 2, `${name} CLI must exit 2 on kill tamper, got ${cli.status}: ${cli.stderr}`);
		}
	});
});

// why: guards rule:security-standards - conversation_id fallback and <=150 LOC / pure ASCII / LF-only across all 5 thin adapters
test('all 5 adapters accept conversation_id fallback and stay <= 150 LOC pure ASCII LF-only', () => {
	assert.equal(CLAUDE_PROVIDER, 'claude');
	const allFive = [
		{ name: 'agy', fn: runAgyMemoryHook },
		{ name: 'claude', fn: runClaudeMemoryHook },
		{ name: 'codex', fn: runCodexMemoryHook },
		{ name: 'generic', fn: runGenericMemoryHook },
		{ name: 't3', fn: runT3MemoryHook },
	];
	for (const { name } of allFive) {
		const text = fs.readFileSync(path.join(ADAPTERS_DIR, `${name}.mjs`), 'utf8');
		const loc = text.split(/\r?\n/).length;
		assert.ok(loc <= 150, `${name}.mjs has ${loc} lines (> 150 LOC)`);
		assert.equal(text.includes('\r'), false, `${name}.mjs must use LF only`);
		assert.match(text, /^[\x09\x0a\x20-\x7e]*$/, `${name}.mjs must be pure ASCII`);
	}

	const { root, home } = makeSandboxRepo({ memoryPromptRoute: 'enforce' });
	withEnv({ KIT_CLAUDE_HOME: home }, () => {
		for (const { name, fn } of allFive) {
			const convId = `conv-fallback-${name}-01`;
			const expectedSk = computeSessionKey(name, convId, root);
			const fromConv = fn(
				{
					event: 'PreToolUse',
					hook_event_name: 'PreToolUse',
					hookEventName: 'PreToolUse',
					cwd: root,
					conversation_id: convId,
					files: ['src/adapter-sample.mjs'],
				},
				{ claudeHome: home },
			);
			const fromEmptySession = fn(
				{
					event: 'PreToolUse',
					hook_event_name: 'PreToolUse',
					hookEventName: 'PreToolUse',
					cwd: root,
					session_id: '',
					conversation_id: convId,
					files: ['src/adapter-sample.mjs'],
				},
				{ claudeHome: home },
			);
			assert.equal(fromConv.sessionKey, expectedSk, `${name} must use conversation_id fallback`);
			assert.equal(fromEmptySession.sessionKey, expectedSk, `${name} must fall back when session_id is empty`);
			assert.ok(fromConv.bytes > 0, `${name} should deliver matching card via conversation_id`);
		}
	});
});

// why: guards rule:security-standards - PreCompact, post_edit Action Tap, and PreInvocation workspace-signal peek wiring across all 5 thin adapters
test('all 5 adapters wire PreCompact Rotation Seal, post_edit Action Tap, and PreInvocation workspace-signal peek cleanly', () => {
	assert.equal(typeof memoryHookCore.verifyRotationSeal, 'function', 'memory-hook-core.mjs must export verifyRotationSeal');
	const { root, home, commonDir, key } = makeSandboxRepo({ memoryPromptRoute: 'enforce' });
	const allFive = [
		{ name: 'agy', fn: runAgyMemoryHook },
		{ name: 'claude', fn: runClaudeMemoryHook },
		{ name: 'codex', fn: runCodexMemoryHook },
		{ name: 'generic', fn: runGenericMemoryHook },
		{ name: 't3', fn: runT3MemoryHook },
	];

	withEnv({ KIT_CLAUDE_HOME: home }, () => {
		// 1. PreCompact Rotation Seal across all 5 adapters (non-blocking, bytes=0, valid seal).
		for (const { name, fn } of allFive) {
			const res = fn(
				{
					hook_event_name: 'PreCompact',
					hookEventName: 'PreCompact',
					event: 'PreCompact',
					cwd: root,
					conversation_id: `conv-compact-${name}-01`,
					rev: 9,
					trayBookmark: 3,
				},
				{ claudeHome: home },
			);
			assert.equal(res.stage, 'pre_compact', `${name} PreCompact stage`);
			assert.equal(res.bytes, 0, `${name} PreCompact must emit 0 B`);
			assert.equal(res.exitCode, 0, `${name} PreCompact must exit 0`);
			assert.equal(res.sealPersisted, true, `${name} PreCompact must persist seal`);
			assert.equal(memoryHookCore.verifyRotationSeal(res.seal, { key, expectedSessionKey: res.sessionKey }).ok, true);
			if (name === 'claude') assert.equal(res.output, null, 'claude PreCompact must emit no stdout');
			if (name === 'agy') assert.deepEqual(res.output, {}, 'agy PreCompact must emit empty object');
			if (name === 'codex' || name === 'generic' || name === 't3') {
				assert.equal(res.output.seal.rev, 9, `${name} output should include seal`);
			}
		}

		// 2. post_edit / PostToolUse Action Tap across all 5 adapters (non-blocking, per-agent JSONL written).
		for (const { name, fn } of allFive) {
			const res = fn(
				{
					hook_event_name: 'PostToolUse',
					hookEventName: 'PostToolUse',
					event: 'post_edit',
					cwd: root,
					conversation_id: `conv-tap-${name}-01`,
					tool_name: 'bash',
					tool_input: { command: 'node --test sample.test.mjs' },
					exitCode: 1,
				},
				{ claudeHome: home },
			);
			assert.equal(res.stage, 'post_edit', `${name} post_edit stage`);
			assert.equal(res.bytes, 0, `${name} post_edit must emit 0 B`);
			assert.equal(res.exitCode, 0, `${name} post_edit must exit 0`);
			assert.equal(res.tapped, true, `${name} post_edit must write action tap`);
			assert.equal(res.actionTap.pinned, true, `${name} failed command must pin failure anchor`);
			assert.equal(fs.existsSync(path.join(commonDir, 'kit-memory', 'actions', `agent-${res.sessionKey}.jsonl`)), true);
			if (name === 'claude') assert.equal(res.output, null, 'claude PostToolUse must emit no stdout');
			if (name === 'agy') assert.deepEqual(res.output, {}, 'agy PostToolUse must emit empty object');
		}

		// 3. PreInvocation workspace-signal peek wakes repo-901 on vague prompt once target file is dirty.
		fs.mkdirSync(path.join(root, 'src'), { recursive: true });
		fs.writeFileSync(path.join(root, 'src', 'adapter-sample.mjs'), 'export function runSample() { return 1; }\n');
		for (const { name, fn } of allFive) {
			const res = fn(
				{
					hook_event_name: 'PreInvocation',
					hookEventName: 'PreInvocation',
					event: 'PreInvocation',
					cwd: root,
					conversation_id: `conv-peek-${name}-01`,
					prompt: 'Finish ticket #42 cleanly right now',
					lastUserInput: 'Finish ticket #42 cleanly right now',
				},
				{ claudeHome: home },
			);
			assert.equal(res.stage, 'prompt', `${name} PreInvocation stage`);
			assert.ok(res.bytes > 0, `${name} PreInvocation workspace peek must wake repo-901`);
			assert.match(res.text, /repo-901/);
			assert.equal(res.workspaceSignals.includes('src/adapter-sample.mjs'), true);
			if (name === 'agy') {
				assert.equal(res.output.injectSteps.length, 1);
				assert.match(res.output.injectSteps[0].systemMessage.systemMessage, /repo-901/);
			}
			if (name === 'claude') {
				assert.equal(res.output.hookSpecificOutput.hookEventName, 'PreInvocation');
				assert.match(res.output.hookSpecificOutput.additionalContext, /repo-901/);
			}
		}
	});
});

// why: guards rule:security-standards - all 5 thin adapters stay <= 150 LOC and surface Turn-0 badge strips and Turn-1 seal metadata cleanly
test('all 5 adapters stay <= 150 LOC and surface Turn-0 badge strip and Turn-1 seal OK/DRIFT metadata', async () => {
	const contracts = await import('../user/kit-tools/contracts.mjs');
	const core = await import('../user/kit-tools/memory-hook-core.mjs');
	assert.equal(typeof core.flushRotationSeal, 'function', 'memory-hook-core.mjs must export flushRotationSeal');
	assert.equal(typeof core.formatTurn0Badge, 'function', 'memory-hook-core.mjs must export formatTurn0Badge');
	assert.equal(typeof core.formatTurn0BadgeStrip, 'function', 'memory-hook-core.mjs must export formatTurn0BadgeStrip');
	assert.equal(typeof core.TURN0_BADGE_MAX_BYTES, 'number', 'memory-hook-core.mjs must export TURN0_BADGE_MAX_BYTES');
	assert.equal(typeof core.MEM_BADGES_FEED_FILE, 'string', 'memory-hook-core.mjs must export MEM_BADGES_FEED_FILE');
	assert.equal(typeof core.MEM_DAEMON_STATUS_FILE, 'string', 'memory-hook-core.mjs must export MEM_DAEMON_STATUS_FILE');
	assert.equal(typeof core.ROTATION_SEAL_FILE, 'string', 'memory-hook-core.mjs must export ROTATION_SEAL_FILE');
	const { root, home, commonDir, key } = makeSandboxRepo({ memoryPromptRoute: 'enforce' });
	const memDir = path.join(commonDir, 'kit-memory');
	fs.mkdirSync(memDir, { recursive: true });

	const allFive = [
		{ name: 'agy', fn: runAgyMemoryHook, promptEv: { hookEventName: 'PreInvocation', lastUserInput: 'Explain adapter-routing safeguards cleanly' } },
		{ name: 'claude', fn: runClaudeMemoryHook, promptEv: { hook_event_name: 'UserPromptSubmit', prompt: 'Explain adapter-routing safeguards cleanly' } },
		{ name: 'codex', fn: runCodexMemoryHook, promptEv: { event: 'prompt', prompt: 'Explain adapter-routing safeguards cleanly' } },
		{ name: 'generic', fn: runGenericMemoryHook, promptEv: { event: 'prompt', prompt: 'Explain adapter-routing safeguards cleanly' } },
		{ name: 't3', fn: runT3MemoryHook, promptEv: { event: 'prompt', prompt: 'Explain adapter-routing safeguards cleanly' } },
	];

	// 1. Verify all 5 adapters stay <= 150 LOC, pure ASCII, LF-only.
	for (const { name } of allFive) {
		const text = fs.readFileSync(path.join(ADAPTERS_DIR, `${name}.mjs`), 'utf8');
		const loc = text.split('\n').length;
		assert.ok(loc <= 150, `${name}.mjs has ${loc} lines (> 150 LOC)`);
		assert.equal(text.includes('\r'), false, `${name}.mjs must use LF only`);
		assert.match(text, /^[\x09\x0a\x20-\x7e]*$/, `${name}.mjs must be pure ASCII`);
	}

	// Write valid HMAC-signed Turn-0 badge feed + daemon status feed with required purpose fields.
	const badgeRow = contracts.signMemoryRow({ v: 1, p: core.MEM_BADGE_PURPOSE, badge: '[mem:feed +1]', at: new Date().toISOString() }, key);
	const daemonRow = contracts.signMemoryRow({ v: 1, p: core.MEM_DAEMON_STATUS_PURPOSE, state: 'ok', at: new Date().toISOString() }, key);
	fs.writeFileSync(path.join(memDir, core.MEM_BADGES_FEED_FILE), `${JSON.stringify(badgeRow)}\n`);
	fs.writeFileSync(path.join(memDir, core.MEM_DAEMON_STATUS_FILE), `${JSON.stringify(daemonRow)}\n`);

	withEnv({ KIT_CLAUDE_HOME: home }, () => {
		for (const { name, fn, promptEv } of allFive) {
			const convId = `conv-turn0-seal-${name}-01`;
			// PreCompact flushes seal for this adapter's session.
			const compact = fn(
				{
					hook_event_name: 'PreCompact',
					hookEventName: 'PreCompact',
					event: 'PreCompact',
					cwd: root,
					conversation_id: convId,
					rev: 11,
					trayBookmark: 4,
				},
				{ claudeHome: home },
			);
			assert.equal(compact.sealPersisted, true, `${name} PreCompact must persist seal`);

			// Turn-1 prompt verifies seal OK and surfaces <=120B Turn-0 badge strip + seal metadata.
			const okRes = fn(
				{
					...promptEv,
					cwd: root,
					conversation_id: convId,
					turnCount: 1,
				},
				{ claudeHome: home },
			);
			assert.ok(okRes.bytes > 0, `${name} Turn-1 prompt must still deliver matching card`);
			assert.equal(okRes.sealStatus, 'OK', `${name} Turn-1 sealStatus must be OK`);
			assert.equal(okRes.sealCheck.badge, '[mem:seal OK rev=11]');
			assert.match(okRes.turn0BadgeStrip, /\[mem:seal OK rev=11\]/);
			assert.match(okRes.turn0BadgeStrip, /\[mem:feed \+1\]/);
			assert.ok(Buffer.byteLength(okRes.turn0BadgeStrip, 'utf8') <= core.TURN0_BADGE_MAX_BYTES);

			if (name === 'agy') {
				assert.equal(okRes.output.injectSteps.length, 1);
				assert.match(okRes.output.injectSteps[0].systemMessage.systemMessage, /\[mem:seal OK rev=11\]/);
				assert.match(okRes.output.injectSteps[0].systemMessage.systemMessage, /repo-901/);
				assert.equal(okRes.output.badges, okRes.turn0BadgeStrip);
				assert.equal(okRes.output.sealStatus, 'OK');
				assert.equal(okRes.output.sealCheck.rev, 11);
			} else if (name === 'claude') {
				assert.equal(okRes.output.hookSpecificOutput.badges, okRes.turn0BadgeStrip);
				assert.equal(okRes.output.hookSpecificOutput.sealStatus, 'OK');
				assert.equal(okRes.output.hookSpecificOutput.sealCheck.rev, 11);
				assert.match(okRes.output.hookSpecificOutput.additionalContext, /\[mem:seal OK rev=11\]/);
				assert.match(okRes.output.hookSpecificOutput.additionalContext, /repo-901/);
			} else {
				assert.equal(okRes.output.badges, okRes.turn0BadgeStrip, `${name} output.badges`);
				assert.equal(okRes.output.sealStatus, 'OK', `${name} output.sealStatus`);
				assert.equal(okRes.output.sealCheck.rev, 11, `${name} output.sealCheck.rev`);
			}

			// Turn-1 consumed the per-session seal file; write a tampered copy back to test DRIFT cleanly.
			assert.equal(fs.existsSync(compact.sealPath), false, `${name} Turn-1 must consume per-session seal`);
			const rawSeal = { ...compact.seal, trayBookmark: 9999 };
			fs.writeFileSync(compact.sealPath, `${JSON.stringify(rawSeal)}\n`);

			const driftRes = fn(
				{
					...promptEv,
					cwd: root,
					conversation_id: convId,
					turnCount: 1,
				},
				{ claudeHome: home },
			);
			assert.equal(driftRes.sealStatus, 'DRIFT', `${name} tampered seal must surface DRIFT`);
			assert.equal(driftRes.sealCheck.drift, true);
			assert.match(driftRes.turn0BadgeStrip, /\[mem:seal DRIFT rev=11\]/);
			if (name === 'claude') {
				assert.equal(driftRes.output.hookSpecificOutput.sealStatus, 'DRIFT');
			} else {
				assert.equal(driftRes.output.sealStatus, 'DRIFT');
			}
		}

		// Tamper feed HMAC -> all 5 adapters fail closed (mem:off(fault), 0 badges, fault: true).
		fs.writeFileSync(path.join(memDir, core.MEM_BADGES_FEED_FILE), `${JSON.stringify({ ...badgeRow, badge: '[mem:evil]' })}\n`);
		for (const { name, fn, promptEv } of allFive) {
			const faultRes = fn(
				{ ...promptEv, cwd: root, conversation_id: `conv-fault-${name}-01`, turnCount: 1 },
				{ claudeHome: home },
			);
			assert.equal(faultRes.fault, true, `${name} must fail closed on tampered feed`);
			assert.equal(faultRes.ch1, 'mem:off(fault)', `${name} ch1 must be mem:off(fault)`);
			assert.equal(faultRes.bytes, 0, `${name} bytes must be 0 on feed fault`);
			assert.deepEqual(faultRes.turn0Badges, []);
			assert.equal(faultRes.turn0BadgeStrip, '');
		}
	});
});
