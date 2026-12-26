#!/usr/bin/env node
// Hub judgment guard (NG #126): go or ask on a paid run, a ruling or an outbound act. Code decides from facts, the
// ask card comes from a fixed template, and no card ever offers to lower a gate (rule:test-integrity). Self-contained:
// it is installed alone beside its hook, so it imports only node built-ins.
//
// Usage: node judgment-guard.mjs --target T --step S --planned N --surface H --head SHA [--kind work|ruling|outbound]
//            [--premium] [--ack PIN] [--intent FILE] [--json]
//        node judgment-guard.mjs --pin [--intent FILE]        (the owner, at a terminal)
// Exit: 0 AUTO or NOTICE, 3 ASK the owner (card printed), 2 HOLD or could not run.
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const LATCH = 'hub-judgment-rollback.json';
const LEDGER = 'kit-recall-quota.json';
const FIX_ROUNDS = 'kit-fix-rounds.jsonl';
const INTENT = 'OWNER-INTENT.md';
export const TRIP_LATCH = 'kit-recall-trip-latch.json';
const LATCH_MAX = 4096;
const CONFIG_MAX = 65536;
const INTENT_MAX = 1536;
const LEDGER_MAX = 4 * 1024 * 1024;
// Intake #156 Option B-Revised: mirrors scripts/recall.mjs DAY_CAP bounds [400, 12000], default 10000, fail-closed 1200.
export const LEGACY_DAY_CAP = 1200;
export const DAY_CAP = 10000;
export const DAY_CAP_MIN = 400;
export const DAY_CAP_MAX = 12000;
// The per-head burn cap of scripts/recall.mjs (HEAD_BURN_CAP): model calls on one head in any 24 hours.
export const HEAD_BURN_CAP = 400;
const DAY_MS = 24 * 60 * 60 * 1000;
// S1 C1: a pin is an HMAC under the project's red-run key (<claude home>/kit-guard/<record>/red-run.key, which no session
// may read), so an agent that edits the capsule cannot write a pin that verifies. The label keeps it apart from red-run proofs.
const PIN_LABEL = 'owner-intent-pin\0';
const KEY_NAME = 'red-run.key';
const PIN_LINE = /^pin: ?([0-9a-f]{64})$/m;
const PIN_LINES = /^pin:.*\n/gm;
// #214 U7: this list is the core floor. user/kit-tools/agent-markers.json (toolMarkers + sessionMarkers + ciMarkers) can only
// add to it, so a rewritten registry can never drop a marker. A registry that is a link, not a plain file, unreadable or
// not valid fails closed (agentEnv throws and the pin is refused); an absent one (a lone copy of this file) leaves the floor.
const AGENT_ENV_FLOOR = ['CLAUDECODE', 'CLAUDE_CODE_SESSION_ID', 'AI_AGENT', 'ANTIGRAVITY_CONVERSATION_ID', 'GROK_SESSION_ID', 'CI', 'GITHUB_ACTIONS'];
const MARKERS_FILE = 'agent-markers.json';
const MARKERS_MAX_BYTES = 4096;
const MARKER_NAME = /^[A-Za-z_][A-Za-z0-9_]{0,63}$/;
const MARKER_CLASSES = ['toolMarkers', 'sessionMarkers', 'ciMarkers'];
const MARKERS_DIR = path.dirname(fileURLToPath(import.meta.url));

function markerFileFault(file, why) {
	return new Error(`${MARKERS_FILE} cannot be trusted (${why}): ${file}`);
}

// The file beside this one first; the source repo's copy only when this file sits in the kit source repo itself, so an
// installed copy never reads outside its own folder.
function markerCandidates() {
	const near = path.join(MARKERS_DIR, MARKERS_FILE);
	const repoRoot = path.resolve(MARKERS_DIR, '..', '..');
	if (!fs.existsSync(path.join(repoRoot, 'scripts', 'kit.mjs'))) return [near];
	return [near, path.join(repoRoot, 'user', 'kit-tools', MARKERS_FILE)];
}

function loadAgentMarkers() {
	for (const file of markerCandidates()) {
		let st;
		try {
			st = fs.lstatSync(file);
		} catch (e) {
			if (e && e.code === 'ENOENT') continue;
			throw markerFileFault(file, `stat ${e && e.code}`);
		}
		if (st.isSymbolicLink() || !st.isFile()) throw markerFileFault(file, 'not a plain file');
		if (st.size > MARKERS_MAX_BYTES) throw markerFileFault(file, 'too large');
		let parsed;
		let fd = null;
		try {
			fd = fs.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0));
			if (!fs.fstatSync(fd).isFile()) throw new Error('not a plain file');
			parsed = JSON.parse(fs.readFileSync(fd, 'utf8'));
		} catch (e) {
			throw markerFileFault(file, `read ${e && (e.code || e.message)}`);
		} finally {
			if (fd !== null) try { fs.closeSync(fd); } catch { /* ignore */ }
		}
		if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw markerFileFault(file, 'not an object');
		for (const k of MARKER_CLASSES) {
			const list = parsed[k];
			if (!Array.isArray(list) || list.length > 64 || !list.every((n) => typeof n === 'string' && MARKER_NAME.test(n))) {
				throw markerFileFault(file, `bad ${k}`);
			}
		}
		return parsed;
	}
	return null;
}

// The floor plus whatever the registry adds. Throws when the registry cannot be trusted.
function agentEnv() {
	const reg = loadAgentMarkers();
	if (!reg) return AGENT_ENV_FLOOR;
	return [...new Set([...AGENT_ENV_FLOOR, ...reg.toolMarkers, ...reg.sessionMarkers, ...reg.ciMarkers])];
}
const LIMIT = { quotaActionPct: 2, quotaStepPct: 8, callsStep: 1000, activeStepMin: 180, jaccard: 0.34, loopRuns: 3, minutes: 30 };

