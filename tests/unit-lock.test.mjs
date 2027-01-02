// Unit U2 (v2.7.3): unit-lock.mjs --mint-m4b --plan-shards 4 Stage-0 serialization and Dashboard Finding #4 unit events.
import { test } from './harness.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { emitUnitEvent, planDeterministicShards } from '../user/kit-tools/unit-lock.mjs';
import { validateEvent } from '../user/kit-tools/contracts.mjs';

const req = createRequire(import.meta.url);
const kitTemp = req('../project/.claude/kit-temp.cjs');
const UNIT_LOCK = path.resolve('user/kit-tools/unit-lock.mjs');

function makeTempDir(prefix) {
	return fs.realpathSync.native(kitTemp.makeTemp(prefix));
}

function gitIn(dir, args) {
	const r = spawnSync('git', ['-C', dir, '-c', 'user.name=t', '-c', 'user.email=t@t', ...args], {
		encoding: 'utf8',
		windowsHide: true,
	});
	if (r.status !== 0) {
		throw new Error(`git ${args.join(' ')} failed (${r.status}): ${r.stderr || r.stdout}`);
	}
	return r.stdout.trim();
}

function makeGitRepo(prefix) {
	const dir = makeTempDir(prefix);
	gitIn(dir, ['init', '-q', '-b', 'feat/v273-test']);
	fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
	fs.writeFileSync(path.join(dir, 'src', 'a.mjs'), 'export const a = 1;\n');
	gitIn(dir, ['add', '.']);
	gitIn(dir, ['commit', '-qm', 'feat: initial commit']);
	return dir;
}

function cleanEventEnv(extra = {}) {
	const env = { ...process.env, ...extra };
	delete env.CI;
	delete env.GITHUB_ACTIONS;
	delete env.NODE_TEST_CONTEXT;
	delete env.KIT_NO_DASHBOARD;
	return env;
}

// why: catches planDeterministicShards failing to serialize tests/kit-helpers.mjs in Stage 0 or colliding across 4 shards
test('planDeterministicShards serializes tests/kit-helpers.mjs in Stage 0 with zero shard collisions', () => {
	const input = [
		'tests/z.test.mjs',
		'tests/kit-helpers.mjs',
		'tests/a.test.mjs',
		'tests/b.test.mjs',
		'tests/c.test.mjs',
		'tests/d.test.mjs',
		'tests/e.test.mjs',
		'tests/kit-helpers.mjs',
		'./tests/sub-helpers.cjs',
	];
	const plan = planDeterministicShards(input, 4, { serializeSharedHelpers: true });
	assert.equal(plan.ok, true);
	assert.equal(plan.numShards, 4);
	assert.deepEqual(plan.stage0Serialized, ['tests/kit-helpers.mjs', 'tests/sub-helpers.cjs']);
	assert.equal(plan.sharedHelperSerializedFirst, true);
	assert.equal(plan.sharedHelperCollisions, 0);
	assert.equal(plan.parallelShards.length, 4);

	const assigned = plan.parallelShards.flatMap((s) => s.files);
	assert.equal(assigned.length, 6);
	assert.equal(new Set(assigned).size, 6, 'each worker file must appear in exactly one shard');
	assert.ok(!assigned.includes('tests/kit-helpers.mjs'), 'tests/kit-helpers.mjs must not appear in parallel shards');
	assert.ok(!assigned.includes('tests/sub-helpers.cjs'), 'shared helper must not appear in parallel shards');

	// Determinism: reversed input order produces identical shard assignments.
	const planRev = planDeterministicShards([...input].reverse(), 4, { serializeSharedHelpers: true });
	assert.deepEqual(planRev, plan);

	assert.throws(() => planDeterministicShards(input, 0), RangeError);
	assert.throws(() => planDeterministicShards(input, 33), RangeError);
});

// why: catches CLI --mint-m4b --plan-shards 4 failing to emit deterministic Stage-0 shard JSON or accepting invalid shard counts
test('unit-lock CLI --mint-m4b --plan-shards 4 outputs deterministic Stage-0 plan and rejects bad shard counts', () => {
	const filesCsv = [
		'tests/kit-helpers.mjs',
		'tests/u1.test.mjs',
		'tests/u2.test.mjs',
		'tests/u3.test.mjs',
		'tests/u4.test.mjs',
		'tests/u5.test.mjs',
	].join(',');
	const r = spawnSync(process.execPath, [UNIT_LOCK, '--mint-m4b', '--plan-shards', '4', '--files', filesCsv], {
		encoding: 'utf8',
		windowsHide: true,
	});
	assert.equal(r.status, 0, `expected exit 0, got ${r.status}: ${r.stderr}`);
	const out = JSON.parse(r.stdout);
	assert.equal(out.mode, 'mint-m4b');
	assert.equal(out.ok, true);
	assert.equal(out.numShards, 4);
	assert.deepEqual(out.stage0Serialized, ['tests/kit-helpers.mjs']);
	assert.equal(out.sharedHelperSerializedFirst, true);
	assert.equal(out.sharedHelperCollisions, 0);
	assert.equal(out.parallelShards.length, 4);

	const badZero = spawnSync(process.execPath, [UNIT_LOCK, '--mint-m4b', '--plan-shards', '0'], {
		encoding: 'utf8',
		windowsHide: true,
	});
	assert.equal(badZero.status, 2);

	const badAlpha = spawnSync(process.execPath, [UNIT_LOCK, '--mint-m4b', '--plan-shards', 'abc'], {
		encoding: 'utf8',
		windowsHide: true,
	});
	assert.equal(badAlpha.status, 2);
});

