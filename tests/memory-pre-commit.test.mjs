// Ring 3 1-process pre-commit memory check, --no-verify backstop, and S5 Q(u) receipt verification.
import { test } from './harness.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import kitTemp from '../project/.claude/kit-temp.cjs';
import * as verify from '../scripts/verify.mjs';
import { writeKillState } from '../user/kit-tools/memory-kill.mjs';

kitTemp.sessionRoot();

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

function makeRepoWithTrap() {
	const dir = kitTemp.makeTemp('u6-precommit-');
	git(dir, ['init', '-q', '-b', 'main']);
	fs.mkdirSync(path.join(dir, 'docs', 'memory'), { recursive: true });
	const cards = [
		{
			id: 'trap-u6-p2',
			kind: 'trap',
			class: 'sql-escape',
			files: ['src/db.mjs'],
			cue: 'Never interpolate raw user input into SQL queries.',
			sev: 5,
			trust: 1,
		},
		{
			id: 'recipe-u6-ignored',
			kind: 'recipe',
			class: 'style',
			files: ['src/db.mjs'],
			cue: 'Recipes are not delivered at pre-commit.',
			sev: 5,
			trust: 1,
		},
	];
	fs.writeFileSync(path.join(dir, 'docs', 'memory', 'cards.jsonl'), `${cards.map((c) => JSON.stringify(c)).join('\n')}\n`);
	fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
	fs.writeFileSync(path.join(dir, 'src', 'db.mjs'), 'export const q = 1;\n');
	fs.writeFileSync(path.join(dir, 'src', 'clean.mjs'), 'export const ok = true;\n');
	git(dir, ['add', '-A']);
	git(dir, ['commit', '-q', '-m', 'seed']);
	const baseSha = git(dir, ['rev-parse', 'HEAD']);
	return { dir, baseSha };
}

// why: guards Ring 3 pre-commit zero-match 0-FP fast path and p95 <= 300ms budget
test('memoryPreCommitCheck zero-match fast path exits 0 with 0 B and p95 <= 300ms', () => {
	assert.equal(typeof verify.memoryPreCommitCheck, 'function');
	const { dir, baseSha } = makeRepoWithTrap();
	const home = kitTemp.makeTemp('u6-home-');
	fs.writeFileSync(path.join(dir, 'src', 'clean.mjs'), 'export const ok = 2;\n');
	git(dir, ['add', 'src/clean.mjs']);
	const times = [];
	for (let i = 0; i < 10; i += 1) {
		const t0 = performance.now();
		const res = verify.memoryPreCommitCheck({ root: dir, baseSha, staged: true, claudeHome: home });
		times.push(performance.now() - t0);
		assert.equal(res.exitCode, 0);
		assert.equal(res.bytes, 0);
		assert.equal(res.matched.length, 0);
	}
	times.sort((a, b) => a - b);
	const p95 = times[Math.min(times.length - 1, Math.floor(times.length * 0.95))];
	assert.ok(p95 <= 300, `expected p95 <= 300ms, got ${p95.toFixed(2)}ms`);
});

// why: guards staged-blob pin, P2 --ack flow, late:true detection, and trap-only pre-commit filtering
test('memoryPreCommitCheck enforces trap-only P2 ack per staged blob and detects late:true on re-edit', () => {
	const { dir, baseSha } = makeRepoWithTrap();
	const home = kitTemp.makeTemp('u6-home-ack-');
	fs.writeFileSync(path.join(dir, 'src', 'db.mjs'), 'export const q = 2;\n');
	git(dir, ['add', 'src/db.mjs']);

	// First run without ack blocks on trap-u6-p2 (and does NOT deliver recipe-u6-ignored).
	const r1 = verify.memoryPreCommitCheck({ root: dir, baseSha, staged: true, claudeHome: home });
	assert.equal(r1.exitCode, 1);
	assert.deepEqual(r1.matched.map((m) => m.id), ['trap-u6-p2']);

	// Acking trap-u6-p2 passes and writes shared receipts.jsonl under commonDir/kit-memory.
	const r2 = verify.memoryPreCommitCheck({ root: dir, baseSha, staged: true, ack: ['trap-u6-p2'], claudeHome: home });
	assert.equal(r2.exitCode, 0);
	const receiptsPath = path.join(dir, '.git', 'kit-memory', 'receipts.jsonl');
	assert.ok(fs.existsSync(receiptsPath), 'shared receipts.jsonl must be written');

	// Re-running on same staged blob passes without re-acking.
	const r3 = verify.memoryPreCommitCheck({ root: dir, baseSha, staged: true, claudeHome: home });
	assert.equal(r3.exitCode, 0);

	// Changing staged blob invalidates prior blob ack and marks late:true.
	fs.writeFileSync(path.join(dir, 'src', 'db.mjs'), 'export const q = 3;\n');
	git(dir, ['add', 'src/db.mjs']);
	const r4 = verify.memoryPreCommitCheck({ root: dir, baseSha, staged: true, claudeHome: home });
	assert.equal(r4.exitCode, 1);
	assert.equal(r4.late, true, 'modified staged blob after prior ack must flag late:true');
});

