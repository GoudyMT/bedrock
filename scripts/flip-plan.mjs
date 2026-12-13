// scripts/flip-plan.mjs picks the mutation flips a PR must run, carries the ones past a time budget, runs the picked flips
// on parallel copies of HEAD and names every flip it carried. A flip is mutation-check's: one per production line the PR
// added, placed on the lines the coverage map ties to tests. Report only: it exits 0 whatever the flips show.
//   node scripts/flip-plan.mjs --base <PR base sha> [--since <last measured head sha>] [--budget <s>] [--workers <n>]
//                              [--json <file>]
// Run at the PR head, with tests/.map.json made at HEAD or at an older commit (its lines are translated to HEAD's); each
// flip's tests run direct suite first, fastest first. A usage error or an unreadable map exits 2.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import kitTemp from '../project/.claude/kit-temp.cjs';
import { changedLines, flip, runTests } from './mutation-check.mjs';

const { makeTemp, removeTemp } = kitTemp;
const DEFAULT_BUDGET_S = 150;
const DEFAULT_WORKERS = 4;
const RUN_TIMEOUT_MS = 120000;
const FLAGS = ['--base', '--since', '--budget', '--workers', '--json'];
const USAGE = 'usage: node scripts/flip-plan.mjs --base <sha> [--since <sha>] [--budget <s>] [--workers <n>] [--json <file>]';
// The same test-file test mutation-check uses: its flips are never placed on test code.
const isTest = (f) => /(^|\/)tests?\/|\.test\.[cm]?js$/.test(f);
const git = (cwd, ...a) => spawnSync('git', a, { cwd, encoding: 'utf8' });

function parseArgs(argv) {
	const o = {};
	for (let i = 0; i < argv.length; i += 2) {
		const flag = argv[i];
		const value = argv[i + 1];
		if (!FLAGS.includes(flag) || value === undefined || value.startsWith('--')) throw new Error(USAGE);
		o[flag.slice(2)] = value;
	}
	if (o.base === undefined) throw new Error(USAGE);
	const number = (v) => (/^\d+(\.\d+)?$/.test(v) ? Number(v) : NaN);
	const budget = o.budget === undefined ? DEFAULT_BUDGET_S : number(o.budget);
	const workers = o.workers === undefined ? DEFAULT_WORKERS : number(o.workers);
	if (Number.isNaN(budget) || !Number.isInteger(workers) || workers < 1) throw new Error(USAGE);
	return { base: o.base, since: o.since, budget, workers, json: o.json };
}

// The map's tests, at HEAD's line numbers. Intake #1: CI's minimal-code job reuses a map made at the base commit, whose
// line numbers are the base's; read as they are, 3 of 6 flips landed on the wrong HEAD line. A map of another commit is
// translated through the -U0 diff from that commit to HEAD.
function readMap(root, head) {
	let parsed;
	try { parsed = JSON.parse(fs.readFileSync(path.join(root, 'tests', '.map.json'), 'utf8')); } catch { throw new Error('cannot read tests/.map.json: make it with node scripts/test-run.mjs --map'); }
	if (typeof parsed?.tests !== 'object' || parsed.tests === null) throw new Error('tests/.map.json has no tests object');
	if (typeof parsed.sha !== 'string' || parsed.sha === head) return parsed.tests;
	if (!/^[0-9a-f]{40,64}$/.test(parsed.sha)) throw new Error(`tests/.map.json names no commit sha (${String(parsed.sha).slice(0, 64)})`);
	const diff = spawnSync('git', ['-c', 'core.quotePath=false', 'diff', '-U0', '--no-color', '--no-renames', '--src-prefix=a/', '--dst-prefix=b/', parsed.sha, head, '--'], { cwd: root, encoding: 'utf8', maxBuffer: 1 << 28 });
	if (diff.status !== 0) throw new Error(`tests/.map.json is of ${parsed.sha.slice(0, 12)}, which this repo cannot diff against HEAD`);
	return translateMap(parsed.tests, diff.stdout);
}

