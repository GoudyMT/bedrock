// U6 (SCANNERS-RECALL v2.5.0, Intake #141): Zero-dep deterministic trajectory evaluation engine.
// Scores event-log and trajectory records, applying retry/rework penalties and returning a
// trigger decision consumable by U7's T4 memory-bridge.mjs. Pure Node, zero network/LLM calls.
import fs from 'node:fs';
import { hasSymlinkAncestor, TRAJECTORY_OUTCOMES } from './contracts.mjs';

export const DEFAULT_TRIGGER_THRESHOLD = 0.7;
export const RETRY_PENALTY = 0.1;
export const REWORK_PENALTY = 0.15;
export const MAX_PENALTY = 0.8;

const OUTCOME_SET = new Set(TRAJECTORY_OUTCOMES);
const isPlainObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const round4 = (n) => Math.round(n * 10000) / 10000;

function normalizeOutcome(row) {
	if (typeof row.outcome === 'string' && OUTCOME_SET.has(row.outcome)) return row.outcome;
	if (row.ok === true || row.status === 'pass') return 'pass';
	if (row.ok === false || row.status === 'fail') return 'fail';
	if (row.status === 'retry') return 'retry';
	if (row.status === 'abort') return 'abort';
	if (row.status === 'escalate') return 'escalate';
	return null;
}

/**
 * Parses JSONL text into { records, malformedCount }, ignoring blank lines.
 */
export function parseTrajectoryJsonl(text) {
	if (typeof text !== 'string') return { records: [], malformedCount: 1 };
	const records = [];
	let malformedCount = 0;
	for (const line of text.split(/\r?\n/)) {
		if (!line.trim()) continue;
		try {
			const parsed = JSON.parse(line);
			if (isPlainObject(parsed)) records.push(parsed);
			else malformedCount += 1;
		} catch {
			malformedCount += 1;
		}
	}
	return { records, malformedCount };
}

/**
 * Deterministically evaluates an array of trajectory/event records.
 * Fail-closed: empty or all-malformed input yields { ok: false, verdict: 'insufficient-data', ... }.
 */
export function evaluateTrajectory(records, opts = {}) {
	const rawThreshold = opts.threshold;
	const triggerThreshold = typeof rawThreshold === 'number' && Number.isFinite(rawThreshold) && rawThreshold >= 0 && rawThreshold <= 1
		? rawThreshold
		: DEFAULT_TRIGGER_THRESHOLD;
	let malformedCount = Number.isInteger(opts.malformedCount) && opts.malformedCount >= 0 ? opts.malformedCount : 0;

	if (!Array.isArray(records) || records.length === 0) {
		return {
			ok: false,
			verdict: 'insufficient-data',
			total: 0,
			validCount: 0,
			malformedCount,
			passCount: 0,
			failCount: 0,
			retryCount: 0,
			reworkCount: 0,
			passRate: 0,
			penalty: 0,
			score: 0,
			triggerThreshold,
			belowThreshold: false,
			triggered: false,
			reason: 'no trajectory records provided',
		};
	}

	let validCount = 0;
	let passCount = 0;
	let failCount = 0;
	let retryCount = 0;
	let reworkCount = 0;
	let explicitScoreSum = 0;
	let explicitScoreCount = 0;

	for (const row of records) {
		if (!isPlainObject(row)) {
			malformedCount += 1;
			continue;
		}
		const outcome = normalizeOutcome(row);
		if (outcome === null) {
			malformedCount += 1;
			continue;
		}
		validCount += 1;
		if (outcome === 'pass') passCount += 1;
		else failCount += 1;

		if (row.retries !== undefined) {
			if (Number.isInteger(row.retries) && row.retries >= 0) retryCount += row.retries;
			else malformedCount += 1;
		}
		if (row.rework !== undefined) {
			if (Number.isInteger(row.rework) && row.rework >= 0) reworkCount += row.rework;
			else malformedCount += 1;
		}
		if (row.score !== undefined) {
			if (typeof row.score === 'number' && Number.isFinite(row.score) && row.score >= 0 && row.score <= 1) {
				explicitScoreSum += row.score;
				explicitScoreCount += 1;
			} else {
				malformedCount += 1;
			}
		}
	}

	if (validCount === 0) {
		return {
			ok: false,
			verdict: 'insufficient-data',
			total: records.length,
			validCount: 0,
			malformedCount,
			passCount: 0,
			failCount: 0,
			retryCount: 0,
			reworkCount: 0,
			passRate: 0,
			penalty: 0,
			score: 0,
			triggerThreshold,
			belowThreshold: false,
			triggered: false,
			reason: 'all trajectory records were malformed',
		};
	}

	const passRate = round4(passCount / validCount);
	const baseScore = explicitScoreCount === validCount ? round4(explicitScoreSum / validCount) : passRate;
	const retryPenalty = (retryCount / validCount) * RETRY_PENALTY;
	const reworkPenalty = (reworkCount / validCount) * REWORK_PENALTY;
	const penalty = round4(Math.min(MAX_PENALTY, retryPenalty + reworkPenalty));
	const score = round4(Math.max(0, Math.min(1, baseScore - penalty)));
	const belowThreshold = score < triggerThreshold;
	const triggered = belowThreshold || malformedCount > 0;
	const verdict = triggered ? 'trigger' : 'pass';
	const reason = belowThreshold
		? `score ${score} < threshold ${triggerThreshold}`
		: malformedCount > 0
			? `${malformedCount} malformed record(s) detected`
			: 'trajectory within threshold';

	return {
		ok: true,
		verdict,
		total: records.length,
		validCount,
		malformedCount,
		passCount,
		failCount,
		retryCount,
		reworkCount,
		passRate,
		penalty,
		score,
		triggerThreshold,
		belowThreshold,
		triggered,
		reason,
	};
}

/**
 * Reads a JSONL trajectory file (rejecting symlinks/non-regular files) and evaluates it.
 */
export function scoreTrajectoryFile(filePath, opts = {}) {
	if (typeof filePath !== 'string' || filePath === '') {
		return { ok: false, verdict: 'error', reason: 'trajectory file path is required', triggered: false };
	}
	try {
		if (hasSymlinkAncestor(filePath)) {
			return { ok: false, verdict: 'error', reason: 'trajectory path or ancestor is a symlink/junction', triggered: false };
		}
		const st = fs.lstatSync(filePath, { throwIfNoEntry: false });
		if (!st || st.isSymbolicLink() || !st.isFile()) {
			return { ok: false, verdict: 'error', reason: 'trajectory file is missing or not a regular file', triggered: false };
		}
		const text = fs.readFileSync(filePath, 'utf8');
		const { records, malformedCount } = parseTrajectoryJsonl(text);
		return evaluateTrajectory(records, { ...opts, malformedCount: (opts.malformedCount || 0) + malformedCount });
	} catch (e) {
		return { ok: false, verdict: 'error', reason: `trajectory read failed: ${e.message}`, triggered: false };
	}
}

/**
 * Formats a trajectory evaluation result as a single-line pure ASCII summary.
 */
export function formatTrajectorySummary(res) {
	if (!isPlainObject(res)) return 'verdict=error score=0';
	return `verdict=${res.verdict} score=${res.score} passRate=${res.passRate} penalty=${res.penalty} valid=${res.validCount} malformed=${res.malformedCount} triggered=${res.triggered}`;
}
