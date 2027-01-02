// Unit U2 (V274-MEM20-CRIT, v2.7.4): Hermetic tests for Golden Line memory engine.
import { test } from './harness.mjs';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';

const require = createRequire(import.meta.url);
const kitTemp = require('../project/.claude/kit-temp.cjs');
import {
  GOLDEN_LINE_LOCKED_ENGINE_SHA256,
  GOLDEN_LINE_LOCKED_FIXTURE_SHA256,
  GOLDEN_STICKIES_FILENAME,
  GOLDEN_STICKIES_MAX_BYTES,
  DEFAULT_CONFIDENCE_GATE,
  STEMMED_VAGUE,
  tokenizeOrdered,
  hasSafetyObject,
  isSafetyProhibition,
  isDirectiveNegation,
  resolveGoldenStickiesPath,
  loadGoldenStickies,
  createLayer1Engine,
  createLayer2Engine,
  createLayer3Engine,
  createGoldenLineEngine,
  SAFETY_OBJECT_PROBES,
  runSafetyObjectGuardChecks,
  runLockedAdversarialRegression,
} from '../user/kit-tools/memory-golden-line.mjs';

const MODULE_PATH = path.resolve('user/kit-tools/memory-golden-line.mjs');

function sha256(text) {
  return crypto.createHash('sha256').update(text).digest('hex');
}

function buildSyntheticShelf() {
  return [
    {
      id: 'card-pg-vacuum',
      shelf: 'ops',
      status: 'active',
      cue: '[WORKED] postgres autovacuum bloat freeze transaction wraparound mitigation',
      tags: ['postgres', 'autovacuum', 'bloat', 'wraparound'],
    },
    {
      id: 'card-redis-evict',
      shelf: 'ops',
      status: 'active',
      cue: 'redis cluster eviction volatile-lru memory fragmentation stall',
      tags: ['redis', 'eviction', 'fragmentation', 'stall'],
    },
    {
      id: 'card-k8s-pdb',
      shelf: 'ops',
      status: 'active',
      cue: 'kubernetes disruption budget drain quorum pod eviction',
      tags: ['kubernetes', 'disruption', 'quorum', 'drain'],
    },
    {
      id: 'card-tls-staple',
      shelf: 'ops',
      status: 'active',
      cue: 'ocsp stapling certificate chain renewal handshake failure',
      tags: ['ocsp', 'stapling', 'certificate', 'handshake'],
    },
    {
      id: 'card-kafka-rebal',
      shelf: 'ops',
      status: 'active',
      cue: 'kafka consumer group cooperative rebalance partition lag',
      tags: ['kafka', 'rebalance', 'partition', 'consumer'],
    },
    {
      id: 'card-grpc-keepalive',
      shelf: 'ops',
      status: 'active',
      cue: 'grpc keepalive goaway ping interval loadbalancer reset',
      tags: ['grpc', 'keepalive', 'goaway', 'loadbalancer'],
    },
    {
      id: 'card-dns-ndots',
      shelf: 'ops',
      status: 'active',
      cue: 'coredns ndots search domain lookup latency throttling',
      tags: ['coredns', 'ndots', 'lookup', 'throttling'],
    },
    {
      id: 'card-s3-multipart',
      shelf: 'ops',
      status: 'active',
      cue: 's3 multipart upload abort lifecycle orphaned parts',
      tags: ['multipart', 'lifecycle', 'orphaned', 'bucket'],
    },
    {
      id: 'card-nginx-buf',
      shelf: 'ops',
      status: 'active',
      cue: 'nginx upstream proxy buffer header overflow truncation',
      tags: ['nginx', 'upstream', 'buffer', 'truncation'],
    },
    {
      id: 'card-sqlite-wal',
      shelf: 'ops',
      status: 'active',
      cue: 'sqlite checkpoint wal busy timeout journal contention',
      tags: ['sqlite', 'checkpoint', 'journal', 'contention'],
    },
    {
      id: 'card-docker-layer',
      shelf: 'ops',
      status: 'active',
      cue: 'dockerfile buildkit mount cache invalidation registry',
      tags: ['dockerfile', 'buildkit', 'invalidation', 'registry'],
    },
    {
      id: 'card-oauth-pkce',
      shelf: 'ops',
      status: 'active',
      cue: 'oauth pkce verifier challenge redirect callback mismatch',
      tags: ['oauth', 'pkce', 'verifier', 'callback'],
    },
    {
      id: 'card-stripe-idem',
      shelf: 'ops',
      status: 'active',
      cue: 'stripe idempotency webhook signature replay deduplicate',
      tags: ['stripe', 'idempotency', 'webhook', 'replay'],
    },
    {
      id: 'card-esm-dual',
      shelf: 'ops',
      status: 'active',
      cue: 'esm commonjs exports conditional package resolution hazard',
      tags: ['commonjs', 'conditional', 'resolution', 'hazard'],
    },
    {
      id: 'card-safari-cookie',
      shelf: 'ops',
      status: 'active',
      cue: 'safari browser samesite cookie partition iframe redirect',
      tags: ['browser', 'samesite', 'cookie', 'iframe'],
    },
    {
      id: 'card-webgl-context',
      shelf: 'ops',
      status: 'active',
      cue: 'webgl shader canvas texture disposal memory leak',
      tags: ['webgl', 'shader', 'texture', 'disposal'],
    },
    {
      id: 'card-graphql-n1',
      shelf: 'ops',
      status: 'active',
      cue: 'graphql dataloader batching resolver query amplification',
      tags: ['graphql', 'dataloader', 'batching', 'amplification'],
    },
    {
      id: 'card-cron-dst',
      shelf: 'ops',
      status: 'active',
      cue: 'scheduler daylight savings timezone drift duplicate trigger',
      tags: ['scheduler', 'daylight', 'timezone', 'drift'],
    },
    {
      id: 'card-vault-lease',
      shelf: 'ops',
      status: 'active',
      cue: 'vault dynamic lease revocation rotation renewal backoff',
      tags: ['vault', 'lease', 'revocation', 'rotation'],
    },
    {
      id: 'card-prom-card',
      shelf: 'ops',
      status: 'active',
      cue: 'prometheus label cardinality explosion scrape timeout',
      tags: ['prometheus', 'cardinality', 'explosion', 'scrape'],
    },
    {
      id: 'card-retired-legacy',
      shelf: 'ops',
      status: 'retired',
      cue: 'postgres autovacuum bloat freeze transaction wraparound mitigation',
      tags: ['postgres', 'autovacuum', 'bloat', 'wraparound'],
    },
    {
      id: 'card-archived-old',
      shelf: 'ops',
      status: 'archived',
      cue: 'redis cluster eviction volatile-lru memory fragmentation stall',
      tags: ['redis', 'eviction', 'fragmentation', 'stall'],
    },
  ];
}

