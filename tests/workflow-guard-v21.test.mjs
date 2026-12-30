// v2.6.5 U6: End-to-end contract tests for workflow-guard.yml v2.1, ci.yml PR=main parity, and pr-body.yml.
import { test } from './harness.mjs';
import assert from 'node:assert/strict';
import cp from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

const REPO_ROOT = path.resolve('.');
const CI_YML = path.join(REPO_ROOT, '.github', 'workflows', 'ci.yml');
const WG_YML = path.join(REPO_ROOT, '.github', 'workflows', 'workflow-guard.yml');
const PR_BODY_YML = path.join(REPO_ROOT, '.github', 'workflows', 'pr-body.yml');

// why: guards rule:outward-acts (workflow-guard.yml runner regex, always-on origin/main security-contract-verify, fail-closed bootstrap, and 4-condition carry-over)
test('workflow-guard.yml enforces runner regex, always-on security-contract-verify, fail-closed bootstrap, and 4-condition carry-over', () => {
	const wg = fs.readFileSync(WG_YML, 'utf8');

	// 1. runner regex protects scripts/test-check.mjs and scripts/security-contract-verify.mjs
	const runnerLine = wg.split(/\r?\n/).find((l) => /^\s*runner=/.test(l)) || '';
	assert.ok(runnerLine.length > 0, 'runner regex line must exist');
	assert.match(runnerLine, /scripts\/test-check\\\.mjs/, 'runner regex must protect scripts/test-check.mjs');
	assert.match(runnerLine, /scripts\/security-contract-verify\\\.mjs/, 'runner regex must protect scripts/security-contract-verify.mjs');

	// 2. Always-on origin/main security-contract-verify.mjs with fail-closed bootstrap (never executes PR HEAD copy)
	assert.match(wg, /scripts\/security-contract-verify\.mjs/, 'workflow-guard must invoke origin/main security-contract-verify.mjs');
	assert.match(wg, /--bundle/, 'security-contract-verify must run over fetched bundle');
	assert.doesNotMatch(wg, /node\s+scripts\/security-contract-verify\.mjs/, 'workflow-guard must never execute PR HEAD security-contract-verify.mjs');

	// 3. 4-condition synchronize carry-over: #225-C4 invariants + Events API actor check + --ci-security-hash equality + protected-surface exclusion/allowlist
	assert.match(wg, /issues\/\$PR\/events\?per_page=100/, 'synchronize carry-over must verify labeled actor via Events API');
	assert.match(wg, /--ci-security-hash/, 'synchronize carry-over must compare securityDiffHash via origin/main state-gate.mjs --ci-security-hash');
	assert.match(wg, /sec_hash_before/, 'synchronize carry-over must compute securityDiffHash for BASE..BEFORE');
	assert.match(wg, /sec_hash_head/, 'synchronize carry-over must compute securityDiffHash for BASE..HEAD');
	assert.match(wg, /sec_hash_before.*=.*sec_hash_head/, 'synchronize carry-over must require securityDiffHash equality');
});

// why: catches ci.yml regressions in PR=main --map parity, overlay merge, --budget 360, check_n <= 12, VERSION hotfix decoupling, or base-copy ci-attempt
test('ci.yml enforces PR=main --map parity, overlay merge, single test-check budget 360, check_n <= 12, and hotfix VERSION decoupling', () => {
	const ci = fs.readFileSync(CI_YML, 'utf8');

	// 1. PR unit-tests run with --map and upload test-map-part-* on PRs too
	const unitJob = (ci.split(/^  unit-tests:$/m)[1] || '').split(/^  [A-Za-z0-9_-]+:$/m)[0];
	assert.ok(unitJob.length > 0, 'unit-tests job must exist');
	const uploadStep = (unitJob.split(/- name: Keep the coverage map part\r?\n/)[1] || '').split(/\r?\n      - name: /)[0];
	assert.ok(uploadStep.length > 0, 'Keep the coverage map part step must exist');
	assert.doesNotMatch(uploadStep, /if:\s*github\.event_name != 'pull_request'/, 'map part upload must run on PRs too');

	// 2. map-merge runs on PRs and supports --overlay-base on changed scope
	const mergeJob = (ci.split(/^  map-merge:$/m)[1] || '').split(/^  [A-Za-z0-9_-]+:$/m)[0];
	assert.ok(mergeJob.length > 0, 'map-merge job must exist');
	assert.doesNotMatch(mergeJob, /^\s+if:\s*github\.event_name != 'pull_request'/m, 'map-merge must run on PRs');
	assert.match(mergeJob, /--overlay-base/, 'map-merge must pass --overlay-base for changed-scope PRs');

	// 3. budgetmap loads run's own test-map and budget drops --map-report-only
	const kitJob = (ci.split(/^  kit-tests:$/m)[1] || '').split(/^  [A-Za-z0-9_-]+:$/m)[0];
	assert.ok(kitJob.length > 0, 'kit-tests job must exist');
	assert.doesNotMatch(kitJob, /--map-report-only/, 'ci.yml must remove --map-report-only for PR=main parity');
	assert.match(kitJob, /node "\$A" "\$J" --allow-main-push/, 'ci.yml must keep base-copy ci-attempt with --allow-main-push');

	// 4. test-check uses --budget 360 and check_n <= 12
	assert.match(ci, /--budget 360/, 'test-check must use --budget 360');
	assert.match(ci, /\[ "\$check_n" -le 12 \]/, 'lanes must allow up to 12 test-check slices');

	// 5. VERSION unchanged hotfix decoupling in Build record
	assert.match(ci, /VERSION unchanged: hotfix\/patch PR/, 'Build record must decouple VERSION bump on hotfix/patch PRs');

	// 6. security-contract-verify.mjs passes on the live repo workflows
	const secRes = cp.spawnSync(process.execPath, [path.join(REPO_ROOT, 'scripts', 'security-contract-verify.mjs'), '--root', REPO_ROOT], {
		cwd: REPO_ROOT,
		encoding: 'utf8',
	});
	assert.equal(secRes.status, 0, `security-contract-verify must pass on live repo: ${secRes.stdout}${secRes.stderr}`);
});

// why: guards rule:post-merge-check (pr-body.yml keeps base build-record check and runs a single base-by-default/HEAD-on-edit audit pass)
test('pr-body.yml keeps base build-record check and runs a single base-by-default/HEAD-on-edit audit pass', () => {
	const prBody = fs.readFileSync(PR_BODY_YML, 'utf8');
	assert.match(prBody, /if git diff --quiet "origin\/\$BASE_REF" HEAD -- VERSION; then [^\n]*; else B="\$RUNNER_TEMP\/base\/scripts\/build-record\.mjs"; [^\n]*KIT_RECORD_ROOT=\. node "\$B" body "\$RUNNER_TEMP\/pr-body\.md"; fi/); // pin: 1 (GitHub runs these lines)
	assert.doesNotMatch(prBody, /- name: PR body audit, the PR's own copy/, 'pr-body.yml must run a single authoritative audit pass'); // pin: 1 (GitHub step name)
	assert.match(prBody, /project\/\.claude\/\$A/, 'pr-body.yml must switch to HEAD audit copy when edited');
});
