#!/usr/bin/env node
// Build 6 U4 + Intake #229-C1: the one runs.jsonl row a build closes with, summed from <git common>/kit-events.jsonl
// and the plan drift, plus deterministic KPI equations (Accuracy, Time, Cost, Drift) and idempotent closeout writer.
//   node user/kit-tools/build-totals.mjs --events <kit-events.jsonl> [--evref <id>] [--build <b>] [--ver <v>] [--since <iso>] [--build-key <k>] [--write --root <dir>] [--base <ref>] [--json]
// A refused or corrupt source throws; the CLI names it on stderr and exits 1 (usage/bad args exit 2).
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import safeSpawn from './safe-spawn.cjs';
import { withEventsLock } from './event-log.mjs';
import { LEDGER_FILES, ROW_MAX_BYTES, appendLedgerRow, readLedger, validateLedgerRow } from './ledger.mjs';
import { measurePlanDrift } from './plan-drift.mjs';

const SOURCE = 'kit-events.jsonl';
// The shadow telemetry files are refused by name: their numbers are not build facts.
const SHADOW_FILES = ['triage-spans.jsonl', 'b5b-shadow.jsonl'];
// The event kinds that show a build step ran.
const STEP_KINDS = ['spawn', 'handback', 'unit-close', 'round', 'static', 'verify', 'gate', 'phase-handoff'];
// The two conditions of cleanRun: a step ran, and the plan did not widen.
const CLEAN_CHECKS = 2;
const DEFAULT_LEDGER_MAX_BYTES = 65536;
export const DEFAULT_COST_CAP_USD = 35;
const ISO = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:?\d{2})$/;
const STAGE_BAD_RE = /(?:^|[:\s-])(fail|hold|error|abort|rework)(?:$|[:\s-])/i;
const STAGE_HARD_ERR_RE = /(?:^|[:\s-])(error|abort|rework)(?:$|[:\s-])/i;
const TERMINAL_STAGES = new Set(['sweep', 'sweep-outcome', 'closeout', 'S6', 'gate', 'verify']);

function usageError(message) {
	const err = new Error(message);
	err.exitCode = 2;
	return err;
}

// Lowest-priority non-KPI telemetry keys trimmed only if a populated row still exceeds ROW_MAX_BYTES after null-stripping.
// Required fields and every key in KPI_EQUATIONS.*.fields (firstPassPct, repPct, cleanRun, streak, contractFaults,
// elapsedMs, apiUsd, subEqUsd, exp) plus airbags are never dropped.
const TRIM_ORDER = Object.freeze([
	'shChars', 'subCwTok', 'callTurn', 'tokTurn', 'redRejectedFp',
	'singleFamilyRoots', 'cleanChecksTotal', 'codeAdd', 'testAdd',
	'hookP50', 'hookP95', 'kneeMaxPct', 'subHitPct', 'handoffs', 'add', 'del', 'auth', 'stage',
]);

/** Deterministic Pure-Node ($0 LLM) KPI equations surfaced on Scorecard (v2.7.0). */
export const KPI_EQUATIONS = Object.freeze({
	accuracy: Object.freeze({
		id: 'accuracy',
		label: 'Accuracy',
		unit: '%',
		goodDirection: 'higher',
		fields: Object.freeze(['firstPassPct', 'repPct', 'cleanRun', 'streak', 'contractFaults']),
		formula: 'firstPassPct != null ? firstPassPct : (repPct != null ? clamp(100 - repPct, 0, 100) : null)',
	}),
	time: Object.freeze({
		id: 'time',
		label: 'Time',
		unit: 'ms',
		goodDirection: 'lower',
		fields: Object.freeze(['elapsedMs']),
		formula: 'elapsedMs = max(at) - min(at) over >=2 scoped kit-events.jsonl ISO timestamps (computeTotals excludes build-stage; recordBuildRun unions stage + non-stage timestamps; null if <2)',
	}),
	cost: Object.freeze({
		id: 'cost',
		label: 'Cost',
		unit: 'usd',
		goodDirection: 'lower',
		fields: Object.freeze(['apiUsd', 'subEqUsd']),
		formula: 'totalUsd = hasCost ? round((apiUsd ?? 0) + (subEqUsd ?? 0)) : null; capPct = totalUsd != null ? round((totalUsd / costCapUsd) * 100) : null',
	}),
	drift: Object.freeze({
		id: 'drift',
		label: 'Drift',
		unit: 'count',
		goodDirection: 'lower',
		fields: Object.freeze(['exp']),
		formula: 'total = exp != null ? exp + driftFindings + driftAsks : (driftFindings + driftAsks > 0 ? driftFindings + driftAsks : null)',
	}),
});

function sumRows(rows) {
	const out = Object.create(null);
	for (const row of rows) {
		if (!row) continue;
		for (const [key, value] of Object.entries(row)) if (Number.isFinite(value)) out[key] = (out[key] || 0) + value;
	}
	return out;
}

/** The finite number fields of the rows of one evRef, summed into an object with no prototype. */
export function sumByEvRef(events, evRef) {
	return sumRows(events.filter((row) => row && row.evRef === evRef));
}

