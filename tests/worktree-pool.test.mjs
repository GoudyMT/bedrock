// Speed & Flow (v2.2.0): worktree pool, test deduplication/sharding, and velocity scorecard contracts.
import { test } from './harness.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import kitTemp from '../project/.claude/kit-temp.cjs';
import {
	createWorktreePool,
	dedupTestRuns,
	evaluateVelocityScorecard,
} from '../user/kit-tools/worktree-pool.mjs';

kitTemp.sessionRoot();

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const POOL_PATH = path.resolve(__dirname, '../user/kit-tools/worktree-pool.mjs');
const isAscii = (s) => /^[\x20-\x7e]+$/.test(s);

function runScorecardCli(filePath) {
	try {
		const stdout = execFileSync(process.execPath, [POOL_PATH, '--scorecard', filePath], {
			encoding: 'utf8',
			stdio: ['pipe', 'pipe', 'pipe'],
		});
		return { status: 0, stdout: stdout.trim() };
	} catch (err) {
		return {
			status: err.status,
			stdout: String(err.stdout || '').trim(),
			stderr: String(err.stderr || '').trim(),
		};
	}
}

// why: catches worktree pool allowing overlapping file locks, exceeding maxSlots capacity, or failing to release warm slots for reuse
test('createWorktreePool acquires warm slots, enforces disjoint file locks and maxSlots cap, and releases cleanly', () => {
	const pool = createWorktreePool({ maxSlots: 2 });

	const s1 = pool.acquire({ unitId: 'U1', files: ['src/a.mjs', 'src/b.mjs'] });
	assert.equal(s1.ok, true, 'first disjoint slot acquires cleanly');
	assert.ok(s1.slotId !== undefined && s1.slotId !== null, 'acquire returns a slotId');

	const overlap = pool.acquire({ unitId: 'U2', files: ['src/b.mjs', 'src/c.mjs'] });
	assert.equal(overlap.ok, false, 'overlapping file src/b.mjs must be rejected');

	const s2 = pool.acquire({ unitId: 'U3', files: ['src/c.mjs'] });
	assert.equal(s2.ok, true, 'disjoint second slot acquires within maxSlots=2');

	const capped = pool.acquire({ unitId: 'U4', files: ['src/d.mjs'] });
	assert.equal(capped.ok, false, 'acquiring past maxSlots=2 must be rejected');

	const rel = pool.release(s1.slotId);
	assert.equal(rel.ok, true, 'release frees the active slot');

	// Still overlaps s2 on src/c.mjs
	const stillOverlap = pool.acquire({ unitId: 'U2', files: ['src/b.mjs', 'src/c.mjs'] });
	assert.equal(stillOverlap.ok, false, 'released U1 frees src/b.mjs, but src/c.mjs is still locked by U3');

	const s3 = pool.acquire({ unitId: 'U4', files: ['src/d.mjs'] });
	assert.equal(s3.ok, true, 'released slot can be reused by disjoint unit U4');
	assert.equal(s3.slotId, s1.slotId, 'warm pool reuses the released slotId');
});

// why: catches test deduplication re-running unchanged unit SHAs or partitioning remaining test files unevenly across shards
test('dedupTestRuns skips unchanged unit SHAs and partitions remaining test files evenly across shards', () => {
	const units = [
		{ id: 'U1', sha: 'sha-u1', tests: ['tests/a.test.mjs'] },
		{ id: 'U2', sha: 'sha-u2-new', tests: ['tests/b.test.mjs', 'tests/c.test.mjs'] },
		{ id: 'U3', sha: 'sha-u3', tests: ['tests/d.test.mjs', 'tests/e.test.mjs', 'tests/f.test.mjs'] },
	];
	const res = dedupTestRuns(units, { lastRunShas: { U1: 'sha-u1', U2: 'sha-u2-old' } });
	assert.deepEqual(res.skipped, ['U1'], 'unit with matching SHA is skipped');
	assert.equal(res.shards.length, 4, 'default shard count is 4');

	const flat = res.shards.flat().sort();
	assert.deepEqual(flat, [
		'tests/b.test.mjs',
		'tests/c.test.mjs',
		'tests/d.test.mjs',
		'tests/e.test.mjs',
		'tests/f.test.mjs',
	], 'all remaining test files are scheduled exactly once');

	const sizes = res.shards.map((s) => s.length);
	assert.ok(Math.max(...sizes) - Math.min(...sizes) <= 1, `shards must be balanced: ${JSON.stringify(sizes)}`);

	const twoShard = dedupTestRuns(units, { lastRunShas: { U1: 'sha-u1' }, shards: 2 });
	assert.equal(twoShard.shards.length, 2, 'custom shard count is respected');
	const twoSizes = twoShard.shards.map((s) => s.length);
	assert.ok(Math.max(...twoSizes) - Math.min(...twoSizes) <= 1, `2 shards must be balanced: ${JSON.stringify(twoSizes)}`);
});

