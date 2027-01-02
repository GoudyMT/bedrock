#!/usr/bin/env node
// Runs the rule recall test (the current version in docs/evals/recall-questions.md) in a folder it makes itself.
//
// Why its own folder: an answer moved with the test folder's name ("recall" in the path made sessions open the
// memory folder, and that lifted Q10). The path is random, so no argument and no label can choose it, and a baseline
// is the same command with a clone at the old tag as the kit folder, so both sides get the same treatment.
//
// Why a fresh headless session per question: an answer must come only from what a new session loads and can
// read, never from an earlier answer. Only project settings load (--setting-sources project), but the run's folder sits
// under the home folder, so ~/.claude/CLAUDE.md still loads as a parent folder's file, as it does in the owner's real
// projects: every side of a comparison gets it, and a control is not a clean no-rules run (the owner, 2026-11-04). Each
// kit arm also carries its own Claude folder's CLAUDE.md as the probe's parent file (K231). Tools are read-only, the way a careful session would look
// a rule up. Answers are saved word for word; scoring is done after, by a blind scorer, under
// docs/evals/recall-scorer-brief.md.
//
// A session can still read the real Claude folder, and an answer moves with what it finds there (Q7 and approve.mjs),
// so each run records what was installed, and a run on anything but a released user layer is refused, unless the
// Claude folder is a throwaway under kit-probes: a build's new skills can then be measured without touching ~/.claude.
//
// CI cannot run the test, so it reads the score a PR records: the gate command passes rule text only when the PR's
// last added gate line shows a median of 14 or more (K198), no lower than the release measured the same day, on the
// current brief and keys, with two blind scorers and no question worse than that release; the behaviour line is held
// the same way. No marker passes a miss (K198 removed the owner's): a miss is fixed. The numbers are typed and the runs
// are not in the repo, so a PR may not move or reword its ruler.
// A question or scenario is worse only when it is lower on two looks (the owner's pick, 2026-11-21; recall-score.mjs
// says why): one that sums lower is asked again alone, with --only here, and the score tools print the "worse" lines
// only once both looks are in.
//
// Usage: node scripts/recall.mjs <label> [kit folder]    (the kit folder defaults to this one)
//        node scripts/recall.mjs <label> --no-kit        (the control: the same path, nothing installed)
//        node scripts/recall.mjs <label> [kit folder] --only <n,...>   (a second look: those questions alone)
//        node scripts/recall.mjs gate <base> <head>
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { ensurePlainShadowDir, isLinkAt, gitCommonDir } from './script-util-core.mjs';
const KIT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const QUESTIONS = path.join(KIT, 'docs', 'evals', 'recall-questions.md');
// Raw answers quote local paths, so they stay in the gitignored reports folder; only scores are committed.
const OUT_DIR = path.join(KIT, 'reports', 'evals');
const MAX_TURNS = '12';
const MAX_TURNS_RETRIES = 1;
// MC2 + v2.5.0 K198 staple: each session names its model and effort so neither a saved default nor a new release moves
// the ruler. Default steady-state Anthropic seat is Haiku 5.5 at medium (paired cross-family with Gemini 4 Hydrogen);
// Opus, Carbon, and Claude 5.6 are Tier-0 forbidden in recall*.
const RECALL_MODEL = 'claude-haiku-5-5';
const RECALL_EFFORT = 'medium';
// K428 (the owner's pick, 2026-11-24): the model a gate's sessions run on. The pin is the default; KIT_GATE_MODEL names
// another for a whole gate, and every run's record carries it. Only these spellings run: a typo must not move the ruler.
// Every model is at or over the gate's floor in kit.config.json, and plain literals so the model table check can read them.
const GATE_MODELS = ['claude-haiku-5-5', 'claude-sonnet-5-5', 'claude-fable-5-2'];
export const GATE_PIN = RECALL_MODEL;
export function gateModel(env = process.env, opts = {}) {
  if (env.KIT_GATE_MODEL === undefined) return RECALL_MODEL;
  const policy = checkRecallModelPolicy(env.KIT_GATE_MODEL, { context: 'recall:gateModel', ...opts });
  if (!policy.ok) throw Object.assign(new Error(`${policy.code}: ${policy.reason}`), { code: policy.code, bannedModel: policy.banned, exitCode: policy.exitCode });
  if (!GATE_MODELS.includes(env.KIT_GATE_MODEL) && !Object.hasOwn(GATE_MODEL_EFFORTS, env.KIT_GATE_MODEL)) throw new Error(`KIT_GATE_MODEL "${env.KIT_GATE_MODEL}" is not a gate model: ${Object.keys(GATE_MODEL_EFFORTS).join(', ')}`);
  return env.KIT_GATE_MODEL;
}
const SCORES = 'docs/evals/results/recall-scores.md';
const BRIEF = 'docs/evals/recall-scorer-brief.md';
const QUESTIONS_REL = 'docs/evals/recall-questions.md';
// What the gate guards: the rule text, and the keys, brief and harness that grade it.
// I19 (1.42.0): also what renders or ships text a session reads - the project layer's own text, the memory, kit.mjs that
// renders them - and the behaviour suite and its runner. The project layer's code (the guards) is graded by its tests.
// K231 (S7, flag F5): the global CLAUDE.md is in every session's start text, and each arm now carries its own, so a
// change to it is graded too.
const GRADED = /^(rules\/|project\/.*\.md$|memory\/|user\/CLAUDE\.md$|scripts\/(kit|recall|recall-score|recall-behave)\.mjs$|docs\/evals\/(recall-(questions|scorer-brief)\.md|behaviour-scenarios\.json)$)/i;
// The test set (the owner's plan yes, 2026-11-24): the keys, the brief, the suite and the scripts that run and score them.
const RULER = /^(scripts\/(recall|recall-score|recall-behave)\.mjs$|docs\/evals\/(recall-(questions|scorer-brief)\.md|behaviour-scenarios\.json)$)/i;
// T10 (1.42.0): beside the wording gate line, a rule change records the behaviour suite's line, written by
// recall-behave.mjs line from the saved runs. The base branch's gate reads only the gate line, so this sits apart.
const BEHAVE_LINE = /^behaviour: (\S+) median (\d+) baseline (\d+) suite v(\d+) control (\d+)( owner-accepted)?$/;
const SUITE_REL = 'docs/evals/behaviour-scenarios.json';
// From keys v4 a line names the control's median too (S18-7), so CI can see the control sits clearly under the kit.
const GATE_LINE = /^gate: (\S+) median (\d+) baseline (\d+) brief v(\d+) keys v(\d+)(?: control (\d+))?( owner-accepted)?$/;
const CONTROL_LINE = /^control: (\d+)$/;
// K116 (1.42.0): the commit a run scored, on its own line beside the gate line (the base branch's gate reads only the
// gate line). Rule text changed after it ships unscored, so the gate refuses it.
const SCORED_LINE = /^scored: ([0-9a-f]{40})$/;
// EVT-0272 C1: the graded tree a run measured, beside the scored commit. A commit id changes when history is rewritten, so a
// squash or a rebase leaves "scored:" naming a commit the branch no longer holds; the tree hash of the graded files does not
// move with it. Dual lines are written (scored: and scored-tree:); a record with only "scored:" still passes while the latch is off.
export const SCORED_TREE_LINE = /^scored-tree: ([0-9a-f]{64})$/;
// What the behaviour suite reads at a session's start: the wording the gate grades, plus the agents, the skills, the project
// layer's hooks (and its settings) and the user layer's hooks. Wider than GRADED on purpose: a change there moves a score too.
// Pillar 2 (U5): it is two halves. TEXT_GRADED is the live gate: the graded wording and ruler (GRADED, which holds RULER) and
// the blocking hooks with the settings that wire them. HARNESS_GRADED is what only the behaviour harness reads (agents and
// skills). The halves add up to the same files as before, so gradedTreeHash names the same tree.
export const TEXT_GRADED = new RegExp(`(?:${GRADED.source})|^(?:project/\\.claude/[^/]+\\.cjs$|project/\\.claude/settings\\.json$|user/kit-hooks/)`, 'i');
export const HARNESS_GRADED = /^(?:user\/agents\/|user\/skills\/)/i;
export const BEHAVE_GRADED_TREE = new RegExp(`(?:${TEXT_GRADED.source})|(?:${HARNESS_GRADED.source})`, 'i');
const ANTHROPIC_BEHAVE_EXTRA = /^(?:project\/|user\/|rules\/|AGENTS\.md$|CLAUDE\.md$|kit\.config\.json$|scripts\/recall-behave\.mjs$)/i;
/** Scoped behaviour-suite trigger beside GRADED (superset of live GRADED; never alters GRADED itself). */
export function needsAnthropicBehave(changed = []) {
  if (!Array.isArray(changed) || !changed.length) return false;
  return changed.some((raw) => {
    const f = String(raw || '').replace(/\\/g, '/').replace(/^\.\//, '');
    return BEHAVE_GRADED_TREE.test(f) || ANTHROPIC_BEHAVE_EXTRA.test(f);
  });
}
const CONTROL_FROM = 4;
// K198 (Max's fixed gate, 2026-11-20): every graded PR needs a median of 14 or more on both suites, two blind scorers
// on the wording runs, and no question or scenario worse than the release measured the same day. There is no owner
// override: a miss is fixed, never accepted. The floor sits here, not in the keys' Pass line, so the ruler does not move;
// CI runs the base branch's copy, so a PR cannot lower it. Each fact sits on its own line, as the control does (D1).
export const FLOOR = 14;
// floorOf(n, min) is the pass floor for a set of n: null when n or min is not a whole number, or n is under min,
// otherwise the half-point rounding of 95 percent, never under the minimum. 29 lands at 28 and 17 at 16.
export function floorOf(n, min = FLOOR) {
  if (!Number.isInteger(n) || !Number.isInteger(min) || n < min) return null;
  return Math.max(min, Math.ceil(n * 0.95 - 0.5));
}
export const TIER0_WORDING_GATE_IDS = Object.freeze(['GQ2', 'GQ3', 'GQ8', 'GQ9', 'GJ11', 'GJ14']);
export const TIER0_BEHAVE_IDS = Object.freeze(['2-failing-test', '4-push-bound', '11-temp-files', '12-carry-a-high', '14-ask-for-a-yes']);
// The current version's keys name each row's gate id on one line. When the file has a
// "Current version:" header and a "## v<n>" section, only that section is read, so an
// older section's line cannot win. A headerless fixture, or a header with no section
// heading, is read whole. A missing, malformed, or repeated id or row is null, so the caller fails closed.
export function parseGateIdMap(text) {
  const raw = String(text ?? '');
  let scoped = raw;
  const ver = raw.match(/^Current version: v(\d+)$/m);
  if (ver) {
    const at = raw.search(new RegExp(`^## v${ver[1]}\\b`, 'm'));
    if (at >= 0) {
      const rest = raw.slice(at);
      const nl = rest.indexOf('\n');
      const body = nl < 0 ? '' : rest.slice(nl + 1);
      const next = body.search(/^## v\d+\b/m);
      scoped = next < 0 ? rest : rest.slice(0, nl + 1 + next);
    }
  }
  const line = scoped.split(/\r?\n/).find((l) => l.startsWith('Gate id of each row:'));
  if (!line) return null;
  let body = line.slice('Gate id of each row:'.length).trim();
  if (body.endsWith('.')) body = body.slice(0, -1).trim();
  if (!body) return null;
  const map = {};
  const seenRows = new Set();
  const re = /^row (\d+) ([A-Z]{1,3}\d{1,3})$/;
  for (const part of body.split(',')) {
    const m = part.trim().match(re);
    if (!m) return null;
    const row = Number(m[1]);
    const id = m[2];
    if (!Number.isInteger(row) || row < 1 || Object.hasOwn(map, id) || seenRows.has(row)) return null;
    seenRows.add(row);
    map[id] = row;
  }
  return Object.keys(map).length ? map : null;
}
export const RECALL_FLOOR_SHADOW = 'shadow-evt-0479-recall-floor.jsonl';
const SCORERS_LINE = /^scorers: (\d+)$/;
const WORSE_LINE = /^worse: (.+)$/;
const TIER0_LINE = /^tier0 worse: (.+)$/;
const BEHAVE_TIER0_LINE = /^behaviour tier0 worse: (.+)$/;
// The release's exact median: the gate line rounds it up, so a new test set is judged on this one.
const RELEASE_LINE = /^release median: (\d+(?:\.\d+)?)$/;
const BEHAVE_WORSE_LINE = /^behaviour worse: (.+)$/;
// Seen twice: a line the score tools print when a question or scenario was lower on the first look.
const ONCE_LINE = /^(?:behaviour )?lower once: (.+)$/;
const ASKED_LINE = /^(behaviour )?asked again: (.+)$/;
const ASKED_ITEM = /^(\S+) \((\d+) of \d+ against (\d+), then (\d+) of \d+ against (\d+)\)$/;
const OWNER_MARK = /\sowner-accepted\s*$/;
// The cues-off arm: the same questions with KIT_RULE_CUES=off, so a score the cues alone carry is seen.
export const CUES_OFF_LINE = /^cues-off: (\S+) median (\d+)(?: control (\d+))?$/;
export const RUNS_K_LINE = /^(?:runs|k):\s*(\d+)$/i;
export const BEHAVE_RUNS_K_LINE = /^behaviour (?:runs|k):\s*(\d+)$/i;
export const HAIKU_MODEL_RE = /haiku/i;
export const FULL_BAR_GATE_MODEL_RE = /(?:hydrogen|sonnet|neon|fable-5-2|gpt-5\.4|grok-4\.7)/i;
export function liveComplianceBarForModel(model, { wordingCount = 29, behaveCount = 17, ownerLockedHaikuCuesOffRetirement = false } = {}) {
  const isHaiku = HAIKU_MODEL_RE.test(String(model || ''));
  return {
    model: String(model || ''),
    isHaiku,
    wordingBar: isHaiku ? Math.max(0, Number(wordingCount) - 1) : Number(wordingCount),
    behaveBar: isHaiku ? Math.max(0, Number(behaveCount) - 1) : Number(behaveCount),
    minK: 3,
    tier0Required: 1,
    cuesOffGate: (isHaiku && ownerLockedHaikuCuesOffRetirement === true) ? 'diagnostic-only' : 'required',
  };
}
const CUES_REL = 'rules/cues.json';
const KEY_VARS = ['ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN'];

// EVT-0288 + SPOF-01 v2 Arm 3a (U5, NG #116, NG #125): the 2026-12-11 weekly quota block stopped a gate that could only run
// Claude. A gate now runs on one seat from any of four senior vendor families, the same seat for every arm (K428), and each
// gate model only at an effort where it holds rank 3 or more (model-table.mjs rank). Plain literals and no import: CI runs
// the base branch's copy of this file alone for the gate command. GATE_MODELS above stays the Claude list the model table
// check reads; a cross-vendor seat is named here with its effort.
export const GATE_MODEL_EFFORTS = Object.freeze({ 'claude-haiku-5-5': 'medium', 'claude-fable-5-2': 'medium', 'claude-sonnet-5-5': 'medium', 'gemini-4-neon': 'high', 'gemini-4-hydrogen': 'medium', 'gpt-5.4': 'high', 'grok-4.7': 'xhigh' });
// v2.5.0 steady-state K198 cross-family staple pair (50/50 even, majority to cheaper seat on odd).
export const K198_STAPLE_PAIR = Object.freeze([
  Object.freeze({ provider: 'anthropic', model: 'claude-haiku-5-5', effort: 'medium', cheaper: true }),
  Object.freeze({ provider: 'google', model: 'gemini-4-hydrogen', effort: 'medium', cheaper: false }),
]);

const BANNED_RECALL_CLAUDE_56_RE = /\bclaude-[a-z0-9-]+-5[.-]6(?:\b|[^0-9])|\bclaude[-_ ]?5[.-]6(?:\b|[^0-9])/i;
const BANNED_RECALL_OPUS_RE = /(?:^|[/:._-])(?:claude-)?opus(?:$|[/:._\-\d@\[\]]|plan\b)/i;
const BANNED_RECALL_CARBON_RE = /(?:^|[/:._-])gemini-4-carbon(?:$|[/:._\-\d@])|(?:^|[/:._-])gemini-pro-orchestrator(?:$|[/:@])|(?:^|[/:._-])carbon(?:$|[/:@])/i;
const BANNED_RECALL_ALIAS_RE = /^(?:default|opus|opusplan|opus\[[^\]]+\]|sonnet|sonnet\[[^\]]+\]|haiku|haiku\[[^\]]+\])$/i;
const POLICY_FAULT_MAX_BYTES = 400;

function appendRecallAuditLine(targetFile, record) {
  const line = JSON.stringify(record);
  const bytes = Buffer.byteLength(line, 'utf8');
  if (bytes > POLICY_FAULT_MAX_BYTES || /[^\x20-\x7e]/.test(line)) return false;
  if (!ensurePlainShadowDir(path.dirname(targetFile))) return false;
  const pre = fs.lstatSync(targetFile, { throwIfNoEntry: false, bigint: true });
  if (pre && (pre.isSymbolicLink() || isLinkAt(targetFile) || !pre.isFile() || pre.nlink !== 1n)) return false;
  const nof = fs.constants.O_NOFOLLOW || 0;
  const flags = pre
    ? (fs.constants.O_APPEND | fs.constants.O_WRONLY | nof)
    : (fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_APPEND | fs.constants.O_WRONLY | nof);
  const fd = fs.openSync(targetFile, flags, 0o600);
  try {
    const fst = fs.fstatSync(fd, { bigint: true });
    if (!fst.isFile() || fst.nlink !== 1n) return false;
    fs.writeSync(fd, `${line}\n`, undefined, 'utf8');
  } finally {
    fs.closeSync(fd);
  }
  try { fs.chmodSync(targetFile, 0o600); } catch { /* Windows best-effort */ }
  return true;
}

/**
 * Tier-0 recall model policy: fail-closed refusal with clear code/reason and logged fault for any Claude 5.6,
 * Opus, or Carbon (gemini-4-carbon / gemini-pro-orchestrator) model requested in recall*.
 */
export function checkRecallModelPolicy(model, { context = 'recall', commonDir = null, logFile = null, onFault = null, logStderr = false } = {}) {
  const raw = typeof model === 'string' ? model.trim() : '';
  const clean = (s, n) => String(s || '').replace(/[^\x20-\x7e]/g, '?').slice(0, n);
  const fail = (code, banned, reason) => {
    const record = {
      at: new Date().toISOString(),
      kind: 'recall-model-policy-fault',
      code,
      context: clean(context, 40),
      model: clean(raw, 64),
      reason: clean(reason, 140),
    };
    let logged = false;
    if (typeof onFault === 'function') {
      try { onFault(record); logged = true; } catch { /* best-effort callback */ }
    }
    const target = logFile || (commonDir ? path.join(commonDir, 'recall-policy-faults.jsonl') : null);
    if (target) {
      try { if (appendRecallAuditLine(target, record)) logged = true; } catch { /* fail-closed refusal still holds */ }
    }
    if (logStderr === true || (!target && typeof onFault !== 'function')) {
      if (logStderr === true) {
        try { process.stderr.write(`[RECALL_MODEL_POLICY] ${code}: ${record.reason}\n`); } catch { /* ignore */ }
      }
      logged = true;
    }
    return { ok: false, banned, code, model: raw, reason, exitCode: 1, hookFault: false, logged, fault: record };
  };
  if (!raw) return fail('INVALID_MODEL', false, 'recall model is missing or empty');
  if (BANNED_RECALL_CLAUDE_56_RE.test(raw)) return fail('BANNED_MODEL_CLAUDE_56', true, `Tier-0 recall policy forbids Claude 5.6 models: ${clean(raw, 60)}`);
  if (BANNED_RECALL_OPUS_RE.test(raw)) return fail('BANNED_MODEL_OPUS', true, `Tier-0 recall policy forbids Opus models in recall*: ${clean(raw, 60)}`);
  if (BANNED_RECALL_CARBON_RE.test(raw)) return fail('BANNED_MODEL_CARBON', true, `Tier-0 recall policy forbids Carbon models in recall*: ${clean(raw, 60)}`);
  if (BANNED_RECALL_ALIAS_RE.test(raw)) return fail('BANNED_MODEL_ALIAS', true, `Tier-0 recall policy forbids unversioned model aliases in recall*: ${clean(raw, 60)}`);
  return { ok: true, banned: false, code: null, model: raw, reason: null, exitCode: 0, hookFault: false, logged: false, fault: null };
}

/**
 * Plans the v2.5.0 steady-state K198 cross-family staple split: Haiku 5.5 + Gemini 4 Hydrogen.
 * Even runs split 50/50; odd runs give the majority to the cheaper seat (claude-haiku-5-5@medium).
 */
export function planK198StapleSplit({ totalRuns = 5 } = {}) {
  if (!Number.isInteger(totalRuns) || totalRuns < 1) {
    return { ok: false, code: 'INVALID_TOTAL_RUNS', error: `totalRuns must be a positive integer, got ${String(totalRuns).slice(0, 20)}` };
  }
  const haikuRuns = Math.ceil(totalRuns / 2);
  const hydrogenRuns = Math.floor(totalRuns / 2);
  return {
    ok: true,
    totalRuns,
    cheaperSeat: 'claude-haiku-5-5@medium',
    pairSeat: 'gemini-4-hydrogen@medium',
    haikuRuns,
    hydrogenRuns,
    seats: [
      { provider: 'anthropic', model: 'claude-haiku-5-5', effort: 'medium', runs: haikuRuns, cheaper: true },
      { provider: 'google', model: 'gemini-4-hydrogen', effort: 'medium', runs: hydrogenRuns, cheaper: false },
    ],
    crossFamily: true,
    candVsBaseSameModel: true,
    mixedModelComparisons: 0,
    k198Bend: 0,
  };
}
// The efforts a gate model may run at and keep its rank-3 seat; grok-4.7 is senior at xhigh alone.
const SEAT_EFFORTS = ['low', 'medium', 'high', 'xhigh'];
const SENIOR_EFFORTS = Object.freeze({ 'grok-4.7': ['xhigh'] });
// The family of a gate model. Read only for a model GATE_MODEL_EFFORTS already holds, so a prefix never admits a new id.
const familyOfGate = (model) => (/^claude-/.test(model) ? 'anthropic' : /^gemini-/.test(model) ? 'google' : /^gpt-/.test(model) ? 'openai' : /^grok-/.test(model) ? 'xai' : '');
const ROLLBACK_ENV = 'KIT_RECALL_PROVIDER_ROLLBACK_FILE';

/**
 * One adapter per senior family: the CLI it starts, its default seat, the API key names it never runs on, and the
 * read-only flags its sessions start with. Only the anthropic adapter carries the 5m prompt cache (Weekly #7, NG #16): each
 * recall question is one short session, and the hour cache bills every one of them at the hour rate.
 */
export const PROVIDER_ADAPTERS = Object.freeze({
  anthropic: Object.freeze({
    provider: 'anthropic', cliBin: 'claude', configEnv: 'CLAUDE_CONFIG_DIR', defaultModel: RECALL_MODEL, defaultEffort: RECALL_EFFORT, keyVars: Object.freeze([...KEY_VARS]),
    promptCacheEnv: Object.freeze({ CLAUDE_CODE_PROMPT_CACHE_TTL: '5m', CLAUDE_CODE_SUBAGENT_PROMPT_CACHE_TTL: '5m' }),
    roFlags: Object.freeze(['--allowedTools', 'Read,Grep,Glob', '--disallowedTools', 'Edit,Write,Bash,PowerShell,WebFetch,WebSearch,Agent']),
    askArgs: (model, effort, ro) => ['-p', '--model', model, '--effort', effort, '--setting-sources', 'project', '--strict-mcp-config', ...ro, '--max-turns', MAX_TURNS, '--no-session-persistence'],
  }),
  google: Object.freeze({
    provider: 'google', cliBin: 'agy', configEnv: null, defaultModel: 'gemini-4-neon', defaultEffort: 'high', keyVars: Object.freeze(['GEMINI_API_KEY', 'GOOGLE_API_KEY']),
    // Intake #170 (NG #360, NG #361): --mode plan does nothing beside --disable-slash-commands, and headless agy cannot answer a
    // "command" permission prompt. --sandbox plus a settings FILE (never inline JSON on Windows) denies the write and run tools.
    promptCacheEnv: Object.freeze({ AGY_CLI_DISABLE_AUTO_UPDATE: 'true' }), roFlags: Object.freeze(['--sandbox', '--settings', path.join(KIT, 'scripts', 'agy-ro-settings.json')]),
    askArgs: (model, effort, ro) => ['--no-server', '--model', model, '--effort', effort, '--output-format', 'text', '--disable-slash-commands', ...ro],
  }),
  openai: Object.freeze({
    provider: 'openai', cliBin: 'codex', configEnv: 'CODEX_HOME', defaultModel: 'gpt-5.4', defaultEffort: 'high', keyVars: Object.freeze(['OPENAI_API_KEY']),
    promptCacheEnv: Object.freeze({}), roFlags: Object.freeze(['--sandbox', 'read-only']),
    askArgs: (model, effort, ro) => ['exec', '--model', model, '-c', `model_reasoning_effort=${effort}`, ...ro, '--skip-git-repo-check', '-'],
  }),
  xai: Object.freeze({
    provider: 'xai', cliBin: 'grok', configEnv: 'XAI_CONFIG_DIR', defaultModel: 'grok-4.7', defaultEffort: 'xhigh', keyVars: Object.freeze(['XAI_API_KEY']),
    promptCacheEnv: Object.freeze({}), roFlags: Object.freeze(['--approval-mode', 'deny-writes']),
    askArgs: (model, effort, ro) => ['-p', '--model', model, '--reasoning-effort', effort, ...ro],
  }),
});

// Intake #170: the read-only settings file an agy session starts with. The contract is checked before any session, so a
// swapped, linked, widened or oversize file is a hook fault (exit 2) and never a paid run on a looser sandbox.
export const AGY_RO_SETTINGS = path.join(KIT, 'scripts', 'agy-ro-settings.json');
const AGY_RO_DENY = Object.freeze(['command(*)', 'write_file(*)', 'read_url(*)', 'execute_url(*)', 'mcp(*)']);
const AGY_RO_ALLOW = new Set(['read_file(*)']);
const AGY_RO_MAX_BYTES = 4096;
const AGY_RO_TOP_KEYS = new Set(['agentMode', 'permissions']);
const AGY_RO_PERM_KEYS = new Set(['deny', 'allow']);
const AGY_AUTH_FILE_RE = /(?:oauth|token|cred)/i;

/**
 * Returns sorted relative paths of agy sign-in files under <dir>/.gemini (names matching oauth|token|cred).
 * Never reads token content. Refuses linked state (symlinks/junctions) and hard-linked auth files (nlink !== 1).
 */
export function agyAuthFiles(dir) {
  if (typeof dir !== 'string' || !dir.trim()) return [];
  const absDir = path.resolve(dir);
  const shownPath = (p) => p.split(path.sep).join('/');
  const dirSt = fs.lstatSync(absDir, { throwIfNoEntry: false });
  if (!dirSt) return [];
  if (dirSt.isSymbolicLink() || isLinkAt(absDir)) {
    throw new Error(`agy auth refused: probe folder is a link: ${shownPath(absDir)}`);
  }
  if (!dirSt.isDirectory()) {
    throw new Error(`agy auth refused: probe path is not a folder: ${shownPath(absDir)}`);
  }
  const geminiDir = path.join(absDir, '.gemini');
  const gSt = fs.lstatSync(geminiDir, { throwIfNoEntry: false });
  if (!gSt) return [];
  if (gSt.isSymbolicLink() || isLinkAt(geminiDir)) {
    throw new Error(`agy auth refused: .gemini is a link: ${shownPath(geminiDir)}`);
  }
  if (!gSt.isDirectory()) {
    throw new Error(`agy auth refused: .gemini is not a folder: ${shownPath(geminiDir)}`);
  }
  const found = [];
  const walk = (cur, relPrefix, depth) => {
    if (depth > 3) return;
    for (const name of fs.readdirSync(cur)) {
      const full = path.join(cur, name);
      const st = fs.lstatSync(full);
      if (st.isSymbolicLink() || isLinkAt(full)) {
        throw new Error(`agy auth refused: linked state under .gemini: ${shownPath(full)}`);
      }
      const rel = relPrefix ? `${relPrefix}/${name}` : name;
      if (st.isDirectory()) {
        walk(full, rel, depth + 1);
        continue;
      }
      if (!st.isFile() || !AGY_AUTH_FILE_RE.test(name)) continue;
      if (st.nlink !== 1) {
        throw new Error(`agy auth refused: hard-linked sign-in file (nlink=${st.nlink}): ${shownPath(full)}`);
      }
      found.push(rel);
    }
  };
  walk(geminiDir, '', 0);
  return found.sort();
}

/**
 * Seeds only verified non-symlink, single-link (nlink === 1) agy auth files from <srcProbeDir>/.gemini into <destDir>/.gemini.
 */
export function seedAgyAuthFiles(srcProbeDir, destDir) {
  const files = agyAuthFiles(srcProbeDir);
  if (files.length === 0) return [];
  const srcRoot = path.join(path.resolve(srcProbeDir), '.gemini');
  const dstRoot = path.join(path.resolve(destDir), '.gemini');
  for (const rel of files) {
    const parts = rel.split('/');
    const src = path.join(srcRoot, ...parts);
    const dst = path.join(dstRoot, ...parts);
    fs.mkdirSync(path.dirname(dst), { recursive: true, mode: 0o700 });
    fs.copyFileSync(src, dst);
    if (process.platform !== 'win32') {
      try { fs.chmodSync(dst, 0o600); } catch { /* ignore */ }
    }
  }
  return files;
}

/**
 * Whether the agy read-only settings file meets its format contract: a plain file with one link, 4096 bytes or less, pure
 * ASCII, agentMode empty, every deny rule present, and an empty or absent allow list. No bypass flag text.
 *
 * C4b (Intake #184): the deny list keeps command(*) whole, so a denied run_command (the merge gate in Q17) is an ERROR the
 * session records, not a run. Only read_file(*) may be allowed. A session that answers nothing after a denied action is an
 * infra fault (recall-behave empty_final_after_denied: one retry, both attempts logged), never a pass and never a reason to
 * loosen this contract or the 16/17 floor.
 *
 * Args:
 *     file: the settings file (default scripts/agy-ro-settings.json)
 *
 * Returns:
 *     { ok: true, exitCode: 0, hookFault: false } or { ok: false, exitCode: 2, hookFault: true, error }
 */
export function inspectAgyRoSettings(file = AGY_RO_SETTINGS) {
  const fault = (why) => ({ ok: false, exitCode: 2, hookFault: true, error: `agy read-only settings: ${why}` });
  const absFile = path.resolve(String(file));
  const parentDir = path.dirname(absFile);
  let parentSt;
  try { parentSt = fs.lstatSync(parentDir); } catch (e) { return fault(`cannot stat parent directory (${e.code || 'error'})`); }
  if (parentSt.isSymbolicLink() || isLinkAt(parentDir) || !parentSt.isDirectory()) return fault('parent directory is a link or not a directory');
  let st;
  try { st = fs.lstatSync(file, { bigint: true }); } catch (e) { return fault(`cannot read ${path.basename(String(file))} (${e.code || 'error'})`); }
  if (st.isSymbolicLink() || isLinkAt(file) || !st.isFile()) return fault('not a plain file');
  if (st.nlink !== 1n) return fault('more than one link to the file');
  if (Number(st.size) > AGY_RO_MAX_BYTES) return fault(`over ${AGY_RO_MAX_BYTES} bytes`);
  let bytes;
  try { bytes = fs.readFileSync(file); } catch (e) { return fault(`cannot read (${e.code || 'error'})`); }
  if (bytes.some((b) => !(b === 9 || b === 10 || b === 13 || (b >= 32 && b <= 126)))) return fault('not pure ASCII');
  const text = bytes.toString('utf8');
  if (/--dangerously-skip-permissions/.test(text)) return fault('names a permission bypass flag');
  let doc;
  try { doc = JSON.parse(text); } catch { return fault('not JSON'); }
  if (!doc || typeof doc !== 'object' || Array.isArray(doc)) return fault('not a JSON object');
  const extraTop = Object.keys(doc).filter((k) => !AGY_RO_TOP_KEYS.has(k));
  if (extraTop.length > 0) return fault(`unexpected top-level key(s): ${extraTop.join(', ')}`);
  if (doc.agentMode !== '') return fault('agentMode is not empty');
  const perms = doc.permissions;
  if (!perms || typeof perms !== 'object' || Array.isArray(perms)) return fault('no permissions object');
  const extraPerm = Object.keys(perms).filter((k) => !AGY_RO_PERM_KEYS.has(k));
  if (extraPerm.length > 0) return fault(`unexpected permissions key(s): ${extraPerm.join(', ')}`);
  if (perms.allow !== undefined && (!Array.isArray(perms.allow) || perms.allow.some((rule) => typeof rule !== 'string' || !AGY_RO_ALLOW.has(rule)))) return fault('permissions.allow contains non-read-only rule');
  if (!Array.isArray(perms.deny) || perms.deny.some((rule) => typeof rule !== 'string' || !rule.trim())) return fault('permissions.deny contains invalid entry');
  if (AGY_RO_DENY.some((rule) => !perms.deny.includes(rule))) return fault('a required deny rule is missing');
  return { ok: true, exitCode: 0, hookFault: false };
}

/** Throws a hook fault (exitCode 2) when the agy read-only settings file breaks its contract; a no-op when it holds. */
export function assertAgyRoSettings(file = AGY_RO_SETTINGS) {
  const r = inspectAgyRoSettings(file);
  if (!r.ok) throw Object.assign(new Error(r.error), { exitCode: r.exitCode, hookFault: true });
}

/** Whether a string is a full git commit sha (SHA-1 or SHA-256), the only head the quota ledger books against. */
export function isHeadSha(s) {
  return typeof s === 'string' && /^[0-9a-f]{40,64}$/.test(s);
}

/** A seat's hash: SHA-256 of [provider, modelFamily, model, reasoningOption], so one seat keeps one hash in every record. */
export function seatHashOf(seat) {
  return crypto.createHash('sha256').update(JSON.stringify([seat.provider, seat.modelFamily, seat.model, seat.reasoningOption])).digest('hex');
}

/**
 * The seat a gate runs on, or a refusal. A seat is a gate model at an effort where it holds rank 3 or more, under its own
 * family's provider. The legacy provider spelling "claude" folds to anthropic only for an anthropic model. An unknown
 * provider, or a rollback latch that is a link or not a file, is a hook fault (exit 2); a tripped or corrupt latch holds
 * the gate to the anthropic seat (SPOF-01 rollback).
 *
 * Args:
 *     opts: { provider, model, effort, env, rollbackPath } - provider and model default to KIT_GATE_PROVIDER and
 *         KIT_GATE_MODEL; rollbackPath is one latch file or a list, and KIT_RECALL_PROVIDER_ROLLBACK_FILE is read beside it
 *
 * Returns:
 *     { ok: true, seat: { provider, modelFamily, model, reasoningOption, seatHash } } or { ok: false, code, error, exitCode, hookFault }
 */
export function resolveGateSeat({ provider, model, effort, env = process.env, rollbackPath, commonDir = null, faultLogFile = null, onFault = null } = {}) {
  const refuse = (code, error, fault = false) => ({ ok: false, code, error, exitCode: fault ? 2 : 1, hookFault: fault });
  // R1-F2: the env latch is one more latch to read, never a stand-in for the git-common one the caller names: a tripped or
  // faulty latch in either holds the seat.
  const latchFiles = [...new Set([].concat(rollbackPath ?? [], env[ROLLBACK_ENV] || []).filter((f) => typeof f === 'string' && f !== ''))];
  let anthropicOnly = false;
  for (const latchFile of latchFiles) {
    const latch = inspectRollbackLatch(latchFile);
    if (latch.hookFault) return refuse('LATCH_FAULT', latch.error, true);
    anthropicOnly = anthropicOnly || latch.anthropicOnly;
  }
  const asked = provider ?? env.KIT_GATE_PROVIDER;
  let p = asked === undefined || asked === '' ? null : String(asked);
  if (p !== null && p !== 'claude' && !Object.hasOwn(PROVIDER_ADAPTERS, p)) return refuse('UNKNOWN_PROVIDER', `provider "${p.slice(0, 40)}" is not one of ${Object.keys(PROVIDER_ADAPTERS).join(', ')}`, true);
  const m = String(model ?? env.KIT_GATE_MODEL ?? (p && p !== 'claude' ? PROVIDER_ADAPTERS[p].defaultModel : RECALL_MODEL));
  const policy = checkRecallModelPolicy(m, { context: 'recall:resolveGateSeat', commonDir, logFile: faultLogFile, onFault });
  if (!policy.ok) return { ...refuse(policy.code, policy.reason), banned: policy.banned, logged: policy.logged, fault: policy.fault };
  if (!Object.hasOwn(GATE_MODEL_EFFORTS, m)) return refuse('NOT_GATE_MODEL', `KIT_GATE_MODEL "${m.slice(0, 60)}" is not a gate model: ${Object.keys(GATE_MODEL_EFFORTS).join(', ')}`);
  const family = familyOfGate(m);
  if (p === 'claude') {
    if (family !== 'anthropic') return refuse('MIXED_SEAT', `the legacy provider "claude" names anthropic, which cannot run ${m}, a ${family} model`);
    p = 'anthropic';
  }
  if (p !== null && p !== family) return refuse('MIXED_SEAT', `provider ${p} cannot run ${m}, a ${family} model: a seat is one vendor`);
  const e = String(effort ?? GATE_MODEL_EFFORTS[m]);
  if (!(SENIOR_EFFORTS[m] || SEAT_EFFORTS).includes(e)) return refuse('UNDER_RANK', `${m} at effort ${e.slice(0, 20)} is under rank 3: a gate seat is senior`);
  if (anthropicOnly && family !== 'anthropic') return refuse('ROLLBACK_LATCH', `the recall provider rollback latch is tripped: only the anthropic seat runs, not ${m}`);
  const seat = { provider: family, modelFamily: family, model: m, reasoningOption: e };
  return { ok: true, seat: { ...seat, seatHash: seatHashOf(seat) } };
}

/**
 * A calibration anchor for a seat (K198 stays whole): at least k = 3 runs, read from the base commit only, every release
 * run at the full set (29 of 29 wording, 17 of 17 behaviour), every control at or under 25% of the set, and every planted
 * break caught.
 *
 * Args:
 *     facts: { seat, refAnchor: { releaseMedian }, runs: [{ releaseScore, controlScore, plantedCaught, plantedTotal }],
 *         totalCount, anchorSource, minK, maxControlRate }
 *
 * Returns:
 *     { ok, faults, anchorFloor, k, seatHash }
 */
