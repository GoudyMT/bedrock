#!/usr/bin/env node
// Live post-merge CI verification against GitHub Actions API (S1 / v2.4.3).
// Replaces prose-only RESULT.md checks by querying GitHub directly for the required workflow
// (.github/workflows/ci.yml on event "push") on the target commit SHA. Fails closed on red,
// in-progress, missing, wrong-workflow (e.g. CodeQL dynamic), or API errors.
//
// Usage:
//   node scripts/postmerge-check.mjs --sha <commit-sha> [--repo <owner/repo>] [--workflow <path>] [--event <event>] [--json]
// Exit codes:
//   0 = required workflow run on target SHA completed with conclusion "success"
//   1 = failed closed (missing run, non-success conclusion, incomplete run, or API error)
//   2 = invalid CLI arguments
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';

export const DEFAULT_REPO = 'GoudyMT/bedrock';
export const DEFAULT_WORKFLOW_PATH = '.github/workflows/ci.yml';
export const DEFAULT_EVENT = 'push';

const SHA_RE = /^[0-9a-f]{7,40}$/i;
const REPO_RE = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
const USAGE = 'usage: node scripts/postmerge-check.mjs --sha <sha> [--repo <owner/repo>] [--workflow <path>] [--event <event>] [--json]';

/**
 * Evaluate GitHub Actions workflow_runs for a target SHA and required workflow.
 * Pure function: fails closed when no matching run exists or latest matching run is not completed+success.
 */
export function evaluatePostmergeRuns(runs, {
	sha,
	workflowPath = DEFAULT_WORKFLOW_PATH,
	event = DEFAULT_EVENT,
} = {}) {
	const targetSha = String(sha || '').trim().toLowerCase();
	if (!Array.isArray(runs)) {
		return { ok: false, reason: 'invalid_runs_payload', sha: targetSha, workflowPath, event, runId: null, status: null, conclusion: null };
	}
	const matching = runs.filter((r) => {
		if (!r || typeof r !== 'object') return false;
		if (r.path !== workflowPath) return false;
		if (event && r.event !== event) return false;
		if (targetSha) {
			if (typeof r.head_sha !== 'string' || r.head_sha.trim().length === 0) return false;
			const runSha = r.head_sha.trim().toLowerCase();
			if (runSha !== targetSha && !runSha.startsWith(targetSha)) return false;
		}
		return true;
	});
	if (matching.length === 0) {
		return { ok: false, reason: 'missing_required_ci_workflow', sha: targetSha, workflowPath, event, runId: null, status: null, conclusion: null };
	}
	matching.sort((a, b) => (Number(b.run_number || 0) - Number(a.run_number || 0)) || (Number(b.id || 0) - Number(a.id || 0)));
	const latest = matching[0];
	const status = latest.status ?? null;
	const conclusion = latest.conclusion ?? null;
	const runId = latest.id ?? null;
	if (status !== 'completed' || conclusion !== 'success') {
		return {
			ok: false,
			reason: `ci_workflow_not_green:${runId ?? 'unknown'}:${status ?? 'unknown'}:${conclusion ?? 'null'}`,
			sha: targetSha,
			workflowPath,
			event,
			runId,
			status,
			conclusion,
		};
	}
	return { ok: true, reason: 'green', sha: targetSha, workflowPath, event, runId, status, conclusion };
}

function defaultExecGh(args) {
	return spawnSync('gh', args, {
		cwd: path.dirname(process.execPath),
		encoding: 'utf8',
		maxBuffer: 10 * 1024 * 1024,
		shell: false,
	});
}

/**
 * Query live GitHub Actions runs for `sha` via `gh api` and fail closed unless the required workflow passed.
 */
export function postmergeCheck({
	sha,
	repo = DEFAULT_REPO,
	workflowPath = DEFAULT_WORKFLOW_PATH,
	event = DEFAULT_EVENT,
	execGh = defaultExecGh,
} = {}) {
	const targetSha = String(sha || '').trim();
	if (!SHA_RE.test(targetSha)) {
		return { ok: false, code: 2, reason: `invalid_sha:${targetSha}`, sha: targetSha, repo, workflowPath, event, runId: null, status: null, conclusion: null };
	}
	const repoStr = String(repo || '');
	if (!REPO_RE.test(repoStr) || repoStr.includes('..')) {
		return { ok: false, code: 2, reason: `invalid_repo:${repo}`, sha: targetSha, repo, workflowPath, event, runId: null, status: null, conclusion: null };
	}
	const endpoint = `repos/${repo}/actions/runs?head_sha=${encodeURIComponent(targetSha)}&per_page=100`;
	let res;
	try {
		res = execGh(['api', endpoint]);
	} catch (err) {
		return { ok: false, code: 1, reason: `gh_api_exec_error:${err.message}`, sha: targetSha, repo, workflowPath, event, runId: null, status: null, conclusion: null };
	}
	if (!res || res.status !== 0) {
		const msg = String(res?.stderr || res?.error?.message || 'gh api failed').trim().split(/\r?\n/)[0];
		return { ok: false, code: 1, reason: `gh_api_failed:${msg}`, sha: targetSha, repo, workflowPath, event, runId: null, status: null, conclusion: null };
	}
	let parsed;
	try {
		parsed = JSON.parse(String(res.stdout || ''));
	} catch (err) {
		return { ok: false, code: 1, reason: `gh_api_bad_json:${err.message}`, sha: targetSha, repo, workflowPath, event, runId: null, status: null, conclusion: null };
	}
	const verdict = evaluatePostmergeRuns(parsed?.workflow_runs, { sha: targetSha, workflowPath, event });
	return { ...verdict, repo, code: verdict.ok ? 0 : 1 };
}

function parseCli(argv) {
	const opts = {
		sha: '',
		repo: DEFAULT_REPO,
		workflowPath: DEFAULT_WORKFLOW_PATH,
		event: DEFAULT_EVENT,
		json: false,
	};
	for (let i = 0; i < argv.length; i++) {
		const a = argv[i];
		if (a === '--json') {
			opts.json = true;
		} else if (a === '--sha' || a === '--repo' || a === '--workflow' || a === '--event') {
			const v = argv[++i];
			if (!v || v.startsWith('--')) throw new Error(USAGE);
			if (a === '--sha') opts.sha = v;
			else if (a === '--repo') opts.repo = v;
			else if (a === '--workflow') opts.workflowPath = v;
			else if (a === '--event') opts.event = v;
		} else {
			throw new Error(`unknown option: ${a}`);
		}
	}
	if (!opts.sha) throw new Error(USAGE);
	return opts;
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
	let opts;
	try {
		opts = parseCli(process.argv.slice(2));
	} catch (err) {
		process.stderr.write(`postmerge-check: ${err.message}\n`);
		process.exit(2);
	}
	const result = postmergeCheck(opts);
	if (opts.json) {
		process.stdout.write(`${JSON.stringify(result)}\n`);
	} else if (result.ok) {
		process.stdout.write(`postmerge-check: PASS sha=${result.sha} workflow=${result.workflowPath} run=${result.runId} conclusion=${result.conclusion}\n`);
	} else {
		process.stderr.write(`postmerge-check: FAIL sha=${result.sha} workflow=${result.workflowPath} reason=${result.reason}\n`);
	}
	process.exit(result.code);
}
