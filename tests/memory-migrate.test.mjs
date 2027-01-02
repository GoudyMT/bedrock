#!/usr/bin/env node
import { test } from './harness.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';

const require = createRequire(import.meta.url);
const kitTemp = require('../project/.claude/kit-temp.cjs');

import {
  MIGRATION_SCHEMA,
  MIGRATION_RECEIPT_FILENAME,
  L5_NOMINEES_SCHEMA,
  PRE_MIGRATION_SNAPSHOT_PREFIX,
  TOPIC_TRUNK_DEFS,
  resolveMigrationPaths,
  collectSupersededIds,
  classifyArchiveReason,
  classifyCardTrunkAndBranch,
  buildTrunksFromActiveCards,
  selectL5Nominees,
  runMemoryV2Migration,
  rollbackMemoryV2Migration,
} from '../user/kit-tools/memory-migrate.mjs';

function makeTempShelf(setup = {}) {
  const root = kitTemp.makeTemp('mk-migrate-test-');
  const paths = resolveMigrationPaths(root);
  fs.mkdirSync(path.dirname(paths.l1Path), { recursive: true });
  fs.mkdirSync(path.dirname(paths.curatedPath), { recursive: true });

  const toJsonl = (cards) => (cards && cards.length > 0 ? `${cards.map((c) => JSON.stringify(c)).join('\n')}\n` : '');

  if (setup.l1) fs.writeFileSync(paths.l1Path, toJsonl(setup.l1), 'utf8');
  if (setup.seed) fs.writeFileSync(paths.seedPath, toJsonl(setup.seed), 'utf8');
  if (setup.curated) fs.writeFileSync(paths.curatedPath, toJsonl(setup.curated), 'utf8');
  if (setup.l4) fs.writeFileSync(paths.l4ArchivePath, toJsonl(setup.l4), 'utf8');

  return { root, paths };
}

function buildSyntheticCorpus() {
  return {
    l1: [
      { id: 'l1-tier0-security', tier: 0, security: true, cue: 'Never leak credentials', tags: ['security', 'tier-0'] },
      { id: 'l1-core-style', class: 'l1-core', cue: 'Keep replies short and plain', tags: ['style'] },
    ],
    seed: [
      { id: 'mk-blueprint-first', cue: 'Draw a wireframe before writing UI code', tags: ['wireframe', 'owner-pref'] },
      { id: 'mk-pattern-break', cue: 'Fix the root cause pattern on repeated audit findings', tags: ['pattern-break', 'audit'] },
    ],
    curated: [
      // Active universal owner preferences (should stay active & qualify as L5 nominees)
      { id: 'mk-pref-vendor-neutral-baseline-always', cue: 'Always keep baseline workflows vendor neutral', tags: ['vendor-neutral', 'owner-pref'] },
      { id: 'mk-rule-done-means-operating-live', cue: 'Done means verified operating live with measured output', tags: ['operating-live', 'live-proof'] },
      { id: 'mk-pref-measured-numbers-only', cue: 'Report measured numbers only without estimates', tags: ['measured', 'owner-pref'] },
      // Active preference that has a local path (must stay active in L3, but fail L5 border scrub)
      { id: 'mk-pref-local-path-example', cue: `Read files from ${['C:', 'Users', 'Example', 'secret-notes.txt'].join('\\')}`, tags: ['owner-pref'] },
      // Active preference with repo-specific term (must stay active in L3, excluded from L5)
      { id: 'mk-pref-ring-workbench-layout', cue: 'Keep ring-workbench panels aligned', tags: ['ring-workbench', 'owner-pref'] },
      // Standing lock (must NEVER be archived)
      { id: 'mk-lock-rotate-memory-seal-option-c', cue: 'Rotate context cleanly in same thread', tags: ['rotation', 'same-thread'] },
      // Standalone card (kept in L3 standalone list)
      { id: 'mk-trap-ps51-node-eval-quotes', cue: 'Avoid fragile quoting in PowerShell eval calls', tags: ['trap'] },
      // Superseded pair: base card superseded by -v2 card and explicit sup: tag
      { id: 'mk-pref-short-replies', cue: 'Old short reply rule', tags: ['owner-pref'] },
      { id: 'mk-pref-short-replies-v2', cue: 'Short replies with clear action items', tags: ['owner-pref', 'sup:mk-pref-short-replies'] },
      // Capture event (must archive to L4 as capture-event)
      { id: 'mk-cap-EVT-20270101-001', cue: 'Transient session capture event', tags: ['capture'] },
      // Historical shipped-build lock (must archive to L4 as shipped-build-lock)
      { id: 'mk-lock-old-shipped-feature', cue: 'Historical build lock from closed release', tags: ['lock'] },
      // Expired valid_to card (must archive to L4 as expired-valid-to)
      { id: 'mk-temp-expired-note', cue: 'Temporary note with past expiry', valid_to: '2026-01-01T00:00:00.000Z', tags: ['temp'] },
      // Explicitly retired card (must archive to L4 as status-retired)
      { id: 'mk-old-retired-rule', cue: 'Retired workflow rule', status: 'retired', tags: ['workflow'] },
      // Tier-0 security card even if ID looks like a lock (must NEVER archive)
      { id: 'mk-lock-security-pin-never-archive', tier: 0, security: true, cue: 'Tier-0 security lock', tags: ['security'] },
    ],
  };
}

