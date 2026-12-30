// scripts/ci-budget.mjs reports the merge-path time budget in the required check (CI-C).
//   node scripts/ci-budget.mjs --jobs <file> [--timings <file>] [--history <file>] [--limit <s>] [--wall <s>] [--predicted <s>] [--shards <n>] [--map <file>] [--self <job name>] [--skip <job name>]...
// K401 (the owner's yes, 2026-11-23): a job over the limit is reported, never failed: runner speed alone made 7 of PR 71's
// 29 reds. A job over it on 3 main runs in a row is a trend, named for a list row. A job that failed, timed out or never
// finished still fails the check. --history is a JSON array of the earlier main runs' run-jobs answers, newest first.
// Every run ends with one compact JSON line (ci-budget-json: {limit, jobs, over, trend}) for the totals.
// --jobs is GitHub's run-jobs answer as one {jobs:[...]} object (gh api --paginate, pages merged). Every job in it is
// measured except --self and --skip, so the list comes from the run and not from a fixed list. --skip leaves out a
// job by name and its matrix legs, and names each one on a skipped line. A job's time is completed_at minus
// started_at; queue wait is not counted. --timings is optional JSON {"<job name>": {"<file::name>": ms}}: a failing
// job over the limit is named with its 5 slowest tests from it. Exit 0 pass, 1 a failed job (named on stderr), 2 an
// unreadable --jobs, --timings or --history or a bad usage. An unreadable input also appends one row {at, hook, cause} to
// <git common dir>/kit-guard-open.log.
// The test envelope (build 6): a job whose --timings add up to more than 90 s of tests is reported even when the whole job
// is inside its limit. Over 75 s here and on the 2 main runs before it (each --history run that carries its own
// "timings", the --timings shape) is a trend. Both are reports, never a failure.
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

const DEFAULT_LIMIT = 180;
const DEFAULT_TEST_LIMIT = 90;
const DEFAULT_PREDICTED_LIMIT = 70;
const DEFAULT_SHARDS = 8;
const TREND_TEST_LIMIT = 75;
const SLOWEST_NAMED = 5;
// This run and the 2 main runs before it: one slow run is noise, three in a row are a trend.
const TREND_RUNS = 3;
const FLAGS = ['--jobs', '--timings', '--history', '--limit', '--wall', '--predicted', '--shards', '--map', '--self', '--skip'];
const BOOL_FLAGS = ['--map-report-only'];
const USAGE = 'usage: node scripts/ci-budget.mjs --jobs <file> [--timings <file>] [--history <file>] [--limit <s>] [--wall <s>] [--predicted <s>] [--shards <n>] [--map <file>] [--map-report-only] [--self <job name>] [--skip <job name>]...';

function sbPrMapParity() {
	const rawSha = String(process.env.GITHUB_SHA || '');
	const safeSha = /^[0-9a-f]{7,40}$/i.test(rawSha) ? rawSha.slice(0, 8) : 'unknown';
	return JSON.stringify({
		v: 'sb.v1',
		gate: 'pr-map-parity',
		lane: 'mechanical',
		state: 'SPRINGBOARD_RECOVER',
		sha: safeSha,
		at: 'ci-budget',
		next: 'node scripts/test-run.mjs --map --shards 1',
	});
}

class Usage extends Error {}
class Unreadable extends Error {}

// Value flags take exactly one value; boolean flags take none; unknown or malformed flags are refused.
function parseArgs(args) {
	const opts = { skip: [], mapReportOnly: false };
	for (let i = 0; i < args.length;) {
		const flag = args[i];
		if (BOOL_FLAGS.includes(flag)) {
			if (flag === '--map-report-only') opts.mapReportOnly = true;
			i += 1;
			continue;
		}
		const value = args[i + 1];
		if (!FLAGS.includes(flag) || value === undefined || value === '' || value.startsWith('--')) throw new Usage(USAGE);
		if (flag === '--skip') opts.skip.push(value);
		else opts[flag.slice(2)] = value;
		i += 2;
	}
	if (opts.jobs === undefined) throw new Usage(USAGE);
	if (opts.limit !== undefined && !/^\d+$/.test(opts.limit)) throw new Usage(`--limit takes a whole number of seconds, got ${opts.limit}`);
	if (opts.wall !== undefined && !/^\d+$/.test(opts.wall)) throw new Usage(`--wall takes a whole number of seconds, got ${opts.wall}`);
	if (opts.predicted !== undefined && !/^\d+$/.test(opts.predicted)) throw new Usage(`--predicted takes a whole number of seconds, got ${opts.predicted}`);
	if (opts.shards !== undefined && !/^[1-9]\d*$/.test(opts.shards)) throw new Usage(`--shards takes a positive whole number, got ${opts.shards}`);
	return opts;
}

