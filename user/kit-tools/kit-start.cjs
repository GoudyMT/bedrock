'use strict';
// Starts the kit's guard launcher for every hook call without a shell (one launcher, no shell).
// Install user wires it as one env-clearing shell line, with no "args" list (launcherWired counts only an entry with
// !h.args, so a node-with-args form that leaves NODE_OPTIONS set never counts as wired):
//   { "type": "command", "command": "NODE_OPTIONS= '<node>' '<home>/kit-tools/kit-start.cjs' '<launcher>' [mode]", "onFailure": "block" }
// The hook input is read once from stdin. The launcher runs with process.execPath from node's own folder, so a program
// planted in a project folder cannot answer for it, and with the module-loading variables removed (Windows folds the
// case of an environment name, so every spelling goes). A host that sends toolName and toolInput gets tool_name and
// tool_input handed on. Before any launch, this script and the launcher are held to the hashes the install record
// (kit-install.json "files") keeps, and the launcher must be a file with bytes in it; at SessionStart each user hook is
// hashed too. A changed or missing file blocks the call, and the block is logged in the git folder. The launcher runs
// with KIT_START_PROTOCOL=1 and answers an allow with {"kitAck":true}, which is stripped here: on an event that can
// stop a call, an empty, blank, unreadable or {} answer is no answer, and the call is denied. A launcher that cannot
// start or does not answer within its nested Try-1/Try-2 budget gets one retry inside the host ceiling, then denies.
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { spawnSync } = require('child_process');

const HOME = path.dirname(__dirname);
const LAUNCHER = process.argv[2];
const SCRUB = /^(node_options|node_path|node_repl_external_module)$/i;
// The handshake version the launcher reads: with it set, an allow is {"kitAck":true}, never silence.
const KIT_START_PROTOCOL = '1';
// The events whose answer can stop a call or a settings change: there, no ack means no guard ran.
const NEEDS_ACK = new Set(['PreToolUse', 'PreSkillShellCommand', 'PermissionRequest', 'ConfigChange']);
// Blocking CLI modes: if stdin has no hook_event_name or is not JSON, these modes still require an ack.
const BLOCKING_MODES = new Set(['', 'pre-tool', 'skill-shell', 'config-change']);
// The events that read a permission decision; the other events read continue and decision.
const PERMISSION_EVENTS = new Set(['PreToolUse', 'PreSkillShellCommand', 'PermissionRequest']);

