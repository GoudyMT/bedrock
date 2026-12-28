'use strict';
// K399 U22 (patch 1.51.4): ci-fix.cjs holds the rules of a red CI run, the shell write forms of them, and the lead's
// after-sweep fence. The state is <git common>/kit-ci-state.json (ci-wait.mjs writes it). Without a settled entry for the pushed head,
// the hook asks gh at most once a minute: gh is the absolute PATH folder's gh (as watch.mjs program() finds it), every
// call names the repo with -R (read from origin with fs), and the whole call has a time budget inside guard.cjs's 4 s.
// gh unreachable reads as CI unknown: the edit goes through with one log row. A red head whose failing items are not
// read yet is written as a provisional red entry first and held until they are. An unreadable state, record or
// diagnosis file throws, and guard.cjs answers with the hook error (tier high in holds.json).
//   (a) while a failing item has no diagnosis, an edit to an existing file is refused (ci-fix.mjs list); once all are
//       diagnosed, only a file a diagnosis names, except the free writes (the changelog and script-made records)
//   (b) with a sweep recorded, an edit adding test( or // planted: is refused unless a ticketed tester (a row of this
//       session with a real ticket, role tester, at or after the sweep); a hand edit to docs/builds/<version>.json is refused
//   (c) a cap raised, a floor lowered, a cap or floor line removed or added in a gate file is held: an Edit or Write gets
//       the "Owner's yes needed" hold (owner-yes.cjs askText), lifted by the owner's accepted pop-up quoting the edit, and closeout
//       then needs the line's gate: owner-yes record (ci-fix.mjs gate-yes); a shell write is held for the owner alone. A Write
//       that creates a gate file is held; an Edit to a gate file whose old text does not match it is held (numbers unchecked)
//   (d) an edit to the files of an item red a second time is refused, with an owner-ask row in the open log; the item
//       leaves (a)'s count
//   (e) #202-E2E R1: with leadEditFence "enforce" in the base kit.config.json, the lead (a call with no agent_id) edits no file after a
//       sweep or while CI is red, a named file or a free write included; with the key absent or "shadow" the row is only logged
//   docs/builds/*.cifix.jsonl is written only by ci-fix.mjs: refused for every caller, by any tool
//   Shell write forms (Bash, PowerShell, Monitor, the terminal tool) get the same rules, best effort; each target is
//   resolved to an absolute path and judged by its own nearest repo; an unresolvable target is refused only where that
//   repo is red, provisional or has a recorded sweep; a target that names a gate file or the cifix record is held in any state
//   S6: after a recorded sweep the lead's source or test edits need a diagnosis that names the file, whatever the CI state
// The gate words and the per-line compare are read from ci-digest.mjs, the one home closeout.mjs reads too.
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { spawn, spawnSync } = require('child_process');

