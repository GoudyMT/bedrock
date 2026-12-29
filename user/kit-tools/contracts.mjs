// Build 4 (U2): the wire contracts of the kit's lock, lease, event and proof files, in one module with no dependency but
// node:fs, node:path, node:os, node:crypto, node:child_process and the kit's own model table (model-table.mjs, beside it).
// Every validator answers { ok, errors }: ok true is a pass, and a refusal names why in errors, so a caller can log the
// cause without a second read of the file.
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { MODEL_CATALOG, canonicalModelId, modelFamilyOf as catalogFamilyOf, rank as catalogRank } from './model-table.mjs';
import { canonJson, isLinkPath, sameRepo } from './tool-helpers.cjs';
import { hasSymlinkAncestor } from './safe-read.mjs';

export const EVENT_SCHEMA_VERSION = 1;
export const EVENT_MAX_BYTES = 512;
export const BUILD_STAGE_MAX_BYTES = 400;
export const STAGE_GRADE_MAX_BYTES = 400;
export const STAGE_GRADE_STAGES = Object.freeze(['Build', 'Sweep', 'CI', 'Release']);
export const STAGE_GRADE_STATES = Object.freeze(['start', 'complete']);
export const STAGE_GRADE_VALUES = Object.freeze(['A+', 'A', 'A-', 'B+', 'B', 'B-', 'C+', 'C', 'C-', 'D+', 'D', 'F']);
export const STAGE_GRADE_SPLIT_TARGETS = Object.freeze(['80/20', '85/15', '90/10']);
export const STAGE_GRADE_KEYS = Object.freeze(['v', 'schemaVersion', 'kind', 'stream', 'at', 'buildKey', 'stage', 'state', 'grade', 'score', 'durMin', 'files', 'units', 'pushes', 'splitTarget', 'head']);
export const MSG_MAX = 160;
export const EVENT_KINDS = Object.freeze(['hook', 'spawn', 'handback', 'lease', 'ctx-knee', 'contract', 'static', 'verify', 'round', 'ask', 'drift', 'gate', 'calib', 'phase-handoff', 'phase-ack', 'auto-compact-airbag', 'plan-lock', 'fence-expand', 'unit-close', 'build-stage', 'stage-grade']);
export const AUTH_SOURCES = Object.freeze(['sub', 'oauth-tok', 'api', 'auth-tok', 'helper', 'wif', 'cloud', 'mixed']);
export const PROOF_ALG = 'hmac-sha256';

const SHA40 = /^[0-9a-f]{40}$/;
const SHA64 = /^[0-9a-f]{64}$/;
const HMAC64 = /^[0-9a-f]{64}$/;
const PRINTABLE = /^[\x20-\x7e]*$/;
const EVENT_STREAM_SLUG = /^[a-z][a-z0-9_-]{0,31}$/;
const BUILD_STAGE_KEYS = Object.freeze(['at', 'kind', 'schemaVersion', 'stream', 'buildKey', 'build', 'stage', 'detail', 'src', 'head', 'msg']);
const BUILD_STAGE_SRC = /^[a-z0-9][a-z0-9._-]{0,31}$/;
const BUILD_STAGE_HEAD = /^[0-9a-f]{7,40}$/i;
const STAGE_GRADE_BUILD_KEY = /^[A-Za-z0-9._-]{1,64}$/;
const FORBIDDEN_BUILD_KEYS = new Set(['.', '..', '__proto__', 'constructor', 'prototype']);
const isObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const result = (errors) => ({ ok: errors.length === 0, errors });
const isoOk = (v) => typeof v === 'string' && v !== '' && !Number.isNaN(Date.parse(v));

// A model's provider family, read from the model catalog (model-table.mjs). A hosted copy (antigravity/claude-opus-5-5) is the
// family of the model it serves, so a seat pair of a claude model and a hosted claude model is one family, never two. F3.2:
// an id the catalog does not know is in no family (''), never the family its first word suggests, so 'gpt-opus' or
// 'mystery-model-9' can never fill a seat or a deliberator.
export function modelFamilyOf(model) {
	return catalogFamilyOf(model) || '';
}

// A model's catalog id as the table reads it: provider prefix, [context] and -YYYYMMDD dates dropped iteratively.
const catalogIdOf = (model) => canonicalModelId(model);
// The rank a deliberator's model holds. An effort it names is read with it (grok-4.7 is senior only at xhigh); a deliberator
// that names no effort holds its catalog seat, since a plan lock records the seat, not the effort it ran at.
function deliberatorRank(d) {
	if (d.effort !== undefined) return catalogRank(d.model, d.effort);
	const id = catalogIdOf(d.model);
	return Object.hasOwn(MODEL_CATALOG, id) ? MODEL_CATALOG[id].rank : catalogRank(d.model);
}
const DELIBERATOR_RANK = 3;
const SEAT_RANK = 4;

function hasLineBreak(value) {
	if (typeof value === 'string') return /[\r\n]/.test(value);
	if (Array.isArray(value)) return value.some(hasLineBreak);
	if (isObject(value)) return Object.values(value).some(hasLineBreak);
	return false;
}

/**
 * One row of kit-events.jsonl: a closed kind, newline-free fields, a msg of at most 160 characters, at most 512 bytes.
 *
 * Args:
 *     row: the row object
 *
 * Returns:
 *     { ok, errors }
 */
export function validateEvent(row) {
	if (!isObject(row)) return result(['the event is not an object']);
	const errors = [];
	if (!EVENT_KINDS.includes(row.kind)) errors.push(`kind ${JSON.stringify(row.kind)} is not one of the ${EVENT_KINDS.length} event kinds`);
	if (!isoOk(row.at)) errors.push('at is not an ISO time');
	if (row.schemaVersion !== undefined && row.schemaVersion !== EVENT_SCHEMA_VERSION) errors.push(`schemaVersion must be ${EVENT_SCHEMA_VERSION}`);
	if (row.stream !== undefined && (typeof row.stream !== 'string' || !EVENT_STREAM_SLUG.test(row.stream))) errors.push('stream is not a valid stream slug');
	if (row.msg !== undefined && (typeof row.msg !== 'string' || row.msg.length > MSG_MAX)) errors.push(`msg is longer than ${MSG_MAX} characters`);
	if (hasLineBreak(row)) errors.push('a field holds a newline');
	const line = JSON.stringify(row);
	if (row.kind === 'build-stage') {
		for (const k of Object.keys(row)) if (!BUILD_STAGE_KEYS.includes(k)) errors.push(`key ${k} is not a build-stage field`);
		if (typeof row.stage !== 'string' || row.stage.trim() === '') errors.push('stage is not a non-empty string');
		const hasBuildKey = row.buildKey !== undefined;
		const hasBuild = row.build !== undefined;
		if (!hasBuildKey && !hasBuild) errors.push('build-stage requires buildKey or build');
		if (hasBuildKey && (typeof row.buildKey !== 'string' || row.buildKey.trim() === '')) errors.push('buildKey is not a non-empty string');
		if (hasBuild && (typeof row.build !== 'string' || row.build.trim() === '')) errors.push('build is not a non-empty string');
		if (row.detail !== undefined && typeof row.detail !== 'string') errors.push('detail is not a string');
		if (row.src !== undefined && (typeof row.src !== 'string' || !BUILD_STAGE_SRC.test(row.src))) errors.push('src is not a valid stage source');
		if (row.head !== undefined && (typeof row.head !== 'string' || !BUILD_STAGE_HEAD.test(row.head))) errors.push('head is not 7 to 40 hex');
		if (!PRINTABLE.test(line)) errors.push('the build-stage row holds non-ASCII text');
		if (Buffer.byteLength(line) > BUILD_STAGE_MAX_BYTES) errors.push(`the build-stage row is over ${BUILD_STAGE_MAX_BYTES} bytes`);
	} else if (row.kind === 'stage-grade') {
		errors.push(...validateStageGradeEvent(row).errors);
	} else if (Buffer.byteLength(line) > EVENT_MAX_BYTES) {
		errors.push(`the row is over ${EVENT_MAX_BYTES} bytes`);
	}
	return result(errors);
}

