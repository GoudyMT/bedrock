import { test } from './harness.mjs';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const kitTemp = require('../project/.claude/kit-temp.cjs');
kitTemp.sessionRoot();

const ORCH_MOD = new URL('../scripts/recall-orchestrate.mjs', import.meta.url).href;
const RECALL_MOD = new URL('../scripts/recall.mjs', import.meta.url).href;
const SCORE_MOD = new URL('../scripts/recall-score.mjs', import.meta.url).href;

// why: catches Stage-0 base+control pre-warm failing to reuse <=24h base cache (1/1 and 1/2 only, no 1/3) or leaking symlinks
test('U10 Stage-0 base+control pre-warm reuses <=24h cache for 1/1 and 1/2 only and fails closed on symlink', async () => {
  assert.ok(fs.existsSync(path.resolve('scripts/recall-orchestrate.mjs')), 'recall-orchestrate.mjs exists');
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
  assert.ok(fs.existsSync(path.resolve('scripts/recall-orchestrate.mjs')), 'recall-orchestrate.mjs exists');
  const orch = await import(ORCH_MOD);
  const recall = await import(RECALL_MOD);
  const commonDir = kitTemp.makeTemp('u10-orch-');
  const headA = '1'.repeat(40);
  const headB = '2'.repeat(40);
  const treeHash = 'c'.repeat(64);
  const ciTree = '9'.repeat(64);
  const baseSha = 'd'.repeat(40);
  const seatHash = 'e'.repeat(64);
  const nowMs = Date.parse('2026-12-20T12:00:00Z');

  // Seed green CI for headA + treeHash, then verify headB with same treeHash passes C1 CI guard without live gh call
  const ciSeed = recall.checkHeadCiGreenForRecall({
    headSha: headA,
    gradedTreeHash: treeHash,
    ciTreeHash: ciTree,
    commonDir,
    ciStatus: { green: true, conclusion: 'success' },
    nowMs,
  });
  assert.equal(ciSeed.ok, true);

  const ciReuse = recall.checkHeadCiGreenForRecall({
    headSha: headB,
    gradedTreeHash: treeHash,
    ciTreeHash: ciTree,
    commonDir,
    run: () => ({ status: 1, stdout: '', stderr: 'offline' }),
    nowMs: nowMs + 5 * 60 * 1000,
  });
  assert.equal(ciReuse.ok, true, 'same gradedTreeHash reuses green CI across doc-only headSha bump');
  assert.equal(ciReuse.reusedGreenTree, true);
  assert.equal(ciReuse.matchedCiTreeHash, ciTree);

  // Different gradedTreeHash must fail closed when live CI is not green
  const ciMiss = recall.checkHeadCiGreenForRecall({
    headSha: headB,
    gradedTreeHash: 'f'.repeat(64),
    ciTreeHash: ciTree,
    commonDir,
    run: () => ({ status: 1, stdout: '', stderr: 'offline' }),
    nowMs: nowMs + 5 * 60 * 1000,
  });
  assert.equal(ciMiss.ok, false);
  assert.equal(ciMiss.code, 'CI_NOT_GREEN');

  // #210 R2 (MF-4): the same graded files on a different whole tree (VERSION, docs/builds/**, a test-check script) is no reuse,
  // and a caller that gives no ciTreeHash gets no reuse at all.
  const ciOtherTree = recall.checkHeadCiGreenForRecall({
    headSha: headB,
    gradedTreeHash: treeHash,
    ciTreeHash: '8'.repeat(64),
    commonDir,
    run: () => ({ status: 1, stdout: '', stderr: 'offline' }),
    nowMs: nowMs + 5 * 60 * 1000,
  });
  assert.deepEqual([ciOtherTree.ok, ciOtherTree.code, ciOtherTree.reusedGreenTree], [false, 'CI_NOT_GREEN', false], 'a different ciTreeHash is no reuse');
  const ciNoTree = recall.checkHeadCiGreenForRecall({
    headSha: headB,
    gradedTreeHash: treeHash,
    commonDir,
    run: () => ({ status: 1, stdout: '', stderr: 'offline' }),
    nowMs: nowMs + 5 * 60 * 1000,
  });
  assert.deepEqual([ciNoTree.ok, ciNoTree.code], [false, 'CI_NOT_GREEN'], 'no ciTreeHash is no reuse');

  // Full orchestration run with 5 candidate runs, overlapped blind scorers, 0 taps, model-agnostic worker
  let scorerCalls = 0;
  const res = await orch.orchestrateRecall({
    commonDir,
    baseSha,
    headSha: headB,
    gradedTreeHash: treeHash,
    ciTreeHash: ciTree,
    seatHash,
    provider: 'anthropic',
    model: 'claude-sonnet-5-5',
    effort: 'medium',
    concurrency: 4,
    w13Coverage: 1,
    nowMs: nowMs + 6 * 60 * 1000,
    ciRun: () => ({ status: 1, stdout: '', stderr: 'offline' }),
    executeBaseControl: async () => ({ baseRuns: ['b1', 'b2', 'b3', 'b4', 'b5'], controlRuns: ['c1', 'c2', 'c3', 'c4', 'c5'], calls: 276 }),
    executeCandArm: async ({ runIndex, model }) => ({ arm: `cand-${runIndex + 1}`, runId: `r-${runIndex + 1}`, model, tier0Fails: 0, calls: 29 }),
    scorers: [
      { provider: 'anthropic', model: 'claude-sonnet-5-5', effort: 'medium', execute: async () => { scorerCalls += 1; return { score: 15 }; } },
      { provider: 'anthropic', model: 'claude-sonnet-5-5', effort: 'medium', execute: async () => { scorerCalls += 1; return { score: 15 }; } },
    ],
  });
  assert.equal(res.ok, true);
  assert.equal(res.candRuns.length, 5, 'K198 requires all 5 candidate runs on pass side');
  assert.equal(res.curtailed, false);
  assert.equal(res.taps, 0);
  assert.equal(scorerCalls, 10, '2 blind scorers x 5 candidate runs');
  assert.equal(res.shadowRow.ok, true);
  assert.ok(res.shadowRow.bytes <= 400);
  assert.equal(res.ci.reusedGreenTree, true, 'the orchestrator reused green CI on the bound whole tree');

  // #193 P2-7: the shadow row sits under the kit- fence, carries the soak fields, and is bound the way recall-gate recomputes it.
  const gate = await import(new URL('../scripts/recall-gate.mjs', import.meta.url).href);
  assert.equal(orch.RECALL_POOL_SHADOW_FILE, gate.RECALL_POOL_SOAK_BASENAME, 'one file for the writer and the soak reader');
  assert.match(orch.RECALL_POOL_SHADOW_FILE, /^kit-/i);
  const soak = gate.readRecallPoolSoakRows(path.join(commonDir, orch.RECALL_POOL_SHADOW_FILE));
  assert.equal(soak.ok, true);
  assert.equal(soak.rows.length, 1);
  const rowDoc = soak.rows[0];
  assert.equal(rowDoc.canary, false);
  assert.equal(rowDoc.w13Coverage, 1);
  assert.equal(rowDoc.rollbackLatchPath, null);
  const soakBody = { at: rowDoc.at, runId: rowDoc.runId, canary: rowDoc.canary, concurrency: rowDoc.concurrency, aimdMin: rowDoc.aimdMin, races: rowDoc.races, blockedPrompts: rowDoc.blockedPrompts, phantomCalls: rowDoc.phantomCalls, leaks: rowDoc.leaks, w13Coverage: rowDoc.w13Coverage };
  assert.equal(rowDoc.rowSha256, crypto.createHash('sha256').update(JSON.stringify(soakBody), 'utf8').digest('hex'), 'bound as recall-gate recomputes it');
  assert.equal(fs.existsSync(path.join(commonDir, 'shadow', 'shadow-intake-150-recall-pool.jsonl')), false, 'nothing under the old pool shadow path');
  const ev = gate.evaluateRecallPoolSoak({ poolRuns: [rowDoc], canaryResults: {}, commonDir: null });
  assert.equal(ev.cleanRuns, 1, 'recall-gate counts the orchestrator row as a clean run');
  // A caller that did not measure W13 coverage never makes a clean run (default 0).
  const unmeasuredDir = kitTemp.makeTemp('u10-orch-w13-');
  const unmeasured = orch.emitPoolOrchestrateShadowRow({ commonDir: unmeasuredDir, runId: 'w13-none' });
  assert.equal(unmeasured.ok, true);
  const unmeasuredRows = gate.readRecallPoolSoakRows(path.join(unmeasuredDir, orch.RECALL_POOL_SHADOW_FILE)).rows;
  assert.equal(unmeasuredRows[0].w13Coverage, 0);
  assert.equal(gate.evaluateRecallPoolSoak({ poolRuns: unmeasuredRows, canaryResults: {}, commonDir: null }).cleanRuns, 0);
  // A canary row is never a real run.
  const canaryDir = kitTemp.makeTemp('u10-orch-canary-');
  orch.emitPoolOrchestrateShadowRow({ commonDir: canaryDir, runId: 'canary-1', canary: true, w13Coverage: 1 });
  const canaryRows = gate.readRecallPoolSoakRows(path.join(canaryDir, orch.RECALL_POOL_SHADOW_FILE)).rows;
  assert.equal(canaryRows[0].canary, true);
  assert.equal(gate.evaluateRecallPoolSoak({ poolRuns: canaryRows, canaryResults: {}, commonDir: null }).totalRealRuns, 0);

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
  recall.checkHeadCiGreenForRecall({ headSha: headB, gradedTreeHash: treeHash, ciTreeHash: ciTree, commonDir: quotaCommon, ciStatus: { green: true, conclusion: 'success' }, nowMs });
  fs.writeFileSync(path.join(quotaCommon, 'kit-recall-quota.json'), JSON.stringify({ calls: [{ at: nowMs - 1000, n: 350, headSha: headB, gradedTreeHash: treeHash }], failedHeads: [] }));
  let unmeteredRan = false;
  const overQuota = await orch.orchestrateRecall({
    commonDir: quotaCommon,
    headSha: headB,
    gradedTreeHash: treeHash,
    ciTreeHash: ciTree,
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
  recall.checkHeadCiGreenForRecall({ headSha: headB, gradedTreeHash: treeHash, ciTreeHash: ciTree, commonDir: retryCommon, ciStatus: { green: true, conclusion: 'success' }, nowMs });
  const retryFault = await orch.orchestrateRecall({
    commonDir: retryCommon,
    headSha: headB,
    gradedTreeHash: treeHash,
    ciTreeHash: ciTree,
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

// why: catches a green-CI cache that outlives 24h, hides a red check, or trusts a row nobody bound to its own fields
test('kit-recall-ci-green cache expires after 24h, never overrides explicit red CI, and rejects a tampered or unbound row', async () => {
  const recall = await import(RECALL_MOD);
  const cacheName = recall.CI_GREEN_CACHE_FILE;
  assert.equal(cacheName, 'kit-recall-ci-green.json');
  const DAY_MS = 24 * 60 * 60 * 1000;
  const headA = '1'.repeat(40);
  const headB = '2'.repeat(40);
  const tree = 'c'.repeat(64);
  const ciTree = '9'.repeat(64);
  const nowMs = Date.parse('2026-12-20T12:00:00Z');
  const offline = () => ({ status: 1, stdout: '', stderr: 'offline' });
  const boundSha = (row) => crypto.createHash('sha256').update(JSON.stringify({ at: row.at, ciTreeHash: row.ciTreeHash ?? null, gradedTreeHash: row.gradedTreeHash, headSha: row.headSha })).digest('hex');

  const seeded = (label) => {
    const commonDir = kitTemp.makeTemp(`u10-ci-cache-${label}-`);
    const seed = recall.checkHeadCiGreenForRecall({ headSha: headA, gradedTreeHash: tree, ciTreeHash: ciTree, commonDir, ciStatus: { green: true, conclusion: 'success' }, nowMs });
    assert.equal(seed.ok, true, 'a green answer seeds the cache');
    return commonDir;
  };
  const readCache = (commonDir) => JSON.parse(fs.readFileSync(path.join(commonDir, cacheName), 'utf8'));
  const writeCache = (commonDir, doc) => fs.writeFileSync(path.join(commonDir, cacheName), `${JSON.stringify(doc)}\n`);
  const reuse = (commonDir, atMs, extra = {}) => recall.checkHeadCiGreenForRecall({ headSha: headB, gradedTreeHash: tree, ciTreeHash: ciTree, commonDir, run: offline, nowMs: atMs, ...extra });

  // >24h expiry: the cache is good for exactly 24h and not a millisecond longer, and never from the future.
  const aged = seeded('aged');
  const edge = reuse(aged, nowMs + DAY_MS);
  assert.deepEqual([edge.ok, edge.reusedGreenTree], [true, true], 'at 24h the cache still holds');
  const stale = reuse(aged, nowMs + DAY_MS + 1);
  assert.deepEqual([stale.ok, stale.code, stale.reusedGreenTree, stale.hookFault], [false, 'CI_NOT_GREEN', false, false], 'past 24h the stale cache is refused');
  assert.equal(reuse(aged, nowMs + 3 * DAY_MS).ok, false, 'days later it stays refused');
  assert.equal(reuse(aged, nowMs - 1000).ok, false, 'a cache stamped in the future is not trusted');

  // A different gradedTreeHash never reuses the cache, however fresh.
  const otherTree = recall.checkHeadCiGreenForRecall({ headSha: headB, gradedTreeHash: 'f'.repeat(64), ciTreeHash: ciTree, commonDir: aged, run: offline, nowMs: nowMs + 1000 });
  assert.deepEqual([otherTree.ok, otherTree.code], [false, 'CI_NOT_GREEN']);

  // #210 R2: the same graded tree on a different whole tree (an edited VERSION, docs/builds/** or test-check script) never reuses it.
  const otherCi = reuse(aged, nowMs + 1000, { ciTreeHash: '8'.repeat(64) });
  assert.deepEqual([otherCi.ok, otherCi.code, otherCi.reusedGreenTree], [false, 'CI_NOT_GREEN', false]);
  const noCi = recall.checkHeadCiGreenForRecall({ headSha: headB, gradedTreeHash: tree, commonDir: aged, run: offline, nowMs: nowMs + 1000 });
  assert.deepEqual([noCi.ok, noCi.code], [false, 'CI_NOT_GREEN'], 'a caller with no ciTreeHash gets no reuse');
  // A green answer with no ciTreeHash writes no cache row (nothing to bind it to).
  const noWrite = kitTemp.makeTemp('u10-ci-cache-nobind-');
  recall.checkHeadCiGreenForRecall({ headSha: headA, gradedTreeHash: tree, commonDir: noWrite, ciStatus: { green: true, conclusion: 'success' }, nowMs });
  assert.equal(fs.existsSync(path.join(noWrite, cacheName)), false);
  // #215 Track B: readOnly reads the cache and writes nothing.
  const roDir = kitTemp.makeTemp('u10-ci-cache-ro-');
  const roSeed = recall.checkHeadCiGreenForRecall({ headSha: headA, gradedTreeHash: tree, ciTreeHash: ciTree, commonDir: roDir, ciStatus: { green: true, conclusion: 'success' }, nowMs, readOnly: true, recordShadow: true });
  assert.equal(roSeed.ok, true);
  assert.deepEqual(fs.readdirSync(roDir), [], 'readOnly wrote no cache and no shadow row');
  const roRead = reuse(aged, nowMs + 1000, { readOnly: true });
  assert.equal(roRead.reusedGreenTree, true, 'readOnly still reads the cache');

  // An explicit red answer is final: the fresh green cache never overrides it, from a status object or from gh check-runs.
  const red = seeded('red');
  for (const conclusion of ['failure', 'cancelled', 'timed_out', 'FAILURE']) {
    const viaStatus = recall.checkHeadCiGreenForRecall({ headSha: headB, gradedTreeHash: tree, ciTreeHash: ciTree, commonDir: red, ciStatus: { green: false, conclusion }, nowMs: nowMs + 1000 });
    assert.deepEqual([viaStatus.ok, viaStatus.code, viaStatus.reusedGreenTree], [false, 'CI_NOT_GREEN', false], `status ${conclusion}`);
    const checkRuns = JSON.stringify({ check_runs: [{ id: 1, name: 'kit-tests', status: 'completed', conclusion: conclusion.toLowerCase() }] });
    const viaGh = reuse(red, nowMs + 1000, { run: () => ({ status: 0, stdout: checkRuns, stderr: '' }) });
    assert.deepEqual([viaGh.ok, viaGh.code, viaGh.reusedGreenTree], [false, 'CI_NOT_GREEN', false], `gh ${conclusion}`);
  }
  assert.equal(reuse(red, nowMs + 1000).ok, true, 'the same cache still serves an unreachable gh, so the refusals above came from the red answer');

  // Tampered, unbound or malformed rows are never trusted.
  const bound = seeded('bound');
  const good = readCache(bound);
  assert.equal(good.rowSha256, boundSha(good), 'the seeded row is bound to its own fields');
  // Each variant would be accepted if the digest were not checked: fresh by its own stamp and for the tree it is asked about.
  const otherTreeHash = 'f'.repeat(64);
  const variants = [
    { label: 'missing rowSha256', mutate: (d) => { const { rowSha256, ...rest } = d; return rest; }, askAt: nowMs + 1000, askTree: tree },
    { label: 'numeric rowSha256', mutate: (d) => ({ ...d, rowSha256: 7 }), askAt: nowMs + 1000, askTree: tree },
    { label: 'wrong rowSha256', mutate: (d) => ({ ...d, rowSha256: 'f'.repeat(64) }), askAt: nowMs + 1000, askTree: tree },
    { label: 'edited at, old digest', mutate: (d) => ({ ...d, at: nowMs + 2 * DAY_MS - 2000 }), askAt: nowMs + 2 * DAY_MS - 1000, askTree: tree },
    { label: 'edited gradedTreeHash, old digest', mutate: (d) => ({ ...d, gradedTreeHash: otherTreeHash }), askAt: nowMs + 1000, askTree: otherTreeHash },
    { label: 'edited ciTreeHash, old digest', mutate: (d) => ({ ...d, ciTreeHash: '8'.repeat(64) }), askAt: nowMs + 1000, askTree: tree, askCi: '8'.repeat(64) },
    { label: 'pre-R2 three-field row re-bound with its three-field digest', mutate: (d) => { const old = { gradedTreeHash: d.gradedTreeHash, headSha: d.headSha, at: d.at }; return { ...old, rowSha256: crypto.createHash('sha256').update(JSON.stringify({ at: old.at, gradedTreeHash: old.gradedTreeHash, headSha: old.headSha })).digest('hex') }; }, askAt: nowMs + 1000, askTree: tree },
  ];
  for (const { label, mutate, askAt, askTree, askCi = ciTree } of variants) {
    const dir = seeded('tamper');
    writeCache(dir, mutate(readCache(dir)));
    const res = recall.checkHeadCiGreenForRecall({ headSha: headB, gradedTreeHash: askTree, ciTreeHash: askCi, commonDir: dir, run: offline, nowMs: askAt });
    assert.deepEqual([res.ok, res.code, res.reusedGreenTree], [false, 'CI_NOT_GREEN', false], label);
  }
  const garbage = seeded('garbage');
  fs.writeFileSync(path.join(garbage, cacheName), '{not json');
  assert.equal(reuse(garbage, nowMs + 1000).code, 'CI_NOT_GREEN', 'unparseable cache is no green');

  // A row an editor re-bound with the right digest is accepted, which proves the refusals above came from the binding.
  const rebound = seeded('rebound');
  const forged = { gradedTreeHash: tree, ciTreeHash: ciTree, headSha: headA, at: nowMs };
  writeCache(rebound, { ...forged, rowSha256: boundSha(forged) });
  assert.equal(reuse(rebound, nowMs + 1000).ok, true);

  // A folder where the cache file belongs is a fault, not an absence.
  const folder = kitTemp.makeTemp('u10-ci-cache-folder-');
  fs.mkdirSync(path.join(folder, cacheName));
  const fault = reuse(folder, nowMs + 1000);
  assert.deepEqual([fault.ok, fault.code, fault.exitCode, fault.hookFault], [false, 'CI_CACHE_FAULT', 2, true]);
});

// why: catches ciTreeHash drifting from the whole tree it names: VERSION and docs/builds/** must move it, prose under docs/ must not, and gradedTreeHash must stay untouched by either
test('U10 #210 ciTreeHash covers the whole tree incl. VERSION and docs/builds/**, skips docs prose, and leaves gradedTreeHash alone', async () => {
  const recall = await import(RECALL_MOD);
  assert.equal(typeof recall.ciTreeHash, 'function', 'ciTreeHash is exported');
  const { spawnSync } = await import('node:child_process');
  const dir = kitTemp.makeTemp('u10-ci-tree-');
  const git = (...a) => { const r = spawnSync('git', a, { cwd: dir, encoding: 'utf8' }); assert.equal(r.status, 0, `git ${a.join(' ')}: ${r.stderr}`); return r.stdout.trim(); };
  git('init', '-q', '-b', 'main');
  git('config', 'user.email', 'u10@example.invalid');
  git('config', 'user.name', 'u10');
  const put = (rel, text) => { fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true }); fs.writeFileSync(path.join(dir, rel), text); };
  const commit = (msg) => { git('add', '-A'); git('-c', 'commit.gpgsign=false', 'commit', '-q', '--no-verify', '-m', msg); return git('rev-parse', 'HEAD'); };
  const graded = ['docs/evals/recall-questions.md', 'docs/evals/behaviour-scenarios.json', 'rules/core.md', 'project/AGENTS.md'];
  for (const rel of graded) put(rel, `graded ${rel}\n`);
  put('VERSION', '2.6.0\n');
  put('docs/builds/2.6.0.json', '{"a":1}\n');
  put('docs/notes.md', 'prose one\n');
  put('scripts/test-check.mjs', '// one\n');
  const c0 = commit('base');
  const ci0 = recall.ciTreeHash(c0, { cwd: dir });
  assert.match(ci0, /^[0-9a-f]{64}$/);
  let g0 = null;
  try { g0 = recall.gradedTreeHash(c0, { cwd: dir }); } catch { g0 = null; }
  put('docs/notes.md', 'prose two\n');
  const c1 = commit('docs prose');
  assert.equal(recall.ciTreeHash(c1, { cwd: dir }), ci0, 'a docs prose edit costs no CI wait');
  put('VERSION', '2.6.1\n');
  const c2 = commit('version');
  const ci2 = recall.ciTreeHash(c2, { cwd: dir });
  assert.notEqual(ci2, ci0, 'VERSION moves the hash');
  put('docs/builds/2.6.0.json', '{"a":2}\n');
  const c3 = commit('build record');
  const ci3 = recall.ciTreeHash(c3, { cwd: dir });
  assert.notEqual(ci3, ci2, 'docs/builds/** moves the hash');
  put('scripts/test-check.mjs', '// two\n');
  const c4 = commit('test-check');
  assert.notEqual(recall.ciTreeHash(c4, { cwd: dir }), ci3, 'an edited CI script moves the hash');
  if (g0) assert.equal(recall.gradedTreeHash(c4, { cwd: dir }), g0, 'gradedTreeHash did not move for edits outside the graded files');
  for (const bad of ['', '-x', 'no-such-ref']) assert.throws(() => recall.ciTreeHash(bad, { cwd: dir }), /ci tree/, JSON.stringify(bad));
});
