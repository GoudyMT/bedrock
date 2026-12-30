// v2.6.5 U6: End-to-end contract tests for workflow-guard.yml v2.1, ci.yml PR=main parity, and pr-body.yml.
import { test } from './harness.mjs';
import assert from 'node:assert/strict';
import cp from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import kitTemp from '../project/.claude/kit-temp.cjs';

kitTemp.sessionRoot();

const REPO_ROOT = path.resolve('.');
const CI_YML = path.join(REPO_ROOT, '.github', 'workflows', 'ci.yml');
const WG_YML = path.join(REPO_ROOT, '.github', 'workflows', 'workflow-guard.yml');
const PR_BODY_YML = path.join(REPO_ROOT, '.github', 'workflows', 'pr-body.yml');

// Ref-aware gh CLI stub for executing workflow-guard.yml end-to-end with distinct BEFORE vs HEAD blobs.
const GUARD_GH_STUB = String.raw`
const args = process.argv.slice(2);
let endpoint = '';
let expr = '';
for (let i = 0; i < args.length; i++) {
	if (args[i] === '--jq') expr = args[++i] || '';
	else if (!args[i].startsWith('-') && args[i] !== 'api' && !endpoint) endpoint = args[i];
}
const json = (k, d) => JSON.parse(process.env[k] || d);
if (endpoint.includes('/files')) {
	for (const f of json('STUB_FILES', '[]')) console.log('F ' + f);
} else if (endpoint.includes('/tarball/')) {
	const fs = require('node:fs');
	if (process.env.STUB_TARBALL && fs.existsSync(process.env.STUB_TARBALL)) {
		process.stdout.write(fs.readFileSync(process.env.STUB_TARBALL));
	} else {
		process.exit(1);
	}
} else if (endpoint.includes('/git/trees/')) {
	console.log('OK');
} else if (endpoint.includes('/contents/')) {
	const fs = require('node:fs');
	const path = require('node:path');
	const [rawRel, rawQuery = ''] = endpoint.split('/contents/')[1].split('?');
	const rel = decodeURIComponent(rawRel);
	const refMatch = /(?:^|&)ref=([^&]+)/.exec(rawQuery);
	const ref = refMatch ? decodeURIComponent(refMatch[1]) : '';
	const refContents = json('STUB_REF_CONTENTS', '{}');
	const refMap = (ref && refContents[ref]) || null;
	if (refMap && Object.prototype.hasOwnProperty.call(refMap, rel)) {
		const val = refMap[rel];
		if (val === null) console.log('REMOVED\t');
		else console.log('FILE\t' + Buffer.from(String(val), 'utf8').toString('base64'));
	} else {
		const p = path.join(process.env.STUB_REPO_ROOT || process.cwd(), rel);
		if (fs.existsSync(p) && fs.statSync(p).isFile()) {
			console.log('FILE\t' + fs.readFileSync(p).toString('base64'));
		} else {
			console.log('REMOVED\t');
		}
	}
} else if (endpoint.includes('/issues/') && endpoint.includes('/events')) {
	const evs = json('STUB_EVENTS', '[{"event":"labeled","label":{"name":"owner-approved"},"actor":{"login":"owner"}}]');
	if (!expr) console.log(JSON.stringify(evs));
	else {
		const filtered = evs.filter((e) => (e.event === 'labeled' || e.event === 'unlabeled') && e.label && e.label.name === 'owner-approved');
		const last = filtered[filtered.length - 1];
		console.log(last && last.event === 'labeled' ? (last.actor && last.actor.login) || '' : '');
	}
} else if (endpoint.includes('/actions/workflows/workflow-guard.yml/runs')) {
	const runs = json('STUB_RUNS', '[]');
	const latest = runs[runs.length - 1];
	console.log(latest && latest.conclusion === 'success' ? 'true' : 'false');
} else if (endpoint.includes('/compare/')) {
	const seg = endpoint.split('/compare/')[1] || '';
	if (!seg.startsWith((process.env.BEFORE || '') + '...')) {
		for (const f of json('STUB_BEFORE_FILES', process.env.STUB_FILES || '[]')) console.log(f);
	} else {
		const c = json('STUB_COMPARE', '{}');
		const files = c.files || [];
		if ((c.status !== 'ahead' && c.status !== 'identical') || files.length >= 300) console.log('BAD');
		else for (const f of files) {
			console.log(f.filename);
			if (f.previous_filename) console.log(f.previous_filename);
		}
	}
} else if (/\/pulls\?head=/.test(endpoint)) {
	const list = json('STUB_HEAD_PULLS', '[]');
	const prNum = Number(process.env.PR);
	console.log(list.length === 1 && list[0] && Number(list[0].number) === prNum ? 'true' : 'false');
} else if (/\/pulls\/\d+$/.test(endpoint)) {
	const p = json('STUB_PULL', '{}');
	if (expr.trim() === '.head.sha') console.log(p.head.sha);
	else console.log(((p.labels || []).includes('owner-approved') ? 'true' : 'false') + '\t' + ((p.head.repo || {}).full_name || '') + '\t' + (p.head.ref || ''));
} else {
	console.error('STUB_UNKNOWN ' + endpoint);
	process.exit(2);
}
`;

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

	// 4. Executed end-to-end proofs: sec_hash mismatch, bootstrap without verifier, and non-bypassable verifier violation
	const g = wg.replace(/\r\n/g, '\n');
	const bash = process.platform === 'win32' ? (() => {
		let d = cp.spawnSync('git', ['--exec-path'], { encoding: 'utf8' }).stdout.trim();
		for (let i = 0; i < 4 && !fs.existsSync(path.join(d, 'bin', 'bash.exe')); i++) d = path.dirname(d);
		return path.join(d, 'bin', 'bash.exe');
	})() : 'bash';
	const lines = g.split('\n');
	const at = lines.findIndex((l) => l === '        run: |');
	assert.ok(at >= 0, 'workflow-guard.yml run block must exist');

	const dir = kitTemp.makeTemp('wg-v21-exec-');
	const posix = (p) => p.replace(/\\/g, '/');

	const tarball = path.join(dir, 'base.tgz');
	const stage = path.join(dir, 'stage', 'repo');
	fs.mkdirSync(path.join(stage, 'scripts'), { recursive: true });
	fs.copyFileSync(path.join(REPO_ROOT, 'scripts', 'security-contract-verify.mjs'), path.join(stage, 'scripts', 'security-contract-verify.mjs'));
	fs.cpSync(path.join(REPO_ROOT, 'user', 'kit-tools'), path.join(stage, 'user', 'kit-tools'), { recursive: true });
	const t1 = cp.spawnSync('tar', ['-czf', tarball, '-C', path.join(dir, 'stage'), 'repo'], { encoding: 'utf8' });
	assert.equal(t1.status, 0, t1.stderr);

	const tarballNoVerifier = path.join(dir, 'base-no-verifier.tgz');
	const stageNoVer = path.join(dir, 'stage-nover', 'repo');
	fs.mkdirSync(stageNoVer, { recursive: true });
	fs.cpSync(path.join(REPO_ROOT, 'user', 'kit-tools'), path.join(stageNoVer, 'user', 'kit-tools'), { recursive: true });
	const t2 = cp.spawnSync('tar', ['-czf', tarballNoVerifier, '-C', path.join(dir, 'stage-nover'), 'repo'], { encoding: 'utf8' });
	assert.equal(t2.status, 0, t2.stderr);

	fs.writeFileSync(path.join(dir, 'stub.cjs'), GUARD_GH_STUB);
	fs.writeFileSync(path.join(dir, 'gh'), `#!/bin/bash\nexec "${posix(process.execPath)}" "${posix(path.join(dir, 'stub.cjs'))}" "$@"\n`, { mode: 0o755 });
	fs.writeFileSync(path.join(dir, 'jq'), `#!/bin/bash\nexec "${posix(process.execPath)}" -e 'const raw=require("fs").readFileSync(0,"utf8").trim(); if(process.argv.includes("-s")){const evs=raw?raw.split(/\\r?\\n/).flatMap((l)=>l.trim()?JSON.parse(l):[]):[]; const f=evs.filter((e)=>(e.event==="labeled"||e.event==="unlabeled")&&e.label&&e.label.name==="owner-approved"); const last=f[f.length-1]; process.stdout.write((last&&last.event==="labeled"&&last.actor&&last.actor.login?last.actor.login:"")+"\\n");} else {const d=JSON.parse(raw||"{}"); process.stdout.write(String(d.securityDiffHash||"")+"\\n");}' -- "$@"\n`, { mode: 0o755 });
	fs.writeFileSync(path.join(dir, 'run.sh'), lines.slice(at + 1).map((l) => l.slice(10)).join('\n'));

	const BEFORE = '1'.repeat(40);
	const HEAD = '2'.repeat(40);
	const runGuard = (o = {}) => {
		const files = o.files || ['.github/workflows/ci.yml'];
		const env = {
			...process.env,
			PATH: `${dir}${path.delimiter}${process.env.PATH}`,
			GH_TOKEN: 'x',
			REPO: 'o/r',
			PR: '5',
			CHANGED: String(files.length),
			ACTION: o.action || 'synchronize',
			LABEL: o.label || '',
			BEFORE,
			HEAD,
			SENDER: o.sender || 'dev',
			OWNER: 'owner',
			STUB_TARBALL: o.tarball || tarball,
			STUB_REPO_ROOT: REPO_ROOT,
			STUB_REF_CONTENTS: JSON.stringify(o.refContents || {}),
			STUB_BEFORE_FILES: JSON.stringify(o.beforeFiles || files),
			STUB_FILES: JSON.stringify(files),
			STUB_EVENTS: JSON.stringify([{ event: 'labeled', label: { name: 'owner-approved' }, actor: { login: 'owner' } }]),
			STUB_PULL: JSON.stringify(o.pull || { head: { sha: HEAD, ref: 'feat/v265', repo: { full_name: 'o/r' } }, labels: ['owner-approved'] }),
			STUB_HEAD_PULLS: JSON.stringify([{ number: 5 }]),
			STUB_RUNS: JSON.stringify([{ id: 100, created_at: '2026-12-26T01:00:00Z', head_sha: BEFORE, head_branch: 'feat/v265', head_repository: { full_name: 'o/r' }, conclusion: 'success' }]),
			STUB_COMPARE: JSON.stringify(o.compare || { status: 'ahead', files: [{ filename: 'docs/guide.md' }] }),
		};
		return cp.spawnSync(bash, ['run.sh'], { cwd: dir, env, encoding: 'utf8' });
	};

	// (a) BEFORE..HEAD transitive helper change -> sec_hash mismatch -> carry-over refused.
	const helperOrig = fs.readFileSync(path.join(REPO_ROOT, 'user', 'kit-tools', 'safe-read.mjs'), 'utf8');
	const secHashMismatch = runGuard({
		files: ['.github/workflows/ci.yml', 'user/kit-tools/safe-read.mjs'],
		beforeFiles: ['.github/workflows/ci.yml'],
		compare: { status: 'ahead', files: [{ filename: 'user/kit-tools/safe-read.mjs' }] },
		refContents: { [HEAD]: { 'user/kit-tools/safe-read.mjs': `${helperOrig}\n// tampered in HEAD\n` } },
	});
	assert.equal(secHashMismatch.status, 1, `sec_hash mismatch must refuse carry-over: ${secHashMismatch.stdout}${secHashMismatch.stderr}`);
	assert.match(secHashMismatch.stdout + secHashMismatch.stderr, /only the owner applying owner-approved passes it/);

	// Control: non-security file in BEFORE..HEAD keeps sec_hash identical and carries over.
	const nonSecCarry = runGuard({
		files: ['.github/workflows/ci.yml', 'docs/guide.md'],
		beforeFiles: ['.github/workflows/ci.yml'],
		compare: { status: 'ahead', files: [{ filename: 'docs/guide.md' }] },
		refContents: { [HEAD]: { 'docs/guide.md': '# updated docs\n' } },
	});
	assert.equal(nonSecCarry.status, 0, `non-security BEFORE..HEAD push must carry over: ${nonSecCarry.stdout}${nonSecCarry.stderr}`);
	assert.match(nonSecCarry.stdout, /carried over from 1{40}/);

	// (b) Base tarball without scripts/security-contract-verify.mjs -> hit=$files -> refused (bootstrap fail-closed).
	const noVerifier = runGuard({
		files: ['scripts/spawn-check.mjs'],
		tarball: tarballNoVerifier,
		pull: { head: { sha: HEAD, ref: 'feat/v265', repo: { full_name: 'o/r' } }, labels: [] },
	});
	assert.equal(noVerifier.status, 1, `base tarball without verifier must fail closed: ${noVerifier.stdout}${noVerifier.stderr}`);
	assert.match(noVerifier.stdout, /origin\/main lacks scripts\/security-contract-verify\.mjs: failing closed to owner-approved/); // pin: 2

	// (c) Verifier violation -> exit 1 even when owner applies owner-approved.
	const ciTampered = fs.readFileSync(CI_YML, 'utf8').replace(/- name: Secret scan\r?\n/, '- name: Secret scan\n        continue-on-error: true\n');
	const verifierFail = runGuard({
		action: 'labeled',
		label: 'owner-approved',
		sender: 'owner',
		files: ['.github/workflows/ci.yml'],
		refContents: { [HEAD]: { '.github/workflows/ci.yml': ciTampered } },
	});
	assert.equal(verifierFail.status, 1, `verifier violation must exit 1 even with owner-approved: ${verifierFail.stdout}${verifierFail.stderr}`);
	assert.match(verifierFail.stdout + verifierFail.stderr, /security-contract-verify failed on PR security-surface blobs \(non-bypassable\)/);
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

	// 6. Live vendor-parity job stays active and fail-closed in ci.yml
	const vendorJob = (ci.split(/^  vendor-parity:$/m)[1] || '').split(/^  [A-Za-z0-9_-]+:$/m)[0];
	assert.ok(vendorJob.length > 0, 'vendor-parity job must exist in ci.yml');
	assert.match(vendorJob, /node --test tests\/vendor-parity\.test\.mjs/, 'vendor-parity job must execute tests/vendor-parity.test.mjs');
	assert.doesNotMatch(vendorJob, /^\s+continue-on-error:\s*true\b/m, 'vendor-parity job must not set continue-on-error: true');
	assert.doesNotMatch(vendorJob, /^\s+if:\s*(?:false|\$\{\{\s*false\s*\}\})\s*$/m, 'vendor-parity job must not be disabled with if: false');

	// 7. security-contract-verify.mjs passes on the live repo workflows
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
