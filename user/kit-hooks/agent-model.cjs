'use strict';
// E36 (build 24): the agent model hook. An Agent or Task call names a subagent_type, and that role's file in the Claude
// config folder names the model the role runs on. This logs a line to kit-agent-model.log in the repo's git common folder
// when the role has no file, or when the call names a model of another family than the role file. A checker call also
// logs "checker on a non-risky unit" (its plan row's Files hit no guard path) or "checker with no plan named" (U15, build
// 24). Its hold (in holds.json, read through hold-mode.cjs) decides the mismatch: under enforce a call that names another
// family than its role file is refused; under log it runs as it would. Each logged row records the mode it read. The git
// launch stays inline: the guard loads this file from the Claude folder, beside hold-mode.cjs.
// Four more gates read the call, each with its own hold in holds.json, and each fails on its own terms:
//  - the list gate (spawn-list, high tier): a tester or writer spawn waits for kit-unit-files.txt in its worktree. Any error,
//    an unreadable worktree or a share path lets the call through and logs it (fail-open).
//  - the round cap (round-cap, high tier): a third check round on a unit under one plan is refused. Any error on a checker
//    spawn refuses with "hook error: lead review" and logs one row to kit-guard-open.log (fail-closed).
//  - the warm hold (warm-agents, process tier): a fresh tester or builder spawn, or a SendMessage to an agent over the limit, is
//    held. Under log mode the would-be hold passes and is logged. Any error lets the call through and logs it (fail-open).
//  - the closeout gate (closeout-spawn, high tier): in closeout a checker spawn, or a tester or writer spawn with no ticket, is
//    refused. Any error inside it refuses with "hook error: lead review" and logs it (fail-closed).
// Labelled brief lines (Plan:, Unit:, Role:, Worktree:, Lane:, Ticket:) are read by one rule, see lineValues.
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const LOG = 'kit-agent-model.log';
const ROUNDS = 'kit-check-rounds.log';
const LIST = 'kit-unit-files.txt';
// Built from this file's own folder, so the command runs outside the kit repo; quoted with forward slashes, so it runs in
// bash as well as PowerShell, and a folder with a space stays one argument.
const LOCK_TOOL = `node "${path.join(__dirname, '..', 'kit-tools', 'unit-lock.mjs').replace(/\\/g, '/')}"`;
// The list command a refused spawn is told: a writer's list has its own flag; a tester or builder keeps the tester one.
const listCommand = (role) => `${LOCK_TOOL} ${role === 'writer' ? '--writer' : '--tester'} --files`;
const OPEN = 'kit-guard-open.log';
// Every spelling of the spawn tool: a spawn made through any of them is read as an Agent call is.
const AGENT_TOOL_NAMES = new Set(['Agent', 'Task', 'invoke_subagent', 'delegate_task', 'mcp_t3-code_delegate_task', 'mcp__t3-code__delegate_task']);
const CROSS_SESSION_TOOLS = new Set();
for (const n of ['create_threads', 't3_thread_launch', 't3_thread_send', 't3_thread_transfer', 'schedule_task', 'run_scheduled_task_now']) {
	AGENT_TOOL_NAMES.add(n);
	AGENT_TOOL_NAMES.add(`mcp_t3-code_${n}`);
	AGENT_TOOL_NAMES.add(`mcp__t3-code__${n}`);
	CROSS_SESSION_TOOLS.add(n);
	CROSS_SESSION_TOOLS.add(`mcp_t3-code_${n}`);
	CROSS_SESSION_TOOLS.add(`mcp__t3-code__${n}`);
}
const isSpawnTool = (name) => AGENT_TOOL_NAMES.has(name);
// A general agent takes its role from its brief's Role: line; a typed one keeps its type, whatever the brief says.
const GENERAL_TYPES = new Set(['general-purpose', 'general', 'self', '']);
const ROUND_LIMIT = 2;
const FAMILIES = ['opus', 'sonnet', 'haiku'];
const family = (m) => {
	const s = String(m).toLowerCase();
	return FAMILIES.find((f) => s.includes(f)) || s;
};

// The model line in a role file's frontmatter: null when the file has none, undefined when there is no role file.
function roleModel(type) {
	// A plugin role (kit:checker) reads as its bare name, as edit-fence reads it.
	const name = String(type).split(':').pop();
	if (!/^[\w.-]+$/.test(name)) return undefined;
	const home = process.env.KIT_CLAUDE_HOME || process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), '.claude');
	let text;
	try {
		text = fs.readFileSync(path.join(home, 'agents', `${name}.md`), 'utf8');
	} catch {
		return undefined;
	}
	const front = /^---\r?\n([\s\S]*?)\r?\n---/.exec(text);
	const m = front && /^model:\s*['"]?([^'"\s]+)['"]?\s*$/m.exec(front[1]);
	return m ? m[1] : null;
}

// One git rev-parse line run in a folder, or null when git fails (a folder git cannot read, or one that is not there).
function gitLine(cwd, args) {
	const r = spawnSync('git', ['-C', cwd, '-c', 'core.fsmonitor=false', 'rev-parse', ...args], {
		encoding: 'utf8',
		timeout: 3000,
		windowsHide: true,
		cwd: path.dirname(process.execPath),
		env: { ...process.env, NoDefaultCurrentDirectoryInExePath: '1' },
	});
	return r.status === 0 ? r.stdout.trim() : null;
}

// The git common folder of a repo folder (the main repo's .git, also from a linked worktree), or null outside one.
function commonDir(cwd) {
	return gitLine(cwd, ['--path-format=absolute', '--git-common-dir']);
}

// Trusted base-branch commit for L2 memory shelf (F2 trust boundary: never read unmerged PR/builder branch HEAD).
function trustedBaseSha(cwd) {
	for (const ref of ['origin/main', 'origin/master', 'main', 'master']) {
		const r = spawnSync('git', ['-C', cwd, '-c', 'core.fsmonitor=false', 'merge-base', 'HEAD', ref], {
			encoding: 'utf8',
			timeout: 3000,
			windowsHide: true,
			cwd: path.dirname(process.execPath),
			env: { ...process.env, NoDefaultCurrentDirectoryInExePath: '1' },
		});
		const sha = r.status === 0 ? r.stdout.trim() : '';
		if (/^[0-9a-f]{40}$/i.test(sha)) return sha;
	}
	return null;
}

// #181 Memory Canary + #176 C2 Owner Intent fail-closed verifier for agent-model spawns (U8 carry-over).
// Always derives repoRoot+commonDir+HEAD from git, binds explicit non-wildcard requiredScope, passes killOpts,
// and refuses caller-supplied keyPath or now overrides.
function readOwnerMemoryGuardsConfig(repoRoot) {
	const gitOpts = {
		encoding: 'utf8',
		timeout: 3000,
		windowsHide: true,
		cwd: path.dirname(process.execPath),
		env: { ...process.env, NoDefaultCurrentDirectoryInExePath: '1' },
	};
	for (const ref of ['origin/main', 'main', 'HEAD']) {
		const rev = spawnSync('git', ['-C', repoRoot, 'rev-parse', '--verify', '--quiet', `${ref}^{commit}`], { ...gitOpts, cwd: path.dirname(process.execPath) });
		if (rev.status !== 0 || !String(rev.stdout || '').trim()) continue;
		const shown = spawnSync('git', ['-C', repoRoot, 'show', `${String(rev.stdout).trim()}:kit.config.json`], { ...gitOpts, cwd: path.dirname(process.execPath) });
		if (shown.status !== 0 || !shown.stdout) return { ok: true, requireCanary: false, requireIntent: false };
		try {
			const cfg = JSON.parse(shown.stdout);
			const mg = cfg && typeof cfg === 'object' && cfg.memoryGuards && typeof cfg.memoryGuards === 'object' ? cfg.memoryGuards : null;
			return {
				ok: true,
				requireCanary: Boolean(mg && mg.requireCanary === true),
				requireIntent: Boolean(mg && mg.requireIntent === true),
			};
		} catch {
			return { ok: false, code: 'CONFIG_FAULT', reason: `corrupt kit.config.json at ${ref}` };
		}
	}
	return { ok: true, requireCanary: false, requireIntent: false };
}

function verifySpawnMemoryGuards(cwd, opts = {}) {
	if (!opts || typeof opts !== 'object') {
		return { ok: false, allowed: false, hookFault: true, code: 'INVALID_OPTIONS', reason: 'invalid memory guard options' };
	}
	if ((Object.prototype.hasOwnProperty.call(opts, 'keyPath') && opts.keyPath !== undefined)
		|| (Object.prototype.hasOwnProperty.call(opts, 'now') && opts.now !== undefined)) {
		return { ok: false, allowed: false, hookFault: true, code: 'FORBIDDEN_CALLER_OVERRIDE', reason: 'caller-supplied keyPath or now is forbidden' };
	}
	const canonRole = String(opts.role || '').split(':').pop().trim().toLowerCase().replace(/[^a-z0-9._-]/g, '') || 'general';
	const boundScope = opts.requiredScope !== undefined && opts.requiredScope !== null
		? String(opts.requiredScope)
		: `agent-model:spawn:${canonRole}`;
	if (!boundScope.trim() || boundScope !== boundScope.trim() || boundScope.includes('*')) {
		return { ok: false, allowed: false, hookFault: false, code: 'WILDCARD_SCOPE_REJECTED', reason: 'explicit non-wildcard requiredScope is required' };
	}
	const repoRoot = gitLine(cwd, ['--show-toplevel']);
	const common = commonDir(cwd);
	if (!repoRoot || !common) {
		if (opts.requireCanary || opts.requireIntent) {
			return { ok: false, allowed: false, hookFault: true, code: 'MISSING_GIT_CONTEXT', reason: 'cannot derive repoRoot and commonDir from git' };
		}
		return { ok: true, allowed: true, skipped: true, hookFault: false, code: null, reason: null };
	}
	const ownerCfg = readOwnerMemoryGuardsConfig(repoRoot);
	if (!ownerCfg.ok) {
		return { ok: false, allowed: false, hookFault: true, code: ownerCfg.code, reason: ownerCfg.reason };
	}
	const scopeSlug = boundScope.replace(/[^a-zA-Z0-9._-]+/g, '_');
	const canaryPath = opts.canaryReceiptPath ? path.resolve(opts.canaryReceiptPath) : path.join(common, 'kit-memory', 'canary-receipt.json');
	const intentPath = opts.intentPath ? path.resolve(opts.intentPath) : path.join(common, 'kit-memory', `owner-intent-${scopeSlug}.json`);
	const hasCanary = Boolean(fs.lstatSync(canaryPath, { throwIfNoEntry: false }));
	const hasIntent = Boolean(fs.lstatSync(intentPath, { throwIfNoEntry: false }));
	const needCanary = Boolean(hasCanary || opts.requireCanary === true || ownerCfg.requireCanary);
	const needIntent = Boolean(hasIntent || opts.requireIntent === true || ownerCfg.requireIntent);
	if (!needCanary && !needIntent) {
		return { ok: true, allowed: true, skipped: true, hookFault: false, code: null, reason: null };
	}
	const claudeHome = opts.claudeHome || process.env.KIT_CLAUDE_HOME || process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), '.claude');
	const expectedHeadSha = gitLine(repoRoot, ['--verify', 'HEAD']) || '';
	let memoryLifecycle;
	let memoryKill;
	try {
		memoryLifecycle = require('../kit-tools/memory-lifecycle.mjs');
		memoryKill = require('../kit-tools/memory-kill.mjs');
	} catch (err) {
		return { ok: false, allowed: false, hookFault: true, code: 'MEMORY_GUARD_UNAVAILABLE', reason: String((err && err.message) || err) };
	}
	try {
		memoryKill.isMemoryKilled({ repoRoot, claudeHome });
	} catch (err) {
		return { ok: false, allowed: false, hookFault: true, code: (err && err.code) || 'KILL_STATE_FAULT', reason: String((err && err.message) || err) };
	}
	const killOpts = { repoRoot, claudeHome };
	const res = memoryLifecycle.verifyLifecycleGuards({
		repoRoot,
		commonDir: common,
		claudeHome,
		expectedHeadSha,
		requiredScope: boundScope,
		requireCanary: needCanary,
		requireIntent: needIntent,
		canaryReceiptPath: needCanary ? canaryPath : undefined,
		intentPath: needIntent ? intentPath : undefined,
		killOpts,
	});
	const faultCodes = new Set(['MISSING_KEY', 'MISSING_KEY_PATH', 'INVALID_KEY_PATH', 'WORKING_TREE_KEY_REJECTED', 'SYMLINK_REJECTED', 'HARDLINK_REJECTED', 'KEY_READ_FAULT']);
	return { ...res, hookFault: Boolean(!res.ok && faultCodes.has(res.code)) };
}

// Ring 2 PreToolUse memory delivery (stage=preTool, <=600B, +0B cold / 0B miss, kill-switch respected).
function deliverPreToolMemory({ cwd, baseSha = null, files = [], stage = 'preTool', claudeHome = null, seenIds = null, sessionBytesUsed = 0, role = 'general' } = {}) {
	if (!cwd || !Array.isArray(files) || files.length === 0) return { text: '', bytes: 0, delivered: [] };
	let memoryCore = null;
	let memoryKill = null;
	try {
		memoryCore = require('../kit-tools/memory-core.mjs');
		memoryKill = require('../kit-tools/memory-kill.mjs');
	} catch {
		return { text: '', bytes: 0, delivered: [] };
	}
	const root = gitLine(cwd, ['--show-toplevel']) || cwd;
	const common = commonDir(cwd);
	const resolvedBase = /^[0-9a-f]{40}$/i.test(String(baseSha || '')) ? String(baseSha) : trustedBaseSha(cwd);
	if (!resolvedBase || !/^[0-9a-f]{40}$/i.test(resolvedBase)) return { text: '', bytes: 0, delivered: [] };
	const memGuard = verifySpawnMemoryGuards(cwd, { role, claudeHome });
	if (!memGuard.ok) {
		const err = new Error(`memory guard refused: ${memGuard.code || memGuard.reason}`);
		err.exitCode = 2;
		err.hookFault = true;
		throw err;
	}
	if (memoryKill.isMemoryKilled({ repoRoot: root, claudeHome })) return { text: '', bytes: 0, delivered: [] };
	const shelf = memoryCore.loadShelf({ repoRoot: root, commonDir: common, baseSha: resolvedBase });
	const ranked = memoryCore.rankCards(shelf.cards, { files });
	return memoryCore.formatDelivery(ranked, { stage, seenIds, sessionBytesUsed });
}

// S1 seat tuple helper for hook-originated records (from:'hook', never from:'self').
function buildHookSeatTuple({ provider = '', model = '', reasoningOption = '', commitSha = '', timestamp } = {}) {
	const contracts = require('../kit-tools/contracts.mjs');
	return contracts.buildSeatTuple({ provider, model, reasoningOption, commitSha, timestamp, from: 'hook' });
}

// The hold's mode from hold-mode.cjs beside this file. A copy with no hold-mode.cjs beside it (the kit's tests copy this
// file alone) falls back to log, and the row says so with holdModeMissing. A hold-mode.cjs that is there but throws, at load
// or in mode(), falls back the same way for a small-tier hold; for a high-tier one (strict: round-cap, closeout-spawn) the
// error is thrown, so the gate refuses with its hook error.
function holdMode(id, strict) {
	try {
		return { mode: require('./hold-mode.cjs').mode(id) };
	} catch (err) {
		const absent = err && err.code === 'MODULE_NOT_FOUND' && /hold-mode\.cjs/.test(String(err.message).split('\n')[0]);
		if (strict && !absent) throw err;
		return { mode: 'log', missing: true };
	}
}

// The refusal for a model of another family than the role file's: the PreToolUse deny shape canary.cjs and call-cap.cjs use.
const deny = (reason) => ({ hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: reason } });

// One label rule for the brief's labelled lines: case-insensitive, leading space, a list marker (- * +) and emphasis (* _ `)
// around the label allowed. Every matching line's value, trimmed and with edge emphasis dropped; [] when there is none.
function lineValues(prompt, label) {
	const re = new RegExp(`^[ \\t]*(?:[-*+][ \\t]+)?[*_\`]*(?:${label})[*_\`]*[ \\t]*:[*_\`]*[ \\t]*(.*)$`, 'gim');
	return [...String(prompt).matchAll(re)].map((m) => m[1].trim().replace(/^[*`]+|[*`]+$/g, '').trim());
}
const lineValue = (prompt, label) => { const v = lineValues(prompt, label); return v.length ? v[0] : null; };
const hasLine = (prompt, label) => lineValues(prompt, label).length > 0;
// The role words a Role: value is scanned for.
// The scanner, researcher, drafter and orchestrator words keep "Role: scanner for the checker claims" from reading as a checker (K399 F4).
const ROLE_WORDS = ['builder', 'implementer', 'reviewer', 'lead', 'checker', 'tester', 'writer', 'test-writer', 'test-reviewer', 'scanner', 'researcher', 'drafter', 'orchestrator'];
// The role the brief's Role: value names: the earliest ROLE_WORDS word in it, as a whole word (not inside a longer or
// hyphenated word), decides. "the checker for U17" names checker; "builder for the checker's findings" names builder;
// "rechecker" and "checkers-list" name none. Returns it when it is one of names, else null.
function roleNamed(prompt, names) {
	const v = lineValue(prompt, 'role');
	if (v === null) return null;
	let best = null;
	for (const n of ROLE_WORDS) {
		const m = new RegExp(`(?<![\\w-])${n}(?![\\w-])`, 'i').exec(v);
		if (m && (best === null || m.index < best.at)) best = { n, at: m.index };
	}
	return best && names.includes(best.n) ? best.n : null;
}
// The first word of a Role: line after markup, lower-cased; '' when there is none.
const roleOf = (prompt) => { const v = lineValue(prompt, 'role'); const m = v === null ? null : /^[*_`\s]*([a-z][\w-]*)/i.exec(v); return m ? m[1].toLowerCase() : ''; };

// The guard paths (R2): the same list as GUARD_PATHS in user/kit-tools/tester-model.mjs. This file loads alone from the
// Claude folder, so it cannot import that module; the flow-lock test holds this export equal to tester-model.mjs's.
const GUARD_PATHS = ['kit-hooks/', '.githooks/', 'guard*.cjs', 'settings.json', 'approve.mjs', 'merge-gate.mjs', 'memory-base.jsonl'];
const globRe = (glob) => new RegExp(`^${glob.split('*').map((s) => s.replace(/[.+?^${}()|[\]\\]/g, '\\$&')).join('[^/]*')}$`);
// The first guard path a file matches (a folder anywhere in the path, a glob on the file name, or an exact name), or undefined.
function guardOf(file) {
	const base = file.split('/').pop();
	return GUARD_PATHS.find((g) => (g.endsWith('/') ? `/${file}`.includes(`/${g}`) : g.includes('*') ? globRe(g).test(base) : base === g));
}

// The Files cell of a unit's row in a plan's "## Units" table, or null when the plan or the row is not there.
function filesCell(text, unit) {
	const lines = String(text).replace(/\r\n/g, '\n').split('\n');
	const at = lines.findIndex((l) => /^## Units\b/.test(l));
	let head = null;
	for (const l of at < 0 ? [] : lines.slice(at + 1)) {
		if (/^#{1,6} /.test(l)) break;
		if (!/^\s*\|/.test(l)) { if (head) break; continue; }
		const cells = l.trim().split(/(?<!\\)\|/).slice(1, -1).map((c) => c.trim());
		if (!head) { head = cells.map((c) => c.toLowerCase()); continue; }
		if (cells.every((c) => /^:?-+:?$/.test(c))) continue;
		const id = (cells[head.findIndex((h) => h.startsWith('id'))] || '').replace(/[*_`]/g, '').trim();
		if (id.toUpperCase() === unit.toUpperCase()) return cells[head.findIndex((h) => h.startsWith('files'))] || '';
	}
	return null;
}

