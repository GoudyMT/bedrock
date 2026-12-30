#!/usr/bin/env node
/**
 * Hardware-Aware Dynamic Agent Concurrency Governor (1..6 slots)
 * Pure Node, $0, zero dependencies, <200ms sync & async probes.
 * Shadow trial mode (prose cap stays 3 by default).
 */
import cp from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { fileURLToPath } from 'node:url';

export const MIN_SLOTS = 1;
export const MAX_SLOTS = 6;
export const SAFE_FALLBACK_SLOTS = 3;
export const GPU_UNKNOWN_CAP = 2;
export const PROSE_CAP_SHADOW = 3;
export const HW_CONCURRENCY_ROLLBACK_CONFIG = Object.freeze({
  rollbackLatchPath: null,
});

// Explicit allowlist of read-only roles wrapped behind a frozen read-only facade
// so callers cannot mutate the underlying Set via .add()/.delete()/.clear().
const _RO_ROLES_SET = new Set(['research', 'review', 'audit', 'eval', 'triage']);
export const RO_ROLES = Object.freeze({
  has(role) {
    return typeof role === 'string' && _RO_ROLES_SET.has(role);
  },
  get size() {
    return _RO_ROLES_SET.size;
  },
  values() {
    return Array.from(_RO_ROLES_SET).values();
  },
  [Symbol.iterator]() {
    return Array.from(_RO_ROLES_SET)[Symbol.iterator]();
  },
});

const SLEEP_ARR = typeof SharedArrayBuffer === 'function'
  ? new Int32Array(new SharedArrayBuffer(4))
  : null;

// Safe nvidia-smi resolution: uses fixed Windows system candidates and fixed absolute paths on Unix/WSL2.
export function resolveNvidiaSmiPath({
  platform = process.platform,
  existsSync = fs.existsSync,
} = {}) {
  if (platform === 'win32') {
    const candidates = [
      'C:\\Windows\\System32\\nvidia-smi.exe',
      'C:\\Program Files\\NVIDIA Corporation\\NVSMI\\nvidia-smi.exe',
    ];
    for (const p of candidates) {
      if (!path.win32.isAbsolute(p)) continue;
      if (platform === process.platform && !path.isAbsolute(p)) continue;
      try {
        if (existsSync(p)) return p;
      } catch {
        // ignore stat errors
      }
    }
    return null;
  }
  const unixCandidates = [
    '/usr/bin/nvidia-smi',
    '/usr/local/bin/nvidia-smi',
    '/opt/nvidia/bin/nvidia-smi',
    '/usr/lib/wsl/lib/nvidia-smi',
  ];
  for (const p of unixCandidates) {
    if (!path.posix.isAbsolute(p)) continue;
    try {
      if (existsSync(p)) return p;
    } catch {
      // ignore stat errors
    }
  }
  return null;
}

// KIT_MAX_RO_SLOTS kill switch parser (fail-closed to SAFE_FALLBACK_SLOTS on invalid values).
export function parseEnvMaxRoSlots(env = process.env) {
  const raw = env && env.KIT_MAX_RO_SLOTS;
  if (raw === undefined || raw === null || String(raw).trim() === '') {
    return { cap: MAX_SLOTS, active: false, valid: true, raw: null };
  }
  const str = String(raw).trim();
  if (!/^-?\d+$/.test(str)) {
    return { cap: SAFE_FALLBACK_SLOTS, active: true, valid: false, raw: str };
  }
  const n = Number(str);
  if (!Number.isFinite(n) || !Number.isInteger(n)) {
    return { cap: SAFE_FALLBACK_SLOTS, active: true, valid: false, raw: str };
  }
  const clamped = Math.max(MIN_SLOTS, Math.min(MAX_SLOTS, n));
  return { cap: clamped, active: true, valid: true, raw: str };
}

