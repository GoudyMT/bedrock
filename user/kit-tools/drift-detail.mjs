#!/usr/bin/env node
// Intake #226-C3 (DRIFT-BOARD, v2.6.6 Unit U2): read-only Drift detail snapshot builder,
// Stream Registry descriptor (DRIFT_DETAIL_STREAM_DESCRIPTOR), and standalone CLI.
// Reads <git common>/kit-guard-open.log, <git common>/kit-drift-observations.jsonl, and
// docs/ledger/{findings,asks}.jsonl via safe-read.mjs (canonical 512 KiB cap, O_NOFOLLOW,
// nlink === 1, symlink-ancestor refusal, secret + host-path scrubbing) and imports all 6
// canonical drift helpers directly from ledger.mjs with zero fallback copies.
// NG #265: 0 SQLite / .kit/drift-index.json persistence, 0 writes, 0 network, pure ASCII.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import safeSpawn from './safe-spawn.cjs';
import { runDirectly } from './tool-helpers.cjs';
import { DRIFT_OBSERVATIONS_FILE } from './drift-tripwire.mjs';
import {
	LEDGER_FILES,
	ROW_MAX_BYTES,
	DRIFT_STATUSES,
	driftGroupKey,
	normBuildRef,
	parseSemver,
	compareSemver,
	compareBuildRefs,
	isVerifyDriftRow,
	evaluateDriftClosure,
	validateLedgerRow,
} from './ledger.mjs';
import {
	SAFE_READ_MAX_BYTES,
	SafeReadError,
	hasSymlinkAncestor,
	readBoundedText,
	HOST_PATH_RE,
	REDACTED_PATH,
	scrubText,
} from './safe-read.mjs';

export {
	DRIFT_STATUSES,
	driftGroupKey,
	normBuildRef,
	parseSemver,
	compareSemver,
	evaluateDriftClosure,
};

export const DRIFT_DETAIL_SCHEMA_VERSION = 1;
export const MAX_LOG_BYTES = SAFE_READ_MAX_BYTES;
export const MAX_LEDGER_BYTES = SAFE_READ_MAX_BYTES;
export const MAX_RECENT_ITEMS = 50;
export const MAX_TOP_PATHS = 25;
export const FORBIDDEN_TELEMETRY_FILES = Object.freeze(['triage-spans.jsonl', 'b5b-shadow.jsonl']);

const GUARD_OPEN_LOG = 'kit-guard-open.log';
const NON_ACTIVE_VERDICTS = new Set(['refuted', 'duplicate']);
const LINK_OR_TYPE_ERROR_CODES = new Set(['SYMLINK_REJECTED', 'HARDLINK_REJECTED', 'NOT_REGULAR_FILE', 'FILE_CHANGED']);

