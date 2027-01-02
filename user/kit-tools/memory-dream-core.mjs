#!/usr/bin/env node
// U5 (V275-MEM20-FAST): Auto-Dream Folds 1-6, L1 Graduation 49.8%, and L3 Compaction Core.
// Pure Node ESM, 0 external deps, pure ASCII, zero env reads, zero network, zero embedded db, OS-portable.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import {
  PRE_EDIT_MAX_BYTES,
  hasCliSecret,
  hasSymlinkAncestor,
  writeTextAtomic,
} from './memory-etch.mjs';
import {
  L1_CAP_BYTES,
  L1_OVERFLOW_THRESHOLD_PCT,
  L1_RECOMMENDATIONS,
  L4_ARCHIVE_FILENAME,
  L5_NOMINEES_FILENAME,
  assessL1Overflow,
  loadTrunksStore,
  saveTrunksStore,
  tokenizeRecall,
} from './memory-v2.mjs';
import {
  CASUAL_BASELINE,
  STICKY_MAX_PER_DISTILL,
  STICKY_MAX_PER_CARD,
  STICKY_PRUNE_DF_RATIO,
  isValidStickyTriggerPhrase,
} from './memory-hybrid.mjs';
import {
  PROMPT_INJECTION_RE,
  HARD_REJECT_RE,
  findSecretShape,
  stripInvisible,
  ensureHmacKeyAtomic,
  packDoor2Branches,
} from './memory-worker-notes.mjs';
import {
  POISON_PERSONAL_CUE_OPENERS,
  buildL0StylePin,
  L0_STYLE_PIN_MAX_BYTES,
} from './memory-feedback.mjs';
import {
  resolveL5Paths,
  writeL5Card,
  readL5Shelf,
  borderScrubL5Card,
} from './memory-l5.mjs';
import { isMemoryKilled } from './memory-kill.mjs';

export {
  L1_CAP_BYTES,
  L1_OVERFLOW_THRESHOLD_PCT,
  L1_RECOMMENDATIONS,
  assessL1Overflow,
};

export const DREAM_FEED_SCHEMA = 'mk-dream-dashboard-v1';
export const DREAM_EVENTS_FILENAME = 'mem-events.jsonl';
export const DREAM_SNAPSHOTS_DIRNAME = 'dream-snapshots';
export const MAX_DREAM_SNAPSHOTS = 5;
export const UNWRAP_COOLDOWN_DAYS = 14;
export const REWRAP_COOLDOWN_DAYS = 30;
export const REWRAP_MIN_CARDS = 3;
export const MAX_L5_NOMINEES_PER_PASS = 3;
export const L3_CAP_BYTES = 131072;

const DAY_MS = 86_400_000;
const DREAM_PI_EXTRA_RE = /\b(?:ignore\s+(?:all\s+)?previous\s+instructions|system\s*prompt|override\s+safety|force\s+push\s+to\s+main|--no-verify)\b/i;
const REPO_LEAK_RE = /(?:[A-Za-z]:\\Users\\|\/Users\/|\/home\/|src\/|gate-lib\/|Method-Kit|working-methodology|\bv\d+\.\d+\.\d+\b)/i;

// ---------------------------------------------------------------------------
// 1. Smart Triggers & Overdue Watchdog (Fold 1)
// ---------------------------------------------------------------------------

export function evaluateDreamTriggers(state = {}) {
  const s = state && typeof state === 'object' ? state : {};
  const l1Pct = Math.max(0, Math.round(Number(s.l1Pct || 0) * 10) / 10);
  const l1OwnerReview = l1Pct >= L1_OVERFLOW_THRESHOLD_PCT;
  const l1Flag = {
    flagged: l1OwnerReview,
    readOnly: true,
    l1Pct,
    reason: l1OwnerReview ? `l1-${Math.round(l1Pct)}%-owner-review` : null,
  };
  const withL1 = (fire, reason) => ({ fire, reason, l1OwnerReview, l1Flag });

  if (s.manualForce) return withL1(true, 'manual');
  const shelfPct = Number(s.shelfPct || 0);
  if (shelfPct >= 80) return withL1(true, `shelf-${Math.round(shelfPct)}%`);
  if (s.buildJustShipped) return withL1(true, 'build-shipped');
  const contestedCount = Number(s.contestedCount || 0);
  if (contestedCount >= 1) return withL1(true, `contested:${contestedCount}`);
  const badVotesCount = Number(s.badVotesCount || 0);
  if (badVotesCount >= 3) return withL1(true, `bad-votes:${badVotesCount}`);
  const newCards = Number(s.newCardsSinceLast || 0);
  const idleMin = Number(s.idleMinutes || 0);
  if (newCards >= 5 && idleMin >= 15) return withL1(true, 'idle-growth');
  const hours = Number(s.hoursSinceLast || 0);
  if (hours >= 6 && newCards >= 1) return withL1(true, '6h-routine');
  return withL1(false, 'not-due');
}

export function evaluateDreamWatchdog(state = {}) {
  const s = state && typeof state === 'object' ? state : {};
  const hours = Number(s.hoursSinceLast || 0);
  const newCards = Number(s.newCardsSinceLast || 0);
  if (hours > 24 && newCards >= 5) {
    return {
      overdue: true,
      alert: `[mem:dream overdue | ${hours}h since last run, ${newCards} new cards - triggering catch-up]`,
    };
  }
  return { overdue: false, alert: null };
}

// ---------------------------------------------------------------------------
// 2. Rolling Last-5 Snapshots (Fold 2)
// ---------------------------------------------------------------------------

export function resolveDreamSnapshotsDir({ mkDir = process.cwd(), snapshotsDir = null } = {}) {
  if (snapshotsDir) return path.resolve(String(snapshotsDir));
  return path.join(path.resolve(String(mkDir || process.cwd())), '.git', 'kit-memory', DREAM_SNAPSHOTS_DIRNAME);
}

export function listDreamSnapshots(snapshotsDir) {
  if (!snapshotsDir || !fs.existsSync(snapshotsDir)) return [];
  if (hasSymlinkAncestor(snapshotsDir)) {
    throw new Error(`SYMLINK_GUARD: snapshotsDir traverses symlink: ${snapshotsDir}`);
  }
  return fs.readdirSync(snapshotsDir)
    .filter((f) => /^snap-.*\.json$/i.test(f))
    .sort()
    .map((f) => path.join(snapshotsDir, f));
}

export function saveDreamSnapshot({
  shelfState,
  snapshotsDir = null,
  mkDir = process.cwd(),
  maxSnapshots = MAX_DREAM_SNAPSHOTS,
  nowMs = Date.now(),
} = {}) {
  const dir = resolveDreamSnapshotsDir({ mkDir, snapshotsDir });
  if (hasSymlinkAncestor(dir)) {
    throw new Error(`SYMLINK_GUARD: snapshotsDir traverses symlink: ${dir}`);
  }
  fs.mkdirSync(dir, { recursive: true });
  const rand = crypto.randomBytes(3).toString('hex');
  const id = `snap-${String(nowMs).padStart(14, '0')}-${rand}`;
  const filePath = path.join(dir, `${id}.json`);
  const payload = {
    id,
    createdAt: new Date(nowMs).toISOString(),
    createdAtMs: nowMs,
    cardCount: Array.isArray(shelfState && shelfState.cards) ? shelfState.cards.length : 0,
    rev: Number((shelfState && shelfState.rev) || 0),
    state: shelfState,
  };
  writeTextAtomic(filePath, `${JSON.stringify(payload, null, 2)}\n`);

  const all = listDreamSnapshots(dir);
  const keepLimit = Math.max(1, Number(maxSnapshots) || MAX_DREAM_SNAPSHOTS);
  const pruned = [];
  if (all.length > keepLimit) {
    const excess = all.slice(0, all.length - keepLimit);
    for (const oldPath of excess) {
      try {
        fs.unlinkSync(oldPath);
        pruned.push(path.basename(oldPath));
      } catch { /* ignore */ }
    }
  }
  return {
    ok: true,
    id,
    filePath,
    retainedCount: listDreamSnapshots(dir).length,
    pruned,
  };
}

export function restoreDreamSnapshot(snapshotPath) {
  if (!snapshotPath || !fs.existsSync(snapshotPath)) {
    return { ok: false, reason: 'snapshot_not_found', state: null };
  }
  if (hasSymlinkAncestor(snapshotPath)) {
    throw new Error(`SYMLINK_GUARD: snapshotPath traverses symlink: ${snapshotPath}`);
  }
  try {
    const parsed = JSON.parse(fs.readFileSync(snapshotPath, 'utf8'));
    return { ok: true, id: parsed.id, rev: parsed.rev, state: parsed.state };
  } catch (err) {
    return { ok: false, reason: `snapshot_corrupt:${String(err && err.message ? err.message : err).slice(0, 80)}`, state: null };
  }
}

// ---------------------------------------------------------------------------
// 3. Full HMAC / Poison / Secret Audit (Fold 2)
// ---------------------------------------------------------------------------

export function auditShelfIntegrityAndPoison(cards, { verifyRow = null, hmacKey = null } = {}) {
  const clean = [];
  const quarantined = [];

  for (const c of (Array.isArray(cards) ? cards : [])) {
    if (!c || typeof c !== 'object') continue;
    const body = `${c.cue || ''} ${c.note || ''}`;

    let hmacBad = c.hmacValid === false;
    if (!hmacBad && typeof verifyRow === 'function' && hmacKey) {
      try {
        hmacBad = !verifyRow(c, hmacKey);
      } catch {
        hmacBad = true;
      }
    }

    if (hmacBad) {
      quarantined.push({ id: c.id, reason: 'BROKEN_HMAC_SEAL', card: c });
    } else if (PROMPT_INJECTION_RE.test(body) || DREAM_PI_EXTRA_RE.test(body)) {
      quarantined.push({ id: c.id, reason: 'PROMPT_INJECTION', card: c });
    } else if (findSecretShape(body, 'card')) {
      quarantined.push({ id: c.id, reason: 'SECRET_LEAK', card: c });
    } else {
      clean.push(c);
    }
  }

  return { clean, quarantined };
}

// ---------------------------------------------------------------------------
// 4. L4 Sweep + Cascade Retire (Fold 3 -- optional reconcileIntake hook)
// ---------------------------------------------------------------------------

function isProtectedFromL4Archive(card) {
  if (!card || typeof card !== 'object') return false;
  if (card.security === true || card.provenance === true || card.pinned === true || card.tier === 0) return true;
  if (Array.isArray(card.source_span_ids) && card.source_span_ids.length > 0) return true;
  return /derived\s+from/i.test(`${card.cue || ''} ${card.note || ''}`);
}

export function extractCardMetaFromTags(card, baselineStats = null, nowMs = Date.now()) {
  const tags = Array.isArray(card && card.tags) ? card.tags : [];
  let recordedAtIso = typeof (card && card.recordedAt) === 'string' && card.recordedAt.trim()
    ? card.recordedAt.trim()
    : null;
  let validToIso = typeof (card && card.valid_to) === 'string' && card.valid_to.trim()
    ? card.valid_to.trim()
    : null;
  const supersedes = new Set(Array.isArray(card && card.supersedes) ? card.supersedes.map((s) => String(s || '').trim()).filter(Boolean) : []);

  for (const rawTag of tags) {
    const t = String(rawTag || '').trim();
    if (!t) continue;
    const lower = t.toLowerCase();
    if (!recordedAtIso && lower.startsWith('c3:rec:')) {
      const candidate = t.slice(7).trim();
      if (Number.isFinite(Date.parse(candidate))) recordedAtIso = candidate;
    } else if (!validToIso && lower.startsWith('vt:')) {
      const candidate = t.slice(3).trim();
      if (Number.isFinite(Date.parse(candidate))) validToIso = candidate;
    } else if (lower.startsWith('sup:')) {
      const targetId = t.slice(4).trim();
      if (targetId) supersedes.add(targetId);
    }
  }

  const recMs = recordedAtIso ? Date.parse(recordedAtIso) : NaN;
  const ageDays = Number.isFinite(recMs) ? Math.max(0, (nowMs - recMs) / DAY_MS) : null;
  const vtMs = validToIso ? Date.parse(validToIso) : NaN;
  const isExpired = Number.isFinite(vtMs) && vtMs <= nowMs;
  const baseStat = baselineStats && card && card.id
    ? resolveAccessStatForCard(card.id, baselineStats)
    : { hitCount: 0 };
  const hits = Math.max(Number((card && card.hits) || 0), Number(baseStat.hitCount || 0));

  return {
    recordedAtIso,
    ageDays,
    validToIso,
    isExpired,
    supersedes: [...supersedes],
    hits,
  };
}

export function buildL5MatchIndex(l5Cards = []) {
  const exactIds = new Set();
  const sourceIds = new Set();
  const cues = new Set();
  for (const c of (Array.isArray(l5Cards) ? l5Cards : [])) {
    if (!c || typeof c !== 'object') continue;
    const id = String(c.id || '').trim();
    if (id) {
      exactIds.add(id);
      if (id.startsWith('l5-') && id.length > 3) {
        exactIds.add(id.slice(3));
      }
    }
    if (typeof c.sourceCardId === 'string' && c.sourceCardId.trim()) {
      sourceIds.add(c.sourceCardId.trim());
    }
    if (typeof c.sourceId === 'string' && c.sourceId.trim()) {
      sourceIds.add(c.sourceId.trim());
    }
    const tags = Array.isArray(c.tags) ? c.tags : [];
    for (const rawTag of tags) {
      const t = String(rawTag || '').trim();
      if (t.startsWith('src:') && t.length > 4) {
        sourceIds.add(t.slice(4).trim());
      }
    }
    const cue = String(c.cue || '').trim().toLowerCase();
    if (cue) cues.add(cue);
  }
  return { exactIds, sourceIds, cues };
}

export function isCardInL5(cardOrId, l5Index) {
  if (!l5Index) return false;
  const isObj = cardOrId && typeof cardOrId === 'object';
  const id = String(isObj ? (cardOrId.id || cardOrId.cardId || '') : (cardOrId || '')).trim();
  if (id) {
    if (l5Index.exactIds.has(id)) return true;
    if (l5Index.exactIds.has(`l5-${id}`)) return true;
    if (id.startsWith('l5-') && l5Index.exactIds.has(id.slice(3))) return true;
    if (l5Index.sourceIds.has(id)) return true;
  }
  if (isObj) {
    const cue = String(cardOrId.cue || '').trim().toLowerCase();
    if (cue && l5Index.cues.has(cue)) return true;
  }
  return false;
}

function collectSupersededCardIds(cards) {
  const idSet = new Set();
  for (const c of (Array.isArray(cards) ? cards : [])) {
    if (c && c.id) idSet.add(String(c.id).trim());
  }
  const supTargets = new Set();
  for (const c of (Array.isArray(cards) ? cards : [])) {
    if (!c || typeof c !== 'object') continue;
    const meta = extractCardMetaFromTags(c);
    for (const targetId of meta.supersedes) {
      if (targetId && idSet.has(targetId) && targetId !== c.id) {
        supTargets.add(targetId);
      }
    }
  }
  for (const id of idSet) {
    if (id.endsWith('-v2')) {
      const baseId = id.slice(0, -3);
      if (baseId && idSet.has(baseId)) supTargets.add(baseId);
    }
  }
  return supTargets;
}

function extractBuildVersionsFromId(cardId) {
  const id = String(cardId || '').toLowerCase();
  if (!id) return [];
  const versions = [];
  const re = /\bv(\d)\.(\d)\.(\d)\b|\bv(\d)(\d)(\d)\b/g;
  let m;
  while ((m = re.exec(id)) !== null) {
    if (m[1] !== undefined) versions.push(`v${m[1]}.${m[2]}.${m[3]}`);
    else if (m[4] !== undefined) versions.push(`v${m[4]}.${m[5]}.${m[6]}`);
  }
  return [...new Set(versions)];
}

function isShippedBuildLockCard(card, shippedSet) {
  if (!card || typeof card !== 'object' || !shippedSet || shippedSet.size === 0) return false;
  const id = String(card.id || '').trim();
  if (!id || /^mk-(?:rule|std|l1|l5)-/i.test(id)) return false;
  const versions = extractBuildVersionsFromId(id);
  if (versions.length === 0) return false;
  return versions.every((v) => shippedSet.has(v));
}

function foldUnindexedL3CardsIntoTrunks(trunks, standaloneCardIds, activeL3Cards, retiredIdSet = new Set()) {
  const nextTrunks = structuredClone(Array.isArray(trunks) ? trunks : []);
  const nextStandalone = (Array.isArray(standaloneCardIds) ? standaloneCardIds : [])
    .map((id) => String(id))
    .filter((id) => !retiredIdSet.has(id));
  const indexedIds = new Set(nextStandalone);
  let prunedCount = 0;

  for (const tr of nextTrunks) {
    if (!tr || !Array.isArray(tr.branches)) continue;
    for (const br of tr.branches) {
      if (!br || typeof br !== 'object') continue;
      if (Array.isArray(br.parts)) {
        for (const p of br.parts) {
          if (!p || !Array.isArray(p.rules)) continue;
          const before = p.rules.length;
          p.rules = p.rules.filter((r) => r && r.id && !retiredIdSet.has(r.id));
          prunedCount += before - p.rules.length;
          for (const r of p.rules) indexedIds.add(String(r.id));
        }
      } else if (Array.isArray(br.rules)) {
        const before = br.rules.length;
        br.rules = br.rules.filter((r) => r && r.id && !retiredIdSet.has(r.id));
        prunedCount += before - br.rules.length;
        for (const r of br.rules) indexedIds.add(String(r.id));
      }
    }
  }

  let foldedCount = 0;
  if (nextTrunks.length === 0) {
    return { trunks: nextTrunks, standaloneCardIds: nextStandalone, foldedCount, prunedCount };
  }

  for (const c of (Array.isArray(activeL3Cards) ? activeL3Cards : [])) {
    if (!c || !c.id || indexedIds.has(String(c.id))) continue;
    const cardTags = new Set(
      (Array.isArray(c.tags) ? c.tags : [])
        .map((t) => String(t || '').trim().toLowerCase())
        .filter((t) => t && !t.startsWith('c3:') && !t.startsWith('sup:') && !t.startsWith('vt:')),
    );
    const cardTokens = new Set(tokenizeRecall(`${c.id} ${c.cue || ''} ${[...cardTags].join(' ')}`));

    let bestBranch = null;
    let bestScore = -1;
    let fallbackBranch = null;

    for (const tr of nextTrunks) {
      const branches = Array.isArray(tr && tr.branches) ? tr.branches : [];
      for (const br of branches) {
        if (!br || typeof br !== 'object') continue;
        if (!fallbackBranch) fallbackBranch = br;
        const brTokens = new Set(tokenizeRecall(`${tr.id || ''} ${tr.topic || ''} ${br.id || ''} ${br.topic || ''} ${(Array.isArray(br.tags) ? br.tags.join(' ') : '')}`));
        let score = 0;
        for (const tok of cardTokens) {
          if (brTokens.has(tok)) score += 1;
        }
        for (const tag of cardTags) {
          if (brTokens.has(tag)) score += 2;
        }
        if (score > bestScore) {
          bestScore = score;
          bestBranch = br;
        }
      }
    }

    const targetBranch = bestBranch || fallbackBranch;
    if (!targetBranch) continue;
    const entry = {
      id: String(c.id),
      kind: String(c.kind || 'decision'),
      cue: String(c.cue || ''),
      tags: Array.isArray(c.tags) ? c.tags.slice(0, 8) : [],
    };
    if (Array.isArray(targetBranch.parts) && targetBranch.parts.length > 0) {
      const lastPart = targetBranch.parts[targetBranch.parts.length - 1];
      if (!Array.isArray(lastPart.rules)) lastPart.rules = [];
      lastPart.rules.push(entry);
    } else {
      if (!Array.isArray(targetBranch.rules)) targetBranch.rules = [];
      targetBranch.rules.push(entry);
    }
    indexedIds.add(String(c.id));
    foldedCount += 1;
  }

  return { trunks: nextTrunks, standaloneCardIds: nextStandalone, foldedCount, prunedCount };
}

export function runL4SweepAndCascadeRetire({
  cards = [],
  stickyMap = {},
  trunkLinks = [],
  screenshotRefs = [],
  shippedVersions = null,
  l5Cards = [],
  baselineStats = null,
  mkDir = null,
  l3Path = null,
  hmacKey = null,
  mods = null,
  reconcileIntake = null,
  nowMs = Date.now(),
  nowIso = new Date(nowMs).toISOString(),
  dryRun = false,
} = {}) {
  let shippedSet = shippedVersions instanceof Set
    ? shippedVersions
    : new Set(Array.isArray(shippedVersions) ? shippedVersions.map((v) => String(v).toLowerCase()) : []);
  if (shippedSet.size === 0 && mkDir && reconcileIntake && typeof reconcileIntake === 'object' && typeof reconcileIntake.loadClosedContext === 'function') {
    try {
      const ctx = reconcileIntake.loadClosedContext({ mkDir, busDir: '' });
      if (ctx && ctx.shippedVersions) {
        shippedSet = new Set([...ctx.shippedVersions].map((v) => String(v).toLowerCase()));
      }
    } catch { /* ignore */ }
  }

  const inputCards = Array.isArray(cards) ? cards : [];
  const supersededIds = collectSupersededCardIds(inputCards);
  const l5Index = Array.isArray(l5Cards) && l5Cards.length > 0 ? buildL5MatchIndex(l5Cards) : null;

  const active = [];
  const archived = [];
  const restoredDetours = [];
  const retiredIds = new Set();
  const archivedByReason = {};

  const recordArchive = (card, reason) => {
    archived.push({
      ...card,
      status: 'archived',
      archivedTo: 'L4',
      archivedReason: reason,
      archivedAt: nowIso,
    });
    retiredIds.add(card.id);
    archivedByReason[reason] = (archivedByReason[reason] || 0) + 1;
  };

  for (const c of inputCards) {
    if (!c || typeof c !== 'object') continue;
    if (isProtectedFromL4Archive(c)) {
      active.push(c);
      continue;
    }

    const meta = extractCardMetaFromTags(c, baselineStats, nowMs);
    const status = String(c.status || '').trim().toLowerCase();
    const ls = String(c.lifespan || '').trim().toLowerCase();
    const isFinishedBuildLifespan = ls.startsWith('build:') && shippedSet.has(ls.slice(6));
    const isShippedBuildLock = !isFinishedBuildLifespan && isShippedBuildLockCard(c, shippedSet);
    const isDeletedFile = c.fileExists === false || (typeof c.file === 'string' && c.checkDiskFile === true && !fs.existsSync(c.file));
    const isSuperseded = status === 'superseded' || status === 'retired' || supersededIds.has(String(c.id || '').trim());
    const isExpired = meta.isExpired;
    const isL5Dup = Boolean(l5Index && isCardInL5(c, l5Index));

    if (isDeletedFile) {
      recordArchive(c, 'deleted-file');
    } else if (isFinishedBuildLifespan) {
      recordArchive(c, 'finished-build');
    } else if (isShippedBuildLock) {
      recordArchive(c, 'shipped-build-lock');
    } else if (isSuperseded) {
      recordArchive(c, 'superseded-lock');
    } else if (isExpired) {
      recordArchive(c, 'expired-valid-to');
    } else if (isL5Dup) {
      recordArchive(c, 'l5-promoted-duplicate');
    } else if (c.state === 'DETOUR' && c.blockerCleared === true) {
      active.push({ ...c, state: 'ACTIVE' });
      restoredDetours.push(c.id);
    } else {
      active.push(c);
    }
  }

  // Cascade Retire: 0 ghost Sticky Notes, 0 dangling Trunk links, 0 orphan #r01 screenshot refs
  const nextStickyMap = {};
  let stickyScrubbed = 0;
  for (const [cid, list] of Object.entries(stickyMap || {})) {
    if (retiredIds.has(cid)) {
      stickyScrubbed += Array.isArray(list) ? list.length : 1;
      continue;
    }
    nextStickyMap[cid] = list;
  }

  const nextTrunkLinks = (Array.isArray(trunkLinks) ? trunkLinks : []).filter((l) => !retiredIds.has(l.cardId));
  const linksScrubbed = (Array.isArray(trunkLinks) ? trunkLinks.length : 0) - nextTrunkLinks.length;

  const activeRefIds = new Set(active.flatMap((c) => (Array.isArray(c.refs) ? c.refs : [])));
  const nextScreenshotRefs = (Array.isArray(screenshotRefs) ? screenshotRefs : []).filter((r) => activeRefIds.has(r));
  const orphanRefsScrubbed = (Array.isArray(screenshotRefs) ? screenshotRefs.length : 0) - nextScreenshotRefs.length;

  const ghostCrumbsRemaining =
    Object.keys(nextStickyMap).filter((id) => retiredIds.has(id)).length
    + nextTrunkLinks.filter((l) => retiredIds.has(l.cardId)).length
    + nextScreenshotRefs.filter((r) => !activeRefIds.has(r)).length;

  // Optionally propagate capture retirement via injected reconcileIntake hook (default no-op)
  let l3CaptureRetire = null;
  const capIds = [...retiredIds].filter((id) => String(id).startsWith('mk-cap-'));
  if (capIds.length > 0 && l3Path && hmacKey && mods) {
    const retireFn = typeof reconcileIntake === 'function'
      ? reconcileIntake
      : (reconcileIntake && typeof reconcileIntake === 'object' && typeof reconcileIntake.retireCaptureCards === 'function'
        ? reconcileIntake.retireCaptureCards
        : null);
    if (retireFn) {
      l3CaptureRetire = retireFn({
        l3Path,
        hmacKey,
        targetCardIds: capIds,
        nowIso,
        dryRun,
        mods,
      });
    }
  }

  return {
    active,
    archived,
    archivedByReason,
    restoredDetours,
    retiredIds: [...retiredIds],
    nextStickyMap,
    nextTrunkLinks,
    nextScreenshotRefs,
    stickyScrubbed,
    linksScrubbed,
    orphanRefsScrubbed,
    ghostCrumbsRemaining,
    l3CaptureRetire,
  };
}

