'use strict';
// Quota Freedom v2.1.0 U3 (SPOF-22, NG #124): the canonical 4-family senior pool and the kit-ruler-promotion/v1 quorum.
// A ruler (a measured gate) is promoted only when 3 of the 4 senior families pass it. A real outage would deadlock a fixed
// 3, so 2 of 4 is taken, but only with a verified kit-outage-receipt/v1 the owner acked and deferredThirdFamilyCheck set;
// under 2 live senior families nothing promotes. Pure CommonJS with no dependency but node:crypto, node:fs and node:path,
// so a hook can require it. Its receipts share one wire format with contracts.mjs (signOutageReceipt): the HMAC-SHA256 of
// the receipt's JSON with keys sorted at every depth and hmac left out.
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

const SENIOR_FAMILIES = Object.freeze(['anthropic', 'google', 'openai', 'xai']);
// The policy modes a trusted caller may run the gate under. The receipt's own policyMode must equal the caller's: a receipt
// never picks its policy.
const POLICY_MODES = Object.freeze(['spof22-multifamily']);
const PROMOTION_SCHEMA = 'kit-ruler-promotion/v1';
const OUTAGE_SCHEMA = 'kit-outage-receipt/v1';
const ALG = 'hmac-sha256';
const LATCH = 'spof22-multifamily-gates-rollback.json';
const SPENT_NONCES_FILE = 'spof22-spent-nonces.json';
const LATCH_MAX_BYTES = 4096;
const MAX_DEPTH = 16;
const SENIOR_RANK = 3;
const PROMOTION_TTL_MS = 24 * 3600 * 1000;
const OUTAGE_TTL_MS = 4 * 3600 * 1000;
const SKEW_MS = 30 * 1000;
const OWNER_ACK_METHODS = Object.freeze(['local-tty', 'm7-passkey']);
const SHA40 = /^[0-9a-f]{40}$/;
const HEX64 = /^[0-9a-f]{64}$/;

// The model catalog's ids, ranks and families (model-table.mjs MODEL_CATALOG), kept here so the core stays pure CommonJS.
const CATALOG = {
	'claude-fable-5-2': [4, 'anthropic'], 'gemini-pro-orchestrator': [4, 'google'], 'gemini-4-carbon': [4, 'google'],
	'claude-opus-5-5': [3, 'anthropic'], 'gemini-4-neon': [3, 'google'], 'gemini-pro-orchestrator-neon': [3, 'google'],
	'gemini-4-argon': [3, 'google'], 'gemini-pro-orchestrator-argon': [3, 'google'], 'grok-4.7': [3, 'xai'], 'gpt-5.4': [3, 'openai'],
	'claude-sonnet-5-5': [2, 'anthropic'], 'gemini-4-hydrogen': [2, 'google'], 'grok-4.6': [2, 'xai'], 'gpt-5.4-mini': [2, 'openai'],
	'claude-haiku-5-5': [1, 'anthropic'], 'gemini-3.8-flash': [1, 'google'], 'grok-4.5': [1, 'xai'], 'grok-4.7-build-fast': [1, 'xai'], 'codex-mini': [1, 'openai'],
};

const isObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const isoOk = (v) => typeof v === 'string' && v !== '' && !Number.isNaN(Date.parse(v));

/** A model id with its provider prefix dropped and every trailing -YYYYMMDD and [..] tag stripped, in any order. */
function canonicalModelId(model) {
	let id = String(model == null ? '' : model).trim().toLowerCase();
	id = id.slice(id.lastIndexOf('/') + 1);
	for (let prev = ''; prev !== id;) {
		prev = id;
		id = id.replace(/\[[^\]]*\]$/, '').replace(/-\d{8}$/, '');
	}
	return id;
}

/** The senior-pool family of a model the catalog knows; null for any other id. */
function modelFamilyOf(model) {
	const id = canonicalModelId(model);
	return Object.hasOwn(CATALOG, id) ? CATALOG[id][1] : null;
}

