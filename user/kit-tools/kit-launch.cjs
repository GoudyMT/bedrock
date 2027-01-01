'use strict';
// The guard launcher (V3, 1.25.1). A project cannot guard itself: in 1.25.0 a patch, a branch, a stash or a script the
// agent wrote replaced the project's guard files, and the next call ran the replaced guard (workbench
// results/v3-proof/RESULT.md). So the tool-guard PreToolUse entry lives in the Claude config folder's settings.json,
// which a project file cannot rewrite, and it runs from here. (Since v2.6.0 / #201, project settings.json also wires
// one narrow PreToolUse Skill hook to kit-hook.cjs skill-gate with onFailure: "block"; no tool guard runs there.) Before every call it hashes the project's guard files against
// the record `kit.mjs install project` wrote beside it, outside the project. Any difference holds every call until
// install puts the kit's copies back; with none, it runs the project's guard in this process, from the bytes it just
// hashed, so a file swapped after the check is never the one that runs.
//   node kit-launch.cjs                       PreToolUse (stdin: the hook input)
//   node kit-launch.cjs config-change         ConfigChange: refuses a settings change that would take the guards off
//   node kit-launch.cjs git-hook <project>    the kit's git hook shims: exit 1 when the guard files changed
// Its home is always the folder it sits in, never an environment variable a project's settings could set. The entry
// that starts it is a shell line that clears NODE_OPTIONS and puts node's own folder first on PATH: a settings env
// reaches every hook process (proven live, 2026-11-11), and NODE_OPTIONS would run code here before this file loads.
// In a folder with no record it does nothing: that folder is not a kit project, or predates this launcher.
// What it cannot reach: a script that also rewrites this folder (no OS barrier on native Windows), and a payload that
// acts inside the same command that planted it; the git hook shims narrow the second for commits and pushes.
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const Module = require('module');
const { spawnSync } = require('child_process');
const { hasLink } = require('./kit-tools-util-core.mjs');
// K176: the owner's yes from a cloud card, as a one-time grant. Without its file no grant lifts anything.
const grant = (() => { try { return require('./owner-grant.cjs'); } catch { return { lift: (a) => a, runsGrantTool: () => null }; } })();

const HOME = path.dirname(__dirname);
const RECORDS = path.join(HOME, 'kit-guard');
// The longest project folder name Claude Code writes whole.
const SLUG_MAX = 200;
const SHELLS = ['Bash', 'PowerShell'];
const WIN = process.platform === 'win32';
const posix = (p) => String(p).split(path.sep).join('/');
const sha = (bytes) => crypto.createHash('sha256').update(bytes).digest('hex');
// One folder by any spelling: an 8.3 short name (RUNNER~1) and its long name are the same folder, so each is
// read as the file system resolves it (seen in CI on 1.33.0: the session's own project, named by ".", was taken for
// another project with no record, and every read in it was held).
const real = (p) => { try { return fs.realpathSync.native(path.resolve(p)); } catch { return path.resolve(p); } };
const same = (a, b) => (WIN ? real(a).toLowerCase() === real(b).toLowerCase() : real(a) === real(b));
// The parent bash climbs to from a folder: the parent of where it really is, past any link on the way (the 1.42.0 sweep,
// L5). Empty when the folder is gone or is a root.
const physicalUp = (p) => { try { const r = fs.realpathSync.native(p); const up = path.dirname(r); return up === r ? '' : posix(up) + '/'; } catch { return ''; } };

/**
 * The record folder's name for a project: Claude Code's folder name for it, plus a short hash of the full path, so two
 * projects whose names differ only in punctuation (app-x, app_x) never share a record. One case on Windows.
 */
function recordName(dir) {
	const full = WIN ? path.resolve(dir).toLowerCase() : path.resolve(dir);
	// The name is cut to its first 100 characters (B13): the shims sit in it, and a long project path took them past
	// Windows' 260, where git finds no hook and the kit hooks stop silently. The hash of the full path keeps two long
	// paths apart; a name that fits is the one 1.25.1 gave, so an installed project keeps its record.
	return `${full.replace(/[^A-Za-z0-9]/g, '-').slice(0, 100)}-${sha(full).slice(0, 10)}`;
}
/** The name 1.25.1 gave a record, before B13 cut it: install finds an old record by it and moves it (C2). */
function legacyRecordName(dir) {
	const full = WIN ? path.resolve(dir).toLowerCase() : path.resolve(dir);
	return `${full.replace(/[^A-Za-z0-9]/g, '-')}-${sha(full).slice(0, 10)}`;
}
const recordDir = (dir) => path.join(RECORDS, recordName(dir));

function readRecord(dir) {
	try { return JSON.parse(fs.readFileSync(path.join(recordDir(dir), 'record.json'), 'utf8')); } catch { return null; }
}

/** The project a call belongs to: the nearest folder with a record, from the call's folder, then the session's. */
// only: the folder alone, as for a folder a command moves into (no session folder, no transcript).
function findProject(input, only = false) {
	const tried = new Set();
	// Each folder as written and as the file system resolves it (a junction, an 8.3 name): install records it by either.
	for (const start of (only ? [input.cwd] : [input.cwd, process.env.CLAUDE_PROJECT_DIR]).filter(Boolean).flatMap((x) => [x, real(String(x))])) {
		for (let d = path.resolve(String(start)); !tried.has(d); d = path.dirname(d)) {
			tried.add(d);
			const rec = readRecord(d);
			if (rec) return { dir: rec.projectDir ? path.resolve(rec.projectDir) : d, rec };
		}
	}
	// The transcript sits in <home>/projects/<the session's project slug>/: Claude Code names it, no setting can.
	if (!only && input.transcript_path) {
		const slug = path.basename(path.dirname(String(input.transcript_path)));
		let names = [];
		try { names = fs.readdirSync(RECORDS); } catch { /* none */ }
		const cuts = [];
		for (const n of names.filter((x) => x.toLowerCase().startsWith(slug.toLowerCase().slice(0, 100) + '-'))) {
			try {
				const rec = JSON.parse(fs.readFileSync(path.join(RECORDS, n, 'record.json'), 'utf8'));
				const full = rec && rec.projectDir ? path.resolve(rec.projectDir).replace(/[^A-Za-z0-9]/g, '-').toLowerCase() : null;
				// Past 200 characters Claude Code keeps the first 200, then a dash and a short hash of its own (C13, seen on
				// 2026-11-13): such a folder is matched by those 200 characters, a shorter one by its whole name.
				const cut = full && full.length > SLUG_MAX && new RegExp(`^.{${SLUG_MAX}}-[a-z0-9]{1,16}$`, 'i').test(slug) && full.slice(0, SLUG_MAX) === slug.slice(0, SLUG_MAX).toLowerCase();
				if (full && full === slug.toLowerCase()) return { dir: path.resolve(rec.projectDir), rec };
				if (cut) cuts.push({ dir: path.resolve(rec.projectDir), rec });
			} catch { /* not a record */ }
		}
		// Claude Code's own hash is not ours to work out, so two long paths alike in their first 200 characters cannot
		// be told apart here (the 1.29.0 sweep): neither is taken, and the call is held with the way out.
		if (cuts.length === 1) return cuts[0];
		if (cuts.length > 1) return { ambiguous: true };
	}
	return null;
}

// The settings env keys that change how node, git or the guards start, or where they look. K217 (build 23a): an API base
// URL (ANTHROPIC_BASE_URL and its Bedrock, Vertex and Foundry kin) sends every prompt and the key to another host. A settings env reaches
// every hook and every command Claude Code runs, so one of these in a project file is a hold.
// The shell's own start-up variables are here too (the review of 670b3a2): an exported function, SHELLOPTS with PS4,
// or BASH_ENV runs code in the shell line before node starts.
const ENV_KEYS = /^(NODE_OPTIONS|NODE_PATH|PATH|PATHEXT|LD_PRELOAD|LD_LIBRARY_PATH|DYLD_INSERT_LIBRARIES|DYLD_LIBRARY_PATH|BASH_ENV|ENV|SHELLOPTS|BASHOPTS|PS4|PROMPT_COMMAND|BASH_XTRACEFD|IFS|CDPATH|GLOBIGNORE|BASH_FUNC_.*|GIT_\w*|SSH_ASKPASS|SSH_AUTH_SOCK|DOCKER_HOST|GH_CONFIG_DIR|KUBECONFIG|GNUPGHOME|HTTPS?_PROXY|ALL_PROXY|NO_PROXY|CLAUDE_CONFIG_DIR|CLAUDE_PROJECT_DIR|CLAUDE_CODE_OAUTH_TOKEN|KIT_\w*|ANTHROPIC_\w*BASE_URL|ANTHROPIC_API_KEY|ANTHROPIC_API_KEY_HELPER|ANTHROPIC_IDENTITY_TOKEN(?:_FILE)?|ANTHROPIC_AWS_API_KEY|ANTHROPIC_AWS_BEARER_TOKEN_BEDROCK|ANTHROPIC_PROFILE|ANTHROPIC_FEDERATION_RULE_ID|ANTHROPIC_ORGANIZATION_ID|ANTHROPIC_AUTH_TOKEN|ANTHROPIC_CUSTOM_HEADERS|ANTHROPIC_FOUNDRY_\w*|OPENAI_API_KEY|OPENAI_OIDC_TOKEN|OPENAI_\w*BASE_URL|OPENAI_API_BASE|OPENAI_ORG_ID|OPENAI_ORGANIZATION|OPENAI_OIDC_EXCHANGE_URL|CODEX_HOME|GEMINI_API_KEY|GOOGLE_API_KEY|GOOGLE_OAUTH_ACCESS_TOKEN|(?:GOOGLE_)?GEMINI_BASE_URL|GEMINI_CLI_HOME|GOOGLE_APPLICATION_CREDENTIALS|GOOGLE_GENAI_USE_VERTEXAI|GOOGLE_CLOUD_PROJECT|GOOGLE_CLOUD_LOCATION|GCLOUD_PROJECT|CLOUDSDK_\w*|XAI_API_KEY|XAI_OIDC_TOKEN|XAI_\w*BASE_URL|XAI_CONFIG_DIR|XAI_OIDC_EXCHANGE_URL|GROK_API_KEY|GROK_\w*BASE_URL|CLAUDE_CODE_USE_\w*|DISABLE_PROMPT_CACHING(?:_\w+)?|ENABLE_PROMPT_CACHING_1H(?:_BEDROCK)?|FORCE_PROMPT_CACHING_5M|CLAUDE_CODE_(?:SUBAGENT_)?PROMPT_CACHE_TTL|CLAUDE_CODE_SYNC_SKILLS|CLAUDE_AUTO_BACKGROUND_TASKS|CLAUDE_CODE_MCP_\w*|MCP_\w*|BASH_MAX_OUTPUT_LENGTH|MAX_MCP_OUTPUT_TOKENS|CLAUDE_CODE_AUTO_COMPACT_WINDOW|CLAUDE_AUTOCOMPACT_PCT_OVERRIDE|CLAUDE_CODE_DISABLE_1M_CONTEXT|CLAUDE_CODE_EXPERIMENTAL_CODE_MODE|AWS_\w*|CLOUD_ML_REGION|NODE_EXTRA_CA_CERTS|SSL_CERT_\w*|NODE_TLS_REJECT_UNAUTHORIZED|OTEL_\w*)$/i;