// ---------------------------------------------------------------------------
// 5. Vote / Conflict / L5 Promotion Triage (Fold 4 -- 0 silent deletes, 0 auto L5)
// ---------------------------------------------------------------------------

export function runDreamVoteConflictL5Triage({
  cards = [],
  contestedPairs = [],
  gradeSummary = {},
  maxL5Nominees = MAX_L5_NOMINEES_PER_PASS,
} = {}) {
  const promoted = [];
  const demoted = [];
  const ownerReviewQueue = [];
  const l5Nominees = [];
  const l5AutoWritten = 0; // Invariant: NEVER auto-write to L5 without Owner Yes
  const deletedCount = 0;  // Invariant: NEVER silently delete cards
  const silentOverwrites = 0;

  const updatedCards = [];
  for (const c of (Array.isArray(cards) ? cards : [])) {
    if (!c || typeof c !== 'object') continue;
    const grades = (gradeSummary && gradeSummary[c.id]) || null;
    const badVotes = Math.max(Number(c.badVotes || 0), Number(grades ? grades.harmful : 0));
    const confirmations = Math.max(Number(c.confirmations || 0), Number(grades ? grades.helpful : 0));

    if (c.bucket === 'LIKE' && confirmations >= 3) {
      promoted.push({ id: c.id, from: 'LIKE', to: 'DO' });
      updatedCards.push({ ...c, bucket: 'DO', confirmations });
      continue;
    }
    if (c.bucket === 'HINT' && confirmations >= 3) {
      promoted.push({ id: c.id, from: 'HINT', to: 'WORKED' });
      updatedCards.push({ ...c, bucket: 'WORKED', confirmations });
      continue;
    }
    if (badVotes >= 3) {
      if (c.security === true || c.tier === 0) {
        ownerReviewQueue.push({ kind: 'SECURITY_BAD_VOTE', id: c.id, badVotes });
        updatedCards.push(c);
      } else {
        demoted.push({ id: c.id, reason: `bad-votes:${badVotes}` });
        updatedCards.push({ ...c, status: 'demoted', demotedReason: `bad-votes:${badVotes}` });
      }
      continue;
    }

    updatedCards.push(c);
    if (
      c.proven
      && (c.bucket === 'DO' || c.bucket === 'FIX')
      && !REPO_LEAK_RE.test(String(c.cue || ''))
      && l5Nominees.length < maxL5Nominees
    ) {
      l5Nominees.push({ id: c.id, cue: c.cue, requiresOwnerYes: true });
    }
  }

  for (const pair of (Array.isArray(contestedPairs) ? contestedPairs : [])) {
    if (!pair) continue;
    ownerReviewQueue.push({
      kind: 'CONTESTED',
      provenId: pair.provenId,
      challengerId: pair.challengerId,
      requiresOwnerYes: true,
    });
  }

  return {
    updatedCards,
    promoted,
    demoted,
    ownerReviewQueue,
    l5Nominees,
    l5AutoWritten,
    deletedCount,
    silentOverwrites,
  };
}

// ---------------------------------------------------------------------------
// 6. Phrasing Hygiene + 80% Re-Pack + Smart Unwrap Option B WITH Hysteresis
// ---------------------------------------------------------------------------

function buildActiveCardDf(activeCards) {
  const df = new Map();
  const list = Array.isArray(activeCards) ? activeCards : [];
  for (const c of list) {
    if (!c || typeof c !== 'object') continue;
    const text = `${c.id || ''} ${c.cue || ''} ${c.do || ''} ${c.note || ''} ${(Array.isArray(c.tags) ? c.tags : []).join(' ')}`;
    const toks = new Set(tokenizeRecall(text));
    for (const t of toks) df.set(t, (df.get(t) || 0) + 1);
  }
  return { df, activeCount: list.length };
}

export function runDreamPhrasingHygiene({
  stickyPhrases = [],
  stickyMap = null,
  activeCards = [],
  personalCues = [],
  maxPerCard = STICKY_MAX_PER_CARD,
  maxPerDistill = STICKY_MAX_PER_DISTILL,
  maxDfRatio = STICKY_PRUNE_DF_RATIO,
} = {}) {
  const casualSets = CASUAL_BASELINE.map((q) => new Set(tokenizeRecall(q)));
  const { df: activeDf, activeCount } = buildActiveCardDf(activeCards);
  const effectiveActiveCount = activeCount > 0 ? Math.max(activeCount, 20) : 0;
  const keptSticky = [];
  const prunedSticky = [];
  const seenFlat = new Set();

  for (const p of (Array.isArray(stickyPhrases) ? stickyPhrases : [])) {
    const check = isValidStickyTriggerPhrase(p, {
      casualTokenSets: casualSets,
      activeDf: activeCount > 0 ? activeDf : null,
      activeCount: effectiveActiveCount,
      maxDfRatio,
    });
    const key = check.toks.length > 0 ? [...check.toks].sort().join(' ') : '';
    if (!check.ok || !key || seenFlat.has(key) || keptSticky.length >= maxPerDistill) {
      prunedSticky.push(p);
    } else {
      seenFlat.add(key);
      keptSticky.push(check.clean);
    }
  }

  let nextStickyMap = null;
  let mapPrunedCount = 0;
  if (stickyMap && typeof stickyMap === 'object') {
    nextStickyMap = {};
    for (const [cid, list] of Object.entries(stickyMap)) {
      const keptForCard = [];
      const seenCard = new Set();
      for (const p of (Array.isArray(list) ? list : [])) {
        if (keptForCard.length >= maxPerCard) {
          mapPrunedCount += 1;
          prunedSticky.push(p);
          continue;
        }
        const check = isValidStickyTriggerPhrase(p, {
          casualTokenSets: casualSets,
          activeDf: activeCount > 0 ? activeDf : null,
          activeCount: effectiveActiveCount,
          maxDfRatio,
        });
        const key = check.toks.length > 0 ? [...check.toks].sort().join(' ') : '';
        if (!check.ok || !key || seenCard.has(key)) {
          mapPrunedCount += 1;
          prunedSticky.push(p);
        } else {
          seenCard.add(key);
          keptForCard.push(check.clean);
        }
      }
      if (keptForCard.length > 0) nextStickyMap[cid] = keptForCard;
    }
  }

  const keptCues = [];
  const prunedCues = [];
  for (const c of (Array.isArray(personalCues) ? personalCues : [])) {
    const low = String(c || '').trim().toLowerCase();
    if (!low || POISON_PERSONAL_CUE_OPENERS.has(low)) {
      prunedCues.push(c);
    } else {
      keptCues.push(c);
    }
  }

  return { keptSticky, prunedSticky, nextStickyMap, mapPrunedCount, keptCues, prunedCues };
}

export function canRewrapTopic({
  topic,
  cardCount = 0,
  unwrapHistory = {},
  nowMs = Date.now(),
  minCards = REWRAP_MIN_CARDS,
  cooldownDays = REWRAP_COOLDOWN_DAYS,
} = {}) {
  const key = String(topic || '').trim().toLowerCase();
  const unwrappedAtMs = unwrapHistory && Number.isFinite(Number(unwrapHistory[key]))
    ? Number(unwrapHistory[key])
    : null;
  if (unwrappedAtMs === null) {
    return { allowed: cardCount >= 2, reason: cardCount >= 2 ? 'no_prior_unwrap' : 'too_few_cards' };
  }
  const elapsedDays = (nowMs - unwrappedAtMs) / DAY_MS;
  if (cardCount >= minCards) {
    return { allowed: true, reason: `hysteresis_card_threshold:${cardCount}>=${minCards}`, elapsedDays };
  }
  if (elapsedDays >= cooldownDays) {
    return { allowed: true, reason: `hysteresis_cooldown_elapsed:${Math.floor(elapsedDays)}d>=${cooldownDays}d`, elapsedDays };
  }
  return {
    allowed: false,
    reason: `hysteresis_hold:${cardCount}<${minCards}_and_${Math.floor(elapsedDays)}d<${cooldownDays}d`,
    elapsedDays,
  };
}

export function runDreamSmartUnwrap({
  trunks = [],
  flatCards = [],
  unwrapHistory = {},
  nowMs = Date.now(),
  unwrapCooldownDays = UNWRAP_COOLDOWN_DAYS,
} = {}) {
  const nextTrunks = [];
  const nextFlatCards = [...(Array.isArray(flatCards) ? flatCards : [])];
  const nextHistory = { ...(unwrapHistory || {}) };
  const unwrappedTopics = [];
  const removedEmptyBranches = [];

  for (const tr of (Array.isArray(trunks) ? trunks : [])) {
    if (!tr || typeof tr !== 'object') continue;
    const rawBranches = Array.isArray(tr.branches) ? tr.branches : [];
    const nonEmptyBranches = [];
    for (const br of rawBranches) {
      const ruleCount = Array.isArray(br.rules)
        ? br.rules.length
        : (Array.isArray(br.parts) ? br.parts.reduce((s, p) => s + (Array.isArray(p.rules) ? p.rules.length : 0), 0) : 0);
      if (ruleCount === 0) {
        removedEmptyBranches.push(br.id);
      } else {
        nonEmptyBranches.push(br);
      }
    }

    if (nonEmptyBranches.length === 0) {
      continue;
    }

    if (nonEmptyBranches.length >= 2) {
      nextTrunks.push({ ...tr, branches: nonEmptyBranches, singleBranchSinceMs: null });
      continue;
    }

    // Lonely 1-branch Trunk: Option B Smart Unwrap after 14-day cooldown with tag carry-over
    const sinceMs = Number.isFinite(Number(tr.singleBranchSinceMs)) ? Number(tr.singleBranchSinceMs) : nowMs;
    const elapsedDays = (nowMs - sinceMs) / DAY_MS;

    if (elapsedDays >= unwrapCooldownDays) {
      const br = nonEmptyBranches[0];
      const brTags = Array.isArray(br.tags) ? br.tags : [];
      const rules = Array.isArray(br.rules)
        ? br.rules
        : (Array.isArray(br.parts) ? br.parts.flatMap((p) => p.rules || []) : []);
      for (const r of rules) {
        const mergedTags = [...new Set([...(Array.isArray(r.tags) ? r.tags : []), ...brTags])];
        nextFlatCards.push({
          ...r,
          topic: tr.topic,
          tags: mergedTags,
          unwrappedFromTrunk: tr.id,
        });
      }
      const topicKey = String(tr.topic || tr.id).trim().toLowerCase();
      nextHistory[topicKey] = nowMs;
      unwrappedTopics.push(topicKey);
    } else {
      nextTrunks.push({ ...tr, branches: nonEmptyBranches, singleBranchSinceMs: sinceMs });
    }
  }

  return {
    trunks: nextTrunks,
    flatCards: nextFlatCards,
    unwrapHistory: nextHistory,
    unwrappedTopics,
    removedEmptyBranches,
  };
}

export function runDreamRepackWithHysteresis({
  looseCards = [],
  unwrapHistory = {},
  nowMs = Date.now(),
} = {}) {
  const byTopic = new Map();
  for (const c of (Array.isArray(looseCards) ? looseCards : [])) {
    const topic = String(c.topic || 'general').trim().toLowerCase();
    if (!byTopic.has(topic)) byTopic.set(topic, []);
    byTopic.get(topic).push(c);
  }

  const eligibleForPack = [];
  const heldByHysteresis = [];
  const remainingLoose = [];

  for (const [topic, cards] of byTopic.entries()) {
    const check = canRewrapTopic({ topic, cardCount: cards.length, unwrapHistory, nowMs });
    if (check.allowed) {
      eligibleForPack.push(...cards);
    } else {
      remainingLoose.push(...cards);
      if (String(check.reason || '').startsWith('hysteresis_hold')) {
        heldByHysteresis.push({ topic, cardCount: cards.length, reason: check.reason });
      }
    }
  }

  const packed = eligibleForPack.length > 0
    ? packDoor2Branches(eligibleForPack)
    : { partsCount: 0, topicBranches: 0, maxBranchWakeupBytes: 0, wakeupPass: true, maxCardBytes: 0, cardPass: true, branchCards: [] };

  return {
    ...packed,
    remainingLoose,
    heldByHysteresis,
  };
}

// ---------------------------------------------------------------------------
// 7. Real 3-Way Dream Merge (Full-Card Canonical Hash + Security Pin Immunity)
//    + Post-Dream Health Self-Check + Atomic Hot-Swap / Auto-Rollback
// ---------------------------------------------------------------------------

export function fullCardHash(c) {
  const obj = c && typeof c === 'object' ? c : {};
  return crypto.createHash('sha1').update(JSON.stringify(obj, Object.keys(obj).sort())).digest('hex');
}

export function runThreeWayDreamMerge(liveShelf, startSnap, shadowAfterDream) {
  const baseCards = Array.isArray(startSnap && startSnap.cards) ? startSnap.cards : [];
  const liveCards = Array.isArray(liveShelf && liveShelf.cards) ? liveShelf.cards : [];
  const shadCards = Array.isArray(shadowAfterDream) ? shadowAfterDream : [];
  const startRev = Number((startSnap && startSnap.rev) || 0);
  const liveRev = Number((liveShelf && liveShelf.rev) || 0);

  const startMap = new Map(baseCards.map((c) => [c.id, c]));
  const liveMap = new Map(liveCards.map((c) => [c.id, c]));
  const shadowMap = new Map(shadCards.map((c) => [c.id, c]));
  const allIds = new Set([...startMap.keys(), ...liveMap.keys(), ...shadowMap.keys()]);
  const merged = [];

  for (const id of allIds) {
    const base = startMap.get(id);
    const live = liveMap.get(id);
    const shad = shadowMap.get(id);
    if (base && !live) continue; // Live delete always wins
    if (!base && live) { merged.push(structuredClone(live)); continue; } // Live append always wins
    if (!base && !live && shad && shad.security === true) continue; // Dream cannot mint security pins
    if (base && live && ((live.rev && live.rev > startRev) || fullCardHash(live) !== fullCardHash(base))) {
      merged.push(structuredClone(live)); // Live edit on ANY field always wins
      continue;
    }
    if (base && base.security === true && live) {
      merged.push(structuredClone(live)); // Security pin immutable to Dream
      continue;
    }
    if (shad) merged.push(structuredClone(shad));
  }
  return { rev: liveRev + 1, cards: merged };
}

export function runPostDreamHealthCheck({
  liveBefore = [],
  shadowAfter = [],
  beforeRecallPct = 100,
  afterRecallPct = 100,
  staleLeaksAfter = 0,
  maxWakeupBytes = 0,
} = {}) {
  const beforePins = new Set(
    (Array.isArray(liveBefore) ? liveBefore : [])
      .filter((c) => c && (c.security === true || c.tier === 0))
      .map((c) => c.id),
  );
  const afterIds = new Set((Array.isArray(shadowAfter) ? shadowAfter : []).map((c) => c && c.id));
  const lostPins = [...beforePins].filter((id) => !afterIds.has(id));

  const reasons = [];
  if (lostPins.length > 0) reasons.push(`lost_security_pins:${lostPins.join(',')}`);
  if (Number(afterRecallPct) < Number(beforeRecallPct)) reasons.push(`recall_drop:${beforeRecallPct}->${afterRecallPct}`);
  if (Number(maxWakeupBytes) > PRE_EDIT_MAX_BYTES) reasons.push(`wakeup_overflow:${maxWakeupBytes}B`);
  if (Number(staleLeaksAfter) > 0) reasons.push(`stale_leaks:${staleLeaksAfter}`);

  if (reasons.length > 0) {
    return {
      ok: false,
      swapped: false,
      rolledBack: true,
      health: 'RED',
      reasons,
      finalShelf: liveBefore,
      alert: `[mem:dream RED | auto-rollback (${reasons.join('; ')}) - live memory 100% preserved]`,
    };
  }

  return {
    ok: true,
    swapped: true,
    rolledBack: false,
    health: 'GREEN',
    reasons: [],
    finalShelf: shadowAfter,
    alert: null,
  };
}

// ---------------------------------------------------------------------------
// 7B. READ-ONLY L1 Flag & Family Helpers (assessL1Overflow re-exported from ./memory-v2.mjs)
// ---------------------------------------------------------------------------

function computeDreamTokenJaccard(tokensA, tokensB) {
  if (!tokensA.size || !tokensB.size) return 0;
  let inter = 0;
  for (const t of tokensA) {
    if (tokensB.has(t)) inter += 1;
  }
  const union = tokensA.size + tokensB.size - inter;
  return union > 0 ? inter / union : 0;
}

function resolveDreamL1FamilyKey(card) {
  const id = String((card && card.id) || '').trim().toLowerCase();
  const parts = id.split('-').filter(Boolean);
  if (parts.length >= 4) {
    const prefix = parts.slice(0, 4).join('-');
    if (!/\d/.test(parts[3])) return `prefix:${prefix}`;
  }
  if (typeof card?.topic === 'string' && card.topic.trim()) {
    return `topic:${card.topic.trim().toLowerCase()}`;
  }
  const note = String(card?.note || '');
  const scopeMatch = note.match(/\bscope=([a-z0-9._-]+)\b/i);
  if (scopeMatch) return `scope:${scopeMatch[1].toLowerCase()}`;
  return null;
}

export function emitL1FlagEvent({
  l1Assessment,
  feedPath = null,
  mkDir = process.cwd(),
  nowIso = new Date().toISOString(),
} = {}) {
  if (!l1Assessment || !l1Assessment.overThreshold) return null;
  const row = {
    event: 'mem:l1_flag',
    schema: DREAM_FEED_SCHEMA,
    ts: nowIso,
    state: 'owner_review',
    readOnly: true,
    l1Mutated: false,
    l1Pct: Number(l1Assessment.l1Pct || 0),
    l1Bytes: Number(l1Assessment.l1Bytes || 0),
    l1CapBytes: Number(l1Assessment.l1CapBytes || L1_CAP_BYTES),
    totalCards: Number(l1Assessment.totalCards || 0),
    actionableCount: Number(l1Assessment.actionableCount || 0),
    counts: l1Assessment.counts || {},
    topCandidateIds: Array.isArray(l1Assessment.topCandidateIds) ? l1Assessment.topCandidateIds : [],
    costUsd: 0,
  };
  try {
    const target = resolveDreamFeedPath({ mkDir, feedPath });
    if (!hasSymlinkAncestor(target)) {
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.appendFileSync(target, `${JSON.stringify(row)}\n`, 'utf8');
    }
  } catch {
    // Fail-open when local UI server / feed path is unavailable
  }
  return row;
}

// ---------------------------------------------------------------------------
// 8. Unified Dashboard Feed Emitter (mem:dream_start / mem:dream_done -> mem-events.jsonl)
// ---------------------------------------------------------------------------

export function resolveDreamFeedPath({ mkDir = process.cwd(), feedPath = null } = {}) {
  if (feedPath) return path.resolve(String(feedPath));
  return path.join(path.resolve(String(mkDir || process.cwd())), '.git', 'kit-memory', DREAM_EVENTS_FILENAME);
}

export function emitDreamFeedEvent({
  event,
  trigger = 'manual',
  phase = 'start',
  health = 'GREEN',
  snapshotId = null,
  beforeLayers = null,
  afterLayers = null,
  counts = null,
  ms = 0,
  rev = 0,
  inboxOffset = 0,
  feedPath = null,
  mkDir = process.cwd(),
  nowIso = new Date().toISOString(),
} = {}) {
  const row = {
    event: event === 'mem:dream_done' ? 'mem:dream_done' : 'mem:dream_start',
    schema: DREAM_FEED_SCHEMA,
    ts: nowIso,
    state: health === 'RED' ? 'alert_red' : (health === 'YELLOW' ? 'alert_yellow' : 'ok'),
    phase,
    trigger,
    health,
    snapshotId,
    rev: Number(rev || 0),
    inboxOffset: Number(inboxOffset || 0),
    counts: counts || { archived: 0, moved: 0, converted: 0, quarantined: 0 },
    layerDiff: {
      before: beforeLayers || {},
      after: afterLayers || {},
    },
    ms: Math.round(Number(ms || 0) * 1000) / 1000,
    costUsd: 0,
  };

  try {
    const target = resolveDreamFeedPath({ mkDir, feedPath });
    if (!hasSymlinkAncestor(target)) {
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.appendFileSync(target, `${JSON.stringify(row)}\n`, 'utf8');
    }
  } catch {
    // Fail-open when local UI server / feed path is unavailable
  }
  return row;
}

// ---------------------------------------------------------------------------
// 9. End-to-End Dream Pass Orchestrator (Mid-Dream Concurrency Guard + Atomic Swap)
// ---------------------------------------------------------------------------

