#!/usr/bin/env node
// Intake #229-C2 (v2.6.6 Unit U4 STREAM-READERS): pure-Node read-only Stream Registry
// descriptors covering Agents, Build, Sweep, CI, Release, Drift, and Scorecard.
// Built over Target 3 user/kit-tools/live-snapshot.mjs (single-pass read of the 7 shared
// live logs so U4 and U5 emit identical numbers) and Target 1 user/kit-tools/safe-read.mjs
// (unified 512 KiB bounded no-follow cap aligned with U2 drift-detail.mjs).
// Read-only: 0 writes, 0 network, 0 gh spawns, pure ASCII, rollbackLatchPath: null.
import fs from 'node:fs';
import path from 'node:path';
import { activeLeases, EVENT_KINDS } from './contracts.mjs';
import { LEDGER_FILES, ROW_MAX_BYTES, validateLedgerRow } from './ledger.mjs';
import {
	REDACTED_PATH,
	readSafeJson,
	readSafeJsonl,
	resolveLiveSnapshot,
	scrubLiveText,
} from './live-snapshot.mjs';
import { RECORD_PATHS } from './merge-gate.mjs';
import {
	SAFE_READ_MAX_BYTES,
	SafeReadError,
	hasSymlinkAncestor,
	readBoundedText,
} from './safe-read.mjs';
import safeSpawn from './safe-spawn.cjs';
import { evaluateShadowWindow, GRADUATION_MIN_RUNS } from './shadow-graduation.mjs';
import { runDirectly } from './tool-helpers.cjs';
import { resolveCommonDir } from './kit-tools-util-core.mjs';
import { discoverAgentTelemetry } from './agent-telemetry-discover.mjs';

export const STREAM_READERS_SCHEMA_VERSION = 1;
export const MAX_STREAM_LOG_BYTES = SAFE_READ_MAX_BYTES;
export const MAX_RECENT_ROWS = 50;
export const DEFAULT_STREAK_TARGET = 10;
export const DEFAULT_SPAWN_TTL_MS = 15 * 60 * 1000;
export const STREAM_READERS_ROLLBACK_CONFIG = Object.freeze({
	rollbackLatchPath: null,
});

const MAX_LANES = 4;
const STATE_MAX_BYTES = 16384;
const GUARD_OPEN_LOG = 'kit-guard-open.log';
const LANE_STATE_FILE = 'kit-lane-state.json';
const NON_ACTIVE_VERDICTS = new Set(['refuted', 'duplicate', 'out-of-scope', 'false-positive']);

const BUILD_EVENT_KINDS = new Set(
	['build-stage', 'unit-close', 'phase-handoff', 'phase-ack', 'plan-lock'].filter((k) => EVENT_KINDS.includes(k)),
);

