#!/usr/bin/env node
// The loop driver (T7 slice 1, build 12, the owner's lock 2026-11-16; rule:loop-driver). The v2.0 teardown counted
// 26 stop rules in the kit: 6 held by code, 17 resting on the model remembering them, and six numeric limits with no
// counter. This script owns a build loop's state, says the one next step, refuses a step out of order, counts the
// stops that have a number, and stops with a triage card (E11: why, the data, the options) that only the owner's Yes
// clears. It also holds loop mode's state machine (rule:loop-workflow-mode), which was one paragraph of prose.
//
// Usage (one command per call; the project is the one this script sits in, wherever it is run from):
//   node .claude/loop.mjs start <item>                         opens a run for one list item
//        [--scope scoped|hotfix] [--build-key <id>]            hotfix starts no dashboard; scoped with a build key
//        runs the dashboard's first start (ensure --wave0 --build-key <id>)
//   node .claude/loop.mjs next | show                          the one next step | the run, its counts and loop mode
//   node .claude/loop.mjs done <step> --evidence "<proof>"     an owner's step needs the owner's Yes to the
//                                                              `loop <step> <code>` act next prints, after it opened
//   node .claude/loop.mjs horizon --base <ref> [--label <label>]...   which Dual-Horizon triggers the branch meets (one JSON line)
//   node .claude/loop.mjs count fix-round|canary-miss|debug-tries|bakeoff --unit <id> | visual | visual-check | ci-fix | ci-green
//        fix-round, ci-fix, debug-tries and bakeoff also write a row to <git common dir>/kit-fix-rounds.jsonl, the ledger
//        ci-fix.mjs and the ci-fix hook share, so a count carries across commits (ci-green writes a reset row only when kit-ci-state.json is green for HEAD)
//        --hyp "<guess>" --fail "<what failed>" --loc <file:line> --ref "<run or log>" fold a <= 200 B retry digest onto that row
//        fix-round and ci-fix also append one medium builder failure row to <git common dir>/kit-effort-escalations.jsonl
//        visual-check is the owner looking: it needs their Yes to `loop visual-check <code>` (show prints it)
//        ci-fix is one push meant to fix a red CI run; it halts at limits.ciFix when the owner set one, and ci-green
//        (or the ci step done) ends the red streak (K210)
//   node .claude/loop.mjs halt "<why>" | resume                a stop; only the owner's Yes to `loop resume <code>` clears it
//   node .claude/loop.mjs shadow --would yes|no --why "<why>" [--risk "<risk>"]... [--item <id>]
//        the plan's self-approval line (S3), once, before the owner is asked to lock it; the plan step is not done
//        without it. --risk names what could make the owner refuse or change the plan (up to 3); a plan counts toward
//        the streak only when the owner refused it over a risk it named (K210). With no run open, --item names the plan
//        and done <plan step> locks it alone, where plans are locked outside a run
//   node .claude/loop.mjs drop                                 with no run open, ends a plan whose lock will not come
//        (the item was dropped or planned again) on the owner's Yes to `loop drop <code>`, unscored
//   node .claude/loop.mjs chain <handoff.md> [--open]          GO or STOP for opening the next thread (S13); --open
//                                                              records the opening against limits.threadsPerDay
//   node .claude/loop.mjs mode arm | prompt --text "<message>" | off --why "<why>"
//        arm: only when the session's latest owner message is exactly "begin loop workflow" and came after loop mode
//        was last turned off; prompt and off are the hooks' (any other owner message halts the loop; session start and
//        a compact turn it off)
//
// State: <git common dir>/kit-loop.jsonl, one JSON line per event, each holding the hash of the line before, and the
// newest line's hash in kit-loop.jsonl.head. The guards hold every tool write, move or delete that names .git/kit-*,
// so a line changed by a tool halts the run. Limit: the chain has no key, and a script the session writes itself is
// not read by the guards, so such a script could write a line that passes (as owner-proof.cjs says of the transcripts).
// The owner's answers are read from the session the kit's hooks record in <git common dir>/kit-loop-session, never
// from the caller's environment.
// The steps and limits: .claude/bounds.json (J6), the owner's file. The guards treat it as a settings file, so a tool
// writes it only on the owner's pop-up Yes to that exact edit; a run keeps its hash and halts when it changes, and a
// run started on a bounds file other than the last run's waits for the owner's Yes to it.
// The kill switch: autonomy-off in the Claude folder (the merge gate's) makes every step the thread does alone the
// owner's (I11).
// Exit 0 done, 1 refused (nothing written), 2 a usage error, 3 this call halted the run.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';
import safeSpawn from './safe-spawn.cjs';

const yesReader = createRequire(import.meta.url)('./owner-yes.cjs');
const PHRASE = 'begin loop workflow';
const COUNTERS = { 'fix-round': 'fixRound', 'canary-miss': 'canaryMiss', visual: 'visual', 'visual-check': null, 'ci-fix': 'ciFix', 'ci-green': null, 'debug-tries': 'debugTries', bakeoff: 'bakeoff' };
const PER_UNIT = new Set(['fix-round', 'canary-miss', 'debug-tries', 'bakeoff']);
// NEW-4: the retry ledger every fix loop shares (loop.mjs, ci-fix.mjs and the ci-fix hook), one row per count, so a
// count carries across commits and threads. Its limit is a fixed 1 for a bake-off and 2 for the rest, not the bounds
// file's number: a row is a record of what happened, and a reader checks it against this one shape.
const LEDGER_KIND = { 'fix-round': 'fixRound', 'ci-fix': 'ciFix', 'debug-tries': 'debugTries', bakeoff: 'bakeoff' };
const LEDGER_KINDS = ['fixRound', 'ciFix', 'debugTries', 'bakeoff', 'reset'];
const LEDGER_KEYS = ['at', 'runId', 'logicalId', 'kind', 'attempt', 'limit', 'source'];
const LEDGER_MAX_BYTES = 512;
// Intake #1 Row 4: a retry digest { attempt, diffSha, hyp, fail, loc, ref } folded to 200 bytes rides on a ledger row, so
// the next try reads what the last one changed, guessed and hit instead of repeating it. The rules are contracts.mjs
// validateRetryDigest's; this script is copied into a project alone, so it holds them itself.
const DIGEST_KEYS = ['attempt', 'diffSha', 'hyp', 'fail', 'loc', 'ref'];
const DIGEST_MAX_BYTES = 200;
const DIGEST_FLAGS = ['--hyp', '--fail', '--loc', '--ref'];
// Effort Default = Medium: a failed fix round or a red CI push is one measured medium failure, the row agent-model.cjs
// counts toward the medium -> high unlock. The tool writes it, never a brief.
const EFFORT_FAILURE = { 'fix-round': 'check-round-fail', 'ci-fix': 'ci-red' };
const EFFORT_ROW_MAX = 512;
const WHO = ['alone', 'owner', 'guard'];
const sha = (s) => crypto.createHash('sha256').update(s).digest('hex').slice(0, 16);
// R2F-10: a loop write takes the same kit-events.lock event-log.mjs takes, so the two logs cannot land on each other.
const LOCK_NAME = 'kit-events.lock';
const LOCK_BREAK_MS = 30000;
const LOCK_TIMEOUT_MS = 3000;
const ROW_MAX_BYTES = 512;
const sleep = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
function pidAlive(pid) {
	if (!Number.isInteger(pid) || pid <= 0) return false;
	try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; }
}
function loadLockCore() {
	const req = createRequire(import.meta.url);
	for (const candidate of [
		path.join(yesReader.home(), 'kit-tools', 'lock-core.cjs'),
		path.join(ROOT, 'user', 'kit-tools', 'lock-core.cjs'),
		path.join(ROOT, '..', 'user', 'kit-tools', 'lock-core.cjs'),
	]) {
		if (fs.existsSync(candidate)) return req(candidate);
	}
	return null;
}
function breakStaleLock(file) {
	let st;
	try { st = fs.lstatSync(file); } catch { return; }
	if (st.isSymbolicLink() || !st.isFile()) return;
	if (Date.now() - st.mtimeMs <= LOCK_BREAK_MS) return;
	let holder = null;
	try { holder = JSON.parse(fs.readFileSync(file, 'utf8')); } catch { /* a corrupt lock is no holder */ }
	if (holder && typeof holder === 'object' && pidAlive(holder.pid)) return;
	try { fs.unlinkSync(file); } catch { /* another process broke it first */ }
}
function releaseLock(file, mine) {
	try {
		const now = JSON.parse(fs.readFileSync(file, 'utf8'));
		if (now.pid === mine.pid && now.token === mine.token) fs.unlinkSync(file);
	} catch { /* gone, or no longer ours */ }
}
function withEventsLock(fn) {
	if (!GIT) return fn();
	const core = loadLockCore();
	if (core) return core.withLock({ common: GIT, name: LOCK_NAME, kind: 'events', waitMs: LOCK_TIMEOUT_MS }, fn);
	const file = path.join(GIT, LOCK_NAME);
	const st = fs.lstatSync(file, { throwIfNoEntry: false });
	if (st && (st.isSymbolicLink() || !st.isFile())) {
		const err = new Error(`${LOCK_NAME} is a symlink or non-file`);
		err.exitCode = 2;
		err.hookFault = true;
		throw err;
	}
	const mine = { pid: process.pid, token: crypto.randomBytes(8).toString('hex'), at: new Date().toISOString() };
	const deadline = Date.now() + LOCK_TIMEOUT_MS;
	for (;;) {
		try {
			const fd = fs.openSync(file, 'wx', 0o600);
			try { fs.writeSync(fd, JSON.stringify(mine)); } finally { fs.closeSync(fd); }
			break;
		} catch (e) {
			if (e.code !== 'EEXIST') throw e;
			breakStaleLock(file);
			if (Date.now() >= deadline) throw new Error(`${LOCK_NAME} is held by another process; waited ${LOCK_TIMEOUT_MS} ms`);
			sleep(20);
		}
	}
	try { return fn(); } finally { releaseLock(file, mine); }
}
// A log row stays at 512 bytes. Long text is cut from the end, and the start of the evidence is kept.
function fitRow(obj) {
	const copy = { ...obj };
	const keep = new Set(['prev', 'time', 'kind', 'step', 'at', 'item', 'would', 'session', 'run']);
	// risks is a list, so the string trim below never sees it. Cap it at three and cut the longest until the list and the row fit.
	const shrinkRisks = () => {
		if (!Array.isArray(copy.risks)) return false;
		const before = JSON.stringify(copy.risks);
		copy.risks = copy.risks.filter((x) => typeof x === 'string').slice(0, 3);
		const tooBig = () => Buffer.byteLength(JSON.stringify(copy.risks)) >= 400 || Buffer.byteLength(JSON.stringify(copy)) > ROW_MAX_BYTES;
		while (tooBig()) {
			let idx = -1;
			let best = 0;
			for (let i = 0; i < copy.risks.length; i++) if (copy.risks[i].length > best) { best = copy.risks[i].length; idx = i; }
			if (idx < 0 || best === 0) break;
			const over = Math.max(Buffer.byteLength(JSON.stringify(copy.risks)) - 399, Buffer.byteLength(JSON.stringify(copy)) - ROW_MAX_BYTES, 1);
			const next = copy.risks[idx].slice(0, Math.max(0, best - over));
			if (next === copy.risks[idx]) break;
			copy.risks[idx] = next;
		}
		return JSON.stringify(copy.risks) !== before;
	};
	shrinkRisks();
	while (Buffer.byteLength(JSON.stringify(copy)) > ROW_MAX_BYTES) {
		let key = '';
		let best = 0;
		for (const [k, v] of Object.entries(copy)) {
			if (keep.has(k) || typeof v !== 'string' || v.length <= best) continue;
			best = v.length;
			key = k;
		}
		if (!key) { if (!shrinkRisks()) break; continue; }
		const over = Buffer.byteLength(JSON.stringify(copy)) - ROW_MAX_BYTES;
		copy[key] = copy[key].slice(0, Math.max(0, copy[key].length - over));
	}
	return JSON.stringify(copy);
}