// Spaced host-path matcher complementing safe-read.mjs HOST_PATH_RE so paths with spaces
// (e.g. "C:\Users\John Doe\secret plans\notes.md") or /tmp / /var/folders / /mnt/<x> paths
// are redacted whole without corrupting URLs or repo-relative subpaths.
const HOST_PATH_PREFIX_RE = /^(?:[A-Za-z]:[\\/]|\/(?:private\/var\/folders|var\/folders|home|Users|root|tmp|mnt\/[a-z])\/|\\\\[^\\\s]+\\)/;
const HOST_PATH_BODY = /(?:[^\r\n\s"',;)|<>]|\)(?=[\\/])|[^\S\r\n]+(?!(?:https?|file):\/\/)[^\r\n\s"',;)|<>])+/.source;
const SPACED_HOST_PATH_RE = new RegExp(
	`(?:${/(?<![A-Za-z0-9_])[A-Za-z]:[\\/]/.source}${HOST_PATH_BODY}|${/(?<=^|[\s"'=(:,])\/(?:private\/var\/folders|var\/folders|home|Users|root|tmp|mnt\/[a-z])\//.source}${HOST_PATH_BODY}|${/(?<=^|[\s"'=(:,])\\\\[^\\\r\n\s"',;)|<>]+\\/.source}${HOST_PATH_BODY})`,
	'g',
);

const isText = (v) => typeof v === 'string' && v.trim() !== '';
const isObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const isForbiddenTelemetryName = (name) => FORBIDDEN_TELEMETRY_FILES.includes(String(name || '').toLowerCase());
const normPath = (p) => {
	const s = String(p).replace(/^\\\\\?\\UNC\\/, '\\\\').replace(/^\\\\\?\\/, '');
	return process.platform === 'win32' ? s.toLowerCase() : s;
};

function parseTsMs(ts) {
	if (!isText(ts)) return Number.NaN;
	return Date.parse(ts);
}

function compareTs(a, b) {
	const ma = parseTsMs(a);
	const mb = parseTsMs(b);
	if (Number.isFinite(ma) && Number.isFinite(mb)) return ma === mb ? 0 : (ma > mb ? 1 : -1);
	if (Number.isFinite(ma)) return 1;
	if (Number.isFinite(mb)) return -1;
	const sa = String(a || '');
	const sb = String(b || '');
	return sa === sb ? 0 : (sa > sb ? 1 : -1);
}

function cmpDriftRow(a, b) {
	const c = compareBuildRefs(a.buildRef, b.buildRef);
	if (c !== null && c !== 0) return c;
	if (Number.isFinite(a.tsMs) && Number.isFinite(b.tsMs) && a.tsMs !== b.tsMs) return a.tsMs > b.tsMs ? 1 : -1;
	if (Number.isFinite(a.tsMs) !== Number.isFinite(b.tsMs)) return Number.isFinite(a.tsMs) ? 1 : -1;
	return a.idx - b.idx;
}

function isDriftRowAtOrBefore(r, v) {
	const c = compareBuildRefs(r.buildRef, v.buildRef);
	if (c !== null) return c <= 0;
	if (Number.isFinite(r.tsMs) && Number.isFinite(v.tsMs) && r.tsMs !== v.tsMs) return r.tsMs <= v.tsMs;
	return r.idx < v.idx;
}

function isDriftRowStrictlyAfter(r, v) {
	const c = compareBuildRefs(r.buildRef, v.buildRef);
	if (c !== null) return c > 0;
	if (Number.isFinite(r.tsMs) && Number.isFinite(v.tsMs) && r.tsMs !== v.tsMs) return r.tsMs > v.tsMs;
	return r.idx > v.idx;
}

function wrapDriftRow(row, idx, extra = null) {
	const isVerify = isVerifyDriftRow(row);
	const buildRef = isVerify
		? (isText(row.build) ? row.build.trim() : row.verifiedInBuild.trim())
		: (isText(row.build) ? row.build.trim() : '');
	const count = Number.isInteger(row.count) && row.count >= 1 ? row.count : 1;
	const item = { row, idx, tsMs: parseTsMs(row.ts), isVerify, buildRef, count };
	return extra ? Object.assign(item, extra) : item;
}

function selectCountedGroupRows(wrappedRows) {
	const activeRows = wrappedRows.filter((r) => !r.isVerify);
	const verifyRows = wrappedRows.filter((r) => r.isVerify).sort(cmpDriftRow);
	const countedVerifyRows = [];
	let prevVerify = null;
	for (const v of verifyRows) {
		if (prevVerify === null) {
			if (!activeRows.some((r) => isDriftRowAtOrBefore(r, v))) countedVerifyRows.push(v);
			prevVerify = v;
		} else {
			const c = compareBuildRefs(v.buildRef, prevVerify.buildRef);
			if (c !== null && c > 0) {
				if (!activeRows.some((r) => isDriftRowStrictlyAfter(r, prevVerify) && isDriftRowAtOrBefore(r, v))) {
					countedVerifyRows.push(v);
				}
				prevVerify = v;
			}
		}
	}
	return { activeRows, verifyRows, countedRows: [...activeRows, ...countedVerifyRows] };
}

function sanitizeText(val, max = 160) {
	if (typeof val !== 'string') return '';
	SPACED_HOST_PATH_RE.lastIndex = 0;
	const noSpacedHost = val.replace(SPACED_HOST_PATH_RE, REDACTED_PATH);
	const scrubbed = scrubText(noSpacedHost);
	const ascii = scrubbed.replace(/[^\x20-\x7e]/g, ' ').trim();
	return ascii.length > max ? ascii.slice(0, max) : ascii;
}

function sanitizeOptionalText(val, max = 160) {
	const s = sanitizeText(val, max);
	return s || null;
}

function sanitizePathField(val, max = 120) {
	if (typeof val !== 'string') return null;
	const trimmed = val.replace(/[^\x20-\x7e]/g, ' ').trim();
	if (!trimmed) return null;
	if (HOST_PATH_PREFIX_RE.test(trimmed) || HOST_PATH_RE.test(trimmed)) return REDACTED_PATH;
	return sanitizeOptionalText(trimmed, max);
}

function sha8(text) {
	return crypto.createHash('sha256').update(String(text), 'utf8').digest('hex').slice(0, 8);
}

function formatPublicGroupKey(exactKey, displayRootId) {
	const rawRootId = exactKey.startsWith('root:') ? exactKey.slice(5) : exactKey;
	const clean = sanitizeText(rawRootId, 120);
	if (clean === rawRootId && clean.length > 0 && !clean.includes('#')) {
		return `root:${clean}`;
	}
	return `root:${clean || displayRootId || '(redacted)'}#${sha8(exactKey)}`;
}

function outsideRepoLabel(clean) {
	const base = path.win32.basename(path.posix.basename(clean)).replace(/[^\x20-\x7e]/g, '');
	const safe = base && base !== '.' && base !== '..' ? sanitizeText(base, 80) : '';
	return `[outside-repo]/${safe || 'unknown'}`;
}

function isAbsoluteOrHostPath(clean) {
	return path.isAbsolute(clean) || /^[A-Za-z]:[\\/]/.test(clean) || /^\\\\/.test(clean);
}

function isForeignHostPath(clean) {
	return process.platform !== 'win32' && (/^[A-Za-z]:[\\/]/.test(clean) || /^\\\\/.test(clean));
}

function resolveCanonicalPath(targetPath) {
	const resolved = path.resolve(targetPath);
	const tail = [];
	let cur = resolved;
	for (;;) {
		try {
			const realCur = fs.realpathSync.native(cur);
			return tail.length ? path.join(realCur, ...tail.reverse()) : realCur;
		} catch {
			const parent = path.dirname(cur);
			if (parent === cur) return resolved;
			tail.push(path.basename(cur));
			cur = parent;
		}
	}
}

/**
 * Normalizes a logged observation path relative to the canonical repository root.
 * Returns '.' on root, POSIX relative path inside root, '[outside-repo]/<base>' for external or
 * parent-traversal paths, and '(unknown)' for blank or non-string inputs.
 */
export function normalizeLoggedPath(rawPath, realRoot = null) {
	if (typeof rawPath !== 'string' || !rawPath.trim()) return '(unknown)';
	const clean = rawPath.replace(/[^\x20-\x7e]/g, '').trim();
	if (!clean) return '(unknown)';
	if (isForeignHostPath(clean)) return outsideRepoLabel(clean);
	const posixClean = clean.replace(/\\/g, '/');
	const posixNorm = path.posix.normalize(posixClean);
	const climbsOut = posixNorm === '..' || posixNorm.startsWith('../');

	if (realRoot) {
		const canonRoot = resolveCanonicalPath(realRoot);
		const abs = isAbsoluteOrHostPath(clean) ? path.resolve(clean) : path.resolve(canonRoot, clean);
		const canonAbs = resolveCanonicalPath(abs);
		const rel = path.relative(normPath(canonRoot), normPath(canonAbs));
		if (rel === '') return '.';
		if (rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel)) {
			const origRel = path.relative(canonRoot, canonAbs).split(path.sep).join('/');
			return sanitizeText(origRel, 160) || '(unknown)';
		}
		return outsideRepoLabel(clean);
	}
	if (isAbsoluteOrHostPath(clean) || climbsOut) {
		return outsideRepoLabel(clean);
	}
	return sanitizeText(posixNorm, 160) || '(unknown)';
}

function clampCap(maxBytes, fallback = SAFE_READ_MAX_BYTES) {
	if (!Number.isInteger(maxBytes) || maxBytes <= 0) return Math.min(fallback, SAFE_READ_MAX_BYTES);
	return Math.min(maxBytes, SAFE_READ_MAX_BYTES);
}

// Reads a bounded JSONL file (<= canonical 512 KiB) in commonDir via safe-read.mjs.
function readCommonJsonl(common, basename, maxBytes = MAX_LOG_BYTES) {
	if (!common || typeof common !== 'string') {
		return { rows: [], skippedLines: 0, truncated: false, symlinkBlocked: false, readError: null };
	}
	if (isForbiddenTelemetryName(basename)) {
		return { rows: [], skippedLines: 0, truncated: false, symlinkBlocked: false, readError: 'FORBIDDEN_FILE' };
	}
	const cap = clampCap(maxBytes, MAX_LOG_BYTES);
	const file = path.join(common, basename);
	let text;
	try {
		text = readBoundedText(file, { maxBytes: cap });
	} catch (err) {
		if (err instanceof SafeReadError) {
			if (err.code === 'MISSING_FILE') {
				return { rows: [], skippedLines: 0, truncated: false, symlinkBlocked: false, readError: null };
			}
			if (err.code === 'FILE_OVERSIZE') {
				return { rows: [], skippedLines: 0, truncated: true, symlinkBlocked: false, readError: 'FILE_OVERSIZE' };
			}
			if (LINK_OR_TYPE_ERROR_CODES.has(err.code)) {
				return { rows: [], skippedLines: 0, truncated: false, symlinkBlocked: true, readError: err.code };
			}
			return { rows: [], skippedLines: 0, truncated: false, symlinkBlocked: false, readError: err.code || 'READ_FAULT' };
		}
		return { rows: [], skippedLines: 0, truncated: false, symlinkBlocked: false, readError: 'READ_FAULT' };
	}

	try {
		const realCommon = fs.realpathSync.native(common);
		const realFile = fs.realpathSync.native(file);
		if (normPath(path.dirname(realFile)) !== normPath(realCommon)) {
			return { rows: [], skippedLines: 0, truncated: false, symlinkBlocked: true, readError: 'SYMLINK_REJECTED' };
		}
	} catch {
		return { rows: [], skippedLines: 0, truncated: false, symlinkBlocked: true, readError: 'SYMLINK_REJECTED' };
	}

	// Only parse newline-terminated lines so an in-progress torn trailing write is safely ignored.
	const lastNl = text.lastIndexOf('\n');
	const complete = lastNl >= 0 ? text.slice(0, lastNl) : '';
	const rows = [];
	let skippedLines = 0;
	for (const raw of complete.split('\n')) {
		const line = raw.replace(/\r$/, '').trim();
		if (!line) continue;
		try {
			const parsed = JSON.parse(line);
			if (isObject(parsed)) rows.push(parsed);
			else skippedLines += 1;
		} catch {
			skippedLines += 1;
		}
	}
	return { rows, skippedLines, truncated: false, symlinkBlocked: false, readError: null };
}

/** Reads <git common>/kit-guard-open.log via safe-read.mjs (canonical 512 KiB cap, link refusal, scrubbing). */
export function readGuardOpenLog(common, opts = {}) {
	const maxBytes = clampCap(opts.maxBytes, MAX_LOG_BYTES);
	const maxRecent = Number.isInteger(opts.maxRecent) && opts.maxRecent > 0 ? opts.maxRecent : MAX_RECENT_ITEMS;
	const { rows, skippedLines, truncated, symlinkBlocked, readError } = readCommonJsonl(common, GUARD_OPEN_LOG, maxBytes);
	const byHook = Object.create(null);
	const normalized = [];
	for (const row of rows) {
		const hook = sanitizeText(row.hook || row.kind || 'unknown', 48) || 'unknown';
		byHook[hook] = (byHook[hook] || 0) + 1;
		normalized.push({
			at: sanitizeOptionalText(row.at, 40),
			hook,
			kind: sanitizeOptionalText(row.kind, 40),
			cause: sanitizeOptionalText(row.cause || row.error || row.reason, 160),
			file: sanitizePathField(row.file, 120),
			tool: sanitizeOptionalText(row.tool, 40),
			wouldDeny: Boolean(row.wouldDeny),
		});
	}
	const recent = normalized.slice(-maxRecent).reverse();
	return {
		totalRows: normalized.length,
		skippedLines,
		truncated,
		symlinkBlocked,
		readError,
		byHook: { ...byHook },
		recent,
	};
}

/**
 * Reads <git common>/kit-drift-observations.jsonl via safe-read.mjs with canonical 512 KiB cap,
 * symlink/hardlink refusal, path normalization, and secret + host-path scrubbing.
 */
export function readDriftObservationsDetail(common, opts = {}) {
	const maxBytes = clampCap(opts.maxBytes, MAX_LOG_BYTES);
	const maxRecent = Number.isInteger(opts.maxRecent) && opts.maxRecent > 0 ? opts.maxRecent : MAX_RECENT_ITEMS;
	const maxPaths = Number.isInteger(opts.maxPaths) && opts.maxPaths > 0 ? opts.maxPaths : MAX_TOP_PATHS;
	let realRoot = null;
	if (typeof opts.root === 'string' && opts.root) {
		realRoot = resolveCanonicalPath(opts.root);
	}
	const { rows, skippedLines, truncated, symlinkBlocked, readError } = readCommonJsonl(common, DRIFT_OBSERVATIONS_FILE, maxBytes);
	const counts = { staleSha: 0, dupRead: 0, rotate: 0 };
	const byPathMap = Object.create(null);
	const normalized = [];
	for (const row of rows) {
		const relPath = normalizeLoggedPath(row.path, realRoot);
		const staleSha = Boolean(row.staleSha);
		const dupRead = Boolean(row.dupRead);
		const rotate = Boolean(row.rotate);
		if (staleSha) counts.staleSha += 1;
		if (dupRead) counts.dupRead += 1;
		if (rotate) counts.rotate += 1;
		const at = sanitizeOptionalText(row.at, 40);
		const entry = {
			at,
			mode: sanitizeOptionalText(row.mode, 24),
			path: relPath,
			staleSha,
			dupRead,
			rotate,
		};
		normalized.push(entry);
		let agg = byPathMap[relPath];
		if (!agg) {
			agg = { path: relPath, count: 0, staleSha: 0, dupRead: 0, rotate: 0, lastAt: null };
			byPathMap[relPath] = agg;
		}
		agg.count += 1;
		if (staleSha) agg.staleSha += 1;
		if (dupRead) agg.dupRead += 1;
		if (rotate) agg.rotate += 1;
		if (at && (!agg.lastAt || compareTs(at, agg.lastAt) > 0)) agg.lastAt = at;
	}
	const byPath = Object.values(byPathMap)
		.sort((a, b) => (b.count - a.count) || a.path.localeCompare(b.path))
		.slice(0, maxPaths);
	const recent = normalized.slice(-maxRecent).reverse();
	return {
		totalRows: normalized.length,
		skippedLines,
		truncated,
		symlinkBlocked,
		readError,
		counts,
		byPath,
		recent,
	};
}

/**
 * Deterministic O(N log N) cross-build recurrence grouper over docs/ledger/findings.jsonl ($0 LLM).
 * Groups strictly by driftGroupKey(row) ('root:<id>') and delegates status, counts, and normalized
 * build tracking directly to ledger.mjs evaluateDriftClosure.
 */
export function groupFindingsRecurrence(rows = []) {
	const validRows = [];
	const metaByKey = new Map();
	const byStage = Object.create(null);
	const bySeverity = Object.create(null);

	for (let idx = 0; idx < (Array.isArray(rows) ? rows.length : 0); idx += 1) {
		const row = rows[idx];
		if (!isObject(row)) continue;
		const verdict = sanitizeOptionalText(row.verdict, 24);
		if (verdict && NON_ACTIVE_VERDICTS.has(verdict)) continue;
		const groupKey = driftGroupKey(row);
		if (!groupKey) continue;
		validRows.push(row);

		const stage = sanitizeOptionalText(row.stage, 32);
		const severity = sanitizeOptionalText(row.severity, 24);
		const guardTarget = sanitizeOptionalText(row.guardTarget, 120);
		const ts = sanitizeOptionalText(row.ts, 40);

		let m = metaByKey.get(groupKey);
		if (!m) {
			const displayRootId = sanitizeText(row.rootId, 120) || '(redacted)';
			m = {
				groupKey,
				displayRootId,
				stages: new Set(),
				severities: new Set(),
				verdicts: new Set(),
				guardTargets: new Set(),
				rawRows: [],
				rowCount: 0,
				firstSeen: null,
				lastSeen: null,
			};
			metaByKey.set(groupKey, m);
		}
		m.rawRows.push(wrapDriftRow(row, idx, { stage, severity }));
		m.rowCount += 1;
		if (stage) m.stages.add(stage);
		if (severity) m.severities.add(severity);
		if (verdict) m.verdicts.add(verdict);
		if (guardTarget) m.guardTargets.add(guardTarget);
		if (ts && (!m.firstSeen || compareTs(ts, m.firstSeen) < 0)) m.firstSeen = ts;
		if (ts && (!m.lastSeen || compareTs(ts, m.lastSeen) > 0)) m.lastSeen = ts;
	}

	for (const m of metaByKey.values()) {
		const { countedRows } = selectCountedGroupRows(m.rawRows);
		for (const r of countedRows) {
			if (r.stage) byStage[r.stage] = (byStage[r.stage] || 0) + r.count;
			if (r.severity) bySeverity[r.severity] = (bySeverity[r.severity] || 0) + r.count;
		}
	}

	const closed = evaluateDriftClosure(validRows);
	let totalCount = 0;
	const groups = closed.map((c) => {
		const m = metaByKey.get(c.key);
		const builds = c.seenInBuilds.map((b) => sanitizeText(b, 64)).filter(Boolean);
		const buildCount = builds.length;
		const occurrences = c.occurrences;
		totalCount += occurrences;
		return {
			groupKey: formatPublicGroupKey(c.key, m.displayRootId),
			rootId: m.displayRootId,
			displayRootId: m.displayRootId,
			stages: [...m.stages].sort(),
			severities: [...m.severities].sort(),
			verdicts: [...m.verdicts].sort(),
			guardTargets: [...m.guardTargets].sort(),
			builds,
			buildCount,
			repeatLabel: buildCount >= 2 ? `Repeat ${buildCount}x` : null,
			seenInLabel: buildCount > 0 ? `Seen in ${builds.join(', ')}` : null,
			rowCount: m.rowCount,
			occurrences,
			totalCount: occurrences,
			firstSeen: m.firstSeen,
			lastSeen: m.lastSeen,
			status: c.status,
			fixToPrevent: sanitizeOptionalText(c.fixToPrevent, 160),
			trackedIn: sanitizeOptionalText(c.trackedIn, 80),
			verifiedInBuild: sanitizeOptionalText(c.verifiedInBuild, 64),
		};
	}).sort((a, b) => (b.buildCount - a.buildCount) || (b.totalCount - a.totalCount) || a.groupKey.localeCompare(b.groupKey));

	return {
		totalRows: Array.isArray(rows) ? rows.length : 0,
		totalCount,
		groupCount: groups.length,
		recurringCount: groups.filter((g) => g.buildCount >= 2).length,
		byStage: { ...byStage },
		bySeverity: { ...bySeverity },
		groups,
	};
}

/**
 * Deterministic O(N log N) cross-build recurrence grouper over docs/ledger/asks.jsonl ($0 LLM).
 * Groups asks ONLY by exact driftGroupKey(row) ('root:<id>') via ledger.mjs evaluateDriftClosure.
 * Asks without rootId stay ungrouped ('ask:<id>') with repeatLabel: null.
 */
export function groupAsksRecurrence(rows = []) {
	const groupedRows = [];
	const groupedMeta = new Map();
	const ungroupedItems = [];
	const usedUngroupedKeys = new Set();
	const byKind = Object.create(null);
	const byGuardTarget = Object.create(null);
	let ungroupedIdx = 0;

	for (let idx = 0; idx < (Array.isArray(rows) ? rows.length : 0); idx += 1) {
		const row = rows[idx];
		if (!isObject(row)) continue;
		const verdict = sanitizeOptionalText(row.verdict, 24);
		if (verdict && NON_ACTIVE_VERDICTS.has(verdict)) continue;
		const count = Number.isInteger(row.count) && row.count >= 1 ? row.count : 1;
		const kind = sanitizeOptionalText(row.kind, 48);
		const guardTarget = sanitizeOptionalText(row.guardTarget, 120);
		const ts = sanitizeOptionalText(row.ts, 40);

		const exactKey = driftGroupKey(row);
		if (exactKey) {
			groupedRows.push(row);
			let m = groupedMeta.get(exactKey);
			if (!m) {
				const displayRootId = sanitizeText(row.rootId, 120) || '(redacted)';
				m = {
					groupKey: exactKey,
					displayRootId,
					kinds: new Set(),
					guardTargets: new Set(),
					rawRows: [],
					rowCount: 0,
					firstSeen: null,
					lastSeen: null,
				};
				groupedMeta.set(exactKey, m);
			}
			m.rawRows.push(wrapDriftRow(row, idx, { kind, guardTarget }));
			m.rowCount += 1;
			if (kind) m.kinds.add(kind);
			if (guardTarget) m.guardTargets.add(guardTarget);
			if (ts && (!m.firstSeen || compareTs(ts, m.firstSeen) < 0)) m.firstSeen = ts;
			if (ts && (!m.lastSeen || compareTs(ts, m.lastSeen) > 0)) m.lastSeen = ts;
		} else {
			const askId = sanitizeOptionalText(row.id, 64);
			const baseKey = `ask:${askId || `row-${ungroupedIdx}`}`;
			let uKey = baseKey;
			let suffix = ungroupedIdx;
			while (usedUngroupedKeys.has(uKey)) {
				uKey = `${baseKey}-${suffix}`;
				suffix += 1;
			}
			usedUngroupedKeys.add(uKey);
			ungroupedIdx += 1;
			const [closedSingle] = evaluateDriftClosure([{ ...row, rootId: uKey }]);
			const builds = closedSingle ? closedSingle.seenInBuilds.map((b) => sanitizeText(b, 64)).filter(Boolean) : [];
			const occurrences = closedSingle ? closedSingle.occurrences : count;
			if (kind) byKind[kind] = (byKind[kind] || 0) + occurrences;
			if (guardTarget) byGuardTarget[guardTarget] = (byGuardTarget[guardTarget] || 0) + occurrences;
			ungroupedItems.push({
				groupKey: uKey,
				grouped: false,
				rootId: null,
				displayRootId: null,
				kinds: kind ? [kind] : [],
				guardTargets: guardTarget ? [guardTarget] : [],
				builds,
				buildCount: builds.length,
				repeatLabel: null,
				seenInLabel: builds.length > 0 ? `Seen in ${builds.join(', ')}` : null,
				rowCount: 1,
				occurrences,
				totalCount: occurrences,
				firstSeen: ts,
				lastSeen: ts,
				status: closedSingle ? closedSingle.status : 'open',
				fixToPrevent: sanitizeOptionalText(closedSingle && closedSingle.fixToPrevent, 160),
				trackedIn: sanitizeOptionalText(closedSingle && closedSingle.trackedIn, 80),
				verifiedInBuild: sanitizeOptionalText(closedSingle && closedSingle.verifiedInBuild, 64),
			});
		}
	}

	for (const m of groupedMeta.values()) {
		const { countedRows } = selectCountedGroupRows(m.rawRows);
		for (const r of countedRows) {
			if (r.kind) byKind[r.kind] = (byKind[r.kind] || 0) + r.count;
			if (r.guardTarget) byGuardTarget[r.guardTarget] = (byGuardTarget[r.guardTarget] || 0) + r.count;
		}
	}

	const closedGrouped = evaluateDriftClosure(groupedRows).map((c) => {
		const m = groupedMeta.get(c.key);
		const builds = c.seenInBuilds.map((b) => sanitizeText(b, 64)).filter(Boolean);
		const buildCount = builds.length;
		const occurrences = c.occurrences;
		return {
			groupKey: formatPublicGroupKey(c.key, m.displayRootId),
			grouped: true,
			rootId: m.displayRootId,
			displayRootId: m.displayRootId,
			kinds: [...m.kinds].sort(),
			guardTargets: [...m.guardTargets].sort(),
			builds,
			buildCount,
			repeatLabel: buildCount >= 2 ? `Repeat ${buildCount}x` : null,
			seenInLabel: buildCount > 0 ? `Seen in ${builds.join(', ')}` : null,
			rowCount: m.rowCount,
			occurrences,
			totalCount: occurrences,
			firstSeen: m.firstSeen,
			lastSeen: m.lastSeen,
			status: c.status,
			fixToPrevent: sanitizeOptionalText(c.fixToPrevent, 160),
			trackedIn: sanitizeOptionalText(c.trackedIn, 80),
			verifiedInBuild: sanitizeOptionalText(c.verifiedInBuild, 64),
		};
	});

	const groups = [...closedGrouped, ...ungroupedItems].sort(
		(a, b) => (Number(b.grouped) - Number(a.grouped)) || (b.buildCount - a.buildCount) || (b.totalCount - a.totalCount) || a.groupKey.localeCompare(b.groupKey),
	);
	const totalCount = groups.reduce((acc, g) => acc + g.occurrences, 0);

	return {
		totalRows: Array.isArray(rows) ? rows.length : 0,
		totalCount,
		groupCount: groups.length,
		recurringCount: groups.filter((g) => g.repeatLabel !== null).length,
		byKind: { ...byKind },
		byGuardTarget: { ...byGuardTarget },
		groups,
	};
}

function resolveCommonDir(root) {
	if (typeof root !== 'string' || !root.trim()) return null;
	const r = safeSpawn.gitRead(root, ['rev-parse', '--git-common-dir'], { encoding: 'utf8' });
	if (r && r.status === 0 && typeof r.stdout === 'string' && r.stdout.trim()) {
		return path.resolve(root, r.stdout.trim());
	}
	const dotGit = path.join(root, '.git');
	try {
		return fs.statSync(dotGit).isDirectory() ? dotGit : null;
	} catch {
		return null;
	}
}

/**
 * Reads docs/ledger/<kind>.jsonl via safe-read.mjs enforcing containment inside root,
 * canonical 512 KiB size cap, symlink/junction/hardlink refusal, and ledger.mjs row validation.
 */
export function readLedgerSafe(root, kind, maxBytes = MAX_LEDGER_BYTES) {
	const cap = clampCap(maxBytes, MAX_LEDGER_BYTES);
	const name = Object.hasOwn(LEDGER_FILES, kind) ? LEDGER_FILES[kind] : null;
	if (!name || isForbiddenTelemetryName(name)) return { rows: [], ledgerErrors: 1 };
	if (typeof root !== 'string' || !root.trim()) return { rows: [], ledgerErrors: 1 };
	let realRoot;
	try {
		realRoot = fs.realpathSync.native(root);
	} catch {
		return { rows: [], ledgerErrors: 1 };
	}
	const ledgerDir = path.join(realRoot, 'docs', 'ledger');
	if (hasSymlinkAncestor(ledgerDir, realRoot)) {
		return { rows: [], ledgerErrors: 1 };
	}
	const file = path.join(ledgerDir, name);
	if (isForbiddenTelemetryName(path.basename(file))) return { rows: [], ledgerErrors: 1 };

	let text;
	try {
		text = readBoundedText(file, { maxBytes: cap, stopAt: realRoot });
	} catch (err) {
		if (err instanceof SafeReadError && err.code === 'MISSING_FILE') {
			return { rows: [], ledgerErrors: 0 };
		}
		return { rows: [], ledgerErrors: 1 };
	}

	let realFile;
	try {
		realFile = fs.realpathSync.native(file);
	} catch {
		return { rows: [], ledgerErrors: 1 };
	}
	const rel = path.relative(normPath(realRoot), normPath(realFile));
	if (!rel || rel === '..' || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) {
		return { rows: [], ledgerErrors: 1 };
	}
	if (isForbiddenTelemetryName(path.basename(realFile))) return { rows: [], ledgerErrors: 1 };

	const lines = text.split('\n').map((l) => l.replace(/\r$/, '')).filter((l) => l !== '');
	const rows = [];
	let ledgerErrors = 0;
	for (const line of lines) {
		let row;
		try {
			row = JSON.parse(line);
		} catch {
			ledgerErrors += 1;
			continue;
		}
		const verdict = validateLedgerRow(kind, row);
		const over = Buffer.byteLength(line, 'utf8') > ROW_MAX_BYTES;
		if (!verdict.ok || over) {
			ledgerErrors += verdict.errors.length + (over ? 1 : 0);
		} else {
			rows.push(row);
		}
	}
	return { rows, ledgerErrors };
}

/** Assembles the full read-only driftDetail block for board.mjs /api/snapshot & Stream Registry. */
export function buildDriftDetail(opts = {}) {
	const safeOpts = opts && typeof opts === 'object' ? opts : {};
	const root = typeof safeOpts.root === 'string' && safeOpts.root.trim() ? safeOpts.root : null;
	const common = safeOpts.common !== undefined
		? safeOpts.common
		: (root ? resolveCommonDir(root) : null);

	let findings = safeOpts.findings;
	let findingsErrors = safeOpts.findingsErrors;
	if (findings === undefined) {
		if (root) {
			const loaded = readLedgerSafe(root, 'findings');
			findings = loaded.rows;
			if (findingsErrors === undefined) findingsErrors = loaded.ledgerErrors;
		} else {
			findings = [];
		}
	}

	let asks = safeOpts.asks;
	let asksErrors = safeOpts.asksErrors;
	if (asks === undefined) {
		if (root) {
			const loaded = readLedgerSafe(root, 'asks');
			asks = loaded.rows;
			if (asksErrors === undefined) asksErrors = loaded.ledgerErrors;
		} else {
			asks = [];
		}
	}

	const fErr = Number.isInteger(findingsErrors) && findingsErrors >= 0 ? findingsErrors : 0;
	const aErr = Number.isInteger(asksErrors) && asksErrors >= 0 ? asksErrors : 0;
	return {
		schemaVersion: DRIFT_DETAIL_SCHEMA_VERSION,
		guardOpen: readGuardOpenLog(common),
		driftObservations: readDriftObservationsDetail(common, { root }),
		findings: { ...groupFindingsRecurrence(findings), ledgerErrors: fErr },
		asks: { ...groupAsksRecurrence(asks), ledgerErrors: aErr },
		ledgerErrors: { findings: fErr, asks: aErr },
	};
}

/** Frozen read-only Stream Registry descriptor compatible with board.mjs /api/snapshot & stream-registry.mjs. */
export const DRIFT_DETAIL_STREAM_DESCRIPTOR = Object.freeze({
	id: 'driftDetail',
	key: 'driftDetail',
	schemaVersion: DRIFT_DETAIL_SCHEMA_VERSION,
	tab: 'drift',
	readOnly: true,
	sources: Object.freeze([
		'docs/ledger/findings.jsonl',
		'docs/ledger/asks.jsonl',
		'<git-common>/kit-guard-open.log',
		'<git-common>/kit-drift-observations.jsonl',
	]),
	build: buildDriftDetail,
});

/** Standalone read-only CLI entrypoint: node user/kit-tools/drift-detail.mjs [--root <dir>] [--json]. */
export function main(argv = process.argv.slice(2)) {
	let root = process.cwd();
	for (let i = 0; i < argv.length; i += 1) {
		if (argv[i] === '--root' && argv[i + 1]) {
			root = path.resolve(argv[i + 1]);
			i += 1;
		}
	}
	const common = resolveCommonDir(root);
	const findingsRes = readLedgerSafe(root, 'findings');
	const asksRes = readLedgerSafe(root, 'asks');
	const out = buildDriftDetail({
		root,
		common,
		findings: findingsRes.rows,
		asks: asksRes.rows,
		findingsErrors: findingsRes.ledgerErrors,
		asksErrors: asksRes.ledgerErrors,
	});
	process.stdout.write(`${JSON.stringify(out)}\n`);
	return 0;
}

if (runDirectly(import.meta.url)) {
	process.exitCode = main();
}
