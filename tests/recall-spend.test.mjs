// Unit U3: W13 direct recall spend contract (~/.kit-telemetry/recall-spend.jsonl), S0 base cache reuse,
// S1 diff-scoping fail-closed, S2->S3 soak gate, rollback file, and Arm 4-Split 50/50 Neon/Opus invariants.
import { test } from './harness.mjs';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { makeTemp } from './kit-helpers.mjs';

// why: catches W13 buildRecallSpendRow exceeding 400 B, emitting non-ASCII, or mispricing via prices.cjs
test('W13 buildRecallSpendRow produces <=400 B pure ASCII row with rowSha256 and prices.cjs usd', async () => {
  const { buildRecallSpendRow, RECALL_SPEND_MAX_BYTES } = await import('../scripts/recall.mjs');
  assert.equal(typeof buildRecallSpendRow, 'function');
  assert.equal(RECALL_SPEND_MAX_BYTES, 400);
  const built = buildRecallSpendRow({
    at: '2026-12-19T12:00:00.000Z',
    sessionId: 'sess-001',
    provider: 'anthropic',
    model: 'claude-opus-5-5',
    arm: 'cand',
    inputTokens: 1000,
    outputTokens: 500,
    cacheReadTokens: 2000,
    cacheWriteTokens: 100,
    source: 'behave',
  });
  assert.equal(built.ok, true, built.error);
  assert.ok(built.bytes <= 400, `expected <=400 B, got ${built.bytes}`);
  assert.match(built.line, /^[\x20-\x7e]+$/);
  const keys = Object.keys(built.row).sort();
  assert.deepEqual(keys, [
    'arm', 'at', 'cacheReadTokens', 'cacheWriteTokens', 'inputTokens',
    'model', 'outputTokens', 'provider', 'rowSha256', 'sessionId', 'source', 'usd',
  ]);
  assert.match(built.row.rowSha256, /^[0-9a-f]{64}$/);
  assert.ok(built.row.usd > 0, 'usd computed from user/kit-hooks/prices.cjs');
  // Verify sha256 matches canonical body
  const { rowSha256, ...body } = built.row;
  const canon = {};
  for (const k of Object.keys(body).sort()) canon[k] = body[k];
  assert.equal(crypto.createHash('sha256').update(JSON.stringify(canon)).digest('hex'), rowSha256);
});

// why: catches W13 emitRecallSpendRow allowing secrets, non-ASCII, >400 B, symlinks, hardlinks, or duplicate sessionId
test('W13 emitRecallSpendRow denies secret, non-ASCII, >400 B, symlink, hardlink, and duplicate sessionId', async () => {
  const { emitRecallSpendRow } = await import('../scripts/recall.mjs');
  assert.equal(typeof emitRecallSpendRow, 'function');
  const dir = makeTemp('w13-spend-');
  const file = path.join(dir, 'recall-spend.jsonl');
  const base = {
    at: '2026-12-19T12:00:00.000Z',
    sessionId: 'sess-dedup-1',
    provider: 'google',
    model: 'gemini-4-neon',
    arm: 'base',
    inputTokens: 400,
    outputTokens: 200,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    source: 'api-runner',
  };

  const first = emitRecallSpendRow(base, { file });
  assert.equal(first.ok, true, first.error);
  assert.equal(first.deduped, false);

  // Duplicate sessionId is refused/deduped and does NOT write a second line
  const dup = emitRecallSpendRow(base, { file });
  assert.equal(dup.ok, false);
  assert.equal(dup.duplicate, true);
  assert.equal(fs.readFileSync(file, 'utf8').trim().split('\n').length, 1);

  // Secret value denied (constructed dynamically so static secret scanners pass)
  const fakeKey = ['sk', 'ant', 'api03', 'abcdefghijklmnopqrstuvwx'].join('-');
  const sec = emitRecallSpendRow({ ...base, sessionId: 'sess-sec', arm: fakeKey }, { file });
  assert.equal(sec.ok, false);
  assert.equal(sec.hookFault, true);

  // Non-ASCII denied
  const nonAscii = emitRecallSpendRow({ ...base, sessionId: 'sess-utf8', arm: 'cand-\u00e9' }, { file });
  assert.equal(nonAscii.ok, false);

  // >400 B denied
  const huge = emitRecallSpendRow({ ...base, sessionId: 'sess-' + 'x'.repeat(380) }, { file });
  assert.equal(huge.ok, false);

  // Hardlink (nlink !== 1) denied
  const hard = path.join(dir, 'hard.jsonl');
  let hardLinked = false;
  try {
    fs.linkSync(file, hard);
    hardLinked = true;
  } catch (err) {
    if (!err || !['EPERM', 'EACCES', 'EXDEV', 'ENOTSUP', 'EOPNOTSUPP'].includes(err.code)) throw err;
  }
  if (hardLinked) {
    const hardRes = emitRecallSpendRow({ ...base, sessionId: 'sess-hard' }, { file: hard });
    assert.equal(hardRes.ok, false);
    assert.equal(hardRes.hookFault, true);
    fs.unlinkSync(hard);
  }

  // Symlink denied
  const sym = path.join(dir, 'sym.jsonl');
  let symLinked = false;
  try {
    fs.symlinkSync(file, sym);
    symLinked = true;
  } catch (err) {
    if (!err || !['EPERM', 'EACCES', 'ENOTSUP', 'EOPNOTSUPP'].includes(err.code)) throw err;
  }
  if (symLinked) {
    const symRes = emitRecallSpendRow({ ...base, sessionId: 'sess-sym' }, { file: sym });
    assert.equal(symRes.ok, false);
    assert.equal(symRes.hookFault, true);
    fs.unlinkSync(sym);
  }
});

