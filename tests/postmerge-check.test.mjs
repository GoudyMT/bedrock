// Tests for scripts/postmerge-check.mjs (S1 v2.4.3 live GitHub Actions post-merge CI check).
import { test } from './harness.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import {
	DEFAULT_EVENT,
	DEFAULT_REPO,
	DEFAULT_WORKFLOW_PATH,
	evaluatePostmergeRuns,
	postmergeCheck,
} from '../scripts/postmerge-check.mjs';

const SCRIPT = path.resolve('scripts/postmerge-check.mjs');
const SHA_RED = '2eb02fe370a0fe7307cf8d0a96770eea4c3ce89e';
const SHA_GREEN = '0b36e93e3eeff76b69356175af29e43b70df57c5';

// why: catches postmerge-check accepting CodeQL dynamic runs or red ci.yml runs instead of failing closed
test('evaluatePostmergeRuns requires completed+success ci.yml push run and rejects CodeQL or red runs', () => {
	// Replay of v2.4.2 2eb02fe3: CodeQL dynamic succeeded while real ci.yml push failed.
	const v242Runs = [
		{ id: 51181874513, path: 'dynamic/github-code-scanning/codeql', event: 'dynamic', head_sha: SHA_RED, status: 'completed', conclusion: 'success', run_number: 10 },
		{ id: 51181875821, path: DEFAULT_WORKFLOW_PATH, event: DEFAULT_EVENT, head_sha: SHA_RED, status: 'completed', conclusion: 'failure', run_number: 42 },
	];
	const red = evaluatePostmergeRuns(v242Runs, { sha: SHA_RED });
	assert.equal(red.ok, false);
	assert.match(red.reason, /ci_workflow_not_green:51181875821:completed:failure/);
	assert.equal(red.runId, 51181875821);

	// CodeQL alone with no ci.yml push run must fail closed as missing_required_ci_workflow.
	const codeqlOnly = evaluatePostmergeRuns([v242Runs[0]], { sha: SHA_RED });
	assert.equal(codeqlOnly.ok, false);
	assert.equal(codeqlOnly.reason, 'missing_required_ci_workflow');

	// In-progress ci.yml run fails closed.
	const inProg = evaluatePostmergeRuns([
		{ id: 99, path: DEFAULT_WORKFLOW_PATH, event: DEFAULT_EVENT, head_sha: SHA_GREEN, status: 'in_progress', conclusion: null, run_number: 43 },
	], { sha: SHA_GREEN });
	assert.equal(inProg.ok, false);
	assert.match(inProg.reason, /ci_workflow_not_green:99:in_progress:null/);

	// Pull request event run on the same SHA does not satisfy push check.
	const prOnly = evaluatePostmergeRuns([
		{ id: 100, path: DEFAULT_WORKFLOW_PATH, event: 'pull_request', head_sha: SHA_GREEN, status: 'completed', conclusion: 'success', run_number: 44 },
	], { sha: SHA_GREEN });
	assert.equal(prOnly.ok, false);
	assert.equal(prOnly.reason, 'missing_required_ci_workflow');

	// Runs with missing, empty, or non-string head_sha must never match a target SHA.
	const missingShaRuns = [
		{ id: 101, path: DEFAULT_WORKFLOW_PATH, event: DEFAULT_EVENT, head_sha: '', status: 'completed', conclusion: 'success', run_number: 50 },
		{ id: 102, path: DEFAULT_WORKFLOW_PATH, event: DEFAULT_EVENT, head_sha: null, status: 'completed', conclusion: 'success', run_number: 51 },
		{ id: 103, path: DEFAULT_WORKFLOW_PATH, event: DEFAULT_EVENT, status: 'completed', conclusion: 'success', run_number: 52 },
		{ id: 104, path: DEFAULT_WORKFLOW_PATH, event: DEFAULT_EVENT, head_sha: 12345, status: 'completed', conclusion: 'success', run_number: 53 },
	];
	const noSha = evaluatePostmergeRuns(missingShaRuns, { sha: SHA_GREEN });
	assert.equal(noSha.ok, false);
	assert.equal(noSha.reason, 'missing_required_ci_workflow');

	// Green v2.4.1 ci.yml push run passes; newest run_number wins over older failure.
	const green = evaluatePostmergeRuns([
		{ id: 51039590000, path: DEFAULT_WORKFLOW_PATH, event: DEFAULT_EVENT, head_sha: SHA_GREEN, status: 'completed', conclusion: 'failure', run_number: 40 },
		{ id: 51039593265, path: DEFAULT_WORKFLOW_PATH, event: DEFAULT_EVENT, head_sha: SHA_GREEN, status: 'completed', conclusion: 'success', run_number: 41 },
	], { sha: SHA_GREEN });
	assert.equal(green.ok, true);
	assert.equal(green.runId, 51039593265);
	assert.equal(green.conclusion, 'success');
});