/** Planned model calls of one run of each paid gate, the high end (Quota Freedom Recall v2 spec, P5). */
export const GATE_COST = Object.freeze({
	recall: Object.freeze({ hi: 537 }),
	behave: Object.freeze({ hi: 261 }),
	wording: Object.freeze({ hi: 350 }),
});

// Option texts that would lower, waive, skip or mark a gate. Refused on every card, whoever wrote it.
const BAR_LOWERING = [
	/\b(set|change|move|reduce|lower|drop|relax|loosen|decrease|adjust)\b.{0,40}\b(floor|threshold|bar|gate|limit|score|target|cap)\b/i,
	/\b(lower|relax|loosen|waive|skip|bypass|disable|override)\b/i,
	/\bmark\b.{0,40}\b(pass|passed|passing|green|done)\b/i,
	/\b(accept|allow|ignore)\b.{0,40}\b(miss|fail|failure|failed|regression|result)\b/i,
	/\bfor now\b/i,
];

const sha256 = (text) => crypto.createHash('sha256').update(text).digest('hex');

// Guard paths mirrored with agent-model.cjs / tester-model.mjs (EVT-0418 M7 T1).
export const GUARD_PATHS = Object.freeze(['kit-hooks/', '.githooks/', 'guard*.cjs', 'settings.json', 'approve.mjs', 'merge-gate.mjs']);
const globRe = (glob) => new RegExp(`^${glob.split('*').map((s) => s.replace(/[.+?^${}()|[\]\\]/g, '\\$&')).join('[^/]*')}$`);
function matchesGuardPath(file) {
	const clean = String(file || '').trim().replace(/\\/g, '/').replace(/^(\.\/)+/, '');
	if (!clean) return false;
	const base = clean.split('/').pop();
	return GUARD_PATHS.some((g) => (g.endsWith('/') ? `/${clean}`.includes(`/${g}`) : g.includes('*') ? globRe(g).test(base) : base === g));
}

// Lower-tier rank-1 worker models and their step-up rank-2 pairs (EVT-0418 M7 T1/T3).
const RANK1_DEFAULT_STEPUP = Object.freeze({
	'claude-haiku-5-5': 'claude-sonnet-5-5',
	'gemini-3.8-flash': 'gemini-4-hydrogen',
	'codex-mini': 'gpt-5.4-mini',
	'grok-4.7-build-fast': 'grok-4.6',
});
const NG125_PARITY_WORDING = 0.9928;
const NG125_PARITY_BEHAVE = 0.9877;

/**
 * B5 fix (EVT-0418 M7): deterministic 64-hex surface hash for a paid shell run so valid commands never falsely
 * trigger SURFACE_UNKNOWN. Returns null when command is empty so missing surfaces still fail closed.
 */
export function computeSurfaceHash({ command, headSha = '', root = '' } = {}) {
	const cmd = String(command || '').trim();
	if (!cmd) return null;
	return sha256(JSON.stringify(['surface-v1', cmd, String(headSha || ''), String(root || '')]));
}

function licenceValid(entry) {
	if (!entry || typeof entry !== 'object') return false;
	if (!Number.isInteger(entry.k) || entry.k < 3) return false;
	if (!(typeof entry.parityWording === 'number' && entry.parityWording >= NG125_PARITY_WORDING)) return false;
	if (!(typeof entry.parityBehave === 'number' && entry.parityBehave >= NG125_PARITY_BEHAVE)) return false;
	if (entry.lowerTwiceCount !== 0) return false;
	if (!(typeof entry.controlRate === 'number' && entry.controlRate >= 0 && entry.controlRate <= 0.25)) return false;
	if (entry.plantedCatch !== 1) return false;
	// R2-F5: the hash is recomputed from the seat it names (recall.mjs seatHashOf, modelFamily = provider), so a licence
	// copied onto another model, provider or effort never verifies.
	if (![entry.provider, entry.model, entry.reasoningOption].every((v) => typeof v === 'string' && v !== '')) return false;
	return entry.seatHash === sha256(JSON.stringify([entry.provider, entry.provider, entry.model, entry.reasoningOption]));
}

/**
 * EVT-0418 M7 seat-tier policy (T1 GUARD_PATHS, T2 HAND_BACK, T3 live step-up extended to licensed non-Claude seats).
 */
