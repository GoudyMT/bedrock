#!/usr/bin/env node
// Intake #150 Step 2 Golden Path (P3 + P7): 1-command model-agnostic recall orchestrator (0 taps).
// Wires Stage-0 base+control pre-warm (resolveBaseReuse <= 24h, 1/1 and 1/2 only) and Post-Draft-CI
// candidate overlap keyed on gradedTreeHash, enforcing K198 (5 runs, 2 blind scorers, fail-side-only
// exact curtailment) and Intake #156 persistent Trip-Latch.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  POOL_CONCURRENCY_DEFAULT,
  POOL_CONCURRENCY_MAX,
  aimdStepDown,
  checkHeadCiGreenForRecall,
  preflightOnly,
  createPoolWorker,
  inspectTripLatch,
  reserveQuota,
  resolveDayCap,
  shouldCurtailWordingFailSide,
  tripLatchFileFor,
} from './recall.mjs';
import {
  RUNS,
  SCORERS,
  createBlindScorerWorker,
  overlapBlindScorers,
  planStage0BaseReuse,
  writeBaseCacheEntry,
} from './recall-score.mjs';

const KIT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export const STAGE0_BASE_CTRL_CALLS = 276;
// #193: one kit-* name straight under the git common folder (the edit fence holds /^kit-/i); recall-gate reads the same file.
export const RECALL_POOL_SHADOW_FILE = 'kit-shadow-intake-150-recall-pool.jsonl';
const SHADOW_MAX_BYTES = 400;

// Every folder on the way down must be a real folder: a link or junction in any ancestor is refused, so a shadow row is
// never written through one.
function ensurePlainDir(dir) {
  const abs = path.resolve(dir);
  const parsed = path.parse(abs);
  const parts = abs.slice(parsed.root.length).split(/[\\/]+/).filter(Boolean);
  let cur = parsed.root;
  for (const part of parts) {
    cur = path.join(cur, part);
    if (process.platform === 'darwin' && (cur === '/var' || cur === '/tmp' || cur === '/etc')) continue;
    const st = fs.lstatSync(cur, { throwIfNoEntry: false });
    if (st) {
      if (st.isSymbolicLink() || !st.isDirectory()) return false;
    } else {
      try { fs.mkdirSync(cur, { mode: 0o700 }); } catch (e) { if (!e || e.code !== 'EEXIST') throw e; }
      const post = fs.lstatSync(cur);
      if (post.isSymbolicLink() || !post.isDirectory()) return false;
    }
  }
  return true;
}

/**
 * Emits one kit-shadow-intake-150-recall-pool row (<= 400 B pure ASCII, rowSha256, lstatSync nlink===1, 0o600, rollbackLatchPath: null).
 * #193 P2-7: the row carries the soak fields (canary, aimdMin, races, blockedPrompts, phantomCalls, leaks, w13Coverage) and its
 * rowSha256 is the one recall-gate recomputes, so the soak can count it. w13Coverage defaults to 0 (not measured): a caller
 * that did not measure it never makes a clean run.
 * Fail-open: any fault comes back as { ok: false, hookFault: true } and never throws into the orchestrator.
 */
export function emitPoolOrchestrateShadowRow(opts = {}) {
  try {
    return writePoolOrchestrateShadowRow(opts);
  } catch (e) {
    return { ok: false, hookFault: true, exitCode: 2, error: `${RECALL_POOL_SHADOW_FILE} could not be written (${(e && e.code) || 'error'})` };
  }
}

