// Regression tests for v2.1.1 map-merge parity (M1..M4, K555 / EVT-0369).
// Each test exercises the real tool or test file under a live coverage-map trace environment.
import { test } from './harness.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import kitTemp from '../project/.claude/kit-temp.cjs';

kitTemp.sessionRoot();

const REPO = path.resolve('.');
const HARNESS_URL = pathToFileURL(path.resolve('tests/harness.mjs')).href;
const TRACE_URL = pathToFileURL(path.resolve('tests/map-trace.cjs')).href;
const RUNNER = path.resolve('scripts/test-run.mjs');
const FLOW_CHECK = path.resolve('user/kit-tools/flow-check.mjs');

function makeMapEnv(mapDir, id) {
	fs.mkdirSync(path.join(mapDir, id), { recursive: true });
	const { KIT_MAP_OFF: _off, KIT_SHARD: _s, KIT_ONLY: _o, KIT_PACK: _p, KIT_RUN_AT: _a, NODE_TEST_CONTEXT: _c, ...base } = process.env;
	return {
		...base,
		KIT_MAP_DIR: mapDir,
		KIT_TRACE_DIR: mapDir,
		KIT_MAP_TEST: id,
		NODE_OPTIONS: `${process.env.NODE_OPTIONS || ''} --import ${TRACE_URL}`.trim(),
	};
}

function readEntries(mapDir) {
	const p = path.join(mapDir, 'tests.jsonl');
	if (!fs.existsSync(p)) return [];
	return fs.readFileSync(p, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l));
}

// why: guards rule:ci-gate (M1 leak in user/kit-tools/unit-check.mjs: childEnv missing KIT_MAP_OFF=1)
test('M1 unit-check.mjs sets KIT_MAP_OFF=1 and leaks zero fixture entries under map-trace', () => {
	const mapDir = kitTemp.makeTemp('m1-unit-map-');
	const repo = kitTemp.makeTemp('m1-unit-repo-');
	const out = path.join(repo, 'seen-env.json');
	fs.mkdirSync(path.join(repo, 'src'), { recursive: true });
	fs.mkdirSync(path.join(repo, 'tests'), { recursive: true });
	fs.writeFileSync(path.join(repo, 'src', 'add.mjs'), 'export function add(a, b) { return a + b; }\n');
	fs.writeFileSync(
		path.join(repo, 'tests', 'a.test.mjs'),
		`import { test } from ${JSON.stringify(HARNESS_URL)};\nimport assert from 'node:assert/strict';\nimport fs from 'node:fs';\nimport { add } from '../src/add.mjs';\ntest('a hollow one', () => {\n\tfs.writeFileSync(${JSON.stringify(out)}, JSON.stringify({ off: process.env.KIT_MAP_OFF || null, dir: process.env.KIT_MAP_DIR || null }));\n\tassert.equal(add(1, 2), 3);\n});\n`,
	);
	const probe = path.join(repo, 'run-probe.mjs');
	const unitUrl = pathToFileURL(path.resolve('user/kit-tools/unit-check.mjs')).href;
	fs.writeFileSync(
		probe,
		`import { autoProveForTest } from ${JSON.stringify(unitUrl)};\nconst r = autoProveForTest(${JSON.stringify(repo)}, 'tests/a.test.mjs', 'a hollow one', ['src/add.mjs']);\nif (r.faults.length) { console.error(r.faults.join('\\n')); process.exit(1); }\n`,
	);
	const r = spawnSync(process.execPath, [probe], { cwd: repo, encoding: 'utf8', env: makeMapEnv(mapDir, 'outer-unit') });
	assert.equal(r.status, 0, r.stdout + r.stderr);
	const seen = JSON.parse(fs.readFileSync(out, 'utf8'));
	assert.equal(seen.off, '1', 'unit-check child must receive KIT_MAP_OFF=1');
	assert.equal(seen.dir, null, 'unit-check child must not receive KIT_MAP_DIR');
	assert.deepEqual(readEntries(mapDir), [], 'unit-check fixture must not write to outer tests.jsonl');
});