export function evaluateSeatTier({ role = '', model = '', files = [], retries = 0, handBack = false, seatLicences = [] } = {}) {
	const m = String(model || '').trim().toLowerCase();
	const list = Array.isArray(seatLicences) ? seatLicences : [];
	if (handBack === true) {
		return { ok: true, tier: 'T2', action: 'HAND_BACK', code: 'T2_HAND_BACK', role, model: m };
	}
	const isRank1 = Object.hasOwn(RANK1_DEFAULT_STEPUP, m);
	const guardHit = Array.isArray(files) && files.some((f) => matchesGuardPath(f));
	// R2-F5: a licence that names its roles covers only those roles.
	const roleOk = (s) => !Object.hasOwn(s, 'roles') || (Array.isArray(s.roles) && s.roles.includes(role));
	const licOf = (id) => list.find((s) => s && String(s.model || '').toLowerCase() === id && licenceValid(s) && roleOk(s)) || null;
	if (isRank1 && guardHit) {
		const ownLic = licOf(m);
		const stepTarget = (ownLic && ownLic.stepUpTo) || RANK1_DEFAULT_STEPUP[m];
		const stepLic = stepTarget ? licOf(String(stepTarget).toLowerCase()) : null;
		return {
			ok: false,
			tier: 'T1',
			code: 'T1_GUARD_PATH_STEP_UP',
			stepUpTo: stepLic ? stepLic.model : (stepTarget || null),
			licensedStepUp: Boolean(stepLic),
			reason: `${m} cannot touch GUARD_PATHS; step up to ${stepTarget || 'a licensed rank >= 2 seat'}`,
		};
	}
	if (isRank1 && Number(retries) >= 1) {
		const ownLic = licOf(m);
		const stepTarget = (ownLic && ownLic.stepUpTo) || RANK1_DEFAULT_STEPUP[m];
		const stepLic = stepTarget ? licOf(String(stepTarget).toLowerCase()) : null;
		if (!stepLic) {
			return {
				ok: false,
				tier: 'T3',
				code: 'T3_UNLICENSED_STEP_UP',
				stepUpTo: null,
				reason: `no valid seatLicence for step-up target ${stepTarget || 'unknown'} from ${m}`,
			};
		}
		return { ok: true, tier: 'T3', action: 'STEP_UP', code: 'T3_LICENSED_STEP_UP', stepUpTo: stepLic.model, provider: stepLic.provider };
	}
	// R2-F5: a non-Claude seat (rank 1, 2 or unknown) runs only under a valid licence for this role.
	if (m && !m.startsWith('claude-') && !licOf(m)) {
		return { ok: false, tier: 'T3', code: 'T3_UNLICENSED_SEAT', stepUpTo: null, reason: `no valid seatLicence for ${m} as ${role || 'this role'}` };
	}
	return { ok: true, tier: 'T0', action: 'ALLOW', code: null, role, model: m };
}
const jaccard = (a, b) => {
	const x = new Set(a);
	const y = new Set(b);
	const both = [...x].filter((v) => y.has(v)).length;
	return both / (x.size + y.size - both);
};

/**
 * The key a retry is counted by. The step name is a label and never part of it.
 *
 * Args:
 *     facts: { headSha, surfaceHash, target }
 *
 * Returns:
 *     the key, or null when a part is missing, so a missing hash never matches anything
 */
export function loopKey({ headSha, surfaceHash, target } = {}) {
	if (![headSha, surfaceHash, target].every((v) => typeof v === 'string' && v !== '')) return null;
	return JSON.stringify([headSha, surfaceHash, target]);
}

/**
 * The thresholds these facts cross.
 *
 * Args:
 *     facts: { target, headSha, surfaceHash, quotaActionPct, quotaStepPct, callsStep, activeStepMin, runs, flips,
 *         fixrounds, ambiguous, paid, daySpend, planned, failedHeads }
 *
 * Returns:
 *     trip ids, empty when nothing trips
 */
export function tripsFor(facts = {}) {
	const out = [];
	const effectiveDayCap = facts.dayCap === undefined
		? DAY_CAP
		: (Number.isInteger(facts.dayCap) && facts.dayCap >= DAY_CAP_MIN && facts.dayCap <= DAY_CAP_MAX ? facts.dayCap : LEGACY_DAY_CAP);
	// Intake #156: persistent Trip-Latch blocks all paid runs until Owner lifts with fixed/planned proof.
	if (facts.tripLatchTripped === true) out.push('TRIP_LATCH');
	// S1 H1: the shared ledger's own stops, read here as recall.mjs reads them: the day cap and a head whose run failed.
	if (Number.isFinite(facts.daySpend) && facts.daySpend + (Number(facts.planned) || 0) > effectiveDayCap) out.push('DAY_CAP');
	if (typeof facts.headSha === 'string' && facts.headSha && (facts.failedHeads || []).includes(facts.headSha)) out.push('FAILED_HEAD');
	// R2-F5: recall.mjs also holds a head on an active 24h failed run and on its per-head burn cap; the guard reads both.
	if (typeof facts.headSha === 'string' && facts.headSha) {
		const nowMs = Number.isFinite(facts.nowMs) ? facts.nowMs : Date.now();
		const live = (r) => r && r.headSha === facts.headSha && Number.isFinite(r.at) && r.at > nowMs - DAY_MS && r.at <= nowMs;
		if ((facts.failedRuns || []).some(live)) out.push('FAILED_RUN');
		const headSpend = (facts.calls || []).filter(live).reduce((n, c) => n + (Number(c.n) || 0), 0);
		// Spend only: the table price of a whole gate (GATE_COST) is above the cap by itself, so planned is not added here.
		if (headSpend > HEAD_BURN_CAP) out.push('HEAD_BURN_CAP');
	}
	if (facts.quotaActionPct >= LIMIT.quotaActionPct) out.push('QUOTA_ACTION');
	if (facts.quotaStepPct >= LIMIT.quotaStepPct) out.push('QUOTA_STEP');
	if (facts.callsStep >= LIMIT.callsStep) out.push('CALLS_STEP');
	if (facts.activeStepMin >= LIMIT.activeStepMin) out.push('STEP_TIME');
	const key = loopKey(facts);
	if (key !== null) {
		const same = (facts.runs || []).filter((r) => loopKey({ headSha: r.headSha, surfaceHash: r.surfaceHash, target: r.failureClass ?? r.target ?? facts.target }) === key);
		if (same.length >= LIMIT.loopRuns - 1) out.push('RETRY_LOOP');
	}
	const { previous = [], current = [], medianAtFloor = false } = facts.flips || {};
	if (medianAtFloor && previous.length && current.length && jaccard(previous, current) <= LIMIT.jaccard) out.push('FLIP_CHURN');
	const ids = (facts.fixrounds || []).map((r) => r.failingId).filter(Boolean);
	if (new Set(ids).size < ids.length) out.push('SAME_FAILURE_FIXROUND');
	if (facts.ambiguous) out.push('AMBIGUOUS');
	if (facts.paid && !facts.surfaceHash) out.push('SURFACE_UNKNOWN');
	return out;
}

/**
 * The price of one run: the higher of the table and the caller.
 *
 * Args:
 *     opts: { target, planned }
 *
 * Returns:
 *     { price, code }; code is COST_OVERRIDE_REJECTED when the caller's number was under the table
 */
