#!/usr/bin/env node
// Intake #228 Part 1 (v2.6.2): deterministic per-stage report card grades (Build, Sweep, CI, Release)
// and Build-vs-Wrap-Up time split (80/20 default, configurable 85/15 or 90/10) derived mechanically
// from build-stage hooks and/or stage-grade rows in kit-events.jsonl.
// Pure-Node zero-dep module serving both v2.7.0 consumers: Tab 6 Scorecard plug-in + 4th Top-Bar Health Pill.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import safeSpawn from './safe-spawn.cjs';
import {
	STAGE_GRADE_MAX_BYTES,
	STAGE_GRADE_SPLIT_TARGETS,
	STAGE_GRADE_STAGES,
	hasSymlinkAncestor,
	validateEvent,
	validateStageGradeEvent,
} from './contracts.mjs';
import { appendEvent, appendEventBestEffort } from './event-log.mjs';
import { recordBuildRun } from './build-totals.mjs';

export const STAGE_GRADE_SCHEMA_VERSION = 1;
export const STAGE_ORDER = STAGE_GRADE_STAGES;
export const DEFAULT_SPLIT_TARGET = '80/20';

export const SPLIT_TARGETS = Object.freeze({
	'80/20': Object.freeze({ id: '80/20', buildMinPct: 80, wrapMaxPct: 20 }),
	'85/15': Object.freeze({ id: '85/15', buildMinPct: 85, wrapMaxPct: 15 }),
	'90/10': Object.freeze({ id: '90/10', buildMinPct: 90, wrapMaxPct: 10 }),
});

// Transparent, deterministic thresholds calibrated against results/v2.6.0-wrapup-timelapse.md:
// v2.6.0 Core Build (185m, 10u, 130f, 0 pushes) -> A+ (100)
// v2.6.0 Net Sweep  (60m,  10u, 130f, 0 pushes) -> A+ (100)
// v2.6.0 CI/Pushes  (336m, 10u, 148f, 7 pushes) -> D+ (63)
// v2.6.0 Release    (62m,   3 pushes)           -> D+ (64)
export const STAGE_GRADE_RUBRIC = Object.freeze({
	Build: Object.freeze({
		targetMinPerUnit: 20,
		pacePenaltyPerMin: 1.5,
		maxPacePenalty: 40,
		targetMinPerFileWhenZeroUnits: 3,
		filePenaltyPerMin: 5,
		maxFilePenalty: 30,
		freePushes: 1,
		pushPenaltyEach: 8,
		maxPushPenalty: 25,
	}),
	Sweep: Object.freeze({
		minBudgetMin: 45,
		minPerUnitBudget: 6,
		durPenaltyPerMin: 0.75,
		maxDurPenalty: 45,
		freePushes: 1,
		pushPenaltyEach: 10,
		maxPushPenalty: 25,
	}),
	CI: Object.freeze({
		freePushes: 2,
		pushPenaltyEach: 5,
		maxPushPenalty: 35,
		minBudgetMin: 30,
		minPerUnitBudget: 4,
		durPenaltyPerMin: 0.04,
		maxDurPenalty: 35,
	}),
	Release: Object.freeze({
		budgetMin: 30,
		durPenaltyPerMin: 0.5,
		maxDurPenalty: 45,
		freePushes: 1,
		pushPenaltyEach: 10,
		maxPushPenalty: 30,
	}),
});

const SCORE_BANDS = Object.freeze([
	[95, 'A+'],
	[90, 'A'],
	[87, 'A-'],
	[83, 'B+'],
	[80, 'B'],
	[77, 'B-'],
	[73, 'C+'],
	[70, 'C'],
	[67, 'C-'],
	[63, 'D+'],
	[60, 'D'],
	[0, 'F'],
]);

const EVENTS_FILE = 'kit-events.jsonl';
const PUSH_LOG_FILE = 'kit-push.log';
export const NON_BUILD_KEYS = new Set(['main', 'master', 'build']);
const BRANCH_PREFIX_RE = /^(?:feat|fix|chore|docs|refactor|release|hotfix|build|ci|test|spike)-/i;
const LOOP_START_BRANCH_RE = /^loop start branch:([A-Za-z0-9._-]{1,64})$/;
const SEMVER_BARE_RE = /^v(\d+)\.(\d+)\.(\d+)$/i;
const VERSION_DOT_RE = /(?:^|-)v(\d+)\.(\d+)\.(\d+)(?:$|-)/i;
const VERSION_COMPACT_RE = /(?:^|-)v(\d)(\d)(\d)(?:$|-)/i;
const SHA40_RE = /^[0-9a-f]{40}$/i;
const ZERO_SHA_RE = /^0+$/;
const round1 = (n) => Math.round(n * 10) / 10;
const clamp = (n, lo, hi) => Math.max(lo, Math.min(hi, n));
const tsMs = (at) => (typeof at === 'string' ? Date.parse(at) : Number.NaN);

/** Extracts canonical semver tag (e.g. v2.6.0) from a branch or version buildKey, or null. */
export function extractVersionToken(raw) {
	const s = String(raw || '').trim();
	if (!s) return null;
	const mDot = VERSION_DOT_RE.exec(s);
	if (mDot) return `v${mDot[1]}.${mDot[2]}.${mDot[3]}`;
	const mCmp = VERSION_COMPACT_RE.exec(s);
	if (mCmp) return `v${mCmp[1]}.${mCmp[2]}.${mCmp[3]}`;
	return null;
}

/** Normalizes any raw branch or item key identically to loop.mjs and git hooks. */
export function normalizeBuildKey(raw, fallback = 'build') {
	const slug = String(raw || '')
		.replace(/[^A-Za-z0-9._-]+/g, '-')
		.replace(/\.{2,}/g, '.')
		.replace(/^-+/, '')
		.slice(0, 64)
		.replace(/-+$/, '');
	if (slug && /^[A-Za-z0-9._-]{1,64}$/.test(slug) && !slug.includes('..') && !slug.startsWith('-') && !['.', '..', '__proto__', 'constructor', 'prototype'].includes(slug)) {
		return slug;
	}
	return fallback;
}

/**
 * Deterministically links hook keys with loop and tag/release keys so one build never splits into two partial buckets:
 * 1. Explicit branch link written by loop.mjs S0 when a custom --build-key differs from the feature branch slug
 *    (detail: 'loop start branch:<branchSlug>').
 * 2. Fallback prefix link between a branch-prefixed hook key (e.g. feat-v2.6.2) and its bare item key (v2.6.2).
 * 3. Release tag/version link between a bare semver key (e.g. v2.6.1) and its unique branch key (feat-v261-gate-hygiene).
 */
function buildKeyAliasMap(buildStageRows, explicitRows = []) {
	const keys = new Set();
	const aliases = new Map();
	const explicitTargets = new Set();
	for (const r of explicitRows) {
		if (!r || !r.buildKey) continue;
		keys.add(normalizeBuildKey(r.buildKey));
	}
	for (const r of buildStageRows) {
		const raw = r.buildKey || r.build;
		if (!raw) continue;
		const norm = normalizeBuildKey(raw);
		keys.add(norm);
		const stage = String(r.stage || '').toLowerCase();
		const detail = typeof r.detail === 'string' ? r.detail.trim() : '';
		if (stage === 's0' && detail) {
			const m = LOOP_START_BRANCH_RE.exec(detail);
			if (m) {
				const branchSlug = normalizeBuildKey(m[1], '');
				if (branchSlug && branchSlug !== norm && !NON_BUILD_KEYS.has(branchSlug.toLowerCase()) && !NON_BUILD_KEYS.has(norm.toLowerCase())) {
					aliases.set(branchSlug, norm);
					explicitTargets.add(norm);
				}
			}
		}
	}
	for (const k of keys) {
		if (aliases.has(k) || explicitTargets.has(k) || NON_BUILD_KEYS.has(k.toLowerCase())) continue;
		const stripped = k.replace(BRANCH_PREFIX_RE, '');
		if (stripped && stripped !== k && keys.has(stripped) && !NON_BUILD_KEYS.has(stripped.toLowerCase()) && !aliases.has(stripped) && !explicitTargets.has(stripped)) {
			// Unify bare item key onto the branch-slug key so hook + loop rows share one canonical bucket.
			aliases.set(stripped, k);
		}
	}
	for (const k of keys) {
		if (aliases.has(k) || explicitTargets.has(k) || !SEMVER_BARE_RE.test(k)) continue;
		const ver = k.toLowerCase();
		const matches = [...keys].filter((other) => (
			other !== k
			&& !NON_BUILD_KEYS.has(other.toLowerCase())
			&& BRANCH_PREFIX_RE.test(other)
			&& extractVersionToken(other) === ver
		));
		if (matches.length === 1) {
			aliases.set(k, matches[0]);
		} else if (matches.length > 1) {
			const featMatches = matches.filter((m) => /^feat-/i.test(m));
			if (featMatches.length === 1) aliases.set(k, featMatches[0]);
		}
	}
	return aliases;
}