// why: catches S0 resolveBaseReuse exceeding 24h TTL or allowing a 1/3 reuse on the same day
test('S0 recall-score resolveBaseReuse enforces <=24h TTL and 1/1 daily + 1/2 same-day only (NO 1/3)', async () => {
  const { resolveBaseReuse, DAY_MS } = await import('../scripts/recall-score.mjs');
  assert.equal(typeof resolveBaseReuse, 'function');
  const baseSha = 'a'.repeat(40);
  const seatHash = 'b'.repeat(64);
  const nowMs = 1797681600000;
  const entry = { baseSha, seatHash, whenMs: nowMs - 2 * 3600 * 1000 };

  const u1 = resolveBaseReuse({ entry, baseSha, seatHash, nowMs, cycleMs: 3600 * 1000, priorUses: 0 });
  assert.equal(u1.hit, true);
  assert.equal(u1.useIndex, 1);

  const u2 = resolveBaseReuse({ entry, baseSha, seatHash, nowMs, cycleMs: 3600 * 1000, priorUses: 1 });
  assert.equal(u2.hit, true);
  assert.equal(u2.useIndex, 2);

  // NO 1/3 allowed
  const u3 = resolveBaseReuse({ entry, baseSha, seatHash, nowMs, cycleMs: 3600 * 1000, priorUses: 2 });
  assert.equal(u3.hit, false);
  assert.match(u3.reason, /1\/2|limit/i);

  // Over 24h rejected
  const stale = resolveBaseReuse({ entry: { ...entry, whenMs: nowMs - DAY_MS - 1 }, baseSha, seatHash, nowMs, cycleMs: 0, priorUses: 0 });
  assert.equal(stale.hit, false);
});

