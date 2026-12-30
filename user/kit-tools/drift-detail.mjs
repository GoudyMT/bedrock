#!/usr/bin/env node
// Intake #226-C3 (DRIFT-BOARD, v2.6.6 Unit U2): read-only Drift detail snapshot builder,
// Stream Registry descriptor (DRIFT_DETAIL_STREAM_DESCRIPTOR), and standalone CLI.
// Reads <git common>/kit-guard-open.log and <git common>/kit-drift-observations.jsonl via
// live-snapshot.mjs readSafeJsonl (tail-on-oversize, 512 KiB cap, O_NOFOLLOW, nlink === 1)
// and docs/ledger/{findings,asks}.jsonl fail-closed via safe-read.mjs; delegates drift
// closure and semver comparison to ledger.mjs while computing local stage/severity/kind
// breakdown histograms using the same ISO timestamp and row-order rules.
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
import { readSafeJsonl } from './live-snapshot.mjs';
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
export const DRIFT_DETAIL_ROLLBACK_CONFIG = Object.freeze({
	rollbackLatchPath: null,
});

const GUARD_OPEN_LOG = 'kit-guard-open.log';
const MAX_WORKTREES_SCAN = 128;
const NON_ACTIVE_VERDICTS = new Set(['refuted', 'duplicate']);
const LINK_ERROR_CODES = new Set(['SYMLINK_REJECTED', 'HARDLINK_REJECTED']);
const ISO_TS_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:?\d{2})$/;

