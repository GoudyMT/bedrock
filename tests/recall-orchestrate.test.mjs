import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const kitTemp = require('../project/.claude/kit-temp.cjs');

const ORCH_MOD = new URL('../scripts/recall-orchestrate.mjs', import.meta.url).href;
const RECALL_MOD = new URL('../scripts/recall.mjs', import.meta.url).href;
const SCORE_MOD = new URL('../scripts/recall-score.mjs', import.meta.url).href;

// why: catches Stage-0 base+control pre-warm failing to reuse <=24h base cache (1/1 and 1/2 only, no 1/3) or leaking symlinks
test('U10 Stage-0 base+control pre-warm reuses <=24h cache for 1/1 and 1/2 only and fails closed on symlink', async () => {
  const orch = await import(ORCH_MOD);
  const score = await import(SCORE_MOD);
  const commonDir = kitTemp.makeTemp('u10-stage0-');
  const baseSha = 'a'.repeat(40);
  const seatHash = 'b'.repeat(64);
  const nowMs = Date.parse('2026-12-20T12:00:00Z');

  // Miss on cold cache -> runs base+control and writes cache entry
  let ranPrewarm = 0;
  const first = await orch.runStage0Prewarm({
    commonDir,
    baseSha,
    seatHash,
    nowMs,
    cycleMs: 10 * 60 * 1000,
    executeBaseControl: async () => {
      ranPrewarm += 1;
      return { baseRuns: ['b1', 'b2', 'b3', 'b4', 'b5'], controlRuns: ['c1', 'c2', 'c3', 'c4', 'c5'], calls: 276 };
    },
  });
  assert.equal(first.ok, true);
  assert.equal(first.reused, false);
  assert.equal(ranPrewarm, 1);
  assert.equal(first.skippedCalls, 0);

  // 1/2 same-day reuse (2nd build) -> hits cache, skips 276 calls
  const reuse1 = await orch.runStage0Prewarm({
    commonDir,
    baseSha,
    seatHash,
    nowMs: nowMs + 60 * 60 * 1000,
    cycleMs: 10 * 60 * 1000,
    executeBaseControl: async () => {
      ranPrewarm += 1;
      return { baseRuns: [], controlRuns: [], calls: 276 };
    },
  });
  assert.equal(reuse1.ok, true);
  assert.equal(reuse1.reused, true);
  assert.equal(reuse1.skippedCalls, 276);
  assert.equal(ranPrewarm, 1, '1/2 same-day reuse must not re-run base+control');

  // 1/3 reuse (3rd build) MUST miss (no 1/3 reuse per K198)
  const third = await orch.runStage0Prewarm({
    commonDir,
    baseSha,
    seatHash,
    nowMs: nowMs + 2 * 60 * 60 * 1000,
    cycleMs: 10 * 60 * 1000,
    executeBaseControl: async () => {
      ranPrewarm += 1;
      return { baseRuns: ['b1', 'b2', 'b3', 'b4', 'b5'], controlRuns: ['c1', 'c2', 'c3', 'c4', 'c5'], calls: 276 };
    },
  });
  assert.equal(third.ok, true);
  assert.equal(third.reused, false, '1/3 reuse must be rejected');
  assert.equal(ranPrewarm, 2);

  // Tampered base cache entry fails closed with hookFault
  const cachePath = path.join(commonDir, score.BASE_CACHE_FILE);
  const forged = JSON.parse(fs.readFileSync(cachePath, 'utf8'));
  forged.uses = 0;
  fs.writeFileSync(cachePath, JSON.stringify(forged));
  const tampered = score.readBaseCacheEntry(commonDir);
  assert.equal(tampered.ok, false);
  assert.equal(tampered.hookFault, true);
  assert.equal(tampered.exitCode, 2);

  // Direct readBaseCacheEntry fails closed on non-file / directory
  const badDir = kitTemp.makeTemp('u10-stage0-bad-');
  fs.mkdirSync(path.join(badDir, score.BASE_CACHE_FILE));
  const bad = score.readBaseCacheEntry(badDir);
  assert.equal(bad.ok, false);
  assert.equal(bad.hookFault, true);
  assert.equal(bad.exitCode, 2);
});

