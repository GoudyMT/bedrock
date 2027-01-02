#!/usr/bin/env node
// Memory 2.0 Safe Zero-Loss 3-Batch Migrator (Reversible, Idempotent, 0 Silent Deletes).
// Pure Node ESM, 0 external deps, pure ASCII, 100% OS-portable.
//
// Usage:
//   node user/kit-tools/memory-migrate.mjs [--dry-run] [--root <dir>]
//   node user/kit-tools/memory-migrate.mjs --apply [--root <dir>]
//   node user/kit-tools/memory-migrate.mjs --rollback <snapshotPath> [--root <dir>]
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { hasSymlinkAncestor } from './contracts.mjs';
import {
  TRUNK_MAX_BRANCHES,
  BRANCH_MAX_RULES,
  BRANCH_MAX_PARTS,
  BRANCH_MIN_TAGS,
  BRANCH_MAX_TAGS,
  L4_ARCHIVE_FILENAME,
  L5_NOMINEES_FILENAME,
  createTrunk,
  addRuleToBranch,
  normalizeBranchTags,
  saveTrunksStore,
  countTrunksAndBranches,
} from './memory-v2.mjs';
import { borderScrubL5Card } from './memory-l5.mjs';

const __filename = fileURLToPath(import.meta.url);

export const MIGRATION_SCHEMA = 'mk-migration-v2-receipt-v1';
export const MIGRATION_RECEIPT_FILENAME = 'migration-v2-receipt.json';
export const L5_NOMINEES_SCHEMA = 'mk-l5-nominees-v1';
export const PRE_MIGRATION_SNAPSHOT_PREFIX = 'pre-migration-v2-';

export const TOPIC_TRUNK_DEFS = Object.freeze([
  {
    id: 'decision-card-and-visuals',
    topic: 'Decision Cards, Wireframes & Visuals',
    branches: [
      { id: 'br-decision-cards', topic: 'Decision Cards & Readouts', tags: ['decision-card', 'readout', 'bg-tabs', 'v4', 'plain-words', 'one-at-a-time'] },
      { id: 'br-wireframes-and-diffs', topic: 'Wireframes, Pixel Diffs & Captions', tags: ['wireframe', 'pixel-diff', 'before-after', 'captions', 'svg', 'visual-craft'] },
      { id: 'br-ring-workbench', topic: 'Ring Workbench & 3D Stack', tags: ['ring-workbench', '3d-style', 'cellular', 'marble', 'cockpit', 'r0-r5'] },
      { id: 'br-dashboard-ux', topic: 'Build Dashboard UX & Layout', tags: ['dashboard', 'walkthrough', 'autoopen', 'tooltips', 'live-data', 'drawer'] },
    ],
  },
  {
    id: 'memory-and-recall',
    topic: 'Memory 2.0, Recall & Context Hygiene',
    branches: [
      { id: 'br-memory-architecture', topic: 'Memory 2.0 Trunk, Gap & Curator Design', tags: ['memory-2.0', 'trunk', 'branch', 'proactive', 'warm-standby', 'feedback'] },
      { id: 'br-memory-hygiene', topic: 'Memory Tags, Write Gate & Recording', tags: ['mem-tags', 'memory', 'capture', 'write-gate', 'hub-only', 'chat-visibility'] },
      { id: 'br-context-rotation', topic: 'Context Rotation & Fresh Context', tags: ['rotation', 'rotate', 'fresh-context', 'same-thread', 'zero-compact', 'context-hygiene'] },
    ],
  },
  {
    id: 'ci-testing-and-sims',
    topic: 'CI, Testing, Fast Sims & Capacity',
    branches: [
      { id: 'br-fast-sims-and-parity', topic: 'Fast Sims, Parity & Throughput', tags: ['slow-sims', 'fast-sim', 'sim-runner', 'sim-speed', 'parity', 'worker-threads'] },
      { id: 'br-ci-capacity-and-gates', topic: 'CI Capacity, Headroom & Pre-Push Gates', tags: ['ci', 'capacity', 'headroom', 'runway', 'ci-fix', 'security'] },
      { id: 'br-test-and-recall-traps', topic: 'Test Hygiene & Recall Arm Guards', tags: ['test-hygiene', 'recall-arms', 'trap', 'state-gate', 'pretooluse', 'tamper'] },
    ],
  },
  {
    id: 'audit-and-verification',
    topic: 'Audits, 5-Whys & Verification Gates',
    branches: [
      { id: 'br-audit-and-r2-patch', topic: 'R1 Blind Audit, R2 Patch-Only & Pattern-Break', tags: ['audit', 'r1', 'r2', 'patch-only', 'pattern-break', 'review-loop'] },
      { id: 'br-5whys-and-root-cause', topic: '5-Whys & Permanent Root Fixes', tags: ['5-whys', 'root-cause', 'band-aid', 'investigator', 'permanent-fix', 'sop'] },
      { id: 'br-live-proof-and-ablation', topic: 'Live Proof, Ablation & Measured Numbers', tags: ['operating-live', 'live-proof', 'ablation', 'measured', 'honesty', 'signoff'] },
    ],
  },
  {
    id: 'models-and-orchestration',
    topic: 'Models, Workers & Hub Orchestration',
    branches: [
      { id: 'br-models-and-neutrality', topic: 'Model Ladder & Vendor Neutrality', tags: ['model-ladder', 'vendor-neutral', 'gemini-models', 'adapters', 'local-models', 'codex'] },
      { id: 'br-hub-and-delegation', topic: 'Hub Boundaries, Delegation & Spawning', tags: ['hub', 'delegation', 'subagents', 'spawn', 'deconflict', 'gate5'] },
      { id: 'br-thread-and-closeout', topic: 'Thread Hygiene, Closeout & Autonomy', tags: ['closeout', 'threads', 'settle', 'autonomy', 'human-loop', 'context'] },
    ],
  },
  {
    id: 'roadmap-and-governance',
    topic: 'Roadmap, Releases & Owner Governance',
    branches: [
      { id: 'br-roadmap-and-builds', topic: 'CRIT-First Roadmap & Active Builds', tags: ['roadmap', 'crit', 'v273', 'v274', 'v275', 'build-order'] },
      { id: 'br-semver-and-graduation', topic: 'Semver, Pre-Tag & Shadow Graduation', tags: ['semver', 'pre-tag-check', 'shadow-progression', 'bedrock', 'proving-grounds', 'graduation'] },
      { id: 'br-owner-communication', topic: 'Owner Style, Choices & Pending Decisions', tags: ['owner-pref', 'choices', 'scannable', 'pending-decisions', 'backlog', 'blueprint-first'] },
    ],
  },
]);

