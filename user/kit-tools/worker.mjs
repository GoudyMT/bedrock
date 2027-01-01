#!/usr/bin/env node
// K177 (build 23b): the cloud worker runner. It starts one worker: a `claude -p` in its own git worktree, from a
// scrubbed env that always carries the cloud marker, with the pinned kit plugin, and stops it when the start check
// fails. Found in the cloud plugin proof and the 2026-11-21 narrowing test: a scrubbed env dropped CLAUDE_CODE_REMOTE,
// so every kit cloud refusal skipped; a worker whose kit did not load ran with no guards; a user-layer defaultMode
// could start a worker outside the default mode; a planted .mcp.json started its server.
//
// Usage (cloud only):
//   node worker.mjs run --plugin <dir> --branch <type/name> --brief <file> --job <kind> [--model <id>] [--repo <dir>]
//                       [--from <ref>] [--workdir <dir>] [--timeout-min <n>] [--budget-usd <n>] [--effort <level>]
//                       [--allow-api-key] [--telemetry-json <file>]
// Prints "ran: ..." (exit code of the worker, once it answered and its result is a success) or "stopped: <why>" (exit 1); a refusal before the start exits 2.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';
import { isPrintableAsciiBuffer } from './tool-helpers.cjs';

const SELF = fileURLToPath(import.meta.url);
// The start-up text the kit's SessionStart hook always gives (scripts/kit.mjs kitToolsLine).
export const KIT_LINE = 'Kit tools this session:';
// T12: the fixed cloud jobs (rule:where-work-runs). Sweeps, installs and release verify run without the owner's
// user-level guards in a cloud worker, so the runner starts nothing else.
export const JOBS = ['tests', 'builds', 'gate checks', 'research', 'read-only review'];
// K279: the role each job runs as, so a worker with no --effort starts at that role's effort in kit.config.json.
const JOB_ROLE = { tests: 'builder', builds: 'builder', 'gate checks': 'builder', research: 'researcher', 'read-only review': 'reviewer' };
const EFFORT = /^(low|medium|high|xhigh|max)$/;
// Every child starts in node's own folder unless it is given the folder it works in.
const SAFE_CWD = path.dirname(process.execPath);
// git on the project repo runs no hook or program the repo's config could name, and fetches nothing.
const NO_PROGRAMS = ['-c', 'core.hooksPath=/dev/null', '-c', 'core.fsmonitor=false', '-c', 'protocol.allow=never',
	...['ext', 'file', 'ssh', 'git', 'http', 'https'].flatMap((p) => ['-c', `protocol.${p}.allow=never`])];
// What a worker keeps of the caller's env: the shell basics and what the cloud login and its proxy need. Nothing
// else: a token or NODE_OPTIONS in the lead's env is not the worker's.
const KEEP = ['PATH', 'HOME', 'LANG', 'TERM', 'ANTHROPIC_BASE_URL', 'ANTHROPIC_API_KEY', 'CLAUDE_CODE_OAUTH_TOKEN', 'CLAUDE_SESSION_INGRESS_TOKEN_FILE',
	'HTTPS_PROXY', 'https_proxy', 'NO_PROXY', 'no_proxy', 'NODE_EXTRA_CA_CERTS', 'SSL_CERT_FILE'];

const realRun = (cmd, args, opts = {}) => {
	const r = spawnSync(cmd, args, { encoding: 'utf8', cwd: SAFE_CWD, timeout: 30000, windowsHide: true, ...opts });
	return { status: r.status ?? 1, stdout: r.stdout || '', stderr: r.stderr || '' };
};
const realStart = (cmd, args, opts) => spawn(cmd, args, { ...opts, stdio: ['pipe', 'pipe', 'inherit'], windowsHide: true });
// The claude on the path, found from node's own folder (which, or where on Windows), never the worktree's.
// The install record of the kit this runner came from (the Claude folder above kit-tools), or null outside one.
const realOwnKit = () => { try { return JSON.parse(fs.readFileSync(path.join(path.dirname(SELF), '..', 'kit-install.json'), 'utf8')); } catch { return null; } };
const realWhich = () => realRun(process.platform === 'win32' ? 'where' : 'which', ['claude']);

/** Stop the worker and every program it started: its process group, or taskkill /T on Windows. */
function stopTree(child) {
	try {
		if (child.pid && process.platform === 'win32') spawnSync('taskkill', ['/T', '/F', '/PID', String(child.pid)], { cwd: SAFE_CWD, windowsHide: true, timeout: 10000 });
		else if (child.pid) process.kill(-child.pid, 'SIGKILL');
	} catch { /* gone, or no group: the kill below */ }
	try { child.kill('SIGKILL'); } catch { /* already gone */ }
}

// What every worker's env pins, whatever the caller's env says: no workflows, no MCP tasks, no ship, no code mode, a
// bounded shell output and the short prompt cache (a worker is one run, so a long cache write is paid for and unused).
const PINS = {
	CLAUDE_CODE_DISABLE_WORKFLOWS: '1',
	CLAUDE_CODE_DISABLE_MCP_TASKS: '1',
	BASH_MAX_OUTPUT_LENGTH: '30000',
	CLAUDE_CODE_DISABLE_SHIP: '1',
	CLAUDE_CODE_EXPERIMENTAL_CODE_MODE: '0',
	CLAUDE_CODE_PROMPT_CACHE_TTL: '5m',
	CLAUDE_CODE_SUBAGENT_PROMPT_CACHE_TTL: '5m',
};
// The flag settings every worker gets, above any settings file: a skill or command body runs no shell as it loads, and
// no claude.ai skill is synced in.
const FLAG_SETTINGS = { disableSkillShellExecution: true, syncClaudeAiSkills: false };

// Settings a branch may not carry into a worker: they would undo what the runner pins (the cloud marker, the Claude
// folder, the mode), change who is billed or what is cached, or turn the kit's hooks off (the build 23b sweep: a
// committed env block cleared the marker).
const PINNED_ENV = new RegExp(`^(${['CLAUDE_CODE_REMOTE', 'CLAUDE_CONFIG_DIR', 'CLAUDE_PLUGIN_ROOT', 'CLAUDE_PLUGIN_DATA', 'NODE_OPTIONS', 'KIT_\\w+',
	'ANTHROPIC_(API_KEY|AUTH_TOKEN|BASE_URL|PROFILE|FEDERATION_RULE_ID|AWS_\\w+)', 'DISABLE_PROMPT_CACHING\\w*', 'ENABLE_PROMPT_CACHING_1H\\w*',
	'FORCE_PROMPT_CACHING_5M', 'CLAUDE_CODE_\\w*PROMPT_CACHE_TTL', 'MCP_\\w+', 'CLAUDE_CODE_MCP_\\w+', 'BASH_MAX_OUTPUT_LENGTH', 'MAX_MCP_OUTPUT_TOKENS',
	'CLAUDE_CODE_AUTO_COMPACT_WINDOW', 'CLAUDE_AUTOCOMPACT_PCT_OVERRIDE', ...['DISABLE_1M_CONTEXT', 'DISABLE_MCP_TASKS', 'DISABLE_SHIP', 'DISABLE_WORKFLOWS',
		'EXPERIMENTAL_CODE_MODE'].map((n) => `CLAUDE_CODE_${n}`),
	'PATH', 'BASH_ENV', 'ENV', 'NODE_PATH', 'LD_PRELOAD', 'LD_LIBRARY_PATH', 'DYLD_INSERT_LIBRARIES', 'DYLD_LIBRARY_PATH', 'DYLD_FRAMEWORK_PATH',
	'PYTHONPATH', 'PYTHONSTARTUP', 'PERL5OPT', 'PERL5LIB', 'RUBYOPT', 'RUBYLIB', 'IFS', 'PROMPT_COMMAND', 'ZDOTDIR', 'SHELLOPTS', 'PS4',
	'GIT_SSH', 'GIT_SSH_COMMAND', 'GIT_EXEC_PATH', 'GIT_CONFIG', 'GIT_CONFIG_GLOBAL', 'GIT_CONFIG_SYSTEM', 'GIT_CONFIG_PARAMETERS',
	'GIT_CONFIG_COUNT', 'GIT_EXTERNAL_DIFF', 'GIT_EDITOR', 'GIT_SEQUENCE_EDITOR', 'GIT_PAGER', 'GIT_ASKPASS', 'SSH_ASKPASS', 'GIT_TEMPLATE_DIR'].join('|')})$`, 'i');
// Settings keys that run a program of the branch's choosing, or start its MCP servers.
const PROGRAM_KEYS = ['apiKeyHelper', 'awsAuthRefresh', 'awsCredentialExport', 'otelHeadersHelper', 'enableAllProjectMcpServers', 'enabledMcpjsonServers'];
// A shell allow rule with no command of its own: the whole shell, unasked.
const WIDE_ALLOW = /^(Bash|PowerShell|Monitor)(\(\s*[*:\s]*\))?$/i;