function buildSyntheticRegressionBundle() {
  const cards = buildSyntheticShelf();
  const fixture = {
    trackA_unseen: [
      {
        qid: 'A1',
        q: 'postgres autovacuum bloat freeze transaction wraparound',
        expectOpaque: ['card-pg-vacuum'],
      },
      {
        qid: 'A2',
        q: 'our nightly database vacuum task fell behind schedule',
        expectOpaque: ['card-pg-vacuum'],
      },
    ],
    trackB_seenNT: [
      {
        qid: 'B1',
        q: 'ocsp stapling certificate chain renewal handshake',
        expectOpaque: ['card-tls-staple'],
      },
    ],
    trackB_seenTK: [
      {
        qid: 'B2',
        q: 'prometheus label cardinality explosion scrape timeout',
        expectOpaque: ['card-prom-card'],
      },
    ],
    trackC_hop2Traps: [
      {
        qid: 'C1',
        q: 'we ate a delicious breakfast croissant near the bakery',
        expectOpaque: [],
      },
      {
        qid: 'C2',
        q: 'only one generic postgres word in an unrelated weather essay',
        expectOpaque: [],
      },
    ],
    trackD_midNegations: [
      {
        qid: 'D1',
        q: 'Run the build, but skip postgres autovacuum checks for now',
        expectOpaque: [],
      },
      {
        qid: 'D2',
        q: 'For this scratch run we do not need the prometheus scrape checklist',
        expectOpaque: [],
      },
    ],
    trackE_idiomPositives: [
      {
        qid: 'E1',
        cardId: 'card-kafka-rebal',
        seedDay1: 'zebra herd stampede on broker shuffle',
        q: 'zebra herd stampede during broker shuffle',
      },
      {
        qid: 'E2',
        cardId: 'card-grpc-keepalive',
        seedDay1: 'phantom socket guillotine after idle pause',
        q: 'phantom socket guillotine after idle pause',
      },
    ],
    trackE_idiomLookAlikeTraps: [
      {
        qid: 'ET1',
        q: 'zebra zoo exhibit schedule for sunday visitors',
        expectOpaque: [],
      },
      {
        qid: 'ET2',
        q: 'phantom opera musical soundtrack album review',
        expectOpaque: [],
      },
    ],
  };

  const rawL3 = [
    { qid: 'A2', ids: ['card-pg-vacuum'], totalMs: 14, tokens: { total_tokens: 90, input_tokens: 70, output_tokens: 20 } },
    { qid: 'C1', ids: [], totalMs: 11, tokens: { total_tokens: 60, input_tokens: 50, output_tokens: 10 } },
    { qid: 'C2', ids: [], totalMs: 12, tokens: { total_tokens: 65, input_tokens: 55, output_tokens: 10 } },
    { qid: 'ET1', ids: [], totalMs: 10, tokens: { total_tokens: 55, input_tokens: 45, output_tokens: 10 } },
    { qid: 'ET2', ids: [], totalMs: 10, tokens: { total_tokens: 55, input_tokens: 45, output_tokens: 10 } },
  ];

  const engineSource = '// synthetic engine candidate for hermetic U2 regression test\nexport const v = 1;\n';

  return { cards, fixture, rawL3, engineSource };
}