// Standing active locks that must never be archived during migration
const ACTIVE_STANDING_LOCK_IDS = new Set([
  'mk-lock-wireframe-interactive-pixel-diff',
  'mk-lock-rotate-memory-seal-option-c',
  'mk-lock-live-dashboard-autoopen-opt-a',
  'mk-lock-ring-3d-style-cellular',
  'mk-lock-ring-3d-multistate-option-a',
  'mk-lock-ring-r1-2tab',
  'mk-lock-ring-workbench-live-data-opt-a',
  'mk-lock-ring-r0-visual-complete',
  'mk-lock-visual-marble-dual-theme',
  'mk-lock-visual-r1-6rings',
  'mk-lock-visual-onion-6ring',
  'mk-lock-visual-r0-cockpit',
  'mk-lock-visual-r0-overlay',
  'mk-lock-ring-stack-r0-r5-dual-r2',
]);

// One-off traps, ops, and platform notes intentionally kept as standalone L3 cards
const STANDALONE_CARD_IDS = new Set([
  'mk-troubleshoot-generic-note',
  'mk-troubleshoot-failed-win-path',
  'mk-trap-ps51-node-eval-quotes',
  'mk-trap-c10-origin-main-pin-drift',
  'mk-ops-ring-workbench-server-ensure',
  'mk-queue-sim-patch-manifest-gate',
  'mk-gate-v273-nc-live-dashboard-walkthrough',
  'mk-intent-visual-traceable-stack',
  'mk-intent-onion-layers-l0-l7',
  'mk-intent-onion-macro-to-micro',
  'mk-rec-1798733468003',
]);