// An effort as model-table.mjs normalizeEffort reads it for a rank (max and ultracode fold to high, H21).
function rankEffort(effort) {
	if (effort === undefined || effort === null) return null;
	const e = String(effort).trim().toLowerCase();
	if (e === 'max' || e === 'ultracode') return 'high';
	return ['low', 'medium', 'high', 'xhigh'].includes(e) ? e : null;
}

/** The rank of a model at an effort: grok-4.7 is senior only at xhigh, gemini-4-hydrogen a step-up from medium; 0 unknown. */
function effectiveRank(model, effort) {
	const id = canonicalModelId(model);
	if (!Object.hasOwn(CATALOG, id)) return 0;
	const eff = rankEffort(effort);
	if (id === 'grok-4.7') return eff === 'xhigh' ? 3 : eff === 'medium' || eff === 'high' ? 2 : 1;
	if (id === 'gemini-4-hydrogen') return eff === 'medium' || eff === 'high' || eff === 'xhigh' ? 2 : 1;
	return CATALOG[id][0];
}

/**
 * The senior families live now: each family with a model whose status is up and whose rank at its effort is 3 or more.
 *
 * Args:
 *     models: [{ model, effort, status }]
 *
 * Returns:
 *     The family names, in the order first seen
 */
function liveSeniorFamilies(models) {
	const out = [];
	for (const m of Array.isArray(models) ? models : []) {
		if (!isObject(m) || m.status !== 'up' || effectiveRank(m.model, m.effort) < SENIOR_RANK) continue;
		const fam = modelFamilyOf(m.model);
		if (fam && SENIOR_FAMILIES.includes(fam) && !out.includes(fam)) out.push(fam);
	}
	return out;
}

// The families with any model up, whatever its rank: a probe that reaches a family says it is not down.
function upFamilies(models) {
	const out = new Set();
	for (const m of Array.isArray(models) ? models : []) {
		if (isObject(m) && m.status === 'up' && modelFamilyOf(m.model)) out.add(modelFamilyOf(m.model));
	}
	return out;
}

function canonJson(v) {
	if (Array.isArray(v)) return `[${v.map((x) => (x === undefined ? 'null' : canonJson(x))).join(',')}]`;
	if (isObject(v)) return `{${Object.keys(v).filter((k) => v[k] !== undefined).sort().map((k) => `${JSON.stringify(k)}:${canonJson(v[k])}`).join(',')}}`;
	return JSON.stringify(v === undefined ? null : v);
}
function macOf(doc, key) {
	const body = { ...doc };
	delete body.hmac;
	return crypto.createHmac('sha256', key).update(canonJson(body), 'utf8').digest('hex');
}

/**
 * Signs a receipt: alg hmac-sha256 is stamped, then the HMAC-SHA256 of its deep-sorted JSON (hmac left out) is added.
 *
 * Args:
 *     body: the receipt body
 *     key: the proof key (a Buffer or string)
 *
 * Returns:
 *     A new receipt with alg and a 64-hex hmac
 */
function signReceipt(body, key) {
	const stamped = { ...body, alg: ALG };
	delete stamped.hmac;
	return { ...stamped, hmac: macOf(stamped, key) };
}

function signed(doc, key) {
	try {
		if (!isObject(doc) || doc.alg !== ALG || typeof doc.hmac !== 'string' || !HEX64.test(doc.hmac) || key == null) return false;
		return crypto.timingSafeEqual(Buffer.from(doc.hmac, 'hex'), Buffer.from(macOf(doc, key), 'hex'));
	} catch {
		return false;
	}
}

// True when a value nests deeper than max levels; it stops at the limit, so a deep value never blows the stack.
function tooDeep(v, max, depth = 1) {
	if (v === null || typeof v !== 'object') return false;
	if (depth > max) return true;
	for (const x of Object.values(v)) if (tooDeep(x, max, depth + 1)) return true;
	return false;
}

function sameRepo(a, b) {
	if (typeof a !== 'string' || typeof b !== 'string' || a === '' || b === '') return false;
	const norm = (p) => {
		let full = path.resolve(p);
		try { full = fs.realpathSync.native(full); } catch { /* a folder that is gone is read as written */ }
		full = full.replace(/\\/g, '/');
		return process.platform === 'win32' ? full.toLowerCase() : full;
	};
	return norm(a) === norm(b);
}

