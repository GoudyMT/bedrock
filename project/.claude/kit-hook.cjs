// The methodology kit's hooks, so the kit check cannot be missed by mistake.
// Usage (settings.json): command "node", args [<this file>, "session-start" | "prompt" | "pre-compact"].
//   session-start: tells Claude (as context) when the kit has newer rules, and which skills apply to the cases this
//                  project turned on; the same text is shown to the owner.
//   prompt:        on each message, says once per new kit version that the kit was released while this session
//                  ran (another project folded a rule back); silent otherwise, and silent on any failure, since
//                  session start already reported those.
//   pre-compact:   runs fold-back in report mode and shows the owner how many rule changes wait for the kit.
// It finds the kit through ~/.claude/kit-install.json ("kitDir"), or under a plugin at <plugin root>/kit (K175). Any
// failure is a warning: a hook that errors must never stop a session or a compact.
const fs = require('fs');
const os = require('os');
const path = require('path');
const { pathToFileURL } = require('url');

const MODE = process.argv[2];
// The Claude config folder: CLAUDE_CONFIG_DIR when a second one is in use, else ~/.claude.
const HOME = process.env.KIT_CLAUDE_HOME || process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), '.claude');
const PROJECT = process.env.CLAUDE_PROJECT_DIR || process.cwd();
// The hook input, read once: stdin can be read only once.
const INPUT = (() => { try { return JSON.parse(fs.readFileSync(0, 'utf8') || '{}'); } catch { return {}; } })();

function emit(text) {
	const out = { systemMessage: text };
	if (MODE === 'session-start') out.hookSpecificOutput = { hookEventName: 'SessionStart', additionalContext: text };
	if (MODE === 'prompt') out.hookSpecificOutput = { hookEventName: 'UserPromptSubmit', additionalContext: text };
	process.stdout.write(JSON.stringify(out));
}

// The resume packet is written first, in its own try and before the kit is looked up: a compact must leave a packet
// that matches the files even when the kit is missing or a later step throws (T3).
function writePacket() {
	try {
		const session = String(INPUT.session_id || '');
		const script = path.join(PROJECT, '.claude', 'resume-packet.mjs');
		if (!fs.existsSync(script)) return 'resume packet: .claude/resume-packet.mjs is missing (install project).';
		const r = require('child_process').spawnSync(process.execPath, [script, 'write', '--session', session], { cwd: PROJECT, encoding: 'utf8', timeout: 15000 });
		return (r.stdout || '').trim() || `resume packet not written (exit ${r.status})`;
	} catch (e) { return `resume packet not written: ${e.message}`; }
}

// Loop mode's state machine (rule:loop-workflow-mode), held by the loop driver: any owner message but the phrase
// halts an armed loop, and session start and a compact turn it off. Only the phrase's presence is handed on. The
// prompt and session start hooks also record the session, the one whose answers the driver reads: Claude Code hands
// it to the hook, where the caller's environment could name another (the build 12 sweep). Short time-outs, so the
// hook's own 10 seconds still leave room for the rest.
function loopMode() {
	try {
		const script = path.join(PROJECT, '.claude', 'loop.mjs');
		if (!fs.existsSync(script)) return;
		const { spawnSync } = require('child_process');
		const sid = String(INPUT.session_id || '');
		if (MODE !== 'pre-compact' && /^[0-9a-f-]{36}$/i.test(sid)) {
			// git from node's own folder, never the project (build 23).
			const git = require('./safe-spawn.cjs').gitRead(PROJECT, ['rev-parse', '--path-format=absolute', '--git-common-dir'], { encoding: 'utf8', timeout: 3000 });
			if (git.status === 0) fs.writeFileSync(path.join(git.stdout.trim(), 'kit-loop-session'), sid);
		}
		const args = MODE === 'prompt' ? ['prompt', '--text', String(INPUT.prompt || '').trim() === 'begin loop workflow' ? 'begin loop workflow' : 'another message']
			: ['off', '--why', MODE === 'pre-compact' ? 'compact' : 'session start'];
		spawnSync(process.execPath, [script, 'mode', ...args], { cwd: PROJECT, encoding: 'utf8', timeout: 3000 });
	} catch { /* a hook that errors must never stop a session */ }
}