/**
 * Moves a map's line numbers through a -U0 diff from the map's commit to HEAD. A line after a hunk shifts by the hunk's
 * net length; a line inside a hunk that swaps as many lines as it removes maps to its counterpart; a line a hunk deletes
 * or rewrites unevenly is dropped. A file the diff does not touch keeps its lines.
 *
 * Args:
 *     tests: the map's tests object ({ "<file>::<name>": { ms, lines: { <file>: [n...] } } })
 *     diff: the git diff -U0 text, with a/ and b/ prefixes
 *
 * Returns:
 *     A new tests object; the input is not changed
 */
export function translateMap(tests, diff) {
	const hunks = new Map();
	let file = null;
	for (const l of diff.split('\n')) {
		if (l.startsWith('diff --git ')) { file = null; continue; }
		if (l.startsWith('--- ')) { file = l === '--- /dev/null' ? null : l.slice(6).replace(/\t$/, ''); continue; }
		const m = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/.exec(l);
		if (m && file !== null) {
			const [oldStart, oldCount, newStart, newCount] = [Number(m[1]), Number(m[2] ?? 1), Number(m[3]), Number(m[4] ?? 1)];
			(hunks.get(file) || hunks.set(file, []).get(file)).push({ oldStart, oldCount, newStart, newCount });
		}
	}
	const move = (list, n) => {
		let delta = 0;
		for (const h of list) {
			// A hunk that adds only (oldCount 0) sits after its oldStart line; one that removes ends at its last old line.
			const oldEnd = h.oldCount ? h.oldStart + h.oldCount - 1 : h.oldStart;
			const newEnd = h.newCount ? h.newStart + h.newCount - 1 : h.newStart;
			if (h.oldCount && n >= h.oldStart && n <= oldEnd) return h.oldCount === h.newCount ? h.newStart + (n - h.oldStart) : null;
			if (n > oldEnd) delta = newEnd - oldEnd;
		}
		return n + delta;
	};
	const out = {};
	for (const [key, t] of Object.entries(tests)) {
		const lines = {};
		for (const [f, nums] of Object.entries(t?.lines || {})) {
			const list = hunks.get(f);
			lines[f] = list ? [...new Set(nums.map((n) => move(list, n)).filter((n) => n !== null))].sort((a, b) => a - b) : [...nums];
		}
		out[key] = { ...t, lines };
	}
	return out;
}

/**
 * The order a flip's tests run in: the suite named after the flipped file first (src/a.cjs -> tests/a.test.mjs), then
 * the rest; within each, fastest first by the map's ms, and a test with no valid ms last. Intake #1: sorted this way a
 * flip's run fell from 7527 ms to 1944 ms, since the run stops at the first test that catches it.
 *
 * Args:
 *     file: the flipped file's repo path
 *     keys: the "<test file>::<name>" keys that reach it
 *     tests: the map's tests object, for each key's ms
 *
 * Returns:
 *     A new array of keys; the caller's is not reordered
 */
export function orderTests(file, keys, tests) {
	const stem = (f) => path.posix.basename(f).replace(/(?:\.test)?\.[cm]?[jt]s$/, '');
	const direct = (k) => stem(k.slice(0, k.indexOf('::'))) === stem(file);
	const cost = (k) => (validMs(tests[k]?.ms) ? tests[k].ms : Infinity);
	const byCost = (a, b) => (cost(a) === cost(b) ? 0 : cost(a) < cost(b) ? -1 : 1);
	return [...keys].sort((a, b) => Number(direct(b)) - Number(direct(a)) || byCost(a, b));
}

// A timing counts only when it is a finite number of 0 or more: NaN, Infinity, a negative or a text is a corrupt timing.
const validMs = (v) => typeof v === 'number' && Number.isFinite(v) && v >= 0;

