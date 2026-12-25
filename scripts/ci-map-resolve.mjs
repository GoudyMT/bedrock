#!/usr/bin/env node
// scripts/ci-map-resolve.mjs: single consolidated test-map resolver for CI (Intake #196 Inc 0).
// Replaces the 5 duplicated gh run list/download blocks in .github/workflows/ci.yml.
//
// Modes:
//   --mode sizing    : walks `git rev-list --first-parent -n <lookback> <base>` against completed
//                      --status success --limit 100 main push runs (artifact name=="test-map",
//                      expired==false, map.sha===ancSha). Cold/404 -> MAX_RUNNERS=10 (40 shards, #219)
//                      + cold-bootstrap warning (never fixed=4). With --github-output it writes map_found,
//                      map_sha and run_id, which the lanes job hands on so every runner packs by this one map.
//   --mode selection : exact <base> SHA only (never uses a stale ancestor map for test selection;
//                      cold/404 removes tests/.map.json so caller runs full suite).
//   --run-id <id>    : downloads test-map from a specific run id (used by kit-tests on main push).
//
// Exit codes:
//   0 : map resolved OR cold/404 fallback handled cleanly
//   2 : invalid usage / arguments
//   3 : INFRA (GitHub API 5xx / rate-limit / network failure after retries)
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';

export const EXIT_INFRA = 3;
export const DEFAULT_MAX_RUNNERS = 10;
export const DEFAULT_LOOKBACK = 10;
export const DEFAULT_RETRIES = 3;
export const DEFAULT_RETRY_MS = 1500;

const FLAGS = ['--base', '--mode', '--repo', '--run-id', '--out', '--lookback', '--max-runners', '--retry', '--retry-ms', '--github-output'];
const USAGE = 'usage: node scripts/ci-map-resolve.mjs (--base <sha> --mode <sizing|selection> | --run-id <id>) [--repo <owner/repo>] [--out <path>] [--lookback <n>] [--max-runners <n>] [--retry <n>] [--retry-ms <n>] [--github-output <path>]';

const INFRA_RE = /\b(500|502|503|504|429)\b|HTTP\s+5\d\d|Bad Gateway|Service Unavailable|Gateway Timeout|rate limit|ECONNRESET|ETIMEDOUT|ENOTFOUND|EAI_AGAIN|socket hang up|TLS handshake timeout|connect ECONNREFUSED|network/i;
const NOT_FOUND_RE = /\b404\b|not found|no artifacts|no valid artifacts|no runs found/i;

/** Classify a gh/network error string as 'infra' (5xx/rate-limit/network), 'not_found' (404/absent), or 'other'. */
export function classifyApiError(text) {
	const s = String(text ?? '');
	if (INFRA_RE.test(s)) return 'infra';
	if (NOT_FOUND_RE.test(s)) return 'not_found';
	return 'other';
}

export function parseArgs(args) {
	const opts = {
		mode: 'selection',
		repo: process.env.REPO || process.env.GITHUB_REPOSITORY || '',
		out: 'tests/.map.json',
		lookback: DEFAULT_LOOKBACK,
		maxRunners: DEFAULT_MAX_RUNNERS,
		retry: DEFAULT_RETRIES,
		retryMs: DEFAULT_RETRY_MS,
		githubOutput: '',
		base: '',
		runId: '',
	};
	for (let i = 0; i < args.length; i += 2) {
		const flag = args[i];
		const value = args[i + 1];
		if (!FLAGS.includes(flag) || value === undefined || value === '' || value.startsWith('--')) {
			throw new Error(USAGE);
		}
		if (flag === '--base') opts.base = value;
		else if (flag === '--mode') opts.mode = value;
		else if (flag === '--repo') opts.repo = value;
		else if (flag === '--run-id') opts.runId = value;
		else if (flag === '--out') opts.out = value;
		else if (flag === '--lookback') opts.lookback = parsePositiveInt(flag, value);
		else if (flag === '--max-runners') opts.maxRunners = parsePositiveInt(flag, value);
		else if (flag === '--retry') opts.retry = parsePositiveInt(flag, value);
		else if (flag === '--retry-ms') opts.retryMs = parseNonNegInt(flag, value);
		else if (flag === '--github-output') opts.githubOutput = value;
	}
	if (opts.mode !== 'sizing' && opts.mode !== 'selection') {
		throw new Error(`--mode must be sizing or selection, got ${opts.mode}`);
	}
	if (!opts.runId) {
		if (!opts.base) throw new Error(USAGE);
		if (!/^[0-9a-f]{7,40}$/i.test(opts.base)) throw new Error(`--base must be a hex sha, got ${opts.base}`);
	} else if (!/^\d+$/.test(opts.runId)) {
		throw new Error(`--run-id must be a positive integer, got ${opts.runId}`);
	}
	return opts;
}

