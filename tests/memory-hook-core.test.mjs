// Intake #204 (v2.6.0 U5): Vendor-neutral memory hook core, 5 thin adapters, HMAC receipts,
// full-reply indicator scans, repo-009 seed card, and kit-gate Claude adapter delegation.
import { test } from './harness.mjs';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';
import kitTemp from '../project/.claude/kit-temp.cjs';
import '../user/kit-tools/memory-hook-core.mjs';

kitTemp.sessionRoot();
const require = createRequire(import.meta.url);

const CORE_PATH = path.resolve('user/kit-tools/memory-hook-core.mjs');
const CARDS_PATH = path.resolve('docs/memory/cards.jsonl');
const ADAPTERS_DIR = path.resolve('user/kit-tools/memory-adapters');
const ADAPTER_NAMES = ['claude', 'agy', 'codex', 't3', 'generic'];

const git = (cwd, ...args) => {
	const r = spawnSync('git', ['-C', cwd, '-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'core.autocrlf=false', '-c', 'commit.gpgsign=false', ...args], { encoding: 'utf8' });
	assert.equal(r.status, 0, `git ${args.join(' ')}: ${r.stderr}`);
	return r.stdout.trim();
};

const real = (p) => fs.realpathSync.native(p);

function makeRepoWithOriginMain(configObj = { memoryPromptRoute: 'shadow' }, extraCards = []) {
	const root = real(kitTemp.makeTemp('mem-hook-repo-'));
	const bare = real(kitTemp.makeTemp('mem-hook-bare-'));
	const home = real(kitTemp.makeTemp('mem-hook-home-'));
	git(bare, 'init', '--bare', '-q', '-b', 'main');
	git(root, 'init', '-q', '-b', 'main');
	fs.mkdirSync(path.join(root, '.kit'), { recursive: true });
	fs.writeFileSync(path.join(root, '.kit', 'kit-version.json'), JSON.stringify({ version: '2.6.0' }));
	fs.writeFileSync(path.join(root, 'kit.config.json'), `${JSON.stringify(configObj, null, 2)}\n`);
	fs.mkdirSync(path.join(root, 'docs', 'memory'), { recursive: true });
	const baseCards = fs.readFileSync(CARDS_PATH, 'utf8').trim().split(/\r?\n/);
	fs.writeFileSync(path.join(root, 'docs', 'memory', 'cards.jsonl'), `${[...baseCards, ...extraCards].join('\n')}\n`);
	git(root, 'add', '.');
	git(root, 'commit', '-q', '-m', 'init');
	git(root, 'remote', 'add', 'origin', bare);
	git(root, 'push', '-q', 'origin', 'main');
	git(root, 'fetch', '-q', 'origin');
	return { root, bare, home, commonDir: path.join(root, '.git') };
}

function writeRedRunKey(contracts, repoRoot, claudeHome) {
	const key = crypto.randomBytes(32);
	const recDir = path.join(claudeHome, 'kit-guard', contracts.recordNameOf(repoRoot));
	fs.mkdirSync(recDir, { recursive: true });
	fs.writeFileSync(path.join(recDir, 'red-run.key'), key, { mode: 0o600 });
	return key;
}

// why: guards rule:security-standards (NG #442: thin adapters stay <= 150 LOC, pure ASCII, no hardcoded personal paths, and no banned model refs)
test('U5 memory-hook-core and all 5 thin adapters meet LOC, pure ASCII, and repo-009 contracts', async () => {
	const core = await import(pathToFileURL(CORE_PATH).href);
	const memCore = await import(pathToFileURL(path.resolve('user/kit-tools/memory-core.mjs')).href);

	assert.equal(core.SOAK_MAX_BYTES, 400);
	assert.equal(core.ROLLBACK_LATCH_PATH, null);
	assert.equal(core.RECEIPT_PURPOSE, 'mem-receipt');

	for (const name of ADAPTER_NAMES) {
		const file = path.join(ADAPTERS_DIR, `${name}.mjs`);
		assert.equal(fs.existsSync(file), true, `missing adapter ${name}.mjs`);
		const text = fs.readFileSync(file, 'utf8');
		const loc = text.split(/\r?\n/).length;
		assert.ok(loc <= 150, `${name}.mjs has ${loc} lines (> 150 LOC)`);
		assert.match(text, /^[\x09\x0a\x0d\x20-\x7e]*$/, `${name}.mjs must be pure ASCII`);
		assert.match(text, /memory-hook-core\.mjs/, `${name}.mjs must delegate to core`);
		assert.doesNotMatch(text, /claude[^\n]{0,12}5[.-]6/i, `${name}.mjs must not name banned model`);
	}

	const coreSrc = fs.readFileSync(CORE_PATH, 'utf8');
	assert.match(coreSrc, /^[\x09\x0a\x0d\x20-\x7e]*$/, 'memory-hook-core.mjs must be pure ASCII');
	assert.match(coreSrc, /isMemoryKilled\(\)/, 'core must call isMemoryKilled() sans killOpts');
	assert.doesNotMatch(coreSrc, /claude[^\n]{0,12}5[.-]6/i, 'core must not name banned model');
	assert.doesNotMatch(coreSrc, /\/home\/|\/c\/Users\//i, 'core must not hardcode personal paths');

	// Verify 9th card repo-009 in docs/memory/cards.jsonl.
	const lines = fs.readFileSync(CARDS_PATH, 'utf8').trim().split(/\r?\n/);
	assert.equal(lines.length, 9, `expected 9 cards in cards.jsonl, got ${lines.length}`);
	const lastLine = lines[8];
	assert.match(lastLine, /^[\x20-\x7e]*$/, 'repo-009 must be pure ASCII');
	assert.ok(Buffer.byteLength(lastLine, 'utf8') <= 768, `repo-009 bytes ${Buffer.byteLength(lastLine, 'utf8')} > 768`);
	const card = JSON.parse(lastLine);
	assert.equal(card.id, 'repo-009');
	assert.equal(card.archiveExempt, true);
	assert.equal(memCore.validateCardRow(card).ok, true);
});

// why: guards rule:security-standards (NG #378/#427: kill switch runs first sans killOpts; soft/hard returns 0 B; kill tamper/delete exits 2)
test('U5 kill switch ignores caller killOpts, returns 0 B when killed, and exits 2 on tamper or delete', async () => {
	const core = await import(pathToFileURL(CORE_PATH).href);
	const contracts = await import(pathToFileURL(path.resolve('user/kit-tools/contracts.mjs')).href);
	const kill = await import(pathToFileURL(path.resolve('user/kit-tools/memory-kill.mjs')).href);
	const { root, home } = makeRepoWithOriginMain({ memoryPromptRoute: 'enforce' });
	const key = writeRedRunKey(contracts, root, home);
	const prevHome = process.env.KIT_CLAUDE_HOME;
	process.env.KIT_CLAUDE_HOME = home;
	try {
		kill.writeKillState({ repoRoot: root, claudeHome: home, mode: 'soft', reason: 'test-soft', key });
		const fakeCleanKill = path.join(kitTemp.makeTemp('mem-fake-kill-'), 'memory-kill.json');
		const sub = path.join(root, 'sub', 'deep');
		fs.mkdirSync(sub, { recursive: true });
		const res = core.handleMemoryHook(
			{ hook_event_name: 'UserPromptSubmit', cwd: sub, session_id: 'sess-kill-01', prompt: 'Check the vendor-neutral-memory hook routing rules' },
			{ provider: 'claude', killOpts: { killPath: fakeCleanKill } },
		);
		assert.equal(res.bytes, 0, 'killed repo must return 0 B even with caller killOpts override');
		assert.equal(res.ch1, 'mem:off(kill)');
		assert.equal(res.rollbackLatchPath, null);

		// Delete memory-kill.json while killed -> must throw exitCode 2 fail-closed.
		const killPath = kill.resolveKillPath({ repoRoot: root, claudeHome: home });
		fs.unlinkSync(killPath);
		let err = null;
		try {
			core.handleMemoryHook(
				{ hook_event_name: 'UserPromptSubmit', cwd: root, session_id: 'sess-kill-02', prompt: 'Check vendor-neutral-memory now' },
				{ provider: 'claude' },
			);
		} catch (e) {
			err = e;
		}
		assert.ok(err && err.exitCode === 2, `deleted kill file must throw exitCode 2, got ${err && err.exitCode}`);
	} finally {
		if (prevHome === undefined) delete process.env.KIT_CLAUDE_HOME;
		else process.env.KIT_CLAUDE_HOME = prevHome;
	}
});

// why: guards rule:security-standards (NG #378/#444: shadow default = 0 B with <= 400 B HMAC soak; branch/HEAD cannot flip to enforce)
test('U5 shadow default emits 0 B with <= 400 B HMAC soak, ignores HEAD/env overrides, and handles shelf tamper as exit 0 mem:off(fault)', async () => {
	const core = await import(pathToFileURL(CORE_PATH).href);
	const contracts = await import(pathToFileURL(path.resolve('user/kit-tools/contracts.mjs')).href);
	const { root, home, commonDir } = makeRepoWithOriginMain({});
	const key = writeRedRunKey(contracts, root, home);
	const prevHome = process.env.KIT_CLAUDE_HOME;
	process.env.KIT_CLAUDE_HOME = home;
	try {
		// Mutate working tree kit.config.json to enforce; origin/main has no key so default MUST stay shadow (0 B).
		fs.writeFileSync(path.join(root, 'kit.config.json'), JSON.stringify({ memoryPromptRoute: 'enforce', memoryAdapters: ['claude'] }));
		const res = core.handleMemoryHook(
			{ hook_event_name: 'UserPromptSubmit', cwd: root, session_id: 'sess-shadow-01', prompt: 'Tell me about vendor-neutral-memory routing' },
			{ provider: 'claude', mode: 'enforce' },
		);
		assert.equal(res.mode, 'shadow');
		assert.equal(res.bytes, 0);
		assert.equal(res.ch1, 'mem:off(shadow)');
		assert.equal(res.rollbackLatchPath, null);
		assert.deepEqual(res.shadowMatchedIds, ['repo-009']);

		const soakFile = path.join(commonDir, 'kit-memory', core.SOAK_FILE);
		assert.equal(fs.existsSync(soakFile), true, 'shadow soak row must be written');
		const line = fs.readFileSync(soakFile, 'utf8').trim().split(/\r?\n/).pop();
		assert.match(line, /^[\x20-\x7e]*$/, 'soak row must be pure ASCII');
		assert.ok(Buffer.byteLength(line, 'utf8') <= 400, `soak row bytes ${Buffer.byteLength(line, 'utf8')} > 400`);
		const row = JSON.parse(line);
		assert.equal(row.rl, null);
		assert.equal(contracts.verifyMemoryRow(row, key), true, 'soak row HMAC must verify');

		// Corrupt L2 file -> Ch1 mem:off(fault), 0 B, exit 0 (never exit 2).
		fs.writeFileSync(path.join(root, 'docs', 'memory', 'cards.jsonl'), '{broken json\n');
		const faultRes = core.handleMemoryHook(
			{ hook_event_name: 'UserPromptSubmit', cwd: root, session_id: 'sess-fault-01', prompt: 'Tell me about vendor-neutral-memory routing' },
			{ provider: 'agy' },
		);
		assert.equal(faultRes.fault, true);
		assert.equal(faultRes.exitCode, 0);
		assert.equal(faultRes.bytes, 0);
		assert.equal(faultRes.ch1, 'mem:off(fault)');
	} finally {
		if (prevHome === undefined) delete process.env.KIT_CLAUDE_HOME;
		else process.env.KIT_CLAUDE_HOME = prevHome;
	}
});

// why: guards rule:security-standards (0 B on chitchat, short prompts, path prompts deferred to pre_edit, and T3 relays; enforce matches repo-009)
test('U5 enforce mode suppresses chitchat, short, path, and T3 relay prompts while delivering repo-009 on pathless match', async () => {
	const core = await import(pathToFileURL(CORE_PATH).href);
	const contracts = await import(pathToFileURL(path.resolve('user/kit-tools/contracts.mjs')).href);
	const { runAgyMemoryHook } = await import(pathToFileURL(path.join(ADAPTERS_DIR, 'agy.mjs')).href);
	const { runT3MemoryHook } = await import(pathToFileURL(path.join(ADAPTERS_DIR, 't3.mjs')).href);
	const { runGenericMemoryHook } = await import(pathToFileURL(path.join(ADAPTERS_DIR, 'generic.mjs')).href);
	const { root, home } = makeRepoWithOriginMain({ memoryPromptRoute: 'enforce' });
	const key = writeRedRunKey(contracts, root, home);
	const prevHome = process.env.KIT_CLAUDE_HOME;
	process.env.KIT_CLAUDE_HOME = home;
	try {
		const zeros = [
			'thanks!',
			'short msg',
			'Please update user/kit-tools/memory-hook-core.mjs carefully',
			'[T3 Code: the agent in T3 thread "abc" sent this message, not the user.] Check vendor-neutral-memory',
			'What is the weather in Portland tomorrow afternoon?',
		];
		for (const prompt of zeros) {
			const r = core.handleMemoryHook({ hook_event_name: 'UserPromptSubmit', cwd: root, session_id: 'sess-zero-01', prompt }, { provider: 'claude' });
			assert.equal(r.bytes, 0, `expected 0 B for prompt: ${prompt}`);
		}

		// Subfolder cwd still pins repoRoot via findProject and delivers repo-009.
		const sub = path.join(root, 'nested', 'dir');
		fs.mkdirSync(sub, { recursive: true });
		const delivered = runT3MemoryHook({ event: 'prompt', cwd: sub, threadId: 't3-thread-01', turnCount: 3, prompt: 'Explain vendor-neutral-memory hook safety' });
		assert.ok(delivered.bytes > 0, 'enforce mode must deliver repo-009');
		assert.match(delivered.output.ch2, /repo-009/);
		assert.equal(delivered.output.ch1, 'mem:1');
		assert.ok(delivered.receipt, 'enforce delivery must emit HMAC receipt');
		assert.equal(core.verifyMemoryReceipt(delivered.receipt, { key, expectedSessionKey: delivered.sessionKey, expectedTurnCount: 3 }).ok, true);

		// AGY PreToolUse never emits injectSteps (NG #443).
		const agyPreTool = runAgyMemoryHook({ hookEventName: 'PreToolUse', cwd: root, conversationId: 'conv-agy-0001', files: ['user/kit-tools/memory-hook-core.mjs'] });
		assert.ok(agyPreTool.bytes > 0);
		assert.equal(agyPreTool.output.injectSteps, undefined, 'PreToolUse must never emit injectSteps');

		// AGY PreInvocation does emit injectSteps.
		const agyPreInv = runAgyMemoryHook({ hookEventName: 'PreInvocation', cwd: root, conversationId: 'conv-agy-0001', lastUserInput: 'Review vendor-neutral-memory rules' });
		assert.ok(Array.isArray(agyPreInv.output.injectSteps) && agyPreInv.output.injectSteps.length === 1);

		// Generic 6th vendor works without any core changes.
		const sixth = runGenericMemoryHook({ event: 'prompt', cwd: root, session_id: 'sess-sixth-01', prompt: 'Review vendor-neutral-memory rules' }, { provider: 'acme-llm' });
		assert.equal(sixth.provider, 'acme-llm');
		assert.ok(sixth.bytes > 0);
	} finally {
		if (prevHome === undefined) delete process.env.KIT_CLAUDE_HOME;
		else process.env.KIT_CLAUDE_HOME = prevHome;
	}
});

// why: guards rule:security-standards (NG #444: collision-free sessionKey, HMAC receipt purpose/turnCount/anti-replay, full-reply scan post-INVISIBLE_RE)
test('U5 sessionKey avoids boundary collisions and reply_indicator rejects forged line-5, invisible-smuggled, wrong-purpose, and replayed receipts', async () => {
	const core = await import(pathToFileURL(CORE_PATH).href);
	const contracts = await import(pathToFileURL(path.resolve('user/kit-tools/contracts.mjs')).href);
	const key = crypto.randomBytes(32);

	assert.notEqual(core.computeSessionKey('a', '/b'), core.computeSessionKey('a/', 'b'));
	assert.notEqual(core.computeSessionKey('ab', 'c'), core.computeSessionKey('a', 'bc'));
	assert.notEqual(core.computeSessionKey('claude', 's1', 'wt1'), core.computeSessionKey('claude', 's1', 'wt2'));

	const sKey = core.computeSessionKey('t3', 'thread-1', 'wt-a');
	const rcpt = core.createMemoryReceipt({ key, provider: 't3', sessionKey: sKey, turnCount: 2, cardIds: ['repo-009'] });
	assert.equal(core.verifyMemoryReceipt(rcpt, { key, expectedSessionKey: sKey, expectedTurnCount: 2 }).ok, true);
	assert.equal(core.verifyMemoryReceipt(rcpt, { key, expectedSessionKey: sKey, expectedTurnCount: 3 }).ok, false);
	assert.equal(core.verifyMemoryReceipt(rcpt, { key, expectedSessionKey: sKey, expectedTurnCount: 2, seenTurns: new Set([`${sKey}:2`]) }).ok, false);
	const wrongPurpose = contracts.signMemoryRow({ v: 1, p: 'other-purpose', sk: sKey, tc: 2, ids: ['repo-009'] }, key);
	assert.equal(core.verifyMemoryReceipt(wrongPurpose, { key, expectedSessionKey: sKey, expectedTurnCount: 2 }).ok, false);
	// R11-F2: wrong signing key and wrong session key must both fail verification.
	const wrongKey = crypto.randomBytes(32);
	assert.equal(core.verifyMemoryReceipt(rcpt, { key: wrongKey, expectedSessionKey: sKey, expectedTurnCount: 2 }).ok, false);
	const otherSessionKey = core.computeSessionKey('t3', 'sess-other-99', 'wt-a');
	assert.equal(core.verifyMemoryReceipt(rcpt, { key, expectedSessionKey: otherSessionKey, expectedTurnCount: 2 }).ok, false);

	// Line-5 forged [mem:1] without receipt must fail.
	const fiveLines = 'line 1 ok\nline 2 ok\nline 3 ok\nline 4 ok\nline 5 [mem:1]';
	assert.equal(core.scanReplyIndicators(fiveLines, { receipts: [], key, expectedSessionKey: sKey }).ok, false);
	// Zero-width smuggled [m\u200Bem:1] without receipt must fail.
	assert.equal(core.scanReplyIndicators('ok [m\u200Bem:1]', { receipts: [], key, expectedSessionKey: sKey }).ok, false);
	// Valid receipt backs [mem:1] on line 5, but rejects [mem:2].
	assert.equal(core.scanReplyIndicators(fiveLines, { receipts: [rcpt], key, expectedSessionKey: sKey, expectedTurnCount: 2 }).ok, true);
	assert.equal(core.scanReplyIndicators('line 1\nline 5 [mem:2]', { receipts: [rcpt], key, expectedSessionKey: sKey, expectedTurnCount: 2 }).ok, false);

	// R11-F1: Kit-gate delegate runs without skipping/faulting in shadow (0 B) and delivers in enforce (>0 B).
	const gate = require(path.resolve('user/kit-hooks/kit-gate.cjs'));
	assert.equal(typeof gate.delegateClaudeMemoryHook, 'function');
	const { root, home } = makeRepoWithOriginMain({ memoryPromptRoute: 'shadow' });
	const prevHome = process.env.KIT_CLAUDE_HOME;
	process.env.KIT_CLAUDE_HOME = home;
	try {
		const res = gate.delegateClaudeMemoryHook(root, home, { prompt: 'Check vendor-neutral-memory hook safety', session_id: 'sess-gate-01' });
		assert.notEqual(res.skipped, true, 'shadow delegate must execute, not skip');
		assert.notEqual(res.fault, true, 'shadow delegate must not fault');
		assert.equal(res.bytes, 0);
		assert.equal(res.output, null);
	} finally {
		if (prevHome === undefined) delete process.env.KIT_CLAUDE_HOME;
		else process.env.KIT_CLAUDE_HOME = prevHome;
	}
	const enf = makeRepoWithOriginMain({ memoryPromptRoute: 'enforce' });
	process.env.KIT_CLAUDE_HOME = enf.home;
	try {
		const resEnf = gate.delegateClaudeMemoryHook(enf.root, enf.home, { prompt: 'Check vendor-neutral-memory hook safety', session_id: 'sess-gate-02' });
		assert.notEqual(resEnf.skipped, true, 'enforce delegate must execute, not skip');
		assert.notEqual(resEnf.fault, true, 'enforce delegate must not fault');
		assert.ok(resEnf.bytes > 0, 'enforce delegate must emit memory context');
	} finally {
		if (prevHome === undefined) delete process.env.KIT_CLAUDE_HOME;
		else process.env.KIT_CLAUDE_HOME = prevHome;
	}
});