const BLOCKED_PROMPT_RE = /^\/(?:ship|ship-local|steward|claude-approvals)(?:$|\s)|^\/mcp__[^\s]+|^\/(?!kit:)[A-Za-z0-9_.-]+:[^\s]+/i;
const WARM_WORKER_ROLE_RE = /(^|:)(builder|tester|checker|test-reviewer|implementer|test-writer)$/i;

function commonDirFs(startDir) {
	let dir = path.resolve(String(startDir || process.cwd()));
	for (;;) {
		const dotGit = path.join(dir, '.git');
		let st = null;
		try { st = fs.statSync(dotGit); } catch { st = null; }
		if (st && st.isDirectory()) return dotGit;
		if (st && st.isFile()) {
			try {
				const m = /^gitdir:\s*(.+)$/m.exec(fs.readFileSync(dotGit, 'utf8'));
				if (!m) return null;
				const gitDir = path.resolve(dir, m[1].trim());
				try {
					const c = fs.readFileSync(path.join(gitDir, 'commondir'), 'utf8').trim();
					if (c) return path.resolve(gitDir, c);
				} catch { /* plain gitdir */ }
				return gitDir;
			} catch { return null; }
		}
		const up = path.dirname(dir);
		if (up === dir) return null;
		dir = up;
	}
}

function warmLaneRollbackActive(projectDir) {
	const common = commonDirFs(projectDir);
	if (!common) return false;
	const file = path.join(common, 'evt-0401-rollback.json');
	let st;
	try { st = fs.lstatSync(file); } catch (e) { return !(e && e.code === 'ENOENT'); }
	if (st.isSymbolicLink() || !st.isFile() || st.size > 4096) return true;
	let fd;
	try {
		fd = fs.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0));
		const buf = fs.readFileSync(fd);
		if (buf.length > 4096) return true;
		for (let i = 0; i < buf.length; i += 1) {
			const b = buf[i];
			if ((b < 0x20 || b > 0x7e) && b !== 0x0a && b !== 0x0d && b !== 0x09) return true;
		}
		const doc = JSON.parse(buf.toString('utf8'));
		return !doc || typeof doc !== 'object' || doc.active !== false;
	} catch {
		return true;
	} finally {
		if (fd !== undefined) {
			try { fs.closeSync(fd); } catch { /* ignore */ }
		}
	}
}

function isWarmLaneWorker(input) {
	if (!input || typeof input !== 'object') return false;
	const role = String(input.agent_type || input.agentRole || process.env.KIT_AGENT_ROLE || '').trim();
	const hasAgent = Boolean(input.agent_id || input.agentId);
	const hasLane = Boolean(input.lane || input.warm_lane === true || process.env.KIT_WARM_LANE);
	return Boolean(hasAgent || hasLane || WARM_WORKER_ROLE_RE.test(role));
}

function sessionStartNotices(kit, projectDir) {
	const notices = [];
	const candidates = [
		path.join(HOME, 'kit-tools', 'kit-launch.cjs'),
		path.join(kit, 'user', 'kit-tools', 'kit-launch.cjs'),
	];
	const launchFile = candidates.find((p) => fs.existsSync(p));
	const launch = launchFile ? (() => { try { return require(launchFile); } catch { return null; } })() : null;
	if (launch && typeof launch.userLayerLag === 'function') {
		const lag = launch.userLayerLag(HOME, projectDir);
		if (lag) notices.push(`Kit user layer lag: ${lag}`);
	}
	if (launch && typeof launch.detectAgentsMdShadow === 'function') {
		const shadowed = launch.detectAgentsMdShadow(projectDir);
		if (Array.isArray(shadowed) && shadowed.length) {
			notices.push(`AGENTS.md is not imported by CLAUDE.md and will be ignored: ${shadowed.join(', ')}. Add @${shadowed[0]} to CLAUDE.md if needed.`);
		}
	}
	const credsExist = fs.existsSync(path.join(HOME, '.credentials.json'));
	const keyVars = ['ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN'].filter((k) => Boolean(process.env[k]));
	if (credsExist && keyVars.length) {
		notices.push(`Auth coexistence warning: ${keyVars.join(', ')} is set alongside ~/.credentials.json OAuth; non-interactive claude -p uses API key billing unless scrubbed.`);
	}
	if (launch && typeof launch.skillShellDirectives === 'function') {
		const found = launch.skillShellDirectives(projectDir);
		if (Array.isArray(found) && found.length) {
			notices.push(`Skill/command inline shell directives (!) found in: ${found.join(', ')}.`);
		}
	}
	return notices;
}