function writePoolOrchestrateShadowRow({
  commonDir,
  runId = '',
  provider = 'anthropic',
  model = 'claude-sonnet-5-5',
  concurrency = POOL_CONCURRENCY_DEFAULT,
  stage0Reused = false,
  ciTreeReused = false,
  candRuns = RUNS,
  curtailed = false,
  canary = false,
  aimdMin = null,
  races = 0,
  blockedPrompts = 0,
  phantomCalls = 0,
  leaks = 0,
  w13Coverage = 0,
  at = new Date().toISOString(),
} = {}) {
  if (!commonDir) return { ok: false, hookFault: false, error: 'missing commonDir' };
  const clean = (s, max) => String(s || '').replace(/[^\x20-\x7e]/g, '?').slice(0, max);
  const conc = Math.max(1, Math.min(POOL_CONCURRENCY_MAX, Math.trunc(Number(concurrency) || POOL_CONCURRENCY_DEFAULT)));
  const num = (v) => (Number.isFinite(Number(v)) && Number(v) >= 0 ? Number(v) : 0);
  // The ten soak fields, in recall-gate's order: its recompute is JSON.stringify of exactly these.
  const soak = {
    at: clean(at, 40),
    runId: clean(runId || `orch-${process.pid}`, 48),
    canary: Boolean(canary),
    concurrency: conc,
    aimdMin: aimdMin === null ? conc : Math.max(1, Math.min(POOL_CONCURRENCY_MAX, Math.trunc(Number(aimdMin) || conc))),
    races: num(races),
    blockedPrompts: num(blockedPrompts),
    phantomCalls: num(phantomCalls),
    leaks: num(leaks),
    w13Coverage: num(w13Coverage),
  };
  const rowSha256 = crypto.createHash('sha256').update(JSON.stringify(soak), 'utf8').digest('hex');
  const line = JSON.stringify({
    ...soak,
    stage0Reused: Boolean(stage0Reused),
    ciTreeReused: Boolean(ciTreeReused),
    candRuns: Math.max(0, Math.trunc(Number(candRuns) || 0)),
    curtailed: Boolean(curtailed),
    taps: 0,
    rollbackLatchPath: null,
    rowSha256,
  });
  const bytes = Buffer.byteLength(line, 'utf8');
  if (bytes > SHADOW_MAX_BYTES || /[^\x20-\x7e]/.test(line)) {
    return { ok: false, hookFault: true, exitCode: 2, bytes, error: `${RECALL_POOL_SHADOW_FILE} row exceeds ${SHADOW_MAX_BYTES} B or is non-ASCII` };
  }
  if (!ensurePlainDir(commonDir)) {
    return { ok: false, hookFault: true, exitCode: 2, bytes, error: 'git common folder is not a plain directory' };
  }
  const file = path.join(commonDir, RECALL_POOL_SHADOW_FILE);
  const pre = fs.lstatSync(file, { throwIfNoEntry: false, bigint: true });
  if (pre && (pre.isSymbolicLink() || !pre.isFile() || pre.nlink !== 1n)) {
    return { ok: false, hookFault: true, exitCode: 2, bytes, error: `${RECALL_POOL_SHADOW_FILE} is a link, non-file, or hard-linked` };
  }
  const nof = fs.constants.O_NOFOLLOW || 0;
  const flags = pre
    ? (fs.constants.O_APPEND | fs.constants.O_WRONLY | nof)
    : (fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_APPEND | fs.constants.O_WRONLY | nof);
  const fd = fs.openSync(file, flags, 0o600);
  try {
    const fst = fs.fstatSync(fd, { bigint: true });
    if (!fst.isFile() || fst.nlink !== 1n) {
      return { ok: false, hookFault: true, exitCode: 2, bytes, error: `${RECALL_POOL_SHADOW_FILE} fstat failed` };
    }
    if (pre && (fst.dev !== pre.dev || fst.ino !== pre.ino)) {
      return { ok: false, hookFault: true, exitCode: 2, bytes, error: `${RECALL_POOL_SHADOW_FILE} changed between stat and open` };
    }
    if (!pre) {
      const post = fs.lstatSync(file, { bigint: true });
      if (post.isSymbolicLink() || post.dev !== fst.dev || post.ino !== fst.ino) {
        return { ok: false, hookFault: true, exitCode: 2, bytes, error: `${RECALL_POOL_SHADOW_FILE} changed between create and open` };
      }
    }
    fs.writeSync(fd, `${line}\n`, undefined, 'utf8');
  } finally {
    fs.closeSync(fd);
  }
  try { fs.chmodSync(file, 0o600); } catch { /* Windows best-effort */ }
  return { ok: true, file, bytes, rowSha256 };
}