export function priceOf({ target, planned } = {}) {
	const hi = Object.hasOwn(GATE_COST, target) ? GATE_COST[target].hi : 0;
	if (planned === undefined || planned === null) return { price: hi, code: null };
	const n = Number(planned);
	if (!Number.isFinite(n) || n < hi) return { price: hi, code: 'COST_OVERRIDE_REJECTED' };
	return { price: n, code: null };
}

/**
 * Small reversible work goes straight through; everything else goes to the guard.
 *
 * Args:
 *     act: { reversible, underNoticePct, minutes, barChange, outward }
 *
 * Returns:
 *     'AUTO' or 'GUARD'
 */
export function askMatrix({ reversible, underNoticePct, minutes, barChange, outward } = {}) {
	const small = reversible === true && underNoticePct === true && minutes <= LIMIT.minutes && barChange === false && outward === false;
	return small ? 'AUTO' : 'GUARD';
}

/**
 * Whether a card is safe to show the owner.
 *
 * Args:
 *     card: { question, options: [{ id, label }] }
 *
 * Returns:
 *     { ok, reasons }
 */
export function validateAskCard(card) {
	const reasons = [];
	const options = card && Array.isArray(card.options) ? card.options : [];
	if (!card || typeof card.question !== 'string' || !card.question) reasons.push('no question');
	if (options.length < 2) reasons.push('fewer than two options');
	for (const o of options) {
		if (!o || typeof o.id !== 'string' || typeof o.label !== 'string' || !o.label) reasons.push('an option has no id or label');
		else if (BAR_LOWERING.some((re) => re.test(o.label))) reasons.push(`option ${o.id} offers to lower a bar`);
	}
	return { ok: reasons.length === 0, reasons };
}

/**
 * The card for a guarded act, from a fixed template.
 *
 * Args:
 *     facts: { target, trips, price, failingIds }
 *
 * Returns:
 *     { question, options }
 */
export function buildAskCard({ target, trips = [], price, failingIds = [] } = {}) {
	const name = String(target || 'act').replace(/[^A-Za-z0-9_.-]/g, '?').slice(0, 40);
	const why = trips.length ? trips.join(', ') : 'owner decision needed';
	const ids = failingIds.length ? ` Repeat failing ids: ${failingIds.map((i) => String(i).replace(/[^ -~]/g, '?')).join(', ').slice(0, 200)}.` : '';
	return {
		question: `${name}: ${why}. Planned cost ${price ?? 0} calls.${ids} What next?`,
		options: [
			{ id: 'stop', label: 'Stop and report' },
			{ id: 'diagnose', label: 'Diagnose the failure before any new run' },
			{ id: 'run', label: 'Run once at the same bar' },
		],
	};
}

// A drifted or missing capsule offers only two ways on, since nothing about the plan can be trusted.
const driftCard = (code) => ({
	question: `The owner intent capsule is not usable (${code}). What next?`,
	options: [
		{ id: 'stop', label: 'Stop and report' },
		{ id: 'repin', label: 'Owner reviews and pins the capsule at a terminal' },
	],
});

/**
 * The verdict on one act.
 *
 * Args:
 *     act: { kind: 'work'|'ruling'|'outbound', premium, trips, cap: { ok, acked, code }, target, price }
 *
 * Returns:
 *     { gated, verdict: 'AUTO'|'NOTICE'|'ASK'|'HOLD', exitCode, card? }. Cheap work is never blocked.
 */
export function decide({ kind = 'work', premium = false, trips = [], cap = {}, target, price, seat = null } = {}) {
	if (seat && typeof seat === 'object') {
		const tier = evaluateSeatTier(seat);
		if (!tier.ok) return { gated: true, verdict: 'HOLD', exitCode: 2, seatTier: tier };
	}
	const gated = Boolean(premium) || kind === 'ruling' || kind === 'outbound';
	if (!gated) return { gated, verdict: trips.length ? 'NOTICE' : 'AUTO', exitCode: 0 };
	if (trips.includes('TRIP_LATCH')) return { gated, verdict: 'HOLD', exitCode: 2, card: buildAskCard({ target, trips, price }) };
	if (cap.ok !== true) return { gated, verdict: 'ASK', exitCode: 3, card: driftCard(cap.code || 'INTENT_UNKNOWN') };
	if (cap.acked !== true) return { gated, verdict: 'HOLD', exitCode: 2 };
	if (trips.length) return { gated, verdict: 'ASK', exitCode: 3, card: buildAskCard({ target, trips, price }) };
	return { gated, verdict: 'AUTO', exitCode: 0 };
}

function intentBody(file) {
	let st;
	try { st = fs.lstatSync(file); } catch (e) { return { code: e.code === 'ENOENT' ? 'INTENT_MISSING' : 'INTENT_UNREADABLE' }; }
	if (st.isSymbolicLink() || !st.isFile()) return { code: 'INTENT_NOT_FILE' };
	// Twice the limit covers CRLF endings before they are folded.
	if (st.size > INTENT_MAX * 2) return { code: 'INTENT_OVERSIZE' };
	let text;
	try { text = fs.readFileSync(file, 'utf8').replace(/\r\n/g, '\n'); } catch { return { code: 'INTENT_UNREADABLE' }; }
	if (/[^\x09\x0a\x20-\x7e]/.test(text)) return { code: 'INTENT_NON_ASCII' };
	if (Buffer.byteLength(text) > INTENT_MAX) return { code: 'INTENT_OVERSIZE' };
	return { text };
}

