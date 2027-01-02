// U6 (V275-MEM20-FAST): Warm-Standby Daemon, Quiet Daemon Bridge, and 5-WHYS-L3-DREAM-SPIN Option A tests.
// Static top-level ESM imports only, pure ASCII, zero network calls, isolated temp fixtures.
import { test } from './harness.mjs';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import kitTemp from '../user/kit-tools/kit-temp.cjs';
import {
  DAEMON_MODE,
  DEFAULT_NAMESPACE,
  L1_CAP_BYTES,
  L3_CAP_BYTES,
  DEFAULT_IDLE_MS,
  DEFAULT_DREAM_CHECK_INTERVAL_MS,
  DEFAULT_ZERO_PROGRESS_COOLDOWN_MS,
  STATE_FILENAME,
  LAUNCH_CONFIG_FILENAME,
  LOG_FILENAME,
  TRAY_FILENAME,
  LAUNCH_CONFIG_MAX_BYTES,
  GRADUATION_INBOX_TASK_ID,
  L3_PRESSURE_INBOX_TASK_ID,
  isUncPath,
  isSafeLaunchPath,
  isSafeNamedPipe,
  writeStateFileAtomic,
  readStateFile,
  removeStateFileIfOwner,
  appendRuntimeLog,
  pidAlive,
  validateLaunchConfig,
  writeLaunchConfig,
  wmiLaunchPlan,
  resolveGraduationInboxPath,
  listGraduationInboxItems,
  pushGraduationInboxItem,
  popGraduationInboxItem,
  computeGraduationInboxAlertDigest,
  stageGraduationInboxAlert,
  computeLiveShelfOccupancy,
  loadProjectCards,
  runLiveRecallLocal,
  createMemoryDaemon,
  pingDaemon,
  getDaemonStatus,
  pushDaemonItem,
  recallDaemon,
  dreamDaemon,
  resetWarmDaemonClients,
} from '../user/kit-tools/memory-daemon.mjs';
import {
  DREAM_SNAPSHOTS_DIRNAME,
  DREAM_EVENTS_FILENAME,
  signL3CardRow,
  verifyL3CardRow,
  loadDreamState,
} from '../user/kit-tools/memory-dream-core.mjs';
import {
  createIpcClient,
  isForbiddenPosixTempPath,
} from '../user/kit-tools/memory-ipc.mjs';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const DAEMON_FILE = path.join(REPO_ROOT, 'user', 'kit-tools', 'memory-daemon.mjs');

function makeTempDir() {
  return kitTemp.makeTemp('mem-daemon-');
}

function cleanupDir(dir) {
  if (!dir) return;
  try {
    fs.rmSync(dir, { recursive: true, force: true });
  } catch {
    // ignore cleanup race on Windows
  }
}

function uniqueNs(tag) {
  return `v275-daemon-${tag}-${process.pid}-${crypto.randomBytes(4).toString('hex')}`;
}

function resolveSafeIpcHomeDir() {
  if (process.platform === 'win32') return os.homedir();
  if (!isForbiddenPosixTempPath(os.homedir())) return os.homedir();
  try {
    const realHome = os.userInfo().homedir;
    if (realHome && !isForbiddenPosixTempPath(realHome)) return realHome;
  } catch {
    // fall back to os.homedir()
  }
  return os.homedir();
}

function makeCleanIpcEnv() {
  const next = { ...process.env };
  if (process.platform !== 'win32' && next.XDG_RUNTIME_DIR && isForbiddenPosixTempPath(next.XDG_RUNTIME_DIR)) {
    delete next.XDG_RUNTIME_DIR;
  }
  return next;
}

async function closeDaemonSafe(daemon) {
  if (!daemon) return;
  try {
    if (typeof daemon.close === 'function') {
      await daemon.close();
    } else if (typeof daemon.stop === 'function') {
      await daemon.stop();
    }
  } catch {
    // ignore close errors during teardown
  }
}

function seedSignedL3Repo(repoDir, cards) {
  const gitDir = path.join(repoDir, '.git');
  const kitMemDir = path.join(gitDir, 'kit-memory');
  fs.mkdirSync(kitMemDir, { recursive: true });
  const hmacKey = crypto.randomBytes(32).toString('hex');
  const keyPath = path.join(kitMemDir, 'hmac.key');
  fs.writeFileSync(keyPath, `${hmacKey}\n`, 'utf8');
  const l3Path = path.join(kitMemDir, 'curated-cards.jsonl');
  const signedRows = cards.map((c) => signL3CardRow(c, hmacKey));
  fs.writeFileSync(l3Path, `${signedRows.map((r) => JSON.stringify(r)).join('\n')}\n`, 'utf8');
  return { kitMemDir, hmacKey, keyPath, l3Path, signedRows };
}

// ---------------------------------------------------------------------------
// 1. Source Guards
// ---------------------------------------------------------------------------

