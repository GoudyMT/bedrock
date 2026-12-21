// Pilot-first recall downshift shadow harness contract (shadow-only; zero live Opus swap).

import { test } from './harness.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import kitTemp from '../project/.claude/kit-temp.cjs';

// why: guards rule:instruments-and-evals - pins kit.config.json shadow-only registration (zero live Opus swap, rollbackLatchPath: null)
test('U3 kit.config.json registers shadow-intake-152-model-downshift as shadow-only with null rollbackLatchPath', () => {
  const cfg = JSON.parse(fs.readFileSync(new URL('../kit.config.json', import.meta.url), 'utf8'));
  const entry = cfg['shadow-intake-152-model-downshift'];
  assert.ok(entry && typeof entry === 'object', 'kit.config.json must define shadow-intake-152-model-downshift');
  assert.equal(entry.mode, 'shadow', 'mode must be shadow');
  assert.equal(entry.rollbackLatchPath, null, 'rollbackLatchPath must be null (zero agent-writable latch)');
  assert.equal(entry.activeSwap, false, 'activeSwap must be false (Opus remains default)');
  assert.equal(entry.fallbackModel, 'claude-opus-5-5', 'fail-closed fallback model must be claude-opus-5-5');
  assert.equal(entry.fallbackConcurrency, 1, 'fail-closed fallback concurrency must be 1');
});

// why: guards rule:instruments-and-evals - catches graduation bar bypasses, NaN fail-open, and rollback regressions to Opus C=1
test('U3 recall-downshift-shadow.mjs enforces graduation bars and fail-closed rollback to Opus C=1', async () => {
  const modUrl = new URL('../scripts/recall-downshift-shadow.mjs', import.meta.url);
  assert.ok(fs.existsSync(modUrl), 'scripts/recall-downshift-shadow.mjs must exist');
  const m = await import(modUrl);
  assert.equal(typeof m.computeAgreement, 'function');
  assert.equal(typeof m.evaluateGraduation, 'function');
  assert.equal(typeof m.replayTranscripts, 'function');
  assert.equal(typeof m.appendShadowRow, 'function');

  // Perfect agreement -> kappa=1, ac1=1, fnDelta=0
  const pairs = [
    { id: 'q1', opus: true, candidate: true, tier0: true, planted: false },
    { id: 'q2', opus: false, candidate: false, tier0: true, planted: true },
    { id: 'q3', opus: false, candidate: false, tier0: true, planted: true },
    { id: 'q4', opus: false, candidate: false, tier0: false, planted: true },
    { id: 'q5', opus: false, candidate: false, tier0: false, planted: true },
    { id: 'q6', opus: true, candidate: true, tier0: false, planted: false },
  ];
  const stats = m.replayTranscripts(pairs);
  assert.equal(stats.kappa, 1);
  assert.equal(stats.ac1, 1);
  assert.equal(stats.fnDelta, 0);
  assert.deepEqual(stats.plantedT0, { caught: 2, total: 2 });
  assert.deepEqual(stats.plantedNt0, { caught: 2, total: 2 });

  // Passing all bars + ownerLocked -> ready: true
  const passEval = m.evaluateGraduation({
    n: 10,
    ac1: 0.9,
    kappa: 0.88,
    fnDelta: 0.004,
    plantedT0: { caught: 2, total: 2 },
    plantedNt0: { caught: 2, total: 2 },
    lowerTwice: 0,
    ownerLocked: true,
    activeSwap: false,
  });
  assert.equal(passEval.ready, true);
  assert.equal(passEval.rollback, false);

  // Failing any bar fails closed to Opus C=1
  const badCases = [
    { label: 'low ac1/kappa', patch: { ac1: 0.84, kappa: 0.84 } },
    { label: 'high fnDelta', patch: { fnDelta: 0.006 } },
    { label: 'missed planted T0', patch: { plantedT0: { caught: 1, total: 2 } } },
    { label: 'too few planted nT0', patch: { plantedNt0: { caught: 1, total: 1 } } },
    { label: 'short soak n<10', patch: { n: 9 } },
    { label: 'lowerTwice>0', patch: { lowerTwice: 1 } },
    { label: 'missing owner lock', patch: { ownerLocked: false } },
    { label: 'NaN inputs fail closed', patch: { n: 'x', ac1: 'x', kappa: 'x', fnDelta: 'x', lowerTwice: 'x' } },
  ];
  for (const c of badCases) {
    const res = m.evaluateGraduation({
      n: 10,
      ac1: 0.9,
      kappa: 0.88,
      fnDelta: 0.002,
      plantedT0: { caught: 2, total: 2 },
      plantedNt0: { caught: 2, total: 2 },
      lowerTwice: 0,
      ownerLocked: true,
      activeSwap: false,
      ...c.patch,
    });
    assert.equal(res.ready, false, `${c.label} must not graduate`);
    assert.equal(res.rollback, true, `${c.label} must fail closed`);
    assert.equal(res.fallbackModel, 'claude-opus-5-5');
    assert.equal(res.fallbackConcurrency, 1);
  }

  // activeSwap: true without ownerLocked throws fail-closed
  assert.throws(
    () => m.evaluateGraduation({ n: 10, ac1: 0.95, kappa: 0.95, fnDelta: 0, plantedT0: { caught: 2, total: 2 }, plantedNt0: { caught: 2, total: 2 }, ownerLocked: false, activeSwap: true }),
    /owner/i,
    'activeSwap: true without ownerLocked must throw',
  );
});

