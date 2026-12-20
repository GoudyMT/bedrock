// U1 (Intake #150 Step 1): shadow-intake-150-recall-pool 10-run soak gate, row contract, kit.config.json, and fail-closed rollback.
import { test } from './harness.mjs';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import kitTemp from '../project/.claude/kit-temp.cjs';
import {
	RECALL_POOL_SOAK_FILE,
	RECALL_POOL_SOAK_MIN_RUNS,
	RECALL_POOL_SHADOW_CONCURRENCY,
	RECALL_POOL_GRADUATED_CONCURRENCY,
	RECALL_POOL_CANARIES,
	RECALL_POOL_ROW_MAX_BYTES,
	emitRecallPoolSoakRow,
	readRecallPoolSoakRows,
	evaluateRecallPoolSoak,
} from '../scripts/recall-gate.mjs';

kitTemp.sessionRoot();
const KIT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function makeCleanRun(i) {
	const body = {
		at: '2026-12-19T12:00:00.000Z',
		runId: `pool-run-${i}`,
		canary: false,
		concurrency: 4,
		aimdMin: 4,
		races: 0,
		blockedPrompts: 0,
		phantomCalls: 0,
		leaks: 0,
		w13Coverage: 1,
	};
	const rowSha256 = crypto.createHash('sha256').update(JSON.stringify(body), 'utf8').digest('hex');
	const bytes = Buffer.byteLength(`${JSON.stringify({ ...body, rowSha256 })}\n`, 'utf8');
	return { ...body, rowSha256, bytes, pureAscii: true, nlink: 1 };
}

const ALL_CANARIES = { C1: true, C2: true, C3: true, C4: true, C5: true };

// why: guards rule:security-standards (kit.config.json must declare recallShadow.maxConcurrency=8 and recallPool soak config with rollbackLatchPath:null)
test('U1 kit.config.json pins recallShadow.maxConcurrency=8 and shadow-intake-150-recall-pool with rollbackLatchPath:null', () => {
	const cfg = JSON.parse(fs.readFileSync(path.join(KIT, 'kit.config.json'), 'utf8'));
	assert.equal(cfg.recallShadow.maxConcurrency, 8);
	assert.equal(cfg.recallPool.mode, 'shadow');
	assert.equal(cfg.recallPool.soakGate, RECALL_POOL_SOAK_FILE);
	assert.equal(cfg.recallPool.soakMinRuns, RECALL_POOL_SOAK_MIN_RUNS);
	assert.equal(cfg.recallPool.shadowConcurrency, RECALL_POOL_SHADOW_CONCURRENCY);
	assert.equal(cfg.recallPool.graduatedConcurrency, RECALL_POOL_GRADUATED_CONCURRENCY);
	assert.deepEqual(cfg.recallPool.aimdSteps, [8, 4, 2, 1]);
	assert.deepEqual(cfg.recallPool.canaries, [...RECALL_POOL_CANARIES]);
	assert.equal(cfg.recallPool.rollbackLatchPath, null);
});

// why: catches shadow-intake-150-recall-pool.jsonl rows violating <=400B pure ASCII, rowSha256, nlink===1, secret-free, or symlink/junction refusal
test('U1 emitRecallPoolSoakRow enforces <=400B ASCII, rowSha256, nlink===1, zero secrets, and symlink refusal', () => {
	const dir = kitTemp.makeTemp('recall-pool-soak-');
	const file = path.join(dir, 'shadow-intake-150-recall-pool.jsonl');
	const res = emitRecallPoolSoakRow({
		at: '2026-12-19T12:00:00.000Z',
		runId: 'run-1',
		canary: false,
		concurrency: 4,
		aimdMin: 4,
		races: 0,
		blockedPrompts: 0,
		phantomCalls: 0,
		leaks: 0,
		w13Coverage: 1,
	}, { file, env: { NODE_TEST_CONTEXT: '1' } });
	assert.equal(res.ok, true, res.error);
	assert.equal(res.rollbackLatchPath, null);
	assert.ok(res.bytes > 0 && res.bytes <= RECALL_POOL_ROW_MAX_BYTES);
	assert.match(res.row.rowSha256, /^[0-9a-f]{64}$/);
	const st = fs.lstatSync(file);
	assert.equal(st.isFile(), true);
	assert.equal(st.nlink, 1);

	// Reject > 400 B row.
	const oversize = emitRecallPoolSoakRow({ runId: 'x'.repeat(380) }, { file, env: { NODE_TEST_CONTEXT: '1' } });
	assert.equal(oversize.ok, false);
	assert.equal(oversize.hookFault, true);
	assert.equal(oversize.rollbackLatchPath, null);

	// Reject non-ASCII row.
	const nonAscii = emitRecallPoolSoakRow({ runId: 'run-\u00e9' }, { file, env: { NODE_TEST_CONTEXT: '1' } });
	assert.equal(nonAscii.ok, false);
	assert.equal(nonAscii.hookFault, true);

	// Reject secret pattern in row.
	const secretToken = ['sk', '-ant-', 'a'.repeat(24)].join('');
	const secretRow = emitRecallPoolSoakRow({ runId: secretToken }, { file, env: { NODE_TEST_CONTEXT: '1' } });
	assert.equal(secretRow.ok, false);
	assert.equal(secretRow.hookFault, true);

	// Reject hard-linked file (nlink !== 1).
	const linked = path.join(dir, 'hardlink.jsonl');
	fs.linkSync(file, linked);
	const hlRes = emitRecallPoolSoakRow({ runId: 'run-hl' }, { file: linked, env: { NODE_TEST_CONTEXT: '1' } });
	assert.equal(hlRes.ok, false);
	assert.equal(hlRes.hookFault, true);
	fs.unlinkSync(linked);

	// Reject ancestor junction/symlink.
	const realSub = path.join(dir, 'real-sub');
	fs.mkdirSync(realSub, { recursive: true });
	const symSub = path.join(dir, 'sym-sub');
	fs.symlinkSync(realSub, symSub, process.platform === 'win32' ? 'junction' : 'dir');
	const symRes = emitRecallPoolSoakRow({ runId: 'run-sym' }, { file: path.join(symSub, 'soak.jsonl'), env: { NODE_TEST_CONTEXT: '1' } });
	assert.equal(symRes.ok, false);
	assert.equal(symRes.hookFault, true);
});

