#!/usr/bin/env node
// Memory 2.0 Core Structures: Trunk->Branch Routing, 3-Step Triage,
// Conflict Ladder, Persisted Trunks Store, and Read-Only L1 Overflow Assessor.
// Pure Node ESM, 0 external deps, pure ASCII, $0 runtime cost, OS-portable.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

// ---------------------------------------------------------------------------
// Constants (Owner-Locked Memory 2.0 Limits)
// ---------------------------------------------------------------------------

export const TRUNK_MIN_BRANCHES = 6;
export const TRUNK_MAX_BRANCHES = 10;
export const BRANCH_MIN_RULES = 3;
export const BRANCH_MAX_RULES = 5;
export const BRANCH_MAX_PARTS = 3;
export const BRANCH_MIN_TAGS = 5;
export const BRANCH_MAX_TAGS = 8;
export const TRIAGE_OCCUPANCY_THRESHOLD = 0.80;
export const TRUNKS_STORE_SCHEMA = 'mk-trunks-v2';
export const L4_ARCHIVE_FILENAME = 'l4-archive.jsonl';
export const L5_NOMINEES_FILENAME = 'l5-nominees.json';

export const L1_CAP_BYTES = 6144;
export const L1_OVERFLOW_THRESHOLD_PCT = 80;
export const L1_RECOMMENDATIONS = Object.freeze([
  'keep-in-L1',
  'retire-candidate',
  'move-to-L3',
  'fold-to-trunk-branch',
]);

const PART_MAX_BYTES = 185;
const TRUNKS_STORE_FILENAME = 'trunks.json';

const DEFAULT_SHELF_BUDGETS = Object.freeze({
  L0: 900,
  L1: 25,
  L2: 262_144,
  L3: 48_000,
});

const CONFLICT_TIERS = Object.freeze({
  TIER_0: { tier: 'tier-0', rank: 4, label: 'TIER-0' },
  LIVE_CHAT: { tier: 'live-chat', rank: 3, label: 'LIVE' },
  PROJECT: { tier: 'project', rank: 2, label: 'PROJECT' },
  GLOBAL: { tier: 'global', rank: 1, label: 'L5' },
  PACK_HINT: { tier: 'pack-hint', rank: 0, label: 'PACK-HINT' },
});

const IMMUTABLE_CORE_CLASSES = new Set(['hard-rule', 'l1-core']);
const REPO_LEAK_RE = /(?:[A-Za-z]:\\Users\\|\/Users\/|\/home\/|src\/|gate-lib\/|Method-Kit|working-methodology|\bv\d+\.\d+\.\d+\b)/i;

// ---------------------------------------------------------------------------
// 1. Self-Contained Recall Tokenizer
// ---------------------------------------------------------------------------

const BASIC_STOP = Object.freeze(new Set([
  'the', 'and', 'for', 'with', 'from', 'that', 'this', 'what', 'when', 'where', 'which', 'how',
  'are', 'was', 'were', 'not', 'use', 'our', 'your', 'about', 'have', 'does', 'did', 'can',
  'will', 'all', 'any', 'into', 'out', 'you', 'they', 'them', 'their', 'there', 'here', 'been',
  'but', 'just', 'like', 'its', 'has', 'had', 'too', 'very', 'more', 'most', 'some', 'such',
  'than', 'then', 'only', 'also', 'would', 'could', 'should', 'must', 'dont', 'want', 'need',
  'give', 'make', 'keep', 'get', 'got', 'yet', 'now', 'one', 'two', 'still', 'right',
  'at', 'to', 'of', 'in', 'on', 'by', 'as', 'is', 'it', 'be', 'or', 'so', 'no', 'if', 'we',
  'my', 'me', 'us', 'do', 'go', 'up', 'an', 'am',
  'look', 'looks', 'looking', 'looked', 'see', 'seen', 'saw', 'show', 'tell', 'say', 'said',
  'ask', 'try', 'put', 'let', 'take', 'come', 'think', 'know', 'feel', 'seem', 'true', 'false',
  'yes', 'yeah', 'ok', 'okay', 'um', 'uh', 'well', 'really', 'actually', 'thing', 'things',
  'stuff', 'going', 'gonna', 'wanna', 'kind', 'sort', 'maybe', 'probably', 'please', 'thanks',
  'thank', 'alright', 'remind', 'later', 'time', 'good', 'great', 'nice', 'cool', 'sweet',
]));