/**
 * Intake #228 Part 1 (v2.6.2): fail-closed validator for stage-grade rows (<= 400 B ASCII JSONL, zero free-text fields).
 * Forward-compatible with v2.6.1 U2: accepts optional schemaVersion:1 and optional stream:'scorecard'.
 */
export function validateStageGradeEvent(row) {
	if (!isObject(row)) return result(['the stage-grade event is not an object']);
	const errors = [];
	for (const k of Object.keys(row)) {
		if (!STAGE_GRADE_KEYS.includes(k)) errors.push(`key ${k} is not a stage-grade field`);
	}
	if (row.v !== undefined && row.v !== 1) errors.push('v must be 1');
	if (row.schemaVersion !== undefined && row.schemaVersion !== 1) errors.push('schemaVersion must be 1');
	if (row.v === undefined && row.schemaVersion === undefined) errors.push('v or schemaVersion must be 1');
	if (row.kind !== 'stage-grade') errors.push('kind must be stage-grade');
	if (row.stream !== undefined && row.stream !== 'scorecard') errors.push('stream must be scorecard');
	if (!isoOk(row.at)) errors.push('at is not an ISO time');
	if (typeof row.buildKey !== 'string' || !STAGE_GRADE_BUILD_KEY.test(row.buildKey) || row.buildKey.includes('..') || row.buildKey.startsWith('-') || FORBIDDEN_BUILD_KEYS.has(row.buildKey)) {
		errors.push('buildKey is not a safe 1..64 char key');
	}
	if (!STAGE_GRADE_STAGES.includes(row.stage)) errors.push('stage must be Build, Sweep, CI, or Release');
	const state = row.state === undefined ? 'complete' : row.state;
	if (!STAGE_GRADE_STATES.includes(state)) errors.push('state must be start or complete');
	if (state === 'start') {
		if (row.grade !== undefined && row.grade !== null && !STAGE_GRADE_VALUES.includes(row.grade)) errors.push('grade must be null or A+..F for start state');
		if (row.score !== undefined && row.score !== null && (!Number.isInteger(row.score) || row.score < 0 || row.score > 100)) errors.push('score must be null or integer 0..100 for start state');
	} else {
		if (!STAGE_GRADE_VALUES.includes(row.grade)) errors.push('grade must be A+..F');
		if (!Number.isInteger(row.score) || row.score < 0 || row.score > 100) errors.push('score must be an integer 0..100');
	}
	if (typeof row.durMin !== 'number' || !Number.isFinite(row.durMin) || row.durMin < 0 || row.durMin > 100000) errors.push('durMin must be a finite number in [0, 100000]');
	if (!Number.isInteger(row.files) || row.files < 0) errors.push('files must be a non-negative integer');
	if (!Number.isInteger(row.units) || row.units < 0) errors.push('units must be a non-negative integer');
	if (!Number.isInteger(row.pushes) || row.pushes < 0) errors.push('pushes must be a non-negative integer');
	if (!STAGE_GRADE_SPLIT_TARGETS.includes(row.splitTarget)) errors.push('splitTarget must be 80/20, 85/15, or 90/10');
	if (row.head !== undefined && (typeof row.head !== 'string' || !BUILD_STAGE_HEAD.test(row.head))) errors.push('head is not 7 to 40 hex');
	if (hasLineBreak(row)) errors.push('a field holds a newline');
	const line = JSON.stringify(row);
	if (!PRINTABLE.test(line)) errors.push('the stage-grade row holds non-ASCII text');
	if (Buffer.byteLength(line) > STAGE_GRADE_MAX_BYTES) errors.push(`the stage-grade row is over ${STAGE_GRADE_MAX_BYTES} bytes`);
	return result(errors);
}

// #38: one runs.jsonl row. d2r (denies to recovery turns) is additive: a row without it still passes.
export const RUN_ROW_MAX_BYTES = 512;

/**
 * One row of runs.jsonl: an ISO time, a run id, one line of printable ASCII of at most 512 bytes, and a d2r that, when
 * present, is a finite number of 0 or more.
 *
 * Args:
 *     row: the row object
 *
 * Returns:
 *     { ok, errors }
 */
export function validateRunRow(row) {
	if (!isObject(row)) return result(['the run row is not an object']);
	const errors = [];
	if (!isoOk(row.at)) errors.push('at is not an ISO time');
	if (typeof row.runId !== 'string' || row.runId === '') errors.push('runId is not a name');
	if (row.d2r !== undefined && !(Number.isFinite(row.d2r) && row.d2r >= 0)) errors.push('d2r is not a number of 0 or more');
	const line = JSON.stringify(row);
	if (hasLineBreak(row)) errors.push('a field holds a newline');
	if (!/^[\x20-\x7e]*$/.test(line)) errors.push('the row holds non-ASCII text');
	if (Buffer.byteLength(line) > RUN_ROW_MAX_BYTES) errors.push(`the row is over ${RUN_ROW_MAX_BYTES} bytes`);
	return result(errors);
}

// The caps a role's active leases may reach; a role with no entry is held to LEASE_HARD_CAP.
const LEASE_CAPS = { 'test-reviewer': 3, checker: 2, e40: 1 };
export const LEASE_HARD_CAP = 3;

/** The end of a lease in epoch ms, from expiresAtMs or the expiresAt text; NaN when it has neither. */
export function leaseEnd(lease) {
	if (typeof lease.expiresAtMs === 'number') return lease.expiresAtMs;
	if (typeof lease.expiresAt === 'string') return Date.parse(lease.expiresAt);
	return Number.NaN;
}

/** The leases still running at nowMs, an expired one (end at or before nowMs) dropped. */
export function activeLeases(leases, nowMs) {
	return leases.filter((l) => isObject(l) && !(leaseEnd(l) <= nowMs));
}

/** The most active leases a role may hold: 3 test-reviewers, 2 checkers (3 with a queuedStart one), 1 e40, 3 of any other. */
export function leaseCap(role, active = []) {
	if (role === 'checker') return active.some((l) => l && l.role === 'checker' && l.queuedStart === true) ? 3 : 2;
	return Object.hasOwn(LEASE_CAPS, role) ? LEASE_CAPS[role] : LEASE_HARD_CAP;
}

/**
 * The lease file: expired leases are dropped before the caps count them.
 *
 * Args:
 *     obj: { leases: [...] }
 *     opts: { nowMs } the time the expiry is read at
 *
 * Returns:
 *     { ok, errors }
 */
export function validateLeases(obj, { nowMs = Date.now() } = {}) {
	if (!isObject(obj) || !Array.isArray(obj.leases)) return result(['the lease file has no leases list']);
	const errors = [];
	for (const l of obj.leases) {
		if (!isObject(l) || typeof l.role !== 'string' || l.role === '') errors.push('a lease has no role');
		else if (Number.isNaN(leaseEnd(l))) errors.push(`lease ${String(l.id)} has no expiresAt or expiresAtMs`);
	}
	if (errors.length) return result(errors);
	const live = activeLeases(obj.leases, nowMs);
	const byRole = new Map();
	for (const l of live) byRole.set(l.role, [...(byRole.get(l.role) || []), l]);
	for (const [role, list] of byRole) {
		const cap = leaseCap(role, list);
		if (list.length > cap) errors.push(`${list.length} active ${role} leases, the cap is ${cap}`);
	}
	return result(errors);
}

// Intake #1 Row 4: the folded digest of one failed fix try, carried into the next brief so a retry does not repeat it.
export const RETRY_DIGEST_MAX_BYTES = 200;
const DIGEST_KEYS = ['attempt', 'diffSha', 'hyp', 'fail', 'loc', 'ref'];

/**
 * A retry digest { attempt, diffSha, hyp, fail, loc, ref }: one line of printable ASCII, at most 200 bytes as JSON, a
 * whole attempt from 1, a hex diffSha, and a loc that names a file:line.
 *
 * Args:
 *     digest: the digest object
 *
 * Returns:
 *     { ok, errors }
 */