// A cell's paths: each comma-separated part's backticked names, or else the part itself; one spelling per path, as
// tester-model.mjs. The twin of filesOf in user/kit-tools/test-budget.mjs (this file loads alone, so it copies the rule).
function filesOf(cell) {
	return (String(cell).match(/(?:`[^`]*`|[^,`])+/g) || []).flatMap((seg) => {
		const ticked = [...seg.matchAll(/`([^`]+)`/g)].map((m) => m[1]);
		return ticked.length ? ticked : [seg];
	}).map((p) => p.trim().replace(/\\/g, '/').replace(/^(\.\/)+/, '').toLowerCase()).filter(Boolean);
}

// The why for a checker call: no Plan line, a unit row whose Files hit no guard path, or null (risky, or nothing to say).
function checkerWhy(prompt, cwd) {
	const plan = lineValue(prompt, 'plan');
	if (!plan) return 'checker with no plan named';
	const unit = unitsOf(prompt)[0];
	if (!unit) return null;
	let text;
	try {
		text = fs.readFileSync(path.resolve(cwd, plan), 'utf8');
	} catch {
		return null;
	}
	const cell = filesCell(text, unit);
	return cell !== null && !filesOf(cell).some((f) => guardOf(f)) ? 'checker on a non-risky unit' : null;
}

// The role a spawn runs as for the list gate: tester or writer, by its subagent_type (a plugin prefix dropped, any case) or,
// for a general agent, by its brief's Role: line. Null for every other spawn.
function listRole(type, prompt, roles = ['tester', 'writer']) {
	const bare = String(type).split(':').pop().toLowerCase();
	if (roles.includes(bare)) return bare;
	if (!GENERAL_TYPES.has(bare)) return null;
	return roleNamed(prompt, roles);
}

// The folder a spawn's brief names with its Worktree: line (resolved from the hook's cwd), else the hook's cwd.
function worktreeOf(prompt, cwd) {
	const named = lineValue(prompt, 'worktree');
	return named ? path.resolve(cwd, named) : cwd;
}
// True when the brief's Worktree: path is a network share (starts with \\ or //): git is never run on it.
const isShare = (prompt) => /^(\\\\|\/\/)/.test(lineValue(prompt, 'worktree') || '');

// A checker spawn: subagent_type checker (a plugin prefix dropped, any case), or a general agent (general-purpose or no type)
// whose Role: line says checker, or that has no Role: line and has a Plan: and a Unit: line (Units: reads as Unit:). Every
// brief carries Plan: and Unit: lines, so a tester, builder or other typed agent, or a general agent with another role, is
// never a checker and never spends a check round.
function isChecker(type, prompt) {
	const bare = String(type).split(':').pop().toLowerCase();
	if (bare === 'checker') return true;
	if (!GENERAL_TYPES.has(bare)) return false;
	const role = roleOf(prompt);
	if (roleNamed(prompt, ['checker'])) return true;
	return !role && hasLine(prompt, 'plan') && hasLine(prompt, 'units?');
}

// One key per plan file: the first path token (cut at whitespace, a comma or #; edge markup and trailing punctuation dropped), resolved from the hook's cwd, forward
// slashes, lower case on Windows; so ./PLAN.md, PLAN.md (round 3) and _PLAN.md_ are the plan PLAN.md is. Null with no Plan: line.
function planKey(raw, cwd) {
	if (raw === null || raw === undefined) return null;
	const token = String(raw).trim().replace(/^[*_`]+/, '').split(/[\s,#]/)[0].replace(/[.;:!?*_`'")\]]+$/, '');
	if (!token) return null;
	const key = path.resolve(cwd, token).replace(/\\/g, '/');
	return process.platform === 'win32' ? key.toLowerCase() : key;
}

// The canonical unit ids in a text: each finding id (S1F10) or unit id (K431a), whole and upper-cased, so case, markup and trailing text cannot change an id.
// A range of one prefix (U17-U19) names every id in it, so a range counts each unit it holds (K399 F1).
const idsOf = (text) => (String(text).replace(/\b([A-Z]+)(\d+)-(?:\1)?(\d+)\b/gi, (m, p, a, b) => {
  const lo = Number(a);
  const hi = Number(b);
  return hi >= lo && hi - lo <= 100 ? Array.from({ length: hi - lo + 1 }, (_, i) => `${p}${lo + i}`).join(' ') : m;
}).match(/\b(?:S\d+F\d+|[A-Z]+\d+[a-z]?)\b/gi) || []).map((s) => s.toUpperCase().replace(/^([A-Z]+)0+(?=\d)/, '$1'));

// The unit ids on every Unit: (or Units:) line of a spawn; [] when there is no such line or it names no id.
function unitsOf(prompt) {
	return [...new Set(lineValues(prompt, 'units?').flatMap(idsOf))];
}

// The counted check rounds per unit id in the repo's kit-check-rounds.log: rows with round "check" that are not denied and
// carry the same plan key. A spawn with no plan counts only rows with no plan; a row with no plan (written before rows carried
// one) counts for every plan. A missing log is zero rounds. A log that cannot be read, or a line that is not a check record, throws.
function roundCounts(common, plan, cwd) {
	const counts = new Map();
	const file = path.join(common, ROUNDS);
	if (!fs.existsSync(file)) return counts;
	for (const line of fs.readFileSync(file, 'utf8').split('\n')) {
		if (!line.trim()) continue;
		const row = JSON.parse(line);
		if (!row || typeof row !== 'object') throw new Error('a log line is not a record');
		if (row.round !== 'check' || row.denied === true) continue;
		if (plan === null ? row.plan != null : row.plan != null && planKey(row.plan, cwd) !== plan) continue;
		if (!Array.isArray(row.units)) throw new Error('a check row names no units list');
		for (const id of new Set(row.units.flatMap(idsOf))) counts.set(id, (counts.get(id) || 0) + 1);
	}
	return counts;
}

// The round cap for a checker spawn. A spawn with a Plan: line whose Unit: line is missing or names no id, or a unit with
// ROUND_LIMIT counted rounds already, is refused (under the round-cap hold's enforce mode). A bare checker with no Plan: line
// is not refused for its missing id. Every checked spawn appends a check row (with its Plan: value) to the repo's
// kit-check-rounds.log, denied when refused here or by an earlier gate (prior). Fail-closed: an error in this check, a common
// folder git cannot read included, refuses with "hook error: lead review" whatever the hold says, and appends its cause to
// kit-guard-open.log.
function roundGate(cwd, type, model, prompt, prior) {
	const units = unitsOf(prompt);
	let common = null;
	try {
		const hold = holdMode('round-cap', true);
		const plan = planKey(lineValue(prompt, 'plan'), cwd);
		common = commonDir(cwd);
		if (common === null) throw new Error(`git cannot read the common folder of ${cwd}`);
		const counts = roundCounts(common, plan, cwd);
		const capped = units.find((u) => (counts.get(u) || 0) >= ROUND_LIMIT);
		const why = units.length === 0 && plan !== null
			? 'a checker spawn names no unit: its Unit: line must name a unit id, such as Unit: U17'
			: capped !== undefined ? `a third check round on ${capped} is refused: what is still open goes to the next patch list; CI is the gate.` : null;
		const refuse = why !== null && hold.mode === 'enforce';
		appendRound(common, { type, model, want: null, round: 'check', units, plan, ...(refuse || prior ? { denied: true } : {}) }, hold);
		return refuse ? deny(why) : null;
	} catch (err) {
		return hookError(cwd, common, err);
	}
}

// The fail-closed answer: appends one row {at, hook, cause} to kit-guard-open.log (common folder given, else looked up) and
// refuses with "hook error: lead review". A failure to write the row does not lift the refusal.
function hookError(cwd, common, err) {
	const cause = String((err && err.message) || err);
	try {
		const dir = common || commonDir(cwd);
		if (dir) fs.appendFileSync(path.join(dir, OPEN), `${JSON.stringify({ at: new Date().toISOString(), hook: 'agent-model', cause })}\n`);
	} catch {
		/* the open log itself failed: the refusal still stands */
	}
	return deny(`hook error: lead review (${cause})`);
}

// The answer for a throw no gate caught: hook-error.cjs names the hold whose gate threw, and that hold's tier decides (a high-tier
// hold refuses). The local refusal stands when hook-error.cjs cannot load, so the call is still refused.
function onErrorOf(id, err, cwd) {
	try {
		return require('./hook-error.cjs').onError(id, err, cwd);
	} catch {
		return hookError(cwd, null, err);
	}
}

// The fail-open note: one row {at, hook, cause} in kit-guard-open.log; a failure to write it is swallowed (the call passes).
function openRow(cwd, cause) {
	try {
		const common = commonDir(cwd);
		if (common) fs.appendFileSync(path.join(common, OPEN), `${JSON.stringify({ at: new Date().toISOString(), hook: 'agent-model', cause })}\n`);
	} catch {
		/* the open log itself failed: the call still passes */
	}
}

// Appends one row to the repo's kit-agent-model.log; nothing when the folder is not a repo.
function logRow(cwd, row, hold) {
	const common = commonDir(cwd);
	if (common) fs.appendFileSync(path.join(common, LOG), `${JSON.stringify({ at: new Date().toISOString(), hook: 'agent-model', mode: hold.mode, ...(hold.missing ? { holdModeMissing: true } : {}), ...row })}\n`);
}

// Appends one check row to the repo's kit-check-rounds.log (the git common folder), in the shape logRow writes.
function appendRound(common, row, hold) {
	fs.appendFileSync(path.join(common, ROUNDS), `${JSON.stringify({ at: new Date().toISOString(), hook: 'agent-model', mode: hold.mode, ...(hold.missing ? { holdModeMissing: true } : {}), ...row })}\n`);
}

// K364 (U18): warm agents. A fresh tester or builder spawn is held while an open agent of its lane and table role is under
// the limit, and a SendMessage to an agent at or over it is held. Both follow the warm-agents hold's enforce mode. The open
// agents and the limit come from warm.mjs beside this folder's kit-tools. An error lets the call through and logs one row to
// kit-guard-open.log (S7).
const WARM_ROLES = new Map([['tester', 'tester'], ['test-writer', 'tester'], ['builder', 'builder'], ['implementer', 'builder']]);

// The table role of a spawn: its subagent_type (plugin prefix dropped), else its brief's Role: line; null when neither is one.
function warmRole(type, prompt) {
	const bare = String(type).split(':').pop().trim().toLowerCase();
	if (WARM_ROLES.has(bare)) return WARM_ROLES.get(bare);
	return WARM_ROLES.get(roleOf(prompt)) || null;
}

// The Lane: line of a spawn's prompt, trimmed; null when there is none.
function laneOf(prompt) {
	return lineValue(prompt, 'lane') || null;
}

// Runs decide(open, limit) for a call with a transcript: open() lists the session's agents, read only when asked. Its refusal
// is kept under the warm-agents hold's enforce mode; under log the call passes and a row naming warm goes to
// kit-agent-model.log. Fail-open: any error passes the call and logs one row to kit-guard-open.log (S7).
function warmGate(cwd, input, decide) {
	try {
		if (!input || !input.transcript_path) return null;
		const hold = holdMode('warm-agents');
		const warm = require('../kit-tools/warm.mjs');
		const dir = path.join(String(input.transcript_path).replace(/\.jsonl$/, ''), 'subagents');
		const limit = (warm.WARM_LANE_LIMITS && Number.isFinite(warm.WARM_LANE_LIMITS.workerCap)) ? warm.WARM_LANE_LIMITS.workerCap : warm.WARM_LIMIT;
		const refusal = decide(() => warm.openAgents(dir), limit);
		// A hook fault (corrupt latch, unreadable state) is never downgraded by log mode: it fails closed with exit 2.
		if (refusal && refusal.kitHookFault) return refusal;
		if (refusal && hold.mode !== 'enforce') {
			const call = input.tool_input && typeof input.tool_input === 'object' ? input.tool_input : {};
			logRow(cwd, { type: String(call.subagent_type == null ? '' : call.subagent_type), model: rawModels(call)[0] || null, want: null, why: `warm-agents would hold: ${refusal.hookSpecificOutput.permissionDecisionReason}` }, hold);
		}
		return refusal && hold.mode === 'enforce' ? { ...refusal, kitHold: 'warm-agents' } : null;
	} catch (err) {
		openRow(cwd, String((err && err.message) || err));
		return null;
	}
}

// EVT-0401 L2: pure-CJS readers for evt-0401-rollback.json and kit-lane-state.json plus CLI bridge to lane-ctl.mjs
// verify-rotate (lane-ctl.mjs imports ESM with top-level await, so CJS hooks invoke it via subprocess).
const LANE_CTL_PATH = path.join(__dirname, '..', 'kit-tools', 'lane-ctl.mjs');

function readWarmLaneRollbackLatch(common) {
	if (!common || typeof common !== 'string') return { active: false, present: false };
	const file = path.join(common, 'evt-0401-rollback.json');
	let st;
	try { st = fs.lstatSync(file); } catch (e) {
		if (e && e.code === 'ENOENT') return { active: false, present: false };
		return { active: true, present: true, exitCode: 2, hookFault: true, reason: `lstat_error:${e.code || 'err'}` };
	}
	if (st.isSymbolicLink() || !st.isFile()) return { active: true, present: true, exitCode: 2, hookFault: true, reason: 'symlink_or_non_file' };
	if (st.size > 4096) return { active: true, present: true, reason: 'size_exceeded' };
	let buf;
	try { buf = fs.readFileSync(file); } catch {
		return { active: true, present: true, exitCode: 2, hookFault: true, reason: 'read_error' };
	}
	if (!buf.every((b) => (b >= 0x20 && b <= 0x7e) || b === 0x09 || b === 0x0a || b === 0x0d)) return { active: true, present: true, reason: 'non_ascii' };
	try {
		const doc = JSON.parse(buf.toString('ascii'));
		if (!doc || typeof doc !== 'object' || Array.isArray(doc) || typeof doc.active !== 'boolean') {
			return { active: true, present: true, reason: 'corrupt_json' };
		}
		return { active: doc.active, present: true, reason: String(doc.reason || '') };
	} catch {
		return { active: true, present: true, reason: 'corrupt_json' };
	}
}

function readWarmLaneState(common) {
	if (!common || typeof common !== 'string') return null;
	const file = path.join(common, 'kit-lane-state.json');
	let st;
	try { st = fs.lstatSync(file); } catch (e) {
		if (e && e.code === 'ENOENT') return null;
		throw e;
	}
	if (st.isSymbolicLink() || !st.isFile()) throw new Error('kit-lane-state.json is a symlink or non-file');
	if (st.size > 16384) throw new Error('kit-lane-state.json exceeds 16384 bytes');
	let buf;
	try { buf = fs.readFileSync(file); } catch (e) { throw new Error(`kit-lane-state.json read_error:${(e && e.code) || 'err'}`); }
	if (!buf.every((b) => (b >= 0x20 && b <= 0x7e) || b === 0x09 || b === 0x0a || b === 0x0d)) {
		throw new Error('kit-lane-state.json contains non-ASCII bytes');
	}
	return JSON.parse(buf.toString('ascii'));
}

function verifyRotateViaLaneCtl(common, { receipt, expectedOldAgentId, lane, role }) {
	if (!fs.existsSync(LANE_CTL_PATH)) return { ok: false, reason: 'lane_ctl_unavailable' };
	const r = spawnSync(process.execPath, [
		LANE_CTL_PATH,
		'verify-rotate',
		'--common', common,
		'--receipt', JSON.stringify(receipt),
		'--old-agent', String(expectedOldAgentId || ''),
		'--lane', String(lane || ''),
		'--role', String(role || ''),
	], { encoding: 'utf8', timeout: 5000, windowsHide: true, env: { ...process.env } });
	const out = String(r.stdout || '').trim();
	if (out) {
		try { return JSON.parse(out.split('\n').pop()); } catch { /* fall through */ }
	}
	return { ok: false, reason: String(r.stderr || '').trim().slice(0, 120) || 'verify_rotate_failed' };
}

function parseRotateCapsule(call, prompt) {
	if (call && call.rotateCapsule && typeof call.rotateCapsule === 'object') {
		return { present: true, receipt: call.rotateCapsule };
	}
	const raw = lineValue(prompt, 'rotate-capsule');
	if (raw === null) return { present: false, receipt: null };
	try {
		const parsed = JSON.parse(raw);
		if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return { present: true, receipt: parsed };
		return { present: true, parseError: true, receipt: null };
	} catch {
		return { present: true, parseError: true, receipt: null };
	}
}

// EVT-0401 L2 warm-lane checks under warm-agents (already enforce in holds.json):
// warm Checker ban (NG #188), lookahead <= 1, and active lanes <= 4 in kit-lane-state.json.
function warmLanePolicyCheck(cwd, type, prompt, call) {
	const hold = holdMode('warm-agents');
	const enforce = hold.mode === 'enforce';
	const decide = (why) => {
		if (!enforce) {
			logRow(cwd, { type, model: rawModels(call)[0] || null, want: null, why: `warm-agents would hold: ${why}` }, hold);
			return null;
		}
		return { ...deny(why), kitHold: 'warm-agents' };
	};
	const cap = parseRotateCapsule(call, prompt);
	if (isChecker(type, prompt) && (cap.present || hasLine(prompt, 'warm-continue|rollover'))) {
		return decide('checker zero-rollover ban: a checker may never rotate via capsule or warm carry-over');
	}
	const lookRaw = (call && call.lookahead !== undefined) ? call.lookahead : lineValue(prompt, 'lookahead');
	if (lookRaw !== null && lookRaw !== undefined && String(lookRaw).trim() !== '') {
		const ahead = Number(lookRaw);
		if (!Number.isInteger(ahead) || ahead < 0 || ahead > 1) {
			return decide(`warm-lane limit: lookahead ${asciiCap(String(lookRaw), 16)} exceeds max 1 unit ahead`);
		}
	}
	const role = warmRole(type, prompt);
	if (role === 'tester') {
		const uMatch = /^U(\d+)$/i.exec(unitsOf(prompt)[0] || '');
		const bVal = lineValue(prompt, 'builder-unit');
		const bMatch = bVal ? /^U(\d+)$/i.exec(idsOf(bVal)[0] || bVal) : null;
		if (uMatch && bMatch && Number(uMatch[1]) > Number(bMatch[1]) + 1) {
			return decide(`warm-lane limit: tester U${uMatch[1]} is more than 1 unit ahead of builder U${bMatch[1]}`);
		}
	}
	const lane = laneOf(prompt);
	if (lane) {
		const common = commonDir(cwd);
		if (common) {
			const latch = readWarmLaneRollbackLatch(common);
			if (latch && latch.hookFault) return hookError(cwd, common, new Error(`evt-0401-rollback.json fault: ${latch.reason}`));
			// EVT-0401 rollback latch: while active the kit runs cold, so any lane-bearing spawn is refused outright.
			if (latch && latch.active) return decide(`cold mode: evt-0401 rollback latch active (${asciiCap(String(latch.reason || 'rollback_active'), 40)}); lane ${asciiCap(lane, 24)} spawns refused`);
			if (role) {
				let state;
				try { state = readWarmLaneState(common); } catch (err) { return hookError(cwd, common, err); }
				if (state && state.lanes && typeof state.lanes === 'object') {
					const activeLanes = Object.keys(state.lanes);
					if (!Object.hasOwn(state.lanes, lane) && activeLanes.length >= 4) {
						return decide(`warm-lane limit: lane ${asciiCap(lane, 24)} exceeds max 4 active lanes`);
					}
				}
			}
		}
	}
	return null;
}

// The warm check for a fresh spawn: held while an open agent of its lane and table role is under the limit,
// UNLESS (EVT-0401 L2 B4 fix) the spawn carries a valid signed single-use rotateCapsule receipt bound to held.id.
function warmSpawn(cwd, input, type, prompt, call) {
	const policyRefusal = warmLanePolicyCheck(cwd, type, prompt, call);
	if (policyRefusal) return policyRefusal;
	const role = warmRole(type, prompt);
	const lane = laneOf(prompt);
	if (!role || !lane) return null;
	return warmGate(cwd, input, (open, limit) => {
		const held = open().find((a) => a.lane === lane && WARM_ROLES.get(String(a.role).trim().toLowerCase()) === role && a.tokens < limit);
		if (!held) return null;
		const cap = parseRotateCapsule(call, prompt);
		if (!cap.present) {
			return deny(`a ${role} of lane ${lane} is open (agent ${held.id}, ${held.tokens} tokens, under ${limit}): continue it with SendMessage`);
		}
		if (cap.parseError || !cap.receipt) return deny('rotateCapsule refused: malformed receipt');
		const common = commonDir(cwd);
		if (!common) return deny('rotateCapsule refused: git common dir unavailable');
		const verified = verifyRotateViaLaneCtl(common, {
			receipt: cap.receipt,
			expectedOldAgentId: held.id,
			lane,
			role,
		});
		if (verified && verified.ok === true) return null;
		if (verified && verified.hookFault) {
			return { ...hookError(cwd, common, new Error(`verify-rotate fault: ${asciiCap(String(verified.reason || 'hook_fault'), 80)}`)), kitHookFault: true };
		}
		return deny(`rotateCapsule refused: ${(verified && verified.reason) || 'invalid_receipt'}`);
	});
}

// The warm check for a SendMessage: held when targeting a checker (NG #188 warm checker ban) or an agent at/over the limit.
function warmMessage(cwd, input) {
	const to = String((input.tool_input && input.tool_input.to) || '');
	return warmGate(cwd, input, (open, limit) => {
		const agent = open().find((a) => a.id === to);
		if (!agent) return null;
		const aRole = String(agent.role || '').split(':').pop().trim().toLowerCase();
		const warmLaneActive = process.env.KIT_WARM_LANE === '1' || (() => {
			try {
				const c = commonDir(cwd);
				return Boolean(c && fs.existsSync(path.join(c, 'kit-lane-state.json')));
			} catch { return false; }
		})();
		if (warmLaneActive && (aRole === 'checker' || aRole === 'test-reviewer')) {
			return deny(`checker ${agent.id} may not be continued warmly: spawn a fresh isolated checker`);
		}
		return agent.tokens >= limit ? deny(`agent ${agent.id} is at ${agent.tokens} tokens, over ${limit}: reset it (spawn a fresh one and log the reset with warm.mjs reset)`) : null;
	});
}

// K369 (U24): closeout. In a repo whose HEAD commit holds docs/builds/<VERSION>.closeout.json (VERSION read from HEAD), a checker
// spawn is refused with the defer command, and a tester or writer spawn whose brief has no Ticket: line naming an id in the
// file's tickets is refused. Only HEAD counts, so a file in the working tree does not. A file that cannot be read, or has no
// tickets array, refuses such a spawn with "hook error: lead review" and logs its cause to kit-guard-open.log. A repo with no
// commit, or no closeout file in HEAD, changes nothing.
const CLOSEOUT_DIR = 'docs/builds';

// One git run in a folder: its status and stdout, launched as gitLine launches git. A git that could not run or timed out
// (no status) throws, so the closeout gate refuses.
function gitRun(cwd, args) {
	const r = spawnSync('git', ['-C', cwd, '-c', 'core.fsmonitor=false', ...args], {
		encoding: 'utf8',
		timeout: 3000,
		windowsHide: true,
		cwd: path.dirname(process.execPath),
		env: { ...process.env, NoDefaultCurrentDirectoryInExePath: '1', LC_ALL: 'C' },
	});
	if (r.status === null) throw new Error(`git ${args[0]} did not run${r.error ? `: ${r.error.message}` : ''}`);
	return { status: r.status, stdout: r.stdout || '', stderr: r.stderr || '' };
}

// The tickets of the closeout file in HEAD: null when there is no commit (rev-parse status 1), the folder is in no git
// repository, or there is no such file; it throws on any other git failure, and when the file is there but cannot be read or
// has no tickets array.
function closeoutTickets(cwd) {
	const head = gitRun(cwd, ['rev-parse', '--verify', '-q', 'HEAD']);
	if (head.status === 1 || (head.status === 128 && /not a git repository \(or any of the parent directories\)/.test(head.stderr))) return null;
	if (head.status !== 0) throw new Error(`git rev-parse HEAD exited ${head.status}`);
	const present = gitRun(cwd, ['ls-tree', '--full-tree', '--name-only', 'HEAD', '--', 'VERSION']);
	if (present.status !== 0) throw new Error('git cannot list HEAD for VERSION');
	if (present.stdout.trim() !== 'VERSION') return null;
	const version = gitRun(cwd, ['show', 'HEAD:VERSION']);
	if (version.status !== 0) throw new Error('VERSION in HEAD cannot be read');
	const rel = `${CLOSEOUT_DIR}/${version.stdout.trim()}.closeout.json`;
	const listed = gitRun(cwd, ['ls-tree', '--full-tree', '--name-only', 'HEAD', '--', rel]);
	if (listed.status !== 0) throw new Error(`git cannot list HEAD for ${rel}`);
	if (listed.stdout.trim() !== rel) return null;
	const shown = gitRun(cwd, ['show', `HEAD:${rel}`]);
	if (shown.status !== 0) throw new Error(`${rel} in HEAD cannot be read`);
	const data = JSON.parse(shown.stdout);
	if (!data || typeof data !== 'object' || !Array.isArray(data.tickets)) throw new Error(`${rel} has no tickets array`);
	return data.tickets;
}

// True when the spawn's Ticket: line names an id the closeout tickets name. Only the id right after "Ticket:" counts, so an id in
// the free text after it does not (K399 F2).
function ticketNamed(prompt, tickets) {
	const known = new Set(idsOf(tickets.join(' ')));
	return lineValues(prompt, 'ticket').some((v) => { const id = idsOf(v)[0]; return id !== undefined && known.has(id); });
}

// The role a spawn runs as for the closeout check: listRole's tester or writer, plus test-writer (the table's tester role,
// as WARM_ROLES reads it), by subagent_type or, for a general agent, by its Role: line. Null for every other spawn.
function closeoutRole(type, prompt) {
	const role = listRole(type, prompt);
	if (role) return role;
	const bare = String(type).split(':').pop().toLowerCase();
	if (bare === 'test-writer') return 'test-writer';
	return GENERAL_TYPES.has(bare) && roleNamed(prompt, ['test-writer']) ? 'test-writer' : null;
}

// The closeout check for a checker, tester or writer spawn. Any other spawn passes without a read of the repo. Fail-closed: any
// error inside it, a git that did not run and the log-row append included, refuses with "hook error: lead review" and logs it.
function closeoutGate(cwd, type, prompt, model = null) {
	const checkerCall = isChecker(type, prompt);
	const role = checkerCall ? null : closeoutRole(type, prompt);
	if (!checkerCall && !role) return null;
	try {
		const hold = holdMode('closeout-spawn', true);
		const tickets = closeoutTickets(cwd);
		if (tickets === null) return null;
		const why = checkerCall
			? `a checker spawn in closeout: record the deferral with ${SWEEP_DEFER} instead`
			: ticketNamed(prompt, tickets) ? null : `a ${role} spawn in closeout has no Ticket: line naming an id in the closeout tickets`;
		if (why === null) return null;
		logRow(cwd, { type: role || type, model: model || null, want: null, why }, hold);
		return hold.mode === 'enforce' ? deny(why) : null;
	} catch (err) {
		return hookError(cwd, null, err);
	}
}

// K399 (U20): once the branch's sweep is recorded, no reviewer, checker or review pass is started, and any other spawn is refused
// unless it is a tester, builder, writer or implementer whose Ticket: line names an unused finding of the closeout file in the
// working tree (its name from HEAD's VERSION). Each ticket is used once per role, so one tester and one builder per finding. "Ticket:
// none" names the id of a listed finding that is not a ticket, used once like the rest. The record is an outcome line in <git
// common>/kit-sweep-approvals.jsonl whose contract matches a decision line on this branch or at a commit HEAD holds (an outcome with
// noneRan true is no sweep); on a detached HEAD any recorded sweep counts. Each refusal and each allowed ticket spawn appends one
// row to kit-agent-model.log. An unreadable record or file, or a hook error, refuses with "hook error: lead review" and logs one row
// to kit-guard-open.log (fail-closed).
const SWEEP_RECORD = 'kit-sweep-approvals.jsonl';
const SWEEP_REVIEW = ['checker', 'reviewer', 'test-reviewer'];
// The roles a recorded sweep lets through with a ticket, each under its table role: the warm table's tester and builder, plus writer.
const SWEEP_BUILD = new Map([...WARM_ROLES, ['writer', 'writer']]);
const SWEEP_PHRASE = /(?<![\w-])(checker|reviewer|test-reviewer)(?![\w-])|\breview\s+pass\b/i;
const DEFER_TOOL = path.join(__dirname, '..', 'kit-tools', 'closeout.mjs').replace(/\\/g, '/');
// Quoted only when the folder holds a space, so the line reads closeout.mjs defer "<text>" in the usual case.
const SWEEP_DEFER = `node ${/\s/.test(DEFER_TOOL) ? `"${DEFER_TOOL}"` : DEFER_TOOL} defer "<text>"`;

// The sweep role of a spawn: {kind: 'review', role} for a reviewer, checker or review pass, {kind: 'build', role} for a tester,
// builder, writer or implementer (SWEEP_BUILD's roles), else null. A general agent's Role: line decides by its earliest role word; with no Role: line its
// whole brief is read for a review word, so "You are the reviewer for ..." is caught too.
function sweepRoleOf(type, prompt) {
	const bare = String(type).split(':').pop().trim().toLowerCase();
	if (SWEEP_REVIEW.includes(bare)) return { kind: 'review', role: bare };
	if (SWEEP_BUILD.has(bare)) return { kind: 'build', role: SWEEP_BUILD.get(bare) };
	if (!GENERAL_TYPES.has(bare)) return null;
	if (!hasLine(prompt, 'role')) {
		const m = SWEEP_PHRASE.exec(String(prompt));
		return m ? { kind: 'review', role: m[0].toLowerCase().replace(/\s+/g, ' ') } : null;
	}
	const v = lineValue(prompt, 'role');
	let best = null;
	for (const n of [...ROLE_WORDS, 'review pass']) {
		const m = new RegExp(`(?<![\\w-])${n.replace(' ', '\\s+')}(?![\\w-])`, 'i').exec(v);
		if (m && (best === null || m.index < best.at)) best = { n, at: m.index };
	}
	if (best === null) return null;
	if (SWEEP_REVIEW.includes(best.n) || best.n === 'review pass') return { kind: 'review', role: best.n };
	if (SWEEP_BUILD.has(best.n)) return { kind: 'build', role: SWEEP_BUILD.get(best.n) };
	return null;
}

// The recorded sweep: {contract, since} for a decision that an outcome line without noneRan closes, when the decision is on this
// branch or its head is HEAD or an ancestor of HEAD (a new branch at the swept commit keeps the lock). branch is null on a detached
// HEAD, where any recorded sweep counts, so the lock fails closed. since is the decision's time in ms (0 when it has none). Else
// null. Throws on a line that is not a record, or when git cannot run, so the caller fails closed.
function recordedSweep(cwd, common, branch) {
	let text;
	try {
		text = fs.readFileSync(path.join(common, SWEEP_RECORD), 'utf8');
	} catch (e) {
		if (e.code === 'ENOENT') return null;
		throw e;
	}
	const rows = text.split('\n').filter((l) => l.trim() !== '').map((l) => {
		const o = JSON.parse(l);
		if (!o || typeof o !== 'object' || Array.isArray(o)) throw new Error(`${SWEEP_RECORD} has a line that is not a record`);
		return o;
	});
	for (const d of rows) {
		if (d.kind !== 'decision' || typeof d.contract !== 'string') continue;
		if (!rows.some((o) => o.kind === 'outcome' && o.contract === d.contract && o.noneRan !== true)) continue;
		if (branch === null || d.branch === branch || headAncestor(cwd, d.head, d)) return { contract: d.contract, since: Date.parse(String(d.time)) || 0 };
	}
	return null;
}

// A commit id the decision's head may be: hex only, so no value can reach git as an option.
const COMMIT_ID = /^[0-9a-f]{4,64}$/i;
// The patch ids (git patch-id --stable) of the commits git log lists, or null when git cannot say.
function patchIds(cwd, logArgs) {
	const log = gitRun(cwd, ['log', '-p', '--no-merges', '--format=commit %H', ...logArgs]);
	if (log.status !== 0) return null;
	if (!log.stdout) return [];
	const r = spawnSync('git', ['patch-id', '--stable'], { input: log.stdout, encoding: 'utf8', timeout: 20000, windowsHide: true, maxBuffer: 1 << 28, cwd: path.dirname(process.execPath) });
	return r.status === 0 ? r.stdout.split('\n').map((l) => l.split(' ')[0]).filter(Boolean) : null;
}

// approve.mjs's samePatches rule: a rebase gives a swept commit a new id but keeps its patch. True when the decision's recorded patch
// ids meet the patches of this branch's own commits (HEAD past its merge-base with the base branch); patches git cannot read
// cannot rule the sweep out, so they count as a match.
function samePatches(cwd, d) {
	if (d.patches === null) return true;
	if (!Array.isArray(d.patches)) return false;
	const base = ['origin/main', 'origin/master', 'main', 'master'].find((b) => gitRun(cwd, ['rev-parse', '--verify', '-q', `${b}^{commit}`]).status === 0);
	const mb = base ? gitRun(cwd, ['merge-base', 'HEAD', base]) : null;
	const range = mb && mb.status === 0 && mb.stdout.trim() ? [`${mb.stdout.trim()}..HEAD`] : ['HEAD'];
	const mine = patchIds(cwd, ['-200', ...range]);
	return mine === null || d.patches.some((p) => mine.includes(p));
}

// True when the decision's head is HEAD or one of its ancestors. A head that is not a commit id is not. Only merge-base status 1 (a
// known commit that is no ancestor) says no, and then only the same patches (a rebase) keep the lock; any other status, such as
// 128 for a commit git no longer knows after a rebase, keeps it unless the decision recorded patches that this branch lacks.
function headAncestor(cwd, head, decision) {
	if (typeof head !== 'string' || !COMMIT_ID.test(head)) return false;
	const status = gitRun(cwd, ['merge-base', '--is-ancestor', head, 'HEAD']).status;
	if (status === 0) return true;
	const d = decision && typeof decision === 'object' ? decision : {};
	if (status === 1) return samePatches(cwd, d);
	return d.patches === undefined ? true : samePatches(cwd, d);
}

// The canonical id of a finding id, as idsOf reads an id.
const canonId = (s) => idsOf(String(s))[0] || String(s).toUpperCase();
// The closeout's ticket rule: high or critical, a security or an owner finding. A copy of isTicket in user/kit-tools/closeout.mjs,
// which this file cannot import (it loads alone from the Claude folder).
const isTicketFinding = (f) => ['high', 'critical'].includes(f.severity) || f.security === true || f.owner === true;

// The findings list of the closeout file named by HEAD's VERSION, read from HEAD so an uncommitted edit adds no ticket; the working
// tree copy counts only when HEAD holds none. Throws when git, the file or its list cannot be read.
function sweepFindings(cwd) {
	const top = gitLine(cwd, ['--show-toplevel']);
	if (top === null) throw new Error(`git cannot read the top folder of ${cwd}`);
	const version = gitRun(cwd, ['show', 'HEAD:VERSION']);
	if (version.status !== 0) throw new Error('VERSION in HEAD cannot be read');
	const name = `${version.stdout.trim()}.closeout.json`;
	const file = path.join(top, CLOSEOUT_DIR, name);
	const committed = gitRun(cwd, ['show', `HEAD:${CLOSEOUT_DIR}/${name}`]);
	const co = JSON.parse(committed.status === 0 ? committed.stdout : fs.readFileSync(file, 'utf8'));
	if (!co || typeof co !== 'object' || !Array.isArray(co.findings)) throw new Error(`${file} has no findings list`);
	return co.findings;
}

// The sweep lock for a SendMessage: once a sweep is recorded, a message to an open checker, reviewer or test-reviewer would run
// the review the lock refuses to spawn, so it is refused; so is any open agent that is not a build role, and a target that names no
// open agent (matched trimmed, lower-cased, without an agent- prefix). A tester, builder, writer or implementer target, or no
// recorded sweep, passes. Fail-closed like sweepGate; after a sweep a call with no transcript_path is a hook error.
function sweepMessage(cwd, input) {
	let common = null;
	try {
		common = commonDir(cwd);
		if (common === null) return null;
		const branch = gitRun(cwd, ['symbolic-ref', '--short', '-q', 'HEAD']);
		if (branch.status !== 0 && branch.status !== 1) throw new Error('git cannot read the branch');
		if (recordedSweep(cwd, common, branch.status === 0 ? branch.stdout.trim() : null) === null) return null;
		if (!input.transcript_path) throw new Error('a SendMessage after the sweep has no transcript_path to name its target');
		const to = String((input.tool_input && input.tool_input.to) || '').trim().toLowerCase().replace(/^agent-/, '');
		const dir = path.join(String(input.transcript_path).replace(/\.jsonl$/, ''), 'subagents');
		const agent = require('../kit-tools/warm.mjs').openAgents(dir).find((a) => a.id.toLowerCase() === to);
		let why = null;
		let bare = '';
		if (!agent) {
			why = `a message to "${to}" is refused after the sweep: it names no open agent, so start a fresh ticketed spawn instead`;
		} else {
			bare = String(agent.role || '').split(':').pop().trim().toLowerCase();
			const role = sweepRoleOf(bare, '');
			if (role !== null && role.kind === 'build') return null;
			why = `a message to the open ${bare || 'role-less'} agent ${to} is refused after the sweep: only a tester, builder, writer or implementer continues; record the deferral with ${SWEEP_DEFER} or start a fresh ticketed spawn instead`;
		}
		const hold = holdMode('sweep-lock', true);
		logRow(cwd, { type: 'SendMessage', role: bare || null, unit: null, session: String(input.session_id || ''), reason: why }, hold);
		return hold.mode === 'enforce' ? deny(why) : null;
	} catch (err) {
		return hookError(cwd, common, err);
	}
}

// The ticket uses of this repo's allowed spawns, read from kit-agent-model.log: "<id>|<role>" for each row with a ticket and no
// reason, written at or after the sweep's decision. An id is used once per role. An unreadable log throws.
function usedTickets(common, since) {
	const file = path.join(common, LOG);
	if (!fs.existsSync(file)) return new Set();
	return new Set(fs.readFileSync(file, 'utf8').split('\n').filter((l) => l.trim() !== '').map((l) => JSON.parse(l))
		.filter((r) => r.ticket && r.reason === undefined && Date.parse(String(r.at)) >= since).map((r) => `${r.ticket}|${r.role}`));
}

// The sweep lock for an Agent or Task spawn: null when no sweep is recorded for this branch, and for a recorded sweep's allowed
// ticket spawn; else the refusal (enforce) or a logged pass (log). Once a sweep is recorded a spawn with no build role is refused
// by default. Fail-closed: any error refuses with "hook error: lead review".
function sweepGate(cwd, input, type, prompt, pending) {
	let common = null;
	try {
		common = commonDir(cwd);
		if (common === null) return null;
		const branch = gitRun(cwd, ['symbolic-ref', '--short', '-q', 'HEAD']);
		if (branch.status !== 0 && branch.status !== 1) throw new Error('git cannot read the branch');
		const sweep = recordedSweep(cwd, common, branch.status === 0 ? branch.stdout.trim() : null);
		if (sweep === null) return null;
		const role = sweepRoleOf(type, prompt);
		const hold = holdMode('sweep-lock', true);
		const unit = unitsOf(prompt)[0] || null;
		const session = String(input.session_id || '');
		let why = null;
		let ticket = null;
		let noTicket = false;
		if (role === null) {
			why = `a ${type || 'general'} spawn is refused after the sweep: only a tester, builder, writer or implementer with a Ticket: line naming a listed finding may start`;
		} else if (role.kind === 'review') {
			why = `a ${role.role} spawn is refused after the sweep: the sweep is recorded, so no review or check starts; record the deferral with ${SWEEP_DEFER} instead`;
		} else {
			const findings = sweepFindings(cwd);
			const named = lineValue(prompt, 'ticket');
			if (named === null) {
				why = `a ${role.role} spawn after the sweep needs a Ticket: line naming an unused listed finding`;
			} else if (/^none\b/i.test(named)) {
				noTicket = true;
				ticket = idsOf(named.replace(/^none\b/i, ''))[0] || null;
				const finding = ticket === null ? undefined : findings.find((f) => canonId(f.id) === ticket);
				if (finding === undefined) why = 'Ticket: none needs the id of a listed finding that is not a ticket, such as Ticket: none F2';
				else if (isTicketFinding(finding)) why = `Ticket: none names ${ticket}, which is a ticket finding: name it as Ticket: ${ticket}`;
			} else {
				ticket = idsOf(named)[0] || null;
				if (ticket === null || !findings.some((f) => canonId(f.id) === ticket)) why = `Ticket: ${named} names no finding the sweep lists`;
			}
			if (why === null && usedTickets(common, sweep.since).has(`${ticket}|${role.role}`)) why = `finding ${ticket} is already named by a ${role.role} spawn after the sweep`;
		}
		if (why === null) {
			// A Ticket: none spawn is marked, so ci-fix.cjs never reads it as a ticketed tester that may add a test.
			pending.row = () => logRow(cwd, { type, role: role.role, unit, session, ticket, ...(noTicket ? { noTicket: true } : {}) }, hold);
			return null;
		}
		logRow(cwd, { type, role: role === null ? null : role.role, unit, session, reason: why }, hold);
		return hold.mode === 'enforce' ? deny(why) : null;
	} catch (err) {
		return hookError(cwd, common, err);
	}
}

// K374 (U6): a fresh lead starts no agent before a passing state check. With a plans/<folder>/lead-state.json in the repo, an
// Agent, Task or SendMessage call is refused until this session holds a pass in <git common>/kit-lead-state-ok/<session> whose sha is the record's
// (lead-state.mjs check writes it on VERDICT ok only). A compact_boundary line in this session's transcript later than the pass
// drops the pass and the session's phase-card marker. High tier: an unreadable record or a hook error refuses with "hook error:
// lead review" and logs one row.
const LEAD_RECORD = 'lead-state.json';
const LEAD_PASS = 'kit-lead-state-ok';
// A session's pass file name under LEAD_PASS: the same rule lead-state.mjs writes it with.
const passName = (sid) => String(sid).replace(/[^\w-]/g, '_');
const LEAD_TOOL = path.join(__dirname, '..', 'kit-tools', 'lead-state.mjs').replace(/\\/g, '/');
const CARD_DIR = 'kit-phase-card';

// The newest plans/<folder>/lead-state.json under a repo top, or null when there is none (the pick kit-gate.cjs makes).
function leadRecordOf(top) {
  let best = null;
  let dirs = [];
  try { dirs = fs.readdirSync(path.join(top, 'plans'), { withFileTypes: true }).filter((d) => d.isDirectory()); } catch { return null; }
  for (const d of dirs) {
    const file = path.join(top, 'plans', d.name, LEAD_RECORD);
    let mtime;
    try { mtime = fs.statSync(file).mtimeMs; } catch (e) { if (e.code === 'ENOENT') continue; throw e; }
    if (!best || mtime > best.mtime) best = { file, mtime };
  }
  return best ? best.file : null;
}

// The session's pass {session, sha, at} from <common>/kit-lead-state-ok/<session>; null when there is none (a single file an older
// build left there reads as none too) or it does not read as an object (no pass refuses the spawn).
function leadPassOf(common, sid) {
  let text;
  try { text = fs.readFileSync(path.join(common, LEAD_PASS, passName(sid)), 'utf8'); } catch (e) { if (e.code === 'ENOENT' || e.code === 'ENOTDIR') return null; throw e; }
  try { const p = JSON.parse(text); return p && typeof p === 'object' && !Array.isArray(p) ? p : null; } catch { return null; }
}

// True when the transcript holds a compact_boundary line stamped later than the pass time. An unreadable transcript throws.
function compactedAfter(transcript, at) {
  const since = Date.parse(at);
  return fs.readFileSync(transcript, 'utf8').split('\n').some((line) => {
    if (!line.includes('compact_boundary')) return false;
    let o;
    try { o = JSON.parse(line); } catch { return false; }
    return !!o && o.type === 'system' && o.subtype === 'compact_boundary' && Date.parse(o.timestamp) > since;
  });
}

// The session id and the plan path are typed into the check command, so each is printed only when it cannot change the command.
const SESSION_OK = /^[A-Za-z0-9_-]{1,128}$/;
const PLAN_CHARS = /^[A-Za-z0-9_./ -]+$/;
// The record's plan path as the check command may print it: {path} when it is a relative path of safe characters, with no "..",
// that resolves inside the repo top; else {problem}, naming why, and no path.
function printablePlan(top, plan) {
  if (!PLAN_CHARS.test(plan)) return { problem: 'the record names a plan path with characters the check command cannot carry' };
  if (plan.includes('..') || path.isAbsolute(plan)) return { problem: 'the record names a plan path that is not a relative path inside the repo' };
  const rel = path.relative(top, path.resolve(top, plan));
  if (rel === '' || rel.startsWith('..') || path.isAbsolute(rel)) return { problem: 'the record names a plan path outside the repo' };
  return { path: path.join(top, plan) };
}

// The lead-state gate for an Agent or Task spawn: null when there is no record, the pass matches this session and the record's
// sha, or the hold reads log; else the refusal printing the check command. A pass whose at does not parse as a date is no pass.
// A session id or plan path that cannot be printed safely refuses too, and the refusal names the problem with no command.
// Fail-closed: any error refuses with the hook error.
function leadGate(cwd, input, type) {
  let common = null;
  try {
    const top = gitLine(cwd, ['--show-toplevel']);
    const file = top === null ? null : leadRecordOf(top);
    if (file === null) return null;
    common = commonDir(cwd);
    if (common === null) throw new Error(`git cannot read the common folder of ${cwd}`);
    const hold = holdMode('lead-state', true);
    const sid = String(input.session_id || '');
    if (sid === '') throw new Error('the spawn names no session id');
    const rec = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (!rec || typeof rec !== 'object' || typeof rec.sha !== 'string' || typeof rec.plan !== 'string') throw new Error(`${file} is not a lead state record`);
    let pass = leadPassOf(common, sid);
    if (pass && pass.session === sid && input.transcript_path && compactedAfter(String(input.transcript_path), String(pass.at))) {
      fs.rmSync(path.join(common, LEAD_PASS, passName(sid)), { force: true });
      fs.rmSync(path.join(common, CARD_DIR, sid.replace(/[^\w.-]/g, '_')), { force: true });
      pass = null;
    }
    if (pass && pass.session === sid && pass.sha === rec.sha && !Number.isNaN(Date.parse(String(pass.at)))) return null;
    const plan = printablePlan(top, rec.plan);
    const problems = [SESSION_OK.test(sid) ? null : 'the session id has characters the check command cannot carry', plan.problem || null].filter(Boolean);
    const why = problems.length
      ? `no lead state check has passed in this session, and no check command is printed: ${problems.join('; ')}`
      : `no lead state check has passed in this session: run node "${LEAD_TOOL}" check "${plan.path}" --session ${sid} first`;
    if (hold.mode !== 'enforce') {
      const leadCall = input && input.tool_input && typeof input.tool_input === 'object' ? input.tool_input : {};
      logRow(cwd, { type, model: rawModels(leadCall)[0] || null, want: null, why }, hold);
      return null;
    }
    return deny(why);
  } catch (err) {
    return hookError(cwd, common, err);
  }
}

// Build 4 (U2): the gates that read the kit's lock files. They load contracts.mjs and event-log.mjs from the kit-tools folder
// beside this one, and only when a gate needs them, so a copy of this file alone still runs the older gates.
const kitTool = (name) => require(`../kit-tools/${name}`);
const sha256 = (text) => require('crypto').createHash('sha256').update(text).digest('hex');
// A file read as JSON when it is a plain file (never a link): null when it is not there; a link or bad JSON throws.
function readLockJson(file) {
	const st = fs.lstatSync(file, { throwIfNoEntry: false });
	if (!st) return null;
	if (st.isSymbolicLink() || !st.isFile()) throw new Error(`${path.basename(file)} is a link or not a file`);
	return JSON.parse(fs.readFileSync(file, 'utf8'));
}
const posixPath = (p) => String(p).replace(/\\/g, '/');

// Item F (#113 C4): the model gate reads the kit's model table (../kit-tools/model-table.mjs) so a role runs on any of the four
// families. A copy of this file with no model-table.mjs beside it (the kit's tests copy this file alone) reads the 20-model
// fallback below, the catalog's ids and ranks; any other load error (a table that is there but broken) is thrown, so the gate
// answers as the agent-model hold (gate = 'agent-model').
const FALLBACK_MODELS = {
	'claude-fable-5-2': [4, 'anthropic'], 'gemini-pro-orchestrator': [4, 'google'], 'gemini-4-carbon': [4, 'google'],
	'claude-opus-5-5': [3, 'anthropic'], 'gemini-4-neon': [3, 'google'], 'gemini-pro-orchestrator-neon': [3, 'google'],
	'gemini-4-argon': [3, 'google'], 'gemini-pro-orchestrator-argon': [3, 'google'], 'grok-4.7': [3, 'xai'], 'gpt-5.4': [3, 'openai'],
	'claude-sonnet-5-5': [2, 'anthropic'], 'gemini-4-hydrogen': [2, 'google'], 'gemini-helium': [2, 'google'], 'grok-4.6': [2, 'xai'], 'gpt-5.4-mini': [2, 'openai'],
	'claude-haiku-5-5': [1, 'anthropic'], 'gemini-3.8-flash': [1, 'google'], 'grok-4.5': [1, 'xai'], 'grok-4.7-build-fast': [1, 'xai'], 'codex-mini': [1, 'openai'],
};
// A bare family name is its current model; an older Claude id ranks under its family, as model-table.mjs reads it.
const FAMILY_ID = { fable: 'claude-fable-5-2', opus: 'claude-opus-5-5', sonnet: 'claude-sonnet-5-5', haiku: 'claude-haiku-5-5' };
const LEGACY_RANK = { fable: 4, opus: 3, sonnet: 2, haiku: 1 };
const LEGACY_CLAUDE = /^(?:claude-)?(fable|opus|sonnet|haiku)(?:-\d+(?:[.-]\d+)*)?$/;
function fallbackTable() {
	const MODEL_CATALOG = {};
	for (const [id, [rank, fam]] of Object.entries(FALLBACK_MODELS)) MODEL_CATALOG[id] = { id, rank, family: fam };
	// R8-F8: the [..] and date suffixes come off in any order and any number, as canonicalModelId reads them.
	const bare = (m) => {
		let id = String(m == null ? '' : m).trim().toLowerCase().replace(/^.*\//, '');
		for (let prev = ''; prev !== id;) { prev = id; id = id.replace(/\[[^\]]*\]$/, '').replace(/-\d{8}$/, ''); }
		return id;
	};
	// normalizeEffort as model-table.mjs reads it: sentinels and unknown values are no effort, max and ultracode read as high.
	const normalizeEffort = (effort) => {
		if (effort === undefined || effort === null) return null;
		const e = String(effort).trim().toLowerCase();
		if (!e || e === 'fixed' || e === '-' || e === 'none') return null;
		if (e === 'max' || e === 'ultracode') return 'high';
		return ['low', 'medium', 'high', 'xhigh'].includes(e) ? e : null;
	};
	// grok-4.7 is senior only at xhigh and gemini-4-hydrogen a step-up from medium, as the table ranks them.
	const rank = (model, effort) => {
		const id = bare(model);
		if (!id || id === 'none') return 0;
		const eff = normalizeEffort(effort);
		if (id === 'grok-4.7') return eff === 'xhigh' ? 3 : eff === 'medium' || eff === 'high' ? 2 : 1;
		if (id === 'gemini-4-hydrogen') return eff === 'medium' || eff === 'high' || eff === 'xhigh' ? 2 : 1;
		if (Object.hasOwn(MODEL_CATALOG, id)) return MODEL_CATALOG[id].rank;
		const legacy = LEGACY_CLAUDE.exec(id);
		return legacy ? LEGACY_RANK[legacy[1]] : 0;
	};
	const familyOf = (m) => { const id = bare(m); return Object.hasOwn(MODEL_CATALOG, id) ? MODEL_CATALOG[id].family : LEGACY_CLAUDE.test(id) ? 'anthropic' : null; };
	const generation = (m) => { const g = /-(\d+(?:[.-]\d+)*)$/.exec(bare(m)); return g ? g[1].split(/[.-]/).map(Number) : []; };
	// A model meets a floor when it ranks higher, ranks equal across families, or is the same family at the same or a later generation.
	const meetsFloor = (model, floor, effort) => {
		// A floor is its catalog seat, as model-table.mjs reads it (grok-4.7 as a floor is rank 3, not its no-effort rank 1).
		const floorId = bare(floor);
		const b = Object.hasOwn(MODEL_CATALOG, floorId) ? MODEL_CATALOG[floorId].rank : rank(floor);
		const a = rank(model, effort);
		if (a === 0 || b === 0) return false;
		if (a !== b) return a > b;
		const fa = familyOf(model);
		const fb = familyOf(floor);
		if (fa && fb && fa !== fb) return true;
		const x = generation(model);
		const y = generation(floor);
		for (let i = 0; i < Math.max(x.length, y.length); i++) if ((x[i] ?? 0) !== (y[i] ?? 0)) return (x[i] ?? 0) > (y[i] ?? 0);
		return true;
	};
	const CAPABILITY_TIERS = Object.freeze({
		fast: Object.freeze({
			default: 'claude-haiku-5-5',
			postAnchor: 'claude-sonnet-5-5',
			offload: Object.freeze(['gemini-helium', 'gemini-4-hydrogen']),
			recallHold: 'HOLD [A]',
			models: Object.freeze(['claude-haiku-5-5', 'claude-sonnet-5-5', 'gemini-helium', 'gemini-4-hydrogen', 'gemini-3.8-flash', 'grok-4.6', 'gpt-5.4-mini']),
		}),
		balanced: Object.freeze({
			default: 'gemini-4-neon',
			models: Object.freeze(['gemini-4-neon', 'gemini-pro-orchestrator-neon', 'claude-sonnet-5-5', 'gpt-5.4']),
		}),
		deep: Object.freeze({
			default: 'claude-opus-5-5',
			tier0: true,
			models: Object.freeze(['claude-opus-5-5', 'grok-4.7', 'gpt-5.4', 'gemini-4-argon', 'gemini-pro-orchestrator-argon']),
		}),
		breakthrough: Object.freeze({
			default: 'claude-fable-5-2',
			advisoryOnly: true,
			models: Object.freeze(['claude-fable-5-2', 'gemini-4-carbon', 'gemini-pro-orchestrator']),
		}),
	});
	const resolveCapabilityTier = (tier) => {
		const key = String(tier == null ? '' : tier).trim().toLowerCase();
		return Object.hasOwn(CAPABILITY_TIERS, key) ? CAPABILITY_TIERS[key] : null;
	};
	return { MODEL_CATALOG, CAPABILITY_TIERS, resolveCapabilityTier, rank, meetsFloor, normalizeEffort };
}
let tableCache = null;
function modelTable() {
	if (tableCache) return tableCache;
	try {
		tableCache = require('../kit-tools/model-table.mjs');
	} catch (err) {
		// ERR_REQUIRE_ESM (a Node that cannot require() an ES module) reads as absent too: the 19-model fallback answers.
		const absent = err && (err.code === 'MODULE_NOT_FOUND' || err.code === 'ERR_REQUIRE_ESM') && /model-table\.mjs/.test(String(err.message).split('\n')[0]);
		// A table that is there but broken fails closed; the cause is cut to short ASCII so the refusal stays under 128 bytes.
		if (!absent) throw new Error(`model-table.mjs load failed: ${asciiCap(String((err && err.message) || err).split('\n')[0], 60)}`);
		tableCache = fallbackTable();
	}
	return tableCache;
}

// A model id read whole, so redundant spellings of one model compare equal: control and zero-width marks dropped, the lead path
// (a Bedrock ARN, models/) cut, a [context] suffix, a Vertex @date, a Bedrock region prefix (us.anthropic.) and its -v1:0 and -date
// suffixes dropped, and a bare family name read as its current model. A table key written without claude- reads with it.
function normalizeTier4Id(model) {
	let m = String(model == null ? '' : model).normalize('NFKC').replace(/[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u2028-\u202e\u2060-\u206f\ufeff]/g, '').trim().toLowerCase();
	m = m.slice(m.lastIndexOf('/') + 1).replace(/^(?:[a-z]{2,6}\.)?anthropic\./, '');
	// R8-F8: every suffix comes off until none is left, in any order ([1m] after a date, a date after -v1:0).
	for (let prev = ''; prev !== m;) {
		prev = m;
		m = m.replace(/\[[^\]]*\]$/, '').replace(/@[\w.-]*$/, '').replace(/-v\d+(?::\d+)?$/, '').replace(/:\d+$/, '').replace(/-\d{8}$/, '');
	}
	if (Object.hasOwn(FAMILY_ID, m)) return FAMILY_ID[m];
	const catalog = modelTable().MODEL_CATALOG;
	return !Object.hasOwn(catalog, m) && Object.hasOwn(catalog, `claude-${m}`) ? `claude-${m}` : m;
}
// The tier-4 models (rank 4 in the table): for a plan verifier and the owner's advice only, never a loop seat. Bedrock and Vertex
// spellings of one read as it does (K478).
const isTier4 = (model) => modelTable().rank(normalizeTier4Id(model)) >= 4;
// A deny reason as a PreToolUse answer may carry it: ASCII only and at most 128 bytes (NG #50), so a multibyte id or a long ARN cannot grow it.
const asciiCap = (text, max = 128) => String(text).replace(/[^\x20-\x7e]/g, '?').slice(0, max);
const modelDeny = (text) => deny(asciiCap(text));

