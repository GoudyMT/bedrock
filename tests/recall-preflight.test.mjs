// U10 (#215 Track B): recall.mjs --preflight-only is a read-only cut before any booking. These tests clone the repo, run the
// preflight in the clone, and hash the clone's whole .git common folder (no exclusions) before and after: zero mutation.
import { test } from './harness.mjs';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import kitTemp from '../project/.claude/kit-temp.cjs';

kitTemp.sessionRoot();
const ROOT = path.resolve('.');
// The files this unit changes are in the working tree, not in the clone's HEAD, so they are copied over the clone's checkout.
const COPY = [
	'scripts/recall.mjs', 'scripts/recall-gate.mjs', 'scripts/recall-behave.mjs', 'scripts/recall-arms.mjs', 'scripts/recall-score.mjs', 'scripts/recall-orchestrate.mjs',
	'kit.config.json', 'user/kit-tools/task-eta.mjs', 'user/kit-tools/shadow-graduation.mjs', 'user/kit-tools/agent-markers.json',
];

function git(cwd, args) {
	const r = spawnSync('git', args, { cwd, encoding: 'utf8' });
	assert.equal(r.status, 0, `git ${args.join(' ')}: ${r.stderr}`);
	return r.stdout.trim();
}

// Every file under dir (path, size, bytes), links by their target, empty folders by name: nothing is left out.
function hashTree(dir) {
	const h = crypto.createHash('sha256');
	const walk = (d, rel) => {
		for (const e of fs.readdirSync(d, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : 1))) {
			const p = path.join(d, e.name);
			const r = rel ? `${rel}/${e.name}` : e.name;
			if (e.isSymbolicLink()) { h.update(`L ${r} ${fs.readlinkSync(p)}\n`); continue; }
			if (e.isDirectory()) { h.update(`D ${r}\n`); walk(p, r); continue; }
			const buf = fs.readFileSync(p);
			h.update(`F ${r} ${buf.length}\n`);
			h.update(buf);
		}
	};
	walk(dir, '');
	return h.digest('hex');
}

function makeClone() {
	const dest = kitTemp.makeTemp('u10-preflight-clone-');
	fs.rmSync(dest, { recursive: true, force: true });
	const r = spawnSync('git', ['clone', '-q', '--depth', '1', '--no-tags', pathToFileURL(ROOT).href, dest], { encoding: 'utf8' });
	assert.equal(r.status, 0, `clone: ${r.stderr}`);
	for (const rel of COPY) {
		assert.equal(fs.existsSync(path.join(ROOT, rel)), true, `missing ${rel}`);
		fs.copyFileSync(path.join(ROOT, rel), path.join(dest, rel));
	}
	return dest;
}

// why: guard proof: catches --preflight-only booking a call, writing a latch, a cache, a shadow row or any git object: the clone's whole .git common folder must hash the same after (#215 NG-215b)
test('U10 #215 preflightOnly in a clone leaves the .git common folder byte for byte unchanged and writes no quota, cache or shadow file', async () => {
	const clone = makeClone();
	const common = path.join(clone, '.git');
	const before = hashTree(common);
	const mod = await import(`${pathToFileURL(path.join(clone, 'scripts', 'recall.mjs')).href}?u10=${Date.now()}`);
	const res = mod.preflightOnly({ label: 'u10-ro', kitRoot: clone, env: { ...process.env, CI: '', GITHUB_ACTIONS: '' }, ciStatus: { green: true, conclusion: 'success' } });
	assert.equal(res.preflightSchema, 1);
	assert.equal(res.readOnly, true);
	const failed = res.checks.filter((c) => !c.ok);
	assert.deepEqual(failed, [], `every check passes on a green head: ${JSON.stringify(failed)}`);
	assert.equal(res.ok, true);
	assert.equal(res.exitCode, 0);
	assert.equal(res.head, git(clone, ['rev-parse', 'HEAD']));
	assert.equal(hashTree(common), before, 'the .git common folder is byte for byte the same');
	for (const name of ['kit-recall-quota.json', 'kit-recall-ci-green.json', 'kit-recall-trip-latch.json', 'shadow']) {
		assert.equal(fs.existsSync(path.join(common, name)), false, `${name} was not made`);
	}
	// A red head is an answer too, and still writes nothing.
	const red = mod.preflightOnly({ label: 'u10-red', kitRoot: clone, env: { ...process.env, CI: '', GITHUB_ACTIONS: '' }, ciStatus: { green: false, conclusion: 'failure' } });
	assert.equal(red.ok, false);
	assert.equal(red.exitCode, 1);
	assert.equal(red.checks.find((c) => c.name === 'head-ci-green').ok, false);
	assert.equal(hashTree(common), before, 'a refused preflight writes nothing either');
});