export function validateRetryDigest(digest) {
	if (!isObject(digest)) return result(['the retry digest is not an object']);
	const errors = [];
	for (const k of Object.keys(digest)) if (!DIGEST_KEYS.includes(k)) errors.push(`key ${k} is not a digest field`);
	if (!Number.isInteger(digest.attempt) || digest.attempt < 1) errors.push('attempt is not a whole number from 1');
	if (typeof digest.diffSha !== 'string' || !/^[0-9a-f]{7,64}$/.test(digest.diffSha)) errors.push('diffSha is not 7 to 64 hex');
	for (const k of ['hyp', 'fail', 'loc', 'ref']) {
		if (typeof digest[k] !== 'string' || digest[k].trim() === '') errors.push(`${k} is not a non-empty string`);
		else if (!PRINTABLE.test(digest[k])) errors.push(`${k} holds a line break, a control character or non-ASCII text`);
	}
	if (typeof digest.loc === 'string' && !/:\d+$/.test(digest.loc)) errors.push('loc names no file:line');
	if (Buffer.byteLength(JSON.stringify(digest)) > RETRY_DIGEST_MAX_BYTES) errors.push(`the digest is over ${RETRY_DIGEST_MAX_BYTES} bytes`);
	return result(errors);
}

/**
 * One kit-fix-rounds.jsonl row: the limit is 1 for a bakeoff and 2 for every other kind, and reset is a boolean. A digest,
 * when the row carries one, is a valid retry digest.
 */
export function validateFixRoundRow(row) {
	if (!isObject(row)) return result(['the row is not an object']);
	const errors = [];
	if (typeof row.kind !== 'string' || row.kind === '') errors.push('kind is not a name');
	else if (row.limit !== (row.kind === 'bakeoff' ? 1 : 2)) errors.push(`limit is ${JSON.stringify(row.limit)}, wanted ${row.kind === 'bakeoff' ? 1 : 2} for ${row.kind}`);
	if (typeof row.reset !== 'boolean') errors.push('reset is not a boolean');
	if (!Number.isInteger(row.round) || row.round < 0) errors.push('round is not a whole number');
	if (row.digest !== undefined) errors.push(...validateRetryDigest(row.digest).errors.map((e) => `digest: ${e}`));
	return result(errors);
}

/**
 * The model catalog: a non-empty map (or list) of entries, each an object; a tier, when named, is 1 to 4.
 */
export function validateCatalog(catalog) {
	const entries = Array.isArray(catalog) ? catalog : isObject(catalog) ? Object.values(catalog) : null;
	if (entries === null || entries.length === 0) return result(['the catalog is empty or is no object']);
	const errors = [];
	for (const e of entries) {
		if (!isObject(e)) errors.push('a catalog entry is not an object');
		else if (e.tier !== undefined && !(Number.isInteger(e.tier) && e.tier >= 1 && e.tier <= 4)) errors.push(`a catalog entry has tier ${JSON.stringify(e.tier)}`);
	}
	return result(errors);
}

// SPOF-05: a live pool is { tier4ModelsByFamily, tier3ModelsByFamily } as resolvePool gives it, each a map of family to model
// ids. The fault text of a pool that is not that shape; null for a sound one.
function livePoolFault(pool) {
	if (!isObject(pool)) return 'there is no live pool';
	for (const k of ['tier4ModelsByFamily', 'tier3ModelsByFamily']) {
		if (!isObject(pool[k])) return `the live pool ${k} is not a family map`;
		for (const list of Object.values(pool[k])) {
			if (!Array.isArray(list) || !list.every((m) => typeof m === 'string')) return `the live pool ${k} holds a family that is no list of model ids`;
		}
	}
	return null;
}
// The canonical ids a sound live pool lists, each with its catalog family and rank (an id the catalog does not know is dropped).
function liveIdsOf(pool) {
	const out = new Map();
	for (const k of ['tier4ModelsByFamily', 'tier3ModelsByFamily']) {
		for (const list of Object.values(pool[k])) {
			for (const raw of list) {
				const id = canonicalModelId(raw);
				if (Object.hasOwn(MODEL_CATALOG, id)) out.set(id, MODEL_CATALOG[id]);
			}
		}
	}
	return out;
}

/**
 * True when a model is senior (rank >= 3 at the effort it names) and the live pool lists it: grok-4.7 counts only at
 * xhigh, and a model the catalog holds senior but the pool does not list is not live.
 *
 * Args:
 *     model: the model id (a provider prefix and date or [..] tags are read through)
 *     effort: the effort it runs at, or undefined
 *     livePool: { tier4ModelsByFamily, tier3ModelsByFamily }
 *
 * Returns:
 *     true or false
 */
export function isLiveSeniorModel(model, effort, livePool) {
	if (livePoolFault(livePool) !== null) return false;
	const id = canonicalModelId(model);
	if (!Object.hasOwn(MODEL_CATALOG, id) || catalogRank(id, effort) < DELIBERATOR_RANK) return false;
	return liveIdsOf(livePool).has(id);
}

/**
 * The Ladder step a live pool reaches: L0 two tier-4 families, L1 one tier-4 family and a senior model of another family,
 * L2 one tier-4 family and a second senior model of that family only, L3 no tier-4 model and senior models of two families,
 * 'refuse' under two live senior models (or a malformed pool).
 *
 * Args:
 *     livePool: { tier4ModelsByFamily, tier3ModelsByFamily }
 *
 * Returns:
 *     { level, t4Families, seniorFamilies, seniorCount }
 */
export function seniorLadderOf(livePool) {
	if (livePoolFault(livePool) !== null) return { level: 'refuse', t4Families: [], seniorFamilies: [], seniorCount: 0 };
	const senior = [...liveIdsOf(livePool).entries()].filter(([, e]) => e.rank >= DELIBERATOR_RANK);
	const t4 = new Set(senior.filter(([, e]) => e.rank >= SEAT_RANK).map(([, e]) => e.family));
	const fams = new Set(senior.map(([, e]) => e.family));
	const out = { t4Families: [...t4].sort(), seniorFamilies: [...fams].sort(), seniorCount: senior.length };
	if (senior.length < 2) return { level: 'refuse', ...out };
	if (t4.size >= 2) return { level: 'L0', ...out };
	if (t4.size === 1) return { level: fams.size >= 2 ? 'L1' : 'L2', ...out };
	return { level: fams.size >= 2 ? 'L3' : 'refuse', ...out };
}

// The seats a live pool's Ladder step takes: each seat a live senior model at its claimed tier, and the tiers its step names.
function ladderSeatErrors(seats, livePool) {
	const fault = livePoolFault(livePool);
	if (fault) return [fault];
	const ladder = seniorLadderOf(livePool);
	if (ladder.level === 'refuse') return [`under 2 live senior models of the Ladder (${ladder.seniorCount} live)`];
	const errors = [];
	for (const s of seats) {
		if (!isObject(s) || (s.tier !== 3 && s.tier !== 4) || typeof s.model !== 'string' || s.model.trim() === '') errors.push('a seat is not a tier-3 or tier-4 seat with a model');
		else if (catalogRank(s.model, s.effort) !== s.tier) errors.push(`seat model ${s.model} is not a tier-${s.tier} model at its effort`);
		else if (!isLiveSeniorModel(s.model, s.effort, livePool)) errors.push(`seat model ${s.model} is not a live senior model`);
	}
	if (errors.length) return errors;
	const tiers = seats.map((s) => s.tier).sort().join('+');
	const want = { L0: ['4+4'], L1: ['3+4'], L2: ['3+4', '4+4'], L3: ['3+3'] }[ladder.level];
	if (!want.includes(tiers)) errors.push(`Ladder ${ladder.level} seats tiers ${want.join(' or ')}, not ${tiers}`);
	const sameFamily = modelFamilyOf(seats[0].model) === modelFamilyOf(seats[1].model);
	if (ladder.level !== 'L2' && sameFamily) errors.push('the two seats are of one model family');
	if (ladder.level === 'L2' && canonicalModelId(seats[0].model) === canonicalModelId(seats[1].model)) errors.push('the two seats are one model');
	return errors;
}

/**
 * The two seats of a plan lock. With no live pool: exactly two, each tier 4 with a model, of two distinct families. With
 * a live pool (SPOF-05): the seats its Ladder step L0..L3 takes, each a live senior model, and none under 2 live seniors.
 *
 * Args:
 *     seats: the seat list
 *     opts: { livePool } optional
 *
 * Returns:
 *     { ok, errors }
 */
