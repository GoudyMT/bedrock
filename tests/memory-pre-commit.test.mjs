// Ring 3 1-process pre-commit memory check, --no-verify backstop, and S5 Q(u) receipt verification.
import { test } from './harness.mjs';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import kitTemp from '../project/.claude/kit-temp.cjs';
import * as verify from '../scripts/verify.mjs';
import { recordNameOf, signMemoryRow, verifyMemoryRow } from '../user/kit-tools/contracts.mjs';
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

// why: catches Ring 3 pre-commit zero-match 0-FP fast path and p95 <= 300ms budget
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

// why: catches staged-blob pin, P2 --ack flow, late:true detection, and trap-only pre-commit filtering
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

// why: catches fail-closed exit 2 on corrupt receipts.jsonl and kill-switch respect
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

// why: catches --no-verify CI backstop catching unacked trap commits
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

// why: catches P2 ack matching for >6 staged files (hashed blob signature), unresolvable base fail-closed, and requireKey HMAC enforcement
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

const makeHome = (label) => fs.realpathSync.native(kitTemp.makeTemp(label));

// The launcher keeps a 32-byte red-run key per project outside the repo; with it present every mem:ack row must verify.
function installKey(dir, home) {
	const key = crypto.randomBytes(32);
	const recDir = path.join(home, 'kit-guard', recordNameOf(dir));
	fs.mkdirSync(recDir, { recursive: true });
	fs.writeFileSync(path.join(recDir, 'red-run.key'), key, { mode: 0o600 });
	return key;
}

const receiptsFile = (dir) => path.join(dir, '.git', 'kit-memory', 'receipts.jsonl');
const readReceipts = (dir) => fs.readFileSync(receiptsFile(dir), 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));
const stageDb = (dir, n) => {
	fs.writeFileSync(path.join(dir, 'src', 'db.mjs'), `export const q = ${n};\n`);
	git(dir, ['add', 'src/db.mjs']);
};
const FAULT_SHAPE = { exitCode: 2, hookFault: true, bytes: 0 };

// why: catches the signed receipt path: a real HMAC mem:ack is written, verified, and honored on re-run
test('memoryPreCommitCheck writes and honors a validly signed mem:ack receipt, and a new blob needs a new ack', () => {
	const { dir, baseSha } = makeRepoWithTrap();
	const home = makeHome('u6-home-signed-');
	const key = installKey(dir, home);
	stageDb(dir, 2);

	const r1 = verify.memoryPreCommitCheck({ root: dir, baseSha, staged: true, ack: ['trap-u6-p2'], claudeHome: home });
	assert.equal(r1.ok, true);
	assert.equal(r1.exitCode, 0);
	const rows = readReceipts(dir);
	assert.equal(rows.length, 1);
	assert.equal(rows[0].kind, 'mem:ack');
	assert.equal(rows[0].cardId, 'trap-u6-p2');
	assert.equal(rows[0].stage, 'preCommit');
	assert.match(rows[0].outcome, /^[0-9a-f]{64}$/);
	assert.equal(verifyMemoryRow(rows[0], key), true, 'the written ack must carry a valid HMAC');

	const r2 = verify.memoryPreCommitCheck({ root: dir, baseSha, staged: true, claudeHome: home });
	assert.equal(r2.ok, true, 'a signed ack for the same blob passes without re-acking');
	assert.equal(r2.exitCode, 0);
	assert.equal(r2.hookFault, false);
	assert.equal(r2.late, false);
	assert.deepEqual(r2.matched.map((m) => m.id), ['trap-u6-p2']);
	assert.equal(readReceipts(dir).length, 1, 'honoring an ack must not append another row');

	const q = verify.verifyQualityReceipts(dir, { claudeHome: home, requireKey: true });
	assert.equal(q.ok, true);
	assert.equal(q.hmacVerified, true);
	assert.equal(q.checked, 1);

	stageDb(dir, 3);
	const r3 = verify.memoryPreCommitCheck({ root: dir, baseSha, staged: true, claudeHome: home });
	assert.equal(r3.exitCode, 1, 'a valid signed ack for an older blob does not cover the new blob');
	assert.equal(r3.late, true);
});

// why: catches fail-closed on a hand-edited, unsigned, or foreign-key mem:ack row, which would otherwise fake an ack
test('memoryPreCommitCheck fails closed exit 2 on a forged, edited, unsigned, or foreign-key mem:ack row', () => {
	const { dir, baseSha } = makeRepoWithTrap();
	const home = makeHome('u6-home-forged-');
	installKey(dir, home);
	stageDb(dir, 2);
	assert.equal(verify.memoryPreCommitCheck({ root: dir, baseSha, staged: true, ack: ['trap-u6-p2'], claudeHome: home }).exitCode, 0);
	const original = fs.readFileSync(receiptsFile(dir), 'utf8');
	const row = JSON.parse(original.trim());
	const { hmac, alg, kid, ...unsignedBody } = row;
	assert.ok(hmac && alg && kid);

	const variants = {
		'replaced hmac': { ...row, hmac: 'f'.repeat(64) },
		'cardId edited after signing': { ...row, cardId: 'other-card' },
		'outcome edited after signing': { ...row, outcome: '0'.repeat(64) },
		'unsigned row': unsignedBody,
		'signed with another key': signMemoryRow(unsignedBody, crypto.randomBytes(32), 'k1'),
	};
	for (const [label, forged] of Object.entries(variants)) {
		fs.writeFileSync(receiptsFile(dir), `${JSON.stringify(forged)}\n`);
		const res = verify.memoryPreCommitCheck({ root: dir, baseSha, staged: true, claudeHome: home });
		assert.equal(res.ok, false, label);
		assert.equal(res.exitCode, FAULT_SHAPE.exitCode, label);
		assert.equal(res.hookFault, FAULT_SHAPE.hookFault, label);
		assert.equal(res.bytes, FAULT_SHAPE.bytes, label);
		assert.deepEqual(res.matched, [], label);
		assert.match(res.error, /mem:ack row failed verification/, label);

		const q = verify.verifyQualityReceipts(dir, { claudeHome: home });
		assert.equal(q.ok, false, `${label}: CI re-verification must also fail`);
		assert.equal(q.exitCode, 2, label);
		assert.equal(q.hookFault, true, label);
	}

	fs.writeFileSync(receiptsFile(dir), original);
	const restored = verify.memoryPreCommitCheck({ root: dir, baseSha, staged: true, claudeHome: home });
	assert.equal(restored.ok, true, 'the genuine row verifies again once restored');
});