/** Maps a numeric score [0..100] to its letter grade A+..F. Throws on invalid score. */
export function scoreToGrade(score) {
	if (typeof score !== 'number' || !Number.isFinite(score) || score < 0 || score > 100) {
		throw new Error(`invalid stage score: ${JSON.stringify(score)}`);
	}
	const s = Math.round(score);
	for (const [min, grade] of SCORE_BANDS) {
		if (s >= min) return grade;
	}
	return 'F';
}

function gradeStatusOf(grade, isActive = false) {
	if (grade === null || grade === undefined) return isActive ? 'active' : 'idle';
	if (['A+', 'A', 'A-', 'B+', 'B', 'B-'].includes(grade)) return 'ok';
	if (['C+', 'C', 'C-'].includes(grade)) return 'warn';
	return 'bad';
}

/**
 * Deterministic per-stage calculator.
 *
 * Args:
 *     metrics: { stage, durMin, files, units, pushes }
 *
 * Returns:
 *     { stage, score, grade, durMin, files, units, pushes, penalties }
 */
export function gradeStage(metrics) {
	if (!metrics || typeof metrics !== 'object' || Array.isArray(metrics)) {
		throw new Error('stage metrics must be an object');
	}
	const { stage, durMin, files = 0, units = 0, pushes = 0 } = metrics;
	if (!STAGE_ORDER.includes(stage)) {
		throw new Error(`stage must be one of ${STAGE_ORDER.join(', ')}`);
	}
	if (typeof durMin !== 'number' || !Number.isFinite(durMin) || durMin < 0 || durMin > 100000) {
		throw new Error('durMin must be a finite number in [0, 100000]');
	}
	if (!Number.isInteger(files) || files < 0) throw new Error('files must be a non-negative integer');
	if (!Number.isInteger(units) || units < 0) throw new Error('units must be a non-negative integer');
	if (!Number.isInteger(pushes) || pushes < 0) throw new Error('pushes must be a non-negative integer');

	const r = STAGE_GRADE_RUBRIC[stage];
	let durPenalty = 0;
	let pushPenalty = 0;

	if (stage === 'Build') {
		if (units > 0) {
			const minPerUnit = durMin / units;
			if (minPerUnit > r.targetMinPerUnit) {
				durPenalty = Math.min(r.maxPacePenalty, (minPerUnit - r.targetMinPerUnit) * r.pacePenaltyPerMin);
			}
		} else if (files > 0) {
			const minPerFile = durMin / files;
			if (minPerFile > r.targetMinPerFileWhenZeroUnits) {
				durPenalty = Math.min(r.maxFilePenalty, (minPerFile - r.targetMinPerFileWhenZeroUnits) * r.filePenaltyPerMin);
			}
		}
		pushPenalty = Math.min(r.maxPushPenalty, Math.max(0, pushes - r.freePushes) * r.pushPenaltyEach);
	} else if (stage === 'Sweep') {
		const budget = Math.max(r.minBudgetMin, units * r.minPerUnitBudget);
		if (durMin > budget) {
			durPenalty = Math.min(r.maxDurPenalty, (durMin - budget) * r.durPenaltyPerMin);
		}
		pushPenalty = Math.min(r.maxPushPenalty, Math.max(0, pushes - r.freePushes) * r.pushPenaltyEach);
	} else if (stage === 'CI') {
		const budget = Math.max(r.minBudgetMin, units * r.minPerUnitBudget);
		if (durMin > budget) {
			durPenalty = Math.min(r.maxDurPenalty, (durMin - budget) * r.durPenaltyPerMin);
		}
		pushPenalty = Math.min(r.maxPushPenalty, Math.max(0, pushes - r.freePushes) * r.pushPenaltyEach);
	} else if (stage === 'Release') {
		if (durMin > r.budgetMin) {
			durPenalty = Math.min(r.maxDurPenalty, (durMin - r.budgetMin) * r.durPenaltyPerMin);
		}
		pushPenalty = Math.min(r.maxPushPenalty, Math.max(0, pushes - r.freePushes) * r.pushPenaltyEach);
	}

	const score = clamp(Math.round(100 - durPenalty - pushPenalty), 0, 100);
	const grade = scoreToGrade(score);
	return {
		stage,
		score,
		grade,
		durMin: round1(durMin),
		files,
		units,
		pushes,
		penalties: {
			dur: round1(durPenalty),
			push: round1(pushPenalty),
		},
	};
}

/**
 * Resolves the split target ('80/20' | '85/15' | '90/10') from explicit arg or repo kit.config.json.
 * Fails closed on unknown target or symlinked kit.config.json.
 */
export function resolveSplitTarget({ target, repoRoot } = {}) {
	if (target !== undefined && target !== null) {
		if (!Object.hasOwn(SPLIT_TARGETS, target)) {
			throw new Error(`INVALID_SPLIT_TARGET: expected one of ${STAGE_GRADE_SPLIT_TARGETS.join(', ')}`);
		}
		return target;
	}
	if (typeof repoRoot === 'string' && repoRoot !== '') {
		const cfgPath = path.join(repoRoot, 'kit.config.json');
		if (hasSymlinkAncestor(cfgPath, repoRoot)) {
			throw Object.assign(new Error(`kit.config.json traverses symlink: ${cfgPath}`), {
				code: 'SYMLINK_REJECTED',
				hookFault: true,
				exitCode: 2,
			});
		}
		if (fs.existsSync(cfgPath)) {
			const st = fs.lstatSync(cfgPath);
			if (st.isSymbolicLink() || !st.isFile()) {
				throw Object.assign(new Error(`kit.config.json is a symlink or non-file: ${cfgPath}`), {
					code: 'SYMLINK_REJECTED',
					hookFault: true,
					exitCode: 2,
				});
			}
			const parsed = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
			const configured = parsed && parsed.scorecard && parsed.scorecard.splitTarget;
			if (configured !== undefined) {
				if (!Object.hasOwn(SPLIT_TARGETS, configured)) {
					throw new Error(`INVALID_SPLIT_TARGET in kit.config.json: ${JSON.stringify(configured)}`);
				}
				return configured;
			}
		}
	}
	return DEFAULT_SPLIT_TARGET;
}

/**
 * Computes Build vs Wrap-Up (Sweep + CI + Release) % time split against target.
 * When opts.complete === false (partial build with pending/active stages), met is null (never falsely true mid-build).
 */
export function computeTimeSplit(stageDurations = {}, target = DEFAULT_SPLIT_TARGET, opts = {}) {
	const resolvedTarget = resolveSplitTarget({ target });
	const spec = SPLIT_TARGETS[resolvedTarget];
	const complete = opts.complete !== false;
	const readMin = (name) => {
		const v = stageDurations && stageDurations[name];
		if (v === undefined || v === null) return 0;
		if (typeof v !== 'number' || !Number.isFinite(v) || v < 0) {
			throw new Error(`invalid duration for ${name}`);
		}
		return v;
	};
	const buildMin = round1(readMin('Build'));
	const wrapUpMin = round1(readMin('Sweep') + readMin('CI') + readMin('Release'));
	const totalMin = round1(buildMin + wrapUpMin);
	if (totalMin <= 0) {
		return {
			target: spec.id,
			targetBuildPct: spec.buildMinPct,
			targetWrapPct: spec.wrapMaxPct,
			buildMin: 0,
			wrapUpMin: 0,
			totalMin: 0,
			buildPct: null,
			wrapUpPct: null,
			complete,
			met: null,
			deltaPp: null,
		};
	}
	const buildPct = round1((buildMin / totalMin) * 100);
	const wrapUpPct = round1(100 - buildPct);
	const met = complete ? (buildPct >= spec.buildMinPct && wrapUpPct <= spec.wrapMaxPct) : null;
	const deltaPp = round1(buildPct - spec.buildMinPct);
	return {
		target: spec.id,
		targetBuildPct: spec.buildMinPct,
		targetWrapPct: spec.wrapMaxPct,
		buildMin,
		wrapUpMin,
		totalMin,
		buildPct,
		wrapUpPct,
		complete,
		met,
		deltaPp,
	};
}