// A test with no valid ms in the map counts the median of the valid ms the map does hold, so it is neither free nor a guess
// of zero. With none at all the median is NaN: the cost is unknown, and nothing downstream deducts it from the budget.
export function medianMs(tests) {
	const ms = Object.values(tests).map((t) => t?.ms).filter(validMs).sort((a, b) => a - b);
	if (ms.length === 0) return NaN;
	const mid = ms.length >> 1;
	return ms.length % 2 ? ms[mid] : (ms[mid - 1] + ms[mid]) / 2;
}

/**
 * Splits the new flips, in order, into those picked and those carried past the budget.
 *
 * Args:
 *     spots: flips in file then line order, each with a predicted `seconds`
 *     budget: seconds the picked flips may add up to
 *
 * Returns:
 *     { picked, carried, used }. A flip whose seconds is not a finite number of 0 or more is picked and adds nothing to
 *     used: an unknown cost is never deducted, and it never makes the flips after it carried. A flip that fits is picked
 *     and one that does not is carried, and a later flip that fits is still picked.
 */
export function pickFlips(spots, budget) {
	const picked = [];
	const carried = [];
	let used = 0;
	for (const s of spots) {
		if (!validMs(s.seconds)) picked.push(s);
		else if (used + s.seconds <= budget) {
			used += s.seconds;
			picked.push(s);
		} else carried.push(s);
	}
	return { picked, carried, used };
}

// Every flip the base..HEAD change makes: one per production line added, that a test the map ties to it reaches.
function candidates(root, head, tests, scope) {
	const fallback = medianMs(tests);
	const seen = new Map();
	for (const [key, t] of Object.entries(tests)) {
		for (const [file, lines] of Object.entries(t.lines || {})) {
			if (isTest(file)) continue;
			for (const line of lines) {
				if (!scope[file]?.has(line)) continue;
				const id = `${file}:${line}`;
				if (!seen.has(id)) seen.set(id, { file, line, tests: [], ms: 0 });
				const spot = seen.get(id);
				spot.tests.push(key);
				spot.ms += validMs(t.ms) ? t.ms : fallback;
			}
		}
	}
	const spots = [];
	const sources = new Map();
	for (const spot of [...seen.values()].sort((a, b) => a.file.localeCompare(b.file) || a.line - b.line)) {
		if (!sources.has(spot.file)) sources.set(spot.file, git(root, 'show', `${head}:${spot.file}`).stdout.split('\n'));
		const f = flip(sources.get(spot.file)[spot.line - 1] ?? '');
		if (f) spots.push({ ...spot, tests: orderTests(spot.file, spot.tests, tests), op: f.op, text: f.text, seconds: spot.ms / 1000 });
	}
	return spots;
}

// The copies a flip runs in: a scratch clone at HEAD, so a flip never touches the repo, with a throwaway Claude folder
// and home, as mutation-check makes them.
function makeCopy(root, head) {
	const dir = makeTemp('flip-plan-');
	const add = git(path.dirname(dir), 'clone', '--quiet', '--no-hardlinks', '--no-checkout', root, dir);
	const out = add.status === 0 ? git(dir, '-c', 'advice.detachedHead=false', 'checkout', '--quiet', head) : add;
	if (out.status !== 0) { removeTemp(dir); throw new Error(`could not make a copy of HEAD: ${out.stderr}`); }
	const claude = makeTemp('claude-home-');
	const user = makeTemp('user-home-');
	try { fs.copyFileSync(path.join(os.homedir(), '.gitconfig'), path.join(user, '.gitconfig')); } catch { /* none */ }
	const home = { KIT_CLAUDE_HOME: claude, CLAUDE_CONFIG_DIR: claude, HOME: user, USERPROFILE: user };
	return { dir, home, dirs: [dir, claude, user] };
}