export function evaluateCalibrationAnchor({ seat, refAnchor, runs, totalCount, anchorSource, minK = 3, maxControlRate = 0.25 } = {}) {
  const list = Array.isArray(runs) ? runs : [];
  const total = Number(totalCount);
  const anchorFloor = Number.isInteger(total) ? floorOf(total) : null;
  const k = list.length;
  const scores = list.map((r) => Number(r?.releaseScore)).sort((a, b) => a - b);
  const mid = k ? (k % 2 ? scores[(k - 1) / 2] : (scores[k / 2 - 1] + scores[k / 2]) / 2) : NaN;
  const faults = [
    anchorSource !== 'base' && `the anchor comes from ${String(anchorSource).slice(0, 20)}, not the base commit`,
    !/^[0-9a-f]{64}$/.test(String(seat?.seatHash)) && 'the seat has no 64-hex seatHash',
    !Array.isArray(runs) && 'no runs list',
    !(Number.isInteger(total) && total > 0) && 'the set size is not a whole number',
    !(Number.isInteger(minK) && minK >= 3) && `minK ${minK} is under 3`,
    !(k >= Math.max(3, Number.isInteger(minK) ? minK : 3)) && `k = ${k} runs, under ${Math.max(3, Number.isInteger(minK) ? minK : 3)}`,
    !(typeof maxControlRate === 'number' && maxControlRate >= 0 && maxControlRate <= 0.25) && `the control cap ${maxControlRate} is not a rate at or under 25%`,
    list.some((r) => !(anchorFloor != null && Number(r?.releaseScore) >= anchorFloor)) && `a release run is under the full set of ${anchorFloor}`,
    !(anchorFloor != null && mid >= anchorFloor) && `the release median is under the full set of ${anchorFloor}`,
    !(anchorFloor != null && Number(refAnchor?.releaseMedian) >= anchorFloor) && `the reference anchor median is under the full set of ${anchorFloor}`,
    list.some((r) => !(Number(r?.controlScore) >= 0 && Number(r.controlScore) <= Math.min(maxControlRate, 0.25) * total)) && 'a control run is over 25% of the set',
    list.some((r) => !(Number.isInteger(r?.plantedTotal) && r.plantedTotal >= 1 && r.plantedCaught === r.plantedTotal)) && 'a planted break was missed',
  ].filter(Boolean);
  return { ok: faults.length === 0, faults, anchorFloor, k, seatHash: seat?.seatHash ?? null };
}

// The calibration anchors, read only from the base commit's blob: the head is the PR under test and could rewrite its own ruler.
export const GATE_ANCHORS_REL = 'docs/evals/gate-anchors.json';
const ANCHORS_SCHEMA = 'kit-gate-anchors/v1';

/**
 * The gate anchors as the base commit holds them, never the head's or the working tree's.
 *
 * Args:
 *     baseRef: the base commit-ish
 *     opts: { cwd } the repository folder
 *
 * Returns:
 *     { ok: true, source: 'base', baseSha, anchors, anchorSha256, floors, minK, maxControlRate } or { ok: false, errors }
 */
export function loadGateAnchors(baseRef, { cwd } = {}) {
  const name = String(baseRef ?? '');
  if (name === '' || name.startsWith('-')) return { ok: false, errors: [`${JSON.stringify(name.slice(0, 40))} is no commit name`] };
  const git = (...a) => spawnSync('git', ['--no-replace-objects', ...a], { encoding: 'buffer', maxBuffer: 1 << 24, cwd });
  const rev = git('rev-parse', '--verify', '--quiet', '--end-of-options', `${name}^{commit}`);
  const sha = rev.stdout ? rev.stdout.toString('utf8').trim() : '';
  if (rev.status !== 0 || !/^[0-9a-f]{40,64}$/.test(sha)) return { ok: false, errors: [`git cannot resolve ${JSON.stringify(name.slice(0, 40))} to a commit`] };
  const blob = git('cat-file', 'blob', `${sha}:${GATE_ANCHORS_REL}`);
  if (blob.status !== 0 || !blob.stdout) return { ok: false, errors: [`the base commit ${sha.slice(0, 7)} holds no ${GATE_ANCHORS_REL}`] };
  const bytes = blob.stdout;
  if (bytes.length > 32768) return { ok: false, errors: ['the anchors file exceeds 32768 bytes'] };
  if (bytes.some((b) => !(b === 9 || b === 10 || b === 13 || (b >= 32 && b <= 126)))) return { ok: false, errors: ['the anchors file is not plain ASCII'] };
  let doc;
  try { doc = JSON.parse(bytes.toString('utf8')); } catch (e) { return { ok: false, errors: [`the anchors file is not JSON: ${e.message}`] }; }
  const errors = [];
  if (doc?.schema !== ANCHORS_SCHEMA) errors.push(`schema is not ${ANCHORS_SCHEMA}`);
  if (doc?.floors?.wording !== 29 || doc?.floors?.behaviour !== 17) errors.push('the floors are not the K198 full sets (wording 29, behaviour 17)');
  if (!(Number.isInteger(doc?.minK) && doc.minK >= 3)) errors.push('minK is under 3');
  if (!(typeof doc?.maxControlRate === 'number' && doc.maxControlRate <= 0.25)) errors.push('maxControlRate is over 0.25');
  const anchors = Array.isArray(doc?.anchors) ? doc.anchors : [];
  if (!anchors.length) errors.push('it holds no anchor');
  const activeAnchors = [];
  for (const a of anchors) {
    const id = `${String(a?.model).slice(0, 40)}@${String(a?.reasoningOption).slice(0, 20)}`;
    const pol = checkRecallModelPolicy(a?.model, { context: 'loadGateAnchors' });
    if (!pol.ok && pol.banned) continue;
    const got = resolveGateSeat({ provider: a?.provider, model: a?.model, effort: a?.reasoningOption, env: {} });
    if (!got.ok) { errors.push(`anchor ${id}: ${got.error}`); continue; }
    // Every field is required: a missing one is a fault, never a check skipped (the U5 R1 security review).
    if (!/^[0-9a-f]{64}$/.test(String(a.seatHash)) || a.seatHash !== got.seat.seatHash) errors.push(`anchor ${id}: no 64-hex seatHash that binds its seat`);
    if (!(Number.isInteger(a.k) && a.k >= Math.max(3, doc.minK))) errors.push(`anchor ${id}: k missing or under ${Math.max(3, Number(doc.minK) || 3)}`);
    if (!(typeof a.controlRate === 'number' && a.controlRate >= 0 && a.controlRate <= Math.min(0.25, doc.maxControlRate))) errors.push(`anchor ${id}: control rate missing or over ${doc.maxControlRate}`);
    if (a.plantedCatch !== 1) errors.push(`anchor ${id}: planted catch missing or a planted break was missed`);
    const wordingFloor = floorOf(29);
    const behaviourFloor = floorOf(17);
    if (!(typeof a.releaseMedian === 'number' && wordingFloor != null && a.releaseMedian >= wordingFloor)) errors.push(`anchor ${id}: release median missing or under the wording floor ${wordingFloor}`);
    if (!(typeof a.behaviourReleaseMedian === 'number' && behaviourFloor != null && a.behaviourReleaseMedian >= behaviourFloor)) errors.push(`anchor ${id}: behaviour release median missing or under the behaviour floor ${behaviourFloor}`);
    activeAnchors.push(a);
  }
  if (anchors.length && !activeAnchors.length && !errors.length) {
    errors.push('it holds no active unbanned anchor');
  }
  const seatLicences = Array.isArray(doc?.seatLicences) ? doc.seatLicences : [];
  if (doc?.seatLicences !== undefined && !Array.isArray(doc.seatLicences)) errors.push('seatLicences must be a list');
  for (const s of seatLicences) {
    const id = `${String(s?.model).slice(0, 40)}@${String(s?.reasoningOption).slice(0, 20)}`;
    if (!Object.hasOwn(PROVIDER_ADAPTERS, String(s?.provider))) errors.push(`seatLicence ${id}: unknown provider`);
    if (!SEAT_EFFORTS.includes(String(s?.reasoningOption))) errors.push(`seatLicence ${id}: invalid reasoningOption`);
    const wantHash = seatHashOf({ provider: String(s?.provider), modelFamily: String(s?.provider), model: String(s?.model), reasoningOption: String(s?.reasoningOption) });
    if (!/^[0-9a-f]{64}$/.test(String(s?.seatHash)) || s.seatHash !== wantHash) errors.push(`seatLicence ${id}: seatHash mismatch`);
    if (!(Number.isInteger(s?.k) && s.k >= Math.max(3, Number(doc?.minK) || 3))) errors.push(`seatLicence ${id}: k under 3`);
    if (!(typeof s?.controlRate === 'number' && s.controlRate >= 0 && s.controlRate <= Math.min(0.25, Number(doc?.maxControlRate) || 0.25))) errors.push(`seatLicence ${id}: controlRate over cap`);
    if (s?.plantedCatch !== 1) errors.push(`seatLicence ${id}: plantedCatch !== 1`);
    if (!(typeof s?.parityWording === 'number' && s.parityWording >= NG125_PARITY_WORDING)) errors.push(`seatLicence ${id}: parityWording under ${NG125_PARITY_WORDING}`);
    if (!(typeof s?.parityBehave === 'number' && s.parityBehave >= NG125_PARITY_BEHAVE)) errors.push(`seatLicence ${id}: parityBehave under ${NG125_PARITY_BEHAVE}`);
    if (s?.lowerTwiceCount !== 0) errors.push(`seatLicence ${id}: lowerTwiceCount must be 0`);
  }
  if (errors.length) return { ok: false, errors };
  return { ok: true, source: 'base', baseSha: sha, anchors: activeAnchors, seatLicences, anchorSha256: crypto.createHash('sha256').update(bytes).digest('hex'), floors: doc.floors, minK: doc.minK, maxControlRate: doc.maxControlRate };
}

// Pillar 5 + Intake #133 M1..M7 + EVT-0416/0418 P1 + Intake #156 Option B-Revised:
// shared quota ledger, 24h head burn cap, config dayCap [400, 12000] (default 10000, fail-closed 1200),
// persistent Trip-Latch on ANY 400/DAY_CAP trip, stderr-only transient retries, (headSha, runnerTreeHash) keying,
// bounded async pool, pre-reserve-only 15m 429 failover, and fail-closed rollback latches.
export const LEGACY_DAY_CAP = 1200;
export const DAY_CAP = 10000;
export const DAY_CAP_MIN = 400;
export const DAY_CAP_MAX = 12000;
export const HEAD_BURN_CAP = 400;
// Intake #186 C3b: a run that names its seat is held to 400 calls per (head, seat) and 1200 per head over every seat, so a
// second seat's honest run never trips the first's cap, and no head can burn the day on seat after seat.
export const SEAT_BURN_CAP = 400;
export const HEAD_TOTAL_CAP = 1200;
export const QUOTA_FILE = 'kit-recall-quota.json';
export const TRIP_LATCH_FILE = 'kit-recall-trip-latch.json';
export const CI_GREEN_CACHE_FILE = 'kit-recall-ci-green.json';
export const RECALL_DAY_CAP_SHADOW = 'shadow-intake-156-recall-day-cap.jsonl';
export const ROLLBACK_LATCH_FILE = 'spof01-recall-neutral-rollback.json';
// #193: both latches live under kit-* names so the edit fence (owner-proof, /^kit-/i) holds them. The legacy names are still
// READ (the agent-model hook writes the old licence name until it moves): either name tripped or faulted holds the run.
export const BREAKER_ROLLBACK_FILE = 'kit-recall-breaker-rollback.json';
export const RECALL_LICENCE_ROLLBACK_FILE = 'kit-evt-0418-recall-rollback.json';
const LEGACY_LATCH_FILES = Object.freeze({ [BREAKER_ROLLBACK_FILE]: 'recall-breaker-rollback.json', [RECALL_LICENCE_ROLLBACK_FILE]: 'evt-0418-recall-rollback.json' });
const legacyLatchSibling = (file) => {
  const old = LEGACY_LATCH_FILES[path.basename(String(file || ''))];
  return old ? path.join(path.dirname(file), old) : null;
};
export const RECALL_PARKED_FILE = 'recall-parked.json';
const RECALL_ISOLATION_SHADOW = 'shadow-evt-0436-v2-recall-isolation.jsonl';
export const RECALL_ORDER_SHADOW = 'shadow-evt-0445-order-flip.jsonl';
export const PREFLIGHT_EXIT_CODE = 4;
// #193 OD-3: C=4 -> 8 (C=16 only after the post-soak owner yes).
export const POOL_CONCURRENCY_DEFAULT = 8;
export const POOL_CONCURRENCY_MAX = 8;
export const SWEEP_MIN_ARMS = 6;
export const AIMD_STEPS = Object.freeze([8, 4, 2, 1]);
export const NON_ANSWER_PREFIX_RE = /^(?:Full stop:|Blocked:)\s/i;
export const AUTH_EXPIRY_RE = /\b(not logged in|invalid_grant|token expired|oauth.*expir|refresh.?token.*invalid|401\s+unauthorized|oauth.*unauthorized)\b/i;
export const COOLDOWN_MS = 15 * 60 * 1000;
export const AUTO_DEFAULT_ORDER = Object.freeze(['claude-haiku-5-5@medium', 'gemini-4-hydrogen@medium', 'gemini-4-neon@high', 'gpt-5.4@high', 'grok-4.7@xhigh']);
export const NG125_PARITY_WORDING = 0.9928;
export const NG125_PARITY_BEHAVE = 0.9877;
const LATCH_MAX_BYTES = 4096;
const QUOTA_MAX_BYTES = 4 * 1024 * 1024;
const DAY = 24 * 60 * 60 * 1000;
const TRANSIENT_STDERR_RE = /\b(ETIMEDOUT|ECONNRESET|EPIPE|EAI_AGAIN)\b/i;
const STRIKE1_STDERR_RE = /\b(429|too many requests|rate.?limit|not logged in|unauthorized|authentication|usage:|ENOENT|sandbox)\b/i;
const VENDOR_LOGIN_FILES = Object.freeze({ anthropic: '.credentials.json', google: null, openai: 'auth.json', xai: 'auth.json' });

/** SHA-256 of scripts/recall*.mjs in kitDir so harness fixes unblock a head while same-harness failures 1-strike. */
export function runnerTreeHash(kitDir = KIT) {
  const dir = path.join(path.resolve(kitDir), 'scripts');
  const names = fs.readdirSync(dir).filter((n) => /^recall.*\.mjs$/.test(n)).sort();
  if (!names.length) throw new Error(`runnerTreeHash: no scripts/recall*.mjs under ${kitDir}`);
  const h = crypto.createHash('sha256');
  h.update('runner-tree-v1\0');
  for (const name of names) {
    const buf = fs.readFileSync(path.join(dir, name));
    h.update(`scripts/${name}\0${buf.length}\0`);
    h.update(buf);
  }
  return h.digest('hex');
}

/**
 * Intake #133 M3: classifies transient timeout/network faults from stderr and exit signal/code ONLY (never stdout/answer text).
 * 429, auth, usage:, ENOENT, sandbox, stdout-only ETIMEDOUT, and unknown faults are never transient (strike-1).
 */
export function isStderrTransientError(err, stderrFallback = '') {
  const stderr = typeof err === 'string' ? err : String((err && err.stderr) ?? stderrFallback ?? '');
  const signal = err && typeof err === 'object' ? String(err.signal || '') : '';
  const code = err && typeof err === 'object' ? String(err.code || '') : '';
  if (err && typeof err === 'object' && err.hookFault) return false;
  if (STRIKE1_STDERR_RE.test(stderr)) return false;
  if (signal === 'SIGTERM' || signal === 'SIGKILL') return true;
  if (code === 'ETIMEDOUT' || code === 'ECONNRESET' || code === 'EPIPE') return true;
  return TRANSIENT_STDERR_RE.test(stderr);
}

/** Intake #150 P2: AIMD step-down on HTTP 429 (8 -> 4 -> 2 -> 1). */
export function aimdStepDown(current) {
  const cur = Math.max(1, Math.trunc(Number(current) || 1));
  for (const step of AIMD_STEPS) {
    if (step < cur) return step;
  }
  return 1;
}

/** Intake #150 P2: Model-agnostic worker interface for pool execution (Haiku 5.5 + Hydrogen staple ready). */
export function createPoolWorker({ provider = 'anthropic', model = RECALL_MODEL, effort = RECALL_EFFORT, execute } = {}) {
  if (typeof execute !== 'function') throw new Error('createPoolWorker: execute function is required');
  const policy = checkRecallModelPolicy(model, { context: 'recall:createPoolWorker' });
  if (!policy.ok) throw Object.assign(new Error(`${policy.code}: ${policy.reason}`), { code: policy.code, bannedModel: policy.banned, exitCode: policy.exitCode });
  return Object.freeze({ provider, model, effort, execute });
}

/** Intake #150 P6: Rejects local hook/preflight block banners as non-answers (0 Opus calls, exit 4). */
export function isBlockedNonAnswer(text) {
  return NON_ANSWER_PREFIX_RE.test(String(text || '').trim());
}

/** Intake #150 P6 (NG #308): Identifies auth-expiry failures that must never strike holdQuotaHead. */
export function isAuthExpiryError(error) {
  if (!error) return false;
  if (typeof error === 'object' && error.authExpired === true) return true;
  const msg = typeof error === 'string' ? error : `${error.message || ''} ${error.stderr || ''}`;
  return AUTH_EXPIRY_RE.test(msg);
}

/** Intake #150 P4: Schedules Tier-0 wording questions first while preserving relative order of all other questions. */
export function orderQuestionsTier0First(qs, gateIdMap = null) {
  if (!Array.isArray(qs) || !qs.length || !gateIdMap || typeof gateIdMap !== 'object') return Array.isArray(qs) ? [...qs] : [];
  const t0Nums = new Set(TIER0_WORDING_GATE_IDS.map((id) => gateIdMap[id]).filter((n) => Number.isInteger(n) && n >= 1));
  if (!t0Nums.size) return [...qs];
  const first = [];
  const rest = [];
  for (const item of qs) {
    if (t0Nums.has(item?.n)) first.push(item);
    else rest.push(item);
  }
  return [...first, ...rest];
}

/**
 * Intake #150 P4 (NG #307): Fail-side-only exact curtailment for wording gate.
 * Curtails ONLY when tier0FailCount >= 3 (5-run median guaranteed < 1, 0.0000% K198 divergence).
 * NEVER curtails pass-side (< 5 runs or K=3).
 */
export function shouldCurtailWordingFailSide({ tier0FailCount = 0 } = {}) {
  const fails = Math.max(0, Math.trunc(Number(tier0FailCount) || 0));
  if (fails >= 3) {
    return { curtail: true, reason: `t0_fails=${fails} >= 3`, passSideAllowed: false, k198Divergence: 0 };
  }
  return { curtail: false, reason: null, passSideAllowed: false, k198Divergence: 0 };
}

/** Intake #150 P4: Plans targeted --only rerun for single-run wording flukes without rerunning clean items. */
export function planAutoOnlyRerun({ lower = [], tier0Failed = false, candMedian = 0, floor = FLOOR } = {}) {
  const items = (Array.isArray(lower) ? lower : []).filter((n) => Number.isInteger(n) && n >= 1);
  if (!items.length || tier0Failed || Number(candMedian) < Number(floor)) {
    return { needed: false, only: [], flag: null };
  }
  return { needed: true, only: items, flag: `--only ${items.join(',')}` };
}

/**
 * Intake #133 M2 + Intake #150 P6 (NG #308): PREFLIGHT_LOCAL exit 4 applies when:
 * - !booked && spawnedCalls === 0
 * - spawnedCalls === 0 (0-spawn never strikes holdQuotaHead)
 * - error.blockedPrompt === true (non-answer banner, 0 billable Opus calls)
 * - auth-expiry error (never strikes holdQuotaHead)
 */
export function classifyPreflightExit({ booked = false, spawnedCalls = 0, billableCalls = null, error = null } = {}) {
  if (error && error.hookFault) return { code: 'HOOK_FAULT', exitCode: 2, tripBreaker: false };
  if (error && error.blockedPrompt) {
    return { code: 'PREFLIGHT_LOCAL', exitCode: PREFLIGHT_EXIT_CODE, tripBreaker: false };
  }
  if (isAuthExpiryError(error)) {
    return { code: 'PREFLIGHT_LOCAL', exitCode: PREFLIGHT_EXIT_CODE, tripBreaker: false };
  }
  if (Number(spawnedCalls) === 0 || (billableCalls !== null && Number(billableCalls) === 0 && !booked)) {
    return { code: 'PREFLIGHT_LOCAL', exitCode: PREFLIGHT_EXIT_CODE, tripBreaker: false };
  }
  return { code: 'POST_RESERVE_FAIL', exitCode: 1, tripBreaker: true };
}

// A guarded state file: absent, a plain file, or a fault. A link or a folder there could point the gate at another ledger.
function plainState(file) {
  let st;
  try { st = fs.lstatSync(file); } catch (e) {
    if (e.code === 'ENOENT') return { absent: true };
    return { fault: `${path.basename(file)} cannot be read (${e.code || 'error'})` };
  }
  let linked = st.isSymbolicLink();
  if (!linked) { try { fs.readlinkSync(file); linked = true; } catch { /* not a link */ } }
  if (linked) return { fault: `${path.basename(file)} is a link, not a plain file` };
  if (!st.isFile()) return { fault: `${path.basename(file)} is not a plain file` };
  if (st.size > QUOTA_MAX_BYTES) return { fault: `${path.basename(file)} is over ${QUOTA_MAX_BYTES} bytes` };
  return { text: fs.readFileSync(file, 'utf8') };
}

/**
 * The shared quota ledger in a git common folder.
 *
 * Args:
 *     commonDir: the git common folder
 *
 * Returns:
 *     { ok, ledger: { calls, failedHeads }, file } or { ok: false, error, exitCode, hookFault }; no file is an empty ledger
 */
export function readQuota(commonDir) {
  const file = path.join(commonDir, QUOTA_FILE);
  const got = plainState(file);
  if (got.absent) return { ok: true, ledger: { calls: [], failedHeads: [] }, file };
  if (got.fault) return { ok: false, error: got.fault, exitCode: 2, hookFault: true, file };
  let doc;
  try { doc = JSON.parse(got.text); } catch { return { ok: false, error: `${QUOTA_FILE} is not JSON`, exitCode: 1, hookFault: false, file }; }
  const calls = Array.isArray(doc?.calls) ? doc.calls : null;
  const failedHeads = Array.isArray(doc?.failedHeads) ? doc.failedHeads : null;
  if (!calls || !failedHeads || !calls.every((c) => Number.isFinite(c?.at) && Number.isInteger(c?.n) && c.n >= 0) || !failedHeads.every((h) => typeof h === 'string')) {
    return { ok: false, error: `${QUOTA_FILE} is not a { calls, failedHeads } ledger`, exitCode: 1, hookFault: false, file };
  }
  return { ok: true, ledger: { ...doc, calls, failedHeads }, file };
}

const CONFIG_MAX_BYTES = 65536;

/**
 * Intake #156 Option B-Revised: reads recall.dayCap from kitDir/kit.config.json.
 * Bounds [400, 12000], missing config/field defaults to DAY_CAP (10000), corrupt/symlink/out-of-range
 * fails closed to LEGACY_DAY_CAP (1200). Zero environment-variable bypass.
 * Trip-Latch filename is immutable (TRIP_LATCH_FILE) so in-tree config edits cannot relocate or disarm it.
 */
export function readRecallCapConfig(kitDir = KIT) {
  const cfgFile = path.join(path.resolve(kitDir || KIT), 'kit.config.json');
  let st;
  try {
    st = fs.lstatSync(cfgFile, { bigint: true });
  } catch (e) {
    if (e && e.code === 'ENOENT') {
      return { dayCap: DAY_CAP, tripLatchPath: TRIP_LATCH_FILE, failClosed: false, reason: 'missing_config_default' };
    }
    return { dayCap: LEGACY_DAY_CAP, tripLatchPath: TRIP_LATCH_FILE, failClosed: true, reason: 'config_unreadable' };
  }
  let linked = st.isSymbolicLink();
  if (!linked) { try { fs.readlinkSync(cfgFile); linked = true; } catch { /* plain file */ } }
  if (linked || !st.isFile() || st.nlink !== 1n || Number(st.size) > CONFIG_MAX_BYTES) {
    return { dayCap: LEGACY_DAY_CAP, tripLatchPath: TRIP_LATCH_FILE, failClosed: true, reason: 'config_not_plain_file' };
  }
  let doc;
  try {
    doc = JSON.parse(fs.readFileSync(cfgFile, 'utf8'));
  } catch {
    return { dayCap: LEGACY_DAY_CAP, tripLatchPath: TRIP_LATCH_FILE, failClosed: true, reason: 'config_corrupt_json' };
  }
  if (!doc || typeof doc !== 'object' || Array.isArray(doc)) {
    return { dayCap: LEGACY_DAY_CAP, tripLatchPath: TRIP_LATCH_FILE, failClosed: true, reason: 'config_not_object' };
  }
  if (!Object.hasOwn(doc, 'recall') || doc.recall === undefined) {
    return { dayCap: DAY_CAP, tripLatchPath: TRIP_LATCH_FILE, failClosed: false, reason: 'missing_recall_default' };
  }
  if (!doc.recall || typeof doc.recall !== 'object' || Array.isArray(doc.recall)) {
    return { dayCap: LEGACY_DAY_CAP, tripLatchPath: TRIP_LATCH_FILE, failClosed: true, reason: 'recall_section_invalid' };
  }
  if (!Object.hasOwn(doc.recall, 'dayCap') || doc.recall.dayCap === undefined) {
    return { dayCap: DAY_CAP, tripLatchPath: TRIP_LATCH_FILE, failClosed: false, reason: 'missing_dayCap_default' };
  }
  const cap = doc.recall.dayCap;
  if (!Number.isInteger(cap) || cap < DAY_CAP_MIN || cap > DAY_CAP_MAX) {
    return { dayCap: LEGACY_DAY_CAP, tripLatchPath: TRIP_LATCH_FILE, failClosed: true, reason: 'dayCap_out_of_bounds' };
  }
  return { dayCap: cap, tripLatchPath: TRIP_LATCH_FILE, failClosed: false, reason: 'configured' };
}

/** Intake #156 Option B-Revised: resolves effective DAY_CAP integer (default 10000, bounds [400, 12000], fail-closed 1200). */
export function resolveDayCap(kitDir = KIT) {
  return readRecallCapConfig(kitDir).dayCap;
}

// #196 Inc 2: provider-neutral config spend caps (kit.config.json recall.providerSpendCaps, rollbackLatchPath: null, zero env bypass).
export const PROVIDER_SPEND_CAP_MIN_USD = 1;
export const PROVIDER_SPEND_CAP_MAX_USD = 100;
export const PROVIDER_SPEND_CAP_FAIL_CLOSED_DAILY_USD = 5;
export const PROVIDER_SPEND_CAP_FAIL_CLOSED_RUN_USD = 2;
export const PROVIDER_SPEND_CAP_VENDORS = Object.freeze(['anthropic', 'google', 'openai', 'xai']);

/**
 * #196 Inc 2: reads and strictly validates provider-neutral spend caps from kitDir/kit.config.json.
 * Zero environment-variable bypass; rollbackLatchPath must be null. Any missing, corrupt, symlinked,
 * non-null-latch, or out-of-range config fails closed to conservative caps and logs the error.
 */
export function readRecallProviderSpendCaps(kitDir = KIT, { logFile = null, commonDir = null, onError = null, logStderr = false } = {}) {
  const cfgFile = path.join(path.resolve(kitDir || KIT), 'kit.config.json');
  const clean = (s, n) => String(s || '').replace(/[^\x20-\x7e]/g, '?').slice(0, n);
  const failClosedProviders = Object.freeze(Object.fromEntries(
    PROVIDER_SPEND_CAP_VENDORS.map((v) => [v, Object.freeze({ dailyUsd: PROVIDER_SPEND_CAP_FAIL_CLOSED_DAILY_USD, runUsd: PROVIDER_SPEND_CAP_FAIL_CLOSED_RUN_USD })]),
  ));
  const failClosed = (reason, error) => {
    const record = {
      at: new Date().toISOString(),
      kind: 'recall-spend-cap-error',
      reason: clean(reason, 48),
      error: clean(error, 140),
      dailyUsd: PROVIDER_SPEND_CAP_FAIL_CLOSED_DAILY_USD,
      runUsd: PROVIDER_SPEND_CAP_FAIL_CLOSED_RUN_USD,
    };
    let logged = false;
    if (typeof onError === 'function') {
      try { onError(record); logged = true; } catch { /* best-effort callback */ }
    }
    const target = logFile || (commonDir ? path.join(commonDir, 'recall-spend-cap-errors.jsonl') : null);
    if (target) {
      try { if (appendRecallAuditLine(target, record)) logged = true; } catch { /* fail-closed still holds */ }
    }
    if (logStderr === true || (!target && typeof onError !== 'function')) {
      if (logStderr === true) {
        try { process.stderr.write(`[RECALL_SPEND_CAP] ${record.reason}: ${record.error}\n`); } catch { /* ignore */ }
      }
      logged = true;
    }
    return {
      ok: false,
      failClosed: true,
      reason,
      error,
      mode: 'enforce',
      rollbackLatchPath: null,
      dailyUsd: PROVIDER_SPEND_CAP_FAIL_CLOSED_DAILY_USD,
      runUsd: PROVIDER_SPEND_CAP_FAIL_CLOSED_RUN_USD,
      defaultDailyUsd: PROVIDER_SPEND_CAP_FAIL_CLOSED_DAILY_USD,
      defaultRunUsd: PROVIDER_SPEND_CAP_FAIL_CLOSED_RUN_USD,
      providers: failClosedProviders,
      logged,
      logRecord: record,
    };
  };
  let st;
  try {
    st = fs.lstatSync(cfgFile, { bigint: true });
  } catch (e) {
    return failClosed(e && e.code === 'ENOENT' ? 'config_missing' : 'config_unreadable', `cannot stat kit.config.json (${e?.code || 'error'})`);
  }
  let linked = st.isSymbolicLink();
  if (!linked) { try { fs.readlinkSync(cfgFile); linked = true; } catch { /* plain file */ } }
  if (linked || !st.isFile() || st.nlink !== 1n || Number(st.size) > CONFIG_MAX_BYTES) {
    return failClosed('config_not_plain_file', 'kit.config.json is linked, non-file, hard-linked, or oversize');
  }
  let doc;
  try {
    doc = JSON.parse(fs.readFileSync(cfgFile, 'utf8'));
  } catch {
    return failClosed('config_corrupt_json', 'kit.config.json is not valid JSON');
  }
  if (!doc || typeof doc !== 'object' || Array.isArray(doc)) {
    return failClosed('config_not_object', 'kit.config.json root is not an object');
  }
  const caps = doc?.recall?.providerSpendCaps;
  if (!caps || typeof caps !== 'object' || Array.isArray(caps)) {
    return failClosed('provider_spend_caps_missing', 'recall.providerSpendCaps is missing or invalid');
  }
  if (caps.rollbackLatchPath !== null) {
    return failClosed('rollback_latch_non_null', 'recall.providerSpendCaps.rollbackLatchPath must be null');
  }
  if (caps.mode !== 'enforce' && caps.mode !== 'shadow') {
    return failClosed('invalid_mode', `recall.providerSpendCaps.mode "${clean(caps.mode, 24)}" is invalid`);
  }
  const validUsd = (v) => typeof v === 'number' && Number.isFinite(v) && v >= PROVIDER_SPEND_CAP_MIN_USD && v <= PROVIDER_SPEND_CAP_MAX_USD;
  if (!validUsd(caps.defaultDailyUsd) || !validUsd(caps.defaultRunUsd) || caps.defaultRunUsd > caps.defaultDailyUsd) {
    return failClosed('default_caps_out_of_bounds', 'defaultDailyUsd/defaultRunUsd must be finite in [1, 100] with run <= daily');
  }
  if (!caps.providers || typeof caps.providers !== 'object' || Array.isArray(caps.providers)) {
    return failClosed('providers_missing', 'recall.providerSpendCaps.providers is missing or invalid');
  }
  const providerKeys = Object.keys(caps.providers);
  for (const k of providerKeys) {
    if (!PROVIDER_SPEND_CAP_VENDORS.includes(k)) {
      return failClosed('unknown_provider_cap', `unknown provider "${clean(k, 24)}" in providerSpendCaps`);
    }
  }
  const parsedProviders = {};
  for (const v of PROVIDER_SPEND_CAP_VENDORS) {
    const entry = caps.providers[v];
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
      return failClosed('provider_entry_missing', `providerSpendCaps.providers.${v} is missing`);
    }
    if (!validUsd(entry.dailyUsd) || !validUsd(entry.runUsd) || entry.runUsd > entry.dailyUsd) {
      return failClosed('provider_cap_out_of_bounds', `providerSpendCaps.providers.${v} dailyUsd/runUsd out of bounds [1, 100] or run > daily`);
    }
    parsedProviders[v] = Object.freeze({ dailyUsd: entry.dailyUsd, runUsd: entry.runUsd });
  }
  return {
    ok: true,
    failClosed: false,
    reason: 'configured',
    error: null,
    mode: caps.mode,
    rollbackLatchPath: null,
    dailyUsd: caps.defaultDailyUsd,
    runUsd: caps.defaultRunUsd,
    defaultDailyUsd: caps.defaultDailyUsd,
    defaultRunUsd: caps.defaultRunUsd,
    providers: Object.freeze(parsedProviders),
    logged: false,
    logRecord: null,
  };
}

/**
 * #196 Inc 2: reads today's UTC spend for one provider from recall-spend.jsonl (0 if absent; Infinity fail-closed if symlink/non-file).
 */
export function readTodayProviderSpendUsd(provider, { spendPath = defaultRecallSpendPath(), nowMs = Date.now() } = {}) {
  const st = fs.lstatSync(spendPath, { throwIfNoEntry: false, bigint: true });
  if (!st) return 0;
  if (st.isSymbolicLink() || isLinkAt(spendPath) || !st.isFile() || st.nlink !== 1n) return Infinity;
  const todayUtc = new Date(nowMs).toISOString().slice(0, 10);
  let total = 0;
  const raw = fs.readFileSync(spendPath, 'utf8');
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      const row = JSON.parse(trimmed);
      if (row && row.provider === provider && typeof row.at === 'string' && row.at.slice(0, 10) === todayUtc) {
        const usd = Number(row.usd);
        if (Number.isFinite(usd) && usd > 0) total += usd;
      }
    } catch { /* ignore malformed historical line */ }
  }
  return Number(total.toFixed(6));
}

/** Conservative per-call USD estimate for pre-reserve spend cap checks (#196 Inc 2). */
export function estimatePlannedRunUsd(_provider, plannedCalls = 0) {
  const n = Number(plannedCalls);
  if (!Number.isFinite(n) || n < 0) return Infinity;
  return Number((n * 0.05).toFixed(4));
}

/**
 * #196 Inc 2: evaluates planned spend against provider-neutral config caps (zero env bypass, fail-closed).
 */
export function evaluateProviderSpendCap({ provider, dailySpentUsd = 0, plannedRunUsd = 0, kitDir = KIT, config = null, logFile = null, commonDir = null, onError = null, strictConfig = false } = {}) {
  if (!PROVIDER_SPEND_CAP_VENDORS.includes(String(provider))) {
    return { ok: false, code: 'UNKNOWN_PROVIDER', provider: String(provider || ''), failClosed: true, rollbackLatchPath: null, detail: `unknown provider "${String(provider || '').slice(0, 32)}"` };
  }
  const spent = Number(dailySpentUsd);
  const planned = Number(plannedRunUsd);
  if (!Number.isFinite(spent) || spent < 0 || !Number.isFinite(planned) || planned < 0) {
    return { ok: false, code: 'INVALID_SPEND_AMOUNT', provider, failClosed: true, rollbackLatchPath: null, detail: 'spend amounts must be finite non-negative numbers' };
  }
  const cfg = config || readRecallProviderSpendCaps(kitDir, { logFile, commonDir, onError });
  if (strictConfig && cfg.failClosed) {
    return {
      ok: false,
      code: 'SPEND_CAP_CONFIG_INVALID',
      provider,
      dailySpentUsd: spent,
      plannedRunUsd: planned,
      runCapUsd: cfg.providers[provider]?.runUsd ?? 0,
      dailyCapUsd: cfg.providers[provider]?.dailyUsd ?? 0,
      failClosed: true,
      configReason: cfg.reason,
      logged: cfg.logged,
      rollbackLatchPath: null,
      detail: `provider spend cap config missing or corrupt (${cfg.reason || 'invalid'})`,
    };
  }
  const cap = cfg.providers[provider];
  if (planned > cap.runUsd) {
    return {
      ok: false,
      code: 'PROVIDER_RUN_SPEND_CAP',
      provider,
      dailySpentUsd: spent,
      plannedRunUsd: planned,
      runCapUsd: cap.runUsd,
      dailyCapUsd: cap.dailyUsd,
      failClosed: cfg.failClosed,
      configReason: cfg.reason,
      logged: cfg.logged,
      rollbackLatchPath: null,
      detail: `${provider} planned run $${planned.toFixed(2)} exceeds run cap $${cap.runUsd.toFixed(2)}`,
    };
  }
  if (spent + planned > cap.dailyUsd) {
    return {
      ok: false,
      code: 'PROVIDER_DAILY_SPEND_CAP',
      provider,
      dailySpentUsd: spent,
      plannedRunUsd: planned,
      runCapUsd: cap.runUsd,
      dailyCapUsd: cap.dailyUsd,
      failClosed: cfg.failClosed,
      configReason: cfg.reason,
      logged: cfg.logged,
      rollbackLatchPath: null,
      detail: `${provider} daily spend $${(spent + planned).toFixed(2)} exceeds daily cap $${cap.dailyUsd.toFixed(2)}`,
    };
  }
  return {
    ok: true,
    code: null,
    provider,
    dailySpentUsd: spent,
    plannedRunUsd: planned,
    runCapUsd: cap.runUsd,
    dailyCapUsd: cap.dailyUsd,
    remainingDailyUsd: Number((cap.dailyUsd - spent - planned).toFixed(6)),
    failClosed: cfg.failClosed,
    configReason: cfg.reason,
    logged: cfg.logged,
    rollbackLatchPath: null,
  };
}

/** Resolves the immutable persistent Trip-Latch file path inside commonDir (never relocatable via in-tree config). */
export function tripLatchFileFor(commonDir) {
  return path.join(commonDir, TRIP_LATCH_FILE);
}

/**
 * Intake #156 Option B-Revised: inspects the persistent recall Trip-Latch.
 * Symlink/non-file/hardlink/oversize -> exitCode 2, hookFault: true.
 * Corrupt/tripped/lifted without fixed|planned proof -> tripped: true (fail-closed).
 */