const WORD_SWAP = Object.freeze(new Map([
  ['forbid', 'ban'], ['forbidden', 'ban'], ['prohibit', 'ban'], ['prohibited', 'ban'], ['block', 'ban'], ['blocked', 'ban'], ['disallowed', 'ban'], ['banned', 'ban'],
  ['conversation', 'chat'], ['thread', 'chat'], ['window', 'chat'], ['session', 'chat'],
  ['rotate', 'reset'], ['rotation', 'reset'], ['refresh', 'reset'], ['restart', 'reset'],
  ['mockup', 'wireframe'], ['mockups', 'wireframe'], ['prototype', 'wireframe'],
  ['screenshot', 'visual'], ['screenshots', 'visual'], ['diagram', 'visual'], ['diagrams', 'visual'],
  ['picker', 'card'], ['selector', 'card'], ['choices', 'option'], ['choice', 'option'], ['options', 'option'], ['bullets', 'bullet'],
  ['evaluation', 'eval'], ['evaluations', 'eval'], ['benchmark', 'eval'], ['benchmarks', 'eval'], ['recall', 'eval'],
  ['subscribe', 'watch'], ['monitor', 'watch'], ['track', 'watch'], ['follow', 'watch'],
  ['workaround', 'bandaid'], ['workarounds', 'bandaid'], ['band-aid', 'bandaid'], ['temporary', 'bandaid'], ['hack', 'bandaid'],
  ['acronym', 'jargon'], ['acronyms', 'jargon'], ['technical', 'jargon'],
  ['guess', 'estimate'], ['guessed', 'estimate'], ['guesses', 'estimate'], ['estimated', 'estimate'],
  ['timed', 'measure'], ['measured', 'measure'], ['actual', 'measure'],
  ['modify', 'edit'], ['modified', 'edit'], ['edits', 'edit'], ['mutate', 'edit'], ['mutating', 'edit'],
  ['audit', 'review'], ['audits', 'review'], ['rounds', 'round'],
  ['permission', 'approve'], ['approval', 'approve'], ['explicit', 'approve'], ['consent', 'approve'],
  ['launch', 'spawn'], ['launches', 'spawn'], ['spin', 'spawn'],
  ['verify', 'verify'], ['verifies', 'verify'], ['validate', 'verify'],
  ['record', 'save'], ['store', 'save'], ['capture', 'save'], ['remember', 'save'],
  ['concise', 'short'], ['brief', 'short'], ['simple', 'plain'],
  ['agent', 'worker'], ['agents', 'worker'], ['subagent', 'worker'], ['sub-agent', 'worker'], ['subagents', 'worker'],
]));

function stemWord(w) {
  const s = String(w || '');
  if (s.length <= 4) return s;
  if (s.endsWith('ing') && s.length > 6) return s.slice(0, -3);
  if (s.endsWith('ies') && s.length > 5) return `${s.slice(0, -3)}y`;
  if (s.endsWith('ed') && s.length > 5) return s.slice(0, -2);
  if (s.endsWith('es') && s.length > 5) return s.slice(0, -2);
  if (s.endsWith('s') && !s.endsWith('ss') && s.length > 4) return s.slice(0, -1);
  return s;
}

export function tokenizeRecall(text) {
  const raw = String(text || '')
    .toLowerCase()
    .replace(/\bpull\s+requests?\b/g, 'pr pull-request')
    .replace(/\bnon-coders?\b/g, 'outsider non-technical')
    .split(/[^a-z0-9_./-]+/)
    .map((t) => t.replace(/^[._/-]+|[._/-]+$/g, ''))
    .filter((t) => t.length >= 2 && !BASIC_STOP.has(t));
  return raw
    .map((t) => {
      const st = stemWord(t);
      return WORD_SWAP.get(t) || WORD_SWAP.get(st) || st;
    })
    .filter((t) => t.length >= 2 && !BASIC_STOP.has(t));
}

function isProtectedSecurityOrCore(card) {
  if (!card || typeof card !== 'object') return false;
  if (card.security === true || card.tier === 0) return true;
  if (card._layer === 'L1' || card._layer === 'L5-SAFETY') return true;
  const cls = String(card.class || '').trim().toLowerCase();
  if (IMMUTABLE_CORE_CLASSES.has(cls)) return true;
  const tags = Array.isArray(card.tags) ? card.tags : [];
  return tags.some((t) => {
    const low = String(t || '').trim().toLowerCase();
    return low === 'tier-0' || low === 'security-pin' || IMMUTABLE_CORE_CLASSES.has(low);
  });
}

// ---------------------------------------------------------------------------
// 2. Trunk -> Branch Tagged Structure & Auto-Split (Depth-1 Only)
// ---------------------------------------------------------------------------

export function normalizeBranchTags(tags, { maxTags = BRANCH_MAX_TAGS } = {}) {
  const arr = Array.isArray(tags) ? tags : [];
  const out = [];
  const seen = new Set();
  for (const raw of arr) {
    const clean = String(raw || '')
      .toLowerCase()
      .replace(/[^\x20-\x7e]/g, '')
      .trim()
      .replace(/[^a-z0-9._-]+/g, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, 32);
    if (!clean || clean.length < 2 || seen.has(clean)) continue;
    seen.add(clean);
    out.push(clean);
    if (out.length >= maxTags) break;
  }
  return out;
}