// Strict activeLocks parser: rejects null, arrays ([]/[0]), objects, booleans, empty strings, NaN, Infinity, negatives, floats.
export function parseActiveLocks(val) {
  if (val === undefined) return { valid: true, count: 0 };
  if (val === null || Array.isArray(val)) {
    return { valid: false, count: null };
  }
  if (typeof val !== 'number' && typeof val !== 'string') {
    return { valid: false, count: null };
  }
  if (typeof val === 'string' && val.trim() === '') {
    return { valid: false, count: null };
  }
  const n = Number(val);
  if (!Number.isFinite(n) || n < 0 || !Number.isInteger(n)) {
    return { valid: false, count: null };
  }
  return { valid: true, count: n };
}

export function snapshotCpuTimes(cpusOverride = null) {
  const cpus = Array.isArray(cpusOverride) ? cpusOverride : os.cpus();
  if (!Array.isArray(cpus) || cpus.length === 0) {
    return { ok: false, idle: 0, total: 0, cores: 0, model: 'unknown' };
  }
  let idle = 0;
  let total = 0;
  for (const cpu of cpus) {
    const t = cpu && cpu.times;
    if (!t) continue;
    idle += t.idle || 0;
    total += (t.user || 0) + (t.nice || 0) + (t.sys || 0) + (t.idle || 0) + (t.irq || 0);
  }
  return { ok: total > 0, idle, total, cores: cpus.length, model: cpus[0]?.model || 'unknown' };
}

// Pure delta computation: empty cpus, core-count mismatch, or totalDelta <= 0 -> ok: false, cpuPct: null (never fake 0%).
export function computeCpuDelta(a, b) {
  if (!a || !b || !a.ok || !b.ok || b.cores <= 0) {
    return { ok: false, cpuPct: null, cores: b?.cores || 0, model: b?.model || 'unknown', error: 'no-cpus' };
  }
  if (a.cores !== b.cores) {
    return { ok: false, cpuPct: null, cores: b.cores, model: b.model, error: 'core-count-mismatch' };
  }
  const idleDelta = b.idle - a.idle;
  const totalDelta = b.total - a.total;
  if (!Number.isFinite(totalDelta) || totalDelta <= 0) {
    return { ok: false, cpuPct: null, cores: b.cores, model: b.model, error: 'zero-cpu-delta' };
  }
  const cpuPct = Number(Math.max(0, Math.min(100, (1 - idleDelta / totalDelta) * 100)).toFixed(1));
  return { ok: true, cpuPct, cores: b.cores, model: b.model };
}

function sampleCpuPctAsync(sampleMs = 50) {
  return new Promise((resolve) => {
    try {
      const a = snapshotCpuTimes();
      if (!a.ok) {
        resolve({ ok: false, cpuPct: null, cores: 0, model: 'unknown', error: 'no-cpus' });
        return;
      }
      setTimeout(() => {
        try {
          const b = snapshotCpuTimes();
          resolve(computeCpuDelta(a, b));
        } catch (err) {
          resolve({ ok: false, cpuPct: null, cores: 0, model: 'unknown', error: String(err.message || err) });
        }
      }, sampleMs);
    } catch (err) {
      resolve({ ok: false, cpuPct: null, cores: 0, model: 'unknown', error: String(err.message || err) });
    }
  });
}

function unavailableGpu(reason, latencyMs = 0) {
  return {
    available: false,
    reason,
    latencyMs,
    name: null,
    utilPct: null,
    freeVramGb: null,
    totalVramGb: null,
  };
}