const OPEN = 'kit-guard-open.log';
const STATE = 'kit-ci-state.json';
const THROTTLE = 'kit-ci-hook.json';
const SWEEP_RECORD = 'kit-sweep-approvals.jsonl';
const AGENT_LOG = 'kit-agent-model.log';
const BUDGET_MS = 3000;
const GH_EVERY_MS = 60 * 1000;
const GH_MAX_MS = 2000;
const EDIT_TOOLS = ['Edit', 'Write', 'MultiEdit', 'NotebookEdit'];
const SHELL_TOOLS = ['Bash', 'PowerShell', 'Monitor', 'mcp__terminal__run_in_terminal'];
const FREE = [/^docs\/changelog\.md$/i, /^docs\/builds\/[^/]+\.next\.jsonl$/i];
const CIFIX_RECORD = /^docs\/builds\/[^/]+\.cifix\.jsonl$/i;
const TEST_FILE = /^tests\/.+\.test\.mjs$/;
const MAY_BE_GATE = /^(\.github\/|scripts\/|tests\/|\.claude\/)|(^|\/)model-floors\.json$/;
const TEST_CALL = /(?<![\w.$])test\s*\(/g;
const PLANTED = /\/\/ planted:/g;
const CLOSEOUT = path.join(__dirname, '..', 'kit-tools', 'closeout.mjs').replace(/\\/g, '/');
const PS_SWITCHES = ['-force', '-recurse', '-nonewline', '-append', '-passthru', '-confirm', '-whatif'];
const PS_FLAG = /-(Path|FilePath|LiteralPath|Destination)(?::|\s+)("[^"]*"|'[^']*'|\S+)/gi;
const CD = /^(?:cd|chdir|pushd|set-location|push-location|sl)(?:\s+|$)(.*)$/i;
const NON_LITERAL = /[$%`(){}*?[\]~]/;

// A call that ran out of its time budget, or a target the hook cannot resolve.
class Deadline extends Error {}
class Unresolved extends Error {}

// The gate words, the per-line compare and the CI digest live once, in ci-digest.mjs (F4), loaded when first needed so an edit
// that no gate rule reads never loads it. A Node that cannot load it throws (ERR_REQUIRE_ESM too): the hook error holds the call.
let DIGEST = null;
const lib = () => DIGEST || (DIGEST = require('../kit-tools/ci-digest.mjs'));
const inGate = (rel) => lib().GATE_FILE.test(rel);

const lf = (s) => String(s ?? '').replace(/\r\n/g, '\n');
const posix = (s) => s.split(path.sep).join('/');
const unquote = (t) => String(t).replace(/^['"]|['"]$/g, '');

function readText(file) {
	try {
		return fs.readFileSync(file, 'utf8');
	} catch (e) {
		if (e.code === 'ENOENT') return null;
		throw e;
	}
}

function readJson(file) {
	const text = readText(file);
	if (text === null) return null;
	try { return JSON.parse(text); } catch { return null; }
}

// The repo a folder is in: its root, git dir and common dir. Walks up with fs reads only; null outside a repo.
function repoOf(folder) {
	if (typeof folder !== 'string' || !path.isAbsolute(folder)) return null;
	let dir = path.resolve(folder);
	for (;;) {
		const dotGit = path.join(dir, '.git');
		let st = null;
		try { st = fs.statSync(dotGit); } catch { /* no .git here */ }
		if (st) {
			let gitdir = dotGit;
			if (st.isFile()) {
				const m = /^gitdir:\s*(.+)$/m.exec(readText(dotGit) || '');
				if (!m) return null;
				gitdir = path.resolve(dir, m[1].trim());
			}
			const cd = readText(path.join(gitdir, 'commondir'));
			return { root: dir, gitdir, common: cd === null ? gitdir : path.resolve(gitdir, cd.trim()) };
		}
		const up = path.dirname(dir);
		if (up === dir) return null;
		dir = up;
	}
}

// The branch name and the full sha HEAD names, read from the files.
function headOf(repo) {
	const head = (readText(path.join(repo.gitdir, 'HEAD')) || '').trim();
	const m = /^ref:\s*(.+)$/.exec(head);
	if (!m) return { branch: null, sha: /^[0-9a-f]{40}$/i.test(head) ? head : null };
	const ref = m[1].trim();
	const branch = ref.startsWith('refs/heads/') ? ref.slice('refs/heads/'.length) : null;
	const loose = readText(path.join(repo.common, ref));
	if (loose !== null) return { branch, sha: loose.trim() };
	for (const line of (readText(path.join(repo.common, 'packed-refs')) || '').split('\n')) {
		const p = line.trim().split(' ');
		if (p[1] === ref) return { branch, sha: p[0] };
	}
	return { branch, sha: null };
}

// The sha of the branch's upstream ref (the pushed head), read from the files; null when none is known. The fence keys on it,
// so a local commit on top of the pushed head does not clear the red run.
function pushedOf(repo, branch) {
	if (branch === null) return null;
	const ref = `refs/remotes/origin/${branch}`;
	const loose = readText(path.join(repo.common, ref));
	if (loose !== null) return loose.trim();
	for (const line of (readText(path.join(repo.common, 'packed-refs')) || '').split('\n')) {
		const p = line.trim().split(' ');
		if (p[1] === ref) return p[0];
	}
	return null;
}

// owner/name of the origin remote, read from the repo's config; null when there is none.
function originOf(repo) {
	const cfg = readText(path.join(repo.common, 'config')) || '';
	const m = /\[remote "origin"\][^[]*?\burl\s*=\s*(\S+)/.exec(cfg);
	if (!m) return null;
	const r = /[:/]([A-Za-z0-9-]+)\/([A-Za-z0-9._-]+?)(?:\.git)?\/?$/.exec(m[1]);
	return r ? `${r[1]}/${r[2]}` : null;
}

// gh from the absolute PATH folders, skipping the call's own folder and any relative entry (watch.mjs program() reads so).
function ghPath(cwd) {
	const win = process.platform === 'win32';
	const name = win ? 'gh.exe' : 'gh';
	for (const d of String(process.env.PATH || '').split(win ? ';' : ':')) {
		if (!d || !path.isAbsolute(d) || path.resolve(d).toLowerCase() === path.resolve(cwd).toLowerCase()) continue;
		const p = path.join(d, name);
		try {
			if (fs.statSync(p).isFile()) return p;
		} catch { /* not in this folder */ }
	}
	return null;
}

// One gh call from node's own folder, inside the time left of the call. Null when gh is missing, fails or runs out of time.
function gh(ctx, args) {
	const left = ctx.deadline - Date.now();
	if (left < 50) return null;
	const exe = ghPath(String(ctx.input.cwd || process.cwd()));
	if (exe === null) return null;
	const r = spawnSync(exe, args, { cwd: path.dirname(process.execPath), encoding: 'utf8', timeout: Math.min(GH_MAX_MS, left), windowsHide: true, env: process.env });
	return r.status === 0 ? r.stdout : null;
}

// The CI state file, read whole. Missing is null; unreadable or not a state throws (fail closed).
function readState(common) {
	const text = readText(path.join(common, STATE));
	if (text === null) return null;
	const s = JSON.parse(text);
	if (!s || typeof s !== 'object' || typeof s.sha !== 'string' || !Array.isArray(s.failed)) throw new Error(`${STATE} has no sha and no failed list`);
	return s;
}

function writeState(common, state) {
	try {
		fs.writeFileSync(path.join(common, STATE), `${JSON.stringify(state, null, 2)}\n`);
	} catch { /* the next call reads gh again */ }
}

function logRow(common, cause) {
	fs.appendFileSync(path.join(common, OPEN), `${JSON.stringify({ at: new Date().toISOString(), hook: 'ci-fix', cause })}\n`);
}

// The CI state for HEAD: a settled entry is read as it is; otherwise gh is asked at most once a minute. A provisional
// red entry is held, never read as unknown. Returns the entry for HEAD, or null when none is known.
function ciFor(ctx, repo, head) {
	const state = readState(repo.common);
	const own = state && state.sha === head ? state : null;
	if (own && !own.provisional && own.settled !== false) {
		if (own.verdict === 'green') resetOnGreen(repo, own);
		return own;
	}
	const name = originOf(repo);
	const throttle = readJson(path.join(repo.common, THROTTLE));
	const fresh = !!throttle && throttle.sha === head && Date.now() - throttle.at < GH_EVERY_MS;
	if (name === null || fresh || ctx.deadline - Date.now() < 200) return own;
	const out = gh(ctx, ['run', 'list', '-R', name, '--commit', head, '--json', 'databaseId,name,status,conclusion']);
	fs.writeFileSync(path.join(repo.common, THROTTLE), JSON.stringify({ sha: head, at: Date.now() }));
	let runs = null;
	try { runs = out === null ? null : JSON.parse(out); } catch { runs = null; }
	if (!Array.isArray(runs)) {
		logRow(repo.common, `CI unknown: gh could not read the runs of ${head.slice(0, 12)}; the edit goes through`);
		return own;
	}
	if (runs.length === 0 || runs.some((r) => r.status !== 'completed')) return own;
	const at = new Date().toISOString();
	// Of the runs that are not green, one that was not cancelled is the failure (as ci-wait.mjs counts them, L2), and of
	// those the run named CI: a cancelled or other workflow's run holds none of its failing tests (K491).
	const bad = runs.filter((r) => !['success', 'skipped', 'neutral'].includes(r.conclusion));
	const live = bad.filter((r) => r.conclusion !== 'cancelled');
	const pool = live.length ? live : bad;
	const red = pool.find((r) => r.name === 'CI') || pool[0];
	if (!red) {
		const green = { sha: head, run: runs[0].databaseId, verdict: 'green', settled: true, failed: [], at };
		writeState(repo.common, green);
		resetOnGreen(repo, green);
		return green;
	}
	effortRow(repo, head, red.databaseId);
	return fillRed(ctx, repo, name, head, red.databaseId);
}

// A red head: a provisional entry first, then the failing items from the jobs API and each failed job's log, as long as
// the call's time lasts. Whatever is not read in time stays provisional, which holds edits.
function fillRed(ctx, repo, name, head, runId) {
	const provisional = { sha: head, run: runId, verdict: 'red', settled: false, provisional: true, failed: [], at: new Date().toISOString() };
	writeState(repo.common, provisional);
	const jobsOut = gh(ctx, ['run', 'view', String(runId), '-R', name, '--json', 'jobs']);
	let jobs = null;
	try { jobs = jobsOut === null ? null : JSON.parse(jobsOut); } catch { jobs = null; }
	if (!jobs || !Array.isArray(jobs.jobs)) return provisional;
	try {
		const { digest } = lib();
		const prior = new Set(cifixLines(repo.root).lines.map((l) => l.key));
		const d = digest(jobs, (job) => {
			const text = gh(ctx, ['run', 'view', String(runId), '-R', name, '--log-failed', '--job', String(job.databaseId ?? job.id)]);
			if (text === null) throw new Deadline('a log of the red run was not read in time');
			return text;
		}, prior);
		// A red run whose jobs digest to no items (only a rollup failed) is not read yet: it stays provisional and unsettled.
		if (d.items.length === 0) return provisional;
		const full = { sha: head, run: runId, verdict: 'red', settled: true, failed: d.items, at: new Date().toISOString() };
		writeState(repo.common, full);
		return full;
	} catch (e) {
		// A Node without require(esm) cannot load the digest: the entry stays provisional, which holds edits (F13).
		if (e instanceof Deadline || e.code === 'ERR_REQUIRE_ESM') return provisional;
		throw e;
	}
}

// The cifix record of the build: its version and its lines. Throws on a line that is not an object.
function cifixLines(root) {
	const v = readText(path.join(root, 'VERSION'));
	if (v === null) return { version: null, lines: [] };
	const version = v.trim();
	const text = readText(path.join(root, 'docs', 'builds', `${version}.cifix.jsonl`));
	if (text === null) return { version, lines: [] };
	const lines = text.split('\n').filter((l) => l.trim() !== '').map((l) => {
		const o = JSON.parse(l);
		if (!o || typeof o !== 'object' || Array.isArray(o)) throw new Error('a cifix line is not an object');
		return o;
	});
	return { version, lines };
}

// True unless git says the commit is a known non-ancestor of HEAD (merge-base status 1): twin of headAncestor in agent-model.cjs.
function headAncestor(repo, head) {
	if (typeof head !== 'string' || !/^[0-9a-f]{4,64}$/i.test(head)) return false;
	const r = spawnSync('git', ['-C', repo.root, '-c', 'core.fsmonitor=false', 'merge-base', '--is-ancestor', head, 'HEAD'], { cwd: path.dirname(process.execPath), timeout: 3000, windowsHide: true });
	return r.status !== 1;
}

// #202-E2E R1: true when the base kit.config.json (origin/main) reads leadEditFence "enforce". An absent key, an unreadable file or any
// other value reads as shadow, the shipped default. KIT_LEAD_EDIT_FENCE=enforce in env can only tighten it (edit-fence.cjs reads the same).
function leadFenceEnforced(repo) {
	if (process.env.KIT_LEAD_EDIT_FENCE === 'enforce') return true;
	try {
		const r = spawnSync('git', ['-C', repo.root, '-c', 'core.fsmonitor=false', '--no-replace-objects', 'show', 'origin/main:kit.config.json'], { cwd: path.dirname(process.execPath), timeout: 3000, windowsHide: true, encoding: 'utf8' });
		if (r.status !== 0) return false;
		const doc = JSON.parse(r.stdout);
		return Boolean(doc && doc.leadEditFence === 'enforce');
	} catch {
		return false;
	}
}

// The branch's recorded sweep: {since} (the newest such decision's time in ms) for a decision with an outcome that is not noneRan, on this
// branch or with its head at or behind HEAD, or any decision on a detached HEAD (twin of recordedSweep in agent-model.cjs, which
// this file cannot import); null when none. Throws on a line that is not a record.
function sweepOf(repo, branch) {
	const text = readText(path.join(repo.common, SWEEP_RECORD));
	if (text === null) return null;
	const rows = text.split('\n').filter((l) => l.trim() !== '').map((l) => {
		const o = JSON.parse(l);
		if (!o || typeof o !== 'object' || Array.isArray(o)) throw new Error(`${SWEEP_RECORD} has a line that is not a record`);
		return o;
	});
	const times = rows.filter((x) => x.kind === 'decision' && typeof x.contract === 'string'
		&& rows.some((o) => o.kind === 'outcome' && o.contract === x.contract && o.noneRan !== true)
		&& (branch === null || x.branch === branch || headAncestor(repo, x.head))).map((x) => Date.parse(String(x.time)) || 0);
	return times.length ? { since: Math.max(...times) } : null;
}

// A ticketed tester: a row of this session in kit-agent-model.log with a real ticket, role tester, no reason, at or after the sweep.
function ticketed(common, input, since) {
	if (input.agent_type !== 'tester' || !input.session_id) return false;
	const text = readText(path.join(common, AGENT_LOG));
	if (text === null) return false;
	return text.split('\n').filter((l) => l.trim() !== '').map((l) => JSON.parse(l))
		.some((r) => r && r.session === input.session_id && typeof r.ticket === 'string' && r.ticket !== '' && r.ticket !== 'none'
			&& r.noTicket !== true && r.role === 'tester' && r.reason === undefined && Date.parse(String(r.at)) >= since);
}

// NEW-4: the retry ledger <git common>/kit-fix-rounds.jsonl, shared with ci-fix.mjs and loop.mjs (twin of readLedger in
// ci-fix.mjs, which this file cannot import without loading an ES module on every edit). One row per round; every non-blank
// line is one JSON object of exactly the seven keys, in 512 bytes, with a known kind, the limit that kind carries, a whole
// attempt from 1 and names. Returns { rounds } (the runs ci-fix.mjs recorded as ciFix rounds since the last reset) or
// { fault } naming the first line it cannot trust.
const LEDGER = 'kit-fix-rounds.jsonl';
const LEDGER_KINDS = ['fixRound', 'ciFix', 'debugTries', 'bakeoff', 'reset'];
const LEDGER_KEYS = ['at', 'runId', 'logicalId', 'kind', 'attempt', 'limit', 'source'];
const LEDGER_MAX_BYTES = 512;
const CI_FIX_CAP = 2;
// Intake #1 Row 4: a ledger row may carry a retry digest { attempt, diffSha, hyp, fail, loc, ref } of at most 200 bytes
// (written by loop.mjs and ci-fix.mjs). The rules are contracts.mjs validateRetryDigest's, held here so the hook loads no ESM.
const DIGEST_KEYS = ['attempt', 'diffSha', 'hyp', 'fail', 'loc', 'ref'];
const DIGEST_MAX_BYTES = 200;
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
// Effort Default = Medium: a red CI run the hook reads from gh is one measured medium builder failure, a row in
// <git common>/kit-effort-escalations.jsonl that agent-model.cjs counts toward the medium -> high unlock. One row per run;
// a link or a folder at the log path is never written through, and the fault is logged.
const EFFORT_LOG = 'kit-effort-escalations.jsonl';
const EFFORT_ROW_MAX = 512;
function effortRow(repo, head, runId) {
	const file = path.join(repo.common, EFFORT_LOG);
	try {
		const st = fs.lstatSync(file, { throwIfNoEntry: false });
		if (st && (st.isSymbolicLink() || !st.isFile())) { logRow(repo.common, `${EFFORT_LOG} is a link or not a plain file; no failure row was written for run ${runId}`); return; }
		const id = String(runId);
		if (st && fs.readFileSync(file, 'latin1').split('\n').some((l) => { try { return JSON.parse(l).runId === id; } catch { return false; } })) return;
		const line = JSON.stringify({ at: new Date().toISOString(), headSha: head, role: 'builder', effort: 'medium', failureClass: 'ci-red', runId: id });
		if (/^[0-9a-f]{40}$/.test(head) && Buffer.byteLength(line) <= EFFORT_ROW_MAX && /^[\x20-\x7e]+$/.test(line)) fs.appendFileSync(file, `${line}\n`);
	} catch (e) {
		logRow(repo.common, `${EFFORT_LOG}: the failure row was not written (${e.code || e.message})`);
	}
}
// The CI-fix cap: limits.ciFix of the main checkout's .claude/bounds.json (beside the shared ledger) when that is a plain file
// holding a whole number from 1, else 2 (twin of ciCapOf in ci-fix.mjs). The rows keep their fixed limit of 2.
function ciCapOf(common) {
	try {
		const file = path.join(path.dirname(common), '.claude', 'bounds.json');
		const st = fs.lstatSync(file);
		if (st.isSymbolicLink() || !st.isFile()) return CI_FIX_CAP;
		const n = JSON.parse(fs.readFileSync(file, 'utf8'))?.limits?.ciFix;
		return Number.isInteger(n) && n >= 1 ? n : CI_FIX_CAP;
	} catch {
		return CI_FIX_CAP;
	}
}
function readLedger(common) {
	let text;
	try {
		const st = fs.lstatSync(path.join(common, LEDGER));
		if (st.isSymbolicLink() || !st.isFile()) return { fault: `${LEDGER} is a link or not a plain file` };
		text = fs.readFileSync(path.join(common, LEDGER), 'utf8');
	} catch (e) {
		// Only a missing file is an empty ledger; a folder, a link or a read that failed is a fault, so the edit is held.
		return e.code === 'ENOENT' ? { rounds: new Set() } : { fault: `${LEDGER} cannot be read (${e.code || e.message})` };
	}
	let rounds = new Set();
	const lines = text.split(/\r?\n/);
	for (let i = 0; i < lines.length; i++) {
		if (lines[i].trim() === '') continue;
		const bad = (why) => ({ fault: `${LEDGER} line ${i + 1} ${why}` });
		let r;
		try { r = JSON.parse(lines[i]); } catch { return bad('is not JSON'); }
		if (!r || typeof r !== 'object' || Array.isArray(r)) return bad('is not an object');
		if (Buffer.byteLength(lines[i]) > LEDGER_MAX_BYTES) return bad(`is over ${LEDGER_MAX_BYTES} bytes`);
		const keys = Object.keys(r).filter((k) => k !== 'digest');
		if (keys.length !== LEDGER_KEYS.length || !LEDGER_KEYS.every((k) => keys.includes(k))) return bad(`does not hold exactly ${LEDGER_KEYS.join(', ')}`);
		if ('digest' in r && digestFault(r.digest)) return bad(`has an invalid digest (${digestFault(r.digest)})`);
		if (!LEDGER_KINDS.includes(r.kind)) return bad('has an unknown kind');
		if (r.limit !== (r.kind === 'bakeoff' ? 1 : 2)) return bad('has a limit its kind does not carry');
		if (!Number.isInteger(r.attempt) || r.attempt < 1) return bad('has no whole attempt from 1');
		for (const k of ['at', 'runId', 'logicalId', 'source']) if (typeof r[k] !== 'string' || r[k].trim() === '') return bad(`has an empty ${k}`);
		if (r.kind === 'reset' && r.logicalId === 'ciFix') rounds = new Set();
		// R8-F6: one CI run is one round, whether ci-fix.mjs or loop.mjs recorded it (twin of ciRounds in ci-fix.mjs).
		else if (r.kind === 'ciFix') rounds.add(String(r.runId));
	}
	return { rounds };
}

// A settled green run on HEAD ends the CI-fix streak in the shared ledger: one reset row, written only where rounds are
// still counted, so a green state read on every edit adds nothing after the first. The ledger must be a plain file the
// readers trust (a link, a folder or a line they cannot read is left alone, and the hold on it stays).
function resetOnGreen(repo, green) {
	try {
		const file = path.join(repo.common, LEDGER);
		const st = fs.lstatSync(file, { throwIfNoEntry: false });
		if (!st || st.isSymbolicLink() || !st.isFile()) return;
		const read = readLedger(repo.common);
		if (read.fault || read.rounds.size === 0) return;
		const row = { at: new Date().toISOString(), runId: String(green.run || '0'), logicalId: 'ciFix', kind: 'reset', attempt: 1, limit: CI_FIX_CAP, source: 'ci-fix' };
		fs.appendFileSync(file, `${JSON.stringify(row)}\n`);
	} catch (e) {
		logRow(repo.common, `${LEDGER}: the green reset was not written (${e.code || e.message})`);
	}
}

// The ledger's hold on an edit in a red repo, or null: an unreadable ledger, or two earlier CI-fix rounds with this run a
// third, is the owner's. Each hold is logged with the ledger or the cap named.
function ledgerHold(info) {
	if (!info.red) return null;
	if (info.ledger.fault) {
		logRow(info.repo.common, `${LEDGER}: ${info.ledger.fault}; the edit is held until the owner looks`);
		return `Held for the owner: ${info.ledger.fault}, so the retry count cannot be trusted. Stop and ask the owner to look at ${LEDGER}.`;
	}
	const earlierRuns = [...info.ledger.rounds].filter((r) => r !== String(info.red.run));
	const cap = ciCapOf(info.repo.common);
	if (earlierRuns.length >= cap) {
		logRow(info.repo.common, `ci-fix cap: ${earlierRuns.length} rounds are used (the cap is ${cap} rounds) and run ${info.red.run} is a third; the owner's call`);
		return `Held for the owner: the CI-fix cap is ${cap} rounds and ${earlierRuns.length} are used, so run ${info.red.run} is a third round. Stop and ask the owner.`;
	}
	return null;
}