function assertSafeCommonFile(common, fileName) {
	if (typeof common !== 'string' || common.trim() === '') {
		throw new Error('common directory must be a non-empty string');
	}
	let commonSt;
	try {
		commonSt = fs.lstatSync(common);
	} catch (e) {
		if (e && e.code === 'ENOENT') throw new Error(`common directory does not exist: ${common}`);
		throw e;
	}
	if (commonSt.isSymbolicLink() || !commonSt.isDirectory()) {
		throw Object.assign(new Error(`common directory is a symlink or non-directory: ${common}`), {
			code: 'SYMLINK_REJECTED',
			hookFault: true,
			exitCode: 2,
		});
	}
	const targetFile = path.join(common, fileName);
	if (hasSymlinkAncestor(targetFile, common)) {
		throw Object.assign(new Error(`${fileName} traverses a symlink: ${targetFile}`), {
			code: 'SYMLINK_REJECTED',
			hookFault: true,
			exitCode: 2,
		});
	}
	try {
		const st = fs.lstatSync(targetFile);
		if (st.isSymbolicLink() || !st.isFile()) {
			throw Object.assign(new Error(`${fileName} is a symlink or non-file: ${targetFile}`), {
				code: 'SYMLINK_REJECTED',
				hookFault: true,
				exitCode: 2,
			});
		}
	} catch (e) {
		if (!e || e.code !== 'ENOENT') throw e;
	}
	return targetFile;
}

/**
 * Fail-closed symlink/junction refusal for <common>/kit-events.jsonl.
 * Throws { code: 'SYMLINK_REJECTED', hookFault: true, exitCode: 2 }.
 */
export function assertSafeEventsPath(common) {
	return assertSafeCommonFile(common, EVENTS_FILE);
}

/**
 * Read-only ingestion of <common>/kit-push.log (format: "<iso> <how> <ref> <sha>").
 * Fails closed on symlinks; skips malformed lines and zero-SHA delete entries.
 */
export function readPushLogRows(common) {
	const pushFile = assertSafeCommonFile(common, PUSH_LOG_FILE);
	let raw = '';
	try {
		raw = fs.readFileSync(pushFile, 'utf8');
	} catch (e) {
		if (e && e.code === 'ENOENT') return [];
		throw e;
	}
	const out = [];
	for (const line of raw.split(/\r?\n/)) {
		const parts = line.trim().split(/\s+/);
		if (parts.length < 4) continue;
		const [at, , ref, sha] = parts;
		if (!Number.isFinite(tsMs(at))) continue;
		if (!SHA40_RE.test(sha) || ZERO_SHA_RE.test(sha)) continue;
		if (ref.startsWith('refs/heads/')) {
			const bk = normalizeBuildKey(ref.slice('refs/heads/'.length), '');
			if (!bk) continue;
			out.push({
				kind: 'build-stage',
				buildKey: bk,
				stage: 'pre-push',
				src: 'pre-push',
				head: sha.toLowerCase(),
				detail: 'pass',
				at,
			});
		} else if (ref.startsWith('refs/tags/')) {
			const bk = normalizeBuildKey(ref.slice('refs/tags/'.length), '');
			if (!bk) continue;
			out.push({
				kind: 'build-stage',
				buildKey: bk,
				stage: 'tag',
				src: 'pre-push',
				head: sha.toLowerCase(),
				detail: 'pass',
				at,
			});
		}
	}
	return out;
}

function isGitCommonDir(common) {
	try {
		return fs.existsSync(path.join(common, 'HEAD'))
			|| fs.existsSync(path.join(common, 'refs'))
			|| fs.existsSync(path.join(common, 'packed-refs'));
	} catch {
		return false;
	}
}

/**
 * Read-only fallback resolving Release boundaries (squash-merge commit timestamp -> CI close / Release start,
 * annotated tag timestamp -> Release close) from injected opts.releaseBoundaries or git refs/tags/<version>.
 */
function resolveReleaseBoundary(common, buildKey, opts = {}) {
	if (opts.releaseBoundaries === false) return null;
	const version = extractVersionToken(buildKey);
	if (typeof opts.releaseBoundaries === 'function') {
		const res = opts.releaseBoundaries(buildKey, { version, common, repoRoot: opts.repoRoot });
		return res && typeof res === 'object' ? res : null;
	}
	if (opts.releaseBoundaries && typeof opts.releaseBoundaries === 'object') {
		if (Object.hasOwn(opts.releaseBoundaries, buildKey)) return opts.releaseBoundaries[buildKey];
		if (version && Object.hasOwn(opts.releaseBoundaries, version)) return opts.releaseBoundaries[version];
		return null;
	}
	if (!version || !isGitCommonDir(common)) return null;
	// Route bare-name git launches through safe-spawn.cjs (keeps SAFE_CWD, NO_PROGRAMS, gitEnv, no-textconv; passes scripts/spawn-check.mjs).
	const gitReadArgs = (subArgs) => ['--git-dir', common, ...safeSpawn.NO_PROGRAMS, ...safeSpawn.gitArgs(['-c', 'core.hooksPath=/dev/null', ...subArgs])];
	const gitOpts = { encoding: 'utf8', timeout: 3000, env: safeSpawn.gitEnv() };
	const refRes = safeSpawn.tool(
		'git',
		gitReadArgs(['for-each-ref', '--format=%(objecttype)%09%(objectname)%09%(*objectname)%09%(taggerdate:iso-strict)%09%(creatordate:iso-strict)', `refs/tags/${version}`]),
		gitOpts,
	);
	if (refRes.status !== 0) return null;
	const line = String(refRes.stdout || '').trim().split(/\r?\n/)[0];
	if (!line) return null;
	const [objType, objSha, derefSha, taggerDate, creatorDate] = line.split('\t');
	const targetCommit = objType === 'tag' && SHA40_RE.test(derefSha || '') ? derefSha : (SHA40_RE.test(objSha || '') ? objSha : '');
	const tagAt = (taggerDate && Number.isFinite(tsMs(taggerDate))) ? taggerDate : ((creatorDate && Number.isFinite(tsMs(creatorDate))) ? creatorDate : null);
	let mergeAt = null;
	if (targetCommit) {
		const showRes = safeSpawn.tool(
			'git',
			gitReadArgs(['show', '-s', '--format=%cI', targetCommit]),
			gitOpts,
		);
		if (showRes.status === 0) {
			const cDate = String(showRes.stdout || '').trim();
			if (Number.isFinite(tsMs(cDate))) mergeAt = cDate;
		}
	}
	if (!mergeAt && !tagAt) return null;
	return { mergeAt, tagAt, ...(targetCommit ? { head: targetCommit } : {}) };
}

/**
 * Maps a mechanical build-stage row (from .githooks/commit-msg, .githooks/pre-push,
 * approve.mjs, loop.mjs, flow-check.mjs, unit-lock.mjs, unit-check.mjs, plan-check.mjs, board.mjs, kit.mjs)
 * to its canonical Scorecard phase (Build | Sweep | CI | Release).
 */
