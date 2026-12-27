#!/usr/bin/env node
// A unit's history proves test-first only with the right commit shape: a red test-only commit before each feat or fix.
// Usage: node unit-check.mjs <base>..<head> [--repo <dir>] [--timeout <ms>] [--plan <plan.md> --unit <id>] [--workers <1..min(cpus,8)>]
// [--mode hybrid-sharded|kit-only] (0 pass, 1 fault, 2 bad use)
// hybrid-sharded (the default): a red commit is checked on the tests it touches, and the last green commit is checked on every test
// file of its tree, split across a bounded pool of workers, so a test the unit never touched that the code broke is a fault too.
// kit-only: the touched tests only, allowed only when <git common>/kit-precheck-pass.jsonl holds a signed pass receipt for the live HEAD.
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawn, spawnSync } from 'node:child_process';
import kitTemp from './kit-temp.cjs';
import { BLANK, commitOf, countGate, gitOut, gitRun, gitShow, isTestFile, testsIn } from './count-gate.mjs';
import { readRedRunKey, verifyProofRow } from './contracts.mjs';
import { appendEpisodeBestEffort, appendEventBestEffort } from './event-log.mjs';
import { formatSpringboard } from './springboard-core.mjs';
import { runDirectly as runDirectlyOf } from './tool-helpers.cjs';

const UNCHECKED = new Set(['chore', 'docs', 'build', 'ci']);
const MIXED = 'mixed: the commit touches source and test files; split it';
const NO_RED = 'no red commit before it';
const NO_RED_TEST = 'test changed without a red test; use retest:';
const USAGE = 'usage: node unit-check.mjs <base>..<head> [--repo <dir>] [--timeout <ms>] [--plan <plan.md> --unit <id>] [--workers <n>] [--mode hybrid-sharded|kit-only|ci-unit-check] [--ci-parity] [--test-check-base <rev>] (node:test projects only)\n';
const MODES = new Set(['hybrid-sharded', 'kit-only', 'ci-unit-check']);
const MAX_WORKERS = Math.min(os.cpus().length, 8);
// A node:test file of a tree: the files the full run takes, not the helpers that sit in a tests folder.
const RUNNABLE = /\.(test|spec)\.(mjs|cjs|js)$/;
const SKIPPED_DIRS = /(^|\/)(node_modules|vendor)\//;
// A TAP result line at any indent; a SKIP or TODO directive is read.
const TAP = /^\s*(not ok|ok) \d+ - (.*?)(?: # (SKIP|TODO)\b.*)?$/;
const HUNK = /^@@ -\d+(?:,\d+)? \+(\d+)(?:,(\d+))? @@/;

// The kit runner's switches stay out of the child runs; KIT_MAP_OFF stops map-trace from re-injecting map vars.
export const childEnv = () => ({ ...Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^KIT_|^NODE_TEST_CONTEXT$|^BASE_SHA$/.test(k))), KIT_MAP_OFF: '1' });

// The new-file line numbers a commit adds to one file.
function addedLines(repo, hash, file) {
	const out = new Set();
	for (const l of gitOut(repo, ['show', '--format=', '--unified=0', hash, '--', file]).split('\n')) {
		const h = HUNK.exec(l);
		if (h) for (let i = 0; i < (h[2] === undefined ? 1 : Number(h[2])); i++) out.add(Number(h[1]) + i);
	}
	return out;
}

// The tests a commit adds or changes in one file: those holding an added code line.
export function touchedTests(repo, hash, file) {
	const names = new Set();
	const text = gitShow(repo, hash, file);
	if (text === null) return names;
	const added = addedLines(repo, hash, file);
	const lines = text.split('\n');
	for (const t of testsIn(text)) {
		for (let n = t.head; n <= t.end; n++) {
			if (added.has(n + 1) && !BLANK.test(lines[n])) {
				names.add(t.name);
				break;
			}
		}
	}
	return names;
}

// The test names a file held before the commit and no longer does.
function removedNames(repo, c) {
	if (!c.parent) return [];
	return c.tests.flatMap((f) => {
		const was = gitShow(repo, c.parent, f);
		if (was === null) return [];
		const now = new Set(testsIn(gitShow(repo, c.hash, f) || '').map((t) => t.name));
		return testsIn(was).map((t) => t.name).filter((n) => !now.has(n));
	});
}

// Each test's state in a run's TAP: pass, skip (SKIP or TODO) or a failure. A failure whose YAML block holds
// code ERR_ASSERTION (or name AssertionError) is an 'assertion'; one named TypeError, ReferenceError, RangeError or
// SyntaxError is a 'crash' (the code broke before any assertion ran); one with no such key stays 'fail'.
const CRASH_NAME = /^(?:TypeError|ReferenceError|RangeError|SyntaxError)$/;
const failed = (state) => state === 'fail' || state === 'assertion' || state === 'crash';
export function parseTap(out) {
	const states = new Map();
	let open = null; // the failing test whose YAML block is being read
	let indent = null; // the indent of that block's "---" line: its keys sit at the same indent
	for (const line of String(out || '').split(/\r?\n/)) {
		const m = TAP.exec(line);
		if (m) {
			const name = m[2].replace(/\\([\\#])/g, '$1');
			states.set(name, m[1] !== 'ok' ? 'fail' : m[3] ? 'skip' : 'pass');
			open = m[1] !== 'ok' ? name : null;
			indent = null;
		} else if (open !== null && /^\s*---\s*$/.test(line)) {
			indent = line.slice(0, line.indexOf('-'));
		} else if (open !== null && /^\s*\.\.\.\s*$/.test(line)) {
			open = null;
			indent = null;
		} else if (open !== null && indent !== null && line.startsWith(indent) && line[indent.length] !== ' ') {
			const kv = /^(code|name):\s*'?([^'\s]*)'?\s*$/.exec(line.slice(indent.length));
			if (!kv) continue;
			if (kv[2] === 'ERR_ASSERTION' || kv[2] === 'AssertionError') states.set(open, 'assertion');
			else if (kv[1] === 'name' && CRASH_NAME.test(kv[2]) && states.get(open) === 'fail') states.set(open, 'crash');
		}
	}
	return states;
}

/**
 * A retest expectation as a sorted list of its parts: split at the commas outside every pair of parentheses and trimmed,
 * so the same parts in another order give the same list and a nested comma never splits a part.
 *
 * Args:
 *     text: the expectation, parts separated by commas
 *
 * Returns:
 *     The parts, sorted in string order.
 */
export function sortRetestExpectation(text) {
	const parts = [];
	let depth = 0;
	let from = 0;
	const s = String(text);
	for (let i = 0; i < s.length; i++) {
		if (s[i] === '(') depth++;
		else if (s[i] === ')') depth = Math.max(0, depth - 1);
		else if (s[i] === ',' && depth === 0) {
			parts.push(s.slice(from, i));
			from = i + 1;
		}
	}
	parts.push(s.slice(from));
	return parts.map((p) => p.trim()).filter(Boolean).sort();
}

/**
 * Whether a test is in the 1-in-10 sample a push reruns. The answer depends on the seed and the name alone (no clock, no
 * randomness), so asking twice gives the same answer.
 *
 * Args:
 *     seed: the sample's seed, such as a commit sha
 *     name: the test's name
 *
 * Returns:
 *     True for about one name in ten.
 */
export function shouldSampleRerun(seed, name) {
	return crypto.createHash('sha256').update(`${seed}:${name}`).digest().readUInt32BE(0) % 10 === 0;
}

// Whether a test name is one a loop's name makes: its literal head and tail, and its middle literals in order, with any
// text in each slot. Plain string search, not a regex, so the time is linear in the name's length.
function fitsSlots(name, n) {
	const parts = name.split(/(?:\$\{[^}]*\})+/);
	const head = parts[0];
	const tail = parts[parts.length - 1];
	if (n.length < head.length + tail.length || !n.startsWith(head) || !n.endsWith(tail)) return false;
	const end = n.length - tail.length;
	let at = head.length;
	for (const mid of parts.slice(1, -1)) {
		const i = n.indexOf(mid, at);
		if (i < 0 || i + mid.length > end) return false;
		at = i + mid.length;
	}
	return true;
}

