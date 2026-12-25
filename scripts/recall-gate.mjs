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
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { resolveGateSeat, seatHashOf, readQuota, ROLLBACK_LATCH_FILE, BREAKER_ROLLBACK_FILE, RECALL_LICENCE_ROLLBACK_FILE, inspectBreakerRollbackLatch, inspectRecallLicenceLatch, tripRecallLicenceLatch, NG125_PARITY_WORDING, NG125_PARITY_BEHAVE } from './recall.mjs';
import safeSpawn from '../user/kit-tools/safe-spawn.cjs';

// Standalone secret-pattern guard so recall-gate.mjs works when copied alone without recall-auth.mjs.
const POOL_SOAK_SECRET_PATTERNS = [
  /sk-ant-[A-Za-z0-9_-]{20,}/,
  /\bsk-(?:proj-|svcacct-)?[A-Za-z0-9_-]{32,}/,
  /\b[rs]k_(?:live|test)_[A-Za-z0-9]{16,}/,
  /\bwhsec_[A-Za-z0-9]{24,}/,
  /\bgh[pousr]_[A-Za-z0-9]{30,}/,
  /\bgithub_pat_[A-Za-z0-9_]{50,}/,
  /\bxox[abposr]-[A-Za-z0-9-]{20,}/,
  /\bAIza[A-Za-z0-9_-]{35}\b/,
];
const containsSecret = (text) => POOL_SOAK_SECRET_PATTERNS.some((re) => re.test(String(text || '')));

const KIT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const RECALL = path.join(KIT, 'scripts', 'recall.mjs');
const LOCK_FILE = 'kit-gate-lock.json';
// SPOF-22 (U5): the seat tuple Shift Catcher reads is contracts.mjs buildSeatTuple's. A copy of this runner made with only
// the gate's own files has no contracts.mjs; it then builds the same record by the same rule (seatHash over provider,
// model and effort; the family read from the seat).
const CONTRACTS = path.join(KIT, 'user', 'kit-tools', 'contracts.mjs');
const contracts = fs.existsSync(CONTRACTS) ? await import(pathToFileURL(CONTRACTS).href) : null;
// #194 S1b: the signed graduation receipt (HMAC under the red-run key, at least 10 unique commits). A copy of this runner made
// without shadow-graduation.mjs cannot verify one, so a receipt it is handed is a DENY, never a pass.
const GRADUATION = path.join(KIT, 'user', 'kit-tools', 'shadow-graduation.mjs');
const graduation = fs.existsSync(GRADUATION) ? await import(pathToFileURL(GRADUATION).href) : null;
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

// EVT-0418 P1: trip <git-common>/kit-evt-0418-recall-rollback.json atomically on escape, outsideRead, parity drop, or RB miss.
export function tripLicenceRollback(commonDir, { reason = 'recall_gate_trip', at = new Date().toISOString() } = {}) {
  return tripRecallLicenceLatch(commonDir, { reason, at });
}

export const NEON_SPLIT_SOAK_FILE = 'shadow-intake-147-neon-50-50-recall';
export const RECALL_POOL_SOAK_FILE = 'shadow-intake-150-recall-pool';
// #193: the soak rows and the ETA gate rows live straight under the git common folder with a kit- name, which the edit fence
// (owner-proof, /^kit-/i) holds; the old <git-common>/shadow/ names are no longer written or read.
export const RECALL_POOL_SOAK_BASENAME = 'kit-shadow-intake-150-recall-pool.jsonl';
export const ETA_GATE_SOAK_BASENAME = 'kit-shadow-intake-193-eta-gate.jsonl';
// OD-2: only the newest 10 real runs are judged, so an old dirty run (16 of 121 on record) never holds the pool forever.
export const RECALL_POOL_CLEAN_WINDOW = 10;
export const RECALL_POOL_SOAK_MIN_RUNS = 10;
// OD-3: shadow C is 8 now; C=16 comes only after the post-soak owner yes, so graduated stays 8 until then.
export const RECALL_POOL_SHADOW_CONCURRENCY = 8;
export const RECALL_POOL_GRADUATED_CONCURRENCY = 8;
export const RECALL_POOL_CANARIES = Object.freeze(['C1', 'C2', 'C3', 'C4', 'C5']);
export const RECALL_POOL_ROW_MAX_BYTES = 400;
export const ROLLBACK_FILE_MAX_BYTES = 1024;
export const ROLLBACK_LATCH_MAX_BYTES = 4096;