function readJsonlIds(filePath) {
  if (!fs.existsSync(filePath)) return [];
  const raw = fs.readFileSync(filePath, 'utf8');
  return raw
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean)
    .map((l) => String(JSON.parse(l).id));
}

// why: catches drifted migration schema constants or shelf path layout regressions
test('constants and resolveMigrationPaths return expected schema and paths', () => {
  assert.equal(MIGRATION_SCHEMA, 'mk-migration-v2-receipt-v1');
  assert.equal(MIGRATION_RECEIPT_FILENAME, 'migration-v2-receipt.json');
  assert.equal(L5_NOMINEES_SCHEMA, 'mk-l5-nominees-v1');
  assert.equal(PRE_MIGRATION_SNAPSHOT_PREFIX, 'pre-migration-v2-');
  assert.equal(TOPIC_TRUNK_DEFS.length, 6);

  const root = kitTemp.makeTemp('mk-migrate-paths-');
  try {
    const p = resolveMigrationPaths(root);
    assert.equal(p.root, path.resolve(root));
    assert.equal(p.l1Path, path.join(p.root, 'memory', 'l1-core.jsonl'));
    assert.equal(p.seedPath, path.join(p.root, 'memory', 'cards.jsonl'));
    assert.equal(p.curatedPath, path.join(p.root, '.git', 'kit-memory', 'curated-cards.jsonl'));
    assert.equal(p.l4ArchivePath, path.join(p.root, '.git', 'kit-memory', 'l4-archive.jsonl'));
    assert.equal(p.trunksPath, path.join(p.root, '.git', 'kit-memory', 'trunks.json'));
    assert.equal(p.l5NomineesPath, path.join(p.root, '.git', 'kit-memory', 'l5-nominees.json'));
    assert.equal(p.receiptPath, path.join(p.root, '.git', 'kit-memory', MIGRATION_RECEIPT_FILENAME));
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

// why: catches misclassification of superseded, retired, expired, or protected Tier-0/standing-lock cards
test('collectSupersededIds and classifyArchiveReason classify retired, superseded, expired, and protected cards', () => {
  const cards = [
    { id: 'mk-rule-alpha', cue: 'v1' },
    { id: 'mk-rule-alpha-v2', cue: 'v2' },
    { id: 'mk-rule-beta', cue: 'old beta' },
    { id: 'mk-rule-gamma', cue: 'replaces beta', tags: ['sup:mk-rule-beta'] },
  ];
  const sup = collectSupersededIds(cards);
  assert.equal(sup.has('mk-rule-alpha'), true);
  assert.equal(sup.has('mk-rule-beta'), true);
  assert.equal(sup.has('mk-rule-gamma'), false);

  const nowIso = '2027-01-01T12:00:00.000Z';
  assert.equal(classifyArchiveReason({ id: 'mk-rule-alpha' }, sup, { nowIso }), 'superseded-lock');
  assert.equal(classifyArchiveReason({ id: 'mk-cap-EVT-123' }, sup, { nowIso }), 'capture-event');
  assert.equal(classifyArchiveReason({ id: 'mk-temp', valid_to: '2026-12-31T00:00:00.000Z' }, sup, { nowIso }), 'expired-valid-to');
  assert.equal(classifyArchiveReason({ id: 'mk-retired', status: 'retired' }, sup, { nowIso }), 'status-retired');
  assert.equal(classifyArchiveReason({ id: 'mk-lock-historical' }, sup, { nowIso }), 'shipped-build-lock');
  assert.equal(classifyArchiveReason({ id: 'mk-lock-rotate-memory-seal-option-c' }, sup, { nowIso }), null);
  assert.equal(classifyArchiveReason({ id: 'mk-lock-security-pin', security: true }, sup, { nowIso }), null);
  assert.equal(classifyArchiveReason({ id: 'mk-lock-tier0-pin', tier: 0 }, sup, { nowIso }), null);
});

// why: catches dry-run side effects or non-idempotent migration receipts
test('dry-run is strictly idempotent with zero filesystem mutation', () => {
  const { root, paths } = makeTempShelf(buildSyntheticCorpus());
  try {
    const beforeCurated = fs.readFileSync(paths.curatedPath, 'utf8');
    const beforeL1 = fs.readFileSync(paths.l1Path, 'utf8');
    const beforeSeed = fs.readFileSync(paths.seedPath, 'utf8');

    const res1 = runMemoryV2Migration({ mkRoot: root, apply: false, nowIso: '2027-01-01T12:00:00.000Z', nowMs: 1798804800000 });
    const res2 = runMemoryV2Migration({ mkRoot: root, apply: false, nowIso: '2027-01-01T12:00:00.000Z', nowMs: 1798804800000 });

    assert.equal(res1.ok, true);
    assert.equal(res1.applied, false);
    assert.equal(res1.receipt.mode, 'dry-run');
    assert.equal(res1.receipt.zeroLossVerified, true);
    assert.equal(res1.receipt.beforeCount, res1.receipt.afterCount);
    assert.equal(res1.receipt.rollbackSnapshotPath, null);
    assert.deepEqual(res1.receipt, res2.receipt);

    // Zero filesystem mutation: no new files created and source files untouched
    assert.equal(fs.existsSync(paths.l4ArchivePath), false);
    assert.equal(fs.existsSync(paths.trunksPath), false);
    assert.equal(fs.existsSync(paths.l5NomineesPath), false);
    assert.equal(fs.existsSync(paths.receiptPath), false);
    assert.equal(fs.existsSync(paths.snapshotsDir), false);
    assert.equal(fs.readFileSync(paths.curatedPath, 'utf8'), beforeCurated);
    assert.equal(fs.readFileSync(paths.l1Path, 'utf8'), beforeL1);
    assert.equal(fs.readFileSync(paths.seedPath, 'utf8'), beforeSeed);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

// why: catches card loss, wrong shelf placement, trunk coverage drift, or non-idempotent apply runs
test('apply preserves strict card conservation (before === after) across active, archived, and superseded cards', () => {
  const corpus = buildSyntheticCorpus();
  const { root, paths } = makeTempShelf(corpus);
  try {
    const expectedBeforeCount = corpus.l1.length + corpus.seed.length + corpus.curated.length;
    const res = runMemoryV2Migration({
      mkRoot: root,
      apply: true,
      nowIso: '2027-01-01T12:00:00.000Z',
      nowMs: 1798804800001,
    });

    assert.equal(res.ok, true);
    assert.equal(res.applied, true);
    assert.equal(res.receipt.zeroLossVerified, true);
    assert.equal(res.receipt.beforeCount, expectedBeforeCount);
    assert.equal(res.receipt.afterCount, expectedBeforeCount);
    assert.deepEqual(res.receipt.missingIds, []);

    // Verify on-disk union of all shelves equals the exact pre-migration ID set
    const onDiskIds = new Set([
      ...readJsonlIds(paths.l1Path),
      ...readJsonlIds(paths.seedPath),
      ...readJsonlIds(paths.curatedPath),
      ...readJsonlIds(paths.l4ArchivePath),
    ]);
    assert.equal(onDiskIds.size, expectedBeforeCount);

    // Verify archived cards moved to L4 and active/protected cards stayed in curated
    const l4Ids = new Set(readJsonlIds(paths.l4ArchivePath));
    const activeCuratedIds = new Set(readJsonlIds(paths.curatedPath));
    assert.equal(l4Ids.has('mk-pref-short-replies'), true);
    assert.equal(l4Ids.has('mk-cap-EVT-20270101-001'), true);
    assert.equal(l4Ids.has('mk-lock-old-shipped-feature'), true);
    assert.equal(l4Ids.has('mk-temp-expired-note'), true);
    assert.equal(l4Ids.has('mk-old-retired-rule'), true);

    assert.equal(activeCuratedIds.has('mk-pref-short-replies-v2'), true);
    assert.equal(activeCuratedIds.has('mk-lock-rotate-memory-seal-option-c'), true);
    assert.equal(activeCuratedIds.has('mk-lock-security-pin-never-archive'), true);
    assert.equal(activeCuratedIds.has('mk-trap-ps51-node-eval-quotes'), true);

    // Verify trunks and standalone index cover every active L3 card
    const trunksDoc = JSON.parse(fs.readFileSync(paths.trunksPath, 'utf8'));
    assert.ok(trunksDoc.trunkCount >= 1);
    assert.ok(trunksDoc.standaloneCardIds.includes('mk-trap-ps51-node-eval-quotes'));
    assert.equal(
      res.receipt.shelves.trunkLinkedCards + res.receipt.shelves.standalone,
      res.receipt.shelves.l3Active,
    );

    // Re-running apply is idempotent and preserves strict conservation
    const resAgain = runMemoryV2Migration({
      mkRoot: root,
      apply: true,
      nowIso: '2027-01-01T12:05:00.000Z',
      nowMs: 1798805100000,
    });
    assert.equal(resAgain.receipt.beforeCount, expectedBeforeCount);
    assert.equal(resAgain.receipt.afterCount, expectedBeforeCount);
    assert.equal(resAgain.receipt.zeroLossVerified, true);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

// why: catches L5 nominee ranking drift, repo-specific/local-path leakage, or unauthorized L5 auto-writes
test('selectL5Nominees ranks universal owner preferences, excludes repo-specific and border-scrub failures, and never auto-writes L5', () => {
  const corpus = buildSyntheticCorpus();
  const activeCards = [...corpus.seed, ...corpus.curated];
  const nomineesRes = selectL5Nominees(activeCards);

  assert.equal(nomineesRes.schema, L5_NOMINEES_SCHEMA);
  assert.equal(nomineesRes.l5AutoWritten, 0);
  assert.equal(nomineesRes.requiresOwnerYes, true);

  const nomineeIds = nomineesRes.nominees.map((n) => n.id);
  // Top-ranked universal owner preferences appear first
  assert.equal(nomineesRes.top3[0].id, 'mk-pref-vendor-neutral-baseline-always');
  assert.equal(nomineesRes.top3[1].id, 'mk-rule-done-means-operating-live');
  assert.equal(nomineesRes.top3[2].id, 'mk-pref-measured-numbers-only');
  assert.equal(nomineeIds.includes('mk-blueprint-first'), true);
  assert.equal(nomineeIds.includes('mk-pattern-break'), true);

  // Repo-specific card and card with local path must be excluded
  assert.equal(nomineeIds.includes('mk-pref-ring-workbench-layout'), false);
  assert.equal(nomineeIds.includes('mk-pref-local-path-example'), false);

  // Card classification & trunk builder smoke check
  const placement = classifyCardTrunkAndBranch({ id: 'mk-trap-ps51-node-eval-quotes', cue: 'trap' });
  assert.equal(placement.standalone, true);
  const built = buildTrunksFromActiveCards(activeCards);
  assert.ok(built.trunks.length >= 1);
  assert.ok(built.standaloneCardIds.includes('mk-trap-ps51-node-eval-quotes'));
});

// why: catches incomplete migration rollbacks that leave artifacts or alter original shelf bytes
test('rollbackMemoryV2Migration restores the original shelf byte-for-byte', () => {
  const { root, paths } = makeTempShelf(buildSyntheticCorpus());
  try {
    const origL1 = fs.readFileSync(paths.l1Path, 'utf8');
    const origSeed = fs.readFileSync(paths.seedPath, 'utf8');
    const origCurated = fs.readFileSync(paths.curatedPath, 'utf8');

    const applyRes = runMemoryV2Migration({
      mkRoot: root,
      apply: true,
      nowIso: '2027-01-01T12:00:00.000Z',
      nowMs: 1798804800099,
    });
    assert.ok(applyRes.receipt.rollbackSnapshotPath);
    assert.equal(fs.existsSync(paths.l4ArchivePath), true);
    assert.equal(fs.existsSync(paths.trunksPath), true);
    assert.equal(fs.existsSync(paths.l5NomineesPath), true);
    assert.equal(fs.existsSync(paths.receiptPath), true);
    assert.notEqual(fs.readFileSync(paths.curatedPath, 'utf8'), origCurated);

    const rbRes = rollbackMemoryV2Migration(applyRes.receipt.rollbackSnapshotPath, { mkRoot: root });
    assert.equal(rbRes.ok, true);
    assert.equal(rbRes.restoredBeforeCount, applyRes.receipt.beforeCount);

    // Original files are byte-exact; newly created migration artifacts are removed
    assert.equal(fs.readFileSync(paths.l1Path, 'utf8'), origL1);
    assert.equal(fs.readFileSync(paths.seedPath, 'utf8'), origSeed);
    assert.equal(fs.readFileSync(paths.curatedPath, 'utf8'), origCurated);
    assert.equal(fs.existsSync(paths.l4ArchivePath), false);
    assert.equal(fs.existsSync(paths.trunksPath), false);
    assert.equal(fs.existsSync(paths.l5NomineesPath), false);
    assert.equal(fs.existsSync(paths.receiptPath), false);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

// why: catches silent dropping of duplicate card IDs across curated and l4-archive or row-count drift during migration
test('runMemoryV2Migration aborts before any write on duplicate card IDs and verifies row count conservation', () => {
  // Case 1: duplicate ID within curated-cards.jsonl
  const corpusDupCurated = buildSyntheticCorpus();
  corpusDupCurated.curated.push({
    id: 'mk-pref-measured-numbers-only',
    cue: 'Duplicate row with same ID',
    tags: ['owner-pref'],
  });
  const shelf1 = makeTempShelf(corpusDupCurated);
  try {
    const beforeRaw = fs.readFileSync(shelf1.paths.curatedPath, 'utf8');
    const res = runMemoryV2Migration({
      mkRoot: shelf1.root,
      apply: true,
      nowIso: '2027-01-01T12:00:00.000Z',
      nowMs: 1798804800201,
    });
    assert.equal(res.ok, false);
    assert.equal(res.applied, false);
    assert.equal(res.reason, 'MIGRATION_DUPLICATE_ID_ABORT');
    assert.deepEqual(res.duplicateIds, ['mk-pref-measured-numbers-only']);
    assert.equal(fs.readFileSync(shelf1.paths.curatedPath, 'utf8'), beforeRaw);
    assert.equal(fs.existsSync(shelf1.paths.l4ArchivePath), false);
    assert.equal(fs.existsSync(shelf1.paths.trunksPath), false);
    assert.equal(fs.existsSync(shelf1.paths.receiptPath), false);
  } finally {
    fs.rmSync(shelf1.root, { recursive: true, force: true });
  }

  // Case 2: duplicate ID across curated-cards.jsonl and existing l4-archive.jsonl
  const corpusDupCross = buildSyntheticCorpus();
  corpusDupCross.l4 = [
    { id: 'mk-cap-EVT-20270101-001', cue: 'Already present in L4 archive', tags: ['capture'] },
  ];
  const shelf2 = makeTempShelf(corpusDupCross);
  try {
    const beforeCurated = fs.readFileSync(shelf2.paths.curatedPath, 'utf8');
    const beforeL4 = fs.readFileSync(shelf2.paths.l4ArchivePath, 'utf8');
    const res = runMemoryV2Migration({
      mkRoot: shelf2.root,
      apply: true,
      nowIso: '2027-01-01T12:00:00.000Z',
      nowMs: 1798804800202,
    });
    assert.equal(res.ok, false);
    assert.equal(res.reason, 'MIGRATION_DUPLICATE_ID_ABORT');
    assert.deepEqual(res.duplicateIds, ['mk-cap-EVT-20270101-001']);
    assert.equal(fs.readFileSync(shelf2.paths.curatedPath, 'utf8'), beforeCurated);
    assert.equal(fs.readFileSync(shelf2.paths.l4ArchivePath, 'utf8'), beforeL4);
    assert.equal(fs.existsSync(shelf2.paths.receiptPath), false);
  } finally {
    fs.rmSync(shelf2.root, { recursive: true, force: true });
  }

  // Case 3: clean corpus records matching beforeRowCount and afterRowCount
  const cleanShelf = makeTempShelf(buildSyntheticCorpus());
  try {
    const res = runMemoryV2Migration({
      mkRoot: cleanShelf.root,
      apply: true,
      nowIso: '2027-01-01T12:00:00.000Z',
      nowMs: 1798804800203,
    });
    assert.equal(res.ok, true);
    assert.equal(res.receipt.beforeRowCount, res.receipt.afterRowCount);
    assert.equal(res.receipt.beforeRowCount, res.receipt.beforeCount);
    assert.equal(res.receipt.zeroLossVerified, true);
  } finally {
    fs.rmSync(cleanShelf.root, { recursive: true, force: true });
  }
});

// why: catches re-serialization mutating archived rawLine bytes (breaking HMAC signatures) or omitting archiveReasons in receipt
test('runMemoryV2Migration preserves archived card rawLine verbatim in l4-archive.jsonl and records archiveReasons in receipt', () => {
  const corpus = buildSyntheticCorpus();
  const signedArchiveCard = {
    id: 'mk-cap-EVT-20270101-999',
    cue: 'Signed capture event with HMAC',
    tags: ['capture'],
    kid: 'k1',
    hmac: 'abcdef0123456789abcdef0123456789abcdef0123456789abcdef0123456789',
  };
  corpus.curated.push(signedArchiveCard);
  const expectedRawLine = JSON.stringify(signedArchiveCard);

  const { root, paths } = makeTempShelf(corpus);
  try {
    const res = runMemoryV2Migration({
      mkRoot: root,
      apply: true,
      nowIso: '2027-01-01T12:00:00.000Z',
      nowMs: 1798804800301,
    });
    assert.equal(res.ok, true);

    const l4Lines = fs.readFileSync(paths.l4ArchivePath, 'utf8')
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter(Boolean);
    assert.ok(l4Lines.includes(expectedRawLine), 'archived card rawLine must be preserved verbatim');

    const parsedSigned = JSON.parse(l4Lines.find((l) => l.includes('mk-cap-EVT-20270101-999')));
    assert.equal(parsedSigned.archivedReason, undefined);
    assert.equal(parsedSigned.archivedAt, undefined);
    assert.equal(parsedSigned.archivedTo, undefined);
    assert.equal(parsedSigned.hmac, signedArchiveCard.hmac);

    assert.equal(res.receipt.archiveReasons['mk-cap-EVT-20270101-999'], 'capture-event');
    assert.equal(res.receipt.archiveReasons['mk-pref-short-replies'], 'superseded-lock');
    assert.equal(res.receipt.archiveReasons['mk-lock-old-shipped-feature'], 'shipped-build-lock');
    assert.equal(res.receipt.archiveReasons['mk-temp-expired-note'], 'expired-valid-to');
    assert.equal(res.receipt.archiveReasons['mk-old-retired-rule'], 'status-retired');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
