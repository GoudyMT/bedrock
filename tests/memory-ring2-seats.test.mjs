// Ring 2 PreToolUse delivery, seat plumbing (S1..S3), agy-adapter cid normalization, and memory-base guard parity.
import { test } from './harness.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { spawnSync } from 'node:child_process';
import kitTemp from '../project/.claude/kit-temp.cjs';
import { isGuarded } from '../scripts/kit.mjs';
import { GUARD_MATRIX } from '../scripts/ci-install-check.mjs';

kitTemp.sessionRoot();
const require = createRequire(import.meta.url);
const agentModel = require('../user/kit-hooks/agent-model.cjs');
const agyAdapter = require('../user/kit-tools/agy-adapter.cjs');
const EDIT_FENCE = path.resolve('user/kit-hooks/edit-fence.cjs');
const GIT_ENV = {
	...process.env,
	GIT_AUTHOR_NAME: 'Tester',
	GIT_AUTHOR_EMAIL: 'tester@example.invalid',
	GIT_COMMITTER_NAME: 'Tester',
	GIT_COMMITTER_EMAIL: 'tester@example.invalid',
};

function git(cwd, args) {
	const r = spawnSync('git', ['-c', 'commit.gpgsign=false', ...args], { cwd, env: GIT_ENV, encoding: 'utf8' });
	assert.equal(r.status, 0, `git ${args.join(' ')} failed: ${r.stderr}`);
	return r.stdout.trim();
}

function makeMemoryRepo() {
	const dir = kitTemp.makeTemp('u5-mem-repo-');
	git(dir, ['init', '-q', '-b', 'main']);
	fs.mkdirSync(path.join(dir, 'docs', 'memory'), { recursive: true });
	const card = {
		id: 'trap-u5-ring2',
		kind: 'trap',
		class: 'ring2-check',
		files: ['src/auth.mjs'],
		cue: 'Always validate token expiry before granting session access.',
		sev: 5,
		trust: 1,
	};
	fs.writeFileSync(path.join(dir, 'docs', 'memory', 'cards.jsonl'), `${JSON.stringify(card)}\n`);
	fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
	fs.writeFileSync(path.join(dir, 'src', 'auth.mjs'), 'export const ok = true;\n');
	git(dir, ['add', '-A']);
	git(dir, ['commit', '-q', '-m', 'seed']);
	const baseSha = git(dir, ['rev-parse', 'HEAD']);
	return { dir, baseSha };
}

// why: catches Ring 2 PreToolUse delivery cap, miss silence, and kill-switch respect
test('agent-model deliverPreToolMemory delivers matching card within cap and stays silent on miss', () => {
	assert.equal(typeof agentModel.deliverPreToolMemory, 'function');
	const { dir, baseSha } = makeMemoryRepo();
	const home = kitTemp.makeTemp('u5-home-');
	const hit = agentModel.deliverPreToolMemory({ cwd: dir, baseSha, files: ['src/auth.mjs'], claudeHome: home });
	assert.ok(hit.bytes > 0 && hit.bytes <= 600, `expected 1..600 bytes, got ${hit.bytes}`);
	assert.match(hit.text, /trap-u5-ring2/);
	const miss = agentModel.deliverPreToolMemory({ cwd: dir, baseSha, files: ['src/unrelated.mjs'], claudeHome: home });
	assert.equal(miss.bytes, 0);
	assert.equal(miss.text, '');
});

