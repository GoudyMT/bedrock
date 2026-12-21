'use strict';
// PreToolUse backstop of the judgment guard (NG #126): a paid model run started from a shell is a child process the
// spawn gates never see. It stops one when the rollback latch or the quota ledger cannot be trusted, or the owner
// intent capsule is not pinned as it was. Every other call passes untouched. A fault on a paid run denies it.
const path = require('node:path');
const { pathToFileURL } = require('node:url');

// S1 C2: Monitor and the terminal MCP tool run a shell command as Bash does.
const SHELL_TOOLS = new Set(['Bash', 'PowerShell', 'run_command', 'Monitor', 'mcp__terminal__run_in_terminal']);
const PAID = [
  /\b(claude|claude-code|agy)(\.cmd|\.exe)?\s[^;&|\n]*?(?<![\w-])(-p|--print)(?![\w-])/i,
  /\bcodex(\.cmd|\.exe)?\s[^;&|\n]*?(?<![\w-])exec(?![\w-])/i,
  /\bgrok(\.cmd|\.exe)?\s[^;&|\n]*?(?<![\w-])(-p|--prompt|--single)(?![\w-])/i,
  /\bgemini(\.cmd|\.exe)?\s[^;&|\n]*?(?<![\w-])(-p|--prompt|--prompt-interactive|-i)(?![\w-])/i,
  // The cloud worker starts a paid model run of its own.
  /\bworker\.mjs\s+run(?![\w-])/i,
];

// Claude sends tool_name and tool_input; Antigravity sends toolCall with its own argument names.
function commandOf(input) {
  const call = input.toolCall || {};
  if (!SHELL_TOOLS.has(String(call.name || input.tool_name || ''))) return '';
  const args = call.args || input.tool_input || {};
  return ['CommandLine', 'commandLine', 'command', 'cmd', 'input']
    .map((k) => args[k])
    .filter((v) => typeof v === 'string')
    .join('\n')
    .replace(/[\\`]\r?\n/g, ' ');
}

// S1 C2: quotes and escapes the shell drops (c"laude", cl\aude, cl^aude, cl`aude) never hide a paid run from the match.
const bare = (command) => command.replace(/["'`^\\]/g, '');

// The hold's mode from hold-mode.cjs beside this file: under log the guard says what it would do and blocks nothing. A
// hold-mode.cjs that will not load reads as enforce.
function holdMode() {
  try { return require(path.join(__dirname, 'hold-mode.cjs')).mode('judgment-guard'); } catch { return 'enforce'; }
}

function answer(input, decision, reason) {
  if (input && input.toolCall) {
    // Antigravity has no ask of its own here, so an ask is a deny that carries the card.
    process.stdout.write(`${JSON.stringify(decision === 'allow' || decision === 'note' ? { decision: 'allow' } : { decision: 'deny', reason })}\n`);
  } else if (!input && decision !== 'allow') {
    process.stdout.write(`${JSON.stringify({ decision: 'deny', reason, hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: decision, permissionDecisionReason: reason } })}\n`);
  } else if (decision === 'note') {
    process.stdout.write(`${JSON.stringify({ hookSpecificOutput: { hookEventName: 'PreToolUse', additionalContext: reason } })}\n`);
  } else if (decision !== 'allow') {
    process.stdout.write(`${JSON.stringify({ hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: decision, permissionDecisionReason: reason } })}\n`);
  }
}

async function judge(input) {
  const guard = await import(pathToFileURL(path.join(__dirname, '..', 'kit-tools', 'judgment-guard.mjs')).href);
  const cwd = input.cwd || (Array.isArray(input.workspacePaths) && input.workspacePaths[0]) || process.cwd();
  const repo = guard.findRepo(cwd);
  const latch = guard.readHubLatch({ commonDir: repo.commonDir });
  const tripLatch = guard.readTripLatch({ commonDir: repo.commonDir });
  const dayCap = guard.resolveDayCap({ repoRoot: repo.root });
  const ledger = guard.readQuotaLedger({ commonDir: repo.commonDir });
  const rounds = guard.readFixRounds({ commonDir: repo.commonDir });
  if (latch.hookFault || tripLatch.hookFault || ledger.hookFault || rounds.hookFault) {
    return ['deny', 'Held: the judgment guard latch, trip latch, quota ledger or fix-round ledger in the git common folder is not a readable plain file. Report it to the owner.'];
  }
  // A tripped Trip-Latch holds the run even while the hub latch is advisory: advisory is the owner's rollback of the
  // spend gates, never of a recall trip.
  if (latch.mode === 'advisory' && !tripLatch.tripped) return ['allow', ''];
  const intent = guard.readIntent({ file: path.join(repo.root || cwd, 'OWNER-INTENT.md') });
  const command = commandOf(input);
  const headSha = repo.gitDir ? guard.headOf({ gitDir: repo.gitDir, commonDir: repo.commonDir }) : null;
  // EVT-0418 M7 B5: compute surfaceHash so valid paid shell commands do not falsely trip SURFACE_UNKNOWN.
  const surfaceHash = typeof guard.computeSurfaceHash === 'function'
    ? guard.computeSurfaceHash({ command, headSha, root: repo.root || cwd })
    : null;
  // S1 H1 + Intake #156: judge on daySpend vs resolved dayCap, persistent Trip-Latch, failed heads, and fix rounds.
  const trips = guard.tripsFor({
    paid: true,
    headSha,
    surfaceHash,
    daySpend: guard.daySpendOf(ledger.calls),
    dayCap,
    tripLatchTripped: tripLatch.tripped,
    failedHeads: ledger.failedHeads,
    failedRuns: ledger.failedRuns,
    calls: ledger.calls,
    fixrounds: rounds.fixrounds,
  });
  const out = guard.decide({ premium: true, trips, cap: { ok: intent.ok, acked: intent.ok, code: intent.code }, target: 'paid run' });
  if (out.verdict === 'AUTO') return ['allow', ''];
  if (out.verdict === 'HOLD') return ['deny', `Held: recall Trip-Latch is active until Owner lifts with fixed/planned proof. ${JSON.stringify(out.card || {})}`];
  return ['ask', `Owner's yes needed for this paid run. ${JSON.stringify(out.card || {})}`];
}

async function main(raw) {
  let input = null;
  try {
    input = JSON.parse(raw);
    const command = commandOf(input);
    if (!PAID.some((re) => re.test(command) || re.test(bare(command)))) { answer(input, 'allow', ''); return; }
    const [decision, reason] = await judge(input);
    if (decision !== 'allow' && holdMode() === 'log') { answer(input, 'note', `Kit: judgment-guard is in log mode; under enforce it would ${decision}: ${reason}`); return; }
    answer(input, decision, reason);
  } catch (e) {
    answer(input, 'deny', `Held: the judgment guard could not judge this call (${String((e && e.message) || e).slice(0, 120)}).`);
  }
}

let raw = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (d) => { raw += d; });
process.stdin.on('end', () => { main(raw); });