// The repo state of one repo for this call, read once.
function infoOf(ctx, repo) {
	const cached = ctx.infos.get(repo.root);
	if (cached) return cached;
	const head = headOf(repo);
	const ciSha = pushedOf(repo, head.branch) || head.sha;
	const got = ciSha === null ? null : ciFor(ctx, repo, ciSha);
	const cifix = cifixLines(repo.root);
	// A red head, or an entry the hook or ci-wait marked provisional (its items not read yet), holds edits.
	const red = got && (got.verdict === 'red' || got.provisional === true) ? got : null;
	const runNo = red ? red.run : null;
	const items = red ? red.failed.filter((i) => i && typeof i.key === 'string') : [];
	const lines = cifix.lines;
	const diagnosed = (it) => lines.filter((l) => l.key === it.key && l.run === runNo);
	const earlier = (it) => lines.filter((l) => l.key === it.key && l.run !== runNo);
	const info = {
		repo,
		short: head.sha ? head.sha.slice(0, 12) : 'HEAD',
		red,
		provisional: !!(red && red.provisional),
		items,
		open: items.filter((it) => diagnosed(it).length === 0 && earlier(it).length === 0),
		twice: items.filter((it) => diagnosed(it).length === 0 && earlier(it).length > 0),
		earlier,
		named: new Set(lines.filter((l) => l.run === runNo).flatMap((l) => (Array.isArray(l.files) ? l.files : [])).map((f) => String(f).toLowerCase())),
		version: cifix.version,
		sweep: sweepOf(repo, head.branch),
		ledger: red ? readLedger(repo.common) : { rounds: new Set() },
	};
	ctx.infos.set(repo.root, info);
	return info;
}

// The absolute path of a target: a relative name against the base folder, which must be absolute. A glob, a variable, an
// expression or a home path is not a literal name: the hook cannot read it, so the call is refused.
function resolveTarget(raw, base) {
	if (typeof raw !== 'string' || raw.trim() === '') throw new Unresolved('the call names no file');
	if (NON_LITERAL.test(raw) || raw.startsWith('~')) throw new Unresolved(`the file ${raw} is named by a variable, glob or expression, which the hook cannot read`);
	if (path.isAbsolute(raw)) return path.resolve(raw);
	if (typeof base !== 'string' || base === '' || !path.isAbsolute(base)) throw new Unresolved(`the file ${raw} is relative to a folder the hook cannot resolve`);
	return path.resolve(base, raw);
}