export function validateSeatTuple(seats, opts) {
	if (!Array.isArray(seats) || seats.length !== 2) return result(['the seat tuple is not two seats']);
	if (isObject(opts) && Object.hasOwn(opts, 'livePool')) return result(ladderSeatErrors(seats, opts.livePool));
	const errors = [];
	for (const s of seats) {
		if (!isObject(s) || s.tier !== 4 || typeof s.model !== 'string' || s.model.trim() === '') errors.push('a seat is not a tier-4 seat with a model');
		// F3.2: the seat's tier is checked against the catalog, so a tier-3 model that claims tier 4 holds no seat.
		else if (modelFamilyOf(s.model) === '') errors.push(`seat model ${JSON.stringify(s.model)} is not in the model catalog`);
		else if (catalogRank(s.model) !== SEAT_RANK) errors.push(`seat model ${s.model} is rank ${catalogRank(s.model)} in the catalog, not a tier-4 seat`);
	}
	if (!errors.length && modelFamilyOf(seats[0].model) === modelFamilyOf(seats[1].model)) errors.push('the two seats are of one model family');
	return result(errors);
}

/**
 * <git common>/kit-plan-lock.json: two distinct-family tier-4 seats, at least two non-empty peer cross-checks, a tier-3
 * deliberator of a third family (or a degraded flag with its notice), and no open escalation. With a live pool (SPOF-05) the
 * seats walk the Ladder and the deliberator must be a live senior model too.
 *
 * Args:
 *     doc: the receipt
 *     opts: { livePool } optional
 *
 * Returns:
 *     { ok, errors }
 */
export function validatePlanLockReceipt(doc, opts) {
	if (!isObject(doc)) return result(['the plan lock is not an object']);
	const errors = [];
	const pooled = isObject(opts) && Object.hasOwn(opts, 'livePool');
	if (typeof doc.baseSha !== 'string' || !SHA40.test(doc.baseSha)) errors.push('baseSha is not 40 hex');
	if (typeof doc.planSha256 !== 'string' || !SHA64.test(doc.planSha256)) errors.push('planSha256 is not 64 hex');
	const seats = validateSeatTuple(doc.seats, pooled ? { livePool: opts.livePool } : undefined);
	if (pooled && isObject(doc.deliberator) && typeof doc.deliberator.model === 'string' && !isLiveSeniorModel(doc.deliberator.model, doc.deliberator.effort, opts.livePool)) {
		errors.push(`the deliberator's model ${doc.deliberator.model} is not a live senior model`);
	}
	// R2-F5, R2-F6: on a live pool a degraded lock still has a live senior deliberator, is refused while 3 or more senior
	// families are live (full deliberation is there), and with 2 or more live its seats and deliberator span 2 families.
	if (pooled && livePoolFault(opts.livePool) === null) {
		const fams = seniorLadderOf(opts.livePool).seniorFamilies;
		if (doc.degradedDeliberation === true) {
			if (!isObject(doc.deliberator) || typeof doc.deliberator.model !== 'string') errors.push('a degraded lock on a live pool has no live senior deliberator');
			if (fams.length >= 3) errors.push(`degradedDeliberation is refused: ${fams.length} senior families are live (${fams.join(', ')})`);
		}
		const used = new Set([...(Array.isArray(doc.seats) ? doc.seats : []), doc.deliberator].filter((s) => isObject(s) && typeof s.model === 'string').map((s) => modelFamilyOf(s.model)).filter(Boolean));
		if (fams.length >= 2 && used.size < 2) errors.push(`${fams.length} senior families are live, but the seats and deliberator are of one family`);
	}
	errors.push(...seats.errors);
	if (!Array.isArray(doc.peerCrossCheck) || doc.peerCrossCheck.length < 2 || !doc.peerCrossCheck.every((r) => isObject(r) && Object.keys(r).length > 0)) errors.push('peerCrossCheck needs at least two non-empty records');
	const d = doc.deliberator;
	// F3.2: a deliberator's model must be one the catalog knows, at rank 3 or higher, with or without the degraded flag.
	const catalogFault = (x) => {
		if (modelFamilyOf(x.model) === '') return `the deliberator's model ${JSON.stringify(x.model)} is not in the model catalog`;
		const r = deliberatorRank(x);
		return r < DELIBERATOR_RANK ? `the deliberator's model ${x.model} is rank ${r} in the catalog, under rank ${DELIBERATOR_RANK}` : null;
	};
	if (doc.degradedDeliberation === true) {
		if (typeof doc.singleFamilyNotice !== 'string' || doc.singleFamilyNotice.trim() === '') errors.push('a degraded deliberation has no singleFamilyNotice');
		if (d !== undefined) {
			if (!(isObject(d) && d.tier === 3 && typeof d.model === 'string' && d.model.trim() !== '')) errors.push('the deliberator is not tier 3');
			else if (catalogFault(d)) errors.push(catalogFault(d));
		}
	} else if (!isObject(d) || d.tier !== 3 || typeof d.model !== 'string' || d.model.trim() === '') {
		errors.push('there is no tier-3 deliberator');
	} else if (catalogFault(d)) {
		errors.push(catalogFault(d));
	} else if (seats.ok && doc.seats.some((s) => modelFamilyOf(s.model) === modelFamilyOf(d.model))) {
		errors.push('the deliberator is of a seat family, not a third family');
	}
	if (doc.openEscalations !== 0) errors.push('an escalation is still open');
	if (!isoOk(doc.lockedAt)) errors.push('lockedAt is not an ISO time');
	return result(errors);
}

function gitStatus(cwd, args) {
	const r = spawnSync('git', ['-C', cwd, '-c', 'core.fsmonitor=false', ...args], {
		encoding: 'utf8',
		timeout: 20000,
		windowsHide: true,
		maxBuffer: 1 << 28,
		cwd: path.dirname(process.execPath),
		env: { ...process.env, NoDefaultCurrentDirectoryInExePath: '1' },
	});
	return { status: r.status === null ? -1 : r.status, stdout: r.stdout || '', stderr: r.stderr || '' };
}

// Patch ids (git patch-id --stable) of the commits a log command lists; null when git cannot say.
function patchIdsOf(cwd, logArgs) {
	const log = gitStatus(cwd, ['log', '-p', '--no-merges', '--format=commit %H', ...logArgs]);
	if (log.status !== 0) return null;
	if (!log.stdout) return [];
	const r = spawnSync('git', ['patch-id', '--stable'], { input: log.stdout, encoding: 'utf8', timeout: 20000, windowsHide: true, maxBuffer: 1 << 28, cwd: path.dirname(process.execPath) });
	return r.status === 0 ? r.stdout.split('\n').map((l) => l.split(' ')[0]).filter(Boolean) : null;
}

/**
 * True when sha is HEAD or one of its ancestors. A known commit that is no ancestor (a rebase moved the branch on) still
 * counts when its patch is carried by a commit of HEAD's history (the approve.mjs samePatches rule), so a rebased lock holds.
 */
export function shaIsAncestor(cwd, sha) {
	if (typeof sha !== 'string' || !SHA40.test(sha)) return false;
	const anc = gitStatus(cwd, ['merge-base', '--is-ancestor', sha, 'HEAD']);
	if (anc.status === 0) return true;
	if (anc.status !== 1) return false;
	const mine = patchIdsOf(cwd, ['-1', sha]);
	if (mine === null || mine.length === 0) return false;
	const history = patchIdsOf(cwd, ['-200', 'HEAD']);
	return history !== null && mine.every((p) => history.includes(p));
}

/**
 * <git common>/kit-preflight-lock.json (and kit-baseline-head.json): ok, a 40-hex baseSha that is an ancestor of the live HEAD
 * (or the same patch rebased), the live plan's planSha256, a baselineHeadSha and an ISO checkedAt.
 *
 * Args:
 *     doc: the receipt
 *     opts: { cwd, planSha256 } the repo folder and the live plan's sha
 *
 * Returns:
 *     { ok, errors }
 */
