#!/usr/bin/env node
// U15 (build 24): the flow lock. Five checks on the build flow, each a plain script over saved files; none calls a model. Usage: node user/kit-tools/flow-check.mjs <subcommand>:
// - start <plan.md> --role builder - plan-check names no fault, and the plan's latest plan-graph run at its full path is clean and not older than the plan
// - agents <folder> - no agent id is both tester and builder, or holds over 3 units or 2 lanes
// - reviews <unit> --dir <folder> - one review record (a second needs the lead's note), findings need a fix record
// - reviewers <ledger.jsonl> - more than 3 units waiting while at most one reviewer is active
// - rounds <unit> --dir <folder> - at most 2 FIX rounds from the checker per unit
// - checklist <log.jsonl> --plan <plan.md> [--hooks <file>] [--require-close] - each unit's last step, and the flow faults; the hook log (default <git common dir>/kit-guard-open.log when it exists) needs a lead report per hook error
// Exit 0 clean, 1 a fault named on stderr, 2 usage or unreadable input. Hand-backs are read with handoff.mjs's check.
// A lead note is text in the record an agent writes, so these checks only log in this release; a lead-only answer file comes before they enforce.
// The six subcommands above are the manual ones: when the KIT_MANUAL stamp is set, their output says so. The four below never read it.
// Build 4 (the signed per-unit gate and the fault check; the proof key is red-run.key, kept outside the repo):
// - red <commit> - runs the red commit's tests and signs a row {at, commit, short, source, tests, alg, hmac} into kit-red-runs.jsonl and kit-handback-reds.jsonl
// - close <unit> --base <sha> [--reexec] [--plan <plan.md>] - runs the kit's own test-integrity and unit-check on base..HEAD (never the repo's copy), with --reexec
//   re-runs each claimed red test on the base (green there rejects the claim), and signs {unit, base, head, testIntegrity, unitCheck, at, alg, hmac} into kit-unit-close.jsonl
// - next <unit> --order --build-base <sha> - the unit's signed close receipt is genuine, its head is on HEAD, and both kit scripts pass again from the build base
// - break <faults.json> [--repo <dir>] [--concurrency <n>] [--json] - plants each fault in a temp copy and runs its test: CAUGHT, SURVIVED or CRASHED
// - planted <commit> - the green commit passes, and each test a prior first-parent test: commit touched that carries a "// planted:" tag fails on an
//   assertion with its planted bug (unit-check's verifyPlantedForTest, in a temp tree); signs {at, commit, short, source, tests, alg, hmac} into kit-planted-runs.jsonl
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { check } from './handoff.mjs';
import { checklist, InputError } from './checklist.mjs';
import { readRedRunKey, shaIsAncestor, signProofRow, verifyMemoryOutcomeRow, verifyProofRow } from './contracts.mjs';
import { appendEpisodeBestEffort, appendEvent, appendEventBestEffort } from './event-log.mjs';
import kitTemp from './kit-temp.cjs';

const UNIT_BAD = /[\\/]|\.\./;
const MAX_UNITS = 3;
const MAX_LANES = 2;
const MAX_WAITING = 3;
const MAX_FIX = 2;

// The manual subcommands carry the KIT_MANUAL stamp when it is set; the signed ones (red, close, next, break) print through note and never read it.
const say = (msg) => { process.stdout.write(`flow-check: ${msg}${process.env.KIT_MANUAL ? ' [KIT_MANUAL]' : ''}\n`); return 0; };
const note = (msg) => { process.stdout.write(`flow-check: ${msg}\n`); return 0; };
const fault = (lines) => { for (const l of lines) process.stderr.write(`flow-check: ${l}\n`); return 1; };
const bad = (msg) => { process.stderr.write(`flow-check: ${msg}\n`); return 2; };
const usage = (msg = '') => bad(`${msg ? `${msg}; ` : ''}usage: flow-check.mjs start <plan.md> --role builder | agents <folder> | reviews <unit> --dir <folder> | reviewers <ledger.jsonl> | rounds <unit> --dir <folder> | checklist <log.jsonl> --plan <plan.md> [--hooks <file>] [--require-close] | red <commit> | close <unit> --base <sha> [--reexec] [--plan <plan.md>] | next <unit> --order --build-base <sha> | break <faults.json> [--repo <dir>] [--concurrency <n>] [--json] | planted <commit>`);
const readText = (file) => fs.readFileSync(file, 'utf8');
const lastRecordAt = (lines) => lines.map((l) => l.trim()).lastIndexOf('RECORD:');

// git in a folder, launched as pr-size.mjs launches it: from node's own folder, with the git.exe lookup switched off.
function gitIn(folder, args) {
	return spawnSync('git', ['-C', folder, '-c', 'core.fsmonitor=false', ...args], {
		encoding: 'utf8',
		timeout: 60000,
		windowsHide: true,
		cwd: path.dirname(process.execPath),
		env: { ...process.env, NoDefaultCurrentDirectoryInExePath: '1' },
	});
}

// The role line of a hand-back: the first non-blank line after its last RECORD: marker, as JSON; null when none.
function roleLine(text) {
	const lines = text.split(/\r?\n/);
	const at = lastRecordAt(lines);
	const first = at < 0 ? undefined : lines.slice(at + 1).find((l) => l.trim() !== '');
	try { return first === undefined ? null : JSON.parse(first); } catch { return null; }
}

// The note lines of a hand-back, the JSON objects with a note key after its RECORD: marker.
function notesOf(text) {
	const lines = text.split(/\r?\n/);
	const at = lastRecordAt(lines);
	return at < 0 ? [] : lines.slice(at + 1).flatMap((l) => {
		try { const o = JSON.parse(l); return o && typeof o.note === 'string' ? [o] : []; } catch { return []; }
	});
}

