#!/usr/bin/env node
// The checks a score gate run makes before it may start, and the seat it would run on. This build starts no session:
// the script checks, prints and stops, and its output says that no sessions ran.
//
// Why both commits are resolved first: a run that scores a name which later moves measures an unknown tree.
// Why uncommitted score files refuse: the run would be graded by text that no commit holds. Each one HEAD holds is read
// against the commit, since git status passes over an edit that keeps a file's size and times, or one under an index mark.
// Why the runner's own recall.mjs must match its commit: the score file pattern, the effort and the model come from it,
// so an edit there could take that very file out of the pattern.
// Why the gate lock is read fail-closed: a lock that cannot be read may be another build's gate, so nothing starts.
// Why the timestamp is the candidate commit's own date: two runs on the same refs print the same tuple.
// Why --ruler-unlock: a build that moves the ruler itself must check its refs, lock and probe before the new score
// files are committed. It skips the two score file refusals and nothing else, and the output says it did.
//
// Usage: node scripts/recall-gate.mjs <label> [--smoke] [--json] [--ruler-unlock] --base <ref> [--cand <ref>] [--probe <dir>]
// --smoke makes the checks that need no probe folder. Exit 0 passed, 1 refused (one line on stderr), 2 bad arguments.
// The repo checked is the one that holds the current folder.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { resolveGateSeat, seatHashOf, readQuota, ROLLBACK_LATCH_FILE, BREAKER_ROLLBACK_FILE, RECALL_LICENCE_ROLLBACK_FILE, inspectBreakerRollbackLatch, inspectRecallLicenceLatch, tripRecallLicenceLatch, NG125_PARITY_WORDING, NG125_PARITY_BEHAVE } from './recall.mjs';
import safeSpawn from '../user/kit-tools/safe-spawn.cjs';

const KIT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const RECALL = path.join(KIT, 'scripts', 'recall.mjs');
const LOCK_FILE = 'kit-gate-lock.json';
// SPOF-22 (U5): the seat tuple Shift Catcher reads is contracts.mjs buildSeatTuple's. A copy of this runner made with only
// the gate's own files has no contracts.mjs; it then builds the same record by the same rule (seatHash over provider,
// model and effort; the family read from the seat).
const CONTRACTS = path.join(KIT, 'user', 'kit-tools', 'contracts.mjs');
const contracts = fs.existsSync(CONTRACTS) ? await import(pathToFileURL(CONTRACTS).href) : null;
const VALUE_FLAGS = ['--base', '--cand', '--probe'];
const SWITCHES = ['--smoke', '--json', '--ruler-unlock'];
const LABEL = /^\w[\w.-]*$/;
const USAGE = 'usage: node scripts/recall-gate.mjs <label> [--smoke] [--json] [--ruler-unlock] --base <ref> [--cand <ref>] [--probe <dir>]';

class Refused extends Error {}
// A state file that is a link or not a file, or a provider no adapter knows: exit 2 with hookFault, never a plain refusal.
class HookFault extends Error {}

// Both forms of a value flag. In the spaced form the next argument is the value whatever it looks like, so an
// option-like ref reaches the ref check and is refused there by name.
function parseArgs(argv) {
  const got = {};
  const labels = [];
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    const eq = arg.indexOf('=');
    const flag = eq > 0 ? arg.slice(0, eq) : arg;
    if (!arg.startsWith('--')) {
      labels.push(arg);
      continue;
    }
    if (Object.hasOwn(got, flag)) return null;
    if (SWITCHES.includes(arg)) {
      got[arg] = true;
    } else if (VALUE_FLAGS.includes(flag)) {
      const value = eq > 0 ? arg.slice(eq + 1) : argv[++i];
      if (!value) return null;
      got[flag] = value;
    } else {
      return null;
    }
  }
  if (labels.length !== 1 || !LABEL.test(labels[0]) || !got['--base']) return null;
  return {
    label: labels[0],
    smoke: !!got['--smoke'],
    json: !!got['--json'],
    rulerUnlock: !!got['--ruler-unlock'],
    base: got['--base'],
    cand: got['--cand'] ?? 'HEAD',
    probe: got['--probe'] ?? null,
  };
}