function readEvents(file) {
	const full = path.resolve(file);
	let real;
	try { real = fs.realpathSync.native(full); } catch (e) { throw new Error(`build-totals: cannot read the events file: ${e.code || e.message}`); }
	for (const name of [path.basename(full), path.basename(real)]) {
		if (SHADOW_FILES.includes(name)) throw new Error(`build-totals: ${name} is a shadow file and is never read`);
	}
	if (path.basename(full) !== SOURCE || path.basename(real) !== SOURCE) throw new Error(`build-totals: the only source is ${SOURCE}`);
	const rows = [];
	fs.readFileSync(real, 'utf8').split('\n').forEach((line, i) => {
		if (!line.trim()) return;
		let row = null;
		try { row = JSON.parse(line); } catch { /* refused below */ }
		if (!row || typeof row !== 'object' || Array.isArray(row)) throw new Error(`build-totals: ${SOURCE} line ${i + 1} is corrupt JSON`);
		rows.push(row);
	});
	return rows;
}

// A ref goes to git as an argument, so one that reads as an option is refused (matches plan-drift.mjs).
function checkRef(ref) {
	if (typeof ref !== 'string' || ref.trim() === '' || ref.trim().startsWith('-')) {
		throw usageError('build-totals: baseRef must be a non-empty git ref that does not start with a dash');
	}
	return ref.trim();
}

// Validates --since as strict ISO-8601 and normalizes to canonical UTC ISO so lexicographic checks (plan-drift.mjs) agree.
function parseValidSince(since) {
	if (since === undefined) return undefined;
	if (typeof since !== 'string' || !ISO.test(since)) {
		throw usageError('build-totals: invalid --since timestamp (expected ISO-8601)');
	}
	const ms = Date.parse(since);
	if (!Number.isFinite(ms)) {
		throw usageError('build-totals: invalid --since timestamp (expected ISO-8601)');
	}
	return new Date(ms).toISOString();
}

function parseBuildKey(buildKey) {
	if (buildKey === undefined) return undefined;
	if (typeof buildKey !== 'string' || buildKey.trim() === '') {
		throw usageError('build-totals: buildKey must be a non-empty string');
	}
	return buildKey.trim();
}

/**
 * Normalizes a build-name key (e.g. V260-OPEN-RAILS) and its branch slug (e.g. feat-v260-open-rails)
 * to one canonical slug by ignoring leading branch-type prefixes, case, and punctuation.
 */
export function normalizeBuildKey(key) {
	if (typeof key !== 'string') return '';
	const raw = key.trim().toLowerCase();
	if (!raw) return '';
	const stripped = raw.replace(/^(?:feat|fix|chore|docs|refactor|test|ci|build|perf|style|revert)[\/_-]+/, '');
	const slug = (stripped || raw).replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');
	return slug || raw;
}

const sameBuildKey = (a, b) => {
	if (a === null || b === null) return false;
	if (a === b) return true;
	const na = normalizeBuildKey(a);
	const nb = normalizeBuildKey(b);
	return na !== '' && na === nb;
};

const rowBuildKey = (r) => (
	typeof r?.buildKey === 'string' && r.buildKey.trim() !== ''
		? r.buildKey.trim()
		: (typeof r?.build === 'string' && r.build.trim() !== '' ? r.build.trim() : null)
);

function buildKeyWindow(all, buildKey) {
	let startMs = Infinity;
	let lastMatchMs = -Infinity;
	for (const r of all) {
		if (!r || !sameBuildKey(rowBuildKey(r), buildKey)) continue;
		const ms = typeof r.at === 'string' ? Date.parse(r.at) : NaN;
		if (!Number.isFinite(ms)) continue;
		if (ms < startMs) startMs = ms;
		if (ms > lastMatchMs) lastMatchMs = ms;
	}
	if (!Number.isFinite(startMs)) return { hasMatch: false, startMs: Infinity, lastMatchMs: -Infinity };
	return { hasMatch: true, startMs, lastMatchMs };
}

const numbers = (rows, key) => rows.map((r) => r[key]).filter(Number.isFinite);
const round = (n) => Math.round(n * 100) / 100;
const clampPct = (n) => round(Math.max(0, Math.min(100, n)));
const rowBytes = (obj) => Buffer.byteLength(JSON.stringify(obj));
// A measure no row carries is null, never a made-up zero.
const mean = (rows, key) => {
	const list = numbers(rows, key);
	return list.length ? Math.round(list.reduce((a, b) => a + b, 0) / list.length) : null;
};
const sumOrNull = (rows, key) => {
	const list = numbers(rows, key);
	return list.length ? round(list.reduce((a, b) => a + b, 0)) : null;
};
const percentile = (list, p) => {
	const sorted = [...list].sort((a, b) => a - b);
	return sorted.length ? round(sorted[Math.ceil((p / 100) * sorted.length) - 1]) : null;
};

