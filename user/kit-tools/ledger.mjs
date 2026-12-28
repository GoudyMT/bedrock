#!/usr/bin/env node
// Build 6 U4: the committed build ledgers, docs/ledger/{runs,findings,list-moves,asks}.jsonl. A row is one line of ASCII
// JSON of at most 512 bytes with an evRef, no host path and no secret. rollupLedger moves old rows into a .gz archive.
//   node user/kit-tools/ledger.mjs check [--dir <folder>]    every ledger reads clean (default docs/ledger)
// This module is installed with user/ only, so it imports nothing from the project folder.
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';

export const LEDGER_FILES = Object.freeze({ runs: 'runs.jsonl', findings: 'findings.jsonl', 'list-moves': 'list-moves.jsonl', asks: 'asks.jsonl' });
// Where a row's facts came from: an event row, a script's own measure, or a person's ruling.
export const PROVENANCES = Object.freeze(['event', 'script', 'owner']);
export const ROW_MAX_BYTES = 512;
// Intake #226-C2 (DRIFT-SCHEMA): repo-local closed-loop drift tracking fields (never private hub-state.json).
export const DRIFT_CLOSED_LOOP_FIELDS = Object.freeze(['guardTarget', 'category', 'fixToPrevent', 'trackedIn', 'verifiedInBuild']);
// Canonical computed drift statuses shared by ledger.mjs and board.mjs.
// Static 'status' is refused on committed rows; 'exploring' is out of scope until a live tracker keyed by rootId exists.
export const DRIFT_STATUSES = Object.freeze(['open', 'tracked', 'verified', 'regressed']);
export const TRACKED_IN_MAX_CHARS = 80;

