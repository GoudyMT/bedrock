#!/usr/bin/env node
'use strict';
// Build 6 U1: a PreToolUse hold on file writes. A tracked or new file whose OWN worktree sits on main is not edited by a
// tool: the work belongs on a feature branch. The target's worktree decides, not the folder the call came from, so a main
// checkout, a linked worktree and an edit across worktrees are all read the same way. A gitignored file, a file outside
// every repository and any branch but main pass. It loads alone (node builtins only): the launcher and the plugin run it
// from checked bytes.
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const WRITES = /^(Write|Edit|MultiEdit|NotebookEdit)$/;
const SHELL_TOOLS = /^(Bash|PowerShell|Monitor|mcp__terminal__run_in_terminal)$/;
let whyRuleMod = null;
function loadWhyRule() {
	if (whyRuleMod !== null) return whyRuleMod;
	whyRuleMod = require('./why-rule.cjs');
	return whyRuleMod;
}

// Normalize Windows extended-length/device prefixes and local admin shares, failing closed on unmapped network paths.
function normalizeTargetPath(raw) {
	let s = String(raw);
	const uncPrefix = /^[\\/]{2}\?[\\/]UNC[\\/](.+)$/i.exec(s);
	if (uncPrefix) s = `\\\\${uncPrefix[1]}`;
	const devDrive = /^[\\/]{2}[.?][\\/]([A-Za-z]:(?:[\\/].*)?)$/.exec(s);
	if (devDrive) s = devDrive[1];
	const admin = /^[\\/]{2}([^\\/]+)[\\/]([A-Za-z])\$(?:[\\/](.*))?$/.exec(s);
	if (admin) {
		const host = admin[1].toLowerCase().replace(/\.$/, '');
		const myHost = os.hostname().toLowerCase();
		const shortHost = myHost.split('.')[0];
		if (host === 'localhost' || host === '127.0.0.1' || host === '::1' || host === '[::1]' || host === '.' || host === myHost || (shortHost && host === shortHost)) {
			s = `${admin[2].toUpperCase()}:/${admin[3] || ''}`;
		}
	}
	if (/^[\\/]{2}/.test(s)) return { unmapped: true };
	return { path: s };
}

// git started from node's own folder with the lookup off, with no variable that points it at another repo or runs one of
// the project's programs.
function git(dir, args) {
	const env = { ...process.env, NoDefaultCurrentDirectoryInExePath: '1', GIT_OPTIONAL_LOCKS: '0' };
	for (const k of Object.keys(env)) if (/^GIT_(DIR|WORK_TREE|COMMON_DIR|INDEX_FILE|NAMESPACE|CONFIG)/i.test(k)) delete env[k];
	return spawnSync('git', ['-C', dir, '-c', 'core.fsmonitor=false', ...args], {
		encoding: 'utf8', timeout: 5000, windowsHide: true, cwd: path.dirname(process.execPath), env,
	});
}

// The folder holding the nearest .git at or above dir, or null: read with fs calls, so a call outside a repo starts no git.
function worktreeTop(dir) {
	let at = dir;
	for (;;) {
		if (fs.existsSync(path.join(at, '.git'))) return at;
		const up = path.dirname(at);
		if (up === at) return null;
		at = up;
	}
}

// The file as the disk names it: a link is followed, and a file that is not there yet keeps its own name under its nearest
// real folder.
function realTarget(file) {
	const rest = [];
	let at = file;
	for (;;) {
		try {
			const resolved = fs.realpathSync.native(at);
			const norm = normalizeTargetPath(resolved);
			return path.join(norm.unmapped ? resolved : norm.path, ...rest);
		} catch { /* not there: go up */ }
		const up = path.dirname(at);
		if (up === at) return file;
		rest.unshift(path.basename(at));
		at = up;
	}
}

const deny = (reason) => ({
	hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: reason },
});

// K543: the exact records a closeout and a Step-6 run write by hand on main, and nothing else: the session log and the
// list at the project root or under project/, and a workbench result file results/v<version>-step6/RESULT.md. The match is
// on the whole path from the worktree top, exact case, so a code, guard or config file, a template, a stream or dotted
// spelling (_List.jsonl::$DATA, _List.jsonl.), a nested folder and a link that leads elsewhere all stay held.
const TRACKING_RECORD = /^(?:project\/)?(?:_Session Log\.md|_List\.jsonl)$|^results\/v\d[\w.]*-step6\/RESULT\.md$/;

function hasHardLinks(file) {
	try {
		const st = fs.lstatSync(file);
		return st.isFile() && st.nlink > 1;
	} catch { return false; }
}

function isMainWorktree(top) {
	const res = git(top, ['rev-parse', '--path-format=absolute', '--git-dir', '--git-common-dir']);
	if (res.status !== 0) return false;
	const lines = String(res.stdout || '').trim().split(/\r?\n/).filter(Boolean);
	if (lines.length < 2) return false;
	const norm = (p) => {
		const r = path.resolve(p).replace(/\\/g, '/').replace(/\/+$/, '');
		return process.platform === 'win32' ? r.toLowerCase() : r;
	};
	return norm(lines[0]) === norm(lines[1]);
}