// A receipt's TTL faults: issued no later than now + 30 s, not expired past 30 s, and living at most ttl.
function ttlErrors(doc, now, ttl, label) {
	const issued = isoOk(doc.issuedAt) ? Date.parse(doc.issuedAt) : Number.NaN;
	const expires = isoOk(doc.expiresAt) ? Date.parse(doc.expiresAt) : Number.NaN;
	if (Number.isNaN(issued) || Number.isNaN(expires)) return [`${label}: issuedAt or expiresAt is not an ISO time`];
	const errors = [];
	if (expires <= issued || expires - issued > ttl) errors.push(`${label}: lives over ${ttl / 3600000} hours`);
	if (issued > now + SKEW_MS) errors.push(`${label}: issued in the future`);
	if (now > expires + SKEW_MS) errors.push(`${label}: expired`);
	return errors;
}

// The faults of a kit-outage-receipt/v1, read as contracts.mjs verifyOutageReceipt reads it, with the live probe given as
// the families up now.
function outageErrors(doc, { key, repoRoot, planSha256, now, up, live = [] }) {
	if (!isObject(doc)) return ['OUTAGE_MISSING: there is no outage receipt'];
	if (tooDeep(doc, MAX_DEPTH)) return [`OUTAGE_DEPTH: the outage receipt nests deeper than ${MAX_DEPTH} levels`];
	const errors = [];
	if (doc.schema !== OUTAGE_SCHEMA) errors.push(`OUTAGE_SCHEMA: not ${OUTAGE_SCHEMA}`);
	if (!signed(doc, key)) errors.push('OUTAGE_HMAC: the outage receipt hmac does not verify');
	if (!sameRepo(doc.repoRoot, repoRoot)) errors.push('OUTAGE_REPO: the outage receipt is for another repo');
	if (typeof doc.planSha256 !== 'string' || !HEX64.test(doc.planSha256) || doc.planSha256 !== planSha256) errors.push('OUTAGE_PLAN: not for the live plan');
	errors.push(...ttlErrors(doc, now, OUTAGE_TTL_MS, 'OUTAGE_TTL'));
	if (typeof doc.nonce !== 'string' || doc.nonce.trim() === '') errors.push('OUTAGE_NONCE: no nonce');
	const down = Array.isArray(doc.downFamilies) ? doc.downFamilies : null;
	if (!down || down.length === 0 || !down.every((f) => SENIOR_FAMILIES.includes(f)) || new Set(down).size !== down.length) errors.push('OUTAGE_FAMILIES: downFamilies is not a list of known families');
	const probes = Array.isArray(doc.probeEvidence) ? doc.probeEvidence : null;
	if (!probes || (down && !down.every((f) => probes.some((p) => isObject(p) && p.family === f && p.status === 'down' && isoOk(p.at))))) errors.push('OUTAGE_PROBE: a down family has no down probe evidence');
	if (!isObject(doc.ownerAck) || !OWNER_ACK_METHODS.includes(doc.ownerAck.method) || !isoOk(doc.ownerAck.at)) errors.push('OUTAGE_ACK: no owner ack from a local terminal or passkey');
	if (down) {
		const lie = down.filter((f) => up.has(f));
		if (lie.length) errors.push(`OUTAGE_CONTRADICTS_LIVE_PROBE: ${lie.join(', ')} is live`);
		// R2-F5: every senior family that is not live is named down, so a receipt never hides a family it did not probe.
		const unnamed = SENIOR_FAMILIES.filter((f) => !live.includes(f) && !down.includes(f));
		if (unnamed.length) errors.push(`OUTAGE_FAMILIES_INCOMPLETE: ${unnamed.join(', ')} is not live and not in downFamilies`);
	}
	return errors;
}

