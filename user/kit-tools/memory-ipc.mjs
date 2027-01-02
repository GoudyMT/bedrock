#!/usr/bin/env node
// Cross-platform IPC transport for Memory 2.0 warm-standby daemon and clients.
// Pure Node ESM, zero external dependencies, pure ASCII, OS-portable.
//
// Platform abstraction:
//   - Windows (win32): Named Pipe (\\.\pipe\mk-mem-<hash>)
//   - POSIX (darwin/linux): Unix Domain Socket inside a 0700 user-owned directory
//     ($XDG_RUNTIME_DIR/method-kit/ or ~/.method-kit/run/) - NEVER /tmp.
//     Enforces chmod 0600 on socket, lstat symlink reject, and stale-socket unlink before bind.
//
// Features:
//   - Concurrent NDJSON server handling: ping, recall, action_buffer, inbox_push, dream_now
//   - Idle-Safe Guard: auto-shutdown timer with unref(), never fires while activeRequests > 0
//   - 3-Strike Fail-Open Breaker: trips open cleanly after 3 transport failures -> local fallback
//   - 16+ Agent Action Buffering: shouldBufferActionsViaIpc(activeAgentCount) >= 16
import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { performance } from 'node:perf_hooks';

export const IPC_ACTION_BUFFER_THRESHOLD = 16;
export const DEFAULT_MAX_STRIKES = 3;
export const DEFAULT_IDLE_TIMEOUT_MS = 300_000;
export const DEFAULT_REQUEST_TIMEOUT_MS = 1500;
export const MACOS_SUN_PATH_MAX_BYTES = 104;
export const DEFAULT_MAX_LINE_BYTES = 262_144;
export const DEFAULT_IPC_BACKLOG = 2048;

const FORBIDDEN_POSIX_TMP_PREFIXES = ['/tmp', '/var/tmp', '/private/tmp', '/private/var/tmp'];

// ---------------------------------------------------------------------------
// 1. Cross-Platform IPC Endpoint & POSIX Security Guards
// ---------------------------------------------------------------------------

export function computeNamespaceHash(namespace = 'default') {
  return crypto
    .createHash('sha256')
    .update(String(namespace || 'default'), 'utf8')
    .digest('hex')
    .slice(0, 12);
}

export function isForbiddenPosixTempPath(targetPath) {
  const norm = String(targetPath || '').replace(/\\/g, '/').replace(/\/+/g, '/').trim();
  if (!norm) return false;
  const lower = norm.toLowerCase();
  for (const prefix of FORBIDDEN_POSIX_TMP_PREFIXES) {
    if (lower === prefix || lower.startsWith(`${prefix}/`)) {
      return true;
    }
  }
  return false;
}

export function assertSafePosixSocketPath(socketPath, { platform = process.platform } = {}) {
  const raw = String(socketPath || '').trim();
  if (!raw) {
    throw new Error('IPC_INVALID_SOCKET_PATH: empty socket path');
  }
  if (isForbiddenPosixTempPath(raw)) {
    throw new Error(`IPC_FORBIDDEN_TMP_SOCKET: refusing world-writable temp path (${raw})`);
  }
  if (platform === 'darwin' && Buffer.byteLength(raw, 'utf8') > MACOS_SUN_PATH_MAX_BYTES) {
    throw new Error(`IPC_SUN_PATH_TOO_LONG: socket path exceeds ${MACOS_SUN_PATH_MAX_BYTES} bytes on macOS`);
  }
  return raw;
}