function judge(file, isSubagent = false) {
	let dir = path.dirname(file);
	while (!fs.existsSync(dir) && path.dirname(dir) !== dir) dir = path.dirname(dir);
	const top = worktreeTop(dir);
	if (!top) return null;
	const rel = path.relative(top, file).replace(/\\/g, '/');
	if (rel === '' || rel === '..' || rel.startsWith('../') || path.isAbsolute(rel)) return null;
	if (isSubagent && isMainWorktree(top)) {
		if (!/^\.git(\/|$)/i.test(rel) && git(top, ['check-ignore', '--quiet', '--', rel]).status === 0) return null;
		return deny(`edit-on-main: subagent write to main checkout (${rel.slice(-40)}) is blocked; use a linked worktree`);
	}
	const head = git(top, ['symbolic-ref', '--quiet', '--short', 'HEAD']);
	// Status 1 is a detached HEAD; any other failure means the branch cannot be told, so the edit is held.
	if (head.status === 1) return null;
	if (head.status !== 0) return deny(`edit-on-main: cannot read the branch of ${path.basename(top)}; check: git status`);
	const branch = head.stdout.trim();
	if (branch !== 'main') return null;
	// check-ignore answers 0 only for an untracked ignored path, so a tracked file under an ignore rule stays held.
	// A hard link shares its inode with a path that may sit anywhere, so a linked record gets no exemption.
	if (TRACKING_RECORD.test(rel) && hasHardLinks(file)) return deny(`edit-on-main: ${rel.slice(-48)} has hard links; first run: git switch -c feat/<name>`);
	if (TRACKING_RECORD.test(rel)) return null;
	if (!/^\.git(\/|$)/i.test(rel) && git(top, ['check-ignore', '--quiet', '--', rel]).status === 0) return null;
	return deny(`edit-on-main: ${rel.slice(-48)} is on main; first run: git switch -c feat/<name>`);
}

function judgePath(raw, cwd, isSubagent = false) {
	const norm = normalizeTargetPath(raw);
	if (norm.unmapped) return deny('edit-on-main: cannot verify branch of network or device path; edit via local worktree path on a feature branch');
	const full = path.resolve(cwd, norm.path);
	// Both the name and what it links to are read, so a link into a main worktree is held too.
	const real = realTarget(full);
	return judge(real, isSubagent) || (real === full ? null : judge(full, isSubagent));
}

/**
 * The answer to one tool call.
 *
 * Args:
 *     input: the PreToolUse payload (tool_name, tool_input, cwd)
 *     opts: optional overrides (shellWriteTargets)
 *
 * Returns:
 *     A deny object for a write into a worktree on main, else null
 */
function check(input, opts = {}) {
	if (!input || typeof input !== 'object') return null;
	const tool = String(input.tool_name || '');
	const t = input.tool_input && typeof input.tool_input === 'object' ? input.tool_input : {};
	const cwd = typeof input.cwd === 'string' && input.cwd ? input.cwd : process.cwd();
	const isSubagent = Boolean(input.agent_id || (input.agent_type && String(input.agent_type).trim()));
	if (WRITES.test(tool)) {
		const named = t.file_path || t.notebook_path || t.path;
		if (typeof named !== 'string' || named === '') return null;
		return judgePath(named, cwd, isSubagent);
	}
	if (SHELL_TOOLS.test(tool)) {
		const command = String(t.command ?? t.CommandLine ?? '');
		if (!command.trim()) return null;
		const swt = typeof opts.shellWriteTargets === 'function' ? opts.shellWriteTargets : loadWhyRule().shellWriteTargets;
		const targets = swt(command, cwd);
		for (const w of targets.writes || []) {
			const verdict = judgePath(w, cwd, isSubagent);
			if (verdict) return verdict;
		}
		// A write target the guard cannot read could be any file, so on a main worktree it is held like a tracked edit.
		const unreadable = (targets.blind || []).length + (targets.dynamic || []).length;
		if (unreadable && judge(path.join(path.resolve(cwd), '.kit-unreadable-shell-target'), isSubagent)) {
			return deny('edit-on-main: a shell write to a target the guard cannot read is on main; first run: git switch -c feat/<name>');
		}
		return null;
	}
	return null;
}

function main() {
	let input = null;
	try { input = JSON.parse(fs.readFileSync(0, 'utf8').replace(/^\uFEFF/, '')); } catch { input = null; }
	let out;
	try {
		out = input ? check(input) : deny('edit-on-main: the hook input could not be read');
	} catch (err) {
		out = deny(`edit-on-main: hook error: ${String((err && err.message) || err).split('\n')[0].slice(0, 60)}`);
	}
	if (out) process.stdout.write(JSON.stringify(out));
}

if (require.main === module) main();

module.exports = { check };