// Spaced host-path matcher complementing safe-read.mjs HOST_PATH_RE so paths with spaces
// (e.g. Windows drive paths with spaces), POSIX host paths (/home, /Users, /tmp,
// /private/var/folders, /var/folders, /mnt/<x>), and backslash or forward-slash UNC paths
// are redacted whole without corrupting URLs or repo-relative subpaths.
const HOST_PATH_PREFIX_RE = /^(?:[A-Za-z]:[\\/]|\/(?:private\/var\/folders|var\/folders|home|Users|root|tmp|mnt\/[a-z])\/|\\\\[^\\\s]+\\|\/\/[^/\s]+\/)/;
const HOST_PATH_BODY = /(?:[^\r\n\s"',;)|<>]|\)(?=[\\/])|[^\S\r\n]+(?!(?:https?|file):\/\/)[^\r\n\s"',;)|<>])+/.source;
const SPACED_HOST_PATH_RE = new RegExp(
	`(?:${/(?<![A-Za-z0-9_])[A-Za-z]:[\\/]/.source}${HOST_PATH_BODY}|${/(?<=^|[\s"'=(:,-])\/(?:private\/var\/folders|var\/folders|home|Users|root|tmp|mnt\/[a-z])\//.source}${HOST_PATH_BODY}|${/(?<=^|[\s"'=(:,-])\\\\[^\\\r\n\s"',;)|<>]+\\/.source}${HOST_PATH_BODY}|${/(?<=^|[\s"'=(,-])\/\/[^/\r\n\s"',;)|<>]+\//.source}${HOST_PATH_BODY})`,
	'g',
);

const isText = (v) => typeof v === 'string' && v.trim() !== '';
const isObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const isForbiddenTelemetryName = (name) => FORBIDDEN_TELEMETRY_FILES.includes(String(name || '').toLowerCase());
const stripWinExtendedPrefix = (p) => String(p).replace(/^\\\\\?\\UNC\\/, '\\\\').replace(/^\\\\\?\\/, '');
const normPath = (p) => {
	const s = stripWinExtendedPrefix(p);
	return process.platform === 'win32' ? s.toLowerCase() : s;
};

function parseTsMs(ts) {
	if (typeof ts !== 'string' || !ISO_TS_RE.test(ts)) return Number.NaN;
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

function outsideUncLabel(clean) {
	const parts = clean.replace(/^[\\/]+/, '').split(/[\\/]+/).filter(Boolean);
	if (parts.length < 3) return '[outside-repo]/unknown';
	return outsideRepoLabel(parts[parts.length - 1]);
}

function isUncPath(clean) {
	return /^[\\/]{2}/.test(clean);
}

function isWindowsDrivePath(clean) {
	return /^[A-Za-z]:[\\/]/.test(clean);
}

function isDriveRelativePath(clean) {
	return /^[A-Za-z]:(?![\\/])/.test(clean);
}

function isAbsoluteOrHostPath(clean) {
	return path.isAbsolute(clean) || isWindowsDrivePath(clean) || isUncPath(clean);
}

function isForeignHostPath(clean) {
	if (process.platform === 'win32') {
		return (clean.startsWith('/') && !clean.startsWith('//')) || (clean.startsWith('\\') && !clean.startsWith('\\\\'));
	}
	return isWindowsDrivePath(clean) || isDriveRelativePath(clean) || isUncPath(clean);
}

// Pure-text absolute path canonicalizer (zero fs calls).
function toComparableAbsPath(rawAbs) {
	const stripped = stripWinExtendedPrefix(rawAbs);
	if (process.platform === 'win32') {
		const norm = path.win32.normalize(stripped).replace(/\\/g, '/');
		const trimmed = norm.length > 3 ? norm.replace(/\/+$/, '') : norm;
		return { orig: trimmed, cmp: trimmed.toLowerCase() };
	}
	const norm = path.posix.normalize(stripped.replace(/\\/g, '/'));
	const trimmed = norm.length > 1 ? norm.replace(/\/+$/, '') : norm;
	return { orig: trimmed, cmp: trimmed };
}

function resolveCanonicalLocalRoot(targetPath) {
	const resolved = path.resolve(targetPath);
	if (isUncPath(resolved)) return null;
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

// Discovers and canonicalizes known local repo/worktree roots ONCE up front (never per log row).
// Reads <common>/worktrees/*/gitdir via bounded no-symlink reads plus main repo root and root.
function discoverKnownRoots(root, common) {
	const byCmp = new Map();
	const addTrustedRoot = (candidate) => {
		if (typeof candidate !== 'string') return;
		const clean = candidate.trim();
		if (!clean || clean.includes('\0') || isUncPath(clean) || isForeignHostPath(clean) || isDriveRelativePath(clean)) return;
		const abs = path.resolve(clean);
		if (isUncPath(abs)) return;
		const literal = toComparableAbsPath(abs);
		if (!byCmp.has(literal.cmp)) byCmp.set(literal.cmp, literal);
		const canon = resolveCanonicalLocalRoot(abs);
		if (canon && !isUncPath(canon)) {
			const canonEntry = toComparableAbsPath(canon);
			if (!byCmp.has(canonEntry.cmp)) byCmp.set(canonEntry.cmp, canonEntry);
		}
	};

	addTrustedRoot(root);

	if (typeof common === 'string' && common.trim() && !common.includes('\0') && !isUncPath(common.trim())) {
		const absCommon = path.resolve(common.trim());
		if (!isUncPath(absCommon)) {
			if (path.basename(absCommon).toLowerCase() === '.git') {
				addTrustedRoot(path.dirname(absCommon));
			}
			try {
				const realCommon = fs.realpathSync.native(absCommon);
				if (!isUncPath(realCommon) && path.basename(realCommon).toLowerCase() === '.git') {
					addTrustedRoot(path.dirname(realCommon));
				}
			} catch { /* ignore unreadable common dir */ }

			const worktreesDir = path.join(absCommon, 'worktrees');
			if (!hasSymlinkAncestor(worktreesDir, absCommon)) {
				let st = null;
				try { st = fs.lstatSync(worktreesDir); } catch { /* absent worktrees dir */ }
				if (st && !st.isSymbolicLink() && st.isDirectory()) {
					let entries = [];
					try { entries = fs.readdirSync(worktreesDir, { withFileTypes: true }); } catch { /* ignore */ }
					const limit = Math.min(entries.length, MAX_WORKTREES_SCAN);
					for (let i = 0; i < limit; i += 1) {
						const entry = entries[i];
						if (!entry || entry.isSymbolicLink() || !entry.isDirectory()) continue;
						const wtMetaDir = path.join(worktreesDir, entry.name);
						const gitdirFile = path.join(wtMetaDir, 'gitdir');
						let gitdirText;
						try {
							gitdirText = readBoundedText(gitdirFile, { maxBytes: 4096, stopAt: absCommon });
						} catch {
							continue;
						}
						const rawGitdir = gitdirText.split(/\r?\n/, 1)[0].trim();
						if (!rawGitdir || rawGitdir.includes('\0') || isUncPath(rawGitdir) || isForeignHostPath(rawGitdir) || isDriveRelativePath(rawGitdir)) {
							continue;
						}
						const gitdirPath = isAbsoluteOrHostPath(rawGitdir)
							? rawGitdir
							: path.resolve(wtMetaDir, rawGitdir);
						if (isUncPath(gitdirPath) || path.basename(gitdirPath).toLowerCase() !== '.git') continue;
						addTrustedRoot(path.dirname(gitdirPath));
					}
				}
			}
		}
	}

	return [...byCmp.values()].sort((a, b) => b.cmp.length - a.cmp.length);
}

function toRootEntries(realRoot) {
	if (!realRoot) return [];
	if (Array.isArray(realRoot)) {
		const out = [];
		for (const item of realRoot) {
			if (isObject(item) && typeof item.orig === 'string' && typeof item.cmp === 'string') {
				out.push(item);
			} else if (typeof item === 'string' && item.trim() && !isUncPath(item.trim()) && !isForeignHostPath(item.trim())) {
				out.push(toComparableAbsPath(item.trim()));
			}
		}
		return out.sort((a, b) => b.cmp.length - a.cmp.length);
	}
	if (typeof realRoot === 'string' && realRoot.trim() && !isUncPath(realRoot.trim()) && !isForeignHostPath(realRoot.trim())) {
		return [toComparableAbsPath(realRoot.trim())];
	}
	return [];
}

/**
 * Pure-text normalization of a logged observation path against known local repo/worktree roots.
 * Makes ZERO fs calls: rejects UNC paths, foreign host paths, and external/traversal paths
 * purely by text comparison, returning '.', POSIX relative path, '[outside-repo]/<base>', or '(unknown)'.
 */
export function normalizeLoggedPath(rawPath, realRoot = null) {
	if (typeof rawPath !== 'string' || !rawPath.trim()) return '(unknown)';
	const clean = rawPath.replace(/[^\x20-\x7e]/g, '').trim();
	if (!clean) return '(unknown)';
	if (isUncPath(clean)) return outsideUncLabel(clean);
	if (isForeignHostPath(clean) || isDriveRelativePath(clean)) return outsideRepoLabel(clean);

	if (isAbsoluteOrHostPath(clean)) {
		const rootEntries = toRootEntries(realRoot);
		if (rootEntries.length > 0) {
			const target = toComparableAbsPath(clean);
			for (const entry of rootEntries) {
				if (target.cmp === entry.cmp) return '.';
				const prefix = entry.cmp.endsWith('/') ? entry.cmp : `${entry.cmp}/`;
				if (target.cmp.startsWith(prefix)) {
					const rel = target.orig.slice(prefix.length);
					return sanitizeText(rel, 160) || '(unknown)';
				}
			}
		}
		return outsideRepoLabel(clean);
	}

	const posixClean = clean.replace(/\\/g, '/');
	const posixNorm = path.posix.normalize(posixClean);
	if (posixNorm === '..' || posixNorm.startsWith('../')) {
		return outsideRepoLabel(clean);
	}
	if (posixNorm === '.') return '.';
	return sanitizeText(posixNorm, 160) || '(unknown)';
}

function clampCap(maxBytes, fallback = SAFE_READ_MAX_BYTES) {
	if (!Number.isInteger(maxBytes) || maxBytes <= 0) return Math.min(fallback, SAFE_READ_MAX_BYTES);
	return Math.min(maxBytes, SAFE_READ_MAX_BYTES);
}

// Reads a bounded JSONL file in commonDir via live-snapshot.mjs readSafeJsonl (tail-on-oversize,
// canonical 512 KiB cap, O_NOFOLLOW, nlink === 1, symlink-ancestor refusal).
function readCommonJsonl(common, basename, maxBytes = MAX_LOG_BYTES) {
	if (!common || typeof common !== 'string' || !common.trim() || common.includes('\0')) {
		return { rows: [], skippedLines: 0, truncated: false, symlinkBlocked: false, readError: null, bytes: 0 };
	}
	if (isForbiddenTelemetryName(basename)) {
		return { rows: [], skippedLines: 0, truncated: false, symlinkBlocked: false, readError: 'FORBIDDEN_FILE', bytes: 0 };
	}
	const cap = clampCap(maxBytes, MAX_LOG_BYTES);
	const absCommon = path.resolve(common);
	const file = path.join(absCommon, basename);
	const res = readSafeJsonl(file, {
		maxBytes: cap,
		stopAt: absCommon,
		tailOnOversize: true,
		scrub: false,
	});
	return {
		rows: res.rows,
		skippedLines: res.skippedLines,
		truncated: res.truncated,
		symlinkBlocked: res.symlinkBlocked,
		readError: res.readError,
		bytes: res.bytes,
	};
}

function summarizeGuardOpen(rawRes, opts = {}) {
	const maxRecent = Number.isInteger(opts.maxRecent) && opts.maxRecent > 0 ? opts.maxRecent : MAX_RECENT_ITEMS;
	const rows = Array.isArray(rawRes && rawRes.rows) ? rawRes.rows : [];
	const byHook = Object.create(null);
	const normalized = [];
	for (const row of rows) {
		if (!isObject(row)) continue;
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
		skippedLines: Number.isInteger(rawRes && rawRes.skippedLines) ? rawRes.skippedLines : 0,
		truncated: Boolean(rawRes && rawRes.truncated),
		symlinkBlocked: Boolean(rawRes && rawRes.symlinkBlocked),
		readError: rawRes && rawRes.readError ? sanitizeOptionalText(String(rawRes.readError), 48) : null,
		bytes: Number.isInteger(rawRes && rawRes.bytes) && rawRes.bytes >= 0 ? rawRes.bytes : 0,
		byHook: { ...byHook },
		recent,
	};
}

/** Reads <git common>/kit-guard-open.log via readSafeJsonl (tail-on-oversize, 512 KiB cap, link refusal, scrubbing). */
export function readGuardOpenLog(common, opts = {}) {
	const maxBytes = clampCap(opts.maxBytes, MAX_LOG_BYTES);
	const rawRes = readCommonJsonl(common, GUARD_OPEN_LOG, maxBytes);
	return summarizeGuardOpen(rawRes, opts);
}

/**
 * Reads <git common>/kit-drift-observations.jsonl via readSafeJsonl (tail-on-oversize, 512 KiB cap,
 * symlink/hardlink refusal, text-only path normalization against known repo/worktree roots, scrubbing).
 */
export function readDriftObservationsDetail(common, opts = {}) {
	const maxBytes = clampCap(opts.maxBytes, MAX_LOG_BYTES);
	const maxRecent = Number.isInteger(opts.maxRecent) && opts.maxRecent > 0 ? opts.maxRecent : MAX_RECENT_ITEMS;
	const maxPaths = Number.isInteger(opts.maxPaths) && opts.maxPaths > 0 ? opts.maxPaths : MAX_TOP_PATHS;
	const knownRoots = Array.isArray(opts.knownRoots)
		? opts.knownRoots
		: discoverKnownRoots(typeof opts.root === 'string' && opts.root ? opts.root : null, common);
	const { rows, skippedLines, truncated, symlinkBlocked, readError, bytes } = readCommonJsonl(common, DRIFT_OBSERVATIONS_FILE, maxBytes);
	const counts = { staleSha: 0, dupRead: 0, rotate: 0 };
	const byPathMap = Object.create(null);
	const normalized = [];
	for (const row of rows) {
		const relPath = normalizeLoggedPath(row.path, knownRoots);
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
		bytes,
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
		const rootCause = sanitizeOptionalText(row.rootCause, 160);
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
					rootCause: null,
				};
				groupedMeta.set(exactKey, m);
			}
			m.rawRows.push(wrapDriftRow(row, idx, { kind, guardTarget }));
			m.rowCount += 1;
			if (kind) m.kinds.add(kind);
			if (guardTarget) m.guardTargets.add(guardTarget);
			if (rootCause) m.rootCause = rootCause;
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
				rootCause,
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
			rootCause: m.rootCause,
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
 * canonical 512 KiB size cap (fail-closed), symlink/junction/hardlink refusal,
 * newline-terminated line parsing, and ledger.mjs row validation.
 */
export function readLedgerSafe(root, kind, maxBytes = MAX_LEDGER_BYTES) {
	const fail = (readError, extra = {}) => ({
		rows: [],
		ledgerErrors: 1,
		truncated: false,
		symlinkBlocked: false,
		readError,
		...extra,
	});
	const cap = clampCap(maxBytes, MAX_LEDGER_BYTES);
	const name = Object.hasOwn(LEDGER_FILES, kind) ? LEDGER_FILES[kind] : null;
	if (!name) return fail('INVALID_LEDGER');
	if (isForbiddenTelemetryName(name)) return fail('FORBIDDEN_FILE');
	if (typeof root !== 'string' || !root.trim()) return fail('INVALID_ROOT');
	let realRoot;
	try {
		realRoot = fs.realpathSync.native(root);
	} catch {
		return fail('READ_FAULT');
	}
	const ledgerDir = path.join(realRoot, 'docs', 'ledger');
	if (hasSymlinkAncestor(ledgerDir, realRoot)) {
		return fail('SYMLINK_REJECTED', { symlinkBlocked: true });
	}
	const file = path.join(ledgerDir, name);
	if (isForbiddenTelemetryName(path.basename(file))) return fail('FORBIDDEN_FILE');

	let text;
	try {
		text = readBoundedText(file, { maxBytes: cap, stopAt: realRoot });
	} catch (err) {
		if (err instanceof SafeReadError) {
			if (err.code === 'MISSING_FILE') {
				return { rows: [], ledgerErrors: 0, truncated: false, symlinkBlocked: false, readError: null };
			}
			if (err.code === 'FILE_OVERSIZE') {
				return fail('FILE_OVERSIZE', { truncated: true });
			}
			if (LINK_ERROR_CODES.has(err.code)) {
				return fail(err.code, { symlinkBlocked: true });
			}
			return fail(err.code || 'READ_FAULT');
		}
		return fail('READ_FAULT');
	}

	let realFile;
	try {
		realFile = fs.realpathSync.native(file);
	} catch {
		return fail('SYMLINK_REJECTED', { symlinkBlocked: true });
	}
	const rel = path.relative(normPath(realRoot), normPath(realFile));
	if (!rel || rel === '..' || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) {
		return fail('SYMLINK_REJECTED', { symlinkBlocked: true });
	}
	if (isForbiddenTelemetryName(path.basename(realFile))) return fail('FORBIDDEN_FILE');

	// Only parse newline-terminated lines so an in-progress torn trailing write is safely ignored.
	const lastNl = text.lastIndexOf('\n');
	const complete = lastNl >= 0 ? text.slice(0, lastNl) : '';
	const lines = complete ? complete.split('\n').map((l) => l.replace(/\r$/, '')).filter((l) => l !== '') : [];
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
	return { rows, ledgerErrors, truncated: false, symlinkBlocked: false, readError: null };
}

/** Assembles the full read-only driftDetail block for board.mjs /api/snapshot & Stream Registry. */
export function buildDriftDetail(opts = {}) {
	const safeOpts = opts && typeof opts === 'object' ? opts : {};
	const root = typeof safeOpts.root === 'string' && safeOpts.root.trim() ? safeOpts.root : null;
	const common = safeOpts.common !== undefined
		? safeOpts.common
		: (root ? resolveCommonDir(root) : null);
	const knownRoots = discoverKnownRoots(root, common);

	let findings = safeOpts.findings;
	let findingsErrors = safeOpts.findingsErrors;
	let findingsTruncated = Boolean(safeOpts.findingsTruncated);
	let findingsSymlinkBlocked = Boolean(safeOpts.findingsSymlinkBlocked);
	let findingsReadError = safeOpts.findingsReadError ?? null;
	if (findings === undefined) {
		if (root) {
			const loaded = readLedgerSafe(root, 'findings');
			findings = loaded.rows;
			if (findingsErrors === undefined) findingsErrors = loaded.ledgerErrors;
			findingsTruncated = loaded.truncated;
			findingsSymlinkBlocked = loaded.symlinkBlocked;
			findingsReadError = loaded.readError;
		} else {
			findings = [];
		}
	}

	let asks = safeOpts.asks;
	let asksErrors = safeOpts.asksErrors;
	let asksTruncated = Boolean(safeOpts.asksTruncated);
	let asksSymlinkBlocked = Boolean(safeOpts.asksSymlinkBlocked);
	let asksReadError = safeOpts.asksReadError ?? null;
	if (asks === undefined) {
		if (root) {
			const loaded = readLedgerSafe(root, 'asks');
			asks = loaded.rows;
			if (asksErrors === undefined) asksErrors = loaded.ledgerErrors;
			asksTruncated = loaded.truncated;
			asksSymlinkBlocked = loaded.symlinkBlocked;
			asksReadError = loaded.readError;
		} else {
			asks = [];
		}
	}

	let guardOpen;
	if (isObject(safeOpts.guardOpen)) {
		if (Array.isArray(safeOpts.guardOpen.recent) && isObject(safeOpts.guardOpen.byHook)) {
			guardOpen = safeOpts.guardOpen;
		} else {
			guardOpen = summarizeGuardOpen(safeOpts.guardOpen);
		}
	} else {
		guardOpen = readGuardOpenLog(common);
	}

	const fErr = Number.isInteger(findingsErrors) && findingsErrors >= 0 ? findingsErrors : 0;
	const aErr = Number.isInteger(asksErrors) && asksErrors >= 0 ? asksErrors : 0;
	return {
		schemaVersion: DRIFT_DETAIL_SCHEMA_VERSION,
		guardOpen,
		driftObservations: readDriftObservationsDetail(common, { root, knownRoots }),
		findings: {
			...groupFindingsRecurrence(findings),
			ledgerErrors: fErr,
			truncated: findingsTruncated,
			symlinkBlocked: findingsSymlinkBlocked,
			readError: findingsReadError,
		},
		asks: {
			...groupAsksRecurrence(asks),
			ledgerErrors: aErr,
			truncated: asksTruncated,
			symlinkBlocked: asksSymlinkBlocked,
			readError: asksReadError,
		},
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
	rollbackLatchPath: null,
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
	const out = buildDriftDetail({ root, common });
	process.stdout.write(`${JSON.stringify(out)}\n`);
	return 0;
}

if (runDirectly(import.meta.url)) {
	process.exitCode = main();
}
