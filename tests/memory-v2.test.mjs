#!/usr/bin/env node
import { test } from './harness.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const kitTemp = require('../project/.claude/kit-temp.cjs');

import {
  TRUNK_MIN_BRANCHES,
  TRUNK_MAX_BRANCHES,
  BRANCH_MIN_RULES,
  BRANCH_MAX_RULES,
  BRANCH_MAX_PARTS,
  BRANCH_MIN_TAGS,
  BRANCH_MAX_TAGS,
  TRIAGE_OCCUPANCY_THRESHOLD,
  TRUNKS_STORE_SCHEMA,
  L4_ARCHIVE_FILENAME,
  L5_NOMINEES_FILENAME,
  L1_CAP_BYTES,
  L1_OVERFLOW_THRESHOLD_PCT,
  L1_RECOMMENDATIONS,
  tokenizeRecall,
  normalizeBranchTags,
  createTrunk,
  addRuleToBranch,
  runThreeStepTriage,
  resolveConflictLadder,
  countTrunksAndBranches,
  loadTrunksStore,
  saveTrunksStore,
  assessL1Overflow,
} from '../user/kit-tools/memory-v2.mjs';

// why: catches altered Memory 2.0 limits or broken L1 overflow threshold check
test('constants match Memory 2.0 owner-locked limits', () => {
  assert.equal(TRUNK_MIN_BRANCHES, 6);
  assert.equal(TRUNK_MAX_BRANCHES, 10);
  assert.equal(BRANCH_MIN_RULES, 3);
  assert.equal(BRANCH_MAX_RULES, 5);
  assert.equal(BRANCH_MAX_PARTS, 3);
  assert.equal(BRANCH_MIN_TAGS, 5);
  assert.equal(BRANCH_MAX_TAGS, 8);
  assert.equal(TRIAGE_OCCUPANCY_THRESHOLD, 0.80);
  assert.equal(TRUNKS_STORE_SCHEMA, 'mk-trunks-v2');
  assert.equal(L4_ARCHIVE_FILENAME, 'l4-archive.jsonl');
  assert.equal(L5_NOMINEES_FILENAME, 'l5-nominees.json');
  assert.equal(L1_CAP_BYTES, 6144);
  assert.equal(L1_OVERFLOW_THRESHOLD_PCT, 80);
  assert.deepEqual(L1_RECOMMENDATIONS, [
    'keep-in-L1',
    'retire-candidate',
    'move-to-L3',
    'fold-to-trunk-branch',
  ]);
  assert.equal(Object.isFrozen(L1_RECOMMENDATIONS), true);
  const overflow = assessL1Overflow({ l1Cards: [], l3Cards: [], l1Bytes: L1_CAP_BYTES });
  assert.equal(overflow.ownerReviewRequired, true);
  assert.equal(assessL1Overflow({ l1Cards: [], l3Cards: [], l1Bytes: 100 }).ownerReviewRequired, false);
});

// why: catches tokenizeRecall regressions in synonym expansion, stemming, or stop-word filtering
test('tokenizeRecall normalizes, stems, swaps synonyms, and drops stop words', () => {
  const toks = tokenizeRecall('Forbid modifying pull requests without explicit permission for non-coders');
  assert.ok(toks.includes('ban'));
  assert.ok(toks.includes('edit'));
  assert.ok(toks.includes('pr'));
  assert.ok(toks.includes('pull-request'));
  assert.ok(toks.includes('approve'));
  assert.ok(toks.includes('outsider'));
  assert.ok(!toks.includes('for'));
  assert.ok(!toks.includes('the'));
});

// why: catches normalizeBranchTags allowing duplicate tags, non-ASCII characters, or exceeding BRANCH_MAX_TAGS
test('normalizeBranchTags deduplicates, strips non-ASCII, and enforces maxTags', () => {
  const tags = normalizeBranchTags([
    '  Git-Hooks  ',
    'git-hooks',
    'a',
    'Pre_Commit!!',
    'security\u2603pin',
    't1', 't2', 't3', 't4', 't5', 't6', 't7',
  ]);
  assert.equal(tags.length, BRANCH_MAX_TAGS);
  assert.equal(tags[0], 'git-hooks');
  assert.equal(tags[1], 'pre_commit');
  assert.equal(tags[2], 'securitypin');
  assert.equal(new Set(tags).size, tags.length);
});