// why: guards rule:ci-gate (M1 leak in user/kit-tools/flow-check.mjs: cleanEnv missing KIT_MAP_OFF=1)
test('M1 flow-check.mjs sets KIT_MAP_OFF=1 and leaks zero fixture entries under map-trace', () => {
	const mapDir = kitTemp.makeTemp('m1-flow-map-');
	const repo = kitTemp.makeTemp('m1-flow-repo-');
	const out = path.join(repo, 'seen-env.json');
	fs.mkdirSync(path.join(repo, 'src'), { recursive: true });
	fs.mkdirSync(path.join(repo, 'tests'), { recursive: true });
	fs.writeFileSync(path.join(repo, 'src', 'val.mjs'), 'export const VAL = 42;\n');
	fs.writeFileSync(
		path.join(repo, 'tests', 'f.test.mjs'),
		`import { test } from ${JSON.stringify(HARNESS_URL)};\nimport assert from 'node:assert/strict';\nimport fs from 'node:fs';\nimport { VAL } from '../src/val.mjs';\ntest('checks val', () => {\n\tfs.writeFileSync(${JSON.stringify(out)}, JSON.stringify({ off: process.env.KIT_MAP_OFF || null, dir: process.env.KIT_MAP_DIR || null }));\n\tassert.equal(VAL, 42);\n});\n`,
	);
	const faultsFile = path.join(repo, 'faults.json');
	fs.writeFileSync(faultsFile, JSON.stringify([{ id: 'F1', file: 'src/val.mjs', was: '42', to: '99', testFile: 'tests/f.test.mjs', testName: 'checks val' }]));
	const g = (a) => spawnSync('git', a, { cwd: repo, encoding: 'utf8' });
	assert.equal(g(['init', '-q', '-b', 'main']).status, 0);
	assert.equal(g(['add', '.']).status, 0);
	assert.equal(g(['-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-qm', 'init']).status, 0);
	const r = spawnSync(process.execPath, [FLOW_CHECK, 'break', faultsFile, '--json'], { cwd: repo, encoding: 'utf8', env: makeMapEnv(mapDir, 'outer-flow') });
	assert.equal(r.status, 0, r.stdout + r.stderr);
	const seen = JSON.parse(fs.readFileSync(out, 'utf8'));
	assert.equal(seen.off, '1', 'flow-check child must receive KIT_MAP_OFF=1');
	assert.equal(seen.dir, null, 'flow-check child must not receive KIT_MAP_DIR');
	assert.deepEqual(readEntries(mapDir), [], 'flow-check fixture must not write to outer tests.jsonl');
});

// why: guards rule:ci-gate (M1 leak in tests/cloud-skips.test.mjs: runFixture missing KIT_MAP_OFF=1)
// planted: {"file":"tests/map-trace.cjs","was":"if (options && typeof options === 'object' && options.env && !options.env.KIT_MAP_OFF) {","to":"if (options && typeof options === 'object' && options.env) { options.env.KIT_MAP_DIR = process.env.KIT_MAP_DIR; delete options.env.KIT_MAP_OFF;"}
test('M1 cloud-skips.test.mjs leaks zero fixture entries under map-trace', () => {
	const mapDir = kitTemp.makeTemp('m1-cloud-map-');
	const env = makeMapEnv(mapDir, 'outer-cloud');
	const r = spawnSync(
		process.execPath,
		['--test', '--test-name-pattern=^test\\(\\) runs a posix need when the machine is not Windows$', path.resolve('tests/cloud-skips.test.mjs')],
		{ cwd: REPO, encoding: 'utf8', env },
	);
	assert.equal(r.status, 0, r.stdout + r.stderr);
	const leaked = readEntries(mapDir).filter((e) => e.file !== 'tests/cloud-skips.test.mjs');
	assert.deepEqual(leaked, [], `cloud-skips fixture leaked into tests.jsonl: ${JSON.stringify(leaked)}`);
});