function filterTimeAndBuildKey(all, since, buildKey) {
	const sinceIso = parseValidSince(since);
	const sinceMs = sinceIso !== undefined ? Date.parse(sinceIso) : NaN;
	const bk = parseBuildKey(buildKey);
	const timeScoped = sinceIso !== undefined
		? all.filter((r) => {
			if (!r || typeof r.at !== 'string') return false;
			const ms = Date.parse(r.at);
			return Number.isFinite(ms) && ms >= sinceMs;
		})
		: all.filter(Boolean);
	if (bk === undefined) return timeScoped;
	const win = buildKeyWindow(timeScoped, bk);
	return timeScoped.filter((r) => {
		const rb = rowBuildKey(r);
		if (rb !== null) return sameBuildKey(rb, bk);
		if (!win.hasMatch) return false;
		if (typeof r.at !== 'string') return false;
		const ms = Date.parse(r.at);
		return Number.isFinite(ms) && ms >= win.startMs && ms <= win.lastMatchMs;
	});
}

function filterScopedRows(all, evRef, since, buildKey) {
	return filterTimeAndBuildKey(all, since, buildKey).filter((r) => r.evRef === evRef || r.evRef === undefined);
}

/**
 * Deterministic elapsed build duration in ms from scoped events (max - min ISO timestamp).
 * Excludes kind === 'build-stage' rows (preserving EVT-0434 byte-for-byte identity) and returns null when <2 timestamps exist.
 */
export function computeElapsedMs(rows, explicitMs = undefined) {
	if (explicitMs !== undefined && explicitMs !== null) {
		if (typeof explicitMs !== 'number' || !Number.isFinite(explicitMs) || explicitMs < 0) {
			throw new Error('build-totals: elapsedMs must be a non-negative finite number');
		}
		return Math.round(explicitMs);
	}
	let minTs = Infinity;
	let maxTs = -Infinity;
	let count = 0;
	for (const r of rows) {
		if (!r || r.kind === 'build-stage' || typeof r.at !== 'string') continue;
		const ms = Date.parse(r.at);
		if (!Number.isFinite(ms)) continue;
		count++;
		if (ms < minTs) minTs = ms;
		if (ms > maxTs) maxTs = ms;
	}
	return count >= 2 ? Math.max(0, Math.round(maxTs - minTs)) : null;
}

// Union elapsed span across both build-stage and non-stage rows (used only by recordBuildRun; EVT-0434 computeTotals stays untouched).
function computeUnionElapsedMs(rows) {
	let minTs = Infinity;
	let maxTs = -Infinity;
	let count = 0;
	for (const r of rows) {
		if (!r || typeof r.at !== 'string') continue;
		const ms = Date.parse(r.at);
		if (!Number.isFinite(ms)) continue;
		count++;
		if (ms < minTs) minTs = ms;
		if (ms > maxTs) maxTs = ms;
	}
	return count >= 2 && maxTs > minTs ? Math.round(maxTs - minTs) : null;
}

/**
 * Deterministic first-pass accuracy % in [0, 100] from scoped events.
 * Live unit-close rows (flow-check.mjs:556) emit no firstPass/attempts field, so precedence is:
 * explicitPct -> mean of row.firstPassPct -> (100 - repPct) -> null (omitted from row; unmeasured).
 */
export function computeFirstPassPct(rows, { repPct = null, explicitPct = undefined } = {}) {
	if (explicitPct !== undefined && explicitPct !== null) {
		if (typeof explicitPct !== 'number' || !Number.isFinite(explicitPct) || explicitPct < 0 || explicitPct > 100) {
			throw new Error('build-totals: firstPassPct must be a finite number in 0..100');
		}
		return round(explicitPct);
	}
	const direct = numbers(rows, 'firstPassPct').filter((n) => n >= 0 && n <= 100);
	if (direct.length) return clampPct(direct.reduce((a, b) => a + b, 0) / direct.length);
	if (typeof repPct === 'number' && Number.isFinite(repPct) && repPct >= 0 && repPct <= 100) {
		return clampPct(100 - repPct);
	}
	return null;
}

/**
 * Derives live elapsedMs and stage-level cleanRun from build-stage rows when non-stage rows lack a span/step.
 * Kept outside default computeTotals() so EVT-0434 (build-stage rows leaving computeTotals byte-for-byte identical) holds.
 */