export function resolveIpcEndpoint({
  namespace = 'default',
  platform = process.platform,
  env = process.env,
  homeDir = os.homedir(),
  runtimeDir = null,
} = {}) {
  const hash = computeNamespaceHash(namespace);
  if (platform === 'win32') {
    return {
      platform: 'win32',
      kind: 'named-pipe',
      endpoint: `\\\\.\\pipe\\mk-mem-${hash}`,
      dir: null,
      hash,
    };
  }

  let baseDir = '';
  if (typeof runtimeDir === 'string' && runtimeDir.trim()) {
    baseDir = runtimeDir.trim();
  } else if (env && typeof env.XDG_RUNTIME_DIR === 'string' && env.XDG_RUNTIME_DIR.trim()) {
    baseDir = path.posix.join(env.XDG_RUNTIME_DIR.trim().replace(/\\/g, '/'), 'method-kit');
  } else {
    const cleanHome = String(homeDir || os.homedir()).replace(/\\/g, '/');
    baseDir = path.posix.join(cleanHome, '.method-kit', 'run');
  }

  if (isForbiddenPosixTempPath(baseDir)) {
    throw new Error(`IPC_FORBIDDEN_TMP_SOCKET: refusing world-writable temp dir (${baseDir})`);
  }

  const sockName = `mk-${hash.slice(0, 8)}.sock`;
  const endpoint = path.posix.join(baseDir, sockName);
  assertSafePosixSocketPath(endpoint, { platform });

  return {
    platform,
    kind: 'unix-socket',
    endpoint,
    dir: baseDir,
    hash,
  };
}

function rejectIfSymlink(targetPath) {
  try {
    const st = fs.lstatSync(targetPath);
    if (st.isSymbolicLink()) {
      throw new Error(`IPC_SYMLINK_REJECTED: ${targetPath}`);
    }
    return st;
  } catch (err) {
    if (err && err.code === 'ENOENT') return null;
    throw err;
  }
}

function verifyPosixOwnerAndMode(targetPath, codePrefix) {
  if (process.platform === 'win32') return;
  const st = fs.lstatSync(targetPath);
  const myUid = typeof process.getuid === 'function' ? process.getuid() : null;
  if (myUid !== null && st.uid !== myUid) {
    throw new Error(`${codePrefix}: owner uid ${st.uid} does not match process uid ${myUid} (${targetPath})`);
  }
  if ((st.mode & 0o077) !== 0) {
    throw new Error(`${codePrefix}: unsafe mode ${(st.mode & 0o777).toString(8)} (${targetPath})`);
  }
}

function probePosixSocketInUse(socketPath) {
  if (process.platform === 'win32') return false;
  const probe = [
    'const net = require("node:net");',
    'const s = net.createConnection(process.argv[1]);',
    'const t = setTimeout(() => { s.destroy(); process.exit(2); }, 500);',
    't.unref();',
    's.once("connect", () => { s.destroy(); process.exit(0); });',
    's.once("error", () => { s.destroy(); process.exit(1); });',
  ].join(' ');
  try {
    execFileSync(process.execPath, ['-e', probe, socketPath], {
      timeout: 1000,
      stdio: 'ignore',
    });
    return true;
  } catch {
    return false;
  }
}

export function preparePosixSocketPath(socketPath, { platform = process.platform } = {}) {
  assertSafePosixSocketPath(socketPath, { platform });
  const dir = path.dirname(socketPath);

  const dirStat = rejectIfSymlink(dir);
  if (!dirStat) {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  } else if (!dirStat.isDirectory()) {
    throw new Error(`IPC_SOCKET_DIR_NOT_DIR: ${dir}`);
  }
  if (process.platform !== 'win32') {
    fs.chmodSync(dir, 0o700);
  }
  const realDir = fs.realpathSync(dir);
  if (isForbiddenPosixTempPath(realDir)) {
    throw new Error(`IPC_FORBIDDEN_TMP_SOCKET: refusing world-writable temp dir (${realDir})`);
  }
  if (process.platform !== 'win32') {
    verifyPosixOwnerAndMode(realDir, 'IPC_SOCKET_DIR_UNSAFE_PERMS');
  }

  const sockStat = rejectIfSymlink(socketPath);
  if (sockStat) {
    if (sockStat.isDirectory()) {
      throw new Error(`IPC_SOCKET_PATH_IS_DIR: ${socketPath}`);
    }
    if (!sockStat.isSocket()) {
      throw new Error(`IPC_SOCKET_PATH_NOT_SOCKET: ${socketPath}`);
    }
    if (probePosixSocketInUse(socketPath)) {
      throw new Error(`IPC_SOCKET_IN_USE: ${socketPath}`);
    }
    fs.unlinkSync(socketPath);
  }
  return { dir, socketPath };
}

// ---------------------------------------------------------------------------
// 2. 16+ Agent Action Buffering Helper
// ---------------------------------------------------------------------------

