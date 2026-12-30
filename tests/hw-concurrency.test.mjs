import { test, timeLimit } from './harness.mjs';
import assert from 'node:assert/strict';
import cp from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import * as hwMod from '../user/kit-tools/hw-concurrency.mjs';
import {
  MIN_SLOTS,
  MAX_SLOTS,
  SAFE_FALLBACK_SLOTS,
  GPU_UNKNOWN_CAP,
  PROSE_CAP_SHADOW,
  RO_ROLES,
  resolveNvidiaSmiPath,
  parseEnvMaxRoSlots,
  parseActiveLocks,
  snapshotCpuTimes,
  computeCpuDelta,
  probeHardware,
  probeHardwareSync,
  computeAllowedSlots,
  formatBootSlotsLine,
  evaluateShadowSlotsSync,
} from '../user/kit-tools/hw-concurrency.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(HERE, '..');
const HW_SCRIPT = path.join(REPO_ROOT, 'user', 'kit-tools', 'hw-concurrency.mjs');

const BASE_IDLE = Object.freeze({
  cpuPct: 8,
  freeRamGb: 64,
  totalRamGb: 128,
  gpuUtilPct: 5,
  freeVramGb: 18,
  hasLocalGpuWork: false,
  role: 'eval',
  activeLocks: 0,
  probeOk: true,
  logicalThreads: 32,
  maxRoSlots: '',
});

// why: catches malformed activeLocks values such as null, arrays, NaN, or negatives failing open instead of waiting with zero slots.
test('invalid activeLocks values fail closed to 0 with wait true', () => {
  const badValues = [
    null,
    [],
    [0],
    [1],
    {},
    true,
    false,
    '',
    '   ',
    Infinity,
    -Infinity,
    NaN,
    'x',
    -1,
    1.5,
  ];
  for (const val of badValues) {
    const parsed = parseActiveLocks(val);
    assert.equal(parsed.valid, false, `expected parseActiveLocks(${JSON.stringify(val)}) to be invalid`);
    assert.equal(parsed.count, null);

    const res = computeAllowedSlots({ ...BASE_IDLE, activeLocks: val });
    assert.equal(res.allowedSlots, 0, `expected allowedSlots=0 for activeLocks=${JSON.stringify(val)}`);
    assert.equal(res.wait, true);
    assert.equal(res.reason, 'invalid-active-locks-wait');
    assert.equal(res.fallback, true);
  }
});

// why: catches active lock counts allowing parallel slots when a write lock is held or blocking scaling when zero locks are held.
test('valid activeLocks allow scaling at 0 and wait with 0 when >= 1', () => {
  assert.deepEqual(parseActiveLocks(undefined), { valid: true, count: 0 });
  assert.deepEqual(parseActiveLocks(0), { valid: true, count: 0 });
  assert.deepEqual(parseActiveLocks('0'), { valid: true, count: 0 });
  assert.deepEqual(parseActiveLocks(1), { valid: true, count: 1 });
  assert.deepEqual(parseActiveLocks('2'), { valid: true, count: 2 });

  const omitted = computeAllowedSlots({ ...BASE_IDLE, activeLocks: undefined });
  assert.equal(omitted.allowedSlots, 6);
  assert.equal(omitted.wait, false);

  const lockBusy = computeAllowedSlots({ ...BASE_IDLE, role: 'lock', activeLocks: 1 });
  assert.equal(lockBusy.allowedSlots, 0);
  assert.equal(lockBusy.wait, true);
  assert.equal(lockBusy.reason, 'active-lock-wait');

  const evalBusy = computeAllowedSlots({ ...BASE_IDLE, role: 'eval', activeLocks: '1' });
  assert.equal(evalBusy.allowedSlots, 0);
  assert.equal(evalBusy.wait, true);
  assert.equal(evalBusy.reason, 'active-lock-wait');
});

// why: catches callers mutating the exported RO_ROLES allowlist to grant parallel scaling to mutating roles.
test('RO_ROLES is a frozen read-only facade that cannot be mutated', () => {
  assert.equal(Object.isFrozen(RO_ROLES), true);
  assert.equal(RO_ROLES.size, 5);
  assert.equal(typeof RO_ROLES.has, 'function');
  assert.equal(RO_ROLES.add, undefined);
  assert.equal(RO_ROLES.delete, undefined);
  assert.equal(RO_ROLES.clear, undefined);

  for (const r of ['research', 'review', 'audit', 'eval', 'triage']) {
    assert.equal(RO_ROLES.has(r), true);
  }
  assert.equal(RO_ROLES.has('write'), false);
  assert.equal(RO_ROLES.has('lock'), false);
  assert.equal(Object.isFrozen(hwMod.HW_CONCURRENCY_ROLLBACK_CONFIG), true);
  assert.equal(hwMod.HW_CONCURRENCY_ROLLBACK_CONFIG.rollbackLatchPath, null);
  assert.equal(RO_ROLES.has(''), false);
  assert.equal(RO_ROLES.has(null), false);

  assert.throws(() => {
    RO_ROLES.has = () => true;
  }, TypeError);

  assert.deepEqual(Array.from(RO_ROLES).sort(), ['audit', 'eval', 'research', 'review', 'triage']);
  assert.deepEqual(Array.from(RO_ROLES.values()).sort(), ['audit', 'eval', 'research', 'review', 'triage']);
});

