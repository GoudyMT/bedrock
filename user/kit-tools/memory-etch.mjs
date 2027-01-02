#!/usr/bin/env node
// Memory 2.0 Shared Etch Module & Portable Bedrock Helpers (V275-MEM20-FAST U1).
// Pure Node ESM, zero external deps, pure ASCII, zero network calls, zero dynamic import.
// Re-exports lifecycle helpers directly from ./memory-lifecycle.mjs (zero duplication).
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  MS_PER_DAY,
  tokenizeSubject,
  hasDisjointScopeFacet,
  computeActivityRelativeAgeDays,
  isArchivableByActivity,
  scoreBm25Saturating,
} from './memory-lifecycle.mjs';
import { EDGES_FILENAME } from './memory-hybrid.mjs';
import { L4_ARCHIVE_FILENAME } from './memory-v2.mjs';

export {
  MS_PER_DAY,
  tokenizeSubject,
  hasDisjointScopeFacet,
  computeActivityRelativeAgeDays,
  isArchivableByActivity,
  scoreBm25Saturating,
};

export const REDACTED_MARKER = '[REDACTED]';
export const REDACTED_PRIVATE_MARKER = '[REDACTED_PRIVATE]';
export const PRE_EDIT_MAX_BYTES = 600;
export const PART_MAX_BYTES = 185;