// The project is the folder above this script's .claude, not the caller's folder (the build 12 sweep: run from another
// repo, it read that repo's bounds file and kept its log there).
const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const common = safeSpawn.gitRead(ROOT, ['rev-parse', '--path-format=absolute', '--git-common-dir'], { encoding: 'utf8' });
const GIT = common.status === 0 ? common.stdout.trim() : null;
const LOG = GIT ? path.join(GIT, 'kit-loop.jsonl') : null;
const HEAD = LOG ? `${LOG}.head` : null;
const BOUNDS = path.join(ROOT, '.claude', 'bounds.json');
const LEDGER = GIT ? path.join(GIT, 'kit-fix-rounds.jsonl') : null;
const EFFORT_LOG = GIT ? path.join(GIT, 'kit-effort-escalations.jsonl') : null;

// The first fault of a retry digest, or null.
function digestFault(d) {
	if (!d || typeof d !== 'object' || Array.isArray(d)) return 'the digest is not an object';
	if (Object.keys(d).some((k) => !DIGEST_KEYS.includes(k))) return 'the digest holds a field it does not carry';
	if (!Number.isInteger(d.attempt) || d.attempt < 1) return 'the digest has no whole attempt from 1';
	if (typeof d.diffSha !== 'string' || !/^[0-9a-f]{7,64}$/.test(d.diffSha)) return 'the digest diffSha is not 7 to 64 hex';
	for (const k of ['hyp', 'fail', 'loc', 'ref']) if (typeof d[k] !== 'string' || d[k].trim() === '' || !/^[\x20-\x7e]*$/.test(d[k])) return `the digest ${k} is empty or not printable ASCII`;
	if (!/:\d+$/.test(d.loc)) return 'the digest loc names no file:line';
	if (Buffer.byteLength(JSON.stringify(d)) > DIGEST_MAX_BYTES) return `the digest is over ${DIGEST_MAX_BYTES} bytes`;
	return null;
}
// A digest folded into its cap: hyp, fail and ref are cut, the longest first; loc is never cut, so its file:line stays whole.
function foldDigest(d) {
	const copy = { ...d };
	while (Buffer.byteLength(JSON.stringify(copy)) > DIGEST_MAX_BYTES) {
		const key = ['hyp', 'fail', 'ref'].reduce((a, k) => (String(copy[k]).length > String(copy[a]).length ? k : a));
		if (String(copy[key]).length <= 1) break;
		const over = Buffer.byteLength(JSON.stringify(copy)) - DIGEST_MAX_BYTES;
		copy[key] = copy[key].slice(0, Math.max(1, copy[key].length - over)).trimEnd() || copy[key].slice(0, 1);
	}
	return copy;
}
// The escalation log's problem, or null: a missing or plain file is fine; a link or a folder is never written through.
function effortLogProblem() {
	if (EFFORT_LOG === null) return null;
	const st = fs.lstatSync(EFFORT_LOG, { throwIfNoEntry: false });
	return st && (st.isSymbolicLink() || !st.isFile()) ? `${EFFORT_LOG} (kit-effort-escalations.jsonl) is a link or not a plain file` : null;
}
// One measured medium builder failure: {at, headSha, role, effort, failureClass, runId}, at most 512 bytes of ASCII.
function effortAppend(failureClass) {
	const head = safeSpawn.gitRead(ROOT, ['rev-parse', 'HEAD'], { encoding: 'utf8' });
	const headSha = head.status === 0 ? head.stdout.trim() : '';
	if (!/^[0-9a-f]{40}$/.test(headSha) || effortLogProblem()) return;
	// R8-F6: a red CI run is one measured failure, whoever records it: its row carries the run id and is written once.
	const ciRun = failureClass === 'ci-red' ? activeCiRun() : null;
	if (ciRun !== null && fs.existsSync(EFFORT_LOG) && fs.readFileSync(EFFORT_LOG, 'latin1').split('\n').some((l) => { try { return JSON.parse(l).runId === ciRun; } catch { return false; } })) return;
	const line = JSON.stringify({ at: new Date().toISOString(), headSha, role: 'builder', effort: 'medium', failureClass, runId: ciRun || crypto.randomUUID() });
	if (Buffer.byteLength(line) <= EFFORT_ROW_MAX && /^[\x20-\x7e]+$/.test(line)) fs.appendFileSync(EFFORT_LOG, `${line}\n`);
}

