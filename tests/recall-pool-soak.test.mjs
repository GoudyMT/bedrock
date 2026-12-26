// U1 (Intake #150 Step 1): shadow-intake-150-recall-pool 10-run soak gate, row contract, kit.config.json, and fail-closed rollback.
import { test } from './harness.mjs';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import kitTemp from '../project/.claude/kit-temp.cjs';
import * as recallGate from '../scripts/recall-gate.mjs';
const {
	RECALL_POOL_SOAK_FILE,
	RECALL_POOL_SOAK_BASENAME,
	ETA_GATE_SOAK_BASENAME,
	RECALL_POOL_CLEAN_WINDOW,
	RECALL_POOL_SOAK_MIN_RUNS,
	RECALL_POOL_SHADOW_CONCURRENCY,
	RECALL_POOL_GRADUATED_CONCURRENCY,
	RECALL_POOL_CANARIES,
	RECALL_POOL_ROW_MAX_BYTES,
	emitRecallPoolSoakRow,
	readRecallPoolSoakRows,
	evaluateRecallPoolSoak,
} = recallGate;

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
	assert.equal(underMin.poolConcurrency, RECALL_POOL_SHADOW_CONCURRENCY);
	assert.equal(underMin.rollbackLatchPath, null);

	const tenRuns = Array.from({ length: 10 }, (_, i) => makeCleanRun(i + 1));
	// Ready but no owner approval -> stays at the shadow C (8 since #193 OD-3; C=16 waits for the post-soak owner yes).
	const noOwner = evaluateRecallPoolSoak({ poolRuns: tenRuns, canaryResults: ALL_CANARIES, ownerApproved: false });
	assert.equal(noOwner.poolReady, true);
	assert.equal(noOwner.poolConcurrency, RECALL_POOL_SHADOW_CONCURRENCY);
	assert.equal(noOwner.rollbackLatchPath, null);

	// Ready + owner approval -> graduates to C=8.
	const graduated = evaluateRecallPoolSoak({ poolRuns: tenRuns, canaryResults: ALL_CANARIES, ownerApproved: true });
	assert.equal(graduated.poolReady, true);
	assert.equal(graduated.poolConcurrency, 8);
	assert.equal(graduated.rollbackLatchPath, null);

	// Missing canary blocks graduation.
	const missCanary = evaluateRecallPoolSoak({ poolRuns: tenRuns, canaryResults: { ...ALL_CANARIES, C4: false }, ownerApproved: true });
	assert.equal(missCanary.poolReady, false);
	assert.equal(missCanary.poolConcurrency, RECALL_POOL_SHADOW_CONCURRENCY);

	// Dirty run (phantomCalls > 0) inside the trailing 10 blocks graduation.
	const dirty = evaluateRecallPoolSoak({
		poolRuns: [...tenRuns, { ...makeCleanRun(11), phantomCalls: 1 }],
		canaryResults: ALL_CANARIES,
		ownerApproved: true,
	});
	assert.equal(dirty.poolReady, false);
	assert.equal(dirty.poolConcurrency, RECALL_POOL_SHADOW_CONCURRENCY);

	// OD-2: a dirty run older than the trailing 10 is history, not a block (16 of 121 on record held the pool forever).
	assert.equal(RECALL_POOL_CLEAN_WINDOW, 10);
	const oldDirty = evaluateRecallPoolSoak({
		poolRuns: [{ ...makeCleanRun(0), phantomCalls: 1 }, ...tenRuns],
		canaryResults: ALL_CANARIES,
		ownerApproved: true,
	});
	assert.equal(oldDirty.poolReady, true, oldDirty.poolFaults.join('; '));
	assert.equal(oldDirty.cleanRuns, 10);
	assert.equal(oldDirty.windowRuns, 10);
	// ... and 9 clean runs behind a dirty one are still under the minimum.
	const shortWindow = evaluateRecallPoolSoak({ poolRuns: [{ ...makeCleanRun(0), phantomCalls: 1 }, ...tenRuns.slice(1)], canaryResults: ALL_CANARIES, ownerApproved: true });
	assert.equal(shortWindow.poolReady, false);

	// Owner-written kit-evt-0418-recall-rollback.json forces C=1 serial fail-closed (#193: no Opus in the name or the fallback).
	const commonDir = kitTemp.makeTemp('recall-pool-rb-');
	fs.writeFileSync(path.join(commonDir, 'kit-evt-0418-recall-rollback.json'), JSON.stringify({
		reason: 'owner rollback to C=1',
		createdAt: '2026-12-19T12:00:00.000Z',
		ownerConfirmed: true,
	}));
	const rolledBack = evaluateRecallPoolSoak({ poolRuns: tenRuns, canaryResults: ALL_CANARIES, commonDir, ownerApproved: true });
	assert.equal(rolledBack.poolReady, false);
	assert.equal(rolledBack.rollbackActive, true);
	assert.equal(rolledBack.poolConcurrency, 1);
	assert.equal(rolledBack.rollbackLatchPath, null);

	// The legacy name the agent-model hook still writes holds the pool at C=1 too.
	const legacyDir = kitTemp.makeTemp('recall-pool-rb-legacy-');
	fs.writeFileSync(path.join(legacyDir, 'evt-0418-recall-rollback.json'), JSON.stringify({ reason: 'owner rollback to C=1', createdAt: '2026-12-19T12:00:00.000Z', ownerConfirmed: true }));
	assert.equal(evaluateRecallPoolSoak({ poolRuns: tenRuns, canaryResults: ALL_CANARIES, commonDir: legacyDir, ownerApproved: true }).poolConcurrency, 1);

	// R1 P1: readRecallPoolSoakRows + canonical SHA-256 verification rejects tampered rowSha256.
	const soakDir = kitTemp.makeTemp('recall-pool-read-');
	const soakFile = path.join(soakDir, RECALL_POOL_SOAK_BASENAME);
	for (let i = 1; i <= 10; i++) {
		const w = emitRecallPoolSoakRow({ at: '2026-12-19T12:00:00.000Z', runId: `disk-${i}`, canary: false, concurrency: 4, aimdMin: 4, races: 0, blockedPrompts: 0, phantomCalls: 0, leaks: 0, w13Coverage: 1 }, { file: soakFile, env: { NODE_TEST_CONTEXT: '1' } });
		assert.equal(w.ok, true);
	}
	const loaded = readRecallPoolSoakRows(soakFile);
	assert.equal(loaded.ok, true);
	assert.equal(loaded.rows.length, 10);
	const fromDisk = evaluateRecallPoolSoak({ poolRuns: loaded.rows, canaryResults: ALL_CANARIES, ownerApproved: true });
	assert.equal(fromDisk.poolReady, true);
	assert.equal(fromDisk.poolConcurrency, RECALL_POOL_GRADUATED_CONCURRENCY);
	// Tampering rowSha256 fails verification.
	const tampered = loaded.rows.map((r, idx) => (idx === 0 ? { ...r, rowSha256: 'f'.repeat(64) } : r));
	assert.equal(evaluateRecallPoolSoak({ poolRuns: tampered, canaryResults: ALL_CANARIES, ownerApproved: true }).poolReady, false);
});