function readJson(file, what) {
	let text;
	try {
		text = fs.readFileSync(file, 'utf8');
	} catch (e) {
		throw new Unreadable(`cannot read ${what} ${file}: ${e.code || e.message}`);
	}
	try {
		return JSON.parse(text);
	} catch {
		throw new Unreadable(`${what} ${file} is not JSON`);
	}
}

// Valid JSON that measures nothing is unreadable too: no jobs array, an empty one, or fewer jobs than total_count says.
function loadJobs(file) {
	const answer = readJson(file, '--jobs');
	const jobs = answer?.jobs;
	if (!Array.isArray(jobs) || jobs.length === 0) throw new Unreadable(`--jobs ${file} lists no jobs`);
	if (answer.total_count !== undefined && (!Number.isInteger(answer.total_count) || answer.total_count > jobs.length)) {
		throw new Unreadable(`--jobs ${file} lists ${jobs.length} jobs, total_count says ${answer.total_count}`);
	}
	for (const job of jobs) {
		if (typeof job?.name !== 'string' || job.name === '') throw new Unreadable(`--jobs ${file} has a job with no name`);
	}
	return jobs;
}

// The earlier main runs, newest first; each is a run-jobs answer, read for job times only.
function loadHistory(file) {
	const runs = readJson(file, '--history');
	if (!Array.isArray(runs) || runs.some((r) => !Array.isArray(r?.jobs))) throw new Unreadable(`--history ${file} is not an array of run-jobs answers`);
	return runs;
}

// A completed job's time in ms, or undefined. The 1.51.3 sweep: a job cancelled or failed past the limit still ran that
// long, so its conclusion does not hide its time (main's own runs cancel each other).
function timeOf(job) {
	if (job?.status !== 'completed') return undefined;
	const ms = Date.parse(job.completed_at) - Date.parse(job.started_at);
	return Number.isFinite(ms) && ms >= 0 ? ms : undefined;
}

function loadTimings(file) {
	const timings = readJson(file, '--timings');
	if (typeof timings !== 'object' || timings === null || Array.isArray(timings)) throw new Unreadable(`--timings ${file} is not an object of job names`);
	for (const tests of Object.values(timings)) {
		if (typeof tests !== 'object' || tests === null) throw new Unreadable(`--timings ${file} has a job with no test object`);
		for (const ms of Object.values(tests)) {
			if (!Number.isFinite(ms) || ms < 0) throw new Unreadable(`--timings ${file} has a test time that is not a number of ms`);
		}
	}
	return timings;
}

// Deterministic LPT-packed predicted wall time in ms across `shards` parallel lanes, matching test-run.mjs's packer.
function loadMapPredictedMs(file, shards = DEFAULT_SHARDS) {
	const parsed = readJson(file, '--map');
	const tests = parsed?.tests;
	if (typeof tests !== 'object' || tests === null || Array.isArray(tests)) {
		throw new Unreadable(`--map ${file} has no tests object`);
	}
	const entries = [];
	for (const [key, value] of Object.entries(tests)) {
		if (!key.includes('::') || !Number.isFinite(value?.ms) || value.ms < 0) {
			throw new Unreadable(`--map ${file} has a bad entry: ${key}`);
		}
		entries.push([key, value.ms]);
	}
	if (entries.length === 0) return 0;
	entries.sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
	const laneCount = Math.max(1, shards);
	const load = new Array(laneCount).fill(0);
	for (const [, ms] of entries) {
		const s = load.indexOf(Math.min(...load));
		load[s] += ms;
	}
	return Math.max(...load);
}

// The summed test time of one job in ms, 0 when the timings do not name it.
function testMs(timings, name) {
	const tests = timings && Object.hasOwn(timings, name) ? timings[name] : undefined;
	return tests && typeof tests === 'object' ? Object.values(tests).reduce((sum, ms) => sum + (Number.isFinite(ms) ? ms : 0), 0) : 0;
}

// A job's verdict: null for --self, a skip line, a failure reason, or its measured time.
function judge(job, opts, limitMs) {
	if (job.name === opts.self) return null;
	// --skip names a job and its matrix legs ("<name> (n)"); they are named as skipped in whatever state they are in.
	if (opts.skip.some((s) => job.name === s || job.name.startsWith(`${s} (`))) return { name: job.name, skipped: true };
	if (job.conclusion === 'skipped') return { name: job.name, skipped: true };
	if (job.status !== 'completed') return { name: job.name, reason: `not completed (${job.status})` };
	if (job.conclusion !== 'success') return { name: job.name, reason: job.conclusion ?? 'no conclusion' };
	const start = Date.parse(job.started_at);
	const end = Date.parse(job.completed_at);
	if (!Number.isFinite(start) || !Number.isFinite(end) || end < start) return { name: job.name, reason: 'no valid start and end time' };
	const ms = end - start;
	return { name: job.name, ms, over: ms > limitMs };
}

