// U19 (K381): scripts/ci-audit.mjs reads run and job JSON (--runs <file> --jobs <file> [--pr-target 90]) and prints a table
// plus a last line `ci-audit-json: {...}`; these tests spawn it on the fixtures in tests/fixtures/ci-audit/ and assert on
// that line. A missing script fails each test on the exit-status assertion.
import { test } from './harness.mjs';
import assert from 'node:assert/strict';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

const SCRIPT = path.resolve('scripts/ci-audit.mjs');
const FX = path.resolve('tests/fixtures/ci-audit');

function audit(kind, extra = []) {
	return auditRaw(kind, extra).out;
}

function auditRaw(kind, extra = []) {
	const r = spawnSync(process.execPath, [SCRIPT, '--runs', path.join(FX, `runs-${kind}.json`), '--jobs', path.join(FX, `jobs-${kind}.json`), ...extra], { encoding: 'utf8' });
	assert.equal(r.status, 0, `ci-audit exited ${r.status}: ${(r.stderr || '').slice(0, 300)}`);
	const line = r.stdout.split(/\r?\n/).filter((l) => l.startsWith('ci-audit-json: ')).pop();
	assert.ok(line, 'stdout has no ci-audit-json line');
	return { out: JSON.parse(line.slice('ci-audit-json: '.length)), stdout: r.stdout };
}

// why: catches a job's waiting, setup or running time at p50 or p95 coming out wrong (K381 S1)
test('fixture jobs give waiting, setup and running at p50 and p95 per job', () => {
	const { out, stdout } = auditRaw('times');
	// the table prints the pattern lists it used: a setup pattern and a cause pattern
	assert.match(stdout, /checkout/i, 'setup pattern list printed');
	assert.match(stdout, /time budget/i, 'cause pattern list printed');
	const j = out.jobs;
	assert.deepEqual(j['kit-tests'].waiting, { p50: 20, p95: 30 });
	assert.deepEqual(j['kit-tests'].setup, { p50: 6, p95: 7 });
	assert.deepEqual(j['kit-tests'].running, { p50: 80, p95: 100 });
	assert.equal(j['kit-tests'].measured, 3);
	assert.equal(j['kit-tests'].notMeasured, 0);
	assert.deepEqual(j.lint.waiting, { p50: 2, p95: 3 });
	assert.deepEqual(j.lint.setup, { p50: 4, p95: 4 });
	assert.deepEqual(j.lint.running, { p50: 20, p95: 30 });
});

// why: catches the time to the required check measured from the wrong start or end (K381 S2)
test('the time to the required check runs from run start to kit-tests done', () => {
	// run start to kit-tests completed_at: 75, 106, 137 s; lint finishing earlier must not matter
	const t = audit('times');
	assert.deepEqual(t.toRequired, { p50: 106, p95: 137 });
	// merge-path time is the same series, reported against the 90 s PR target
	assert.deepEqual(t.mergePath, { targetS: 90, p50: 106, p95: 137 });
	// the run start is run_started_at (runs 11 and 12 were created long before they started), not created_at
	assert.deepEqual(audit('retry').toRequired, { p50: 30, p95: 30 });
});

// why: catches a run with attempt above 1 missing from the retried list (K381 S3)
test('a run with attempt above 1 is listed', () => {
	const retried = audit('retry').retried.map(String).sort();
	assert.deepEqual(retried, ['11', '12']);
});

// why: catches a job with no steps or no start time counted as 0 seconds (K381 S4)
test('a job with no steps or no start time is counted as not measured, never as 0', () => {
	const j = audit('unmeasured').jobs;
	for (const name of ['a', 'b']) {
		assert.equal(j[name].measured, 1, `${name} measured`);
		assert.equal(j[name].notMeasured, 1, `${name} notMeasured`);
		// one real sample only: a 0 counted in would drag p50 down to 0
		assert.deepEqual(j[name].running, { p50: 60, p95: 60 }, `${name} running`);
		assert.deepEqual(j[name].setup, { p50: 2, p95: 2 }, `${name} setup`);
		assert.deepEqual(j[name].waiting, { p50: 5, p95: 5 }, `${name} waiting`);
	}
});