// why: catches the soak file moving back out from under the kit- fence, or an environment variable choosing the file the soak is judged from (#193 P2-5)
test('U10 the soak rows go to <git-common>/kit-shadow-intake-150-recall-pool.jsonl and KIT_RECALL_POOL_SOAK_FILE is locked', () => {
	assert.equal(RECALL_POOL_SOAK_BASENAME, 'kit-shadow-intake-150-recall-pool.jsonl');
	assert.match(RECALL_POOL_SOAK_BASENAME, /^kit-/i, 'the edit fence holds /^kit-/i names');
	const etaCfg = JSON.parse(fs.readFileSync('kit.config.json', 'utf8')).etaGate;
	assert.equal(ETA_GATE_SOAK_BASENAME, 'kit-shadow-intake-193-eta-gate.jsonl');
	assert.equal(etaCfg.soakFile, ETA_GATE_SOAK_BASENAME, 'the eta gate soak file in the config is the one the gate names');
	const common = kitTemp.makeTemp('recall-pool-name-');
	const redirected = path.join(common, 'elsewhere.jsonl');
	const row = { at: '2026-12-19T12:00:00.000Z', runId: 'lock-1', canary: false, concurrency: 8, aimdMin: 8, races: 0, blockedPrompts: 0, phantomCalls: 0, leaks: 0, w13Coverage: 1 };
	const res = emitRecallPoolSoakRow(row, { commonDir: common, env: { KIT_RECALL_POOL_SOAK_EMIT: '1', KIT_RECALL_POOL_SOAK_FILE: redirected } });
	assert.equal(res.ok, true, res.error);
	assert.equal(res.file, path.join(common, RECALL_POOL_SOAK_BASENAME));
	assert.equal(fs.existsSync(redirected), false, 'the environment variable did not pick the file');
	// The variable alone no longer opts a test run into writing.
	const skipped = emitRecallPoolSoakRow(row, { commonDir: common, env: { NODE_TEST_CONTEXT: '1', KIT_RECALL_POOL_SOAK_FILE: redirected } });
	assert.equal(skipped.skipped, true);
	assert.equal(fs.existsSync(redirected), false);
});