export function deriveStageMetrics(rows) {
	if (!Array.isArray(rows) || rows.length === 0) return { stageCount: 0, elapsedMs: null, cleanRun: false };
	const stageRows = rows.filter((r) => r && r.kind === 'build-stage');
	if (stageRows.length === 0) return { stageCount: 0, elapsedMs: null, cleanRun: false };

	let minTs = Infinity;
	let maxTs = -Infinity;
	let tsCount = 0;
	for (const r of stageRows) {
		if (typeof r.at !== 'string') continue;
		const ms = Date.parse(r.at);
		if (!Number.isFinite(ms)) continue;
		tsCount++;
		if (ms < minTs) minTs = ms;
		if (ms > maxTs) maxTs = ms;
	}
	const elapsedMs = tsCount >= 2 && maxTs > minTs ? Math.round(maxTs - minTs) : null;

	const hasHardFault = rows.some((r) => {
		if (!r) return false;
		if (r.kind === 'contract' || r.kind === 'fence-expand' || r.kind === 'error' || r.kind === 'rework' || r.kind === 'fail') return true;
		if (Number.isFinite(r.repN) && r.repN > 0) return true;
		if (Number.isFinite(r.repUsd) && r.repUsd > 0) return true;
		return false;
	});
	if (hasHardFault) return { stageCount: stageRows.length, elapsedMs, cleanRun: false };

	const lastByStage = new Map();
	let hasCleanStage = false;
	let hasHardStageError = false;
	let lastSweep = null;
	for (const r of stageRows) {
		const stage = typeof r.stage === 'string' ? r.stage.trim() : '';
		const detail = typeof r.detail === 'string' ? r.detail.trim() : '';
		const ms = typeof r.at === 'string' ? Date.parse(r.at) : NaN;
		const validMs = Number.isFinite(ms) ? ms : null;
		if (stage) {
			const prev = lastByStage.get(stage);
			const rank = validMs !== null ? validMs : -Infinity;
			const prevRank = prev && prev.ms !== null ? prev.ms : -Infinity;
			if (!prev || rank >= prevRank) lastByStage.set(stage, { detail, ms: validMs });
			if (stage === 'sweep-outcome' || stage === 'sweep') {
				const sweepRank = lastSweep && lastSweep.ms !== null ? lastSweep.ms : -Infinity;
				if (!lastSweep || rank >= sweepRank) lastSweep = { detail, ms: validMs };
			}
		}
		if (!STAGE_BAD_RE.test(detail) && !STAGE_BAD_RE.test(stage)) hasCleanStage = true;
		if (STAGE_HARD_ERR_RE.test(detail) || STAGE_HARD_ERR_RE.test(stage)) hasHardStageError = true;
	}
	if (!hasCleanStage || hasHardStageError) return { stageCount: stageRows.length, elapsedMs, cleanRun: false };

	for (const stage of TERMINAL_STAGES) {
		if (lastByStage.has(stage) && STAGE_BAD_RE.test(lastByStage.get(stage).detail)) {
			return { stageCount: stageRows.length, elapsedMs, cleanRun: false };
		}
	}
	const lastSweepPassMs = lastSweep && lastSweep.detail === 'pass' ? lastSweep.ms : null;
	for (const [stage, entry] of lastByStage.entries()) {
		if (STAGE_BAD_RE.test(entry.detail) || STAGE_BAD_RE.test(stage)) {
			const forgiven = lastSweepPassMs !== null && entry.ms !== null && entry.ms <= lastSweepPassMs;
			if (!forgiven) return { stageCount: stageRows.length, elapsedMs, cleanRun: false };
		}
	}
	return { stageCount: stageRows.length, elapsedMs, cleanRun: true };
}

/**
 * Deterministic KPI evaluation for the four top-half dashboard cards & Scorecard (Pure Node, $0 LLM).
 *
 * Args:
 *     row: one runs.jsonl row (or null when no build has closed yet)
 *     opts: { costCapUsd = 35, budgetMs = null, driftFindings = 0, driftAsks = 0 }
 */
export function computeKpis(row, opts = {}) {
	const r = row && typeof row === 'object' ? row : null;
	const o = opts && typeof opts === 'object' ? opts : {};
	const costCapUsd = Number.isFinite(o.costCapUsd) && o.costCapUsd > 0 ? o.costCapUsd : DEFAULT_COST_CAP_USD;
	const budgetMs = Number.isFinite(o.budgetMs) && o.budgetMs > 0 ? o.budgetMs : null;
	const driftFindings = Number.isInteger(o.driftFindings) && o.driftFindings >= 0 ? o.driftFindings : 0;
	const driftAsks = Number.isInteger(o.driftAsks) && o.driftAsks >= 0 ? o.driftAsks : 0;

	const accVal = r
		? (typeof r.firstPassPct === 'number' && Number.isFinite(r.firstPassPct) && r.firstPassPct >= 0 && r.firstPassPct <= 100
			? clampPct(r.firstPassPct)
			: (typeof r.repPct === 'number' && Number.isFinite(r.repPct) && r.repPct >= 0 && r.repPct <= 100 ? clampPct(100 - r.repPct) : null))
		: null;
	const cleanRun = r ? r.cleanRun === true : null;
	const contractFaults = r && Number.isFinite(r.contractFaults) ? r.contractFaults : 0;
	const accStatus = accVal === null
		? 'unmeasured'
		: (accVal >= 90 && cleanRun === true && contractFaults === 0 ? 'good' : (accVal < 75 || contractFaults > 0 ? 'critical' : 'watch'));

	const elapsedMs = r && typeof r.elapsedMs === 'number' && Number.isFinite(r.elapsedMs) && r.elapsedMs >= 0 ? r.elapsedMs : null;
	const vsPlanPct = elapsedMs !== null && budgetMs !== null ? round((elapsedMs / budgetMs) * 100) : null;
	const timeStatus = elapsedMs === null
		? 'unmeasured'
		: (vsPlanPct === null ? 'neutral' : (vsPlanPct <= 100 ? 'good' : (vsPlanPct <= 125 ? 'watch' : 'critical')));

	const apiUsd = r && typeof r.apiUsd === 'number' && Number.isFinite(r.apiUsd) && r.apiUsd >= 0 ? r.apiUsd : null;
	const subEqUsd = r && typeof r.subEqUsd === 'number' && Number.isFinite(r.subEqUsd) && r.subEqUsd >= 0 ? r.subEqUsd : null;
	const hasCost = apiUsd !== null || subEqUsd !== null;
	const totalUsd = hasCost ? round((apiUsd ?? 0) + (subEqUsd ?? 0)) : null;
	const capPct = totalUsd !== null ? round((totalUsd / costCapUsd) * 100) : null;
	const costStatus = totalUsd === null ? 'unmeasured' : (capPct <= 70 ? 'good' : (capPct <= 100 ? 'watch' : 'critical'));

	const exp = r && typeof r.exp === 'number' && Number.isFinite(r.exp) && r.exp >= 0 ? r.exp : null;
	const driftTotal = exp !== null ? exp + driftFindings + driftAsks : (driftFindings > 0 || driftAsks > 0 ? driftFindings + driftAsks : null);
	const driftStatus = driftTotal === null ? 'unmeasured' : (driftTotal === 0 ? 'good' : (driftTotal <= 2 ? 'watch' : 'critical'));

	return {
		accuracy: { value: accVal, unit: '%', status: accStatus, cleanRun, streak: r && Number.isFinite(r.streak) ? r.streak : null, formula: KPI_EQUATIONS.accuracy.formula },
		time: { value: elapsedMs, unit: 'ms', status: timeStatus, vsPlanPct, formula: KPI_EQUATIONS.time.formula },
		cost: { value: totalUsd, unit: 'usd', status: costStatus, capPct, capUsd: costCapUsd, formula: KPI_EQUATIONS.cost.formula },
		drift: { value: driftTotal, unit: 'count', status: driftStatus, exp, findings: driftFindings, asks: driftAsks, formula: KPI_EQUATIONS.drift.formula },
	};
}

