'use strict';
// The Antigravity adapter (Build 2). Antigravity sends each tool call as its own hook input; this file turns that call
// into the shape the kit guards already read, runs the same guards, and answers in Antigravity's hook shape. A host that
// names a tool of its own is mapped to the kit's name first, so one guard set holds every host.
// The adapter fails closed: an unmapped tool, a missing guard file or a broken check is a deny, never a silent allow.
// Usage: stdin JSON -> stdout JSON (the launcher in .agents/hooks.json runs this file with the recorded node binary).
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const Module = require('module');
const { spawnSync } = require('child_process');

const CONVERSATION_ID = /^[A-Za-z0-9][A-Za-z0-9_-]{7,127}$/;
const ORIENT_TEXT = 'Kit orientation: follow project/standards/INDEX.md and active unit locks.';
const CUE_TEXT = 'Kit cue: check active rules before acting.';
const LEAD_PROVIDER = 'antigravity';
const HOLD_PREFIX = "Owner's yes needed: ";
const MCP_PREFIX = /^(?:mcp__(?:plugin_[\w-]+_)?t3-code__|mcp_t3-code_)/;
const ROLE_MAP = { review: 'reviewer', implementation: 'builder', test: 'tester', research: 'researcher' };
const SWARM_ROLES = {
  ...ROLE_MAP,
  verifier: 'checker',
  docs: 'writer',
  doc: 'writer',
  implementer: 'builder',
  auditor: 'reviewer',
  builder: 'builder',
  checker: 'checker',
  reviewer: 'reviewer',
  tester: 'tester',
  writer: 'writer',
  researcher: 'researcher',
  scanner: 'scanner',
};
const LISTED_ROLE = /^(?:[\w.-]+:)?(builder|tester|writer|checker|reviewer|implementer|researcher|scanner|auditor|verifier|test-writer|test-reviewer|drafter|orchestrator|explore|plan|general-purpose)$/i;
function isAgentCaller(n) {
  if (!n || typeof n !== 'object') return false;
  return Boolean(n.hasAgentField || n.agentId || (n.agentRole && LISTED_ROLE.test(String(n.agentRole).trim())));
}
const AGENT_CALLS = new Set(['invoke_subagent', 'swarm', 'create_threads', 't3_thread_launch', 't3_thread_send', 't3_thread_transfer', 'schedule_task', 'run_scheduled_task_now', 'delegate_task']);
const OPTIONAL_TEXT = new Set(['run_scheduled_task_now', 't3_thread_transfer']);
const TEXT_FIELD = /^(prompt|task|tasks|message|messages|instructions|brief|content|text)$/i;
const SAMPLE_ENV = new Set(['.env.example', '.env.sample', '.env.template']);
const SECRET_BASENAMES = new Set(['.npmrc', '.pypirc', '.netrc', '.dev.vars', 'credentials.json', '.credentials.json', '.git-credentials']);
const SECRET_EXT = /\.(pem|key|p12|pfx)$/i;
const EDIT_FENCE_TOOLS = new Set(['Write', 'Edit', 'MultiEdit', 'NotebookEdit', 'Bash', 'PowerShell']);
// The holds record is the kit's own: a shell command that names it with a write form is refused here, so the refusal
// does not depend on which Claude folder the guards were pointed at.
const HOLDS_PATH = /(kit-hooks[\\/]+holds\.json|kit-agy|kit-watch)/i;
const HOLDS_WRITE = /(>|\b(Set-Content|sc|Out-File|Add-Content|ac|New-Item|ni|Set-Item|si|Clear-Content|clc|Copy-Item|cpi|copy|Move-Item|mi|move|Rename-Item|ren|Remove-Item|ri|Write-Output|tee|cp|mv|rm|del|erase|sed)\b)/i;
const SHELLS = new Set(['Bash', 'PowerShell']);
const WRITES = new Set(['Write', 'Edit', 'MultiEdit', 'NotebookEdit']);
const AGENT_TOOLS = new Set(['Agent', 'SendMessage']);
const CLEAN_ALLOW = new Set(['Read', 'Grep', 'Glob', 'AskUserQuestion', 'ManageTask']);
const SEARCH_TOOLS = new Set(['Grep', 'Glob']);
const HIGH_FANOUT_SKILLS = new Set(['workflows', 'workflow-authoring', 'deep-research', 'batch', 'ultraresearch']);
const BLOCKED_SHIP_SKILLS = new Set(['ship', 'ship-local', 'steward', 'claude-approvals']);
const SHIP_PATH_RE = /(?:^|[\s"'`=:;(])(?:[^\s"'`=:;(]*\/)?\.claude\/(?:approvals\.ya?ml|hooks\.json|classifiers(?:\/|$|[\s"'`;|&)]))/i;
const SUBAGENT_LOCK_TARGETS = [
  ['kit-unit-close.jsonl', /\bkit-unit-close\.jsonl\b/i],
  ['kit-unit-locks', /\bkit-unit-locks\b/i],
  ['kit-unit-files.txt', /\bkit-unit-files\.txt\b/i],
  ['kit-red-runs.jsonl', /\bkit-red-runs\.jsonl\b/i],
  ['kit-handback-reds.jsonl', /\bkit-handback-reds\.jsonl\b/i],
  ['kit-planted-runs.jsonl', /\bkit-planted-runs\.jsonl\b/i],
  ['c3-test-skip-rollback.json', /\bc3-test-skip-rollback\.json\b/i],
];
const HOST_CRED_RE = /(?:^|[\\/])(?:\.ssh(?:[\\/]|$)|\.gnupg(?:[\\/]|$)|\.aws[\\/]credentials(?:[\\/]?$)|\.config[\\/]gh[\\/]hosts\.yml(?:[\\/]?$)|\.git-credentials(?:[\\/]?$)|\.kube[\\/]config(?:[\\/]?$)|\.docker[\\/]config\.json(?:[\\/]?$))/i;
const HOST_CRED_DIR_RE = /(?:^|[\\/])(?:\.aws|\.kube|\.docker|\.config(?:[\\/]gh)?)[\\/]?$/i;
const RED_KEY_RE = /(?:^|[\\/])(?:red-run\.key|kit-guard(?:[\\/]|$))/i;
const PLAIN_SHELL_READERS = new Set(['cat', 'head', 'tail', 'grep', 'rg', 'wc', 'ls', 'dir', 'get-content', 'gc', 'type', 'select-string', 'sls', 'get-childitem', 'gci']);
const agyThreadLaunches = new Map();
const RANK = { deny: 3, ask: 2, allow: 1 };
const leads = new Set();

const owner = () => require('./owner-yes.cjs');
const deny = (reason) => ({ decision: 'deny', reason });
const sha256 = (bytes) => crypto.createHash('sha256').update(bytes).digest('hex');
const sha256File = (file) => sha256(fs.readFileSync(file));
const posixOf = (p) => String(p).split('\\').join('/');
const foldPath = (p) => (process.platform === 'win32' ? p.toLowerCase() : p);

/**
 * Validate an install/workspace path against empty, relative, traversal (..), UNC, and control-character bypasses (Intake #98 T2).
 */
function validateInstallPath(p, label = 'path') {
  if (typeof p !== 'string' || p.trim() === '') return { ok: false, error: `invalid ${label}: path must be a non-empty string` };
  if (/[\x00-\x1f\x7f]/.test(p)) return { ok: false, error: `invalid ${label}: control or NUL character in path` };
  if (/^(?:\\\\|\/\/)/.test(p)) return { ok: false, error: `invalid ${label}: UNC network path is not permitted` };
  if (/(?:^|[\\/])\.\.(?:[\\/]|$)/.test(p)) return { ok: false, error: `invalid ${label}: path traversal segment '..' is not permitted` };
  if (!path.isAbsolute(p)) return { ok: false, error: `invalid ${label}: relative path is not permitted` };
  return { ok: true, error: '' };
}

// The kit's name for a host tool: a T3 Code tool named bare or with the server's prefix.
function bareOf(name) {
  return name.replace(MCP_PREFIX, '');
}

// Recursive text strings extracted from named prompt/task/message fields (matching guard.cjs).
function sentStrings(value, field = '', depth = 0) {
  if (typeof value === 'string') return TEXT_FIELD.test(field) && value.trim() ? [value] : [];
  if (!value || typeof value !== 'object' || depth > 8) return [];
  return Object.entries(value).flatMap(([key, v]) => sentStrings(v, Array.isArray(value) ? field : key, depth + 1));
}

// The names a host may give one argument.
const READ_PATH_NAMES = ['AbsolutePath', 'Path', 'path', 'file_path', 'TargetFile'];
const COMMAND_NAMES = ['CommandLine', 'commandLine', 'command', 'cmd'];

// The one non-empty text those names hold; '' when there is none, or when two differ and the host's pick is unknown.
function oneArg(args, names) {
  const found = new Set(names.map((k) => args[k]).filter((v) => typeof v === 'string' && v.trim()));
  return found.size === 1 ? [...found][0] : '';
}

/**
 * Maps one Antigravity tool call to the kit's tool shape.
 *
 * Args:
 *     input: the hook input (toolCall, cwd, conversationId and agent fields)
 *     opts: { platform } to choose the shell name (defaults to this machine)
 *
 * Returns:
 *     { tool_name, tool_input, cwd, cid, agentId, agentRole, tool_use_id, outwardHold, denied }
 */
// Resolve a conversation log under an Antigravity brain folder safely (symlink-checked, valid conversation ID).
function resolveBrainTranscript(cid, { appDataDir = '', homeDir = os.homedir(), env = process.env } = {}) {
  const id = String(cid || '');
  if (!CONVERSATION_ID.test(id)) return '';
  const base = String(appDataDir || (env && env.ANTIGRAVITY_APP_DATA) || path.join(homeDir, '.gemini', 'antigravity'));
  if (!base) return '';
  const brainDir = path.resolve(base, 'brain');
  const logsDir = path.resolve(brainDir, id, '.system_generated', 'logs');
  const rel = path.relative(brainDir, logsDir);
  if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) return '';
  if (hasLink(brainDir) || hasLink(logsDir)) return '';
  let entries;
  try {
    entries = fs.readdirSync(logsDir);
  } catch {
    return '';
  }
  const picked = entries.filter((n) => /\.jsonl$/i.test(n) && !/_full\.jsonl$/i.test(n)).sort()[0];
  if (!picked) return '';
  const candidate = path.join(logsDir, picked);
  if (hasLink(candidate)) return '';
  try {
    const st = fs.lstatSync(candidate);
    return st.isFile() && !st.isSymbolicLink() ? candidate : '';
  } catch {
    return '';
  }
}

function normalizeInput(input, opts = {}) {
  const tc = input.toolCall || {};
  const name = String(tc.name || input.tool_name || '');
  const args = tc.args || input.tool_input || {};
  const rawCwd = input.cwd || (Array.isArray(input.workspacePaths) && input.workspacePaths[0]) || process.cwd();
  const cwdBad = typeof rawCwd !== 'string'
    || /[\x00-\x1f\x7f]/.test(rawCwd)
    || /^(?:\\\\|\/\/)/.test(rawCwd)
    || /(?:^|[\\/])\.\.(?:[\\/]|$)/.test(rawCwd);
  const cwd = cwdBad ? process.cwd() : rawCwd;
  const rawCid = String(input.conversationId || input.session_id || '').trim();
  const cidTraversal = /(?:^|[\\/])\.\.(?:[\\/]|$)/.test(rawCid);
  // A conversation id names a folder under the brain and the lead markers, so only the id shape is read: a short, odd or
  // path-like one is refused, never trimmed into a different id.
  const cidInvalid = !cidTraversal && rawCid !== '' && !CONVERSATION_ID.test(rawCid);
  const cid = cidTraversal || cidInvalid ? '' : rawCid;
  // A call that carries an agent field at all is not read as the lead's, and an empty one never hides the other.
  const hasAgentField = Object.prototype.hasOwnProperty.call(input, 'agentId') || Object.prototype.hasOwnProperty.call(input, 'agent_id');
  const agentId = String(input.agentId || input.agent_id || '');
  const agentRole = String(process.env.KIT_AGENT_ROLE || input.agentRole || input.agent_type || input.subagent_type || '');
  let transcriptPath = String(input.transcript_path || input.transcriptPath || '');
  if (!transcriptPath && CONVERSATION_ID.test(cid) && (opts.appDataDir || process.env.ANTIGRAVITY_APP_DATA)) {
    transcriptPath = resolveBrainTranscript(cid, { appDataDir: opts.appDataDir || process.env.ANTIGRAVITY_APP_DATA });
  }
  const initialDenied = cwdBad
    ? 'Held: invalid cwd path.'
    : (cidTraversal ? 'Held: invalid conversationId containing path traversal.' : (cidInvalid ? 'Held: invalid conversationId.' : ''));
  const out = { tool_name: '', tool_input: {}, cwd, cid, hasAgentField, agentId, agentRole, transcriptPath, rawName: name, rawArgs: args, tool_use_id: String(tc.id || input.tool_use_id || ''), outwardHold: '', denied: initialDenied };
  const bare = bareOf(name);
  if (name === 'run_command') {
    const command = oneArg(args, COMMAND_NAMES);
    if (!command) out.denied = 'Held: run_command requires one non-empty command.';
    else {
      out.tool_name = (opts.platform || process.platform) === 'win32' ? 'PowerShell' : 'Bash';
      out.tool_input = { command };
    }
  } else if (name === 'edit_file') {
    const file = oneArg(args, ['Path', 'AbsolutePath', 'TargetFile']);
    const stray = Object.keys(args).filter((k) => /^(path|file_path|absolutepath|targetfile)$/i.test(k));
    if (!file || stray.some((k) => args[k] !== file && String(args[k] || '').trim())) out.denied = 'Held: edit_file requires one non-empty Path.';
    else if (Object.prototype.hasOwnProperty.call(args, 'Edits') || Object.prototype.hasOwnProperty.call(args, 'edits')) {
      const rawEdits = Object.prototype.hasOwnProperty.call(args, 'Edits') ? args.Edits : args.edits;
      if (!Array.isArray(rawEdits) || rawEdits.length === 0) out.denied = 'Held: edit_file Edits must be a non-empty array.';
      else if (rawEdits.some((e) => !e || typeof e !== 'object' || Array.isArray(e))) out.denied = 'Held: edit_file Edits entries must be objects.';
      else {
        out.tool_name = 'MultiEdit';
        out.tool_input = {
          file_path: file,
          edits: rawEdits.map((e) => ({
            old_string: String(e.Target ?? e.old_string ?? ''),
            new_string: String(e.Replacement ?? e.new_string ?? ''),
            replace_all: e.replace_all !== undefined ? Boolean(e.replace_all) : true,
          })),
        };
      }
    } else {
      out.tool_name = 'Edit';
      out.tool_input = { file_path: file, old_string: String(args.Target ?? ''), new_string: String(args.Replacement ?? ''), replace_all: true };
    }
  } else if (name === 'write_file') {
    const file = oneArg(args, ['Path', 'AbsolutePath', 'TargetFile']);
    const stray = Object.keys(args).filter((k) => /^(path|file_path|absolutepath|targetfile)$/i.test(k));
    if (args.Append === true || args.append === true) out.denied = 'Held: write_file with Append is refused; read and edit the file instead.';
    else if (!file || stray.some((k) => args[k] !== file && String(args[k] || '').trim())) out.denied = 'Held: write_file requires one non-empty Path.';
    else {
      out.tool_name = 'Write';
      out.tool_input = { file_path: file, content: String(args.Content ?? '') };
    }
  } else if (name === 'read_file' || name === 'view_file') {
    const file = oneArg(args, READ_PATH_NAMES);
    if (!file) out.denied = 'Held: a read call requires one non-empty path.';
    else {
      out.tool_name = 'Read';
      out.tool_input = { file_path: file };
    }
  } else if (name === 'grep_search' || name === 'Grep') {
    out.tool_name = 'Grep';
    out.tool_input = {
      pattern: String(args.Pattern ?? args.pattern ?? args.Query ?? args.query ?? ''),
      path: String(args.SearchPath ?? args.Path ?? args.path ?? ''),
      glob: String(args.glob ?? ''),
    };
  } else if (name === 'find_by_name' || name === 'Glob') {
    out.tool_name = 'Glob';
    out.tool_input = {
      pattern: String(args.Pattern ?? args.pattern ?? ''),
      path: String(args.SearchDirectory ?? args.Path ?? args.path ?? ''),
    };
  } else if (name === 'Workflow' || name === 'Skill' || /^ReadMcpResource/i.test(name)) {
    out.tool_name = name;
    out.tool_input = args;
  } else if (/^board_/i.test(bare)) {
    out.denied = `Held: ${bare} is blocked by kit swarm rules (Intake 7).`;
  } else if (name === 'ask_question') {
    const hasLower = Object.prototype.hasOwnProperty.call(args, 'questions');
    const hasUpper = Object.prototype.hasOwnProperty.call(args, 'Questions');
    if (hasUpper || !Array.isArray(args.questions) || args.questions.length === 0) {
      out.denied = 'Held: ask_question requires a non-empty questions list.';
    } else {
      out.tool_name = 'AskUserQuestion';
      out.tool_input = {
        questions: args.questions.map((q) => ({
          ...q,
          options: (q.options || []).map((o) => (typeof o === 'string' ? { label: o, description: '' } : o)),
        })),
      };
    }
  } else if (name === 'manage_task') {
    const actions = [args.Action, args.action].filter((v) => v !== undefined).map((v) => String(v).trim().toLowerCase());
    if (!actions.length || actions.some((a) => !a || a === 'send_input') || new Set(actions).size > 1) {
      out.denied = 'Held: manage_task action is refused.';
    } else {
      out.tool_name = 'ManageTask';
      out.tool_input = args;
    }
  } else if (AGENT_CALLS.has(bare)) {
    const text = sentStrings(args).join('\n');
    const needsText = !OPTIONAL_TEXT.has(bare) && !(bare === 'swarm' && args.action && String(args.action).toLowerCase() !== 'add');
    if (needsText && !text) out.denied = 'Held: agent call requires a task or prompt.';
    else {
      const target = args.target || {};
      const role = ROLE_MAP[args.role || target.role];
      out.tool_name = 'Agent';
      out.tool_input = { ...args, prompt: text };
      if (bare === 'delegate_task' && role) out.tool_input.subagent_type = role;
      if (bare === 'invoke_subagent' && !out.tool_input.subagent_type) {
        const namedType = args.TypeName && !/^(self|general|general-purpose)$/i.test(String(args.TypeName)) ? String(args.TypeName) : '';
        const sub = namedType || (args.Role ? String(args.Role) : '');
        if (sub) out.tool_input.subagent_type = ROLE_MAP[sub.toLowerCase()] || sub;
      }
      if (bare === 'swarm') {
        const action = args.action ? String(args.action).toLowerCase() : 'add';
        out.tool_input._kitSwarmAction = action;
        const taskArr = Array.isArray(args.tasks) ? args.tasks : [];
        const count = Math.max(typeof args.n === 'number' ? args.n : 0, taskArr.length, action === 'add' || action === 'fork' ? 1 : 0);
        if (count > 0) out.tool_input._kitSwarmCount = count;
        const firstTask = taskArr.find((tk) => tk && typeof tk === 'object') || {};
        const rawRole = String(args.subagent_type || args.role || firstTask.role || args.name || firstTask.name || '').trim().replace(/-\d+$/, '').toLowerCase();
        const mappedRole = SWARM_ROLES[rawRole];
        if (mappedRole) out.tool_input.subagent_type = mappedRole;
        const hasIsoWs = (ws) => ws === 'share' || ws === 'branch';
        if (!out.tool_input.isolation && (hasIsoWs(args.workspace) || taskArr.some((tk) => tk && typeof tk === 'object' && hasIsoWs(tk.workspace)))) {
          out.tool_input.isolation = 'worktree';
        }
      }
      const model = args.model || args.Model || target.model || (args.modelSelection && args.modelSelection.model);
      if (model) out.tool_input.model = model;
    }
  } else if (bare === 'send_message') {
    const text = sentStrings(args).join('\n');
    if (!text) out.denied = 'Held: agent call requires a task or prompt.';
    else {
      out.tool_name = 'SendMessage';
      out.tool_input = { ...args, to: String(args.Recipient ?? args.to ?? ''), message: text };
    }
  } else if (name === 'run_workflow' || owner().OUTWARD_TOOLS.includes(bare)) {
    // The call keeps its name and arguments, so a grant is matched against the same act text the lead quoted.
    if (isAgentCaller(out)) {
      out.denied = 'Held: outward acts belong to the lead; hand this call back to the lead.';
    } else {
      const call = { tool_name: name, tool_input: args };
      out.tool_name = name;
      out.tool_input = args;
      out.outwardHold = owner().askText(`${bare} is an outward act (rule:outward-acts)`, call, owner().actText(call));
    }
  } else if (/^mcp__/i.test(name) && !MCP_PREFIX.test(name) && name !== 'mcp__terminal__run_in_terminal') {
    const call = { tool_name: name, tool_input: args };
    out.tool_name = name;
    out.tool_input = args;
    out.outwardHold = owner().askText(`calling external MCP tool ${name}`, call, owner().actText(call));
  } else {
    out.denied = 'Held: unmapped tool is not permitted.';
  }
  return out;
}

// A path's segments as a file system may read them: . and .. walked, and for each name its NTFS stream suffix, its
// trailing dots and spaces and its letter case dropped.
function segmentsOf(filePath) {
  const out = [];
  for (const [i, raw] of String(filePath).split(/[\\/]+/).entries()) {
    if (raw === '..') out.pop();
    else if (raw && raw !== '.') {
      const name = i === 0 && /^[A-Za-z]:$/.test(raw) ? raw : raw.replace(/:.*$/, '').replace(/[. ]+$/, '');
      if (name) out.push(name.toLowerCase());
    }
  }
  return out;
}

// The nearest existing folder of a path, resolved through its links, with the part that does not exist yet re-added.
function realNearest(p) {
  let cur = path.resolve(p);
  const tail = [];
  while (!fs.existsSync(cur)) {
    const up = path.dirname(cur);
    if (up === cur) break;
    tail.unshift(path.basename(cur));
    cur = up;
  }
  let base = cur;
  try { base = fs.realpathSync.native(cur); } catch { /* keep the spelled folder */ }
  return path.join(base, ...tail);
}

// A credential file is never read by an agent. The sample templates are the one carve-out. The path is judged as written,
// as resolved from the call's folder, and as its links lead.
function sensitiveParts(parts) {
  const base = parts[parts.length - 1] || '';
  if (base.startsWith('.env') && !SAMPLE_ENV.has(base)) return true;
  if (SECRET_BASENAMES.has(base) || SECRET_EXT.test(base)) return true;
  if (parts.includes('.ssh') || parts.includes('.gnupg') || parts.includes('secrets')) return true;
  if (parts.length >= 2 && parts[parts.length - 2] === '.aws' && base === 'credentials') return true;
  if (parts.length >= 3 && parts[parts.length - 3] === '.config' && parts[parts.length - 2] === 'gh' && base === 'hosts.yml') return true;
  if (parts.length >= 2 && parts[parts.length - 2] === '.kube' && base === 'config') return true;
  if (parts.length >= 2 && parts[parts.length - 2] === '.docker' && base === 'config.json') return true;
  if (parts.includes('kit-guard') || base === 'red-run.key') return true;
  return false;
}
function isSensitive(filePath, cwd) {
  const raw = String(filePath || '');
  const abs = path.resolve(cwd, raw);
  if ([raw, abs, realNearest(abs)].some((spelling) => sensitiveParts(segmentsOf(spelling)))) return true;
  try {
    const st = fs.statSync(abs, { bigint: true });
    if (st.isFile() && st.nlink > 1n) {
      const roots = [...new Set([path.dirname(abs), path.resolve(cwd), path.join(path.resolve(cwd), '.ssh'), path.join(path.resolve(cwd), '.aws')])];
      for (const dir of roots) {
        let entries = [];
        try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { continue; }
        for (const e of entries) {
          if (!e.isFile()) continue;
          const p = path.join(dir, e.name);
          if (!sensitiveParts(segmentsOf(p))) continue;
          try {
            const s2 = fs.statSync(p, { bigint: true });
            if (s2.ino === st.ino && s2.dev === st.dev) return true;
          } catch { /* ignore */ }
        }
      }
    }
  } catch { /* missing or unreadable */ }
  return false;
}

// macOS keeps /var, /tmp and /etc as the system's own links into /private.
const systemLink = (p) => process.platform === 'darwin' && ['/var', '/tmp', '/etc'].includes(p);

// Whether any existing part of a path is a link or a junction, a dangling one included. A part that cannot be read
// counts as one.
function hasLink(p) {
  let cur = path.resolve(p);
  for (;;) {
    try {
      const st = fs.lstatSync(cur);
      if (!systemLink(cur)) {
        if (st.isSymbolicLink()) return true;
        try { fs.readlinkSync(cur); return true; } catch { /* not a link */ }
      }
    } catch (e) {
      if (e.code !== 'ENOENT' && e.code !== 'ENOTDIR') return true;
    }
    const up = path.dirname(cur);
    if (up === cur) return false;
    cur = up;
  }
}

function plainSingleFile(p) {
  try {
    const st = fs.lstatSync(p);
    return !st.isSymbolicLink() && st.isFile() && st.nlink === 1;
  } catch {
    return false;
  }
}

// The .agents folder of the workspace a call runs in: the nearest one at or above its folder, or ''. The home folder's
// own .agents holds a user's tools, not a workspace, so it counts only for a call made in the home folder itself.
function agentsDirOf(wsBase) {
  const start = path.resolve(wsBase);
  const home = foldPath(path.resolve(os.homedir()));
  for (let dir = start; ; dir = path.dirname(dir)) {
    if (dir !== start && foldPath(dir) === home) return '';
    const agents = path.join(dir, '.agents');
    if (fs.lstatSync(agents, { throwIfNoEntry: false })) return agents;
    if (path.dirname(dir) === dir) return '';
  }
}

const AGY_KNOWN_EVENTS = Object.freeze(['SessionStart', 'PreInvocation', 'PreToolUse', 'PostToolUse', 'Stop', 'SubagentStop']);
const AGY_KNOWN_EVENT_SET = new Set(AGY_KNOWN_EVENTS);

function validateAgyHooksDoc(doc) {
  if (!doc || typeof doc !== 'object' || Array.isArray(doc)) {
    return { ok: false, error: 'hooks.json must be a JSON object' };
  }
  const topKeys = Object.keys(doc);
  if (topKeys.length === 0) {
    return { ok: false, error: 'hooks.json is empty' };
  }
  if (topKeys.length !== 1 || topKeys[0] !== 'hooks') {
    return { ok: false, error: `unexpected top-level key(s) beside hooks: ${topKeys.join(', ')}` };
  }
  const eventMap = doc.hooks;
  if (!eventMap || typeof eventMap !== 'object' || Array.isArray(eventMap)) {
    return { ok: false, error: 'hooks.json "hooks" must be an object' };
  }
  for (const [eventName, entries] of Object.entries(eventMap)) {
    if (!AGY_KNOWN_EVENT_SET.has(eventName)) {
      return { ok: false, error: `unknown AGY hook event: ${eventName}` };
    }
    if (!Array.isArray(entries)) {
      return { ok: false, error: `event ${eventName} must be an array` };
    }
    for (const entry of entries) {
      if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
        return { ok: false, error: `event ${eventName} contains a non-object entry` };
      }
      if (Object.prototype.hasOwnProperty.call(entry, 'hooks')) {
        return { ok: false, error: `event ${eventName} uses nested hooks array` };
      }
      if (entry.type !== 'command' || typeof entry.command !== 'string' || !entry.command.trim()) {
        return { ok: false, error: `event ${eventName} entry must be a command with non-empty command string` };
      }
      if (eventName === 'PostToolUse' && entry.matcher !== '*') {
        return { ok: false, error: 'PostToolUse entry must specify matcher "*"' };
      }
      if (entry.matcher !== undefined && (typeof entry.matcher !== 'string' || !entry.matcher.trim())) {
        return { ok: false, error: `event ${eventName} entry has invalid matcher` };
      }
    }
  }
  return { ok: true, error: '' };
}

function validateAgyHooksFile(hooksPath) {
  if (hasLink(hooksPath) || !plainSingleFile(hooksPath)) {
    return { ok: false, error: 'hooks.json is a symlink, hardlink, or non-regular file', doc: null };
  }
  let doc;
  try {
    doc = JSON.parse(fs.readFileSync(hooksPath, 'utf8'));
  } catch {
    return { ok: false, error: 'hooks.json is unreadable or invalid JSON', doc: null };
  }
  const v = validateAgyHooksDoc(doc);
  return { ok: v.ok, error: v.error, doc: v.ok ? doc : null };
}

function loadUserHookAllowlist(claudeHome, opts = {}) {
  if (Array.isArray(opts.allowedUserHooks)) {
    return new Set(opts.allowedUserHooks.map((x) => String(x).trim().toLowerCase()).filter(Boolean));
  }
  if (!claudeHome) return new Set();
  const allowPath = path.join(claudeHome, 'kit-agy', 'user-hooks-allow.json');
  try {
    if (!fs.existsSync(allowPath) || hasLink(allowPath) || !plainSingleFile(allowPath)) return new Set();
    const rec = JSON.parse(fs.readFileSync(allowPath, 'utf8'));
    if (!rec || !Array.isArray(rec.allowedCommandSha256)) return new Set();
    return new Set(rec.allowedCommandSha256.map((x) => String(x).trim().toLowerCase()).filter((h) => /^[0-9a-f]{64}$/.test(h)));
  } catch {
    return new Set();
  }
}

function verifyKitAndUserEntries(doc, claudeHome, opts = {}) {
  if (!doc || !doc.hooks) return { ok: false, error: 'missing hooks object' };
  const adapterPosix = posixOf(path.join(claudeHome, 'kit-tools', 'agy-adapter.cjs'));
  const guardPosix = posixOf(path.join(claudeHome, 'kit-hooks', 'judgment-guard.cjs'));
  const denyPosix = posixOf(path.join(claudeHome, 'kit-agy', 'deny.json'));
  const denyMsg = 'Held: hook launch failure. Run node scripts/kit-agy-install.mjs from the project.';
  const esc = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const nodePrefix = '^(?:node|node\\.exe|"[^"&|^<>%\\r\\n\\0$;`\\\\\'\\t!()]+") ';
  const fallbackRe = ` \\|\\| sort "${esc(denyPosix)}"(?: \\|\\| echo '${esc(JSON.stringify({ decision: 'deny', reason: denyMsg }))}')?`;
  const adapterPlainRe = new RegExp(`${nodePrefix}"${esc(adapterPosix)}"$`);
  const adapterPreRe = new RegExp(`${nodePrefix}"${esc(adapterPosix)}"${fallbackRe}$`);
  const guardPreRe = new RegExp(`${nodePrefix}"${esc(guardPosix)}"${fallbackRe}$`);
  const isKitAdapterPre = (e) => e.matcher === '*' && typeof e.command === 'string' && adapterPreRe.test(e.command);
  const isKitAdapterPlain = (e) => e.matcher === '*' && typeof e.command === 'string' && adapterPlainRe.test(e.command);
  const isKitGuardPre = (e) => e.matcher === '*' && typeof e.command === 'string' && guardPreRe.test(e.command);
  const pre = Array.isArray(doc.hooks.PreToolUse) ? doc.hooks.PreToolUse : [];
  const hasAdapterPre = pre.some((e) => isKitAdapterPre(e));
  const hasGuardPre = pre.some((e) => isKitGuardPre(e));
  if (!hasAdapterPre || !hasGuardPre) {
    return { ok: false, error: 'missing required kit PreToolUse entries or fallback' };
  }
  const allowlist = loadUserHookAllowlist(claudeHome, opts);
  for (const [evName, entries] of Object.entries(doc.hooks)) {
    for (const e of entries) {
      if (evName === 'PreToolUse' ? (isKitAdapterPre(e) || isKitGuardPre(e)) : isKitAdapterPlain(e)) {
        if (e.matcher !== '*') return { ok: false, error: `kit entry in ${evName} missing matcher "*"` };
        continue;
      }
      const cmdHash = sha256(e.command).toLowerCase();
      if (e.matcher !== '*' || !allowlist.has(cmdHash)) {
        return { ok: false, error: `unallowlisted hook entry in ${evName}` };
      }
    }
  }
  return { ok: true, error: '' };
}

// The SHA check: a changed adapter or a changed hooks file is refused before any guard runs.
function shaFault(input, opts) {
  if (!opts.claudeHome) return null;
  const homeCheck = validateInstallPath(opts.claudeHome, 'claudeHome');
  if (!homeCheck.ok) return `Held: ${homeCheck.error}.`;
  if (hasLink(opts.claudeHome)) return 'Held: the claudeHome install path is reached through a link.';
  const adapterSha = path.join(opts.claudeHome, 'kit-agy', 'adapter.sha');
  const hooksSha = path.join(opts.claudeHome, 'kit-agy', 'hooks.sha');
  if (hasLink(adapterSha) || hasLink(hooksSha)) return 'Held: the kit-agy record is reached through a link.';
  if (fs.existsSync(adapterSha)) {
    if (!plainSingleFile(adapterSha)) return 'Held: adapter.sha is not a plain single-link file.';
    const actual = sha256File(__filename);
    if (fs.readFileSync(adapterSha, 'utf8').trim() !== actual) {
      let vouched = false;
      const inst = path.join(opts.claudeHome, 'kit-install.json');
      try {
        if (!hasLink(inst) && plainSingleFile(inst) && fs.statSync(inst).mtimeMs >= fs.statSync(adapterSha).mtimeMs) {
          const rec = JSON.parse(fs.readFileSync(inst, 'utf8'));
          if (rec && rec.files && rec.files['kit-tools/agy-adapter.cjs'] === actual) vouched = true;
        }
      } catch { vouched = false; }
      if (!vouched) return 'Held: adapter sha mismatch. Run node scripts/kit-agy-install.mjs from the project.';
    }
  }
  if (!fs.existsSync(hooksSha)) return null;
  if (!plainSingleFile(hooksSha)) return 'Held: hooks.sha is not a plain single-link file.';
  // A workspace with no .agents folder has no adapter wired to it. One that has the folder must hold the recorded file
  // (or, if .agents/hooks.json is absent, have verified global kit wiring in ~/.gemini/config/hooks.json).
  const wsBase = input.cwd || (Array.isArray(input.workspacePaths) && input.workspacePaths[0]) || opts.projectDir || process.cwd();
  const agents = agentsDirOf(wsBase);
  if (!agents) return null;
  if (hasLink(agents)) return 'Held: hooks sha mismatch. Run node scripts/kit-agy-install.mjs from the project.';
  const hooks = path.join(agents, 'hooks.json');
  if (!fs.existsSync(hooks)) {
    const globalHooks = opts.globalHooksPath
      ? path.resolve(opts.globalHooksPath)
      : path.join(process.env.GEMINI_HOME || path.join(os.homedir(), '.gemini'), 'config', 'hooks.json');
    if (fs.existsSync(globalHooks)) {
      const gv = validateAgyHooksFile(globalHooks);
      if (gv.ok) {
        const globalShaFile = path.join(opts.claudeHome, 'kit-agy', 'global-hooks.sha');
        const globalShaOk = fs.existsSync(globalShaFile) && !hasLink(globalShaFile) && plainSingleFile(globalShaFile)
          && fs.readFileSync(globalShaFile, 'utf8').trim() === sha256File(globalHooks);
        const kitOk = verifyKitAndUserEntries(gv.doc, opts.claudeHome, opts).ok;
        if (globalShaOk && kitOk) return null;
      }
    }
    return 'Held: hooks sha mismatch. Run node scripts/kit-agy-install.mjs from the project.';
  }
  if (hasLink(hooks) || !plainSingleFile(hooks)) {
    return 'Held: hooks sha mismatch. Run node scripts/kit-agy-install.mjs from the project.';
  }
  const parsed = validateAgyHooksFile(hooks);
  if (!parsed.ok) {
    return `Held: hooks.json rejected (${parsed.error}). Run node scripts/kit-agy-install.mjs from the project.`;
  }
  if (fs.readFileSync(hooksSha, 'utf8').trim() === sha256File(hooks)) {
    return null;
  }
  const allowCheck = verifyKitAndUserEntries(parsed.doc, opts.claudeHome, opts);
  if (allowCheck.ok) return null;
  return 'Held: hooks sha mismatch. Run node scripts/kit-agy-install.mjs from the project.';
}

// The lead check: a session that SessionStart registered (in memory, or by its marker file from an earlier process).
function isLead(cid, opts) {
  if (leads.has(cid)) return true;
  if (!opts.claudeHome || !CONVERSATION_ID.test(cid)) return false;
  const marker = path.join(opts.claudeHome, 'kit-agy', 'leads', cid);
  return !hasLink(marker) && fs.existsSync(marker);
}

// The kit's guard files: the project's .claude folder, or the kit repo's project folder.
function guardDirOf(projDir) {
  return fs.existsSync(path.join(projDir, '.claude', 'owner-proof.cjs')) ? path.join(projDir, '.claude') : path.join(projDir, 'project', '.claude');
}

// A guard file the call needs: a missing one is a deny (the project guards hold the owner's acts, so they fail closed).
function requireGuard(dir, name) {
  const file = path.join(dir, name);
  if (!fs.existsSync(file)) throw new Error(`guard ${name} is missing`);
  return require(file);
}

// A project the launcher holds a record for is checked against it, as the launcher checks it, from the call's project
// and the call's own folder: any difference holds the call. Returns the guard files those records vouch for, or null
// when no record covers the call.
function recordedGuards(folders, claudeHome) {
  if (!claudeHome) return null;
  const launcher = path.join(claudeHome, 'kit-tools', 'kit-launch.cjs');
  if (!fs.existsSync(launcher)) return null;
  const launch = require(launcher);
  const vouched = new Set();
  const checked = new Set();
  for (const start of folders.filter(Boolean).flatMap((f) => [path.resolve(f), realNearest(f)])) {
    for (let dir = start; ; dir = path.dirname(dir)) {
      const file = path.join(claudeHome, 'kit-guard', launch.recordName(dir), 'record.json');
      if (fs.existsSync(file)) {
        if (!checked.has(file)) {
          checked.add(file);
          // A record that cannot be read throws, so the call is held.
          const rec = JSON.parse(fs.readFileSync(file, 'utf8'));
          const at = rec.projectDir ? path.resolve(rec.projectDir) : dir;
          const v = launch.verify(at, rec, [dir]);
          const faults = [...v.changed, ...(v.hooksPath ? ['core.hooksPath'] : []), ...v.settings.map((s) => posixOf(s.file))];
          if (faults.length) throw new Error(`install record mismatch: ${faults.join(', ')}`);
          for (const key of Object.keys(rec.files || {})) vouched.add(foldPath(realNearest(path.join(at, key))));
        }
        break;
      }
      if (path.dirname(dir) === dir) break;
    }
  }
  return checked.size ? vouched : null;
}

// A user-layer hook that install user recorded runs only with the recorded bytes: a changed or missing one is a fault.
function hookFault(claudeHome, name, { requireEntry = false } = {}) {
  if (!claudeHome) return requireEntry ? `kit-hooks/${name} cannot be verified without a Claude home` : '';
  const homeCheck = validateInstallPath(claudeHome, 'claudeHome');
  if (!homeCheck.ok) return homeCheck.error;
  if (hasLink(claudeHome)) return 'claudeHome is reached through a link';
  const record = path.join(claudeHome, 'kit-install.json');
  if (hasLink(record)) return 'kit-install.json is reached through a link';
  if (!fs.existsSync(record)) return requireEntry ? 'kit-install.json install record is missing' : '';
  if (!plainSingleFile(record)) return 'kit-install.json is not a plain single-link file';
  let want = '';
  try {
    want = (JSON.parse(fs.readFileSync(record, 'utf8')).files || {})[`kit-hooks/${name}`] || '';
  } catch {
    return 'kit-install.json is unreadable';
  }
  if (!want) return requireEntry ? `kit-hooks/${name} is not recorded in kit-install.json` : '';
  const file = path.join(claudeHome, 'kit-hooks', name);
  if (hasLink(file)) return `kit-hooks/${name} is reached through a link`;
  return plainSingleFile(file) && sha256File(file) === want ? '' : `kit-hooks/${name} differs from kit-install.json`;
}

// A user-layer hook: skipped when it is not installed, or when it exports no check (an older shape the launcher runs).
function userCheck(hooksDir, name, claudeInput, claudeHome) {
  const fault = hookFault(claudeHome, name);
  if (fault) throw new Error(fault);
  const file = path.join(hooksDir, name);
  if (!fs.existsSync(file)) return null;
  if (!/\bexports\.check\b|module\.exports\s*=\s*\{[^}]*\bcheck\b/.test(fs.readFileSync(file, 'utf8'))) return null;
  try {
    return require(file).check(claudeInput);
  } catch (err) {
    try {
      return require(path.join(hooksDir, 'hook-error.cjs')).onError(name.replace(/\.cjs$/, ''), err, claudeInput.cwd);
    } catch {
      return { hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: 'hook error: lead review: hook-error.cjs is missing' } };
    }
  }
}