function isPlainDirChain(dir) {
  const full = path.resolve(dir);
  const parts = [];
  let cur = full;
  while (true) {
    parts.unshift(cur);
    const parent = path.dirname(cur);
    if (parent === cur) break;
    cur = parent;
  }
  for (const p of parts) {
    let st;
    try {
      st = fs.lstatSync(p);
    } catch (e) {
      if (e && e.code === 'ENOENT') continue;
      return false;
    }
    if (st.isSymbolicLink() || !st.isDirectory()) return false;
  }
  return true;
}

/**
 * Intake #150 Step 1: Emits one kit-shadow-intake-150-recall-pool.jsonl row (#193: under the git common folder).
 * Format: {at, runId, canary, concurrency, aimdMin, races, blockedPrompts, phantomCalls, leaks, w13Coverage, rowSha256}
 * Enforces <= 400 B pure ASCII, regular file lstatSync nlink === 1, 0o600 POSIX mode, zero secrets, rollbackLatchPath: null.
 */
export function emitRecallPoolSoakRow({
  at = new Date().toISOString(),
  runId = '',
  canary = false,
  concurrency = RECALL_POOL_SHADOW_CONCURRENCY,
  aimdMin = RECALL_POOL_SHADOW_CONCURRENCY,
  races = 0,
  blockedPrompts = 0,
  phantomCalls = 0,
  leaks = 0,
  w13Coverage = 1,
} = {}, { file = null, commonDir = null, env = process.env } = {}) {
  const rollbackLatchPath = null;
  // #193 P2-5: KIT_RECALL_POOL_SOAK_FILE is locked: an environment variable never picks the file the soak is judged from.
  const opted = Boolean(file) || env?.KIT_RECALL_POOL_SOAK_EMIT === '1';
  if (env?.NODE_TEST_CONTEXT && !opted) {
    return { ok: true, skipped: true, hookFault: false, rollbackLatchPath };
  }
  const target = file || (commonDir
    ? path.join(commonDir, RECALL_POOL_SOAK_BASENAME)
    : path.join(os.homedir(), '.t3', 'scratch', 'shadow', RECALL_POOL_SOAK_BASENAME));
  const fault = (error) => ({ ok: false, hookFault: true, rollbackLatchPath, error, file: target });
  if (!isPlainDirChain(path.dirname(target))) {
    return fault('shadow parent contains symlink/junction or non-directory');
  }
  const body = {
    at: String(at),
    runId: String(runId),
    canary: Boolean(canary),
    concurrency: Number(concurrency),
    aimdMin: Number(aimdMin),
    races: Number(races),
    blockedPrompts: Number(blockedPrompts),
    phantomCalls: Number(phantomCalls),
    leaks: Number(leaks),
    w13Coverage: Number(w13Coverage),
  };
  for (const k of ['concurrency', 'aimdMin', 'races', 'blockedPrompts', 'phantomCalls', 'leaks', 'w13Coverage']) {
    if (!Number.isFinite(body[k]) || body[k] < 0) return fault(`invalid numeric field ${k}`);
  }
  const rowSha256 = crypto.createHash('sha256').update(JSON.stringify(body), 'utf8').digest('hex');
  const row = { ...body, rowSha256 };
  const line = `${JSON.stringify(row)}\n`;
  if (/[^\x20-\x7e\n]/.test(line)) return fault('shadow-intake-150-recall-pool row is not pure ASCII');
  const bytes = Buffer.byteLength(line, 'utf8');
  if (bytes > RECALL_POOL_ROW_MAX_BYTES) return fault(`shadow-intake-150-recall-pool row ${bytes} B exceeds ${RECALL_POOL_ROW_MAX_BYTES} B`);
  if (containsSecret(line)) return fault('shadow-intake-150-recall-pool row contains a secret pattern');
  try {
    fs.mkdirSync(path.dirname(target), { recursive: true, mode: 0o700 });
    let st = null;
    try { st = fs.lstatSync(target); } catch (e) {
      if (!e || e.code !== 'ENOENT') return fault(`cannot stat shadow file: ${e?.code || 'error'}`);
    }
    if (st && (st.isSymbolicLink() || !st.isFile() || st.nlink !== 1)) {
      return fault('shadow-intake-150-recall-pool.jsonl is a symlink, non-file, or hard-linked');
    }
    const openFlags = fs.constants.O_APPEND | fs.constants.O_CREAT | fs.constants.O_WRONLY | (process.platform !== 'win32' && fs.constants.O_NOFOLLOW ? fs.constants.O_NOFOLLOW : 0);
    const fd = fs.openSync(target, openFlags, 0o600);
    try {
      const fst = fs.fstatSync(fd);
      if (!fst.isFile() || fst.nlink !== 1) return fault('shadow-intake-150-recall-pool.jsonl nlink !== 1');
      fs.writeSync(fd, line, undefined, 'utf8');
    } finally {
      fs.closeSync(fd);
    }
    if (process.platform !== 'win32') {
      try { fs.chmodSync(target, 0o600); } catch { /* ignore */ }
    }
    return { ok: true, skipped: false, hookFault: false, rollbackLatchPath, file: target, bytes, row };
  } catch (e) {
    return fault(`shadow write failed: ${e?.code || e?.message || 'error'}`);
  }
}