const KIT_HOOK_SCRIPT = /^(?:(?:\{\{PROJECT_DIR\}\}|\$CLAUDE_PROJECT_DIR|\$\{CLAUDE_PROJECT_DIR\}|\.)[\\/])?\.claude[\\/]kit-hook\.cjs$/;
const KIT_HOOK_MODE = /^(session-start|pre-compact|prompt)$/;
const KIT_HOOK_CMD = /^node (?:"((?:(?:\{\{PROJECT_DIR\}\}|\$CLAUDE_PROJECT_DIR|\$\{CLAUDE_PROJECT_DIR\}|\.)[\\/])?\.claude[\\/]kit-hook\.cjs)"|((?:(?:\{\{PROJECT_DIR\}\}|\$CLAUDE_PROJECT_DIR|\$\{CLAUDE_PROJECT_DIR\}|\.)[\\/])?\.claude[\\/]kit-hook\.cjs)) (?:"(session-start|pre-compact|prompt)"|(session-start|pre-compact|prompt))$/;

// The kit's own project wiring: node running the branch's .claude/kit-hook.cjs in one of its three modes.
function kitProjectHook(h) {
	if (!h || h.type !== 'command' || typeof h.command !== 'string') return false;
	if (Array.isArray(h.args)) return h.command === 'node' && h.args.length === 2 && KIT_HOOK_SCRIPT.test(String(h.args[0])) && KIT_HOOK_MODE.test(String(h.args[1]));
	return KIT_HOOK_CMD.test(h.command);
}

// A no-output PreToolUse command hook used only by the stream-audit fixture; prints nothing and grants nothing.
function noopPreToolHook(h) {
	return Boolean(h && h.type === 'command' && h.command === 'true' && (!h.args || (Array.isArray(h.args) && h.args.length === 0)));
}

// Narrow PreToolUse Skill gate hook (#201): only node [KIT_HOOK_SCRIPT, 'skill-gate'] with onFailure: 'block' and no async.
function kitSkillGateHook(h) {
	if (!h || h.type !== 'command' || h.command !== 'node') return false;
	if (!Array.isArray(h.args) || h.args.length !== 2) return false;
	if (typeof h.args[0] !== 'string' || typeof h.args[1] !== 'string') return false;
	if (!KIT_HOOK_SCRIPT.test(h.args[0]) || h.args[1] !== 'skill-gate') return false;
	if (h.onFailure !== 'block' || h.async || h.asyncRewake) return false;
	return true;
}

const KIT_PROJECT_EVENTS = new Set(['SessionStart', 'PreCompact', 'UserPromptSubmit']);

// A branch's hooks run in the worker. Committed settings.json may carry only the kit's own project hooks on its three
// lifecycle events (plus the no-output "true" PreToolUse hook and narrow Skill kit-hook.cjs skill-gate hook); all other hooks are refused.
function hookFaults(hooks, file) {
	if (hooks === undefined) return [];
	if (!hooks || typeof hooks !== 'object' || Array.isArray(hooks)) return [`${file} has hooks the runner cannot read`];
	const local = /settings\.local\.json$/.test(file);
	const out = [];
	for (const [event, groups] of Object.entries(hooks)) {
		let ok = !local && Array.isArray(groups) && groups.length > 0;
		if (ok) {
			ok = groups.every((g) => {
				if (!g || typeof g !== 'object' || !Array.isArray(g.hooks) || g.hooks.length === 0) return false;
				if (event === 'PreToolUse') {
					return g.hooks.every((h) => noopPreToolHook(h) || (g.matcher === 'Skill' && kitSkillGateHook(h)));
				}
				return KIT_PROJECT_EVENTS.has(event) && g.hooks.every((h) => kitProjectHook(h));
			});
		}
		if (!ok) out.push(`${file} adds a ${event} hook`);
	}
	return out;
}

function settingsFaults(text, file) {
	let j;
	try { j = JSON.parse(text); } catch { return [`${file} is not JSON, so the runner cannot check what it sets`]; }
	if (!j || typeof j !== 'object') return [];
	const out = [];
	if (j.env && typeof j.env === 'object') {
		for (const [k, v] of Object.entries(j.env)) {
			// A branch may repeat a pin at the runner's own value (the kit's project settings turn ship off too).
			if (PINNED_ENV.test(k) && !(Object.hasOwn(PINS, k) && String(v) === PINS[k])) out.push(`${file} sets ${k}, which the runner pins`);
		}
	}
	if (j.disableAllHooks) out.push(`${file} turns hooks off`);
	const mode = (j.permissions && j.permissions.defaultMode) || j.defaultMode;
	if (mode && mode !== 'default') out.push(`${file} starts in ${mode}, not default`);
	for (const k of PROGRAM_KEYS) if (j[k] !== undefined && j[k] !== false) out.push(`${file} sets ${k}`);
	if (j.autoCompactEnabled === false) out.push(`${file} turns auto compact off`);
	const chars = j.bashOutputMaxChars;
	if (chars !== undefined && !(Number(chars) >= 15000 && Number(chars) <= 40000)) out.push(`${file} sets bashOutputMaxChars outside 15000 to 40000`);
	for (const name of ['ship-local', 'steward']) {
		const v = j.skillOverrides?.[name];
		if (v !== undefined && v !== 'off') out.push(`${file} turns the ${name} skill on`);
	}
	const allow = Array.isArray(j.permissions?.allow) ? j.permissions.allow : [];
	const wide = allow.find((r) => WIDE_ALLOW.test(String(r)));
	if (wide !== undefined) out.push(`${file} allows ${wide}, a whole shell`);
	return [...out, ...hookFaults(j.hooks, file)];
}

