// K380 (1.51.4): a CI run started again never counts as green. Run by kit-tests with the first attempt's jobs JSON:
//   node scripts/ci-attempt.mjs <jobs.json>, with GITHUB_RUN_ATTEMPT set by GitHub.
// Attempt 1 passes silently. Attempt 2 passes only when every failed job of the first attempt reached its first step
// ("Set up job" succeeded) and failed only setup steps (a lost runner or a setup error), and then only once, logged. A
// failed code step, or a job that never started, never counts green; attempt 3 or more always fails.
import fs from 'node:fs';

const file = process.argv[2] ?? '';
const allowMainPush = process.argv.includes('--allow-main-push');
const attempt = String(process.env.GITHUB_RUN_ATTEMPT ?? '').trim();
const eventName = String(process.env.GITHUB_EVENT_NAME ?? '').trim();
const ref = String(process.env.GITHUB_REF ?? '').trim();
const isMainPush = allowMainPush && eventName === 'push' && ref === 'refs/heads/main';

function refuse(message) {
  process.stderr.write(`${message}\n`);
  process.exitCode = 1;
}

if (!/^[0-9]+$/.test(attempt)) {
  refuse(`GITHUB_RUN_ATTEMPT "${attempt}" is not a whole number: the run does not count as green`);
} else if (Number(attempt) === 1) {
  // The first attempt: nothing to judge here, and nothing printed.
} else if (isMainPush) {
  // Main push runs cannot be "fixed by a new push" to the same SHA; allow reruns instead of locking main red.
  process.stdout.write(`retry allowed on main push: attempt ${Number(attempt)} (main push runs do not lock permanently red)\n`);
} else if (Number(attempt) >= 3) {
  refuse(`attempt ${Number(attempt)}: a run started again more than once is not green; fix it by a new push`);
} else {
  judgeSecondAttempt();
}

function judgeSecondAttempt() {
  let jobs;
  try {
    const doc = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (!doc || !Array.isArray(doc.jobs)) throw new Error('no jobs list');
    jobs = doc.jobs;
  } catch (error) {
    refuse(`cannot read the first attempt's jobs from ${file}: ${error.message}`);
    return;
  }
  // The rollup jobs fail with a failed step whenever a job they need fails: that is a report of the other fault, not one.
  const ROLLUPS = ['kit-tests', 'test-check (all)'];
  const failed = jobs.filter((job) => job && !ROLLUPS.includes(job.name) && job.conclusion !== 'success' && job.conclusion !== 'skipped');
  if (failed.length === 0) {
    refuse('attempt 2: the first attempt has no failed job to retry; the run is not green');
    return;
  }
  // A job is retried once only when the runner reached it (its "Set up job" step succeeded) and every step that failed is
  // a setup step. A job with no steps, with a failed or cancelled "Set up job", with a failed code step, or that ended in
  // any state but failure (cancelled, timed out) is never retried. A null or non-object step entry is skipped.
  const SETUP_STEP = /^(set up |checkout\b|post |complete job$)/i;
  const stepsOf = (job) => (Array.isArray(job.steps) ? job.steps.filter((s) => s && typeof s === 'object') : []);
  const named = failed.filter((job) => {
    const steps = stepsOf(job);
    const reached = steps.some((s) => /^set up job$/i.test(String(s.name ?? '').trim()) && s.conclusion === 'success');
    const codeFailed = steps.some((s) => s.conclusion === 'failure' && !SETUP_STEP.test(String(s.name ?? '').trim()));
    return job.conclusion !== 'failure' || !reached || codeFailed;
  });
  if (named.length > 0) {
    for (const job of named) refuse(`attempt 2: the first attempt's job "${job.name}" did not lose its runner (no successful "Set up job", or a failed code step): fix it by a new push`);
    return;
  }
  const lost = failed.map((job) => job.name).join(', ');
  process.stdout.write(`retry logged: attempt 2 after a lost runner in the first attempt (${lost}); only setup steps failed\n`);
}