// why: guards rule:security-standards - enforces <=400B pure ASCII, rowSha256, nlink===1, and refuses symlinks/secrets/latches in shadow JSONL
test('U3 appendShadowRow enforces <=400B pure ASCII, rowSha256, nlink===1, and refuses symlinks/secrets/latches', async () => {
  const modUrl = new URL('../scripts/recall-downshift-shadow.mjs', import.meta.url);
  assert.ok(fs.existsSync(modUrl), 'scripts/recall-downshift-shadow.mjs must exist');
  const m = await import(modUrl);
  const tmp = kitTemp.makeTemp('u3-downshift-');
  try {
    const outPath = path.join(tmp, 'shadow', 'shadow-intake-152-model-downshift.jsonl');
    const row = m.appendShadowRow(outPath, {
      at: '2026-12-20T22:00:00Z',
      runId: 'v235r1-pilot-01',
      path: 'path1-sonnet',
      n: 5,
      ac1: 0.91,
      kappa: 0.89,
      fnDelta: 0.002,
      plantedT0: '2/2',
      plantedNt0: '2/2',
      ownerLocked: false,
    }, { rollbackLatchPath: null, activeSwap: false });

    const line = fs.readFileSync(outPath, 'utf8').trim();
    assert.ok(Buffer.byteLength(line, 'utf8') <= 400, `row must be <= 400 B, got ${Buffer.byteLength(line, 'utf8')}`);
    assert.match(line, /^[\x20-\x7e]+$/, 'row must be pure ASCII');
    const parsed = JSON.parse(line);
    assert.equal(parsed.rowSha256, row.rowSha256);
    assert.match(parsed.rowSha256, /^[0-9a-f]{64}$/);
    assert.equal(parsed.n, 5);
    assert.equal(parsed.ownerLocked, false);

    // Refuse agent-writable rollbackLatchPath
    assert.throws(
      () => m.appendShadowRow(outPath, { runId: 'r2', path: 'p1', n: 1, ac1: 0.9, kappa: 0.9, fnDelta: 0, plantedT0: '2/2', plantedNt0: '2/2', ownerLocked: false }, { rollbackLatchPath: path.join(tmp, 'latch.json') }),
      /rollbackLatchPath/i,
    );

    // Refuse secret shape
    assert.throws(
      () => m.appendShadowRow(outPath, { runId: 'sk-ant-secret1234567890', path: 'p1', n: 1, ac1: 0.9, kappa: 0.9, fnDelta: 0, plantedT0: '2/2', plantedNt0: '2/2', ownerLocked: false }),
      /secret/i,
    );

    // Refuse non-ASCII
    assert.throws(
      () => m.appendShadowRow(outPath, { runId: 'run-\u2603', path: 'p1', n: 1, ac1: 0.9, kappa: 0.9, fnDelta: 0, plantedT0: '2/2', plantedNt0: '2/2', ownerLocked: false }),
      /ascii/i,
    );

    // Refuse > 400 B row
    assert.throws(
      () => m.appendShadowRow(outPath, { runId: 'x'.repeat(320), path: 'p1', n: 1, ac1: 0.9, kappa: 0.9, fnDelta: 0, plantedT0: '2/2', plantedNt0: '2/2', ownerLocked: false }),
      /400/,
    );

    // Refuse non-finite metrics
    assert.throws(
      () => m.appendShadowRow(outPath, { runId: 'r-nan', path: 'p1', n: 1, ac1: Number.NaN, kappa: 0.9, fnDelta: 0, plantedT0: '2/2', plantedNt0: '2/2', ownerLocked: false }),
      /finite/i,
    );

    // Refuse hardlink (nlink !== 1)
    const linked = path.join(tmp, 'shadow', 'hardlinked.jsonl');
    fs.linkSync(outPath, linked);
    assert.throws(
      () => m.appendShadowRow(outPath, { runId: 'r-link', path: 'p1', n: 1, ac1: 0.9, kappa: 0.9, fnDelta: 0, plantedT0: '2/2', plantedNt0: '2/2', ownerLocked: false }),
      /nlink/i,
    );
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
