// Unit tests for buffered and deduplicated read tracing in tests/map-trace.cjs.
import { test } from './harness.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import kitTemp from '../project/.claude/kit-temp.cjs';

kitTemp.sessionRoot();

const TRACE_PATH = path.resolve('tests/map-trace.cjs');
const TRACE_URL = pathToFileURL(TRACE_PATH).href;

function traceEnv(traceDir, testId, { viaNodeOptions = false } = {}) {
	const {
		KIT_MAP_DIR: _md,
		KIT_MAP_OFF: _off,
		KIT_MAP_ROOT: _mr,
		KIT_MAP_TEST: _mt,
		KIT_TRACE_DIR: _td,
		KIT_SHARD: _s,
		KIT_ONLY: _o,
		KIT_PACK: _p,
		KIT_RUN_AT: _a,
		NODE_TEST_CONTEXT: _c,
		NODE_OPTIONS: _no,
		...base
	} = process.env;
	return {
		...base,
		KIT_TRACE_DIR: traceDir,
		KIT_MAP_TEST: testId,
		...(viaNodeOptions ? { NODE_OPTIONS: `--import ${TRACE_URL}` } : {}),
	};
}

// why: guards rule:ci-gate (buffered and deduplicated reads in tests/map-trace.cjs prevent sync append storms)
test('map-trace buffers and deduplicates repeated file and directory reads until exit', () => {
	const traceDir = kitTemp.makeTemp('map-trace-dedup-');
	const scratch = kitTemp.makeTemp('map-trace-scratch-');
	const testId = 't-dedup';
	fs.mkdirSync(path.join(traceDir, testId), { recursive: true });
	const fileA = path.join(scratch, 'alpha.txt');
	const dirA = path.join(scratch, 'sub');
	fs.mkdirSync(dirA, { recursive: true });
	fs.writeFileSync(fileA, 'alpha');
	const report = path.join(scratch, 'report.json');
	const script = path.join(scratch, 'run.mjs');
	fs.writeFileSync(
		script,
		`import fs from 'node:fs';
import path from 'node:path';
const fileA = ${JSON.stringify(fileA)};
const dirA = ${JSON.stringify(dirA)};
for (let i = 0; i < 20; i++) fs.readFileSync(fileA, 'utf8');
for (let i = 0; i < 10; i++) fs.readdirSync(dirA);
const readsFile = path.join(${JSON.stringify(path.join(traceDir, testId))}, \`reads-\${process.pid}.txt\`);
const existedBeforeExit = fs.existsSync(readsFile);
fs.writeFileSync(${JSON.stringify(report)}, JSON.stringify({ pid: process.pid, existedBeforeExit }));
`,
	);
	const r = spawnSync(process.execPath, ['--require', TRACE_PATH, script], {
		cwd: scratch,
		encoding: 'utf8',
		env: traceEnv(traceDir, testId),
	});
	assert.equal(r.status, 0, r.stdout + r.stderr);
	const { pid, existedBeforeExit } = JSON.parse(fs.readFileSync(report, 'utf8'));
	assert.equal(existedBeforeExit, false, 'reads file must stay buffered in memory until flush or exit');
	const readsPath = path.join(traceDir, testId, `reads-${pid}.txt`);
	assert.ok(fs.existsSync(readsPath), 'process exit must flush buffered reads');
	const lines = fs.readFileSync(readsPath, 'utf8').split('\n').filter(Boolean);
	const expectedFile = path.resolve(fileA);
	const expectedDir = path.resolve(dirA) + path.sep;
	assert.equal(lines.filter((l) => l === expectedFile).length, 1, 'duplicate file reads must be deduplicated to 1 line');
	assert.equal(lines.filter((l) => l === expectedDir).length, 1, 'duplicate dir reads must be deduplicated to 1 line with trailing separator');
});