// Effort Default = Medium (NG #127): the effort-policy hold. Each role class has the efforts it may run at (the effortPolicy of
// kit.config.json, kept here because this file loads alone from the Claude folder): a routine role runs at medium, a mechanical
// one at low or medium, a security one at high or xhigh, and xhigh needs an Effort-Justification: line of 24+ characters. max
// and ultracode sit above xhigh and are refused for every role. A routine role reaches high only after 2 measured failures at
// medium: rows that worker.mjs (not a brief) writes to <git common>/kit-effort-escalations.jsonl, so a prompt that claims
// failures unlocks nothing. A log that is a link or no plain file is a hook fault, never read as no log.
const EFFORT_LOG = 'kit-effort-escalations.jsonl';
const EFFORT_ROW_MAX = 512;
const EFFORT_LOG_MAX = 1 << 20;
const EFFORT_LADDER = ['low', 'medium', 'high', 'xhigh', 'max'];
const ROLE_CLASS = { builder: 'routine', checker: 'security', orchestrator: 'routine', reviewer: 'security', scanner: 'mechanical', tester: 'routine', 'test-reviewer': 'routine', researcher: 'routine', drafter: 'routine', writer: 'routine' };
const ROLE_ALIAS = { implementer: 'builder', 'test-writer': 'tester', lead: 'orchestrator' };
const EFFORT_CLASSES = { security: ['high', 'xhigh'], mechanical: ['low', 'medium'], routine: ['medium'] };
const ESCALATE_AFTER = 2;
const JUSTIFY_MIN = 24;
// An effort on the ladder (ultracode is max), or null for a value that names none.
const canonEffort = (e) => {
	const v = String(e == null ? '' : e).trim().toLowerCase();
	if (v === 'ultracode') return 'max';
	return EFFORT_LADDER.includes(v) ? v : null;
};
// The effort line in a role file's frontmatter, read as roleModel reads the model line; null when there is none.
function roleEffort(type) {
	const name = String(type).split(':').pop();
	if (!/^[\w.-]+$/.test(name)) return null;
	const home = process.env.KIT_CLAUDE_HOME || process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), '.claude');
	let text;
	try {
		text = fs.readFileSync(path.join(home, 'agents', `${name}.md`), 'utf8');
	} catch {
		return null;
	}
	const front = /^---\r?\n([\s\S]*?)\r?\n---/.exec(text);
	const m = front && /^effort:\s*['"]?([^'"\s]+)['"]?\s*$/m.exec(front[1]);
	return m ? m[1] : null;
}
// A fault in the escalation log itself: answered as a hook fault, never as an empty log.
function effortFault(message) {
	const err = new Error(message);
	err.effortFault = true;
	return err;
}
// R2-F8: when the CI-fix streak last ended, from the ciFix reset rows (a settled green run) of the shared retry ledger
// <git common>/kit-fix-rounds.jsonl; 0 with no ledger. A ledger that is a link, no plain file or unreadable is a fault.
const FIX_LEDGER = 'kit-fix-rounds.jsonl';
function lastCiGreen(common) {
	const file = path.join(common, FIX_LEDGER);
	let text;
	try {
		const st = fs.lstatSync(file);
		if (st.isSymbolicLink() || !st.isFile()) throw effortFault(`${FIX_LEDGER} is a link or not a plain file`);
		text = fs.readFileSync(file, 'utf8');
	} catch (err) {
		if (err && err.effortFault) throw err;
		if (err && err.code === 'ENOENT') return 0;
		throw effortFault(`${FIX_LEDGER} cannot be read (${(err && err.code) || 'error'})`);
	}
	let at = 0;
	for (const line of text.split(/\r?\n/)) {
		let r;
		try { r = JSON.parse(line); } catch { continue; }
		const t = asObj(r) && r.kind === 'reset' && r.logicalId === 'ciFix' ? Date.parse(r.at) : Number.NaN;
		if (t > at) at = t;
	}
	return at;
}
// The distinct runs that failed at medium for a role, from the hook-written rows of the escalation log. A row over 512 bytes,
// one with any byte outside printable ASCII, another role's, one not at medium, and junk are skipped. R2-F8: only failures of
// this line of work count: written after the last green CI reset, on HEAD or a commit HEAD descends from.
function measuredFailures(cwd, role) {
	const common = commonDir(cwd);
	if (common === null) return 0;
	const file = path.join(common, EFFORT_LOG);
	const st = fs.lstatSync(file, { throwIfNoEntry: false });
	if (!st) return 0;
	if (st.isSymbolicLink() || !st.isFile()) throw effortFault(`${EFFORT_LOG} is a link or not a plain file`);
	if (st.size > EFFORT_LOG_MAX) throw effortFault(`${EFFORT_LOG} is over ${EFFORT_LOG_MAX} bytes`);
	const since = lastCiGreen(common);
	const head = gitLine(cwd, ['HEAD']);
	if (head === null) return 0;
	const onLine = new Map();
	const descends = (sha) => {
		if (!onLine.has(sha)) {
			const r = spawnSync('git', ['-C', cwd, '-c', 'core.fsmonitor=false', 'merge-base', '--is-ancestor', sha, head], { timeout: 3000, windowsHide: true, cwd: path.dirname(process.execPath), env: { ...process.env, NoDefaultCurrentDirectoryInExePath: '1' } });
			onLine.set(sha, sha === head || r.status === 0);
		}
		return onLine.get(sha);
	};
	const runs = new Set();
	// latin1 keeps one character per byte, so a non-ASCII byte fails the printable test and a length is a byte count.
	for (const line of fs.readFileSync(file).toString('latin1').split('\n')) {
		if (line === '' || line.length > EFFORT_ROW_MAX || !/^[\x20-\x7e]+$/.test(line)) continue;
		let row;
		try { row = JSON.parse(line); } catch { continue; }
		if (!asObj(row) || row.role !== role || row.effort !== 'medium') continue;
		if (typeof row.runId !== 'string' || row.runId === '' || typeof row.failureClass !== 'string' || row.failureClass === '') continue;
		if (!(Date.parse(row.at) > since) || typeof row.headSha !== 'string' || !/^[0-9a-f]{40}$/.test(row.headSha) || !descends(row.headSha)) continue;
		runs.add(row.runId);
	}
	return runs.size;
}
// The canonical role of a spawn for effort-policy: a typed agent keeps its type; a general agent reads its Role: line
// through roleNamed (catching "Role: the builder") with alias mapping (implementer->builder, test-writer->tester, lead->orchestrator).
// R2-F7: a swarm add under a custom agent name (alice-1) is read by its Role: line too, as a general agent is.
function effortRoleOf(type, prompt, swarmAdd = false) {
	const bare = String(type).split(':').pop().trim().toLowerCase();
	const alias = (r) => (Object.hasOwn(ROLE_ALIAS, r) ? ROLE_ALIAS[r] : r);
	const custom = swarmAdd && !Object.hasOwn(ROLE_CLASS, alias(bare));
	const raw = GENERAL_TYPES.has(bare) || custom ? (roleNamed(prompt, ROLE_WORDS) || roleOf(prompt) || (custom ? bare : '')) : bare;
	return alias(raw);
}
// The effort-policy refusal text of a spawn, or null when its effort is in its class (or it names none, or its role has no class).
// Malformed/blank/unknown efforts and max/ultracode are refused even on role-less spawns. The effort is the call's own
// (any slot, target.options included), else the resolved role file's.
function effortVerdict(cwd, tool, call, type, prompt) {
	const eff = effortOf(tool, call);
	if (eff.malformed) return 'malformed effort field: effort must be a string';
	// R2-F7: a blank slot beside a set one, or two slots that disagree, leave the run's effort to whichever the runtime reads.
	if (eff.blank) return 'blank effort field: name an effort level or leave it out';
	if (eff.distinct.length >= 2) return `conflicting effort fields: ${asciiCap(eff.distinct.slice(0, 2).join(' vs '), 40)}`;
	for (const rawVal of eff.distinct) {
		const ce = canonEffort(rawVal);
		if (ce === null) return `unknown effort ${asciiCap(rawVal, 16)}: use low, medium, high or xhigh`;
		if (ce === 'max') return `effort ${asciiCap(rawVal, 12)} is above xhigh, the ceiling`;
	}
	const role = effortRoleOf(type, prompt, SWARM_SPAWN.has(swarmActOf(tool, call, prompt)));
	const raw = eff.distinct.length ? eff.distinct[0] : (role ? roleEffort(role) : roleEffort(type));
	const e = canonEffort(raw);
	if (raw !== null && raw !== undefined && e === null) return `unknown effort ${asciiCap(raw, 16)}: use low, medium, high or xhigh`;
	if (e === 'max') return `effort ${asciiCap(raw, 12)} is above xhigh, the ceiling`;
	// R2-F7: a spawn of no classed role is routine (medium), so an unnamed role is no way past the policy.
	const cls = Object.hasOwn(ROLE_CLASS, role) ? ROLE_CLASS[role] : 'routine';
	if (e === null) return null;
	const allowed = EFFORT_CLASSES[cls];
	if (allowed.includes(e)) {
		if (cls !== 'security' || e !== 'xhigh') return null;
		const just = lineValue(prompt, 'effort-justification');
		return just !== null && just.length >= JUSTIFY_MIN ? null : `effort xhigh on a ${role} needs an Effort-Justification: line of ${JUSTIFY_MIN}+ characters`;
	}
	if (cls === 'routine' && e === 'high' && measuredFailures(cwd, role) >= ESCALATE_AFTER) return null;
	return `effort ${e} is outside the ${cls} class of a ${role || 'spawn with no role'} (${allowed.join(', ')})${cls === 'routine' ? `; high needs ${ESCALATE_AFTER} measured medium failures` : ''}`;
}