export function createTrunk({ id, topic, branches = [] } = {}) {
  const trunkId = String(id || `trunk-${Date.now()}`).trim();
  const normalizedBranches = (Array.isArray(branches) ? branches : []).map((b, idx) => {
    const branchId = String(b.id || `${trunkId}-b${idx + 1}`).trim();
    const parts = Array.isArray(b.parts) && b.parts.length > 0
      ? b.parts.slice(0, BRANCH_MAX_PARTS).map((p, pIdx) => ({
          partIndex: pIdx + 1,
          rules: Array.isArray(p.rules) ? p.rules.slice(0, BRANCH_MAX_RULES) : [],
        }))
      : [{ partIndex: 1, rules: Array.isArray(b.rules) ? b.rules.slice(0, BRANCH_MAX_RULES) : [] }];
    return {
      id: branchId,
      trunkId,
      depth: 1,
      topic: String(b.topic || branchId),
      tags: normalizeBranchTags(b.tags || []),
      parts,
      ...(b.siblingOf ? { siblingOf: String(b.siblingOf) } : {}),
    };
  });
  return {
    id: trunkId,
    depth: 0,
    topic: String(topic || trunkId),
    maxBranches: TRUNK_MAX_BRANCHES,
    branches: normalizedBranches,
  };
}

export function addRuleToBranch(trunk, branchId, rule, {
  maxRulesPerPart = BRANCH_MAX_RULES,
  maxParts = BRANCH_MAX_PARTS,
  maxPartBytes = PART_MAX_BYTES,
  enforceByteCap = false,
} = {}) {
  if (!trunk || !Array.isArray(trunk.branches)) {
    throw new Error('INVALID_TRUNK: trunk with branches[] is required');
  }
  const target = trunk.branches.find((b) => b.id === branchId);
  if (!target) {
    throw new Error(`BRANCH_NOT_FOUND: ${branchId}`);
  }
  const ruleObj = typeof rule === 'string' ? { text: rule } : { ...rule };
  const ruleBytes = Buffer.byteLength(JSON.stringify(ruleObj), 'utf8');

  if (!Array.isArray(target.parts) || target.parts.length === 0) {
    target.parts = [{ partIndex: 1, rules: [] }];
  }

  const lastPart = target.parts[target.parts.length - 1];
  const lastPartBytes = Buffer.byteLength(JSON.stringify(lastPart.rules), 'utf8');
  const fitsCount = lastPart.rules.length < maxRulesPerPart;
  const fitsBytes = !enforceByteCap || (lastPartBytes + ruleBytes <= maxPartBytes);

  if (fitsCount && fitsBytes) {
    lastPart.rules.push(ruleObj);
    return {
      trunk,
      branch: target,
      partIndex: lastPart.partIndex,
      splitKind: 'in-place',
      depth: 1,
    };
  }

  if (target.parts.length < maxParts) {
    const nextIndex = target.parts.length + 1;
    target.parts.push({ partIndex: nextIndex, rules: [ruleObj] });
    return {
      trunk,
      branch: target,
      partIndex: nextIndex,
      splitKind: 'new-part',
      depth: 1,
    };
  }

  // 4th part would exceed BRANCH_MAX_PARTS (3): create a new sibling branch at depth 1
  const siblingBase = target.siblingOf || target.id;
  const siblingNum = trunk.branches.filter((b) => b.id === siblingBase || b.siblingOf === siblingBase).length + 1;
  const siblingId = `${siblingBase}-sib${siblingNum}`;
  const sibling = {
    id: siblingId,
    trunkId: trunk.id,
    depth: 1,
    topic: `${target.topic} (Part ${siblingNum})`,
    tags: normalizeBranchTags([...(target.tags || []), ...(Array.isArray(ruleObj.tags) ? ruleObj.tags : [])]),
    siblingOf: siblingBase,
    parts: [{ partIndex: 1, rules: [ruleObj] }],
  };
  trunk.branches.push(sibling);
  return {
    trunk,
    branch: sibling,
    partIndex: 1,
    splitKind: 'new-sibling',
    depth: 1,
  };
}

// ---------------------------------------------------------------------------
// 3. L0-L4 3-Step Triage (80% Budget Ceiling, Zero Silent Deletions)
// ---------------------------------------------------------------------------

function estimateCardsBytes(cards) {
  return (Array.isArray(cards) ? cards : []).reduce(
    (sum, c) => sum + Buffer.byteLength(JSON.stringify(c), 'utf8') + 1,
    0,
  );
}

function hasProvenanceProtection(card) {
  if (!card || typeof card !== 'object') return false;
  if (Array.isArray(card.source_span_ids) && card.source_span_ids.length > 0) return true;
  const hay = `${card.cue || ''} ${card.note || ''}`;
  return /derived\s+from/i.test(hay);
}

function isClosedBuildCard(card, closedBuildSet) {
  if (!card || typeof card !== 'object') return false;
  if (String(card.status || '').toLowerCase() === 'closed-build') return true;
  const ls = String(card.lifespan || '').trim().toLowerCase();
  if (ls.startsWith('build:')) {
    if (closedBuildSet.size === 0) return true;
    return closedBuildSet.has(ls) || closedBuildSet.has(ls.slice(6));
  }
  return false;
}