/**
 * Intake #150 Step 1: Reads shadow-intake-150-recall-pool.jsonl from disk, verifying lstatSync
 * regular file nlink===1, pure ASCII, <= 400 B per line, and recomputing SHA-256 rowSha256.
 */
export function readRecallPoolSoakRows(file) {
  let st;
  try { st = fs.lstatSync(file); } catch (e) {
    if (e && e.code === 'ENOENT') return { ok: true, absent: true, rows: [], hookFault: false, rollbackLatchPath: null };
    return { ok: false, absent: false, rows: [], hookFault: true, rollbackLatchPath: null, error: `cannot stat soak file: ${e?.code || 'error'}` };
  }
  if (st.isSymbolicLink() || !st.isFile() || st.nlink !== 1) {
    return { ok: false, absent: false, rows: [], hookFault: true, rollbackLatchPath: null, error: `${RECALL_POOL_SOAK_FILE}.jsonl is a symlink, non-file, or hard-linked` };
  }
  const raw = fs.readFileSync(file, 'utf8');
  const rows = [];
  for (const line of raw.split('\n')) {
    if (!line.trim()) continue;
    const pureAscii = !/[^\x20-\x7e]/.test(line);
    const bytes = Buffer.byteLength(`${line}\n`, 'utf8');
    let parsed;
    try { parsed = JSON.parse(line); } catch {
      rows.push({ canary: false, races: 1, blockedPrompts: 0, phantomCalls: 0, leaks: 0, w13Coverage: 0, bytes, pureAscii, rowSha256: '', nlink: st.nlink });
      continue;
    }
    rows.push({ ...parsed, bytes, pureAscii, nlink: st.nlink });
  }
  return { ok: true, absent: false, rows, hookFault: false, rollbackLatchPath: null };
}

function verifyPoolRowSha256(r) {
  const hash = String(r?.rowSha256 || '');
  if (!/^[0-9a-f]{64}$/.test(hash)) return false;
  // When full row body fields are present, recompute and verify canonical SHA-256.
  if (typeof r.at === 'string' && r.concurrency !== undefined && r.aimdMin !== undefined) {
    const body = {
      at: String(r.at),
      runId: String(r.runId ?? ''),
      canary: Boolean(r.canary),
      concurrency: Number(r.concurrency),
      aimdMin: Number(r.aimdMin),
      races: Number(r.races),
      blockedPrompts: Number(r.blockedPrompts),
      phantomCalls: Number(r.phantomCalls),
      leaks: Number(r.leaks),
      w13Coverage: Number(r.w13Coverage),
    };
    const expected = crypto.createHash('sha256').update(JSON.stringify(body), 'utf8').digest('hex');
    return expected === hash;
  }
  return true;
}

/**
 * Intake #150 Step 1: Evaluates the 10-run shadow-intake-150-recall-pool graduation soak.
 * C=4 in shadow -> C=8 ONLY when n >= 10 clean runs (0 race, 0 blockedPrompts, 0 phantomCalls, 0 leaks,
 * 100% W13, <= 400 B ASCII, valid rowSha256, nlink === 1) + C1..C5 canaries + ownerApproved.
 * Fail-closed rollback via <git-common>/kit-evt-0418-recall-rollback.json forces C=1; rollbackLatchPath is always null.
 */