// why: catches S1 seat tuple construction in agent-model (from:hook) and agy-adapter (from:launcher)
test('S1 buildHookSeatTuple and buildLauncherSeatTuple emit rank and disallow from:self', () => {
	assert.equal(typeof agentModel.buildHookSeatTuple, 'function');
	assert.equal(typeof agyAdapter.buildLauncherSeatTuple, 'function');
	const hookSeat = agentModel.buildHookSeatTuple({ provider: 'claudeAgent', model: 'claude-sonnet-5-5', reasoningOption: 'high', commitSha: 'a'.repeat(40) });
	assert.equal(hookSeat.from, 'hook');
	assert.ok(Number.isFinite(hookSeat.rank), 'hook seat must include numeric rank');
	assert.equal(hookSeat.model, 'claude-sonnet-5-5');
	const launcherSeat = agyAdapter.buildLauncherSeatTuple({ provider: 'antigravity', model: 'gemini-4-neon', reasoningOption: 'medium', commitSha: 'b'.repeat(40) });
	assert.equal(launcherSeat.from, 'launcher');
	assert.ok(Number.isFinite(launcherSeat.rank), 'launcher seat must include numeric rank');
	assert.notEqual(hookSeat.from, 'self');
	assert.notEqual(launcherSeat.from, 'self');
});