/**
 * The runs.jsonl row of one build.
 *
 * Args:
 *     events: the event rows, or leave out and name eventsFile
 *     eventsFile: the path of kit-events.jsonl
 *     drift: measurePlanDrift's result; left out, only the fence-expand rows are read
 *     build, ver, evRef, ts: the row's own names
 *     priorStreak: the clean runs in a row before this one
 *     since: optional strict ISO-8601 lower bound scoping untagged live events to this build
 *     buildKey: optional build key scoping events (matches board.mjs buildKey/build and paired branch slugs)
 *     stageStep: internal flag set by recordBuildRun when build-stage rows provide the build step
 *     stageClean: internal boolean/null set by recordBuildRun to AND stage cleanRun when build-stage rows exist
 *     elapsedMs, firstPassPct: optional explicit overrides
 *     l4: null on a Quick or Small build
 *
 * Returns:
 *     the row, which passes the runs ledger's format; else a throw
 */
export function computeTotals({ events, eventsFile, drift, build, ver, evRef, ts, priorStreak, since, buildKey, stageStep = false, stageClean = null, l4 = null, elapsedMs, firstPassPct }) {
	const all = events === undefined ? readEvents(eventsFile) : events;
	if (!Array.isArray(all)) throw new Error('build-totals: the events are not a list');
	const rows = filterScopedRows(all, evRef, since, buildKey);
	const sum = sumRows(rows);
	const ofKind = (kind) => rows.filter((r) => r.kind === kind);
	const expanded = new Set(rows.filter((r) => r.kind === 'fence-expand').map((r) => String(r.file || '(unnamed)')));
	const stepEvents = rows.filter((r) => STEP_KINDS.includes(r.kind)).length + (stageStep ? 1 : 0);
	const driftClean = drift ? drift.driftClean === true : expanded.size === 0;
	const cleanRun = stepEvents > 0 && driftClean === true;
	const effectiveCleanRun = stageClean === null ? cleanRun : (cleanRun && stageClean === true);
	const prior = Number.isInteger(priorStreak) && priorStreak > 0 ? priorStreak : 0;
	const knee = numbers(ofKind('ctx-knee'), 'pct');
	const auth = rows.map((r) => r.auth).filter((a) => typeof a === 'string').pop();
	const repUsd = round(sum.repUsd || 0);
	const apiUsd = sumOrNull(rows, 'apiUsd');
	const subEqUsd = sumOrNull(rows, 'subEqUsd');
	let repPct = mean(rows, 'repPct');
	if (repPct === null) {
		const totalUsd = (apiUsd ?? 0) + (subEqUsd ?? 0);
		if (repUsd > 0 && totalUsd > 0) repPct = clampPct((repUsd / totalUsd) * 100);
		else if ((sum.repN || 0) > 0 && stepEvents > 0) repPct = clampPct(((sum.repN || 0) / stepEvents) * 100);
	}
	const elapsedVal = computeElapsedMs(rows, elapsedMs);
	const firstPassVal = computeFirstPassPct(rows, { repPct, explicitPct: firstPassPct });
	const row = {
		ver, build, ts, evRef, cleanRun: effectiveCleanRun, cleanChecksTotal: CLEAN_CHECKS, streak: effectiveCleanRun ? prior + 1 : 0,
		repN: sum.repN || 0, repUsd, repPct,
		hookP50: percentile(numbers(ofKind('hook'), 'ms'), 50), hookP95: percentile(numbers(ofKind('hook'), 'ms'), 95),
		contractFaults: ofKind('contract').length, stage: 'closeout', kneeMaxPct: knee.length ? Math.max(...knee) : null,
		airbags: ofKind('auto-compact-airbag').length, handoffs: ofKind('phase-handoff').length,
		singleFamilyRoots: sum.singleFamilyRoots || 0, redRejectedFp: sum.redRejectedFp || 0,
		add: drift ? drift.addedLines : null, del: drift ? drift.deletedLines : null,
		codeAdd: drift ? drift.codeAdded : null, testAdd: drift ? drift.testAdded : null,
		auth: auth ?? null, apiUsd, subEqUsd,
		tokTurn: mean(rows, 'tokTurn'), callTurn: mean(rows, 'callTurn'), shChars: mean(rows, 'shChars'),
		subHitPct: mean(rows, 'subHitPct'), subCwTok: mean(rows, 'subCwTok'),
		exp: drift ? drift.expandedCount : expanded.size, l4,
	};
	if (elapsedVal !== null) row.elapsedMs = elapsedVal;
	if (firstPassVal !== null) row.firstPassPct = firstPassVal;
	if (Buffer.byteLength(JSON.stringify(row)) > ROW_MAX_BYTES) {
		for (const k of Object.keys(row)) if (row[k] === null) delete row[k];
		for (const k of TRIM_ORDER) {
			if (rowBytes(row) <= ROW_MAX_BYTES) break;
			if (Object.hasOwn(row, k)) delete row[k];
		}
	}
	const verdict = validateLedgerRow('runs', row);
	if (!verdict.ok) throw new Error(`build-totals: the row is refused: ${verdict.errors.join('; ')}`);
	return row;
}