function parseNvidiaSmiOutput(stdout, latencyMs) {
  const line = String(stdout || '').trim().split(/\r?\n/)[0] || '';
  const parts = line.split(',').map((s) => s.trim());
  if (parts.length < 4) {
    return unavailableGpu('parse-error', latencyMs);
  }
  const utilPct = Number(parts[1]);
  const freeMb = Number(parts[2]);
  const totalMb = Number(parts[3]);
  if (!Number.isFinite(utilPct) || !Number.isFinite(freeMb) || !Number.isFinite(totalMb)) {
    return {
      available: false,
      reason: 'nan-reading',
      latencyMs,
      name: parts[0] || null,
      utilPct: null,
      freeVramGb: null,
      totalVramGb: null,
    };
  }
  return {
    available: true,
    reason: 'ok',
    latencyMs,
    name: parts[0],
    utilPct: Number(utilPct.toFixed(1)),
    freeVramGb: Number((freeMb / 1024).toFixed(2)),
    totalVramGb: Number((totalMb / 1024).toFixed(2)),
  };
}

const ALLOWED_GPU_ERR_CODES = new Set(['ENOENT', 'EACCES', 'ETIMEDOUT']);

function classifyGpuExecError(err) {
  if (!err) return 'exec-error';
  if (err.killed || err.code === 'ETIMEDOUT') return 'timeout';
  if (typeof err.code === 'number') return 'exit-nonzero';
  if (typeof err.code === 'string' && ALLOWED_GPU_ERR_CODES.has(err.code)) return err.code;
  return 'exec-error';
}

// SIGKILL + outer Promise.race deadline timer + safe absolute path resolution.
export function probeGpuAsync(arg = {}) {
  const {
    timeoutMs = 150,
    platform = process.platform,
    env = process.env,
    existsSync = fs.existsSync,
    execFile = cp.execFile,
  } = typeof arg === 'number' ? { timeoutMs: arg } : (arg || {});

  const smiPath = resolveNvidiaSmiPath({ platform, env, existsSync });
  if (!smiPath) {
    return Promise.resolve(unavailableGpu('not-found', 0));
  }
  const t0 = performance.now();
  let child = null;
  let timer = null;

  const execPromise = new Promise((resolve) => {
    try {
      child = execFile(
        smiPath,
        ['--query-gpu=name,utilization.gpu,memory.free,memory.total', '--format=csv,noheader,nounits'],
        { encoding: 'utf8', timeout: timeoutMs, killSignal: 'SIGKILL', windowsHide: true, shell: false },
        (err, stdout) => {
          const latencyMs = Number((performance.now() - t0).toFixed(1));
          if (err) {
            resolve(unavailableGpu(classifyGpuExecError(err), latencyMs));
            return;
          }
          resolve(parseNvidiaSmiOutput(stdout, latencyMs));
        }
      );
    } catch (err) {
      resolve(unavailableGpu(classifyGpuExecError(err), Number((performance.now() - t0).toFixed(1))));
    }
  });

  const deadlinePromise = new Promise((resolve) => {
    timer = setTimeout(() => {
      try {
        if (child && !child.killed) child.kill('SIGKILL');
      } catch {
        // ignore kill error
      }
      resolve(unavailableGpu('deadline-timeout', Number((performance.now() - t0).toFixed(1))));
    }, timeoutMs + 25);
  });

  return Promise.race([execPromise, deadlinePromise]).finally(() => {
    if (timer) clearTimeout(timer);
  });
}

export function probeGpuSync(arg = {}) {
  const {
    timeoutMs = 150,
    platform = process.platform,
    env = process.env,
    existsSync = fs.existsSync,
    execFileSync = cp.execFileSync,
  } = typeof arg === 'number' ? { timeoutMs: arg } : (arg || {});

  const smiPath = resolveNvidiaSmiPath({ platform, env, existsSync });
  if (!smiPath) return unavailableGpu('not-found', 0);
  const t0 = performance.now();
  try {
    const stdout = execFileSync(
      smiPath,
      ['--query-gpu=name,utilization.gpu,memory.free,memory.total', '--format=csv,noheader,nounits'],
      { encoding: 'utf8', timeout: timeoutMs, killSignal: 'SIGKILL', windowsHide: true, shell: false, stdio: ['ignore', 'pipe', 'ignore'] }
    );
    return parseNvidiaSmiOutput(stdout, Number((performance.now() - t0).toFixed(1)));
  } catch (err) {
    const latencyMs = Number((performance.now() - t0).toFixed(1));
    return unavailableGpu(classifyGpuExecError(err), latencyMs);
  }
}

