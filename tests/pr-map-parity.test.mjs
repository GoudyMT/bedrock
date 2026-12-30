// U1: PR --map overlay merge, deleted-test pruning, unmeasured-mutation fail-closed, and 180s predicted gate parity.
import { test } from './harness.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import kitTemp from '../project/.claude/kit-temp.cjs';

kitTemp.sessionRoot();
const MAP_MERGE = path.resolve('scripts/map-merge.mjs');
const CI_BUDGET = path.resolve('scripts/ci-budget.mjs');

function makeDir(prefix) {
	return kitTemp.makeTemp(prefix);
}

function writeJson(file, data) {
	fs.writeFileSync(file, JSON.stringify(data));
}

function parseSpringboard(stderr) {
	const line = String(stderr || '').split('\n').find((l) => l.trim().startsWith('{"v":"sb.v1"'));
	return line ? JSON.parse(line.trim()) : null;
}

// why: catches PR --map overlay failing to merge base timings, prune deleted tests, or stamp HEAD sha
test('U1 map-merge --overlay-base merges PR timings over base, prunes deleted tests, and stamps HEAD sha', () => {
	const dir = makeDir('pr-map-overlay-');
	const baseSha = '1'.repeat(40);
	const headSha = '2'.repeat(40);
	const baseMap = path.join(dir, 'base-map.json');
	const part0 = path.join(dir, 'part-0.json');
	const changedFile = path.join(dir, 'changed.txt');
	const outFile = path.join(dir, 'merged.json');

	writeJson(baseMap, {
		sha: baseSha,
		tests: {
			'tests/unchanged.test.mjs::keep': { ms: 12000, pass: 1 },
			'tests/modified.test.mjs::old-case': { ms: 5000, pass: 1 },
			'tests/modified.test.mjs::updated': { ms: 4000, pass: 1 },
			'tests/deleted.test.mjs::gone': { ms: 9000, pass: 1 },
		},
	});
	writeJson(part0, {
		sha: headSha,
		tests: {
			'tests/modified.test.mjs::updated': { ms: 18000, pass: 1 },
			'tests/added.test.mjs::fresh': { ms: 7000, pass: 1 },
		},
	});
	fs.writeFileSync(changedFile, [
		'M\ttests/modified.test.mjs',
		'A\ttests/added.test.mjs',
		'D\ttests/deleted.test.mjs',
	].join('\n') + '\n');

	const r = spawnSync(process.execPath, [
		MAP_MERGE,
		part0,
		'--overlay-base', baseMap,
		'--changed-tests', changedFile,
		'--out', outFile,
	], { cwd: dir, encoding: 'utf8' });

	assert.equal(r.status, 0, `overlay merge failed: ${r.stdout}${r.stderr}`);
	const merged = JSON.parse(fs.readFileSync(outFile, 'utf8'));
	assert.equal(merged.sha, headSha, 'merged map must stamp PR HEAD sha');
	assert.deepEqual(merged.tests, {
		'tests/unchanged.test.mjs::keep': { ms: 12000, pass: 1 },
		'tests/modified.test.mjs::updated': { ms: 18000, pass: 1 },
		'tests/added.test.mjs::fresh': { ms: 7000, pass: 1 },
	});
	assert.equal(Object.hasOwn(merged.tests, 'tests/deleted.test.mjs::gone'), false, 'deleted test must be pruned');
	assert.equal(Object.hasOwn(merged.tests, 'tests/modified.test.mjs::old-case'), false, 'stale key in re-measured file must be pruned');
});

