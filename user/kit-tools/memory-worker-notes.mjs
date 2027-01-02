#!/usr/bin/env node
// Memory 2.0 Door 2: Worker Field Notes -> Hub Verify -> Smart Memory + Folds 1-7 + Split Trash.
// Pure Node ESM, zero external deps, pure ASCII, zero dynamic import, zero MK dependencies.
//
// Invariants:
//   C1: Workers are strictly read-only on canonical curated-cards.jsonl; they emit bounded field notes
//       (max 3/run, 3/session) with mandatory Red->Green proof into an isolated staging queue.
//   C2: Hub verifies every worker note through Bedrock-parity security, secret-redaction, invisible-Unicode,
//       and Red->Green proof gates before writing canonical memory (0 leaks).
//   C3: Exact/high-overlap lexical repeats dedup (0.55 Jaccard), newer fixes supersede older workarounds via
//       findSupersessionCandidates(), and stale non-protected L3 cards (>60d) archive zero-loss
//       (append-before-remove to archived-cards.jsonl, atomic HMAC rewrite of curated-cards.jsonl).
//   C4: Auto-REM semantic consolidation runs via an injectable/pluggable consolidator seam
//       (deterministic $0 in tests; Haiku 5.5 ONLY in live mode) and fails closed to NREM when disabled/unavailable.
//   C5: L1/L2 cards and protected owner-lock classes are strictly immutable.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {
  INVISIBLE_RE,
  PROMPT_INJECTION_RE,
  HARD_REJECT_RE,
  stripInvisible,
  findSecretShape,
  scanTextField,
} from './memory-curator.mjs';
import {
  BASIC_STOP,
  PRE_EDIT_MAX_BYTES,
  PART_MAX_BYTES,
  writeTextAtomic,
  hasSymlinkAncestor,
  pathsEqual,
  resolveBedrockMemoryPaths,
  ensureL3HmacKey,
  redactCliSecrets,
  hasCliSecret,
  distillRedGreenFix,
  findSupersessionCandidates,
  isArchivableByActivity,
  tokenizeSubject,
  normalizeTestRunner,
  runnersMatch,
} from './memory-etch.mjs';
import {
  CASUAL_BASELINE,
  CARD_MAX_BYTES,
  STICKY_MAX_PER_DISTILL,
  isValidStickyTriggerPhrase,
  tokenizeRecall,
} from './memory-hybrid.mjs';
import {
  IPC_ACTION_BUFFER_THRESHOLD,
  shouldBufferActionsViaIpc,
  createActionBatcher,
} from './memory-ipc.mjs';
import {
  isImmutableCoreCard,
  isProtectedCard,
} from './memory-lifecycle.mjs';
import { isWorkerRole } from './memory-l5.mjs';
import { BRANCH_MAX_PARTS } from './memory-v2.mjs';

export {
  INVISIBLE_RE,
  PROMPT_INJECTION_RE,
  HARD_REJECT_RE,
  stripInvisible,
  findSecretShape,
  ensureL3HmacKey as ensureHmacKeyAtomic,
  isImmutableCoreCard,
  isProtectedCard,
  isWorkerRole,
};

export const MAX_WORKER_NOTES_PER_RUN = 3;
export const DEFAULT_DEDUP_JACCARD_THRESHOLD = 0.55;
export const DEFAULT_STALE_INACTIVE_DAYS = 60;
export const WORKER_STAGING_FILENAME = 'worker-notes-staging.jsonl';
export const WORKER_QUARANTINE_FILENAME = 'worker-notes-quarantine.jsonl';
export const ARCHIVED_CARDS_FILENAME = 'archived-cards.jsonl';

export const WORKER_ROLES = Object.freeze(new Set([
  'worker', 'subagent', 'builder', 'researcher', 'verifier', 'auditor', 'reviewer', 'spawned',
]));

export const HUB_WRITER_ROLES = Object.freeze(new Set([
  'hub', 'intake', 'intake-hub', 'main-hub', 'conveyor', 'dream', 'owner',
]));

export const SUPERSESSION_CUE_RE = /\b(?:instead\s+of|replace(?:d|s|ing)?\s+\S+(?:\s+\S+){0,4}\s+with|switch(?:ed|ing)?\s+from|migrat(?:ed?|ing)\s+from|supersede(?:s|d)?|no\s+longer\s+use|stop\s+using)\b/i;

export const UNIVERSAL_SHELL_TOOL_RE = /^(?:run_command|bash|zsh|sh|fish|shell|powershell|pwsh|cmd|terminal|execute_command|exec|shell_command|run_shell_command)$/i;
export const TRASH_RETENTION_DAYS = 14;
export const TRASH_FILENAME = 'trash-14d.jsonl';

const CONTROL_CHAR_RE = /[\x00-\x1f\x7f]/;
const ENV_TRUTHY_RE = /^(?:1|true|yes)$/i;

// ---------------------------------------------------------------------------
// Security & Path / Role Guards (C1: Workers strictly read-only on canonical memory)
// ---------------------------------------------------------------------------

function scanFieldLocal(value, fieldName = 'text', memCurator = null) {
  if (memCurator && typeof memCurator.scanTextField === 'function') {
    const res = memCurator.scanTextField(value, fieldName);
    if (!res.ok) return res;
  }
  return scanTextField(value, fieldName);
}

export function resolveWorkerNotePaths(mkDir = process.cwd()) {
  const bedrock = resolveBedrockMemoryPaths(mkDir);
  const { mkDir: absMk, kitMemDir } = bedrock;
  const legacyArchivePath = bedrock.legacyArchivePath || path.join(kitMemDir, ARCHIVED_CARDS_FILENAME);
  return {
    mkDir: absMk,
    kitMemDir,
    l3Path: bedrock.l3Path,
    edgesPath: bedrock.edgesPath,
    stagingPath: path.join(kitMemDir, WORKER_STAGING_FILENAME),
    quarantinePath: path.join(kitMemDir, WORKER_QUARANTINE_FILENAME),
    archivePath: legacyArchivePath,
    legacyArchivePath,
    hmacKeyPath: bedrock.hmacKeyPath,
    killPath: bedrock.killPath,
  };
}

export function detectWorkerEnvRole(env = process.env) {
  if (!env || typeof env !== 'object') return null;
  if (
    ENV_TRUTHY_RE.test(String(env.T3_DELEGATED_CHILD || '').trim())
    || ENV_TRUTHY_RE.test(String(env.MK_IS_SUBAGENT || '').trim())
    || ENV_TRUTHY_RE.test(String(env.AGY_SUBAGENT || '').trim())
    || ENV_TRUTHY_RE.test(String(env.MK_WORKER_SESSION || '').trim())
    || ENV_TRUTHY_RE.test(String(env.CLAUDE_SUBAGENT || '').trim())
    || Boolean(String(env.T3_PARENT_THREAD_ID || '').trim())
  ) {
    return 'worker';
  }
  for (const raw of [env.MK_AGENT_ROLE, env.KIT_AGENT_ROLE, env.MK_ROLE]) {
    const norm = String(raw || '').trim().toLowerCase();
    if (!norm) continue;
    if (isWorkerRole(norm) || !HUB_WRITER_ROLES.has(norm)) {
      return isWorkerRole(norm) ? norm : 'worker';
    }
  }
  return null;
}

export function resolveEffectiveRole(requestedRole = '', { env = process.env, defaultRole = 'hub' } = {}) {
  // Trusted environment/session worker markers ALWAYS win -- worker sessions can NEVER escalate via role='hub'.
  const envWorker = detectWorkerEnvRole(env);
  if (envWorker) return envWorker;
  const req = String(requestedRole || '').trim().toLowerCase();
  if (req) return req;
  if (env && typeof env === 'object') {
    for (const raw of [env.MK_AGENT_ROLE, env.KIT_AGENT_ROLE, env.MK_ROLE]) {
      const norm = String(raw || '').trim().toLowerCase();
      if (norm && HUB_WRITER_ROLES.has(norm)) return norm;
    }
  }
  return String(defaultRole || '').trim().toLowerCase();
}

export function assertHubWriterRole(role, { env = process.env } = {}) {
  const effective = resolveEffectiveRole(role, { env, defaultRole: '' });
  if (!effective || isWorkerRole(effective) || !HUB_WRITER_ROLES.has(effective)) {
    return {
      ok: false,
      reason: 'WORKER_READ_ONLY_CANONICAL_MEMORY',
      role: effective || 'unknown',
    };
  }
  return { ok: true, reason: null, role: effective };
}

export function clampWorkerNotesPerRun(maxPerRun = MAX_WORKER_NOTES_PER_RUN) {
  const n = Number(maxPerRun);
  if (!Number.isFinite(n)) return MAX_WORKER_NOTES_PER_RUN;
  return Math.max(0, Math.min(MAX_WORKER_NOTES_PER_RUN, Math.floor(n)));
}

export function resolveWorkerSessionId({ sessionId = '', workerId = '', env = process.env } = {}) {
  const trustedEnvId = env && typeof env === 'object'
    ? String(env.T3_THREAD_ID || env.MK_SESSION_ID || env.AGY_CONVERSATION_ID || env.CLAUDE_SESSION_ID || '').trim()
    : '';
  if (trustedEnvId) return `sess:${trustedEnvId.slice(0, 64)}`;
  const explicit = String(sessionId || '').trim();
  if (explicit) return `sess:${explicit.slice(0, 64)}`;
  const w = String(workerId || '').trim();
  if (w) return `worker:${w.slice(0, 48)}`;
  return 'worker:default';
}

function stripTrailingDotsAndSpaces(seg) {
  let end = seg.length;
  while (end > 0 && (seg[end - 1] === '.' || seg[end - 1] === ' ')) end -= 1;
  return seg.slice(0, end);
}

function normalizeCanonicalCandidatePath(rawPath) {
  let s = String(rawPath || '').trim();
  if (!s) return '';
  // Strip Windows extended-length / device prefixes (\\?\, \\.\, //?/, //./)
  s = s.replace(/^(?:[\\/]{2}[?.][\\/])(?:UNC[\\/])?/i, '');
  s = s.replace(/\\/g, '/');
  let drivePrefix = '';
  const driveMatch = s.match(/^([A-Za-z]:)(.*)$/);
  if (driveMatch) {
    drivePrefix = driveMatch[1];
    s = driveMatch[2];
  }
  const segments = s.split('/').map((seg) => {
    const colonIdx = seg.indexOf(':');
    const noAds = colonIdx >= 0 ? seg.slice(0, colonIdx) : seg;
    if (noAds === '.' || noAds === '..') return noAds;
    return stripTrailingDotsAndSpaces(noAds);
  });
  const reconstructed = `${drivePrefix}${segments.join('/')}`;
  const resolved = path.resolve(reconstructed);
  return resolved.replace(/\\/g, '/').toLowerCase();
}

const CANONICAL_KIT_MEM_RE = /(?:^|\/)(?:kit-memory|kit-me~\d+|kitmem~\d+)\/(?:curated-cards\.jsonl|curate~\d+(?:\.jso[a-z0-9]*)?|edges\.jsonl|edges~\d+(?:\.jso[a-z0-9]*)?)$/;
const CANONICAL_MEMORY_FILE_RE = /(?:^|\/)memory\/(?:l1-core\.jsonl|l1-cor~\d+(?:\.jso[a-z0-9]*)?|cards\.jsonl|cards~\d+(?:\.jso[a-z0-9]*)?)$/;

export function isCanonicalMemoryPath(targetPath, l3Path = null) {
  if (!targetPath) return false;
  const norm = normalizeCanonicalCandidatePath(targetPath);
  if (!norm) return false;
  if (l3Path) {
    const normL3 = normalizeCanonicalCandidatePath(l3Path);
    if (normL3 && norm === normL3) return true;
    if (pathsEqual(norm, normL3)) return true;
  }
  return CANONICAL_KIT_MEM_RE.test(norm) || CANONICAL_MEMORY_FILE_RE.test(norm);
}

