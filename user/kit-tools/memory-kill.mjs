// U2 (EVT-0461 Spoke C): Carbon Kill-Switch (kit-guard/<rec>/memory-kill.json).
// Format: { mode: 'off'|'soft'|'hard', epoch, reason, at } <= 4096 B pure ASCII.
// Enforces O_NOFOLLOW, ancestor symlink/junction rejection, nlink===1, monotonic epoch,
// and fail-closed exitCode=2 on tamper, oversize, corrupt JSON, rollback, or delete-while-killed.
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { hasSymlinkAncestor, recordNameOf } from './contracts.mjs';
import { assertSafeRegularFile, MemorySecurityError } from './memory-core.mjs';

export const KILL_MAX_BYTES = 4096;
export const KILL_MODES = Object.freeze(['off', 'soft', 'hard']);

const PRINTABLE_ASCII_TEXT = /^[\x20-\x7e\r\n\t]*$/;
const OPEN_READ_FLAGS = fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0);

function isObject(v) {
	return v !== null && typeof v === 'object' && !Array.isArray(v);
}

function normalizeMode(rawMode, rawFlag) {
	const val = rawFlag !== undefined && rawFlag !== null ? String(rawFlag) : String(rawMode ?? '');
	const stripped = val.trim().toLowerCase().replace(/^--/, '');
	if (!KILL_MODES.includes(stripped)) {
		throw new MemorySecurityError(`invalid kill mode: ${JSON.stringify(val)}`, 'INVALID_KILL_MODE');
	}
	return stripped;
}

function sentinelPathFor(killPath) {
	return path.join(path.dirname(killPath), 'memory-kill.epoch.json');
}

function writeAtomic(filePath, content) {
	const dir = path.dirname(filePath);
	fs.mkdirSync(dir, { recursive: true });
	const tmp = `${filePath}.${crypto.randomBytes(6).toString('hex')}.tmp`;
	fs.writeFileSync(tmp, content, { encoding: 'utf8', mode: 0o600 });
	fs.renameSync(tmp, filePath);
}

function readSafeJsonNoFollow(filePath, stopAt) {
	const abs = path.resolve(filePath);
	if (hasSymlinkAncestor(abs, stopAt)) {
		throw new MemorySecurityError(`kill path traverses symlink or junction: ${abs}`, 'SYMLINK_REJECTED');
	}
	const st = assertSafeRegularFile(abs, { maxBytes: KILL_MAX_BYTES, stopAt });
	if (!st) return null;

	let fd;
	try {
		fd = fs.openSync(abs, OPEN_READ_FLAGS);
		const fst = fs.fstatSync(fd);
		if (!fst.isFile()) {
			throw new MemorySecurityError(`kill file is not a regular file: ${abs}`, 'NOT_REGULAR_FILE');
		}
		if (fst.nlink !== 1) {
			throw new MemorySecurityError(`kill file hardlink rejected (nlink=${fst.nlink}): ${abs}`, 'HARDLINK_REJECTED');
		}
		if (fst.size > KILL_MAX_BYTES) {
			throw new MemorySecurityError(`kill file exceeds ${KILL_MAX_BYTES} bytes (${fst.size}): ${abs}`, 'FILE_OVERSIZE');
		}
		const buf = Buffer.allocUnsafe(fst.size);
		let offset = 0;
		while (offset < fst.size) {
			const read = fs.readSync(fd, buf, offset, fst.size - offset, offset);
			if (read === 0) break;
			offset += read;
		}
		const text = buf.subarray(0, offset).toString('utf8');
		if (!PRINTABLE_ASCII_TEXT.test(text)) {
			throw new MemorySecurityError(`kill file contains non-ASCII or control bytes: ${abs}`, 'NON_ASCII_KILL_FILE');
		}
		try {
			return JSON.parse(text);
		} catch {
			throw new MemorySecurityError(`corrupt kill JSON: ${abs}`, 'CORRUPT_KILL_JSON');
		}
	} catch (err) {
		if (err instanceof MemorySecurityError) throw err;
		if (err && (err.code === 'ELOOP' || err.code === 'EINVAL')) {
			throw new MemorySecurityError(`O_NOFOLLOW rejected symlink: ${abs}`, 'SYMLINK_REJECTED');
		}
		throw new MemorySecurityError(`failed reading kill file ${abs}: ${err.message}`, 'KILL_READ_FAULT');
	} finally {
		if (fd !== undefined) {
			try { fs.closeSync(fd); } catch { /* ignore close fault */ }
		}
	}
}

