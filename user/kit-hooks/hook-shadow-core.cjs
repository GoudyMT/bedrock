'use strict';
// Shared shadow-write and crash-handling helpers for user/kit-hooks/*.cjs.
const fs = require('fs');
const path = require('path');

function shadowCanon(v) {
	if (v === null || typeof v === 'boolean' || typeof v === 'string') return JSON.stringify(v);
	if (typeof v === 'number') return Number.isFinite(v) ? JSON.stringify(v) : 'null';
	if (Array.isArray(v)) return `[${v.map(shadowCanon).join(',')}]`;
	if (v && typeof v === 'object') {
		return `{${Object.keys(v).sort().filter((k) => v[k] !== undefined).map((k) => `${JSON.stringify(k)}:${shadowCanon(v[k])}`).join(',')}}`;
	}
	return 'null';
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

// The git common dir of `from`, from fs reads only: a folder's .git is the common dir; a "gitdir:" file names a worktree's
// folder, whose commondir file names the common one. Null when `from` is in no repo.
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

// The refusal for stderr when a hook's crash is a deny, or null when its tier lets the call through.
function failedHook(hook, error, where) {
	let helper = null;
	try { helper = require('./hook-error.cjs'); } catch { helper = null; }
	if (helper) {
		const answer = helper.onError(hook, error, where);
		return answer ? answer.hookSpecificOutput.permissionDecisionReason : null;
	}
	try {
		const dir = commonDirFs(where);
		if (dir) fs.appendFileSync(path.join(dir, 'kit-guard-open.log'), `${JSON.stringify({ kind: 'hook-error', id: 'hook-error', hook: `${hook}.cjs`, error: `hook-error.cjs is missing: ${String((error && error.message) || error).split('\n')[0]}`, at: new Date().toISOString() })}\n`);
	} catch { /* the refusal stands without its row */ }
	return 'hook error: lead review: hook-error.cjs is missing';
}

module.exports = {
	shadowCanon,
	ensurePlainShadowDir,
	commonDirFs,
	failedHook,
};