// start <plan.md> --role builder: plan-check's checks name no fault first; then the latest plan-graph line for this plan's
// full path (its folder's git dir; a legacy line with no planPath matches by name) has no faults and is not older than the plan file.
async function start(planArg) {
	const plan = path.resolve(planArg);
	const name = path.basename(plan);
	// plan-check's checks come first: a plan it refuses never starts, whatever its plan-graph run said.
	// Loaded here only: plan-check reads the plan graph, and the other subcommands never need it.
	const { planFaults } = await import('./plan-check.mjs');
	let faults;
	try { faults = planFaults(plan); } catch (e) { return bad(`${name}: ${e.message}`); }
	if (faults.length) return fault(faults.map((f) => `${name} has a plan-check fault: ${f}`));
	const mtime = fs.statSync(plan).mtimeMs;
	const g = gitIn(path.dirname(plan), ['rev-parse', '--git-common-dir']);
	if (g.status !== 0) return fault([`${name} is not in a git repository, so there is no plan-graph log: run plan-graph on it`]);
	const logFile = path.join(path.resolve(path.dirname(plan), g.stdout.trim()), 'kit-plan-graph.jsonl');
	let lines = [];
	try { lines = readText(logFile).split(/\r?\n/).filter((l) => l.trim()); } catch (e) { if (e.code !== 'ENOENT') throw e; }
	let last = null;
	// Windows and macOS fold case in file names, as lanes.mjs folds a path; the compare folds the same way.
	const fold = process.platform === 'win32' || process.platform === 'darwin' ? (s) => s.toLowerCase() : (s) => s;
	const full = fold(plan.replace(/\\/g, '/'));
	for (const line of lines) {
		let o;
		try { o = JSON.parse(line); } catch { return bad(`${logFile} has a line that is not JSON`); }
		// A line with a planPath is this plan only at that full path; a legacy line with none matches by basename.
		if (o && (o.planPath === undefined ? o.plan === name : typeof o.planPath === 'string' && fold(o.planPath) === full)) last = o;
	}
	if (!last) return fault([`no plan-graph log line for ${name} in ${logFile}: run node .claude/plan-graph.mjs ${planArg} first`]);
	if (last.faults !== 0) return fault([`plan-graph's latest run of ${name} (${last.at}) reported ${last.faults} fault(s): fix the plan and run plan-graph again`]);
	const at = Date.parse(last.at);
	if (Number.isNaN(at)) return fault([`${name}'s latest plan-graph line has no valid time: run plan-graph again`]);
	// Whole milliseconds: a plan saved in the same millisecond as its run is not newer than it.
	if (Math.floor(mtime) > at) return fault([`${name} changed after its plan-graph run at ${last.at}: run plan-graph again`]);
	return say(`start: ${name} has a clean plan-graph run at ${last.at}`);
}

// agents <folder>: every hand-back (a .jsonl with a RECORD: line) read with handoff's check; per agent id, not both
// tester and builder, at most 3 distinct units and at most 2 lanes.
function agents(folder) {
	const by = new Map();
	const out = [];
	let n = 0;
	for (const name of fs.readdirSync(folder).sort()) {
		if (!name.endsWith('.jsonl')) continue;
		const text = readText(path.join(folder, name));
		const lines = text.split(/\r?\n/);
		// A file with no word "record" is not a hand-back; one that names it without the exact RECORD: line is a fault.
		if (!lines.some((l) => l.trim() === 'RECORD:')) {
			if (lines.some((l) => /record/i.test(l))) out.push(`${name}: no exact RECORD: line`);
			continue;
		}
		const r = check(text);
		if (!r.ok) { out.push(`${name}: ${r.errors.join('; ')}`); continue; }
		n++;
		const role = roleLine(text);
		if (!role || typeof role.agent !== 'string' || !role.agent) { out.push(`${name}: its role line has no agent key`); continue; }
		const e = by.get(role.agent) ?? { roles: new Set(), units: new Set(), lanes: new Set() };
		by.set(role.agent, e);
		e.roles.add(role.role);
		if (role.unit) e.units.add(String(role.unit));
		if (role.lane) e.lanes.add(String(role.lane));
	}
	for (const [agent, e] of by) {
		if (e.roles.has('tester') && e.roles.has('builder')) out.push(`agent ${agent} is both tester and builder`);
		if (e.units.size > MAX_UNITS) out.push(`agent ${agent} holds ${e.units.size} units, max ${MAX_UNITS}: ${[...e.units].join(', ')}`);
		if (e.lanes.size > MAX_LANES) out.push(`agent ${agent} works ${e.lanes.size} lanes, max ${MAX_LANES}: ${[...e.lanes].join(', ')}`);
	}
	return out.length ? fault(out) : say(`agents: ${n} hand-backs, ${by.size} agent id(s), no agent over the limits`);
}

// reviews <unit> --dir <folder>: <unit>.review*.jsonl (a second or later one needs the lead's "second review:" note),
// and <unit>.fix.jsonl when there is any finding. The unit name matches exactly: U1 is not U10.
function reviews(unit, dir) {
	const files = fs.readdirSync(dir).flatMap((name) => {
		const m = /^(.+)\.review(\d*)\.jsonl$/.exec(name);
		return m && m[1] === unit ? [{ name, k: m[2] === '' ? 0 : Number(m[2]) }] : [];
	}).sort((a, b) => a.k - b.k);
	if (!files.length) return fault([`no review for ${unit} in ${dir}: the test-reviewer writes ${unit}.review.jsonl`]);
	const out = [];
	let findings = 0;
	const ids = [];
	files.forEach(({ name }, i) => {
		const text = readText(path.join(dir, name));
		const r = check(text, { role: 'test-reviewer' });
		if (!r.ok) { out.push(`${name}: ${r.errors.join('; ')}`); return; }
		findings += r.findings.length;
		ids.push(...r.findings.map((f) => f.id));
		if (i > 0 && !notesOf(text).some((o) => o.writer === 'lead' && /^second review:/.test(o.note))) {
			out.push(`${name} is a second review of ${unit} with no lead note: a line {"note":"second review: <why>","writer":"lead"}`);
		}
	});
	const fixName = `${unit}.fix.jsonl`;
	const hasFix = fs.existsSync(path.join(dir, fixName));
	if (hasFix) {
		const fx = check(readText(path.join(dir, fixName)), { role: 'tester' });
		if (!fx.ok) out.push(`${fixName}: ${fx.errors.join('; ')}`);
		// A finding passes only with a fixed line for its id; a note saying "fixed" does not mark it.
		const fixed = new Set(fx.findings.filter((f) => f.status === 'fixed').map((f) => f.id));
		const missing = ids.filter((id) => !fixed.has(id));
		if (missing.length) out.push(`${unit} review finding(s) with no fixed line in ${fixName}: ${missing.join(', ')}`);
	}
	if (findings && !hasFix) out.push(`${unit} has ${findings} review finding(s) and no fix record: ${fixName} holds the tester's fixes`);
	return out.length ? fault(out) : say(`reviews: ${unit} ok, ${files.length} review record(s), ${findings} finding(s)`);
}

