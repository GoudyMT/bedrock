// U5 (V275-MEM20-FAST): REM Stage 2 preservation and memory-dream-core wiring tests.
// Static top-level ESM imports only, pure ASCII, zero network calls, isolated temp fixtures.
import { test } from './harness.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import kitTemp from '../user/kit-tools/kit-temp.cjs';
import * as dream from '../user/kit-tools/memory-dream.mjs';
import { runDreamPassV2 } from '../user/kit-tools/memory-dream.mjs';

function makeTempDir() {
  return kitTemp.makeTemp('mem-dream-');
}

function cleanupDir(dir) {
  if (!dir) return;
  try {
    fs.rmSync(dir, { recursive: true, force: true });
  } catch {
    // ignore cleanup race on Windows
  }
}

// ---------------------------------------------------------------------------
// 1. Existing REM Exports Preserved
// ---------------------------------------------------------------------------

// why: guards rule:security-standards - locks existing REM model constants and allowlist on memory-dream.mjs against regression
test('U5 memory-dream preserves DREAM_MODEL, DREAM_ALLOWED_MODELS, and DREAM_MAX_PAIRS', () => {
  assert.equal(typeof runDreamPassV2, 'function');
  assert.equal(dream.DREAM_MODEL, 'claude-haiku-5-5');
  assert.deepEqual(dream.DREAM_ALLOWED_MODELS, ['claude-haiku-5-5']);
  assert.equal(Object.isFrozen(dream.DREAM_ALLOWED_MODELS), true);
  assert.ok(Number.isInteger(dream.DREAM_MAX_PAIRS) && dream.DREAM_MAX_PAIRS > 0);
});

// why: guards rule:security-standards - verifies assertDreamModel accepts claude-haiku-5-5 and fails closed on Opus, Claude 5.6, and Carbon
test('U5 assertDreamModel accepts claude-haiku-5-5 and rejects Opus, Opus 5.6, and Carbon', () => {
  assert.equal(typeof runDreamPassV2, 'function');
  assert.equal(dream.assertDreamModel('claude-haiku-5-5'), 'claude-haiku-5-5');
  assert.equal(dream.assertDreamModel(), 'claude-haiku-5-5');

  for (const forbidden of ['claude-opus-5-5', 'claude-opus-5-6', 'gemini-4-carbon', 'claude-sonnet-5-5', '']) {
    assert.throws(
      () => dream.assertDreamModel(forbidden),
      (err) => err && err.exitCode === 2 && err.hookFault === true && err.code === 'DREAM_MODEL_FORBIDDEN',
      `expected DREAM_MODEL_FORBIDDEN for ${forbidden}`,
    );
  }
});

// why: guards rule:security-standards - confirms groupEpisodesForDream folds session rows and dropTombstonedPairs filters retired card pairs
test('U5 groupEpisodesForDream and dropTombstonedPairs behave deterministically', () => {
  assert.equal(typeof runDreamPassV2, 'function');
  const t0 = Date.parse('2026-09-01T10:00:00.000Z');
  const rows = [
    { v: 1, p: 'claude', sk: '0123456789abcdef', ev: 'verify', at: new Date(t0).toISOString(), ep: 1, u: 'U5' },
    { v: 1, p: 'claude', sk: '0123456789abcdef', ev: 'unit-close', at: new Date(t0 + 60_000).toISOString(), ep: 1, u: 'U5' },
    { v: 1, p: 'claude', sk: '0123456789abcdef', ev: 'verify', at: new Date(t0 + 30 * 60_000).toISOString(), ep: 1, u: 'U6' },
  ];
  const folded = dream.groupEpisodesForDream(rows, { now: t0 + 31 * 60_000 });
  assert.equal(folded.closed.length, 1);
  assert.equal(folded.closed[0].count, 2);
  assert.equal(folded.open.length, 1);
  assert.equal(folded.open[0].count, 1);

  const queue = [
    { a: 'card-1', b: 'card-2', files: ['a.mjs'] },
    { a: 'card-2', b: 'card-3', files: ['b.mjs'] },
    { a: 'card-3', b: 'card-4', files: ['c.mjs'] },
  ];
  const filtered = dream.dropTombstonedPairs(queue, new Set(['card-2']));
  assert.deepEqual(filtered, [{ a: 'card-3', b: 'card-4', files: ['c.mjs'] }]);
});

// why: guards rule:security-standards - verifies buildRemPrompt emits a bounded pure-ASCII no-tool prompt pinned to claude-haiku-5-5
test('U5 buildRemPrompt constructs bounded no-tool prompt for a valid pair', () => {
  assert.equal(typeof runDreamPassV2, 'function');
  const req = dream.buildRemPrompt(
    { a: 'card-a', b: 'card-b', files: ['src/cache.mjs'] },
    {
      'card-a': { id: 'card-a', cue: 'Use TTL of 60 seconds' },
      'card-b': { id: 'card-b', cue: 'Disable caching on writes' },
    },
  );
  assert.equal(req.model, 'claude-haiku-5-5');
  assert.deepEqual(req.tools, []);
  assert.ok(req.prompt.includes('card-a'));
  assert.ok(req.prompt.includes('card-b'));
  assert.ok(req.prompt.includes('src/cache.mjs'));

  assert.throws(
    () => dream.buildRemPrompt({ a: 123, b: 'card-b' }),
    (err) => err && err.code === 'INVALID_DREAM_PAIR',
  );
});

