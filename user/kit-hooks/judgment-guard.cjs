'use strict';
// PreToolUse backstop of the judgment guard (NG #126): a paid model run started from a shell is a child process the
// spawn gates never see. It stops one when the rollback latch or the quota ledger cannot be trusted, or the owner
// intent capsule is not pinned as it was. Every other call passes untouched. A fault on a paid run denies it.
const path = require('node:path');
const { pathToFileURL } = require('node:url');

const SHELL_TOOLS = new Set(['Bash', 'PowerShell', 'run_command']);
const PAID = [
  /\b(claude|agy)(\.cmd|\.exe)?["']?\s[^;&|\n]*?(?<![\w-])(-p|--print)(?![\w-])/i,
  /\bcodex(\.cmd|\.exe)?["']?\s[^;&|\n]*?(?<![\w-])exec(?![\w-])/i,
  /\bgrok(\.cmd|\.exe)?["']?\s[^;&|\n]*?(?<![\w-])(-p|--prompt|--single)(?![\w-])/i,
];

// Claude sends tool_name and tool_input; Antigravity sends toolCall with its own argument names.
function commandOf(input) {
  const call = input.toolCall || {};
  if (!SHELL_TOOLS.has(String(call.name || input.tool_name || ''))) return '';
  const args = call.args || input.tool_input || {};
  return ['CommandLine', 'commandLine', 'command', 'cmd']
    .map((k) => args[k])
    .filter((v) => typeof v === 'string')
    .join('\n')
    .replace(/[\\`]\r?\n/g, ' ');
}

function answer(input, decision, reason) {
  if (input && input.toolCall) {
    // Antigravity has no ask of its own here, so an ask is a deny that carries the card.
    process.stdout.write(`${JSON.stringify(decision === 'allow' ? { decision } : { decision: 'deny', reason })}\n`);
  } else if (!input && decision !== 'allow') {
    process.stdout.write(`${JSON.stringify({ decision: 'deny', reason, hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: decision, permissionDecisionReason: reason } })}\n`);
  } else if (decision !== 'allow') {
    process.stdout.write(`${JSON.stringify({ hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: decision, permissionDecisionReason: reason } })}\n`);
  }
}

async function judge(input) {
  const guard = await import(pathToFileURL(path.join(__dirname, '..', 'kit-tools', 'judgment-guard.mjs')).href);
  const cwd = input.cwd || (Array.isArray(input.workspacePaths) && input.workspacePaths[0]) || process.cwd();
  const repo = guard.findRepo(cwd);
  const latch = guard.readHubLatch({ commonDir: repo.commonDir });
  const ledger = guard.readQuotaLedger({ commonDir: repo.commonDir });
  if (latch.hookFault || ledger.hookFault) {
    return ['deny', 'Held: the judgment guard latch or quota ledger in the git common folder is not a readable plain file. Report it to the owner.'];
  }
  if (latch.mode === 'advisory') return ['allow', ''];
  const intent = guard.readIntent({ file: path.join(repo.root || cwd, 'OWNER-INTENT.md') });
  const fixrounds = ledger.rows.filter((r) => r.kind === 'fixround');
  const out = guard.decide({ premium: true, trips: guard.tripsFor({ fixrounds }), cap: { ok: intent.ok, acked: intent.ok, code: intent.code }, target: 'paid run' });
  if (out.verdict === 'AUTO') return ['allow', ''];
  return ['ask', `Owner's yes needed for this paid run. ${JSON.stringify(out.card || {})}`];
}

async function main(raw) {
  let input = null;
  try {
    input = JSON.parse(raw);
    const command = commandOf(input);
    if (!PAID.some((re) => re.test(command))) { answer(input, 'allow', ''); return; }
    const [decision, reason] = await judge(input);
    answer(input, decision, reason);
  } catch (e) {
    answer(input, 'deny', `Held: the judgment guard could not judge this call (${String((e && e.message) || e).slice(0, 120)}).`);
  }
}

let raw = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (d) => { raw += d; });
process.stdin.on('end', () => { main(raw); });
