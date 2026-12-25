// scripts/ci-audit.mjs: K381 (U19), per-job waiting, setup and running times from CI runs. Read only.
//   node scripts/ci-audit.mjs --runs <file> --jobs <file> [--pr-target <s>] [--attempts <file>] [--logs <file>]
// --runs is a JSON array of workflow runs (GitHub's run list). --jobs is a JSON object keyed by run id; each value is
// GitHub's run-jobs answer {jobs: [...]}. Optional --attempts and --logs add report-only flake classification and TAP
// failure extraction. Prints a table, then one last line `ci-audit-json: {...}`.
// Reads files only: no network, no writes, no child process. A job's time is completed_at minus started_at, read the
// way ci-budget.mjs (K401) reads it. Waiting is started_at minus created_at. Setup is the steps whose names match
// SETUP_PATTERNS; running is the rest of the job. A job with no steps or no start time is not measured, never 0.
// The time to the required check is the run's run_started_at to REQUIRED_JOB's completed_at.
import fs from 'node:fs';
import path from 'node:path';

const REQUIRED_JOB = 'kit-tests';
const DEFAULT_TARGET = 90;
const USAGE = 'usage: node scripts/ci-audit.mjs --runs <file> --jobs <file> [--pr-target <s>] [--attempts <file>] [--logs <file>]';
const NOT_RED = ['success', 'skipped', 'neutral'];
const ALLOWED_FLAGS = new Set(['--runs', '--jobs', '--pr-target', '--attempts', '--logs']);
const BANNED_MUTATION_FLAGS = new Set(['--auto-delete', '--auto-skip', '--delete', '--purge']);
const STATIC_JOB_RE = /^(?:static|lint|style|build-record|tag-parity|closeout|workflow-guard|attempt-check)(?:\b|$)|\bstatic\b/i;
const STATIC_STEP_RE = /build record|tag parity|attempt check|order lint|word check|doc freshness|rule map|closeout/i;
const FLAKE_CLASSES = ['test_flake', 'post_merge_static_flip', 'pr_base_moved', 'deterministic_failure', 'infra_or_setup_flake', 'cancelled', 'clean'];
const FLAKE_PRIORITY = ['pr_base_moved', 'test_flake', 'post_merge_static_flip', 'infra_or_setup_flake', 'deterministic_failure', 'cancelled', 'clean'];

// A step whose name matches one of these is setup time, not running time.
const SETUP_PATTERNS = [
  { label: 'runner set-up', re: /^set up job$/i },
  { label: 'checkout', re: /checkout/i },
  { label: 'Node', re: /\bnode\b/i },
  { label: 'git identity', re: /git identity/i },
  { label: 'base scripts', re: /base scripts/i },
  { label: 'map download', re: /map download/i },
  { label: 'post steps', re: /^post |^complete job$/i },
];

// The first failed step decides a red run's cause. A failed setup step is CI bug; otherwise the first of these that matches.
const CAUSE_PATTERNS = [
  { cause: 'timing', label: 'time budget', re: /time budget/i },
  { cause: 'owed', label: 'closeout', re: /closeout/i },
  { cause: 'fails-first', label: 'test check', re: /test check/i },
  { cause: 'CI bug', label: 'workflow lint, or a failed setup step', re: /workflow lint/i },
  { cause: 'style or record', label: 'names, secret, build record, scrub, words, links, map', re: /names|secret|build record|scrub|words|links|map/i },
];
const CAUSE_LINES = [
  ...CAUSE_PATTERNS.map((p) => `  ${p.cause}: ${p.label}`),
  '  code: any other failed step',
  '  infra: no failed step (cancelled, timed out, or a failed job with no failed step)',
];

class Usage extends Error {}
class Unreadable extends Error {}