const STAGE0_LOCK_TIMEOUT_MS = 10000;
const STAGE0_LOCK_BREAK_MS = 30000;

function pidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try { process.kill(pid, 0); return true; } catch (e) { return Boolean(e) && e.code === 'EPERM'; }
}

async function withBaseCacheLock(commonDir, fn) {
  if (!commonDir) return fn();
  const file = path.join(commonDir, 'kit-recall-base-cache.lock');
  const mine = { pid: process.pid, token: crypto.randomBytes(8).toString('hex') };
  const deadline = Date.now() + STAGE0_LOCK_TIMEOUT_MS;
  for (;;) {
    try {
      const fd = fs.openSync(file, 'wx', 0o600);
      try { fs.writeSync(fd, JSON.stringify(mine)); } finally { fs.closeSync(fd); }
      break;
    } catch (e) {
      if (e.code !== 'EEXIST') throw Object.assign(new Error(`base cache lock cannot be taken (${e.code || 'error'})`), { exitCode: 2, hookFault: true });
      const st = (() => { try { return fs.lstatSync(file); } catch { return null; } })();
      if (st && !st.isFile()) throw Object.assign(new Error('base cache lock is not a plain file'), { exitCode: 2, hookFault: true });
      if (st && Date.now() - st.mtimeMs > STAGE0_LOCK_BREAK_MS) {
        // Stale by age is not dead: a slow holder that still runs keeps its lock. A corrupt lock names no holder.
        let holder = null;
        try { holder = JSON.parse(fs.readFileSync(file, 'utf8')); } catch { /* a corrupt lock is no holder */ }
        if (!(holder && pidAlive(holder.pid))) {
          try { fs.unlinkSync(file); } catch { /* raced */ }
          continue;
        }
      }
      if (Date.now() >= deadline) throw new Error('base cache lock timed out');
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 25);
    }
  }
  try { return await fn(); } finally {
    try {
      const now = JSON.parse(fs.readFileSync(file, 'utf8'));
      if (now.pid === mine.pid && now.token === mine.token) fs.unlinkSync(file);
    } catch { /* gone */ }
  }
}

/**
 * Intake #150 P3: Stage-0 base+control pre-warm using resolveBaseReuse (<=24h, 1/1 and 1/2 only, no 1/3).
 * Uses an exclusive lock around cache read-modify-write and meters cache misses through reserveQuota.
 */
export async function runStage0Prewarm({
  commonDir,
  kitDir = KIT,
  baseSha,
  headSha = null,
  gradedTreeHash = null,
  seatHash,
  nowMs = Date.now(),
  cycleMs = 0,
  dayCap = null,
  executeBaseControl = null,
  cacheFile = null,
} = {}) {
  try {
    return await withBaseCacheLock(commonDir, async () => {
      const plan = planStage0BaseReuse({ commonDir, baseSha, seatHash, nowMs, cycleMs, file: cacheFile });
      if (!plan.ok) {
        return { ok: false, reused: false, skippedCalls: 0, exitCode: plan.exitCode, hookFault: plan.hookFault, error: plan.error };
      }
      if (plan.hit) {
        const nextEntry = {
          ...plan.entry,
          uses: (Number(plan.entry?.uses) || 0) + 1,
          lastUsedMs: nowMs,
        };
        writeBaseCacheEntry(commonDir, nextEntry, { file: cacheFile });
        return {
          ok: true,
          reused: true,
          skippedCalls: Number(plan.entry?.calls) || STAGE0_BASE_CTRL_CALLS,
          useIndex: plan.reuse.useIndex,
          entry: nextEntry,
        };
      }
      if (typeof executeBaseControl !== 'function') {
        return { ok: false, reused: false, skippedCalls: 0, error: 'executeBaseControl callback required on Stage-0 cache miss' };
      }
      if (commonDir) {
        const quota = reserveQuota(commonDir, {
          plannedCalls: STAGE0_BASE_CTRL_CALLS,
          headSha: headSha || baseSha,
          gradedTreeHash,
          arm: 'base',
          fullSweep: false,
          nowMs,
          kitDir,
          dayCap,
        });
        if (!quota.ok) {
          return { ok: false, reused: false, skippedCalls: 0, code: quota.code, exitCode: 1, hookFault: false, error: quota.detail };
        }
      }
      const result = await executeBaseControl({ baseSha, seatHash, nowMs });
      // Count the creating build as use 1 so 1 same-day reuse = 2/2 and a 3rd build misses (no 1/3).
      const freshEntry = {
        baseSha,
        seatHash,
        whenMs: nowMs,
        uses: 1,
        calls: Number(result?.calls) || STAGE0_BASE_CTRL_CALLS,
        baseRuns: Array.isArray(result?.baseRuns) ? result.baseRuns : [],
        controlRuns: Array.isArray(result?.controlRuns) ? result.controlRuns : [],
      };
      writeBaseCacheEntry(commonDir, freshEntry, { file: cacheFile });
      return {
        ok: true,
        reused: false,
        skippedCalls: 0,
        useIndex: 1,
        entry: freshEntry,
      };
    });
  } catch (e) {
    if (e && e.hookFault) {
      return { ok: false, reused: false, skippedCalls: 0, exitCode: e.exitCode || 2, hookFault: true, error: e.message };
    }
    throw e;
  }
}