export function shouldBufferActionsViaIpc(activeAgentCount) {
  const n = Number(activeAgentCount);
  if (!Number.isFinite(n)) return false;
  return n >= IPC_ACTION_BUFFER_THRESHOLD;
}

export function createActionBatcher({
  client = null,
  activeAgentCount = 1,
  maxBatchSize = 32,
  localFallbackWriter = null,
} = {}) {
  const queue = [];
  let totalBuffered = 0;
  let totalFlushedIpc = 0;
  let totalFlushedLocal = 0;

  async function flush() {
    if (queue.length === 0) {
      return { ok: true, count: 0, via: 'noop' };
    }
    const batch = queue.splice(0, queue.length);
    if (client && shouldBufferActionsViaIpc(activeAgentCount)) {
      const res = await client.request('action_buffer', { events: batch });
      if (res && res.ok && !res.fallback) {
        totalFlushedIpc += batch.length;
        return { ok: true, count: batch.length, via: 'ipc', res };
      }
    }
    if (typeof localFallbackWriter === 'function') {
      await localFallbackWriter(batch);
    }
    totalFlushedLocal += batch.length;
    return { ok: true, count: batch.length, via: 'local' };
  }

  async function push(event) {
    queue.push(event);
    totalBuffered += 1;
    if (!shouldBufferActionsViaIpc(activeAgentCount) || queue.length >= maxBatchSize) {
      return flush();
    }
    return { ok: true, queued: queue.length, via: 'buffered' };
  }

  return {
    push,
    flush,
    getStats() {
      return {
        pending: queue.length,
        totalBuffered,
        totalFlushedIpc,
        totalFlushedLocal,
        usingIpc: Boolean(client && shouldBufferActionsViaIpc(activeAgentCount)),
      };
    },
  };
}

// ---------------------------------------------------------------------------
// 3. Warm-Standby IPC Server (Concurrent NDJSON + Idle-Safe Guard)
// ---------------------------------------------------------------------------