function parseArgs(args) {
  for (const arg of args) {
    const base = String(arg).split('=')[0];
    if (BANNED_MUTATION_FLAGS.has(base)) throw new Usage(`banned mutation flag refused (report-only): ${base}`);
  }
  const opts = { target: DEFAULT_TARGET };
  for (let i = 0; i < args.length; i += 2) {
    const flag = args[i];
    const value = args[i + 1];
    if (!ALLOWED_FLAGS.has(flag) || !value || value.startsWith('--')) throw new Usage(USAGE);
    if (flag === '--runs') opts.runs = value;
    else if (flag === '--jobs') opts.jobs = value;
    else if (flag === '--attempts') opts.attempts = value;
    else if (flag === '--logs') opts.logs = value;
    else if (/^[1-9]\d*$/.test(value)) opts.target = Number(value);
    else throw new Usage(`--pr-target takes a whole number of seconds, got ${value}`);
  }
  if (opts.runs === undefined || opts.jobs === undefined) throw new Usage(USAGE);
  return opts;
}

function assertRegularNoLinks(file, what) {
  const resolved = path.resolve(file);
  let st;
  try {
    st = fs.lstatSync(resolved);
  } catch (e) {
    throw new Unreadable(`cannot read ${what} ${file}: ${e.code || e.message}`);
  }
  if (st.isSymbolicLink()) throw new Unreadable(`${what} ${file} is a symlink`);
  if (!st.isFile()) throw new Unreadable(`${what} ${file} is not a regular file`);
  if (st.nlink > 1) throw new Unreadable(`${what} ${file} is a hardlink (nlink=${st.nlink})`);
  const parent = path.dirname(resolved);
  if (parent && parent !== resolved) {
    let pst;
    try {
      pst = fs.lstatSync(parent);
    } catch (e) {
      throw new Unreadable(`cannot stat parent of ${what} ${file}: ${e.code || e.message}`);
    }
    if (pst.isSymbolicLink()) throw new Unreadable(`${what} ${file} traverses a symlinked directory`);
  }
}

function readJson(file, what) {
  assertRegularNoLinks(file, what);
  let text;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch (e) {
    throw new Unreadable(`cannot read ${what} ${file}: ${e.code || e.message}`);
  }
  try {
    return JSON.parse(text);
  } catch {
    throw new Unreadable(`${what} ${file} is not JSON`);
  }
}

function loadRuns(file) {
  const runs = readJson(file, '--runs');
  if (!Array.isArray(runs) || runs.some((r) => typeof r !== 'object' || r === null)) throw new Unreadable(`--runs ${file} is not an array of runs`);
  return runs;
}

function loadJobs(file) {
  const byRun = readJson(file, '--jobs');
  if (typeof byRun !== 'object' || byRun === null || Array.isArray(byRun)) throw new Unreadable(`--jobs ${file} is not an object keyed by run id`);
  return byRun;
}

function loadAttempts(file) {
  const byRun = readJson(file, '--attempts');
  if (typeof byRun !== 'object' || byRun === null || Array.isArray(byRun)) throw new Unreadable(`--attempts ${file} is not an object keyed by run id`);
  return byRun;
}

function loadLogs(file) {
  const byKey = readJson(file, '--logs');
  if (typeof byKey !== 'object' || byKey === null || Array.isArray(byKey)) throw new Unreadable(`--logs ${file} is not an object keyed by job id`);
  for (const [k, v] of Object.entries(byKey)) {
    if (typeof v !== 'string' && !(typeof v === 'object' && v !== null && (typeof v.log === 'string' || typeof v.text === 'string'))) {
      throw new Unreadable(`--logs ${file} entry ${k} is not a string`);
    }
  }
  return byKey;
}

// The jobs of one run; a run with no entry in --jobs has none to measure.
function jobsOf(byRun, run) {
  const key = String(run.id);
  const answer = Object.hasOwn(byRun, key) ? byRun[key] : undefined;
  return Array.isArray(answer?.jobs) ? answer.jobs.filter((j) => typeof j === 'object' && j !== null) : [];
}