// why: guards rule:security-standards - verifies runRemStage2 enforces $0 empty-queue skip, missing invokeModel fail-closed, and bounded claude-haiku-5-5 execution
test('U5 runRemStage2 handles empty-queue $0 skip, missing invokeModel fail-closed, and bounded haiku execution', async () => {
  assert.equal(typeof runDreamPassV2, 'function');
  const dir = makeTempDir();
  try {
    const haltPath = path.join(dir, 'halt-flag.json');

    // 1) Empty-queue $0 skip (never calls invokeModel)
    let skipCalls = 0;
    const emptyRes = await dream.runRemStage2({
      queue: [],
      killOpts: { killPath: haltPath, stopAt: dir },
      invokeModel: async () => {
        skipCalls += 1;
        return { proposals: [], costUsd: 0.01 };
      },
    });
    assert.equal(emptyRes.ok, true);
    assert.equal(emptyRes.skipped, true);
    assert.equal(emptyRes.reason, 'empty-queue');
    assert.equal(emptyRes.llmCalls, 0);
    assert.equal(emptyRes.costUsd, 0);
    assert.equal(skipCalls, 0);

    // 2) Missing invokeModel fails closed on non-empty queue
    const missingProvider = await dream.runRemStage2({
      queue: [{ a: 'c1', b: 'c2', files: ['app.mjs'] }],
      cardsById: { c1: { id: 'c1', cue: 'Rule one' }, c2: { id: 'c2', cue: 'Rule two' } },
      killOpts: { killPath: haltPath, stopAt: dir },
    });
    assert.equal(missingProvider.ok, false);
    assert.equal(missingProvider.blocked, true);
    assert.equal(missingProvider.reason, 'missing-model-provider');
    assert.equal(missingProvider.llmCalls, 0);

    // 3) Bounded claude-haiku-5-5 execution with valid proposal + tombstone drop
    const seenModels = [];
    const execRes = await dream.runRemStage2({
      model: 'claude-haiku-5-5',
      queue: [
        { a: 'c1', b: 'c2', files: ['app.mjs'] },
        { a: 'c2', b: 'c-gone', files: ['old.mjs'] },
      ],
      tombstonedIds: ['c-gone'],
      cardsById: {
        c1: { id: 'c1', cue: 'Use atomic temp rename for writes' },
        c2: { id: 'c2', cue: 'Avoid partial writes on crash' },
      },
      killOpts: { killPath: haltPath, stopAt: dir },
      invokeModel: async (req) => {
        seenModels.push(req.model);
        assert.deepEqual(req.tools, []);
        return {
          costUsd: 0.0004,
          proposals: [
            {
              id: 'rem-atomic-writes',
              kind: 'decision',
              class: 'io-safety',
              cue: 'Write to a temp file and rename atomically to avoid partial writes',
              b: 0,
            },
          ],
        };
      },
    });
    assert.equal(execRes.ok, true);
    assert.equal(execRes.skipped, false);
    assert.equal(execRes.model, 'claude-haiku-5-5');
    assert.deepEqual(seenModels, ['claude-haiku-5-5']);
    assert.equal(execRes.llmCalls, 1);
    assert.equal(execRes.costUsd, 0.0004);
    assert.equal(execRes.consolidated.length, 1);
    assert.equal(execRes.consolidated[0].card.id, 'rem-atomic-writes');
  } finally {
    cleanupDir(dir);
  }
});

// ---------------------------------------------------------------------------
// 2. New U5 Wiring Re-Exported from memory-dream-core.mjs
// ---------------------------------------------------------------------------

// why: guards rule:security-standards - verifies U5 wires core dream pass, triggers, L1 V2 assessor, and shelf caps onto memory-dream.mjs
test('U5 memory-dream re-exports core dream functions and shelf cap constants from memory-dream-core', () => {
  assert.equal(typeof dream.executeDreamPass, 'function', 'executeDreamPass must be re-exported');
  assert.equal(typeof dream.runDreamPassV2, 'function', 'runDreamPassV2 must be re-exported');
  assert.equal(typeof dream.evaluateDreamTriggers, 'function', 'evaluateDreamTriggers must be re-exported');
  assert.equal(typeof dream.assessL1OverflowV2, 'function', 'assessL1OverflowV2 must be re-exported');
  assert.equal(dream.L1_CAP_BYTES, 6144, 'L1_CAP_BYTES must be re-exported as 6144');
  assert.equal(dream.L3_CAP_BYTES, 131072, 'L3_CAP_BYTES must be re-exported as 131072');

  const trig = dream.evaluateDreamTriggers({ shelfPct: 85 });
  assert.equal(trig.fire, true);
  assert.equal(trig.reason, 'shelf-85%');
});