export function runThreeStepTriage({
  shelfName = 'L3',
  cards = [],
  budgetBytes = DEFAULT_SHELF_BUDGETS.L3,
  threshold = TRIAGE_OCCUPANCY_THRESHOLD,
  closedBuilds = [],
} = {}) {
  const inputCards = Array.isArray(cards) ? [...cards] : [];
  const effectiveBudget = Math.max(1, Number(budgetBytes) || DEFAULT_SHELF_BUDGETS.L3);
  const beforeBytes = estimateCardsBytes(inputCards);
  const beforeOccupancy = Math.round((beforeBytes / effectiveBudget) * 10000) / 10000;

  if (beforeOccupancy < threshold) {
    return {
      ok: true,
      shelfName,
      triggered: false,
      stepReached: 0,
      beforeBytes,
      afterBytes: beforeBytes,
      beforeOccupancy,
      afterOccupancy: beforeOccupancy,
      kept: inputCards,
      archived: [],
      movedDown: [],
      promoteCandidates: [],
      bundledTrunks: [],
      ownerAlert: null,
      deletedCount: 0,
    };
  }

  const closedSet = new Set((Array.isArray(closedBuilds) ? closedBuilds : []).map((s) => String(s || '').trim().toLowerCase()));
  const archived = [];
  const movedDown = [];
  const promoteCandidates = [];
  const remaining = [];

  // Step 1: Sort & Move First (never delete; protect security/core/provenance)
  for (const card of inputCards) {
    const protectedCard = isProtectedSecurityOrCore(card);
    if (!protectedCard && isClosedBuildCard(card, closedSet) && !hasProvenanceProtection(card)) {
      archived.push({ ...card, _archivedTo: 'L4', _archiveReason: 'closed-build' });
      continue;
    }
    if (!protectedCard && (shelfName === 'L1' || shelfName === 'L2') && String(card.scope || '').toLowerCase() === 'folder') {
      movedDown.push({ ...card, _movedTo: shelfName === 'L1' ? 'L2' : 'L3', _moveReason: 'narrow-folder-scope' });
      continue;
    }
    remaining.push(card);
    if (Number(card.hits || 0) >= 10 && shelfName !== 'L1' && promoteCandidates.length < 3) {
      promoteCandidates.push({ id: card.id, hits: Number(card.hits), requiresOwnerApproval: shelfName === 'L2' });
    }
  }

  let afterBytes = estimateCardsBytes(remaining);
  let afterOccupancy = Math.round((afterBytes / effectiveBudget) * 10000) / 10000;
  if (afterOccupancy < threshold) {
    return {
      ok: true,
      shelfName,
      triggered: true,
      stepReached: 1,
      beforeBytes,
      afterBytes,
      beforeOccupancy,
      afterOccupancy,
      kept: remaining,
      archived,
      movedDown,
      promoteCandidates,
      bundledTrunks: [],
      ownerAlert: null,
      deletedCount: 0,
    };
  }

  // Step 2: Convert loose non-protected cards into Trunk -> Branch bundles by topic
  const pinnedOrUntouched = [];
  const byTopic = new Map();
  for (const card of remaining) {
    if (isProtectedSecurityOrCore(card)) {
      pinnedOrUntouched.push(card);
      continue;
    }
    const topic = String(card.topic || (Array.isArray(card.tags) && card.tags[0]) || card.class || 'general')
      .toLowerCase()
      .replace(/[^a-z0-9_-]+/g, '-')
      .slice(0, 32) || 'general';
    if (!byTopic.has(topic)) byTopic.set(topic, []);
    byTopic.get(topic).push(card);
  }

  const bundledTrunks = [];
  const compactRepresentations = [...pinnedOrUntouched];
  const trunk = createTrunk({ id: `trunk-${shelfName.toLowerCase()}`, topic: `${shelfName} Bundled Rules`, branches: [] });

  for (const [topic, topicCards] of byTopic.entries()) {
    if (topicCards.length < 2) {
      compactRepresentations.push(...topicCards);
      continue;
    }
    const branchTags = normalizeBranchTags([
      topic,
      ...topicCards.flatMap((c) => (Array.isArray(c.tags) ? c.tags : [])),
    ]);
    const branchId = `br-${topic}`;
    trunk.branches.push({
      id: branchId,
      trunkId: trunk.id,
      depth: 1,
      topic,
      tags: branchTags,
      parts: [{ partIndex: 1, rules: [] }],
    });
    for (const c of topicCards) {
      addRuleToBranch(trunk, branchId, {
        id: c.id,
        text: String(c.do || c.cue || c.id).slice(0, 120),
      });
    }
  }
  if (trunk.branches.length > 0) {
    bundledTrunks.push(trunk);
  }

  const bundledBytes = estimateCardsBytes(compactRepresentations)
    + bundledTrunks.reduce((s, t) => s + Buffer.byteLength(JSON.stringify(t), 'utf8'), 0);
  afterBytes = bundledBytes;
  afterOccupancy = Math.round((afterBytes / effectiveBudget) * 10000) / 10000;

  if (afterOccupancy < threshold) {
    return {
      ok: true,
      shelfName,
      triggered: true,
      stepReached: 2,
      beforeBytes,
      afterBytes,
      beforeOccupancy,
      afterOccupancy,
      kept: remaining,
      archived,
      movedDown,
      promoteCandidates,
      bundledTrunks,
      ownerAlert: null,
      deletedCount: 0,
    };
  }

  // Step 3: Owner Alert (still >= 80% after Sort/Move and Trunk->Branch; ZERO silent deletions)
  return {
    ok: true,
    shelfName,
    triggered: true,
    stepReached: 3,
    beforeBytes,
    afterBytes,
    beforeOccupancy,
    afterOccupancy,
    kept: remaining,
    archived,
    movedDown,
    promoteCandidates,
    bundledTrunks,
    ownerAlert: {
      shelfName,
      occupancy: afterOccupancy,
      budgetBytes: effectiveBudget,
      options: [
        { key: 'A', label: 'Archive oldest unused cards to L4 cold archive' },
        { key: 'B', label: 'Raise shelf budget ceiling' },
        { key: 'C', label: 'Keep as-is for now' },
      ],
    },
    deletedCount: 0,
  };
}