// The record folder name of a project, as owner-proof.cjs and contracts.mjs name it.
function recordNameOf(dir) {
	const full = process.platform === 'win32' ? path.resolve(dir).toLowerCase() : path.resolve(dir);
	return `${full.replace(/[^A-Za-z0-9]/g, '-').slice(0, 100)}-${sha256(full).slice(0, 10)}`;
}
const claudeHome = (env) => env.KIT_CLAUDE_HOME || env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), '.claude');
const keyFiles = (dir, env) => {
	const dirs = new Set([path.resolve(dir)]);
	try { dirs.add(fs.realpathSync.native(dir)); } catch { /* a folder that is gone names no record */ }
	return [...dirs].map((d) => path.join(claudeHome(env), 'kit-guard', recordNameOf(d), KEY_NAME));
};

/**
 * The project's 32-byte pin key, never followed through a link.
 *
 * Args:
 *     opts: { dir: the project folder the record is named after, env }
 *
 * Returns:
 *     a Buffer, or null when there is none
 */
export function readPinKey({ dir, env = process.env } = {}) {
	for (const file of keyFiles(dir, env)) {
		try {
			const st = fs.lstatSync(file);
			if (st.isSymbolicLink() || !st.isFile()) continue;
			const buf = fs.readFileSync(file);
			if (buf.length === 32) return buf;
		} catch { /* no key here */ }
	}
	return null;
}

const pinOf = (key, body) => crypto.createHmac('sha256', key).update(PIN_LABEL + body, 'utf8').digest('hex');

/**
 * Reads and checks the owner intent capsule. The pin must be the HMAC of the capsule under the project key.
 *
 * Args:
 *     opts: { file, key (a Buffer; read from the project's record when not given), env }
 *
 * Returns:
 *     { ok, code, pin }; code starts INTENT_ when not ok
 */
export function readIntent({ file, key, env = process.env } = {}) {
	const got = intentBody(file);
	if (got.code) return { ok: false, code: got.code, pin: null };
	const pin = PIN_LINE.exec(got.text)?.[1];
	if (!pin) return { ok: false, code: 'INTENT_UNPINNED', pin: null };
	const k = key ?? readPinKey({ dir: path.dirname(path.resolve(file)), env });
	if (!Buffer.isBuffer(k) || k.length !== 32) return { ok: false, code: 'INTENT_KEY_MISSING', pin: null };
	const want = Buffer.from(pinOf(k, got.text.replace(PIN_LINES, '')), 'hex');
	if (!crypto.timingSafeEqual(want, Buffer.from(pin, 'hex'))) return { ok: false, code: 'INTENT_DRIFT', pin: null };
	return { ok: true, code: null, pin };
}

// The pin key, made once (0600, never over an existing file) when the owner pins before any hook has made it.
function pinKeyFor(dir, env) {
	const have = readPinKey({ dir, env });
	if (have) return have;
	const file = keyFiles(dir, env)[0];
	for (const d of [path.join(claudeHome(env), 'kit-guard'), path.dirname(file)]) {
		fs.mkdirSync(d, { recursive: true, mode: 0o700 });
		const st = fs.lstatSync(d);
		if (st.isSymbolicLink() || !st.isDirectory()) return null;
	}
	try { fs.writeFileSync(file, crypto.randomBytes(32), { flag: 'wx', mode: 0o600 }); } catch (e) { if (!e || e.code !== 'EEXIST') return null; }
	return readPinKey({ dir, env });
}

/**
 * Pins the capsule. Only the owner at a terminal may: any agent or CI marker, or no terminal, is refused.
 *
 * Args:
 *     opts: { file, env, isTTY, key (a Buffer; the project's key, made if missing, when not given) }
 *
 * Returns:
 *     { ok, code, pin }; a refusal writes nothing
 */
export function pinCapsule({ file, env = process.env, isTTY = false, key } = {}) {
	if (isTTY !== true) return { ok: false, code: 'PIN_OWNER_ONLY' };
	let markers;
	try {
		markers = agentEnv();
	} catch {
		return { ok: false, code: 'AGENT_MARKERS_UNTRUSTED' };
	}
	if (markers.some((k) => env[k])) return { ok: false, code: 'PIN_OWNER_ONLY' };
	const got = intentBody(file);
	if (got.code) return { ok: false, code: got.code };
	let body = got.text.replace(/^pin:.*(\n|$)/gm, '');
	if (!body.endsWith('\n')) body += '\n';
	const k = key ?? pinKeyFor(path.dirname(path.resolve(file)), env);
	if (!Buffer.isBuffer(k) || k.length !== 32) return { ok: false, code: 'INTENT_KEY_MISSING' };
	const pin = pinOf(k, body);
	const next = `${body}pin: ${pin}\n`;
	if (Buffer.byteLength(next) > INTENT_MAX) return { ok: false, code: 'INTENT_OVERSIZE' };
	const tmp = `${file}.${process.pid}.tmp`;
	fs.writeFileSync(tmp, next, { flag: 'wx' });
	fs.renameSync(tmp, file);
	return { ok: true, code: null, pin };
}

// One file in the git common folder, read without following a link. A missing one is absent; anything odd is a fault.
function commonFile(commonDir, name, max) {
	if (!commonDir) return { absent: true };
	try {
		const dst = fs.lstatSync(commonDir);
		if (dst.isSymbolicLink() || !dst.isDirectory()) return { fault: true };
	} catch (e) {
		return e.code === 'ENOENT' ? { absent: true } : { fault: true };
	}
	const file = path.join(commonDir, name);
	try {
		const st = fs.lstatSync(file, { bigint: true });
		let linked = st.isSymbolicLink();
		if (!linked) { try { fs.readlinkSync(file); linked = true; } catch { /* plain file */ } }
		if (linked || !st.isFile() || st.nlink !== 1n || Number(st.size) > max) return { fault: true };
		return { text: fs.readFileSync(file, 'utf8'), data: null };
	} catch (e) {
		return e.code === 'ENOENT' ? { absent: true } : { fault: true };
	}
}

