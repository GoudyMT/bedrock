#!/usr/bin/env node
// Pilot-first recall downshift shadow/replay harness.
// Compares candidate judge/SUT verdicts against saved Opus baseline transcripts.
// Shadow-only: zero live Opus swap, zero rank-3 or K428 bends, fail-closed rollback to Opus C=1.

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

export const FALLBACK_MODEL = 'claude-opus-5-5';
export const FALLBACK_CONCURRENCY = 1;
export const MAX_ROW_BYTES = 400;

export const GRADUATION_BARS = Object.freeze({
  minAgreement: 0.85,
  maxFnDelta: 0.005,
  minPlantedT0: 2,
  minPlantedNt0: 2,
  minCleanSoak: 10,
  maxLowerTwice: 0,
});

const SECRET_RE = /(?:sk-(?:ant|proj|live|test)-[A-Za-z0-9_-]{8,}|sk-[A-Za-z0-9]{20,}|gh[psou]_[A-Za-z0-9]{16,}|github_pat_[A-Za-z0-9_]{16,}|xox[bpa]-[A-Za-z0-9-]{10,}|AIza[0-9A-Za-z_-]{16,}|AKIA[0-9A-Z]{16}|Bearer\s+[A-Za-z0-9._-]{12,}|-----BEGIN\s+[A-Z ]+-----)/;
const ASCII_RE = /^[\x20-\x7e]+$/;

/** Computes Cohen's kappa and Gwet's AC1 for binary boolean verdict pairs. */
export function computeAgreement(pairs = []) {
  if (!Array.isArray(pairs) || !pairs.length) {
    return { n: 0, po: 0, kappa: 0, ac1: 0, fnDelta: 1 };
  }
  let tp = 0, tn = 0, fp = 0, fn = 0;
  for (const row of pairs) {
    const o = Boolean(row.opus);
    const c = Boolean(row.candidate);
    if (o && c) tp += 1;
    else if (!o && !c) tn += 1;
    else if (!o && c) fp += 1;
    else fn += 1;
  }
  const n = pairs.length;
  const po = (tp + tn) / n;
  const pOpusPos = (tp + fn) / n;
  const pCandPos = (tp + fp) / n;
  const peKappa = pOpusPos * pCandPos + (1 - pOpusPos) * (1 - pCandPos);
  const kappa = peKappa >= 1 ? (po === 1 ? 1 : 0) : (po - peKappa) / (1 - peKappa);

  // Gwet's AC1 for 2 categories: Pe_AC1 = 2 * pi * (1 - pi), pi = (pOpusPos + pCandPos) / 2
  const pi = (pOpusPos + pCandPos) / 2;
  const peAc1 = 2 * pi * (1 - pi);
  const ac1 = peAc1 >= 1 ? (po === 1 ? 1 : 0) : (po - peAc1) / (1 - peAc1);

  // False-negative delta vs Opus baseline: missed catches (opus=false, candidate=true) over n
  const fnDelta = fp / n;
  return {
    n,
    po: Number(po.toFixed(6)),
    kappa: Number(kappa.toFixed(6)),
    ac1: Number(ac1.toFixed(6)),
    fnDelta: Number(fnDelta.toFixed(6)),
  };
}

/** Replays saved Opus vs candidate verdict records and summarizes agreement + planted catches. */
export function replayTranscripts(records = []) {
  const agg = computeAgreement(records);
  const plantedT0 = { caught: 0, total: 0 };
  const plantedNt0 = { caught: 0, total: 0 };
  for (const r of records) {
    if (!r.planted) continue;
    const bucket = r.tier0 ? plantedT0 : plantedNt0;
    bucket.total += 1;
    // Planted defects are expected to fail (candidate === false)
    if (!r.candidate) bucket.caught += 1;
  }
  return { ...agg, plantedT0, plantedNt0 };
}