// ---------------------------------------------------------------------------
// 4. Conflict Ladder Resolver: Tier-0 > Live Chat > Project (L0-L4) > Global (L5)
// ---------------------------------------------------------------------------

function classifyConflictTier(entry) {
  const card = entry && entry.card ? entry.card : entry;
  if (!card || typeof card !== 'object') {
    return { ...CONFLICT_TIERS.PROJECT, layer: 'L3' };
  }
  if (card.advisory === true || String(card.status || '').trim().toUpperCase() === 'PACK-HINT') {
    return { ...CONFLICT_TIERS.PACK_HINT, layer: 'PACK-HINT' };
  }
  const layer = String(card._layer || '').toUpperCase();
  const tierField = String(card.tier || '').toLowerCase();
  const sourceField = String(card.source || '').toLowerCase();
  const cls = String(card.class || '').toLowerCase();
  const tags = Array.isArray(card.tags) ? card.tags.map((t) => String(t || '').toLowerCase()) : [];

  if (
    card.tier === 0
    || tierField === 'tier-0'
    || card.security === true
    || layer === 'L5-SAFETY'
    || layer === 'TIER-0'
    || IMMUTABLE_CORE_CLASSES.has(cls)
    || tags.includes('tier-0')
  ) {
    return { ...CONFLICT_TIERS.TIER_0, layer: layer || 'TIER-0' };
  }

  if (layer === 'LIVE' || layer === 'LIVE-CHAT' || sourceField === 'live-chat' || tierField === 'live-chat') {
    return { ...CONFLICT_TIERS.LIVE_CHAT, layer: 'LIVE' };
  }

  if (
    layer === 'L5'
    || layer === 'L5-CORE'
    || layer === 'L5-ACTIVE'
    || layer === 'G-ACTIVE'
    || layer === 'G-ARCHIVE'
    || String(card.scope || '').toLowerCase() === 'global'
  ) {
    return { ...CONFLICT_TIERS.GLOBAL, layer: layer || 'L5' };
  }

  return { ...CONFLICT_TIERS.PROJECT, layer: layer || 'L3' };
}

function defaultConflictTopicKey(entry) {
  const card = entry && entry.card ? entry.card : entry;
  if (!card || typeof card !== 'object') return 'unknown';
  if (card.conflictKey) return String(card.conflictKey).trim().toLowerCase();
  if (card.topic) return String(card.topic).trim().toLowerCase();
  const cls = String(card.class || '').trim().toLowerCase();
  if (cls && !cls.startsWith('mk-record:') && !cls.startsWith('owner-pref:')) return cls;
  if (Array.isArray(card.tags) && card.tags.length > 0) {
    return String(card.tags[0]).trim().toLowerCase();
  }
  return String(card.id || 'unknown').trim().toLowerCase();
}

export function resolveConflictLadder(entries, { topicKeyFn = defaultConflictTopicKey } = {}) {
  const list = Array.isArray(entries) ? entries : [];
  const groups = new Map();

  for (const item of list) {
    const key = String(topicKeyFn(item) || 'unknown');
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push({ item, meta: classifyConflictTier(item) });
  }

  const winners = [];
  const overridden = [];
  const telemetryTags = [];

  for (const [topicKey, group] of groups.entries()) {
    group.sort((a, b) => b.meta.rank - a.meta.rank);
    const best = group[0];
    winners.push(best.item);
    for (let i = 1; i < group.length; i += 1) {
      const loser = group[i];
      if (best.meta.rank > loser.meta.rank) {
        const tag = `[override: ${best.meta.layer} > ${loser.meta.layer} on ${topicKey}]`;
        telemetryTags.push(tag);
        overridden.push({
          topicKey,
          winner: best.item,
          winnerTier: best.meta.tier,
          loser: loser.item,
          loserTier: loser.meta.tier,
          telemetryTag: tag,
        });
      } else {
        winners.push(loser.item);
      }
    }
  }

  return { winners, overridden, telemetryTags };
}