// reviewers <ledger.jsonl>: lines {at, unit, event, reviewer}; review-start opens a unit with its reviewer, review-done
// closes it, review-wait queues it. After each line, more than 3 waiting with at most one active reviewer is a fault.
function reviewers(file) {
	const open = new Map();
	const waiting = new Set();
	const lines = readText(file).split(/\r?\n/).filter((l) => l.trim());
	for (let i = 0; i < lines.length; i++) {
		let e;
		try { e = JSON.parse(lines[i]); } catch { return bad(`${file} line ${i + 1} is not JSON`); }
		if (!e || typeof e !== 'object') return bad(`${file} line ${i + 1} is not an event object`);
		if (e.event === 'review-start') { open.set(e.unit, e.reviewer); waiting.delete(e.unit); }
		else if (e.event === 'review-wait') waiting.add(e.unit);
		else if (e.event === 'review-done') { open.delete(e.unit); waiting.delete(e.unit); }
		const active = new Set(open.values()).size;
		if (waiting.size > MAX_WAITING && active <= 1) {
			return fault([`at ${e.at}: ${waiting.size} units wait for review (${[...waiting].join(', ')}) with ${active} active reviewer(s); at most ${MAX_WAITING} may wait with one reviewer`]);
		}
	}
	return say(`reviewers: never more than ${MAX_WAITING} units waiting with one active reviewer`);
}

// rounds <unit> --dir <folder>: <unit>.checker*.jsonl, a FIX record holds a line VERDICT: FIX. The unit name matches exactly.
// The verdict is the FIRST VERDICT: line: the report puts its verdict first, so a later one is quoted text (L9 pins it).
function rounds(unit, dir) {
	const fix = fs.readdirSync(dir).filter((name) => {
		const m = /^(.+)\.checker\d*\.jsonl$/.exec(name);
		return m && m[1] === unit && (/^VERDICT:[ \t]*(\S+)/m.exec(readText(path.join(dir, name))) || [])[1] === 'FIX';
	}).length;
	if (fix > MAX_FIX) return fault([`${unit} has ${fix} FIX rounds from the checker, max ${MAX_FIX}: the lead decides the next step, not another round`]);
	return say(`rounds: ${unit} has ${fix} FIX round(s), max ${MAX_FIX}`);
}

// The hook log: --hooks <file> when given (it must be readable), else the plan folder's <git common dir>/kit-guard-open.log
// when that file exists; null when there is none. A folder outside a git repository has no default.
function hookLogOf(planFile, given) {
	if (given !== undefined) return readText(given);
	const dir = path.dirname(path.resolve(planFile));
	const g = gitIn(dir, ['rev-parse', '--git-common-dir']);
	if (g.status !== 0) return null;
	const file = path.join(path.resolve(dir, g.stdout.trim()), 'kit-guard-open.log');
	return fs.existsSync(file) ? readText(file) : null;
}

// The lead state record is rewritten after each read, so it is fresh after every merge. A failed write is named on stderr:
// the old record then checks as stale, and the read's own exit code stands.
const LEAD_STATE = path.join(path.dirname(fileURLToPath(import.meta.url)), 'lead-state.mjs');
function writeLeadState(planFile) {
	const r = spawnSync(process.execPath, [LEAD_STATE, 'write', planFile], { encoding: 'utf8', timeout: 60000, windowsHide: true });
	if (r.status !== 0) process.stderr.write(`flow-check: lead state record not written: ${`${r.stdout || ''}${r.stderr || ''}`.trim()}\n`);
}

// checklist <log.jsonl> --plan <plan.md> [--hooks <file>]: one line per plan unit on stdout (its last step, or not started), the flow
// faults on stderr with exit 1. A log, plan or hook log that cannot be read, or a line that is not a step, exits 2.
function checklistCmd(logFile, planFile, hooksFile, requireFlag) {
	let lines;
	let faults;
	try {
		// requireClose is on when asked for, or when the repo holds a gate lock or a close log (an active build). The checklist of this
		// release ignores it; the next one reads it to hold a unit's merged step until its close receipt is there.
		const common = commonOf(path.dirname(path.resolve(planFile)));
		const active = common !== null && (fs.existsSync(path.join(common, 'kit-gate-lock.json')) || fs.existsSync(path.join(common, 'kit-unit-close.jsonl')));
		({ lines, faults } = checklist(readText(planFile), readText(logFile), hookLogOf(planFile, hooksFile), { requireClose: Boolean(requireFlag || active) }));
	} catch (e) {
		if (e instanceof InputError) return bad(e.message);
		throw e;
	}
	for (const l of lines) process.stdout.write(`${l}\n`);
	writeLeadState(planFile);
	return faults.length ? fault(faults) : 0;
}

// ---- Build 4: the signed per-unit gate and the fault check ----

const SHA40 = /^[0-9a-f]{40}$/;
export const CLOSE_KEYS = Object.freeze(['alg', 'at', 'base', 'head', 'hmac', 'testIntegrity', 'unit', 'unitCheck']);
export const CLOSE_KEYS_WITH_MEMORY = Object.freeze([...CLOSE_KEYS, 'memoryOutcomes'].sort());

/** Validate optional S4 memoryOutcomes close-receipt entries via verifyMemoryOutcomeRow. */
export function validateCloseMemoryOutcomes(outcomes, keyOrRing) {
	if (!Array.isArray(outcomes)) {
		return { ok: false, errors: ['memoryOutcomes must be an array'] };
	}
	const errors = [];
	for (let i = 0; i < outcomes.length; i += 1) {
		const check = verifyMemoryOutcomeRow(outcomes[i], keyOrRing);
		if (!check.ok) {
			errors.push(`memoryOutcomes[${i}]: ${check.errors.join('; ')}`);
		}
	}
	return { ok: errors.length === 0, errors };
}
const HERE = path.dirname(fileURLToPath(import.meta.url));
// The child runs keep the kit runner's switches out, so a leaked NODE_TEST_CONTEXT never turns a run into a child run; KIT_MAP_OFF stops map-trace re-injection.
const cleanEnv = () => ({ ...Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^KIT_|^NODE_TEST_CONTEXT$/.test(k))), KIT_MAP_OFF: '1' });
const sleepMs = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