// why: catches a graduation that a missing, forged or unsigned receipt could still pass, and the S1b unique-commit floor (#194 S1b)
test('U10 evaluateRecallPoolSoak holds the pool unless a named graduation receipt verifies (HMAC, 10 unique commits)', async () => {
	assert.equal(fs.existsSync(path.join(KIT, 'user', 'kit-tools', 'shadow-graduation.mjs')), true, 'shadow-graduation.mjs exists');
	const { signGraduationReceipt, buildGraduationReceipt } = await import('../user/kit-tools/shadow-graduation.mjs');
	const key = Buffer.from('u10-test-signing-key-material-0123456789');
	const tenRuns = Array.from({ length: 10 }, (_, i) => makeCleanRun(i + 1));
	const dir = kitTemp.makeTemp('recall-pool-receipt-');
	const unsigned = path.join(dir, 'none.json');
	const denied = evaluateRecallPoolSoak({ poolRuns: tenRuns, canaryResults: ALL_CANARIES, ownerApproved: true, graduationReceiptFile: unsigned, receiptKey: key });
	assert.equal(denied.poolReady, false, 'a receipt that is not there is a DENY');
	assert.equal(denied.signedReceipt.ok, false);
	assert.ok(denied.poolFaults.some((m) => /signed graduation receipt/.test(m)));
	const receipt = buildGraduationReceipt({ gateId: RECALL_POOL_SOAK_FILE, runs: 10, passedRuns: 10, consecutiveClean: 10, rowSha256: 'a'.repeat(64), graduatedAt: '2026-12-25T00:00:00.000Z' });
	let signed;
	try { signed = signGraduationReceipt(receipt, key, 10); } catch (e) { signed = null; assert.fail(`the receipt did not sign: ${e.message}`); }
	const file = path.join(dir, 'good.json');
	fs.writeFileSync(file, JSON.stringify(signed));
	const good = evaluateRecallPoolSoak({ poolRuns: tenRuns, canaryResults: ALL_CANARIES, ownerApproved: true, graduationReceiptFile: file, receiptKey: key });
	assert.equal(good.poolReady, true, good.poolFaults.join('; '));
	assert.deepEqual(good.signedReceipt, { ok: true, verdict: 'ALLOW' });
	const forged = path.join(dir, 'forged.json');
	fs.writeFileSync(forged, JSON.stringify({ ...signed, hmac: 'e'.repeat(64) }));
	assert.equal(evaluateRecallPoolSoak({ poolRuns: tenRuns, canaryResults: ALL_CANARIES, ownerApproved: true, graduationReceiptFile: forged, receiptKey: key }).poolReady, false);
	assert.throws(() => signGraduationReceipt(receipt, key, 9), /at least 10 unique/);
});