// A loop's name (with a ${...}) stands for the names it makes.
function stateOf(states = new Map(), name) {
	if (!name.includes('${')) return states.get(name) || 'fail';
	const made = [...states].filter(([n]) => fitsSlots(name, n)).map(([, s]) => s);
	if (made.length === 0) return 'fail';
	return made.some(failed) ? 'fail' : made.includes('skip') ? 'skip' : 'pass';
}

// The touched names that meet keep in their file's run.
const pick = (touched, run, keep) => [...new Set([...touched].flatMap(([f, names]) => [...names].filter((n) => keep(stateOf(run.states.get(f), n)))))];

/**
 * Runs fn(dir) on a commit's tree, written to a temp folder through a temp index, and removes the folder after.
 *
 * Args:
 *     repo: the repo folder
 *     rev: the commit
 *     fn: gets the tree's folder; may be async
 *
 * Returns:
 *     What fn returns (a promise)
 */
export async function withTree(repo, rev, fn) {
	const dir = kitTemp.makeTemp('unit-check-');
	try {
		const env = { ...process.env, GIT_INDEX_FILE: path.join(dir, 'index') };
		const dest = path.join(dir, 'tree');
		fs.mkdirSync(dest);
		if (gitRun(repo, ['read-tree', rev], { env }).status !== 0) throw new Error(`cannot read the tree of ${rev}`);
		const out = gitRun(repo, ['checkout-index', '-a', `--prefix=${dest.split(path.sep).join('/')}/`], { env });
		if (out.status !== 0) throw new Error(`cannot write the tree of ${rev}: ${String(out.stderr).trim()}`);
		return await fn(dest);
	} finally {
		kitTemp.removeTemp(dir);
	}
}

// #221-P10 W1: a run reads only the tests a commit touched, so a file whose touched names are all literal runs just
// those, through the kit harness's KIT_ONLY list. A loop's name (a ${...} slot) stands for names made at run time and
// an empty set names nothing, so either runs its whole file (NG #499). Returns the sorted names, or null for a whole run.
const literalNames = (names) => (names.size > 0 && [...names].every((n) => n !== '' && !n.includes('${')) ? [...names].sort() : null);
// The { file: names } lists of a touched map, for the files that can run narrowed.
const onlyOf = (touched) => Object.fromEntries([...touched].map(([f, names]) => [f, literalNames(names)]).filter(([, names]) => names));

// One node --test run of a file in a folder, without blocking: { stdout, timedOut }. Given names, the run is narrowed to
// them by a KIT_ONLY list written beside the tree (outside the commit's files) and removed when the run ends.
function runOne(dir, file, ms, names = []) {
	return new Promise((resolve) => {
		const env = childEnv();
		let list = null;
		if (names.length) {
			list = path.join(path.dirname(dir), `.uc-only-${process.pid}-${crypto.randomBytes(6).toString('hex')}.json`);
			fs.writeFileSync(list, JSON.stringify(names.map((n) => `${file}::${n}`)));
			env.KIT_ONLY = list;
			env.KIT_REPO = dir;
		}
		const drop = () => {
			if (list === null) return;
			try { fs.unlinkSync(list); } catch { /* withTree removes the folder in any case */ }
			list = null;
		};
		const child = spawn(process.execPath, ['--test', '--test-reporter=tap', path.join(dir, file)], { cwd: dir, env, windowsHide: true });
		const out = [];
		let size = 0;
		let timedOut = false;
		const timer = setTimeout(() => { timedOut = true; child.kill('SIGKILL'); }, ms);
		child.stdout.on('data', (b) => { if (size < (1 << 26)) { out.push(b); size += b.length; } });
		child.stderr.on('data', () => {});
		child.on('error', () => { clearTimeout(timer); drop(); resolve({ stdout: '', timedOut }); });
		child.on('close', () => { clearTimeout(timer); drop(); resolve({ stdout: Buffer.concat(out).toString('utf8'), timedOut }); });
	});
}

// Runs each file in the tree on a pool of at most `workers` runs at once; one past the time limit is listed as timed out.
// A file onlyMap names runs narrowed to its names first.
async function runFiles(dir, files, ms, workers = 1, onlyMap = {}) {
	const byFile = new Map();
	const timedOut = [];
	let next = 0;
	const worker = async () => {
		while (next < files.length) {
			const f = files[next++];
			const only = onlyMap[f] || [];
			let r = await runOne(dir, f, ms, only);
			let states = parseTap(r.stdout);
			// A narrowed run that lacks a name it asked for (a list the harness keyed another way, a file that does not read
			// KIT_ONLY and failed to load) proves nothing about that name: the whole file runs again, fail-closed.
			if (!r.timedOut && only.some((n) => !states.has(n))) {
				r = await runOne(dir, f, ms);
				states = parseTap(r.stdout);
			}
			if (r.timedOut) timedOut.push(f);
			byFile.set(f, states);
		}
	};
	await Promise.all(Array.from({ length: Math.max(1, Math.min(workers, files.length)) }, worker));
	return { states: byFile, timedOut };
}

// TAP names a file that could not load by its path; that is the file's own result, not a test of it.
const isFileEntry = (name, file) => name.replace(/\\/g, '/').endsWith(file);

// The runnable test files of a commit's tree, in order.
const treeTestFiles = (repo, rev) => gitOut(repo, ['ls-tree', '-r', '--name-only', rev]).split('\n').filter((f) => f && RUNNABLE.test(f) && isTestFile(f) && !SKIPPED_DIRS.test(f)).sort();