// The repo's top folder and its git common folder from a folder; null outside a repo.
function topOf(folder) {
	const g = gitIn(folder, ['rev-parse', '--show-toplevel']);
	return g.status === 0 ? path.resolve(g.stdout.trim()) : null;
}
function commonOf(folder) {
	const g = gitIn(folder, ['rev-parse', '--path-format=absolute', '--git-common-dir']);
	return g.status === 0 ? path.resolve(g.stdout.trim()) : null;
}
const revOf = (top, rev) => {
	const g = gitIn(top, ['rev-parse', '--verify', '--quiet', `${rev}^{commit}`]);
	return g.status === 0 ? g.stdout.trim() : null;
};

// One row to kit-guard-open.log in the git common folder: why a signed step could not be taken. A failure to write it is swallowed.
function openLog(common, cause) {
	try {
		if (common) fs.appendFileSync(path.join(common, 'kit-guard-open.log'), `${JSON.stringify({ at: new Date().toISOString(), hook: 'flow-check', cause })}\n`);
	} catch { /* the log itself failed: the refusal still stands */ }
}

// The proof key of a repo, or null (logged, so the refusal names red-run.key).
function proofKey(top, common) {
	const key = readRedRunKey([top, process.cwd()]);
	if (key === null) openLog(common, 'red-run.key cannot be read: no signed row can be written or verified');
	return key;
}

// The kit's own copy of a script under scripts/, never the repo's: kitDir from kit-install.json when it names the script, else the
// scripts folder beside kit-tools (an install), else the one above it (the kit's own source tree).
function kitScript(name) {
	const home = process.env.KIT_CLAUDE_HOME || process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), '.claude');
	const dirs = [];
	try {
		const kitDir = JSON.parse(fs.readFileSync(path.join(home, 'kit-install.json'), 'utf8')).kitDir;
		if (typeof kitDir === 'string' && kitDir) dirs.push(path.join(kitDir, 'scripts'));
	} catch { /* no install record */ }
	dirs.push(path.join(HERE, '..', 'scripts'), path.join(HERE, '..', '..', 'scripts'));
	return dirs.map((d) => path.join(d, name)).find((f) => fs.existsSync(f)) || null;
}

// A node script run in a folder: { status, text } of stdout and stderr.
function runNode(script, args, cwd) {
	const r = spawnSync(process.execPath, [script, ...args], { cwd, encoding: 'utf8', timeout: 900000, windowsHide: true, maxBuffer: 1 << 26 });
	return { status: r.status === null ? 2 : r.status, text: `${r.stdout || ''}${r.stderr || ''}`.trim() };
}

// The kit's test-integrity and unit-check on base..head: the faults (a list) when either fails, [] when both pass.
function kitChecks(top, base, head, planArgs = []) {
	const ti = kitScript('test-integrity.mjs');
	if (ti === null) return ['test-integrity.mjs was not found in the kit, so the unit cannot be checked'];
	const faults = [];
	const t = runNode(ti, [base], top);
	if (t.status !== 0) faults.push(`test-integrity failed from ${base.slice(0, 12)} (exit ${t.status}): ${t.text.split('\n').slice(0, 3).join(' | ').slice(0, 400)}`);
	const u = runNode(path.join(HERE, 'unit-check.mjs'), [`${base}..${head}`, '--repo', top, ...planArgs], top);
	if (u.status !== 0) faults.push(`unit-check failed on ${base.slice(0, 12)}..${head.slice(0, 12)} (exit ${u.status}): ${u.text.split('\n').slice(0, 3).join(' | ').slice(0, 400)}`);
	return faults;
}

// A test file run in a tree with TAP: the state of each test name, from unit-check's reader.
function tapStates(dir, file, parseTap, patterns = []) {
	const args = ['--test', '--test-reporter=tap', ...patterns.flatMap((p) => ['--test-name-pattern', p]), path.join(dir, file)];
	const r = spawnSync(process.execPath, args, { cwd: dir, encoding: 'utf8', timeout: 300000, killSignal: 'SIGKILL', maxBuffer: 1 << 26, env: cleanEnv() });
	return parseTap(r.stdout);
}
const exact = (name) => `^${name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`;

// red <commit>: the red commit's tests are run on its own tree; each test it touches that fails on an assertion is a red claim. One
// that crashes is no claim and stops the row; with no claim there is nothing to sign.
async function redCmd(commitArg) {
	const top = topOf(process.cwd());
	if (top === null) return bad('red: not inside a git repository');
	const common = commonOf(top);
	const full = revOf(top, commitArg);
	if (full === null) return bad(`red: ${commitArg} is not a commit`);
	const key = proofKey(top, common);
	if (key === null) return fault(['red: the proof key (red-run.key) cannot be read, so no row is signed']);
	const { commitOf } = await import('./count-gate.mjs');
	const { parseTap, touchedTests, withTree } = await import('./unit-check.mjs');
	const c = commitOf(top, full);
	if (c.tests.length === 0) return fault([`red: ${c.short} changes no test file`]);
	const tests = [];
	const stopped = [];
	await withTree(top, full, async (dir) => {
		for (const f of c.tests) {
			const names = [...touchedTests(top, full, f)];
			if (names.length === 0) continue;
			const states = tapStates(dir, f, parseTap);
			for (const n of names) {
				const s = states.get(n);
				if (s === 'assertion') tests.push({ name: n, redState: 'assertion-fail' });
				else if (s === 'crash' || s === 'fail') stopped.push(`${n} fails without an assertion`);
				else stopped.push(`${n} ${s === undefined ? 'did not run' : 'passes'}`);
			}
		}
	});
	if (tests.length === 0 || stopped.length) return fault([`red: ${c.short} is not a red commit: ${tests.length === 0 ? 'no touched test fails on an assertion' : stopped.join('; ')}`]);
	const row = signProofRow({ at: new Date().toISOString(), commit: full, short: c.short, source: 'flow-check red', tests }, key);
	for (const name of ['kit-red-runs.jsonl', 'kit-handback-reds.jsonl']) fs.appendFileSync(path.join(common, name), `${JSON.stringify(row)}\n`);
	return note(`red: ${c.short} signed, ${tests.length} red test(s)`);
}