// why: catches orchestrator allowing pass-side <5 run curtailment, running while trip latch is tripped, or emitting malformed shadow rows
test('U10 orchestrateRecall enforces 5-run K198 bar, trip-latch block, gradedTreeHash CI overlap, and shadow row contract', async () => {
  const orch = await import(ORCH_MOD);
  const recall = await import(RECALL_MOD);
  const commonDir = kitTemp.makeTemp('u10-orch-');
  const headA = '1'.repeat(40);
  const headB = '2'.repeat(40);
  const treeHash = 'c'.repeat(64);
  const baseSha = 'd'.repeat(40);
  const seatHash = 'e'.repeat(64);
  const nowMs = Date.parse('2026-12-20T12:00:00Z');

  // Seed green CI for headA + treeHash, then verify headB with same treeHash passes C1 CI guard without live gh call
  const ciSeed = recall.checkHeadCiGreenForRecall({
    headSha: headA,
    gradedTreeHash: treeHash,
    commonDir,
    ciStatus: { green: true, conclusion: 'success' },
    nowMs,
  });
  assert.equal(ciSeed.ok, true);

  const ciReuse = recall.checkHeadCiGreenForRecall({
    headSha: headB,
    gradedTreeHash: treeHash,
    commonDir,
    run: () => ({ status: 1, stdout: '', stderr: 'offline' }),
    nowMs: nowMs + 5 * 60 * 1000,
  });
  assert.equal(ciReuse.ok, true, 'same gradedTreeHash reuses green CI across doc-only headSha bump');
  assert.equal(ciReuse.reusedGreenTree, true);

  // Different gradedTreeHash must fail closed when live CI is not green
  const ciMiss = recall.checkHeadCiGreenForRecall({
    headSha: headB,
    gradedTreeHash: 'f'.repeat(64),
    commonDir,
    run: () => ({ status: 1, stdout: '', stderr: 'offline' }),
    nowMs: nowMs + 5 * 60 * 1000,
  });
  assert.equal(ciMiss.ok, false);
  assert.equal(ciMiss.code, 'CI_NOT_GREEN');

  // Full orchestration run with 5 candidate runs, overlapped blind scorers, 0 taps, model-agnostic worker
  let scorerCalls = 0;
  const res = await orch.orchestrateRecall({
    commonDir,
    baseSha,
    headSha: headB,
    gradedTreeHash: treeHash,
    seatHash,
    provider: 'anthropic',
    model: 'claude-sonnet-5-5',
    effort: 'medium',
    concurrency: 4,
    nowMs: nowMs + 6 * 60 * 1000,
    ciRun: () => ({ status: 1, stdout: '', stderr: 'offline' }),
    executeBaseControl: async () => ({ baseRuns: ['b1', 'b2', 'b3', 'b4', 'b5'], controlRuns: ['c1', 'c2', 'c3', 'c4', 'c5'], calls: 276 }),
    executeCandArm: async ({ runIndex, model }) => ({ arm: `cand-${runIndex + 1}`, runId: `r-${runIndex + 1}`, model, tier0Fails: 0, calls: 29 }),
    scorers: [
      { provider: 'anthropic', model: 'claude-opus-5-5', effort: 'medium', execute: async () => { scorerCalls += 1; return { score: 15 }; } },
      { provider: 'anthropic', model: 'claude-opus-5-5', effort: 'medium', execute: async () => { scorerCalls += 1; return { score: 15 }; } },
    ],
  });
  assert.equal(res.ok, true);
  assert.equal(res.candRuns.length, 5, 'K198 requires all 5 candidate runs on pass side');
  assert.equal(res.curtailed, false);
  assert.equal(res.taps, 0);
  assert.equal(scorerCalls, 10, '2 blind scorers x 5 candidate runs');
  assert.equal(res.shadowRow.ok, true);
  assert.ok(res.shadowRow.bytes <= 400);

  // Pass-side <5 run override must be refused (NG #307)
  await assert.rejects(
    () => orch.orchestrateRecall({
      commonDir,
      baseSha,
      headSha: headB,
      gradedTreeHash: treeHash,
      seatHash,
      candRunCount: 3,
      nowMs: nowMs + 7 * 60 * 1000,
    }),
    /5 runs|K198/i,
  );

  // R1 P1-2: orchestrateRecall meters candidate calls through reserveQuota (trips HEAD_BURN_CAP and writes Trip-Latch)
  const quotaCommon = kitTemp.makeTemp('u10-orch-quota-');
  recall.checkHeadCiGreenForRecall({ headSha: headB, gradedTreeHash: treeHash, commonDir: quotaCommon, ciStatus: { green: true, conclusion: 'success' }, nowMs });
  fs.writeFileSync(path.join(quotaCommon, 'kit-recall-quota.json'), JSON.stringify({ calls: [{ at: nowMs - 1000, n: 350, headSha: headB, gradedTreeHash: treeHash }], failedHeads: [] }));
  let unmeteredRan = false;
  const overQuota = await orch.orchestrateRecall({
    commonDir: quotaCommon,
    headSha: headB,
    gradedTreeHash: treeHash,
    nowMs: nowMs + 1000,
    ciRun: () => ({ status: 1, stdout: '', stderr: 'offline' }),
    executeCandArm: async () => { unmeteredRan = true; return {}; },
  });
  assert.equal(overQuota.ok, false);
  assert.equal(overQuota.code, 'HEAD_BURN_CAP');
  assert.equal(unmeteredRan, false);
  assert.equal(recall.inspectTripLatch(recall.tripLatchFileFor(quotaCommon)).tripped, true, 'quota trip writes persistent Trip-Latch');

  // R2: 429 retry path catches hookFault on quota ledger and returns QUOTA_FAULT (exitCode 2, hookFault: true)
  const retryCommon = kitTemp.makeTemp('u10-orch-429-');
  recall.checkHeadCiGreenForRecall({ headSha: headB, gradedTreeHash: treeHash, commonDir: retryCommon, ciStatus: { green: true, conclusion: 'success' }, nowMs });
  const retryFault = await orch.orchestrateRecall({
    commonDir: retryCommon,
    headSha: headB,
    gradedTreeHash: treeHash,
    nowMs: nowMs + 1000,
    ciRun: () => ({ status: 1, stdout: '', stderr: 'offline' }),
    executeCandArm: async ({ runIndex }) => {
      if (runIndex === 0) {
        // Corrupt the Trip-Latch into a directory before triggering 429 retry
        fs.mkdirSync(recall.tripLatchFileFor(retryCommon));
        throw Object.assign(new Error('429 rate limited'), { rateLimited: true });
      }
      return { arm: `cand-${runIndex + 1}`, runId: `r-${runIndex + 1}`, tier0Fails: 0 };
    },
  });
  assert.deepEqual([retryFault.ok, retryFault.code, retryFault.exitCode, retryFault.hookFault], [false, 'QUOTA_FAULT', 2, true]);

  // Tripped Trip-Latch must block orchestration before executing any arm
  recall.writeTripLatch(commonDir, { code: 'DAY_CAP', reason: 'cap exceeded', headSha: headB });
  let armRan = false;
  const blocked = await orch.orchestrateRecall({
    commonDir,
    baseSha,
    headSha: headB,
    gradedTreeHash: treeHash,
    seatHash,
    nowMs: nowMs + 8 * 60 * 1000,
    executeCandArm: async () => { armRan = true; return {}; },
  });
  assert.equal(blocked.ok, false);
  assert.equal(blocked.code, 'TRIP_LATCH');
  assert.equal(armRan, false);
});