// why: catches S2->S3 evaluateRecallSoakGates graduating 3N+2O before 10 clean runs or ignoring rollback file
test('S2->S3 recall-gate evaluateRecallSoakGates gates 3N+2O on 10 clean neon-split runs + planted regressions and rollback file', async () => {
  const { evaluateRecallSoakGates, readRollbackFile } = await import('../scripts/recall-gate.mjs');
  assert.equal(typeof evaluateRecallSoakGates, 'function');
  const cleanNeon = Array.from({ length: 10 }, (_, i) => ({
    canary: false, ok: true, leak: 0, parityWording: 0.996, parityBehave: 0.992,
    lowerTwice: 0, w13Coverage: 1, bytes: 320, pureAscii: true,
    rowSha256: 'c'.repeat(64), nlink: 1, runId: `n-${i}`,
  }));
  const goodPlanted = { tier0Caught: 2, tier0Total: 2, nonTier0Caught: 2, nonTier0Total: 2, opusAgreement: 0.96 };

  const ok = evaluateRecallSoakGates({ neonSplitRuns: cleanNeon, plantedRegressions: goodPlanted });
  assert.equal(ok.neonSplitReady, true, JSON.stringify(ok.neonSplitFaults));
  assert.equal(ok.tier0SplitMode, '3N+2O');
  assert.equal(ok.rollbackLatchPath, null);

  // Interim stays Opus 5/5 when fewer than 10 clean runs
  const short = evaluateRecallSoakGates({ neonSplitRuns: cleanNeon.slice(0, 9), plantedRegressions: goodPlanted });
  assert.equal(short.neonSplitReady, false);
  assert.equal(short.tier0SplitMode, '5O-interim');

  // Fails when parity drops below 0.995/0.990
  const lowParity = evaluateRecallSoakGates({
    neonSplitRuns: [...cleanNeon.slice(0, 9), { ...cleanNeon[9], parityWording: 0.994 }],
    plantedRegressions: goodPlanted,
  });
  assert.equal(lowParity.neonSplitReady, false);

  // Fails when planted regressions < 2 Tier-0 or < 2 non-Tier-0 or agreement < 0.95
  const lowPlanted = evaluateRecallSoakGates({
    neonSplitRuns: cleanNeon,
    plantedRegressions: { tier0Caught: 1, tier0Total: 1, nonTier0Caught: 2, nonTier0Total: 2, opusAgreement: 0.96 },
  });
  assert.equal(lowPlanted.neonSplitReady, false);

  const lowAgree = evaluateRecallSoakGates({
    neonSplitRuns: cleanNeon,
    plantedRegressions: { ...goodPlanted, opusAgreement: 0.94 },
  });
  assert.equal(lowAgree.neonSplitReady, false);

  // Missing opusAgreement fails closed (must not pass via Number(undefined) < 0.95 === false)
  const missingAgree = evaluateRecallSoakGates({
    neonSplitRuns: cleanNeon,
    plantedRegressions: { tier0Caught: 2, tier0Total: 2, nonTier0Caught: 2, nonTier0Total: 2 },
  });
  assert.equal(missingAgree.neonSplitReady, false);
  assert.equal(missingAgree.tier0SplitMode, '5O-interim');

  // nonTier0Caught < 2 fails
  const lowNonTier0 = evaluateRecallSoakGates({
    neonSplitRuns: cleanNeon,
    plantedRegressions: { tier0Caught: 2, tier0Total: 2, nonTier0Caught: 1, nonTier0Total: 2, opusAgreement: 0.96 },
  });
  assert.equal(lowNonTier0.neonSplitReady, false);

  // 10 clean + 1 dirty run fails
  const tenCleanOneDirty = evaluateRecallSoakGates({
    neonSplitRuns: [...cleanNeon, { ...cleanNeon[0], runId: 'n-dirty', leak: 1 }],
    plantedRegressions: goodPlanted,
  });
  assert.equal(tenCleanOneDirty.neonSplitReady, false);

  // Duplicate runId cannot graduate 10 copies of 1 run
  const dupRuns = evaluateRecallSoakGates({
    neonSplitRuns: Array.from({ length: 10 }, () => ({ ...cleanNeon[0], runId: 'same-id' })),
    plantedRegressions: goodPlanted,
  });
  assert.equal(dupRuns.neonSplitReady, false);

  // Missing integrity fields rejected
  const missingIntegrity = evaluateRecallSoakGates({
    neonSplitRuns: [...cleanNeon.slice(0, 9), { ...cleanNeon[9], rowSha256: undefined }],
    plantedRegressions: goodPlanted,
  });
  assert.equal(missingIntegrity.neonSplitReady, false);
  const missingBytes = evaluateRecallSoakGates({
    neonSplitRuns: [...cleanNeon.slice(0, 9), { ...cleanNeon[9], bytes: undefined }],
    plantedRegressions: goodPlanted,
  });
  assert.equal(missingBytes.neonSplitReady, false);
  const missingAscii = evaluateRecallSoakGates({
    neonSplitRuns: [...cleanNeon.slice(0, 9), { ...cleanNeon[9], pureAscii: undefined }],
    plantedRegressions: goodPlanted,
  });
  assert.equal(missingAscii.neonSplitReady, false);
  const missingNlink = evaluateRecallSoakGates({
    neonSplitRuns: [...cleanNeon.slice(0, 9), { ...cleanNeon[9], nlink: undefined }],
    plantedRegressions: goodPlanted,
  });
  assert.equal(missingNlink.neonSplitReady, false);

  // canary: true runs do not count toward graduation
  const canaryOnly = evaluateRecallSoakGates({
    neonSplitRuns: cleanNeon.map((r) => ({ ...r, canary: true })),
    plantedRegressions: goodPlanted,
  });
  assert.equal(canaryOnly.neonSplitReady, false);

  // Rollback file validation (owner schema + machine latch schema + malformed/oversize/non-ASCII)
  const dir = makeTemp('rollback-');
  assert.equal(readRollbackFile(dir).active, false);
  const rbFile = path.join(dir, 'kit-evt-0418-recall-rollback.json');
  fs.writeFileSync(rbFile, JSON.stringify({ reason: 'parity drop', createdAt: '2026-12-19T12:00:00.000Z', ownerConfirmed: true }));
  const rb = readRollbackFile(dir);
  assert.equal(rb.active, true);
  assert.equal(rb.forceSerial, true);
  assert.equal(rb.hookFault, false);
  assert.equal(rb.schema, 'owner');

  // Active rollback in commonDir forces 5O-interim in evaluateRecallSoakGates
  const blockedByRb = evaluateRecallSoakGates({ neonSplitRuns: cleanNeon, plantedRegressions: goodPlanted, commonDir: dir });
  assert.equal(blockedByRb.neonSplitReady, false);
  assert.equal(blockedByRb.tier0SplitMode, '5O-interim');
  assert.equal(blockedByRb.rollbackLatchPath, rbFile);

  // Machine latch schema { tripped: true, reason, at } accepted without hookFault
  fs.writeFileSync(rbFile, JSON.stringify({ tripped: true, reason: 'escape detected', at: '2026-12-19T12:00:00.000Z' }));
  const latchRb = readRollbackFile(dir);
  assert.equal(latchRb.active, true);
  assert.equal(latchRb.forceSerial, true);
  assert.equal(latchRb.hookFault, false);
  assert.equal(latchRb.schema, 'latch');

  // #193: the legacy name the agent-model hook still writes holds the run as the kit- name does.
  fs.unlinkSync(rbFile);
  const legacyFile = path.join(dir, 'evt-0418-recall-rollback.json');
  fs.writeFileSync(legacyFile, JSON.stringify({ tripped: true, reason: 'escape detected', at: '2026-12-19T12:00:00.000Z' }));
  const legacyRb = readRollbackFile(dir);
  assert.equal(legacyRb.active, true);
  assert.equal(legacyRb.forceSerial, true);
  assert.equal(legacyRb.file, legacyFile);
  fs.unlinkSync(legacyFile);

  // Malformed JSON rollback -> active + hookFault
  fs.writeFileSync(rbFile, '{not json');
  const badJson = readRollbackFile(dir);
  assert.equal(badJson.active, true);
  assert.equal(badJson.hookFault, true);

  // Non-ASCII rollback -> active + hookFault
  fs.writeFileSync(rbFile, JSON.stringify({ reason: 'bad-\u00e9', createdAt: '2026-12-19T12:00:00.000Z', ownerConfirmed: true }));
  const nonAsciiRb = readRollbackFile(dir);
  assert.equal(nonAsciiRb.active, true);
  assert.equal(nonAsciiRb.hookFault, true);

  // Oversize rollback (>4096 B) -> active + hookFault
  fs.writeFileSync(rbFile, JSON.stringify({ tripped: true, reason: 'x'.repeat(4200), at: '2026-12-19T12:00:00.000Z' }));
  const oversizeRb = readRollbackFile(dir);
  assert.equal(oversizeRb.active, true);
  assert.equal(oversizeRb.hookFault, true);
});