// why: catches velocity scorecard passing with non-zero, missing, or non-integer escapedFindings in both API and CLI modes
test('evaluateVelocityScorecard and --scorecard CLI pass only when escapedFindings === 0 and fail closed with HOLD V2.1 otherwise', () => {
	const pass = evaluateVelocityScorecard({ escapedFindings: 0, medianCycleMin: 12, cacheHitRate: 0.85 });
	assert.equal(pass.ok, true);
	assert.equal(pass.verdict, 'PASS');
	assert.ok(pass.advisors !== undefined, 'PASS scorecard includes advisors');

	const failInputs = [
		{ escapedFindings: 1, medianCycleMin: 10 },
		{ escapedFindings: 3 },
		{ escapedFindings: -1 },
		{ escapedFindings: 0.5 },
		{ escapedFindings: '0' },
		{ escapedFindings: null },
		{},
		null,
	];
	for (const input of failInputs) {
		const res = evaluateVelocityScorecard(input);
		assert.equal(res.ok, false, `must fail closed for ${JSON.stringify(input)}`);
		assert.equal(res.verdict, 'HOLD V2.1', `verdict must be HOLD V2.1 for ${JSON.stringify(input)}`);
	}

	// CLI --scorecard <file>
	const dir = kitTemp.makeTemp('scorecard-cli-');
	const passFile = path.join(dir, 'pass.json');
	const failFile = path.join(dir, 'fail.json');
	fs.writeFileSync(passFile, JSON.stringify({ escapedFindings: 0, medianCycleMin: 11 }), 'utf8');
	fs.writeFileSync(failFile, JSON.stringify({ escapedFindings: 2, medianCycleMin: 9 }), 'utf8');

	const cliPass = runScorecardCli(passFile);
	assert.equal(cliPass.status, 0, 'CLI exits 0 on PASS scorecard');
	assert.ok(isAscii(cliPass.stdout), 'CLI stdout is pure ASCII');
	const parsedPass = JSON.parse(cliPass.stdout);
	assert.equal(parsedPass.ok, true);
	assert.equal(parsedPass.verdict, 'PASS');

	const cliFail = runScorecardCli(failFile);
	assert.equal(cliFail.status, 1, 'CLI exits 1 on HOLD V2.1 scorecard');
	assert.ok(isAscii(cliFail.stdout), 'CLI failure stdout is pure ASCII');
	const parsedFail = JSON.parse(cliFail.stdout);
	assert.equal(parsedFail.ok, false);
	assert.equal(parsedFail.verdict, 'HOLD V2.1');
});

// why: catches worktree pool failing to normalize file paths for lock collision or failing to reject parent-traversal and absolute paths
test('createWorktreePool normalizes POSIX paths, rejects traversal and absolute paths, and handles duplicate unit or release calls', () => {
	const pool = createWorktreePool({ maxSlots: 3 });
	const s1 = pool.acquire({ unitId: 'U1', files: ['src/a.mjs'] });
	assert.equal(s1.ok, true);

	// Equivalent normalized spellings must collide with U1's lock.
	for (const alias of ['src/sub/../a.mjs', './src//a.mjs', 'SRC\\A.MJS', 'src/a.mjs/']) {
		const res = pool.acquire({ unitId: 'U2', files: [alias] });
		assert.equal(res.ok, false, `normalized alias ${alias} must collide with src/a.mjs`);
	}

	// Unsafe traversal and absolute paths must be rejected fail-closed without consuming a slot.
	for (const badPath of ['../escape.mjs', 'a/../../escape.mjs', '/etc/passwd', 'C:/abs/file.mjs', '.', '..']) {
		const res = pool.acquire({ unitId: 'UBAD', files: [badPath] });
		assert.equal(res.ok, false, `unsafe path ${badPath} must be rejected`);
	}

	// Same unitId cannot hold two slots; unknown or double release fails closed.
	assert.equal(pool.acquire({ unitId: 'U1', files: ['src/other.mjs'] }).ok, false, 'active unitId cannot acquire a second slot');
	assert.equal(pool.release('slot-does-not-exist').ok, false, 'unknown slot release returns ok=false');
	assert.equal(pool.release(s1.slotId).ok, true);
	assert.equal(pool.release(s1.slotId).ok, false, 'double release returns ok=false');
});

// why: catches dedupTestRuns skipping units without SHAs or scorecard CLI failing open on missing or malformed files
test('dedupTestRuns never skips missing-SHA units and scorecard CLI fails closed on missing or malformed input files', () => {
	const res = dedupTestRuns(
		[
			{ id: 'U1', tests: ['tests/a.test.mjs'] },
			{ id: 'U2', sha: '', tests: ['tests/b.test.mjs'] },
		],
		{ lastRunShas: { U1: '', U2: '' }, shards: 2 }
	);
	assert.deepEqual(res.skipped, [], 'units without a non-empty SHA are never skipped');
	assert.deepEqual(res.shards.flat().sort(), ['tests/a.test.mjs', 'tests/b.test.mjs']);
	assert.throws(() => dedupTestRuns([], { shards: 0 }), /shards/i);

	const dir = kitTemp.makeTemp('scorecard-edge-');
	const badJsonFile = path.join(dir, 'bad.json');
	fs.writeFileSync(badJsonFile, '{bad json', 'utf8');
	for (const filePath of [path.join(dir, 'missing.json'), badJsonFile]) {
		const cli = runScorecardCli(filePath);
		assert.equal(cli.status, 1, `missing or malformed scorecard file exits 1: ${path.basename(filePath)}`);
		assert.ok(isAscii(cli.stdout));
		const parsed = JSON.parse(cli.stdout);
		assert.equal(parsed.ok, false);
		assert.equal(parsed.verdict, 'HOLD V2.1');
	}
});