const EXTRA_HOST_PATH_RE_G = /(?<![\w.~-])\/(?:private\/var\/folders|var\/folders|tmp|mnt\/[a-z])\/[^\s"',;)|<>]*/g;
const SEMVER_STRICT_RE = /^[0-9]+\.[0-9]+\.[0-9]+(?:-[A-Za-z0-9.-]+)?$/;
const MERGE_GATE_ARMED_RE = /^(\S+)\s+ARMED\s+(\S+)\s+([0-9a-f]{7,40})(?:\s+(.*))?$/i;
const MERGE_GATE_DISARMED_RE = /^(\S+)\s+DISARMED\s+([1-9]\d*)\b/;
const MERGE_GATE_AUTOFIX_RE = /^(\S+)\s+AUTOFIX\s+([1-9]\d*)\s+([0-9a-f]{7,40})\b/i;
const PR_URL_RE = /\/pull\/([1-9]\d*)(?:[/?#]|$)/;
const LEASE_MSG_RE = /^(acquire|release)\s+(\S+)/;

const isObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const foldPath = (p, platform = process.platform) => {
	const s = String(p).replace(/^\\\\\?\\UNC\\/, '\\\\').replace(/^\\\\\?\\/, '');
	return platform === 'win32' || platform === 'darwin' ? s.toLowerCase() : s;
};

function clampCap(maxBytes, upper = SAFE_READ_MAX_BYTES) {
	const ceiling = Math.min(SAFE_READ_MAX_BYTES, Math.max(0, Math.floor(upper)));
	if (maxBytes == null || maxBytes === '' || typeof maxBytes === 'boolean') return ceiling;
	const n = Number(maxBytes);
	return Number.isFinite(n) && n >= 0 ? Math.min(Math.floor(n), ceiling) : ceiling;
}

function isInsideDir(parentDir, childPath, platform = process.platform) {
	const rel = path.relative(foldPath(parentDir, platform), foldPath(childPath, platform));
	return rel !== '' && rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel);
}

/** Scrubs secrets (SECRET_VALUE), host paths, traversal segments, and non-ASCII bytes. */
export function sanitizeStreamText(val, max = 160) {
	if (typeof val !== 'string') return '';
	let s = scrubLiveText(val);
	s = s.replace(EXTRA_HOST_PATH_RE_G, REDACTED_PATH);
	s = s.replace(/[^\x20-\x7e]/g, ' ').trim();
	return s.length > max ? s.slice(0, max) : s;
}

function sanitizeOpt(val, max = 160) {
	const s = sanitizeStreamText(val, max);
	return s || null;
}

function firstError(...codes) {
	for (const c of codes) {
		if (c) return sanitizeOpt(String(c), 48);
	}
	return null;
}

function outsideRepoLabel(clean) {
	const base = path.win32.basename(path.posix.basename(clean)).replace(/[^\x20-\x7e]/g, '');
	const safe = base && base !== '.' && base !== '..' ? sanitizeStreamText(base, 80) : '';
	return `[outside-repo]/${safe || 'unknown'}`;
}

function isAbsoluteOrHostPath(clean) {
	return path.isAbsolute(clean) || /^[A-Za-z]:[\\/]/.test(clean) || /^\\\\/.test(clean);
}

function normalizeLoggedPath(rawPath, realRoot, platform = process.platform) {
	if (typeof rawPath !== 'string' || !rawPath.trim()) return '(unknown)';
	const clean = rawPath.replace(/[^\x20-\x7e]/g, '').trim();
	if (!clean) return '(unknown)';
	if (clean === REDACTED_PATH || clean.includes(REDACTED_PATH)) {
		return '[outside-repo]/redacted';
	}
	const posixClean = clean.replace(/\\/g, '/');
	const posixNorm = path.posix.normalize(posixClean);
	const climbsOut = posixNorm === '..' || posixNorm.startsWith('../');

	if (realRoot) {
		const abs = isAbsoluteOrHostPath(clean) ? path.resolve(clean) : path.resolve(realRoot, clean);
		const rel = path.relative(foldPath(realRoot, platform), foldPath(abs, platform));
		if (rel === '') return '.';
		if (rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel)) {
			const origRel = path.relative(realRoot, abs).split(path.sep).join('/');
			return sanitizeStreamText(origRel, 160) || '(unknown)';
		}
		return outsideRepoLabel(clean);
	}
	if (isAbsoluteOrHostPath(clean) || climbsOut) {
		return outsideRepoLabel(clean);
	}
	return sanitizeStreamText(posixNorm, 160) || '(unknown)';
}

function resolveRealRoot(root, fsImpl = fs) {
	if (typeof root !== 'string' || !root.trim()) return null;
	const realNative = fsImpl && fsImpl.realpathSync && (fsImpl.realpathSync.native || fsImpl.realpathSync);
	if (typeof realNative === 'function') {
		try { return realNative(root); } catch { /* fall back to resolved path */ }
	}
	return path.resolve(root);
}

function commonDirOf(opts) {
	if (!opts || typeof opts !== 'object') return null;
	if (typeof opts.commonDir === 'string' && opts.commonDir.trim()) return opts.commonDir;
	if (typeof opts.common === 'string' && opts.common.trim()) return opts.common;
	return null;
}

function repoRootOf(opts) {
	if (!opts || typeof opts !== 'object') return null;
	if (typeof opts.root === 'string' && opts.root.trim()) return opts.root;
	if (typeof opts.repoRoot === 'string' && opts.repoRoot.trim()) return opts.repoRoot;
	return null;
}

function safeVersionString(raw) {
	if (typeof raw !== 'string') return null;
	const trimmed = raw.trim();
	if (!trimmed || trimmed.includes('..') || trimmed.includes('/') || trimmed.includes('\\')) return null;
	return SEMVER_STRICT_RE.test(trimmed) ? trimmed : null;
}

function readRepoVersion(root, opts = {}) {
	if (opts && opts._repoVersion) return opts._repoVersion;
	if (!root || typeof root !== 'string' || !root.trim() || root.includes('\0')) {
		return { version: null, symlinkBlocked: false, readError: null };
	}
	const platform = opts.platform || process.platform;
	const fsImpl = opts.fs || fs;
	const absRoot = path.resolve(root);
	const file = path.join(absRoot, 'VERSION');
	try {
		const text = readBoundedText(file, { maxBytes: 256, stopAt: absRoot, platform, fs: fsImpl });
		const realNative = fsImpl.realpathSync && (fsImpl.realpathSync.native || fsImpl.realpathSync);
		if (typeof realNative === 'function') {
			try {
				if (!isInsideDir(realNative(absRoot), realNative(file), platform)) {
					return { version: null, symlinkBlocked: true, readError: null };
				}
			} catch {
				return { version: null, symlinkBlocked: false, readError: 'FILE_CHANGED' };
			}
		}
		return { version: safeVersionString(text), symlinkBlocked: false, readError: null };
	} catch (err) {
		if (err instanceof SafeReadError) {
			if (err.code === 'MISSING_FILE') return { version: null, symlinkBlocked: false, readError: null };
			if (err.code === 'SYMLINK_REJECTED' || err.code === 'HARDLINK_REJECTED') {
				return { version: null, symlinkBlocked: true, readError: null };
			}
			return { version: null, symlinkBlocked: false, readError: err.code };
		}
		return { version: null, symlinkBlocked: false, readError: 'READ_FAULT' };
	}
}

function readKitConfig(root, maxBytes, opts = {}) {
	if (opts._kitConfig) return opts._kitConfig;
	if (!root || typeof root !== 'string' || !root.trim() || root.includes('\0')) {
		return { data: null, missing: true, truncated: false, symlinkBlocked: false, readError: null };
	}
	const absRoot = path.resolve(root);
	return readSafeJson(path.join(absRoot, 'kit.config.json'), {
		maxBytes: clampCap(maxBytes),
		stopAt: absRoot,
		platform: opts.platform || process.platform,
		fs: opts.fs || fs,
	});
}

/**
 * Single bounded no-follow read for docs/ledger/<kind>.jsonl via safe-read.mjs (unified 512 KiB
 * cap aligned with U2 drift-detail.mjs). Splits symlinkBlocked vs readError and validates every
 * row against ledger.mjs validateLedgerRow + ROW_MAX_BYTES.
 */
export function readLedgerSafe(root, kind, maxBytes = MAX_STREAM_LOG_BYTES, opts = {}) {
	if (!root || typeof root !== 'string' || !root.trim() || root.includes('\0') || !Object.hasOwn(LEDGER_FILES, kind)) {
		return { rows: [], skippedLines: 0, truncated: false, symlinkBlocked: false, readError: null };
	}
	const platform = opts.platform || process.platform;
	const fsImpl = opts.fs || fs;
	const cap = clampCap(maxBytes, MAX_STREAM_LOG_BYTES);
	const absRoot = path.resolve(root);
	const ledgerDir = path.join(absRoot, 'docs', 'ledger');
	if (hasSymlinkAncestor(ledgerDir, absRoot, { platform, fs: fsImpl })) {
		return { rows: [], skippedLines: 0, truncated: false, symlinkBlocked: true, readError: null };
	}
	const file = path.join(ledgerDir, LEDGER_FILES[kind]);
	let text;
	try {
		text = readBoundedText(file, { maxBytes: cap, stopAt: absRoot, platform, fs: fsImpl });
	} catch (err) {
		if (err instanceof SafeReadError) {
			if (err.code === 'MISSING_FILE') {
				return { rows: [], skippedLines: 0, truncated: false, symlinkBlocked: false, readError: null };
			}
			if (err.code === 'SYMLINK_REJECTED' || err.code === 'HARDLINK_REJECTED') {
				return { rows: [], skippedLines: 0, truncated: false, symlinkBlocked: true, readError: null };
			}
			if (err.code === 'FILE_OVERSIZE') {
				return { rows: [], skippedLines: 0, truncated: true, symlinkBlocked: false, readError: 'FILE_OVERSIZE' };
			}
			return { rows: [], skippedLines: 0, truncated: false, symlinkBlocked: false, readError: err.code };
		}
		return { rows: [], skippedLines: 0, truncated: false, symlinkBlocked: false, readError: 'READ_FAULT' };
	}

	const realNative = fsImpl.realpathSync && (fsImpl.realpathSync.native || fsImpl.realpathSync);
	if (typeof realNative === 'function') {
		try {
			if (!isInsideDir(realNative(absRoot), realNative(file), platform)) {
				return { rows: [], skippedLines: 0, truncated: false, symlinkBlocked: true, readError: null };
			}
		} catch {
			return { rows: [], skippedLines: 0, truncated: false, symlinkBlocked: false, readError: 'FILE_CHANGED' };
		}
	}

	// Only parse newline-terminated lines so an in-progress torn trailing write is safely ignored.
	const lastNl = text.lastIndexOf('\n');
	const complete = lastNl >= 0 ? text.slice(0, lastNl) : '';
	const lines = complete ? complete.split('\n').map((l) => l.replace(/\r$/, '')).filter((l) => l.trim() !== '') : [];
	const rows = [];
	let skippedLines = 0;
	for (const line of lines) {
		let parsed;
		try {
			parsed = JSON.parse(line);
		} catch {
			skippedLines += 1;
			continue;
		}
		if (!isObject(parsed) || Buffer.byteLength(line, 'utf8') > ROW_MAX_BYTES || !validateLedgerRow(kind, parsed).ok) {
			skippedLines += 1;
			continue;
		}
		rows.push(parsed);
	}
	return { rows, skippedLines, truncated: false, symlinkBlocked: false, readError: null };
}

/** 1. Agents stream reader: kit-events.jsonl, kit-leases.json, kit-spend-state.json (via live-snapshot), kit.config.json. */
export function readAgentsStream(opts = {}) {
	const cfg = isObject(opts) ? opts : {};
	const root = repoRootOf(cfg);
	const cap = clampCap(cfg.maxBytes);
	const env = cfg.env || process.env;
	const snap = resolveLiveSnapshot({
		commonDir: commonDirOf(cfg),
		maxBytes: cap,
		nowMs: Number.isFinite(cfg.nowMs) ? cfg.nowMs : (Number.isFinite(cfg.now) ? cfg.now : undefined),
		platform: cfg.platform,
		fs: cfg.fs,
		snapshot: cfg.snapshot,
	});
	const effectiveNow = Number.isFinite(cfg.nowMs)
		? cfg.nowMs
		: (Number.isFinite(cfg.now) ? cfg.now : snap.capturedAtMs);
	const effectiveTtl = Number.isFinite(cfg.ttlMs) && cfg.ttlMs >= 0 ? cfg.ttlMs : DEFAULT_SPAWN_TTL_MS;

	const ev = snap.logs.events;
	const leaseRes = snap.logs.leases;
	const spendRes = snap.logs.spendState;
	const cfgRes = readKitConfig(root, cap, cfg);
	const cfgData = isObject(cfgRes.data) ? cfgRes.data : {};
	const glData = isObject(cfgData.goldenLine) ? cfgData.goldenLine : {};
	const glTargets = isObject(glData.rollbackTargets) ? glData.rollbackTargets : {};
	const ckData = isObject(cfgData.cacheKeeper) ? cfgData.cacheKeeper : {};
	const keeperEnabled = Boolean(
		(glData.mode === 'enforce' && glTargets.keeperEnabled === true)
		|| ckData.enabled === true,
	);
	const maxPings = Number.isInteger(ckData.maxPings) && ckData.maxPings >= 0
		? ckData.maxPings
		: (Number.isInteger(glTargets.maxPings) && glTargets.maxPings >= 0
			? glTargets.maxPings
			: (Number.isInteger(glData.maxPings) && glData.maxPings >= 0 ? glData.maxPings : 0));

	const rawLeases = leaseRes.data && Array.isArray(leaseRes.data.leases) ? leaseRes.data.leases : [];
	const liveLeases = activeLeases(rawLeases, effectiveNow).map((l) => ({
		id: sanitizeOpt(l.id, 64),
		name: sanitizeOpt(l.name, 64),
		role: sanitizeOpt(l.role, 40),
		unit: sanitizeOpt(l.unit, 40),
		model: sanitizeOpt(l.model, 64),
		lane: sanitizeOpt(l.lane, 32),
		status: sanitizeOpt(l.status, 24),
		task: sanitizeOpt(l.task, 120),
		tier: sanitizeOpt(l.tier, 24),
		contextPct: typeof l.contextPct === 'number' && Number.isFinite(l.contextPct) ? l.contextPct : null,
		cacheHitPct: typeof l.cacheHitPct === 'number' && Number.isFinite(l.cacheHitPct) ? l.cacheHitPct : null,
		cacheTtlSec: typeof l.cacheTtlSec === 'number' && Number.isFinite(l.cacheTtlSec) ? l.cacheTtlSec : null,
		tokens: typeof l.tokens === 'number' && Number.isFinite(l.tokens) ? l.tokens : null,
		keeperEnabled: typeof l.keeperEnabled === 'boolean' ? l.keeperEnabled : undefined,
		maxPings: Number.isInteger(l.maxPings) && l.maxPings >= 0 ? l.maxPings : undefined,
		expiresAt: sanitizeOpt(l.expiresAt, 40),
	}));

	const seats = Object.create(null);
	let spawnSeq = 0;
	const ensureSeat = (key, role, unit) => {
		if (!seats[key]) {
			seats[key] = {
				id: key,
				role: sanitizeOpt(role, 40) || 'agent',
				unit: sanitizeOpt(unit, 40),
				model: null,
				status: 'active',
				lastAt: null,
				task: null,
				// Honest [GAP] placeholders: per-agent telemetry lives in U5 gap-telemetry.mjs.
				contextPct: null,
				cacheHitPct: null,
				cacheExpiresMs: null,
				tier: null,
				keeperEnabled,
				maxPings,
			};
		}
		return seats[key];
	};

	for (const row of ev.rows) {
		if (row.kind === 'lease') {
			const msg = typeof row.msg === 'string' ? row.msg.trim() : '';
			const m = LEASE_MSG_RE.exec(msg);
			const verb = m ? m[1] : null;
			const slot = m ? sanitizeStreamText(m[2], 64) : sanitizeStreamText(row.slot || row.id || row.role || 'lease', 64);
			const seat = ensureSeat(slot || 'lease', row.role, row.unit);
			if (row.role) seat.role = sanitizeOpt(row.role, 40) || seat.role;
			if (row.unit) seat.unit = sanitizeOpt(row.unit, 40) || seat.unit;
			if (row.model) seat.model = sanitizeOpt(row.model, 64) || seat.model;
			if (msg) seat.task = sanitizeOpt(msg, 120);
			if (row.at) seat.lastAt = sanitizeOpt(row.at, 40);
			if (verb === 'release') seat.status = 'done';
			else if (verb === 'acquire') seat.status = 'active';
		} else if (row.kind === 'spawn') {
			const role = sanitizeOpt(row.role, 40) || 'agent';
			const unit = sanitizeOpt(row.unit, 40);
			const explicit = sanitizeOpt(row.slot || row.id, 64);
			const key = explicit || (unit ? `${role}:${unit}` : `${role}#${++spawnSeq}`);
			const seat = ensureSeat(key, role, unit);
			seat.role = role;
			if (unit) seat.unit = unit;
			if (row.model) seat.model = sanitizeOpt(row.model, 64) || seat.model;
			if (row.msg || row.task) seat.task = sanitizeOpt(row.task || row.msg, 120);
			if (row.at) seat.lastAt = sanitizeOpt(row.at, 40);
			seat.status = 'active';
		} else if (row.kind === 'unit-close') {
			// Live flow-check retires unit seats via unit-close; dead handback is dropped.
			const closedUnit = sanitizeOpt(row.unit || row.unitId, 40);
			if (closedUnit) {
				const closedAt = sanitizeOpt(row.at, 40);
				for (const seat of Object.values(seats)) {
					if (seat.status === 'active' && seat.unit === closedUnit) {
						seat.status = 'done';
						if (closedAt) seat.lastAt = closedAt;
					}
				}
			}
		}
	}

	// Age out active unleased seats once older than effectiveTtl (default 15m).
	const hasLiveLease = (seat) => liveLeases.some((l) => (
		(l.id && l.id === seat.id)
		|| (l.role === seat.role && ((seat.unit && l.unit === seat.unit) || (!seat.unit && !l.unit)))
	));
	for (const seat of Object.values(seats)) {
		if (seat.status !== 'active' || hasLiveLease(seat)) continue;
		const atMs = seat.lastAt ? Date.parse(seat.lastAt) : NaN;
		if (!Number.isFinite(atMs) || (effectiveNow - atMs) > effectiveTtl) {
			seat.status = 'expired';
		}
	}

	let liveTelemetry = [];
	if (Array.isArray(cfg.agentTelemetry)) {
		liveTelemetry = cfg.agentTelemetry.filter((t) => isObject(t));
	} else if (!cfg.contextSources && cfg.discoverTelemetry !== false) {
		try {
			liveTelemetry = discoverAgentTelemetry({
				root,
				commonDir: commonDirOf(cfg),
				env,
				platform: cfg.platform,
				fs: cfg.fs,
				maxBytes: cap,
				...(Array.isArray(cfg.contextSearchDirs) ? { dirs: cfg.contextSearchDirs } : {}),
			});
		} catch {
			liveTelemetry = [];
		}
	}
	const hasLiveTelemetry = liveTelemetry.length > 0;
	if (hasLiveTelemetry) {
		for (const t of liveTelemetry) {
			const cleanId = sanitizeOpt(t.id, 64);
			if (!cleanId) continue;
			const seat = ensureSeat(cleanId, 'agent', null);
			if (typeof t.model === 'string' && t.model) seat.model = sanitizeOpt(t.model, 64) || seat.model;
			if (typeof t.contextPct === 'number' && Number.isFinite(t.contextPct)) seat.contextPct = t.contextPct;
			if (typeof t.cacheHitPct === 'number' && Number.isFinite(t.cacheHitPct)) seat.cacheHitPct = t.cacheHitPct;
			if (typeof t.contextTokens === 'number' && Number.isFinite(t.contextTokens)) seat.contextTokens = t.contextTokens;
			if (typeof t.updatedAt === 'string' && t.updatedAt) seat.lastAt = sanitizeOpt(t.updatedAt, 40) || seat.lastAt;
		}
	}

	const statusRank = (s) => (s === 'active' ? 0 : s === 'done' ? 1 : 2);
	const agents = Object.values(seats)
		.sort((a, b) => (statusRank(a.status) !== statusRank(b.status)
			? statusRank(a.status) - statusRank(b.status)
			: a.id.localeCompare(b.id)))
		.slice(0, MAX_RECENT_ROWS);

	const envFence = Boolean(env && env.KIT_LEAD_EDIT_FENCE === 'enforce');
	const cfgFence = cfgRes.data && cfgRes.data.leadEditFence === 'enforce' ? 'enforce' : 'shadow';
	const leadEditFence = envFence ? 'enforce' : cfgFence;
	const leadEditFenceSource = envFence ? 'env' : 'worktree';

	const spendDoc = spendRes.data || {};
	const heads = Object.create(null);
	if (isObject(spendDoc.heads)) {
		let count = 0;
		for (const [k, v] of Object.entries(spendDoc.heads)) {
			if (count >= MAX_RECENT_ROWS) break;
			const cleanKey = sanitizeStreamText(k, 40);
			if (cleanKey && Number.isFinite(v)) {
				heads[cleanKey] = v;
				count += 1;
			}
		}
	}
	const spend = {
		run: sanitizeOpt(spendDoc.run, 64),
		runSpawns: Number.isFinite(spendDoc.runSpawns) ? spendDoc.runSpawns : 0,
		usdRun: Number.isFinite(spendDoc.usdRun) ? spendDoc.usdRun : 0,
		apiUsdRun: Number.isFinite(spendDoc.apiUsdRun) ? spendDoc.apiUsdRun : 0,
		subEqUsdRun: Number.isFinite(spendDoc.subEqUsdRun) ? spendDoc.subEqUsdRun : 0,
		heads: { ...heads },
	};

	return {
		schemaVersion: STREAM_READERS_SCHEMA_VERSION,
		tab: 'agents',
		readOnly: true,
		rollbackLatchPath: null,
		leadViewOnly: leadEditFence === 'enforce',
		leadEditFence,
		leadEditFenceSource,
		activeLeaseCount: liveLeases.length,
		activeLeases: liveLeases,
		agents,
		keeperConfig: { keeperEnabled, maxPings },
		spend,
		telemetry: liveTelemetry,
		gaps: { perAgentTelemetry: !hasLiveTelemetry },
		skippedLines: ev.skippedLines,
		truncated: ev.truncated || leaseRes.truncated || spendRes.truncated || cfgRes.truncated,
		symlinkBlocked: ev.symlinkBlocked || leaseRes.symlinkBlocked || spendRes.symlinkBlocked || cfgRes.symlinkBlocked,
		readError: firstError(ev.readError, leaseRes.readError, spendRes.readError, cfgRes.readError),
	};
}

/** 2. Build stream reader: kit-lane-state.json + kit-events.jsonl (via live-snapshot). */
export function readBuildStream(opts = {}) {
	const cfg = isObject(opts) ? opts : {};
	const cap = clampCap(cfg.maxBytes);
	const laneCap = Math.min(cap, STATE_MAX_BYTES);
	const snap = resolveLiveSnapshot({
		commonDir: commonDirOf(cfg),
		maxBytes: cap,
		laneStateMaxBytes: laneCap,
		nowMs: Number.isFinite(cfg.nowMs) ? cfg.nowMs : undefined,
		platform: cfg.platform,
		fs: cfg.fs,
		snapshot: cfg.snapshot,
	});

	const laneEntry = snap.logs.laneState;
	const ev = snap.logs.events;

	let epoch = 0;
	let lanes = [];
	let flushCount = 0;
	let laneFault = null;
	const laneSymlinkBlocked = Boolean(laneEntry.symlinkBlocked);
	let laneReadError = laneEntry.readError || null;
	let laneTruncated = Boolean(laneEntry.truncated);

	if (!laneSymlinkBlocked && !laneEntry.missing) {
		if (laneEntry.truncated || laneEntry.readError === 'FILE_OVERSIZE' || laneEntry.bytes > laneCap) {
			laneTruncated = true;
			laneFault = `${LANE_STATE_FILE} exceeds ${laneCap} bytes`;
		} else if (laneEntry.readError === 'INVALID_JSON') {
			laneFault = `${LANE_STATE_FILE} is corrupt JSON`;
		} else if (!laneEntry.readError && laneEntry.present) {
			const st = laneEntry.data;
			if (!isObject(st) || !Number.isInteger(st.epoch) || st.epoch < 0) {
				laneFault = `${LANE_STATE_FILE} has invalid schema`;
			} else {
				epoch = st.epoch;
				flushCount = Array.isArray(st.flushHistory) ? st.flushHistory.length : 0;
				lanes = Object.entries(isObject(st.lanes) ? st.lanes : {}).map(([laneId, info]) => {
					const obj = isObject(info) ? info : {};
					const files = Array.isArray(obj.files)
						? obj.files.filter((f) => typeof f === 'string').slice(0, MAX_RECENT_ROWS).map((f) => sanitizeStreamText(f, 160)).filter(Boolean)
						: [];
					return {
						lane: sanitizeStreamText(laneId, 32),
						role: sanitizeOpt(obj.role, 32),
						units: Number.isInteger(obj.units) && obj.units >= 0 ? obj.units : null,
						files,
						status: obj.status === 'active' || obj.status === 'flushed' ? obj.status : (sanitizeOpt(obj.status, 24) || 'idle'),
						freshCheckerRequired: Boolean(obj.freshCheckerRequired),
					};
				}).sort((a, b) => a.lane.localeCompare(b.lane));
			}
		}
	}

	const unitEvents = ev.rows
		.filter((r) => BUILD_EVENT_KINDS.has(r.kind))
		.slice(-MAX_RECENT_ROWS)
		.reverse()
		.map((r) => ({
			at: sanitizeOpt(r.at, 40),
			kind: sanitizeOpt(r.kind, 24),
			buildKey: sanitizeOpt(r.buildKey || r.build, 64),
			stage: sanitizeOpt(r.stage, 32),
			src: sanitizeOpt(r.src, 32),
			unit: sanitizeOpt(r.unit || r.unitId, 40),
			detail: sanitizeOpt(r.detail, 80),
			head: sanitizeOpt(r.head, 40),
			msg: sanitizeOpt(r.msg, 120),
		}));

	return {
		schemaVersion: STREAM_READERS_SCHEMA_VERSION,
		tab: 'build',
		readOnly: true,
		rollbackLatchPath: null,
		maxLanes: MAX_LANES,
		epoch,
		activeLaneCount: lanes.filter((l) => l.status === 'active').length,
		lanes,
		flushCount,
		laneFault,
		recentEvents: unitEvents,
		skippedLines: ev.skippedLines,
		truncated: laneTruncated || ev.truncated,
		symlinkBlocked: laneSymlinkBlocked || ev.symlinkBlocked,
		readError: firstError(laneReadError, ev.readError),
	};
}

/** 3. Sweep stream reader: kit-sweep-approvals.jsonl (via live-snapshot). Never reads K218 canary files. */
export function readSweepStream(opts = {}) {
	const cfg = isObject(opts) ? opts : {};
	const common = commonDirOf(cfg);
	const cap = clampCap(cfg.maxBytes);
	const snap = resolveLiveSnapshot({
		commonDir: common,
		maxBytes: cap,
		nowMs: Number.isFinite(cfg.nowMs) ? cfg.nowMs : undefined,
		platform: cfg.platform,
		fs: cfg.fs,
		snapshot: cfg.snapshot,
	});

	const log = snap.logs.sweepApprovals;

	let latestDecision = null;
	let latestOutcome = null;
	let paused = false;
	let pauseReason = null;
	const recent = [];

	for (const row of log.rows) {
		const kind = sanitizeOpt(row.kind || row.action || (row.outcome ? 'outcome' : 'decision'), 32) || 'entry';
		const isPauseRow = kind === 'pause' || Boolean(row.paused);
		const item = {
			at: sanitizeOpt(row.time || row.at || row.ts, 40),
			kind,
			tier: sanitizeOpt(row.tier, 24),
			decision: sanitizeOpt(row.decision || row.verdict || row.status, 32),
			reason: sanitizeOpt(row.reason, 160),
			roles: Number.isInteger(row.roles) ? row.roles : (Array.isArray(row.roles) ? row.roles.length : null),
			findings: Number.isInteger(row.findings) ? row.findings : null,
			real: Number.isInteger(row.real) ? row.real : null,
			duplicates: Number.isInteger(row.duplicates) ? row.duplicates : null,
			tokens: Number.isFinite(row.tokens) ? row.tokens : (typeof row.tokens === 'string' ? sanitizeOpt(row.tokens, 32) : null),
			paused: isPauseRow,
		};
		if (isPauseRow) {
			paused = true;
			pauseReason = item.reason;
		} else if (kind === 'resume' || item.decision === 'resumed') {
			paused = false;
			pauseReason = null;
		}
		if (item.decision) latestDecision = item;
		if (item.findings !== null || kind === 'outcome') latestOutcome = item;
		recent.push(item);
	}

	const logUnreliable = Boolean(log.truncated || log.readError || log.symlinkBlocked);
	const pausedUnknown = logUnreliable && !paused;
	if (pausedUnknown) {
		paused = null;
	}

	return {
		schemaVersion: STREAM_READERS_SCHEMA_VERSION,
		tab: 'sweep',
		readOnly: true,
		rollbackLatchPath: null,
		totalEntries: log.rows.length,
		latestDecision,
		latestOutcome,
		paused,
		pauseReason,
		// Honest [GAP]: RO reader does not verify sweep approval hash-chain breaks or resumeHolds tap.
		gaps: { pauseIntegrity: true, pausedUnknown },
		recent: recent.slice(-MAX_RECENT_ROWS).reverse(),
		skippedLines: log.skippedLines,
		truncated: log.truncated,
		symlinkBlocked: log.symlinkBlocked,
		readError: firstError(log.readError),
	};
}

function parseMergeGateLine(line) {
	let m = MERGE_GATE_ARMED_RE.exec(line);
	if (m) {
		const url = m[2];
		const prM = PR_URL_RE.exec(url) || /^([1-9]\d*)$/.exec(url);
		const pr = prM ? Number(prM[1]) : null;
		const extra = (m[4] || '').trim();
		return {
			at: sanitizeOpt(m[1], 40),
			action: 'ARMED',
			pr,
			sha: sanitizeOpt(m[3], 40),
			unread: extra === 'unread',
			detail: sanitizeOpt(extra, 120),
		};
	}
	m = MERGE_GATE_DISARMED_RE.exec(line);
	if (m) {
		return {
			at: sanitizeOpt(m[1], 40),
			action: 'DISARMED',
			pr: Number(m[2]),
			sha: null,
			unread: false,
			detail: null,
		};
	}
	m = MERGE_GATE_AUTOFIX_RE.exec(line);
	if (m) {
		return {
			at: sanitizeOpt(m[1], 40),
			action: 'AUTOFIX',
			pr: Number(m[2]),
			sha: sanitizeOpt(m[3], 40),
			unread: false,
			detail: null,
		};
	}
	return null;
}

/** 4. CI stream reader: kit-merge-gate.log & kit-fix-rounds.jsonl (via live-snapshot) + docs/builds/<ver>.cifix.jsonl. */
export function readCiStream(opts = {}) {
	const cfg = isObject(opts) ? opts : {};
	const root = repoRootOf(cfg);
	const cap = clampCap(cfg.maxBytes);
	const snap = resolveLiveSnapshot({
		commonDir: commonDirOf(cfg),
		maxBytes: cap,
		nowMs: Number.isFinite(cfg.nowMs) ? cfg.nowMs : undefined,
		platform: cfg.platform,
		fs: cfg.fs,
		snapshot: cfg.snapshot,
	});

	const gateEntry = snap.logs.mergeGate;
	const rounds = snap.logs.fixRounds;

	const armedSet = new Set();
	let gateRows = 0;
	let gateSkipped = 0;
	let latestGate = null;
	for (const line of gateEntry.lines) {
		const parsed = parseMergeGateLine(line);
		if (!parsed) {
			gateSkipped += 1;
			continue;
		}
		gateRows += 1;
		if (parsed.pr !== null) {
			if (parsed.action === 'ARMED') armedSet.add(parsed.pr);
			else if (parsed.action === 'DISARMED' || parsed.action === 'AUTOFIX') armedSet.delete(parsed.pr);
		}
		latestGate = parsed;
	}

	let ciFixRuns = new Set();
	let fixRoundCount = 0;
	const recentRounds = [];
	for (const row of rounds.rows) {
		const kind = sanitizeOpt(row.kind, 24);
		const runId = sanitizeOpt(row.runId !== undefined ? String(row.runId) : null, 64);
		const logicalId = sanitizeOpt(row.logicalId !== undefined ? String(row.logicalId) : null, 64);
		if (kind === 'reset') {
			if (logicalId === 'ciFix') ciFixRuns = new Set();
			else if (logicalId === 'fixRound') fixRoundCount = 0;
			else if (logicalId === 'all') { ciFixRuns = new Set(); fixRoundCount = 0; }
		} else if (kind === 'ciFix') {
			ciFixRuns.add(runId || `row-${recentRounds.length + 1}`);
		} else if (kind === 'fixRound') {
			fixRoundCount += 1;
		}
		recentRounds.push({
			at: sanitizeOpt(row.at, 40),
			kind,
			runId,
			logicalId,
			attempt: Number.isInteger(row.attempt) ? row.attempt : null,
			limit: Number.isInteger(row.limit) ? row.limit : null,
			source: sanitizeOpt(row.source, 40),
		});
	}

	const hasExplicitVer = cfg.version !== undefined && cfg.version !== null;
	const verRes = hasExplicitVer
		? { version: safeVersionString(String(cfg.version)), symlinkBlocked: false, readError: null }
		: readRepoVersion(root, cfg);
	const cifixVersion = verRes.version;
	let cifixLines = 0;
	let cifixSkipped = 0;
	let cifixTruncated = false;
	let cifixSymlinkBlocked = verRes.symlinkBlocked;
	let cifixReadError = verRes.readError;
	let cifixRecent = [];
	if (root && cifixVersion) {
		const absRoot = path.resolve(root);
		const cifixPath = path.join(absRoot, 'docs', 'builds', `${cifixVersion}.cifix.jsonl`);
		const cf = readSafeJsonl(cifixPath, {
			maxBytes: cap,
			stopAt: absRoot,
			tailOnOversize: true,
			platform: cfg.platform || process.platform,
			fs: cfg.fs || fs,
		});
		cifixLines = cf.rows.length;
		cifixSkipped = cf.skippedLines;
		cifixTruncated = cf.truncated;
		cifixSymlinkBlocked = cifixSymlinkBlocked || cf.symlinkBlocked;
		cifixReadError = firstError(cifixReadError, cf.readError);
		cifixRecent = cf.rows.slice(-MAX_RECENT_ROWS).reverse().map((r) => ({
			round: Number.isInteger(r.round) ? r.round : null,
			cause: sanitizeOpt(r.cause, 64),
			elapsedLabel: sanitizeOpt(r.elapsedLabel, 32),
			costUsd: Number.isFinite(r.costUsd) ? r.costUsd : null,
			failedCount: Number.isInteger(r.failedCount) ? r.failedCount : null,
			summary: sanitizeOpt(r.summary || r.cause, 160),
		}));
	}

	const common = commonDirOf(cfg);
	const absCommon = common ? path.resolve(common) : null;
	const commonReadOpts = absCommon ? {
		maxBytes: cap,
		stopAt: absCommon,
		platform: cfg.platform || process.platform,
		fs: cfg.fs || fs,
	} : null;

	let ciState = null;
	let ciRounds = null;
	let mergeGateChecks = null;
	let extraTruncated = false;
	let extraSymlinkBlocked = false;
	let extraReadError = null;
	if (absCommon && commonReadOpts) {
		const stRes = readSafeJson(path.join(absCommon, 'kit-ci-state.json'), commonReadOpts);
		if (!stRes.missing) {
			if (stRes.truncated) extraTruncated = true;
			if (stRes.symlinkBlocked) extraSymlinkBlocked = true;
			if (stRes.readError) extraReadError = firstError(extraReadError, stRes.readError);
			if (isObject(stRes.data)) {
				const d = stRes.data;
				ciState = {
					prNumber: Number.isInteger(d.prNumber) && d.prNumber > 0 ? d.prNumber : (Number.isInteger(d.pr) && d.pr > 0 ? d.pr : null),
					prTitle: sanitizeOpt(d.prTitle || d.title, 120),
					prState: sanitizeOpt(d.prState || d.state, 32),
					headSha: sanitizeOpt(d.headSha || d.sha, 40),
					base: sanitizeOpt(d.base, 64),
					elapsedLabel: sanitizeOpt(d.elapsedLabel, 32),
					fixCostUsd: Number.isFinite(d.fixCostUsd) ? d.fixCostUsd : null,
				};
				if (isObject(d.activeRound) || Array.isArray(d.priorRounds) || Number.isInteger(d.roundsCount)) {
					const activeRound = isObject(d.activeRound) ? {
						number: Number.isInteger(d.activeRound.number) && d.activeRound.number > 0 ? d.activeRound.number : 1,
						elapsedLabel: sanitizeOpt(d.activeRound.elapsedLabel, 32),
						costUsd: Number.isFinite(d.activeRound.costUsd) ? d.activeRound.costUsd : null,
						checks: Array.isArray(d.activeRound.checks) ? d.activeRound.checks.slice(0, MAX_RECENT_ROWS).filter(isObject).map((c) => ({
							title: sanitizeOpt(c.title || c.name, 96),
							status: sanitizeOpt(c.status, 24) || 'check',
							time: sanitizeOpt(c.time, 24),
							stateLabel: sanitizeOpt(c.stateLabel, 32),
							detail: sanitizeOpt(c.detail, 140),
						})) : [],
					} : null;
					const priorRounds = Array.isArray(d.priorRounds) ? d.priorRounds.slice(0, MAX_RECENT_ROWS).filter(isObject).map((pr) => ({
						number: Number.isInteger(pr.number) && pr.number > 0 ? pr.number : null,
						failedCount: Number.isInteger(pr.failedCount) && pr.failedCount >= 0 ? pr.failedCount : null,
						elapsedLabel: sanitizeOpt(pr.elapsedLabel, 32),
						costUsd: Number.isFinite(pr.costUsd) ? pr.costUsd : null,
						summary: sanitizeOpt(pr.summary, 160),
					})) : [];
					ciRounds = {
						roundsCount: Number.isInteger(d.roundsCount) && d.roundsCount >= 0 ? d.roundsCount : null,
						elapsedLabel: sanitizeOpt(d.elapsedLabel, 32),
						fixCostUsd: Number.isFinite(d.fixCostUsd) ? d.fixCostUsd : null,
						activeRound,
						priorRounds,
					};
				}
				const mgSource = isObject(d.mergeGateChecks) ? d.mergeGateChecks : (Array.isArray(d.mergeGate) ? { checks: d.mergeGate } : null);
				if (mgSource) {
					const rawChecks = Array.isArray(mgSource.checks) ? mgSource.checks.slice(0, 20).filter(isObject).map((c) => ({
						label: sanitizeOpt(c.label || c.name, 96) || 'Check',
						ok: Boolean(c.ok),
					})) : [];
					const computedPassed = rawChecks.filter((c) => c.ok).length;
					mergeGateChecks = {
						passed: Number.isInteger(mgSource.passed) ? mgSource.passed : computedPassed,
						checks: rawChecks,
					};
				}
			}
		}
	}

	return {
		schemaVersion: STREAM_READERS_SCHEMA_VERSION,
		tab: 'ci',
		readOnly: true,
		rollbackLatchPath: null,
		mergeGate: {
			totalRows: gateRows,
			armedPrs: [...armedSet].sort((a, b) => a - b),
			latest: latestGate,
		},
		mergeGateChecks,
		ciState,
		ciRounds,
		fixRounds: {
			totalRows: rounds.rows.length,
			ciFixCount: ciFixRuns.size,
			fixRoundCount,
			recent: recentRounds.slice(-MAX_RECENT_ROWS).reverse(),
		},
		cifix: {
			version: cifixVersion,
			lineCount: cifixLines,
			skippedLines: cifixSkipped,
			recent: cifixRecent,
		},
		skippedLines: gateSkipped + rounds.skippedLines + cifixSkipped,
		truncated: gateEntry.truncated || rounds.truncated || cifixTruncated || extraTruncated,
		symlinkBlocked: gateEntry.symlinkBlocked || rounds.symlinkBlocked || cifixSymlinkBlocked || extraSymlinkBlocked,
		readError: firstError(gateEntry.readError, rounds.readError, cifixReadError, extraReadError),
	};
}

/** 5. Release stream reader: offline RO view of VERSION and docs/builds/<ver>.* artifacts; honest [GAP]s stay null. */
export function readReleaseStream(opts = {}) {
	const cfg = isObject(opts) ? opts : {};
	const root = repoRootOf(cfg);
	const common = commonDirOf(cfg);
	const cap = clampCap(cfg.maxBytes);
	const platform = cfg.platform || process.platform;
	const fsImpl = cfg.fs || fs;
	const hasExplicitVer = cfg.version !== undefined && cfg.version !== null;
	const verRes = hasExplicitVer
		? { version: safeVersionString(String(cfg.version)), symlinkBlocked: false, readError: null }
		: readRepoVersion(root, cfg);
	const ver = verRes.version;
	const cfgRes = readKitConfig(root, cap, cfg);
	const isKitRepo = typeof cfg.isKitRepo === 'boolean'
		? cfg.isKitRepo
		: Boolean(cfgRes.data && isObject(cfgRes.data.board) && typeof cfgRes.data.board.visualSpecRef === 'string');

	let symlinkBlocked = verRes.symlinkBlocked || cfgRes.symlinkBlocked;
	let truncated = cfgRes.truncated;
	let readError = firstError(verRes.readError, cfgRes.readError);
	const artifacts = { buildRecord: false, closeout: false, cutover: false };
	let expectedPaths = [];
	let preMergeStep6 = null;

	if (ver) {
		expectedPaths = RECORD_PATHS(ver);
		if (root) {
			const absRoot = path.resolve(root);
			const readOpts = {
				maxBytes: cap,
				stopAt: absRoot,
				platform,
				fs: fsImpl,
			};
			const readJsonArtifact = (rel) => {
				const r = readSafeJson(path.join(absRoot, rel), readOpts);
				if (r.symlinkBlocked) symlinkBlocked = true;
				if (r.truncated) truncated = true;
				if (r.readError && !readError) readError = r.readError;
				return isObject(r.data) ? r.data : null;
			};
			artifacts.buildRecord = Boolean(readJsonArtifact(path.join('docs', 'builds', `${ver}.json`)));
			const closeoutDoc = readJsonArtifact(path.join('docs', 'builds', `${ver}.closeout.json`));
			artifacts.closeout = Boolean(closeoutDoc);
			if (closeoutDoc) {
				const isRealCloseout = typeof closeoutDoc.version === 'string' || typeof closeoutDoc.head === 'string';
				const findingCount = Array.isArray(closeoutDoc.findings) ? closeoutDoc.findings.length : 0;
				const defaultSummary = isRealCloseout
					? `Closeout v${closeoutDoc.version || ver} recorded (${findingCount} findings)`
					: null;
				preMergeStep6 = {
					passed: Number.isInteger(closeoutDoc.passed) ? closeoutDoc.passed : null,
					total: Number.isInteger(closeoutDoc.total) ? closeoutDoc.total : null,
					elapsedLabel: sanitizeOpt(closeoutDoc.elapsedLabel, 32),
					summary: sanitizeOpt(closeoutDoc.summary || defaultSummary, 160),
				};
			}
			artifacts.cutover = Boolean(readJsonArtifact(path.join('docs', 'builds', `${ver}.cutover.json`)));
		}
	}

	let releaseChecks = null;
	let recallStatus = null;
	let postmerge = null;
	let ownerTag = null;
	let rolloverItems = [];
	let skippedLines = 0;

	if (common) {
		const absCommon = path.resolve(common);
		const commonOpts = { maxBytes: cap, stopAt: absCommon, platform, fs: fsImpl };

		const chkRes = readSafeJsonl(path.join(absCommon, 'kit-release-checks.jsonl'), {
			...commonOpts,
			tailOnOversize: true,
		});
		if (!chkRes.missing) {
			if (chkRes.symlinkBlocked) symlinkBlocked = true;
			if (chkRes.truncated) truncated = true;
			if (chkRes.readError) readError = firstError(readError, chkRes.readError);
			skippedLines += chkRes.skippedLines || 0;
			if (chkRes.rows.length > 0) {
				const steps = chkRes.rows.slice(-MAX_RECENT_ROWS).map((r) => ({
					label: sanitizeOpt(r.label || r.name || r.check, 96) || 'Release check',
					status: sanitizeOpt(r.status || (r.ok === true ? 'passed' : (r.ok === false ? 'failed' : 'pending')), 24) || 'pending',
				}));
				const passed = steps.filter((s) => s.status === 'passed' || s.status === 'ok' || s.status === 'pass').length;
				releaseChecks = { passed, total: steps.length, steps };
			}
		}

		const recallRes = readSafeJson(path.join(absCommon, 'kit-recall-ci-green.json'), commonOpts);
		if (!recallRes.missing) {
			if (recallRes.symlinkBlocked) symlinkBlocked = true;
			if (recallRes.truncated) truncated = true;
			if (recallRes.readError) readError = firstError(readError, recallRes.readError);
			if (isObject(recallRes.data)) {
				const d = recallRes.data;
				recallStatus = {
					applicable: d.applicable !== false,
					passed: Number.isInteger(d.passed) ? d.passed : null,
					total: Number.isInteger(d.total) ? d.total : null,
					preflight: sanitizeOpt(d.preflight, 80),
					facts: Array.isArray(d.facts)
						? d.facts.slice(0, 20).map((f) => sanitizeOpt(String(f), 140)).filter(Boolean)
						: [],
				};
			}
		}

		const pmRes = readSafeJson(path.join(absCommon, 'kit-postmerge-state.json'), commonOpts);
		if (!pmRes.missing) {
			if (pmRes.symlinkBlocked) symlinkBlocked = true;
			if (pmRes.truncated) truncated = true;
			if (pmRes.readError) readError = firstError(readError, pmRes.readError);
			if (isObject(pmRes.data)) {
				const d = pmRes.data;
				postmerge = {
					passed: Number.isInteger(d.passed) ? d.passed : null,
					total: Number.isInteger(d.total) ? d.total : null,
					elapsedLabel: sanitizeOpt(d.elapsedLabel, 32),
					rows: Array.isArray(d.rows) ? d.rows.slice(0, MAX_RECENT_ROWS).filter(isObject).map((r) => ({
						title: sanitizeOpt(r.title || r.name, 96) || 'Verification step',
						count: sanitizeOpt(r.count, 32),
						stateLabel: sanitizeOpt(r.stateLabel, 32),
						status: sanitizeOpt(r.status, 24) || 'pending',
					})) : [],
				};
			}
		}

		try {
			const pushText = readBoundedText(path.join(absCommon, 'kit-push.log'), {
				maxBytes: cap,
				stopAt: absCommon,
				platform,
				fs: fsImpl,
			});
			const lines = pushText.split(/\r?\n/).filter((l) => l.trim() !== '');
			for (let i = lines.length - 1; i >= 0; i -= 1) {
				const m = /refs\/tags\/([A-Za-z0-9._-]+)/.exec(lines[i]);
				if (m) {
					const parts = lines[i].trim().split(/\s+/);
					ownerTag = {
						tag: sanitizeOpt(m[1], 48),
						at: sanitizeOpt(parts[0], 40),
						summary: sanitizeOpt(`Tag ${m[1]} pushed`, 120),
					};
					break;
				}
			}
		} catch (err) {
			if (err instanceof SafeReadError) {
				if (err.code === 'SYMLINK_REJECTED' || err.code === 'HARDLINK_REJECTED') symlinkBlocked = true;
				else if (err.code === 'FILE_OVERSIZE') truncated = true;
				else if (err.code !== 'MISSING_FILE') readError = firstError(readError, err.code);
			}
		}
	}

	if (root) {
		const lmRes = readLedgerSafe(root, 'list-moves', cap, { platform, fs: fsImpl });
		if (lmRes.symlinkBlocked) symlinkBlocked = true;
		if (lmRes.truncated) truncated = true;
		if (lmRes.readError) readError = firstError(readError, lmRes.readError);
		skippedLines += lmRes.skippedLines || 0;
		rolloverItems = lmRes.rows.slice(-MAX_RECENT_ROWS).map((r, idx) => ({
			id: sanitizeOpt(r.row || r.id, 48) || `move-${idx + 1}`,
			title: sanitizeOpt(r.item || r.field || r.title || r.summary || r.reason || 'Deferred item', 120),
			destination: sanitizeOpt(r.to || r.origin || r.destination || r.source || 'backlog', 48),
			confirmed: r.confirmed === true || Boolean(r.evRef),
			targetBuild: sanitizeOpt(r.targetBuild || r.build, 32),
		}));
	}

	return {
		schemaVersion: STREAM_READERS_SCHEMA_VERSION,
		tab: 'release',
		readOnly: true,
		rollbackLatchPath: null,
		isKitRepo,
		version: ver,
		expectedRecordCount: expectedPaths.length,
		artifacts,
		releaseChecks,
		postmerge,
		recallStatus,
		ownerTag,
		preMergeStep6,
		rolloverItems,
		gaps: { postmerge: postmerge === null, recallStatus: recallStatus === null },
		skippedLines,
		truncated,
		symlinkBlocked,
		readError: firstError(readError),
	};
}

/** 6. Drift stream reader: fence-expand events (via live-snapshot), kit-guard-open.log, and 512 KiB validated ledgers. */
export function readDriftStream(opts = {}) {
	const cfg = isObject(opts) ? opts : {};
	const root = repoRootOf(cfg);
	const common = commonDirOf(cfg);
	const cap = clampCap(cfg.maxBytes);
	const platform = cfg.platform || process.platform;
	const fsImpl = cfg.fs || fs;
	const realRoot = resolveRealRoot(root, fsImpl);

	const snap = resolveLiveSnapshot({
		commonDir: common,
		maxBytes: cap,
		nowMs: Number.isFinite(cfg.nowMs) ? cfg.nowMs : undefined,
		platform,
		fs: fsImpl,
		snapshot: cfg.snapshot,
	});
	const ev = snap.logs.events;
	const normalizePreRead = (res) => ({
		rows: res.rows,
		skippedLines: Number.isInteger(res.skippedLines) ? res.skippedLines : 0,
		truncated: Boolean(res.truncated),
		symlinkBlocked: Boolean(res.symlinkBlocked),
		readError: res.readError || null,
	});
	const guard = isObject(cfg.guardLog) && Array.isArray(cfg.guardLog.rows)
		? normalizePreRead(cfg.guardLog)
		: (common
			? readSafeJsonl(path.join(path.resolve(common), GUARD_OPEN_LOG), {
				maxBytes: cap,
				stopAt: path.resolve(common),
				tailOnOversize: true,
				platform,
				fs: fsImpl,
			})
			: { rows: [], skippedLines: 0, truncated: false, symlinkBlocked: false, readError: null });

	const expandedSet = new Set();
	for (const row of ev.rows) {
		if (row.kind !== 'fence-expand') continue;
		expandedSet.add(normalizeLoggedPath(row.file, realRoot, platform));
	}

	const byHook = Object.create(null);
	const recentStops = [];
	for (const row of guard.rows) {
		const hook = sanitizeStreamText(row.hook || row.kind || 'unknown', 48) || 'unknown';
		byHook[hook] = (byHook[hook] || 0) + 1;
		recentStops.push({
			at: sanitizeOpt(row.at, 40),
			hook,
			cause: sanitizeOpt(row.cause || row.error || row.reason, 160),
			wouldDeny: Boolean(row.wouldDeny),
		});
	}

	const fRes = isObject(cfg.findingsRes) && Array.isArray(cfg.findingsRes.rows)
		? normalizePreRead(cfg.findingsRes)
		: (Array.isArray(cfg.findings)
			? { rows: cfg.findings, skippedLines: 0, truncated: false, symlinkBlocked: false, readError: null }
			: readLedgerSafe(root, 'findings', cap, { platform, fs: fsImpl }));
	const aRes = isObject(cfg.asksRes) && Array.isArray(cfg.asksRes.rows)
		? normalizePreRead(cfg.asksRes)
		: (Array.isArray(cfg.asks)
			? { rows: cfg.asks, skippedLines: 0, truncated: false, symlinkBlocked: false, readError: null }
			: readLedgerSafe(root, 'asks', cap, { platform, fs: fsImpl }));
	const isActiveLedgerRow = (r) => {
		if (!isObject(r) || r.kind === 'verify') return false;
		const verdict = typeof r.verdict === 'string' ? r.verdict.trim().toLowerCase() : '';
		return !(verdict && NON_ACTIVE_VERDICTS.has(verdict));
	};
	const countRows = (rows) => rows.reduce(
		(n, r) => (isActiveLedgerRow(r) ? n + (Number.isInteger(r.count) && r.count >= 1 ? r.count : 1) : n),
		0,
	);
	const hasSlippedThrough = Boolean(
		cfg.driftDetail && isObject(cfg.driftDetail.findings) && Number.isInteger(cfg.driftDetail.findings.recurringCount),
	);
	const slippedThrough = hasSlippedThrough ? cfg.driftDetail.findings.recurringCount : null;

	return {
		schemaVersion: STREAM_READERS_SCHEMA_VERSION,
		tab: 'drift',
		readOnly: true,
		rollbackLatchPath: null,
		planExpansions: {
			count: expandedSet.size,
			files: [...expandedSet].sort(),
		},
		stoppedAutomatically: {
			totalRows: guard.rows.length,
			byHook: { ...byHook },
			recent: recentStops.slice(-MAX_RECENT_ROWS).reverse(),
		},
		ledgerCounts: {
			findings: countRows(fRes.rows),
			asks: countRows(aRes.rows),
		},
		// Honest [GAP] unless caller passes driftDetail from U2 drift-detail.mjs.
		slippedThrough,
		gaps: { slippedThrough: !hasSlippedThrough },
		skippedLines: ev.skippedLines + guard.skippedLines + fRes.skippedLines + aRes.skippedLines,
		truncated: ev.truncated || guard.truncated || fRes.truncated || aRes.truncated,
		symlinkBlocked: ev.symlinkBlocked || guard.symlinkBlocked || fRes.symlinkBlocked || aRes.symlinkBlocked,
		readError: firstError(ev.readError, guard.readError, fRes.readError, aRes.readError),
	};
}

/** 7. Scorecard stream reader: 512 KiB validated docs/ledger/runs.jsonl + kit.config.json + optional live shadowRows. */
export function readScorecardStream(opts = {}) {
	const cfg = isObject(opts) ? opts : {};
	const root = repoRootOf(cfg);
	const common = commonDirOf(cfg);
	const cap = clampCap(cfg.maxBytes);
	const platform = cfg.platform || process.platform;
	const fsImpl = cfg.fs || fs;

	const rRes = Array.isArray(cfg.runs)
		? { rows: cfg.runs, skippedLines: 0, truncated: false, symlinkBlocked: false, readError: null }
		: readLedgerSafe(root, 'runs', cap, { platform, fs: fsImpl });
	const cfgRes = readKitConfig(root, cap, cfg);
	const boardCfg = cfgRes.data && isObject(cfgRes.data.board) ? cfgRes.data.board : null;
	const streakTarget = boardCfg && Number.isInteger(boardCfg.cleanRunStreakTarget) && boardCfg.cleanRunStreakTarget >= 1
		? boardCfg.cleanRunStreakTarget
		: DEFAULT_STREAK_TARGET;

	const runRows = rRes.rows;
	const latest = runRows.length > 0 ? runRows[runRows.length - 1] : null;
	const recentBuilds = runRows.slice(-10).map((r) => ({
		build: sanitizeOpt(r.build, 32),
		cleanRun: Boolean(r.cleanRun),
		streak: Number.isInteger(r.streak) ? r.streak : 0,
		apiUsd: Number.isFinite(r.apiUsd) ? r.apiUsd : null,
		subEqUsd: Number.isFinite(r.subEqUsd) ? r.subEqUsd : null,
		subHitPct: Number.isFinite(r.subHitPct) ? r.subHitPct : null,
		repPct: Number.isFinite(r.repPct) ? r.repPct : null,
		exp: Number.isInteger(r.exp) ? r.exp : 0,
	}));
	const latestRun = latest ? {
		build: sanitizeOpt(latest.build, 32),
		cleanRun: Boolean(latest.cleanRun),
		streak: Number.isInteger(latest.streak) ? latest.streak : 0,
		repPct: Number.isFinite(latest.repPct) ? latest.repPct : null,
		contractFaults: Number.isInteger(latest.contractFaults) ? latest.contractFaults : null,
		airbags: Number.isInteger(latest.airbags) ? latest.airbags : null,
		hookP50: Number.isFinite(latest.hookP50) ? latest.hookP50 : null,
		hookP95: Number.isFinite(latest.hookP95) ? latest.hookP95 : null,
		kneeMaxPct: Number.isFinite(latest.kneeMaxPct) ? latest.kneeMaxPct : null,
		handoffs: Number.isInteger(latest.handoffs) ? latest.handoffs : null,
		apiUsd: Number.isFinite(latest.apiUsd) ? latest.apiUsd : null,
		subEqUsd: Number.isFinite(latest.subEqUsd) ? latest.subEqUsd : null,
		subHitPct: Number.isFinite(latest.subHitPct) ? latest.subHitPct : null,
		tokTurn: Number.isFinite(latest.tokTurn) ? latest.tokTurn : null,
		exp: Number.isInteger(latest.exp) ? latest.exp : null,
		asks: Number.isInteger(latest.asks) ? latest.asks : null,
		add: Number.isInteger(latest.add) ? latest.add : null,
		del: Number.isInteger(latest.del) ? latest.del : null,
		codeAdd: Number.isInteger(latest.codeAdd) ? latest.codeAdd : null,
		testAdd: Number.isInteger(latest.testAdd) ? latest.testAdd : null,
	} : null;

	// Honest [GAP] unless caller passes live shadowRows.
	let shadowTrial = null;
	if (Array.isArray(cfg.shadowRows) && cfg.shadowRows.length > 0) {
		const normalizedShadowRows = cfg.shadowRows.map((row) => (
			isObject(row) && (row.hookFault === true || row.canary === true)
				? { ...row, clean: false }
				: row
		));
		const evalRes = evaluateShadowWindow(normalizedShadowRows, { minRuns: GRADUATION_MIN_RUNS });
		shadowTrial = {
			gap: false,
			active: true,
			runs: evalRes.runs,
			passedRuns: evalRes.passedRuns,
			consecutiveClean: evalRes.consecutiveClean,
			minRuns: GRADUATION_MIN_RUNS,
			eligible: Boolean(evalRes.eligible),
			verdict: evalRes.eligible ? 'ALLOW' : 'DENY',
		};
	}

	const runsUnreadable = Boolean(rRes.readError || rRes.symlinkBlocked);

	let stageGrades = null;
	if (isObject(cfg.stageGrades) && typeof cfg.stageGrades.buildKey === 'string' && cfg.stageGrades.buildKey !== '') {
		stageGrades = cfg.stageGrades;
	} else if (common && typeof cfg.readStageScorecard === 'function') {
		try {
			const sc = cfg.readStageScorecard(common, { ...cfg, repoRoot: root });
			stageGrades = sc && typeof sc.buildKey === 'string' && sc.buildKey !== '' ? sc : null;
		} catch {
			stageGrades = null;
		}
	}

	return {
		schemaVersion: STREAM_READERS_SCHEMA_VERSION,
		tab: 'scorecard',
		readOnly: true,
		rollbackLatchPath: null,
		totalRuns: runsUnreadable ? null : runRows.length,
		cleanRun: latest ? Boolean(latest.cleanRun) : null,
		streak: runsUnreadable ? null : (latest && Number.isInteger(latest.streak) ? latest.streak : 0),
		streakTarget,
		latestRun,
		recentBuilds,
		shadowTrial,
		stageGrades,
		gaps: { shadowTrial: shadowTrial === null, stageGrades: stageGrades === null, runsLedger: runsUnreadable },
		skippedLines: rRes.skippedLines,
		truncated: rRes.truncated || cfgRes.truncated,
		symlinkBlocked: rRes.symlinkBlocked || cfgRes.symlinkBlocked,
		readError: firstError(rRes.readError, cfgRes.readError),
	};
}

/** Seven frozen read-only Stream Registry descriptors compatible with stream-registry.mjs and board.mjs. */
export const STREAM_READER_DESCRIPTORS = Object.freeze([
	Object.freeze({
		id: 'agents',
		key: 'agents',
		tab: 'agents',
		schemaVersion: STREAM_READERS_SCHEMA_VERSION,
		readOnly: true,
		rollbackLatchPath: null,
		sources: Object.freeze(['<git-common>/kit-events.jsonl', '<git-common>/kit-leases.json', '<git-common>/kit-spend-state.json', 'kit.config.json']),
		build: readAgentsStream,
	}),
	Object.freeze({
		id: 'build',
		key: 'build',
		tab: 'build',
		schemaVersion: STREAM_READERS_SCHEMA_VERSION,
		readOnly: true,
		rollbackLatchPath: null,
		sources: Object.freeze(['<git-common>/kit-lane-state.json', '<git-common>/kit-events.jsonl']),
		build: readBuildStream,
	}),
	Object.freeze({
		id: 'sweep',
		key: 'sweep',
		tab: 'sweep',
		schemaVersion: STREAM_READERS_SCHEMA_VERSION,
		readOnly: true,
		rollbackLatchPath: null,
		sources: Object.freeze(['<git-common>/kit-sweep-approvals.jsonl']),
		build: readSweepStream,
	}),
	Object.freeze({
		id: 'ci',
		key: 'ci',
		tab: 'ci',
		schemaVersion: STREAM_READERS_SCHEMA_VERSION,
		readOnly: true,
		rollbackLatchPath: null,
		sources: Object.freeze(['<git-common>/kit-merge-gate.log', '<git-common>/kit-fix-rounds.jsonl', 'docs/builds/<ver>.cifix.jsonl']),
		build: readCiStream,
	}),
	Object.freeze({
		id: 'release',
		key: 'release',
		tab: 'release',
		schemaVersion: STREAM_READERS_SCHEMA_VERSION,
		readOnly: true,
		rollbackLatchPath: null,
		sources: Object.freeze(['VERSION', 'docs/builds/<ver>.json', 'docs/builds/<ver>.closeout.json', 'docs/builds/<ver>.cutover.json']),
		build: readReleaseStream,
	}),
	Object.freeze({
		id: 'drift',
		key: 'drift',
		tab: 'drift',
		schemaVersion: STREAM_READERS_SCHEMA_VERSION,
		readOnly: true,
		rollbackLatchPath: null,
		sources: Object.freeze(['<git-common>/kit-events.jsonl', '<git-common>/kit-guard-open.log', 'docs/ledger/findings.jsonl', 'docs/ledger/asks.jsonl']),
		build: readDriftStream,
	}),
	Object.freeze({
		id: 'scorecard',
		key: 'scorecard',
		tab: 'scorecard',
		schemaVersion: STREAM_READERS_SCHEMA_VERSION,
		readOnly: true,
		rollbackLatchPath: null,
		sources: Object.freeze(['docs/ledger/runs.jsonl', 'kit.config.json']),
		build: readScorecardStream,
	}),
]);

export const STREAM_READER_MAP = Object.freeze(
	Object.fromEntries(STREAM_READER_DESCRIPTORS.map((d) => [d.id, d])),
);

/**
 * Builds all 7 read-only stream payloads in one single pass over live-snapshot.mjs.
 * Accepts an optional pre-read opts.snapshot (reused via resolveLiveSnapshot with 0 duplicate disk reads).
 */
export function buildStreamReadersSnapshot(opts = {}) {
	const cfg = isObject(opts) ? opts : {};
	const root = repoRootOf(cfg);
	const common = commonDirOf(cfg);
	const cap = clampCap(cfg.maxBytes);
	const snap = resolveLiveSnapshot({
		commonDir: common,
		maxBytes: cap,
		laneStateMaxBytes: Math.min(cap, STATE_MAX_BYTES),
		nowMs: Number.isFinite(cfg.nowMs) ? cfg.nowMs : (Number.isFinite(cfg.now) ? cfg.now : undefined),
		platform: cfg.platform,
		fs: cfg.fs,
		snapshot: cfg.snapshot,
	});
	const kitConfig = readKitConfig(root, cap, cfg);
	const hasExplicitVer = cfg.version !== undefined && cfg.version !== null;
	const repoVersion = hasExplicitVer
		? { version: safeVersionString(String(cfg.version)), symlinkBlocked: false, readError: null }
		: readRepoVersion(root, cfg);
	const sharedOpts = {
		...cfg,
		root,
		common,
		snapshot: snap,
		nowMs: Number.isFinite(cfg.nowMs) ? cfg.nowMs : (Number.isFinite(cfg.now) ? cfg.now : snap.capturedAtMs),
		_kitConfig: kitConfig,
		_repoVersion: repoVersion,
	};
	const streams = {};
	for (const desc of STREAM_READER_DESCRIPTORS) {
		streams[desc.id] = desc.build(sharedOpts);
	}
	return {
		schemaVersion: STREAM_READERS_SCHEMA_VERSION,
		readOnly: true,
		rollbackLatchPath: null,
		capturedAt: snap.capturedAt,
		capturedAtMs: snap.capturedAtMs,
		streams,
	};
}

export const buildAllStreams = buildStreamReadersSnapshot;

/** Standalone read-only CLI entrypoint: node user/kit-tools/stream-readers.mjs [--root <dir>] [--stream <id>] [--json]. */
export function main(argv = process.argv.slice(2)) {
	let root = process.cwd();
	let streamId = null;
	let asJson = false;
	for (let i = 0; i < argv.length; i += 1) {
		const a = argv[i];
		if (a === '--root') {
			if (!argv[i + 1] || argv[i + 1].startsWith('--')) {
				process.stderr.write('missing value for --root\n');
				return 2;
			}
			root = path.resolve(argv[i + 1]);
			i += 1;
		} else if (a === '--stream') {
			if (!argv[i + 1] || argv[i + 1].startsWith('--')) {
				process.stderr.write('missing value for --stream\n');
				return 2;
			}
			streamId = argv[i + 1];
			i += 1;
		} else if (a === '--json') {
			asJson = true;
		}
	}
	const common = resolveCommonDir(root);
	if (streamId !== null) {
		const desc = Object.hasOwn(STREAM_READER_MAP, streamId) ? STREAM_READER_MAP[streamId] : null;
		if (!desc) {
			process.stderr.write(`unknown stream: ${sanitizeStreamText(streamId, 40)}\n`);
			return 2;
		}
		const payload = desc.build({ root, common });
		process.stdout.write(asJson ? `${JSON.stringify(payload, null, 2)}\n` : `${desc.id}: ok (schema v${payload.schemaVersion})\n`);
		return 0;
	}
	const all = buildStreamReadersSnapshot({ root, common });
	process.stdout.write(asJson ? `${JSON.stringify(all, null, 2)}\n` : `streams: ${Object.keys(all.streams).join(', ')}\n`);
	return 0;
}

if (runDirectly(import.meta.url)) {
	process.exitCode = main(process.argv.slice(2));
}