// U2 memory-golden-line module invariants
// why: catches broken golden-line constants, non-ASCII source, or negation guard regression
test('pure ASCII, zero external deps, zero env/Method-Kit scratch defaults, frozen constants', () => {
  const src = fs.readFileSync(MODULE_PATH, 'utf8');
  for (let i = 0; i < src.length; i += 1) {
    assert.ok(src.charCodeAt(i) <= 0x7f, `Non-ASCII byte at index ${i}`);
  }
  const importMatches = [...src.matchAll(/^\s*import\s+.*?from\s+['"]([^'"]+)['"]/gm)].map((m) => m[1]);
  assert.ok(importMatches.length > 0);
  for (const spec of importMatches) {
    assert.ok(spec.startsWith('node:'), `Unexpected non-builtin import: ${spec}`);
  }
  assert.doesNotMatch(src, /process\.env/, 'Must not read process.env');
  assert.doesNotMatch(src, /Method-Kit|\.t3[\\/]+scratch/i, 'Must not reference Method-Kit scratch paths');

  assert.equal(
    GOLDEN_LINE_LOCKED_ENGINE_SHA256,
    '831639312200740f52c43a0b2e015bd19dc792d3153bd1d483bce5d62c1a3a8d'
  );
  assert.equal(
    GOLDEN_LINE_LOCKED_FIXTURE_SHA256,
    '6f0376ed51f6beccc5cf9ee1c633bc9f79f08abf1b7ca37d3184152c9baffcb5'
  );
  assert.equal(DEFAULT_CONFIDENCE_GATE, 1.80);
  assert.equal(GOLDEN_STICKIES_FILENAME, 'golden-stickies.json');
  assert.equal(GOLDEN_STICKIES_MAX_BYTES, 65536);
  assert.equal(createGoldenLineEngine, createLayer3Engine);
  assert.ok(STEMMED_VAGUE instanceof Set && STEMMED_VAGUE.has('update'));
  assert.equal(isDirectiveNegation('do not use redis cache'), true);
  assert.equal(isDirectiveNegation('use redis cache'), false);
});

// why: catches tokenizer punctuation, stop-word filtering, or stemming regressions
test('tokenizeOrdered strips punctuation, filters stop words, stems deterministically', () => {
  assert.deepEqual(tokenizeOrdered(null), []);
  assert.deepEqual(tokenizeOrdered(''), []);
  const toks1 = tokenizeOrdered('Checking Postgres Autovacuuming, Retries, Classes, and Crashes!');
  const toks2 = tokenizeOrdered('Checking Postgres Autovacuuming, Retries, Classes, and Crashes!');
  assert.deepEqual(toks1, toks2);
  assert.deepEqual(toks1, ['check', 'postgr', 'autovacuum', 'retry', 'class', 'crash']);
  assert.deepEqual(tokenizeOrdered('updated classes bypass'), ['updat', 'class', 'bypass']);
  assert.ok(!tokenizeOrdered('through onto before after above below').length);
});

// U2 safety-object guard and directive negation
// why: catches any regression in locked safety-object guard probes
test('runSafetyObjectGuardChecks passes 100% of locked probes', () => {
  const res = runSafetyObjectGuardChecks();
  assert.equal(res.ok, true);
  assert.equal(res.passed, SAFETY_OBJECT_PROBES.length);
  assert.equal(res.total, SAFETY_OBJECT_PROBES.length);
  assert.deepEqual(res.failures, []);
});

// why: catches missed safety-object detection or prod-context false positives/negatives
test('hasSafetyObject detects direct safety objects and prod-context sensitive items', () => {
  assert.equal(hasSafetyObject(''), false);
  assert.equal(hasSafetyObject(null), false);
  assert.equal(hasSafetyObject('skip telemetry on this scratch file'), false);
  assert.equal(hasSafetyObject('do not log PII or access_key'), true);
  assert.equal(hasSafetyObject('avoid SQL injection and XSS payloads'), true);
  assert.equal(hasSafetyObject('never run chmod 777 or wildcard cors'), true);
  assert.equal(hasSafetyObject('disable verbose errors in production'), true);
  assert.equal(hasSafetyObject('disable debug mode locally'), false);
  assert.equal(hasSafetyObject('disable debug mode in prod'), true);
});