// why: catches unmeasured mutated or added test files slipping past PR map-merge without failing closed (mk-intake-249)
test('U1 map-merge fails closed with sb.v1 pr-map-parity when any mutated or added test lacks fresh PR timing', () => {
	const dir = makeDir('pr-map-unmeasured-');
	const baseSha = 'a'.repeat(40);
	const headSha = 'b'.repeat(40);
	const baseMap = path.join(dir, 'base-map.json');
	const part0 = path.join(dir, 'part-0.json');
	const changedFile = path.join(dir, 'changed.txt');
	const outFile = path.join(dir, 'merged.json');

	// Even if base-map had an old timing for tests/mutated.test.mjs, PR parts do not measure it.
	writeJson(baseMap, {
		sha: baseSha,
		tests: {
			'tests/mutated.test.mjs::stale': { ms: 1000, pass: 1 },
			'tests/other.test.mjs::ok': { ms: 2000, pass: 1 },
		},
	});
	writeJson(part0, {
		sha: headSha,
		tests: {
			'tests/other.test.mjs::ok': { ms: 2500, pass: 1 },
		},
	});
	fs.writeFileSync(changedFile, 'M\ttests/mutated.test.mjs\nA\ttests/new-unmeasured.test.mjs\n');

	const r = spawnSync(process.execPath, [
		MAP_MERGE,
		part0,
		'--overlay-base', baseMap,
		'--changed-tests', changedFile,
		'--out', outFile,
	], { cwd: dir, encoding: 'utf8' });

	assert.equal(r.status, 1, `expected exit 1 on unmeasured mutations: ${r.stdout}${r.stderr}`);
	assert.equal(fs.existsSync(outFile), false, 'nothing must be written on fail-closed unmeasured mutation');
	assert.match(r.stderr, /tests\/mutated\.test\.mjs/);
	assert.match(r.stderr, /tests\/new-unmeasured\.test\.mjs/);

	const sb = parseSpringboard(r.stderr);
	assert.ok(sb, `expected sb.v1 JSON on stderr, got: ${r.stderr}`);
	assert.equal(sb.v, 'sb.v1');
	assert.equal(sb.gate, 'pr-map-parity');
	assert.equal(sb.next, 'node scripts/test-run.mjs --map --shards 1');
	const rawLine = JSON.stringify(sb);
	assert.ok(Buffer.byteLength(rawLine, 'utf8') <= 250, `sb.v1 payload exceeds 250B: ${rawLine.length}`);
	assert.equal(/[^\x20-\x7E]/.test(rawLine), false, 'sb.v1 payload must be pure ASCII');
});

// why: catches PR overlay slowdown past 180s predicted wall-time passing PR and breaking main after merge
test('U1 PR overlay map feeds ci-budget 180s predicted gate identically to main and emits sb.v1 on failure', () => {
	const dir = makeDir('pr-map-parity-budget-');
	const baseMap = path.join(dir, 'base-map.json');
	const part0 = path.join(dir, 'part-0.json');
	const mergedFile = path.join(dir, 'merged.json');
	const jobsFile = path.join(dir, 'jobs.json');

	writeJson(baseMap, {
		sha: '1'.repeat(40),
		tests: { 'tests/base.test.mjs::fast': { ms: 20000, pass: 1 } },
	});
	// PR introduces a 194s slowdown on top of 20s base (214s total, S5 scenario) on 1 shard -> must fail 180s predicted gate.
	writeJson(part0, {
		sha: '2'.repeat(40),
		tests: { 'tests/slow.test.mjs::s5': { ms: 194000, pass: 1 } },
	});
	const merged = spawnSync(process.execPath, [
		MAP_MERGE, part0, '--overlay-base', baseMap, '--out', mergedFile,
	], { cwd: dir, encoding: 'utf8' });
	assert.equal(merged.status, 0, merged.stderr);

	writeJson(jobsFile, {
		total_count: 1,
		jobs: [{ name: 'unit-tests (0)', status: 'completed', conclusion: 'success', started_at: '2026-01-01T00:00:00Z', completed_at: '2026-01-01T00:01:00Z' }],
	});

	const budget = spawnSync(process.execPath, [
		CI_BUDGET, '--jobs', jobsFile, '--map', mergedFile, '--shards', '1', '--wall', '90', '--predicted', '180',
	], { cwd: dir, encoding: 'utf8' });
	assert.equal(budget.status, 1, `PR slowdown past 180s must fail closed: ${budget.stdout}${budget.stderr}`);
	assert.match(budget.stderr, /FAIL predicted: 214 s, over the 180 s map gate/);
	const sb = parseSpringboard(budget.stderr);
	assert.ok(sb, `expected sb.v1 on ci-budget predicted failure: ${budget.stderr}`);
	assert.equal(sb.gate, 'pr-map-parity');
	assert.equal(sb.next, 'node scripts/test-run.mjs --map --shards 1');
	assert.ok(Buffer.byteLength(JSON.stringify(sb), 'utf8') <= 250);
	assert.equal(/[^\x20-\x7E]/.test(JSON.stringify(sb)), false);
});