// Runs the rules over the commits, oldest first: fault lines (stderr), retest lines for the merge yes (stdout). In hybrid-sharded mode
// the last feat: or fix: commit's tree is then run whole, so a test the unit never touched that the code broke is a fault.
async function check(repo, hashes, ms, { workers = Math.min(MAX_WORKERS, 4), mode = 'hybrid-sharded' } = {}) {
	const commits = hashes.map((h) => commitOf(repo, h));
	const rangeTests = [...new Set(commits.flatMap((c) => c.tests))].sort();
	const faults = [];
	const notes = [];
	const reported = new Set();
	const memo = new Map();
	const fault = (c, why) => faults.push(`${c.short} ${c.subject}: ${why}`);
	// Files run in one commit's tree, memoized; one past the limit is a fault on that commit. The key holds the narrowed
	// lists too, so a narrowed run is never reused where every test of a file is read.
	const runOn = async (c, rev, files, only = {}) => {
		const key = `${rev}|${files.join(',')}|${JSON.stringify(only)}`;
		if (!memo.has(key)) memo.set(key, rev === undefined || files.length === 0 ? { states: new Map(), timedOut: [] } : withTree(repo, rev, (dir) => runFiles(dir, files, ms, workers, only)));
		const run = await memo.get(key);
		for (const f of run.timedOut) {
			const k = `${c.short}|${f}`;
			if (!reported.has(k)) {
				reported.add(k);
				fault(c, `timed out: ${f} ran past ${ms} ms`);
			}
		}
		return run;
	};
	let window = []; // test commits since the last source commit: the red candidates
	// The last feat: or fix: commit is the green point whose whole tree is run (hybrid-sharded only).
	const lastGreen = mode === 'hybrid-sharded' ? commits.map((c, i) => (c.cls !== 'mixed' && c.cls !== 'test' && (c.type === 'feat' || c.type === 'fix') ? i : -1)).reduce((a, b) => Math.max(a, b), -1) : -1;
	for (const [at, c] of commits.entries()) {
		if (c.type === 'retest') notes.push(`retest, listed for the merge yes: ${c.short} ${c.subject}`);
		if (c.cls === 'mixed') {
			fault(c, MIXED);
			window = [];
		} else if (c.cls === 'test') {
			if (c.type === 'refactor') fault(c, 'refactor changed a test file');
			else if (UNCHECKED.has(c.type)) fault(c, `a ${c.type}: commit changes a test file; use retest: for a test change`);
			else if (c.type !== 'retest') {
				const removed = removedNames(repo, c);
				if (removed.length) fault(c, `deletes ${removed.map((n) => JSON.stringify(n)).join(', ')}; use retest:`);
				const touched = new Map(c.tests.map((f) => [f, touchedTests(repo, c.hash, f)]));
				const onlyRed = onlyOf(touched);
				const run = await runOn(c, c.hash, [...touched.keys()], onlyRed);
				if (pick(touched, run, (s) => s !== 'pass').length === 0) fault(c, NO_RED_TEST);
				window.push(c);
			}
		} else {
			if ((c.type === 'feat' || c.type === 'fix') && window.length === 0) fault(c, NO_RED);
			else if (c.type === 'feat' || c.type === 'fix') {
				// Each window test is red on its tree; each touched test is green here.
				const all = new Map();
				for (const r of window) {
					const touched = new Map(r.tests.map((f) => [f, touchedTests(repo, r.hash, f)]));
					const onlyWin = onlyOf(touched);
					const early = pick(touched, await runOn(r, r.hash, [...touched.keys()], onlyWin), (s) => s === 'pass');
					if (early.length) fault(r, `passed before the code: ${early.join(', ')}`);
					for (const [f, names] of touched) all.set(f, new Set([...(all.get(f) || []), ...names]));
				}
				// A test the feat no longer holds (removed later in the window) is not read.
				for (const [f, names] of all) {
					const now = new Set(testsIn(gitShow(repo, c.hash, f) || '').map((t) => t.name));
					all.set(f, new Set([...names].filter((n) => now.has(n))));
				}
				const whole = at === lastGreen ? treeTestFiles(repo, c.hash) : [];
				const files = [...new Set([...all.keys(), ...whole])].sort();
				// A file of the whole-tree run has every test read, so it is never narrowed.
				const onlyGreen = Object.fromEntries(Object.entries(onlyOf(all)).filter(([f]) => !whole.includes(f)));
				const run = await runOn(c, c.hash, files, onlyGreen);
				const late = pick(all, run, failed);
				const skipped = pick(all, run, (s) => s === 'skip');
				if (late.length) fault(c, `still fails after the code: ${late.join(', ')}`);
				if (skipped.length) fault(c, `skipped after the code: ${skipped.join(', ')}`);
				// Every other test of the tree that the unit never touched and now fails. Every file is read before any is named, and a
				// test that already failed on the range's base is an old failure, not this unit's regression.
				const suspects = new Map();
				for (const f of whole) {
					const mine = all.get(f) || new Set();
					const states = [...(run.states.get(f) || [])];
					const broken = states.filter(([n, s]) => failed(s) && !mine.has(n) && !isFileEntry(n, f)).map(([n]) => n);
					// An untouched file that fails as a whole (a load error, a missing export) has no failing test of its own, only the
					// file's entry: that entry is the suspect, and it counts when the file ran on the base.
					const wholeFail = all.has(f) ? [] : states.filter(([n, s]) => failed(s) && isFileEntry(n, f)).map(([n]) => n);
					if (broken.length) suspects.set(f, { names: broken, fileLevel: false });
					else if (wholeFail.length) suspects.set(f, { names: wholeFail, fileLevel: true });
				}
				if (suspects.size && commits[0].parent) {
					const old = await runOn(c, commits[0].parent, [...suspects.keys()]);
					for (const [f, s] of suspects) {
						const was = [...(old.states.get(f) || [])];
						const regressed = s.fileLevel
							? (!was.some(([n, st]) => failed(st) && isFileEntry(n, f)) && was.some(([, st]) => st === 'pass') ? s.names : [])
							: s.names.filter((n) => (old.states.get(f) || new Map()).get(n) === 'pass');
						if (regressed.length) fault(c, `still fails after the code, in a test it did not touch: ${f}: ${regressed.join(', ')}`);
					}
				}
			} else if (c.type === 'refactor') {
				const passing = (run, f) => new Set([...(run.states.get(f) || [])].filter(([, s]) => s === 'pass').map(([n]) => n));
				const same = (a, b) => a.size === b.size && [...a].every((x) => b.has(x));
				const before = await runOn(c, c.parent, rangeTests);
				const after = await runOn(c, c.hash, rangeTests);
				if (!rangeTests.every((f) => same(passing(before, f), passing(after, f)))) fault(c, 'refactor changed which tests pass');
			}
			window = [];
		}
	}
	return { faults, notes };
}

// The arguments, or { error } naming the bad one, or null for a usage fault.
function parseArgs(argv) {
	const out = { repo: process.cwd(), timeout: 120000, mode: 'hybrid-sharded', workers: Math.min(MAX_WORKERS, 4) };
	for (let i = 0; i < argv.length; i++) {
		const a = argv[i];
		if (a === '--no-test-check') return { error: '--no-test-check is refused: the unit test check cannot be turned off' };
		if (['--repo', '--timeout', '--plan', '--unit', '--workers', '--mode', '--test-check-base'].includes(a)) {
			const v = argv[++i];
			if (a === '--test-check-base') {
				if (v === undefined || v === '' || v.startsWith('-')) return { error: '--test-check-base takes a commit or ref' };
				out.testCheckBase = v;
			} else if (a === '--workers') {
				if (v === undefined || !/^\d+$/.test(v) || Number(v) < 1 || Number(v) > MAX_WORKERS) return { error: `--workers takes a whole number from 1 to ${MAX_WORKERS} (min of the cpus and 8), got ${JSON.stringify(v)}` };
				out.workers = Number(v);
			} else if (a === '--mode') {
				if (!MODES.has(v)) return { error: `--mode is hybrid-sharded, kit-only or ci-unit-check, got ${JSON.stringify(v)}` };
				out.mode = v;
			} else {
				if (v === undefined || (a === '--timeout' && !(/^\d+$/.test(v) && Number(v) > 0))) return null;
				out[a.slice(2)] = a === '--timeout' ? Number(v) : v;
			}
		} else if (a === '--ci-parity') out.ciParity = true;
		else if (out.range === undefined) out.range = a;
		else return null;
	}
	if (out.range === undefined || !out.range.includes('..') || (out.plan === undefined) !== (out.unit === undefined)) return null;
	out.repo = path.resolve(out.repo);
	return out;
}