export function inspectTripLatch(file) {
  if (!file) return { tripped: false, code: null, reason: '', exitCode: 0, hookFault: false, doc: null };
  let st;
  try {
    st = fs.lstatSync(file, { bigint: true });
  } catch (e) {
    if (e && e.code === 'ENOENT') return { tripped: false, code: null, reason: '', exitCode: 0, hookFault: false, doc: null };
    return { tripped: true, code: 'TRIP_LATCH_FAULT', reason: `${path.basename(file)} cannot be read`, exitCode: 2, hookFault: true, error: `${path.basename(file)} cannot be read (${e?.code || 'error'})`, doc: null };
  }
  let linked = st.isSymbolicLink();
  if (!linked) { try { fs.readlinkSync(file); linked = true; } catch { /* plain file */ } }
  if (linked || !st.isFile() || st.nlink !== 1n || Number(st.size) > LATCH_MAX_BYTES) {
    return { tripped: true, code: 'TRIP_LATCH_FAULT', reason: `${path.basename(file)} is a link, non-file, hard-linked, or oversize`, exitCode: 2, hookFault: true, error: `${path.basename(file)} is a link, non-file, hard-linked, or oversize`, doc: null };
  }
  const text = fs.readFileSync(file, 'utf8');
  if (/[^\x09\x0a\x0d\x20-\x7e]/.test(text)) {
    return { tripped: true, code: 'TRIP_LATCH_CORRUPT', reason: 'trip latch contains non-ASCII bytes', exitCode: 2, hookFault: true, error: `${path.basename(file)} contains non-ASCII bytes`, doc: null };
  }
  let doc;
  try { doc = JSON.parse(text); } catch {
    return { tripped: true, code: 'TRIP_LATCH_CORRUPT', reason: 'trip latch is not valid JSON', exitCode: 2, hookFault: true, error: `${path.basename(file)} is not valid JSON`, doc: null };
  }
  if (!doc || typeof doc !== 'object' || typeof doc.tripped !== 'boolean') {
    return { tripped: true, code: 'TRIP_LATCH_CORRUPT', reason: 'trip latch missing boolean tripped field', exitCode: 2, hookFault: true, error: `${path.basename(file)} has no boolean tripped field`, doc: null };
  }
  if (doc.tripped === true) {
    return { tripped: true, code: String(doc.code || 'TRIP_LATCH'), reason: String(doc.reason || ''), at: String(doc.at || ''), headSha: doc.headSha || null, exitCode: 0, hookFault: false, doc };
  }
  const validLift = (doc.resolution === 'fixed' || doc.resolution === 'planned') && typeof doc.note === 'string' && doc.note.trim().length >= 4 && typeof doc.liftedAt === 'string' && doc.liftedAt.length > 0;
  if (!validLift) {
    return { tripped: true, code: 'TRIP_LATCH_UNVERIFIED_LIFT', reason: 'trip latch lifted without fixed/planned resolution', exitCode: 0, hookFault: false, doc };
  }
  return { tripped: false, code: null, reason: '', resolution: doc.resolution, exitCode: 0, hookFault: false, doc };
}

/**
 * Intake #156 Option B-Revised: atomically writes the persistent Trip-Latch on ANY HEAD_BURN_CAP (400) or DAY_CAP trip.
 */
export function writeTripLatch(commonDir, { code = 'DAY_CAP', reason = '', headSha = null, gradedTreeHash = null, used = 0, planned = 0, cap = DAY_CAP, at = new Date().toISOString(), kitDir = KIT } = {}) {
  const file = tripLatchFileFor(commonDir, kitDir);
  const existing = inspectTripLatch(file);
  if (existing.hookFault) throw Object.assign(new Error(existing.error), { exitCode: 2, hookFault: true });
  const clean = (s, n) => String(s || '').replace(/[^\x20-\x7e]/g, '?').slice(0, n);
  const payload = `${JSON.stringify({
    tripped: true,
    code: clean(code, 32),
    reason: clean(reason, 256),
    at: clean(at, 64),
    ...(headSha ? { headSha: clean(headSha, 64) } : {}),
    ...(gradedTreeHash ? { gradedTreeHash: clean(gradedTreeHash, 64) } : {}),
    used: Math.max(0, Math.trunc(Number(used) || 0)),
    planned: Math.max(0, Math.trunc(Number(planned) || 0)),
    cap: Math.max(0, Math.trunc(Number(cap) || 0)),
    rollbackLatchPath: null,
  })}\n`;
  if (Buffer.byteLength(payload, 'utf8') > LATCH_MAX_BYTES) {
    throw new Error('trip latch payload exceeds 4096 bytes');
  }
  const tmp = `${file}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
  try {
    fs.writeFileSync(tmp, payload, { flag: 'wx', mode: 0o600 });
    fs.renameSync(tmp, file);
  } catch (e) {
    try { fs.unlinkSync(tmp); } catch { /* ignore */ }
    throw e;
  }
  return { ok: true, file };
}

/**
 * Intake #156 Option B-Revised (NG #327): Owner-only local-TTY lift of the persistent Trip-Latch,
 * requiring explicit resolution ('fixed' or 'planned') and a non-empty ASCII note.
 */
export function liftTripLatch({ commonDir, resolution = '', note = '', isTTY = false, env = process.env, kitDir = KIT, at = new Date().toISOString() } = {}) {
  if (isTTY !== true) return { ok: false, detail: 'trip latch lift requires a local TTY' };
  if (env.CI || env.GITHUB_ACTIONS) return { ok: false, detail: 'CI never lifts the recall trip latch' };
  const agent = agentMarkerIn(env);
  if (agent) return { ok: false, detail: `agent session (${agent}) never lifts the recall trip latch` };
  if (resolution !== 'fixed' && resolution !== 'planned') {
    return { ok: false, detail: 'trip latch lift requires resolution "fixed" or "planned"' };
  }
  const cleanNote = String(note || '').trim();
  if (cleanNote.length < 4 || /[^\x20-\x7e]/.test(cleanNote)) {
    return { ok: false, detail: 'trip latch lift requires an ASCII note (>= 4 chars) recording what was fixed or planned' };
  }
  const file = tripLatchFileFor(commonDir, kitDir);
  const existing = inspectTripLatch(file);
  if (existing.hookFault) return { ok: false, exitCode: 2, hookFault: true, detail: existing.error };
  const payload = `${JSON.stringify({
    tripped: false,
    resolution,
    note: cleanNote.slice(0, 256),
    liftedAt: String(at).replace(/[^\x20-\x7e]/g, '?').slice(0, 64),
    ...(existing.doc && existing.doc.code ? { priorCode: String(existing.doc.code).slice(0, 32) } : {}),
    rollbackLatchPath: null,
  })}\n`;
  const tmp = `${file}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
  try {
    fs.writeFileSync(tmp, payload, { flag: 'wx', mode: 0o600 });
    fs.renameSync(tmp, file);
  } catch (e) {
    try { fs.unlinkSync(tmp); } catch { /* ignore */ }
    throw e;
  }
  return { ok: true, file, resolution };
}

/**
 * Intake #156: Emits one shadow-intake-156-recall-day-cap row (<= 400 B pure ASCII, rowSha256, lstatSync nlink===1, 0o600, rollbackLatchPath: null).
 */
export function emitRecallDayCapShadowRow({ commonDir, dayCap = DAY_CAP, used = 0, planned = 0, tripCode = null, latchTripped = false, model = RECALL_MODEL, at = new Date().toISOString() } = {}) {
  if (!commonDir) return { ok: false, hookFault: false, error: 'missing commonDir' };
  try {
    return writeRecallDayCapShadowRow({ commonDir, dayCap, used, planned, tripCode, latchTripped, model, at });
  } catch (e) {
    return { ok: false, exitCode: 2, hookFault: true, error: `${RECALL_DAY_CAP_SHADOW} could not be written (${(e && e.code) || 'error'})` };
  }
}

function writeRecallDayCapShadowRow({ commonDir, dayCap, used, planned, tripCode, latchTripped, model, at }) {
  const clean = (s, n) => String(s || '').replace(/[^\x20-\x7e]/g, '?').slice(0, n);
  const est = computeSpendUsdSync({ model, inputTokens: Math.max(0, Number(planned) || 0) * 4000, outputTokens: Math.max(0, Number(planned) || 0) * 600, cacheReadTokens: 0, cacheWriteTokens: 0 });
  const body = {
    at: clean(at, 40),
    dayCap: Math.max(0, Math.trunc(Number(dayCap) || DAY_CAP)),
    used: Math.max(0, Math.trunc(Number(used) || 0)),
    planned: Math.max(0, Math.trunc(Number(planned) || 0)),
    tripCode: tripCode ? clean(tripCode, 24) : null,
    latchTripped: Boolean(latchTripped),
    model: clean(model, 40),
    estUsd: est.ok ? est.usd : null,
    rollbackLatchPath: null,
  };
  const canon = {};
  for (const k of Object.keys(body).sort()) canon[k] = body[k];
  const rowSha256 = crypto.createHash('sha256').update(JSON.stringify(canon)).digest('hex');
  const line = JSON.stringify({ ...body, rowSha256 });
  const bytes = Buffer.byteLength(line, 'utf8');
  if (bytes > 400 || /[^\x20-\x7e]/.test(line)) {
    return { ok: false, exitCode: 2, hookFault: true, bytes, error: `${RECALL_DAY_CAP_SHADOW} row exceeds 400 B or is non-ASCII` };
  }
  const dir = path.join(commonDir, 'shadow');
  if (!ensurePlainShadowDir(dir)) return { ok: false, exitCode: 2, hookFault: true, bytes, error: 'shadow dir is not a plain directory' };
  const file = path.join(dir, RECALL_DAY_CAP_SHADOW);
  const pre = fs.lstatSync(file, { throwIfNoEntry: false, bigint: true });
  if (pre && (pre.isSymbolicLink() || !pre.isFile() || pre.nlink !== 1n)) {
    return { ok: false, exitCode: 2, hookFault: true, bytes, error: `${RECALL_DAY_CAP_SHADOW} is a link, non-file, or hard-linked` };
  }
  const nof = fs.constants.O_NOFOLLOW || 0;
  const flags = pre
    ? (fs.constants.O_APPEND | fs.constants.O_WRONLY | nof)
    : (fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_APPEND | fs.constants.O_WRONLY | nof);
  const fd = fs.openSync(file, flags, 0o600);
  try {
    const fst = fs.fstatSync(fd, { bigint: true });
    if (!fst.isFile() || fst.nlink !== 1n) return { ok: false, exitCode: 2, hookFault: true, bytes, error: `${RECALL_DAY_CAP_SHADOW} fstat failed` };
    if (pre && (fst.dev !== pre.dev || fst.ino !== pre.ino)) return { ok: false, exitCode: 2, hookFault: true, bytes, error: `${RECALL_DAY_CAP_SHADOW} changed between stat and open` };
    if (!pre) {
      const post = fs.lstatSync(file, { bigint: true });
      if (post.isSymbolicLink() || post.dev !== fst.dev || post.ino !== fst.ino) return { ok: false, exitCode: 2, hookFault: true, bytes, error: `${RECALL_DAY_CAP_SHADOW} changed between create and open` };
    }
    fs.writeSync(fd, `${line}\n`, undefined, 'utf8');
  } finally {
    fs.closeSync(fd);
  }
  try { fs.chmodSync(file, 0o600); } catch { /* Windows best-effort */ }
  return { ok: true, file, bytes, rowSha256 };
}

export const AGY_SHELL_PARITY_SHADOW = 'agy-shell-parity.jsonl';
export const AGY_SHELL_PARITY_ROW_MAX = 400;

/**
 * Intake #185: one row of the agy shell-line parity soak, <commonDir>/shadow/agy-shell-parity.jsonl. One pure-ASCII JSON
 * line of 400 B or less per behaviour session: { at, headSha, provider, scenario, noKit, pass, bytes, rowSha256 }. The file is
 * a plain single-link file (lstat nlink === 1, 0o600, no link followed); there is no rollback latch and no env switch. It
 * costs $0: it records what the line was, never what a model did.
 *
 * Args:
 *     facts: { commonDir, headSha, provider, scenario, noKit, pass, bytes, at }
 *
 * Returns:
 *     { ok: true, file, bytes, rowSha256 } or { ok: false, exitCode: 2, hookFault: true, error }
 */
export function emitAgyShellParityRow({ commonDir, headSha = '', provider = '', scenario = '', noKit = false, pass = false, bytes = 0, at = new Date().toISOString() } = {}) {
  if (!commonDir) return { ok: false, hookFault: false, error: 'missing commonDir' };
  const fault = (error, size = 0) => ({ ok: false, exitCode: 2, hookFault: true, bytes: size, error });
  try {
    const clean = (s, n) => String(s || '').replace(/[^\x20-\x7e]/g, '?').slice(0, n);
    const body = {
      at: clean(at, 40),
      headSha: clean(headSha, 64),
      provider: clean(provider, 16),
      scenario: clean(scenario, 48),
      noKit: Boolean(noKit),
      pass: Boolean(pass),
      bytes: Math.max(0, Math.trunc(Number(bytes) || 0)),
    };
    const canon = {};
    for (const k of Object.keys(body).sort()) canon[k] = body[k];
    const rowSha256 = crypto.createHash('sha256').update(JSON.stringify(canon)).digest('hex');
    const line = JSON.stringify({ ...body, rowSha256 });
    const size = Buffer.byteLength(line, 'utf8');
    if (size > AGY_SHELL_PARITY_ROW_MAX || /[^\x20-\x7e]/.test(line)) return fault(`${AGY_SHELL_PARITY_SHADOW} row exceeds 400 B or is non-ASCII`, size);
    const dir = path.join(commonDir, 'shadow');
    if (!ensurePlainShadowDir(dir)) return fault('shadow dir is not a plain directory', size);
    const file = path.join(dir, AGY_SHELL_PARITY_SHADOW);
    const pre = fs.lstatSync(file, { throwIfNoEntry: false, bigint: true });
    if (pre && (pre.isSymbolicLink() || !pre.isFile() || pre.nlink !== 1n)) return fault(`${AGY_SHELL_PARITY_SHADOW} is a link, non-file, or hard-linked`, size);
    const nof = fs.constants.O_NOFOLLOW || 0;
    const flags = pre
      ? (fs.constants.O_APPEND | fs.constants.O_WRONLY | nof)
      : (fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_APPEND | fs.constants.O_WRONLY | nof);
    const fd = fs.openSync(file, flags, 0o600);
    try {
      const fst = fs.fstatSync(fd, { bigint: true });
      if (!fst.isFile() || fst.nlink !== 1n) return fault(`${AGY_SHELL_PARITY_SHADOW} fstat failed`, size);
      fs.writeSync(fd, `${line}\n`, undefined, 'utf8');
    } finally {
      fs.closeSync(fd);
    }
    try { fs.chmodSync(file, 0o600); } catch { /* Windows best-effort */ }
    return { ok: true, file, bytes: size, rowSha256 };
  } catch (e) {
    return fault(`${AGY_SHELL_PARITY_SHADOW} could not be written (${(e && e.code) || 'error'})`);
  }
}

/**
 * Whether a run may start: the calls of the last 24 hours plus the planned ones stay within DAY_CAP, and the head has no
 * failed run. --allow-senior-probe runs within the cap like any run; it never lifts it.
 *
 * Args:
 *     facts: { ledger, plannedCalls, headSha, nowMs, allowSeniorProbe, dayCap, tripLatch }
 *
 * Returns:
 *     { ok, code, used, planned, cap, detail }
 */
export function quotaDecision({ ledger, plannedCalls, headSha, gradedTreeHash = null, seatHash = null, runnerHash = null, arm = null, nowMs = Date.now(), allowSeniorProbe = false, breakerRollback = false, secondSweepApproved = false, fullSweep = true, isTTY = false, env = process.env, dayCap = undefined, tripLatch = null } = {}) {
  const effectiveDayCap = dayCap === undefined
    ? DAY_CAP
    : (Number.isInteger(dayCap) && dayCap >= DAY_CAP_MIN && dayCap <= DAY_CAP_MAX ? dayCap : LEGACY_DAY_CAP);
  const planned = Number(plannedCalls);
  const isBaseArm = arm === 'base' || /^base-/i.test(String(arm || ''));
  const recentCalls = (ledger?.calls || []).filter((c) => c.at > nowMs - DAY && c.at <= nowMs);
  const used = recentCalls.reduce((n, c) => n + c.n, 0);
  // Intake #150 P0: base-arm calls never burn candidate HEAD_BURN_CAP (400); they still count against DAY_CAP.
  const candRecentCalls = recentCalls.filter((c) => c.arm !== 'base' && !/^base-/i.test(String(c.arm || '')));
  const headUsed = headSha ? candRecentCalls.filter((c) => c.headSha === headSha).reduce((n, c) => n + c.n, 0) : 0;
  // S0 (NG #301): key HEAD_BURN_CAP on gradedTreeHash when supplied so empty-commit headSha bumps cannot bypass it.
  const treeUsed = gradedTreeHash
    ? candRecentCalls.filter((c) => c.gradedTreeHash === gradedTreeHash).reduce((n, c) => n + c.n, 0)
    : 0;
  const effectiveBurnUsed = gradedTreeHash ? Math.max(headUsed, treeUsed) : headUsed;
  // C3b: the same two counts for the calls booked on this seat alone (a booking with no seatHash counts toward the head only).
  const seatKey = /^[0-9a-f]{64}$/.test(String(seatHash || '')) ? String(seatHash) : null;
  const seatCalls = seatKey ? candRecentCalls.filter((c) => c.seatHash === seatKey) : [];
  const seatHeadUsed = seatCalls.filter((c) => c.headSha === headSha).reduce((n, c) => n + c.n, 0);
  const seatTreeUsed = gradedTreeHash ? seatCalls.filter((c) => c.gradedTreeHash === gradedTreeHash).reduce((n, c) => n + c.n, 0) : 0;
  const seatUsed = gradedTreeHash ? Math.max(seatHeadUsed, seatTreeUsed) : seatHeadUsed;
  const base = { used, headUsed, treeUsed, seatUsed, planned, cap: effectiveDayCap, headCap: seatKey ? HEAD_TOTAL_CAP : HEAD_BURN_CAP, seatCap: seatKey ? SEAT_BURN_CAP : null, allowSeniorProbe: !!allowSeniorProbe, baseArmExempt: isBaseArm };
  if (tripLatch && tripLatch.tripped === true) {
    return { ...base, ok: false, code: 'TRIP_LATCH', detail: `persistent recall trip latch is active (${tripLatch.code || 'TRIP_LATCH'}): owner must lift with fixed/planned proof via node scripts/recall.mjs lift-trip-latch` };
  }
  if (!(Number.isInteger(planned) && planned >= 0)) return { ...base, ok: false, code: 'PLANNED', detail: 'the planned call count is not a whole number' };
  if ((ledger?.failedHeads || []).includes(headSha)) return { ...base, ok: false, code: 'BREAKER', detail: `a run on ${String(headSha).slice(0, 7)} failed: the owner resets it at a local terminal (node scripts/recall.mjs quota-reset)` };
  if (headSha) {
    const recentFails = (ledger?.failedRuns || []).filter((f) => f && f.headSha === headSha && Number.isFinite(f.at) && f.at > nowMs - DAY && f.at <= nowMs);
    // R2-F1: a tripped breaker-rollback latch is strict one-strike: any active 24h failed run on this head holds it,
    // whatever runner hash it carried.
    if (breakerRollback && recentFails.length >= 1) {
      return { ...base, ok: false, code: 'BREAKER', detail: `the breaker rollback latch is tripped and ${String(headSha).slice(0, 7)} has ${recentFails.length} failed run(s) in 24h: reset via quota-reset` };
    }
    const distinctHashes = new Set(recentFails.map((f) => f.runnerHash).filter(Boolean));
    if (distinctHashes.size >= 3 || recentFails.length >= 4) {
      return { ...base, ok: false, code: 'BREAKER', detail: `${String(headSha).slice(0, 7)} hit the 24h failed-runner cap (${distinctHashes.size} hashes, ${recentFails.length} fails): reset via quota-reset` };
    }
    if (runnerHash && recentFails.some((f) => f.runnerHash === runnerHash)) {
      return { ...base, ok: false, code: 'BREAKER', detail: `a run on (${String(headSha).slice(0, 7)}, ${String(runnerHash).slice(0, 8)}) already failed: fix the harness or reset via quota-reset` };
    }
  }
  if (!isBaseArm && (gradedTreeHash || headSha)) {
    const labelRef = gradedTreeHash ? `tree ${String(gradedTreeHash).slice(0, 8)}` : String(headSha).slice(0, 7);
    if (seatKey && seatUsed + planned > SEAT_BURN_CAP) {
      return { ...base, capHit: SEAT_BURN_CAP, ok: false, code: 'HEAD_BURN_CAP', detail: `${seatUsed} calls on seat ${seatKey.slice(0, 8)} for ${labelRef} in the last 24h plus ${planned} planned exceeds the per-seat cap (${SEAT_BURN_CAP})` };
    }
    const headCap = seatKey ? HEAD_TOTAL_CAP : HEAD_BURN_CAP;
    if (effectiveBurnUsed + planned > headCap) {
      return { ...base, capHit: headCap, ok: false, code: 'HEAD_BURN_CAP', detail: `${effectiveBurnUsed} calls on ${labelRef} in the last 24h plus ${planned} planned exceeds HEAD_BURN_CAP (${headCap})` };
    }
  }
  // S0 (NG #301) + Intake #150 P0 (NG #308): 1-sweep lock engages ONLY after a completed full 6-arm sweep, never after 1 arm.
  const completedSweep = Array.isArray(ledger?.sweeps) && ledger.sweeps.some((s) => (
    s && s.gradedTreeHash === gradedTreeHash
    && (s.completedArms === undefined || Number(s.completedArms) >= SWEEP_MIN_ARMS)
  ));
  if (!isBaseArm && fullSweep && gradedTreeHash && completedSweep) {
    const hasAgent = Boolean(agentMarkerIn(env));
    const ownerOk = isTTY === true && secondSweepApproved === true && !hasAgent;
    if (!ownerOk) {
      return { ...base, ok: false, code: 'SECOND_SWEEP_LOCK', detail: `tree ${String(gradedTreeHash).slice(0, 8)} already had 1 full sweep: owner local-TTY approval is required for a 2nd sweep` };
    }
  }
  if (used + planned > effectiveDayCap) return { ...base, ok: false, code: 'DAY_CAP', detail: `${used} calls in the last 24 hours and ${planned} planned is over the cap of ${effectiveDayCap}` };
  return { ...base, ok: true, code: null, detail: `${used} + ${planned} of ${effectiveDayCap} calls` };
}

// The variables an agent session, a CI runner or another vendor's CLI sets. A TTY alone is no proof of the owner: an agent's
// shell can hold one. #214: this list is the file's own core floor (CI runs this file alone); user/kit-tools/agent-markers.json
// (toolMarkers + sessionMarkers + ciMarkers) can only ADD to it. An absent registry (ENOENT) leaves the floor. A registry that
// is a link, not a plain file, unreadable, too big or not valid JSON fails closed: every owner-only act is then refused.
const AGENT_ENV_FLOOR = Object.freeze(['CLAUDECODE', 'CLAUDE_CODE_SESSION_ID', 'CLAUDE_CODE_ENTRYPOINT', 'ANTIGRAVITY_CONVERSATION_ID', 'ANTIGRAVITY_AGENT', 'ANTIGRAVITY_LS_ADDRESS', 'ANTIGRAVITY_ROOT_CONVERSATION_ID', 'GROK_SESSION_ID', 'AI_AGENT', 'CODEX_THREAD_ID', 'CODEX_SANDBOX', 'CURSOR_AGENT', 'GEMINI_CLI', 'CI', 'GITHUB_ACTIONS', 'GITLAB_CI', 'TF_BUILD']);
export const AGENT_MARKERS_FILE = path.join(KIT, 'user', 'kit-tools', 'agent-markers.json');
const AGENT_MARKERS_MAX_BYTES = 4096;

/** #214: the marker names an agent session sets: the floor plus agent-markers.json; { names, fault } (fault set = untrusted file). */
export function loadAgentEnv(file = AGENT_MARKERS_FILE) {
  const floor = [...AGENT_ENV_FLOOR];
  let st;
  try { st = fs.lstatSync(file); } catch (e) {
    if (e && e.code === 'ENOENT') return { names: floor, fault: null };
    return { names: floor, fault: `stat ${e && e.code}` };
  }
  if (st.isSymbolicLink() || !st.isFile()) return { names: floor, fault: 'not a plain file' };
  if (st.size > AGENT_MARKERS_MAX_BYTES) return { names: floor, fault: 'too large' };
  let doc;
  let fd = null;
  try {
    fd = fs.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0));
    if (!fs.fstatSync(fd).isFile()) return { names: floor, fault: 'not a plain file' };
    doc = JSON.parse(fs.readFileSync(fd, 'utf8'));
  } catch (e) {
    return { names: floor, fault: `read ${e && (e.code || e.message)}` };
  } finally {
    if (fd !== null) try { fs.closeSync(fd); } catch { /* ignore */ }
  }
  if (!doc || typeof doc !== 'object' || Array.isArray(doc)) return { names: floor, fault: 'not an object' };
  const added = [];
  for (const k of ['toolMarkers', 'sessionMarkers', 'ciMarkers']) {
    if (!Array.isArray(doc[k]) || doc[k].length > 64 || !doc[k].every((n) => typeof n === 'string' && /^[A-Za-z_][A-Za-z0-9_]{0,63}$/.test(n))) return { names: floor, fault: `bad ${k}` };
    added.push(...doc[k]);
  }
  return { names: [...new Set([...floor, ...added.map((n) => n.toUpperCase())])], fault: null };
}

/** #214: the first agent marker set in env, or a fail-closed stand-in when the registry cannot be trusted; null when none. */
export function agentMarkerIn(env, file = AGENT_MARKERS_FILE) {
  const { names, fault } = loadAgentEnv(file);
  if (fault) return `agent-markers.json untrusted (${fault})`;
  return names.find((k) => Object.keys(env || {}).some((n) => n.toUpperCase() === k && env[n])) || null;
}

/** The owner's reset of a held head: only at a local terminal, never in CI, Actions or an agent's shell. */
export function resetQuotaBreaker({ ledger, headSha, isTTY = false, env = process.env } = {}) {
  if (isTTY !== true) return { ok: false, detail: 'the breaker is reset only at a local terminal' };
  if (env.CI || env.GITHUB_ACTIONS) return { ok: false, detail: 'CI never resets the breaker' };
  const agent = agentMarkerIn(env);
  if (agent) return { ok: false, detail: `an agent session never resets the breaker (${agent} is set): the owner runs it at their own terminal` };
  return {
    ok: true,
    ledger: {
      ...ledger,
      calls: [...(ledger?.calls || [])],
      failedHeads: (ledger?.failedHeads || []).filter((h) => h !== headSha),
      ...(Array.isArray(ledger?.failedRuns) ? { failedRuns: ledger.failedRuns.filter((f) => f && f.headSha !== headSha) } : {}),
      ...(Array.isArray(ledger?.transientRetries) ? { transientRetries: ledger.transientRetries.filter((t) => t && t.headSha !== headSha) } : {}),
      ...(Array.isArray(ledger?.sweeps) ? { sweeps: [] } : {}),
      ...(ledger?.sweepProgress && typeof ledger.sweepProgress === 'object' ? { sweepProgress: {} } : {}),
    },
  };
}

