// Tests for S1 (v2.4.3) CI Reset changes: RELEASE_PATHS INSTALL_SAFE, main-push ci-attempt,
// --map-report-only in ci-budget, release-tag-install tag-parity, and ci.yml decoupling.
import { test } from './harness.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import kitTemp from '../project/.claude/kit-temp.cjs';
import { INSTALL_EXEMPT, INSTALL_SAFE, RELEASE_PATHS, touchesInstallSurface } from '../scripts/pr-scope.mjs';

kitTemp.sessionRoot();

const CI_ATTEMPT = path.resolve('scripts/ci-attempt.mjs');
const CI_BUDGET = path.resolve('scripts/ci-budget.mjs');

// why: guards rule:ci-gate - S1 INSTALL_SAFE derived from kit.mjs RELEASE_PATHS plus recall/agy-ro-settings exemptions
test('S1 pr-scope derives INSTALL_SAFE from RELEASE_PATHS with recall and agy-ro-settings exempt', () => {
	assert.deepEqual([...RELEASE_PATHS], ['user', 'project', 'memory', 'scripts', 'VERSION', 'kit.config.json']);
	const kitSrc = fs.readFileSync(path.resolve('scripts/kit.mjs'), 'utf8');
	const kitRelMatch = kitSrc.match(/const RELEASE_PATHS = (\[[^\]]+\]);/);
	assert.ok(kitRelMatch, 'scripts/kit.mjs must define RELEASE_PATHS');
	const kitReleasePaths = JSON.parse(kitRelMatch[1].replace(/'/g, '"'));
	assert.deepEqual([...RELEASE_PATHS], kitReleasePaths, 'pr-scope.mjs RELEASE_PATHS must match scripts/kit.mjs RELEASE_PATHS');
	assert.ok(INSTALL_EXEMPT instanceof RegExp);

	// Paths outside RELEASE_PATHS and explicit exemptions are install-safe (do not force VERSION/build-record).
	for (const safe of [
		'.github/workflows/ci.yml',
		'.github/workflows/release-tag-install.yml',
		'tests/ci-budget.test.mjs',
		'docs/builds/2.4.3.json',
		'docs/untagged-allowlist.json',
		'README.md',
		'scripts/recall.mjs',
		'scripts/recall-behave.mjs',
		'scripts/agy-ro-settings.json',
	]) {
		assert.equal(INSTALL_SAFE.test(safe), true, `${safe} must be INSTALL_SAFE`);
		assert.equal(touchesInstallSurface(safe), false, `${safe} must not touch install surface`);
	}

	// Paths inside RELEASE_PATHS (non-exempt) remain gated.
	for (const gated of [
		'scripts/kit.mjs',
		'scripts/pr-scope.mjs',
		'scripts/postmerge-check.mjs',
		'scripts/recall-sub/helper.mjs',
		'scripts/agy-ro-settings.json.bak',
		'user/kit-hooks/why-rule.cjs',
		'project/AGENTS.md',
		'memory/seed.md',
		'VERSION',
		'kit.config.json',
		'',
	]) {
		assert.equal(INSTALL_SAFE.test(gated), false, `${gated} must NOT be INSTALL_SAFE`);
		assert.equal(touchesInstallSurface(gated), true, `${gated} must touch install surface`);
	}
});

// why: guards rule:ci-gate - S1 ci-attempt fix so main push reruns never permanently lock main red while PR reruns keep K380
test('S1 ci-attempt allows reruns on push to refs/heads/main while keeping pull_request K380 enforcement', () => {
	const dir = kitTemp.makeTemp('ci-attempt-s1-');
	const jobsFile = path.join(dir, 'jobs.json');
	fs.writeFileSync(jobsFile, JSON.stringify({
		jobs: [{ name: 'static', conclusion: 'failure', steps: [{ name: 'Set up job', conclusion: 'success' }, { name: 'Tag parity', conclusion: 'failure' }] }],
	}));
	try {
		for (const attempt of ['2', '3']) {
			const mainRun = spawnSync(process.execPath, [CI_ATTEMPT, jobsFile, '--allow-main-push'], {
				encoding: 'utf8',
				env: { ...process.env, GITHUB_RUN_ATTEMPT: attempt, GITHUB_EVENT_NAME: 'push', GITHUB_REF: 'refs/heads/main' },
			});
			assert.equal(mainRun.status, 0, `main push attempt ${attempt} must pass: ${mainRun.stdout}${mainRun.stderr}`);
			assert.match(mainRun.stdout, /retry allowed on main push/);
		}

		// Without explicit --allow-main-push, ambient main-push env must fail closed at attempt >=4 (v2.6.5 U4 bounded rerun <=3).
		const ambientMainRun = spawnSync(process.execPath, [CI_ATTEMPT, jobsFile], {
			encoding: 'utf8',
			env: { ...process.env, GITHUB_RUN_ATTEMPT: '4', GITHUB_EVENT_NAME: 'push', GITHUB_REF: 'refs/heads/main' },
		});
		assert.equal(ambientMainRun.status, 1, `main push without --allow-main-push must fail closed at attempt 4: ${ambientMainRun.stdout}${ambientMainRun.stderr}`);

		// Pull request attempt 4 after a failed code step fails closed (v2.6.5 U4 bounded rerun <=3).
		const prRun = spawnSync(process.execPath, [CI_ATTEMPT, jobsFile], {
			encoding: 'utf8',
			env: { ...process.env, GITHUB_RUN_ATTEMPT: '4', GITHUB_EVENT_NAME: 'pull_request', GITHUB_REF: 'refs/pull/106/merge' },
		});
		assert.equal(prRun.status, 1, `PR attempt 4 must fail closed: ${prRun.stdout}${prRun.stderr}`);
	} finally {
		kitTemp.removeTemp(dir);
	}
});

// why: guards rule:ci-gate - S1 ci-budget --map-report-only mode for PR #1 parity before PR #2 flips to blocking
test('S1 ci-budget --map-report-only reports over-budget map predictions without failing', () => {
	const dir = kitTemp.makeTemp('ci-budget-s1-');
	spawnSync('git', ['init', '-q', '-b', 'main'], { cwd: dir });
	const jobsFile = path.join(dir, 'jobs.json');
	const mapFile = path.join(dir, 'map.json');
	const t0 = Date.parse('2026-01-01T00:00:00Z');
	const iso = (s) => new Date(t0 + s * 1000).toISOString();
	fs.writeFileSync(jobsFile, JSON.stringify({
		total_count: 1,
		jobs: [{ name: 'unit-tests (0)', status: 'completed', conclusion: 'success', created_at: iso(0), started_at: iso(5), completed_at: iso(45) }],
	}));
	fs.writeFileSync(mapFile, JSON.stringify({ tests: { 'tests/a.test.mjs::slow': { ms: 95000 } } }));
	try {
		const reportOnly = spawnSync(process.execPath, [CI_BUDGET, '--jobs', jobsFile, '--map', mapFile, '--shards', '1', '--predicted', '70', '--map-report-only'], { cwd: dir, encoding: 'utf8' });
		assert.equal(reportOnly.status, 0, `${reportOnly.stdout}${reportOnly.stderr}`);
		assert.match(reportOnly.stdout, /OVER predicted: 95 s, over the 70 s map gate \(report only\)/); // pin: 1
		assert.match(reportOnly.stdout, /::warning::predicted 95 s/);
		const jsonLine = reportOnly.stdout.split('\n').find((l) => l.startsWith('ci-budget-json: ')) || '';
		const parsed = JSON.parse(jsonLine.slice('ci-budget-json: '.length));
		assert.deepEqual(parsed.predicted, { s: 95, limit: 70, over: true, reportOnly: true });

		const blocking = spawnSync(process.execPath, [CI_BUDGET, '--jobs', jobsFile, '--map', mapFile, '--shards', '1', '--predicted', '70'], { cwd: dir, encoding: 'utf8' });
		assert.equal(blocking.status, 1, 'default --map without --map-report-only must still fail closed');
	} finally {
		kitTemp.removeTemp(dir);
	}
});

// why: guards rule:ci-gate - S1 release-tag-install.yml RETRO-G7 tag-parity wiring and ci.yml PR decoupling + NG-R2
test('S1 release-tag-install enforces tag-parity and ci.yml wires PR --map report-only, decoupled tag-parity, and NG-R2 non-blocking recall', () => {
	const rti = fs.readFileSync(path.resolve('.github/workflows/release-tag-install.yml'), 'utf8');
	assert.match(rti, /- name: Tag parity \(RETRO-G7\)/);
	assert.match(rti, /set -euo pipefail/);
	assert.match(rti, /KIT_RECORD_ROOT=\. node scripts\/release-tag-verify\.mjs --mode tag --tag "\$GITHUB_REF_NAME" --check-tag-head/); // pin: 1

	const ci = fs.readFileSync(path.resolve('.github/workflows/ci.yml'), 'utf8');
	assert.doesNotMatch(ci, /--map-report-only/);
	assert.match(ci, /--overlay-base/);
	assert.match(ci, /tag-parity: VERSION unchanged on routine PR/); // pin: 1
	assert.match(ci, /NG-R2: recall is non-blocking\/async on PRs/); // pin: 1
});