// why: catches the --no-verify backstop honoring a real ack, refusing a stale one, and taking a post-hoc ack
test('memoryPreCommitCheck backstop passes an acked --no-verify commit, takes a post-hoc ack, and refuses a stale ack', () => {
	const { dir, baseSha } = makeRepoWithTrap();
	const home = makeHome('u6-home-bs-acked-');
	const key = installKey(dir, home);

	// Acked at the hook, then committed with --no-verify: the same blob is acked, so the backstop passes.
	stageDb(dir, 42);
	assert.equal(verify.memoryPreCommitCheck({ root: dir, baseSha, staged: true, ack: ['trap-u6-p2'], claudeHome: home }).exitCode, 0);
	git(dir, ['commit', '-q', '--no-verify', '-m', 'bypass hook, acked']);
	const pass = verify.memoryPreCommitCheck({ root: dir, baseSha, staged: false, claudeHome: home });
	assert.equal(pass.ok, true);
	assert.equal(pass.exitCode, 0);
	assert.equal(pass.late, false);
	assert.deepEqual(pass.matched.map((m) => m.id), ['trap-u6-p2']);
	assert.deepEqual(pass.unacked, []);

	// A later --no-verify commit changes the blob: the old ack is stale and the edit is flagged late.
	stageDb(dir, 43);
	git(dir, ['commit', '-q', '--no-verify', '-m', 'bypass hook again']);
	const stale = verify.memoryPreCommitCheck({ root: dir, baseSha, staged: false, claudeHome: home });
	assert.equal(stale.exitCode, 1);
	assert.equal(stale.late, true);
	assert.deepEqual(stale.unacked.map((m) => m.id), ['trap-u6-p2']);

	// A post-hoc backstop ack covers the committed blob, is signed, and is labeled backstop.
	const acked = verify.memoryPreCommitCheck({ root: dir, baseSha, staged: false, ack: ['trap-u6-p2'], claudeHome: home });
	assert.equal(acked.exitCode, 0);
	const last = readReceipts(dir).at(-1);
	assert.equal(last.stage, 'backstop');
	assert.equal(verifyMemoryRow(last, key), true);
	assert.equal(verify.memoryPreCommitCheck({ root: dir, baseSha, staged: false, claudeHome: home }).exitCode, 0);
});

// why: catches hard kill disabling delivery and backstop, and a lowered or deleted kill record failing closed instead of open
test('memoryPreCommitCheck hard kill returns 0 B for hook and backstop, and a rolled-back or deleted kill record fails closed exit 2', () => {
	const { dir, baseSha } = makeRepoWithTrap();
	const home = makeHome('u6-home-hard-');
	stageDb(dir, 7);
	assert.equal(verify.memoryPreCommitCheck({ root: dir, baseSha, staged: true, claudeHome: home }).exitCode, 1, 'control: the trap blocks before the kill');

	const state = writeKillState({ repoRoot: dir, claudeHome: home, mode: 'hard', reason: 'canary drill' });
	assert.equal(state.mode, 'hard');
	assert.equal(state.killed, true);
	const hook = verify.memoryPreCommitCheck({ root: dir, baseSha, staged: true, claudeHome: home });
	assert.equal(hook.exitCode, 0);
	assert.equal(hook.killed, true);
	assert.equal(hook.hookFault, false);
	assert.equal(hook.bytes, 0);
	assert.deepEqual(hook.matched, []);

	git(dir, ['commit', '-q', '--no-verify', '-m', 'bypass under hard kill']);
	const backstop = verify.memoryPreCommitCheck({ root: dir, baseSha, staged: false, claudeHome: home });
	assert.equal(backstop.exitCode, 0);
	assert.equal(backstop.killed, true);
	assert.equal(backstop.bytes, 0);

	// Editing the record down to off at epoch 0 is a rollback against the epoch sentinel: fault, never fail-open.
	const original = fs.readFileSync(state.path, 'utf8');
	fs.writeFileSync(state.path, `${JSON.stringify({ ...JSON.parse(original), mode: 'off', epoch: 0 })}\n`);
	const rolledBack = verify.memoryPreCommitCheck({ root: dir, baseSha, staged: false, claudeHome: home });
	assert.equal(rolledBack.exitCode, 2);
	assert.equal(rolledBack.hookFault, true);
	assert.match(rolledBack.error, /rollback/i);

	// Deleting the record while the sentinel says killed is also a fault.
	fs.rmSync(state.path, { force: true });
	const deleted = verify.memoryPreCommitCheck({ root: dir, baseSha, staged: false, claudeHome: home });
	assert.equal(deleted.exitCode, 2);
	assert.equal(deleted.hookFault, true);
	assert.match(deleted.error, /deleted/i);
});