// The edits of an Edit, Write, MultiEdit or NotebookEdit call: {repo, rel, key, exists, before, after, unmatched}.
function editWrites(ctx, tool, tin) {
	const abs = resolveTarget(tin.file_path ?? tin.notebook_path, String(ctx.input.cwd || ''));
	const repo = repoOf(path.dirname(abs));
	if (repo === null) return [];
	const rel = posix(path.relative(repo.root, abs));
	const now = readText(abs);
	const before = lf(now ?? '');
	let after = before;
	let unmatched = false;
	const apply = (text, oldText, newText, all) => {
		const o = lf(oldText);
		const n = lf(newText);
		if (typeof oldText !== 'string' || o === '' || !text.includes(o)) { unmatched = true; return text; }
		if (all) return text.split(o).join(n);
		const i = text.indexOf(o);
		return text.slice(0, i) + n + text.slice(i + o.length);
	};
	if (tool === 'Write') after = lf(tin.content);
	else if (tool === 'Edit') after = apply(after, tin.old_string, tin.new_string, tin.replace_all === true);
	else if (tool === 'MultiEdit') for (const e of Array.isArray(tin.edits) ? tin.edits : []) after = apply(after, e.old_string, e.new_string, e.replace_all === true);
	return [{ repo, rel, key: rel.toLowerCase(), exists: now !== null, before, after, unmatched, bash: false }];
}