// why: catches trunk/branch rule splitting regressions across in-place, new-part, sibling overflow, and count aggregation
test('createTrunk, addRuleToBranch (in-place -> new-part -> new-sibling), and countTrunksAndBranches', () => {
  const trunk = createTrunk({
    id: 'trunk-ci',
    topic: 'CI Discipline',
    branches: [
      { id: 'br-lint', topic: 'Lint Rules', tags: ['lint', 'ci', 'format'], rules: [{ text: 'r1' }] },
    ],
  });

  assert.equal(trunk.id, 'trunk-ci');
  assert.equal(trunk.depth, 0);
  assert.equal(trunk.maxBranches, TRUNK_MAX_BRANCHES);
  assert.equal(trunk.branches.length, 1);
  assert.equal(trunk.branches[0].depth, 1);

  // Fill part 1 up to BRANCH_MAX_RULES (5)
  for (let i = 2; i <= BRANCH_MAX_RULES; i += 1) {
    const res = addRuleToBranch(trunk, 'br-lint', `r${i}`);
    assert.equal(res.splitKind, 'in-place');
    assert.equal(res.partIndex, 1);
    assert.equal(res.depth, 1);
  }

  // 6th rule triggers part 2
  const part2 = addRuleToBranch(trunk, 'br-lint', 'r6');
  assert.equal(part2.splitKind, 'new-part');
  assert.equal(part2.partIndex, 2);

  // Fill part 2 and part 3
  for (let i = 7; i <= BRANCH_MAX_RULES * BRANCH_MAX_PARTS; i += 1) {
    addRuleToBranch(trunk, 'br-lint', `r${i}`);
  }
  assert.equal(trunk.branches[0].parts.length, BRANCH_MAX_PARTS);

  // Exceeding 3 parts creates a depth-1 sibling branch
  const sib = addRuleToBranch(trunk, 'br-lint', { text: 'r16', tags: ['overflow'] });
  assert.equal(sib.splitKind, 'new-sibling');
  assert.equal(sib.depth, 1);
  assert.equal(sib.branch.id, 'br-lint-sib2');
  assert.equal(sib.branch.siblingOf, 'br-lint');
  assert.equal(trunk.branches.length, 2);

  const counts = countTrunksAndBranches([trunk]);
  assert.deepEqual(counts, { trunkCount: 1, branchCount: 2, ruleCount: 16 });

  assert.throws(() => addRuleToBranch(null, 'br-lint', 'x'), /INVALID_TRUNK/);
  assert.throws(() => addRuleToBranch(trunk, 'br-missing', 'x'), /BRANCH_NOT_FOUND/);
});