// A timestamp in ms, or undefined when it is missing or not a date.
function ms(iso) {
  const t = typeof iso === 'string' ? Date.parse(iso) : NaN;
  return Number.isFinite(t) ? t : undefined;
}

// Milliseconds to seconds, one decimal place.
const secs = (millis) => Math.round(millis / 100) / 10;

// A name from the jobs JSON as plain text: a whole ANSI escape sequence, then every control, C1 and bidi character, taken
// out before any pattern reads it or the table prints it (a name with a hidden character must not dodge a pattern or
// move the terminal's cursor). The ranges are code points: controls, C1, the Arabic letter mark, the left and right
// marks, the line and paragraph separators, and the bidi embeds, overrides and isolates.
const STRIP = [[0x00, 0x1f], [0x7f, 0x9f], [0x61c, 0x61c], [0x200e, 0x200f], [0x2028, 0x2029], [0x202a, 0x202e], [0x2066, 0x2069]];
const ANSI = new RegExp(String.fromCharCode(0x1b) + '\\[[0-9;?]*[ -/]*[@-~]', 'g');
const clean = (value) => [...String(value ?? '').replace(ANSI, '')]
  .filter((ch) => !STRIP.some(([from, to]) => ch.codePointAt(0) >= from && ch.codePointAt(0) <= to)).join('');

const isSetup = (name) => SETUP_PATTERNS.some((p) => p.re.test(clean(name)));

// Nearest rank: the p50 of 3 values is the 2nd, the p95 of 3 is the 3rd.
function pct(values, p) {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.ceil((p * sorted.length) / 100) - 1];
}

function summary(values) {
  return { p50: pct(values, 50), p95: pct(values, 95) };
}

// One job's waiting, setup and running in seconds, or null when the job cannot be measured.
function measure(job) {
  const created = ms(job.created_at);
  const started = ms(job.started_at);
  const done = ms(job.completed_at);
  if (job.status !== 'completed' || !Array.isArray(job.steps) || job.steps.length === 0) return null;
  if (created === undefined || started === undefined || done === undefined || started < created || done < started) return null;
  let setupMs = 0;
  for (const step of job.steps) {
    const s = ms(step?.started_at);
    const e = ms(step?.completed_at);
    if (s === undefined || e === undefined || e < s) return null;
    if (isSetup(step.name)) setupMs += e - s;
  }
  const runningMs = done - started - setupMs;
  if (runningMs < 0) return null;
  return { waiting: secs(started - created), setup: secs(setupMs), running: secs(runningMs) };
}

// The first failed step across a run's jobs, in order, or undefined.
function firstFailed(jobs) {
  for (const job of jobs) {
    const steps = Array.isArray(job.steps) ? job.steps : [];
    const hit = steps.find((step) => step?.conclusion === 'failure');
    if (hit !== undefined) return hit;
  }
  return undefined;
}

function causeOf(step) {
  if (step === undefined) return 'infra';
  const name = clean(step.name);
  if (isSetup(name)) return 'CI bug';
  const hit = CAUSE_PATTERNS.find((p) => p.re.test(name));
  return hit ? hit.cause : 'code';
}

// Minutes from a red run's end to the next push on its branch: the first later run on that branch with another head
// sha, so a rerun of the same commit is not a push. Null when the file holds no later push.
function minutesToNextPush(run, endMs, runs) {
  let next;
  for (const other of runs) {
    if (other.head_branch !== run.head_branch || other.head_sha === run.head_sha) continue;
    const created = ms(other.created_at);
    if (created !== undefined && created >= endMs && (next === undefined || created < next)) next = created;
  }
  return next === undefined ? null : Math.round((next - endMs) / 6000) / 10;
}

function unquote(value) {
  const s = String(value ?? '').trim();
  if ((s.startsWith("'") && s.endsWith("'")) || (s.startsWith('"') && s.endsWith('"'))) return s.slice(1, -1);
  return s;
}