// why: catches a red run given the wrong cause class or minutes to the next push (K381 CIFP)
test('fixture red runs give the right cause class and the minutes from red to the next push', () => {
	const out = audit('reds');
	const by = Object.fromEntries(out.reds.map((r) => [String(r.run), r]));
	const want = { 31: 'style or record', 32: 'code', 34: 'timing', 35: 'infra', 38: 'owed', 39: 'fails-first', 40: 'CI bug', 41: 'infra',
		42: 'CI bug', // a failed Set up job step is a setup-pattern step
		43: 'infra', // run conclusion timed_out
		44: 'style or record', 45: 'style or record', 46: 'style or record', 47: 'style or record', 48: 'style or record', 49: 'style or record', // secret, build record, scrub, words, link, map
		50: 'style or record', // two failed steps (Check names, then Run tests): the first one decides
	};
	assert.deepEqual(Object.keys(by).sort(), Object.keys(want).sort(), 'only red runs are listed');
	for (const [id, cause] of Object.entries(want)) assert.equal(by[id].cause, cause, `run ${id} cause`);
	assert.equal(by[31].minutesToNextPush, 12);
	assert.equal(by[32].minutesToNextPush, 5);
	// a rerun on the same head_sha is not a next push: 35 goes to run 37 (head F) at 9 min, not run 36
	assert.equal(by[35].minutesToNextPush, 9);
	assert.ok(by[34].minutesToNextPush == null, 'no later push on that branch: no minutes');
	// merge-path time is reported against the PR target: 90 s by default, --pr-target overrides
	assert.equal(out.mergePath.targetS, 90);
	assert.equal(audit('reds', ['--pr-target', '45']).mergePath.targetS, 45);
});