// why: catches relative or traversal SystemRoot values hijacking nvidia-smi resolution on Windows or non-absolute paths on Unix.
test('resolveNvidiaSmiPath rejects relative or traversal SystemRoot and resolves absolute paths only', () => {
  const badRoots = ['.', '.\\evil', 'relative\\win', '\\Windows', 'C:\\Windows\\..\\evil', '', '   '];
  for (const bad of badRoots) {
    const probed = [];
    const badTrim = bad.trim().toLowerCase();
    const found = resolveNvidiaSmiPath({
      platform: 'win32',
      env: { SystemRoot: bad },
      existsSync: (p) => {
        probed.push(p);
        if (badTrim && p.toLowerCase().startsWith(badTrim)) return true;
        return p === 'C:\\Windows\\System32\\nvidia-smi.exe';
      },
    });
    assert.equal(found, 'C:\\Windows\\System32\\nvidia-smi.exe', `failed for SystemRoot=${JSON.stringify(bad)}`);
    assert.ok(probed.every((p) => path.win32.isAbsolute(p)), `non-absolute probe attempted: ${probed.join(', ')}`);
    assert.ok(probed.every((p) => !p.includes('..')), `traversal probe attempted: ${probed.join(', ')}`);
    assert.ok(
      probed.every((p) => !badTrim || !p.toLowerCase().startsWith(`${badTrim}\\`)),
      `bad root probe attempted: ${probed.join(', ')}`
    );
  }

  const nvsmiFallback = resolveNvidiaSmiPath({
    platform: 'win32',
    env: { SystemRoot: 'C:\\Windows' },
    existsSync: (p) => p === 'C:\\Program Files\\NVIDIA Corporation\\NVSMI\\nvidia-smi.exe',
  });
  assert.equal(nvsmiFallback, 'C:\\Program Files\\NVIDIA Corporation\\NVSMI\\nvidia-smi.exe');

  const untrustedCustom = resolveNvidiaSmiPath({
    platform: 'win32',
    env: { SystemRoot: 'D:\\Windows' },
    existsSync: (p) => p === 'D:\\Windows\\System32\\nvidia-smi.exe',
  });
  assert.equal(untrustedCustom, null);

  const unixPath = resolveNvidiaSmiPath({
    platform: 'linux',
    env: {},
    existsSync: (p) => p === '/usr/bin/nvidia-smi',
  });
  assert.equal(unixPath, '/usr/bin/nvidia-smi');

  const unixMissing = resolveNvidiaSmiPath({
    platform: 'linux',
    env: {},
    existsSync: () => false,
  });
  assert.equal(unixMissing, null);
});

// why: catches wrong slot throttling across CPU, free RAM, total RAM, logical threads, and GPU caps including GPU unknown fallback.
test('hardware caps throttle correctly for idle, CPU, RAM, threads, GPU, and unknown GPU', () => {
  assert.equal(MIN_SLOTS, 1);
  assert.equal(MAX_SLOTS, 6);
  assert.equal(SAFE_FALLBACK_SLOTS, 3);
  assert.equal(GPU_UNKNOWN_CAP, 2);
  assert.equal(PROSE_CAP_SHADOW, 3);

  const idle = computeAllowedSlots(BASE_IDLE);
  assert.equal(idle.allowedSlots, 6);
  assert.equal(idle.reason, 'hardware-headroom-full');

  const mod = computeAllowedSlots({ ...BASE_IDLE, cpuPct: 60, freeRamGb: 14, totalRamGb: 64, logicalThreads: 16, role: 'research' });
  assert.equal(mod.allowedSlots, 5);

  const midCpu = computeAllowedSlots({ ...BASE_IDLE, cpuPct: 70, role: 'eval' });
  assert.equal(midCpu.allowedSlots, 4);

  const highCpu = computeAllowedSlots({ ...BASE_IDLE, cpuPct: 85, role: 'audit' });
  assert.equal(highCpu.allowedSlots, 2);
  assert.match(highCpu.reason, /cpu/);

  const critCpu = computeAllowedSlots({ ...BASE_IDLE, cpuPct: 95, role: 'audit' });
  assert.equal(critCpu.allowedSlots, 1);

  const lowRam = computeAllowedSlots({ ...BASE_IDLE, freeRamGb: 2.5, role: 'review' });
  assert.equal(lowRam.allowedSlots, 1);
  assert.match(lowRam.reason, /free-ram/);

  const smallTotalRam = computeAllowedSlots({ ...BASE_IDLE, totalRamGb: 6, freeRamGb: 5, role: 'eval' });
  assert.equal(smallTotalRam.allowedSlots, 2);

  const smallThreads = computeAllowedSlots({ ...BASE_IDLE, logicalThreads: 4, role: 'eval' });
  assert.equal(smallThreads.allowedSlots, 2);

  const gpuBusy = computeAllowedSlots({ ...BASE_IDLE, gpuUtilPct: 92, freeVramGb: 1.8, hasLocalGpuWork: true, role: 'triage' });
  assert.equal(gpuBusy.allowedSlots, 1);

  const gpuMid = computeAllowedSlots({ ...BASE_IDLE, gpuUtilPct: 55, freeVramGb: 10, hasLocalGpuWork: true, role: 'eval' });
  assert.equal(gpuMid.allowedSlots, 4);

  const gpuDesktopGuard = computeAllowedSlots({ ...BASE_IDLE, gpuUtilPct: 92, hasLocalGpuWork: false, role: 'eval' });
  assert.equal(gpuDesktopGuard.allowedSlots, 3);

  const gpuUnknown = computeAllowedSlots({ ...BASE_IDLE, gpuUtilPct: null, freeVramGb: null, hasLocalGpuWork: true, role: 'eval' });
  assert.equal(gpuUnknown.allowedSlots, 2);
  assert.match(gpuUnknown.reason, /gpu-unknown/);
});

