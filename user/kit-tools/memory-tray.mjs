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
import {
  createIpcClient,
  DEFAULT_MAX_LINE_BYTES,
} from './memory-ipc.mjs';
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
export const TRAY_MAX_LINE_BYTES = DEFAULT_MAX_LINE_BYTES;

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
      if (released) return false;
      try {
        return fs.existsSync(lockPath) && fs.readFileSync(lockPath, 'utf8').trim() === ownerToken;
      } catch {
        return false;
      }
    },
    touch() {
      if (!this.isHeld()) return false;
      try {
        const now = new Date();
        fs.utimesSync(lockPath, now, now);
        return true;
      } catch {
        return false;
      }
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
        lockHandle.touch();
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
  maxLineBytes = TRAY_MAX_LINE_BYTES,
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
  const line = `${JSON.stringify(row)}\n`;
  const bytes = Buffer.byteLength(line, 'utf8');
  if (Number.isFinite(Number(maxLineBytes)) && Number(maxLineBytes) > 0 && bytes > Number(maxLineBytes)) {
    return {
      ok: false,
      reason: 'note_too_large',
      maxLineBytes: Number(maxLineBytes),
      bytes,
    };
  }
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

function appendQuarantineRecord(quarantinePath, record) {
  if (!quarantinePath) return false;
  if (hasSymlinkAncestor(quarantinePath)) {
    throw new Error(`SYMLINK_GUARD: quarantinePath traverses symlink: ${quarantinePath}`);
  }
  fs.mkdirSync(path.dirname(quarantinePath), { recursive: true });
  fs.appendFileSync(quarantinePath, `${JSON.stringify(record)}\n`, 'utf8');
  return true;
}

function appendQuarantineRawLine(quarantinePath, rawLine) {
  if (!quarantinePath) return false;
  if (hasSymlinkAncestor(quarantinePath)) {
    throw new Error(`SYMLINK_GUARD: quarantinePath traverses symlink: ${quarantinePath}`);
  }
  fs.mkdirSync(path.dirname(quarantinePath), { recursive: true });
  fs.appendFileSync(quarantinePath, `${rawLine}\n`, 'utf8');
  return true;
}

function parseTrayFiles(sourceDir, files, {
  agingMs = TRAY_AGING_MS,
  nowMs = Date.now(),
  quarantinePath = null,
} = {}) {
  const agedNormal = [];
  const express = [];
  const normal = [];
  const drainedFiles = [];
  let seq = 0;
  let tornLines = 0;
  let quarantinedCount = 0;

  for (const fname of files) {
    const fullPath = path.join(sourceDir, fname);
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
          if (quarantinePath) {
            appendQuarantineRawLine(quarantinePath, t);
            quarantinedCount += 1;
          }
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
        if (quarantinePath) {
          appendQuarantineRawLine(quarantinePath, t);
          quarantinedCount += 1;
        }
      }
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
    quarantinedCount,
  };
}