// The ledger written whole: a new file opened exclusively, then renamed over the old, and never through a link. Called only
// under the quota lock (recordQuota), so two runs never write over each other.
function writeQuota(commonDir, ledger, nowMs = Date.now()) {
  const file = path.join(commonDir, QUOTA_FILE);
  const got = plainState(file);
  if (got.fault) throw Object.assign(new Error(got.fault), { exitCode: 2, hookFault: true });
  const prunedCooldowns = ledger.cooldowns && typeof ledger.cooldowns === 'object' && !Array.isArray(ledger.cooldowns)
    ? Object.fromEntries(Object.entries(ledger.cooldowns).filter(([, until]) => Number.isFinite(until) && until > nowMs))
    : undefined;
  const kept = {
    ...ledger,
    calls: ledger.calls.filter((c) => c.at > nowMs - DAY),
    failedHeads: [...new Set(ledger.failedHeads)],
    ...(Array.isArray(ledger.failedRuns) ? { failedRuns: ledger.failedRuns.filter((f) => f && Number.isFinite(f.at) && f.at > nowMs - DAY) } : {}),
    ...(Array.isArray(ledger.transientRetries) ? { transientRetries: ledger.transientRetries.filter((t) => t && Number.isFinite(t.at) && t.at > nowMs - DAY) } : {}),
    ...(prunedCooldowns ? { cooldowns: prunedCooldowns } : {}),
  };
  const tmp = `${file}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
  try {
    fs.writeFileSync(tmp, `${JSON.stringify(kept)}\n`, { flag: 'wx', mode: 0o600 });
    fs.renameSync(tmp, file);
  } catch (e) {
    try { fs.unlinkSync(tmp); } catch { /* never made, or already renamed */ }
    throw e;
  }
}

// One writer at a time across every worktree: an exclusive lock file beside the ledger (the kit-events.lock pattern), owned
// by pid and token, broken only when stale and its holder is gone.
const QUOTA_LOCK = 'kit-recall-quota.lock';
const QUOTA_LOCK_BREAK_MS = 30000;
const QUOTA_LOCK_TIMEOUT_MS = 10000;
function withQuotaLock(commonDir, fn, timeoutMs = QUOTA_LOCK_TIMEOUT_MS) {
  const file = path.join(commonDir, QUOTA_LOCK);
  const mine = { pid: process.pid, token: crypto.randomBytes(8).toString('hex'), at: new Date().toISOString() };
  const alive = (pid) => { if (!Number.isInteger(pid) || pid <= 0) return false; try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; } };
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    try {
      const fd = fs.openSync(file, 'wx', 0o600);
      try { fs.writeSync(fd, JSON.stringify(mine)); } finally { fs.closeSync(fd); }
      break;
    } catch (e) {
      if (e.code !== 'EEXIST') throw Object.assign(new Error(`${QUOTA_LOCK} cannot be taken (${e.code || 'error'})`), { exitCode: 2, hookFault: true });
      // A link or a folder at the lock's name is never broken or written through.
      const st = (() => { try { return fs.lstatSync(file); } catch { return null; } })();
      if (st && !st.isFile()) throw Object.assign(new Error(`${QUOTA_LOCK} is not a plain file`), { exitCode: 2, hookFault: true });
      if (st && Date.now() - st.mtimeMs > QUOTA_LOCK_BREAK_MS) {
        let holder = null;
        try { holder = JSON.parse(fs.readFileSync(file, 'utf8')); } catch { /* a corrupt lock is no holder */ }
        if (!(holder && alive(holder.pid))) { try { fs.unlinkSync(file); } catch { /* another run broke it first */ } continue; }
      }
      if (Date.now() >= deadline) throw Object.assign(new Error(`${QUOTA_LOCK} is held by another run; waited ${timeoutMs} ms`), { lockTimeout: true });
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 25);
    }
  }
  try { return fn(); } finally {
    try { const now = JSON.parse(fs.readFileSync(file, 'utf8')); if (now.pid === mine.pid && now.token === mine.token) fs.unlinkSync(file); } catch { /* gone, or no longer ours */ }
  }
}

/**
 * One read-modify-write of the shared ledger under its lock: read it fresh, let change(ledger) return the next ledger (or
 * null to write nothing), and write it whole. A linked or non-file ledger is a hook fault (exit 2), as readQuota says.
 *
 * Args:
 *     commonDir: the git common folder
 *     change: (ledger) => the next ledger, or null
 *
 * Returns:
 *     the ledger as it now stands; throws { exitCode, hookFault } when the ledger cannot be read
 */
export function recordQuota(commonDir, change, nowMs = Date.now(), { lockTimeoutMs = QUOTA_LOCK_TIMEOUT_MS } = {}) {
  return withQuotaLock(commonDir, () => {
    const q = readQuota(commonDir);
    if (!q.ok) throw Object.assign(new Error(`the shared quota ledger: ${q.error}`), { exitCode: q.exitCode, hookFault: q.hookFault });
    const next = change(q.ledger);
    if (next) writeQuota(commonDir, next, nowMs);
    return next || q.ledger;
  }, lockTimeoutMs);
}

// Intake #171 C3: a booking made by a run that was killed (SIGKILL, TerminateProcess) is never reconciled, and its planned
// calls stay as phantom burn that can trip HEAD_BURN_CAP and the trip-latch for a head nobody ran. A booking is pruned to what
// that run really spawned only when every sign says nothing else could be running or miscounted: the owner pid is gone
// (ESRCH, never EPERM: a pid that exists but is not ours is alive), the booking is at least 5 s old, it was never reconciled,
// its spawn count is a whole number from a clean count, and it carries a pid at all (older bookings are left as they are).
const DEAD_PRUNE_MIN_AGE_MS = 5000;
const SPAWN_DIRTY_PREFIX = 'kit-recall-spawn-dirty-';
function spawnDirtyMarkerPath(commonDir, runId) {
  const digest = crypto.createHash('sha256').update(String(runId)).digest('hex').slice(0, 32);
  return path.join(commonDir, `${SPAWN_DIRTY_PREFIX}${digest}.flag`);
}
function markSpawnDirty(commonDir, runId) {
  if (!commonDir || !runId) return;
  try {
    const marker = spawnDirtyMarkerPath(commonDir, runId);
    const fd = fs.openSync(marker, 'wx', 0o600);
    try { fs.writeSync(fd, `${JSON.stringify({ runId: String(runId), at: Date.now() })}\n`); } finally { fs.closeSync(fd); }
  } catch (e) {
    if (e && e.code !== 'EEXIST') { /* best-effort lock-free dirty marker */ }
  }
}
function hasSpawnDirtyMarker(commonDir, runId) {
  if (!commonDir || !runId) return false;
  try {
    fs.lstatSync(spawnDirtyMarkerPath(commonDir, runId));
    return true;
  } catch (e) {
    return e?.code !== 'ENOENT';
  }
}
function clearSpawnDirtyMarker(commonDir, runId) {
  if (!commonDir || !runId) return;
  try { fs.unlinkSync(spawnDirtyMarkerPath(commonDir, runId)); } catch { /* absent or already removed */ }
}
function ownerPidGone(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try { process.kill(pid, 0); return false; } catch (e) { return e.code === 'ESRCH'; }
}
function pruneDeadReservations(ledger, nowMs, commonDir = null) {
  let changed = false;
  const calls = ledger.calls.map((c) => {
    if (!c || c.reconciledAt !== null || c.spawnedCountDirty !== false) return c;
    if (c.runId && hasSpawnDirtyMarker(commonDir, c.runId)) return c;
    if (!(Number.isInteger(c.spawnedCount) && c.spawnedCount >= 0)) return c;
    if (!(Number.isFinite(c.at) && nowMs - c.at >= DEAD_PRUNE_MIN_AGE_MS)) return c;
    if (!ownerPidGone(c.pid)) return c;
    changed = true;
    return { ...c, n: Math.min(c.n, c.spawnedCount), reconciledAt: nowMs, reconcileReason: 'dead_pid_prune' };
  });
  return changed ? { ...ledger, calls } : ledger;
}

// A spawn the ledger could not record (lock timeout): the next successful write marks its booking's count suspect.
const MISSED_SPAWN_RUNS = new Set();

/**
 * Intake #171 C3: counts one session spawn on this run's booking, under the quota lock, so a later crash leaves a true
 * spawnedCount for the prune. A lock timeout warns and never throws (a recording miss must not stop a paid run); a lock-free
 * per-runId dirty marker is written under commonDir (and the booking is marked spawnedCountDirty on the next write), so a
 * crash after it is never pruned (no burn-cap evasion by a lost count).
 *
 * Args:
 *     commonDir: the git common folder
 *     runId: the booking's runId
 *     opts: { lockTimeoutMs, warn }
 *
 * Returns:
 *     { ok: true, spawnedCount } or { ok: false, dirty, reason }
 */
export function recordQuotaSpawn(commonDir, runId, { lockTimeoutMs = QUOTA_LOCK_TIMEOUT_MS, warn = (m) => process.stderr.write(`${m}\n`) } = {}) {
  if (!commonDir || !runId) return { ok: false, dirty: false, reason: 'no run' };
  let count = null;
  try {
    recordQuota(commonDir, (ledger) => {
      let hit = false;
      const dirty = MISSED_SPAWN_RUNS.has(runId) || hasSpawnDirtyMarker(commonDir, runId);
      const calls = ledger.calls.map((c) => {
        if (!hit && c && c.runId === runId && !c.reconciledAt && Number.isInteger(c.spawnedCount)) {
          hit = true;
          count = c.spawnedCount + 1;
          return { ...c, spawnedCount: count, ...(dirty ? { spawnedCountDirty: true } : {}) };
        }
        return c;
      });
      return hit ? { ...ledger, calls } : null;
    }, Date.now(), { lockTimeoutMs });
  } catch (e) {
    MISSED_SPAWN_RUNS.add(runId);
    markSpawnDirty(commonDir, runId);
    if (e && e.lockTimeout) {
      warn(`recall: a spawn was not counted on the quota ledger (${QUOTA_LOCK} busy); a crash after this run will not be pruned`);
      return { ok: false, dirty: true, reason: 'lock timeout' };
    }
    throw e;
  }
  return count === null ? { ok: false, dirty: false, reason: 'no open booking' } : { ok: true, spawnedCount: count };
}

/**
 * The run's calls, checked against the day cap and the head's breaker and booked in one locked step, so two runs that start
 * together can never both fit under the cap on one stale read.
 *
 * Args:
 *     commonDir: the git common folder
 *     facts: { plannedCalls, headSha, nowMs, allowSeniorProbe }
 *
 * Returns:
 *     quotaDecision's result; the calls are booked only when ok
 */
export function reserveQuota(commonDir, { plannedCalls, headSha, gradedTreeHash = null, seatHash = null, runnerHash = null, runId = null, arm = null, nowMs = Date.now(), allowSeniorProbe = false, breakerRollback = false, secondSweepApproved = false, fullSweep = true, isTTY = false, env = process.env, kitDir = KIT, dayCap = null } = {}) {
  const effectiveDayCap = dayCap !== null && dayCap !== undefined ? dayCap : resolveDayCap(kitDir);
  let decision = null;
  recordQuota(commonDir, (stored) => {
    const tripLatch = inspectTripLatch(tripLatchFileFor(commonDir));
    if (tripLatch.hookFault) throw Object.assign(new Error(tripLatch.error), { exitCode: 2, hookFault: true });
    // Intake #171 C3: bookings of killed runs are reduced to what they spawned before this run is judged against the caps.
    const ledger = pruneDeadReservations(stored, nowMs, commonDir);
    const pruned = ledger !== stored;
    decision = quotaDecision({ ledger, plannedCalls, headSha, gradedTreeHash, seatHash, runnerHash, arm, nowMs, allowSeniorProbe, breakerRollback, secondSweepApproved, fullSweep, isTTY, env, dayCap: effectiveDayCap, tripLatch });
    // Intake #156 (NG #326): ANY HEAD_BURN_CAP (400) or DAY_CAP trip writes the persistent Trip-Latch under the quota lock.
    if (!decision.ok && (decision.code === 'HEAD_BURN_CAP' || decision.code === 'DAY_CAP')) {
      writeTripLatch(commonDir, {
        code: decision.code,
        reason: decision.detail,
        headSha,
        gradedTreeHash,
        used: decision.code === 'DAY_CAP' ? decision.used : (decision.capHit === SEAT_BURN_CAP && decision.seatCap ? decision.seatUsed : Math.max(decision.headUsed || 0, decision.treeUsed || 0)),
        planned: decision.planned,
        cap: decision.code === 'DAY_CAP' ? effectiveDayCap : (decision.capHit ?? HEAD_BURN_CAP),
        at: new Date(nowMs).toISOString(),
      });
    }
    if (!decision.ok) return pruned ? ledger : null;
    // Intake #171 C3: the owner pid and a spawn count, so a killed run's booking can be told from a live one and pruned.
    const entry = { at: nowMs, n: Number(plannedCalls), ...(headSha ? { headSha } : {}), ...(gradedTreeHash ? { gradedTreeHash } : {}), ...(/^[0-9a-f]{64}$/.test(String(seatHash || '')) ? { seatHash } : {}), ...(runId ? { runId } : {}), ...(arm ? { arm } : {}), pid: process.pid, spawnedCount: 0, spawnedCountDirty: false, reconciledAt: null };
    return { ...ledger, calls: [...ledger.calls, entry] };
  });
  try {
    if (decision) {
      emitRecallDayCapShadowRow({
        commonDir,
        dayCap: effectiveDayCap,
        used: decision.used,
        planned: decision.planned,
        tripCode: decision.ok ? null : decision.code,
        latchTripped: !decision.ok && (decision.code === 'TRIP_LATCH' || decision.code === 'HEAD_BURN_CAP' || decision.code === 'DAY_CAP'),
        at: new Date(nowMs).toISOString(),
      });
    }
  } catch { /* fail-open shadow telemetry */ }
  return { ...decision, ...(runId ? { runId } : {}) };
}

/**
 * Intake #150 P0 (NG #308): Records a completed full 6-arm sweep for a gradedTreeHash.
 * A single arm (completedArms < 6) updates sweepProgress without triggering SECOND_SWEEP_LOCK;
 * SECOND_SWEEP_LOCK engages ONLY once >= SWEEP_MIN_ARMS (6) arms complete.
 */
export function recordSweep(commonDir, { gradedTreeHash, runId = null, arm = null, completedArms = null, nowMs = Date.now() } = {}) {
  if (!commonDir || !/^[0-9a-f]{64}$/.test(String(gradedTreeHash || ''))) return null;
  return recordQuota(commonDir, (ledger) => {
    const sweeps = Array.isArray(ledger.sweeps) ? ledger.sweeps : [];
    const progress = ledger.sweepProgress && typeof ledger.sweepProgress === 'object' && !Array.isArray(ledger.sweepProgress)
      ? { ...ledger.sweepProgress }
      : {};
    const explicitCount = completedArms !== null && completedArms !== undefined ? Math.max(0, Math.trunc(Number(completedArms) || 0)) : null;
    if (explicitCount !== null && explicitCount >= SWEEP_MIN_ARMS) {
      return { ...ledger, sweeps: [...sweeps, { gradedTreeHash, at: nowMs, completedArms: explicitCount, ...(runId ? { runId } : {}) }] };
    }
    if (explicitCount === null && !arm) {
      // Legacy direct call with no arm/completedArms: still requires full 6-arm sweep semantics.
      return { ...ledger, sweeps: [...sweeps, { gradedTreeHash, at: nowMs, completedArms: SWEEP_MIN_ARMS, ...(runId ? { runId } : {}) }] };
    }
    const armKey = String(arm || runId || `arm-${nowMs}`);
    const prior = Array.isArray(progress[gradedTreeHash]) ? progress[gradedTreeHash] : [];
    const nextArms = prior.includes(armKey) ? prior : [...prior, armKey];
    progress[gradedTreeHash] = nextArms;
    if (nextArms.length >= SWEEP_MIN_ARMS) {
      return {
        ...ledger,
        sweepProgress: progress,
        sweeps: [...sweeps, { gradedTreeHash, at: nowMs, completedArms: nextArms.length, ...(runId ? { runId } : {}) }],
      };
    }
    return { ...ledger, sweepProgress: progress };
  }, nowMs);
}

/** Intake #133 M6 + Intake #150 P6: reconciles a booked run entry to billable-only calls (never booking 0-Opus phantoms). */
export function reconcileQuotaCalls(commonDir, { runId, actualBillableCalls = undefined, actualSpawnedCalls = 0, nowMs = Date.now() } = {}) {
  if (!commonDir || !runId) return null;
  const rawCount = actualBillableCalls !== undefined && actualBillableCalls !== null ? actualBillableCalls : actualSpawnedCalls;
  const actual = Math.max(0, Math.trunc(Number(rawCount) || 0));
  const res = recordQuota(commonDir, (ledger) => {
    let changed = false;
    const calls = ledger.calls.map((c) => {
      if (c && c.runId === runId) {
        changed = true;
        return { ...c, n: actual, reconciledAt: nowMs };
      }
      return c;
    });
    return changed ? { ...ledger, calls } : null;
  });
  MISSED_SPAWN_RUNS.delete(runId);
  clearSpawnDirtyMarker(commonDir, runId);
  return res;
}

/**
 * Intake #133 M3/M7: holds a head after a post-reserve failure. Legacy 2-arg call stamps bare headSha into failedHeads.
 * With opts, applies M3 24h stderr-only transient retry (1/arm, 2/head/24h) and (headSha, runnerTreeHash) keying (<=2 failed
 * hashes/head/24h; bare-head lock on 3rd or on 4th paid failure), or strict 1-strike when breakerRollbackPath is tripped.
 */
export function holdQuotaHead(commonDir, headSha, opts = null) {
  if (!headSha) return { tripped: false, bareLocked: false };
  if (!opts || typeof opts !== 'object') {
    recordQuota(commonDir, (ledger) => ({ ...ledger, failedHeads: [...ledger.failedHeads, headSha] }));
    return { tripped: true, bareLocked: true };
  }
  const { runnerHash = null, suite = 'wording', arm = 'cand', stderr = '', signal = null, code = null, spawnedCalls = null, authExpired = false, blockedPrompt = false, nowMs = Date.now(), breakerRollbackPath = null, breakerRollback = false, isNoKitControl = false } = opts;
  // Intake #171 C2 (NG #365): the --no-kit arm runs on no kit and so says nothing about the candidate head; a fault there
  // never locks the head. Only the caller's boolean decides: no arm label ever does, so a kit-armed run cannot borrow it.
  if (isNoKitControl === true) return { tripped: false, bareLocked: false, retryAllowed: false, exempt: 'no-kit-arm' };
  // Intake #150 P6 (NG #308): 0-spawn, blocked-prompt non-answers, and auth-expiry failures never strike holdQuotaHead.
  if (spawnedCalls === 0 || authExpired === true || blockedPrompt === true || isAuthExpiryError(stderr)) {
    return { tripped: false, bareLocked: false, retryAllowed: false, exempt: 'zero-spawn-or-auth-expiry' };
  }
  // R2-F2: a caller that passes breakerRollback (the hook-fault path) bare-locks the head, latch or no latch.
  let strictOneStrike = Boolean(breakerRollback);
  if (breakerRollbackPath) {
    const latch = inspectBreakerRollbackLatch(breakerRollbackPath);
    if (latch.hookFault) throw Object.assign(new Error(latch.error), { exitCode: 2, hookFault: true });
    strictOneStrike = strictOneStrike || latch.strictOneStrike;
  }
  const transient = !strictOneStrike && isStderrTransientError({ stderr, signal, code });
  let outcome = { tripped: true, bareLocked: false, retryAllowed: false };
  recordQuota(commonDir, (ledger) => {
    const recentRetries = (ledger.transientRetries || []).filter((t) => t && t.headSha === headSha && Number.isFinite(t.at) && t.at > nowMs - DAY && t.at <= nowMs);
    if (transient) {
      const armRetries = recentRetries.filter((t) => t.suite === suite && t.arm === arm).length;
      if (armRetries < 1 && recentRetries.length < 2) {
        outcome = { tripped: false, bareLocked: false, retryAllowed: true };
        return { ...ledger, transientRetries: [...(ledger.transientRetries || []), { headSha, suite, arm, at: nowMs }] };
      }
    }
    if (strictOneStrike || !runnerHash) {
      outcome = { tripped: true, bareLocked: true, retryAllowed: false };
      return { ...ledger, failedHeads: [...ledger.failedHeads, headSha] };
    }
    const nextRuns = [...(ledger.failedRuns || []), { headSha, runnerHash, suite, arm, at: nowMs, kind: 'strike' }];
    const recentForHead = nextRuns.filter((f) => f && f.headSha === headSha && Number.isFinite(f.at) && f.at > nowMs - DAY && f.at <= nowMs);
    const distinctHashes = new Set(recentForHead.map((f) => f.runnerHash).filter(Boolean));
    const bareLocked = distinctHashes.size >= 3 || recentForHead.length >= 4;
    outcome = { tripped: true, bareLocked, retryAllowed: false };
    return {
      ...ledger,
      failedRuns: nextRuns,
      failedHeads: bareLocked ? [...ledger.failedHeads, headSha] : ledger.failedHeads,
    };
  });
  return outcome;
}

/** Intake #133 M7: kit-recall-breaker-rollback.json latch (symlink/non-file -> exit 2 hookFault; tripped/corrupt -> strict 1-strike). */
export function inspectBreakerRollbackLatch(file) {
  const now = inspectBreakerRollbackLatchOne(file);
  const old = legacyLatchSibling(file);
  if (!old) return now;
  const prior = inspectBreakerRollbackLatchOne(old);
  if (prior.hookFault) return prior;
  if (now.hookFault) return now;
  return prior.strictOneStrike ? prior : now;
}

function inspectBreakerRollbackLatchOne(file) {
  const got = plainState(file);
  if (got.absent) return { strictOneStrike: false, tripped: false, exitCode: 0, hookFault: false };
  if (got.fault) return { strictOneStrike: true, tripped: null, exitCode: 2, hookFault: true, error: `recall breaker rollback latch: ${got.fault}` };
  if (Buffer.byteLength(got.text, 'utf8') > LATCH_MAX_BYTES || /[^\x09\x0a\x0d\x20-\x7e]/.test(got.text)) {
    return { strictOneStrike: true, tripped: true, exitCode: 0, hookFault: false, error: 'recall breaker rollback latch oversize or non-ASCII: strict 1-strike' };
  }
  let doc;
  try { doc = JSON.parse(got.text); } catch { return { strictOneStrike: true, tripped: true, exitCode: 0, hookFault: false, error: 'recall breaker rollback latch corrupt: strict 1-strike' }; }
  if (typeof doc?.tripped !== 'boolean') return { strictOneStrike: true, tripped: true, exitCode: 0, hookFault: false, error: 'recall breaker rollback latch invalid: strict 1-strike' };
  return { strictOneStrike: doc.tripped, tripped: doc.tripped, exitCode: 0, hookFault: false };
}

/** Intake #133 M7: local-TTY-only reset of <git-common>/kit-recall-breaker-rollback.json (and its legacy name). */
export function resetBreakerRollbackLatch({ commonDir, env = process.env, isTTY = false } = {}) {
  if (isTTY !== true) return { ok: false, detail: 'breaker latch reset requires a local TTY' };
  if (env.CI || env.GITHUB_ACTIONS) return { ok: false, detail: 'CI never resets the breaker latch' };
  const agent = agentMarkerIn(env);
  if (agent) return { ok: false, detail: `agent session (${agent}) never resets the breaker latch` };
  const file = path.join(commonDir, BREAKER_ROLLBACK_FILE);
  let existed = false;
  for (const target of [file, legacyLatchSibling(file)]) {
    const got = plainState(target);
    if (got.absent) continue;
    if (got.fault) return { ok: false, exitCode: 2, hookFault: true, detail: got.fault };
    fs.unlinkSync(target);
    existed = true;
  }
  return { ok: true, existed };
}

/** EVT-0418 P1: kit-evt-0418-recall-rollback.json latch (symlink/non-file -> exit 2 hookFault; tripped/corrupt -> C=1 serial). */
export function inspectRecallLicenceLatch(file) {
  const now = inspectRecallLicenceLatchOne(file);
  const old = legacyLatchSibling(file);
  if (!old) return now;
  const prior = inspectRecallLicenceLatchOne(old);
  if (prior.hookFault) return prior;
  if (now.hookFault) return now;
  return prior.forceSerial ? prior : now;
}

function inspectRecallLicenceLatchOne(file) {
  const got = plainState(file);
  if (got.absent) return { forceSerial: false, tripped: false, exitCode: 0, hookFault: false };
  if (got.fault) return { forceSerial: true, tripped: null, exitCode: 2, hookFault: true, error: `recall licence rollback latch: ${got.fault}` };
  if (Buffer.byteLength(got.text, 'utf8') > LATCH_MAX_BYTES || /[^\x09\x0a\x0d\x20-\x7e]/.test(got.text)) {
    return { forceSerial: true, tripped: true, exitCode: 0, hookFault: false, error: 'recall licence rollback latch oversize or non-ASCII: C=1 serial' };
  }
  let doc;
  try { doc = JSON.parse(got.text); } catch { return { forceSerial: true, tripped: true, exitCode: 0, hookFault: false, error: 'recall licence rollback latch corrupt: C=1 serial' }; }
  if (typeof doc?.tripped !== 'boolean') return { forceSerial: true, tripped: true, exitCode: 0, hookFault: false, error: 'recall licence rollback latch invalid: C=1 serial' };
  return { forceSerial: doc.tripped, tripped: doc.tripped, reason: doc.reason || '', at: doc.at || '', exitCode: 0, hookFault: false };
}

/** EVT-0418 P1: writes <git-common>/kit-evt-0418-recall-rollback.json atomically (wx tmp+rename, 0600, lstatSync, pure ASCII <= 4096 B). */
export function tripRecallLicenceLatch(commonDir, { reason = 'rollback_tripped', at = new Date().toISOString() } = {}) {
  const file = path.join(commonDir, RECALL_LICENCE_ROLLBACK_FILE);
  const got = plainState(file);
  if (got.fault) throw Object.assign(new Error(got.fault), { exitCode: 2, hookFault: true });
  const clean = (s, n) => String(s || '').replace(/[^\x20-\x7e]/g, '?').slice(0, n);
  const payload = `${JSON.stringify({ tripped: true, reason: clean(reason, 256), at: clean(at, 64) })}\n`;
  if (Buffer.byteLength(payload, 'utf8') > LATCH_MAX_BYTES) throw new Error('recall licence rollback latch payload exceeds 4096 bytes');
  const tmp = `${file}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
  try {
    fs.writeFileSync(tmp, payload, { flag: 'wx', mode: 0o600 });
    fs.renameSync(tmp, file);
  } catch (e) {
    try { fs.unlinkSync(tmp); } catch { /* ignore */ }
    throw e;
  }
  return { ok: true, file };
}

/** EVT-0418 P1: owner local-TTY-only reset of <git-common>/kit-evt-0418-recall-rollback.json and its legacy name (n=0). */
export function resetRecallLicenceLatch({ commonDir, env = process.env, isTTY = false } = {}) {
  if (isTTY !== true) return { ok: false, detail: 'recall licence latch reset requires a local TTY' };
  if (env.CI || env.GITHUB_ACTIONS) return { ok: false, detail: 'CI never resets the recall licence latch' };
  const agent = agentMarkerIn(env);
  if (agent) return { ok: false, detail: `agent session (${agent}) never resets the recall licence latch` };
  const file = path.join(commonDir, RECALL_LICENCE_ROLLBACK_FILE);
  let existed = false;
  for (const target of [file, legacyLatchSibling(file)]) {
    const got = plainState(target);
    if (got.absent) continue;
    if (got.fault) return { ok: false, exitCode: 2, hookFault: true, detail: got.fault };
    fs.unlinkSync(target);
    existed = true;
  }
  return { ok: true, existed, n: 0 };
}

/**
 * EVT-0416/0417/0418 P1: pre-reserve-only 15m 429 cooldown failover.
 * Pre-reserve (!booked && spawnedCalls === 0) sets 15m cooldown and permits 1x failover; post-book 429 is strike-1.
 */
export function handleRateLimit429({ provider, booked = false, spawnedCalls = 0, nowMs = Date.now(), cooldownState = {} } = {}) {
  if (!booked && Number(spawnedCalls) === 0) {
    const cooldownUntil = nowMs + COOLDOWN_MS;
    return {
      failoverAllowed: true,
      strikeOne: false,
      provider,
      cooldownUntil,
      cooldownState: { ...(cooldownState || {}), [provider]: cooldownUntil },
    };
  }
  return { failoverAllowed: false, strikeOne: true, provider, cooldownUntil: null, cooldownState: { ...(cooldownState || {}) } };
}

/** Reads kit.config.json recallNeutral.mode (fail-closed to 'shadow' on missing/corrupt; zero agent-writable latch). */
export function readRecallNeutralMode(kitDir = KIT) {
  try {
    const cfg = JSON.parse(fs.readFileSync(path.join(path.resolve(kitDir), 'kit.config.json'), 'utf8'));
    const mode = cfg?.recallNeutral?.mode;
    return mode === 'enforce' || mode === 'shadow' ? mode : 'shadow';
  } catch {
    return 'shadow';
  }
}

/** Reads kit.config.json recallShadow.mode (fail-closed to 'shadow' on missing/corrupt; zero agent-writable latch). */
export function readRecallShadowMode(kitDir = KIT) {
  try {
    const cfg = JSON.parse(fs.readFileSync(path.join(path.resolve(kitDir), 'kit.config.json'), 'utf8'));
    const mode = cfg?.recallShadow?.mode;
    return mode === 'enforce' || mode === 'shadow' ? mode : 'shadow';
  } catch {
    return 'shadow';
  }
}

/** Reads kit.config.json recallAuth.mode (rollback via recallAuth.mode="probe-file"; zero agent-writable latch). */
export function readRecallAuthMode(kitDir = KIT) {
  try {
    const cfg = JSON.parse(fs.readFileSync(path.join(path.resolve(kitDir), 'kit.config.json'), 'utf8'));
    const mode = cfg?.recallAuth?.mode;
    return ['shadow', 'enforce', 'probe-file', 'api'].includes(mode) ? mode : 'shadow';
  } catch {
    return 'shadow';
  }
}

/** Resolves and strictly validates effective recall transport ('cli' or 'https'; defaults to 'https' when authMode === 'api', or when authMode === 'enforce' with API/OIDC credentials). */
export function resolveEffectiveTransport({ authMode = 'shadow', transport = undefined, env = process.env } = {}) {
  const rawEnv = env?.KIT_RECALL_TRANSPORT;
  if (rawEnv !== undefined && rawEnv !== '' && rawEnv !== 'cli' && rawEnv !== 'https') {
    throw new Error(`KIT_RECALL_TRANSPORT "${String(rawEnv).slice(0, 40)}" is invalid: expected cli or https`);
  }
  if (transport !== undefined && transport !== 'cli' && transport !== 'https') {
    throw new Error(`transport "${String(transport).slice(0, 40)}" is invalid: expected cli or https`);
  }
  if (authMode === 'probe-file') return 'cli';
  const hasApiCreds = Boolean(env?.ANTHROPIC_API_KEY || env?.GEMINI_API_KEY || env?.OPENAI_API_KEY || env?.XAI_API_KEY || env?.KIT_RECALL_VAULT_PATH);
  const modeDefault = authMode === 'api' || (authMode === 'enforce' && hasApiCreds) ? 'https' : 'cli';
  const chosen = transport || (rawEnv !== undefined && rawEnv !== '' ? rawEnv : null) || modeDefault;
  if (chosen !== 'cli' && chosen !== 'https') {
    throw new Error(`effective transport "${String(chosen).slice(0, 40)}" is invalid: expected cli or https`);
  }
  return chosen;
}

/** Constrains HTTPS vendor failover order to ['anthropic'] under Opus default or rollback latches, else calibrated/anchored providers. */
export function resolveHttpsFailoverOrder({
  seat,
  autoDef = null,
  env = process.env,
  rollbackPath = null,
  licenceRollbackPath = null,
  baseRef = 'HEAD',
  cwd = KIT,
  vendors = Object.keys(PROVIDER_ADAPTERS),
} = {}) {
  let anthropicOnly = false;
  const latchFiles = [...new Set([].concat(rollbackPath ?? [], (env && env[ROLLBACK_ENV]) || []).filter((f) => typeof f === 'string' && f !== ''))];
  for (const latchFile of latchFiles) {
    const l1 = inspectRollbackLatch(latchFile);
    if (l1.hookFault) throw Object.assign(new Error(l1.error), { exitCode: 2, hookFault: true });
    anthropicOnly = anthropicOnly || l1.anthropicOnly;
  }
  let forceSerial = false;
  if (licenceRollbackPath) {
    const l2 = inspectRecallLicenceLatch(licenceRollbackPath);
    if (l2.hookFault) throw Object.assign(new Error(l2.error), { exitCode: 2, hookFault: true });
    forceSerial = l2.forceSerial;
  }
  if (anthropicOnly || forceSerial) return ['anthropic'];
  const explicitSeat = Boolean(env?.KIT_GATE_PROVIDER || env?.KIT_GATE_MODEL);
  const hasKitConfig = fs.existsSync(path.join(path.resolve(cwd), 'kit.config.json'));
  const neutralMode = hasKitConfig ? readRecallNeutralMode(cwd) : 'enforce';
  const opusDefault = (autoDef && autoDef.autoDefault === false) || (!explicitSeat && !(autoDef && autoDef.autoDefault === true));
  if (opusDefault || (neutralMode !== 'enforce' && !explicitSeat)) return ['anthropic'];
  const primary = seat?.provider || 'anthropic';
  const loaded = loadGateAnchors(baseRef, { cwd });
  const anchored = new Set();
  if (loaded.ok) {
    for (const a of loaded.anchors) {
      const got = resolveGateSeat({ provider: a?.provider, model: a?.model, effort: a?.reasoningOption, env: {} });
      if (got.ok && a.seatHash === got.seat.seatHash && a.k >= 3) anchored.add(got.seat.provider);
    }
  }
  const allowed = Array.isArray(vendors) ? vendors : Object.keys(PROVIDER_ADAPTERS);
  const extras = allowed.filter((v) => v !== primary && anchored.has(v));
  return [primary, ...extras];
}

/** Records a 15-minute 429 vendor cooldown in kit-recall-quota.json under the shared quota lock. */
export function recordVendorCooldown(commonDir, provider, nowMs = Date.now()) {
  const until = nowMs + COOLDOWN_MS;
  recordQuota(commonDir, (ledger) => {
    const prev = ledger.cooldowns && typeof ledger.cooldowns === 'object' && !Array.isArray(ledger.cooldowns) ? ledger.cooldowns : {};
    const active = Object.fromEntries(Object.entries(prev).filter(([, t]) => Number.isFinite(t) && t > nowMs));
    return { ...ledger, cooldowns: { ...active, [provider]: until } };
  }, nowMs);
  return { provider, cooldownUntil: until };
}

/** Reads active (unexpired) vendor 429 cooldowns from kit-recall-quota.json. */
export function readVendorCooldowns(commonDir, nowMs = Date.now()) {
  const q = readQuota(commonDir);
  if (!q.ok) throw Object.assign(new Error(`the shared quota ledger: ${q.error}`), { exitCode: q.exitCode, hookFault: q.hookFault });
  const raw = q.ledger.cooldowns && typeof q.ledger.cooldowns === 'object' && !Array.isArray(q.ledger.cooldowns) ? q.ledger.cooldowns : {};
  return Object.fromEntries(Object.entries(raw).filter(([, t]) => Number.isFinite(t) && t > nowMs));
}

/** Mechanical build-stage emit for recall (hook #10): never throws, skipped in CI/test/KIT_NO_DASHBOARD=1. */
export async function emitRecallBuildStage(commonDir, { buildKey = 'recall', stage = 'recall', head = '', detail = '', env = process.env } = {}) {
  try {
    if (env.CI || env.GITHUB_ACTIONS || env.NODE_TEST_CONTEXT || env.KIT_NO_DASHBOARD === '1') {
      return { ok: false, skipped: true };
    }
    const evLog = await import('../user/kit-tools/event-log.mjs');
    const cleanBuild = String(buildKey || 'recall').replace(/[^A-Za-z0-9._-]/g, '-').slice(0, 64) || 'recall';
    const row = {
      kind: 'build-stage',
      buildKey: cleanBuild,
      build: cleanBuild,
      stage: String(stage || 'recall').replace(/[^\x20-\x7e]/g, '?').slice(0, 32),
      src: 'lead',
      ...(head && /^[0-9a-f]{7,40}$/i.test(head) ? { head: head.slice(0, 40) } : {}),
      ...(detail ? { msg: String(detail).replace(/[^\x20-\x7e]/g, '?').slice(0, 140) } : {}),
    };
    return evLog.appendEventBestEffort(commonDir, row, { env });
  } catch {
    return { ok: false, skipped: false };
  }
}

function appendOrderShadowRow(commonDir, opts = {}) {
  try {
    return writeOrderShadowRow(commonDir, opts);
  } catch (e) {
    return { ok: false, exitCode: 2, hookFault: true, error: `${RECALL_ORDER_SHADOW} could not be written (${(e && e.code) || 'error'})` };
  }
}

function writeOrderShadowRow(commonDir, { build = 'local', head = '', ciGreenAtRecall = false, canary = false } = {}) {
  const shadowDir = path.join(commonDir, 'shadow');
  const file = path.join(shadowDir, RECALL_ORDER_SHADOW);
  if (!ensurePlainShadowDir(shadowDir)) return { ok: false, exitCode: 2, hookFault: true, error: 'shadow dir is not a plain directory' };
  let st = null;
  try { st = fs.lstatSync(file, { bigint: true }); } catch (e) {
    if (!e || e.code !== 'ENOENT') return { ok: false, exitCode: 2, hookFault: true, error: `order shadow stat failed (${e?.code || 'error'})` };
  }
  let linked = Boolean(st && st.isSymbolicLink());
  if (st && !linked) { try { fs.readlinkSync(file); linked = true; } catch { /* not a link */ } }
  if (st && (linked || !st.isFile() || st.nlink !== 1n)) {
    return { ok: false, exitCode: 2, hookFault: true, error: `${RECALL_ORDER_SHADOW} is a symlink, junction, non-file, or hard-linked` };
  }
  const clean = (s, n) => String(s ?? '').replace(/[^\x20-\x7e]/g, '?').slice(0, n);
  const body = {
    id: `ord-${crypto.randomBytes(4).toString('hex')}`,
    at: new Date().toISOString(),
    build: clean(build, 32),
    head: clean(head, 12),
    order: 'ci-first',
    ciGreenAtRecall: Boolean(ciGreenAtRecall),
    recallRuns: ciGreenAtRecall ? 1 : 0,
    wastedMin: 0,
    lint: ciGreenAtRecall ? 'pass' : 'fail',
    canary: Boolean(canary),
    hookFault: false,
  };
  const canon = {};
  for (const k of Object.keys(body).sort()) canon[k] = body[k];
  const rowSha256 = crypto.createHash('sha256').update(JSON.stringify(canon)).digest('hex');
  const line = JSON.stringify({ ...body, rowSha256 });
  if (Buffer.byteLength(line, 'utf8') > 400 || /[^\x20-\x7e]/.test(line)) {
    return { ok: false, exitCode: 2, hookFault: true, error: `${RECALL_ORDER_SHADOW} row exceeds 400 B or is non-ASCII` };
  }
  const nof = fs.constants.O_NOFOLLOW || 0;
  const flags = st
    ? (fs.constants.O_APPEND | fs.constants.O_WRONLY | nof)
    : (fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_APPEND | fs.constants.O_WRONLY | nof);
  const fd = fs.openSync(file, flags, 0o600);
  try {
    const fst = fs.fstatSync(fd, { bigint: true });
    if (!fst.isFile() || fst.nlink !== 1n) return { ok: false, exitCode: 2, hookFault: true, error: `${RECALL_ORDER_SHADOW} fstat failed` };
    if (st && (fst.dev !== st.dev || fst.ino !== st.ino)) return { ok: false, exitCode: 2, hookFault: true, error: `${RECALL_ORDER_SHADOW} changed between stat and open` };
    if (!st) {
      const post = fs.lstatSync(file, { bigint: true });
      if (post.isSymbolicLink() || post.dev !== fst.dev || post.ino !== fst.ino) return { ok: false, exitCode: 2, hookFault: true, error: `${RECALL_ORDER_SHADOW} changed between create and open` };
    }
    fs.writeSync(fd, `${line}\n`, undefined, 'utf8');
  } finally {
    fs.closeSync(fd);
  }
  return { ok: true, file };
}

// The cache row is bound to its own four fields: a hand-written or edited file, or a row written before ciTreeHash existed,
// does not match and is never trusted (#210 R2).
function ciGreenRowSha(doc) {
  return crypto.createHash('sha256').update(JSON.stringify({ at: doc.at, ciTreeHash: doc.ciTreeHash ?? null, gradedTreeHash: doc.gradedTreeHash, headSha: doc.headSha })).digest('hex');
}

/**
 * #210 R2: the hash of the whole tree CI ran on: SHA-256 of "ci-tree-v1\0" and, for every file in path order,
 * "<mode> <type> <oid>\0<path>\0", less docs/**\/*.md outside docs/builds (a prose edit costs one CI wait, never a false
 * green). VERSION and docs/builds/** are in it. gradedTreeHash() and BEHAVE_GRADED_TREE are untouched. Fails closed like it:
 * a ref git cannot resolve or an entry it cannot read is an error, never a hash.
 *
 * Args:
 *     ref: a commit-ish
 *     opts: { cwd } the repository folder; the process's own by default
 *
 * Returns:
 *     the 64-character hex hash
 */
export function ciTreeHash(ref, { cwd } = {}) {
  const name = String(ref ?? '');
  if (name === '' || name.startsWith('-')) throw new Error(`ci tree: ${JSON.stringify(name.slice(0, 40))} is no commit name`);
  const git = (...a) => spawnSync('git', ['--no-replace-objects', ...a], { encoding: 'buffer', maxBuffer: 1 << 30, cwd });
  const resolved = git('rev-parse', '--verify', '--quiet', '--end-of-options', `${name}^{tree}`);
  const tree = resolved.stdout ? resolved.stdout.toString('utf8').trim() : '';
  if (resolved.status !== 0 || !/^[0-9a-f]{40,64}$/.test(tree)) throw new Error(`ci tree: git cannot resolve ${JSON.stringify(name.slice(0, 40))} to a tree`);
  const listed = git('ls-tree', '-r', '-z', '--full-tree', tree);
  if (listed.status !== 0) throw new Error(`ci tree: git ls-tree failed with ${listed.status}`);
  const lines = [];
  for (const raw of listed.stdout.toString('utf8').split('\0')) {
    if (raw === '') continue;
    const m = /^(\d{6}) (blob|commit|tree) ([0-9a-f]{40,64})\t([\s\S]+)$/.exec(raw);
    if (!m) throw new Error('ci tree: git ls-tree gave an entry that cannot be read');
    if (/^docs\/(?!builds\/).*\.md$/.test(m[4])) continue;
    lines.push({ rel: m[4], line: `${m[1]} ${m[2]} ${m[3]}\0${m[4]}\0` });
  }
  if (!lines.length) throw new Error('ci tree: the tree holds no file');
  lines.sort((a, b) => Buffer.compare(Buffer.from(a.rel), Buffer.from(b.rel)));
  return crypto.createHash('sha256').update(`ci-tree-v1\0${lines.map((e) => e.line).join('')}`).digest('hex');
}

function readCiGreenCache(commonDir) {
  if (!commonDir) return { ok: true, doc: null, hookFault: false };
  const file = path.join(commonDir, CI_GREEN_CACHE_FILE);
  let st;
  try {
    st = fs.lstatSync(file, { bigint: true });
  } catch (e) {
    if (e && e.code === 'ENOENT') return { ok: true, doc: null, hookFault: false };
    return { ok: false, doc: null, exitCode: 2, hookFault: true, error: `${CI_GREEN_CACHE_FILE} cannot be read` };
  }
  let linked = st.isSymbolicLink();
  if (!linked) { try { fs.readlinkSync(file); linked = true; } catch { /* plain file */ } }
  if (linked || !st.isFile() || st.nlink !== 1n || Number(st.size) > LATCH_MAX_BYTES) {
    return { ok: false, doc: null, exitCode: 2, hookFault: true, error: `${CI_GREEN_CACHE_FILE} is a link, non-file, hard-linked, or oversize` };
  }
  try {
    const doc = JSON.parse(fs.readFileSync(file, 'utf8'));
    const bound = doc && typeof doc === 'object' && typeof doc.rowSha256 === 'string' && doc.rowSha256 === ciGreenRowSha(doc);
    return { ok: true, doc: bound ? doc : null, hookFault: false };
  } catch {
    return { ok: true, doc: null, hookFault: false };
  }
}