// Atomic 0o600 wx tmp+rename write for sensitive state files (latch, spent nonces). Refuses symlinks on dir or target.
function writePrivateJson(file, data) {
	const dir = path.dirname(file);
	const dirSt = fs.lstatSync(dir);
	if (dirSt.isSymbolicLink() || !dirSt.isDirectory()) throw new Error('target directory is a link or not a plain directory');
	const cur = fs.lstatSync(file, { throwIfNoEntry: false });
	if (cur && (cur.isSymbolicLink() || !cur.isFile())) throw new Error('target file is a link or not a plain file');
	const tmp = `${file}.${process.pid}.${Date.now()}.${crypto.randomBytes(4).toString('hex')}.tmp`;
	try {
		fs.writeFileSync(tmp, `${JSON.stringify(data)}\n`, { flag: 'wx', mode: 0o600 });
		fs.renameSync(tmp, file);
	} finally {
		fs.rmSync(tmp, { force: true });
	}
}

// Write the rollback latch atomically with 0o600 wx.
function writeRollbackLatch(commonDir, active, reason = '') {
	const dirSt = fs.lstatSync(commonDir);
	if (dirSt.isSymbolicLink() || !dirSt.isDirectory()) throw new Error('commonDir is a link or not a plain directory');
	const file = path.join(commonDir, LATCH);
	writePrivateJson(file, { active: Boolean(active), at: new Date().toISOString(), ...(reason ? { reason: String(reason).slice(0, 200) } : {}) });
}

// Persisted spent-nonce store under commonDir: checks lstatSync on dir and file, writes atomically with 0o600 wx.
function openSpentNonces(commonDir) {
	const dirSt = fs.lstatSync(commonDir);
	if (dirSt.isSymbolicLink() || !dirSt.isDirectory()) return { fault: 'commonDir is a link or not a plain directory' };
	const file = path.join(commonDir, SPENT_NONCES_FILE);
	let list = [];
	const st = fs.lstatSync(file, { throwIfNoEntry: false });
	if (st) {
		if (st.isSymbolicLink() || !st.isFile()) return { fault: `${SPENT_NONCES_FILE} is a link or not a plain file` };
		try {
			const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
			if (!Array.isArray(parsed) || !parsed.every((x) => typeof x === 'string')) return { fault: `${SPENT_NONCES_FILE} is malformed` };
			list = parsed;
		} catch (err) {
			return { fault: `${SPENT_NONCES_FILE} cannot be read (${(err && err.code) || 'error'})` };
		}
	}
	const set = new Set(list);
	return {
		store: {
			has: (n) => set.has(n),
			add: (n) => { set.add(n); writePrivateJson(file, [...set]); },
		},
	};
}

// The rollback latch in the git common folder: absent is off; { "active": false } in plain ASCII is off; anything else (active,
// corrupt, non-ASCII, over 4 KB) is on and reverts the quorum to LEGACY_FIXED_3. A latch or commonDir that is a link or
// wrong type is a hook fault.
function latchOf(commonDir) {
	if (typeof commonDir !== 'string' || commonDir === '') return { on: false };
	let dirSt;
	try {
		dirSt = fs.lstatSync(commonDir);
	} catch (err) {
		return { fault: `commonDir cannot be read (${(err && err.code) || 'error'})` };
	}
	if (dirSt.isSymbolicLink() || !dirSt.isDirectory()) return { fault: 'commonDir is a link or not a plain directory' };
	const file = path.join(commonDir, LATCH);
	let st;
	try {
		st = fs.lstatSync(file);
	} catch (err) {
		if (err && err.code === 'ENOENT') return { on: false };
		return { fault: `the rollback latch cannot be read (${(err && err.code) || 'error'})` };
	}
	if (st.isSymbolicLink() || !st.isFile()) return { fault: 'the rollback latch is not a plain file' };
	if (st.size > LATCH_MAX_BYTES) return { on: true };
	try {
		const buf = fs.readFileSync(file);
		if (!buf.every((b) => (b >= 0x20 && b <= 0x7e) || b === 0x09 || b === 0x0a || b === 0x0d)) return { on: true };
		const doc = JSON.parse(buf.toString('ascii'));
		return { on: !(isObject(doc) && doc.active === false) };
	} catch {
		return { on: true };
	}
}