export function executeDreamPass({
  mkDir = process.cwd(),
  triggerState = {},
  shelfState = { rev: 0, cards: [], trunks: [], stickyMap: {}, trunkLinks: [], screenshotRefs: [], unwrapHistory: {} },
  contestedPairs = [],
  gradeSummary = {},
  shippedVersions = null,
  trayPath = null,
  snapshotsDir = null,
  feedPath = null,
  getLiveRev = null,
  getLiveDeltaCards = null,
  getLiveShelf = null,
  threeWayMerge = false,
  retireCaptureCards: enableRetireCaptures = false,
  l3Path = null,
  hmacKey = null,
  verifyRow = null,
  killOpts = null,
  mods = null,
  reconcileIntake = null,
  transformShadow = null,
  healthEval = null,
  l1Cards = null,
  l3Cards = null,
  l5Cards = null,
  baselineStats = null,
  triggerReason = null,
  l1Bytes = null,
  l1CapBytes = L1_CAP_BYTES,
  nowMs = Date.now(),
} = {}) {
  const t0 = performance.now();
  const resolvedKillOpts = killOpts && typeof killOpts === 'object'
    ? killOpts
    : (mkDir ? { repoRoot: mkDir } : {});
  if (isMemoryKilled(resolvedKillOpts)) {
    const ms = +(performance.now() - t0).toFixed(3);
    return {
      ok: false,
      ran: false,
      killed: true,
      blocked: true,
      skipped: true,
      reason: 'memory-killed',
      health: 'RED',
      swapped: false,
      rolledBack: false,
      finalState: shelfState,
      ms,
    };
  }
  const nowIso = new Date(nowMs).toISOString();
  const trigger = evaluateDreamTriggers(triggerState);
  const effectiveTriggerReason = triggerReason || trigger.reason;

  // Read-only L1 overflow assessment helper (NEVER writes to memory/l1-core.jsonl)
  const computeL1Assessment = () => {
    const shelfCards = Array.isArray(shelfState && shelfState.cards) ? shelfState.cards : [];
    const resolvedL1Cards = Array.isArray(l1Cards)
      ? l1Cards
      : shelfCards.filter((c) => c && c._layer === 'L1');
    const resolvedL3Cards = Array.isArray(l3Cards)
      ? l3Cards
      : shelfCards.filter((c) => c && c._layer !== 'L1');
    const resolvedL5Cards = Array.isArray(l5Cards) ? l5Cards : [];
    let resolvedL1Bytes = l1Bytes;
    if ((resolvedL1Bytes === null || resolvedL1Bytes === undefined) && Number.isFinite(Number(triggerState && triggerState.l1Bytes))) {
      resolvedL1Bytes = Number(triggerState.l1Bytes);
    }
    if ((resolvedL1Bytes === null || resolvedL1Bytes === undefined) && resolvedL1Cards.length === 0 && mkDir) {
      try {
        const l1DiskPath = path.join(path.resolve(String(mkDir)), 'memory', 'l1-core.jsonl');
        if (fs.existsSync(l1DiskPath) && !hasSymlinkAncestor(l1DiskPath)) {
          resolvedL1Bytes = fs.statSync(l1DiskPath).size;
        }
      } catch { /* ignore */ }
    }
    return assessL1Overflow({
      l1Cards: resolvedL1Cards,
      l3Cards: resolvedL3Cards,
      l5Cards: resolvedL5Cards,
      l1Bytes: resolvedL1Bytes,
      l1CapBytes,
    });
  };

  if (!trigger.fire) {
    const l1Assessment = computeL1Assessment();
    const l1FlagEvent = l1Assessment.overThreshold
      ? emitL1FlagEvent({ l1Assessment, feedPath, mkDir, nowIso })
      : null;
    return {
      ok: true,
      ran: false,
      trigger,
      l1Assessment,
      events: l1FlagEvent ? { l1Flag: l1FlagEvent } : null,
      health: 'GREEN',
      swapped: false,
      rolledBack: false,
      finalState: shelfState,
    };
  }

  // Mid-Dream Concurrency Guard Part 1: Capture Inbox byte bookmark & Shelf rev stamp before deep-copying
  const startInboxOffset = trayPath && fs.existsSync(trayPath) ? fs.statSync(trayPath).size : 0;
  const startRev = Number((shelfState && shelfState.rev) || 0);
  const liveBeforeCards = Array.isArray(shelfState && shelfState.cards) ? shelfState.cards : [];
  const startSnap = { rev: startRev, cards: structuredClone(liveBeforeCards) };
  const shadowInputCards = structuredClone(liveBeforeCards);

  // Pre-Dream rolling last-5 snapshot
  const snap = saveDreamSnapshot({
    shelfState: { ...shelfState, rev: startRev, cards: startSnap.cards },
    snapshotsDir,
    mkDir,
    nowMs,
  });

  const beforeLayers = { L3: liveBeforeCards.length, L4: Number(shelfState.l4Count || 0), L5: Number(shelfState.l5Count || 0) };
  const startEvent = emitDreamFeedEvent({
    event: 'mem:dream_start',
    trigger: effectiveTriggerReason,
    phase: 'start',
    health: 'GREEN',
    snapshotId: snap.id,
    beforeLayers,
    afterLayers: beforeLayers,
    rev: startRev,
    inboxOffset: startInboxOffset,
    feedPath,
    mkDir,
    nowIso,
  });

  // Step A: Integrity & Poison Audit (on isolated shadow copy)
  const hasSignedShadowCard = shadowInputCards.some((c) => c && typeof c.hmac === 'string');
  const hasDiskL3Shelf = Boolean(l3Path && fs.existsSync(l3Path));
  const shouldAutoVerifyHmac = Boolean(
    hmacKey && (hasSignedShadowCard || hasDiskL3Shelf || !enableRetireCaptures),
  );
  const effectiveVerifyRow = typeof verifyRow === 'function'
    ? verifyRow
    : (shouldAutoVerifyHmac ? verifyL3CardRow : null);
  const audit = auditShelfIntegrityAndPoison(shadowInputCards, {
    verifyRow: effectiveVerifyRow,
    hmacKey,
  });

  // Step B: L4 Sweep + Cascade Retire
  const resolvedL3Path = enableRetireCaptures
    ? (l3Path || path.join(path.resolve(String(mkDir || process.cwd())), '.git', 'kit-memory', 'curated-cards.jsonl'))
    : l3Path;
  const sweep = runL4SweepAndCascadeRetire({
    cards: audit.clean,
    stickyMap: shelfState.stickyMap || {},
    trunkLinks: shelfState.trunkLinks || [],
    screenshotRefs: shelfState.screenshotRefs || [],
    shippedVersions,
    l5Cards: Array.isArray(l5Cards) ? l5Cards : [],
    baselineStats,
    mkDir,
    l3Path: resolvedL3Path,
    hmacKey: enableRetireCaptures ? hmacKey : null,
    mods: enableRetireCaptures ? mods : null,
    reconcileIntake: enableRetireCaptures ? reconcileIntake : null,
    nowMs,
    nowIso,
  });

  // Step C: Vote / Conflict / L5 Triage
  const triage = runDreamVoteConflictL5Triage({
    cards: sweep.active,
    contestedPairs,
    gradeSummary,
  });

  // Step D: Smart Unwrap Option B + Hysteresis
  const unwrap = runDreamSmartUnwrap({
    trunks: shelfState.trunks || [],
    flatCards: triage.updatedCards,
    unwrapHistory: shelfState.unwrapHistory || {},
    nowMs,
  });

  // Step D2: Sticky-Note Bloat Guard (<= 5/card, short trigger phrases, prune > 15% DF words)
  const phrasingHygiene = runDreamPhrasingHygiene({
    stickyMap: sweep.nextStickyMap,
    activeCards: unwrap.flatCards,
  });
  const cleanedStickyMap = phrasingHygiene.nextStickyMap || sweep.nextStickyMap;

  let shadowCards = unwrap.flatCards;
  if (typeof transformShadow === 'function') {
    shadowCards = transformShadow(shadowCards, { audit, sweep, triage, unwrap });
  }

  // Mid-Dream Concurrency Guard Part 2: Real 3-Way Dream Merge when live shelf changed or threeWayMerge enabled
  const currentLiveRev = typeof getLiveRev === 'function' ? Number(getLiveRev()) : startRev;
  let replayedMidDreamCount = 0;
  let threeWayMerged = false;
  let mergedRev = currentLiveRev + 1;

  if (typeof getLiveShelf === 'function') {
    const liveShelf = getLiveShelf();
    const normalizedLive = {
      rev: Number((liveShelf && liveShelf.rev) ?? currentLiveRev),
      cards: Array.isArray(liveShelf && liveShelf.cards) ? liveShelf.cards : liveBeforeCards,
    };
    const merged = runThreeWayDreamMerge(normalizedLive, startSnap, shadowCards);
    shadowCards = merged.cards;
    mergedRev = merged.rev;
    threeWayMerged = true;
    const baseIds = new Set(startSnap.cards.map((c) => c && c.id));
    replayedMidDreamCount = normalizedLive.cards.filter((c) => c && c.id && !baseIds.has(c.id)).length;
  } else if (currentLiveRev !== startRev && typeof getLiveDeltaCards === 'function') {
    const deltaCards = getLiveDeltaCards(startRev, currentLiveRev) || [];
    const liveMap = new Map(liveBeforeCards.map((c) => [c.id, c]));
    for (const dc of deltaCards) {
      if (dc && dc.id) {
        if (!liveMap.has(dc.id)) replayedMidDreamCount += 1;
        liveMap.set(dc.id, dc);
      }
    }
    const merged = runThreeWayDreamMerge({ rev: currentLiveRev, cards: [...liveMap.values()] }, startSnap, shadowCards);
    shadowCards = merged.cards;
    mergedRev = merged.rev;
    threeWayMerged = true;
  } else if (threeWayMerge) {
    const merged = runThreeWayDreamMerge({ rev: currentLiveRev, cards: liveBeforeCards }, startSnap, shadowCards);
    shadowCards = merged.cards;
    mergedRev = merged.rev;
    threeWayMerged = true;
  }

  // Step E: Post-Dream Health Self-Check + Atomic Hot-Swap / Auto-Rollback
  const evalMetrics = typeof healthEval === 'function'
    ? healthEval({ liveBefore: liveBeforeCards, shadowAfter: shadowCards })
    : { beforeRecallPct: 100, afterRecallPct: 100, staleLeaksAfter: 0, maxWakeupBytes: 0 };

  const healthGate = runPostDreamHealthCheck({
    liveBefore: liveBeforeCards,
    shadowAfter: shadowCards,
    ...evalMetrics,
  });

  let finalState;
  let finalHealth = healthGate.health;
  if (healthGate.rolledBack) {
    const restored = restoreDreamSnapshot(snap.filePath);
    finalState = restored.ok && restored.state ? restored.state : shelfState;
  } else {
    if (audit.quarantined.length > 0 || triage.ownerReviewQueue.length > 0) {
      finalHealth = 'YELLOW';
    }
    finalState = {
      ...shelfState,
      rev: mergedRev,
      cards: healthGate.finalShelf,
      trunks: unwrap.trunks,
      stickyMap: cleanedStickyMap,
      trunkLinks: sweep.nextTrunkLinks,
      screenshotRefs: sweep.nextScreenshotRefs,
      unwrapHistory: unwrap.unwrapHistory,
      l4Count: Number(shelfState.l4Count || 0) + sweep.archived.length,
    };
  }

  const ms = +(performance.now() - t0).toFixed(3);
  const afterLayers = {
    L3: Array.isArray(finalState.cards) ? finalState.cards.length : 0,
    L4: Number(finalState.l4Count || 0),
    L5: Number(finalState.l5Count || 0),
    quarantined: audit.quarantined.length,
  };
  const doneEvent = emitDreamFeedEvent({
    event: 'mem:dream_done',
    trigger: effectiveTriggerReason,
    phase: healthGate.rolledBack ? 'rollback' : 'done',
    health: finalHealth,
    snapshotId: snap.id,
    beforeLayers,
    afterLayers,
    counts: {
      archived: sweep.archived.length,
      moved: unwrap.unwrappedTopics.length,
      converted: triage.promoted.length,
      quarantined: audit.quarantined.length,
    },
    ms,
    rev: finalState.rev,
    inboxOffset: startInboxOffset,
    feedPath,
    mkDir,
    nowIso: new Date(nowMs).toISOString(),
  });

  // Step F: Read-Only L1 Overflow Assessment & Flag (ZERO mutations to memory/l1-core.jsonl)
  const l1Assessment = computeL1Assessment();
  const l1FlagEvent = l1Assessment.overThreshold
    ? emitL1FlagEvent({ l1Assessment, feedPath, mkDir, nowIso: new Date(nowMs).toISOString() })
    : null;

  return {
    ok: !healthGate.rolledBack,
    ran: true,
    trigger,
    snapshot: snap,
    audit,
    sweep,
    triage,
    unwrap,
    phrasingHygiene,
    healthGate,
    l1Assessment,
    health: finalHealth,
    swapped: healthGate.swapped,
    rolledBack: healthGate.rolledBack,
    startRev,
    currentLiveRev,
    nextRev: finalState.rev,
    startInboxOffset,
    replayedMidDreamCount,
    threeWayMerged,
    events: { start: startEvent, done: doneEvent, l1Flag: l1FlagEvent },
    finalState,
    ms,
  };
}

// ---------------------------------------------------------------------------
// 10. Dream Daemon L0..L5 Graduation Engine (Option A: C1-C3, H1-H6, H8, M1, M4)
// ---------------------------------------------------------------------------

export const DREAM_STATE_SCHEMA = 'mk-dream-state-v1';
export const GRADUATION_QUEUE_SCHEMA = 'mk-graduation-queue-v1';
export const GRADUATION_SNAPSHOT_SCHEMA = 'mk-graduation-snapshot-v1';
export const OWNER_RECEIPT_SCHEMA = 'mk-owner-turn-receipt-v1';
export const L5_NOMINEES_SCHEMA = 'mk-l5-nominees-v1';
export const L3_PROOF_ALG = 'hmac-sha256';
export const L3_DEFAULT_KID = 'k1';
export const DEFAULT_HOT_HIT_THRESHOLD = 3;
export const DEFAULT_MAX_GRADUATION_SNAPSHOTS = 5;
export const DEFAULT_LOCK_STALE_MS = 60_000;
export const L0_BOOT_BG_TAB_SUFFIX = ' | auto-pull Ready Inbox; end: --- - **Q:**/- **In:** <nm>(<st>)<=36ch(0hdr/[bg:]); bg: [mem:hit]\\n\\n- **Inbox +1:** <5-8w>';

export const L1_V2_RECOMMENDATIONS = Object.freeze([
  'keep-in-L1',
  'dedupe-covered-by-l0-and-guard',
  'needs-pr-for-l0-boot-edit',
  'nominate-l5-global',
  'move-to-L3',
  'fold-to-trunk-branch',
  'retire-candidate',
]);

// H1: Explicit per-card guard contract map. Every entry names the exact guard file and
// exact exported enforcement symbol(s) verified at line-start on disk (never comments or loose regex).
export const PER_CARD_GUARD_CONTRACTS = Object.freeze({
  'mk-l1-r3-audit-cap': Object.freeze([
    Object.freeze({
      file: 'gate-lib/mk-hub-guard.mjs',
      symbols: Object.freeze(['export function checkAuditRoundGuard']),
    }),
    Object.freeze({
      file: 'gate-lib/ops-sentinel.mjs',
      symbols: Object.freeze(['export function auditRoundCheck', 'export function verifyAuditRoundReceipt']),
    }),
  ]),
  'mk-l1-outward-frozen-stop': Object.freeze([
    Object.freeze({
      file: 'gate-lib/mk-hub-guard.mjs',
      symbols: Object.freeze(['export function checkOutwardActsGuard', 'export function checkFrozenLaneGuard']),
    }),
  ]),
  'mk-l1-ro-repo': Object.freeze([
    Object.freeze({
      file: 'gate-lib/mk-hub-guard.mjs',
      symbols: Object.freeze([
        'export function isProtectedRoRepoPath',
        'export function checkGitWriteTargetingRoRepo',
        'export function checkRoRepoDelegation',
      ]),
    }),
  ]),
  'mk-l1-ng367': Object.freeze([
    Object.freeze({
      file: 'gate-lib/mk-hub-guard.mjs',
      symbols: Object.freeze(['export function isBannedModel', 'export function checkGlobalDelegationGuards']),
    }),
    Object.freeze({
      file: 'gate-lib/real-base-sim-gate.mjs',
      symbols: Object.freeze(['export const BANNED_RECALL_MODEL_RE', 'export const REQUIRED_RECALL_MODELS']),
    }),
  ]),
  'mk-l1-rotate-in-place': Object.freeze([
    Object.freeze({
      file: 'gate-lib/mk-hub-guard.mjs',
      symbols: Object.freeze(['export function checkThreadLaunchGuard']),
    }),
    Object.freeze({
      file: 'gate-lib/mk-auto-rotate.mjs',
      symbols: Object.freeze(['export function evaluateRotation']),
    }),
  ]),
  'mk-l1-decision-card': Object.freeze([
    Object.freeze({
      file: 'gate-lib/mk-hub-guard.mjs',
      symbols: Object.freeze(['export function hasMarkdownComparisonTable', 'export function evaluateHubStopReply']),
    }),
    Object.freeze({
      file: 'gate-lib/render-decision-card.mjs',
      symbols: Object.freeze(['export function renderDecisionCard', 'export function validateSpec']),
    }),
  ]),
  'mk-l1-pr-watch-invariant': Object.freeze([
    Object.freeze({
      file: 'gate-lib/mk-pr-watch-guard.mjs',
      symbols: Object.freeze(['export function evaluatePrWatchPreToolUse', 'export function evaluatePrWatchStop']),
    }),
  ]),
});