// why: catches unknown, typo, empty, or mutating roles bypassing the read-only allowlist and scaling above one serial slot.
test('non-RO, unknown, typo, empty, and non-string roles fail closed to 1', () => {
  for (const role of ['unknown', 'reasearch', 'ro-eval', 'write', 'lock', '', null, undefined, 123]) {
    const res = computeAllowedSlots({ ...BASE_IDLE, role });
    assert.equal(res.allowedSlots, 1, `expected 1 for role=${JSON.stringify(role)}`);
    assert.equal(res.wait, false);
    assert.equal(res.reason, 'non-ro-role-serial-lock');
  }
});

// why: catches probe failure fallback ignoring tighter known hardware, GPU unknown, or kill-switch caps.
test('probe failure fallback stays bounded at <= 3 and respects tighter known caps', () => {
  const genericFail = computeAllowedSlots({
    cpuPct: null,
    freeRamGb: null,
    totalRamGb: null,
    gpuUtilPct: null,
    freeVramGb: null,
    hasLocalGpuWork: false,
    role: 'eval',
    activeLocks: 0,
    probeOk: false,
    logicalThreads: 0,
    maxRoSlots: '',
  });
  assert.equal(genericFail.allowedSlots, 3);
  assert.equal(genericFail.fallback, true);
  assert.equal(genericFail.reason, 'probe-unavailable-bounded-fallback');

  const boundedFail = computeAllowedSlots({
    cpuPct: null,
    freeRamGb: 2.5,
    totalRamGb: 8,
    gpuUtilPct: null,
    freeVramGb: null,
    hasLocalGpuWork: false,
    role: 'eval',
    activeLocks: 0,
    probeOk: false,
    logicalThreads: 2,
    maxRoSlots: '',
  });
  assert.equal(boundedFail.allowedSlots, 1);
  assert.equal(boundedFail.fallback, true);

  const gpuUnknownFail = computeAllowedSlots({
    cpuPct: null,
    freeRamGb: null,
    totalRamGb: null,
    gpuUtilPct: null,
    freeVramGb: null,
    hasLocalGpuWork: true,
    role: 'eval',
    activeLocks: 0,
    probeOk: false,
    logicalThreads: 16,
    maxRoSlots: '',
  });
  assert.equal(gpuUnknownFail.allowedSlots, 2);
  assert.equal(gpuUnknownFail.fallback, true);
});

// why: catches KIT_MAX_RO_SLOTS failing to clamp valid bounds or failing open on non-integer kill-switch values.
test('KIT_MAX_RO_SLOTS clamps valid integers to [1, 6] and fails closed to 3 on invalid values', () => {
  assert.equal(parseEnvMaxRoSlots({}).cap, 6);
  assert.equal(parseEnvMaxRoSlots({}).active, false);
  assert.equal(parseEnvMaxRoSlots({ KIT_MAX_RO_SLOTS: '3' }).cap, 3);
  assert.equal(parseEnvMaxRoSlots({ KIT_MAX_RO_SLOTS: '1' }).cap, 1);
  assert.equal(parseEnvMaxRoSlots({ KIT_MAX_RO_SLOTS: '99' }).cap, 6);
  assert.equal(parseEnvMaxRoSlots({ KIT_MAX_RO_SLOTS: '0' }).cap, 1);
  assert.equal(parseEnvMaxRoSlots({ KIT_MAX_RO_SLOTS: 'bad' }).cap, 3);
  assert.equal(parseEnvMaxRoSlots({ KIT_MAX_RO_SLOTS: 'bad' }).valid, false);
  assert.equal(parseEnvMaxRoSlots({ KIT_MAX_RO_SLOTS: '2.5' }).cap, 3);

  assert.equal(computeAllowedSlots({ ...BASE_IDLE, maxRoSlots: '3' }).allowedSlots, 3);
  assert.equal(computeAllowedSlots({ ...BASE_IDLE, maxRoSlots: '1' }).allowedSlots, 1);
  assert.equal(computeAllowedSlots({ ...BASE_IDLE, maxRoSlots: 'not-a-num' }).allowedSlots, 3);
});

