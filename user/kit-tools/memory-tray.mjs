#!/usr/bin/env node
// Memory 2.0 Direct-Inbox 2-Lane Tray, Rotating Writer, File Locking,
// Byte-Offset Drain, Split Trash Re-Exports, and Live IPC Handoff (V275-MEM20-FAST U4).
// Pure Node ESM, zero external deps, pure ASCII, zero dynamic import.
// Re-exports split-trash helpers directly from ./memory-worker-notes.mjs (zero duplication).
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import {
  writeTextAtomic,
  hasSymlinkAncestor,
} from './memory-etch.mjs';
import { createIpcClient } from './memory-ipc.mjs';
import {
  TRASH_RETENTION_DAYS,
  TRASH_FILENAME,
  trashOrShredNote,
  restoreFromTrash,
  purgeExpiredTrash,
} from './memory-worker-notes.mjs';

export {
  TRASH_RETENTION_DAYS,
  TRASH_FILENAME,
  trashOrShredNote,
  restoreFromTrash,
  purgeExpiredTrash,
};

export const TRAY_FILENAME = 'direct-inbox-tray.jsonl';
export const TRAY_AGING_MS = 5 * 60 * 1000;
export const TRAY_ROTATE_MAX_BYTES = 256 * 1024;

// ---------------------------------------------------------------------------
// 1. Numeric Archive Listing & Exclusive Tray Lock
// ---------------------------------------------------------------------------

export function listTrayFilesSorted(dir, {
  fileName = TRAY_FILENAME,
  archivePrefix = 'tray',
} = {}) {
  if (!dir || !fs.existsSync(dir)) {
    return { files: [], archiveFiles: [], hasActive: false, maxArchiveNum: 0 };
  }
  const escapedPrefix = String(archivePrefix || 'tray').replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const archiveRe = new RegExp(`^${escapedPrefix}\\.(\\d+)\\.jsonl$`);
  const entries = fs.readdirSync(dir);
  const archives = [];
  let hasActive = false;
  for (const f of entries) {
    if (f === fileName) {
      hasActive = true;
      continue;
    }
    const m = f.match(archiveRe);
    if (m) {
      archives.push({ num: Number(m[1]), name: f });
    }
  }
  archives.sort((a, b) => a.num - b.num);
  const archiveFiles = archives.map((a) => a.name);
  const files = [...archiveFiles];
  if (hasActive) files.push(fileName);
  return {
    files,
    archiveFiles,
    hasActive,
    maxArchiveNum: archives.length ? archives[archives.length - 1].num : 0,
  };
}

function isTrayLockOwnerDead(lockPath) {
  try {
    const raw = fs.readFileSync(lockPath, 'utf8').trim();
    const m = raw.match(/^(\d+):/);
    if (!m) return false;
    const ownerPid = Number(m[1]);
    if (!Number.isInteger(ownerPid) || ownerPid <= 0 || ownerPid === process.pid) return false;
    try {
      process.kill(ownerPid, 0);
      return false;
    } catch (err) {
      return Boolean(err && err.code === 'ESRCH');
    }
  } catch {
    return false;
  }
}

export function acquireTrayLock(lockPath, { maxWaitMs = 2000, staleMs = 15000 } = {}) {
  const deadline = performance.now() + maxWaitMs;
  const ownerToken = `${process.pid}:${crypto.randomUUID()}`;
  let lockFd = null;
  while (lockFd === null) {
    try {
      lockFd = fs.openSync(lockPath, 'wx');
      fs.writeSync(lockFd, ownerToken, 0, 'utf8');
      fs.fsyncSync(lockFd);
    } catch (err) {
      if (lockFd !== null) {
        try { fs.closeSync(lockFd); } catch {}
        lockFd = null;
      }
      if (err && err.code === 'EEXIST') {
        try {
          const st = fs.statSync(lockPath);
          if (isTrayLockOwnerDead(lockPath) || Date.now() - st.mtimeMs > staleMs) {
            try { fs.unlinkSync(lockPath); } catch {}
            continue;
          }
        } catch {}
        if (performance.now() > deadline) throw new Error('TRAY_LOCK_TIMEOUT');
        const spinUntil = performance.now() + 1;
        while (performance.now() < spinUntil) {}
      } else {
        throw err;
      }
    }
  }
  let released = false;
  return {
    lockPath,
    ownerToken,
    isHeld() {
      return !released;
    },
    release() {
      if (released) return false;
      released = true;
      try { fs.closeSync(lockFd); } catch {}
      lockFd = null;
      try {
        if (fs.existsSync(lockPath) && fs.readFileSync(lockPath, 'utf8').trim() === ownerToken) {
          fs.unlinkSync(lockPath);
          return true;
        }
      } catch {}
      return false;
    },
  };
}