function validateKillDoc(doc, label = 'memory-kill.json') {
	if (!isObject(doc)) {
		throw new MemorySecurityError(`${label} is not an object`, 'INVALID_KILL_DOC');
	}
	if (!KILL_MODES.includes(doc.mode)) {
		throw new MemorySecurityError(`${label} has invalid mode: ${JSON.stringify(doc.mode)}`, 'INVALID_KILL_MODE');
	}
	if (!Number.isSafeInteger(doc.epoch) || doc.epoch < 0) {
		throw new MemorySecurityError(`${label} has invalid epoch: ${JSON.stringify(doc.epoch)}`, 'INVALID_KILL_EPOCH');
	}
	if (label === 'memory-kill.json') {
		if (typeof doc.reason !== 'string') {
			throw new MemorySecurityError(`${label} reason must be a string`, 'INVALID_KILL_REASON');
		}
		if (typeof doc.at !== 'string' || Number.isNaN(Date.parse(doc.at))) {
			throw new MemorySecurityError(`${label} at must be an ISO timestamp`, 'INVALID_KILL_TIME');
		}
	}
}

export function resolveKillPath({ killPath = null, claudeHome = null, repoRoot = null, recordName = null } = {}) {
	if (killPath) return path.resolve(killPath);
	const home = claudeHome
		? path.resolve(claudeHome)
		: path.resolve(process.env.KIT_CLAUDE_HOME || process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), '.claude'));
	const rec = recordName || recordNameOf(repoRoot || process.cwd());
	return path.join(home, 'kit-guard', rec, 'memory-kill.json');
}

/**
 * Read and verify the Carbon kill-switch state. Fails closed with exitCode=2 on
 * symlink/junction/hardlink, oversize, corrupt JSON, epoch rollback, or deletion while killed-*.
 */
export function readKillState(opts = {}) {
	const killPath = resolveKillPath(opts);
	const stopAt = opts.stopAt || null;
	const sentinelPath = sentinelPathFor(killPath);

	const doc = readSafeJsonNoFollow(killPath, stopAt);
	const sentinel = readSafeJsonNoFollow(sentinelPath, stopAt);

	if (sentinel !== null) {
		validateKillDoc(sentinel, 'memory-kill.epoch.json');
	}

	if (doc === null) {
		if (sentinel !== null && (sentinel.mode === 'soft' || sentinel.mode === 'hard')) {
			throw new MemorySecurityError(
				`memory-kill.json deleted while killed-${sentinel.mode} (epoch ${sentinel.epoch})`,
				'KILL_FILE_DELETED',
			);
		}
		return {
			mode: 'off',
			epoch: sentinel ? sentinel.epoch : 0,
			reason: 'default',
			at: null,
			killed: false,
			path: killPath,
		};
	}

	validateKillDoc(doc, 'memory-kill.json');

	if (sentinel !== null) {
		if (doc.epoch < sentinel.epoch) {
			throw new MemorySecurityError(
				`kill epoch rollback detected (${doc.epoch} < ${sentinel.epoch})`,
				'KILL_EPOCH_ROLLBACK',
			);
		}
		if (doc.epoch === sentinel.epoch && doc.mode !== sentinel.mode) {
			throw new MemorySecurityError(
				`kill mode changed without advancing epoch (${sentinel.mode} -> ${doc.mode} at epoch ${doc.epoch})`,
				'KILL_EPOCH_CONFLICT',
			);
		}
	}

	return {
		mode: doc.mode,
		epoch: doc.epoch,
		reason: doc.reason,
		at: doc.at,
		killed: doc.mode === 'soft' || doc.mode === 'hard',
		path: killPath,
	};
}

/**
 * Write a new kill-switch state (--soft, --hard, or --off) enforcing strictly monotonic epochs.
 */