// Fail-closed containment and symlink/hardlink check for docs/ledger/runs.jsonl inside root.
function safeRunsLedgerPath(root) {
	let realRoot;
	try { realRoot = fs.realpathSync.native(path.resolve(root)); } catch (e) { throw new Error(`build-totals: invalid root: ${e.code || e.message}`); }
	const docsDir = path.join(realRoot, 'docs');
	const ledgerDir = path.join(docsDir, 'ledger');
	for (const dir of [docsDir, ledgerDir]) {
		try {
			const st = fs.lstatSync(dir);
			if (st.isSymbolicLink() || !st.isDirectory()) throw new Error(`build-totals: ${path.basename(dir)} is not a plain directory`);
		} catch (e) {
			if (e.code !== 'ENOENT') throw e;
		}
	}
	const runsFile = path.join(ledgerDir, LEDGER_FILES.runs);
	try {
		const st = fs.lstatSync(runsFile, { bigint: true });
		if (st.isSymbolicLink() || !st.isFile() || st.nlink !== 1n) {
			throw new Error('build-totals: docs/ledger/runs.jsonl must be a plain single-link file');
		}
		const realFile = fs.realpathSync.native(runsFile);
		const rel = path.relative(realRoot, realFile);
		if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) {
			throw new Error('build-totals: docs/ledger/runs.jsonl escapes the repo root');
		}
	} catch (e) {
		if (e.code !== 'ENOENT') throw e;
	}
	return { realRoot, ledgerDir, runsFile };
}

function ledgerMaxBytesOf(realRoot) {
	try {
		const cfg = JSON.parse(fs.readFileSync(path.join(realRoot, 'kit.config.json'), 'utf8'));
		if (Number.isInteger(cfg?.caps?.ledgerMaxBytes) && cfg.caps.ledgerMaxBytes > 0) return cfg.caps.ledgerMaxBytes;
	} catch { /* default 65536 */ }
	return DEFAULT_LEDGER_MAX_BYTES;
}

function commonDirOf(root) {
	const r = safeSpawn.gitRead(root, ['rev-parse', '--git-common-dir'], { encoding: 'utf8' });
	return r.status === 0 ? path.resolve(root, r.stdout.trim()) : null;
}

// Fails closed (exit 2) when --base <ref> cannot be dereferenced to a commit via git show.
function resolveBaseCommitMs(realRoot, safeBase) {
	const r = safeSpawn.gitRead(realRoot, ['show', '-s', '--format=%cI', '--end-of-options', `${safeBase}^{commit}`], { encoding: 'utf8' });
	const ms = r.status === 0 ? Date.parse(r.stdout.trim()) : NaN;
	if (r.status !== 0 || !Number.isFinite(ms)) {
		throw usageError(`build-totals: cannot resolve --base ref "${safeBase}" via git show`);
	}
	return ms;
}

// Derives a build-start lower bound from the prior runs.jsonl row when no explicit scope flag is supplied.
function deriveBuildSince(existingRows) {
	if (!existingRows.length) return undefined;
	const prevTs = existingRows[existingRows.length - 1]?.ts;
	const ms = typeof prevTs === 'string' ? Date.parse(prevTs) : NaN;
	return Number.isFinite(ms) ? new Date(ms + 1).toISOString() : undefined;
}

/**
 * Computes and idempotently appends one build's runs.jsonl row at closeout under withEventsLock.
 * Fails closed on symlinks, corrupt runs.jsonl, shadow files, invalid/unresolvable --base, invalid --since,
 * unscoped cold-start 0 B ledger, zero scoped events, or caps.ledgerMaxBytes overflow.
 */