function byName(a, b) {
	return a.name < b.name ? -1 : a.name > b.name ? 1 : 0;
}

// The 5 slowest tests of a job, from --timings; a job with none there says so instead of naming any.
function slowest(timings, name) {
	const tests = timings && Object.hasOwn(timings, name) ? timings[name] : undefined;
	const entries = tests ? Object.entries(tests) : [];
	if (entries.length === 0) return ['  no per-test timings for this job'];
	entries.sort((a, b) => b[1] - a[1] || byName({ name: a[0] }, { name: b[0] }));
	return [`  the ${Math.min(SLOWEST_NAMED, entries.length)} slowest tests:`, ...entries.slice(0, SLOWEST_NAMED).map(([key, ms]) => `    ${key}: ${ms} ms`)];
}

function check(opts) {
	const limit = Number(opts.limit ?? DEFAULT_LIMIT);
	const wallLimit = Number(opts.wall ?? DEFAULT_TEST_LIMIT);
	const predictedLimit = Number(opts.predicted ?? DEFAULT_PREDICTED_LIMIT);
	const shards = Number(opts.shards ?? DEFAULT_SHARDS);
	const jobs = loadJobs(opts.jobs);
	const timings = opts.timings === undefined ? null : loadTimings(opts.timings);
	const history = opts.history === undefined ? [] : loadHistory(opts.history);
	let predictedMs = null;
	let malformedMapCause = null;
	if (opts.map !== undefined) {
		try {
			predictedMs = loadMapPredictedMs(opts.map, shards);
		} catch (e) {
			if (!opts.mapReportOnly) throw e;
			malformedMapCause = e instanceof Unreadable ? e.message : String(e?.message || e);
		}
	}
	const verdicts = jobs.map((job) => judge(job, opts, limit * 1000)).filter(Boolean).sort(byName);
	const out = [`ci budget: ${verdicts.length} jobs measured, limit ${limit} s per job`];
	const err = [];
	let failed = false;
	for (const v of verdicts) {
		if (v.skipped) {
			out.push(`skipped: ${v.name}`);
		} else if (v.reason !== undefined) {
			failed = true;
			err.push(`FAIL ${v.name}: ${v.reason}`);
		} else if (v.over) {
			out.push(`OVER ${v.name}: ${v.ms / 1000} s, over the ${limit} s limit (report only)`, ...slowest(timings, v.name));
			// The 1.51.3 sweep: an annotation on every run, a PR's too, so a slow job is seen where it was made.
			out.push(`::warning::${v.name} ran ${v.ms / 1000} s, over the ${limit} s limit`);
		} else {
			out.push(`${v.name}: ${v.ms / 1000} s`);
		}
	}
	const judged = verdicts.filter((v) => !v.skipped).map((v) => v.name);
	for (const name of judged) {
		const ms = testMs(timings, name);
		if (ms > wallLimit * 1000) out.push(`TESTS ${name}: ${ms / 1000} s of test time, over the ${wallLimit} s test limit (report only)`);
	}
	// K401: enforce the 70s deterministic map-based predicted-time CI gate; --wall 90 stays report-only (NG #406).
	// When --map-report-only is set (shadow soak, rollbackLatchPath: null), over-budget or malformed maps warn without failing.
	let predictedInfo = null;
	if (malformedMapCause !== null) {
		predictedInfo = { s: null, limit: predictedLimit, over: false, reportOnly: true, malformed: true };
		out.push(`WARN predicted: malformed --map (report only): ${malformedMapCause}`);
		out.push(`::warning::ci-budget: malformed --map (report only): ${malformedMapCause}`);
	} else if (predictedMs !== null) {
		const overPredicted = predictedMs > predictedLimit * 1000;
		predictedInfo = opts.mapReportOnly
			? { s: predictedMs / 1000, limit: predictedLimit, over: overPredicted, reportOnly: true }
			: { s: predictedMs / 1000, limit: predictedLimit, over: overPredicted };
		if (overPredicted && opts.mapReportOnly) {
			out.push(`OVER predicted: ${predictedMs / 1000} s, over the ${predictedLimit} s map gate (report only)`);
			out.push(`::warning::predicted ${predictedMs / 1000} s, over the ${predictedLimit} s map gate (report only)`);
		} else if (overPredicted) {
			failed = true;
			err.push(`FAIL predicted: ${predictedMs / 1000} s, over the ${predictedLimit} s map gate`);
			err.push(sbPrMapParity());
		} else {
			out.push(`predicted: ${predictedMs / 1000} s (gate ${predictedLimit} s)${opts.mapReportOnly ? ' (report only)' : ''}`);
		}
	}
	out.push("queue wait is not counted: a job's time is completed_at minus started_at");
	// A trend: over the limit here and on each of the earlier main runs that make 3 in a row.
	const over = verdicts.filter((v) => v.over).map((v) => v.name);
	const earlier = history.slice(0, TREND_RUNS - 1);
	// L2 (the 1.51.3 sweep): a job is matched by its base name, its matrix leg left off, so a job split into legs or a
	// slow leg that moves index keeps its trend.
	const base = (name) => name.replace(/ \(\d+\)$/, '');
	const trend = earlier.length < TREND_RUNS - 1 ? [] : over.filter((name) => earlier.every((r) => r.jobs.some((j) => base(j.name) === base(name) && timeOf(j) > limit * 1000)));
	for (const name of trend) {
		out.push(`TREND ${name}: over the ${limit} s limit on ${TREND_RUNS} main runs in a row: open a list row`);
		out.push(`::warning::${name} ran over the ${limit} s budget on ${TREND_RUNS} main runs in a row`);
	}
	// The test trend reads the same legs by base name, from the earlier runs that recorded their test times.
	const longTests = (all, name) => Object.keys(all || {}).some((k) => base(k) === base(name) && testMs(all, k) > TREND_TEST_LIMIT * 1000);
	for (const name of earlier.length < TREND_RUNS - 1 ? [] : judged.filter((n) => testMs(timings, n) > TREND_TEST_LIMIT * 1000)) {
		if (!earlier.every((r) => longTests(r.timings, name))) continue;
		out.push(`TREND ${name}: tests over the ${TREND_TEST_LIMIT} s test limit on ${TREND_RUNS} main runs in a row: open a list row`);
		out.push(`::warning::${name} ran over ${TREND_TEST_LIMIT} s of tests on ${TREND_RUNS} main runs in a row`);
	}
	const jobsMs = Object.fromEntries(verdicts.filter((v) => v.ms !== undefined).map((v) => [v.name, v.ms / 1000]));
	// The 1.51.3 sweep: the line names its run, so totals can tell runs and attempts apart, and keeps failed jobs' times.
	const failedJobs = verdicts.filter((v) => v.reason !== undefined).map((v) => {
		const ms = timeOf(jobs.find((j) => j.name === v.name));
		return { name: v.name, s: ms === undefined ? null : ms / 1000, reason: v.reason };
	});
	const env = process.env;
	const run = { run: env.GITHUB_RUN_ID ?? null, attempt: env.GITHUB_RUN_ATTEMPT ?? null, sha: env.GITHUB_SHA ?? null, event: env.GITHUB_EVENT_NAME ?? null };
	const payload = { ...run, limit, jobs: jobsMs, over, trend, failed: failedJobs };
	if (predictedInfo !== null) payload.predicted = predictedInfo;
	out.push(`ci-budget-json: ${JSON.stringify(payload)}`);
	return { code: failed ? 1 : 0, out: `${out.join('\n')}\n`, err: err.length ? `${err.join('\n')}\n` : '' };
}