// The first fault in a ledger's text, or null: every non-blank line is one JSON object of exactly the seven keys (and a
// valid digest when it carries one), in 512 bytes, with a known kind, the limit that kind carries, a whole attempt from 1,
// and non-empty names.
function ledgerFault(text) {
	const lines = String(text).split(/\r?\n/);
	for (let i = 0; i < lines.length; i++) {
		if (lines[i].trim() === '') continue;
		let r;
		try { r = JSON.parse(lines[i]); } catch { return `line ${i + 1} is not JSON`; }
		if (!r || typeof r !== 'object' || Array.isArray(r)) return `line ${i + 1} is not an object`;
		if (Buffer.byteLength(lines[i]) > LEDGER_MAX_BYTES) return `line ${i + 1} is over ${LEDGER_MAX_BYTES} bytes`;
		const keys = Object.keys(r);
		const own = keys.filter((k) => k !== 'digest');
		if (own.length !== LEDGER_KEYS.length || !LEDGER_KEYS.every((k) => own.includes(k))) return `line ${i + 1} does not hold exactly ${LEDGER_KEYS.join(', ')}`;
		if ('digest' in r && digestFault(r.digest)) return `line ${i + 1}: ${digestFault(r.digest)}`;
		if (!LEDGER_KINDS.includes(r.kind)) return `line ${i + 1} has an unknown kind`;
		if (r.limit !== (r.kind === 'bakeoff' ? 1 : 2)) return `line ${i + 1} has a limit its kind does not carry`;
		if (!Number.isInteger(r.attempt) || r.attempt < 1) return `line ${i + 1} has no whole attempt from 1`;
		for (const k of ['at', 'runId', 'logicalId', 'source']) if (typeof r[k] !== 'string' || r[k].trim() === '') return `line ${i + 1} has an empty ${k}`;
	}
	return null;
}
// The ledger's first problem, or null: only a missing file is an empty ledger. A link, a folder or a file that cannot be
// read is a fault, so a count is never kept (or a streak never ended) beside a ledger the readers would not trust.
function ledgerProblem() {
	if (LEDGER === null) return null;
	let text;
	try {
		const st = fs.lstatSync(LEDGER);
		if (st.isSymbolicLink() || !st.isFile()) return 'it is a link or not a plain file';
		text = fs.readFileSync(LEDGER, 'utf8');
	} catch (e) {
		return e.code === 'ENOENT' ? null : `it cannot be read (${e.code || e.message})`;
	}
	return ledgerFault(text);
}
// A green CI for this very HEAD, from the settled state the CI tools keep beside the ledger: a streak is ended by a run
// that went green, not by a thread saying so. A link, a folder or a state of another commit is no proof.
function ciStateGreen() {
	if (!GIT) return false;
	const file = path.join(GIT, 'kit-ci-state.json');
	try {
		const lst = fs.lstatSync(file);
		if (lst.isSymbolicLink() || !lst.isFile()) return false;
		const st = JSON.parse(fs.readFileSync(file, 'utf8'));
		const head = safeSpawn.gitRead(ROOT, ['rev-parse', 'HEAD'], { encoding: 'utf8' });
		if (head.status !== 0) return false;
		return Boolean(st && typeof st === 'object' && !Array.isArray(st) && st.verdict === 'green' && st.settled !== false && st.provisional !== true && typeof st.sha === 'string' && st.sha.toLowerCase() === head.stdout.trim().toLowerCase());
	} catch {
		return false;
	}
}
// The ciFix rounds on the ledger since its last ciFix reset, whoever wrote them (this loop's pushes and ci-fix.mjs's runs): a
// reset thread with no green CI cannot start the count again, because the ledger still holds the streak.
// R8-F6: one red CI run is one round, whoever records it, so the rounds are the distinct run ids since the reset.
function ledgerCiFixRuns() {
	const runs = new Set();
	if (LEDGER === null) return runs;
	let text;
	try { text = fs.readFileSync(LEDGER, 'utf8'); } catch { return runs; }
	for (const line of text.split(/\r?\n/)) {
		if (line.trim() === '') continue;
		const r = JSON.parse(line);
		if (r.kind === 'reset' && r.logicalId === 'ciFix') runs.clear();
		else if (r.kind === 'ciFix') runs.add(String(r.runId));
	}
	return runs;
}
// The CI run a ci-fix round answers: the run id of the settled state the CI tools keep (kit-ci-state.json), or null. A
// link, a folder or a state with no whole run id names none.
function activeCiRun() {
	if (!GIT) return null;
	try {
		const file = path.join(GIT, 'kit-ci-state.json');
		const lst = fs.lstatSync(file);
		if (lst.isSymbolicLink() || !lst.isFile()) return null;
		const st = JSON.parse(fs.readFileSync(file, 'utf8'));
		const run = st && typeof st === 'object' && !Array.isArray(st) ? st.run : null;
		return (typeof run === 'number' || typeof run === 'string') && /^\d+$/.test(String(run)) ? String(run) : null;
	} catch {
		return null;
	}
}
// The round a ci-fix count takes: one past the distinct runs, unless the active run already holds a row.
function nextCiFixRound() {
	const runs = ledgerCiFixRuns();
	const active = activeCiRun();
	return runs.size + (active !== null && runs.has(active) ? 0 : 1);
}
function ledgerAppend(s, kind, logicalId, attempt, digest) {
	let id = String(logicalId).slice(0, 200);
	const at = new Date().toISOString();
	// A ciFix row carries the CI run it answers, so ci-fix.mjs and this loop count that run once; with no CI state it is
	// this loop's own round.
	const runId = kind === 'ciFix' ? (activeCiRun() || `${s.run.id}#${attempt}`) : s.run.id;
	const make = (lid) => JSON.stringify({ at, runId, logicalId: lid, kind, attempt, limit: kind === 'bakeoff' ? 1 : 2, source: 'loop', ...(digest ? { digest } : {}) });
	let line = make(id);
	while (id.length > 1 && Buffer.byteLength(line) > LEDGER_MAX_BYTES) {
		id = id.slice(0, Math.max(1, id.length - Math.max(1, Buffer.byteLength(line) - LEDGER_MAX_BYTES)));
		line = make(id);
	}
	fs.appendFileSync(LEDGER, `${line}\n`);
}

const out = (s) => process.stdout.write(`${s}\n`);
// What chain prints is read on a phone: one line stays within 240 characters, and a cut is marked.
const PHONE_WIDTH = 240;
function chainOut(s) {
	const lines = String(s).split('\n').map((line) => (line.length <= PHONE_WIDTH ? line : `${line.slice(0, PHONE_WIDTH - 4)} ...`));
	out(lines.join('\n'));
}
function write(entry) {
	withEventsLock(() => {
		const lines = fs.existsSync(LOG) ? fs.readFileSync(LOG, 'utf8').split('\n').filter(Boolean) : [];
		const line = fitRow({ time: new Date().toISOString(), ...entry, prev: lines.length ? sha(lines[lines.length - 1]) : '' });
		fs.appendFileSync(LOG, line + '\n');
		fs.writeFileSync(HEAD, sha(line));
	});
}

/** The bounds file: { hash, steps: [{ step, who }], limits }, or { why } when it cannot be used. */
function bounds() {
	let raw;
	try { raw = fs.readFileSync(BOUNDS, 'utf8'); } catch { return { why: '.claude/bounds.json is missing (install project seeds it; it is the owner\'s file)' }; }
	let b;
	try { b = JSON.parse(raw); } catch { return { why: '.claude/bounds.json is not JSON' }; }
	const steps = Array.isArray(b && b.steps) ? b.steps : [];
	if (!steps.length || steps.some((s) => !s || !/^[a-z][a-z-]*$/.test(String(s.step)) || !WHO.includes(s.who))) return { why: `.claude/bounds.json needs steps, each { "step": "<name>", "who": "${WHO.join('" | "')}" }` };
	const limits = (b && b.limits) || {};
	for (const k of ['fixRound', 'canaryMiss', 'visual']) if (!Number.isInteger(limits[k]) || limits[k] < 1) return { why: `.claude/bounds.json needs limits.${k}, a whole number of at least 1` };
	for (const k of ['threadsPerDay', 'ciFix', 'debugTries', 'bakeoff']) if (limits[k] !== undefined && (!Number.isInteger(limits[k]) || limits[k] < 1)) return { why: `.claude/bounds.json: limits.${k}, when set, is a whole number of at least 1` };
	// The plan shadow (T7 slice 2, S3): which owner step is the plan lock, and how many agreeing plans in a row the
	// owner's bar is (10, the owner's pick 2026-11-16). Self-approval itself is not built; the streak is data.
	const shadow = { step: 'design', streak: 10, ...((b && b.shadow) || {}) };
	if (!/^[a-z][a-z-]*$/.test(String(shadow.step)) || !Number.isInteger(shadow.streak) || shadow.streak < 1) return { why: '.claude/bounds.json: shadow needs { "step": "<the plan step>", "streak": <a whole number of at least 1> }' };
	return { hash: sha(raw), steps, limits, shadow };
}