const SEVERITIES = ['critical', 'high', 'medium', 'low'];
const STAGES = ['plan', 'test-review', 'build', 'check', 'review', 'sweep', 'ci', 'gate', 'release', 'step6', 'closeout'];
const VERDICTS = ['confirmed', 'plausible', 'refuted', 'duplicate', 'deferred', 'accepted', 'fixed'];
// The runs fields that hold a number, or null when nothing measured it.
const RUN_NUMBERS = ['cleanChecksTotal', 'streak', 'repN', 'repUsd', 'repPct', 'hookP50', 'hookP95', 'contractFaults', 'kneeMaxPct', 'airbags', 'handoffs', 'singleFamilyRoots', 'redRejectedFp', 'add', 'del', 'codeAdd', 'testAdd', 'apiUsd', 'subEqUsd', 'tokTurn', 'callTurn', 'shChars', 'subHitPct', 'subCwTok', 'exp', 'l4', 'elapsedMs', 'firstPassPct'];
// The fields each kind must hold as non-empty text.
const REQUIRED = {
	runs: ['ver', 'build', 'ts', 'evRef'],
	findings: ['id', 'build', 'ts', 'evRef', 'stage', 'severity', 'verdict', 'rootId'],
	'list-moves': ['row', 'field', 'origin', 'source', 'time', 'evRef'],
	asks: ['id', 'build', 'ts', 'evRef', 'kind', 'askSha256', 'rootCause'],
};
const ISO = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:?\d{2})$/;
const PRINTABLE = /^[\x20-\x7e]*$/;
const HOST_PATH = /(^|[^A-Za-z])[A-Za-z]:[\\/]|(^|[\s"'=(:,])\/(home|Users|root|tmp|var\/folders|mnt\/[a-z])\/|^\\\\[^\\]/;
export const PRIVATE_TRACKER_RE = /(?:^|[\s\\/._"'=(:,-])hub-state\.json\b|(?:^|[\s\\/"'=(:,])\.t3(?:[\\/]|$)|(?:^|[\s\\/"'=(:,])\.claude[\\/]kit-guard(?:[\\/]|$)|\bMethod-Kit\b/i;
export const PATH_TRAVERSAL_RE = /(?:^|[\s\\/"'=(:,])\.\.(?:[\\/]|$)/;
const CATEGORY_SLUG_RE = /^[a-z][a-z0-9._-]{1,47}$/;
// Canonical trackedIn refs (<=80 chars): intake#<n>, pr#<n>/PR#<n>, issue#<n>, v<X.Y.Z>, ADR-<n>, or repo-relative path.
const TRACKED_IN_RE = /^(?:(?:PR|pr|issue|intake)#\d+(?:-[A-Za-z0-9]+)*|v\d+\.\d+\.\d+(?:-[A-Za-z0-9.]+)?|ADR-\d+[A-Za-z0-9._-]*|[A-Za-z0-9._-]+(?:\/[A-Za-z0-9._-]+)+(?:#[A-Za-z0-9._:-]+)?)$/;
const SEMVER_RE = /^v?(\d+)\.(\d+)\.(\d+)(?:-([A-Za-z0-9.]+))?$/;
const NON_ACTIVE_VERDICTS = new Set(['refuted', 'duplicate']);

export function normBuildRef(v) {
	return String(v || '').trim().toLowerCase().replace(/^v(?=\d)/, '');
}

export function parseSemver(build) {
	const m = SEMVER_RE.exec(String(build || '').trim());
	if (!m) return null;
	return {
		major: Number(m[1]),
		minor: Number(m[2]),
		patch: Number(m[3]),
		pre: m[4] ? m[4].split('.').map((p) => (/^\d+$/.test(p) ? Number(p) : p)) : null,
	};
}

export function compareSemver(a, b) {
	if (a.major !== b.major) return a.major > b.major ? 1 : -1;
	if (a.minor !== b.minor) return a.minor > b.minor ? 1 : -1;
	if (a.patch !== b.patch) return a.patch > b.patch ? 1 : -1;
	if (a.pre === null && b.pre === null) return 0;
	if (a.pre === null) return 1;
	if (b.pre === null) return -1;
	const len = Math.max(a.pre.length, b.pre.length);
	for (let i = 0; i < len; i++) {
		if (i >= a.pre.length) return -1;
		if (i >= b.pre.length) return 1;
		const ai = a.pre[i];
		const bi = b.pre[i];
		if (ai === bi) continue;
		if (typeof ai === 'number' && typeof bi === 'number') return ai > bi ? 1 : -1;
		if (typeof ai === 'number') return -1;
		if (typeof bi === 'number') return 1;
		return ai > bi ? 1 : -1;
	}
	return 0;
}

export function compareBuildRefs(a, b) {
	const sa = parseSemver(a);
	const sb = parseSemver(b);
	if (!sa || !sb) return null;
	return compareSemver(sa, sb);
}

/**
 * Canonical grouping key for drift closure across ledger.mjs and board.mjs.
 * Groups strictly by rootId ('root:<id>') with no guardTarget or kind fallback; returns null when rootId is absent.
 */
export function driftGroupKey(row) {
	return row && typeof row === 'object' && isText(row.rootId) ? `root:${row.rootId.trim()}` : null;
}

export function isVerifyDriftRow(row) {
	return Boolean(
		row &&
		typeof row === 'object' &&
		row.verdict === 'fixed' &&
		isText(row.verifiedInBuild) &&
		parseSemver(row.verifiedInBuild) !== null &&
		(!isText(row.build) || normBuildRef(row.verifiedInBuild) === normBuildRef(row.build))
	);
}
// The secret shapes a ledger value is refused for. A short list: the commit and push scans hold the full one.
const SECRET = [
	/sk-(ant-|proj-|svcacct-)?[A-Za-z0-9_-]{20,}/,
	/\bgh[pousr]_[A-Za-z0-9]{30,}/,
	/\bgithub_pat_[A-Za-z0-9_]{50,}/,
	/\b[rs]k_(live|test)_[A-Za-z0-9]{16,}/,
	/\bxox[abposr]-[A-Za-z0-9-]{20,}/,
	/\bAIza[A-Za-z0-9_-]{35}/,
	/\bAKIA[0-9A-Z]{16}\b/,
	/\bnpm_[A-Za-z0-9]{36}\b/,
	/-----BEGIN [A-Z ]*PRIVATE KEY/,
	/\beyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\./,
];

const isText = (v) => typeof v === 'string' && v.trim() !== '';
const isTime = (v) => typeof v === 'string' && ISO.test(v) && Number.isFinite(Date.parse(v));
const sha256 = (text) => crypto.createHash('sha256').update(text).digest('hex');

/**
 * Checks one row against its ledger's format.
 *
 * Args:
 *     kind: the ledger's file name without .jsonl
 *     row: the row object
 *
 * Returns:
 *     { ok, errors }; the errors name fields, never their values
 */
export function validateLedgerRow(kind, row) {
	if (!Object.hasOwn(LEDGER_FILES, kind)) return { ok: false, errors: [`${kind} is no ledger`] };
	if (!row || typeof row !== 'object' || Array.isArray(row)) return { ok: false, errors: ['the row is not an object'] };
	const errors = [];
	const need = (cond, what) => { if (!cond) errors.push(what); };
	for (const [key, value] of Object.entries(row)) {
		need(PRINTABLE.test(key), 'a field name is not printable ASCII');
		// Rows are flat: an inline list or object (a rep[] array) is refused.
		need(value === null || ['string', 'number', 'boolean'].includes(typeof value), `${key} is not a single value`);
		if (typeof value === 'number') need(Number.isFinite(value), `${key} is not a finite number`);
		if (typeof value !== 'string') continue;
		need(PRINTABLE.test(value), `${key} is not printable ASCII`);
		need(!HOST_PATH.test(value), `${key} holds a host path`);
		need(!SECRET.some((re) => re.test(value)), `${key} holds a secret shape`);
	}
	for (const key of REQUIRED[kind]) need(isText(row[key]), `${key} is missing`);
	const time = kind === 'list-moves' ? 'time' : 'ts';
	need(isTime(row[time]), `${time} is not an ISO-8601 time`);
	if (kind === 'runs') {
		need(typeof row.cleanRun === 'boolean', 'cleanRun is not true or false');
		for (const key of RUN_NUMBERS) need(row[key] === undefined || row[key] === null || typeof row[key] === 'number', `${key} is not a number`);
		if (typeof row.elapsedMs === 'number') need(row.elapsedMs >= 0, 'elapsedMs is negative');
		if (typeof row.firstPassPct === 'number') need(row.firstPassPct >= 0 && row.firstPassPct <= 100, 'firstPassPct is outside 0..100');
		if (typeof row.apiUsd === 'number') need(row.apiUsd >= 0, 'apiUsd is negative');
		if (typeof row.subEqUsd === 'number') need(row.subEqUsd >= 0, 'subEqUsd is negative');
	} else if (kind === 'findings') {
		need(STAGES.includes(row.stage), 'stage is not a known stage');
		need(SEVERITIES.includes(row.severity), `severity is not ${SEVERITIES.join(', ')}`);
		need(VERDICTS.includes(row.verdict), 'verdict is not a known verdict');
		need(Number.isInteger(row.count) && row.count >= 1, 'count is not 1 or more');
	} else if (kind === 'asks') {
		need(typeof row.askSha256 === 'string' && /^[0-9a-f]{64}$/i.test(row.askSha256), 'askSha256 is not 64 hex characters');
		const cause = typeof row.rootCause === 'string' ? row.rootCause : '';
		need(cause.trim().length >= 20, 'rootCause is under 20 characters');
		// An echo of the ask is no cause.
		need(![cause, cause.trim()].some((t) => sha256(t) === String(row.askSha256).toLowerCase()), 'rootCause repeats the ask');
		if (['correction', 'ruling'].includes(row.kind)) need(isText(row.guardTarget), `a ${row.kind} row names no guardTarget`);
	}
	if (kind === 'findings' || kind === 'asks') {
		if (row.guardTarget !== undefined) {
			need(isText(row.guardTarget) && row.guardTarget.length <= 120, 'guardTarget is not a 1..120 char string');
			if (typeof row.guardTarget === 'string') {
				need(!PRIVATE_TRACKER_RE.test(row.guardTarget), 'guardTarget references private hub-state.json or local harness state');
				need(!PATH_TRAVERSAL_RE.test(row.guardTarget), 'guardTarget traverses parent directories');
			}
		}
		if (row.category !== undefined) {
			need(typeof row.category === 'string' && CATEGORY_SLUG_RE.test(row.category), 'category is not a valid lowercase slug');
		}
		if (row.fixToPrevent !== undefined) {
			need(isText(row.fixToPrevent) && row.fixToPrevent.length <= 160, 'fixToPrevent is not a 1..160 char string');
			if (typeof row.fixToPrevent === 'string') {
				need(!PRIVATE_TRACKER_RE.test(row.fixToPrevent), 'fixToPrevent references private hub-state.json or local harness state');
				need(!PATH_TRAVERSAL_RE.test(row.fixToPrevent), 'fixToPrevent traverses parent directories');
			}
		}
		if (row.trackedIn !== undefined) {
			need(isText(row.trackedIn) && row.trackedIn.length <= TRACKED_IN_MAX_CHARS, `trackedIn is not a 1..${TRACKED_IN_MAX_CHARS} char string`);
			if (typeof row.trackedIn === 'string') {
				need(!PRIVATE_TRACKER_RE.test(row.trackedIn), 'trackedIn references private hub-state.json or local harness state');
				need(!PATH_TRAVERSAL_RE.test(row.trackedIn), 'trackedIn traverses parent directories');
				need(TRACKED_IN_RE.test(row.trackedIn), 'trackedIn is not a valid repo-local or public tracker ref');
			}
		}
		if (row.verifiedInBuild !== undefined) {
			need(row.verdict === 'fixed', 'verifiedInBuild is only allowed when verdict is fixed');
			need(typeof row.verifiedInBuild === 'string' && SEMVER_RE.test(row.verifiedInBuild), 'verifiedInBuild must be a valid semver ref');
			if (typeof row.verifiedInBuild === 'string' && typeof row.build === 'string') {
				need(normBuildRef(row.verifiedInBuild) === normBuildRef(row.build), 'verifiedInBuild must equal build on fixed verification rows');
			}
			need(isText(row.trackedIn) || isText(row.fixToPrevent), 'verifiedInBuild requires fixToPrevent or trackedIn');
		}
		if (row.status !== undefined) {
			errors.push('status cannot be stored on committed ledger rows; compute it via evaluateDriftClosure');
		}
	}
	need(Buffer.byteLength(JSON.stringify(row)) <= ROW_MAX_BYTES, `the row is over ${ROW_MAX_BYTES} bytes`);
	return { ok: errors.length === 0, errors };
}

// The non-empty lines of a ledger text, a CR before the line break taken off.
const linesOf = (text) => text.split('\n').map((l) => l.replace(/\r$/, '')).filter((l) => l !== '');

// One line as its row and its faults.
function readLine(kind, line, no) {
	let row;
	try { row = JSON.parse(line); } catch { return { row: null, errors: [`line ${no} is corrupt JSON`] }; }
	const errors = validateLedgerRow(kind, row).errors;
	if (Buffer.byteLength(line) > ROW_MAX_BYTES) errors.push(`the line is over ${ROW_MAX_BYTES} bytes`);
	return { row, errors: errors.map((e) => `line ${no}: ${e}`) };
}

function parseLedgerText(text, kind) {
	if (!Object.hasOwn(LEDGER_FILES, kind)) return { ok: false, lines: [], rows: [], errors: [`unknown ledger kind: ${kind}`] };
	const lines = linesOf(text);
	const rows = [];
	const errors = [];
	lines.forEach((line, i) => {
		const r = readLine(kind, line, i + 1);
		if (r.errors.length) errors.push(...r.errors);
		else rows.push(r.row);
	});
	return { ok: errors.length === 0, lines, rows, errors };
}

/**
 * Reads a ledger file.
 *
 * Args:
 *     file: the ledger's path
 *     kind: the ledger's file name without .jsonl
 *
 * Returns:
 *     { ok, rows, errors }; rows holds the clean rows only
 */
export function readLedger(file, kind) {
	let text;
	try { text = fs.readFileSync(file, 'utf8'); } catch (e) { return { ok: false, rows: [], errors: [`cannot read the ledger: ${e.code || e.message}`] }; }
	const { ok, rows, errors } = parseLedgerText(text, kind);
	return { ok, rows, errors };
}

/** Appends one row; a row that fails its format throws and nothing is written. */
export function appendLedgerRow(file, kind, row) {
	const verdict = validateLedgerRow(kind, row);
	if (!verdict.ok) throw new Error(`ledger row refused: ${verdict.errors.join('; ')}`);
	let before = '';
	try { before = fs.readFileSync(file, 'utf8'); } catch (e) { if (e.code !== 'ENOENT') throw e; }
	fs.appendFileSync(file, `${before && !before.endsWith('\n') ? '\n' : ''}${JSON.stringify(row)}\n`);
}

const bytesAt = (file) => {
	try { return fs.readFileSync(file); } catch (e) { if (e.code === 'ENOENT') return null; throw e; }
};

// Puts a file back to the bytes it had, or removes one that was not there.
function putBack(file, bytes) {
	if (bytes === null) fs.rmSync(file, { force: true });
	else fs.writeFileSync(file, bytes);
}

/**
 * Moves the old rows of a ledger into <archiveDir>/<kind>.jsonl.gz. The newest keepRecent rows (file order) and the rows
 * of an open evRef stay. The archive's hash is kept beside the ledger, so a lost or changed archive stops the rollup.
 *
 * Args:
 *     file: the ledger's path
 *     kind: the ledger's file name without .jsonl
 *     archiveDir: the folder of the .gz archive
 *     keepRecent: how many of the newest rows stay
 *     openEvRefs: evRefs whose rows stay
 *
 * Returns:
 *     { ok: true, archived, kept }; any fault throws and leaves the ledger and the archive as they were
 */
export function rollupLedger({ file, kind, archiveDir, keepRecent = 10, openEvRefs = [] }) {
	if (!Number.isInteger(keepRecent) || keepRecent < 0) throw new Error('keepRecent must be a non-negative integer');
	let raw;
	try { raw = fs.readFileSync(file, 'utf8'); } catch (e) { throw new Error(`rollup refused, cannot read the ledger: ${e.code || e.message}`); }
	const parsed = parseLedgerText(raw, kind);
	if (!parsed.ok) throw new Error(`rollup refused, the ledger is not clean: ${parsed.errors.join('; ')}`);
	const { lines, rows } = parsed;
	const name = `${LEDGER_FILES[kind]}.gz`;
	const gz = path.join(archiveDir, name);
	const state = `${file}.archive.json`;
	const prevGz = bytesAt(gz);
	const prevState = bytesAt(state);
	if (prevState !== null && prevGz === null) throw new Error(`rollup refused: the prior archive ${name} is missing`);
	if (prevGz !== null && prevState === null) throw new Error(`rollup refused: the archive ${name} has no hash state`);
	let old = Buffer.alloc(0);
	if (prevGz !== null) {
		try { old = zlib.gunzipSync(prevGz); } catch (e) { throw new Error(`rollup refused: the archive ${name} is corrupt: ${e.message}`); }
		let expectedHash = '';
		try {
			const meta = JSON.parse(prevState.toString('utf8'));
			expectedHash = meta && typeof meta.sha256 === 'string' ? meta.sha256 : '';
		} catch { /* handled below */ }
		if (!/^[0-9a-f]{64}$/i.test(expectedHash)) throw new Error(`rollup refused: the archive state for ${name} is corrupt`);
		if (expectedHash.toLowerCase() !== sha256(prevGz)) throw new Error(`rollup refused: the archive ${name} is not the one the last rollup wrote`);
	}
	const open = new Set(openEvRefs);
	const stays = lines.map((_, i) => i >= lines.length - keepRecent || open.has(rows[i].evRef));
	const moved = lines.filter((_, i) => !stays[i]);
	const kept = lines.filter((_, i) => stays[i]);
	if (moved.length === 0) return { ok: true, archived: 0, kept: kept.length };
	const sep = old.length && old[old.length - 1] !== 10 ? Buffer.from('\n') : Buffer.alloc(0);
	const packed = zlib.gzipSync(Buffer.concat([old, sep, Buffer.from(moved.map((l) => `${l}\n`).join(''))]));
	// The gzip header's system byte differs by platform; 255 (unknown) gives the same bytes everywhere.
	packed[9] = 255;
	const gzTmp = `${gz}.tmp`;
	const stateTmp = `${state}.tmp`;
	const tmp = `${file}.tmp`;
	fs.mkdirSync(archiveDir, { recursive: true });
	try {
		fs.writeFileSync(gzTmp, packed);
		fs.writeFileSync(stateTmp, `${JSON.stringify({ sha256: sha256(packed) })}\n`);
		fs.writeFileSync(tmp, kept.map((l) => `${l}\n`).join(''));
		fs.renameSync(gzTmp, gz);
		fs.renameSync(tmp, file);
		fs.renameSync(stateTmp, state);
	} catch (e) {
		for (const [f, b] of [[gz, prevGz], [state, prevState]]) {
			try { putBack(f, b); } catch { /* best-effort rollback */ }
		}
		for (const t of [gzTmp, stateTmp, tmp]) {
			try { fs.rmSync(t, { force: true }); } catch { /* ignore */ }
		}
		throw e;
	}
	return { ok: true, archived: moved.length, kept: kept.length };
}

function parseDriftTsMs(ts) {
	return isTime(ts) ? Date.parse(ts) : Number.NaN;
}

function compareDriftRows(a, b) {
	const cmp = compareBuildRefs(a.buildRef, b.buildRef);
	if (cmp !== null && cmp !== 0) return cmp;
	if (Number.isFinite(a.tsMs) && Number.isFinite(b.tsMs) && a.tsMs !== b.tsMs) return a.tsMs > b.tsMs ? 1 : -1;
	if (Number.isFinite(a.tsMs) !== Number.isFinite(b.tsMs)) return Number.isFinite(a.tsMs) ? 1 : -1;
	return a.idx - b.idx;
}

function compareDriftBuildEntries(a, b) {
	const cmp = compareBuildRefs(a.label, b.label);
	if (cmp !== null && cmp !== 0) return cmp;
	if (Number.isFinite(a.firstTsMs) && Number.isFinite(b.firstTsMs) && a.firstTsMs !== b.firstTsMs) return a.firstTsMs > b.firstTsMs ? 1 : -1;
	if (Number.isFinite(a.firstTsMs) !== Number.isFinite(b.firstTsMs)) return Number.isFinite(a.firstTsMs) ? 1 : -1;
	if (a.firstIdx !== b.firstIdx) return a.firstIdx - b.firstIdx;
	return a.normKey.localeCompare(b.normKey);
}

function isDriftRowAtOrBefore(r, v) {
	const cmp = compareBuildRefs(r.buildRef, v.buildRef);
	if (cmp !== null) return cmp <= 0;
	if (Number.isFinite(r.tsMs) && Number.isFinite(v.tsMs) && r.tsMs !== v.tsMs) return r.tsMs <= v.tsMs;
	return r.idx < v.idx;
}

function isDriftRowStrictlyAfter(r, v) {
	const cmp = compareBuildRefs(r.buildRef, v.buildRef);
	if (cmp !== null) return cmp > 0;
	if (Number.isFinite(r.tsMs) && Number.isFinite(v.tsMs) && r.tsMs !== v.tsMs) return r.tsMs > v.tsMs;
	return r.idx > v.idx;
}

/**
 * Deterministic O(N log N) closed-loop drift evaluator over findings/asks rows.
 * Groups strictly by driftGroupKey(row) ('root:<id>'); rows without rootId are skipped.
 * Append-only verification rows (isVerifyDriftRow) close prior occurrences without inflating counts,
 * while standalone/found-and-fixed verify rows in a strictly newer build count as occurrences.
 * Plain verdict==='fixed' rows without verifiedInBuild are active occurrences and mark 'regressed'
 * when their build is strictly newer than verifiedInBuild (semver first, Date.parse(ts) fallback).
 * Builds are deduplicated by normBuildRef(build).
 *
 * Args:
 *     rows: array of validated findings/asks rows
 *
 * Returns:
 *     Array of grouped drift records sorted by occurrences desc, then key asc
 */
export function evaluateDriftClosure(rows) {
	if (!Array.isArray(rows)) return [];
	const groups = new Map();
	rows.forEach((row, idx) => {
		const key = driftGroupKey(row);
		if (!key) return;
		if (NON_ACTIVE_VERDICTS.has(row.verdict)) return;
		let g = groups.get(key);
		if (!g) {
			g = { key, rootId: row.rootId.trim(), rows: [] };
			groups.set(key, g);
		}
		const isVerify = isVerifyDriftRow(row);
		const buildRef = isVerify
			? (isText(row.build) ? row.build.trim() : row.verifiedInBuild.trim())
			: (isText(row.build) ? row.build.trim() : '');
		const tsMs = parseDriftTsMs(row.ts);
		const count = Number.isInteger(row.count) && row.count >= 1 ? row.count : 1;
		g.rows.push({ row, idx, tsMs, isVerify, buildRef, count });
	});

	const out = [];
	for (const g of groups.values()) {
		const activeRows = g.rows.filter((r) => !r.isVerify);
		const verifyRows = g.rows.filter((r) => r.isVerify).sort(compareDriftRows);
		const latestVerify = verifyRows.length ? verifyRows[verifyRows.length - 1] : null;
		const verifiedInBuild = latestVerify ? latestVerify.row.verifiedInBuild.trim() : null;

		const countedVerifyRows = [];
		let prevVerify = null;
		for (const v of verifyRows) {
			if (prevVerify === null) {
				const closesPrior = activeRows.some((r) => isDriftRowAtOrBefore(r, v));
				if (!closesPrior) countedVerifyRows.push(v);
				prevVerify = v;
			} else {
				const cmp = compareBuildRefs(v.buildRef, prevVerify.buildRef);
				if (cmp !== null && cmp > 0) {
					const closesRecurrence = activeRows.some((r) => isDriftRowStrictlyAfter(r, prevVerify) && isDriftRowAtOrBefore(r, v));
					if (!closesRecurrence) countedVerifyRows.push(v);
					prevVerify = v;
				}
			}
		}

		const countedRows = [...activeRows, ...countedVerifyRows];
		let occurrences = 0;
		const buildMap = new Map();
		for (const r of countedRows) {
			occurrences += r.count;
			if (r.buildRef) {
				const nk = normBuildRef(r.buildRef);
				const prev = buildMap.get(nk);
				if (!prev) {
					buildMap.set(nk, { normKey: nk, label: r.buildRef, firstTsMs: r.tsMs, firstIdx: r.idx });
				} else {
					if (Number.isFinite(r.tsMs) && (!Number.isFinite(prev.firstTsMs) || r.tsMs < prev.firstTsMs)) {
						prev.firstTsMs = r.tsMs;
					}
					if (r.idx < prev.firstIdx) prev.firstIdx = r.idx;
				}
			}
		}
		const seenInBuilds = [...buildMap.values()].sort(compareDriftBuildEntries).map((b) => b.label);

		const orderedAll = [...g.rows].sort(compareDriftRows);
		let category = null;
		let guardTarget = null;
		let fixToPrevent = null;
		let trackedIn = null;
		let lastTs = null;
		let lastTsMs = -Infinity;
		for (const r of orderedAll) {
			if (isText(r.row.category)) category = r.row.category.trim();
			if (isText(r.row.guardTarget)) guardTarget = r.row.guardTarget.trim();
			if (isText(r.row.fixToPrevent)) fixToPrevent = r.row.fixToPrevent.trim();
			if (isText(r.row.trackedIn)) trackedIn = r.row.trackedIn.trim();
			if (isText(r.row.ts)) {
				if (Number.isFinite(r.tsMs)) {
					if (r.tsMs >= lastTsMs) { lastTsMs = r.tsMs; lastTs = r.row.ts; }
				} else if (lastTs === null) {
					lastTs = r.row.ts;
				}
			}
		}

		let status = 'open';
		if (latestVerify !== null) {
			const regressed = g.rows.some(({ isVerify, ...r }) => {
				if (isVerify) return false;
				return isDriftRowStrictlyAfter(r, latestVerify);
			});
			status = regressed ? 'regressed' : 'verified';
		} else if (trackedIn !== null) {
			status = 'tracked';
		}

		out.push({
			key: g.key,
			rootId: g.rootId,
			category,
			guardTarget,
			fixToPrevent,
			trackedIn,
			verifiedInBuild,
			occurrences,
			seenInBuilds,
			firstSeenBuild: seenInBuilds.length ? seenInBuilds[0] : null,
			lastSeenBuild: seenInBuilds.length ? seenInBuilds[seenInBuilds.length - 1] : null,
			lastTs,
			status,
			liveExploring: false,
			liveOwner: null,
		});
	}
	return out.sort((a, b) => (b.occurrences - a.occurrences) || a.key.localeCompare(b.key));
}

function main(argv) {
	if (argv[0] !== 'check' || !(argv.length === 1 || (argv.length === 3 && argv[1] === '--dir'))) {
		process.stderr.write('usage: node user/kit-tools/ledger.mjs check [--dir <folder>]\n');
		return 2;
	}
	const dir = path.resolve(argv[2] ?? path.join('docs', 'ledger'));
	let maxBytes = 65536;
	try {
		const cfg = JSON.parse(fs.readFileSync(path.join(path.resolve(dir, '..', '..'), 'kit.config.json'), 'utf8'));
		if (Number.isInteger(cfg?.caps?.ledgerMaxBytes) && cfg.caps.ledgerMaxBytes > 0) maxBytes = cfg.caps.ledgerMaxBytes;
	} catch { /* default 65536 */ }
	let code = 0;
	for (const [kind, name] of Object.entries(LEDGER_FILES)) {
		const file = path.join(dir, name);
		const r = readLedger(file, kind);
		for (const e of r.errors) process.stderr.write(`ledger: ${name}: ${e}\n`);
		if (!r.ok) code = 1;
		try {
			const sz = fs.statSync(file).size;
			if (sz > maxBytes) {
				process.stderr.write(`ledger: ${name}: ${sz} bytes is over caps.ledgerMaxBytes (${maxBytes})\n`);
				code = 1;
			}
		} catch { /* unreadable file already reported by readLedger */ }
	}
	if (code === 0) process.stdout.write('ledger: the four ledgers read clean\n');
	return code;
}

const ranDirectly = () => {
	try { return fs.realpathSync.native(process.argv[1]) === fs.realpathSync.native(fileURLToPath(import.meta.url)); } catch { return false; }
};
if (ranDirectly()) process.exitCode = main(process.argv.slice(2));