function parsePositiveInt(flag, raw) {
	if (!/^[1-9]\d*$/.test(raw)) throw new Error(`${flag} takes a positive integer, got ${raw}`);
	return Number(raw);
}

function parseNonNegInt(flag, raw) {
	if (!/^\d+$/.test(raw)) throw new Error(`${flag} takes a non-negative integer, got ${raw}`);
	return Number(raw);
}

function sleepSync(ms) {
	if (ms <= 0) return;
	const buf = new Int32Array(new SharedArrayBuffer(4));
	Atomics.wait(buf, 0, 0, ms);
}

function defaultExec(cmd, args, cwd) {
	const r = spawnSync(cmd, args, { cwd, encoding: 'utf8', maxBuffer: 32 * 1024 * 1024 });
	return { status: r.status ?? 1, stdout: r.stdout || '', stderr: r.stderr || (r.error ? r.error.message : '') };
}

function removeIfExists(file) {
	try { fs.unlinkSync(file); } catch { /* absent */ }
}

function runWithRetry(fn, { retry, retryMs, sleep }) {
	let last = null;
	for (let attempt = 1; attempt <= retry; attempt++) {
		last = fn();
		if (last.status === 0) return { ok: true, res: last, infra: false };
		const kind = classifyApiError(`${last.stderr}\n${last.stdout}`);
		if (kind !== 'infra') return { ok: false, res: last, infra: false, kind };
		if (attempt < retry) sleep(retryMs * attempt);
	}
	return { ok: false, res: last, infra: true, kind: 'infra' };
}

function writeOutputs(target, fields) {
	if (!target) return;
	const lines = Object.entries(fields).map(([k, v]) => `${k}=${v}\n`).join('');
	fs.appendFileSync(target, lines, 'utf8');
}

function readValidMap(file, expectedSha) {
	let doc;
	try { doc = JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return { ok: false, reason: 'unreadable JSON' }; }
	if (!doc || typeof doc !== 'object' || typeof doc.tests !== 'object' || doc.tests === null || Array.isArray(doc.tests)) {
		return { ok: false, reason: 'missing tests object' };
	}
	if (expectedSha) {
		if (typeof doc.sha !== 'string' || doc.sha.toLowerCase() !== expectedSha.toLowerCase()) {
			return { ok: false, reason: `map.sha (${doc.sha ?? 'missing'}) !== expected (${expectedSha})` };
		}
	}
	return { ok: true, doc };
}

/**
 * Resolve and download test-map according to mode ('sizing' | 'selection') or explicit runId.
 *
 * Returns:
 *   { code, found, coldFallback, fallbackRunners, runId, sha, message, warnings }
 */