/** The log read once: the open run, what it has done, its counts, whether it is halted, loop mode, the last bounds. */
function read() {
	const lines = LOG && fs.existsSync(LOG) ? fs.readFileSync(LOG, 'utf8').split('\n').filter(Boolean) : [];
	const s = { run: null, done: [], counts: {}, visualSince: 0, checks: 0, halt: null, taps: new Set(), mode: { state: 'off', why: 'not armed', time: '' }, opened: null, lastBounds: null, shadow: null, plan: null, streak: 0, chains: [] };
	// The streak runs across runs: a plan whose verdict agreed with the owner adds one, a disagreement ends it; any other
	// outcome moves nothing.
	const tally = (e) => { if (e.shadow && e.shadow.outcome === 'agree') s.streak++; else if (e.shadow && e.shadow.outcome === 'disagree') s.streak = 0; };
	const handEdit = (at) => ({ why: 'the loop log was changed by hand', at, time: new Date(0).toISOString() });
	lines.forEach((l, i) => {
		let e;
		try { e = JSON.parse(l); } catch { e = null; }
		if (!e || typeof e !== 'object' || e.prev !== (i ? sha(lines[i - 1]) : '')) { s.broken = { at: i }; if (s.run && !s.halt) s.halt = handEdit(i); if (e && e.kind === 'chain') s.chains.push(e.time); return; }
		if (e.tap) s.taps.add(e.tap);
		if (e.kind === 'mode') s.mode = { state: e.state, why: e.why || '', time: e.time };
		else if (e.kind === 'start') { Object.assign(s, { run: { item: e.item, id: e.run, bounds: e.bounds, ...(e.buildKey ? { buildKey: e.buildKey } : {}) }, done: [], counts: {}, visualSince: 0, checks: 0, halt: null, opened: e.time, shadow: null }); s.lastBounds = e.bounds; }
		else if (e.kind === 'chain') { s.chains.push(e.time); if (e.bounds) s.lastBounds = e.bounds; }
		// The owner accepts the log as it stood: an edit made later to a line above the acceptance is a new break (the
		// build 13 sweep: an edit at an index accepted before stayed hidden).
		else if (e.kind === 'accept') { if (e.prefix === sha(lines.slice(0, i).join('\n'))) s.broken = null; else s.broken = { at: i }; }
		// K210: a plan locked with no run open (its verdict, then its lock); it counts in the same streak.
		else if (e.kind === 'shadow' && e.solo) s.plan = { item: e.item, would: e.would, time: e.time, session: e.session, scored: e.scored === true, risks: e.risks || [] };
		else if (e.kind === 'done' && e.solo) { s.plan = null; tally(e); }
		else if (e.kind === 'drop' && e.solo) s.plan = null;
		else if (!s.run) return;
		else if (e.kind === 'done') {
			s.done.push(e.step); s.opened = e.time; s.shadow = null;
			// A green CI ends a red streak, so the ci-fix cap is per streak (K210).
			if (e.step === 'ci') delete s.counts['ci-fix'];
			tally(e);
		}
		else if (e.kind === 'shadow') s.shadow = { would: e.would, step: e.step, time: e.time, session: e.session, scored: e.scored === true, risks: e.risks || [] };
		else if (e.kind === 'count' && e.counter === 'ci-green') delete s.counts['ci-fix'];
		else if (e.kind === 'count') { s.counts[e.key] = (s.counts[e.key] || 0) + 1; if (e.counter === 'visual-check') { s.visualSince = 0; s.checks++; } else if (e.counter === 'visual') s.visualSince++; }
		else if (e.kind === 'halt') s.halt = { why: e.why, at: i, time: e.time };
		// A resume clears the halt only: a hand edit stays until the owner accepts the log itself (the build 13 sweep: a
		// Yes to resume an unrelated halt also passed an edited chain count, and the owner was never shown the edit).
		else if (e.kind === 'resume') { s.halt = null; s.run.bounds = e.bounds; s.lastBounds = e.bounds; s.opened = e.time; }
		else if (e.kind === 'close') s.run = null;
	});
	let head = '';
	try { head = fs.readFileSync(HEAD, 'utf8').trim(); } catch { /* none yet */ }
	// An emptied or deleted log beside a head file is a hand edit too (the build 13 sweep: it reset the day's count).
	if (head && !lines.length) s.broken = { at: 0 };
	if (lines.length && head !== sha(lines[lines.length - 1])) { s.broken = { at: lines.length - 1 }; if (s.run && !s.halt) s.halt = handEdit(lines.length - 1); }
	return s;
}

// Build kickoff: start the Build Dashboard server once, when a run opens (never from a per-call hook). board.mjs holds
// itself back under CI, a test run or a closed visual lock; a missing tool or a failed start never blocks the run.
// A hotfix run stays light: no dashboard at all.
function normalizeBuildKey(raw, fallback = 'build') {
	const slug = String(raw || '')
		.replace(/[^A-Za-z0-9._-]+/g, '-')
		.replace(/\.{2,}/g, '.')
		.replace(/^-+/, '')
		.slice(0, 64)
		.replace(/-+$/, '');
	if (slug && /^[A-Za-z0-9._-]{1,64}$/.test(slug) && !slug.includes('..') && !slug.startsWith('-') && !['__proto__', 'constructor', 'prototype'].includes(slug)) {
		return slug;
	}
	return fallback;
}

function branchBuildKey() {
	try {
		const b = safeSpawn.gitRead(ROOT, ['symbolic-ref', '--short', 'HEAD'], { encoding: 'utf8' });
		const name = b.status === 0 ? String(b.stdout || '').trim() : '';
		if (!name || name === 'main' || name === 'master' || name === 'HEAD') return '';
		return normalizeBuildKey(name, '');
	} catch { return ''; }
}

let appendEventBestEffort = null;
if (!process.env.CI && !process.env.GITHUB_ACTIONS && !process.env.NODE_TEST_CONTEXT && process.env.KIT_NO_DASHBOARD !== '1') {
	try {
		const elPath = [
			path.join(yesReader.home(), 'kit-tools', 'event-log.mjs'),
			path.join(ROOT, 'user', 'kit-tools', 'event-log.mjs'),
			path.join(ROOT, '..', 'user', 'kit-tools', 'event-log.mjs'),
		].find((x) => fs.existsSync(x));
		if (elPath) ({ appendEventBestEffort } = await import(pathToFileURL(elPath).href));
	} catch { /* best-effort only */ }
}

function emitLoopStage(stage, buildKey, src, detail) {
	if (!appendEventBestEffort || !GIT) return;
	appendEventBestEffort(GIT, { kind: 'build-stage', buildKey: normalizeBuildKey(buildKey), stage, src, detail });
}

function startDashboard({ scope, buildKey, item } = {}) {
	if (scope === 'hotfix') return;
	const how = scope === 'scoped' ? ['--wave0', '--build-key', normalizeBuildKey(buildKey || item)] : null;
	try {
		const tool = [path.join(yesReader.home(), 'kit-tools', 'board.mjs'), path.join(ROOT, 'user', 'kit-tools', 'board.mjs')].find((x) => fs.existsSync(x));
		if (tool) spawnSync(process.execPath, [tool, ...(how ? ['ensure', ...how] : ['ensure', '--auto']), '--root', ROOT], { stdio: ['ignore', 'inherit', 'inherit'], timeout: 15000, windowsHide: true });
	} catch { /* the dashboard is optional */ }
}

// The session the kit's hooks recorded: the one whose owner's answers count.
function session() {
	try { const id = fs.readFileSync(path.join(GIT, 'kit-loop-session'), 'utf8').trim(); return /^[0-9a-f-]{36}$/i.test(id) ? id : null; } catch { return null; }
}
// M7 (additive): the owner's passkey tap, read through owner-yes.cjs's passkeyApproval (the hash-checked kit-approve.cjs
// in the owner's Claude folder). The act is asked as the one script run it names. The tap counts only when made at or
// after the time the act's question opened, and is spent by its challenge id, so one tap answers one ask; any trouble,
// a missing tool or a refusal answers no, and the transcript Yes below stays the fallback.
function passkeyYes(s, act, since) {
	try {
		if (typeof yesReader.passkeyApproval !== 'function') return null;
		const input = { tool_name: 'Bash', tool_input: { command: `node .claude/loop.mjs ${act.replace(/^loop /, '')}` }, cwd: ROOT };
		const got = yesReader.passkeyApproval(input, 'run-script');
		if (!got) return null;
		const sinceMs = typeof since === 'number' ? since : Date.parse(since);
		if (Number.isFinite(sinceMs) && !(got.approvedAt >= sinceMs)) return null;
		const tap = `m7:${got.challenge}`;
		return s.taps.has(tap) ? null : { tap };
	} catch { return null; }
}
// The owner's unused Yes to an act since a time, in the recorded session, or the reason there is none.
function ownerYes(s, act, since) {
	const passkey = passkeyYes(s, act, since);
	if (passkey) return passkey;
	const sid = session();
	if (!sid) return { why: 'no session is recorded (the kit\'s prompt hook records it at the owner\'s next message)' };
	// The owner's latest answer decides, and a Yes counts only for a question quoting this one act, as the guards read
	// it (the build 13 sweep).
	const yes = yesReader.sessionLatest(act, { since: Date.parse(since), repo: ROOT, sessionId: sid });
	if (yes && yes.yes && !yes.single) return { why: `the owner's Yes was to a question quoting more than \`${act}\`; ask with this act alone` };
	if (!yes || !yes.yes || s.taps.has(yes.tap)) return { why: `this session holds no unused Yes from the owner to \`${act}\` since then${yes && !yes.yes ? ' (their latest answer is not Yes)' : ''}` };
	return { tap: yes.tap };
}