// The names one shell segment writes to: redirects, tee, sed -i, git checkout --, writeFile in node -e, PowerShell's cmdlets
// (every -Path, -FilePath, -LiteralPath and -Destination value, comma lists split; Move-Item's source too) and [IO.File]
// calls (Copy: the destination; Move and Replace: every argument; the rest: the first). Best effort. Names are unresolved.
function shellNames(seg) {
	const names = new Set();
	let unknown = false;
	let unclear = false;
	const add = (t) => { const v = unquote(t); if (v && !/^[-&|;]/.test(v)) names.add(v); };
	// A redirect's target is read; quoted text elsewhere (a commit message, a -> arrow in a string) is not a target.
	for (const m of seg.matchAll(/((?<![-=])>>?\s*)("[^"]*"|'[^']*'|[^\s;&|<>]+)|"[^"]*"|'[^']*'/g)) if (m[2]) add(m[2]);
	// cp, install, ln, rsync (the last name is the target), mv and truncate (every name), at the start of the segment
	const cm = /^(?:\w+=\S*\s+)*(?:(?:sudo|command|exec)\s+)?(cp|mv|install|ln|rsync|truncate)\b(.*)$/i.exec(seg);
	if (cm) {
		const pos = (cm[2].match(/(?:"[^"]*"|'[^']*'|[^\s"'])+/g) || []).filter((t) => !t.startsWith('-')).map((t) => t.replace(/["']/g, ''));
		const verb = cm[1].toLowerCase();
		const picked = verb === 'mv' || verb === 'truncate' ? pos : pos.length >= 2 ? [pos[pos.length - 1]] : [];
		for (const t of picked) add(t);
	}
	for (const m of seg.matchAll(/\btee\b([^;&|]*)/g)) m[1].trim().split(/\s+/).forEach(add);
	for (const m of seg.matchAll(/\bsed\b([^;&|]*)/g)) if (/(^|\s)(-i|--in-place)/.test(m[1])) m[1].trim().split(/\s+/).forEach(add);
	for (const m of seg.matchAll(/\bgit\s+checkout\b([^;&|]*)/g)) {
		const i = m[1].indexOf(' -- ');
		if (i >= 0) m[1].slice(i + 4).trim().split(/\s+/).forEach(add);
	}
	if (/\bgit\s+apply\b/i.test(seg)) unknown = true;
	// A .NET file call with no closing paren, or a PowerShell list that goes on after a space, is a write the hook cannot read.
	if (/\[(?:System\.)?IO\.File\]::\s*\w+\s*\((?![^)]*\))/i.test(seg)) unclear = true;
	for (const m of seg.matchAll(/\b(?:writeFile|appendFile)(?:Sync)?\s*\(\s*(['"`])([^'"`]+)\1/g)) add(m[2]);
	for (const m of seg.matchAll(/\[(?:System\.)?IO\.File\]::\s*(\w+)\s*\(([^)]*)\)/gi)) {
		const args = m[2].split(',').map((a) => a.trim());
		const method = m[1].toLowerCase();
		const picked = method === 'copy' ? [args[1]] : method === 'move' || method === 'replace' ? args : [args[0]];
		for (const a of picked) if (a !== undefined && a !== '') add(a);
	}
	for (const m of seg.matchAll(/\b(Set-Content|Add-Content|Out-File|Copy-Item|Move-Item|Clear-Content|Remove-Item|Rename-Item|New-Item)\b([^;|\r\n]*)/gi)) {
		const cmd = m[1].toLowerCase();
		const args = m[2];
		const flags = [...args.matchAll(PS_FLAG)];
		const rest = args.replace(PS_FLAG, ' ').trim().split(/\s+/).filter(Boolean);
		const pos = [];
		for (let i = 0; i < rest.length; i++) {
			if (rest[i].startsWith('-')) { if (!PS_SWITCHES.includes(rest[i].toLowerCase())) i++; continue; }
			pos.push(rest[i]);
		}
		const values = (keep) => flags.filter((f) => keep(f[1].toLowerCase())).forEach((f) => {
			if (/,$/.test(f[2])) unclear = true;
			unquote(f[2]).split(',').forEach(add);
		});
		if (cmd === 'copy-item') {
			values((flag) => flag === 'destination');
			const hasSource = flags.some((f) => f[1].toLowerCase() !== 'destination');
			if (!flags.some((f) => f[1].toLowerCase() === 'destination') && (pos.length >= 2 || (hasSource && pos.length >= 1))) add(pos[pos.length - 1]);
		} else if (cmd === 'move-item') {
			values(() => true);
			pos.forEach(add);
		} else {
			values(() => true);
			if (flags.length === 0 && pos.length) unquote(pos[0]).split(',').forEach(add);
		}
	}
	// An interpreter call (bash -c, sh -c, pwsh -Command) or a $( ) or backtick substitution whose text carries a write: the
	// write is read, and the call is unclear besides. A heredoc body is text, not a command, so it is not read.
	let interp = false;
	const inners = [];
	const ip = /\b(?:ba|z|da|k)?sh\b[^|;&\n]*?\s-\w*c\s+(.+)$|\b(?:pwsh|powershell)(?:\.exe)?\b[^|;&\n]*?\s-(?:c|command)\s+(.+)$/i.exec(seg);
	if (ip) inners.push(String(ip[1] || ip[2]).trim().replace(/^(["'])([\s\S]*)\1$/, '$2'));
	for (const m of seg.matchAll(/\$\(([^()]*)\)|`([^`]*)`/g)) inners.push(m[1] || m[2] || '');
	for (const inner of inners) {
		if (inner === '' || /<</.test(inner)) continue;
		const r = shellNames(inner);
		if (r.names.size || r.unknown || r.unclear || r.interp) {
			interp = true;
			r.names.forEach((n) => names.add(n));
			if (r.unknown) unknown = true;
		}
	}
	return { names, unknown, unclear, interp };
}

// A folder change: cd, chdir, pushd, Set-Location, Push-Location or sl to a literal folder moves the base for the segments
// after it; anything else (no argument, a variable, a glob, "-") leaves no base, so a relative target after it is refused.
function moveBase(base, arg, root) {
	const a = unquote(String(arg || '').trim().replace(/^-(?:Path|LiteralPath)(?::|\s+)/i, ''));
	if (base === null || a === '' || a === '-' || NON_LITERAL.test(a)) return null;
	const p = path.resolve(base, a);
	// A folder outside the call's repo, or one that is not there, leaves no base: a relative target after it is unclear.
	if (root !== null && !(p.toLowerCase() === root.toLowerCase() || p.toLowerCase().startsWith(root.toLowerCase() + path.sep))) return null;
	try {
		if (!fs.statSync(p).isDirectory()) return null;
	} catch {
		return null;
	}
	return p;
}

// The writes of a shell call, segment by segment in order (the separators: &&, ||, ;, |, newline). Each named file that
// resolves is a write, judged by its own repo later; one that does not exist is a write with an empty before-text. An
// unresolvable target throws (refused). git apply is a write to the call's own repo.
function shellWrites(ctx, command) {
	const out = [];
	let unknown = false;
	const callRepo = repoOf(String(ctx.input.cwd || ''));
	const callRoot = callRepo === null ? null : callRepo.root;
	let base = String(ctx.input.cwd || '');
	// The separators are &&, ||, ;, |, a newline and a single & (not the & of 2>&1 or &>). After a single & the folder the next
	// segment runs in is not known (the cd before it may have run in the background), so a relative target after it is unclear.
	const pieces = command.split(/(&&|\|\||;|\||(?<![>&|])&(?![&>])|\r?\n)/);
	for (let p = 0; p < pieces.length; p += 2) {
		const seg = pieces[p].trim();
		if (p > 0 && pieces[p - 1] === '&') base = null;
		if (seg === '') continue;
		const cd = CD.exec(seg);
		if (cd) { base = moveBase(base, cd[1], callRoot); continue; }
		const found = shellNames(seg);
		if (found.unknown) unknown = true;
		if (found.unclear) out.push({ unresolved: true, repo: callRepo, rel: seg, key: seg, text: seg, exists: false, before: '', after: null, unmatched: false, bash: true, command, reason: 'a write the hook cannot read' });
		if (found.interp) out.push({ unresolved: true, repo: callRepo, rel: seg, key: seg, text: seg, exists: false, before: '', after: null, unmatched: false, bash: true, command, reason: 'an interpreter call or substitution carries a write' });
		for (const n of found.names) {
			let abs;
			try {
				abs = resolveTarget(n, base === null ? '' : base);
			} catch (e) {
				if (!(e instanceof Unresolved)) throw e;
				out.push({ unresolved: true, repo: callRepo, rel: n, key: n.toLowerCase(), text: seg, exists: false, before: '', after: null, unmatched: false, bash: true, command, reason: e.message });
				continue;
			}
			const repo = repoOf(path.dirname(abs));
			if (repo === null) continue;
			const rel = posix(path.relative(repo.root, abs));
			const now = readText(abs);
			out.push({ repo, rel, key: rel.toLowerCase(), exists: now !== null, before: lf(now ?? ''), after: null, unmatched: false, bash: true, command });
		}
	}
	if (unknown) {
		const repo = repoOf(String(ctx.input.cwd || ''));
		if (repo !== null) out.push({ repo, rel: null, key: null, exists: true, before: '', after: null, unmatched: false, bash: true, unknown: true, command });
	}
	return out;
}

const WORKFLOW_FILE = /^\.github\/workflows\/.+\.ya?ml$/i;

// The gate lines of a file's text (ci-digest.mjs gateLine: the one reader of cap, floor and mixed lines).
function stripStartTitle232(lineStr, title) {
	if (typeof lineStr !== 'string' || typeof title !== 'string' || !title || title === '?') return String(lineStr || '');
	for (const q of ["'", '"', '`']) {
		const esc = title.replace(/\\/g, '\\\\').split(q).join(`\\${q}`);
		const lit = `${q}${esc}${q}`;
		const pos = lineStr.indexOf(lit);
		if (pos >= 0) return `${lineStr.slice(0, pos)}${q}${q}${lineStr.slice(pos + lit.length)}`;
	}
	return lineStr;
}

function enclosingTestMeta(spans, rawLines, lineIdx) {
	if (!Array.isArray(spans) || spans.length === 0) {
		return { enclosingTitle: '', testIndex: -1, spanFrom: -1, spanBodyHash: '' };
	}
	let hitIdx = -1;
	for (let k = 0; k < spans.length; k++) {
		const s = spans[k];
		if (s && typeof s.from === 'number' && typeof s.to === 'number' && s.from <= lineIdx && lineIdx <= s.to) {
			hitIdx = k;
		}
	}
	if (hitIdx < 0) return { enclosingTitle: '', testIndex: -1, spanFrom: -1, spanBodyHash: '' };
	const s = spans[hitIdx];
	const enclosingTitle = String(s.name || '');
	const spanLines = Array.isArray(rawLines) ? rawLines.slice(s.from, s.to + 1) : [];
	if (spanLines.length > 0) spanLines[0] = stripStartTitle232(spanLines[0], enclosingTitle);
	const normBody = spanLines
		.join('\n')
		.replace(/timeout\s*:\s*\d+(?:\.\d+)?/g, 'timeout: #')
		.replace(/[ \t]+/g, ' ')
		.trim();
	const spanBodyHash = crypto.createHash('sha256').update(normBody, 'utf8').digest('hex').slice(0, 16);
	return { enclosingTitle, testIndex: hitIdx, spanFrom: s.from, spanBodyHash };
}

function pairRenamedTestLines(pairs, lost, added, wasStarts, nowStarts) {
	if (!Array.isArray(lost) || !Array.isArray(added) || lost.length === 0 || added.length === 0) {
		return { pairs, lost, added };
	}
	const ws = Array.isArray(wasStarts) ? wasStarts : [];
	const ns = Array.isArray(nowStarts) ? nowStarts : [];
	if (ws.length === 0 || ws.length !== ns.length) {
		return { pairs, lost, added };
	}
	const wasNames = new Set(ws.map((s) => s && String(s.name || '')).filter(Boolean));
	const nowNames = new Set(ns.map((s) => s && String(s.name || '')).filter(Boolean));
	const usedLost = new Set();
	const usedAdded = new Set();
	const extraPairs = [];
	for (let li = 0; li < lost.length; li++) {
		const x = lost[li];
		const oldT = x && x.enclosingTitle ? String(x.enclosingTitle) : '';
		const xRKey = x && (x.renameKey || x.baseKey);
		if (!oldT || oldT === '?' || nowNames.has(oldT) || !xRKey || typeof x.testIndex !== 'number' || x.testIndex < 0 || !x.spanBodyHash) continue;
		for (let ai = 0; ai < added.length; ai++) {
			if (usedAdded.has(ai)) continue;
			const y = added[ai];
			const newT = y && y.enclosingTitle ? String(y.enclosingTitle) : '';
			const yRKey = y && (y.renameKey || y.baseKey);
			if (!newT || newT === '?' || wasNames.has(newT) || !yRKey || typeof y.testIndex !== 'number' || y.testIndex < 0 || !y.spanBodyHash) continue;
			if (x.testIndex !== y.testIndex) continue;
			if (x.spanBodyHash !== y.spanBodyHash) continue;
			if (x.kind !== y.kind || xRKey !== yRKey) continue;
			usedLost.add(li);
			usedAdded.add(ai);
			extraPairs.push([x, y]);
			break;
		}
	}
	if (extraPairs.length === 0) return { pairs, lost, added };
	return {
		pairs: pairs.concat(extraPairs),
		lost: lost.filter((_, i) => !usedLost.has(i)),
		added: added.filter((_, i) => !usedAdded.has(i)),
	};
}

function gateEntries(rel, text) {
	const { gateLine } = lib();
	const rawLines = lf(text).split('\n');
	if (!TEST_FILE.test(rel)) return rawLines.map((line) => gateLine(rel, line)).filter(Boolean);
	let spans = [];
	try { spans = spansOf(text); } catch { spans = []; }
	const nameCounts = new Map();
	for (const s of spans) {
		const nm = s && s.name ? String(s.name) : '';
		nameCounts.set(nm, (nameCounts.get(nm) || 0) + 1);
	}
	return rawLines.map((line, idx) => {
		const g = gateLine(rel, line);
		if (!g) return null;
		const meta = enclosingTestMeta(spans, rawLines, idx);
		const baseKey = g.key;
		const renameKey = (meta.spanFrom === idx && meta.enclosingTitle && meta.enclosingTitle !== '?')
			? stripStartTitle232(baseKey, meta.enclosingTitle).replace(/[ \t]+/g, ' ').trim()
			: baseKey;
		let titleTag = '';
		if (meta.testIndex >= 0 || meta.enclosingTitle) {
			const dupOrAnon = !meta.enclosingTitle || meta.enclosingTitle === '?' || (nameCounts.get(meta.enclosingTitle) || 0) > 1;
			const sig = dupOrAnon ? `${meta.enclosingTitle}\u0000${meta.spanBodyHash}` : meta.enclosingTitle;
			titleTag = `::t=${crypto.createHash('sha256').update(sig, 'utf8').digest('hex').slice(0, 12)}`;
		}
		return {
			...g,
			baseKey,
			renameKey,
			scopedKey: baseKey + titleTag,
			enclosingTitle: meta.enclosingTitle,
			testIndex: meta.testIndex,
			spanBodyHash: meta.spanBodyHash,
		};
	}).filter(Boolean);
}

// Checks whether a non-block-scalar YAML line under jobs: contains any unclosed double or single quote
// (excluding plain-scalar apostrophes inside words such as Main's or PR's).
function hasUnclosedYamlQuote(s) {
	for (let i = 0; i < s.length; i++) {
		const c = s[i];
		if (c === '"') {
			let closed = false;
			for (let j = i + 1; j < s.length; j++) {
				if (s[j] === '\\') { j++; continue; }
				if (s[j] === '"') { i = j; closed = true; break; }
			}
			if (!closed) return true;
		} else if (c === "'") {
			if (i > 0 && i + 1 < s.length && /\w/.test(s[i - 1]) && /\w/.test(s[i + 1])) continue;
			let closed = false;
			for (let j = i + 1; j < s.length; j++) {
				if (s[j] === "'" && s[j + 1] === "'") { j++; continue; }
				if (s[j] === "'") { i = j; closed = true; break; }
			}
			if (!closed) return true;
		}
	}
	return false;
}

// Job/step YAML scoping for .github/workflows/*.yml: tracks (jobId, level) per line and fails closed
// (trusted = false) on any YAML construct that could spoof or shadow a job-level timeout-minutes key.
function yamlJobScopes(text) {
	const { codeOf } = lib();
	const rawLines = lf(text).split('\n');
	const lines = new Array(rawLines.length);
	const jobs = new Set();
	let trusted = true;
	let sawJobs = false;
	let inJobs = false;
	let jobsIndent = -1;
	let jobIndent = -1;
	let curJob = null;
	let propIndent = -1;
	let inSteps = false;
	let hasJobTimeout = false;
	let blockIndent = -1;
	let maxJobTimeout = 0;

	for (let i = 0; i < rawLines.length; i++) {
		const raw = rawLines[i];
		if (raw.includes('\t')) trusted = false;
		if (/^(?:---|\.\.\.)(?:\s|$)/.test(raw)) trusted = false;
		const trimmed = raw.trim();
		const indent = raw.match(/^ */)[0].length;

		if (blockIndent >= 0) {
			if (!trimmed || indent > blockIndent) {
				lines[i] = { jobId: curJob, level: 'block', inBlockScalar: true, raw, code: '' };
				continue;
			}
			blockIndent = -1;
		}

		if (!trimmed || trimmed.startsWith('#')) {
			lines[i] = { jobId: curJob, level: inJobs ? (inSteps ? 'step' : 'nested') : 'top', inBlockScalar: false, raw, code: '' };
			continue;
		}

		const code = codeOf('.github/workflows/x.yml', raw).trim();
		if (!inJobs) {
			if (/^jobs\s*:/.test(code)) {
				if (sawJobs || /^jobs\s*:\s*\S/.test(code)) trusted = false;
				sawJobs = true;
				inJobs = true;
				jobsIndent = indent;
				lines[i] = { jobId: null, level: 'top', inBlockScalar: false, raw, code };
				continue;
			}
			if (/(?:^|:\s+|-\s+)[|>][+-]?\d*\s*$/.test(code)) blockIndent = indent;
			lines[i] = { jobId: null, level: 'top', inBlockScalar: false, raw, code };
			continue;
		}

		if (indent <= jobsIndent) {
			inJobs = false;
			curJob = null;
			propIndent = -1;
			inSteps = false;
			if (/^jobs\s*:/.test(code)) trusted = false;
			if (/(?:^|:\s+|-\s+)[|>][+-]?\d*\s*$/.test(code)) blockIndent = indent;
			lines[i] = { jobId: null, level: 'top', inBlockScalar: false, raw, code };
			continue;
		}

		// Under jobs:, outside block scalars: fail closed on merge keys, explicit keys/values, anchors/aliases,
		// flow mappings/sequences, leading quotes, and unclosed quotes (Opus R2/R3 fold-in).
		const noExpr = code.replace(/\$\{\{[^}]*\}\}/g, '');
		if (/(?:^|[\s,{])<<\s*:/.test(noExpr)) trusted = false;
		if (/^[?:](?:\s|$)/.test(noExpr)) trusted = false;
		if (/(?:^|:\s+|-\s+)[&*][^\s,}\]]+/.test(noExpr)) trusted = false;
		if (noExpr.includes('{')) trusted = false;
		if (/(?:^|:\s+|-\s+)\[/.test(noExpr) && !/^[A-Za-z0-9_-]+\s*:\s*\[\s*[A-Za-z0-9_-]+(?:\s*,\s*[A-Za-z0-9_-]+)*\s*\]\s*$/.test(noExpr)) trusted = false;
		if (/^["']/.test(noExpr) || hasUnclosedYamlQuote(noExpr)) trusted = false;

		if (jobIndent === -1) jobIndent = indent;
		let level = 'nested';

		if (indent === jobIndent) {
			const jm = code.match(/^([A-Za-z0-9_-]+)\s*:(.*)$/);
			if (!jm || jm[2].trim() !== '') {
				trusted = false;
				curJob = null;
			} else {
				curJob = jm[1];
				if (jobs.has(curJob)) trusted = false;
				jobs.add(curJob);
			}
			propIndent = -1;
			inSteps = false;
			hasJobTimeout = false;
			level = 'job';
		} else if (indent < jobIndent) {
			trusted = false;
		} else {
			if (propIndent === -1) propIndent = indent;
			if (indent < propIndent) {
				trusted = false;
			} else if (indent === propIndent) {
				if (inSteps && /^-(?:\s|$)/.test(code)) {
					level = 'step';
				} else {
					inSteps = false;
					if (/^steps\s*:/.test(code)) {
						if (/^steps\s*:\s*\S/.test(code)) trusted = false;
						inSteps = true;
						level = 'job';
					} else {
						level = 'job';
						const tm = code.match(/^timeout-minutes\s*:\s*(.*)$/);
						if (tm) {
							if (hasJobTimeout) trusted = false;
							hasJobTimeout = true;
							const v = tm[1].trim();
							if (/^\d+(?:\.\d+)?$/.test(v)) maxJobTimeout = Math.max(maxJobTimeout, Number(v));
						}
					}
				}
			} else {
				level = inSteps ? 'step' : 'nested';
			}
		}

		if (/(?:^|:\s+|-\s+)[|>][+-]?\d*\s*$/.test(code)) blockIndent = indent;
		lines[i] = { jobId: curJob, level, inBlockScalar: false, raw, code };
	}

	if (!sawJobs) trusted = false;
	return { trusted, lines, jobs, maxJobTimeout };
}

// Reads gate entries with YAML job/step scopes when rel is a GitHub Actions workflow.
function gateEntriesWith(rel, text, isNew = false) {
	if (!WORKFLOW_FILE.test(rel)) return { entries: gateEntries(rel, text), workflow: null };
	const { gateLine } = lib();
	const wf = yamlJobScopes(text);
	const rawLines = lf(text).split('\n');
	const entries = [];
	for (let i = 0; i < rawLines.length; i++) {
		const raw = rawLines[i];
		const sc = wf.lines[i] || { jobId: null, level: 'top', inBlockScalar: false, code: '' };
		let g = gateLine(rel, raw);
		let untrustedTimeout = false;
		if (!sc.inBlockScalar && sc.code) {
			const tm = sc.code.match(/^(?:-\s+)?timeout-minutes\s*:\s*(.*)$/);
			if (tm && !/^\d+(?:\.\d+)?$/.test(tm[1].trim())) {
				untrustedTimeout = true;
				if (!g) g = { kind: 'cap', text: raw.trim(), key: 'timeout-minutes: #', nums: [Infinity] };
				else g = { ...g, kind: 'cap', nums: [Infinity] };
			}
		}
		if (!g) continue;
		const scope = !wf.trusted ? (isNew ? '__untrusted__' : '__untrusted_base__') : `${sc.jobId || ''}:${sc.level}`;
		entries.push({ ...g, scope, jobId: sc.jobId, level: sc.level, inBlockScalar: sc.inBlockScalar, untrustedTimeout });
	}
	return { entries, workflow: wf };
}

// The base and new gate lines paired as multisets, per (scope, key) (K399 S3F1 + #223-C2): exact matches cancel
// 1-for-1 first so an added tighter cap or removed line cannot spill an unchanged line; remainders are sorted by
// numbers and zipped in order. Base leftovers are lost, new leftovers are added.
function pairGateLines(was, now) {
	const byNums = (a, b) => {
		for (let i = 0; i < Math.max(a.nums.length, b.nums.length); i++) {
			const d = (a.nums[i] ?? -1) - (b.nums[i] ?? -1);
			if (d !== 0) return d;
		}
		return 0;
	};
	const groupOf = (x) => `${x.scope ?? ''}\0${x.scopedKey ?? x.key}`;
	const numSig = (x) => x.nums.join(',');
	const pairs = [];
	const lost = [];
	const added = [];
	for (const group of new Set([...was, ...now].map(groupOf))) {
		const xsAll = was.filter((x) => groupOf(x) === group);
		const ysAll = now.filter((y) => groupOf(y) === group);
		const bySig = new Map();
		for (const x of xsAll) {
			const k = numSig(x);
			if (!bySig.has(k)) bySig.set(k, []);
			bySig.get(k).push(x);
		}
		const ysRem = [];
		for (const y of ysAll) {
			const bucket = bySig.get(numSig(y));
			if (bucket && bucket.length > 0) pairs.push([bucket.shift(), y]);
			else ysRem.push(y);
		}
		const xsRem = [];
		for (const bucket of bySig.values()) xsRem.push(...bucket);
		xsRem.sort(byNums);
		ysRem.sort(byNums);
		const n = Math.min(xsRem.length, ysRem.length);
		for (let i = 0; i < n; i++) pairs.push([xsRem[i], ysRem[i]]);
		lost.push(...xsRem.slice(n));
		added.push(...ysRem.slice(n));
	}
	return { pairs, lost, added };
}

// Auto-allows an added job-level timeout-minutes on a brand-new workflow job iff both versions parse cleanly,
// no gate line was lost, and 0 < timeout <= min(maxBaseTimeout, 30) (Owner-Locked P2-3).
function newWorkflowTimeoutOk(rel, g, wasWf, nowWf, lost) {
	if (!WORKFLOW_FILE.test(rel) || !wasWf || !nowWf || !wasWf.trusted || !nowWf.trusted) return false;
	if (lost.length > 0 || g.kind !== 'cap' || g.key !== 'timeout-minutes: #') return false;
	if (g.level !== 'job' || g.inBlockScalar || g.untrustedTimeout) return false;
	if (!g.jobId || wasWf.jobs.has(g.jobId)) return false;
	if (g.nums.length !== 1 || !Number.isFinite(g.nums[0]) || g.nums[0] <= 0) return false;
	const ceiling = Math.min(wasWf.maxJobTimeout, 30);
	return ceiling > 0 && g.nums[0] <= ceiling;
}

// In tests/*.test.mjs, allows an added cap of an existing key iff no gate line was lost, all numbers are > 0,
// and the added cap is at most every base line of that key (<= min).
function tighterTestCap(g, wasEntries, lost) {
	const { loosened } = lib();
	if (lost.length > 0 || g.kind !== 'cap' || g.nums.length === 0) return false;
	if (!g.nums.every((n) => Number.isFinite(n) && n > 0)) return false;
	const gBaseKey = g.baseKey ?? g.key;
	const sameKeyBase = wasEntries.filter((o) => (o.baseKey ?? o.key) === gBaseKey);
	if (sameKeyBase.length === 0) return false;
	return sameKeyBase.every((o) => loosened('cap', o.nums, g.nums) < 0);
}

// The loosening in a gate file against its text before: a cap or floor line removed or added (gate files only), or on a
// matched line any number that a cap raised or a floor lowered (every number on the line counts), or any number of a line that
// holds both kinds. Null when none.
function gateChange(rel, before, after) {
	const { loosened } = lib();
	const strict = inGate(rel);
	const wasRes = gateEntriesWith(rel, before, false);
	const nowRes = gateEntriesWith(rel, after, true);
	const { pairs, lost, added } = pairGateLines(wasRes.entries, nowRes.entries);
	if (strict) {
		if (lost.length) return { text: lost[0].text, kind: lost[0].kind, why: 'removed' };
		const held = added.find((y) => !newWorkflowTimeoutOk(rel, y, wasRes.workflow, nowRes.workflow, lost));
		if (held) return { text: held.text, kind: held.kind, why: 'added' };
	} else {
		// A test file's timeout: lines (K399 U22, 05:33Z; ruling 3, 06:17Z): more new lines of a key than the base has is a rewrite,
		// held unless it is a tighter cap (<= min, #223-C2); a lost one is held unless the test it sat in is gone from the new text (ruling 8, 06:52Z). A new line whose key
		// the base lacks is a new test's own line, held only beside a lost line (a rewrite such as 6e4) or when mixed.
		const baseKeys = new Set(pairs.map(([x]) => x.key).concat(lost.map((x) => x.key)));
		const held = added.find((y) => ((baseKeys.has(y.key) || lost.length > 0 || y.kind === 'mixed') && !tighterTestCap(y, wasRes.entries, lost)) || (y.kind === 'cap' && y.nums.some((n) => n <= 0)));
		if (held) return { text: held.text, kind: held.kind, why: 'added' };
		const gone = lost.filter((x) => TIMEOUT.test(x.text));
		if (gone.length) {
			// Ruling 9: the lost lines are no more than the drop in test starts, and no new name appears (a rename).
			const countOk = gone.length <= startsOf(before).length - startsOf(after).length && !newNamesIn(before, after);
			const kept = gone.find((x) => !(countOk && timeoutLossOk(before, after, x.text)));
			if (kept) return { text: kept.text, kind: kept.kind, why: 'removed' };
		}
	}
	for (const [x, y] of pairs) {
		if ((y.untrustedTimeout && !x.untrustedTimeout) || (y.untrustedTimeout && x.untrustedTimeout && y.text !== x.text)) return { text: y.text, kind: y.kind, from: x.nums[0], to: y.nums[0], why: 'changed' };
		const i = loosened(x.kind, x.nums, y.nums);
		if (i >= 0) return { text: y.text, kind: y.kind, from: x.nums[i], to: y.nums[i], why: 'changed' };
	}
	return null;
}

const countOf = (re, text) => (text.match(re) || []).length;
const TIMEOUT = /timeout:\s*\d/;

// One pass over a test file's text, shared with closeout.mjs: code is the text with strings, comments and regex literals
// blanked in place (why-rule.cjs codeLines, so offsets match the text), and literals are the string literals read at the
// quotes that pass left standing, unescaped, so 'the owner\'s yes' reads as the name it stands for. A quote inside a
// comment or a regex is blanked, so it cannot pair with a real one (K446).
function scanJs(text) {
	const { codeLines } = require('./why-rule.cjs');
	const raw = lf(text);
	const code = codeLines(raw.split('\n')).join('\n');
	const literals = new Set();
	for (const m of code.matchAll(/'[^'\n]*'|"[^"\n]*"|`[^`]*`/g)) literals.add(raw.slice(m.index + 1, m.index + m[0].length - 1).replace(/\\(.)/g, '$1'));
	return { raw, code, literals };
}

// A test start in any of its forms: test( and it(, a .skip, .only or .todo word with any spacing, or that word quoted in
// brackets. In scanned code the quoted word is blank, so it is read from the text at the same place.
const START_FORM = /(?<![\w$.])(?<!function\s+)(test|it)(?:\s*\.\s*(skip|only|todo)|\s*\[\s*(['"`])([^'"`\n]*)\3\s*\])?\s*\(/gd;
const START_WORDS = ['skip', 'only', 'todo'];

// The test starts of a test file's text: [{ i, name }], each start counted, so a skipped test is a kept test (K399 U22,
// 07:20Z ruling 9). why-rule.cjs testStarts gives the file's own reading (bound names, loops, one start a line); the
// other forms and any further start on a line are added over the scanned code.
function startsOf(text) {
	const { testStarts } = require('./why-rule.cjs');
	const { raw, code } = scanJs(text);
	const base = testStarts(raw);
	const codeAt = code.split('\n');
	const looped = new Set();
	for (const s of base.filter((x) => x.loop)) {
		let end = s.i + 1;
		while (end < codeAt.length && !/^[^\s}\])]/.test(codeAt[end])) end++;
		for (let j = s.i; j < end; j++) looped.add(j);
	}
	const itBound = base.some((s) => /(?<![\w$.])it\(/.test(codeAt[s.i]));
	const taken = new Set();
	const starts = base.map((s) => ({ i: s.i, name: s.name }));
	let line = 0;
	let seen = 0;
	for (const m of code.matchAll(START_FORM)) {
		for (; seen < m.index; seen++) if (code[seen] === '\n') line++;
		if (looped.has(line)) continue;
		const word = m[2] ?? (m[3] === undefined ? undefined : raw.slice(...m.indices[4]));
		if (word !== undefined && !START_WORDS.includes(word)) continue;
		if (word === undefined && m[1] === 'it' && !itBound) continue;
		const after = raw.slice(m.index + m[0].length);
		const lit = /^\s*(['"`])((?:\\.|(?!\1).)*)\1/.exec(after);
		const name = lit ? lit[2].replace(/\\(.)/g, '$1') : ((/^\s*([^,)\n]+?)\s*[,)]/.exec(after) || [])[1] || '?');
		// The plain start testStarts already took on this line is not counted twice. testStarts reads one line, so a name
		// on a later line is '?' there: this read gives that start its name. A call whose name is on its own line never
		// takes another call's '?'.
		if (word === undefined) {
			const spread = /^[ \t\r]*\n/.test(code.slice(m.index + m[0].length));
			const own = base.findIndex((s, k) => !taken.has(k) && s.i === line && (s.name === name || (spread && s.name === '?')));
			if (own >= 0) {
				taken.add(own);
				starts[own].name = name;
				continue;
			}
		}
		starts.push({ i: line, name });
	}
	return starts.sort((a, b) => a.i - b.i);
}

// Each test's lines: { name, from, to }. A test ends on its own line when its call closes there, else at the first closing
// line at the margin below it (why-rule.cjs tests()), else at the line before the next start.
function spansOf(text) {
	const lines = lf(text).split('\n');
	const starts = startsOf(text);
	return starts.map((s, k) => {
		let to = k + 1 < starts.length ? starts[k + 1].i - 1 : lines.length - 1;
		if (/\}\)\s*;?\s*$/.test(lines[s.i])) to = s.i;
		else {
			const close = lines.findIndex((l, j) => j > s.i && j <= to && /^\}\)/.test(l));
			if (close >= 0) to = close;
		}
		return { name: s.name, from: s.i, to };
	});
}

// The test each timeout: line of a test file's text sits in: { text, name } per line; name is null when the line is outside
// every test's lines.
function timeoutHolders(text) {
	const lines = lf(text).split('\n');
	const spans = spansOf(text);
	const out = [];
	lines.forEach((l, i) => {
		if (!TIMEOUT.test(l)) return;
		// Where several tests start on the line, each of them holds it: all must be gone for its loss to pass.
		const here = spans.filter((s) => s.from === i);
		const inside = here.length > 1 ? here : spans.filter((s) => s.from <= i && i <= s.to).slice(-1);
		for (const s of inside.length ? inside : [{ name: null }]) out.push({ text: l.trim(), name: s.name });
	});
	return out;
}

// A test name in the new text that the base text does not have: a rename, or a new test (ruling 9).
function newNamesIn(before, after) {
	const old = new Set(startsOf(before).map((s) => s.name));
	return startsOf(after).some((s) => !old.has(s.name));
}

// A lost timeout: line (text) is allowed only when every test that held a line of that text is gone from the new text: its
// name is not among the new text's test names, not an unescaped string literal in it, and not quoted anywhere in its raw
// text (K399 U22, 06:52Z ruling 8; 08:10Z ruling 10; security review of 0698f77d; K447). No holder found: held.
function timeoutLossOk(before, after, text) {
	const named = new Set(startsOf(after).map((s) => s.name));
	const { raw, literals } = scanJs(after);
	const quoted = (name) => ["'", '"', '`'].some((q) => raw.includes(`${q}${name}${q}`));
	const holders = timeoutHolders(before).filter((h) => h.text === text);
	return holders.length > 0 && holders.every((h) => h.name !== null && !named.has(h.name) && !literals.has(h.name) && !quoted(h.name));
}

function aText(info) {
	return `CI is red on ${info.short}: ${info.open.length} failing item(s) have no diagnosis. Run node user/kit-tools/ci-fix.mjs list, then ci-fix.mjs diagnose <n> for each.`;
}

function heldText(info) {
	return `CI is red on ${info.short} and its failing items are not read yet. Wait for the run to settle, then run node user/kit-tools/ci-fix.mjs list.`;
}

// An edit's gate hold asks the owner's yes for that edit's code (guard.cjs lifts it on an accepted pop-up quoting it); a
// shell write has no such code, so its hold is the owner's alone.
// The Edit or Write hold is owner-yes.cjs's askText, as test-scope's hold in guard.cjs is: the quote form for the lead, the
// hand-back note for a subagent.
function gateText(rel, change, input) {
	const what = change.why === 'removed' ? `removes a ${change.kind} line "${change.text}"`
		: change.why === 'added' ? `adds a ${change.kind} line "${change.text}"`
			: `changes a ${change.kind} from ${change.from} to ${change.to}`;
	const { askText } = require('../kit-tools/owner-yes.cjs');
	return askText(`${rel} ${what}; fix the cost at its source first, or put a separate cap to the owner as a choice`, input);
}

// The watcher's alert for an owner-ask (K437): once for each item in each repo's red run, so the same item red twice
// in a later build or another repo alerts again. It uses the Claude folder watch.mjs reads. A failure is logged and
// changes no verdict. The toast and the phone push run in a process of their own (watch.mjs deliver), so the hook
// never waits on either.
function tellOwner(common, item, run) {
	try {
		const watch = path.join(__dirname, '..', 'kit-tools', 'watch.mjs');
		const { escalate } = require(watch);
		// Detached: on Windows a child that is not detached ends with the hook's process, before it can alert anyone.
		const deliver = (t) => spawn(process.execPath, [watch, 'deliver', t], { detached: true, stdio: 'ignore', windowsHide: true }).on('error', () => {}).unref();
		escalate({ act: `${lib().attempt2Acts(item.key)[0]} (red run ${run ?? 'unread'} of ${common})`, text: `${item.name} is red a second time (${item.key}): work on it waits for your yes` }, { alert: deliver, push: () => {} });
	} catch (e) {
		logRow(common, `owner-ask not alerted: ${e.code || e.message}`);
	}
}

// The first reason a write is refused, or null when it goes through. The order: the cifix record, (d), (b), held red, (a),
// (a) named files, S6, and (c) last, so a pop-up yes (which lifts only the "Owner's yes needed" hold of (c)) never hides another rule.
function judge(ctx, w) {
	if (w.unresolved) {
		// An unclear write whose text names a gate file or the cifix record is held in any state, in any folder.
		if (lib().GATE_TEXT.test(String(w.text || w.rel).replace(/\\/g, '/'))) return `Held for the owner: ${w.reason}, and it names a gate file or the cifix record. Fix the cost at its source first, or put a separate cap to the owner as a choice.`;
		// Any other unclear target is a write to the call's repo: refused only where that repo is red, provisional or swept.
		if (w.repo === null) return null;
		const info = infoOf(ctx, w.repo);
		if (info.red || info.provisional || info.sweep) return `Held: ${w.reason}; an unclear write target is refused in a red, provisional or swept repo`;
		return null;
	}
	if (w.unknown) {
		const info = infoOf(ctx, w.repo);
		if (info.provisional) return heldText(info);
		if (info.red && info.open.length) return aText(info);
		return info.red ? 'git apply names files the hook cannot read while CI is red: diagnose each item and edit by hand' : null;
	}
	const info = infoOf(ctx, w.repo);
	const k = w.key;
	if (CIFIX_RECORD.test(k)) return `docs/builds/${path.basename(k)} is written only by ci-fix.mjs (diagnose or fix), for every caller`;
	// The retry ledger: a free write (the changelog) still goes through; every other edit of a red repo waits when it is unreadable or capped.
	if (!FREE.some((re) => re.test(k))) {
		const capped = ledgerHold(info);
		if (capped) return capped;
	}
	// (d)
	const held = info.red && info.twice.find((it) => k === String(it.file || '').toLowerCase()
		|| info.earlier(it).some((l) => (Array.isArray(l.files) ? l.files : []).some((f) => String(f).toLowerCase() === k)));
	if (held) {
		logRow(info.repo.common, `owner-ask: ${held.name} is red a second time (${held.key}); its files are held until the owner says yes`);
		tellOwner(info.repo.common, held, info.red.run);
		return `Held for the owner: ${held.name} is red a second time (${held.key}). Stop and ask the owner: a grant id (ci-fix.mjs diagnose <n> --grant <id>) allows attempt 2.`;
	}
	// R1 (B5, B6): the lead is read-only after a sweep and while CI is red: a diagnosis that names a file, and the free writes (the
	// changelog), no longer unlock it for the lead; a builder or tester edits it. Shadow (the default) logs the row and lets it pass.
	if (ctx.lead && (info.sweep || info.red) && (FREE.some((re) => re.test(k)) || info.named.has(k))) {
		if (leadFenceEnforced(info.repo)) {
			return `the lead is read-only after a sweep or while CI is red: ${w.rel} goes to a builder or tester, a diagnosis does not unlock it for the lead`;
		}
		logRow(info.repo.common, `lead-ro-shadow: the lead's edit of ${w.rel} would be refused (leadEditFence enforce)`);
	}
	// (b)
	if (info.sweep) {
		if (info.version !== null && k === `docs/builds/${info.version}.json`.toLowerCase()) {
			return `the build record docs/builds/${info.version}.json is written by build-record.mjs after the sweep, so a hand edit is refused`;
		}
		const addsTest = w.bash
			? (TEST_FILE.test(k) && countOf(TEST_CALL, w.command) > 0) || countOf(PLANTED, w.command) > 0
			: countOf(TEST_CALL, w.after) > countOf(TEST_CALL, w.before) || countOf(PLANTED, w.after) > countOf(PLANTED, w.before);
		if (addsTest && !ticketed(info.repo.common, ctx.input, info.sweep.since)) {
			return `a test( or // planted: tag is added after the sweep, and only a ticketed tester writes one; record the deferral with node ${CLOSEOUT} defer "<text>"`;
		}
	}
	if (info.provisional) return heldText(info);
	// (a) and its named-file rule: a new file is not in the red run's files, so it is not held here
	if (info.red && info.open.length && w.exists) return aText(info);
	const free = FREE.some((re) => re.test(k));
	if (info.red && info.items.length && w.exists && !free && !info.named.has(k)) {
		return `CI is red on ${info.short}: ${w.rel} is named by no diagnosis. Edit only the files of ci-fix.mjs diagnose lines.`;
	}
	// S6
	if (info.sweep && ctx.lead && !free && !info.named.has(k)) {
		return `after the sweep the lead's source or test edits need a diagnosis that names the file: ${w.rel} is named by none. Diagnose the red run with ci-fix.mjs, or hand a ticketed finding to a tester.`;
	}
	// (c)
	// Only a path under a folder a gate file lives in, or a timeout: in a test file, loads the shared gate reader: a Node that
	// cannot require an ES module (before 22.12) then holds only those writes with the hook error, not every edit.
	const gate = MAY_BE_GATE.test(k) && inGate(k);
	const timeoutEdit = TEST_FILE.test(k) && /timeout:\s*\d/.test(`${w.before}\n${w.after}`);
	if (w.bash && gate) return `Held for the owner: a shell write to the gate file ${w.rel} cannot be read here. Fix the cost at its source first, or put a separate cap to the owner as a choice.`;
	if (!w.bash && gate && !w.exists) return `Held for the owner: ${w.rel} is a new gate file. Fix the cost at its source first, or put a separate cap to the owner as a choice.`;
	if (!w.bash && gate && w.unmatched) return `Held for the owner: the edit to ${w.rel} does not match its text, so its numbers cannot be checked. Fix the cost at its source first, or put a separate cap to the owner as a choice.`;
	if (!w.bash && (gate || timeoutEdit)) {
		const changes = gateChanges(k, w.before, w.after);
		if (changes.length) return gateTextBatch(w.rel, changes, ctx.input);
	}
	return null;
}

function check(input) {
	if (!input || typeof input !== 'object') return null;
	const tool = String(input.tool_name || '');
	const edit = EDIT_TOOLS.includes(tool);
	if (!edit && !SHELL_TOOLS.includes(tool)) return null;
	const ctx = { input, lead: !input.agent_id, deadline: Date.now() + BUDGET_MS, infos: new Map() };
	const tin = input.tool_input || {};
	let writes;
	try {
		writes = edit ? editWrites(ctx, tool, tin) : shellWrites(ctx, String(tin.command || ''));
	} catch (e) {
		if (e instanceof Unresolved) return { hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: `Held: ${e.message}` } };
		throw e;
	}
	for (const w of writes) {
		const reason = judge(ctx, w);
		if (reason) return { hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: reason } };
	}
	return null;
}

function gateChanges(rel, before, after) {
	const { loosened } = lib();
	const strict = inGate(rel);
	const wasRes = gateEntriesWith(rel, before, false);
	const nowRes = gateEntriesWith(rel, after, true);
	const rawPaired = pairGateLines(wasRes.entries, nowRes.entries);
	const { pairs, lost, added } = (!strict && TEST_FILE.test(rel))
		? pairRenamedTestLines(rawPaired.pairs, rawPaired.lost, rawPaired.added, startsOf(before), startsOf(after))
		: rawPaired;
	const out = [];
	if (strict) {
		for (const x of lost) out.push({ text: x.text, kind: x.kind, why: 'removed' });
		for (const y of added) {
			if (!newWorkflowTimeoutOk(rel, y, wasRes.workflow, nowRes.workflow, lost)) out.push({ text: y.text, kind: y.kind, why: 'added' });
		}
	} else {
		const baseKeys = new Set(pairs.map(([x]) => x.baseKey ?? x.key).concat(lost.map((x) => x.baseKey ?? x.key)));
		for (const y of added) {
			if (((baseKeys.has(y.baseKey ?? y.key) || lost.length > 0 || y.kind === 'mixed') && !tighterTestCap(y, wasRes.entries, lost)) || (y.kind === 'cap' && y.nums.some((n) => n <= 0))) {
				out.push({ text: y.text, kind: y.kind, why: 'added' });
			}
		}
		const gone = lost.filter((x) => TIMEOUT.test(x.text));
		if (gone.length) {
			const countOk = gone.length <= startsOf(before).length - startsOf(after).length && !newNamesIn(before, after);
			for (const x of gone) {
				if (!(countOk && timeoutLossOk(before, after, x.text))) out.push({ text: x.text, kind: x.kind, why: 'removed' });
			}
		}
	}
	for (const [x, y] of pairs) {
		if ((y.untrustedTimeout && !x.untrustedTimeout) || (y.untrustedTimeout && x.untrustedTimeout && y.text !== x.text)) {
			out.push({ text: y.text, kind: y.kind, from: x.nums[0], to: y.nums[0], why: 'changed' });
			continue;
		}
		const i = loosened(x.kind, x.nums, y.nums);
		if (i >= 0) out.push({ text: y.text, kind: y.kind, from: x.nums[i], to: y.nums[i], why: 'changed' });
	}
	return out;
}

function gateTextBatch(rel, changes, input) {
	if (changes.length === 1) return gateText(rel, changes[0], input);
	const parts = changes.map((change) => (
		change.why === 'removed' ? `removes a ${change.kind} line "${change.text}"`
			: change.why === 'added' ? `adds a ${change.kind} line "${change.text}"`
				: `changes a ${change.kind} from ${change.from} to ${change.to}`
	));
	const { askText } = require('../kit-tools/owner-yes.cjs');
	return askText(`${rel} [${changes.length} gate changes]: ${parts.join(' | ')}; fix the cost at its source first, or put a separate cap to the owner as a choice`, input);
}
module.exports = { check, scanJs, startsOf, newNamesIn, timeoutLossOk, pairGateLines, yamlJobScopes, gateEntriesWith, newWorkflowTimeoutOk, tighterTestCap, gateChanges, enclosingTestMeta, pairRenamedTestLines };