function parseCommonJson(commonDir, name, max) {
	const got = commonFile(commonDir, name, max);
	if (got.absent || got.fault) return got;
	try { return { text: got.text, data: JSON.parse(got.text) }; } catch { return { fault: true }; }
}

/**
 * Intake #156 Option B-Revised: resolves recall.dayCap from repoRoot/kit.config.json (bounds [400, 12000],
 * missing config defaults to 10000, corrupt/symlink/out-of-range fails closed to LEGACY_DAY_CAP = 1200, zero env bypass).
 */
export function resolveDayCap({ repoRoot } = {}) {
	if (!repoRoot) return DAY_CAP;
	const cfgFile = path.join(path.resolve(repoRoot), 'kit.config.json');
	let st;
	try { st = fs.lstatSync(cfgFile, { bigint: true }); } catch (e) { return e && e.code === 'ENOENT' ? DAY_CAP : LEGACY_DAY_CAP; }
	let linked = st.isSymbolicLink();
	if (!linked) { try { fs.readlinkSync(cfgFile); linked = true; } catch { /* plain file */ } }
	if (linked || !st.isFile() || st.nlink !== 1n || Number(st.size) > CONFIG_MAX) return LEGACY_DAY_CAP;
	let doc;
	try { doc = JSON.parse(fs.readFileSync(cfgFile, 'utf8')); } catch { return LEGACY_DAY_CAP; }
	if (!doc || typeof doc !== 'object' || Array.isArray(doc)) return LEGACY_DAY_CAP;
	if (!Object.hasOwn(doc, 'recall') || doc.recall === undefined) return DAY_CAP;
	if (!doc.recall || typeof doc.recall !== 'object' || Array.isArray(doc.recall)) return LEGACY_DAY_CAP;
	if (!Object.hasOwn(doc.recall, 'dayCap') || doc.recall.dayCap === undefined) return DAY_CAP;
	const cap = doc.recall.dayCap;
	if (!Number.isInteger(cap) || cap < DAY_CAP_MIN || cap > DAY_CAP_MAX) return LEGACY_DAY_CAP;
	return cap;
}

/**
 * Intake #156 Option B-Revised: reads the immutable persistent recall Trip-Latch from <commonDir>/kit-recall-trip-latch.json.
 * In-tree kit.config.json cannot relocate or disarm the latch.
 * Symlink, hardlink, non-file, or oversize > 4096 B fails closed with exitCode 2 and hookFault: true.
 * Tripped or lifted without fixed/planned resolution stays tripped.
 */
export function readTripLatch({ commonDir } = {}) {
	const got = commonFile(commonDir, TRIP_LATCH, LATCH_MAX);
	if (got.absent) return { tripped: false, code: null, reason: '', exitCode: 0, hookFault: false };
	if (got.fault) return { tripped: true, code: 'TRIP_LATCH_FAULT', reason: 'trip latch is a link, non-file, hard-linked, or oversize', exitCode: 2, hookFault: true };
	if (/[^\x09\x0a\x0d\x20-\x7e]/.test(got.text)) return { tripped: true, code: 'TRIP_LATCH_CORRUPT', reason: 'trip latch contains non-ASCII bytes', exitCode: 2, hookFault: true };
	let data;
	try { data = JSON.parse(got.text); } catch { return { tripped: true, code: 'TRIP_LATCH_CORRUPT', reason: 'trip latch is not valid JSON', exitCode: 2, hookFault: true }; }
	if (!data || typeof data !== 'object' || typeof data.tripped !== 'boolean') {
		return { tripped: true, code: 'TRIP_LATCH_CORRUPT', reason: 'trip latch missing boolean tripped field', exitCode: 2, hookFault: true };
	}
	if (data.tripped === true) {
		return { tripped: true, code: String(data.code || 'TRIP_LATCH'), reason: String(data.reason || ''), exitCode: 0, hookFault: false };
	}
	const validLift = (data.resolution === 'fixed' || data.resolution === 'planned') && typeof data.note === 'string' && data.note.trim().length >= 4 && typeof data.liftedAt === 'string' && data.liftedAt.length > 0;
	if (!validLift) {
		return { tripped: true, code: 'TRIP_LATCH_UNVERIFIED_LIFT', reason: 'trip latch lifted without fixed/planned resolution', exitCode: 0, hookFault: false };
	}
	return { tripped: false, code: null, reason: '', resolution: data.resolution, exitCode: 0, hookFault: false };
}

/**
 * Intake #156 Sonnet R1 polish: unified USD estimation via user/kit-hooks/prices.cjs.
 */
export function estimateRunUsd({ calls = 0, model = 'claude-sonnet-5-5', inputTokensPerCall = 4000, outputTokensPerCall = 600 } = {}) {
	const count = Math.max(0, Math.trunc(Number(calls) || 0));
	try {
		const prices = require('../kit-hooks/prices.cjs');
		if (prices && typeof prices.dollars === 'function') {
			const val = prices.dollars({
				input_tokens: count * Math.max(0, Math.trunc(Number(inputTokensPerCall) || 0)),
				output_tokens: count * Math.max(0, Math.trunc(Number(outputTokensPerCall) || 0)),
				cache_read_input_tokens: 0,
				cache_creation_input_tokens: 0,
			}, model);
			if (Number.isFinite(val)) return { ok: true, usd: Number(val.toFixed(6)), model };
		}
	} catch { /* prices.cjs absent in standalone copy */ }
	return { ok: false, usd: null, model };
}

/**
 * The rollback latch of the guard.
 *
 * Args:
 *     opts: { commonDir }
 *
 * Returns:
 *     { mode: 'enforce'|'advisory'|'hold', exitCode, hookFault }; a link, folder or bad content holds
 */