export function withTrayLock(lockPath, fn, { maxWaitMs = 2000, staleMs = 15000 } = {}) {
  const lock = acquireTrayLock(lockPath, { maxWaitMs, staleMs });
  try {
    return fn();
  } finally {
    lock.release();
  }
}

// ---------------------------------------------------------------------------
// 2. Rotating JSONL Tray Writer (holdLock + groupCommitMs + newline repair)
// ---------------------------------------------------------------------------

export function createRotatingTrayWriter(dir, {
  fileName = TRAY_FILENAME,
  archivePrefix = 'tray',
  maxBytes = TRAY_ROTATE_MAX_BYTES,
  fsync = true,
  holdLock = false,
  groupCommitMs = 0,
} = {}) {
  if (!dir) throw new Error('TRAY_DIR_REQUIRED');
  if (hasSymlinkAncestor(dir)) {
    throw new Error(`SYMLINK_GUARD: tray dir traverses symlink: ${dir}`);
  }
  fs.mkdirSync(dir, { recursive: true });
  const activePath = path.join(dir, fileName);
  const lockPath = path.join(dir, '.tray.lock');
  let rotations = 0;
  let lockAcquisitions = 0;
  let fsyncCount = 0;
  let lockHandle = null;
  let activeFd = null;
  let activeBytes = 0;
  let dirty = false;
  let flushTimer = null;

  function ensureHeldLock() {
    if (!lockHandle || !lockHandle.isHeld()) {
      lockHandle = acquireTrayLock(lockPath);
      lockAcquisitions += 1;
    }
    return lockHandle;
  }

  function repairTrailingNewlineIfNeeded() {
    const exists = fs.existsSync(activePath);
    let size = exists ? fs.statSync(activePath).size : 0;
    if (size > 0) {
      const rfd = fs.openSync(activePath, 'r+');
      try {
        const lastByte = Buffer.alloc(1);
        fs.readSync(rfd, lastByte, 0, 1, size - 1);
        if (lastByte[0] !== 0x0a) {
          fs.writeSync(rfd, '\n', size, 'utf8');
          if (fsync) {
            fs.fsyncSync(rfd);
            fsyncCount += 1;
          }
          size += 1;
        }
      } finally {
        fs.closeSync(rfd);
      }
    }
    return size;
  }

  function flush() {
    if (flushTimer) {
      clearTimeout(flushTimer);
      flushTimer = null;
    }
    if (activeFd !== null && dirty) {
      if (fsync) {
        fs.fsyncSync(activeFd);
        fsyncCount += 1;
      }
      dirty = false;
    }
  }

  function closeActiveFd() {
    flush();
    if (activeFd !== null) {
      try { fs.closeSync(activeFd); } catch {}
      activeFd = null;
    }
  }

  function rotateIfNeeded(sz) {
    if (activeBytes > 0 && activeBytes + sz > maxBytes) {
      closeActiveFd();
      const { maxArchiveNum } = listTrayFilesSorted(dir, { fileName, archivePrefix });
      const archivePath = path.join(dir, `${archivePrefix}.${maxArchiveNum + 1}.jsonl`);
      if (!fs.existsSync(archivePath)) {
        try {
          fs.renameSync(activePath, archivePath);
          activeBytes = 0;
          rotations += 1;
        } catch (err) {
          if (!err || !['EPERM', 'EBUSY', 'EACCES'].includes(err.code)) throw err;
        }
      }
    }
  }

  if (holdLock) {
    ensureHeldLock();
  }

  return {
    activePath,
    lockPath,
    flush,
    prepareForDrain() {
      closeActiveFd();
    },
    isLockHeld() {
      return Boolean(lockHandle && lockHandle.isHeld());
    },
    close() {
      closeActiveFd();
      if (lockHandle) {
        lockHandle.release();
        lockHandle = null;
      }
    },
    append(record) {
      const line = `${JSON.stringify(record)}\n`;
      const sz = Buffer.byteLength(line, 'utf8');

      if (holdLock) {
        ensureHeldLock();
        if (activeFd === null) {
          activeBytes = repairTrailingNewlineIfNeeded();
        }
        rotateIfNeeded(sz);
        if (activeFd === null) {
          activeFd = fs.openSync(activePath, 'a');
          activeBytes = fs.existsSync(activePath) ? fs.statSync(activePath).size : 0;
        }
        fs.writeSync(activeFd, line, undefined, 'utf8');
        activeBytes += sz;
        if (fsync) {
          if (groupCommitMs > 0) {
            dirty = true;
            if (!flushTimer) {
              flushTimer = setTimeout(() => {
                flushTimer = null;
                flush();
              }, groupCommitMs);
              if (typeof flushTimer.unref === 'function') flushTimer.unref();
            }
          } else {
            fs.fsyncSync(activeFd);
            fsyncCount += 1;
          }
        }
        return;
      }

      withTrayLock(lockPath, () => {
        lockAcquisitions += 1;
        activeBytes = repairTrailingNewlineIfNeeded();
        rotateIfNeeded(sz);
        const fd = fs.openSync(activePath, 'a');
        try {
          fs.writeSync(fd, line, undefined, 'utf8');
          if (fsync) {
            fs.fsyncSync(fd);
            fsyncCount += 1;
          }
        } finally {
          fs.closeSync(fd);
        }
      });
    },
    getStats() {
      const { files } = listTrayFilesSorted(dir, { fileName, archivePrefix });
      return {
        rotations,
        files,
        lockHeld: Boolean(lockHandle && lockHandle.isHeld()),
        lockAcquisitions,
        fsyncCount,
        pendingDirty: dirty,
      };
    },
  };
}