function readMemoryStats() {
  try {
    const totalRamGb = Number((os.totalmem() / 1073741824).toFixed(2));
    const freeRamGb = Number((os.freemem() / 1073741824).toFixed(2));
    const memOk = Number.isFinite(totalRamGb) && Number.isFinite(freeRamGb) && totalRamGb > 0;
    return { memOk, totalRamGb, freeRamGb };
  } catch {
    return { memOk: false, totalRamGb: null, freeRamGb: null };
  }
}

export async function probeHardware({
  sampleMs = 50,
  gpuTimeoutMs = 150,
  includeGpu = true,
  platform = process.platform,
  env = process.env,
  existsSync = fs.existsSync,
  execFile = cp.execFile,
} = {}) {
  const t0 = performance.now();
  const [cpuRes, gpuRes] = await Promise.all([
    sampleCpuPctAsync(sampleMs),
    includeGpu
      ? probeGpuAsync({ timeoutMs: gpuTimeoutMs, platform, env, existsSync, execFile })
      : Promise.resolve(unavailableGpu('skipped', 0)),
  ]);
  const { memOk, totalRamGb, freeRamGb } = readMemoryStats();
  const probeMs = Number((performance.now() - t0).toFixed(1));
  return {
    probeOk: Boolean(cpuRes.ok && memOk),
    probeMs,
    mode: 'async',
    platform: process.platform,
    arch: process.arch,
    logicalThreads: cpuRes.cores,
    cpuModel: cpuRes.model,
    cpuPct: cpuRes.cpuPct,
    totalRamGb,
    freeRamGb,
    gpu: gpuRes,
  };
}

// Fast synchronous probe using live CPU-time delta consistently across all platforms.
export function probeHardwareSync({
  gpuTimeoutMs = 150,
  includeGpu = true,
  cpuSampleMs = 40,
  platform = process.platform,
  env = process.env,
  existsSync = fs.existsSync,
  execFileSync = cp.execFileSync,
} = {}) {
  const t0 = performance.now();
  const snapA = snapshotCpuTimes();
  const gpuRes = includeGpu
    ? probeGpuSync({ timeoutMs: gpuTimeoutMs, platform, env, existsSync, execFileSync })
    : unavailableGpu('skipped', 0);

  let cpuRes;
  if (!snapA.ok) {
    cpuRes = { ok: false, cpuPct: null, cores: 0, model: 'unknown', error: 'no-cpus' };
  } else {
    let snapB = snapshotCpuTimes();
    cpuRes = computeCpuDelta(snapA, snapB);
    if (!cpuRes.ok && cpuSampleMs > 0 && SLEEP_ARR) {
      try {
        Atomics.wait(SLEEP_ARR, 0, 0, cpuSampleMs);
        snapB = snapshotCpuTimes();
        cpuRes = computeCpuDelta(snapA, snapB);
      } catch {
        // leave cpuRes as fail-closed ok: false
      }
    }
  }

  const { memOk, totalRamGb, freeRamGb } = readMemoryStats();
  const probeMs = Number((performance.now() - t0).toFixed(1));
  return {
    probeOk: Boolean(cpuRes.ok && memOk),
    probeMs,
    mode: 'sync',
    platform: process.platform,
    arch: process.arch,
    logicalThreads: cpuRes.cores,
    cpuModel: cpuRes.model,
    cpuPct: cpuRes.cpuPct,
    totalRamGb,
    freeRamGb,
    gpu: gpuRes,
  };
}

/**
 * Compute allowed RO concurrency slots (1..6), or allowedSlots: 0 as the wait sentinel when wait === true.
 */