function normalizeTapLocation(raw) {
  let loc = unquote(raw).replace(/^file:\/\/\/?/i, '').replace(/\\/g, '/');
  loc = loc.replace(/:(\d+):\d+$/, ':$1');
  const rel = loc.match(/(?:^|\/)((?:tests|scripts|user|project)\/.+)$/);
  if (rel) loc = rel[1];
  return loc;
}

// Split raw GHA log into lines BEFORE clean() (clean strips \n/\r), then parse each `not ok` YAML block (`---`...`...`).
function parseTapFailures(rawLog) {
  const rawLines = String(rawLog ?? '').split(/\r?\n/);
  const found = [];
  let pending = null;
  const flush = () => {
    if (pending) {
      found.push(pending);
      pending = null;
    }
  };
  for (const rawLine of rawLines) {
    const stripped = rawLine.replace(/^\ufeff/, '').replace(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z\s+/, '');
    const line = clean(stripped);
    if (pending && pending.inYaml) {
      const endM = line.match(/^(\s*)\.\.\.\s*$/);
      if (endM && endM[1].length <= pending.yamlIndent) {
        flush();
        continue;
      }
      const keyM = line.match(/^(\s*)([A-Za-z_][A-Za-z0-9_]*):\s*(.*)$/);
      if (keyM && keyM[1].length === pending.yamlIndent) {
        if (keyM[2] === 'duration_ms' && pending.durationMs === null) {
          const n = Number(keyM[3].trim());
          if (Number.isFinite(n)) pending.durationMs = n;
        } else if (keyM[2] === 'location' && pending.location === null) {
          pending.location = normalizeTapLocation(keyM[3]);
        } else if (keyM[2] === 'failureType' && pending.failureType === null) {
          pending.failureType = unquote(keyM[3]);
        }
      }
      continue;
    }
    if (pending && !pending.inYaml) {
      const startM = line.match(/^(\s*)---\s*$/);
      if (startM) {
        pending.inYaml = true;
        pending.yamlIndent = startM[1].length;
        continue;
      }
      if (line.trim() !== '') flush();
    }
    const notOk = line.match(/^\s*not ok\s+\d+\s*(?:-\s*)?(.+?)\s*$/);
    if (notOk) {
      const name = notOk[1].trim();
      if (!/#\s*(?:TODO|SKIP)\b/i.test(name)) {
        pending = { testName: name, durationMs: null, location: null, failureType: null, inYaml: false, yamlIndent: -1 };
      }
    }
  }
  flush();
  const leaves = found.filter((t) => t.failureType !== 'subtestsFailed');
  const chosen = leaves.length > 0 ? leaves : found;
  return chosen.map(({ testName, durationMs, location }) => ({ testName, durationMs, location }));
}

function logTextFor(logsByKey, run, attempt, job, jobName) {
  if (!logsByKey) return null;
  const keys = [];
  if (job?.id !== undefined && job?.id !== null) keys.push(String(job.id));
  keys.push(`${run.id}:${attempt}:${jobName}`, `${run.id}:${jobName}`);
  for (const k of keys) {
    if (!Object.hasOwn(logsByKey, k)) continue;
    const v = logsByKey[k];
    if (typeof v === 'string') return v;
    if (typeof v?.log === 'string') return v.log;
    if (typeof v?.text === 'string') return v.text;
  }
  return null;
}