// Every model slot of a call: call.model, call.Model, target.model, modelSelection.model. An empty or null slot never hides a
// non-empty one; the canonical ids are the distinct normalizeTier4Id readings. blank is true when a slot is a string with no
// model in it (empty, spaces or only marks).
const asObj = (v) => (v && typeof v === 'object' && !Array.isArray(v) ? v : null);
const slotValues = (call) => { const t = asObj(call.target); const ms = asObj(call.modelSelection); return [call.model, call.Model, t && t.model, ms && ms.model]; };
// The non-empty model slots as written, read with no table, so the spawn fields (and lifted) never load it.
const rawModels = (call) => slotValues(call).filter((v) => typeof v === 'string' && v.trim() !== '').map((v) => v.trim());
// The models a create_threads call names in its threads (each thread's own slots), for the log rows: a call with no model at
// the top still names the models it starts.
const threadModels = (call) => (Array.isArray(call.threads) ? call.threads.flatMap((t) => { const o = asObj(t); return o ? rawModels(o) : []; }) : []);
function modelSlots(call) {
	const ids = [];
	let blank = false;
	let malformed = false;
	for (const v of slotValues(call)) {
		// A slot that is no string (an array, an object, a number) is no model name: it fails closed, never skipped.
		if (v !== undefined && v !== null && typeof v !== 'string') malformed = true;
		if (typeof v !== 'string') continue;
		const canon = v.trim() === '' ? '' : normalizeTier4Id(v);
		if (canon === '') blank = true; else ids.push(canon);
	}
	return { canon: [...new Set(ids)], blank, malformed };
}

