// Ring 1 CLI memory delivery, fast unit-check, and launcher seat tuple tests.
import { test } from './harness.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import kitTemp from '../project/.claude/kit-temp.cjs';
import { buildLauncherSeatTuple, fastUnitCheck } from '../user/kit-tools/unit-lock.mjs';
import { deliverCiFixMemory } from '../user/kit-tools/ci-fix.mjs';
import { deliverSweepMemory } from '../user/skills/pre-pr-sweep/approve.mjs';
import { writeKillState } from '../user/kit-tools/memory-kill.mjs';

kitTemp.sessionRoot();
const KIT = path.resolve('.');
const UNIT_LOCK = path.join(KIT, 'user', 'kit-tools', 'unit-lock.mjs');
const git = (dir, ...args) => spawnSync('git', ['-C', dir, ...args], { encoding: 'utf8', windowsHide: true });

function makeGitRepo(prefix) {
	const dir = kitTemp.makeTemp(prefix);
	git(dir, 'init', '-q', '-b', 'main');
	git(dir, 'config', 'user.email', 't@example.invalid');
	git(dir, 'config', 'user.name', 't');
	fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
	fs.writeFileSync(path.join(dir, 'src', 'app.js'), 'export const x = 1;\n');
	git(dir, 'add', '-A');
	git(dir, 'commit', '-q', '-m', 'chore: init');
	return dir;
}

function seedCard(dir, card) {
	const p = path.join(dir, 'docs', 'memory', 'cards.jsonl');
	fs.mkdirSync(path.dirname(p), { recursive: true });
	fs.writeFileSync(p, `${JSON.stringify(card)}\n`);
	git(dir, 'add', 'docs/memory/cards.jsonl');
	git(dir, 'commit', '-q', '-m', 'chore: seed memory card');
}

// why: catches unit-lock --stage missing launcher seat tuple or allowing from:'self'
test('unit-lock buildLauncherSeatTuple enforces from:launcher with rank and seatHash', () => {
	const seat = buildLauncherSeatTuple({
		provider: 'antigravity',
		model: 'gemini-4-neon',
		reasoningOption: 'medium',
		commitSha: 'a'.repeat(40),
	});
	assert.equal(seat.from, 'launcher');
	assert.equal(seat.provider, 'antigravity');
	assert.equal(seat.model, 'gemini-4-neon');
	assert.equal(typeof seat.rank, 'number');
	assert.match(seat.seatHash, /^[0-9a-f]{64}$/);
	// Even if a caller attempts from: 'self', launcher enforces from: 'launcher'.
	const forced = buildLauncherSeatTuple({
		provider: 'anthropic',
		model: 'claude-sonnet-5-5',
		reasoningOption: 'high',
		commitSha: 'b'.repeat(40),
		from: 'self',
	});
	assert.equal(forced.from, 'launcher');
});

// why: catches unit-lock fast unit-check missing out-of-lock edits or Ring 1 memory delivery caps
test('unit-lock fastUnitCheck flags out-of-lock edits and delivers Ring 1 memory within 900 B', () => {
	const dir = makeGitRepo('ring1-ul-');
	const claudeHome = kitTemp.makeTemp('ring1-home-');
	const head = git(dir, 'rev-parse', 'HEAD').stdout.trim();
	const lockRes = spawnSync(process.execPath, [UNIT_LOCK, head, '--files', 'src/app.js'], { cwd: dir, encoding: 'utf8' });
	assert.equal(lockRes.status, 0, lockRes.stderr);

	// Cold / miss -> +0 B memory delivery and ok=true when no stray edits.
	const cold = fastUnitCheck({ repoRoot: dir, claudeHome });
	assert.equal(cold.ok, true);
	assert.equal(cold.memory.bytes, 0);
	assert.equal(cold.memory.text, '');

	// Seed matching card -> delivered within cli cap (900 B).
	seedCard(dir, {
		id: 'mem-app-1',
		kind: 'trap',
		class: 'app-trap',
		files: ['src/app.js'],
		cue: 'Always validate input before calling app export.',
		sev: 1.5,
		trust: 1.0,
	});
	const hit = fastUnitCheck({ repoRoot: dir, claudeHome });
	assert.equal(hit.ok, true);
	assert.ok(hit.memory.bytes > 0 && hit.memory.bytes <= 900, `bytes=${hit.memory.bytes}`);
	assert.match(hit.memory.text, /mem-app-1/);

	// Out-of-lock modification fails fastUnitCheck.
	fs.writeFileSync(path.join(dir, 'src', 'stray.js'), 'export const y = 2;\n');
	const stray = fastUnitCheck({ repoRoot: dir, claudeHome });
	assert.equal(stray.ok, false);
	assert.ok(stray.outside.includes('src/stray.js'));

	// Soft kill suppresses delivery to 0 B.
	writeKillState({ repoRoot: dir, claudeHome, flag: '--soft', reason: 'test-kill' });
	const killed = fastUnitCheck({ repoRoot: dir, claudeHome });
	assert.equal(killed.memory.bytes, 0);
	assert.equal(killed.memory.text, '');
});