// why: guards rule:security-standards - enforces static-seal source invariants (zero fetch, zero sqlite, pure ASCII, static ESM only, halt-switch guard) on memory-daemon
test('U6 memory-daemon source guards: 0 fetch, 0 sqlite, pure ASCII, static ESM only', () => {
  assert.equal(fs.existsSync(DAEMON_FILE), true, 'memory-daemon.mjs must exist');
  const src = fs.readFileSync(DAEMON_FILE, 'utf8');
  assert.doesNotMatch(src, /\bfetch\s*\(/, 'memory-daemon.mjs must not call fetch(');
  const sqliteToken = 'node:' + 'sqlite';
  assert.equal(src.includes(sqliteToken), false, 'memory-daemon.mjs must not import sqlite');
  assert.equal(/[^\x09\x0a\x0d\x20-\x7e]/.test(src), false, 'memory-daemon.mjs must be pure ASCII');
  assert.doesNotMatch(src, /\bimport\s*\(/, 'memory-daemon.mjs must use static top-level ESM imports only');
  assert.doesNotMatch(src, /\beval\s*\(/, 'memory-daemon.mjs must not call eval');
  assert.doesNotMatch(src, /\bnew\s+Function\b/, 'memory-daemon.mjs must not construct Function');
  assert.match(src, /\bisMemoryKilled\s*\(/, 'memory-daemon.mjs must guard mutations via isMemoryKilled()');
});

// ---------------------------------------------------------------------------
// 2. Constants
// ---------------------------------------------------------------------------

// why: guards rule:security-standards - locks U6 daemon mode, namespace, shelf caps, timers, filenames, and inbox task IDs against drift
test('U6 memory-daemon exports exact locked constants', () => {
  assert.equal(DAEMON_MODE, 'memory-2.0');
  assert.equal(DEFAULT_NAMESPACE, 'method-kit-memory-2.0');
  assert.equal(L1_CAP_BYTES, 6144);
  assert.equal(L3_CAP_BYTES, 131072);
  assert.equal(DEFAULT_IDLE_MS, 30 * 60 * 1000);
  assert.equal(DEFAULT_DREAM_CHECK_INTERVAL_MS, 60 * 1000);
  assert.equal(DEFAULT_ZERO_PROGRESS_COOLDOWN_MS, 30 * 60 * 1000);
  assert.equal(STATE_FILENAME, 'mk-memory-daemon.json');
  assert.equal(LAUNCH_CONFIG_FILENAME, 'mk-memory-daemon-launch.json');
  assert.equal(LOG_FILENAME, 'mk-memory-daemon.log');
  assert.equal(TRAY_FILENAME, 'direct-inbox-tray.jsonl');
  assert.equal(LAUNCH_CONFIG_MAX_BYTES, 4096);
  assert.equal(GRADUATION_INBOX_TASK_ID, 'mk-dream-graduation-queue');
  assert.equal(L3_PRESSURE_INBOX_TASK_ID, 'mk-dream-l3-pressure');
});

// ---------------------------------------------------------------------------
// 3. Path, State, Log, Launch-Config & WMI Helpers
// ---------------------------------------------------------------------------

// why: catches UNC rejection, safe launch path constraints, named pipe syntax, and pidAlive checks
test('U6 isUncPath, isSafeLaunchPath, isSafeNamedPipe, and pidAlive enforce path and process safety', () => {
  assert.equal(isUncPath('\\\\server\\share\\file.json'), true);
  assert.equal(isUncPath('//server/share/file.json'), true);
  assert.equal(isUncPath('\\\\?\\C:\\temp\\file.json'), true);
  assert.equal(isUncPath(['C:', 'Users', 'dev', 'node.exe'].join('\\')), false);
  assert.equal(isUncPath('/usr/local/bin/node'), false);
  assert.equal(isUncPath(''), false);

  assert.equal(isSafeLaunchPath(['C:', 'Users', 'dev', 'node.exe'].join('\\'), 'win32'), true);
  assert.equal(isSafeLaunchPath('D:/work/repo/script.mjs', 'win32'), true);
  assert.equal(isSafeLaunchPath('/usr/local/bin/node', 'linux'), true);
  assert.equal(isSafeLaunchPath(['', 'Users', 'dev', 'project'].join('/'), 'darwin'), true);

  assert.equal(isSafeLaunchPath('\\\\server\\share\\node.exe', 'win32'), false);
  assert.equal(isSafeLaunchPath('//server/share/node', 'linux'), false);
  assert.equal(isSafeLaunchPath(['C:', 'Users', 'dev', '..', 'node.exe'].join('\\'), 'win32'), false);
  assert.equal(isSafeLaunchPath('/usr/bin/../bin/node', 'linux'), false);
  assert.equal(isSafeLaunchPath(['C:', 'Users', 'dev', ''].join('\\'), 'win32'), false);
  assert.equal(isSafeLaunchPath('/usr/local/bin/', 'linux'), false);
  assert.equal(isSafeLaunchPath(['C:', 'Users', 'dev', 'node;calc.exe'].join('\\'), 'win32'), false);
  assert.equal(isSafeLaunchPath('/usr/bin/node$bad', 'linux'), false);
  assert.equal(isSafeLaunchPath(['C:', 'Users', 'dev', 'node"bad.exe'].join('\\'), 'win32'), false);
  assert.equal(isSafeLaunchPath('relative/path/node', 'linux'), false);
  assert.equal(isSafeLaunchPath('/usr/bin/node', 'win32'), false);
  assert.equal(isSafeLaunchPath('C:\\node.exe', 'linux'), false);
  assert.equal(isSafeLaunchPath('', 'win32'), false);
  assert.equal(isSafeLaunchPath(null, 'win32'), false);

  assert.equal(isSafeNamedPipe('\\\\.\\pipe\\mk-mem-0123abcd._-'), true);
  assert.equal(isSafeNamedPipe('\\\\.\\pipe\\'), false);
  assert.equal(isSafeNamedPipe('\\\\.\\pipe\\bad space'), false);
  assert.equal(isSafeNamedPipe('\\\\.\\pipe\\bad/slash'), false);
  assert.equal(isSafeNamedPipe('\\\\remote\\pipe\\mk-mem-1'), false);
  assert.equal(isSafeNamedPipe('/var/run/mk.sock'), false);
  assert.equal(isSafeNamedPipe(12345), false);

  assert.equal(pidAlive(process.pid), true);
  assert.equal(pidAlive(0), false);
  assert.equal(pidAlive(-1), false);
  assert.equal(pidAlive(1.5), false);
  assert.equal(pidAlive(Number.NaN), false);
  assert.equal(pidAlive('123'), false);
  assert.equal(pidAlive(null), false);
});

// why: catches atomic state file write/read, owner-guarded removal, and append-only runtime logging regressions
test('U6 writeStateFileAtomic, readStateFile, removeStateFileIfOwner, and appendRuntimeLog manage state safely', () => {
  const dir = makeTempDir();
  try {
    const stateFile = path.join(dir, 'run', STATE_FILENAME);
    assert.equal(readStateFile(stateFile), null);

    const payload = {
      pid: process.pid,
      mode: DAEMON_MODE,
      namespace: 'unit-test-ns',
      endpoint: '\\\\.\\pipe\\mk-mem-unit1',
      startedAt: '2027-01-01T00:00:00.000Z',
    };
    const written = writeStateFileAtomic(stateFile, payload);
    assert.equal(written.ok, true);
    assert.equal(written.error, null);
    assert.equal(path.resolve(written.file), path.resolve(stateFile));

    const loaded = readStateFile(stateFile);
    assert.deepEqual(loaded, payload);

    // Non-owner PID must not delete state file
    assert.equal(removeStateFileIfOwner(stateFile, process.pid + 999999), false);
    assert.equal(fs.existsSync(stateFile), true);

    // Owner PID removes state file cleanly
    assert.equal(removeStateFileIfOwner(stateFile, process.pid), true);
    assert.equal(fs.existsSync(stateFile), false);

    // Corrupt JSON returns null
    fs.writeFileSync(stateFile, '{corrupt json', 'utf8');
    assert.equal(readStateFile(stateFile), null);

    // Runtime log appends entries without clobbering
    appendRuntimeLog(stateFile, 'boot-check', 'daemon started cleanly');
    appendRuntimeLog(stateFile, 'test-error', new Error('simulated failure'));
    const logPath = path.join(path.dirname(stateFile), LOG_FILENAME);
    assert.equal(fs.existsSync(logPath), true);
    const logText = fs.readFileSync(logPath, 'utf8');
    assert.match(logText, /boot-check: daemon started cleanly/);
    assert.match(logText, /test-error: simulated failure/);
    assert.ok(logText.includes(`pid=${process.pid}`));
  } finally {
    cleanupDir(dir);
  }
});

// why: catches validateLaunchConfig, writeLaunchConfig, and wmiLaunchPlan against UNC, oversized, and unsafe configs
test('U6 validateLaunchConfig, writeLaunchConfig, and wmiLaunchPlan reject UNC, oversized, and bad fields', () => {
  const dir = makeTempDir();
  try {
    const winExec = 'C:\\Program Files\\nodejs\\node.exe';
    const winScript = 'C:\\work\\repo\\user\\kit-tools\\memory-daemon.mjs';
    const baseCfg = {
      execPath: winExec,
      daemonScript: winScript,
      mkRoot: 'C:\\work\\repo',
      stateFile: 'C:\\work\\run\\mk-memory-daemon.json',
      namespace: 'v275-valid.ns_1',
      idleMs: 60_000,
      trayPath: 'C:\\work\\repo\\tray.jsonl',
      l5Dir: 'C:\\work\\l5',
      endpoint: '\\\\.\\pipe\\mk-mem-valid123',
    };
    const valOpts = { execPath: winExec, daemonScript: winScript, platform: 'win32' };

    const valid = validateLaunchConfig(baseCfg, valOpts);
    assert.equal(valid.ok, true, `expected valid config, got errors: ${valid.errors.join(', ')}`);
    assert.deepEqual(valid.errors, []);
    assert.equal(valid.config.namespace, 'v275-valid.ns_1');

    // Rejects non-object and unknown fields
    assert.equal(validateLaunchConfig(null, valOpts).ok, false);
    assert.equal(validateLaunchConfig({ ...baseCfg, injectedFlag: true }, valOpts).ok, false);

    // Rejects unpinned execPath or daemonScript
    assert.equal(validateLaunchConfig({ ...baseCfg, execPath: 'C:\\other\\node.exe' }, valOpts).ok, false);
    assert.equal(validateLaunchConfig({ ...baseCfg, daemonScript: 'C:\\other\\evil.mjs' }, valOpts).ok, false);

    // Rejects UNC paths
    assert.equal(validateLaunchConfig({ ...baseCfg, mkRoot: '\\\\attacker\\share\\repo' }, valOpts).ok, false);
    assert.equal(validateLaunchConfig({ ...baseCfg, stateFile: '\\\\attacker\\share\\state.json' }, valOpts).ok, false);
    assert.equal(validateLaunchConfig({ ...baseCfg, trayPath: '\\\\attacker\\share\\tray.jsonl' }, valOpts).ok, false);

    // Rejects bad namespace, idleMs, and endpoint
    assert.equal(validateLaunchConfig({ ...baseCfg, namespace: 'bad namespace with spaces' }, valOpts).ok, false);
    assert.equal(validateLaunchConfig({ ...baseCfg, namespace: 'a'.repeat(65) }, valOpts).ok, false);
    assert.equal(validateLaunchConfig({ ...baseCfg, idleMs: 500 }, valOpts).ok, false);
    assert.equal(validateLaunchConfig({ ...baseCfg, idleMs: 25 * 60 * 60 * 1000 }, valOpts).ok, false);
    assert.equal(validateLaunchConfig({ ...baseCfg, idleMs: 1500.5 }, valOpts).ok, false);
    assert.equal(validateLaunchConfig({ ...baseCfg, endpoint: 'C:\\not-a-named-pipe' }, valOpts).ok, false);

    // Rejects oversized launch config (> LAUNCH_CONFIG_MAX_BYTES = 4096)
    const longSeg = 'a'.repeat(1100);
    const oversized = {
      ...baseCfg,
      mkRoot: `C:\\${longSeg}\\repo`,
      stateFile: `C:\\${longSeg}\\state.json`,
      trayPath: `C:\\${longSeg}\\tray.jsonl`,
      l5Dir: `C:\\${longSeg}\\l5`,
    };
    const overRes = validateLaunchConfig(oversized, valOpts);
    assert.equal(overRes.ok, false);
    assert.ok(overRes.errors.some((e) => e.includes(String(LAUNCH_CONFIG_MAX_BYTES))));

    // writeLaunchConfig writes valid config atomically and rejects invalid config
    const stateDir = path.join(dir, 'launch-dir');
    const badWrite = writeLaunchConfig(stateDir, { ...baseCfg, namespace: 'bad ns' }, valOpts);
    assert.equal(badWrite.ok, false);
    assert.equal(badWrite.file, null);

    const goodWrite = writeLaunchConfig(stateDir, baseCfg, valOpts);
    assert.equal(goodWrite.ok, true);
    assert.equal(path.basename(goodWrite.file), LAUNCH_CONFIG_FILENAME);
    assert.equal(fs.existsSync(goodWrite.file), true);
    assert.ok(fs.statSync(goodWrite.file).size <= LAUNCH_CONFIG_MAX_BYTES);
    const parsedWritten = JSON.parse(fs.readFileSync(goodWrite.file, 'utf8'));
    assert.equal(parsedWritten.namespace, baseCfg.namespace);

    // wmiLaunchPlan: null on non-win32, null on UNC/missing SystemRoot, whitelisted env on win32
    assert.equal(wmiLaunchPlan({ configFile: 'C:\\work\\cfg.json', platform: 'linux' }), null);
    assert.equal(wmiLaunchPlan({ configFile: 'C:\\work\\cfg.json', platform: 'darwin' }), null);
    assert.equal(wmiLaunchPlan({ configFile: '\\\\srv\\share\\cfg.json', platform: 'win32', env: { SystemRoot: 'C:\\Windows' } }), null);
    assert.equal(wmiLaunchPlan({ configFile: 'C:\\work\\cfg.json', platform: 'win32', env: {} }), null);

    const plan = wmiLaunchPlan({
      configFile: 'C:\\work\\run\\mk-memory-daemon-launch.json',
      platform: 'win32',
      env: {
        SystemRoot: 'C:\\Windows',
        PATH: 'C:\\Windows\\System32',
        PRIVATE_TOKEN: 'must-not-leak',
      },
    });
    assert.ok(plan !== null);
    assert.equal(plan.cmd, 'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe');
    assert.equal(plan.args.includes('-EncodedCommand'), true);
    assert.equal(plan.env.MK_MEM_LAUNCH_CONFIG, 'C:\\work\\run\\mk-memory-daemon-launch.json');
    assert.equal(plan.env.SystemRoot, 'C:\\Windows');
    assert.equal(plan.env.PRIVATE_TOKEN, undefined);
  } finally {
    cleanupDir(dir);
  }
});

// ---------------------------------------------------------------------------
// 4. Portable Bedrock Graduation Inbox Helpers
// ---------------------------------------------------------------------------

// why: catches portable Bedrock graduation inbox path resolution and push/list/pop round-trip regressions
test('U6 resolveGraduationInboxPath, listGraduationInboxItems, pushGraduationInboxItem, popGraduationInboxItem', () => {
  const dir = makeTempDir();
  try {
    fs.mkdirSync(path.join(dir, '.git'), { recursive: true });
    const defaultPath = resolveGraduationInboxPath({ mkRoot: dir });
    const expectedDefault = path.join(path.resolve(dir), '.git', 'kit-memory', 'graduation-inbox.jsonl');
    assert.equal(defaultPath, expectedDefault);

    const customPath = path.join(dir, 'custom', 'inbox.jsonl');
    assert.equal(resolveGraduationInboxPath({ inboxPath: customPath, mkRoot: dir }), path.resolve(customPath));

    const empty = listGraduationInboxItems({ inboxPath: defaultPath });
    assert.equal(empty.ok, true);
    assert.deepEqual(empty.items, []);
    assert.equal(empty.count, 0);

    const p1 = pushGraduationInboxItem({
      id: 'grad-item-1',
      title: 'L1 candidate ready',
      status: 'ready',
      taskId: GRADUATION_INBOX_TASK_ID,
      artifactPaths: [path.join(dir, 'graduation-queue.json')],
      summary: 'First candidate summary',
    }, { inboxPath: defaultPath });
    assert.equal(p1.ok, true);
    assert.equal(p1.item.id, 'grad-item-1');
    assert.equal(p1.item.taskId, GRADUATION_INBOX_TASK_ID);

    const p2 = pushGraduationInboxItem({
      id: 'grad-item-2',
      title: 'L3 pressure alert',
      status: 'ready',
      taskId: L3_PRESSURE_INBOX_TASK_ID,
      summary: 'Second item summary',
    }, { inboxPath: defaultPath });
    assert.equal(p2.ok, true);

    const listed = listGraduationInboxItems({ inboxPath: defaultPath });
    assert.equal(listed.ok, true);
    assert.equal(listed.count, 2);
    assert.deepEqual(listed.items.map((x) => x.id), ['grad-item-1', 'grad-item-2']);

    const popped = popGraduationInboxItem({ id: 'grad-item-1', inboxPath: defaultPath });
    assert.equal(popped.ok, true);
    assert.equal(popped.item.id, 'grad-item-1');
    assert.equal(popped.remaining, 1);

    const missingPop = popGraduationInboxItem({ id: 'does-not-exist', inboxPath: defaultPath });
    assert.equal(missingPop.ok, true);
    assert.equal(missingPop.item, null);
    assert.equal(missingPop.remaining, 1);

    const after = listGraduationInboxItems({ inboxPath: defaultPath });
    assert.equal(after.ok, true);
    assert.equal(after.count, 1);
    assert.equal(after.items[0].id, 'grad-item-2');
  } finally {
    cleanupDir(dir);
  }
});

// ---------------------------------------------------------------------------
// 5. Quiet Daemon Bridge Fold-In
// ---------------------------------------------------------------------------

// why: catches Quiet Daemon Bridge digest dedupe, stale alert superseding, digest persistence, and IO fail-soft regressions
test('U6 computeGraduationInboxAlertDigest and stageGraduationInboxAlert dedupe, supersede, persist digest, and fail soft', () => {
  const dir = makeTempDir();
  try {
    const inboxPath = resolveGraduationInboxPath({ mkRoot: dir });
    const dreamStatePath = path.join(dir, '.git', 'kit-memory', 'dream-state.json');
    const queuePath = path.join(dir, '.git', 'kit-memory', 'graduation-queue.json');
    const stateFile = path.join(dir, 'run', STATE_FILENAME);

    const candA = { itemId: 'grad:l1:a:move', cardId: 'a', action: 'move-to-L3', sourceLayer: 'L1', status: 'pending', cardHash: 'hash-a', byteSavings: 420 };
    const candB = { itemId: 'grad:l1:b:nom', cardId: 'b', action: 'nominate-l5-global', sourceLayer: 'L1', status: 'pending', cardHash: 'hash-b', byteSavings: 380 };
    const candDone = { itemId: 'grad:l1:done', cardId: 'done', action: 'move-to-L3', sourceLayer: 'L1', status: 'applied', cardHash: 'hash-done', byteSavings: 100 };

    // Digest order-invariance and 5% bucket stability
    const d1 = computeGraduationInboxAlertDigest({ pendingItems: [candA, candB, candDone], l1Pct: 81.2 });
    const d2 = computeGraduationInboxAlertDigest({ pendingItems: [candB, candA], l1Pct: 84.9 });
    const d3 = computeGraduationInboxAlertDigest({ pendingItems: [candA, candB], l1Pct: 85.0 });
    assert.match(d1.digest, /^[0-9a-f]{64}$/);
    assert.equal(d1.alertId, `mk-grad-${d1.digest.slice(0, 16)}`);
    assert.equal(d1.pendingCount, 2);
    assert.equal(d1.l1PctBucket, 80);
    assert.equal(d1.digest, d2.digest);
    assert.equal(d1.alertId, d2.alertId);
    assert.notEqual(d1.digest, d3.digest);
    assert.equal(d3.l1PctBucket, 85);

    // No pending candidates skips cleanly
    const noPending = stageGraduationInboxAlert({
      queue: { items: [candDone] },
      l1Assessment: { l1Pct: 82.0, l1Bytes: 5038, l1CapBytes: L1_CAP_BYTES },
      queuePath,
      dreamStatePath,
      inboxPath,
      mkRoot: dir,
      stateFile,
    });
    assert.equal(noPending.ok, true);
    assert.equal(noPending.pushed, false);
    assert.equal(noPending.skipped, 'NO_PENDING_CANDIDATES');

    // First push stages alert and persists lastInboxAlertDigest in dream-state.json
    const first = stageGraduationInboxAlert({
      queue: { items: [candA] },
      l1Assessment: { l1Pct: 82.5, l1Bytes: 5069, l1CapBytes: L1_CAP_BYTES },
      queuePath,
      dreamStatePath,
      inboxPath,
      mkRoot: dir,
      stateFile,
    });
    assert.equal(first.ok, true);
    assert.equal(first.pushed, true);
    assert.equal(first.deduped, false);
    assert.equal(first.supersededCount, 0);
    assert.equal(first.lastInboxAlertDigest, first.digest);
    assert.equal(loadDreamState(dreamStatePath).lastInboxAlertDigest, first.digest);
    const listedAfterFirst = listGraduationInboxItems({ inboxPath });
    assert.equal(listedAfterFirst.count, 1);
    assert.equal(listedAfterFirst.items[0].taskId, GRADUATION_INBOX_TASK_ID);
    assert.equal(listedAfterFirst.items[0].id, first.alertId);

    // Repeat call with persisted dream-state digest dedupes without pushing duplicate
    const dedupState = stageGraduationInboxAlert({
      queue: { items: [candA] },
      l1Assessment: { l1Pct: 83.1, l1Bytes: 5106, l1CapBytes: L1_CAP_BYTES },
      queuePath,
      dreamStatePath,
      inboxPath,
      mkRoot: dir,
      stateFile,
    });
    assert.equal(dedupState.ok, true);
    assert.equal(dedupState.pushed, false);
    assert.equal(dedupState.deduped, true);
    assert.equal(dedupState.skipped, 'DIGEST_MATCH_STATE');
    assert.equal(listGraduationInboxItems({ inboxPath }).count, 1);

    // Stateless repeat call detects already-open alert in inbox
    const dedupInbox = stageGraduationInboxAlert({
      queue: { items: [candA] },
      l1Assessment: { l1Pct: 83.1, l1Bytes: 5106, l1CapBytes: L1_CAP_BYTES },
      queuePath,
      dreamStatePath: null,
      lastInboxAlertDigest: null,
      inboxPath,
      mkRoot: dir,
      stateFile,
    });
    assert.equal(dedupInbox.ok, true);
    assert.equal(dedupInbox.pushed, false);
    assert.equal(dedupInbox.deduped, true);
    assert.equal(dedupInbox.skipped, 'ALREADY_OPEN_IN_INBOX');
    assert.equal(listGraduationInboxItems({ inboxPath }).count, 1);

    // Changed digest pushes new alert and supersedes old open alert (supersededCount === 1)
    const updated = stageGraduationInboxAlert({
      queue: { items: [candA, candB] },
      l1Assessment: { l1Pct: 91.2, l1Bytes: 5603, l1CapBytes: L1_CAP_BYTES },
      queuePath,
      dreamStatePath,
      lastInboxAlertDigest: first.digest,
      inboxPath,
      mkRoot: dir,
      stateFile,
    });
    assert.equal(updated.ok, true);
    assert.equal(updated.pushed, true);
    assert.equal(updated.deduped, false);
    assert.equal(updated.supersededCount, 1);
    assert.notEqual(updated.digest, first.digest);
    assert.equal(loadDreamState(dreamStatePath).lastInboxAlertDigest, updated.digest);

    const listedAfterSupersede = listGraduationInboxItems({ inboxPath });
    assert.equal(listedAfterSupersede.count, 1, 'stale graduation alert must be superseded so only 1 live alert remains');
    assert.equal(listedAfterSupersede.items[0].id, updated.alertId);

    // Fail-soft INBOX_IO_ERROR when inbox path is an existing directory
    const unwritableInboxDir = path.join(dir, 'unwritable-inbox-dir');
    fs.mkdirSync(unwritableInboxDir, { recursive: true });
    const ioErrRes = stageGraduationInboxAlert({
      queue: { items: [candA, candB] },
      l1Assessment: { l1Pct: 91.2, l1Bytes: 5603, l1CapBytes: L1_CAP_BYTES },
      queuePath,
      dreamStatePath: null,
      lastInboxAlertDigest: null,
      inboxPath: unwritableInboxDir,
      mkRoot: dir,
      stateFile,
    });
    assert.equal(ioErrRes.ok, false);
    assert.equal(ioErrRes.pushed, false);
    assert.equal(ioErrRes.skipped, 'INBOX_IO_ERROR');

    const logPath = path.join(path.dirname(stateFile), LOG_FILENAME);
    assert.equal(fs.existsSync(logPath), true, 'INBOX_IO_ERROR must append runtime log entry');
    const logText = fs.readFileSync(logPath, 'utf8');
    assert.ok(
      logText.includes('graduation-inbox-bridge-error'),
      `expected runtime log to include graduation-inbox-bridge-error, got: ${logText}`,
    );
  } finally {
    cleanupDir(dir);
  }
});

// ---------------------------------------------------------------------------
// 6. 5-WHYS-L3-DREAM-SPIN Option A Contract
// ---------------------------------------------------------------------------

// why: catches createMemoryDaemon failing to run real memory-dream-core L3 compaction or masking shelf-XX% trigger reason
test('U6 5-WHYS-L3-DREAM-SPIN Option A: createMemoryDaemon runs real dream compaction and preserves shelf-XX% trigger', async () => {
  const dir = makeTempDir();
  let daemon = null;
  try {
    const repoDir = path.join(dir, 'repo');
    const stateFile = path.join(dir, 'run', STATE_FILENAME);
    const inboxPath = resolveGraduationInboxPath({ mkRoot: repoDir });
    const pad = 'p'.repeat(420);

    const activeIds = ['live-keep-1', 'live-keep-2', 'live-keep-3'];
    const cards = activeIds.map((id, idx) => ({
      id,
      kind: 'decision',
      cue: `Active durable daemon invariant ${idx + 1}`,
      note: 'Must survive real dream compaction intact',
      tags: ['daemon', 'durable', `sup:sup-legacy-${idx}`],
    }));
    for (let i = 0; i < 210; i += 1) {
      cards.push({
        id: `sup-legacy-${i}`,
        kind: 'note',
        cue: `Legacy superseded note ${i} ${pad}`,
        status: 'superseded',
        tags: ['legacy'],
      });
    }

    const { hmacKey, l3Path } = seedSignedL3Repo(repoDir, cards);
    const bytesBefore = fs.statSync(l3Path).size;
    assert.ok(bytesBefore >= Math.ceil(L3_CAP_BYTES * 0.8), `expected L3 >= 80% of L3_CAP_BYTES, got ${bytesBefore}`);

    const occBefore = computeLiveShelfOccupancy({ mkRoot: repoDir });
    assert.ok(occBefore.shelfPct >= 80, `expected initial shelfPct >= 80, got ${occBefore.shelfPct}`);

    daemon = await createMemoryDaemon({
      mkRoot: repoDir,
      namespace: uniqueNs('dream-compact'),
      stateFile,
      inboxPath,
      dreamCheckIntervalMs: 0,
      idleMs: 60_000,
      homeDir: resolveSafeIpcHomeDir(),
      env: makeCleanIpcEnv(),
    });

    const res = await daemon.runDreamAndDrainCycle({ manualForce: false });
    assert.equal(res.ok, true);
    assert.equal(res.ran, true);
    assert.equal(res.trigger.fire, true);
    assert.match(res.trigger.reason, /^shelf-\d+%$/, 'trigger reason must reflect real shelf-XX%, never masked as manual');
    assert.match(res.lastDreamSummary.trigger, /^shelf-\d+%$/);
    assert.equal(res.l3Compaction.wrote, true);
    assert.ok(res.l3Compaction.bytesAfter < res.l3Compaction.bytesBefore, 'real dream pass must shrink L3 disk bytes');
    assert.ok(res.bytesFreed > 0);
    assert.ok(res.shelfPctAfter < 80, `expected shelfPctAfter < 80, got ${res.shelfPctAfter}`);

    const bytesAfterDisk = fs.statSync(l3Path).size;
    assert.ok(bytesAfterDisk < bytesBefore);
    const diskRows = fs.readFileSync(l3Path, 'utf8').trim().split(/\r?\n/).map((line) => JSON.parse(line));
    assert.equal(diskRows.length, activeIds.length);
    for (const row of diskRows) {
      assert.equal(verifyL3CardRow(row, hmacKey), true, `surviving card ${row.id} must retain valid HMAC`);
    }
    for (const id of activeIds) {
      assert.equal(diskRows.some((r) => r.id === id), true, `active card ${id} must survive compaction`);
    }
  } finally {
    await closeDaemonSafe(daemon);
    resetWarmDaemonClients();
    cleanupDir(dir);
  }
});

// why: catches zero-progress dream spin, redundant snapshot churn, and duplicate L3_PRESSURE_INBOX_TASK_ID alerts
test('U6 5-WHYS-L3-DREAM-SPIN Option A: zero-progress spin breaker halts loop, prevents snapshot churn, and dedupes L3 alert', async () => {
  const dir = makeTempDir();
  let daemon = null;
  try {
    const repoDir = path.join(dir, 'repo');
    const stateFile = path.join(dir, 'run', STATE_FILENAME);
    const inboxPath = resolveGraduationInboxPath({ mkRoot: repoDir });
    const l3Cap = 4096;
    const pad = 's'.repeat(280);

    // Security-pinned active cards cannot be archived, so dream frees 0 bytes at >= 80% shelf
    const protectedCards = [];
    for (let i = 0; i < 12; i += 1) {
      protectedCards.push({
        id: `sec-pin-${i}`,
        kind: 'trap',
        security: true,
        cue: `Protected security invariant ${i} ${pad}`,
        tags: ['security'],
      });
    }
    const { kitMemDir, l3Path } = seedSignedL3Repo(repoDir, protectedCards);
    assert.ok(fs.statSync(l3Path).size >= Math.ceil(l3Cap * 0.8), 'fixture must be >= 80% of l3Cap');

    daemon = await createMemoryDaemon({
      mkRoot: repoDir,
      namespace: uniqueNs('spin-breaker'),
      stateFile,
      inboxPath,
      l3CapBytes: l3Cap,
      zeroProgressCooldownMs: DEFAULT_ZERO_PROGRESS_COOLDOWN_MS,
      dreamCheckIntervalMs: 0,
      idleMs: 60_000,
      homeDir: resolveSafeIpcHomeDir(),
      env: makeCleanIpcEnv(),
    });

    // Cycle 1: runs, frees 0 bytes at >= 80%, engages cooldown, pushes L3 pressure inbox alert
    const first = await daemon.runDreamAndDrainCycle({ manualForce: false });
    assert.equal(first.ok, true);
    assert.equal(first.ran, true);
    assert.equal(first.bytesFreed, 0);
    assert.ok(first.shelfPctAfter >= 80);
    assert.equal(first.consecutiveZeroProgressCycles, 1);
    assert.ok(typeof first.zeroProgressCooldownUntil === 'string' && Date.parse(first.zeroProgressCooldownUntil) > Date.now());
    assert.equal(first.l3PressureAlert.ok, true);
    assert.equal(first.l3PressureAlert.pushed, true);

    const snapsDir = path.join(kitMemDir, DREAM_SNAPSHOTS_DIRNAME);
    const snapCountAfterFirst = fs.existsSync(snapsDir) ? fs.readdirSync(snapsDir).length : 0;
    assert.ok(snapCountAfterFirst >= 1, 'first pass writes initial snapshot');

    const inboxAfterFirst = listGraduationInboxItems({ inboxPath });
    const l3AlertsFirst = inboxAfterFirst.items.filter((x) => x.taskId === L3_PRESSURE_INBOX_TASK_ID);
    assert.equal(l3AlertsFirst.length, 1);

    // Subsequent non-forced trigger checks during cooldown must halt with zero spin and zero extra snapshots
    let spinCount = 0;
    const second = await daemon.runDreamAndDrainCycle({ manualForce: false });
    if (second.ran) spinCount += 1;
    const third = await daemon.runDreamAndDrainCycle({ manualForce: false });
    if (third.ran) spinCount += 1;

    assert.equal(spinCount, 0, 'zero dream cycles may execute while zero-progress cooldown is active');
    assert.equal(second.ok, true);
    assert.equal(second.ran, false);
    assert.equal(second.skipped, 'ZERO_PROGRESS_COOLDOWN');
    assert.equal(third.ok, true);
    assert.equal(third.ran, false);
    assert.equal(third.skipped, 'ZERO_PROGRESS_COOLDOWN');
    assert.ok(third.spinPreventedCount >= 2);

    const snapCountAfterCooldown = fs.existsSync(snapsDir) ? fs.readdirSync(snapsDir).length : 0;
    assert.equal(snapCountAfterCooldown, snapCountAfterFirst, 'cooldown must prevent redundant snapshot churn');

    // Even a forced cycle freeing 0 bytes must dedupe the L3 pressure alert in inbox
    const forced = await daemon.runDreamAndDrainCycle({ manualForce: true });
    assert.equal(forced.ok, true);
    assert.equal(forced.ran, true);
    assert.equal(forced.l3PressureAlert.pushed, false);
    assert.equal(forced.l3PressureAlert.deduped, true);

    const inboxAfterForced = listGraduationInboxItems({ inboxPath });
    const l3AlertsAfter = inboxAfterForced.items.filter((x) => x.taskId === L3_PRESSURE_INBOX_TASK_ID);
    assert.equal(l3AlertsAfter.length, 1, 'L3 pressure alert must stay deduplicated at 1 open item');
  } finally {
    await closeDaemonSafe(daemon);
    resetWarmDaemonClients();
    cleanupDir(dir);
  }
});

// why: catches missing L2 cards.jsonl SOP cards in recall or L2 bytes inflating L3-only computeLiveShelfOccupancy
test('U6 loadProjectCards and daemon recall include L2 SOP cards while computeLiveShelfOccupancy stays L3-only', async () => {
  const dir = makeTempDir();
  let daemon = null;
  try {
    const repoDir = path.join(dir, 'repo');
    const stateFile = path.join(dir, 'run', STATE_FILENAME);
    const memDir = path.join(repoDir, 'memory');
    fs.mkdirSync(memDir, { recursive: true });

    const l1Path = path.join(memDir, 'l1-core.jsonl');
    const l2Path = path.join(memDir, 'cards.jsonl');
    fs.writeFileSync(
      l1Path,
      `${JSON.stringify({ id: 'l1-core-1', kind: 'decision', cue: 'Keep boot header under cap' })}\n`,
      'utf8',
    );
    const l2Pad = 'q'.repeat(1800);
    fs.writeFileSync(
      l2Path,
      `${JSON.stringify({
        id: 'sop-canary-rollback',
        kind: 'recipe',
        cue: 'Canary rollback SOP checklist for staged rollout verification',
        note: `Run staged rollback checklist ${l2Pad}`,
        tags: ['sop', 'canary', 'rollback'],
      })}\n`,
      'utf8',
    );

    const { l3Path } = seedSignedL3Repo(repoDir, [
      { id: 'l3-small-1', kind: 'note', cue: 'Small active L3 card', tags: ['misc'] },
    ]);
    const l3Size = fs.statSync(l3Path).size;
    const l2Size = fs.statSync(l2Path).size;
    assert.ok(l2Size > 1800, 'L2 cards.jsonl fixture should exceed l3CapBytes to prove isolation');

    // loadProjectCards includes L1, L2 SOP, and L3
    const loaded = loadProjectCards({ mkRoot: repoDir });
    const l2Card = loaded.find((c) => c.id === 'sop-canary-rollback');
    assert.ok(l2Card, 'loadProjectCards must include L2 cards.jsonl SOP cards');
    assert.equal(l2Card._layer, 'L2');
    assert.equal(loaded.some((c) => c.id === 'l1-core-1' && c._layer === 'L1'), true);
    assert.equal(loaded.some((c) => c.id === 'l3-small-1' && c._layer === 'L3'), true);

    // computeLiveShelfOccupancy is strictly L3-only (not inflated by huge L2 file)
    const occ = computeLiveShelfOccupancy({ mkRoot: repoDir, l3CapBytes: 1000 });
    assert.equal(occ.l3Bytes, l3Size);
    assert.ok(occ.shelfPct < 80, `expected L3-only shelfPct < 80, got ${occ.shelfPct}`);

    // Local recall finds the L2 SOP card
    const localRec = runLiveRecallLocal({
      query: 'canary rollback SOP checklist staged rollout verification',
      mkRoot: repoDir,
      includeL5: false,
      minScore: 1,
    });
    assert.equal(localRec.hits.some((h) => h.id === 'sop-canary-rollback'), true);

    // Live daemon recall over IPC also returns the L2 SOP card
    daemon = await createMemoryDaemon({
      mkRoot: repoDir,
      namespace: uniqueNs('l2-recall'),
      stateFile,
      dreamCheckIntervalMs: 0,
      idleMs: 60_000,
      homeDir: resolveSafeIpcHomeDir(),
      env: makeCleanIpcEnv(),
    });
    const ipcRec = await recallDaemon('canary rollback SOP checklist staged rollout verification', {
      mkRoot: repoDir,
      stateFile,
      endpoint: daemon.endpoint,
      includeL5: false,
      minScore: 1,
      homeDir: resolveSafeIpcHomeDir(),
      env: makeCleanIpcEnv(),
    });
    assert.equal(ipcRec.ok, true);
    assert.equal(ipcRec.hits.some((h) => h.id === 'sop-canary-rollback'), true);
  } finally {
    await closeDaemonSafe(daemon);
    resetWarmDaemonClients();
    cleanupDir(dir);
  }
});

// ---------------------------------------------------------------------------
// 7. Live createMemoryDaemon Lifecycle over Real IPC + Tray + Idle Auto-Exit
// ---------------------------------------------------------------------------

// why: catches live daemon lifecycle regressions over real memory-ipc and memory-tray (ping, status, inbox_push, recall, dream, close, idle auto-exit)
test('U6 createMemoryDaemon live lifecycle: ping, status, inbox_push, recall, dream, close, and idle auto-exit', async () => {
  const dir = makeTempDir();
  let daemon = null;
  let idleDaemon = null;
  let rawClient = null;
  try {
    const repoDir = path.join(dir, 'repo');
    const stateFile = path.join(dir, 'run', STATE_FILENAME);
    const trayPath = path.join(repoDir, '.git', 'kit-memory', TRAY_FILENAME);
    const inboxPath = resolveGraduationInboxPath({ mkRoot: repoDir });
    const safeHome = resolveSafeIpcHomeDir();
    const cleanEnv = makeCleanIpcEnv();

    seedSignedL3Repo(repoDir, [
      {
        id: 'l3-ipc-recall-1',
        kind: 'decision',
        cue: 'Enforce strict atomic rename when writing daemon state snapshots',
        tags: ['daemon', 'atomic'],
      },
    ]);

    const ns = uniqueNs('lifecycle');
    daemon = await createMemoryDaemon({
      mkRoot: repoDir,
      namespace: ns,
      stateFile,
      trayPath,
      inboxPath,
      writeState: true,
      dreamCheckIntervalMs: 0,
      idleMs: 60_000,
      homeDir: safeHome,
      env: cleanEnv,
    });

    assert.equal(typeof daemon.close, 'function', 'daemon handle must expose close()');
    assert.equal(fs.existsSync(stateFile), true, 'state file must be written on start');
    const savedState = readStateFile(stateFile);
    assert.equal(savedState.pid, process.pid);
    assert.equal(savedState.mode, DAEMON_MODE);
    assert.equal(savedState.endpoint, daemon.endpoint);

    // 1) ping
    const ping = await pingDaemon({
      stateFile,
      namespace: ns,
      endpoint: daemon.endpoint,
      homeDir: safeHome,
      env: cleanEnv,
    });
    assert.equal(ping.ok, true);
    assert.equal(ping.pid, process.pid);
    assert.equal(ping.mode, DAEMON_MODE);

    // 2) status
    const status = await getDaemonStatus({
      mkRoot: repoDir,
      stateFile,
      namespace: ns,
      endpoint: daemon.endpoint,
      homeDir: safeHome,
      env: cleanEnv,
    });
    assert.equal(status.running, true);
    assert.equal(status.pid, process.pid);
    assert.equal(status.mode, DAEMON_MODE);
    assert.equal(status.endpoint, daemon.endpoint);

    // 3) inbox_push over real IPC into real memory-tray
    const pushed = await pushDaemonItem(
      {
        id: 'tray-live-item-1',
        cue: 'Always verify checksum after rotating tray archive',
        note: 'Added via live IPC inbox_push',
        lane: 'express',
      },
      {
        mkRoot: repoDir,
        stateFile,
        namespace: ns,
        endpoint: daemon.endpoint,
        trayPath,
        homeDir: safeHome,
        env: cleanEnv,
      },
    );
    assert.equal(pushed.ok, true);
    assert.equal(pushed.queued, true);
    assert.ok(pushed.trayCount >= 1);

    // 4) recall over real IPC client
    rawClient = createIpcClient({
      endpoint: daemon.endpoint,
      namespace: ns,
      homeDir: safeHome,
      env: cleanEnv,
    });
    const rec = await rawClient.recall('atomic rename writing daemon state snapshots', {
      includeL5: false,
      minScore: 1,
    });
    assert.equal(rec.ok, true);
    assert.equal(rec.hits.some((h) => h.id === 'l3-ipc-recall-1'), true);
    rawClient.close();
    rawClient = null;

    // 5) dream over real IPC drains tray and updates telemetry
    const dreamRes = await dreamDaemon({
      stateFile,
      namespace: ns,
      endpoint: daemon.endpoint,
      manualForce: true,
      reason: 'lifecycle-dream',
      homeDir: safeHome,
      env: cleanEnv,
    });
    assert.equal(dreamRes.ok, true);
    assert.equal(dreamRes.ran, true);
    assert.ok(dreamRes.drainedCount >= 1, 'dream must drain queued tray item');
    assert.ok(typeof dreamRes.lastDreamAt === 'string');

    // 6) clean close() removes state file and stops answering pings
    resetWarmDaemonClients();
    await daemon.close();
    daemon = null;
    assert.equal(fs.existsSync(stateFile), false, 'clean close() must remove owned state file');

    const pingAfterClose = await pingDaemon({
      stateFile,
      namespace: ns,
      timeoutMs: 300,
      homeDir: safeHome,
      env: cleanEnv,
    });
    assert.equal(pingAfterClose.ok, false);
    assert.equal(pingAfterClose.running, false);

    // 7) idle auto-exit with short idleMs removes state file cleanly
    const idleStateFile = path.join(dir, 'run-idle', STATE_FILENAME);
    let resolveIdle;
    const idleExited = new Promise((resolve, reject) => {
      resolveIdle = resolve;
      const guardTimer = setTimeout(() => reject(new Error('IDLE_AUTO_EXIT_TIMEOUT')), 4000);
      if (typeof guardTimer.unref === 'function') guardTimer.unref();
    });

    idleDaemon = await createMemoryDaemon({
      mkRoot: repoDir,
      namespace: uniqueNs('idle-exit'),
      stateFile: idleStateFile,
      trayPath: path.join(dir, 'run-idle', TRAY_FILENAME),
      inboxPath,
      writeState: true,
      dreamCheckIntervalMs: 0,
      idleMs: 150,
      homeDir: safeHome,
      env: cleanEnv,
      onIdleShutdown: () => resolveIdle(true),
    });
    assert.equal(fs.existsSync(idleStateFile), true);

    const didIdleExit = await idleExited;
    assert.equal(didIdleExit, true);
    assert.equal(fs.existsSync(idleStateFile), false, 'idle auto-exit must remove owned state file');
    idleDaemon = null;
  } finally {
    if (rawClient) {
      try { rawClient.close(); } catch {}
    }
    resetWarmDaemonClients();
    await closeDaemonSafe(daemon);
    await closeDaemonSafe(idleDaemon);
    cleanupDir(dir);
  }
});

// ---------------------------------------------------------------------------
// 8. Fail-Closed Halt-Switch Guard
// ---------------------------------------------------------------------------

// why: catches daemon dream and createMemoryDaemon fail-closed behavior on active halt-switch.json with zero disk mutation
test('U6 fail-closed halt-switch guard rejects dream with zero disk mutation', async () => {
  const dir = makeTempDir();
  let daemon = null;
  try {
    const repoDir = path.join(dir, 'repo');
    const stateFile = path.join(dir, 'run', STATE_FILENAME);
    const trayPath = path.join(dir, 'run', TRAY_FILENAME);
    const inboxPath = resolveGraduationInboxPath({ mkRoot: repoDir });
    const haltSwitchPath = path.join(dir, 'halt-switch.json');

    fs.writeFileSync(
      haltSwitchPath,
      `${JSON.stringify({ mode: 'hard', epoch: 1, reason: 'test-halt', at: '2027-01-01T00:00:00.000Z' })}\n`,
      'utf8',
    );

    const { kitMemDir, l3Path } = seedSignedL3Repo(repoDir, [
      { id: 'c-halt-active', kind: 'decision', cue: 'Keep active row untouched', tags: ['safety'] },
      { id: 'c-halt-superseded', kind: 'note', cue: 'Would be archived if unguarded', status: 'superseded', tags: ['legacy'] },
    ]);
    const l3BytesBefore = fs.readFileSync(l3Path);

    const expectedReason = ['memory', 'killed'].join('-');
    const safeHome = resolveSafeIpcHomeDir();
    const cleanEnv = makeCleanIpcEnv();

    daemon = await createMemoryDaemon({
      mkRoot: repoDir,
      namespace: uniqueNs('halt-guard'),
      stateFile,
      trayPath,
      inboxPath,
      writeState: true,
      dreamCheckIntervalMs: 0,
      idleMs: 60_000,
      killOpts: { killPath: haltSwitchPath },
      homeDir: safeHome,
      env: cleanEnv,
    });

    // Direct dream invocation with explicit killOpts fails closed
    const directRes = await daemon.runDreamAndDrainCycle({
      manualForce: true,
      killOpts: { killPath: haltSwitchPath },
    });
    assert.equal(directRes.ok, false);
    assert.equal(directRes.ran, false);
    assert.equal(directRes.killed, true);
    assert.equal(directRes.reason, expectedReason);

    // IPC dream call against daemon configured with killOpts also fails closed
    const ipcRes = await dreamDaemon({
      stateFile,
      endpoint: daemon.endpoint,
      manualForce: true,
      reason: 'halt-ipc-test',
      homeDir: safeHome,
      env: cleanEnv,
    });
    assert.equal(ipcRes.ok, false);
    assert.equal(ipcRes.ran, false);
    assert.equal(ipcRes.killed, true);
    assert.equal(ipcRes.reason, expectedReason);

    // Zero disk mutation inside repo .git/kit-memory/
    assert.deepEqual(fs.readFileSync(l3Path), l3BytesBefore, 'L3 file must be completely untouched when halted');
    assert.equal(fs.existsSync(path.join(kitMemDir, 'dream-state.json')), false, 'dream-state.json must not be created when halted');
    assert.equal(fs.existsSync(path.join(kitMemDir, DREAM_EVENTS_FILENAME)), false, 'event log must not be created when halted');
    assert.equal(fs.existsSync(path.join(kitMemDir, 'graduation-queue.json')), false, 'graduation queue must not be created when halted');
    const snapsDir = path.join(kitMemDir, DREAM_SNAPSHOTS_DIRNAME);
    const snapCount = fs.existsSync(snapsDir) ? fs.readdirSync(snapsDir).length : 0;
    assert.equal(snapCount, 0, 'zero snapshots may be written when halted');
  } finally {
    await closeDaemonSafe(daemon);
    resetWarmDaemonClients();
    cleanupDir(dir);
  }
});

// ---------------------------------------------------------------------------
// 9. Unified Single mem:l1_flag Emission
// ---------------------------------------------------------------------------

// why: catches duplicate or mutating mem:l1_flag emission when L1 >= 80% across single and repeat dream passes
test('U6 daemon emits unified single mem:l1_flag event when L1 is at or above 80% without duplicating on repeat', async () => {
  const dir = makeTempDir();
  let daemon = null;
  try {
    const repoDir = path.join(dir, 'repo');
    const stateFile = path.join(dir, 'run', STATE_FILENAME);
    const trayPath = path.join(repoDir, '.git', 'kit-memory', TRAY_FILENAME);
    const inboxPath = resolveGraduationInboxPath({ mkRoot: repoDir });
    const memDir = path.join(repoDir, 'memory');
    fs.mkdirSync(memDir, { recursive: true });

    // Seed L1 shelf >= 80% of L1_CAP_BYTES (>= 4916 bytes for 6144 cap)
    const l1Path = path.join(memDir, 'l1-core.jsonl');
    const l1Pad = 'x'.repeat(420);
    const l1Cards = [];
    for (let i = 0; i < 12; i += 1) {
      l1Cards.push({
        id: `l1-flag-card-${i}`,
        kind: 'decision',
        cue: `L1 shelf occupancy test card ${i} ${l1Pad}`,
        tags: ['l1-flag-test'],
      });
    }
    fs.writeFileSync(l1Path, `${l1Cards.map((c) => JSON.stringify(c)).join('\n')}\n`, 'utf8');
    const l1BytesBefore = fs.readFileSync(l1Path);
    assert.ok(l1BytesBefore.length >= 4916, `expected L1 fixture >= 4916 bytes, got ${l1BytesBefore.length}`);

    const { kitMemDir } = seedSignedL3Repo(repoDir, [
      { id: 'l3-small-anchor', kind: 'decision', cue: 'Small active L3 anchor card', tags: ['anchor'] },
    ]);

    const occ = computeLiveShelfOccupancy({ mkRoot: repoDir });
    assert.ok(occ.l1Pct >= 80, `expected initial l1Pct >= 80, got ${occ.l1Pct}`);
    assert.ok(occ.shelfPct < 80, `expected L3 shelfPct < 80, got ${occ.shelfPct}`);

    const safeHome = resolveSafeIpcHomeDir();
    const cleanEnv = makeCleanIpcEnv();

    daemon = await createMemoryDaemon({
      mkRoot: repoDir,
      namespace: uniqueNs('l1-flag-unified'),
      stateFile,
      trayPath,
      inboxPath,
      dreamCheckIntervalMs: 0,
      idleMs: 60_000,
      homeDir: safeHome,
      env: cleanEnv,
    });

    const feedPath = path.join(kitMemDir, DREAM_EVENTS_FILENAME);
    const readL1FlagEvents = () => {
      if (!fs.existsSync(feedPath)) return [];
      return fs
        .readFileSync(feedPath, 'utf8')
        .split(/\r?\n/)
        .map((line) => line.trim())
        .filter(Boolean)
        .map((line) => JSON.parse(line))
        .filter((ev) => ev && ev.event === 'mem:l1_flag');
    };

    // Pass 1: single dream pass must emit exactly 1 unified mem:l1_flag (never double-emitted)
    const first = await daemon.runDreamAndDrainCycle({ manualForce: true });
    assert.equal(first.ok, true);
    assert.equal(first.ran, true);
    assert.ok(first.events && first.events.l1Flag, 'dream result must expose unified l1Flag event');
    assert.equal(first.events.l1Flag.event, 'mem:l1_flag');
    assert.equal(first.events.l1Flag.readOnly, true);
    assert.equal(first.events.l1Flag.l1Mutated, false);

    const flagsAfterFirst = readL1FlagEvents();
    assert.equal(
      flagsAfterFirst.length,
      1,
      `single dream pass must emit exactly 1 unified mem:l1_flag event, got ${flagsAfterFirst.length}`,
    );
    assert.equal(flagsAfterFirst[0].event, 'mem:l1_flag');
    assert.equal(flagsAfterFirst[0].readOnly, true);
    assert.equal(flagsAfterFirst[0].l1Mutated, false);
    assert.ok(flagsAfterFirst[0].l1Pct >= 80, `expected l1Pct >= 80, got ${flagsAfterFirst[0].l1Pct}`);
    assert.ok(flagsAfterFirst[0].l1Bytes >= 4916, `expected l1Bytes >= 4916, got ${flagsAfterFirst[0].l1Bytes}`);
    assert.deepEqual(fs.readFileSync(l1Path), l1BytesBefore, 'L1 shelf must remain strictly read-only');

    // Non-forced repeat check with L3 < 80% and 0 new cards must not run or duplicate mem:l1_flag
    const repeatIdle = await daemon.runDreamAndDrainCycle({ manualForce: false });
    assert.equal(repeatIdle.ok, true);
    assert.equal(repeatIdle.ran, false);
    assert.equal(
      readL1FlagEvents().length,
      1,
      'non-forced repeat check must not duplicate mem:l1_flag in dream feed',
    );

    // Second forced dream pass must emit at most 1 additional unified mem:l1_flag (never double-emitted)
    const second = await daemon.runDreamAndDrainCycle({ manualForce: true });
    assert.equal(second.ok, true);
    assert.equal(second.ran, true);
    const flagsAfterSecond = readL1FlagEvents();
    assert.equal(
      flagsAfterSecond.length,
      2,
      `second dream pass must emit at most 1 additional mem:l1_flag event, got ${flagsAfterSecond.length}`,
    );
    assert.equal(flagsAfterSecond[1].readOnly, true);
    assert.equal(flagsAfterSecond[1].l1Mutated, false);
    assert.deepEqual(fs.readFileSync(l1Path), l1BytesBefore, 'L1 shelf must remain unmutated after repeat pass');
  } finally {
    await closeDaemonSafe(daemon);
    resetWarmDaemonClients();
    cleanupDir(dir);
  }
});

// ---------------------------------------------------------------------------
// 10. R1 Security & Worktree Inbox Regression Tests
// ---------------------------------------------------------------------------

// why: catches IPC dream_now requests from bypassing the daemon's configured halt-switch via req.killOpts override
test('U6 R1-1 IPC dreamNow cannot bypass daemon kill switch via req.killOpts override', async () => {
  const dir = makeTempDir();
  let daemon = null;
  let client = null;
  try {
    const repoDir = path.join(dir, 'repo');
    const stateFile = path.join(dir, 'run', STATE_FILENAME);
    const trayPath = path.join(dir, 'run', TRAY_FILENAME);
    const inboxPath = resolveGraduationInboxPath({ mkRoot: repoDir });
    const haltSwitchPath = path.join(dir, 'halt-switch.json');

    fs.writeFileSync(
      haltSwitchPath,
      `${JSON.stringify({ mode: 'hard', epoch: 1, reason: 'ipc-halt', at: '2027-01-01T00:00:00.000Z' })}\n`,
      'utf8',
    );

    const { kitMemDir, l3Path } = seedSignedL3Repo(repoDir, [
      { id: 'r1-ipc-keep', kind: 'decision', cue: 'Keep active row untouched when halted', tags: ['safety'] },
      { id: 'r1-ipc-superseded', kind: 'note', cue: 'Must not be compacted when halted', status: 'superseded', tags: ['legacy'] },
    ]);
    const l3BytesBefore = fs.readFileSync(l3Path);

    const safeHome = resolveSafeIpcHomeDir();
    const cleanEnv = makeCleanIpcEnv();
    const ns = uniqueNs('r1-ipc-halt-bypass');

    daemon = await createMemoryDaemon({
      mkRoot: repoDir,
      namespace: ns,
      stateFile,
      trayPath,
      inboxPath,
      writeState: true,
      dreamCheckIntervalMs: 0,
      idleMs: 60_000,
      killOpts: { killPath: haltSwitchPath },
      homeDir: safeHome,
      env: cleanEnv,
    });

    client = createIpcClient({
      endpoint: daemon.endpoint,
      namespace: ns,
      homeDir: safeHome,
      env: cleanEnv,
    });

    const res = await client.dreamNow({
      manualForce: true,
      killOpts: { killPath: path.join(dir, 'absent.json') },
    });

    assert.equal(res.killed, true, 'IPC dreamNow must not bypass daemon halt-switch via req.killOpts');
    assert.equal(res.ran, false, 'dream cycle must not run when daemon halt-switch is active');
    assert.equal(res.ok, false, 'dreamNow response must report ok === false when halted');
    assert.deepEqual(fs.readFileSync(l3Path), l3BytesBefore, 'L3 bytes must remain untouched');
    assert.equal(fs.existsSync(path.join(kitMemDir, 'dream-state.json')), false, 'dream-state.json must remain absent');
    const snapsDir = path.join(kitMemDir, DREAM_SNAPSHOTS_DIRNAME);
    const snapCount = fs.existsSync(snapsDir) ? fs.readdirSync(snapsDir).length : 0;
    assert.equal(snapCount, 0, 'snapshots directory must have zero snapshots');
  } finally {
    if (client) {
      try { client.close(); } catch {}
    }
    resetWarmDaemonClients();
    await closeDaemonSafe(daemon);
    cleanupDir(dir);
  }
});

// why: catches resolveGraduationInboxPath and pushGraduationInboxItem bugs in linked worktrees and non-git directories
test('U6 R1-2 resolveGraduationInboxPath handles linked worktrees and non-git directories cleanly', () => {
  const dir = fs.realpathSync.native(makeTempDir());
  try {
    // Case A: linked worktree (.git is a file pointing to commonGit/worktrees/wt1 with commondir ../..)
    const commonGit = path.join(dir, 'common.git');
    const wtGitDir = path.join(commonGit, 'worktrees', 'wt1');
    fs.mkdirSync(wtGitDir, { recursive: true });
    fs.writeFileSync(path.join(wtGitDir, 'commondir'), '../..\n', 'utf8');

    const wtDir = path.join(dir, 'wt-checkout');
    fs.mkdirSync(wtDir, { recursive: true });
    const wtDotGit = path.join(wtDir, '.git');
    fs.writeFileSync(wtDotGit, `gitdir: ${wtGitDir}\n`, 'utf8');

    const expectedWtInbox = path.join(commonGit, 'kit-memory', 'graduation-inbox.jsonl');
    const resolvedWtInbox = resolveGraduationInboxPath({ mkRoot: wtDir });
    assert.equal(resolvedWtInbox, expectedWtInbox);

    const wtPush = pushGraduationInboxItem({
      id: 'r1-wt-item-1',
      title: 'Linked worktree graduation item',
      status: 'ready',
      taskId: GRADUATION_INBOX_TASK_ID,
      summary: 'Written under common git dir',
    }, { mkRoot: wtDir });
    assert.equal(wtPush.ok, true);
    assert.equal(wtPush.inboxPath, expectedWtInbox);
    assert.equal(fs.existsSync(expectedWtInbox), true);
    assert.equal(fs.lstatSync(wtDotGit).isFile(), true, 'linked worktree .git must remain a file');

    // Case B: non-git directory (no .git present)
    const plainDir = path.join(dir, 'plain-dir');
    fs.mkdirSync(plainDir, { recursive: true });

    const expectedPlainInbox = path.join(plainDir, '.kit-memory', 'graduation-inbox.jsonl');
    const resolvedPlainInbox = resolveGraduationInboxPath({ mkRoot: plainDir });
    assert.equal(resolvedPlainInbox, expectedPlainInbox);

    const plainPush = pushGraduationInboxItem({
      id: 'r1-plain-item-1',
      title: 'Non-git graduation item',
      status: 'ready',
      taskId: GRADUATION_INBOX_TASK_ID,
      summary: 'Written under .kit-memory',
    }, { mkRoot: plainDir });
    assert.equal(plainPush.ok, true);
    assert.equal(plainPush.inboxPath, expectedPlainInbox);
    assert.equal(fs.existsSync(expectedPlainInbox), true);
    assert.equal(fs.existsSync(path.join(plainDir, '.git')), false, 'non-git directory must not create .git');
  } finally {
    cleanupDir(dir);
  }
});

// why: catches newly curated tray notes being dropped or quarantined as BROKEN_HMAC_SEAL during dream pass when hmac.key exists
test('Step6 R1-1 tray note survives dream pass into L3 when hmac.key exists', async () => {
  const dir = makeTempDir();
  let daemon = null;
  try {
    const repoDir = path.join(dir, 'repo');
    const stateFile = path.join(dir, 'run', STATE_FILENAME);
    const trayPath = path.join(repoDir, '.git', 'kit-memory', TRAY_FILENAME);
    const inboxPath = resolveGraduationInboxPath({ mkRoot: repoDir });
    const safeHome = resolveSafeIpcHomeDir();
    const cleanEnv = makeCleanIpcEnv();

    const { hmacKey, l3Path } = seedSignedL3Repo(repoDir, [
      {
        id: 'disk-1',
        kind: 'decision',
        cue: 'Preserve existing signed L3 disk card across dream cycles',
        tags: ['durable'],
      },
    ]);

    const ns = uniqueNs('step6-r1-1');
    daemon = await createMemoryDaemon({
      mkRoot: repoDir,
      namespace: ns,
      stateFile,
      trayPath,
      inboxPath,
      writeState: true,
      dreamCheckIntervalMs: 0,
      idleMs: 60_000,
      homeDir: safeHome,
      env: cleanEnv,
    });

    const trayCue = 'Sign newly curated tray cards with L3 HMAC key before dream audit';
    const pushed = await pushDaemonItem(
      {
        id: 'tray-r1-1-card',
        kind: 'decision',
        cue: trayCue,
        note: 'Regression fixture for tray note survival under signed L3',
        tags: ['tray', 'hmac'],
        lane: 'express',
      },
      {
        mkRoot: repoDir,
        stateFile,
        namespace: ns,
        endpoint: daemon.endpoint,
        trayPath,
        homeDir: safeHome,
        env: cleanEnv,
      },
    );
    assert.equal(pushed.ok, true);
    assert.equal(pushed.queued, true);

    const dreamRes = await daemon.runDreamAndDrainCycle({ manualForce: true });
    assert.equal(dreamRes.ok, true);
    assert.equal(dreamRes.ran, true);
    assert.ok(dreamRes.drainedCount >= 1, 'dream pass must drain the queued tray note');
    assert.ok(dreamRes.curatedCount >= 1, 'dream pass must curate the drained tray note');
    assert.equal(
      dreamRes.lastDreamSummary.quarantined,
      0,
      'curated tray card must not be quarantined as BROKEN_HMAC_SEAL',
    );

    const diskRows = fs
      .readFileSync(l3Path, 'utf8')
      .trim()
      .split(/\r?\n/)
      .filter(Boolean)
      .map((line) => JSON.parse(line));

    const diskSeed = diskRows.find((r) => r.id === 'disk-1');
    assert.ok(diskSeed, 'existing signed L3 disk card disk-1 must remain on disk');
    assert.equal(verifyL3CardRow(diskSeed, hmacKey), true, 'disk-1 must keep a valid HMAC signature');

    const survivedTrayCard = diskRows.find(
      (r) => r.id !== 'disk-1' && typeof r.cue === 'string' && r.cue.includes('Sign newly curated tray cards'),
    );
    assert.ok(survivedTrayCard, 'newly curated tray card must be written to curated-cards.jsonl on disk');
    assert.equal(
      verifyL3CardRow(survivedTrayCard, hmacKey),
      true,
      'newly curated tray card on disk must have a valid HMAC signature',
    );
  } finally {
    await closeDaemonSafe(daemon);
    resetWarmDaemonClients();
    cleanupDir(dir);
  }
});

// why: catches global default daemon namespace/stateFile collisions across repos and cross-repo mkRoot reuse in getDaemonStatus
test('Step6 R1-2 default daemon namespace and state file are scoped per repo and refuse cross-repo mkRoot', async () => {
  const dir = makeTempDir();
  let daemon = null;
  try {
    const repoA = path.join(dir, 'repo-a');
    const repoB = path.join(dir, 'repo-b');
    fs.mkdirSync(path.join(repoA, '.git'), { recursive: true });
    fs.mkdirSync(path.join(repoB, '.git'), { recursive: true });

    const safeHome = resolveSafeIpcHomeDir();
    const cleanEnv = makeCleanIpcEnv();
    delete cleanEnv.MK_MEM_DAEMON_STATE;

    const defaultStatusA = await getDaemonStatus({
      mkRoot: repoA,
      timeoutMs: 200,
      homeDir: safeHome,
      env: cleanEnv,
    });
    const defaultStatusB = await getDaemonStatus({
      mkRoot: repoB,
      timeoutMs: 200,
      homeDir: safeHome,
      env: cleanEnv,
    });
    assert.notEqual(
      defaultStatusA.mkRoot,
      defaultStatusB.mkRoot,
      'distinct repo roots must resolve distinctly',
    );
    assert.notEqual(
      defaultStatusA.stateFile,
      defaultStatusB.stateFile,
      'getDaemonStatus default stateFile must differ for distinct repos',
    );
    assert.notEqual(
      defaultStatusA.endpoint,
      defaultStatusB.endpoint,
      'getDaemonStatus default endpoint must differ for distinct repos',
    );

    // Cross-repo mkRoot refusal: daemon serving repoA must be refused when queried for repoB
    const sharedStateFile = path.join(dir, 'run', STATE_FILENAME);
    const ns = uniqueNs('step6-r1-2');
    daemon = await createMemoryDaemon({
      mkRoot: repoA,
      namespace: ns,
      stateFile: sharedStateFile,
      trayPath: path.join(repoA, '.git', 'kit-memory', TRAY_FILENAME),
      inboxPath: resolveGraduationInboxPath({ mkRoot: repoA }),
      writeState: true,
      dreamCheckIntervalMs: 0,
      idleMs: 60_000,
      homeDir: safeHome,
      env: cleanEnv,
    });

    const sameRepoStatus = await getDaemonStatus({
      mkRoot: repoA,
      stateFile: sharedStateFile,
      namespace: ns,
      endpoint: daemon.endpoint,
      homeDir: safeHome,
      env: cleanEnv,
    });
    assert.equal(sameRepoStatus.running, true, 'daemon serving repoA must report running for repoA');

    const crossRepoStatus = await getDaemonStatus({
      mkRoot: repoB,
      stateFile: sharedStateFile,
      namespace: ns,
      endpoint: daemon.endpoint,
      homeDir: safeHome,
      env: cleanEnv,
    });
    assert.equal(
      crossRepoStatus.running,
      false,
      'getDaemonStatus must report running: false when daemon ping mkRoot belongs to a different repo',
    );
  } finally {
    await closeDaemonSafe(daemon);
    resetWarmDaemonClients();
    cleanupDir(dir);
  }
});
