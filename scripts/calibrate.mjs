// Intake #194 Stage 1: the Q0 scoreboard arithmetic and a check of docs/evals/calibration.json against it.
// Four axes, each already discounted by the uniform 1-s factor: A (rework left), T (tests), C (cost, 0 unless the cost
// pillar C5 is on), D (damage). Pure Node (node:*), pure ASCII, no spawn, no network. Run: node scripts/calibrate.mjs
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export const GOALS_PATH = path.join(ROOT, 'docs', 'evals', 'goals.json');
export const CALIBRATION_PATH = path.join(ROOT, 'docs', 'evals', 'calibration.json');
const SCORE_TOLERANCE = 0.05;
// A model name that must never sit in a recall* seat list: Opus, Carbon, and any build past the 5.5 family (NG #367, NG #421).
const BANNED_MODEL = /opus|carbon|5[.-]6/i;

/** Rounds to one decimal, half up, immune to the binary noise in x.x5 values. */
export const round1 = (x) => Math.round((x + 1e-9) * 10) / 10;
const round2 = (x) => Math.round((x + 1e-9) * 100) / 100;
const clamp = (x, lo = 0, hi = 100) => Math.min(hi, Math.max(lo, x));

/** A: 100 minus the share of the 546 files still reworked. */
export function axisA(residualFiles, totalFiles = 546) {
	return round1(100 - round1((residualFiles / totalFiles) * 100));
}

/** T: the test axis, out of 9 units: round(round(raw * tE * (1 - s), 2) / 9 * 100, 1). */
export function axisT({ raw, tE, s }) {
	return round1((round2(raw * tE * (1 - s)) / 9) * 100);
}

/** C: the cost axis; 0 when the cost pillar is off (it is not part of the base score then). */
export function axisC({ c5, cE, s }) {
	return c5 ? round1(100 * cE * (1 - s)) : 0;
}

/** D: damage, clamp(100 - 12 * rel - 10 * w - 8 * fp). */
export function axisD({ rel, w, fp }) {
	return round1(clamp(100 - 12 * rel - 10 * w - 8 * fp));
}

/** The weighted score of the four axes (weights from goals.json). */
export function weightedScore(axes, weights) {
	return round1(weights.A * axes.A + weights.T * axes.T + weights.C * axes.C + weights.D * axes.D);
}

/** The Q0 grade of a rework rate in percent: GRN at or under the green line, RED over 50, AMB between. */
export function gradeOf(reworkRate, greenMaxRate = 25) {
	if (reworkRate <= greenMaxRate) return 'GRN';
	return reworkRate > 50 ? 'RED' : 'AMB';
}

/**
 * Faults in a calibration doc against the goals: every regime's A is recomputed from its prevented files, its score from
 * its axes, its grade from its rework rate; the recall seat list holds no Opus, no Carbon and nothing past the 5.5 family; the latch is null.
 *
 * Args:
 *     calibration: the parsed docs/evals/calibration.json
 *     goals: the parsed docs/evals/goals.json
 *
 * Returns:
 *     an array of fault strings, empty when the calibration holds
 */
export function calibrationFaults(calibration, goals) {
	const faults = [];
	if (!calibration || typeof calibration !== 'object' || !goals || typeof goals !== 'object') return ['calibration or goals is not an object'];
	if (calibration.rollbackLatchPath !== null) faults.push('rollbackLatchPath must be null');
	if (!Array.isArray(calibration.recallModels) || calibration.recallModels.length === 0) faults.push('recallModels must be a non-empty list');
	else for (const m of calibration.recallModels) if (typeof m !== 'string' || BANNED_MODEL.test(m)) faults.push(`recallModels names a banned model: ${m}`);
	const { totalFiles, reworkFiles, greenMaxRate } = goals.q0 || {};
	const wsum = Object.values(goals.weights || {}).reduce((a, b) => a + b, 0);
	if (Math.abs(wsum - 1) > 1e-9) faults.push(`weights sum to ${wsum}, not 1`);
	if (!Array.isArray(calibration.regimes)) return [...faults, 'regimes must be a list'];
	const names = (goals.regimes || []).join('|');
	if (calibration.regimes.map((r) => r.name).join('|') !== names) faults.push(`regimes must be ${names}`);
	for (const r of calibration.regimes) {
		const at = `regime ${r.name}`;
		const residual = reworkFiles - r.prevented;
		if (axisA(residual, totalFiles) !== r.A) faults.push(`${at}: A should be ${axisA(residual, totalFiles)}, is ${r.A}`);
		const score = weightedScore(r, goals.weights);
		if (Math.abs(score - r.score) > SCORE_TOLERANCE) faults.push(`${at}: score should be ${score}, is ${r.score}`);
		const rate = round1((residual / totalFiles) * 100);
		if (gradeOf(rate, greenMaxRate) !== r.grade) faults.push(`${at}: grade should be ${gradeOf(rate, greenMaxRate)}, is ${r.grade}`);
	}
	return faults;
}

function main() {
	const calibration = JSON.parse(fs.readFileSync(CALIBRATION_PATH, 'utf8'));
	const goals = JSON.parse(fs.readFileSync(GOALS_PATH, 'utf8'));
	const faults = calibrationFaults(calibration, goals);
	console.log('=' .repeat(60));
	console.log('Q0 CALIBRATION CHECK');
	console.log('=' .repeat(60));
	console.log(`    Regimes: ${calibration.regimes.length}`);
	console.log(`    Faults: ${faults.length}`);
	for (const f of faults) console.log(`    - ${f}`);
	process.exitCode = faults.length ? 1 : 0;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main();