// why: guards rule:agent-role-table - catches S2 non-null model logging in warmLanePolicyCheck
test('S2 agent-model logs resolved model rather than null on warm-lane policy hold', () => {
	const dir = kitTemp.makeTemp('u5-s2-repo-');
	git(dir, ['init', '-q', '-b', 'main']);
	const cfg = kitTemp.makeTemp('u5-s2-cfg-');
	const hookDir = path.join(cfg, 'kit-hooks');
	fs.mkdirSync(hookDir, { recursive: true });
	fs.copyFileSync(path.resolve('user/kit-hooks/agent-model.cjs'), path.join(hookDir, 'agent-model.cjs'));
	if (fs.existsSync(path.resolve('user/kit-hooks/hook-shadow-core.cjs'))) fs.copyFileSync(path.resolve('user/kit-hooks/hook-shadow-core.cjs'), path.join(hookDir, 'hook-shadow-core.cjs'));
	fs.copyFileSync(path.resolve('user/kit-hooks/hold-mode.cjs'), path.join(hookDir, 'hold-mode.cjs'));
	fs.writeFileSync(path.join(hookDir, 'holds.json'), JSON.stringify({ holds: [
		{ id: 'agent-model', hook: 'agent-model.cjs', mode: 'log', tier: 'process' },
		{ id: 'warm-agents', hook: 'agent-model.cjs', mode: 'log', tier: 'process' },
		{ id: 'round-cap', hook: 'agent-model.cjs', mode: 'log', tier: 'high' },
		{ id: 'effort-policy', hook: 'agent-model.cjs', mode: 'log', tier: 'process' },
	] }));
	const r = spawnSync(process.execPath, ['-e', `
		const m = require(${JSON.stringify(path.join(hookDir, 'agent-model.cjs'))});
		m.check({ tool_name: 'Agent', cwd: ${JSON.stringify(dir)}, tool_input: { subagent_type: 'checker', model: 'claude-sonnet-5-5', prompt: 'Role: checker\\nWarm-continue: yes' } });
	`], { encoding: 'utf8', env: { ...process.env, KIT_CLAUDE_HOME: cfg, CLAUDE_CONFIG_DIR: cfg } });
	assert.equal(r.status, 0, r.stderr);
	const logPath = path.join(dir, '.git', 'kit-agent-model.log');
	assert.ok(fs.existsSync(logPath), 'kit-agent-model.log must be written');
	const rows = fs.readFileSync(logPath, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
	const warmRow = rows.find((row) => /checker zero-rollover ban/.test(String(row.why || '')));
	assert.ok(warmRow, 'warm-lane policy row must be logged');
	assert.equal(warmRow.model, 'claude-sonnet-5-5');
});

// why: catches agy-adapter cid normalization and ../ path traversal rejection
test('agy-adapter rejects conversationId with path traversal', () => {
	assert.equal(typeof agyAdapter.preToolUse, 'function');
	const res = agyAdapter.preToolUse({
		conversationId: '../../evil',
		cwd: process.cwd(),
		toolCall: { name: 'read_file', args: { Path: 'README.md' } },
	}, { claudeHome: kitTemp.makeTemp('u5-agy-home-') });
	assert.equal(res.decision, 'deny');
	assert.match(String(res.reason || ''), /traversal|conversationId/i);
});

// why: catches S3 fence against direct writes to kit-events.jsonl, kit-agent-model.log, and kit-memory/*.jsonl
test('S3 edit-fence and agy-adapter block writes to kit-events.jsonl, kit-agent-model.log, and kit-memory/*.jsonl', () => {
	assert.equal(typeof agyAdapter.preToolUse, 'function');
	const { dir } = makeMemoryRepo();
	for (const rel of ['.git/kit-events.jsonl', '.git/kit-agent-model.log', '.git/kit-memory/curated-cards.jsonl']) {
		const r = spawnSync(process.execPath, [EDIT_FENCE], {
			input: JSON.stringify({
				tool_name: 'Edit',
				cwd: dir,
				agent_id: 'sub-1',
				agent_type: 'builder',
				tool_input: { file_path: path.join(dir, rel) },
			}),
			encoding: 'utf8',
		});
		assert.equal(r.status, 2, `edit-fence must block ${rel}, got status ${r.status}`);
		const agyRes = agyAdapter.preToolUse({
			conversationId: 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee',
			cwd: dir,
			toolCall: { name: 'write_file', args: { Path: path.join(dir, rel), Content: '{}' } },
		}, { claudeHome: kitTemp.makeTemp('u5-agy-s3-') });
		assert.equal(agyRes.decision, 'deny', `agy-adapter must block ${rel}`);
	}
});

// why: catches P2 C1 protection of .claude/memory-base.jsonl in kit.mjs and ci-install-check.mjs
test('P2 C1 kit.mjs isGuarded and ci-install-check GUARD_MATRIX protect .claude/memory-base.jsonl', () => {
	assert.equal(isGuarded('.claude/memory-base.jsonl'), true);
	assert.ok(GUARD_MATRIX.some((g) => /memory-base\.jsonl/.test(JSON.stringify(g))), 'GUARD_MATRIX must include memory-base.jsonl');
});

// why: catches S3 shell fence against metacharacter boundary bypasses and F2 trust boundary on unmerged feature branches
test('S3 agy-adapter blocks shell metacharacter redirects and Ring 2 never reads unmerged branch HEAD', () => {
	assert.equal(typeof agyAdapter.preToolUse, 'function');
	const { dir } = makeMemoryRepo();
	const home = kitTemp.makeTemp('u5-r2-fix-');
	const bypassCmds = [
		'echo x > kit-events.jsonl; true',
		'(echo x > kit-events.jsonl)',
		'echo x>kit-events.jsonl',
		'echo x >> kit-memory/a.jsonl;ls',
		'echo x > kit-agent-model.log|cat',
		'mv a.tmp kit-events.jsonl;',
	];
	for (const cmd of bypassCmds) {
		const res = agyAdapter.preToolUse({
			conversationId: 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee',
			cwd: dir,
			toolCall: { name: 'run_command', args: { CommandLine: cmd } },
		}, { claudeHome: home, platform: 'linux' });
		assert.equal(res.decision, 'deny', `agy-adapter must block shell bypass: ${cmd}`);
	}
	// F2 trust boundary: commit a new card on a feature branch; deliverPreToolMemory without explicit baseSha must NOT read it.
	git(dir, ['checkout', '-q', '-b', 'feat/untrusted-card']);
	const branchCard = {
		id: 'trap-untrusted-branch',
		kind: 'trap',
		class: 'branch-only',
		files: ['src/branch.mjs'],
		cue: 'Untrusted card from PR branch must never be injected.',
		sev: 5,
		trust: 1,
	};
	fs.appendFileSync(path.join(dir, 'docs', 'memory', 'cards.jsonl'), `${JSON.stringify(branchCard)}\n`);
	fs.writeFileSync(path.join(dir, 'src', 'branch.mjs'), 'export const b = 1;\n');
	git(dir, ['add', '-A']);
	git(dir, ['commit', '-q', '-m', 'branch card']);
	const res = agentModel.deliverPreToolMemory({ cwd: dir, files: ['src/branch.mjs'], claudeHome: home });
	assert.equal(res.bytes, 0, 'Ring 2 must not inject cards committed only on feature branch');
});