// why: catches --mint-m4b --plan-shards 4 failing to read locked files from kit-unit-files.txt when --files is omitted
test('unit-lock CLI --mint-m4b --plan-shards 4 reads kit-unit-files.txt when --files is omitted', () => {
	const repo = makeGitRepo('unit-lock-m4b-');
	try {
		const testerRes = spawnSync(process.execPath, [
			UNIT_LOCK,
			'--no-board',
			'--tester',
			'--files',
			'tests/kit-helpers.mjs,tests/one.test.mjs,tests/two.test.mjs,tests/three.test.mjs,tests/four.test.mjs',
		], {
			cwd: repo,
			encoding: 'utf8',
			windowsHide: true,
		});
		assert.equal(testerRes.status, 0, testerRes.stderr);

		const planRes = spawnSync(process.execPath, [UNIT_LOCK, '--mint-m4b', '--plan-shards', '4'], {
			cwd: repo,
			encoding: 'utf8',
			windowsHide: true,
		});
		assert.equal(planRes.status, 0, planRes.stderr);
		const plan = JSON.parse(planRes.stdout);
		assert.deepEqual(plan.stage0Serialized, ['tests/kit-helpers.mjs']);
		assert.equal(plan.sharedHelperCollisions, 0);
		assert.equal(plan.parallelShards.flatMap((s) => s.files).length, 4);
	} finally {
		fs.rmSync(repo, { recursive: true, force: true });
	}
});

// why: catches Dashboard Finding #4 unit-lock and unit-close events being dropped or failing contracts validation
test('unit-lock and unit-close emit contracts-valid events into .git/kit-events.jsonl', () => {
	const repo = makeGitRepo('unit-lock-events-');
	try {
		const common = gitIn(repo, ['rev-parse', '--path-format=absolute', '--git-common-dir']);
		const head = gitIn(repo, ['rev-parse', 'HEAD']);
		const env = cleanEventEnv({
			KIT_SEAT_PROVIDER: 'anthropic',
			KIT_SEAT_MODEL: 'claude-sonnet-5-5',
			KIT_SEAT_EFFORT: 'medium',
			KIT_UNIT_LOCK_NO_BOARD: '1',
		});

		// 1. Direct emitUnitEvent for unit-lock and unit-close.
		const lockEmit = emitUnitEvent(common, {
			action: 'unit-lock',
			unit: 'U2',
			role: 'builder',
			buildKey: 'feat-v273-test',
			head,
			files: ['user/kit-tools/unit-lock.mjs', 'scripts/verify.mjs'],
			env: {},
		});
		assert.equal(lockEmit.ok, true, `lockEmit failed: ${JSON.stringify(lockEmit)}`);

		const closeEmit = emitUnitEvent(common, {
			action: 'unit-close',
			unit: 'U2',
			role: 'builder',
			buildKey: 'feat-v273-test',
			head,
			env: {},
		});
		assert.equal(closeEmit.ok, true, `closeEmit failed: ${JSON.stringify(closeEmit)}`);

		// 2. End-to-end CLI unit-lock (with KIT_SEAT_* set) and --unit-close.
		const cliLock = spawnSync(process.execPath, [UNIT_LOCK, '--stage', 'U2', head, '--files', 'src/a.mjs'], {
			cwd: repo,
			env,
			encoding: 'utf8',
			windowsHide: true,
		});
		assert.equal(cliLock.status, 0, cliLock.stderr);

		const cliClose = spawnSync(process.execPath, [UNIT_LOCK, '--unit-close', 'U2'], {
			cwd: repo,
			env,
			encoding: 'utf8',
			windowsHide: true,
		});
		assert.equal(cliClose.status, 0, cliClose.stderr);
		const closeOut = JSON.parse(cliClose.stdout);
		assert.equal(closeOut.ok, true);
		assert.equal(closeOut.action, 'unit-close');
		assert.equal(closeOut.unit, 'U2');

		// 3. Verify .git/kit-events.jsonl rows exist and pass contracts.validateEvent.
		const eventsPath = path.join(common, 'kit-events.jsonl');
		assert.ok(fs.existsSync(eventsPath), 'kit-events.jsonl must be written');
		const rows = fs.readFileSync(eventsPath, 'utf8')
			.split(/\r?\n/)
			.filter((l) => l.trim())
			.map((l) => JSON.parse(l));

		assert.ok(rows.length >= 5, `expected at least 5 event rows, got ${rows.length}`);
		for (const row of rows) {
			const verdict = validateEvent(row);
			assert.equal(verdict.ok, true, `invalid event row ${JSON.stringify(row)}: ${verdict.errors.join('; ')}`);
			assert.equal(row.stream, 'build');
		}
		assert.ok(rows.some((r) => r.kind === 'build-stage' && r.stage === 'unit-lock' && r.src === 'unit' && r.detail === 'stage U2'), 'CLI stage lock event must be recorded even when KIT_SEAT_* env is set');
		assert.ok(rows.some((r) => r.kind === 'unit-close' && r.unit === 'U2'), 'unit-close event must be recorded');
		assert.ok(rows.some((r) => r.kind === 'build-stage' && r.stage === 'unit-close' && r.src === 'unit' && r.detail === 'close U2'), 'build-stage unit-close event must be recorded');
	} finally {
		fs.rmSync(repo, { recursive: true, force: true });
	}
});