/**
 * Intake #150 P3 + P7 + Intake #156: 1-command model-agnostic recall orchestration (0 taps).
 * Enforces K198 5-run bar (no pass-side curtailment), persistent Trip-Latch, Stage-0 base+control reuse,
 * gradedTreeHash-keyed C1 CI guard, AIMD pool step-down on 429, and overlapped blind scorers.
 */
export async function orchestrateRecall({
  commonDir,
  kitDir = KIT,
  baseSha,
  headSha,
  gradedTreeHash,
  ciTreeHash = null,
  seatHash,
  provider = 'anthropic',
  model = 'claude-sonnet-5-5',
  effort = 'medium',
  concurrency = POOL_CONCURRENCY_DEFAULT,
  canary = false,
  w13Coverage = 0,
  candRunCount = RUNS,
  plannedCallsPerRun = 29,
  nowMs = Date.now(),
  cycleMs = 0,
  ciStatus = null,
  ciRun = null,
  executeBaseControl = null,
  executeCandArm = null,
  scorers = null,
  runId = null,
} = {}) {
  // NG #307: never allow pass-side < 5-run curtailment.
  if (!Number.isInteger(candRunCount) || candRunCount < RUNS) {
    throw new Error(`orchestrateRecall: K198 requires at least ${RUNS} runs on pass side (got ${candRunCount})`);
  }
  if (scorers !== null && (!Array.isArray(scorers) || scorers.length !== SCORERS)) {
    throw new Error(`orchestrateRecall: scorers must be null or an array of exactly ${SCORERS} blind scorers`);
  }

  // Intake #156: block immediately if persistent Trip-Latch is tripped or faulted.
  if (commonDir) {
    const latch = inspectTripLatch(tripLatchFileFor(commonDir));
    if (latch.hookFault) {
      return { ok: false, code: 'TRIP_LATCH_FAULT', exitCode: 2, hookFault: true, error: latch.error, taps: 0 };
    }
    if (latch.tripped) {
      return { ok: false, code: 'TRIP_LATCH', exitCode: 1, hookFault: false, error: latch.reason || 'recall trip latch is active', taps: 0 };
    }
  }

  const dayCap = resolveDayCap(kitDir);

  // Post-Draft-CI C1 guard keyed on gradedTreeHash so doc-only U4 commits do not invalidate green CI.
  // #210 R2: the reuse also binds ciTreeHash (the whole tree incl. VERSION and docs/builds/**); none given means no reuse.
  const ci = checkHeadCiGreenForRecall({
    headSha,
    gradedTreeHash,
    ciTreeHash,
    cwd: kitDir,
    commonDir,
    run: ciRun,
    ciStatus,
    nowMs,
  });
  if (!ci.ok) {
    return { ok: false, code: ci.code || 'CI_NOT_GREEN', exitCode: ci.exitCode || 1, hookFault: Boolean(ci.hookFault), error: ci.error, taps: 0 };
  }

  // Stage-0 base+control pre-warm (<= 24h reuse for 1/1 and 1/2 only).
  let stage0 = { ok: true, reused: false, skippedCalls: 0 };
  if (baseSha && seatHash && commonDir) {
    stage0 = await runStage0Prewarm({ commonDir, kitDir, baseSha, headSha, gradedTreeHash, seatHash, nowMs, cycleMs, dayCap, executeBaseControl });
    if (!stage0.ok) {
      return { ok: false, code: stage0.code || 'STAGE0_FAIL', exitCode: stage0.exitCode || 1, hookFault: Boolean(stage0.hookFault), error: stage0.error, taps: 0 };
    }
  }

  if (typeof executeCandArm !== 'function') {
    throw new Error('orchestrateRecall: executeCandArm callback is required');
  }

  // Meter planned candidate calls through reserveQuota (enforcing HEAD_BURN_CAP=400, DAY_CAP, and Trip-Latch).
  const perRunCalls = Math.max(1, Math.trunc(Number(plannedCallsPerRun) || 29));
  if (commonDir) {
    try {
      const q = reserveQuota(commonDir, {
        plannedCalls: candRunCount * perRunCalls,
        headSha,
        gradedTreeHash,
        arm: 'cand',
        fullSweep: true,
        nowMs,
        kitDir,
        dayCap,
      });
      if (!q.ok) {
        return { ok: false, code: q.code, exitCode: 1, hookFault: false, error: q.detail, taps: 0 };
      }
    } catch (e) {
      if (e && e.hookFault) return { ok: false, code: 'QUOTA_FAULT', exitCode: 2, hookFault: true, error: e.message, taps: 0 };
      throw e;
    }
  }

  const worker = createPoolWorker({ provider, model, effort, execute: executeCandArm });
  let limit = Math.max(1, Math.min(POOL_CONCURRENCY_MAX, Math.trunc(Number(concurrency) || POOL_CONCURRENCY_DEFAULT)));
  const candRuns = [];
  let tier0FailCount = 0;
  let curtailed = false;
  let curtailReason = null;

  // Execute candidate runs with AIMD 429 step-down (metering retries via reserveQuota) and fail-side-only exact curtailment (t0_fails >= 3).
  for (let i = 0; i < candRunCount; i += limit) {
    if (curtailed) break;
    const batch = [];
    for (let j = i; j < Math.min(candRunCount, i + limit); j += 1) {
      batch.push(
        worker.execute({ runIndex: j, provider: worker.provider, model: worker.model, effort: worker.effort, headSha, gradedTreeHash })
          .catch((err) => {
            if (err && err.rateLimited) {
              limit = aimdStepDown(limit);
              if (commonDir) {
                let rq;
                try {
                  rq = reserveQuota(commonDir, {
                    plannedCalls: perRunCalls,
                    headSha,
                    gradedTreeHash,
                    arm: 'cand',
                    fullSweep: false,
                    nowMs,
                    kitDir,
                    dayCap,
                  });
                } catch (e) {
                  if (e && e.hookFault) throw Object.assign(new Error(e.message), { retryResult: { ok: false, code: 'QUOTA_FAULT', exitCode: 2, hookFault: true, error: e.message, taps: 0 } });
                  throw e;
                }
                if (!rq.ok) throw Object.assign(new Error(rq.detail), { retryResult: { ok: false, code: rq.code, exitCode: 1, hookFault: false, error: rq.detail, taps: 0 } });
              }
              return worker.execute({ runIndex: j, provider: worker.provider, model: worker.model, effort: worker.effort, headSha, gradedTreeHash });
            }
            throw err;
          }),
      );
    }
    let done;
    try {
      done = await Promise.all(batch);
    } catch (err) {
      if (err && err.retryResult) return err.retryResult;
      throw err;
    }
    for (const item of done) {
      candRuns.push(item);
      if (Number(item?.tier0Fails || 0) > 0) tier0FailCount += 1;
      const check = shouldCurtailWordingFailSide({ tier0FailCount });
      if (check.curtail) {
        curtailed = true;
        curtailReason = check.reason;
        break;
      }
    }
  }

  let scoring = null;
  if (Array.isArray(scorers) && candRuns.length > 0) {
    const wrapped = scorers.map((s) => createBlindScorerWorker(s));
    async function* armStream() {
      for (const item of candRuns) yield item;
    }
    scoring = await overlapBlindScorers({ armStream: armStream(), scorers: wrapped, concurrency: SCORERS });
  }

  const shadowRow = commonDir
    ? emitPoolOrchestrateShadowRow({
      commonDir,
      runId: runId || `orch-${headSha.slice(0, 8)}`,
      provider,
      model,
      concurrency: limit,
      stage0Reused: stage0.reused,
      ciTreeReused: Boolean(ci.reusedGreenTree),
      candRuns: candRuns.length,
      curtailed,
      canary,
      w13Coverage,
    })
    : { ok: true, bytes: 0 };

  return {
    ok: true,
    dayCap,
    stage0,
    ci,
    candRuns,
    curtailed,
    curtailReason,
    scoring,
    effectiveConcurrency: limit,
    taps: 0,
    shadowRow,
  };
}