/**
 * The shared test contract (why-rule.cjs contractCheck) for a write or shell call. It is loaded only for
 * those calls, so a Read or a question in a folder with no kit never needs it. The copy is the Claude folder's when one
 * is named there (held to install user's record), else the one beside this file; never the home folder's by default.
 *
 * Args:
 *     n: the mapped call
 *     opts: { claudeHome }
 *
 * Returns:
 *     a deny answer, or null
 */
// The git common folder and root of a workspace, read without spawning git (safe even without a PATH git).
function gitCommonDir(cwd) {
  if (!cwd) return null;
  for (let dir = path.resolve(String(cwd)); ; dir = path.dirname(dir)) {
    const dotGit = path.join(dir, '.git');
    let st = null;
    try { st = fs.statSync(dotGit); } catch { /* no .git here: go up */ }
    if (st && st.isDirectory()) return { root: dir, common: dotGit };
    if (st && st.isFile()) {
      const m = /^gitdir:\s*(.+)$/m.exec(fs.readFileSync(dotGit, 'utf8'));
      const gitdir = m ? path.resolve(dir, m[1].trim()) : null;
      let common = gitdir;
      if (gitdir) {
        try { common = path.resolve(gitdir, fs.readFileSync(path.join(gitdir, 'commondir'), 'utf8').trim()); } catch { /* a plain gitdir */ }
      }
      return { root: dir, common };
    }
    if (path.dirname(dir) === dir) return null;
  }
}