// why: catches empty os.cpus or zero CPU time deltas reporting a fake 0% load instead of failing closed.
test('snapshotCpuTimes and computeCpuDelta fail closed on empty CPUs and zero delta', () => {
  const emptySnap = snapshotCpuTimes([]);
  assert.equal(emptySnap.ok, false);
  assert.equal(emptySnap.cores, 0);

  const sameSnap = { ok: true, idle: 100, total: 200, cores: 8, model: 'test-cpu' };
  const zeroDelta = computeCpuDelta(sameSnap, sameSnap);
  assert.equal(zeroDelta.ok, false);
  assert.equal(zeroDelta.cpuPct, null);
  assert.equal(zeroDelta.error, 'zero-cpu-delta');

  const emptyDelta = computeCpuDelta(emptySnap, emptySnap);
  assert.equal(emptyDelta.ok, false);
  assert.equal(emptyDelta.cpuPct, null);

  const busyDelta = computeCpuDelta(
    { ok: true, idle: 100, total: 200, cores: 8, model: 'test-cpu' },
    { ok: true, idle: 125, total: 300, cores: 8, model: 'test-cpu' }
  );
  assert.equal(busyDelta.ok, true);
  assert.equal(busyDelta.cpuPct, 75);
});

// why: catches formatBootSlotsLine breaking the canonical shadow or live boot telemetry string format.
test('formatBootSlotsLine formats shadow and live boot lines accurately', () => {
  assert.equal(formatBootSlotsLine(6, { shadow: true, proseCap: 3 }), 'SLOTS: ro=6 lock=1 (shadow; prose=3)');
  assert.equal(formatBootSlotsLine(3, { shadow: true, proseCap: 3 }), 'SLOTS: ro=3 lock=1 (shadow; prose=3)');
  assert.equal(formatBootSlotsLine(6, { shadow: false }), 'SLOTS: ro=6 lock=1');
});

// why: catches sync or async hardware probes exceeding the 200ms budget or CLI output drifting from the shadow contract.
test('sync and async hardware probes finish under 200ms and evaluateShadowSlotsSync plus CLI work', async () => {
  const budgetMs = timeLimit(200);
  const syncRes = probeHardwareSync({ includeGpu: false, cpuSampleMs: 40 });
  assert.equal(syncRes.mode, 'sync');
  assert.equal(syncRes.probeOk, true);
  assert.ok(syncRes.probeMs < budgetMs, `sync probe too slow: ${syncRes.probeMs} ms >= ${budgetMs} ms`);
  assert.ok(syncRes.logicalThreads > 0);
  assert.ok(syncRes.totalRamGb > 0);

  const asyncRes = await probeHardware({ sampleMs: 50, includeGpu: false });
  assert.equal(asyncRes.mode, 'async');
  assert.equal(asyncRes.probeOk, true);
  assert.ok(asyncRes.probeMs < budgetMs, `async probe too slow: ${asyncRes.probeMs} ms >= ${budgetMs} ms`);

  const shadowEval = evaluateShadowSlotsSync({ role: 'eval', includeGpu: false, env: {} });
  assert.equal(shadowEval.shadow, true);
  assert.equal(shadowEval.proseCap, 3);
  assert.ok(shadowEval.decision.allowedSlots >= 1 && shadowEval.decision.allowedSlots <= 6);
  assert.match(shadowEval.line, /^SLOTS: ro=[1-6] lock=1 \(shadow; prose=3\)$/);

  const cleanEnv = { ...process.env };
  delete cleanEnv.KIT_MAX_RO_SLOTS;
  const cli = cp.spawnSync(process.execPath, [HW_SCRIPT, '--json', '--role', 'eval'], {
    cwd: REPO_ROOT,
    env: cleanEnv,
    encoding: 'utf8',
    timeout: 5000,
    windowsHide: true,
  });
  assert.equal(cli.status, 0, cli.stderr);
  const parsed = JSON.parse(cli.stdout);
  assert.equal(parsed.shadow, true);
  assert.equal(parsed.proseCap, 3);
  assert.equal(parsed.probe.probeOk, true);
});