export function recordBuildRun({ root, events, eventsFile, drift, baseRef, build, ver, evRef, ts, since, buildKey, allowUnscoped = false, l4 = null, elapsedMs, firstPassPct }) {
	const explicitSince = parseValidSince(since);
	const safeBase = baseRef !== undefined ? checkRef(baseRef) : undefined;
	const resolvedBuildKey = parseBuildKey(buildKey);
	const initial = safeRunsLedgerPath(root);
	const common = commonDirOf(initial.realRoot);

	const runCritical = () => {
		const { realRoot, ledgerDir, runsFile } = safeRunsLedgerPath(root);
		let existingRows = [];
		let existingBytes = 0;
		let needsLeadingLf = false;
		if (fs.existsSync(runsFile)) {
			const rawBuf = fs.readFileSync(runsFile);
			existingBytes = rawBuf.length;
			needsLeadingLf = rawBuf.length > 0 && rawBuf[rawBuf.length - 1] !== 0x0a;
			const parsed = readLedger(runsFile, 'runs');
			if (!parsed.ok) throw new Error(`build-totals: existing runs.jsonl is corrupt: ${parsed.errors[0]}`);
			existingRows = parsed.rows;
		}
		const resolvedEvents = events !== undefined
			? events
			: readEvents(eventsFile ?? (common ? path.join(common, SOURCE) : path.join(realRoot, '.git', SOURCE)));
		const hasScopeFlag = explicitSince !== undefined || safeBase !== undefined || resolvedBuildKey !== undefined;
		if (existingRows.length === 0 && !hasScopeFlag && !(events !== undefined && allowUnscoped === true)) {
			throw usageError('build-totals: cold-start 0 B runs.jsonl requires a scope flag (--since, --base, or --build-key)');
		}
		const baseCommitMs = safeBase !== undefined ? resolveBaseCommitMs(realRoot, safeBase) : null;
		const bkWin = resolvedBuildKey !== undefined ? buildKeyWindow(resolvedEvents, resolvedBuildKey) : null;
		const resolvedSince = explicitSince !== undefined
			? explicitSince
			: (baseCommitMs !== null
				? new Date(baseCommitMs + 1).toISOString()
				: (bkWin && bkWin.hasMatch ? undefined : deriveBuildSince(existingRows)));
		const driftSince = resolvedSince ?? (bkWin && bkWin.hasMatch ? new Date(bkWin.startMs).toISOString() : undefined);
		const preScoped = filterTimeAndBuildKey(resolvedEvents, resolvedSince, resolvedBuildKey);
		const lastEvent = [...preScoped].reverse().find((r) => r && typeof r.evRef === 'string' && r.evRef.trim() !== '');
		const resolvedVer = ver ?? (() => {
			try { return fs.readFileSync(path.join(realRoot, 'VERSION'), 'utf8').trim() || 'unversioned'; } catch { return 'unversioned'; }
		})();
		const resolvedEvRef = evRef !== undefined ? evRef : (lastEvent ? lastEvent.evRef.trim() : `build-${resolvedVer}`);
		const scopedEvents = filterScopedRows(resolvedEvents, resolvedEvRef, resolvedSince, resolvedBuildKey);
		if (resolvedBuildKey === undefined) {
			const distinctBuildKeys = new Set();
			for (const r of scopedEvents) {
				const rawKey = rowBuildKey(r);
				if (rawKey === null) continue;
				const norm = normalizeBuildKey(rawKey);
				if (norm) distinctBuildKeys.add(norm);
			}
			if (distinctBuildKeys.size > 1) {
				throw usageError(`build-totals: scoped events span ${distinctBuildKeys.size} distinct build keys (${[...distinctBuildKeys].slice(0, 3).join(', ')}); pass --build-key`);
			}
		}
		const duplicate = existingRows.find((r) => r.ver === resolvedVer && r.evRef === resolvedEvRef)
			?? (!hasScopeFlag && evRef === undefined ? [...existingRows].reverse().find((r) => r.ver === resolvedVer) : undefined);
		if (duplicate && (!hasScopeFlag || scopedEvents.length > 0)) {
			return { ok: true, appended: false, duplicate: true, row: duplicate, kpis: computeKpis(duplicate), bytes: rowBytes(duplicate) };
		}
		if (scopedEvents.length === 0) {
			throw usageError('build-totals: no scoped events matched; refusing to append an empty build row');
		}
		const resolvedBuild = build ?? (() => {
			try {
				const rec = JSON.parse(fs.readFileSync(path.join(realRoot, 'docs', 'builds', `${resolvedVer}.json`), 'utf8'));
				if (rec && typeof rec.buildTitle === 'string' && rec.buildTitle.trim()) return rec.buildTitle.trim();
			} catch { /* fallback below */ }
			return resolvedVer === 'unversioned' ? 'unnamed' : `v${resolvedVer}`;
		})();
		const lastScoped = [...scopedEvents].reverse().find((r) => typeof r.at === 'string' && Number.isFinite(Date.parse(r.at)));
		const lastTs = lastScoped ? lastScoped.at : new Date().toISOString();
		const priorStreak = existingRows.length && Number.isInteger(existingRows[existingRows.length - 1].streak)
			? existingRows[existingRows.length - 1].streak
			: 0;
		const resolvedDrift = drift !== undefined
			? drift
			: (safeBase && common ? measurePlanDrift({ root: realRoot, baseRef: safeBase, commonDir: common, evRef: resolvedEvRef, since: driftSince }) : undefined);
		const nonStageSteps = scopedEvents.filter((r) => r && STEP_KINDS.includes(r.kind)).length;
		const stageMetrics = deriveStageMetrics(scopedEvents);
		const hasStageRows = stageMetrics.stageCount > 0;
		const unionElapsed = hasStageRows ? computeUnionElapsedMs(scopedEvents) : null;
		const effectiveElapsedMs = elapsedMs !== undefined
			? elapsedMs
			: (unionElapsed !== null ? unionElapsed : undefined);
		const stageStep = nonStageSteps === 0 && hasStageRows && stageMetrics.cleanRun;
		const stageClean = hasStageRows ? stageMetrics.cleanRun : null;
		const row = computeTotals({
			events: resolvedEvents,
			drift: resolvedDrift,
			build: resolvedBuild,
			ver: resolvedVer,
			evRef: resolvedEvRef,
			ts: ts ?? lastTs,
			priorStreak,
			since: resolvedSince,
			buildKey: resolvedBuildKey,
			stageStep,
			stageClean,
			l4,
			elapsedMs: effectiveElapsedMs,
			firstPassPct,
		});
		const lineBytes = Buffer.byteLength(`${JSON.stringify(row)}\n`) + (needsLeadingLf ? 1 : 0);
		const maxBytes = ledgerMaxBytesOf(realRoot);
		if (existingBytes + lineBytes > maxBytes) {
			throw new Error(`build-totals: appending ${lineBytes} B would exceed caps.ledgerMaxBytes (${maxBytes} B); run rollupLedger first`);
		}
		fs.mkdirSync(ledgerDir, { recursive: true });
		safeRunsLedgerPath(root);
		appendLedgerRow(runsFile, 'runs', row);
		return { ok: true, appended: true, duplicate: false, row, kpis: computeKpis(row), bytes: rowBytes(row) };
	};

	return common ? withEventsLock(common, runCritical) : runCritical();
}