export function evaluateRecallPoolSoak({ poolRuns = [], canaryResults = {}, commonDir = null, ownerApproved = false, graduationReceiptFile = null, receiptKey = null } = {}) {
  const seen = new Set();
  const real = [];
  for (const r of Array.isArray(poolRuns) ? poolRuns : []) {
    if (!r || r.canary !== false) continue;
    if (r.runId !== undefined && r.runId !== null && r.runId !== '') {
      const key = String(r.runId);
      if (seen.has(key)) continue;
      seen.add(key);
    }
    real.push(r);
  }
  // OD-2: the trailing window is what the soak judges; older runs are history.
  const windowRuns = real.slice(-RECALL_POOL_CLEAN_WINDOW);
  const clean = windowRuns.filter((r) => (
    r.races === 0
    && r.blockedPrompts === 0
    && r.phantomCalls === 0
    && r.leaks === 0
    && Number(r.w13Coverage) === 1
    && Number.isFinite(Number(r.bytes)) && Number(r.bytes) > 0 && Number(r.bytes) <= RECALL_POOL_ROW_MAX_BYTES
    && r.pureAscii === true
    && verifyPoolRowSha256(r)
    && Number(r.nlink) === 1
  ));
  const poolFaults = [];
  if (clean.length < RECALL_POOL_SOAK_MIN_RUNS) {
    poolFaults.push(`${RECALL_POOL_SOAK_FILE} needs >= ${RECALL_POOL_SOAK_MIN_RUNS} clean runs, got ${clean.length}`);
  }
  if (clean.length < windowRuns.length) {
    poolFaults.push(`${RECALL_POOL_SOAK_FILE} has ${windowRuns.length - clean.length} dirty run(s) in the trailing ${RECALL_POOL_CLEAN_WINDOW}`);
  }
  const missedCanaries = RECALL_POOL_CANARIES.filter((k) => !canaryResults || canaryResults[k] !== true);
  if (missedCanaries.length) {
    poolFaults.push(`${RECALL_POOL_SOAK_FILE} canaries not passing: ${missedCanaries.join(', ')}`);
  }
  const rollback = commonDir ? readRollbackFile(commonDir) : null;
  const rollbackActive = Boolean(rollback && (rollback.active || rollback.hookFault));
  if (rollbackActive) {
    poolFaults.push(`rollback active or faulted: ${rollback.error || rollback.reason || RECALL_LICENCE_ROLLBACK_FILE}`);
  }
  // #194 S1b: a signed graduation receipt, when one is named, must verify (HMAC, 10 unique commits) or the pool is not ready.
  let signedReceipt = null;
  if (graduationReceiptFile) {
    signedReceipt = graduation
      ? graduation.verifySignedGraduationReceiptFile(graduationReceiptFile, { expectedGateId: RECALL_POOL_SOAK_FILE, ...(receiptKey ? { key: receiptKey } : { dirs: [KIT] }) })
      : { ok: false, verdict: 'DENY', errors: ['shadow-graduation.mjs is not beside this runner'] };
    if (!signedReceipt.ok) poolFaults.push(`${RECALL_POOL_SOAK_FILE} signed graduation receipt: ${(signedReceipt.errors || []).join('; ') || 'DENY'}`);
  }
  const poolReady = poolFaults.length === 0;
  const poolConcurrency = rollbackActive
    ? 1
    : (poolReady && ownerApproved === true ? RECALL_POOL_GRADUATED_CONCURRENCY : RECALL_POOL_SHADOW_CONCURRENCY);
  return {
    poolReady,
    poolFaults,
    poolConcurrency,
    rollbackActive,
    rollbackLatchPath: null,
    cleanRuns: clean.length,
    totalRealRuns: real.length,
    windowRuns: windowRuns.length,
    ...(signedReceipt ? { signedReceipt: { ok: signedReceipt.ok, verdict: signedReceipt.verdict } } : {}),
  };
}

/**
 * S2/S3: Validates <git-common>/kit-evt-0418-recall-rollback.json (or its legacy name) in either:
 * - owner rollback schema: { reason, createdAt, ownerConfirmed: true } (<= 1024 B pure ASCII)
 * - machine latch schema: { tripped: true, reason, at } (<= 4096 B pure ASCII)
 * Regular file (not symlink, nlink === 1) -> forces C=1 serial.
 */
export function readRollbackFile(commonDir) {
  const now = readRollbackFileOne(commonDir, RECALL_LICENCE_ROLLBACK_FILE);
  // The agent-model hook still writes the legacy name; either one tripped or faulted holds the pool.
  const old = readRollbackFileOne(commonDir, LEGACY_LICENCE_ROLLBACK_FILE);
  if (now.hookFault) return now;
  if (old.hookFault) return old;
  return old.active ? old : now;
}

const LEGACY_LICENCE_ROLLBACK_FILE = 'evt-0418-recall-rollback.json';