// The kit-only gate: <git common>/kit-precheck-pass.jsonl holds a row of exactly {unit, head, at, alg, hmac}, signed under the proof
// key, whose head is the live HEAD. Returns null when one is there, else the reason it is not.
function precheckRefusal(repo, unit) {
	const common = gitRun(repo, ['rev-parse', '--path-format=absolute', '--git-common-dir']);
	const head = gitRun(repo, ['rev-parse', 'HEAD']);
	if (common.status !== 0 || head.status !== 0) return 'cannot read the git common folder or HEAD';
	const file = path.join(common.stdout.trim(), 'kit-precheck-pass.jsonl');
	let text;
	try { text = fs.readFileSync(file, 'utf8'); } catch { return 'there is no kit-precheck-pass.jsonl: the pre-checker pass has not run at this HEAD'; }
	const top = gitRun(repo, ['rev-parse', '--show-toplevel']).stdout.trim();
	const key = readRedRunKey([top || repo, repo]);
	if (key === null) return 'the proof key (red-run.key) cannot be read, so no receipt can be verified';
	const live = head.stdout.trim();
	const KEYS = ['alg', 'at', 'head', 'hmac', 'unit'];
	for (const line of text.split('\n')) {
		if (!line.trim()) continue;
		let row;
		try { row = JSON.parse(line); } catch { continue; }
		if (!row || typeof row !== 'object' || Array.isArray(row)) continue;
		if (Object.keys(row).sort().join() !== KEYS.join()) continue;
		if (typeof row.unit !== 'string' || row.unit === '' || /[\\/]|\.\./.test(row.unit) || (unit !== undefined && row.unit !== unit)) continue;
		if (row.head !== live || Number.isNaN(Date.parse(row.at)) || !verifyProofRow(row, key)) continue;
		return null;
	}
	return 'kit-precheck-pass.jsonl holds no signed pass receipt for the live HEAD';
}

const isKitTree = (root) => fs.existsSync(path.join(root, 'kit.config.json')) && fs.existsSync(path.join(root, 'scripts', 'kit.mjs')) && fs.existsSync(path.join(root, 'rules'));

// The closeout's --ci-parity: CI's tracked-tree checks, by verify.mjs (kit source or beside this tool), from the range's
// base. Fails closed on a kit tree if verify.mjs is absent; a non-kit tree has no tracked-tree check to run.
export function parityFaults(repo, base, verifyOverride) {
	const candidates = verifyOverride !== undefined
		? (verifyOverride ? [verifyOverride] : [])
		: [
			fileURLToPath(new URL('../../scripts/verify.mjs', import.meta.url)),
			fileURLToPath(new URL('./verify.mjs', import.meta.url)),
		];
	const verify = candidates.find((p) => fs.existsSync(p));
	if (!verify) {
		if (isKitTree(repo)) return ['ci-parity: verify.mjs is missing beside unit-check.mjs on a kit tree; reinstall the kit'];
		process.stdout.write('ci-parity: not run: no verify.mjs beside this tool (the kit source holds it)\n');
		return [];
	}
	const r = spawnSync(process.execPath, [verify, '--ci-parity', ...(base ? [base] : [])], { cwd: repo, env: childEnv(), encoding: 'utf8', timeout: 900000, maxBuffer: 64 * 1024 * 1024, windowsHide: true });
	if (r.status === 0) return [];
	return [`ci-parity: CI's tracked-tree checks did not pass (exit ${r.status ?? r.signal})`, `${r.stdout || ''}${r.stderr || ''}`.trim().slice(-4000)];
}

// #225-C1: the unit's test files are graded by the kit's test-check (A1..A6) at unit exit, from a TRUSTED copy only (R5-F7):
// a unit that edits test-check.mjs or its helpers must never grade itself with them. The tool is never switched off by a
// flag or an env var; its one rollback is kit.config.json unitTestCheck:false read at the default main's merge-base (not
// from HEAD, not from --test-check-base), or git revert (rollbackLatchPath: null).
const TEST_CHECK_TIMEOUT_MS = 180000;
const TEST_CHECK_FILE = /^tests\/.*\.test\.mjs$/;
const DEFAULT_MAIN_REFS = ['origin/main', 'main', 'origin/master', 'master'];
// The tool and its 5 helpers: a change to any of them, in a repo the trusted copy sits inside, voids the check.
const TEST_CHECK_DEPS = ['scripts/test-check.mjs', 'scripts/mutation-check.mjs', 'scripts/test-run.mjs', 'user/kit-hooks/why-rule.cjs', 'project/.claude/kit-temp.cjs', 'user/kit-tools/unit-check.mjs'];

// The merge-base of HEAD and the first default branch that exists, or null.
export function defaultMainBase(repo) {
	for (const ref of DEFAULT_MAIN_REFS) {
		const tip = gitRun(repo, ['rev-parse', '--verify', '--quiet', `${ref}^{commit}`]);
		if (tip.status !== 0) continue;
		const mb = gitRun(repo, ['merge-base', 'HEAD', tip.stdout.trim()]);
		if (mb.status === 0 && /^[0-9a-f]{40,64}$/.test(mb.stdout.trim())) return mb.stdout.trim();
	}
	return null;
}

// The unit's test files of a range that test-check.mjs reads (tests/**/*.test.mjs), sorted.
export function rangeTestFiles(repo, hashes) {
	return [...new Set(hashes.flatMap((h) => commitOf(repo, h).tests))].filter((f) => TEST_CHECK_FILE.test(f)).sort();
}

// The base the unit's tests are graded against: --test-check-base when given (a strict ancestor of HEAD, never HEAD),
// else the default main's merge-base. Returns { base } or { error } (exit 2).
export function resolveTestCheckBase(repo, explicit) {
	if (explicit === undefined) return { base: defaultMainBase(repo) };
	const rev = gitRun(repo, ['rev-parse', '--verify', '--quiet', `${explicit}^{commit}`]);
	const head = gitRun(repo, ['rev-parse', 'HEAD']);
	if (rev.status !== 0 || head.status !== 0) return { error: `--test-check-base ${JSON.stringify(explicit)} is not a commit` };
	const sha = rev.stdout.trim();
	if (sha === head.stdout.trim()) return { error: '--test-check-base is HEAD: that grades no change' };
	if (gitRun(repo, ['merge-base', '--is-ancestor', sha, 'HEAD']).status !== 0) return { error: `--test-check-base ${JSON.stringify(explicit)} is not an ancestor of HEAD` };
	return { base: sha };
}

// True when kit.config.json at the default main's merge-base says unitTestCheck: false (the one rollback).
function rolledBackAtMain(repo) {
	const mb = defaultMainBase(repo);
	if (mb === null) return false;
	const shown = gitRun(repo, ['show', `${mb}:kit.config.json`]);
	if (shown.status !== 0) return false;
	try { return JSON.parse(shown.stdout).unitTestCheck === false; } catch { return false; }
}

const realOf = (p) => { try { return fs.realpathSync.native(p); } catch { return path.resolve(p); } };

/**
 * Faults from running the trusted test-check.mjs on a unit's own test files (#225-C1, R5-F7).
 *
 * Args:
 *     repo: the unit's repo
 *     opts.files: the unit's test files (repo-relative); none means nothing to grade
 *     opts.explicitBase: a --test-check-base the caller already validated, else the default main's merge-base
 *     opts.candidates: trusted copies of test-check.mjs in order (default: beside this tool, never repo/scripts)
 *     opts.timeoutMs: kill time of the run; --budget is floor(timeoutMs * 0.8 / 1000) so K24 degrades before a kill
 *
 * Returns:
 *     A list of fault lines, empty when the check passed, was rolled back at main or had nothing to grade
 */