// why: guard proof: catches the CLI form writing before its cut, or exiting with the old 4: --preflight-only prints one JSON line with preflightSchema 1 and exits 0 or 1
test('U10 #215 node recall.mjs <label> --preflight-only prints preflightSchema 1 JSON, exits 1 with no gh to prove CI, and mutates nothing', () => {
	const clone = makeClone();
	const common = path.join(clone, '.git');
	const before = hashTree(common);
	// The clone's origin is a local path, not a GitHub host, so gh cannot name the repo (or is not installed): head CI cannot be
	// proven green and the run is refused (exit 1, never 4). No network is needed either way.
	const env = { ...process.env, CI: '', GITHUB_ACTIONS: '', GH_REPO: '', GH_HOST: '' };
	delete env.GH_REPO;
	delete env.GH_HOST;
	const r = spawnSync(process.execPath, [path.join(clone, 'scripts', 'recall.mjs'), 'u10-cli', '--preflight-only'], { cwd: clone, encoding: 'utf8', env });
	const line = r.stdout.trim().split('\n').pop();
	let doc;
	try { doc = JSON.parse(line); } catch { assert.fail(`no JSON line on stdout: ${r.stdout} / ${r.stderr}`); }
	assert.equal(doc.preflightSchema, 1);
	assert.equal(doc.readOnly, true);
	assert.equal(r.status, doc.exitCode);
	assert.ok([0, 1].includes(r.status), `exit ${r.status} is 0 or 1`);
	assert.equal(doc.checks.find((c) => c.name === 'head-ci-green').ok, false, 'no gh, no proof of green');
	assert.equal(doc.ok, false);
	assert.equal(hashTree(common), before, 'the CLI left the .git common folder unchanged');
});

// why: catches a release clone with no GitHub origin reaching the CI guard blind (the relClone with no C1_BASE origin, deconflict ledger 2026-12-24): the check reads the origin and refuses a missing or non-GitHub one
test('U10 #215 checkRelCloneOrigin refuses a clone with no origin or a non-GitHub origin and accepts a GitHub one', async () => {
	const mod = await import(pathToFileURL(path.join(ROOT, 'scripts', 'recall.mjs')).href);
	assert.equal(typeof mod.checkRelCloneOrigin, 'function', 'checkRelCloneOrigin is exported');
	const rel = kitTemp.makeTemp('u10-relclone-');
	git(rel, ['init', '-q', '-b', 'main']);
	assert.equal(mod.checkRelCloneOrigin(rel).ok, false, 'no origin');
	git(rel, ['remote', 'add', 'origin', 'https://example.com/someone/repo.git']);
	const other = mod.checkRelCloneOrigin(rel);
	assert.equal(other.ok, false);
	assert.match(other.error, /not a GitHub repository/);
	git(rel, ['remote', 'set-url', 'origin', 'https://github.com/someone/repo.git']);
	assert.equal(mod.checkRelCloneOrigin(rel).ok, true);
	git(rel, ['remote', 'set-url', 'origin', 'git@github.com:someone/repo.git']);
	assert.equal(mod.checkRelCloneOrigin(rel).ok, true);
	// A look-alike host is not GitHub.
	git(rel, ['remote', 'set-url', 'origin', 'https://github.com.evil.example/someone/repo.git']);
	assert.equal(mod.checkRelCloneOrigin(rel).ok, false);
});

// why: catches the shared quota half of the cut booking or tripping a latch: preflightQuotaCheck decides as reserveQuota does and writes nothing, even when it refuses
test('U10 #215 preflightQuotaCheck reads the ledger and latches, refuses an over-cap head, and writes nothing', async () => {
	const mod = await import(pathToFileURL(path.join(ROOT, 'scripts', 'recall.mjs')).href);
	assert.equal(typeof mod.preflightQuotaCheck, 'function', 'preflightQuotaCheck is exported');
	const common = kitTemp.makeTemp('u10-quota-ro-');
	const head = 'a'.repeat(40);
	const now = Date.now();
	const ok = mod.preflightQuotaCheck({ commonDir: common, plannedCalls: 29, headSha: head, nowMs: now, env: {} });
	assert.equal(ok.ok, true, ok.detail);
	assert.deepEqual(fs.readdirSync(common), [], 'a passing check wrote nothing');
	fs.writeFileSync(path.join(common, 'kit-recall-quota.json'), JSON.stringify({ calls: [{ at: now - 1000, n: mod.HEAD_BURN_CAP - 5, headSha: head }], failedHeads: [] }));
	const quotaBefore = fs.readFileSync(path.join(common, 'kit-recall-quota.json'), 'utf8');
	const over = mod.preflightQuotaCheck({ commonDir: common, plannedCalls: 29, headSha: head, nowMs: now, env: {} });
	assert.equal(over.ok, false);
	assert.equal(over.code, 'HEAD_BURN_CAP');
	assert.equal(fs.readFileSync(path.join(common, 'kit-recall-quota.json'), 'utf8'), quotaBefore, 'the ledger is untouched');
	assert.equal(fs.existsSync(path.join(common, 'kit-recall-trip-latch.json')), false, 'a refusal writes no trip latch (reserveQuota would)');
	// A linked ledger is a hook fault.
	const bad = kitTemp.makeTemp('u10-quota-bad-');
	fs.mkdirSync(path.join(bad, 'kit-recall-quota.json'));
	const fault = mod.preflightQuotaCheck({ commonDir: bad, plannedCalls: 1, headSha: head, nowMs: now, env: {} });
	assert.equal(fault.ok, false);
	assert.equal(fault.hookFault, true);
});