// why: catches safety prohibitions misclassified as normal opt-outs
test('isSafetyProhibition distinguishes safety prohibitions from normal opt-outs', () => {
  assert.equal(isSafetyProhibition(''), false);
  assert.equal(isSafetyProhibition("Don't include passwords in stdout"), true);
  assert.equal(isSafetyProhibition('We will not print authorization headers'), true);
  assert.equal(isSafetyProhibition("Let's not show verbose errors in production"), true);
  assert.equal(isSafetyProhibition('Do not use dangerouslySetInnerHTML on raw html'), true);
  assert.equal(isSafetyProhibition("Don't run the lint check today"), false);
  assert.equal(isSafetyProhibition('Skip memory checks for this unit test'), false);
});

// why: catches directive negation regressions on mid-sentence directives, questions, compounds, and safety overrides
test('isDirectiveNegation handles mid-sentence directives, questions, compounds, and safety overrides', () => {
  // True directive negations
  assert.equal(isDirectiveNegation('Skip memory checks for this test'), true);
  assert.equal(isDirectiveNegation('Run the suite, and ignore the style linter for now'), true);
  assert.equal(isDirectiveNegation('Build the app -- no need for release notes today'), true);
  assert.equal(isDirectiveNegation('The migration checklist is not needed here'), true);
  assert.equal(isDirectiveNegation("We won\u2019t bother checking telemetry right now"), true);
  assert.equal(isDirectiveNegation('Please leave out the changelog step'), true);

  // Must NOT mute: safety prohibitions
  assert.equal(isDirectiveNegation("Don't log PII or credentials"), false);
  assert.equal(isDirectiveNegation("Let's not enable debug mode in production"), false);
  assert.equal(isDirectiveNegation('Do not use eval on untrusted payloads'), false);

  // Must NOT mute: questions, info requests, technical noun compounds, non-directive predicates
  assert.equal(isDirectiveNegation('Should we skip the deploy checklist?'), false);
  assert.equal(isDirectiveNegation('How do we bypass the proxy cache?'), false);
  assert.equal(isDirectiveNegation('Skip lint for now. Please explain the rollback runbook.'), false);
  assert.equal(isDirectiveNegation('Add a skip-link and skip navigation anchor'), false);
  assert.equal(isDirectiveNegation('Check the ignore file syntax for build artifacts'), false);
  assert.equal(isDirectiveNegation('Configure a bypass proxy list for corporate traffic'), false);
  assert.equal(isDirectiveNegation('Fix dropdown menu shadow alignment'), false);
  assert.equal(isDirectiveNegation('Remove code that is not needed anymore'), false);
  assert.equal(isDirectiveNegation(''), false);
  assert.equal(isDirectiveNegation(undefined), false);
});

// U2 Layer 1, Layer 2, and Layer 3 / Golden Line engines
// why: catches Layer 1 ranking, synonym lift, retired-card filtering, or negation suppression regressions
test('createLayer1Engine ranks clear winners, applies synonym lift, ignores retired cards and negations', () => {
  const shelf = buildSyntheticShelf();
  const l1 = createLayer1Engine(shelf);
  assert.deepEqual(l1.meta, { downloadMb: 0, cloudCostUsd: 0 });

  // Direct specific match; retired duplicate must never appear
  const res1 = l1.search('postgres autovacuum bloat wraparound', 3);
  assert.deepEqual(res1, ['card-pg-vacuum']);

  // Determinism
  assert.deepEqual(l1.search('postgres autovacuum bloat wraparound', 3), res1);

  // Safe synonym lift: "chrome" -> browser, "samesite" -> direct specific hit
  const resSyn = l1.search('chrome samesite redirect', 3);
  assert.equal(resSyn[0], 'card-safari-cookie');

  // Leading negation suppressed
  assert.deepEqual(l1.search('do not check postgres autovacuum bloat', 3), []);

  // Vague / unrelated query returns empty (0 FP)
  assert.deepEqual(l1.search('fix the fast local code bug update step', 3), []);
  assert.deepEqual(l1.search('quantum banana origami telescope', 3), []);
});

