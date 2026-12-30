import { test, timeLimit } from './harness.mjs';
import assert from 'node:assert/strict';
import cp from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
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
  assert.equal(RO_ROLES.has(''), false);
  assert.equal(RO_ROLES.has(null), false);

  assert.throws(() => {
    RO_ROLES.has = () => true;
  }, TypeError);

  const copy = Array.from(RO_ROLES);
  copy.push('write');
  assert.equal(RO_ROLES.has('write'), false);
  assert.equal(RO_ROLES.size, 5);
});

// why: catches relative or traversal SystemRoot values hijacking nvidia-smi resolution on Windows or non-absolute paths on Unix.
test('resolveNvidiaSmiPath rejects relative or traversal SystemRoot and resolves absolute paths only', () => {
  const badRoots = ['.', '.\\evil', 'relative\\win', '\\Windows', 'C:\\Windows\\..\\evil', '', '   '];
  for (const bad of badRoots) {
    const probed = [];
    const found = resolveNvidiaSmiPath({
      platform: 'win32',
      env: { SystemRoot: bad },
      existsSync: (p) => {
        probed.push(p);
        return p === 'C:\\Windows\\System32\\nvidia-smi.exe';
      },
    });
    assert.equal(found, 'C:\\Windows\\System32\\nvidia-smi.exe', `failed for SystemRoot=${JSON.stringify(bad)}`);
    assert.ok(probed.every((p) => path.win32.isAbsolute(p)), `non-absolute probe attempted: ${probed.join(', ')}`);
  }

  const nvsmiFallback = resolveNvidiaSmiPath({
    platform: 'win32',
    env: { SystemRoot: 'C:\\Windows' },
    existsSync: (p) => p === 'C:\\Program Files\\NVIDIA Corporation\\NVSMI\\nvidia-smi.exe',
  });
  assert.equal(nvsmiFallback, 'C:\\Program Files\\NVIDIA Corporation\\NVSMI\\nvidia-smi.exe');

  const custom = resolveNvidiaSmiPath({
    platform: 'win32',
    env: { SystemRoot: 'D:\\Windows' },
    existsSync: (p) => p === 'D:\\Windows\\System32\\nvidia-smi.exe',
  });
  assert.equal(custom, 'D:\\Windows\\System32\\nvidia-smi.exe');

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
  const syncRes = probeHardwareSync({ gpuTimeoutMs: 150, includeGpu: true, cpuSampleMs: 40 });
  assert.equal(syncRes.mode, 'sync');
  assert.equal(syncRes.probeOk, true);
  assert.ok(syncRes.probeMs < budgetMs, `sync probe too slow: ${syncRes.probeMs} ms >= ${budgetMs} ms`);
  assert.ok(syncRes.logicalThreads > 0);
  assert.ok(syncRes.totalRamGb > 0);

  const asyncRes = await probeHardware({ sampleMs: 50, gpuTimeoutMs: 150, includeGpu: true });
  assert.equal(asyncRes.mode, 'async');
  assert.equal(asyncRes.probeOk, true);
  assert.ok(asyncRes.probeMs < budgetMs, `async probe too slow: ${asyncRes.probeMs} ms >= ${budgetMs} ms`);

  const shadowEval = evaluateShadowSlotsSync();
  assert.equal(shadowEval.shadow, true);
  assert.equal(shadowEval.proseCap, 3);
  assert.ok(shadowEval.decision.allowedSlots >= 1 && shadowEval.decision.allowedSlots <= 6);
  assert.match(shadowEval.line, /^SLOTS: ro=[1-6] lock=1 \(shadow; prose=3\)$/);

  const cli = cp.spawnSync(process.execPath, [HW_SCRIPT, '--json'], {
    cwd: REPO_ROOT,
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
