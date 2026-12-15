// The checker's clean-tree stop (rule:agent-role-table): a checker never changes files, but it can run commands.
// On its first command (PreToolUse) this hook records the state of every worktree of the repo; when the checker
// stops (Stop, run as SubagentStop for an agent), it compares. A difference blocks the stop once (exit 2) and tells
// the checker to report what changed, so a probe that wrote a file never goes unnoticed. It never asks for a
// restore: in a parallel batch another builder may be working in one of those worktrees.
const fs = require('fs');
const os = require('os');
const path = require('path');
// Loaded inside the try at the bottom (K375 S1F3): a load crash answers by the tier, not as a bare exit 1.
let safeSpawn = null;

// K375 (U10): a crash in this hook obeys its tier. hook-error.cjs decides (a deny under high, which a stop blocks too); with
// the helper missing the call is refused and one row is written, found with fs reads only (no child process). `where` is
// the call's cwd, set once the input is read; the process cwd stands in for an unread input.
const HOOK = 'clean-tree';
let where = process.cwd();
// A stop that is already a retry (stop_hook_active) lets the stop through even when this hook crashes (K375 S1F5): the row
// is still written, and a second block on every retry would trap the agent.
let stopRetry = false;

// The git common dir of `where`, from fs reads only: a folder's .git is the common dir; a "gitdir:" file names a worktree's
// folder, whose commondir file names the common one. Null when `where` is in no repo.
function commonDirFs(from) {
	let dir = path.resolve(String(from));
	for (;;) {
		const dotGit = path.join(dir, '.git');
		if (fs.existsSync(dotGit)) {
			if (fs.statSync(dotGit).isDirectory()) return dotGit;
			const m = /^gitdir:\s*(.+)$/m.exec(fs.readFileSync(dotGit, 'utf8'));
			if (!m) return null;
			const gitdir = path.resolve(dir, m[1].trim());
			try { return path.resolve(gitdir, fs.readFileSync(path.join(gitdir, 'commondir'), 'utf8').trim()); } catch { return gitdir; }
		}
		const up = path.dirname(dir);
		if (up === dir) return null;
		dir = up;
	}
}

// The refusal for stderr when this hook's crash is a deny, or null when its tier lets the call through.
function failed(error) {
	let helper = null;
	try { helper = require('./hook-error.cjs'); } catch { helper = null; }
	if (helper) {
		const answer = helper.onError(HOOK, error, where);
		return answer ? answer.hookSpecificOutput.permissionDecisionReason : null;
	}
	try {
		const dir = commonDirFs(where);
		if (dir) fs.appendFileSync(path.join(dir, 'kit-guard-open.log'), `${JSON.stringify({ kind: 'hook-error', id: 'hook-error', hook: `${HOOK}.cjs`, error: `hook-error.cjs is missing: ${String((error && error.message) || error).split('\n')[0]}`, at: new Date().toISOString() })}\n`);
	} catch { /* the refusal stands without its row */ }
	return 'hook error: lead review: hook-error.cjs is missing';
}

// A worktree's state: the file list plus a hash of every change's content, so a second edit to a file that was
// already changed still shows. Ignored files are left out: the unit tests a checker may run write caches there,
// and hashing node_modules on every command is too slow. A guard against accidents, not against a checker set on
// hiding its tracks: it fails open on a git error, and a checker that never ran a command (so no snapshot exists)
// cannot have changed a file, since its role has no Edit or Write.
function status(cwd) {
	// git from node's own folder, never the worktree (build 23).
	const git = (...a) => safeSpawn.gitRead(cwd, a, { encoding: 'buffer', maxBuffer: 256 * 1024 * 1024 });
	const list = git('status', '--porcelain');
	if (list.status !== 0) return null;
	const hash = require('crypto').createHash('sha256').update(git('diff', 'HEAD', '--binary').stdout || '');
	const others = git('ls-files', '-o', '--exclude-standard', '-z').stdout.toString().split('\0').filter(Boolean);
	for (const f of others.sort()) {
		try { hash.update(f).update(fs.readFileSync(path.join(cwd, f))); } catch { hash.update(f); }
	}
	return `${list.stdout.toString().trim()}\n#${hash.digest('hex')}`;
}