export async function createIpcServer({
  namespace = 'default',
  endpoint = null,
  platform = process.platform,
  env = process.env,
  homeDir = os.homedir(),
  runtimeDir = null,
  idleTimeoutMs = DEFAULT_IDLE_TIMEOUT_MS,
  maxLineBytes = DEFAULT_MAX_LINE_BYTES,
  backlog = DEFAULT_IPC_BACKLOG,
  onPing = null,
  onRecall = null,
  onActionBuffer = null,
  onInboxPush = null,
  onDreamNow = null,
  onIdleShutdown = null,
} = {}) {
  const resolved = endpoint
    ? {
        platform,
        kind: platform === 'win32' ? 'named-pipe' : 'unix-socket',
        endpoint: String(endpoint),
        dir: platform === 'win32' ? null : path.dirname(String(endpoint)),
        hash: computeNamespaceHash(namespace),
      }
    : resolveIpcEndpoint({ namespace, platform, env, homeDir, runtimeDir });

  if (resolved.kind === 'unix-socket') {
    preparePosixSocketPath(resolved.endpoint, { platform: resolved.platform });
  }

  const startedAt = Date.now();
  let activeRequests = 0;
  let totalRequests = 0;
  let idleDeferredWhileBusy = 0;
  let closed = false;
  let idleTimer = null;

  const actionBufferStore = [];
  const inboxStore = [];
  const sockets = new Set();

  function clearIdleTimer() {
    if (idleTimer) {
      clearTimeout(idleTimer);
      idleTimer = null;
    }
  }

  function scheduleIdleTimer() {
    clearIdleTimer();
    if (closed || !Number.isFinite(idleTimeoutMs) || idleTimeoutMs <= 0) return;
    idleTimer = setTimeout(() => {
      if (closed) return;
      if (activeRequests > 0) {
        idleDeferredWhileBusy += 1;
        scheduleIdleTimer();
        return;
      }
      if (typeof onIdleShutdown === 'function') {
        try { onIdleShutdown(); } catch {}
      }
      close().catch(() => {});
    }, idleTimeoutMs);
    if (typeof idleTimer.unref === 'function') {
      idleTimer.unref();
    }
  }

  async function dispatchRequest(req) {
    const t0 = performance.now();
    const op = String((req && req.op) || '').trim();
    if (op === 'ping') {
      const extra = typeof onPing === 'function' ? await onPing(req) : null;
      return {
        ok: true,
        op: 'ping',
        pong: true,
        pid: process.pid,
        uptimeMs: Date.now() - startedAt,
        activeRequests,
        totalRequests,
        ...(extra && typeof extra === 'object' ? extra : {}),
      };
    }
    if (op === 'recall') {
      const raw = typeof onRecall === 'function' ? await onRecall(req) : [];
      if (Array.isArray(raw)) {
        return {
          ok: true,
          op: 'recall',
          hits: raw,
          latencyMs: Number((performance.now() - t0).toFixed(3)),
        };
      }
      const extra = raw && typeof raw === 'object' ? raw : {};
      return {
        ok: true,
        op: 'recall',
        ...extra,
        hits: Array.isArray(extra.hits) ? extra.hits : [],
        latencyMs: Number((performance.now() - t0).toFixed(3)),
      };
    }
    if (op === 'action_buffer') {
      const events = Array.isArray(req.events) ? req.events : (req.event ? [req.event] : []);
      if (typeof onActionBuffer === 'function') {
        const res = await onActionBuffer(events, req);
        return { ok: true, op: 'action_buffer', buffered: events.length, ...(res && typeof res === 'object' ? res : {}) };
      }
      for (const ev of events) actionBufferStore.push(ev);
      return { ok: true, op: 'action_buffer', buffered: events.length, totalBuffered: actionBufferStore.length };
    }
    if (op === 'inbox_push') {
      const item = req.item && typeof req.item === 'object' ? req.item : null;
      if (!item) {
        return { ok: false, op: 'inbox_push', error: 'MISSING_ITEM' };
      }
      if (typeof onInboxPush === 'function') {
        const res = await onInboxPush(item, req);
        return { ok: true, op: 'inbox_push', queued: true, ...(res && typeof res === 'object' ? res : {}) };
      }
      inboxStore.push(item);
      return { ok: true, op: 'inbox_push', queued: true, lane: item.lane || 'normal', totalQueued: inboxStore.length };
    }
    if (op === 'dream_now') {
      if (typeof onDreamNow === 'function') {
        const res = await onDreamNow(req);
        return { ok: true, op: 'dream_now', ...(res && typeof res === 'object' ? res : {}) };
      }
      return { ok: false, op: 'dream_now', error: 'DREAM_NOT_CONFIGURED' };
    }
    return { ok: false, op, error: `UNKNOWN_OP:${op}` };
  }

  function rejectOversizeFrame(sock) {
    const msg = `${JSON.stringify({ ok: false, error: 'IPC_FRAME_TOO_LARGE' })}\n`;
    try {
      sock.end(msg, () => {
        try { sock.destroy(); } catch {}
      });
    } catch {
      try { sock.destroy(); } catch {}
    }
  }

  const server = net.createServer((sock) => {
    sock.setEncoding('utf8');
    sockets.add(sock);
    let buf = '';
    sock.on('close', () => sockets.delete(sock));
    sock.on('error', () => {
      sockets.delete(sock);
    });
    sock.on('data', (chunk) => {
      buf += chunk;
      if (Buffer.byteLength(buf, 'utf8') > maxLineBytes * 2) {
        rejectOversizeFrame(sock);
        return;
      }
      let idx;
      while ((idx = buf.indexOf('\n')) !== -1) {
        const rawLine = buf.slice(0, idx);
        buf = buf.slice(idx + 1);
        if (Buffer.byteLength(rawLine, 'utf8') > maxLineBytes) {
          rejectOversizeFrame(sock);
          return;
        }
        const line = rawLine.trim();
        if (!line) continue;
        activeRequests += 1;
        totalRequests += 1;
        clearIdleTimer();
        Promise.resolve()
          .then(async () => {
            let req;
            try {
              req = JSON.parse(line);
            } catch {
              return { ok: false, error: 'INVALID_JSON' };
            }
            const res = await dispatchRequest(req);
            return req && req.reqId !== undefined ? { ...res, reqId: req.reqId } : res;
          })
          .then((res) => {
            if (!sock.destroyed && sock.writable) {
              sock.write(`${JSON.stringify(res)}\n`);
            }
          })
          .catch((err) => {
            if (!sock.destroyed && sock.writable) {
              sock.write(`${JSON.stringify({ ok: false, error: String((err && err.message) || err) })}\n`);
            }
          })
          .finally(() => {
            activeRequests = Math.max(0, activeRequests - 1);
            if (activeRequests === 0) {
              scheduleIdleTimer();
            }
          });
      }
      if (Buffer.byteLength(buf, 'utf8') > maxLineBytes) {
        rejectOversizeFrame(sock);
      }
    });
  });

  const resolvedBacklog = Number.isInteger(Number(backlog)) && Number(backlog) > 0
    ? Number(backlog)
    : DEFAULT_IPC_BACKLOG;

  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen({ path: resolved.endpoint, backlog: resolvedBacklog }, () => {
      server.removeListener('error', reject);
      resolve();
    });
  });

  if (resolved.kind === 'unix-socket' && process.platform !== 'win32') {
    try {
      fs.chmodSync(resolved.endpoint, 0o600);
      verifyPosixOwnerAndMode(resolved.endpoint, 'IPC_SOCKET_UNSAFE_PERMS');
    } catch (err) {
      await new Promise((resolve) => {
        try {
          server.close(() => resolve());
        } catch {
          resolve();
        }
      });
      try {
        if (fs.existsSync(resolved.endpoint)) fs.unlinkSync(resolved.endpoint);
      } catch {}
      throw err;
    }
  }

  scheduleIdleTimer();

  async function close() {
    if (closed) return;
    closed = true;
    clearIdleTimer();
    for (const sock of sockets) {
      try { sock.destroy(); } catch {}
    }
    sockets.clear();
    await new Promise((resolve) => {
      try {
        server.close(() => resolve());
      } catch {
        resolve();
      }
    });
    if (resolved.kind === 'unix-socket') {
      try {
        if (fs.existsSync(resolved.endpoint)) fs.unlinkSync(resolved.endpoint);
      } catch {}
    }
  }

  return {
    endpoint: resolved.endpoint,
    kind: resolved.kind,
    platform: resolved.platform,
    backlog: resolvedBacklog,
    close,
    getStats() {
      return {
        endpoint: resolved.endpoint,
        kind: resolved.kind,
        activeRequests,
        totalRequests,
        idleDeferredWhileBusy,
        bufferedActions: actionBufferStore.length,
        queuedInbox: inboxStore.length,
        closed,
      };
    },
    getBufferedActions() {
      return [...actionBufferStore];
    },
    getQueuedInbox() {
      return [...inboxStore];
    },
  };
}