// The commit a gate lock names as the start of the build (startedCommit), as a full sha; null when there is no lock, it holds no
// readable startedCommit, or that commit is not one. The lock files are only read here, never written.
function lockStartOf(top, common) {
	const files = [path.join(common, 'kit-gate-lock.json'), path.join(top, '.kit', 'gate-lock.json'), path.join(top, '.kit', 'kit-gate-lock.json')];
	for (const f of files) {
		let start;
		try { start = JSON.parse(readText(f)).startedCommit; } catch { continue; }
		if (typeof start === 'string' && /^[0-9a-f]{7,40}$/i.test(start.trim())) return revOf(top, start.trim());
	}
	return null;
}

// A temp checkout of a commit for the planted proof: a detached worktree made with core.autocrlf=false, so the tree holds the commit's own
// bytes whatever the repo's autocrlf says (unit-check's withTree writes through it, and a CRLF tree hides every planted tag behind a
// carriage return). The repo's node_modules is linked in when it has one. The worktree and its folder are removed after fn.
async function withPlantedTree(top, sha, fn) {
	kitTemp.sessionRoot();
	const dir = kitTemp.makeTemp('flow-planted-');
	const link = path.join(dir, 'node_modules');
	let linked = false;
	try {
		const added = gitIn(top, ['-c', 'core.autocrlf=false', 'worktree', 'add', '--detach', '--quiet', dir, sha]);
		if (added.status !== 0) throw new Error(`cannot check out ${sha.slice(0, 12)}: ${String(added.stderr).trim()}`);
		try {
			if (fs.existsSync(path.join(top, 'node_modules')) && !fs.existsSync(link)) {
				fs.symlinkSync(path.join(top, 'node_modules'), link, 'junction');
				linked = true;
			}
		} catch { /* best effort: the proof runs without the link */ }
		return await fn(dir);
	} finally {
		// The link goes first and alone: a recursive remove must never walk into the repo's own node_modules.
		let safe = true;
		if (linked) {
			try { fs.unlinkSync(link); } catch { try { fs.rmSync(link, { force: true }); } catch { /* checked below */ } }
			try { fs.lstatSync(link); safe = false; } catch { /* gone */ }
		}
		if (safe) {
			gitIn(top, ['worktree', 'remove', '--force', dir]);
			fs.rmSync(dir, { recursive: true, force: true });
		} else {
			process.stderr.write(`flow-check: could not unlink ${link}; ${dir} was left in place\n`);
		}
	}
}

// planted <commit>: the green commit passes, and each test that a first-parent test: commit in base..green (the green commit itself
// included) touched, and that still carries a "// planted:" tag at the green commit, fails on an assertion with every planted bug
// (verifyPlantedForTest, in a temp LF tree). A test counts as touched when the commit adds or changes a code line in it, or adds
// a planted tag to it by comment lines alone. Only test: commits are walked, so a builder's fix: or feat: commit that touches no
// test file still finds the unit's tags. One test that passes, crashes, is skipped or does not run stops the row; with no key, no
// planted test or any stop, no row is written.
async function plantedCmd(commitArg) {
	const top = topOf(process.cwd());
	if (top === null) return bad('planted: not inside a git repository');
	const common = commonOf(top);
	const full = revOf(top, commitArg);
	if (full === null) return bad(`planted: ${commitArg} is not a commit`);
	const key = proofKey(top, common);
	if (key === null) return fault(['planted: the proof key (red-run.key) cannot be read, so no row is signed']);
	const { commitOf, testsIn } = await import('./count-gate.mjs');
	const { parseTap, plantsOfTest, touchedTests, verifyPlantedForTest } = await import('./unit-check.mjs');
	const green = commitOf(top, full);
	// The commits to read: the green commit's first-parent line down to the lock's start (or the root), the green commit included.
	const touched = new Map();
	const lf = (t) => String(t).replace(/\r\n?/g, '\n');
	// Each test's head-to-end text by name, CRLF read as LF.
	const slices = (text) => {
		const src = lf(text);
		const rows = src.split('\n');
		return new Map(testsIn(src).map((t) => [t.name, rows.slice(t.head, t.end + 1).join('\n')]));
	};
	const base = lockStartOf(top, common);
	const listed = gitIn(top, ['rev-list', '--first-parent', '--reverse', base === null ? full : `${base}..${full}`]);
	if (listed.status !== 0) return bad(`planted: the commits up to ${green.short} cannot be listed`);
	for (const h of listed.stdout.split('\n').filter(Boolean)) {
		const c = commitOf(top, h);
		if (c.type !== 'test') continue;
		for (const f of c.tests) {
			const names = new Set(touchedTests(top, h, f));
			// A planted tag added by comment lines alone is no changed code line: a test whose text now holds a tag it did not hold counts too.
			const now = gitIn(top, ['show', `${h}:${f}`]);
			if (now.status === 0) {
				const was = gitIn(top, ['show', `${h}^:${f}`]);
				const before = was.status === 0 ? slices(was.stdout) : new Map();
				for (const [name, slice] of slices(now.stdout)) if (plantsOfTest(slice).length > 0 && before.get(name) !== slice) names.add(name);
			}
			if (names.size === 0) continue;
			touched.set(f, new Set([...(touched.get(f) ?? []), ...names]));
		}
	}
	const tests = [];
	const stopped = [];
	await withPlantedTree(top, full, async (dir) => {
		const targets = [];
		for (const [f, names] of touched) {
			const file = path.join(dir, f);
			if (!fs.existsSync(file)) continue;
			const raw = readText(file);
			const text = lf(raw);
			const lines = text.split('\n');
			let matched = false;
			for (const t of testsIn(text)) {
				if (!names.has(t.name)) continue;
				const plants = plantsOfTest(lines.slice(t.head, t.end + 1).join('\n')).filter((p) => !p || !p.os || p.os === process.platform);
				if (plants.length) { targets.push({ file: f, name: t.name, plants: plants.length }); matched = true; }
			}
			// Frozen verifyPlantedForTest splits on LF only; normalize the disposable temp copy so CRLF tags are never skipped.
			if (matched && text !== raw) fs.writeFileSync(file, text);
		}
		// The green commit passes first: a planted test that is already red there proves nothing.
		for (const f of new Set(targets.map((t) => t.file))) {
			const mine = targets.filter((t) => t.file === f);
			const states = tapStates(dir, f, parseTap, mine.map((t) => exact(t.name)));
			for (const t of mine) {
				const s = states.get(t.name);
				if (s !== 'pass') stopped.push(`${f}: ${t.name} ${s === undefined ? 'did not run' : s === 'skip' ? 'is skipped' : 'does not pass'} on the green commit`);
			}
		}
		if (stopped.length) return;
		for (const t of targets) {
			const faults = verifyPlantedForTest(dir, t.file, t.name);
			if (faults.length) stopped.push(...faults);
			else tests.push({ name: t.name, plants: t.plants, plantState: 'assertion-fail' });
		}
	});
	if (tests.length === 0 || stopped.length) return fault([`planted: ${green.short} has no proven planted tests: ${tests.length === 0 && stopped.length === 0 ? 'no prior test: commit touched a test with a planted tag' : stopped.join('; ')}`]);
	const row = signProofRow({ at: new Date().toISOString(), commit: full, short: green.short, source: 'flow-check planted', tests }, key);
	fs.appendFileSync(path.join(common, 'kit-planted-runs.jsonl'), `${JSON.stringify(row)}\n`);
	return note(`planted: ${green.short} signed, ${tests.length} planted test(s)`);
}