// why: catches trunks store serialization, round-trip metadata loss, or corrupt JSON parse handling regressions
test('saveTrunksStore and loadTrunksStore round-trip in isolated temp directory', () => {
  const tmpDir = kitTemp.makeTemp('mem-v2-store-');
  try {
    const emptyLoad = loadTrunksStore(tmpDir);
    assert.equal(emptyLoad.ok, true);
    assert.equal(emptyLoad.exists, false);
    assert.equal(emptyLoad.trunkCount, 0);

    const trunk = createTrunk({
      id: 'trunk-store',
      topic: 'Store Test',
      branches: [{ id: 'br-a', topic: 'Alpha', tags: ['alpha', 'store'], rules: [{ text: 'rule-a' }] }],
    });

    const saved = saveTrunksStore(tmpDir, [trunk], {
      standaloneCardIds: ['card-1', 'card-2'],
      meta: { source: 'unit-test' },
      nowIso: '2027-01-01T00:00:00.000Z',
    });
    assert.equal(saved.ok, true);
    assert.equal(saved.schema, TRUNKS_STORE_SCHEMA);
    assert.equal(saved.trunkCount, 1);
    assert.equal(saved.branchCount, 1);
    assert.equal(saved.ruleCount, 1);
    assert.equal(saved.standaloneCount, 2);

    const loaded = loadTrunksStore(tmpDir);
    assert.equal(loaded.ok, true);
    assert.equal(loaded.exists, true);
    assert.equal(loaded.schema, TRUNKS_STORE_SCHEMA);
    assert.equal(loaded.updatedAt, '2027-01-01T00:00:00.000Z');
    assert.equal(loaded.trunkCount, 1);
    assert.equal(loaded.branchCount, 1);
    assert.equal(loaded.ruleCount, 1);
    assert.deepEqual(loaded.standaloneCardIds, ['card-1', 'card-2']);
    assert.deepEqual(loaded.meta, { source: 'unit-test' });

    // Corrupted JSON returns ok: false with parse error
    fs.writeFileSync(saved.filePath, '{bad json', 'utf8');
    const badLoad = loadTrunksStore(tmpDir);
    assert.equal(badLoad.ok, false);
    assert.equal(badLoad.exists, true);
    assert.match(badLoad.error, /TRUNKS_STORE_PARSE_ERROR/);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

// why: catches three-step triage failing to archive closed builds, protect security/provenance cards, bundle trunks, or emit ownerAlert without silent deletions
test('runThreeStepTriage: below 80%, Step 1 archive/protect, Step 2 bundle, Step 3 ownerAlert', () => {
  // Below 80%
  const lowRes = runThreeStepTriage({
    shelfName: 'L3',
    budgetBytes: 2000,
    cards: [{ id: 'c1', cue: 'short rule', do: 'keep it' }],
  });
  assert.equal(lowRes.triggered, false);
  assert.equal(lowRes.stepReached, 0);
  assert.equal(lowRes.deletedCount, 0);

  // Step 1: archives closed-build card, protects security & provenance cards
  const step1Cards = [
    { id: 'c-closed', status: 'closed-build', cue: 'old build note', do: 'x'.repeat(220) },
    { id: 'c-sec', status: 'closed-build', security: true, cue: 'never bypass auth', do: 'keep' },
    { id: 'c-prov', status: 'closed-build', source_span_ids: ['span-1'], cue: 'derived note', do: 'keep' },
    { id: 'c-hot', hits: 12, cue: 'frequent rule', do: 'promote me' },
  ];
  const step1Res = runThreeStepTriage({
    shelfName: 'L3',
    budgetBytes: 520,
    cards: step1Cards,
  });
  assert.equal(step1Res.triggered, true);
  assert.equal(step1Res.stepReached, 1);
  assert.equal(step1Res.deletedCount, 0);
  assert.equal(step1Res.archived.length, 1);
  assert.equal(step1Res.archived[0].id, 'c-closed');
  assert.equal(step1Res.archived[0]._archivedTo, 'L4');
  assert.ok(step1Res.kept.some((c) => c.id === 'c-sec'));
  assert.ok(step1Res.kept.some((c) => c.id === 'c-prov'));
  assert.equal(step1Res.promoteCandidates.length, 1);
  assert.equal(step1Res.promoteCandidates[0].id, 'c-hot');

  // Step 2: bundles verbose loose cards into compact Trunk->Branch under 80%
  const step2Cards = [
    { id: 'b1', topic: 'testing', tags: ['testing', 'unit'], cue: 'test rule 1', do: 'run tests', note: 'n'.repeat(180) },
    { id: 'b2', topic: 'testing', tags: ['testing', 'unit'], cue: 'test rule 2', do: 'check asserts', note: 'n'.repeat(180) },
    { id: 'b3', topic: 'testing', tags: ['testing', 'unit'], cue: 'test rule 3', do: 'clean temps', note: 'n'.repeat(180) },
  ];
  const step2Res = runThreeStepTriage({
    shelfName: 'L3',
    budgetBytes: 800,
    cards: step2Cards,
  });
  assert.equal(step2Res.triggered, true);
  assert.equal(step2Res.stepReached, 2);
  assert.equal(step2Res.deletedCount, 0);
  assert.equal(step2Res.bundledTrunks.length, 1);
  assert.equal(step2Res.ownerAlert, null);

  // Step 3: still >= 80% after Step 1 & Step 2 -> emits ownerAlert, zero silent deletions
  const step3Res = runThreeStepTriage({
    shelfName: 'L3',
    budgetBytes: 200,
    cards: step2Cards,
  });
  assert.equal(step3Res.triggered, true);
  assert.equal(step3Res.stepReached, 3);
  assert.equal(step3Res.deletedCount, 0);
  assert.ok(step3Res.ownerAlert);
  assert.equal(step3Res.ownerAlert.options.length, 3);
  assert.deepEqual(step3Res.ownerAlert.options.map((o) => o.key), ['A', 'B', 'C']);
});

// why: catches conflict ladder priority inversions across Tier-0, Live Chat, Project, and Global layers or dropped same-tier ties
test('resolveConflictLadder enforces Tier-0 > Live Chat > Project > Global and keeps ties', () => {
  const entries = [
    { id: 'global-style', _layer: 'L5', conflictKey: 'deploy-policy', do: 'auto deploy' },
    { id: 'proj-style', _layer: 'L3', conflictKey: 'deploy-policy', do: 'stage deploy' },
    { id: 'live-style', _layer: 'LIVE', conflictKey: 'deploy-policy', do: 'manual deploy' },
    { id: 'tier0-sec', tier: 0, security: true, conflictKey: 'deploy-policy', do: 'owner approval required' },
    { id: 'proj-a', _layer: 'L3', conflictKey: 'lint-topic', do: 'use eslint' },
    { id: 'proj-b', _layer: 'L2', conflictKey: 'lint-topic', do: 'use prettier' },
  ];

  const res = resolveConflictLadder(entries);
  const winnerIds = res.winners.map((w) => w.id);

  // Tier-0 beats Live, Project, and Global on deploy-policy
  assert.ok(winnerIds.includes('tier0-sec'));
  assert.ok(!winnerIds.includes('live-style'));
  assert.ok(!winnerIds.includes('proj-style'));
  assert.ok(!winnerIds.includes('global-style'));

  // Same-tier Project entries on lint-topic both remain winners
  assert.ok(winnerIds.includes('proj-a'));
  assert.ok(winnerIds.includes('proj-b'));

  assert.equal(res.overridden.length, 3);
  assert.equal(res.telemetryTags.length, 3);
  assert.ok(res.telemetryTags.every((t) => t.startsWith('[override: TIER-0 > ') && t.endsWith(' on deploy-policy]')));
});

// why: catches assessL1Overflow mutating L1 or falsely triggering owner review below the 80% threshold
test('assessL1Overflow below 80% is read-only with ownerReviewRequired: false', () => {
  const l1Cards = [
    { id: 'l1-sec-1', security: true, cue: 'CANNOT DO force push', do: 'block force push' },
    { id: 'l1-pref-1', cue: 'short replies', do: 'keep answers concise' },
  ];
  const snapshot = structuredClone(l1Cards);

  const res = assessL1Overflow({
    l1Cards,
    l1Bytes: 4000, // ~65.1% of 6144
  });

  assert.equal(res.readOnly, true);
  assert.equal(res.l1Mutated, false);
  assert.equal(res.overThreshold, false);
  assert.equal(res.ownerReviewRequired, false);
  assert.equal(res.l1CapBytes, L1_CAP_BYTES);
  assert.equal(res.thresholdPct, L1_OVERFLOW_THRESHOLD_PCT);
  assert.equal(res.actionableCount, 0);
  assert.deepEqual(res.recommendations, []);
  assert.deepEqual(l1Cards, snapshot);
});

// why: catches assessL1Overflow misclassifying overflow recommendations or mutating input L1/L3/L5 fixtures at or above 80%
test('assessL1Overflow at/above 80% classifies all 4 categories without mutating L1', () => {
  const l1Cards = [
    // keep-in-L1 (security / trap / CANNOT DO)
    { id: 'l1-sec-lock', security: true, cue: 'block credential leaks', do: 'never log tokens' },
    { id: 'l1-trap-lock', kind: 'trap', cue: 'windows path trap', do: 'verify repo path' },
    // retire-candidate (superseded, fileExists: false, L5 duplicate)
    { id: 'l1-old-sup', supersededBy: 'l1-new-1', cue: 'old rule', do: 'replaced' },
    { id: 'l1-missing-file', fileExists: false, cue: 'deleted script rule', do: 'old path' },
    { id: 'l1-dup-global', cue: 'always run unit tests before merge', do: 'verify green suite', note: 'global ci rule' },
    // fold-to-trunk-branch (family prefix + shared tag)
    { id: 'mk-l1-owner-style-1', cue: 'plain english', do: 'avoid jargon' },
    { id: 'mk-l1-owner-style-2', cue: 'short bullets', do: 'max 3 lines' },
    { id: 'l1-tag-a', tags: ['dashboard'], cue: 'drawer ordering', do: 'active first' },
    { id: 'l1-tag-b', tags: ['dashboard'], cue: 'score colors', do: 'amber for drift' },
    // move-to-L3 (dup in L3, project-specific file, standalone non-security pref)
    { id: 'l1-in-l3', cue: 'build command note', do: 'run node --test' },
    { id: 'l1-proj-file', files: ['user/kit-tools/board.mjs'], cue: 'board layout rule', do: 'keep compact' },
    { id: 'l1-misc-pref', cue: 'prefer iso dates', do: 'use yyyy-mm-dd' },
  ];
  const l3Cards = [
    { id: 'l1-in-l3', cue: 'build command note', do: 'run node --test' },
  ];
  const l5Cards = [
    { id: 'l5-global-ci', cue: 'always run unit tests before merge', do: 'verify green suite', note: 'global ci rule' },
  ];

  const l1Snapshot = structuredClone(l1Cards);
  const l3Snapshot = structuredClone(l3Cards);
  const l5Snapshot = structuredClone(l5Cards);

  const res = assessL1Overflow({
    l1Cards,
    l3Cards,
    l5Cards,
    l1Bytes: 5100, // ~83.0% of 6144
  });

  assert.equal(res.readOnly, true);
  assert.equal(res.l1Mutated, false);
  assert.equal(res.overThreshold, true);
  assert.equal(res.ownerReviewRequired, true);
  assert.equal(res.totalCards, l1Cards.length);
  assert.equal(res.counts['keep-in-L1'], 2);
  assert.equal(res.counts['retire-candidate'], 3);
  assert.equal(res.counts['fold-to-trunk-branch'], 4);
  assert.equal(res.counts['move-to-L3'], 3);
  assert.equal(res.actionableCount, 10);
  assert.equal(res.topCandidateIds.length, 10);

  const byId = new Map(res.recommendations.map((r) => [r.id, r]));
  assert.equal(byId.get('l1-sec-lock').recommendation, 'keep-in-L1');
  assert.equal(byId.get('l1-trap-lock').recommendation, 'keep-in-L1');
  assert.equal(byId.get('l1-old-sup').recommendation, 'retire-candidate');
  assert.equal(byId.get('l1-missing-file').recommendation, 'retire-candidate');
  assert.equal(byId.get('l1-dup-global').recommendation, 'retire-candidate');
  assert.equal(byId.get('mk-l1-owner-style-1').recommendation, 'fold-to-trunk-branch');
  assert.equal(byId.get('mk-l1-owner-style-2').recommendation, 'fold-to-trunk-branch');
  assert.equal(byId.get('l1-tag-a').recommendation, 'fold-to-trunk-branch');
  assert.equal(byId.get('l1-tag-b').recommendation, 'fold-to-trunk-branch');
  assert.equal(byId.get('l1-in-l3').recommendation, 'move-to-L3');
  assert.equal(byId.get('l1-proj-file').recommendation, 'move-to-L3');
  assert.equal(byId.get('l1-misc-pref').recommendation, 'move-to-L3');

  // Verify zero mutation of any input fixtures
  assert.deepEqual(l1Cards, l1Snapshot);
  assert.deepEqual(l3Cards, l3Snapshot);
  assert.deepEqual(l5Cards, l5Snapshot);
});

// why: catches advisory PACK-HINT cards outranking Global (L5) or Project cards in conflict resolution
test('resolveConflictLadder ranks advisory and PACK-HINT cards strictly below Global (L5) and Project cards', () => {
  const entries = [
    { id: 'global-l5', _layer: 'L5', conflictKey: 'format-policy', do: 'use standard format' },
    { id: 'pack-advisory', advisory: true, _layer: 'LIVE', tier: 0, security: true, conflictKey: 'format-policy', do: 'override format' },
    { id: 'pack-status', status: 'PACK-HINT', _layer: 'L3', conflictKey: 'format-policy', do: 'alternate format' },
    { id: 'proj-l3', _layer: 'L3', conflictKey: 'lint-policy', do: 'run project lint' },
    { id: 'pack-hint-lint', status: 'PACK-HINT', advisory: true, conflictKey: 'lint-policy', do: 'skip project lint' },
  ];

  const res = resolveConflictLadder(entries);
  const winnerIds = res.winners.map((w) => w.id);

  assert.ok(winnerIds.includes('global-l5'));
  assert.ok(!winnerIds.includes('pack-advisory'));
  assert.ok(!winnerIds.includes('pack-status'));
  assert.ok(winnerIds.includes('proj-l3'));
  assert.ok(!winnerIds.includes('pack-hint-lint'));

  const overriddenIds = res.overridden.map((o) => o.loser.id);
  assert.ok(overriddenIds.includes('pack-advisory'));
  assert.ok(overriddenIds.includes('pack-status'));
  assert.ok(overriddenIds.includes('pack-hint-lint'));
  assert.ok(res.overridden.every((o) => o.loserTier === 'pack-hint'));
});