function nextLaunchCount(cwd, sessionId) {
  const sid = String(sessionId || 'default');
  const info = gitCommonDir(cwd);
  const common = info && info.common;
  const key = `${common || path.resolve(String(cwd || '.'))}\0${sid}`;
  let count = (agyThreadLaunches.get(key) || 0) + 1;
  if (common) {
    const file = path.join(common, 'kit-thread-launches.json');
    let map = {};
    try { map = JSON.parse(fs.readFileSync(file, 'utf8')); } catch { map = {}; }
    if (!map || typeof map !== 'object' || Array.isArray(map)) map = {};
    count = Math.max(count, (Number(map[sid]) || 0) + 1);
    map[sid] = count;
    try { fs.writeFileSync(file, JSON.stringify(map)); } catch { /* in-process count remains active */ }
  }
  agyThreadLaunches.set(key, count);
  return count;
}

// Whether any gate-lock file is there, read as the write guard reads it: the git common folder and the worktree's .kit.
function gateLockPresent(cwd) {
  const info = gitCommonDir(cwd);
  if (!info) return false;
  const files = [path.join(info.root, '.kit', 'gate-lock.json'), path.join(info.root, '.kit', 'kit-gate-lock.json')];
  if (info.common) files.push(path.join(info.common, 'kit-gate-lock.json'));
  return files.some((f) => { try { fs.lstatSync(f); return true; } catch { return false; } });
}

