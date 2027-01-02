// Intake #204 (v2.6.0 U5): Vendor-neutral memory hook core, 5 thin adapters, HMAC receipts,
// full-reply indicator scans, repo-009 seed card, and kit-gate Claude adapter delegation.
import { test, timeLimit } from './harness.mjs';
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

function withEnv(overrides, fn) {
	const managed = [
		'KIT_CLAUDE_HOME',
		'CLAUDE_CODE_SESSION_ID',
		'ANTIGRAVITY_CONVERSATION_ID',
		'GROK_SESSION_ID',
		'CODEX_THREAD_ID',
	];
	const saved = Object.fromEntries(managed.map((k) => [k, process.env[k]]));
	for (const k of managed) delete process.env[k];
	for (const [k, v] of Object.entries(overrides)) {
		if (v !== undefined) process.env[k] = v;
	}
	try {
		return fn();
	} finally {
		for (const k of managed) {
			if (saved[k] === undefined) delete process.env[k];
			else process.env[k] = saved[k];
		}
	}
}

// why: guards rule:security-standards (#230/#208: canonical sk via callerProvFromEnv + deriveCanonicalSessionKey, verified:true, shelf cardId pin, ^k\d+$ kid, ALLOWED_ADAPTERS)
test('U7 recordMemHit enforces canonical sk parity, ALLOWED_ADAPTERS, ^k\\d+$ kid, and shelf cardId pin', async () => {
	const core = await import(pathToFileURL(CORE_PATH).href);
	const contracts = await import(pathToFileURL(path.resolve('user/kit-tools/contracts.mjs')).href);
	const episodes = await import(pathToFileURL(path.resolve('user/kit-tools/memory-episodes.mjs')).href);

	assert.deepEqual(core.ALLOWED_ADAPTERS, core.PROVIDERS);
	assert.equal(core.MEM_EVENTS_FILE, 'mem-events.jsonl');
	assert.equal(core.MEM_EVENTS_ROT_FILE, 'mem-events.1.jsonl');
	assert.equal(core.MEM_EVENTS_MAX_BYTES, 256 * 1024);
	assert.equal(core.MEM_EVENTS_LOCK, 'mem-events.lock');
	assert.equal(core.MEM_EVENTS_LOCK_BOUND_MS, 200);

	const { root, home, commonDir } = makeRepoWithOriginMain({ memoryPromptRoute: 'enforce' });
	const key = writeRedRunKey(contracts, root, home);

	// 1. Shell callerProvFromEnv() overrides spoofed payload sessionId and adapter-only names ('t3'/'generic'),
	//    matching deriveCanonicalSessionKey() (NOT worktree computeSessionKey()).
	const envCases = [
		{ envVar: 'CLAUDE_CODE_SESSION_ID', raw: 'claude-sess-u7-0001', adapter: 't3', expectedProv: 'claude' },
		{ envVar: 'ANTIGRAVITY_CONVERSATION_ID', raw: 'agy-conv-u7-0002', adapter: 'agy', expectedProv: 'antigravity' },
		{ envVar: 'CODEX_THREAD_ID', raw: 'codex-thread-u7-0003', adapter: 'generic', expectedProv: 'codex' },
	];
	for (const tc of envCases) {
		const res = withEnv({ KIT_CLAUDE_HOME: home, [tc.envVar]: tc.raw }, () => {
			const caller = episodes.callerProvFromEnv(process.env);
			assert.equal(caller.provider, tc.expectedProv);
			return core.recordMemHit({
				repoRoot: root,
				commonDir,
				claudeHome: home,
				adapter: tc.adapter,
				sessionId: 'spoofed-session-9999',
				kind: 'mem:use',
				mode: 'enforce',
				cardId: 'repo-009',
				kid: 'k2',
				key,
				layer: 'L3',
				stage: 'prompt',
				turnId: 'turn-u7-1',
				role: 'builder',
			});
		});
		const expectedSk = contracts.deriveCanonicalSessionKey(tc.expectedProv, tc.raw);
		const worktreeSk = core.computeSessionKey(tc.adapter, tc.raw, root);
		assert.equal(res.ok, true, `expected recordMemHit ok for ${tc.expectedProv}: ${JSON.stringify(res)}`);
		assert.equal(res.hookFault, false);
		assert.equal(res.row.verified, true);
		assert.equal(res.row.sk, expectedSk, 'row.sk must match deriveCanonicalSessionKey(callerProvFromEnv)');
		assert.notEqual(res.row.sk, worktreeSk, 'row.sk must NOT use worktree computeSessionKey');
		assert.equal(res.row.kid, 'k2');
		assert.equal(contracts.verifyMemoryOutcomeRow(res.row, { k2: key }).ok, true);
	}

	// 2. Without shell env, adapter-only 't3' and 'generic' MUST drop (never fabricate adapter-only sk).
	for (const adapter of ['t3', 'generic']) {
		const res = withEnv({ KIT_CLAUDE_HOME: home }, () => core.recordMemHit({
			repoRoot: root,
			commonDir,
			claudeHome: home,
			adapter,
			sessionId: 'raw-sess-no-env-01',
			kind: 'mem:use',
			mode: 'enforce',
			cardId: 'repo-009',
			key,
		}));
		assert.equal(res.ok, false);
		assert.equal(res.dropped, true);
		assert.equal(res.hookFault, false);
		assert.equal(res.reason, 'missing_canonical_sk');
	}

	// 3. Reject bad adapter, bad kid (^k\d+$), unknown/proto cardId (live shelf pin when shelfCardIds omitted).
	withEnv({ KIT_CLAUDE_HOME: home, CLAUDE_CODE_SESSION_ID: 'claude-sess-val-0001' }, () => {
		const badAdapter = core.recordMemHit({ repoRoot: root, commonDir, adapter: 'unknown-vendor', kind: 'mem:check', key });
		assert.equal(badAdapter.ok, false);
		assert.equal(badAdapter.hookFault, false);
		assert.equal(badAdapter.reason, 'invalid_adapter');

		const badKid = core.recordMemHit({ repoRoot: root, commonDir, adapter: 'claude', kind: 'mem:check', kid: 'bad-kid', key });
		assert.equal(badKid.ok, false);
		assert.equal(badKid.hookFault, false);
		assert.equal(badKid.reason, 'invalid_kid');

		const unknownCard = core.recordMemHit({ repoRoot: root, commonDir, adapter: 'claude', kind: 'mem:use', cardId: 'ghost-card-999', key });
		assert.equal(unknownCard.ok, false);
		assert.equal(unknownCard.hookFault, false);
		assert.equal(unknownCard.reason, 'unknown_card_id');

		const protoCard = core.recordMemHit({ repoRoot: root, commonDir, adapter: 'claude', kind: 'mem:use', cardId: '__proto__', key });
		assert.equal(protoCard.ok, false);
		assert.equal(protoCard.hookFault, false);
		assert.equal(protoCard.reason, 'invalid_card_id');
	});
});