// ---------------------------------------------------------------------------
// 3. 2-Lane Direct-Inbox Enqueue & Drain (Aging Promotion + Byte Bookmark)
// ---------------------------------------------------------------------------

function classifyTrayLane(note, explicitLane = '') {
  const lane = String(explicitLane || (note && note.lane) || '').trim().toLowerCase();
  if (lane === 'express' || lane === 'normal') return lane;
  const bucket = String((note && note.bucket) || '').toUpperCase();
  const origin = String((note && note.origin) || '').toLowerCase();
  if (origin === 'owner' || (note && note.security === true) || bucket === 'FIX' || bucket === 'NO' || bucket === 'DO') {
    return 'express';
  }
  return 'normal';
}

export function enqueueTrayNote({
  trayPath,
  note,
  lane = '',
  nowMs = Date.now(),
  maxBytes = TRAY_ROTATE_MAX_BYTES,
  fsync = true,
  archivePrefix = 'tray',
  trayWriter = null,
} = {}) {
  if (!trayPath) throw new Error('TRAY_PATH_REQUIRED');
  if (hasSymlinkAncestor(trayPath)) {
    throw new Error(`SYMLINK_GUARD: trayPath traverses symlink: ${trayPath}`);
  }
  if (!note || typeof note !== 'object') {
    return { ok: false, reason: 'note_not_object' };
  }
  const resolvedLane = classifyTrayLane(note, lane);
  const id = String(note.id || note.stageId || `tray-${crypto.randomBytes(5).toString('hex')}`).slice(0, 48);
  const row = {
    id,
    enqueuedAtMs: Number(nowMs),
    enqueuedAt: new Date(nowMs).toISOString(),
    ...note,
    lane: resolvedLane,
  };
  if (trayWriter && typeof trayWriter.append === 'function') {
    trayWriter.append(row);
    return { ok: true, id, lane: resolvedLane, trayPath, row };
  }
  const dir = path.dirname(trayPath);
  const fileName = path.basename(trayPath);
  const writer = createRotatingTrayWriter(dir, {
    fileName,
    archivePrefix,
    maxBytes,
    fsync,
  });
  writer.append(row);
  return { ok: true, id, lane: resolvedLane, trayPath, row };
}