function agyContractCheck(n, opts) {
  if (!WRITES.has(n.tool_name) && !SHELLS.has(n.tool_name)) return null;
  const home = (opts && opts.claudeHome) || '';
  const locked = gateLockPresent(path.resolve(n.cwd));
  const hasUserHooks = Boolean(home && (fs.existsSync(path.join(home, 'kit-hooks')) || fs.existsSync(path.join(home, 'kit-install.json'))));
  const fault = hookFault(home, 'why-rule.cjs', { requireEntry: locked && hasUserHooks });
  if (fault) {
    return locked
      ? deny(`Held: a gate lock is in force and the test contract rule cannot be verified (${fault}). The owner reinstalls the kit.`)
      : deny(`Held: ${fault}. The owner reinstalls the kit.`);
  }
  const installed = home ? path.join(home, 'kit-hooks', 'why-rule.cjs') : '';
  const file = installed && fs.existsSync(installed) ? installed : path.resolve(__dirname, '..', 'kit-hooks', 'why-rule.cjs');
  // A rule file that is missing, or one with no contract, holds a write or a shell call while a gate lock is present,
  // as the write guard does; with no lock there is nothing for it to hold.
  const rule = fs.existsSync(file) ? require(file) : {};
  if (typeof rule.contractCheck !== 'function') {
    return locked ? deny('Held: a gate lock is in force and the test contract cannot run: why-rule.cjs is missing or has no contract. The owner reinstalls the kit.') : null;
  }
  const r = rule.contractCheck({ tool_name: n.tool_name, tool_input: n.tool_input, cwd: path.resolve(n.cwd) });
  return r && r.held ? deny(r.held.reason) : null;
}