const hash6 = (s) => sha(s).slice(0, 6);
const code = (s, what) => hash6(`${s.run.id}:${what}`);
const resumeAct = (s) => `loop resume ${code(s, `resume:${s.halt.at}`)}`;
const logLines = () => (LOG && fs.existsSync(LOG) ? fs.readFileSync(LOG, 'utf8').split('\n').filter(Boolean) : []);
// The act names the log as it is now, so a Yes to an earlier state of it accepts nothing.
const brokenAct = (s) => `loop resume ${hash6(`log:${s.broken.at}:${sha(logLines().join('\n'))}`)}`;
const checkAct = (s) => `loop visual-check ${code(s, `check:${s.checks}`)}`;
const boundsAct = (s, b) => `loop bounds ${hash6(`${s.lastBounds}:${b.hash}`)}`;
// The kill switch by any spelling the owner may make: Explorer's new text file hides ".txt", and a dash or an
// underscore reads the same to a person (the build 13 sweep).
const KILL = /^autonomy[-_ ]?off(\..*)?$/i;
const killSwitch = () => { try { return fs.readdirSync(yesReader.home()).some((f) => KILL.test(f)); } catch { return false; } };
// The act an owner's step is answered on. The plan step's act exists only once its self-approval line is recorded,
// and is made from that line, so no ask made before the verdict can quote the act its agreement is read from (the
// build 13 review: a No asked first, then a verdict written to fit it).
const stepAct = (s, b, step) => (step.step !== b.shadow.step ? `loop ${step.step} ${code(s, step.step)}` : s.shadow ? `loop ${step.step} ${code(s, `${step.step}:${s.shadow.time}:${s.shadow.would}`)}` : null);
const nextStep = (s, b) => b.steps.find((x) => !s.done.includes(x.step)) || null;
// K210: the act a plan locked with no run open is answered on, made from its verdict as stepAct is.
const soloAct = (s, b) => `loop ${b.shadow.step} ${hash6(`solo:${s.plan.item}:${s.plan.time}:${s.plan.would}`)}`;
const dropAct = (s) => `loop drop ${hash6(`drop:${s.plan.item}:${s.plan.time}`)}`;
// The words of a risk or an answer that can match: lower case, four letters or more.
const sig = (t) => [...new Set(String(t || '').toLowerCase().split(/[^a-z0-9]+/).filter((w) => w.length >= 4))];
// A named risk matches what the owner said when at least two of its words, and at least half, are in their answer.
const riskMet = (risks, said) => { const heard = new Set(sig(said)); return (risks || []).some((r) => { const w = sig(r); const hit = w.filter((x) => heard.has(x)).length; return hit >= 2 && hit * 2 >= w.length; }); };
// K210 (the self-grading review B): the owner says Yes to nearly every plan, so a verdict that matched a Yes proved
// nothing, and an always-yes verdict reached the bar. A plan agrees only when the owner refused or changed it (a No
// before the Yes that locked it) and the verdict, written before they were asked, named that risk. A plain Yes scores
// nothing; a yes verdict on a refused plan, or a refusal over a risk it never named, is a disagreement.
function outcomeOf(sh, answers, unseen) {
	const refused = answers.filter((a) => !a.yes);
	if (sh.would === 'yes') return refused.length ? 'disagree' : unseen ? 'unscored' : 'plain-yes';
	if (unseen) return 'unscored';
	if (!refused.length) return 'cautious';
	return riskMet(sh.risks, refused.map((a) => a.answer || '').join(' ')) ? 'agree' : 'disagree';
}
// The owner's answers to a plan's act since its verdict, or the reason the plan cannot lock yet; and whether every
// answer could be seen: the same session as the verdict, no owner message since it, a transcript the reader holds whole.
function planAnswers(sh, act) {
	const answers = yesReader.sessionAnswers(act, { since: Date.parse(sh.time), repo: ROOT, sessionId: session() });
	const last = answers.length ? answers[answers.length - 1].at : null;
	if (!answers.length || answers.some((a) => a.at === last && !a.yes)) return { why: `the owner's latest answer to \`${act}\` is ${answers.length ? 'not Yes' : 'not given yet'}` };
	const msg = lastOwnerMessage();
	const unseen = !sh.scored || sh.session !== session() || Boolean(msg && Date.parse(msg.at) > Date.parse(sh.time)) || yesReader.sessionCut(session(), ROOT);
	return { answers, unseen };
}
// The kill switch makes every step the owner's, a guard's step included (the build 12 sweep).
const whoFor = (step) => (killSwitch() ? 'owner' : step.who);
const unitKey = (u) => String(u).trim().toLowerCase().replace(/[^a-z0-9]+/g, '-');

// E11: every stop says why, with the data, the options, and how the owner clears it.
function card(s, b, why, { halted = true } = {}) {
	const step = b.steps ? nextStep(s, b) : null;
	const counts = Object.entries(s.counts).map(([k, n]) => `${k} ${n}`).join(', ') || 'none';
	const lines = [`LOOP STOP - ${why}`,
		`Data:    run ${s.run ? s.run.item : 'none'}; done ${s.done.join(', ') || 'nothing yet'}; next step is ${step ? step.step : 'none'}; counts ${counts}; visual since the last check ${s.visualSince}`];
	if (halted) {
		lines.push('Options: fix the cause, then the owner resumes; or the owner changes the bounds file (a pop-up Yes to that exact edit) and resumes; or the owner ends the item here.',
			`Resume:  ask the owner in the pop-up, the question quoting \`${resumeAct(s)}\`, one option "Yes" and one starting "No"; after their Yes: node .claude/loop.mjs resume`);
	} else lines.push('Options: do the next step first, or ask the owner if the order itself is wrong. Nothing written.');
	return lines.join('\n');
}

// A halt the files show (a changed bounds file) is written once, so it holds until the owner resumes.
function settle(s, b) {
	if (s.run && !s.halt && b.hash && b.hash !== s.run.bounds) {
		write({ kind: 'halt', why: 'the bounds file changed during the run' });
		return read();
	}
	return s;
}

// The plan shadow's record: the streak against the owner's bar.
function shadowLine(s, b) {
	const at = `shadow: ${s.streak} of ${b.shadow.streak} agreeing plans in a row (a plan agrees when the owner refused it over a risk its verdict named)`;
	return s.streak >= b.shadow.streak ? `${at}; reached: the owner may decide whether plans like these approve themselves; self-approval stays off until then` : `${at}; self-approval stays off`;
}