export function drainAllTrayFiles({
  trayPath,
  archivePrefix = 'tray',
  bookmarkPath = null,
  quarantinePath = null,
  agingMs = TRAY_AGING_MS,
  nowMs = Date.now(),
  consume = true,
  lockHeld = false,
  lockMaxWaitMs = 2000,
} = {}) {
  if (!trayPath) throw new Error('TRAY_PATH_REQUIRED');
  if (hasSymlinkAncestor(trayPath)) {
    throw new Error(`SYMLINK_GUARD: trayPath traverses symlink: ${trayPath}`);
  }
  const dir = path.dirname(trayPath);
  const fileName = path.basename(trayPath);
  const lockPath = path.join(dir, '.tray.lock');
  const bmPath = bookmarkPath || `${trayPath}.bookmark.json`;
  if (hasSymlinkAncestor(bmPath)) {
    throw new Error(`SYMLINK_GUARD: bookmarkPath traverses symlink: ${bmPath}`);
  }
  if (quarantinePath && hasSymlinkAncestor(quarantinePath)) {
    throw new Error(`SYMLINK_GUARD: quarantinePath traverses symlink: ${quarantinePath}`);
  }

  if (!fs.existsSync(dir)) {
    return {
      ok: true,
      items: [],
      drainedFiles: [],
      expressCount: 0,
      agedPromotedCount: 0,
      normalCount: 0,
      tornLines: 0,
      quarantinedCount: 0,
    };
  }

  const runDrain = () => {
    const { files, archiveFiles } = listTrayFilesSorted(dir, { fileName, archivePrefix });
    const parsed = parseTrayFiles(dir, files, { agingMs, nowMs, quarantinePath });

    if (consume && parsed.drainedFiles.length > 0) {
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

    return parsed;
  };

  return lockHeld ? runDrain() : withTrayLock(lockPath, runDrain, { maxWaitMs: lockMaxWaitMs });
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

function stripDrainMeta(item) {
  if (!item || typeof item !== 'object') return item;
  const {
    _seq: _ignoredSeq,
    _ageMs: _ignoredAgeMs,
    _sourceFile: _ignoredSourceFile,
    _promotedByAging: _ignoredPromotedByAging,
    ...clean
  } = item;
  return clean;
}

export async function handoffTrayViaIpc({
  trayPath,
  endpoint = null,
  client = null,
  action = 'inbox_push',
  consume = true,
  nowMs = Date.now(),
  archivePrefix = 'tray',
  bookmarkPath = null,
  quarantinePath = null,
  agingMs = TRAY_AGING_MS,
  lockMaxWaitMs = 2000,
} = {}) {
  let inflightDir = null;
  let inflightSettled = false;
  let recoveryAttempted = false;
  let claimedArchives = [];
  let claimedActive = false;
  let drained = null;
  const settledIndices = new Set();
  let sentCount = 0;
  let quarantinedCount = 0;
  let dir = null;
  let fileName = null;
  let lockPath = null;
  let ownsClient = false;
  let ipcClient = null;

  const recoverInflight = async () => {
    if (!inflightDir || inflightSettled) return true;
    recoveryAttempted = true;
    if (!fs.existsSync(inflightDir)) {
      inflightSettled = true;
      inflightDir = null;
      return true;
    }

    const parsedItems = drained && Array.isArray(drained.items) ? drained.items : null;
    if (parsedItems && settledIndices.size >= parsedItems.length) {
      try { fs.rmSync(inflightDir, { recursive: true, force: true }); } catch {}
      inflightSettled = true;
      inflightDir = null;
      return true;
    }

    const doRecover = () => {
      if (!inflightDir || !fs.existsSync(inflightDir)) return;
      if (settledIndices.size === 0 || !parsedItems) {
        const overflowChunks = [];
        const handledSnapNames = new Set();
        for (const arch of claimedArchives) {
          handledSnapNames.add(arch);
          const snapFile = path.join(inflightDir, arch);
          const origFile = path.join(dir, arch);
          if (!fs.existsSync(snapFile)) continue;
          if (!fs.existsSync(origFile)) {
            fs.renameSync(snapFile, origFile);
          } else {
            const raw = fs.readFileSync(snapFile, 'utf8');
            if (raw) overflowChunks.push(raw.endsWith('\n') ? raw : `${raw}\n`);
          }
        }
        if (claimedActive) {
          handledSnapNames.add(fileName);
          const snapActive = path.join(inflightDir, fileName);
          if (fs.existsSync(snapActive)) {
            if (!fs.existsSync(trayPath) && overflowChunks.length === 0) {
              fs.renameSync(snapActive, trayPath);
            } else {
              const raw = fs.readFileSync(snapActive, 'utf8');
              if (raw) overflowChunks.push(raw.endsWith('\n') ? raw : `${raw}\n`);
            }
          }
        }
        for (const entry of fs.readdirSync(inflightDir)) {
          if (handledSnapNames.has(entry)) continue;
          const extraPath = path.join(inflightDir, entry);
          try {
            if (!fs.statSync(extraPath).isFile()) continue;
            const raw = fs.readFileSync(extraPath, 'utf8');
            if (raw) overflowChunks.push(raw.endsWith('\n') ? raw : `${raw}\n`);
          } catch {}
        }
        if (overflowChunks.length > 0) {
          const existing = fs.existsSync(trayPath) ? fs.readFileSync(trayPath, 'utf8') : '';
          writeTextAtomic(trayPath, `${overflowChunks.join('')}${existing}`);
        }
      } else {
        const remainingItems = parsedItems
          .filter((_, idx) => !settledIndices.has(idx))
          .map(stripDrainMeta);
        if (remainingItems.length > 0) {
          const requeueText = remainingItems.map((it) => `${JSON.stringify(it)}\n`).join('');
          const existing = fs.existsSync(trayPath) ? fs.readFileSync(trayPath, 'utf8') : '';
          writeTextAtomic(trayPath, `${requeueText}${existing}`);
        }
      }
    };

    const maxAttempts = 4;
    let lastRecoveryErr = null;
    for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
      const waitMs = attempt === 0
        ? lockMaxWaitMs
        : Math.min(2000, Math.max(Number(lockMaxWaitMs) || 0, 250) * attempt);
      try {
        withTrayLock(lockPath, doRecover, { maxWaitMs: waitMs });
        try { fs.rmSync(inflightDir, { recursive: true, force: true }); } catch {}
        inflightSettled = true;
        inflightDir = null;
        return true;
      } catch (recErr) {
        lastRecoveryErr = recErr;
        const msg = String((recErr && recErr.message) || recErr);
        if (!msg.includes('TRAY_LOCK_TIMEOUT') || attempt === maxAttempts - 1) {
          break;
        }
        await new Promise((resolve) => setTimeout(resolve, 25 * (attempt + 1)));
      }
    }
    return { ok: false, error: lastRecoveryErr };
  };

  try {
    if (!trayPath) throw new Error('TRAY_PATH_REQUIRED');
    if (hasSymlinkAncestor(trayPath)) {
      throw new Error(`SYMLINK_GUARD: trayPath traverses symlink: ${trayPath}`);
    }
    dir = path.dirname(trayPath);
    fileName = path.basename(trayPath);
    lockPath = path.join(dir, '.tray.lock');
    const bmPath = bookmarkPath || `${trayPath}.bookmark.json`;
    if (hasSymlinkAncestor(bmPath)) {
      throw new Error(`SYMLINK_GUARD: bookmarkPath traverses symlink: ${bmPath}`);
    }
    if (quarantinePath && hasSymlinkAncestor(quarantinePath)) {
      throw new Error(`SYMLINK_GUARD: quarantinePath traverses symlink: ${quarantinePath}`);
    }

    if (!fs.existsSync(dir)) {
      return {
        ok: true,
        sentCount: 0,
        quarantinedCount: 0,
        drained: {
          ok: true,
          items: [],
          drainedFiles: [],
          expressCount: 0,
          agedPromotedCount: 0,
          normalCount: 0,
          tornLines: 0,
          quarantinedCount: 0,
        },
      };
    }

    if (consume !== false) {
      const claim = withTrayLock(lockPath, () => {
        const { files, archiveFiles, hasActive } = listTrayFilesSorted(dir, { fileName, archivePrefix });
        if (files.length === 0) {
          return { claimedFiles: [], snapshotDir: null };
        }
        const snapshotDir = path.join(dir, `.inflight-${crypto.randomUUID()}`);
        fs.mkdirSync(snapshotDir, { recursive: true });
        inflightDir = snapshotDir;
        const moved = [];
        for (const arch of archiveFiles) {
          const src = path.join(dir, arch);
          if (fs.existsSync(src)) {
            fs.renameSync(src, path.join(snapshotDir, arch));
            moved.push(arch);
            claimedArchives.push(arch);
          }
        }
        if (hasActive && fs.existsSync(trayPath)) {
          fs.renameSync(trayPath, path.join(snapshotDir, fileName));
          moved.push(fileName);
          claimedActive = true;
        }
        if (moved.length > 0 && fs.existsSync(bmPath)) {
          writeTextAtomic(
            bmPath,
            `${JSON.stringify({ offset: 0, rotatedCount: 0, updatedAt: new Date(nowMs).toISOString() }, null, 2)}\n`,
          );
        }
        return {
          claimedFiles: moved,
          snapshotDir,
        };
      }, { maxWaitMs: lockMaxWaitMs });

      if (claim.claimedFiles.length === 0) {
        if (inflightDir) {
          try { fs.rmSync(inflightDir, { recursive: true, force: true }); } catch {}
          inflightSettled = true;
          inflightDir = null;
        }
        return {
          ok: true,
          sentCount: 0,
          quarantinedCount: 0,
          drained: {
            ok: true,
            items: [],
            drainedFiles: [],
            expressCount: 0,
            agedPromotedCount: 0,
            normalCount: 0,
            tornLines: 0,
            quarantinedCount: 0,
          },
        };
      }

      drained = parseTrayFiles(inflightDir, claim.claimedFiles, {
        agingMs,
        nowMs,
        quarantinePath,
      });
    } else {
      drained = drainAllTrayFiles({
        trayPath,
        archivePrefix,
        bookmarkPath: bmPath,
        quarantinePath,
        agingMs,
        nowMs,
        consume: false,
        lockMaxWaitMs,
      });
    }

    quarantinedCount = drained.quarantinedCount || 0;

    if (!drained.items || drained.items.length === 0) {
      if (inflightDir) {
        try { fs.rmSync(inflightDir, { recursive: true, force: true }); } catch {}
        inflightSettled = true;
        inflightDir = null;
      }
      return { ok: true, sentCount: 0, quarantinedCount, drained };
    }

    ownsClient = !client;
    ipcClient = client || createIpcClient({ endpoint });
    const op = String(action || 'inbox_push').trim() || 'inbox_push';

    let undelivered = [];
    let failureError = null;
    let failureFallback = false;

    if (op === 'action_buffer') {
      const cleanItems = drained.items.map(stripDrainMeta);
      let res;
      try {
        res = typeof ipcClient.bufferActions === 'function'
          ? await ipcClient.bufferActions(cleanItems)
          : await ipcClient.request('action_buffer', { events: cleanItems });
      } catch (sendErr) {
        undelivered = cleanItems;
        failureError = String((sendErr && sendErr.message) || sendErr);
      }
      if (!failureError) {
        if (isIpcDeliveryConfirmed(res)) {
          sentCount = cleanItems.length;
          for (let i = 0; i < cleanItems.length; i += 1) {
            settledIndices.add(i);
          }
        } else if (res && res.permanent === true) {
          for (let i = 0; i < cleanItems.length; i += 1) {
            const item = cleanItems[i];
            if (quarantinePath) {
              appendQuarantineRecord(quarantinePath, {
                item,
                error: (res && (res.error || res.reason)) || 'permanent_rejection',
                quarantinedAt: new Date(nowMs).toISOString(),
                reason: 'ipc_permanent_reject',
              });
            }
            settledIndices.add(i);
            quarantinedCount += 1;
          }
        } else {
          undelivered = cleanItems;
          failureError = (res && (res.error || res.reason)) || 'IPC_DELIVERY_FAILED';
          failureFallback = Boolean(res && res.fallback);
        }
      }
    } else {
      for (let i = 0; i < drained.items.length; i += 1) {
        const cleanItem = stripDrainMeta(drained.items[i]);
        let res;
        try {
          if (op === 'inbox_push' && typeof ipcClient.pushInbox === 'function') {
            res = await ipcClient.pushInbox(cleanItem);
          } else {
            res = await ipcClient.request(op, { item: cleanItem });
          }
        } catch (sendErr) {
          undelivered = drained.items.slice(i).map(stripDrainMeta);
          failureError = String((sendErr && sendErr.message) || sendErr);
          break;
        }
        if (isIpcDeliveryConfirmed(res)) {
          settledIndices.add(i);
          sentCount += 1;
        } else if (res && res.permanent === true) {
          if (quarantinePath) {
            appendQuarantineRecord(quarantinePath, {
              item: cleanItem,
              error: (res && (res.error || res.reason)) || 'permanent_rejection',
              quarantinedAt: new Date(nowMs).toISOString(),
              reason: 'ipc_permanent_reject',
            });
          }
          settledIndices.add(i);
          quarantinedCount += 1;
        } else {
          undelivered = drained.items.slice(i).map(stripDrainMeta);
          failureError = (res && (res.error || res.reason)) || 'IPC_DELIVERY_FAILED';
          failureFallback = Boolean(res && res.fallback);
          break;
        }
      }
    }

    if (consume !== false && inflightDir) {
      if (undelivered.length === 0) {
        try { fs.rmSync(inflightDir, { recursive: true, force: true }); } catch {}
        inflightSettled = true;
        inflightDir = null;
      } else {
        await recoverInflight();
      }
    }

    if (failureError !== null) {
      return {
        ok: false,
        sentCount,
        quarantinedCount,
        drained,
        error: failureError,
        fallback: failureFallback,
      };
    }

    return {
      ok: true,
      sentCount,
      quarantinedCount,
      drained,
    };
  } catch (err) {
    if (inflightDir && !inflightSettled && !recoveryAttempted) {
      await recoverInflight();
    }
    return {
      ok: false,
      sentCount,
      quarantinedCount,
      error: String((err && err.message) || err),
    };
  } finally {
    if (inflightDir && !inflightSettled && !recoveryAttempted) {
      await recoverInflight();
    }
    if (ownsClient && ipcClient && typeof ipcClient.close === 'function') {
      try {
        ipcClient.close();
      } catch {}
    }
  }
}