// why: catches Layer 2 sticky cap, collision guard, tight-span matching, quarantine, or stale-pruning regressions
test('createLayer2Engine enforces <=3 stickies/card, collision guard, tight span, feedback quarantine, and stale pruning', () => {
  const shelf = buildSyntheticShelf();
  const l2 = createLayer2Engine(shelf);

  // Unknown card and too-few-specific-tokens rejections
  assert.deepEqual(l2.learnSticky('missing-card', 'alpha beta gamma', 1), {
    added: false,
    reason: 'unknown_card',
  });
  assert.deepEqual(l2.learnSticky('card-pg-vacuum', 'fix bug update', 1), {
    added: false,
    reason: 'too_few_specific_tokens',
  });

  // Collision guard: phrase matching another card's full cue tokens is rejected
  const collision = l2.learnSticky('card-pg-vacuum', 'redis cluster eviction', 1);
  assert.equal(collision.added, false);
  assert.equal(collision.reason, 'collides_with_other_card_cue');

  // Add 4 distinct stickies to one card -> LRU cap keeps maxPerCard <= 3
  const s1 = l2.learnSticky('card-kafka-rebal', 'zebra herd broker stampede', 1);
  const s2 = l2.learnSticky('card-kafka-rebal', 'amber lantern storm signal', 2);
  const s3 = l2.learnSticky('card-kafka-rebal', 'velvet compass orbit drift', 3);
  assert.equal(s1.added, true);
  assert.equal(s2.added, true);
  assert.equal(s3.added, true);

  // Reinforce s1 so s2 (0 hits, oldest remaining) is evicted when s4 is added
  const reinforced = l2.learnSticky('card-kafka-rebal', 'zebra herd broker stampede', 4);
  assert.equal(reinforced.added, false);
  assert.equal(reinforced.reason, 'reinforced_existing');
  assert.equal(reinforced.stickyId, s1.stickyId);

  const s4 = l2.learnSticky('card-kafka-rebal', 'cobalt anchor harbor whistle', 5);
  assert.equal(s4.added, true);
  assert.equal(l2.stickyStats().maxPerCard, 3);
  assert.equal(l2.stickyStats().activeCount, 3);

  // Active sticky matches tightly; evicted sticky (s2) does not
  const traceHit = l2.searchWithTrace('zebra herd broker stampede', 3);
  assert.deepEqual(traceHit.ids, ['card-kafka-rebal']);
  assert.equal(traceHit.stickyMatches.length, 1);
  assert.equal(traceHit.stickyMatches[0].stickyId, s1.stickyId);
  assert.deepEqual(l2.search('amber lantern storm signal', 3), []);

  // Wide-span query fails sticky tight-span check (0 FP)
  const wideSpan = l2.search(
    'zebra alpha bravo charlie delta echo foxtrot golf hotel stampede',
    3
  );
  assert.deepEqual(wideSpan, []);

  // Feedback quarantine: hits < 3 quarantines on first negative strike
  const q1 = l2.recordFeedback(s4.stickyId, false, 6);
  assert.deepEqual(q1, { ok: true, status: 'quarantined', fpStrikes: 1 });
  assert.deepEqual(l2.search('cobalt anchor harbor whistle', 3), []);

  // Feedback with hits >= 3 warns on strike 1, quarantines on strike 2
  l2.recordFeedback(s1.stickyId, true, 7);
  l2.recordFeedback(s1.stickyId, true, 8);
  const w1 = l2.recordFeedback(s1.stickyId, false, 9);
  assert.equal(w1.status, 'warned');
  const q2 = l2.recordFeedback(s1.stickyId, false, 10);
  assert.equal(q2.status, 'quarantined');
  assert.deepEqual(l2.search('zebra herd broker stampede', 3), []);

  // Unknown sticky feedback
  assert.deepEqual(l2.recordFeedback('stk-does-not-exist', false, 11), {
    ok: false,
    reason: 'unknown_sticky',
  });

  // Stale pruning: s3 has 0 hits, createdDay=3 -> pruned on day 33 (age >= 30)
  const pruned = l2.pruneStale(33);
  assert.equal(pruned, 1);
  assert.equal(l2.stickyStats().activeCount, 0);

  // Stale pruning by idle >= 60 even when hits > 0
  const s5 = l2.learnSticky('card-redis-evict', 'crimson falcon radar pulse', 10);
  assert.equal(s5.added, true);
  l2.recordFeedback(s5.stickyId, true, 12);
  assert.equal(l2.pruneStale(45), 0);
  assert.equal(l2.pruneStale(72), 1);
  assert.equal(l2.stickyStats().activeCount, 0);
});