// The faults of one family row: k >= 3, minQDelta >= 0, accuracy 100, control rate <= 0.25, planted catch 100, a 64-hex seat
// hash, the base anchor, and a model senior at its effort.
function rowErrors(key, row, anchor) {
	const num = (v) => typeof v === 'number' && Number.isFinite(v);
	const errors = [];
	if (!Number.isInteger(row.k) || row.k < 3) errors.push(`ROW_K: ${key} k under 3`);
	if (!num(row.minQDelta) || row.minQDelta < 0) errors.push(`ROW_DELTA: ${key} minQDelta under 0`);
	if (row.accuracy !== 100) errors.push(`ROW_ACCURACY: ${key} accuracy under 100`);
	if (!num(row.controlRate) || row.controlRate < 0 || row.controlRate > 0.25) errors.push(`ROW_CONTROL: ${key} control rate over 0.25`);
	if (row.plantedCatch !== 100) errors.push(`ROW_PLANTED: ${key} planted catch under 100`);
	if (typeof row.seatHash !== 'string' || !HEX64.test(row.seatHash)) errors.push(`ROW_SEAT: ${key} seatHash is not 64 lower-case hex`);
	if (typeof anchor !== 'string' || row.anchorSha256 !== anchor) errors.push(`ROW_ANCHOR: ${key} is not on the base anchor`);
	if (effectiveRank(row.model, row.effort) < SENIOR_RANK) errors.push(`ROW_RANK: ${key} model is not senior at its effort`);
	return errors;
}

/**
 * Verifies a kit-ruler-promotion/v1. The signature, binding (gateId, repoRoot, baseSha, commitSha), 24 h TTL, single-use
 * nonce, trusted policy mode and each family row are always checked. The quorum is 3 of the live senior families; 2 of 4
 * only with deferredThirdFamilyCheck and a verified outage receipt, and never under the rollback latch (LEGACY_FIXED_3).
 * A passing promotion spends its nonce in ctx.spentNonces; a refused one spends none.
 *
 * Args:
 *     receipt: the promotion receipt
 *     ctx: { key, gateId, repoRoot, baseSha, commitSha, anchorSha256, planSha256, now, policyMode, spentNonces, liveModels,
 *            outageReceipt, commonDir }
 *
 * Returns:
 *     { ok, errors, required, quorumMode, hookFault?, exitCode? }
 */