export function parseOrchestrateArgs(argv = []) {
  const out = { mode: 'all', provider: 'anthropic', model: 'claude-sonnet-5-5', effort: 'medium', concurrency: POOL_CONCURRENCY_DEFAULT, dryRun: false, json: false };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === '--stage0') out.mode = 'stage0';
    else if (a === '--cand') out.mode = 'cand';
    else if (a === '--all') out.mode = 'all';
    else if (a === '--dry-run') out.dryRun = true;
    else if (a === '--json') out.json = true;
    else if (a === '--provider' && argv[i + 1]) out.provider = argv[++i];
    else if (a === '--model' && argv[i + 1]) out.model = argv[++i];
    else if (a === '--effort' && argv[i + 1]) out.effort = argv[++i];
    else if (a === '--concurrency' && argv[i + 1]) out.concurrency = Number(argv[++i]);
    else throw new Error(`unknown argument: ${a}`);
  }
  return out;
}

const realOf = (p) => { try { return fs.realpathSync(p); } catch { return path.resolve(p); } };
if (process.argv[1] && realOf(process.argv[1]) === realOf(fileURLToPath(import.meta.url))) {
  try {
    const opts = parseOrchestrateArgs(process.argv.slice(2));
    const preflight = opts.dryRun ? preflightOnly({ label: 'orchestrate-dry-run', env: process.env }) : null;
    const plan = {
      ok: preflight ? preflight.ok : true,
      ...(preflight ? { preflight } : {}),
      mode: opts.mode,
      provider: opts.provider,
      model: opts.model,
      effort: opts.effort,
      concurrency: Math.max(1, Math.min(POOL_CONCURRENCY_MAX, Math.trunc(Number(opts.concurrency) || POOL_CONCURRENCY_DEFAULT))),
      dayCap: resolveDayCap(KIT),
      taps: 0,
      dryRun: opts.dryRun,
    };
    console.log(opts.json ? JSON.stringify(plan) : `recall-orchestrate: mode=${plan.mode} seat=${plan.provider}/${plan.model}@${plan.effort} C=${plan.concurrency} dayCap=${plan.dayCap}${preflight ? ` preflight=${preflight.ok ? 'ready' : 'not ready'}` : ''}`);
    if (preflight && !preflight.ok) process.exitCode = preflight.exitCode;
  } catch (e) {
    console.error(`recall-orchestrate: ${e?.message || e}`);
    process.exitCode = 2;
  }
}