// why: catches ci-audit with control characters before isSetup and a zero-step failed job (U5 sanitized)
test('ci-audit with control characters before isSetup and a zero-step failed job', async () => {
	const fs = await import('node:fs');
	const kitTemp = (await import('../project/.claude/kit-temp.cjs')).default;
	kitTemp.sessionRoot();
	const dir = kitTemp.makeTemp('ci-audit-ctl-');
	const run = (id) => ({ id, head_branch: 'b', head_sha: `s${id}`, status: 'completed', conclusion: 'failure', run_attempt: 1, created_at: '2026-01-01T00:00:00Z', run_started_at: '2026-01-01T00:00:00Z', updated_at: '2026-01-01T00:01:00Z' });
	const job = (steps) => ({ name: 'unit-tests', status: 'completed', conclusion: 'failure', created_at: '2026-01-01T00:00:00Z', started_at: '2026-01-01T00:00:05Z', completed_at: '2026-01-01T00:01:00Z', steps });
	const at = { started_at: '2026-01-01T00:00:05Z', completed_at: '2026-01-01T00:00:10Z' };
	fs.writeFileSync(path.join(dir, 'runs.json'), JSON.stringify([run(1), run(2)]));
	fs.writeFileSync(path.join(dir, 'jobs.json'), JSON.stringify({
		1: { jobs: [job([{ name: '\u001b[0mSet up\u0000 job', conclusion: 'failure', ...at }])] },
		2: { jobs: [job([])] },
	}));
	const r = spawnSync(process.execPath, [SCRIPT, '--runs', path.join(dir, 'runs.json'), '--jobs', path.join(dir, 'jobs.json')], { encoding: 'utf8' });
	assert.equal(r.status, 0, (r.stderr || '').slice(0, 300));
	const json = JSON.parse(r.stdout.split(/\r?\n/).filter((l) => l.startsWith('ci-audit-json: ')).pop().slice('ci-audit-json: '.length));
	const by = Object.fromEntries(json.reds.map((x) => [String(x.run), x]));
	assert.equal(by[1].cause, 'CI bug');
	const table = r.stdout.split(/\r?\n/).filter((l) => !l.startsWith('ci-audit-json: '));
	assert.ok(!table.some((l) => /[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/.test(l)), 'a control character reached the table');
	assert.equal(by[2].cause, 'infra');
	assert.equal(by[2].failedJob, 'unit-tests');
	assert.ok(table.some((l) => l.startsWith('  run 2  infra  ') && l.includes('no failed step') && l.includes('unit-tests')), `the zero-step table line: ${table.join('\n')}`);
	// Each condition of the zero-step branch, flipped alone: a failed step elsewhere in the run, a cancelled job, and a
	// failed job whose steps all passed. Each flip must leave the zero-step job unnamed.
	const flip = (name, jobsOfRun) => {
		fs.writeFileSync(path.join(dir, `runs-${name}.json`), JSON.stringify([run(1)]));
		fs.writeFileSync(path.join(dir, `jobs-${name}.json`), JSON.stringify({ 1: { jobs: jobsOfRun } }));
		const p = spawnSync(process.execPath, [SCRIPT, '--runs', path.join(dir, `runs-${name}.json`), '--jobs', path.join(dir, `jobs-${name}.json`)], { encoding: 'utf8' });
		assert.equal(p.status, 0, (p.stderr || '').slice(0, 300));
		return { red: JSON.parse(p.stdout.split(/\r?\n/).filter((l) => l.startsWith('ci-audit-json: ')).pop().slice('ci-audit-json: '.length)).reds[0], table: p.stdout };
	};
	const failedStep = { name: 'Every test', conclusion: 'failure', ...at };
	const elsewhere = flip('elsewhere', [job([]), { ...job([failedStep]), name: 'lanes' }]);
	assert.equal(elsewhere.red.failedJob, null, 'condition 1 flipped (a failed step elsewhere in the run): the zero-step job must not be named');
	assert.equal(elsewhere.red.failedStep, 'Every test');
	assert.ok(!elsewhere.table.includes('no failed step (job'), 'condition 1 flipped: the zero-step table text printed for a run with a failed step');
	const cancelled = flip('cancelled', [{ ...job([]), conclusion: 'cancelled' }]);
	assert.equal(cancelled.red.failedJob, null, 'condition 2 flipped (the job is cancelled, not failed): a cancelled job with no steps must not be named');
	const passedSteps = flip('passed', [job([{ name: 'Every test', conclusion: 'success', ...at }])]);
	assert.equal(passedSteps.red.failedJob, null, 'condition 3 flipped (the job has steps): a failed job whose steps all passed must not be named');
	assert.equal(passedSteps.red.failedStep, null, 'condition 3 flipped: a run with no failed step must read as no failed step');
});

// why: catches ci-audit with a control character in a job name and a null step entry (U5 the)
test('ci-audit with a control character in a job name and a null step entry', async () => {
	const fs = await import('node:fs');
	const kitTemp = (await import('../project/.claude/kit-temp.cjs')).default;
	kitTemp.sessionRoot();
	const dir = kitTemp.makeTemp('ci-audit-null-');
	fs.writeFileSync(path.join(dir, 'runs.json'), JSON.stringify([{ id: 1, head_branch: 'b', head_sha: 's1', status: 'completed', conclusion: 'success', run_attempt: 1, created_at: '2026-01-01T00:00:00Z', run_started_at: '2026-01-01T00:00:00Z', updated_at: '2026-01-01T00:01:00Z' }]));
	fs.writeFileSync(path.join(dir, 'jobs.json'), JSON.stringify({ 1: { jobs: [{ name: `lint\u001b[31m${String.fromCharCode(0x85)}`, status: 'completed', conclusion: 'success', created_at: '2026-01-01T00:00:00Z', started_at: '2026-01-01T00:00:05Z', completed_at: '2026-01-01T00:01:00Z', steps: [null, { name: 'Checkout', conclusion: 'success', started_at: '2026-01-01T00:00:05Z', completed_at: '2026-01-01T00:00:10Z' }] }] } }));
	const r = spawnSync(process.execPath, [SCRIPT, '--runs', path.join(dir, 'runs.json'), '--jobs', path.join(dir, 'jobs.json')], { encoding: 'utf8' });
	assert.equal(r.status, 0, (r.stderr || '').slice(0, 300));
	assert.ok(!r.stdout.split(/\r?\n/).some((l) => l.includes('\u001b')), 'an ESC byte reached the stdout table');
	const json = JSON.parse(r.stdout.split(/\r?\n/).filter((l) => l.startsWith('ci-audit-json: ')).pop().slice('ci-audit-json: '.length));
	assert.deepEqual(Object.keys(json.jobs), ['lint'], 'the whole ANSI sequence is stripped from a job name');
});

// why: catches missing test_flake classification or broken line-scoped TAP YAML extraction before clean() (U6 #221-P9)
test('ci-audit classifies test_flake and extracts line-scoped TAP YAML from --attempts and --logs', async () => {
	const fs = await import('node:fs');
	const kitTemp = (await import('../project/.claude/kit-temp.cjs')).default;
	kitTemp.sessionRoot();
	const dir = kitTemp.makeTemp('ci-audit-flake-tap-');
	const at = { started_at: '2026-12-24T00:00:05Z', completed_at: '2026-12-24T00:05:50Z' };
	const runs = [
		{ id: 51684169324, head_branch: 'main', head_sha: '2e64c4fe', event: 'push', status: 'completed', conclusion: 'success', run_attempt: 2, created_at: '2026-12-24T00:00:00Z', run_started_at: '2026-12-24T00:00:00Z', updated_at: '2026-12-24T00:10:00Z' },
		{ id: 47731522565, head_branch: 'main', head_sha: 'e39f685d', event: 'push', status: 'completed', conclusion: 'success', run_attempt: 2, created_at: '2026-12-07T00:00:00Z', run_started_at: '2026-12-07T00:00:00Z', updated_at: '2026-12-07T00:10:00Z' },
	];
	const jobs = {
		51684169324: { jobs: [{ id: 159771476619, name: 'slow-tests', status: 'completed', conclusion: 'success', created_at: '2026-12-24T00:06:00Z', started_at: '2026-12-24T00:06:05Z', completed_at: '2026-12-24T00:07:04Z', steps: [{ name: 'Run slow tests', conclusion: 'success', ...at }] }] },
		47731522565: { jobs: [{ id: 146341999999, name: 'unit-tests (1)', status: 'completed', conclusion: 'success', created_at: '2026-12-07T00:06:00Z', started_at: '2026-12-07T00:06:05Z', completed_at: '2026-12-07T00:07:00Z', steps: [{ name: 'Every test', conclusion: 'success', ...at }] }] },
	};
	const attempts = {
		51684169324: {
			1: { jobs: [{ id: 159766701275, name: 'slow-tests', status: 'completed', conclusion: 'failure', created_at: '2026-12-24T00:00:00Z', started_at: '2026-12-24T00:00:05Z', completed_at: '2026-12-24T00:05:50Z', steps: [{ name: 'Run slow tests', conclusion: 'failure', ...at }] }] },
			2: jobs[51684169324],
		},
		47731522565: {
			1: { jobs: [{ id: 146341861967, name: 'unit-tests (1)', status: 'completed', conclusion: 'failure', created_at: '2026-12-07T00:00:00Z', started_at: '2026-12-07T00:00:05Z', completed_at: '2026-12-07T00:01:00Z', steps: [{ name: 'Every test', conclusion: 'failure', ...at }] }] },
			2: jobs[47731522565],
		},
	};
	const logs = {
		159766701275: [
			'2026-12-24T00:00:10.1234567Z \u001b[31m# Subtest: tests/slow/ci-install-check.test.mjs\u001b[0m',
			'2026-12-24T00:05:49.0000000Z     not ok 1 - ci-install-check passes',
			'2026-12-24T00:05:49.0000001Z       ---',
			'2026-12-24T00:05:49.0000002Z       duration_ms: 342620',
			"2026-12-24T00:05:49.0000003Z       type: 'test'",
			"2026-12-24T00:05:49.0000004Z       location: 'file:///" + "home/runner/work/bedrock/bedrock/tests/slow/ci-install-check.test.mjs:38:1'",
			"2026-12-24T00:05:49.0000005Z       failureType: 'testCodeFailure'",
			'2026-12-24T00:05:49.0000006Z       ...',
			'2026-12-24T00:05:49.0000007Z not ok 1 - tests/slow/ci-install-check.test.mjs',
			'2026-12-24T00:05:49.0000008Z   ---',
			'2026-12-24T00:05:49.0000009Z   duration_ms: 342700',
			"2026-12-24T00:05:49.0000010Z   location: 'file:///" + "home/runner/work/bedrock/bedrock/tests/slow/ci-install-check.test.mjs:1:1'",
			"2026-12-24T00:05:49.0000011Z   failureType: 'subtestsFailed'",
			'2026-12-24T00:05:49.0000012Z   ...',
		].join('\n'),
		146341861967: [
			'2026-12-07T00:00:50.0000000Z not ok 4 - guard prompts stay bounded',
			'2026-12-07T00:00:50.0000001Z   ---',
			'2026-12-07T00:00:50.0000002Z   duration_ms: 6042',
			"2026-12-07T00:00:50.0000003Z   location: '/" + "home/runner/work/bedrock/bedrock/tests/guard-prompts.test.mjs:106:5'",
			"2026-12-07T00:00:50.0000004Z   failureType: 'testCodeFailure'",
			'2026-12-07T00:00:50.0000005Z   ...',
		].join('\n'),
	};
	fs.writeFileSync(path.join(dir, 'runs.json'), JSON.stringify(runs));
	fs.writeFileSync(path.join(dir, 'jobs.json'), JSON.stringify(jobs));
	fs.writeFileSync(path.join(dir, 'attempts.json'), JSON.stringify(attempts));
	fs.writeFileSync(path.join(dir, 'logs.json'), JSON.stringify(logs));
	const r = spawnSync(process.execPath, [
		SCRIPT,
		'--runs', path.join(dir, 'runs.json'),
		'--jobs', path.join(dir, 'jobs.json'),
		'--attempts', path.join(dir, 'attempts.json'),
		'--logs', path.join(dir, 'logs.json'),
	], { encoding: 'utf8' });
	assert.equal(r.status, 0, (r.stderr || '').slice(0, 300));
	const json = JSON.parse(r.stdout.split(/\r?\n/).filter((l) => l.startsWith('ci-audit-json: ')).pop().slice('ci-audit-json: '.length));
	assert.ok(json.flakes, 'ci-audit-json must emit flakes');
	assert.equal(json.flakes.summary.test_flake, 2);
	const bySha = Object.fromEntries(json.flakes.items.map((x) => [x.sha, x]));
	assert.equal(bySha['2e64c4fe'].classification, 'test_flake');
	assert.deepEqual(bySha['2e64c4fe'].flakyJobs[0].tests, [
		{ testName: 'ci-install-check passes', durationMs: 342620, location: 'tests/slow/ci-install-check.test.mjs:38' },
	]);
	assert.equal(bySha['e39f685d'].classification, 'test_flake');
	assert.deepEqual(bySha['e39f685d'].flakyJobs[0].tests, [
		{ testName: 'guard prompts stay bounded', durationMs: 6042, location: 'tests/guard-prompts.test.mjs:106' },
	]);
});

// why: catches post_merge_static_flip or pr_base_moved misclassified as test_flake (U6 #221-P9)
test('ci-audit classifies post_merge_static_flip and pr_base_moved without false test_flake', async () => {
	const fs = await import('node:fs');
	const kitTemp = (await import('../project/.claude/kit-temp.cjs')).default;
	kitTemp.sessionRoot();
	const dir = kitTemp.makeTemp('ci-audit-fp-traps-');
	const at = { started_at: '2026-12-24T00:00:05Z', completed_at: '2026-12-24T00:00:20Z' };
	const runs = [
		// post_merge_static_flip: same head_sha dac95333, PR passed static then push failed Build record
		{ id: 101, head_branch: 'feat/x', head_sha: 'dac95333', event: 'pull_request', status: 'completed', conclusion: 'success', run_attempt: 1, created_at: '2026-12-24T00:00:00Z', run_started_at: '2026-12-24T00:00:00Z', updated_at: '2026-12-24T00:01:00Z' },
		{ id: 102, head_branch: 'main', head_sha: 'dac95333', event: 'push', status: 'completed', conclusion: 'failure', run_attempt: 1, created_at: '2026-12-24T00:02:00Z', run_started_at: '2026-12-24T00:02:00Z', updated_at: '2026-12-24T00:03:00Z' },
		// pr_base_moved via base_sha
		{ id: 201, head_branch: 'feat/y', head_sha: 'base1111', event: 'pull_request', base_sha: 'main-old', status: 'completed', conclusion: 'failure', run_attempt: 1, created_at: '2026-12-24T01:00:00Z', run_started_at: '2026-12-24T01:00:00Z', updated_at: '2026-12-24T01:01:00Z' },
		{ id: 202, head_branch: 'feat/y', head_sha: 'base1111', event: 'pull_request', base_sha: 'main-new', status: 'completed', conclusion: 'success', run_attempt: 1, created_at: '2026-12-24T01:05:00Z', run_started_at: '2026-12-24T01:05:00Z', updated_at: '2026-12-24T01:06:00Z' },
		// pr_base_moved via merge_commit_sha
		{ id: 301, head_branch: 'feat/z', head_sha: 'merge222', event: 'pull_request', merge_commit_sha: 'mc-old', status: 'completed', conclusion: 'failure', run_attempt: 1, created_at: '2026-12-24T02:00:00Z', run_started_at: '2026-12-24T02:00:00Z', updated_at: '2026-12-24T02:01:00Z' },
		{ id: 302, head_branch: 'feat/z', head_sha: 'merge222', event: 'pull_request', merge_commit_sha: 'mc-new', status: 'completed', conclusion: 'success', run_attempt: 1, created_at: '2026-12-24T02:05:00Z', run_started_at: '2026-12-24T02:05:00Z', updated_at: '2026-12-24T02:06:00Z' },
	];
	const jobs = {
		101: { jobs: [{ id: 1, name: 'static', status: 'completed', conclusion: 'success', created_at: '2026-12-24T00:00:00Z', started_at: '2026-12-24T00:00:05Z', completed_at: '2026-12-24T00:00:20Z', steps: [{ name: 'Build record', conclusion: 'success', ...at }] }] },
		102: { jobs: [{ id: 2, name: 'static', status: 'completed', conclusion: 'failure', created_at: '2026-12-24T00:02:00Z', started_at: '2026-12-24T00:02:05Z', completed_at: '2026-12-24T00:02:20Z', steps: [{ name: 'Build record', conclusion: 'failure', ...at }] }] },
		201: { jobs: [{ id: 3, name: 'unit-tests (1)', status: 'completed', conclusion: 'failure', created_at: '2026-12-24T01:00:00Z', started_at: '2026-12-24T01:00:05Z', completed_at: '2026-12-24T01:00:20Z', steps: [{ name: 'Every test', conclusion: 'failure', ...at }] }] },
		202: { jobs: [{ id: 4, name: 'unit-tests (1)', status: 'completed', conclusion: 'success', created_at: '2026-12-24T01:05:00Z', started_at: '2026-12-24T01:05:05Z', completed_at: '2026-12-24T01:05:20Z', steps: [{ name: 'Every test', conclusion: 'success', ...at }] }] },
		301: { jobs: [{ id: 5, name: 'unit-tests (1)', status: 'completed', conclusion: 'failure', created_at: '2026-12-24T02:00:00Z', started_at: '2026-12-24T02:00:05Z', completed_at: '2026-12-24T02:00:20Z', steps: [{ name: 'Every test', conclusion: 'failure', ...at }] }] },
		302: { jobs: [{ id: 6, name: 'unit-tests (1)', status: 'completed', conclusion: 'success', created_at: '2026-12-24T02:05:00Z', started_at: '2026-12-24T02:05:05Z', completed_at: '2026-12-24T02:05:20Z', steps: [{ name: 'Every test', conclusion: 'success', ...at }] }] },
	};
	fs.writeFileSync(path.join(dir, 'runs.json'), JSON.stringify(runs));
	fs.writeFileSync(path.join(dir, 'jobs.json'), JSON.stringify(jobs));
	const r = spawnSync(process.execPath, [SCRIPT, '--runs', path.join(dir, 'runs.json'), '--jobs', path.join(dir, 'jobs.json')], { encoding: 'utf8' });
	assert.equal(r.status, 0, (r.stderr || '').slice(0, 300));
	const json = JSON.parse(r.stdout.split(/\r?\n/).filter((l) => l.startsWith('ci-audit-json: ')).pop().slice('ci-audit-json: '.length));
	assert.ok(json.flakes, 'ci-audit-json must emit flakes');
	assert.equal(json.flakes.summary.test_flake, 0, 'false-positive traps must never count as test_flake');
	assert.equal(json.flakes.summary.post_merge_static_flip, 1);
	assert.equal(json.flakes.summary.pr_base_moved, 2);
	const bySha = Object.fromEntries(json.flakes.items.map((x) => [x.sha, x]));
	assert.equal(bySha.dac95333.classification, 'post_merge_static_flip');
	assert.equal(bySha.base1111.classification, 'pr_base_moved');
	assert.equal(bySha.merge222.classification, 'pr_base_moved');
});

// why: catches deterministic_failure dropped or masked when co-failing alongside test_flake (U6 #221-P9)
test('ci-audit classifies deterministic_failure and preserves co-failures alongside test_flake', async () => {
	const fs = await import('node:fs');
	const kitTemp = (await import('../project/.claude/kit-temp.cjs')).default;
	kitTemp.sessionRoot();
	const dir = kitTemp.makeTemp('ci-audit-det-');
	const at = { started_at: '2026-12-24T00:00:05Z', completed_at: '2026-12-24T00:00:20Z' };
	const runs = [
		{ id: 51181875821, head_branch: 'main', head_sha: '2eb02fe3', event: 'push', status: 'completed', conclusion: 'failure', run_attempt: 2, created_at: '2026-12-24T00:00:00Z', run_started_at: '2026-12-24T00:00:00Z', updated_at: '2026-12-24T00:02:00Z' },
		{ id: 51181875822, head_branch: 'main', head_sha: 'cofail99', event: 'push', status: 'completed', conclusion: 'failure', run_attempt: 2, created_at: '2026-12-24T01:00:00Z', run_started_at: '2026-12-24T01:00:00Z', updated_at: '2026-12-24T01:02:00Z' },
	];
	const job = (id, name, conclusion, stepName) => ({
		id, name, status: 'completed', conclusion,
		created_at: '2026-12-24T00:00:00Z', started_at: '2026-12-24T00:00:05Z', completed_at: '2026-12-24T00:00:20Z',
		steps: [{ name: stepName, conclusion, ...at }],
	});
	const jobs = {
		51181875821: { jobs: [job(12, 'static', 'failure', 'Tag parity')] },
		51181875822: { jobs: [job(23, 'unit-tests (1)', 'success', 'Every test'), job(24, 'unit-tests (2)', 'failure', 'Every test')] },
	};
	const attempts = {
		51181875821: {
			1: { jobs: [job(11, 'static', 'failure', 'Tag parity')] },
			2: jobs[51181875821],
		},
		51181875822: {
			1: { jobs: [job(21, 'unit-tests (1)', 'failure', 'Every test'), job(22, 'unit-tests (2)', 'failure', 'Every test')] },
			2: jobs[51181875822],
		},
	};
	fs.writeFileSync(path.join(dir, 'runs.json'), JSON.stringify(runs));
	fs.writeFileSync(path.join(dir, 'jobs.json'), JSON.stringify(jobs));
	fs.writeFileSync(path.join(dir, 'attempts.json'), JSON.stringify(attempts));
	const r = spawnSync(process.execPath, [SCRIPT, '--runs', path.join(dir, 'runs.json'), '--jobs', path.join(dir, 'jobs.json'), '--attempts', path.join(dir, 'attempts.json')], { encoding: 'utf8' });
	assert.equal(r.status, 0, (r.stderr || '').slice(0, 300));
	const json = JSON.parse(r.stdout.split(/\r?\n/).filter((l) => l.startsWith('ci-audit-json: ')).pop().slice('ci-audit-json: '.length));
	assert.equal(json.flakes.summary.deterministic_failure, 2);
	assert.equal(json.flakes.summary.test_flake, 1);
	const bySha = Object.fromEntries(json.flakes.items.map((x) => [x.sha, x]));
	assert.equal(bySha['2eb02fe3'].classification, 'deterministic_failure');
	assert.deepEqual(bySha['2eb02fe3'].deterministicJobs.map((j) => j.job), ['static']);
	assert.equal(bySha.cofail99.classification, 'test_flake');
	assert.ok(bySha.cofail99.classifications.includes('test_flake'), 'co-failure item includes test_flake');
	assert.ok(bySha.cofail99.classifications.includes('deterministic_failure'), 'co-failure item preserves deterministic_failure');
	assert.deepEqual(bySha.cofail99.flakyJobs.map((j) => j.job), ['unit-tests (1)']);
	assert.deepEqual(bySha.cofail99.deterministicJobs.map((j) => j.job), ['unit-tests (2)']);
});

// why: catches infra_or_setup_flake, cancelled, or clean runs misclassified (U6 #221-P9)
test('ci-audit classifies infra_or_setup_flake, cancelled, and clean runs', async () => {
	const fs = await import('node:fs');
	const kitTemp = (await import('../project/.claude/kit-temp.cjs')).default;
	kitTemp.sessionRoot();
	const dir = kitTemp.makeTemp('ci-audit-classes-');
	const at = { started_at: '2026-12-24T00:00:05Z', completed_at: '2026-12-24T00:00:20Z' };
	const runs = [
		{ id: 401, head_branch: 'main', head_sha: 'setup111', event: 'push', status: 'completed', conclusion: 'success', run_attempt: 2, created_at: '2026-12-24T00:00:00Z', run_started_at: '2026-12-24T00:00:00Z', updated_at: '2026-12-24T00:02:00Z' },
		{ id: 402, head_branch: 'main', head_sha: 'infra222', event: 'push', status: 'completed', conclusion: 'success', run_attempt: 2, created_at: '2026-12-24T01:00:00Z', run_started_at: '2026-12-24T01:00:00Z', updated_at: '2026-12-24T01:02:00Z' },
		{ id: 403, head_branch: 'main', head_sha: 'canc3333', event: 'push', status: 'completed', conclusion: 'cancelled', run_attempt: 1, created_at: '2026-12-24T02:00:00Z', run_started_at: '2026-12-24T02:00:00Z', updated_at: '2026-12-24T02:02:00Z' },
		{ id: 404, head_branch: 'main', head_sha: 'clean444', event: 'push', status: 'completed', conclusion: 'success', run_attempt: 1, created_at: '2026-12-24T03:00:00Z', run_started_at: '2026-12-24T03:00:00Z', updated_at: '2026-12-24T03:02:00Z' },
	];
	const job = (id, name, conclusion, steps) => ({
		id, name, status: 'completed', conclusion,
		created_at: '2026-12-24T00:00:00Z', started_at: '2026-12-24T00:00:05Z', completed_at: '2026-12-24T00:00:20Z', steps,
	});
	const jobs = {
		401: { jobs: [job(2, 'unit-tests (1)', 'success', [{ name: 'Set up job', conclusion: 'success', ...at }, { name: 'Every test', conclusion: 'success', ...at }])] },
		402: { jobs: [job(4, 'unit-tests (1)', 'success', [{ name: 'Every test', conclusion: 'success', ...at }])] },
		403: { jobs: [job(5, 'unit-tests (1)', 'cancelled', [])] },
		404: { jobs: [job(6, 'unit-tests (1)', 'success', [{ name: 'Every test', conclusion: 'success', ...at }])] },
	};
	const attempts = {
		401: {
			1: { jobs: [job(1, 'unit-tests (1)', 'failure', [{ name: 'Checkout', conclusion: 'failure', ...at }])] },
			2: jobs[401],
		},
		402: {
			1: { jobs: [job(3, 'unit-tests (1)', 'failure', [])] },
			2: jobs[402],
		},
	};
	fs.writeFileSync(path.join(dir, 'runs.json'), JSON.stringify(runs));
	fs.writeFileSync(path.join(dir, 'jobs.json'), JSON.stringify(jobs));
	fs.writeFileSync(path.join(dir, 'attempts.json'), JSON.stringify(attempts));
	const r = spawnSync(process.execPath, [SCRIPT, '--runs', path.join(dir, 'runs.json'), '--jobs', path.join(dir, 'jobs.json'), '--attempts', path.join(dir, 'attempts.json')], { encoding: 'utf8' });
	assert.equal(r.status, 0, (r.stderr || '').slice(0, 300));
	const json = JSON.parse(r.stdout.split(/\r?\n/).filter((l) => l.startsWith('ci-audit-json: ')).pop().slice('ci-audit-json: '.length));
	assert.equal(json.flakes.summary.test_flake, 0);
	assert.equal(json.flakes.summary.infra_or_setup_flake, 2);
	assert.equal(json.flakes.summary.cancelled, 1);
	assert.equal(json.flakes.summary.clean, 1);
	const bySha = Object.fromEntries(json.flakes.items.map((x) => [x.sha, x]));
	assert.equal(bySha.setup111.classification, 'infra_or_setup_flake');
	assert.equal(bySha.infra222.classification, 'infra_or_setup_flake');
	assert.equal(bySha.canc3333.classification, 'cancelled');
	assert.equal(bySha.clean444.classification, 'clean');
});

// why: catches fail-open on symlinks, hardlinks, malformed JSON, or banned mutation flags (U6 #221-P9 NG #487..#490)
test('ci-audit fails closed with exit 2 on symlinks, hardlinks, malformed JSON, and banned mutation flags', async () => {
	const fs = await import('node:fs');
	const kitTemp = (await import('../project/.claude/kit-temp.cjs')).default;
	kitTemp.sessionRoot();
	const dir = kitTemp.makeTemp('ci-audit-sec-');
	const realDir = path.join(dir, 'real');
	fs.mkdirSync(realDir, { recursive: true });
	const runsFile = path.join(realDir, 'runs.json');
	const jobsFile = path.join(realDir, 'jobs.json');
	const attFile = path.join(realDir, 'attempts.json');
	const logsFile = path.join(realDir, 'logs.json');
	fs.writeFileSync(runsFile, '[]');
	fs.writeFileSync(jobsFile, '{}');
	fs.writeFileSync(attFile, '{}');
	fs.writeFileSync(logsFile, '{}');

	// Hardlink rejected with exit 2
	const hardTarget = path.join(dir, 'hard-target.json');
	const hardRuns = path.join(dir, 'runs-hard.json');
	fs.writeFileSync(hardTarget, '[]');
	fs.linkSync(hardTarget, hardRuns);
	const rHard = spawnSync(process.execPath, [SCRIPT, '--runs', hardRuns, '--jobs', jobsFile], { encoding: 'utf8' });
	assert.equal(rHard.status, 2, `hardlink must exit 2, got ${rHard.status}`);
	assert.match(rHard.stderr, /hardlink/i);

	// Directory symlink/junction rejected with exit 2
	const linkDir = path.join(dir, 'link-dir');
	fs.symlinkSync(realDir, linkDir, process.platform === 'win32' ? 'junction' : 'dir');
	const rSymDir = spawnSync(process.execPath, [SCRIPT, '--runs', path.join(linkDir, 'runs.json'), '--jobs', jobsFile], { encoding: 'utf8' });
	assert.equal(rSymDir.status, 2, `symlinked dir path must exit 2, got ${rSymDir.status}`);
	assert.match(rSymDir.stderr, /symlink/i);

	// Malformed JSON in --attempts and --logs rejected with exit 2
	const badJson = path.join(dir, 'bad.json');
	fs.writeFileSync(badJson, '{not-json');
	const rBadAtt = spawnSync(process.execPath, [SCRIPT, '--runs', runsFile, '--jobs', jobsFile, '--attempts', badJson], { encoding: 'utf8' });
	assert.equal(rBadAtt.status, 2, 'malformed --attempts must exit 2');
	const rBadLog = spawnSync(process.execPath, [SCRIPT, '--runs', runsFile, '--jobs', jobsFile, '--logs', badJson], { encoding: 'utf8' });
	assert.equal(rBadLog.status, 2, 'malformed --logs must exit 2');

	// Banned mutation flags rejected with exit 2 (NG #487..#490)
	for (const banned of ['--auto-delete', '--auto-skip', '--delete', '--purge', '--auto-delete=true']) {
		const rBan = spawnSync(process.execPath, [SCRIPT, '--runs', runsFile, '--jobs', jobsFile, banned], { encoding: 'utf8' });
		assert.equal(rBan.status, 2, `banned flag ${banned} must exit 2`);
		assert.match(rBan.stderr, /refused|report-only|banned/i, `banned flag ${banned} stderr`);
	}
});
