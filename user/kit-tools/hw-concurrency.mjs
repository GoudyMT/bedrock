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

function isSafeWindowsAbsoluteRoot(rawPath) {
  if (typeof rawPath !== 'string') return false;
  const trimmed = rawPath.trim();
  if (!trimmed) return false;
  // Require an absolute drive-rooted Windows path (rejects relative paths, drive-relative \foo, and .. traversal).
  if (!path.win32.isAbsolute(trimmed)) return false;
  if (process.platform === 'win32' && !path.isAbsolute(trimmed)) return false;
  if (!/^[A-Za-z]:[\\/]/.test(trimmed)) return false;
  const segments = trimmed.split(/[\\/]+/);
  if (segments.includes('..')) return false;
  return true;
}

// Safe nvidia-smi resolution (verifies path.isAbsolute(SystemRoot) to prevent cwd/relative hijack on Windows).
export function resolveNvidiaSmiPath({
  platform = process.platform,
  env = process.env,
  existsSync = fs.existsSync,
} = {}) {
  if (platform === 'win32') {
    const rawSysRoot = env && typeof env.SystemRoot === 'string' ? env.SystemRoot.trim() : '';
    const sysRoot = isSafeWindowsAbsoluteRoot(rawSysRoot) ? rawSysRoot : 'C:\\Windows';
    const candidates = [
      path.win32.join(sysRoot, 'System32', 'nvidia-smi.exe'),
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
  const unixCandidates = ['/usr/bin/nvidia-smi', '/usr/local/bin/nvidia-smi', '/opt/nvidia/bin/nvidia-smi'];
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

// Pure delta computation: empty cpus or totalDelta <= 0 -> ok: false, cpuPct: null (never fake 0%).
export function computeCpuDelta(a, b) {
  if (!a || !b || !a.ok || !b.ok || b.cores <= 0) {
    return { ok: false, cpuPct: null, cores: b?.cores || 0, model: b?.model || 'unknown', error: 'no-cpus' };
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

// SIGKILL + outer Promise.race deadline timer + safe absolute path resolution.
function probeNvidiaGpuAsync(timeoutMs = 150) {
  const smiPath = resolveNvidiaSmiPath();
  if (!smiPath) {
    return Promise.resolve(unavailableGpu('not-found', 0));
  }
  const t0 = performance.now();
  let child = null;
  let timer = null;

  const execPromise = new Promise((resolve) => {
    try {
      child = cp.execFile(
        smiPath,
        ['--query-gpu=name,utilization.gpu,memory.free,memory.total', '--format=csv,noheader,nounits'],
        { encoding: 'utf8', timeout: timeoutMs, killSignal: 'SIGKILL', windowsHide: true, shell: false },
        (err, stdout) => {
          const latencyMs = Number((performance.now() - t0).toFixed(1));
          if (err) {
            resolve(unavailableGpu(err.killed ? 'timeout' : String(err.code || 'exec-error'), latencyMs));
            return;
          }
          resolve(parseNvidiaSmiOutput(stdout, latencyMs));
        }
      );
    } catch (err) {
      resolve(unavailableGpu(String(err.code || 'spawn-throw'), Number((performance.now() - t0).toFixed(1))));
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
    if (typeof timer.unref === 'function') timer.unref();
  });

  return Promise.race([execPromise, deadlinePromise]).finally(() => {
    if (timer) clearTimeout(timer);
  });
}

function probeNvidiaGpuSync(timeoutMs = 150) {
  const smiPath = resolveNvidiaSmiPath();
  if (!smiPath) return unavailableGpu('not-found', 0);
  const t0 = performance.now();
  try {
    const stdout = cp.execFileSync(
      smiPath,
      ['--query-gpu=name,utilization.gpu,memory.free,memory.total', '--format=csv,noheader,nounits'],
      { encoding: 'utf8', timeout: timeoutMs, killSignal: 'SIGKILL', windowsHide: true, shell: false, stdio: ['ignore', 'pipe', 'ignore'] }
    );
    return parseNvidiaSmiOutput(stdout, Number((performance.now() - t0).toFixed(1)));
  } catch (err) {
    const latencyMs = Number((performance.now() - t0).toFixed(1));
    return unavailableGpu(err.killed || err.code === 'ETIMEDOUT' ? 'timeout' : String(err.code || 'exec-error'), latencyMs);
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

export async function probeHardware({ sampleMs = 50, gpuTimeoutMs = 150, includeGpu = true } = {}) {
  const t0 = performance.now();
  const [cpuRes, gpuRes] = await Promise.all([
    sampleCpuPctAsync(sampleMs),
    includeGpu ? probeNvidiaGpuAsync(gpuTimeoutMs) : Promise.resolve(unavailableGpu('skipped', 0)),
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

// Fast synchronous probe (~48ms) for synchronous boot telemetry.
export function probeHardwareSync({ gpuTimeoutMs = 150, includeGpu = true, cpuSampleMs = 40 } = {}) {
  const t0 = performance.now();
  const snapA = snapshotCpuTimes();
  const gpuRes = includeGpu ? probeNvidiaGpuSync(gpuTimeoutMs) : unavailableGpu('skipped', 0);

  let cpuRes;
  if (!snapA.ok) {
    cpuRes = { ok: false, cpuPct: null, cores: 0, model: 'unknown', error: 'no-cpus' };
  } else if (process.platform !== 'win32') {
    const load1m = os.loadavg()[0];
    if (Number.isFinite(load1m) && snapA.cores > 0) {
      cpuRes = {
        ok: true,
        cpuPct: Number(Math.max(0, Math.min(100, (load1m / snapA.cores) * 100)).toFixed(1)),
        cores: snapA.cores,
        model: snapA.model,
      };
    } else {
      cpuRes = { ok: false, cpuPct: null, cores: snapA.cores, model: snapA.model, error: 'loadavg-unavailable' };
    }
  } else {
    // On Windows, nvidia-smi execFileSync provides ~40-55ms natural I/O wait for a real CPU delta.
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
} = {}) {
  // Invariant 1: Fail-closed on invalid/non-finite/null/array activeLocks and return 0 ("wait") when activeLocks >= 1.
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

  // Invariant 4 (Kill Switch): KIT_MAX_RO_SLOTS (explicit arg overrides process.env for deterministic tests).
  const envCapInfo = maxRoSlots !== undefined
    ? parseEnvMaxRoSlots({ KIT_MAX_RO_SLOTS: maxRoSlots })
    : parseEnvMaxRoSlots(process.env);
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

export function formatBootSlotsLine(roSlots, { shadow = true, proseCap = PROSE_CAP_SHADOW } = {}) {
  return shadow
    ? `SLOTS: ro=${roSlots} lock=1 (shadow; prose=${proseCap})`
    : `SLOTS: ro=${roSlots} lock=1`;
}

// Convenience helper for shadow boot telemetry (keeps prose cap at 3).
export function evaluateShadowSlotsSync({
  role = 'eval',
  activeLocks = 0,
  hasLocalGpuWork = false,
  gpuTimeoutMs = 150,
  includeGpu = true,
  cpuSampleMs = 40,
  shadow = true,
  proseCap = PROSE_CAP_SHADOW,
  maxRoSlots = undefined,
} = {}) {
  const probe = probeHardwareSync({ gpuTimeoutMs, includeGpu, cpuSampleMs });
  const decision = computeAllowedSlots({
    cpuPct: probe.cpuPct,
    freeRamGb: probe.freeRamGb,
    totalRamGb: probe.totalRamGb,
    gpuUtilPct: probe.gpu.utilPct,
    freeVramGb: probe.gpu.freeVramGb,
    hasLocalGpuWork,
    role,
    activeLocks,
    probeOk: probe.probeOk,
    logicalThreads: probe.logicalThreads,
    maxRoSlots,
  });
  const line = formatBootSlotsLine(decision.allowedSlots, { shadow, proseCap });
  return { probe, decision, line, shadow, proseCap };
}

function parseCliArgs(argv) {
  const flags = {
    json: false,
    async: false,
    shadow: true,
    gpuWork: false,
    role: 'eval',
    activeLocks: 0,
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--json') flags.json = true;
    else if (a === '--async') flags.async = true;
    else if (a === '--no-shadow') flags.shadow = false;
    else if (a === '--gpu-work') flags.gpuWork = true;
    else if (a === '--role' && i + 1 < argv.length) flags.role = argv[++i];
    else if (a === '--active-locks' && i + 1 < argv.length) flags.activeLocks = argv[++i];
  }
  return flags;
}

async function runCli() {
  const flags = parseCliArgs(process.argv.slice(2));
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
  const line = formatBootSlotsLine(decision.allowedSlots, { shadow: flags.shadow, proseCap: PROSE_CAP_SHADOW });
  if (flags.json) {
    console.log(JSON.stringify({ probe, decision, line, shadow: flags.shadow, proseCap: PROSE_CAP_SHADOW }, null, 2));
  } else {
    console.log(line);
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url))) {
  runCli();
}