// One of recall.mjs's own declarations, read from its source: a copy kept here could drift from the gate's.
function fromRecall(pattern, what) {
  const m = pattern.exec(fs.readFileSync(RECALL, 'utf8'));
  if (!m) throw new Refused(`no readable ${what} line in ${RECALL}`);
  return m;
}

const GIT_TEXT = { encoding: 'utf8', maxBuffer: 1 << 28 };
// A replace ref makes git hand out other content for a committed object, so every read turns replace objects off.
const gitIn = (dir, args, opts = GIT_TEXT) => safeSpawn.gitRead(dir, ['--no-replace-objects', ...args], opts);
const git = (args) => gitIn(process.cwd(), args);

function gitOut(args, what) {
  const r = git(args);
  if (r.error || r.status !== 0) throw new Refused(`${what}: ${String(r.stderr || r.error?.message || '').trim()}`);
  return r.stdout;
}

/** The full commit id a ref names. An option-like value never reaches git as an option. */
function verifyCommitRef(ref) {
  if (!ref.startsWith('-')) {
    const r = git(['rev-parse', '--verify', '--quiet', '--end-of-options', `${ref}^{commit}`]);
    const sha = String(r.stdout || '').trim();
    if (r.status === 0 && /^[0-9a-f]{40,64}$/.test(sha)) return sha;
  }
  throw new Refused(`not a commit: ${ref}`);
}

// Whether a file on disk reads as HEAD holds it, line endings aside. latin1 keeps one character for each byte, and
// reading both sides here runs no git filter.
function readsAsHeld(repo, rel) {
  const held = gitIn(repo, ['cat-file', 'blob', `HEAD:${rel}`], { ...GIT_TEXT, encoding: 'latin1' });
  if (held.error || held.status !== 0) return false;
  let disk;
  try {
    disk = fs.readFileSync(path.join(repo, rel), 'latin1');
  } catch {
    return false;
  }
  const lf = (text) => text.replace(/\r\n/g, '\n');
  return lf(held.stdout) === lf(disk);
}

function refuseEditedRecall() {
  if (!readsAsHeld(KIT, 'scripts/recall.mjs')) {
    throw new Refused(`scripts/recall.mjs does not read as its commit holds it, and the gate takes its rules from it: ${RECALL}`);
  }
}

// With -z a rename is two fields, the new path and then the old one, and no name is quoted. Both sides are read.
function refuseDirtyRuler() {
  const [, source, flags] = fromRecall(/^const RULER = \/(.+)\/([a-z]*);/m, 'RULER');
  const ruler = new RegExp(source, flags);
  const fields = gitOut(['status', '--porcelain', '-z', '-uall', '--'], 'git status failed').split('\0');
  for (let i = 0; i < fields.length; i++) {
    if (!fields[i]) continue;
    const state = fields[i].slice(0, 2);
    const paths = [fields[i].slice(3)];
    if (/[RC]/.test(state)) paths.push(fields[++i]);
    const hit = paths.find((p) => ruler.test(p));
    if (hit) throw new Refused(`a score file has uncommitted changes: ${hit}`);
  }
  // The status lists new, moved and staged files. This reads every score file HEAD holds, whatever git status says.
  const top = gitOut(['rev-parse', '--show-toplevel'], 'no work tree').trim();
  for (const file of gitOut(['ls-tree', '-r', '-z', '--full-tree', '--name-only', 'HEAD'], 'git ls-tree failed').split('\0')) {
    if (ruler.test(file) && !readsAsHeld(top, file)) throw new Refused(`a score file does not read as HEAD holds it: ${file}`);
  }
}

// No lock file is no lock. Anything else at that path must read as a lock for this branch. Returns the git common folder.
function refuseGateLock() {
  const common = path.resolve(process.cwd(), gitOut(['rev-parse', '--git-common-dir'], 'no git folder').trim());
  const top = path.resolve(process.cwd(), gitOut(['rev-parse', '--show-toplevel'], 'no git folder').trim());
  // The three places the write guard reads a lock from, so a lock the guard holds is a lock this refuses on too.
  for (const file of [path.join(top, '.kit', 'gate-lock.json'), path.join(top, '.kit', LOCK_FILE), path.join(common, LOCK_FILE)]) refuseLockAt(file);
  return common;
}

