'use strict';
// K174: the kit plugin's one hook launcher. `kit.mjs build plugin` copies this file to <plugin root>/launch.cjs, and
// the plugin's hooks/hooks.json runs it for every event the plugin wires:
//   (no mode)       PreToolUse, started through kit-tools/kit-start.cjs (K205's timed retry)
//   session-start   SessionStart: the kit's start-up report, from the plugin's own kit copy (kit-hook.cjs)
//   prompt          UserPromptSubmit: the kit gate and kit-hook.cjs prompt, both answers as one
//   subagent-stop   SubagentStop: each role's Stop hooks
//   config-change   ConfigChange: a change that takes the guards or this plugin off is blocked
// The plugin root is the Claude-folder stand-in, laid out as install user lays one out (kit-tools/, kit-hooks/,
// skills/, agents/, kit-install.json), so the kit's tools find each other and the start-up line names real paths.
// Every call first hashes each file guard-manifest.json names; one changed file refuses every call (fail closed). Then:
// a write into the plugin folder is refused; a kit tool from another Claude folder is refused (K206 P3); the hooks a
// role file carries run here by agent_type (Claude Code ignores a plugin agent's own hooks: block); and the kit's
// guard runs from the checked bytes with the plugin root as its Claude folder. The guards catch slips; they are not a
// sandbox: a session past the self-protection could rewrite the manifest too. A cloud session installs the plugin
// fresh from a pinned tag, so a change never outlives the session.
// Exported for the runner and the grant: checkManifest, parseExactPluginNodeCall, reachesByV21, writesPlugin, roleHooks,
// liftOwnerHold, preTool, sessionStart, prompt, subagentStop, configChange, pluginConfigChange.
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const os = require('os');
const Module = require('module');
const { spawnSync } = require('child_process');

const ROOT = __dirname;
const WIN = process.platform === 'win32';
// A child process starts from node's own folder, never the session's, where a planted program could be found first.
const SAFE_CWD = path.dirname(process.execPath);
const SHELLS = ['Bash', 'PowerShell', 'Monitor', 'mcp__terminal__run_in_terminal'];
const FILE_WRITES = ['Write', 'Edit', 'MultiEdit', 'NotebookEdit'];
// S1 H2: a host may name the command under another key; every one is read, so a command under any of them is seen.
const COMMAND_KEYS = ['command', 'CommandLine', 'cmd', 'input'];
const commandOf = (ti) => COMMAND_KEYS.map((k) => (ti || {})[k]).filter((v) => typeof v === 'string').join('\n');
const posix = (p) => String(p).split(path.sep).join('/');
const sha = (bytes) => crypto.createHash('sha256').update(bytes).digest('hex');
const fold = (p) => (WIN ? p.toLowerCase() : p);
const deny = (reason) => ({ hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: reason } });
// The files a launcher cannot run without: a manifest that leaves one out is not the release's.
const MUST = ['launch.cjs', 'hooks/hooks.json', 'roles.json', 'kit-install.json', 'kit-tools/kit-launch.cjs', 'kit/project/.claude/guard.cjs'];

// #128 rollback: the owner's env switch that skips only the skills/ scan below; every hash check still holds.
const legacyManifest = () => process.env.KIT_PLUGIN_MANIFEST_MODE === 'legacy';

// Every entry under skills/ that is not a folder (a link to a folder included), relative to the plugin root.
function filesUnder(root, rel) {
	let entries = [];
	try { entries = fs.readdirSync(path.join(root, rel), { withFileTypes: true }); } catch { return []; }
	return entries.flatMap((e) => (e.isDirectory() ? filesUnder(root, `${rel}/${e.name}`) : [`${rel}/${e.name}`]));
}

/**
 * Hash every file the manifest names. Returns { changed: [paths], bytes: Map(path -> Buffer) }; a manifest that is
 * missing, unreadable or leaves out a file the launcher runs is itself a changed file.
 */
function checkManifest(root = ROOT) {
	let files = null;
	try { files = JSON.parse(fs.readFileSync(path.join(root, 'guard-manifest.json'), 'utf8')).files; } catch { /* below */ }
	if (!files || typeof files !== 'object' || MUST.some((f) => typeof files[f] !== 'string')) return { changed: ['guard-manifest.json'], bytes: new Map() };
	const changed = [];
	const bytes = new Map();
	for (const rel of Object.keys(files).sort()) {
		let b = null;
		try { b = fs.readFileSync(path.join(root, ...rel.split('/'))); } catch { /* gone */ }
		if (!b || sha(b) !== files[rel]) changed.push(rel);
		else bytes.set(rel, b);
	}
	// The build 23b sweep: a file added where Claude Code or the launcher loads code or roles from is a change too.
	const loads = (rel) => /\.(cjs|mjs|js|json|sh|ps1)$/.test(rel) || /^agents\/[^/]+\.md$/.test(rel);
	for (const dir of ['agents', 'hooks', 'kit-hooks', 'kit-tools']) {
		let names = [];
		try { names = fs.readdirSync(path.join(root, dir), { recursive: true }).map((n) => `${dir}/${String(n).split(path.sep).join('/')}`); } catch { continue; }
		for (const rel of names) if (loads(rel) && !Object.hasOwn(files, rel)) changed.push(`${rel} (not in the manifest)`);
	}
	// #128: any file at all under skills/ is one the release names, and the folder itself is no link.
	if (!legacyManifest()) {
		let linked = false;
		try { linked = fs.lstatSync(path.join(root, 'skills')).isSymbolicLink(); } catch { /* a missing folder fails its hashes */ }
		if (linked) changed.push('skills (a link)');
		else for (const rel of filesUnder(root, 'skills')) if (!Object.hasOwn(files, rel)) changed.push(`${rel} (not in the manifest)`);
	}
	return { changed, bytes };
}

const real = (p) => { try { return fs.realpathSync.native(path.resolve(p)); } catch { return path.resolve(p); } };
const within = (p, r) => { const a = fold(posix(p)); const b = fold(posix(r)); return a === b || a.startsWith(b.endsWith('/') ? b : `${b}/`); };

// #128: the one spelling of a kit tool run. Printable ASCII, single spaces, no backslash and no single quote.
const EXACT_CALL = /^node +(?:"([^"]+)"|([^ "]+))((?: +(?:[A-Za-z0-9_./=-][A-Za-z0-9_.,/:@=-]*|"[A-Za-z0-9_.,/:@ =-]+"))*)$/;
const TOOL_REL = /^(?:kit-tools\/(?:audits\/)?[A-Za-z0-9_-]+\.[cm]js|skills\/[A-Za-z0-9_-]+\/[A-Za-z0-9_-]+\.[cm]js)$/;
// A parent step as a path or an option value; a commit range (abc..def) is none.
const DOTDOT_TRAVERSAL_RE = /(?:^|[ /"=:,])\.\.|\.\.(?:[ /"=:,]|$)/;
const ROOT_VARIABLES = { Bash: ['${CLAUDE_PLUGIN_ROOT}', '$CLAUDE_PLUGIN_ROOT'], PowerShell: ['$env:CLAUDE_PLUGIN_ROOT'] };
// A ~ in the root is allowed only as a Windows 8.3 short name (RUNNER~1), which the check already knows.
const hasUnsafeTildeInRoot = (p) => p.split('/').some((s) => s.includes('~') && !/^[A-Za-z0-9_][A-Za-z0-9_-]*~[0-9]+$/.test(s));