// why: catches ci-fix Stage-1 memory delivery exceeding 900 B, leaking on cold/kill, or failing open on tamper
test('ci-fix deliverCiFixMemory delivers active cards <= 900 B, +0 B cold, and fails closed on kill tamper', () => {
	const dir = makeGitRepo('ring1-cifix-');
	const claudeHome = kitTemp.makeTemp('ring1-cifix-home-');
	const commonDir = path.join(dir, '.git');

	const cold = deliverCiFixMemory({ root: dir, commonDir, files: ['src/app.js'], claudeHome });
	assert.equal(cold.bytes, 0);
	assert.equal(cold.text, '');

	seedCard(dir, {
		id: 'mem-ci-1',
		kind: 'trap',
		class: 'ci-app-trap',
		files: ['src/app.js'],
		cue: 'Check CRLF normalization before running CI assertions.',
		sev: 1.5,
		trust: 1.0,
	});
	const hit = deliverCiFixMemory({ root: dir, commonDir, files: ['src/app.js'], claudeHome });
	assert.ok(hit.bytes > 0 && hit.bytes <= 900);
	assert.match(hit.text, /mem-ci-1/);

	// Soft kill -> 0 B.
	const k = writeKillState({ repoRoot: dir, claudeHome, flag: '--soft', reason: 'ci-kill' });
	const suppressed = deliverCiFixMemory({ root: dir, commonDir, files: ['src/app.js'], claudeHome });
	assert.equal(suppressed.bytes, 0);

	// Delete kill file while killed -> fail-closed exitCode=2 (hookFault=true).
	fs.unlinkSync(k.path);
	assert.throws(
		() => deliverCiFixMemory({ root: dir, commonDir, files: ['src/app.js'], claudeHome }),
		(err) => err && err.exitCode === 2 && err.hookFault === true,
	);
});

// why: catches approve.mjs Ring 1 sweep delivery exceeding 1200 B, bypassing F2 baseSha boundary, or leaking when killed
test('approve.mjs deliverSweepMemory delivers review-stage cards <= 1200 B, enforces baseSha, and obeys kill switch', () => {
	const dir = makeGitRepo('ring1-approve-');
	const claudeHome = kitTemp.makeTemp('ring1-approve-home-');
	const commonDir = path.join(dir, '.git');
	const initialHead = git(dir, 'rev-parse', 'HEAD').stdout.trim();

	const cold = deliverSweepMemory({ root: dir, commonDir, baseSha: initialHead, files: ['src/app.js'], claudeHome });
	assert.equal(cold.bytes, 0);
	assert.equal(cold.text, '');

	// Uncommitted working-tree card with baseSha: null must NEVER be delivered (F2 trust boundary).
	seedCard(dir, {
		id: 'mem-sweep-1',
		kind: 'trap',
		class: 'sweep-app-trap',
		files: ['src/app.js'],
		cue: 'Verify sweep contract covers all touched files in src/app.js.',
		sev: 1.5,
		trust: 1.0,
	});
	const noBase = deliverSweepMemory({ root: dir, commonDir, baseSha: null, files: ['src/app.js'], claudeHome });
	assert.equal(noBase.bytes, 0);
	assert.equal(noBase.text, '');

	// Once committed on baseSha, review-stage delivery succeeds within 1200 B.
	git(dir, 'add', 'docs/memory/cards.jsonl');
	git(dir, 'commit', '-q', '-m', 'chore: seed sweep memory card');
	const baseSha = git(dir, 'rev-parse', 'HEAD').stdout.trim();
	const hit = deliverSweepMemory({ root: dir, commonDir, baseSha, files: ['src/app.js'], claudeHome });
	assert.ok(hit.bytes > 0 && hit.bytes <= 1200);
	assert.match(hit.text, /mem-sweep-1/);

	writeKillState({ repoRoot: dir, claudeHome, flag: '--hard', reason: 'sweep-kill' });
	const suppressed = deliverSweepMemory({ root: dir, commonDir, baseSha, files: ['src/app.js'], claudeHome });
	assert.equal(suppressed.bytes, 0);
});
