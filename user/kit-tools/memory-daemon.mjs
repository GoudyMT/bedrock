#!/usr/bin/env node
// Memory 2.0 Warm-Standby Daemon, Quiet Daemon Bridge, and 5-WHYS-L3-DREAM-SPIN Option A (V275-MEM20-FAST U6).
// Pure Node ESM, zero external deps, pure ASCII, zero network calls, zero dynamic import, 100% OS-portable.
//
// Subcommands:
//   ensure            - Start warm-standby daemon (WMI Win32_Process.Create on Windows, detached on POSIX)
//   status            - Check atomic PID state file + live IPC ping
//   stop              - Cleanly terminate daemon and remove owned PID state file
//   serve             - Run warm-standby IPC daemon (Named Pipe on Windows, 0700/0600 UDS on POSIX)
//   ping              - Send live ping over IPC pipe
//   push              - Send a real tray-box item (inbox_push) over the live pipe
//   recall            - Query live Adaptive Local Recall + L5 Global Shelf + Conflict Ladder over IPC
//   dream             - Trigger an on-demand dream and drain cycle over IPC
//   verify-graduation - Run read-only graduation readiness checks
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import {
  resolveBedrockMemoryPaths,
  ensureL3HmacKey,
  buildL0BaseHeader,
  writeTextAtomic,
  hasSymlinkAncestor,
} from './memory-etch.mjs';
import {
  resolveIpcEndpoint,
  computeNamespaceHash,
  createIpcServer,
  createIpcClient,
  DEFAULT_MAX_STRIKES,
  DEFAULT_REQUEST_TIMEOUT_MS,
  DEFAULT_IPC_BACKLOG,
} from './memory-ipc.mjs';
import {
  buildAdaptiveRecallIndex,
  runAdaptiveLocalRecall,
} from './memory-hybrid.mjs';
import {
  resolveConflictLadder,
  loadTrunksStore,
  countTrunksAndBranches,
  L4_ARCHIVE_FILENAME,
  L5_NOMINEES_FILENAME,
} from './memory-v2.mjs';
import { readL5Shelf } from './memory-l5.mjs';
import {
  enqueueTrayNote,
  createRotatingTrayWriter,
  listTrayFilesSorted,
  drainAllTrayFiles,
  TRAY_FILENAME,
} from './memory-tray.mjs';
import {
  CURATOR_MODES,
  createMemoryCurator,
} from './memory-curator.mjs';
import {
  evaluateDreamTriggers,
  executeDreamPass,
  runDreamPassV2,
  assessL1OverflowV2,
  sanitizeCardForL5,
  verifyRuleCoverageAcrossLayers,
  signL3CardRow,
  verifyL3CardRow,
  acquireGraduationLock,
  releaseGraduationLock,
  rollbackGraduation,
  renderL0BootWithStylePin,
  loadAccessStatsFromBaseline,
  loadDreamState,
  saveDreamStateAtomic,
  readJsonlCardsSafe,
  emitL1FlagEvent,
  DREAM_EVENTS_FILENAME,
  L1_CAP_BYTES,
} from './memory-dream-core.mjs';
import { isMemoryKilled } from './memory-kill.mjs';

export {
  createRotatingTrayWriter,
  computeNamespaceHash,
  executeDreamPass,
  emitL1FlagEvent,
  DREAM_EVENTS_FILENAME,
  L1_CAP_BYTES,
  TRAY_FILENAME,
};

export const L3_CAP_BYTES = 131072;

const __filename = fileURLToPath(import.meta.url);

export const DAEMON_MODE = 'memory-2.0';
export const DEFAULT_NAMESPACE = 'method-kit-memory-2.0';
export const DEFAULT_IDLE_MS = 30 * 60 * 1000;
export const DEFAULT_DREAM_CHECK_INTERVAL_MS = 60 * 1000;
export const DEFAULT_ZERO_PROGRESS_COOLDOWN_MS = 30 * 60 * 1000;
export const STATE_FILENAME = 'mk-memory-daemon.json';
export const LAUNCH_CONFIG_FILENAME = 'mk-memory-daemon-launch.json';
export const LOG_FILENAME = 'mk-memory-daemon.log';
export const GRADUATION_INBOX_FILENAME = 'graduation-inbox.jsonl';
export const LAUNCH_CONFIG_MAX_BYTES = 4096;
export const GRADUATION_INBOX_TASK_ID = 'mk-dream-graduation-queue';
export const L3_PRESSURE_INBOX_TASK_ID = 'mk-dream-l3-pressure';