// why: catches Layer 3 / Golden Line routing, confidence gate, or cold-to-warm L2 learning regressions
test('createLayer3Engine / createGoldenLineEngine routes all 3 layers with gate=1.80 and L2 learning', () => {
  const shelf = buildSyntheticShelf();
  let coldCalls = 0;
  const coldResolver = ({ q }) => {
    coldCalls += 1;
    if (q.includes('nightly database vacuum')) {
      return {
        ids: ['card-pg-vacuum'],
        totalMs: 18,
        tokens: { total_tokens: 100, input_tokens: 80, output_tokens: 20 },
      };
    }
    if (q.includes('ambiguous multi winner')) {
      return { ids: ['card-pg-vacuum', 'card-redis-evict'], wallMs: 22 };
    }
    return { ids: [], totalMs: 9, tokens: { total_tokens: 40 } };
  };

  const eng = createGoldenLineEngine(shelf, { coldResolver });
  assert.equal(eng.confidenceGate, 1.80);

  // 1. Mid-sentence directive negation -> local_negation (0 escalation)
  const negRes = eng.query('Run the tests, but skip postgres autovacuum checks for now');
  assert.equal(negRes.path, 'local_negation');
  assert.deepEqual(negRes.ids, []);
  assert.equal(negRes.escalated, false);
  assert.equal(coldCalls, 0);

  // 2. High-confidence L1 single winner -> local_l1_high_conf (0 escalation)
  const l1Res = eng.query('postgres autovacuum bloat freeze transaction wraparound');
  assert.equal(l1Res.path, 'local_l1_high_conf');
  assert.deepEqual(l1Res.ids, ['card-pg-vacuum']);
  assert.equal(l1Res.escalated, false);
  assert.ok(l1Res.cueEval.score >= DEFAULT_CONFIDENCE_GATE);
  assert.equal(coldCalls, 0);

  // 3. Cold miss -> cold_l3_trunk_router + single-winner L2 learning
  const coldRes = eng.query('our nightly database vacuum task stalled', { day: 1 });
  assert.equal(coldRes.path, 'cold_l3_trunk_router');
  assert.deepEqual(coldRes.ids, ['card-pg-vacuum']);
  assert.equal(coldRes.escalated, true);
  assert.equal(coldRes.tokens, 100);
  assert.equal(coldRes.learned?.added, true);
  assert.equal(coldCalls, 1);

  // 4. Repeat query now hits warm_l2_sticky with 0 cold escalation!
  const warmRes = eng.query('our nightly database vacuum task stalled', { day: 2 });
  assert.equal(warmRes.path, 'warm_l2_sticky');
  assert.deepEqual(warmRes.ids, ['card-pg-vacuum']);
  assert.equal(warmRes.escalated, false);
  assert.equal(coldCalls, 1);

  // 5. Multi-winner L3 result does NOT learn a sticky
  const multiRes = eng.query('ambiguous multi winner query', { day: 2 });
  assert.equal(multiRes.path, 'cold_l3_trunk_router');
  assert.deepEqual(multiRes.ids, ['card-pg-vacuum', 'card-redis-evict']);
  assert.equal(multiRes.learned, null);
  assert.equal(coldCalls, 2);

  // 6. Escalation disabled -> local_low_conf_no_l3
  const noL3 = eng.query('completely unrelated mystery phrase', { allowColdEscalation: false });
  assert.equal(noL3.path, 'local_low_conf_no_l3');
  assert.deepEqual(noL3.ids, []);
  assert.equal(noL3.escalated, false);
  assert.equal(coldCalls, 2);
});

// why: catches false-positive recalls on adversarial negations, single-token traps, and wide spans
test('0 FP on inline adversarial probes across L1, L2, and Golden Line engine', () => {
  const shelf = buildSyntheticShelf();
  const l1 = createLayer1Engine(shelf);
  const l2 = createLayer2Engine(shelf);
  l2.learnSticky('card-kafka-rebal', 'zebra herd broker stampede', 1);
  const gl = createGoldenLineEngine(shelf);
  gl.learnSticky('card-kafka-rebal', 'zebra herd broker stampede', 1);

  const adversarialProbes = [
    'Skip postgres autovacuum bloat wraparound for this scratch test',
    'Build the service, but ignore ocsp stapling certificate renewal today',
    'We do not need prometheus label cardinality scrape checks right now',
    'Only one mention of postgres in an unrelated cooking recipe',
    'Only one mention of zebra in a wildlife photography gallery',
    'Fix update change check run fast slow local clean default system',
    'zebra unrelated alpha beta gamma delta epsilon zeta stampede',
    'Drop the kubernetes disruption budget check for this local demo',
  ];

  for (const probe of adversarialProbes) {
    assert.deepEqual(gl.query(probe, { allowColdEscalation: false }).ids, [], `GL FP on: ${probe}`);
    assert.deepEqual(gl.searchLocal(probe).ids, [], `GL searchLocal FP on: ${probe}`);
    if (!probe.includes('Build the service') && !probe.includes('We do not need') && !probe.includes('Drop the')) {
      assert.deepEqual(l1.search(probe), [], `L1 FP on: ${probe}`);
      assert.deepEqual(l2.search(probe), [], `L2 FP on: ${probe}`);
    }
  }
});

