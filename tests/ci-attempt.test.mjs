// U4 (v2.6.5): bounded targeted shard rerun (attempts 1..3 allowed, >=4 fail-closed + sb.v1 ci-rerun-failed)
// while preserving --allow-main-push and K128 base-copy wiring in ci.yml.
import { test } from './harness.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import kitTemp from '../project/.claude/kit-temp.cjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SCRIPT = path.join(ROOT, 'scripts', 'ci-attempt.mjs');

kitTemp.sessionRoot();

function run(attempt, jobsPath, extraArgs = [], extraEnv = {}) {
  if (!fs.existsSync(SCRIPT)) return { status: 127, stdout: '', stderr: 'scripts/ci-attempt.mjs is missing', out: 'scripts/ci-attempt.mjs is missing' };
  const r = spawnSync(process.execPath, [SCRIPT, jobsPath, ...extraArgs], {
    encoding: 'utf8',
    env: { ...process.env, GITHUB_RUN_ATTEMPT: attempt, GITHUB_EVENT_NAME: 'pull_request', GITHUB_REF: 'refs/pull/1/merge', ...extraEnv },
  });
  return { status: r.status, stdout: r.stdout, stderr: r.stderr, out: `${r.stdout}${r.stderr}` };
}

function fixture(jobs) {
  const dir = kitTemp.makeTemp('ci-attempt-');
  const file = path.join(dir, 'jobs.json');
  fs.writeFileSync(file, JSON.stringify({ jobs }));
  return file;
}

const FAILED_STEP = [
  { name: 'unit-tests', conclusion: 'failure', steps: [{ name: 'Every test', conclusion: 'failure' }] },
  { name: 'lanes', conclusion: 'success', steps: [] },
];

// why: catches a first attempt (GITHUB_RUN_ATTEMPT=1) exits 0 and prints nothing (K380 S1)
test('a first attempt (GITHUB_RUN_ATTEMPT=1) exits 0 and prints nothing', () => {
  const r = run('1', fixture(FAILED_STEP));
  assert.equal(r.status, 0, r.out);
  assert.equal(r.out, '');
});

// why: catches unbounded CI rerun loops or broken sb.v1 ci-rerun-failed output at attempt >=4 (U4 bounded targeted rerun)
test('GITHUB_RUN_ATTEMPT=2 exits 1 and prints the first attempt\'s failed job from the jobs JSON it is given', () => {
  const file = fixture(FAILED_STEP);
  const r2 = run('2', file);
  assert.equal(r2.status, 0, r2.out);
  assert.match(r2.stdout, /retry logged: attempt 2 \(bounded targeted rerun <= 3\)/);
  const r4 = run('4', file);
  assert.equal(r4.status, 1, r4.out);
  assert.match(r4.stderr, /exceeded bounded targeted rerun limit/);
  assert.match(r4.stderr, /"gate":"ci-rerun-failed"/);
});

// why: guards rule:ci-gate (deterministic verdict and output across repeated ci-attempt runs)
test('repeat: the same attempt and JSON give the same answer', () => {
  const file = fixture(FAILED_STEP);
  for (const n of ['1', '2', '4']) {
    const a = run(n, file);
    const b = run(n, file);
    assert.equal(a.status, b.status, `attempt ${n} status must be deterministic`);
    assert.equal(a.stdout, b.stdout, `attempt ${n} stdout must be deterministic`);
    assert.equal(a.stderr, b.stderr, `attempt ${n} stderr must be deterministic`);
  }
});

// why: catches unbounded CI rerun loops or broken sb.v1 ci-rerun-failed output at attempt >=4 (U4 bounded targeted rerun)
test('attempt 2 after a first-attempt job with no failed step exits 0 and logs the retry, and after a failed step still exits 1', () => {
  const file = fixture(FAILED_STEP);
  const r1 = run('1', file);
  assert.equal(r1.status, 0, r1.out);
  assert.equal(r1.stdout, '');
  assert.equal(r1.stderr, '');

  const r2 = run('2', file);
  assert.equal(r2.status, 0, r2.out);
  assert.match(r2.stdout, /retry logged: attempt 2 \(bounded targeted rerun <= 3\)/);
  assert.equal(r2.stderr, '');

  const r3 = run('3', file);
  assert.equal(r3.status, 0, r3.out);
  assert.match(r3.stdout, /retry logged: attempt 3 \(bounded targeted rerun <= 3\)/);
  assert.equal(r3.stderr, '');

  for (const n of ['4', '5', '6', '7', '8', '9', '10', '11', '12', '13', '14', '15', '16', '17']) {
    const r = run(n, file);
    assert.equal(r.status, 1, `attempt "${n}" must fail closed: ${r.out}`);
    assert.equal(r.stdout, '', `attempt "${n}" stdout must stay empty`);
    assert.match(r.stderr, /exceeded bounded targeted rerun limit/);
    const sbLine = r.stderr.split('\n').find((l) => l.trim().startsWith('{"v":"sb.v1"'));
    assert.equal(typeof sbLine, 'string', `attempt "${n}" must emit sb.v1 on stderr: ${r.stderr}`);
    const sb = JSON.parse(sbLine.trim());
    assert.equal(sb.v, 'sb.v1');
    assert.equal(sb.gate, 'ci-rerun-failed');
    assert.equal(sb.lane, 'mechanical');
    assert.equal(sb.state, 'SPRINGBOARD_RECOVER');
    assert.equal(sb.at, 'ci-attempt');
    assert.equal(sb.next, 'gh run rerun <id> --failed');
    assert.equal(typeof sb.sha, 'string');
    assert.equal(Buffer.byteLength(sbLine.trim(), 'utf8') <= 250, true);
    assert.equal(/[^\x20-\x7E]/.test(sbLine.trim()), false);
  }
  const rMain = run('4', file, ['--allow-main-push'], { GITHUB_EVENT_NAME: 'push', GITHUB_REF: 'refs/heads/main' });
  assert.equal(rMain.status, 0, rMain.out);
  assert.match(rMain.stdout, /retry allowed on main push/);
  assert.equal(rMain.stderr, '');
});