// Thread chaining (T7 slice 2, S13): the next thread opens on its own only when the handoff it starts from passes the
// closeout audit, no run is open or halted, the kill switch is off, and today's cap is not reached. With no cap in the
// bounds file, chaining is off: the cap is the owner's to set. Opening the thread itself is the coordinator's.
function chain(s, b, handoff, open) {
	const stops = [];
	const audit = path.join(yesReader.home(), 'skills', 'closeout', 'audit.mjs');
	let next = '';
	if (!fs.existsSync(audit)) stops.push('the closeout audit is not installed; run install user from the release copy');
	else if (!fs.existsSync(handoff)) stops.push(`no handoff at ${handoff}`);
	else {
		const r = spawnSync(process.execPath, [audit, path.resolve(handoff)], { cwd: ROOT, encoding: 'utf8', timeout: 30000 });
		if (r.status !== 0) stops.push(`the handoff fails the closeout audit: ${String(r.stdout || r.stderr || r.error).trim().split('\n').join('; ')}`);
		// The What: line the audit read: in the Next Step section, at the start of a line (the build 13 sweep: the first
		// "What:" anywhere, a note in another section included, became the task GO named).
		const text = fs.readFileSync(handoff, 'utf8');
		const at = text.search(/^## Next Step/m);
		const body = at < 0 ? '' : text.slice(at).split(/\r?\n/).slice(1).join('\n').split(/^## /m)[0];
		next = ((body.match(/^[ \t]*(?:- )?What:[ \t]*(.+)$/m) || [])[1] || '').trim();
		if (!next) stops.push('the handoff\'s Next Step names no What: line');
	}
	if (s.run && s.halt) stops.push(`run ${s.run.item} is halted: ${s.halt.why}`);
	else if (s.run) stops.push(`run ${s.run.item} is still open; finish it first`);
	if (killSwitch()) stops.push('the kill switch autonomy-off is on in the Claude folder');
	// The count lives in the log, so a broken log is no count (the build 13 review): any break stops it, run or not.
	if (s.broken) stops.push(`the loop log was changed by hand, so the day's count cannot be trusted: the owner looks first, then answers Yes in the pop-up quoting \`${brokenAct(s)}\`, and node .claude/loop.mjs resume accepts the log as it is`);
	// A bounds file other than the one last used (a raised cap) applies only on the owner's Yes to it, as start asks.
	let tap;
	if (s.lastBounds && s.lastBounds !== b.hash) {
		const act = boundsAct(s, b);
		const yes = ownerYes(s, act, new Date(0).toISOString());
		if (yes.tap) tap = yes.tap;
		else stops.push(`.claude/bounds.json differs from the one last used, so the owner reads it first: ask in the pop-up, the question quoting \`${act}\` (${yes.why})`);
	}
	const cap = b.limits.threadsPerDay;
	// A time that does not read counts as today: an unreadable entry never frees a place under the cap.
	const today = s.chains.filter((t) => !(Date.now() - Date.parse(t) >= 24 * 3600 * 1000)).length;
	if (cap === undefined) stops.push('chaining is off: the owner sets limits.threadsPerDay in .claude/bounds.json (a pop-up Yes to that exact edit)');
	else if (today >= cap) stops.push(`${today} of ${cap} threads opened in the last 24 hours`);
	if (stops.length) { chainOut(['STOP: the next thread waits for the owner.', ...stops.map((x) => `- ${x}`)].join('\n')); return 1; }
	if (open) write({ kind: 'chain', next: next.slice(0, 200), bounds: b.hash, ...(tap ? { tap } : {}) });
	chainOut(`GO: open the next thread for: ${next}${open ? ` (recorded: ${today + 1} of ${cap} in the last 24 hours)` : ''}`);
	return 0;
}

function lastOwnerMessage() {
	const sid = session();
	if (!sid) return null;
	let real = ROOT;
	try { real = fs.realpathSync.native(ROOT); } catch { /* as given */ }
	// The project's own transcript folder only (the build 12 sweep: a folder above it holds other projects' sessions).
	const key = path.resolve(real).replace(/[^A-Za-z0-9]/g, '-').toLowerCase();
	const root = path.join(yesReader.home(), 'projects');
	let dirs = [];
	try { dirs = fs.readdirSync(root).filter((d) => d.toLowerCase() === key); } catch { return null; }
	let last = null;
	for (const d of dirs) {
		let lines;
		try { lines = yesReader.tailLines(path.join(root, d, `${sid}.jsonl`)); } catch { continue; }
		for (const raw of lines) {
			let e;
			try { e = JSON.parse(raw); } catch { continue; }
			if (!e || e.type !== 'user' || e.isSidechain || e.isMeta || !e.message) continue;
			const c = e.message.content;
			const text = typeof c === 'string' ? c : Array.isArray(c) && !c.some((x) => x && x.type === 'tool_result') ? c.filter((x) => x && x.type === 'text').map((x) => x.text).join('\n') : null;
			if (text !== null && (!last || String(e.timestamp) >= last.at)) last = { text, at: String(e.timestamp) };
		}
	}
	return last;
}

// The plan's verdict from the command line: { would, why, risks } or { usage }. Each --risk names one thing that could
// make the owner refuse or change the plan, in at least two words of four letters or more, so it can be matched.
function verdict(rest, opt) {
	const would = opt('--would');
	const why = opt('--why');
	const risks = rest.flatMap((a, i) => (a === '--risk' && i + 1 < rest.length ? [String(rest[i + 1]).trim().slice(0, 200)] : []));
	const usage = 'usage: node .claude/loop.mjs shadow --would yes|no --why "<what the verdict rests on: the item, the spec and charter, the impact test, the red-team pass>" [--risk "<what could make the owner refuse or change it>"]... (up to 3 risks, each in at least two words of four letters or more)';
	if (!['yes', 'no'].includes(would) || !why || !String(why).trim() || risks.length > 3 || risks.some((r) => sig(r).length < 2)) return { usage };
	return { would, why: String(why), risks };
}

// NEW-6: loop.mjs horizon is the horizon tool (user/kit-tools/horizon-trigger.mjs), run on the caller's folder with its
// arguments as given, so its refusal of a dash --base and its one JSON line are the tool's own. The tool sits beside
// the kit's project folder in the kit's own repo and in the Claude folder's kit-tools once installed.
function horizon(args) {
	const tool = [path.join(ROOT, '..', 'user', 'kit-tools', 'horizon-trigger.mjs'), path.join(yesReader.home(), 'kit-tools', 'horizon-trigger.mjs')].find((f) => fs.existsSync(f));
	if (!tool) { out('loop: the horizon tool is not installed (kit-tools/horizon-trigger.mjs); run install user from the release copy.'); return 1; }
	const r = spawnSync(process.execPath, [tool, ...args], { cwd: process.cwd(), stdio: 'inherit' });
	return r.status === null ? 1 : r.status;
}

// Evidence written as a path must be a file of this project: a proof that is missing, or sits outside it, proves nothing.
// Words, URLs and names such as a branch stay as given.
const FILE_NAME = /\.(?:md|txt|json|jsonl|log|html?|mjs|cjs|js|ts|tsx|jsx|py|png|jpe?g|webp|mp4|pdf|ya?ml|csv|xml)$/i;
function evidenceFault(evidence) {
	const text = String(evidence).trim().replace(/(?::\d+(?:-\d+)?|#[\w-]+)$/, '');
	if (/\s/.test(text) || /^[a-z][a-z0-9+.-]+:\/\//i.test(text)) return null;
	const top = text.split(/[\\/]/)[0];
	const pathLike = FILE_NAME.test(text) || /^(?:\.{1,2}[\\/]|[\\/~]|[A-Za-z]:)/.test(text) || (/[\\/]/.test(text) && fs.existsSync(path.join(ROOT, top)));
	if (!pathLike) return null;
	let rel;
	try { rel = path.relative(fs.realpathSync.native(ROOT), fs.realpathSync.native(path.resolve(ROOT, text))); } catch { return `the evidence file ${text} is not there`; }
	return rel === '..' || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel) ? `the evidence file ${text} is outside the project` : null;
}

// The unit-close log, when there is one, carries only rows the kit's close step signed with the red-run key kept outside
// the repo. The installed copy of the signer is read first.
function closeLogFault() {
	const file = path.join(GIT, 'kit-unit-close.jsonl');
	const st = fs.lstatSync(file, { throwIfNoEntry: false });
	if (!st) return null;
	if (!st.isFile()) return 'kit-unit-close.jsonl is not a plain file';
	try {
		const signer = [path.join(yesReader.home(), 'kit-tools', 'contracts.mjs'), path.join(ROOT, '..', 'user', 'kit-tools', 'contracts.mjs')].find((f) => fs.existsSync(f));
		if (!signer) return 'kit-unit-close.jsonl cannot be checked: kit-tools/contracts.mjs is not installed';
		const { readRedRunKey, verifyProofRow } = createRequire(import.meta.url)(signer);
		const dirs = new Set([ROOT, path.dirname(GIT)]);
		const listed = safeSpawn.gitRead(ROOT, ['worktree', 'list', '--porcelain'], { encoding: 'utf8' });
		if (listed.status === 0) for (const m of listed.stdout.matchAll(/^worktree (.+)$/gm)) dirs.add(path.resolve(m[1].trim()));
		const keys = [...dirs].map((d) => readRedRunKey([d])).filter(Boolean);
		const bad = fs.readFileSync(file, 'utf8').split('\n').filter((l) => l.trim())
			.findIndex((l) => { const row = JSON.parse(l); return !keys.some((key) => verifyProofRow(row, key)); });
		return bad < 0 ? null : `kit-unit-close.jsonl row ${bad + 1} has no valid signature`;
	} catch (e) {
		return `kit-unit-close.jsonl cannot be checked: ${String(e.message).split('\n')[0]}`;
	}
}

// The plan step done leaves the design-audit row (the shape kit-tools/design-audit.mjs reads). A log that is not a plain
// file stops the step, so a design is never recorded done without its row.
function recordDesignAuditTelemetry(mode, item, step, run) {
	const file = path.join(GIT, 'kit-design-audit.jsonl');
	const st = fs.lstatSync(file, { throwIfNoEntry: false });
	if (st && !st.isFile()) return 'kit-design-audit.jsonl is not a plain file';
	const plain = (v) => String(v).replace(/[^\x20-\x7e]/g, '?').slice(0, 64).trim() || 'unnamed';
	fs.appendFileSync(file, `${JSON.stringify({ at: new Date().toISOString(), kind: 'design-audit', mode, item: plain(item), step: plain(step), outcome: 'done', run: run === null ? null : plain(run) })}\n`);
	return null;
}

// Said once, by the command that closes the run: what to report, and a fresh context before the next item.
const CLOSING = 'In the summary, list every call made without the owner: "Decided alone: <decision> -> <choice> -> <impact test + evidence> -> <why>", or "Decided alone: none". Then /clear before the next item.';

function main(argv) {
	if (argv[0] === 'horizon') return horizon(argv.slice(1));
	if (!LOG) { out('loop: this project is in no git repository, so there is nowhere to keep the run.'); return 1; }
	const [cmd, ...rest] = argv;
	const opt = (name) => { const i = rest.indexOf(name); return i >= 0 ? rest[i + 1] : undefined; };
	const b = bounds();
	let s = read();
	if (cmd === 'mode') {
		const what = rest[0];
		if (what === 'arm') {
			const m = lastOwnerMessage();
			if (!m || m.text.trim() !== PHRASE || (s.mode.time && Date.parse(m.at) <= Date.parse(s.mode.time))) { out(`loop mode: not armed. Only the owner arms it, with a message that is exactly "${PHRASE}", sent since loop mode was last on or off; the session's latest owner message is not.`); return 1; }
			write({ kind: 'mode', state: 'armed', why: 'the owner\'s phrase' });
			out('loop mode: armed. Any owner message halts it; session start and a compact turn it off.');
			return 0;
		}
		if (what === 'prompt') {
			if (s.mode.state === 'armed' && String(opt('--text') ?? '').trim() !== PHRASE) write({ kind: 'mode', state: 'off', why: 'an owner message halts the loop' });
			return 0;
		}
		if (what === 'off') { if (s.mode.state === 'armed') write({ kind: 'mode', state: 'off', why: String(opt('--why') || 'turned off') }); return 0; }
		out('usage: node .claude/loop.mjs mode arm | prompt --text "<message>" | off --why "<why>"');
		return 2;
	}
	if (cmd === 'start') {
		const item = rest[0];
		const scope = opt('--scope');
		const buildKey = opt('--build-key');
		const badScope = rest.includes('--scope') && !['scoped', 'hotfix'].includes(scope);
		const badKey = rest.includes('--build-key') && (!buildKey || buildKey.startsWith('--'));
		if (!item || ['--scope', '--build-key'].includes(item) || badScope || badKey) { out('usage: node .claude/loop.mjs start <item> [--scope scoped|hotfix] [--build-key <id>]'); return 2; }
		if (b.why) { out(`loop: no run started: ${b.why}.`); return 1; }
		if (s.run) { out(`loop: run ${s.run.item} is still open; finish it or ask the owner to end it first. Nothing written.`); return 1; }
		// A bounds file other than the last run's (an edit, a restore, a stash) applies only on the owner's Yes to it.
		let tap;
		if (s.lastBounds && s.lastBounds !== b.hash) {
			const act = boundsAct(s, b);
			const yes = ownerYes(s, act, new Date(0).toISOString());
			if (!yes.tap) { out(`loop: no run started: .claude/bounds.json differs from the last run's, so the owner reads it first: ask in the pop-up, the question quoting \`${act}\`, then run this again (${yes.why}). Nothing written.`); return 1; }
			tap = yes.tap;
		}
		const branchKey = branchBuildKey();
		const effectiveBuildKey = normalizeBuildKey(buildKey || branchKey || item);
		write({ kind: 'start', item: String(item), buildKey: effectiveBuildKey, run: sha(`${item}:${Date.now()}:${crypto.randomBytes(8).toString('hex')}`), bounds: b.hash, ...(tap ? { tap } : {}) });
		s = read();
		startDashboard({ scope, buildKey: effectiveBuildKey, item });
		const startDetail = branchKey && branchKey !== effectiveBuildKey ? `loop start branch:${branchKey}` : 'loop start';
		emitLoopStage('S0', effectiveBuildKey, 'wave0', startDetail);
	}
	if (cmd === 'chain' && (!rest[0] || rest[0].startsWith('--'))) { out('usage: node .claude/loop.mjs chain <handoff.md> [--open]'); return 2; }
	if (b.why) { out(`${cmd === 'chain' ? 'STOP: ' : 'loop: '}${b.why}.`); return 1; }
	s = settle(s, b);
	if (cmd === 'chain') return chain(s, b, rest[0], rest.includes('--open'));
	if (['start', 'next', 'show'].includes(cmd)) {
		if (cmd === 'show') out(`loop mode: ${s.mode.state}${s.mode.state === 'off' ? ` (${s.mode.why})` : ''}`);
		if (!s.run) {
			if (cmd === 'show') out(shadowLine(s, b));
			if (s.plan) out(`NEXT ${b.shadow.step} (plan ${s.plan.item}, no run open): the owner's; ask in the pop-up, the question quoting \`${soloAct(s, b)}\`, then node .claude/loop.mjs done ${b.shadow.step} --evidence "<the plan>"`);
			out('No loop run is open: node .claude/loop.mjs start <item>.');
			return 0;
		}
		if (s.halt) { out(card(s, b, s.halt.why)); return 0; }
		const step = nextStep(s, b);
		if (!step) { out(`Run ${s.run.item}: every step is done.`); return 0; }
		const who = whoFor(step);
		out(who === 'alone' ? `NEXT ${step.step}: alone`
			: who === 'guard' ? `NEXT ${step.step}: the guard's; the act itself waits for the owner's yes where the guards hold it, then record its evidence`
				: `NEXT ${step.step}: the owner's${step.who !== 'owner' ? ' (the kill switch autonomy-off is on)' : ''}; ${stepAct(s, b, step) ? `ask in the pop-up, the question quoting \`${stepAct(s, b, step)}\`` : 'the plan lock: first record its self-approval line, node .claude/loop.mjs shadow --would yes|no --why "<why>"; then next prints the act to quote'}`);
		if (cmd === 'show') out(shadowLine(s, b));
		if (cmd === 'show') out(`Run ${s.run.item}: done ${s.done.join(', ') || 'nothing yet'}; counts ${Object.entries(s.counts).map(([k, n]) => `${k} ${n}`).join(', ') || 'none'}; visual since the last check ${s.visualSince}, the owner's check: \`${checkAct(s)}\``);
		return 0;
	}
	if (cmd === 'resume' && !s.run && s.broken) {
		const yes = ownerYes(s, brokenAct(s), new Date(0).toISOString());
		if (!yes.tap) { out(`loop: refused: the log was changed by hand with no run open; the owner accepts it with a Yes quoting \`${brokenAct(s)}\` (${yes.why}). Nothing written.`); return 1; }
		write({ kind: 'accept', tap: yes.tap, prefix: sha(logLines().join('\n')) });
		out('loop: the owner accepted the log as it is.');
		return 0;
	}
	if (cmd === 'resume') {
		if (!s.run || !s.halt) { out('loop: nothing is halted; nothing to resume. Nothing written.'); return 1; }
		const yes = ownerYes(s, resumeAct(s), s.halt.time);
		if (!yes.tap) { out(`loop: refused: ${yes.why}. Nothing written.`); return 1; }
		write({ kind: 'resume', tap: yes.tap, bounds: b.hash });
		out(`loop: resumed on the owner's Yes. Run ${s.run.item} goes on.`);
		return 0;
	}
	// K210: the plan shadow where plans are locked with no run open: the verdict names its item, and the lock is the
	// owner's Yes to the act made from it, scored as the plan step in a run is.
	if (!s.run && cmd === 'shadow') {
		const v = verdict(rest, opt);
		const item = String(opt('--item') || '').trim().slice(0, 80);
		if (v.usage || !item) { out(v.usage || 'usage: with no run open, the plan names its item: node .claude/loop.mjs shadow --item <id> --would yes|no --why "<why>" [--risk "<risk>"]...'); return 2; }
		if (s.plan) { out(`loop: refused: plan ${s.plan.item} already carries a verdict and waits for its lock; the record keeps the first verdict (a plan whose lock will not come ends with node .claude/loop.mjs drop, on the owner's Yes). Nothing written.`); return 1; }
		write({ kind: 'shadow', solo: true, item, step: b.shadow.step, would: v.would, why: v.why, risks: v.risks, session: session(), scored: true });
		out(`loop: recorded: plan ${item} would${v.would === 'yes' ? '' : ' not'} approve itself. Ask the owner now, as always: self-approval stays off. node .claude/loop.mjs next prints the act to quote.`);
		return 0;
	}
	// D7 (the build 23a sweep): a plan whose lock will not come held every later verdict; the owner's Yes ends it.
	if (!s.run && cmd === 'drop') {
		if (!s.plan) { out('loop: refused: no plan waits for its lock. Nothing written.'); return 1; }
		const act = dropAct(s);
		const yes = ownerYes(s, act, s.plan.time);
		if (!yes.tap) { out(`loop: refused: dropping plan ${s.plan.item} is the owner's: ask in the pop-up, the question quoting \`${act}\`, then run drop again (${yes.why}). Nothing written.`); return 1; }
		write({ kind: 'drop', solo: true, item: s.plan.item, tap: yes.tap });
		out(`loop: plan ${s.plan.item} dropped on the owner's Yes, unscored. A new plan may record its verdict.`);
		return 0;
	}
	if (!s.run && cmd === 'done' && rest[0] === b.shadow.step && s.plan) {
		const evidence = opt('--evidence');
		if (!evidence || !String(evidence).trim()) { out(`usage: node .claude/loop.mjs done ${b.shadow.step} --evidence "<proof>"`); return 2; }
		const act = soloAct(s, b);
		const seen = planAnswers(s.plan, act);
		if (seen.why) { out(`loop: refused: ${seen.why}. Nothing written.`); return 1; }
		const yes = ownerYes(s, act, s.plan.time);
		if (!yes.tap) { out(`loop: refused: the plan lock is the owner's, and ${yes.why}. Nothing written.`); return 1; }
		const fault = evidenceFault(evidence) || closeLogFault() || recordDesignAuditTelemetry('solo', s.plan.item, b.shadow.step, null);
		if (fault) { out(`loop: refused: ${fault}. Nothing written.`); return 1; }
		write({ kind: 'done', solo: true, step: b.shadow.step, item: s.plan.item, evidence: String(evidence), tap: yes.tap, shadow: { would: s.plan.would, outcome: outcomeOf(s.plan, seen.answers, seen.unseen) } });
		out(`loop: plan ${s.plan.item} locked on the owner's Yes. ${shadowLine(read(), b)}`);
		return 0;
	}
	if (!s.run) { out('loop: no run is open: node .claude/loop.mjs start <item>. Nothing written.'); return 1; }
	if (cmd === 'halt') {
		if (s.halt) { out(card(s, b, s.halt.why)); return 3; }
		write({ kind: 'halt', why: String(rest[0] || 'halted by the session') });
		out(card(read(), b, String(rest[0] || 'halted by the session')));
		return 3;
	}
	if (s.halt) { out(card(s, b, s.halt.why)); return 1; }
	if (cmd === 'shadow') {
		const v = verdict(rest, opt);
		if (v.usage) { out(v.usage); return 2; }
		const { would, why, risks } = v;
		const step = nextStep(s, b);
		if (!step || step.step !== b.shadow.step) { out(`loop: refused: the self-approval line belongs to the plan step (${b.shadow.step}), and the next step is ${step ? step.step : 'none'}. Nothing written.`); return 1; }
		// One verdict per plan: a second could hide the first after the owner answered it.
		if (s.shadow) { out(`loop: refused: this plan already says it would${s.shadow.would === 'yes' ? '' : ' not'} approve itself; the record keeps the first verdict. Nothing written.`); return 1; }
		// A verdict written after the owner already answered or wrote since the step opened could fit what they said (the
		// build 13 sweep: an ask that did not quote the act, then a verdict to match). It is kept, but scores nothing.
		const sid = session();
		const msg = lastOwnerMessage();
		const talked = yesReader.sessionAnswers(null, { since: Date.parse(s.opened), repo: ROOT, sessionId: sid }).length > 0 || Boolean(msg && Date.parse(msg.at) > Date.parse(s.opened));
		write({ kind: 'shadow', step: step.step, would, why: String(why), risks, session: sid, scored: !talked });
		out(`loop: recorded: the plan would${would === 'yes' ? '' : ' not'} approve itself${talked ? ' (unscored: the owner answered or wrote after the step opened, so the verdict could fit their answer)' : ''}. Ask the owner now, as always: self-approval stays off.`);
		return 0;
	}
	if (cmd === 'done') {
		const stepName = rest[0];
		const evidence = opt('--evidence');
		if (!stepName || !evidence || !String(evidence).trim()) { out('usage: node .claude/loop.mjs done <step> --evidence "<proof>"'); return 2; }
		const step = nextStep(s, b);
		if (!step || step.step !== stepName) { out(card(s, b, `step ${stepName} is out of order`, { halted: false })); return 1; }
		const unproven = evidenceFault(evidence) || closeLogFault();
		if (unproven) { out(`loop: refused: ${unproven}. Nothing written.`); return 1; }
		let tap;
		let shadowed;
		const plan = step.step === b.shadow.step && whoFor(step) === 'owner';
		if (plan && !s.shadow) { out(`loop: refused: ${step.step} is the plan lock, and the plan carries no self-approval line yet: node .claude/loop.mjs shadow --would yes|no --why "<why>", then ask the owner. Nothing written.`); return 1; }
		if (plan) {
			// Agreement is read from the owner's own answers to the plan's act since the verdict, never the session's word.
			// The owner's latest answer decides the lock, a No at the same moment as a Yes included, as the guards read it
			// (the build 13 sweep: a Yes then a No locked the plan and counted as agreement).
			// Scored only where every answer can be seen (planAnswers); a No to a yes verdict is a disagreement wherever it is seen.
			const seen = planAnswers(s.shadow, stepAct(s, b, step));
			if (seen.why) { out(`loop: refused: ${seen.why}. Nothing written.`); return 1; }
			shadowed = { would: s.shadow.would, outcome: outcomeOf(s.shadow, seen.answers, seen.unseen) };
		}
		if (whoFor(step) === 'owner') {
			const yes = ownerYes(s, stepAct(s, b, step), plan ? s.shadow.time : s.opened);
			if (!yes.tap) { out(`loop: refused: ${step.step} is the owner's step, and ${yes.why}. Ask in the pop-up, then run this again. Nothing written.`); return 1; }
			tap = yes.tap;
		}
		const unaudited = step.step === b.shadow.step ? recordDesignAuditTelemetry('loop', s.run.item, step.step, s.run.id) : null;
		if (unaudited) { out(`loop: refused: ${unaudited}. Nothing written.`); return 1; }
		write({ kind: 'done', step: step.step, evidence: String(evidence), ...(tap ? { tap } : {}), ...(shadowed ? { shadow: shadowed } : {}) });
		emitLoopStage(step.step, s.run.buildKey || s.run.item, 'lead', 'loop done');
		// A green CI ends the red streak in the shared ledger as it does in this log, or an old streak would cap a new one.
		if (step.step === 'ci' && ledgerProblem() === null && ciStateGreen()) ledgerAppend(s, 'reset', 'ciFix', 1);
		const next = nextStep(read(), b);
		if (!next) { write({ kind: 'close' }); out(`Run ${s.run.item}: every step is done; the run is closed.\n${CLOSING}`); return 0; }
		out(`NEXT ${next.step}: ${whoFor(next) === 'alone' ? 'alone' : whoFor(next) === 'guard' ? 'the guard\'s' : 'the owner\'s'}`);
		return 0;
	}
	if (cmd === 'count') {
		const counter = rest[0];
		if (!(counter in COUNTERS)) { out(`usage: node .claude/loop.mjs count ${Object.keys(COUNTERS).join('|')} [--unit <id>]`); return 2; }
		const unit = opt('--unit');
		if (PER_UNIT.has(counter) && !(unit && unitKey(unit).replace(/-/g, ''))) { out(`usage: ${counter} is counted per unit: --unit <id>`); return 2; }
		// One unit by any spelling (the build 12 sweep: a change of case or a space started the count again).
		const key = PER_UNIT.has(counter) ? `${counter}:${unitKey(unit)}` : counter;
		let tap;
		if (counter === 'visual-check') {
			const yes = ownerYes(s, checkAct(s), s.run ? s.opened : new Date(0).toISOString());
			if (!yes.tap) { out(`loop: refused: the visual check is the owner looking, and ${yes.why}. Ask in the pop-up, the question quoting \`${checkAct(s)}\`. Nothing written.`); return 1; }
			tap = yes.tap;
		}
		// A ledger row the readers cannot read stops the count before anything is written: a count that cannot be kept is no count.
		const ledgered = counter in LEDGER_KIND || counter === 'ci-green';
		const fault = ledgered ? ledgerProblem() : null;
		if (fault) { out(`loop: refused: ${LEDGER} is unreadable (${fault}), so the retry count cannot be kept; the owner looks at kit-fix-rounds.jsonl first. Nothing written.`); return 1; }
		const effortFault = counter in EFFORT_FAILURE ? effortLogProblem() : null;
		if (effortFault) { out(`loop: refused: ${effortFault}, so the measured failure cannot be kept; the owner looks at it first. Nothing written.`); return 1; }
		let digest = null;
		if (DIGEST_FLAGS.some((f) => rest.includes(f))) {
			if (!(counter in LEDGER_KIND)) { out(`usage: the digest flags ${DIGEST_FLAGS.join(' ')} go only with ${Object.keys(LEDGER_KIND).join('|')}`); return 2; }
			const diff = safeSpawn.gitRead(ROOT, ['diff', 'HEAD'], { encoding: 'utf8' });
			const diffSha = crypto.createHash('sha256').update(diff.status === 0 ? diff.stdout : '').digest('hex').slice(0, 12);
			// The attempt is checked here at the count it will take; the row carries the count the log settles on.
			const next = (s.counts[key] || 0) + 1;
			digest = foldDigest({ attempt: counter === 'ci-fix' ? Math.max(next, nextCiFixRound()) : next, diffSha, hyp: String(opt('--hyp') ?? ''), fail: String(opt('--fail') ?? ''), loc: String(opt('--loc') ?? ''), ref: String(opt('--ref') ?? '') });
			const bad = digestFault(digest);
			if (bad) { out(`loop: refused: ${bad}. Nothing written.`); return 1; }
		}
		// A ci-green count is the thread's word that CI went green: it is taken only beside a settled green state for HEAD.
		if (counter === 'ci-green' && !ciStateGreen()) { out('loop: refused: ci-green requires a settled green CI state for HEAD. Nothing written.'); return 1; }
		write({ kind: 'count', counter, key, ...(unit ? { unit: unitKey(unit) } : {}), ...(tap ? { tap } : {}) });
		const now = read();
		const limit = COUNTERS[counter] ? b.limits[COUNTERS[counter]] : null;
		let n = counter === 'visual' ? now.visualSince : now.counts[key];
		// The shared ledger holds the streak this log may have lost (a reset with no green CI): the count is the larger of the two.
		if (counter === 'ci-fix') n = Math.max(n, nextCiFixRound());
		if (counter in LEDGER_KIND) ledgerAppend(s, LEDGER_KIND[counter], PER_UNIT.has(counter) ? unitKey(unit) : counter, n, digest ? foldDigest({ ...digest, attempt: n }) : null);
		if (counter in EFFORT_FAILURE) effortAppend(EFFORT_FAILURE[counter]);
		else if (counter === 'ci-green') ledgerAppend(s, 'reset', 'ciFix', 1);
		if (limit && n >= limit) {
			const why = counter === 'fix-round' ? `fix round ${n} of unit ${unitKey(unit)} (the bounds allow ${limit - 1})`
				: counter === 'canary-miss' ? `canary miss ${n} on unit ${unitKey(unit)}: a second strike stops the run`
					: counter === 'ci-fix' ? `ci-fix round ${n} since the last green CI (the bounds allow ${limit - 1}): the owner looks at the red run before more`
						: counter === 'debug-tries' ? `debug try ${n} on unit ${unitKey(unit)} (the bounds allow ${limit - 1}): the owner looks before more`
							: counter === 'bakeoff' ? `bake-off round ${n} on unit ${unitKey(unit)} (the bounds allow ${limit - 1}): the owner picks the winner`
								: `${n} visual increments since the last check: the owner looks before more`;
			write({ kind: 'halt', why });
			out(card(read(), b, why));
			return 3;
		}
		out(`loop: ${key} ${n}${limit ? ` (stops at ${limit})` : ''}`);
		return 0;
	}
	out('usage: node .claude/loop.mjs start | next | show | done | count | halt | resume | mode');
	return 2;
}

try {
	process.exitCode = main(process.argv.slice(2));
} catch (e) {
	process.stderr.write(`loop: ${String((e && e.message) || e)}\n`);
	process.exitCode = e && e.hookFault && e.exitCode === 2 ? 2 : 1;
}