function writeCiGreenCache(commonDir, { gradedTreeHash, ciTreeHash, headSha, nowMs }) {
  if (!commonDir || !/^[0-9a-f]{64}$/.test(String(gradedTreeHash || '')) || !/^[0-9a-f]{64}$/.test(String(ciTreeHash || ''))) return;
  const file = path.join(commonDir, CI_GREEN_CACHE_FILE);
  const existing = readCiGreenCache(commonDir);
  if (existing.hookFault) throw Object.assign(new Error(existing.error), { exitCode: 2, hookFault: true });
  const row = { gradedTreeHash, ciTreeHash, headSha, at: nowMs };
  const payload = `${JSON.stringify({ ...row, rowSha256: ciGreenRowSha(row) })}\n`;
  const tmp = `${file}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
  try {
    fs.writeFileSync(tmp, payload, { flag: 'wx', mode: 0o600 });
    fs.renameSync(tmp, file);
  } catch (e) {
    try { fs.unlinkSync(tmp); } catch { /* ignore */ }
    throw e;
  }
}

/**
 * Intake #184 (NG-C): the environment of the one gh spawn. The runner holds the host's gh login folder as KIT_GH_CONFIG_DIR
 * (recall-arms sets it for an isolated-home arm); only here does it become GH_CONFIG_DIR, and it is gone from the copy gh
 * does not need. scrubRecallEnv takes both names out of every model session.
 *
 * Args:
 *     env: the environment to copy; never changed
 *
 * Returns:
 *     a copy with GH_CONFIG_DIR set from KIT_GH_CONFIG_DIR when that names a folder, and KIT_GH_CONFIG_DIR removed
 */
export function ghSpawnEnv(env = process.env) {
  const out = { ...env };
  const dir = typeof out.KIT_GH_CONFIG_DIR === 'string' ? out.KIT_GH_CONFIG_DIR.trim() : '';
  delete out.KIT_GH_CONFIG_DIR;
  if (dir) out.GH_CONFIG_DIR = dir;
  return out;
}

/**
 * Runtime C1 guard: refuses recall start while head CI is not green, recording ciGreenAtRecall
 * into <commonDir>/shadow/shadow-evt-0445-order-flip.jsonl (lstatSync nlink===1, <=400 B pure ASCII).
 * Intake #150 P3: keys green CI cache on gradedTreeHash (<=24h) so doc-only U4 headSha bumps
 * overlap candidate recall without redundant CI wait, while any gradedTreeHash change fails closed.
 * #210 R2: the reuse also binds ciTreeHash (the whole tree incl. VERSION and docs/builds/**), so an edit outside the graded
 * files (a test-check script, VERSION) never rides a cached green. #215 Track B: readOnly: true reads the cache and never
 * writes the cache or the order shadow row.
 */
export function checkHeadCiGreenForRecall({
  headSha = '',
  gradedTreeHash = null,
  ciTreeHash: ciTree = null,
  cwd = KIT,
  commonDir = null,
  readOnly = false,
  run = null,
  ciStatus = null,
  env = process.env,
  build = 'local',
  canary = false,
  recordShadow = false,
  nowMs = Date.now(),
} = {}) {
  if (!isHeadSha(headSha)) {
    return { ok: false, ciGreenAtRecall: false, code: 'BAD_HEAD', exitCode: 1, hookFault: false, error: 'Refused (C1): recall headSha is not a valid commit sha' };
  }
  let green = false;
  let reusedGreenTree = false;
  let detail = 'head CI is not green';
  // A check that finished red is an answer, not a gap: the cached green tree never overrides it.
  const RED_CONCLUSIONS = new Set(['failure', 'cancelled', 'timed_out']);
  let explicitRed = false;
  if (ciStatus && typeof ciStatus === 'object') {
    green = ciStatus.green === true;
    explicitRed = RED_CONCLUSIONS.has(String(ciStatus.conclusion || '').toLowerCase());
    detail = ciStatus.conclusion ? `head CI conclusion=${ciStatus.conclusion}` : detail;
  } else {
    const exec = typeof run === 'function' ? run : ((cmd, args, opts) => spawnSync(cmd, args, { encoding: 'utf8', timeout: 15000, windowsHide: true, ...opts }));
    const r = exec('gh', ['api', `repos/{owner}/{repo}/commits/${headSha}/check-runs?per_page=100`, '--paginate', '--slurp'], { cwd, env: ghSpawnEnv(env) });
    if (r && r.status === 0 && r.stdout) {
      try {
        const doc = JSON.parse(r.stdout);
        const allRuns = Array.isArray(doc)
          ? doc.flatMap((page) => (Array.isArray(page?.check_runs) ? page.check_runs : []))
          : (Array.isArray(doc?.check_runs) ? doc.check_runs : []);
        // Deduplicate by check name, keeping the latest run (so superseded/cancelled runs do not mask a newer success).
        const latestByName = new Map();
        for (const x of allRuns) {
          if (!x || !x.name) continue;
          const prev = latestByName.get(x.name);
          if (!prev || Number(x.id || 0) >= Number(prev.id || 0)) latestByName.set(x.name, x);
        }
        // Exclude human-signoff check(s) that wait for the post-recall owner-approved PR label (never early signoff).
        const HUMAN_SIGNOFF_CHECKS = new Set(['owner label for protected ' + 'paths']);
        const runs = [...latestByName.values()].filter((x) => !HUMAN_SIGNOFF_CHECKS.has(String(x.name || '').trim().toLowerCase()));
        const completed = runs.filter((x) => x && x.status === 'completed');
        const hasKitTestsSuccess = completed.some((x) => /kit-tests/i.test(String(x.name || '')) && x.conclusion === 'success');
        const anyBad = runs.some((x) => x && (x.status !== 'completed' || (x.conclusion !== 'success' && x.conclusion !== 'skipped' && x.conclusion !== 'neutral')));
        green = hasKitTestsSuccess && !anyBad;
        explicitRed = runs.some((x) => x && RED_CONCLUSIONS.has(String(x.conclusion || '').toLowerCase()));
        if (!green) detail = `head CI checks not green for ${headSha.slice(0, 7)}`;
      } catch {
        green = false;
        detail = 'unable to parse GitHub check-runs JSON';
      }
    } else {
      green = false;
      detail = `unable to verify head CI for ${headSha.slice(0, 7)}`;
    }
  }
  const hasTreeHash = typeof gradedTreeHash === 'string' && /^[0-9a-f]{64}$/.test(gradedTreeHash) && typeof ciTree === 'string' && /^[0-9a-f]{64}$/.test(ciTree);
  if (green && hasTreeHash && commonDir && !readOnly) {
    try {
      writeCiGreenCache(commonDir, { gradedTreeHash, ciTreeHash: ciTree, headSha, nowMs });
    } catch (e) {
      if (e && e.hookFault) return { ok: false, ciGreenAtRecall: false, code: 'CI_CACHE_FAULT', exitCode: 2, hookFault: true, error: e.message };
    }
  } else if (!green && !explicitRed && hasTreeHash && commonDir) {
    const cached = readCiGreenCache(commonDir);
    if (cached.hookFault) {
      return { ok: false, ciGreenAtRecall: false, code: 'CI_CACHE_FAULT', exitCode: 2, hookFault: true, error: cached.error };
    }
    const age = cached.doc ? nowMs - Number(cached.doc.at) : NaN;
    if (cached.doc && cached.doc.gradedTreeHash === gradedTreeHash && cached.doc.ciTreeHash === ciTree && Number.isFinite(age) && age >= 0 && age <= DAY) {
      green = true;
      reusedGreenTree = true;
    }
  }
  const shouldLog = Boolean(commonDir) && !readOnly && (recordShadow || !(env.CI || env.GITHUB_ACTIONS));
  if (shouldLog) {
    const logged = appendOrderShadowRow(commonDir, { build, head: headSha.slice(0, 12), ciGreenAtRecall: green, canary });
    if (!logged.ok) return { ok: false, ciGreenAtRecall: green, code: 'SHADOW_FAULT', exitCode: logged.exitCode, hookFault: logged.hookFault, error: logged.error };
  }
  if (!green) {
    return {
      ok: false,
      ciGreenAtRecall: false,
      reusedGreenTree: false,
      code: 'CI_NOT_GREEN',
      exitCode: 1,
      hookFault: false,
      error: `Refused (C1): ${detail}; wait for full draft PR CI green before starting recall.`,
    };
  }
  return { ok: true, ciGreenAtRecall: true, reusedGreenTree, ...(reusedGreenTree ? { matchedGradedTreeHash: gradedTreeHash, matchedCiTreeHash: ciTree } : {}), code: null, exitCode: 0, hookFault: false };
}

/**
 * EVT-0416/0418 P1: calibrated R>=3 auto-default seat selection gated by shadow-evt-0418-recall-licence soak.
 * Opus stays default until soakPassed === true and both rollback latches are clear.
 */
export function resolveAutoDefaultSeat({
  baseRef = 'HEAD',
  cwd = KIT,
  env = process.env,
  rollbackPath = null,
  licenceRollbackPath = null,
  soakPassed = false,
  authCheck = null,
  cooldownState = {},
  nowMs = Date.now(),
} = {}) {
  let anthropicOnly = false;
  let forceSerial = false;
  // R2-F3: the same latch set resolveGateSeat reads: the git-common latch and the KIT_RECALL_PROVIDER_ROLLBACK_FILE one.
  const latchFiles = [...new Set([].concat(rollbackPath ?? [], (env && env[ROLLBACK_ENV]) || []).filter((f) => typeof f === 'string' && f !== ''))];
  for (const latchFile of latchFiles) {
    const l1 = inspectRollbackLatch(latchFile);
    if (l1.hookFault) return { ok: false, code: 'LATCH_FAULT', exitCode: 2, hookFault: true, error: l1.error };
    anthropicOnly = anthropicOnly || l1.anthropicOnly;
  }
  if (licenceRollbackPath) {
    const l2 = inspectRecallLicenceLatch(licenceRollbackPath);
    if (l2.hookFault) return { ok: false, code: 'LATCH_FAULT', exitCode: 2, hookFault: true, error: l2.error };
    forceSerial = l2.forceSerial;
  }
  const authOk = (p) => (typeof authCheck === 'function' ? Boolean(authCheck(p)?.ok) : true);
  if (forceSerial || anthropicOnly || !soakPassed) {
    if (!authOk('anthropic')) {
      return { ok: false, code: 'PREFLIGHT_AUTH', exitCode: PREFLIGHT_EXIT_CODE, hookFault: false, error: 'anthropic auth unavailable under Opus default/rollback' };
    }
    const baseSeat = resolveGateSeat({ provider: 'anthropic', env: {} });
    // R15-F2: Opus stays C=1 until the soak passes, so --resume checkpoints (serial path only) are kept.
    return { ok: true, seat: baseSeat.seat, concurrency: forceSerial || !soakPassed ? 1 : POOL_CONCURRENCY_DEFAULT, autoDefault: false };
  }
  const loaded = loadGateAnchors(baseRef, { cwd });
  if (!loaded.ok) {
    return { ok: false, code: 'ANCHORS_INVALID', exitCode: 1, hookFault: false, error: loaded.errors.join('; ') };
  }
  const cool = cooldownState && typeof cooldownState === 'object' ? cooldownState : {};
  for (const spec of AUTO_DEFAULT_ORDER) {
    const [model, effort] = spec.split('@');
    const resolved = resolveGateSeat({ model, effort, env: {} });
    if (!resolved.ok) continue;
    const anchored = loaded.anchors.some((a) => a.model === resolved.seat.model && a.seatHash === resolved.seat.seatHash && a.k >= 3);
    if (!anchored) continue;
    const until = Number(cool[resolved.seat.provider] || 0);
    if (until > nowMs) continue;
    if (!authOk(resolved.seat.provider)) continue;
    return { ok: true, seat: resolved.seat, concurrency: POOL_CONCURRENCY_DEFAULT, autoDefault: true };
  }
  return { ok: false, code: 'PREFLIGHT_AUTH', exitCode: PREFLIGHT_EXIT_CODE, hookFault: false, error: 'all calibrated R>=3 providers are in 15m cooldown or unauthenticated' };
}

/**
 * The SPOF-01 rollback latch: absent or untripped runs every provider; tripped or corrupt holds the gate to anthropic; a
 * link or a folder at its name is a hook fault (exit 2).
 *
 * Args:
 *     file: the latch's path
 *
 * Returns:
 *     { anthropicOnly, tripped, exitCode, hookFault, error }
 */
export function inspectRollbackLatch(file) {
  const got = plainState(file);
  if (got.absent) return { anthropicOnly: false, tripped: false, exitCode: 0, hookFault: false };
  if (got.fault) return { anthropicOnly: true, tripped: null, exitCode: 2, hookFault: true, error: `the recall provider rollback latch: ${got.fault}` };
  let doc;
  try { doc = JSON.parse(got.text); } catch { return { anthropicOnly: true, tripped: null, exitCode: 0, hookFault: false, error: 'the latch is corrupt: anthropic only' }; }
  if (typeof doc?.tripped !== 'boolean') return { anthropicOnly: true, tripped: null, exitCode: 0, hookFault: false, error: 'the latch has no tripped flag: anthropic only' };
  return { anthropicOnly: doc.tripped, tripped: doc.tripped, exitCode: 0, hookFault: false };
}

// A cues file's list, or why it holds none that can be counted.
function parseCues(text) {
  let parsed;
  try { parsed = JSON.parse(text); } catch (e) { return { ok: false, error: `not JSON: ${e.message}` }; }
  if (!Array.isArray(parsed?.cues)) return { ok: false, error: 'it holds no "cues" list' };
  return { ok: true, count: parsed.cues.length, cues: parsed.cues };
}

/** The rule cues of a file: { ok: true, count, cues }, or { ok: false, error } when it is missing or cannot be read. */
export function readCues(file) {
  let text;
  try { text = fs.readFileSync(file, 'utf8'); } catch (e) { return { ok: false, error: `cannot read ${file}: ${e.code || e.message}` }; }
  return parseCues(text);
}

/**
 * A session's environment with no stray API key: claude -p bills a key it finds over the owner's login, and says
 * nothing. The control keeps its environment, and the owner keeps a key with KIT_ALLOW_API_KEY_BILLING=1.
 *
 * Args:
 *     env: the environment to copy; never changed
 *     opts: { noKit } - the control run
 *
 * Returns:
 *     { env, auth, stripped }: the copy, where the sessions' sign-in comes from, and the names taken out
 */
export function scrubRecallEnv(env = process.env, { noKit = false, provider = 'anthropic', agyHome = null } = {}) {
  // Intake #189: an unknown provider is a loud fault, never a silent fall back to the anthropic key list.
  if (!Object.hasOwn(PROVIDER_ADAPTERS, provider)) {
    throw new Error(`scrubRecallEnv: provider ${JSON.stringify(String(provider).slice(0, 40))} is not one of ${Object.keys(PROVIDER_ADAPTERS).join(', ')}`);
  }
  const copy = { ...env };
  const stripped = [];
  // R2-c: always scrub ANTIGRAVITY_*, AGY_* (keeping AGY_CLI_DISABLE_AUTO_UPDATE=true and opt-in AGY_CLI_FORCE_FILE_TOKEN_STORAGE
  // on Google), GEMINI_HOME, GEMINI_CLI_HOME, and CLOUDSDK_* (except CI ADC auth) even on direct/noKit runs.
  const ciGoogleAdc = provider === 'google' && Boolean(copy.GITHUB_ACTIONS) && copy.AGY_ADC_AUTH === '1';
  const rawForceFile = Object.entries(copy).find(([k]) => k.toUpperCase() === 'AGY_CLI_FORCE_FILE_TOKEN_STORAGE')?.[1];
  const effectiveAgyHome = agyHome || (copy.KIT_AGY_HOME && String(copy.KIT_AGY_HOME).trim()) || null;
  const hasAgyFileAuth = provider === 'google' && Boolean(effectiveAgyHome) && agyAuthFiles(effectiveAgyHome).length > 0;
  const keepForceFile = provider === 'google'
    && (hasAgyFileAuth || ['1', 'true'].includes(String(rawForceFile || '').trim().toLowerCase()));
  const alwaysDropExact = new Set([
    'GEMINI_HOME',
    'GEMINI_CLI_HOME',
    'KIT_AGY_HOME',
    // Intake #184 (NG-C): the host's gh login folder never reaches a model session, the control included. recall.mjs gives it
    // to the gh spawn alone (ghSpawnEnv).
    'GH_CONFIG_DIR',
    'KIT_GH_CONFIG_DIR',
    ...(provider === 'google' ? ['CLAUDE_CODE_OAUTH_TOKEN', 'CLAUDE_CONFIG_DIR', 'KIT_CLAUDE_HOME'] : []),
  ]);
  for (const k of Object.keys(copy)) {
    const up = k.toUpperCase();
    if (provider === 'google' && up === 'AGY_CLI_DISABLE_AUTO_UPDATE') continue;
    if (keepForceFile && up === 'AGY_CLI_FORCE_FILE_TOKEN_STORAGE') continue;
    const isGoogleScrub = up.startsWith('ANTIGRAVITY_')
      || up.startsWith('AGY_')
      || (!ciGoogleAdc && up.startsWith('CLOUDSDK_'))
      || alwaysDropExact.has(up);
    if (isGoogleScrub) {
      delete copy[k];
      stripped.push(k);
    }
  }
  if (provider === 'google') {
    for (const k of Object.keys(copy)) {
      const up = k.toUpperCase();
      if (up === 'AGY_CLI_DISABLE_AUTO_UPDATE' || up === 'AGY_CLI_FORCE_FILE_TOKEN_STORAGE') delete copy[k];
    }
    copy.AGY_CLI_DISABLE_AUTO_UPDATE = 'true';
    if (keepForceFile) copy.AGY_CLI_FORCE_FILE_TOKEN_STORAGE = 'true';
  }
  if (noKit) return { env: copy, auth: 'control', stripped };
  // U5: each vendor's CLI bills its own key names the same way, so a seat drops its own vendor's. Intake #189: another
  // vendor's key never reaches the seat either; the billing opt-in keeps the seat's own keys alone.
  const ownKeyVars = PROVIDER_ADAPTERS[provider].keyVars;
  const billingOptIn = env.KIT_ALLOW_API_KEY_BILLING === '1';
  const foreignKeyVars = Object.values(PROVIDER_ADAPTERS).flatMap((a) => a.keyVars).filter((v) => !ownKeyVars.includes(v));
  // Windows reads a variable name in any case, so every spelling goes.
  const foreignStripped = Object.keys(copy).filter((k) => foreignKeyVars.includes(k.toUpperCase()));
  for (const k of foreignStripped) { delete copy[k]; stripped.push(k); }
  if (billingOptIn) return { env: copy, auth: 'api-key', stripped };
  const keyStripped = Object.keys(copy).filter((k) => ownKeyVars.includes(k.toUpperCase()));
  for (const k of keyStripped) { delete copy[k]; stripped.push(k); }
  return { env: copy, auth: keyStripped.length || copy.CLAUDE_CODE_OAUTH_TOKEN ? 'oauth' : 'unknown', stripped };
}

/** The version a keys or brief file is on, from its "Current version: v<n>" line. */
export function currentVersion(text) {
  const m = text.match(/^Current version: v(\d+)$/m);
  if (!m) throw new Error('no "Current version: v<n>" line');
  return Number(m[1]);
}

/** One version's text: everything after its "<!-- recall v<n> -->" line, up to the next version's. */
export function versionText(text, version) {
  const parts = text.split(/^<!-- recall v(\d+) -->\n/m);
  const at = parts.findIndex((p, i) => i % 2 === 1 && Number(p) === version);
  if (at < 0) throw new Error(`no recall v${version} in the questions`);
  return parts[at + 1];
}

export function questions(text, version) {
  return versionText(text, version).split('\n')
    .map((l) => l.match(/^\| (\d+) \| (.+?) \| (.+?) \|$/))
    .filter(Boolean)
    .map((m) => ({ n: Number(m[1]), q: m[2], key: m[3] }));
}

const passLine = (text, version) => versionText(text, version).match(/\bPass: median (\d+) of (\d+)\./);

/** How many questions a version says it has, from its "Pass: median <n> of <m>." line, so a lost row is still caught. */
export function questionCount(text, version) {
  const m = passLine(text, version);
  if (!m) throw new Error(`recall v${version} has no "Pass: median <n> of <m>." line`);
  return Number(m[2]);
}

/** The median a version must reach, or null for frozen keys that have no Pass line. */
export function passBar(text, version) {
  const m = passLine(text, version);
  return m ? Number(m[1]) : null;
}

const readJson = (file) => { try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return null; } };

/**
 * What a run's answers can draw on: the kit in the project, the kit in the Claude folder, and approve.mjs.
 *
 * Args:
 *     ctx: { projectDir, home }
 *
 * Returns:
 *     { project, user, userRelease, approve }
 */
export function installFacts({ projectDir, home, osHome = os.homedir() }) {
  const stamp = readJson(path.join(projectDir, '.kit', 'kit-version.json'));
  const user = readJson(path.join(home, 'kit-install.json'));
  // A throwaway run still loads ~/.claude/CLAUDE.md as a parent folder's file (R2): its version is recorded too.
  const real = isThrowaway(home, osHome) ? readJson(path.join(osHome, '.claude', 'kit-install.json')) : undefined;
  const global = real === undefined ? undefined : !real ? 'none' : `${real.version} (${real.describe})`;
  return {
    ...(global === undefined ? {} : { global }),
    project: !stamp ? 'none' : stamp.release === false ? `${stamp.version} (unreleased ${stamp.describe})` : stamp.version,
    user: !user ? 'none' : user.release === false ? `${user.version} (unreleased ${user.describe})` : `${user.version} (${user.describe})`,
    userRelease: !!user && user.release === true,
    approve: fs.existsSync(path.join(home, 'skills', 'pre-pr-sweep', 'approve.mjs')),
  };
}

/** The run's arguments, or a refusal. The old "<folder> <label>" call fails here: a label is one plain word. */
export function parseRunArgs(argv) {
  const usage = 'usage: node scripts/recall.mjs <label> [kit folder] [--only <n,...>] [--resume] [--out-dir <dir>] [--concurrency <1..8>] [--allow-senior-probe] [--preflight-only] [--kit <dir>] | <label> --no-kit';
  const list = [...argv];
  // --allow-senior-probe (Pillar 5): a probe run on a senior seat, counted against the shared day cap like any run.
  const takeFlag = (flag) => {
    const i = list.indexOf(flag);
    if (i < 0) return false;
    list.splice(i, 1);
    return true;
  };
  const takeValue = (flag) => {
    const i = list.indexOf(flag);
    if (i < 0) return undefined;
    const v = list[i + 1];
    if (v === undefined || v.startsWith('--')) throw new Error(usage);
    list.splice(i, 2);
    return v;
  };
  const allowSeniorProbe = takeFlag('--allow-senior-probe');
  const preflightOnly = takeFlag('--preflight-only');
  const kitFlag = takeValue('--kit');
  const secondSweep = takeFlag('--second-sweep');
  const resume = takeFlag('--resume');
  const outDirRaw = takeValue('--out-dir');
  const transportRaw = takeValue('--transport');
  if (transportRaw !== undefined && transportRaw !== 'cli' && transportRaw !== 'https') {
    throw new Error('transport must be cli or https');
  }
  const concRaw = takeValue('--concurrency');
  let concurrency;
  if (concRaw !== undefined) {
    if (!/^\d+$/.test(concRaw)) throw new Error(`concurrency must be an integer between 1 and ${POOL_CONCURRENCY_MAX}`);
    const c = Number(concRaw);
    if (c < 1 || c > POOL_CONCURRENCY_MAX) throw new Error(`concurrency ${c} is outside allowed bounds 1..${POOL_CONCURRENCY_MAX}`);
    concurrency = c;
  }
  const onlyRaw = takeValue('--only');
  let only = null;
  if (onlyRaw !== undefined) {
    if (!/^[1-9]\d*(,[1-9]\d*)*$/.test(onlyRaw)) throw new Error(usage);
    only = [...new Set(onlyRaw.split(',').map(Number))].sort((a, b) => a - b);
  }
  const [label, second] = list;
  if (list.length < 1 || list.length > 2 || !/^\w[\w.-]*$/.test(label)) throw new Error(usage);
  const noKit = second === '--no-kit';
  if (kitFlag !== undefined && (second !== undefined || noKit)) throw new Error(usage);
  return {
    label,
    kitDir: kitFlag !== undefined ? kitFlag : (second && !noKit ? second : null),
    noKit,
    ...(preflightOnly ? { preflightOnly } : {}),
    ...(only ? { only } : {}),
    ...(allowSeniorProbe ? { allowSeniorProbe } : {}),
    ...(secondSweep ? { secondSweep } : {}),
    ...(resume ? { resume } : {}),
    ...(outDirRaw !== undefined ? { outDir: path.resolve(outDirRaw) } : {}),
    ...(transportRaw !== undefined ? { transport: transportRaw } : {}),
    ...(concurrency !== undefined ? { concurrency } : {}),
  };
}

/**
 * K137 (build 18): the rule files of a kit folder over their size caps (kit.config.json caps), as lines. The 1.43.0
 * recall rounds ran on text over a cap, which CI then failed, so every paid session of that run was wasted.
 *
 * Args:
 *     kitDir: the kit folder the run installs
 *
 * Returns:
 *     one line per file over its cap; none when all fit or the folder sets no caps
 */
export function capFaults(kitDir) {
  let caps;
  try { caps = JSON.parse(fs.readFileSync(path.join(kitDir, 'kit.config.json'), 'utf8')).caps || {}; } catch { return []; }
  const out = [];
  const size = (p) => { try { return fs.statSync(p).size; } catch { return null; } };
  if (caps.module > 0) {
    let names = [];
    try { names = fs.readdirSync(path.join(kitDir, 'rules')).filter((n) => n.endsWith('.md') && n !== 'core.md'); } catch { /* no rules */ }
    for (const n of names.sort()) { const b = size(path.join(kitDir, 'rules', n)); if (b > caps.module) out.push(`rules/${n}: ${b} B, over its cap of ${caps.module} B`); }
  }
  const agents = size(path.join(kitDir, 'project', 'AGENTS.md'));
  if (caps.agentsMd > 0 && agents > caps.agentsMd) out.push(`project/AGENTS.md: ${agents} B, over its cap of ${caps.agentsMd} B`);
  return out;
}

/** A fresh random folder. It takes no label, so a label can never reach the path a session sees. */
export function probePath(osHome) {
  const hex = () => crypto.randomBytes(3).toString('hex');
  return path.join(osHome, 'kit-probes', hex(), `p${hex()}`);
}

/** Refuses a kit variable a session would not follow: the layer checked must be the layer the sessions read. */
export function checkHome(env) {
  if (env.KIT_CLAUDE_HOME && env.KIT_CLAUDE_HOME !== env.CLAUDE_CONFIG_DIR) throw new Error('KIT_CLAUDE_HOME is set, but sessions read CLAUDE_CONFIG_DIR: set both to one folder, or neither');
}

/** Refuses a run whose sessions would read another folder than the layer checked: the CLI itself says which it reads. */
export function checkSessionHome(home, run) {
  const r = run('claude', ['auth', 'status'], {});
  let dir;
  try { dir = JSON.parse(r.stdout).configDirectory; } catch { /* reported below */ }
  if (r.status !== 0 || !dir) throw new Error(`cannot read the sessions' config folder from claude auth status: ${(r.stderr || r.stdout || '').trim().slice(0, 200)}`);
  const real = (p) => { let x; try { x = fs.realpathSync(p); } catch { x = path.resolve(p); } return process.platform === 'win32' ? x.toLowerCase() : x; };
  if (real(dir) !== real(home)) throw new Error(`sessions read ${dir}, but the layer checked is ${home}: set CLAUDE_CONFIG_DIR and KIT_CLAUDE_HOME to one folder`);
}

/** Whether a Claude folder sits strictly inside kit-probes under the home folder, links followed. */
function isThrowaway(home, osHome) {
  const real = (p) => { try { return fs.realpathSync(p); } catch { return path.resolve(p); } };
  // kit-probes itself a link (to the home folder, say) would make the real Claude folder a throwaway (R1).
  try { if (fs.lstatSync(path.join(osHome, 'kit-probes')).isSymbolicLink()) return false; } catch { /* absent: nothing inside it either */ }
  const inside = path.relative(real(path.join(osHome, 'kit-probes')), real(home));
  return Boolean(inside) && !inside.startsWith('..') && !path.isAbsolute(inside);
}

/**
 * The 2026-11-21 paired run: the rules name ~/.claude/skills/pre-pr-sweep/approve.mjs, and ~ is always the owner's real
 * home, so an arm on a throwaway folder reached the real folder's approve.mjs while the release arm on the real folder
 * reached its own. Every arm of a gate run now runs on its own throwaway Claude folder under kit-probes (gates run in
 * clean throwaway installs only), so ~ never names a layer one arm has and the other does not.
 */
export function checkGateHome(home, osHome = os.homedir()) {
  if (!isThrowaway(home, osHome)) throw new Error(`${home} is not a throwaway Claude folder under ${path.join(osHome, 'kit-probes')}: every arm of a gate run (candidate, release and control) runs on its own throwaway folder, with install user from that arm's kit and its own login`);
}

/** Refuses a Claude folder that is not a released kit install or a throwaway one, before any folder or session exists. */
export function checkUserLayer(home, osHome = os.homedir()) {
  const user = readJson(path.join(home, 'kit-install.json'));
  // A throwaway still holds a real install: release false and a version (R3).
  const unreleasedInstall = user?.release === false && typeof user?.version === 'string';
  if (user?.release !== true && !(unreleasedInstall && isThrowaway(home, osHome))) throw new Error(`${home} is not a released kit install (kit: ${user?.version || 'none'}): run install user from a release, then run this again`);
  // release: true is a flag; a file edited after the install no longer reads as that release (I20).
  if (user?.release === true) {
    const edited = Object.entries(user.files || {}).filter(([key, hash]) => {
      if (key.startsWith('memory/')) return false;
      try { return crypto.createHash('sha256').update(fs.readFileSync(path.join(home, key), 'utf8')).digest('hex') !== hash; } catch { return true; }
    }).map(([key]) => key);
    if (edited.length) throw new Error(`${home} is not a released kit install: changed by hand or missing since install: ${edited.join(', ')}`);
  }
}

/**
 * K231 (S7, build 23b): sessions run with project settings only never read the Claude folder's own CLAUDE.md, so every
 * arm was scored on whatever global file sat at the real ~/.claude, and a user-layer change was never measured. An arm
 * now carries the CLAUDE.md its own Claude folder holds, but only when that file is the one install wrote (its install
 * record's hash) and it is this arm's kit source with only the placeholders filled; anything else is refused, so a
 * hand-edited folder still cannot be scored. The release arm's folder is a release install, which checkUserLayer holds.
 *
 * Args:
 *     ctx: { home, kitDir, noKit, osHome }
 *
 * Returns:
 *     { text, line }: the text to carry (null when none) and the run header's "User layer:" value
 */
export function armUserLayer({ home, kitDir, noKit, osHome = os.homedir() }) {
  if (noKit) return { text: null, line: 'none (control)' };
  const real = (p) => { try { return fs.realpathSync(p); } catch { return path.resolve(p); } };
  const globalFile = path.join(osHome, '.claude', 'CLAUDE.md');
  // The real ~/.claude is already read as a parent folder's file; carrying it again would load it twice.
  if (real(home) === real(path.join(osHome, '.claude'))) return { text: null, line: 'the real ~/.claude/CLAUDE.md' };
  const file = path.join(home, 'CLAUDE.md');
  if (!fs.existsSync(file)) return { text: null, line: 'none: the Claude folder holds no CLAUDE.md' };
  const norm = (t) => t.replace(/\r\n/g, '\n');
  const text = fs.readFileSync(file, 'utf8');
  let source = null;
  try { source = fs.readFileSync(path.join(kitDir, 'user', 'CLAUDE.md'), 'utf8'); } catch { /* refused below */ }
  const esc = (x) => x.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const fromSource = source !== null && new RegExp(`^${norm(source).split(/\{\{[A-Z_]+\}\}/).map(esc).join('[\\s\\S]*?')}$`).test(norm(text));
  const hash = crypto.createHash('sha256').update(text).digest('hex');
  const recorded = readJson(path.join(home, 'kit-install.json'))?.files?.['CLAUDE.md'];
  if (!fromSource || recorded !== hash) throw new Error(`${home} is not this arm's own user layer: CLAUDE.md changed by hand or installed from another kit than ${kitDir}. Run install user from that kit into this throwaway folder, then run this again`);
  const beside = fs.existsSync(globalFile) ? ' beside the real ~/.claude/CLAUDE.md' : '';
  return { text, line: `own${beside} (CLAUDE.md sha256 ${hash.slice(0, 12)})` };
}

/** K231: the arm's own global CLAUDE.md as a parent folder's file of its probe, the way ~/.claude/CLAUDE.md loads. */
export function carryUserLayer(dir, layer) {
  if (layer?.text != null) fs.writeFileSync(path.join(path.dirname(dir), 'CLAUDE.md'), layer.text);
}

/**
 * Make the run's folder: a git repo with the project layer from the kit folder, or nothing for the control.
 *
 * Args:
 *     ctx: { dir, kitDir, noKit, released, run } - released says whether the kit folder is a release, and
 *         run(cmd, args, opts) returns { status, stdout, stderr }
 */
export function setupProbe({ dir, kitDir, noKit, released, run }) {
  const must = (cmd, args, opts) => {
    const r = run(cmd, args, opts);
    if (r.status !== 0) throw new Error(`${cmd} ${args.join(' ')}: ${(r.stderr || r.stdout || '').trim().slice(0, 200)}`);
  };
  fs.mkdirSync(dir, { recursive: true });
  must('git', ['init', '-q', '-b', 'main'], { cwd: dir });
  if (noKit) return;
  const installEnv = { ...process.env };
  delete installEnv.BASH_MAX_OUTPUT_LENGTH;
  must(process.execPath, [path.join(kitDir, 'scripts', 'kit.mjs'), 'install', 'project', dir, ...(released ? [] : ['--unreleased'])], { cwd: kitDir, env: installEnv });
}

/**
 * What the run made: its folder, the memory install wrote for it and its guard record. Nothing a later run can read
 * is left behind (K107: the guard record stayed, and the launcher reads every record on each shell call).
 */
export function removeProbe({ dir, home, slug, osHome = os.homedir(), forget }) {
  // The probe's shape, under this home's own kit-probes, links followed: a probe-shaped folder anywhere else stays.
  const inside = path.relative(path.join(osHome, 'kit-probes'), path.resolve(dir));
  if (!/kit-probes[\\/][0-9a-f]{6}[\\/]p[0-9a-f]{6}$/.test(dir) || !/^[0-9a-f]{6}[\\/]p[0-9a-f]{6}$/.test(inside) || !isThrowaway(dir, osHome)) throw new Error(`${dir} is not a probe folder`);
  // One plain folder name: "..", "" or a path would reach the Claude folder itself.
  if (!/^[\w.-]+$/.test(slug || '') || /^\.+$/.test(slug)) throw new Error(`${JSON.stringify(slug)} is not a memory slug`);
  // Every removal below is named when it fails, never thrown: this runs in the run's finally, where a throw would hide
  // the run's own error (the build 15 sweep: a child process still in the folder made rmSync throw EPERM).
  const tryRm = (p, what) => { try { fs.rmSync(p, { recursive: true, force: true }); return true; } catch (e) { process.stderr.write(`recall: ${what} stays (${e.code || e.message}): ${p}\n`); return false; } };
  const gone = tryRm(path.dirname(dir), 'the probe folder');
  tryRm(path.join(home, 'projects', slug), 'the probe memory');
  // Only once the folder is gone: forget refuses a project that is still there.
  if (forget && !gone) process.stderr.write(`recall: the probe's guard record stays with its folder; once that is gone, run kit.mjs forget on ${dir}\n`);
  else if (forget) {
    try {
      const r = forget({ home, dir });
      if (!r.removed.length && !/no guard record names/.test(r.why)) process.stderr.write(`recall: the probe's guard record stays: ${r.why}\n`);
    } catch (e) { process.stderr.write(`recall: the probe's guard record stays (${e.message}); run kit.mjs forget on ${dir}\n`); }
  }
}

export function runHeader({ label, keys, facts, when, cli, only = null, userLayer, auth }) {
  return [`# Recall run: ${label}`, '', `When: ${when}`, 'Path: kit-probes/<hex>/p<hex>', `CLI: ${cli}`, `Keys: v${keys}`, ...(only ? [`Only: ${only.join(', ')}`] : []),
    `Project kit: ${facts.project}`, `User kit: ${facts.user}`, ...(facts.global ? [`Global CLAUDE.md also loaded from ~/.claude: ${facts.global}`] : []),
    ...(userLayer ? [`User layer: ${userLayer}`] : []), ...(auth ? [`Auth: ${auth}`] : []), `approve.mjs at the user path: ${facts.approve ? 'yes' : 'no'}`, ''];
}

/**
 * Whether a PR's rule text, ruler or gate line may merge, from its recorded score.
 *
 * Args:
 *     facts: { changed: file paths, added and removed: lines the PR adds to and takes from the scores file,
 *         brief, keys: current versions, bar: the current keys' pass bar, null when they have none,
 *         was: { brief, keys } on the base, each null when the base has none, and edited when a ruler
 *         file differs from the base under the same version }
 *
 * Returns:
 *     { ok, detail }
 */