export function computeAllowedSlots({
  cpuPct = null,
  freeRamGb = null,
  totalRamGb = null,
  gpuUtilPct = null,
  freeVramGb = null,
  hasLocalGpuWork = false,
  role = '',
  activeLocks = 0,
  probeOk = true,
  logicalThreads = 0,
  maxRoSlots = undefined,
  env = process.env,
} = {}) {
  // Invariant 1: Fail-closed on invalid/non-finite/null/array activeLocks and return allowedSlots: 0 (wait sentinel) when activeLocks >= 1.
  const lockState = parseActiveLocks(activeLocks);
  if (!lockState.valid) {
    return {
      allowedSlots: 0,
      wait: true,
      reason: 'invalid-active-locks-wait',
      fallback: true,
      caps: { activeLock: 0 },
    };
  }
  if (lockState.count >= 1) {
    return {
      allowedSlots: 0,
      wait: true,
      reason: 'active-lock-wait',
      fallback: false,
      caps: { activeLock: 0 },
    };
  }

  // Invariant 2: Explicit RO allowlist; every unknown/mutating/typo/empty role is capped at 1 serial slot.
  const normRole = typeof role === 'string' ? role.trim().toLowerCase() : '';
  if (!RO_ROLES.has(normRole)) {
    return {
      allowedSlots: 1,
      wait: false,
      reason: 'non-ro-role-serial-lock',
      fallback: false,
      caps: { roleLock: 1 },
    };
  }

  // Invariant 4 (Kill Switch): KIT_MAX_RO_SLOTS can only lower the cap and can never be bypassed via null, '', or a higher arg.
  const processEnvCap = parseEnvMaxRoSlots(env);
  const hasExplicitArg = maxRoSlots != null && String(maxRoSlots).trim() !== '';
  let envCapInfo;
  if (hasExplicitArg) {
    const argCapInfo = parseEnvMaxRoSlots({ KIT_MAX_RO_SLOTS: maxRoSlots });
    if (processEnvCap.active) {
      envCapInfo = {
        cap: Math.min(argCapInfo.cap, processEnvCap.cap),
        active: true,
        valid: argCapInfo.valid && processEnvCap.valid,
        raw: processEnvCap.cap <= argCapInfo.cap ? processEnvCap.raw : argCapInfo.raw,
      };
    } else {
      envCapInfo = argCapInfo;
    }
  } else {
    envCapInfo = processEnvCap;
  }
  const envCap = envCapInfo.cap;

  const coreCap = Number.isFinite(logicalThreads) && logicalThreads > 0
    ? Math.max(MIN_SLOTS, Math.min(MAX_SLOTS, Math.floor(logicalThreads / 2)))
    : MAX_SLOTS;

  let ramCap = MAX_SLOTS;
  if (Number.isFinite(freeRamGb)) {
    if (freeRamGb < 3.0) ramCap = 1;
    else if (freeRamGb < 4.0) ramCap = 2;
    else if (freeRamGb < 8.0) ramCap = 3;
    else if (freeRamGb < 12.0) ramCap = 4;
    else if (freeRamGb < 16.0) ramCap = 5;
  }

  let totalRamCap = MAX_SLOTS;
  if (Number.isFinite(totalRamGb) && totalRamGb > 0) {
    if (totalRamGb < 8) totalRamCap = 2;
    else if (totalRamGb < 16) totalRamCap = 4;
  }

  // Invariant 3 (GPU Unknown Cap): When hasLocalGpuWork is true and GPU probe failed/missing, cap at GPU_UNKNOWN_CAP (2).
  let gpuCap = MAX_SLOTS;
  let gpuUnknown = false;
  const hasGpuUtil = Number.isFinite(gpuUtilPct);
  const hasFreeVram = Number.isFinite(freeVramGb);
  if (hasLocalGpuWork) {
    if (!hasGpuUtil && !hasFreeVram) {
      gpuCap = GPU_UNKNOWN_CAP;
      gpuUnknown = true;
    } else if ((hasGpuUtil && gpuUtilPct >= 85) || (hasFreeVram && freeVramGb < 2.0)) {
      gpuCap = 1;
    } else if ((hasGpuUtil && gpuUtilPct >= 70) || (hasFreeVram && freeVramGb < 4.0)) {
      gpuCap = 2;
    } else if (hasGpuUtil && gpuUtilPct >= 50) {
      gpuCap = 4;
    }
  } else if (hasGpuUtil && gpuUtilPct >= 90) {
    gpuCap = 3;
  }

  // Invariant 3 (Bounded Fallback): Probe failure fallback is STILL bounded by known caps.
  if (!probeOk || !Number.isFinite(cpuPct) || !Number.isFinite(freeRamGb)) {
    const boundedFallback = Math.max(
      MIN_SLOTS,
      Math.min(SAFE_FALLBACK_SLOTS, coreCap, ramCap, totalRamCap, gpuCap, envCap)
    );
    return {
      allowedSlots: boundedFallback,
      wait: false,
      reason: 'probe-unavailable-bounded-fallback',
      fallback: true,
      caps: { fallback: SAFE_FALLBACK_SLOTS, coreCap, ramCap, totalRamCap, gpuCap, envCap },
    };
  }

  let cpuCap = MAX_SLOTS;
  if (cpuPct >= 90) cpuCap = 1;
  else if (cpuPct >= 80) cpuCap = 2;
  else if (cpuPct >= 65) cpuCap = 4;
  else if (cpuPct >= 50) cpuCap = 5;

  const allowedSlots = Math.max(
    MIN_SLOTS,
    Math.min(MAX_SLOTS, coreCap, cpuCap, ramCap, totalRamCap, gpuCap, envCap)
  );

  const limiting = [];
  if (coreCap === allowedSlots && coreCap < MAX_SLOTS) limiting.push('cores');
  if (cpuCap === allowedSlots && cpuCap < MAX_SLOTS) limiting.push('cpu');
  if (ramCap === allowedSlots && ramCap < MAX_SLOTS) limiting.push('free-ram');
  if (totalRamCap === allowedSlots && totalRamCap < MAX_SLOTS) limiting.push('total-ram');
  if (gpuCap === allowedSlots && gpuCap < MAX_SLOTS) limiting.push(gpuUnknown ? 'gpu-unknown' : 'gpu');
  if (envCap === allowedSlots && envCapInfo.active && envCap < MAX_SLOTS) limiting.push('env-kill-switch');

  return {
    allowedSlots,
    wait: false,
    reason: limiting.length > 0 ? `throttled-by-${limiting.join('+')}` : 'hardware-headroom-full',
    fallback: false,
    caps: { coreCap, cpuCap, ramCap, totalRamCap, gpuCap, envCap },
  };
}