// why: catches null, empty string, or higher maxRoSlots bypassing an active KIT_MAX_RO_SLOTS env kill switch.
test('KIT_MAX_RO_SLOTS env kill switch cannot be bypassed by null, empty string, or higher arg', () => {
  const prev = process.env.KIT_MAX_RO_SLOTS;
  try {
    process.env.KIT_MAX_RO_SLOTS = '2';

    const withNull = computeAllowedSlots({ ...BASE_IDLE, maxRoSlots: null });
    assert.equal(withNull.allowedSlots, 2);
    assert.match(withNull.reason, /env-kill-switch/);

    const withEmpty = computeAllowedSlots({ ...BASE_IDLE, maxRoSlots: '' });
    assert.equal(withEmpty.allowedSlots, 2);
    assert.match(withEmpty.reason, /env-kill-switch/);

    const withHigher = computeAllowedSlots({ ...BASE_IDLE, maxRoSlots: '6' });
    assert.equal(withHigher.allowedSlots, 2);
    assert.match(withHigher.reason, /env-kill-switch/);

    const withLower = computeAllowedSlots({ ...BASE_IDLE, maxRoSlots: '1' });
    assert.equal(withLower.allowedSlots, 1);

    const withCleanEnv = computeAllowedSlots({ ...BASE_IDLE, maxRoSlots: '5', env: {} });
    assert.equal(withCleanEnv.allowedSlots, 5);
  } finally {
    if (prev === undefined) delete process.env.KIT_MAX_RO_SLOTS;
    else process.env.KIT_MAX_RO_SLOTS = prev;
  }
});

// why: catches omitted role defaulting to an RO role instead of failing closed to a 1-slot serial lock.
test('omitted role in evaluateShadowSlotsSync and CLI fails closed to 1 serial slot', () => {
  const cleanEnv = { ...process.env };
  delete cleanEnv.KIT_MAX_RO_SLOTS;

  const shadowDefault = evaluateShadowSlotsSync({
    includeGpu: false,
    env: {},
    hardware: {
      probeOk: true,
      cpuPct: 10,
      freeRamGb: 64,
      totalRamGb: 128,
      logicalThreads: 32,
      gpu: { available: false, reason: 'skipped', utilPct: null, freeVramGb: null, totalVramGb: null },
    },
  });
  assert.equal(shadowDefault.decision.allowedSlots, 1);
  assert.equal(shadowDefault.decision.reason, 'non-ro-role-serial-lock');
  assert.equal(shadowDefault.line, 'SLOTS: ro=1 lock=1 (shadow; prose=3)');

  const cliDefault = cp.spawnSync(process.execPath, [HW_SCRIPT, '--json'], {
    cwd: REPO_ROOT,
    env: cleanEnv,
    encoding: 'utf8',
    timeout: 5000,
    windowsHide: true,
  });
  assert.equal(cliDefault.status, 0, cliDefault.stderr);
  const parsedDefault = JSON.parse(cliDefault.stdout);
  assert.equal(parsedDefault.decision.allowedSlots, 1);
  assert.equal(parsedDefault.decision.reason, 'non-ro-role-serial-lock');
});

// why: catches CLI failing open on --flag=value, unparseable active-locks, missing flag values, or unknown flags.
test('CLI supports --flag=value, fails closed on bad active-locks, and exits 2 on invalid flags', () => {
  const cleanEnv = { ...process.env };
  delete cleanEnv.KIT_MAX_RO_SLOTS;

  const lockEq = cp.spawnSync(process.execPath, [HW_SCRIPT, '--json', '--role=eval', '--active-locks=2'], {
    cwd: REPO_ROOT,
    env: cleanEnv,
    encoding: 'utf8',
    timeout: 5000,
    windowsHide: true,
  });
  assert.equal(lockEq.status, 0, lockEq.stderr);
  const lockData = JSON.parse(lockEq.stdout);
  assert.equal(lockData.decision.allowedSlots, 0);
  assert.equal(lockData.decision.wait, true);
  assert.equal(lockData.decision.reason, 'active-lock-wait');
  assert.equal(lockData.line, 'SLOTS: ro=wait lock=1 (shadow; prose=3)');

  const badLock = cp.spawnSync(process.execPath, [HW_SCRIPT, '--json', '--role=eval', '--active-locks=abc'], {
    cwd: REPO_ROOT,
    env: cleanEnv,
    encoding: 'utf8',
    timeout: 5000,
    windowsHide: true,
  });
  assert.equal(badLock.status, 0, badLock.stderr);
  const badLockData = JSON.parse(badLock.stdout);
  assert.equal(badLockData.decision.allowedSlots, 0);
  assert.equal(badLockData.decision.wait, true);
  assert.equal(badLockData.decision.reason, 'invalid-active-locks-wait');

  for (const badArgs of [['--unknown-flag'], ['--active-locks'], ['--role'], ['--json=true'], ['positional']]) {
    const res = cp.spawnSync(process.execPath, [HW_SCRIPT, ...badArgs], {
      cwd: REPO_ROOT,
      env: cleanEnv,
      encoding: 'utf8',
      timeout: 5000,
      windowsHide: true,
    });
    assert.equal(res.status, 2, `expected exit 2 for ${JSON.stringify(badArgs)}, got ${res.status}`);
    assert.equal(res.stderr.trim(), 'invalid-cli-args');
  }
});