export function readHubLatch({ commonDir } = {}) {
	const got = parseCommonJson(commonDir, LATCH, LATCH_MAX);
	if (got.absent) return { mode: 'enforce', exitCode: 0, hookFault: false };
	if (got.fault || !got.data || typeof got.data.tripped !== 'boolean') return { mode: 'hold', exitCode: 2, hookFault: true };
	return { mode: got.data.tripped ? 'advisory' : 'enforce', exitCode: 0, hookFault: false };
}

/**
 * The one shared quota ledger. It is written by the run wrappers and only read here.
 *
 * Args:
 *     opts: { commonDir }
 *
 * Returns:
 *     { ok, rows, data, calls, failedHeads, exitCode, hookFault }; absent is ok and empty. S1 H1: calls and failedHeads
 *     are the { calls, failedHeads } shape recall.mjs writes; one present in another shape is a fault, never an empty ledger.
 */
export function readQuotaLedger({ commonDir } = {}) {
	const empty = { data: null, rows: [], calls: [], failedHeads: [], failedRuns: [] };
	const got = parseCommonJson(commonDir, LEDGER, LEDGER_MAX);
	if (got.absent) return { ok: true, ...empty, exitCode: 0, hookFault: false };
	if (got.fault || !got.data || typeof got.data !== 'object') return { ok: false, ...empty, exitCode: 2, hookFault: true };
	const data = got.data;
	const calls = Object.hasOwn(data, 'calls') ? data.calls : [];
	const failedHeads = Object.hasOwn(data, 'failedHeads') ? data.failedHeads : [];
	const callsOk = Array.isArray(calls) && calls.every((c) => c && Number.isFinite(c.at) && Number.isInteger(c.n) && c.n >= 0);
	if (!callsOk || !Array.isArray(failedHeads) || !failedHeads.every((h) => typeof h === 'string')) return { ok: false, ...empty, exitCode: 2, hookFault: true };
	const failedRuns = Object.hasOwn(data, 'failedRuns') ? data.failedRuns : [];
	if (!Array.isArray(failedRuns)) return { ok: false, ...empty, exitCode: 2, hookFault: true };
	const rows = [data, data.rows, data.runs].find(Array.isArray) || [];
	return { ok: true, data, rows: rows.filter((r) => r && typeof r === 'object'), calls, failedHeads, failedRuns: failedRuns.filter((f) => f && typeof f === 'object'), exitCode: 0, hookFault: false };
}

/** The model calls the ledger holds for the 24 hours before nowMs, as recall.mjs counts them. */
export function daySpendOf(calls, nowMs = Date.now()) {
	return (calls || []).filter((c) => c.at > nowMs - DAY_MS && c.at <= nowMs).reduce((n, c) => n + c.n, 0);
}

/**
 * The fix rounds of the last 24 hours from the shared fix-round ledger loop.mjs and ci-fix write (one JSON row a line).
 *
 * Args:
 *     opts: { commonDir, nowMs }
 *
 * Returns:
 *     { ok, fixrounds: [{ failingId }], hookFault }; absent is ok and empty, a link, folder or bad line is a fault
 */
export function readFixRounds({ commonDir, nowMs = Date.now() } = {}) {
	const none = { ok: true, fixrounds: [], exitCode: 0, hookFault: false };
	if (!commonDir) return none;
	const file = path.join(commonDir, FIX_ROUNDS);
	let text;
	try {
		const st = fs.lstatSync(file);
		if (st.isSymbolicLink() || !st.isFile() || st.size > LEDGER_MAX) return { ok: false, fixrounds: [], exitCode: 2, hookFault: true };
		text = fs.readFileSync(file, 'utf8');
	} catch (e) {
		return e.code === 'ENOENT' ? none : { ok: false, fixrounds: [], exitCode: 2, hookFault: true };
	}
	const rows = [];
	for (const line of text.split(/\r?\n/)) {
		if (!line.trim()) continue;
		try { rows.push(JSON.parse(line)); } catch { return { ok: false, fixrounds: [], exitCode: 2, hookFault: true }; }
	}
	// A row with no readable time still counts: an undated round is never taken for an old one.
	const recent = (r) => { const t = Date.parse(r.at); return !Number.isFinite(t) || t > nowMs - DAY_MS; };
	const fixrounds = rows.filter((r) => r && r.kind === 'fixRound' && typeof r.logicalId === 'string' && r.logicalId && recent(r)).map((r) => ({ failingId: r.logicalId }));
	return { ok: true, fixrounds, exitCode: 0, hookFault: false };
}

/** The commit HEAD names in a checkout, from file reads alone; null when it cannot be told. */
export function headOf({ gitDir, commonDir } = {}) {
	const SHA = /^[0-9a-f]{40}([0-9a-f]{24})?$/;
	try {
		const head = fs.readFileSync(path.join(gitDir, 'HEAD'), 'utf8').trim();
		if (SHA.test(head)) return head;
		const m = /^ref:\s*(refs\/[\w./-]+)$/.exec(head);
		if (!m || m[1].split('/').some((p) => p === '..' || p === '.')) return null;
		for (const dir of [gitDir, commonDir]) {
			try { const v = fs.readFileSync(path.join(dir, m[1]), 'utf8').trim(); if (SHA.test(v)) return v; } catch { /* packed */ }
		}
		const packed = fs.readFileSync(path.join(commonDir, 'packed-refs'), 'utf8').split(/\r?\n/).map((l) => l.split(' ')).find(([, ref]) => ref === m[1]);
		return packed && SHA.test(packed[0]) ? packed[0] : null;
	} catch {
		return null;
	}
}