// --reexec: each red claim of the range (a touched test of a test: commit) is run on the base with the claim's test file written in.
// A claim that passes there was never red (REJECT); one that fails on an assertion is genuine. Returns the faults.
async function reexecClaims(top, base, head) {
	const { commitOf } = await import('./count-gate.mjs');
	const { parseTap, touchedTests, withTree } = await import('./unit-check.mjs');
	const faults = [];
	const hashes = gitIn(top, ['rev-list', '--reverse', `${base}..${head}`]).stdout.split('\n').filter(Boolean);
	for (const h of hashes) {
		const c = commitOf(top, h);
		if (c.type !== 'test' || c.cls !== 'test') continue;
		for (const f of c.tests) {
			const names = [...touchedTests(top, h, f)];
			if (names.length === 0) continue;
			const shown = gitIn(top, ['show', `${h}:${f}`]);
			if (shown.status !== 0) { faults.push(`REJECT ${c.short}: ${f} cannot be read at that commit`); continue; }
			await withTree(top, base, async (dir) => {
				fs.mkdirSync(path.dirname(path.join(dir, f)), { recursive: true });
				fs.writeFileSync(path.join(dir, f), shown.stdout);
				const states = tapStates(dir, f, parseTap, names.map(exact));
				for (const n of names) {
					const s = states.get(n);
					if (s === 'assertion') continue;
					faults.push(`REJECT ${c.short} ${JSON.stringify(n)}: ${s === undefined ? 'it did not run on the base' : s === 'crash' ? 'it crashes on the base, no assertion fails' : 'it passes on the base, so it was never red'}`);
				}
			});
		}
	}
	return faults;
}

// close <unit> --base <sha> [--reexec] [--plan <plan.md>]: the kit's checks pass, and one signed row of exactly 8 keys is appended.
async function closeCmd(unit, flags) {
	if (flags.base === undefined) return usage('close needs --base <sha>');
	const top = topOf(process.cwd());
	if (top === null) return bad('close: not inside a git repository');
	const common = commonOf(top);
	const base = revOf(top, flags.base);
	const head = revOf(top, 'HEAD');
	if (base === null || head === null) return bad(`close: ${flags.base} or HEAD is not a commit`);
	const key = proofKey(top, common);
	if (key === null) return fault(['close: the proof key (red-run.key) cannot be read, so no row is signed']);
	const faults = kitChecks(top, base, head, flags.plan === undefined ? [] : ['--plan', flags.plan, '--unit', unit]);
	if (flags.reexec) faults.push(...await reexecClaims(top, base, head));
	if (faults.length) return fault([`close ${unit} refused:`, ...faults]);
	const row = signProofRow({ unit, base, head, testIntegrity: 0, unitCheck: 0, at: new Date().toISOString(), alg: 'hmac-sha256' }, key);
	fs.appendFileSync(path.join(common, 'kit-unit-close.jsonl'), `${JSON.stringify(row)}\n`);
	try {
		appendEvent(common, { kind: 'unit-close', unit, base, head, testIntegrity: 0, unitCheck: 0, at: row.at });
	} catch (e) {
		process.stderr.write(`flow-check: the unit-close event was not logged: ${e.message}\n`);
	}
	const br = gitIn(top, ['symbolic-ref', '--short', 'HEAD']);
	const buildKey = (br.status === 0 ? br.stdout.trim() : 'build').replace(/[^A-Za-z0-9._-]+/g, '-').replace(/\.{2,}/g, '.').replace(/^-+/, '').slice(0, 64).replace(/-+$/, '') || 'build';
	appendEventBestEffort(common, { kind: 'build-stage', buildKey, stage: 'unit-close', src: 'unit', head, detail: `close ${unit}`.slice(0, 64) });
	// #192 C2: the same close as one episode row (caller from the shell's own session variable, epoch held to the anchor).
	appendEpisodeBestEffort(common, { kind: 'unit-close', unit, base, head, at: row.at });
	return note(`close: ${unit} closed at ${head.slice(0, 12)}`);
}