const LAUNCH_CONFIG_KEYS = Object.freeze([
  'execPath',
  'daemonScript',
  'mkRoot',
  'stateFile',
  'namespace',
  'idleMs',
  'trayPath',
  'l5Dir',
  'endpoint',
]);
const UNSAFE_LAUNCH_CHARS = /["'`$%^&|<>;!*?\x00-\x1f\x7f]|[^\x20-\x7e]/;
const PRINTABLE_ASCII_TEXT = /^[\x20-\x7e\r\n]*$/;
const SAFE_LAUNCH_ENV = /^(?:PATH|PATHEXT|HOME|USER|LOGNAME|USERPROFILE|HOMEDRIVE|HOMEPATH|SYSTEMROOT|SYSTEMDRIVE|WINDIR|COMSPEC|TEMP|TMP|TMPDIR|APPDATA|LOCALAPPDATA|PROGRAMDATA|PROGRAMFILES|PROGRAMFILES\(X86\)|LANG|LC_[A-Z_]+|MK_MEM_DAEMON_STATE|MK_L5_GLOBAL_DIR)$/i;

const WMI_PS_SCRIPT = [
  "$ErrorActionPreference = 'Stop'",
  '$p = $env:MK_MEM_LAUNCH_CONFIG',
  'if (-not $p -or -not (Test-Path -LiteralPath $p -PathType Leaf)) { exit 3 }',
  '$it = Get-Item -LiteralPath $p -Force',
  'if ($it.Attributes -band [IO.FileAttributes]::ReparsePoint) { exit 4 }',
  'if ($it.Length -gt 4096) { exit 5 }',
  '$c = Get-Content -LiteralPath $p -Raw -Encoding Ascii | ConvertFrom-Json',
  'if (-not $c.execPath -or -not $c.daemonScript -or -not $c.mkRoot -or -not $c.stateFile -or -not $c.namespace) { exit 6 }',
  '$idleMs = [int]$c.idleMs',
  'if ($idleMs -lt 1000) { $idleMs = 1800000 }',
  '$cmd = \'"\' + $c.execPath + \'" "\' + $c.daemonScript + \'" serve --root "\' + $c.mkRoot + \'" --state-file "\' + $c.stateFile + \'" --namespace "\' + $c.namespace + \'" --idle-ms \' + $idleMs',
  'if ($c.trayPath) { $cmd = $cmd + \' --tray-path "\' + $c.trayPath + \'"\' }',
  'if ($c.l5Dir) { $cmd = $cmd + \' --l5-dir "\' + $c.l5Dir + \'"\' }',
  'if ($c.endpoint) { $cmd = $cmd + \' --endpoint "\' + $c.endpoint + \'"\' }',
  "$sc = [System.Management.ManagementClass]'\\\\.\\root\\cimv2:Win32_ProcessStartup'",
  '$si = $sc.CreateInstance()',
  '$si.ShowWindow = 0',
  "$r = ([System.Management.ManagementClass]'\\\\.\\root\\cimv2:Win32_Process').Create($cmd, $c.mkRoot, $si)",
  'if ($r.ReturnValue -ne 0) { exit (10 + [int]$r.ReturnValue) }',
  'Write-Output $r.ProcessId',
].join('\n');

export const WMI_ENCODED_COMMAND = Buffer.from(WMI_PS_SCRIPT, 'utf16le').toString('base64');

const isObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const SLEEP_ARR = new Int32Array(new SharedArrayBuffer(4));
const sleepMs = (ms) => Atomics.wait(SLEEP_ARR, 0, 0, ms);

function normPath(p) {
  const s = String(p).replace(/^\\\\\?\\UNC\\/, '\\\\').replace(/^\\\\\?\\/, '');
  return process.platform === 'win32' ? s.toLowerCase() : s;
}

function realOrResolved(p) {
  const full = path.resolve(String(p || process.cwd()));
  try {
    return fs.realpathSync.native(full);
  } catch {
    return full;
  }
}

function checkMemoryKilledFailClosed(killOpts) {
  try {
    return Boolean(isMemoryKilled(killOpts));
  } catch {
    return true;
  }
}

export function isUncPath(p) {
  return /^[\\/]{2}/.test(String(p));
}

export function isSafeLaunchPath(targetPath, platform = process.platform) {
  if (typeof targetPath !== 'string' || targetPath.length === 0) return false;
  if (isUncPath(targetPath) || UNSAFE_LAUNCH_CHARS.test(targetPath)) return false;
  if (/[\\/]$/.test(targetPath)) return false;
  const parts = targetPath.split(/[\\/]/);
  if (parts.includes('..')) return false;
  if (platform === 'win32') return /^[A-Za-z]:[\\/]/.test(targetPath);
  return targetPath.startsWith('/');
}

export function isSafeNamedPipe(p) {
  return typeof p === 'string' && /^\\\\\.\\pipe\\[A-Za-z0-9._-]+$/.test(p);
}

// ---------------------------------------------------------------------------
// 1. Portable State / Tray / Launch Paths & Atomic State File Helpers
// ---------------------------------------------------------------------------

export function deriveRepoHash(mkRoot = process.cwd()) {
  const realRoot = realOrResolved(mkRoot);
  return crypto.createHash('sha256').update(normPath(realRoot)).digest('hex').slice(0, 12);
}

export function deriveDefaultNamespace(mkRoot = null) {
  if (typeof mkRoot === 'string' && mkRoot.trim()) {
    return `${DEFAULT_NAMESPACE}-${deriveRepoHash(mkRoot)}`;
  }
  return DEFAULT_NAMESPACE;
}

export function resolveDaemonStateFile({
  stateFile = null,
  stateDir = null,
  mkRoot = null,
  env = process.env,
  homeDir = os.homedir(),
} = {}) {
  if (typeof stateFile === 'string' && stateFile.trim()) {
    return path.resolve(stateFile.trim());
  }
  const fileName = (typeof mkRoot === 'string' && mkRoot.trim())
    ? `mk-memory-daemon-${deriveRepoHash(mkRoot)}.json`
    : STATE_FILENAME;
  if (typeof stateDir === 'string' && stateDir.trim()) {
    return path.join(path.resolve(stateDir.trim()), fileName);
  }
  if (env && typeof env.MK_MEM_DAEMON_STATE === 'string' && env.MK_MEM_DAEMON_STATE.trim()) {
    return path.resolve(env.MK_MEM_DAEMON_STATE.trim());
  }
  return path.join(path.resolve(String(homeDir || os.homedir())), '.method-kit', 'run', fileName);
}

export function resolveDefaultTrayPath(mkRoot = process.cwd(), trayPath = null) {
  if (typeof trayPath === 'string' && trayPath.trim()) {
    return path.resolve(trayPath.trim());
  }
  const paths = resolveBedrockMemoryPaths(realOrResolved(mkRoot));
  return path.join(paths.kitMemDir, TRAY_FILENAME);
}

function writeFileAtomicPlain(dir, fileName, text, { maxBytes = null } = {}) {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  let dirSt;
  try {
    dirSt = fs.lstatSync(dir);
  } catch (e) {
    return { ok: false, error: `stateDir unreadable (${e.code || e.message})`, file: null };
  }
  if (dirSt.isSymbolicLink() || !dirSt.isDirectory()) {
    return { ok: false, error: 'stateDir is not a plain folder', file: null };
  }
  const file = path.join(dir, fileName);
  const existing = fs.lstatSync(file, { throwIfNoEntry: false });
  if (existing && (existing.isSymbolicLink() || !existing.isFile())) {
    return { ok: false, error: `${fileName} is a symlink or not a plain file`, file: null };
  }
  const tmp = `${file}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
  try {
    fs.writeFileSync(tmp, text, { flag: 'wx', mode: 0o600 });
    for (let i = 0; ; i += 1) {
      try {
        const before = fs.lstatSync(file, { throwIfNoEntry: false });
        if (before && (before.isSymbolicLink() || !before.isFile())) {
          fs.rmSync(tmp, { force: true });
          return { ok: false, error: `${fileName} is a symlink or not a plain file`, file: null };
        }
        fs.renameSync(tmp, file);
        break;
      } catch (e) {
        if (i >= 10 || !['EPERM', 'EACCES', 'EBUSY'].includes(e.code)) {
          fs.rmSync(tmp, { force: true });
          return { ok: false, error: `cannot write ${fileName} (${e.code || e.message})`, file: null };
        }
        sleepMs(15 * (i + 1));
      }
    }
    const after = fs.lstatSync(file);
    if (after.isSymbolicLink() || !after.isFile() || (maxBytes !== null && after.size > maxBytes)) {
      return { ok: false, error: `${fileName} failed post-write verification`, file: null };
    }
    return { ok: true, error: null, file };
  } catch (e) {
    try { fs.rmSync(tmp, { force: true }); } catch {}
    return { ok: false, error: `cannot write ${fileName} (${e.code || e.message})`, file: null };
  }
}

export function writeStateFileAtomic(stateFile, state) {
  const abs = path.resolve(String(stateFile));
  if (hasSymlinkAncestor(abs)) {
    return { ok: false, error: `stateFile traverses symlink: ${abs}`, file: null };
  }
  const text = `${JSON.stringify(state, null, 2)}\n`;
  return writeFileAtomicPlain(path.dirname(abs), path.basename(abs), text);
}

export function readStateFile(stateFile) {
  if (!stateFile) return null;
  const abs = path.resolve(String(stateFile));
  try {
    const st = fs.lstatSync(abs);
    if (st.isSymbolicLink() || !st.isFile()) return null;
    const data = JSON.parse(fs.readFileSync(abs, 'utf8'));
    return isObject(data) ? data : null;
  } catch {
    return null;
  }
}

export function removeStateFileIfOwner(stateFile, pid) {
  if (!stateFile) return false;
  const abs = path.resolve(String(stateFile));
  const current = readStateFile(abs);
  if (current && Number.isInteger(pid) && current.pid !== pid) return false;
  try {
    fs.rmSync(abs, { force: true });
    return true;
  } catch {
    return false;
  }
}

export function appendRuntimeLog(stateFile, kind, errOrMsg) {
  if (!stateFile) return;
  const dir = path.dirname(path.resolve(String(stateFile)));
  const detail = errOrMsg instanceof Error
    ? `${errOrMsg.message}\n${errOrMsg.stack || ''}`
    : String(errOrMsg ?? '');
  const line = `[${new Date().toISOString()}] pid=${process.pid} ${kind}: ${detail.trim()}\n`;
  try {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    const dirSt = fs.lstatSync(dir);
    if (dirSt.isSymbolicLink() || !dirSt.isDirectory()) return;
    const logPath = path.join(dir, LOG_FILENAME);
    const existing = fs.lstatSync(logPath, { throwIfNoEntry: false });
    if (existing && (existing.isSymbolicLink() || !existing.isFile())) return;
    fs.appendFileSync(logPath, line, { encoding: 'utf8', mode: 0o600 });
  } catch {
    // Best-effort runtime logging
  }
}

export function pidAlive(pid) {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err !== null && typeof err === 'object' && err.code === 'EPERM';
  }
}

// ---------------------------------------------------------------------------
// 2. WMI Launch Config Validation & Plan (Windows Detached Persistence)
// ---------------------------------------------------------------------------

export function validateLaunchConfig(cfg, opts = {}) {
  if (!isObject(cfg)) return { ok: false, errors: ['launch config is not an object'], config: null };
  const platform = opts.platform ?? process.platform;
  const errors = [];
  for (const k of Object.keys(cfg)) {
    if (!LAUNCH_CONFIG_KEYS.includes(k)) errors.push(`unknown launch config key ${k}`);
  }
  const expectedExec = realOrResolved(opts.execPath ?? process.execPath);
  const expectedScript = realOrResolved(opts.daemonScript ?? __filename);
  const samePath = (a, b) => normPath(realOrResolved(a)) === normPath(realOrResolved(b));

  if (!isSafeLaunchPath(cfg.execPath, platform) || !samePath(cfg.execPath, expectedExec)) {
    errors.push('execPath is not pinned to process.execPath');
  }
  if (!isSafeLaunchPath(cfg.daemonScript, platform) || !samePath(cfg.daemonScript, expectedScript)) {
    errors.push('daemonScript is not pinned to resolved memory-daemon.mjs');
  }
  if (!isSafeLaunchPath(cfg.mkRoot, platform)) errors.push('mkRoot is not a safe local path');
  if (!isSafeLaunchPath(cfg.stateFile, platform)) errors.push('stateFile is not a safe local path');
  if (typeof cfg.namespace !== 'string' || !/^[A-Za-z0-9._-]{1,64}$/.test(cfg.namespace)) {
    errors.push('namespace must be 1..64 safe ASCII chars');
  }
  const idleMs = Number(cfg.idleMs);
  if (!Number.isInteger(idleMs) || idleMs < 1000 || idleMs > 24 * 60 * 60 * 1000) {
    errors.push('idleMs must be an integer between 1000 and 86400000');
  }
  if (cfg.trayPath !== null && cfg.trayPath !== undefined && cfg.trayPath !== '') {
    if (!isSafeLaunchPath(cfg.trayPath, platform)) errors.push('trayPath is not a safe local path');
  }
  if (cfg.l5Dir !== null && cfg.l5Dir !== undefined && cfg.l5Dir !== '') {
    if (!isSafeLaunchPath(cfg.l5Dir, platform)) errors.push('l5Dir is not a safe local path');
  }
  if (cfg.endpoint !== null && cfg.endpoint !== undefined && cfg.endpoint !== '') {
    const validEp = platform === 'win32'
      ? isSafeNamedPipe(cfg.endpoint)
      : isSafeLaunchPath(cfg.endpoint, platform);
    if (!validEp) errors.push('endpoint is not a safe IPC endpoint');
  }

  const clean = {
    execPath: cfg.execPath,
    daemonScript: cfg.daemonScript,
    mkRoot: cfg.mkRoot,
    stateFile: cfg.stateFile,
    namespace: cfg.namespace,
    idleMs,
    trayPath: cfg.trayPath || '',
    l5Dir: cfg.l5Dir || '',
    endpoint: cfg.endpoint || '',
  };
  const text = `${JSON.stringify(clean)}\n`;
  if (!PRINTABLE_ASCII_TEXT.test(text)) errors.push('launch config holds non-ASCII text');
  if (Buffer.byteLength(text, 'utf8') > LAUNCH_CONFIG_MAX_BYTES) {
    errors.push(`launch config exceeds ${LAUNCH_CONFIG_MAX_BYTES} bytes`);
  }
  return { ok: errors.length === 0, errors, config: errors.length === 0 ? clean : null };
}

export function writeLaunchConfig(stateDir, cfg, opts = {}) {
  const v = validateLaunchConfig(cfg, opts);
  if (!v.ok) return { ok: false, errors: v.errors, file: null };
  const text = `${JSON.stringify(v.config)}\n`;
  const written = writeFileAtomicPlain(stateDir, LAUNCH_CONFIG_FILENAME, text, { maxBytes: LAUNCH_CONFIG_MAX_BYTES });
  if (!written.ok) return { ok: false, errors: [written.error], file: null };
  return { ok: true, errors: [], file: written.file, config: v.config };
}

export function wmiLaunchPlan({ configFile, platform = process.platform, env = process.env } = {}) {
  if (platform !== 'win32') return null;
  if (!isSafeLaunchPath(configFile, 'win32')) return null;
  const names = Object.keys(env || {});
  const get = (name) => env[names.find((k) => k.toUpperCase() === name.toUpperCase())];
  const system = get('SystemRoot') || get('windir');
  if (!system || !isSafeLaunchPath(system, 'win32')) return null;
  const clean = Object.fromEntries(names.filter((k) => SAFE_LAUNCH_ENV.test(k)).map((k) => [k, env[k]]));
  clean.MK_MEM_LAUNCH_CONFIG = configFile;
  return {
    cmd: path.win32.join(system, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe'),
    args: ['-NoProfile', '-NonInteractive', '-WindowStyle', 'Hidden', '-EncodedCommand', WMI_ENCODED_COMMAND],
    env: clean,
  };
}

// ---------------------------------------------------------------------------
// 3. Portable Bedrock Graduation Inbox Helpers (.git/kit-memory/graduation-inbox.jsonl)
// ---------------------------------------------------------------------------

export function resolveGraduationInboxPath({
  inboxPath = null,
  mkRoot = process.cwd(),
  mkDir = null,
} = {}) {
  if (typeof inboxPath === 'string' && inboxPath.trim()) {
    return path.resolve(inboxPath.trim());
  }
  const base = mkRoot || mkDir || process.cwd();
  const paths = resolveBedrockMemoryPaths(realOrResolved(base));
  return path.join(paths.kitMemDir, GRADUATION_INBOX_FILENAME);
}

export function listGraduationInboxItems({
  inboxPath = null,
  mkRoot = process.cwd(),
} = {}) {
  const target = resolveGraduationInboxPath({ inboxPath, mkRoot });
  try {
    if (hasSymlinkAncestor(target)) {
      return { ok: false, error: `inboxPath traverses symlink: ${target}`, items: [], count: 0, inboxPath: target };
    }
    const existing = fs.lstatSync(target, { throwIfNoEntry: false });
    if (!existing) {
      return { ok: true, error: null, items: [], count: 0, inboxPath: target };
    }
    if (existing.isSymbolicLink() || !existing.isFile()) {
      return { ok: false, error: `inboxPath is not a plain file: ${target}`, items: [], count: 0, inboxPath: target };
    }
    const raw = fs.readFileSync(target, 'utf8');
    const items = [];
    for (const line of raw.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      try {
        const parsed = JSON.parse(trimmed);
        if (isObject(parsed)) items.push(parsed);
      } catch {
        // Skip malformed JSONL line
      }
    }
    return { ok: true, error: null, items, count: items.length, inboxPath: target };
  } catch (err) {
    return {
      ok: false,
      error: String(err && err.message ? err.message : err),
      items: [],
      count: 0,
      inboxPath: target,
    };
  }
}

export function pushGraduationInboxItem(item, {
  inboxPath = null,
  mkRoot = process.cwd(),
} = {}) {
  const target = resolveGraduationInboxPath({ inboxPath, mkRoot });
  if (!isObject(item)) {
    return { ok: false, error: 'inbox item must be an object', item: null, count: 0, inboxPath: target };
  }
  const listed = listGraduationInboxItems({ inboxPath: target, mkRoot });
  if (!listed.ok) {
    return { ok: false, error: listed.error, item: null, count: 0, inboxPath: target };
  }
  const record = {
    ...item,
    id: String(item.id || `grad-${crypto.randomBytes(6).toString('hex')}`).trim(),
    title: String(item.title || '').trim(),
    status: String(item.status || 'ready').trim(),
    taskId: String(item.taskId || GRADUATION_INBOX_TASK_ID).trim(),
    artifactPaths: Array.isArray(item.artifactPaths) ? item.artifactPaths.map((p) => String(p)) : [],
    summary: String(item.summary || '').trim(),
    createdAt: typeof item.createdAt === 'string' && item.createdAt.trim()
      ? item.createdAt.trim()
      : new Date().toISOString(),
  };
  const nextItems = [...listed.items, record];
  try {
    const body = `${nextItems.map((row) => JSON.stringify(row)).join('\n')}\n`;
    writeTextAtomic(target, body);
    return { ok: true, error: null, item: record, count: nextItems.length, inboxPath: target };
  } catch (err) {
    return {
      ok: false,
      error: String(err && err.message ? err.message : err),
      item: null,
      count: listed.count,
      inboxPath: target,
    };
  }
}

export function popGraduationInboxItem({
  id = null,
  inboxPath = null,
  mkRoot = process.cwd(),
} = {}) {
  const target = resolveGraduationInboxPath({ inboxPath, mkRoot });
  const listed = listGraduationInboxItems({ inboxPath: target, mkRoot });
  if (!listed.ok) {
    return { ok: false, error: listed.error, item: null, remaining: 0, inboxPath: target };
  }
  const targetId = typeof id === 'string' ? id.trim() : '';
  const idx = targetId
    ? listed.items.findIndex((row) => row && row.id === targetId)
    : (listed.items.length > 0 ? 0 : -1);
  if (idx < 0) {
    return { ok: true, error: null, item: null, remaining: listed.items.length, inboxPath: target };
  }
  const popped = listed.items[idx];
  const remaining = listed.items.filter((_, i) => i !== idx);
  try {
    const body = remaining.length > 0
      ? `${remaining.map((row) => JSON.stringify(row)).join('\n')}\n`
      : '';
    writeTextAtomic(target, body);
    return { ok: true, error: null, item: popped, remaining: remaining.length, inboxPath: target };
  } catch (err) {
    return {
      ok: false,
      error: String(err && err.message ? err.message : err),
      item: null,
      remaining: listed.items.length,
      inboxPath: target,
    };
  }
}

// ---------------------------------------------------------------------------
// 4. Live Memory Store Loaders (Local L1/L2/L3 + L5 Global Shelf + Tray Count)
// ---------------------------------------------------------------------------

function countTrayLinesSafe(trayPath) {
  if (!trayPath) return 0;
  try {
    const dir = path.dirname(trayPath);
    const fileName = path.basename(trayPath);
    if (!fs.existsSync(dir)) return 0;
    const { files } = listTrayFilesSorted(dir, { fileName, archivePrefix: 'tray' });
    let total = 0;
    for (const f of files) {
      const full = path.join(dir, f);
      if (!fs.existsSync(full)) continue;
      const raw = fs.readFileSync(full, 'utf8');
      total += raw.split(/\r?\n/).filter((l) => l.trim().length > 0).length;
    }
    return total;
  } catch {
    return 0;
  }
}

function statFileBytesSafe(filePath) {
  if (!filePath || !fs.existsSync(filePath) || hasSymlinkAncestor(filePath)) return 0;
  try {
    const st = fs.statSync(filePath);
    return st && st.isFile() ? Math.max(0, Number(st.size) || 0) : 0;
  } catch {
    return 0;
  }
}

export function computeLiveShelfOccupancy({
  mkRoot = process.cwd(),
  l1CapBytes = L1_CAP_BYTES,
  l3CapBytes = L3_CAP_BYTES,
} = {}) {
  const realRoot = realOrResolved(mkRoot);
  const paths = resolveBedrockMemoryPaths(realRoot);
  const l1Bytes = statFileBytesSafe(paths.l1Path);
  const l3Bytes = statFileBytesSafe(paths.l3Path);
  const safeL1Cap = Math.max(1, Number(l1CapBytes) || L1_CAP_BYTES);
  const safeL3Cap = Math.max(1, Number(l3CapBytes) || L3_CAP_BYTES);
  const l1Pct = Math.min(100, Math.round((l1Bytes / safeL1Cap) * 1000) / 10);
  const l3Pct = Math.min(100, Math.round((l3Bytes / safeL3Cap) * 1000) / 10);
  return {
    l3Bytes,
    l3CapBytes: safeL3Cap,
    l3Pct,
    shelfPct: l3Pct,
    l1Bytes,
    l1CapBytes: safeL1Cap,
    l1Pct,
  };
}

export function loadProjectCards({ mkRoot = process.cwd(), extraCards = [] } = {}) {
  const realRoot = realOrResolved(mkRoot);
  const paths = resolveBedrockMemoryPaths(realRoot);
  const l1 = readJsonlCardsSafe(paths.l1Path, 'L1');
  const l2 = readJsonlCardsSafe(paths.l2Path, 'L2');
  const l3 = readJsonlCardsSafe(paths.l3Path, 'L3');
  const extra = Array.isArray(extraCards) ? extraCards : [];
  return [...l1, ...l2, ...l3, ...extra];
}

export function loadL4ArchiveCards(mkRoot = process.cwd()) {
  const realRoot = realOrResolved(mkRoot);
  const paths = resolveBedrockMemoryPaths(realRoot);
  const l4Path = path.join(paths.kitMemDir, L4_ARCHIVE_FILENAME);
  return readJsonlCardsSafe(l4Path, 'L4');
}

export function readL5NomineesCount(mkRoot = process.cwd()) {
  const realRoot = realOrResolved(mkRoot);
  const paths = resolveBedrockMemoryPaths(realRoot);
  const nomPath = path.join(paths.kitMemDir, L5_NOMINEES_FILENAME);
  if (!fs.existsSync(nomPath) || hasSymlinkAncestor(nomPath)) return 0;
  try {
    const parsed = JSON.parse(fs.readFileSync(nomPath, 'utf8'));
    if (Array.isArray(parsed)) return parsed.length;
    if (parsed && Array.isArray(parsed.nominees)) return parsed.nominees.length;
    if (parsed && Number.isFinite(Number(parsed.totalCandidates))) return Number(parsed.totalCandidates);
    return 0;
  } catch {
    return 0;
  }
}

export function loadDaemonStoreSnapshot(mkRoot = process.cwd()) {
  const realRoot = realOrResolved(mkRoot);
  const trunksStore = loadTrunksStore(realRoot);
  const l4Cards = loadL4ArchiveCards(realRoot);
  const l5NomineeCount = readL5NomineesCount(realRoot);
  const counts = countTrunksAndBranches(trunksStore.trunks);
  return {
    trunksStore,
    trunks: trunksStore.trunks,
    standaloneCardIds: trunksStore.standaloneCardIds,
    trunkCount: counts.trunkCount,
    branchCount: counts.branchCount,
    l4Count: l4Cards.length,
    l5NomineeCount,
  };
}

function enrichLatestDreamEventWithStoreCounts(mkRoot, { trunkCount, branchCount, l4Count, l5NomineeCount }) {
  const realRoot = realOrResolved(mkRoot);
  const paths = resolveBedrockMemoryPaths(realRoot);
  const eventsPath = path.join(paths.kitMemDir, DREAM_EVENTS_FILENAME);
  if (!fs.existsSync(eventsPath) || hasSymlinkAncestor(eventsPath)) return;
  try {
    const raw = fs.readFileSync(eventsPath, 'utf8');
    const lines = raw.split(/\r?\n/).filter((l) => l.trim().length > 0);
    if (lines.length === 0) return;
    let targetIdx = -1;
    let targetObj = null;
    for (let i = lines.length - 1; i >= 0; i -= 1) {
      try {
        const parsed = JSON.parse(lines[i]);
        if (parsed && parsed.event === 'mem:dream_done') {
          targetIdx = i;
          targetObj = parsed;
          break;
        }
      } catch {
        // skip malformed line
      }
    }
    if (targetIdx < 0 || !targetObj) return;
    targetObj.trunkCount = Number(trunkCount || 0);
    targetObj.branchCount = Number(branchCount || 0);
    targetObj.l4Count = Number(l4Count || 0);
    targetObj.l5NomineeCount = Number(l5NomineeCount || 0);
    if (targetObj.layerDiff && targetObj.layerDiff.after && typeof targetObj.layerDiff.after === 'object') {
      targetObj.layerDiff.after.L4 = Number(l4Count || 0);
      targetObj.layerDiff.after.L5Nominees = Number(l5NomineeCount || 0);
      targetObj.layerDiff.after.trunks = Number(trunkCount || 0);
      targetObj.layerDiff.after.branches = Number(branchCount || 0);
    }
    lines[targetIdx] = JSON.stringify(targetObj);
    writeFileAtomicPlain(path.dirname(eventsPath), path.basename(eventsPath), `${lines.join('\n')}\n`);
  } catch {
    // Best-effort telemetry enrichment
  }
}

export function runLiveRecallLocal({
  query = '',
  mkRoot = process.cwd(),
  l5Dir = null,
  env = process.env,
  includeL5 = true,
  topK = 3,
  minScore = 10.5,
  extraCards = [],
} = {}) {
  const localCards = loadProjectCards({ mkRoot, extraCards });
  let l5Cards = [];
  let l5QuarantinedCount = 0;
  if (includeL5) {
    try {
      const l5Res = readL5Shelf({ l5Dir, env, shelf: 'active', includeCore: true });
      l5Cards = Array.isArray(l5Res.cards) ? l5Res.cards : [];
      l5QuarantinedCount = Number(l5Res.tamperedCount || 0);
    } catch {
      l5Cards = [];
    }
  }
  const combined = [...localCards, ...l5Cards];
  const index = buildAdaptiveRecallIndex(combined, {
    checkFileExists: false,
    baseDir: mkRoot,
  });
  const recallRes = runAdaptiveLocalRecall(index, query, { topK, minScore });
  const ladder = resolveConflictLadder(recallRes.hits);
  return {
    abstain: recallRes.abstain,
    hits: ladder.winners,
    overridden: ladder.overridden,
    telemetryTags: ladder.telemetryTags,
    localCount: localCards.length,
    l5Count: l5Cards.length,
    l5QuarantinedCount,
    totalIndexed: index.N,
    latencyMs: Number((recallRes.latencyMs || 0).toFixed(3)),
  };
}

// ---------------------------------------------------------------------------
// 5. Quiet Daemon Bridge (Graduation Alert Digest, Dedup, Supersede, L3 Pressure)
// ---------------------------------------------------------------------------

export function computeGraduationInboxAlertDigest({ pendingItems = [], l1Pct = 0 } = {}) {
  const pending = (Array.isArray(pendingItems) ? pendingItems : [])
    .filter((it) => it && typeof it === 'object' && it.status === 'pending')
    .map((it) => ({
      id: String(it.itemId || it.cardId || '').trim(),
      action: String(it.action || '').trim(),
      cardHash: String(it.cardHash || '').trim(),
    }))
    .sort((a, b) => (
      a.id.localeCompare(b.id)
      || a.action.localeCompare(b.action)
      || a.cardHash.localeCompare(b.cardHash)
    ));
  const safePct = Number.isFinite(Number(l1Pct)) ? Math.max(0, Math.min(100, Number(l1Pct))) : 0;
  const l1PctBucket = Math.floor(safePct / 5) * 5;
  const digest = crypto
    .createHash('sha256')
    .update(JSON.stringify({ l1PctBucket, pending }))
    .digest('hex');
  return {
    digest,
    alertId: `mk-grad-${digest.slice(0, 16)}`,
    l1PctBucket,
    pendingCount: pending.length,
  };
}

export function stageGraduationInboxAlert({
  queue = null,
  l1Assessment = null,
  queuePath = null,
  dreamStatePath = null,
  lastInboxAlertDigest = null,
  inboxPath = null,
  mkRoot = process.cwd(),
  stateFile = null,
} = {}) {
  try {
    const items = Array.isArray(queue && queue.items) ? queue.items : [];
    const pendingItems = items.filter((it) => it && it.status === 'pending');
    if (pendingItems.length === 0) {
      return {
        ok: true,
        pushed: false,
        deduped: false,
        skipped: 'NO_PENDING_CANDIDATES',
        pendingCount: 0,
        digest: null,
        lastInboxAlertDigest: lastInboxAlertDigest || null,
      };
    }

    const l1Pct = Number.isFinite(Number(l1Assessment && l1Assessment.l1Pct))
      ? Number(l1Assessment.l1Pct)
      : 0;
    const pendingL1Savings = pendingItems
      .filter((it) => it.sourceLayer === 'L1')
      .reduce((sum, it) => sum + Math.max(0, Number(it.byteSavings || 0)), 0);
    const l1BytesNum = Number(l1Assessment && l1Assessment.l1Bytes);
    const l1CapNum = Number(l1Assessment && l1Assessment.l1CapBytes);
    const hasLiveL1Bytes = Number.isFinite(l1BytesNum) && Number.isFinite(l1CapNum) && l1CapNum > 0;
    const projectedL1Pct = hasLiveL1Bytes
      ? Math.max(0, Math.min(100, Math.round((Math.max(0, l1BytesNum - pendingL1Savings) / l1CapNum) * 1000) / 10))
      : (Number.isFinite(Number(l1Assessment && l1Assessment.projectedL1Pct))
        ? Number(l1Assessment.projectedL1Pct)
        : l1Pct);
    const byteSavings = pendingL1Savings > 0
      ? Math.round(pendingL1Savings)
      : (Number.isFinite(Number(l1Assessment && l1Assessment.potentialByteSavings))
        ? Math.max(0, Math.round(Number(l1Assessment.potentialByteSavings)))
        : 0);

    const { digest, alertId, l1PctBucket } = computeGraduationInboxAlertDigest({
      pendingItems,
      l1Pct,
    });

    let persistedDigest = typeof lastInboxAlertDigest === 'string' && lastInboxAlertDigest.trim()
      ? lastInboxAlertDigest.trim()
      : null;
    if (!persistedDigest && dreamStatePath) {
      try {
        const ds = loadDreamState(dreamStatePath);
        if (ds && typeof ds.lastInboxAlertDigest === 'string' && ds.lastInboxAlertDigest.trim()) {
          persistedDigest = ds.lastInboxAlertDigest.trim();
        }
      } catch {
        // Best-effort dream state read
      }
    }

    if (persistedDigest === digest) {
      return {
        ok: true,
        pushed: false,
        deduped: true,
        skipped: 'DIGEST_MATCH_STATE',
        pendingCount: pendingItems.length,
        digest,
        alertId,
        l1PctBucket,
        lastInboxAlertDigest: persistedDigest,
      };
    }

    const resolvedInboxPath = resolveGraduationInboxPath({
      inboxPath: inboxPath || '',
      mkRoot,
    });
    if (hasSymlinkAncestor(resolvedInboxPath)) {
      appendRuntimeLog(stateFile, 'graduation-inbox-symlink-blocked', resolvedInboxPath);
      return {
        ok: false,
        pushed: false,
        deduped: false,
        skipped: 'INBOX_SYMLINK_BLOCKED',
        error: `inboxPath traverses symlink: ${resolvedInboxPath}`,
        pendingCount: pendingItems.length,
        digest,
        alertId,
        inboxPath: resolvedInboxPath,
        lastInboxAlertDigest: persistedDigest,
      };
    }
    const existingInboxStat = fs.lstatSync(resolvedInboxPath, { throwIfNoEntry: false });
    if (existingInboxStat && (existingInboxStat.isSymbolicLink() || !existingInboxStat.isFile())) {
      const isSym = existingInboxStat.isSymbolicLink();
      appendRuntimeLog(
        stateFile,
        isSym ? 'graduation-inbox-symlink-blocked' : 'graduation-inbox-bridge-error',
        `inboxPath is not a plain file: ${resolvedInboxPath}`,
      );
      return {
        ok: false,
        pushed: false,
        deduped: false,
        skipped: isSym ? 'INBOX_SYMLINK_BLOCKED' : 'INBOX_IO_ERROR',
        error: `inboxPath is not a plain file: ${resolvedInboxPath}`,
        pendingCount: pendingItems.length,
        digest,
        alertId,
        inboxPath: resolvedInboxPath,
        lastInboxAlertDigest: persistedDigest,
      };
    }
    const listed = listGraduationInboxItems({ inboxPath: resolvedInboxPath, mkRoot });
    if (!listed.ok) {
      appendRuntimeLog(stateFile, 'graduation-inbox-bridge-error', listed.error || 'listGraduationInboxItems failed');
      return {
        ok: false,
        pushed: false,
        deduped: false,
        skipped: 'INBOX_IO_ERROR',
        error: listed.error || 'listGraduationInboxItems failed',
        pendingCount: pendingItems.length,
        digest,
        alertId,
        inboxPath: resolvedInboxPath,
        lastInboxAlertDigest: persistedDigest,
      };
    }

    const digestTag = `[digest:${digest.slice(0, 12)}]`;
    const alreadyOpen = listed.items.some((x) => (
      x
      && x.taskId === GRADUATION_INBOX_TASK_ID
      && (x.id === alertId || (typeof x.summary === 'string' && x.summary.includes(digestTag)))
    ));
    if (alreadyOpen) {
      if (dreamStatePath) {
        try {
          const ds = loadDreamState(dreamStatePath);
          if (ds.lastInboxAlertDigest !== digest) {
            saveDreamStateAtomic(dreamStatePath, { ...ds, lastInboxAlertDigest: digest });
          }
        } catch {
          // Best-effort state sync
        }
      }
      return {
        ok: true,
        pushed: false,
        deduped: true,
        skipped: 'ALREADY_OPEN_IN_INBOX',
        pendingCount: pendingItems.length,
        digest,
        alertId,
        l1PctBucket,
        inboxPath: resolvedInboxPath,
        lastInboxAlertDigest: digest,
      };
    }

    const l1PctStr = l1Pct.toFixed(1);
    const projPctStr = projectedL1Pct.toFixed(1);
    const count = pendingItems.length;
    const candWord = count === 1 ? 'graduation candidate' : 'graduation candidates';
    const title = `Memory L1 at ${l1PctStr}% -- ${count} ${candWord} ready for Owner OK`;
    const summary = `${count} pending Owner-review ${candWord}. L1 ${l1PctStr}% -> projected ${projPctStr}% after Owner OK (${byteSavings}B savings; l1Mutated=false). ${digestTag}`;
    const artifactPaths = queuePath ? [path.resolve(String(queuePath))] : [];

    const pushed = pushGraduationInboxItem({
      id: alertId,
      title,
      status: 'ready',
      taskId: GRADUATION_INBOX_TASK_ID,
      artifactPaths,
      summary,
    }, { inboxPath: resolvedInboxPath, mkRoot });

    if (!pushed.ok) {
      appendRuntimeLog(stateFile, 'graduation-inbox-bridge-error', pushed.error || 'pushGraduationInboxItem failed');
      return {
        ok: false,
        pushed: false,
        deduped: false,
        skipped: 'INBOX_IO_ERROR',
        error: pushed.error || 'pushGraduationInboxItem failed',
        pendingCount: count,
        digest,
        alertId,
        inboxPath: resolvedInboxPath,
        lastInboxAlertDigest: persistedDigest,
      };
    }

    // Supersede any older open graduation alerts so the inbox stays strictly 1 live alert (zero spam)
    let supersededCount = 0;
    for (const oldItem of listed.items) {
      if (oldItem && oldItem.taskId === GRADUATION_INBOX_TASK_ID && oldItem.id && oldItem.id !== alertId) {
        const popped = popGraduationInboxItem({ id: oldItem.id, inboxPath: resolvedInboxPath, mkRoot });
        if (popped && popped.ok && popped.item) {
          supersededCount += 1;
        }
      }
    }

    if (dreamStatePath) {
      try {
        const ds = loadDreamState(dreamStatePath);
        saveDreamStateAtomic(dreamStatePath, { ...ds, lastInboxAlertDigest: digest });
      } catch (err) {
        appendRuntimeLog(stateFile, 'graduation-inbox-bridge-error', err);
      }
    }

    return {
      ok: true,
      pushed: true,
      deduped: false,
      skipped: null,
      supersededCount,
      pendingCount: count,
      digest,
      alertId,
      l1PctBucket,
      inboxPath: resolvedInboxPath,
      item: pushed.item,
      lastInboxAlertDigest: digest,
    };
  } catch (err) {
    appendRuntimeLog(stateFile, 'graduation-inbox-bridge-error', err);
    return {
      ok: false,
      pushed: false,
      deduped: false,
      skipped: 'INBOX_IO_ERROR',
      error: String(err && err.message ? err.message : err),
      lastInboxAlertDigest: lastInboxAlertDigest || null,
    };
  }
}

function stageL3PressureInboxAlert({
  l3Bytes = 0,
  l3CapBytes = L3_CAP_BYTES,
  shelfPct = 0,
  cardCount = 0,
  lastDigest = null,
  inboxPath = null,
  mkRoot = process.cwd(),
  stateFile = null,
} = {}) {
  try {
    const pctBucket = Math.floor(Math.max(0, Math.min(100, Number(shelfPct) || 0)) / 5) * 5;
    const digest = crypto
      .createHash('sha256')
      .update(JSON.stringify({ kind: 'l3-zero-progress', pctBucket, cardCount: Number(cardCount || 0) }))
      .digest('hex');
    const alertId = `mem-l3-pressure-${digest.slice(0, 12)}`;
    if (lastDigest && lastDigest === digest) {
      return { ok: true, pushed: false, deduped: true, skipped: 'SAME_DIGEST', digest, alertId, lastDigest };
    }
    const resolvedInboxPath = resolveGraduationInboxPath({ inboxPath: inboxPath || '', mkRoot });
    const listed = listGraduationInboxItems({ inboxPath: resolvedInboxPath, mkRoot });
    if (!listed.ok) {
      appendRuntimeLog(stateFile, 'l3-pressure-inbox-list-error', listed.error || 'listGraduationInboxItems failed');
      return { ok: false, pushed: false, deduped: false, skipped: 'INBOX_IO_ERROR', error: listed.error, digest, alertId, lastDigest };
    }
    const digestTag = `[digest:${digest.slice(0, 12)}]`;
    const alreadyOpen = listed.items.some((x) => (
      x
      && x.taskId === L3_PRESSURE_INBOX_TASK_ID
      && (x.id === alertId || (typeof x.summary === 'string' && x.summary.includes(digestTag)))
    ));
    if (alreadyOpen) {
      return { ok: true, pushed: false, deduped: true, skipped: 'ALREADY_OPEN_IN_INBOX', digest, alertId, lastDigest: digest };
    }
    const pctStr = Number(shelfPct || 0).toFixed(1);
    const title = `Memory L3 at ${pctStr}% with 0 reclaimable bytes -- Owner review needed`;
    const summary = `L3 shelf is at ${pctStr}% (${l3Bytes}/${l3CapBytes} B, ${cardCount} active cards) and Dream freed 0 B. Cooldown engaged to prevent 60s spin. ${digestTag}`;
    const pushed = pushGraduationInboxItem({
      id: alertId,
      title,
      status: 'ready',
      taskId: L3_PRESSURE_INBOX_TASK_ID,
      artifactPaths: [],
      summary,
    }, { inboxPath: resolvedInboxPath, mkRoot });
    if (!pushed.ok) {
      appendRuntimeLog(stateFile, 'l3-pressure-inbox-push-error', pushed.error || 'pushGraduationInboxItem failed');
      return { ok: false, pushed: false, deduped: false, skipped: 'INBOX_IO_ERROR', error: pushed.error, digest, alertId, lastDigest };
    }
    return { ok: true, pushed: true, deduped: false, skipped: null, digest, alertId, item: pushed.item, lastDigest: digest };
  } catch (err) {
    appendRuntimeLog(stateFile, 'l3-pressure-inbox-error', err);
    return { ok: false, pushed: false, deduped: false, skipped: 'INBOX_IO_ERROR', error: String(err && err.message ? err.message : err), lastDigest };
  }
}

// ---------------------------------------------------------------------------
// 6. Warm-Standby Daemon Server (IPC Transport + Live Memory 2.0 Handlers)
// ---------------------------------------------------------------------------

export async function createMemoryDaemon({
  mkRoot = process.cwd(),
  namespace = null,
  endpoint = null,
  stateFile = null,
  stateDir = null,
  trayPath = null,
  l5Dir = null,
  inboxPath = null,
  killOpts = null,
  idleMs = DEFAULT_IDLE_MS,
  dreamCheckIntervalMs = DEFAULT_DREAM_CHECK_INTERVAL_MS,
  zeroProgressCooldownMs = DEFAULT_ZERO_PROGRESS_COOLDOWN_MS,
  l1CapBytes = L1_CAP_BYTES,
  l3CapBytes = L3_CAP_BYTES,
  backlog = DEFAULT_IPC_BACKLOG,
  writeState = true,
  platform = process.platform,
  env = process.env,
  homeDir = os.homedir(),
  onIdleShutdown = null,
} = {}) {
  const realRoot = realOrResolved(mkRoot);
  const effectiveNamespace = (typeof namespace === 'string' && namespace.trim())
    ? namespace.trim()
    : deriveDefaultNamespace(realRoot);
  const bedrockPaths = resolveBedrockMemoryPaths(realRoot);
  const resolvedStateFile = resolveDaemonStateFile({ stateFile, stateDir, mkRoot: realRoot, env, homeDir });
  const resolvedTrayPath = resolveDefaultTrayPath(realRoot, trayPath);
  const resolvedL5Dir = l5Dir ? path.resolve(String(l5Dir)) : null;
  const resolvedInboxPath = resolveGraduationInboxPath({ inboxPath: inboxPath || '', mkRoot: realRoot });
  const namespaceHash = computeNamespaceHash(effectiveNamespace);

  function resolveEffectiveKillOpts(overrideKillOpts = null) {
    if (killOpts && typeof killOpts === 'object') return killOpts;
    if (overrideKillOpts && typeof overrideKillOpts === 'object') return overrideKillOpts;
    return { repoRoot: realRoot };
  }

  // Hold .tray.lock once for the Warm Daemon's lifetime + 10ms group-commit fsyncSync
  const trayWriter = createRotatingTrayWriter(path.dirname(resolvedTrayPath), {
    fileName: path.basename(resolvedTrayPath),
    archivePrefix: 'tray',
    fsync: true,
    holdLock: true,
    groupCommitMs: 10,
  });

  let trayCount = countTrayLinesSafe(resolvedTrayPath);
  let storeSnap = loadDaemonStoreSnapshot(realRoot);
  let trunkCount = storeSnap.trunkCount;
  let branchCount = storeSnap.branchCount;
  let l4Count = storeSnap.l4Count;
  let l5NomineeCount = storeSnap.l5NomineeCount;
  let rev = 1;
  let newCardsSinceDream = trayCount;
  let lastActivityMs = Date.now();
  let lastDreamAtMs = 0;
  let lastDreamAt = null;
  let lastDreamHealth = null;
  let lastDreamSummary = null;
  let lastInboxAlertDigest = null;
  let lastInboxAlert = null;
  try {
    const initialDreamState = loadDreamState(path.join(bedrockPaths.kitMemDir, 'dream-state.json'));
    if (initialDreamState && initialDreamState.lastInboxAlertDigest) {
      lastInboxAlertDigest = initialDreamState.lastInboxAlertDigest;
    }
  } catch {
    // Best-effort initial digest load
  }
  let dreamInFlight = false;
  let lastDreamCheck = { fire: false, reason: 'not-due' };
  let dreamTimer = null;
  let zeroProgressCooldownUntilMs = 0;
  let consecutiveZeroProgressCycles = 0;
  let spinPreventedCount = 0;
  let lastL3PressureAlertDigest = null;
  let lastL3PressureAlert = null;
  const effectiveZeroProgressCooldownMs = Math.max(0, Number(zeroProgressCooldownMs) || 0);
  const startedAtIso = new Date().toISOString();

  function refreshStoreCounts() {
    storeSnap = loadDaemonStoreSnapshot(realRoot);
    trunkCount = storeSnap.trunkCount;
    branchCount = storeSnap.branchCount;
    l4Count = storeSnap.l4Count;
    l5NomineeCount = storeSnap.l5NomineeCount;
    return storeSnap;
  }

  function buildDreamTriggerState({ manualForce = false } = {}) {
    const nowMs = Date.now();
    const idleMinutes = Math.max(0, (nowMs - lastActivityMs) / 60_000);
    const hoursSinceLast = lastDreamAtMs > 0 ? Math.max(0, (nowMs - lastDreamAtMs) / 3_600_000) : 0;
    const occ = computeLiveShelfOccupancy({ mkRoot: realRoot, l1CapBytes, l3CapBytes });
    return {
      manualForce,
      newCardsSinceLast: newCardsSinceDream,
      idleMinutes,
      hoursSinceLast,
      shelfPct: occ.shelfPct,
      l3Bytes: occ.l3Bytes,
      l3CapBytes: occ.l3CapBytes,
      l1Pct: occ.l1Pct,
      l1Bytes: occ.l1Bytes,
      l1CapBytes: occ.l1CapBytes,
      contestedCount: 0,
      badVotesCount: 0,
    };
  }

  async function runDreamAndDrainCycle({
    manualForce = false,
    triggerReason = null,
    killOpts: callKillOpts = null,
  } = {}) {
    const effectiveKillOpts = resolveEffectiveKillOpts(callKillOpts);
    if (checkMemoryKilledFailClosed(effectiveKillOpts)) {
      return {
        ok: false,
        ran: false,
        killed: true,
        reason: 'memory-killed',
        trayCount,
        rev,
        lastDreamAt,
        lastDreamHealth,
        lastDreamSummary,
      };
    }

    if (dreamInFlight) {
      return {
        ok: true,
        ran: false,
        skipped: 'DREAM_IN_FLIGHT',
        trayCount,
        rev,
        lastDreamAt,
        lastDreamHealth,
        lastDreamSummary,
      };
    }

    const triggerState = buildDreamTriggerState({ manualForce });
    const triggerCheck = evaluateDreamTriggers(triggerState);
    lastDreamCheck = triggerCheck;
    if (!triggerCheck.fire) {
      return {
        ok: true,
        ran: false,
        trigger: triggerCheck,
        trayCount,
        rev,
        lastDreamAt,
        lastDreamHealth,
        lastDreamSummary,
      };
    }

    // Zero-progress cooldown breaker: halt 60s empty-dream spin and preserve rolling snapshots
    const nowCycleMs = Date.now();
    if (!manualForce && zeroProgressCooldownUntilMs > nowCycleMs && newCardsSinceDream === 0) {
      spinPreventedCount += 1;
      return {
        ok: true,
        ran: false,
        skipped: 'ZERO_PROGRESS_COOLDOWN',
        cooldownUntil: new Date(zeroProgressCooldownUntilMs).toISOString(),
        consecutiveZeroProgressCycles,
        spinPreventedCount,
        trigger: triggerCheck,
        trayCount,
        rev,
        lastDreamAt,
        lastDreamHealth,
        lastDreamSummary,
      };
    }

    dreamInFlight = true;
    const livePaths = resolveBedrockMemoryPaths(realRoot);
    const graduationQueuePath = path.join(livePaths.kitMemDir, 'graduation-queue.json');
    const graduationLockPath = `${graduationQueuePath}.lock`;
    // Acquire graduation lock BEFORE draining/consuming tray files so GRADUATION_LOCK_BUSY
    // never drops or deletes queued worker notes.
    const cycleGradLock = acquireGraduationLock(graduationLockPath);
    if (!cycleGradLock.ok) {
      dreamInFlight = false;
      return {
        ok: false,
        ran: false,
        reason: cycleGradLock.reason || 'GRADUATION_LOCK_BUSY',
        lockPath: cycleGradLock.lockPath || graduationLockPath,
        trayCount,
        rev,
        lastDreamAt,
        lastDreamHealth,
        lastDreamSummary,
      };
    }

    try {
      // (a) Immediate flush before drain, then peek queued notes without deleting until Dream Pass succeeds
      trayWriter.prepareForDrain();
      const drained = drainAllTrayFiles({
        trayPath: resolvedTrayPath,
        archivePrefix: 'tray',
        consume: false,
        lockHeld: trayWriter.isLockHeld(),
      });

      // Curate drained items through local-only NREM curator ($0, zero cloud/local LLM)
      const curator = createMemoryCurator({ mode: CURATOR_MODES.LOCAL_ONLY });
      const curatedBatch = await curator.curateBatch(drained.items);
      const curatedCards = curatedBatch.results
        .filter((r) => r && r.ok && r.card)
        .map((r) => ({
          ...r.card,
          _layer: 'L3',
          curatedPath: r.path,
          curatedState: r.state,
        }));

      // (b) Run Option A Dream Pass V2 with real baseline hits, persisted dream-state/trunks/L4/L5 nominees,
      //     atomic top-of-pass graduation lock, L5-aware L0 Boot, and unified single mem:l1_flag
      const beforeStore = refreshStoreCounts();
      const l1Path = livePaths.l1Path;
      const l2Path = livePaths.l2Path;
      const l3Path = livePaths.l3Path;
      const l3KeyPath = livePaths.hmacKeyPath;
      const baselinePath = livePaths.metricsPath;
      const dreamStatePath = path.join(livePaths.kitMemDir, 'dream-state.json');
      const dreamSnapshotsDir = path.join(livePaths.kitMemDir, 'dream-snapshots');
      const feedPath = path.join(livePaths.kitMemDir, DREAM_EVENTS_FILENAME);
      const l3HmacKey = ensureL3HmacKey(l3KeyPath, { createIfMissing: false });

      const liveCards = loadProjectCards({ mkRoot: realRoot });
      const liveL1Cards = liveCards.filter((c) => c && c._layer === 'L1');
      const liveL2Cards = liveCards.filter((c) => c && c._layer === 'L2');
      const liveL3Cards = liveCards.filter((c) => c && c._layer === 'L3');
      const seenIds = new Set(liveL3Cards.map((c) => c && c.id));
      const workingL3Cards = [...liveL3Cards];
      const newCuratedL3Cards = [];
      for (const cc of curatedCards) {
        if (cc && cc.id && !seenIds.has(cc.id)) {
          let readyCard = cc;
          if (l3HmacKey) {
            const cleanCard = { ...cc };
            delete cleanCard._layer;
            delete cleanCard.curatedPath;
            delete cleanCard.curatedState;
            readyCard = { ...signL3CardRow(cleanCard, l3HmacKey), _layer: 'L3' };
          }
          workingL3Cards.push(readyCard);
          newCuratedL3Cards.push(readyCard);
          seenIds.add(cc.id);
        }
      }

      let l5Cards = [];
      try {
        const l5Res = readL5Shelf({ l5Dir: resolvedL5Dir, env, shelf: 'active', includeCore: true });
        l5Cards = Array.isArray(l5Res.cards) ? l5Res.cards : [];
      } catch {
        l5Cards = [];
      }

      const l0BaseHeader = buildL0BaseHeader({ mkDir: realRoot, role: 'hub' });
      const liveL0Render = renderL0BootWithStylePin({
        l0BaseHeader,
        shelfCards: [...liveL1Cards, ...liveL2Cards, ...workingL3Cards],
        l5Cards,
        l0ReadsL5: true,
      });

      const resolvedTriggerReason = triggerReason || triggerCheck.reason;
      const v2Res = runDreamPassV2({
        mkRoot: realRoot,
        guardRoot: realRoot,
        storeRoot: realRoot,
        l1Path,
        l2Path,
        l2Cards: liveL2Cards,
        l3Path,
        l5Dir: resolvedL5Dir,
        l5Cards,
        cards: workingL3Cards,
        trunks: beforeStore.trunks,
        baselinePath,
        statePath: dreamStatePath,
        queuePath: graduationQueuePath,
        snapshotsDir: dreamSnapshotsDir,
        feedPath,
        l0BaseHeader,
        l0BootText: liveL0Render.text,
        l0ReadsL5: true,
        l1CapBytes: triggerState.l1CapBytes,
        l3CapBytes: triggerState.l3CapBytes,
        shelfPct: triggerState.shelfPct,
        l3Bytes: triggerState.l3Bytes,
        triggerReason: resolvedTriggerReason,
        trayPath: resolvedTrayPath,
        retireCaptureCards: true,
        hmacKey: l3HmacKey,
        killOpts: effectiveKillOpts,
        threeWayMerge: true,
        getLiveShelf: () => {
          const diskCards = readJsonlCardsSafe(l3Path, 'L3');
          const diskIds = new Set(diskCards.map((c) => c && c.id).filter(Boolean));
          const mergedLive = [...diskCards];
          for (const nc of newCuratedL3Cards) {
            if (nc && nc.id && !diskIds.has(nc.id)) {
              mergedLive.push(nc);
              diskIds.add(nc.id);
            }
          }
          return {
            rev,
            cards: mergedLive,
          };
        },
        lockPath: graduationLockPath,
        lockHeld: true,
        manualForce: Boolean(manualForce),
      });

      if (!v2Res.ok && v2Res.killed) {
        return {
          ok: false,
          ran: false,
          killed: true,
          reason: 'memory-killed',
          trayCount,
          rev,
          lastDreamAt,
          lastDreamHealth,
          lastDreamSummary,
        };
      }

      if (!v2Res.ok && v2Res.reason === 'GRADUATION_LOCK_BUSY') {
        return {
          ok: false,
          ran: false,
          reason: 'GRADUATION_LOCK_BUSY',
          lockPath: v2Res.lockPath || null,
          trayCount,
          rev,
          lastDreamAt,
          lastDreamHealth,
          lastDreamSummary,
        };
      }

      const dreamRes = v2Res.dreamRes || { ok: false, health: 'RED', events: {} };
      let consumedDrainedFiles = drained.drainedFiles;
      if (v2Res.ok && dreamRes && dreamRes.ok && drained.items.length > 0) {
        trayWriter.prepareForDrain();
        const consumed = drainAllTrayFiles({
          trayPath: resolvedTrayPath,
          archivePrefix: 'tray',
          consume: true,
          lockHeld: trayWriter.isLockHeld(),
        });
        if (consumed && Array.isArray(consumed.drainedFiles)) {
          consumedDrainedFiles = consumed.drainedFiles;
        }
      }
      refreshStoreCounts();
      enrichLatestDreamEventWithStoreCounts(realRoot, {
        trunkCount,
        branchCount,
        l4Count,
        l5NomineeCount,
      });

      const inboxAlert = stageGraduationInboxAlert({
        queue: v2Res.queue || null,
        l1Assessment: v2Res.l1AssessmentV2 || null,
        queuePath: v2Res.queuePath || graduationQueuePath,
        dreamStatePath: v2Res.statePath || dreamStatePath,
        lastInboxAlertDigest,
        inboxPath: resolvedInboxPath,
        mkRoot: realRoot,
        stateFile: resolvedStateFile,
      });
      if (inboxAlert && inboxAlert.lastInboxAlertDigest) {
        lastInboxAlertDigest = inboxAlert.lastInboxAlertDigest;
      }
      lastInboxAlert = inboxAlert;

      const l3Compaction = (v2Res.persistence && v2Res.persistence.l3Compaction) || v2Res.l3Compaction || null;
      const bytesFreed = l3Compaction ? Number(l3Compaction.bytesFreed || 0) : 0;
      const occAfter = computeLiveShelfOccupancy({ mkRoot: realRoot, l1CapBytes, l3CapBytes });
      let l3PressureAlert = null;
      if (occAfter.shelfPct >= 80 && bytesFreed === 0 && drained.items.length === 0) {
        consecutiveZeroProgressCycles += 1;
        if (effectiveZeroProgressCooldownMs > 0) {
          zeroProgressCooldownUntilMs = Date.now() + effectiveZeroProgressCooldownMs;
        }
        const liveL3AfterCount = readJsonlCardsSafe(l3Path, 'L3').length;
        l3PressureAlert = stageL3PressureInboxAlert({
          l3Bytes: occAfter.l3Bytes,
          l3CapBytes: occAfter.l3CapBytes,
          shelfPct: occAfter.shelfPct,
          cardCount: liveL3AfterCount,
          lastDigest: lastL3PressureAlertDigest,
          inboxPath: resolvedInboxPath,
          mkRoot: realRoot,
          stateFile: resolvedStateFile,
        });
        if (l3PressureAlert && l3PressureAlert.lastDigest) {
          lastL3PressureAlertDigest = l3PressureAlert.lastDigest;
        }
        lastL3PressureAlert = l3PressureAlert;
      } else if (bytesFreed > 0 || occAfter.shelfPct < 80) {
        consecutiveZeroProgressCycles = 0;
        zeroProgressCooldownUntilMs = 0;
      }

      // (c) Update live daemon dream telemetry and reset trayCount accurately
      const completedMs = Date.now();
      lastDreamAtMs = completedMs;
      lastDreamAt = new Date(completedMs).toISOString();
      lastDreamHealth = dreamRes.health || 'GREEN';
      const mergedEvents = {
        ...(dreamRes.events || {}),
        l1Flag: v2Res.unifiedL1FlagEvent || null,
      };
      lastDreamSummary = {
        drained: drained.items.length,
        curated: curatedCards.length,
        drainedFiles: consumedDrainedFiles,
        archived: dreamRes.sweep ? dreamRes.sweep.archived.length : 0,
        quarantined: dreamRes.audit ? dreamRes.audit.quarantined.length : 0,
        promoted: dreamRes.triage ? dreamRes.triage.promoted.length : 0,
        trunkCount,
        branchCount,
        l4Count,
        l5NomineeCount,
        l3Compaction,
        bytesFreed,
        shelfPctAfter: occAfter.shelfPct,
        zeroProgressCooldownUntil: zeroProgressCooldownUntilMs > 0 ? new Date(zeroProgressCooldownUntilMs).toISOString() : null,
        consecutiveZeroProgressCycles,
        spinPreventedCount,
        l3PressureAlert,
        snapshotId: dreamRes.snapshot ? dreamRes.snapshot.id : null,
        snapshotPath: dreamRes.snapshot ? dreamRes.snapshot.filePath : null,
        trigger: resolvedTriggerReason,
        ms: Number(v2Res.ms || dreamRes.ms || 0),
        swapped: Boolean(dreamRes.swapped),
        rolledBack: Boolean(dreamRes.rolledBack),
        threeWayMerged: Boolean(dreamRes.threeWayMerged),
        l1Assessment: v2Res.l1AssessmentV2 || null,
        graduationQueuePending: v2Res.queue ? Number(v2Res.queue.pendingCount || 0) : 0,
        graduationQueueReadOnlyFlags: v2Res.queue ? Number(v2Res.queue.readOnlyFlagCount || 0) : 0,
        baselineWarning: v2Res.baselineInfo ? (v2Res.baselineInfo.baselineWarning || null) : null,
        statePath: v2Res.statePath || dreamStatePath,
        queuePath: v2Res.queuePath || graduationQueuePath,
        inboxAlert,
        lastInboxAlertDigest,
      };

      trayCount = countTrayLinesSafe(resolvedTrayPath);
      newCardsSinceDream = trayCount;
      rev = Math.max(rev + 1, Number(dreamRes.nextRev || rev + 1));

      return {
        ok: Boolean(v2Res.ok),
        ran: true,
        trigger: triggerCheck,
        drainedCount: drained.items.length,
        curatedCount: curatedCards.length,
        drainedFiles: consumedDrainedFiles,
        trayCount,
        trunkCount,
        branchCount,
        l4Count,
        l5NomineeCount,
        l3Compaction,
        bytesFreed,
        shelfPctAfter: occAfter.shelfPct,
        zeroProgressCooldownUntil: zeroProgressCooldownUntilMs > 0 ? new Date(zeroProgressCooldownUntilMs).toISOString() : null,
        consecutiveZeroProgressCycles,
        spinPreventedCount,
        l3PressureAlert,
        rev,
        health: lastDreamHealth,
        lastDreamAt,
        lastDreamHealth,
        lastDreamSummary,
        l1Assessment: v2Res.l1AssessmentV2 || null,
        graduationQueue: v2Res.queue || null,
        inboxAlert,
        lastInboxAlertDigest,
        baselineInfo: v2Res.baselineInfo || null,
        snapshot: dreamRes.snapshot || null,
        events: mergedEvents,
      };
    } catch (err) {
      appendRuntimeLog(resolvedStateFile, 'dream-cycle-error', err);
      return {
        ok: false,
        ran: false,
        error: String(err && err.message ? err.message : err),
        trayCount,
        rev,
        lastDreamAt,
        lastDreamHealth,
        lastDreamSummary,
      };
    } finally {
      releaseGraduationLock(cycleGradLock);
      dreamInFlight = false;
    }
  }

  function checkDreamTriggersNonBlocking() {
    if (checkMemoryKilledFailClosed(resolveEffectiveKillOpts())) {
      return { fire: false, reason: 'memory-killed', killed: true };
    }
    const trigger = evaluateDreamTriggers(buildDreamTriggerState({ manualForce: false }));
    lastDreamCheck = trigger;
    if (trigger.fire && !dreamInFlight) {
      if (zeroProgressCooldownUntilMs > Date.now() && newCardsSinceDream === 0) {
        spinPreventedCount += 1;
        return {
          ...trigger,
          fire: false,
          skipped: 'ZERO_PROGRESS_COOLDOWN',
          cooldownUntil: new Date(zeroProgressCooldownUntilMs).toISOString(),
          spinPreventedCount,
        };
      }
      setImmediate(() => {
        runDreamAndDrainCycle({ manualForce: false, triggerReason: trigger.reason }).catch((err) => {
          appendRuntimeLog(resolvedStateFile, 'auto-dream-error', err);
        });
      });
    }
    return trigger;
  }

  if (Number.isFinite(Number(dreamCheckIntervalMs)) && Number(dreamCheckIntervalMs) > 0) {
    dreamTimer = setInterval(() => {
      if (!dreamInFlight) {
        checkDreamTriggersNonBlocking();
      }
    }, Math.max(250, Number(dreamCheckIntervalMs)));
    if (typeof dreamTimer.unref === 'function') {
      dreamTimer.unref();
    }
  }

  let ipcServer = null;

  ipcServer = await createIpcServer({
    namespace: effectiveNamespace,
    endpoint,
    platform,
    env,
    homeDir,
    idleTimeoutMs: idleMs,
    backlog,
    onPing: () => {
      refreshStoreCounts();
      const occ = computeLiveShelfOccupancy({ mkRoot: realRoot, l1CapBytes, l3CapBytes });
      return {
        endpoint: ipcServer ? ipcServer.endpoint : endpoint,
        namespaceHash,
        mode: DAEMON_MODE,
        graduationEngineV2: true,
        trayCount,
        trunkCount,
        branchCount,
        l4Count,
        l5NomineeCount,
        shelfPct: occ.shelfPct,
        l1Pct: occ.l1Pct,
        l1OwnerReview: occ.l1Pct >= 80,
        rev,
        mkRoot: realRoot,
        trayPath: resolvedTrayPath,
        lastDreamTrigger: lastDreamCheck,
        lastDreamAt,
        lastDreamHealth,
        lastDreamSummary,
        zeroProgressCooldownUntil: zeroProgressCooldownUntilMs > 0 ? new Date(zeroProgressCooldownUntilMs).toISOString() : null,
        consecutiveZeroProgressCycles,
        spinPreventedCount,
        lastL3PressureAlert,
        lastInboxAlertDigest,
        lastInboxAlert,
      };
    },
    onDreamNow: (req) => runDreamAndDrainCycle({
      manualForce: req && req.manualForce === false ? false : true,
      triggerReason: (req && req.reason) || 'manual',
    }),
    onRecall: (req) => {
      lastActivityMs = Date.now();
      const query = String((req && (req.q ?? req.query)) || '').trim();
      const topK = Number.isFinite(Number(req && req.topK)) ? Number(req.topK) : 3;
      const minScore = Number.isFinite(Number(req && req.minScore)) ? Number(req.minScore) : 10.5;
      const includeL5 = req && req.includeL5 === false ? false : true;
      const extraCards = Array.isArray(req && req.extraCards) ? req.extraCards : [];
      return runLiveRecallLocal({
        query,
        mkRoot: realRoot,
        l5Dir: resolvedL5Dir,
        env,
        includeL5,
        topK,
        minScore,
        extraCards,
      });
    },
    onInboxPush: (item, req) => {
      if (checkMemoryKilledFailClosed(resolveEffectiveKillOpts())) {
        return { ok: false, queued: false, killed: true, reason: 'memory-killed' };
      }
      lastActivityMs = Date.now();
      const res = enqueueTrayNote({
        trayPath: resolvedTrayPath,
        note: item,
        lane: (req && req.lane) || (item && item.lane) || '',
        trayWriter,
      });
      if (!res.ok) {
        return { ok: false, queued: false, reason: res.reason || 'enqueue_failed' };
      }
      trayCount += 1;
      rev += 1;
      newCardsSinceDream += 1;
      const dreamTrigger = checkDreamTriggersNonBlocking();
      return {
        id: res.id,
        lane: res.lane,
        trayPath: resolvedTrayPath,
        trayCount,
        rev,
        dreamTrigger,
      };
    },
    onActionBuffer: (events) => {
      if (checkMemoryKilledFailClosed(resolveEffectiveKillOpts())) {
        return { ok: false, buffered: 0, killed: true, reason: 'memory-killed' };
      }
      lastActivityMs = Date.now();
      const ids = [];
      for (const ev of events) {
        const note = ev && typeof ev === 'object'
          ? { kind: 'action_buffer', ...ev }
          : { kind: 'action_buffer', cue: String(ev || '') };
        const res = enqueueTrayNote({
          trayPath: resolvedTrayPath,
          note,
          lane: note.lane || 'normal',
          trayWriter,
        });
        if (res.ok) {
          ids.push(res.id);
          trayCount += 1;
          newCardsSinceDream += 1;
        }
      }
      rev += 1;
      const dreamTrigger = checkDreamTriggersNonBlocking();
      return {
        buffered: ids.length,
        ids,
        trayPath: resolvedTrayPath,
        trayCount,
        rev,
        dreamTrigger,
      };
    },
    onIdleShutdown: () => {
      if (dreamTimer) {
        clearInterval(dreamTimer);
        dreamTimer = null;
      }
      trayWriter.close();
      appendRuntimeLog(resolvedStateFile, 'idle-shutdown', `idleMs=${idleMs} rev=${rev}`);
      if (writeState) {
        removeStateFileIfOwner(resolvedStateFile, process.pid);
      }
      if (typeof onIdleShutdown === 'function') {
        onIdleShutdown();
      }
    },
  });

  const statePayload = {
    pid: process.pid,
    mode: DAEMON_MODE,
    namespace: effectiveNamespace,
    namespaceHash,
    endpoint: ipcServer.endpoint,
    kind: ipcServer.kind,
    backlog: ipcServer.backlog,
    mkRoot: realRoot,
    trayPath: resolvedTrayPath,
    l5Dir: resolvedL5Dir,
    stateFile: resolvedStateFile,
    idleMs,
    startedAt: startedAtIso,
  };

  if (writeState) {
    const written = writeStateFileAtomic(resolvedStateFile, statePayload);
    if (!written.ok) {
      appendRuntimeLog(resolvedStateFile, 'state-write-error', written.error);
    }
  }

  async function stop() {
    if (dreamTimer) {
      clearInterval(dreamTimer);
      dreamTimer = null;
    }
    trayWriter.close();
    if (writeState) {
      removeStateFileIfOwner(resolvedStateFile, process.pid);
    }
    await ipcServer.close();
  }

  return {
    ...statePayload,
    server: ipcServer,
    trayWriter,
    stop,
    close: stop,
    buildDreamTriggerState,
    runDreamAndDrainCycle,
    getCounters() {
      const occ = computeLiveShelfOccupancy({ mkRoot: realRoot, l1CapBytes, l3CapBytes });
      return {
        trayCount,
        trunkCount,
        branchCount,
        l4Count,
        l5NomineeCount,
        shelfPct: occ.shelfPct,
        l1Pct: occ.l1Pct,
        l1OwnerReview: occ.l1Pct >= 80,
        rev,
        newCardsSinceDream,
        lastDreamCheck,
        lastDreamAt,
        lastDreamHealth,
        lastDreamSummary,
        zeroProgressCooldownUntil: zeroProgressCooldownUntilMs > 0 ? new Date(zeroProgressCooldownUntilMs).toISOString() : null,
        consecutiveZeroProgressCycles,
        spinPreventedCount,
        lastL3PressureAlert,
        lastInboxAlertDigest,
        lastInboxAlert,
        dreamInFlight,
        trayStats: trayWriter.getStats(),
      };
    },
  };
}

// ---------------------------------------------------------------------------
// 7. 3-Strike Fail-Open Client Helper (sendToWarmDaemonOrFallback)
// ---------------------------------------------------------------------------

const warmClientPool = new Map();

export function resetWarmDaemonClients() {
  for (const client of warmClientPool.values()) {
    try {
      if (client && typeof client.close === 'function') client.close();
    } catch {}
  }
  warmClientPool.clear();
}

function resolveClientEndpoint({
  stateFile = null,
  stateDir = null,
  mkRoot = null,
  namespace = null,
  endpoint = null,
  env = process.env,
  homeDir = os.homedir(),
  platform = process.platform,
} = {}) {
  const effectiveNamespace = (typeof namespace === 'string' && namespace.trim())
    ? namespace.trim()
    : deriveDefaultNamespace(mkRoot);
  if (typeof endpoint === 'string' && endpoint.trim()) {
    return endpoint.trim();
  }
  const resolvedStateFile = resolveDaemonStateFile({ stateFile, stateDir, mkRoot, env, homeDir });
  const state = readStateFile(resolvedStateFile);
  if (state && typeof state.endpoint === 'string' && state.endpoint.trim()) {
    return state.endpoint.trim();
  }
  return resolveIpcEndpoint({ namespace: effectiveNamespace, platform, env, homeDir }).endpoint;
}

export async function sendToWarmDaemonOrFallback({
  op,
  payload = {},
  stateFile = null,
  stateDir = null,
  namespace = null,
  endpoint = null,
  mkRoot = process.cwd(),
  trayPath = null,
  l5Dir = null,
  killOpts = null,
  maxStrikes = DEFAULT_MAX_STRIKES,
  timeoutMs = DEFAULT_REQUEST_TIMEOUT_MS,
  client = null,
  fallbackHandlers = null,
  env = process.env,
  homeDir = os.homedir(),
  platform = process.platform,
} = {}) {
  const realRoot = realOrResolved(mkRoot);
  const effectiveNamespace = (typeof namespace === 'string' && namespace.trim())
    ? namespace.trim()
    : deriveDefaultNamespace(realRoot);
  const ep = client && client.endpoint
    ? client.endpoint
    : resolveClientEndpoint({ stateFile, stateDir, mkRoot: realRoot, namespace: effectiveNamespace, endpoint, env, homeDir, platform });
  const resolvedTray = resolveDefaultTrayPath(realRoot, trayPath);
  const effectiveKillOpts = killOpts && typeof killOpts === 'object'
    ? killOpts
    : { repoRoot: realRoot };

  const defaultFallbacks = {
    ping: () => ({
      ok: true,
      running: false,
      endpoint: ep,
      mode: DAEMON_MODE,
    }),
    inbox_push: (p) => {
      if (checkMemoryKilledFailClosed(effectiveKillOpts)) {
        return { ok: false, queued: false, killed: true, reason: 'memory-killed', trayPath: resolvedTray };
      }
      const item = p && p.item && typeof p.item === 'object' ? p.item : p;
      const res = enqueueTrayNote({
        trayPath: resolvedTray,
        note: item || { cue: 'fallback-empty' },
        lane: (p && p.lane) || (item && item.lane) || '',
      });
      return {
        queued: res.ok,
        id: res.id || null,
        lane: res.lane || 'normal',
        trayPath: resolvedTray,
      };
    },
    action_buffer: (p) => {
      if (checkMemoryKilledFailClosed(effectiveKillOpts)) {
        return { ok: false, buffered: 0, killed: true, reason: 'memory-killed', trayPath: resolvedTray };
      }
      const events = Array.isArray(p && p.events) ? p.events : [];
      const ids = [];
      for (const ev of events) {
        const res = enqueueTrayNote({
          trayPath: resolvedTray,
          note: ev && typeof ev === 'object' ? { kind: 'action_buffer', ...ev } : { kind: 'action_buffer', cue: String(ev || '') },
          lane: (ev && ev.lane) || 'normal',
        });
        if (res.ok) ids.push(res.id);
      }
      return { buffered: ids.length, ids, trayPath: resolvedTray };
    },
    recall: (p) => runLiveRecallLocal({
      query: String((p && (p.q ?? p.query)) || '').trim(),
      mkRoot,
      l5Dir,
      env,
      includeL5: p && p.includeL5 === false ? false : true,
      topK: Number.isFinite(Number(p && p.topK)) ? Number(p.topK) : 3,
      minScore: Number.isFinite(Number(p && p.minScore)) ? Number(p.minScore) : 10.5,
      extraCards: Array.isArray(p && p.extraCards) ? p.extraCards : [],
    }),
  };

  let activeClient = client;
  if (!activeClient) {
    const poolKey = `${ep}::${resolvedTray}::${l5Dir || ''}::${maxStrikes}`;
    activeClient = warmClientPool.get(poolKey);
    if (!activeClient) {
      activeClient = createIpcClient({
        endpoint: ep,
        namespace: effectiveNamespace,
        platform,
        env,
        homeDir,
        maxStrikes,
        timeoutMs,
        fallbackHandlers: { ...defaultFallbacks, ...(fallbackHandlers || {}) },
      });
      warmClientPool.set(poolKey, activeClient);
    }
  }

  return activeClient.request(op, payload);
}

// ---------------------------------------------------------------------------
// 8. Lifecycle Helpers: pingDaemon, getDaemonStatus, ensureDaemon, stopDaemon
// ---------------------------------------------------------------------------

export async function pingDaemon({
  mkRoot = null,
  stateFile = null,
  stateDir = null,
  namespace = null,
  endpoint = null,
  timeoutMs = 1000,
  env = process.env,
  homeDir = os.homedir(),
  platform = process.platform,
} = {}) {
  const effectiveNamespace = (typeof namespace === 'string' && namespace.trim())
    ? namespace.trim()
    : deriveDefaultNamespace(mkRoot);
  const ep = resolveClientEndpoint({ stateFile, stateDir, mkRoot, namespace: effectiveNamespace, endpoint, env, homeDir, platform });
  const client = createIpcClient({
    endpoint: ep,
    namespace: effectiveNamespace,
    platform,
    env,
    homeDir,
    maxStrikes: 1,
    timeoutMs,
    persistent: false,
  });
  const res = await client.ping();
  if (!res || res.fallback || !res.ok) {
    return {
      ok: false,
      running: false,
      endpoint: ep,
      mode: DAEMON_MODE,
      reason: (res && res.reason) || 'UNREACHABLE',
    };
  }
  return {
    ok: true,
    pid: res.pid,
    uptimeMs: res.uptimeMs,
    endpoint: res.endpoint || ep,
    mode: res.mode || DAEMON_MODE,
    graduationEngineV2: Boolean(res.graduationEngineV2),
    trayCount: Number(res.trayCount || 0),
    trunkCount: Number(res.trunkCount || 0),
    branchCount: Number(res.branchCount || 0),
    l4Count: Number(res.l4Count || 0),
    l5NomineeCount: Number(res.l5NomineeCount || 0),
    rev: Number(res.rev || 0),
    mkRoot: res.mkRoot || null,
    lastDreamAt: res.lastDreamAt || null,
    lastDreamHealth: res.lastDreamHealth || null,
    lastDreamSummary: res.lastDreamSummary || null,
  };
}

export async function getDaemonStatus({
  mkRoot = process.cwd(),
  stateFile = null,
  stateDir = null,
  namespace = null,
  endpoint = null,
  timeoutMs = 1000,
  env = process.env,
  homeDir = os.homedir(),
  platform = process.platform,
} = {}) {
  const realRoot = realOrResolved(mkRoot);
  const effectiveNamespace = (typeof namespace === 'string' && namespace.trim())
    ? namespace.trim()
    : deriveDefaultNamespace(realRoot);
  const resolvedStateFile = resolveDaemonStateFile({ stateFile, stateDir, mkRoot: realRoot, env, homeDir });
  const state = readStateFile(resolvedStateFile);
  const ep = endpoint
    || (state && state.endpoint)
    || resolveIpcEndpoint({ namespace: effectiveNamespace, platform, env, homeDir }).endpoint;

  const ping = await pingDaemon({
    mkRoot: realRoot,
    stateFile: resolvedStateFile,
    namespace: effectiveNamespace,
    endpoint: ep,
    timeoutMs,
    env,
    homeDir,
    platform,
  });

  if (!ping.ok) {
    return {
      running: false,
      pid: null,
      endpoint: ep,
      mode: DAEMON_MODE,
      stateFile: resolvedStateFile,
      mkRoot: realRoot,
      state,
      ping: null,
    };
  }

  if (ping.mkRoot && normPath(realOrResolved(ping.mkRoot)) !== normPath(realRoot)) {
    return {
      running: false,
      reason: 'mkRoot_mismatch',
      pid: null,
      endpoint: ep,
      mode: DAEMON_MODE,
      stateFile: resolvedStateFile,
      mkRoot: realRoot,
      pingMkRoot: realOrResolved(ping.mkRoot),
      state,
      ping,
    };
  }

  return {
    running: true,
    pid: ping.pid,
    uptimeMs: ping.uptimeMs,
    endpoint: ping.endpoint,
    mode: ping.mode,
    trayCount: ping.trayCount,
    trunkCount: ping.trunkCount,
    branchCount: ping.branchCount,
    l4Count: ping.l4Count,
    l5NomineeCount: ping.l5NomineeCount,
    rev: ping.rev,
    lastDreamAt: ping.lastDreamAt || null,
    lastDreamHealth: ping.lastDreamHealth || null,
    lastDreamSummary: ping.lastDreamSummary || null,
    stateFile: resolvedStateFile,
    mkRoot: ping.mkRoot || (state && state.mkRoot) || realRoot,
    startedAt: (state && state.startedAt) || null,
    state,
    ping,
  };
}

export async function ensureDaemon({
  mkRoot = process.cwd(),
  stateFile = null,
  stateDir = null,
  namespace = null,
  endpoint = null,
  trayPath = null,
  l5Dir = null,
  idleMs = DEFAULT_IDLE_MS,
  startMethod = process.platform === 'win32' ? 'wmi' : 'detached',
  waitMs = 6000,
  env = process.env,
  homeDir = os.homedir(),
  platform = process.platform,
} = {}) {
  const realRoot = realOrResolved(mkRoot);
  const effectiveNamespace = (typeof namespace === 'string' && namespace.trim())
    ? namespace.trim()
    : deriveDefaultNamespace(realRoot);
  const resolvedStateFile = resolveDaemonStateFile({ stateFile, stateDir, mkRoot: realRoot, env, homeDir });
  const resolvedStateDir = path.dirname(resolvedStateFile);
  const resolvedTrayPath = resolveDefaultTrayPath(realRoot, trayPath);
  const resolvedL5Dir = l5Dir ? path.resolve(String(l5Dir)) : '';
  const ep = endpoint || resolveIpcEndpoint({ namespace: effectiveNamespace, platform, env, homeDir }).endpoint;

  const existing = await getDaemonStatus({
    mkRoot: realRoot,
    stateFile: resolvedStateFile,
    namespace: effectiveNamespace,
    endpoint: ep,
    timeoutMs: 800,
    env,
    homeDir,
    platform,
  });
  if (existing.running) {
    return { ok: true, method: 'running', ...existing };
  }
  if (existing.reason === 'mkRoot_mismatch') {
    return {
      ok: false,
      method: 'refused',
      reason: 'mkRoot_mismatch',
      endpoint: ep,
      stateFile: resolvedStateFile,
      mkRoot: realRoot,
      pingMkRoot: existing.pingMkRoot || null,
      error: `daemon at ${ep} serves a different mkRoot`,
    };
  }

  try { fs.rmSync(resolvedStateFile, { force: true }); } catch {}
  fs.mkdirSync(resolvedStateDir, { recursive: true, mode: 0o700 });

  if (startMethod === 'wmi' && platform === 'win32') {
    const cfg = {
      execPath: realOrResolved(process.execPath),
      daemonScript: realOrResolved(__filename),
      mkRoot: realRoot,
      stateFile: resolvedStateFile,
      namespace: effectiveNamespace,
      idleMs,
      trayPath: resolvedTrayPath,
      l5Dir: resolvedL5Dir,
      endpoint: ep,
    };
    const written = writeLaunchConfig(resolvedStateDir, cfg);
    if (written.ok) {
      const plan = wmiLaunchPlan({ configFile: written.file, platform, env });
      if (plan !== null) {
        const res = spawnSync(plan.cmd, plan.args, {
          env: plan.env,
          cwd: path.dirname(process.execPath),
          windowsHide: true,
          timeout: 10000,
          encoding: 'utf8',
        });
        if (res.status === 0) {
          const wmiPid = Number(String(res.stdout || '').trim());
          const wmiBudget = Math.min(waitMs, 4000);
          for (let waited = 0; waited < wmiBudget; waited += 100) {
            await new Promise((r) => setTimeout(r, 100));
            const st = await getDaemonStatus({
              mkRoot: realRoot,
              stateFile: resolvedStateFile,
              namespace: effectiveNamespace,
              endpoint: ep,
              timeoutMs: 500,
              env,
              homeDir,
              platform,
            });
            if (st.running) {
              return { ok: true, method: 'wmi', ...st };
            }
            if (Number.isInteger(wmiPid) && wmiPid > 0 && waited >= 300 && !pidAlive(wmiPid)) {
              break;
            }
          }
        } else {
          appendRuntimeLog(
            resolvedStateFile,
            'wmi-launch-fallback',
            `status=${res.status} stderr=${String(res.stderr || '').trim()}`,
          );
        }
      }
    } else {
      appendRuntimeLog(resolvedStateFile, 'wmi-config-invalid', written.errors.join('; '));
    }
  }

  const args = [
    realOrResolved(__filename),
    'serve',
    '--root', realRoot,
    '--state-file', resolvedStateFile,
    '--namespace', effectiveNamespace,
    '--idle-ms', String(idleMs),
    '--tray-path', resolvedTrayPath,
    '--endpoint', ep,
  ];
  if (resolvedL5Dir) {
    args.push('--l5-dir', resolvedL5Dir);
  }

  spawn(process.execPath, args, {
    detached: true,
    stdio: 'ignore',
    windowsHide: true,
    env,
  }).unref();

  for (let waited = 0; waited < waitMs; waited += 100) {
    await new Promise((r) => setTimeout(r, 100));
    const st = await getDaemonStatus({
      mkRoot: realRoot,
      stateFile: resolvedStateFile,
      namespace: effectiveNamespace,
      endpoint: ep,
      timeoutMs: 500,
      env,
      homeDir,
      platform,
    });
    if (st.running) {
      return { ok: true, method: 'detached', ...st };
    }
  }

  return {
    ok: false,
    method: 'failed',
    endpoint: ep,
    stateFile: resolvedStateFile,
    error: `memory daemon did not answer ping on ${ep}`,
  };
}

export async function stopDaemon({
  mkRoot = process.cwd(),
  stateFile = null,
  stateDir = null,
  namespace = null,
  endpoint = null,
  waitMs = 3500,
  env = process.env,
  homeDir = os.homedir(),
  platform = process.platform,
} = {}) {
  const realRoot = realOrResolved(mkRoot);
  const effectiveNamespace = (typeof namespace === 'string' && namespace.trim())
    ? namespace.trim()
    : deriveDefaultNamespace(realRoot);
  const resolvedStateFile = resolveDaemonStateFile({ stateFile, stateDir, mkRoot: realRoot, env, homeDir });
  const st = await getDaemonStatus({
    mkRoot: realRoot,
    stateFile: resolvedStateFile,
    namespace: effectiveNamespace,
    endpoint,
    timeoutMs: 800,
    env,
    homeDir,
    platform,
  });

  if (st.reason === 'mkRoot_mismatch') {
    return {
      ok: false,
      stopped: false,
      reason: 'mkRoot_mismatch',
      pid: null,
      endpoint: st.endpoint,
      stateFile: resolvedStateFile,
    };
  }

  const targetPid = st.running ? st.pid : (st.state && Number.isInteger(st.state.pid) ? st.state.pid : null);
  let stopped = false;

  if (Number.isInteger(targetPid) && targetPid > 0 && pidAlive(targetPid)) {
    try {
      process.kill(targetPid);
      stopped = true;
    } catch (e) {
      if (!e || e.code !== 'ESRCH') {
        return { ok: false, stopped: false, pid: targetPid, endpoint: st.endpoint, error: e.message };
      }
    }
    for (let waited = 0; waited < waitMs; waited += 100) {
      await new Promise((r) => setTimeout(r, 100));
      if (!pidAlive(targetPid)) break;
    }
  }

  try { fs.rmSync(resolvedStateFile, { force: true }); } catch {}

  return {
    ok: true,
    stopped,
    pid: targetPid,
    endpoint: st.endpoint,
    stateFile: resolvedStateFile,
  };
}

export async function pushDaemonItem(item, opts = {}) {
  return sendToWarmDaemonOrFallback({
    ...opts,
    op: 'inbox_push',
    payload: { item, lane: (item && item.lane) || opts.lane || '' },
  });
}

export async function recallDaemon(query, opts = {}) {
  return sendToWarmDaemonOrFallback({
    ...opts,
    op: 'recall',
    payload: {
      q: String(query || '').trim(),
      topK: opts.topK,
      minScore: opts.minScore,
      includeL5: opts.includeL5,
      extraCards: opts.extraCards,
    },
  });
}

export async function dreamDaemon({
  mkRoot = process.cwd(),
  stateFile = null,
  stateDir = null,
  namespace = null,
  endpoint = null,
  manualForce = true,
  reason = 'manual',
  timeoutMs = 10000,
  env = process.env,
  homeDir = os.homedir(),
  platform = process.platform,
} = {}) {
  const realRoot = realOrResolved(mkRoot);
  const effectiveNamespace = (typeof namespace === 'string' && namespace.trim())
    ? namespace.trim()
    : deriveDefaultNamespace(realRoot);
  const ep = resolveClientEndpoint({ stateFile, stateDir, mkRoot: realRoot, namespace: effectiveNamespace, endpoint, env, homeDir, platform });
  const client = createIpcClient({
    endpoint: ep,
    namespace: effectiveNamespace,
    platform,
    env,
    homeDir,
    maxStrikes: 1,
    timeoutMs,
    persistent: false,
  });
  const res = await client.dreamNow({ manualForce, reason });
  if (!res || res.fallback) {
    return {
      ok: false,
      ran: false,
      endpoint: ep,
      reason: (res && res.reason) || 'DAEMON_UNREACHABLE',
    };
  }
  return res;
}

export async function verifyGraduation({
  mkRoot = process.cwd(),
  stateFile = null,
  stateDir = null,
  namespace = null,
  endpoint = null,
  l5Dir = null,
  timeoutMs = 1500,
  skipDaemonCheck = false,
  env = process.env,
  homeDir = os.homedir(),
  platform = process.platform,
} = {}) {
  const realRoot = realOrResolved(mkRoot);
  const paths = resolveBedrockMemoryPaths(realRoot);
  const checkedAt = new Date().toISOString();

  // 1. Live daemon health check
  let daemonCheck;
  if (skipDaemonCheck) {
    daemonCheck = { ok: true, skipped: true, running: null };
  } else {
    const st = await getDaemonStatus({
      mkRoot: realRoot,
      stateFile,
      stateDir,
      namespace,
      endpoint,
      timeoutMs,
      env,
      homeDir,
      platform,
    });
    const healthy = Boolean(
      st.running
      && st.ping
      && st.ping.ok
      && st.ping.graduationEngineV2 === true
      && st.lastDreamHealth !== 'RED',
    );
    daemonCheck = {
      ok: healthy,
      running: Boolean(st.running),
      graduationEngineV2: Boolean(st.ping && st.ping.graduationEngineV2),
      pid: st.pid || null,
      endpoint: st.endpoint || null,
      lastDreamAt: st.lastDreamAt || null,
      lastDreamHealth: st.lastDreamHealth || null,
    };
  }

  // Load live cards read-only (0 disk writes)
  const l1Cards = readJsonlCardsSafe(paths.l1Path, 'L1');
  const l2Cards = readJsonlCardsSafe(paths.l2Path, 'L2');
  const l3Cards = readJsonlCardsSafe(paths.l3Path, 'L3');
  const l1Bytes = statFileBytesSafe(paths.l1Path);

  // 2. Signed L5 read-back check
  const l5Res = readL5Shelf({ l5Dir, env, shelf: 'active', includeCore: true });
  const l5Cards = Array.isArray(l5Res && l5Res.cards) ? l5Res.cards : [];
  const signedL5Check = {
    ok: Boolean(l5Res && l5Res.ok && l5Res.tamperedCount === 0 && Array.isArray(l5Res.quarantined) && l5Res.quarantined.length === 0),
    cardsCount: l5Cards.length,
    tamperedCount: Number((l5Res && l5Res.tamperedCount) || 0),
    quarantinedCount: Array.isArray(l5Res && l5Res.quarantined) ? l5Res.quarantined.length : 0,
    keyPresent: Boolean(l5Res && l5Res.keyPresent),
  };

  // 3. L0 Boot under cap (<= 899B / <= 1024B) + L5-aware buildL0StylePin proof
  const l0BaseHeader = buildL0BaseHeader({ mkDir: realRoot, role: 'hub' });
  const liveL0 = renderL0BootWithStylePin({
    l0BaseHeader,
    shelfCards: [...l1Cards, ...l2Cards, ...l3Cards],
    l5Cards,
    l0ReadsL5: true,
  });
  const synthL5StyleCard = {
    id: 'l5-verify-global-style-pin-probe',
    kind: 'decision',
    cue: 'ASD-STE100 plain English, short replies',
    note: 'scope=global-style',
    tags: ['style-pin', 'plain-words'],
    sev: 2,
    trust: 1,
    _layer: 'L5',
  };
  const synthL0 = renderL0BootWithStylePin({
    l0BaseHeader,
    shelfCards: [],
    l5Cards: [synthL5StyleCard],
    l0ReadsL5: true,
  });
  const l5AwareStylePinProven = synthL0.stylePinIds.includes(synthL5StyleCard.id) && synthL0.l0Bytes <= 899;
  const l0BootCheck = {
    ok: liveL0.l0Bytes <= 899 && liveL0.l0Bytes <= 1024 && l5AwareStylePinProven,
    l0Bytes: liveL0.l0Bytes,
    capBytes: 899,
    hardCapBytes: 1024,
    stylePinBytes: liveL0.stylePinBytes,
    stylePinIds: liveL0.stylePinIds,
    l0ReadsL5: true,
    l5AwareStylePinProven,
  };

  // 4. Signed L3 read-back check (0 tampered rows)
  let signedL3Check;
  if (!fs.existsSync(paths.l3Path) || l3Cards.length === 0) {
    signedL3Check = { ok: true, cardsCount: 0, verifiedCount: 0, tamperedCount: 0, keyPresent: fs.existsSync(paths.hmacKeyPath) };
  } else {
    const keyHex = ensureL3HmacKey(paths.hmacKeyPath, { createIfMissing: false });
    if (!keyHex) {
      signedL3Check = { ok: false, reason: 'L3_HMAC_KEY_MISSING', cardsCount: l3Cards.length, verifiedCount: 0, tamperedCount: l3Cards.length, keyPresent: false };
    } else {
      let verifiedCount = 0;
      let tamperedCount = 0;
      for (const row of l3Cards) {
        if (verifyL3CardRow(row, keyHex)) verifiedCount += 1;
        else tamperedCount += 1;
      }
      signedL3Check = {
        ok: tamperedCount === 0,
        cardsCount: l3Cards.length,
        verifiedCount,
        tamperedCount,
        keyPresent: true,
      };
    }
  }

  // 5. Read-only 0 rule loss check across projected post-graduation state + active C1/C2 invariant probes
  const baselineInfo = loadAccessStatsFromBaseline(paths.metricsPath);
  const assessL5Aware = assessL1OverflowV2(l1Cards, {
    l0BaseHeader,
    l0BootText: liveL0.text,
    l0ReadsL5: true,
    accessStats: baselineInfo,
    l1Bytes,
    l1CapBytes: L1_CAP_BYTES,
    l2Cards,
    l3Cards,
    l5Cards,
    mkRoot: realRoot,
  });

  const projectedL1Cards = [];
  const projectedL3Cards = [...l3Cards];
  const projectedL5Cards = [...l5Cards];
  for (const rec of assessL5Aware.recommendations) {
    if (rec.recommendation === 'keep-in-L1' || rec.recommendation === 'needs-pr-for-l0-boot-edit') {
      projectedL1Cards.push(rec.card);
    } else if (rec.recommendation === 'nominate-l5-global') {
      projectedL5Cards.push(sanitizeCardForL5(rec.card));
    } else if (rec.recommendation === 'move-to-L3' || rec.recommendation === 'fold-to-trunk-branch') {
      projectedL3Cards.push(rec.card);
    }
  }
  const projectedL0 = renderL0BootWithStylePin({
    l0BaseHeader,
    shelfCards: [...projectedL1Cards, ...l2Cards, ...projectedL3Cards],
    l5Cards: projectedL5Cards,
    l0ReadsL5: true,
  });

  let rulesLost = 0;
  for (const rec of assessL5Aware.recommendations) {
    const cov = verifyRuleCoverageAcrossLayers(rec.card, {
      l0BootText: projectedL0.text,
      mkRoot: realRoot,
      l1Cards: projectedL1Cards,
      l3Cards: projectedL3Cards,
      l5Cards: projectedL5Cards,
    });
    if (!cov.covered || !rec.safetyProof || rec.safetyProof.zeroLoss !== true) {
      rulesLost += 1;
    }
  }

  const prWatchProbe = assessL5Aware.recommendations.find((r) => r.id === 'mk-l1-pr-watch-invariant')
    || assessL1OverflowV2([{
      id: 'mk-l1-pr-watch-invariant',
      kind: 'trap',
      security: true,
      cue: 'CANNOT DO: after pull_request_create or link_pull_request, NEVER end turn without watch_pull_request; NEVER leave PR unwatched',
      note: 'probe',
      tags: ['pr-watch'],
    }], { l0BaseHeader, l0ReadsL5: true, mkRoot: realRoot }).recommendations[0];
  const c2PrWatchProtected = Boolean(prWatchProbe && prWatchProbe.recommendation === 'needs-pr-for-l0-boot-edit');

  const assessLegacyL0 = assessL1OverflowV2(l1Cards, {
    l0BaseHeader,
    l0BootText: liveL0.text,
    l0ReadsL5: false,
    accessStats: baselineInfo,
    l1Bytes,
    l1CapBytes: L1_CAP_BYTES,
    l2Cards,
    l3Cards,
    l5Cards,
    mkRoot: realRoot,
  });
  const style1Probe = assessLegacyL0.recommendations.find((r) => r.id === 'mk-l1-owner-style-1-plain')
    || assessL1OverflowV2([{
      id: 'mk-l1-owner-style-1-plain',
      kind: 'decision',
      cue: 'ASD-STE100 simple English, short replies (no text walls)',
      note: 'scope=global-style',
      tags: ['style-pin', 'plain-words'],
      sev: 2,
      trust: 1,
    }], { l0BaseHeader, l0ReadsL5: false, mkRoot: realRoot }).recommendations[0];
  const c1SelfDepGuardActive = Boolean(style1Probe && style1Probe.l0DependsOnSelf === true);

  const ruleCoverageCheck = {
    ok: assessL5Aware.readOnly === true && assessL5Aware.l1Mutated === false && projectedL0.l0Bytes <= 899 && rulesLost === 0 && c1SelfDepGuardActive && c2PrWatchProtected,
    activeL1Cards: assessL5Aware.totalCards,
    projectedL1CardsAfterMoves: projectedL1Cards.length,
    projectedL0Bytes: projectedL0.l0Bytes,
    l1Bytes: assessL5Aware.l1Bytes,
    l1CapBytes: assessL5Aware.l1CapBytes,
    l1Pct: assessL5Aware.l1Pct,
    rulesLost,
    baselineAvailable: baselineInfo.baselineAvailable,
    baselineWarning: baselineInfo.baselineWarning,
    c1SelfDepGuardActive,
    c2PrWatchProtected,
    readOnly: assessL5Aware.readOnly,
    l1Mutated: assessL5Aware.l1Mutated,
  };

  // 6. Isolated lock & fail-closed rollback readiness check (temp dir only; 0 live writes)
  let lockAndRollbackCheck = { ok: false };
  const tmpBase = fs.realpathSync(os.tmpdir());
  const probeDir = fs.mkdtempSync(path.join(tmpBase, 'mk-grad-verify-'));
  try {
    const probeLock = path.join(probeDir, 'probe.lock');
    const h1 = acquireGraduationLock(probeLock);
    const h2 = acquireGraduationLock(probeLock);
    const released = releaseGraduationLock(h1);
    const h3 = acquireGraduationLock(probeLock);
    const released2 = releaseGraduationLock(h3);
    const missingRb = rollbackGraduation({
      snapshotPath: path.join(probeDir, 'does-not-exist.json'),
      lockPath: probeLock,
    });
    const lockOk = Boolean(h1.ok && !h2.ok && h2.reason === 'GRADUATION_LOCK_BUSY' && released && h3.ok && released2);
    const rollbackFailClosedOk = Boolean(!missingRb.ok && missingRb.reason === 'SNAPSHOT_NOT_FOUND');
    lockAndRollbackCheck = {
      ok: lockOk && rollbackFailClosedOk,
      lockAcquireBusyReleaseOk: lockOk,
      rollbackFailClosedOk,
    };
  } finally {
    try { fs.rmSync(probeDir, { recursive: true, force: true }); } catch {}
  }

  const allOk = Boolean(
    daemonCheck.ok
    && l0BootCheck.ok
    && signedL3Check.ok
    && signedL5Check.ok
    && ruleCoverageCheck.ok
    && lockAndRollbackCheck.ok,
  );

  return {
    ok: allOk,
    schema: 'mk-graduation-verify-v1',
    checkedAt,
    mkRoot: realRoot,
    readOnly: true,
    checks: {
      daemon: daemonCheck,
      l0Boot: l0BootCheck,
      signedL3: signedL3Check,
      signedL5: signedL5Check,
      ruleCoverage: ruleCoverageCheck,
      lockAndRollback: lockAndRollbackCheck,
    },
  };
}

// ---------------------------------------------------------------------------
// 9. CLI Entrypoint
// ---------------------------------------------------------------------------

function parseDaemonCliArgs(argv) {
  const validCmds = new Set(['ensure', 'status', 'stop', 'serve', 'ping', 'push', 'recall', 'dream', 'verify-graduation']);
  let command = 'status';
  let idx = 0;
  if (argv[0] && validCmds.has(argv[0])) {
    command = argv[0];
    idx = 1;
  }

  const opts = {
    command,
    mkRoot: process.cwd(),
    stateFile: null,
    stateDir: null,
    namespace: null,
    endpoint: null,
    trayPath: null,
    l5Dir: null,
    idleMs: DEFAULT_IDLE_MS,
    timeoutMs: 1000,
    q: '',
    topK: 3,
    minScore: 10.5,
    includeL5: true,
    cue: '',
    note: '',
    lane: '',
    bucket: '',
    topic: '',
    jsonItem: null,
    skipDaemon: false,
    positionals: [],
  };

  for (let i = idx; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === '--root' && argv[i + 1] !== undefined) opts.mkRoot = path.resolve(argv[++i]);
    else if (a === '--state-file' && argv[i + 1] !== undefined) opts.stateFile = path.resolve(argv[++i]);
    else if (a === '--state-dir' && argv[i + 1] !== undefined) opts.stateDir = path.resolve(argv[++i]);
    else if (a === '--namespace' && argv[i + 1] !== undefined) opts.namespace = String(argv[++i]);
    else if (a === '--endpoint' && argv[i + 1] !== undefined) opts.endpoint = String(argv[++i]);
    else if (a === '--tray-path' && argv[i + 1] !== undefined) opts.trayPath = path.resolve(argv[++i]);
    else if (a === '--l5-dir' && argv[i + 1] !== undefined) opts.l5Dir = path.resolve(argv[++i]);
    else if (a === '--idle-ms' && argv[i + 1] !== undefined) {
      const n = Number(argv[++i]);
      if (Number.isFinite(n) && n >= 1000) opts.idleMs = Math.floor(n);
    } else if (a === '--timeout-ms' && argv[i + 1] !== undefined) {
      const n = Number(argv[++i]);
      if (Number.isFinite(n) && n > 0) opts.timeoutMs = Math.floor(n);
    } else if ((a === '--q' || a === '--query') && argv[i + 1] !== undefined) opts.q = String(argv[++i]);
    else if (a === '--top-k' && argv[i + 1] !== undefined) opts.topK = Number(argv[++i]);
    else if (a === '--min-score' && argv[i + 1] !== undefined) opts.minScore = Number(argv[++i]);
    else if (a === '--no-l5') opts.includeL5 = false;
    else if (a === '--cue' && argv[i + 1] !== undefined) opts.cue = String(argv[++i]);
    else if (a === '--note' && argv[i + 1] !== undefined) opts.note = String(argv[++i]);
    else if (a === '--lane' && argv[i + 1] !== undefined) opts.lane = String(argv[++i]);
    else if (a === '--bucket' && argv[i + 1] !== undefined) opts.bucket = String(argv[++i]);
    else if (a === '--topic' && argv[i + 1] !== undefined) opts.topic = String(argv[++i]);
    else if (a === '--json-item' && argv[i + 1] !== undefined) opts.jsonItem = String(argv[++i]);
    else if (a === '--skip-daemon') opts.skipDaemon = true;
    else if (!a.startsWith('--')) opts.positionals.push(a);
  }
  return opts;
}

export async function runCli(argv = process.argv.slice(2)) {
  const opts = parseDaemonCliArgs(argv);

  if (opts.command === 'ensure') {
    const res = await ensureDaemon({
      mkRoot: opts.mkRoot,
      stateFile: opts.stateFile,
      stateDir: opts.stateDir,
      namespace: opts.namespace,
      endpoint: opts.endpoint,
      trayPath: opts.trayPath,
      l5Dir: opts.l5Dir,
      idleMs: opts.idleMs,
    });
    process.stdout.write(`${JSON.stringify(res, null, 2)}\n`);
    return res.ok ? 0 : 1;
  }

  if (opts.command === 'status') {
    const st = await getDaemonStatus({
      mkRoot: opts.mkRoot,
      stateFile: opts.stateFile,
      stateDir: opts.stateDir,
      namespace: opts.namespace,
      endpoint: opts.endpoint,
      timeoutMs: opts.timeoutMs,
    });
    process.stdout.write(`${JSON.stringify(st, null, 2)}\n`);
    return st.running ? 0 : 1;
  }

  if (opts.command === 'stop') {
    const res = await stopDaemon({
      mkRoot: opts.mkRoot,
      stateFile: opts.stateFile,
      stateDir: opts.stateDir,
      namespace: opts.namespace,
      endpoint: opts.endpoint,
    });
    process.stdout.write(`${JSON.stringify(res, null, 2)}\n`);
    return res.ok ? 0 : 1;
  }

  if (opts.command === 'ping') {
    const res = await pingDaemon({
      mkRoot: opts.mkRoot,
      stateFile: opts.stateFile,
      stateDir: opts.stateDir,
      namespace: opts.namespace,
      endpoint: opts.endpoint,
      timeoutMs: opts.timeoutMs,
    });
    process.stdout.write(`${JSON.stringify(res, null, 2)}\n`);
    return res.ok ? 0 : 1;
  }

  if (opts.command === 'push') {
    let item;
    if (opts.jsonItem) {
      item = JSON.parse(opts.jsonItem);
    } else {
      item = {
        cue: opts.cue || opts.positionals.join(' ') || 'live tray note',
        note: opts.note || '',
        lane: opts.lane || '',
        bucket: opts.bucket || '',
        topic: opts.topic || '',
      };
    }
    const res = await pushDaemonItem(item, {
      mkRoot: opts.mkRoot,
      stateFile: opts.stateFile,
      stateDir: opts.stateDir,
      namespace: opts.namespace,
      endpoint: opts.endpoint,
      trayPath: opts.trayPath,
      l5Dir: opts.l5Dir,
    });
    process.stdout.write(`${JSON.stringify(res, null, 2)}\n`);
    return res.ok ? 0 : 1;
  }

  if (opts.command === 'recall') {
    const query = opts.q || opts.positionals.join(' ');
    const res = await recallDaemon(query, {
      mkRoot: opts.mkRoot,
      stateFile: opts.stateFile,
      stateDir: opts.stateDir,
      namespace: opts.namespace,
      endpoint: opts.endpoint,
      l5Dir: opts.l5Dir,
      topK: opts.topK,
      minScore: opts.minScore,
      includeL5: opts.includeL5,
    });
    process.stdout.write(`${JSON.stringify(res, null, 2)}\n`);
    return res.ok ? 0 : 1;
  }

  if (opts.command === 'dream') {
    const res = await dreamDaemon({
      mkRoot: opts.mkRoot,
      stateFile: opts.stateFile,
      stateDir: opts.stateDir,
      namespace: opts.namespace,
      endpoint: opts.endpoint,
      manualForce: true,
      reason: 'cli-manual',
      timeoutMs: Math.max(opts.timeoutMs, 10000),
    });
    process.stdout.write(`${JSON.stringify(res, null, 2)}\n`);
    return res.ok ? 0 : 1;
  }

  if (opts.command === 'verify-graduation') {
    const res = await verifyGraduation({
      mkRoot: opts.mkRoot,
      stateFile: opts.stateFile,
      stateDir: opts.stateDir,
      namespace: opts.namespace,
      endpoint: opts.endpoint,
      l5Dir: opts.l5Dir,
      timeoutMs: Math.max(opts.timeoutMs, 1500),
      skipDaemonCheck: opts.skipDaemon,
    });
    process.stdout.write(`${JSON.stringify(res, null, 2)}\n`);
    return res.ok ? 0 : 1;
  }

  // serve mode
  const resolvedStateFile = resolveDaemonStateFile({ stateFile: opts.stateFile, stateDir: opts.stateDir, mkRoot: opts.mkRoot });
  let daemon = null;
  let shuttingDown = false;

  const shutdown = (signal, exitCode = 0) => {
    if (shuttingDown) return;
    shuttingDown = true;
    appendRuntimeLog(resolvedStateFile, 'shutdown', `signal=${signal}`);
    const forceTimer = setTimeout(() => process.exit(exitCode), 2000);
    forceTimer.unref();
    if (daemon) {
      daemon.stop().finally(() => process.exit(exitCode));
    } else {
      process.exit(exitCode);
    }
  };

  process.on('SIGINT', () => shutdown('SIGINT', 0));
  process.on('SIGTERM', () => shutdown('SIGTERM', 0));
  process.on('uncaughtException', (err) => {
    appendRuntimeLog(resolvedStateFile, 'uncaughtException', err);
    process.stderr.write(`memory-daemon uncaughtException: ${err?.stack || err}\n`);
    shutdown('uncaughtException', 1);
  });
  process.on('unhandledRejection', (reason) => {
    appendRuntimeLog(resolvedStateFile, 'unhandledRejection', reason);
    process.stderr.write(`memory-daemon unhandledRejection: ${reason?.stack || reason}\n`);
  });

  try {
    daemon = await createMemoryDaemon({
      mkRoot: opts.mkRoot,
      namespace: opts.namespace,
      endpoint: opts.endpoint,
      stateFile: resolvedStateFile,
      trayPath: opts.trayPath,
      l5Dir: opts.l5Dir,
      idleMs: opts.idleMs,
      writeState: true,
      onIdleShutdown: () => process.exit(0),
    });
    process.stdout.write(`${JSON.stringify({
      ok: true,
      event: 'listening',
      pid: daemon.pid,
      mode: daemon.mode,
      endpoint: daemon.endpoint,
      stateFile: daemon.stateFile,
    })}\n`);
    return null;
  } catch (err) {
    appendRuntimeLog(resolvedStateFile, 'start-failed', err);
    process.stderr.write(`memory-daemon start failed: ${err.message}\n`);
    return 1;
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === __filename) {
  runCli().then((code) => {
    if (typeof code === 'number') process.exit(code);
  });
}