export function resolveMap(opts, deps = {}) {
	const exec = deps.exec || defaultExec;
	const cwd = deps.cwd || process.cwd();
	const sleep = deps.sleep || sleepSync;
	const outPath = path.resolve(cwd, opts.out);
	const outDir = path.dirname(outPath);
	const warnings = [];
	const retryCfg = { retry: opts.retry ?? DEFAULT_RETRIES, retryMs: opts.retryMs ?? DEFAULT_RETRY_MS, sleep };

	removeIfExists(outPath);

	if (!opts.repo) {
		return finishCold(opts, warnings, 'no repository specified (--repo / GITHUB_REPOSITORY)');
	}

	// Direct run-id mode (kit-tests on push to main).
	if (opts.runId) {
		const dl = runWithRetry(
			() => exec('gh', ['run', 'download', opts.runId, '--repo', opts.repo, '--name', 'test-map', '--dir', outDir], cwd),
			retryCfg,
		);
		if (dl.infra) {
			removeIfExists(outPath);
			return {
				code: EXIT_INFRA,
				found: false,
				coldFallback: false,
				fallbackRunners: null,
				runId: opts.runId,
				sha: '',
				message: `INFRA: failed downloading test-map from run ${opts.runId}: ${(dl.res?.stderr || dl.res?.stdout || '').trim()}`,
				warnings,
			};
		}
		if (!dl.ok || !fs.existsSync(outPath)) {
			removeIfExists(outPath);
			return finishCold(opts, warnings, `run ${opts.runId} has no downloadable test-map`);
		}
		const check = readValidMap(outPath, null);
		if (!check.ok) {
			removeIfExists(outPath);
			return finishCold(opts, warnings, `run ${opts.runId} test-map invalid (${check.reason})`);
		}
		const result = {
			code: 0,
			found: true,
			coldFallback: false,
			fallbackRunners: null,
			runId: opts.runId,
			sha: check.doc.sha || '',
			message: `map from main's run: ${opts.runId}`,
			warnings,
		};
		writeOutputs(opts.githubOutput, {
			map_found: 'true',
			map_sha: result.sha,
			run_id: result.runId,
			cold_fallback: 'false',
			fallback_runners: '',
		});
		return result;
	}

	// Determine candidate SHAs: sizing walks first-parent ancestors; selection pins strictly to exact base.
	let candidates = [opts.base];
	if (opts.mode === 'sizing') {
		const rev = exec('git', ['rev-list', '--first-parent', '-n', String(opts.lookback), opts.base], cwd);
		if (rev.status === 0) {
			const list = rev.stdout.split(/\r?\n/).map((s) => s.trim()).filter((s) => /^[0-9a-f]{40}$/i.test(s));
			if (list.length > 0) candidates = list;
		}
	}

	// Query completed successful main push runs.
	const listArgs = [
		'run', 'list',
		'--repo', opts.repo,
		'--workflow', 'ci.yml',
		'--branch', 'main',
		'--event', 'push',
		'--status', 'success',
		'--limit', '100',
		'--json', 'databaseId,headSha,event,headBranch',
	];
	if (opts.mode === 'selection') {
		listArgs.push('--commit', opts.base);
	}
	const listed = runWithRetry(() => exec('gh', listArgs, cwd), retryCfg);
	if (listed.infra) {
		return {
			code: EXIT_INFRA,
			found: false,
			coldFallback: false,
			fallbackRunners: null,
			runId: '',
			sha: '',
			message: `INFRA: gh run list failed after ${retryCfg.retry} attempts: ${(listed.res?.stderr || listed.res?.stdout || '').trim()}`,
			warnings,
		};
	}
	if (!listed.ok) {
		return finishCold(opts, warnings, `gh run list returned no runs (${(listed.res?.stderr || '').trim() || 'empty'})`);
	}

	let runs;
	try {
		runs = JSON.parse(listed.res.stdout || '[]');
	} catch {
		return {
			code: EXIT_INFRA,
			found: false,
			coldFallback: false,
			fallbackRunners: null,
			runId: '',
			sha: '',
			message: 'INFRA: gh run list returned non-JSON output',
			warnings,
		};
	}
	if (!Array.isArray(runs)) runs = [];

	const mainRuns = runs.filter((r) => r && r.event === 'push' && r.headBranch === 'main' && typeof r.headSha === 'string' && r.databaseId);

	for (const ancSha of candidates) {
		const matching = mainRuns.filter((r) => r.headSha.toLowerCase() === ancSha.toLowerCase());
		for (const run of matching) {
			const runId = String(run.databaseId);
			// Verify artifact name == "test-map" and expired == false before downloading.
			const artRes = runWithRetry(
				() => exec('gh', ['api', `repos/${opts.repo}/actions/runs/${runId}/artifacts`], cwd),
				retryCfg,
			);
			if (artRes.infra) {
				return {
					code: EXIT_INFRA,
					found: false,
					coldFallback: false,
					fallbackRunners: null,
					runId,
					sha: ancSha,
					message: `INFRA: failed listing artifacts for run ${runId}: ${(artRes.res?.stderr || artRes.res?.stdout || '').trim()}`,
					warnings,
				};
			}
			if (!artRes.ok) continue;
			let artDoc;
			try { artDoc = JSON.parse(artRes.res.stdout || '{}'); } catch { continue; }
			const artifacts = Array.isArray(artDoc?.artifacts) ? artDoc.artifacts : [];
			const validArt = artifacts.find((a) => a && a.name === 'test-map' && a.expired === false);
			if (!validArt) continue;

			removeIfExists(outPath);
			fs.mkdirSync(outDir, { recursive: true });
			const dlRes = runWithRetry(
				() => exec('gh', ['run', 'download', runId, '--repo', opts.repo, '--name', 'test-map', '--dir', outDir], cwd),
				retryCfg,
			);
			if (dlRes.infra) {
				removeIfExists(outPath);
				return {
					code: EXIT_INFRA,
					found: false,
					coldFallback: false,
					fallbackRunners: null,
					runId,
					sha: ancSha,
					message: `INFRA: failed downloading test-map for run ${runId}: ${(dlRes.res?.stderr || dlRes.res?.stdout || '').trim()}`,
					warnings,
				};
			}
			if (!dlRes.ok || !fs.existsSync(outPath)) {
				removeIfExists(outPath);
				continue;
			}
			const check = readValidMap(outPath, ancSha);
			if (!check.ok) {
				warnings.push(`ci-map-resolve: rejected run ${runId} (${check.reason})`);
				removeIfExists(outPath);
				continue;
			}
			const result = {
				code: 0,
				found: true,
				coldFallback: false,
				fallbackRunners: null,
				runId,
				sha: ancSha,
				message: `map from main's run: ${runId} (sha ${ancSha.slice(0, 12)}, mode ${opts.mode})`,
				warnings,
			};
			writeOutputs(opts.githubOutput, {
				map_found: 'true',
				map_sha: ancSha,
				run_id: runId,
				cold_fallback: 'false',
				fallback_runners: '',
			});
			return result;
		}
	}

	return finishCold(opts, warnings, `no non-expired test-map found for ${opts.mode} (checked ${candidates.length} commit(s))`);
}