export function validatePreflightReceipt(doc, { cwd = process.cwd(), planSha256 } = {}) {
	if (!isObject(doc)) return result(['the preflight lock is not an object']);
	const errors = [];
	if (doc.ok !== true) errors.push('ok is not true');
	if (typeof doc.baseSha !== 'string' || !SHA40.test(doc.baseSha)) errors.push('baseSha is not 40 hex');
	if (typeof doc.planSha256 !== 'string' || !SHA64.test(doc.planSha256)) errors.push('planSha256 is not 64 hex');
	else if (planSha256 !== undefined && doc.planSha256 !== planSha256) errors.push('planSha256 is not the live plan');
	if (typeof doc.baselineHeadSha !== 'string' || !SHA40.test(doc.baselineHeadSha)) errors.push('baselineHeadSha is not 40 hex');
	else if (/^0{40}$/.test(doc.baselineHeadSha)) errors.push('baselineHeadSha is the all-zero sha, no commit');
	if (!isoOk(doc.checkedAt)) errors.push('checkedAt is not an ISO time');
	if (!errors.length && !shaIsAncestor(cwd, doc.baseSha)) errors.push('baseSha is no ancestor of HEAD');
	// F3.2: the baseline the tests ran at is a commit of HEAD's history too, never a made-up sha.
	if (!errors.length && !shaIsAncestor(cwd, doc.baselineHeadSha)) errors.push('baselineHeadSha is no ancestor of HEAD');
	return result(errors);
}

// The env keys that name each way Claude Code signs in. Only which keys exist is read, never a value.
const AUTH_KEYS = {
	api: ['ANTHROPIC_API_KEY'],
	'oauth-tok': ['CLAUDE_CODE_OAUTH_TOKEN'],
	'auth-tok': ['ANTHROPIC_AUTH_TOKEN'],
	helper: ['CLAUDE_CODE_API_KEY_HELPER_TTL_MS', 'ANTHROPIC_API_KEY_HELPER'],
	wif: ['ANTHROPIC_IDENTITY_TOKEN', 'ANTHROPIC_IDENTITY_TOKEN_FILE', 'ANTHROPIC_FEDERATION_RULE_ID'],
	cloud: ['CLAUDE_CODE_USE_BEDROCK', 'CLAUDE_CODE_USE_VERTEX', 'CLAUDE_CODE_USE_FOUNDRY'],
};

/**
 * Which sign-in an environment uses, from the names of its keys alone: no value is read, so no secret reaches the result.
 *
 * Args:
 *     env: an environment object
 *
 * Returns:
 *     { source, keys } where source is one of AUTH_SOURCES and keys the names found
 */
export function classifyClaudeAuth(env) {
	const names = new Set(isObject(env) ? Object.keys(env) : []);
	const found = [];
	for (const [source, keys] of Object.entries(AUTH_KEYS)) {
		const hit = keys.filter((k) => names.has(k));
		if (hit.length) found.push({ source, keys: hit });
	}
	const source = found.length === 0 ? 'sub' : found.length === 1 ? found[0].source : 'mixed';
	return { source, keys: found.flatMap((f) => f.keys) };
}

// The canonical payload of a proof row: its keys but hmac, in sorted order, as one JSON text.
function canonicalProof(row) {
	const body = {};
	for (const k of Object.keys(row).filter((x) => x !== 'hmac').sort()) body[k] = row[k];
	return JSON.stringify(body);
}
const macOf = (row, key) => crypto.createHmac('sha256', key).update(canonicalProof(row), 'utf8').digest('hex');

/**
 * Signs a proof row: alg is stamped hmac-sha256 first, then the HMAC-SHA256 of the sorted-key JSON of every key but hmac is added.
 *
 * Args:
 *     row: the row to sign
 *     key: the proof key (a Buffer or string)
 *
 * Returns:
 *     A new row with alg and a 64-hex lower-case hmac
 */
export function signProofRow(row, key) {
	const stamped = { ...row, alg: PROOF_ALG };
	delete stamped.hmac;
	return { ...stamped, hmac: macOf(stamped, key) };
}

/**
 * True when row carries alg hmac-sha256 and an hmac (64 lower-case hex) that matches its other keys under key, compared in constant time.
 */
export function verifyProofRow(row, key) {
	try {
		if (!isObject(row) || row.alg !== PROOF_ALG || typeof row.hmac !== 'string' || !HMAC64.test(row.hmac)) return false;
		return crypto.timingSafeEqual(Buffer.from(row.hmac, 'hex'), Buffer.from(macOf(row, key), 'hex'));
	} catch {
		return false;
	}
}

// SPOF-05 / SPOF-22: the signed receipts of the multi-family gates. One wire format with spof22-core.cjs: the HMAC-SHA256
// of the receipt's JSON with every object's keys sorted at every depth and hmac left out, so a receipt either side signs
// verifies on the other. A nested object written in another key order still signs the same.
export const OUTAGE_RECEIPT_SCHEMA = 'kit-outage-receipt/v1';
export const PROMOTION_RECEIPT_SCHEMA = 'kit-ruler-promotion/v1';
export const SENIOR_FAMILIES = Object.freeze(['anthropic', 'google', 'openai', 'xai']);
const OUTAGE_TTL_MS = 4 * 3600 * 1000;
const SKEW_MS = 30 * 1000;
// An owner's ack is a local terminal or a passkey tap; an agent's or a prompt's word is no ack.
const OWNER_ACK_METHODS = Object.freeze(['local-tty', 'm7-passkey']);

const receiptMac = (doc, key) => {
	const body = { ...doc };
	delete body.hmac;
	return crypto.createHmac('sha256', key).update(canonJson(body), 'utf8').digest('hex');
};

/**
 * Signs a kit-outage-receipt/v1 (or any multi-family receipt): alg hmac-sha256 is stamped, then the hmac of the deep-sorted JSON.
 *
 * Args:
 *     body: the receipt body
 *     key: the proof key (a Buffer or string)
 *
 * Returns:
 *     A new receipt with alg and a 64-hex hmac
 */
export function signOutageReceipt(body, key) {
	const stamped = { ...body, alg: PROOF_ALG };
	delete stamped.hmac;
	return { ...stamped, hmac: receiptMac(stamped, key) };
}

function receiptSigned(doc, key) {
	try {
		if (!isObject(doc) || doc.alg !== PROOF_ALG || typeof doc.hmac !== 'string' || !HMAC64.test(doc.hmac) || key === undefined || key === null) return false;
		return crypto.timingSafeEqual(Buffer.from(doc.hmac, 'hex'), Buffer.from(receiptMac(doc, key), 'hex'));
	} catch {
		return false;
	}
}

/**
 * Verifies a kit-outage-receipt/v1: its HMAC under key, a TTL of at most 4 hours read with +-30 s of clock skew, this repo,
 * the exact live planSha256, one or more known downFamilies each with down probe evidence, an owner's ack that is no
 * agent's, and no down family the live pool still lists (OUTAGE_CONTRADICTS_LIVE_PROBE).
 *
 * Args:
 *     doc: the receipt
 *     opts: { key, repoRoot, planSha256, now, livePool }
 *
 * Returns:
 *     { ok, errors }
 */