export function formatBootSlotsLine(roSlots, { shadow = true, proseCap = PROSE_CAP_SHADOW, wait = false } = {}) {
  const roLabel = wait === true ? 'wait' : roSlots;
  return shadow
    ? `SLOTS: ro=${roLabel} lock=1 (shadow; prose=${proseCap})`
    : `SLOTS: ro=${roLabel} lock=1`;
}

// Convenience helper for shadow boot telemetry (keeps prose cap at 3; omits role -> fail-closed serial lock 1).
export function evaluateShadowSlotsSync({
  role = '',
  activeLocks = 0,
  hasLocalGpuWork = false,
  gpuTimeoutMs = 150,
  includeGpu = true,
  cpuSampleMs = 40,
  shadow = true,
  proseCap = PROSE_CAP_SHADOW,
  maxRoSlots = undefined,
  env = process.env,
  hardware = null,
  existsSync = fs.existsSync,
  execFileSync = cp.execFileSync,
} = {}) {
  const probe = hardware && typeof hardware === 'object'
    ? hardware
    : probeHardwareSync({ gpuTimeoutMs, includeGpu, cpuSampleMs, env, existsSync, execFileSync });
  const decision = computeAllowedSlots({
    cpuPct: probe.cpuPct,
    freeRamGb: probe.freeRamGb,
    totalRamGb: probe.totalRamGb,
    gpuUtilPct: probe.gpu ? probe.gpu.utilPct : null,
    freeVramGb: probe.gpu ? probe.gpu.freeVramGb : null,
    hasLocalGpuWork,
    role,
    activeLocks,
    probeOk: probe.probeOk,
    logicalThreads: probe.logicalThreads,
    maxRoSlots,
    env,
  });
  const line = formatBootSlotsLine(decision.allowedSlots, { shadow, proseCap, wait: decision.wait });
  return { probe, decision, line, shadow, proseCap };
}