export const BASIC_STOP = Object.freeze(new Set([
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

const GENERIC_TAGS = new Set([
  'owner-pref', 'mk-record', 'mk-locked-intake', 'bus-c1', 'handoff', 'decision',
  'recipe', 'trap', 'preference', 'pref', 'general', 'note', 'fix-loop', 'red-green',
  'memory', 'auto-intake', 'style-pin',
]);

const PROTECTED_CLASSES = new Set([
  'mk-locked-intake', 'owner-lock', 'hard-rule', 'l1-core',
]);

const SLEEP_ARR = new Int32Array(new SharedArrayBuffer(4));

function sleepMsSync(ms) {
  Atomics.wait(SLEEP_ARR, 0, 0, Math.max(1, ms));
}

// ---------------------------------------------------------------------------
// Portable Bedrock File, Path, Key, and L0 Header Helpers
// ---------------------------------------------------------------------------

export function hasSymlinkAncestor(targetPath, stopDir = null) {
  let cur = path.resolve(String(targetPath || '.'));
  const stopNorm = stopDir ? path.resolve(String(stopDir)) : null;
  const defaultStops = stopNorm
    ? null
    : [path.resolve(os.tmpdir()), path.resolve(os.homedir()), path.resolve(process.cwd())];
  while (true) {
    if (stopNorm && pathsEqual(cur, stopNorm)) break;
    if (defaultStops && defaultStops.some((b) => pathsEqual(cur, b))) break;
    let st = null;
    try {
      st = fs.lstatSync(cur);
    } catch (err) {
      if (!err || (err.code !== 'ENOENT' && err.code !== 'ENOTDIR')) throw err;
    }
    if (st && st.isSymbolicLink()) return true;
    if (!stopNorm && st && st.isDirectory()) {
      try {
        if (fs.existsSync(path.join(cur, '.git'))) break;
      } catch {
        // ignore probe error
      }
    }
    const parent = path.dirname(cur);
    if (parent === cur) break;
    cur = parent;
  }
  return false;
}

export function pathsEqual(a, b) {
  const na = path.resolve(String(a || ''));
  const nb = path.resolve(String(b || ''));
  return process.platform === 'win32' ? na.toLowerCase() === nb.toLowerCase() : na === nb;
}

export function writeTextAtomic(filePath, text) {
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true });
  const tmp = path.join(dir, `.tmp.${path.basename(filePath)}.${process.pid}.${crypto.randomBytes(4).toString('hex')}`);
  fs.writeFileSync(tmp, String(text ?? ''), 'utf8');
  for (let i = 0; i < 6; i += 1) {
    try {
      fs.renameSync(tmp, filePath);
      return;
    } catch (err) {
      if ((err.code === 'EPERM' || err.code === 'EBUSY' || err.code === 'EACCES') && i < 5) {
        sleepMsSync(15 * (i + 1));
        continue;
      }
      try { fs.unlinkSync(tmp); } catch { /* ignore cleanup error */ }
      throw err;
    }
  }
}

function resolveGitCommonDir(absRoot) {
  const dotGit = path.join(absRoot, '.git');
  let st = null;
  try {
    st = fs.statSync(dotGit);
  } catch (err) {
    if (err && (err.code === 'ENOENT' || err.code === 'ENOTDIR')) return null;
    throw err;
  }
  if (st.isDirectory()) return dotGit;
  if (st.isFile()) {
    const raw = fs.readFileSync(dotGit, 'utf8');
    const m = raw.match(/^\s*gitdir:\s*(.+?)\s*$/im);
    if (!m || !m[1]) return null;
    const gitDir = path.resolve(absRoot, m[1].trim());
    const commondirFile = path.join(gitDir, 'commondir');
    try {
      if (fs.existsSync(commondirFile) && fs.statSync(commondirFile).isFile()) {
        const relCommon = fs.readFileSync(commondirFile, 'utf8').trim();
        if (relCommon) return path.resolve(gitDir, relCommon);
      }
    } catch {
      // Fall back to resolved gitDir if commondir is unreadable
    }
    return gitDir;
  }
  return null;
}

export function resolveBedrockMemoryPaths(repoDir = process.cwd()) {
  const absRoot = path.resolve(String(repoDir || process.cwd()));
  const memDir = path.join(absRoot, 'memory');
  const gitCommonDir = resolveGitCommonDir(absRoot);
  const commonDir = gitCommonDir || absRoot;
  const kitMemDir = gitCommonDir
    ? path.join(gitCommonDir, 'kit-memory')
    : path.join(absRoot, '.kit-memory');
  return {
    repoDir: absRoot,
    mkDir: absRoot,
    memDir,
    commonDir,
    kitMemDir,
    l1Path: path.join(memDir, 'l1-core.jsonl'),
    l2Path: path.join(memDir, 'cards.jsonl'),
    l3Path: path.join(kitMemDir, 'curated-cards.jsonl'),
    edgesPath: path.join(kitMemDir, EDGES_FILENAME),
    stagingPath: path.join(kitMemDir, 'worker-notes-staging.jsonl'),
    archivePath: path.join(kitMemDir, L4_ARCHIVE_FILENAME),
    legacyArchivePath: path.join(kitMemDir, 'archived-cards.jsonl'),
    trunksPath: path.join(kitMemDir, 'trunks.json'),
    eventsPath: path.join(kitMemDir, 'mem-events.jsonl'),
    hmacKeyPath: path.join(kitMemDir, 'hmac.key'),
    killPath: path.join(kitMemDir, 'kill.json'),
    metricsPath: path.join(memDir, 'baseline-metrics.jsonl'),
  };
}

export function ensureL3HmacKey(hmacKeyPath, { createIfMissing = false } = {}) {
  if (!hmacKeyPath) return null;
  if (hasSymlinkAncestor(hmacKeyPath)) {
    throw new Error(`SYMLINK_GUARD: hmacKeyPath traverses symlink: ${hmacKeyPath}`);
  }
  if (fs.existsSync(hmacKeyPath)) {
    const raw = fs.readFileSync(hmacKeyPath, 'utf8').trim();
    if (/^[0-9a-f]{64}$/i.test(raw)) return raw;
    throw new Error(`HMAC_KEY_INVALID: existing key at ${hmacKeyPath} is malformed`);
  }
  if (!createIfMissing) return null;
  const candidate = crypto.randomBytes(32).toString('hex');
  fs.mkdirSync(path.dirname(hmacKeyPath), { recursive: true });
  try {
    fs.writeFileSync(hmacKeyPath, `${candidate}\n`, { encoding: 'utf8', mode: 0o600, flag: 'wx' });
    return candidate;
  } catch (err) {
    if (err && err.code === 'EEXIST') {
      const existing = fs.readFileSync(hmacKeyPath, 'utf8').trim();
      if (/^[0-9a-f]{64}$/i.test(existing)) return existing;
      throw new Error(`HMAC_KEY_INVALID: concurrent key at ${hmacKeyPath} is malformed`);
    }
    throw err;
  }
}

const DEFAULT_BEDROCK_RULE_LINES = Object.freeze([
  '> Safety: confirm with owner before destructive, outward, or irreversible actions (merge/push/release/tag/force).',
]);

export function buildL0BaseHeader({
  repoDir = process.cwd(),
  mkDir = null,
  role = 'session',
  handoffFile = null,
  ruleLines = DEFAULT_BEDROCK_RULE_LINES,
} = {}) {
  const baseDir = path.resolve(String(mkDir || repoDir || process.cwd()));
  const handoffPath = handoffFile ? path.resolve(baseDir, String(handoffFile)) : null;
  const handoffText = handoffPath && fs.existsSync(handoffPath) ? fs.readFileSync(handoffPath, 'utf8') : '';
  const closedMatch = handoffText.match(/Closed items\s*\(`?(\d+)`?\s*:/i);
  const activeMatch = handoffText.match(/-\s+\*\*Active Next:\*\*\s+([^\r\n]+)/);
  const baseMatch = handoffText.match(/-\s+\*\*Base:\*\*\s+([^\r\n]+?)(?:\.\s+\*\*|\r?\n|$)/);
  const trimClean = (raw, maxLen) => {
    let s = String(raw || '').replace(/[^\x20-\x7e]/g, ' ').replace(/\s+/g, ' ').trim();
    if (s.length <= maxLen) return s;
    s = s.slice(0, maxLen).replace(/[\s,;:(\[`]+$/, '').trim();
    if (((s.match(/`/g) || []).length % 2) === 1) s = s.replace(/`[^`]*$/, '').replace(/[\s,;:(]+$/, '').trim();
    if ((s.match(/\(/g) || []).length > (s.match(/\)/g) || []).length) s = s.replace(/\([^)]*$/, '').trim();
    return s;
  };
  const closedCount = closedMatch ? closedMatch[1] : '0';
  const defaultActive = handoffFile ? `see ${path.basename(String(handoffFile))}` : 'none';
  const activeLine = activeMatch ? trimClean(activeMatch[1], 72) : defaultActive;
  const baseLine = baseMatch ? trimClean(baseMatch[1], 28) : 'bedrock-2.0';
  const safeRole = trimClean(role || 'session', 24) || 'session';
  const rules = (Array.isArray(ruleLines) ? ruleLines : [])
    .map((line) => trimClean(line, 180))
    .filter(Boolean);
  const paths = resolveBedrockMemoryPaths(baseDir);
  const relL3 = path.relative(baseDir, paths.l3Path).replace(/\\/g, '/');
  const l3Label = relL3 && !relL3.startsWith('..') ? relL3 : paths.l3Path.replace(/\\/g, '/');

  return [
    ...rules,
    `# Bedrock Memory 2.0 L0 Boot (${safeRole})`,
    `- Base: ${baseLine} | Closed: ${closedCount} | Active: ${activeLine}`,
    `- L3 Store: ${l3Label}`,
  ].join('\n') + '\n';
}

// ---------------------------------------------------------------------------
// Steal 1A (C11): CLI Credential & <private> Redaction (runs BEFORE truncation)
// ---------------------------------------------------------------------------

const PRIVATE_BLOCK_RE = /<private\b[^>]{0,120}>[\s\S]*?<\/private>/gi;
const CURL_USER_FLAG_RE = /(\bcurl\b[^\r\n|;&]{0,240}?(?:\s|^)(?:-u|--user)(?:=|\s+))(?:"[^"]*"|'[^']*'|[^\s"'|;&]+)/gi;
const STANDALONE_CURL_USER_RE = /((?:^|\s)--user(?:=|\s+))(?:"[^"]*:[^"]*"|'[^']*:[^']*'|[^\s"'|;&]+:[^\s"'|;&]+)/gi;
const MYSQL_LONG_PASS_RE = /(\b(?:mysql|mysqldump|mariadb)\b[^\r\n|;&]{0,240}?(?:\s|^)--password(?:=|\s+))(?:"[^"]*"|'[^']*'|[^\s"'|;&]+)/gi;
const MYSQL_SHORT_PASS_RE = /(\b(?:mysql|mysqldump|mariadb)\b[^\r\n|;&]{0,240}?(?:\s|^)-p=?)((?:"[^"]+"|'[^']+'|[^\s"'|;&-]+))/gi;
const SSHPASS_RE = /(\bsshpass\b[^\r\n|;&]{0,240}?(?:\s|^)-p(?:\s+|=)?)(?:"[^"]*"|'[^']*'|[^\s"'|;&]+)/gi;
const AWS_CONFIG_SET_RE = /(\baws\s+configure\s+set\s+(?:--profile\s+\S+\s+)?(?:aws_secret_access_key|aws_session_token)(?:=|\s+))(?:"[^"]*"|'[^']*'|[^\s"'|;&]+)/gi;
const CLI_ENV_SECRET_RE = /(\b(?:PGPASSWORD|MYSQL_PWD|AWS_SECRET_ACCESS_KEY|AWS_SESSION_TOKEN)=)(?:"[^"]*"|'[^']*'|[^\s"'|;&]+)/g;

export function redactCliSecrets(text) {
  let s = String(text ?? '');
  if (!s) return '';
  s = s.replace(PRIVATE_BLOCK_RE, REDACTED_PRIVATE_MARKER);
  s = s.replace(CURL_USER_FLAG_RE, `$1${REDACTED_MARKER}`);
  s = s.replace(STANDALONE_CURL_USER_RE, `$1${REDACTED_MARKER}`);
  s = s.replace(MYSQL_LONG_PASS_RE, `$1${REDACTED_MARKER}`);
  s = s.replace(MYSQL_SHORT_PASS_RE, `$1${REDACTED_MARKER}`);
  s = s.replace(SSHPASS_RE, `$1${REDACTED_MARKER}`);
  s = s.replace(AWS_CONFIG_SET_RE, `$1${REDACTED_MARKER}`);
  s = s.replace(CLI_ENV_SECRET_RE, `$1${REDACTED_MARKER}`);
  return s;
}

export function hasCliSecret(text) {
  const raw = text == null ? '' : String(text);
  return raw.length > 0 && redactCliSecrets(raw) !== raw;
}

// ---------------------------------------------------------------------------
// Steal 1B (C2): Deterministic $0 Red->Green Fix-Loop Distiller
// ---------------------------------------------------------------------------

const JS_TEST_FAMILY = new Set(['js-test', 'vitest', 'jest']);

function detectKnownRunner(seg) {
  const low = String(seg || '').toLowerCase();
  if (/\bnode\s+(?:--test\b|[^\n]{0,120}--test\b)/.test(low)) return 'js-test';
  if (/\b(?:npx\s+|pnpm\s+(?:exec\s+)?|yarn\s+)?vitest\b/.test(low)) return 'vitest';
  if (/\b(?:npx\s+|pnpm\s+(?:exec\s+)?|yarn\s+)?jest\b/.test(low)) return 'jest';
  if (/\b(?:npm|pnpm|yarn|bun)\s+(?:run\s+)?test(?::\S+)?\b/.test(low)) return 'js-test';
  if (/\b(?:(?:python3?|py)\s+-m\s+|uv\s+run\s+|poetry\s+run\s+)?pytest\b/.test(low)) return 'pytest';
  if (/\b(?:npx\s+|pnpm\s+(?:exec\s+)?|yarn\s+)?tsc\b|\b(?:npm|pnpm|yarn)\s+run\s+typecheck\b/.test(low)) return 'tsc';
  if (/\b(?:npx\s+|pnpm\s+(?:exec\s+)?|yarn\s+)?eslint\b|\b(?:npm|pnpm|yarn)\s+run\s+lint\b/.test(low)) return 'eslint';
  if (/\bcargo\s+test\b/.test(low)) return 'cargo-test';
  if (/\bgo\s+test\b/.test(low)) return 'go-test';
  return null;
}

export function normalizeTestRunner(command) {
  const raw = redactCliSecrets(String(command || '')).trim();
  if (!raw) return null;
  const segments = raw.split(/\s*(?:&&|;|\|\|)\s*/).map((seg) => seg.trim()).filter(Boolean);
  for (const seg of segments) {
    const known = detectKnownRunner(seg);
    if (known) return known;
  }
  const cmd = segments[segments.length - 1] || raw;
  const toks = cmd.toLowerCase().split(/\s+/).filter(Boolean).slice(0, 2);
  return toks.length > 0 ? `cmd:${toks.join(' ')}` : null;
}

export function runnersMatch(failRunner, passRunner) {
  if (!failRunner || !passRunner) return false;
  if (failRunner === passRunner) return true;
  if (JS_TEST_FAMILY.has(failRunner) && JS_TEST_FAMILY.has(passRunner)) {
    return failRunner === 'js-test' || passRunner === 'js-test';
  }
  return false;
}

const ERROR_FP_RES = [
  /\b(ERR_[A-Z0-9_]{3,32})\b/g,
  /\b(TS\d{4,5})\b/g,
  /\b(E(?:NOENT|ACCES|PERM|CONNREFUSED|TIMEDOUT|ADDRINUSE|BUSY|PIPE|EXIST))\b/g,
  /\b([A-Z][a-zA-Z]{2,24}Error)\b/g,
  /\b(FAIL(?:ED)?|AssertionError)\b/g,
];

function extractErrorSummaryAndFps(rawOutput) {
  const redacted = redactCliSecrets(String(rawOutput || ''));
  const fps = new Set();
  for (const re of ERROR_FP_RES) {
    re.lastIndex = 0;
    let m;
    while ((m = re.exec(redacted)) !== null) {
      if (m[1]) fps.add(m[1]);
      if (fps.size >= 4) break;
    }
    if (fps.size >= 4) break;
  }
  const lines = redacted
    .split(/\r?\n/)
    .map((l) => l.replace(/[^\x20-\x7e]/g, ' ').replace(/\s+/g, ' ').trim())
    .filter(Boolean);
  const errorLine = lines.find((l) => /(?:error|err_|fail|exception|assert|ts\d{4}|enoent|econn)/i.test(l))
    || lines[0]
    || 'command failed';
  return {
    errorLine: errorLine.slice(0, 84),
    fps: [...fps].slice(0, 4),
  };
}

function normalizeFilePath(f) {
  return String(f || '').replace(/\\/g, '/').replace(/^\.\//, '').trim();
}

function normalizeEventType(ev) {
  const raw = String((ev && (ev.type || ev.kind || ev.event)) || '').trim().toLowerCase();
  if (raw === 'failed_cmd' || raw === 'posttoolusefailure' || raw === 'cmd_fail') return 'failed_cmd';
  if (raw === 'passed_cmd' || raw === 'cmd_pass') return 'passed_cmd';
  if (raw === 'file_change' || raw === 'edit_file' || raw === 'write_file' || raw === 'file_edit') return 'file_change';
  if (raw === 'posttooluse') {
    const tool = String(ev.tool || ev.toolName || '').toLowerCase();
    if (/^(edit_file|write_file|edit|write)$/.test(tool)) return 'file_change';
    if (ev.exitCode !== undefined && Number(ev.exitCode) !== 0) return 'failed_cmd';
    if (ev.exitCode !== undefined && Number(ev.exitCode) === 0) return 'passed_cmd';
  }
  return raw;
}

export function distillRedGreenFix(events, { maxCandidates = 5 } = {}) {
  if (!Array.isArray(events) || events.length === 0) return [];
  const pending = [];
  const candidates = [];

  for (const ev of events) {
    if (!ev || typeof ev !== 'object') continue;
    const type = normalizeEventType(ev);

    if (type === 'failed_cmd') {
      const cmdRaw = ev.command ?? ev.cmd ?? '';
      const redactedCmd = redactCliSecrets(cmdRaw).replace(/[^\x20-\x7e]/g, ' ').replace(/\s+/g, ' ').trim();
      const runner = normalizeTestRunner(redactedCmd);
      if (!runner) continue;
      const outRaw = ev.output ?? ev.stderr ?? ev.error ?? '';
      const { errorLine, fps } = extractErrorSummaryAndFps(outRaw);
      const existingIdx = pending.findIndex((p) => runnersMatch(p.runner, runner));
      const entry = {
        runner,
        cmd: redactedCmd.slice(0, 96),
        errorLine,
        fps,
        files: new Set(),
        summaries: [],
        at: ev.at || undefined,
      };
      if (existingIdx >= 0) pending[existingIdx] = entry;
      else pending.push(entry);
      continue;
    }

    if (type === 'file_change') {
      if (pending.length === 0) continue;
      const fileList = Array.isArray(ev.files)
        ? ev.files
        : [ev.file || ev.path].filter(Boolean);
      const summary = redactCliSecrets(String(ev.summary || ev.diff || '')).replace(/[^\x20-\x7e]/g, ' ').replace(/\s+/g, ' ').trim();
      for (const p of pending) {
        for (const f of fileList) {
          const nf = normalizeFilePath(f);
          if (nf) p.files.add(nf);
        }
        if (summary && p.summaries.length < 3) {
          p.summaries.push(summary.slice(0, 64));
        }
      }
      continue;
    }

    if (type === 'passed_cmd') {
      if (pending.length === 0) continue;
      const cmdRaw = ev.command ?? ev.cmd ?? '';
      const redactedCmd = redactCliSecrets(cmdRaw).replace(/[^\x20-\x7e]/g, ' ').replace(/\s+/g, ' ').trim();
      const runner = normalizeTestRunner(redactedCmd);
      if (!runner) continue;

      const matchIdx = pending.findIndex((p) => p.files.size > 0 && runnersMatch(p.runner, runner));
      if (matchIdx < 0) continue;

      const matched = pending.splice(matchIdx, 1)[0];
      const files = [...matched.files].slice(0, 6);
      const fps = matched.fps;
      const fixDetail = matched.summaries.length > 0
        ? matched.summaries.join('; ')
        : `updated ${files.join(', ')}`;
      const cue = `[WORKED] ${fixDetail.slice(0, 72)} (${runner} green) [FAILED] ${matched.errorLine.slice(0, 72)}`
        .replace(/[^\x20-\x7e]/g, ' ')
        .replace(/\s+/g, ' ')
        .trim()
        .slice(0, 180);
      const note = `Red->Green fix (${matched.runner}->${runner}): files=${files.join(',')}; cmd=${matched.cmd.slice(0, 64)}`
        .replace(/[^\x20-\x7e]/g, ' ')
        .replace(/\s+/g, ' ')
        .trim()
        .slice(0, 220);
      const hash8 = crypto.createHash('sha1').update(`${matched.runner}|${files.join(',')}|${matched.errorLine}`, 'utf8').digest('hex').slice(0, 8);
      const tags = [...new Set(['fix-loop', 'red-green', matched.runner.replace(/[^a-z0-9-]+/g, '-')])];

      candidates.push({
        id: `mk-fix-${hash8}`,
        kind: 'recipe',
        class: `mk-fix-loop:mk-fix-${hash8}`,
        cue,
        note,
        files,
        fps,
        tags,
        runner: matched.runner,
        sev: 1.8,
        trust: 0.85,
        b: 0,
      });
      if (candidates.length >= maxCandidates) break;
    }
  }

  return candidates;
}

// ---------------------------------------------------------------------------
// Steal 2 (C5 + C9): Write-Time Supersession Advisor + Co-Surfacing
// ---------------------------------------------------------------------------

const CHANGE_MARKER_RE = /\b(?:instead\s+of|switch(?:ed|ing)?\s+(?:from|to)|replace(?:d|s|ing)?\s+\S+(?:\s+\S+){0,3}\s+with|migrat(?:ed?|ing)\s+(?:from|to)|mov(?:ed?|ing)\s+(?:from|to)|now\s+us(?:e|es|ing)|no\s+longer|stop\s+using|drop(?:ped|ping)?|deprecat(?:ed?|ing)|supersede(?:s|d)?|override(?:s|d)?|prefer\s+\S+(?:\s+\S+){0,3}\s+over|from\s+now\s+on|rather\s+than|revert(?:ed|ing)?\s+to|changed?\s+(?:from|to)|use\s+\S+(?:\s+\S+){0,2}\s+not\s+\S+)\b/i;

const SUPERSEDE_TARGET_RES = [
  /\binstead\s+of\s+([a-z0-9_./-]+(?:\s+[a-z0-9_./-]+){0,2})/i,
  /\bswitch(?:ed|ing)?\s+from\s+([a-z0-9_./-]+(?:\s+[a-z0-9_./-]+){0,2})\s+to\b/i,
  /\breplace(?:d|s|ing)?\s+([a-z0-9_./-]+(?:\s+[a-z0-9_./-]+){0,2})\s+with\b/i,
  /\bmigrat(?:ed?|ing)\s+from\s+([a-z0-9_./-]+(?:\s+[a-z0-9_./-]+){0,2})\s+to\b/i,
  /\bmov(?:ed?|ing)\s+from\s+([a-z0-9_./-]+(?:\s+[a-z0-9_./-]+){0,2})\s+to\b/i,
  /\bprefer\s+\S+(?:\s+\S+){0,2}\s+over\s+([a-z0-9_./-]+(?:\s+[a-z0-9_./-]+){0,2})/i,
  /\b(?:no\s+longer\s+use|stop\s+using|drop(?:ped)?|deprecat(?:ed?|ing))\s+([a-z0-9_./-]+(?:\s+[a-z0-9_./-]+){0,2})/i,
  /\brather\s+than\s+([a-z0-9_./-]+(?:\s+[a-z0-9_./-]+){0,2})/i,
  /\bnot\s+([a-z0-9_./-]+)\b/i,
];

function collectReplacedTargets(text) {
  const s = String(text || '');
  const out = new Set();
  for (const re of SUPERSEDE_TARGET_RES) {
    const m = s.match(re);
    if (m && m[1]) {
      for (const tok of tokenizeSubject(m[1])) out.add(tok);
    }
  }
  return out;
}

function isImmutableLayerOrClass(card) {
  if (!card || typeof card !== 'object') return true;
  if (card._layer === 'L1' || card._layer === 'L2') return true;
  const id = String(card.id || '');
  if (id.startsWith('mk-l1-')) return true;
  const cls = String(card.class || '').trim().toLowerCase();
  for (const p of PROTECTED_CLASSES) {
    if (cls === p || cls.startsWith(`${p}:`)) return true;
  }
  if (Array.isArray(card.tags) && card.tags.some((t) => PROTECTED_CLASSES.has(String(t || '').trim().toLowerCase()))) {
    return true;
  }
  return false;
}

function specificTagsOf(card) {
  if (!Array.isArray(card.tags)) return new Set();
  return new Set(
    card.tags
      .map((t) => String(t || '').trim().toLowerCase())
      .filter((t) => t && !t.startsWith('c3:') && !GENERIC_TAGS.has(t)),
  );
}

export function findSupersessionCandidates(newCard, existingCards, { max = 3, minScore = 0.35 } = {}) {
  if (!newCard || typeof newCard !== 'object' || !Array.isArray(existingCards) || existingCards.length === 0) {
    return [];
  }
  const newText = `${newCard.cue || ''} ${newCard.note || ''}`;
  const newTokens = new Set(tokenizeSubject(newCard.cue || ''));
  const newAllTokens = new Set(tokenizeSubject(newText));
  const newTags = specificTagsOf(newCard);
  const newFiles = new Set((Array.isArray(newCard.files) ? newCard.files : []).map(normalizeFilePath).filter(Boolean));
  const hasChangeMarker = CHANGE_MARKER_RE.test(newText);
  const replacedTokens = collectReplacedTargets(newText);
  const existingSupersedes = new Set(Array.isArray(newCard.supersedes) ? newCard.supersedes : []);

  const scored = [];

  for (const oldCard of existingCards) {
    if (!oldCard || typeof oldCard !== 'object' || !oldCard.id) continue;
    if (oldCard.id === newCard.id) continue;
    if (existingSupersedes.has(oldCard.id)) continue;
    if (oldCard.superseded_by) continue;
    if (isImmutableLayerOrClass(oldCard)) continue;
    if (hasDisjointScopeFacet(newCard, oldCard)) continue;

    const oldTokens = new Set(tokenizeSubject(oldCard.cue || ''));
    const oldTags = specificTagsOf(oldCard);
    const oldFiles = new Set((Array.isArray(oldCard.files) ? oldCard.files : []).map(normalizeFilePath).filter(Boolean));

    let sharedCueTokens = 0;
    for (const t of newTokens) if (oldTokens.has(t)) sharedCueTokens += 1;
    const unionSize = newTokens.size + oldTokens.size - sharedCueTokens;
    const jaccard = unionSize > 0 ? sharedCueTokens / unionSize : 0;
    const dice = (newTokens.size + oldTokens.size) > 0 ? (2 * sharedCueTokens) / (newTokens.size + oldTokens.size) : 0;

    if (jaccard >= 0.92 && !hasChangeMarker) continue;

    let sharedTags = 0;
    for (const t of newTags) if (oldTags.has(t)) sharedTags += 1;

    let sharedFiles = 0;
    for (const f of newFiles) if (oldFiles.has(f)) sharedFiles += 1;

    let replacedHitCount = 0;
    for (const rt of replacedTokens) {
      if (oldTokens.has(rt) || oldTags.has(rt)) replacedHitCount += 1;
    }

    const hasSubjectLink = sharedCueTokens >= 2
      || (sharedCueTokens >= 1 && (sharedTags >= 1 || sharedFiles >= 1 || replacedHitCount >= 1))
      || (sharedTags >= 1 && (hasChangeMarker || replacedHitCount >= 1))
      || (replacedHitCount >= 1 && newAllTokens.size > 0 && sharedCueTokens >= 1);
    if (!hasSubjectLink) continue;

    let score = 0;
    score += Math.min(0.45, dice * 0.65);
    if (sharedTags > 0) score += Math.min(0.30, sharedTags * 0.22);
    if (sharedFiles > 0) score += 0.15;
    if (hasChangeMarker) score += 0.18;
    if (replacedHitCount > 0) score += 0.28;
    score = Math.min(1.0, Math.round(score * 1000) / 1000);

    if (score >= minScore) {
      scored.push({
        id: oldCard.id,
        title: String(oldCard.cue || oldCard.id).slice(0, 100),
        score,
        hint: `supersedes: ["${oldCard.id}"]`,
      });
    }
  }

  scored.sort((a, b) => b.score - a.score || (a.id < b.id ? -1 : 1));
  return scored.slice(0, Math.max(0, max));
}

function parseCardMs(ts) {
  if (typeof ts === 'number') return Number.isFinite(ts) ? ts : NaN;
  if (ts instanceof Date) return Number.isFinite(ts.getTime()) ? ts.getTime() : NaN;
  if (typeof ts === 'string' && ts.trim()) {
    const parsed = Date.parse(ts);
    return Number.isFinite(parsed) ? parsed : NaN;
  }
  return NaN;
}

function cardTimestampMs(card) {
  if (!card || typeof card !== 'object') return NaN;
  const ev = parseCardMs(card.eventAt);
  if (Number.isFinite(ev)) return ev;
  const rec = parseCardMs(card.recordedAt);
  if (Number.isFinite(rec)) return rec;
  return NaN;
}

function areSameSubjectL3Pair(a, b) {
  if (!a || !b || a.id === b.id) return false;
  if (isImmutableLayerOrClass(a) || isImmutableLayerOrClass(b)) return false;
  if (Array.isArray(a.supersedes) && a.supersedes.includes(b.id)) return false;
  if (Array.isArray(b.supersedes) && b.supersedes.includes(a.id)) return false;
  if (hasDisjointScopeFacet(a, b)) return false;

  const tagsA = specificTagsOf(a);
  const tagsB = specificTagsOf(b);
  let sharedTags = 0;
  for (const t of tagsA) if (tagsB.has(t)) sharedTags += 1;

  const tokA = new Set(tokenizeSubject(a.cue || ''));
  const tokB = new Set(tokenizeSubject(b.cue || ''));
  let sharedToks = 0;
  for (const t of tokA) if (tokB.has(t)) sharedToks += 1;

  return sharedTags >= 1 || sharedToks >= 2;
}

export function annotateCoSurfacedOlder(results, { maxScoreDelta = 2.5 } = {}) {
  if (!Array.isArray(results) || results.length < 2) {
    return Array.isArray(results) ? results.map((r) => ({ ...r })) : [];
  }
  const items = results.map((r) => ({
    ...r,
    card: r && r.card ? { ...r.card } : r?.card,
  }));

  const olderToNewer = new Map();

  for (let i = 0; i < items.length; i += 1) {
    for (let j = i + 1; j < items.length; j += 1) {
      const a = items[i];
      const b = items[j];
      if (!a?.card || !b?.card) continue;
      if (!areSameSubjectL3Pair(a.card, b.card)) continue;
      const scoreDelta = Math.abs(Number(a.score || 0) - Number(b.score || 0));
      if (scoreDelta > maxScoreDelta) continue;

      const tsA = cardTimestampMs(a.card);
      const tsB = cardTimestampMs(b.card);
      if (!Number.isFinite(tsA) || !Number.isFinite(tsB) || tsA === tsB) continue;

      const [olderItem, newerItem, newerTs] = tsA < tsB ? [a, b, tsB] : [b, a, tsA];
      const prev = olderToNewer.get(olderItem.card.id);
      if (!prev || newerTs > prev.newerTs) {
        olderToNewer.set(olderItem.card.id, { newerId: newerItem.card.id, newerTs });
      }
    }
  }

  if (olderToNewer.size === 0) return items;

  for (const item of items) {
    const info = olderToNewer.get(item.card.id);
    if (!info) continue;
    const tag = `(older than ${info.newerId})`;
    item.olderThanId = info.newerId;
    item.coSurfacedAnnotation = tag;
    const baseCue = String(item.card.cue || '');
    if (!baseCue.includes(tag)) {
      item.card.cue = `${baseCue} ${tag}`.trim();
    }
  }

  for (const [olderId, { newerId }] of olderToNewer.entries()) {
    const olderIdx = items.findIndex((x) => x.card && x.card.id === olderId);
    const newerIdx = items.findIndex((x) => x.card && x.card.id === newerId);
    if (olderIdx >= 0 && newerIdx >= 0 && olderIdx < newerIdx) {
      const [newerItem] = items.splice(newerIdx, 1);
      items.splice(olderIdx, 0, newerItem);
    }
  }

  return items;
}