// why: guards rule:ci-gate (switching KIT_MAP_TEST flushes prior test reads without cross-contamination)
test('map-trace flushes prior test on KIT_MAP_TEST switch and flushes final test on exit', () => {
	const traceDir = kitTemp.makeTemp('map-trace-switch-');
	const scratch = kitTemp.makeTemp('map-trace-switch-scratch-');
	fs.mkdirSync(path.join(traceDir, 't1'), { recursive: true });
	fs.mkdirSync(path.join(traceDir, 't2'), { recursive: true });
	const fileA = path.join(scratch, 'a.txt');
	const fileB = path.join(scratch, 'b.txt');
	fs.writeFileSync(fileA, 'a');
	fs.writeFileSync(fileB, 'b');
	const report = path.join(scratch, 'report.json');
	const script = path.join(scratch, 'switch.mjs');
	fs.writeFileSync(
		script,
		`import fs from 'node:fs';
import path from 'node:path';
const t1File = path.join(${JSON.stringify(path.join(traceDir, 't1'))}, \`reads-\${process.pid}.txt\`);
const t2File = path.join(${JSON.stringify(path.join(traceDir, 't2'))}, \`reads-\${process.pid}.txt\`);
fs.readFileSync(${JSON.stringify(fileA)}, 'utf8');
fs.readFileSync(${JSON.stringify(fileA)}, 'utf8');
const t1BeforeSwitch = fs.existsSync(t1File);
process.env.KIT_MAP_TEST = 't2';
fs.readFileSync(${JSON.stringify(fileB)}, 'utf8');
fs.readFileSync(${JSON.stringify(fileB)}, 'utf8');
const t1AfterSwitch = fs.existsSync(t1File);
const t2BeforeExit = fs.existsSync(t2File);
fs.writeFileSync(${JSON.stringify(report)}, JSON.stringify({ pid: process.pid, t1BeforeSwitch, t1AfterSwitch, t2BeforeExit }));
`,
	);
	const r = spawnSync(process.execPath, ['--require', TRACE_PATH, script], {
		cwd: scratch,
		encoding: 'utf8',
		env: traceEnv(traceDir, 't1'),
	});
	assert.equal(r.status, 0, r.stdout + r.stderr);
	const { pid, t1BeforeSwitch, t1AfterSwitch, t2BeforeExit } = JSON.parse(fs.readFileSync(report, 'utf8'));
	assert.equal(t1BeforeSwitch, false, 't1 reads must remain buffered before switch');
	assert.equal(t1AfterSwitch, true, 'switching KIT_MAP_TEST must flush t1 reads immediately');
	assert.equal(t2BeforeExit, false, 't2 reads must remain buffered until process exit');

	const t1Lines = fs.readFileSync(path.join(traceDir, 't1', `reads-${pid}.txt`), 'utf8').split('\n').filter(Boolean);
	const t2Lines = fs.readFileSync(path.join(traceDir, 't2', `reads-${pid}.txt`), 'utf8').split('\n').filter(Boolean);
	const absA = path.resolve(fileA);
	const absB = path.resolve(fileB);
	assert.equal(t1Lines.filter((l) => l === absA).length, 1, 't1 must record fileA once');
	assert.equal(t1Lines.includes(absB), false, 't1 must not contain t2 reads');
	assert.equal(t2Lines.filter((l) => l === absB).length, 1, 't2 must record fileB once on exit');
	assert.equal(t2Lines.includes(absA), false, 't2 must not contain t1 reads');
});

// why: guards rule:ci-gate (child processes still write their own reads-<childPid>.txt and missing dirs do not throw)
test('map-trace records child process reads in reads-<childPid>.txt and tolerates missing test dir', () => {
	const traceDir = kitTemp.makeTemp('map-trace-child-');
	const scratch = kitTemp.makeTemp('map-trace-child-scratch-');
	const testId = 't-child';
	fs.mkdirSync(path.join(traceDir, testId), { recursive: true });
	const parentData = path.join(scratch, 'parent.txt');
	const childData = path.join(scratch, 'child.txt');
	fs.writeFileSync(parentData, 'p');
	fs.writeFileSync(childData, 'c');
	const pidsOut = path.join(scratch, 'pids.json');
	const childScript = path.join(scratch, 'child.mjs');
	fs.writeFileSync(
		childScript,
		`import fs from 'node:fs';
import path from 'node:path';
fs.readFileSync(${JSON.stringify(childData)}, 'utf8');
const childReadsFile = path.join(${JSON.stringify(path.join(traceDir, testId))}, \`reads-\${process.pid}.txt\`);
process.stdout.write(JSON.stringify({ childPid: process.pid, childExistedBeforeExit: fs.existsSync(childReadsFile) }));
`,
	);
	const parentScript = path.join(scratch, 'parent.mjs');
	fs.writeFileSync(
		parentScript,
		`import fs from 'node:fs';
import { spawnSync } from 'node:child_process';
fs.readFileSync(${JSON.stringify(parentData)}, 'utf8');
const { KIT_TRACE_DIR: _td, KIT_MAP_TEST: _mt, ...clean } = process.env;
const r = spawnSync(process.execPath, [${JSON.stringify(childScript)}], { env: clean, encoding: 'utf8' });
if (r.status !== 0) { console.error(r.stderr); process.exit(1); }
const childInfo = JSON.parse(r.stdout.trim());
fs.writeFileSync(${JSON.stringify(pidsOut)}, JSON.stringify({ parentPid: process.pid, ...childInfo }));
`,
	);
	const r = spawnSync(process.execPath, [parentScript], {
		cwd: scratch,
		encoding: 'utf8',
		env: traceEnv(traceDir, testId, { viaNodeOptions: true }),
	});
	assert.equal(r.status, 0, r.stdout + r.stderr);
	const { parentPid, childPid, childExistedBeforeExit } = JSON.parse(fs.readFileSync(pidsOut, 'utf8'));
	assert.notEqual(parentPid, childPid);
	assert.equal(childExistedBeforeExit, false, 'child reads must stay buffered until child process exit');
	const parentReads = fs.readFileSync(path.join(traceDir, testId, `reads-${parentPid}.txt`), 'utf8').split('\n').filter(Boolean);
	const childReads = fs.readFileSync(path.join(traceDir, testId, `reads-${childPid}.txt`), 'utf8').split('\n').filter(Boolean);
	assert.ok(parentReads.includes(path.resolve(parentData)), 'parent reads-<pid>.txt must contain parent read');
	assert.ok(childReads.includes(path.resolve(childData)), 'child reads-<childPid>.txt must contain child read');

	// Missing test directory on exit flush must be swallowed cleanly without non-zero exit.
	const missingScript = path.join(scratch, 'missing.mjs');
	fs.writeFileSync(missingScript, `import fs from 'node:fs';\nfs.readFileSync(${JSON.stringify(parentData)}, 'utf8');\n`);
	const rMissing = spawnSync(process.execPath, ['--require', TRACE_PATH, missingScript], {
		cwd: scratch,
		encoding: 'utf8',
		env: traceEnv(traceDir, 'nonexistent-test-dir'),
	});
	assert.equal(rMissing.status, 0, rMissing.stdout + rMissing.stderr);
});