/** Evaluates graduation bars; fails closed to Opus C=1 on any unmet bar or missing owner lock. */
export function evaluateGraduation({
  n = 0,
  ac1 = 0,
  kappa = 0,
  fnDelta = 1,
  plantedT0 = { caught: 0, total: 0 },
  plantedNt0 = { caught: 0, total: 0 },
  lowerTwice = 0,
  ownerLocked = false,
  activeSwap = false,
} = {}) {
  if (activeSwap && !ownerLocked) {
    throw new Error('activeSwap: true refused without explicit owner lock (fail-closed to Opus C=1)');
  }
  const reasons = [];
  const ac1Num = Number(ac1);
  const kappaNum = Number(kappa);
  const fnDeltaNum = Number(fnDelta);
  const lowerTwiceNum = Number(lowerTwice);
  const nNum = Number(n);
  if (!Number.isFinite(ac1Num) || !Number.isFinite(kappaNum) || Math.min(ac1Num, kappaNum) < GRADUATION_BARS.minAgreement) {
    reasons.push(`agreement below ${GRADUATION_BARS.minAgreement} (ac1=${ac1}, kappa=${kappa})`);
  }
  if (!Number.isFinite(fnDeltaNum) || fnDeltaNum > GRADUATION_BARS.maxFnDelta) {
    reasons.push(`fnDelta ${fnDelta} exceeds ${GRADUATION_BARS.maxFnDelta}`);
  }
  if (!Number.isInteger(plantedT0?.total) || !Number.isInteger(plantedT0?.caught) || plantedT0.total < GRADUATION_BARS.minPlantedT0 || plantedT0.caught !== plantedT0.total) {
    reasons.push(`plantedT0 incomplete (${plantedT0?.caught || 0}/${plantedT0?.total || 0})`);
  }
  if (!Number.isInteger(plantedNt0?.total) || !Number.isInteger(plantedNt0?.caught) || plantedNt0.total < GRADUATION_BARS.minPlantedNt0 || plantedNt0.caught !== plantedNt0.total) {
    reasons.push(`plantedNt0 incomplete (${plantedNt0?.caught || 0}/${plantedNt0?.total || 0})`);
  }
  if (!Number.isFinite(lowerTwiceNum) || lowerTwiceNum < 0 || lowerTwiceNum > GRADUATION_BARS.maxLowerTwice) {
    reasons.push(`lowerTwice ${lowerTwice} > ${GRADUATION_BARS.maxLowerTwice}`);
  }
  if (!Number.isFinite(nNum) || nNum < GRADUATION_BARS.minCleanSoak) {
    reasons.push(`soak count ${n} < ${GRADUATION_BARS.minCleanSoak}`);
  }
  if (!ownerLocked) {
    reasons.push('owner lock required before any live Opus swap');
  }
  const ready = reasons.length === 0;
  return {
    ready,
    rollback: !ready,
    fallbackModel: FALLBACK_MODEL,
    fallbackConcurrency: FALLBACK_CONCURRENCY,
    reasons,
  };
}

function assertSafeTarget(filePath) {
  const abs = path.resolve(filePath);
  const dir = path.dirname(abs);
  const parsed = path.parse(dir);
  const parts = dir.slice(parsed.root.length).split(/[\\/]+/).filter(Boolean);
  let cur = parsed.root;
  for (const part of parts) {
    cur = path.join(cur, part);
    if (process.platform === 'darwin' && (cur === '/var' || cur === '/tmp' || cur === '/etc')) continue;
    const pst = fs.lstatSync(cur, { throwIfNoEntry: false });
    if (pst) {
      if (pst.isSymbolicLink() || !pst.isDirectory()) {
        throw new Error(`refusing non-directory or symlink shadow ancestor: ${cur}`);
      }
    } else {
      fs.mkdirSync(cur, { mode: 0o700 });
    }
  }
  const st = fs.lstatSync(abs, { throwIfNoEntry: false });
  if (st) {
    if (st.isSymbolicLink() || !st.isFile()) {
      throw new Error(`refusing symlink or non-regular shadow file: ${abs}`);
    }
    if (st.nlink !== 1) {
      throw new Error(`refusing shadow file with nlink=${st.nlink} (expected nlink===1): ${abs}`);
    }
  }
  return abs;
}