function attemptsForRun(run, byRun, attemptsByRun) {
  const key = String(run.id);
  const raw = attemptsByRun && Object.hasOwn(attemptsByRun, key) ? attemptsByRun[key] : undefined;
  const list = [];
  if (Array.isArray(raw)) {
    for (let i = 0; i < raw.length; i += 1) {
      const a = raw[i];
      if (typeof a !== 'object' || a === null) continue;
      const num = Number(a.attempt ?? a.run_attempt ?? i + 1);
      const jobs = Array.isArray(a.jobs) ? a.jobs.filter((j) => typeof j === 'object' && j !== null) : [];
      list.push({ attempt: Number.isFinite(num) ? num : i + 1, run, jobs });
    }
  } else if (typeof raw === 'object' && raw !== null) {
    for (const [k, v] of Object.entries(raw)) {
      const num = Number(k);
      if (!Number.isFinite(num) || typeof v !== 'object' || v === null) continue;
      const jobs = Array.isArray(v.jobs) ? v.jobs.filter((j) => typeof j === 'object' && j !== null) : [];
      list.push({ attempt: num, run, jobs });
    }
  }
  list.sort((a, b) => a.attempt - b.attempt);
  const latest = Number(run.run_attempt) || 1;
  if (!list.some((a) => a.attempt === latest)) {
    list.push({ attempt: latest, run, jobs: jobsOf(byRun, run) });
    list.sort((a, b) => a.attempt - b.attempt);
  }
  return list;
}

function baseShaOf(run) {
  if (typeof run.base_sha === 'string' && run.base_sha.length > 0) return run.base_sha;
  const prBase = run.pull_requests?.[0]?.base?.sha;
  return typeof prBase === 'string' && prBase.length > 0 ? prBase : null;
}

function mergeShaOf(run) {
  return typeof run.merge_commit_sha === 'string' && run.merge_commit_sha.length > 0 ? run.merge_commit_sha : null;
}

function isStaticFlip(jobName, stepName, cause) {
  return STATIC_JOB_RE.test(jobName) || (stepName !== null && STATIC_STEP_RE.test(stepName)) || cause === 'style or record' || cause === 'owed';
}

function classifyFlakes(runs, byRun, attemptsByRun, logsByKey) {
  const groups = new Map();
  for (const run of runs) {
    const key = typeof run.head_sha === 'string' && run.head_sha.length > 0 ? `sha:${run.head_sha}` : `run:${run.id}`;
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(run);
  }
  const summaryCounts = Object.fromEntries(FLAKE_CLASSES.map((c) => [c, 0]));
  const items = [];
  for (const groupRuns of groups.values()) {
    const ordered = [...groupRuns].sort((a, b) => (ms(a.created_at) ?? 0) - (ms(b.created_at) ?? 0) || Number(a.id) - Number(b.id));
    const primary = ordered[ordered.length - 1];
    const timeline = ordered.flatMap((run) => attemptsForRun(run, byRun, attemptsByRun));

    const prRuns = ordered.filter((r) => r.event === 'pull_request' || r.event === 'pull_request_target');
    const baseShas = new Set(prRuns.map(baseShaOf).filter(Boolean));
    const mergeShas = new Set(prRuns.map(mergeShaOf).filter(Boolean));
    const conclusions = new Set(ordered.map((r) => r.conclusion).filter(Boolean));
    const prBaseMoved = prRuns.length > 1 && (baseShas.size > 1 || mergeShas.size > 1) && conclusions.size > 1;

    const classSet = new Set();
    const flakyJobs = [];
    const deterministicJobs = [];
    let sawCancelled = false;

    if (prBaseMoved) {
      classSet.add('pr_base_moved');
    } else {
      const byJob = new Map();
      for (const entry of timeline) {
        for (const job of entry.jobs) {
          if (typeof job.name !== 'string') continue;
          const jobName = clean(job.name);
          if (!byJob.has(jobName)) byJob.set(jobName, []);
          byJob.get(jobName).push({ attempt: entry.attempt, run: entry.run, job, conclusion: job.conclusion, step: firstFailed([job]) });
        }
      }
      for (const [jobName, entries] of byJob.entries()) {
        const failed = entries.filter((e) => e.conclusion === 'failure' || e.conclusion === 'timed_out' || e.conclusion === 'startup_failure');
        const passed = entries.filter((e) => e.conclusion === 'success');
        const cancelled = entries.filter((e) => e.conclusion === 'cancelled');
        if (failed.length > 0 && passed.length > 0) {
          const fe = failed[0];
          const pe = passed[passed.length - 1];
          const cause = causeOf(fe.step);
          const stepName = fe.step === undefined ? null : clean(fe.step.name);
          if (isStaticFlip(jobName, stepName, cause)) {
            classSet.add('post_merge_static_flip');
          } else if (fe.step === undefined || isSetup(fe.step.name) || cause === 'infra' || cause === 'CI bug') {
            classSet.add('infra_or_setup_flake');
          } else {
            const rawLog = logTextFor(logsByKey, fe.run, fe.attempt, fe.job, jobName);
            const tests = rawLog === null ? [] : parseTapFailures(rawLog);
            flakyJobs.push({ job: jobName, jobId: fe.job.id ?? null, failedAttempt: fe.attempt, passedAttempt: pe.attempt, failedStep: stepName, cause, tests });
            classSet.add('test_flake');
          }
        } else if (failed.length > 0) {
          const fe = failed[failed.length - 1];
          deterministicJobs.push({ job: jobName, jobId: fe.job.id ?? null, failedStep: fe.step === undefined ? null : clean(fe.step.name), cause: causeOf(fe.step) });
          classSet.add('deterministic_failure');
        } else if (cancelled.length > 0) {
          sawCancelled = true;
        }
      }
    }

    if (classSet.size === 0) {
      if (sawCancelled || ordered.some((r) => r.conclusion === 'cancelled')) classSet.add('cancelled');
      else if (ordered.some((r) => r.status === 'completed' && !NOT_RED.includes(r.conclusion))) classSet.add('deterministic_failure');
      else classSet.add('clean');
    }

    const classifications = FLAKE_PRIORITY.filter((c) => classSet.has(c));
    const classification = classifications[0];
    for (const c of classifications) summaryCounts[c] += 1;

    items.push({
      run: primary.id,
      runs: ordered.map((r) => r.id),
      sha: primary.head_sha ?? null,
      branch: primary.head_branch ?? null,
      event: primary.event ?? null,
      classification,
      classifications,
      flakyJobs,
      deterministicJobs,
    });
  }
  return { summary: { total: items.length, ...summaryCounts }, items };
}

