// #221-P3 Part (a): test-run single/two-file explicit fast-path clamps shards to 1.
import { test } from './harness.mjs';
import assert from 'node:assert/strict';
import cp from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import kitTemp from '../user/kit-tools/kit-temp.cjs';

const REPO_ROOT = path.resolve('.');
const TEST_RUN = path.join(REPO_ROOT, 'scripts', 'test-run.mjs');
const HARNESS_SRC = path.join(REPO_ROOT, 'tests', 'harness.mjs');

function mkFixture() {
	const dir = kitTemp.makeTemp('tr-fastpath-');
	fs.mkdirSync(path.join(dir, 'tests'), { recursive: true });
	fs.copyFileSync(HARNESS_SRC, path.join(dir, 'tests', 'harness.mjs'));
	for (const n of ['a', 'b', 'c']) {
		fs.writeFileSync(
			path.join(dir, 'tests', `${n}.test.mjs`),
			[
				"import { test } from './harness.mjs';",
				"import assert from 'node:assert/strict';",
				`// why: fixture test ${n} for shard clamping`,
				`test('fixture ${n}', () => { assert.equal(1, 1); });`,
				'',
			].join('\n'),
			'utf8',
		);
	}
	return dir;
}

function runTestRun(cwd, args) {
	return cp.spawnSync(process.execPath, [TEST_RUN, ...args], {
		cwd,
		encoding: 'utf8',
		env: { ...process.env, CI: '1', KIT_LOAD_GUARD_OFF: '1' },
	});
}

// why: catches unnecessary multi-shard process spawn on 1-2 explicit test files while preserving --shards for >=3 files or full suite
test('test-run clamps shards to 1 for 1-2 explicit files and preserves --shards for >=3 or full suite', () => {
	const dir = mkFixture();
	try {
		const fA = path.join(dir, 'tests', 'a.test.mjs');
		const fB = path.join(dir, 'tests', 'b.test.mjs');
		const fC = path.join(dir, 'tests', 'c.test.mjs');

		const r1 = runTestRun(dir, [fA]);
		assert.equal(r1.status, 0, r1.stderr || r1.stdout);
		assert.match(r1.stdout, /test-run: 1 shards, pass \d+, fail 0/, r1.stdout);

		const r2 = runTestRun(dir, [fA, fB]);
		assert.equal(r2.status, 0, r2.stderr || r2.stdout);
		assert.match(r2.stdout, /test-run: 1 shards, pass \d+, fail 0/, r2.stdout);

		// Explicit --shards overrides the default 1-2 file clamp (required by tests/harness.test.mjs shard-packing tests).
		const r1Explicit = runTestRun(dir, ['--shards', '2', fA]);
		assert.equal(r1Explicit.status, 0, r1Explicit.stderr || r1Explicit.stdout);
		assert.match(r1Explicit.stdout, /test-run: 2 shards, pass \d+, fail 0/, r1Explicit.stdout);

		const r3 = runTestRun(dir, ['--shards', '4', fA, fB, fC]);
		assert.equal(r3.status, 0, r3.stderr || r3.stdout);
		assert.match(r3.stdout, /test-run: 4 shards, pass \d+, fail 0/, r3.stdout);

		const rFull = runTestRun(dir, ['--shards', '3']);
		assert.equal(rFull.status, 0, rFull.stderr || rFull.stdout);
		assert.match(rFull.stdout, /test-run: 3 shards, pass \d+, fail 0/, rFull.stdout);
	} finally {
		fs.rmSync(dir, { recursive: true, force: true });
	}
});