/** { script, rel, args } when the call is exactly a Bash or PowerShell node run of a plugin tool, else null. */
function parseExactPluginNodeCall(input, root = ROOT) {
	const tool = String((input && input.tool_name) || '');
	if (!Object.hasOwn(ROOT_VARIABLES, tool)) return null;
	const command = String((input.tool_input || {}).command ?? '');
	if (!/^[\x20-\x7E]+$/.test(command) || /[\\']/.test(command)) return null;
	const m = EXACT_CALL.exec(command);
	if (!m) return null;
	const script = m[1] || m[2];
	const args = m[3] || '';
	if (DOTDOT_TRAVERSAL_RE.test(args)) return null;
	const spelled = [...new Set([posix(path.resolve(root)), posix(real(root))])].filter((r) => !hasUnsafeTildeInRoot(r));
	const prefix = ROOT_VARIABLES[tool].find((v) => script.startsWith(`${v}/`)) || spelled.find((r) => fold(script).startsWith(fold(`${r}/`)));
	if (!prefix) return null;
	const rel = script.slice(prefix.length + 1);
	return TOOL_REL.test(rel) ? { script, rel, args } : null;
}

/** Why a call writes into the plugin folder, or ''. A kit tool run from the plugin (node <root>/skills/..., kit-tools/...) is no write. */
function writesPlugin(input, root = ROOT) {
	const roots = [...new Set([root, process.env.CLAUDE_PLUGIN_DATA].filter(Boolean).flatMap((r) => [path.resolve(r), real(r)]))];
	const tool = String(input.tool_name || '');
	const ti = input.tool_input || {};
	const cwd = path.resolve(String(input.cwd || process.cwd()));
	const targets = [ti.file_path, ti.notebook_path, ti.path].filter((v) => typeof v === 'string' && v.trim());
	if (FILE_WRITES.includes(tool) && targets.some((target) => roots.some((r) => within(path.resolve(cwd, target), r) || within(real(path.resolve(cwd, target)), r)))) {
		return 'Kit plugin: the plugin folder holds the guards; it is never edited in a session.';
	}
	if (!SHELLS.includes(tool)) return '';
	let command = commandOf(ti);
	// Windows: a quoted script path spelled with backslashes is the same path to both shells.
	if (WIN) command = command.replace(/^(node +")([^"]+)"/, (m, lead, p) => `${lead}${p.replace(/\\/g, '/')}"`);
	// An exact run of a plugin tool is taken out, its arguments still read; any other mention of the folder is a reach.
	const exact = parseExactPluginNodeCall({ tool_name: tool, tool_input: { command } }, root);
	const rest = exact ? exact.args : command;
	if (/CLAUDE_PLUGIN_(ROOT|DATA)/.test(rest) || roots.some((r) => within(cwd, r)) || reachesByV21(rest, cwd, roots, tool)) {
		return 'Kit plugin: a command that reaches the plugin folder is refused; the plugin folder holds the guards. Run a kit tool from it in Bash or PowerShell as exactly node "<plugin root>/skills/..." or kit-tools/..., with plain arguments and nothing else.';
	}
	return '';
}

// The build 23b sweep: the folder found only by its exact spelling let ./, a doubled slash, .. or a wildcard from the
// parent through. Each path word is resolved (from a cd's folder after one), and a wildcard whose fixed part sits on
// the way to the plugin and whose next part could name it reaches it.
// The commit security review: the home folder and the Claude folder as the shell spells them (~, $HOME, %USERPROFILE%,
// $CLAUDE_CONFIG_DIR) are read as those folders, and a part the shell still expands (another variable, a substitution,
// a brace list) is read as a wildcard that may name anything.
const GLOB = /[*?[{$%`]/;
const globPart = (g) => {
	// A brace sequence ({a..z}) or nested braces are read as matching anything, as a variable is.
	if (/[$%`]/.test(g) || /\{[^{}]*\.\.[^{}]*\}|\{[^{}]*\{/.test(g)) return /^/;
	const alts = /\{([^{}]*,[^{}]*)\}/.exec(g);
	if (alts) return { test: (s) => alts[1].split(',').some((a) => globPart(g.replace(alts[0], a)).test(s)) };
	return new RegExp(`^${g.replace(/[.+^${}()|\\]/g, '\\$&').replace(/\*/g, '.*').replace(/\?/g, '.')}$`, WIN ? 'i' : '');
};
const HOME_DIR = require('os').homedir();
const expandHome = (w) => w.replace(/^~(?=\/|\\|$)/, HOME_DIR)
	.replace(/^(\$\{?HOME\}?|\$\{?USERPROFILE\}?|\$env:(HOME|USERPROFILE)|%USERPROFILE%|%HOME%)(?=\/|\\|$)/i, HOME_DIR)
	.replace(/^(\$\{?CLAUDE_CONFIG_DIR\}?|\$env:CLAUDE_CONFIG_DIR|%CLAUDE_CONFIG_DIR%)(?=\/|\\|$)/i, process.env.CLAUDE_CONFIG_DIR || path.join(HOME_DIR, '.claude'));
// #128: a Git Bash or Cygwin drive path (/c/..., /cygdrive/c/...) as Windows reads it.
const drivePath = (w) => (WIN ? w.replace(/^\/+(?:(?:proc\/+)?cygdrive\/+)?([A-Za-z])(\/.*|$)/, (m, d, tail) => `${d}:${tail || '/'}`) : w);
// Every path a word may hold: itself, each side of a , or =, and what follows each : (x:path keeps C:/ whole too).
function expandTokenCandidates(word) {
	const out = new Set();
	for (const part of [word, ...word.split(/[,=]/)]) {
		out.add(part);
		for (let i = part.indexOf(':'); i >= 0; i = part.indexOf(':', i + 1)) out.add(part.slice(i + 1));
	}
	return [...out].filter(Boolean).map((c) => drivePath(expandHome(c)));
}

function pathReaches(w, base, roots) {
	const atParent = roots.some((r) => fold(posix(path.resolve(base))) === fold(posix(path.dirname(r))));
	if (!/[/\\]/.test(w) && !/^\.\.?$/.test(w) && !atParent) return false;
	const parts = w.replace(/\\/g, '/').split('/');
	const cut = parts.findIndex((x) => GLOB.test(x));
	// K284: an expansion in any part before the plugin's own name may stand for any folder: it reaches the plugin
	// when a later part names the plugin folder (the commit security review: $X/kit-plugin/launch.cjs, fixed/$X/kit-plugin).
	// S1 H2: a later part that is a wildcard or a partial name able to match the plugin's name ($X/kit-pl*, $X/kit-pl$Y)
	// reaches it too, as no fixed part says where $X points.
	const names = (x, r) => fold(x) === fold(path.basename(r)) || (GLOB.test(x) && globPart(x).test(path.basename(r)));
	if (cut >= 0 && /[$%`]/.test(parts[cut]) && roots.some((r) => parts.slice(cut + 1).some((x) => names(x, r)))) return true;
	if (cut < 0) return roots.some((r) => within(path.resolve(base, parts.join('/')), r));
	const fixed = path.resolve(base, parts.slice(0, cut).join('/') || '.');
	return roots.some((r) => { const rel = posix(path.relative(fixed, r)); return within(r, fixed) && (rel === '' || globPart(parts[cut]).test(rel.split('/')[0])); });
}

function wordsReach(words, cwd, roots) {
	let base = cwd;
	const bare = (w) => w.replace(/['"]/g, '');
	for (let i = 0; i < words.length; i++) {
		const w = words[i];
		if (CD_WORD.test(bare(w))) {
			while (CD_OPTION.test(bare(words[i + 1] ?? ''))) i++;
			// K284: a cd with no folder, a dash, or a folder still holding an expansion is unresolved, so it may reach the plugin.
			const next = drivePath(expandHome(bare(words[++i] ?? '')));
			if (!next || next === '-' || /[*?[{$%`~]/.test(next.replace(/~\d/g, ''))) return true;
			base = path.resolve(base, next);
			if (roots.some((r) => within(base, r))) return true;
			continue;
		}
		for (const form of new Set([w, bare(w)])) {
			if (expandTokenCandidates(form).some((c) => pathReaches(c, base, roots))) return true;
		}
	}
	return false;
}

/**
 * Whether a command line reaches one of the folders. Words are read twice: split only where the shell splits them, so
 * quote-split names join (kit-pl''ugin), and cut at every quote, so a word inside a nested string is seen.
 */
function reachesByV21(command, cwd, roots, tool = 'Bash') {
	const split = tool === 'PowerShell' ? /[\s\u0085\x1C-\x1F;&|<>()]+/ : /[ \t\n;&|<>()]+/;
	const text = String(command);
	for (const line of new Set([text.replace(/\\/g, '/'), text.replace(/\\(.)/g, '$1')])) {
		const stripped = fold(line.replace(/['"]/g, ''));
		if (roots.some((r) => stripped.includes(fold(posix(r))))) return true;
		// K284: a ~user path names another user's home, which no check here can resolve.
		const quoteCut = line.split(/[\s"';&|<>()]+/).filter(Boolean);
		if (quoteCut.some((w) => /^~[^/\\]+/.test(w))) return true;
		if (wordsReach(line.split(split).filter(Boolean), cwd, roots) || wordsReach(quoteCut, cwd, roots)) return true;
	}
	return false;
}

let rolesRead = null;
function readRoles(root) {
	if (rolesRead && rolesRead.root === root) return rolesRead.roles;
	let roles = {};
	try { roles = JSON.parse(fs.readFileSync(path.join(root, 'roles.json'), 'utf8')); } catch { /* none */ }
	rolesRead = { root, roles };
	return roles;
}
// A plugin agent's type carries the plugin's name; a role of the same name from elsewhere runs its own hooks.
const roleOf = (input) => { const m = /^kit:([\w-]+)$/.exec(String(input.agent_type || '')); return m ? m[1] : null; };

/**
 * Run the hooks roles.json gives the call's role for this event, each as its own process, as Claude Code would run
 * them from the role file. Returns a PreToolUse deny, { stop: reason } for a held stop, or null.
 */
// A role hook's crash or timeout is that hook's error: hook-error.cjs answers by the hook's tier (null for small, a deny or a
// held stop for high). A helper that will not load holds the call with its own row, as guard.cjs hookFailed does (S1F4).
function hookError(root, id, error, where, payload) {
	let helper = null;
	try { helper = require(path.join(root, 'kit-hooks', 'hook-error.cjs')); } catch (e) {
		const cause = String((e && e.message) || e).split('\n')[0].slice(0, 120);
		try {
			const common = commonDirFs(where);
			if (common) fs.appendFileSync(path.join(common, 'kit-guard-open.log'), `${JSON.stringify({ kind: 'hook-error', id: 'hook-error', hook: `${id}.cjs`, error: `hook-error.cjs did not load (${cause})`, at: new Date().toISOString() })}\n`);
		} catch { /* the refusal stands without its row */ }
		return deny('hook error: lead review: hook-error.cjs is missing');
	}
	return helper.onError(id, error, where, payload);
}

// macOS keeps /var, /tmp and /etc as the system's own links into /private.
const systemLink = (p) => process.platform === 'darwin' && ['/var', '/tmp', '/etc'].includes(p);

// Whether any existing part of a path is a link or a junction, a dangling one included. A part that cannot be read
// counts as one.
function hasLink(p) {
	let cur = path.resolve(p);
	for (;;) {
		try {
			if (fs.lstatSync(cur).isSymbolicLink() && !systemLink(cur)) return true;
		} catch (e) {
			if (e.code !== 'ENOENT' && e.code !== 'ENOTDIR') return true;
		}
		const up = path.dirname(cur);
		if (up === cur) return false;
		cur = up;
	}
}

// The git common dir of `where`, from fs reads only (no child process, as hook-error.cjs reads it); null when `where` is in
// no repo, or when a link leads to it: nothing is written through one.
function commonDirFs(from) {
	let dir = path.resolve(String(from || process.cwd()));
	if (hasLink(dir)) return null;
	const plain = (p) => (hasLink(p) ? null : p);
	for (;;) {
		const dotGit = path.join(dir, '.git');
		if (fs.existsSync(dotGit)) {
			if (hasLink(dotGit)) return null;
			if (fs.statSync(dotGit).isDirectory()) return dotGit;
			const m = /^gitdir:\s*(.+)$/m.exec(fs.readFileSync(dotGit, 'utf8'));
			if (!m) return null;
			const gitdir = path.resolve(dir, m[1].trim());
			if (hasLink(gitdir)) return null;
			let common = gitdir;
			try { common = path.resolve(gitdir, fs.readFileSync(path.join(gitdir, 'commondir'), 'utf8').trim()); } catch { /* the git dir is its own common dir */ }
			return plain(common);
		}
		const up = path.dirname(dir);
		if (up === dir) return null;
		dir = up;
	}
}

// Nested Try-1 (5500 outer / 3000 role / 2500 prompt) + Try-2 (3000 outer / 2400 role / 2200 prompt) = 8500 ms inside
// a 10 s host (1500 ms margin). Smaller hosts shrink proportionally with positive margin and zero inversion.
function budgetsFor(hostMs = 10000) {
	const raw = hostMs === undefined || hostMs === null ? 10000 : Number(hostMs);
	const h = Number.isFinite(raw) && raw > 0 ? Math.floor(raw) : 10000;
	if (h >= 10000) {
		return {
			hostMs: h,
			totalMs: 8500,
			hostMarginMs: h - 8500,
			try1: { outerMs: 5500, innerMs: 3000, roleHookMs: 3000, promptHookMs: 2500 },
			try2: { outerMs: 3000, innerMs: 2400, roleHookMs: 2400, promptHookMs: 2200 },
		};
	}
	const scale = h / 10000;
	const hostMarginMs = Math.max(1, Math.min(Math.max(1, Math.floor(h * 0.15)), Math.max(100, Math.round(1500 * scale))));
	const totalMs = Math.max(6, h - hostMarginMs);
	const try1Outer = Math.max(3, Math.floor(totalMs * (5500 / 8500)));
	const try2Outer = Math.max(3, Math.min(try1Outer, totalMs - try1Outer));
	const try1Role = Math.max(1, Math.min(try1Outer - 1, Math.floor(try1Outer * (3000 / 5500))));
	const try1Prompt = Math.max(1, Math.min(try1Role, Math.floor(try1Outer * (2500 / 5500))));
	const try2Role = Math.max(1, Math.min(try2Outer - 1, try1Role, Math.floor(try2Outer * (2400 / 3000))));
	const try2Prompt = Math.max(1, Math.min(try2Role, try1Prompt, Math.floor(try2Outer * (2200 / 3000))));
	return {
		hostMs: h,
		totalMs,
		hostMarginMs,
		try1: { outerMs: try1Outer, innerMs: try1Role, roleHookMs: try1Role, promptHookMs: try1Prompt },
		try2: { outerMs: try2Outer, innerMs: try2Role, roleHookMs: try2Role, promptHookMs: try2Prompt },
	};
}

function hasInversion(b) {
	if (!b || typeof b !== 'object' || !b.try1 || !b.try2) return true;
	const nums = [b.hostMs, b.totalMs, b.hostMarginMs, b.try1.outerMs, b.try1.innerMs, b.try2.outerMs, b.try2.innerMs];
	if (!nums.every((n) => typeof n === 'number' && Number.isFinite(n))) return true;
	if (b.hostMs <= 0 || b.totalMs <= 0 || b.hostMarginMs <= 0) return true;
	if (b.totalMs + b.hostMarginMs > b.hostMs) return true;
	if (b.try1.innerMs <= 0 || b.try2.innerMs <= 0) return true;
	if (b.try1.innerMs >= b.try1.outerMs || b.try2.innerMs >= b.try2.outerMs) return true;
	if (b.try2.innerMs > b.try1.innerMs || b.try2.outerMs > b.try1.outerMs) return true;
	if (b.try1.outerMs + b.try2.outerMs > b.totalMs) return true;
	return false;
}

const HARNESS_LATCH_FILE = 'harness-signals-rollback.json';
const HARNESS_LATCH_MAX_BYTES = 4096;

function isAsciiBuf(buf) {
	for (let i = 0; i < buf.length; i += 1) {
		const b = buf[i];
		if (b >= 0x20 && b <= 0x7e) continue;
		if (b === 0x0a || b === 0x0d || b === 0x09) continue;
		return false;
	}
	return true;
}

// Fail-closed reader for <git-common>/harness-signals-rollback.json.
function readHarnessSignalsRollback(commonDir) {
	if (!commonDir || typeof commonDir !== 'string') return { active: false, present: false };
	const file = path.join(commonDir, HARNESS_LATCH_FILE);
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
		fd = fs.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0));
		const buf = fs.readFileSync(fd);
		if (buf.length > HARNESS_LATCH_MAX_BYTES) return { active: true, present: true, reason: 'size_exceeded' };
		if (!isAsciiBuf(buf)) return { active: true, present: true, reason: 'non_ascii' };
		const doc = JSON.parse(buf.toString('utf8'));
		if (!doc || typeof doc !== 'object' || Array.isArray(doc) || typeof doc.active !== 'boolean') {
			return { active: true, present: true, reason: 'corrupt_json' };
		}
		return doc.active
			? { active: true, present: true, reason: String(doc.reason || 'rollback_active').slice(0, 256) }
			: { active: false, present: true, reason: String(doc.reason || '') };
	} catch (e) {
		if (e && e.code === 'ELOOP') return { active: true, present: true, exitCode: 2, hookFault: true, reason: 'symlink_or_non_file' };
		return { active: true, present: true, reason: 'corrupt_json' };
	} finally {
		if (fd !== undefined) {
			try { fs.closeSync(fd); } catch { /* ignore */ }
		}
	}
}

// Worker elapsed-time signal (>=80% of KIT_WORKER_TIMEOUT_MIN): ships in silent observe mode by default (zero
// advisory emission); opt-in advisory mode emits one cache-safe 1-shot additionalContext line per session.
function evaluateElapsedSignal(input, {
	env = process.env,
	nowMs = Date.now(),
	stateDir = null,
	commonDir = null,
	phase = null,
} = {}) {
	const common = commonDir || (input && input.cwd ? commonDirFs(input.cwd) : null);
	const latch = common ? readHarnessSignalsRollback(common) : { active: false };
	if (latch.active) {
		return { observed: false, phase: 0, pct: 0, wouldWarn: false, emit: null, disabled: true, exitCode: latch.exitCode, hookFault: latch.hookFault };
	}
	const startMs = Number(env && env.KIT_WORKER_START_MS);
	const timeoutMin = Number(env && env.KIT_WORKER_TIMEOUT_MIN);
	if (!Number.isFinite(startMs) || startMs <= 0 || !Number.isFinite(timeoutMin) || timeoutMin <= 0) {
		return { observed: false, phase: 1, pct: 0, wouldWarn: false, emit: null };
	}
	const totalMs = timeoutMin * 60000;
	const elapsedMs = Math.max(0, Number(nowMs) - startMs);
	const pct = Math.floor((elapsedMs * 100) / totalMs);
	const wouldWarn = pct >= 80;
	const activePhase = phase === 2 || String((env && env.KIT_HARNESS_SIGNALS_PHASE) || '') === '2' ? 2 : 1;
	if (activePhase !== 2) {
		return { observed: true, phase: 1, pct, wouldWarn, emit: null };
	}
	if (!wouldWarn) {
		return { observed: true, phase: 2, pct, wouldWarn: false, emit: null };
	}
	const sid = String((input && (input.session_id || input.agent_id || input.agentId)) || startMs).replace(/[^\w.-]/g, '_');
	const dir = stateDir || path.join(os.tmpdir(), 'kit-harness-signals');
	const marker = path.join(dir, `elapsed-${sid}.mark`);
	try {
		if (hasLink(dir)) return { observed: true, phase: 2, pct, wouldWarn: true, emit: null };
		fs.mkdirSync(dir, { recursive: true });
		if (hasLink(marker)) return { observed: true, phase: 2, pct, wouldWarn: true, emit: null };
		fs.writeFileSync(marker, '1\n', { flag: 'wx' });
	} catch (e) {
		if (e && e.code === 'EEXIST') return { observed: true, phase: 2, pct, wouldWarn: true, emit: null, deduped: true };
		return { observed: true, phase: 2, pct, wouldWarn: true, emit: null };
	}
	const emit = `Worker elapsed budget reached ${pct}% of ${timeoutMin}m timeout: wrap up and hand back cleanly.`.slice(0, 160);
	return { observed: true, phase: 2, pct, wouldWarn: true, emit };
}

function roleHooks(input, event, root = ROOT) {
	const role = roleOf(input);
	const own = role ? readRoles(root)[role] : null;
	if (!own) return null;
	const tool = String(input.tool_name || '');
	const list = event === 'PreToolUse' ? (own.PreToolUse || []).filter(([m]) => { try { return new RegExp(`^(?:${m})$`).test(tool); } catch { return false; } }).map(([, f]) => f) : own.Stop || [];
	const budget = budgetsFor();
	const roleTimeout = hasInversion(budget) ? 3000 : budget.try1.roleHookMs;
	for (const file of list) {
		if (!/^[\w.-]+\.cjs$/.test(file)) continue;
		const r = spawnSync(process.execPath, [path.join(root, 'kit-hooks', file)], { input: JSON.stringify(input), cwd: SAFE_CWD, encoding: 'utf8', timeout: roleTimeout, env: childEnv(root) });
		const why = String(r.stderr || '').trim() || `${file} held this.`;
		if (r.error || r.signal || (r.status !== 0 && r.status !== 2)) {
			const cause = r.error ? r.error.message : r.signal ? `killed by ${r.signal}` : `exit ${r.status}`;
			const held = hookError(root, file.replace(/\.cjs$/, ''), new Error(cause), input.cwd || process.cwd(), input);
			if (!held) continue;
			return event === 'PreToolUse' ? held : { stop: held.hookSpecificOutput.permissionDecisionReason };
		}
		if (event === 'PreToolUse') {
			if (r.status === 2) return deny(why);
			let o = null;
			try { o = r.stdout && r.stdout.trim() ? JSON.parse(r.stdout) : null; } catch { /* not an answer */ }
			if (o && o.hookSpecificOutput && o.hookSpecificOutput.permissionDecision === 'deny') return o;
		} else if (r.status === 2) return { stop: why };
	}
	return null;
}

// The owner's own Claude folder, named by the OS account: never HOME, USERPROFILE or CLAUDE_CONFIG_DIR, which a caller sets.
const ownerClaudeHome = () => path.join(os.userInfo().homedir, '.claude');

// M7: the owner's tap (kit-approve.cjs), taken only from the copy in the owner's Claude folder that its kit-install.json
// records, never from the plugin root (a plugin folder is no proof of the owner's key), compiled from the bytes that were
// hashed (builtins only). Any fault is a no, so the hold stands.
function m7Approved(input, kind, home = ownerClaudeHome()) {
	try {
		const record = path.join(home, 'kit-install.json');
		const file = path.join(home, 'kit-tools', 'kit-approve.cjs');
		if (hasLink(record) || hasLink(file)) return false;
		const want = ((JSON.parse(fs.readFileSync(record, 'utf8')).files) || {})['kit-tools/kit-approve.cjs'];
		if (!want) return false;
		const bytes = fs.readFileSync(file);
		if (sha(bytes) !== want) return false;
		const m = new Module(file, null);
		m.filename = file;
		m.paths = Module._nodeModulePaths(path.dirname(file));
		m.require = (id) => { if (Module.isBuiltin(id)) return require(id); throw new Error(`unverified require ${id}`); };
		m._compile(bytes.toString('utf8'), file);
		return m.exports.ownerApproved(input, kind) === true;
	} catch { return false; }
}

/**
 * K176's hook point: a card grant may lift an "Owner's yes needed" hold for the main session's own call, never a
 * subagent's. Only when kit-tools/owner-grant.cjs is in the plugin (built in, and in the manifest); a grant that throws
 * leaves the hold as it was. lift(answer, input, home) returns the answer to give, home being the plugin root. The M7 tap
 * is read from claudeHome, the owner's Claude folder (a test passes its own).
 */
function liftOwnerHold(answer, input, root = ROOT, claudeHome = ownerClaudeHome()) {
	const h = answer && answer.hookSpecificOutput;
	const reason = String((h && h.permissionDecisionReason) || '');
	if (!h || !['deny', 'ask'].includes(h.permissionDecision) || !/Owner's yes needed/.test(reason)) return answer;
	if (!input || input.agent_id || input.agentId || input.agent_type) return answer;
	// M7: the owner's tap lifts ONLY a lone test-scope hold for the main session, never merged or co-occurring denies.
	if (/^Owner's yes needed:\s*a local test run\b/.test(reason) && !/ \| /.test(reason) && !/\b(?:Held|Never by a tool):/.test(reason) && m7Approved(input, 'test-scope', claudeHome)) return null;
	const grant = path.join(root, 'kit-tools', 'owner-grant.cjs');
	if (!fs.existsSync(grant)) return answer;
	try {
		const out = require(grant).lift(answer, input, root);
		if (out === undefined) return answer;
		const d = (a) => a && a.hookSpecificOutput && a.hookSpecificOutput.permissionDecision;
		if (out !== answer && d(out) !== 'deny' && d(out) !== 'ask') {
			// The hook loads through the hash-checked loader runGuard installed (the plugin root is its Claude folder).
			try {
				const hook = path.join(root, 'kit-hooks', 'agent-model.cjs');
				if (fs.existsSync(hook)) { const mod = require(hook); if (typeof mod.lifted === 'function') mod.lifted(input); }
			} catch (e) {
				try {
					const common = commonDirFs(input.cwd || process.cwd());
					if (common) fs.appendFileSync(path.join(common, 'kit-guard-open.log'), `${JSON.stringify({ kind: 'lift-record', id: 'lift-record', cause: `agent-model.cjs lifted() failed: ${e && e.message}`, at: new Date().toISOString() })}\n`);
				} catch { /* the log is best effort */ }
			}
		}
		return out;
	} catch { return answer; }
}

const childEnv = (root) => {
	const env = { ...process.env, KIT_CLAUDE_HOME: root, CLAUDE_PLUGIN_ROOT: root };
	delete env.NODE_OPTIONS;
	delete env.KIT_RED_RUN_SECRET;
	return env;
};
const projectOf = (input) => {
	const dir = process.env.CLAUDE_PROJECT_DIR || (input && input.cwd) || '';
	return dir && fs.existsSync(String(dir)) ? path.resolve(String(dir)) : SAFE_CWD;
};
const heldText = (changed) => `the kit plugin's guard files differ from its release (${changed.slice(0, 5).join(', ')}${changed.length > 5 ? ', ...' : ''}), so every call is refused. Reinstall the plugin from its tag.`;

// The nearest existing folder of a path, resolved through its links, with the part that does not exist yet re-added.
function realNearest(p) {
	let cur = path.resolve(String(p));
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

const CD_WORD = /^(cd|chdir|pushd|set-location|sl)$/i;
// The options a cd may carry before its folder.
const CD_OPTION = /^(-L|-P|-e|-@|-n|--|-Path|-LiteralPath|\/d)$/i;
// A word still holding an expansion (a variable, a substitution, a ~, a glob or a brace list) names a folder the check
// cannot resolve.
const EXPANDS = /[$%`~*?[{]/;
const SHELL_PROGRAMS = /^(sh|bash|zsh|dash|ksh|pwsh|powershell|cmd|eval|iex|invoke-expression)$/;

// Whether one command word, read from `base`, reaches outside. An option word that carries a path separator, a drive
// colon or a parent step (--file=/outside, -I/x, -I..) does: its path is glued to the option, so no split can read it
// reliably. Otherwise a path-like word, or a word naming a file that exists in `base`, is checked.
function wordLeaves(w, base, inside) {
	if (/::|^[A-Za-z]{2,}:/.test(w) || (process.platform !== 'win32' && /^[A-Za-z]:/.test(w))) return true;
	if (w.startsWith('-') && /[/\\:]|\.\./.test(w.slice(1))) return true;
	return (w.includes('=') ? [w, w.slice(w.indexOf('=') + 1)] : [w]).some((part) => {
		const named = /[/\\]/.test(part) || /^\.\.?$/.test(part) || fs.existsSync(path.resolve(base, part));
		return named && !inside(path.resolve(base, part));
	});
}

// A command line as the shell reads it: one list of words for each command, split at the unquoted separators, with
// touching quoted spans joined into one word. Null when it cannot be read: an unclosed quote, or an expansion outside
// single quotes.
function shellCommands(text, ps) {
	const commands = [[]];
	let word = null;
	let quote = '';
	const endWord = () => { if (word !== null) commands[commands.length - 1].push(word); word = null; };
	for (let i = 0; i < text.length; i++) {
		const c = text[i];
		const next = text[i + 1] ?? '';
		if (quote !== "'" && EXPANDS.test(c)) return null;
		// A POSIX backslash joins the next character to the word; inside double quotes only before a few characters.
		if (!ps && c === '\\' && quote !== "'" && next && (!quote || /["\\\n]/.test(next))) {
			if (next !== '\n') word = (word ?? '') + next;
			i++;
		} else if (quote) {
			if (c === quote) quote = '';
			else word += c;
		} else if (c === '"' || c === "'") {
			quote = c;
			word ??= '';
		} else if (/[;|&\n\r()]/.test(c)) {
			endWord();
			commands.push([]);
		} else if (/[\s<>]/.test(c)) endWord();
		else word = (word ?? '') + c;
	}
	endWord();
	return quote ? null : commands;
}

// Whether a command line, read by its own words, reaches outside. A cd may fail, wait on a condition or stay in a
// subshell, so each folder the line could be in stays a candidate and every word must hold from all of them. A string
// handed to another shell is read the same way.
function lineLeaves(text, ps, bases, inside, depth) {
	const commands = depth > 3 ? null : shellCommands(text, ps);
	if (!commands) return true;
	for (const words of commands) {
		let nested = null;
		for (let i = 0; i < words.length; i++) {
			const w = words[i];
			if (CD_WORD.test(w)) {
				while (CD_OPTION.test(words[i + 1] ?? '')) i++;
				const folder = words[++i];
				if (!folder || folder.startsWith('-')) return true;
				const moved = [...bases].map((b) => path.resolve(b, folder));
				if (!moved.every(inside)) return true;
				for (const m of moved) bases.add(m);
				if (bases.size > 64) return true;
				continue;
			}
			if ([...bases].some((b) => wordLeaves(w, b, inside))) return true;
			// A nested command may hold no space or quote (cd;cat<x), so every argument but an option is read.
			if (nested !== null && !w.startsWith('-') && lineLeaves(w, nested, new Set(bases), inside, depth + 1)) return true;
			const program = w.replace(/^.*[\\/]/, '').replace(/\.exe$/i, '').toLowerCase();
			if (SHELL_PROGRAMS.test(program)) nested = /^(pwsh|powershell|iex|invoke-expression)$/.test(program);
		}
	}
	return false;
}

const MAX_BRACES = 64;
// A pair with no comma stays as text, held aside under these marks while the pairs around it are expanded.
const KEPT_OPEN = '\u0001';
const KEPT_CLOSE = '\u0002';

// Every pattern a Glob's brace lists stand for; null when they cannot be read: too many, or a brace with no partner.
function expandBraces(pattern) {
	if (pattern.split('{').length - 1 > MAX_BRACES) return null;
	const todo = [pattern];
	const done = [];
	while (todo.length) {
		const p = todo.pop();
		const m = /\{([^{}]*)\}/.exec(p);
		if (!m) {
			if (/[{}]/.test(p)) return null;
			done.push(p.split(KEPT_OPEN).join('{').split(KEPT_CLOSE).join('}'));
			continue;
		}
		const parts = m[1].split(',');
		const choices = parts.length > 1 ? parts : [`${KEPT_OPEN}${m[1]}${KEPT_CLOSE}`];
		for (const c of choices) todo.push(p.slice(0, m.index) + c + p.slice(m.index + m[0].length));
		if (todo.length + done.length > MAX_BRACES) return null;
	}
	return done;
}

// Whether a Glob pattern can leave the folder it searches: a parent step (spelled out or inside a brace list), or a
// home, absolute or drive start, in any pattern its brace lists make. An absolute start is allowed only when its fixed
// part stays inside.
function globLeaves(pattern, cwd, inside) {
	if (/\{[^}]*\.\./.test(pattern) || /[{,]\s*(?:[\\/~]|[A-Za-z]:)/.test(pattern)) return true;
	const expanded = expandBraces(pattern);
	if (!expanded) return true;
	return expanded.some((one) => {
		if (/(^|[\\/])\.\.([\\/]|$)/.test(one) || one.startsWith('~') || (process.platform !== 'win32' && /^[A-Za-z]:/.test(one))) return true;
		if (!/^(?:[\\/]|[A-Za-z]:)/.test(one)) return false;
		const parts = one.split(/[\\/]/);
		const cut = parts.findIndex((x) => /[*?[{]/.test(x));
		// The trailing slash keeps a bare drive (C:) from being read as the current folder on that drive.
		return !inside(path.resolve(cwd, `${parts.slice(0, cut < 0 ? parts.length : cut).join('/')}/`));
	});
}

// K280: a read-only review worker reads only its worktree and the plugin folder, whatever the tool or the spelling.
function confinedRead(input, root) {
	const job = String(process.env.KIT_WORKER_JOB || '').trim().toLowerCase().replace(/\s+/g, '-');
	if (job !== 'read-only-review' || !process.env.KIT_WORKER_TREE) return '';
	const refuse = 'Held: read-only review worker is confined to its worktree and plugin.';
	const allowedRoots = [realNearest(process.env.KIT_WORKER_TREE), realNearest(root), process.env.CLAUDE_PLUGIN_DATA ? realNearest(process.env.CLAUDE_PLUGIN_DATA) : null].filter(Boolean);
	const inside = (p) => allowedRoots.some((a) => within(realNearest(p), a));
	const cwd = path.resolve(String(input.cwd || process.cwd()));
	const ti = input.tool_input || {};
	const tool = String(input.tool_name || '');
	if (['Read', 'Grep', 'Glob'].includes(tool)) {
		const rawTargets = [ti.file_path, ti.path, ti.notebook_path].filter((v) => typeof v === 'string' && v.trim());
		if (!rawTargets.length) rawTargets.push(cwd);
		for (const raw of rawTargets) {
			if (raw.startsWith('~') || /^[A-Za-z][\w.-]*::/.test(raw) || (process.platform !== 'win32' && /^[A-Za-z]:/.test(raw))) return refuse;
			const target = path.resolve(cwd, raw);
			if (!inside(target)) return refuse;
			if (tool === 'Glob' && globLeaves(String(ti.pattern || ''), target, inside)) return refuse;
		}
		return '';
	}
	if (!SHELLS.includes(tool)) return '';
	if (!inside(cwd)) return refuse;
	const command = commandOf(ti);
	// Two readings, and either one refuses. The first cuts at every quote, so a word inside a nested string is seen.
	let base = cwd;
	const tokens = command.split(/[\s"';&|<>()]+/).filter(Boolean);
	// A word holding an expansion is refused; so is a cd that has no folder, a dash, or an expanding folder after it.
	for (let i = 0; i < tokens.length; i++) {
		const w = tokens[i];
		if (CD_WORD.test(w)) {
			const next = tokens[i + 1];
			if (!next || next === '-' || EXPANDS.test(next)) return refuse;
			base = path.resolve(base, tokens[++i]);
			if (!inside(base)) return refuse;
			continue;
		}
		if (EXPANDS.test(w) || wordLeaves(w, base, inside)) return refuse;
	}
	// The second reads the shell's own words, where empty quotes cannot hide a parent step.
	return lineLeaves(command, tool === 'PowerShell', new Set([cwd]), inside, 0) ? refuse : '';
}

// K178: a verified call of the pre-pr sweep's approve script writes one attestation per tool use id. The same id never
// writes a second one, and the file holds no timestamp (the id and the plugin root only).
function attestApprove(input, root) {
	const id = input.tool_use_id;
	if (!Object.hasOwn(ROOT_VARIABLES, String(input.tool_name || '')) || typeof id !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9_-]{3,127}$/.test(id)) return;
	const rawCmd = String((input.tool_input || {}).command ?? '').trim();
	if (DOTDOT_TRAVERSAL_RE.test(posix(rawCmd))) return;
	// Nothing that chains, redirects or substitutes another command is read as one verified call; quoted parens in a path pass.
	if (/[<>$;&|`\r\n]/.test(rawCmd) || /[()]/.test(rawCmd.replace(/"[^"\r\n]*"|'[^'\r\n]*'/g, ''))) return;
	const m = /^(?:NODE_OPTIONS=\s*)?(?:"([^"]+)"|'([^']+)'|([^\s"']+))\s+(?:"([^"]+)"|'([^']+)'|([^\s"']+))(?:\s+[\s\S]*)?$/i.exec(posix(rawCmd));
	if (!m) return;
	// The program is the bare name node, or the full path of the node this hook runs on; any other path may be anything.
	const program = m[1] || m[2] || m[3] || '';
	if (!/^node(\.exe)?$/i.test(program) && !(path.isAbsolute(program) && fold(real(program)) === fold(real(process.execPath)))) return;
	const scriptArg = m[4] || m[5] || m[6] || '';
	const cwd = path.resolve(String(input.cwd || process.cwd()));
	const resolved = path.resolve(cwd, scriptArg);
	const targets = new Set([path.resolve(root, 'skills', 'pre-pr-sweep', 'approve.mjs'), realNearest(path.join(root, 'skills', 'pre-pr-sweep', 'approve.mjs'))].map((p) => fold(posix(p))));
	if (!targets.has(fold(posix(resolved))) && !targets.has(fold(posix(realNearest(resolved))))) return;
	const common = commonDirFs(cwd);
	if (!common) return;
	const dir = path.join(common, 'kit-plugin-attest');
	if (hasLink(dir)) return;
	fs.mkdirSync(dir, { recursive: true });
	const file = path.join(dir, `${id}.json`);
	if (hasLink(file)) return;
	try {
		fs.writeFileSync(file, JSON.stringify({ id, script: 'approve.mjs', root: real(root) }), { flag: 'wx' });
	} catch (e) {
		if (!e || e.code !== 'EEXIST') throw e;
	}
}

// The edit-on-main hold, compiled from the bytes just hashed (it loads node builtins only).
function editOnMain(input, root, bytes) {
	const held = bytes.get('kit-hooks/edit-on-main.cjs');
	if (!held || !FILE_WRITES.includes(String(input.tool_name || ''))) return null;
	const file = path.join(root, 'kit-hooks', 'edit-on-main.cjs');
	const m = new Module(file, null);
	m.filename = file;
	m.paths = Module._nodeModulePaths(path.dirname(file));
	m._compile(held.toString('utf8'), file);
	return m.exports.check(input);
}

// True when cwd sits inside a genuine git clone/worktree of the kit commit this plugin was built from.
function selfHostingPluginRepo(cwd, bytes) {
	if (!cwd || !bytes) return null;
	let commit = '';
	try { commit = String(JSON.parse(bytes.get('kit-build.json').toString('utf8')).commit || ''); } catch { return null; }
	if (!/^[0-9a-f]{40}$/i.test(commit)) return null;
	for (let dir = path.resolve(String(cwd)); ; dir = path.dirname(dir)) {
		if (fs.existsSync(path.join(dir, 'scripts', 'kit.mjs')) && fs.existsSync(path.join(dir, 'rules')) && fs.existsSync(path.join(dir, 'kit.config.json'))) {
			const r = spawnSync('git', ['-C', dir, '-c', 'core.fsmonitor=false', 'cat-file', '-e', `${commit}^{commit}`], { encoding: 'utf8', timeout: 3000, windowsHide: true, cwd: SAFE_CWD, env: { ...process.env, NoDefaultCurrentDirectoryInExePath: '1' } });
			return r.status === 0 ? dir : null;
		}
		const up = path.dirname(dir);
		if (up === dir) return null;
	}
}

// The PC launcher's hold on setup scripts in a repo the kit has no record of, with the guards and the kit scripts this
// plugin's manifest vouches for (the plugin's install record names no kit folder).
function setupGate(input, root, bytes, launch) {
	const isWorker = Boolean(process.env.KIT_WORKER_JOB || process.env.KIT_WORKER_TREE || process.env.CLAUDE_CODE_REMOTE === 'true');
	if (!isWorker && input.cwd && (launch.selfHostingKitRepo(input.cwd) || selfHostingPluginRepo(input.cwd, bytes))) return null;
	const kitScripts = {};
	const files = {};
	for (const [rel, b] of bytes) {
		const h = sha(b);
		kitScripts[rel] = h;
		files[rel] = h;
		if (rel.startsWith('kit/')) files[rel.slice(4)] = h;
	}
	return launch.checkUnrecordedSetupGate(input, undefined, { kitDir: path.join(root, 'kit'), kitRoot: root, kitScripts, files });
}

/** PreToolUse: the strictest answer of the checks above, then the kit's guard from the checked bytes. */
function preTool(input, root = ROOT) {
	if (!input || typeof input !== 'object') return deny('Held: the kit plugin launcher could not read this call.');
	const m = checkManifest(root);
	if (m.changed.length) return deny(`Held: ${heldText(m.changed)}`);
	const w = writesPlugin(input, root);
	if (w) return deny(w);
	const confined = confinedRead(input, root);
	if (confined) return deny(confined);
	if ((process.env.KIT_WORKER_JOB || process.env.KIT_WORKER_TREE) && SHELLS.includes(String(input.tool_name || ''))) {
		const stripped = commandOf(input.tool_input).replace(/['"`\\^]/g, '');
		if (/approve\.mjs\b|\bpre-pr-sweep\b/i.test(stripped)) return deny('Held: a cloud worker runs no sweep approval.');
	}
	// K206 P3, the PC launcher's own check, with the plugin root as this session's Claude folder.
	const launch = require(path.join(root, 'kit-tools', 'kit-launch.cjs'));
	const other = launch.otherHomeTool(input, root);
	if (other) return other;
	if ((process.env.KIT_WORKER_JOB || process.env.KIT_WORKER_TREE) && /^(?:Agent|Task)$/.test(String(input.tool_name || ''))) return deny('Held: a cloud worker starts no agent of its own.');
	const early = editOnMain(input, root, m.bytes) || setupGate(input, root, m.bytes, launch);
	if (early) return early;
	const role = roleHooks(input, 'PreToolUse', root);
	if (role) return role;
	// The guard and every file it loads come from the bytes just hashed (the PC launcher's runGuard), so a file swapped
	// after the check is never the one that runs. Its user-layer hooks are read against the plugin's kit-install.json.
	process.env.KIT_CLAUDE_HOME = root;
	const files = new Map();
	for (const [rel, b] of m.bytes) if (/\.c?js$/.test(rel)) files.set(fold(path.resolve(root, rel)), b.toString('utf8'));
	const answer = launch.runGuard(path.join(root, 'kit', 'project'), files, input, 'Reinstall the kit plugin from its tag');
	// The build 23b sweep: the PC launcher's hold on a session running the grant tool, here too. Loaded after runGuard,
	// so it comes from the checked bytes like the guard.
	try { const held = require(path.join(root, 'kit-tools', 'owner-grant.cjs')).runsGrantTool(input); if (held) return held; } catch { return deny('Held: the kit plugin\'s grant check could not load. Reinstall the kit plugin from its tag.'); }
	const final = liftOwnerHold(answer, input, root);
	const decision = final && final.hookSpecificOutput && final.hookSpecificOutput.permissionDecision;
	if (decision !== 'deny' && decision !== 'ask') {
		attestApprove(input, root);
		const sig = evaluateElapsedSignal(input);
		if (sig && sig.emit) {
			const prevCtx = final && final.hookSpecificOutput && final.hookSpecificOutput.additionalContext;
			const mergedCtx = [prevCtx, sig.emit].filter(Boolean).join(' | ');
			return {
				...(final || {}),
				hookSpecificOutput: {
					...(final && final.hookSpecificOutput ? final.hookSpecificOutput : {}),
					hookEventName: 'PreToolUse',
					additionalContext: mergedCtx,
				},
			};
		}
	}
	return final;
}

/** SessionStart: the kit's start-up report from the plugin's kit copy (K175 finds it at the plugin root). */
function sessionStart(input, raw, root = ROOT) {
	const m = checkManifest(root);
	if (m.changed.length) {
		const text = `Kit plugin: ${heldText(m.changed)}`;
		return JSON.stringify({ systemMessage: text, hookSpecificOutput: { hookEventName: 'SessionStart', additionalContext: text } });
	}
	const r = spawnSync(process.execPath, [path.join(root, 'kit', 'project', '.claude', 'kit-hook.cjs'), 'session-start'], { input: raw, cwd: projectOf(input), encoding: 'utf8', timeout: 25000, env: { ...childEnv(root), CLAUDE_PROJECT_DIR: projectOf(input) } });
	if (!legacyManifest()) return r.stdout || '';
	const note = 'Kit plugin: KIT_PLUGIN_MANIFEST_MODE=legacy is set, so a file added under skills/ is not checked. Unset it to restore the check.';
	let out = {};
	try { out = JSON.parse(r.stdout) || {}; } catch { out = { hookSpecificOutput: { additionalContext: String(r.stdout || '') } }; }
	const context = [out.hookSpecificOutput && out.hookSpecificOutput.additionalContext, note].filter(Boolean).join('\n');
	return JSON.stringify({ ...out, systemMessage: [out.systemMessage, note].filter(Boolean).join('\n'), hookSpecificOutput: { ...out.hookSpecificOutput, hookEventName: 'SessionStart', additionalContext: context } });
}

// Two hooks' answers as one: their messages and added context joined, every other field kept.
function mergeAnswers(texts) {
	if (texts.length < 2) return texts[0] || '';
	const parsed = texts.map((t) => {
		try { const o = JSON.parse(t); if (o && typeof o === 'object') return o; } catch { /* plain text is added context */ }
		return { hookSpecificOutput: { additionalContext: t } };
	});
	const out = Object.assign({}, ...parsed);
	const join = (pick) => parsed.map(pick).filter(Boolean).join('\n');
	const message = join((o) => o.systemMessage);
	const context = join((o) => o.hookSpecificOutput && o.hookSpecificOutput.additionalContext);
	if (message) out.systemMessage = message;
	if (context) out.hookSpecificOutput = { hookEventName: 'UserPromptSubmit', additionalContext: context };
	return JSON.stringify(out);
}
const blocks = (t) => { try { const o = JSON.parse(t); return o.decision === 'block' || o.continue === false; } catch { return false; } };
const SHIP_PROMPT = /^\s*\/?(?:kit:)?(?:ship|ship-local|steward|claude-approvals)(?:\s|$)/i;

/** UserPromptSubmit: the kit gate (a folder with no kit is a full stop) and the kit's per-message check, both run. */
function prompt(input, raw, root = ROOT) {
	const block = (msg) => JSON.stringify({ decision: 'block', reason: msg, systemMessage: msg });
	const m = checkManifest(root);
	if (m.changed.length) return block(`Kit plugin: ${heldText(m.changed)}`);
	// A polled event is no message of the owner's: nothing to check, and no process per poll.
	if (input && input.source === 'poll_event') return '';
	const typed = String((input && input.prompt) || '');
	if ((/^\s*\//.test(typed) && SHIP_PROMPT.test(typed)) || (input && input.command_name && SHIP_PROMPT.test(String(input.command_name)))) {
		return block('Never by a tool: the ship and steward commands are disabled (Claude Ship / approvals policy).');
	}
	const answers = [];
	const budget = budgetsFor();
	const promptTimeout = hasInversion(budget) ? 2500 : budget.try1.promptHookMs;
	for (const [file, args] of [[path.join(root, 'kit-hooks', 'kit-gate.cjs'), []], [path.join(root, 'kit', 'project', '.claude', 'kit-hook.cjs'), ['prompt']]]) {
		const r = spawnSync(process.execPath, [file, ...args], { input: raw, cwd: projectOf(input), encoding: 'utf8', timeout: promptTimeout, env: { ...childEnv(root), CLAUDE_PROJECT_DIR: projectOf(input) } });
		const text = String(r.stdout || '').trim();
		if (!text) continue;
		if (blocks(text)) return r.stdout;
		answers.push(r.stdout);
	}
	return mergeAnswers(answers);
}

// A stopping subagent's spend tail, booked once through call-cap.cjs flushSpend. The hook and the sibling it loads come from the
// bytes the manifest check just hashed; a flush that fails never holds the stop.
function flushSubagentSpend(input, root, bytes) {
	try {
		if (!input || typeof input !== 'object' || !input.agent_id || !bytes.has('kit-hooks/call-cap.cjs')) return;
		const cache = new Map();
		const load = (rel) => {
			if (cache.has(rel)) return cache.get(rel);
			const src = bytes.get(rel);
			if (!src) throw new Error(`${rel} is not in the manifest`);
			const file = path.join(root, ...rel.split('/'));
			const mod = new Module(file, null);
			mod.filename = file;
			mod.paths = Module._nodeModulePaths(path.dirname(file));
			mod.require = (id) => {
				if (Module.isBuiltin(id)) return require(id);
				const sib = /^\.\/([\w.-]+\.cjs)$/.exec(id);
				if (sib) return load(`kit-hooks/${sib[1]}`);
				if (id === '../kit-tools/event-log.mjs') return require(path.join(root, 'kit-tools', 'event-log.mjs'));
				throw new Error(`unverified require ${id}`);
			};
			cache.set(rel, mod.exports);
			mod._compile(src.toString('utf8'), file);
			cache.set(rel, mod.exports);
			return mod.exports;
		};
		const cap = load('kit-hooks/call-cap.cjs');
		if (typeof cap.flushSpend === 'function') cap.flushSpend({ cwd: input.cwd, session_id: input.session_id, agent_id: input.agent_id, agent_type: input.agent_type, transcript_path: input.transcript_path }, { flush: true });
	} catch { /* the books can lose a tail, never the stop */ }
}

/** SubagentStop: the role's Stop hooks. Returns { code, stderr }. */
function subagentStop(input, root = ROOT) {
	const m = checkManifest(root);
	if (m.changed.length) return input && input.stop_hook_active ? { code: 0 } : { code: 2, stderr: `Kit plugin: ${heldText(m.changed)}` };
	flushSubagentSpend(input, root, m.bytes);
	const r = roleHooks(input || {}, 'Stop', root);
	return r && r.stop ? { code: 2, stderr: r.stop } : { code: 0 };
}

/** Why a settings change would take the guards or this plugin off, as a block, or null. */
function pluginConfigChange(input, root = ROOT) {
	const m = checkManifest(root);
	if (m.changed.length) {
		const msg = `Kit: the settings change was not applied: ${heldText(m.changed)}`;
		return { decision: 'block', reason: msg, systemMessage: msg };
	}
	const source = String(input.source || '');
	if (!['project_settings', 'local_settings', 'user_settings'].includes(source) || !input.file_path) return null;
	let text = null;
	try { text = fs.readFileSync(String(input.file_path), 'utf8'); } catch { return null; }
	let s = null;
	try { s = JSON.parse(text.replace(/^\uFEFF/, '')); } catch { /* settingsProblem reads the text */ }
	const off = s && s.enabledPlugins && typeof s.enabledPlugins === 'object' && Object.entries(s.enabledPlugins).some(([k, v]) => /^kit@/.test(k) && v === false);
	const launch = require(path.join(root, 'kit-tools', 'kit-launch.cjs'));
	const why = launch.settingsProblem(text) || (off ? 'it turns the kit plugin off' : '');
	if (!why) return null;
	const msg = `Kit: the change to ${posix(input.file_path)} was not applied: ${why}. The owner edits that file by hand, then starts a new session.`;
	return { decision: 'block', reason: msg, systemMessage: msg };
}

/** ConfigChange: K216's answer, where a check that throws is a named block, never silence. */
function configChange(input, root = ROOT) {
	try {
		return require(path.join(root, 'kit-tools', 'kit-launch.cjs')).configChangeAnswer(input, (i) => pluginConfigChange(i, root));
	} catch (e) {
		const msg = `Kit: the settings change was not applied: the kit plugin could not check it (${String(e && e.message).slice(0, 160)}).`;
		return { decision: 'block', reason: msg, systemMessage: msg };
	}
}

function kitLaunch(root = ROOT) {
	const sibling = path.join(__dirname, 'kit-launch.cjs');
	if (fs.existsSync(sibling)) return require(sibling);
	return require(path.join(root, 'kit-tools', 'kit-launch.cjs'));
}

function validateHookOnFailure(s) {
	return kitLaunch(ROOT).validateHookOnFailure(s);
}

if (require.main === module) {
	const mode = process.argv[2] || 'pre-tool';
	let raw = '';
	try { raw = fs.readFileSync(0, 'utf8'); } catch { /* none */ }
	let input = null;
	try { input = JSON.parse(raw || '{}'); } catch { /* below */ }
	if (mode === 'subagent-stop') {
		let r = { code: 0 };
		try { r = subagentStop(input); } catch { /* a stop hook that errors never traps an agent */ }
		if (r.stderr) process.stderr.write(`${r.stderr}\n`);
		process.exit(r.code);
	}
	const isSkillShell = mode === 'skill-shell' || (input && input.hook_event_name === 'PreSkillShellCommand');
	if (isSkillShell && input && typeof input === 'object') {
		input = { ...input, hook_event_name: 'PreToolUse', tool_name: input.tool_name || 'Bash' };
	}
	let out = '';
	let heldOrObj = null;
	try {
		if (mode === 'pre-tool' || isSkillShell) { heldOrObj = preTool(input); out = heldOrObj ? JSON.stringify(heldOrObj) : ''; }
		else if (mode === 'config-change') { heldOrObj = configChange(input); out = heldOrObj ? JSON.stringify(heldOrObj) : ''; }
		else if (mode === 'session-start') out = sessionStart(input, raw);
		else if (mode === 'prompt') out = prompt(input, raw);
	} catch (e) {
		// A broken launcher never lets a call or a settings change through; the start-up and prompt hooks say nothing.
		if (mode === 'pre-tool' || isSkillShell) { heldOrObj = deny(`Held: the kit plugin launcher could not run (${String(e && e.message).slice(0, 160)}).`); out = JSON.stringify(heldOrObj); }
		if (mode === 'config-change') { heldOrObj = { decision: 'block', reason: 'Kit: the settings change was not applied: the kit plugin launcher could not run.' }; out = JSON.stringify(heldOrObj); }
	}
	const ackEligible = (mode === 'pre-tool' || isSkillShell || mode === 'config-change') && process.env.KIT_START_PROTOCOL === '1';
	if (out) process.stdout.write(out);
	else if (ackEligible && !heldOrObj) process.stdout.write(JSON.stringify({ kitAck: true }));
}

module.exports = { checkManifest, parseExactPluginNodeCall, reachesByV21, writesPlugin, roleHooks, liftOwnerHold, preTool, sessionStart, prompt, subagentStop, configChange, pluginConfigChange, validateHookOnFailure, budgetsFor, hasInversion, readHarnessSignalsRollback, evaluateElapsedSignal };