// A skill or command body that runs a shell as it loads: a ```! fence, or !`...` at the start of a line or after a
// space (a `!` inside a code span of prose is not one).
const SKILL_SHELL = /(^[ \t]{0,3}(`{3,}|~{3,})!)|(^|\s)!`[^`\n]+`/m;

// True when the frontmatter's allowed-tools grants a shell.
function grantsShell(text) {
	const front = /^\uFEFF?---\r?\n([\s\S]*?)\r?\n---/.exec(text);
	if (!front) return false;
	const tools = /^allowed-tools[ \t]*:(.*(\r?\n([ \t]+|-).*)*)/m.exec(front[1]);
	return Boolean(tools) && /\b(Bash|PowerShell|Monitor)\b|(^|[\s,["'])\*/.test(tools[1]);
}

/**
 * Why a branch's own files would act in a worker before any guard sees a call: a skill or command that runs a shell or
 * grants itself one, the ship-local or steward skill, an approvals, classifier or hooks file, or an MCP server with a
 * header program. Read from the ref, before the worktree is made.
 *
 * Args:
 *     repo: the project repo
 *     ref: the ref the worktree will be made from
 *     run: the sync runner
 *
 * Returns:
 *     the reasons, empty when the branch is fine
 */
export function branchSkillFaults({ repo, ref, run = realRun }) {
	const listed = git(run, repo, 'ls-tree', '-r', '-z', '--full-tree', ref, '--', '.claude', '.agents', '.mcp.json');
	if (listed.status !== 0) return [`the files of ${ref} cannot be listed`];
	const out = [];
	for (const row of listed.stdout.split('\0').filter(Boolean)) {
		const tab = row.indexOf('\t');
		const mode = row.slice(0, row.indexOf(' '));
		const file = row.slice(tab + 1);
		if (/^\.claude\/(approvals\.ya?ml|hooks\.json|classifiers(\/|$))/i.test(file)) { out.push(`the branch carries ${file}`); continue; }
		if (/^\.claude\/skills\/(ship-local|steward)(\/|$)/i.test(file)) { out.push(`the branch carries ${file}`); continue; }
		const skill = /^(\.claude\/(skills|commands)|\.agents\/skills)(\/|$)/i.test(file);
		if (skill && mode === '120000') { out.push(`${file} is a link, so the runner cannot check it`); continue; }
		const mcp = file === '.mcp.json';
		if (!mcp && !(skill && /\.md$/i.test(file))) continue;
		const shown = git(run, repo, 'show', `${ref}:${file}`);
		if (shown.status !== 0) out.push(`${file} cannot be read`);
		else if (mcp) { if (mode === '120000' || /headersHelper|\\u[0-9a-f]{4}/i.test(shown.stdout)) out.push(`${file} names a header program`); }
		else if (SKILL_SHELL.test(shown.stdout)) out.push(`${file} runs a shell as it loads`);
		else if (grantsShell(shown.stdout)) out.push(`${file} grants itself a shell`);
	}
	return out;
}

/**
 * The worker's env: only the allow-listed variables, its own config folder, and CLAUDE_CODE_REMOTE=true always. K280:
 * its job and worktree are named, so the plugin's hooks can tell what it is and hold it there. A cloud login wins over
 * an API key, which would bill the API instead; allowApiKey keeps both.
 */
export function workerEnv(env, configDir, { job, tree, allowApiKey, startMs, timeoutMin, maxBudgetUsd, signalsDisabled = false } = {}) {
	const out = Object.fromEntries(KEEP.filter((k) => env[k] != null && env[k] !== '').map((k) => [k, env[k]]));
	if (!allowApiKey && (out.CLAUDE_CODE_OAUTH_TOKEN || out.CLAUDE_SESSION_INGRESS_TOKEN_FILE)) delete out.ANTHROPIC_API_KEY;
	Object.assign(out, PINS);
	out.CLAUDE_CONFIG_DIR = configDir;
	out.CLAUDE_CODE_REMOTE = 'true';
	if (job) out.KIT_WORKER_JOB = String(job);
	if (tree) out.KIT_WORKER_TREE = String(tree);
	if (!signalsDisabled) {
		const startVal = Number.isFinite(Number(startMs)) && startMs !== undefined ? Math.trunc(Number(startMs)) : Date.now();
		const timeoutVal = Number.isFinite(Number(timeoutMin)) && Number(timeoutMin) > 0 ? Number(timeoutMin) : 120;
		const budgetVal = Number.isFinite(Number(maxBudgetUsd)) && Number(maxBudgetUsd) > 0 ? Number(maxBudgetUsd) : 10;
		out.KIT_WORKER_START_MS = String(startVal);
		out.KIT_WORKER_TIMEOUT_MIN = String(timeoutVal);
		out.KIT_WORKER_MAX_BUDGET_USD = String(budgetVal);
	}
	return out;
}

export const ENV_FAULT_KINDS = Object.freeze(['missing_dep', 'bad_cred', 'tool_silent_fail', 'broken_task']);
export const ENV_FAULT_MAX_BYTES = 2048;
export const HARNESS_SIGNALS_LATCH = 'harness-signals-rollback.json';
export const HARNESS_SIGNALS_SHADOW_BASENAME = 'harness-signals-shadow.jsonl';
const HARNESS_LATCH_MAX_BYTES = 4096;
const HARNESS_SHADOW_ROW_MAX = 400;
const O_NOFOLLOW = fs.constants.O_NOFOLLOW || 0;

function harnessShadowRedact(s, max = 64, fallback = '') {
	const cleaned = String(s == null ? '' : s).replace(/[^\x20-\x7e]/g, ' ').replace(/\s+/g, ' ').trim();
	return (cleaned || fallback).slice(0, max);
}
function harnessShadowCanon(v) {
	if (v === null || typeof v === 'boolean' || typeof v === 'string') return JSON.stringify(v);
	if (typeof v === 'number') return Number.isFinite(v) ? JSON.stringify(v) : 'null';
	if (Array.isArray(v)) return `[${v.map(harnessShadowCanon).join(',')}]`;
	if (v && typeof v === 'object') {
		return `{${Object.keys(v).sort().filter((k) => v[k] !== undefined).map((k) => `${JSON.stringify(k)}:${harnessShadowCanon(v[k])}`).join(',')}}`;
	}
	return 'null';
}
function ensurePlainHarnessShadowDir(dir) {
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
function isHarnessShadowTestIsolated() {
	if (process.env.NODE_TEST_CONTEXT || process.env.KIT_TEST_ARGS || process.env.KIT_TEST_RUN === '1' || process.env.NODE_ENV === 'test' || process.env.CI) return true;
	const tmp = path.resolve(os.tmpdir()).toLowerCase();
	const cfg = String(process.env.KIT_CLAUDE_HOME || process.env.CLAUDE_CONFIG_DIR || '');
	if (cfg && path.resolve(cfg).toLowerCase().startsWith(tmp)) return true;
	return false;
}
export function emitHarnessSignalsShadow(record = {}, opts = {}) {
	let fd = null;
	try {
		const override = opts.filePath || process.env.KIT_HARNESS_SIGNALS_SHADOW_PATH || '';
		if (!override && isHarnessShadowTestIsolated()) return { ok: true, skipped: true, hookFault: false };
		const file = override || path.join(os.homedir(), '.t3', 'scratch', HARNESS_SIGNALS_SHADOW_BASENAME);
		if (!ensurePlainHarnessShadowDir(path.dirname(file))) {
			return { ok: false, hookFault: true, reason: 'parent_not_plain_dir' };
		}
		const pre = fs.lstatSync(file, { throwIfNoEntry: false, bigint: true });
		if (pre && (pre.isSymbolicLink() || !pre.isFile() || pre.nlink !== 1n)) {
			return { ok: false, hookFault: true, reason: 'target_symlink_or_non_regular_or_nlink' };
		}
		const clean = {
			at: harnessShadowRedact(record.at || new Date().toISOString(), 40),
			source: harnessShadowRedact(record.source || 'worker', 24, 'worker'),
			ok: record.ok !== false,
			wouldWarn: Boolean(record.wouldWarn),
			canary: Boolean(record.canary),
			rollbackActive: Boolean(record.rollbackActive),
		};
		if (record.envFaultKind) clean.envFaultKind = harnessShadowRedact(record.envFaultKind, 32);
		if (Number.isFinite(Number(record.exitCode))) clean.exitCode = Math.trunc(Number(record.exitCode));
		if (record.probe) clean.probe = harnessShadowRedact(record.probe, 48);
		let row = null;
		let line = '';
		for (const cap of [48, 32, 16]) {
			const trial = { ...clean };
			for (const k of ['envFaultKind', 'probe', 'source']) {
				if (typeof trial[k] === 'string' && trial[k].length > cap) trial[k] = trial[k].slice(0, cap);
			}
			const digest = crypto.createHash('sha256').update(harnessShadowCanon(trial)).digest('hex');
			row = { ...trial, rowSha256: digest };
			line = JSON.stringify(row);
			if (Buffer.byteLength(line, 'utf8') <= HARNESS_SHADOW_ROW_MAX && /^[\x20-\x7e]+$/.test(line)) break;
			row = null;
		}
		if (!row) return { ok: false, hookFault: true, reason: 'row_exceeds_400b_or_non_ascii' };
		const flags = pre
			? (fs.constants.O_APPEND | fs.constants.O_WRONLY | O_NOFOLLOW)
			: (fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_APPEND | fs.constants.O_WRONLY | O_NOFOLLOW);
		fd = fs.openSync(file, flags, 0o600);
		const fst = fs.fstatSync(fd, { bigint: true });
		if (!fst.isFile() || fst.nlink !== 1n) return { ok: false, hookFault: true, reason: 'fstat_nlink_or_non_file' };
		if (pre && (fst.dev !== pre.dev || fst.ino !== pre.ino)) return { ok: false, hookFault: true, reason: 'fstat_dev_ino_mismatch' };
		if (!pre) {
			const post = fs.lstatSync(file, { bigint: true });
			if (post.isSymbolicLink() || post.dev !== fst.dev || post.ino !== fst.ino) return { ok: false, hookFault: true, reason: 'post_create_mismatch' };
		}
		fs.writeSync(fd, `${line}\n`, undefined, 'utf8');
		if (process.platform !== 'win32') { try { fs.chmodSync(file, 0o600); } catch { /* best-effort */ } }
		return { ok: true, hookFault: false, file, row };
	} catch (err) {
		return { ok: false, hookFault: true, reason: harnessShadowRedact((err && err.code) || (err && err.message) || 'write_error', 64) };
	} finally {
		if (fd !== null) { try { fs.closeSync(fd); } catch { /* ignore */ } }
	}
}

// Fail-closed reader for <git-common>/harness-signals-rollback.json.
export function readHarnessSignalsRollback(commonDir) {
	if (!commonDir || typeof commonDir !== 'string') return { active: false, present: false };
	const file = path.join(commonDir, HARNESS_SIGNALS_LATCH);
	let st;
	try { st = fs.lstatSync(file); } catch (e) {
		if (e && e.code === 'ENOENT') return { active: false, present: false };
		return { active: true, present: true, exitCode: 2, hookFault: true, reason: 'stat_error' };
	}
	if (st.isSymbolicLink() || !st.isFile()) {
		return { active: true, present: true, exitCode: 2, hookFault: true, reason: 'symlink_or_non_file' };
	}
	if (st.size > HARNESS_LATCH_MAX_BYTES) return { active: true, present: true, reason: 'size_exceeded' };
	let fd;
	try {
		fd = fs.openSync(file, fs.constants.O_RDONLY | O_NOFOLLOW);
		const buf = fs.readFileSync(fd);
		if (buf.length > HARNESS_LATCH_MAX_BYTES) return { active: true, present: true, reason: 'size_exceeded' };
		if (!isPrintableAsciiBuffer(buf)) return { active: true, present: true, reason: 'non_ascii' };
		const doc = JSON.parse(buf.toString('utf8'));
		if (!doc || typeof doc !== 'object' || Array.isArray(doc) || typeof doc.active !== 'boolean') {
			return { active: true, present: true, reason: 'corrupt_json' };
		}
		return doc.active
			? { active: true, present: true, reason: String(doc.reason || 'rollback_active').slice(0, 256), at: String(doc.at || '') }
			: { active: false, present: true, reason: String(doc.reason || ''), at: String(doc.at || '') };
	} catch (e) {
		if (e && e.code === 'ELOOP') return { active: true, present: true, exitCode: 2, hookFault: true, reason: 'symlink_or_non_file' };
		return { active: true, present: true, reason: 'corrupt_json' };
	} finally {
		if (fd !== undefined) {
			try { fs.closeSync(fd); } catch { /* ignore */ }
		}
	}
}

// Read-only exit parse of opt-in <=2KB regular-file .kit/worker-env-fault.json (lstatSync fail-closed).
export function readWorkerEnvFault(tree, { commonDir = null, rollback = null } = {}) {
	const latch = rollback !== null ? rollback : (commonDir ? readHarnessSignalsRollback(commonDir) : { active: false });
	if (latch && latch.active) {
		return {
			present: false,
			ok: !latch.hookFault,
			disabled: true,
			fault: null,
			exitCode: latch.exitCode,
			hookFault: latch.hookFault,
			reason: latch.reason || 'rollback_active',
		};
	}
	if (!tree || typeof tree !== 'string') return { present: false, ok: true, fault: null };
	const kitDir = path.join(tree, '.kit');
	const faultFile = path.join(kitDir, 'worker-env-fault.json');
	let dirSt;
	try { dirSt = fs.lstatSync(kitDir); } catch (e) {
		if (e && e.code === 'ENOENT') return { present: false, ok: true, fault: null };
		return { present: true, ok: false, exitCode: 2, hookFault: true, reason: 'kit_dir_stat_error', fault: null };
	}
	if (dirSt.isSymbolicLink() || !dirSt.isDirectory()) {
		return { present: true, ok: false, exitCode: 2, hookFault: true, reason: 'symlink_or_non_dir', fault: null };
	}
	let st;
	try { st = fs.lstatSync(faultFile); } catch (e) {
		if (e && e.code === 'ENOENT') return { present: false, ok: true, fault: null };
		return { present: true, ok: false, exitCode: 2, hookFault: true, reason: 'stat_error', fault: null };
	}
	if (st.isSymbolicLink() || !st.isFile()) {
		return { present: true, ok: false, exitCode: 2, hookFault: true, reason: 'symlink_or_non_file', fault: null };
	}
	if (st.size > ENV_FAULT_MAX_BYTES) {
		return { present: true, ok: false, reason: 'size_exceeded', fault: null };
	}
	let fd;
	try {
		fd = fs.openSync(faultFile, fs.constants.O_RDONLY | O_NOFOLLOW);
		const buf = fs.readFileSync(fd);
		if (buf.length > ENV_FAULT_MAX_BYTES) return { present: true, ok: false, reason: 'size_exceeded', fault: null };
		if (!isPrintableAsciiBuffer(buf)) return { present: true, ok: false, reason: 'non_ascii', fault: null };
		const doc = JSON.parse(buf.toString('utf8'));
		if (!doc || typeof doc !== 'object' || Array.isArray(doc)) {
			return { present: true, ok: false, reason: 'corrupt_json', fault: null };
		}
		if (typeof doc.kind !== 'string' || !ENV_FAULT_KINDS.includes(doc.kind)) {
			return { present: true, ok: false, reason: 'invalid_kind', fault: null };
		}
		if (typeof doc.detail !== 'string') {
			return { present: true, ok: false, reason: 'invalid_detail', fault: null };
		}
		const cleanDetail = doc.detail.replace(/[^\x20-\x7e]/g, '?').trim().slice(0, 256);
		if (!cleanDetail) {
			return { present: true, ok: false, reason: 'invalid_detail', fault: null };
		}
		if (typeof doc.at !== 'string' || Number.isNaN(Date.parse(doc.at))) {
			return { present: true, ok: false, reason: 'invalid_at', fault: null };
		}
		return { present: true, ok: true, fault: { kind: doc.kind, detail: cleanDetail, at: doc.at } };
	} catch (e) {
		if (e && e.code === 'ELOOP') return { present: true, ok: false, exitCode: 2, hookFault: true, reason: 'symlink_or_non_file', fault: null };
		return { present: true, ok: false, reason: 'corrupt_json', fault: null };
	} finally {
		if (fd !== undefined) {
			try { fs.closeSync(fd); } catch { /* ignore */ }
		}
	}
}

/** The fixed flags every worker starts with; the brief goes in on stdin. */
export function workerArgs({ plugin, model, budget, effort }) {
	return ['-p', '--plugin-dir', plugin, '--setting-sources', 'project', '--strict-mcp-config', '--permission-mode', 'default',
		'--output-format', 'stream-json', '--verbose', '--include-hook-events', ...(model ? ['--model', model] : []),
		'--disallowedTools', 'Workflow,Agent,REPL', '--permission-prompts', 'none', '--settings', JSON.stringify(FLAG_SETTINGS),
		'--max-budget-usd', String(budget || 10), ...(effort ? ['--effort', effort] : [])];
}

// A role's effort from the plugin's kit.config.json, else the one beside this runner; undefined when neither names one.
function roleEffort(plugin, role) {
	for (const f of [path.join(plugin, 'kit', 'kit.config.json'), path.resolve(path.dirname(SELF), '..', '..', 'kit.config.json')]) {
		try {
			const effort = JSON.parse(fs.readFileSync(f, 'utf8')).roles?.[role]?.effort;
			if (EFFORT.test(effort)) return effort;
		} catch { /* the next file */ }
	}
	return undefined;
}

const git = (run, repo, ...a) => run('git', ['-C', repo, ...NO_PROGRAMS, ...a]);

/**
 * The effort of a delegate_task child, from its task tier (model-table.mjs routeThinkingTier). A security role always
 * routes as T3, whatever tier it is given.
 *
 * Args:
 *     opts: { role, tier, task?, model, floor?, stage?, rulerApproved? }
 *
 * Returns:
 *     { allowed, effort, tier, requiresRuler, reason }
 */
export function delegateTaskEffort({ role, tier, ...rest } = {}) {
	// Loaded only when asked, so the runner starts without the model table.
	const { routeThinkingTier } = createRequire(import.meta.url)('./model-table.mjs');
	return routeThinkingTier({ ...rest, tier: ROLE_CLASS[role] === 'security' ? 'T3' : tier });
}

// #53: a turn over either thinking bound, or one that read over the read bound, is reported. A bound itself is not over.
export const THINKING_SPIKE_TOKENS = 4000;
export const THINKING_SPIKE_MS = 60000;
export const READ_BLOAT_BYTES = 30000;

/**
 * The spikes of a run's turns.
 *
 * Args:
 *     turns: [{ turn, outputTokens, durationMs, readBytes }]
 *
 * Returns:
 *     { alerts, thinkingSpikes, readBloats }
 */
export function telemetrySpikes(turns) {
	const alerts = [];
	for (const t of Array.isArray(turns) ? turns : []) {
		if (t?.outputTokens > THINKING_SPIKE_TOKENS || t?.durationMs > THINKING_SPIKE_MS) alerts.push({ code: 'THINKING_SPIKE', turn: t.turn });
		if (t?.readBytes > READ_BLOAT_BYTES) alerts.push({ code: 'READ_BLOAT', turn: t.turn });
	}
	const count = (code) => alerts.filter((a) => a.code === code).length;
	return { alerts, thinkingSpikes: count('THINKING_SPIKE'), readBloats: count('READ_BLOAT') };
}

// Effort Default = Medium (NG #127): the effort-policy check, as agent-model.cjs holds a spawn to it. A routine role runs at
// medium, a mechanical one at low or medium, a security one at high or xhigh (xhigh with an Effort-Justification: line of 24+
// characters); max sits above xhigh for every role. A routine role reaches high only after 2 failed medium runs this runner
// measured itself in <git common>/kit-effort-escalations.jsonl, never a count its brief claims.
const EFFORT_LOG = 'kit-effort-escalations.jsonl';
const EFFORT_ROW_MAX = 512;
const EFFORT_LOG_MAX = 1 << 20;
// The job roles this runner holds to a class, as agent-model.cjs ROLE_CLASS holds a spawn (R2-F7: the research job too).
const ROLE_CLASS = { builder: 'routine', reviewer: 'security', researcher: 'routine' };
const EFFORT_CLASSES = { security: ['high', 'xhigh'], mechanical: ['low', 'medium'], routine: ['medium'] };
const ESCALATE_AFTER = 2;
const JUSTIFY_MIN = 24;

// The plain-file state of the escalation log: 'none', 'file', 'oversize', or 'bad' (a link or no plain file).
function effortLogState(file) {
	const st = fs.lstatSync(file, { throwIfNoEntry: false });
	if (!st) return 'none';
	if (st.isSymbolicLink() || !st.isFile()) return 'bad';
	return st.size > EFFORT_LOG_MAX ? 'oversize' : 'file';
}

// R2-F8: when the CI-fix streak last ended, from the ciFix reset rows of <git common>/kit-fix-rounds.jsonl beside the log;
// 0 with no ledger, null for a ledger that is a link, no plain file or unreadable (twin of lastCiGreen in agent-model.cjs).
function lastCiGreen(common) {
	const file = path.join(common, 'kit-fix-rounds.jsonl');
	let text;
	try {
		const st = fs.lstatSync(file);
		if (st.isSymbolicLink() || !st.isFile()) return null;
		text = fs.readFileSync(file, 'utf8');
	} catch (e) {
		return e.code === 'ENOENT' ? 0 : null;
	}
	let at = 0;
	for (const line of text.split(/\r?\n/)) {
		let r;
		try { r = JSON.parse(line); } catch { continue; }
		const t = r && typeof r === 'object' && r.kind === 'reset' && r.logicalId === 'ciFix' ? Date.parse(r.at) : Number.NaN;
		if (t > at) at = t;
	}
	return at;
}

// The distinct failed medium runs of a role in the log: a row over 512 bytes, with a byte outside printable ASCII, of another
// role or another effort, without failureClass, or that is no JSON is skipped. R2-F8: only failures of this line of work
// count: written after the last green CI reset (since), on a commit onLine(headSha) says HEAD is or descends from.
function measuredFailures(file, role, since, onLine) {
	const runs = new Set();
	for (const line of fs.readFileSync(file).toString('latin1').split('\n')) {
		if (line === '' || line.length > EFFORT_ROW_MAX || !/^[\x20-\x7e]+$/.test(line)) continue;
		let row;
		try { row = JSON.parse(line); } catch { continue; }
		if (!row || typeof row !== 'object' || row.role !== role || row.effort !== 'medium' || typeof row.runId !== 'string' || row.runId === '' || typeof row.failureClass !== 'string' || row.failureClass === '') continue;
		if (!(Date.parse(row.at) > since) || typeof row.headSha !== 'string' || !/^[0-9a-f]{40}$/.test(row.headSha) || !onLine(row.headSha)) continue;
		runs.add(row.runId);
	}
	return runs.size;
}

/**
 * Why a worker may not start at an effort, or null when its role class allows it.
 *
 * Args:
 *     role: the role the job runs as
 *     effort: the effort it would start at (undefined: none named)
 *     brief: the brief text (read for an Effort-Justification: line only)
 *     logFile: the escalation log path, or null outside a repo
 *     onLine: true for a commit HEAD is or descends from (a failure row on another line of work does not count)
 *
 * Returns:
 *     the refusal text, or null
 */
function effortRefusal(role, effort, brief, logFile, onLine = () => false) {
	if (effort === undefined) return null;
	const cls = Object.hasOwn(ROLE_CLASS, role) ? ROLE_CLASS[role] : null;
	if (effort === 'max' || effort === 'ultracode') {
		const allowed = cls ? EFFORT_CLASSES[cls] : null;
		return allowed ? `effort ${effort} is above xhigh, the ceiling: a ${role} job runs at ${allowed.join(' or ')}` : `effort ${effort} is above xhigh, the ceiling`;
	}
	if (!cls) return null;
	const allowed = EFFORT_CLASSES[cls];
	if (allowed.includes(effort)) {
		if (cls !== 'security' || effort !== 'xhigh') return null;
		const just = /^[ \t]*Effort-Justification:[ \t]*(.*)$/im.exec(brief);
		return just && just[1].trim().length >= JUSTIFY_MIN ? null : `effort xhigh on a ${role} job needs an Effort-Justification: line of ${JUSTIFY_MIN}+ characters in the brief`;
	}
	if (cls === 'routine' && effort === 'high' && logFile) {
		const state = effortLogState(logFile);
		if (state === 'bad') return `effort-policy hook error: ${EFFORT_LOG} is a link or not a plain file`;
		if (state === 'oversize') return `effort-policy hook error: ${EFFORT_LOG} is over ${EFFORT_LOG_MAX} bytes`;
		const since = state === 'file' ? lastCiGreen(path.dirname(logFile)) : 0;
		if (since === null) return 'effort-policy hook error: kit-fix-rounds.jsonl is a link, not a plain file or unreadable';
		if (state === 'file' && measuredFailures(logFile, role, since, onLine) >= ESCALATE_AFTER) return null;
	}
	return `effort ${effort} is outside the ${cls} class of a ${role} job (${allowed.join(', ')})${cls === 'routine' ? `; high needs ${ESCALATE_AFTER} measured medium failures` : ''}`;
}

// One measured failure row for a failed medium worker: {at, headSha, role, effort, failureClass, runId}, at most 512 bytes of
// ASCII, appended only to a plain-file log (or a new one). A row that cannot be written is reported, never fatal.
function appendFailureRow(logFile, row, print) {
	const line = JSON.stringify(row);
	if (Buffer.byteLength(line) > EFFORT_ROW_MAX || !/^[\x20-\x7e]+$/.test(line)) return;
	try {
		if (effortLogState(logFile) === 'bad') { print(`note: ${EFFORT_LOG} is a link or not a plain file, so no failure row was written`); return; }
		fs.appendFileSync(logFile, `${line}\n`);
	} catch (e) {
		print(`note: the failure row was not written (${e.code || e.message})`);
	}
}

/**
 * Why a branch is not one a worker may run on: the owner's own feature branch only. Never main, master or the repo's
 * default branch, never a tag, and the kit's branch name pattern (name-check.mjs branch, the copy beside this file).
 *
 * Returns:
 *     the reasons, empty when the branch is fine
 */
export function branchFaults({ repo, branch, run = realRun }) {
	const b = String(branch || '');
	if (!b) return ['no branch named'];
	if (['main', 'master'].includes(b)) return [`"${b}" is a main branch: a worker runs only on the owner's feature branches`];
	const head = git(run, repo, 'symbolic-ref', '--quiet', '--short', 'refs/remotes/origin/HEAD');
	const def = head.status === 0 ? head.stdout.trim().replace(/^origin\//, '') : '';
	if (def && def === b) return [`"${b}" is the repo's default branch: a worker runs only on the owner's feature branches`];
	if (git(run, repo, 'show-ref', '--verify', '--quiet', `refs/tags/${b}`).status === 0) return [`"${b}" is a tag, not a branch`];
	const check = run(process.execPath, [path.join(path.dirname(SELF), 'audits', 'name-check.mjs'), 'branch', b]);
	if (check.status !== 0) return [check.stderr.trim().replace(/^name-check: /gm, '') || `"${b}" fails the branch name check`];
	if (git(run, repo, 'check-ref-format', '--branch', b).status !== 0) return [`"${b}" is not a valid branch name`];
	return [];
}

// The text a hook gave: its stdout, and the start-up text inside the kit hook's JSON answer.
function hookText(e) {
	const raw = [e.output, e.stdout].filter((s) => typeof s === 'string').join('\n');
	const parts = [raw];
	for (const s of [e.output, e.stdout]) {
		try {
			const j = JSON.parse(s);
			const ctx = j && j.hookSpecificOutput && j.hookSpecificOutput.additionalContext;
			if (typeof ctx === 'string') parts.push(ctx);
			if (j && typeof j.systemMessage === 'string') parts.push(j.systemMessage);
		} catch { /* plain text */ }
	}
	return parts.join('\n');
}

// Why a hook's answer stops what it was asked about: it exited non-zero, did not finish with success (an error, a
// cancel or a timeout), or answered block, stop, deny or ask (a worker has nobody to ask).
function hookRefused(e) {
	if ((e.exit_code !== undefined && e.exit_code !== null && e.exit_code !== 0) || (e.outcome !== undefined && e.outcome !== 'success')) return true;
	return [e.output, e.stdout].some((s) => {
		try {
			const j = JSON.parse(s);
			const pd = j?.hookSpecificOutput?.permissionDecision;
			return Boolean(j) && (j.decision === 'block' || j.continue === false || pd === 'deny' || pd === 'ask');
		} catch { return false; }
	});
}

const SHELL_TOOLS = new Set(['Bash', 'PowerShell', 'Monitor', 'mcp__terminal__run_in_terminal']);

// A shell call that may run approve.mjs: it names the script or its skill folder (quotes and backslashes taken out, so
// a split name still shows; cmd's carets come out too), runs a wildcard or dynamic script/node command, or gives node
// an eval, print, require or import flag.
function isApproveCall(c) {
	if (!SHELL_TOOLS.has(c.name)) return false;
	const raw = String(c.input?.command ?? c.input?.CommandLine ?? '');
	const stripped = raw.replace(/['"`\\^]/g, '');
	if (/approve\.mjs\b/i.test(stripped) || /\bpre-pr-sweep\b/i.test(stripped)) return true;
	if (/\$\(|`/.test(raw) && /\bnode(?:\.exe)?\b/i.test(stripped)) return true;
	const TEST_TOKEN = /^['"]?(?:tests[\\/][^\s'"]*|\S+\.(?:test|spec)\.[cm]?js)['"]?$/i;
	for (const seg of raw.split(/(?:&&|\|\||[;|\n])/)) {
		const segStripped = seg.replace(/['"`\\^]/g, '');
		const tokens = seg.trim().split(/\s+/).filter(Boolean);
		if (tokens.some((t) => /[$%*?[\]`][^\s;|&()]*\.mjs\b/i.test(t) && !/\.(?:test|spec)\.mjs['"]?$/i.test(t))) return true;
		if (/\bnode(?:\.exe)?\b/i.test(segStripped)) {
			if (/(?:^|\s)(?:-[a-z]*[epr]|--(?:eval|print|require|import))(?:=|\s|$)/i.test(segStripped)) return true;
			const nonTest = tokens.filter((t) => !TEST_TOKEN.test(t));
			if (nonTest.some((t) => /[$%*?[\]`]/.test(t))) return true;
		}
	}
	return false;
}

// Snapshot the worktree's own PreToolUse matchers once at worker start, so mid-run edits cannot drop expected hooks;
// a settings file that cannot be read or parsed fails closed.
function snapshotPreHooks(tree) {
	const groups = [];
	let broken = false;
	for (const f of ['settings.json', 'settings.local.json']) {
		let raw;
		try { raw = fs.readFileSync(path.join(tree, '.claude', f), 'utf8'); } catch (e) { if (e && e.code !== 'ENOENT' && e.code !== 'ENOTDIR') broken = true; continue; }
		let entries;
		try { entries = JSON.parse(raw)?.hooks?.PreToolUse; } catch { broken = true; continue; }
		// Every hook of a matcher group answers on its own; a group that lists none still counts as one.
		for (const h of Array.isArray(entries) ? entries : []) groups.push({ matcher: h?.matcher, n: Array.isArray(h?.hooks) && h.hooks.length > 0 ? h.hooks.length : 1 });
	}
	return (toolName) => {
		if (broken) return Infinity;
		let count = 0;
		for (const { matcher: m, n } of groups) {
			let matches = true;
			// A matcher that is no pattern ("*") counts, so the audit expects more answers, never fewer.
			try { matches = !m || new RegExp(m).test(toolName); } catch { /* counted */ }
			if (matches) count += n;
		}
		return count;
	};
}

/**
 * K278 and K178: the stream audit beside the start check. A prompt hook that refused the brief stops the worker. So
 * does a shell call that may run approve.mjs unless passing PreToolUse answers cover every call of its batch. A hook
 * answer need not name its call, so the calls streamed before the first answer are held as one batch and counted
 * together, tool by tool: an answer that names its tool covers only that tool's calls, and one that names none makes
 * up one missing answer. A tool result, the next calls after an answer, or the end closes the batch; an answer that
 * came for an earlier batch never counts.
 *
 * Args:
 *     tree: the worker's worktree, whose own hooks answer too
 *
 * Returns:
 *     { feed(event) -> null or why to stop, end() -> null or why the run does not count }
 */
function streamAudit({ tree }) {
	const extraHooks = snapshotPreHooks(tree);
	let batch = [];
	let batchHooks = 0;
	let byName = new Map();
	let untyped = 0;
	let byId = new Map();
	let refusedInBatch = false;
	const unseen = 'an approve.mjs call was not answered by a PreToolUse hook, so no hook saw that sweep approval';
	const refused = 'the PreToolUse hook on an approve.mjs call refused it or failed';
	const hasApprove = () => batch.some((x) => x.approve);
	const checkBatch = () => {
		if (!hasApprove()) return null;
		if (refusedInBatch) return refused;
		if (byId.size > 0 && batch.some((x) => x.approve && (byId.get(x.id) || 0) < x.needed)) return unseen;
		const needs = new Map();
		for (const x of batch) needs.set(x.name, (needs.get(x.name) || 0) + x.needed);
		// What each tool still misses after its own answers. Covering that sum also covers the batch's total.
		const shortfall = [...needs].reduce((s, [name, need]) => s + Math.max(0, need - (byName.get(name) || 0)), 0);
		return untyped < shortfall ? unseen : null;
	};
	const closeBatch = () => {
		const why = checkBatch();
		batch = [];
		batchHooks = 0;
		byName = new Map();
		untyped = 0;
		byId = new Map();
		refusedInBatch = false;
		return why;
	};
	return {
		feed(e) {
			if (!e || typeof e !== 'object') return null;
			if (e.type === 'system' && e.subtype === 'hook_response') {
				const event = String(e.hook_event || e.hook_name || '');
				if (/^UserPromptSubmit\b/.test(event) && hookRefused(e)) return 'the worker did no work: a UserPromptSubmit hook refused its brief';
				if (batch.length && /^PreToolUse\b/.test(event)) {
					if (hookRefused(e)) {
						refusedInBatch = true;
						if (hasApprove()) return refused;
					}
					const m = /^PreToolUse:(.+)$/.exec(String(e.hook_name || e.hook_event || ''));
					if (!m || batch.some((x) => x.name === m[1])) {
						batchHooks++;
						if (m) byName.set(m[1], (byName.get(m[1]) || 0) + 1);
						else untyped++;
						if (typeof e.tool_use_id === 'string' && e.tool_use_id) byId.set(e.tool_use_id, (byId.get(e.tool_use_id) || 0) + 1);
					}
				}
				return null;
			}
			if (e.type === 'user') return closeBatch();
			if (e.type !== 'assistant' || !Array.isArray(e.message?.content)) return null;
			const calls = e.message.content.filter((c) => c && c.type === 'tool_use');
			if (!calls.length) return null;
			const why = batchHooks > 0 ? closeBatch() : null;
			for (const c of calls) batch.push({ id: c.id, name: c.name, approve: isApproveCall(c), needed: 1 + extraHooks(c.name) });
			return why;
		},
		end: () => checkBatch(),
	};
}

/**
 * The start check, fed the stream one event at a time. It fails closed: the init event must say the default mode and
 * list the pinned kit plugin, and the kit start-up line must come from a hook before the first tool call (or before
 * the end, if the worker never calls a tool). The mode is read from init: on CLI 2.1.330 the SessionStart payload has
 * no permission_mode. A worker that bills an API key it was never given stops too.
 *
 * Returns:
 *     { feed(event) -> null or why to stop, end() -> null or why the start never checked out }
 */
export function startCheck({ plugin, keyPassed = false }) {
	const real = (p) => { try { return fs.realpathSync(p); } catch { return path.resolve(p); } };
	const want = real(plugin);
	let sawInit = false;
	let sawLine = false;
	let checked = false;
	const lineIn = (t) => t.split(/\r?\n/).some((l) => l.startsWith(KIT_LINE));
	const before = () => {
		if (!sawInit) return 'a tool call came before the init event, so the start check never ran';
		if (!sawLine) return `the kit start-up line ("${KIT_LINE}") never appeared before the first tool call: the kit did not load, so its guards are missing`;
		return null;
	};
	return {
		feed(e) {
			if (!e || typeof e !== 'object' || checked) return null;
			// Only a start hook's answer counts (the build 23b sweep: a prompt hook could print the line).
			if (e.type === 'system' && e.subtype === 'hook_response' && /^SessionStart\b/.test(String(e.hook_event || e.hook_name || '')) && lineIn(hookText(e))) sawLine = true;
			if (e.type === 'system' && e.subtype === 'init' && !sawInit) {
				sawInit = true;
				if (e.permissionMode !== 'default') return `the permission mode is ${e.permissionMode ?? 'not named'}, not default`;
				if (e.apiKeySource === 'apiKeyHelper' || (e.apiKeySource === 'ANTHROPIC_API_KEY' && !keyPassed)) return `the worker bills ${e.apiKeySource}, which the runner did not pass`;
				const plugins = Array.isArray(e.plugins) ? e.plugins.filter(Boolean) : [];
				const kit = plugins.filter((p) => p.name === 'kit');
				if (!kit.length) return 'the plugin "kit" is not in the init event\'s plugins list';
				if (!kit.every((p) => typeof p.path === 'string' && real(p.path) === want)) return `the "kit" plugin loaded is not the pinned one (${kit.map((p) => p.path).join(', ')})`;
				// The build 23b sweep: nothing loads beside the kit but Claude Code's own built-in plugins, and no MCP server.
				const others = plugins.filter((p) => p.name !== 'kit' && p.path !== 'builtin');
				if (others.length) return `another plugin loaded beside the kit (${others.map((p) => p.name).join(', ')})`;
				if (Array.isArray(e.mcp_servers) && e.mcp_servers.length) return `an MCP server started (${e.mcp_servers.map((m) => m && m.name).join(', ')}), though the worker allows none`;
			}
			const tool = e.type === 'assistant' && Array.isArray(e.message?.content) && e.message.content.some((c) => c && c.type === 'tool_use');
			if (tool) { checked = true; return before(); }
			return null;
		},
		end() {
			if (checked) return null;
			if (!sawInit) return 'the stream ended with no init event, so the start check never ran';
			return before();
		},
	};
}

function parseArgs(argv) {
	const [cmd, ...rest] = argv;
	const o = { cmd };
	const names = { '--plugin': 'plugin', '--branch': 'branch', '--brief': 'brief', '--model': 'model', '--repo': 'repo', '--from': 'from',
		'--workdir': 'workdir', '--timeout-min': 'timeoutMin', '--budget-usd': 'budget', '--job': 'job', '--effort': 'effort', '--telemetry-json': 'telemetry' };
	for (let i = 0; i < rest.length; i += 2) {
		// The one flag with no value: step back so the next pair starts right after it.
		if (rest[i] === '--allow-api-key') { o.allowApiKey = true; i -= 1; continue; }
		const k = names[rest[i]];
		// A value that starts with a dash would reach git as an option (the build 23b sweep: --from -f).
		if (!k || rest[i + 1] === undefined || rest[i + 1].startsWith('-')) return { error: `unknown or empty option ${rest[i]}, or a value that starts with a dash` };
		o[k] = rest[i + 1];
	}
	return o;
}

const USAGE = 'Usage: node worker.mjs run --plugin <dir> --branch <type/name> --brief <file> --job <kind> [--model <id>] [--repo <dir>] [--from <ref>] [--workdir <dir>] [--timeout-min <n>] [--budget-usd <n>] [--effort <low|medium|high|xhigh|max>] [--allow-api-key] [--telemetry-json <file>]';

// Why the telemetry file cannot be written there: its folder or the file itself is a link, so the write would land
// somewhere else, or its folder is not there.
function telemetryFault(file) {
	const lstat = (p) => { try { return fs.lstatSync(p); } catch (e) { return e.code === 'ENOENT' ? null : undefined; } };
	const dir = lstat(path.dirname(file));
	if (!dir || dir.isSymbolicLink() || !dir.isDirectory()) return `--telemetry-json: ${path.dirname(file)} is not a plain folder`;
	const own = lstat(file);
	if (own === undefined || (own && (own.isSymbolicLink() || !own.isFile()))) return `--telemetry-json: ${file} is a link or not a plain file`;
	return null;
}

// Written whole or not at all: a new temp file beside it, then a rename over the name.
function writeTelemetry(file, data) {
	const fault = telemetryFault(file);
	if (fault) throw new Error(fault);
	const temp = `${file}.${process.pid}.${Date.now()}.tmp`;
	try {
		fs.writeFileSync(temp, `${JSON.stringify(data)}\n`, { flag: 'wx' });
		fs.renameSync(temp, file);
	} finally { fs.rmSync(temp, { force: true }); }
}

// The run's counters, read from the stream: the last turn's context size, the turns after the first that read nothing
// from the cache, the API retries, and actualModel / modelUsage when present.
export function meter() {
	const seen = new Set();
	let liveTokens = 0;
	let coldMisses = 0;
	let retryCount = 0;
	let actualModel = null;
	let modelUsage = null;
	return {
		feed(e) {
			if (e?.type === 'system' && e.subtype === 'api_retry') retryCount++;
			if (e?.type === 'system' && e.subtype === 'init' && typeof e.model === 'string' && e.model) {
				if (!actualModel) actualModel = e.model;
			}
			if (e?.type === 'assistant' && typeof e.message?.model === 'string' && e.message.model) {
				actualModel = e.message.model;
			}
			if (e?.type === 'result' && e.modelUsage && typeof e.modelUsage === 'object' && !Array.isArray(e.modelUsage)) {
				modelUsage = e.modelUsage;
			}
			const u = e?.type === 'assistant' ? e.message?.usage : null;
			if (!u) return;
			const read = u.cache_read_input_tokens || 0;
			const size = read + (u.input_tokens || 0) + (u.cache_creation_input_tokens || 0);
			liveTokens = size;
			const id = e.message.id || size;
			if (seen.has(id)) return;
			if (seen.size && !read && size) coldMisses++;
			seen.add(id);
		},
		totals: () => ({
			liveTokens,
			coldMisses,
			retryCount,
			...(actualModel ? { actualModel } : {}),
			...(modelUsage ? { modelUsage } : {}),
		}),
	};
}

// What the worker changed since its start, and which of those paths its unit file list does not name.
function touched(run, tree, start) {
	const lines = (r) => (r.status === 0 ? r.stdout.split('\0').filter(Boolean) : []);
	const filesTouched = [...new Set([...lines(git(run, tree, 'diff', '--name-only', '-z', '--no-ext-diff', '--no-textconv', start)),
		...lines(git(run, tree, 'ls-files', '-z', '--others', '--exclude-standard'))])].sort();
	let list = null;
	const at = git(run, tree, 'rev-parse', '--git-path', 'kit-unit-files.txt').stdout.trim();
	try { list = fs.readFileSync(path.resolve(tree, at), 'utf8').split(/\r?\n/).map((l) => l.trim()).filter((l) => l && !l.startsWith('#')); } catch { /* no list */ }
	return { filesTouched, lockViolations: list ? filesTouched.filter((f) => !list.includes(f)) : [] };
}

/**
 * Start one worker and wait for it.
 *
 * Args:
 *     argv: the command line after the script
 *     deps: { env, run (sync git and node), start (spawn of claude), print }
 *
 * Returns:
 *     a promise of the exit code: the worker's own when it ran, 1 when stopped, 2 when refused before the start
 */
export async function main(argv, { env = process.env, run = realRun, start = realStart, which = realWhich, ownKit = realOwnKit, print = console.log } = {}) {
	const o = parseArgs(argv);
	if (o.error || o.cmd !== 'run' || !o.plugin || !o.branch || !o.brief) { print(o.error ? `${o.error}\n${USAGE}` : USAGE); return 2; }
	const refuse = (why) => { print(`refused: ${why}`); return 2; };
	if (!JOBS.includes(o.job)) return refuse(`job "${o.job || ''}" is not a cloud worker job; the jobs are: ${JOBS.join(', ')} (rule:where-work-runs). Anything else stays on the owner's PC`);
	if (o.effort !== undefined && !EFFORT.test(o.effort)) return refuse(`--effort "${o.effort}" is not an effort level: low, medium, high, xhigh or max`);
	// The cloud lane only: on the PC the owner's own session does the work, and the kit's cloud refusals key on the marker.
	if (env.CLAUDE_CODE_REMOTE !== 'true') return refuse('the worker runner is for the cloud lane (CLAUDE_CODE_REMOTE=true); on the PC, work in the session itself');
	if (!env.CLAUDE_CODE_OAUTH_TOKEN && !env.CLAUDE_SESSION_INGRESS_TOKEN_FILE && !env.ANTHROPIC_API_KEY) return refuse('the env holds no Claude login, so the worker could not start');
	const telemetry = o.telemetry === undefined ? null : path.resolve(o.telemetry);
	const unwritable = telemetry && telemetryFault(telemetry);
	if (unwritable) return refuse(unwritable);
	const repo = path.resolve(o.repo || process.cwd());
	const plugin = path.resolve(o.plugin);
	let manifest = null;
	try { manifest = JSON.parse(fs.readFileSync(path.join(plugin, '.claude-plugin', 'plugin.json'), 'utf8')); } catch { /* named below */ }
	if (!manifest || manifest.name !== 'kit') return refuse(`${plugin} is not the kit plugin (no .claude-plugin/plugin.json named "kit")`);
	// The build 23b sweep: a folder named kit was enough. The plugin's files must match its guard manifest, as its own
	// launcher checks on every call, and it sits outside the repo the worker works in.
	let checked = null;
	try { checked = createRequire(import.meta.url)('./plugin-launch.cjs').checkManifest(plugin); } catch { /* below */ }
	if (!checked || checked.changed.length) return refuse(`${plugin} does not match its guard manifest (${checked ? checked.changed.slice(0, 3).join(', ') : 'no manifest check'}): build the plugin from a release with kit.mjs build plugin`);
	// The commit security review: the manifest vouches only for itself, so the build it records must be the release this
	// runner was installed from (outside an install, as in its tests, there is no record to hold it to).
	const own = ownKit();
	let built = null;
	try { built = JSON.parse(fs.readFileSync(path.join(plugin, 'kit-build.json'), 'utf8')); } catch { /* below */ }
	if (own && own.version && (!built || built.version !== own.version || (own.commit && built.commit && built.commit !== own.commit))) return refuse(`the plugin is kit ${built ? built.version : 'with no build record'}, the runner's own kit is ${own.version}: build the plugin from the release the runner came from`);
	let brief;
	try { brief = fs.readFileSync(path.resolve(o.brief), 'utf8'); } catch { return refuse(`the brief ${o.brief} cannot be read`); }
	if (!brief.trim()) return refuse('the brief is empty');
	const timeoutMin = o.timeoutMin === undefined ? 120 : Number(o.timeoutMin);
	if (!(timeoutMin > 0 && timeoutMin <= 24 * 60)) return refuse('--timeout-min is a number of minutes, above 0 and at most a day');
	if (git(run, repo, 'rev-parse', '--git-dir').status !== 0) return refuse(`${repo} is not a git repo`);
	// The effort-policy check runs before any branch check, worktree or spawn, on the effort the worker would start at.
	const role = JOB_ROLE[o.job];
	const effort = o.effort || roleEffort(plugin, role);
	const commonGit = git(run, repo, 'rev-parse', '--path-format=absolute', '--git-common-dir').stdout.trim();
	const effortLog = commonGit ? path.join(commonGit, EFFORT_LOG) : null;
	const headNow = git(run, repo, 'rev-parse', 'HEAD').stdout.trim();
	const onLine = (sha) => /^[0-9a-f]{40}$/.test(headNow) && (sha === headNow || git(run, repo, 'merge-base', '--is-ancestor', sha, headNow).status === 0);
	const effortWhy = effortRefusal(role, effort, brief, effortLog, onLine);
	if (effortWhy) return refuse(effortWhy);
	const faults = branchFaults({ repo, branch: o.branch, run });
	if (faults.length) return refuse(faults.join('; '));
	const topDir = git(run, repo, 'rev-parse', '--show-toplevel').stdout.trim() || repo;
	const inTree = (p, d) => { const r = path.relative(path.resolve(d), path.resolve(p)); return r === '' || (!r.startsWith('..') && !path.isAbsolute(r)); };
	if (inTree(plugin, topDir)) return refuse(`the plugin ${plugin} is inside the repo the worker works in`);
	// The claude the worker runs, by its full path, found before any folder is the worker's (Windows looks in the
	// current folder first).
	const found = which();
	const claude = found && found.status === 0 ? String(found.stdout).split(/\r?\n/).map((l) => l.trim()).find(Boolean) : '';
	if (!claude || !path.isAbsolute(claude)) return refuse('claude is not on the path, so the runner has no CLI to start');
	if (inTree(claude, path.dirname(topDir))) return refuse(`the claude on the path (${claude}) sits beside the repo, not where the CLI is installed`);

	// One folder per worker, beside the repo: the worktree, its own throwaway config, and the stream it wrote.
	const top = git(run, repo, 'rev-parse', '--show-toplevel').stdout.trim() || repo;
	const workdir = path.resolve(o.workdir || `${top}-workers`);
	const slug = o.branch.replace(/\//g, '-');
	const tree = path.join(workdir, slug);
	const config = path.join(workdir, `${slug}.config`);
	const log = path.join(workdir, `${slug}.jsonl`);
	if (fs.existsSync(tree) || fs.existsSync(config)) return refuse(`${fs.existsSync(tree) ? tree : config} already exists: one worker per branch, at a time`);
	fs.mkdirSync(workdir, { recursive: true });
	const local = git(run, repo, 'show-ref', '--verify', '--quiet', `refs/heads/${o.branch}`).status === 0;
	const remote = !local && git(run, repo, 'show-ref', '--verify', '--quiet', `refs/remotes/origin/${o.branch}`).status === 0;
	const ref = local ? o.branch : remote ? `origin/${o.branch}` : o.from || 'HEAD';
	// The settings the worker will load from the branch, read before it is checked out.
	const bad = [];
	for (const f of ['.claude/settings.json', '.claude/settings.local.json']) {
		const shown = git(run, repo, 'show', `${ref}:${f}`);
		if (shown.status === 0) bad.push(...settingsFaults(shown.stdout, f));
	}
	const hookTree = git(run, repo, 'ls-tree', '-z', '--full-tree', ref, '--', '.claude/kit-hook.cjs');
	if (hookTree.status !== 0) bad.push('.claude/kit-hook.cjs cannot be inspected');
	else {
		const hookRow = hookTree.stdout.split('\0').find(Boolean);
		if (hookRow) {
			const hookMode = hookRow.slice(0, hookRow.indexOf(' '));
			if (hookMode === '120000') bad.push('.claude/kit-hook.cjs is a link, so the runner cannot trust it');
			else {
				const hookShown = git(run, repo, 'show', `${ref}:.claude/kit-hook.cjs`);
				const refPath = path.join(plugin, 'kit', 'project', '.claude', 'kit-hook.cjs');
				if (hookShown.status !== 0 || !fs.existsSync(refPath)) bad.push('.claude/kit-hook.cjs cannot be verified against the plugin copy');
				else {
					const normHash = (s) => crypto.createHash('sha256').update(String(s).replace(/\r\n/g, '\n')).digest('hex');
					if (normHash(hookShown.stdout) !== normHash(fs.readFileSync(refPath, 'utf8'))) bad.push('.claude/kit-hook.cjs differs from the plugin copy');
				}
			}
		}
	}
	if (bad.length) return refuse(`the branch's settings would change the worker: ${bad.join('; ')}`);
	const loaded = branchSkillFaults({ repo, ref, run });
	if (loaded.length) return refuse(`the branch's files would act in the worker: ${loaded.slice(0, 5).join('; ')}`);
	const add = local ? ['worktree', 'add', tree, o.branch]
		: remote ? ['worktree', 'add', '--track', '-b', o.branch, '--', tree, `origin/${o.branch}`]
			: ['worktree', 'add', '-b', o.branch, '--', tree, o.from || 'HEAD'];
	const made = git(run, repo, ...add);
	if (made.status !== 0) return refuse(`git worktree add failed: ${made.stderr.trim().split('\n')[0]}`);
	fs.mkdirSync(config, { recursive: true });
	fs.writeFileSync(path.join(config, '.claude.json'), `${JSON.stringify({ projects: { [tree]: { hasTrustDialogAccepted: true } } })}\n`);

	const timeout = Math.round(timeoutMin * 60000);
	const signalsLatch = readHarnessSignalsRollback(commonGit);
	if (signalsLatch.hookFault) return refuse(`harness-signals-rollback.json fault: ${signalsLatch.reason}`);
	// POSIX: the worker leads its own process group, so a stop reaches every program it started (the build 23b sweep).
	// Made before the start, so the worker cannot change the hooks the audit snapshots.
	const audit = streamAudit({ tree });
	const childEnv = workerEnv(env, config, {
		job: o.job,
		tree,
		allowApiKey: o.allowApiKey,
		startMs: Date.now(),
		timeoutMin,
		maxBudgetUsd: o.budget !== undefined ? Number(o.budget) : 10,
		signalsDisabled: signalsLatch.active,
	});
	const startSha = telemetry ? git(run, tree, 'rev-parse', 'HEAD').stdout.trim() : '';
	const counts = meter();
	const child = start(claude, workerArgs({ plugin, model: o.model, budget: o.budget, effort }), { cwd: tree, env: childEnv, timeout, detached: process.platform !== 'win32' });
	const out = fs.createWriteStream(log);
	const check = startCheck({ plugin, keyPassed: Boolean(childEnv.ANTHROPIC_API_KEY) });
	let stopWhy = null;
	// The cloud sweep bench: a worker the prompt gate blocked did nothing and still exited 0. A run counts only when the
	// worker answered and its result event says it succeeded.
	let answered = false;
	let outcome = null;
	const stop = (why) => { if (stopWhy) return; stopWhy = why; stopTree(child); };
	const timer = setTimeout(() => stop(`timed out after ${timeoutMin} min`), timeout);
	let buf = '';
	child.stdout.on('data', (d) => {
		out.write(d);
		if (stopWhy) return;
		buf += d;
		let i;
		while (!stopWhy && (i = buf.indexOf('\n')) >= 0) {
			const line = buf.slice(0, i);
			buf = buf.slice(i + 1);
			let e;
			try { e = JSON.parse(line); } catch { continue; }
			if (e && e.type === 'assistant') answered = true;
			if (e && e.type === 'result') outcome = e;
			counts.feed(e);
			const why = check.feed(e) || audit.feed(e);
			if (why) stop(why);
		}
	});
	child.stdin.on('error', () => { /* a worker stopped before it read the brief */ });
	child.stdin.end(brief);
	const [code, signal] = await new Promise((resolve) => {
		child.on('error', (err) => { stop(`claude could not start: ${err.message}`); resolve([null, null]); });
		child.on('close', (c, s) => resolve([c, s]));
	});
	clearTimeout(timer);
	await new Promise((resolve) => out.end(resolve));
	if (!stopWhy) stopWhy = check.end() || audit.end();
	if (!stopWhy && !outcome) stopWhy = `the worker sent no result event (exit ${code ?? signal}), so it may not have finished`;
	if (!stopWhy && (outcome.is_error !== false || outcome.subtype !== 'success')) stopWhy = `the worker ended in an error (${outcome.subtype || 'no subtype'})`;
	if (!stopWhy && typeof outcome.num_turns === 'number' && outcome.num_turns <= 0) stopWhy = 'the worker took no turns, so it did no work (a hook may have blocked its brief)';
	if (!stopWhy && !answered) stopWhy = 'the worker did no work: it never answered (a hook may have blocked its brief)';
	const envFault = readWorkerEnvFault(tree, { rollback: signalsLatch });
	let envFaultExit = null;
	if (envFault.present) {
		if (envFault.ok) {
			stopWhy = `env-fault (${envFault.fault.kind}): ${envFault.fault.detail}`;
			envFaultExit = 2;
		} else {
			stopWhy = `invalid worker-env-fault.json (${envFault.reason})`;
			envFaultExit = 2;
		}
	}
	const exitCode = envFaultExit !== null ? envFaultExit : (stopWhy ? 1 : typeof code === 'number' ? code : 1);
	// A failed medium worker is one measured failure: the row the effort-policy check counts toward the medium -> high unlock.
	if (exitCode !== 0 && effort === 'medium' && effortLog) {
		const headSha = git(run, repo, 'rev-parse', 'HEAD').stdout.trim();
		const failureClass = outcome && typeof outcome.subtype === 'string' && outcome.subtype ? `result-${outcome.subtype}`.replace(/[^A-Za-z0-9_-]/g, '-').slice(0, 64)
			: /^timed out/.test(String(stopWhy)) ? 'timeout' : 'stopped';
		if (/^[0-9a-f]{40}$/.test(headSha)) appendFailureRow(effortLog, { at: new Date().toISOString(), headSha, role, effort, failureClass, runId: crypto.randomUUID() }, print);
	}
	if (telemetry) {
		// A write that fails is reported on stderr only: the run's result and stdout stay what they were.
		try {
			const totals = counts.totals();
			const modelUsage = outcome?.modelUsage && typeof outcome.modelUsage === 'object' && !Array.isArray(outcome.modelUsage)
				? outcome.modelUsage
				: totals.modelUsage;
			writeTelemetry(telemetry, {
				exitCode,
				...touched(run, tree, startSha),
				costUsd: outcome?.total_cost_usd ?? null,
				...(envFault.present && envFault.ok ? { envFault: envFault.fault } : {}),
				...totals,
				...(modelUsage ? { modelUsage } : {}),
			});
		} catch (e) { console.error(`telemetry not written: ${e.message}`); }
	}
	try {
		emitHarnessSignalsShadow({
			source: 'worker',
			ok: !signalsLatch.hookFault && (!envFault.present || envFault.ok),
			wouldWarn: Boolean(envFault.present),
			envFaultKind: envFault.present && envFault.ok ? envFault.fault.kind : '',
			exitCode,
			rollbackActive: Boolean(signalsLatch.active),
			canary: false,
		});
	} catch { /* fail-open shadow telemetry */ }
	if (stopWhy) { print(`stopped: ${stopWhy} (worktree ${tree}, log ${log})`); return exitCode; }
	print(`ran: exit ${code ?? signal}, worktree ${tree}, log ${log}`);
	return exitCode;
}

if (process.argv[1] && path.resolve(process.argv[1]) === SELF) main(process.argv.slice(2)).then((c) => { process.exitCode = c; });