// next <unit> --order --build-base <sha>: the unit has a signed close receipt of exactly 8 keys whose head is on HEAD, and the kit's
// test-integrity and unit-check pass again from the build base (never the receipt's own base, never the repo's scripts).
async function nextCmd(unit, flags) {
	if (!flags.order || flags['build-base'] === undefined) return usage('next needs --order and --build-base <sha>');
	const top = topOf(process.cwd());
	if (top === null) return bad('next: not inside a git repository');
	const common = commonOf(top);
	const build = revOf(top, flags['build-base']);
	if (build === null) return bad(`next: ${flags['build-base']} is not a commit`);
	const key = proofKey(top, common);
	if (key === null) return fault([`next ${unit}: the proof key (red-run.key) cannot be read, so no receipt can be verified`]);
	let text = '';
	try { text = readText(path.join(common, 'kit-unit-close.jsonl')); } catch (e) { if (e.code !== 'ENOENT') throw e; }
	const rows = text.split('\n').filter((l) => l.trim()).flatMap((l) => { try { const o = JSON.parse(l); return o && typeof o === 'object' && !Array.isArray(o) ? [o] : []; } catch { return []; } });
	const genuine = rows.filter((r) => {
		if (r.unit !== unit) return false;
		const keys = Object.keys(r).sort().join();
		const hasMemory = keys === CLOSE_KEYS_WITH_MEMORY.join();
		if (keys !== CLOSE_KEYS.join() && !hasMemory) return false;
		if (!(SHA40.test(r.base) && SHA40.test(r.head) && r.testIntegrity === 0 && r.unitCheck === 0 && !Number.isNaN(Date.parse(r.at)))) return false;
		if (!verifyProofRow(r, key)) return false;
		return !hasMemory || validateCloseMemoryOutcomes(r.memoryOutcomes, key).ok;
	});
	if (genuine.length === 0) return fault([`next ${unit}: no signed close receipt for ${unit} in kit-unit-close.jsonl (it is missing, unsigned, edited, signed with another key or has other keys)`]);
	const row = genuine.filter((r) => shaIsAncestor(top, r.head) && gitIn(top, ['merge-base', '--is-ancestor', build, r.head]).status === 0).pop();
	if (row === undefined) return fault([`next ${unit}: no close receipt of ${unit} has a head that is on HEAD and above the build base ${build.slice(0, 12)}`]);
	const faults = kitChecks(top, build, row.head);
	return faults.length ? fault([`next ${unit} refused:`, ...faults]) : note(`next: ${unit} has a genuine close receipt at ${row.head.slice(0, 12)}`);
}

// A folder removed with a retry: read-only files are made writable and each wait doubles. true when it is gone.
function rmSafe(dir) {
	for (let i = 0; i < 5; i++) {
		try { fs.rmSync(dir, { recursive: true, force: true, maxRetries: 2, retryDelay: 50 }); } catch { /* retried below */ }
		if (!fs.existsSync(dir)) return true;
		try {
			for (const e of fs.readdirSync(dir, { recursive: true })) { try { fs.chmodSync(path.join(dir, e), 0o777); } catch { /* skipped */ } }
		} catch { /* the folder is already half gone */ }
		sleepMs(50 * 2 ** i);
	}
	return !fs.existsSync(dir);
}

// A copy of a repo in a temp folder, without .git and node_modules (a link to the repo's node_modules is made instead).
function copyRepo(repo, label) {
	const dest = kitTemp.makeTemp(label);
	fs.cpSync(repo, dest, { recursive: true, filter: (src) => { const rel = path.relative(repo, src).split(path.sep); return !rel.includes('.git') && !rel.includes('node_modules'); } });
	if (fs.existsSync(path.join(repo, 'node_modules'))) {
		try { fs.symlinkSync(path.join(repo, 'node_modules'), path.join(dest, 'node_modules'), 'junction'); } catch { /* a copy with no link still runs the tests that need none */ }
	}
	return dest;
}

// node --test with TAP in a folder, without blocking: { code, stdout, timedOut }.
function tapRun(dir, file, testName, ms = 120000) {
	return new Promise((resolve) => {
		const args = ['--test', '--test-reporter=tap', ...(testName ? ['--test-name-pattern', testName] : []), file];
		const child = spawn(process.execPath, args, { cwd: dir, env: cleanEnv(), windowsHide: true });
		const out = [];
		let timedOut = false;
		const timer = setTimeout(() => { timedOut = true; child.kill('SIGKILL'); }, ms);
		child.stdout.on('data', (b) => out.push(b));
		child.stderr.on('data', () => {});
		child.on('error', () => { clearTimeout(timer); resolve({ code: null, stdout: '', timedOut }); });
		child.on('close', (code) => { clearTimeout(timer); resolve({ code, stdout: Buffer.concat(out).toString('utf8'), timedOut }); });
	});
}

const MAX_CONCURRENCY = Math.min(os.cpus().length, 8);