export function classifyBuildStageRow(row) {
	if (!row || typeof row !== 'object' || row.kind !== 'build-stage') return null;
	const stage = String(row.stage || '').toLowerCase();
	const src = String(row.src || '').toLowerCase();
	const detail = String(row.detail || '').toLowerCase();
	const isDoneDetail = detail === 'loop done' || detail === 'pass' || detail === 'done';

	// P1-A: Classify by real bounds.json step name and hook stage FIRST (never map every detail === 'loop done' to Release).
	if (
		stage === 'merge'
		|| stage === 'tag'
		|| stage === 'release'
		|| stage === 'install'
		|| stage === 'verify'
		|| stage === 'closeout'
		|| stage === 'ship'
		|| src === 'release'
	) {
		const isPrePush = src === 'pre-push';
		const isFailedPush = isPrePush && (detail === 'fail' || detail.startsWith('fail:'));
		const isPush = isPrePush && !isFailedPush;
		return {
			phase: 'Release',
			isPrePush,
			isFailedPush,
			isPush,
			isUnitClose: false,
			unitId: null,
			stayInWrapUp: false,
			stayInRelease: isPrePush,
			isDashboardOpen: false,
			isLoopStart: false,
			opensCiAfterSweep: false,
			closesPhase: ((stage === 'release' || stage === 'closeout' || stage === 'ship' || src === 'release') && isDoneDetail)
				|| (stage === 'release' && src === 'closeout-cue'),
		};
	}
	if (
		stage === 'pr'
		|| stage === 'ci'
		|| stage.startsWith('ci-')
		|| stage === 'pre-push'
		|| src === 'pre-push'
		|| src === 'ci'
	) {
		const isPrePush = stage === 'pre-push' || src === 'pre-push';
		// P2-F: project/.githooks/pre-push:168 emits detail:'fail:<snag_stage>' when refused; never count failed pushes.
		const isFailedPush = isPrePush && (detail === 'fail' || detail.startsWith('fail:'));
		const isPush = isPrePush && !isFailedPush;
		return {
			phase: 'CI',
			isPrePush,
			isFailedPush,
			isPush,
			isUnitClose: false,
			unitId: null,
			stayInWrapUp: false,
			stayInRelease: isPrePush,
			isDashboardOpen: false,
			isLoopStart: false,
			opensCiAfterSweep: false,
			closesPhase: stage === 'ci-pass' || stage === 'ci-done' || (stage === 'ci' && isDoneDetail),
		};
	}
	if (stage === 'sweep' || stage.startsWith('sweep-') || src === 'sweep') {
		// P2-D: approve.mjs emits stage:'sweep' (detail:'pass'|'hold') on contract approval (start of Sweep)
		// and stage:'sweep-outcome' (detail:'pass'|'hold') when the sweep ends; loop.mjs emits stage:'sweep' detail:'loop done'.
		const closesSweep = (stage === 'sweep-outcome' && (detail === 'pass' || detail === 'done'))
			|| (stage === 'sweep' && detail === 'loop done')
			|| stage === 'sweep-done';
		return {
			phase: 'Sweep',
			isPrePush: false,
			isFailedPush: false,
			isPush: false,
			isUnitClose: false,
			unitId: null,
			stayInWrapUp: false,
			stayInRelease: false,
			isDashboardOpen: false,
			isLoopStart: false,
			opensCiAfterSweep: false,
			closesPhase: closesSweep,
		};
	}
	if (
		stage === 'proof'
		|| stage === 'design'
		|| stage === 'build'
		|| stage === 'build-start'
		|| stage === 'build-done'
		|| stage === 's0'
		|| stage === 'commit-msg'
		|| stage === 'name-check'
		|| stage === 'unit-lock'
		|| stage === 'unit-check'
		|| stage === 'unit-close'
		|| stage === 'plan-check'
		|| src === 'wave0'
		|| src === 'open'
		|| src === 'unit'
		|| src === 'commit-msg'
		|| src === 'name-check'
	) {
		const isUnitClose = stage === 'unit-close';
		const unitId = isUnitClose ? (String(row.detail || '').trim() || `u@${row.at}`) : null;
		const isDashboardOpen = src === 'open' || (stage === 's0' && detail === 'dashboard open');
		const isLoopStart = !isDashboardOpen && (stage === 's0' || stage === 'build-start') && detail.startsWith('loop start');
		const opensCiAfterSweep = stage === 'commit-msg' || stage === 'unit-check' || src === 'commit-msg';
		const stayInWrapUp = isDashboardOpen
			|| stage === 's0'
			|| stage === 'commit-msg'
			|| stage === 'unit-check'
			|| stage === 'name-check'
			|| stage === 'unit-lock'
			|| stage === 'unit-close'
			|| src === 'commit-msg'
			|| src === 'name-check';
		return {
			phase: 'Build',
			isPrePush: false,
			isFailedPush: false,
			isPush: false,
			isUnitClose,
			unitId,
			stayInWrapUp,
			stayInRelease: false,
			isDashboardOpen,
			isLoopStart,
			opensCiAfterSweep,
			closesPhase: stage === 'build-done' || (stage === 'build' && isDoneDetail),
		};
	}
	return null;
}

/**
 * Mechanically derives per-stage durations, pushes, unit counts, active/complete status, and grades
 * from raw build-stage events for a single buildKey (sorted by numeric Date.parse(at)).
 * Retries/returns accumulate duration and pushes; wrap-up fix commits and dashboard opens never switch back to Build.
 */