function verifyPromotion(receipt, ctx) {
	const c = isObject(ctx) ? ctx : {};
	const latch = latchOf(c.commonDir);
	if (latch.fault) return { ok: false, errors: [`HOOK_FAULT: ${latch.fault}`], required: 3, quorumMode: 'LEGACY_FIXED_3', hookFault: true, exitCode: 2 };
	const quorumMode = latch.on ? 'LEGACY_FIXED_3' : 'DYNAMIC';
	let required = 3;
	const done = (errors) => ({ ok: errors.length === 0, errors, required, quorumMode });
	if (!isObject(receipt)) return done(['PROMOTION_MISSING: the promotion is not an object']);
	if (tooDeep(receipt, MAX_DEPTH)) return done([`PROMOTION_DEPTH: the promotion nests deeper than ${MAX_DEPTH} levels`]);
	const now = typeof c.now === 'number' ? c.now : Date.now();
	const errors = [];
	if (!POLICY_MODES.includes(c.policyMode)) errors.push('POLICY_MODE: the trusted policy mode is not on the allowlist');
	else if (receipt.policyMode !== c.policyMode) errors.push('POLICY_MODE: the receipt policy mode is not the trusted one');
	if (receipt.schema !== PROMOTION_SCHEMA) errors.push(`PROMOTION_SCHEMA: not ${PROMOTION_SCHEMA}`);
	if (!signed(receipt, c.key)) errors.push('PROMOTION_HMAC: the promotion hmac does not verify');
	if (typeof c.gateId !== 'string' || c.gateId === '' || receipt.gateId !== c.gateId) errors.push('BIND_GATE: another gate');
	if (!sameRepo(receipt.repoRoot, c.repoRoot)) errors.push('BIND_REPO: another repo');
	if (typeof c.baseSha !== 'string' || !SHA40.test(c.baseSha) || receipt.baseSha !== c.baseSha) errors.push('BIND_BASE: another base');
	if (typeof c.commitSha !== 'string' || !SHA40.test(c.commitSha) || receipt.commitSha !== c.commitSha) errors.push('BIND_COMMIT: another commit');
	errors.push(...ttlErrors(receipt, now, PROMOTION_TTL_MS, 'PROMOTION_TTL'));
	let spent = c.spentNonces;
	if (spent === undefined && typeof c.commonDir === 'string' && c.commonDir !== '') {
		const opened = openSpentNonces(c.commonDir);
		if (opened.fault) return { ok: false, errors: [`HOOK_FAULT: ${opened.fault}`], required, quorumMode, hookFault: true, exitCode: 2 };
		spent = opened.store;
	}
	const nonceOk = typeof receipt.promoNonce === 'string' && receipt.promoNonce.trim() !== '';
	if (!nonceOk) errors.push('PROMOTION_NONCE: no promoNonce');
	else if (!spent || typeof spent.has !== 'function' || typeof spent.add !== 'function') errors.push('PROMOTION_NONCE: no spent-nonce store');
	else if (spent.has(receipt.promoNonce)) errors.push('PROMOTION_REPLAY: the nonce is spent');
	// Each row counts under the family its model is of; a legacy claude key is anthropic only for an anthropic model.
	const passing = [];
	if (!isObject(receipt.families)) errors.push('PROMOTION_FAMILIES: there is no families map');
	else {
		for (const [key, row] of Object.entries(receipt.families)) {
			const claimed = key === 'claude' ? 'anthropic' : key;
			if (!SENIOR_FAMILIES.includes(claimed)) { errors.push(`FAMILY_UNKNOWN: ${key}`); continue; }
			if (!isObject(row)) { errors.push(`FAMILY_ROW: ${key} is not an object`); continue; }
			if (modelFamilyOf(row.model) !== claimed) { errors.push(`FAMILY_CLAIM_CONFLICT: row ${key} names a model of ${modelFamilyOf(row.model) || 'no known family'}`); continue; }
			if (passing.includes(claimed)) { errors.push(`FAMILY_DUPLICATE: ${claimed} has two rows`); continue; }
			// A row under its bar fails the whole promotion: a dissenting family is never outvoted.
			const bad = rowErrors(key, row, c.anchorSha256);
			if (bad.length) errors.push(...bad);
			else passing.push(claimed);
		}
	}
	const live = liveSeniorFamilies(c.liveModels);
	const counted = passing.filter((f) => live.includes(f));
	if (live.length < 2) {
		errors.push(`QUORUM_UNDER_2: ${live.length} live senior famil${live.length === 1 ? 'y' : 'ies'}`);
	} else if (counted.length < 3) {
		// The 2-of-4 path: only off the latch, with the deferred third-family check and a verified outage receipt.
		if (latch.on) errors.push(`LEGACY_FIXED_3: the rollback latch holds the quorum at 3 (${counted.length} passing)`);
		else {
			required = 2;
			if (receipt.deferredThirdFamilyCheck !== true) errors.push('QUORUM_3: 2-of-4 needs deferredThirdFamilyCheck');
			const outage = c.outageReceipt;
			errors.push(...outageErrors(outage, { key: c.key, repoRoot: c.repoRoot, planSha256: c.planSha256, now, up: upFamilies(c.liveModels), live }));
			if (isObject(outage)) {
				if (outage.nonce === receipt.promoNonce) errors.push('OUTAGE_NONCE: the outage nonce is the promotion nonce');
				if (receipt.outageNonce !== outage.nonce) errors.push('OUTAGE_NONCE: the promotion names another outage receipt');
			}
			if (live.length >= 3) errors.push(`QUORUM_3: ${live.length} senior families are live, so 3 must pass`);
			if (counted.length < 2) errors.push(`QUORUM_2: ${counted.length} live families pass`);
		}
	}
	if (errors.length === 0) spent.add(receipt.promoNonce);
	return done(errors);
}

module.exports = {
	SENIOR_FAMILIES,
	POLICY_MODES,
	PROMOTION_SCHEMA,
	OUTAGE_SCHEMA,
	canonicalModelId,
	modelFamilyOf,
	effectiveRank,
	liveSeniorFamilies,
	signReceipt,
	verifyPromotion,
	writeRollbackLatch,
};