// SPOF-12: nested Try-1 (5500/3000) + Try-2 (3000/2400) = 8500 ms inside a 10 s host (1500 ms margin).
// Smaller hosts shrink proportionally while preserving positive hostMarginMs and inner < outer invariants.
// All timeout environment variables are ignored so a session cannot stretch or starve the guard budget.
function budgetsFor(hostMs = 10000) {
	const raw = hostMs === undefined || hostMs === null ? 10000 : Number(hostMs);
	const h = Number.isFinite(raw) && raw > 0 ? Math.floor(raw) : 10000;
	if (h >= 10000) {
		return {
			hostMs: h,
			totalMs: 8500,
			hostMarginMs: h - 8500,
			try1: { outerMs: 5500, innerMs: 3000 },
			try2: { outerMs: 3000, innerMs: 2400 },
		};
	}
	const scale = h / 10000;
	const hostMarginMs = Math.max(1, Math.min(Math.max(1, Math.floor(h * 0.15)), Math.max(100, Math.round(1500 * scale))));
	const totalMs = Math.max(4, h - hostMarginMs);
	const try1Outer = Math.max(2, Math.floor(totalMs * (5500 / 8500)));
	const try2Outer = Math.max(2, Math.min(try1Outer, totalMs - try1Outer));
	const try1Inner = Math.max(1, Math.min(try1Outer - 1, Math.floor(try1Outer * (3000 / 5500))));
	const try2Inner = Math.max(1, Math.min(try2Outer - 1, try1Inner, Math.floor(try2Outer * (2400 / 3000))));
	return {
		hostMs: h,
		totalMs,
		hostMarginMs,
		try1: { outerMs: try1Outer, innerMs: try1Inner },
		try2: { outerMs: try2Outer, innerMs: try2Inner },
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

function readStdin() {
	try { return fs.readFileSync(0, 'utf8'); } catch { return ''; }
}

// The git common folder of a folder, read from the files alone (no git program is started).
function commonDir(start) {
	let dir = path.resolve(String(start || process.cwd()));
	for (let i = 0; i < 64; i += 1) {
		const dot = path.join(dir, '.git');
		let st = null;
		try { st = fs.statSync(dot); } catch { /* none here */ }
		if (st && st.isDirectory()) return dot;
		if (st && st.isFile()) {
			try {
				const m = /^gitdir:\s*(.+)$/m.exec(fs.readFileSync(dot, 'utf8'));
				if (!m) return null;
				const gd = path.resolve(dir, m[1].trim());
				try { return path.resolve(gd, fs.readFileSync(path.join(gd, 'commondir'), 'utf8').trim()); } catch { return gd; }
			} catch { return null; }
		}
		const up = path.dirname(dir);
		if (up === dir) return null;
		dir = up;
	}
	return null;
}

const sha = (b) => crypto.createHash('sha256').update(b).digest('hex');

// Why the user hooks cannot be trusted, or '': an install record that is missing, unreadable, unparsable or lists no
// kit-hooks file fails closed; so does a hook that no longer matches it (a missing one counts), named.
// tampered marks a hook whose hash moved: no opt-out ever waives that, as the hook guards every project on the machine.
function hookProblem() {
	let files = null;
	try { files = JSON.parse(fs.readFileSync(path.join(HOME, 'kit-install.json'), 'utf8')).files; } catch { /* below */ }
	const keys = files && typeof files === 'object' ? Object.keys(files).filter((k) => k.startsWith('kit-hooks/')) : [];
	if (!keys.length) return { cause: 'install record missing or unreadable', tampered: false };
	const bad = [];
	for (const key of keys) {
		let now = null;
		try { now = sha(fs.readFileSync(path.join(HOME, key))); } catch { /* gone */ }
		if (now !== files[key]) bad.push(key.slice('kit-hooks/'.length));
	}
	return bad.length ? { cause: `the protected file ${bad.join(', ')} in the Claude folder no longer matches what install wrote`, tampered: true } : { cause: '', tampered: false };
}

// The child's PATH: fixed system folders, node's own folder and Git for Windows' cmd folder when present, never the
// session's PATH, so a planted program cannot answer for the launcher.
function safePath() {
	const dirs = [path.dirname(process.execPath)];
	if (process.platform === 'win32') {
		// Fixed folders, not SystemRoot, windir or ProgramFiles: those are environment values a session can point at a
		// planted folder, and a pinned PATH must not take its folders from the environment it exists to ignore.
		dirs.push('C:\\Windows\\System32', 'C:\\Windows');
		const git = 'C:\\Program Files\\Git\\cmd';
		if (fs.existsSync(path.join(git, 'git.exe'))) dirs.push(git);
	} else {
		dirs.push('/usr/bin', '/bin', '/usr/local/bin', '/opt/homebrew/bin');
	}
	// The git folder install user recorded (Scoop, Winget, Nix, Linuxbrew): only an absolute one that holds git.
	try {
		const gitDir = JSON.parse(fs.readFileSync(path.join(HOME, 'kit-install.json'), 'utf8')).gitDir;
		if (typeof gitDir === 'string' && path.isAbsolute(gitDir) && fs.statSync(path.join(gitDir, process.platform === 'win32' ? 'git.exe' : 'git')).isFile()) dirs.push(gitDir);
	} catch { /* none recorded, or no git there */ }
	return dirs.join(path.delimiter);
}

// Whether the call's project opted out of the kit with .kit/no-kit: looked for from its folder up to its git root and
// never past it. A folder in no repo has no root to stop at, so a marker in a parent (the home folder, a drive root)
// never counts.
function optedOut(start) {
	const dirs = [];
	let dir = path.resolve(String(start || process.cwd()));
	for (let i = 0; i < 64; i += 1) {
		dirs.push(dir);
		if (fs.existsSync(path.join(dir, '.git'))) return dirs.some((d) => fs.existsSync(path.join(d, '.kit', 'no-kit')));
		const up = path.dirname(dir);
		if (up === dir) return false;
		dir = up;
	}
	return false;
}

function normalize(input) {
	if (!input || typeof input !== 'object') return input;
	const out = { ...input };
	if (out.cwd === undefined || out.cwd === null || out.cwd === '') out.cwd = process.cwd();
	if (out.tool_name === undefined && out.toolName !== undefined) out.tool_name = out.toolName;
	if (out.tool_input === undefined && out.toolInput !== undefined) out.tool_input = out.toolInput;
	return out;
}

// The git folder of the call's project gets one line per block, so a hold is never silent.
function logBlock(cwd, cause) {
	try {
		const dir = commonDir(cwd);
		if (dir) fs.appendFileSync(path.join(dir, 'kit-guard-open.log'), `${JSON.stringify({ at: new Date().toISOString(), hook: 'kit-start', cause })}\n`);
	} catch { /* the open log failed: the block still stands */ }
}

// Why the launcher cannot be trusted, or '': it must be a plain file with bytes in it, under this Claude folder, and
// it and this script must still hash to what the install record holds.
function launcherProblem() {
	if (!LAUNCHER) return 'the kit guard launcher is missing (no launcher was named)';
	let st = null;
	try { st = fs.statSync(LAUNCHER); } catch { /* below */ }
	if (!st || !st.isFile() || st.size <= 0) return `the kit guard launcher ${path.basename(String(LAUNCHER))} is missing or not a file with bytes in it`;
	let files = null;
	try { files = JSON.parse(fs.readFileSync(path.join(HOME, 'kit-install.json'), 'utf8')).files; } catch { /* below */ }
	if (!files || typeof files !== 'object') return 'the install record is missing or unreadable, so the kit guard launcher could not be checked';
	const rel = path.relative(HOME, path.resolve(LAUNCHER)).split(path.sep).join('/');
	if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) return `the kit guard launcher ${path.basename(String(LAUNCHER))} is outside the Claude folder the install record covers`;
	const checks = [['kit-tools/kit-start.cjs', __filename, 'the kit guard start script kit-start.cjs'], [rel, path.resolve(LAUNCHER), `the kit guard launcher ${rel}`]];
	for (const [key, file, what] of checks) {
		const want = files[key];
		if (typeof want !== 'string') return `${what} has no install record`;
		let now = null;
		try { now = sha(fs.readFileSync(file)); } catch { /* gone */ }
		if (now !== want) return `${what} no longer matches what install wrote (changed or tampered)`;
	}
	return '';
}

// R7.2: the miss count kept beside the guard records: a good start sets it to
// 0, a launcher that failed twice adds one. A link is never written through.
function countStart(ok) {
	const dir = path.join(HOME, 'kit-guard');
	const file = path.join(dir, 'start-fails');
	try {
		if (fs.existsSync(dir) && fs.lstatSync(dir).isSymbolicLink()) return;
		const st = fs.lstatSync(file, { throwIfNoEntry: false });
		if (st && !st.isFile()) return;
		const n = ok ? 0 : (parseInt(st ? fs.readFileSync(file, 'utf8') : '0', 10) || 0) + 1;
		fs.mkdirSync(dir, { recursive: true });
		fs.writeFileSync(file, String(n));
	} catch { /* the count is only a hint */ }
}

// One answer per event, in the shape that event reads: a permission decision where the host asks for one, a block
// where it reads continue/decision. An event no one named (input that could not be read) is answered as a tool call.
function deny(event, cause) {
	const next = 'Stop retrying and ask the owner to run kit.mjs status in the kit folder, then kit.mjs install user from the release copy.';
	const reason = `Held: ${cause}, so no guard could check this call. ${next}`;
	if (!event || PERMISSION_EVENTS.has(event)) {
		process.stdout.write(JSON.stringify({ hookSpecificOutput: { hookEventName: event || 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: reason } }));
		return;
	}
	process.stdout.write(JSON.stringify({ continue: false, stopReason: reason, decision: 'block', reason }));
}

// The launcher's answer on an event that needs the ack: '' for a bare ack, the answer without the ack otherwise, or
// null when it is no answer (empty, blank, not JSON, not an object, or {}).
function acked(stdout) {
	const text = String(stdout || '').trim();
	if (!text) return null;
	let o = null;
	try { o = JSON.parse(text); } catch { return null; }
	if (!o || typeof o !== 'object' || Array.isArray(o) || !Object.keys(o).length) return null;
	if (o.kitAck === true) {
		const rest = { ...o };
		delete rest.kitAck;
		return Object.keys(rest).length ? JSON.stringify(rest) : '';
	}
	return Object.hasOwn(o, 'kitAck') ? null : text;
}

function main() {
	const raw = readStdin();
	let input = null;
	try { input = JSON.parse(raw); } catch { /* the launcher answers for input it cannot read */ }
	const event = input && typeof input === 'object' ? input.hook_event_name : null;
	const cwd = input && typeof input === 'object' ? input.cwd : null;
	const mode = process.argv[3] || '';
	const denyEvent = event || (mode === 'config-change' ? 'ConfigChange' : mode === 'skill-shell' ? 'PreSkillShellCommand' : null);
	const bad = launcherProblem();
	if (bad) { logBlock(cwd, bad); deny(denyEvent, bad); return; }
	if (event === 'SessionStart') {
		const { cause, tampered } = hookProblem();
		if (cause) {
			logBlock(cwd, cause);
			// A folder that opted out is not locked at start for a missing record; its calls still go through the checked
			// launcher. A tampered hook is locked everywhere.
			if (tampered || !optedOut(cwd)) {
				const reason = `Blocked: ${cause}. Ask the owner to run kit.mjs install user from the release copy.`;
				process.stdout.write(JSON.stringify({ continue: false, stopReason: reason, decision: 'block', reason }));
				return;
			}
		}
	}
	const body = input && typeof input === 'object' ? JSON.stringify(normalize(input)) : raw;
	const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !SCRUB.test(k) && !/^path$/i.test(k) && !/^kit_start_protocol$/i.test(k)));
	env[process.platform === 'win32' ? 'Path' : 'PATH'] = safePath();
	env.KIT_START_PROTOCOL = KIT_START_PROTOCOL;
	// The launcher gets the mode after its own path (session-start, config-change, pre-tool, skill-shell).
	const argv = [LAUNCHER, ...process.argv.slice(3)];
	let budget = budgetsFor();
	if (hasInversion(budget)) {
		budget = { hostMs: 10000, totalMs: 8500, hostMarginMs: 1500, try1: { outerMs: 5500, innerMs: 3000 }, try2: { outerMs: 3000, innerMs: 2400 } };
	}
	const run = (node = process.execPath, timeout = budget.try1.outerMs) => spawnSync(node, argv, { input: body, encoding: 'utf8', env, cwd: path.dirname(process.execPath), windowsHide: true, timeout });
	const startedAt = Date.now();
	let r = run(process.execPath, budget.try1.outerMs);
	if (r.error && r.error.code === 'ENOENT') {
		// This node went away under us: a checked stand-in, found by the launcher just held to the install record.
		let other = null;
		try { other = require(path.resolve(LAUNCHER)).resolveNode({ recorded: null }); } catch { /* none */ }
		const left = budget.totalMs - (Date.now() - startedAt);
		if (other && left >= 200) r = run(other, Math.min(budget.try2.outerMs, left));
	} else if (r.status !== 0) {
		const left = budget.totalMs - (Date.now() - startedAt);
		if (left >= 200) r = run(process.execPath, Math.min(budget.try2.outerMs, left));
	}
	const needsAck = NEEDS_ACK.has(event) || (!event && BLOCKING_MODES.has(mode));
	if (r.status === 0) {
		if (!needsAck) { countStart(true); process.stdout.write(r.stdout || ''); return; }
		const answer = acked(r.stdout);
		if (answer === null) {
			const cause = 'the kit guard launcher gave no answer it acknowledged (empty, unreadable or {})';
			countStart(false);
			logBlock(cwd, cause);
			deny(denyEvent, cause);
			return;
		}
		countStart(true);
		process.stdout.write(answer);
		return;
	}
	const cause = r.error && r.error.code === 'ETIMEDOUT' ? `the kit guard launcher did not answer within 4 seconds, twice (${budget.totalMs} ms nested budget: ${budget.try1.outerMs} ms / ${budget.try2.outerMs} ms)`
		: r.error ? 'node could not be started for the kit guard launcher (missing or not runnable)'
		: `the kit guard launcher stopped with exit ${r.status}, twice`;
	countStart(false);
	logBlock(cwd, cause);
	deny(denyEvent, cause);
}

module.exports = { budgetsFor, hasInversion };

if (require.main === module) {
	try { main(); } catch (e) {
		const msg = `the kit guard start script failed (${String((e && e.message) || e)})`;
		const mode = process.argv[3] || '';
		const ev = mode === 'config-change' ? 'ConfigChange' : mode === 'skill-shell' ? 'PreSkillShellCommand' : null;
		logBlock(null, msg);
		deny(ev, msg);
	}
	process.exitCode = 0;
}