// why: guards rule:ci-gate (M1 leak in tests/lane-state.test.mjs: limit test missing KIT_MAP_OFF=1)
// planted: {"file":"tests/map-trace.cjs","was":"if (options && typeof options === 'object' && options.env && !options.env.KIT_MAP_OFF) {","to":"if (options && typeof options === 'object' && options.env) { options.env.KIT_MAP_DIR = process.env.KIT_MAP_DIR; delete options.env.KIT_MAP_OFF;"}
test('M1 lane-state.test.mjs leaks zero fixture entries under map-trace', () => {
	const mapDir = kitTemp.makeTemp('m1-lane-map-');
	const env = makeMapEnv(mapDir, 'outer-lane');
	const r = spawnSync(
		process.execPath,
		['--test', '--test-name-pattern=a fast-lane test over its time limit fails', path.resolve('tests/lane-state.test.mjs')],
		{ cwd: REPO, encoding: 'utf8', env },
	);
	assert.equal(r.status, 0, r.stdout + r.stderr);
	const leaked = readEntries(mapDir).filter((e) => e.file !== 'tests/lane-state.test.mjs');
	assert.deepEqual(leaked, [], `lane-state fixture leaked into tests.jsonl: ${JSON.stringify(leaked)}`);
});

// why: guards rule:ci-gate (M2 KIT_TRACE_DIR split in tests/map-trace.cjs: never re-inject KIT_MAP_DIR into children)
test('M2 map-trace.cjs propagates KIT_TRACE_DIR for reads without re-injecting KIT_MAP_DIR', () => {
	const mapDir = kitTemp.makeTemp('m2-trace-map-');
	const id = 'outer-m2';
	fs.mkdirSync(path.join(mapDir, id), { recursive: true });
	const scratch = kitTemp.makeTemp('m2-scratch-');
	const target = path.join(scratch, 'data.txt');
	const out = path.join(scratch, 'child-env.json');
	fs.writeFileSync(target, 'hello');
	const grandchild = path.join(scratch, 'grandchild.mjs');
	fs.writeFileSync(
		grandchild,
		`import fs from 'node:fs';\nfs.readFileSync(${JSON.stringify(target)}, 'utf8');\nfs.writeFileSync(${JSON.stringify(out)}, JSON.stringify({ mapDir: process.env.KIT_MAP_DIR || null, traceDir: process.env.KIT_TRACE_DIR || null, mapTest: process.env.KIT_MAP_TEST || null }));\n`,
	);
	const parent = path.join(scratch, 'parent.mjs');
	fs.writeFileSync(
		parent,
		`import { spawnSync } from 'node:child_process';\nconst { KIT_MAP_DIR: _m, KIT_TRACE_DIR: _t, KIT_MAP_TEST: _mt, ...clean } = process.env;\nconst r = spawnSync(process.execPath, [${JSON.stringify(grandchild)}], { env: clean, encoding: 'utf8' });\nif (r.status !== 0) { console.error(r.stderr); process.exit(1); }\n`,
	);
	const r = spawnSync(process.execPath, [parent], { cwd: scratch, encoding: 'utf8', env: makeMapEnv(mapDir, id) });
	assert.equal(r.status, 0, r.stdout + r.stderr);
	const seen = JSON.parse(fs.readFileSync(out, 'utf8'));
	assert.equal(seen.mapDir, null, 'map-trace must never re-inject KIT_MAP_DIR into child env');
	assert.equal(seen.traceDir, mapDir, 'map-trace must propagate KIT_TRACE_DIR into child env');
	assert.equal(seen.mapTest, id, 'map-trace must propagate KIT_MAP_TEST into child env');
	const readFiles = fs.readdirSync(path.join(mapDir, id)).filter((f) => f.startsWith('reads-'));
	assert.ok(readFiles.length > 0, 'grandchild reads must still be recorded under KIT_TRACE_DIR');
	const recorded = readFiles.map((f) => fs.readFileSync(path.join(mapDir, id, f), 'utf8')).join('\n');
	assert.ok(recorded.includes('data.txt'), 'grandchild read of data.txt must be recorded');
});