// why: catches postmergeCheck failing open on gh api errors, invalid JSON, or malformed SHA/repo inputs
test('postmergeCheck queries gh api endpoint and fails closed on API error, bad JSON, or invalid inputs', () => {
	const calls = [];
	const okRes = postmergeCheck({
		sha: SHA_GREEN,
		repo: DEFAULT_REPO,
		execGh: (args) => {
			calls.push(args);
			return {
				status: 0,
				stdout: JSON.stringify({
					workflow_runs: [
						{ id: 51039593265, path: DEFAULT_WORKFLOW_PATH, event: DEFAULT_EVENT, head_sha: SHA_GREEN, status: 'completed', conclusion: 'success', run_number: 41 },
					],
				}),
				stderr: '',
			};
		},
	});
	assert.equal(okRes.ok, true);
	assert.equal(okRes.code, 0);
	assert.equal(okRes.runId, 51039593265);
	assert.deepEqual(calls[0], ['api', `repos/${DEFAULT_REPO}/actions/runs?head_sha=${SHA_GREEN}&per_page=100`]);

	const apiErr = postmergeCheck({
		sha: SHA_RED,
		execGh: () => ({ status: 1, stdout: '', stderr: 'HTTP 403 rate limit' }),
	});
	assert.equal(apiErr.ok, false);
	assert.equal(apiErr.code, 1);
	assert.match(apiErr.reason, /gh_api_failed:HTTP 403/);

	const badJson = postmergeCheck({
		sha: SHA_RED,
		execGh: () => ({ status: 0, stdout: '{not json', stderr: '' }),
	});
	assert.equal(badJson.ok, false);
	assert.equal(badJson.code, 1);
	assert.match(badJson.reason, /gh_api_bad_json/);

	const badSha = postmergeCheck({ sha: 'not-a-sha!' });
	assert.equal(badSha.ok, false);
	assert.equal(badSha.code, 2);

	for (const badRepoName of ['bad repo name', 'GoudyMT/..bedrock', '../bedrock', 'GoudyMT/bedrock..']) {
		const badRepo = postmergeCheck({ sha: SHA_GREEN, repo: badRepoName });
		assert.equal(badRepo.ok, false, `must reject repo ${badRepoName}`);
		assert.equal(badRepo.code, 2, `must exit 2 on repo ${badRepoName}`);
	}
});

// why: catches CLI argument validation regressions or non-ASCII/third-party dependency leaks in scripts/postmerge-check.mjs
test('postmerge-check CLI exits 2 on bad usage and script stays pure ASCII with node: imports only', () => {
	const noArgs = spawnSync(process.execPath, [SCRIPT], { encoding: 'utf8' });
	assert.equal(noArgs.status, 2);
	const badSha = spawnSync(process.execPath, [SCRIPT, '--sha', 'xyz'], { encoding: 'utf8' });
	assert.equal(badSha.status, 2);
	const badOpt = spawnSync(process.execPath, [SCRIPT, '--bogus'], { encoding: 'utf8' });
	assert.equal(badOpt.status, 2);

	const src = fs.readFileSync(SCRIPT, 'utf8');
	assert.doesNotMatch(src, /[^\x00-\x7f]/, 'scripts/postmerge-check.mjs must be pure ASCII');
	const imports = [...src.matchAll(/^import\s+.*?from\s+['"]([^'"]+)['"]/gm)].map((m) => m[1]);
	assert.ok(imports.length > 0 && imports.every((i) => i.startsWith('node:')), `only node: imports allowed, found: ${imports.join(', ')}`);
});