// Every effort alias of a call, across the call, target(.options), modelSelection(.options) and options. Two distinct values
// conflict. The runtime effort a rank reads comes from target.options only when the call has a target or is a delegate_task
// (H22), else from the one value there is; a role file's effort is never read, so no other family borrows it (H21).
const EFFORT_KEYS = ['effort', 'reasoningEffort', 'reasoning_effort', 'thought_level', 'thoughtLevel'];
const effortsIn = (o) => (o ? EFFORT_KEYS.map((k) => o[k]).filter((v) => typeof v === 'string' && v.trim() !== '').map((v) => v.trim().toLowerCase()) : []);
function effortOf(tool, call) {
	const t = asObj(call.target);
	const ms = asObj(call.modelSelection);
	const objs = [call, t, t && asObj(t.options), ms, ms && asObj(ms.options), asObj(call.options)].filter(Boolean);
	let malformed = false;
	let blank = false;
	for (const o of objs) {
		for (const k of EFFORT_KEYS) {
			const v = o[k];
			if (v === undefined || v === null) continue;
			if (typeof v !== 'string') malformed = true;
			else if (v.trim() === '') blank = true;
		}
	}
	const distinct = [...new Set(objs.flatMap(effortsIn))];
	const viaTarget = t !== null || /delegate_task$/.test(String(tool));
	return { distinct, runtime: viaTarget ? effortsIn(t && asObj(t.options))[0] || null : distinct[0] || null, malformed, blank };
}

// A role's seat above its role file's model: a builder or tester may run one rank up (rw+1); a reviewer, checker or orchestrator
// may run on any rank up to 3; every other role stays at its role file's rank.
const STEP_UP = new Set(['builder', 'tester']);
const FLOOR = new Set(['reviewer', 'checker', 'orchestrator']);
// A spawn that is a plan verifier: its type, or a general agent's Role: line. The call carries no flag of its own that lifts the
// tier: the model catalog's advisoryOnly marks a model, and a caller cannot mark itself.
const isVerifier = (type, prompt) => {
	const bare = String(type).split(':').pop().toLowerCase();
	// A typed agent (a builder, a tester) is what its type says; only a general agent is read by its Role: line.
	return bare === 'plan-verifier' || (GENERAL_TYPES.has(bare) && roleOf(prompt) === 'plan-verifier');
};
// The refusal text for a tier-4 model on a spawn that is no plan verifier; null when the spawn is allowed.
function tierWhy(type, prompt, call, model, want) {
	const used = model || want;
	if (!used || !isTier4(used) || isVerifier(type, prompt)) return null;
	return `${asciiCap(used, 48)} is a tier-4 model, for plan verification and the owner's advice only: a ${asciiCap(String(type).split(':').pop() || 'general', 24)} spawn runs on a lower tier`;
}

// Banned non-existent Claude 5.6 ids (prefixed or bare) and Opus/Carbon bans in recall* roles.
const BANNED_CLAUDE_56_RE = /^(?:claude-[a-z0-9-]+-5-6|(?:opus|sonnet|haiku|fable)-5-6)$/i;
const RECALL_ROLE_RE = /^recall/i;
function bannedModelWhy(type, prompt, canonIds) {
	const bareRole = String(type || '').split(':').pop().trim().toLowerCase();
	const isRecall = RECALL_ROLE_RE.test(bareRole) || (GENERAL_TYPES.has(bareRole) && RECALL_ROLE_RE.test(roleOf(prompt)));
	for (const id of canonIds) {
		if (BANNED_CLAUDE_56_RE.test(id)) {
			return `banned model: ${asciiCap(id, 48)} is not a valid Claude model`;
		}
		if (isRecall && (/^claude-opus(?:-|$)/i.test(id) || id === 'gemini-4-carbon' || id === 'gemini-pro-orchestrator')) {
			return `banned model for recall*: ${asciiCap(id, 48)} is disallowed in recall*`;
		}
	}
	return null;
}

// The model verdict of one call: the log reasons (whys) and the refusal text, a deny only under the agent-model hold's enforce
// mode (the caller decides). It reads every model and effort slot, so a decoy slot never hides the real one. Conflicting model
// slots, conflicting effort slots and a blank model fail closed; a tier-4 id, a model below the role file's floor and a model
// over the role's cap are refused. A role file's model that the table cannot rank keeps the older family rule.
function modelVerdict(tool, call, type, prompt, want) {
	const slots = modelSlots(call);
	const eff = effortOf(tool, call);
	const whys = [];
	let text = null;
	let hardDeny = null;
	const flag = (why, say) => { whys.push(asciiCap(why, 200)); text = text || say || why; };
	const banned = bannedModelWhy(type, prompt, slots.canon);
	if (banned) { flag(banned, banned); hardDeny = banned; }
	if (slots.canon.length >= 2) flag(`conflicting model fields: ${slots.canon.join(' vs ')}`, `conflicting model fields: ${slots.canon.slice(0, 2).join(' vs ')}`);
	if (slots.blank && slots.canon.length === 0) flag('blank model field', 'blank model field: name a model or leave it out');
	if (slots.malformed) flag('malformed model field', 'malformed model field: a model is one string');
	if (eff.distinct.length >= 2) flag(`conflicting effort fields: ${eff.distinct.join(' vs ')}`, `conflicting effort fields: ${eff.distinct.slice(0, 2).join(' vs ')}`);
	const wanted = want === undefined ? null : want;
	for (const id of slots.canon.length ? slots.canon : [null]) {
		const tier = tierWhy(type, prompt, call, id, wanted);
		if (tier) { flag(tier); break; }
	}
	if (want === undefined) whys.push(type ? `no role file for ${type}` : 'no subagent_type named');
	else if (want !== null && slots.canon.length) {
		const table = modelTable();
		const role = String(type).split(':').pop().trim().toLowerCase();
		// The role file's seat is its catalog seat, as meetsFloor reads a floor (grok-4.7 is 3, not its no-effort 1).
		const wantId = normalizeTier4Id(want);
		const rw = Object.hasOwn(table.MODEL_CATALOG, wantId) ? table.MODEL_CATALOG[wantId].rank : table.rank(want);
		const cap = STEP_UP.has(role) ? rw + 1 : FLOOR.has(role) ? 3 : rw;
		for (const id of slots.canon) {
			const r = table.rank(id, eff.runtime);
			if (r === 0 || rw === 0) {
				// An id or a role file the table cannot rank keeps the older family rule.
				if (family(id) !== family(want)) { flag(`the call names ${id}, the role file ${type} names ${want}`, `a role runs on its own model family: the call names ${asciiCap(id, 40)}, the role file names ${asciiCap(want, 24)}`); break; }
			} else if (!table.meetsFloor(id, want, eff.runtime)) {
				flag(`the call names ${id}, below the floor of role file ${type} (${want})`, `below the role floor: the call names ${asciiCap(id, 40)}, the role file names ${asciiCap(want, 24)}`);
				break;
			} else if (r > cap) {
				flag(`the call names ${id} (rank ${r}), over the cap ${cap} of role ${type} (${want})`, `over the role cap: the call names ${asciiCap(id, 40)}, the role file names ${asciiCap(want, 24)}`);
				break;
			}
		}
	}
	// An id the table cannot rank (a -latest or :thinking spelling of a tier-4 model, a preview or a numbered build) fails closed on
	// every spawn: with no role file, or one with no model line, nothing above reads it, and a same-family spelling passes the family rule.
	if (slots.canon.length) {
		const known = modelTable();
		for (const id of slots.canon) {
			if (known.rank(id) === 0) { flag(`unranked model ${id}`, `unranked model: ${asciiCap(id, 60)} is no model the table ranks`); break; }
		}
	}
	return { whys, text, hardDeny };
}

// K549: a create_threads call names each thread's model in threads[i].target.model and its effort in target.options, so each thread
// is judged as a call of its own. The thread's own fields win over the call's, except that the model-bearing objects (target,
// modelSelection, options) are merged, so a model at the top and another in a thread are two slots that conflict. A threads
// value that is no list, or an element that is no object, fails closed.
const isThreadsCall = (tool, call) => /(?:^|_)create_threads$/.test(String(tool)) || Object.hasOwn(call, 'threads');
function threadsVerdict(tool, call, cwd = process.cwd()) {
	const whys = [];
	let text = null;
	let hardDeny = null;
	let hookFault = null;
	const flag = (why, say) => { whys.push(asciiCap(why, 200)); text = text || say || why; };
	if (!Array.isArray(call.threads)) { flag('malformed threads', 'malformed threads: threads is one list of thread objects'); return { whys, text, hardDeny, hookFault }; }
	const base = { ...call };
	delete base.threads;
	call.threads.forEach((thread, i) => {
		const n = i + 1;
		if (!asObj(thread)) { flag(`malformed thread ${n}`, `malformed thread ${n}: a thread is one object`); return; }
		// The thread's own model or effort would overwrite the call's in the merge below, so a top value that differs from
		// the thread's is a conflict read before the merge hides it.
		const topModels = modelSlots(base).canon;
		const ownModels = modelSlots(thread).canon;
		const models = [...new Set([...topModels, ...ownModels])];
		if (topModels.length && ownModels.length && models.length >= 2) flag(`thread ${n}: conflicting model fields: ${models.join(' vs ')}`, `thread ${n}: conflicting model fields: ${models.slice(0, 2).join(' vs ')}`);
		const topEfforts = effortOf(tool, base).distinct;
		const ownEfforts = effortOf(tool, thread).distinct;
		const efforts = [...new Set([...topEfforts, ...ownEfforts])];
		if (topEfforts.length && ownEfforts.length && efforts.length >= 2) flag(`thread ${n}: conflicting effort fields: ${efforts.join(' vs ')}`, `thread ${n}: conflicting effort fields: ${efforts.slice(0, 2).join(' vs ')}`);
		const merged = { ...base, ...thread };
		for (const key of ['target', 'modelSelection', 'options']) {
			const own = asObj(thread[key]);
			const top = asObj(base[key]);
			if (own || top) merged[key] = { ...(top || {}), ...(own || {}) };
			const ownOptions = own && asObj(own.options);
			const topOptions = top && asObj(top.options);
			if (key !== 'options' && (ownOptions || topOptions)) merged[key].options = { ...(topOptions || {}), ...(ownOptions || {}) };
		}
		const f = fieldsOf(tool, merged);
		const own = thread.prompt ?? thread.Prompt ?? thread.task ?? thread.brief ?? thread.message;
		const prompt = own == null ? f.prompt : String(own);
		const verdict = modelVerdict(tool, merged, f.type, prompt, roleModel(f.type));
		for (const why of verdict.whys) whys.push(asciiCap(`thread ${n}: ${why}`, 200));
		if (verdict.hardDeny) hardDeny = hardDeny || `thread ${n}: ${verdict.hardDeny}`;
		if (verdict.text) text = text || `thread ${n}: ${verdict.text}`;
		const tModels = modelSlots(merged).canon;
		const tFiles = Array.isArray(merged.files) ? merged.files.filter((x) => typeof x === 'string') : [];
		const tEff = seatEffortOf(tool, merged);
		const tBareType = String(f.type || '').split(':').pop().trim().toLowerCase();
		const tRole = GENERAL_TYPES.has(tBareType) ? (roleOf(prompt) || tBareType) : tBareType;
		const tExtra = [lineValue(prompt, 'role'), merged.Role, merged.role, merged.name].filter(Boolean).join(' ');
		for (const tid of tModels) {
			if (/^claude-/i.test(tid)) continue;
			const lic = evaluateSeatLicence({ cwd, role: tRole, extraText: tExtra, prompt, model: tid, effort: tEff, files: tFiles });
			if (!lic.ok) {
				if (lic.hookFault) {
					const msg = asciiCap(`thread ${n}: ${lic.reason || 'seatLicence latch fault'}`, 200);
					whys.push(msg);
					hookFault = hookFault || msg;
				} else if (lic.code === 'TIER2_OFFLOAD_EXEMPT') {
					const msg = asciiCap(`thread ${n}: ${lic.reason}`, 200);
					whys.push(msg);
					hardDeny = hardDeny || `thread ${n}: ${lic.reason}`;
				} else if (lic.reason && (lic.code !== 'UNLICENSED_SEAT' || tFiles.some((fp) => Boolean(guardOf(String(fp).replace(/\\/g, '/').replace(/^(\.\/)+/, '')))))) {
					whys.push(asciiCap(`thread ${n}: ${lic.reason}`, 200));
					text = text || `thread ${n}: ${lic.reason}`;
				}
			}
		}
	});
	return { whys, text, hardDeny, hookFault };
}

// Effort-policy check per thread for create_threads calls: merges top-level options into each thread as threadsVerdict does.
function threadsEffortVerdict(cwd, tool, call) {
	if (!Array.isArray(call.threads)) return null;
	const base = { ...call };
	delete base.threads;
	for (let i = 0; i < call.threads.length; i++) {
		const thread = call.threads[i];
		if (!asObj(thread)) continue;
		const merged = { ...base, ...thread };
		for (const key of ['target', 'modelSelection', 'options']) {
			const own = asObj(thread[key]);
			const top = asObj(base[key]);
			if (own || top) merged[key] = { ...(top || {}), ...(own || {}) };
			const ownOptions = own && asObj(own.options);
			const topOptions = top && asObj(top.options);
			if (key !== 'options' && (ownOptions || topOptions)) merged[key].options = { ...(topOptions || {}), ...(ownOptions || {}) };
		}
		const f = fieldsOf(tool, merged);
		const own = thread.prompt ?? thread.Prompt ?? thread.task ?? thread.brief ?? thread.message;
		const prompt = own == null ? f.prompt : String(own);
		const why = effortVerdict(cwd, tool, merged, f.type, prompt);
		if (why) return `thread ${i + 1}: ${why}`;
	}
	return null;
}

// The swarm action of a call, read one way for the depth rule and for swarmCheck so the two never disagree.
const swarmActionOf = (call) => String(call._kitSwarmAction || call.action || '').trim().toLowerCase();

// The subagent depth of a call: how many "subagents" folders its transcript path sits under. The lead's own session is 0, a
// subagent 1, a subagent started by a subagent 2.
function depthOf(input) {
	const t = input && input.transcript_path ? posixPath(input.transcript_path) : '';
	return t.split('/').filter((s) => s === 'subagents').length;
}

// Gate-runner authority (rule: a checker started by the gate runner). A brief carrying Gate-Runner-Token is authorized only by
// <common>/kit-gate-runner.json: its hmac (HMAC-SHA256 of runId|session|head|expiresAt under KIT_GATE_RUNNER_SECRET) verifies, its
// runId is the token, and its session and head are this call's and not expired. Returns { present, ok, why }.
function gateRunnerAuthorized(cwd, prompt, sessionId) {
	const token = lineValue(prompt, 'gate-runner-token');
	if (token === null) return { present: false, ok: false };
	const refuse = (why) => ({ present: true, ok: false, why });
	const secret = process.env.KIT_GATE_RUNNER_SECRET || '';
	if (secret === '') return refuse('a Gate-Runner-Token needs KIT_GATE_RUNNER_SECRET, which is not set');
	const common = commonDir(cwd);
	if (common === null) return refuse('git cannot read the common folder, so the gate-runner file is not read');
	let doc;
	try {
		doc = readLockJson(path.join(common, 'kit-gate-runner.json'));
	} catch (err) {
		return refuse(`kit-gate-runner.json cannot be read: ${err.message}`);
	}
	if (!doc || typeof doc !== 'object' || typeof doc.runId !== 'string' || typeof doc.session !== 'string' || typeof doc.head !== 'string' || typeof doc.expiresAt !== 'string' || typeof doc.hmac !== 'string') return refuse('there is no valid kit-gate-runner.json for this token');
	const want = require('crypto').createHmac('sha256', secret).update([doc.runId, doc.session, doc.head, doc.expiresAt].join('|'), 'utf8').digest('hex');
	const same = /^[0-9a-f]{64}$/.test(doc.hmac) && require('crypto').timingSafeEqual(Buffer.from(doc.hmac, 'hex'), Buffer.from(want, 'hex'));
	if (!same) return refuse('kit-gate-runner.json does not carry a valid hmac');
	if (doc.runId !== token) return refuse('the Gate-Runner-Token is not the run id of kit-gate-runner.json');
	if (!(Date.parse(doc.expiresAt) > Date.now())) return refuse('kit-gate-runner.json has expired');
	if (String(sessionId || '') === '' || doc.session !== String(sessionId)) return refuse('kit-gate-runner.json is for another session');
	const head = gitLine(cwd, ['HEAD']);
	if (head === null || head === '' || doc.head !== head) return refuse('kit-gate-runner.json is for another HEAD');
	return { present: true, ok: true };
}