// ---------------------------------------------------------------------------
// 4. Warm-Standby IPC Client + 3-Strike Fail-Open Breaker
// ---------------------------------------------------------------------------

export function createIpcClient({
  namespace = 'default',
  endpoint = null,
  platform = process.platform,
  env = process.env,
  homeDir = os.homedir(),
  runtimeDir = null,
  maxStrikes = DEFAULT_MAX_STRIKES,
  timeoutMs = DEFAULT_REQUEST_TIMEOUT_MS,
  maxLineBytes = DEFAULT_MAX_LINE_BYTES,
  persistent = true,
  fallbackHandlers = {},
} = {}) {
  const resolved = endpoint
    ? { endpoint: String(endpoint), kind: platform === 'win32' ? 'named-pipe' : 'unix-socket' }
    : resolveIpcEndpoint({ namespace, platform, env, homeDir, runtimeDir });
  const resolvedMaxLineBytes = Number.isFinite(Number(maxLineBytes)) && Number(maxLineBytes) > 0
    ? Number(maxLineBytes)
    : DEFAULT_MAX_LINE_BYTES;

  let strikes = 0;
  let breakerOpen = false;
  let openedAt = null;
  let fallbackCalls = 0;
  let transportCalls = 0;
  let reqSeq = 0;
  let persistentSock = null;
  let persistentConnectPromise = null;
  let persistentBuf = '';
  const pendingByReqId = new Map();

  function teardownPersistent(err) {
    const sock = persistentSock;
    persistentSock = null;
    persistentConnectPromise = null;
    persistentBuf = '';
    if (sock) {
      try { sock.destroy(); } catch {}
    }
    if (pendingByReqId.size > 0) {
      const failErr = err || new Error('IPC_CLOSED_EARLY');
      for (const entry of pendingByReqId.values()) {
        clearTimeout(entry.timer);
        entry.reject(failErr);
      }
      pendingByReqId.clear();
    }
  }

  function ensurePersistentSocket() {
    if (persistentSock && !persistentSock.destroyed && persistentSock.writable) {
      return Promise.resolve(persistentSock);
    }
    if (persistentConnectPromise) {
      return persistentConnectPromise;
    }
    persistentConnectPromise = new Promise((resolve, reject) => {
      const sock = net.createConnection(resolved.endpoint);
      sock.setEncoding('utf8');
      let connected = false;
      const connectTimer = setTimeout(() => {
        if (!connected) {
          persistentConnectPromise = null;
          try { sock.destroy(); } catch {}
          reject(new Error('IPC_TIMEOUT'));
        }
      }, Math.max(50, Number(timeoutMs) || DEFAULT_REQUEST_TIMEOUT_MS));
      if (typeof connectTimer.unref === 'function') connectTimer.unref();

      sock.once('connect', () => {
        connected = true;
        clearTimeout(connectTimer);
        persistentSock = sock;
        persistentConnectPromise = null;
        if (pendingByReqId.size === 0 && typeof sock.unref === 'function') {
          sock.unref();
        }
        resolve(sock);
      });

      sock.on('data', (chunk) => {
        persistentBuf += chunk;
        if (Buffer.byteLength(persistentBuf, 'utf8') > resolvedMaxLineBytes * 2) {
          teardownPersistent(new Error('IPC_FRAME_TOO_LARGE'));
          return;
        }
        let nl;
        while ((nl = persistentBuf.indexOf('\n')) !== -1) {
          const rawLine = persistentBuf.slice(0, nl);
          persistentBuf = persistentBuf.slice(nl + 1);
          if (Buffer.byteLength(rawLine, 'utf8') > resolvedMaxLineBytes) {
            teardownPersistent(new Error('IPC_FRAME_TOO_LARGE'));
            return;
          }
          const line = rawLine.trim();
          if (!line) continue;
          let parsed;
          try {
            parsed = JSON.parse(line);
          } catch {
            continue;
          }
          const hasReqId = parsed && parsed.reqId !== undefined && parsed.reqId !== null;
          const entry = hasReqId ? pendingByReqId.get(parsed.reqId) : null;
          if (entry) {
            pendingByReqId.delete(parsed.reqId);
            clearTimeout(entry.timer);
            entry.resolve(parsed);
          } else if (!hasReqId && pendingByReqId.size === 1) {
            const firstKey = pendingByReqId.keys().next().value;
            const only = pendingByReqId.get(firstKey);
            pendingByReqId.delete(firstKey);
            clearTimeout(only.timer);
            only.resolve(parsed);
          }
          if (pendingByReqId.size === 0 && persistentSock && typeof persistentSock.unref === 'function') {
            persistentSock.unref();
          }
        }
        if (Buffer.byteLength(persistentBuf, 'utf8') > resolvedMaxLineBytes) {
          teardownPersistent(new Error('IPC_FRAME_TOO_LARGE'));
        }
      });

      sock.on('error', (err) => {
        clearTimeout(connectTimer);
        if (!connected) {
          persistentConnectPromise = null;
          try { sock.destroy(); } catch {}
          reject(err);
        } else {
          teardownPersistent(err);
        }
      });

      sock.on('close', () => {
        clearTimeout(connectTimer);
        if (persistentSock === sock) {
          teardownPersistent(new Error('IPC_CLOSED_EARLY'));
        }
      });
    });
    return persistentConnectPromise;
  }

  async function sendPersistent(wireObj) {
    const sock = await ensurePersistentSocket();
    return new Promise((resolve, reject) => {
      const id = wireObj.reqId;
      if (typeof sock.ref === 'function') sock.ref();
      const timer = setTimeout(() => {
        pendingByReqId.delete(id);
        teardownPersistent(new Error('IPC_TIMEOUT'));
        reject(new Error('IPC_TIMEOUT'));
      }, Math.max(50, Number(timeoutMs) || DEFAULT_REQUEST_TIMEOUT_MS));
      if (typeof timer.unref === 'function') timer.unref();

      pendingByReqId.set(id, { resolve, reject, timer });
      try {
        sock.write(`${JSON.stringify(wireObj)}\n`, (err) => {
          if (err && pendingByReqId.has(id)) {
            pendingByReqId.delete(id);
            clearTimeout(timer);
            teardownPersistent(err);
            reject(err);
          }
        });
      } catch (err) {
        pendingByReqId.delete(id);
        clearTimeout(timer);
        teardownPersistent(err);
        reject(err);
      }
    });
  }

  async function runFallback(op, payload, reason) {
    fallbackCalls += 1;
    const handler = fallbackHandlers && typeof fallbackHandlers[op] === 'function'
      ? fallbackHandlers[op]
      : null;
    if (handler) {
      const res = await handler(payload, { op, reason, breakerOpen, strikes });
      return {
        ok: true,
        fallback: true,
        breakerOpen,
        strikes,
        reason,
        ...(res && typeof res === 'object' ? res : { value: res }),
      };
    }
    return {
      ok: true,
      fallback: true,
      breakerOpen,
      strikes,
      reason,
      op,
      hits: op === 'recall' ? [] : undefined,
    };
  }

  function sendOnce(wireObj) {
    return new Promise((resolve, reject) => {
      const client = net.createConnection(resolved.endpoint);
      client.setEncoding('utf8');
      let data = '';
      let settled = false;
      const done = (err, val) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        try { client.destroy(); } catch {}
        if (err) reject(err);
        else resolve(val);
      };
      const timer = setTimeout(() => done(new Error('IPC_TIMEOUT')), Math.max(50, Number(timeoutMs) || DEFAULT_REQUEST_TIMEOUT_MS));
      if (typeof timer.unref === 'function') timer.unref();

      client.on('error', (err) => done(err));
      client.on('connect', () => {
        client.write(`${JSON.stringify(wireObj)}\n`);
      });
      client.on('data', (chunk) => {
        data += chunk;
        const nl = data.indexOf('\n');
        if (nl !== -1) {
          const rawLine = data.slice(0, nl);
          if (Buffer.byteLength(rawLine, 'utf8') > resolvedMaxLineBytes) {
            done(new Error('IPC_FRAME_TOO_LARGE'));
            return;
          }
          try {
            const parsed = JSON.parse(rawLine);
            done(null, parsed);
          } catch (err) {
            done(err);
          }
        } else if (Buffer.byteLength(data, 'utf8') > resolvedMaxLineBytes) {
          done(new Error('IPC_FRAME_TOO_LARGE'));
        }
      });
      client.on('end', () => {
        if (!settled) done(new Error('IPC_CLOSED_EARLY'));
      });
    });
  }

  async function request(op, payload = {}) {
    if (breakerOpen) {
      return runFallback(op, payload, 'BREAKER_OPEN');
    }
    reqSeq += 1;
    transportCalls += 1;
    try {
      const wire = { op, reqId: reqSeq, ...payload };
      const res = persistent ? await sendPersistent(wire) : await sendOnce(wire);
      strikes = 0;
      return { ...res, fallback: false, breakerOpen: false, strikes: 0 };
    } catch (err) {
      strikes += 1;
      if (strikes >= maxStrikes) {
        breakerOpen = true;
        openedAt = Date.now();
      }
      return runFallback(op, payload, String((err && err.code) || (err && err.message) || 'IPC_ERROR'));
    }
  }

  return {
    endpoint: resolved.endpoint,
    request,
    ping: () => request('ping'),
    recall: (query, extra = {}) => request('recall', { q: query, ...extra }),
    bufferActions: (events) => request('action_buffer', { events: Array.isArray(events) ? events : [events] }),
    pushInbox: (item) => request('inbox_push', { item }),
    dreamNow: (extra = {}) => request('dream_now', extra),
    close() {
      teardownPersistent(new Error('IPC_CLIENT_CLOSED'));
    },
    resetBreaker() {
      strikes = 0;
      breakerOpen = false;
      openedAt = null;
    },
    getState() {
      return {
        endpoint: resolved.endpoint,
        strikes,
        maxStrikes,
        breakerOpen,
        openedAt,
        transportCalls,
        fallbackCalls,
      };
    },
  };
}