export function drainAllTrayFiles({
  trayPath,
  archivePrefix = 'tray',
  bookmarkPath = null,
  agingMs = TRAY_AGING_MS,
  nowMs = Date.now(),
  consume = true,
  lockHeld = false,
} = {}) {
  if (!trayPath) throw new Error('TRAY_PATH_REQUIRED');
  if (hasSymlinkAncestor(trayPath)) {
    throw new Error(`SYMLINK_GUARD: trayPath traverses symlink: ${trayPath}`);
  }
  const dir = path.dirname(trayPath);
  const fileName = path.basename(trayPath);
  const lockPath = path.join(dir, '.tray.lock');
  const bmPath = bookmarkPath || `${trayPath}.bookmark.json`;

  if (!fs.existsSync(dir)) {
    return {
      ok: true,
      items: [],
      drainedFiles: [],
      expressCount: 0,
      agedPromotedCount: 0,
      normalCount: 0,
      tornLines: 0,
    };
  }

  const runDrain = () => {
    const { files, archiveFiles } = listTrayFilesSorted(dir, { fileName, archivePrefix });
    const agedNormal = [];
    const express = [];
    const normal = [];
    const drainedFiles = [];
    let seq = 0;
    let tornLines = 0;

    for (const fname of files) {
      const fullPath = path.join(dir, fname);
      if (!fs.existsSync(fullPath)) continue;
      const raw = fs.readFileSync(fullPath, 'utf8');
      drainedFiles.push(fname);
      for (const line of raw.split(/\r?\n/)) {
        const t = line.trim();
        if (!t) continue;
        try {
          const parsed = JSON.parse(t);
          if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
            tornLines += 1;
            continue;
          }
          const enqMs = Number.isFinite(Number(parsed.enqueuedAtMs))
            ? Number(parsed.enqueuedAtMs)
            : (parsed.enqueuedAt ? Date.parse(parsed.enqueuedAt) : nowMs);
          const ageMs = Math.max(0, nowMs - (Number.isFinite(enqMs) ? enqMs : nowMs));
          const item = { ...parsed, _seq: seq++, _ageMs: ageMs, _sourceFile: fname };
          if (parsed.lane === 'express') {
            express.push(item);
          } else if (ageMs >= agingMs) {
            agedNormal.push({ ...item, _promotedByAging: true });
          } else {
            normal.push(item);
          }
        } catch {
          tornLines += 1;
        }
      }
    }

    if (consume && drainedFiles.length > 0) {
      for (const arch of archiveFiles) {
        try { fs.unlinkSync(path.join(dir, arch)); } catch {}
      }
      if (fs.existsSync(trayPath)) {
        writeTextAtomic(trayPath, '');
      }
      if (fs.existsSync(bmPath)) {
        writeTextAtomic(
          bmPath,
          `${JSON.stringify({ offset: 0, rotatedCount: 0, updatedAt: new Date(nowMs).toISOString() }, null, 2)}\n`,
        );
      }
    }

    return {
      ok: true,
      items: [...agedNormal, ...express, ...normal],
      drainedFiles,
      expressCount: express.length,
      agedPromotedCount: agedNormal.length,
      normalCount: normal.length,
      tornLines,
    };
  };

  return lockHeld ? runDrain() : withTrayLock(lockPath, runDrain);
}

function readTrayBookmark(bookmarkPath) {
  if (!bookmarkPath || !fs.existsSync(bookmarkPath)) return { offset: 0, rotatedCount: 0 };
  try {
    const parsed = JSON.parse(fs.readFileSync(bookmarkPath, 'utf8'));
    return {
      offset: Number.isFinite(Number(parsed.offset)) && Number(parsed.offset) >= 0 ? Number(parsed.offset) : 0,
      rotatedCount: Number.isFinite(Number(parsed.rotatedCount)) ? Number(parsed.rotatedCount) : 0,
    };
  } catch {
    return { offset: 0, rotatedCount: 0 };
  }
}