// The kit library install user copied into kit-tools, loaded only while the entry files and every bundled runtime file
// hash to the install record: a moved kit folder then still reports, and a changed copy is never run.
async function installedLib() {
	try {
		const { files } = JSON.parse(fs.readFileSync(path.join(HOME, 'kit-install.json'), 'utf8'));
		if (!files || typeof files !== 'object') return null;
		const runtimeKeys = Object.keys(files).filter((k) => k.startsWith('kit-tools/runtime/'));
		const must = ['kit-tools/kit.mjs', 'kit-tools/verify.mjs', ...runtimeKeys];
		if (!must.every((k) => typeof files[k] === 'string' && files[k].length === 64)) return null;
		const crypto = require('crypto');
		for (const k of must) {
			const file = path.join(HOME, k);
			const st = fs.lstatSync(file);
			if (st.isSymbolicLink() || !st.isFile()) return null;
			const hash = crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
			if (files[k] !== hash) return null;
		}
		return await import(pathToFileURL(path.join(HOME, 'kit-tools', 'kit.mjs')).href);
	} catch {
		return null; // missing or unloadable: the kit folder answers
	}
}

async function main() {
	if (INPUT && INPUT.source === 'poll_event') return;
	// First, so a missing kit never leaves an armed loop on; its two calls are cut at 3 seconds each, inside the hook's 10.
	loopMode();
	if (MODE === 'prompt') {
		const p = String(INPUT.prompt || '').trimStart();
		if (BLOCKED_PROMPT_RE.test(p)) {
			process.stdout.write(JSON.stringify({
				decision: 'block',
				reason: 'Blocked: /ship, /steward, /claude-approvals, /mcp__*, and non-kit /server:skill prompt invocations are disabled by kit policy.',
			}));
			return;
		}
	}
	if (MODE === 'pre-compact' && isWarmLaneWorker(INPUT) && !warmLaneRollbackActive(INPUT.cwd || PROJECT)) {
		// PreCompact /compact ban on warm-lane workers: emit a structured JSON block decision (some hosts treat
		// PreCompact as non-blocking / fail-open, so both top-level block fields and hookSpecificOutput deny are sent).
		const reason = 'Blocked: /compact is banned on warm-lane workers; rotate via <=4KB capsule instead.';
		process.stdout.write(JSON.stringify({
			decision: 'block',
			continue: false,
			reason,
			stopReason: reason,
			hookSpecificOutput: {
				hookEventName: 'PreCompact',
				permissionDecision: 'deny',
				permissionDecisionReason: reason,
			},
		}));
		return;
	}
	const packet = MODE === 'pre-compact' ? writePacket() : '';
	const stampPath = path.join(HOME, 'kit-install.json');
	let kit = null;
	try { kit = JSON.parse(fs.readFileSync(stampPath, 'utf8')).kitDir || null; } catch { /* no stamp, or not JSON: the full stop below */ }
	// K175: a plugin has no install step, so no stamp names the kit; it ships its own copy at <plugin root>/kit. The build
	// 23b sweep: under a plugin that copy is the kit in use, before any user install's record (one naming a kit that
	// moved full-stopped every prompt, and an older one beat the plugin's own).
	const pluginKit = process.env.CLAUDE_PLUGIN_ROOT ? path.join(process.env.CLAUDE_PLUGIN_ROOT, 'kit') : null;
	if (pluginKit) kit = pluginKit;
	// The installed copy comes first; kitDir is the developer's fallback. Under a plugin its own copy stays in use.
	const installed = pluginKit ? null : await installedLib();
	if (!installed && (!kit || !fs.existsSync(path.join(kit, 'scripts', 'kit.mjs')))) {
		// A missing kit is a full stop (the owner, 2026-10-31): every prompt is refused with the fix, except a prompt
		// that installs it.
		if (MODE === 'prompt') {
			const prompt = String(INPUT.prompt || '');
			if (/methodology-kit|kit\.mjs/i.test(prompt)) return;
			const where = HOME.split(path.sep).join('/');
			// The kit folder, from this project's install record.
			let kitDir = null;
			try { kitDir = JSON.parse(fs.readFileSync(path.join(PROJECT, '.kit', 'kit-version.json'), 'utf8')).kitDir || null; } catch { /* none */ }
			const install = process.platform === 'win32'
				? `in PowerShell: $env:CLAUDE_CONFIG_DIR='${where}'; node "${kitDir}/scripts/kit.mjs" install user`
				: `CLAUDE_CONFIG_DIR='${where.replace(/'/g, "'\\''")}' node "${kitDir}/scripts/kit.mjs" install user`;
			const steps = kitDir
				? `(1) git -C "${kitDir}" fetch --tags, then check out the newest release tag (git -C "${kitDir}" tag --sort=-v:refname lists it first); (2) ${install}`
				: `(1) in your kit folder, git fetch --tags, then check out the newest release tag; (2) with CLAUDE_CONFIG_DIR set to ${where}, run node <kit folder>/scripts/kit.mjs install user`;
			const reason = pluginKit
				? `Full stop: the kit plugin has no kit copy at ${pluginKit.split(path.sep).join('/')}. Reinstall the kit plugin from its release, then start a fresh session.`
				: `Full stop: the methodology kit is not installed in the Claude config folder ${where}. Install the latest in a terminal: ${steps}. Then start a fresh session.`;
			process.stdout.write(JSON.stringify({ decision: 'block', reason }));
			return;
		}
		emit(`${packet ? `${packet}\n` : ''}Methodology kit not found in the Claude config folder ${HOME.split(path.sep).join('/')} (no kitDir in its kit-install.json). Run "node <kit>/scripts/kit.mjs install user" with CLAUDE_CONFIG_DIR set to that folder.`);
		return;
	}
	const lib = installed || await import(pathToFileURL(path.join(kit, 'scripts', 'kit.mjs')).href);
	const runtimeRoot = path.join(HOME, 'kit-tools', 'runtime');
	if (!kit || !fs.existsSync(path.join(kit, 'VERSION'))) {
		kit = installed && fs.existsSync(path.join(runtimeRoot, 'VERSION')) ? runtimeRoot : (kit || path.join(HOME, 'kit-tools'));
	}
	// Claude Code passes the hook input on stdin; for SessionStart, source is startup, resume, clear or compact.
	const ctx = { kit, home: HOME, projectDir: PROJECT, source: INPUT.source, session: INPUT.session_id };
	if (MODE === 'session-start') {
		const text = lib.sessionStartReport(ctx);
		const combined = [text, ...sessionStartNotices(kit, PROJECT)].filter(Boolean).join('\n');
		if (combined) emit(combined);
	} else if (MODE === 'prompt') {
		// K191: the closeout cue rides the same message; a kit too old to have it says nothing.
		const prompt = String(INPUT.prompt || '');
		// A cue that cannot be recorded (git's folder read-only, say) is dropped alone; the rest of the reply still goes.
		let cue = '';
		try { cue = typeof lib.closeoutCue === 'function' ? lib.closeoutCue({ ...ctx, prompt }) : ''; } catch { cue = ''; }
		// K192: the rule a message names, in the rule's own words.
		const rules = typeof lib.ruleCues === 'function' ? lib.ruleCues({ kit, prompt }) : '';
		// U6: the banner comes from the kit's small scripts/kit-prompt.mjs when it has one, else from kit.mjs itself.
		let banner;
		const promptFile = path.join(kit, 'scripts', 'kit-prompt.mjs');
		if (!(installed && typeof lib.promptCheckReport === 'function') && fs.existsSync(promptFile)) {
			const mod = await import(pathToFileURL(promptFile).href);
			const report = typeof mod.promptCheckReport === 'function' ? mod.promptCheckReport : mod.default;
			banner = report(ctx);
		} else banner = lib.promptCheckReport(ctx);
		const text = [banner, cue, rules].filter(Boolean).join('\n');
		if (text) emit(text);
	} else if (MODE === 'pre-compact') {
		emit(`${packet}\n${lib.preCompactReport(ctx)}`);
	}
}

main().catch((e) => { if (MODE !== 'prompt') emit(`Methodology kit hook skipped: ${e.message}`); }).finally(() => { process.exitCode = 0; });