// why: guards fail-closed exit 2 on corrupt receipts.jsonl and kill-switch respect
test('memoryPreCommitCheck fails closed exit 2 on corrupt receipts.jsonl and respects kill-switch', () => {
	const { dir, baseSha } = makeRepoWithTrap();
	const home = kitTemp.makeTemp('u6-home-corrupt-');
	const memDir = path.join(dir, '.git', 'kit-memory');
	fs.mkdirSync(memDir, { recursive: true });
	fs.writeFileSync(path.join(memDir, 'receipts.jsonl'), '{not valid json\n');
	fs.writeFileSync(path.join(dir, 'src', 'db.mjs'), 'export const q = 9;\n');
	git(dir, ['add', 'src/db.mjs']);

	const corrupt = verify.memoryPreCommitCheck({ root: dir, baseSha, staged: true, claudeHome: home });
	assert.equal(corrupt.exitCode, 2);
	assert.equal(corrupt.hookFault, true);

	// S5 verifyQualityReceipts also fails closed exit 2 on corrupt receipts.jsonl.
	assert.equal(typeof verify.verifyQualityReceipts, 'function');
	const qRes = verify.verifyQualityReceipts(dir);
	assert.equal(qRes.ok, false);
	assert.equal(qRes.exitCode, 2);
	assert.equal(qRes.hookFault, true);

	// Soft kill-switch disables delivery cleanly (exit 0).
	fs.rmSync(path.join(memDir, 'receipts.jsonl'), { force: true });
	writeKillState({ repoRoot: dir, claudeHome: home, mode: 'soft', reason: 'canary drill' });
	const killed = verify.memoryPreCommitCheck({ root: dir, baseSha, staged: true, claudeHome: home });
	assert.equal(killed.exitCode, 0);
	assert.equal(killed.killed, true);
});

// why: guards --no-verify CI backstop catching unacked trap commits
test('memoryPreCommitCheck backstop catches unacked committed trap edits from --no-verify', () => {
	const { dir, baseSha } = makeRepoWithTrap();
	const home = kitTemp.makeTemp('u6-home-backstop-');
	fs.writeFileSync(path.join(dir, 'src', 'db.mjs'), 'export const q = 42;\n');
	git(dir, ['add', 'src/db.mjs']);
	git(dir, ['commit', '-q', '--no-verify', '-m', 'bypass hook']);

	const backstop = verify.memoryPreCommitCheck({ root: dir, baseSha, staged: false, claudeHome: home });
	assert.equal(backstop.exitCode, 1);
	assert.deepEqual(backstop.matched.map((m) => m.id), ['trap-u6-p2']);
});

// why: guards P2 ack matching for >6 staged files (hashed blob signature), unresolvable base fail-closed, and requireKey HMAC enforcement
test('memoryPreCommitCheck ack matches for 8 staged files, fails closed on bad base, and enforces requireKey', () => {
	const { dir, baseSha } = makeRepoWithTrap();
	const home = kitTemp.makeTemp('u6-home-multi-');
	const badBase = verify.memoryPreCommitCheck({ root: dir, baseSha: 'nonexistent-ref', staged: false, claudeHome: home });
	assert.equal(badBase.exitCode, 2);
	assert.equal(badBase.hookFault, true);
	fs.writeFileSync(path.join(dir, 'src', 'db.mjs'), 'export const q = 100;\n');
	for (let i = 0; i < 7; i += 1) {
		fs.writeFileSync(path.join(dir, 'src', `long-module-filename-number-${i}.mjs`), `export const v = ${i};\n`);
	}
	git(dir, ['add', '-A']);
	const r1 = verify.memoryPreCommitCheck({ root: dir, baseSha, staged: true, claudeHome: home });
	assert.equal(r1.exitCode, 1);
	const r2 = verify.memoryPreCommitCheck({ root: dir, baseSha, staged: true, ack: ['trap-u6-p2'], claudeHome: home });
	assert.equal(r2.exitCode, 0);
	const r3 = verify.memoryPreCommitCheck({ root: dir, baseSha, staged: true, claudeHome: home });
	assert.equal(r3.exitCode, 0, 're-run after ack with 8 staged files must pass without false late');
	assert.equal(r3.late, false);

	// requireKey fails closed when local red-run.key is absent.
	const qStrict = verify.verifyQualityReceipts(dir, { claudeHome: home, requireKey: true });
	assert.equal(qStrict.ok, false);
	assert.equal(qStrict.exitCode, 2);
	assert.equal(qStrict.hookFault, true);
});