export function deriveStagesFromBuildStageRows(rows) {
	const sorted = rows
		.filter((r) => r && r.kind === 'build-stage' && Number.isFinite(tsMs(r.at)))
		.map((r, idx) => ({ row: r, ms: tsMs(r.at), idx }))
		.sort((a, b) => (a.ms !== b.ms ? a.ms - b.ms : a.idx - b.idx));

	// P2-G: Detect loop runs so mid-build sweeps and pre-loop-start pushes do not latch wrap-up early.
	const hasLoopRun = sorted.some(({ row }) => {
		const d = String(row.detail || '').toLowerCase();
		return d.startsWith('loop start') || d === 'loop done';
	});

	const acc = new Map();
	const ensure = (phase) => {
		if (!acc.has(phase)) {
			acc.set(phase, {
				stage: phase,
				status: 'pending',
				durMs: 0,
				pushes: 0,
				files: 0,
				units: 0,
				at: null,
				atMs: -Infinity,
				head: null,
				attempts: 0,
				source: 'derived',
			});
		}
		return acc.get(phase);
	};

	const unitSet = new Set();
	let openSpan = null; // { phase, startMs, lastMs }
	let lastBoundaryMs = null;
	let buildClosed = false;
	let inWrapUp = false;
	let inRelease = false;

	const closeSpanAt = (endMs, endAt, endHead) => {
		if (!openSpan) return;
		const rec = ensure(openSpan.phase);
		const delta = Math.max(0, endMs - openSpan.startMs);
		rec.durMs += delta;
		rec.status = 'complete';
		if (endMs >= rec.atMs) {
			rec.atMs = endMs;
			rec.at = endAt;
			if (endHead) rec.head = endHead;
		}
		lastBoundaryMs = endMs;
		openSpan = null;
	};

	for (const { row, ms } of sorted) {
		const cls = classifyBuildStageRow(row);
		if (!cls) continue;
		if (cls.isUnitClose && cls.unitId) unitSet.add(cls.unitId);

		// P2-B: Opening the dashboard (S0 / src:'open') never switches phase or reopens a started/completed build.
		if (cls.isDashboardOpen && acc.size > 0) {
			if (openSpan) {
				openSpan.lastMs = Math.max(openSpan.lastMs, ms);
				const cur = ensure(openSpan.phase);
				if (ms >= cur.atMs) {
					cur.atMs = ms;
					cur.at = row.at;
					if (row.head) cur.head = row.head;
				}
			}
			continue;
		}

		// P2-G: A Build-phase loop start can reopen Build (e.g. after a pre-loop-start push).
		if (cls.isLoopStart && cls.phase === 'Build') {
			inWrapUp = false;
			buildClosed = false;
			inRelease = false;
		}

		// P2-B & P1-C: Once in Sweep, CI, or Release, fix commits (commit-msg, unit-check, name-check) stay in wrap-up;
		// when Sweep is complete with no open span, the first post-Sweep commit-msg/unit-check opens CI.
		if (inWrapUp && cls.stayInWrapUp && !cls.isLoopStart) {
			if (openSpan) {
				openSpan.lastMs = Math.max(openSpan.lastMs, ms);
				const cur = ensure(openSpan.phase);
				if (ms >= cur.atMs) {
					cur.atMs = ms;
					cur.at = row.at;
					if (row.head) cur.head = row.head;
				}
				continue;
			}
			if (!inRelease && cls.opensCiAfterSweep && acc.get('Sweep')?.status === 'complete') {
				const rec = ensure('CI');
				const startMs = (lastBoundaryMs !== null && lastBoundaryMs <= ms) ? lastBoundaryMs : ms;
				openSpan = { phase: 'CI', startMs, lastMs: ms };
				lastBoundaryMs = null;
				rec.attempts += 1;
				rec.status = 'active';
				if (ms >= rec.atMs) {
					rec.atMs = ms;
					rec.at = row.at;
					if (row.head) rec.head = row.head;
				}
			}
			continue;
		}

		// During an active mid-build Sweep (hasLoopRun && !buildClosed), keep fix commits inside the open Sweep span.
		if (!inWrapUp && openSpan && openSpan.phase !== 'Build' && cls.stayInWrapUp && !cls.isLoopStart) {
			openSpan.lastMs = Math.max(openSpan.lastMs, ms);
			const cur = ensure(openSpan.phase);
			if (ms >= cur.atMs) {
				cur.atMs = ms;
				cur.at = row.at;
				if (row.head) cur.head = row.head;
			}
			continue;
		}

		// P1-B, P1-C, P2-F: Count pre-push as a Build push until the build step is done (never flip sticky inWrapUp early);
		// tag pushes (cls.phase === 'Release') stay in Release.
		let effectivePhase = cls.phase;
		if (cls.isPrePush && cls.phase !== 'Release') {
			if (inRelease) {
				effectivePhase = 'Release';
			} else if (acc.has('Build') && !buildClosed && !inWrapUp) {
				effectivePhase = 'Build';
			} else if (cls.isFailedPush && openSpan) {
				effectivePhase = openSpan.phase;
			} else {
				effectivePhase = 'CI';
			}
		} else if (cls.isPrePush && cls.phase === 'Release' && cls.isFailedPush && openSpan) {
			effectivePhase = openSpan.phase;
		}

		if (effectivePhase !== 'Build') {
			if (!hasLoopRun || buildClosed) {
				inWrapUp = true;
				buildClosed = true;
			}
		}
		if (effectivePhase === 'Release') {
			inRelease = true;
			inWrapUp = true;
			buildClosed = true;
		}

		if (openSpan && openSpan.phase !== effectivePhase) {
			closeSpanAt(ms, row.at, row.head || null);
		}

		const rec = ensure(effectivePhase);
		if (!openSpan) {
			const startMs = (lastBoundaryMs !== null && lastBoundaryMs <= ms) ? lastBoundaryMs : ms;
			openSpan = { phase: effectivePhase, startMs, lastMs: ms };
			lastBoundaryMs = null;
			rec.attempts += 1;
			rec.status = 'active';
		} else {
			openSpan.lastMs = Math.max(openSpan.lastMs, ms);
		}
		if (cls.isPush) rec.pushes += 1;
		if (ms >= rec.atMs) {
			rec.atMs = ms;
			rec.at = row.at;
			if (row.head) rec.head = row.head;
		}
		if (cls.closesPhase) {
			closeSpanAt(ms, row.at, row.head || null);
			if (effectivePhase === 'Build') {
				buildClosed = true;
				inWrapUp = true;
			}
		}
	}

	// If a span is still open, record its elapsed time up to its last observed event and keep it active.
	if (openSpan) {
		const rec = ensure(openSpan.phase);
		rec.durMs += Math.max(0, openSpan.lastMs - openSpan.startMs);
		rec.status = 'active';
	}

	const totalUnits = unitSet.size;
	const out = new Map();
	for (const [phase, rec] of acc.entries()) {
		const durMin = round1(rec.durMs / 60000);
		const graded = gradeStage({
			stage: phase,
			durMin,
			files: rec.files,
			units: totalUnits,
			pushes: rec.pushes,
		});
		out.set(phase, {
			stage: phase,
			status: rec.status,
			grade: graded.grade,
			score: graded.score,
			durMin: graded.durMin,
			files: rec.files,
			units: totalUnits,
			pushes: rec.pushes,
			at: rec.at,
			atMs: rec.atMs,
			head: rec.head,
			attempts: rec.attempts,
			source: 'derived',
		});
	}
	return out;
}

/**
 * Builds and fail-closed validates a <= 400 B ASCII stage-grade event row.
 * Zero free-text fields -> zero raw secrets or prompts can enter the stream.
 * Split percentages (buildPct/wrapPct) are never stored on rows; readStageScorecard always derives them from durations.
 */
export function buildStageGradeEvent(input, opts = {}) {
	if (!input || typeof input !== 'object' || Array.isArray(input)) {
		throw new Error('stage-grade input must be an object');
	}
	if (input.buildPct !== undefined || input.wrapPct !== undefined) {
		throw new Error('buildPct/wrapPct are derived from durations and cannot be supplied on stage-grade rows');
	}
	const splitTarget = resolveSplitTarget({ target: input.splitTarget, repoRoot: opts.repoRoot });
	const state = input.state === undefined ? 'complete' : input.state;
	if (state !== 'start' && state !== 'complete') {
		throw new Error('state must be start or complete');
	}
	const durMin = input.durMin !== undefined ? input.durMin : 0;
	const files = input.files ?? 0;
	const units = input.units ?? 0;
	const pushes = input.pushes ?? 0;

	let row;
	if (state === 'start') {
		row = {
			v: STAGE_GRADE_SCHEMA_VERSION,
			schemaVersion: STAGE_GRADE_SCHEMA_VERSION,
			kind: 'stage-grade',
			stream: 'scorecard',
			at: input.at !== undefined ? input.at : new Date().toISOString(),
			buildKey: input.buildKey,
			stage: input.stage,
			state: 'start',
			grade: null,
			score: null,
			durMin: round1(durMin),
			files,
			units,
			pushes,
			splitTarget,
		};
	} else {
		const graded = gradeStage({ stage: input.stage, durMin, files, units, pushes });
		row = {
			v: STAGE_GRADE_SCHEMA_VERSION,
			schemaVersion: STAGE_GRADE_SCHEMA_VERSION,
			kind: 'stage-grade',
			stream: 'scorecard',
			at: input.at !== undefined ? input.at : new Date().toISOString(),
			buildKey: input.buildKey,
			stage: graded.stage,
			state: 'complete',
			grade: graded.grade,
			score: graded.score,
			durMin: graded.durMin,
			files: graded.files,
			units: graded.units,
			pushes: graded.pushes,
			splitTarget,
		};
	}
	if (input.head !== undefined) row.head = input.head;
	const verdict = validateStageGradeEvent(row);
	if (!verdict.ok) {
		throw new Error(`stage-grade event refused: ${verdict.errors.join('; ')}`);
	}
	return row;
}

/**
 * Emits one validated stage-grade row to <common>/kit-events.jsonl.
 * Symlink refusal runs first (fail-closed exitCode 2, hookFault true).
 */
export function emitStageGrade(common, input, opts = {}) {
	assertSafeEventsPath(common);
	const row = buildStageGradeEvent(input, opts);
	if (opts.bestEffort === true) {
		return appendEventBestEffort(common, row, { env: opts.env, tries: opts.tries, _append: opts._append });
	}
	const written = appendEvent(common, row);
	return { ok: true, row: written };
}