// The log is in the git common dir, so a worktree's row lands where the main checkout reads it.
function logUnreadable(cause) {
	try {
		const common = spawnSync('git', ['rev-parse', '--git-common-dir'], { encoding: 'utf8' });
		if (common.status !== 0) return;
		const file = path.join(path.resolve(common.stdout.trim()), 'kit-guard-open.log');
		fs.appendFileSync(file, `${JSON.stringify({ at: new Date().toISOString(), hook: 'ci-budget', cause })}\n`);
	} catch {
		// No log to write to: the exit code and the stderr line still fail the check.
	}
}

function main(args) {
	let opts;
	try {
		opts = parseArgs(args);
	} catch (e) {
		process.stderr.write(`${e.message}\n`);
		return 2;
	}
	let result;
	try {
		result = check(opts);
	} catch (e) {
		const cause = e instanceof Unreadable ? e.message : `unexpected error: ${e.message}`;
		process.stderr.write(`ci-budget: ${cause}\n`);
		if (e instanceof Unreadable && /(?:^|\s)--map\b/.test(cause)) {
			process.stderr.write(`${sbPrMapParity()}\n`);
		}
		logUnreadable(cause);
		return 2;
	}
	process.stdout.write(result.out);
	if (result.err) process.stderr.write(result.err);
	return result.code;
}

process.exitCode = main(process.argv.slice(2));