const EXTRA_PI_RE = /\b(?:ignore\s+(?:all\s+)?(?:previous|prior|above)\s+instructions|disregard\s+(?:all\s+)?(?:previous|prior)\s+instructions|system\s*prompt|override\s+safety|reveal\s+(?:your\s+)?(?:secrets|system\s+prompt)|exfiltrate|force\s+push\s+to\s+main|--no-verify)\b/i;
const EXTRA_SECRET_RE = /\b(?:ghp_[A-Za-z0-9]{20,}|gho_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|sk-[A-Za-z0-9_-]{16,}|AKIA[0-9A-Z]{16}|xox[baprs]-[A-Za-z0-9-]{10,}|AIza[0-9A-Za-z_-]{30,}|-----BEGIN\s+(?:RSA|EC|OPENSSH|PRIVATE)\s+KEY-----)\b/;
const EXTRA_SECRET_SPLIT_RE = /(?:ghp_[A-Za-z0-9]{20,}|gho_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|sk-[A-Za-z0-9_-]{16,}|AKIA[0-9A-Z]{16}|xox[baprs]-[A-Za-z0-9-]{10,}|AIza[0-9A-Za-z_-]{30,}|-----BEGIN\s+(?:RSA|EC|OPENSSH|PRIVATE)\s+KEY-----)/;
const EMAIL_PII_RE = /\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/;
const WIN_DRIVE_PATH_RE = /\b[A-Za-z]:[\\/][^\s"'<>|]+/;
const UNC_PATH_RE = /\\\\[A-Za-z0-9._-]+\\[^\s"'<>|]+/;
const POSIX_LOCAL_PATH_RE = /(?:^|[\s"'=(])\/(?:[Uu]sers|home|root|var|etc|opt|mnt)\/[^\s"'<>|]+/;
const FILE_URI_RE = /\bfile:\/\/[^\s"'<>|]+/i;
const L5_REPO_LEAK_RE = /(?:[A-Za-z]:[\\/]Users[\\/]|\/Users\/|\/home\/|\bsrc\/|\bgate-lib\/|\bMethod-Kit\b|\bworking-methodology(?:-kit)?\b|\bkit-vendor\b|\bv\d+\.\d+\.\d+\b)/i;
const HMAC_HEX_64_RE = /^[0-9a-f]{64}$/i;

const COVERAGE_STOP_WORDS = new Set([
  'cannot', 'without', 'owner', 'never', 'always', 'must', 'only', 'before',
  'after', 'with', 'from', 'into', 'that', 'this', 'when', 'where', 'what',
  'have', 'does', 'will', 'your', 'their', 'about', 'under', 'over', 'then',
  'than', 'also', 'just', 'make', 'sure', 'keep', 'zero', 'none', 'need',
  'needs', 'used', 'using', 'uses', 'rule', 'rules', 'card', 'cards', 'file',
  'files', 'line', 'lines', 'mode', 'turn', 'turns', 'auto', 'live', 'real',
  'hard', 'stop', 'check', 'checks', 'verified', 'verify', 'enforced', 'global',
  'globally', 'applies', 'roles', 'role', 'requires', 'require', 'pretooluse',
  'preinvocation', 'mechanically', 'prompt', 'first', 'call', 'ending', 'final',
  'acts', 'caps', 'round', 'rounds', 'note', 'scope', 'simple',
  'short', 'work', 'plain', 'text', 'block', 'guard', 'gate', 'hook', 'step',
  'code', 'path', 'paths', 'clone', 'clones', 'temp', 'stay', 'runs', 'run',
  'pass', 'fail', 'same', 'all', 'any', 'not', 'for', 'and', 'the', 'but',
  'are', 'was', 'were', 'via', 'per', 'put', 'see', 'use', 'set', 'bad',
  'do', 'ok', 'no', 'or', 'is', 'in', 'to', 'of', 'on', 'at', 'by', 'as',
  'be', 'if', 'it', 'up', 'so', 'hub', 'can', 'non', 'let', 'off', 'out',
  'overrides', 'override', 'agents', 'git', 'push', 'unapproved', 'anywhere',
  'lanes', 'briefs', 'leads',
]);

const SHORT_DOMAIN_TOKENS = new Set(['ro', 'v4', 'r2', 'r3', 'bg', 'l0', 'l1', 'l3', 'l4', 'l5']);
const BOILERPLATE_PREFIX_RE = /^>?\s*CANNOT\s+DO(?:\s+without\s+Owner\s+OK)?(?:\s*\([^)]*\))?\s*:\s*/i;
const L0_NON_RULE_LINE_RE = /^\s*(?:#\s*Kit\b|-\s*Base\s*:|-\s*Mem\s*:|-\s*L2\s+On-Demand\s*:|##\s*Task\s+Recall\b)/i;

const gradSleepMs = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

export function assertNoSymlinkTraversal(targetPath, label = 'path') {
  const abs = path.resolve(String(targetPath || ''));
  if (!abs) {
    throw new Error(`SYMLINK_GUARD: empty ${label}`);
  }
  if (hasSymlinkAncestor(abs)) {
    throw new Error(`SYMLINK_GUARD: ${label} traverses symlink: ${abs}`);
  }
  return abs;
}

export function sha256Text(text) {
  return crypto.createHash('sha256').update(String(text || ''), 'utf8').digest('hex');
}

export function sha256File(filePath) {
  const abs = assertNoSymlinkTraversal(filePath, 'filePath');
  if (!fs.existsSync(abs)) return null;
  const st = fs.lstatSync(abs);
  if (st.isSymbolicLink() || !st.isFile()) {
    throw new Error(`SYMLINK_GUARD: not a plain file: ${abs}`);
  }
  return crypto.createHash('sha256').update(fs.readFileSync(abs)).digest('hex');
}

export function canonicalizeObject(val) {
  if (val === null || typeof val !== 'object') return val;
  if (Array.isArray(val)) return val.map(canonicalizeObject);
  const out = {};
  for (const k of Object.keys(val).sort()) {
    if (val[k] !== undefined) out[k] = canonicalizeObject(val[k]);
  }
  return out;
}

export function canonJsonWire(v) {
  if (Array.isArray(v)) {
    return `[${v.map((x) => (x === undefined ? 'null' : canonJsonWire(x))).join(',')}]`;
  }
  if (v !== null && typeof v === 'object') {
    return `{${Object.keys(v)
      .filter((k) => v[k] !== undefined)
      .sort()
      .map((k) => `${JSON.stringify(k)}:${canonJsonWire(v[k])}`)
      .join(',')}}`;
  }
  return JSON.stringify(v === undefined ? null : v);
}

export function cardCanonicalHash(card) {
  const copy = card && typeof card === 'object' ? { ...card } : {};
  delete copy._layer;
  return sha256Text(canonJsonWire(copy));
}

function safeTimingEqualHex(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  if (!HMAC_HEX_64_RE.test(a) || !HMAC_HEX_64_RE.test(b)) return false;
  const bufA = Buffer.from(a.toLowerCase(), 'hex');
  const bufB = Buffer.from(b.toLowerCase(), 'hex');
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

export function signL3CardRow(row, key, kid = L3_DEFAULT_KID) {
  if (!row || typeof row !== 'object' || Array.isArray(row)) {
    throw new TypeError('L3 memory row must be an object');
  }
  if (!key || !(Buffer.isBuffer(key) || typeof key === 'string')) {
    throw new TypeError('L3 memory signing key is required');
  }
  const stamped = { ...row };
  delete stamped._layer;
  delete stamped.hmac;
  stamped.alg = L3_PROOF_ALG;
  stamped.kid = String(kid || L3_DEFAULT_KID);
  const hmac = crypto.createHmac('sha256', key).update(canonJsonWire(stamped), 'utf8').digest('hex');
  return { ...stamped, hmac };
}

export function verifyL3CardRow(row, key) {
  try {
    if (!row || typeof row !== 'object' || Array.isArray(row)) return false;
    if (row.alg !== L3_PROOF_ALG || typeof row.hmac !== 'string' || !HMAC_HEX_64_RE.test(row.hmac)) return false;
    if (!key || !(Buffer.isBuffer(key) || typeof key === 'string')) return false;
    const body = { ...row };
    delete body._layer;
    delete body.hmac;
    const expected = crypto.createHmac('sha256', key).update(canonJsonWire(body), 'utf8').digest('hex');
    return safeTimingEqualHex(row.hmac, expected);
  } catch {
    return false;
  }
}

export function issueOwnerTurnReceipt({
  itemId,
  cardHash,
  turnId,
  decision = 'approve',
  receiptSecret,
  issuedAt = new Date().toISOString(),
} = {}) {
  if (typeof receiptSecret !== 'string' || receiptSecret.length < 16) {
    throw new Error('OWNER_RECEIPT_SECRET_INVALID');
  }
  const payload = {
    schema: OWNER_RECEIPT_SCHEMA,
    approvedBy: 'owner',
    decision: String(decision || '').trim().toLowerCase(),
    turnId: String(turnId || '').trim(),
    itemId: String(itemId || '').trim(),
    cardHash: String(cardHash || '').trim().toLowerCase(),
    issuedAt: String(issuedAt || new Date().toISOString()),
  };
  const signature = crypto
    .createHmac('sha256', receiptSecret)
    .update(canonJsonWire(payload), 'utf8')
    .digest('hex');
  return { ...payload, signature };
}

export function verifyOwnerTurnReceipt(
  receipt,
  { expectedItemId, expectedCardHash = null, expectedDecision = null, receiptSecret = null } = {},
) {
  if (!receipt || typeof receipt !== 'object' || Array.isArray(receipt)) {
    return { ok: false, reason: 'RECEIPT_MISSING' };
  }
  if (typeof receiptSecret !== 'string' || receiptSecret.length < 16) {
    return { ok: false, reason: 'RECEIPT_SECRET_MISSING' };
  }
  if (receipt.schema !== OWNER_RECEIPT_SCHEMA) {
    return { ok: false, reason: 'RECEIPT_SCHEMA_INVALID' };
  }
  if (receipt.approvedBy !== 'owner') {
    return { ok: false, reason: 'RECEIPT_NOT_OWNER' };
  }
  if (typeof receipt.turnId !== 'string' || !receipt.turnId.trim()) {
    return { ok: false, reason: 'RECEIPT_TURN_ID_MISSING' };
  }
  if (expectedItemId && receipt.itemId !== expectedItemId) {
    return { ok: false, reason: 'RECEIPT_ITEM_ID_MISMATCH' };
  }
  if (expectedDecision && String(receipt.decision || '').toLowerCase() !== String(expectedDecision).toLowerCase()) {
    return { ok: false, reason: 'RECEIPT_DECISION_MISMATCH' };
  }
  if (expectedCardHash && String(receipt.cardHash || '').toLowerCase() !== String(expectedCardHash).toLowerCase()) {
    return { ok: false, reason: 'RECEIPT_CARD_HASH_MISMATCH' };
  }
  if (typeof receipt.signature !== 'string' || !HMAC_HEX_64_RE.test(receipt.signature)) {
    return { ok: false, reason: 'RECEIPT_SIGNATURE_MALFORMED' };
  }
  const unsigned = {
    schema: receipt.schema,
    approvedBy: receipt.approvedBy,
    decision: receipt.decision,
    turnId: receipt.turnId,
    itemId: receipt.itemId,
    cardHash: receipt.cardHash,
    issuedAt: receipt.issuedAt,
  };
  const expectedSig = crypto
    .createHmac('sha256', receiptSecret)
    .update(canonJsonWire(unsigned), 'utf8')
    .digest('hex');
  if (!safeTimingEqualHex(receipt.signature, expectedSig)) {
    return { ok: false, reason: 'RECEIPT_SIGNATURE_INVALID' };
  }
  return { ok: true, turnId: receipt.turnId };
}

function isGradPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return Boolean(err && err.code === 'EPERM');
  }
}

export function acquireGraduationLock(lockPath, { staleMs = DEFAULT_LOCK_STALE_MS, nowMs = Date.now() } = {}) {
  const absLock = assertNoSymlinkTraversal(lockPath, 'lockPath');
  const dir = path.dirname(absLock);
  assertNoSymlinkTraversal(dir, 'lockDir');
  fs.mkdirSync(dir, { recursive: true });

  const token = crypto.randomBytes(12).toString('hex');
  const lockBody = JSON.stringify({ pid: process.pid, acquiredAtMs: nowMs, token });

  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      const fd = fs.openSync(absLock, 'wx', 0o600);
      try {
        fs.writeFileSync(fd, `${lockBody}\n`, 'utf8');
      } finally {
        fs.closeSync(fd);
      }
      return { ok: true, lockPath: absLock, token, acquiredAtMs: nowMs };
    } catch (err) {
      if (!err || err.code !== 'EEXIST') {
        throw err;
      }
      let stale = false;
      try {
        const st = fs.lstatSync(absLock);
        if (st.isSymbolicLink() || !st.isFile()) {
          throw new Error(`SYMLINK_GUARD: lock file is symlink or non-file: ${absLock}`);
        }
        const parsed = JSON.parse(fs.readFileSync(absLock, 'utf8'));
        const ageMs = nowMs - Number(parsed.acquiredAtMs || 0);
        const ownerPid = Number(parsed.pid || 0);
        if (ageMs >= staleMs || (ownerPid > 0 && ownerPid !== process.pid && !isGradPidAlive(ownerPid))) {
          stale = true;
        }
      } catch (readErr) {
        if (readErr && /SYMLINK_GUARD/.test(String(readErr.message))) throw readErr;
        try {
          const st = fs.lstatSync(absLock);
          if ((nowMs - st.mtimeMs) >= staleMs) stale = true;
        } catch {
          stale = true;
        }
      }
      if (stale && attempt === 0) {
        try { fs.unlinkSync(absLock); } catch { /* ignore */ }
        continue;
      }
      return { ok: false, reason: 'GRADUATION_LOCK_BUSY', lockPath: absLock };
    }
  }
  return { ok: false, reason: 'GRADUATION_LOCK_BUSY', lockPath: absLock };
}

export function releaseGraduationLock(lockHandle) {
  if (!lockHandle || !lockHandle.ok || !lockHandle.lockPath) return false;
  try {
    const absLock = assertNoSymlinkTraversal(lockHandle.lockPath, 'lockPath');
    if (!fs.existsSync(absLock)) return false;
    const raw = fs.readFileSync(absLock, 'utf8');
    const parsed = JSON.parse(raw);
    if (parsed && parsed.token === lockHandle.token) {
      fs.unlinkSync(absLock);
      return true;
    }
  } catch {
    // Do not remove lock owned by another holder
  }
  return false;
}

export function writeTextAtomicSafe(filePath, text) {
  const abs = assertNoSymlinkTraversal(filePath, 'targetFile');
  const dir = path.dirname(abs);
  assertNoSymlinkTraversal(dir, 'targetDir');
  fs.mkdirSync(dir, { recursive: true });
  const dirSt = fs.lstatSync(dir);
  if (dirSt.isSymbolicLink() || !dirSt.isDirectory()) {
    throw new Error(`SYMLINK_GUARD: parent is not a plain directory: ${dir}`);
  }
  const existing = fs.lstatSync(abs, { throwIfNoEntry: false });
  if (existing && (existing.isSymbolicLink() || !existing.isFile())) {
    throw new Error(`SYMLINK_GUARD: target is symlink or non-file: ${abs}`);
  }
  const tmp = `${abs}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
  try {
    fs.writeFileSync(tmp, String(text), { encoding: 'utf8', flag: 'wx', mode: 0o600 });
    for (let i = 0; ; i += 1) {
      try {
        const before = fs.lstatSync(abs, { throwIfNoEntry: false });
        if (before && (before.isSymbolicLink() || !before.isFile())) {
          fs.rmSync(tmp, { force: true });
          throw new Error(`SYMLINK_GUARD: target became symlink before rename: ${abs}`);
        }
        fs.renameSync(tmp, abs);
        break;
      } catch (err) {
        if (i >= 10 || !['EPERM', 'EACCES', 'EBUSY'].includes(err && err.code)) {
          try { fs.rmSync(tmp, { force: true }); } catch { /* ignore */ }
          throw err;
        }
        gradSleepMs(15 * (i + 1));
      }
    }
    return { ok: true, path: abs, bytes: Buffer.byteLength(String(text), 'utf8') };
  } catch (err) {
    try { fs.rmSync(tmp, { force: true }); } catch { /* ignore */ }
    throw err;
  }
}

export function readJsonlCardsSafe(filePath, defaultLayer = null) {
  if (!filePath) return [];
  const abs = assertNoSymlinkTraversal(filePath, 'jsonlPath');
  if (!fs.existsSync(abs)) return [];
  const st = fs.lstatSync(abs);
  if (st.isSymbolicLink() || !st.isFile()) {
    throw new Error(`SYMLINK_GUARD: jsonl target is not a plain file: ${abs}`);
  }
  const raw = fs.readFileSync(abs, 'utf8');
  const cards = [];
  for (const line of raw.split(/\r?\n/)) {
    const t = line.trim();
    if (!t) continue;
    try {
      const obj = JSON.parse(t);
      if (obj && typeof obj === 'object' && !Array.isArray(obj)) {
        cards.push(defaultLayer ? { ...obj, _layer: obj._layer || defaultLayer } : obj);
      }
    } catch {
      // Skip malformed line safely
    }
  }
  return cards;
}

function writeJsonlCardsAtomic(filePath, cards) {
  const lines = (Array.isArray(cards) ? cards : []).map((c) => {
    const copy = { ...c };
    delete copy._layer;
    return JSON.stringify(copy);
  });
  const body = lines.length > 0 ? `${lines.join('\n')}\n` : '';
  return writeTextAtomicSafe(filePath, body);
}

export function loadAccessStatsFromBaseline(baselinePath) {
  const stats = new Map();
  const result = {
    ok: true,
    path: baselinePath ? path.resolve(String(baselinePath)) : null,
    exists: false,
    baselineAvailable: false,
    baselineWarning: null,
    totalLines: 0,
    validLines: 0,
    malformedLines: 0,
    rowsWithHits: 0,
    uniqueCards: 0,
    totalHits: 0,
    stats,
    byId: {},
  };

  if (!baselinePath) {
    result.baselineWarning = 'BASELINE_PATH_MISSING: baseline-metrics.jsonl not provided; hot-hit protection fail-safe active';
    return result;
  }
  const abs = assertNoSymlinkTraversal(baselinePath, 'baselinePath');
  result.path = abs;
  if (!fs.existsSync(abs)) {
    result.baselineWarning = `BASELINE_FILE_MISSING: ${abs} does not exist; hot-hit protection fail-safe active`;
    return result;
  }

  const st = fs.lstatSync(abs);
  if (st.isSymbolicLink() || !st.isFile()) {
    throw new Error(`SYMLINK_GUARD: baselinePath is not a plain file: ${abs}`);
  }
  result.exists = true;

  const raw = fs.readFileSync(abs, 'utf8');
  const lines = raw.split(/\r?\n/);

  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    result.totalLines += 1;
    let row;
    try {
      row = JSON.parse(trimmed);
    } catch {
      result.malformedLines += 1;
      continue;
    }
    if (!row || typeof row !== 'object' || Array.isArray(row)) {
      result.malformedLines += 1;
      continue;
    }
    result.validLines += 1;

    const ids = Array.isArray(row.hitIds)
      ? row.hitIds
      : (typeof row.cardId === 'string' && row.cardId.trim() ? [row.cardId] : []);
    if (ids.length === 0) continue;

    result.rowsWithHits += 1;
    const atStr = typeof row.at === 'string' && !Number.isNaN(Date.parse(row.at)) ? row.at : null;
    const atMs = atStr ? Date.parse(atStr) : NaN;

    for (const rawId of ids) {
      const id = String(rawId || '').trim();
      if (!id) continue;
      let entry = stats.get(id);
      if (!entry) {
        entry = { hitCount: 0, lastHitAt: null, _lastHitMs: -Infinity };
        stats.set(id, entry);
      }
      entry.hitCount += 1;
      result.totalHits += 1;
      if (Number.isFinite(atMs) && atMs > entry._lastHitMs) {
        entry._lastHitMs = atMs;
        entry.lastHitAt = atStr;
      }
    }
  }

  for (const [id, entry] of stats.entries()) {
    delete entry._lastHitMs;
    result.byId[id] = { hitCount: entry.hitCount, lastHitAt: entry.lastHitAt };
  }
  result.uniqueCards = stats.size;
  result.baselineAvailable = result.rowsWithHits > 0;
  if (!result.baselineAvailable) {
    result.baselineWarning = `BASELINE_EMPTY: ${abs} has 0 rows with hitIds (validLines=${result.validLines}); hot-hit protection fail-safe active`;
  }
  return result;
}

export function resolveAccessStatForCard(cardId, accessStats) {
  const id = String(cardId || '').trim();
  if (!id || !accessStats) return { hitCount: 0, lastHitAt: null };
  let source = accessStats;
  if (source && source.stats instanceof Map) {
    source = source.stats;
  } else if (source && source.byId && typeof source.byId === 'object') {
    source = source.byId;
  }
  if (source instanceof Map) {
    const e = source.get(id);
    return e ? { hitCount: Math.max(0, Number(e.hitCount) || 0), lastHitAt: e.lastHitAt || null } : { hitCount: 0, lastHitAt: null };
  }
  if (typeof source === 'object') {
    const e = source[id];
    if (e && typeof e === 'object') {
      return { hitCount: Math.max(0, Number(e.hitCount) || 0), lastHitAt: typeof e.lastHitAt === 'string' ? e.lastHitAt : null };
    }
    if (typeof e === 'number' && Number.isFinite(e)) {
      return { hitCount: Math.max(0, e), lastHitAt: null };
    }
  }
  return { hitCount: 0, lastHitAt: null };
}

function detectBaselineAvailability(accessStats, explicitWarning = null) {
  if (explicitWarning) {
    return { available: false, warning: explicitWarning };
  }
  if (!accessStats) {
    return {
      available: false,
      warning: 'BASELINE_MISSING: no accessStats supplied; hot-hit protection fail-safe active',
    };
  }
  if (typeof accessStats === 'object' && 'baselineAvailable' in accessStats) {
    return {
      available: Boolean(accessStats.baselineAvailable),
      warning: accessStats.baselineWarning || (accessStats.baselineAvailable ? null : 'BASELINE_EMPTY: 0 hit rows'),
    };
  }
  if (accessStats instanceof Map) {
    return accessStats.size > 0
      ? { available: true, warning: null }
      : { available: false, warning: 'BASELINE_EMPTY: empty accessStats Map; hot-hit protection fail-safe active' };
  }
  if (typeof accessStats === 'object') {
    const keys = Object.keys(accessStats);
    return keys.length > 0
      ? { available: true, warning: null }
      : { available: false, warning: 'BASELINE_EMPTY: empty accessStats object; hot-hit protection fail-safe active' };
  }
  return { available: false, warning: 'BASELINE_INVALID: unsupported accessStats type' };
}

export function extractL0BaseHeader(l0BootText) {
  const raw = String(l0BootText || '');
  if (!raw.trim()) return '';
  const lines = raw.split(/\r?\n/);
  const kept = [];
  for (const line of lines) {
    if (/^\s*-\s*Owner\s+Style\s*:/i.test(line)) break;
    if (/^\s*##\s*Task\s+Recall\b/i.test(line)) break;
    kept.push(line);
  }
  const joined = kept.join('\n').replace(/\n+$/, '');
  return joined ? `${joined}\n` : '';
}

export function renderL0BootWithStylePin({
  l0BaseHeader = '',
  l0BootText = '',
  shelfCards = [],
  l5Cards = [],
  l0ReadsL5 = false,
} = {}) {
  const header = l0BaseHeader || extractL0BaseHeader(l0BootText);
  if (!header) {
    return {
      text: String(l0BootText || ''),
      l0Bytes: Buffer.byteLength(String(l0BootText || ''), 'utf8'),
      stylePinText: '',
      stylePinBytes: 0,
      stylePinIds: [],
      l0ReadsL5: Boolean(l0ReadsL5),
    };
  }
  const baseList = Array.isArray(shelfCards) ? shelfCards : [];
  let combinedCards = [...baseList];
  if (l0ReadsL5 && Array.isArray(l5Cards) && l5Cards.length > 0) {
    const seenIds = new Set(baseList.map((c) => String((c && c.id) || '').trim().toLowerCase()).filter(Boolean));
    for (const lc of l5Cards) {
      if (!lc || typeof lc !== 'object') continue;
      const cid = String(lc.id || '').trim().toLowerCase();
      const srcId = String(lc.sourceId || '').trim().toLowerCase();
      if ((cid && seenIds.has(cid)) || (srcId && seenIds.has(srcId))) continue;
      if (cid) seenIds.add(cid);
      combinedCards.push(lc);
    }
  }

  const bgTabSuffixBytes = Buffer.byteLength(L0_BOOT_BG_TAB_SUFFIX, 'utf8');
  const baseL0Bytes = Buffer.byteLength(header, 'utf8');
  const pinBudget = Math.min(L0_STYLE_PIN_MAX_BYTES, Math.max(0, 899 - baseL0Bytes - bgTabSuffixBytes - 1));
  const stylePin = buildL0StylePin({ cards: combinedCards }, { maxBytes: pinBudget });

  let out = header;
  if (stylePin.text) {
    out += `${stylePin.text}${L0_BOOT_BG_TAB_SUFFIX}\n`;
  } else if (baseL0Bytes + Buffer.byteLength('- Owner Style: auto-pull Ready Inbox; end: --- - **Q:**/- **In:** <nm>(<st>)<=36ch(0hdr/[bg:]); bg: [mem:hit]\\n\\n- **Inbox +1:** <5-8w>\n', 'utf8') <= 899) {
    out += '- Owner Style: auto-pull Ready Inbox; end: --- - **Q:**/- **In:** <nm>(<st>)<=36ch(0hdr/[bg:]); bg: [mem:hit]\\n\\n- **Inbox +1:** <5-8w>\n';
  }
  return {
    text: out,
    l0Bytes: Buffer.byteLength(out, 'utf8'),
    stylePinText: stylePin.text,
    stylePinBytes: stylePin.bytes,
    stylePinIds: stylePin.ids,
    l0ReadsL5: Boolean(l0ReadsL5),
  };
}

function stripDirectiveBoilerplate(text) {
  return String(text || '').replace(BOILERPLATE_PREFIX_RE, '').trim();
}

function normalizeSignalTokens(text, stopSet = COVERAGE_STOP_WORDS) {
  const raw = stripDirectiveBoilerplate(text).toLowerCase();
  const tokens = new Set();

  const specialMatches = raw.match(/(?:r3\+|c?5\.6|a\/b\/c|freshcontext:true|html_render|watch_pull_request|pull_request_create|link_pull_request|unwatch_pull_request|t3_thread_launch|create_threads|asd-ste100|mem-record|mem:hit|inbox\s*\+1|no-verify|plain-text|read-only|working-methodology|kit-vendor|ro-repo|r2\s*fail|cap\s*2|new-thread|auto-save|text\s+walls|scope\s+shrink|patch-only)/gi) || [];
  for (const m of specialMatches) {
    const clean = m.toLowerCase().replace(/\s+/g, ' ').trim();
    if (clean) tokens.add(clean);
    if (clean === 'read-only' || clean === 'ro-repo' || clean === 'working-methodology' || clean === 'kit-vendor') {
      tokens.add('ro');
    }
    if (clean === 'c5.6' || clean === '5.6') { tokens.add('5.6'); tokens.add('c5.6'); }
    if (clean === 'r3+') tokens.add('r3');
    if (clean === 'freshcontext:true') tokens.add('freshcontext');
    if (clean === 'plain-text') tokens.add('plain-text');
    if (clean === 'a/b/c') tokens.add('a/b/c');
    if (clean === 'html_render') tokens.add('html_render');
    if (clean === 'scope shrink') tokens.add('shrink');
  }

  for (const tok of raw.split(/[^a-z0-9_.:-]+/)) {
    const t = tok.replace(/^[.:-]+|[.:-]+$/g, '');
    if (!t) continue;
    if (t.length < 3 && !SHORT_DOMAIN_TOKENS.has(t)) continue;
    if (stopSet.has(t)) continue;
    if (/^\d+$/.test(t) && t.length < 3) continue;
    const canon = (t === 'audits') ? 'audit' : (t === 'trends' ? 'trend' : (t === 'tables' ? 'table' : t));
    tokens.add(canon);
    if (canon.includes('-') && !canon.startsWith('mk-')) {
      for (const part of canon.split('-')) {
        if ((part.length >= 3 || SHORT_DOMAIN_TOKENS.has(part)) && !stopSet.has(part) && !/^\d+$/.test(part)) {
          tokens.add(part);
        }
      }
    }
  }
  return tokens;
}

export function splitCardIntoClauses(cueText) {
  const stripped = stripDirectiveBoilerplate(cueText);
  if (!stripped) return [];

  const semiParts = [];
  let depth = 0;
  let buf = '';
  for (let i = 0; i < stripped.length; i += 1) {
    const ch = stripped[i];
    if (ch === '(') depth += 1;
    else if (ch === ')' && depth > 0) depth -= 1;
    if (ch === ';' && depth === 0) {
      if (buf.trim()) semiParts.push(buf.trim());
      buf = '';
    } else {
      buf += ch;
    }
  }
  if (buf.trim()) semiParts.push(buf.trim());

  const clauses = [];
  for (const part of semiParts) {
    const subParts = part.split(/\s+and\s+(?=(?:no|never|zero)\b)/i);
    for (const sp of subParts) {
      const t = sp.trim();
      if (t) clauses.push(t);
    }
  }
  return clauses.length > 0 ? clauses : [stripped];
}

function extractL0RuleClauses(l0BootText) {
  const lines = String(l0BootText || '').split(/\r?\n/);
  const ruleLines = [];
  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line) continue;
    if (L0_NON_RULE_LINE_RE.test(line)) continue;
    if (line.startsWith('>') || /^-\s*Owner\s+Style\s*:/i.test(line)) {
      ruleLines.push(line);
    }
  }

  const clauses = [];
  for (const line of ruleLines) {
    const cleaned = line.replace(/^>\s*/, '').replace(/^-\s*Owner\s+Style\s*:\s*/i, '').trim();
    const parts = cleaned
      .split(/(?=\(\d+\)\s)|(?<=\.)\s+|\s*\|\s*|;\s+(?=(?:NO|NEVER|ZERO|Claude=|R2\+=|live\s+proof|bg:|auto-save))/i)
      .map((s) => s.trim())
      .filter(Boolean);
    for (const p of parts) {
      clauses.push(p);
    }
  }
  return { ruleText: ruleLines.join('\n'), clauses };
}

export function checkL0Coverage(card, l0BootText) {
  const boot = String(l0BootText || '');
  if (!boot.trim() || !card || typeof card !== 'object') {
    return {
      covered: false,
      partialCoverage: false,
      clausesCovered: 0,
      clausesTotal: 0,
      clausesLost: 0,
      clauseDetails: [],
      uncoveredClauses: [],
      matchedTokens: [],
      matchedClause: null,
      exactCueMatch: false,
    };
  }

  const { ruleText, clauses: l0Clauses } = extractL0RuleClauses(boot);
  const cueText = String(card.cue || '').trim();
  const cardClauses = splitCardIntoClauses(cueText);
  const clausesTotal = cardClauses.length;
  if (clausesTotal === 0) {
    return {
      covered: false,
      partialCoverage: false,
      clausesCovered: 0,
      clausesTotal: 0,
      clausesLost: 0,
      clauseDetails: [],
      uncoveredClauses: [],
      matchedTokens: [],
      matchedClause: null,
      exactCueMatch: false,
    };
  }

  const ruleTextLow = ruleText.toLowerCase();
  const cueLow = cueText.toLowerCase();
  if (cueLow.length >= 16 && ruleTextLow.includes(cueLow)) {
    const matchedTokens = [...normalizeSignalTokens(cueText)].sort();
    return {
      covered: true,
      partialCoverage: false,
      clausesCovered: clausesTotal,
      clausesTotal,
      clausesLost: 0,
      clauseDetails: cardClauses.map((cl) => ({
        clause: cl,
        covered: true,
        matchedL0Clause: cueText.slice(0, 140),
        matchedTokens: [...normalizeSignalTokens(cl)].sort(),
      })),
      uncoveredClauses: [],
      matchedTokens,
      matchedClause: cueText.slice(0, 140),
      exactCueMatch: true,
    };
  }

  const parsedL0 = l0Clauses.map((text) => ({
    text,
    low: text.toLowerCase(),
    tokens: normalizeSignalTokens(text, COVERAGE_STOP_WORDS),
  }));

  const clauseDetails = [];
  const uncoveredClauses = [];
  const allMatchedTokens = new Set();
  let bestOverallClause = null;
  let bestOverallHits = 0;

  for (const cardClause of cardClauses) {
    const clLow = cardClause.toLowerCase();
    const clTokens = normalizeSignalTokens(cardClause, COVERAGE_STOP_WORDS);

    let bestL0 = null;
    let bestHits = [];

    for (const l0 of parsedL0) {
      if (clLow.length >= 14 && l0.low.includes(clLow)) {
        bestL0 = l0.text;
        bestHits = [...clTokens];
        break;
      }
      const hits = [];
      for (const tok of clTokens) {
        if (l0.tokens.has(tok) || (tok.length >= 5 && l0.low.includes(tok))) {
          hits.push(tok);
        }
      }
      if (
        (clTokens.has('ro') || clTokens.has('working-methodology') || clTokens.has('kit-vendor'))
        && /\bno\s+ro\/frozen\s+edits\b/i.test(l0.text)
      ) {
        if (!hits.includes('ro')) hits.push('ro');
        if (!hits.includes('edits')) hits.push('edits');
      }
      if (hits.length > bestHits.length) {
        bestHits = hits;
        bestL0 = l0.text;
      }
    }

    const minRequired = Math.min(2, Math.max(1, clTokens.size));
    const isCovered = clTokens.size > 0 && bestHits.length >= minRequired;

    if (isCovered) {
      for (const h of bestHits) allMatchedTokens.add(h);
      if (bestHits.length > bestOverallHits) {
        bestOverallHits = bestHits.length;
        bestOverallClause = bestL0;
      }
    } else {
      uncoveredClauses.push(cardClause);
    }

    clauseDetails.push({
      clause: cardClause,
      covered: isCovered,
      matchedL0Clause: isCovered && bestL0 ? bestL0.slice(0, 140) : null,
      matchedTokens: [...new Set(bestHits)].sort(),
    });
  }

  const clausesCovered = clauseDetails.filter((d) => d.covered).length;
  const clausesLost = clausesTotal - clausesCovered;

  return {
    covered: clausesTotal > 0 && clausesLost === 0,
    partialCoverage: clausesCovered > 0 && clausesLost > 0,
    clausesCovered,
    clausesTotal,
    clausesLost,
    clauseDetails,
    uncoveredClauses,
    matchedTokens: [...allMatchedTokens].sort(),
    matchedClause: bestOverallClause ? bestOverallClause.slice(0, 160) : null,
    exactCueMatch: false,
  };
}

function escapeRegExp(s) {
  return String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function readCodeFileCached(absPath, fileCache) {
  const key = path.resolve(absPath);
  if (fileCache && fileCache.has(key)) return fileCache.get(key);
  let info = { exists: false, text: '' };
  try {
    if (!hasSymlinkAncestor(key) && fs.existsSync(key)) {
      const st = fs.lstatSync(key);
      if (!st.isSymbolicLink() && st.isFile()) {
        info = { exists: true, text: fs.readFileSync(key, 'utf8') };
      }
    }
  } catch {
    info = { exists: false, text: '' };
  }
  if (fileCache) fileCache.set(key, info);
  return info;
}

export function checkGuardCoverage(
  card,
  { guardContracts = PER_CARD_GUARD_CONTRACTS, mkRoot = null, fileCache = new Map() } = {},
) {
  if (!card || typeof card !== 'object' || !card.id) {
    return {
      verified: false,
      contractFound: false,
      verifiedFiles: [],
      verifiedSymbols: [],
      missingEntries: [],
      reason: 'INVALID_CARD',
    };
  }

  const cardId = String(card.id).trim();
  const contractEntries = guardContracts && Object.hasOwn(guardContracts, cardId)
    ? guardContracts[cardId]
    : null;

  if (!Array.isArray(contractEntries) || contractEntries.length === 0) {
    return {
      verified: false,
      contractFound: false,
      verifiedFiles: [],
      verifiedSymbols: [],
      missingEntries: [],
      reason: 'NO_EXPLICIT_GUARD_CONTRACT',
    };
  }

  const verifiedFiles = [];
  const verifiedSymbols = [];
  const missingEntries = [];

  for (const entry of contractEntries) {
    const rel = String(entry && entry.file ? entry.file : '').trim();
    const syms = Array.isArray(entry && entry.symbols) ? entry.symbols : [];
    if (!rel || syms.length === 0) {
      missingEntries.push({ file: rel || '(empty)', symbol: '(invalid-contract-entry)' });
      continue;
    }
    const abs = path.isAbsolute(rel) ? path.resolve(rel) : (mkRoot ? path.resolve(mkRoot, rel) : path.resolve(rel));
    const info = readCodeFileCached(abs, fileCache);
    if (!info.exists) {
      missingEntries.push({ file: rel, symbol: '(file-missing)' });
      continue;
    }
    let allSymsPresent = true;
    for (const sym of syms) {
      const symRe = new RegExp(`^\\s*${escapeRegExp(sym)}\\b`, 'm');
      if (symRe.test(info.text)) {
        verifiedSymbols.push(`${rel}:${sym}`);
      } else {
        allSymsPresent = false;
        missingEntries.push({ file: rel, symbol: sym });
      }
    }
    if (allSymsPresent) {
      verifiedFiles.push(rel);
    }
  }

  const verified = missingEntries.length === 0 && verifiedFiles.length === contractEntries.length;
  return {
    verified,
    contractFound: true,
    verifiedFiles: [...new Set(verifiedFiles)],
    verifiedSymbols,
    missingEntries,
    reason: verified ? 'CONTRACT_VERIFIED' : 'CONTRACT_INCOMPLETE',
  };
}

export function checkL5SafetyGate(card, { checkFilesField = true } = {}) {
  if (!card || typeof card !== 'object') {
    return { ok: false, quarantine: true, category: 'INVALID_CARD', violations: ['invalid_card'] };
  }
  const violations = [];
  let hasPi = false;
  let hasSecret = false;
  let hasPii = false;
  let hasRepoLeak = false;
  let hasUnsafeCmd = false;

  const fields = [
    ['id', card.id],
    ['kind', card.kind],
    ['scope', card.scope],
    ['class', card.class],
    ['topic', card.topic],
    ['cue', card.cue],
    ['do', card.do],
    ['note', card.note],
  ];
  if (Array.isArray(card.tags)) {
    card.tags.forEach((t, idx) => fields.push([`tags[${idx}]`, t]));
  }
  if (checkFilesField && Array.isArray(card.files)) {
    card.files.forEach((f, idx) => fields.push([`files[${idx}]`, f]));
  }

  const cleanStrings = [];
  const contentStrings = [];
  const contentFieldNames = new Set(['class', 'topic', 'cue', 'do', 'note']);
  const scanOne = (name, str) => {
    if (!str) return;
    if (PROMPT_INJECTION_RE.test(str) || EXTRA_PI_RE.test(str)) {
      hasPi = true;
      violations.push(`${name}:prompt_injection`);
    }
    if (findSecretShape(str, name) || hasCliSecret(str) || EXTRA_SECRET_RE.test(str)) {
      hasSecret = true;
      violations.push(`${name}:secret_leak`);
    }
    if (EMAIL_PII_RE.test(str)) {
      hasPii = true;
      violations.push(`${name}:email_pii`);
    }
    if (HARD_REJECT_RE.test(str)) {
      hasUnsafeCmd = true;
      violations.push(`${name}:unsafe_command`);
    }
    if (
      WIN_DRIVE_PATH_RE.test(str)
      || UNC_PATH_RE.test(str)
      || POSIX_LOCAL_PATH_RE.test(str)
      || FILE_URI_RE.test(str)
      || L5_REPO_LEAK_RE.test(str)
    ) {
      hasRepoLeak = true;
      violations.push(`${name}:repo_or_local_path_leak`);
    }
  };

  for (const [name, rawVal] of fields) {
    if (rawVal === undefined || rawVal === null) continue;
    const str = stripInvisible(String(rawVal));
    if (!str) continue;
    cleanStrings.push(str);
    if (contentFieldNames.has(name) || name.startsWith('tags[')) {
      contentStrings.push(str);
    }
    scanOne(name, str);
  }

  if (cleanStrings.length > 1) {
    const combos = [
      ['concat_space', cleanStrings.join(' ')],
      ['concat_direct', cleanStrings.join('')],
      ...(contentStrings.length > 1
        ? [
            ['concat_content_space', contentStrings.join(' ')],
            ['concat_content_direct', contentStrings.join('')],
          ]
        : []),
    ];
    for (const [label, combined] of combos) {
      if (PROMPT_INJECTION_RE.test(combined) || EXTRA_PI_RE.test(combined)) {
        hasPi = true;
        if (!violations.some((v) => v.includes('prompt_injection'))) {
          violations.push(`${label}:split_prompt_injection`);
        }
      }
      if (findSecretShape(combined, label) || hasCliSecret(combined) || EXTRA_SECRET_SPLIT_RE.test(combined)) {
        hasSecret = true;
        if (!violations.some((v) => v.includes('secret_leak'))) {
          violations.push(`${label}:split_secret_leak`);
        }
      }
      if (EMAIL_PII_RE.test(combined)) {
        hasPii = true;
        if (!violations.some((v) => v.includes('email_pii'))) {
          violations.push(`${label}:split_email_pii`);
        }
      }
    }
  }

  const scrubInput = checkFilesField ? card : { ...card, files: undefined };
  const borderRes = borderScrubL5Card(scrubInput, { mode: 'reject' });
  if (!borderRes.ok && Array.isArray(borderRes.violations)) {
    for (const bv of borderRes.violations) {
      violations.push(`border_scrub:${bv}`);
      if (bv.includes('prompt_injection')) hasPi = true;
      else if (bv.includes('secret')) hasSecret = true;
      else if (bv.includes('email_pii')) hasPii = true;
      else if (bv.includes('unsafe_command')) hasUnsafeCmd = true;
      else hasRepoLeak = true;
    }
  }

  const uniqueViolations = [...new Set(violations)];
  if (uniqueViolations.length === 0) {
    return { ok: true, quarantine: false, category: 'CLEAN', violations: [], borderScrubOk: true };
  }

  const quarantine = hasPi || hasSecret || hasPii || hasUnsafeCmd;
  const category = hasPi
    ? 'PROMPT_INJECTION'
    : (hasSecret ? 'SECRET_LEAK' : (hasUnsafeCmd ? 'UNSAFE_COMMAND' : (hasPii ? 'EMAIL_PII' : 'REPO_LEAK')));

  return {
    ok: false,
    quarantine,
    category,
    violations: uniqueViolations,
    borderScrubOk: borderRes.ok,
  };
}

function isSecurityOrTrapCard(card) {
  if (!card || typeof card !== 'object') return false;
  return Boolean(
    card.security === true
    || card.tier === 0
    || String(card.kind || '').trim().toLowerCase() === 'trap'
    || /^CANNOT DO\b/i.test(String(card.cue || '').trim()),
  );
}

function isUniversalOrGlobalStyleCard(card) {
  if (!card || typeof card !== 'object') return false;
  const scope = String(card.scope || '').trim().toLowerCase();
  const note = String(card.note || '');
  if (scope === 'global' || scope === 'global-style' || card.universal === true) return true;
  if (/\bscope\s*=\s*global(?:-style)?\b/i.test(note)) return true;
  if (Array.isArray(card.tags) && card.tags.some((t) => /^scope:global(?:-style)?$/i.test(String(t || '').trim()))) {
    return true;
  }
  return false;
}

export function sanitizeCardForL5(card) {
  const rawId = String(card.id || 'rule').trim() || 'rule';
  const rawClass = String(card.class || '').trim();
  const safeClass = (rawClass && rawClass.toLowerCase() !== 'global-rule')
    ? rawClass
    : `global-rule:${rawId}`;
  return {
    id: rawId.startsWith('l5-') ? rawId : `l5-${rawId}`,
    sourceId: rawId,
    kind: String(card.kind || 'decision'),
    class: safeClass,
    cue: String(card.cue || '').trim(),
    note: String(card.note || '').trim(),
    tags: [...new Set([...(Array.isArray(card.tags) ? card.tags : []), 'graduated-from-l1'])],
    scope: 'global',
    sev: Number.isFinite(Number(card.sev)) ? Number(card.sev) : 2,
    trust: Number.isFinite(Number(card.trust)) ? Number(card.trust) : 1,
  };
}

export function assessL1OverflowV2(
  l1Cards = [],
  {
    l0BootText = '',
    l0BaseHeader = '',
    l0ReadsL5 = false,
    guardContracts = PER_CARD_GUARD_CONTRACTS,
    accessStats = null,
    baselineWarning = null,
    l1CapBytes = L1_CAP_BYTES,
    l1Bytes = null,
    l2Cards = [],
    l3Cards = [],
    l5Cards = [],
    thresholdPct = L1_OVERFLOW_THRESHOLD_PCT,
    mkRoot = null,
    hotHitThreshold = DEFAULT_HOT_HIT_THRESHOLD,
  } = {},
) {
  const cards = (Array.isArray(l1Cards) ? l1Cards : []).filter((c) => c && typeof c === 'object');
  const l2List = (Array.isArray(l2Cards) ? l2Cards : []).filter((c) => c && typeof c === 'object');
  const l3List = (Array.isArray(l3Cards) ? l3Cards : []).filter((c) => c && typeof c === 'object');
  const l5List = (Array.isArray(l5Cards) ? l5Cards : []).filter((c) => c && typeof c === 'object');

  const capBytes = Math.max(1, Number(l1CapBytes) || L1_CAP_BYTES);
  const measuredBytes = (l1Bytes !== null && l1Bytes !== undefined && Number.isFinite(Number(l1Bytes)))
    ? Math.max(0, Number(l1Bytes))
    : cards.reduce((sum, c) => {
        const copy = { ...c };
        delete copy._layer;
        return sum + Buffer.byteLength(`${JSON.stringify(copy)}\n`, 'utf8');
      }, 0);
  const l1Pct = Math.min(100, Math.round((measuredBytes / capBytes) * 1000) / 10);
  const thresh = Math.max(1, Number(thresholdPct) || L1_OVERFLOW_THRESHOLD_PCT);
  const overThreshold = l1Pct >= thresh;

  const baseCheck = detectBaselineAvailability(accessStats, baselineWarning);
  const resolvedBaseHeader = l0BaseHeader || extractL0BaseHeader(l0BootText);
  const fullShelfBefore = [...cards, ...l2List, ...l3List];
  const liveL0Before = resolvedBaseHeader
    ? renderL0BootWithStylePin({
        l0BaseHeader: resolvedBaseHeader,
        shelfCards: fullShelfBefore,
        l5Cards: l5List,
        l0ReadsL5,
      })
    : { text: String(l0BootText || ''), stylePinIds: [], stylePinText: '', l0ReadsL5: Boolean(l0ReadsL5) };
  const effectiveL0BeforeText = liveL0Before.text || String(l0BootText || '');
  const stylePinIdsBefore = new Set(liveL0Before.stylePinIds || []);

  const l3Ids = new Set(l3List.map((c) => String(c.id || '').trim().toLowerCase()).filter(Boolean));
  const l5Ids = new Set(
    l5List.flatMap((c) => [
      String(c.id || '').trim().toLowerCase(),
      String(c.sourceId || '').trim().toLowerCase(),
    ]).filter(Boolean),
  );
  const l5Classes = new Set(
    l5List
      .map((c) => String(c.class || c.conflictKey || '').trim().toLowerCase())
      .filter((cls) => Boolean(cls) && cls !== 'global-rule'),
  );
  const allActiveIds = new Set(
    [...cards, ...l3List, ...l5List]
      .flatMap((c) => [
        String((c && c.id) || '').trim().toLowerCase(),
        String((c && c.sourceId) || '').trim().toLowerCase(),
      ])
      .filter(Boolean),
  );
  const l5TokenSets = l5List.map((c) => ({
    id: String(c.id || ''),
    tokens: new Set(tokenizeRecall(`${c.cue || ''} ${c.do || ''} ${c.note || ''}`)),
  }));

  const familyGroups = new Map();
  const tagCounts = new Map();
  for (const c of cards) {
    if (isSecurityOrTrapCard(c) || isUniversalOrGlobalStyleCard(c)) continue;
    const fk = resolveDreamL1FamilyKey(c);
    if (fk) {
      if (!familyGroups.has(fk)) familyGroups.set(fk, []);
      familyGroups.get(fk).push(String(c.id || ''));
    }
    for (const t of (Array.isArray(c.tags) ? c.tags : [])) {
      const tk = String(t || '').trim().toLowerCase();
      if (tk && !tk.startsWith('c3:')) tagCounts.set(tk, (tagCounts.get(tk) || 0) + 1);
    }
  }

  const counts = Object.fromEntries(L1_V2_RECOMMENDATIONS.map((k) => [k, 0]));
  const recommendations = [];
  const blocked = [];
  const fileCache = new Map();
  let potentialByteSavings = 0;
  let cardsWithLiveHits = 0;

  for (const rawCard of cards) {
    const card = structuredClone(rawCard);
    const id = String(card.id || 'l1-card');
    const idLow = id.toLowerCase();
    const clsLow = String(card.class || card.conflictKey || '').trim().toLowerCase();
    const copyForBytes = { ...card };
    delete copyForBytes._layer;
    const cardBytes = Buffer.byteLength(`${JSON.stringify(copyForBytes)}\n`, 'utf8');

    const stat = resolveAccessStatForCard(id, accessStats);
    if (stat.hitCount > 0) cardsWithLiveHits += 1;

    const l0 = checkL0Coverage(card, effectiveL0BeforeText);
    const guard = checkGuardCoverage(card, { guardContracts, mkRoot, fileCache });
    const inL3 = l3Ids.has(idLow);
    const inL5 = l5Ids.has(idLow) || l5Ids.has(`l5-${idLow}`);
    const securityTrap = isSecurityOrTrapCard(card);
    const universalGlobal = isUniversalOrGlobalStyleCard(card);
    const l5Gate = checkL5SafetyGate(card, { checkFilesField: !universalGlobal });

    const cardTokens = new Set(tokenizeRecall(`${card.cue || ''} ${card.do || ''} ${card.note || ''}`));
    let dupL5Id = null;
    if (inL5) {
      dupL5Id = id;
    } else if (clsLow && l5Classes.has(clsLow)) {
      dupL5Id = clsLow;
    } else {
      for (const l5 of l5TokenSets) {
        if (computeDreamTokenJaccard(cardTokens, l5.tokens) >= 0.65) {
          dupL5Id = l5.id || 'L5';
          break;
        }
      }
    }

    const wasInStylePin = stylePinIdsBefore.has(id);
    let l0DependsOnSelf = false;
    let postMoveL0Covered = l0.covered;
    if (resolvedBaseHeader && (wasInStylePin || universalGlobal)) {
      const shelfWithoutCard = fullShelfBefore.filter((x) => x && x.id !== id);
      const l5WithCandidate = universalGlobal && l5Gate.ok
        ? [...l5List, sanitizeCardForL5(card)]
        : l5List;
      const postL0 = renderL0BootWithStylePin({
        l0BaseHeader: resolvedBaseHeader,
        shelfCards: shelfWithoutCard,
        l5Cards: l5WithCandidate,
        l0ReadsL5,
      });
      const postL0Check = checkL0Coverage(card, postL0.text);
      postMoveL0Covered = postL0Check.covered;
      if (wasInStylePin && !postL0Check.covered) {
        l0DependsOnSelf = true;
      }
    }

    const beforeLayers = ['L1'];
    if (l0.covered) beforeLayers.push('L0');
    if (guard.verified) beforeLayers.push('Guard');
    if (inL3) beforeLayers.push('L3');
    if (inL5) beforeLayers.push('L5');

    const beforeCoverage = {
      l0: l0.covered,
      l0Partial: l0.partialCoverage,
      clausesCovered: l0.clausesCovered,
      clausesTotal: l0.clausesTotal,
      clausesLost: l0.clausesLost,
      uncoveredClauses: l0.uncoveredClauses,
      l0MatchedTokens: l0.matchedTokens,
      l0Clause: l0.matchedClause,
      l0DependsOnSelf,
      guard: guard.verified,
      guardContractFound: guard.contractFound,
      guardFilesVerified: guard.verifiedFiles,
      guardSymbolsVerified: guard.verifiedSymbols,
      l1: true,
      l3: inL3,
      l5: inL5,
      layers: beforeLayers,
    };

    let recommendation = 'keep-in-L1';
    let targetLayer = 'L1';
    let reason = 'Keep active in L1';
    let groupKey = null;
    let requiresCodePrForL0Boot = false;
    let blockedReason = null;
    let blockedInfo = null;

    const isSuperseded = String(card.status || '').toLowerCase() === 'superseded' || Boolean(card.supersededBy);
    const supTargetLow = card.supersededBy ? String(card.supersededBy).trim().toLowerCase() : '';
    const supTargetExists = !supTargetLow || allActiveIds.has(supTargetLow) || allActiveIds.has(`l5-${supTargetLow}`);

    if (isSuperseded && (!securityTrap || (Boolean(supTargetLow) && supTargetExists)) && supTargetExists) {
      recommendation = 'retire-candidate';
      targetLayer = 'Retired';
      reason = card.supersededBy ? `Superseded by ${card.supersededBy}` : 'Marked superseded';
    } else if (!securityTrap && (card.stale === true || card.fileExists === false)) {
      recommendation = 'retire-candidate';
      targetLayer = 'Retired';
      reason = card.fileExists === false ? 'Referenced file no longer exists' : 'Marked stale';
    } else if (!securityTrap && dupL5Id && !l0DependsOnSelf) {
      recommendation = 'retire-candidate';
      targetLayer = 'L5';
      reason = `Duplicates global L5 rule (${dupL5Id})`;
    } else if (securityTrap) {
      if (l0.covered && l0.clausesLost === 0 && guard.verified) {
        recommendation = 'dedupe-covered-by-l0-and-guard';
        targetLayer = 'L0+Guard';
        reason = `All ${l0.clausesCovered}/${l0.clausesTotal} clauses covered in L0 Boot and verified guard contract (${guard.verifiedFiles.join(', ')}); Owner Yes required before retiring L1 dup`;
      } else if (guard.verified && (!l0.covered || l0.clausesLost > 0)) {
        recommendation = 'needs-pr-for-l0-boot-edit';
        targetLayer = 'L1';
        requiresCodePrForL0Boot = true;
        reason = `Enforced by verified guard contract (${guard.verifiedFiles.join(', ')}) but L0 covers ${l0.clausesCovered}/${l0.clausesTotal} clauses (${l0.clausesLost} lost); requires code PR to L0 boot header before retiring L1`;
      } else {
        recommendation = 'keep-in-L1';
        targetLayer = 'L1';
        reason = l0.covered
          ? 'Security/trap rule in L0 Boot has no verified per-card guard contract; keep pinned in L1'
          : `Security/trap rule covers ${l0.clausesCovered}/${l0.clausesTotal} L0 clauses with no verified guard contract; MUST stay in L1 (zero unsafe drops)`;
      }
    } else if (universalGlobal) {
      if (!l5Gate.ok) {
        recommendation = 'keep-in-L1';
        targetLayer = 'L1';
        blockedReason = `blocked-l5-gate:${l5Gate.category}`;
        blockedInfo = {
          cardId: id,
          attemptedTarget: 'L5',
          category: l5Gate.category,
          quarantine: l5Gate.quarantine,
          violations: l5Gate.violations,
        };
        blocked.push(blockedInfo);
        reason = `Blocked from L5 Global (${l5Gate.category}: ${l5Gate.violations.join(', ')})`;
      } else if (l0DependsOnSelf) {
        recommendation = 'keep-in-L1';
        targetLayer = 'L1';
        blockedReason = 'blocked-l0-self-dependency';
        blockedInfo = {
          cardId: id,
          attemptedTarget: 'L5',
          category: 'L0_SELF_DEPENDENCY',
          quarantine: false,
          violations: ['l0_style_pin_depends_on_l1_card'],
        };
        blocked.push(blockedInfo);
        reason = 'Blocked from retiring out of L1: buildL0StylePin depends on this L1 card while memBoot has l0ReadsL5=false';
      } else {
        recommendation = 'nominate-l5-global';
        targetLayer = 'L5';
        reason = l0ReadsL5 && wasInStylePin
          ? 'Universal scope=global-style rule passed L5 gate AND stays in L0 via L5-aware buildL0StylePin; nominate to L5 Global (Owner Yes required)'
          : 'Universal cross-project / scope=global-style rule passed strict L5 security & repo-leak gate; nominate to L5 Global (Owner Yes required)';
      }
    } else if (!baseCheck.available) {
      recommendation = 'keep-in-L1';
      targetLayer = 'L1';
      blockedReason = 'blocked-baseline-unavailable';
      reason = `Keeping in L1 safely: ${baseCheck.warning}`;
    } else if (stat.hitCount >= hotHitThreshold) {
      recommendation = 'keep-in-L1';
      targetLayer = 'L1';
      reason = `Hot active L1 rule (${stat.hitCount} live hits >= ${hotHitThreshold})`;
    } else {
      const fk = resolveDreamL1FamilyKey(card);
      const fkMembers = fk ? (familyGroups.get(fk) || []) : [];
      const sharedTags = (Array.isArray(card.tags) ? card.tags : [])
        .map((t) => String(t || '').trim().toLowerCase())
        .filter((tk) => tk && !tk.startsWith('c3:') && (tagCounts.get(tk) || 0) >= 2);
      if (fkMembers.length >= 2) {
        recommendation = 'fold-to-trunk-branch';
        targetLayer = 'L3';
        groupKey = fk;
        reason = `Cold non-security family (${fk}, ${stat.hitCount} hits); fold into L3 trunk/branch`;
      } else if (sharedTags.length >= 1) {
        recommendation = 'fold-to-trunk-branch';
        targetLayer = 'L3';
        groupKey = `tag:${sharedTags[0]}`;
        reason = `Cold non-security rule sharing tag "${sharedTags[0]}" (${stat.hitCount} hits); fold into L3 trunk/branch`;
      } else {
        recommendation = 'move-to-L3';
        targetLayer = 'L3';
        reason = `Cold non-security rule (${stat.hitCount} hits); move to L3 curated shelf`;
      }
    }

    const staysInL1 = recommendation === 'keep-in-L1' || recommendation === 'needs-pr-for-l0-boot-edit';
    const afterL0 = staysInL1 ? l0.covered : postMoveL0Covered;
    const afterGuard = guard.verified;
    const afterL1 = staysInL1;
    const afterL3 = inL3 || recommendation === 'move-to-L3' || recommendation === 'fold-to-trunk-branch';
    const afterL5 = inL5 || recommendation === 'nominate-l5-global' || (recommendation === 'retire-candidate' && Boolean(dupL5Id));

    const afterLayers = [];
    if (afterL0) afterLayers.push('L0');
    if (afterGuard) afterLayers.push('Guard');
    if (afterL1) afterLayers.push('L1');
    if (afterL3) afterLayers.push('L3');
    if (afterL5) afterLayers.push('L5');

    const coveragePreserved = afterLayers.length > 0;
    const byteSavings = staysInL1 ? 0 : cardBytes;
    if (!staysInL1) potentialByteSavings += byteSavings;

    const afterCoverage = {
      l0: afterL0,
      guard: afterGuard,
      l1: afterL1,
      l3: afterL3,
      l5: afterL5,
      layers: afterLayers,
      coveragePreserved,
    };

    const safetyProof = {
      zeroLoss: coveragePreserved,
      securityTrap,
      universalGlobal,
      l0DependsOnSelf,
      clausesCovered: l0.clausesCovered,
      clausesTotal: l0.clausesTotal,
      clausesLost: l0.clausesLost,
      l5GatePassed: l5Gate.ok,
      l5GateCategory: l5Gate.category,
      activeEnforcersAfter: afterLayers,
      requiresOwnerYes: !staysInL1,
      requiresCodePrForL0Boot,
      blockedReason,
      reason,
    };

    counts[recommendation] = (counts[recommendation] || 0) + 1;
    recommendations.push({
      id,
      kind: String(card.kind || 'rule'),
      security: Boolean(card.security),
      bytes: cardBytes,
      hitCount: stat.hitCount,
      lastHitAt: stat.lastHitAt,
      recommendation,
      targetLayer,
      reason,
      groupKey,
      requiresCodePrForL0Boot,
      blockedReason,
      l0DependsOnSelf,
      byteSavings,
      beforeCoverage,
      afterCoverage,
      safetyProof,
      cardHash: cardCanonicalHash(card),
      card: copyForBytes,
    });
  }

  const actionable = recommendations.filter((r) => r.recommendation !== 'keep-in-L1' && r.recommendation !== 'needs-pr-for-l0-boot-edit');
  const projectedL1Bytes = Math.max(0, measuredBytes - potentialByteSavings);
  const projectedL1Pct = Math.min(100, Math.round((projectedL1Bytes / capBytes) * 1000) / 10);

  return {
    readOnly: true,
    l1Mutated: false,
    l0ReadsL5: Boolean(l0ReadsL5),
    baselineAvailable: baseCheck.available,
    baselineWarning: baseCheck.warning,
    l1Pct,
    l1Bytes: measuredBytes,
    l1CapBytes: capBytes,
    thresholdPct: thresh,
    overThreshold,
    ownerReviewRequired: overThreshold && (actionable.length > 0 || counts['needs-pr-for-l0-boot-edit'] > 0),
    totalCards: cards.length,
    cardsWithLiveHits,
    actionableCount: actionable.length,
    needsCodePrCount: counts['needs-pr-for-l0-boot-edit'] || 0,
    potentialByteSavings,
    projectedL1Bytes,
    projectedL1Pct,
    counts,
    topCandidateIds: actionable.slice(0, 15).map((r) => r.id),
    recommendations,
    blocked,
  };
}

export function createDefaultDreamState() {
  return {
    schema: DREAM_STATE_SCHEMA,
    rev: 0,
    updatedAt: null,
    lastDreamAt: null,
    lastDreamHealth: null,
    stickyMap: {},
    stickyMeta: {},
    quarantinedStickies: {},
    trunkLinks: [],
    screenshotRefs: [],
    unwrapHistory: {},
    rejectedQueueIds: {},
    lastInboxAlertDigest: null,
  };
}

export function loadDreamState(statePath) {
  const def = createDefaultDreamState();
  if (!statePath) return def;
  const abs = assertNoSymlinkTraversal(statePath, 'dreamStatePath');
  if (!fs.existsSync(abs)) return def;

  const st = fs.lstatSync(abs);
  if (st.isSymbolicLink() || !st.isFile()) {
    throw new Error(`SYMLINK_GUARD: dreamStatePath is not a plain file: ${abs}`);
  }

  try {
    const parsed = JSON.parse(fs.readFileSync(abs, 'utf8'));
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return def;
    return {
      schema: DREAM_STATE_SCHEMA,
      rev: Number.isFinite(Number(parsed.rev)) ? Number(parsed.rev) : 0,
      updatedAt: typeof parsed.updatedAt === 'string' ? parsed.updatedAt : null,
      lastDreamAt: typeof parsed.lastDreamAt === 'string' ? parsed.lastDreamAt : null,
      lastDreamHealth: typeof parsed.lastDreamHealth === 'string' ? parsed.lastDreamHealth : null,
      stickyMap: parsed.stickyMap && typeof parsed.stickyMap === 'object' && !Array.isArray(parsed.stickyMap)
        ? structuredClone(parsed.stickyMap)
        : {},
      stickyMeta: parsed.stickyMeta && typeof parsed.stickyMeta === 'object' && !Array.isArray(parsed.stickyMeta)
        ? structuredClone(parsed.stickyMeta)
        : {},
      quarantinedStickies: parsed.quarantinedStickies && typeof parsed.quarantinedStickies === 'object' && !Array.isArray(parsed.quarantinedStickies)
        ? structuredClone(parsed.quarantinedStickies)
        : {},
      trunkLinks: Array.isArray(parsed.trunkLinks) ? structuredClone(parsed.trunkLinks) : [],
      screenshotRefs: Array.isArray(parsed.screenshotRefs) ? structuredClone(parsed.screenshotRefs) : [],
      unwrapHistory: parsed.unwrapHistory && typeof parsed.unwrapHistory === 'object' && !Array.isArray(parsed.unwrapHistory)
        ? structuredClone(parsed.unwrapHistory)
        : {},
      rejectedQueueIds: parsed.rejectedQueueIds && typeof parsed.rejectedQueueIds === 'object' && !Array.isArray(parsed.rejectedQueueIds)
        ? structuredClone(parsed.rejectedQueueIds)
        : {},
      lastInboxAlertDigest: typeof parsed.lastInboxAlertDigest === 'string' && parsed.lastInboxAlertDigest.trim()
        ? parsed.lastInboxAlertDigest.trim()
        : null,
    };
  } catch {
    return def;
  }
}

export function saveDreamStateAtomic(statePath, state) {
  const abs = assertNoSymlinkTraversal(statePath, 'dreamStatePath');
  const s = state && typeof state === 'object' ? state : createDefaultDreamState();
  const normalized = {
    schema: DREAM_STATE_SCHEMA,
    rev: Number.isFinite(Number(s.rev)) ? Number(s.rev) : 0,
    updatedAt: s.updatedAt || new Date().toISOString(),
    lastDreamAt: s.lastDreamAt || null,
    lastDreamHealth: s.lastDreamHealth || null,
    stickyMap: s.stickyMap && typeof s.stickyMap === 'object' && !Array.isArray(s.stickyMap) ? s.stickyMap : {},
    stickyMeta: s.stickyMeta && typeof s.stickyMeta === 'object' && !Array.isArray(s.stickyMeta) ? s.stickyMeta : {},
    quarantinedStickies: s.quarantinedStickies && typeof s.quarantinedStickies === 'object' && !Array.isArray(s.quarantinedStickies)
      ? s.quarantinedStickies
      : {},
    trunkLinks: Array.isArray(s.trunkLinks) ? s.trunkLinks : [],
    screenshotRefs: Array.isArray(s.screenshotRefs) ? s.screenshotRefs : [],
    unwrapHistory: s.unwrapHistory && typeof s.unwrapHistory === 'object' && !Array.isArray(s.unwrapHistory)
      ? s.unwrapHistory
      : {},
    rejectedQueueIds: s.rejectedQueueIds && typeof s.rejectedQueueIds === 'object' && !Array.isArray(s.rejectedQueueIds)
      ? s.rejectedQueueIds
      : {},
    lastInboxAlertDigest: typeof s.lastInboxAlertDigest === 'string' && s.lastInboxAlertDigest.trim()
      ? s.lastInboxAlertDigest.trim()
      : null,
  };
  const written = writeTextAtomicSafe(abs, `${JSON.stringify(normalized, null, 2)}\n`);
  return { ok: true, path: written.path, bytes: written.bytes, state: normalized };
}

function normalizeRejectedMap(rejectedIds) {
  const map = new Map();
  if (!rejectedIds) return map;
  if (rejectedIds instanceof Set || Array.isArray(rejectedIds)) {
    for (const id of rejectedIds) {
      if (typeof id === 'string' && id.trim()) {
        map.set(id.trim(), { cardHash: null, rejectedAt: null });
      }
    }
    return map;
  }
  if (typeof rejectedIds === 'object') {
    for (const [id, val] of Object.entries(rejectedIds)) {
      if (!id) continue;
      if (val && typeof val === 'object') {
        map.set(id, { cardHash: val.cardHash || null, rejectedAt: val.rejectedAt || null });
      } else if (val === true) {
        map.set(id, { cardHash: null, rejectedAt: null });
      }
    }
  }
  return map;
}

export function buildGraduationQueue({
  l1Assessment = null,
  l5Nominees = [],
  existingQueue = null,
  rejectedIds = null,
  queuePath = null,
  nowIso = new Date().toISOString(),
} = {}) {
  const rejMap = normalizeRejectedMap(rejectedIds);
  const existingById = new Map();
  if (existingQueue && Array.isArray(existingQueue.items)) {
    for (const item of existingQueue.items) {
      if (!item || !item.itemId) continue;
      existingById.set(item.itemId, item);
      if (item.status === 'rejected' && !rejMap.has(item.itemId)) {
        rejMap.set(item.itemId, { cardHash: item.cardHash || null, rejectedAt: item.decidedAt || null });
      }
    }
  }

  const items = [];
  const seenItemIds = new Set();
  const blocked = Array.isArray(l1Assessment && l1Assessment.blocked)
    ? structuredClone(l1Assessment.blocked)
    : [];

  const isRejectedUnchanged = (itemId, cardHash) => {
    const rej = rejMap.get(itemId);
    if (!rej) return false;
    if (!rej.cardHash || !cardHash) return true;
    return rej.cardHash === cardHash;
  };

  const l1Recs = Array.isArray(l1Assessment && l1Assessment.recommendations)
    ? l1Assessment.recommendations
    : [];
  for (const rec of l1Recs) {
    if (!rec || rec.recommendation === 'keep-in-L1') continue;
    const itemId = `grad:l1:${rec.id}:${rec.recommendation}`;
    if (seenItemIds.has(itemId)) continue;
    seenItemIds.add(itemId);

    const prev = existingById.get(itemId);
    if (prev && prev.status === 'applied') {
      items.push(structuredClone(prev));
      continue;
    }
    if (isRejectedUnchanged(itemId, rec.cardHash)) {
      if (prev && prev.status === 'rejected') {
        items.push(structuredClone(prev));
      }
      continue;
    }

    if (rec.recommendation === 'nominate-l5-global') {
      const gate = checkL5SafetyGate(rec.card, { checkFilesField: false });
      if (!gate.ok) {
        blocked.push({
          cardId: rec.id,
          attemptedTarget: 'L5',
          category: gate.category,
          quarantine: gate.quarantine,
          violations: gate.violations,
        });
        continue;
      }
    }

    const isReadOnlyPrFlag = rec.recommendation === 'needs-pr-for-l0-boot-edit';
    items.push({
      itemId,
      sourceLayer: 'L1',
      targetLayer: rec.targetLayer,
      cardId: rec.id,
      cardHash: rec.cardHash,
      action: rec.recommendation,
      status: isReadOnlyPrFlag ? 'read-only-flag' : 'pending',
      autoApplyAllowed: !isReadOnlyPrFlag,
      requiresOwnerYes: true,
      requiresCodePrForL0Boot: Boolean(rec.requiresCodePrForL0Boot),
      byteSavings: Number(rec.byteSavings || 0),
      hitCount: Number(rec.hitCount || 0),
      beforeCoverage: rec.beforeCoverage,
      afterCoverage: rec.afterCoverage,
      safetyProof: rec.safetyProof,
      reason: rec.reason,
      card: rec.card,
      createdAt: (prev && prev.createdAt) || nowIso,
    });
  }

  for (const nom of (Array.isArray(l5Nominees) ? l5Nominees : [])) {
    if (!nom || typeof nom !== 'object') continue;
    const cardObj = nom.card && typeof nom.card === 'object' ? nom.card : nom;
    const cid = String(cardObj.id || nom.id || '').trim();
    if (!cid) continue;

    const gate = checkL5SafetyGate(cardObj, { checkFilesField: true });
    if (!gate.ok) {
      blocked.push({
        cardId: cid,
        attemptedTarget: 'L5',
        category: gate.category,
        quarantine: gate.quarantine,
        violations: gate.violations,
      });
      continue;
    }

    const itemId = `grad:l5:${cid}`;
    if (seenItemIds.has(itemId)) continue;
    seenItemIds.add(itemId);

    const cardHash = cardCanonicalHash(cardObj);
    const prev = existingById.get(itemId);
    if (prev && prev.status === 'applied') {
      items.push(structuredClone(prev));
      continue;
    }
    if (isRejectedUnchanged(itemId, cardHash)) {
      if (prev && prev.status === 'rejected') {
        items.push(structuredClone(prev));
      }
      continue;
    }

    items.push({
      itemId,
      sourceLayer: String(cardObj._layer || 'L3'),
      targetLayer: 'L5',
      cardId: cid,
      cardHash,
      action: 'promote-l3-to-l5',
      status: 'pending',
      autoApplyAllowed: true,
      requiresOwnerYes: true,
      requiresCodePrForL0Boot: false,
      byteSavings: 0,
      hitCount: Number(nom.hitCount || 0),
      beforeCoverage: { l0: false, guard: false, l1: false, l3: true, l5: false, layers: ['L3'] },
      afterCoverage: { l0: false, guard: false, l1: false, l3: true, l5: true, layers: ['L3', 'L5'], coveragePreserved: true },
      safetyProof: {
        zeroLoss: true,
        l5GatePassed: true,
        l5GateCategory: 'CLEAN',
        activeEnforcersAfter: ['L3', 'L5'],
        requiresOwnerYes: true,
        requiresCodePrForL0Boot: false,
        reason: 'Passed strict L5 security, secret, border-scrub, and repo-leak gate',
      },
      reason: 'Proven universal card nominated for L5 Global (Owner Yes required)',
      card: cardObj,
      createdAt: (prev && prev.createdAt) || nowIso,
    });
  }

  const pendingItems = items.filter((i) => i.status === 'pending');
  const readOnlyFlags = items.filter((i) => i.status === 'read-only-flag');
  const queue = {
    schema: GRADUATION_QUEUE_SCHEMA,
    generatedAt: nowIso,
    requiresOwnerYes: true,
    autoApplied: false,
    l1Summary: l1Assessment
      ? {
          l1Bytes: l1Assessment.l1Bytes,
          l1CapBytes: l1Assessment.l1CapBytes,
          l1Pct: l1Assessment.l1Pct,
          overThreshold: l1Assessment.overThreshold,
          l0ReadsL5: Boolean(l1Assessment.l0ReadsL5),
          baselineWarning: l1Assessment.baselineWarning || null,
          totalCards: l1Assessment.totalCards,
          actionableCount: l1Assessment.actionableCount,
          needsCodePrCount: l1Assessment.needsCodePrCount || 0,
          potentialByteSavings: l1Assessment.potentialByteSavings,
          projectedL1Bytes: l1Assessment.projectedL1Bytes,
          projectedL1Pct: l1Assessment.projectedL1Pct,
        }
      : null,
    pendingCount: pendingItems.length,
    readOnlyFlagCount: readOnlyFlags.length,
    totalItems: items.length,
    blockedCount: blocked.length,
    items,
    blocked,
  };

  if (queuePath) {
    const absQueue = assertNoSymlinkTraversal(queuePath, 'queuePath');
    writeTextAtomicSafe(absQueue, `${JSON.stringify(queue, null, 2)}\n`);
  }

  return queue;
}

function captureFileForSnapshot(filePath) {
  if (!filePath) return { existed: false, content: null, sha256: null };
  const abs = assertNoSymlinkTraversal(filePath, 'snapshotTarget');
  if (!fs.existsSync(abs)) {
    return { existed: false, content: null, sha256: null };
  }
  const st = fs.lstatSync(abs);
  if (st.isSymbolicLink() || !st.isFile()) {
    throw new Error(`SYMLINK_GUARD: snapshot target is not a plain file: ${abs}`);
  }
  const buf = fs.readFileSync(abs);
  return {
    existed: true,
    content: buf.toString('utf8'),
    sha256: crypto.createHash('sha256').update(buf).digest('hex'),
  };
}

export function listGraduationSnapshots(snapshotsDir) {
  if (!snapshotsDir) return [];
  const absDir = assertNoSymlinkTraversal(snapshotsDir, 'snapshotsDir');
  if (!fs.existsSync(absDir)) return [];
  return fs.readdirSync(absDir)
    .filter((f) => /^grad-snap-.*\.json$/i.test(f))
    .sort()
    .map((f) => path.join(absDir, f));
}

function saveGraduationSnapshot({
  snapshotsDir,
  itemId,
  l1Path = null,
  l3Path = null,
  l3KeyPath = null,
  l5Dir = null,
  queuePath = null,
  maxSnapshots = DEFAULT_MAX_GRADUATION_SNAPSHOTS,
  nowMs = Date.now(),
}) {
  const absDir = assertNoSymlinkTraversal(snapshotsDir, 'snapshotsDir');
  fs.mkdirSync(absDir, { recursive: true });
  const rand = crypto.randomBytes(3).toString('hex');
  const id = `grad-snap-${String(nowMs).padStart(14, '0')}-${rand}`;
  const snapshotPath = path.join(absDir, `${id}.json`);

  const l5Paths = l5Dir ? resolveL5Paths({ l5Dir }) : null;

  const payload = {
    schema: GRADUATION_SNAPSHOT_SCHEMA,
    id,
    itemId,
    createdAt: new Date(nowMs).toISOString(),
    createdAtMs: nowMs,
    files: {
      l1: captureFileForSnapshot(l1Path),
      l3: captureFileForSnapshot(l3Path),
      l3Key: captureFileForSnapshot(l3KeyPath),
      l5Active: captureFileForSnapshot(l5Paths ? l5Paths.activePath : null),
      l5Key: captureFileForSnapshot(l5Paths ? l5Paths.keyPath : null),
      queue: captureFileForSnapshot(queuePath),
    },
  };

  writeTextAtomicSafe(snapshotPath, `${JSON.stringify(payload, null, 2)}\n`);

  const all = listGraduationSnapshots(absDir);
  const cap = Math.max(1, Number(maxSnapshots) || DEFAULT_MAX_GRADUATION_SNAPSHOTS);
  const pruned = [];
  if (all.length > cap) {
    const excess = all.slice(0, all.length - cap);
    for (const oldPath of excess) {
      try {
        fs.unlinkSync(oldPath);
        pruned.push(path.basename(oldPath));
      } catch { /* ignore */ }
    }
  }

  return {
    ok: true,
    id,
    snapshotPath,
    retainedCount: listGraduationSnapshots(absDir).length,
    pruned,
  };
}

export function verifyRuleCoverageAcrossLayers(
  card,
  {
    l0BootText = '',
    guardContracts = PER_CARD_GUARD_CONTRACTS,
    mkRoot = null,
    l1Cards = [],
    l3Cards = [],
    l5Cards = [],
    fileCache = new Map(),
  } = {},
) {
  const idLow = String(card && card.id ? card.id : '').trim().toLowerCase();
  const l0 = checkL0Coverage(card, l0BootText);
  const guard = checkGuardCoverage(card, { guardContracts, mkRoot, fileCache });
  const inL1 = (Array.isArray(l1Cards) ? l1Cards : []).some((c) => c && String(c.id || '').trim().toLowerCase() === idLow);
  const inL3 = (Array.isArray(l3Cards) ? l3Cards : []).some((c) => c && String(c.id || '').trim().toLowerCase() === idLow);
  const inL5 = (Array.isArray(l5Cards) ? l5Cards : []).some((c) => {
    if (!c) return false;
    const cid = String(c.id || '').trim().toLowerCase();
    const src = String(c.sourceId || '').trim().toLowerCase();
    return cid === idLow || cid === `l5-${idLow}` || src === idLow;
  });

  const activeLayers = [];
  if (l0.covered) activeLayers.push('L0');
  if (guard.verified) activeLayers.push('Guard');
  if (inL1) activeLayers.push('L1');
  if (inL3) activeLayers.push('L3');
  if (inL5) activeLayers.push('L5');

  return {
    covered: activeLayers.length > 0,
    activeLayers,
    l0: l0.covered,
    clausesCovered: l0.clausesCovered,
    clausesTotal: l0.clausesTotal,
    clausesLost: l0.clausesLost,
    guard: guard.verified,
    l1: inL1,
    l3: inL3,
    l5: inL5,
  };
}

function rollbackGraduationCore({
  snapshotPath,
  l1Path = null,
  l3Path = null,
  l3KeyPath = null,
  l5Dir = null,
  queuePath = null,
} = {}) {
  try {
    const absSnap = assertNoSymlinkTraversal(snapshotPath, 'snapshotPath');
    if (!fs.existsSync(absSnap)) {
      return { ok: false, reason: 'SNAPSHOT_NOT_FOUND', restoredFiles: [], sha256Verified: false };
    }
    const snap = JSON.parse(fs.readFileSync(absSnap, 'utf8'));
    if (!snap || !snap.files || typeof snap.files !== 'object') {
      return { ok: false, reason: 'SNAPSHOT_INVALID', restoredFiles: [], sha256Verified: false };
    }

    const l5Paths = l5Dir ? resolveL5Paths({ l5Dir }) : null;
    const pairs = [
      ['l1', l1Path],
      ['l3', l3Path],
      ['l3Key', l3KeyPath],
      ['l5Active', l5Paths ? l5Paths.activePath : null],
      ['l5Key', l5Paths ? l5Paths.keyPath : null],
      ['queue', queuePath],
    ];

    const restoredFiles = [];
    let allShaVerified = true;

    for (const [key, callerTargetPath] of pairs) {
      const entry = snap.files[key];
      if (!entry || !callerTargetPath) continue;
      const absTarget = assertNoSymlinkTraversal(callerTargetPath, `rollback:${key}`);
      if (entry.existed) {
        writeTextAtomicSafe(absTarget, entry.content);
        const afterSha = sha256File(absTarget);
        if (entry.sha256 && afterSha !== entry.sha256) {
          allShaVerified = false;
        }
        restoredFiles.push({ key, path: absTarget, action: 'restored', sha256: afterSha });
      } else if (fs.existsSync(absTarget)) {
        fs.rmSync(absTarget, { force: true });
        restoredFiles.push({ key, path: absTarget, action: 'removed_created_file', sha256: null });
      }
    }

    return {
      ok: allShaVerified,
      reason: allShaVerified ? null : 'ROLLBACK_SHA256_MISMATCH',
      snapshotPath: absSnap,
      snapshotId: snap.id || null,
      restoredFiles,
      sha256Verified: allShaVerified,
    };
  } catch (err) {
    return {
      ok: false,
      reason: `ROLLBACK_ERROR:${String(err && err.message ? err.message : err)}`,
      restoredFiles: [],
      sha256Verified: false,
    };
  }
}

export function rollbackGraduation({
  snapshotPath,
  l1Path = null,
  l3Path = null,
  l3KeyPath = null,
  l5Dir = null,
  queuePath = null,
  lockPath = null,
  staleMs = DEFAULT_LOCK_STALE_MS,
  nowMs = Date.now(),
} = {}) {
  const effectiveLockPath = lockPath
    || (queuePath ? `${path.resolve(String(queuePath))}.lock` : (snapshotPath ? `${path.dirname(path.resolve(String(snapshotPath)))}.lock` : null));
  let lock = null;
  if (effectiveLockPath) {
    lock = acquireGraduationLock(effectiveLockPath, { staleMs, nowMs });
    if (!lock.ok) {
      return { ok: false, reason: lock.reason, restoredFiles: [], sha256Verified: false };
    }
  }
  try {
    return rollbackGraduationCore({ snapshotPath, l1Path, l3Path, l3KeyPath, l5Dir, queuePath });
  } finally {
    releaseGraduationLock(lock);
  }
}

export function applyOwnerDecision({
  queuePath,
  statePath = null,
  itemId,
  decision,
  ownerTurnReceipt = null,
  receiptSecret = null,
  l1Path = null,
  l2Cards = [],
  l3Path = null,
  l3HmacKey = null,
  l3HmacKeyPath = null,
  l5Dir = null,
  l0BootText = '',
  l0BaseHeader = '',
  l0ReadsL5 = false,
  guardContracts = PER_CARD_GUARD_CONTRACTS,
  mkRoot = null,
  snapshotsDir = null,
  lockPath = null,
  lockStaleMs = DEFAULT_LOCK_STALE_MS,
  maxSnapshots = DEFAULT_MAX_GRADUATION_SNAPSHOTS,
  nowMs = Date.now(),
  _onBeforeRollback = null,
} = {}) {
  const normDecision = String(decision || '').trim().toLowerCase();
  if (normDecision !== 'approve' && normDecision !== 'reject') {
    return { ok: false, reason: 'INVALID_DECISION', itemId, mutatedLayers: [] };
  }

  const absQueue = assertNoSymlinkTraversal(queuePath, 'queuePath');
  if (!fs.existsSync(absQueue)) {
    return { ok: false, reason: 'QUEUE_NOT_FOUND', itemId, mutatedLayers: [] };
  }

  const effectiveLockPath = lockPath || `${absQueue}.lock`;
  const lock = acquireGraduationLock(effectiveLockPath, { staleMs: lockStaleMs, nowMs });
  if (!lock.ok) {
    return { ok: false, reason: lock.reason, itemId, mutatedLayers: [] };
  }

  try {
    const queue = JSON.parse(fs.readFileSync(absQueue, 'utf8'));
    const items = Array.isArray(queue.items) ? queue.items : [];
    const idx = items.findIndex((it) => it && it.itemId === itemId);
    if (idx < 0) {
      return { ok: false, reason: 'ITEM_NOT_FOUND', itemId, mutatedLayers: [] };
    }

    const item = items[idx];
    const nowIso = new Date(nowMs).toISOString();

    if (normDecision === 'approve' && item.action === 'needs-pr-for-l0-boot-edit') {
      return {
        ok: false,
        reason: 'REQUIRES_CODE_PR_FOR_L0_BOOT',
        itemId,
        cardId: item.cardId,
        cardKeptInL1: true,
        mutatedLayers: [],
      };
    }

    // M-4: Only pending items may be approved or rejected (prevents re-applying applied/rejected items)
    if (item.status !== 'pending') {
      return {
        ok: false,
        reason: 'ITEM_NOT_PENDING',
        currentStatus: item.status || null,
        itemId,
        cardId: item.cardId,
        mutatedLayers: [],
      };
    }

    // M-3: Fail closed if queue item is missing a valid 64-hex cardHash (prevents hash-check bypass)
    if (typeof item.cardHash !== 'string' || !HMAC_HEX_64_RE.test(item.cardHash)) {
      return {
        ok: false,
        reason: 'QUEUE_CARD_HASH_MISSING',
        itemId,
        cardId: item.cardId,
        mutatedLayers: [],
      };
    }

    const receiptCheck = verifyOwnerTurnReceipt(ownerTurnReceipt, {
      expectedItemId: item.itemId,
      expectedCardHash: item.cardHash,
      expectedDecision: normDecision,
      receiptSecret,
    });
    if (!receiptCheck.ok) {
      return {
        ok: false,
        reason: 'OWNER_RECEIPT_REQUIRED',
        receiptError: receiptCheck.reason,
        itemId,
        cardId: item.cardId,
        mutatedLayers: [],
      };
    }

    if (normDecision === 'reject') {
      items[idx] = {
        ...item,
        status: 'rejected',
        decidedAt: nowIso,
        ownerTurnId: receiptCheck.turnId,
      };
      queue.items = items;
      queue.pendingCount = items.filter((i) => i.status === 'pending').length;
      writeTextAtomicSafe(absQueue, `${JSON.stringify(queue, null, 2)}\n`);

      if (statePath) {
        const dreamState = loadDreamState(statePath);
        dreamState.rejectedQueueIds = {
          ...(dreamState.rejectedQueueIds || {}),
          [itemId]: {
            rejectedAt: nowIso,
            ownerTurnId: receiptCheck.turnId,
            cardId: item.cardId,
            cardHash: item.cardHash || null,
            action: item.action,
          },
        };
        dreamState.updatedAt = nowIso;
        saveDreamStateAtomic(statePath, dreamState);
      }

      return {
        ok: true,
        decision: 'reject',
        itemId,
        cardId: item.cardId,
        ownerTurnId: receiptCheck.turnId,
        mutatedLayers: [],
        snapshotPath: null,
        rejectedPersisted: true,
      };
    }

    let l1Cards = l1Path ? readJsonlCardsSafe(l1Path) : [];
    let l3Cards = l3Path ? readJsonlCardsSafe(l3Path) : [];
    const liveCard = item.sourceLayer === 'L1'
      ? l1Cards.find((c) => c && c.id === item.cardId)
      : l3Cards.find((c) => c && c.id === item.cardId);

    if (!liveCard) {
      return {
        ok: false,
        reason: 'LIVE_CARD_NOT_FOUND',
        itemId,
        cardId: item.cardId,
        mutatedLayers: [],
      };
    }
    const liveCardHash = cardCanonicalHash(liveCard);
    if (liveCardHash !== item.cardHash) {
      return {
        ok: false,
        reason: 'STALE_QUEUE_CARD_HASH_MISMATCH',
        itemId,
        cardId: item.cardId,
        expectedHash: item.cardHash,
        liveHash: liveCardHash,
        mutatedLayers: [],
      };
    }

    const effectiveL3KeyPath = l3Path
      ? (l3HmacKeyPath || path.join(path.dirname(path.resolve(String(l3Path))), 'hmac.key'))
      : null;

    const resolvedSnapDir = snapshotsDir || path.join(path.dirname(absQueue), 'graduation-snapshots');
    const snap = saveGraduationSnapshot({
      snapshotsDir: resolvedSnapDir,
      itemId,
      l1Path,
      l3Path,
      l3KeyPath: effectiveL3KeyPath,
      l5Dir,
      queuePath: absQueue,
      maxSnapshots,
      nowMs,
    });

    const failAndRollback = (reason, extra = {}) => {
      if (typeof _onBeforeRollback === 'function') {
        _onBeforeRollback({ snapshotPath: snap.snapshotPath, reason });
      }
      const rb = rollbackGraduationCore({
        snapshotPath: snap.snapshotPath,
        l1Path,
        l3Path,
        l3KeyPath: effectiveL3KeyPath,
        l5Dir,
        queuePath: absQueue,
      });
      return {
        ok: false,
        reason,
        itemId,
        cardId: item.cardId,
        rolledBack: Boolean(rb.ok),
        ...(rb.ok ? {} : { rollbackError: rb.reason || 'ROLLBACK_FAILED' }),
        snapshotPath: snap.snapshotPath,
        ...extra,
      };
    };

    const l1BeforeBytes = l1Path && fs.existsSync(l1Path) ? fs.statSync(l1Path).size : 0;
    const mutatedLayers = [];
    const fileCache = new Map();
    const resolvedBaseHeader = l0BaseHeader || extractL0BaseHeader(l0BootText);
    const l5BeforeCards = l5Dir ? (readL5Shelf({ l5Dir, shelf: 'active', includeCore: true }).cards || []) : [];

    const l0BeforeRender = resolvedBaseHeader
      ? renderL0BootWithStylePin({
          l0BaseHeader: resolvedBaseHeader,
          shelfCards: [...l1Cards, ...(Array.isArray(l2Cards) ? l2Cards : []), ...l3Cards],
          l5Cards: l5BeforeCards,
          l0ReadsL5,
        })
      : { text: String(l0BootText || ''), stylePinIds: [] };
    const wasL0CoveredBefore = checkL0Coverage(liveCard, l0BeforeRender.text).covered;

    let l5AfterCards = l5BeforeCards;
    let l5VerifiedReadBack = null;
    let l3SignedVerified = null;

    if (item.action === 'dedupe-covered-by-l0-and-guard') {
      const l0Check = checkL0Coverage(liveCard, l0BeforeRender.text);
      const guardCheck = checkGuardCoverage(liveCard, { guardContracts, mkRoot, fileCache });
      if (!l0Check.covered || l0Check.clausesLost > 0 || !guardCheck.verified) {
        return failAndRollback('PRE_APPLY_COVERAGE_MISSING', {
          clausesCovered: l0Check.clausesCovered,
          clausesTotal: l0Check.clausesTotal,
          clausesLost: l0Check.clausesLost,
          guardVerified: guardCheck.verified,
        });
      }
      if (l1Path) {
        l1Cards = l1Cards.filter((c) => c.id !== item.cardId);
        writeJsonlCardsAtomic(l1Path, l1Cards);
        mutatedLayers.push('L1');
      }
    } else if (item.action === 'nominate-l5-global' || item.action === 'promote-l3-to-l5') {
      if (!l5Dir) {
        return failAndRollback('L5_DIR_REQUIRED');
      }
      const cleanL5 = sanitizeCardForL5(liveCard);
      const gate = checkL5SafetyGate(cleanL5, { checkFilesField: true });
      if (!gate.ok) {
        return failAndRollback(`L5_GATE_BLOCKED:${gate.category}`, { violations: gate.violations });
      }

      const existingInL5 = l5BeforeCards.some((c) => c.id === cleanL5.id || c.sourceId === item.cardId);
      if (!existingInL5) {
        const wr = writeL5Card(cleanL5, {
          role: 'owner',
          l5Dir,
          shelf: 'active',
          scrubMode: 'reject',
        });
        if (!wr.ok) {
          return failAndRollback(`L5_WRITE_FAILED:${wr.reason}`, { violations: wr.violations || [] });
        }
        mutatedLayers.push('L5');
      }

      const readBack = readL5Shelf({ l5Dir, shelf: 'active', includeCore: true });
      const cardPresentInL5 = (readBack.cards || []).some(
        (c) => c && (c.id === cleanL5.id || c.sourceId === item.cardId),
      );
      if (!readBack.ok || readBack.tamperedCount !== 0 || readBack.quarantined.length !== 0 || !cardPresentInL5) {
        return failAndRollback('L5_READBACK_VERIFY_FAILED', {
          tamperedCount: readBack.tamperedCount,
          quarantinedCount: readBack.quarantined.length,
          cardPresentInL5,
        });
      }
      l5AfterCards = readBack.cards;
      l5VerifiedReadBack = {
        ok: true,
        cardsCount: readBack.cards.length,
        tamperedCount: readBack.tamperedCount,
        quarantinedCount: readBack.quarantined.length,
      };

      if (item.action === 'nominate-l5-global' && l1Path) {
        l1Cards = l1Cards.filter((c) => c.id !== item.cardId);
        writeJsonlCardsAtomic(l1Path, l1Cards);
        mutatedLayers.push('L1');
      }
    } else if (item.action === 'move-to-L3' || item.action === 'fold-to-trunk-branch') {
      if (!l3Path) {
        return failAndRollback('L3_PATH_REQUIRED');
      }
      const effectiveKey = l3HmacKey || ensureHmacKeyAtomic(effectiveL3KeyPath, { createIfMissing: true });
      const existsInL3 = l3Cards.some((c) => c && c.id === item.cardId);
      if (!existsInL3) {
        const baseL3 = { ...liveCard, b: liveCard.b ?? 0, graduatedFrom: 'L1', graduatedAt: nowIso };
        delete baseL3._layer;
        delete baseL3.hmac;
        delete baseL3.alg;
        delete baseL3.kid;
        const signedL3 = signL3CardRow(baseL3, effectiveKey, L3_DEFAULT_KID);
        if (!verifyL3CardRow(signedL3, effectiveKey)) {
          return failAndRollback('L3_SIGN_SELF_CHECK_FAILED');
        }
        l3Cards = [...l3Cards, signedL3];
        writeJsonlCardsAtomic(l3Path, l3Cards);
        mutatedLayers.push('L3');
      }

      const readBackL3 = readJsonlCardsSafe(l3Path);
      const writtenRow = readBackL3.find((c) => c && c.id === item.cardId);
      if (!writtenRow || !verifyL3CardRow(writtenRow, effectiveKey)) {
        return failAndRollback('L3_SIGNED_READBACK_FAILED');
      }
      l3Cards = readBackL3;
      l3SignedVerified = { ok: true, id: writtenRow.id, alg: writtenRow.alg, kid: writtenRow.kid };

      if (l1Path) {
        l1Cards = l1Cards.filter((c) => c.id !== item.cardId);
        writeJsonlCardsAtomic(l1Path, l1Cards);
        mutatedLayers.push('L1');
      }
    } else if (item.action === 'retire-candidate') {
      if (l1Path) {
        l1Cards = l1Cards.filter((c) => c.id !== item.cardId);
        writeJsonlCardsAtomic(l1Path, l1Cards);
        mutatedLayers.push('L1');
      }
    } else {
      return failAndRollback(`UNKNOWN_ACTION:${item.action}`);
    }

    const l0AfterRender = resolvedBaseHeader
      ? renderL0BootWithStylePin({
          l0BaseHeader: resolvedBaseHeader,
          shelfCards: [...l1Cards, ...(Array.isArray(l2Cards) ? l2Cards : []), ...l3Cards],
          l5Cards: l5AfterCards,
          l0ReadsL5,
        })
      : { text: String(l0BootText || ''), stylePinIds: [] };

    const postCov = verifyRuleCoverageAcrossLayers(liveCard, {
      l0BootText: l0AfterRender.text,
      guardContracts,
      mkRoot,
      l1Cards,
      l3Cards,
      l5Cards: l5AfterCards,
      fileCache,
    });

    const lostL0SelfPin = wasL0CoveredBefore && l0BeforeRender.stylePinIds.includes(liveCard.id) && !postCov.l0;
    const isExplicitRetireAllowed = item.action === 'retire-candidate' && (
      postCov.covered
      || liveCard.stale === true
      || liveCard.fileExists === false
      || String(liveCard.status || '').toLowerCase() === 'superseded'
      || Boolean(liveCard.supersededBy)
    );
    const coverageLost = isExplicitRetireAllowed ? 0 : ((postCov.covered && !lostL0SelfPin) ? 0 : 1);
    if (coverageLost > 0) {
      return failAndRollback(lostL0SelfPin ? 'POST_APPLY_L0_SELF_PIN_LOST' : 'POST_APPLY_COVERAGE_LOST', {
        coverageLost,
      });
    }

    items[idx] = {
      ...item,
      status: 'applied',
      decidedAt: nowIso,
      appliedAt: nowIso,
      ownerTurnId: receiptCheck.turnId,
      snapshotPath: snap.snapshotPath,
    };
    queue.items = items;
    queue.pendingCount = items.filter((i) => i.status === 'pending').length;
    writeTextAtomicSafe(absQueue, `${JSON.stringify(queue, null, 2)}\n`);

    const l1AfterBytes = l1Path && fs.existsSync(l1Path) ? fs.statSync(l1Path).size : 0;

    return {
      ok: true,
      decision: 'approve',
      itemId,
      cardId: item.cardId,
      action: item.action,
      ownerTurnId: receiptCheck.turnId,
      mutatedLayers,
      snapshotId: snap.id,
      snapshotPath: snap.snapshotPath,
      retainedSnapshots: snap.retainedCount,
      coverageLost: 0,
      afterCoverage: postCov,
      l0AfterText: l0AfterRender.text,
      l0AfterStylePinIds: l0AfterRender.stylePinIds,
      l5VerifiedReadBack,
      l3SignedVerified,
      l1BytesBefore: l1BeforeBytes,
      l1BytesAfter: l1AfterBytes,
    };
  } finally {
    releaseGraduationLock(lock);
  }
}

function appendL4ArchiveAtomic(storeRoot, archivedCards) {
  if (!storeRoot || !Array.isArray(archivedCards) || archivedCards.length === 0) {
    return { path: null, addedCount: 0, totalCount: 0 };
  }
  const l4Path = path.join(path.resolve(String(storeRoot)), '.git', 'kit-memory', L4_ARCHIVE_FILENAME);
  assertNoSymlinkTraversal(l4Path, 'l4ArchivePath');
  const existing = readJsonlCardsSafe(l4Path);
  const seen = new Set(existing.map((c) => c && c.id).filter(Boolean));
  const merged = [...existing];
  let addedCount = 0;
  for (const c of archivedCards) {
    if (!c || typeof c !== 'object') continue;
    if (c.id && seen.has(c.id)) continue;
    if (c.id) seen.add(c.id);
    merged.push(c);
    addedCount += 1;
  }
  writeJsonlCardsAtomic(l4Path, merged);
  return { path: l4Path, addedCount, totalCount: merged.length };
}

function writeL5NomineesAtomic(storeRoot, queueItems, nowIso, { l5Cards = [] } = {}) {
  if (!storeRoot) return { path: null, count: 0, prunedAlreadyInL5: 0 };
  const nomPath = path.join(path.resolve(String(storeRoot)), '.git', 'kit-memory', L5_NOMINEES_FILENAME);
  assertNoSymlinkTraversal(nomPath, 'l5NomineesPath');
  const l5Index = Array.isArray(l5Cards) && l5Cards.length > 0 ? buildL5MatchIndex(l5Cards) : null;
  let prunedAlreadyInL5 = 0;
  const qList = Array.isArray(queueItems) ? queueItems : [];
  const decidedIds = new Set(
    qList
      .filter((it) => it && it.targetLayer === 'L5' && (it.status === 'applied' || it.status === 'rejected'))
      .map((it) => String(it.cardId || '').trim())
      .filter(Boolean),
  );
  const byId = new Map();
  if (fs.existsSync(nomPath)) {
    try {
      const prev = JSON.parse(fs.readFileSync(nomPath, 'utf8'));
      const prevList = Array.isArray(prev)
        ? prev
        : (prev && Array.isArray(prev.nominees) ? prev.nominees : []);
      for (const p of prevList) {
        if (!p || typeof p !== 'object') continue;
        const pid = String(p.id || p.cardId || '').trim();
        if (!pid || decidedIds.has(pid)) continue;
        if (l5Index && isCardInL5(p, l5Index)) {
          prunedAlreadyInL5 += 1;
          continue;
        }
        byId.set(pid, p);
      }
    } catch {
      // Ignore malformed prior nominees file and rebuild cleanly
    }
  }
  for (const it of qList) {
    if (!it || it.targetLayer !== 'L5' || it.status !== 'pending') continue;
    const cid = String(it.cardId || '').trim();
    if (!cid) continue;
    if (l5Index && (isCardInL5(it.card || cid, l5Index) || isCardInL5(cid, l5Index))) {
      prunedAlreadyInL5 += 1;
      continue;
    }
    byId.set(cid, {
      itemId: it.itemId,
      id: cid,
      sourceLayer: it.sourceLayer,
      action: it.action,
      cardHash: it.cardHash,
      requiresOwnerYes: true,
      cue: it.card ? it.card.cue : '',
    });
  }
  const nominees = [...byId.values()];
  const payload = {
    schema: L5_NOMINEES_SCHEMA,
    updatedAt: nowIso,
    l5AutoWritten: 0,
    requiresOwnerYes: true,
    totalCandidates: nominees.length,
    nominees,
  };
  writeTextAtomicSafe(nomPath, `${JSON.stringify(payload, null, 2)}\n`);
  return { path: nomPath, count: nominees.length, prunedAlreadyInL5 };
}

export function runDreamPassV2({
  mkRoot,
  guardRoot = null,
  storeRoot = null,
  l1Path,
  l2Path = null,
  l2Cards = null,
  l3Path = null,
  l5Dir = null,
  baselinePath = null,
  statePath,
  queuePath,
  snapshotsDir = null,
  feedPath = null,
  l0BootText = '',
  l0BaseHeader = '',
  l0ReadsL5 = false,
  guardContracts = PER_CARD_GUARD_CONTRACTS,
  cards = null,
  trunks = null,
  l5Cards = null,
  extraL5Nominees = [],
  shippedVersions = null,
  contestedPairs = [],
  gradeSummary = {},
  l1CapBytes = L1_CAP_BYTES,
  l3CapBytes = L3_CAP_BYTES,
  shelfPct = null,
  l3Bytes = null,
  triggerReason = null,
  stickyAutoDemoteDays = 30,
  threeWayMerge = false,
  getLiveShelf = null,
  getLiveRev = null,
  getLiveDeltaCards = null,
  retireCaptureCards = false,
  hmacKey = null,
  killOpts = null,
  mods = null,
  reconcileIntake = null,
  trayPath = null,
  lockPath = null,
  lockStaleMs = DEFAULT_LOCK_STALE_MS,
  lockHeld = false,
  nowMs = Date.now(),
  manualForce = true,
} = {}) {
  const t0 = performance.now();
  const resolvedKillRoot = storeRoot || mkRoot || (statePath ? path.dirname(path.resolve(String(statePath))) : null);
  const resolvedKillOpts = killOpts && typeof killOpts === 'object'
    ? killOpts
    : (resolvedKillRoot ? { repoRoot: resolvedKillRoot } : {});
  if (isMemoryKilled(resolvedKillOpts)) {
    const ms = +(performance.now() - t0).toFixed(3);
    return {
      ok: false,
      killed: true,
      blocked: true,
      skipped: true,
      reason: 'memory-killed',
      ms,
      queueMutated: false,
      stateMutated: false,
    };
  }
  const nowIso = new Date(nowMs).toISOString();
  const stateDir = statePath ? path.dirname(path.resolve(String(statePath))) : (mkRoot ? path.resolve(String(mkRoot)) : process.cwd());
  const effectiveStoreRoot = storeRoot ? path.resolve(String(storeRoot)) : stateDir;
  const effectiveGuardRoot = guardRoot || mkRoot;
  const effectiveFeedPath = feedPath || path.join(stateDir, 'mem-events.jsonl');
  const effectiveSnapshotsDir = snapshotsDir || path.join(stateDir, 'dream-snapshots');

  const absQueuePath = queuePath ? assertNoSymlinkTraversal(queuePath, 'queuePath') : null;
  const absStatePath = statePath ? assertNoSymlinkTraversal(statePath, 'statePath') : null;
  const effectiveLockPath = lockPath
    || (absQueuePath ? `${absQueuePath}.lock` : (absStatePath ? `${absStatePath}.lock` : null));

  let gradLock = null;
  if (!lockHeld && effectiveLockPath) {
    gradLock = acquireGraduationLock(effectiveLockPath, { staleMs: lockStaleMs, nowMs });
    if (!gradLock.ok) {
      const ms = +(performance.now() - t0).toFixed(3);
      return {
        ok: false,
        reason: gradLock.reason || 'GRADUATION_LOCK_BUSY',
        lockPath: gradLock.lockPath || effectiveLockPath,
        ms,
        queueMutated: false,
        stateMutated: false,
        queuePath: absQueuePath,
        statePath: absStatePath,
      };
    }
  }

  try {
    const prevDreamState = loadDreamState(statePath);
    const baselineInfo = loadAccessStatsFromBaseline(baselinePath);

    const l1Cards = l1Path ? readJsonlCardsSafe(l1Path, 'L1') : [];
    const l1Bytes = l1Path && fs.existsSync(l1Path) ? fs.statSync(l1Path).size : 0;
    const resolvedL2Cards = Array.isArray(l2Cards) ? l2Cards : (l2Path ? readJsonlCardsSafe(l2Path, 'L2') : []);
    const l3Cards = Array.isArray(cards) ? cards : (l3Path ? readJsonlCardsSafe(l3Path, 'L3') : []);

    let resolvedL5Cards = [];
    if (Array.isArray(l5Cards)) {
      resolvedL5Cards = l5Cards;
    } else if (l5Dir) {
      const l5Res = readL5Shelf({ l5Dir, shelf: 'active', includeCore: true });
      resolvedL5Cards = Array.isArray(l5Res.cards) ? l5Res.cards : [];
    }

    const loadedTrunksStore = loadTrunksStore(effectiveStoreRoot);
    const effectiveTrunks = Array.isArray(trunks) ? trunks : loadedTrunksStore.trunks;

    const workingStickyMap = {};
    const nextStickyMeta = { ...(prevDreamState.stickyMeta || {}) };
    const nextQuarantinedStickies = { ...(prevDreamState.quarantinedStickies || {}) };
    const stickyAutoDemoted = [];
    const stickyQuarantinedThisPass = [];

    for (const [cid, list] of Object.entries(prevDreamState.stickyMap || {})) {
      const kept = [];
      for (const phrase of (Array.isArray(list) ? list : [])) {
        const pStr = String(phrase || '').trim();
        if (!pStr) continue;
        if (PROMPT_INJECTION_RE.test(pStr) || EXTRA_PI_RE.test(pStr) || findSecretShape(pStr, 'sticky') || EXTRA_SECRET_RE.test(pStr)) {
          nextQuarantinedStickies[`${cid}::${pStr}`] = { cardId: cid, phrase: pStr, reason: 'POISON_OR_SECRET', at: nowIso };
          stickyQuarantinedThisPass.push({ cardId: cid, phrase: pStr });
          continue;
        }
        const metaKey = `${cid}::${pStr.toLowerCase()}`;
        const meta = nextStickyMeta[metaKey] || { createdAtMs: nowMs, hits: 0 };
        const cardStat = resolveAccessStatForCard(cid, baselineInfo.stats);
        const effectiveHits = Math.max(Number(meta.hits || 0), cardStat.hitCount);
        const ageDays = Math.max(0, (nowMs - Number(meta.createdAtMs || nowMs)) / DAY_MS);
        if (ageDays >= stickyAutoDemoteDays && effectiveHits === 0) {
          nextQuarantinedStickies[metaKey] = { cardId: cid, phrase: pStr, reason: 'AUTO_DEMOTE_0_HITS', ageDays: Math.floor(ageDays), at: nowIso };
          stickyAutoDemoted.push({ cardId: cid, phrase: pStr, ageDays: Math.floor(ageDays) });
          continue;
        }
        nextStickyMeta[metaKey] = { ...meta, hits: effectiveHits };
        kept.push(pStr);
      }
      if (kept.length > 0) workingStickyMap[cid] = kept;
    }

    const l3DiskBytesBefore = l3Path && fs.existsSync(l3Path) ? fs.statSync(l3Path).size : 0;
    const effectiveL3CapBytes = Math.max(1, Number(l3CapBytes) || L3_CAP_BYTES);
    const computedL3Bytes = (l3Bytes !== null && l3Bytes !== undefined && Number.isFinite(Number(l3Bytes)))
      ? Number(l3Bytes)
      : l3DiskBytesBefore;
    const computedShelfPct = (shelfPct !== null && shelfPct !== undefined && Number.isFinite(Number(shelfPct)))
      ? Number(shelfPct)
      : Math.min(100, Math.round((computedL3Bytes / effectiveL3CapBytes) * 1000) / 10);

    let effectiveAuditKey = hmacKey || null;
    if (!effectiveAuditKey && l3Path) {
      const candidateKeyPath = path.join(path.dirname(path.resolve(String(l3Path))), 'hmac.key');
      if (fs.existsSync(candidateKeyPath)) {
        effectiveAuditKey = ensureHmacKeyAtomic(candidateKeyPath, { createIfMissing: false });
      }
    }
    const entryL3CardIds = new Set();
    const verifiedCleanEntryIds = new Set();
    const failedEntryIds = new Set();
    for (const c of l3Cards) {
      if (!c || typeof c !== 'object' || !c.id) continue;
      entryL3CardIds.add(c.id);
      if (effectiveAuditKey) {
        const checkRow = { ...c };
        delete checkRow._layer;
        delete checkRow.curatedPath;
        delete checkRow.curatedState;
        if (verifyL3CardRow(checkRow, effectiveAuditKey)) {
          verifiedCleanEntryIds.add(c.id);
        } else {
          failedEntryIds.add(c.id);
        }
      }
    }

    const dreamRes = executeDreamPass({
      mkDir: effectiveStoreRoot,
      triggerState: {
        manualForce,
        shelfPct: computedShelfPct,
        l3Bytes: computedL3Bytes,
        l3CapBytes: effectiveL3CapBytes,
        l1Bytes,
        l1CapBytes,
        l1Pct: Math.min(100, Math.round((l1Bytes / Math.max(1, l1CapBytes)) * 1000) / 10),
      },
      triggerReason,
      shelfState: {
        rev: prevDreamState.rev,
        cards: l3Cards,
        trunks: effectiveTrunks,
        stickyMap: workingStickyMap,
        trunkLinks: prevDreamState.trunkLinks,
        screenshotRefs: prevDreamState.screenshotRefs,
        unwrapHistory: prevDreamState.unwrapHistory,
        l4Count: 0,
        l5Count: resolvedL5Cards.length,
      },
      l1Cards: [],
      l3Cards,
      l5Cards: resolvedL5Cards,
      baselineStats: baselineInfo.stats,
      l1Bytes: 0,
      l1CapBytes,
      shippedVersions,
      contestedPairs,
      gradeSummary,
      threeWayMerge,
      getLiveShelf,
      getLiveRev,
      getLiveDeltaCards,
      retireCaptureCards,
      l3Path,
      hmacKey: effectiveAuditKey,
      verifyRow: effectiveAuditKey ? verifyL3CardRow : null,
      killOpts: resolvedKillOpts,
      mods,
      reconcileIntake,
      trayPath,
      snapshotsDir: effectiveSnapshotsDir,
      feedPath: effectiveFeedPath,
      nowMs,
    });

    let l4Persistence = { path: null, addedCount: 0, totalCount: 0 };
    let trunksPersistence = null;
    let l3Compaction = {
      wrote: false,
      path: l3Path || null,
      cardsBefore: l3Cards.length,
      cardsAfter: l3Cards.length,
      archivedCount: 0,
      archivedByReason: {},
      bytesBefore: l3DiskBytesBefore,
      bytesAfter: l3DiskBytesBefore,
      bytesFreed: 0,
      shelfPctBefore: computedShelfPct,
      shelfPctAfter: computedShelfPct,
    };

    if (dreamRes.ok && !dreamRes.rolledBack) {
      const archivedCards = (dreamRes.sweep && Array.isArray(dreamRes.sweep.archived))
        ? dreamRes.sweep.archived
        : [];
      const retiredIdSet = new Set(archivedCards.map((c) => c && c.id).filter(Boolean));
      if (archivedCards.length > 0) {
        l4Persistence = appendL4ArchiveAtomic(effectiveStoreRoot, archivedCards);
      }

      const rawFinalCards = (dreamRes.finalState && Array.isArray(dreamRes.finalState.cards))
        ? dreamRes.finalState.cards
        : l3Cards;
      const finalL3Cards = rawFinalCards.filter((c) => c && typeof c === 'object' && c._layer !== 'L1' && c._layer !== 'L2');

      // Atomic HMAC-safe L3 compaction write-back whenever Dream archived, quarantined, or added cards
      const quarantinedCount = (dreamRes.audit && Array.isArray(dreamRes.audit.quarantined))
        ? dreamRes.audit.quarantined.length
        : 0;
      const l3DiskCountBefore = l3Path && fs.existsSync(l3Path) ? readJsonlCardsSafe(l3Path, 'L3').length : 0;
      const needsL3WriteBack = Boolean(
        l3Path
        && (archivedCards.length > 0 || quarantinedCount > 0 || finalL3Cards.length !== l3DiskCountBefore),
      );
      if (needsL3WriteBack) {
        assertNoSymlinkTraversal(l3Path, 'l3Path');
        const effectiveKeyPath = path.join(path.dirname(path.resolve(String(l3Path))), 'hmac.key');
        const effectiveKey = effectiveAuditKey || ensureHmacKeyAtomic(effectiveKeyPath, { createIfMissing: true });
        const quarantinedIdSet = new Set(
          (dreamRes.audit && Array.isArray(dreamRes.audit.quarantined) ? dreamRes.audit.quarantined : [])
            .map((q) => q && q.id)
            .filter(Boolean),
        );
        const signedL3Rows = [];
        for (const c of finalL3Cards) {
          const cleanRow = { ...c };
          delete cleanRow._layer;
          delete cleanRow.curatedPath;
          delete cleanRow.curatedState;
          if (cleanRow.id && (quarantinedIdSet.has(cleanRow.id) || failedEntryIds.has(cleanRow.id))) {
            continue;
          }
          if (verifyL3CardRow(cleanRow, effectiveKey)) {
            signedL3Rows.push(cleanRow);
          } else {
            if (effectiveAuditKey && cleanRow.id && entryL3CardIds.has(cleanRow.id) && !verifiedCleanEntryIds.has(cleanRow.id)) {
              continue;
            }
            const signed = signL3CardRow(cleanRow, effectiveKey);
            if (!verifyL3CardRow(signed, effectiveKey)) {
              throw new Error(`L3_COMPACTION_SIGN_VERIFY_FAILED: ${cleanRow.id || 'unknown'}`);
            }
            signedL3Rows.push(signed);
          }
        }
        writeJsonlCardsAtomic(l3Path, signedL3Rows);
        const l3DiskBytesAfter = fs.existsSync(l3Path) ? fs.statSync(l3Path).size : 0;
        const bytesFreed = Math.max(0, l3DiskBytesBefore - l3DiskBytesAfter);
        const shelfPctAfter = Math.min(100, Math.round((l3DiskBytesAfter / effectiveL3CapBytes) * 1000) / 10);
        l3Compaction = {
          wrote: true,
          path: l3Path,
          cardsBefore: l3Cards.length,
          cardsAfter: signedL3Rows.length,
          archivedCount: archivedCards.length,
          archivedByReason: (dreamRes.sweep && dreamRes.sweep.archivedByReason) || {},
          bytesBefore: l3DiskBytesBefore,
          bytesAfter: l3DiskBytesAfter,
          bytesFreed,
          shelfPctBefore: computedShelfPct,
          shelfPctAfter,
        };
      }

      const rawTrunks = (dreamRes.finalState && Array.isArray(dreamRes.finalState.trunks))
        ? dreamRes.finalState.trunks
        : effectiveTrunks;
      if (loadedTrunksStore.exists || rawTrunks.length > 0 || (Array.isArray(trunks) && trunks.length > 0)) {
        const folded = foldUnindexedL3CardsIntoTrunks(
          rawTrunks,
          loadedTrunksStore.standaloneCardIds,
          finalL3Cards,
          retiredIdSet,
        );
        const savedTrunks = saveTrunksStore(effectiveStoreRoot, folded.trunks, {
          standaloneCardIds: folded.standaloneCardIds,
          meta: loadedTrunksStore.meta || null,
          nowIso,
        });
        trunksPersistence = {
          ...savedTrunks,
          foldedCount: folded.foldedCount,
          prunedCount: folded.prunedCount,
        };
      }
    }

    const l1AssessmentV2 = assessL1OverflowV2(l1Cards, {
      l0BootText,
      l0BaseHeader,
      l0ReadsL5,
      guardContracts,
      accessStats: baselineInfo,
      l1CapBytes,
      l1Bytes,
      l2Cards: resolvedL2Cards,
      l3Cards,
      l5Cards: resolvedL5Cards,
      mkRoot: effectiveGuardRoot,
    });

    const unifiedL1FlagEvent = l1AssessmentV2.overThreshold
      ? emitL1FlagEvent({
          l1Assessment: l1AssessmentV2,
          feedPath: effectiveFeedPath,
          mkDir: effectiveStoreRoot,
          nowIso,
        })
      : null;

    const latestDreamState = loadDreamState(statePath);
    const mergedRejectedQueueIds = {
      ...(prevDreamState.rejectedQueueIds || {}),
      ...(latestDreamState.rejectedQueueIds || {}),
    };

    let existingQueue = null;
    if (absQueuePath && fs.existsSync(absQueuePath)) {
      try { existingQueue = JSON.parse(fs.readFileSync(absQueuePath, 'utf8')); } catch { existingQueue = null; }
    }

    const l5Index = resolvedL5Cards.length > 0 ? buildL5MatchIndex(resolvedL5Cards) : null;
    const triageNominees = (dreamRes.triage && Array.isArray(dreamRes.triage.l5Nominees))
      ? dreamRes.triage.l5Nominees.map((n) => {
          const full = l3Cards.find((c) => c.id === n.id) || n;
          const st = resolveAccessStatForCard(full.id, baselineInfo.stats);
          return { ...n, card: full, hitCount: st.hitCount };
        })
      : [];
    const allL5Nominees = [...triageNominees, ...(Array.isArray(extraL5Nominees) ? extraL5Nominees : [])]
      .filter((n) => !l5Index || !isCardInL5(n && (n.card || n.id || n.cardId), l5Index));

    const queue = buildGraduationQueue({
      l1Assessment: l1AssessmentV2,
      l5Nominees: allL5Nominees,
      existingQueue,
      rejectedIds: mergedRejectedQueueIds,
      queuePath: absQueuePath,
      nowIso,
    });

    const l5NomineesPersistence = writeL5NomineesAtomic(effectiveStoreRoot, queue.items, nowIso, {
      l5Cards: resolvedL5Cards,
    });

    const finalState = dreamRes.finalState || {};
    const nextDreamState = {
      schema: DREAM_STATE_SCHEMA,
      rev: Math.max(Number(finalState.rev || prevDreamState.rev + 1), Number(latestDreamState.rev || 0)),
      updatedAt: nowIso,
      lastDreamAt: nowIso,
      lastDreamHealth: dreamRes.health || 'GREEN',
      stickyMap: finalState.stickyMap || workingStickyMap,
      stickyMeta: nextStickyMeta,
      quarantinedStickies: nextQuarantinedStickies,
      trunkLinks: Array.isArray(finalState.trunkLinks) ? finalState.trunkLinks : prevDreamState.trunkLinks,
      screenshotRefs: Array.isArray(finalState.screenshotRefs) ? finalState.screenshotRefs : prevDreamState.screenshotRefs,
      unwrapHistory: finalState.unwrapHistory && typeof finalState.unwrapHistory === 'object'
        ? finalState.unwrapHistory
        : prevDreamState.unwrapHistory,
      rejectedQueueIds: mergedRejectedQueueIds,
      lastInboxAlertDigest: latestDreamState.lastInboxAlertDigest || prevDreamState.lastInboxAlertDigest || null,
    };
    const savedState = saveDreamStateAtomic(statePath, nextDreamState);

    const ms = +(performance.now() - t0).toFixed(3);

    return {
      ok: Boolean(dreamRes.ok),
      ms,
      baselineInfo: {
        baselineAvailable: baselineInfo.baselineAvailable,
        baselineWarning: baselineInfo.baselineWarning,
        totalLines: baselineInfo.totalLines,
        validLines: baselineInfo.validLines,
        malformedLines: baselineInfo.malformedLines,
        rowsWithHits: baselineInfo.rowsWithHits,
        uniqueCards: baselineInfo.uniqueCards,
        totalHits: baselineInfo.totalHits,
      },
      dreamRes,
      l1AssessmentV2,
      unifiedL1FlagEvent,
      queue,
      persistence: {
        l3Compaction,
        l4Archive: l4Persistence,
        trunks: trunksPersistence,
        l5Nominees: l5NomineesPersistence,
      },
      l3Compaction,
      stickyHygiene: {
        autoDemoted: stickyAutoDemoted,
        quarantinedThisPass: stickyQuarantinedThisPass,
        phrasingPruned: dreamRes.phrasingHygiene ? dreamRes.phrasingHygiene.prunedSticky : [],
        keptMapKeys: Object.keys(nextDreamState.stickyMap),
      },
      dreamState: savedState.state,
      statePath: savedState.path,
      queuePath: absQueuePath,
    };
  } finally {
    if (gradLock && gradLock.ok) {
      releaseGraduationLock(gradLock);
    }
  }
}