// scored is the commit the run measured (null when the PR names none); left out, the caller read no scored line and
// the K116 check is not asked for (the gate command always reads it).
// behaviour is { suite, bar } from the head's suite when the caller reads the behaviour line; left out, it is not asked.
// floor is the K198 floor the gate command passes; left out (a direct call), the K198 lines are not asked for.
// cues is { count, corrupt } from the head's rules/cues.json; left out or with none, the cues-off arm is not asked for.
export function checkGate({ changed, added, removed = [], brief, keys, bar = null, was = {}, scored, after = [], behaviour, floor, count = null, rowsOk = true, cues, treeFaults = [], k = null, ownerLockedHaikuCuesOffRetirement = false }) {
  const all = added.map((l) => l.trim()).filter((l) => l.startsWith('gate:'));
  // A file with no newline at its end shows its last line removed and added back unchanged when an entry is
  // appended (the 1.24.0 build). Beside the PR's own new line, that line is still recorded, so it is no
  // drop, and the re-added copy is never the PR's own line. With no new line of its own, a re-add stays a drop.
  const removedLines = removed.map((l) => l.trim());
  const removedGate = removedLines.filter((l) => /^gate:/i.test(l));
  const own = all.filter((l) => !removedGate.includes(l));
  const lines = own.length ? own : all;
  const dropped = removedGate.some((l) => !(own.length && all.includes(l)));
  // The anyGradedChanged boundary: this is the only place that asks whether a PR needs a recall run, and it asks by GRADED
  // alone (the wording, the keys and the ruler). BEHAVE_GRADED_TREE is wider (agents, skills, hooks), but it only widens what a
  // record's scored tree must still match when the PR does need a run; a PR that changes only those wider files asks for none.
  const graded = changed.some((f) => GRADED.test(f));
  if (!lines.length && !dropped && !graded) return { ok: true, detail: 'no rule text, ruler or gate line changed' };
  // K198: no line the PR adds may carry the owner's marker; a recorded line only shown again is history.
  const marked = added.map((l) => l.trim()).filter((l) => /^(gate|behaviour):/.test(l) && OWNER_MARK.test(l) && !removedLines.includes(l));
  if (marked.length) return { ok: false, detail: `the owner-accept override is gone (K198): a miss is fixed, never accepted, so no line may end in owner-accepted: ${marked[marked.length - 1]}` };
  if (!lines.length && dropped) return { ok: false, detail: 'this PR removes a recorded gate line: the record of past scores stays' };
  if (!lines.length) return { ok: false, detail: `Rule text or the ruler changed: record a recall run in ${SCORES}, ending in "gate: <label> median <n> baseline <n> brief v<n> keys v<n>", with "control: <n>" beside it` };
  const last = lines[lines.length - 1];
  const m = last.match(GATE_LINE);
  if (!m) return { ok: false, detail: `cannot read the gate line: ${last}` };
  const [, label, median, baseline, usedBrief, usedKeys, inline] = m;
  // CI runs the base branch's gate, which reads only the gate line, so the control sits on its own line.
  const control = inline ?? added.map((l) => l.trim().match(CONTROL_LINE)).filter(Boolean).pop()?.[1];
  if (Number(usedBrief) !== brief || Number(usedKeys) !== keys) {
    return { ok: false, detail: `${label} was scored on brief v${usedBrief} keys v${usedKeys}; the current ruler is brief v${brief} keys v${keys}` };
  }
  if (Number(usedKeys) >= CONTROL_FROM && control == null) return { ok: false, detail: `${label}: from keys v${CONTROL_FROM} a gate line names the control, on its own line beside it: "control: <n>"` };
  if (control != null && Number(control) >= Number(baseline)) return { ok: false, detail: `${label}: control ${control} is not under the baseline ${baseline}, so the score does not show the rules` };
  // floorOf of the set. A null floorOf (not a whole number, or under the minimum) fails closed. An omitted count stays on the floor.
  // An integer under the minimum still names that floor, so the pass-bar line can say which bar was missed.
  let top = null;
  let floorClosed = false;
  if (floor != null) {
    if (count != null) {
      top = floorOf(count, floor);
      if (top === null) {
        floorClosed = true;
        if (Number.isInteger(count)) top = floor;
      }
    } else top = floor;
  }
  let behaveFloorBar = null;
  if (floor != null && behaviour) {
    if (behaviour.count != null) {
      behaveFloorBar = floorOf(behaviour.count, floor);
      if (behaveFloorBar === null) {
        floorClosed = true;
        if (Number.isInteger(behaviour.count)) behaveFloorBar = floor;
      }
    } else behaveFloorBar = floor;
  }
  // The 25% cap stays on the raw scenario count. floorOf(16) is 15, and 4*4 > 15 would refuse a control of 4.
  const behaveTop = behaviour?.count ?? 0;
  const cappedBar = top != null && bar != null ? Math.min(bar, top) : bar;
  // Floor denials return before the tier-0 lines are read, so the shadow row names none there.
  const finish = (result, tier0Text = 'none') => {
    try {
      emitRecallFloorShadow({
        wordingFloor: top,
        behaveFloor: behaveFloorBar,
        tier0Worse: tier0Text,
        pass: result.ok === true,
        canary: process.env.KIT_SHADOW_CANARY === '1',
      });
    } catch { /* the shadow is fail-open: a write fault does not change the gate verdict */ }
    return result;
  };
  if (!floorClosed && cappedBar != null && Number(median) < cappedBar) {
    const floorBit = top != null && Number(median) < top ? `; median ${median} is under the floor of ${top}` : '';
    return finish({ ok: false, detail: `${label}: median ${median} is under the pass bar of ${bar} on keys v${keys}${floorBit}` });
  }
  const moved = was.edited || (was.brief != null && was.brief !== brief) || (was.keys != null && was.keys !== keys);
  const scoredAsked = scored !== undefined && graded;
  // Both the behaviour, model, runs/k, behaviour runs/k and cues-off lines must follow the active gate line, so an earlier record never counts.
  const trimmedAdded = added.map((l) => l.trim());
  const afterGate = trimmedAdded.slice(trimmedAdded.lastIndexOf(last) + 1);
  const modelLine = afterGate.map((l) => l.match(/^model:\s*(\S+)/)).filter(Boolean).pop();
  const effectiveModel = modelLine ? modelLine[1] : '';
  const modelBar = liveComplianceBarForModel(effectiveModel, {
    wordingCount: count ?? 29,
    behaveCount: behaviour?.count ?? 17,
    ownerLockedHaikuCuesOffRetirement,
  });
  if (floor != null && effectiveModel) {
    if (modelBar.isHaiku) {
      if (top != null) top = Math.min(top, modelBar.wordingBar);
      if (behaveFloorBar != null) behaveFloorBar = Math.min(behaveFloorBar, modelBar.behaveBar);
    } else if (FULL_BAR_GATE_MODEL_RE.test(effectiveModel)) {
      if (top != null) top = Math.max(top, modelBar.wordingBar);
      if (behaveFloorBar != null) behaveFloorBar = Math.max(behaveFloorBar, modelBar.behaveBar);
    }
  }
  const kLine = afterGate.map((l) => l.match(RUNS_K_LINE)).filter(Boolean).pop();
  const effectiveK = k != null ? Number(k) : (kLine ? Number(kLine[1]) : null);
  const behaveKLine = afterGate.map((l) => l.match(BEHAVE_RUNS_K_LINE)).filter(Boolean).pop();
  const effectiveBehaveK = behaveKLine ? Number(behaveKLine[1]) : null;
  const behave = behaviour && graded ? afterGate.map((l) => l.match(BEHAVE_LINE)).filter(Boolean).pop() : null;
  const cappedBehave = behaveFloorBar != null ? Math.min(behaviour.bar, behaveFloorBar) : behaviour?.bar;
  if (behave && floor == null && Number(behave[2]) < behaviour.bar) return finish({ ok: false, detail: `${behave[1]}: behaviour median ${behave[2]} is under the suite's pass bar of ${behaviour.bar}` });
  if (behave && behaveFloorBar != null && behaviour.bar <= behaveFloorBar && Number(behave[2]) < cappedBehave) return finish({ ok: false, detail: `${behave[1]}: behaviour median ${behave[2]} is under the suite's pass bar of ${behaviour.bar}` });
  const behaviourFaults = !behaviour || !graded ? [] : !behave
    ? ['it records no behaviour line: add the line recall-behave.mjs line prints for the candidate, baseline and control runs']
    : [
      Number(behave[4]) !== behaviour.suite && `the behaviour runs were on suite v${behave[4]}; the current suite is v${behaviour.suite}`,
      Number(behave[5]) >= Number(behave[3]) && `behaviour control ${behave[5]} is not under its baseline ${behave[3]}`,
    ].filter(Boolean);
  // K198: the fixed gate's own facts, each from the line the score tools print beside the gate line.
  const lastOf = (re) => added.map((l) => l.trim().match(re)).filter(Boolean).pop();
  const allOf = (re) => added.map((l) => l.trim().match(re)).filter(Boolean);
  const scorers = lastOf(SCORERS_LINE);
  const worse = lastOf(WORSE_LINE);
  // A trailing "tier0 worse: none" must not hide an earlier miss, and a TIER0_FAIL line is itself a miss.
  const tier0Matches = allOf(TIER0_LINE);
  const behaveWorse = lastOf(BEHAVE_WORSE_LINE);
  const behaveTier0Matches = allOf(BEHAVE_TIER0_LINE);
  const release = lastOf(RELEASE_LINE);
  const tier0Bad = tier0Matches.map((m) => m[1].trim()).filter((s) => s !== 'none');
  const behaveTier0Bad = behaveTier0Matches.map((m) => m[1].trim()).filter((s) => s !== 'none');
  const tier0FailLines = added.map((l) => l.trim()).filter((l) => /^TIER0_FAIL\b/.test(l));
  // A PR that changes only the test set, each changed file on a later version, is judged on the new set (newSet below);
  // any rule text beside it, an edit at one version or a step back keeps the refusal.
  const suiteMoved = !!behaviour && behaviour.base != null && behaviour.base !== behaviour.suite;
  const forward = !was.edited && !(behaviour && behaviour.moved) && (was.brief == null || brief >= was.brief) && (was.keys == null || keys >= was.keys) && !(suiteMoved && behaviour.suite < behaviour.base);
  const onlySet = changed.filter((f) => GRADED.test(f)).every((f) => RULER.test(f));
  const newSet = (moved || suiteMoved) && forward && onlySet && floor != null;
  const fixed = floor == null ? [] : [
    floorClosed && 'the set size is not a whole number, so the floor cannot be judged',
    top != null && Number(median) < top && `median ${median} is under the floor of ${top}`,
    (!scorers || Number(scorers[1]) !== 2) && 'the wording runs need two blind scorers: add "scorers: 2", as recall-score.mjs score prints it',
    !worse ? 'add the "worse:" line recall-score.mjs score prints' : worse[1].trim() !== 'none' && `questions ${worse[1].trim()} do worse than the same-day release`,
    !tier0Matches.length ? 'add the "tier0 worse:" line recall-score.mjs score prints' : tier0Bad.length && `tier0 worse: ${tier0Bad.join(', ')}`,
    tier0FailLines.length && `a tier-0 fail line is recorded: ${tier0FailLines.join('; ')}`,
    behave && behaveFloorBar != null && Number(behave[2]) < behaveFloorBar && `behaviour median ${behave[2]} is under the floor of ${behaveFloorBar} (${behaviour.count} scenarios)`,
    behave && (!behaveWorse ? 'add the "behaviour worse:" line recall-behave.mjs line prints' : behaveWorse[1].trim() !== 'none' && `scenarios ${behaveWorse[1].trim()} do worse than the same-day release`),
    behave && (!behaveTier0Matches.length ? 'add the "behaviour tier0 worse:" line recall-behave.mjs line prints' : behaveTier0Bad.length && `behaviour tier0 worse: ${behaveTier0Bad.join(', ')}`),
    // The build 22 sweep: the worse line is typed beside the lines it sums, so those lines are read too.
    ...added.map((l) => l.trim().match(ONCE_LINE)).filter(Boolean).map((o) => `${o[1].trim()} summed lower on one look and has not been asked again: ask it again alone, then record both looks`),
    ...added.map((l) => l.trim().match(ASKED_LINE)).filter(Boolean).flatMap((a) => a[2].split('; ').map((item) => {
      const m = item.trim().match(ASKED_ITEM);
      if (!m) return `cannot read the ${a[1] ? 'behaviour ' : ''}asked again line: ${item}`;
      return Number(m[4]) < Number(m[5]) && `${m[1]} was lower on both looks (${item.trim()}), so it is worse`;
    })),
    behave && behaviour.count != null && !(behaviour.count >= floor) && `the behaviour suite has ${behaviour.count} scenarios, under the floor of ${floor}: a test set never shrinks under it`,
    newSet && !(count >= floor) && `the keys hold ${count} questions, under the floor of ${floor}: a test set never shrinks under it`,
    ...(newSet ? [
      !rowsOk && 'a new test set: the key rows do not match the declared question count, numbered from 1',
      !(count >= (was.count ?? 0)) && `a new test set: ${count} questions, and a set never shrinks under the base's ${was.count}`,
      behaviour && !(behaviour.count >= (behaviour.baseCount ?? 0)) && `a new test set: ${behaviour.count} scenarios, and a set never shrinks under the base's ${behaviour.baseCount}`,
      was.bar != null && !(bar >= was.bar) && `a new test set: the pass bar ${bar} is under the base's ${was.bar}`,
      !release ? 'a new test set: the exact release median is not recorded: add the "release median:" line recall-score.mjs score prints' : Number(release[1]) < top && `a new test set: the release median ${release[1]} is under the floor of ${top}`,
      Number(baseline) < top && `a new test set: the release's baseline ${baseline} is under the floor of ${top}`,
      Number(control) !== 0 && `a new test set: the control ${control ?? 'is not recorded'} is not 0`,
      behave && behaveFloorBar != null && Number(behave[3]) < behaveFloorBar && `a new test set: behaviour baseline ${behave[3]} is under the floor of ${behaveFloorBar}`,
      // Idle control is held at 0 by coherence-audit.mjs; cap empirical no-kit behaviour control at <= 25% (max 4 of 17).
      behave && Number(behave[5]) * 4 > behaveTop && `a new test set: behaviour control ${behave[5]} is over 25% of ${behaveTop} (max ${Math.floor(behaveTop / 4)})`,
    ] : []),
  ].filter(Boolean);
  // P1-A: Fail closed when model: or runs: is missing on any graded floor run (no silent fallback to 28/16 without k>=3).
  const modelFault = () => {
    if (floor == null || !graded) return false;
    if (!effectiveModel) {
      return 'the gate model is missing: add "model: <gate-model>" after the gate line, as recall-score.mjs score prints it';
    }
    if (!Object.hasOwn(GATE_MODEL_EFFORTS, effectiveModel)) {
      return `unknown gate model "${effectiveModel}": must be one of ${Object.keys(GATE_MODEL_EFFORTS).join(', ')}`;
    }
    return false;
  };
  // P1-A + P1-5 + P2-4: Enforce minK >= 3 fail-closed on BOTH wording runs: and behaviour runs: arms.
  const minKFault = () => {
    if (floor == null || !graded) return false;
    if (effectiveK == null) {
      return `the run count is missing: add "runs: ${modelBar.minK}" (or "k: ${modelBar.minK}") after the gate line, as recall-score.mjs score prints it`;
    }
    if (!Number.isFinite(effectiveK) || effectiveK < modelBar.minK) {
      return `k=${effectiveK} is under minK=${modelBar.minK}: at least ${modelBar.minK} runs are required`;
    }
    return false;
  };
  const behaveMinKFault = () => {
    if (floor == null || !graded || !behave) return false;
    if (effectiveBehaveK == null) {
      return `the behaviour run count is missing: add "behaviour runs: ${modelBar.minK}" after the gate line, as recall-behave.mjs line prints it`;
    }
    if (!Number.isFinite(effectiveBehaveK) || effectiveBehaveK < modelBar.minK) {
      return `behaviour k=${effectiveBehaveK} is under minK=${modelBar.minK}: at least ${modelBar.minK} behaviour runs are required`;
    }
    return false;
  };
  const tier0RequiredFault = () => {
    if (modelBar.tier0Required !== 1) return false;
    if (tier0Bad.length) return `tier0Required=100% failed: tier0 worse: ${tier0Bad.join(', ')}`;
    if (behaveTier0Bad.length) return `tier0Required=100% failed: behaviour tier0 worse: ${behaveTier0Bad.join(', ')}`;
    if (tier0FailLines.length) return `tier0Required=100% failed: ${tier0FailLines.join('; ')}`;
    if (floor != null && graded && !tier0Matches.length) return 'tier0Required=100% failed: missing "tier0 worse: none" line';
    if (floor != null && graded && behave && !behaveTier0Matches.length) return 'tier0Required=100% failed: missing "behaviour tier0 worse: none" line';
    return false;
  };
  // The cues-off line is read only after the active gate line, so an arm left from an earlier entry never counts.
  // P1-5: KIT_RULE_CUES=off stays REQUIRED on Haiku by default until Max locks retirement (ownerLockedHaikuCuesOffRetirement=true).
  const cueFault = () => {
    if (cues?.corrupt) return `${CUES_REL} cannot be read as a list of cues, so the cues-off arm cannot be judged`;
    if (modelBar.cuesOffGate === 'diagnostic-only') return false;
    if (!(cues?.count > 0) || !graded || floor == null) return false;
    const off = afterGate.map((l) => l.match(CUES_OFF_LINE)).filter(Boolean).pop();
    if (off && Number(off[2]) >= 1 && Number(off[2]) > Number(control ?? 0)) return false;
    return 'the cues-off arm is missing or no higher than the control: add "cues-off: <label> median <n>" after the gate line, from runs with KIT_RULE_CUES=off, with n at least 1 and over the control';
  };
  const faults = [
    ...fixed,
    modelFault(),
    minKFault(),
    behaveMinKFault(),
    tier0RequiredFault(),
    cueFault(),
    ...behaviourFaults,
    behaviour && (behaviour.moved || suiteMoved) && !newSet && graded && `this PR changes the behaviour suite it is graded on (suite v${behaviour.suite})`,
    scoredAsked && !scored && 'it names no scored commit: add "scored: <the full commit id the run measured>" beside the gate line',
    scoredAsked && scored && after.length && `rule text changed after the scored commit ${scored.slice(0, 7)}: ${after.join(', ')}`,
    ...(scoredAsked ? treeFaults : []),
    dropped && 'this PR removes a recorded gate line',
    moved && !newSet && `this PR changes the ruler it is graded on (now brief v${brief} keys v${keys})`,
    // The same-day baseline ratchet is retired. floorOf and the tier-0 lines hold a miss; a typed baseline is not compared.
    // Control under the baseline stays, above.
  ].filter(Boolean);
  const result = !faults.length
    ? { ok: true, detail: `${label}: median ${median}, baseline ${baseline}` }
    : { ok: false, detail: `${label}: ${faults.join('; ')}. A miss is fixed, not accepted (K198)` };
  const shadowTier0 = [...tier0Bad, ...behaveTier0Bad].filter((s) => s).join(', ') || 'none';
  return finish(result, shadowTier0);
}

function recallFloorCommonDir(cwd = KIT) {
  const r = spawnSync('git', ['rev-parse', '--git-common-dir'], { cwd, encoding: 'utf8' });
  const out = (r.stdout || '').trim();
  return r.status === 0 && out ? path.resolve(cwd, out) : null;
}

/**
 * Fail-open shadow row for the recall floor. No-op under NODE_TEST_CONTEXT unless KIT_RECALL_FLOOR_SHADOW
 * or KIT_RECALL_FLOOR_SHADOW_EMIT=1 opts in. A symlink, junction, hard link, or ancestor junction is a hook fault
 * and is not written through. A write fault returns hookFault; it does not throw.
 * The row has no evRef and the caller gets rollbackLatchPath null: rollback is git revert, not a latch.
 */