function finishCold(opts, warnings, why) {
	const maxRunners = opts.maxRunners ?? DEFAULT_MAX_RUNNERS;
	const isSizing = opts.mode === 'sizing' && !opts.runId;
	if (isSizing) {
		const shards = maxRunners * 4;
		warnings.push(`::warning::ci-map-resolve: cold/404 test-map (${why}); defaulting to MAX_RUNNERS=${maxRunners} (${shards} shards) until map-merge uploads a fresh map`);
	}
	writeOutputs(opts.githubOutput, {
		map_found: 'false',
		map_sha: '',
		run_id: '',
		cold_fallback: isSizing ? 'true' : 'false',
		fallback_runners: isSizing ? String(maxRunners) : '',
	});
	return {
		code: 0,
		found: false,
		coldFallback: isSizing,
		fallbackRunners: isSizing ? maxRunners : null,
		runId: '',
		sha: '',
		message: isSizing
			? `sizing map from main's run: none (cold fallback MAX_RUNNERS=${maxRunners})`
			: `map from main's run: none`,
		warnings,
	};
}

export function main(args, deps = {}) {
	let opts;
	try {
		opts = parseArgs(args);
	} catch (err) {
		process.stderr.write(`ci-map-resolve: ${err.message}\n`);
		return 2;
	}
	const r = resolveMap(opts, deps);
	for (const w of r.warnings) process.stdout.write(`${w}\n`);
	if (r.code !== 0) {
		process.stderr.write(`ci-map-resolve: ${r.message}\n`);
	} else {
		process.stdout.write(`${r.message}\n`);
	}
	return r.code;
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
	process.exitCode = main(process.argv.slice(2));
}