// break <faults.json>: each fault {id, file, was, to, testFile, testName?} is planted once in a temp copy of the repo and its test run.
// CAUGHT: it fails on an assertion. SURVIVED: it passes. CRASHED: it fails any other way (a load or syntax error, a timeout).
// A clean baseline runs first; a failing one stops everything (BASELINE_FAILED, exit 2).
async function breakCmd(faultsFile, flags) {
	const json = Boolean(flags.json);
	let concurrency = Math.min(os.cpus().length, 4);
	if (flags.concurrency !== undefined) {
		if (!/^\d+$/.test(flags.concurrency) || Number(flags.concurrency) < 1 || Number(flags.concurrency) > MAX_CONCURRENCY) return bad(`break: --concurrency takes a whole number from 1 to ${MAX_CONCURRENCY}, got ${JSON.stringify(flags.concurrency)}`);
		concurrency = Number(flags.concurrency);
	}
	const repo = path.resolve(flags.repo === undefined ? process.cwd() : flags.repo);
	let list;
	try { list = JSON.parse(readText(faultsFile)); } catch (e) { return bad(`break: ${faultsFile} cannot be read as JSON (${e.code || e.message})`); }
	if (!Array.isArray(list) || list.length === 0) return bad('break: the faults file must be a non-empty array');
	const inside = (rel) => { const abs = path.resolve(repo, rel); return !path.isAbsolute(rel) && (abs === repo || abs.startsWith(repo + path.sep)); };
	for (const [i, f] of list.entries()) {
		const at = `break: fault ${i + 1}`;
		if (!f || typeof f !== 'object' || ![f.id, f.file, f.was, f.testFile].every((x) => typeof x === 'string' && x !== '') || typeof f.to !== 'string' || (f.testName !== undefined && typeof f.testName !== 'string')) return bad(`${at} needs string id, file, was, to and testFile`);
		if (!inside(f.file) || !inside(f.testFile)) return bad(`${at} names a path outside the repo`);
		let text;
		try { text = readText(path.resolve(repo, f.file)); } catch { return bad(`${at}: ${f.file} cannot be read`); }
		if (!fs.existsSync(path.resolve(repo, f.testFile))) return bad(`${at}: ${f.testFile} does not exist`);
		if (text.split(f.was).length !== 2) return bad(`${at}: ${JSON.stringify(f.was.slice(0, 60))} is not found exactly once in ${f.file}`);
	}
	const tempLeaks = [];
	const clean = (dir) => { if (!rmSafe(dir)) { tempLeaks.push(dir); process.stderr.write(`flow-check: could not remove ${dir}\n`); } };
	const out = (obj, text) => { process.stdout.write(json ? `${JSON.stringify(obj)}\n` : `${text}\n`); };
	// Baseline: the distinct test files run clean in one temp copy before anything is planted.
	const base = copyRepo(repo, 'flow-break-base-');
	let failedBase = null;
	try {
		for (const tf of [...new Set(list.map((f) => f.testFile))]) {
			const r = await tapRun(base, tf);
			if (r.code !== 0) { failedBase = `${tf} does not pass on the clean copy${r.timedOut ? ' (timed out)' : ''}`; break; }
		}
	} finally {
		clean(base);
	}
	if (failedBase !== null) {
		process.stderr.write(`flow-check: BASELINE_FAILED: ${failedBase}\n`);
		out({ ok: false, status: 'BASELINE_FAILED', concurrency, detail: failedBase, results: [], tempLeaks }, `BASELINE_FAILED: ${failedBase}`);
		return 2;
	}
	const results = new Array(list.length);
	let next = 0;
	const worker = async () => {
		while (next < list.length) {
			const i = next++;
			const f = list[i];
			const started = Date.now();
			const dir = copyRepo(repo, 'flow-break-');
			let res;
			try {
				const abs = path.resolve(dir, f.file);
				fs.writeFileSync(abs, readText(abs).replace(f.was, () => f.to));
				const r = await tapRun(dir, f.testFile, f.testName ? exact(f.testName) : undefined);
				const { parseTap } = await import('./unit-check.mjs');
				const states = parseTap(r.stdout);
				const names = [...states].filter(([, s]) => s !== 'pass' && s !== 'skip');
				if (!r.timedOut && r.code === 0) res = { status: 'SURVIVED' };
				else if (!r.timedOut && [...states.values()].includes('assertion')) res = { status: 'CAUGHT', detail: names.map(([n]) => n)[0] };
				else res = { status: 'CRASHED', detail: r.timedOut ? 'timed out' : 'the run failed without an assertion' };
			} finally {
				clean(dir);
			}
			results[i] = { id: f.id, status: res.status, file: f.file, testFile: f.testFile, durationMs: Date.now() - started, ...(res.detail ? { detail: res.detail } : {}) };
		}
	};
	await Promise.all(Array.from({ length: Math.min(concurrency, list.length) }, worker));
	const ok = results.every((r) => r.status === 'CAUGHT') && tempLeaks.length === 0;
	const text = [...results.map((r) => `${r.status} ${r.id} ${r.file} (${r.testFile}) ${r.durationMs} ms`), ...(tempLeaks.length ? [`TEMP LEAKS: ${tempLeaks.join(', ')}`] : [])].join('\n');
	out({ ok, status: ok ? 'CAUGHT' : 'FAULTS', concurrency, results, tempLeaks }, text);
	return ok ? 0 : 1;
}

async function main(argv) {
	const [cmd, ...rest] = argv;
	const flags = {};
	const pos = [];
	const VALUE_FLAGS = new Set(['--role', '--dir', '--plan', '--hooks', '--base', '--build-base', '--repo', '--concurrency']);
	const BOOL_FLAGS = new Set(['--reexec', '--order', '--json', '--require-close']);
	for (let i = 0; i < rest.length; i++) {
		if (VALUE_FLAGS.has(rest[i])) {
			if (rest[i + 1] === undefined) return usage(`${rest[i]} needs a value`);
			flags[rest[i].slice(2)] = rest[++i];
		} else if (BOOL_FLAGS.has(rest[i])) flags[rest[i].slice(2)] = true;
		else pos.push(rest[i]);
	}
	const unitOk = (u) => u !== undefined && u.trim() !== '' && !UNIT_BAD.test(u);
	switch (cmd) {
		case 'start':
			return pos.length === 1 && flags.role === 'builder' ? start(pos[0]) : usage('start needs one plan and --role builder');
		case 'agents':
			return pos.length === 1 ? agents(pos[0]) : usage('agents needs one folder');
		case 'reviews':
			if (pos.length !== 1 || flags.dir === undefined) return usage('reviews needs one unit and --dir <folder>');
			return unitOk(pos[0]) ? reviews(pos[0], flags.dir) : bad(`unit ${JSON.stringify(pos[0])} is not a plain name`);
		case 'reviewers':
			return pos.length === 1 ? reviewers(pos[0]) : usage('reviewers needs one ledger file');
		case 'rounds':
			if (pos.length !== 1 || flags.dir === undefined) return usage('rounds needs one unit and --dir <folder>');
			return unitOk(pos[0]) ? rounds(pos[0], flags.dir) : bad(`unit ${JSON.stringify(pos[0])} is not a plain name`);
		case 'checklist':
			return pos.length === 1 && flags.plan !== undefined ? checklistCmd(pos[0], flags.plan, flags.hooks, flags['require-close']) : usage('checklist needs one log and --plan <plan.md>');
		case 'red':
			return pos.length === 1 ? redCmd(pos[0]) : usage('red needs one commit');
		case 'close':
			if (pos.length !== 1) return usage('close needs one unit and --base <sha>');
			return unitOk(pos[0]) ? closeCmd(pos[0], flags) : bad(`unit ${JSON.stringify(pos[0])} is not a plain name`);
		case 'next':
			if (pos.length !== 1) return usage('next needs one unit, --order and --build-base <sha>');
			return unitOk(pos[0]) ? nextCmd(pos[0], flags) : bad(`unit ${JSON.stringify(pos[0])} is not a plain name`);
		case 'break':
			return pos.length === 1 ? breakCmd(pos[0], flags) : usage('break needs one faults file');
		case 'planted':
			return pos.length === 1 ? plantedCmd(pos[0]) : usage('planted needs one commit');
		default:
			return usage();
	}
}

// Run as a command, not when a test or another script imports this file.
function runDirectly() {
	try {
		return fs.realpathSync(process.argv[1]) === fs.realpathSync(fileURLToPath(import.meta.url));
	} catch {
		return false;
	}
}

if (runDirectly()) {
	try {
		process.exitCode = await main(process.argv.slice(2));
	} catch (e) {
		if (!e.code) throw e;
		process.stderr.write(`flow-check: cannot read ${e.path ?? ''}: ${e.code}\n`);
		process.exitCode = 2;
	}
}