export function unitTestCheckFaults(repo, { files = [], explicitBase, candidates, timeoutMs = TEST_CHECK_TIMEOUT_MS } = {}) {
	if (files.length === 0) return [];
	if (rolledBackAtMain(repo)) {
		process.stdout.write('unit test check: rolled back by kit.config.json unitTestCheck: false at the default main\'s merge-base\n');
		return [];
	}
	const list = candidates ?? [
		fileURLToPath(new URL('../../scripts/test-check.mjs', import.meta.url)),
		fileURLToPath(new URL('./runtime/scripts/test-check.mjs', import.meta.url)),
		fileURLToPath(new URL('./test-check.mjs', import.meta.url)),
	];
	const script = list.find((p) => fs.existsSync(p));
	if (!script) return [`unit test check: no trusted test-check.mjs beside unit-check.mjs (looked for ${list.join(', ')}); reinstall the kit`];
	const based = resolveTestCheckBase(repo, explicitBase);
	if (based.error) return [`unit test check: ${based.error}`];
	if (based.base === null) return [`unit test check: no default branch (${DEFAULT_MAIN_REFS.join(', ')}) to take the base from; fetch it or pass --test-check-base`];
	const rel = path.relative(realOf(repo), realOf(script));
	if (rel !== '' && !rel.startsWith('..') && !path.isAbsolute(rel)) {
		// The copy sits inside the repo under test: it, or a helper it loads, must be the default main merge-base's own,
		// never this unit's edit (even when --test-check-base points to a later commit on the branch).
		const trustBase = defaultMainBase(repo);
		if (trustBase === null) return ['unit test check: the trusted test-check.mjs sits inside this repo and no default branch merge-base exists to verify it is unmodified (run unit-check from the installed kit)'];
		const moved = new Set([
			...gitRun(repo, ['diff', '--name-only', trustBase, '--', ...TEST_CHECK_DEPS]).stdout.split('\n'),
			...gitRun(repo, ['status', '--porcelain', '--untracked-files=all', '--', ...TEST_CHECK_DEPS]).stdout.split('\n').map((l) => l.slice(3)),
		].map((s) => s.trim()).filter(Boolean));
		if (moved.size) return [`unit test check: the trusted test-check.mjs sits inside this repo and ${[...moved].sort().join(', ')} changed since ${trustBase.slice(0, 9)} or is dirty; a change cannot grade itself (run unit-check from the installed kit)`];
	}
	const budget = Math.floor(timeoutMs * 0.8 / 1000);
	const fileArgs = files.flatMap((f) => ['--files', f]);
	const r = spawnSync(process.execPath, [script, based.base, '--strict', '--budget', String(budget), ...fileArgs], { cwd: repo, env: childEnv(), encoding: 'utf8', timeout: timeoutMs, killSignal: 'SIGKILL', maxBuffer: 64 * 1024 * 1024, windowsHide: true });
	if (r.status === 0) return [];
	const tail = `${r.stdout || ''}${r.stderr || ''}`.trim().slice(-4000);
	if (r.error?.code === 'ETIMEDOUT' || (r.status === null && r.signal)) return [`unit test check: timed out, killed after ${timeoutMs / 1000}s (budget ${budget}s): the unit's tests were not fully measured`, ...(tail ? [tail] : [])];
	if (r.status === 1) return [`unit test check: findings in the unit's tests (test-check.mjs ${based.base.slice(0, 9)} --strict --files)`, tail];
	return [`unit test check: could not run (exit ${r.status ?? r.signal})`, tail];
}

async function run(args) {
	const { range, repo, timeout } = args;
	if (gitRun(repo, ['rev-parse', '--git-dir']).status !== 0) {
		process.stderr.write(`not a git repo: ${repo}\n`);
		return 2;
	}
	const listed = gitRun(repo, ['rev-list', '--reverse', range]);
	if (listed.status !== 0) {
		process.stderr.write(`bad range ${range}: ${String(listed.stderr).trim()}\n`);
		return 2;
	}
	const hashes = listed.stdout.split('\n').filter(Boolean);
	if (hashes.length === 0) {
		process.stderr.write(`empty range: ${range} has no commits\n`);
		return 2;
	}
	for (const m of gitOut(repo, ['rev-list', '--merges', range]).split('\n').filter(Boolean)) {
		process.stderr.write(`merge commit ${gitOut(repo, ['rev-parse', '--short', m]).trim()}: a merge is not checked; check the commits it brings in\n`);
		return 2;
	}
	// A --test-check-base at HEAD or off HEAD's history grades nothing real: bad use, whatever the tree.
	if (args.testCheckBase !== undefined) {
		const based = resolveTestCheckBase(repo, args.testCheckBase);
		if (based.error) {
			process.stderr.write(`unit-check: ${based.error}\n`);
			return 2;
		}
	}
	if (args.mode === 'kit-only') {
		const why = precheckRefusal(repo, args.unit);
		if (why !== null) {
			process.stderr.write(`unit-check: --mode kit-only is refused: ${why}\n`);
			return 1;
		}
	}
	const { faults, notes } = await check(repo, hashes, timeout, { workers: args.workers, mode: args.mode });
	if (args.plan !== undefined) faults.push(...countGate(repo, hashes, args.plan, args.unit));
	for (const n of notes) process.stdout.write(`${n}\n`);
	if (args.ciParity) faults.push(...parityFaults(repo, range.split('..')[0]));
	// #225-C1: on a kit tree, the unit's own test files get the trusted test-check (A1..A6) at unit exit.
	if (isKitTree(repo)) faults.push(...unitTestCheckFaults(repo, { files: rangeTestFiles(repo, hashes), explicitBase: args.testCheckBase }));
	const commonRes = gitRun(repo, ['rev-parse', '--path-format=absolute', '--git-common-dir']);
	const branchRes = gitRun(repo, ['symbolic-ref', '--short', 'HEAD']);
	const buildKey = (branchRes.status === 0 ? branchRes.stdout.trim() : 'build').replace(/[^A-Za-z0-9._-]+/g, '-').replace(/\.{2,}/g, '.').replace(/^-+/, '').slice(0, 64).replace(/-+$/, '') || 'build';
	if (commonRes.status === 0) {
		appendEventBestEffort(commonRes.stdout.trim(), { kind: 'build-stage', buildKey, stage: 'unit-check', src: 'unit', head: hashes[hashes.length - 1], detail: faults.length ? 'fail' : 'pass' });
		// #192 C2: the unit-check result as one episode row.
		appendEpisodeBestEffort(commonRes.stdout.trim(), { kind: 'build-stage', stage: 'unit-check', head: hashes[hashes.length - 1], detail: faults.length ? 'fail' : 'pass' });
	}
	if (faults.length) {
		process.stderr.write(`${faults.join('\n')}\n`);
		// The springboard line (#38) goes to stdout: stderr stays one line per fault, which its readers count.
		process.stdout.write(`${formatSpringboard({ lane: 'mechanical', what: faults[0], where: range, fix: 'fix each fault listed', next: 'run unit-check again' }).text}\n`);
		return 1;
	}
	return 0;
}

async function main(argv) {
	const args = parseArgs(argv);
	if (!args || args.error) {
		process.stderr.write(`${args ? `unit-check: ${args.error}\n` : ''}${USAGE}`);
		return 2;
	}
	// #225-C1: an env switch is no way to turn the unit test check off; its presence is a fault, whatever its value.
	if (process.env.KIT_UNIT_TEST_CHECK !== undefined) {
		process.stderr.write('unit-check: KIT_UNIT_TEST_CHECK is refused: the unit test check cannot be turned off by the environment\n');
		return 1;
	}
	try {
		return await run(args);
	} catch (e) {
		process.stderr.write(`unit-check: ${e.message}\n`);
		return 2;
	}
}