// F1.4: the kit's shell reader (guard-read tokenize), loaded only from the kit's own source tree. An installed copy
// never loads a project file it has not vouched for, so it reads by the plain split below; both refuse every
// separator first, so a plain read is one command either way.
let kitReader;
function shellReader() {
  if (kitReader !== undefined) return kitReader;
  kitReader = null;
  const source = path.basename(__dirname) === 'kit-tools' && path.basename(path.dirname(__dirname)) === 'user';
  if (source) {
    try { kitReader = require(path.resolve(__dirname, '..', '..', 'project', '.claude', 'guard-read.cjs')); } catch { kitReader = null; }
  }
  return kitReader;
}

// One command that only reads: no second command (; | & or a line break), no redirect or subshell, a reader that
// runs no other program (less and more do), and no rg or git option that runs one.
function isPlainShellRead(cmd) {
  const raw = String(cmd || '').trim();
  if (!raw || /[;|&\r\n<>()`]|\$\(|Tee-Object|Set-Content|Add-Content|Out-File|Remove-Item|Move-Item|Copy-Item/i.test(raw)) return false;
  let words = null;
  const gr = shellReader();
  if (gr && typeof gr.tokenize === 'function') {
    try {
      const segs = gr.tokenize(gr.plainText(gr.joinContinuations(raw)));
      if (segs.length !== 1 || segs[0].some((x) => x.redirect)) return false;
      words = segs[0].map((x) => x.value);
    } catch {
      words = null;
    }
  }
  if (!words) words = raw.split(/\s+/).map((w) => w.replace(/^['"]|['"]$/g, ''));
  while (words.length && /^[A-Za-z_]\w*=/.test(words[0])) words.shift();
  if (!words.length) return false;
  const first = words[0].replace(/\\/g, '/').split('/').pop().toLowerCase().replace(/\.(exe|cmd|bat)$/, '');
  if (first === 'git') return /^(status|diff|log|show|rev-parse)$/.test(words[1] || '') && !words.some((a) => /^--output/.test(a) || /^(?:-c|--ext-diff|--textconv)$/.test(a));
  if (first === 'rg' && words.some((a) => /^--(?:pre|pre-glob|search-zip|hostname-bin)(?:=|$)/i.test(a) || /^-[^-]*z/.test(a))) return false;
  return PLAIN_SHELL_READERS.has(first);
}

// F1.6: a command that prints the whole environment: printenv or env with nothing to run, set with no assignment,
// and a PowerShell list of the Env: drive (all of it, or a wildcard part). The same reading as guard-read's.
const ENV_DUMP_RE = /(?:^|[;&|\n(]\s*|\bcmd(?:\.exe)?\s+(?:\/[a-z]\s+)*)(?:printenv|env|set)\s*(?=$|[;&|\n)])|\b(?:get-childitem|gci|dir|ls|get-item|gi)\s+(?:-(?:literal)?path[\s:=]+)?['"]?env:[\\/]?(?:[^\s;|&)'"]*[*?[][^\s;|&)'"]*)?['"]?(?=$|[\s;|&)])/i;

function fallbackEnvRead(n) {
  const isAgent = isAgentCaller(n);
  const tool = n.tool_name;
  const t = n.tool_input || {};
  if (tool === 'Read' || SEARCH_TOOLS.has(tool)) {
    for (const val of [t.file_path, t.path, t.glob, t.pattern]) {
      if (!val) continue;
      const s = String(val).replace(/^~(?=[\\/]|$)/, os.homedir()).replace(/\\/g, '/');
      if (RED_KEY_RE.test(s) || RED_KEY_RE.test(realNearest(path.resolve(n.cwd, s)).replace(/\\/g, '/'))) {
        return deny('Held: red-run.key and kit-guard paths cannot be read or searched.');
      }
      if (HOST_CRED_RE.test(s) || HOST_CRED_RE.test(realNearest(path.resolve(n.cwd, s)).replace(/\\/g, '/'))) {
        return deny('Held: host credential files cannot be read or searched.');
      }
      // A search rooted at a credential folder reads the files in it (~/.aws holds credentials, ~/.config holds gh).
      if (SEARCH_TOOLS.has(tool) && val === t.path && (HOST_CRED_DIR_RE.test(s) || HOST_CRED_DIR_RE.test(realNearest(path.resolve(n.cwd, s)).replace(/\\/g, '/')))) {
        return deny('Held: host credential folders cannot be searched.');
      }
      if (isAgent && /\bkit-unit-locks\b/i.test(s)) return deny('Held: kit-unit-locks cannot be read by a subagent.');
    }
    return null;
  }
  if (SHELLS.has(tool)) {
    const cmd = String(t.command || '');
    const expanded = cmd.replace(/~(?=[\\/])/g, os.homedir().replace(/\\/g, '/')).replace(/\\/g, '/');
    if (/\bKIT_RED_RUN_SECRET\b/i.test(cmd) || /\bsecret-tool\b/i.test(cmd)) {
      return deny('Held: red-run secrets and secret-tool lookups are refused.');
    }
    if (ENV_DUMP_RE.test(cmd)) return deny('Held: a dump of the whole environment (printenv, env, set, the Env: drive) can print KIT_RED_RUN_SECRET; read the one variable you need by name.');
    if (RED_KEY_RE.test(expanded) || HOST_CRED_RE.test(expanded)) {
      return deny('Held: red-run.key and host credential files are not readable from shell commands.');
    }
    if (isAgent && /\bkit-unit-locks\b/i.test(cmd)) return deny('Held: kit-unit-locks cannot be accessed by a subagent.');
  }
  return null;
}

// M7: the owner's tap, taken only from the kit-approve.cjs that kit-install.json records, compiled from the bytes that were hashed
// (builtins only), and never for a subagent. Any fault is a no, so the hold stands and the usual grant still applies.
function m7Approved(claudeInput, kind, claudeHome) {
  try {
    if (!claudeHome || claudeInput.agent_id || claudeInput.agentId) return false;
    const record = path.join(claudeHome, 'kit-install.json');
    const file = path.join(claudeHome, 'kit-tools', 'kit-approve.cjs');
    if (hasLink(record) || hasLink(file)) return false;
    const want = ((JSON.parse(fs.readFileSync(record, 'utf8')).files) || {})['kit-tools/kit-approve.cjs'];
    if (!want) return false;
    const bytes = fs.readFileSync(file);
    if (sha256(bytes) !== want) return false;
    const m = new Module(file, null);
    m.filename = file;
    m.paths = Module._nodeModulePaths(path.dirname(file));
    m.require = (id) => { if (Module.isBuiltin(id)) return require(id); throw new Error(`unverified require ${id}`); };
    m._compile(bytes.toString('utf8'), file);
    return m.exports.ownerApproved(claudeInput, kind) === true;
  } catch { return false; }
}

// An agent that names its role but no id (the host gave none) still needs one for the spend books and the call caps.
const capId = (n) => n.agentId || `agy-${String(n.cid || 'agent').slice(0, 16)}`;

function runGuards(n, opts) {
  const projDir = opts.projectDir || n.cwd;
  const dir = guardDirOf(projDir);
  const hooksDir = opts.claudeHome ? path.join(opts.claudeHome, 'kit-hooks') : path.resolve(__dirname, '..', 'kit-hooks');
  const claudeInput = {
    hook_event_name: 'PreToolUse', tool_name: n.tool_name, tool_input: n.tool_input, cwd: n.cwd,
    session_id: n.cid, conversation_id: n.cid, tool_use_id: n.tool_use_id, agent_type: n.agentRole,
    transcript_path: n.transcriptPath || undefined,
  };
  // A lead carries no id keys at all: an own key set to undefined reads as a child to a hook that tests the key.
  if (n.agentId) { claudeInput.agent_id = n.agentId; claudeInput.agentId = n.agentId; }
  const tool = n.tool_name;
  const answers = [];
  const command = SHELLS.has(tool) && typeof n.tool_input.command === 'string' ? n.tool_input.command : null;
  const vouched = recordedGuards([projDir, n.cwd], opts.claudeHome);
  // Fail closed against RCE on unrecorded projects when an installed launcher is present.
  if (vouched === null && opts.claudeHome && fs.existsSync(path.join(opts.claudeHome, 'kit-tools', 'kit-launch.cjs'))) {
    throw new Error('an unrecorded project cannot load project guards under an installed launcher');
  }
  // Under a record, a guard file the record does not name is never run.
  const guard = (name) => {
    if (vouched && !vouched.has(foldPath(realNearest(path.join(dir, name))))) throw new Error(`guard ${name} is not in the install record`);
    return requireGuard(dir, name);
  };
  const user = (name) => userCheck(hooksDir, name, claudeInput, opts.claudeHome);
  if (SHELLS.has(tool) || fs.existsSync(path.join(dir, 'guard-read.cjs'))) {
    const gr = guard('guard-read.cjs');
    if (typeof gr.checkEnvRead === 'function') {
      const envAns = gr.checkEnvRead(claudeInput);
      if (envAns && envAns.hookSpecificOutput) answers.push(envAns.hookSpecificOutput);
    }
    // Door 2: a direct write on a build branch with no matching preflight lock is held.
    if (typeof gr.preflightHold === 'function') {
      const held = gr.preflightHold(claudeInput);
      if (held) answers.push(held.hookSpecificOutput);
    }
  }

  // The shared reader's second reading: the command with each spelling written one way (guard-read canonical).
  let second = null;
  if (command !== null) {
    const canon = guard('guard-read.cjs').canonical(command);
    if (canon !== command) second = { ...claudeInput, tool_input: { ...n.tool_input, command: canon } };
  }
  const project = [
    ['owner-proof.cjs', WRITES.has(tool) || SHELLS.has(tool)],
    ['guard-delete.cjs', SHELLS.has(tool)],
    ['guard-outward.cjs', SHELLS.has(tool)],
  ];
  for (const [file, reads] of project) {
    if (!reads) continue;
    const mod = guard(file);
    const first = mod.check(claudeInput);
    answers.push(first && first.hookSpecificOutput);
    if (second && file !== 'guard-outward.cjs') {
      const h2 = (mod.check(second) || {}).hookSpecificOutput;
      const held = h2 && (h2.permissionDecision === 'deny' || h2.permissionDecision === 'ask');
      if (held && !(first && first.hookSpecificOutput && first.hookSpecificOutput.permissionDecision === 'allow')) answers.push(h2);
    }
  }
  if (SHELLS.has(tool)) {
    const grant = require(path.resolve(__dirname, 'owner-grant.cjs')).runsGrantTool(claudeInput);
    if (grant) answers.push(grant.hookSpecificOutput);
    const scoped = user('test-scope.cjs');
    if (scoped) {
      const h = scoped.hookSpecificOutput;
      const lifted = !isAgentCaller(n) && h && String(h.permissionDecisionReason || '').startsWith(HOLD_PREFIX) && m7Approved(claudeInput, 'test-scope', opts.claudeHome);
      if (!lifted) answers.push(h);
    }
  }
  // The call and dollar caps meter every tool an agent makes, not only its spawns.
  if (isAgentCaller(n)) {
    const capInput = { ...claudeInput, agent_id: capId(n), agentId: capId(n) };
    const cap = userCheck(hooksDir, 'call-cap.cjs', capInput, opts.claudeHome);
    if (cap) answers.push(cap.hookSpecificOutput);
  } else if (opts.leadHandoff === true || process.env.KIT_LEAD_HANDOFF === '1') {
    const capInput = { ...claudeInput, lead_handoff: true };
    const cap = userCheck(hooksDir, 'call-cap.cjs', capInput, opts.claudeHome);
    if (cap) answers.push(cap.hookSpecificOutput);
  }
  if (WRITES.has(tool) || SHELLS.has(tool)) {
    const ci = user('ci-fix.cjs');
    if (ci) answers.push(ci.hookSpecificOutput);
  }
  if (AGENT_TOOLS.has(tool)) {
    for (const name of ['canary.cjs', 'sweep-guard.cjs', 'agent-model.cjs']) {
      // A spawn an earlier guard already refused starts nothing, so agent-model counts no spawn and takes no slot for it.
      if (name === 'agent-model.cjs' && answers.some((a) => a && a.permissionDecision === 'deny')) continue;
      const out = user(name);
      if (out) answers.push(out.hookSpecificOutput);
      // A start the canary refuses never happens, so no later hook may count it.
      if (name === 'canary.cjs' && out && out.hookSpecificOutput && out.hookSpecificOutput.permissionDecision === 'deny') break;
    }
  }
  if (tool === 'AskUserQuestion') {
    const out = user('grounding.cjs');
    if (out) answers.push(out.hookSpecificOutput);
  }
  return answers.filter(Boolean);
}

// The merged answer: the strictest decision, with the reason of every check that holds the call, and how many hold it.
function mergeAnswers(list) {
  let decision = '';
  for (const o of list) {
    if (o.permissionDecision && (RANK[o.permissionDecision] || 0) > (RANK[decision] || 0)) decision = o.permissionDecision;
  }
  const holds = list.filter((o) => (RANK[o.permissionDecision] || 0) >= 2);
  const reasons = holds.map((o) => o.permissionDecisionReason).filter(Boolean);
  const notes = list.map((o) => o.additionalContext).filter(Boolean);
  return { decision, reasons, notes, holdCount: holds.length };
}

// The owner's yes: a deny that only holds for it may be lifted by a matching grant, for the lead alone (never a
// subagent), and only when it is the one check that holds the call.
function liftOwnerHold(n, merged, opts) {
  if (isAgentCaller(n)) return null;
  const reasons = merged.reasons;
  if (merged.holdCount !== 1 || reasons.length !== 1 || !reasons[0].startsWith(HOLD_PREFIX)) return null;
  if (!isLead(n.cid, opts)) return null;
  const lifted = require(path.resolve(__dirname, 'owner-grant.cjs')).lift(
    { hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: reasons[0] } },
    {
      hook_event_name: 'PreToolUse', tool_name: n.tool_name, tool_input: n.tool_input, cwd: n.cwd,
      session_id: n.cid, conversation_id: n.cid, tool_use_id: n.tool_use_id, provider: LEAD_PROVIDER,
    },
    opts.grantHome || opts.claudeHome,
    opts.now,
  );
  return lifted && lifted.hookSpecificOutput && lifted.hookSpecificOutput.permissionDecision === 'allow' ? 'allow' : null;
}

// A hold that only waits for the owner's yes names the way to record it here: a one-time grant for this exact call.
function grantWording(reason, n, opts = {}) {
  if (isAgentCaller(n) || !reason.startsWith(HOLD_PREFIX)) return reason;
  const popUp = reason.search(/AskUserQuestion|pop-up/);
  if (popUp < 0) return reason;
  const end = reason.lastIndexOf('. ', popUp);
  const head = end >= 0 ? reason.slice(0, end + 1) : `${HOLD_PREFIX}this act is held.`;
  const script = opts.claudeHome ? `"${posixOf(path.join(opts.claudeHome, 'kit-tools', 'grant.mjs'))}"` : '~/.claude/kit-tools/grant.mjs';
  const envNote = opts.claudeHome ? `KIT_CLAUDE_HOME="${posixOf(opts.claudeHome)}" ` : '';
  const run = `${envNote}node ${script} ${n.cid || '<conversationId>'}`;
  const act = owner().actText({ tool_name: n.tool_name, tool_input: n.tool_input });
  if (!act || act.includes('`')) return `${head} No grant can quote this call, so ${run} cannot cover it; the owner runs it themselves.`;
  const shellAct = !act.includes("'") ? `'${act}'` : JSON.stringify(act);
  return `${head} The owner's yes is a one-time grant: the owner runs ${run} ${n.tool_name} ${shellAct} <card id> ${LEAD_PROVIDER} (code span: \`${act}\`). Then run this exact call again, once.`;
}

function checkAgyPlatformControls(n) {
  const bareRaw = bareOf(n.rawName || '');
  const given = n.rawArgs || {};
  const isAgent = isAgentCaller(n);
  if (AGENT_CALLS.has(bareRaw)) {
    const promptText = String((n.tool_input && n.tool_input.prompt) || '');
    const rawLane = given.lane !== undefined ? Number(given.lane) : (() => {
      const m = /^[ \t]*Lane:[ \t]*(\d+)\b/im.exec(promptText);
      return m ? Number(m[1]) : NaN;
    })();
    if (Number.isFinite(rawLane) && rawLane > 4) {
      return { immediate: deny(`Held: warm-lane index ${rawLane} exceeds the 4-lane cap.`) };
    }
    const rawAhead = given.lookahead !== undefined ? Number(given.lookahead) : (() => {
      const m = /^[ \t]*Lookahead:[ \t]*(\d+)\b/im.exec(promptText);
      return m ? Number(m[1]) : NaN;
    })();
    if (Number.isFinite(rawAhead) && rawAhead > 1) {
      return { immediate: deny(`Held: warm-lane lookahead ${rawAhead} exceeds the 1-unit lookahead cap.`) };
    }
    const subRole = String(given.subagent_type || given.role || (n.tool_input && n.tool_input.subagent_type) || '').trim().toLowerCase();
    if (/^(?:checker|test-reviewer|verifier)$/i.test(subRole) && (given.warmLane === true || Boolean(given.rotateCapsule))) {
      return { immediate: deny('Held: checker and test-reviewer roles cannot run warm or roll over with a capsule.') };
    }
  }
  if (bareRaw === 'swarm') {
    const action = String(given.action || 'add').toLowerCase();
    if (action === 'status' || action === 'models') return { immediate: { decision: 'allow' } };
    if (isAgent) return { immediate: deny(`Held: a subagent cannot perform swarm action "${action || 'add'}" (Intake 7).`) };
    if (action === 'title' || action === 'kill') return { immediate: { decision: 'allow' } };
    if (action === 'fork') {
      const forkName = `${String(given.name || '')} ${String(given.fork || '')}`;
      if (/\b(verifier|reviewer|checker|tester|scanner|auditor)\b/i.test(forkName)) {
        return { immediate: deny(`Held: checker/reviewer/verifier roles (${given.name || given.fork}) cannot fork in a swarm (Intake 7).`) };
      }
      return { holdWhat: `forking swarm worker "${given.name || given.fork || 'worker'}"` };
    }
    if (action === 'add') {
      if (Object.prototype.hasOwnProperty.call(given, 'n')) {
        if (typeof given.n !== 'number' || !Number.isInteger(given.n) || given.n < 1) {
          return { immediate: deny('Held: swarm add parameter n must be a positive integer >= 1.') };
        }
      }
      const count = Math.max(typeof given.n === 'number' ? given.n : 0, Array.isArray(given.tasks) ? given.tasks.length : 0);
      if (count > 8) return { holdWhat: `spawning ${count} swarm workers (limit 8)` };
      if (Array.isArray(given.tasks) && given.tasks.length >= 2) {
        const writerHint = /\b(edit|write|modify|patch|create|update|implement|builder|author)\b/i;
        const topIsolated = given.workspace === 'share' || given.workspace === 'branch';
        const writers = given.tasks.filter((tk) => tk && typeof tk === 'object' && writerHint.test(`${tk.name || ''} ${tk.role || ''} ${tk.prompt || ''} ${tk.task || ''} ${tk.brief || ''}`));
        const allWriters = writers.length >= 2 ? writers : (writerHint.test(String(given.prompt || given.brief || '')) ? given.tasks : []);
        if (allWriters.length >= 2 && !topIsolated && !allWriters.every((tk) => tk && (tk.workspace === 'share' || tk.workspace === 'branch'))) {
          return { immediate: deny('Held: parallel writer swarm workers require workspace "share" or "branch" (Intake 7).') };
        }
      }
    }
  }
  if (bareRaw === 'create_threads' && Array.isArray(given.threads) && given.threads.length > 2) {
    return { holdWhat: `creating ${given.threads.length} top-level threads (limit 2)` };
  }
  if (bareRaw === 't3_thread_launch') {
    const count = nextLaunchCount(n.cwd, n.cid);
    if (count > 2) return { holdWhat: `launching thread #${count} in this session (limit 2)` };
  }
  if (n.tool_name === 'Workflow') return { holdWhat: 'running a multi-agent Workflow' };
  if (n.tool_name === 'Skill') {
    const sk = String((n.tool_input && n.tool_input.skill) || '').trim();
    const low = sk.toLowerCase();
    if (BLOCKED_SHIP_SKILLS.has(low)) return { immediate: deny(`Never by a tool: skill "${sk}" is disabled (Claude Ship / approvals policy).`) };
    if (HIGH_FANOUT_SKILLS.has(low)) return isAgent ? { immediate: deny(`Held: subagent cannot run high-fan-out skill "${sk}".`) } : { holdWhat: `running high-fan-out skill "${sk}"` };
    if (sk.includes(':') && !/^kit:/i.test(sk)) {
      return isAgent ? { immediate: deny(`Held: subagent cannot invoke MCP or external skill "${sk}".`) } : { holdWhat: `running external or MCP skill "${sk}"` };
    }
  }
  if (/^ReadMcpResource/i.test(n.tool_name)) {
    const t = n.tool_input || {};
    if (/^skill:\/\//i.test(String(t.uri || '')) || (t.server && t.server !== 't3-code')) {
      return isAgent ? { immediate: deny(`Held: subagent cannot read MCP resource ${t.uri || t.server}.`) } : { holdWhat: `reading MCP skill resource ${t.uri || t.server || ''}` };
    }
  }
  if (WRITES.has(n.tool_name)) {
    const file = String((n.tool_input && n.tool_input.file_path) || '').replace(/\\/g, '/');
    if (SHIP_PATH_RE.test(file)) return { immediate: deny(`Never by a tool: "${file}" is blocked (Claude Ship / approvals policy).`) };
    if (isAgent) {
      for (const [label, re] of SUBAGENT_LOCK_TARGETS) {
        if (re.test(file)) return { immediate: deny(`Held: a subagent cannot write, edit, or rename ${label}.`) };
      }
    }
  }
  if (SHELLS.has(n.tool_name)) {
    const cmd = String((n.tool_input && n.tool_input.command) || '');
    const normCmd = cmd.replace(/\\/g, '/');
    if (SHIP_PATH_RE.test(normCmd) && !isPlainShellRead(cmd)) {
      return { immediate: deny('Never by a tool: writing or modifying .claude approvals, hooks.json, or classifiers is blocked.') };
    }
    if (isAgent) {
      if (/\bunit-lock\.mjs\b/i.test(cmd)) return { immediate: deny('Held: a subagent cannot run unit-lock.mjs to modify its unit lock.') };
      for (const [label, re] of SUBAGENT_LOCK_TARGETS) {
        if (re.test(cmd) && !isPlainShellRead(cmd)) return { immediate: deny(`Held: a subagent cannot write, rename, or delete ${label}.`) };
      }
    }
  }
  return null;
}

// The PreToolUse answer: every check in order, then the merged decision and any owner's-yes lift.
function preToolUse(input, opts) {
  const fault = shaFault(input, opts);
  if (fault) return deny(fault);
  const n = normalizeInput(input, opts);
  if (n.denied) return deny(n.denied);
  const envFallback = fallbackEnvRead(n);
  if (envFallback) return envFallback;
  const ctrl = checkAgyPlatformControls(n);
  if (ctrl && ctrl.immediate) return ctrl.immediate;
  if (ctrl && ctrl.holdWhat) {
    if (isAgentCaller(n)) return deny(`Held: subagent cannot perform ${ctrl.holdWhat}.`);
    const call = { tool_name: n.tool_name, tool_input: n.tool_input };
    n.outwardHold = owner().askText(ctrl.holdWhat, call, owner().actText(call));
  }
  const shellText = SHELLS.has(n.tool_name) ? String(n.tool_input.command || '') : '';
  if (HOLDS_PATH.test(shellText) && HOLDS_WRITE.test(shellText)) return deny('Held: the holds record is the kit\'s own; no session writes it.');
  const MEMORY_TELEMETRY_FENCE_RE = /(?:^|[\\/\s'"<>;&|()`])(?:\.git[\\/])?(?:kit-events\.jsonl|kit-agent-model\.log|kit-memory(?=$|[\\/\s'"<>;&|()`]))(?:$|[\\/\s'"<>;&|()`])/i;
  if (WRITES.has(n.tool_name) && MEMORY_TELEMETRY_FENCE_RE.test(String(n.tool_input.file_path || n.tool_input.notebook_path || n.tool_input.path || ''))) {
    return deny('Held: kit telemetry and memory logs cannot be modified directly.');
  }
  if (SHELLS.has(n.tool_name) && MEMORY_TELEMETRY_FENCE_RE.test(shellText) && !isPlainShellRead(shellText)) {
    return deny('Held: kit telemetry and memory logs cannot be modified directly.');
  }
  if (n.tool_name === 'Read' && isSensitive(n.tool_input.file_path, n.cwd)) return deny('Held: sensitive credential read refused.');
  if (EDIT_FENCE_TOOLS.has(n.tool_name)) {
    let whyChanged;
    try { whyChanged = hookFault(opts.claudeHome, 'why-rule.cjs'); } catch { whyChanged = 'kit-install.json could not be read'; }
    if (whyChanged) return deny(`Held: ${whyChanged}. The owner reinstalls the kit.`);
    let changed;
    try { changed = hookFault(opts.claudeHome, 'edit-fence.cjs'); } catch { changed = 'kit-install.json could not be read'; }
    if (changed) return deny(`Held: ${changed}. The owner reinstalls the kit.`);
    const fencePath = opts.claudeHome && fs.existsSync(path.join(opts.claudeHome, 'kit-hooks', 'edit-fence.cjs'))
      ? path.join(opts.claudeHome, 'kit-hooks', 'edit-fence.cjs')
      : path.resolve(__dirname, '..', 'kit-hooks', 'edit-fence.cjs');
    const r = spawnSync(process.execPath, [fencePath], {
      cwd: path.dirname(process.execPath),
      input: JSON.stringify({
        hook_event_name: 'PreToolUse', tool_name: n.tool_name, tool_input: n.tool_input, cwd: n.cwd,
        agent_id: n.agentId || undefined, agentId: n.agentId || undefined, session_id: n.cid, conversation_id: n.cid,
        transcript_path: n.transcriptPath || undefined, agent_type: n.agentRole,
      }),
      encoding: 'utf8',
      windowsHide: true,
    });
    if (r.status !== 0) return deny(String(r.stderr || r.stdout || 'Blocked by edit-fence.').trim());
  }
  // The edit fence answers first (tests/agy-adapter.test.mjs holds the order); the contract comes next, before the
  // project guards, so its hold is never hidden behind a guard that could not load.
  if (!n.outwardHold) {
    let held;
    try {
      held = agyContractCheck(n, opts);
    } catch (e) {
      return deny(`Held: the test contract could not run (${String((e && e.message) || e).slice(0, 120)}). The owner reinstalls the kit.`);
    }
    if (held) return held;
  }
  // The guards run under an outward hold too, so a guard's own deny counts beside it and the owner's yes for the
  // outward act never lifts a call another check also holds.
  let list;
  try {
    list = runGuards(n, opts);
  } catch (e) {
    return deny(`Held: the kit guard could not run (${String((e && e.message) || e).slice(0, 120)}). The owner reinstalls the kit.`);
  }
  if (n.outwardHold) list = [...list, { permissionDecision: 'deny', permissionDecisionReason: n.outwardHold }];
  const merged = mergeAnswers(list);
  if (merged.decision === 'deny' || merged.decision === 'ask') {
    const lifted = liftOwnerHold(n, merged, opts);
    if (lifted === 'allow') return { decision: 'allow', reason: "Kit: the owner's yes from a card was used for this act, once." };
    const why = [...merged.reasons.map((r) => grantWording(r, n, opts)), ...merged.notes].join(' | ');
    return deny(why || 'Held: refused.');
  }
  if (merged.decision === 'allow') return merged.notes.length ? { decision: 'allow', reason: merged.notes.join(' | ') } : { decision: 'allow' };
  const baseDecision = CLEAN_ALLOW.has(n.tool_name) ? 'allow' : 'ask';
  return merged.notes.length ? { decision: baseDecision, reason: merged.notes.join(' | ') } : { decision: baseDecision };
}

function hasReadableCuesDir(dir) {
  if (!dir || typeof dir !== 'string') return false;
  const cuesFile = path.join(dir, 'rules', 'cues.json');
  return fs.existsSync(cuesFile);
}

function resolveKitDirForCue(opts) {
  if (opts && (opts.kitDir || opts.kit)) {
    const explicit = String(opts.kitDir || opts.kit);
    return hasReadableCuesDir(explicit) ? explicit : '';
  }
  if (opts && opts.claudeHome) {
    try {
      const stamp = path.join(opts.claudeHome, 'kit-install.json');
      if (!hasLink(stamp) && fs.existsSync(stamp)) {
        const parsed = JSON.parse(fs.readFileSync(stamp, 'utf8'));
        if (parsed && typeof parsed.kitDir === 'string' && hasReadableCuesDir(parsed.kitDir)) return parsed.kitDir;
      }
    } catch { /* ignore */ }
  }
  const runtimeDir = path.join(__dirname, 'runtime');
  if (hasReadableCuesDir(runtimeDir)) return runtimeDir;
  return '';
}

// The cue: injected once per conversation and input (a repeat is not new), and never deduped without a valid id.
function preInvocation(input, opts) {
  const env = (opts && opts.env) || process.env;
  if (env && env.KIT_RULE_CUES === 'off') return {};
  let msg = CUE_TEXT;
  const kitDir = resolveKitDirForCue(opts);
  if (kitDir) {
    try {
      const router = require('./rule-router-core.mjs');
      if (!router || typeof router.routeRules !== 'function') {
        process.stderr.write('[kit-rule-router] warning: agy-adapter missing routeRules export\n');
      } else {
        const routed = router.routeRules({ kit: kitDir, prompt: String(input.lastUserInput ?? ''), env, host: 'agy' });
        // P2-b: Preserve base AGY generic CUE_TEXT fallback when no rule matches (zero-regression parity).
        if (routed) msg = routed;
      }
    } catch (e) {
      try {
        const router = require('./rule-router-core.mjs');
        if (router && typeof router.logShadowCrash === 'function') {
          router.logShadowCrash({ env, host: 'agy', promptBytes: 0, elapsedMs: 0 });
        }
      } catch { /* ignore */ }
      process.stderr.write(`[kit-rule-router] warning: agy-adapter router load failed (${e && e.message ? e.message : e})\n`);
    }
  }
  const inject = { injectSteps: [{ systemMessage: { systemMessage: msg } }] };
  const cid = String(input.conversationId || input.session_id || '');
  if (!CONVERSATION_ID.test(cid)) return inject;
  const stateDir = opts.stateDir || (opts.claudeHome ? path.join(opts.claudeHome, 'kit-agy', 'cues') : '');
  if (!stateDir) return inject;
  // The state folder is checked before it is made and again before its mode is set, so neither goes through a link.
  if (hasLink(stateDir)) return inject;
  fs.mkdirSync(stateDir, { recursive: true, mode: 0o700 });
  if (hasLink(stateDir)) return inject;
  if (process.platform !== 'win32') fs.chmodSync(stateDir, 0o700);
  const key = sha256(`${cid}\0${String(input.lastUserInput ?? '')}`);
  const cue = path.join(stateDir, `${key}.cue`);
  if (hasLink(cue)) return inject;
  try {
    fs.writeFileSync(cue, '', { flag: 'wx' });
  } catch (e) {
    if (e && e.code === 'EEXIST') return {};
    throw e;
  }
  return inject;
}

// A lead's marker: one file per registered conversation, never written through a link.
function writeLeadMarker(cid, opts) {
  if (!opts.claudeHome) return;
  const dir = path.join(opts.claudeHome, 'kit-agy', 'leads');
  const marker = path.join(dir, cid);
  if (hasLink(dir)) throw new Error('Refused: lead folder is reached through a link');
  fs.mkdirSync(dir, { recursive: true });
  if (hasLink(marker)) throw new Error('Refused: lead marker is reached through a link');
  fs.writeFileSync(marker, '', { flag: 'w' });
}

/**
 * Pure SessionStart tool-path line builder (Intake #185 prod parity + #189 provider-socket prep).
 * Returns '' (0 B) when opts.noKit is truthy or provider is empty. Never emits a '~' shorthand path.
 *
 * Args:
 *     provider: non-empty provider identifier (no hardcoded provider literal branching)
 *     opts: { claudeHome, toolsDir, homeDir, noKit }
 *
 * Returns:
 *     pure ASCII SessionStart tools line, or ''
 */
function buildSessionStartLine(provider, opts = {}) {
  if (opts && opts.noKit) return '';
  const prov = typeof provider === 'string' ? provider.trim() : '';
  if (!prov) return '';
  const rawDir = (opts && (opts.toolsDir || opts.claudeHome)) || path.resolve(__dirname, '..');
  const expanded = /^~(?:[\\/]|$)/.test(String(rawDir))
    ? path.join((opts && opts.homeDir) || os.homedir(), String(rawDir).slice(1))
    : String(rawDir);
  const base = posixOf(path.resolve(expanded)).replace(/\/+$/, '');
  return `Kit tools this session: sweep approval node ${base}/skills/pre-pr-sweep/approve.mjs; merge gate node ${base}/kit-tools/merge-gate.mjs. Run these copies, not another Claude folder's.`;
}

function sessionStart(input, opts = {}) {
  const cid = String(input.conversationId || input.session_id || '');
  if (CONVERSATION_ID.test(cid)) {
    writeLeadMarker(cid, opts);
    leads.add(cid);
  }
  if (opts && opts.noKit) return {};
  const provider = (opts && opts.provider) || LEAD_PROVIDER;
  const toolsLine = buildSessionStartLine(provider, opts);
  const msg = toolsLine ? `${ORIENT_TEXT}\n${toolsLine}` : ORIENT_TEXT;
  return { injectSteps: [{ systemMessage: { systemMessage: msg } }] };
}

/**
 * The hook entry point: one Antigravity hook input in, one answer out.
 *
 * Args:
 *     input: the hook input (hookEventName and the fields above)
 *     opts: { projectDir, claudeHome, grantHome, stateDir, platform, now }
 *
 * Returns:
 *     the hook answer for that event
 */
function translateHookOutput(event, out) {
  if (!out || typeof out !== 'object') return {};
  if (event === 'PostToolUse') {
    if (out.decision === 'block') return deny(String(out.reason || 'Blocked by PostToolUse hook.'));
    const addCtx = out.hookSpecificOutput && out.hookSpecificOutput.additionalContext;
    return addCtx ? { injectSteps: [{ systemMessage: { systemMessage: addCtx } }] } : {};
  }
  if (event === 'Stop') {
    if (out.decision === 'block') return deny(String(out.reason || 'Blocked by Stop hook.'));
    return {};
  }
  return out;
}

// The Stop of an agent: its spend tail is booked once, through the call-cap.cjs the install record vouches for (checked before it
// is loaded). A lead's Stop books nothing, and a flush that fails never holds the stop.
function stopEvent(input, opts) {
  try {
    const hasAgentField = Object.hasOwn(input, 'agentId') || Object.hasOwn(input, 'agent_id');
    const agentId = String(input.agentId || input.agent_id || '');
    const agentRole = String(process.env.KIT_AGENT_ROLE || input.agentRole || input.agent_type || '');
    const cid = String(input.conversationId || input.session_id || '').trim();
    if (cid !== '' && !CONVERSATION_ID.test(cid)) return {};
    if (!isAgentCaller({ hasAgentField, agentId, agentRole })) return {};
    if (hookFault(opts.claudeHome, 'call-cap.cjs')) return {};
    const hooksDir = opts.claudeHome ? path.join(opts.claudeHome, 'kit-hooks') : path.resolve(__dirname, '..', 'kit-hooks');
    const file = path.join(hooksDir, 'call-cap.cjs');
    if (!fs.existsSync(file)) return {};
    const cap = require(file);
    if (typeof cap.flushSpend !== 'function') return {};
    const cwd = String(input.cwd || opts.projectDir || '');
    const fallbackEventLog = path.resolve(__dirname, 'event-log.mjs');
    cap.flushSpend({ cwd, session_id: cid, agent_id: capId({ agentId, cid }), agent_type: agentRole, transcript_path: String(input.transcript_path || input.transcriptPath || '') || undefined }, { flush: true, fallbackEventLog });
  } catch { /* a stop is never held by its spend flush */ }
  return {};
}

function handle(input, opts = {}) {
  const event = String(input.hookEventName || '');
  if (event === 'Stop') return stopEvent(input, opts);
  if (event === 'SessionStart') return sessionStart(input, opts);
  if (event === 'PreInvocation') return preInvocation(input, opts);
  if (event === 'PreToolUse') return preToolUse(input, opts);
  return {};
}

function buildLauncherSeatTuple({ provider = '', model = '', reasoningOption = '', commitSha = '', timestamp } = {}) {
  const contracts = require('./contracts.mjs');
  return contracts.buildSeatTuple({ provider, model, reasoningOption, commitSha, timestamp, from: 'launcher' });
}

module.exports = { handle, preToolUse, normalizeInput, translateHookOutput, resolveBrainTranscript, buildLauncherSeatTuple, buildSessionStartLine, validateInstallPath, AGY_KNOWN_EVENTS, validateAgyHooksDoc, validateAgyHooksFile, shaFault };

if (require.main === module) {
  let out;
  try {
    const raw = fs.readFileSync(0, 'utf8');
    const input = JSON.parse(raw || '{}');
    // An installed copy reads only the folder it sits in, so no environment value points it at another record. The
    // environment is read when the kit's own source copy is run.
    const installed = path.basename(__dirname) === 'kit-tools' && path.basename(path.dirname(__dirname)) !== 'user';
    const claudeHome = installed
      ? path.dirname(__dirname)
      : process.env.KIT_CLAUDE_HOME || process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), '.claude');
    const projectDir = input.cwd || (Array.isArray(input.workspacePaths) && input.workspacePaths[0]) || process.cwd();
    out = handle(input, { claudeHome, projectDir });
  } catch (e) {
    out = inputFault(e);
  }
  process.stdout.write(JSON.stringify(out));
}

function inputFault(e) {
  return { decision: 'deny', reason: `Held: adapter could not read this call (${String((e && e.message) || e).slice(0, 120)}).` };
}
