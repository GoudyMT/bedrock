// U4 (v2.6.5): bounded targeted shard rerun (attempts 1..3 allowed, >=4 fail-closed + sb.v1 ci-rerun-failed)
// while preserving --allow-main-push so main push runs never lock permanently red.
//   node scripts/ci-attempt.mjs <jobs.json> [--allow-main-push], with GITHUB_RUN_ATTEMPT set by GitHub.
// Attempt 1 passes silently. Attempts 2..3 log bounded targeted rerun <= 3 and pass. Attempt >=4 fails closed
// with sb.v1 ci-rerun-failed on stderr unless --allow-main-push is active on push refs/heads/main.
const allowMainPush = process.argv.includes('--allow-main-push');
const attempt = String(process.env.GITHUB_RUN_ATTEMPT ?? '').trim();
const eventName = String(process.env.GITHUB_EVENT_NAME ?? '').trim();
const ref = String(process.env.GITHUB_REF ?? '').trim();
const isMainPush = allowMainPush && eventName === 'push' && ref === 'refs/heads/main';

function sbCiRerunFailed() {
  const rawSha = String(process.env.GITHUB_SHA || '');
  const safeSha = /^[0-9a-f]{7,40}$/i.test(rawSha) ? rawSha.slice(0, 8) : 'unknown';
  return JSON.stringify({
    v: 'sb.v1',
    gate: 'ci-rerun-failed',
    lane: 'mechanical',
    state: 'SPRINGBOARD_RECOVER',
    sha: safeSha,
    at: 'ci-attempt',
    next: 'gh run rerun <id> --failed',
  });
}

function refuse(message, withSpringboard = false) {
  process.stderr.write(`${message}\n`);
  if (withSpringboard) process.stderr.write(`${sbCiRerunFailed()}\n`);
  process.exitCode = 1;
}

if (!/^[0-9]+$/.test(attempt) || Number(attempt) < 1) {
  refuse(`GITHUB_RUN_ATTEMPT "${attempt}" is not a positive whole number: the run does not count as green`);
} else if (Number(attempt) === 1) {
  // The first attempt: nothing to judge here, and nothing printed.
} else if (isMainPush) {
  // Main push runs cannot be "fixed by a new push" to the same SHA; allow reruns instead of locking main red.
  process.stdout.write(`retry allowed on main push: attempt ${Number(attempt)} (main push runs do not lock permanently red)\n`);
} else if (Number(attempt) <= 3) {
  process.stdout.write(`retry logged: attempt ${Number(attempt)} (bounded targeted rerun <= 3)\n`);
} else {
  refuse(`attempt ${Number(attempt)}: exceeded bounded targeted rerun limit (<= 3); diagnose root cause before pushing`, true);
}