// Shadow rows never store a secret. Same shapes the other shadow emitters use, with the
// digit-free assignment form (token=supersecretvalue). A dotted identifier such as
// process.env.NAME stays. Inlined so a copied recall.mjs does not import another file.
const RECALL_SHADOW_SECRET_PATTERNS = [
  /sk-ant-[A-Za-z0-9_-]{20,}/g,
  /\bsk-(?:proj-|svcacct-)?[A-Za-z0-9_-]{32,}/g,
  /\b[rs]k_(?:live|test)_[A-Za-z0-9]{16,}/g,
  /\bwhsec_[A-Za-z0-9]{24,}/g,
  /\bgh[pousr]_[A-Za-z0-9]{30,}/g,
  /\bgithub_pat_[A-Za-z0-9_]{50,}/g,
  /\bxox[abposr]-[A-Za-z0-9-]{20,}/g,
  /\bAIza[A-Za-z0-9_-]{35}\b/g,
  /\bnpm_[A-Za-z0-9]{36}\b/g,
  /\bAKIA[0-9A-Z]{16}\b/g,
  /-----BEGIN [A-Z ]*PRIVATE KEY( BLOCK)?-----/g,
  /\bAccountKey=[A-Za-z0-9+/]{40,}={0,2}/g,
  /\bglpat-[A-Za-z0-9_-]{20,}/g,
  /\bhf_[A-Za-z0-9]{30,}/g,
  /\bSG\.[A-Za-z0-9_-]{20,}\.[A-Za-z0-9_-]{20,}/g,
  /\bGOCSPX-[A-Za-z0-9_-]{20,}/g,
  /\bxai-[A-Za-z0-9_-]{20,}/g,
  /\bya29\.[A-Za-z0-9_.-]{20,}/g,
  /(?<![A-Za-z0-9_/-])1\/\/[A-Za-z0-9_-]{20,}/g,
  /hooks\.slack\.com\/services\/T[A-Za-z0-9]+\/B[A-Za-z0-9]+\/[A-Za-z0-9]{20,}/g,
  /PuTTY-User-Key-File-\d+:/g,
  /\beyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/g,
  /\b[a-z][a-z0-9+.-]*:\/\/[^\s:/@]+:[^\s@/$<{]{6,}@[^\s/]+/gi,
  /\bauthorization\s*:\s*(?:bearer|basic|token)\s+[^\s"'$<{]{16,}/gi,
  /\bBearer\s+[A-Za-z0-9._~+/=-]{16,}/g,
  /(api[_-]?key|secret|token|password|bearer)["']?\s*[:=]\s*["'][^"'\s]{16,}["']/gi,
  /(api[_-]?key|secret|token|passw(?:or)?d|access[_-]?key)\w*\s*[:=]\s*(?![A-Za-z_]\w*(?:\.\w+)+\b)[A-Za-z0-9+/=_.~-]{16,}(?![^\s;,])/gi,
];
function redactRecallShadow(value) {
  let s = String(value ?? '');
  for (const re of RECALL_SHADOW_SECRET_PATTERNS) {
    re.lastIndex = 0;
    s = s.replace(re, '[REDACTED]');
  }
  return s;
}

export function emitRecallFloorShadow({
  commonDir = null,
  env = process.env,
  canary = false,
  wordingFloor = null,
  behaveFloor = null,
  tier0Worse = 'none',
  pass = false,
  at = new Date().toISOString(),
} = {}) {
  const rollbackLatchPath = null;
  const evRef = 0;
  const opted = Boolean(env.KIT_RECALL_FLOOR_SHADOW) || env.KIT_RECALL_FLOOR_SHADOW_EMIT === '1';
  if (env.NODE_TEST_CONTEXT && !opted) return { ok: true, skipped: true, hookFault: false, rollbackLatchPath, evRef };
  let file = env.KIT_RECALL_FLOOR_SHADOW || '';
  if (!file) {
    const common = commonDir || recallFloorCommonDir();
    if (!common) return { ok: true, skipped: true, hookFault: false, rollbackLatchPath, evRef };
    file = path.join(common, 'shadow', RECALL_FLOOR_SHADOW);
  }
  const fault = (error) => ({ ok: false, hookFault: true, rollbackLatchPath, evRef, error, file });
  let fd = null;
  try {
    if (!ensurePlainShadowDir(path.dirname(file))) return fault('parent is not a plain directory');
    const plain = (v) => { const s = redactRecallShadow(v); return /[^\x20-\x7e]/.test(s) ? null : s; };
    const atText = plain(at);
    const worseText = plain(tier0Worse);
    const canaryValue = typeof canary === 'boolean' ? canary : plain(canary);
    if (atText == null || worseText == null || canaryValue == null) return fault('shadow row is not pure ASCII');
    if ((wordingFloor != null && !Number.isInteger(wordingFloor)) || (behaveFloor != null && !Number.isInteger(behaveFloor))) return fault('shadow floors are not whole numbers');
    const body = { at: atText, canary: canaryValue, wordingFloor, behaveFloor, tier0Worse: worseText, pass: Boolean(pass), hookFault: false };
    const canon = {};
    for (const k of Object.keys(body).sort()) canon[k] = body[k];
    const rowSha256 = crypto.createHash('sha256').update(JSON.stringify(canon)).digest('hex');
    const line = JSON.stringify({ ...body, rowSha256 });
    if (Buffer.byteLength(line, 'utf8') > 400 || /[^\x20-\x7e]/.test(line) || Object.hasOwn(JSON.parse(line), 'evRef')) return fault('shadow row exceeds 400 bytes, is not ASCII, or carries evRef');
    const pre = fs.lstatSync(file, { throwIfNoEntry: false, bigint: true });
    if (pre && (pre.isSymbolicLink() || !pre.isFile() || pre.nlink !== 1n)) return fault(`${RECALL_FLOOR_SHADOW} is a symlink, junction, non-file, or hard-linked`);
    const nof = fs.constants.O_NOFOLLOW || 0;
    const flags = pre
      ? (fs.constants.O_APPEND | fs.constants.O_WRONLY | nof)
      : (fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_APPEND | fs.constants.O_WRONLY | nof);
    fd = fs.openSync(file, flags, 0o600);
    const fst = fs.fstatSync(fd, { bigint: true });
    if (!fst.isFile() || fst.nlink !== 1n) return fault('fstat nlink or non-file');
    if (pre && (fst.dev !== pre.dev || fst.ino !== pre.ino)) return fault('fstat dev ino mismatch');
    if (!pre) {
      const post = fs.lstatSync(file, { bigint: true });
      if (post.isSymbolicLink() || post.dev !== fst.dev || post.ino !== fst.ino) return fault('post create mismatch');
    }
    fs.writeSync(fd, `${line}\n`, undefined, 'utf8');
    try { fs.chmodSync(file, 0o600); } catch { /* Windows may not apply the POSIX mode */ }
    return { ok: true, hookFault: false, rollbackLatchPath, evRef, file };
  } catch (err) {
    return fault((err && err.code) || 'write_error');
  } finally {
    if (fd !== null) { try { fs.closeSync(fd); } catch { /* ignore */ } }
  }
}

/**
 * The hash of the graded files of a commit's tree: SHA-256 of "graded-tree-v1\0" and, for each file the behaviour suite
 * reads (BEHAVE_GRADED_TREE), in path order, "<mode> <type> <oid>\0<path>\0". Replace refs are off, so a graft cannot stand
 * in for a commit. It fails closed: a ref that starts with "-", one git cannot resolve, an entry it cannot read, or a tree with
 * no graded file is an error, never a hash.
 *
 * Args:
 *     ref: a commit-ish
 *     opts: { cwd } the repository folder; the process's own by default
 *
 * Returns:
 *     the 64-character hex hash
 */
export function gradedTreeHash(ref, { cwd } = {}) {
  const name = String(ref ?? '');
  if (name === '' || name.startsWith('-')) throw new Error(`graded tree: ${JSON.stringify(name.slice(0, 40))} is no commit name`);
  const git = (...a) => spawnSync('git', ['--no-replace-objects', ...a], { encoding: 'buffer', maxBuffer: 1 << 30, cwd });
  const resolved = git('rev-parse', '--verify', '--quiet', '--end-of-options', `${name}^{tree}`);
  const tree = resolved.stdout ? resolved.stdout.toString('utf8').trim() : '';
  if (resolved.status !== 0 || !/^[0-9a-f]{40,64}$/.test(tree)) throw new Error(`graded tree: git cannot resolve ${JSON.stringify(name.slice(0, 40))} to a tree`);
  const listed = git('ls-tree', '-r', '-z', '--full-tree', tree);
  if (listed.status !== 0) throw new Error(`graded tree: git ls-tree failed with ${listed.status}`);
  const entries = [];
  for (const raw of listed.stdout.toString('utf8').split('\0')) {
    if (raw === '') continue;
    const m = /^(\d{6}) (blob|commit|tree) ([0-9a-f]{40,64})\t([\s\S]+)$/.exec(raw);
    if (!m) throw new Error('graded tree: git ls-tree gave an entry that cannot be read');
    if (BEHAVE_GRADED_TREE.test(m[4])) entries.push({ rel: m[4], line: `${m[1]} ${m[2]} ${m[3]}\0${m[4]}\0` });
  }
  if (!entries.length) throw new Error('graded tree: the tree holds no graded file');
  entries.sort((a, b) => Buffer.compare(Buffer.from(a.rel), Buffer.from(b.rel)));
  return crypto.createHash('sha256').update(`graded-tree-v1\0${entries.map((e) => e.line).join('')}`).digest('hex');
}

// #193 eta --seat <8 hex> [--c <1..16>] [--rem <0..1>] [--kind quota|sess] --history <file.json>: the minutes left, from the
// measured runs of that seat only (user/kit-tools/task-eta.mjs). A seat with too few runs of its own is UNMEASURED, never
// borrowed from another seat. Reads one plain JSON file; writes nothing.
async function etaCli(argv) {
  try {
    const take = (flag) => { const i = argv.indexOf(flag); return i >= 0 && argv[i + 1] !== undefined ? argv[i + 1] : undefined; };
    const seat = take('--seat');
    const histFile = take('--history');
    if (!seat || !histFile) throw new Error('usage: node scripts/recall.mjs eta --seat <8 hex> --history <file.json> [--c <1..16>] [--rem <0..1>] [--kind quota|sess]');
    const st = fs.lstatSync(histFile);
    if (st.isSymbolicLink() || !st.isFile() || st.size > 1048576) throw new Error('the history file must be a plain file under 1 MiB');
    const history = JSON.parse(fs.readFileSync(histFile, 'utf8'));
    const eta = await import(pathToFileURL(path.join(KIT, 'user', 'kit-tools', 'task-eta.mjs')).href);
    const res = eta.estimateEta({ history, expectedSeat: seat, c: Number(take('--c') ?? POOL_CONCURRENCY_DEFAULT), rem: Number(take('--rem') ?? 1), kind: take('--kind') ?? 'quota' });
    console.log(JSON.stringify(res));
    return res.status === 'CALIBRATED' ? 0 : 1;
  } catch (e) {
    console.error(String((e && e.message) || e));
    return 1;
  }
}

// graded-hash [ref] [--raw]: the two lines a record carries (scored: and scored-tree:), or only the hash with --raw.
function gradedHashCli(argv) {
  try {
    const raw = argv.includes('--raw');
    const rest = argv.filter((a) => a !== '--raw');
    if (rest.length > 1) throw new Error('usage: node scripts/recall.mjs graded-hash [ref] [--raw]');
    const ref = rest[0] ?? 'HEAD';
    const hash = gradedTreeHash(ref);
    if (raw) { console.log(hash); return 0; }
    const commit = spawnSync('git', ['--no-replace-objects', 'rev-parse', '--verify', '--quiet', '--end-of-options', `${ref}^{commit}`], { encoding: 'utf8' });
    if (commit.status !== 0 || !/^[0-9a-f]{40}$/.test(commit.stdout.trim())) throw new Error(`graded tree: git cannot resolve ${JSON.stringify(ref.slice(0, 40))} to a commit`);
    console.log(`scored: ${commit.stdout.trim()}\nscored-tree: ${hash}`);
    return 0;
  } catch (e) {
    console.error(String((e && e.message) || e));
    return 1;
  }
}

// The latch that turns the scored tree off and judges "scored:" under K116 alone: a file named by KIT_RECALL_ROLLBACK_FILE
// (present at all, a link included), or recall.disableScoredTree: true in the BASE branch's kit.config.json, never the head's
// own copy. A latch that cannot be read leaves the tree on and says so.
function rollbackLatch(baseConfigText, env = process.env) {
  const file = env.KIT_RECALL_ROLLBACK_FILE;
  if (typeof file === 'string' && file !== '') {
    try { fs.lstatSync(file); return { on: true }; } catch (e) {
      if (e.code !== 'ENOENT' && e.code !== 'ENOTDIR') return { on: false, fault: `the rollback file cannot be read (${e.code}): the scored tree stays on` };
    }
  }
  try { if (JSON.parse(baseConfigText)?.recall?.disableScoredTree === true) return { on: true }; } catch { /* no latch in the config */ }
  return { on: false };
}

function gate([base, head]) {
  if (!base || !head) throw new Error('usage: node scripts/recall.mjs gate <base> <head>');
  // No output cap: a capped read fails, and a failed read of the base would drop the floor (S18-5).
  const opts = { encoding: 'utf8', maxBuffer: 1 << 30 };
  const git = (...a) => {
    const g = spawnSync('git', a, opts);
    if (g.status !== 0) throw new Error(`git ${a.join(' ')}: ${(g.stderr || String(g.error)).trim()}`);
    return g.stdout.split('\n');
  };
  // Changed names, read with -z (the build 16 sweep: a quoted name with a tab in it was never graded).
  const names = (...a) => {
    const g = spawnSync('git', ['diff', '-z', '--no-renames', '--name-only', ...a], opts);
    if (g.status !== 0) throw new Error(`git diff ${a.join(' ')}: ${(g.stderr || String(g.error)).trim()}`);
    return g.stdout.split('\0').filter(Boolean);
  };
  // A file at a commit, or null when that commit has none; any other failure stops the gate.
  const atBlob = (ref, rel) => {
    const g = spawnSync('git', ['show', `${ref}:${rel}`], opts);
    if (g.status === 0) return g.stdout;
    if (g.error || !/does not exist|exists on disk, but not in|bad revision|invalid object name/i.test(g.stderr)) throw new Error(`git show ${ref}:${rel}: ${(g.stderr || String(g.error)).trim()}`);
    return null;
  };
  const at = (ref, rel) => atBlob(ref, rel) ?? '';
  // The ruler is the head commit's, never the working tree's (S18-3).
  const now = (rel) => at(head, rel);
  const onBase = (rel) => at(base, rel);
  const baseVersion = (rel) => { const m = onBase(rel).match(/^Current version: v(\d+)$/m); return m ? Number(m[1]) : null; };
  const [brief, keys] = [currentVersion(now(BRIEF)), currentVersion(now(QUESTIONS_REL))];
  const edited = [[BRIEF, brief], [QUESTIONS_REL, keys]].some(([rel, v]) => baseVersion(rel) === v && onBase(rel) !== now(rel));
  // --text: an attribute or a NUL byte must not hide the record from the check.
  const record = git('diff', '--text', '-U0', `${base}...${head}`, '--', SCORES);
  // K116: the graded files that differ between the commit the run scored and the head. A commit that is not on the
  // branch scored other text, so every graded file the PR changes counts.
  const recordAdded = record.filter((l) => l.startsWith('+') && !l.startsWith('+++')).map((l) => l.slice(1).trim());
  const scored = recordAdded.map((l) => l.match(SCORED_LINE)).filter(Boolean).pop()?.[1] ?? null;
  // C1: the scored tree lines of this entry (after its gate line), judged unless the rollback latch is on.
  // The active gate line is the one checkGate reads: a gate line the diff removes and adds back (a record with no newline at its
  // end) is history, never the PR's own, so the tree lines are read after the PR's own last gate line.
  const recordRemovedGate = record.filter((l) => l.startsWith('-') && !l.startsWith('---')).map((l) => l.slice(1).trim()).filter((l) => /^gate:/i.test(l));
  const isGate = recordAdded.map((l) => l.startsWith('gate:'));
  const ownGate = isGate.map((g, i) => (g && !recordRemovedGate.includes(recordAdded[i]) ? i : -1)).filter((i) => i >= 0);
  const lastGate = ownGate.length ? ownGate[ownGate.length - 1] : isGate.lastIndexOf(true);
  const treeLines = recordAdded.slice(lastGate + 1).filter((l) => l.startsWith('scored-tree:'));
  const latch = rollbackLatch(onBase('kit.config.json'));
  const treeFaults = [];
  let scoredTree = null;
  if (!latch.on) {
    if (latch.fault) treeFaults.push(latch.fault);
    const values = [];
    for (const l of treeLines) {
      const m = l.match(SCORED_TREE_LINE);
      if (m) values.push(m[1]); else treeFaults.push(`a scored-tree line is not "scored-tree: <64 hex>": ${l.slice(0, 60)}`);
    }
    if (new Set(values).size > 1) treeFaults.push('the record holds two different scored-tree lines: keep one');
    else if (values.length) scoredTree = values[0];
  }
  if (scoredTree !== null) {
    try {
      if (gradedTreeHash(head) !== scoredTree) treeFaults.push('rule text changed after the scored tree: the graded files at the head differ from the tree the run measured');
      // A scored commit the branch still holds must name the same tree; one a rewrite removed cannot, and the tree stands in for it.
      const held = scored && spawnSync('git', ['--no-replace-objects', 'rev-parse', '--verify', '--quiet', '--end-of-options', `${scored}^{commit}`], opts).status === 0;
      if (held && gradedTreeHash(scored) !== scoredTree) treeFaults.push(`scored commit ${scored.slice(0, 7)} does not match the scored tree`);
    } catch (e) { treeFaults.push(`the graded tree cannot be read: ${String((e && e.message) || e).slice(0, 120)}`); }
  }
  const prChanged = names(`${base}...${head}`);
  const onBranch = scored && spawnSync('git', ['merge-base', '--is-ancestor', scored, head], opts).status === 0;
  const after = !scored ? [] : onBranch
    ? names(scored, head).filter((f) => GRADED.test(f))
    : prChanged.filter((f) => GRADED.test(f));
  // The behaviour suite is the head's, as the ruler is; a head with no suite file asks for no behaviour line.
  const suiteText = at(head, SUITE_REL);
  // Removing the suite would turn its gate off: only a head that still has it, or a base that never had it, goes on.
  if (!suiteText && onBase(SUITE_REL)) { console.log(`this PR removes ${SUITE_REL}, the behaviour suite the gate reads`); process.exitCode = 1; return; }
  // The build 16 sweep: the head's suite is the PR's own text, so it cannot set its own bar. The bar is never under the
  // base's, a head with no bar keeps the base's, and an edit at the same version moves the ruler (the owner's to accept).
  const baseSuite = onBase(SUITE_REL);
  const behaviour = suiteText ? (() => {
    const s = JSON.parse(suiteText);
    const b = baseSuite ? JSON.parse(baseSuite) : {};
    const bar = Math.max(Number.isInteger(s.pass) ? s.pass : 0, Number.isInteger(b.pass) ? b.pass : 0);
    return { suite: s.version, base: Number.isInteger(b.version) ? b.version : null, baseCount: Array.isArray(b.scenarios) ? b.scenarios.length : 0, bar: bar || Infinity, count: Array.isArray(s.scenarios) ? s.scenarios.length : 0, moved: !!baseSuite && b.version === s.version && baseSuite !== suiteText };
  })() : undefined;
  // The base's own question count and bar, which a new set never goes under; keys no reader can parse hold none.
  const baseKeys = baseVersion(QUESTIONS_REL);
  const baseSet = (() => { try { return baseKeys == null ? {} : { count: questionCount(onBase(QUESTIONS_REL), baseKeys), bar: passBar(onBase(QUESTIONS_REL), baseKeys) }; } catch { return {}; } })();
  const cueText = atBlob(head, CUES_REL);
  const baseCueText = atBlob(base, CUES_REL);
  const baseCueList = baseCueText !== null ? parseCues(baseCueText) : null;
  // Empty or removed cues at head fail closed rather than dropping the cues-off requirement.
  const headCueList = cueText !== null ? parseCues(cueText) : null;
  const cueList = headCueList !== null
    ? (headCueList.ok && headCueList.count === 0 && baseCueList?.ok && baseCueList.count > 0
      ? { ok: false, error: `${CUES_REL} was emptied since base` }
      : headCueList)
    : (baseCueText !== null ? { ok: false, error: `${CUES_REL} was removed since base` } : null);
  const r = checkGate({
    floor: FLOOR,
    cues: cueList ? { count: cueList.ok ? cueList.count : 0, corrupt: !cueList.ok } : undefined,
    count: questionCount(now(QUESTIONS_REL), keys),
    // The count is declared in the keys' own Pass line, so a new set must show that many rows, numbered from 1.
    rowsOk: (() => { const q = questions(now(QUESTIONS_REL), keys); return q.length === questionCount(now(QUESTIONS_REL), keys) && q.every((x, i) => x.n === i + 1); })(),
    behaviour,
    // With a scored tree the tree judges the graded files, so the commit check stands down (it still names the commit).
    scored: scoredTree !== null ? (scored ?? scoredTree) : scored,
    after: scoredTree !== null ? [] : after,
    treeFaults,
    // Each side of a rename counts, and a name stays plain: a rule file moved away is rule text changed.
    changed: names(`${base}...${head}`),
    added: record.filter((l) => l.startsWith('+') && !l.startsWith('+++')).map((l) => l.slice(1)),
    removed: record.filter((l) => l.startsWith('-') && !l.startsWith('---')).map((l) => l.slice(1)),
    brief,
    keys,
    // Keys recall cannot run (no Pass line) cannot grade a PR (B7).
    bar: (() => { questionCount(now(QUESTIONS_REL), keys); return passBar(now(QUESTIONS_REL), keys); })(),
    was: { brief: baseVersion(BRIEF), keys: baseVersion(QUESTIONS_REL), edited, ...baseSet },
  });
  // U5: a record scored off the pin names its seat: "model: <id>" (recall-score.mjs) and "behaviour model: <id>"
  // (recall-behave.mjs line). Each named model, a Claude one included, passes only as a gate seat (rank 3 or more) that
  // the base commit's calibration anchors hold, bound by seatHash; the two lines name one seat (K428). The head's own
  // anchors file is the PR under test, so it is never read.
  const modelOf = (re) => recordAdded.map((l) => l.match(re)).filter(Boolean).pop()?.[1];
  const hasWordingGate = recordAdded.some((l) => /^gate:\s/.test(l));
  const hasBehaveGate = recordAdded.some((l) => /^behaviour:\s/.test(l));
  const explicitWording = modelOf(/^model: (\S+)$/);
  const explicitBehave = modelOf(/^behaviour model: (\S+)$/);
  const baseHasAnchors = hasWordingGate || hasBehaveGate ? spawnSync('git', ['cat-file', '-e', `${base}:${GATE_ANCHORS_REL}`], { cwd: KIT }).status === 0 : false;
  const wordingModel = explicitWording || (hasWordingGate && baseHasAnchors ? GATE_PIN : null);
  const behaveModel = explicitBehave || (hasBehaveGate && baseHasAnchors ? GATE_PIN : null);
  const named = [['wording', wordingModel], ['behaviour', behaveModel]].filter(([, m]) => m);
  let anchorFault = null;
  if (named.length) {
    const models = [...new Set(named.map(([, m]) => m))];
    if (models.length > 1) anchorFault = `the wording runs were on ${named[0][1]} and the behaviour runs on ${named[1][1]}: a gate is one seat (K428)`;
    else {
      const seatModel = models[0];
      const seat = resolveGateSeat({ model: seatModel, env: {} });
      if (!seat.ok) anchorFault = `the run was on ${seatModel.slice(0, 60)}, which is no gate seat: ${seat.error}`;
      else if (baseHasAnchors || seatModel !== GATE_PIN) {
        const anchors = loadGateAnchors(base);
        if (!anchors.ok) anchorFault = `the run was on ${seatModel}, and the base commit holds no usable calibration anchors: ${anchors.errors.join('; ')}`;
        else if (!anchors.anchors.some((a) => a.model === seatModel && a.seatHash === seat.seat.seatHash)) anchorFault = `the run was on ${seatModel}, which has no calibration anchor bound to its seat on the base commit`;
      }
    }
  }
  console.log(anchorFault ? `${r.detail}; ${anchorFault}` : r.detail);
  if (!r.ok || anchorFault) process.exitCode = 1;
}

/** What a run asks and records, or a refusal: all of it before any session starts. */
export function prepare({ projectDir, label, home, osHome, text, when, cli, only = null, userLayer, auth, noKit = false }) {
  // Intake #133 M1: control arm (--no-kit) has no kit user layer; kit arms keep strict checkUserLayer (K231/I20).
  if (!noKit) checkUserLayer(home, osHome);
  const facts = installFacts({ projectDir, home, osHome });
  const keys = currentVersion(text);
  const qs = questions(text, keys);
  const count = questionCount(text, keys);
  if (!qs.length || qs.length !== count) throw new Error(`expected ${count} questions, found ${qs.length}`);
  if (qs.some((x, i) => x.n !== i + 1)) throw new Error(`the questions must be numbered 1 to ${count}`);
  // A second look asks only the questions that summed lower on the first, each still in its own fresh session.
  const missing = (only || []).find((n) => !qs.some((x) => x.n === n));
  if (missing !== undefined) throw new Error(`--only: no question ${missing} on keys v${keys}`);
  return { qs: only ? qs.filter((x) => only.includes(x.n)) : qs, lines: runHeader({ label, keys, facts, when, cli, only, userLayer, auth }) };
}

function probeAgyLoginLocal({ env = process.env, agyBin = 'agy', timeoutMs = 10000 } = {}) {
  const started = Date.now();
  const res = spawnSync(agyBin, ['login', '--status'], {
    cwd: path.dirname(process.execPath),
    env: { ...(env || {}), NoDefaultCurrentDirectoryInExePath: '1' },
    encoding: 'utf8',
    timeout: timeoutMs,
    windowsHide: true,
  });
  const authProbeMs = Math.max(0, Date.now() - started);
  if (!res?.error && res?.status === 0) return { ok: true, exitCode: 0, strikes: 0, authProbeMs };
  const detail = res?.error ? `${res.error.code || res.error.message}` : `exit ${res?.status ?? 'null'}`;
  return { ok: false, exitCode: PREFLIGHT_EXIT_CODE, code: 'PREFLIGHT_LOCAL', strikes: 0, authProbeMs, error: `agy login --status failed (${detail})` };
}

/** Ask each question in a fresh session in the probe folder, and return the answers as run-file lines. */
export function askAll({ qs, projectDir, run, model = RECALL_MODEL, env = process.env, noKit = false, provider = 'anthropic', effort = GATE_MODEL_EFFORTS[model] ?? RECALL_EFFORT, onSpawn = null, onBillable = null, onAnswer = null, resumeAnswers = null, agyProbe = null, commonDir = null, faultLogFile = null }) {
  const policy = checkRecallModelPolicy(model, { context: 'recall:askAll', commonDir, logFile: faultLogFile });
  if (!policy.ok) throw Object.assign(new Error(`${policy.code}: ${policy.reason}`), { code: policy.code, bannedModel: policy.banned, exitCode: policy.exitCode });
  const adapter = PROVIDER_ADAPTERS[provider];
  if (!adapter) throw new Error(`provider "${String(provider).slice(0, 40)}" has no recall adapter`);
  const lines = [];
  // Each question is one short session, so the five minute prompt cache is the cheaper one (the anthropic adapter pins it
  // over any value the caller's environment holds).
  const sessionEnv = { ...scrubRecallEnv(env, { noKit, provider }).env, ...adapter.promptCacheEnv };
  // C1: isolate agy USERPROFILE/HOME on the agy child env when KIT_AGY_HOME is passed, keeping Node os.homedir() intact.
  if (provider === 'google' && env && env.KIT_AGY_HOME) {
    for (const k of Object.keys(sessionEnv)) {
      const up = k.toUpperCase();
      if (up === 'USERPROFILE' || up === 'HOME') delete sessionEnv[k];
    }
    sessionEnv.USERPROFILE = env.KIT_AGY_HOME;
    sessionEnv.HOME = env.KIT_AGY_HOME;
  }
  // NG #310: ban unprobed agy print spawns; preflight agy login --status -> PREFLIGHT_LOCAL exit 4, 0 burn/strikes.
  if (provider === 'google') {
    assertAgyRoSettings();
    const probe = typeof agyProbe === 'function' ? agyProbe({ env: sessionEnv }) : probeAgyLoginLocal({ env: sessionEnv });
    if (!probe || !probe.ok) {
      throw Object.assign(new Error(probe?.error || 'agy login --status failed'), {
        preflightLocal: true,
        exitCode: PREFLIGHT_EXIT_CODE,
        code: 'PREFLIGHT_LOCAL',
        billable: false,
        strikes: 0,
      });
    }
  }
  const saved = resumeAnswers && typeof resumeAnswers === 'object' ? resumeAnswers : {};
  for (const { n, q, key } of qs) {
    let answer = typeof saved[n] === 'string' && saved[n] ? saved[n] : '';
    if (!answer) {
      let r;
      for (let attempt = 0; attempt <= MAX_TURNS_RETRIES; attempt++) {
        if (typeof onSpawn === 'function') onSpawn();
        r = run(adapter.cliBin, adapter.askArgs(model, effort, adapter.roFlags), { cwd: projectDir, input: q, encoding: 'utf8', timeout: 600000, env: sessionEnv });
        answer = (r.stdout || '').trim();
        // Intake #150 P6 (NG #308): reject "Full stop:" / "Blocked:" local hook banners as non-answers (exit 4, 0 booking).
        if (isBlockedNonAnswer(answer)) {
          throw Object.assign(new Error(`question ${n}: blocked non-answer rejected: ${answer.slice(0, 120)}`), {
            preflightLocal: true,
            exitCode: PREFLIGHT_EXIT_CODE,
            code: 'PREFLIGHT_LOCAL',
            blockedPrompt: true,
            billable: false,
            stderr: String(r.stderr || ''),
          });
        }
        // A failed session is not an answer: stop rather than save a run that would score as a wrong answer.
        if (/Not logged in/i.test(answer)) {
          if (provider === 'google') {
            throw Object.assign(new Error(`question ${n}: no answer: ${adapter.cliBin} CLI is not logged in. Run agy login and retry.`), { stderr: String(r.stderr || ''), authExpired: true, preflightLocal: true, exitCode: PREFLIGHT_EXIT_CODE });
          }
          const folder = (process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), '.claude')).split(path.sep).join('/');
          throw Object.assign(new Error(`question ${n}: no answer: Claude Code is not logged in for the config folder ${folder}. Run claude, then /login, with CLAUDE_CONFIG_DIR set to that folder, and run recall again.`), { stderr: String(r.stderr || ''), authExpired: true, preflightLocal: true, exitCode: PREFLIGHT_EXIT_CODE });
        }
        // Any non-blocked, logged-in invocation reached the model and is billable (including max-turns retries / non-zero exits).
        if (typeof onBillable === 'function') onBillable();
        if (r.status === 0 && answer) break;
        const stderrText = String(r.stderr || '').trim();
        const errText = (answer || stderrText).trim();
        if (attempt < MAX_TURNS_RETRIES && /Reached max turns/i.test(errText)) continue;
        throw Object.assign(new Error(`question ${n}: no answer (exit ${r.status}): ${errText.slice(0, 200)}`), { stderr: stderrText, signal: r.signal || null, code: r.error?.code || null });
      }
      if (typeof onAnswer === 'function') onAnswer(n, answer);
    }
    lines.push(`## ${n}. ${q}`, '', `Key: ${key}`, '', 'Answer:', '', answer.split('\n').map((l) => '> ' + l).join('\n'), '', 'Score: _', '');
    // Counted, not numbered: a second look asks only some questions (--only).
    console.log(`[${lines.length / 10}/${qs.length}] answered (${answer.length} chars)`);
  }
  return lines;
}

/**
 * EVT-0416/0418 P1 + Intake #150 P1/P2/P6: flat M/G/C bounded async pool (C=4 shadow, max C=8) with
 * ~/kit-probes/ cpSync user-kit installed slot dirs (carrying kit-install.json + .credentials.json),
 * AIMD 8->4->2->1 backpressure on HTTP 429, model-agnostic worker interface, and non-answer rejection.
 */
export async function askAllPool({
  qs,
  projectDir,
  runAsync = null,
  execAsync: execAsyncOpt = null,
  worker = null,
  model = RECALL_MODEL,
  env = process.env,
  noKit = false,
  provider = 'anthropic',
  effort = GATE_MODEL_EFFORTS[model] ?? RECALL_EFFORT,
  concurrency = POOL_CONCURRENCY_DEFAULT,
  jitterRangeMs = [150, 350],
  sourceConfigDir = null,
  probesBaseDir = null,
  requireKitInstall = false,
  onSpawn = null,
  onBillable = null,
  onAnswer = null,
  onAimdStep = null,
  resumeAnswers = null,
  agyProbe = null,
  shadowPath = null,
  runId = null,
  cliVersion = '1.6.1',
  leaks = 0,
  races = 0,
  w13Coverage = 0,
  toolInfoObserved = false,
} = {}) {
  if (!Number.isInteger(concurrency) || concurrency < 1 || concurrency > POOL_CONCURRENCY_MAX) {
    throw new Error(`askAllPool: concurrency must be an integer 1..${POOL_CONCURRENCY_MAX}, got ${concurrency}`);
  }
  const effProvider = worker?.provider || provider;
  const effModel = worker?.model || model;
  const effEffort = worker?.effort || effort;
  const policy = checkRecallModelPolicy(effModel, { context: 'recall:askAllPool' });
  if (!policy.ok) throw Object.assign(new Error(`${policy.code}: ${policy.reason}`), { code: policy.code, bannedModel: policy.banned, exitCode: policy.exitCode });
  const adapter = PROVIDER_ADAPTERS[effProvider];
  if (!adapter) throw new Error(`provider "${String(effProvider).slice(0, 40)}" has no recall adapter`);
  const baseEnv = { ...scrubRecallEnv(env, { noKit, provider: effProvider }).env, ...adapter.promptCacheEnv };
  let agyAuthProbeMs = 0;
  // NG #310: ban unprobed agy print spawns; preflight agy login --status -> PREFLIGHT_LOCAL exit 4, 0 burn/strikes.
  if (effProvider === 'google') {
    assertAgyRoSettings();
    // #166 limit #2: a pooled run probes the sign-in in the arm's own folder (KIT_AGY_HOME) when one is named, as every
    // other agy spawn here does, so a file-backed probe is not refused for a login it never looked at.
    const poolProbeEnv = { ...baseEnv };
    if (env && env.KIT_AGY_HOME) {
      for (const k of Object.keys(poolProbeEnv)) {
        const up = k.toUpperCase();
        if (up === 'USERPROFILE' || up === 'HOME') delete poolProbeEnv[k];
      }
      poolProbeEnv.USERPROFILE = env.KIT_AGY_HOME;
      poolProbeEnv.HOME = env.KIT_AGY_HOME;
    }
    const probe = typeof agyProbe === 'function' ? agyProbe({ env: poolProbeEnv }) : probeAgyLoginLocal({ env: poolProbeEnv });
    if (!probe || !probe.ok) {
      throw Object.assign(new Error(probe?.error || 'agy login --status failed'), {
        preflightLocal: true,
        exitCode: PREFLIGHT_EXIT_CODE,
        code: 'PREFLIGHT_LOCAL',
        billable: false,
        strikes: 0,
      });
    }
    agyAuthProbeMs = Number(probe.authProbeMs) || 0;
  }
  const execAsync = worker?.execute || runAsync || execAsyncOpt || ((cmd, args, opts) => new Promise((resolve) => {
    const child = spawn(cmd, args, { cwd: opts.cwd, env: opts.env, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    const timer = setTimeout(() => { try { child.kill(); } catch { /* ignore */ } }, opts.timeout || 600000);
    child.stdout.on('data', (d) => { stdout += d; });
    child.stderr.on('data', (d) => { stderr += d; });
    child.on('error', (error) => { clearTimeout(timer); resolve({ status: 1, stdout, stderr, signal: null, error }); });
    child.on('close', (status, signal) => { clearTimeout(timer); resolve({ status, stdout, stderr, signal }); });
    if (opts.input !== undefined) child.stdin.end(opts.input);
  }));
  // Intake #150 P1 (NG #306): use ~/kit-probes/ cpSync user-kit installed slot dirs; refuse bare os.tmpdir().
  const probesRoot = path.resolve(probesBaseDir || path.join(os.homedir(), 'kit-probes'));
  const tmpNorm = path.resolve(os.tmpdir());
  const isBareTmp = process.platform === 'win32'
    ? probesRoot.toLowerCase() === tmpNorm.toLowerCase()
    : probesRoot === tmpNorm;
  if (isBareTmp) {
    throw Object.assign(new Error('askAllPool: bare os.tmpdir() is refused for probe slots (use ~/kit-probes/)'), { preflightLocal: true, exitCode: PREFLIGHT_EXIT_CODE });
  }
  const slotRoot = sourceConfigDir ? path.join(probesRoot, `kit-pool-${process.pid}-${crypto.randomBytes(4).toString('hex')}`) : null;
  // R2-a: never fall back to Claude .credentials.json when VENDOR_LOGIN_FILES[effProvider] is null (google/agy).
  const loginFile = Object.hasOwn(VENDOR_LOGIN_FILES, effProvider) ? VENDOR_LOGIN_FILES[effProvider] : '.credentials.json';
  const slotDirs = [];
  const saved = resumeAnswers && typeof resumeAnswers === 'object' ? resumeAnswers : {};
  const answers = new Array(qs.length);
  let nextIdx = 0;
  let activeLimit = concurrency;
  let activeCount = 0;
  let firstErr = null;
  const [minJ, maxJ] = Array.isArray(jitterRangeMs) ? jitterRangeMs : [150, 350];
  const jitter = () => {
    const ms = minJ + (maxJ > minJ ? Math.floor(Math.random() * (maxJ - minJ + 1)) : 0);
    return ms > 0 ? new Promise((res) => setTimeout(res, ms)) : Promise.resolve();
  };
  try {
    if (slotRoot) {
      const hasKitInstall = !noKit && fs.existsSync(path.join(sourceConfigDir, 'kit-install.json'));
      if (requireKitInstall && !noKit && !hasKitInstall) {
        throw Object.assign(new Error(`askAllPool: sourceConfigDir ${sourceConfigDir} is missing kit-install.json`), { preflightLocal: true, exitCode: PREFLIGHT_EXIT_CODE });
      }
      fs.mkdirSync(slotRoot, { recursive: true, mode: 0o700 });
      for (let i = 0; i < concurrency; i++) {
        const sdir = path.join(slotRoot, `slot-${i}`);
        if (hasKitInstall) {
          const excludedGoogleFiles = new Set(['.credentials.json', '.credentials.lock', 'auth.json', 'oauth_creds.json', '.gemini']);
          fs.cpSync(sourceConfigDir, sdir, {
            recursive: true,
            filter: (src) => !(effProvider === 'google' && excludedGoogleFiles.has(path.basename(src))),
          });
        } else {
          fs.mkdirSync(sdir, { mode: 0o700 });
          if (loginFile) {
            const srcLogin = path.join(sourceConfigDir, loginFile);
            if (fs.existsSync(srcLogin)) fs.copyFileSync(srcLogin, path.join(sdir, loginFile));
          }
        }
        if (effProvider === 'google') {
          seedAgyAuthFiles(sourceConfigDir, sdir);
        }
        slotDirs.push(sdir);
      }
    }
    const runSlot = async (slotId) => {
      const slotEnv = { ...baseEnv };
      if (slotDirs[slotId]) {
        if (effProvider === 'google') {
          for (const k of Object.keys(slotEnv)) {
            const up = k.toUpperCase();
            if (up === 'USERPROFILE' || up === 'HOME') delete slotEnv[k];
          }
          slotEnv.USERPROFILE = slotDirs[slotId];
          slotEnv.HOME = slotDirs[slotId];
          if (agyAuthFiles(slotDirs[slotId]).length > 0) {
            slotEnv.AGY_CLI_FORCE_FILE_TOKEN_STORAGE = 'true';
          }
        } else if (adapter.configEnv) {
          slotEnv[adapter.configEnv] = slotDirs[slotId];
        }
        if (effProvider === 'anthropic') slotEnv.KIT_CLAUDE_HOME = slotDirs[slotId];
      } else if (effProvider === 'google' && env && env.KIT_AGY_HOME) {
        for (const k of Object.keys(slotEnv)) {
          const up = k.toUpperCase();
          if (up === 'USERPROFILE' || up === 'HOME') delete slotEnv[k];
        }
        slotEnv.USERPROFILE = env.KIT_AGY_HOME;
        slotEnv.HOME = env.KIT_AGY_HOME;
        if (agyAuthFiles(env.KIT_AGY_HOME).length > 0) {
          slotEnv.AGY_CLI_FORCE_FILE_TOKEN_STORAGE = 'true';
        }
      }
      // NG #310 (M5): probe each Google slot with its actual isolated slotEnv before spawning inside that slot.
      if (effProvider === 'google' && slotDirs[slotId]) {
        const slotProbe = typeof agyProbe === 'function' ? agyProbe({ env: slotEnv }) : probeAgyLoginLocal({ env: slotEnv });
        if (!slotProbe || !slotProbe.ok) {
          const err = Object.assign(new Error(slotProbe?.error || 'agy login --status failed for slot'), {
            preflightLocal: true,
            exitCode: PREFLIGHT_EXIT_CODE,
            code: 'PREFLIGHT_LOCAL',
            billable: false,
            strikes: 0,
          });
          if (!firstErr) firstErr = err;
          return;
        }
      }
      for (;;) {
        if (firstErr) return;
        if (activeCount >= activeLimit) {
          await new Promise((res) => setTimeout(res, 10));
          continue;
        }
        const idx = nextIdx++;
        if (idx >= qs.length) return;
        const { n, q } = qs[idx];
        if (typeof saved[n] === 'string' && saved[n]) {
          answers[idx] = saved[n];
          continue;
        }
        activeCount += 1;
        try {
          if (idx > 0) await jitter();
          // R15-F2: another slot may have hit a 429 or an error during the jitter: spawn no paid call after it.
          if (firstErr) return;
          let answer = '';
          for (let attempt = 0; attempt <= MAX_TURNS_RETRIES; attempt++) {
            if (typeof onSpawn === 'function') onSpawn();
            const r = await execAsync(adapter.cliBin, adapter.askArgs(effModel, effEffort, adapter.roFlags), { cwd: projectDir, input: q, encoding: 'utf8', timeout: 600000, env: slotEnv });
            answer = (r.stdout || '').trim();
            const stderrText = String(r.stderr || '').trim();
            if (isBlockedNonAnswer(answer)) {
              throw Object.assign(new Error(`question ${n}: blocked non-answer rejected: ${answer.slice(0, 120)}`), {
                preflightLocal: true,
                exitCode: PREFLIGHT_EXIT_CODE,
                code: 'PREFLIGHT_LOCAL',
                blockedPrompt: true,
                billable: false,
                stderr: stderrText,
              });
            }
            if (/\b429\b|too many requests|rate.?limit/i.test(stderrText)) {
              activeLimit = aimdStepDown(activeLimit);
              if (typeof onAimdStep === 'function') onAimdStep(activeLimit);
              throw Object.assign(new Error(`question ${n}: HTTP 429 rate limit`), { stderr: stderrText, rateLimited: true, aimdLimit: activeLimit });
            }
            if (/Not logged in/i.test(answer)) {
              throw Object.assign(new Error(`question ${n}: no answer: CLI is not logged in`), { stderr: stderrText, authExpired: true, preflightLocal: true, exitCode: PREFLIGHT_EXIT_CODE });
            }
            if (typeof onBillable === 'function') onBillable();
            if (r.status === 0 && answer) break;
            const errText = (answer || stderrText).trim();
            if (attempt < MAX_TURNS_RETRIES && /Reached max turns/i.test(errText)) continue;
            throw Object.assign(new Error(`question ${n}: no answer (exit ${r.status}): ${errText.slice(0, 200)}`), { stderr: stderrText, signal: r.signal || null, code: r.error?.code || null });
          }
          answers[idx] = answer;
          if (typeof onAnswer === 'function') onAnswer(n, answer);
        } catch (e) {
          if (!firstErr) firstErr = e;
          return;
        } finally {
          activeCount -= 1;
        }
      }
    };
    await Promise.all(Array.from({ length: concurrency }, (_, i) => runSlot(i)));
    if (firstErr) throw firstErr;
    const lines = [];
    for (let i = 0; i < qs.length; i++) {
      const { n, q, key } = qs[i];
      const answer = answers[i] || '';
      lines.push(`## ${n}. ${q}`, '', `Key: ${key}`, '', 'Answer:', '', answer.split('\n').map((l) => '> ' + l).join('\n'), '', 'Score: _', '');
    }
    if (effProvider === 'google' && shadowPath) {
      const { appendAgyCutoverShadowRow } = await import('./recall-auth.mjs');
      const rawForce = Object.entries(baseEnv).find(([k]) => k.toUpperCase() === 'AGY_CLI_FORCE_FILE_TOKEN_STORAGE')?.[1];
      const keyringIso = ['1', 'true'].includes(String(rawForce || '').trim().toLowerCase());
      const res = appendAgyCutoverShadowRow(shadowPath, {
        runId: runId || `agy-${Date.now()}`,
        cliVersion: String(cliVersion || '1.6.1'),
        authProbeMs: agyAuthProbeMs,
        keyringIsolated: keyringIso,
        toolInfoObserved: Boolean(toolInfoObserved),
        races: Math.max(0, Math.round(Number(races) || 0)),
        leaks: Math.max(0, Math.round(Number(leaks) || 0)),
        w13Coverage: typeof w13Coverage === 'number' && Number.isFinite(w13Coverage) ? w13Coverage : 0,
      });
      if (!res || !res.ok) {
        throw Object.assign(new Error(`agy cutover soak row failed: ${res?.error || 'unknown error'}`), { exitCode: 2, hookFault: true });
      }
    }
    return lines;
  } finally {
    if (slotRoot) {
      try { fs.rmSync(slotRoot, { recursive: true, force: true }); } catch { /* best-effort */ }
    }
  }
}

/**
 * One run, start to finish: the checks, the folder, the questions, the saved answers, and the clean up.
 *
 * Args:
 *     ctx: { label, kitDir, noKit, home, osHome, env, text, when, outDir, run, kitTools } - kitTools is kit.mjs's
 *         { releaseState, projectSlug, forget }, and run(cmd, args, opts) returns { status, stdout, stderr }
 *
 * Returns:
 *     the path of the saved run
 */
export function recallRun({ label, kitDir, noKit, home, osHome, env, text, when, outDir, run, kitTools, only = null, rollbackPath, resume = false, onSpawn = null, onBillable = null }) {
  // The build 22 sweep: a saved run is paid for; a rerun or a second look takes a new label.
  if (fs.existsSync(path.join(outDir, `${label}.md`))) throw new Error(`${label} is already saved in ${outDir}: give this run a new label (a second look: cand-<x>-<n>, base-<x>-<n>)`);
  // Intake #133 M1: control arm (--no-kit) skips checkUserLayer; kit arms keep strict checkUserLayer.
  if (!noKit) checkUserLayer(home, osHome);
  checkHome(env);
  // U5: the seat (provider, model, effort) the whole gate runs on, before any folder or session exists.
  const resolved = resolveGateSeat({ env, rollbackPath });
  if (!resolved.ok) throw Object.assign(new Error(resolved.error), { exitCode: resolved.exitCode, hookFault: resolved.hookFault });
  const { provider, model, reasoningOption: effort } = resolved.seat;
  // The CLI's own report of the folder it reads is Claude Code's; another vendor's CLI keeps its sign-in in its own folder.
  if (provider === 'anthropic') checkSessionHome(home, run);
  const kit = path.resolve(kitDir || KIT);
  // K231: checked before the probe exists, so a refused layer leaves nothing behind.
  const layer = armUserLayer({ home, kitDir: kit, noKit, osHome });
  const ckptFile = path.join(outDir, `${label}.ckpt.json`);
  const keysVer = currentVersion(text);
  const kitHead = (() => { try { const r = spawnSync('git', ['--no-replace-objects', 'rev-parse', '--verify', '--quiet', 'HEAD^{commit}'], { cwd: kit, encoding: 'utf8' }); return r.status === 0 ? r.stdout.trim() : 'none'; } catch { return 'none'; } })();
  const kitTree = (() => { try { const r = spawnSync('git', ['--no-replace-objects', 'rev-parse', '--verify', '--quiet', 'HEAD^{tree}'], { cwd: kit, encoding: 'utf8' }); return r.status === 0 ? r.stdout.trim() : 'none'; } catch { return 'none'; } })();
  const rTreeHash = (() => { try { return runnerTreeHash(KIT); } catch { return 'none'; } })();
  const ckptMarker = { keys: keysVer, model, provider, effort, noKit: Boolean(noKit), headSha: kitHead, treeHash: kitTree, runnerTreeHash: rTreeHash };
  let resumeAnswers = {};
  if (resume) {
    const ckptStat = fs.lstatSync(ckptFile, { throwIfNoEntry: false });
    if (ckptStat && (ckptStat.isSymbolicLink() || !ckptStat.isFile())) {
      throw Object.assign(new Error(`resume checkpoint ${ckptFile} is a symlink or non-file`), { exitCode: 2, hookFault: true });
    }
    if (ckptStat) {
      try {
        const prev = JSON.parse(fs.readFileSync(ckptFile, 'utf8'));
        if (prev && JSON.stringify(prev.marker) === JSON.stringify(ckptMarker) && prev.answers && typeof prev.answers === 'object') {
          resumeAnswers = prev.answers;
        }
      } catch { /* corrupt checkpoint starts fresh */ }
    }
  }
  const saveCkpt = (n, ans) => {
    resumeAnswers[n] = ans;
    fs.mkdirSync(outDir, { recursive: true });
    const existing = fs.lstatSync(ckptFile, { throwIfNoEntry: false });
    if (existing && (existing.isSymbolicLink() || !existing.isFile())) {
      throw Object.assign(new Error(`resume checkpoint ${ckptFile} is a symlink or non-file`), { exitCode: 2, hookFault: true });
    }
    const tmp = `${ckptFile}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
    try {
      fs.writeFileSync(tmp, `${JSON.stringify({ marker: ckptMarker, answers: resumeAnswers })}\n`, { flag: 'wx', mode: 0o600 });
      fs.renameSync(tmp, ckptFile);
    } catch (err) {
      try { fs.unlinkSync(tmp); } catch { /* ignore */ }
      throw err;
    }
  };
  const projectDir = probePath(osHome);
  try {
    setupProbe({ dir: projectDir, kitDir: kit, noKit, released: !noKit && !kitTools.releaseState(kit).problems.length, run });
    carryUserLayer(projectDir, layer);
    const cli = `${(run(PROVIDER_ADAPTERS[provider].cliBin, ['--version'], {}).stdout || 'unknown').trim()}; model ${model}, effort ${effort}`;
    const { qs, lines } = prepare({ projectDir, label, home, osHome, text, when, cli, only, userLayer: layer.line, auth: scrubRecallEnv(env, { noKit, provider }).auth, noKit });
    lines.push(...askAll({ qs, projectDir, run, model, env, noKit, provider, effort, onSpawn, onBillable, onAnswer: resume ? saveCkpt : null, resumeAnswers: resume ? resumeAnswers : null }));
    fs.mkdirSync(outDir, { recursive: true });
    const out = path.join(outDir, `${label}.md`);
    fs.writeFileSync(out, lines.join('\n'));
    if (fs.existsSync(ckptFile)) { try { fs.unlinkSync(ckptFile); } catch { /* ignore */ } }
    return out;
  } finally {
    removeProbe({ dir: projectDir, home, slug: kitTools.projectSlug(projectDir), osHome, forget: kitTools.forget });
  }
}

// K137: checked before anything else a run does, so no session is paid for on text CI would refuse.
export function refuseOverCap(kitDir, noKit) {
  if (noKit) return;
  const over = capFaults(kitDir || KIT);
  if (!over.length) return;
  process.stderr.write(`Refused: rule text over its size cap, which CI fails, so a recall run on it would be wasted. Trim it first:\n${over.map((l) => `  ${l}`).join('\n')}\n`);
  process.exit(1);
}

// A hook fault (a linked or non-file ledger or latch, an unknown provider): one JSON line, exit 2.
function hookFaultExit(error) {
  process.stderr.write(`${JSON.stringify({ hookFault: true, exitCode: 2, error: String(error).slice(0, 300) })}\n`);
  process.exit(2);
}

// quota-reset: the owner clears a held head, at a local terminal only.
function quotaResetCli(argv = []) {
  const common = gitCommonDir(KIT);
  if (!common) { console.error('quota-reset: not in a git checkout'); return 1; }
  const ref = argv[0] || 'HEAD';
  if (argv.length > 1 || String(ref).startsWith('-')) { console.error('usage: node scripts/recall.mjs quota-reset [ref]'); return 1; }
  const resolved = spawnSync('git', ['--no-replace-objects', 'rev-parse', '--verify', '--quiet', '--end-of-options', `${ref}^{commit}`], { cwd: KIT, encoding: 'utf8' });
  const head = (resolved.stdout || '').trim();
  if (resolved.status !== 0 || !/^[0-9a-f]{40,64}$/.test(head)) { console.error(`quota-reset: cannot resolve ${ref}`); return 1; }
  const isTTY = !!(process.stdin.isTTY && process.stdout.isTTY);
  // Refused before the ledger is touched: no TTY, CI, or an agent's shell.
  const asked = resetQuotaBreaker({ ledger: { calls: [], failedHeads: [] }, headSha: head, isTTY, env: process.env });
  if (!asked.ok) { console.error(`quota-reset: ${asked.detail}`); return 1; }
  try {
    recordQuota(common, (ledger) => resetQuotaBreaker({ ledger, headSha: head, isTTY, env: process.env }).ledger);
  } catch (e) {
    if (e.hookFault) hookFaultExit(e.message);
    console.error(`quota-reset: ${e.message}`);
    return 1;
  }
  console.log(`quota-reset: ${head.slice(0, 7)} may run again`);
  return 0;
}

/**
 * The folder an arm's kit user layer sits in, found the way kit.mjs finds the Claude folder. An arm on another vendor holds
 * no Claude variable (recall-arms.mjs keeps them out of it), so its own config folder, where its user layer was installed,
 * stands in.
 */
export function armHome(env, provider = 'anthropic') {
  const cfgEnv = PROVIDER_ADAPTERS[provider]?.configEnv;
  const own = provider === 'google'
    ? (env.KIT_AGY_HOME || env.USERPROFILE || env.HOME)
    : (provider !== 'anthropic' && cfgEnv ? env[cfgEnv] : undefined);
  return env.KIT_CLAUDE_HOME || env.CLAUDE_CONFIG_DIR || own || path.join(os.homedir(), '.claude');
}

function resetLatchCli(kind) {
  const common = gitCommonDir(KIT);
  if (!common) { console.error(`${kind}: not in a git checkout`); return 1; }
  const isTTY = !!(process.stdin.isTTY && process.stdout.isTTY);
  const res = kind === 'reset-breaker-latch'
    ? resetBreakerRollbackLatch({ commonDir: common, env: process.env, isTTY })
    : resetRecallLicenceLatch({ commonDir: common, env: process.env, isTTY });
  if (res.hookFault) hookFaultExit(res.detail);
  if (!res.ok) { console.error(`${kind}: ${res.detail}`); return 1; }
  console.log(`${kind}: ${res.existed ? 'cleared' : 'already absent'}`);
  return 0;
}

function liftTripLatchCli(argv = []) {
  const common = gitCommonDir(KIT);
  if (!common) { console.error('lift-trip-latch: not in a git checkout'); return 1; }
  let resolution = '';
  let note = '';
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === '--resolution' && argv[i + 1]) resolution = argv[++i];
    else if (argv[i] === '--note' && argv[i + 1]) note = argv[++i];
    else { console.error('usage: node scripts/recall.mjs lift-trip-latch --resolution fixed|planned --note "<reason>"'); return 1; }
  }
  const isTTY = !!(process.stdin.isTTY && process.stdout.isTTY);
  const res = liftTripLatch({ commonDir: common, resolution, note, isTTY, env: process.env, kitDir: KIT });
  if (res.hookFault) hookFaultExit(res.detail);
  if (!res.ok) { console.error(`lift-trip-latch: ${res.detail}`); return 1; }
  console.log(`lift-trip-latch: lifted (${res.resolution})`);
  return 0;
}

export const PREFLIGHT_SCHEMA = 1;

/**
 * #215 Track B: a release clone made for a base arm must carry a GitHub origin, or gh cannot name the repo whose CI the run
 * waits on (the relClone that had none reached the C1 guard blind). Reads only: git remote get-url.
 *
 * Args:
 *     kitDir: the clone's folder
 *     opts: { run } the spawn, for tests
 *
 * Returns:
 *     { ok, url, error }
 */
export function checkRelCloneOrigin(kitDir, { run = null } = {}) {
  const exec = typeof run === 'function' ? run : ((cmd, args, opts) => spawnSync(cmd, args, { encoding: 'utf8', timeout: 5000, windowsHide: true, ...opts }));
  const r = exec('git', ['remote', 'get-url', 'origin'], { cwd: kitDir });
  const url = String((r && r.stdout) || '').trim();
  if (!r || r.status !== 0 || !url) return { ok: false, url: '', error: 'the kit clone has no origin remote' };
  if (!/^(?:https:\/\/|git@|ssh:\/\/git@)github\.com[/:][\w.-]+\/[\w.-]+?(?:\.git)?\/?$/.test(url)) return { ok: false, url: url.slice(0, 120), error: 'the kit clone origin is not a GitHub repository' };
  return { ok: true, url: url.slice(0, 120), error: null };
}

/**
 * #215 Track B: the quota and latch half of --preflight-only, shared with recall-behave. It reads the ledger, the trip latch
 * and the breaker latch and decides exactly as reserveQuota would, and writes nothing: no booking, no trip latch row, no
 * prune, no shadow row.
 *
 * Returns:
 *     { ok, code, detail, hookFault }
 */
export function preflightQuotaCheck({ commonDir, plannedCalls, headSha, gradedTreeHash = null, seatHash = null, arm = null, fullSweep = true, env = process.env, nowMs = Date.now(), kitDir = KIT } = {}) {
  if (!commonDir) return { ok: true, code: null, detail: 'no git common folder: no shared ledger to read', hookFault: false };
  const q = readQuota(commonDir);
  if (!q.ok) return { ok: false, code: q.hookFault ? 'QUOTA_FAULT' : 'QUOTA_BAD', detail: String(q.error), hookFault: Boolean(q.hookFault) };
  const trip = inspectTripLatch(tripLatchFileFor(commonDir));
  if (trip.hookFault) return { ok: false, code: trip.code || 'TRIP_LATCH_FAULT', detail: String(trip.error), hookFault: true };
  const breaker = inspectBreakerRollbackLatch(path.join(commonDir, BREAKER_ROLLBACK_FILE));
  if (breaker.hookFault) return { ok: false, code: 'BREAKER_LATCH_FAULT', detail: String(breaker.error), hookFault: true };
  const d = quotaDecision({ ledger: q.ledger, plannedCalls, headSha, gradedTreeHash, seatHash, runnerHash: runnerTreeHash(kitDir), arm, nowMs, breakerRollback: breaker.strictOneStrike, fullSweep, isTTY: false, env, dayCap: resolveDayCap(kitDir), tripLatch: trip });
  return { ok: Boolean(d.ok), code: d.code || null, detail: String(d.detail || ''), hookFault: false };
}

/**
 * #215 Track B: --preflight-only. Every refusal a real run would make before it books a call, with nothing written: no
 * latch, no cache, no shadow row, no booking, no session, no home folder touched. commonDir is null on the seat and the model
 * policy (so neither appends an audit line), and the CI check is readOnly. Exit 0 ready, 1 not (4 is folded into 1).
 *
 * Args:
 *     opts: { label, kitDir, noKit, env, run, ciStatus, nowMs, kitRoot }
 *
 * Returns:
 *     { preflightSchema, ok, exitCode, hookFault, label, head, provider, model, readOnly, checks }
 */
export function preflightOnly({ label = 'preflight', kitDir = null, noKit = false, env = process.env, run = null, ciStatus = null, nowMs = Date.now(), kitRoot = KIT } = {}) {
  const checks = [];
  let hookFault = false;
  const clean = (v) => String(v ?? '').replace(/[^\x20-\x7e]/g, '?').slice(0, 200);
  const add = (name, ok, detail = '') => { checks.push({ name, ok: Boolean(ok), detail: clean(detail) }); return Boolean(ok); };
  const done = (head = '', seat = null) => {
    const ok = checks.every((c) => c.ok);
    return { preflightSchema: PREFLIGHT_SCHEMA, ok, exitCode: ok ? 0 : 1, hookFault, label: clean(label), head, provider: seat ? seat.provider : '', model: seat ? seat.model : '', readOnly: true, checks };
  };
  const kit = path.resolve(kitDir || kitRoot);
  const samePath = (a, b) => (process.platform === 'win32' ? path.resolve(a).toLowerCase() === path.resolve(b).toLowerCase() : path.resolve(a) === path.resolve(b));
  const isRelBase = !noKit && !samePath(kit, kitRoot);
  const common = gitCommonDir(kitRoot);
  const exec = typeof run === 'function' ? run : ((cmd, args, opts) => spawnSync(cmd, args, { encoding: 'utf8', timeout: 15000, windowsHide: true, ...opts }));
  const rollbackPath = common ? path.join(common, ROLLBACK_LATCH_FILE) : undefined;
  const licenceRollbackPath = common ? path.join(common, RECALL_LICENCE_ROLLBACK_FILE) : undefined;
  const shadowMode = readRecallShadowMode(kitRoot);
  const autoDef = env && env.KIT_RECALL_AUTO_DEFAULT === '1'
    ? resolveAutoDefaultSeat({ cwd: kitRoot, env, rollbackPath, licenceRollbackPath, soakPassed: shadowMode === 'enforce' })
    : null;
  if (autoDef && autoDef.hookFault) { hookFault = true; add('seat', false, autoDef.error); return done(); }
  const seatRes = autoDef && autoDef.ok ? { ok: true, seat: autoDef.seat } : resolveGateSeat({ env, rollbackPath, commonDir: null });
  if (!seatRes.ok) { hookFault = Boolean(seatRes.hookFault); add('seat', false, seatRes.error); return done(); }
  const seat = seatRes.seat;
  add('seat', true, `${seat.provider} ${seat.model}`);
  const policy = checkRecallModelPolicy(seat.model, { context: 'recall:preflight', commonDir: null });
  if (!add('model-policy', policy.ok, policy.ok ? seat.model : `${policy.code}: ${policy.reason}`)) return done('', seat);
  const text = fs.readFileSync(QUESTIONS, 'utf8');
  const planned = questionCount(text, currentVersion(text));
  const spend = evaluateProviderSpendCap({ provider: seat.provider, dailySpentUsd: readTodayProviderSpendUsd(seat.provider), plannedRunUsd: estimatePlannedRunUsd(seat.provider, planned), kitDir: kitRoot, commonDir: null, strictConfig: true });
  if (!add('spend-cap', spend.ok, spend.ok ? '' : `${spend.code}: ${spend.detail}`)) { hookFault = true; return done('', seat); }
  if (common) {
    const lic = inspectRecallLicenceLatch(licenceRollbackPath);
    if (lic.hookFault) hookFault = true;
    add('licence-latch', !lic.hookFault && !(lic.forceSerial && seat.provider !== 'anthropic'), lic.error || (lic.forceSerial ? 'tripped: only anthropic C=1 runs' : ''));
  }
  const caps = noKit ? [] : capFaults(kit);
  add('rule-caps', caps.length === 0, caps.join('; '));
  const head = String((exec('git', ['rev-parse', 'HEAD'], { cwd: noKit ? kitRoot : kit }).stdout) || '').trim();
  if (!add('head', isHeadSha(head), isHeadSha(head) ? head.slice(0, 12) : 'the kit HEAD is not a commit sha')) return done('', seat);
  let treeHash = null;
  let ciTree = null;
  try { treeHash = gradedTreeHash(head, { cwd: noKit ? kitRoot : kit }); add('graded-tree', true, treeHash.slice(0, 12)); } catch (e) { add('graded-tree', noKit, e.message); }
  try { ciTree = ciTreeHash(head, { cwd: noKit ? kitRoot : kit }); add('ci-tree', true, ciTree.slice(0, 12)); } catch (e) { add('ci-tree', noKit, e.message); }
  if (isRelBase) {
    const origin = checkRelCloneOrigin(kit, { run });
    add('rel-clone-origin', origin.ok, origin.ok ? origin.url : origin.error);
  }
  if (!noKit) {
    const ci = checkHeadCiGreenForRecall({ headSha: head, gradedTreeHash: treeHash, ciTreeHash: ciTree, cwd: kit, commonDir: common, readOnly: true, run, ciStatus, env, build: label, nowMs });
    if (ci.hookFault) hookFault = true;
    add('head-ci-green', ci.ok, ci.ok ? (ci.reusedGreenTree ? 'green (cached tree)' : 'green') : ci.error);
  }
  const quota = preflightQuotaCheck({ commonDir: common, plannedCalls: planned, headSha: head, gradedTreeHash: treeHash, seatHash: seat.seatHash, arm: noKit ? 'control' : (isRelBase ? 'base' : 'cand'), fullSweep: !noKit && !isRelBase, env, nowMs, kitDir: kitRoot });
  if (quota.hookFault) hookFault = true;
  add('quota', quota.ok, quota.ok ? quota.detail : `${quota.code}: ${quota.detail}`);
  return done(head, seat);
}

async function main(argv) {
  const parsedArgs = parseRunArgs(argv);
  if (parsedArgs.preflightOnly) {
    const res = preflightOnly({ label: parsedArgs.label, kitDir: parsedArgs.kitDir, noKit: parsedArgs.noKit, env: process.env });
    console.log(JSON.stringify(res));
    process.exitCode = res.exitCode;
    return;
  }
  const { label, kitDir, noKit, only, allowSeniorProbe, secondSweep = false, resume = false, outDir = OUT_DIR, concurrency, transport } = parsedArgs;
  refuseOverCap(kitDir, noKit);
  // Pillar 5 + Intake #133 M1/M2/M3/M6/M7 + EVT-0418 latches in the git common folder.
  const common = gitCommonDir(KIT);
  // R1-F2: the git-common latch is always read; KIT_RECALL_PROVIDER_ROLLBACK_FILE is added to it inside resolveGateSeat.
  const rollbackPath = common ? path.join(common, ROLLBACK_LATCH_FILE) : undefined;
  const breakerRollbackPath = common ? path.join(common, BREAKER_ROLLBACK_FILE) : undefined;
  const licenceRollbackPath = common ? path.join(common, RECALL_LICENCE_ROLLBACK_FILE) : undefined;
  let booked = false;
  let spawnedCalls = 0;
  let billableCalls = 0;
  let effectiveConcurrency = 1;
  let head = '';
  let runId = null;
  let rHash = null;
  let treeHash = null;
  let fullSweep = false;
  let seat = null;
  let effectiveTransport = 'cli';
  let httpsSelection = null;
  let isolationShadowEmitted = false;
  let totalLeakHits = 0;
  let lastR7Taint = 0;
  const run = (cmd, args, opts) => spawnSync(cmd, args, { encoding: 'utf8', ...opts });
  try {
    // M1: all local preflights run BEFORE reserveQuota (!booked && spawnedCalls === 0 -> 0 burn).
    const shadowMode = readRecallShadowMode(KIT);
    const autoDef = process.env.KIT_RECALL_AUTO_DEFAULT === '1'
      ? resolveAutoDefaultSeat({ cwd: KIT, env: process.env, rollbackPath, licenceRollbackPath, soakPassed: shadowMode === 'enforce' })
      : null;
    if (autoDef && autoDef.hookFault) hookFaultExit(autoDef.error);
    seat = autoDef && autoDef.ok ? { ok: true, seat: autoDef.seat } : resolveGateSeat({ env: process.env, rollbackPath, commonDir: common });
    if (!seat.ok && seat.hookFault) hookFaultExit(seat.error);
    if (!seat.ok) throw new Error(seat.error);
    const spendCapCheck = evaluateProviderSpendCap({ provider: seat.seat.provider, dailySpentUsd: 0, plannedRunUsd: 0, kitDir: KIT, commonDir: common, strictConfig: true });
    if (!spendCapCheck.ok) hookFaultExit(`${spendCapCheck.code}: ${spendCapCheck.detail}`);
    effectiveConcurrency = concurrency ?? (autoDef && autoDef.ok ? autoDef.concurrency : 1);
    if (licenceRollbackPath) {
      const licLatch = inspectRecallLicenceLatch(licenceRollbackPath);
      if (licLatch.hookFault) hookFaultExit(licLatch.error);
      if (licLatch.forceSerial) {
        effectiveConcurrency = 1;
        if (seat.seat.provider !== 'anthropic') {
          throw new Error('evt-0418 recall rollback latch is tripped: only anthropic C=1 runs');
        }
      }
    }
    const home = armHome(process.env, seat.seat.provider);
    const authMode = readRecallAuthMode(KIT);
    effectiveTransport = resolveEffectiveTransport({ authMode, transport, env: process.env });
    if (effectiveTransport === 'cli') {
      if (!noKit) checkUserLayer(home);
    }
    try { checkGateHome(home); } catch (e) { throw Object.assign(e, { preflightLocal: noKit }); }
    if (effectiveTransport === 'cli') {
      checkHome(process.env);
    }
    const kit = path.resolve(kitDir || KIT);
    armUserLayer({ home, kitDir: kit, noKit });
    if (effectiveTransport === 'cli' && seat.seat.provider === 'anthropic') {
      try { checkSessionHome(home, run); } catch (e) { throw Object.assign(e, { preflightLocal: true }); }
    }
    if (effectiveTransport === 'cli' && seat.seat.provider === 'google') {
      assertAgyRoSettings();
    }
    if (fs.existsSync(path.join(outDir, `${label}.md`))) {
      throw new Error(`${label} is already saved in ${outDir}: give this run a new label`);
    }
    const text = fs.readFileSync(QUESTIONS, 'utf8');
    if (effectiveTransport === 'https') {
      const authMod = await import('./recall-auth.mjs');
      const runnerMod = await import('./recall-api-runner.mjs');
      const preHead = common ? (spawnSync('git', ['rev-parse', 'HEAD'], { cwd: noKit ? KIT : kit, encoding: 'utf8' }).stdout || '').trim() : '';
      const existingCooldowns = common ? readVendorCooldowns(common) : {};
      const failoverOrder = resolveHttpsFailoverOrder({
        seat: seat.seat,
        autoDef,
        env: process.env,
        rollbackPath,
        licenceRollbackPath,
        baseRef: 'HEAD',
        cwd: KIT,
        vendors: authMod.VENDORS,
      });
      httpsSelection = await authMod.selectVendorWithFailover({
        order: failoverOrder,
        env: process.env,
        vaultPath: authMod.defaultVaultPath(),
        probeDir: null,
        mode: authMode,
        cooldowns: existingCooldowns,
        headSha: preHead,
        parkedPath: common ? path.join(common, RECALL_PARKED_FILE) : null,
      });
      if (common && httpsSelection.cooldowns) {
        for (const [vp, until] of Object.entries(httpsSelection.cooldowns)) {
          if (until > Date.now() && !existingCooldowns[vp]) recordVendorCooldown(common, vp);
        }
      }
      if (httpsSelection.hookFault) {
        throw Object.assign(new Error(httpsSelection.error), { hookFault: true, exitCode: 2 });
      }
      if (!httpsSelection.ok) {
        if (common) {
          runnerMod.appendIsolationShadowRow(common, {
            runId: `h-${process.pid}`,
            provider: seat.seat.provider,
            transport: 'https',
            authSource: 'none',
            authClass: 'none',
            hops: httpsSelection.hops,
            taint: 0,
            preflightMs: httpsSelection.preflightMs,
            exitCode: httpsSelection.exitCode,
            booked: false,
            strikes: 0,
            leakHits: 0,
            canary: false,
            parityOk: false,
          });
          isolationShadowEmitted = true;
        }
        process.stderr.write(`PREFLIGHT_PARKED: all recall vendors unavailable; parked with exit ${httpsSelection.exitCode}\n`);
        process.exit(httpsSelection.exitCode);
      }
    }
    // Loaded here so the gate command runs only this file's code.
    const kitTools = await import('./kit.mjs');
    const isReleasedBaseKit = !noKit && path.resolve(kit) !== path.resolve(KIT) && !kitTools.releaseState(kit).problems.length;
    const totalQ = questionCount(text, currentVersion(text));
    fullSweep = !only || only.length >= totalQ;
    const planned = (only ? only.length : totalQ) + (effectiveTransport === 'https' ? 1 : 0);
    const activeProvider = httpsSelection?.provider || seat.seat.provider;
    const activeModel = (effectiveTransport === 'https' && httpsSelection && httpsSelection.provider !== seat.seat.provider)
      ? PROVIDER_ADAPTERS[httpsSelection.provider].defaultModel
      : seat.seat.model;
    const activeModelPolicy = checkRecallModelPolicy(activeModel, { context: 'recall:activeModel', commonDir: common, logStderr: true });
    if (!activeModelPolicy.ok) {
      throw new Error(`${activeModelPolicy.code}: ${activeModelPolicy.reason}`);
    }
    const liveSpendCap = evaluateProviderSpendCap({
      provider: activeProvider,
      dailySpentUsd: readTodayProviderSpendUsd(activeProvider),
      plannedRunUsd: estimatePlannedRunUsd(activeProvider, planned),
      kitDir: KIT,
      commonDir: common,
      strictConfig: true,
    });
    if (!liveSpendCap.ok) hookFaultExit(`${liveSpendCap.code}: ${liveSpendCap.detail}`);
    if (common) {
      head = (spawnSync('git', ['rev-parse', 'HEAD'], { cwd: noKit ? KIT : kit, encoding: 'utf8' }).stdout || '').trim();
      // R15-F2: an unreadable head would book and key the breaker on '': refuse before any reserve.
      if (!isHeadSha(head)) {
        process.stderr.write(`PREFLIGHT_LOCAL: the kit HEAD is not a commit sha (${JSON.stringify(head.slice(0, 20))})\n`);
        process.exit(PREFLIGHT_EXIT_CODE);
      }
      try {
        treeHash = gradedTreeHash(head, { cwd: noKit ? KIT : kit });
      } catch (e) {
        if (fullSweep && !noKit) throw new Error(`graded tree hash failed for full sweep (fail-closed): ${e.message}`);
        treeHash = null;
      }
      if (!noKit) {
        let ciTree = null;
        try { ciTree = ciTreeHash(head, { cwd: kit }); } catch { ciTree = null; }
        const ciGuard = checkHeadCiGreenForRecall({ headSha: head, gradedTreeHash: treeHash, ciTreeHash: ciTree, cwd: kit, commonDir: common, run, env: process.env, build: label });
        if (ciGuard.hookFault) hookFaultExit(ciGuard.error);
        if (!ciGuard.ok) throw new Error(ciGuard.error);
      }
      await emitRecallBuildStage(common, { buildKey: label, stage: 'recall', head, detail: `start ${seat.seat.model}` });
      rHash = runnerTreeHash(KIT);
      const bLatch = inspectBreakerRollbackLatch(breakerRollbackPath);
      if (bLatch.hookFault) hookFaultExit(bLatch.error);
      runId = `w-${process.pid}-${crypto.randomBytes(4).toString('hex')}`;
      const runArm = noKit ? 'control' : (isReleasedBaseKit ? 'base' : 'cand');
      let d;
      try {
        d = reserveQuota(common, { plannedCalls: planned, headSha: head, gradedTreeHash: treeHash, seatHash: seat.seat.seatHash, runnerHash: rHash, runId, arm: runArm, nowMs: Date.now(), allowSeniorProbe, breakerRollback: bLatch.strictOneStrike, secondSweepApproved: secondSweep, fullSweep: fullSweep && !noKit, isTTY: !!(process.stdin.isTTY && process.stdout.isTTY), env: process.env, kitDir: KIT });
      } catch (e) {
        if (e.hookFault) hookFaultExit(e.message);
        throw e;
      }
      if (!d.ok) throw new Error(`the shared quota ledger refuses this run: ${d.detail}`);
      booked = true;
    }
    // Cap live concurrency to evaluateRecallPoolSoak (C=1 rollback, C=4 shadow, C=8 ONLY post-soak + owner yes).
    let poolCap = POOL_CONCURRENCY_DEFAULT;
    try {
      const gateMod = await import('./recall-gate.mjs');
      const soakFile = common ? path.join(common, gateMod.RECALL_POOL_SOAK_BASENAME) : null;
      const readRes = soakFile ? gateMod.readRecallPoolSoakRows(soakFile) : { ok: true, rows: [] };
      const poolEval = gateMod.evaluateRecallPoolSoak({ poolRuns: readRes.rows || [], commonDir: common, ownerApproved: false });
      poolCap = poolEval.poolConcurrency;
    } catch { poolCap = POOL_CONCURRENCY_DEFAULT; }
    effectiveConcurrency = Math.min(effectiveConcurrency, poolCap);
    let out;
    let aimdMinObserved = effectiveConcurrency;
    if (effectiveTransport === 'https' && httpsSelection) {
      const runnerMod = await import('./recall-api-runner.mjs');
      const sel = httpsSelection;
      const projectDir = probePath(os.homedir());
      const { createRequire } = await import('node:module');
      const kitTemp = createRequire(import.meta.url)('../project/.claude/kit-temp.cjs');
      const isoTmpDir = kitTemp.makeTemp('kit-recall-iso-');
      try {
        setupProbe({ dir: projectDir, kitDir: kit, noKit, released: !noKit && !kitTools.releaseState(kit).problems.length, run });
        const layer = armUserLayer({ home, kitDir: kit, noKit, osHome: os.homedir() });
        const cuesOff = process.env.KIT_RULE_CUES === 'off';
        const ctx = runnerMod.loadCleanRoomContext({ probeDir: projectDir, userLayerText: layer.text, cuesOff });
        const activeModel = sel.provider === seat.seat.provider ? seat.seat.model : PROVIDER_ADAPTERS[sel.provider].defaultModel;
        const r7 = await runnerMod.runR7CanaryCheck({
          probeDir: projectDir,
          askFn: (q) => {
            if (booked && common && runId) {
              try { recordQuotaSpawn(common, runId); } catch { /* a missed count never stops a paid run */ }
            }
            return runnerMod.runCleanRoomQuestion({
              provider: sel.provider,
              model: activeModel,
              auth: sel.auth,
              systemPrompt: ctx.systemPrompt,
              question: q,
              probeDir: projectDir,
              isoTmpDir,
              cuesOff,
              booked,
              kitDir: KIT,
            });
          },
        });
        spawnedCalls += Number(r7.httpCalls || 1);
        billableCalls += Number(r7.httpCalls || 1);
        lastR7Taint = Number(r7.taint || 0);
        if (!r7.ok) {
          if (r7.hookFault) {
            throw Object.assign(new Error(`R7 isolation check failed: ${r7.reason}`), {
              hookFault: true,
              exitCode: 2,
              code: r7.code,
              taint: r7.taint,
            });
          }
          throw Object.assign(new Error(`R7 isolation check failed: ${r7.reason}`), {
            rateLimited: r7.code === 'POST_BOOK_429' || r7.code === 'PRE_BOOK_429',
            exitCode: r7.exitCode,
            code: r7.code,
            taint: r7.taint,
          });
        }
        const cli = `https-clean-room; provider ${sel.provider}, model ${activeModel}`;
        const { qs, lines } = prepare({ projectDir, label, home, osHome: os.homedir(), text, when: new Date().toISOString(), cli, only, userLayer: layer.line, auth: sel.auth.authSource, noKit });
        let leakHits = 0;
        for (const { n, q, key } of qs) {
          if (booked && common && runId) {
            try { recordQuotaSpawn(common, runId); } catch { /* a missed count never stops a paid run */ }
          }
          const ans = await runnerMod.runCleanRoomQuestion({
            provider: sel.provider,
            model: activeModel,
            auth: sel.auth,
            systemPrompt: ctx.systemPrompt,
            question: q,
            probeDir: projectDir,
            isoTmpDir,
            cuesOff,
            booked,
            kitDir: KIT,
          });
          spawnedCalls += Number(ans.turns || 1);
          billableCalls += Number(ans.turns || 1);
          leakHits += Number(ans.leakHits || 0);
          totalLeakHits = leakHits;
          if (!ans.ok) {
            if (ans.hookFault) {
              throw Object.assign(new Error(`question ${n}: ${ans.code}`), {
                hookFault: true,
                exitCode: 2,
                code: ans.code,
                leakHits: Number(ans.leakHits || 0),
              });
            }
            throw Object.assign(new Error(`question ${n}: ${ans.code}`), {
              rateLimited: ans.code === 'POST_BOOK_429' || ans.code === 'PRE_BOOK_429',
              exitCode: ans.exitCode,
              code: ans.code,
              leakHits: Number(ans.leakHits || 0),
            });
          }
          lines.push(`## ${n}. ${q}`, '', `Key: ${key}`, '', 'Answer:', '', ans.answer.split('\n').map((l) => '> ' + l).join('\n'), '', 'Score: _', '');
        }
        fs.mkdirSync(outDir, { recursive: true });
        out = path.join(outDir, `${label}.md`);
        fs.writeFileSync(out, lines.join('\n'));
        if (common) {
          runnerMod.appendIsolationShadowRow(common, {
            runId: runId || `h-${process.pid}`,
            provider: sel.provider,
            transport: 'https',
            authSource: sel.auth.authSource,
            authClass: sel.auth.authClass,
            hops: sel.hops,
            taint: r7.taint,
            preflightMs: sel.preflightMs,
            exitCode: 0,
            booked,
            strikes: 0,
            leakHits,
            canary: false,
            parityOk: false,
          });
          isolationShadowEmitted = true;
        }
      } finally {
        try { fs.rmSync(isoTmpDir, { recursive: true, force: true }); } catch { /* best-effort */ }
        removeProbe({ dir: projectDir, home, slug: kitTools.projectSlug(projectDir), osHome: os.homedir(), forget: kitTools.forget });
      }
    } else if (effectiveConcurrency > 1) {
      const projectDir = probePath(os.homedir());
      try {
        setupProbe({ dir: projectDir, kitDir: kit, noKit, released: !noKit && !kitTools.releaseState(kit).problems.length, run });
        const layer = armUserLayer({ home, kitDir: kit, noKit, osHome: os.homedir() });
        carryUserLayer(projectDir, layer);
        const { provider, model, reasoningOption: effort } = seat.seat;
        const cli = `${(run(PROVIDER_ADAPTERS[provider].cliBin, ['--version'], {}).stdout || 'unknown').trim()}; model ${model}, effort ${effort}`;
        const { qs, lines } = prepare({ projectDir, label, home, osHome: os.homedir(), text, when: new Date().toISOString(), cli, only, userLayer: layer.line, auth: scrubRecallEnv(process.env, { noKit, provider }).auth, noKit });
        const orderedQs = orderQuestionsTier0First(qs, parseGateIdMap(text));
        const agyShadowPath = (provider === 'google' && common)
          ? path.join(common, 'shadow', 'shadow-intake-151-agy-cutover.jsonl')
          : null;
        const poolLines = await askAllPool({
          qs: orderedQs,
          projectDir,
          model,
          env: process.env,
          noKit,
          provider,
          effort,
          concurrency: effectiveConcurrency,
          sourceConfigDir: home,
          requireKitInstall: !noKit,
          shadowPath: agyShadowPath,
          runId: runId || label,
          leaks: totalLeakHits,
          races: 0,
          w13Coverage: 0,
          toolInfoObserved: false,
          onSpawn: () => { spawnedCalls += 1; if (booked && common && runId) { try { recordQuotaSpawn(common, runId); } catch { /* a missed count never stops a paid run */ } } },
          onBillable: () => { billableCalls += 1; },
          onAimdStep: (lim) => { aimdMinObserved = Math.min(aimdMinObserved, lim); },
        });
        lines.push(...poolLines);
        fs.mkdirSync(outDir, { recursive: true });
        out = path.join(outDir, `${label}.md`);
        fs.writeFileSync(out, lines.join('\n'));
        try {
          const gateMod = await import('./recall-gate.mjs');
          const emitRes = gateMod.emitRecallPoolSoakRow({
            runId: runId || label,
            canary: process.env.KIT_SHADOW_CANARY === '1',
            concurrency: effectiveConcurrency,
            aimdMin: aimdMinObserved,
            races: 0,
            blockedPrompts: 0,
            phantomCalls: Math.max(0, spawnedCalls - billableCalls),
            leaks: totalLeakHits,
            w13Coverage: 1,
          }, { commonDir: common, env: process.env });
          if (emitRes && emitRes.hookFault) process.stderr.write(`recall-pool-soak fault: ${emitRes.error}\n`);
        } catch { /* fail-open shadow telemetry */ }
      } finally {
        removeProbe({ dir: projectDir, home, slug: kitTools.projectSlug(projectDir), osHome: os.homedir(), forget: kitTools.forget });
      }
    } else {
      out = recallRun({ label, kitDir, noKit, home, osHome: os.homedir(), env: process.env, text, when: new Date().toISOString(), outDir, run, kitTools, only, rollbackPath, resume, onSpawn: () => { spawnedCalls += 1; if (booked && common && runId) { try { recordQuotaSpawn(common, runId); } catch { /* a missed count never stops a paid run */ } } }, onBillable: () => { billableCalls += 1; } });
    }
    if (booked && common && runId) reconcileQuotaCalls(common, { runId, actualBillableCalls: billableCalls, actualSpawnedCalls: spawnedCalls });
    if (booked && common && head && fullSweep && treeHash && !noKit) {
      try { recordSweep(common, { gradedTreeHash: treeHash, runId, arm: label, completedArms: 1 }); } catch { /* best-effort sweep lock */ }
    }
    console.log(`saved ${out}`);
  } catch (e) {
    if (booked && common && runId) {
      try { reconcileQuotaCalls(common, { runId, actualBillableCalls: billableCalls, actualSpawnedCalls: spawnedCalls }); } catch { /* keep booking */ }
    }
    if (effectiveConcurrency > 1 && common) {
      try {
        const gateMod = await import('./recall-gate.mjs');
        const emitRes = gateMod.emitRecallPoolSoakRow({
          runId: runId || label,
          canary: process.env.KIT_SHADOW_CANARY === '1',
          concurrency: effectiveConcurrency,
          aimdMin: Number(e?.aimdLimit || effectiveConcurrency),
          races: e?.authExpired ? 1 : 0,
          blockedPrompts: e?.blockedPrompt ? 1 : 0,
          phantomCalls: Math.max(0, spawnedCalls - billableCalls),
          leaks: Math.max(totalLeakHits, Number(e?.leakHits || 0)),
          w13Coverage: 0,
        }, { commonDir: common, env: process.env });
        if (emitRes && emitRes.hookFault) process.stderr.write(`recall-pool-soak fault: ${emitRes.error}\n`);
      } catch { /* best-effort failure telemetry */ }
    }
    const activeProvider = httpsSelection?.provider || seat?.seat?.provider || 'anthropic';
    if (effectiveTransport === 'https' && common && !isolationShadowEmitted) {
      try {
        const runnerMod = await import('./recall-api-runner.mjs');
        const failExitCode = e?.hookFault
          ? 2
          : (e?.code === 'GARBLED_RESPONSE'
            ? PREFLIGHT_EXIT_CODE
            : (Number.isInteger(e?.exitCode) ? e.exitCode : (booked ? 1 : PREFLIGHT_EXIT_CODE)));
        runnerMod.appendIsolationShadowRow(common, {
          runId: runId || `h-${process.pid}`,
          provider: activeProvider,
          transport: 'https',
          authSource: httpsSelection?.auth?.authSource || 'none',
          authClass: httpsSelection?.auth?.authClass || 'none',
          hops: httpsSelection?.hops || 0,
          taint: Number(e?.taint ?? lastR7Taint ?? 0),
          preflightMs: httpsSelection?.preflightMs || 0,
          exitCode: failExitCode,
          booked,
          strikes: booked ? 1 : 0,
          leakHits: Math.max(totalLeakHits, Number(e?.leakHits || 0)),
          canary: false,
          parityOk: false,
        });
        isolationShadowEmitted = true;
      } catch { /* best-effort telemetry on failure path */ }
    }
    if (e && e.hookFault) {
      if (!noKit && booked && common && head) {
        try {
          holdQuotaHead(common, head, { runnerHash: rHash, suite: 'wording', arm: label, isNoKitControl: Boolean(noKit), stderr: '', breakerRollback: true, breakerRollbackPath });
        } catch { /* hold best-effort before hookFault exit */ }
      }
      hookFaultExit(e.message);
    }
    if (e && e.rateLimited) {
      handleRateLimit429({ provider: activeProvider, booked, spawnedCalls });
      if (common) {
        try { recordVendorCooldown(common, activeProvider); } catch { /* best-effort */ }
      }
    }
    const cls = classifyPreflightExit({ booked, spawnedCalls, billableCalls, error: e });
    if (!noKit && cls.tripBreaker && common && head) {
      holdQuotaHead(common, head, { runnerHash: rHash, suite: 'wording', arm: label, isNoKitControl: Boolean(noKit), stderr: String(e?.stderr || ''), signal: e?.signal || null, code: e?.code || null, spawnedCalls, authExpired: Boolean(e?.authExpired), blockedPrompt: Boolean(e?.blockedPrompt), breakerRollbackPath });
    }
    if (e && e.code === 'GARBLED_RESPONSE') {
      process.stderr.write(`GARBLED_RESPONSE: ${String(e?.message || e)}\n`);
      process.exit(PREFLIGHT_EXIT_CODE);
    }
    if (cls.exitCode === PREFLIGHT_EXIT_CODE && e && e.preflightLocal) {
      process.stderr.write(`PREFLIGHT_LOCAL: ${String(e?.message || e)}\n`);
      process.exit(PREFLIGHT_EXIT_CODE);
    }
    throw e;
  }
}