// ---------------------------------------------------------------------------
// 5. Persisted Trunk -> Branch Store (.git/kit-memory/trunks.json)
// ---------------------------------------------------------------------------

function hasSymlinkInPath(targetPath) {
  let cur = path.resolve(String(targetPath));
  while (true) {
    try {
      if (fs.existsSync(cur) && fs.lstatSync(cur).isSymbolicLink()) return true;
    } catch {
      return false;
    }
    const parent = path.dirname(cur);
    if (parent === cur) break;
    cur = parent;
  }
  return false;
}

function sleepSyncMs(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

function resolveTrunksStorePath(mkRoot) {
  if (!mkRoot || typeof mkRoot !== 'string') {
    throw new Error('INVALID_MK_ROOT: mkRoot path string is required');
  }
  return path.join(path.resolve(mkRoot), '.git', 'kit-memory', TRUNKS_STORE_FILENAME);
}

export function countTrunksAndBranches(trunks) {
  const list = Array.isArray(trunks) ? trunks : [];
  let branchCount = 0;
  let ruleCount = 0;
  for (const t of list) {
    const branches = Array.isArray(t && t.branches) ? t.branches : [];
    branchCount += branches.length;
    for (const b of branches) {
      if (Array.isArray(b && b.parts)) {
        for (const p of b.parts) {
          ruleCount += Array.isArray(p && p.rules) ? p.rules.length : 0;
        }
      } else if (Array.isArray(b && b.rules)) {
        ruleCount += b.rules.length;
      }
    }
  }
  return { trunkCount: list.length, branchCount, ruleCount };
}

export function loadTrunksStore(mkRoot) {
  const filePath = resolveTrunksStorePath(mkRoot);
  if (hasSymlinkInPath(filePath)) {
    return {
      ok: false,
      exists: false,
      filePath,
      schema: TRUNKS_STORE_SCHEMA,
      updatedAt: null,
      trunks: [],
      standaloneCardIds: [],
      trunkCount: 0,
      branchCount: 0,
      ruleCount: 0,
      error: `SYMLINK_GUARD: trunks store traverses symlink: ${filePath}`,
    };
  }
  if (!fs.existsSync(filePath)) {
    return {
      ok: true,
      exists: false,
      filePath,
      schema: TRUNKS_STORE_SCHEMA,
      updatedAt: null,
      trunks: [],
      standaloneCardIds: [],
      trunkCount: 0,
      branchCount: 0,
      ruleCount: 0,
    };
  }
  try {
    const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8'));
    const trunks = Array.isArray(parsed)
      ? parsed
      : (Array.isArray(parsed && parsed.trunks) ? parsed.trunks : []);
    const standaloneCardIds = Array.isArray(parsed && parsed.standaloneCardIds)
      ? parsed.standaloneCardIds.map((id) => String(id))
      : [];
    const counts = countTrunksAndBranches(trunks);
    return {
      ok: true,
      exists: true,
      filePath,
      schema: (parsed && typeof parsed.schema === 'string') ? parsed.schema : TRUNKS_STORE_SCHEMA,
      updatedAt: (parsed && parsed.updatedAt) || null,
      trunks,
      standaloneCardIds,
      ...counts,
      meta: (parsed && parsed.meta && typeof parsed.meta === 'object') ? parsed.meta : null,
    };
  } catch (err) {
    return {
      ok: false,
      exists: true,
      filePath,
      schema: TRUNKS_STORE_SCHEMA,
      updatedAt: null,
      trunks: [],
      standaloneCardIds: [],
      trunkCount: 0,
      branchCount: 0,
      ruleCount: 0,
      error: `TRUNKS_STORE_PARSE_ERROR: ${String(err && err.message ? err.message : err)}`,
    };
  }
}

export function saveTrunksStore(mkRoot, trunksOrStore, { standaloneCardIds = null, meta = null, nowIso = new Date().toISOString() } = {}) {
  const filePath = resolveTrunksStorePath(mkRoot);
  if (hasSymlinkInPath(filePath)) {
    throw new Error(`SYMLINK_GUARD: trunks store traverses symlink: ${filePath}`);
  }
  const isStoreObj = trunksOrStore && typeof trunksOrStore === 'object' && !Array.isArray(trunksOrStore);
  const trunks = isStoreObj
    ? (Array.isArray(trunksOrStore.trunks) ? trunksOrStore.trunks : [])
    : (Array.isArray(trunksOrStore) ? trunksOrStore : []);
  const resolvedStandalone = Array.isArray(standaloneCardIds)
    ? standaloneCardIds.map((id) => String(id))
    : (isStoreObj && Array.isArray(trunksOrStore.standaloneCardIds)
      ? trunksOrStore.standaloneCardIds.map((id) => String(id))
      : []);
  const resolvedMeta = meta !== null
    ? meta
    : (isStoreObj && trunksOrStore.meta ? trunksOrStore.meta : null);
  const counts = countTrunksAndBranches(trunks);
  const payload = {
    schema: TRUNKS_STORE_SCHEMA,
    updatedAt: nowIso,
    trunkCount: counts.trunkCount,
    branchCount: counts.branchCount,
    ruleCount: counts.ruleCount,
    standaloneCount: resolvedStandalone.length,
    trunks,
    standaloneCardIds: resolvedStandalone,
    ...(resolvedMeta ? { meta: resolvedMeta } : {}),
  };

  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true });
  const tmp = `${filePath}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
  const text = `${JSON.stringify(payload, null, 2)}\n`;
  try {
    fs.writeFileSync(tmp, text, { flag: 'wx', encoding: 'utf8' });
    for (let i = 0; ; i += 1) {
      try {
        fs.renameSync(tmp, filePath);
        break;
      } catch (err) {
        if (i >= 10 || !['EPERM', 'EACCES', 'EBUSY'].includes(err && err.code)) {
          throw err;
        }
        sleepSyncMs(15 * (i + 1));
      }
    }
  } catch (err) {
    try { fs.rmSync(tmp, { force: true }); } catch {}
    throw err;
  }

  return {
    ok: true,
    filePath,
    schema: TRUNKS_STORE_SCHEMA,
    updatedAt: nowIso,
    trunkCount: counts.trunkCount,
    branchCount: counts.branchCount,
    ruleCount: counts.ruleCount,
    standaloneCount: resolvedStandalone.length,
  };
}

// ---------------------------------------------------------------------------
// 6. Read-Only L1 Graduation Overflow Assessor (ZERO L1 mutations ever)
// ---------------------------------------------------------------------------

function tokenJaccard(tokensA, tokensB) {
  if (!tokensA.size || !tokensB.size) return 0;
  let inter = 0;
  for (const t of tokensA) {
    if (tokensB.has(t)) inter += 1;
  }
  const union = tokensA.size + tokensB.size - inter;
  return union > 0 ? inter / union : 0;
}

function l1FamilyKey(card) {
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

export function assessL1Overflow({
  l1Cards = [],
  l3Cards = [],
  l5Cards = [],
  l1Bytes = null,
  l1CapBytes = L1_CAP_BYTES,
  thresholdPct = L1_OVERFLOW_THRESHOLD_PCT,
} = {}) {
  const cards = (Array.isArray(l1Cards) ? l1Cards : []).filter((c) => c && typeof c === 'object');
  const l3List = (Array.isArray(l3Cards) ? l3Cards : []).filter((c) => c && typeof c === 'object');
  const l5List = (Array.isArray(l5Cards) ? l5Cards : []).filter((c) => c && typeof c === 'object');

  const capBytes = Math.max(1, Number(l1CapBytes) || L1_CAP_BYTES);
  const measuredBytes = (l1Bytes !== null && l1Bytes !== undefined && Number.isFinite(Number(l1Bytes)))
    ? Math.max(0, Number(l1Bytes))
    : cards.reduce((sum, c) => sum + Buffer.byteLength(`${JSON.stringify(c)}\n`, 'utf8'), 0);
  const l1Pct = Math.min(100, Math.round((measuredBytes / capBytes) * 1000) / 10);
  const thresh = Math.max(1, Number(thresholdPct) || L1_OVERFLOW_THRESHOLD_PCT);
  const overThreshold = l1Pct >= thresh;

  const counts = {
    'keep-in-L1': 0,
    'retire-candidate': 0,
    'move-to-L3': 0,
    'fold-to-trunk-branch': 0,
  };

  if (!overThreshold) {
    return {
      readOnly: true,
      l1Mutated: false,
      l1Pct,
      l1Bytes: measuredBytes,
      l1CapBytes: capBytes,
      thresholdPct: thresh,
      overThreshold: false,
      ownerReviewRequired: false,
      totalCards: cards.length,
      actionableCount: 0,
      counts,
      topCandidateIds: [],
      recommendations: [],
    };
  }

  // Pre-index L5 & L3 cards read-only for duplicate / overlap checks
  const l5Ids = new Set(l5List.map((c) => String(c.id || '').trim().toLowerCase()).filter(Boolean));
  const l5Classes = new Set(l5List.map((c) => String(c.class || c.conflictKey || '').trim().toLowerCase()).filter(Boolean));
  const l5TokenSets = l5List.map((c) => ({
    id: String(c.id || ''),
    tokens: new Set(tokenizeRecall(`${c.cue || ''} ${c.do || ''} ${c.note || ''}`)),
  }));
  const l3Ids = new Set(l3List.map((c) => String(c.id || '').trim().toLowerCase()).filter(Boolean));

  // Pre-count non-security/non-trap family groups for fold-to-trunk-branch detection
  const familyGroups = new Map();
  const tagCounts = new Map();
  const isCoreLock = (c) => Boolean(
    c.security === true
    || c.tier === 0
    || String(c.kind || '').toLowerCase() === 'trap'
    || /^CANNOT DO\b/i.test(String(c.cue || '').trim()),
  );

  for (const c of cards) {
    if (isCoreLock(c)) continue;
    const fk = l1FamilyKey(c);
    if (fk) {
      if (!familyGroups.has(fk)) familyGroups.set(fk, []);
      familyGroups.get(fk).push(String(c.id || ''));
    }
    for (const t of (Array.isArray(c.tags) ? c.tags : [])) {
      const tk = String(t || '').trim().toLowerCase();
      if (!tk || tk.startsWith('c3:')) continue;
      tagCounts.set(tk, (tagCounts.get(tk) || 0) + 1);
    }
  }

  const recommendations = [];
  const topCandidateIds = [];

  for (const c of cards) {
    const id = String(c.id || 'l1-card');
    const idLow = id.toLowerCase();
    const clsLow = String(c.class || c.conflictKey || '').trim().toLowerCase();
    const cardBytes = Buffer.byteLength(`${JSON.stringify(c)}\n`, 'utf8');
    const cardTokens = new Set(tokenizeRecall(`${c.cue || ''} ${c.do || ''} ${c.note || ''}`));
    const coreLock = isCoreLock(c);

    // 1. retire-candidate: superseded, stale, deleted file, or duplicate of L5
    let dupL5Id = null;
    if (l5Ids.has(idLow)) {
      dupL5Id = id;
    } else if (clsLow && l5Classes.has(clsLow)) {
      dupL5Id = clsLow;
    } else {
      for (const l5 of l5TokenSets) {
        if (tokenJaccard(cardTokens, l5.tokens) >= 0.65) {
          dupL5Id = l5.id || 'L5';
          break;
        }
      }
    }

    let recommendation = 'keep-in-L1';
    let reason = 'Core non-negotiable security trap or hard lock';
    let groupKey = null;

    if (String(c.status || '').toLowerCase() === 'superseded' || Boolean(c.supersededBy)) {
      recommendation = 'retire-candidate';
      reason = c.supersededBy ? `Superseded by ${c.supersededBy}` : 'Marked superseded';
    } else if (c.stale === true || c.fileExists === false) {
      recommendation = 'retire-candidate';
      reason = c.fileExists === false ? 'Referenced file no longer exists' : 'Marked stale';
    } else if (dupL5Id && !coreLock) {
      recommendation = 'retire-candidate';
      reason = `Duplicates global L5 rule (${dupL5Id})`;
    } else if (coreLock) {
      recommendation = 'keep-in-L1';
      reason = c.security === true
        ? 'Security-pinned non-negotiable invariant'
        : 'Core non-negotiable trap/lock';
    } else {
      // Non-core L1 card: check fold-to-trunk-branch vs move-to-L3
      const fk = l1FamilyKey(c);
      const fkMembers = fk ? (familyGroups.get(fk) || []) : [];
      const sharedTags = (Array.isArray(c.tags) ? c.tags : [])
        .map((t) => String(t || '').trim().toLowerCase())
        .filter((tk) => tk && !tk.startsWith('c3:') && (tagCounts.get(tk) || 0) >= 2);

      if (fkMembers.length >= 2) {
        recommendation = 'fold-to-trunk-branch';
        groupKey = fk;
        reason = `Consolidate ${fkMembers.length} related L1 rules (${fk}) into one trunk/branch`;
      } else if (sharedTags.length >= 1) {
        recommendation = 'fold-to-trunk-branch';
        groupKey = `tag:${sharedTags[0]}`;
        reason = `Related L1 rules sharing tag "${sharedTags[0]}" can fold into one trunk/branch`;
      } else {
        const hasProjectFiles = Array.isArray(c.files) && c.files.length > 0;
        const hasRepoRef = REPO_LEAK_RE.test(`${c.cue || ''} ${c.note || ''}`);
        const dupL3 = l3Ids.has(idLow);
        recommendation = 'move-to-L3';
        if (dupL3) {
          reason = 'Already present in L3 curated shelf; move out of L1';
        } else if (hasProjectFiles || hasRepoRef) {
          reason = 'Project-specific non-security rule; fits L3 curated shelf';
        } else {
          reason = 'Non-security preference/rule; fits L3 curated shelf';
        }
      }
    }

    counts[recommendation] += 1;
    if (recommendation !== 'keep-in-L1' && topCandidateIds.length < 10) {
      topCandidateIds.push(id);
    }
    recommendations.push({
      id,
      kind: String(c.kind || 'rule'),
      bytes: cardBytes,
      recommendation,
      reason,
      groupKey,
    });
  }

  const actionableCount = counts['retire-candidate'] + counts['move-to-L3'] + counts['fold-to-trunk-branch'];

  return {
    readOnly: true,
    l1Mutated: false,
    l1Pct,
    l1Bytes: measuredBytes,
    l1CapBytes: capBytes,
    thresholdPct: thresh,
    overThreshold: true,
    ownerReviewRequired: true,
    totalCards: cards.length,
    actionableCount,
    counts,
    topCandidateIds,
    recommendations,
  };
}