// One flip: its line changed in the copy, then its tests run one at a time and stop at the first red one.
async function runFlip(copy, spot) {
	const file = path.join(copy.dir, spot.file);
	const original = fs.readFileSync(file, 'utf8');
	const lines = original.split('\n');
	lines[spot.line - 1] = spot.text;
	fs.writeFileSync(file, lines.join('\n'));
	const ran = [];
	let caught = false;
	try {
		for (const key of spot.tests) {
			ran.push(key);
			if ((await runTests(copy.dir, [key], RUN_TIMEOUT_MS, copy.home)).caught) { caught = true; break; }
		}
	} finally {
		fs.writeFileSync(file, original);
	}
	return { ran, caught };
}

// The picked flips run on `workers` copies, each taking the next flip in file then line order. Results are kept by the
// flip's place in that order, so the report reads the same whatever the number of workers.
async function runPicked(root, head, picked, workers) {
	const results = new Array(picked.length);
	const copies = [];
	let next = 0;
	const worker = async () => {
		const copy = makeCopy(root, head);
		copies.push(copy);
		while (next < picked.length) {
			const i = next++;
			results[i] = await runFlip(copy, picked[i]);
		}
	};
	try {
		await Promise.all(Array.from({ length: Math.min(workers, picked.length) }, worker));
	} finally {
		for (const copy of copies) for (const dir of copy.dirs) removeTemp(dir);
	}
	return results;
}

export async function main(argv) {
	const o = parseArgs(argv);
	kitTemp.sessionRoot();
	const top = git(process.cwd(), 'rev-parse', '--show-toplevel');
	if (top.status !== 0) throw new Error('run it inside a git repo');
	const root = path.resolve(top.stdout.trim());
	const head = git(root, 'rev-parse', 'HEAD').stdout.trim();
	const tests = readMap(root, head);
	const scope = changedLines(root, o.base);
	if (!scope || scope.overflow) throw new Error(`base "${o.base}" is not a commit this repo can diff against HEAD`);
	const sinceScope = o.since === undefined ? null : changedLines(root, o.since);
	if (o.since !== undefined && (!sinceScope || sinceScope.overflow)) throw new Error(`--since "${o.since}" is not a commit this repo can diff against HEAD`);

	const spots = candidates(root, head, tests, scope);
	// A flip is new when its line changed since the last measured head, or a test that reaches it changed.
	const isNew = (s) => !sinceScope || Boolean(sinceScope[s.file]?.has(s.line)) || s.tests.some((k) => Boolean(sinceScope[k.slice(0, k.indexOf('::'))]));
	const news = spots.filter(isNew);
	// In file then line order, a flip is picked while the running total stays at or under the budget; the rest are carried.
	const { picked, carried, used } = pickFlips(news, o.budget);

	const copyResults = await runPicked(root, head, picked, o.workers);
	const out = [`flips: ${news.length} new of ${spots.length}`];
	picked.forEach((s, i) => out.push(`run: ${s.file}:${s.line} ${s.op} ${copyResults[i].caught ? 'caught' : 'survived'}`));
	for (const s of carried) out.push(`carried: ${s.file}:${s.line} ${s.op} (${s.seconds} s predicted)`);
	out.push(`budget: ${used} of ${o.budget} s`);
	process.stdout.write(`${out.join('\n')}\n`);

	if (o.json) {
		const records = [
			...picked.map((s, i) => ({ file: s.file, line: s.line, op: s.op, verdict: copyResults[i].caught ? 'caught' : 'survived', ran: copyResults[i].ran })),
			...carried.map((s) => ({ file: s.file, line: s.line, op: s.op, verdict: 'carried', ran: [] })),
		].sort((a, b) => a.file.localeCompare(b.file) || a.line - b.line);
		fs.writeFileSync(o.json, `${JSON.stringify(records, null, 1)}\n`);
	}
	return 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
	try {
		process.exitCode = await main(process.argv.slice(2));
	} catch (err) {
		process.stderr.write(`flip-plan: ${err.message}\n`);
		process.exitCode = 2;
	}
}