// Resolve an optional target worktree for scoped checking (explicit input/env or active lane binding).
function resolveTargetWorktree(input, cwd) {
	const explicit = input.target_worktree || input.targetWorktree || process.env.KIT_TARGET_WORKTREE || '';
	if (typeof explicit === 'string' && explicit.trim()) return path.resolve(cwd, explicit.trim());
	if (input.lane) {
		const common = commonDirFs(cwd);
		if (common) {
			try {
				const st = fs.lstatSync(path.join(common, 'kit-lane-state.json'));
				if (st.isFile() && !st.isSymbolicLink() && st.size <= 16384) {
					const doc = JSON.parse(fs.readFileSync(path.join(common, 'kit-lane-state.json'), 'utf8'));
					const wt = doc && doc.lanes && doc.lanes[input.lane] && doc.lanes[input.lane].worktree;
					if (typeof wt === 'string' && wt.trim()) return path.resolve(wt.trim());
				}
			} catch { /* fallback to all worktrees */ }
		}
	}
	return null;
}

function normPath(p) {
	try {
		const real = fs.realpathSync.native(path.resolve(p));
		return process.platform === 'win32' ? real.toLowerCase() : real;
	} catch {
		const res = path.resolve(p);
		return process.platform === 'win32' ? res.toLowerCase() : res;
	}
}

// Every worktree of the repo, or only the target worktree when target-WT scoping is active.
function trees(cwd, targetWt = null) {
	const wt = safeSpawn.gitRead(cwd, ['worktree', 'list', '--porcelain'], { encoding: 'utf8' });
	let list = wt.status === 0 ? [...wt.stdout.matchAll(/^worktree (.+)$/gm)].map((m) => m[1].trim()) : [cwd];
	if (targetWt) {
		const want = normPath(targetWt);
		const matched = list.filter((t) => normPath(t) === want);
		list = matched.length ? matched : [targetWt];
	}
	const out = {};
	for (const t of list) {
		const s = fs.existsSync(t) ? status(t) : '';
		if (s === null) return null;
		out[t] = s;
	}
	return out;
}

function main(input) {
	const cwd = input.cwd || process.cwd();
	const targetWt = resolveTargetWorktree(input, cwd);
	// Keyed by agent too: checkers started by one session share its session_id.
	const key = `${input.session_id || 'none'}-${input.agent_id || 'main'}`.replace(/[^\w-]/g, '');
	const snap = path.join(os.tmpdir(), `kit-clean-tree-${key}.json`);
	if (input.hook_event_name === 'PreToolUse') {
		if (fs.existsSync(snap)) return 0;
		const now = trees(cwd, targetWt);
		if (now) fs.writeFileSync(snap, JSON.stringify(now));
		return 0;
	}
	if (!fs.existsSync(snap)) return 0;
	const before = JSON.parse(fs.readFileSync(snap, 'utf8'));
	fs.rmSync(snap, { force: true });
	// The second stop attempt: the checker was already told, so it may finish.
	if (input.stop_hook_active) return 0;
	const now = trees(cwd, targetWt);
	if (!now) return 0;
	const changed = Object.keys({ ...before, ...now }).filter((t) => before[t] !== now[t]);
	if (!changed.length) return 0;
	// Only the status lines that are new since the snapshot: earlier uncommitted work is not the checker's.
	const lines = (s) => (s || '').split('\n#')[0].split('\n').filter(Boolean);
	const detail = changed.map((t) => {
		if (!(t in now)) return `${t}\n  (worktree removed)`;
		const added = lines(now[t]).filter((l) => !lines(before[t]).includes(l));
		return `${t}\n  ${added.length ? added.join('\n  ') : '(a file that was already changed changed again)'}`;
	}).join('\n');
	process.stderr.write(`Files changed in these worktrees while you ran:\n${detail}\nA checker never changes files. Do not restore or delete anything: another agent may be working there. Report each change as a finding - name the worktree, and say whether your own command made it - then finish.\n`);
	return 2;
}

// A crash obeys the tier: under high a deny is exit 2 with its reason on stderr, a stop blocked once as the check does.
try {
	// K476: the input and the retry flag are read before the spawn helper loads, so a load crash on a retry still lets it go.
	const input = JSON.parse(fs.readFileSync(0, 'utf8') || '{}');
	where = input.cwd || where;
	stopRetry = input.hook_event_name !== 'PreToolUse' && input.stop_hook_active === true;
	safeSpawn = require('./safe-spawn.cjs');
	process.exitCode = main(input);
} catch (error) {
	const reason = failed(error);
	if (reason && !stopRetry) {
		process.stderr.write(`${reason}\n`);
		process.exitCode = 2;
	} else {
		process.exitCode = 0;
	}
}