// Pillar 5: the shared quota ledger must be absent or a plain ledger; a link or a folder there is a hook fault.
function refuseQuotaFile(common) {
  const q = readQuota(common);
  if (q.ok) return;
  if (q.hookFault) throw new HookFault(q.error);
  throw new Refused(`the shared quota ledger: ${q.error}`);
}

function refuseLockAt(file) {
  // lstat, so a link that leads nowhere still counts as a lock. Any other error here reaches main, which refuses.
  if (!fs.lstatSync(file, { throwIfNoEntry: false })) return;
  let lock;
  try {
    lock = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (e) {
    throw new Refused(`cannot read the gate lock ${file}: ${e.code || 'it is not JSON'}`);
  }
  if (!lock || typeof lock !== 'object' || Array.isArray(lock)) throw new Refused(`the gate lock is not a JSON object: ${file}`);
  if (!Object.hasOwn(lock, 'branch')) return;
  const head = git(['symbolic-ref', '--quiet', '--short', 'HEAD']);
  const branch = head.status === 0 ? String(head.stdout).trim() : null;
  if (branch === null || lock.branch !== branch) throw new Refused(`the gate lock is for another branch (${lock.branch}): ${file}`);
}

function refuseProbe(probe) {
  if (probe === null) throw new Refused('a run without --smoke needs --probe <folder>');
  let files = [];
  try {
    files = fs.readdirSync(probe, { withFileTypes: true }).filter((e) => e.isFile()).map((e) => e.name);
  } catch (e) {
    throw new Refused(`cannot read the probe folder ${probe}: ${e.code || e.message}`);
  }
  if (!files.some((f) => f.endsWith('.md')) || !files.some((f) => f.endsWith('.behave.json'))) {
    throw new Refused(`the probe folder needs a .md and a .behave.json fixture: ${probe}`);
  }
}

// The seat a gate would run on, as recall.mjs resolves it: KIT_GATE_PROVIDER and KIT_GATE_MODEL, each model at its gate
// effort, its family the canonical one of the four (SPOF-22: never the legacy "claude"), and the rollback latch read.
function seatOf(rollbackPath) {
  const got = resolveGateSeat({ env: process.env, rollbackPath });
  if (got.ok) return got.seat;
  if (got.hookFault) throw new HookFault(got.error);
  throw new Refused(got.error);
}

// contracts.mjs buildSeatTuple, or the same record built by its rule when this runner copy has no contracts.mjs.
function seatTupleOf(seat, commitSha, timestamp) {
  const facts = { provider: seat.provider, model: seat.model, reasoningOption: seat.reasoningOption, commitSha, timestamp };
  if (contracts) return contracts.buildSeatTuple(facts);
  // R2-F7: the one seat hash (4 fields), so a fallback record matches every other record of the seat.
  return { ...facts, modelFamily: seat.modelFamily, seatHash: seatHashOf(seat) };
}

// EVT-0418 P1: trip <git-common>/evt-0418-recall-rollback.json atomically on escape, outsideRead, parity drop, or RB miss.
export function tripLicenceRollback(commonDir, { reason = 'recall_gate_trip', at = new Date().toISOString() } = {}) {
  return tripRecallLicenceLatch(commonDir, { reason, at });
}

export const NEON_SPLIT_SOAK_FILE = 'shadow-intake-147-neon-50-50-recall';
export const ROLLBACK_FILE_MAX_BYTES = 1024;
export const ROLLBACK_LATCH_MAX_BYTES = 4096;

/**
 * S2/S3: Validates <git-common>/evt-0418-recall-rollback.json in either:
 * - owner rollback schema: { reason, createdAt, ownerConfirmed: true } (<= 1024 B pure ASCII)
 * - machine latch schema: { tripped: true, reason, at } (<= 4096 B pure ASCII)
 * Regular file (not symlink, nlink === 1) -> forces Opus C=1.
 */
export function readRollbackFile(commonDir) {
  const file = path.join(commonDir, RECALL_LICENCE_ROLLBACK_FILE);
  let st = null;
  try { st = fs.lstatSync(file); } catch (e) {
    if (e && e.code === 'ENOENT') return { active: false, forceOpusSerial: false, hookFault: false, file };
    return { active: false, forceOpusSerial: false, hookFault: true, error: `rollback stat failed: ${e?.code || 'error'}`, file };
  }
  if (st.isSymbolicLink() || !st.isFile() || st.nlink !== 1) {
    return { active: true, forceOpusSerial: true, hookFault: true, error: `${RECALL_LICENCE_ROLLBACK_FILE} is a symlink, non-file, or hard-linked`, file };
  }
  if (st.size > ROLLBACK_LATCH_MAX_BYTES) {
    return { active: true, forceOpusSerial: true, hookFault: true, error: `${RECALL_LICENCE_ROLLBACK_FILE} exceeds ${ROLLBACK_LATCH_MAX_BYTES} B`, file };
  }
  const raw = fs.readFileSync(file, 'utf8');
  if (/[^\x20-\x7e\r\n]/.test(raw)) {
    return { active: true, forceOpusSerial: true, hookFault: true, error: `${RECALL_LICENCE_ROLLBACK_FILE} is not pure ASCII`, file };
  }
  let doc;
  try { doc = JSON.parse(raw); } catch {
    return { active: true, forceOpusSerial: true, hookFault: true, error: `${RECALL_LICENCE_ROLLBACK_FILE} is not valid JSON`, file };
  }
  if (doc && typeof doc.reason === 'string' && typeof doc.createdAt === 'string' && doc.ownerConfirmed === true) {
    if (st.size > ROLLBACK_FILE_MAX_BYTES) {
      return { active: true, forceOpusSerial: true, hookFault: true, error: `${RECALL_LICENCE_ROLLBACK_FILE} exceeds ${ROLLBACK_FILE_MAX_BYTES} B`, file };
    }
    return { active: true, forceOpusSerial: true, hookFault: false, reason: doc.reason, createdAt: doc.createdAt, ownerConfirmed: true, schema: 'owner', file };
  }
  if (doc && doc.tripped === true && typeof doc.reason === 'string' && typeof doc.at === 'string') {
    return { active: true, forceOpusSerial: true, hookFault: false, tripped: true, reason: doc.reason, at: doc.at, schema: 'latch', file };
  }
  return { active: true, forceOpusSerial: true, hookFault: false, error: `${RECALL_LICENCE_ROLLBACK_FILE} missing required fields`, file };
}

// EVT-0418 P1 + Intake #133 M7 + S2->S3 Neon 50/50 soak gate evaluator.
// Gate (a) shadow-133-recall-breaker (n >= 10, canary: false, 0 leaks) gates breaker changes.
// Gate (b) shadow-evt-0418-recall-licence (n >= 10, canary: false, NG #125 parity, 0 lower twice, k >= 3 base anchors, RB1..7)
// gates BOTH holds.json:3 'enforce' promotion AND leaving Opus as default.
// Gate (c) shadow-intake-147-neon-50-50-recall (n >= 10 clean, 0 leaks, parity >= 0.995/0.990, lowerTwice === 0,
// 100% W13, >= 2 planted Tier-0 + >= 2 planted non-Tier-0 @ >= 95% Opus agreement, <= 400 B ASCII + rowSha256, nlink === 1)
// gates the 3N+2O Tier-0 split; interim stays Opus 5/5 (5O-interim).
export function evaluateRecallSoakGates({ breakerRuns = [], licenceRuns = [], anchorsResult = null, rbResults = {}, neonSplitRuns = [], plantedRegressions = null, commonDir = null } = {}) {
  // R16-F5: every canary:false run counts, not only the clean ones: one dirty run (not ok, a leak, a missing leak count)
  // fails the gate, on top of the >= 10 clean runs.
  const dedupeByRunId = (runs) => {
    const seen = new Set();
    const out = [];
    for (const r of runs) {
      if (r && r.runId !== undefined && r.runId !== null && r.runId !== '') {
        const key = String(r.runId);
        if (seen.has(key)) continue;
        seen.add(key);
      }
      out.push(r);
    }
    return out;
  };
  const breakerReal = dedupeByRunId((Array.isArray(breakerRuns) ? breakerRuns : []).filter((r) => r && r.canary === false));
  const breakerClean = breakerReal.filter((r) => r.ok === true && r.leak === 0);
  const breakerFaults = [];
  if (breakerClean.length < 10) breakerFaults.push(`shadow-133-recall-breaker needs >= 10 clean canary:false runs, got ${breakerClean.length}`);
  if (breakerClean.length < breakerReal.length) breakerFaults.push(`shadow-133-recall-breaker has ${breakerReal.length - breakerClean.length} canary:false run(s) not ok or with a leak`);

  const licenceReal = dedupeByRunId((Array.isArray(licenceRuns) ? licenceRuns : []).filter((r) => r && r.canary === false));
  const licenceClean = licenceReal.filter((r) => (
    r.ok === true
    && r.leak === 0
    && Number(r.parityWording) >= NG125_PARITY_WORDING
    && Number(r.parityBehave) >= NG125_PARITY_BEHAVE
    && r.lowerTwice === 0
  ));
  const licenceFaults = [];
  if (licenceClean.length < 10) licenceFaults.push(`shadow-evt-0418-recall-licence needs >= 10 clean NG #125 runs, got ${licenceClean.length}`);
  if (licenceClean.length < licenceReal.length) licenceFaults.push(`shadow-evt-0418-recall-licence has ${licenceReal.length - licenceClean.length} canary:false run(s) not ok, leaking, lowered twice or under NG #125 parity`);
  if (!anchorsResult || anchorsResult.ok !== true || !Array.isArray(anchorsResult.anchors) || anchorsResult.anchors.length < 1) {
    licenceFaults.push('base gate-anchors.json is missing or invalid');
  } else if (anchorsResult.anchors.some((a) => !Number.isInteger(a.k) || a.k < 3)) {
    licenceFaults.push('every base anchor requires k >= 3');
  }
  const rbKeys = ['RB1', 'RB2', 'RB3', 'RB4', 'RB5', 'RB6', 'RB7'];
  const missedRb = rbKeys.filter((k) => !rbResults || rbResults[k] !== true);
  if (missedRb.length) licenceFaults.push(`canaries not passing: ${missedRb.join(', ')}`);

  const neonReal = dedupeByRunId((Array.isArray(neonSplitRuns) ? neonSplitRuns : []).filter((r) => r && r.canary === false));
  const neonClean = neonReal.filter((r) => (
    r.ok === true
    && r.leak === 0
    && Number(r.parityWording) >= 0.995
    && Number(r.parityBehave) >= 0.990
    && r.lowerTwice === 0
    && Number(r.w13Coverage) === 1
    && Number.isFinite(Number(r.bytes)) && Number(r.bytes) > 0 && Number(r.bytes) <= 400
    && r.pureAscii === true
    && /^[0-9a-f]{64}$/.test(String(r.rowSha256 || ''))
    && Number(r.nlink) === 1
  ));
  const neonSplitFaults = [];
  if (neonClean.length < 10) neonSplitFaults.push(`${NEON_SPLIT_SOAK_FILE} needs >= 10 clean runs, got ${neonClean.length}`);
  if (neonClean.length < neonReal.length) neonSplitFaults.push(`${NEON_SPLIT_SOAK_FILE} has ${neonReal.length - neonClean.length} dirty run(s)`);
  if (!plantedRegressions || Number(plantedRegressions.tier0Caught) < 2 || Number(plantedRegressions.nonTier0Caught) < 2) {
    neonSplitFaults.push(`${NEON_SPLIT_SOAK_FILE} needs >= 2 planted Tier-0 and >= 2 planted non-Tier-0 regressions caught`);
  } else if (!Number.isFinite(Number(plantedRegressions.opusAgreement)) || Number(plantedRegressions.opusAgreement) < 0.95) {
    neonSplitFaults.push(`${NEON_SPLIT_SOAK_FILE} planted catch agreement ${plantedRegressions.opusAgreement} is missing or under 0.95`);
  }
  const rollback = commonDir ? readRollbackFile(commonDir) : null;
  if (rollback && (rollback.active || rollback.hookFault)) {
    neonSplitFaults.push(`rollback active or faulted: ${rollback.error || rollback.reason || RECALL_LICENCE_ROLLBACK_FILE}`);
  }
  const neonSplitReady = neonSplitFaults.length === 0;

  return {
    breakerReady: breakerFaults.length === 0,
    breakerFaults,
    licenceReady: licenceFaults.length === 0,
    licenceFaults,
    neonSplitReady,
    neonSplitFaults,
    tier0SplitMode: neonSplitReady ? '3N+2O' : '5O-interim',
    rollbackLatchPath: rollback && (rollback.active || rollback.hookFault) ? rollback.file : null,
    canPromoteHoldsEnforce: breakerFaults.length === 0 && licenceFaults.length === 0,
    canLeaveOpusDefault: breakerFaults.length === 0 && licenceFaults.length === 0,
  };
}

function check(args) {
  if (!args.rulerUnlock) refuseEditedRecall();
  // A model or provider refusal first, as before; the latch is read once the git folder is known.
  seatOf(undefined);
  const base = verifyCommitRef(args.base);
  const commitSha = verifyCommitRef(args.cand);
  if (!args.rulerUnlock) refuseDirtyRuler();
  const common = refuseGateLock();
  refuseQuotaFile(common);
  // Check recall-breaker and evt-0418 recall-licence latches for symlink/non-file hook faults (RB1).
  const bLatch = inspectBreakerRollbackLatch(path.join(common, BREAKER_ROLLBACK_FILE));
  if (bLatch.hookFault) throw new HookFault(bLatch.error);
  const lLatch = inspectRecallLicenceLatch(path.join(common, RECALL_LICENCE_ROLLBACK_FILE));
  if (lLatch.hookFault) throw new HookFault(lLatch.error);
  // R1-F2: the git-common latch always; resolveGateSeat adds the KIT_RECALL_PROVIDER_ROLLBACK_FILE one to it.
  const seat = seatOf(path.join(common, ROLLBACK_LATCH_FILE));
  if (lLatch.forceOpusSerial && seat.provider !== 'anthropic') {
    throw new Refused('evt-0418 recall rollback latch is tripped: only anthropic C=1 runs');
  }
  if (!args.smoke) refuseProbe(args.probe);
  const timestamp = gitOut(['show', '-s', '--format=%cI', '--end-of-options', commitSha], 'no commit date').trim();
  return { label: args.label, smoke: args.smoke, base, commitSha, ...seat, seatTuple: seatTupleOf(seat, commitSha, timestamp), timestamp, control: 0, sessions: 0, ...(args.rulerUnlock ? { rulerUnlock: true } : {}) };
}

function main(argv) {
  const args = parseArgs(argv);
  if (!args) {
    process.stderr.write(`${USAGE}\n`);
    return 2;
  }
  let tuple;
  try {
    tuple = check(args);
  } catch (e) {
    const line = String(e.message).replace(/[\x00-\x1f\x7f]+/g, ' ');
    if (e instanceof HookFault) {
      process.stderr.write(`${JSON.stringify({ hookFault: true, exitCode: 2, error: `recall-gate: ${line}` })}\n`);
      return 2;
    }
    // One line, whatever a ref or git's own message holds.
    process.stderr.write(`recall-gate: refused: ${line}\n`);
    return 1;
  }
  console.log(args.json
    ? JSON.stringify(tuple)
    : `recall-gate: ${tuple.label}: checks passed, base ${tuple.base.slice(0, 7)}, candidate ${tuple.commitSha.slice(0, 7)}, model ${tuple.model}${tuple.rulerUnlock ? ', ruler unlocked' : ''}; no sessions ran`);
  return 0;
}

const realOf = (p) => { try { return fs.realpathSync(p); } catch { return path.resolve(p); } };
if (process.argv[1] && realOf(process.argv[1]) === realOf(fileURLToPath(import.meta.url))) {
  process.exitCode = main(process.argv.slice(2));
}
