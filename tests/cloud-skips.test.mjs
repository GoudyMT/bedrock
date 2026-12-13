// K274: cloud containers report an explicit skip for a test they cannot run, instead of failing it.
import { test, skipped } from './harness.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import kitTemp from '../project/.claude/kit-temp.cjs';

kitTemp.sessionRoot();

const ctx = (over) => ({ uid: 1000, remote: 'false', platform: 'linux', ...over });

// A child file exercises test() itself. The harness env of this run is not passed on: a selection or a map
// here would drop the fixture's test or record it into the outer map.
function runFixture(source, env) {
	const dir = kitTemp.makeTemp('cloud-skip-');
	const log = path.join(dir, 'ran.log');
	const file = path.join(dir, 'x.test.mjs');
	const harness = JSON.stringify(pathToFileURL(path.resolve('tests/harness.mjs')).href);
	fs.writeFileSync(file, `import { test } from ${harness};\nimport fs from 'node:fs';\nconst log = ${JSON.stringify(log)};\n${source}\n`);
	const { KIT_ONLY: _o, KIT_SHARD: _s, KIT_MAP_DIR: _m, KIT_TRACE_DIR: _td, KIT_MAP_ROOT: _mr, KIT_MAP_TEST: _t, KIT_RUN_AT: _a, KIT_PACK: _p, KIT_WINDOWS_SLICE: _w, KIT_TEST_PLATFORM: _pl, KIT_TEST_UID: _u, KIT_TEST_REMOTE: _r, NODE_TEST_CONTEXT: _c, ...base } = process.env;
	const r = spawnSync(process.execPath, ['--test', '--test-reporter=tap', '--test-concurrency=1', file], { cwd: dir, encoding: 'utf8', env: { ...base, KIT_MAP_OFF: '1', ...env } });
	return { status: r.status, stdout: r.stdout, stderr: r.stderr, log };
}

// why: guards rule:ci-gate (a cloud run fails a test that needs another machine)
// planted: {"file":"tests/harness.mjs","was":"name === 'posix' && live.platform === 'win32'","to":"name === 'posix' && live.platform === 'never'"}
// planted: {"file":"tests/harness.mjs","was":"name === 'non-root' && live.uid === 0","to":"name === 'non-root' && false"}
// planted: {"file":"tests/harness.mjs","was":"name === 'local-host' && live.remote === 'true'","to":"name === 'local-host' && live.remote === 'yes'"}
// planted: {"file":"tests/harness.mjs","was":"return {}; // no unmet need","to":"return { skip: 'skipped: needs posix' }; // no unmet need"}
test('K274 a missing need skips with skipped: needs that need and a met need runs', () => {
	assert.equal(skipped(['non-root'], ctx({ uid: 0 })).skip, 'skipped: needs non-root');
	assert.equal(skipped(['local-host'], ctx({ remote: 'true' })).skip, 'skipped: needs local-host');
	assert.equal(skipped(['posix'], ctx({ platform: 'win32' })).skip, 'skipped: needs posix');
	assert.equal(skipped('posix', ctx({ platform: 'win32' })).skip, 'skipped: needs posix');
	assert.deepEqual(skipped(['non-root', 'local-host'], ctx({ uid: 1000, remote: 'false' })), {});
	assert.deepEqual(skipped(['non-root', 'local-host'], ctx({ uid: 0, remote: 'true' })), { skip: 'skipped: needs non-root' });
});

// why: guards rule:ci-gate (a Windows cloud run executes a test that needs posix)
// planted: {"file":"tests/harness.mjs","was":"name === 'posix' && live.platform === 'win32'","to":"name === 'posix' && live.platform === 'never'"}
test('test() reports a posix need as skipped and does not run the body', () => {
	const r = runFixture("test('posix one', { needs: 'posix' }, () => { fs.appendFileSync(log, 'posix\\n'); });", { KIT_TEST_PLATFORM: 'win32' });
	assert.equal(r.status, 0, r.stdout + r.stderr);
	assert.match(r.stdout, /^ok \d+ - posix one # SKIP skipped: needs posix$/m);
	assert.equal(fs.existsSync(r.log), false);
});

// why: guards rule:ci-gate (a Linux run skips a test whose posix need is met)
// planted: {"file":"tests/harness.mjs","was":"return {}; // no unmet need","to":"return { skip: 'skipped: needs posix' }; // no unmet need"}
test('test() runs a posix need when the machine is not Windows', () => {
	const r = runFixture("test('posix one', { needs: 'posix' }, () => { fs.appendFileSync(log, 'posix\\n'); });", { KIT_TEST_PLATFORM: 'linux' });
	assert.equal(r.status, 0, r.stdout + r.stderr);
	assert.equal(fs.existsSync(r.log) ? fs.readFileSync(r.log, 'utf8') : '', 'posix\n');
});

// why: guards rule:ci-gate (a declared skip reason is replaced by a need)
// planted: {"file":"tests/harness.mjs","was":"needs !== undefined && own.skip === undefined","to":"needs !== undefined"}
test('test() keeps an explicit skip reason when a need would also skip', () => {
	const r = runFixture("test('kept', { skip: 'kept reason', needs: 'posix' }, () => { fs.appendFileSync(log, 'ran\\n'); });", { KIT_TEST_PLATFORM: 'win32' });
	assert.equal(r.status, 0, r.stdout + r.stderr);
	assert.match(r.stdout, /^ok \d+ - kept # SKIP kept reason$/m);
	assert.equal(fs.existsSync(r.log), false);
});

// why: guards rule:ci-gate (CLAUDE_CODE_REMOTE skips a local-host test when KIT_TEST_REMOTE is unset)
// planted: {"file":"tests/harness.mjs","was":"(process.env.CLAUDE_CODE_REMOTE || '')","to":"''"}
test('test() skips a local-host need under real CLAUDE_CODE_REMOTE when KIT_TEST_REMOTE is unset', () => {
	const remote = runFixture("test('local one', { needs: 'local-host' }, () => { fs.appendFileSync(log, 'local\\n'); });", { CLAUDE_CODE_REMOTE: 'true' });
	assert.equal(remote.status, 0, remote.stdout + remote.stderr);
	assert.match(remote.stdout, /^ok \d+ - local one # SKIP skipped: needs local-host$/m);
	assert.equal(fs.existsSync(remote.log), false);
	const local = runFixture("test('local one', { needs: 'local-host' }, () => { fs.appendFileSync(log, 'local\\n'); });", { CLAUDE_CODE_REMOTE: 'false' });
	assert.equal(local.status, 0, local.stdout + local.stderr);
	assert.equal(fs.existsSync(local.log) ? fs.readFileSync(local.log, 'utf8') : '', 'local\n');
});