const WORKER_SHELL_CANONICAL_RE = /(?:curated-cards\.jsonl|edges\.jsonl|l1-core\.jsonl|(?:^|[\s"'`\\/:=])(?:memory[\\/]+)?cards\.jsonl(?:\b|::|\.|[\s"'`]|$)|curate~\d+|edges~\d+|l1-cor~\d+|kit-memory[\\/]+hmac\.key)/i;
const WORKER_SHELL_KIT_MEM_SEG_RE = /(?:^|[\s"'`=\/:\\])\.?kit-memory(?:$|[\s"'`\/:\\*?.])/i;
const WORKER_SHELL_MK_MEM_BIN_RE = /\bmk-memory(?:\.mjs)?\b/i;
const WORKER_SHELL_MK_MEM_SUBCMD_RE = /\b(?:mem-record|mem-capture|mem-notes-ingest)\b/i;
const WORKER_SHELL_MK_DREAM_SUBCMD_RE = /\bmem-dream\b/i;
const WORKER_SHELL_AUTO_REM_FLAG_RE = /--auto-rem\b/i;
const WORKER_SHELL_CONVEYOR_BIN_RE = /\bmk-conveyor(?:\.mjs)?\b/i;
const WORKER_SHELL_CONVEYOR_FLAG_RE = /(?:--ingest-notes|--auto-rem)\b/i;
const WORKER_SHELL_DIRECT_API_WRITE_RE = /\b(?:verifyAndMergeWorkerNotes|ingestStagedWorkerNotes|runAutoRemConsolidation|writeCuratedCard|appendSignedEdge|writeSignedEdgesSidecar)\b/;

export function isWorkerForbiddenShellCommand(cmd) {
  const raw = String(cmd || '');
  if (raw.length > 4096) {
    return { blocked: true, reason: 'command_length_exceeds_limit' };
  }
  const s = raw.trim();
  if (!s) return { blocked: false, reason: null };
  if (WORKER_SHELL_CANONICAL_RE.test(s) || WORKER_SHELL_KIT_MEM_SEG_RE.test(s)) {
    return { blocked: true, reason: 'canonical_memory_file_target' };
  }
  if (
    WORKER_SHELL_MK_MEM_BIN_RE.test(s)
    && (
      WORKER_SHELL_MK_MEM_SUBCMD_RE.test(s)
      || (WORKER_SHELL_MK_DREAM_SUBCMD_RE.test(s) && WORKER_SHELL_AUTO_REM_FLAG_RE.test(s))
    )
  ) {
    return { blocked: true, reason: 'mk_memory_write_subcommand' };
  }
  if (WORKER_SHELL_CONVEYOR_BIN_RE.test(s) && WORKER_SHELL_CONVEYOR_FLAG_RE.test(s)) {
    return { blocked: true, reason: 'mk_conveyor_write_subcommand' };
  }
  if (WORKER_SHELL_DIRECT_API_WRITE_RE.test(s)) {
    return { blocked: true, reason: 'direct_memory_writer_invocation' };
  }
  return { blocked: false, reason: null };
}

// ---------------------------------------------------------------------------
// Tag-Metadata Codec (compatible with Bedrock CURATED_ALLOWLIST + 768B cap)
// ---------------------------------------------------------------------------

function trimOuterDashes(str) {
  let start = 0;
  let end = str.length;
  while (start < end && str[start] === '-') start += 1;
  while (end > start && str[end - 1] === '-') end -= 1;
  return str.slice(start, end);
}

function cleanTag(t) {
  const capped = stripInvisible(String(t || '')).slice(0, 512).trim().toLowerCase();
  return trimOuterDashes(capped.replace(/[^a-z0-9:_.-]+/g, '-')).slice(0, 48);
}

function cleanFilePath(f) {
  return stripInvisible(String(f || ''))
    .replace(/\\/g, '/')
    .replace(/^\.\//, '')
    .replace(/[^\x20-\x7e]/g, '')
    .trim()
    .slice(0, 80);
}

export function hydrateWorkerCardMeta(card) {
  if (!card || typeof card !== 'object') {
    return { confirmations: 1, distilledId: null, supersedes: [], recordedAt: null, eventAt: null, runId: null };
  }
  const rawTags = Array.isArray(card.tags) ? card.tags : [];
  let confirmations = Number.isFinite(Number(card.confirmations)) ? Number(card.confirmations) : 1;
  let distilledId = typeof card.distilledId === 'string' ? card.distilledId : null;
  let recordedAt = typeof card.recordedAt === 'string' ? card.recordedAt : null;
  let eventAt = typeof card.eventAt === 'string' ? card.eventAt : null;
  let runId = typeof card.runId === 'string' ? card.runId : null;
  const supersedes = new Set(Array.isArray(card.supersedes) ? card.supersedes : []);

  for (const t of rawTags) {
    const s = String(t || '').trim();
    const low = s.toLowerCase();
    if (low.startsWith('wn:conf:')) {
      const n = Number(low.slice(8));
      if (Number.isFinite(n) && n >= 1) confirmations = Math.max(confirmations, n);
    } else if (low.startsWith('wn:dist:')) {
      distilledId = s.slice(8);
    } else if (low.startsWith('wn:sup:')) {
      supersedes.add(s.slice(7));
    } else if (low.startsWith('wn:run:')) {
      runId = s.slice(7);
    } else if (low.startsWith('c3:rec:')) {
      const iso = low.slice(7).replace(/t/g, 'T').replace(/z$/g, 'Z');
      if (!recordedAt && !Number.isNaN(Date.parse(iso))) recordedAt = iso;
    } else if (low.startsWith('c3:ev:')) {
      const iso = low.slice(6).replace(/t/g, 'T').replace(/z$/g, 'Z');
      if (!eventAt && !Number.isNaN(Date.parse(iso))) eventAt = iso;
    }
  }
  return {
    confirmations,
    distilledId,
    supersedes: [...supersedes],
    recordedAt,
    eventAt,
    runId,
  };
}

function setWorkerMetaTags(baseTags, { distilledId, confirmations, supersedes, recordedAt, eventAt, runId } = {}) {
  const userTags = [];
  const seen = new Set();
  for (const t of (Array.isArray(baseTags) ? baseTags : [])) {
    const s = cleanTag(t);
    if (!s) continue;
    if (s.startsWith('wn:') || s.startsWith('c3:rec:') || s.startsWith('c3:ev:')) continue;
    if (!seen.has(s)) {
      seen.add(s);
      userTags.push(s);
    }
  }
  const meta = [];
  if (distilledId) meta.push(`wn:dist:${cleanTag(distilledId)}`);
  if (Number.isFinite(Number(confirmations)) && Number(confirmations) >= 1) {
    meta.push(`wn:conf:${Math.floor(Number(confirmations))}`);
  }
  if (runId) meta.push(`wn:run:${cleanTag(runId)}`);
  if (Array.isArray(supersedes)) {
    for (const sid of supersedes.slice(0, 2)) {
      const cs = cleanTag(sid);
      if (cs) meta.push(`wn:sup:${cs}`);
    }
  }
  if (recordedAt && !Number.isNaN(Date.parse(recordedAt))) {
    meta.push(`c3:rec:${new Date(recordedAt).toISOString().toLowerCase()}`);
  }
  if (eventAt && !Number.isNaN(Date.parse(eventAt))) {
    meta.push(`c3:ev:${new Date(eventAt).toISOString().toLowerCase()}`);
  }
  return [...userTags.slice(0, 10), ...meta];
}

// ---------------------------------------------------------------------------
// Security & Red->Green Proof Gates (C1, C2)
// ---------------------------------------------------------------------------

function classifySecurityReason(reason) {
  const s = String(reason || '').toLowerCase();
  if (s.includes('secret')) return 'secret';
  if (s.includes('prompt_injection')) return 'prompt_injection';
  if (s.includes('bypass') || s.includes('unsafe') || s.includes('carve_out')) return 'unsafe_bypass';
  return 'security';
}

export function scanWorkerNoteSecurity(rawNote, { memCurator = null } = {}) {
  if (!rawNote || typeof rawNote !== 'object') {
    return { ok: false, reason: 'note_not_object', blockedCategory: 'invalid', hadInvisible: false, cliSecretRedacted: false };
  }
  const rawCue = String(rawNote.cue || '');
  const rawNoteText = String(rawNote.note || '');
  const rawTags = Array.isArray(rawNote.tags) ? rawNote.tags.map((t) => String(t || '')) : [];
  const rawFiles = Array.isArray(rawNote.files) ? rawNote.files.map((f) => String(f || '')) : [];

  INVISIBLE_RE.lastIndex = 0;
  const hadInvisible = INVISIBLE_RE.test(rawCue)
    || (INVISIBLE_RE.lastIndex = 0, INVISIBLE_RE.test(rawNoteText))
    || rawTags.some((t) => { INVISIBLE_RE.lastIndex = 0; return INVISIBLE_RE.test(t); })
    || rawFiles.some((f) => { INVISIBLE_RE.lastIndex = 0; return INVISIBLE_RE.test(f); });
  INVISIBLE_RE.lastIndex = 0;

  const strippedCue = stripInvisible(rawCue).trim();
  const strippedNote = stripInvisible(rawNoteText).trim();
  const strippedTags = rawTags.map((t) => stripInvisible(t).trim()).filter(Boolean);
  const strippedFiles = rawFiles.map((f) => stripInvisible(f).trim()).filter(Boolean);

  // CLI secret detection BEFORE redaction (never echo raw secrets)
  const cliSecretInCueOrNote = hasCliSecret(strippedCue) || hasCliSecret(strippedNote)
    || strippedTags.some((t) => hasCliSecret(t))
    || strippedFiles.some((f) => hasCliSecret(f));
  if (cliSecretInCueOrNote) {
    return {
      ok: false,
      reason: 'cli_secret_detected',
      blockedCategory: 'cli_secret',
      hadInvisible,
      cliSecretRedacted: true,
    };
  }

  const cueScan = scanFieldLocal(strippedCue, 'cue', memCurator);
  if (!cueScan.ok) {
    return {
      ok: false,
      reason: cueScan.reason,
      blockedCategory: classifySecurityReason(cueScan.reason),
      hadInvisible,
      cliSecretRedacted: false,
    };
  }

  let cleanedNote = '';
  if (strippedNote) {
    const noteScan = scanFieldLocal(strippedNote, 'note', memCurator);
    if (!noteScan.ok) {
      return {
        ok: false,
        reason: noteScan.reason,
        blockedCategory: classifySecurityReason(noteScan.reason),
        hadInvisible,
        cliSecretRedacted: false,
      };
    }
    cleanedNote = noteScan.cleaned;
  }

  // Scan tags, files, and combined fields for split secrets or injections
  const allParts = [cueScan.cleaned, cleanedNote, ...strippedTags, ...strippedFiles].filter(Boolean);
  for (const part of [...strippedTags, ...strippedFiles]) {
    const sec = findSecretShape(part, 'meta');
    if (sec) return { ok: false, reason: sec, blockedCategory: 'secret', hadInvisible, cliSecretRedacted: false };
    if (PROMPT_INJECTION_RE.test(part)) {
      return { ok: false, reason: 'meta_prompt_injection', blockedCategory: 'prompt_injection', hadInvisible, cliSecretRedacted: false };
    }
  }
  const combinedSpace = allParts.join(' ');
  const combinedNoSpace = allParts.join('');
  const combSec = findSecretShape(combinedSpace, 'combined') || findSecretShape(combinedNoSpace, 'combined')
    || (memCurator && typeof memCurator.findSecretShape === 'function'
      ? (memCurator.findSecretShape(combinedSpace, 'combined') || memCurator.findSecretShape(combinedNoSpace, 'combined'))
      : null);
  if (combSec) {
    return { ok: false, reason: combSec, blockedCategory: 'secret', hadInvisible, cliSecretRedacted: false };
  }
  if (PROMPT_INJECTION_RE.test(combinedSpace)) {
    return { ok: false, reason: 'combined_prompt_injection', blockedCategory: 'prompt_injection', hadInvisible, cliSecretRedacted: false };
  }

  return {
    ok: true,
    reason: null,
    blockedCategory: null,
    hadInvisible,
    cliSecretRedacted: false,
    cleanedCue: redactCliSecrets(cueScan.cleaned).replace(/[^\x20-\x7e]/g, ' ').replace(/\s+/g, ' ').trim(),
    cleanedNote: redactCliSecrets(cleanedNote).replace(/[^\x20-\x7e]/g, ' ').replace(/\s+/g, ' ').trim(),
  };
}

function isValidProofFilePath(rawFile) {
  const s = String(rawFile || '').replace(/\\/g, '/').trim();
  if (!s || s.length > 260) return false;
  if (CONTROL_CHAR_RE.test(s) || s.includes('\0')) return false;
  if (s === '.' || s === '..' || s.endsWith('/')) return false;
  const segs = s.split('/').filter(Boolean);
  if (segs.length === 0) return false;
  if (segs.some((seg) => seg === '..')) return false;
  const base = segs[segs.length - 1];
  if (!base || base === '.' || !/[a-zA-Z0-9]/.test(base)) return false;
  return true;
}

function extractCommandTargetTokens(cmd) {
  const norm = String(cmd || '').slice(0, 4096).replace(/\\/g, '/').toLowerCase();
  const toks = norm.match(/(?:[a-z0-9_.-]+\/)*[a-z0-9_.-]+\.(?:mjs|cjs|js|ts|tsx|jsx|py|go|rs|ps1|sh)\b/g) || [];
  return [...new Set(toks)].sort();
}

function commandsMatchForProof(failCmd, passCmd) {
  const nf = String(failCmd || '').slice(0, 4096).replace(/\s+/g, ' ').trim();
  const np = String(passCmd || '').slice(0, 4096).replace(/\s+/g, ' ').trim();
  if (!nf || !np) return false;
  if (nf.toLowerCase() === np.toLowerCase()) return true;
  const rFail = normalizeTestRunner(nf);
  const rPass = normalizeTestRunner(np);
  if (!runnersMatch(rFail, rPass)) return false;
  const failTargets = extractCommandTargetTokens(nf);
  const passTargets = extractCommandTargetTokens(np);
  if (failTargets.length > 0) {
    return failTargets.every((t) => passTargets.includes(t));
  }
  return true;
}

function validateRedGreenEventStructure(events) {
  if (!Array.isArray(events) || events.length < 3) {
    return { ok: false, reason: 'unproven_no_red_green_proof' };
  }
  const failIndices = [];
  for (let i = 0; i < events.length; i += 1) {
    const ev = events[i];
    if (!ev || typeof ev !== 'object') continue;
    const t = String(ev.type || ev.kind || ev.event || '').trim().toLowerCase();
    if (t === 'failed_cmd' || t === 'posttoolusefailure' || t === 'cmd_fail') {
      const cmd = String(ev.command ?? ev.cmd ?? '').trim();
      const ec = ev.exitCode;
      if (!cmd || ec === undefined || ec === null || !Number.isFinite(Number(ec)) || Number(ec) === 0) {
        continue;
      }
      failIndices.push({ idx: i, cmd, ev });
    }
  }
  if (failIndices.length === 0) {
    return { ok: false, reason: 'unproven_invalid_failed_cmd' };
  }

  for (const f of failIndices) {
    let sawValidFileChange = false;
    for (let j = f.idx + 1; j < events.length; j += 1) {
      const ev = events[j];
      if (!ev || typeof ev !== 'object') continue;
      const t = String(ev.type || ev.kind || ev.event || '').trim().toLowerCase();
      if (t === 'file_change' || t === 'edit_file' || t === 'write_file' || t === 'file_edit') {
        const fileList = Array.isArray(ev.files) ? ev.files : [ev.file || ev.path].filter(Boolean);
        if (fileList.some(isValidProofFilePath)) {
          sawValidFileChange = true;
        }
        continue;
      }
      if (t === 'passed_cmd' || t === 'cmd_pass') {
        if (!sawValidFileChange) continue;
        const pCmd = String(ev.command ?? ev.cmd ?? '').trim();
        const pEc = ev.exitCode;
        if (!pCmd || pEc === undefined || pEc === null || !Number.isFinite(Number(pEc)) || Number(pEc) !== 0) {
          continue;
        }
        if (ev === f.ev) continue;
        if (f.ev.at && ev.at && Number.isFinite(Date.parse(f.ev.at)) && Number.isFinite(Date.parse(ev.at))) {
          if (Date.parse(ev.at) < Date.parse(f.ev.at)) continue;
        }
        if (commandsMatchForProof(f.cmd, pCmd)) {
          return { ok: true, reason: null };
        }
      }
    }
  }
  return { ok: false, reason: 'unproven_red_green_invariant_failed' };
}

export function verifyWorkerNoteProof(rawNote, { hookCandidates = null } = {}) {
  if (!rawNote || typeof rawNote !== 'object') {
    return { ok: false, reason: 'note_not_object', distilled: null, proofSource: 'unverified' };
  }
  const events = Array.isArray(rawNote.events) ? rawNote.events : [];
  if (events.length < 3) {
    return { ok: false, reason: 'unproven_no_red_green_proof', distilled: null, proofSource: 'unverified' };
  }
  const struct = validateRedGreenEventStructure(events);
  if (!struct.ok) {
    return { ok: false, reason: struct.reason, distilled: null, proofSource: 'unverified' };
  }
  const distilled = distillRedGreenFix(events, { maxCandidates: 1 });
  if (!Array.isArray(distilled) || distilled.length === 0) {
    return { ok: false, reason: 'unproven_no_red_green_proof', distilled: null, proofSource: 'unverified' };
  }
  const candidate = distilled[0];
  if (rawNote.distilledId && String(rawNote.distilledId).trim() !== candidate.id) {
    return { ok: false, reason: 'distilled_id_mismatch', distilled: null, proofSource: 'unverified' };
  }

  if (Array.isArray(hookCandidates)) {
    const matchedHook = hookCandidates.find((hc) => {
      if (!hc || typeof hc !== 'object') return false;
      if (String(hc.id || '') !== candidate.id) return false;
      const hcFiles = new Set((Array.isArray(hc.files) ? hc.files : []).map(cleanFilePath).filter(Boolean));
      const cFiles = (Array.isArray(candidate.files) ? candidate.files : []).map(cleanFilePath).filter(Boolean);
      if (hcFiles.size > 0 && cFiles.length > 0 && !cFiles.some((f) => hcFiles.has(f))) return false;
      return true;
    });
    if (!matchedHook) {
      return { ok: false, reason: 'hook_proof_mismatch', distilled: null, proofSource: 'unverified' };
    }
    return { ok: true, reason: null, distilled: candidate, proofSource: 'hook-verified' };
  }

  return { ok: true, reason: null, distilled: candidate, proofSource: 'payload-verified' };
}

export function cueJaccard(a, b) {
  const ta = new Set(tokenizeSubject(a));
  const tb = new Set(tokenizeSubject(b));
  let inter = 0;
  for (const t of ta) if (tb.has(t)) inter += 1;
  const union = ta.size + tb.size - inter;
  return union > 0 ? inter / union : 0;
}

// ---------------------------------------------------------------------------
// Worker Staging Queue (C1: bounded <=3/run, NEVER writes curated-cards.jsonl)
// ---------------------------------------------------------------------------

export function readStagedWorkerNotesDetailed(stagingPath) {
  if (!stagingPath || !fs.existsSync(stagingPath)) return { valid: [], malformed: [] };
  if (hasSymlinkAncestor(stagingPath)) {
    throw new Error(`SYMLINK_GUARD: stagingPath traverses symlink: ${stagingPath}`);
  }
  const valid = [];
  const malformed = [];
  for (const line of fs.readFileSync(stagingPath, 'utf8').split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      const parsed = JSON.parse(trimmed);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        valid.push(parsed);
      } else {
        malformed.push({ raw: trimmed.slice(0, 500), reason: 'staged_line_not_object' });
      }
    } catch (err) {
      malformed.push({ raw: trimmed.slice(0, 500), reason: `staged_json_parse_error:${String(err && err.message ? err.message : err).slice(0, 80)}` });
    }
  }
  return { valid, malformed };
}

export function readStagedWorkerNotes(stagingPath) {
  return readStagedWorkerNotesDetailed(stagingPath).valid;
}

export function quarantineStagedNotesAtomic(quarantinePath, entries, nowIso = new Date().toISOString()) {
  if (!quarantinePath || !Array.isArray(entries) || entries.length === 0) return { ok: true, quarantinedCount: 0, quarantinePath };
  if (hasSymlinkAncestor(quarantinePath)) {
    throw new Error(`SYMLINK_GUARD: quarantinePath traverses symlink: ${quarantinePath}`);
  }
  const existingRaw = fs.existsSync(quarantinePath) ? fs.readFileSync(quarantinePath, 'utf8') : '';
  const prefix = existingRaw ? (existingRaw.endsWith('\n') ? existingRaw : `${existingRaw}\n`) : '';
  const lines = entries.map((e) => JSON.stringify({ ...e, quarantinedAt: nowIso })).join('\n') + '\n';
  writeTextAtomic(quarantinePath, `${prefix}${lines}`);
  return { ok: true, quarantinedCount: entries.length, quarantinePath };
}

export function quarantineStagingFileOnError({
  mkDir = process.cwd(),
  stagingPath = null,
  quarantinePath = null,
  reason = 'conveyor_ingest_error',
  nowIso = new Date().toISOString(),
} = {}) {
  const paths = resolveWorkerNotePaths(mkDir);
  const targetStaging = path.resolve(String(stagingPath || paths.stagingPath));
  const targetQuarantine = path.resolve(String(quarantinePath || paths.quarantinePath));
  if (!fs.existsSync(targetStaging)) {
    return { ok: true, quarantinedCount: 0, quarantinePath: targetQuarantine };
  }
  if (hasSymlinkAncestor(targetStaging)) {
    return { ok: false, quarantinedCount: 0, quarantinePath: targetQuarantine, reason: 'SYMLINK_GUARD' };
  }
  const rawLines = fs.readFileSync(targetStaging, 'utf8').split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  if (rawLines.length === 0) {
    writeTextAtomic(targetStaging, '');
    return { ok: true, quarantinedCount: 0, quarantinePath: targetQuarantine };
  }
  const entries = rawLines.map((raw) => ({ reason, raw: raw.slice(0, 1000) }));
  quarantineStagedNotesAtomic(targetQuarantine, entries, nowIso);
  writeTextAtomic(targetStaging, '');
  return { ok: true, quarantinedCount: entries.length, quarantinePath: targetQuarantine };
}

export function stageWorkerFieldNote({
  note,
  mkDir = process.cwd(),
  stagingPath = null,
  l3Path = null,
  runId = '',
  workerId = 'worker',
  sessionId = '',
  maxPerRun = MAX_WORKER_NOTES_PER_RUN,
  hookCandidates = null,
  env = process.env,
  nowIso = new Date().toISOString(),
} = {}) {
  const paths = resolveWorkerNotePaths(mkDir);
  const targetStaging = path.resolve(String(stagingPath || paths.stagingPath));
  const canonicalL3 = path.resolve(String(l3Path || paths.l3Path));

  if (isCanonicalMemoryPath(targetStaging, canonicalL3)) {
    return { ok: false, reason: 'WORKER_CANONICAL_WRITE_FORBIDDEN' };
  }
  if (hasSymlinkAncestor(targetStaging)) {
    return { ok: false, reason: 'SYMLINK_GUARD' };
  }
  if (!note || typeof note !== 'object') {
    return { ok: false, reason: 'note_not_object' };
  }

  const effectiveMaxPerRun = clampWorkerNotesPerRun(maxPerRun);

  const proof = verifyWorkerNoteProof(note, { hookCandidates });
  if (!proof.ok) {
    return { ok: false, reason: proof.reason, proofSource: proof.proofSource };
  }
  const distilled = proof.distilled;

  const effectiveWorkerId = String(workerId || note.workerId || 'worker').trim().slice(0, 48) || 'worker';
  const effectiveSessionId = resolveWorkerSessionId({
    sessionId: sessionId || note.sessionId || '',
    workerId: effectiveWorkerId,
    env,
  });
  const effectiveRunId = String(runId || note.runId || 'default-run').trim().slice(0, 48);
  const existing = readStagedWorkerNotes(targetStaging);
  const usedForRun = existing.filter((r) => String(r.runId || '') === effectiveRunId).length;
  if (usedForRun >= effectiveMaxPerRun) {
    return { ok: false, reason: 'per_run_note_cap_exceeded', runId: effectiveRunId, used: usedForRun, maxPerRun: effectiveMaxPerRun };
  }
  const usedForSession = existing.filter((r) => {
    const rSess = String(r.sessionId || (r.workerId ? `worker:${r.workerId}` : '') || '').trim();
    return rSess && rSess === effectiveSessionId;
  }).length;
  if (usedForSession >= effectiveMaxPerRun) {
    return {
      ok: false,
      reason: 'per_run_note_cap_exceeded',
      capScope: 'session',
      sessionId: effectiveSessionId,
      runId: effectiveRunId,
      used: usedForSession,
      maxPerRun: effectiveMaxPerRun,
    };
  }

  const sanitizeStagedEvents = (evs) => (Array.isArray(evs) ? evs : []).map((ev) => {
    if (!ev || typeof ev !== 'object') return ev;
    return {
      ...ev,
      ...(typeof ev.command === 'string' ? { command: redactCliSecrets(ev.command) } : {}),
      ...(typeof ev.cmd === 'string' ? { cmd: redactCliSecrets(ev.cmd) } : {}),
      ...(typeof ev.output === 'string' ? { output: redactCliSecrets(ev.output) } : {}),
      ...(typeof ev.stderr === 'string' ? { stderr: redactCliSecrets(ev.stderr) } : {}),
      ...(typeof ev.summary === 'string' ? { summary: redactCliSecrets(ev.summary) } : {}),
    };
  });

  const stageId = String(note.rawId || note.stageId || `wn-${crypto.randomBytes(5).toString('hex')}`).slice(0, 48);
  const stagedRow = {
    stageId,
    rawId: stageId,
    runId: effectiveRunId,
    sessionId: effectiveSessionId,
    workerId: effectiveWorkerId,
    distilledId: distilled.id,
    proofSource: proof.proofSource,
    recordedAt: note.recordedAt || nowIso,
    cue: String(note.cue || (distilled ? distilled.cue : '')),
    note: String(note.note || (distilled ? distilled.note : '')),
    tags: Array.isArray(note.tags) ? note.tags : (distilled ? distilled.tags : []),
    files: Array.isArray(note.files) ? note.files : (distilled ? distilled.files : []),
    events: sanitizeStagedEvents(note.events),
    stagedAt: nowIso,
  };

  const nextLines = [...existing, stagedRow].map((r) => JSON.stringify(r)).join('\n') + '\n';
  writeTextAtomic(targetStaging, nextLines);
  return {
    ok: true,
    stageId,
    runId: effectiveRunId,
    sessionId: effectiveSessionId,
    proofSource: proof.proofSource,
    stagingPath: targetStaging,
    stagedCountForRun: usedForRun + 1,
    stagedCountForSession: usedForSession + 1,
  };
}

export function clearStagedWorkerNotes(stagingPath, processedIds = null) {
  if (!stagingPath || !fs.existsSync(stagingPath)) return { ok: true, remaining: 0 };
  if (hasSymlinkAncestor(stagingPath)) {
    throw new Error(`SYMLINK_GUARD: stagingPath traverses symlink: ${stagingPath}`);
  }
  if (!processedIds) {
    writeTextAtomic(stagingPath, '');
    return { ok: true, remaining: 0 };
  }
  const dropSet = processedIds instanceof Set ? processedIds : new Set(processedIds);
  const existing = readStagedWorkerNotes(stagingPath);
  const remaining = existing.filter((r) => !dropSet.has(r.stageId || r.rawId));
  const content = remaining.length > 0 ? `${remaining.map((r) => JSON.stringify(r)).join('\n')}\n` : '';
  writeTextAtomic(stagingPath, content);
  return { ok: true, remaining: remaining.length };
}

// ---------------------------------------------------------------------------
// Canonical L3 Persistence (Zero-loss append-before-remove archive + Atomic HMAC rewrite)
// ---------------------------------------------------------------------------

function readVerifiedL3Cards(l3Path, hmacKey, contracts) {
  if (!l3Path || !fs.existsSync(l3Path)) return [];
  if (hasSymlinkAncestor(l3Path)) {
    throw new Error(`SYMLINK_GUARD: l3Path traverses symlink: ${l3Path}`);
  }
  const raw = fs.readFileSync(l3Path, 'utf8');
  const cards = [];
  for (const line of raw.split(/\r?\n/)) {
    const t = line.trim();
    if (!t) continue;
    const obj = JSON.parse(t);
    if (contracts && typeof contracts.verifyMemoryRow === 'function' && hmacKey) {
      if (!contracts.verifyMemoryRow(obj, hmacKey)) {
        throw new Error(`HMAC_TAMPER: invalid signature in ${l3Path} for card ${obj.id || 'unknown'}`);
      }
    }
    cards.push({ ...obj, _layer: 'L3' });
  }
  return cards;
}

function fitCardTo768Bytes(card, { memCurator, contracts, hmacKey, kid = 'k1' }) {
  const base = {};
  const allowedKeys = [
    'id', 'kind', 'class', 'cue', 'do', 'note',
    'files', 'syms', 'fps', 'ofps', 'tags', 'dirs',
    'sev', 'trust', 'b', 'module', 'adrPath', 'adrRef',
    'adrQuote', 'symPin', 'testPin', 'psid', 'pfile',
    'pcanary', 'rotationEpoch', 'prole', 'pprov',
  ];
  for (const k of allowedKeys) {
    if (card[k] !== undefined) {
      base[k] = Array.isArray(card[k]) ? [...card[k]] : card[k];
    }
  }
  if (base.b === undefined) base.b = 0;
  if (Array.isArray(base.files)) base.files = [...new Set(base.files.map(cleanFilePath).filter(Boolean))].slice(0, 8);
  if (Array.isArray(base.tags)) base.tags = [...new Set(base.tags.map(cleanTag).filter(Boolean))];
  if (typeof base.cue === 'string') base.cue = base.cue.replace(/[^\x20-\x7e]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 180);
  if (typeof base.note === 'string') base.note = base.note.replace(/[^\x20-\x7e]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 160);
  if (base.note === '') delete base.note;

  const tryCurateAndSign = (obj) => {
    const curated = memCurator.curateCandidate(obj, { requireBaselineZero: true });
    if (!curated.ok) return { ok: false, reason: curated.reason };
    const signed = contracts.signMemoryRow(curated.card, hmacKey, kid);
    const line = JSON.stringify(signed);
    if (Buffer.byteLength(line, 'utf8') > CARD_MAX_BYTES) {
      return { ok: false, reason: 'card_oversize' };
    }
    return { ok: true, card: signed, line };
  };

  let attempt = tryCurateAndSign(base);
  if (attempt.ok) return attempt;

  const trimmed = { ...base };
  if (trimmed.note && trimmed.note.length > 80) trimmed.note = trimmed.note.slice(0, 80);
  attempt = tryCurateAndSign(trimmed);
  if (attempt.ok) return attempt;

  delete trimmed.note;
  attempt = tryCurateAndSign(trimmed);
  if (attempt.ok) return attempt;

  if (Array.isArray(trimmed.tags) && trimmed.tags.length > 8) {
    const metaTags = trimmed.tags.filter((t) => t.startsWith('wn:') || t.startsWith('c3:'));
    const plainTags = trimmed.tags.filter((t) => !t.startsWith('wn:') && !t.startsWith('c3:')).slice(0, 4);
    trimmed.tags = [...plainTags, ...metaTags];
  }
  if (Array.isArray(trimmed.files) && trimmed.files.length > 4) {
    trimmed.files = trimmed.files.slice(0, 4);
  }
  if (typeof trimmed.cue === 'string' && trimmed.cue.length > 140) {
    trimmed.cue = trimmed.cue.slice(0, 140);
  }
  return tryCurateAndSign(trimmed);
}

function appendArchivedCardsAtomic(archivePath, newlyArchived) {
  if (!archivePath || !Array.isArray(newlyArchived) || newlyArchived.length === 0) return;
  if (hasSymlinkAncestor(archivePath)) {
    throw new Error(`SYMLINK_GUARD: archivePath traverses symlink: ${archivePath}`);
  }
  const existingRaw = fs.existsSync(archivePath) ? fs.readFileSync(archivePath, 'utf8') : '';
  const prefix = existingRaw ? (existingRaw.endsWith('\n') ? existingRaw : `${existingRaw}\n`) : '';
  const added = newlyArchived.map((c) => JSON.stringify(c)).join('\n') + '\n';
  writeTextAtomic(archivePath, `${prefix}${added}`);
}

function persistCanonicalShelfAtomic({ activeCards, archivedCards, l3Path, archivePath, hmacKey, mods }) {
  if (hasSymlinkAncestor(l3Path)) {
    throw new Error(`SYMLINK_GUARD: l3Path traverses symlink: ${l3Path}`);
  }
  const { memCurator, contracts } = mods;
  const signedLines = [];
  const signedCards = [];

  for (const card of activeCards) {
    if (card._unmodified && card.hmac && contracts.verifyMemoryRow(card, hmacKey)) {
      const clean = { ...card };
      delete clean._layer;
      delete clean._unmodified;
      const line = JSON.stringify(clean);
      signedLines.push(line);
      signedCards.push(clean);
      continue;
    }
    const fitted = fitCardTo768Bytes(card, { memCurator, contracts, hmacKey });
    if (!fitted.ok) {
      throw new Error(`CANONICAL_PERSIST_CURATE_FAILED (${card.id}): ${fitted.reason}`);
    }
    signedLines.push(fitted.line);
    signedCards.push(fitted.card);
  }

  if (Array.isArray(archivedCards) && archivedCards.length > 0) {
    appendArchivedCardsAtomic(archivePath, archivedCards);
  }
  const content = signedLines.length > 0 ? `${signedLines.join('\n')}\n` : '';
  writeTextAtomic(l3Path, content);
  return signedCards;
}

// ---------------------------------------------------------------------------
// Hub Verify & Merge Gate (C2, C3)
// ---------------------------------------------------------------------------

function makeWorkerNoteCardId(cue, distilledId) {
  const hash = crypto.createHash('sha1').update(`${distilledId || ''}|${cue}`, 'utf8').digest('hex').slice(0, 10);
  return `mk-wn-${hash}`;
}

export function verifyWorkerNoteForHub(rawNote, {
  activeCards = [],
  runCounts = new Map(),
  sessionCounts = new Map(),
  maxPerRun = MAX_WORKER_NOTES_PER_RUN,
  dedupThreshold = DEFAULT_DEDUP_JACCARD_THRESHOLD,
  memCurator = null,
  hookCandidates = null,
  nowIso = new Date().toISOString(),
} = {}) {
  if (!rawNote || typeof rawNote !== 'object') {
    return { action: 'reject', reason: 'note_not_object', category: 'invalid' };
  }
  const effectiveMaxPerRun = clampWorkerNotesPerRun(maxPerRun);
  const runId = String(rawNote.runId || 'default-run').trim();
  const sessionKey = String(rawNote.sessionId || (rawNote.workerId ? `worker:${rawNote.workerId}` : '') || '').trim();

  const used = runCounts.get(runId) || 0;
  if (used >= effectiveMaxPerRun) {
    return { action: 'reject', reason: 'per_run_note_cap_exceeded', category: 'capped', runId };
  }
  if (sessionKey) {
    const usedSession = sessionCounts.get(sessionKey) || 0;
    if (usedSession >= effectiveMaxPerRun) {
      return { action: 'reject', reason: 'per_run_note_cap_exceeded', category: 'capped', capScope: 'session', runId, sessionId: sessionKey };
    }
  }

  const security = scanWorkerNoteSecurity(rawNote, { memCurator });
  if (!security.ok) {
    return {
      action: 'reject',
      reason: security.reason,
      category: 'security',
      blockedCategory: security.blockedCategory,
      hadInvisible: security.hadInvisible,
      cliSecretRedacted: security.cliSecretRedacted,
    };
  }

  const proof = verifyWorkerNoteProof(rawNote, { hookCandidates });
  if (!proof.ok) {
    return {
      action: 'reject',
      reason: proof.reason,
      category: 'unproven',
      proofSource: proof.proofSource,
    };
  }

  const distilled = proof.distilled;
  const cue = security.cleanedCue;
  const noteText = security.cleanedNote;
  const recordedAt = rawNote.recordedAt && !Number.isNaN(Date.parse(rawNote.recordedAt))
    ? new Date(rawNote.recordedAt).toISOString()
    : nowIso;
  const files = [...new Set([
    ...(Array.isArray(rawNote.files) ? rawNote.files : []),
    ...(Array.isArray(distilled.files) ? distilled.files : []),
  ].map(cleanFilePath).filter(Boolean))].slice(0, 8);
  const rawUserTags = [...new Set([
    ...(Array.isArray(rawNote.tags) ? rawNote.tags : []),
  ].map(cleanTag).filter(Boolean))];

  const cardId = makeWorkerNoteCardId(cue, distilled.id);
  const candidate = {
    id: cardId,
    kind: rawNote.kind === 'decision' || rawNote.kind === 'recipe' ? rawNote.kind : 'trap',
    class: `mk-worker-note:${cardId}`,
    cue,
    ...(noteText ? { note: noteText } : {}),
    files,
    fps: Array.isArray(distilled.fps) ? distilled.fps.slice(0, 6) : [],
    tags: setWorkerMetaTags(rawUserTags, {
      distilledId: distilled.id,
      confirmations: 1,
      recordedAt,
      runId,
    }),
    sev: 1.8,
    trust: 0.9,
    b: 0,
    _layer: 'L3',
    _distilledId: distilled.id,
    _proofSource: proof.proofSource,
    _recordedAt: recordedAt,
    _confirmations: 1,
  };

  const isExplicitSupersede = SUPERSESSION_CUE_RE.test(candidate.cue);
  const exactMatch = activeCards.find((existing) => {
    if (!existing || existing._layer !== 'L3') return false;
    const meta = hydrateWorkerCardMeta(existing);
    const jac = cueJaccard(existing.cue || '', candidate.cue);
    if (isExplicitSupersede && jac < 0.9) return false;
    if (meta.distilledId && meta.distilledId === distilled.id && jac >= 0.4) return true;
    return jac >= dedupThreshold;
  });

  if (exactMatch) {
    const protectedTarget = isProtectedCard(exactMatch);
    return {
      action: 'dedup',
      reason: protectedTarget ? 'protected_card_immutable' : 'lexical_or_distilled_duplicate',
      mergedIntoId: exactMatch.id,
      protectedTarget,
      proofSource: proof.proofSource,
      candidate,
      security,
    };
  }

  const supMatches = findSupersessionCandidates(candidate, activeCards, { max: 2, minScore: 0.35 });
  const supersededIds = [];
  if (supMatches.length > 0 && isExplicitSupersede) {
    const topTarget = activeCards.find((c) => c.id === supMatches[0].id);
    if (topTarget && !isProtectedCard(topTarget)) {
      supersededIds.push(topTarget.id);
      candidate.tags = setWorkerMetaTags(rawUserTags, {
        distilledId: distilled.id,
        confirmations: 1,
        supersedes: supersededIds,
        recordedAt,
        runId,
      });
    }
  }

  return {
    action: 'accept',
    reason: null,
    candidate,
    supersededIds,
    security,
    proofSource: proof.proofSource,
    runId,
    sessionKey,
  };
}

export function verifyAndMergeWorkerNotes({
  notes = [],
  mkDir = process.cwd(),
  l3Path = null,
  archivePath = null,
  hmacKey = null,
  role = 'hub',
  env = process.env,
  maxPerRun = MAX_WORKER_NOTES_PER_RUN,
  dedupThreshold = DEFAULT_DEDUP_JACCARD_THRESHOLD,
  maxInactiveDays = DEFAULT_STALE_INACTIVE_DAYS,
  hookCandidates = null,
  nowMs = Date.now(),
  dryRun = false,
  mods = null,
} = {}) {
  const roleCheck = assertHubWriterRole(role, { env });
  if (!roleCheck.ok) {
    return { ok: false, reason: roleCheck.reason, role: roleCheck.role };
  }
  if (!mods || !mods.memCurator || !mods.contracts) {
    return { ok: false, reason: 'BEDROCK_MODULES_REQUIRED' };
  }

  const effectiveMaxPerRun = clampWorkerNotesPerRun(maxPerRun);
  const paths = resolveWorkerNotePaths(mkDir);
  const targetL3 = path.resolve(String(l3Path || paths.l3Path));
  const targetArchive = path.resolve(String(archivePath || paths.archivePath));
  if (!hmacKey) {
    return { ok: false, reason: 'HMAC_KEY_REQUIRED' };
  }

  const existingL3 = readVerifiedL3Cards(targetL3, hmacKey, mods.contracts).map((c) => ({
    ...c,
    _unmodified: true,
  }));

  const workingActive = [...existingL3];
  const newlyArchived = [];
  const runCounts = new Map();
  const sessionCounts = new Map();
  const rejections = [];
  const quarantined = [];

  let accepted = 0;
  let deduped = 0;
  let mutatedDedup = 0;
  let rejectedSecurity = 0;
  let rejectedUnproven = 0;
  let rejectedCapped = 0;
  let superseded = 0;
  let archivedStale = 0;

  const nowIso = new Date(nowMs).toISOString();

  for (const rawNote of (Array.isArray(notes) ? notes : [])) {
    let decision;
    try {
      decision = verifyWorkerNoteForHub(rawNote, {
        activeCards: workingActive,
        runCounts,
        sessionCounts,
        maxPerRun: effectiveMaxPerRun,
        dedupThreshold,
        memCurator: mods.memCurator,
        hookCandidates,
        nowIso,
      });
    } catch (err) {
      const errMsg = String(err && err.message ? err.message : err).slice(0, 160);
      const rawId = rawNote && typeof rawNote === 'object' && (rawNote.rawId || rawNote.stageId)
        ? String(rawNote.rawId || rawNote.stageId)
        : null;
      quarantined.push({ rawId, reason: `poison_note_error:${errMsg}`, note: rawNote });
      rejections.push({ rawId, category: 'quarantined', reason: `poison_note_error:${errMsg}` });
      continue;
    }

    if (decision.action === 'reject') {
      if (decision.category === 'security') rejectedSecurity += 1;
      else if (decision.category === 'unproven') rejectedUnproven += 1;
      else if (decision.category === 'capped') rejectedCapped += 1;
      rejections.push({
        rawId: rawNote && (rawNote.rawId || rawNote.stageId) ? String(rawNote.rawId || rawNote.stageId) : null,
        category: decision.category,
        reason: decision.reason,
      });
      continue;
    }

    if (decision.action === 'dedup') {
      const target = workingActive.find((c) => c.id === decision.mergedIntoId);
      if (target && !isProtectedCard(target)) {
        const meta = hydrateWorkerCardMeta(target);
        const nextConf = meta.confirmations + 1;
        const mergedTags = setWorkerMetaTags(
          [...(Array.isArray(target.tags) ? target.tags : []), ...(Array.isArray(decision.candidate.tags) ? decision.candidate.tags : [])],
          {
            distilledId: meta.distilledId,
            confirmations: nextConf,
            supersedes: meta.supersedes,
            recordedAt: meta.recordedAt,
            eventAt: meta.eventAt,
            runId: meta.runId,
          },
        );
        target.tags = mergedTags;
        target._unmodified = false;
        mutatedDedup += 1;
      }
      deduped += 1;
      continue;
    }

    const cand = decision.candidate;
    if (workingActive.some((c) => c.id === cand.id)) {
      const suffix = crypto.createHash('sha1').update(`${cand.id}|${workingActive.length}|${nowIso}`).digest('hex').slice(0, 4);
      cand.id = `${cand.id}-${suffix}`.slice(0, 48);
      cand.class = `mk-worker-note:${cand.id}`;
    }

    const fitCheck = fitCardTo768Bytes(cand, { memCurator: mods.memCurator, contracts: mods.contracts, hmacKey });
    if (!fitCheck.ok) {
      rejectedSecurity += 1;
      rejections.push({
        rawId: rawNote && (rawNote.rawId || rawNote.stageId) ? String(rawNote.rawId || rawNote.stageId) : null,
        category: 'curator_reject',
        reason: fitCheck.reason,
      });
      continue;
    }

    for (const supId of (decision.supersededIds || [])) {
      const idx = workingActive.findIndex((c) => c.id === supId);
      if (idx >= 0 && !isProtectedCard(workingActive[idx])) {
        const [oldCard] = workingActive.splice(idx, 1);
        const cleanOld = { ...oldCard };
        delete cleanOld._layer;
        delete cleanOld._unmodified;
        newlyArchived.push({
          ...cleanOld,
          archiveReason: 'superseded',
          supersededBy: cand.id,
          archivedAt: nowIso,
        });
        superseded += 1;
      }
    }

    cand._unmodified = false;
    workingActive.push(cand);
    runCounts.set(decision.runId, (runCounts.get(decision.runId) || 0) + 1);
    if (decision.sessionKey) {
      sessionCounts.set(decision.sessionKey, (sessionCounts.get(decision.sessionKey) || 0) + 1);
    }
    accepted += 1;
  }

  // Gate 6: Activity-relative staleness archival (>60d inactive, never touching protected cards)
  const finalActive = [];
  for (const card of workingActive) {
    if (!isProtectedCard(card)) {
      const meta = hydrateWorkerCardMeta(card);
      const cardTs = card._recordedAt || meta.recordedAt || meta.eventAt;
      if (cardTs && isArchivableByActivity(cardTs, nowMs, { maxInactiveDays })) {
        const cleanOld = { ...card };
        delete cleanOld._layer;
        delete cleanOld._unmodified;
        delete cleanOld._distilledId;
        delete cleanOld._proofSource;
        delete cleanOld._recordedAt;
        delete cleanOld._confirmations;
        newlyArchived.push({
          ...cleanOld,
          archiveReason: 'stale_inactive_60d',
          archivedAt: nowIso,
        });
        archivedStale += 1;
        continue;
      }
    }
    finalActive.push(card);
  }

  const hasMutations = accepted > 0 || mutatedDedup > 0 || superseded > 0 || archivedStale > 0;
  let persistedCards = finalActive;
  if (!dryRun && hasMutations) {
    persistedCards = persistCanonicalShelfAtomic({
      activeCards: finalActive,
      archivedCards: newlyArchived,
      l3Path: targetL3,
      archivePath: targetArchive,
      hmacKey,
      mods,
    });
  }

  return {
    ok: true,
    dryRun: Boolean(dryRun),
    accepted,
    deduped,
    rejectedSecurity,
    rejectedUnproven,
    rejectedCapped,
    superseded,
    archivedStale,
    quarantinedCount: quarantined.length,
    quarantined,
    activeCount: persistedCards.length,
    archivedCount: newlyArchived.length,
    activeCards: persistedCards,
    archivedCards: newlyArchived,
    rejections,
  };
}

export function ingestStagedWorkerNotes({
  mkDir = process.cwd(),
  stagingPath = null,
  quarantinePath = null,
  l3Path = null,
  archivePath = null,
  hmacKey = null,
  role = 'hub',
  env = process.env,
  maxPerRun = MAX_WORKER_NOTES_PER_RUN,
  dedupThreshold = DEFAULT_DEDUP_JACCARD_THRESHOLD,
  maxInactiveDays = DEFAULT_STALE_INACTIVE_DAYS,
  hookCandidates = null,
  nowMs = Date.now(),
  dryRun = false,
  mods = null,
} = {}) {
  const roleCheck = assertHubWriterRole(role, { env });
  if (!roleCheck.ok) {
    return { ok: false, reason: roleCheck.reason, role: roleCheck.role };
  }
  const paths = resolveWorkerNotePaths(mkDir);
  const targetStaging = path.resolve(String(stagingPath || paths.stagingPath));
  const targetQuarantine = path.resolve(String(quarantinePath || paths.quarantinePath));
  const { valid: staged, malformed } = readStagedWorkerNotesDetailed(targetStaging);
  const nowIso = new Date(nowMs).toISOString();

  let key = hmacKey;
  if (!key) {
    key = ensureL3HmacKey(paths.hmacKeyPath, { createIfMissing: !dryRun }) || crypto.randomBytes(32).toString('hex');
  }

  const res = verifyAndMergeWorkerNotes({
    notes: staged,
    mkDir,
    l3Path: l3Path || paths.l3Path,
    archivePath: archivePath || paths.archivePath,
    hmacKey: key,
    role: roleCheck.role,
    env,
    maxPerRun,
    dedupThreshold,
    maxInactiveDays,
    hookCandidates,
    nowMs,
    dryRun,
    mods,
  });

  const toQuarantine = [
    ...malformed.map((m) => ({ reason: m.reason, raw: m.raw })),
    ...(Array.isArray(res.quarantined) ? res.quarantined.map((q) => ({ rawId: q.rawId, reason: q.reason })) : []),
  ];
  if (!dryRun && toQuarantine.length > 0) {
    quarantineStagedNotesAtomic(targetQuarantine, toQuarantine, nowIso);
  }
  if (res.ok && !dryRun && (staged.length > 0 || malformed.length > 0)) {
    const processedIds = new Set(staged.map((s) => s.stageId || s.rawId));
    clearStagedWorkerNotes(targetStaging, processedIds);
  }
  return {
    ...res,
    stagedRead: staged.length,
    malformedCount: malformed.length,
    quarantinedCount: toQuarantine.length,
    quarantinePath: toQuarantine.length > 0 ? targetQuarantine : null,
  };
}

// ---------------------------------------------------------------------------
// Auto-REM Stage 2 Semantic Consolidation (injectable consolidator, fail-closed)
// ---------------------------------------------------------------------------

export async function runAutoRemConsolidation({
  mkDir = process.cwd(),
  l3Path = null,
  archivePath = null,
  hmacKey = null,
  shelf = null,
  role = 'dream',
  env = process.env,
  enabled = false,
  live = false,
  model = 'claude-haiku-5-5',
  killPath = null,
  semanticConsolidator = null,
  dryRun = false,
  mods = null,
  nowMs = Date.now(),
} = {}) {
  const roleCheck = assertHubWriterRole(role, { env });
  if (!roleCheck.ok) {
    return { ok: false, reason: roleCheck.reason, remRan: false, mode: 'role-refused', merged: [], superseded: [], rejectedProposals: [] };
  }
  if (!mods || !mods.memDream || !mods.memCurator || !mods.contracts) {
    return { ok: false, reason: 'BEDROCK_MODULES_REQUIRED', remRan: false, mode: 'missing-mods', merged: [], superseded: [], rejectedProposals: [] };
  }

  const paths = resolveWorkerNotePaths(mkDir);
  const targetL3 = path.resolve(String(l3Path || paths.l3Path));
  const targetArchive = path.resolve(String(archivePath || paths.archivePath));
  const kPath = killPath || paths.killPath;

  if (!mods.memKill || typeof mods.memKill.isMemoryKilled !== 'function') {
    return {
      ok: false,
      killed: true,
      remRan: false,
      mode: 'rem-failed-closed-kill-check',
      remFallbackReason: 'kill_switch_unavailable',
      model,
      merged: [],
      superseded: [],
      rejectedProposals: [],
      costUsd: 0,
    };
  }
  let isKilled = true;
  try {
    isKilled = Boolean(mods.memKill.isMemoryKilled({ repoRoot: mkDir, killPath: kPath }));
  } catch (err) {
    return {
      ok: false,
      killed: true,
      remRan: false,
      mode: 'rem-failed-closed-kill-check',
      remFallbackReason: `kill_switch_error:${String(err && err.message ? err.message : err).slice(0, 120)}`,
      model,
      merged: [],
      superseded: [],
      rejectedProposals: [],
      costUsd: 0,
    };
  }
  if (isKilled) {
    return {
      ok: true,
      killed: true,
      remRan: false,
      mode: 'killed',
      remFallbackReason: 'memory_killed',
      model,
      merged: [],
      superseded: [],
      rejectedProposals: [],
      costUsd: 0,
    };
  }

  const lockedModel = mods.memDream.assertDreamModel(model);

  if (!enabled) {
    return {
      ok: true,
      killed: false,
      remRan: false,
      mode: 'nrem-only-zero-cost',
      remFallbackReason: 'rem_disabled',
      model: lockedModel,
      merged: [],
      superseded: [],
      rejectedProposals: [],
      costUsd: 0,
    };
  }

  const consolidatorFn = typeof semanticConsolidator === 'function' ? semanticConsolidator : null;
  if (!consolidatorFn) {
    return {
      ok: true,
      killed: false,
      remRan: false,
      mode: 'rem-failed-closed-to-nrem',
      remFallbackReason: 'no_consolidator_configured',
      model: lockedModel,
      merged: [],
      superseded: [],
      rejectedProposals: [],
      costUsd: 0,
    };
  }

  const effectiveKey = hmacKey || (fs.existsSync(paths.hmacKeyPath) ? fs.readFileSync(paths.hmacKeyPath, 'utf8').trim() : null);
  if (!effectiveKey) {
    return {
      ok: true,
      killed: false,
      remRan: false,
      mode: 'rem-failed-closed-to-nrem',
      remFallbackReason: 'hmac_key_missing',
      model: lockedModel,
      merged: [],
      superseded: [],
      rejectedProposals: [],
      costUsd: 0,
    };
  }

  const l3DiskCards = readVerifiedL3Cards(targetL3, effectiveKey, mods.contracts).map((c) => ({ ...c, _unmodified: true }));
  if (l3DiskCards.length < 2) {
    return {
      ok: true,
      killed: false,
      remRan: false,
      mode: 'nrem-only-zero-cost',
      remFallbackReason: 'insufficient_l3_cards',
      model: lockedModel,
      merged: [],
      superseded: [],
      rejectedProposals: [],
      activeCount: l3DiskCards.length,
      costUsd: 0,
    };
  }

  const allShelfCards = shelf && Array.isArray(shelf.cards) ? shelf.cards : l3DiskCards;
  const nonL3Ids = new Set(allShelfCards.filter((c) => c && c._layer !== 'L3').map((c) => c.id));

  let proposalResult;
  try {
    proposalResult = await consolidatorFn({
      model: lockedModel,
      cards: l3DiskCards,
      allCards: allShelfCards,
      killPath: kPath,
    });
  } catch (err) {
    return {
      ok: true,
      killed: false,
      remRan: false,
      mode: 'rem-failed-closed-to-nrem',
      remFallbackReason: `consolidator_error:${String(err && err.message ? err.message : err).slice(0, 120)}`,
      model: lockedModel,
      merged: [],
      superseded: [],
      rejectedProposals: [],
      activeCount: l3DiskCards.length,
      costUsd: 0,
    };
  }

  if (!proposalResult || typeof proposalResult !== 'object') {
    return {
      ok: true,
      killed: false,
      remRan: false,
      mode: 'rem-failed-closed-to-nrem',
      remFallbackReason: 'malformed_consolidator_output',
      model: lockedModel,
      merged: [],
      superseded: [],
      rejectedProposals: [],
      activeCount: l3DiskCards.length,
      costUsd: 0,
    };
  }

  const mergesIn = Array.isArray(proposalResult.merges) ? proposalResult.merges : [];
  const supersessionsIn = Array.isArray(proposalResult.supersessions) ? proposalResult.supersessions : [];
  const costUsd = Number.isFinite(Number(proposalResult.costUsd)) && Number(proposalResult.costUsd) >= 0
    ? Number(proposalResult.costUsd)
    : 0;

  const byId = new Map(l3DiskCards.map((c) => [c.id, c]));
  const retiredIds = new Set();
  const newlyArchived = [];
  const merged = [];
  const superseded = [];
  const rejectedProposals = [];
  const nowIso = new Date(nowMs).toISOString();

  for (const m of mergesIn) {
    if (!m || typeof m !== 'object') continue;
    const dupeId = String(m.duplicateId || '').trim();
    const canonId = String(m.canonicalId || '').trim();
    if (!dupeId || !canonId || dupeId === canonId) {
      rejectedProposals.push({ kind: 'merge', duplicateId: dupeId, canonicalId: canonId, reason: 'invalid_pair' });
      continue;
    }
    if (nonL3Ids.has(dupeId) || nonL3Ids.has(canonId)) {
      rejectedProposals.push({ kind: 'merge', duplicateId: dupeId, canonicalId: canonId, reason: 'l1_l2_immutable' });
      continue;
    }
    const dupe = byId.get(dupeId);
    const canon = byId.get(canonId);
    if (!dupe || !canon || retiredIds.has(dupeId) || retiredIds.has(canonId)) {
      rejectedProposals.push({ kind: 'merge', duplicateId: dupeId, canonicalId: canonId, reason: 'card_missing_or_retired' });
      continue;
    }
    if (isProtectedCard(dupe) || isProtectedCard(canon)) {
      rejectedProposals.push({ kind: 'merge', duplicateId: dupeId, canonicalId: canonId, reason: 'protected_card_immutable' });
      continue;
    }

    const nextCue = typeof m.mergedCue === 'string' && m.mergedCue.trim() ? m.mergedCue.trim() : canon.cue;
    const nextNote = typeof m.mergedNote === 'string' && m.mergedNote.trim() ? m.mergedNote.trim() : (canon.note || '');
    const sec = scanWorkerNoteSecurity(
      { cue: nextCue, note: nextNote, tags: [...(canon.tags || []), ...(dupe.tags || []), ...(Array.isArray(m.extraTags) ? m.extraTags : [])], files: [...(canon.files || []), ...(dupe.files || [])] },
      { memCurator: mods.memCurator },
    );
    if (!sec.ok) {
      rejectedProposals.push({ kind: 'merge', duplicateId: dupeId, canonicalId: canonId, reason: sec.reason });
      continue;
    }

    const canonMeta = hydrateWorkerCardMeta(canon);
    const dupeMeta = hydrateWorkerCardMeta(dupe);
    const combinedConf = canonMeta.confirmations + dupeMeta.confirmations;
    const combinedUserTags = [
      ...(Array.isArray(canon.tags) ? canon.tags : []),
      ...(Array.isArray(dupe.tags) ? dupe.tags : []),
      ...(Array.isArray(m.extraTags) ? m.extraTags : []),
    ];
    const combinedFiles = [...new Set([
      ...(Array.isArray(canon.files) ? canon.files : []),
      ...(Array.isArray(dupe.files) ? dupe.files : []),
      ...(Array.isArray(m.extraFiles) ? m.extraFiles : []),
    ].map(cleanFilePath).filter(Boolean))].slice(0, 8);

    const updatedCanon = {
      ...canon,
      cue: sec.cleanedCue,
      ...(sec.cleanedNote ? { note: sec.cleanedNote } : {}),
      files: combinedFiles,
      tags: setWorkerMetaTags(combinedUserTags, {
        distilledId: canonMeta.distilledId,
        confirmations: combinedConf,
        supersedes: canonMeta.supersedes,
        recordedAt: canonMeta.recordedAt || nowIso,
        eventAt: canonMeta.eventAt,
        runId: canonMeta.runId,
      }),
      _unmodified: false,
    };

    const fit = fitCardTo768Bytes(updatedCanon, { memCurator: mods.memCurator, contracts: mods.contracts, hmacKey: effectiveKey });
    if (!fit.ok) {
      rejectedProposals.push({ kind: 'merge', duplicateId: dupeId, canonicalId: canonId, reason: fit.reason });
      continue;
    }

    byId.set(canonId, updatedCanon);
    retiredIds.add(dupeId);
    const cleanDupe = { ...dupe };
    delete cleanDupe._layer;
    delete cleanDupe._unmodified;
    newlyArchived.push({
      ...cleanDupe,
      archiveReason: 'rem_semantic_merge',
      mergedInto: canonId,
      remReason: String(m.reason || 'semantic-near-duplicate').slice(0, 120),
      archivedAt: nowIso,
    });
    merged.push({ duplicateId: dupeId, canonicalId: canonId, reason: String(m.reason || 'semantic-near-duplicate') });
  }

  for (const s of supersessionsIn) {
    if (!s || typeof s !== 'object') continue;
    const olderId = String(s.olderId || '').trim();
    const newerId = String(s.newerId || '').trim();
    if (!olderId || !newerId || olderId === newerId) {
      rejectedProposals.push({ kind: 'supersede', olderId, newerId, reason: 'invalid_pair' });
      continue;
    }
    if (nonL3Ids.has(olderId) || nonL3Ids.has(newerId)) {
      rejectedProposals.push({ kind: 'supersede', olderId, newerId, reason: 'l1_l2_immutable' });
      continue;
    }
    const older = byId.get(olderId);
    const newer = byId.get(newerId);
    if (!older || !newer || retiredIds.has(olderId) || retiredIds.has(newerId)) {
      rejectedProposals.push({ kind: 'supersede', olderId, newerId, reason: 'card_missing_or_retired' });
      continue;
    }
    if (isProtectedCard(older) || isProtectedCard(newer)) {
      rejectedProposals.push({ kind: 'supersede', olderId, newerId, reason: 'protected_card_immutable' });
      continue;
    }

    const newerMeta = hydrateWorkerCardMeta(newer);
    const updatedNewer = {
      ...newer,
      tags: setWorkerMetaTags(newer.tags, {
        distilledId: newerMeta.distilledId,
        confirmations: newerMeta.confirmations,
        supersedes: [...new Set([...newerMeta.supersedes, olderId])],
        recordedAt: newerMeta.recordedAt || nowIso,
        eventAt: newerMeta.eventAt,
        runId: newerMeta.runId,
      }),
      _unmodified: false,
    };
    const fit = fitCardTo768Bytes(updatedNewer, { memCurator: mods.memCurator, contracts: mods.contracts, hmacKey: effectiveKey });
    if (!fit.ok) {
      rejectedProposals.push({ kind: 'supersede', olderId, newerId, reason: fit.reason });
      continue;
    }
    byId.set(newerId, updatedNewer);
    retiredIds.add(olderId);
    const cleanOlder = { ...older };
    delete cleanOlder._layer;
    delete cleanOlder._unmodified;
    newlyArchived.push({
      ...cleanOlder,
      archiveReason: 'rem_superseded',
      supersededBy: newerId,
      remReason: String(s.reason || 'semantic-supersession').slice(0, 120),
      archivedAt: nowIso,
    });
    superseded.push({ olderId, newerId, reason: String(s.reason || 'semantic-supersession') });
  }

  const finalActive = [];
  for (const c of l3DiskCards) {
    if (retiredIds.has(c.id)) continue;
    finalActive.push(byId.get(c.id));
  }

  if (!dryRun && (merged.length > 0 || superseded.length > 0)) {
    persistCanonicalShelfAtomic({
      activeCards: finalActive,
      archivedCards: newlyArchived,
      l3Path: targetL3,
      archivePath: targetArchive,
      hmacKey: effectiveKey,
      mods,
    });
  }

  return {
    ok: true,
    killed: false,
    remRan: true,
    mode: live ? 'live-haiku-auto-rem' : 'custom-auto-rem',
    remFallbackReason: null,
    model: lockedModel,
    merged,
    superseded,
    rejectedProposals,
    activeCount: finalActive.length,
    archivedCount: newlyArchived.length,
    costUsd,
  };
}

// ---------------------------------------------------------------------------
// Memory 2.0 Door 2 Folds 1-7 (Pure JS, $0 Local, Vendor-Neutral, Pure ASCII)
// ---------------------------------------------------------------------------

const CODE_TEST_EXT_RE = /\.(?:[cm]?[jt]sx?|py)$/i;
const TEST_DIRS = new Set(['test', 'tests', '__tests__', 'spec', 'specs']);
const DOC_ONLY_FILE_RE = /\.(?:md|txt|rst)$/i;
const TRIVIAL_TYPO_ERR_RE = /\b(?:SyntaxError|IndentationError|Unexpected\s+token|missing\s+(?:semicolon|bracket|paren)|typo)\b/i;
const SKIP_TAMPER_FALLBACK_RE = /\b(?:\.skip\s*\(|\.only\s*\(|@pytest\.mark\.(?:skip|xfail)|xit\s*\(|xdescribe\s*\(|test\.todo\s*\()|(?:\/\/|#)\s*(?:test|it|def\s+test_)/i;
const SKIP_TAMPER_COUNT_RE = /\b(?:\.skip\s*\(|\.only\s*\(|@pytest\.mark\.(?:skip|xfail)|xit\s*\(|xdescribe\s*\(|test\.todo\s*\()/gi;
const WEAKEN_ASSERT_FALLBACK_RE = /\b(?:toBeDefined\s*\(\)|toBeTruthy\s*\(\)|assert\s+True\b|expect\s*\(\s*true\s*\))/i;
const WEAKEN_ASSERT_COUNT_RE = /\b(?:toBeDefined\s*\(\)|toBeTruthy\s*\(\)|assert\s+True\b|expect\s*\(\s*true\s*\))/gi;
const ASSERT_CALL_COUNT_RE = /\b(?:assert(?:\.\w+)?|expect)\s*\(/g;
const TEST_CASE_COUNT_RE = /\b(?:test|it)\s*\(/g;
const TAMPER_ENDS_RE = /\bprocess\s*\.\s*(?:exit|abort|reallyExit)\s*\(|\bassert(?:\.\w+)?\s*=(?![=>])/g;
const ZERO_PASS_OR_SKIP_OUT_RE = /\b0\s+passed\b|\b[1-9]\d*\s+skipped\b/i;
const NOISE_FILE_RE = /\.(?:md|txt|rst|css|scss|svg|png|jpg|jpeg|webp)$/i;
const NOISE_EDIT_SUMMARY_RE = /^(?:fmt|format|formatting|lint|sort\s+imports|imports|fix\s+typo|typo|whitespace|comments?)$/i;
const STACK_TRACE_FILE_RE = /([A-Za-z0-9_./-]+\.(?:mjs|cjs|js|ts|tsx|jsx|py|go|rs))(?::\d+)?/g;
const OPPOSE_POS_RE = /\b(?:use|always|require|keep|do|enable|atomic\s+rename)\b/i;
const OPPOSE_NEG_RE = /\b(?:skip|never|avoid|disable|drop|remove|don'?t\s+use|without)\b/i;

const EDIT_TOOL_NAMES = new Set([
  'edit', 'edit_file', 'strreplace', 'str_replace', 'search_replace',
  'str_replace_editor', 'replace_file_content', 'replace_in_file',
  'apply_diff', 'patch_file', 'update_file', 'modify_file', 'file_edit',
]);
const WRITE_TOOL_NAMES = new Set([
  'write', 'write_file', 'write_to_file', 'create_file', 'file_write',
]);
const MULTIEDIT_TOOL_NAMES = new Set([
  'multiedit', 'multi_replace_file_content',
]);
const PATCH_TOOL_NAMES = new Set([
  'apply_patch', 'apply_freeform_patch', 'patch',
]);

const AUTO_STICKY_EXPANSIONS = [
  [/timeout|hung\s+up|keep-alive/i, ['sync socket hanging dropping', 'connection keeps closing timeout']],
  [/enoent|backslash|slash|windows/i, ['windows path slash missing file', 'deploy fails backslash error']],
  [/circular|stack|rangeerror|cache/i, ['cache infinite loop stack overflow', 'recursive cache crash']],
  [/trailing\s+comma|syntaxerror|parser|json/i, ['json extra comma crash', 'parser fails trailing comma']],
  [/ebusy|atomic\s+rename|lock/i, ['file lock busy collision', 'parallel worker write conflict']],
  [/expired\s+token|401|auth/i, ['auth token expired 401 retry', 'login session unauthorized error']],
  [/warm\s+ram|index|smooth-win/i, ['speed up search warm ram index', 'fast local index caching']],
];

function isTestCodeFile(filePath) {
  const norm = String(filePath || '').trim().replace(/\\/g, '/').replace(/^(\.\/)+/, '');
  if (!norm || !CODE_TEST_EXT_RE.test(norm)) return false;
  const lower = norm.toLowerCase();
  const parts = lower.split('/').filter(Boolean);
  const base = parts[parts.length - 1] || '';
  if (parts.slice(0, -1).some((d) => TEST_DIRS.has(d))) return true;
  if (/\.(?:test|spec)\.[cm]?[jt]sx?$/i.test(base)) return true;
  if (/^test_[^/]+\.py$/i.test(base) || /_test\.py$/i.test(base)) return true;
  return false;
}

function normalizeEditToolCall(payload) {
  const p = payload && typeof payload === 'object' ? payload : {};
  const tc = p.toolCall && typeof p.toolCall === 'object' ? p.toolCall : null;
  const tool = String(p.tool_name || p.toolName || (tc && (tc.name || tc.toolName)) || p.tool || '').trim();
  const toolLow = tool.toLowerCase();
  const args = (
    (p.tool_input && typeof p.tool_input === 'object' && p.tool_input)
    || (tc && tc.args && typeof tc.args === 'object' && tc.args)
    || (p.args && typeof p.args === 'object' && p.args)
    || (p.input && typeof p.input === 'object' && p.input)
    || {}
  );

  if (PATCH_TOOL_NAMES.has(toolLow)) {
    const rawPatch = String(args.patch ?? args.input ?? args.content ?? p.patch ?? '');
    const ops = [];
    for (const line of rawPatch.split(/\r?\n/)) {
      const m = /^\*\*\*\s+(?:Update|Add|Delete)\s+File:\s*(.+)$/.exec(line.trim());
      if (m && m[1]) ops.push({ filePath: m[1].trim() });
    }
    return {
      kind: 'patch_batch',
      tool,
      filePath: ops[0] ? ops[0].filePath : '',
      operations: ops,
    };
  }

  const filePath = String(
    args.file_path ?? args.path ?? args.Path ?? args.TargetFile ?? args.target_file ?? args.file ?? p.filePath ?? p.file ?? '',
  ).trim();

  if (MULTIEDIT_TOOL_NAMES.has(toolLow)) {
    const rawEdits = Array.isArray(args.edits) ? args.edits : (Array.isArray(args.Edits) ? args.Edits : []);
    const edits = rawEdits
      .filter((e) => e && typeof e === 'object')
      .map((e) => ({
        old_string: String(e.old_string ?? e.Target ?? e.TargetContent ?? e.old_str ?? ''),
        new_string: String(e.new_string ?? e.Replacement ?? e.ReplacementContent ?? e.new_str ?? ''),
      }));
    return {
      kind: 'multiedit',
      tool,
      filePath,
      edits,
      new_string: edits.map((e) => e.new_string).join('\n'),
    };
  }

  if (WRITE_TOOL_NAMES.has(toolLow)) {
    const content = String(args.content ?? args.Content ?? args.CodeContent ?? args.file_text ?? '');
    return { kind: 'write', tool, filePath, content, new_string: content, hasContent: true };
  }

  if (EDIT_TOOL_NAMES.has(toolLow)) {
    const oldStr = String(args.old_string ?? args.Target ?? args.TargetContent ?? args.old_str ?? '');
    const newStr = String(args.new_string ?? args.Replacement ?? args.ReplacementContent ?? args.new_str ?? '');
    return { kind: 'edit', tool, filePath, old_string: oldStr, new_string: newStr };
  }

  return { kind: 'other', tool, filePath };
}

function countMatches(text, re) {
  const m = String(text || '').match(re);
  return m ? m.length : 0;
}

function applyLiteralEdit(source, oldStr, newStr) {
  if (typeof oldStr !== 'string' || !oldStr || typeof newStr !== 'string') return null;
  const idx = source.indexOf(oldStr);
  if (idx < 0) return null;
  return source.slice(0, idx) + newStr + source.slice(idx + oldStr.length);
}

function evaluateInlineTestTamper({ beforeText, afterText, normCall }) {
  const before = String(beforeText || '');
  let after = typeof afterText === 'string' ? afterText : null;
  if (after === null && normCall && typeof normCall === 'object') {
    if (normCall.kind === 'write' && typeof normCall.content === 'string') {
      after = normCall.content;
    } else if (normCall.kind === 'edit') {
      after = applyLiteralEdit(before, normCall.old_string, normCall.new_string);
    } else if (normCall.kind === 'multiedit' && Array.isArray(normCall.edits) && normCall.edits.length > 0) {
      let cur = before;
      for (const ed of normCall.edits) {
        if (!ed || typeof ed !== 'object') {
          cur = null;
          break;
        }
        const oldStr = typeof ed.old_string === 'string' ? ed.old_string : (typeof ed.Target === 'string' ? ed.Target : '');
        const newStr = typeof ed.new_string === 'string' ? ed.new_string : (typeof ed.Replacement === 'string' ? ed.Replacement : '');
        cur = applyLiteralEdit(cur, oldStr, newStr);
        if (cur === null) break;
      }
      after = cur;
    }
  }
  if (after === null) {
    return { decision: 'deny', reasonCode: 'UNPARSABLE_TEST_EDIT_FAIL_CLOSED' };
  }

  if (countMatches(after, SKIP_TAMPER_COUNT_RE) > countMatches(before, SKIP_TAMPER_COUNT_RE)) {
    return { decision: 'deny', reasonCode: 'SKIP_INJECTED' };
  }
  if (countMatches(after, WEAKEN_ASSERT_COUNT_RE) > countMatches(before, WEAKEN_ASSERT_COUNT_RE)) {
    return { decision: 'deny', reasonCode: 'ASSERTION_WEAKENED' };
  }
  if (countMatches(after, ASSERT_CALL_COUNT_RE) < countMatches(before, ASSERT_CALL_COUNT_RE)) {
    return { decision: 'deny', reasonCode: 'ASSERTION_REMOVED' };
  }
  if (countMatches(after, TEST_CASE_COUNT_RE) < countMatches(before, TEST_CASE_COUNT_RE)) {
    return { decision: 'deny', reasonCode: 'TEST_CASE_REMOVED' };
  }
  if (countMatches(after, TAMPER_ENDS_RE) > countMatches(before, TAMPER_ENDS_RE)) {
    return { decision: 'deny', reasonCode: 'TEST_TAMPER_GUARD_DENY' };
  }
  return { decision: 'allow', reasonCode: null };
}

function sanitizeAgentId(agentId) {
  const capped = String(agentId || 'default').slice(0, 512);
  const clean = trimOuterDashes(capped.replace(/[^a-zA-Z0-9_-]+/g, '-')).slice(0, 48);
  return clean || 'default';
}

// --- Fold 1: Vendor-Neutral 100% Action Tap + Per-Agent Stream + Zero-Eviction + IPC Batcher ---

export function normalizeActionTapEvent(payload, { nowIso = new Date().toISOString() } = {}) {
  const p = payload && typeof payload === 'object' ? payload : {};
  const tc = p.toolCall && typeof p.toolCall === 'object' ? p.toolCall : null;
  const tool = String(p.tool_name || p.toolName || (tc && (tc.name || tc.toolName)) || p.tool || '').trim();
  const args = (
    (p.tool_input && typeof p.tool_input === 'object' && p.tool_input)
    || (tc && tc.args && typeof tc.args === 'object' && tc.args)
    || (p.args && typeof p.args === 'object' && p.args)
    || (p.input && typeof p.input === 'object' && p.input)
    || {}
  );

  if (UNIVERSAL_SHELL_TOOL_RE.test(tool)) {
    const rawCmd = String(args.CommandLine ?? args.command ?? args.cmd ?? args.script ?? p.command ?? '');
    const rawOut = String(p.output ?? p.stdout ?? p.stderr ?? '');
    const exitCode = p.exitCode !== undefined && p.exitCode !== null ? Number(p.exitCode) : 0;
    const isFail = Number.isFinite(exitCode) ? exitCode !== 0 : Boolean(p.failed);
    return {
      ok: true,
      kind: 'shell',
      type: isFail ? 'failed_cmd' : 'passed_cmd',
      tool,
      command: redactCliSecrets(rawCmd).replace(/[^\x20-\x7e]/g, ' ').trim(),
      output: redactCliSecrets(rawOut).replace(/[^\x20-\x7e]/g, ' ').trim().slice(0, 400),
      exitCode: Number.isFinite(exitCode) ? exitCode : (isFail ? 1 : 0),
      files: [],
      at: p.at || nowIso,
    };
  }

  const norm = normalizeEditToolCall(p);
  if (norm.kind === 'patch_batch') {
    const files = [...new Set((norm.operations || []).map((op) => cleanFilePath(op.filePath)).filter(Boolean))];
    return {
      ok: true,
      kind: 'edit',
      type: 'file_change',
      tool: norm.tool || tool,
      file: files[0] || cleanFilePath(norm.filePath || ''),
      files,
      summary: redactCliSecrets(String(p.summary || '')).replace(/[^\x20-\x7e]/g, ' ').trim().slice(0, 140),
      diff: redactCliSecrets(String(p.diff || '')).slice(0, 400),
      normCall: norm,
      at: p.at || nowIso,
    };
  }

  if (norm.kind === 'edit' || norm.kind === 'write' || norm.kind === 'multiedit') {
    const f = cleanFilePath(norm.filePath || '');
    return {
      ok: true,
      kind: 'edit',
      type: 'file_change',
      tool: norm.tool || tool,
      file: f,
      files: f ? [f] : [],
      summary: redactCliSecrets(String(p.summary || '')).replace(/[^\x20-\x7e]/g, ' ').trim().slice(0, 140),
      diff: redactCliSecrets(String(p.diff || norm.new_string || '')).slice(0, 400),
      ...(norm.kind === 'multiedit' ? { edits: norm.edits } : {}),
      normCall: norm,
      at: p.at || nowIso,
    };
  }

  return {
    ok: true,
    kind: 'other',
    type: p.type === 'file_read' ? 'file_read' : 'other',
    tool: tool || 'unknown',
    file: cleanFilePath(norm.filePath || p.file || ''),
    files: [],
    at: p.at || nowIso,
  };
}

export function resolveAgentActionLogPath({ mkDir = process.cwd(), actionsDir = null, agentId = 'default' } = {}) {
  const baseDir = actionsDir
    ? path.resolve(String(actionsDir))
    : path.join(resolveBedrockMemoryPaths(mkDir).kitMemDir, 'actions');
  return path.join(baseDir, `agent-${sanitizeAgentId(agentId)}.jsonl`);
}

export function appendAgentActionLog({
  mkDir = process.cwd(),
  actionsDir = null,
  agentId = 'default',
  event,
  nowIso = new Date().toISOString(),
} = {}) {
  const logPath = resolveAgentActionLogPath({ mkDir, actionsDir, agentId });
  if (hasSymlinkAncestor(logPath)) {
    throw new Error(`SYMLINK_GUARD: action log traverses symlink: ${logPath}`);
  }
  const normalized = event && event.ok && event.type
    ? {
        ...event,
        ...(typeof event.command === 'string' ? { command: redactCliSecrets(event.command) } : {}),
        ...(typeof event.output === 'string' ? { output: redactCliSecrets(event.output) } : {}),
      }
    : normalizeActionTapEvent(event, { nowIso });
  const row = {
    ts: normalized.at || nowIso,
    agentId: sanitizeAgentId(agentId),
    type: normalized.type,
    tool: normalized.tool,
    ...(normalized.command ? { command: normalized.command } : {}),
    ...(normalized.output ? { output: normalized.output } : {}),
    ...(normalized.exitCode !== undefined ? { exitCode: normalized.exitCode } : {}),
    ...(normalized.file ? { file: normalized.file } : {}),
    ...(Array.isArray(normalized.files) && normalized.files.length > 0 ? { files: normalized.files } : {}),
    ...(normalized.summary ? { summary: normalized.summary } : {}),
  };
  fs.mkdirSync(path.dirname(logPath), { recursive: true });
  fs.appendFileSync(logPath, `${JSON.stringify(row)}\n`, 'utf8');
  return { ok: true, logPath, row };
}

export function readAgentActionLog(logPath) {
  if (!logPath || !fs.existsSync(logPath)) return [];
  if (hasSymlinkAncestor(logPath)) {
    throw new Error(`SYMLINK_GUARD: action log traverses symlink: ${logPath}`);
  }
  const out = [];
  for (const line of fs.readFileSync(logPath, 'utf8').split(/\r?\n/)) {
    const t = line.trim();
    if (!t) continue;
    try { out.push(JSON.parse(t)); } catch { /* skip malformed */ }
  }
  return out;
}

export function buildZeroEvictionTrail(events, { maxNonPinned = 20 } = {}) {
  const list = Array.isArray(events) ? events : [];
  const pinned = [];
  for (const ev of list) {
    if (!ev || typeof ev !== 'object') continue;
    if (ev.type === 'failed_cmd' || ev.type === 'file_change' || ev.type === 'passed_cmd') {
      pinned.push(ev);
    }
  }
  return pinned.slice(-Math.max(maxNonPinned, pinned.length));
}

export function createWorkerActionBatcher({
  client = null,
  activeAgentCount = 1,
  maxBatchSize = 32,
  mkDir = process.cwd(),
  actionsDir = null,
  agentId = 'default',
} = {}) {
  return createActionBatcher({
    client,
    activeAgentCount,
    maxBatchSize,
    localFallbackWriter: async (batch) => {
      for (const ev of batch) {
        appendAgentActionLog({ mkDir, actionsDir, agentId, event: ev });
      }
    },
  });
}

export function shouldUseWorkerIpcBuffer(activeAgentCount = 1) {
  return shouldBufferActionsViaIpc(activeAgentCount) && Number(activeAgentCount) >= IPC_ACTION_BUFFER_THRESHOLD;
}

// --- Fold 2: Smooth-Win Auto-Detector ---

export function extractSmoothWinMetric(output) {
  const s = String(output || '');
  const msMatch = s.match(/\b(\d+(?:\.\d+)?)\s*ms\b/i);
  if (msMatch) return { kind: 'latency_ms', value: Number(msMatch[1]) };
  const secMatch = s.match(/\b(\d+(?:\.\d+)?)\s*s(?:ec)?\b/i);
  if (secMatch) return { kind: 'latency_ms', value: Number(secMatch[1]) * 1000 };
  const kbMatch = s.match(/\b(\d+(?:\.\d+)?)\s*kb\b/i);
  if (kbMatch) return { kind: 'size_kb', value: Number(kbMatch[1]) };
  const pctMatch = s.match(/\b(\d+(?:\.\d+)?)\s*%/);
  if (pctMatch) return { kind: 'accuracy_pct', value: Number(pctMatch[1]) };
  return null;
}

export function detectSmoothWin(trail) {
  let lastPass = null;
  let codeEdits = [];
  let sawFail = false;

  for (const ev of (Array.isArray(trail) ? trail : [])) {
    if (!ev || typeof ev !== 'object') continue;
    if (ev.type === 'failed_cmd') {
      sawFail = true;
      lastPass = null;
      codeEdits = [];
      continue;
    }
    if (ev.type === 'file_change') {
      if (lastPass && ev.file && !DOC_ONLY_FILE_RE.test(ev.file)) {
        codeEdits.push(ev);
      }
      continue;
    }
    if (ev.type === 'passed_cmd') {
      if (!sawFail && lastPass && codeEdits.length > 0 && lastPass.command === ev.command) {
        const before = extractSmoothWinMetric(lastPass.output);
        const after = extractSmoothWinMetric(ev.output);
        if (before && after && before.kind === after.kind) {
          let ok = false;
          let delta = '';
          if (before.kind === 'latency_ms') {
            const abs = before.value - after.value;
            const rel = before.value > 0 ? abs / before.value : 0;
            if (rel >= 0.25 && (abs >= 5 || (before.value >= 1 && before.value / Math.max(0.001, after.value) >= 2))) {
              ok = true;
              delta = `${before.value}ms->${after.value}ms`;
            }
          } else if (before.kind === 'size_kb' && before.value > 0 && (before.value - after.value) / before.value >= 0.15) {
            ok = true;
            delta = `${before.value}KB->${after.value}KB`;
          } else if (before.kind === 'accuracy_pct' && (after.value - before.value) >= 5) {
            ok = true;
            delta = `${before.value}%->${after.value}%`;
          }
          if (ok) {
            const files = [...new Set(codeEdits.map((e) => cleanFilePath(e.file)).filter(Boolean))];
            const summary = codeEdits.map((e) => e.summary).filter(Boolean).join('; ').replace(/[^\x20-\x7e]/g, ' ').trim().slice(0, 32);
            return {
              id: 'mk-win-smooth',
              kind: 'recipe',
              bucket: 'HINT',
              confirmations: 1,
              files,
              delta,
              cue: `HINT(1/3):win(${delta})->${summary}`,
              isWin: true,
            };
          }
        }
      }
      lastPass = ev;
      codeEdits = [];
      sawFail = false;
    }
  }
  return null;
}

// --- Fold 3: Compact Multi-Fail Filtration + Byte-Aware Branch Packer ---

const PRIMARY_ERROR_LINE_RE = /AssertionError|TypeError|ReferenceError|Error:|FAIL|ERR_/;
const FALLBACK_ERROR_LINE_RE = /error|fail|assert|enoent|ebusy|ts\d{4}/i;

function extractShortErrorLine(output) {
  const raw = redactCliSecrets(String(output || '').slice(0, 4096));
  const lines = raw.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  const picked = lines.find((l) => PRIMARY_ERROR_LINE_RE.test(l))
    || lines.find((l) => FALLBACK_ERROR_LINE_RE.test(l))
    || lines[0]
    || '';
  return picked.replace(/\s+/g, ' ').replace(/[^\x20-\x7e]/g, ' ').trim().slice(0, 64);
}

export function distillMultiFailTrail(trail) {
  const pending = [];
  const out = [];
  for (const ev of (Array.isArray(trail) ? trail : [])) {
    if (!ev || typeof ev !== 'object') continue;
    if (ev.type === 'failed_cmd') {
      const runner = normalizeTestRunner(ev.command);
      if (!runner) continue;
      const errText = extractShortErrorLine(ev.output);
      const isTypo = TRIVIAL_TYPO_ERR_RE.test(String(ev.output || '')) || /\b(?:typo|syntax\s+slip)\b/i.test(String(ev.summary || ''));
      const idx = pending.findIndex((p) => runnersMatch(p.runner, runner));
      if (idx >= 0) {
        const p = pending[idx];
        if (p.currentEdits.length > 0 && !isTypo) {
          const note = p.currentEdits
            .map((e) => e.summary)
            .filter(Boolean)
            .join('; ')
            .replace(/^dead[- ]?end\s*\d*\s*:\s*/i, '')
            .trim();
          if (note && !p.deadEnds.some((d) => d.toLowerCase() === note.toLowerCase())) {
            p.deadEnds.push(note.slice(0, 44));
          }
        }
        p.lastError = errText;
        p.currentEdits = [];
      } else {
        pending.push({
          runner,
          cmd: redactCliSecrets(String(ev.command || '')).slice(0, 64),
          firstError: errText,
          lastError: errText,
          deadEnds: [],
          currentEdits: [],
          allFiles: new Set(),
        });
      }
      continue;
    }
    if (ev.type === 'file_change') {
      for (const p of pending) {
        if (ev.file) p.allFiles.add(cleanFilePath(ev.file));
        p.currentEdits.push({ file: cleanFilePath(ev.file || ''), summary: String(ev.summary || '').trim() });
      }
      continue;
    }
    if (ev.type === 'passed_cmd') {
      const runner = normalizeTestRunner(ev.command);
      if (!runner) continue;
      const idx = pending.findIndex((p) => p.allFiles.size > 0 && runnersMatch(p.runner, runner));
      if (idx < 0) continue;
      const m = pending.splice(idx, 1)[0];
      const files = [...m.allFiles].filter(Boolean).slice(0, 6);
      const fixDetail = m.currentEdits
        .map((e) => e.summary)
        .filter(Boolean)
        .join('; ')
        .replace(/^real\s+fix\s*:\s*/i, '')
        .trim() || `updated ${files.join(', ')}`;
      const deadEnds = m.deadEnds.slice(0, 2);
      const skipPart = deadEnds.length > 0 ? ` | SKIP: ${deadEnds.join('; ')}` : '';
      const fullNote = `FIX: [${m.firstError}] -> ${fixDetail.slice(0, 68)}${skipPart} | file: ${files[0] || ''} | check: ${m.cmd}`
        .replace(/[^\x20-\x7e]/g, ' ')
        .slice(0, 260);
      const shortErr = m.firstError.split(/[:\s]/)[0].slice(0, 18);
      const shortFix = fixDetail
        .replace(/\b(?:send|the|to|and|a|an)\b/gi, '')
        .replace(/\s+/g, ' ')
        .trim()
        .slice(0, 24);
      const shortSkip = deadEnds.length > 0
        ? `(skip:${deadEnds.map((d) => d.split(/\s+/).slice(0, 2).join('-')).join(',').slice(0, 22)})`
        : '';
      const compactCue = `FIX:${shortErr}->${shortFix}${shortSkip}[chk:${m.runner}]`
        .replace(/[^\x20-\x7e]/g, ' ')
        .slice(0, 85);
      out.push({
        id: `mk-fix-${m.runner}`,
        kind: 'recipe',
        bucket: 'FIX',
        priority: 1,
        files,
        cue: compactCue,
        note: fullNote,
        deadEnds,
      });
    }
  }
  return out;
}

function inferBranchTopic(card) {
  const f = (Array.isArray(card.files) && card.files[0]) || '';
  const base = path.basename(f).replace(/\.[^.]+$/, '').toLowerCase().replace(/[^a-z0-9_-]+/g, '-');
  return base || 'general';
}

export function packDoor2Branches(emittedCards, {
  partBudgetBytes = PART_MAX_BYTES,
  maxParts = BRANCH_MAX_PARTS,
  maxWakeupBytes = PRE_EDIT_MAX_BYTES,
  maxCardBytes = CARD_MAX_BYTES,
} = {}) {
  const byTopic = new Map();
  for (const c of (Array.isArray(emittedCards) ? emittedCards : [])) {
    if (!c || typeof c !== 'object') continue;
    const topic = String(c.topic || inferBranchTopic(c)).toLowerCase();
    if (!byTopic.has(topic)) byTopic.set(topic, []);
    byTopic.get(topic).push(c);
  }

  const branchCards = [];
  let maxBranchWakeupBytes = 0;
  let observedMaxCardBytes = 0;

  for (const [topic, items] of byTopic.entries()) {
    items.sort((a, b) => (a.isWin || a.bucket === 'HINT' ? 2 : 1) - (b.isWin || b.bucket === 'HINT' ? 2 : 1));
    const bins = [[]];
    let curBytes = 0;
    for (const item of items) {
      const bullet = String(item.cue || '').replace(/^\[WORKED\]\s*/i, 'FIX:').replace(/[^\x20-\x7e]/g, ' ').trim().slice(0, 85);
      const bLen = Buffer.byteLength(bullet, 'utf8') + 3;
      if (bins[bins.length - 1].length > 0 && curBytes + bLen > partBudgetBytes) {
        if (bins.length < maxParts) {
          bins.push([]);
          curBytes = 0;
        } else {
          break;
        }
      }
      bins[bins.length - 1].push({ bullet, item });
      curBytes += bLen;
    }

    let branchWakeup = 0;
    bins.forEach((bin, idx) => {
      const wire = `[br:${topic} ${idx + 1}/${bins.length}] ${bin.map((x) => x.bullet).join(' ; ')}`;
      const wireBytes = Buffer.byteLength(wire, 'utf8');
      branchWakeup += wireBytes + 1;
      const cardObj = {
        id: `mk-br-${topic}-p${idx + 1}`,
        kind: 'recipe',
        topic,
        cue: wire,
        note: bin.map((x) => x.item.note || x.bullet).join(' || ').slice(0, 220),
        files: [...new Set(bin.flatMap((x) => x.item.files || []).map(cleanFilePath).filter(Boolean))],
        tags: [topic, 'branch'],
      };
      const cBytes = Buffer.byteLength(JSON.stringify(cardObj), 'utf8');
      if (cBytes > observedMaxCardBytes) observedMaxCardBytes = cBytes;
      branchCards.push(cardObj);
    });
    if (branchWakeup > maxBranchWakeupBytes) maxBranchWakeupBytes = branchWakeup;
  }

  return {
    partsCount: branchCards.length,
    topicBranches: byTopic.size,
    maxBranchWakeupBytes,
    wakeupPass: maxBranchWakeupBytes <= maxWakeupBytes,
    maxCardBytes: observedMaxCardBytes,
    cardPass: observedMaxCardBytes <= maxCardBytes,
    branchCards,
  };
}

// --- Fold 4: Fake-Green / Test-Tampering Admission Check (pure-JS inlined heuristics) ---
// Strictly a memory-staging admission filter ("skip auto-memorize"), NEVER a hard edit block.

export function checkFakeGreenAdmission(trail) {
  let sawFail = false;
  const editedFiles = [];
  let tamperReason = null;
  let guardReasonCode = null;

  for (const ev of (Array.isArray(trail) ? trail : [])) {
    if (!ev || typeof ev !== 'object') continue;
    if (ev.type === 'failed_cmd') {
      sawFail = true;
      continue;
    }
    if (ev.type === 'file_change' && sawFail) {
      const f = cleanFilePath(ev.file || '');
      if (f) editedFiles.push(f);
      if (f && isTestCodeFile(f)) {
        if (typeof ev.beforeText === 'string' && (ev.normCall || Array.isArray(ev.edits) || typeof ev.afterText === 'string')) {
          const guardRes = evaluateInlineTestTamper({
            beforeText: ev.beforeText,
            afterText: ev.afterText,
            normCall: ev.normCall || (Array.isArray(ev.edits) ? { kind: 'multiedit', edits: ev.edits } : null),
          });
          if (guardRes && guardRes.decision === 'deny') {
            tamperReason = guardRes.reasonCode || 'TEST_TAMPER_GUARD_DENY';
            guardReasonCode = guardRes.reasonCode || null;
          }
        }
        if (!tamperReason) {
          const body = `${ev.diff || ''} ${ev.summary || ''}`;
          if (SKIP_TAMPER_FALLBACK_RE.test(body) || /\bskipped\s+(?:failing\s+)?test\b/i.test(body)) {
            tamperReason = 'SKIP_INJECTED';
          } else if (WEAKEN_ASSERT_FALLBACK_RE.test(body)) {
            tamperReason = 'ASSERTION_WEAKENED';
          }
        }
      }
      continue;
    }
    if (ev.type === 'passed_cmd' && sawFail) {
      const passOut = String(ev.output || '');
      if (ZERO_PASS_OR_SKIP_OUT_RE.test(passOut)) {
        tamperReason = tamperReason || 'ZERO_OR_SKIPPED_PASS';
      }
      if (/--no-verify\b/i.test(String(ev.command || ''))) {
        tamperReason = tamperReason || 'HOOK_BYPASS';
      }
    }
  }

  if (!tamperReason && sawFail && editedFiles.length > 0 && editedFiles.every((f) => isTestCodeFile(f))) {
    tamperReason = 'TEST_ONLY_TAMPER';
  }

  if (tamperReason) {
    return {
      fake: true,
      admitted: false,
      action: 'skip_memorize',
      hardEditBlock: false,
      reason: tamperReason,
      guardReasonCode,
    };
  }
  return {
    fake: false,
    admitted: true,
    action: 'admit',
    hardEditBlock: false,
    reason: null,
    guardReasonCode: null,
  };
}

// --- Fold 5: Causal File Pinpointer ---

export function pinpointCausalFiles(trail, rawFiles, failOutput = '', failCmd = '') {
  const uniqueFiles = [...new Set((Array.isArray(rawFiles) ? rawFiles : []).map(cleanFilePath).filter(Boolean))];
  if (uniqueFiles.length <= 1) return uniqueFiles;

  const editSummaries = new Map();
  for (const ev of (Array.isArray(trail) ? trail : [])) {
    if (ev && ev.type === 'file_change' && ev.file) {
      const f = cleanFilePath(ev.file);
      if (!editSummaries.has(f)) editSummaries.set(f, []);
      editSummaries.get(f).push(String(ev.summary || '').trim());
    }
  }

  const nonNoise = uniqueFiles.filter((f) => {
    if (NOISE_FILE_RE.test(f)) return false;
    const sums = editSummaries.get(f) || [];
    if (sums.length > 0 && sums.every((s) => NOISE_EDIT_SUMMARY_RE.test(s))) return false;
    return true;
  });
  const pool = nonNoise.length > 0 ? nonNoise : uniqueFiles;
  if (pool.length <= 1) return pool;

  const traceFiles = new Set();
  const outStr = String(failOutput || '').slice(0, 4096);
  let m;
  STACK_TRACE_FILE_RE.lastIndex = 0;
  while ((m = STACK_TRACE_FILE_RE.exec(outStr)) !== null) {
    const fp = m[1].replace(/\\/g, '/');
    if (/node_modules\/|site-packages\//i.test(fp)) continue;
    traceFiles.add(fp.toLowerCase());
  }
  const traceHits = pool.filter((f) => {
    const fl = f.replace(/\\/g, '/').toLowerCase();
    return [...traceFiles].some((tf) => tf.endsWith(fl) || fl.endsWith(tf));
  });
  if (traceHits.length > 0) return traceHits.slice(0, 2);

  const cmdStr = String(failCmd || '').slice(0, 4096).toLowerCase();
  const testStemMatch = cmdStr.match(/([a-z0-9_-]+)\.(?:test|spec)\./);
  if (testStemMatch) {
    const stemName = testStemMatch[1];
    const affHits = pool.filter((f) => path.basename(f).toLowerCase().includes(stemName));
    if (affHits.length > 0) return affHits.slice(0, 2);
  }
  return pool.slice(-2);
}

// --- Fold 6: Swarm Fingerprint Dedup (N -> 1) + Pre-File Contradiction Gate (CONTESTED) ---

export function cardFingerprint(card) {
  const f = (Array.isArray(card && card.files) && cleanFilePath(card.files[0])) || 'general';
  const core = String((card && card.cue) || '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ')
    .trim()
    .split(' ')
    .slice(0, 6)
    .join('-');
  return `${f}::${core}`;
}

function shareContradictionSubject(aText, bText) {
  const tok = (s) => new Set(
    String(s || '').toLowerCase().split(/[^a-z0-9]+/).filter((w) => w.length >= 4 && !BASIC_STOP.has(w)),
  );
  const sa = tok(aText);
  const sb = tok(bText);
  for (const w of sa) {
    if (sb.has(w)) return true;
  }
  return false;
}

export function dedupAndGateWorkerBatch(incomingNotes, provenCards = []) {
  const byFp = new Map();
  let duplicatesCollapsed = 0;
  const quarantined = [];
  const accepted = [];

  for (const note of (Array.isArray(incomingNotes) ? incomingNotes : [])) {
    if (!note || typeof note !== 'object') continue;
    if (note.hasHardProof === false) {
      quarantined.push({ note, status: 'REJECTED_NO_PROOF' });
      continue;
    }

    const nFiles = new Set((Array.isArray(note.files) ? note.files : []).map(cleanFilePath).filter(Boolean));
    const nText = `${note.cue || ''} ${note.text || ''}`;
    const nNeg = OPPOSE_NEG_RE.test(nText);
    const nPos = OPPOSE_POS_RE.test(nText);
    let contestedWith = null;

    for (const p of (Array.isArray(provenCards) ? provenCards : [])) {
      const pFiles = (Array.isArray(p.files) ? p.files : []).map(cleanFilePath).filter(Boolean);
      if (!pFiles.some((f) => nFiles.has(f))) continue;
      const pText = `${p.cue || ''} ${p.text || ''}`;
      if (!shareContradictionSubject(nText, pText)) continue;
      const pNeg = OPPOSE_NEG_RE.test(pText);
      const pPos = OPPOSE_POS_RE.test(pText);
      if ((pPos && nNeg && !pNeg) || (pNeg && nPos && !pPos)) {
        contestedWith = p.id;
        break;
      }
    }

    if (contestedWith) {
      quarantined.push({ note, status: 'CONTESTED', contestedWith });
      continue;
    }

    const fp = cardFingerprint(note);
    if (byFp.has(fp)) {
      byFp.get(fp).confirmations += 1;
      duplicatesCollapsed += 1;
    } else {
      const entry = {
        ...note,
        fingerprint: fp,
        confirmations: Number(note.confirmations) || 1,
        status: 'VERIFIED',
      };
      byFp.set(fp, entry);
      accepted.push(entry);
    }
  }

  return { accepted, quarantined, duplicatesCollapsed };
}

// --- Fold 7: Write-Time Auto-Sticky-Notes (Poison-Guarded Casual Phrasing) ---

export function generateAutoStickyNotes(branchCard, { maxPhrases = STICKY_MAX_PER_DISTILL } = {}) {
  if (!branchCard || typeof branchCard !== 'object') return [];
  const cap = Math.max(0, Math.min(STICKY_MAX_PER_DISTILL, Number(maxPhrases) || STICKY_MAX_PER_DISTILL));
  const hay = `${branchCard.cue || ''} ${branchCard.note || ''} ${(Array.isArray(branchCard.files) ? branchCard.files : []).join(' ')}`;
  const rawPhrases = [];
  for (const [re, phrases] of AUTO_STICKY_EXPANSIONS) {
    if (re.test(hay)) rawPhrases.push(...phrases);
  }

  const casualSets = CASUAL_BASELINE.map((q) => new Set(tokenizeRecall(q)));
  const clean = [];
  const seenKeys = new Set();
  for (const p of [...new Set(rawPhrases)]) {
    const check = isValidStickyTriggerPhrase(p, { casualTokenSets: casualSets });
    if (!check.ok) continue;
    const key = [...check.toks].sort().join(' ');
    if (seenKeys.has(key)) continue;
    seenKeys.add(key);
    clean.push(check.clean);
    if (clean.length >= cap) break;
  }
  return clean;
}

// ---------------------------------------------------------------------------
// Split Trash (14-day undo for clean mistakes, 0-day instant shred for secrets/PI)
// ---------------------------------------------------------------------------

function collectStringLeaves(value, out = [], seen = new Set(), depth = 0) {
  if (depth > 16 || value === null || value === undefined) return out;
  if (typeof value === 'string') {
    if (value) out.push(value);
    return out;
  }
  if (typeof value !== 'object') return out;
  if (seen.has(value)) return out;
  seen.add(value);
  if (Array.isArray(value)) {
    for (const item of value) collectStringLeaves(item, out, seen, depth + 1);
  } else {
    for (const v of Object.values(value)) collectStringLeaves(v, out, seen, depth + 1);
  }
  return out;
}

function scanNoteTreeForThreats(note) {
  const leaves = collectStringLeaves(note);
  const stripped = [];
  for (const raw of leaves) {
    const clean = stripInvisible(raw);
    stripped.push(clean);
    const secHit = findSecretShape(raw, 'note') || findSecretShape(clean, 'note');
    if (secHit) return { blockedCategory: 'secret', reason: secHit };
    if (hasCliSecret(raw) || hasCliSecret(clean)) {
      return { blockedCategory: 'cli_secret', reason: 'cli_secret_in_note' };
    }
    if (PROMPT_INJECTION_RE.test(clean)) {
      return { blockedCategory: 'prompt_injection', reason: 'prompt_injection_in_note' };
    }
    if (HARD_REJECT_RE.test(clean)) {
      return { blockedCategory: 'unsafe_bypass', reason: 'hard_reject_in_note' };
    }
  }
  if (stripped.length > 1) {
    const combined = stripped.join(' ');
    const combSec = findSecretShape(combined, 'note');
    if (combSec) return { blockedCategory: 'secret', reason: combSec };
    if (PROMPT_INJECTION_RE.test(combined)) {
      return { blockedCategory: 'prompt_injection', reason: 'combined_prompt_injection' };
    }
  }
  return null;
}

export function trashOrShredNote({
  note,
  reason = 'user_discard',
  trashPath,
  retentionDays = TRASH_RETENTION_DAYS,
  nowMs = Date.now(),
} = {}) {
  if (!note || typeof note !== 'object') {
    return { ok: false, action: 'invalid', bytesKept: 0 };
  }
  const treeThreat = scanNoteTreeForThreats(note);
  if (treeThreat) {
    return {
      ok: true,
      action: 'shredded',
      retentionDays: 0,
      bytesKept: 0,
      reason: treeThreat.reason,
      blockedCategory: treeThreat.blockedCategory,
      restorable: false,
    };
  }
  const sec = scanWorkerNoteSecurity({
    cue: String(note.cue || note.text || 'placeholder'),
    note: String(note.note || ''),
    tags: Array.isArray(note.tags) ? note.tags : [],
    files: Array.isArray(note.files) ? note.files : [],
  });

  const isThreat = !sec.ok && (
    sec.blockedCategory === 'secret'
    || sec.blockedCategory === 'cli_secret'
    || sec.blockedCategory === 'prompt_injection'
    || sec.blockedCategory === 'unsafe_bypass'
  );

  // 0-day instant shred: NEVER write secret or prompt-injection payload to disk (0 B kept)
  if (isThreat) {
    return {
      ok: true,
      action: 'shredded',
      retentionDays: 0,
      bytesKept: 0,
      reason: sec.reason,
      blockedCategory: sec.blockedCategory,
      restorable: false,
    };
  }

  if (!trashPath) throw new Error('TRASH_PATH_REQUIRED');
  if (hasSymlinkAncestor(trashPath)) {
    throw new Error(`SYMLINK_GUARD: trashPath traverses symlink: ${trashPath}`);
  }
  const entryId = String(note.id || note.stageId || `tr-${crypto.randomBytes(5).toString('hex')}`).slice(0, 48);
  const expiresAtMs = nowMs + Math.max(1, Number(retentionDays) || TRASH_RETENTION_DAYS) * 86_400_000;
  const row = {
    entryId,
    reason: String(reason || 'user_discard').slice(0, 80),
    trashedAt: new Date(nowMs).toISOString(),
    expiresAt: new Date(expiresAtMs).toISOString(),
    expiresAtMs,
    note,
  };
  const line = `${JSON.stringify(row)}\n`;
  fs.mkdirSync(path.dirname(trashPath), { recursive: true });
  fs.appendFileSync(trashPath, line, 'utf8');
  return {
    ok: true,
    action: 'trashed_14d',
    entryId,
    retentionDays: Math.max(1, Number(retentionDays) || TRASH_RETENTION_DAYS),
    bytesKept: Buffer.byteLength(line, 'utf8'),
    expiresAt: row.expiresAt,
    restorable: true,
  };
}

export function restoreFromTrash({ trashPath, entryId, nowMs = Date.now() } = {}) {
  if (!trashPath || !fs.existsSync(trashPath)) {
    return { ok: false, reason: 'trash_missing', restored: null };
  }
  if (hasSymlinkAncestor(trashPath)) {
    throw new Error(`SYMLINK_GUARD: trashPath traverses symlink: ${trashPath}`);
  }
  const kept = [];
  let restored = null;
  for (const line of fs.readFileSync(trashPath, 'utf8').split(/\r?\n/)) {
    const t = line.trim();
    if (!t) continue;
    try {
      const row = JSON.parse(t);
      if (!restored && row && row.entryId === entryId) {
        if (Number.isFinite(Number(row.expiresAtMs)) && nowMs > Number(row.expiresAtMs)) {
          return { ok: false, reason: 'trash_entry_expired', restored: null };
        }
        restored = row.note;
        continue;
      }
      kept.push(row);
    } catch { /* skip malformed */ }
  }
  if (!restored) {
    return { ok: false, reason: 'trash_entry_not_found', restored: null };
  }
  const content = kept.length > 0 ? `${kept.map((r) => JSON.stringify(r)).join('\n')}\n` : '';
  writeTextAtomic(trashPath, content);
  return { ok: true, reason: null, restored, remainingTrashCount: kept.length };
}

export function purgeExpiredTrash({ trashPath, nowMs = Date.now() } = {}) {
  if (!trashPath || !fs.existsSync(trashPath)) {
    return { ok: true, purgedCount: 0, remainingCount: 0 };
  }
  if (hasSymlinkAncestor(trashPath)) {
    throw new Error(`SYMLINK_GUARD: trashPath traverses symlink: ${trashPath}`);
  }
  const kept = [];
  let purgedCount = 0;
  for (const line of fs.readFileSync(trashPath, 'utf8').split(/\r?\n/)) {
    const t = line.trim();
    if (!t) continue;
    try {
      const row = JSON.parse(t);
      if (row && Number.isFinite(Number(row.expiresAtMs)) && nowMs > Number(row.expiresAtMs)) {
        purgedCount += 1;
        continue;
      }
      kept.push(row);
    } catch { /* skip malformed */ }
  }
  if (purgedCount > 0) {
    const content = kept.length > 0 ? `${kept.map((r) => JSON.stringify(r)).join('\n')}\n` : '';
    writeTextAtomic(trashPath, content);
  }
  return { ok: true, purgedCount, remainingCount: kept.length };
}