// why: catches WSL2 nvidia-smi path missing on Linux and arbitrary Windows SystemRoot paths being trusted.
test('resolveNvidiaSmiPath supports WSL2 path on Linux and rejects non-C:\\Windows SystemRoot', () => {
  const wslFound = resolveNvidiaSmiPath({
    platform: 'linux',
    env: {},
    existsSync: (p) => p === '/usr/lib/wsl/lib/nvidia-smi',
  });
  assert.equal(wslFound, '/usr/lib/wsl/lib/nvidia-smi');

  const untrustedRoots = [
    'D:\\Windows',
    ['C:', 'Users', 'attacker', 'Windows'].join('\\'),
    'C:\\Windows\\..\\evil',
    '.\\evil',
  ];
  for (const badRoot of untrustedRoots) {
    const probed = [];
    const found = resolveNvidiaSmiPath({
      platform: 'win32',
      env: { SystemRoot: badRoot },
      existsSync: (p) => {
        probed.push(p);
        return p.toLowerCase().startsWith(badRoot.toLowerCase());
      },
    });
    assert.equal(found, null, `untrusted SystemRoot ${badRoot} must never be returned`);
    assert.ok(probed.every((p) => !p.includes('..')), `traversal path probed: ${probed.join(', ')}`);
    assert.ok(
      probed.every((p) => !p.toLowerCase().startsWith(badRoot.toLowerCase())),
      `untrusted root probed: ${probed.join(', ')}`
    );
  }
});

// why: catches GPU probe failure modes leaking raw exit codes or failing to cap gpu-unknown in computeAllowedSlots.
test('GPU sync and async probes handle all failure modes deterministically with injected hooks', async () => {
  const mod = hwMod;
  assert.equal(typeof mod.probeGpuSync, 'function');
  assert.equal(typeof mod.probeGpuAsync, 'function');

  const notFoundSync = mod.probeGpuSync({ platform: 'linux', existsSync: () => false });
  assert.equal(notFoundSync.available, false);
  assert.equal(notFoundSync.reason, 'not-found');

  const notFoundAsync = await mod.probeGpuAsync({ platform: 'linux', existsSync: () => false });
  assert.equal(notFoundAsync.available, false);
  assert.equal(notFoundAsync.reason, 'not-found');

  const existLinux = (p) => p === '/usr/bin/nvidia-smi';

  const timeoutSync = mod.probeGpuSync({
    platform: 'linux',
    existsSync: existLinux,
    execFileSync: () => {
      const err = new Error('timed out');
      err.code = 'ETIMEDOUT';
      throw err;
    },
  });
  assert.equal(timeoutSync.available, false);
  assert.equal(timeoutSync.reason, 'timeout');

  const timeoutAsync = await mod.probeGpuAsync({
    platform: 'linux',
    existsSync: existLinux,
    execFile: (_cmd, _args, _opts, cb) => {
      const err = new Error('killed');
      err.killed = true;
      cb(err, '');
      return { killed: true, kill() {} };
    },
  });
  assert.equal(timeoutAsync.available, false);
  assert.equal(timeoutAsync.reason, 'timeout');

  let killCalled = false;
  const deadlineAsync = await mod.probeGpuAsync({
    timeoutMs: 15,
    platform: 'linux',
    existsSync: existLinux,
    execFile: () => ({
      killed: false,
      kill() {
        killCalled = true;
      },
    }),
  });
  assert.equal(deadlineAsync.available, false);
  assert.equal(deadlineAsync.reason, 'deadline-timeout');
  assert.equal(killCalled, true);

  const nanSync = mod.probeGpuSync({
    platform: 'linux',
    existsSync: existLinux,
    execFileSync: () => 'RTX 4090, N/A, 8192, 24576\n',
  });
  assert.equal(nanSync.available, false);
  assert.equal(nanSync.reason, 'nan-reading');

  const exitNonzeroSync = mod.probeGpuSync({
    platform: 'linux',
    existsSync: existLinux,
    execFileSync: () => {
      const err = new Error('failed');
      err.code = 127;
      throw err;
    },
  });
  assert.equal(exitNonzeroSync.available, false);
  assert.equal(exitNonzeroSync.reason, 'exit-nonzero');

  const execErrAsync = await mod.probeGpuAsync({
    platform: 'linux',
    existsSync: existLinux,
    execFile: (_cmd, _args, _opts, cb) => {
      const err = new Error('strange error');
      err.code = 'ECUSTOM_LEAK';
      cb(err, '');
      return { killed: false, kill() {} };
    },
  });
  assert.equal(execErrAsync.available, false);
  assert.equal(execErrAsync.reason, 'exec-error');

  const gpuUnknownDecision = computeAllowedSlots({
    ...BASE_IDLE,
    env: {},
    gpuUtilPct: exitNonzeroSync.utilPct,
    freeVramGb: exitNonzeroSync.freeVramGb,
    hasLocalGpuWork: true,
  });
  assert.equal(gpuUnknownDecision.allowedSlots, GPU_UNKNOWN_CAP);
  assert.match(gpuUnknownDecision.reason, /gpu-unknown/);
});