// why: guards rule:ci-gate (M3 KIT_MAP_ROOT boundary in tests/harness.mjs)
// planted: {"file":"tests/harness.mjs","was":"process.env.KIT_MAP_OFF || !IN_MAP_ROOT","to":"process.env.KIT_MAP_OFF"}
test('M3 harness.mjs refuses to map test files outside KIT_MAP_ROOT and maps those inside', () => {
	const mapDir = kitTemp.makeTemp('m3-map-');
	const root = kitTemp.makeTemp('m3-root-');
	const outside = kitTemp.makeTemp('m3-outside-');
	fs.mkdirSync(path.join(root, 'tests'), { recursive: true });
	const insideFile = path.join(root, 'tests', 'in.test.mjs');
	const outsideFile = path.join(outside, 'out.test.mjs');
	fs.writeFileSync(insideFile, `import { test } from ${JSON.stringify(HARNESS_URL)};\ntest('inside', () => {});\n`);
	fs.writeFileSync(outsideFile, `import { test } from ${JSON.stringify(HARNESS_URL)};\ntest('outside', () => {});\n`);
	const { KIT_MAP_OFF: _off, KIT_SHARD: _s, KIT_ONLY: _o, KIT_PACK: _p, KIT_RUN_AT: _a, NODE_TEST_CONTEXT: _c, ...base } = process.env;
	const env = { ...base, KIT_MAP_DIR: mapDir, KIT_MAP_ROOT: root, KIT_REPO: root };
	const rOut = spawnSync(process.execPath, ['--test', outsideFile], { cwd: outside, encoding: 'utf8', env });
	assert.equal(rOut.status, 0, rOut.stdout + rOut.stderr);
	assert.deepEqual(readEntries(mapDir), [], 'outside test file must not be recorded when KIT_MAP_ROOT is set');
	const rIn = spawnSync(process.execPath, ['--test', insideFile], { cwd: root, encoding: 'utf8', env });
	assert.equal(rIn.status, 0, rIn.stdout + rIn.stderr);
	const entries = readEntries(mapDir);
	assert.equal(entries.length, 1);
	assert.equal(entries[0].file, 'tests/in.test.mjs');
	assert.equal(entries[0].name, 'inside');
});

// why: guards rule:ci-gate (M4 buildMap() phantom entry.file throw and test-run.mjs stripping KIT_TRACE_DIR/KIT_MAP_ROOT)
test('M4 test-run.mjs buildMap fails closed on phantom entry.file and strips KIT_TRACE_DIR and KIT_MAP_ROOT', async () => {
	const mod = await import('../scripts/test-run.mjs');
	assert.equal(typeof mod.buildMap, 'function', 'buildMap must be exported from scripts/test-run.mjs');
	const root = kitTemp.makeTemp('m4-root-');
	const mapDir = kitTemp.makeTemp('m4-map-');
	fs.mkdirSync(path.join(mapDir, '1-0'), { recursive: true });
	fs.writeFileSync(path.join(mapDir, 'tests.jsonl'), JSON.stringify({ id: '1-0', file: 'tests/a.test.mjs', name: 'a hollow one' }) + '\n');
	assert.throws(
		() => mod.buildMap(mapDir, root, '0'.repeat(40)),
		/phantom|does not exist/i,
		'buildMap must throw on phantom entry.file',
	);

	// Also verify test-run.mjs strips outer KIT_TRACE_DIR and KIT_MAP_ROOT from non-map child runs.
	const dumpRepo = kitTemp.makeTemp('m4-strip-');
	const dumpOut = path.join(dumpRepo, 'env.json');
	fs.mkdirSync(path.join(dumpRepo, 'tests'), { recursive: true });
	const tf = path.join(dumpRepo, 'tests', 'env.test.mjs');
	fs.writeFileSync(
		tf,
		`import { test } from ${JSON.stringify(HARNESS_URL)};\nimport fs from 'node:fs';\ntest('dumps env', () => {\n\tfs.writeFileSync(${JSON.stringify(dumpOut)}, JSON.stringify({ traceDir: process.env.KIT_TRACE_DIR || null, mapRoot: process.env.KIT_MAP_ROOT || null, mapDir: process.env.KIT_MAP_DIR || null }));\n});\n`,
	);
	const { KIT_WINDOWS_SLICE: _w, ...base } = process.env;
	const r = spawnSync(process.execPath, [RUNNER, '--shards', '1', tf], {
		cwd: dumpRepo,
		encoding: 'utf8',
		env: { ...base, CI: 'true', KIT_LOAD_GUARD_OFF: '1', KIT_TRACE_DIR: mapDir, KIT_MAP_ROOT: root, KIT_MAP_DIR: mapDir },
	});
	assert.equal(r.status, 0, r.stdout + r.stderr);
	const seen = JSON.parse(fs.readFileSync(dumpOut, 'utf8'));
	assert.equal(seen.traceDir, null, 'test-run must strip outer KIT_TRACE_DIR');
	assert.equal(seen.mapRoot, null, 'test-run must strip outer KIT_MAP_ROOT');
	assert.equal(seen.mapDir, null, 'test-run must strip outer KIT_MAP_DIR');
});