// Repo-specific terms that disqualify a card from being an L5 global nominee
const L5_REPO_SPECIFIC_RE = /\b(?:v2\.\d|v27\d|v26\d|ring[\s-]?workbench|blueprint-server|4182|method-kit|working-methodology|bedrock|mk-cap|mk-memory|hub-gate|gate-lib|recall-arms|sim-runner|shadow-registry|intake[\s#-]*\d+|ps51|k150|k198|r0\b|r1\b|r2\b|r3\b|r4\b|r5\b|tab\s*7|t3_thread_send|checkheadcigreen|pretooluse|state-gate|mkrepo|wsl2)\b/i;

function sha256Text(text) {
  return crypto.createHash('sha256').update(String(text || ''), 'utf8').digest('hex');
}

function sleepSyncMs(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

function writeFileAtomic(filePath, text) {
  const abs = path.resolve(String(filePath));
  if (hasSymlinkAncestor(abs)) {
    throw new Error(`SYMLINK_GUARD: refuses write through symlink: ${abs}`);
  }
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  const tmp = `${abs}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
  try {
    fs.writeFileSync(tmp, text, { flag: 'wx', encoding: 'utf8' });
    for (let i = 0; ; i += 1) {
      try {
        fs.renameSync(tmp, abs);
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
}

function readJsonlEntries(filePath) {
  if (!filePath || !fs.existsSync(filePath)) {
    return { exists: false, raw: '', entries: [] };
  }
  if (hasSymlinkAncestor(filePath)) {
    throw new Error(`SYMLINK_GUARD: refuses read through symlink: ${filePath}`);
  }
  const raw = fs.readFileSync(filePath, 'utf8');
  const entries = [];
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    const card = JSON.parse(trimmed);
    entries.push({ rawLine: trimmed, card });
  }
  return { exists: true, raw, entries };
}

export function resolveMigrationPaths(mkRoot = process.cwd()) {
  const root = path.resolve(String(mkRoot || process.cwd()));
  const kitMemDir = path.join(root, '.git', 'kit-memory');
  return {
    root,
    l1Path: path.join(root, 'memory', 'l1-core.jsonl'),
    seedPath: path.join(root, 'memory', 'cards.jsonl'),
    curatedPath: path.join(kitMemDir, 'curated-cards.jsonl'),
    l4ArchivePath: path.join(kitMemDir, L4_ARCHIVE_FILENAME),
    trunksPath: path.join(kitMemDir, 'trunks.json'),
    l5NomineesPath: path.join(kitMemDir, L5_NOMINEES_FILENAME),
    receiptPath: path.join(kitMemDir, MIGRATION_RECEIPT_FILENAME),
    snapshotsDir: path.join(kitMemDir, 'dream-snapshots'),
  };
}

// ---------------------------------------------------------------------------
// Retired / Historical -> L4 Classifier
// ---------------------------------------------------------------------------

export function collectSupersededIds(curatedCards) {
  const supTargets = new Set();
  const idSet = new Set();
  for (const c of (Array.isArray(curatedCards) ? curatedCards : [])) {
    if (c && c.id) idSet.add(String(c.id));
  }
  for (const c of (Array.isArray(curatedCards) ? curatedCards : [])) {
    if (!c || typeof c !== 'object') continue;
    const tags = Array.isArray(c.tags) ? c.tags : [];
    for (const t of tags) {
      const s = String(t || '');
      if (s.startsWith('sup:')) {
        const targetId = s.slice(4).trim();
        if (targetId && idSet.has(targetId)) supTargets.add(targetId);
      }
    }
  }
  // Base cards superseded by an explicit -v2 card in the same corpus
  for (const id of idSet) {
    if (id.endsWith('-v2') && idSet.has(id.slice(0, -3))) {
      supTargets.add(id.slice(0, -3));
    }
  }
  // Earlier schematic iterations superseded by newer versions
  if (idSet.has('mk-pref-bedrock-lifecycle-v6')) {
    if (idSet.has('mk-pref-bedrock-lifecycle-schematic')) supTargets.add('mk-pref-bedrock-lifecycle-schematic');
    if (idSet.has('mk-pref-bedrock-lifecycle-v5')) supTargets.add('mk-pref-bedrock-lifecycle-v5');
  }
  if (idSet.has('mk-pref-before-after-process-flow-v2') && idSet.has('mk-pref-before-after-story-visual')) {
    supTargets.add('mk-pref-before-after-story-visual');
  }
  return supTargets;
}

export function classifyArchiveReason(card, supersededIds, { nowIso = new Date().toISOString() } = {}) {
  if (!card || typeof card !== 'object') return null;
  const id = String(card.id || '');
  const status = String(card.status || '').trim().toLowerCase();

  // Never archive Tier-0 / security-pinned cards
  if (card.security === true || card.tier === 0) return null;

  // Already archived in a previous run (idempotency)
  if (status === 'archived' || card.archivedTo === 'L4') {
    return card.archivedReason || 'previously-archived';
  }
  if (status === 'retired' || status === 'superseded') {
    return `status-${status}`;
  }

  // 1. All mk-cap-EVT-* capture events -> L4
  if (id.startsWith('mk-cap-EVT-')) {
    return 'capture-event';
  }

  // 2. Explicitly superseded locks/rules -> L4
  if (supersededIds && supersededIds.has(id)) {
    return 'superseded-lock';
  }

  // 3. Expired valid_to -> L4
  if (card.valid_to) {
    const vt = Date.parse(String(card.valid_to));
    const now = Date.parse(String(nowIso));
    if (Number.isFinite(vt) && Number.isFinite(now) && vt <= now) {
      return 'expired-valid-to';
    }
  }

  // 4. Shipped-build & historical intake/wireframe-iteration locks -> L4
  if (ACTIVE_STANDING_LOCK_IDS.has(id)) return null;
  if (/v273|v2\.7\.3|v274|v2\.7\.4|v275|v2\.7\.5/i.test(id)) return null;
  if (/^mk-lock-explore-/i.test(id)) return null;

  if (/^mk-(lock|locked|intake|grad|owner-feedback)-/i.test(id)) {
    return 'shipped-build-lock';
  }

  return null;
}

// ---------------------------------------------------------------------------
// Active L3 -> 6 Topic Trunks + Branches + Standalone Classifier
// ---------------------------------------------------------------------------

export function classifyCardTrunkAndBranch(card) {
  const id = String((card && card.id) || '');
  if (STANDALONE_CARD_IDS.has(id)) {
    return { standalone: true, trunkId: null, branchId: null };
  }

  const tags = Array.isArray(card && card.tags) ? card.tags.map((t) => String(t).toLowerCase()) : [];
  const hay = `${id} ${tags.join(' ')} ${String((card && card.cue) || '')} ${String((card && card.note) || '')}`.toLowerCase();

  // 1. Decision Cards, Wireframes & Visuals
  if (
    /\b(?:decision-card|bg-tabs|bg-bracket|one-item-card|readout-plain-block)\b/.test(hay)
    || id.includes('decision-card')
    || id.includes('bg-tabs')
    || id.includes('readout-plain')
    || id === 'mk-pref-visual-stay-visible-owner-ok'
  ) {
    return { standalone: false, trunkId: 'decision-card-and-visuals', branchId: 'br-decision-cards' };
  }
  if (
    /\b(?:ring-workbench|ring-3d|ring-r0|ring-r1|ring-stack|3d-stack|marble|onion-6ring|r0-cockpit|r0-overlay|r1-6rings)\b/.test(hay)
    || id.includes('ring-')
    || id.includes('visual-r0')
    || id.includes('visual-r1')
    || id.includes('visual-onion')
    || id.includes('visual-marble')
  ) {
    return { standalone: false, trunkId: 'decision-card-and-visuals', branchId: 'br-ring-workbench' };
  }
  if (
    /\b(?:dashboard|walkthrough|autoopen|tooltips)\b/.test(hay)
    || id.includes('dashboard')
    || id.includes('tooltips')
  ) {
    return { standalone: false, trunkId: 'decision-card-and-visuals', branchId: 'br-dashboard-ux' };
  }
  if (
    /\b(?:wireframe|pixel-diff|before-after|visual-captions|svg|outsider-jargon|uiux|visual-craft|flowchart|bedrock-lifecycle|iterative-visual)\b/.test(hay)
    || id.includes('wireframe')
    || id.includes('visual')
    || id.includes('flowchart')
    || id.includes('before-after')
    || id.includes('bedrock-lifecycle')
    || id === 'mk-rec-1798733037247'
    || id === 'mk-rec-1798734661826'
  ) {
    return { standalone: false, trunkId: 'decision-card-and-visuals', branchId: 'br-wireframes-and-diffs' };
  }

  // 2. Memory 2.0, Recall & Context Hygiene
  if (
    /\b(?:rotate|rotation|fresh-context|zero-compact|same-thread)\b/.test(hay)
    || id.includes('rotate')
    || id.includes('rotation')
  ) {
    return { standalone: false, trunkId: 'memory-and-recall', branchId: 'br-context-rotation' };
  }
  if (
    /\b(?:trunk|proactive-wakeup|situational-feedback|agent-learning|warm-standby)\b/.test(hay)
    || id.startsWith('mk-design-')
    || id === 'mk-rec-1798734790915'
  ) {
    return { standalone: false, trunkId: 'memory-and-recall', branchId: 'br-memory-architecture' };
  }
  if (
    /\b(?:mem-tags|mem-hit|memory-write|update-memory)\b/.test(hay)
    || id.includes('mem-')
    || id.includes('memory')
  ) {
    return { standalone: false, trunkId: 'memory-and-recall', branchId: 'br-memory-hygiene' };
  }

  // 3. CI, Testing, Fast Sims & Capacity
  if (
    /\b(?:recall-arms|test-hygiene|state-gate|pretooluse|test-tamper|triple-regression)\b/.test(hay)
    || id.includes('recall-arms')
    || id.includes('test-hygiene')
    || id.includes('state-gate')
    || id.includes('test-tamper')
    || id.includes('triple-regression')
  ) {
    return { standalone: false, trunkId: 'ci-testing-and-sims', branchId: 'br-test-and-recall-traps' };
  }
  if (
    /\b(?:fast-sim|sim-runner|sim-speed|slow-sims|worker-threads)\b/.test(hay)
    || id.includes('sim-')
  ) {
    return { standalone: false, trunkId: 'ci-testing-and-sims', branchId: 'br-fast-sims-and-parity' };
  }
  if (
    /\b(?:ci-fix|capacity|headroom|runway|transitive-security|springboard-gates)\b/.test(hay)
    || id.includes('capacity')
    || id.includes('headroom')
    || id.includes('ci-fix')
    || id.includes('transitive-security')
    || id.includes('springboard')
  ) {
    return { standalone: false, trunkId: 'ci-testing-and-sims', branchId: 'br-ci-capacity-and-gates' };
  }

  // 4. Audits, 5-Whys & Verification Gates
  if (
    /\b(?:5-whys|5whys|band-aid|permanent-root-fix)\b/.test(hay)
    || id.includes('5whys')
    || id.includes('root-fix')
  ) {
    return { standalone: false, trunkId: 'audit-and-verification', branchId: 'br-5whys-and-root-cause' };
  }
  if (
    /\b(?:r2-patch|pattern-break|targeted-patch|review-loop)\b/.test(hay)
    || id.includes('r2-')
    || id.includes('pattern-break')
  ) {
    return { standalone: false, trunkId: 'audit-and-verification', branchId: 'br-audit-and-r2-patch' };
  }
  if (
    /\b(?:operating-live|liveproof|ablation|measured-numbers|no-early-signoff|no-silent-scope-drop|parity-ablation)\b/.test(hay)
    || id.includes('ablation')
    || id.includes('liveproof')
    || id.includes('measured')
    || id.includes('done-means')
    || id.includes('signoff')
    || id.includes('scope-drop')
  ) {
    return { standalone: false, trunkId: 'audit-and-verification', branchId: 'br-live-proof-and-ablation' };
  }

  // 5. Models, Workers & Hub Orchestration
  if (
    /\b(?:model-ladder|vendor-neutral|gemini-models)\b/.test(hay)
    || id.includes('model-ladder')
    || id.includes('vendor-neutral')
  ) {
    return { standalone: false, trunkId: 'models-and-orchestration', branchId: 'br-models-and-neutrality' };
  }
  if (
    /\b(?:settle-unused-threads|happy-medium|human-loop|divide-conquer)\b/.test(hay)
    || id.includes('threads')
    || id.includes('human-loop')
    || id.includes('divide-conquer')
  ) {
    return { standalone: false, trunkId: 'models-and-orchestration', branchId: 'br-thread-and-closeout' };
  }
  if (
    /\b(?:hub|deconflict|spawn|delegation|build-lead|gate5)\b/.test(hay)
    || id.includes('hub')
    || id.includes('deconflict')
    || id === 'mk-rec-1798734839721'
  ) {
    return { standalone: false, trunkId: 'models-and-orchestration', branchId: 'br-hub-and-delegation' };
  }

  // 6. Roadmap, Releases & Owner Governance
  if (
    /\b(?:roadmap|crit-slate|v273|v274|v275|clear-crit)\b/.test(hay)
    || id.includes('roadmap')
    || id.includes('v273')
    || id.includes('crit')
  ) {
    return { standalone: false, trunkId: 'roadmap-and-governance', branchId: 'br-roadmap-and-builds' };
  }
  if (
    /\b(?:semver|pre-tag-check|shadow-to-bedrock|proving-grounds|graduation)\b/.test(hay)
    || id.includes('semver')
    || id.includes('pre-tag')
    || id.includes('shadow-to-bedrock')
    || id.includes('proving-grounds')
  ) {
    return { standalone: false, trunkId: 'roadmap-and-governance', branchId: 'br-semver-and-graduation' };
  }

  return { standalone: false, trunkId: 'roadmap-and-governance', branchId: 'br-owner-communication' };
}

export function buildTrunksFromActiveCards(activeCards) {
  const trunkMap = new Map();
  for (const def of TOPIC_TRUNK_DEFS) {
    const trunk = createTrunk({
      id: def.id,
      topic: def.topic,
      branches: def.branches.map((b) => ({
        id: b.id,
        topic: b.topic,
        tags: normalizeBranchTags(b.tags, { maxTags: BRANCH_MAX_TAGS }),
        rules: [],
      })),
    });
    trunkMap.set(def.id, trunk);
  }

  const standaloneCardIds = [];
  const linkedCardIds = new Set();

  for (const card of (Array.isArray(activeCards) ? activeCards : [])) {
    if (!card || !card.id) continue;
    const placement = classifyCardTrunkAndBranch(card);
    if (placement.standalone || !placement.trunkId || !placement.branchId) {
      standaloneCardIds.push(card.id);
      continue;
    }
    const trunk = trunkMap.get(placement.trunkId);
    if (!trunk) {
      standaloneCardIds.push(card.id);
      continue;
    }
    // Find target branch or its latest sibling that still has room under BRANCH_MAX_PARTS * BRANCH_MAX_RULES
    let targetBranch = trunk.branches.find((b) => b.id === placement.branchId);
    const siblings = trunk.branches.filter((b) => b.siblingOf === placement.branchId);
    if (siblings.length > 0) {
      targetBranch = siblings[siblings.length - 1];
    }
    if (!targetBranch) {
      standaloneCardIds.push(card.id);
      continue;
    }
    const ruleSummary = {
      id: card.id,
      cue: String(card.cue || card.do || card.id).slice(0, 140),
      kind: String(card.kind || card.class || 'decision'),
      layer: String(card._layer || 'L3'),
    };
    addRuleToBranch(trunk, targetBranch.id, ruleSummary, {
      maxRulesPerPart: BRANCH_MAX_RULES,
      maxParts: BRANCH_MAX_PARTS,
      enforceByteCap: false,
    });
    linkedCardIds.add(card.id);
  }

  // Drop empty branches while keeping non-empty trunks
  const trunks = [];
  for (const trunk of trunkMap.values()) {
    const nonEmptyBranches = trunk.branches.filter((b) => {
      const n = (b.parts || []).reduce((s, p) => s + ((p.rules && p.rules.length) || 0), 0);
      return n > 0;
    });
    if (nonEmptyBranches.length === 0) continue;
    if (nonEmptyBranches.length > TRUNK_MAX_BRANCHES) {
      throw new Error(`TRUNK_MAX_BRANCHES_EXCEEDED: ${trunk.id} has ${nonEmptyBranches.length} branches`);
    }
    for (const b of nonEmptyBranches) {
      if (b.tags.length < BRANCH_MIN_TAGS) {
        const extra = normalizeBranchTags([
          ...b.tags,
          trunk.id,
          b.id,
          'memory-2.0',
          'active',
          'rule',
        ], { maxTags: BRANCH_MAX_TAGS });
        b.tags = extra;
      }
    }
    trunks.push({ ...trunk, branches: nonEmptyBranches });
  }

  return {
    trunks,
    standaloneCardIds,
    linkedCardIds,
  };
}

// ---------------------------------------------------------------------------
// L5 Global Nominees Selector (Owner OK Only, l5AutoWritten = 0)
// ---------------------------------------------------------------------------

export function selectL5Nominees(activeCards, { maxNominees = 43 } = {}) {
  const candidates = [];
  for (const c of (Array.isArray(activeCards) ? activeCards : [])) {
    if (!c || !c.id) continue;
    const id = String(c.id);
    const cue = String(c.cue || '');
    const tags = Array.isArray(c.tags) ? c.tags.map((t) => String(t).toLowerCase()) : [];

    // Universal Owner preference / standing rule / methodology recipe candidates
    const isOwnerPrefOrRule = (
      id.startsWith('mk-pref-')
      || id.startsWith('owner-')
      || id.startsWith('mk-rule-')
      || id === 'mk-std-project-uiux-craft'
      || id === 'mk-blueprint-first'
      || id === 'mk-explore-sop'
      || id === 'mk-pattern-break'
      || id === 'mk-rec-1798734661826'
      || tags.includes('owner-pref')
      || tags.includes('owner-preference')
      || tags.includes('owner-principle')
      || tags.includes('owner-standard')
    );
    if (!isOwnerPrefOrRule) continue;

    // Exclude repo-specific / workbench-specific / build-specific cards
    const hay = `${id} ${cue}`;
    if (L5_REPO_SPECIFIC_RE.test(hay)) continue;

    // Border-scrub check: reject cards with secrets, PII, local paths, or unsafe content
    const scrub = borderScrubL5Card(c, { mode: 'reject' });
    if (!scrub.ok) continue;

    let priority = 10;
    if (id === 'mk-pref-vendor-neutral-baseline-always') priority = 100;
    else if (id === 'mk-rule-done-means-operating-live') priority = 95;
    else if (id === 'mk-pref-measured-numbers-only') priority = 90;
    else if (id === 'mk-rule-no-silent-scope-drop-live-checklist') priority = 88;
    else if (id === 'mk-pref-permanent-root-fix-only') priority = 85;
    else if (id === 'mk-pref-short-replies-and-hub-delegation') priority = 82;
    else if (id.startsWith('mk-pref-') || id.startsWith('owner-')) priority = 50;
    else if (id.startsWith('mk-rule-')) priority = 40;

    candidates.push({
      id,
      cue: cue.slice(0, 180),
      kind: String(c.kind || c.class || 'decision'),
      tags: tags.filter((t) => !t.startsWith('c3:rec:')).slice(0, 8),
      priority,
      requiresOwnerYes: true,
      reason: 'universal-owner-preference',
    });
  }

  candidates.sort((a, b) => b.priority - a.priority || (a.id < b.id ? -1 : 1));
  const capped = candidates.slice(0, maxNominees);
  const nominees = capped.map(({ priority: _p, ...rest }) => rest);
  return {
    schema: L5_NOMINEES_SCHEMA,
    l5AutoWritten: 0,
    requiresOwnerYes: true,
    totalCandidates: nominees.length,
    top3: nominees.slice(0, 3),
    nominees,
  };
}

// ---------------------------------------------------------------------------
// Main 3-Batch Migration Engine + Rollback
// ---------------------------------------------------------------------------

export function runMemoryV2Migration({
  mkRoot = process.cwd(),
  apply = false,
  nowIso = new Date().toISOString(),
  nowMs = Date.now(),
} = {}) {
  const paths = resolveMigrationPaths(mkRoot);

  // Read all source shelves and compute exact beforeIds and checksums
  const l1Read = readJsonlEntries(paths.l1Path);
  const seedRead = readJsonlEntries(paths.seedPath);
  const curatedRead = readJsonlEntries(paths.curatedPath);
  const existingL4Read = readJsonlEntries(paths.l4ArchivePath);

  const beforeIds = new Set();
  const addIdsChecked = (entries, label) => {
    for (const e of entries) {
      if (!e.card || !e.card.id) {
        throw new Error(`MISSING_CARD_ID in ${label}`);
      }
      beforeIds.add(String(e.card.id));
    }
  };
  addIdsChecked(l1Read.entries, 'l1-core.jsonl');
  addIdsChecked(seedRead.entries, 'cards.jsonl');
  addIdsChecked(curatedRead.entries, 'curated-cards.jsonl');
  addIdsChecked(existingL4Read.entries, 'l4-archive.jsonl');

  const beforeRowCount =
    l1Read.entries.length
    + seedRead.entries.length
    + curatedRead.entries.length
    + existingL4Read.entries.length;

  const beforeChecksums = {
    l1: sha256Text(l1Read.raw),
    seed: sha256Text(seedRead.raw),
    curated: sha256Text(curatedRead.raw),
    existingL4: existingL4Read.exists ? sha256Text(existingL4Read.raw) : null,
  };

  // Detect duplicate card IDs across curated and l4Archive before any write
  const allCuratedAndL4Entries = [
    ...curatedRead.entries.map((e) => ({ ...e, fromExistingL4: false })),
    ...existingL4Read.entries.map((e) => ({ ...e, fromExistingL4: true })),
  ];
  const seenCuratedAndL4Ids = new Set();
  const duplicateIdSet = new Set();
  for (const entry of allCuratedAndL4Entries) {
    const id = String(entry.card.id);
    if (seenCuratedAndL4Ids.has(id)) {
      duplicateIdSet.add(id);
    } else {
      seenCuratedAndL4Ids.add(id);
    }
  }
  if (duplicateIdSet.size > 0) {
    return {
      ok: false,
      applied: false,
      reason: 'MIGRATION_DUPLICATE_ID_ABORT',
      duplicateIds: [...duplicateIdSet].sort(),
      paths,
    };
  }

  // Partition curated + existing L4 into Active Curated vs L4 Archive
  // Preserve original fields and HMAC lines verbatim
  const unifiedEntries = allCuratedAndL4Entries;
  const supersededIds = collectSupersededIds(unifiedEntries.map((e) => e.card));

  const activeCuratedEntries = [];
  const l4ArchivedEntries = [];
  const archiveReasons = {};
  let l4CapturesCount = 0;
  let l4HistoricalLocksCount = 0;

  for (const entry of unifiedEntries) {
    const reason = classifyArchiveReason(entry.card, supersededIds, { nowIso })
      || (entry.fromExistingL4 ? 'previously-archived' : null);
    if (reason) {
      const cardId = String(entry.card.id);
      archiveReasons[cardId] = reason;
      l4ArchivedEntries.push(entry);
      if (cardId.startsWith('mk-cap-EVT-')) {
        l4CapturesCount += 1;
      } else {
        l4HistoricalLocksCount += 1;
      }
    } else {
      activeCuratedEntries.push(entry);
    }
  }

  // Group Active L3 (active curated + seed) into Topic Trunks + Branches + Standalone
  const activeL3Cards = [
    ...seedRead.entries.map((e) => ({ ...e.card, _layer: 'L3-seed' })),
    ...activeCuratedEntries.map((e) => ({ ...e.card, _layer: 'L3' })),
  ];
  const trunkResult = buildTrunksFromActiveCards(activeL3Cards);
  const trunkCounts = countTrunksAndBranches(trunkResult.trunks);

  // Select L5 Global Nominees (Owner OK Only, never auto-write to global L5 shelf)
  const l5NomineesPayload = {
    generatedAt: nowIso,
    ...selectL5Nominees(activeL3Cards),
  };

  // Strict card conservation check (both row count and ID set) before any write
  const afterIds = new Set();
  for (const e of l1Read.entries) afterIds.add(String(e.card.id));
  for (const e of seedRead.entries) afterIds.add(String(e.card.id));
  for (const e of activeCuratedEntries) afterIds.add(String(e.card.id));
  for (const e of l4ArchivedEntries) afterIds.add(String(e.card.id));

  const afterRowCount =
    l1Read.entries.length
    + seedRead.entries.length
    + activeCuratedEntries.length
    + l4ArchivedEntries.length;

  const missingIds = [...beforeIds].filter((id) => !afterIds.has(id));
  const extraIds = [...afterIds].filter((id) => !beforeIds.has(id));
  if (
    beforeRowCount !== afterRowCount
    || afterIds.size !== beforeIds.size
    || missingIds.length > 0
    || extraIds.length > 0
  ) {
    throw new Error(
      `MIGRATION_INVARIANT_ABORT: beforeRows=${beforeRowCount} afterRows=${afterRowCount} before=${beforeIds.size} after=${afterIds.size} missing=${missingIds.length} extra=${extraIds.length}`,
    );
  }

  // Verify every active L3 card is either linked in a trunk or in standaloneCardIds
  const activeL3IdSet = new Set(activeL3Cards.map((c) => String(c.id)));
  const indexedActiveIds = new Set([
    ...trunkResult.linkedCardIds,
    ...trunkResult.standaloneCardIds,
  ]);
  const unindexedActiveIds = [...activeL3IdSet].filter((id) => !indexedActiveIds.has(id));
  if (unindexedActiveIds.length > 0) {
    throw new Error(
      `MIGRATION_TRUNK_COVERAGE_ABORT: ${unindexedActiveIds.length} active L3 cards unindexed: ${unindexedActiveIds.slice(0, 5).join(', ')}`,
    );
  }

  const tsStamp = String(nowMs);
  const snapshotFilename = `${PRE_MIGRATION_SNAPSHOT_PREFIX}${tsStamp}.json`;
  const snapshotPath = path.join(paths.snapshotsDir, snapshotFilename);

  const activeCuratedText = activeCuratedEntries.length > 0
    ? `${activeCuratedEntries.map((e) => e.rawLine).join('\n')}\n`
    : '';
  const l4ArchiveText = l4ArchivedEntries.length > 0
    ? `${l4ArchivedEntries.map((e) => (typeof e.rawLine === 'string' && e.rawLine.length > 0 ? e.rawLine : JSON.stringify(e.card))).join('\n')}\n`
    : '';
  const l5NomineesText = `${JSON.stringify(l5NomineesPayload, null, 2)}\n`;

  const trunkBreakdown = trunkResult.trunks.map((t) => {
    const branches = (t.branches || []).map((b) => {
      const ruleCount = (b.parts || []).reduce((s, p) => s + ((p.rules && p.rules.length) || 0), 0);
      return {
        id: b.id,
        topic: b.topic,
        partCount: (b.parts || []).length,
        ruleCount,
      };
    });
    const cardCount = branches.reduce((s, b) => s + b.ruleCount, 0);
    return {
      id: t.id,
      topic: t.topic,
      branchCount: branches.length,
      cardCount,
      branches,
    };
  });

  let afterChecksums = null;
  if (apply) {
    // 1. Write pre-migration snapshot first (before any mutation)
    const snapshotPayload = {
      schema: 'mk-pre-migration-v2-snapshot-v1',
      createdAt: nowIso,
      createdAtMs: nowMs,
      mkRoot: paths.root,
      beforeCount: beforeIds.size,
      beforeIds: [...beforeIds].sort(),
      checksums: beforeChecksums,
      files: {
        l1: { exists: l1Read.exists, raw: l1Read.raw },
        seed: { exists: seedRead.exists, raw: seedRead.raw },
        curated: { exists: curatedRead.exists, raw: curatedRead.raw },
        l4Archive: { exists: existingL4Read.exists, raw: existingL4Read.raw },
        trunks: {
          exists: fs.existsSync(paths.trunksPath),
          raw: fs.existsSync(paths.trunksPath) ? fs.readFileSync(paths.trunksPath, 'utf8') : '',
        },
        l5Nominees: {
          exists: fs.existsSync(paths.l5NomineesPath),
          raw: fs.existsSync(paths.l5NomineesPath) ? fs.readFileSync(paths.l5NomineesPath, 'utf8') : '',
        },
        receipt: {
          exists: fs.existsSync(paths.receiptPath),
          raw: fs.existsSync(paths.receiptPath) ? fs.readFileSync(paths.receiptPath, 'utf8') : '',
        },
      },
    };
    writeFileAtomic(snapshotPath, `${JSON.stringify(snapshotPayload, null, 2)}\n`);

    // 2. Write L4 archive first so archived cards are on disk before trimming curated-cards.jsonl
    writeFileAtomic(paths.l4ArchivePath, l4ArchiveText);

    // 3. Write active curated-cards.jsonl atomically (preserving original lines verbatim)
    writeFileAtomic(paths.curatedPath, activeCuratedText);

    // 4. Write trunks.json atomically via saveTrunksStore
    saveTrunksStore(paths.root, trunkResult.trunks, {
      standaloneCardIds: trunkResult.standaloneCardIds,
      meta: {
        migratedAt: nowIso,
        activeL3Count: activeL3Cards.length,
        linkedCardCount: trunkResult.linkedCardIds.size,
      },
      nowIso,
    });

    // 5. Write l5-nominees.json atomically (l5AutoWritten: 0, never touches global L5 shelf)
    writeFileAtomic(paths.l5NomineesPath, l5NomineesText);

    afterChecksums = {
      l1: sha256Text(fs.existsSync(paths.l1Path) ? fs.readFileSync(paths.l1Path, 'utf8') : ''),
      seed: sha256Text(fs.existsSync(paths.seedPath) ? fs.readFileSync(paths.seedPath, 'utf8') : ''),
      curated: sha256Text(fs.readFileSync(paths.curatedPath, 'utf8')),
      l4Archive: sha256Text(fs.readFileSync(paths.l4ArchivePath, 'utf8')),
      trunks: sha256Text(fs.readFileSync(paths.trunksPath, 'utf8')),
      l5Nominees: sha256Text(fs.readFileSync(paths.l5NomineesPath, 'utf8')),
    };
  }

  const receipt = {
    schema: MIGRATION_SCHEMA,
    mode: apply ? 'apply' : 'dry-run',
    migratedAt: nowIso,
    beforeCount: beforeIds.size,
    afterCount: afterIds.size,
    beforeRowCount,
    afterRowCount,
    missingIds: [],
    zeroLossVerified: beforeRowCount === afterRowCount && beforeIds.size === afterIds.size && missingIds.length === 0,
    shelves: {
      l1: l1Read.entries.length,
      l3Active: activeL3Cards.length,
      l3Curated: activeCuratedEntries.length,
      l3Seed: seedRead.entries.length,
      l4Archive: l4ArchivedEntries.length,
      l4Captures: l4CapturesCount,
      l4HistoricalLocks: l4HistoricalLocksCount,
      trunks: trunkCounts.trunkCount,
      branches: trunkCounts.branchCount,
      trunkLinkedCards: trunkResult.linkedCardIds.size,
      standalone: trunkResult.standaloneCardIds.length,
      l5Nominees: l5NomineesPayload.totalCandidates,
      l5AutoWritten: 0,
    },
    archiveReasons,
    checksums: {
      before: beforeChecksums,
      after: afterChecksums,
    },
    trunkBreakdown,
    l5Top3: l5NomineesPayload.top3,
    rollbackSnapshotPath: apply ? snapshotPath : null,
  };

  if (apply) {
    writeFileAtomic(paths.receiptPath, `${JSON.stringify(receipt, null, 2)}\n`);
  }

  return {
    ok: true,
    applied: apply,
    receipt,
    paths,
    standaloneCardIds: trunkResult.standaloneCardIds,
    l5Nominees: l5NomineesPayload,
  };
}

export function rollbackMemoryV2Migration(snapshotPath, { mkRoot = null } = {}) {
  const absSnap = path.resolve(String(snapshotPath || ''));
  if (!fs.existsSync(absSnap)) {
    throw new Error(`SNAPSHOT_NOT_FOUND: ${absSnap}`);
  }
  if (hasSymlinkAncestor(absSnap)) {
    throw new Error(`SYMLINK_GUARD: snapshot traverses symlink: ${absSnap}`);
  }
  const snap = JSON.parse(fs.readFileSync(absSnap, 'utf8'));
  const targetRoot = mkRoot ? path.resolve(String(mkRoot)) : (snap.mkRoot || process.cwd());
  const paths = resolveMigrationPaths(targetRoot);

  const restoreFile = (filePath, rec) => {
    if (!rec) return;
    if (rec.exists) {
      writeFileAtomic(filePath, rec.raw);
    } else if (fs.existsSync(filePath)) {
      if (hasSymlinkAncestor(filePath)) {
        throw new Error(`SYMLINK_GUARD: refuses delete through symlink: ${filePath}`);
      }
      fs.rmSync(filePath, { force: true });
    }
  };

  restoreFile(paths.curatedPath, snap.files && snap.files.curated);
  restoreFile(paths.l4ArchivePath, snap.files && snap.files.l4Archive);
  restoreFile(paths.trunksPath, snap.files && snap.files.trunks);
  restoreFile(paths.l5NomineesPath, snap.files && snap.files.l5Nominees);
  restoreFile(paths.receiptPath, snap.files && snap.files.receipt);

  return {
    ok: true,
    rolledBackFrom: absSnap,
    mkRoot: paths.root,
    restoredBeforeCount: Number(snap.beforeCount || 0),
  };
}

// ---------------------------------------------------------------------------
// CLI Entrypoint
// ---------------------------------------------------------------------------

function parseArgs(argv) {
  const opts = {
    apply: false,
    dryRun: true,
    rollback: null,
    mkRoot: process.cwd(),
  };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === '--apply') {
      opts.apply = true;
      opts.dryRun = false;
    } else if (a === '--dry-run') {
      opts.apply = false;
      opts.dryRun = true;
    } else if (a === '--rollback' && argv[i + 1]) {
      opts.rollback = path.resolve(argv[++i]);
    } else if (a === '--root' && argv[i + 1]) {
      opts.mkRoot = path.resolve(argv[++i]);
    }
  }
  return opts;
}

if (process.argv[1] && path.resolve(process.argv[1]) === __filename) {
  const opts = parseArgs(process.argv.slice(2));
  try {
    if (opts.rollback) {
      const res = rollbackMemoryV2Migration(opts.rollback, { mkRoot: opts.mkRoot });
      process.stdout.write(`${JSON.stringify(res, null, 2)}\n`);
    } else {
      const res = runMemoryV2Migration({ mkRoot: opts.mkRoot, apply: opts.apply });
      if (!res.ok) {
        process.stderr.write(`${JSON.stringify(res, null, 2)}\n`);
        process.exit(1);
      }
      process.stdout.write(`${JSON.stringify(res.receipt, null, 2)}\n`);
    }
    process.exit(0);
  } catch (err) {
    process.stderr.write(`memory-migrate failed: ${err && err.message ? err.message : err}\n`);
    process.exit(1);
  }
}