function readRollbackFileOne(commonDir, name) {
  const file = path.join(commonDir, name);
  let st = null;
  try { st = fs.lstatSync(file); } catch (e) {
    if (e && e.code === 'ENOENT') return { active: false, forceSerial: false, hookFault: false, file };
    return { active: false, forceSerial: false, hookFault: true, error: `rollback stat failed: ${e?.code || 'error'}`, file };
  }
  if (st.isSymbolicLink() || !st.isFile() || st.nlink !== 1) {
    return { active: true, forceSerial: true, hookFault: true, error: `${name} is a symlink, non-file, or hard-linked`, file };
  }
  if (st.size > ROLLBACK_LATCH_MAX_BYTES) {
    return { active: true, forceSerial: true, hookFault: true, error: `${name} exceeds ${ROLLBACK_LATCH_MAX_BYTES} B`, file };
  }
  const raw = fs.readFileSync(file, 'utf8');
  if (/[^\x20-\x7e\r\n]/.test(raw)) {
    return { active: true, forceSerial: true, hookFault: true, error: `${name} is not pure ASCII`, file };
  }
  let doc;
  try { doc = JSON.parse(raw); } catch {
    return { active: true, forceSerial: true, hookFault: true, error: `${name} is not valid JSON`, file };
  }
  if (doc && typeof doc.reason === 'string' && typeof doc.createdAt === 'string' && doc.ownerConfirmed === true) {
    if (st.size > ROLLBACK_FILE_MAX_BYTES) {
      return { active: true, forceSerial: true, hookFault: true, error: `${name} exceeds ${ROLLBACK_FILE_MAX_BYTES} B`, file };
    }
    return { active: true, forceSerial: true, hookFault: false, reason: doc.reason, createdAt: doc.createdAt, ownerConfirmed: true, schema: 'owner', file };
  }
  if (doc && doc.tripped === true && typeof doc.reason === 'string' && typeof doc.at === 'string') {
    return { active: true, forceSerial: true, hookFault: false, tripped: true, reason: doc.reason, at: doc.at, schema: 'latch', file };
  }
  return { active: true, forceSerial: true, hookFault: false, error: `${name} missing required fields`, file };
}

// EVT-0418 P1 + Intake #133 M7 + S2->S3 Neon 50/50 soak gate evaluator.
// Gate (a) shadow-133-recall-breaker (n >= 10, canary: false, 0 leaks) gates breaker changes.
// Gate (b) shadow-evt-0418-recall-licence (n >= 10, canary: false, NG #125 parity, 0 lower twice, k >= 3 base anchors, RB1..7)
// gates BOTH holds.json:3 'enforce' promotion AND leaving Opus as default.
// Gate (c) shadow-intake-147-neon-50-50-recall (n >= 10 clean, 0 leaks, parity >= 0.995/0.990, lowerTwice === 0,
// 100% W13, >= 2 planted Tier-0 + >= 2 planted non-Tier-0 @ >= 95% Opus agreement, <= 400 B ASCII + rowSha256, nlink === 1)
// gates the 3N+2O Tier-0 split; interim stays Opus 5/5 (5O-interim).
export function evaluateRecallSoakGates({ breakerRuns = [], licenceRuns = [], anchorsResult = null, rbResults = {}, neonSplitRuns = [], plantedRegressions = null, poolRuns = [], poolCanaries = {}, ownerApproved = false, commonDir = null } = {}) {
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
  const poolEval = evaluateRecallPoolSoak({ poolRuns, canaryResults: poolCanaries, commonDir, ownerApproved });

  return {
    breakerReady: breakerFaults.length === 0,
    breakerFaults,
    licenceReady: licenceFaults.length === 0,
    licenceFaults,
    neonSplitReady,
    neonSplitFaults,
    tier0SplitMode: neonSplitReady ? '3N+2O' : '5O-interim',
    poolReady: poolEval.poolReady,
    poolFaults: poolEval.poolFaults,
    poolConcurrency: poolEval.poolConcurrency,
    poolRollbackLatchPath: null,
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
  // Check recall-breaker and kit-evt-0418 recall-licence latches for symlink/non-file hook faults (RB1).
  const bLatch = inspectBreakerRollbackLatch(path.join(common, BREAKER_ROLLBACK_FILE));
  if (bLatch.hookFault) throw new HookFault(bLatch.error);
  const lLatch = inspectRecallLicenceLatch(path.join(common, RECALL_LICENCE_ROLLBACK_FILE));
  if (lLatch.hookFault) throw new HookFault(lLatch.error);
  // R1-F2: the git-common latch always; resolveGateSeat adds the KIT_RECALL_PROVIDER_ROLLBACK_FILE one to it.
  const seat = seatOf(path.join(common, ROLLBACK_LATCH_FILE));
  if (lLatch.forceSerial && seat.provider !== 'anthropic') {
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