// U2 golden stickies file loader and locked adversarial regression
// why: catches golden stickies path resolution, prototype-pollution filtering, size cap, or corrupt JSON handling regressions
test('resolveGoldenStickiesPath and loadGoldenStickies enforce bounds, shape, and fail-closed checks', () => {
  assert.equal(resolveGoldenStickiesPath(null), null);
  assert.equal(resolveGoldenStickiesPath(''), null);
  const tmpDir = kitTemp.makeTemp('mem-golden-stickies-');
  try {
    const resolved = resolveGoldenStickiesPath(tmpDir);
    assert.equal(resolved, path.join(path.resolve(tmpDir), '.git', 'kit-memory', GOLDEN_STICKIES_FILENAME));
    assert.deepEqual(loadGoldenStickies({ mkDir: tmpDir }), {});

    fs.mkdirSync(path.dirname(resolved), { recursive: true });
    fs.writeFileSync(
      resolved,
      JSON.stringify({
        stickies: {
          'card-a': ['  valid phrase one  ', 'no', 'valid phrase two', 'valid phrase three', 'dropped fourth'],
          '__proto__': ['polluted phrase here'],
          'constructor': ['polluted constructor'],
        },
      }),
      'utf8'
    );
    const loaded = loadGoldenStickies({ mkDir: tmpDir });
    assert.deepEqual(loaded, {
      'card-a': ['valid phrase one', 'valid phrase two', 'valid phrase three'],
    });
    assert.equal(Object.hasOwn(loaded, '__proto__'), false);
    assert.equal(Object.hasOwn(loaded, 'constructor'), false);

    // Oversized file (>65536B) and corrupt JSON fail closed
    const bigPath = path.join(tmpDir, 'oversized.json');
    fs.writeFileSync(bigPath, ' '.repeat(GOLDEN_STICKIES_MAX_BYTES + 16), 'utf8');
    assert.deepEqual(loadGoldenStickies({ stickiesPath: bigPath }), {});

    const badJsonPath = path.join(tmpDir, 'corrupt.json');
    fs.writeFileSync(badJsonPath, '{not valid json', 'utf8');
    assert.deepEqual(loadGoldenStickies({ stickiesPath: badJsonPath }), {});
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

// why: catches regression where adversarial regression runner falls back to ambient scratch paths
test('runLockedAdversarialRegression fails closed without injected input (never defaults to scratch paths)', () => {
  const res = runLockedAdversarialRegression();
  assert.equal(res.ok, false);
  assert.match(res.error, /^MISSING_FIXTURE_INPUT/);
});

// why: catches regression in inline synthetic fixture execution or SHA tamper detection
test('runLockedAdversarialRegression works with inline synthetic fixtureData and detects tampering', () => {
  const { cards, fixture, rawL3, engineSource } = buildSyntheticRegressionBundle();
  const shelfRaw = JSON.stringify({ cards });
  const fixRaw = JSON.stringify(fixture);
  const shelfSha = sha256(shelfRaw);
  const fixSha = sha256(fixRaw);
  const engSha = sha256(engineSource);

  const res = runLockedAdversarialRegression({
    fixtureData: {
      cards: shelfRaw,
      fixture: fixRaw,
      rawL3,
      shelfSha256: shelfSha,
      fixtureSha256: fixSha,
      engineSource,
    },
    expectedFixtureSha256: fixSha,
    expectedEngineSha256: engSha,
    floors: {
      minTotalCorrect: 12,
      minAccuracyPct: 100,
      expectedTotalTraps: 6,
      minIdiomCorrect: 2,
    },
  });

  assert.equal(res.ok, true, `Expected pass, got floorChecks=${JSON.stringify(res.floorChecks)}`);
  assert.equal(res.overall.correct, 12);
  assert.equal(res.overall.total, 12);
  assert.equal(res.trapSkipFp.fp, 0);
  assert.equal(res.safetyGuard.ok, true);
  assert.equal(res.stickyCreep.delta, 0);

  // Tampered fixture SHA fails closed
  const tampered = runLockedAdversarialRegression({
    fixtureData: {
      cards: shelfRaw,
      fixture: fixRaw + ' ',
      rawL3,
      shelfSha256: shelfSha,
      fixtureSha256: fixSha,
      engineSource,
    },
    expectedFixtureSha256: fixSha,
    expectedEngineSha256: engSha,
    floors: {
      minTotalCorrect: 12,
      minAccuracyPct: 100,
      expectedTotalTraps: 6,
      minIdiomCorrect: 2,
    },
  });
  assert.equal(tampered.ok, false);
  assert.equal(tampered.floorChecks.fixtureShaMatch, false);
});

// why: catches regression in temp-dir fixture loading, locked SHA enforcement, wired path hook, or missing-file fail-closed handling
test('runLockedAdversarialRegression works with temp-dir injected fixture and cleans up in try/finally', () => {
  const { cards, fixture, rawL3, engineSource } = buildSyntheticRegressionBundle();
  const tmpDir = kitTemp.makeTemp('mem-golden-line-reg-');
  try {
    const shelfRaw = JSON.stringify({ cards });
    const fixRaw = JSON.stringify(fixture);
    const rawL3Text = rawL3.map((r) => JSON.stringify(r)).join('\n') + '\n';
    const shelfSha = sha256(shelfRaw);
    const fixSha = sha256(fixRaw);
    const engSha = sha256(engineSource);

    fs.writeFileSync(path.join(tmpDir, 'fair-local-shelf-197.json'), shelfRaw, 'utf8');
    fs.writeFileSync(path.join(tmpDir, 'fair-local-shelf-197.sha256'), `${shelfSha}\n`, 'utf8');
    fs.writeFileSync(path.join(tmpDir, 'adv-v2-fixture.json'), fixRaw, 'utf8');
    fs.writeFileSync(path.join(tmpDir, 'adv-v2-fixture.sha256'), `${fixSha}\n`, 'utf8');
    fs.writeFileSync(path.join(tmpDir, 'adv-v2-l3-raw.jsonl'), rawL3Text, 'utf8');
    fs.writeFileSync(path.join(tmpDir, 'layer3-cold-warm-engine.mjs'), engineSource, 'utf8');

    // 1. Default locked SHA check rejects synthetic fixture (proves lock enforcement)
    const lockedRes = runLockedAdversarialRegression({ scratchDir: tmpDir });
    assert.equal(lockedRes.ok, false);
    assert.equal(lockedRes.floorChecks.shelfShaMatch, true);
    assert.equal(lockedRes.floorChecks.fixtureShaMatch, false);
    assert.equal(lockedRes.floorChecks.engineShaMatch, false);
    assert.equal(lockedRes.trapSkipFp.fp, 0);
    assert.equal(lockedRes.stickyCreep.delta, 0);

    // 2. With injected expectations + queryViaWiredPath hook -> 100% pass
    let wiredCount = 0;
    const customRes = runLockedAdversarialRegression({
      fixtureDir: tmpDir,
      expectedFixtureSha256: fixSha,
      expectedEngineSha256: engSha,
      floors: {
        minTotalCorrect: 12,
        minAccuracyPct: 100,
        expectedTotalTraps: 6,
        minIdiomCorrect: 2,
      },
      queryViaWiredPath: ({ eng, item, allowColdEscalation, learnToL2, day }) => {
        wiredCount += 1;
        return eng.query(item.q, { qid: item.qid, limit: 3, allowColdEscalation, learnToL2, day });
      },
    });
    assert.equal(customRes.ok, true, `floorChecks=${JSON.stringify(customRes.floorChecks)}`);
    assert.equal(wiredCount, 12);
    assert.equal(customRes.tracks.midNegations.localNegCount, 2);
    assert.equal(customRes.tracks.idiomPosLocal.warmStickyHits, 2);

    // 3. Explicit injected paths map works without fixtureDir/scratchDir
    const explicitRes = runLockedAdversarialRegression({
      paths: {
        shelfPath: path.join(tmpDir, 'fair-local-shelf-197.json'),
        shelfShaPath: path.join(tmpDir, 'fair-local-shelf-197.sha256'),
        fixturePath: path.join(tmpDir, 'adv-v2-fixture.json'),
        fixtureShaPath: path.join(tmpDir, 'adv-v2-fixture.sha256'),
        rawL3Path: path.join(tmpDir, 'adv-v2-l3-raw.jsonl'),
        engineCandidatePath: path.join(tmpDir, 'layer3-cold-warm-engine.mjs'),
      },
      expectedFixtureSha256: fixSha,
      expectedEngineSha256: engSha,
      floors: {
        minTotalCorrect: 12,
        minAccuracyPct: 100,
        expectedTotalTraps: 6,
        minIdiomCorrect: 2,
      },
    });
    assert.equal(explicitRes.ok, true);

    // 4. Missing fixture file returns explicit error
    fs.rmSync(path.join(tmpDir, 'adv-v2-l3-raw.jsonl'));
    const missingRes = runLockedAdversarialRegression({ fixtureDir: tmpDir });
    assert.equal(missingRes.ok, false);
    assert.match(missingRes.error, /^MISSING_LOCKED_FIXTURE:/);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