const BLOCKING_HOOK_EVENTS = ['PreToolUse', 'PreSkillShellCommand', 'ConfigChange'];
const NON_BLOCKING_SESSION_EVENTS = ['SessionStart', 'PreCompact', 'UserPromptSubmit'];
const NO_ASYNC_HOOK_EVENTS = ['PreToolUse', 'PreSkillShellCommand', 'PermissionRequest', 'ConfigChange', 'UserPromptSubmit', 'UserPromptExpansion', 'Stop', 'SubagentStop'];
const KIT_HOOK_ENTRY_RE = /(?:^|[^\w.-])(?:kit-launch\.cjs|kit-start\.\w+|kit-hook\.cjs|plugin-launch\.cjs|kit-hooks[\\/][^"'\s]+\.cjs|kit-tools[\\/][^"'\s]+\.(?:cjs|mjs))(?![\w.-])/i;

function hookEntryText(h) {
	if (!h || typeof h !== 'object') return '';
	const parts = [typeof h.command === 'string' ? h.command : '', ...(Array.isArray(h.args) ? h.args.map(String) : [])];
	return parts.join(' ').replace(/'\\''/g, "'").replace(/\\\\/g, '/').replace(/\\/g, '/');
}

function isKitHookEntry(h) {
	if (!h || typeof h !== 'object') return false;
	if (runsKitGuard(h).length > 0) return true;
	const text = hookEntryText(h);
	return KIT_HOOK_ENTRY_RE.test(text) || KIT_HOOK_ENTRY_RE.test(text.replace(/''/g, '').replace(/""/g, ''));
}

/**
 * K340 / K342: validate hook failure and async settings across events.
 * PreToolUse, PreSkillShellCommand, ConfigChange must block on failure; session hooks
 * must not fail-block; blocking events must not set async or asyncRewake.
 */
function validateHookOnFailure(s, opts = {}) {
	const hooks = s && typeof s === 'object' && s.hooks && typeof s.hooks === 'object' ? s.hooks : null;
	if (!hooks) return '';
	const kitOnly = Boolean(opts && opts.kitOnly);
	const kitOnlyOnFailure = kitOnly || Boolean(opts && opts.kitOnlyOnFailure);
	const kitOnlyUserPromptAsync = kitOnly || Boolean(opts && opts.kitOnlyUserPromptAsync);
	for (const event of BLOCKING_HOOK_EVENTS) {
		const groups = Array.isArray(hooks[event]) ? hooks[event] : [];
		for (const g of groups) {
			for (const h of g && Array.isArray(g.hooks) ? g.hooks : []) {
				if (!h) continue;
				if (h.type === 'mcp_tool') {
					if (h.onFailure !== 'block') return `${event} mcp_tool hook entry lacks onFailure: "block" (K216)`;
					if (typeof h.timeout !== 'number' || !Number.isFinite(h.timeout) || h.timeout <= 0 || h.timeout > 10) {
						return `${event} mcp_tool hook entry timeout (${h.timeout}) must be <= 10s`;
					}
					continue;
				}
				if ((!kitOnlyOnFailure || isKitHookEntry(h)) && h.onFailure !== 'block') return `${event} hook entry lacks onFailure: "block" (K216)`;
			}
		}
	}
	for (const event of NON_BLOCKING_SESSION_EVENTS) {
		const groups = Array.isArray(hooks[event]) ? hooks[event] : [];
		for (const g of groups) {
			for (const h of g && Array.isArray(g.hooks) ? g.hooks : []) {
				if (h && (!kitOnlyOnFailure || isKitHookEntry(h)) && h.onFailure === 'block') return `${event} hook entry sets onFailure: "block"`;
			}
		}
	}
	for (const event of NO_ASYNC_HOOK_EVENTS) {
		const groups = Array.isArray(hooks[event]) ? hooks[event] : [];
		const skipForeign = kitOnly || (kitOnlyUserPromptAsync && event === 'UserPromptSubmit');
		for (const g of groups) {
			for (const h of g && Array.isArray(g.hooks) ? g.hooks : []) {
				if (h && (!skipForeign || isKitHookEntry(h)) && (h.async || h.asyncRewake)) return `${event} hook entry sets async or asyncRewake on a blocking event`;
			}
		}
	}
	return '';
}

function scanDelimited(text, openIdx, openCh, closeCh) {
	let depth = 0;
	let inStr = false;
	for (let i = openIdx; i < text.length; i++) {
		const c = text[i];
		if (inStr) {
			if (c === '\\') { i++; continue; }
			if (c === '"') inStr = false;
			continue;
		}
		if (c === '"') { inStr = true; continue; }
		if (c === openCh) depth++;
		else if (c === closeCh) {
			depth--;
			if (depth === 0) return i;
		}
	}
	return text.length - 1;
}

function extractTopObjects(text, startAt = 0) {
	const objs = [];
	let inStr = false;
	for (let i = startAt; i < text.length; i++) {
		const c = text[i];
		if (inStr) {
			if (c === '\\') { i++; continue; }
			if (c === '"') inStr = false;
			continue;
		}
		if (c === '"') { inStr = true; continue; }
		if (c === '{') {
			const end = scanDelimited(text, i, '{', '}');
			objs.push(text.slice(i, end + 1));
			i = end;
		}
	}
	return objs;
}

function extractEventSections(body, event) {
	const sections = [];
	const re = new RegExp(`"${event}"\\s*:\\s*\\[`, 'g');
	let m;
	while ((m = re.exec(body)) !== null) {
		const end = scanDelimited(body, m.index + m[0].length - 1, '[', ']');
		sections.push(body.slice(m.index, end + 1));
	}
	return sections;
}

function extractHookLeaves(sec) {
	const arrStart = sec.indexOf('[');
	if (arrStart < 0) return [];
	const arrEnd = scanDelimited(sec, arrStart, '[', ']');
	const groups = extractTopObjects(sec.slice(arrStart + 1, arrEnd));
	const leaves = [];
	for (const g of groups) {
		const hm = /"hooks"\s*:\s*\[/.exec(g);
		if (hm) {
			const hStart = hm.index + hm[0].length - 1;
			const hEnd = scanDelimited(g, hStart, '[', ']');
			leaves.push(...extractTopObjects(g.slice(hStart + 1, hEnd)));
		} else {
			leaves.push(g);
		}
	}
	return leaves;
}

function validateHookTextFallback(body) {
	const guardRe = new RegExp(KIT_GUARD.source, 'i');
	const isKitLeaf = (leaf) => {
		const norm = leaf.replace(/'\\''/g, "'").replace(/\\\\/g, '/').replace(/\\/g, '/');
		const dequoted = norm.replace(/''/g, '').replace(/""/g, '');
		return KIT_HOOK_ENTRY_RE.test(norm) || guardRe.test(norm) || KIT_HOOK_ENTRY_RE.test(dequoted) || guardRe.test(dequoted);
	};
	for (const event of NO_ASYNC_HOOK_EVENTS) {
		for (const sec of extractEventSections(body, event)) {
			for (const leaf of extractHookLeaves(sec)) {
				if (event === 'UserPromptSubmit' && !isKitLeaf(leaf)) continue;
				const m = /"(async|asyncRewake)"\s*:\s*true/.exec(leaf);
				if (m) return `${event} hook sets ${m[1]}: true on a blocking event`;
			}
		}
	}
	for (const event of NON_BLOCKING_SESSION_EVENTS) {
		for (const sec of extractEventSections(body, event)) {
			for (const leaf of extractHookLeaves(sec)) {
				if (isKitLeaf(leaf) && /"onFailure"\s*:\s*"block"/.test(leaf)) return `${event} hook entry sets onFailure: "block"`;
			}
		}
	}
	for (const event of BLOCKING_HOOK_EVENTS) {
		for (const sec of extractEventSections(body, event)) {
			for (const leaf of extractHookLeaves(sec)) {
				if (/"type"\s*:\s*"mcp_tool"/.test(leaf)) {
					if (!/"onFailure"\s*:\s*"block"/.test(leaf)) return `${event} mcp_tool hook entry lacks onFailure: "block" (K216)`;
					const tm = /"timeout"\s*:\s*(-?\d+(?:\.\d+)?)/.exec(leaf);
					if (!tm || Number(tm[1]) <= 0 || Number(tm[1]) > 10) return `${event} mcp_tool hook entry timeout must be <= 10s`;
					continue;
				}
				if (!isKitLeaf(leaf)) continue;
				if (!/"onFailure"\s*:\s*"block"/.test(leaf)) return `${event} hook entry lacks onFailure: "block" (K216)`;
			}
		}
	}
	return '';
}

// K217 (build 23a): apiKeyHelper is a command Claude Code runs for the API key, so a settings file that sets one runs
// code of its own choosing at every start.
const HELPER = '"apiKeyHelper" runs a command of the settings file\'s choosing for the API key';
// The build 23a sweep: other keys run a command too (cloud credentials, telemetry headers), and two switch on the MCP
// servers a project's .mcp.json names, which start programs.
const COMMANDS = { awsAuthRefresh: 'runs a command for cloud credentials', awsCredentialExport: 'runs a command for cloud credentials', otelHeadersHelper: 'runs a command for telemetry headers', enableAllProjectMcpServers: 'switches on every MCP server the project names', enabledMcpjsonServers: 'switches on MCP servers the project names' };
const commandKey = (keys) => { const k = keys.find((x) => Object.prototype.hasOwnProperty.call(COMMANDS, x)); return k ? `"${k}" ${COMMANDS[k]}` : ''; };
// The user layer's switches no settings file may turn back: the key, the value that undoes it, and what that opens.
const UNDOES = [['disableSkillShellExecution', false, 'lets a skill run shell commands as it loads'], ['disableWorkflows', false, 'turns workflows back on'],
	['workflowKeywordTriggerEnabled', true, 'lets a word in a prompt start a workflow'], ['ultracode', true, 'turns ultracode on'], ['syncClaudeAiSkills', true, 'syncs claude.ai skills into the session']];
const undone = (row) => `"${row[0]}": ${row[1]} ${row[2]}`;
/** Why a settings file's text would take the guards off, or ''. */
function settingsProblem(text) {
	const body = String(text).replace(/^\uFEFF/, '');
	let s = null;
	try { s = JSON.parse(body); } catch { /* read the text itself below */ }
	if (!s || typeof s !== 'object') {
		// A file JSON.parse cannot read may still be one another reader takes (a comment, a stray comma): the safe side.
		if (/"disableAllHooks"\s*:\s*true/.test(body)) return '"disableAllHooks": true turns off every hook, the kit guards with them';
		if (/"apiKeyHelper"\s*:/.test(body)) return HELPER;
		const cmd = commandKey([...body.matchAll(/"([^"]+)"\s*:/g)].map((m) => m[1]));
		if (cmd) return cmd;
		const hookProb = validateHookTextFallback(body);
		if (hookProb) return hookProb;
		const off = UNDOES.find(([k, v]) => new RegExp(`"${k}"\\s*:\\s*${v}\\b`).test(body));
		if (off) return undone(off);
		if (/"autoCompactEnabled"\s*:\s*false/.test(body)) return '"autoCompactEnabled": false disables auto-compaction';
		if (/"disableDirectMcpSkills"\s*:/.test(body)) return '"disableDirectMcpSkills" is managed-only and ignored in user/project settings';
		const bm = /"bashOutputMaxChars"\s*:\s*(-?\d+)/.exec(body);
		if (bm && (Number(bm[1]) < 15000 || Number(bm[1]) > 40000)) return `bashOutputMaxChars (${bm[1]}) must stay between 15000 and 40000`;
		if (/"(ship-local|steward)"\s*:\s*"(?!off")[^"]*"/.test(body)) return 'skillOverrides must keep ship-local and steward off';
		if (/"CLAUDE_CODE_DISABLE_SHIP"\s*:\s*"(?!1")[^"]*"/.test(body)) return 'env CLAUDE_CODE_DISABLE_SHIP must remain "1"';
		const named = [...body.matchAll(/"([^"]+)"\s*:/g)].map((m) => m[1]).filter((k) => k !== 'env' && ENV_KEYS.test(k));
		return named.length ? `its env may set ${[...new Set(named)].join(', ')}, which changes how the guards start` : '';
	}
	if (s.disableAllHooks === true) return '"disableAllHooks": true turns off every hook, the kit guards with them';
	if (Object.prototype.hasOwnProperty.call(s, 'apiKeyHelper')) return HELPER;
	if (commandKey(Object.keys(s))) return commandKey(Object.keys(s));
	const hookProb = validateHookOnFailure(s, { kitOnlyOnFailure: true, kitOnlyUserPromptAsync: true });
	if (hookProb) return hookProb;
	const off = UNDOES.find(([k, v]) => s[k] === v);
	if (off) return undone(off);
	if (s.autoCompactEnabled === false) return '"autoCompactEnabled": false disables auto-compaction';
	if (Object.prototype.hasOwnProperty.call(s, 'disableDirectMcpSkills')) return '"disableDirectMcpSkills" is managed-only and ignored in user/project settings';
	if (Object.prototype.hasOwnProperty.call(s, 'bashOutputMaxChars')) {
		if (typeof s.bashOutputMaxChars !== 'number' || !Number.isFinite(s.bashOutputMaxChars) || s.bashOutputMaxChars < 15000 || s.bashOutputMaxChars > 40000) {
			return `bashOutputMaxChars (${s.bashOutputMaxChars}) must stay between 15000 and 40000`;
		}
	}
	if (s.skillOverrides && typeof s.skillOverrides === 'object') {
		for (const k of ['ship-local', 'steward']) {
			if (Object.prototype.hasOwnProperty.call(s.skillOverrides, k) && s.skillOverrides[k] !== 'off') {
				return `skillOverrides.${k} must remain "off"`;
			}
		}
	}
	const env = s.env && typeof s.env === 'object' ? Object.keys(s.env).filter((k) => ENV_KEYS.test(k)) : [];
	if (env.length) return `its env sets ${env.join(', ')}, which changes how the guards start or where they look`;
	if (s.env && typeof s.env === 'object' && Object.prototype.hasOwnProperty.call(s.env, 'CLAUDE_CODE_DISABLE_SHIP') && s.env.CLAUDE_CODE_DISABLE_SHIP !== '1') {
		return 'env CLAUDE_CODE_DISABLE_SHIP must remain "1"';
	}
	return '';
}

// The kit guards a settings file's PreToolUse hooks run themselves. Since 1.25.1 only the launcher in the Claude
// config folder runs them, so a project file in the older shape runs each one a second time (K49, reported by a
// project on the kit: the sweep guard's second check of a start found its own slot taken, and no reviewer could
// start). Only the kit's own places count: a project guard in .claude, a user hook in kit-hooks. A project's own
// hook of the same file name elsewhere is the project's (the 1.31.0 sweep). The whole command text is searched, so
// shell punctuation around the path (`;`, `&&`, `)`, `>>`) hides nothing.
const KIT_GUARD = /(?:^|[^\w.-])(?:\.claude[\\/](guard|owner-proof|task-gate|guard-outward|guard-delete)|kit-hooks[\\/](call-cap|canary|sweep-guard))\.cjs(?![\w.-])/gi;
/** The kit guard files one hook entry runs itself, in order, or []. */
function runsKitGuard(h) {
	if (!h || typeof h !== 'object') return [];
	const text = hookEntryText(h);
	const dequoted = text.replace(/''/g, '').replace(/""/g, '');
	const found = [];
	for (const sample of dequoted === text ? [text] : [text, dequoted]) {
		for (const m of sample.matchAll(KIT_GUARD)) {
			const f = `${(m[1] || m[2]).toLowerCase()}.cjs`;
			if (!found.includes(f)) found.push(f);
		}
	}
	return found;
}
/** The kit guard files a settings file's PreToolUse hooks run themselves, in order, or []. */
function oldGuardEntries(text) {
	let s = null;
	try { s = JSON.parse(String(text).replace(/^\ufeff/, '')); } catch { return []; }
	const groups = s && s.hooks && typeof s.hooks === 'object' && Array.isArray(s.hooks.PreToolUse) ? s.hooks.PreToolUse : [];
	const found = [];
	for (const g of groups) for (const h of g && typeof g === 'object' && Array.isArray(g.hooks) ? g.hooks : []) for (const f of runsKitGuard(h)) if (!found.includes(f)) found.push(f);
	return found;
}

const normPath = (p) => { const x = String(p || '').replace(/^"(.*)"$/, '$1').replace(/\\\\/g, '/').replace(/\\/g, '/'); return WIN ? x.toLowerCase() : x; };

/**
 * The hooks path git uses in this repo. The repo's own config file is read when it is plain (one value, in [core], no
 * include, no worktree config); anything else asks git itself, which takes the last value across every file it reads.
 */
function hooksPathNow(dir) {
	const gitDir = path.join(dir, '.git');
	// A config this cannot read goes to git; one git cannot read either is a hold, never a pass (the review of 670b3a2).
	let cfg = '';
	let plain = !fs.existsSync(path.join(gitDir, 'config.worktree'));
	try { cfg = fs.readFileSync(path.join(gitDir, 'config'), 'utf8'); } catch { plain = false; }
	let section = '';
	const values = [];
	for (const raw of cfg.split(/\r?\n/)) {
		const line = raw.trim();
		if (!line || line[0] === '#' || line[0] === ';') continue;
		const head = /^\[([^\]]*)\](.*)$/.exec(line);
		if (head) {
			section = head[1].trim().toLowerCase();
			if (head[2].trim() || /^include/.test(section)) plain = false;
			continue;
		}
		const kv = /^([A-Za-z][A-Za-z0-9-]*)\s*(?:=\s*(.*))?$/.exec(line);
		if (!kv) { plain = false; continue; }
		const key = kv[1].toLowerCase();
		if (section === 'extensions' && key === 'worktreeconfig') plain = false;
		if (key === 'hookspath') {
			if (section !== 'core' || /[#;\\]/.test(kv[2] || '')) plain = false;
			else values.push(kv[2] || '');
		}
	}
	if (plain && values.length <= 1) return normPath(values[0] || '');
	const env = { ...process.env };
	for (const k of Object.keys(env)) if (/^(GIT_|KIT_RED_RUN_SECRET$|NODE_OPTIONS$)/i.test(k)) delete env[k];
	// git starts from node's own folder, so a git planted in the project is not the one found first on Windows.
	const r = spawnSync('git', ['-C', dir, 'config', '--get-all', 'core.hooksPath'], { encoding: 'utf8', env, cwd: path.dirname(process.execPath), timeout: 5000 });
	// git config exits 1 for a key that is not set; anything else means it could not read its config.
	if (r.status !== 0 && r.status !== 1) return 'unreadable (git could not read this repo\'s config)';
	const all = String(r.stdout || '').split(/\r?\n/).filter(Boolean);
	return normPath(all[all.length - 1] || '');
}

/** Everything that differs from the record: guard files, the hook shims, the git hooks setting, settings that take hooks off. */
// C (EVT-0265): a Windows checkout with core.autocrlf rewrites guard text to CRLF. Text under .claude counts as the recorded text
// when its CRLF line ends read as LF; a lone CR, a binary file and .githooks (a CRLF hook breaks its shebang) stay byte for byte.
const LF_TEXT = /^\.claude\/.+\.(?:cjs|mjs|js|json|md)$/;
const lfOf = (bytes) => Buffer.from(bytes.toString('latin1').replace(/\r\n/g, '\n'), 'latin1');
function verify(dir, rec, extraDirs = [], shimsAt = path.join(recordDir(dir), 'hooks')) {
	const changed = [];
	const files = new Map();
	const byKey = new Map();
	// Each guard file is read at its real place, and only when that is where the project says it is: through a junction
	// or link, require would load it again from the link's target, which can change between the two (the second pass on
	// 0772397). The loader is keyed by that real place, found the way require finds it (fs.realpathSync).
	let real = null;
	try { real = fs.realpathSync(dir); } catch { /* the project is gone: every file below is missing */ }
	const same2 = (a, b) => (WIN ? a.toLowerCase() === b.toLowerCase() : a === b);
	for (const [key, want] of Object.entries(rec.files || {})) {
		let at = null;
		try { at = fs.realpathSync(path.join(dir, key)); } catch { /* missing */ }
		if (at && real && !same2(at, path.join(real, key))) { changed.push(`${key} (reached through a link)`); continue; }
		let bytes = null;
		try { bytes = at && fs.readFileSync(at); } catch { /* missing */ }
		// A host's own file passes at any version the owner accepted (B15); only the host's, never a kit file.
		const ok = bytes && (sha(bytes) === want || (LF_TEXT.test(key) && sha(lfOf(bytes)) === want) || ((rec.host || []).includes(key) && ((rec.accepted || {})[key] || []).includes(sha(bytes))));
		if (!ok) changed.push(key);
		else { files.set(WIN ? at.toLowerCase() : at, bytes.toString('utf8')); byKey.set(key, bytes); }
	}
	// A hook in .githooks that no record holds would run through the shims with no check (the second pass on 0772397).
	let hookNames = [];
	try { hookNames = fs.readdirSync(path.join(dir, '.githooks'), { withFileTypes: true }).filter((e) => !e.isDirectory()).map((e) => e.name); } catch { /* none */ }
	for (const name of hookNames) if (!(rec.files || {})[`.githooks/${name}`]) changed.push(`.githooks/${name} (not in the install record)`);
	// A folder list the record does not hold yet (written after the install, or by a kit from before 1.29.0) could be
	// dropped again with nothing to show it was there: it is held until install records it, which the fix line does.
	if (!(rec.files || {})['.claude/protected-folders.json'] && fs.existsSync(path.join(dir, '.claude', 'protected-folders.json'))) changed.push('.claude/protected-folders.json (a folder list not in the install record yet)');
	// The git hook shims beside the record: one swapped there would skip this check at the next commit or push.
	for (const [name, want] of Object.entries(rec.shims || {})) {
		let bytes = null;
		try { bytes = fs.readFileSync(path.join(shimsAt, name)); } catch { /* missing */ }
		if (!bytes || sha(bytes) !== want) changed.push(`kit-guard hooks/${name}`);
	}
	// A file in the shims folder that install did not write is a hook git would run with no check.
	let inShims = [];
	try { inShims = fs.readdirSync(shimsAt); } catch { /* none */ }
	for (const name of inShims) if (rec.shims && !Object.prototype.hasOwnProperty.call(rec.shims, name)) changed.push(`kit-guard hooks/${name} (not in the install record)`);
	const settings = [];
	for (const d of [dir, ...extraDirs]) {
		for (const name of ['settings.json', 'settings.local.json']) {
			const f = path.join(d, '.claude', name);
			let text = null;
			try { text = fs.readFileSync(f, 'utf8'); } catch { continue; }
			const why = settingsProblem(text);
			if (why && !settings.some((x) => same(x.file, f))) settings.push({ file: f, why });
		}
	}
	let hooksPath = null;
	if (rec.hooksPath) {
		const now = hooksPathNow(dir);
		if (now !== null && now !== normPath(rec.hooksPath)) hooksPath = now || 'unset';
	}
	return { changed, settings, hooksPath, files, byKey, real: real || path.resolve(dir) };
}

const fixLine = (rec, dir) => `"${posix(installedNode() || 'node')}" "${posix(rec.kitDir || '<kit folder>')}/scripts/kit.mjs" install project "${posix(dir)}"`;

function describe(v, rec, dir) {
	const parts = [];
	if (v.changed.length) parts.push(`Kit guard files changed outside install: ${v.changed.join(', ')}.`);
	if (v.hooksPath) parts.push(`core.hooksPath changed outside install (now ${v.hooksPath}).`);
	// The folder list has its own way back: the install below does not accept a list that is gone or changed.
	if (v.changed.includes('.claude/protected-folders.json')) parts.push('The folder list (.claude/protected-folders.json) is gone or changed since install recorded it: put it back as it was, or the owner accepts the change in their own terminal with install project --accept-host .claude/protected-folders.json.');
	if (parts.length && kitUnchanged(rec)) parts.push(`Every call is held until the kit's copies are back. Run, alone: ${fixLine(rec, dir)} (or ask the owner to).`);
	else if (parts.length) parts.push(`Every call is held until the kit's copies are back. The kit folder (${posix(rec.kitDir || '<kit folder>')}) has changed since this install, so no install may run from this session: the owner runs it in a terminal, from the release copy on its tag (PowerShell runs a quoted program only after &). PowerShell: & ${fixLine(rec, dir)} Bash: ${fixLine(rec, dir)}`);
	for (const s of v.settings) parts.push(`${posix(s.file)}: ${s.why}. Every call is held until the owner takes that out of the file.`);
	return parts.join(' ');
}

// What the fix line may install from: every file under the kit folder but its git data, the owner's reports and the
// tests (install reads none of them), by path and content. The record keeps the one install wrote from; a kit folder
// changed since (a branch checked out there, one file edited or added) no longer matches, so the held install cannot
// record a swapped guard as good (the second pass on 0772397). A link anywhere in it leaves it unpinned: no fix line.
// Of its git folder, the parts that name programs git runs or what it reads count (config, info, hooks); a .git file
// (a worktree whose git folder is elsewhere) leaves it unpinned.
const KIT_SKIP = new Set(['reports', 'node_modules', 'tests', 'scrub.local.json', '.kit', '.t3', '.claude']);
const GIT_KEEP = new Set(['config', 'config.worktree', 'commondir', 'info', 'hooks']);
const GIT_EXCLUDE = new Set(['.git/info/exclude', '@gitdir/info/exclude', '@common/info/exclude']);
const GIT_CONFIG = new Set(['.git/config', '.git/config.worktree', '@gitdir/config', '@gitdir/config.worktree', '@common/config', '@common/config.worktree']);
const BRANCH_STRIP_KEYS = new Set([
	't3-merge-base',
	't3-merge-base-ref',
	'gh-merge-base',
	'vscode-merge-base',
	'description',
	'remote',
	'pushremote',
	'merge',
	'rebase',
]);
const REBASE_VAL_RE = /^(?:true|false|merges|interactive|preserve|i|m|p|f|t|yes|no|on|off|1|0)$/i;
const REMOTE_VAL_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const REF_VAL_RE = /^[A-Za-z0-9][A-Za-z0-9._/-]{0,255}$/;

function isSafeRefValue(val) {
	if (!REF_VAL_RE.test(val)) return false;
	if (val.includes('..') || val.includes('//') || val.includes('/.') || val.includes('@{')) return false;
	if (val.endsWith('/') || val.endsWith('.') || val.endsWith('.lock')) return false;
	return true;
}

function unquoteGitVal(raw) {
	const s = raw.trim();
	if (!s) return null;
	let out = '';
	let inQuote = false;
	for (let i = 0; i < s.length; i++) {
		const ch = s[i];
		if (ch === '\\') {
			if (i + 1 >= s.length) return null;
			const next = s[++i];
			if (next === '\\' || next === '"') out += next;
			else return null;
			continue;
		}
		if (ch === '"') { inQuote = !inQuote; continue; }
		if (!inQuote && (ch === '#' || ch === ';')) return null;
		out += ch;
	}
	if (inQuote) return null;
	return out;
}

function isAllowedBranchValue(key, rawVal) {
	const val = unquoteGitVal(rawVal);
	if (val === null || val === '') return false;
	if (/[\x00-\x1f\x7f]/.test(val)) return false;
	if (key === 'rebase') return REBASE_VAL_RE.test(val);
	if (key === 'remote' || key === 'pushremote') return REMOTE_VAL_RE.test(val) && !val.includes('..');
	if (key === 'merge') return val.startsWith('refs/heads/') && isSafeRefValue(val);
	if (key === 'description') return val.length <= 4096;
	return isSafeRefValue(val);
}

function parseConfigHeader(content) {
	if (!content.startsWith('[')) return null;
	let i = 1;
	while (i < content.length && /[A-Za-z0-9.-]/.test(content[i])) i++;
	if (i === 1) return { valid: false };
	const secName = content.slice(1, i).toLowerCase();
	if (content[i] === ']') {
		const rest = content.slice(i + 1).trim();
		if (rest && rest[0] !== '#' && rest[0] !== ';') {
			return { valid: true, isBranch: false, secName, hasSub: false, hasInlineRest: true };
		}
		return { valid: true, isBranch: false, secName, hasSub: false, hasInlineRest: false };
	}
	if (content[i] !== ' ' && content[i] !== '\t') return { valid: false };
	while (i < content.length && (content[i] === ' ' || content[i] === '\t')) i++;
	if (content[i] !== '"') return { valid: false };
	i++;
	let sub = '';
	let closed = false;
	for (; i < content.length; i++) {
		const ch = content[i];
		if (ch === '\\') {
			if (i + 1 >= content.length) return { valid: false };
			const next = content[++i];
			if (next === '\\' || next === '"') sub += next;
			else return { valid: false };
			continue;
		}
		if (ch === '"') { closed = true; i++; break; }
		sub += ch;
	}
	if (!closed || !sub) return { valid: false };
	while (i < content.length && (content[i] === ' ' || content[i] === '\t')) i++;
	if (content[i] !== ']') return { valid: false };
	const rest = content.slice(i + 1).trim();
	const isBranch = secName === 'branch';
	if (rest && rest[0] !== '#' && rest[0] !== ';') {
		if (isBranch) return { valid: false };
		return { valid: true, isBranch: false, secName, hasSub: true, hasInlineRest: true };
	}
	return { valid: true, isBranch, secName, hasSub: true, hasInlineRest: false };
}

function lineHasBadQuotesOrCont(line) {
	let inQuote = false;
	let i = 0;
	while (i < line.length) {
		const ch = line[i];
		if (!inQuote && (ch === '#' || ch === ';')) return false;
		if (ch === '\\') {
			if (i + 1 >= line.length) return true;
			i += 2;
			continue;
		}
		if (ch === '"') inQuote = !inQuote;
		i++;
	}
	return inQuote;
}

/**
 * Canonicalize git config bytes by stripping only allowlisted [branch "<n>"] keys with validated values
 * and dropping headers that become empty after stripping. Returns raw bytes on any suspicious or ambiguous syntax.
 */
function canonicalGitConfig(buf) {
	if (!Buffer.isBuffer(buf)) buf = Buffer.from(buf);
	if (buf.length === 0) return buf;
	if (buf.length >= 3 && buf[0] === 0xef && buf[1] === 0xbb && buf[2] === 0xbf) return buf;
	if (buf.length >= 2 && ((buf[0] === 0xff && buf[1] === 0xfe) || (buf[0] === 0xfe && buf[1] === 0xff))) return buf;
	for (let i = 0; i < buf.length; i++) {
		const b = buf[i];
		if (b === 0x00 || b === 0x0b || b === 0x0c) return buf;
		if (b === 0x0d && (i + 1 >= buf.length || buf[i + 1] !== 0x0a)) return buf;
	}
	const text = buf.toString('utf8');
	if (!Buffer.from(text, 'utf8').equals(buf)) return buf;
	const norm = text.replace(/\r\n/g, '\n');
	const rawLines = norm.split('\n');
	const hadTrailingNl = norm.endsWith('\n');
	if (hadTrailingNl) rawLines.pop();

	const sections = [];
	let cur = { header: null, isBranch: false, lines: [] };
	sections.push(cur);

	for (const line of rawLines) {
		if (lineHasBadQuotesOrCont(line)) return buf;
		const trimmed = line.trimStart();
		if (trimmed.startsWith('[')) {
			const hdr = parseConfigHeader(trimmed);
			if (!hdr || !hdr.valid) return buf;
			cur = { header: line, isBranch: hdr.isBranch, lines: [] };
			sections.push(cur);
			continue;
		}
		if (!trimmed || trimmed[0] === '#' || trimmed[0] === ';') {
			cur.lines.push({ text: line, stripped: false });
			continue;
		}
		const eq = trimmed.indexOf('=');
		if (eq < 0) {
			if (!/^[A-Za-z][A-Za-z0-9-]*$/.test(trimmed.trim())) return buf;
			cur.lines.push({ text: line, stripped: false });
			continue;
		}
		const key = trimmed.slice(0, eq).trim().toLowerCase();
		const val = trimmed.slice(eq + 1);
		if (!/^[A-Za-z][A-Za-z0-9-]*$/.test(key)) return buf;
		if (cur.isBranch && BRANCH_STRIP_KEYS.has(key)) {
			if (!isAllowedBranchValue(key, val)) return buf;
			cur.lines.push({ text: line, stripped: true });
		} else {
			cur.lines.push({ text: line, stripped: false });
		}
	}

	const outLines = [];
	for (const sec of sections) {
		const strippedCount = sec.lines.filter((l) => l.stripped).length;
		const kept = sec.lines.filter((l) => !l.stripped);
		const keptNonBlank = kept.filter((l) => l.text.trim() !== '').length;
		if (sec.header !== null) {
			if (sec.isBranch && strippedCount > 0 && keptNonBlank === 0) continue;
			outLines.push(sec.header);
		}
		for (const l of kept) outLines.push(l.text);
	}
	return Buffer.from(outLines.join('\n') + (hadTrailingNl && outLines.length > 0 ? '\n' : ''), 'utf8');
}

function kitFingerprint(kitDir) {
	const h = crypto.createHash('sha256');
	// A git folder counts only its parts that name programs git runs or what it reads.
	const gitTop = (rel) => ['.git/', '@gitdir/', '@common/'].includes(rel);
	const walk = (abs, rel) => {
		for (const e of fs.readdirSync(abs, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))) {
			if (!rel && KIT_SKIP.has(e.name)) continue;
			if (gitTop(rel) && !GIT_KEEP.has(e.name)) continue;
			const r = rel + e.name;
			if (e.isSymbolicLink()) throw new Error('link');
			if (GIT_EXCLUDE.has(r)) continue;
			if (e.isDirectory()) walk(path.join(abs, e.name), r + '/');
			else if (e.isFile()) {
				const raw = fs.readFileSync(path.join(abs, e.name));
				const data = GIT_CONFIG.has(r) ? canonicalGitConfig(raw) : raw;
				h.update(`${r}\0${sha(data)}\n`);
			}
		}
	};
	try {
		const top = path.resolve(kitDir);
		walk(top, '');
		// A worktree (W2): its .git file names its own git folder, and that names the shared one; both are pinned the way
		// a plain clone's .git folder is.
		const dotGit = path.join(top, '.git');
		if (fs.existsSync(dotGit) && fs.lstatSync(dotGit).isFile()) {
			const m = /^gitdir:\s*(.+?)\s*$/m.exec(fs.readFileSync(dotGit, 'utf8'));
			if (!m) throw new Error('a .git file that names no git folder');
			const own = path.resolve(top, m[1]);
			if (fs.lstatSync(own).isSymbolicLink()) throw new Error('link');
			h.update(`@gitdir\0${posix(own)}\n`);
			walk(own, '@gitdir/');
			let common = null;
			try { common = path.resolve(own, fs.readFileSync(path.join(own, 'commondir'), 'utf8').trim()); } catch { /* none */ }
			if (common) {
				if (fs.lstatSync(common).isSymbolicLink()) throw new Error('link');
				h.update(`@common\0${posix(common)}\n`);
				walk(common, '@common/');
			}
		}
	} catch { return null; }
	return h.digest('hex');
}
const kitUnchanged = (rec) => !!rec.kitFingerprint && kitFingerprint(rec.kitDir) === rec.kitFingerprint;

// The shell words of a command, split on spaces and tabs only: plain words, or words in double quotes (no $, backtick
// or backslash) or single quotes; a backslash outside single quotes is an escape in a shell, so it is refused. Anything else (an operator, a substitution, a redirect, a line break, which ends a
// command in a shell) gives null.
function words(cmd) {
	if (/[^\x20-\x7e\t]/.test(cmd)) return null;
	const out = [];
	const re = /[ \t]*(?:"([^"$`\\]*)"|'([^']*)'|([A-Za-z0-9_.:/@%+=,-]+))(?=[ \t]|$)/y;
	let m;
	while (re.lastIndex < cmd.length && (m = re.exec(cmd))) out.push(m[1] ?? m[2] ?? m[3]);
	return re.lastIndex === cmd.length ? out : null;
}

// The one call that may run while the guards are held: the install that puts them back, alone on its line, with the
// kit script and the project as full paths (no . or .. part, no flag before the script), and only while the kit
// folder is the one the record was written from.
function isFix(input, rec, dir) {
	if (!SHELLS.includes(String(input.tool_name)) || !rec.kitDir) return false;
	let cmd = String((input.tool_input && input.tool_input.command) || '').trim();
	// PowerShell runs a quoted program with its call operator.
	if (String(input.tool_name) === 'PowerShell' && /^&[ \t]/.test(cmd)) cmd = cmd.slice(1);
	const w = words(cmd);
	if (!w || w.length < 5 || w.length > 6 || w[2] !== 'install' || w[3] !== 'project') return false;
	if (w.length === 6 && w[5] !== '--force') return false;
	const exact = (word, want) => {
		const p = word.replace(/\\/g, '/');
		if (!path.isAbsolute(p) || p.split('/').some((x) => x === '.' || x === '..') || p.endsWith('/')) return false;
		const a = posix(path.normalize(p));
		const b = posix(path.resolve(want));
		return WIN ? a.toLowerCase() === b.toLowerCase() : a === b;
	};
	// node as install user recorded it, never as PATH finds it: a node planted earlier on PATH would run the install.
	const node = installedNode();
	return !!node && exact(w[0], node) && exact(w[1], path.join(rec.kitDir, 'scripts', 'kit.mjs')) && exact(w[4], dir) && kitUnchanged(rec);
}

// A write that takes the offending key back out of a settings file is the way out of a settings hold: it goes on to
// the project guard, which asks the owner's yes for any settings write.
function clearsSettings(input, v) {
	const t = String(input.tool_name);
	const ti = input.tool_input || {};
	const target = v.settings.find((s) => ti.file_path && same(String(ti.file_path), s.file));
	if (!target || v.settings.length !== 1) return false;
	let next = null;
	if (t === 'Write') next = String(ti.content ?? '');
	if (t === 'Edit') {
		try { next = fs.readFileSync(target.file, 'utf8'); } catch { return false; }
		next = ti.replace_all ? next.split(String(ti.old_string)).join(String(ti.new_string)) : next.replace(String(ti.old_string), () => String(ti.new_string));
	}
	return next !== null && !settingsProblem(next);
}

// Every launcher refusal is a hold (T16a's "Held" kind): the guard files or settings are not as install left them.
const DENY_PREFIX_RE = /^(?:Held:|Never by a tool:|Owner's yes needed\b|Hand back:)/;
const deny = (reason) => {
	const text = String(reason || '');
	return { hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: DENY_PREFIX_RE.test(text) ? text : `Held: ${text}` } };
};

/** Run the project's guard from the bytes verify() hashed: a file swapped after the check is never loaded. */
function runGuard(real, files, input, fix = 'the owner reinstalls the kit with install project') {
	const dir = real;
	const guard = path.join(real, '.claude', 'guard.cjs');
	if (!files.has(WIN ? guard.toLowerCase() : guard)) return deny(`The kit guard (.claude/guard.cjs) is not in the install record. ${fix}.`);
	const inside = (f, root) => path.resolve(f).toLowerCase().startsWith(path.resolve(root).toLowerCase() + path.sep);
	const key = (f) => (WIN ? path.resolve(f).toLowerCase() : path.resolve(f));
	// The config folder's kit hooks, by the hash install user recorded for each (B23): any other file there, or one
	// changed since install user, is refused like a file outside the record.
	let userFiles = {};
	try { userFiles = JSON.parse(fs.readFileSync(path.join(HOME, 'kit-install.json'), 'utf8')).files || {}; } catch { /* none */ }
	for (const ext of ['.js', '.cjs']) {
		Module._extensions[ext] = function load(mod, filename) {
			const text = files.get(key(filename));
			if (text !== undefined) return mod._compile(text, filename);
			// Only the bytes verify() checked load here, and the Claude config folder's own kit hooks with the bytes install
			// user recorded (even when that folder sits inside the project: a home folder project, a dotfiles repo).
			// Anything else is refused, wherever it is: a link swapped after the check can send a require outside the
			// project (the security review on 330dbbf).
			const rel = inside(filename, HOME) ? posix(path.relative(HOME, filename)) : '';
			const named = /^(?:kit-hooks\/[^/]+\.cjs|kit-tools\/[^/]+\.(?:cjs|mjs))$/i.test(rel) && Object.keys(userFiles).find((k) => (WIN ? k.toLowerCase() === rel.toLowerCase() : k === rel));
			const want = named ? userFiles[named] : null;
			let bytes = null;
			try { bytes = want && fs.readFileSync(filename); } catch { /* missing */ }
			if (!bytes || sha(bytes) !== want) throw new Error(`${posix(inside(filename, dir) ? path.relative(dir, filename) : filename)} is not in the install record`);
			return mod._compile(bytes.toString('utf8'), filename);
		};
	}
	// The guard itself is compiled from the checked bytes under its checked name, never found again by require.
	const m = new Module(guard, null);
	m.filename = guard;
	m.paths = Module._nodeModulePaths(path.dirname(guard));
	m._compile(files.get(key(guard)), guard);
	return m.exports.check(input);
}

/** A kit project with guard files but no record here: its record was deleted, or it predates this launcher. */
function unrecorded(input, only = false) {
	for (const start of (only ? [input.cwd] : [input.cwd, process.env.CLAUDE_PROJECT_DIR]).filter(Boolean)) {
		let d = path.resolve(String(start));
		for (let up = path.dirname(d); ; d = up, up = path.dirname(d)) {
			if (fs.existsSync(path.join(d, '.kit', 'kit-version.json')) && fs.existsSync(path.join(d, '.claude', 'guard.cjs'))) return d;
			if (up === d) break;
		}
	}
	return null;
}

// Every folder a shell command moves into (cd, chdir, pushd, Set-Location, sl, or git -C), at its start or after a
// separator or an opening bracket, resolved from the session's folder. Seen live 2026-11-15: a session started outside
// a kit project worked in one through cd, and the project's guards never ran, since the project was found by the
// session's folder alone. A folder built at run time ($x, %x%, ~, a backtick) stays unread, as for every guard.
// The kit projects a shell command names, other than the session's own (seen live 2026-11-15: a session outside a
// kit project worked in one through cd, and none of its guards ran). A reader of moves always misses a spelling
// (the sweep found command cd, bash -c, eval, cd --, a quote inside a path, GIT_DIR=, 8.3 names, chained relative
// moves), so this reads no moves and fails toward checking: a project is named when its folder's own name appears
// in the command with no name character on either side, in any spelling (case, slashes, quotes, a backslash escape, Git Bash's /c/ form, home as ~ or
// $HOME), when a path in it resolves into the project (a relative path, an 8.3 short name), or when a wildcard in it
// could match the project's path or name; a brace list is expanded and $'...' quoting decoded, as the shell does. A named project's guards run on the call as if it were started there. A
// project whose name only appears in a command costs one more check, never a pass. A name built at run time ($x, a
// backtick) stays unread, as for every guard.
function recordedProjects() {
	let names = [];
	try { names = fs.readdirSync(RECORDS); } catch { return []; }
	const out = [];
	for (const n of names) {
		try {
			const rec = JSON.parse(fs.readFileSync(path.join(RECORDS, n, 'record.json'), 'utf8'));
			if (rec && typeof rec.projectDir === 'string') out.push(path.resolve(rec.projectDir));
		} catch { /* not a record */ }
	}
	return out;
}
function namedProjects(input) {
	if (!input || !SHELLS.includes(input.tool_name)) return [];
	const command = String((input.tool_input && input.tool_input.command) ?? '');
	if (!command.trim()) return [];
	const cwd = path.resolve(String(input.cwd || process.cwd()));
	const fold = (s) => (WIN ? s.toLowerCase() : s);
	const home = posix(require('os').homedir());
	// One spelling for a path: home expanded, forward slashes, no quotes, the drive as c:/, no doubled slashes.
	const norm = (s) => fold(String(s).replace(/(^|[\s=(:;&|"'])(~|\$HOME|\$\{HOME\}|\$env:USERPROFILE|%USERPROFILE%)(?=[/\\\s"']|$)/gi, (m, a) => a + home))
		.replace(/\\/g, '/').replace(/["'`]/g, '').replace(/(^|[\s=(:;&|])\/([a-zA-Z])\//g, (m, a, d) => `${a}${d}:/`).replace(/\/{2,}/g, '/')
		// Windows drops a name's trailing dots (MyApp. is MyApp; the commit security review); . and .. stay.
		.replace(WIN ? /([^\s/.<>=;|&(:])\.+(?=\/|\s|$|[;&|)])/g : /$^/, '$1');
	// $'...' is read as the text bash makes of its escapes, and $"..." as the string itself (the third review, on cd0f9f5).
	const ESC = { n: '\n', t: '\t', r: '\r', a: '\x07', b: '\b', e: '\x1b', E: '\x1b', f: '\f', v: '\v' };
	const decoded = command.replace(/\$'((?:[^'\\]|\\[\s\S])*)'/g, (m, body) => body.replace(/\\(x[0-9a-fA-F]{1,2}|u[0-9a-fA-F]{1,4}|U[0-9a-fA-F]{1,8}|c[\s\S]|[0-7]{1,3}|[\s\S])/g, (e, c) => {
		if (/^[xuU][0-9a-fA-F]/.test(c)) { const n = parseInt(c.slice(1), 16); return n <= 0x10ffff ? String.fromCodePoint(n) : ''; }
		if (/^c[\s\S]$/.test(c)) return String.fromCharCode(c.charCodeAt(1) & 0x1f);
		if (/^[0-7]/.test(c)) return String.fromCharCode(parseInt(c, 8) & 0xff);
		return ESC[c] ?? c;
	})).replace(/\$"/g, '"');
	// A brace list or range ({a,b}, {1..3}, {01..10..2}, {a..e}) builds names the command never writes out: each word is
	// expanded as bash does (zero padding and steps included). Only the names it really makes count, so a command with
	// braces costs no check of a project it does not name (1.33.1: failing closed on every brace, $'' or lone [ ran the
	// guards of every recorded project and timed the hook out). One that would make more than NAMES_MAX names, or nests
	// deeper than bash reads here, cannot be read for sure and is held with its reason (unreadable), never fanned out.
	const NAMES_MAX = 4096;
	const made = [];
	let unreadable = '';
	// bash takes a sign on either end and on the step ({+7..7}, {1..3..+1}); the build 11 repro of the MC3 trial.
	const RANGE = /^(?:([-+]?\d+)\.\.([-+]?\d+)|([A-Za-z])\.\.([A-Za-z]))(?:\.\.([-+]?\d+))?$/;
	const rangeOf = (body) => {
		const m = RANGE.exec(body);
		if (!m) return null;
		const step = Math.abs(Number(m[5] || 1)) || 1;
		if (m[1] !== undefined) {
			const [a, b] = [Number(m[1]), Number(m[2])];
			// Ends past a safe whole number cannot be counted exactly: held (the 1.33.1 review).
			if (![a, b, step].every(Number.isSafeInteger) || Math.floor(Math.abs(b - a) / step) + 1 > NAMES_MAX) return { count: Infinity };
			// bash pads to the longer end when either end starts with a 0.
			const width = /^[-+]?0\d/.test(m[1]) || /^[-+]?0\d/.test(m[2]) ? Math.max(m[1].length, m[2].length) : 0;
			const pad = (n) => (n < 0 ? '-' + String(-n).padStart(width - 1, '0') : String(n).padStart(width, '0'));
			const out = [];
			const n = Math.floor(Math.abs(b - a) / step) + 1;
			for (let k = 0; k < n; k++) out.push(pad(a <= b ? a + k * step : a - k * step));
			return { alts: out };
		}
		const [a, b] = [m[3].charCodeAt(0), m[4].charCodeAt(0)];
		const out = [];
		for (let i = a; a <= b ? i <= b : i >= b; i += a <= b ? step : -step) out.push(String.fromCharCode(i));
		return { alts: out };
	};
	// The first group bash expands in a word, read as bash does (build 11, the MC3 trial's repro: a{p,{z}}p built app
	// unread): a brace and its matching close, with a comma at its own level (a list, whose items may hold braces of
	// their own) or a range; any other brace is text, and the search goes on inside it.
	// A word is a list of characters, each marked quoted or not: a quoted or escaped brace or comma is text to bash. The
	// pairs are found in one pass with a stack (the push security review: a scan per brace was quadratic, and a brace
	// with no close ended the search where bash skips it).
	const WORD_MAX = 8192;
	// The work one command may cost the reader, in characters scanned over every expansion (the push security review:
	// nested lists could multiply the scans past the hook's 10 s). Past it the command is held as unreadable.
	const WORK_MAX = 2000000;
	let work = 0;
	const firstGroup = (w) => {
		work += w.length;
		if (work > WORK_MAX) { unreadable = 'braces that would take the guard too long to read'; return null; }
		const stack = [];
		let best = null;
		for (let j = 0; j < w.length; j++) {
			if (w[j].q) continue;
			if (w[j].c === '{') stack.push({ start: j, cuts: [] });
			else if (w[j].c === ',' && stack.length) stack[stack.length - 1].cuts.push(j);
			else if (w[j].c === '}' && stack.length) {
				const g = stack.pop();
				if (best && best.start < g.start) continue;
				if (g.cuts.length) {
					const alts = [];
					let from = g.start + 1;
					for (const c of [...g.cuts, j]) { alts.push(w.slice(from, c)); from = c + 1; }
					best = { start: g.start, end: j, alts };
				} else if (w.slice(g.start + 1, j).every((x) => !x.q && x.c !== '{' && x.c !== '}')) {
					const r = rangeOf(w.slice(g.start + 1, j).map((x) => x.c).join(''));
					if (r) best = { start: g.start, end: j, ...r, alts: r.alts && r.alts.map((a) => [...a].map((c) => ({ c, q: false }))) };
				}
			}
		}
		return best;
	};
	const expandWord = (w, depth = 0) => {
		if (unreadable) return;
		const g = firstGroup(w);
		if (unreadable) return;
		if (!g) { if (made.length >= NAMES_MAX) unreadable = `more than ${NAMES_MAX} names from its braces`; else made.push(w.map((x) => x.c).join('')); return; }
		if (depth > 16) { unreadable = 'braces nested deeper than the guard reads'; return; }
		if (g.count === Infinity) { unreadable = `more than ${NAMES_MAX} names from its braces`; return; }
		for (const alt of g.alts) expandWord([...w.slice(0, g.start), ...alt, ...w.slice(g.end + 1)], depth + 1);
	};
	// Each word is read two ways and both count, so a reading the guard gets wrong can only add a check: as bash splits
	// and quotes it, and as plain text split at spaces (the reading before build 11).
	const bashWords = (s) => {
		const words = [];
		let cur = [];
		let q = null;
		for (let i = 0; i < s.length; i++) {
			const ch = s[i];
			if (q === "'") { if (ch === "'") q = null; else cur.push({ c: ch, q: true }); continue; }
			// In double quotes a backslash escapes only $ ` " \ and a new line; before anything else it stays (bash).
			if (q === '"') { if (ch === '"') q = null; else if (ch === '\\' && i + 1 < s.length && /[$`"\\\n]/.test(s[i + 1])) cur.push({ c: s[++i], q: true }); else cur.push({ c: ch, q: true }); continue; }
			if (ch === "'" || ch === '"') { q = ch; continue; }
			if (ch === '\\' && i + 1 < s.length) { cur.push({ c: s[++i], q: true }); continue; }
			if (/\s/.test(ch)) { if (cur.length) words.push(cur); cur = []; continue; }
			cur.push({ c: ch, q: false });
		}
		if (cur.length) words.push(cur);
		return words;
	};
	const plainWords = decoded.split(/\s+/).filter(Boolean).map((w) => [...w].map((c) => ({ c, q: false })));
	const bWords = bashWords(decoded);
	for (const w of [...bWords, ...plainWords]) {
		if (!w.some((x) => x.c === '{')) continue;
		if (w.length > WORD_MAX) { unreadable = `a word over ${WORD_MAX} characters with braces in it`; break; }
		expandWord(w);
	}
	// A backslash is a separator on Windows and an escape in a POSIX shell (my\ app is "my app"): both readings count.
	const spelled = `${decoded} ${made.join(' ')}`;
	let text = `${norm(spelled)} ${norm(spelled.replace(/\\(.)/g, '$1'))}`;
	// A comma ends a word in a PowerShell list (a,b), and is a plain character inside a bracket set ([a,b]pp, K120):
	// both readings count.
	const tokens = [...new Set([...text.split(/[\s;&|(){}=,]+/), ...text.split(/[\s;&|(){}=]+/)].filter(Boolean))];
	// A wildcard (*, ?, [set], [!set], [[:alpha:]]) is compiled once and matched without a regex, in time linear in the
	// two lengths for each star (the third review). A [ with no ] after it is a plain character, as in the shell.
	const POSIX = { alpha: /[A-Za-z]/, digit: /[0-9]/, alnum: /[A-Za-z0-9]/, upper: /[A-Z]/, lower: /[a-z]/, space: /\s/, blank: /[ \t]/,
		punct: /[!-\/:-@[-`{-~]/, xdigit: /[0-9A-Fa-f]/, word: /\w/, cntrl: /[\x00-\x1f\x7f]/, print: /[ -~]/, graph: /[!-~]/, ascii: /[\x00-\x7f]/ };
	const compile = (g) => {
		const pat = [];
		const lastClose = g.lastIndexOf(']');
		for (let i = 0; i < g.length; i++) {
			const ch = g[i];
			if (ch === '*') { if (pat[pat.length - 1] !== '*') pat.push('*'); continue; }
			if (ch === '?') { pat.push('?'); continue; }
			if (ch === '[' && lastClose > i + 1) {
				let j = i + 1;
				const neg = g[j] === '!' || g[j] === '^';
				if (neg) j++;
				const items = [];
				let first = true;
				let closed = -1;
				for (; j < g.length; j++) {
					if (g[j] === ']' && !first) { closed = j; break; }
					first = false;
					const cls = g[j] === '[' && g[j + 1] === ':' ? /^\[:([a-z]+):\]/.exec(g.slice(j, j + 12)) : null;
					if (cls && POSIX[cls[1]]) { items.push(POSIX[cls[1]]); j += cls[0].length - 1; continue; }
					if (g[j + 1] === '-' && j + 2 < g.length && g[j + 2] !== ']') { items.push([g[j], g[j + 2]]); j += 2; continue; }
					items.push(g[j]);
				}
				if (closed > 0) { pat.push({ neg, items }); i = closed; continue; }
			}
			pat.push(ch);
		}
		return pat;
	};
	const one = (p, c) => {
		if (p === '?') return true;
		// The pattern was folded with the command on Windows, so its letters match either case there; a class still reads
		// the name as written (the build 16 sweep: [!a-z]yApp is MyApp).
		if (typeof p === 'string') return p === c || (WIN && p.toLowerCase() === c.toLowerCase());
		const hit = p.items.some((x) => (x instanceof RegExp ? x.test(c) : Array.isArray(x) ? c >= x[0] && c <= x[1] : x === c));
		return hit !== p.neg;
	};
	const globMatch = (pat, str) => {
		let pi = 0, si = 0, star = -1, mark = 0;
		while (si < str.length) {
			if (pi < pat.length && pat[pi] !== '*' && one(pat[pi], str[si])) { pi++; si++; } else if (pi < pat.length && pat[pi] === '*') { star = pi++; mark = si; } else if (star >= 0) { pi = star + 1; si = ++mark; } else return false;
		}
		while (pi < pat.length && pat[pi] === '*') pi++;
		return pi === pat.length;
	};
	const isGlob = (t) => /[*?]/.test(t) || (t.indexOf('[') >= 0 && t.indexOf(']', t.indexOf('[') + 2) > 0);
	// A wildcard names what it matches on disk, as the shell expands it from the session's folder: a * in a folder with
	// no kit project names none, wherever the projects are (the 1.33.1 sweep: matching it against every project's name
	// ran all their guards). Past GLOB_MAX matches or READS_MAX folder reads it cannot be read for sure and is held.
	const GLOB_MAX = 4096;
	const READS_MAX = 256;
	let reads = 0;
	const expandGlob = (t) => {
		const drive = /^[a-z]:\//i.exec(t);
		const rootLen = drive ? 3 : t.startsWith('/') ? 1 : 0;
		// A relative wildcard is read from the session's folder and from every folder the command names, since a cd before
		// it may have moved there (the 1.33.1 review).
		let bases = rootLen ? [t.slice(0, rootLen)] : [posix(cwd) + '/', ...dirs.map((d) => posix(d) + '/')];
		// Every folder a wildcard part matched is named, not only the last part's: a file part after it (A*/x.tx?) matches
		// no folder, and the project it sits in is still reached.
		const found = [];
		for (const seg of t.slice(rootLen).split('/').filter(Boolean)) {
			// bash climbs out of a link where it points (the 1.42.0 sweep, L5): both parents are read.
			if (seg === '..') { bases = [...new Set(bases.flatMap((b) => [b + '../', physicalUp(b)].filter(Boolean)))]; continue; }
			if (!isGlob(seg)) { bases = bases.map((b) => b + seg + '/'); continue; }
			// The folders read are named too (a link on the way, zz/.claude/g*, reaches the project it points into).
			found.push(...bases);
			const pat = compile(seg);
			const next = [];
			for (const b of bases) {
				if (++reads > READS_MAX) { unreadable = 'more folder reads than the guard makes for its wildcards'; return []; }
				let ents = [];
				try { ents = fs.readdirSync(b, { withFileTypes: true }); } catch { continue; }
				// K120 (1.42.0): only a folder or a link can be or lead into a kit project, so a plain file match is no name
				// (a wildcard over thousands of files was held). The name is matched as folded and as written: on Windows a
				// capital class ([[:upper:]]pp) matches App, which the folded app never does.
				for (const e of ents) if ((e.isDirectory() || e.isSymbolicLink()) && (globMatch(pat, fold(e.name)) || globMatch(pat, e.name))) next.push(b + e.name + '/');
				if (next.length > GLOB_MAX) { unreadable = `more than ${GLOB_MAX} matches for its wildcards`; return []; }
			}
			bases = next;
			found.push(...next);
		}
		return [...new Set([...found, ...bases])].map((b) => b.replace(/\/$/, ''));
	};
	// A relative path, an 8.3 short name or a wildcard's match: the folder it names, as the file system resolves it from
	// the session. A kit project the launcher has no record for is found from these too, so it holds the call as it
	// would there.
	const unrec = [];
	const seen = new Set();
	const dirs = [];
	// K242 (build 23a): the folder cap bounds the folders a wildcard is read from. Matches of the last wildcard are read
	// from by nothing after them, so past the cap they are still named and checked, never held for the count alone
	// (du -sh node_modules/* over a few hundred packages was held). capOn is off only while that last wildcard expands.
	let capOn = true;
	const resolveTo = (t, from = cwd) => {
		// A climb through a link also names where bash lands: the link target's parent (L5).
		if (/(^|[\\/])\.\.($|[\\/])/.test(t)) {
			const rooted = path.isAbsolute(t) || /^[A-Za-z]:/.test(t);
			let p = rooted ? path.parse(path.resolve(from, t)).root : path.resolve(from);
			for (const part of t.split(/[\\/]/).slice(/^[A-Za-z]:/.test(t) ? 1 : 0)) {
				if (part === '..') p = physicalUp(p) || path.dirname(p);
				else if (part && part !== '.') p = path.join(p, part);
			}
			if (!same(p, path.resolve(from, t))) resolveOnce(p);
		}
		resolveOnce(path.resolve(from, t));
	};
	const resolveOnce = (abs) => {
		let real = '';
		try { real = fs.realpathSync.native(abs); } catch { return; }
		if (seen.has(real)) return;
		seen.add(real);
		try {
			if (fs.statSync(real).isDirectory()) {
				if (dirs.length < DIRS_MAX) dirs.push(real);
				else if (capOn) unreadable = `more than ${DIRS_MAX} folders to read its wildcards from`;
			}
		} catch { /* gone */ }
		text += ` ${norm(real)}`;
		const u = unrecorded({ cwd: real }, true);
		if (u && !unrec.some((x) => same(x, u))) unrec.push(u);
	};
	// Paths first, so a relative wildcard is also read from the folders they name. A bare name (cd app) is a folder too
	// when it is one, from the session's folder or from a folder named before it (the review of c07f2bd); a command whose
	// wildcards follow more folders than the guard reads is held.
	// K120 (1.42.0): a command that names many folders and no wildcard (ls d0 ... d69) was held; with no wildcard to read
	// from them, the cap is for the passes alone.
	const DIRS_MAX = tokens.some(isGlob) ? 64 : 256;
	// Each folder is listed once and its names looked up, not a stat per word and folder: 4,000 bare names beside 60
	// folders took about 9 s of the hook's 10 s (K120).
	// The names are compared without case or Unicode form on every platform (a file system that ignores them, as on
	// macOS, finds App for app; the commit security review); a name that does not exist as written fails at resolveTo.
	const key = (s) => String(s).normalize('NFC').toLowerCase();
	const listed = new Map();
	const namesIn = (base) => {
		if (!listed.has(base)) {
			const s = new Set();
			try { for (const e of fs.readdirSync(base, { withFileTypes: true })) if (e.isDirectory() || e.isSymbolicLink()) s.add(key(e.name)); } catch { /* unreadable: none */ }
			listed.set(base, s);
		}
		return listed.get(base);
	};
	const rooted = (t) => /^([a-z]:)?[\\/]/i.test(t) || t.startsWith('~');
	// Read again while a pass finds a new folder, so a name inside a folder found later in the pass is read from it too
	// (cd a && cd b && cd a, the review of bfad509); DIRS_MAX bounds the passes. A relative path is read from every
	// folder found as well, so a chain of moves (cd .. && cd .. && cd ..) is followed to its end (K120).
	// A path that climbs (..) is read from a found folder only as many times as the command writes a climb, so it never
	// walks on past what the moves could reach.
	// Counted on the text the tokens come from (quotes gone, braces made), so a quoted ".." counts (the commit security
	// review); each reading of the command counts, which can only read further.
	let climbs = (text.match(/(^|[/\s;&|(=])\.\.(?=$|[/\s;&|)])/g) || []).length;
	for (let before = -1; before !== dirs.length && !unreadable;) {
		before = dirs.length;
		for (const t of tokens) {
			if (isGlob(t) || /\$/.test(t)) continue;
			if (/[/~.]/.test(t)) {
				if (rooted(t)) { resolveTo(t); continue; }
				resolveTo(t);
				const climb = /(^|[\\/])\.\.($|[\\/])/.test(t);
				// The build 16 sweep: a dotted name was resolved from every folder found (28 s for 1,800 names beside 250
				// folders). Only a first part that is a folder or link there can lead anywhere new; a plain file in a
				// folder already read adds nothing, so it is looked up in the folder's listing first.
				const head = t.split('/')[0];
				// A name Windows reads as another (an 8.3 short name with ~, a trailing dot or space, a stream after :) is
				// not in the listing as written, so it is resolved (the commit security review).
				const leads = (base) => climb || head === '.' || head === '' || /[~:]|[. ]$/.test(head) || namesIn(base).has(key(head));
				for (const base of dirs.slice()) {
					if (climb && climbs <= 1) break;
					if (!leads(base)) continue;
					const had = dirs.length;
					resolveTo(t, base);
					if (climb && dirs.length > had) climbs--;
				}
				continue;
			}
			for (const base of [cwd, ...dirs]) if (namesIn(base).has(key(t))) resolveTo(path.join(base, t));
		}
	}
	const lastGlob = tokens.reduce((at, t, i) => (isGlob(t) ? i : at), -1);
	for (const [i, t] of tokens.entries()) {
		if (unreadable) break;
		if (!isGlob(t)) continue;
		const matches = expandGlob(t);
		capOn = i !== lastGlob;
		for (const m of matches) resolveTo(m);
		capOn = true;
	}
	const WORD = /[A-Za-z0-9_.-]/;
	// p appears with no name character after it; bounded, with none before it either (a name may hold a space, so it
	// is never read as one word of the command).
	const has = (p, bounded) => {
		for (let i = text.indexOf(p); i >= 0; i = text.indexOf(p, i + 1)) {
			const next = text[i + p.length];
			if ((next === undefined || !WORD.test(next)) && (!bounded || i === 0 || !WORD.test(text[i - 1]))) return true;
		}
		return false;
	};
	const out = [];
	const recorded = recordedProjects();
	let goneState = null;
	const getGoneState = () => {
		if (goneState) return goneState;
		const bases = [...new Set([cwd, real(cwd), ...dirs].map((b) => path.resolve(b)))];
		const envMap = new Map();
		for (const [k, v] of Object.entries(process.env)) {
			if (typeof v === 'string' && v) envMap.set(k.toLowerCase(), norm(v));
		}
		const expandEnvPct = (s) => {
			if (!/%[a-z_][a-z0-9_()]*%/i.test(s)) return null;
			let changed = false;
			const out = s.replace(/%([a-z_][a-z0-9_()]*?)%/gi, (m, k) => {
				const v = envMap.get(k.toLowerCase());
				if (v === undefined) return m;
				changed = true;
				return v;
			});
			return changed ? out : null;
		};
		const splitAttached = (s) => {
			const res = [s];
			if (/[<>]/.test(s)) res.push(...s.split(/[<>]+/));
			const extra = [];
			for (const p of res) {
				const colon = p.indexOf(':');
				if (colon >= 2) extra.push(p.slice(colon + 1));
				if (/^-[a-z](?=[./\\~]|[a-z]:[\\/])/i.test(p)) extra.push(p.slice(2));
			}
			return [...res, ...extra];
		};
		const rawPreNorm = [
			...bWords.map((w) => w.map((x) => x.c).join('')),
			...plainWords.map((w) => w.map((x) => x.c).join('')),
			...made,
		].flatMap(splitAttached).map(norm);
		const rawPostNorm = tokens.flatMap(splitAttached);
		const allPathCandidates = [...rawPreNorm, ...rawPostNorm].flatMap((s) => {
			const ex = expandEnvPct(s);
			return ex ? [s, ex] : [s];
		});
		const pathTokens = [...new Set(
			allPathCandidates.filter((t) => t && !isGlob(t) && !/\$/.test(t) && /[/.:]/.test(t))
		)];
		const lexRealCache = new Map();
		const resolveLexReal = (abs) => {
			let cur = path.resolve(abs);
			const tail = [];
			for (;;) {
				if (lexRealCache.has(cur)) {
					const r = lexRealCache.get(cur);
					return tail.length ? path.join(r, ...tail.reverse()) : r;
				}
				try {
					const r = fs.realpathSync.native(cur);
					lexRealCache.set(cur, r);
					return tail.length ? path.join(r, ...tail.reverse()) : r;
				} catch {
					const up = path.dirname(cur);
					if (up === cur) return path.resolve(abs);
					tail.push(path.basename(cur));
					cur = up;
				}
			}
		};
		const hitsTarget = (candNorm, targets) => targets.some((tp) => candNorm === tp || candNorm.startsWith(tp.endsWith('/') ? tp : `${tp}/`));
		const hitsStaged = (candNorm, targets) => targets.some((tp) => {
			const prefix = candNorm.endsWith('/') ? candNorm : `${candNorm}/`;
			if (!tp.startsWith(prefix)) return false;
			const tail = tp.slice(prefix.length);
			return Boolean(tail) && tail.split('/').every((seg) => has(seg, true));
		});
		goneState = { bases, pathTokens, resolveLexReal, hitsTarget, hitsStaged };
		return goneState;
	};
	// Intake #173: a deleted project only matches commands that actually target its path (exact path, below cwd,
	// relative to a live ancestor in [cwd, ...dirs], or lexical token resolving into it), never bare basename.
	const matchesGone = (dir, p, name) => {
		const { bases, pathTokens, resolveLexReal, hitsTarget, hitsStaged } = getGoneState();
		const dirReal = resolveLexReal(dir);
		const pReal = norm(dirReal);
		const targets = pReal === p ? [p] : [p, pReal];
		const dirForms = dirReal === dir ? [dir] : [dir, dirReal];
		for (const b of bases) {
			for (const d of dirForms) {
				const rel = norm(posix(path.relative(b, d)));
				if (rel && !rel.startsWith('..') && !path.isAbsolute(rel)) {
					if (has(rel, true)) return true;
					const segs = rel.split('/');
					if (segs.length > 1 && segs.every((seg) => has(seg, true))) return true;
				}
			}
		}
		for (const t of pathTokens) {
			const isRoot = rooted(t);
			for (const b of (isRoot ? [cwd] : bases)) {
				const abs = path.resolve(b, t);
				const cand = norm(posix(abs));
				if (hitsTarget(cand, targets) || hitsStaged(cand, targets)) return true;
				if (cand.split('/').includes(name)) {
					const candReal = norm(posix(resolveLexReal(abs)));
					if (candReal !== cand && hitsTarget(candReal, targets)) return true;
				}
				if (/(^|[\\/])\.\.($|[\\/])/.test(t)) {
					let cur = isRoot ? path.parse(abs).root : path.resolve(b);
					for (const part of t.split(/[\\/]/).slice(/^[A-Za-z]:/.test(t) ? 1 : 0)) {
						if (part === '..') cur = physicalUp(cur) || path.dirname(cur);
						else if (part && part !== '.') cur = path.join(cur, part);
					}
					const phys = norm(posix(cur));
					if (phys !== cand && (hitsTarget(phys, targets) || hitsStaged(phys, targets))) return true;
				}
			}
		}
		if ((/[`$]/.test(text) || /%[a-z_][a-z0-9_()]*%/i.test(text)) && has(name, true)) return true;
		return false;
	};
	for (const dir of recorded) {
		const p = norm(dir);
		const name = norm(path.basename(dir));
		const under = norm(posix(path.relative(cwd, dir)));
		const below = under && !under.startsWith('..') && !path.isAbsolute(under);
		if (gone(dir)) {
			if (has(p) || (below && has(under, true)) || matchesGone(dir, p, name)) out.push(dir);
		} else if (has(p) || has(name, true) || (below && has(under, true))) {
			out.push(dir);
		}
	}
	// A folder found by its real path may be a recorded project under another spelling (an 8.3 short name): that record's.
	for (const u of unrec) {
		const dir = recorded.find((d) => same(d, u)) || u;
		if (!out.some((x) => same(x, dir))) out.push(dir);
	}
	if (unreadable) out.unreadable = unreadable;
	return out;
}

// E35 (1.36.0, reproduced on 1.35.0 from the folder above a kit project): a file tool names its project by its path, as
// a shell command does by its words, so a Write or Edit of a kit project's file from outside it runs that project's
// guards. A recorded project that holds the path, else a kit project found above it.
// The tools that write a file by its path; a read changes nothing a guard keeps (the 1.36.0 sweep).
const FILE_WRITES = ['Write', 'Edit', 'MultiEdit', 'NotebookEdit'];
function fileProjects(input) {
	const ti = (input && input.tool_input) || {};
	const p = ti.file_path ?? ti.notebook_path;
	if (!FILE_WRITES.includes(input && input.tool_name) || typeof p !== 'string' || !p) return [];
	const out = [];
	// A network path is never touched here (a share that does not answer would stall every call to the hook's time-out),
	// and it cannot be placed in a project without it: held, with the way out. A \\?\ or \\.\ drive path is the drive path.
	let spelled = String(p);
	if (WIN && /^[\\/]{2}[?.][\\/][a-zA-Z]:/.test(spelled)) spelled = spelled.slice(4);
	if (/^[\\/]{2}/.test(spelled)) { out.held = 'writes to a network path'; return out; }
	let abs = path.resolve(String(input.cwd || process.cwd()), spelled);
	// A file with a second name (a hard link) may be a guard file under another path: held, as state.mjs and install hold it.
	// stat, not lstat: a link outside the project that leads to such a file is held as the file is (the commit review).
	try { if (fs.statSync(abs).nlink > 1) { out.held = 'writes a file that has a second name (a hard link)'; return out; } } catch { /* not there yet */ }
	try { abs = fs.realpathSync.native(abs); } catch { try { abs = path.join(fs.realpathSync.native(path.dirname(abs)), path.basename(abs)); } catch { /* not there yet */ } }
	const real = (d) => { try { return fs.realpathSync.native(d); } catch { return d; } };
	// A recorded folder is matched by its real path and handed on by its recorded spelling, the one its record answers to.
	const inside = (d) => { const rel = path.relative(real(d), abs); return rel !== '' && !rel.startsWith('..') && !path.isAbsolute(rel); };
	out.push(...recordedProjects().filter(inside));
	const u = unrecorded({ cwd: path.dirname(abs) }, true);
	if (u && !out.some((x) => same(real(x), u))) out.push(u);
	return out;
}

/**
 * Whether a recorded folder is gone (K94, build 12): the file system says it is not there, and no folder above it
 * holds its name in another case. A folder the session cannot read (a denied read, set by a command the guards allow)
 * is there (the build 12 sweep: existsSync read it as gone, and its guards were skipped).
 */
function gone(dir) {
	try { fs.lstatSync(dir); return false; } catch (e) { if (e.code !== 'ENOENT') return false; }
	const parent = path.dirname(dir);
	if (parent === dir) return true;
	try {
		const base = path.basename(dir).toLowerCase();
		return !fs.readdirSync(parent).some((n) => n.toLowerCase() === base);
	} catch (e) { return e.code === 'ENOENT' || e.code === 'ENOTDIR'; }
}

// Whether a call is the forget of this gone project and nothing else: one shell command, node running a kit.mjs with
// forget and this folder, no separator, redirect, substitution or variable anywhere in it.
function forgets(input, dir) {
	if (!SHELLS.includes(input && input.tool_name)) return false;
	const command = String(((input && input.tool_input) || {}).command ?? '').trim();
	if (/[;&|<>`$()\n{}]/.test(command.replace(/^&\s+/, ''))) return false;
	const m = /^(?:&\s+)?(?:"([^"]+)"|(\S+))\s+(?:"([^"]+)"|(\S+))\s+forget\s+(?:"([^"]+)"|([^"\s]+))$/i.exec(command);
	if (!m) return false;
	const fold = (s) => (WIN ? s.toLowerCase() : s);
	const same = (a, b) => fold(posix(a)) === fold(posix(b));
	const cwd = String(input.cwd || process.cwd());
	// The program is node by name or the node that runs this launcher, and the script is the installed kit's own
	// kit.mjs, by its real path (the push security review: any script named kit.mjs passed).
	const program = m[1] || m[2];
	if (!(program === 'node' || same(path.resolve(cwd, program), process.execPath) || same(path.resolve(cwd, program), process.execPath.replace(/\.exe$/i, '')))) return false;
	let kitDir = null;
	try { kitDir = JSON.parse(fs.readFileSync(path.join(HOME, 'kit-install.json'), 'utf8')).kitDir || null; } catch { return false; }
	const real = (p) => { try { return fs.realpathSync.native(p); } catch { return null; } };
	const script = real(path.resolve(cwd, m[3] || m[4]));
	const kitScript = kitDir && real(path.join(kitDir, 'scripts', 'kit.mjs'));
	if (!script || !kitScript || !same(script, kitScript)) return false;
	return same(path.resolve(cwd, m[5] || m[6]), path.resolve(dir));
}

// K206 P3: the rules once named a fixed ~/.claude path, and ~ is always the real home, so a session on another Claude
// folder (a throwaway, a probe, a plugin) ran that folder's kit tool, or none. Running a kit tool from a Claude folder
// other than the one this launcher was installed into is held, with this session's own command; reading one is not.
// A folder counts only when it holds a kit install, so the kit source's user/ tree and plain files pass.
// The command is read as words (quotes, escaped spaces and the separators ; & | ( ) newline and a backtick), and only a
// segment whose program is node counts: node's option words are skipped to find the script, a cd, pushd or Set-Location
// moves the folder the next relative path is read from, ~ and the home variables of both shells are expanded, a leading
// /c/ is read as C:/ on Windows, and the folders are compared by their real paths (a link or an 8.3 name is the same
// folder). Shells that run a string (bash -c, powershell -Command, cmd /c, eval) are read the same way, inside it.
// What it stops is a slip, not a determined workaround: a folder or script built at run time (X=O; node $X/...), a
// wildcard, Start-Process or a script that spawns node are not read, as for every guard here.
const KIT_TOOL = new RegExp('^(.+?)/(skills/[\\w.-]+/[\\w.-]+\\.[cm]js|kit-tools/[\\w./-]+|kit-hooks/[\\w./-]+)$', WIN ? 'i' : '');
// The words of a shell command, in segments: a quoted piece joins the word it touches ("O"/x is one word).
function shellSegments(command) {
	const segs = [[]];
	let word = null;
	const end = () => { if (word !== null) segs[segs.length - 1].push(word); word = null; };
	const cut = () => { end(); if (segs[segs.length - 1].length) segs.push([]); };
	for (let i = 0; i < command.length; i++) {
		const c = command[i];
		if (c === '"') {
			word = word ?? '';
			for (i++; i < command.length && command[i] !== '"'; i++) {
				if (command[i] === '\\' && '"\\$`'.includes(command[i + 1] ?? ' ')) i++;
				word += command[i];
			}
		} else if (c === "'") {
			word = word ?? '';
			for (i++; i < command.length && command[i] !== "'"; i++) word += command[i];
		} else if (c === '\\' && command[i + 1] === ' ') { word = (word ?? '') + ' '; i++; }
		else if (c === ' ' || c === '\t' || c === '\r') end();
		else if (c === '\n' || c === ';' || c === '&' || c === '|' || c === '(' || c === ')' || c === '`') cut();
		else word = (word ?? '') + c;
	}
	end();
	return segs.filter((s) => s.length);
}
// The script word node runs, after its option words; null when it runs a string or reads none.
const NODE_VALUE_OPTIONS = new Set(['-r', '--require', '--import', '--loader', '--experimental-loader', '--env-file', '--input-type', '-C', '--conditions', '--title', '--disable-warning', '--watch-path', '--inspect-port']);
function nodeScript(args) {
	for (let k = 0; k < args.length; k++) {
		const a = args[k];
		if (['-e', '-p', '--eval', '--print'].includes(a)) return null;
		if (NODE_VALUE_OPTIONS.has(a)) k++;
		else if (!a.startsWith('-')) return a;
	}
	return null;
}
function otherHomeTool(input, home = HOME, userHome = require('os').homedir()) {
	if (!input || !SHELLS.includes(input.tool_name)) return null;
	const command = String((input.tool_input && input.tool_input.command) ?? '');
	let cur = path.resolve(String(input.cwd || process.cwd()));
	const user = posix(userHome);
	const full = posix(path.resolve(home));
	const spell = input.tool_name === 'Bash' && full.toLowerCase() === posix(path.resolve(userHome, '.claude')).toLowerCase() ? '~/.claude' : full;
	// A word as a path from the folder in effect: home spelled any way, forward slashes, a Git Bash drive as C:/.
	const at = (word) => {
		let t = word.replace(/^(?:~|\$\{?(?:env:)?(?:HOME|USERPROFILE)\}?|%USERPROFILE%)(?=[/\\]|$)/i, user).replace(/\\/g, '/');
		if (WIN) t = t.replace(/^\/([a-zA-Z])(?=\/|$)/, '$1:');
		return posix(path.resolve(cur, t));
	};
	const check = (script) => {
		const m = KIT_TOOL.exec(at(script));
		if (!m || same(m[1], home) || !fs.existsSync(path.join(m[1], 'kit-install.json'))) return null;
		return deny(`this runs ${m[2]} from another Claude folder (${m[1]}), not this session's own. Run this session's copy: node ${spell}/${m[2]} (the start-up line "Kit tools this session" names it). Reading it is fine (Read, grep, cat); only running it is held.`);
	};
	const walk = (text, depth) => {
		for (const words of shellSegments(text)) {
			let i = 0;
			while (i < words.length && (/^[A-Za-z_]\w*=/.test(words[i]) || /^(?:env|exec|command|time|nohup|sudo)$/i.test(words[i]))) i++;
			if (i >= words.length) continue;
			const name = words[i].replace(/\\/g, '/').split('/').pop().toLowerCase().replace(/\.exe$/, '');
			const args = words.slice(i + 1);
			if (/^(?:cd|chdir|pushd|set-location|sl)$/.test(name)) {
				for (let k = 0; k < args.length; k++) {
					if (/^-(?:literal)?path$/i.test(args[k])) { if (args[k + 1] !== undefined) cur = at(args[k + 1]); break; }
					if (!/^-|^\/d$/i.test(args[k])) { cur = at(args[k]); break; }
				}
			} else if (name === 'node' || name === 'nodejs') {
				const script = nodeScript(args);
				const hit = script && check(script);
				if (hit) return hit;
			} else if (depth < 4 && (name === 'eval' || /^(?:sh|bash|zsh|dash|ksh|pwsh|powershell|cmd)$/.test(name))) {
				const flag = name === 'eval' ? -1 : args.findIndex((a) => /^-[a-z]*c$|^-command$|^\/[ck]$/i.test(a));
				const rest = name === 'eval' ? args : flag < 0 ? [] : args.slice(flag + 1);
				const hit = rest.length && walk(rest.length === 1 ? rest[0] : rest.join(' '), depth + 1);
				if (hit) return hit;
			}
		}
		return null;
	};
	return walk(command, 0);
}

function preToolUse(input) {
	const here = projectCheck(input);
	// Each other kit project the command names checks it too, with its own folder as the call's, and holds it as it would
	// a call started there. The strictest answer wins: a refusal, then an ask, then the rest (as guard.cjs merges).
	const mine = findProject(input);
	const extraChecks = [here, blocksApproveCeremony(input), otherHomeTool(input), grant.runsGrantTool(input), editOnMain(input)];
	if (!here && !mine) {
		const selfRepo = selfHostingKitRepo(input.cwd || process.env.CLAUDE_PROJECT_DIR);
		if (selfRepo) {
			extraChecks.push(subagentFence(input), runInstalledTestScope({ ...input, cwd: input.cwd || selfRepo }));
		} else {
			const unfamiliar = unfamiliarRepoRoot(input);
			if (unfamiliar) extraChecks.push(subagentFence(input), unfamiliarFallbackCheck(input, unfamiliar));
		}
	}
	const answers = extraChecks;
	const named = namedProjects(input);
	// One the reader cannot read for sure is held with its reason, never fanned out over every project (1.33.1).
	if (named.unreadable && recordedProjects().some((d) => !(mine && !mine.ambiguous && same(mine.dir, d)))) {
		answers.push(deny(`This command makes ${named.unreadable}, so the kit cannot tell which of its projects it reaches. Split it into smaller commands, or spell the folders out.`));
	}
	// A file path is handed on whole, as the session's folder resolves it: read from the other project's folder, a
	// relative one would name another file (the push security review of E35).
	const ti = input.tool_input || {};
	const key = typeof ti.file_path === 'string' ? 'file_path' : typeof ti.notebook_path === 'string' ? 'notebook_path' : null;
	const fanned = key ? { ...input, tool_input: { ...ti, [key]: path.resolve(String(input.cwd || process.cwd()), ti[key]) } } : input;
	const files = fileProjects(input);
	// Held whether or not a project is recorded: an unrecorded one is reachable too (the commit review).
	if (files.held) answers.push(deny(`Held: this tool ${files.held}, so the kit cannot tell which of its projects it reaches. Use the file's own path on its drive.`));
	for (const dir of [...named, ...files.filter((d) => !named.some((x) => same(x, d)))]) {
		if (mine && !mine.ambiguous && same(mine.dir, dir)) continue;
		// K94 (build 12): a recorded folder that is gone held every command naming it, the forget that clears it included,
		// with a reason that sent the owner to reinstall it. Now forget, alone, passes; anything else naming it is held
		// with the way out, since a command could make it again with guards no install wrote (the build 12 sweep: any
		// reading of which commands write is a parser the shell can differ from, so none is kept).
		if (gone(dir)) {
			if (!forgets(input, dir)) {
				const rawKit = readInstallRecord().kitDir;
				const kitFolder = typeof rawKit === 'string' && rawKit.trim()
					? (rawKit.trim().replace(/\\/g, '/').replace(/\/+$/, '') || '/')
					: '<kit folder>';
				answers.push(deny(`Held: ${posix(dir)} is a kit project that was deleted, and its guard record is still kept. Clear it first, alone: node "${kitFolder}/scripts/kit.mjs" forget "${posix(dir)}" (or ask the owner to).`));
			}
			continue;
		}
		answers.push(projectCheck({ ...fanned, cwd: dir }, true));
	}
	const rank = (o) => { const d = o && o.hookSpecificOutput && o.hookSpecificOutput.permissionDecision; return d === 'deny' ? 3 : d === 'ask' ? 2 : o ? 1 : 0; };
	const best = answers.reduce((best, o) => (rank(o) > rank(best) ? o : best), null);
	// K176: a grant lifts a refusal only when it is the one refusal (the others are not merged into it).
	// The build 23b sweep: an ask beside the one refusal is a hold too, so a grant lifts only a lone hold of either kind.
	if (answers.filter((o) => rank(o) >= 2).length !== 1) return best;
	// M7: the owner's tap lifts ONLY a lone test-scope hold for the main session (same single-hold + non-subagent guard as plugin-launch).
	const bh = best && best.hookSpecificOutput;
	const bReason = String((bh && bh.permissionDecisionReason) || '');
	if (bh && ['deny', 'ask'].includes(bh.permissionDecision) && input && !isSubagentInput(input) && !input.agent_type
		&& /^Owner's yes needed:\s*a local test run\b/.test(bReason) && !/ \| /.test(bReason)
		&& !/\b(?:Held|Never by a tool):/.test(bReason) && m7Approved(input, 'test-scope')) {
		runLifted(input);
		return null;
	}
	const out = grant.lift(best, input, HOME);
	if (out !== best && rank(best) >= 2 && rank(out) < 2) runLifted(input);
	return out;
}

// A user-layer hook compiled from bytes already hashed against the install record. K504: built-ins load; a sibling hook
// gets an empty object and never runs. hold-mode.cjs, where a hold's mode is read, loads the same way when the record
// vouches for its bytes; otherwise it is reported as a missing module, which its caller answers with its own fallback.
function recordedHook(name, bytes, installed) {
	const file = path.join(HOME, 'kit-hooks', name);
	const m = new Module(file, null);
	m.filename = file;
	m.paths = Module._nodeModulePaths(path.dirname(file));
	m.require = (id) => {
		if (Module.isBuiltin(id)) return require(id);
		if (id !== './hold-mode.cjs') return {};
		const sibling = path.join(HOME, 'kit-hooks', 'hold-mode.cjs');
		const held = fs.existsSync(sibling) ? fs.readFileSync(sibling) : null;
		if (held && installed['kit-hooks/hold-mode.cjs'] === sha(held)) return recordedHook('hold-mode.cjs', held, installed);
		throw Object.assign(new Error('Cannot find a recorded copy of hold-mode.cjs'), { code: 'MODULE_NOT_FOUND' });
	};
	m._compile(bytes.toString('utf8'), file);
	return m.exports;
}

// A lifted hold may owe a record (the warm-agents sweep ticket row): the agent-model hook's lifted(input) writes it. The
// hook loads from bytes hashed against the install record, and only when it exports lifted; a failure leaves the lift.
function runLifted(input) {
	let cause = '';
	try {
		const installed = JSON.parse(fs.readFileSync(path.join(HOME, 'kit-install.json'), 'utf8')).files || {};
		const want = installed['kit-hooks/agent-model.cjs'];
		const bytes = fs.readFileSync(path.join(HOME, 'kit-hooks', 'agent-model.cjs'));
		if (!want || sha(bytes) !== want) cause = want ? 'agent-model.cjs hash differs from kit-install.json: lifted() not run' : 'agent-model.cjs has no hash in kit-install.json: lifted() not run';
		else {
			const hook = recordedHook('agent-model.cjs', bytes, installed);
			if (typeof hook.lifted === 'function') hook.lifted(input);
		}
	} catch (e) { cause = `agent-model.cjs lifted() failed: ${e && e.message}`; }
	if (cause) logLiftFailure(input, cause);
	recordLiftEpisode(input);
}

// #192 best-effort episode writer seam: appends a hook episode when a hold is lifted; skips in CI/tests/no-dashboard.
function recordLiftEpisode(input) {
	try {
		if (process.env.CI || process.env.GITHUB_ACTIONS || process.env.NODE_TEST_CONTEXT || process.env.KIT_NO_DASHBOARD === '1') return { ok: false, skipped: true };
		const common = gitCommonDirFs((input && input.cwd) || process.cwd());
		if (!common) return { ok: false, skipped: true };
		const mod = require('./event-log.mjs');
		if (!mod || typeof mod.appendEpisodeBestEffort !== 'function') return { ok: false, skipped: true };
		return mod.appendEpisodeBestEffort(common, { kind: 'hook', detail: String((input && input.tool_name) || 'lifted').slice(0, 80) });
	} catch {
		return { ok: false, skipped: true };
	}
}

// #204 guarded Claude memory adapter seam: skips on missing adapter, propagates kill-switch faults (exitCode 2).
function runClaudeMemoryAdapter(input, opts = {}) {
	let adapter;
	try {
		adapter = require('./memory-adapters/claude.mjs');
	} catch (err) {
		if (err && (err.code === 'MODULE_NOT_FOUND' || /Cannot find module/.test(String(err.message || '')))) {
			return { ok: true, skipped: true, text: '', bytes: 0, output: null };
		}
		return { ok: false, fault: true, ch1: 'mem:off(fault)', text: '', bytes: 0, output: null };
	}
	if (!adapter || typeof adapter.runClaudeMemoryHook !== 'function') {
		return { ok: true, skipped: true, text: '', bytes: 0, output: null };
	}
	return adapter.runClaudeMemoryHook({
		hook_event_name: (input && typeof input.hook_event_name === 'string' && input.hook_event_name) || 'PreToolUse',
		cwd: (input && input.cwd) || process.cwd(),
		tool_name: String((input && input.tool_name) || ''),
		tool_input: (input && input.tool_input && typeof input.tool_input === 'object') ? input.tool_input : {},
		session_id: String((input && input.session_id) || ''),
	}, { claudeHome: HOME, ...opts });
}

// The lift stands whatever happens; a record it could not write leaves one row in the git folder's open log.
function logLiftFailure(input, cause) {
	try {
		let dir = path.resolve(String((input && input.cwd) || process.cwd()));
		for (;;) {
			const dot = path.join(dir, '.git');
			if (fs.existsSync(dot)) {
				if (hasLink(dot)) return;
				let common = dot;
				// K504: no part of the way to the log is a link or a junction: its target is another folder's git.
				if (hasLink(dot)) return;
				if (!fs.statSync(dot).isDirectory()) {
					const m = /^gitdir:\s*(.+)$/m.exec(fs.readFileSync(dot, 'utf8'));
					if (!m) return;
					common = path.resolve(dir, m[1].trim());
					// Checked before commondir is read: through a link, that file names any folder it likes.
					if (hasLink(common)) return;
					try { common = path.resolve(common, fs.readFileSync(path.join(common, 'commondir'), 'utf8').trim()); } catch { /* own folder */ }
				}
				const log = path.join(common, 'kit-guard-open.log');
				if (hasLink(common) || hasLink(log)) return;
				fs.appendFileSync(log,`${JSON.stringify({ kind: 'lift-record', id: 'lift-record', cause, at: new Date().toISOString() })}\n`);
				return;
			}
			const up = path.dirname(dir);
			if (up === dir) return;
			dir = up;
		}
	} catch { /* the log is best effort */ }
}

function projectCheck(input, only = false) {
	const found = findProject(input, only);
	if (found && found.ambiguous) return deny('Held: this session\'s folder name fits more than one installed kit project with a long path, so the kit cannot tell which guards to run. Start the session inside the project folder, or shorten the path.');
	if (!found) {
		// Fails closed: a kit project the launcher has no record for runs no guard until install writes one.
		const dir = unrecorded(input, only);
		if (!dir) return null;
		let rec = {};
		try { const u = JSON.parse(fs.readFileSync(path.join(HOME, 'kit-install.json'), 'utf8')); rec = { kitDir: u.kitDir || null, kitFingerprint: u.kitFingerprint || null }; } catch { /* none */ }
		if (isFix(input, rec, dir)) return null;
		return deny(`This kit project has no guard record in ${posix(RECORDS)}, so no guard can check it and every call is held. Run, alone: ${fixLine(rec, dir)} (or ask the owner to).`);
	}
	const { dir, rec } = found;
	const extra = [input.cwd, process.env.CLAUDE_PROJECT_DIR].filter(Boolean).map((d) => path.resolve(String(d))).filter((d) => !same(d, dir));
	const v = verify(dir, rec, extra);
	if (v.changed.length || v.hooksPath) return isFix(input, rec, dir) ? null : deny(describe(v, rec, dir));
	if (v.settings.length && !clearsSettings(input, v)) return deny(describe(v, rec, dir));
	return runGuard(v.real, v.files, input, `Run, alone: ${fixLine(rec, dir)} (or ask the owner to)`);
}

// ---- The entries install user writes, and the strict check that they are still whole. ----

const shq = (s) => `'${String(s).replace(/'/g, `'\\''`)}'`;
/** A folder as a POSIX shell's PATH names it: Git Bash on Windows reads C:\x as /c/x. */
const shellDir = (p) => (WIN && /^[A-Za-z]:/.test(p) ? `/${p[0].toLowerCase()}${posix(p.slice(2))}` : posix(p));

/**
 * The shell line that starts the launcher: NODE_OPTIONS cleared, and node named by its full path, so neither a
 * settings env nor a PATH or shell function can run code in it or swap the node that runs it.
 *
 * Args:
 *     launcher: the launcher's path
 *     nodePath: the node install user ran with (kit-install.json keeps it)
 *     mode: '' for PreToolUse, 'config-change' for ConfigChange
 */
// R7.2: what the line answers when the start script itself cannot run (gone, or no sh): a deny that names the repair.
const START_FALLBACK = JSON.stringify({ hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: 'Held: the kit guard start script could not run, so no guard could check this call. Stop retrying and ask the owner to run kit.mjs status in the kit folder, then kit.mjs install user from the release copy.' } });
// K285: the same for a settings change, in the shape ConfigChange reads: the change is not applied.
const CONFIG_FALLBACK = JSON.stringify({ decision: 'block', reason: 'Kit: the settings change was not applied: the kit guard start script could not run, so nothing checked it. Ask the owner to run kit.mjs status in the kit folder, then kit.mjs install user from the release copy.' });
const EPHEMERAL_FNM_RE = /(?:^|[\\/])fnm_multishells(?:[\\/]|$)/i;
function isEphemeralNodePath(p) {
	return EPHEMERAL_FNM_RE.test(String(p || ''));
}

/**
 * Resolve an ephemeral fnm_multishells node path to its permanent underlying node binary,
 * keeping non-fnm paths untouched so pinned node paths never break after a shell exits.
 */
function stableNodePath(nodePath = process.execPath, {
	realpath = (p) => fs.realpathSync.native(p),
	exists = (p) => { try { return fs.statSync(p).isFile(); } catch { return false; } },
	resolveFallback = () => resolveNode({ recorded: null }),
} = {}) {
	const raw = String(nodePath || '').trim();
	if (!raw || !isEphemeralNodePath(raw)) return raw;
	try {
		const resolved = realpath(raw);
		if (resolved && !isEphemeralNodePath(resolved) && exists(resolved)) return resolved;
	} catch { /* broken or virtual fnm_multishells path: fall through */ }
	try {
		const fallback = resolveFallback();
		if (fallback && !isEphemeralNodePath(fallback)) return fallback;
	} catch { /* fall through */ }
	return raw;
}

function launchCommand(launcher, nodePath, mode = '') {
	// Every tool call and settings change starts through kit-start.cjs beside the launcher, which holds both files to the
	// install record, limits a slow start, retries once and names the cause; the printf answers if it cannot run at all.
	const start = posix(path.join(path.dirname(launcher), 'kit-start.cjs'));
	const stableNode = stableNodePath(nodePath);
	const fallback = mode === 'config-change' ? CONFIG_FALLBACK : START_FALLBACK;
	return `NODE_OPTIONS= ${shq(shellDir(stableNode))} ${shq(start)} ${shq(posix(launcher))}${mode ? ` ${mode}` : ''} || printf '%s' ${shq(fallback)}`;
}

/** Why the node the guard entries name cannot start them, or ''. */
function configChangeNodeCheck(nodePath = installedNode()) {
	try { if (nodePath && fs.statSync(nodePath).isFile()) return ''; } catch { /* gone */ }
	return 'the node the kit guard entries run is gone, so they could not start (run kit.mjs install user)';
}

/** The node install user recorded beside this launcher, or null. */
function installedNode() {
	try { return JSON.parse(fs.readFileSync(path.join(HOME, 'kit-install.json'), 'utf8')).node || null; } catch { return null; }
}

// The Node floor (require(esm) without a flag): 20.19+, or 22.12+.
const atNodeFloor = (v) => {
	const m = /^(\d+)\.(\d+)\./.exec(String(v || ''));
	if (!m) return false;
	const [major, minor] = [Number(m[1]), Number(m[2])];
	return (major === 20 && minor >= 19) || (major === 22 && minor >= 12) || major > 22;
};

// Where installers and version managers put node. PATH is left out on purpose: checking a candidate runs it, and a
// session's PATH can name a planted program.
function nodeCandidates() {
	const user = require('os').homedir();
	const exe = WIN ? 'node.exe' : 'node';
	const list = WIN
		? ['C:\\Program Files\\nodejs\\node.exe', path.join(user, 'AppData', 'Local', 'Volta', 'bin', exe)]
		: ['/usr/local/bin/node', '/opt/homebrew/bin/node', '/usr/bin/node', path.join(user, '.volta', 'bin', exe)];
	// nvm and fnm keep one folder per version: the newest comes first.
	for (const [root, tail] of WIN
		? [[path.join(user, 'AppData', 'Roaming', 'nvm'), [exe]], [path.join(user, 'AppData', 'Roaming', 'fnm', 'node-versions'), ['installation', exe]]]
		: [[path.join(user, '.nvm', 'versions', 'node'), ['bin', exe]], [path.join(user, '.local', 'share', 'fnm', 'node-versions'), ['installation', 'bin', exe]]]) {
		try {
			for (const v of fs.readdirSync(root).sort((a, b) => b.localeCompare(a, undefined, { numeric: true }))) list.push(path.join(root, v, ...tail));
		} catch { /* that manager is not here */ }
	}
	return list;
}

function nodeVersionOf(file) {
	const r = spawnSync(file, ['--version'], { encoding: 'utf8', timeout: 3000, windowsHide: true, cwd: path.dirname(process.execPath) });
	const m = /^v(\d+\.\d+\.\d+)/.exec(String(r.stdout || ''));
	return r.status === 0 && m ? m[1] : null;
}

/**
 * The node to run the kit with: the recorded one while it stands, else the first candidate that does.
 *
 * Args:
 *     recorded: the node install user recorded
 *     candidates: paths to try in order
 *     versionOf: (path) -> version string or null
 *
 * Returns:
 *     An absolute, present file at the Node floor, or null.
 */
function resolveNode({ recorded = installedNode(), candidates = nodeCandidates(), versionOf = nodeVersionOf } = {}) {
	const stands = (p) => {
		if (typeof p !== 'string' || !path.isAbsolute(p)) return false;
		try { if (!fs.statSync(p).isFile()) return false; } catch { return false; }
		return atNodeFloor(versionOf(p));
	};
	const preferred = [];
	if (recorded) {
		const resolved = isEphemeralNodePath(recorded) ? stableNodePath(recorded, { resolveFallback: () => null }) : recorded;
		if (resolved && !isEphemeralNodePath(resolved)) preferred.push(resolved);
	}
	const stableCandidates = candidates.filter((p) => !isEphemeralNodePath(p));
	const found = [...preferred, ...stableCandidates].find(stands);
	if (found) return found;
	return recorded && stands(recorded) ? recorded : null;
}

const everyTool = (m) => m === undefined|| m === null || m === '' || m === '*' || m === '.*';

/**
 * Whether a settings object still runs this launcher whole, as install wrote it: the exact line (this launcher, the
 * recorded node), on every tool, blocking on failure, with no condition, and on every settings change. A name kept in
 * a neutered entry, or another node, does not count.
 */
function launcherWired(s, launcher = __filename, nodePath = installedNode()) {
	if (!nodePath) return false;
	if (validateHookOnFailure(s, { kitOnly: true })) return false;
	const eq = (a, b) => (WIN ? a.toLowerCase() === b.toLowerCase() : a === b);
	const stableNode = stableNodePath(nodePath);
	const nodes = stableNode && !eq(stableNode, nodePath) ? [stableNode, nodePath] : [stableNode || nodePath];
	const startCjsLine = (np, mode) => {
		const start = posix(path.join(path.dirname(launcher), 'kit-start.cjs'));
		return `NODE_OPTIONS= ${shq(shellDir(np))} ${shq(start)} ${shq(posix(launcher))}${mode ? ` ${mode}` : ''}`;
	};
	const launchLineFor = (np, mode) => {
		const start = posix(path.join(path.dirname(launcher), 'kit-start.cjs'));
		const fallback = mode === 'config-change' ? CONFIG_FALLBACK : START_FALLBACK;
		return `NODE_OPTIONS= ${shq(shellDir(np))} ${shq(start)} ${shq(posix(launcher))}${mode ? ` ${mode}` : ''} || printf '%s' ${shq(fallback)}`;
	};
	const has = (event, mode, extra) => (((s && s.hooks) || {})[event] || []).some((e) => everyTool(e.matcher)
		&& (e.hooks || []).some((h) => h.type === 'command' && !h.if && !h.async && !h.asyncRewake && extra(h) && !h.args
			&& nodes.some((np) => eq(String(h.command || ''), launchLineFor(np, mode))
				|| eq(String(h.command || ''), startCjsLine(np, mode)))));
	// K216: both entries block on failure; a settings check that cannot start must hold the change, not apply it.
	return has('PreToolUse', '', (h) => h.onFailure === 'block') && has('ConfigChange', 'config-change', (h) => h.onFailure === 'block');
}

// ConfigChange: a settings file changed mid-session. A block keeps the old settings in force for this session.
function configChange(input) {
	const source = String(input.source || '');
	if (!['project_settings', 'local_settings', 'user_settings'].includes(source) || !input.file_path) return null;
	let text = null;
	try { text = fs.readFileSync(String(input.file_path), 'utf8'); } catch { /* gone */ }
	let why = '';
	if (source === 'user_settings') {
		// The user settings carry the launcher itself: deleted, unreadable or neutered, every guard goes with them.
		let s = null;
		try { s = JSON.parse(String(text).replace(/^\uFEFF/, '')); } catch { /* below */ }
		why = text === null ? 'it deletes the user settings that run the kit guard launcher'
			: !s ? 'the user settings are no longer valid JSON, so Claude Code would drop the kit guard launcher'
			: settingsProblem(text) || (launcherWired(s) ? configChangeNodeCheck() : 'it removes or changes the kit guard launcher entry in the user settings');
	} else {
		if (text === null || !findProject(input)) return null;
		why = settingsProblem(text);
	}
	if (!why) return null;
	const msg = `Kit: the change to ${posix(input.file_path)} was not applied: ${why}. The owner edits that file by hand, then starts a new session.`;
	return { decision: 'block', reason: msg, systemMessage: msg };
}

// K216: the ConfigChange answer. A throw is a named block: printing nothing would apply the change, and a change that
// drops the launcher would then land while its own check was broken.
function configChangeAnswer(input, check = configChange) {
	if (!input || typeof input !== 'object') return null;
	try { return check(input); } catch (e) {
		const msg = `Kit: the settings change was not applied: the kit could not check it (${String(e && e.message).slice(0, 160)}). Start a new session; run kit.mjs status if this repeats.`;
		return { decision: 'block', reason: msg, systemMessage: msg };
	}
}

/**
 * The git hook check a shim runs. With a hook name, the guard files it checked are written, from the very bytes it
 * hashed, to a folder beside the record, and the copy of the hook is what the shim runs: a file swapped in the project
 * between the check and the run is never the one that runs (the 1.26.0 sweep, C11). The hooks find their helpers
 * beside them ($(dirname "$0")/../.claude), so the helpers run from the checked copies too.
 *
 * Returns:
 *     { why } when held, or { run } the path of the checked copy of the hook ('' with no hook name)
 */
function gitHook(dir, name = '') {
	const rec = readRecord(dir);
	if (!rec) return { why: `Kit: no guard record for ${posix(dir)} in ${posix(RECORDS)}. Run kit.mjs install project.` };
	const v = verify(path.resolve(rec.projectDir || dir), rec);
	if (v.changed.length || v.hooksPath || v.settings.length) return { why: `Kit: git hook held. ${describe(v, rec, path.resolve(rec.projectDir || dir))}` };
	if (!name) return { run: '' };
	const key = `.githooks/${name}`;
	if (!/^[A-Za-z0-9._-]+$/.test(name) || !v.byKey.has(key)) return { why: `Kit: .githooks/${name} is not in the install record; run kit.mjs install project.` };
	const all = [...v.byKey.keys()].sort();
	const id = sha(all.map((k) => `${k}\0${sha(v.byKey.get(k))}`).join('\n')).slice(0, 16);
	const runs = path.join(recordDir(dir), 'run');
	const at = path.join(runs, id);
	// A copy written earlier is used again only while every file in it is the checked bytes and nothing else is there
	// (the review on cfd3813); otherwise it is written afresh.
	const intact = () => {
		const seen = [];
		const walk = (d, rel) => { for (const e of fs.readdirSync(d, { withFileTypes: true })) { const r = rel ? `${rel}/${e.name}` : e.name; if (e.isDirectory()) walk(path.join(d, e.name), r); else seen.push(r); } };
		try { walk(at, ''); } catch { return false; }
		return seen.length === all.length && seen.every((k) => v.byKey.has(k) && sha(fs.readFileSync(path.join(at, ...k.split('/')))) === sha(v.byKey.get(k)));
	};
	if (fs.existsSync(at) && !intact()) fs.rmSync(at, { recursive: true, force: true });
	if (!fs.existsSync(at)) {
		const tmp = `${at}.${process.pid}`;
		for (const k of all) {
			const f = path.join(tmp, ...k.split('/'));
			fs.mkdirSync(path.dirname(f), { recursive: true });
			fs.writeFileSync(f, v.byKey.get(k));
			if (k.startsWith('.githooks/')) fs.chmodSync(f, 0o755);
		}
		try { fs.renameSync(tmp, at); } catch { fs.rmSync(tmp, { recursive: true, force: true }); }
	}
	// Copies from an earlier install go once they are an hour old (a hook still running from one keeps its files).
	try {
		for (const e of fs.readdirSync(runs)) {
			const p = path.join(runs, e);
			if (e !== id && Date.now() - fs.statSync(p).mtimeMs > 3600000) fs.rmSync(p, { recursive: true, force: true });
		}
	} catch { /* nothing to tidy */ }
	return { run: posix(path.join(at, '.githooks', name)) };
}

const UNFAMILIAR_NOTICE = 'Kit: this repository has no kit install record; repo-local setup scripts, lifecycle installs, and destructive or outward shell commands require read-first or owner approval.';

function cmpSemver(a, b) {
	const pa = String(a || '').split('.').map(Number);
	const pb = String(b || '').split('.').map(Number);
	for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
		const d = (pa[i] || 0) - (pb[i] || 0);
		if (d !== 0) return d;
	}
	return 0;
}

/**
 * Compare a Claude config folder's installed user layer version and hook bytes
 * against its kit-install.json record and a project's .kit/kit-version.json.
 */
function userLayerLag(home, projectDir, expected = []) {
	const faults = [];
	let userStamp = {};
	try { userStamp = JSON.parse(fs.readFileSync(path.join(home, 'kit-install.json'), 'utf8')); } catch { return 'kit-install.json missing or unreadable'; }
	const stampedFiles = userStamp.files || {};
	let projVer = '';
	if (projectDir) {
		try { projVer = JSON.parse(fs.readFileSync(path.join(projectDir, '.kit', 'kit-version.json'), 'utf8')).version || ''; } catch { /* unversioned */ }
	}
	if (projVer && userStamp.version && cmpSemver(userStamp.version, projVer) < 0) {
		faults.push(`user layer ${userStamp.version} lags project ${projVer}`);
	}
	const list = new Set([...(Array.isArray(expected) ? expected : []), ...Object.keys(stampedFiles).filter((k) => /^kit-hooks\/[^/]+$/.test(k)).map((k) => k.slice('kit-hooks/'.length))]);
	for (const name of list) {
		const hookFile = path.join(home, 'kit-hooks', name);
		if (!fs.existsSync(hookFile)) {
			faults.push(`kit-hooks/${name} is not installed`);
			continue;
		}
		const want = stampedFiles[`kit-hooks/${name}`];
		if (want && sha(fs.readFileSync(hookFile)) !== want) {
			faults.push(`kit-hooks/${name} differs from kit-install.json`);
		}
	}
	return faults.join('; ');
}

/**
 * Extract @path imports that Claude Code honors, skipping HTML comments,
 * fenced blocks (``` / ~~~), indented code lines, inline code spans, and #anchors.
 */
function extractClaudeImports(text) {
	const out = [];
	const seen = new Set();
	const lines = String(text || '').replace(/\r\n?/g, '\n').split('\n');
	const active = [];
	let fenceChar = '';
	let fenceLen = 0;
	for (const line of lines) {
		const openFence = /^\s{0,3}(`{3,}|~{3,})/.exec(line);
		if (!fenceChar && openFence) {
			fenceChar = openFence[1][0];
			fenceLen = openFence[1].length;
			continue;
		}
		if (fenceChar) {
			if (new RegExp(`^\\s{0,3}${fenceChar}{${fenceLen},}\\s*$`).test(line)) { fenceChar = ''; fenceLen = 0; }
			continue;
		}
		if (/^(?: {4}|\t)/.test(line)) continue;
		active.push(line);
	}
	let stripped = active.join('\n').replace(/<!--[\s\S]*?-->/g, ' ');
	stripped = stripped.replace(/(`+)[\s\S]*?\1/g, ' ');
	for (const m of stripped.matchAll(/(?:^|[\s(])@([A-Za-z0-9._~/-]+\.[A-Za-z0-9_-]+)(?:#[^\s),;]*)?(?=$|[\s),;])/g)) {
		const p = m[1];
		if (!seen.has(p)) { seen.add(p); out.push(p); }
	}
	return out;
}

/**
 * Find AGENTS.md files under projectDir that no CLAUDE.md imports via @AGENTS.md
 * without mutating CLAUDE.md.
 */
function detectAgentsMdShadow(projectDir) {
	if (!projectDir || !fs.existsSync(projectDir)) return [];
	const root = real(projectDir);
	const agents = [];
	const imports = new Set();
	const walk = (dir, relDir) => {
		let entries = [];
		try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
		for (const e of entries) {
			if (e.isSymbolicLink()) continue;
			if (['.git', 'node_modules', '.kit', 'reports'].includes(e.name)) continue;
			const full = path.join(dir, e.name);
			const rel = relDir ? `${relDir}/${e.name}` : e.name;
			if (e.isDirectory()) { walk(full, rel); continue; }
			if (!e.isFile()) continue;
			if (e.name === 'AGENTS.md') agents.push(rel);
			if (e.name === 'CLAUDE.md') {
				let content = '';
				try { content = fs.readFileSync(full, 'utf8'); } catch { /* ignore */ }
				for (const imp of extractClaudeImports(content)) {
					const target = path.resolve(dir, imp);
					const targetReal = real(target);
					const relImport = posix(path.relative(root, targetReal));
					if (!relImport.startsWith('..') && !path.isAbsolute(relImport)) imports.add(WIN ? relImport.toLowerCase() : relImport);
				}
			}
		}
	};
	walk(root, '');
	return agents.filter((rel) => !imports.has(WIN ? rel.toLowerCase() : rel));
}

function skillShellDirectives(projectDir) {
	if (!projectDir || !fs.existsSync(projectDir)) return [];
	const root = path.resolve(projectDir);
	const hits = [];
	for (const base of ['.claude/skills', '.claude/commands', '.agents/skills', '.agents/commands']) {
		const start = path.join(root, ...base.split('/'));
		if (!fs.existsSync(start)) continue;
		const walk = (dir) => {
			for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
				if (e.isSymbolicLink()) continue;
				const full = path.join(dir, e.name);
				if (e.isDirectory()) { walk(full); continue; }
				if (!e.isFile() || !/\.md$/i.test(e.name)) continue;
				const text = fs.readFileSync(full, 'utf8').replace(/\r\n?/g, '\n').replace(/^---\n[\s\S]*?\n---\n?/, '');
				const lines = text.split('\n');
				const kept = [];
				let fenceChar = '';
				let fenceLen = 0;
				let found = false;
				for (const line of lines) {
					const open = /^\s{0,3}(`{3,}|~{3,})(.*)$/.exec(line);
					if (!fenceChar && open) {
						fenceChar = open[1][0];
						fenceLen = open[1].length;
						if (open[2].trim().startsWith('!')) found = true;
						continue;
					}
					if (fenceChar) {
						if (new RegExp(`^\\s{0,3}${fenceChar}{${fenceLen},}\\s*$`).test(line)) { fenceChar = ''; fenceLen = 0; }
						continue;
					}
					if (/^(?: {4}|\t)/.test(line)) continue;
					kept.push(line);
				}
				if (!found) {
					let cleaned = kept.join('\n').replace(/<!--[\s\S]*?-->/g, ' ');
					cleaned = cleaned.replace(/(?:^|[^!\\])(`+)[\s\S]*?\1/g, ' ');
					if (/(?:^|[^\\])!(`+)[^`\n]*\1/.test(cleaned)) found = true;
				}
				if (found) hits.push(posix(path.relative(root, full)));
			}
		};
		walk(start);
	}
	return hits;
}

const IS_INSTALLED_LAUNCHER = path.basename(__dirname) === 'kit-tools' && path.basename(path.dirname(__dirname)) !== 'user';
const LISTED_CALLER_ROLE = /^(?:[\w.-]+:)?(builder|tester|writer|checker|reviewer|implementer|researcher|scanner|auditor|verifier|test-writer|test-reviewer|drafter|explore|plan|general-purpose)$/i;

function isSubagentInput(input) {
	if (!input || typeof input !== 'object') return false;
	if (input.agent_id || input.agentId) return true;
	const role = String(input.agent_type || input.agentRole || input.subagent_type || '').trim();
	return Boolean(role && LISTED_CALLER_ROLE.test(role));
}

function readInstallRecord() {
	try {
		const parsed = JSON.parse(fs.readFileSync(path.join(HOME, 'kit-install.json'), 'utf8'));
		return parsed && typeof parsed === 'object' ? parsed : {};
	} catch { return {}; }
}

function gitCommonDirFs(startDir) {
	if (!startDir) return null;
	for (let dir = path.resolve(String(startDir)); ; dir = path.dirname(dir)) {
		const dotGit = path.join(dir, '.git');
		let st = null;
		try { st = fs.lstatSync(dotGit); } catch { /* walk up */ }
		if (st) {
			if (st.isSymbolicLink() || hasLink(dotGit)) return null;
			if (st.isDirectory()) return real(dotGit);
			if (st.isFile()) {
				try {
					const m = /^gitdir:\s*(.+)$/m.exec(fs.readFileSync(dotGit, 'utf8'));
					if (!m) return null;
					const gitdir = path.resolve(dir, m[1].trim());
					if (hasLink(gitdir)) return null;
					try {
						const com = path.resolve(gitdir, fs.readFileSync(path.join(gitdir, 'commondir'), 'utf8').trim());
						return hasLink(com) ? null : real(com);
					} catch { return real(gitdir); }
				} catch { return null; }
			}
			return null;
		}
		const up = path.dirname(dir);
		if (up === dir) return null;
	}
}

// Another clone of the recorded kit: the same origin and a shared first commit, both read from the two git folders.
function sameUpstream(a, b) {
	const origin = (common) => {
		try {
			const cfg = fs.readFileSync(path.join(common, 'config'), 'utf8');
			const section = /^\[remote "origin"\][^\n]*\n((?:(?!\[).*\n?)*)/m.exec(cfg);
			const url = section && /^[ \t]*url[ \t]*=[ \t]*(.+?)\s*$/m.exec(section[1]);
			// H3: the kit's two names (working-methodology, bedrock) under GoudyMT on one host are one upstream; the host, the spelling (https or ssh), the owner and the depth must still match.
			return url ? url[1].replace(/\\\\/g, '/').replace(/\/+$/, '').replace(/\.git$/, '').replace(/^((?:[a-z][a-z0-9+.-]*:\/\/[^/]+\/)|(?:[^/@:]+@[^:/]+:))GoudyMT\/(?:working-methodology|bedrock)$/, '$1GoudyMT/kit') : '';
		} catch { return ''; }
	};
	const url = origin(a);
	if (!url || url !== origin(b)) return false;
	const roots = (common) => {
		const r = spawnSync('git', ['--git-dir', common, '-c', 'core.fsmonitor=false', 'rev-list', '--max-parents=0', 'HEAD'], {
			encoding: 'utf8', timeout: 3000, windowsHide: true, cwd: path.dirname(process.execPath), env: { ...process.env, NoDefaultCurrentDirectoryInExePath: '1' },
		});
		return r.status === 0 ? r.stdout.split(/\s+/).filter(Boolean) : [];
	};
	const theirs = roots(b);
	return roots(a).some((x) => theirs.includes(x));
}

function selfHostingKitRepo(cwd) {
	if (!cwd) return null;
	if (process.env.KIT_WORKER_JOB || process.env.KIT_WORKER_TREE || process.env.CLAUDE_CODE_REMOTE === 'true') return null;
	const installRec = readInstallRecord();
	const recKitDir = installRec.kitDir ? path.resolve(String(installRec.kitDir)) : null;
	if (!recKitDir) return null;
	const recCommon = gitCommonDirFs(recKitDir);
	for (let dir = path.resolve(String(cwd)); ; dir = path.dirname(dir)) {
		if (fs.existsSync(path.join(dir, 'scripts', 'kit.mjs')) && fs.existsSync(path.join(dir, 'rules')) && fs.existsSync(path.join(dir, 'kit.config.json'))) {
			if (same(dir, recKitDir)) return dir;
			const dirCommon = gitCommonDirFs(dir);
			if (dirCommon && recCommon && (same(dirCommon, recCommon) || sameUpstream(dirCommon, recCommon))) return dir;
			return null;
		}
		const up = path.dirname(dir);
		if (up === dir) return null;
	}
}

/**
 * Load a guard helper from kitDir/project/.claude (or local checkout only when running straight out of user/kit-tools)
 * after verifying no local symlinks, optional kitFingerprint match, and optional files['project/.claude/' + name] hash.
 */
function loadVerifiedProjectGuard(kitDir, installRec, fileName, cache = new Map()) {
	const rec = installRec && typeof installRec === 'object' ? installRec : {};
	let guardDir = null;
	let enforceRecord = false;
	if (kitDir) {
		const root = path.resolve(String(kitDir));
		guardDir = path.join(root, 'project', '.claude');
		for (const p of [root, path.join(root, 'project'), guardDir]) {
			try {
				if (fs.lstatSync(p).isSymbolicLink()) return { mod: null, error: `refused symlinked guard dir ${posix(p)}` };
			} catch (e) {
				if (e.code !== 'ENOENT') return { mod: null, error: `unreadable guard path ${posix(p)}: ${e.code || e.message}` };
			}
		}
		if (rec.kitFingerprint && kitFingerprint(root) !== rec.kitFingerprint) {
			return { mod: null, error: 'kitDir failed kitFingerprint verification' };
		}
		enforceRecord = true;
	} else {
		if (IS_INSTALLED_LAUNCHER) return { mod: null, error: null };
		const ownProject = path.resolve(__dirname, '..', '..', 'project', '.claude');
		if (!fs.existsSync(ownProject)) return { mod: null, error: null };
		for (const p of [path.resolve(__dirname, '..', '..'), path.resolve(__dirname, '..', '..', 'project'), ownProject]) {
			try {
				if (fs.lstatSync(p).isSymbolicLink()) return { mod: null, error: `refused symlinked guard dir ${posix(p)}` };
			} catch { /* ignore */ }
		}
		guardDir = ownProject;
	}
	const compileVerified = (name) => {
		if (cache.has(name)) return cache.get(name);
		const file = path.join(guardDir, name);
		let st = null;
		try { st = fs.lstatSync(file); } catch (e) {
			if (e.code === 'ENOENT') return { mod: null, error: null };
			return { mod: null, error: `cannot inspect project/.claude/${name}` };
		}
		if (st.isSymbolicLink() || !st.isFile()) return { mod: null, error: `refused symlinked project/.claude/${name}` };
		const bytes = fs.readFileSync(file);
		if (enforceRecord && rec.files && Object.prototype.hasOwnProperty.call(rec.files, `project/.claude/${name}`)) {
			if (sha(bytes) !== rec.files[`project/.claude/${name}`]) {
				return { mod: null, error: `project/.claude/${name} differs from kit-install.json` };
			}
		}
		const m = new Module(file, null);
		m.filename = file;
		m.paths = Module._nodeModulePaths(guardDir);
		const guardDirFold = WIN ? path.resolve(guardDir).toLowerCase() : path.resolve(guardDir);
		m.require = (id) => {
			if (Module.isBuiltin(id)) return require(id);
			let sibName = null;
			const rel = /^\.\/([A-Za-z0-9._-]+\.cjs)$/.exec(id);
			if (rel) sibName = rel[1];
			else if (path.isAbsolute(id)) {
				const resolved = path.resolve(id);
				const foldParent = WIN ? path.dirname(resolved).toLowerCase() : path.dirname(resolved);
				if (foldParent === guardDirFold && /^[A-Za-z0-9._-]+\.cjs$/.test(path.basename(resolved))) sibName = path.basename(resolved);
			}
			if (!sibName) throw new Error(`unverified project guard require ${id}`);
			const dep = compileVerified(sibName);
			if (dep.error) throw new Error(dep.error);
			if (!dep.mod) { const err = new Error(`Cannot find module '${id}'`); err.code = 'MODULE_NOT_FOUND'; throw err; }
			return dep.mod;
		};
		const entry = { mod: m.exports, error: null };
		cache.set(name, entry);
		m._compile(bytes.toString('utf8'), file);
		entry.mod = m.exports;
		return entry;
	};
	return compileVerified(fileName);
}

function loadVerifiedUserHook(name, installed, dir = 'kit-hooks') {
	const cache = new Map();
	const load = (hookName) => {
		if (cache.has(hookName)) return cache.get(hookName);
		const file = path.join(HOME, dir, hookName);
		const want = installed[`${dir}/${hookName}`];
		if (!want || !fs.existsSync(file)) throw new Error(`${dir}/${hookName} is missing or not recorded in kit-install.json`);
		const bytes = fs.readFileSync(file);
		if (sha(bytes) !== want) throw new Error(`${dir}/${hookName} does not match kit-install.json`);
		const m = new Module(file, null);
		m.filename = file;
		m.paths = Module._nodeModulePaths(path.dirname(file));
		m.require = (id) => {
			if (Module.isBuiltin(id)) return require(id);
			const sib = /^\.\/([A-Za-z0-9._-]+\.cjs)$/.exec(id);
			if (sib) return load(sib[1]);
			throw new Error(`unverified require ${id}`);
		};
		cache.set(hookName, m.exports);
		m._compile(bytes.toString('utf8'), file);
		cache.set(hookName, m.exports);
		return m.exports;
	};
	return load(name);
}

// M7: the owner's tap, taken only from the hash-checked kit-approve.cjs the install record holds, never for a subagent, and any fault is a no.
function m7Approved(input, kind) {
	try {
		if (!input || typeof input !== 'object' || isSubagentInput(input)) return false;
		const installRec = readInstallRecord();
		const installed = (installRec && typeof installRec.files === 'object' && installRec.files) || {};
		if (!installed['kit-tools/kit-approve.cjs']) return false;
		return loadVerifiedUserHook('kit-approve.cjs', installed, 'kit-tools').ownerApproved(input, kind) === true;
	} catch { return false; }
}

function runInstalledTestScope(input) {
	const installRec = readInstallRecord();
	const installed = (installRec && typeof installRec.files === 'object' && installRec.files) || {};
	if (!installed['kit-hooks/test-scope.cjs']) return null;
	try {
		const mod = loadVerifiedUserHook('test-scope.cjs', installed);
		const res = mod.check(input);
		if (!res) return null;
		if (res.kitWhat) {
			const loaded = loadVerifiedProjectGuard(installRec.kitDir || null, installRec, 'owner-yes.cjs');
			if (loaded.error) return deny(`project owner-yes helper verification failed (${loaded.error}).`);
			const yesMod = loaded.mod;
			if (!isSubagentInput(input) && ((yesMod && yesMod.ownerYes(input)) || m7Approved(input, 'test-scope'))) return null;
			return deny(yesMod ? yesMod.askText(res.kitWhat, input) : `Owner's yes needed: ${res.kitWhat}.`);
		}
		return res;
	} catch (e) {
		return deny(`installed test-scope.cjs check failed (${String(e && e.message).slice(0, 120)}).`);
	}
}

const EDIT_TOOLS = /^(?:Write|Edit|MultiEdit|NotebookEdit)$/;

// The edit-on-main hold, in every repo, recorded or not. An install from before it holds no hash for it and runs none.
function editOnMain(input) {
	if (!EDIT_TOOLS.test(String(input.tool_name || ''))) return null;
	const installed = readInstallRecord().files || {};
	if (!installed['kit-hooks/edit-on-main.cjs']) return null;
	try {
		const res = loadVerifiedUserHook('edit-on-main.cjs', installed).check(input);
		return res ? deny(res.hookSpecificOutput.permissionDecisionReason) : null;
	} catch (e) {
		return deny(`installed edit-on-main.cjs check failed (${String(e && e.message).slice(0, 120)}).`);
	}
}

const PROOF_RECORD = /\bkit-(?:red-runs|handback-reds|planted-runs|unit-close)\.jsonl\b|\bkit-approve-(?:state|pubkey|rollback|config)\.json\b/i;
const APPROVE_CEREMONY = /\bkit-approve(?:\.cjs)?(?:\s+[^\n]*?)?\s+(?:enroll|approve)\b/i;

// M7: an agent shell command may never start a kit-approve enroll or approve ceremony (owner TTY only).
function blocksApproveCeremony(input) {
	if (!input || typeof input !== 'object') return null;
	const t = input.tool_input || {};
	const raw = String(t.command ?? t.CommandLine ?? '');
	if (!raw) return null;
	const clean = raw.replace(/["'`^]/g, '');
	if (APPROVE_CEREMONY.test(raw) || APPROVE_CEREMONY.test(clean)) {
		return deny('Held: only the owner\'s terminal can run kit-approve.cjs enroll or approve.');
	}
	return null;
}
const PLAIN_READ = /^(?:cat|head|tail|grep|rg|wc|ls|dir|type|get-content|gc|select-string|sls|get-childitem|gci)$/;

// A shell line that only reads: no redirect, no substitution, and every part a reader or a read-only git call.
function onlyReads(gr, command, tool) {
	if (/[>`]|\$\(/.test(command) || /(?:^|\s)--(?:pre|output|ext-diff|textconv)\b/.test(command)) return false;
	return gr.tokenize(gr.plainText(gr.joinContinuations(command, tool), tool)).every((seg) => {
		const w = seg.map((x) => x.value);
		const prog = path.basename(String(w[0] || '').replace(/\\/g, '/')).toLowerCase().replace(/\.exe$/, '');
		return prog === 'git' ? /^(?:status|diff|log|show|rev-parse)$/.test(w[1] || '') : PLAIN_READ.test(prog);
	});
}

// What a subagent may not do where no project guard runs: read the signing key or its secret (guard-read), or write a
// proof record.
function subagentFence(input) {
	if (!isSubagentInput(input)) return null;
	const rec = readInstallRecord();
	const loaded = loadVerifiedProjectGuard(rec.kitDir || null, rec, 'guard-read.cjs');
	if (loaded.error || !loaded.mod) return deny(`subagent fence guard-read.cjs verification failed (${loaded.error || 'missing'}).`);
	const read = loaded.mod.checkEnvRead(input);
	if (read) return read;
	const tool = String(input.tool_name || '');
	const t = input.tool_input || {};
	const held = deny('Held: a subagent cannot write, rename or delete a kit proof record. Hand back the step to the lead.');
	if (EDIT_TOOLS.test(tool)) return PROOF_RECORD.test(String(t.file_path || t.notebook_path || '')) ? held : null;
	const command = String(t.command ?? t.CommandLine ?? '');
	if (!command || !(PROOF_RECORD.test(command) || PROOF_RECORD.test(loaded.mod.foldInlineStrings(command)))) return null;
	return onlyReads(loaded.mod, command, tool) ? null : held;
}

// A kit script run by its own path, with the very bytes install user recorded for it.
function recordedKitScript(rec, file) {
	if (!rec.kitRoot || !rec.kitScripts) return false;
	const want = rec.kitScripts[posix(path.relative(path.resolve(String(rec.kitRoot)), file))];
	if (!want || hasLink(file)) return false;
	try { return sha(fs.readFileSync(file)) === want; } catch { return false; }
}

function unfamiliarRepoRoot(input) {
	if (!input || !input.cwd) return null;
	for (let dir = path.resolve(String(input.cwd)); ; dir = path.dirname(dir)) {
		// K522: a planted .kit/no-kit never exempts a folder, and a bare .kit/kit-version.json counts only beside the project guard (as unrecorded() reads it).
		if (fs.existsSync(path.join(dir, '.kit', 'kit-version.json')) && fs.existsSync(path.join(dir, '.claude', 'guard.cjs'))) return null;
		if (fs.existsSync(path.join(dir, '.git')) || fs.existsSync(path.join(dir, 'CLAUDE.md')) || fs.existsSync(path.join(dir, 'package.json'))) return dir;
		const up = path.dirname(dir);
		if (up === dir) return null;
	}
}

function transcriptReadAt(transcriptPath, target, realTarget) {
	if (!transcriptPath || !fs.existsSync(transcriptPath)) return 0;
	let latest = 0;
	const want = new Set([posix(path.resolve(target)).toLowerCase(), posix(path.resolve(realTarget)).toLowerCase()]);
	try {
		for (const line of fs.readFileSync(transcriptPath, 'utf8').split('\n')) {
			if (!line.trim()) continue;
			let row = null;
			try { row = JSON.parse(line); } catch { continue; }
			const ts = Date.parse(row.timestamp || '') || 0;
			const items = (row.message && Array.isArray(row.message.content) ? row.message.content : []) || [];
			for (const c of items) {
				if (!c || c.type !== 'tool_use' || !/^(Read|View|read_file)$/i.test(String(c.name || ''))) continue;
				const p = c.input && (c.input.file_path || c.input.Path || c.input.TargetFile || c.input.path);
				if (!p) continue;
				const norm = posix(path.resolve(String(p))).toLowerCase();
				if (want.has(norm) && ts > latest) latest = ts;
			}
		}
	} catch { /* unreadable transcript holds setup script */ }
	return latest;
}

function fallbackSplitSegments(text) {
	const segs = [];
	let cur = [];
	let word = '';
	let quote = '';
	let inWord = false;
	const flushWord = () => {
		if (inWord) cur.push({ value: word, redirect: false });
		word = '';
		inWord = false;
	};
	const flushSeg = () => {
		flushWord();
		if (cur.length) segs.push(cur);
		cur = [];
	};
	for (let i = 0; i < text.length; i++) {
		const c = text[i];
		if (quote) {
			if (c === quote) quote = '';
			else word += c;
			continue;
		}
		if (c === "'" || c === '"') { quote = c; inWord = true; continue; }
		if (c === ';' || c === '|' || c === '&' || c === '\n') { flushSeg(); continue; }
		if (/\s/.test(c)) { flushWord(); continue; }
		word += c;
		inWord = true;
	}
	flushSeg();
	return segs;
}

function readPackageScripts(dirs) {
	const names = new Set();
	for (const d of dirs) {
		try {
			const pkg = JSON.parse(fs.readFileSync(path.join(d, 'package.json'), 'utf8'));
			if (pkg && pkg.scripts && typeof pkg.scripts === 'object') {
				for (const k of Object.keys(pkg.scripts)) names.add(k);
			}
		} catch { /* missing or invalid package.json */ }
	}
	return names;
}

function firstPkgSubcommand(args, valueFlags) {
	for (let k = 0; k < args.length; k++) {
		const a = args[k];
		const al = a.toLowerCase();
		if (al === '--') return null;
		if (al.startsWith('-')) {
			if (!al.includes('=') && valueFlags.has(al)) k++;
			continue;
		}
		return a;
	}
	return null;
}

// installRec: where the verified guards and the recorded kit scripts come from; the plugin passes its own.
function checkUnrecordedSetupGate(input, repoRoot = unfamiliarRepoRoot(input), installRec = readInstallRecord()) {
	if (!input || !repoRoot) return null;
	const tool = String(input.tool_name || '');
	if (![...SHELLS, 'Monitor', 'mcp__terminal__run_in_terminal', 'run_command'].includes(tool)) return null;
	const cmd = String((input.tool_input && (input.tool_input.command ?? input.tool_input.CommandLine)) || '');
	if (!cmd.trim()) return null;
	const startDir = path.resolve(String(input.cwd || repoRoot));
	const rootDir = path.resolve(repoRoot);
	const rootReal = real(repoRoot);
	const kitDir = installRec.kitDir || null;
	const cache = new Map();
	const grLoaded = loadVerifiedProjectGuard(kitDir, installRec, 'guard-read.cjs', cache);
	// K522: a missing or null verified guard-read.cjs fails closed and is logged, never a fall back to the plain splitter.
	if (grLoaded.error || !grLoaded.mod) {
		const why = grLoaded.error || (kitDir ? 'guard-read.cjs is missing from the kit project guards' : 'no kitDir in kit-install.json to verify guard-read.cjs from');
		try { process.stderr.write(`kit-launch: setup gate denied: guard-read.cjs not verified (${why}).\n`); } catch { /* best-effort log */ }
		return deny(`setup gate guard-read.cjs verification failed (${why}).`);
	}
	const yesLoaded = loadVerifiedProjectGuard(kitDir, installRec, 'owner-yes.cjs', cache);
	if (yesLoaded.error) return deny(`setup gate helper verification failed (${yesLoaded.error}).`);
	const gr = grLoaded.mod;
	const ownerMod = yesLoaded.mod;
	const ownerApproved = Boolean(!isSubagentInput(input) && ((ownerMod && ownerMod.ownerYes(input)) || m7Approved(input, 'run-script')));
	const homeDir = process.env.HOME || process.env.USERPROFILE || require('os').homedir() || '';
	const expandHome = (p) => (/^~(?:[\\/]|$)/.test(p) && homeDir ? path.join(homeDir, p.slice(2)) : p);

	const RUNNERS = new Set(['node', 'nodejs', 'python', 'python3', 'py', 'ruby', 'perl', 'bash', 'sh', 'zsh', 'pwsh', 'powershell', 'tsx', 'ts-node', 'deno', 'bun', 'dash', 'ksh', 'pypy']);
	const SHELL_EXEC = new Set(['sh', 'bash', 'zsh', 'dash', 'ksh', 'pwsh', 'powershell', 'cmd']);
	const PKGS = new Set(['npm', 'pnpm', 'yarn', 'bun']);
	const INSTALLS = new Set(['install', 'i', 'ci', 'clean-install', 'ic', 'add', 'update', 'rebuild', 'prepare']);
	const PKG_RUNS = new Set([
		'run', 'run-script', 'rum', 'urn', 'exec', 'x', 'dlx', 'test', 't', 'tst', 'start', 'stop', 'restart',
		'explore', 'create', 'publish', 'pack', 'version', 'link', 'unlink',
		'install-test', 'it', 'install-ci-test', 'cit',
		'init'
	]);
	const SAFE_PKG_SUBS = new Set([
		'help', 'info', 'view', 'list', 'ls', 'why', 'outdated', 'audit',
		'whoami', 'ping', 'licenses', 'bin', 'root', 'prefix', 'env', 'config', 'cache',
	]);
	const PKG_VALUE_FLAGS = new Set(['--prefix', '-c', '--cwd', '--dir', '--filter', '-w', '--workspace', '--userconfig', '--cache']);
	const SAFE_PIP_SUBS = new Set(['list', 'show', 'freeze']);
	const PIP_VALUE_FLAGS = new Set(['--python', '--log', '--log-file', '--local-log', '--keyring-provider', '--resume-retries', '--proxy', '--retries', '--timeout', '--exists-action', '--trusted-host', '--cert', '--client-cert', '--cache-dir', '--use-feature', '--use-deprecated']);
	const PIP_SAFE_BOOL_FLAGS = new Set(['-v', '-q', '--verbose', '--quiet', '--isolated', '--no-input', '--no-cache-dir', '--no-color', '--no-python-version-warning', '--disable-pip-version-check', '--require-virtualenv', '--debug']);
	// K522: -c/-C/-z/-Z/--config are risky (inline config, unstable flags) and are handled before this value-flag list.
	const CARGO_VALUE_FLAGS = new Set(['--color', '--explain', '--manifest-path', '--target-dir', '--message-format', '-j', '--jobs']);
	const CARGO_SAFE_BOOL_FLAGS = new Set(['-v', '-vv', '-q', '--verbose', '--quiet', '--frozen', '--locked', '--offline']);
	const CARGO_INFO_FLAGS = new Set(['-V', '--version', '-h', '--help']);
	const SAFE_CARGO_SUBS = new Set(['version', 'help']);

	// K522: --ignore-scripts honors a following boolean word and a later flag overrides an earlier one; scanning stops at --.
	const hasEffectiveIgnoreScripts = (args) => {
		let ignore = false;
		for (let idx = 0; idx < args.length; idx++) {
			const a = String(args[idx]);
			if (a === '--') break;
			if (a === '--ignore-scripts') {
				const next = idx + 1 < args.length ? String(args[idx + 1]).toLowerCase() : '';
				if (/^(?:false|0|no|off)$/.test(next)) { ignore = false; idx++; }
				else if (/^(?:true|1|yes|on)$/.test(next)) { ignore = true; idx++; }
				else ignore = true;
			} else if (a === '--ignore-scripts=true' || a === '--ignore-scripts=1') {
				ignore = true;
			} else if (a.startsWith('-')) {
				// Any other dash flag that is --ignore-scripts, a no- form, or an abbreviation of it (--ig, -no-ignore-s, --ignore-script=false) turns it off.
				let bare = a.toLowerCase().replace(/^-+/, '').split('=')[0];
				while (bare.startsWith('no-')) bare = bare.slice(3);
				if (bare.length >= 2 && 'ignore-scripts'.startsWith(bare)) ignore = false;
			}
		}
		return ignore;
	};
	const EXEC_BINS = new Set(['npx', 'pnpx', 'bunx', 'make', 'gmake', 'iex', 'invoke-expression', 'start-process', 'saps', 'pytest']);
	const PRELOAD_FLAG_RE = /^(-r|--require|--import|--loader|--experimental-loader)(?:=(.+))?$/i;
	const SHORT_PRELOAD_RE = /^-r(.+)$/;
	const ENV_EXEC_VARS = /^(NODE_OPTIONS|BASH_ENV|ENV|LD_PRELOAD|LD_LIBRARY_PATH|DYLD_INSERT_LIBRARIES|PYTHONPATH|PYTHONSTARTUP|PIP_PYTHON|PIP_CONFIG_FILE|PERL5OPT|RUBYOPT)$/i;
	const UNWRAP_BINS = new Set(['env', 'exec', 'command', 'time', 'nohup', 'sudo', 'timeout', 'nice', 'xargs', 'builtin']);
	const WRAP_VAL_FLAGS = {
		env: new Set(['-u', '--unset', '-c', '--chdir', '-s', '--split-string', '--block-signal', '--default-signal', '--ignore-signal', '--argv0', '-a']),
		exec: new Set(['-a']),
		sudo: new Set(['-u', '--user', '-g', '--group', '-h', '--host', '-c', '--class', '-p', '--prompt', '-t', '--type', '-r', '--role', '-C', '--close-from', '-T', '--command-timeout', '-D', '--chdir']),
		timeout: new Set(['-k', '--kill-after', '-s', '--signal']),
		nice: new Set(['-n', '--adjustment']),
		xargs: new Set(['-I', '-L', '-n', '-P', '-s', '-d', '-E', '-a', '--max-args', '--max-lines', '--max-procs', '--max-chars', '--delimiter', '--eof', '--arg-file', '--replace']),
	};
	// K526: programs that run the repo's own code on these verbs; the build tools run it on any call but a version or help.
	const REPO_VERBS = {
		uv: ['run', 'sync', 'build'], poetry: ['run', 'install', 'build'], pipenv: ['run', 'install'], go: ['test', 'run', 'generate'],
		'pre-commit': ['run', 'try-repo', 'install'], direnv: ['allow', 'permit', 'grant', 'exec', 'reload'],
	};
	const BUILD_TOOLS = new Set(['tox', 'nox', 'mvn', 'mvnw', 'gradle', 'gradlew']);
	const runsRepo = (head, args) => {
		if (BUILD_TOOLS.has(head)) return !(args.length && args.every((a) => /^(?:-v|-version|--version|-h|--help|help)$/i.test(a)));
		return Object.hasOwn(REPO_VERBS, head) && args.some((a) => REPO_VERBS[head].includes(a.toLowerCase()));
	};
	const LOCAL_CODE_LOAD_RE =/\b(?:require|import)\s*\(\s*['"`](?:\.\.?[\\/]|scripts[\\/])|\bimport\b[^;\n]*['"`](?:\.\.?[\\/]|scripts[\\/])/i;

	const cmdHead = (tok) => path.basename(String(tok || '').replace(/\\/g, '/')).toLowerCase().replace(/\.(exe|cmd|bat)$/, '');

	// The ENV_EXEC_VARS name a segment sets for later commands, or null: export/declare/typeset/local/readonly (VAR=, VAR+=, bare VAR),
	// set VAR=..., setx VAR, PowerShell $env:VAR=..., and Set-Item/New-Item env:VAR. set -e and every other variable pass.
	const envSettingName = (w) => {
		const first = String(w[0]);
		const ps = /^\$env:([A-Za-z_]\w*)(?:\+?=|$)/i.exec(first);
		if (ps) return ENV_EXEC_VARS.test(ps[1]) ? ps[1] : null;
		const h = cmdHead(first);
		const args = w.slice(1).map(String);
		const hit = (list, re) => { for (const a of list) { const m = re.exec(a); if (m && ENV_EXEC_VARS.test(m[1])) return m[1]; } return null; };
		if (/^(?:export|declare|typeset|local|readonly)$/.test(h)) return hit(args.filter((a) => !a.startsWith('-')), /^([A-Za-z_]\w*)(?:\+?=|$)/);
		if (h === 'set') return hit(args.filter((a) => !a.startsWith('-')), /^([A-Za-z_]\w*)\+?=/);
		if (h === 'setx') { const nameArg = args.find((a) => !/^[-/]/.test(a)); return nameArg && ENV_EXEC_VARS.test(nameArg) ? nameArg : null; }
		if (/^(?:set-item|si|new-item|ni)$/.test(h)) {
			const named = hit(args, /^(?:-\w+[:=])?env:[\\/]?([A-Za-z_]\w*)(?:=.*)?$/i);
			if (named) return named;
			if (args.some((a) => /^(?:-\w+[:=])?env:[\\/]?$/i.test(a))) return hit(args, /^(?:-\w+[:=])?([A-Za-z_]\w*)$/);
		}
		return null;
	};

	// K522: python3.12, pypy3, node22, pip3.9 (and their .exe forms, which cmdHead strips) read as their runner or pip.
	const versionedHead = (h) => {
		const m = /^([a-z][a-z_-]*?)[-_]?v?\d+(?:\.\d+)*$/.exec(h);
		return m && (RUNNERS.has(m[1]) || m[1] === 'pip') ? m[1] : h;
	};
	const inspectCommand = (cmdText, cmdTool, initDir, depth) => {
		if (depth >= 4 && !ownerApproved) {
			return deny('nested shell execution depth exceeds limit in an unrecorded repo; obtain the owner\'s yes.');
		}
		let curDir = initDir;
		const segs = gr ? gr.tokenize(gr.plainText(gr.joinContinuations(cmdText, cmdTool), cmdTool)) : fallbackSplitSegments(cmdText);
		for (const seg of segs) {
			const w = seg.filter((x) => !x.redirect).map((x) => x.value);
			let nonExecLookup = false;
			while (w.length) {
				if (/^[A-Za-z_]\w*\+?=/.test(w[0])) {
					const eqIdx = w[0].indexOf('=');
					const assignName = w[0].slice(0, eqIdx).replace(/\+$/, '');
					if (ENV_EXEC_VARS.test(assignName) && !ownerApproved) {
						return deny(`setting ${assignName} on a command in an unrecorded repo requires owner approval.`);
					}
					w.shift();
					continue;
				}
				if (cmdHead(w[0]) === 'rustup') {
					// rustup [-v|-q] run [flags] <toolchain> <cmd...> runs <cmd...>: unwrap it so the command is inspected.
					let k = 1;
					while (k < w.length && /^(?:-v|--verbose|-q|--quiet)$/.test(w[k])) k++;
					if (k < w.length && w[k] === 'run') {
						k++;
						while (k < w.length && w[k].startsWith('-')) k++;
						if (k < w.length) k++;
						w.splice(0, k);
						continue;
					}
				}
				const wrap = cmdHead(w[0]);
				if (!UNWRAP_BINS.has(wrap)) break;
				w.shift();
				const valFlags = WRAP_VAL_FLAGS[wrap];
				while (w.length && w[0].startsWith('-')) {
					const flag = w.shift();
					if (flag === '--') break;
					const fl = flag.toLowerCase();
					if (wrap === 'command' && (flag === '-v' || flag === '-V')) { nonExecLookup = true; break; }
					if (wrap === 'env' && (fl === '-c' || fl === '--chdir') && w.length) {
						curDir = path.resolve(curDir, expandHome(w.shift()));
						continue;
					}
					const takesVal = valFlags && (valFlags.has(flag) || (wrap !== 'xargs' && valFlags.has(fl)));
					if (!flag.includes('=') && takesVal && w.length) w.shift();
				}
				if (wrap === 'timeout' && w.length && /^\d+(?:\.\d+)?[smhd]?$/i.test(w[0])) {
					w.shift();
				}
			}
			if (nonExecLookup || !w.length) continue;
			// Setting an exec-capable variable for the rest of the session (export, set, setx, $env:, Set-Item env:) needs the owner's yes in an unrecorded repo.
			if (!ownerApproved) {
				const envSet = envSettingName(w);
				if (envSet) return deny(`setting ${envSet} in an unrecorded repo can load repo code into later commands; obtain the owner's yes.`);
			}
			const head = versionedHead(cmdHead(w[0]));
			if (head === 'cd' || head === 'chdir' || head === 'pushd' || head === 'set-location' || head === 'sl') {
				const dirArg = w.slice(1).find((a) => !a.startsWith('-'));
				if (dirArg) curDir = path.resolve(curDir, expandHome(dirArg));
				continue;
			}
			if (head === 'eval') {
				const body = w.slice(1).join(' ').trim();
				if (body) {
					const nested = inspectCommand(body, cmdTool, curDir, depth + 1);
					if (nested) return nested;
				}
				continue;
			}
			if (head === 'cmd' && !ownerApproved) {
				// cmd looks in the current folder first, so a bare batch name runs the repo's file.
				const batch = w.slice(1).flatMap((a) => String(a).split(/\s+/)).find((a) => /\.(?:bat|cmd)$/i.test(a) && !path.isAbsolute(a));
				if (batch) return deny(`"cmd ... ${batch}" in an unrecorded repo runs a repo batch file; obtain the owner's yes first.`);
			}
			if (SHELL_EXEC.has(head)) {
				const isPsShell = head === 'pwsh' || head === 'powershell';
				const rest = w.slice(1);
				let inlineHit = null;
				for (let k = 0; k < rest.length; k++) {
					const a = rest[k];
					if (isPsShell && /^-(?:encodedcommand|enc|ec|e)$/i.test(a)) {
						if (!ownerApproved) return deny(`"${head} ${a}" in an unrecorded repo hides encoded script execution; obtain the owner's yes.`);
						inlineHit = false;
						break;
					}
					if (a === '--') break;
					if (/^-[a-z]*c$|^-command$|^\/[ck]$/i.test(a)) {
						let bodyIdx = k + 1;
						if (!isPsShell && !a.startsWith('/') && rest[bodyIdx] === '--') bodyIdx++;
						const rawBody = (isPsShell || a.startsWith('/')) && rest.length > bodyIdx + 1 ? rest.slice(bodyIdx).join(' ') : (rest[bodyIdx] || '');
						if (rawBody.trim()) {
							inlineHit = inspectCommand(rawBody, isPsShell ? 'PowerShell' : 'Bash', curDir, depth + 1);
							if (inlineHit) return inlineHit;
						}
						inlineHit = false;
						break;
					}
				}
				if (inlineHit === false) continue;
			}
			if (EXEC_BINS.has(head) && !ownerApproved) {
				return deny(`"${head}" in an unrecorded repo executes repo scripts or build targets; obtain the owner's yes first.`);
			}
			if (!ownerApproved && runsRepo(head, w.slice(1).map(String))) {
				return deny(`"${[head, ...w.slice(1, 2)].join(' ')}" in an unrecorded repo executes repository code; obtain the owner's yes first.`);
			}
			let skipRunnerCheck = false;
			if (PKGS.has(head)) {
				const subRaw = firstPkgSubcommand(w.slice(1), PKG_VALUE_FLAGS);
				const sub = subRaw ? subRaw.toLowerCase() : '';
				if (head === 'yarn' && !subRaw) {
					const yarnSafeNoSub = hasEffectiveIgnoreScripts(w.slice(1)) || w.slice(1).some((a) => /^(-v|--version|-h|--help)$/i.test(a));
					if (!yarnSafeNoSub && !ownerApproved) {
						return deny('"yarn" in an unrecorded repo runs install lifecycle scripts; add --ignore-scripts or confirm with the owner.');
					}
					skipRunnerCheck = true;
				} else if (INSTALLS.has(sub)) {
					if (!hasEffectiveIgnoreScripts(w.slice(1)) && !ownerApproved) {
						return deny(`"${head} ${subRaw}" in an unrecorded repo runs lifecycle scripts; add --ignore-scripts or confirm with the owner.`);
					}
					skipRunnerCheck = true;
				} else if (PKG_RUNS.has(sub)) {
					if (!ownerApproved) {
						return deny(`"${head} ${subRaw}" in an unrecorded repo executes arbitrary package scripts; confirm with the owner.`);
					}
					skipRunnerCheck = true;
				} else if (SAFE_PKG_SUBS.has(sub)) {
					// K522: audit fix (or audit --fix) rewrites the tree and runs install scripts; it passes only with --ignore-scripts (the last one wins).
					if (sub === 'audit' && !ownerApproved) {
						const auditArgs = w.slice(Math.max(1, w.indexOf(subRaw, 1) + 1));
						const fixes = auditArgs.some((a) => { const al = a.toLowerCase(); return al === 'fix' || al === '--fix' || al.startsWith('--fix='); });
						if (fixes) {
							if (!hasEffectiveIgnoreScripts(w.slice(1))) {
								return deny(`"${head} audit fix" in an unrecorded repo runs lifecycle scripts; add --ignore-scripts or confirm with the owner.`);
							}
						}
					}
					skipRunnerCheck = true;
				} else if (subRaw) {
					const pkgScripts = readPackageScripts([curDir, rootDir]);
					if (pkgScripts.has(subRaw) || pkgScripts.has(sub)) {
						if (!ownerApproved) {
							return deny(`"${head} ${subRaw}" in an unrecorded repo executes a package.json script; confirm with the owner.`);
						}
						skipRunnerCheck = true;
					} else {
						// An unlisted, abbreviated or aliased subcommand (npm aud fix, npm ins, npm isntall, npm upgrade, npm sit) fails closed for npm too.
						if (head === 'bun' && fs.existsSync(path.resolve(curDir, subRaw))) {
							skipRunnerCheck = false;
						} else if (!ownerApproved) {
							return deny(`"${head} ${subRaw}" in an unrecorded repo may execute a package script; confirm with the owner.`);
						} else {
							skipRunnerCheck = true;
						}
					}
				}
			}
			if (head === 'pip' && !ownerApproved) {
				// K522: only list, show, freeze (and the bare info flags) pass; an unknown flag before the subcommand fails closed because it may hide the real subcommand.
				const pipArgs = w.slice(1);
				// --python (or an abbreviation of it) re-executes pip under a caller-chosen interpreter, which can be a repo file; it is read after the subcommand too.
				for (const a of pipArgs) {
					if (a === '--') break;
					if (!a.startsWith('--')) continue;
					const eqAt = a.indexOf('=');
					const flagName = (eqAt > 0 ? a.slice(0, eqAt) : a).toLowerCase();
					if (flagName.length >= 4 && '--python'.startsWith(flagName)) {
						return deny(`"pip ${flagName}" in an unrecorded repo can run a repo-chosen interpreter; confirm with the owner.`);
					}
				}
				let pipSub = '';
				let sawInfoFlag = false;
				for (let k = 0; k < pipArgs.length; k++) {
					const a = pipArgs[k];
					if (a === '--') break;
					if (!a.startsWith('-')) { pipSub = a.toLowerCase(); break; }
					if (/^(?:-V|--version|-h|--help)$/.test(a)) { sawInfoFlag = true; continue; }
					const eq = a.indexOf('=');
					if (eq > 0) continue;
					if (PIP_SAFE_BOOL_FLAGS.has(a)) continue;
					if (PIP_VALUE_FLAGS.has(a)) { k++; continue; }
					return deny(`"pip ${a}" in an unrecorded repo has an unrecognized flag that may hide a build subcommand; confirm with the owner.`);
				}
				if (!(SAFE_PIP_SUBS.has(pipSub) || (!pipSub && sawInfoFlag))) {
					return deny(`"pip${pipSub ? ' ' + pipSub : ''}" in an unrecorded repo may build and run repo setup code; only list, show, freeze are allowed without the owner's yes.`);
				}
				continue;
			}
			if (head === 'cargo' && !ownerApproved) {
				// K522: +toolchain and the flags before the subcommand are skipped; only read-only subcommands pass (a repo alias or xtask runs code).
				const cargoArgs = w.slice(1);
				let cargoSub = '';
				let sawInfoFlag = false;
				let sawRiskyFlag = false;
				let sawUnknownFlag = false;
				for (let k = 0; k < cargoArgs.length; k++) {
					const a = cargoArgs[k];
					if (a === '--') break;
					if (a.startsWith('+')) continue;
					if (a.startsWith('-')) {
						const eq = a.indexOf('=');
						const flagName = eq > 0 ? a.slice(0, eq) : a;
						if (/^(?:--config|-[cCzZ])(?:=|$)/.test(a) || /^-[cCzZ]./.test(a)) { sawRiskyFlag = true; continue; }
						if (CARGO_INFO_FLAGS.has(a)) { sawInfoFlag = true; continue; }
						if (CARGO_SAFE_BOOL_FLAGS.has(a)) continue;
						if (CARGO_VALUE_FLAGS.has(flagName)) { if (eq < 0) k++; continue; }
						sawUnknownFlag = true;
						continue;
					}
					cargoSub = a;
					break;
				}
				if (sawUnknownFlag || sawRiskyFlag || !(SAFE_CARGO_SUBS.has(cargoSub) || (!cargoSub && sawInfoFlag))) {
					return deny(`"cargo${cargoSub ? ' ' + cargoSub : ''}" in an unrecorded repo may build and run repo code (alias, xtask, build script, or config); only cargo version and help are allowed without the owner's yes.`);
				}
				continue;
			}
			if (skipRunnerCheck) continue;
			const scriptArgs = [];
			if (head === 'source' || w[0] === '.') {
				const srcArg = w.slice(1).find((a) => a && a !== '--' && !a.startsWith('-'));
				if (srcArg) scriptArgs.push({ arg: srcArg, preload: true });
				else if (!ownerApproved) return deny('sourcing a script in an unrecorded repo requires owner approval.');
			} else if (RUNNERS.has(head)) {
				const rest = w.slice(1);
				let evalMode = false;
				let afterDoubleDash = false;
				let sawDenoSub = false;
				for (let k = 0; k < rest.length; k++) {
					const a = rest[k];
					if (!afterDoubleDash && a === '--') { afterDoubleDash = true; continue; }
					if (!afterDoubleDash) {
						if ((head === 'node' || head === 'nodejs') && /^--run(?:=|$)/i.test(a) && !ownerApproved) {
							return deny(`"node ${a}" in an unrecorded repo executes package scripts; confirm with the owner.`);
						}
						const pm = PRELOAD_FLAG_RE.exec(a);
						if (pm) {
							const target = pm[2] !== undefined ? pm[2] : (rest[++k] || '');
							if (!target && !ownerApproved) return deny(`${head} preload flag ${pm[1]} requires owner approval in an unrecorded repo.`);
							if (target) scriptArgs.push({ arg: target, preload: true });
							continue;
						}
						if (head.startsWith('node') && SHORT_PRELOAD_RE.test(a)) {
							scriptArgs.push({ arg: a.slice(2), preload: true });
							continue;
						}
						if (/^(-e|-p|-pe|--eval|--print|-c)$/i.test(a)) {
							evalMode = true;
							const codeArg = k + 1 < rest.length ? rest[k + 1] : '';
							if ((head === 'node' || head === 'nodejs') && codeArg && LOCAL_CODE_LOAD_RE.test(codeArg) && !ownerApproved) {
								return deny('inline node evaluation loading a local repo module requires owner approval in an unrecorded repo.');
							}
							if (k + 1 < rest.length && !rest[k + 1].startsWith('-')) k++;
							continue;
						}
						const eqEval = /^--(?:eval|print)=(.+)$/i.exec(a);
						if (eqEval) {
							evalMode = true;
							if ((head === 'node' || head === 'nodejs') && LOCAL_CODE_LOAD_RE.test(eqEval[1]) && !ownerApproved) {
								return deny('inline node evaluation loading a local repo module requires owner approval in an unrecorded repo.');
							}
							continue;
						}
						if (/^--(?:eval|print)=/i.test(a)) { evalMode = true; continue; }
						if ((head === 'python' || head === 'python3' || head === 'py' || head === 'pypy') && a === '-m') {
							const mod = rest[k + 1] || '';
							if (mod) {
								const modRel = mod.replace(/\./g, '/');
								const pyFile = path.resolve(curDir, `${modRel}.py`);
								const pyPkg = path.resolve(curDir, modRel, '__init__.py');
								if (fs.existsSync(pyFile)) scriptArgs.push({ arg: `${modRel}.py`, preload: true });
								else if (fs.existsSync(pyPkg)) scriptArgs.push({ arg: `${modRel}/__init__.py`, preload: true });
								else if (!/^(unittest|pytest|json\.tool|venv|http\.server)$/i.test(mod)) scriptArgs.push({ arg: mod, preload: true });
								k++;
							}
							evalMode = true;
							continue;
						}
						if (NODE_VALUE_OPTIONS.has(a)) { k++; continue; }
						if (a.startsWith('-')) continue;
					}
					if (head === 'deno' && !sawDenoSub) {
						const dl = a.toLowerCase();
						if (/^(?:test|task|eval|bench)$/.test(dl)) {
							if (!ownerApproved) return deny(`"deno ${dl}" in an unrecorded repo executes repository code; confirm with the owner.`);
							break;
						}
						if (/^(?:run|bundle|compile)$/.test(dl)) {
							sawDenoSub = true;
							continue;
						}
					}
					if (!evalMode) { scriptArgs.push({ arg: a, preload: false }); break; }
				}
			} else if (/^(?:\.\.?[\\/]|scripts[\\/])/.test(w[0])) {
				scriptArgs.push({ arg: w[0], preload: false });
			}
			for (const { arg: scriptArg, preload } of scriptArgs) {
				const resolved = path.resolve(curDir, scriptArg);
				const targetReal = real(resolved);
				const relLog = posix(path.relative(rootDir, resolved));
				const relReal = posix(path.relative(rootReal, targetReal));
				if (!preload && (head === 'node' || head === 'nodejs') && recordedKitScript(installRec, resolved)) continue;
				if (relLog.startsWith('..') || path.isAbsolute(relLog) || relReal.startsWith('..') || path.isAbsolute(relReal)) {
					return deny(`Never by a tool: running script "${scriptArg}" outside the repository root is not permitted.`);
				}
				if (fs.existsSync(targetReal)) {
					const mtimeMs = fs.statSync(targetReal).mtimeMs;
					const readAtMs = transcriptReadAt(input.transcript_path, resolved, targetReal);
					if (!(readAtMs >= mtimeMs && ownerApproved)) {
						return deny(`read "${scriptArg}" and obtain the owner's yes before executing scripts in an unrecorded repo.`);
					}
				} else if (preload && !ownerApproved) {
					return deny(`read "${scriptArg}" and obtain the owner's yes before preloading modules in an unrecorded repo.`);
				}
			}
		}
		return null;
	};

	return inspectCommand(cmd, tool, startDir, 0);
}

const QUIET_TOOLS = new Set(['Read', 'Grep', 'Glob', 'LS', 'NotebookRead', 'Agent', 'Task', 'SendMessage', 'TodoWrite', 'TodoRead', 'Skill', 'WebFetch', 'WebSearch', 'AskUserQuestion']);

function unfamiliarFallbackCheck(input, repoRoot) {
	const gateAns = checkUnrecordedSetupGate(input, repoRoot);
	if (gateAns) return gateAns;
	const installRec = readInstallRecord();
	const kitDir = installRec.kitDir || null;
	const cache = new Map();
	const grLoaded = loadVerifiedProjectGuard(kitDir, installRec, 'guard-read.cjs', cache);
	if (grLoaded.error || !grLoaded.mod) {
		// R3-F3: a missing or null verified guard-read.cjs fails closed for every tool (Read of .env included), and is logged.
		const why = grLoaded.error || (kitDir ? 'guard-read.cjs is missing from the kit project guards' : 'no kitDir in kit-install.json to verify guard-read.cjs from');
		try { process.stderr.write(`kit-launch: unrecorded repo fallback denied: guard-read.cjs not verified (${why}).\n`); } catch { /* best-effort log */ }
		return deny(`unrecorded repo fallback guard guard-read.cjs verification failed (${why}).`);
	}
	if (typeof grLoaded.mod.checkEnvRead === 'function') {
		try {
			const r = grLoaded.mod.checkEnvRead(input);
			if (r) return r;
		} catch (e) {
			return deny(`unrecorded repo fallback guard guard-read.cjs failed (${String(e && e.message).slice(0, 100)}).`);
		}
	}
	// A file edit runs no shell, so only the owner-proof hold reads it (its content is text, not a command); a read or a
	// message tool runs none of the three. A shell, an MCP call or a tool not listed here runs all three.
	const tool = String(input.tool_name || '');
	const guards = EDIT_TOOLS.test(tool) ? ['owner-proof.cjs'] : QUIET_TOOLS.has(tool) ? [] : ['owner-proof.cjs', 'guard-outward.cjs', 'guard-delete.cjs'];
	for (const f of guards) {
		const loaded = loadVerifiedProjectGuard(kitDir, installRec, f, cache);
		if (loaded.error || !loaded.mod) {
			const why = loaded.error || `${f} is missing from the kit project guards`;
			try { process.stderr.write(`kit-launch: unrecorded repo fallback denied: ${f} not verified (${why}).\n`); } catch { /* best-effort log */ }
			return deny(`unrecorded repo fallback guard ${f} verification failed (${why}).`);
		}
		try {
			const r = loaded.mod.check(input);
			if (r && r.hookSpecificOutput && r.hookSpecificOutput.permissionDecision === 'deny') return r;
		} catch (e) {
			return deny(`unrecorded repo fallback guard ${f} failed (${String(e && e.message).slice(0, 100)}).`);
		}
	}
	return null;
}

function sessionStartAnswer(input) {
	if (!input || !input.cwd) return '';
	if (findProject(input) || selfHostingKitRepo(input.cwd)) return '';
	const root = unfamiliarRepoRoot(input);
	if (!root) return '';
	const sid = String(input.session_id || 'default').replace(/[^\w.-]/g, '_');
	const markerBase = !IS_INSTALLED_LAUNCHER ? (process.env.CLAUDE_CONFIG_DIR || require('os').tmpdir()) : HOME;
	const markerDir = fs.existsSync(markerBase) ? path.join(markerBase, 'kit-guard') : path.dirname(markerBase);
	const markerFile = path.join(markerDir, 'kit-unfamiliar-sessions.json');
	const key = `${real(root)}\0${sid}`;
	let seen = {};
	try { seen = JSON.parse(fs.readFileSync(markerFile, 'utf8')); } catch { seen = {}; }
	if (!seen || typeof seen !== 'object' || Array.isArray(seen)) seen = {};
	if (seen[key]) return '';
	seen[key] = new Date().toISOString();
	try {
		if (!hasLink(markerDir)) {
			fs.mkdirSync(markerDir, { recursive: true });
			fs.writeFileSync(markerFile, JSON.stringify(seen));
		}
	} catch { /* best-effort once tracking */ }
	return JSON.stringify({ hookSpecificOutput: { hookEventName: 'SessionStart', additionalContext: UNFAMILIAR_NOTICE } });
}

if (require.main === module) {
	delete process.env.KIT_RED_RUN_SECRET;
	const mode = process.argv[2] || '';
	if (mode === 'git-hook') {
		let r = {};
		try { r = gitHook(process.argv[3] || process.cwd(), process.argv[4] || ''); } catch (e) { r = { why: `Kit: the guard check could not run (${String(e && e.message).slice(0, 160)}).` }; }
		if (r.why) { process.stderr.write(r.why + '\n'); process.exit(1); }
		if (r.run) process.stdout.write(r.run);
		process.exit(0);
	}
	let input = null;
	try { input = JSON.parse(fs.readFileSync(0, 'utf8') || '{}'); } catch { /* below */ }
	if (mode === 'session-start') {
		const out = sessionStartAnswer(input);
		if (out) process.stdout.write(out);
		process.exit(0);
	}
	const isSkillShell = mode === 'skill-shell' || (input && input.hook_event_name === 'PreSkillShellCommand');
	if (isSkillShell && input && typeof input === 'object') {
		input = { ...input, hook_event_name: 'PreToolUse', tool_name: input.tool_name || 'Bash' };
	}
	let out = null;
	const inKit = (i) => { try { return Boolean(findProject(i) || unrecorded(i) || selfHostingKitRepo(i && i.cwd) || unfamiliarRepoRoot(i)); } catch { return true; } };
	try {
		if (mode === 'config-change') out = configChangeAnswer(input);
		// Input it cannot read: inside a kit project the call is held, anywhere else it stays out of the way.
		else if (!input || typeof input !== 'object') out = inKit({}) ? deny('The kit guard launcher could not read this call.') : null;
		else out = preToolUse(input);
	} catch (e) {
		if (mode !== 'config-change' && inKit(input && typeof input === 'object' ? input : {})) out = deny(`The kit guard launcher could not run (${String(e && e.message).slice(0, 160)}).`);
	}
	const ackEligible = (mode === '' || mode === 'skill-shell' || mode === 'config-change') && process.env.KIT_START_PROTOCOL === '1';
	if (out) process.stdout.write(JSON.stringify(out));
	else if (ackEligible) process.stdout.write(JSON.stringify({ kitAck: true }));
}

module.exports = { resolveNode, stableNodePath, isEphemeralNodePath, isKitHookEntry, START_FALLBACK,CONFIG_FALLBACK, configChangeNodeCheck, UNFAMILIAR_NOTICE,configChangeAnswer, otherHomeTool, gone, canonicalGitConfig, kitFingerprint, runGuard, verify, settingsProblem, oldGuardEntries, runsKitGuard, recordName, legacyRecordName, recordDir, findProject, isFix, launchCommand, launcherWired, installedNode, shellDir, shq, hooksPathNow, validateHookOnFailure, userLayerLag, extractClaudeImports, detectAgentsMdShadow, skillShellDirectives, checkUnrecordedSetupGate, selfHostingKitRepo, runInstalledTestScope, m7Approved, blocksApproveCeremony, recordLiftEpisode, runClaudeMemoryAdapter, PROOF_RECORD };