export function drainTwoLaneTray({
  trayPath,
  bookmarkPath = null,
  maxRotateBytes = TRAY_ROTATE_MAX_BYTES,
  agingMs = TRAY_AGING_MS,
  nowMs = Date.now(),
} = {}) {
  if (!trayPath) throw new Error('TRAY_PATH_REQUIRED');
  if (hasSymlinkAncestor(trayPath)) {
    throw new Error(`SYMLINK_GUARD: trayPath traverses symlink: ${trayPath}`);
  }
  const bmPath = bookmarkPath || `${trayPath}.bookmark.json`;
  if (hasSymlinkAncestor(bmPath)) {
    throw new Error(`SYMLINK_GUARD: bookmarkPath traverses symlink: ${bmPath}`);
  }
  if (!fs.existsSync(trayPath)) {
    return {
      ok: true,
      items: [],
      expressCount: 0,
      agedPromotedCount: 0,
      normalCount: 0,
      startOffset: 0,
      endOffset: 0,
      rotated: false,
      rotatedTo: null,
    };
  }

  const stat = fs.statSync(trayPath);
  const bm = readTrayBookmark(bmPath);
  const startOffset = bm.offset > stat.size ? 0 : bm.offset;
  if (startOffset >= stat.size) {
    return {
      ok: true,
      items: [],
      expressCount: 0,
      agedPromotedCount: 0,
      normalCount: 0,
      startOffset,
      endOffset: stat.size,
      rotated: false,
      rotatedTo: null,
    };
  }

  const buf = fs.readFileSync(trayPath);
  const slice = buf.subarray(startOffset);
  const lastNl = slice.lastIndexOf(0x0a);
  const completeLen = lastNl >= 0 ? lastNl + 1 : 0;
  const endOffset = startOffset + completeLen;
  const chunkText = slice.subarray(0, completeLen).toString('utf8');

  const agedNormal = [];
  const express = [];
  const normal = [];
  let seq = 0;

  for (const line of chunkText.split(/\r?\n/)) {
    const t = line.trim();
    if (!t) continue;
    try {
      const parsed = JSON.parse(t);
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) continue;
      const enqMs = Number.isFinite(Number(parsed.enqueuedAtMs))
        ? Number(parsed.enqueuedAtMs)
        : (parsed.enqueuedAt ? Date.parse(parsed.enqueuedAt) : nowMs);
      const ageMs = Math.max(0, nowMs - (Number.isFinite(enqMs) ? enqMs : nowMs));
      const item = { ...parsed, _seq: seq++, _ageMs: ageMs };
      if (parsed.lane === 'express') {
        express.push(item);
      } else if (ageMs >= agingMs) {
        agedNormal.push({ ...item, _promotedByAging: true });
      } else {
        normal.push(item);
      }
    } catch { /* skip malformed */ }
  }

  // Aged normal items (>=5m) jump ahead to guarantee zero starvation, then express FIFO, then normal FIFO
  const ordered = [...agedNormal, ...express, ...normal];

  let rotated = false;
  let rotatedTo = null;
  let nextOffset = endOffset;
  let rotatedCount = bm.rotatedCount;

  if (endOffset >= maxRotateBytes && endOffset === stat.size) {
    rotatedTo = `${trayPath}.${nowMs}.rotated.jsonl`;
    fs.renameSync(trayPath, rotatedTo);
    writeTextAtomic(trayPath, '');
    nextOffset = 0;
    rotated = true;
    rotatedCount += 1;
  }

  writeTextAtomic(
    bmPath,
    `${JSON.stringify({ offset: nextOffset, rotatedCount, updatedAt: new Date(nowMs).toISOString() }, null, 2)}\n`,
  );

  return {
    ok: true,
    items: ordered,
    expressCount: express.length,
    agedPromotedCount: agedNormal.length,
    normalCount: normal.length,
    startOffset,
    endOffset,
    nextOffset,
    rotated,
    rotatedTo,
  };
}

// ---------------------------------------------------------------------------
// 4. Live IPC Tray Handoff (confirm delivery before consuming tray files)
// ---------------------------------------------------------------------------

function isIpcDeliveryConfirmed(res) {
  return Boolean(res && res.ok !== false && res.fallback !== true);
}

export async function handoffTrayViaIpc({
  trayPath,
  endpoint = null,
  client = null,
  action = 'inbox_push',
  consume = true,
  nowMs = Date.now(),
  archivePrefix = 'tray',
} = {}) {
  const drained = drainAllTrayFiles({
    trayPath,
    archivePrefix,
    nowMs,
    consume: false,
  });

  if (!drained.items || drained.items.length === 0) {
    return { ok: true, sentCount: 0, drained };
  }

  const ownsClient = !client;
  const ipcClient = client || createIpcClient({ endpoint });
  const op = String(action || 'inbox_push').trim() || 'inbox_push';

  try {
    if (op === 'action_buffer') {
      const res = typeof ipcClient.bufferActions === 'function'
        ? await ipcClient.bufferActions(drained.items)
        : await ipcClient.request('action_buffer', { events: drained.items });
      if (!isIpcDeliveryConfirmed(res)) {
        return {
          ok: false,
          sentCount: 0,
          drained,
          error: (res && (res.error || res.reason)) || 'IPC_DELIVERY_FAILED',
          fallback: Boolean(res && res.fallback),
        };
      }
    } else {
      for (const item of drained.items) {
        let res;
        if (op === 'inbox_push' && typeof ipcClient.pushInbox === 'function') {
          res = await ipcClient.pushInbox(item);
        } else {
          res = await ipcClient.request(op, { item });
        }
        if (!isIpcDeliveryConfirmed(res)) {
          return {
            ok: false,
            sentCount: 0,
            drained,
            error: (res && (res.error || res.reason)) || 'IPC_DELIVERY_FAILED',
            fallback: Boolean(res && res.fallback),
          };
        }
      }
    }

    if (consume !== false) {
      drainAllTrayFiles({
        trayPath,
        archivePrefix,
        nowMs,
        consume: true,
      });
    }

    return {
      ok: true,
      sentCount: drained.items.length,
      drained,
    };
  } catch (err) {
    return {
      ok: false,
      sentCount: 0,
      drained,
      error: String((err && err.message) || err),
    };
  } finally {
    if (ownsClient && ipcClient && typeof ipcClient.close === 'function') {
      try {
        ipcClient.close();
      } catch {}
    }
  }
}