export function verifyOutageReceipt(doc, { key, repoRoot, planSha256, now = Date.now(), livePool } = {}) {
	if (!isObject(doc)) return result(['the outage receipt is not an object']);
	const errors = [];
	if (doc.schema !== OUTAGE_RECEIPT_SCHEMA) errors.push(`schema is not ${OUTAGE_RECEIPT_SCHEMA}`);
	if (!receiptSigned(doc, key)) errors.push('the outage receipt hmac does not verify');
	if (!sameRepo(doc.repoRoot, repoRoot)) errors.push('the outage receipt is for another repo');
	if (typeof doc.planSha256 !== 'string' || !SHA64.test(doc.planSha256) || doc.planSha256 !== planSha256) errors.push('the outage receipt is not for the live plan');
	const issued = isoOk(doc.issuedAt) ? Date.parse(doc.issuedAt) : Number.NaN;
	const expires = isoOk(doc.expiresAt) ? Date.parse(doc.expiresAt) : Number.NaN;
	if (Number.isNaN(issued) || Number.isNaN(expires)) errors.push('issuedAt or expiresAt is not an ISO time');
	else {
		if (expires <= issued || expires - issued > OUTAGE_TTL_MS) errors.push('the outage receipt lives over 4 hours');
		if (issued > now + SKEW_MS) errors.push('the outage receipt is issued in the future');
		if (now > expires + SKEW_MS) errors.push('the outage receipt has expired');
	}
	if (typeof doc.nonce !== 'string' || doc.nonce.trim() === '') errors.push('the outage receipt has no nonce');
	const down = Array.isArray(doc.downFamilies) ? doc.downFamilies : null;
	if (!down || down.length === 0) errors.push('downFamilies names no family');
	else if (!down.every((f) => SENIOR_FAMILIES.includes(f)) || new Set(down).size !== down.length) errors.push('downFamilies names an unknown or repeated family');
	const probes = Array.isArray(doc.probeEvidence) ? doc.probeEvidence : null;
	if (!probes) errors.push('there is no probeEvidence');
	else if (down && !down.every((f) => probes.some((p) => isObject(p) && p.family === f && p.status === 'down' && isoOk(p.at)))) errors.push('a down family has no down probe evidence');
	if (!isObject(doc.ownerAck) || !OWNER_ACK_METHODS.includes(doc.ownerAck.method) || !isoOk(doc.ownerAck.at)) errors.push('there is no owner ack from a local terminal or passkey');
	const poolFault = livePoolFault(livePool);
	if (poolFault) errors.push(poolFault);
	else if (down) {
		const up = new Set([...liveIdsOf(livePool).values()].map((e) => e.family));
		const lie = down.filter((f) => up.has(f));
		if (lie.length) errors.push(`OUTAGE_CONTRADICTS_LIVE_PROBE: ${lie.join(', ')} is live`);
		// R2-F5: every senior family with no live senior model is named down, so a receipt never hides one it did not probe.
		const live = seniorLadderOf(livePool).seniorFamilies;
		const unnamed = SENIOR_FAMILIES.filter((f) => !live.includes(f) && !down.includes(f));
		if (unnamed.length) errors.push(`OUTAGE_FAMILIES_INCOMPLETE: ${unnamed.join(', ')} is not live and not in downFamilies`);
	}
	return result(errors);
}

const sha256Hex = (text) => crypto.createHash('sha256').update(text).digest('hex');
// The name of a project's record folder: the one kit-launch.cjs gives it, so the key is found where the launcher put it.
export function recordNameOf(dir) {
	const full = process.platform === 'win32' ? path.resolve(dir).toLowerCase() : path.resolve(dir);
	return `${full.replace(/[^A-Za-z0-9]/g, '-').slice(0, 100)}-${sha256Hex(full).slice(0, 10)}`;
}

// The ancestor check lives in safe-read.mjs; this export keeps every existing import from contracts.mjs working.
export { hasSymlinkAncestor };

function regularFile(file) {
	const st = fs.lstatSync(file, { throwIfNoEntry: false });
	return st !== undefined && !st.isSymbolicLink() && st.isFile() && st.nlink === 1;
}

/**
 * The 32-byte red-run proof key kept outside the repo, under <claude home>/kit-guard/<record>/red-run.key; null when it is
 * missing, a link, hardlinked, behind a symlink/junction ancestor, not a plain file, or not 32 bytes.
 *
 * Args:
 *     dirs: folders of the project (its top, its real path) the record is named after
 *     opts: optional { claudeHome, pinHome } to pin claudeHome and ignore env overrides
 *
 * Returns:
 *     A Buffer, or null
 */
export function readRedRunKey(dirs, opts = {}) {
	const pinned = opts && typeof opts.claudeHome === 'string' && opts.claudeHome !== '';
	const home = pinned
		? opts.claudeHome
		: (opts && opts.pinHome
			? path.join(os.homedir(), '.claude')
			: (process.env.KIT_CLAUDE_HOME || process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), '.claude')));
	if (!path.isAbsolute(home) || /(?:^|[\\/])\.\.(?:[\\/]|$)/.test(home)) return null;
	const absHome = path.resolve(home);
	const guardDir = path.join(absHome, 'kit-guard');
	if (hasSymlinkAncestor(guardDir)) return null;
	const names = new Set();
	for (const d of [].concat(dirs)) {
		if (typeof d !== 'string' || d === '') continue;
		names.add(recordNameOf(d));
		try { names.add(recordNameOf(fs.realpathSync.native(d))); } catch { /* a folder that is gone names no record */ }
	}
	for (const name of names) {
		const recDir = path.join(guardDir, name);
		const file = path.join(recDir, 'red-run.key');
		try {
			if (isLinkPath(recDir) || isLinkPath(file)) return null;
			if (!regularFile(file)) continue;
			const buf = fs.readFileSync(file);
			if (buf.length === 32) return buf;
		} catch { /* an unreadable key is no key */ }
	}
	return null;
}

// #21 HMAC+kid shim for memory cards, indexes, and outcome rows (#208 verbs + #230 canonical session keys).
export const MEMORY_OUTCOME_MAX_BYTES = 512;
export const MEMORY_EVENT_VERBS = Object.freeze(['mem:check', 'mem:pull', 'mem:use', 'mem:update', 'mem:dream_start', 'mem:dream_done', 'mem:miss', 'mem:abstain']);
export const MEMORY_OUTCOME_KINDS = Object.freeze(['mem:hit', 'mem:miss', 'mem:inject', 'mem:ack', 'mem:outcome', 'mem:check', 'mem:pull', 'mem:use', 'mem:update', 'mem:dream_start', 'mem:dream_done', 'mem:abstain']);
const PROVIDER_RE = /^[a-z][a-z0-9-]{1,23}$/;
const PROVIDER_ALIASES = Object.freeze({ agy: 'antigravity' });
const PROHIBITED_PROVIDER_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const MEMORY_OUTCOME_MODES = Object.freeze(['off', 'shadow', 'enforce']);

/**
 * Normalize provider aliases (e.g. 'agy' -> 'antigravity') so hook adapters and episode/card writers
 * agree on one canonical provider name (#230).
 */
export function normalizeProvider(prov) {
	if (typeof prov !== 'string') return null;
	const trimmed = prov.trim().toLowerCase();
	if (!trimmed) return null;
	const mapped = Object.hasOwn(PROVIDER_ALIASES, trimmed) ? PROVIDER_ALIASES[trimmed] : trimmed;
	return PROVIDER_RE.test(mapped) && !PROHIBITED_PROVIDER_KEYS.has(mapped) ? mapped : null;
}

/**
 * Single shared canonical 16-hex session key helper (#192/#230):
 * normalizes provider aliases ('agy' -> 'antigravity') and computes sha256("${provider}|${rawSession}")[:16].
 */
export function deriveCanonicalSessionKey(provider, rawSession) {
	const normProv = normalizeProvider(provider);
	if (!normProv || typeof rawSession !== 'string' || rawSession.trim() === '') return null;
	return crypto.createHash('sha256').update(`${normProv}|${rawSession.trim()}`, 'utf8').digest('hex').slice(0, 16);
}

export function signMemoryRow(row, key, kid = 'k1') {
	if (!isObject(row)) throw new TypeError('memory row must be an object');
	if (!key || !(Buffer.isBuffer(key) || typeof key === 'string')) throw new TypeError('memory signing key is required');
	const stamped = { ...row, alg: PROOF_ALG, kid: String(kid || 'k1') };
	delete stamped.hmac;
	return { ...stamped, hmac: receiptMac(stamped, key) };
}

export function verifyMemoryRow(row, keyOrRing) {
	try {
		if (!isObject(row) || row.alg !== PROOF_ALG || typeof row.hmac !== 'string' || !HMAC64.test(row.hmac)) return false;
		if (keyOrRing === null || keyOrRing === undefined) return false;
		let key = null;
		if (Buffer.isBuffer(keyOrRing) || typeof keyOrRing === 'string') {
			key = keyOrRing;
		} else if (keyOrRing instanceof Map) {
			if (typeof row.kid !== 'string' || !keyOrRing.has(row.kid)) return false;
			key = keyOrRing.get(row.kid);
		} else if (isObject(keyOrRing)) {
			if (typeof row.kid !== 'string' || !Object.hasOwn(keyOrRing, row.kid)) return false;
			key = keyOrRing[row.kid];
		}
		if (!key || !(Buffer.isBuffer(key) || typeof key === 'string')) return false;
		return crypto.timingSafeEqual(Buffer.from(row.hmac, 'hex'), Buffer.from(receiptMac(row, key), 'hex'));
	} catch {
		return false;
	}
}