// why: catches guard-clause precedence regressions when probe failure combines with locks, roles, or kill switches.
test('computeAllowedSlots enforces strict guard-clause precedence table', () => {
  const cases = [
    {
      name: 'probeOk false + maxRoSlots 1',
      input: { ...BASE_IDLE, env: {}, probeOk: false, maxRoSlots: '1' },
      slots: 1,
      wait: false,
      reason: 'probe-unavailable-bounded-fallback',
    },
    {
      name: 'probeOk false + invalid maxRoSlots',
      input: { ...BASE_IDLE, env: {}, probeOk: false, maxRoSlots: 'bad' },
      slots: 3,
      wait: false,
      reason: 'probe-unavailable-bounded-fallback',
    },
    {
      name: 'probeOk false + non-RO role',
      input: { ...BASE_IDLE, env: {}, probeOk: false, role: 'write' },
      slots: 1,
      wait: false,
      reason: 'non-ro-role-serial-lock',
    },
    {
      name: 'probeOk false + activeLocks 1',
      input: { ...BASE_IDLE, env: {}, probeOk: false, activeLocks: 1 },
      slots: 0,
      wait: true,
      reason: 'active-lock-wait',
    },
    {
      name: 'probeOk false + invalid activeLocks',
      input: { ...BASE_IDLE, env: {}, probeOk: false, activeLocks: null },
      slots: 0,
      wait: true,
      reason: 'invalid-active-locks-wait',
    },
    {
      name: 'invalid activeLocks + non-RO role',
      input: { ...BASE_IDLE, env: {}, activeLocks: 'bad', role: 'write' },
      slots: 0,
      wait: true,
      reason: 'invalid-active-locks-wait',
    },
    {
      name: 'probeOk false + env kill switch 1 + higher maxRoSlots 6',
      input: { ...BASE_IDLE, env: { KIT_MAX_RO_SLOTS: '1' }, probeOk: false, maxRoSlots: '6' },
      slots: 1,
      wait: false,
      reason: 'probe-unavailable-bounded-fallback',
    },
  ];
  for (const c of cases) {
    const res = computeAllowedSlots(c.input);
    assert.equal(res.allowedSlots, c.slots, c.name);
    assert.equal(res.wait, c.wait, c.name);
    assert.equal(res.reason, c.reason, c.name);
  }
});

// why: catches off-by-one threshold regressions at exact CPU, free RAM, and GPU cutoff boundaries.
test('computeAllowedSlots respects exact edge-1, edge, and edge+1 cutoff triples', () => {
  const cpuTriples = [
    [49, 6], [50, 5], [51, 5],
    [64, 5], [65, 4], [66, 4],
    [79, 4], [80, 2], [81, 2],
    [89, 2], [90, 1], [91, 1],
  ];
  for (const [cpuPct, expected] of cpuTriples) {
    assert.equal(computeAllowedSlots({ ...BASE_IDLE, env: {}, cpuPct }).allowedSlots, expected, `cpuPct=${cpuPct}`);
  }

  const ramTriples = [
    [2.9, 1], [3.0, 2], [3.1, 2],
    [3.9, 2], [4.0, 3], [4.1, 3],
    [7.9, 3], [8.0, 4], [8.1, 4],
    [11.9, 4], [12.0, 5], [12.1, 5],
    [15.9, 5], [16.0, 6], [16.1, 6],
  ];
  for (const [freeRamGb, expected] of ramTriples) {
    assert.equal(computeAllowedSlots({ ...BASE_IDLE, env: {}, freeRamGb }).allowedSlots, expected, `freeRamGb=${freeRamGb}`);
  }

  const gpuTriples = [
    [49, 6], [50, 4], [51, 4],
    [69, 4], [70, 2], [71, 2],
    [84, 2], [85, 1], [86, 1],
  ];
  for (const [gpuUtilPct, expected] of gpuTriples) {
    assert.equal(
      computeAllowedSlots({ ...BASE_IDLE, env: {}, hasLocalGpuWork: true, gpuUtilPct, freeVramGb: 16 }).allowedSlots,
      expected,
      `gpuUtilPct=${gpuUtilPct}`
    );
  }

  assert.equal(
    computeAllowedSlots({ ...BASE_IDLE, env: {}, maxRoSlots: '0x6' }).allowedSlots,
    SAFE_FALLBACK_SLOTS,
    'non-decimal maxRoSlots=0x6 fails closed to fallback cap'
  );
  assert.equal(
    computeAllowedSlots({ ...BASE_IDLE, env: { KIT_MAX_RO_SLOTS: '2' }, cpuPct: 49, maxRoSlots: '6' }).allowedSlots,
    2,
    'env kill switch caps below cpuPct=49 headroom cutoff'
  );
});