// Runs only when started directly; real paths, so a junction or symlink still runs it.
function runDirectly() {
	return runDirectlyOf(import.meta.url);
}
// Two-Phase RED assertion re-prove receipt: runs rebased test files and requires every target test to fail on an
// assertion (never pass, skip, or crash) before signing a receipt row in <git-common>/kit-two-phase-red.jsonl.
const TWO_PHASE_RED_FILE = 'kit-two-phase-red.jsonl';
const SHA40_RE = /^[0-9a-f]{40}$/i;

function signTwoPhaseRow(row, key) {
	const copy = { ...row };
	delete copy.hmac;
	const canonical = JSON.stringify(Object.fromEntries(Object.keys(copy).sort().map((k) => [k, copy[k]])));
	return crypto.createHmac('sha256', key).update(canonical).digest('hex');
}

export function proveTwoPhaseRed({
	repo = process.cwd(),
	testFiles = [],
	testNames = null,
	baseSha = '',
	headSha = '',
	commonDir = null,
	key = null,
	timeout = 120000,
} = {}) {
	if (!Array.isArray(testFiles) || testFiles.length === 0) {
		return { ok: false, faults: ['no test files provided for two-phase RED re-prove'] };
	}
	if (!SHA40_RE.test(String(baseSha)) || !SHA40_RE.test(String(headSha))) {
		return { ok: false, faults: ['baseSha and headSha must be 40-hex commit SHAs'] };
	}
	const common = commonDir || (() => {
		const g = gitRun(repo, ['rev-parse', '--path-format=absolute', '--git-common-dir']);
		return g.status === 0 ? g.stdout.trim() : null;
	})();
	const signingKey = key || readRedRunKey([repo]);
	if (!common || !signingKey) {
		return { ok: false, faults: ['cannot resolve git common dir or signing key'] };
	}

	const faults = [];
	const assertions = [];
	for (const rel of testFiles) {
		const full = path.resolve(repo, rel);
		const r = spawnSync(process.execPath, ['--test', '--test-reporter=tap', full], {
			cwd: repo,
			encoding: 'utf8',
			timeout,
			killSignal: 'SIGKILL',
			maxBuffer: 1 << 26,
			env: childEnv(),
			windowsHide: true,
		});
		const states = parseTap(r.stdout);
		const targets = Array.isArray(testNames) && testNames.length > 0
			? testNames
			: [...states.keys()].filter((n) => !isFileEntry(n, rel));
		if (targets.length === 0) {
			faults.push(`${rel}: no tests ran during two-phase RED re-prove`);
			continue;
		}
		for (const name of targets) {
			const st = states.get(name);
			if (st === 'assertion') assertions.push(`${rel}:${name}`);
			else faults.push(`${rel}: ${name}: expected assertion failure, got ${st || 'missing'}`);
		}
	}
	if (faults.length > 0 || assertions.length === 0) {
		return { ok: false, faults: faults.length ? faults : ['no assertion failures recorded'] };
	}

	const receiptPath = path.join(common, TWO_PHASE_RED_FILE);
	try {
		const st = fs.lstatSync(receiptPath);
		if (st.isSymbolicLink() || !st.isFile()) {
			return { ok: false, faults: [`${TWO_PHASE_RED_FILE} is a symlink or non-file`], exitCode: 2, hookFault: true };
		}
	} catch (e) {
		if (!e || e.code !== 'ENOENT') return { ok: false, faults: [`cannot inspect ${TWO_PHASE_RED_FILE}`] };
	}
	const baseRow = {
		kind: 'two-phase-red',
		baseSha: String(baseSha).toLowerCase(),
		headSha: String(headSha).toLowerCase(),
		testFiles: testFiles.map((f) => String(f).replace(/\\/g, '/')),
		assertions,
		at: new Date().toISOString(),
		alg: 'hmac-sha256',
	};
	const receipt = { ...baseRow, hmac: signTwoPhaseRow(baseRow, signingKey) };
	fs.appendFileSync(receiptPath, `${JSON.stringify(receipt)}\n`, 'utf8');
	return { ok: true, receipt };
}

export function verifyTwoPhaseRedReceipt(commonDir, { baseSha = '', headSha = '', key = null } = {}) {
	if (!commonDir || !SHA40_RE.test(String(baseSha)) || !SHA40_RE.test(String(headSha))) {
		return { ok: false, reason: 'invalid_args' };
	}
	const signingKey = key || readRedRunKey([path.dirname(commonDir), commonDir]);
	if (!signingKey) return { ok: false, reason: 'missing_key' };
	const receiptPath = path.join(commonDir, TWO_PHASE_RED_FILE);
	let text;
	try {
		const st = fs.lstatSync(receiptPath);
		if (st.isSymbolicLink() || !st.isFile()) {
			return { ok: false, exitCode: 2, hookFault: true, reason: 'symlink_or_non_file' };
		}
		text = fs.readFileSync(receiptPath, 'utf8');
	} catch (e) {
		return { ok: false, reason: e && e.code === 'ENOENT' ? 'missing_receipt' : 'read_error' };
	}
	const wantBase = String(baseSha).toLowerCase();
	const wantHead = String(headSha).toLowerCase();
	for (const line of text.split('\n')) {
		if (!line.trim()) continue;
		let row;
		try { row = JSON.parse(line); } catch { continue; }
		if (!row || typeof row !== 'object' || row.kind !== 'two-phase-red') continue;
		if (row.baseSha !== wantBase || row.headSha !== wantHead) continue;
		if (typeof row.hmac !== 'string' || !/^[0-9a-f]{64}$/.test(row.hmac)) continue;
		const expected = signTwoPhaseRow(row, signingKey);
		if (crypto.timingSafeEqual(Buffer.from(row.hmac, 'hex'), Buffer.from(expected, 'hex'))) {
			return { ok: true, receipt: row };
		}
	}
	return { ok: false, reason: 'no_matching_receipt' };
}

if (runDirectly()) process.exitCode = await main(process.argv.slice(2));

// The planted tags of a test's comment head: the "// planted: {file, was, to}" lines above its test( call, as scripts/test-check.mjs
// reads them (a copy: that file is frozen). An object for a tag that is JSON naming file, was and to as text, else null. A tag inside
// the body is no tag of the head.
export function plantsOfTest(text) {
	const head = [];
	for (const line of String(text).split('\n')) {
		if (!BLANK.test(line)) break;
		head.push(line);
	}
	return head.flatMap((l) => {
		const m = /^\s*\/\/ planted: (.*)$/.exec(l);
		if (!m) return [];
		try {
			const p = JSON.parse(m[1]);
			if (p && [p.file, p.was, p.to].every((x) => typeof x === 'string' && x)) return [p];
		} catch { /* named by the caller */ }
		return [null];
	});
}

/**
 * The faults of one test's planted-bug proof: each bug its head names is planted once in the named source file under root, the
 * test is run, and it must fail on an assertion. The source is restored after every plant. A bug tagged for Windows is left off
 * Windows.
 *
 * Args:
 *     root: the tree the test and its source live in
 *     testFile: the test file, relative to root
 *     testName: the test's name
 *
 * Returns:
 *     A list of fault texts; empty when every planted bug turns the test red
 */