export function validateMemoryOutcomeRow(row) {
	if (!isObject(row)) return result(['memory outcome row is not an object']);
	const errors = [];
	if (!isoOk(row.at)) errors.push('at is not an ISO time');
	if (!MEMORY_OUTCOME_KINDS.includes(row.kind)) errors.push(`kind ${JSON.stringify(row.kind)} is not a memory outcome kind`);
	if (row.sk === undefined) {
		if (typeof row.sessionId !== 'string' || row.sessionId.trim() === '') errors.push('sessionId is not a non-empty string');
	} else {
		if (typeof row.sk !== 'string' || !/^[0-9a-f]{16}$/.test(row.sk)) errors.push('sk is not a 16-hex session key');
		if (row.sessionId !== undefined && (typeof row.sessionId !== 'string' || row.sessionId.trim() === '')) errors.push('sessionId is not a non-empty string');
	}
	if (row.verified !== undefined && typeof row.verified !== 'boolean') errors.push('verified is not a boolean');
	if (row.adapter !== undefined && (typeof row.adapter !== 'string' || !PROVIDER_RE.test(row.adapter) || PROHIBITED_PROVIDER_KEYS.has(row.adapter))) errors.push('adapter is not a valid adapter name');
	if (row.mode !== undefined && !MEMORY_OUTCOME_MODES.includes(row.mode)) errors.push('mode is not off, shadow, or enforce');
	if (row.score !== undefined && !(typeof row.score === 'number' && Number.isFinite(row.score) && row.score >= 0)) errors.push('score is not a non-negative number');
	if (row.reason !== undefined && (typeof row.reason !== 'string' || row.reason.length > 64)) errors.push('reason is not a <=64 char string');
	if (row.turnId !== undefined && (typeof row.turnId !== 'string' || row.turnId.length > 64)) errors.push('turnId is not a <=64 char string');
	if (row.role !== undefined && (typeof row.role !== 'string' || row.role.length > 32)) errors.push('role is not a <=32 char string');
	if (row.layer !== undefined && (typeof row.layer !== 'string' || row.layer.length > 32)) errors.push('layer is not a <=32 char string');
	if (row.kid !== undefined && (typeof row.kid !== 'string' || !/^k\d+$/.test(row.kid))) errors.push('kid is not ^k\\d+$');
	if (row.cardId !== undefined && typeof row.cardId !== 'string') errors.push('cardId is not a string');
	if (row.stage !== undefined && typeof row.stage !== 'string') errors.push('stage is not a string');
	if (row.outcome !== undefined && typeof row.outcome !== 'string') errors.push('outcome is not a string');
	if (row.bytes !== undefined && !(Number.isFinite(row.bytes) && row.bytes >= 0)) errors.push('bytes is not a non-negative number');
	if (hasLineBreak(row)) errors.push('a field holds a newline');
	const line = JSON.stringify(row);
	if (!PRINTABLE.test(line)) errors.push('memory outcome row holds non-ASCII text');
	if (Buffer.byteLength(line, 'utf8') > MEMORY_OUTCOME_MAX_BYTES) errors.push(`memory outcome row exceeds ${MEMORY_OUTCOME_MAX_BYTES} bytes`);
	return result(errors);
}

// #192 C2/C5: the shape of an episode row (memory-episodes.mjs writes it) and of a tombstone row (memory-tombstone.mjs signs it).
export const EPISODE_ROW_MAX_BYTES = 768;
export const TOMBSTONE_ROW_MAX_BYTES = 768;
const EPISODE_ROW_KEYS = new Set(['v', 'p', 'sk', 'ev', 'at', 'ep', 'u', 'h', 'b', 'st', 'n', 'f', 'd']);
const TOMBSTONE_BY = Object.freeze(['id', 'file', 'session', 'canary']);

/**
 * One episode row: version 1, a provider name and a 16-hex session key (both set by the caller, never by the event), an event
 * kind, an ISO time, a whole-number epoch, and only the short keys above; one line of printable ASCII, 768 bytes at most.
 */
export function validateEpisodeRow(row) {
	if (!isObject(row)) return result(['the episode row is not an object']);
	const errors = [];
	for (const k of Object.keys(row)) if (!EPISODE_ROW_KEYS.has(k)) errors.push(`key ${k} is not an episode field`);
	if (row.v !== 1) errors.push('v is not 1');
	if (typeof row.p !== 'string' || !/^[a-z][a-z0-9-]{1,23}$/.test(row.p)) errors.push('p is not a provider name');
	if (typeof row.sk !== 'string' || !/^[0-9a-f]{16}$/.test(row.sk)) errors.push('sk is not a 16-hex session key');
	if (typeof row.ev !== 'string' || row.ev === '') errors.push('ev is not an event kind');
	if (!isoOk(row.at)) errors.push('at is not an ISO time');
	if (!Number.isSafeInteger(row.ep) || row.ep < 0) errors.push('ep is not a whole number');
	if (hasLineBreak(row)) errors.push('a field holds a newline');
	const line = JSON.stringify(row);
	if (!PRINTABLE.test(line)) errors.push('the episode row holds non-ASCII text');
	if (Buffer.byteLength(line, 'utf8') > EPISODE_ROW_MAX_BYTES) errors.push(`the episode row is over ${EPISODE_ROW_MAX_BYTES} bytes`);
	return result(errors);
}

/**
 * One tombstone row's shape (the signature is verifyMemoryRow's): kind tombstone, a scope kind, 1 to 8 ids, a 64-hex scope hash, a
 * chain link to the row before, an epoch of 1 or more, and the hmac fields; pure ASCII, 768 bytes at most.
 */
export function validateTombstoneRow(row) {
	if (!isObject(row)) return result(['the tombstone row is not an object']);
	const errors = [];
	if (row.kind !== 'tombstone') errors.push('kind is not tombstone');
	if (!TOMBSTONE_BY.includes(row.by)) errors.push('by is not id, file, session or canary');
	if (!Array.isArray(row.targetIds) || row.targetIds.length < 1 || row.targetIds.length > 8 || !row.targetIds.every((i) => typeof i === 'string' && /^[A-Za-z0-9._:-]{1,64}$/.test(i))) errors.push('targetIds is not 1 to 8 plain ids');
	if (typeof row.scope !== 'string' || !SHA64.test(row.scope)) errors.push('scope is not 64 hex');
	if (typeof row.prev !== 'string' || !/^[0-9a-f]{16}$/.test(row.prev)) errors.push('prev is not 16 hex');
	if (!Number.isSafeInteger(row.ep) || row.ep < 1) errors.push('ep is not a whole number of 1 or more');
	if (!isoOk(row.at)) errors.push('at is not an ISO time');
	if (row.alg !== PROOF_ALG) errors.push(`alg is not ${PROOF_ALG}`);
	if (typeof row.hmac !== 'string' || !HMAC64.test(row.hmac)) errors.push('hmac is not 64 hex');
	const line = JSON.stringify(row);
	if (!PRINTABLE.test(line)) errors.push('the tombstone row holds non-ASCII text');
	if (Buffer.byteLength(line, 'utf8') > TOMBSTONE_ROW_MAX_BYTES) errors.push(`the tombstone row is over ${TOMBSTONE_ROW_MAX_BYTES} bytes`);
	return result(errors);
}

export function verifyMemoryOutcomeRow(row, keyOrRing) {
	const shape = validateMemoryOutcomeRow(row);
	if (!shape.ok) return shape;
	if (!verifyMemoryRow(row, keyOrRing)) return result(['memory outcome row hmac does not verify']);
	return result([]);
}

const RED_STATE = 'assertion-fail';
const SHORT_SHA = /^[0-9a-f]{7,40}$/;
const named = (v) => typeof v === 'string' && v.trim() !== '';

/**
 * One kit-red-runs.jsonl row as flow-check red signs it: an ISO time, a 40-hex commit and its short form, a source, at least
 * one test that failed on an assertion, and the hmac-sha256 fields. The shape only: verifyProofRow checks the signature.
 *
 * Args:
 *     row: the row object
 *
 * Returns:
 *     { ok, errors }
 */