// why: guards rule:security-standards (NG #378/#427 + Opus R2 N5: kill-first blocks recordMemHit, delete-while-killed and KILL_UNSIGNED throw exitCode=2)
test('U7 recordMemHit checks kill switch first and fails closed exitCode=2 on delete-while-killed or KILL_UNSIGNED', async () => {
	const core = await import(pathToFileURL(CORE_PATH).href);
	assert.equal(typeof core.recordMemHit, 'function', 'recordMemHit must be exported');
	const contracts = await import(pathToFileURL(path.resolve('user/kit-tools/contracts.mjs')).href);
	const kill = await import(pathToFileURL(path.resolve('user/kit-tools/memory-kill.mjs')).href);
	const { root, home, commonDir } = makeRepoWithOriginMain({ memoryPromptRoute: 'enforce' });
	const key = writeRedRunKey(contracts, root, home);

	withEnv({ KIT_CLAUDE_HOME: home, CLAUDE_CODE_SESSION_ID: 'claude-sess-kill-01' }, () => {
		kill.writeKillState({ repoRoot: root, claudeHome: home, mode: 'soft', reason: 'u7-kill-test', key });
		const blocked = core.recordMemHit({
			repoRoot: root,
			commonDir,
			claudeHome: home,
			adapter: 'claude',
			kind: 'mem:use',
			mode: 'enforce',
			cardId: 'repo-009',
			key,
		});
		assert.equal(blocked.ok, false);
		assert.equal(blocked.killed, true);
		assert.equal(blocked.hookFault, false);
		assert.equal(fs.existsSync(path.join(commonDir, 'kit-memory', core.MEM_EVENTS_FILE)), false);

		// Delete kill file while killed -> exitCode=2 fail-closed and writes nothing.
		const killPath = kill.resolveKillPath({ repoRoot: root, claudeHome: home });
		fs.unlinkSync(killPath);
		let delErr = null;
		try {
			core.recordMemHit({ repoRoot: root, commonDir, claudeHome: home, adapter: 'claude', kind: 'mem:use', key });
		} catch (e) {
			delErr = e;
		}
		assert.ok(delErr && delErr.exitCode === 2, 'deleted kill file must throw exitCode=2');
		assert.equal(fs.existsSync(path.join(commonDir, 'kit-memory', core.MEM_EVENTS_FILE)), false);

		// N5 KILL_UNSIGNED: write unsigned kill doc while red-run.key is present -> exitCode=2 fail-closed.
		fs.writeFileSync(killPath, `${JSON.stringify({ mode: 'off', epoch: 5, reason: 'unsigned-tamper', at: new Date().toISOString() })}\n`);
		let unsignedErr = null;
		try {
			core.recordMemHit({ repoRoot: root, commonDir, claudeHome: home, adapter: 'claude', kind: 'mem:use', key });
		} catch (e) {
			unsignedErr = e;
		}
		assert.ok(unsignedErr && unsignedErr.exitCode === 2 && unsignedErr.code === 'KILL_UNSIGNED', `expected KILL_UNSIGNED exitCode=2, got ${unsignedErr && unsignedErr.code}`);
		assert.equal(fs.existsSync(path.join(commonDir, 'kit-memory', core.MEM_EVENTS_FILE)), false);

		// R18 F2: hard-mode kill blocks recordMemHit; signed-then-tampered kill doc throws exitCode=2 and writes nothing.
		kill.writeKillState({ repoRoot: root, claudeHome: home, mode: 'hard', reason: 'u7-hard-kill', key });
		const hardBlocked = core.recordMemHit({
			repoRoot: root,
			commonDir,
			claudeHome: home,
			adapter: 'claude',
			kind: 'mem:use',
			mode: 'enforce',
			cardId: 'repo-009',
			key,
		});
		assert.equal(hardBlocked.ok, false);
		assert.equal(hardBlocked.killed, true);
		assert.equal(fs.existsSync(path.join(commonDir, 'kit-memory', core.MEM_EVENTS_FILE)), false);

		const signedKillRaw = JSON.parse(fs.readFileSync(killPath, 'utf8').trim());
		signedKillRaw.mode = 'off';
		fs.writeFileSync(killPath, `${JSON.stringify(signedKillRaw)}\n`);
		let tamperedKillErr = null;
		try {
			core.recordMemHit({ repoRoot: root, commonDir, claudeHome: home, adapter: 'claude', kind: 'mem:use', key });
		} catch (e) {
			tamperedKillErr = e;
		}
		assert.ok(tamperedKillErr && tamperedKillErr.exitCode === 2, 'tampered signed kill doc must throw exitCode=2');
		assert.equal(fs.existsSync(path.join(commonDir, 'kit-memory', core.MEM_EVENTS_FILE)), false);
	});
});

// why: guards rule:security-standards (Opus R2 N1..N5: secret/host-path/local scrub, IO_FAULT drop, <=200ms lock bound, LOCK_UNSAFE, stale reclaim, N3 dev/ino rotation swap, hardlink drop)
// planted: {"file":"user/kit-tools/memory-hook-core.mjs","was":"return { acquired: false, reason: 'lock_timeout' };","to":"return { acquired: false, reason: 'lock_other' };"}
test('U7 recordMemHit enforces secret/host-path scrubbing, N1 IO_FAULT, N2 <=200ms lock/reclaim, and N3 rotation dev/ino swap', async () => {
	const core = await import(pathToFileURL(CORE_PATH).href);
	assert.equal(typeof core.recordMemHit, 'function', 'recordMemHit must be exported');
	const contracts = await import(pathToFileURL(path.resolve('user/kit-tools/contracts.mjs')).href);
	const { root, home, commonDir } = makeRepoWithOriginMain({ memoryPromptRoute: 'enforce' });
	const key = writeRedRunKey(contracts, root, home);
	const memDir = path.join(commonDir, 'kit-memory');
	const lockPath = path.join(memDir, core.MEM_EVENTS_LOCK);
	const activePath = path.join(memDir, core.MEM_EVENTS_FILE);
	const rotPath = path.join(memDir, core.MEM_EVENTS_ROT_FILE);

	withEnv({ KIT_CLAUDE_HOME: home, CLAUDE_CODE_SESSION_ID: 'claude-sess-n123-01' }, () => {
		// N1: kit-memory as a regular file -> non-blocking IO_FAULT drop (never throws).
		const n1Repo = makeRepoWithOriginMain({ memoryPromptRoute: 'enforce' });
		fs.writeFileSync(path.join(n1Repo.commonDir, 'kit-memory'), 'not-a-dir');
		const ioDrop = core.recordMemHit({
			repoRoot: n1Repo.root,
			commonDir: n1Repo.commonDir,
			adapter: 'claude',
			kind: 'mem:check',
			key,
		});
		assert.equal(ioDrop.ok, false);
		assert.equal(ioDrop.dropped, true);
		assert.equal(ioDrop.hookFault, false);
		assert.equal(ioDrop.reason, 'IO_FAULT');

		// Secret + host-path + scrub.local.json scrubbing; corrupt scrub.local.json -> SCRUB_CONFIG_FAULT.
		fs.mkdirSync(memDir, { recursive: true });
		const badScrub = path.join(memDir, 'scrub.local.json');
		fs.writeFileSync(badScrub, '{not valid json');
		const cfgFault = core.recordMemHit({
			repoRoot: root,
			commonDir,
			adapter: 'claude',
			kind: 'mem:check',
			key,
		});
		assert.equal(cfgFault.ok, false);
		assert.equal(cfgFault.hookFault, false);
		assert.equal(cfgFault.reason, 'SCRUB_CONFIG_FAULT');

		fs.writeFileSync(badScrub, JSON.stringify({ patterns: ['LOCAL_SECRET_999'], words: ['PRIVATE_CORP_XYZ'] }));
		const scrubbed = core.recordMemHit({
			repoRoot: root,
			commonDir,
			adapter: 'claude',
			kind: 'mem:pull',
			mode: 'enforce',
			key,
			kid: 'k3',
			reason: `tok ${'ghp'}_${'1234567890'.repeat(3)}123456 ${['C:', 'Users', 'alice', 'p'].join('\\')} LOCAL_SECRET_999`,
			turnId: `turn PRIVATE_CORP_XYZ ${['', 'home', 'bob', 'work'].join('/')}`,
		});
		assert.equal(scrubbed.ok, true);
		assert.equal(scrubbed.row.reason.includes('ghp_'), false);
		assert.equal(scrubbed.row.reason.includes('alice'), false);
		assert.equal(scrubbed.row.reason.includes('LOCAL_SECRET_999'), false);
		assert.equal(scrubbed.row.reason.includes('[redacted]'), true);
		assert.equal(scrubbed.row.turnId.includes('PRIVATE_CORP_XYZ'), false);
		assert.equal(scrubbed.row.turnId.includes('bob'), false);
		// R18 F1: verify scrubbed bytes persisted on disk and valid HMAC signature on the persisted row.
		const diskText = fs.readFileSync(activePath, 'utf8');
		for (const rawSecret of ['ghp_', 'alice', 'bob', 'LOCAL_SECRET_999', 'PRIVATE_CORP_XYZ']) {
			assert.equal(diskText.includes(rawSecret), false, `persisted mem-events.jsonl must not contain ${rawSecret}`);
		}
		const diskRow = JSON.parse(diskText.trim().split(/\r?\n/).pop());
		assert.equal(contracts.verifyMemoryOutcomeRow(diskRow, { k3: key }).ok, true, 'persisted scrubbed row HMAC must verify');
		// R3/R9 F1: null signing key must fail closed with NULL_KEY (never write unsigned verified:true).
		const nullKeyRes = core.recordMemHit({
			repoRoot: root,
			commonDir,
			adapter: 'claude',
			kind: 'mem:check',
			key: null,
		});
		assert.equal(nullKeyRes.ok, false);
		assert.equal(nullKeyRes.dropped, true);
		assert.equal(nullKeyRes.reason, 'NULL_KEY');

		// N2: directory at mem-events.lock -> immediate LOCK_UNSAFE drop (does not wait out lockBoundMs).
		fs.mkdirSync(lockPath);
		const dirLockRes = core.recordMemHit({
			repoRoot: root,
			commonDir,
			adapter: 'claude',
			kind: 'mem:check',
			key,
		});
		assert.equal(dirLockRes.ok, false);
		assert.equal(dirLockRes.hookFault, false);
		assert.equal(dirLockRes.reason, 'LOCK_UNSAFE');
		const lockBoundLimit = timeLimit(200);
		assert.ok(typeof dirLockRes.lockElapsedMs === 'number' && dirLockRes.lockElapsedMs <= lockBoundLimit, 'LOCK_UNSAFE must fail fast');
		fs.rmSync(lockPath, { recursive: true, force: true });

		// N2: live PID holding lock -> bounded <=200ms lock_timeout (both explicit 120ms and default 200ms).
		fs.writeFileSync(lockPath, JSON.stringify({ pid: process.pid, token: 'live-holder', at: Date.now() }));
		const bound120 = core.recordMemHit({
			repoRoot: root,
			commonDir,
			adapter: 'claude',
			kind: 'mem:check',
			lockBoundMs: 120,
			key,
		});
		assert.equal(bound120.ok, false);
		assert.equal(bound120.hookFault, false);
		assert.equal(bound120.reason, 'lock_timeout');
		assert.ok(bound120.lockElapsedMs <= lockBoundLimit, `lockElapsedMs ${bound120.lockElapsedMs} exceeded ${lockBoundLimit}ms`);

		const boundDefault = core.recordMemHit({
			repoRoot: root,
			commonDir,
			adapter: 'claude',
			kind: 'mem:check',
			key,
		});
		assert.equal(boundDefault.ok, false);
		assert.equal(boundDefault.hookFault, false);
		assert.equal(boundDefault.reason, 'lock_timeout');
		assert.ok(boundDefault.lockElapsedMs <= lockBoundLimit, `default lockElapsedMs ${boundDefault.lockElapsedMs} exceeded ${lockBoundLimit}ms`);
		fs.rmSync(lockPath, { force: true });

		// N2: stale dead-PID lock is atomically reclaimed and released.
		fs.writeFileSync(lockPath, JSON.stringify({ pid: 99999999, token: 'dead-holder', at: Date.now() - 10000 }));
		const reclaimed = core.recordMemHit({
			repoRoot: root,
			commonDir,
			adapter: 'claude',
			kind: 'mem:check',
			key,
		});
		assert.equal(reclaimed.ok, true);
		assert.equal(fs.existsSync(lockPath), false, 'lock must be released after write');

		// N3: ring rotation preserves dev/ino on mem-events.1.jsonl.
		const preRotSt = fs.lstatSync(activePath, { bigint: true });
		const rotated = core.recordMemHit({
			repoRoot: root,
			commonDir,
			adapter: 'claude',
			kind: 'mem:use',
			mode: 'enforce',
			cardId: 'repo-009',
			maxBytes: 200,
			key,
		});
		assert.equal(rotated.ok, true);
		assert.equal(rotated.rotated, true);
		assert.equal(rotated.swappedOk, true);
		const postRotSt = fs.lstatSync(rotPath, { bigint: true });
		assert.equal(postRotSt.dev, preRotSt.dev);
		assert.equal(postRotSt.ino, preRotSt.ino);

		// Hardlinked mem-events.jsonl -> rejected non-blocking (hookFault: false).
		const hardLink = path.join(memDir, 'mem-events-hardlink.jsonl');
		fs.linkSync(activePath, hardLink);
		try {
			const hlRes = core.recordMemHit({
				repoRoot: root,
				commonDir,
				adapter: 'claude',
				kind: 'mem:check',
				key,
			});
			assert.equal(hlRes.ok, false);
			assert.equal(hlRes.hookFault, false);
			assert.ok(hlRes.reason === 'UNSAFE_FILE' || hlRes.reason === 'HARDLINK_REJECTED', `unexpected hardlink reason: ${hlRes.reason}`);
		} finally {
			fs.rmSync(hardLink, { force: true });
		}
	});
});