export function verifyPlantedForTest(root, testFile, testName) {
	const text = fs.readFileSync(path.join(root, testFile), 'utf8');
	const found = testsIn(text).find((t) => t.name === testName);
	if (!found) return [`${testFile}: no test named ${JSON.stringify(testName)}`];
	const lines = text.split('\n');
	const plants = plantsOfTest(lines.slice(found.head, found.end + 1).join('\n')).filter((p) => !p || !p.os || p.os === process.platform);
	const faults = [];
	for (const p of plants) {
		if (!p) { faults.push(`${testFile}: ${testName}: a planted tag is not JSON naming its file, was and to`); continue; }
		// A tag's file is a path inside the tree: never absolute, never up through "..", so a planted tag cannot write elsewhere.
		const src = path.resolve(root, p.file);
		const within = path.relative(path.resolve(root), src);
		if (path.isAbsolute(p.file) || p.file.split(/[\\/]/).includes('..') || within === '' || within.startsWith('..') || path.isAbsolute(within)) { faults.push(`${testFile}: ${testName}: its planted file ${JSON.stringify(p.file)} is not a path inside the repo`); continue; }
		const was = fs.existsSync(src) ? fs.readFileSync(src, 'utf8') : '';
		if (was.split(p.was).length !== 2) { faults.push(`${testFile}: ${testName}: its planted text is not found once in ${p.file}`); continue; }
		try {
			fs.writeFileSync(src, was.replace(p.was, () => p.to));
			const pattern = `^${testName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`;
			const r = spawnSync(process.execPath, ['--test', '--test-reporter=tap', `--test-name-pattern=${pattern}`, path.join(root, testFile)], { cwd: root, encoding: 'utf8', timeout: 120000, killSignal: 'SIGKILL', maxBuffer: 1 << 26, env: childEnv() });
			const state = parseTap(r.stdout).get(testName);
			if (state === undefined) faults.push(`${testFile}: ${testName}: it did not run with its planted bug in ${p.file}`);
			else if (state === 'pass' || state === 'skip') faults.push(`${testFile}: ${testName}: passes with its planted bug in ${p.file} (${JSON.stringify(p.was.slice(0, 60))})`);
			else if (state === 'crash') faults.push(`${testFile}: ${testName}: fails with its planted bug in ${p.file} only by a crash`);
		} finally {
			fs.writeFileSync(src, was);
		}
	}
	return faults;
}

// Intake #27 U0a, the Security Hybrid. A test that passes on the base proves itself one of two ways. General JS code is
// auto-proved: a flip of a line the test reaches must fail it on an assertion, and the first such kill ends the run (B3-04:
// 5,488 ms flipping on, 1,119 ms stopping at the first kill). A crash is no kill (ADV-3: a TypeError from a broken value
// says nothing about what the test asserts). Security and guard code, a non-JS file and a test that reaches no production
// file keep the "// planted:" tag (ADV-4: a lucky flip would auto-prove a hollow guard test). scripts/test-check.mjs reads
// this same table, so the two tools never route a test apart.
const INFRA_FILE = /^tests\/|(?:^|\/)(?:kit-temp|safe-spawn)\.[cm]?js$/;
const SECURITY_FILE = /^(?:user\/kit-hooks\/|\.githooks\/|project\/\.githooks\/|\.github\/|project\/\.claude\/[^/]+\.cjs$)|(?:^|\/)(?:[^/]*guard[^/]*|hold-mode|owner-[^/]*|why-rule|edit-fence|test-scope|agent-model|[^/]*-launch|kit-start|kit-approve|grant|approve|contracts|event-log|merge-gate|worker|ci-measure|agy-adapter|horizon-trigger)\.[cm]?[jt]s$/;
const JS_FILE = /\.[cm]?js$/;
// The flips, one per line and the first that applies: the same ops in the same order as scripts/mutation-check.mjs flip(),
// copied since this file is installed without the kit's scripts folder.
const FLIP_OPS = [
	[/===/, '!==', '=== to !=='], [/!==/, '===', '!== to ==='], [/ && /, ' || ', '&& to ||'], [/ \|\| /, ' && ', '|| to &&'],
	[/\btrue\b/, 'false', 'true to false'], [/\bfalse\b/, 'true', 'false to true'], [/ >= /, ' < ', '>= to <'],
	[/ <= /, ' > ', '<= to >'], [/ > (?!=)/, ' <= ', '> to <='], [/ < (?!=)/, ' >= ', '< to >='],
	[/\breturn (?!;)/, 'return void ', 'return x to return void x'],
];
// Blank comments, string literals, regex literals and static template text to spaces (keeping \n and ${...} expressions in
// place) so flipLine never mutates string literals or wastes the auto-proof cap on non-code tokens.
const REGEX_KW = new Set(['return', 'throw', 'case', 'typeof', 'void', 'delete', 'in', 'instanceof', 'new', 'yield', 'await', 'of', 'else', 'do']);
function maskNonCode(src) {
	const out = [];
	const tplStack = [];
	let depth = 0;
	let inTpl = false;
	let canRegex = true;
	let i = 0;
	const pushMask = (ch) => out.push(ch === '\n' ? '\n' : ' ');
	while (i < src.length) {
		const ch = src[i];
		if (inTpl) {
			if (ch === '\\' && i + 1 < src.length) { pushMask(ch); pushMask(src[i + 1]); i += 2; continue; }
			if (ch === '`') { out.push(' '); inTpl = false; canRegex = false; i++; continue; }
			if (ch === '$' && src[i + 1] === '{') { out.push(' ', ' '); tplStack.push(depth); inTpl = false; canRegex = true; i += 2; continue; }
			pushMask(ch);
			i++;
			continue;
		}
		if (ch === '/' && src[i + 1] === '/') {
			while (i < src.length && src[i] !== '\n') { out.push(' '); i++; }
			continue;
		}
		if (ch === '/' && src[i + 1] === '*') {
			out.push(' ', ' ');
			i += 2;
			while (i < src.length && !(src[i] === '*' && src[i + 1] === '/')) { pushMask(src[i]); i++; }
			if (i < src.length) { out.push(' ', ' '); i += 2; }
			continue;
		}
		if (ch === "'" || ch === '"') {
			const q = ch;
			out.push(' ');
			i++;
			while (i < src.length && src[i] !== q && src[i] !== '\n') {
				if (src[i] === '\\' && i + 1 < src.length) { pushMask(src[i]); pushMask(src[i + 1]); i += 2; continue; }
				out.push(' ');
				i++;
			}
			if (i < src.length && src[i] === q) { out.push(' '); i++; }
			canRegex = false;
			continue;
		}
		if (ch === '`') { out.push(' '); inTpl = true; i++; continue; }
		if (ch === '/' && canRegex) {
			out.push(' ');
			i++;
			let inClass = false;
			while (i < src.length && src[i] !== '\n') {
				if (src[i] === '\\' && i + 1 < src.length) { pushMask(src[i]); pushMask(src[i + 1]); i += 2; continue; }
				if (src[i] === '[') inClass = true;
				else if (src[i] === ']') inClass = false;
				else if (src[i] === '/' && !inClass) { out.push(' '); i++; break; }
				out.push(' ');
				i++;
			}
			while (i < src.length && /[A-Za-z]/.test(src[i])) { out.push(' '); i++; }
			canRegex = false;
			continue;
		}
		if (/\s/.test(ch)) { out.push(ch); i++; continue; }
		if (/[A-Za-z_$]/.test(ch)) {
			let j = i + 1;
			while (j < src.length && /[\w$]/.test(src[j])) j++;
			const word = src.slice(i, j);
			for (let k = i; k < j; k++) out.push(src[k]);
			canRegex = REGEX_KW.has(word);
			i = j;
			continue;
		}
		if (/[0-9]/.test(ch)) {
			while (i < src.length && /[\w.]/.test(src[i])) { out.push(src[i]); i++; }
			canRegex = false;
			continue;
		}
		if (ch === '{') { depth++; out.push(ch); canRegex = true; i++; continue; }
		if (ch === '}') {
			if (tplStack.length && depth === tplStack[tplStack.length - 1]) {
				tplStack.pop();
				out.push(' ');
				inTpl = true;
				i++;
				continue;
			}
			if (depth > 0) depth--;
			out.push(ch);
			canRegex = false;
			i++;
			continue;
		}
		out.push(ch);
		canRegex = !/[)\]]/.test(ch);
		i++;
	}
	return out.join('');
}