// The units a plan row says must close first: the ids after "after" in its Runs cell, or the previous row when it runs alone.
function predecessorsOf(text, unit) {
	const lines = String(text).replace(/\r\n/g, '\n').split('\n');
	const at = lines.findIndex((l) => /^## Units\b/.test(l));
	let head = null;
	let prev = null;
	for (const l of at < 0 ? [] : lines.slice(at + 1)) {
		if (/^#{1,6} /.test(l)) break;
		if (!/^\s*\|/.test(l)) { if (head) break; continue; }
		const cells = l.trim().split(/(?<!\\)\|/).slice(1, -1).map((c) => c.trim());
		if (!head) { head = cells.map((c) => c.toLowerCase()); continue; }
		if (cells.every((c) => /^:?-+:?$/.test(c))) continue;
		const id = (cells[head.findIndex((h) => h.startsWith('id'))] || '').replace(/[*_`]/g, '').trim().toUpperCase();
		if (id === unit) {
			const runs = cells[head.findIndex((h) => h.startsWith('runs'))] || '';
			const after = /\bafter\s+([^|]*)/i.exec(runs);
			if (after) return idsOf(after[1]);
			return /\balone\b/i.test(runs) && prev ? [prev] : [];
		}
		prev = id;
	}
	return null;
}

// SPOF-05 rollback latch in <common>/spof05-degraded-seats-rollback.json: absent or { active: false } is off; active,
// corrupt, non-ASCII or >4KB is on; symlink or non-file is a hook fault.
function spof05Latch(common) {
	const file = path.join(common, 'spof05-degraded-seats-rollback.json');
	let st;
	try { st = fs.lstatSync(file); } catch (err) { return err && err.code === 'ENOENT' ? { on: false } : { fault: `spof05 latch unreadable (${(err && err.code) || 'error'})` }; }
	if (st.isSymbolicLink() || !st.isFile()) return { fault: 'spof05-degraded-seats-rollback.json is a link or not a plain file' };
	if (st.size > 4096) return { on: true };
	try {
		const buf = fs.readFileSync(file);
		if (!buf.every((b) => (b >= 0x20 && b <= 0x7e) || b === 0x09 || b === 0x0a || b === 0x0d)) return { on: true };
		const doc = JSON.parse(buf.toString('ascii'));
		return { on: !(asObj(doc) && doc.active === false) };
	} catch { return { on: true }; }
}

// SPOF-05 real live pool: read from <common>/kit-live-pool.json (plain file) only, via model-table resolvePool for a
// providers list. Never fabricated from planLock seats.
function readRealLivePool(common) {
	const poolDoc = readLockJson(path.join(common, 'kit-live-pool.json'));
	const tbl = modelTable();
	if (poolDoc !== null) {
		if (!asObj(poolDoc)) throw new Error('kit-live-pool.json is not an object');
		if (Array.isArray(poolDoc.providers) && typeof tbl.resolvePool === 'function') return tbl.resolvePool(poolDoc);
		if (asObj(poolDoc.tier4ModelsByFamily) && asObj(poolDoc.tier3ModelsByFamily)) return poolDoc;
		throw new Error('kit-live-pool.json is malformed');
	}
	// R2-F5: no <common>/kit-live-pool.json is no live pool; the working tree's kit.config.json is a branch's to write.
	return null;
}

// SPOF-05 A20: why a degraded plan lock is not yet backed, or null. It needs <common>/kit-outage-receipt.json, a
// kit-outage-receipt/v1 that verifies under this repo's red-run.key for the live plan against the real livePool.
function outageWhy(contracts, cwd, common, top, live, livePool) {
	const head = 'degraded lock needs verified outage receipt';
	let receipt;
	try {
		receipt = readLockJson(path.join(common, 'kit-outage-receipt.json'));
	} catch {
		return `${head}: receipt unreadable`;
	}
	if (receipt === null) return `${head}: none`;
	const key = contracts.readRedRunKey([top, cwd]);
	if (key === null) return `${head}: no red-run.key`;
	const v = contracts.verifyOutageReceipt(receipt, { key, repoRoot: top, planSha256: live, now: Date.now(), livePool });
	return v.ok ? null : `${head}: ${asciiCap(v.errors[0], 56)}`;
}

// Door 1 (PREFLIGHT_LOCK) and the unit close gate, for a builder, tester or writer spawn under an active batch plan (a kit-gate-lock.json
// naming a plan). Door 1: <common>/kit-plan-lock.json and kit-preflight-lock.json both name the live plan (CRLF-normalized sha256),
// pass their contracts, and carry a baseSha that is an ancestor of HEAD (or the same patch rebased). Unit N: a builder or tester for a
// unit that runs after another is held until `flow-check next <that unit> --order --build-base <startedCommit>` passes. Fail-closed.
function lockGate(cwd, type, prompt, role) {
	let common = null;
	try {
		common = commonDir(cwd);
		if (common === null) return null;
		const lock = readLockJson(path.join(common, 'kit-gate-lock.json'));
		if (!lock || typeof lock !== 'object' || typeof lock.plan !== 'string' || lock.plan === '' || lock.plan === 'none') return null;
		const top = gitLine(cwd, ['--show-toplevel']);
		if (top === null) throw new Error('git cannot read the top folder');
		const planFile = path.resolve(top, lock.plan);
		const text = fs.readFileSync(planFile, 'utf8');
		const live = sha256(text.replace(/\r\n/g, '\n'));
		const contracts = kitTool('contracts.mjs');
		const need = (why) => deny(asciiCap(`a ${role} spawn is held: ${why}`));
		let planLock;
		let pre;
		try { planLock = readLockJson(path.join(common, 'kit-plan-lock.json')); } catch (err) { return need(`kit-plan-lock.json cannot be read (${err.message})`); }
		try { pre = readLockJson(path.join(common, 'kit-preflight-lock.json')); } catch (err) { return need(`kit-preflight-lock.json cannot be read (${err.message})`); }
		if (planLock === null) return need('there is no kit-plan-lock.json: run the Stage 0 plan lock first');
		if (pre === null) return need('there is no kit-preflight-lock.json: run plan-check --preflight first');
		let planOpts;
		// SPOF-05 A20: a plan lock that says degradedDeliberation is taken only with spof05 latch off, a real livePool, and a signed outage receipt for the live plan.
		if (planLock.degradedDeliberation === true) {
			const latch = spof05Latch(common);
			if (latch.fault) throw new Error(latch.fault);
			if (latch.on) return need('spof05 rollback latch is active; degraded outage lock refused');
			const livePool = readRealLivePool(common);
			const outage = outageWhy(contracts, cwd, common, top, live, livePool);
			if (outage) return need(outage);
			planOpts = { livePool };
		}
		const pl = contracts.validatePlanLockReceipt(planLock, planOpts);
		if (!pl.ok) return need(`kit-plan-lock.json is not a valid receipt: ${pl.errors.join('; ')}`);
		if (planLock.planSha256 !== live) return need('kit-plan-lock.json names another version of the plan than the live one');
		if (!contracts.shaIsAncestor(cwd, planLock.baseSha)) return need('the plan lock baseSha is no ancestor of HEAD');
		const pf = contracts.validatePreflightReceipt(pre, { cwd, planSha256: live });
		if (!pf.ok) return need(`kit-preflight-lock.json is not valid: ${pf.errors.join('; ')}`);
		if (role === 'writer') return null;
		const unit = unitsOf(prompt)[0];
		if (!unit) return need('the brief has no Unit: line, so the plan cannot say which units must close first');
		const preds = predecessorsOf(text, unit);
		if (preds === null) return need(`unit ${unit} is not a row of the locked plan's Units table`);
		for (const pred of preds) {
			if (typeof lock.startedCommit !== 'string' || !/^[0-9a-f]{40}$/.test(lock.startedCommit)) return need('kit-gate-lock.json has no startedCommit to re-run the close checks from');
			const flow = path.join(__dirname, '..', 'kit-tools', 'flow-check.mjs');
			const r = spawnSync(process.execPath, [flow, 'next', pred, '--order', '--build-base', lock.startedCommit], { cwd, encoding: 'utf8', timeout: 110000, windowsHide: true });
			if (r.status !== 0) return need(`${unit} follows ${pred}, and flow-check next ${pred} does not pass: ${`${r.stderr || ''}${r.stdout || ''}`.trim().split('\n').slice(0, 3).join(' | ').slice(0, 400)}`);
		}
		return null;
	} catch (err) {
		return hookError(cwd, common, err);
	}
}

// The spend breaker for a spawn that every other gate let through: 20 spawns per HEAD, 64 per run, $35 per run, from event-log.mjs. A
// swarm add of n agents counts n. A breaker that cannot run lets the call through and logs a row (the cap is a brake, not a lock).
function spendGate(cwd, input, count) {
	try {
		const common = commonDir(cwd);
		if (common === null) return null;
		const head = gitLine(cwd, ['HEAD']) || 'unknown';
		// Only the lead's spawn sets the run: a child carries its own session id, and a new run would wipe the spawn count and dollars.
		// An own key set to undefined (an in-process caller that spread a lead's absent id) is no id; an empty string still is.
		const named = (k) => Object.hasOwn(input, k) && input[k] !== undefined;
		const lead = !input.agent_id && !input.agentId && !named('agent_id') && !named('agentId') && depthOf(input) === 0;
		const r = kitTool('event-log.mjs').recordSpawn(common, { head, usd: 0, source: 'sub', _kitSwarmCount: count, run: lead ? String(input.session_id || '') || undefined : undefined });
		return r && r.ok === false ? deny(`spawn limit: ${r.reason}; the owner's yes lifts it`) : null;
	} catch (err) {
		openRow(cwd, `the spend breaker could not run: ${String((err && err.message) || err)}`);
		return null;
	}
}

// The seats a role may hold at once (3 test-reviewers, 2 checkers, 1 e40), and the role a spawn leases for.
const LEASE_ROLES = new Set(['test-reviewer', 'checker', 'e40']);
function leaseRoleOf(type, prompt) {
	const bare = String(type).split(':').pop().trim().toLowerCase();
	if (!GENERAL_TYPES.has(bare)) return bare || 'general';
	return roleOf(prompt) || 'general';
}
// A spawn that runs beside the lead: invoke_subagent, a call run in the background or in async mode, or a delegate_task that does not wait.
function isConcurrent(tool, call) {
	if (tool === 'invoke_subagent' || call.run_in_background === true || call.mode === 'async') return true;
	return /delegate_task$/.test(String(tool)) && call.mode !== 'wait';
}

// A concurrent spawn takes a lease slot and logs a row to kit-events.jsonl, both under kit-events.lock (event-log.mjs). Under the
// warm-agents hold's enforce mode a role at its cap (3 test-reviewers, 2 checkers, 1 e40) is refused, fail-closed. Any other
// error lets the call through and logs it, as the warm hold does.
function leaseAndEvent(cwd, input, type, prompt, call, swarmSpawn = false) {
	if (!swarmSpawn && !isConcurrent(input.tool_name, call)) return null;
	let enforce = false;
	let role = null;
	let common = null;
	try {
		role = leaseRoleOf(type, prompt);
		enforce = holdMode('warm-agents').mode === 'enforce';
		common = commonDir(cwd);
		if (common === null) return null;
		const unit = unitsOf(prompt)[0] || '';
		const events = kitTool('event-log.mjs');
		if (LEASE_ROLES.has(role)) {
			const got = events.acquireSlot(common, { id: `${role}-${require('crypto').randomBytes(4).toString('hex')}`, role, unit, session: String(input.session_id || '') });
			if (got.ok === false) {
				if (enforce) return deny(`${role} limit: ${got.reason}; wait for one to finish`);
				logRow(cwd, { type, model: rawModels(call)[0] || null, want: null, why: `warm-agents would hold: ${role} limit: ${got.reason}` }, { mode: 'log' });
				return null;
			}
			return null;
		}
		events.appendEvent(common, { kind: 'spawn', at: new Date().toISOString(), unit: unit.slice(0, 32), role: role.slice(0, 32), msg: `${input.tool_name} concurrent`.slice(0, 160) });
		return null;
	} catch (err) {
		openRow(cwd, `leaseAndEvent failed: ${String((err && err.message) || err)}`);
		// A seat-capped role under the warm-agents hold's enforce mode is refused when its slot cannot be checked (fail-closed).
		if (enforce && role !== null && LEASE_ROLES.has(role)) return hookError(cwd, common, err);
		return null;
	}
}

// The agents swarm tool: add starts agents (the spend breaker counts each one), model switches one agent's model (the same tier and
// role rules a spawn meets), and status, models, title and kill start nothing and pass.
const SWARM_PASS = new Set(['status', 'models', 'title', 'kill']);
const SWARM_SPAWN = new Set(['add', 'fork']);
// The role a call's role field names, as the adapter maps it; a name it does not map stands as given.
const ROLE_NAMES = { implementation: 'builder', test: 'tester', review: 'reviewer', research: 'researcher', general: 'general' };

// The fields of a spawn call, read one way by check(), lifted() and the swarm model switch: the type (subagent_type; else an
// invoke_subagent's TypeName, or its Role when TypeName is a general one; else the role field; else a swarm agent's name), the
// model, and the prompt (prompt, Prompt, task or brief).
function fieldsOf(tool, call) {
	const text = (v) => (typeof v === 'string' && v.trim() !== '' ? v.trim() : '');
	let type = text(call.subagent_type);
	if (!type && String(tool).toLowerCase() === 'invoke_subagent') {
		const named = text(call.TypeName);
		type = named && !GENERAL_TYPES.has(named.toLowerCase()) ? named : (text(call.Role) || named);
	}
	if (!type) {
		const role = (text(call.role) || text(call.target && call.target.role)).toLowerCase();
		if (role) type = ROLE_NAMES[role] || role;
	}
	if (!type && tool === 'swarm') type = text(call.name).replace(/-\d+$/, '').toLowerCase();
	const model = rawModels(call)[0] || null;
	const raw = call.prompt ?? call.Prompt ?? call.task ?? call.brief ?? (CROSS_SESSION_TOOLS.has(String(tool || '')) ? call.message : undefined);
	return { type, model, prompt: raw == null ? '' : String(raw) };
}

// The swarm action of a call whose tool is the swarm tool or that the adapter tagged with _kitSwarmAction; '' for any other call.
// A swarm call with no action is an add, as the adapter reads it.
// A call that only carries the adapter's tag (it is not the swarm tool) takes the read-only or model early return only when it has
// no brief to run: a caller can write _kitSwarmAction into any spawn call, and a spawn with a prompt is a spawn whatever it says.
function swarmActOf(tool, call, prompt = '') {
	const act = tool === 'swarm' || call._kitSwarmAction ? swarmActionOf(call) || 'add' : '';
	if (act === '' || tool === 'swarm' || SWARM_SPAWN.has(act) || String(prompt).trim() === '') return act;
	return '';
}

// A swarm model switch is read as the role's spawn: the tier rule and the role-family rule, under the agent-model hold's enforce
// mode. It starts no agent, so no spawn gate or counter runs.
function swarmModel(f, call, cwd = process.cwd()) {
	const want = roleModel(f.type);
	const enforce = holdMode('agent-model').mode === 'enforce';
	// The seat licence binds a swarm model switch as it binds a spawn; a latch fault or Tier-2 offload exemption refuses whatever the hold mode.
	if (f.model && !/^claude-/i.test(normalizeTier4Id(f.model))) {
		const seatExtra = [lineValue(f.prompt, 'role'), call.Role, call.role, call.name].filter(Boolean).join(' ');
		const lic = evaluateSeatLicence({ cwd, role: f.type, extraText: seatExtra, prompt: f.prompt, model: f.model, effort: seatEffortOf('swarm', call) });
		if (!lic.ok && lic.hookFault) return hookError(cwd, null, new Error(lic.reason || 'seatLicence latch fault'));
		if (!lic.ok && lic.code === 'TIER2_OFFLOAD_EXEMPT') return modelDeny(lic.reason);
		if (!lic.ok && enforce && lic.reason && lic.code !== 'UNLICENSED_SEAT') return modelDeny(lic.reason);
	}
	if (!enforce) return null;
	const verdict = modelVerdict('swarm', call, f.type, f.prompt, want);
	return verdict.text ? modelDeny(verdict.text) : null;
}

// The effort a seat licence is read at: effortOf's runtime value (call.effort and target.options alike), else medium.
function seatEffortOf(tool, call) {
	try {
		const e = effortOf(tool, call);
		return String(e.runtime || e.distinct[0] || 'medium');
	} catch {
		return 'medium';
	}
}

// The hook's answer for one Agent call: a deny when the hold reads enforce and the model is of another family, else nothing.
// An error anywhere in it on a checker spawn refuses with "hook error: lead review" (fail-closed, one kit-guard-open.log row);
// on any other spawn the call passes and a row says it passed unchecked (fail-open).
function check(input) {
	let refuse = null;
	let cwd = process.cwd();
	let checkerSpawn = false;
	let closed = null;
	// The high-tier hold whose gate ran last: a throw no gate caught is answered as that hold. Every spawn and SendMessage passes
	// the lead-state gate first, so before any other gate runs the answer is lead-state's.
	let gate = 'lead-state';
	const pending = { row: null };
	try {
		cwd = String((input && input.cwd) || process.cwd());
		const call = input && input.tool_input && typeof input.tool_input === 'object' ? input.tool_input : {};
		const tool = input && input.tool_name;
		const fields = fieldsOf(tool, call);
		const type = fields.type;
		const model = fields.model;
		const logModel = model || threadModels(call)[0] || null;
		// The swarm tool (or a call the adapter tagged with a swarm action): status, models, title and kill start nothing and pass; a
		// model switch meets the tier and role-family rules and nothing else; add and fork start agents and meet every spawn gate.
		const swarmAct = swarmActOf(tool, call, fields.prompt);
		if (SWARM_PASS.has(swarmAct)) return null;
		if (swarmAct === 'model') {
			gate = 'agent-model';
			return swarmModel(fields, call, cwd);
		}
		const swarmSpawn = SWARM_SPAWN.has(swarmAct);
		const spawnTool = !!input && (isSpawnTool(tool) || swarmSpawn);
		// A subagent started by a subagent (a transcript two "subagents" folders down) is refused: depth 1 may start one, depth 2 may not.
		if (spawnTool && depthOf(input) >= 2) return deny('a subagent started by a subagent may not start another: the lead starts every agent');
		// K374 (U6) runs first, so every spawn form gets the same refusal whatever the other gates would say.
		if (spawnTool || (input && input.tool_name === 'SendMessage')) {
			gate = 'lead-state';
			const lead = leadGate(cwd, input, type);
			if (lead) return lead;
		}
		if (input && input.tool_name === 'SendMessage') {
			gate = 'sweep-lock';
			return sweepMessage(cwd, input) || warmMessage(cwd, input);
		}
		const prompt = fields.prompt;
		// #181 Memory Canary + #176 C2 Owner Intent fail-closed Tier-0 guard on spawns when canary/intent files exist or are required.
		let memRole = 'general';
		if (spawnTool) {
			const bareTypeForMem = String(type || '').split(':').pop().trim().toLowerCase();
			memRole = GENERAL_TYPES.has(bareTypeForMem) ? (roleOf(prompt) || 'general') : (bareTypeForMem || 'general');
			const memGuard = verifySpawnMemoryGuards(cwd, {
				role: memRole,
				requireCanary: Boolean(call.requireMemoryGuards === true),
				requireIntent: Boolean(call.requireMemoryGuards === true),
			});
			if (!memGuard.ok) {
				if (memGuard.hookFault) return hookError(cwd, null, new Error(`memory guard fault: ${memGuard.code || memGuard.reason}`));
				return deny(asciiCap(`memory guard refused: ${memGuard.code || memGuard.reason || 'denied'}`));
			}
		}
		// K399 (U20) runs before the other gates, so a refused review or check starts no later gate's log row.
		if (spawnTool) {
			gate = 'sweep-lock';
			const sweep = sweepGate(cwd, input, type, prompt, pending);
			if (sweep) return sweep;
		}
		// A brief that carries a Gate-Runner-Token is authorized by the signed gate-runner file or refused outright, before any round
		// is counted. The refusal is no hold's: it stands whatever the hold modes read.
		let runner = { present: false, ok: false };
		try {
			runner = gateRunnerAuthorized(cwd, prompt, input && input.session_id);
		} catch (err) {
			return hookError(cwd, null, err);
		}
		if (runner.present && !runner.ok) return deny(`the Gate-Runner-Token is refused: ${runner.why}`);
		checkerSpawn = isChecker(type, prompt);
		// The closeout check (K369) runs before any log write below, so a log that cannot be written does not let a tester or
		// writer through in closeout. It comes first in precedence: a checker in closeout is refused, a tester or writer names
		// a ticket in the closeout list, and the same spawn gets the same refusal on every try, even past the round cap.
		gate = 'closeout-spawn';
		closed = closeoutGate(cwd, type, prompt, model);
		const want = roleModel(type);
		const hold = holdMode('agent-model');
		const whys = [];
		// Every spelling of a checker meets checkerWhy; only a spawn the gate runner authorized skips it.
		if (checkerSpawn && !runner.ok) {
			const why = checkerWhy(prompt, cwd);
			if (why) {
				whys.push(why);
				if (hold.mode === 'enforce') refuse = deny(`${why}: a checker is for a unit whose files hit a guard path, named by a Plan: line`);
			}
		}
		// Item F (#113 C4): every model and effort slot, the tier, the role floor and cap. A throw here (a model table that is there
		// but broken) is answered as the agent-model hold.
		gate = 'agent-model';
		const verdict = modelVerdict(tool, call, type, prompt, want);
		whys.push(...verdict.whys);
		if (verdict.hardDeny) refuse = refuse || modelDeny(verdict.hardDeny);
		if (verdict.text && hold.mode === 'enforce') refuse = refuse || modelDeny(verdict.text);
		// EVT-0418 P1: evaluate vendor-neutral seatLicence on non-Claude spawns under agent-model hold (log mode during v2.3.0 soak).
		let c4HookFault = false;
		if (spawnTool && model && !/^claude-/i.test(normalizeTier4Id(model))) {
			const seatEff = seatEffortOf(tool, call);
			const seatFiles = Array.isArray(call.files) ? call.files.filter((x) => typeof x === 'string') : [];
			const bareType = String(type || '').split(':').pop().trim().toLowerCase();
			const seatRole = GENERAL_TYPES.has(bareType) ? (roleOf(prompt) || bareType) : bareType;
			const seatExtra = [lineValue(prompt, 'role'), call.Role, call.role, call.name].filter(Boolean).join(' ');
			const licVerdict = evaluateSeatLicence({ cwd, role: seatRole, extraText: seatExtra, prompt, model, effort: seatEff, files: seatFiles });
			if (!licVerdict.ok) {
				// A latch fault fails closed whatever the hold mode reads: log mode never downgrades a hook fault.
				if (licVerdict.hookFault) {
					c4HookFault = true;
					refuse = refuse || hookError(cwd, null, new Error(licVerdict.reason || 'seatLicence latch fault'));
				// Tier-2 offload exemption is a Tier-0 security boundary: deny unconditionally even in log mode.
				} else if (licVerdict.code === 'TIER2_OFFLOAD_EXEMPT') {
					whys.push(licVerdict.reason);
					refuse = refuse || modelDeny(licVerdict.reason);
				} else if (licVerdict.reason && (licVerdict.code !== 'UNLICENSED_SEAT' || seatFiles.some((f) => Boolean(guardOf(String(f).replace(/\\/g, '/').replace(/^(\.\/)+/, '')))))) {
					whys.push(licVerdict.reason);
					if (hold.mode === 'enforce') refuse = refuse || modelDeny(licVerdict.reason);
				}
			}
		}
		if (isThreadsCall(tool, call)) {
			const threads = threadsVerdict(tool, call, cwd);
			whys.push(...threads.whys);
			if (threads.hookFault) {
				c4HookFault = true;
				refuse = refuse || hookError(cwd, null, new Error(threads.hookFault));
			}
			if (threads.hardDeny) refuse = refuse || modelDeny(threads.hardDeny);
			if (threads.text && hold.mode === 'enforce') refuse = refuse || modelDeny(threads.text);
		}
		for (const why of whys) logRow(cwd, { type, model: logModel, want: want === undefined ? null : want, why }, hold);
		// EVT-0485 C2: fail-open production shadow row for C4 agent-model portability (never alters primary verdict).
		const shadowRole = spawnTool ? (effortRoleOf(type, prompt, swarmSpawn) || String(type || 'unknown')) : '';
		if (spawnTool) {
			emitC4PortabilityShadow({ role: shadowRole, model: model || want || 'default', wouldDeny: Boolean(verdict.text || whys.length), ok: !c4HookFault, hookFault: c4HookFault, canary: false });
		}
		// Effort Default = Medium (NG #127): the effort-policy hold, its own mode. Log mode writes a wouldDeny row and lets the
		// spawn run; enforce refuses in at most 128 bytes of ASCII. A bad escalation log is a hook error under enforce.
		if (spawnTool) {
			gate = 'effort-policy';
			const effortHold = holdMode('effort-policy');
			const enforceEffort = effortHold.mode === 'enforce';
			let effortWhy = null;
			let effortErr = null;
			try {
				effortWhy = effortVerdict(cwd, tool, call, type, prompt) || (isThreadsCall(tool, call) ? threadsEffortVerdict(cwd, tool, call) : null);
			} catch (err) {
				if (!(err && err.effortFault)) throw err;
				effortErr = err;
			}
			if (effortErr) {
				if (enforceEffort) refuse = refuse || hookError(cwd, null, new Error(`effort-policy: ${effortErr.message}`));
				else logRow(cwd, { type, model: logModel, want: null, why: asciiCap(`effort-policy hook error: ${effortErr.message}`, 200), wouldDeny: true }, effortHold);
			} else if (effortWhy) {
				logRow(cwd, { type, model: logModel, want: null, why: asciiCap(effortWhy, 200), ...(enforceEffort ? {} : { wouldDeny: true }) }, effortHold);
				if (enforceEffort) refuse = refuse || deny(asciiCap(effortWhy));
			}
			// EVT-0485 C2: fail-open production shadow row for effort-default-medium (never alters primary verdict).
			const effVal = seatEffortOf(tool, call) || roleEffort(shadowRole) || 'medium';
			emitEffortPolicyShadow({ role: shadowRole, effort: effVal, wouldDeny: Boolean(effortWhy || effortErr), ok: !effortErr, hookFault: Boolean(effortErr), canary: false });
			gate = 'agent-model';
		}
		// #202 B2: the 4-tier ceiling and the sweep cap, under the tier-ceiling hold (shadow until holds.json says enforce). The
		// brief names them in labelled lines: Tier-Ceiling: T2, Fallback: true, Same-Tier-Tried: true, Sweep-Count: 1. The session
		// id rides on the row so lane-ctl can bind a lane to the session that spawned it.
		if (spawnTool) {
			gate = 'tier-ceiling';
			const tierHold = holdMode('tier-ceiling');
			const enforceTier = tierHold.mode === 'enforce';
			const tv = tierCeilingVerdict({
				model, effort: seatEffortOf(tool, call), ceiling: lineValue(prompt, 'tier-ceiling'),
				fallback: /^true$/i.test(lineValue(prompt, 'fallback') || ''), sameTierTried: /^true$/i.test(lineValue(prompt, 'same-tier-tried') || ''),
			});
			const sweepRaw = lineValue(prompt, 'sweep-count');
			const sv = sweepRaw === null ? null : sweepCapVerdict(/^\d+$/.test(sweepRaw) ? Number(sweepRaw) : NaN);
			for (const v of [tv, sv]) {
				if (!v) continue;
				logRow(cwd, { type, model: logModel, want: null, why: asciiCap(v.why, 200), code: v.code, session: asciiCap(String((input && input.session_id) || ''), 64), ...(enforceTier ? {} : { wouldDeny: true }) }, tierHold);
				if (enforceTier) refuse = refuse || deny(asciiCap(v.why));
			}
			gate = 'agent-model';
		}
		// The list gate: a tester, writer or builder spawn waits for kit-unit-files.txt in the worktree its brief names. Isolated
		// spawns pass (their worktree does not exist until the spawn); a worktree git cannot read passes and is logged.
		const role = listRole(type, prompt, ['tester', 'writer', 'builder']);
		if (role && call.isolation === 'worktree' && isShare(prompt)) {
			openRow(cwd, `the Worktree: path ${lineValue(prompt, 'worktree')} is a network share: git is not run on it, so its list is not checked and the spawn passes`);
		}
		if (role && call.isolation !== 'worktree') {
			const wt = worktreeOf(prompt, cwd);
			const gate = holdMode('spawn-list');
			const list = isShare(prompt) ? undefined : gitLine(wt, ['--path-format=absolute', '--git-path', LIST]);
			if (list === undefined) {
				openRow(cwd, `the Worktree: path ${lineValue(prompt, 'worktree')} is a network share: git is not run on it, so its list is not checked and the spawn passes`);
			} else if (list === null) {
				logRow(cwd, { type: role, model, want: null, why: `worktree ${wt} cannot be read by git, so its list is not checked and the spawn passes` }, gate);
			} else if (!fs.existsSync(list)) {
				const why = `a ${role} spawn names worktree ${wt}, which has no ${LIST}`;
				logRow(cwd, { type: role, model, want: null, why }, gate);
				if (gate.mode === 'enforce') refuse = deny(`${why}. Run ${listCommand(role)} <${role === 'writer' ? 'files' : 'test files'}> from that worktree, then spawn.`);
			}
		}
		// Door 1 and the unit close gate (build 4): a builder, tester or writer spawn under an active batch plan waits for the plan lock,
		// the preflight lock and the predecessor's signed close receipt. Isolated spawns are held too: the locks are the lead's, not the worktree's.
		if (role && !refuse) {
			gate = 'spawn-list';
			refuse = lockGate(cwd, type, prompt, role);
		}
		// The round cap: a checker spawn on a unit with two counted check rounds already is refused (K366). roundGate still
		// runs for every checker, so its check rows are written as before.
		if (checkerSpawn) gate = 'round-cap';
		const capped = checkerSpawn ? roundGate(cwd, type, model, prompt, closed || refuse) : null;
		refuse = closed || capped || refuse;
		// The warm check (K364 + EVT-0401 L2): warm-lane caps, warm checker ban, and B4 signed rotateCapsule.
		refuse = refuse || warmSpawn(cwd, input, type, prompt, call);
		// Validate Unit: and read-only staging preconditions on isolated worktree spawns before taking a lease or spend slot.
		const isolatedWorktree = call.isolation === 'worktree' || Boolean(call.workspaceStrategy && call.workspaceStrategy.type === 'worktree');
		let stagedPrep = null;
		if (!refuse && spawnTool && isolatedWorktree) {
			const rawUnit = lineValue(promptOf(input), 'unit');
			if (rawUnit !== null && (!UNIT_RE.test(rawUnit) || rawUnit === '.' || rawUnit === '..')) {
				refuse = deny(`invalid Unit: ${JSON.stringify(rawUnit)}; must match /^[A-Za-z0-9._-]{1,64}$/`);
			} else {
				try {
					stagedPrep = prepareIsolatedUnitLock(input);
					if (stagedPrep && STAGE_DENY[stagedPrep.skipped]) refuse = deny(STAGE_DENY[stagedPrep.skipped]);
				} catch (err) {
					openRow(cwd, `unit lock staging failed: ${String((err && err.message) || err)}`);
				}
			}
		}
		// The lease slot and the spend breaker come last, so a spawn another gate refused takes no slot and counts no spawn. The
		// breaker counts a session's spawns, so a call with no session id (a test) is not counted.
		if (!refuse && spawnTool) {
			refuse = leaseAndEvent(cwd, input, type, prompt, call, swarmSpawn);
			// A swarm add or fork counts every agent it starts; it is counted even with no session id, an ordinary spawn is not.
			// A create_threads call starts one agent per thread, so each counts.
			const threadCount = isThreadsCall(tool, call) && Array.isArray(call.threads) ? Math.max(1, call.threads.length) : 1;
			const count = swarmSpawn && Number.isInteger(call._kitSwarmCount) && call._kitSwarmCount >= 1 ? call._kitSwarmCount : threadCount;
			if (!refuse && (swarmSpawn || input.session_id)) refuse = spendGate(cwd, input, count);
		}
		// Commit the unit lock file and unlink the staged list ONLY after all gates (including leaseAndEvent and spendGate) pass.
		if (!refuse && stagedPrep && stagedPrep.ready) {
			try {
				const staged = commitIsolatedUnitLock(stagedPrep);
				if (staged && STAGE_DENY[staged.skipped]) refuse = deny(STAGE_DENY[staged.skipped]);
			} catch (err) {
				openRow(cwd, `unit lock staging failed: ${String((err && err.message) || err)}`);
			}
		}
		// The sweep's ticket row is written only when the whole check lets the spawn through.
		if (!refuse && pending.row) {
			try {
				pending.row();
			} catch (err) {
				return hookError(cwd, null, err);
			}
		}
		// Ring 2 PreToolUse memory delivery for allowed spawns naming explicit files (fail-open, 0 B on miss).
		if (!refuse && spawnTool && Array.isArray(call.files) && call.files.length > 0) {
			try {
				const mem = deliverPreToolMemory({ cwd, files: call.files.filter((x) => typeof x === 'string'), stage: 'preTool', role: memRole });
				if (mem && mem.bytes > 0) {
					return { hookSpecificOutput: { hookEventName: 'PreToolUse', additionalContext: `Memory cards:\n${mem.text}` } };
				}
			} catch (memErr) {
				// A security fault of the memory store (a forged row, a link, a bad key) fails closed; any other delivery error passes.
				if (memErr && (memErr.hookFault || memErr.exitCode === 2)) return hookError(cwd, null, memErr);
			}
		}
	} catch (err) {
		if (checkerSpawn || pending.row) return hookError(cwd, null, err);
		if (closed) return closed;
		return onErrorOf(gate, err, cwd);
	}
	return refuse;
}

// The guard calls this when the owner's yes lifted a warm-agents hold: the sweep's ticket row is written for the spawn it
// let through, so the same ticket cannot spawn again. A ticket the sweep would refuse writes no row.
function lifted(input) {
	if (!input) return;
	const call = input.tool_input && typeof input.tool_input === 'object' ? input.tool_input : {};
	const f = fieldsOf(input.tool_name, call);
	const swarmAct = swarmActOf(input.tool_name, call, f.prompt);
	if (!isSpawnTool(input.tool_name) && !SWARM_SPAWN.has(swarmAct)) return;
	if (swarmAct && !SWARM_SPAWN.has(swarmAct)) return;
	const pending = { row: null };
	sweepGate(String(input.cwd || process.cwd()), input, f.type, f.prompt, pending);
	if (pending.row) pending.row();
}

const UNIT_RE = /^[A-Za-z0-9._-]{1,64}$/;
const STAGE_ROLES = new Set(['builder', 'tester', 'writer']);
const DAY_MS = 86400000;
function promptOf(input) {
	const t = input && input.tool_input && typeof input.tool_input === 'object' ? input.tool_input : {};
	const tool = String((input && input.tool_name) || '');
	const p = t.prompt ?? t.task ?? t.Prompt ?? t.brief ?? (CROSS_SESSION_TOOLS.has(tool) ? t.message : undefined);
	return typeof p === 'string' ? p : '';
}
function stageRoleOf(t, prompt) {
	const text = (v) => (typeof v === 'string' ? v.trim() : '');
	let bare = text(t.subagent_type);
	if (bare) {
		bare = bare.split(':').pop().trim().toLowerCase();
		if (GENERAL_TYPES.has(bare)) bare = '';
	} else {
		const r = (text(t.role) || text(t.target && t.target.role)).toLowerCase();
		if (r) {
			const mapped = ROLE_NAMES[r] || r;
			if (!GENERAL_TYPES.has(mapped)) bare = mapped;
		}
	}
	if (!bare) bare = String(lineValue(prompt, 'role') || '').trim().toLowerCase();
	return STAGE_ROLES.has(bare) ? bare : '';
}
function effectiveWorktree(prompt, cwd) {
	const named = lineValue(prompt, 'worktree');
	if (!named || /^<[^>\n]*>$/.test(named) || /your own worktree/i.test(named)) return cwd;
	return named;
}
function candidateDirs(cwd) {
	const dirs = [];
	const add = (d) => { if (d && !dirs.includes(d)) dirs.push(d); };
	const top = gitLine(cwd, ['--show-toplevel']);
	if (top) add(path.resolve(top));
	add(path.resolve(cwd));
	const common = gitLine(cwd, ['--path-format=absolute', '--git-common-dir']);
	if (common) add(path.resolve(path.dirname(common)));
	const listed = spawnSync('git', ['-C', cwd, '-c', 'core.fsmonitor=false', 'worktree', 'list', '--porcelain'], {
		encoding: 'utf8', timeout: 3000, windowsHide: true, cwd: path.dirname(process.execPath),
		env: { ...process.env, NoDefaultCurrentDirectoryInExePath: '1' },
	});
	if (listed.status === 0) {
		for (const line of String(listed.stdout || '').split('\n')) {
			const m = /^worktree (.+)$/.exec(line);
			if (m) add(path.resolve(m[1].trim()));
		}
	}
	return dirs;
}
function candidateKeys(cwd, api) {
	if (!api || typeof api.readRedRunKey !== 'function') return [];
	const keys = [];
	const seen = new Set();
	for (const d of candidateDirs(cwd)) {
		try {
			const k = api.readRedRunKey([d]);
			if (!k) continue;
			const hex = Buffer.isBuffer(k) ? k.toString('hex') : String(k);
			if (!seen.has(hex)) { seen.add(hex); keys.push(k); }
		} catch { /* unreadable dir is no key */ }
	}
	return keys;
}
function linkish(p) {
	try { return fs.lstatSync(p).isSymbolicLink(); } catch { return false; }
}
function unitIsClosed(common, unit, api, keys) {
	const closeFile = path.join(common, 'kit-unit-close.jsonl');
	if (linkish(closeFile)) return true;
	let text = '';
	try { text = fs.readFileSync(closeFile, 'utf8'); } catch (e) { return !(e && e.code === 'ENOENT'); }
	for (const line of text.split(/\r?\n/)) {
		if (!line.trim()) continue;
		let row;
		try { row = JSON.parse(line); } catch { continue; }
		if (!row || typeof row !== 'object' || String(row.unit || '').toUpperCase() !== unit.toUpperCase()) continue;
		if (row.hmac !== undefined && keys.length && api && typeof api.verifyProofRow === 'function') {
			if (keys.some((k) => api.verifyProofRow(row, k))) return true;
			continue;
		}
		return true;
	}
	return false;
}
const STAGE_DENY = {
	closed: 'unit lock staging refused: unit is already closed in kit-unit-close.jsonl',
	replay: 'unit lock staging refused: unit lock already exists (replay)',
	link: 'unit lock staging refused: staged unit list is a symlink or junction',
	nokey: 'unit lock staging refused: no red-run key available to sign unit lock',
};
// Read-only staging check: validates and prepares the signed unit lock without writing lock files or unlinking staged lists.
// A network share returns before any fs or child_process call.
function prepareIsolatedUnitLock(input) {
	const prompt = promptOf(input);
	if (isShare(prompt)) return { skipped: 'share' };
	const cwd = String((input && input.cwd) || process.cwd());
	const t = (input && input.tool_input) || {};
	const role = stageRoleOf(t, prompt);
	if (!role) return { skipped: 'role' };
	const unit = lineValue(prompt, 'unit') || '';
	if (!UNIT_RE.test(unit) || unit === '.' || unit === '..') return { skipped: 'unit' };
	const wt = effectiveWorktree(prompt, cwd);
	const common = commonDir(wt) || commonDir(cwd);
	if (!common) return { skipped: 'norepo' };
	const locks = path.resolve(common, 'kit-unit-locks');
	const staged = path.resolve(locks, `staged-${role}-${unit}.txt`);
	if (path.dirname(staged) !== locks) return { skipped: 'path' };
	if (linkish(staged) || linkish(locks)) {
		openRow(cwd, 'the staged unit list is a symlink or junction, so staging is refused');
		return { skipped: 'link' };
	}
	let listText = '';
	try {
		const st = fs.lstatSync(staged);
		if (!st.isFile() || st.isSymbolicLink()) return { skipped: 'nolist' };
		listText = fs.readFileSync(staged, 'utf8');
	} catch { return { skipped: 'nolist' }; }
	let api = null;
	try { api = require('../kit-tools/contracts.mjs'); } catch { api = null; }
	const keys = candidateKeys(cwd, api);
	const key = keys.length ? keys[0] : null;
	if (unitIsClosed(common, unit, api, keys)) {
		openRow(cwd, `unit ${unit} is already closed in kit-unit-close.jsonl, so staging is refused`);
		return { skipped: 'closed' };
	}
	if (!key) { openRow(cwd, 'no red-run key: unit lock not signed'); return { skipped: 'nokey' }; }
	const promptSha256 = require('crypto').createHash('sha256').update(prompt).digest('hex');
	const dest = path.resolve(locks, `${promptSha256}.json`);
	if (path.dirname(dest) !== locks) return { skipped: 'path' };
	if (fs.lstatSync(dest, { throwIfNoEntry: false })) {
		openRow(cwd, `unit lock ${promptSha256}.json already exists (replay), so staging is refused`);
		return { skipped: 'replay' };
	}
	const crossSession = CROSS_SESSION_TOOLS.has(String((input && input.tool_name) || ''));
	const signed = api.signProofRow({
		session: String(input.session_id || ''), crossSession, role, unit, promptSha256, listText, createdAtMs: Date.now(),
	}, key);
	return { ready: true, cwd, locks, staged, dest, promptSha256, signed };
}
function commitIsolatedUnitLock(prep) {
	try {
		const now = Date.now();
		for (const name of fs.readdirSync(prep.locks)) {
			if (!name.endsWith('.json')) continue;
			const fp = path.join(prep.locks, name);
			try {
				if (fs.lstatSync(fp).isSymbolicLink()) continue;
				if (now - fs.statSync(fp).mtimeMs > DAY_MS) fs.rmSync(fp, { force: true });
			} catch { /* a lock that cannot be read stays */ }
		}
	} catch { /* no locks dir yet */ }
	try {
		fs.writeFileSync(prep.dest, `${JSON.stringify(prep.signed)}\n`, { flag: 'wx' });
	} catch (err) {
		if (err && err.code === 'EEXIST') {
			openRow(prep.cwd, `unit lock ${prep.promptSha256}.json already exists (replay), so staging is refused`);
			return { skipped: 'replay' };
		}
		throw err;
	}
	try { fs.unlinkSync(prep.staged); } catch { /* already gone */ }
	return { ok: true, file: prep.dest };
}
// Stage a signed unit lock from the link-free staged list. A network share returns before any fs or spawnSync call.
function stageIsolatedUnitLock(input) {
	const prep = prepareIsolatedUnitLock(input);
	return prep.ready ? commitIsolatedUnitLock(prep) : prep;
}

// EVT-0418 P1: vendor-neutral seatLicences[] policy (T1 GUARD_PATHS, T2 HAND_BACK, T3 live step-up) and
// <git-common>/kit-evt-0418-recall-rollback.json (+ legacy evt-0418-recall-rollback.json) latch (wx tmp+rename, 0600, lstatSync fail-closed).
const RECALL_LICENCE_LATCH = 'kit-evt-0418-recall-rollback.json';
const RECALL_LICENCE_LATCH_LEGACY = 'evt-0418-recall-rollback.json';
const RECALL_LICENCE_LATCH_MAX = 4096;
const NG125_PARITY_WORDING = 0.9928;
const NG125_PARITY_BEHAVE = 0.9877;
const RANK1_STEPUP = {
	'claude-haiku-5-5': 'claude-sonnet-5-5',
	'gemini-3.8-flash': 'gemini-4-hydrogen',
	'codex-mini': 'gpt-5.4-mini',
	'grok-4.7-build-fast': 'grok-4.6',
};
// EVT-0527: antigravity/gemini-helium joins the Tier-2 offload chain; Tier-0, security, hostile, and recall roles stay exempt (NG #297, #300, #188, #302).
const RANK1_STEPUP_OFFLOAD = Object.freeze({
	'gemini-3.8-flash': Object.freeze(['gemini-helium', 'gemini-4-hydrogen']),
});
const TIER2_OFFLOAD_EXEMPT_ROLES = Object.freeze([
	'tier-0', 'security', 'hostile', 'recall', 'recall-gate', 'behaviour-gate', 'checker', 'reviewer', 'sweep-lens', 'scorers', 'closeout', 'lead',
]);
const TIER2_OFFLOAD_EXEMPT_RE = /(?<![a-z0-9])(?:tier-?0|security|hostile|recall(?:-gate)?|behaviou?r-gate|checker|reviewer|sweep-lens|scorers|closeout|lead)(?![a-z0-9])/i;
function isTier2OffloadExemptRole(role, extraText = '') {
	const r = String(role || '').split(':').pop().trim().toLowerCase();
	if (r && (TIER2_OFFLOAD_EXEMPT_ROLES.includes(r) || TIER2_OFFLOAD_EXEMPT_RE.test(r))) return true;
	const extra = String(extraText || '').trim();
	if (extra && TIER2_OFFLOAD_EXEMPT_RE.test(extra)) return true;
	return false;
}

function inspectOneRecallLicenceLatch(file) {
	let st;
	try { st = fs.lstatSync(file); } catch (e) {
		if (e && e.code === 'ENOENT') return { tripped: false, exitCode: 0, hookFault: false };
		return { tripped: true, exitCode: 2, hookFault: true, reason: `lstat_error:${e.code || 'err'}` };
	}
	if (st.isSymbolicLink() || !st.isFile()) {
		return { tripped: true, exitCode: 2, hookFault: true, reason: 'symlink_or_non_file' };
	}
	if (st.size > RECALL_LICENCE_LATCH_MAX) return { tripped: true, exitCode: 0, hookFault: false, reason: 'oversize' };
	const buf = fs.readFileSync(file);
	if (!buf.every((b) => (b >= 0x20 && b <= 0x7e) || b === 0x09 || b === 0x0a || b === 0x0d)) {
		return { tripped: true, exitCode: 0, hookFault: false, reason: 'non_ascii' };
	}
	try {
		const doc = JSON.parse(buf.toString('ascii'));
		if (!doc || typeof doc !== 'object' || typeof doc.tripped !== 'boolean') {
			return { tripped: true, exitCode: 0, hookFault: false, reason: 'corrupt_json' };
		}
		return { tripped: doc.tripped, exitCode: 0, hookFault: false, reason: doc.reason || '' };
	} catch {
		return { tripped: true, exitCode: 0, hookFault: false, reason: 'corrupt_json' };
	}
}

function inspectRecallLicenceLatch(common) {
	if (!common || typeof common !== 'string') return { tripped: false, exitCode: 0, hookFault: false };
	const results = [RECALL_LICENCE_LATCH, RECALL_LICENCE_LATCH_LEGACY].map((name) => inspectOneRecallLicenceLatch(path.join(common, name)));
	const fault = results.find((r) => r.hookFault);
	if (fault) return fault;
	const tripped = results.find((r) => r.tripped);
	if (tripped) return tripped;
	return { tripped: false, exitCode: 0, hookFault: false };
}

function tripRecallLicenceLatch(common, { reason = 'agent_model_trip', at = new Date().toISOString() } = {}) {
	if (!common || typeof common !== 'string') throw new Error('commonDir is required');
	const file = path.join(common, RECALL_LICENCE_LATCH);
	const existing = fs.lstatSync(file, { throwIfNoEntry: false });
	if (existing && (existing.isSymbolicLink() || !existing.isFile())) {
		throw Object.assign(new Error(`${RECALL_LICENCE_LATCH} is a link or not a file`), { exitCode: 2, hookFault: true });
	}
	const payload = `${JSON.stringify({ tripped: true, reason: asciiCap(reason, 256), at: asciiCap(at, 64) })}\n`;
	if (Buffer.byteLength(payload, 'utf8') > RECALL_LICENCE_LATCH_MAX) throw new Error('rollback latch payload exceeds 4096 bytes');
	const tmp = `${file}.${process.pid}.${require('crypto').randomBytes(4).toString('hex')}.tmp`;
	try {
		fs.writeFileSync(tmp, payload, { flag: 'wx', mode: 0o600 });
		fs.renameSync(tmp, file);
	} catch (err) {
		try { fs.unlinkSync(tmp); } catch { /* ignore */ }
		throw err;
	}
	return { ok: true, file };
}

function validSeatLicence(entry, doc = null) {
	if (!entry || typeof entry !== 'object') return false;
	// The anchors doc's own floors bind each licence: minK raises the k floor, maxControlRate lowers the control-rate ceiling.
	const minK = doc && Number.isInteger(doc.minK) && doc.minK > 3 ? doc.minK : 3;
	const maxControl = doc && typeof doc.maxControlRate === 'number' && doc.maxControlRate >= 0 && doc.maxControlRate < 0.25 ? doc.maxControlRate : 0.25;
	if (!['anthropic', 'google', 'openai', 'xai'].includes(String(entry.provider || ''))) return false;
	if (typeof entry.model !== 'string' || !entry.model) return false;
	if (!['low', 'medium', 'high', 'xhigh'].includes(String(entry.reasoningOption || ''))) return false;
	const wantHash = sha256(JSON.stringify([entry.provider, entry.provider, entry.model, entry.reasoningOption]));
	if (entry.seatHash !== wantHash) return false;
	if (!Number.isInteger(entry.k) || entry.k < minK) return false;
	if (!(typeof entry.parityWording === 'number' && entry.parityWording >= NG125_PARITY_WORDING)) return false;
	if (!(typeof entry.parityBehave === 'number' && entry.parityBehave >= NG125_PARITY_BEHAVE)) return false;
	if (entry.lowerTwiceCount !== 0) return false;
	if (!(typeof entry.controlRate === 'number' && entry.controlRate >= 0 && entry.controlRate <= maxControl)) return false;
	return entry.plantedCatch === 1;
}

function resolveBaseRef(cwd, baseRef) {
	if (typeof baseRef === 'string' && baseRef.trim() && !baseRef.startsWith('-')) return baseRef.trim();
	if (!cwd) return null;
	for (const candidate of ['origin/main', 'main']) {
		const mb = gitRun(cwd, ['--no-replace-objects', 'merge-base', candidate, 'HEAD']);
		if (mb.status === 0 && /^[0-9a-f]{40,64}$/.test(String(mb.stdout || '').trim())) return String(mb.stdout).trim();
	}
	return null;
}

function readBaseGateAnchors(cwd, baseRef) {
	const ref = resolveBaseRef(cwd, baseRef);
	if (!cwd || !ref) return null;
	const r = gitRun(cwd, ['--no-replace-objects', 'show', `${ref}:docs/evals/gate-anchors.json`]);
	if (r.status !== 0) return null;
	try { return JSON.parse(r.stdout); } catch { return null; }
}

function evaluateSeatLicence({ cwd = null, commonDir: common = null, role = '', extraText = '', prompt = '', model = '', effort = 'medium', files = [], retries = 0, handBack = false, baseRef = undefined, anchorsDoc = null } = {}) {
	const dir = common || (cwd ? commonDir(cwd) : null);
	const latch = inspectRecallLicenceLatch(dir);
	if (latch.hookFault) {
		return { ok: false, exitCode: 2, hookFault: true, code: 'LATCH_FAULT', reason: latch.reason };
	}
	const canon = normalizeTier4Id(model);
	// A licence that lists roles covers only those roles: the spawn's canonical role (plugin prefix dropped) must be one of them.
	const canonRole = String(role || '').split(':').pop().trim().toLowerCase();
	const roleExtra = extraText || (prompt ? (lineValue(prompt, 'role') || '') : '');
	if (canon === 'gemini-helium' && isTier2OffloadExemptRole(canonRole, roleExtra)) {
		return { ok: false, tier: 'T0', code: 'TIER2_OFFLOAD_EXEMPT', reason: `gemini-helium Tier-2 offload is exempt for role ${canonRole || 'unknown'} (NG #297, #300, #188, #302)` };
	}
	if (handBack === true) {
		return { ok: true, tier: 'T2', action: 'HAND_BACK', code: 'T2_HAND_BACK', role, model };
	}
	const eff = String(effort || 'medium').toLowerCase();
	const tbl = modelTable();
	const r = tbl.rank(canon, eff);
	const doc = anchorsDoc || (cwd ? readBaseGateAnchors(cwd, baseRef) : null);
	const licences = Array.isArray(doc && doc.seatLicences) ? doc.seatLicences : [];
	const roleOk = (s) => !Array.isArray(s.roles) || s.roles.map((x) => String(x).trim().toLowerCase()).includes(canonRole);
	const matchLicence = (m, e) => licences.find((s) => s && String(s.model).toLowerCase() === m && String(s.reasoningOption || '').toLowerCase() === e && validSeatLicence(s, doc) && roleOk(s));
	const stepUpCandidates = (m) => {
		const offload = Object.hasOwn(RANK1_STEPUP_OFFLOAD, m) ? [...RANK1_STEPUP_OFFLOAD[m]] : [];
		const base = RANK1_STEPUP[m] || null;
		const list = isTier2OffloadExemptRole(canonRole, roleExtra)
			? offload.filter((c) => c !== 'gemini-helium')
			: offload;
		if (base && !list.includes(base)) list.push(base);
		return list;
	};
	const guardHit = Array.isArray(files) && files.some((f) => guardOf(String(f).replace(/\\/g, '/').replace(/^(\.\/)+/, '')));
	if (r === 1 && guardHit) {
		const stepUpTo = stepUpCandidates(canon)[0] || null;
		return { ok: false, tier: 'T1', code: 'T1_GUARD_PATH_DENY', stepUpTo, reason: `T1 GUARD_PATHS denied on rank-1 seat ${canon}` };
	}
	const isClaude = /^claude-/.test(canon);
	if (latch.tripped && !isClaude) {
		return { ok: false, code: 'ROLLBACK_LATCH_TRIPPED', reason: 'evt-0418 recall rollback latch is tripped; non-Claude seat licences suspended' };
	}
	// A rank-1 seat that already failed once steps up before any licence can ALLOW it again on the same seat.
	if (r === 1 && Number(retries) >= 1) {
		const candidates = stepUpCandidates(canon);
		const target = candidates[0] || null;
		const licTarget = candidates.find((cand) => licences.some((s) => s && String(s.model).toLowerCase() === cand && validSeatLicence(s, doc) && roleOk(s))) || null;
		if (!licTarget && !isClaude) {
			return { ok: false, tier: 'T3', code: 'UNLICENSED_STEP_UP', reason: `no valid seatLicence for step-up target ${target}` };
		}
		return { ok: true, tier: 'T3', action: 'STEP_UP', stepUpTo: licTarget || target };
	}
	if (!isClaude && r < 3) {
		const lic = matchLicence(canon, eff);
		if (!lic) {
			return { ok: false, code: 'UNLICENSED_SEAT', reason: `no valid base seatLicence for ${canon}@${eff}` };
		}
		if (guardHit && lic.guardPathsAllowed !== true) {
			return { ok: false, tier: 'T1', code: 'T1_GUARD_PATH_DENY', stepUpTo: lic.stepUpTo || null, reason: `seatLicence for ${canon}@${eff} does not allow GUARD_PATHS` };
		}
		return { ok: true, tier: r === 2 ? 'T3' : 'T0', action: 'ALLOW', licence: lic };
	}
	return { ok: true, tier: 'T0', action: 'ALLOW', code: null };
}

// EVT-0485 C2: Tier-0 fail-open shadow telemetry emitters for c4-portability-shadow.jsonl and
// effort-default-medium-shadow.jsonl (zero agent-writable rollback latches: rollbackLatchPath: null).
const C4_SHADOW_BASENAME = 'c4-portability-shadow.jsonl';
const EFFORT_SHADOW_BASENAME = 'effort-default-medium-shadow.jsonl';
const SHADOW_ROW_MAX = 400;
const SHADOW_CONFIG = Object.freeze({
	c4Basename: C4_SHADOW_BASENAME,
	effortBasename: EFFORT_SHADOW_BASENAME,
	rollbackLatchPath: null,
	maxBytes: SHADOW_ROW_MAX,
});
const SHADOW_SECRET_PATTERNS = [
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
function shadowRedact(val, max = 96, fallback = 'unknown') {
	let s = String(val == null ? '' : val);
	for (const re of SHADOW_SECRET_PATTERNS) {
		re.lastIndex = 0;
		s = s.replace(re, '[REDACTED]');
	}
	s = s.replace(/[^\x20-\x7e]/g, '?').trim().slice(0, max);
	return s || fallback;
}
function shadowCanon(v) {
	if (v === null || typeof v === 'boolean' || typeof v === 'string') return JSON.stringify(v);
	if (typeof v === 'number') return Number.isFinite(v) ? JSON.stringify(v) : 'null';
	if (Array.isArray(v)) return `[${v.map(shadowCanon).join(',')}]`;
	if (v && typeof v === 'object') {
		return `{${Object.keys(v).sort().filter((k) => v[k] !== undefined).map((k) => `${JSON.stringify(k)}:${shadowCanon(v[k])}`).join(',')}}`;
	}
	return 'null';
}
function shadowModeOf(explicit) {
	const raw = explicit || process.env.KIT_SHADOW_MODE || 'live-build-soak';
	return raw === 'batch-soak' ? 'batch-soak' : 'live-build-soak';
}
function ensurePlainShadowDir(dir) {
	const abs = path.resolve(dir);
	const parsed = path.parse(abs);
	const parts = abs.slice(parsed.root.length).split(/[\\/]+/).filter(Boolean);
	let cur = parsed.root;
	for (const part of parts) {
		cur = path.join(cur, part);
		if (process.platform === 'darwin' && (cur === '/var' || cur === '/tmp' || cur === '/etc')) continue;
		const st = fs.lstatSync(cur, { throwIfNoEntry: false });
		if (st) {
			if (st.isSymbolicLink() || !st.isDirectory()) return false;
		} else {
			try { fs.mkdirSync(cur, { mode: 0o700 }); } catch (e) { if (!e || e.code !== 'EEXIST') throw e; }
			const post = fs.lstatSync(cur);
			if (post.isSymbolicLink() || !post.isDirectory()) return false;
		}
	}
	return true;
}
function appendShadowJsonl(file, payload, shrinkKeys) {
	let fd = null;
	try {
		const dir = path.dirname(file);
		if (!ensurePlainShadowDir(dir)) {
			return { ok: false, hookFault: true, reason: 'parent_not_plain_dir' };
		}
		const pre = fs.lstatSync(file, { throwIfNoEntry: false, bigint: true });
		if (pre && (pre.isSymbolicLink() || !pre.isFile() || pre.nlink !== 1n)) {
			return { ok: false, hookFault: true, reason: 'target_symlink_or_non_regular_or_nlink' };
		}
		const clean = { ...payload };
		delete clean.evRef;
		delete clean.rowSha256;
		let row = null;
		let line = '';
		for (const cap of [64, 40, 24, 12]) {
			const trial = { ...clean };
			for (const k of shrinkKeys) {
				if (typeof trial[k] === 'string' && trial[k].length > cap) trial[k] = trial[k].slice(0, cap);
			}
			const digest = sha256(shadowCanon(trial));
			row = { ...trial, rowSha256: digest };
			line = JSON.stringify(row);
			if (Buffer.byteLength(line, 'utf8') <= SHADOW_ROW_MAX && /^[\x20-\x7e]+$/.test(line)) break;
			row = null;
		}
		if (!row) return { ok: false, hookFault: true, reason: 'row_exceeds_400b_or_non_ascii' };
		const nof = fs.constants.O_NOFOLLOW || 0;
		const flags = pre
			? (fs.constants.O_APPEND | fs.constants.O_WRONLY | nof)
			: (fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_APPEND | fs.constants.O_WRONLY | nof);
		fd = fs.openSync(file, flags, 0o600);
		const fst = fs.fstatSync(fd, { bigint: true });
		if (!fst.isFile() || fst.nlink !== 1n) {
			return { ok: false, hookFault: true, reason: 'fstat_nlink_or_non_file' };
		}
		if (pre && (fst.dev !== pre.dev || fst.ino !== pre.ino)) {
			return { ok: false, hookFault: true, reason: 'fstat_dev_ino_mismatch' };
		}
		if (!pre) {
			const post = fs.lstatSync(file, { bigint: true });
			if (post.isSymbolicLink() || post.dev !== fst.dev || post.ino !== fst.ino) {
				return { ok: false, hookFault: true, reason: 'post_create_mismatch' };
			}
		}
		fs.writeSync(fd, `${line}\n`, undefined, 'utf8');
		if (process.platform !== 'win32') {
			try { fs.chmodSync(file, 0o600); } catch { /* best-effort */ }
		}
		return { ok: true, hookFault: false, file, row };
	} catch (err) {
		return { ok: false, hookFault: true, reason: shadowRedact((err && err.code) || (err && err.message) || 'write_error', 64) };
	} finally {
		if (fd !== null) { try { fs.closeSync(fd); } catch { /* ignore */ } }
	}
}
function isShadowTestIsolated() {
	if (process.env.NODE_TEST_CONTEXT || process.env.KIT_TEST_ARGS || process.env.KIT_TEST_RUN === '1' || process.env.NODE_ENV === 'test') return true;
	const tmp = path.resolve(os.tmpdir()).toLowerCase();
	const cfg = String(process.env.KIT_CLAUDE_HOME || process.env.CLAUDE_CONFIG_DIR || '');
	if (cfg && path.resolve(cfg).toLowerCase().startsWith(tmp)) return true;
	if (path.resolve(__dirname).toLowerCase().startsWith(tmp)) return true;
	return false;
}
// EVT-0732 (MK 542e3a0): a spawn whose role and model are both unresolved (role 'unknown' and model 'default') is a probe with no
// seat to judge. 23 of 39 live rows were exactly that, and they blocked graduation as false positives. Such a row is skipped, never
// written; a row with either a real role or a real model still goes out, so a genuine miss is still counted.
function isUnresolvedShadowValue(v, placeholder) {
	const s = String(v == null ? '' : v).trim().toLowerCase();
	return s === '' || s === placeholder;
}
function emitC4PortabilityShadow(record = {}, opts = {}) {
	try {
		const override = opts.filePath || process.env.KIT_C4_SHADOW_PATH || '';
		if (!override && isShadowTestIsolated()) return { ok: true, skipped: true, hookFault: false };
		if (!record.wouldDeny && !record.hookFault && isUnresolvedShadowValue(record.role, 'unknown') && isUnresolvedShadowValue(record.model, 'default')) {
			return { ok: true, skipped: true, hookFault: false, reason: 'unknown_default_fp' };
		}
		const file = override || path.join(os.homedir(), '.t3', 'scratch', C4_SHADOW_BASENAME);
		const payload = {
			at: shadowRedact(record.at || new Date().toISOString(), 40),
			canary: Boolean(record.canary),
			role: shadowRedact(record.role, 64, 'unknown'),
			model: shadowRedact(record.model, 64, 'default'),
			mode: shadowModeOf(opts.mode || record.mode),
			ok: record.ok !== false,
			wouldDeny: Boolean(record.wouldDeny),
			hookFault: Boolean(record.hookFault),
		};
		return appendShadowJsonl(file, payload, ['role', 'model']);
	} catch {
		return { ok: false, hookFault: true, reason: 'emit_error' };
	}
}
function emitEffortPolicyShadow(record = {}, opts = {}) {
	try {
		const override = opts.filePath || process.env.KIT_EFFORT_SHADOW_PATH || '';
		if (!override && isShadowTestIsolated()) return { ok: true, skipped: true, hookFault: false };
		// EVT-0732: the 6 Dec-19 rows were role 'unknown' with the default effort: no seat was judged, so no row is written.
		if (!record.wouldDeny && !record.hookFault && isUnresolvedShadowValue(record.role, 'unknown') && isUnresolvedShadowValue(record.effort, 'medium')) {
			return { ok: true, skipped: true, hookFault: false, reason: 'unknown_default_fp' };
		}
		const file = override || path.join(os.homedir(), '.t3', 'scratch', EFFORT_SHADOW_BASENAME);
		const payload = {
			at: shadowRedact(record.at || new Date().toISOString(), 40),
			canary: Boolean(record.canary),
			role: shadowRedact(record.role, 64, 'unknown'),
			effort: shadowRedact(record.effort, 32, 'medium'),
			mode: shadowModeOf(opts.mode || record.mode),
			ok: record.ok !== false,
			wouldDeny: Boolean(record.wouldDeny),
			hookFault: Boolean(record.hookFault),
		};
		return appendShadowJsonl(file, payload, ['role', 'effort']);
	} catch {
		return { ok: false, hookFault: true, reason: 'emit_error' };
	}
}

// ---------------------------------------------------------------------------------------------------------------------
// #202 B2: the locked 4-tier ceiling, the sweep cap and the Lead search budget. Every verdict is pure; the hold ids tier-ceiling,
// and lead-search-budget in holds.json decide whether a verdict only logs (shadow, the default) or refuses (enforce).
// A copy of the catalog in user/kit-tools/tier-budget.mjs (this file is CommonJS and cannot load an ES module on a hot path).
const TIER_IDS = Object.freeze({
	1: ['claude-haiku-5-5', 'gemini-3.8-flash', 'grok-4.5', 'grok-4.7-build-fast', 'codex-mini'],
	2: ['claude-sonnet-5-5', 'gemini-4-hydrogen', 'gemini-helium', 'grok-4.6', 'gpt-5.4-mini'],
	3: ['claude-opus-5-5', 'gemini-4-neon', 'gemini-pro-orchestrator-neon', 'gemini-4-argon', 'gemini-pro-orchestrator-argon', 'grok-4.7', 'gpt-5.4'],
	4: ['claude-fable-5-2', 'gemini-4-carbon', 'gemini-pro-orchestrator', 'codex-astro'],
});
const TIER_OF = new Map();
for (const n of [1, 2, 3, 4]) for (const id of TIER_IDS[n]) TIER_OF.set(id, n);
const TIER_ALIASES = Object.freeze({ 'haiku-5-5': 'claude-haiku-5-5', 'sonnet-5-5': 'claude-sonnet-5-5', 'opus-5-5': 'claude-opus-5-5', 'fable-5-2': 'claude-fable-5-2', astro: 'codex-astro' });
const EFFORT_ORDER = ['low', 'medium', 'high', 'xhigh'];
const SWEEP_CAP = 2;
const LEAD_SEARCH_BUDGET = 8;
const CLAUDE_56 = /(?:^|[/\s_-])(?:claude[-_]?)?(?:haiku|sonnet|opus|fable)[-_]?5[._-]6(?:$|[^0-9])/i;

// The tier of a model at an effort. gemini-4-hydrogen is a seat only from medium up, and grok-4.7 only at xhigh, so below those
// efforts the model is not in the catalog at all (null). Null too for an unknown or Claude 5.6 id.
function effectiveTierOf(model, effort) {
	const raw = String(model || '').trim().toLowerCase();
	if (!raw || CLAUDE_56.test(raw)) return null;
	const id = Object.hasOwn(TIER_ALIASES, raw) ? TIER_ALIASES[raw] : raw;
	const base = TIER_OF.get(id);
	if (!base) return null;
	const eff = EFFORT_ORDER.indexOf(String(effort || 'medium').toLowerCase());
	if (id === 'gemini-4-hydrogen' && eff >= 0 && eff < EFFORT_ORDER.indexOf('medium')) return null;
	if (id === 'grok-4.7' && eff >= 0 && eff < EFFORT_ORDER.indexOf('xhigh')) return null;
	return base;
}

/**
 * The 4-tier ceiling for one spawn.
 *
 * Args:
 *     opts: { model, effort, ceiling (1-4 or "T2"), fallback (boolean), sameTierTried (boolean) }
 *
 * Returns:
 *     null when the spawn is inside its ceiling (or names none); else { code, why } with a refusal reason of at most 200 bytes
 */
function tierCeilingVerdict({ model, effort, ceiling, fallback = false, sameTierTried = false } = {}) {
	if (ceiling == null || ceiling === '') return null;
	const want = Number(String(ceiling).replace(/^t/i, ''));
	if (!Number.isInteger(want) || want < 1 || want > 4) return { code: 'INVALID_TIER', why: asciiCap(`tier ceiling ${String(ceiling)} is not one of T1..T4`, 200) };
	if (CLAUDE_56.test(String(model || ''))) return { code: 'CLAUDE_56_BANNED', why: 'a Claude 5.6 model is banned: 5.5 only' };
	const got = effectiveTierOf(model, effort);
	if (got === null) return { code: 'UNKNOWN_MODEL', why: asciiCap(`model ${String(model || 'default')} is not in the locked 4-tier catalog at this effort`, 200) };
	if (got <= want) return null;
	if (got === want + 1 && fallback === true && sameTierTried === true) return null;
	return { code: 'TIER_CEILING', why: asciiCap(`model ${String(model)} is T${got}, above the T${want} ceiling; a +1 fallback needs Fallback: true and Same-Tier-Tried: true`, 200) };
}

// Sweeps per build: at most 2. A count that is not a whole number reads as over the cap, never as zero.
function sweepCapVerdict(count) {
	if (!Number.isInteger(count) || count < 0) return { code: 'SWEEP_COUNT_INVALID', why: 'the sweep count is not a whole number, so it is not under the cap of 2' };
	if (count >= SWEEP_CAP) return { code: 'SWEEP_CAP', why: `a build holds at most ${SWEEP_CAP} sweeps; this would be sweep ${count + 1}` };
	return null;
}

// The Lead's own searches (grep, rg, find, Select-String, git grep) in a shell command. The fail-open edges are closed: a search word
// that is the last token of the command (no trailing space), a PowerShell spelling (Select-String, sls, gci -Recurse) and a budget of 0.
const SEARCH_WORD = /(?:^|[\s;&|(])(?:git\s+grep|grep|egrep|fgrep|rg|ag|ack|find|fd|select-string|sls|findstr)(?=$|[\s;&|)])/gi;
function leadSearchCount(command) {
	const text = String(command == null ? '' : command);
	let n = (text.match(SEARCH_WORD) || []).length;
	if (/(?:^|[\s;&|(])(?:get-childitem|gci|dir|ls)\b[^;&|]*-recurse\b/i.test(text)) n += 1;
	return n;
}
function leadSearchVerdict({ used = 0, command = '', budget = LEAD_SEARCH_BUDGET } = {}) {
	const cap = Number.isInteger(budget) && budget >= 0 ? budget : LEAD_SEARCH_BUDGET;
	const now = leadSearchCount(command);
	if (now === 0) return null;
	if (!Number.isInteger(used) || used < 0 || used + now > cap) return { code: 'LEAD_SEARCH_BUDGET', why: asciiCap(`the lead's search budget is ${cap}; hand the search to a scanner or researcher`, 200) };
	return null;
}

// The mode of a lane or fence key in the base kit.config.json (origin/main), the one place a rollback is read from. An absent key,
// an unreadable file or any value but "enforce" reads as "shadow", the shipped default, so a missing key can never turn a gate on.
function baseConfigMode(cwd, key) {
	try {
		if (!cwd) return 'shadow';
		const r = gitRun(cwd, ['--no-replace-objects', 'show', 'origin/main:kit.config.json']);
		if (r.status !== 0) return 'shadow';
		const doc = JSON.parse(r.stdout);
		return doc && doc[key] === 'enforce' ? 'enforce' : 'shadow';
	} catch {
		return 'shadow';
	}
}

module.exports = { effectiveTierOf, tierCeilingVerdict, sweepCapVerdict, leadSearchCount, leadSearchVerdict, baseConfigMode, RECALL_LICENCE_LATCH, SWEEP_CAP, LEAD_SEARCH_BUDGET, check, lifted, GUARD_PATHS, idsOf, stageIsolatedUnitLock, normalizeTier4Id, isTier4, fallbackTable, evaluateSeatLicence, tripRecallLicenceLatch, emitC4PortabilityShadow, emitEffortPolicyShadow, SHADOW_CONFIG, isTier2OffloadExemptRole, TIER2_OFFLOAD_EXEMPT_ROLES, RANK1_STEPUP_OFFLOAD, deliverPreToolMemory, buildHookSeatTuple, verifySpawnMemoryGuards };