// why: catches recall pool graduating C=4 -> C=8 before 10 clean runs + C1..C5 + Owner approval, or ignoring evt-0418-recall-rollback.json
test('U1 evaluateRecallPoolSoak gates C=4->C=8 on n>=10 clean + C1..C5 + ownerApproved and rolls back to C=1', () => {
	assert.equal(typeof evaluateRecallPoolSoak, 'function', 'recall-gate.mjs must export evaluateRecallPoolSoak');
	assert.equal(typeof readRecallPoolSoakRows, 'function', 'recall-gate.mjs must export readRecallPoolSoakRows');
	const nineRuns = Array.from({ length: 9 }, (_, i) => makeCleanRun(i + 1));
	const underMin = evaluateRecallPoolSoak({ poolRuns: nineRuns, canaryResults: ALL_CANARIES, ownerApproved: true });
	assert.equal(underMin.poolReady, false);
	assert.equal(underMin.poolConcurrency, 4);
	assert.equal(underMin.rollbackLatchPath, null);

	const tenRuns = Array.from({ length: 10 }, (_, i) => makeCleanRun(i + 1));
	// Ready but no owner approval -> stays C=4.
	const noOwner = evaluateRecallPoolSoak({ poolRuns: tenRuns, canaryResults: ALL_CANARIES, ownerApproved: false });
	assert.equal(noOwner.poolReady, true);
	assert.equal(noOwner.poolConcurrency, 4);
	assert.equal(noOwner.rollbackLatchPath, null);

	// Ready + owner approval -> graduates to C=8.
	const graduated = evaluateRecallPoolSoak({ poolRuns: tenRuns, canaryResults: ALL_CANARIES, ownerApproved: true });
	assert.equal(graduated.poolReady, true);
	assert.equal(graduated.poolConcurrency, 8);
	assert.equal(graduated.rollbackLatchPath, null);

	// Missing canary blocks graduation.
	const missCanary = evaluateRecallPoolSoak({ poolRuns: tenRuns, canaryResults: { ...ALL_CANARIES, C4: false }, ownerApproved: true });
	assert.equal(missCanary.poolReady, false);
	assert.equal(missCanary.poolConcurrency, 4);

	// Dirty run (phantomCalls > 0) blocks graduation.
	const dirty = evaluateRecallPoolSoak({
		poolRuns: [...tenRuns, { ...makeCleanRun(11), phantomCalls: 1 }],
		canaryResults: ALL_CANARIES,
		ownerApproved: true,
	});
	assert.equal(dirty.poolReady, false);
	assert.equal(dirty.poolConcurrency, 4);

	// Owner-written evt-0418-recall-rollback.json forces Opus C=1 fail-closed.
	const commonDir = kitTemp.makeTemp('recall-pool-rb-');
	fs.writeFileSync(path.join(commonDir, 'evt-0418-recall-rollback.json'), JSON.stringify({
		reason: 'owner rollback to opus C=1',
		createdAt: '2026-12-19T12:00:00.000Z',
		ownerConfirmed: true,
	}));
	const rolledBack = evaluateRecallPoolSoak({ poolRuns: tenRuns, canaryResults: ALL_CANARIES, commonDir, ownerApproved: true });
	assert.equal(rolledBack.poolReady, false);
	assert.equal(rolledBack.rollbackActive, true);
	assert.equal(rolledBack.poolConcurrency, 1);
	assert.equal(rolledBack.rollbackLatchPath, null);

	// R1 P1: readRecallPoolSoakRows + canonical SHA-256 verification rejects tampered rowSha256.
	const soakDir = kitTemp.makeTemp('recall-pool-read-');
	const soakFile = path.join(soakDir, 'shadow-intake-150-recall-pool.jsonl');
	for (let i = 1; i <= 10; i++) {
		const w = emitRecallPoolSoakRow({ at: '2026-12-19T12:00:00.000Z', runId: `disk-${i}`, canary: false, concurrency: 4, aimdMin: 4, races: 0, blockedPrompts: 0, phantomCalls: 0, leaks: 0, w13Coverage: 1 }, { file: soakFile, env: { NODE_TEST_CONTEXT: '1' } });
		assert.equal(w.ok, true);
	}
	const loaded = readRecallPoolSoakRows(soakFile);
	assert.equal(loaded.ok, true);
	assert.equal(loaded.rows.length, 10);
	const fromDisk = evaluateRecallPoolSoak({ poolRuns: loaded.rows, canaryResults: ALL_CANARIES, ownerApproved: true });
	assert.equal(fromDisk.poolReady, true);
	assert.equal(fromDisk.poolConcurrency, 8);
	// Tampering rowSha256 fails verification.
	const tampered = loaded.rows.map((r, idx) => (idx === 0 ? { ...r, rowSha256: 'f'.repeat(64) } : r));
	assert.equal(evaluateRecallPoolSoak({ poolRuns: tampered, canaryResults: ALL_CANARIES, ownerApproved: true }).poolReady, false);
});