// why: guards rule:kit-standards (KIT_* strippers preserve KIT_MAP_OFF=1)
// why: guards rule:kit-standards (map-merge parity)
// planted: {"file":"user/kit-tools/unit-check.mjs","was":"KIT_MAP_OFF: '1' });","to":"});"}
test('EVT-0369 M7 every KIT_* env stripper in scripts/ and user/kit-tools/ explicitly sets KIT_MAP_OFF', () => {
	const roots = [path.join(REPO, 'scripts'), path.join(REPO, 'user', 'kit-tools')];
	const files = [];
	const walk = (dir) => {
		if (!fs.existsSync(dir)) return;
		for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
			const full = path.join(dir, e.name);
			if (e.isDirectory()) walk(full);
			else if (/\.(mjs|cjs|js)$/.test(e.name)) files.push(full);
		}
	};
	for (const r of roots) walk(r);

	const stripperRe = /\/\^KIT_|startsWith\(['"]KIT_['"]\)|delete\s+[A-Za-z_$][\w$.]*\[['"]KIT_/;
	const offenders = [];
	for (const file of files) {
		const text = fs.readFileSync(file, 'utf8');
		if (!stripperRe.test(text)) continue;
		if (!/KIT_MAP_OFF\s*[:=]\s*['"]1['"]/.test(text)) {
			offenders.push(path.relative(REPO, file).split(path.sep).join('/'));
		}
	}
	assert.deepEqual(offenders, [], `KIT_* env strippers missing KIT_MAP_OFF='1': ${offenders.join(', ')}`);
});

// why: guards rule:kit-standards (full-matrix CI batching prose and <=14000B size cap)
test('U6 rules/testing.md and skill twins carry Full-Matrix CI batching prose and stay <=14000B', () => {
	const targets = [
		'rules/testing.md',
		'user/skills/agent-team-build/SKILL.md',
		'project/.agents/skills/agent-team-build/SKILL.md',
		'user/skills/pr-body/SKILL.md',
		'project/.agents/skills/pr-body/SKILL.md',
	];
	for (const rel of targets) {
		const abs = path.join(REPO, ...rel.split('/'));
		assert.ok(fs.existsSync(abs), `${rel} must exist`);
		const buf = fs.readFileSync(abs);
		assert.ok(buf.length <= 14000, `${rel} is ${buf.length} B, over the 14000 B cap`);
		const text = buf.toString('utf8');
		assert.match(text, /full[- ]matrix|ci\s+batch|batch(?:ed|ing)?\s+ci/i, `${rel} must include Full-Matrix CI batching prose`); // pin: 1
	}
});
