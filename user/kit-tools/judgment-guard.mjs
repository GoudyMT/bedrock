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
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';

const LATCH = 'hub-judgment-rollback.json';
const LEDGER = 'kit-recall-quota.json';
const INTENT = 'OWNER-INTENT.md';
const LATCH_MAX = 4096;
const INTENT_MAX = 1536;
const LEDGER_MAX = 4 * 1024 * 1024;
const PIN_LINE = /^pin: ?([0-9a-f]{64})$/m;
const PIN_LINES = /^pin:.*\n/gm;
const AGENT_ENV = ['CLAUDECODE', 'CLAUDE_CODE_SESSION_ID', 'AI_AGENT', 'ANTIGRAVITY_CONVERSATION_ID', 'GROK_SESSION_ID', 'CI', 'GITHUB_ACTIONS'];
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
 *         fixrounds, ambiguous, paid }
 *
 * Returns:
 *     trip ids, empty when nothing trips
 */
export function tripsFor(facts = {}) {
	const out = [];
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
export function decide({ kind = 'work', premium = false, trips = [], cap = {}, target, price } = {}) {
	const gated = Boolean(premium) || kind === 'ruling' || kind === 'outbound';
	if (!gated) return { gated, verdict: trips.length ? 'NOTICE' : 'AUTO', exitCode: 0 };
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

/**
 * Reads and checks the owner intent capsule.
 *
 * Args:
 *     opts: { file }
 *
 * Returns:
 *     { ok, code, pin }; code starts INTENT_ when not ok
 */
export function readIntent({ file } = {}) {
	const got = intentBody(file);
	if (got.code) return { ok: false, code: got.code, pin: null };
	const pin = PIN_LINE.exec(got.text)?.[1];
	if (!pin) return { ok: false, code: 'INTENT_UNPINNED', pin: null };
	if (sha256(got.text.replace(PIN_LINES, '')) !== pin) return { ok: false, code: 'INTENT_DRIFT', pin: null };
	return { ok: true, code: null, pin };
}

/**
 * Pins the capsule. Only the owner at a terminal may: any agent or CI marker, or no terminal, is refused.
 *
 * Args:
 *     opts: { file, env, isTTY }
 *
 * Returns:
 *     { ok, code, pin }; a refusal writes nothing
 */
export function pinCapsule({ file, env = process.env, isTTY = false } = {}) {
	if (isTTY !== true || AGENT_ENV.some((k) => env[k])) return { ok: false, code: 'PIN_OWNER_ONLY' };
	const got = intentBody(file);
	if (got.code) return { ok: false, code: got.code };
	let body = got.text.replace(/^pin:.*(\n|$)/gm, '');
	if (!body.endsWith('\n')) body += '\n';
	const pin = sha256(body);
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
		const st = fs.lstatSync(file);
		if (st.isSymbolicLink() || !st.isFile() || st.size > max) return { fault: true };
		return { data: JSON.parse(fs.readFileSync(file, 'utf8')) };
	} catch (e) {
		return e.code === 'ENOENT' ? { absent: true } : { fault: true };
	}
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
	const got = commonFile(commonDir, LATCH, LATCH_MAX);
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
 *     { ok, rows, data, exitCode, hookFault }; absent is ok and empty
 */
export function readQuotaLedger({ commonDir } = {}) {
	const got = commonFile(commonDir, LEDGER, LEDGER_MAX);
	if (got.absent) return { ok: true, data: null, rows: [], exitCode: 0, hookFault: false };
	if (got.fault || !got.data || typeof got.data !== 'object') return { ok: false, data: null, rows: [], exitCode: 2, hookFault: true };
	const data = got.data;
	const rows = [data, data.rows, data.runs].find(Array.isArray) || [];
	return { ok: true, data, rows: rows.filter((r) => r && typeof r === 'object'), exitCode: 0, hookFault: false };
}

/** The top folder and git common folder of dir, from file reads only; nulls outside a repo. */
export function findRepo(dir) {
	let at = path.resolve(dir);
	for (;;) {
		const dotGit = path.join(at, '.git');
		let st = null;
		try { st = fs.lstatSync(dotGit); } catch (e) { if (e.code !== 'ENOENT') throw e; }
		if (st && st.isSymbolicLink()) throw new Error('.git is a symlink');
		if (st && st.isDirectory()) return { root: at, commonDir: dotGit };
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
			return { root: at, commonDir };
		}
		const up = path.dirname(at);
		if (up === at) return { root: null, commonDir: null };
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
	const ledger = readQuotaLedger({ commonDir: repo.commonDir });
	const intent = readIntent({ file });
	const price = priceOf({ target, planned: a['--planned'] });
	const rows = ledger.rows;
	const trips = tripsFor({
		target,
		headSha: a['--head'],
		surfaceHash: a['--surface'],
		paid: premium,
		runs: rows.filter((r) => r.kind !== 'fixround'),
		fixrounds: rows.filter((r) => r.kind === 'fixround'),
	});
	const cap = { ok: intent.ok, acked: intent.ok && a['--ack'] === intent.pin, code: intent.code };
	let out = decide({ kind, premium, trips, cap, target, price: price.price });
	const hookFault = latch.hookFault || ledger.hookFault;
	if (out.gated && hookFault) out = { gated: true, verdict: 'HOLD', exitCode: 2 };
	// A tripped latch is the owner's rollback: the guard still says what it would do, and blocks nothing.
	else if (out.gated && latch.mode === 'advisory') out = { ...out, would: out.verdict, verdict: 'NOTICE', exitCode: 0 };
	const report = { ...out, trips, price: price.price, priceCode: price.code, mode: latch.mode, hookFault, intentCode: intent.code };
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