function collectBuildBuckets(common, opts = {}) {
	const eventsFile = assertSafeEventsPath(common);
	let raw = '';
	try {
		raw = fs.readFileSync(eventsFile, 'utf8');
	} catch (e) {
		if (!e || e.code !== 'ENOENT') throw e;
	}

	const rawExplicit = [];
	const rawBuildStages = [];
	const metricRows = [];
	let skippedMalformed = 0;

	for (const line of raw.split(/\r?\n/)) {
		if (!line.trim()) continue;
		let parsed;
		try {
			parsed = JSON.parse(line);
		} catch {
			skippedMalformed += 1;
			continue;
		}
		if (!parsed || typeof parsed !== 'object') continue;
		if (parsed.kind === 'stage-grade') {
			if (!validateStageGradeEvent(parsed).ok) {
				skippedMalformed += 1;
				continue;
			}
			rawExplicit.push(parsed);
		} else if (parsed.kind === 'build-stage') {
			if (!validateEvent(parsed).ok) continue;
			const bk = parsed.buildKey || parsed.build;
			if (!bk) continue;
			if (!classifyBuildStageRow(parsed)) continue;
			rawBuildStages.push(parsed);
		} else if (validateEvent(parsed).ok) {
			metricRows.push(parsed);
		}
	}

	const aliases = buildKeyAliasMap(rawBuildStages, rawExplicit);
	const canonicalKey = (k) => {
		const norm = normalizeBuildKey(k);
		return aliases.get(norm) || norm;
	};

	const byBuild = new Map();
	const buildOrder = [];
	const ensureBucket = (bk, at, ms) => {
		if (!byBuild.has(bk)) {
			byBuild.set(bk, { explicit: [], buildStages: [], lastAt: at, lastAtMs: ms });
			buildOrder.push(bk);
		}
		const bucket = byBuild.get(bk);
		if (ms >= bucket.lastAtMs) {
			bucket.lastAtMs = ms;
			bucket.lastAt = at;
		}
		return bucket;
	};

	for (const row of rawExplicit) {
		const ms = tsMs(row.at);
		ensureBucket(canonicalKey(row.buildKey), row.at, ms).explicit.push(row);
	}
	for (const row of rawBuildStages) {
		const ms = tsMs(row.at);
		ensureBucket(canonicalKey(row.buildKey || row.build), row.at, ms).buildStages.push(row);
	}

	// P1-C: Optionally ingest matching-branch rows from <common>/kit-push.log (RO, deduped against kit-events.jsonl).
	if (opts.includePushLog !== false) {
		const pushRows = readPushLogRows(common);
		const resolveMatchingBucket = (rawKey) => {
			const cand = canonicalKey(rawKey);
			if (byBuild.has(cand)) return cand;
			if (SEMVER_BARE_RE.test(cand)) {
				const ver = cand.toLowerCase();
				const matches = buildOrder.filter((bk) => (
					!NON_BUILD_KEYS.has(bk.toLowerCase())
					&& BRANCH_PREFIX_RE.test(bk)
					&& extractVersionToken(bk) === ver
				));
				if (matches.length === 1) return matches[0];
				const featMatches = matches.filter((m) => /^feat-/i.test(m));
				if (featMatches.length === 1) return featMatches[0];
			}
			return null;
		};
		for (const pRow of pushRows) {
			const bk = resolveMatchingBucket(pRow.buildKey);
			if (!bk) continue;
			const bucket = byBuild.get(bk);
			const pMs = tsMs(pRow.at);
			const isDup = bucket.buildStages.some((ev) => {
				const st = String(ev.stage || '').toLowerCase();
				if (st !== 'pre-push' && st !== 'tag') return false;
				const det = String(ev.detail || '').toLowerCase();
				if (det === 'fail' || det.startsWith('fail:')) return false;
				const evMs = tsMs(ev.at);
				if (!Number.isFinite(evMs)) return false;
				if (ev.head && pRow.head) {
					return ev.head.toLowerCase() === pRow.head.toLowerCase() && Math.abs(evMs - pMs) <= 60000;
				}
				return Math.abs(evMs - pMs) <= 10000;
			});
			if (isDup) continue;
			bucket.buildStages.push({ ...pRow, buildKey: bk });
			if (pMs >= bucket.lastAtMs) {
				bucket.lastAtMs = pMs;
				bucket.lastAt = pRow.at;
			}
		}
	}

	// P1-C: Fallback Release boundary (squash-merge commit -> CI close/Release start, annotated tag -> Release close)
	// when no live stage:'release' close event is present.
	if (opts.releaseBoundaries !== false) {
		for (const bk of buildOrder) {
			if (NON_BUILD_KEYS.has(bk.toLowerCase())) continue;
			const bucket = byBuild.get(bk);
			if (!bucket.buildStages.length) continue;
			let earliestMs = Infinity;
			let hasLiveReleaseClose = false;
			let hasLiveReleaseStart = false;
			let earliestLiveReleaseMs = Infinity;
			for (const r of bucket.buildStages) {
				const ms = tsMs(r.at);
				if (Number.isFinite(ms) && ms < earliestMs) earliestMs = ms;
				const cls = classifyBuildStageRow(r);
				if (cls && cls.phase === 'Release') {
					const st = String(r.stage || '').toLowerCase();
					if (st === 'merge' || st === 'tag') hasLiveReleaseStart = true;
					if (cls.closesPhase) hasLiveReleaseClose = true;
					if (Number.isFinite(ms) && ms < earliestLiveReleaseMs) earliestLiveReleaseMs = ms;
				}
			}
			if (!Number.isFinite(earliestMs)) continue;
			if (hasLiveReleaseClose && hasLiveReleaseStart) continue;
			const boundary = resolveReleaseBoundary(common, bk, opts);
			if (!boundary) continue;
			const mergeMs = tsMs(boundary.mergeAt);
			const tagMs = tsMs(boundary.tagAt);
			const headObj = boundary.head && /^[0-9a-f]{7,40}$/i.test(boundary.head) ? { head: boundary.head } : {};
			if (!hasLiveReleaseClose) {
				if (!hasLiveReleaseStart && Number.isFinite(mergeMs) && mergeMs >= earliestMs) {
					bucket.buildStages.push({
						kind: 'build-stage',
						buildKey: bk,
						stage: 'merge',
						src: 'release',
						...headObj,
						detail: 'git-fallback',
						at: boundary.mergeAt,
					});
					if (mergeMs >= bucket.lastAtMs) {
						bucket.lastAtMs = mergeMs;
						bucket.lastAt = boundary.mergeAt;
					}
				}
				const minTagMs = Number.isFinite(mergeMs) ? Math.max(earliestMs, mergeMs) : earliestMs;
				if (Number.isFinite(tagMs) && tagMs >= minTagMs) {
					bucket.buildStages.push({
						kind: 'build-stage',
						buildKey: bk,
						stage: 'release',
						src: 'release',
						...headObj,
						detail: 'done',
						at: boundary.tagAt,
					});
					if (tagMs >= bucket.lastAtMs) {
						bucket.lastAtMs = tagMs;
						bucket.lastAt = boundary.tagAt;
					}
				}
			} else if (!hasLiveReleaseStart && Number.isFinite(mergeMs) && mergeMs >= earliestMs && mergeMs <= earliestLiveReleaseMs) {
				bucket.buildStages.push({
					kind: 'build-stage',
					buildKey: bk,
					stage: 'merge',
					src: 'release',
					...headObj,
					detail: 'git-fallback',
					at: boundary.mergeAt,
				});
			}
		}
	}

	return { byBuild, buildOrder, canonicalKey, skippedMalformed, metricRows };
}

function summarizeScorecardMetrics(metricRows, canonicalKey, selectedKey) {
	const scoped = metricRows.filter((r) => {
		const raw = r.buildKey || r.build;
		if (!raw) return true;
		if (!selectedKey) return false;
		return canonicalKey(raw) === selectedKey;
	});
	const nums = (rows, key) => rows.map((r) => r[key]).filter((v) => typeof v === 'number' && Number.isFinite(v));
	const avg = (list, decimals = 0) => {
		if (!list.length) return null;
		const m = list.reduce((a, b) => a + b, 0) / list.length;
		const f = 10 ** decimals;
		return Math.round(m * f) / f;
	};
	const knee = nums(scoped.filter((r) => r.kind === 'ctx-knee'), 'pct');
	const repUsd = nums(scoped, 'repUsd').reduce((a, b) => a + b, 0);
	const apiUsd = nums(scoped, 'apiUsd').reduce((a, b) => a + b, 0);
	const subEqUsd = nums(scoped, 'subEqUsd').reduce((a, b) => a + b, 0);
	const totalUsd = apiUsd + subEqUsd;
	let repPct = avg(nums(scoped, 'repPct'), 1);
	if (repPct === null && repUsd > 0 && totalUsd > 0) {
		repPct = round1(clamp((repUsd / totalUsd) * 100, 0, 100));
	}
	return {
		kneeMaxPct: knee.length ? Math.max(...knee) : null,
		subHitPct: avg(nums(scoped, 'subHitPct'), 1),
		subCwTok: avg(nums(scoped, 'subCwTok'), 0),
		tokTurn: avg(nums(scoped, 'tokTurn'), 0),
		callTurn: avg(nums(scoped, 'callTurn'), 2),
		shChars: avg(nums(scoped, 'shChars'), 0),
		repPct,
	};
}