// why: guards rule:security-standards (U7: handleMemoryHook wires mem:abstain + mem:use with canonical sk; claude.mjs forwards turnId/role/tool_name, <=150 LOC, ASCII+LF, exitCode=2 on kill tamper)
test('U7 handleMemoryHook wires mem:abstain and mem:use and claude.mjs forwards turnId, role, and tool_name within <=150 LOC', async () => {
	const core = await import(pathToFileURL(CORE_PATH).href);
	assert.equal(typeof core.recordMemHit, 'function', 'recordMemHit must be exported');
	const contracts = await import(pathToFileURL(path.resolve('user/kit-tools/contracts.mjs')).href);
	const kill = await import(pathToFileURL(path.resolve('user/kit-tools/memory-kill.mjs')).href);
	const claudePath = path.join(ADAPTERS_DIR, 'claude.mjs');
	const claude = await import(pathToFileURL(claudePath).href);

	// Verify claude.mjs LOC, pure ASCII + LF, and forwarding markers.
	const claudeSrc = fs.readFileSync(claudePath, 'utf8');
	assert.ok(claudeSrc.split('\n').length <= 150, 'claude.mjs must stay <= 150 LOC');
	assert.equal(claudeSrc.includes('\r'), false, 'claude.mjs must use LF only');
	assert.match(claudeSrc, /^[\x09\x0a\x20-\x7e]*$/, 'claude.mjs must be pure ASCII');

	const { root, home, commonDir } = makeRepoWithOriginMain({ memoryPromptRoute: 'enforce' });
	const key = writeRedRunKey(contracts, root, home);
	const eventsFile = path.join(commonDir, 'kit-memory', core.MEM_EVENTS_FILE);
	const rawSession = 'claude-wire-sess-0042';
	const expectedCanonicalSk = contracts.deriveCanonicalSessionKey('claude', rawSession);

	withEnv({ KIT_CLAUDE_HOME: home, CLAUDE_CODE_SESSION_ID: rawSession }, () => {
		// 1. Abstain prompt writes mem:abstain with canonical sk + forwarded turnId/role.
		const absRes = claude.runClaudeMemoryHook({
			hook_event_name: 'UserPromptSubmit',
			cwd: root,
			session_id: rawSession,
			turn_id: 'turn-abs-1',
			role: 'lead',
			prompt: 'What is the weather in Portland tomorrow afternoon?',
		}, { claudeHome: home });
		assert.equal(absRes.bytes, 0);
		assert.equal(absRes.output, null);
		assert.equal(absRes.turnId, 'turn-abs-1');
		assert.equal(absRes.role, 'lead');

		// 2. Enforce delivery via PreToolUse forwards turnId, role, tool_name and emits mem:use.
		const useRes = claude.runClaudeMemoryHook({
			hook_event_name: 'PreToolUse',
			cwd: root,
			session_id: rawSession,
			turnId: 'turn-use-2',
			role: 'builder',
			tool_name: 'Edit',
			tool_input: { file_path: 'user/kit-tools/memory-hook-core.mjs' },
		}, { claudeHome: home });
		assert.ok(useRes.bytes > 0);
		assert.equal(useRes.toolName, 'Edit');
		assert.equal(useRes.turnId, 'turn-use-2');
		assert.equal(useRes.role, 'builder');
		assert.equal(useRes.output.hookSpecificOutput.hookEventName, 'PreToolUse');
		assert.match(useRes.output.hookSpecificOutput.additionalContext, /repo-009/);

		const rows = fs.readFileSync(eventsFile, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
		assert.equal(rows.length, 2);
		assert.equal(rows[0].kind, 'mem:abstain');
		assert.equal(rows[0].sk, expectedCanonicalSk);
		assert.equal(rows[0].verified, true);
		assert.equal(rows[0].turnId, 'turn-abs-1');
		assert.equal(rows[0].role, 'lead');
		assert.equal(contracts.verifyMemoryOutcomeRow(rows[0], key).ok, true);

		assert.equal(rows[1].kind, 'mem:use');
		assert.equal(rows[1].sk, expectedCanonicalSk);
		assert.notEqual(rows[1].sk, useRes.sessionKey, 'mem:use sk must be canonical, not worktree sessionKey');
		assert.equal(rows[1].verified, true);
		assert.equal(rows[1].cardId, 'repo-009');
		assert.equal(rows[1].layer, 'L2');
		assert.equal(rows[1].stage, 'pre_edit');
		assert.equal(rows[1].turnId, 'turn-use-2');
		assert.equal(rows[1].role, 'builder');
		assert.equal(contracts.verifyMemoryOutcomeRow(rows[1], key).ok, true);

		// 3. Kill tamper exits 2 through claude.mjs CLI entrypoint.
		kill.writeKillState({ repoRoot: root, claudeHome: home, mode: 'hard', reason: 'cli-tamper-test', key });
		fs.unlinkSync(kill.resolveKillPath({ repoRoot: root, claudeHome: home }));
		const cli = spawnSync(process.execPath, [claudePath], {
			input: JSON.stringify({ hook_event_name: 'UserPromptSubmit', cwd: root, session_id: rawSession, prompt: 'Check vendor-neutral-memory rules' }),
			encoding: 'utf8',
			env: { ...process.env, KIT_CLAUDE_HOME: home },
			windowsHide: true,
		});
		assert.equal(cli.status, 2, `claude.mjs CLI must exit 2 on kill tamper, got ${cli.status}: ${cli.stderr}`);
	});
});

// why: guards rule:security-standards - PreCompact Rotation Seal seam, Trap 3 static imports, SHA-256/HMAC drift detection, <=512B bound, and kill-first safety
test('U5 v2.7.3 PreCompact Rotation Seal seam persists <=512B scrubbed seal, detects drift, honors shadow/kill, and keeps Trap 3 static imports', async () => {
	const core = await import(pathToFileURL(CORE_PATH).href);
	const contracts = await import(pathToFileURL(path.resolve('user/kit-tools/contracts.mjs')).href);
	const kill = await import(pathToFileURL(path.resolve('user/kit-tools/memory-kill.mjs')).href);

	// Trap 3: static imports for memory-core, memory-episodes, and memory-kill stay intact (no lazy import()).
	const coreSrc = fs.readFileSync(CORE_PATH, 'utf8');
	assert.match(coreSrc, /^import\s+\{[^}]+\}\s+from\s+'\.\/memory-core\.mjs';/m);
	assert.match(coreSrc, /^import\s+\{[^}]+\}\s+from\s+'\.\/memory-episodes\.mjs';/m);
	assert.match(coreSrc, /^import\s+\{[^}]+\}\s+from\s+'\.\/memory-kill\.mjs';/m);
	assert.doesNotMatch(coreSrc, /\bimport\(\s*['"]\.\/memory-(?:core|episodes|kill)\.mjs['"]\s*\)/);

	assert.ok(core.STAGE_MAP && typeof core.STAGE_MAP === 'object', 'STAGE_MAP must be exported');
	assert.equal(typeof core.verifyRotationSeal, 'function', 'verifyRotationSeal must be exported');
	assert.equal(typeof core.rotationSealFileName, 'function', 'rotationSealFileName must be exported');
	assert.equal(core.STAGE_MAP.PreCompact, 'pre_compact');
	assert.equal(core.STAGE_MAP.pre_compact, 'pre_compact');
	assert.equal(core.STAGE_MAP.PostToolUse, 'post_edit');
	assert.equal(core.STAGE_MAP.post_edit, 'post_edit');
	assert.equal(core.STAGE_MAP.PreInvocation, 'prompt');
	assert.equal(core.ROTATION_SEAL_MAX_BYTES, 512);

	// Shadow mode computes seal without writing rotation-seal.json.
	const shadowRepo = makeRepoWithOriginMain({ memoryPromptRoute: 'shadow' });
	writeRedRunKey(contracts, shadowRepo.root, shadowRepo.home);
	withEnv({ KIT_CLAUDE_HOME: shadowRepo.home }, () => {
		const res = core.handleMemoryHook(
			{
				hook_event_name: 'PreCompact',
				cwd: shadowRepo.root,
				conversation_id: 'conv-seal-shadow-01',
				rev: 7,
				trayBookmark: 12,
				flushedOwnerRules: ['DO: keep concise'],
			},
			{ provider: 'claude', claudeHome: shadowRepo.home },
		);
		assert.equal(res.stage, 'pre_compact');
		assert.equal(res.mode, 'shadow');
		assert.equal(res.bytes, 0);
		assert.equal(res.exitCode, 0);
		assert.equal(res.sealPersisted, false);
		assert.equal(res.seal.rev, 7);
		assert.equal(fs.existsSync(path.join(shadowRepo.commonDir, 'kit-memory', core.ROTATION_SEAL_FILE)), false);
	});

	// Enforce mode persists <=512B pure-ASCII scrubbed seal, verifies OK, and detects drift on tamper.
	const { root, home, commonDir } = makeRepoWithOriginMain({ memoryPromptRoute: 'enforce' });
	const key = writeRedRunKey(contracts, root, home);
	const memDir = path.join(commonDir, 'kit-memory');
	fs.mkdirSync(memDir, { recursive: true });
	fs.writeFileSync(path.join(memDir, 'scrub.local.json'), JSON.stringify({ words: ['SECRET_ANCHOR_WORD'] }));

	withEnv({ KIT_CLAUDE_HOME: home }, () => {
		const sealRes = core.handleMemoryHook(
			{
				hook_event_name: 'PreCompact',
				cwd: root,
				conversation_id: 'conv-seal-enf-01',
				turnCount: 5,
				rev: 42,
				trayBookmark: 56,
				flushedOwnerRules: ['DO: rule 1', 'DO: rule 2'],
				openBugAnchors: [
					`auth.mjs:401 ${'ghp'}_${'1234567890'.repeat(3)}123456`,
					`SECRET_ANCHOR_WORD ${['C:', 'Users', 'alice', 'repo'].join('\\')}`,
				],
				activeReceipts: ['repo-009:helped', 'extra-receipt-that-is-trimmed-if-needed-0123456789'],
			},
			{ provider: 'claude', claudeHome: home },
		);
		assert.equal(sealRes.stage, 'pre_compact');
		assert.equal(sealRes.mode, 'enforce');
		assert.equal(sealRes.bytes, 0);
		assert.equal(sealRes.exitCode, 0);
		assert.equal(sealRes.ch1, 'mem:seal');
		assert.equal(sealRes.badge, '[mem:seal OK rev=42]');
		assert.equal(sealRes.sealPersisted, true);
		assert.ok(sealRes.sealBytes <= core.ROTATION_SEAL_MAX_BYTES, `seal ${sealRes.sealBytes} B > 512 B`);

		const sealPath = sealRes.sealPath;
		assert.ok(sealPath && sealPath.endsWith(core.rotationSealFileName(sealRes.sessionKey)), 'seal must be scoped per session key');
		assert.equal(fs.existsSync(sealPath), true);
		const diskRaw = fs.readFileSync(sealPath, 'utf8').trim();
		assert.match(diskRaw, /^[\x20-\x7e]*$/, 'rotation-seal.json must be pure ASCII');
		assert.ok(Buffer.byteLength(diskRaw, 'utf8') <= core.ROTATION_SEAL_MAX_BYTES);
		for (const leak of ['ghp_', 'alice', 'SECRET_ANCHOR_WORD']) {
			assert.equal(diskRaw.includes(leak), false, `seal must scrub ${leak}`);
		}
		const diskSeal = JSON.parse(diskRaw);
		const okCheck = core.verifyRotationSeal(diskSeal, { key, expectedSessionKey: sealRes.sessionKey });
		assert.equal(okCheck.ok, true);
		assert.equal(okCheck.drift, false);
		assert.equal(okCheck.badge, '[mem:seal OK rev=42]');

		// Tamper with flushedCount -> DRIFT caught.
		const drifted = core.verifyRotationSeal({ ...diskSeal, flushedCount: 0 }, { key, expectedSessionKey: sealRes.sessionKey });
		assert.equal(drifted.ok, false);
		assert.equal(drifted.drift, true);
		assert.equal(drifted.reason, 'checksum_mismatch');
		assert.equal(drifted.badge, '[mem:seal DRIFT rev=42]');

		// Wrong signing key and wrong sessionKey -> DRIFT caught.
		const badKey = core.verifyRotationSeal(diskSeal, { key: crypto.randomBytes(32), expectedSessionKey: sealRes.sessionKey });
		assert.equal(badKey.ok, false);
		assert.equal(badKey.reason, 'bad_hmac');
		const badSess = core.verifyRotationSeal(diskSeal, { key, expectedSessionKey: '0000000000000000' });
		assert.equal(badSess.ok, false);
		assert.equal(badSess.reason, 'session_mismatch');

		// Kill switch still runs first on PreCompact.
		kill.writeKillState({ repoRoot: root, claudeHome: home, mode: 'soft', reason: 'seal-kill', key });
		const killedRes = core.handleMemoryHook(
			{ hook_event_name: 'PreCompact', cwd: root, conversation_id: 'conv-seal-enf-01', rev: 43 },
			{ provider: 'claude', claudeHome: home },
		);
		assert.equal(killedRes.ch1, 'mem:off(kill)');
		assert.equal(killedRes.bytes, 0);
	});
});

// why: guards rule:security-standards - PostToolUse/post_edit vendor-neutral Action Tap seam, failure-anchor pinning, secret scrubbing, and conversation_id fallback
test('U5 v2.7.3 PostToolUse/post_edit Action Tap seam records scrubbed per-agent rows across vendor tools without blocking', async () => {
	const core = await import(pathToFileURL(CORE_PATH).href);
	const contracts = await import(pathToFileURL(path.resolve('user/kit-tools/contracts.mjs')).href);
	const { root, home, commonDir } = makeRepoWithOriginMain({ memoryPromptRoute: 'enforce' });
	const key = writeRedRunKey(contracts, root, home);
	const memDir = path.join(commonDir, 'kit-memory');
	fs.mkdirSync(memDir, { recursive: true });
	fs.writeFileSync(path.join(memDir, 'scrub.local.json'), JSON.stringify({ patterns: ['LOCAL_TAP_TOKEN'] }));

	withEnv({ KIT_CLAUDE_HOME: home }, () => {
		// conversation_id fallback produces identical sessionKey as session_id.
		const expectedSk = core.computeSessionKey('claude', 'conv-tap-001', root);
		const cmdFail = core.handleMemoryHook(
			{
				hook_event_name: 'PostToolUse',
				cwd: root,
				conversation_id: 'conv-tap-001',
				turnCount: 2,
				tool_name: 'powershell',
				tool_input: { command: `node --test auth.test.mjs --tok ${'ghp'}_${'1234567890'.repeat(3)}123456 LOCAL_TAP_TOKEN` },
				exitCode: 1,
				error: `AssertionError at ${['C:', 'Users', 'alice', 'repo', 'src', 'auth.mjs'].join('\\')}:42`,
			},
			{ provider: 'claude', claudeHome: home },
		);
		assert.equal(cmdFail.stage, 'post_edit');
		assert.equal(cmdFail.sessionKey, expectedSk);
		assert.equal(cmdFail.bytes, 0);
		assert.equal(cmdFail.exitCode, 0);
		assert.equal(cmdFail.ch1, 'mem:tap');
		assert.equal(cmdFail.tapped, true);
		assert.equal(cmdFail.actionTap.cat, 'cmd');
		assert.equal(cmdFail.actionTap.failed, true);
		assert.equal(cmdFail.actionTap.pinned, true);

		// Vendor-neutral edit tool (Codex apply_patch), read tool, and unknown tool (100% visibility).
		const editTap = core.handleMemoryHook(
			{
				event: 'post_edit',
				cwd: root,
				conversation_id: 'conv-tap-001',
				tool_name: 'apply_patch',
				tool_input: { file_path: 'src/auth.mjs' },
				exitCode: 0,
			},
			{ provider: 'claude', claudeHome: home },
		);
		assert.equal(editTap.tapped, true);
		assert.equal(editTap.actionTap.cat, 'edit');
		assert.equal(editTap.actionTap.pinned, false);
		assert.deepEqual(editTap.actionTap.files, ['src/auth.mjs']);

		const otherTap = core.handleMemoryHook(
			{
				event: 'postTool',
				cwd: root,
				conversation_id: 'conv-tap-001',
				tool_name: 'custom_vendor_tool',
				exitCode: 0,
			},
			{ provider: 'claude', claudeHome: home },
		);
		assert.equal(otherTap.tapped, true);
		assert.equal(otherTap.actionTap.cat, 'other');

		const actionPath = path.join(memDir, core.ACTION_TAP_DIR, `agent-${expectedSk}.jsonl`);
		assert.equal(fs.existsSync(actionPath), true);
		const rawText = fs.readFileSync(actionPath, 'utf8');
		for (const leak of ['ghp_', 'alice', 'LOCAL_TAP_TOKEN']) {
			assert.equal(rawText.includes(leak), false, `action tap file must not leak ${leak}`);
		}
		const lines = rawText.trim().split('\n');
		assert.equal(lines.length, 3);
		for (const line of lines) {
			assert.match(line, /^[\x20-\x7e]*$/);
			assert.ok(Buffer.byteLength(line, 'utf8') <= core.ACTION_TAP_MAX_BYTES);
			const row = JSON.parse(line);
			assert.equal(contracts.verifyMemoryRow(row, key), true);
		}

		// recordMemHit accepts conversation_id fallback when shell env is absent.
		const hitRes = core.recordMemHit({
			repoRoot: root,
			commonDir,
			claudeHome: home,
			adapter: 'claude',
			conversation_id: 'conv-tap-001',
			kind: 'mem:check',
			mode: 'enforce',
			key,
		});
		assert.equal(hitRes.ok, true);
		assert.equal(hitRes.row.sk, contracts.deriveCanonicalSessionKey('claude', 'conv-tap-001'));
	});
});

// why: guards rule:security-standards - PreInvocation workspace-signal peek seam (git-dirty + kit-unit-files.txt + explicit signals, zero false positives)
test('U5 v2.7.3 PreInvocation workspace-signal peek wakes path-scoped cards on vague prompts with zero false positives', async () => {
	const core = await import(pathToFileURL(CORE_PATH).href);
	const contracts = await import(pathToFileURL(path.resolve('user/kit-tools/contracts.mjs')).href);
	const { root, home, commonDir } = makeRepoWithOriginMain({ memoryPromptRoute: 'enforce' });
	writeRedRunKey(contracts, root, home);

	withEnv({ KIT_CLAUDE_HOME: home }, () => {
		// 1. Clean repo + vague prompt abstains (0 B).
		const cleanRes = core.handleMemoryHook(
			{
				hookEventName: 'PreInvocation',
				cwd: root,
				conversation_id: 'conv-peek-01',
				prompt: 'Finish ticket #42 cleanly right now',
			},
			{ provider: 'agy', claudeHome: home },
		);
		assert.equal(cleanRes.stage, 'prompt');
		assert.equal(cleanRes.bytes, 0);
		assert.deepEqual(cleanRes.workspaceSignals, []);

		// 2. Unrelated git-dirty backend file on vague prompt still abstains (0 false positives).
		fs.mkdirSync(path.join(root, 'src'), { recursive: true });
		fs.writeFileSync(path.join(root, 'src', 'unrelated-backend.mjs'), 'export const x = 1;\n');
		const fpRes = core.handleMemoryHook(
			{
				hookEventName: 'PreInvocation',
				cwd: root,
				conversation_id: 'conv-peek-01',
				prompt: 'Finish ticket #42 cleanly right now',
			},
			{ provider: 'agy', claudeHome: home },
		);
		assert.equal(fpRes.bytes, 0, 'unrelated dirty file must not trigger false positive');
		assert.deepEqual(fpRes.workspaceSignals, ['src/unrelated-backend.mjs']);

		// 3. Target file dirty in git wakes repo-009 on the exact same vague prompt.
		fs.mkdirSync(path.join(root, 'user', 'kit-tools'), { recursive: true });
		fs.writeFileSync(path.join(root, 'user', 'kit-tools', 'memory-hook-core.mjs'), '// dirty\n');
		const dirtyRes = core.handleMemoryHook(
			{
				hookEventName: 'PreInvocation',
				cwd: root,
				conversation_id: 'conv-peek-01',
				prompt: 'Finish ticket #42 cleanly right now',
			},
			{ provider: 'agy', claudeHome: home },
		);
		assert.ok(dirtyRes.bytes > 0, 'PreInvocation workspace peek must wake repo-009 for dirty target file');
		assert.match(dirtyRes.text, /repo-009/);
		assert.equal(dirtyRes.workspaceSignals.includes('user/kit-tools/memory-hook-core.mjs'), true);

		// 4. peekWorkspaceSignals reads kit-unit-files.txt and rejects traversal/absolute paths.
		fs.writeFileSync(
			path.join(commonDir, 'kit-unit-files.txt'),
			'# comment\nedit: user/kit-tools/memory-adapters/agy.mjs\n../escape.txt\n/etc/passwd\n',
		);
		const peeked = core.peekWorkspaceSignals(root, {
			commonDir,
			gitPeek: false,
			workspaceSignals: ['../bad.mjs', 'C:\\Windows\\evil.mjs', 'user/kit-tools/memory-hook-core.mjs'],
		});
		assert.deepEqual(peeked, [
			'user/kit-tools/memory-hook-core.mjs',
			'user/kit-tools/memory-adapters/agy.mjs',
		]);
	});
});

// why: guards rule:security-standards - cold-import check of memory-hook-core.mjs with zero curator or downstream daemon imports
test('memory-hook-core cold-imports cleanly with zero curator imports and exports Turn-0 badge and feed helpers', async () => {
	const coreUrl = pathToFileURL(CORE_PATH).href;
	const coreSrc = fs.readFileSync(CORE_PATH, 'utf8');
	assert.doesNotMatch(coreSrc, /memory-curator\.mjs/, 'memory-hook-core.mjs must have zero dependency on memory-curator.mjs');
	assert.match(coreSrc, /^[\x09\x0a\x20-\x7e]*$/, 'memory-hook-core.mjs must stay pure ASCII LF-only');

	const probe = spawnSync(
		process.execPath,
		[
			'-e',
			`import(${JSON.stringify(coreUrl)}).then((m) => { const keys = ['TURN0_BADGE_MAX_BYTES','formatTurn0Badge','formatTurn0BadgeStrip','readMemoryFeedBadges','readDaemonStatusFeed','readMemoryFeeds','flushRotationSeal','verifyPersistedRotationSeal','verifyRotationSeal']; console.log(JSON.stringify({ ok: keys.every((k) => m[k] !== undefined), maxBytes: m.TURN0_BADGE_MAX_BYTES })); })`,
		],
		{ encoding: 'utf8', windowsHide: true },
	);
	assert.equal(probe.status, 0, `cold import failed: ${probe.stderr}`);
	const parsed = JSON.parse(probe.stdout.trim());
	assert.equal(parsed.ok, true);
	assert.equal(parsed.maxBytes, 120);
});

// why: guards rule:security-standards - Turn-0 badge formatter and strip stay pure ASCII and strictly <= 120 bytes UTF-8
test('formatTurn0Badge and formatTurn0BadgeStrip enforce pure ASCII and <= 120 bytes UTF-8 per turn', async () => {
	const core = await import(pathToFileURL(CORE_PATH).href);
	assert.equal(core.TURN0_BADGE_MAX_BYTES, 120);

	assert.equal(core.formatTurn0Badge('[mem:seal OK rev=4]'), '[mem:seal OK rev=4]');
	assert.equal(core.formatTurn0Badge('mem:daemon ok'), '[mem:daemon ok]');
	assert.equal(core.formatTurn0Badge({ kind: 'mem:sync', status: 'ok', rev: 3 }), '[mem:sync ok rev=3]');
	assert.equal(core.formatTurn0Badge({ badge: '[mem:hit\u200B +2\n\r\u2603]' }), '[mem:hit +2]');
	assert.equal(core.formatTurn0Badge(''), '');
	assert.equal(core.formatTurn0Badge(null), '');

	const overlong = core.formatTurn0Badge(`mem:huge ${'x'.repeat(200)}`);
	assert.ok(Buffer.byteLength(overlong, 'utf8') <= 120, `single badge exceeded 120 B: ${Buffer.byteLength(overlong, 'utf8')}`);
	assert.match(overlong, /^\[[\x20-\x7e]+\]$/);

	const many = Array.from({ length: 12 }, (_, i) => `[mem:item-${i} rev=${i}]`);
	const strip = core.formatTurn0BadgeStrip(many, { maxBytes: 500 });
	assert.ok(strip.length > 0);
	assert.ok(Buffer.byteLength(strip, 'utf8') <= core.TURN0_BADGE_MAX_BYTES, `strip exceeded 120 B: ${Buffer.byteLength(strip, 'utf8')}`);
	assert.match(strip, /^[\x20-\x7e]*$/);

	const deduped = core.formatTurn0BadgeStrip(['[mem:a]', 'mem:a', '[mem:b]']);
	assert.equal(deduped, '[mem:a] [mem:b]');
});

// why: guards rule:security-standards - locked disk/IPC feed reader enforces no-symlink, size caps, v:1 schema, and HMAC fail-closed
test('locked disk/IPC feed reader handles absent files as clean no-op, accepts signed v:1 rows, and fails closed on tamper, oversize, schema, or symlink', async () => {
	const core = await import(pathToFileURL(CORE_PATH).href);
	assert.equal(typeof core.readMemoryFeedBadges, 'function', 'memory-hook-core.mjs must export readMemoryFeedBadges');
	assert.equal(typeof core.readDaemonStatusFeed, 'function', 'memory-hook-core.mjs must export readDaemonStatusFeed');
	assert.equal(typeof core.readMemoryFeeds, 'function', 'memory-hook-core.mjs must export readMemoryFeeds');
	const contracts = await import(pathToFileURL(path.resolve('user/kit-tools/contracts.mjs')).href);

	const { root, home, commonDir } = makeRepoWithOriginMain({ memoryPromptRoute: 'enforce' });
	const key = writeRedRunKey(contracts, root, home);
	const memDir = path.join(commonDir, 'kit-memory');
	const badgesPath = path.join(memDir, core.MEM_BADGES_FEED_FILE);
	const daemonPath = path.join(memDir, core.MEM_DAEMON_STATUS_FILE);

	// 1. Absent feed files -> clean no-op (0 badges, fault: false).
	const absentBadges = core.readMemoryFeedBadges({ commonDir, repoRoot: root, claudeHome: home });
	assert.equal(absentBadges.ok, true);
	assert.equal(absentBadges.fault, false);
	assert.equal(absentBadges.present, false);
	assert.deepEqual(absentBadges.badges, []);
	assert.equal(absentBadges.badgeStrip, '');

	const absentDaemon = core.readDaemonStatusFeed({ commonDir, repoRoot: root, claudeHome: home });
	assert.equal(absentDaemon.ok, true);
	assert.equal(absentDaemon.fault, false);
	assert.equal(absentDaemon.present, false);
	assert.equal(absentDaemon.status, null);

	const absentCombined = core.readMemoryFeeds({ commonDir, repoRoot: root, claudeHome: home });
	assert.equal(absentCombined.ok, true);
	assert.equal(absentCombined.fault, false);
	assert.deepEqual(absentCombined.badges, []);
	assert.equal(absentCombined.badgeStrip, '');

	// 2. Valid HMAC-signed v:1 feed rows (badges + daemon status) with required purpose fields.
	fs.mkdirSync(memDir, { recursive: true });
	const row1 = contracts.signMemoryRow({ v: 1, p: core.MEM_BADGE_PURPOSE, badge: '[mem:feed +2]', at: new Date().toISOString() }, key);
	const row2 = contracts.signMemoryRow({ v: 1, p: core.MEM_BADGE_PURPOSE, kind: 'mem:l5', label: 'warm', at: new Date().toISOString() }, key);
	const expiredRow = contracts.signMemoryRow({ v: 1, p: core.MEM_BADGE_PURPOSE, badge: '[mem:expired]', expiresAt: '2020-01-01T00:00:00.000Z' }, key);
	fs.writeFileSync(badgesPath, `${[row1, row2, expiredRow].map((r) => JSON.stringify(r)).join('\n')}\n`);
	const daemonDoc = contracts.signMemoryRow({ v: 1, p: core.MEM_DAEMON_STATUS_PURPOSE, state: 'ok', at: new Date().toISOString() }, key);
	fs.writeFileSync(daemonPath, `${JSON.stringify(daemonDoc)}\n`);

	const validCombined = core.readMemoryFeeds({ commonDir, repoRoot: root, claudeHome: home });
	assert.equal(validCombined.ok, true);
	assert.equal(validCombined.fault, false);
	assert.equal(validCombined.present, true);
	assert.deepEqual(validCombined.badges, ['[mem:feed +2]', '[mem:l5 warm]', '[mem:daemon ok]']);
	assert.equal(validCombined.badgeStrip, '[mem:feed +2] [mem:l5 warm] [mem:daemon ok]');
	assert.ok(Buffer.byteLength(validCombined.badgeStrip, 'utf8') <= core.TURN0_BADGE_MAX_BYTES);
	assert.equal(validCombined.daemonStatus.state, 'ok');

	// Hook integration surfaces valid badges without breaking card delivery.
	withEnv({ KIT_CLAUDE_HOME: home }, () => {
		const hookRes = core.handleMemoryHook(
			{ hook_event_name: 'UserPromptSubmit', cwd: root, session_id: 'sess-feed-ok-01', prompt: 'Explain vendor-neutral-memory hook safety' },
			{ provider: 'claude', claudeHome: home },
		);
		assert.equal(hookRes.fault, false);
		assert.ok(hookRes.bytes > 0);
		assert.equal(hookRes.turn0BadgeStrip, '[mem:feed +2] [mem:l5 warm] [mem:daemon ok]');
	});

	// 3. Invalid schema (v !== 1) -> fail-closed mem:off(fault), 0 badges, fault: true.
	const badSchema = contracts.signMemoryRow({ v: 2, p: core.MEM_BADGE_PURPOSE, badge: '[mem:v2]' }, key);
	fs.writeFileSync(badgesPath, `${JSON.stringify(badSchema)}\n`);
	const schemaFail = core.readMemoryFeedBadges({ commonDir, repoRoot: root, claudeHome: home });
	assert.equal(schemaFail.ok, false);
	assert.equal(schemaFail.fault, true);
	assert.equal(schemaFail.ch1, 'mem:off(fault)');
	assert.deepEqual(schemaFail.badges, []);
	assert.equal(schemaFail.badgeStrip, '');

	// 4. Tampered HMAC -> fail-closed mem:off(fault), 0 badges, fault: true (and through handleMemoryHook).
	const tamperedRow = { ...row1, badge: '[mem:forged]' };
	fs.writeFileSync(badgesPath, `${JSON.stringify(tamperedRow)}\n`);
	const hmacFail = core.readMemoryFeedBadges({ commonDir, repoRoot: root, claudeHome: home });
	assert.equal(hmacFail.ok, false);
	assert.equal(hmacFail.fault, true);
	assert.equal(hmacFail.ch1, 'mem:off(fault)');
	assert.equal(hmacFail.reason, 'BAD_HMAC');
	assert.deepEqual(hmacFail.badges, []);

	withEnv({ KIT_CLAUDE_HOME: home }, () => {
		const hookFault = core.handleMemoryHook(
			{ hook_event_name: 'UserPromptSubmit', cwd: root, session_id: 'sess-feed-tamper-01', prompt: 'Explain vendor-neutral-memory hook safety' },
			{ provider: 'claude', claudeHome: home },
		);
		assert.equal(hookFault.ok, false);
		assert.equal(hookFault.fault, true);
		assert.equal(hookFault.exitCode, 0);
		assert.equal(hookFault.bytes, 0);
		assert.equal(hookFault.ch1, 'mem:off(fault)');
		assert.deepEqual(hookFault.turn0Badges, []);
		assert.equal(hookFault.turn0BadgeStrip, '');
	});

	// Tampered daemon status HMAC -> fail-closed.
	fs.writeFileSync(badgesPath, `${JSON.stringify(row1)}\n`);
	fs.writeFileSync(daemonPath, `${JSON.stringify({ ...daemonDoc, state: 'forged' })}\n`);
	const daemonTamper = core.readMemoryFeeds({ commonDir, repoRoot: root, claudeHome: home });
	assert.equal(daemonTamper.ok, false);
	assert.equal(daemonTamper.fault, true);
	assert.equal(daemonTamper.ch1, 'mem:off(fault)');
	assert.deepEqual(daemonTamper.badges, []);

	// 5. Oversize feed files (> 65536 B badges, > 8192 B daemon status) -> fail-closed.
	fs.writeFileSync(daemonPath, `${JSON.stringify(daemonDoc)}\n`);
	fs.writeFileSync(badgesPath, `${'a'.repeat(65537)}\n`);
	const bigBadges = core.readMemoryFeedBadges({ commonDir, repoRoot: root, claudeHome: home });
	assert.equal(bigBadges.ok, false);
	assert.equal(bigBadges.fault, true);
	assert.equal(bigBadges.ch1, 'mem:off(fault)');
	assert.equal(bigBadges.reason, 'FILE_OVERSIZE');
	assert.deepEqual(bigBadges.badges, []);

	fs.writeFileSync(badgesPath, `${JSON.stringify(row1)}\n`);
	fs.writeFileSync(daemonPath, `${'b'.repeat(8193)}\n`);
	const bigDaemon = core.readDaemonStatusFeed({ commonDir, repoRoot: root, claudeHome: home });
	assert.equal(bigDaemon.ok, false);
	assert.equal(bigDaemon.fault, true);
	assert.equal(bigDaemon.ch1, 'mem:off(fault)');
	assert.equal(bigDaemon.reason, 'FILE_OVERSIZE');
	assert.equal(bigDaemon.status, null);

	// 6. Symlink feed file / symlink ancestor -> fail-closed.
	const extDir = real(kitTemp.makeTemp('mem-feed-ext-'));
	const extBadgeFile = path.join(extDir, 'ext-badges.jsonl');
	fs.writeFileSync(extBadgeFile, `${JSON.stringify(row1)}\n`);
	fs.rmSync(badgesPath, { force: true });
	let fileSymlinkCreated = false;
	try {
		fs.symlinkSync(extBadgeFile, badgesPath, 'file');
		fileSymlinkCreated = true;
	} catch { /* Windows without developer mode falls through to junction check below */ }
	if (fileSymlinkCreated) {
		const symFileRes = core.readMemoryFeedBadges({ commonDir, repoRoot: root, claudeHome: home });
		assert.equal(symFileRes.ok, false);
		assert.equal(symFileRes.fault, true);
		assert.equal(symFileRes.ch1, 'mem:off(fault)');
		assert.equal(symFileRes.reason, 'SYMLINK_REJECTED');
		assert.deepEqual(symFileRes.badges, []);
		fs.rmSync(badgesPath, { force: true });
	}

	// Directory symlink/junction at <commonDir>/kit-memory catches ancestor links on all OSes including Windows.
	const symRepo = makeRepoWithOriginMain({ memoryPromptRoute: 'enforce' });
	const symKey = writeRedRunKey(contracts, symRepo.root, symRepo.home);
	const symExtDir = real(kitTemp.makeTemp('mem-feed-junc-'));
	const symRow = contracts.signMemoryRow({ v: 1, p: core.MEM_BADGE_PURPOSE, badge: '[mem:sneaky]' }, symKey);
	fs.writeFileSync(path.join(symExtDir, core.MEM_BADGES_FEED_FILE), `${JSON.stringify(symRow)}\n`);
	fs.symlinkSync(symExtDir, path.join(symRepo.commonDir, 'kit-memory'), process.platform === 'win32' ? 'junction' : 'dir');
	const juncRes = core.readMemoryFeeds({ commonDir: symRepo.commonDir, repoRoot: symRepo.root, claudeHome: symRepo.home });
	assert.equal(juncRes.ok, false);
	assert.equal(juncRes.fault, true);
	assert.equal(juncRes.ch1, 'mem:off(fault)');
	assert.equal(juncRes.reason, 'SYMLINK_REJECTED');
	assert.deepEqual(juncRes.badges, []);
});

// why: guards rule:security-standards - atomic PreCompact Rotation Seal Flush and Turn-1 prompt drift verification (OK and DRIFT)
test('PreCompact atomic Rotation Seal Flush verifies OK on Turn-1 prompt and surfaces DRIFT on tamper without breaking hook response', async () => {
	const core = await import(pathToFileURL(CORE_PATH).href);
	const contracts = await import(pathToFileURL(path.resolve('user/kit-tools/contracts.mjs')).href);

	const { root, home, commonDir } = makeRepoWithOriginMain({ memoryPromptRoute: 'enforce' });
	writeRedRunKey(contracts, root, home);

	withEnv({ KIT_CLAUDE_HOME: home }, () => {
		// 1. PreCompact atomically flushes per-session rotation seal file.
		const compactRes = core.handleMemoryHook(
			{
				hook_event_name: 'PreCompact',
				cwd: root,
				conversation_id: 'conv-turn1-seal-01',
				turnCount: 4,
				rev: 19,
				trayBookmark: 8,
				flushedOwnerRules: ['DO: keep concise'],
			},
			{ provider: 'claude', claudeHome: home },
		);
		assert.equal(compactRes.stage, 'pre_compact');
		assert.equal(compactRes.sealPersisted, true);
		assert.equal(compactRes.sealStatus, 'OK');
		assert.equal(compactRes.badge, '[mem:seal OK rev=19]');
		const sealPath = compactRes.sealPath;
		assert.ok(sealPath && sealPath.endsWith(core.rotationSealFileName(compactRes.sessionKey)));
		assert.equal(fs.existsSync(sealPath), true);

		// 2. Turn-1 prompt verifies the persisted seal OK, consumes it once, and keeps card delivery intact.
		const turn1Ok = core.handleMemoryHook(
			{
				hook_event_name: 'UserPromptSubmit',
				cwd: root,
				conversation_id: 'conv-turn1-seal-01',
				turnCount: 1,
				prompt: 'Explain vendor-neutral-memory hook safety',
			},
			{ provider: 'claude', claudeHome: home },
		);
		assert.equal(turn1Ok.ok, true);
		assert.equal(turn1Ok.fault, false);
		assert.equal(turn1Ok.exitCode, 0);
		assert.ok(turn1Ok.bytes > 0, 'Turn-1 prompt must preserve existing card delivery');
		assert.equal(turn1Ok.ch1, 'mem:1');
		assert.equal(turn1Ok.sealStatus, 'OK');
		assert.equal(turn1Ok.sealCheck.ok, true);
		assert.equal(turn1Ok.sealCheck.drift, false);
		assert.equal(turn1Ok.sealCheck.rev, 19);
		assert.equal(turn1Ok.sealCheck.badge, '[mem:seal OK rev=19]');
		assert.match(turn1Ok.turn0BadgeStrip, /\[mem:seal OK rev=19\]/);
		assert.ok(Buffer.byteLength(turn1Ok.turn0BadgeStrip, 'utf8') <= core.TURN0_BADGE_MAX_BYTES);
		assert.equal(fs.existsSync(sealPath), false, 'Turn-1 prompt must consume per-session seal file');

		// Turn-2 prompt does not re-fire seal verification once consumed.
		const turn2NoSeal = core.handleMemoryHook(
			{
				hook_event_name: 'UserPromptSubmit',
				cwd: root,
				conversation_id: 'conv-turn1-seal-01',
				turnCount: 2,
				prompt: 'Explain vendor-neutral-memory hook safety',
			},
			{ provider: 'claude', claudeHome: home },
		);
		assert.equal(turn2NoSeal.sealStatus, null);
		assert.equal(turn2NoSeal.sealCheck, null);

		// 3. Flush again and tamper persisted seal on disk -> Turn-1 prompt surfaces DRIFT cleanly without breaking response.
		const compactRes2 = core.handleMemoryHook(
			{
				hook_event_name: 'PreCompact',
				cwd: root,
				conversation_id: 'conv-turn1-seal-01',
				turnCount: 4,
				rev: 19,
				trayBookmark: 8,
				flushedOwnerRules: ['DO: keep concise'],
			},
			{ provider: 'claude', claudeHome: home },
		);
		const tampered = JSON.parse(fs.readFileSync(compactRes2.sealPath, 'utf8').trim());
		tampered.flushedCount = 999;
		fs.writeFileSync(compactRes2.sealPath, `${JSON.stringify(tampered)}\n`);

		const turn1Drift = core.handleMemoryHook(
			{
				hook_event_name: 'UserPromptSubmit',
				cwd: root,
				conversation_id: 'conv-turn1-seal-01',
				turnCount: 1,
				prompt: 'Explain vendor-neutral-memory hook safety',
			},
			{ provider: 'claude', claudeHome: home },
		);
		assert.equal(turn1Drift.ok, true);
		assert.equal(turn1Drift.exitCode, 0);
		assert.ok(turn1Drift.bytes > 0, 'Turn-1 drift must not break existing hook response');
		assert.equal(turn1Drift.sealStatus, 'DRIFT');
		assert.equal(turn1Drift.sealCheck.ok, false);
		assert.equal(turn1Drift.sealCheck.drift, true);
		assert.equal(turn1Drift.sealCheck.badge, '[mem:seal DRIFT rev=19]');
		assert.match(turn1Drift.turn0BadgeStrip, /\[mem:seal DRIFT rev=19\]/);
		assert.equal(fs.existsSync(compactRes2.sealPath), false, 'consumed after Turn-1 DRIFT verification');

		// 4. Direct helper check: sibling session sees absent (no false DRIFT), while planted wrong-sk file reports DRIFT.
		const siblingClean = core.verifyPersistedRotationSeal({
			commonDir,
			repoRoot: root,
			claudeHome: home,
			expectedSessionKey: '0000000000000000',
		});
		assert.equal(siblingClean.present, false);
		assert.equal(siblingClean.drift, false);

		const plantedPath = path.join(commonDir, 'kit-memory', core.rotationSealFileName('0000000000000000'));
		fs.writeFileSync(plantedPath, `${JSON.stringify(compactRes.seal)}\n`);
		const mismatch = core.verifyPersistedRotationSeal({
			commonDir,
			repoRoot: root,
			claudeHome: home,
			expectedSessionKey: '0000000000000000',
		});
		assert.equal(mismatch.present, true);
		assert.equal(mismatch.status, 'DRIFT');
		assert.equal(mismatch.drift, true);
		assert.equal(mismatch.reason, 'session_mismatch');
	});
});

// why: catches sibling sessions colliding on a shared rotation seal file or Turn-1 seal verification firing on subsequent turns
test('per-session rotation seals isolate sibling sessions on the same commonDir and fire once on Turn-1', async () => {
	const core = await import(pathToFileURL(CORE_PATH).href);
	const contracts = await import(pathToFileURL(path.resolve('user/kit-tools/contracts.mjs')).href);
	const { root, home } = makeRepoWithOriginMain({ memoryPromptRoute: 'enforce' });
	writeRedRunKey(contracts, root, home);

	withEnv({ KIT_CLAUDE_HOME: home }, () => {
		// Session A compacts and writes its own scoped seal file.
		const compactA = core.handleMemoryHook(
			{ hook_event_name: 'PreCompact', cwd: root, conversation_id: 'conv-sibling-A', rev: 21, trayBookmark: 2 },
			{ provider: 'claude', claudeHome: home },
		);
		assert.equal(compactA.sealPersisted, true);
		assert.equal(fs.existsSync(compactA.sealPath), true);

		// Session B on the same commonDir prompts without compacting: must NEVER hit false session_mismatch DRIFT.
		const promptB = core.handleMemoryHook(
			{ hook_event_name: 'UserPromptSubmit', cwd: root, conversation_id: 'conv-sibling-B', turnCount: 1, prompt: 'Explain vendor-neutral-memory hook safety' },
			{ provider: 'claude', claudeHome: home },
		);
		assert.equal(promptB.sealStatus, null);
		assert.equal(promptB.sealCheck, null);
		assert.equal(fs.existsSync(compactA.sealPath), true, 'Session B must not consume Session A seal');

		// Session A Turn-1 prompt verifies OK once and consumes its seal file.
		const promptA1 = core.handleMemoryHook(
			{ hook_event_name: 'UserPromptSubmit', cwd: root, conversation_id: 'conv-sibling-A', turnCount: 1, prompt: 'Explain vendor-neutral-memory hook safety' },
			{ provider: 'claude', claudeHome: home },
		);
		assert.equal(promptA1.sealStatus, 'OK');
		assert.equal(promptA1.sealCheck.rev, 21);
		assert.equal(fs.existsSync(compactA.sealPath), false, 'Session A seal must be consumed after Turn-1');

		// Session A Turn-2 prompt sees no seal (fires once only).
		const promptA2 = core.handleMemoryHook(
			{ hook_event_name: 'UserPromptSubmit', cwd: root, conversation_id: 'conv-sibling-A', turnCount: 2, prompt: 'Explain vendor-neutral-memory hook safety' },
			{ provider: 'claude', claudeHome: home },
		);
		assert.equal(promptA2.sealStatus, null);
		assert.equal(promptA2.sealCheck, null);
	});
});

// why: catches cross-purpose HMAC replay where a rotation seal or unlabelled signed row is accepted into badge or daemon feeds
test('feed readers enforce purpose fields before HMAC verification and reject cross-purpose replay fail-closed', async () => {
	const core = await import(pathToFileURL(CORE_PATH).href);
	assert.equal(typeof core.readMemoryFeedBadges, 'function', 'memory-hook-core.mjs must export readMemoryFeedBadges');
	assert.equal(typeof core.readDaemonStatusFeed, 'function', 'memory-hook-core.mjs must export readDaemonStatusFeed');
	assert.equal(typeof core.MEM_BADGE_PURPOSE, 'string', 'memory-hook-core.mjs must export MEM_BADGE_PURPOSE');
	assert.equal(typeof core.MEM_BADGES_FEED_FILE, 'string', 'memory-hook-core.mjs must export MEM_BADGES_FEED_FILE');
	assert.equal(typeof core.MEM_DAEMON_STATUS_FILE, 'string', 'memory-hook-core.mjs must export MEM_DAEMON_STATUS_FILE');
	assert.equal(typeof core.flushRotationSeal, 'function', 'memory-hook-core.mjs must export flushRotationSeal');
	const contracts = await import(pathToFileURL(path.resolve('user/kit-tools/contracts.mjs')).href);
	const { root, home, commonDir } = makeRepoWithOriginMain({ memoryPromptRoute: 'enforce' });
	const key = writeRedRunKey(contracts, root, home);
	const memDir = path.join(commonDir, 'kit-memory');
	fs.mkdirSync(memDir, { recursive: true });
	const badgesPath = path.join(memDir, core.MEM_BADGES_FEED_FILE);
	const daemonPath = path.join(memDir, core.MEM_DAEMON_STATUS_FILE);

	// Replay a validly signed rotation seal (p: 'mem-seal') into mem-badges.jsonl -> fail closed BAD_PURPOSE.
	const sealFlush = core.flushRotationSeal({
		commonDir,
		provider: 'claude',
		sessionKey: '0123456789abcdef',
		turnCount: 1,
		input: { rev: 5 },
		key,
	});
	fs.writeFileSync(badgesPath, `${JSON.stringify(sealFlush.seal)}\n`);
	const replayBadge = core.readMemoryFeedBadges({ commonDir, repoRoot: root, claudeHome: home });
	assert.equal(replayBadge.ok, false);
	assert.equal(replayBadge.fault, true);
	assert.equal(replayBadge.reason, 'BAD_PURPOSE');
	assert.equal(replayBadge.ch1, 'mem:off(fault)');
	assert.deepEqual(replayBadge.badges, []);

	// Missing purpose field on a validly signed badge row -> fail closed BAD_PURPOSE.
	const noPurposeBadge = contracts.signMemoryRow({ v: 1, badge: '[mem:nop]' }, key);
	fs.writeFileSync(badgesPath, `${JSON.stringify(noPurposeBadge)}\n`);
	const missingPurposeBadge = core.readMemoryFeedBadges({ commonDir, repoRoot: root, claudeHome: home });
	assert.equal(missingPurposeBadge.ok, false);
	assert.equal(missingPurposeBadge.fault, true);
	assert.equal(missingPurposeBadge.reason, 'BAD_PURPOSE');

	// Wrong purpose (mem-badge) replayed into mem-daemon-status.json -> fail closed BAD_PURPOSE.
	const wrongDaemon = contracts.signMemoryRow({ v: 1, p: core.MEM_BADGE_PURPOSE, state: 'ok', badge: '[mem:fake]' }, key);
	fs.writeFileSync(daemonPath, `${JSON.stringify(wrongDaemon)}\n`);
	const replayDaemon = core.readDaemonStatusFeed({ commonDir, repoRoot: root, claudeHome: home });
	assert.equal(replayDaemon.ok, false);
	assert.equal(replayDaemon.fault, true);
	assert.equal(replayDaemon.reason, 'BAD_PURPOSE');
	assert.equal(replayDaemon.status, null);

	// Missing purpose on daemon status row -> fail closed BAD_PURPOSE even before HMAC verification.
	const noPurposeDaemon = { v: 1, state: 'ok', hmac: '0'.repeat(64) };
	fs.writeFileSync(daemonPath, `${JSON.stringify(noPurposeDaemon)}\n`);
	const missingPurposeDaemon = core.readDaemonStatusFeed({ commonDir, repoRoot: root, claudeHome: home });
	assert.equal(missingPurposeDaemon.ok, false);
	assert.equal(missingPurposeDaemon.fault, true);
	assert.equal(missingPurposeDaemon.reason, 'BAD_PURPOSE');
});
