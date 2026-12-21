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
	if (!st) return { exists: false, value: null };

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
		let parsed;
		try {
			parsed = JSON.parse(text);
		} catch {
			throw new MemorySecurityError(`corrupt kill JSON: ${abs}`, 'CORRUPT_KILL_JSON');
		}
		if (!isObject(parsed)) {
			throw new MemorySecurityError(`kill file JSON must be an object: ${abs}`, 'INVALID_KILL_DOC');
		}
		return { exists: true, value: parsed };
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

function resolveClaudeHome(claudeHome) {
	const home = claudeHome
		? String(claudeHome)
		: (process.env.KIT_CLAUDE_HOME || process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), '.claude'));
	if (!path.isAbsolute(home) || /(?:^|[\\/])\.\.(?:[\\/]|$)/.test(home)) {
		throw new MemorySecurityError(`invalid claudeHome path: ${home}`, 'INVALID_CLAUDE_HOME');
	}
	return path.resolve(home);
}

function resolveKillPaths({ killPath = null, claudeHome = null, repoRoot = null, recordName = null } = {}) {
	if (killPath) return [path.resolve(killPath)];
	const absHome = resolveClaudeHome(claudeHome);
	const names = new Set();
	if (recordName) {
		names.add(recordName);
	} else {
		const root = repoRoot || process.cwd();
		names.add(recordNameOf(root));
		try {
			names.add(recordNameOf(fs.realpathSync.native(root)));
		} catch { /* folder may not exist yet */ }
	}
	return [...names].map((rec) => path.join(absHome, 'kit-guard', rec, 'memory-kill.json'));
}

export function resolveKillPath(opts = {}) {
	const paths = resolveKillPaths(opts);
	for (const p of paths) {
		if (fs.lstatSync(p, { throwIfNoEntry: false }) || fs.lstatSync(sentinelPathFor(p), { throwIfNoEntry: false })) {
			return p;
		}
	}
	return paths[0];
}

function readSingleKillState(killPath, stopAt) {
	const sentinelPath = sentinelPathFor(killPath);

	const docRes = readSafeJsonNoFollow(killPath, stopAt);
	const sentinelRes = readSafeJsonNoFollow(sentinelPath, stopAt);
	const doc = docRes.exists ? docRes.value : null;
	const sentinel = sentinelRes.exists ? sentinelRes.value : null;

	if (sentinelRes.exists) {
		validateKillDoc(sentinel, 'memory-kill.epoch.json');
	}

	if (!docRes.exists) {
		if (sentinelRes.exists && (sentinel.mode === 'soft' || sentinel.mode === 'hard')) {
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

	if (sentinelRes.exists) {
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

const MODE_SEVERITY = Object.freeze({ off: 0, soft: 1, hard: 2 });

/**
 * Read and verify the Carbon kill-switch state. Checks both repoRoot and realpathSync.native(repoRoot)
 * record names so subfolder/8.3 paths never fail-open as off. Fails closed with exitCode=2 on
 * symlink/junction/hardlink, oversize, corrupt/non-object JSON, epoch rollback, or deletion while killed-*.
 */
export function readKillState(opts = {}) {
	const paths = resolveKillPaths(opts);
	const stopAt = opts.stopAt || null;
	let best = null;
	for (const p of paths) {
		const state = readSingleKillState(p, stopAt);
		if (
			best === null
			|| state.epoch > best.epoch
			|| (state.epoch === best.epoch && MODE_SEVERITY[state.mode] > MODE_SEVERITY[best.mode])
		) {
			best = state;
		}
	}
	return best;
}

/**
 * Write a new kill-switch state (--soft, --hard, or --off) enforcing strictly monotonic epochs.
 */
export function writeKillState(opts = {}) {
	const killPath = resolveKillPath(opts);
	const stopAt = opts.stopAt || null;
	const mode = normalizeMode(opts.mode, opts.flag);

	const prev = readKillState(opts);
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