function flipLine(line, maskedLine = maskNonCode(line)) {
	const t = maskedLine.trim();
	if (!t || t.startsWith('import ')) return null;
	for (const [re, to, op] of FLIP_OPS) {
		const m = re.exec(maskedLine);
		if (m) return { op, text: line.slice(0, m.index) + to + line.slice(m.index + m[0].length) };
	}
	return null;
}

/**
 * How a test that passes on the base proves itself: 'auto' when every production file it reaches is general JS, else
 * 'planted'. Test files and the temp and spawn helpers every test reaches are left out first; nothing left (a 0-coverage
 * pin), a non-JS file, or a security or guard path routes to a "// planted:" tag.
 *
 * Args:
 *     testFile: the test file, relative to the repo
 *     reached: the repo paths the coverage map says the test runs
 *
 * Returns:
 *     'auto' or 'planted'
 */
export function proofRoute(testFile, reached) {
	const normTest = String(testFile).replace(/\\/g, '/');
	const prod = [...new Set(reached.map((f) => String(f).replace(/\\/g, '/')))].filter((f) => !INFRA_FILE.test(f));
	if (!JS_FILE.test(normTest) || prod.length === 0) return 'planted';
	return prod.every((f) => JS_FILE.test(f) && !SECURITY_FILE.test(f)) ? 'auto' : 'planted';
}

/**
 * The Security Hybrid proof of one test under root: on the auto route each flippable line of the reached files (or only the
 * lines `only` names per file) is flipped in turn and the test run, until one flip fails it on an assertion. Every flip is
 * restored. The planted route runs no flip and names the tag the test needs.
 *
 * Args:
 *     root: the tree the test and its source live in
 *     testFile: the test file, relative to root
 *     testName: the test's name
 *     reached: the files the test reaches, relative to root
 *     only: optional { <file>: Set of line numbers } to flip, else every line
 *
 * Returns:
 *     { route, faults, flipsRun, kill }: faults empty when proved; kill names the flip that proved it
 */
const MAX_AUTO_FLIPS = 8;
export function autoProveForTest(root, testFile, testName, reached, only = null, maxFlips = MAX_AUTO_FLIPS) {
	const normTest = String(testFile).replace(/\\/g, '/');
	const normReached = [...new Set(reached.map((f) => String(f).replace(/\\/g, '/')))];
	const route = proofRoute(normTest, normReached);
	const tag = ['//', 'planted:'].join(' ');
	if (route === 'planted') return { route, flipsRun: 0, kill: null, faults: [`${normTest}: ${testName}: reaches a security or guard path, a non-JS file or no production file, so it needs a ${tag} tag`] };
	let normOnly = null;
	if (only) {
		normOnly = {};
		for (const [k, set] of Object.entries(only)) {
			const nk = String(k).replace(/\\/g, '/');
			if (!normOnly[nk]) normOnly[nk] = new Set();
			for (const v of set || []) normOnly[nk].add(v);
		}
	}
	let flipsRun = 0;
	const pattern = `^${testName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`;
	const testPath = path.join(root, ...normTest.split('/'));
	const claudeDir = kitTemp.makeTemp('claude-home-');
	const userHome = kitTemp.makeTemp('user-home-');
	try { fs.copyFileSync(path.join(os.homedir(), '.gitconfig'), path.join(userHome, '.gitconfig')); } catch { /* none */ }
	const env = { ...childEnv(), KIT_CLAUDE_HOME: claudeDir, CLAUDE_CONFIG_DIR: claudeDir, HOME: userHome, USERPROFILE: userHome };
	try {
		const baseRun = spawnSync(process.execPath, ['--test', '--test-reporter=tap', `--test-name-pattern=${pattern}`, testPath], { cwd: root, encoding: 'utf8', timeout: 120000, killSignal: 'SIGKILL', maxBuffer: 1 << 26, env });
		let baseStates = parseTap(baseRun.stdout);
		let baseState = baseStates.get(testName);
		if (baseState === undefined && baseStates.size === 0) {
			const baseRun2 = spawnSync(process.execPath, ['--test', '--test-reporter=tap', testPath], { cwd: root, encoding: 'utf8', timeout: 120000, killSignal: 'SIGKILL', maxBuffer: 1 << 26, env });
			baseStates = parseTap(baseRun2.stdout);
			baseState = baseStates.get(testName);
		}
		if (baseState !== 'pass') {
			return { route, flipsRun: 0, kill: null, faults: [`${normTest}: ${testName}: does not pass on the unflipped code (${baseState || 'did not run'}), so no flip can prove it`] };
		}
		for (const file of normReached.filter((f) => !INFRA_FILE.test(f))) {
			if (flipsRun >= maxFlips) break;
			const src = path.join(root, ...file.split('/'));
			const was = fs.readFileSync(src, 'utf8');
			const lines = was.split('\n');
			const maskedLines = maskNonCode(was).split('\n');
			for (let n = 1; n <= lines.length; n++) {
				if (flipsRun >= maxFlips) break;
				if (normOnly && !(normOnly[file] && normOnly[file].has(n))) continue;
				const f = flipLine(lines[n - 1], maskedLines[n - 1]);
				if (!f) continue;
				flipsRun++;
				let killed = false;
				try {
					fs.writeFileSync(src, [...lines.slice(0, n - 1), f.text, ...lines.slice(n)].join('\n'));
					const r = spawnSync(process.execPath, ['--test', '--test-reporter=tap', `--test-name-pattern=${pattern}`, testPath], { cwd: root, encoding: 'utf8', timeout: 120000, killSignal: 'SIGKILL', maxBuffer: 1 << 26, env });
					const states = parseTap(r.stdout);
					const state = states.get(testName);
					if (state === 'assertion' || (state === 'fail' && [...states.values()].includes('assertion'))) killed = true;
					else if (state === undefined && states.size === 0) {
						const r2 = spawnSync(process.execPath, ['--test', '--test-reporter=tap', testPath], { cwd: root, encoding: 'utf8', timeout: 120000, killSignal: 'SIGKILL', maxBuffer: 1 << 26, env });
						const s2 = parseTap(r2.stdout);
						killed = s2.get(testName) === 'assertion';
					}
				} finally {
					fs.writeFileSync(src, was);
				}
				if (killed) return { route, flipsRun, kill: `${f.op} at ${file}:${n}`, faults: [] };
			}
		}
	} finally {
		kitTemp.removeTemp(claudeDir);
		kitTemp.removeTemp(userHome);
	}
	return { route, flipsRun, kill: null, faults: [`${normTest}: ${testName}: no flip of the code it reaches fails it on an assertion (${flipsRun} tried; a crash is no kill), so it needs a ${tag} tag`] };
}