export function writeKillState(opts = {}) {
	const killPath = resolveKillPath(opts);
	const stopAt = opts.stopAt || null;
	const mode = normalizeMode(opts.mode, opts.flag);

	const prev = readKillState({ ...opts, killPath });
	const nextEpoch = opts.epoch !== undefined ? opts.epoch : prev.epoch + 1;

	if (!Number.isSafeInteger(nextEpoch) || nextEpoch < 0) {
		throw new MemorySecurityError(`invalid kill epoch: ${JSON.stringify(nextEpoch)}`, 'INVALID_KILL_EPOCH');
	}
	if (nextEpoch < prev.epoch) {
		throw new MemorySecurityError(`kill epoch rollback rejected (${nextEpoch} < ${prev.epoch})`, 'KILL_EPOCH_ROLLBACK');
	}
	if (mode !== prev.mode && nextEpoch <= prev.epoch) {
		throw new MemorySecurityError(
			`kill state transition (${prev.mode} -> ${mode}) requires strictly higher epoch (> ${prev.epoch})`,
			'KILL_EPOCH_NOT_MONOTONIC',
		);
	}

	const at = opts.at && !Number.isNaN(Date.parse(opts.at)) ? String(opts.at) : new Date().toISOString();
	const reason = String(opts.reason ?? '').replace(/[^\x20-\x7e]/g, '').trim();
	const doc = { mode, epoch: nextEpoch, reason, at };
	const payload = `${JSON.stringify(doc)}\n`;
	if (Buffer.byteLength(payload, 'utf8') > KILL_MAX_BYTES) {
		throw new MemorySecurityError(`kill state payload exceeds ${KILL_MAX_BYTES} bytes`, 'FILE_OVERSIZE');
	}

	const sentinelPayload = `${JSON.stringify({ mode, epoch: nextEpoch, at })}\n`;
	writeAtomic(killPath, payload);
	writeAtomic(sentinelPathFor(killPath), sentinelPayload);

	return {
		...doc,
		killed: mode === 'soft' || mode === 'hard',
		path: killPath,
	};
}

/**
 * Return true if memory delivery is currently killed (soft or hard).
 * Propagates MemorySecurityError (exitCode=2) fail-closed on any tamper or deletion fault.
 */
export function isMemoryKilled(opts = {}) {
	return readKillState(opts).killed;
}

/**
 * Day-1 kill-switch canary drill executed in an isolated temporary directory.
 */
export function runKillCanaryDrill() {
	const drillDir = fs.mkdtempSync(path.join(os.tmpdir(), 'kit-kill-canary-'));
	const killPath = path.join(drillDir, 'memory-kill.json');
	const checks = [];
	const record = (name, ok) => checks.push({ name, ok: Boolean(ok) });

	try {
		const initial = readKillState({ killPath, stopAt: drillDir });
		record('default_off', initial.mode === 'off' && initial.killed === false);

		const soft = writeKillState({ killPath, flag: '--soft', epoch: 1, reason: 'canary-soft', stopAt: drillDir });
		record('soft_kills', soft.mode === 'soft' && isMemoryKilled({ killPath, stopAt: drillDir }) === true);

		const hard = writeKillState({ killPath, flag: '--hard', epoch: 2, reason: 'canary-hard', stopAt: drillDir });
		record('hard_kills', hard.mode === 'hard' && isMemoryKilled({ killPath, stopAt: drillDir }) === true);

		let rollbackBlocked = false;
		try {
			writeKillState({ killPath, flag: '--off', epoch: 1, reason: 'canary-rollback', stopAt: drillDir });
		} catch (err) {
			rollbackBlocked = Boolean(err && err.exitCode === 2 && err.hookFault === true);
		}
		record('epoch_rollback_blocked', rollbackBlocked);

		fs.unlinkSync(killPath);
		let deleteBlocked = false;
		try {
			readKillState({ killPath, stopAt: drillDir });
		} catch (err) {
			deleteBlocked = Boolean(err && err.exitCode === 2 && err.hookFault === true);
		}
		record('delete_while_killed_blocked', deleteBlocked);
	} finally {
		fs.rmSync(drillDir, { recursive: true, force: true });
	}

	const passed = checks.filter((c) => c.ok).length;
	return {
		ok: passed === checks.length,
		passed,
		total: checks.length,
		checks,
	};
}