// why: catches bypass: an attempt number with spaces or a leading zero above 3 still fails closed (U4 bounded rerun)
test('bypass: an attempt number with spaces or a leading zero above 1 still fails', () => {
  const file = fixture(FAILED_STEP);
  for (const attempt of [' 4', '4 ', '04']) {
    const r = run(attempt, file);
    assert.equal(r.status, 1, `attempt "${attempt}": ${r.out}`);
    assert.match(r.stderr, /exceeded bounded targeted rerun limit/);
  }
});

// why: catches fail-closed invalid or non-numeric GITHUB_RUN_ATTEMPT values
test('fail-closed: an unreadable jobs JSON on attempt 2 or more fails, logged', () => {
  const file = fixture(FAILED_STEP);
  for (const bad of ['', 'abc', '0', '-1']) {
    const r = run(bad, file);
    assert.equal(r.status, 1, `invalid attempt "${bad}" must fail closed: ${r.out}`);
    assert.match(r.stderr, /not a positive whole number/);
  }
});

// why: pin: GitHub runs the base commit's ci-attempt on a PR and its own on main (K380 S3)
test('the kit-tests step runs the base commit\'s copy on a PR, and its own on main', () => {
  const ci = fs.readFileSync(path.join(ROOT, '.github', 'workflows', 'ci.yml'), 'utf8');
  const kit = ci.split(/^  kit-tests:$/m)[1].split(/^  [a-z-]+:$/m)[0];
  assert.ok(kit.includes('actions: read'), 'kit-tests has no actions: read token');
  const at = kit.indexOf('ci-attempt.mjs');
  assert.notEqual(at, -1, 'kit-tests never runs scripts/ci-attempt.mjs');
  const start = kit.lastIndexOf('\n      - ', at);
  const next = kit.indexOf('\n      - ', at);
  const step = kit.slice(start, next === -1 ? undefined : next);
  assert.ok(step.includes('!cancelled()'), 'the ci-attempt step does not run after a failed step');
  const lines = step.split('\n');
  const branch = lines.find((l) => l.includes('pull_request') && l.includes('$RUNNER_TEMP/base/scripts/ci-attempt.mjs'));
  assert.ok(branch, 'no pull_request branch runs the base commit\'s copy');
  const v = (branch.match(/(\w+)="\$RUNNER_TEMP\/base\/scripts\/ci-attempt\.mjs"/) || [])[1];
  const nodeLine = lines.filter((l) => /^\s*node\s/.test(l)).pop() ?? '';
  const runsBase = v ? nodeLine.includes(`"$${v}"`) : nodeLine.includes('$RUNNER_TEMP/base/scripts/ci-attempt.mjs');
  assert.ok(runsBase, `the node line does not run the base commit's copy on a PR: ${nodeLine}`);
  const own = step.split('$RUNNER_TEMP/base/scripts/ci-attempt.mjs').join('');
  assert.match(own, /(?<!base\/)scripts\/ci-attempt\.mjs/, 'the ci-attempt step has no own copy for main');
  assert.ok(step.includes('pull_request'), 'the ci-attempt step does not tell a PR from main');
});

// why: guards rule:ci-gate (PR and main-push env parity: --allow-main-push allows push/main reruns even at attempt >=4 while PRs fail closed)
// planted: {"file":"scripts/ci-attempt.mjs","was":"const isMainPush = allowMainPush && eventName","to":"const isMainPush = eventName"}
test('env parity: ci-attempt behaves deterministically under both pull_request and push refs/heads/main', () => {
  const file = fixture(FAILED_STEP);
  const prEnv = { GITHUB_EVENT_NAME: 'pull_request', GITHUB_REF: 'refs/pull/196/merge' };
  const mainEnv = { GITHUB_EVENT_NAME: 'push', GITHUB_REF: 'refs/heads/main' };

  // Without --allow-main-push, BOTH pull_request and push/main fail closed on attempt 4.
  assert.equal(run('4', file, [], prEnv).status, 1);
  assert.equal(run('4', file, [], mainEnv).status, 1);

  // With --allow-main-push, push/main allows retry at attempt 4 while pull_request still fails closed.
  const mainAllowed = run('4', file, ['--allow-main-push'], mainEnv);
  assert.equal(mainAllowed.status, 0, mainAllowed.out);
  assert.match(mainAllowed.out, /retry allowed on main push/);
  assert.equal(run('4', file, ['--allow-main-push'], prEnv).status, 1);
});