export function parseCliArgs(argv) {
  const flags = {
    json: false,
    async: false,
    shadow: true,
    gpuWork: false,
    role: '',
    activeLocks: 0,
  };
  for (let i = 0; i < argv.length; i++) {
    const raw = argv[i];
    if (typeof raw !== 'string' || !raw.startsWith('--')) {
      return { ok: false, error: 'unknown-flag' };
    }
    const eqIdx = raw.indexOf('=');
    const name = eqIdx >= 0 ? raw.slice(0, eqIdx) : raw;
    const hasInlineVal = eqIdx >= 0;
    const inlineVal = hasInlineVal ? raw.slice(eqIdx + 1) : null;

    if (name === '--json' || name === '--async' || name === '--no-shadow' || name === '--gpu-work') {
      if (hasInlineVal) return { ok: false, error: 'unexpected-flag-value' };
      if (name === '--json') flags.json = true;
      else if (name === '--async') flags.async = true;
      else if (name === '--no-shadow') flags.shadow = false;
      else if (name === '--gpu-work') flags.gpuWork = true;
    } else if (name === '--role' || name === '--active-locks') {
      let val;
      if (hasInlineVal) {
        val = inlineVal;
      } else {
        if (i + 1 >= argv.length) return { ok: false, error: 'missing-flag-value' };
        val = argv[++i];
      }
      if (name === '--role') {
        flags.role = val;
      } else {
        flags.activeLocks = parseActiveLocks(val).valid ? val : null;
      }
    } else {
      return { ok: false, error: 'unknown-flag' };
    }
  }
  return { ok: true, flags };
}

async function runCli() {
  const parsed = parseCliArgs(process.argv.slice(2));
  if (!parsed.ok) {
    process.stderr.write('invalid-cli-args\n');
    process.exitCode = 2;
    return;
  }
  const { flags } = parsed;
  const probe = flags.async ? await probeHardware() : probeHardwareSync();
  const decision = computeAllowedSlots({
    cpuPct: probe.cpuPct,
    freeRamGb: probe.freeRamGb,
    totalRamGb: probe.totalRamGb,
    gpuUtilPct: probe.gpu.utilPct,
    freeVramGb: probe.gpu.freeVramGb,
    hasLocalGpuWork: flags.gpuWork,
    role: flags.role,
    activeLocks: flags.activeLocks,
    probeOk: probe.probeOk,
    logicalThreads: probe.logicalThreads,
  });
  const line = formatBootSlotsLine(decision.allowedSlots, { shadow: flags.shadow, proseCap: PROSE_CAP_SHADOW, wait: decision.wait });
  if (flags.json) {
    console.log(JSON.stringify({ probe, decision, line, shadow: flags.shadow, proseCap: PROSE_CAP_SHADOW }, null, 2));
  } else {
    console.log(line);
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url))) {
  runCli().catch(() => {
    process.stderr.write('hw-concurrency-failed\n');
    process.exitCode = 1;
  });
}