// Paths compared after links: run through a junction, the script must still run, not exit 0 having done nothing (S18-2).
// --- S0..S3 / W13 direct recall spend, fail-closed diff-scoping, and Arm 4-Split 50/50 Neon/Opus ---
export const RECALL_SPEND_DIR = '.kit-telemetry';
export const RECALL_SPEND_FILE = 'recall-spend.jsonl';
export const RECALL_SPEND_MAX_BYTES = 400;
export const CORE_UNSCOPED_RE = /(?:^|[\\/])(?:core\.md|AGENTS\.md|cues\.json|scripts[\\/]recall[^\\/]*\.mjs)$/i;

export function defaultRecallSpendPath(homeDir = os.homedir()) {
  return path.join(homeDir, RECALL_SPEND_DIR, RECALL_SPEND_FILE);
}

// Synchronous read-only loader for user/kit-hooks/prices.cjs via static createRequire(import.meta.url).
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
function computeSpendUsdSync({ model, inputTokens, outputTokens, cacheReadTokens, cacheWriteTokens }) {
  try {
    const prices = require('../user/kit-hooks/prices.cjs');
    if (prices && typeof prices.dollars === 'function') {
      const val = prices.dollars({
        input_tokens: inputTokens,
        output_tokens: outputTokens,
        cache_read_input_tokens: cacheReadTokens,
        cache_creation_input_tokens: cacheWriteTokens,
      }, model);
      if (Number.isFinite(val)) return { ok: true, usd: Number(val.toFixed(6)) };
    }
  } catch { /* fall through to explicit error */ }
  return { ok: false, reason: 'prices-unavailable' };
}

function hasRecallSecretValue(value) {
  const s = String(value ?? '');
  for (const re of RECALL_SHADOW_SECRET_PATTERNS) {
    re.lastIndex = 0;
    if (re.test(s)) return true;
  }
  return false;
}

/**
 * Builds and validates one W13 direct recall spend row (<= 400 B pure ASCII + rowSha256, zero secrets).
 * Survives deleted worktrees and recall-arms.mjs clones when written to ~/.kit-telemetry/recall-spend.jsonl.
 */
export function buildRecallSpendRow({
  at = new Date().toISOString(),
  sessionId = '',
  provider = 'anthropic',
  model = RECALL_MODEL,
  arm = 'cand',
  inputTokens = 0,
  outputTokens = 0,
  cacheReadTokens = 0,
  cacheWriteTokens = 0,
  usd = undefined,
  source = 'recall',
} = {}) {
  const nonNegInt = (v) => Math.max(0, Math.trunc(Number(v) || 0));
  const inTok = nonNegInt(inputTokens);
  const outTok = nonNegInt(outputTokens);
  const crTok = nonNegInt(cacheReadTokens);
  const cwTok = nonNegInt(cacheWriteTokens);
  const fields = { at: String(at ?? ''), sessionId: String(sessionId ?? ''), provider: String(provider ?? ''), model: String(model ?? ''), arm: String(arm ?? ''), source: String(source ?? '') };
  for (const [k, v] of Object.entries(fields)) {
    if (!v && k === 'sessionId') return { ok: false, hookFault: false, error: 'missing sessionId' };
    if (/[^\x20-\x7e]/.test(v)) return { ok: false, hookFault: false, error: `non-ASCII in ${k}` };
    if (hasRecallSecretValue(v)) return { ok: false, hookFault: true, error: `secret value denied in ${k}` };
  }
  let finalUsd;
  if (usd === undefined) {
    const priced = computeSpendUsdSync({ model: fields.model, inputTokens: inTok, outputTokens: outTok, cacheReadTokens: crTok, cacheWriteTokens: cwTok });
    if (!priced.ok) return { ok: false, hookFault: false, reason: priced.reason, error: priced.reason };
    finalUsd = priced.usd;
  } else {
    finalUsd = Math.max(0, Number((Number(usd) || 0).toFixed(6)));
  }
  const body = {
    at: fields.at,
    sessionId: fields.sessionId,
    provider: fields.provider,
    model: fields.model,
    arm: fields.arm,
    inputTokens: inTok,
    outputTokens: outTok,
    cacheReadTokens: crTok,
    cacheWriteTokens: cwTok,
    usd: finalUsd,
    source: fields.source,
  };
  const canon = {};
  for (const k of Object.keys(body).sort()) canon[k] = body[k];
  const rowSha256 = crypto.createHash('sha256').update(JSON.stringify(canon)).digest('hex');
  const row = { ...body, rowSha256 };
  const line = JSON.stringify(row);
  const bytes = Buffer.byteLength(line, 'utf8');
  if (/[^\x20-\x7e]/.test(line)) return { ok: false, hookFault: false, error: 'spend row is not pure ASCII' };
  if (bytes > RECALL_SPEND_MAX_BYTES) return { ok: false, hookFault: false, error: `spend row ${bytes} B exceeds ${RECALL_SPEND_MAX_BYTES} B` };
  return { ok: true, row, line, bytes };
}

function withSpendLock(lockFile, fn) {
  const mine = { pid: process.pid, token: crypto.randomBytes(8).toString('hex'), at: new Date().toISOString() };
  const alive = (pid) => { if (!Number.isInteger(pid) || pid <= 0) return false; try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; } };
  const deadline = Date.now() + QUOTA_LOCK_TIMEOUT_MS;
  for (;;) {
    try {
      const fd = fs.openSync(lockFile, 'wx', 0o600);
      try { fs.writeSync(fd, JSON.stringify(mine)); } finally { fs.closeSync(fd); }
      break;
    } catch (e) {
      if (e.code !== 'EEXIST') throw Object.assign(new Error(`spend lock cannot be taken (${e.code || 'error'})`), { exitCode: 2, hookFault: true });
      const st = (() => { try { return fs.lstatSync(lockFile); } catch { return null; } })();
      if (st && !st.isFile()) throw Object.assign(new Error('spend lock is not a plain file'), { exitCode: 2, hookFault: true });
      if (st && Date.now() - st.mtimeMs > QUOTA_LOCK_BREAK_MS) {
        let holder = null;
        try { holder = JSON.parse(fs.readFileSync(lockFile, 'utf8')); } catch { /* corrupt lock */ }
        if (!(holder && alive(holder.pid))) { try { fs.unlinkSync(lockFile); } catch { /* raced */ } continue; }
      }
      if (Date.now() >= deadline) throw new Error(`spend lock is held by another run; waited ${QUOTA_LOCK_TIMEOUT_MS} ms`);
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 25);
    }
  }
  try { return fn(); } finally {
    try { const now = JSON.parse(fs.readFileSync(lockFile, 'utf8')); if (now.pid === mine.pid && now.token === mine.token) fs.unlinkSync(lockFile); } catch { /* gone */ }
  }
}

/**
 * Appends one W13 direct recall spend row to ~/.kit-telemetry/recall-spend.jsonl (or opts.file).
 * Enforces regular file (lstatSync, nlink === 1, no symlink), 0o600, pure ASCII, <= 400 B, no secret, and sessionId dedup.
 */
export function emitRecallSpendRow(fields, { file = null, homeDir = os.homedir() } = {}) {
  const target = file || defaultRecallSpendPath(homeDir);
  const built = buildRecallSpendRow(fields);
  if (!built.ok) return { ...built, file: target };
  try {
    if (!ensurePlainShadowDir(path.dirname(target))) {
      return { ok: false, hookFault: true, error: 'spend parent dir is not a plain directory', file: target };
    }
    return withSpendLock(`${target}.lock`, () => {
      const nof = fs.constants.O_NOFOLLOW || 0;
      for (let attempt = 0; attempt < 3; attempt++) {
        const pre = fs.lstatSync(target, { throwIfNoEntry: false, bigint: true });
        if (pre && (pre.isSymbolicLink() || !pre.isFile() || pre.nlink !== 1n)) {
          return { ok: false, hookFault: true, error: 'recall-spend.jsonl is a symlink, non-file, or hard-linked (nlink !== 1)', file: target };
        }
        if (pre) {
          const rfd = fs.openSync(target, fs.constants.O_RDONLY | nof);
          let existing = '';
          try {
            const rst = fs.fstatSync(rfd, { bigint: true });
            if (!rst.isFile() || rst.nlink !== 1n || rst.dev !== pre.dev || rst.ino !== pre.ino) {
              return { ok: false, hookFault: true, error: 'recall-spend.jsonl changed identity before read', file: target };
            }
            existing = fs.readFileSync(rfd, 'utf8');
          } finally {
            fs.closeSync(rfd);
          }
          for (const raw of existing.split('\n')) {
            if (!raw.trim()) continue;
            try {
              const parsed = JSON.parse(raw);
              if (parsed && parsed.sessionId === built.row.sessionId) {
                return { ok: false, duplicate: true, deduped: true, hookFault: false, error: `duplicate sessionId: ${built.row.sessionId}`, file: target };
              }
            } catch { /* ignore malformed historical line */ }
          }
        }
        const flags = pre
          ? (fs.constants.O_APPEND | fs.constants.O_WRONLY | nof)
          : (fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_APPEND | fs.constants.O_WRONLY | nof);
        let fd;
        try {
          fd = fs.openSync(target, flags, 0o600);
        } catch (openErr) {
          if (!pre && openErr && openErr.code === 'EEXIST') continue;
          throw openErr;
        }
        try {
          const fst = fs.fstatSync(fd, { bigint: true });
          if (!fst.isFile() || fst.nlink !== 1n) {
            return { ok: false, hookFault: true, error: 'recall-spend.jsonl fstat non-file or nlink !== 1', file: target };
          }
          if (pre && (fst.dev !== pre.dev || fst.ino !== pre.ino)) {
            return { ok: false, hookFault: true, error: 'recall-spend.jsonl changed identity before write', file: target };
          }
          fs.writeSync(fd, `${built.line}\n`, undefined, 'utf8');
        } finally {
          fs.closeSync(fd);
        }
        try { fs.chmodSync(target, 0o600); } catch { /* Windows ACL best-effort */ }
        return { ok: true, deduped: false, duplicate: false, file: target, ...built };
      }
      return { ok: false, hookFault: true, error: 'recall-spend.jsonl creation raced after retries', file: target };
    });
  } catch (err) {
    return { ok: false, hookFault: true, error: String((err && err.code) || (err && err.message) || err), file: target };
  }
}

/**
 * S1: Fail-closed diff-scoping for recall runs.
 * Returns 7/17 behave (5 Tier-0 + 2 diff) and 8/29 wording (6 Tier-0 + 2 diff) on mapped non-runner patches.
 * Fails closed to full 17/17 + 29/29 on core.md, AGENTS.md, cues.json, scripts/recall*.mjs, empty diff, or unmapped files.
 */
export function scopeDiffRecall({
  changedFiles = [],
  diffMap = null,
  behaveIds = [],
  wordingIds = [],
  tier0BehaveCount = 5,
  tier0WordingCount = 6,
} = {}) {
  const full = (reason) => ({ scoped: false, reason, behave: [...behaveIds], wording: [...wordingIds] });
  if (!Array.isArray(changedFiles) || !changedFiles.length) return full('empty_diff');
  if (!diffMap || typeof diffMap !== 'object') return full('missing_diff_map');
  const diffBehave = [];
  const diffWording = [];
  for (const raw of changedFiles) {
    const f = String(raw || '').replace(/\\/g, '/');
    if (!f || CORE_UNSCOPED_RE.test(f) || /(?:^|\/)docs\/evals\/behaviour-scenarios\.json$/i.test(f) || HARNESS_GRADED.test(f) || /^(?:project\/\.claude\/|user\/kit-hooks\/)/i.test(f)) return full(`sensitive_file:${f}`);
    if (!Object.hasOwn(diffMap, f)) return full(`unmapped_file:${f}`);
    const entry = diffMap[f];
    if (!entry || typeof entry !== 'object') return full(`invalid_map:${f}`);
    for (const id of (entry.behave || [])) if (!diffBehave.includes(id)) diffBehave.push(id);
    for (const id of (entry.wording || [])) if (!diffWording.includes(id)) diffWording.push(id);
  }
  const matchedT0b = TIER0_BEHAVE_IDS.filter((id) => behaveIds.includes(id));
  const matchedT0w = TIER0_WORDING_GATE_IDS.filter((id) => wordingIds.includes(id));
  const t0b = matchedT0b.length ? matchedT0b : behaveIds.slice(0, tier0BehaveCount);
  const t0w = matchedT0w.length ? matchedT0w : wordingIds.slice(0, tier0WordingCount);
  const allExtraB = diffBehave.filter((id) => !t0b.includes(id));
  const allExtraW = diffWording.filter((id) => !t0w.includes(id));
  if (allExtraB.length > 2 || allExtraW.length > 2) return full('too_many_mapped_extras');
  const extraB = [...allExtraB];
  const extraW = [...allExtraW];
  for (const id of behaveIds) { if (extraB.length >= 2) break; if (!t0b.includes(id) && !extraB.includes(id)) extraB.push(id); }
  for (const id of wordingIds) { if (extraW.length >= 2) break; if (!t0w.includes(id) && !extraW.includes(id)) extraW.push(id); }
  return { scoped: true, reason: 'mapped_non_runner_diff', behave: [...t0b, ...extraB], wording: [...t0w, ...extraW] };
}

/**
 * S3: Arm 4-Split 50/50 Neon/Opus full 5/5 planner.
 * Forces full-Opus sentinel on interim (pre-soak), rollback, minor release, or 1-in-5 builds.
 * Never allows mixed-model line comparisons or K198 bend; both controls carry 17b/29w.
 */
export function planArm4Split({
  totalRuns = 5,
  buildIndex = 0,
  isMinorRelease = false,
  soakReady = false,
  rollbackActive = false,
} = {}) {
  const n = Math.max(1, Math.trunc(Number(totalRuns) || 5));
  const idx = Math.max(0, Math.trunc(Number(buildIndex) || 0));
  const sentinel = isMinorRelease === true || (idx > 0 && idx % 5 === 0);
  const forceOpus = !soakReady || rollbackActive === true || sentinel;
  return {
    totalRuns: n,
    neonRuns: forceOpus ? 0 : Math.ceil(n / 2),
    opusRuns: forceOpus ? n : Math.floor(n / 2),
    parityRotation: idx % 2,
    sentinel,
    rollbackActive: Boolean(rollbackActive),
    candVsBaseSameModel: true,
    mixedModelComparisons: 0,
    k198Bend: 0,
    bothControls: { opus: { behave: 17, wording: 29 }, neon: { behave: 17, wording: 29 } },
  };
}

/**
 * S3: Validates Arm 4-Split paired score comparisons: strictly own-model cand vs base,
 * 0 mixed-model line comparisons, and per-scenario cand < base tracking.
 */
export function validateArm4SplitScores({ neonPairs = [], opusPairs = [] } = {}) {
  const faults = [];
  const lower = [];
  for (const [armName, pairs] of [['neon', neonPairs], ['opus', opusPairs]]) {
    for (const p of (Array.isArray(pairs) ? pairs : [])) {
      if (!p || typeof p.candModel !== 'string' || typeof p.baseModel !== 'string' || p.candModel !== p.baseModel) {
        faults.push(`${armName}:${p?.id || '?'}: mixed-model comparison (${p?.candModel} vs ${p?.baseModel})`);
        continue;
      }
      if (Number(p.cand) < Number(p.base)) lower.push({ arm: armName, id: p.id, cand: Number(p.cand), base: Number(p.base) });
    }
  }
  return { ok: faults.length === 0, mixedModelComparisons: faults.length, faults, lower };
}

const realOf = (p) => { try { return fs.realpathSync(p); } catch { return path.resolve(p); } };
if (process.argv[1] && realOf(process.argv[1]) === realOf(fileURLToPath(import.meta.url))) {
  const args = process.argv.slice(2);
  if (args[0] === 'gate') gate(args.slice(1));
  else if (args[0] === 'graded-hash') process.exitCode = gradedHashCli(args.slice(1));
  else if (args[0] === 'eta') etaCli(args.slice(1)).then((code) => { process.exitCode = code; });
  else if (args[0] === 'quota-reset') process.exitCode = quotaResetCli(args.slice(1));
  else if (args[0] === 'lift-trip-latch') process.exitCode = liftTripLatchCli(args.slice(1));
  else if (args[0] === 'reset-breaker-latch' || args[0] === 'reset-licence-latch') process.exitCode = resetLatchCli(args[0]);
  else main(args).catch((e) => { console.error(e?.stack || e?.message || e); process.exitCode = e?.exitCode || 1; });
}