function audit(opts) {
  const runs = loadRuns(opts.runs);
  const byRun = loadJobs(opts.jobs);
  const attemptsByRun = opts.attempts === undefined ? null : loadAttempts(opts.attempts);
  const logsByKey = opts.logs === undefined ? null : loadLogs(opts.logs);
  const flakes = classifyFlakes(runs, byRun, attemptsByRun, logsByKey);

  const perJob = new Map();
  for (const run of runs) {
    for (const job of jobsOf(byRun, run)) {
      if (typeof job.name !== 'string') continue;
      const jobName = clean(job.name);
      if (!perJob.has(jobName)) perJob.set(jobName, { measured: 0, notMeasured: 0, waiting: [], setup: [], running: [] });
      const rec = perJob.get(jobName);
      const m = measure(job);
      if (m === null) {
        rec.notMeasured += 1;
        continue;
      }
      rec.measured += 1;
      rec.waiting.push(m.waiting);
      rec.setup.push(m.setup);
      rec.running.push(m.running);
    }
  }
  const jobs = Object.fromEntries([...perJob.keys()].sort().map((name) => {
    const r = perJob.get(name);
    return [name, { measured: r.measured, notMeasured: r.notMeasured, waiting: summary(r.waiting), setup: summary(r.setup), running: summary(r.running) }];
  }));

  const toRequired = [];
  for (const run of runs) {
    const start = ms(run.run_started_at);
    const done = ms(jobsOf(byRun, run).find((j) => j.name === REQUIRED_JOB)?.completed_at);
    if (start !== undefined && done !== undefined && done >= start) toRequired.push(secs(done - start));
  }
  const req = summary(toRequired);
  const mergePath = { targetS: opts.target, ...req };

  const retried = runs.filter((r) => Number(r.run_attempt) > 1).map((r) => r.id);
  const reds = runs.filter((r) => r.status === 'completed' && !NOT_RED.includes(r.conclusion)).map((run) => {
    const runJobs = jobsOf(byRun, run);
    const step = firstFailed(runJobs);
    const end = ms(run.updated_at);
    // A failed job with no steps at all (the runner never got to its first step) is named, so a red run with no failed
    // step says which job it was.
    const empty = step === undefined ? runJobs.find((j) => j.conclusion === 'failure' && (!Array.isArray(j.steps) || j.steps.length === 0)) : undefined;
    return {
      run: run.id,
      branch: run.head_branch ?? null,
      sha: run.head_sha ?? null,
      cause: causeOf(step),
      failedStep: step === undefined ? null : clean(step.name),
      failedJob: empty === undefined ? null : clean(empty.name),
      minutesToNextPush: end === undefined ? null : minutesToNextPush(run, end, runs),
    };
  });

  const lines = [`ci audit: ${runs.length} runs, PR target ${opts.target} s`];
  const names = Object.keys(jobs);
  const w = Math.max(3, ...names.map((n) => n.length));
  const fmt = (s) => (s.p50 === null ? 'none' : `${s.p50}/${s.p95} s`);
  lines.push(`${'job'.padEnd(w)}  measured  not measured  waiting p50/p95  setup p50/p95  running p50/p95`);
  for (const name of names) {
    const j = jobs[name];
    lines.push(`${name.padEnd(w)}  ${String(j.measured).padEnd(8)}  ${String(j.notMeasured).padEnd(12)}  ${fmt(j.waiting).padEnd(16)}  ${fmt(j.setup).padEnd(14)}  ${fmt(j.running)}`);
  }
  lines.push(`required check, run start to ${REQUIRED_JOB} done: p50 ${req.p50 ?? 'none'} s, p95 ${req.p95 ?? 'none'} s over ${toRequired.length} runs`);
  lines.push(req.p50 === null ? 'merge path: no measured run' : `merge path against the ${opts.target} s PR target: p50 ${req.p50} s, ${req.p50 > opts.target ? 'over' : 'within'} it`);
  lines.push(`attempts above 1: ${retried.length ? retried.join(', ') : 'none'}`);
  lines.push(`red runs: ${reds.length}`);
  for (const r of reds) {
    const next = r.minutesToNextPush === null ? 'no later push' : `${r.minutesToNextPush} min to next push`;
    const none = r.failedJob === null ? 'no failed step' : `no failed step (job ${r.failedJob} failed with no steps)`;
    lines.push(`  run ${r.run}  ${r.cause}  ${r.failedStep ?? none}  ${next}`);
  }
  lines.push(`flakes: ${FLAKE_CLASSES.map((c) => `${c}=${flakes.summary[c]}`).join(', ')}`);
  lines.push('setup patterns (a step whose name matches is setup time):');
  lines.push(`  ${SETUP_PATTERNS.map((p) => p.label).join(', ')}`);
  lines.push('cause patterns (the first failed step decides):');
  lines.push(...CAUSE_LINES);
  lines.push(`ci-audit-json: ${JSON.stringify({ runs: runs.length, jobs, toRequired: req, mergePath, retried, reds, flakes })}`);
  return `${lines.join('\n')}\n`;
}

function main(args) {
  let opts;
  try {
    opts = parseArgs(args);
  } catch (e) {
    process.stderr.write(`${e.message}\n`);
    return 2;
  }
  try {
    process.stdout.write(audit(opts));
    return 0;
  } catch (e) {
    const cause = e instanceof Unreadable ? e.message : `unexpected error: ${e.message}`;
    process.stderr.write(`ci-audit: ${cause}\n`);
    return 2;
  }
}

process.exitCode = main(process.argv.slice(2));