/**
 * Mechanically materializes completed stages derived from existing build-stage rows into
 * validated stage-grade rows in <common>/kit-events.jsonl.
 * Idempotent when no new activity occurred; emits delta rows when subsequent retries add time/pushes (P2-C).
 */
export function syncStageGradesFromBuildStages(common, opts = {}) {
	const splitTarget = resolveSplitTarget({ target: opts.target, repoRoot: opts.repoRoot });
	const { byBuild, buildOrder, canonicalKey } = collectBuildBuckets(common, opts);
	const filterKey = opts.buildKey ? canonicalKey(opts.buildKey) : null;

	const emitted = [];
	for (const buildKey of buildOrder) {
		if (filterKey && buildKey !== filterKey) continue;
		if (!filterKey && NON_BUILD_KEYS.has(buildKey.toLowerCase())) continue;
		const bucket = byBuild.get(buildKey);
		if (!bucket.buildStages.length) continue;
		const derived = deriveStagesFromBuildStageRows(bucket.buildStages);
		const existing = accumulateExplicitStageRows(bucket.explicit);
		for (const stage of STAGE_ORDER) {
			const rec = derived.get(stage);
			if (!rec || rec.status !== 'complete') continue;
			const prev = existing.get(stage);
			let deltaDur = rec.durMin;
			let deltaPushes = rec.pushes;
			let files = rec.files;
			let units = rec.units;
			if (prev && prev.status === 'complete') {
				if (prev.atMs >= rec.atMs && prev.durMin >= rec.durMin && prev.pushes >= rec.pushes) continue;
				deltaDur = round1(Math.max(0, rec.durMin - prev.durMin));
				deltaPushes = Math.max(0, rec.pushes - prev.pushes);
				files = Math.max(rec.files, prev.files);
				units = Math.max(rec.units, prev.units);
			}
			const res = emitStageGrade(common, {
				buildKey,
				stage,
				state: 'complete',
				durMin: deltaDur,
				files,
				units,
				pushes: deltaPushes,
				splitTarget,
				at: rec.at,
				...(rec.head ? { head: rec.head } : {}),
			}, opts);
			if (res && res.ok && res.row) {
				emitted.push(res.row);
			}
		}
	}
	let totals = null;
	if (opts.writeTotals === true && opts.repoRoot) {
		try {
			totals = recordBuildRun({
				root: opts.repoRoot,
				buildKey: opts.buildKey || undefined,
				baseRef: opts.baseRef,
				since: opts.since,
				eventsFile: path.join(common, EVENTS_FILE),
			});
		} catch (e) {
			totals = { ok: false, error: e ? String(e.message || e.code || 'totals write failed') : 'totals write failed' };
		}
	}
	return { ok: true, emittedCount: emitted.length, rows: emitted, ...(totals !== null ? { totals } : {}) };
}

function accumulateExplicitStageRows(rows) {
	const sorted = rows
		.map((r, idx) => ({ row: r, ms: tsMs(r.at), idx }))
		.sort((a, b) => (a.ms !== b.ms ? a.ms - b.ms : a.idx - b.idx));

	const byStage = new Map();
	for (const { row, ms } of sorted) {
		const st = row.stage;
		if (!byStage.has(st)) {
			byStage.set(st, {
				stage: st,
				status: 'pending',
				durMin: 0,
				files: 0,
				units: 0,
				pushes: 0,
				at: row.at,
				atMs: ms,
				head: row.head ?? null,
				attempts: 0,
				hasComplete: false,
				source: 'explicit',
			});
		}
		const acc = byStage.get(st);
		const isStart = row.state === 'start';
		acc.durMin = round1(acc.durMin + row.durMin);
		acc.pushes += row.pushes;
		acc.files = Math.max(acc.files, row.files);
		acc.units = Math.max(acc.units, row.units);
		acc.attempts += 1;
		if (ms >= acc.atMs) {
			acc.atMs = ms;
			acc.at = row.at;
			if (row.head) acc.head = row.head;
		}
		if (isStart) {
			acc.status = 'active';
		} else {
			acc.hasComplete = true;
			acc.status = 'complete';
		}
	}

	const out = new Map();
	for (const [st, acc] of byStage.entries()) {
		if (acc.status === 'active' && !acc.hasComplete && acc.durMin === 0 && acc.pushes === 0) {
			out.set(st, {
				stage: st,
				status: 'active',
				grade: null,
				score: null,
				durMin: 0,
				files: acc.files,
				units: acc.units,
				pushes: 0,
				at: acc.at,
				atMs: acc.atMs,
				head: acc.head,
				attempts: acc.attempts,
				source: 'explicit',
			});
		} else {
			const graded = gradeStage({
				stage: st,
				durMin: acc.durMin,
				files: acc.files,
				units: acc.units,
				pushes: acc.pushes,
			});
			out.set(st, {
				stage: st,
				status: acc.status,
				grade: graded.grade,
				score: graded.score,
				durMin: graded.durMin,
				files: acc.files,
				units: acc.units,
				pushes: acc.pushes,
				at: acc.at,
				atMs: acc.atMs,
				head: acc.head,
				attempts: acc.attempts,
				source: 'explicit',
			});
		}
	}
	return out;
}

function summarizeBuild(buildKey, explicitRows, buildStageRows, splitTarget) {
	const explicitMap = accumulateExplicitStageRows(explicitRows);
	const derivedMap = deriveStagesFromBuildStageRows(buildStageRows);
	const merged = new Map();
	for (const st of STAGE_ORDER) {
		const exp = explicitMap.get(st);
		const der = derivedMap.get(st);
		if (exp && der) {
			// P2-C: Never let an earlier sync snapshot freeze newer derived retry activity.
			const derNewer = der.atMs > exp.atMs
				|| (der.atMs === exp.atMs && (der.durMin > exp.durMin || der.pushes > exp.pushes));
			merged.set(st, derNewer ? der : exp);
		} else if (exp) {
			merged.set(st, exp);
		} else if (der) {
			merged.set(st, der);
		}
	}

	const durations = {};
	for (const st of STAGE_ORDER) {
		durations[st] = merged.has(st) ? merged.get(st).durMin : 0;
	}
	const allComplete = STAGE_ORDER.every((st) => merged.has(st) && merged.get(st).status === 'complete');
	const split = computeTimeSplit(durations, splitTarget, { complete: allComplete });

	const stages = STAGE_ORDER.map((st) => {
		const row = merged.get(st) || null;
		if (!row) {
			return {
				stage: st,
				status: 'pending',
				grade: null,
				score: null,
				durMin: 0,
				sharePct: 0,
				files: 0,
				units: 0,
				pushes: 0,
				at: null,
				head: null,
			};
		}
		const sharePct = split.totalMin > 0 ? round1((row.durMin / split.totalMin) * 100) : 0;
		return {
			stage: st,
			status: row.status,
			grade: row.grade,
			score: row.score,
			durMin: row.durMin,
			sharePct,
			files: row.files,
			units: row.units,
			pushes: row.pushes,
			at: row.at,
			head: row.head ?? null,
		};
	});

	const completed = stages.filter((s) => s.status === 'complete' && typeof s.score === 'number');
	const overallScore = completed.length
		? Math.round(completed.reduce((sum, s) => sum + s.score, 0) / completed.length)
		: null;
	const overallGrade = overallScore === null ? null : scoreToGrade(overallScore);

	// Prefer an active (in-progress) stage for the 4th Top-Bar Health Pill; otherwise latest completed stage by numeric Date.parse(at).
	const activeCandidates = stages.filter((s) => s.status === 'active');
	let current = null;
	const pool = activeCandidates.length ? activeCandidates : completed;
	for (const s of pool) {
		if (!current || tsMs(s.at) >= tsMs(current.at)) current = s;
	}

	return { buildKey, complete: allComplete, stages, overallScore, overallGrade, split, current };
}