/** The top folder and git common folder of dir, from file reads only; nulls outside a repo. */
export function findRepo(dir) {
	let at = path.resolve(dir);
	for (;;) {
		const dotGit = path.join(at, '.git');
		let st = null;
		try { st = fs.lstatSync(dotGit); } catch (e) { if (e.code !== 'ENOENT') throw e; }
		if (st && st.isSymbolicLink()) throw new Error('.git is a symlink');
		if (st && st.isDirectory()) return { root: at, gitDir: dotGit, commonDir: dotGit };
		if (st && st.isFile()) {
			const m = /^gitdir:\s*(.+)$/m.exec(fs.readFileSync(dotGit, 'utf8'));
			if (!m) throw new Error('the .git file names no git folder');
			const gitdir = path.resolve(at, m[1].trim());
			const gst = fs.lstatSync(gitdir);
			if (gst.isSymbolicLink() || !gst.isDirectory()) throw new Error('gitdir is not a plain folder');
			let commonDir = gitdir;
			const cf = path.join(gitdir, 'commondir');
			let cst = null;
			try { cst = fs.lstatSync(cf); } catch (e) { if (e.code !== 'ENOENT') throw e; }
			if (cst) {
				if (cst.isSymbolicLink() || !cst.isFile()) throw new Error('commondir is not a plain file');
				commonDir = path.resolve(gitdir, fs.readFileSync(cf, 'utf8').trim());
				const d = fs.lstatSync(commonDir);
				if (d.isSymbolicLink() || !d.isDirectory()) throw new Error('commonDir is not a plain folder');
			}
			return { root: at, gitDir: gitdir, commonDir };
		}
		const up = path.dirname(at);
		if (up === at) return { root: null, gitDir: null, commonDir: null };
		at = up;
	}
}

const VALUE_FLAGS = ['--target', '--step', '--planned', '--surface', '--head', '--kind', '--ack', '--intent'];
const BARE_FLAGS = ['--premium', '--json', '--pin'];

function parse(argv) {
	const out = {};
	for (let i = 0; i < argv.length; i++) {
		const flag = argv[i];
		if (Object.hasOwn(out, flag)) throw new Error(`${flag} is given twice`);
		if (BARE_FLAGS.includes(flag)) out[flag] = true;
		else if (VALUE_FLAGS.includes(flag)) {
			const value = argv[++i];
			if (value === undefined || value.startsWith('-')) throw new Error(`${flag} needs a value`);
			out[flag] = value;
		} else throw new Error(`unknown argument ${flag}`);
	}
	return out;
}

function main(argv) {
	const a = parse(argv);
	const repo = findRepo(process.cwd());
	const file = a['--intent'] ? path.resolve(a['--intent']) : path.join(repo.root || process.cwd(), INTENT);
	if (a['--pin']) {
		const pinned = pinCapsule({ file, env: process.env, isTTY: Boolean(process.stdin.isTTY) });
		console.log(pinned.ok ? `pinned ${pinned.pin}` : `not pinned: ${pinned.code}`);
		return pinned.ok ? 0 : 2;
	}
	const kind = a['--kind'] || 'work';
	if (!['work', 'ruling', 'outbound'].includes(kind)) throw new Error('--kind is work, ruling or outbound');
	const premium = Boolean(a['--premium']);
	const target = a['--target'];
	const latch = readHubLatch({ commonDir: repo.commonDir });
	const tripLatch = readTripLatch({ commonDir: repo.commonDir, repoRoot: repo.root });
	const dayCap = resolveDayCap({ repoRoot: repo.root });
	const ledger = readQuotaLedger({ commonDir: repo.commonDir });
	const rounds = readFixRounds({ commonDir: repo.commonDir });
	const intent = readIntent({ file });
	const price = priceOf({ target, planned: a['--planned'] });
	const trips = tripsFor({
		target,
		headSha: a['--head'],
		surfaceHash: a['--surface'],
		paid: premium,
		runs: ledger.rows,
		fixrounds: rounds.fixrounds,
		daySpend: premium ? daySpendOf(ledger.calls) : undefined,
		dayCap,
		tripLatchTripped: tripLatch.tripped,
		planned: price.price,
		failedHeads: ledger.failedHeads,
		failedRuns: ledger.failedRuns,
		calls: ledger.calls,
	});
	const cap = { ok: intent.ok, acked: intent.ok && a['--ack'] === intent.pin, code: intent.code };
	let out = decide({ kind, premium, trips, cap, target, price: price.price });
	const hookFault = latch.hookFault || tripLatch.hookFault || ledger.hookFault || rounds.hookFault;
	if (out.gated && hookFault) out = { gated: true, verdict: 'HOLD', exitCode: 2 };
	// An advisory hub latch is the owner's rollback: the guard still says what it would do, and blocks nothing. A tripped
	// Trip-Latch is never downgraded by it.
	else if (out.gated && latch.mode === 'advisory' && !tripLatch.tripped) out = { ...out, would: out.verdict, verdict: 'NOTICE', exitCode: 0 };
	const estimatedUsd = estimateRunUsd({ calls: price.price });
	const report = { ...out, trips, price: price.price, priceCode: price.code, estimatedUsd: estimatedUsd.ok ? estimatedUsd.usd : null, mode: latch.mode, hookFault, intentCode: intent.code };
	if (a['--json']) console.log(JSON.stringify(report));
	else {
		console.log(`judgment-guard: ${report.verdict}${trips.length ? ` (${trips.join(', ')})` : ''}${hookFault ? ' [latch or ledger fault]' : ''}`);
		if (report.card) console.log(JSON.stringify(report.card));
	}
	return report.exitCode;
}

const startedHere = () => {
	try { return Boolean(process.argv[1]) && fs.realpathSync.native(path.resolve(process.argv[1])) === fs.realpathSync.native(fileURLToPath(import.meta.url)); } catch { return false; }
};

if (startedHere()) {
	try {
		process.exitCode = main(process.argv.slice(2));
	} catch (e) {
		console.error(`judgment-guard could not run: ${e.message}`);
		process.exitCode = 2;
	}
}