function main(argv) {
	const opt = {};
	let json = false;
	let write = false;
	for (let i = 0; i < argv.length; i++) {
		if (argv[i] === '--json') json = true;
		else if (argv[i] === '--write') write = true;
		else if (['--events', '--evref', '--build', '--ver', '--root', '--base', '--since', '--build-key'].includes(argv[i]) && argv[i + 1] !== undefined) opt[argv[i].slice(2)] = argv[++i];
		else opt.bad = true;
	}
	if (opt.bad || (!opt.events && !write)) {
		process.stderr.write('usage: node user/kit-tools/build-totals.mjs --events <kit-events.jsonl> [--evref <id>] [--build <b>] [--ver <v>] [--since <iso>] [--build-key <k>] [--write --root <dir>] [--base <ref>] [--json]\n');
		return 2;
	}
	try {
		if (opt.since !== undefined) parseValidSince(opt.since);
		if (opt.base !== undefined) checkRef(opt.base);
		if (opt['build-key'] !== undefined) parseBuildKey(opt['build-key']);
	} catch (e) {
		process.stderr.write(`${e.message}\n`);
		return 2;
	}
	try {
		if (write) {
			const res = recordBuildRun({
				root: opt.root ?? process.cwd(),
				eventsFile: opt.events,
				build: opt.build,
				ver: opt.ver,
				evRef: opt.evref,
				baseRef: opt.base,
				since: opt.since,
				buildKey: opt['build-key'],
			});
			process.stdout.write(json ? `${JSON.stringify(res)}\n` : `build-totals: ${res.duplicate ? 'already recorded' : 'recorded'} ${res.row.build} ${res.row.evRef} (${res.bytes} B)\n`);
			return 0;
		}
		const events = readEvents(opt.events);
		const pre = filterTimeAndBuildKey(events, opt.since, opt['build-key']);
		const last = [...pre].reverse().find((r) => typeof r.evRef === 'string' && r.evRef.trim() !== '');
		const at = pre.length ? pre[pre.length - 1].at : undefined;
		const row = computeTotals({ events, build: opt.build ?? 'unnamed', ver: opt.ver ?? 'unversioned', evRef: opt.evref ?? (last ? last.evRef.trim() : 'none'), ts: at ?? new Date().toISOString(), since: opt.since, buildKey: opt['build-key'] });
		process.stdout.write(json ? `${JSON.stringify(row)}\n` : `build-totals: ${row.build} ${row.evRef} cleanRun ${row.cleanRun}, ${row.exp} file(s) added to the plan\n`);
		return 0;
	} catch (e) {
		process.stderr.write(`${e.message}\n`);
		return e && e.exitCode === 2 ? 2 : 1;
	}
}

const ranDirectly = () => {
	try { return fs.realpathSync.native(process.argv[1]) === fs.realpathSync.native(fileURLToPath(import.meta.url)); } catch { return false; }
};
if (ranDirectly()) process.exitCode = main(process.argv.slice(2));