/**
 * Dual-consumer read contract for v2.7.0:
 *   (a) scorecardTab: Tab 6 Scorecard plug-in payload (4 stages + split + multi-build history)
 *   (b) topBarPill:   4th Top-Bar Health Pill payload (active/latest stage grade + 4-stage dropdown + split)
 * Automatically reads BOTH explicit stage-grade rows AND mechanical build-stage rows.
 */
export function readStageScorecard(common, opts = {}) {
	const splitTarget = resolveSplitTarget({ target: opts.target, repoRoot: opts.repoRoot });
	const historyLimit = Number.isInteger(opts.historyLimit) && opts.historyLimit > 0 ? opts.historyLimit : 10;
	const { byBuild, buildOrder, canonicalKey, skippedMalformed, metricRows } = collectBuildBuckets(common, opts);

	// P2-H: Exclude non-build branch keys (main, master, build) from default selection and history[],
	// while still honoring an explicit --build / --build-key request.
	const orderedBuilds = [...buildOrder]
		.filter((k) => !NON_BUILD_KEYS.has(k.toLowerCase()))
		.sort((a, b) => byBuild.get(a).lastAtMs - byBuild.get(b).lastAtMs);
	const requestedKey = typeof opts.buildKey === 'string' && opts.buildKey !== '' ? canonicalKey(opts.buildKey) : null;
	const selectedKey = requestedKey
		? (byBuild.has(requestedKey) ? requestedKey : null)
		: (orderedBuilds.length ? orderedBuilds[orderedBuilds.length - 1] : null);

	const activeSummary = selectedKey
		? summarizeBuild(selectedKey, byBuild.get(selectedKey).explicit, byBuild.get(selectedKey).buildStages, splitTarget)
		: summarizeBuild(null, [], [], splitTarget);

	const history = [...orderedBuilds]
		.reverse()
		.slice(0, historyLimit)
		.map((k) => {
			const b = byBuild.get(k);
			const s = summarizeBuild(k, b.explicit, b.buildStages, splitTarget);
			return {
				buildKey: k,
				complete: s.complete,
				overallGrade: s.overallGrade,
				overallScore: s.overallScore,
				buildPct: s.split.buildPct,
				wrapUpPct: s.split.wrapUpPct,
				splitMet: s.split.met,
				lastAt: b.lastAt,
			};
		});

	const activeStage = activeSummary.current ? activeSummary.current.stage : null;
	const activeStageStatus = activeSummary.current ? activeSummary.current.status : 'idle';
	const activeGrade = activeSummary.current ? activeSummary.current.grade : null;
	const activeScore = activeSummary.current ? activeSummary.current.score : null;
	const splitBadge = activeSummary.split.buildPct !== null && activeSummary.split.wrapUpPct !== null
		? `${Math.round(activeSummary.split.buildPct)}/${Math.round(activeSummary.split.wrapUpPct)}`
		: '--/--';

	return {
		schemaVersion: STAGE_GRADE_SCHEMA_VERSION,
		buildKey: selectedKey,
		complete: activeSummary.complete,
		skippedMalformed,
		scorecardTab: {
			schemaVersion: STAGE_GRADE_SCHEMA_VERSION,
			buildKey: selectedKey,
			complete: activeSummary.complete,
			overallGrade: activeSummary.overallGrade,
			overallScore: activeSummary.overallScore,
			stages: activeSummary.stages,
			split: activeSummary.split,
			metrics: summarizeScorecardMetrics(metricRows, canonicalKey, selectedKey),
			history,
		},
		topBarPill: {
			schemaVersion: STAGE_GRADE_SCHEMA_VERSION,
			label: 'Stage Grade',
			activeStage,
			activeStageStatus,
			activeGrade: activeGrade ?? '--',
			activeScore,
			status: gradeStatusOf(activeGrade, activeStageStatus === 'active'),
			splitBadge,
			splitMet: activeSummary.split.met,
			dropdown: {
				buildKey: selectedKey,
				complete: activeSummary.complete,
				stages: activeSummary.stages.map((s) => ({
					stage: s.stage,
					status: s.status,
					grade: s.grade ?? '--',
					score: s.score,
					durMin: s.durMin,
					pushes: s.pushes,
				})),
				split: {
					target: activeSummary.split.target,
					buildPct: activeSummary.split.buildPct,
					wrapUpPct: activeSummary.split.wrapUpPct,
					complete: activeSummary.split.complete,
					met: activeSummary.split.met,
					deltaPp: activeSummary.split.deltaPp,
				},
			},
		},
	};
}

// 1-line plug-in descriptor for v2.6.1 stream-registry.mjs (0 board.mjs route or tailEvents edits).
export const STAGE_GRADE_STREAM_DESCRIPTOR = Object.freeze({
	id: 'scorecard',
	kind: 'stage-grade',
	schemaVersion: STAGE_GRADE_SCHEMA_VERSION,
	file: EVENTS_FILE,
	maxBytes: STAGE_GRADE_MAX_BYTES,
	readSnapshot: (common, opts) => readStageScorecard(common, opts),
});

const CLI_USAGE = 'usage: node stage-scorecard.mjs emit <common> <json> [--repo-root <dir>] | read <common> [--build <id>|--build-key <id>] [--target <80/20|85/15|90/10>] [--repo-root <dir>] | sync <common> [--build <id>|--build-key <id>] [--target <80/20|85/15|90/10>] [--repo-root <dir>] [--write-totals] | grade <json>';

function parseCliFlags(argv, startIdx) {
	const opts = {};
	for (let i = startIdx; i < argv.length; i++) {
		if ((argv[i] === '--build-key' || argv[i] === '--build') && argv[i + 1]) opts.buildKey = argv[++i];
		else if (argv[i] === '--target' && argv[i + 1]) opts.target = argv[++i];
		else if (argv[i] === '--repo-root' && argv[i + 1]) opts.repoRoot = argv[++i];
		else if (argv[i] === '--write-totals') opts.writeTotals = true;
		else throw new Error(`unknown flag: ${argv[i]}`);
	}
	if (!opts.repoRoot) opts.repoRoot = process.cwd();
	return opts;
}

function cli(argv) {
	const [verb, a1, a2] = argv;
	try {
		if (verb === 'grade' && a1) {
			const out = gradeStage(JSON.parse(a1));
			process.stdout.write(`${JSON.stringify(out)}\n`);
			return 0;
		}
		if (verb === 'emit' && a1 && a2) {
			const opts = parseCliFlags(argv, 3);
			const out = emitStageGrade(a1, JSON.parse(a2), opts);
			process.stdout.write(`${JSON.stringify(out)}\n`);
			return out.ok ? 0 : 1;
		}
		if (verb === 'read' && a1) {
			const opts = parseCliFlags(argv, 2);
			const out = readStageScorecard(a1, opts);
			process.stdout.write(`${JSON.stringify(out)}\n`);
			return 0;
		}
		if (verb === 'sync' && a1) {
			const opts = parseCliFlags(argv, 2);
			const out = syncStageGradesFromBuildStages(a1, opts);
			process.stdout.write(`${JSON.stringify(out)}\n`);
			return out.ok ? 0 : 1;
		}
		process.stderr.write(`${CLI_USAGE}\n`);
		return 2;
	} catch (e) {
		process.stderr.write(`stage-scorecard: ${e.message}\n`);
		return e && e.exitCode === 2 ? 2 : 1;
	}
}

function runDirectly() {
	try {
		return fs.realpathSync(process.argv[1]) === fs.realpathSync(fileURLToPath(import.meta.url));
	} catch {
		return false;
	}
}

if (runDirectly()) process.exitCode = cli(process.argv.slice(2));