/** Validates and appends one <=400B pure-ASCII JSONL row with SHA-256 integrity hash. */
export function appendShadowRow(outPath, payload, opts = {}) {
  const { rollbackLatchPath = null, activeSwap = false } = opts;
  if (rollbackLatchPath !== null) {
    throw new Error('rollbackLatchPath must be null (agent-writable rollback latches are forbidden)');
  }
  if (activeSwap && !payload?.ownerLocked) {
    throw new Error('activeSwap: true refused without ownerLocked: true');
  }
  const n = Number(payload?.n);
  if (!Number.isInteger(n) || n < 1) {
    throw new Error(`invalid soak sample count n=${payload?.n} (expected integer >= 1)`);
  }
  const ac1 = Number(payload?.ac1);
  const kappa = Number(payload?.kappa);
  const fnDelta = Number(payload?.fnDelta);
  if (!Number.isFinite(ac1) || !Number.isFinite(kappa) || !Number.isFinite(fnDelta)) {
    throw new Error('shadow row metrics (ac1, kappa, fnDelta) must be finite numbers');
  }
  const base = {
    at: String(payload.at || new Date().toISOString()),
    runId: String(payload.runId || ''),
    path: String(payload.path || ''),
    n,
    ac1,
    kappa,
    fnDelta,
    plantedT0: String(payload.plantedT0 || '0/0'),
    plantedNt0: String(payload.plantedNt0 || '0/0'),
    ownerLocked: Boolean(payload.ownerLocked),
  };
  const canonical = JSON.stringify(base);
  if (!ASCII_RE.test(canonical)) {
    throw new Error('shadow row must be pure ASCII');
  }
  if (SECRET_RE.test(canonical)) {
    throw new Error('shadow row refused: secret-like token detected');
  }
  const rowSha256 = crypto.createHash('sha256').update(canonical).digest('hex');
  const row = { ...base, rowSha256 };
  const line = JSON.stringify(row);
  if (Buffer.byteLength(line, 'utf8') > MAX_ROW_BYTES) {
    throw new Error(`shadow row exceeds ${MAX_ROW_BYTES} B limit (${Buffer.byteLength(line, 'utf8')} B)`);
  }
  const abs = assertSafeTarget(outPath);
  fs.appendFileSync(abs, `${line}\n`, { encoding: 'utf8', mode: 0o600 });
  return row;
}

async function main(argv) {
  const inputIdx = argv.indexOf('--input');
  const outIdx = argv.indexOf('--out');
  const runIdIdx = argv.indexOf('--run-id');
  const pathIdx = argv.indexOf('--path');
  if (inputIdx < 0 || !argv[inputIdx + 1]) {
    console.log('Usage: node scripts/recall-downshift-shadow.mjs --input <replay.json> [--out <shadow.jsonl>] [--run-id <id>] [--path <arm>]');
    return;
  }
  const records = JSON.parse(fs.readFileSync(argv[inputIdx + 1], 'utf8'));
  const stats = replayTranscripts(records);
  const verdict = evaluateGraduation({ ...stats, ownerLocked: false, activeSwap: false });
  if (outIdx >= 0 && argv[outIdx + 1]) {
    appendShadowRow(argv[outIdx + 1], {
      runId: runIdIdx >= 0 ? argv[runIdIdx + 1] : `pilot-${Date.now()}`,
      path: pathIdx >= 0 ? argv[pathIdx + 1] : 'shadow-pilot',
      n: stats.n,
      ac1: stats.ac1,
      kappa: stats.kappa,
      fnDelta: stats.fnDelta,
      plantedT0: `${stats.plantedT0.caught}/${stats.plantedT0.total}`,
      plantedNt0: `${stats.plantedNt0.caught}/${stats.plantedNt0.total}`,
      ownerLocked: false,
    }, { rollbackLatchPath: null, activeSwap: false });
  }
  console.log(JSON.stringify({ stats, verdict }));
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  main(process.argv.slice(2)).catch((e) => {
    console.error(e.message);
    process.exitCode = 1;
  });
}