// why: catches computeCpuDelta misreporting negative deltas, idle > total, or core-count mismatches.
test('computeCpuDelta handles negative delta, idle > total, and core-count mismatch', () => {
  const neg = computeCpuDelta(
    { ok: true, idle: 100, total: 300, cores: 8, model: 'test-cpu' },
    { ok: true, idle: 120, total: 200, cores: 8, model: 'test-cpu' }
  );
  assert.equal(neg.ok, false);
  assert.equal(neg.cpuPct, null);

  const idleOverTotal = computeCpuDelta(
    { ok: true, idle: 100, total: 200, cores: 8, model: 'test-cpu' },
    { ok: true, idle: 250, total: 300, cores: 8, model: 'test-cpu' }
  );
  assert.equal(idleOverTotal.ok, true);
  assert.equal(idleOverTotal.cpuPct, 0);

  const mismatch = computeCpuDelta(
    { ok: true, idle: 100, total: 200, cores: 8, model: 'test-cpu' },
    { ok: true, idle: 125, total: 300, cores: 4, model: 'test-cpu' }
  );
  assert.equal(mismatch.ok, false);
  assert.equal(mismatch.cpuPct, null);
  assert.equal(mismatch.error, 'core-count-mismatch');
});

// why: catches parseEnvMaxRoSlots edge-case regressions across whitespace, negatives, scientific/hex, and floats.
test('parseEnvMaxRoSlots edge table covers empty, whitespace, negatives, non-decimal, numeric, and float', () => {
  assert.deepEqual(parseEnvMaxRoSlots({ KIT_MAX_RO_SLOTS: '' }), { cap: 6, active: false, valid: true, raw: null });
  assert.deepEqual(parseEnvMaxRoSlots({ KIT_MAX_RO_SLOTS: ' 3 ' }), { cap: 3, active: true, valid: true, raw: '3' });
  assert.deepEqual(parseEnvMaxRoSlots({ KIT_MAX_RO_SLOTS: '-1' }), { cap: 1, active: true, valid: true, raw: '-1' });
  assert.deepEqual(parseEnvMaxRoSlots({ KIT_MAX_RO_SLOTS: 3 }), { cap: 3, active: true, valid: true, raw: '3' });

  for (const bad of ['1e1', '0x3', '3abc', '2.5']) {
    const parsed = parseEnvMaxRoSlots({ KIT_MAX_RO_SLOTS: bad });
    assert.equal(parsed.cap, SAFE_FALLBACK_SLOTS, bad);
    assert.equal(parsed.valid, false, bad);
    assert.equal(parsed.active, true, bad);
  }
});

// why: catches sync/async probe key drift or formatBootSlotsLine printing ro=0 when waiting.
test('probeHardware and probeHardwareSync share identical keys and formatBootSlotsLine prints ro=wait when waiting', async () => {
  const syncRes = probeHardwareSync({ includeGpu: false, cpuSampleMs: 25 });
  const asyncRes = await probeHardware({ includeGpu: false, sampleMs: 25 });
  assert.deepEqual(Object.keys(syncRes).sort(), Object.keys(asyncRes).sort());
  assert.equal(syncRes.probeOk, true);
  assert.equal(asyncRes.probeOk, true);

  assert.equal(
    formatBootSlotsLine(0, { shadow: true, proseCap: 3, wait: true }),
    'SLOTS: ro=wait lock=1 (shadow; prose=3)'
  );
  assert.equal(
    formatBootSlotsLine(0, { shadow: false, wait: true }),
    'SLOTS: ro=wait lock=1'
  );

  const waitEval = evaluateShadowSlotsSync({
    role: 'eval',
    activeLocks: 1,
    env: {},
    hardware: {
      probeOk: true,
      cpuPct: 10,
      freeRamGb: 64,
      totalRamGb: 128,
      logicalThreads: 32,
      gpu: { available: false, reason: 'skipped', utilPct: null, freeVramGb: null, totalVramGb: null },
    },
  });
  assert.equal(waitEval.decision.allowedSlots, 0);
  assert.equal(waitEval.decision.wait, true);
  assert.equal(waitEval.line, 'SLOTS: ro=wait lock=1 (shadow; prose=3)');
});