export function validateRedLogRow(row) {
	if (!isObject(row)) return result(['the red-run row is not an object']);
	const errors = [];
	if (!isoOk(row.at)) errors.push('at is not an ISO time');
	if (typeof row.commit !== 'string' || !SHA40.test(row.commit)) errors.push('commit is not 40 hex');
	else if (typeof row.short !== 'string' || !SHORT_SHA.test(row.short) || !row.commit.startsWith(row.short)) errors.push('short is not the start of commit');
	if (!named(row.source)) errors.push('source is not a name');
	if (!Array.isArray(row.tests) || row.tests.length === 0) errors.push('tests lists no red test');
	else if (!row.tests.every((t) => isObject(t) && named(t.name) && t.redState === RED_STATE)) errors.push(`a test is not named, or its redState is not ${RED_STATE}`);
	if (row.alg !== PROOF_ALG) errors.push(`alg is not ${PROOF_ALG}`);
	if (typeof row.hmac !== 'string' || !HMAC64.test(row.hmac)) errors.push('hmac is not 64 hex');
	return result(errors);
}

// Intake #141: additive trajectory evaluation row contract (pure ASCII, <= 512 B).
export const TRAJECTORY_EVAL_MAX_BYTES = 512;
export const TRAJECTORY_OUTCOMES = Object.freeze(['pass', 'fail', 'retry', 'abort', 'escalate']);
const TRAJECTORY_ALLOWED_KEYS = new Set(['at', 'runId', 'outcome', 'score', 'retries', 'rework', 'gateId', 'msg']);

/**
 * One row of kit-trajectory.jsonl: ISO time, non-empty runId, closed outcome, optional score in [0,1],
 * optional non-negative integer retries/rework, optional gateId/msg, newline-free printable ASCII <= 512 bytes.
 */
export function validateTrajectoryRow(row) {
	if (!isObject(row)) return result(['the trajectory row is not an object']);
	const errors = [];
	for (const k of Object.keys(row)) {
		if (!TRAJECTORY_ALLOWED_KEYS.has(k)) errors.push(`key ${k} is not a trajectory field`);
	}
	if (!isoOk(row.at)) errors.push('at is not an ISO time');
	if (typeof row.runId !== 'string' || row.runId.trim() === '') errors.push('runId is not a non-empty string');
	if (!TRAJECTORY_OUTCOMES.includes(row.outcome)) errors.push(`outcome ${JSON.stringify(row.outcome)} is not a valid trajectory outcome`);
	if (row.score !== undefined && !(typeof row.score === 'number' && Number.isFinite(row.score) && row.score >= 0 && row.score <= 1)) {
		errors.push('score is not a number in [0, 1]');
	}
	if (row.retries !== undefined && !(Number.isInteger(row.retries) && row.retries >= 0)) {
		errors.push('retries is not a non-negative integer');
	}
	if (row.rework !== undefined && !(Number.isInteger(row.rework) && row.rework >= 0)) {
		errors.push('rework is not a non-negative integer');
	}
	if (row.gateId !== undefined && (typeof row.gateId !== 'string' || row.gateId.trim() === '')) {
		errors.push('gateId is not a non-empty string');
	}
	if (row.msg !== undefined && (typeof row.msg !== 'string' || row.msg.length > MSG_MAX)) {
		errors.push(`msg is longer than ${MSG_MAX} characters`);
	}
	if (hasLineBreak(row)) errors.push('a field holds a newline');
	const line = JSON.stringify(row);
	if (!PRINTABLE.test(line)) errors.push('the trajectory row holds non-ASCII text');
	if (Buffer.byteLength(line, 'utf8') > TRAJECTORY_EVAL_MAX_BYTES) {
		errors.push(`the trajectory row is over ${TRAJECTORY_EVAL_MAX_BYTES} bytes`);
	}
	return result(errors);
}

/**
 * The record of one seat. seatHash is one-way and covers the seat alone (provider, model, effort), so the same seat keeps
 * its hash across commits and times, and a report may carry the hash without naming the model.
 *
 * Args:
 *     seat: { provider, model, reasoningOption, commitSha, timestamp }
 *
 * Returns:
 *     { provider, model, modelFamily, reasoningOption, commitSha, timestamp, seatHash }
 */
export function buildSeatTuple({ provider, model, reasoningOption, commitSha, timestamp = new Date().toISOString(), from } = {}) {
	const [prov, id, effort] = [provider, model, reasoningOption].map((v) => String(v ?? ''));
	const tuple = {
		provider: prov,
		model: id,
		modelFamily: modelFamilyOf(id),
		rank: catalogRank(id, effort || undefined),
		reasoningOption: effort,
		commitSha: String(commitSha ?? ''),
		timestamp: String(timestamp),
		seatHash: sha256Hex(JSON.stringify([prov, id, effort])),
	};
	if (from === 'hook' || from === 'launcher') tuple.from = from;
	return tuple;
}

/**
 * The git common folder of a checkout, read from its .git entry alone, so it works with no git program: .git is the folder
 * itself, or (a linked worktree) a "gitdir:" file whose folder names the common one in its commondir file.
 *
 * Args:
 *     dir: the checkout's top folder
 *
 * Returns:
 *     { ok, errors, commonDir } where commonDir is '' on a refusal
 */
export function checkCommonDir(dir) {
	const refuse = (why) => ({ ok: false, errors: [why], commonDir: '' });
	const isLink = (p) => {
		try {
			if (fs.lstatSync(p).isSymbolicLink()) return true;
			fs.readlinkSync(p);
			return true;
		} catch {
			return false;
		}
	};
	const plainDir = (p) => { try { return fs.lstatSync(p).isDirectory() && !isLink(p); } catch { return false; } };
	const plainFile = (p) => { try { return fs.lstatSync(p).isFile() && !isLink(p); } catch { return false; } };
	const fold = (p) => (process.platform === 'win32' ? p.toLowerCase() : p);
	const sameNode = (a, b) => {
		const x = fs.statSync(a, { bigint: true });
		const y = fs.statSync(b, { bigint: true });
		return x.dev === y.dev && x.ino === y.ino;
	};
	const readSmall = (p) => { const text = fs.readFileSync(p, 'utf8'); return text.length > 4096 ? '' : text; };
	try {
		const dot = path.join(path.resolve(dir), '.git');
		try { fs.lstatSync(dot); } catch { return refuse('there is no .git entry'); }
		if (isLink(dot)) return refuse('.git is a link');
		if (plainDir(dot)) {
			return plainFile(path.join(dot, 'HEAD')) ? { ok: true, errors: [], commonDir: dot } : refuse('the git folder has no HEAD');
		}
		if (!plainFile(dot)) return refuse('.git is not a plain folder or file');
		const m = /^gitdir:\s*(.+)$/m.exec(readSmall(dot));
		if (!m) return refuse('.git is a file with no gitdir line');
		const gitDir = path.resolve(path.dirname(dot), m[1].trim());
		if (!plainDir(gitDir)) return refuse('the gitdir target is not a plain folder');
		const commondirFile = path.join(gitDir, 'commondir');
		if (!plainFile(commondirFile)) return refuse('the worktree gitdir has no plain commondir file');
		const named = readSmall(commondirFile).trim();
		if (!named) return refuse('the worktree commondir file is empty');
		const commonDir = path.resolve(gitDir, named);
		if (!plainDir(commonDir) || !plainFile(path.join(commonDir, 'HEAD')) || !plainFile(path.join(gitDir, 'HEAD'))) {
			return refuse('the git folder it points to has no HEAD');
		}
		if (fold(path.basename(commonDir)) !== '.git') return refuse('the common git folder is not named .git');
		const backFile = path.join(gitDir, 'gitdir');
		if (!plainFile(backFile)) return refuse('the worktree gitdir has no plain reverse gitdir file');
		const back = readSmall(backFile).trim();
		if (!back) return refuse('the worktree reverse gitdir file is empty');
		if (fold(fs.realpathSync.native(path.resolve(gitDir, back))) !== fold(fs.realpathSync.native(dot))) {
			return refuse('the worktree reverse gitdir does not point back to this .git file');
		}
		const holder = path.dirname(gitDir);
		if (path.basename(holder) !== 'worktrees' || !sameNode(path.dirname(holder), commonDir)) {
			return refuse('the worktree gitdir does not sit under <commonDir>/worktrees/<name>');
		}
		return { ok: true, errors: [], commonDir };
	} catch (e) {
		return refuse(`.git cannot be read (${e.code || e.message})`);
	}
}
