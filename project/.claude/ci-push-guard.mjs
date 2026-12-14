#!/usr/bin/env node
// The CI push guard (U6, Speed & Flow 2.2.0): a push onto an open PR (ready or draft) whose checks are still running on
// the remote head restarts them, so it waits for the matrix to end. Only the live gh answer can block: the local state
// file never does (it may be stale or provisional), and with gh unreachable the push goes with a warning.
//
// Usage (from the pre-push hook, with its ref lines on stdin):
//   node .claude/ci-push-guard.mjs <remote> <url> [--mode shadow]
// Exit 0 the push may go, 1 held.
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { isMain } from './cli.mjs';

const ZERO = /^0+$/;
const SHA = /^[0-9a-f]{40,64}$/i;
const HEADS = 'refs/heads/';
const AI_MARKERS = ['AI_AGENT', 'CLAUDECODE', 'ANTIGRAVITY_AGENT', 'CLAUDE_CODE_SESSION_ID', 'ANTIGRAVITY_CONVERSATION_ID', 'GROK_SESSION_ID'];
const GITHUB_HOSTS = new Set(['github.com', 'ssh.github.com']);
const SLUG_RE = /^([A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?\/[A-Za-z0-9._-]+?)(?:\.git)?\/?$/;
const AUTH_CONFIG_ERR = /\b(auth|login|logged in|token|credential|config|unauthorized|forbidden|401|403|gh_token|gh_host|gh_config_dir)\b/i;

/**
 * Normalize a GitHub remote URL (HTTPS, SSH, or SCP-like) to "owner/repo", or null for non-GitHub URLs.
 * Handles uppercase hosts, optional userinfo, standard ports (:443 for https/ssh, :22 for ssh), and ssh.github.com.
 */
export function githubRepoOf(url) {
	const raw = String(url || '').trim();
	if (!raw) return null;
	const scp = /^(?:[^@/\s]+@)?([A-Za-z0-9.-]+):([^/\s][^?\s#]*)$/.exec(raw);
	if (scp && !raw.includes('://')) {
		const host = scp[1].toLowerCase().replace(/\.$/, '');
		if (!GITHUB_HOSTS.has(host)) return null;
		const m = SLUG_RE.exec(scp[2]);
		return m && !['.', '..'].includes(m[1].split('/')[1]) ? m[1] : null;
	}
	let parsedUrl;
	try {
		parsedUrl = new URL(raw);
	} catch {
		return null;
	}
	const proto = parsedUrl.protocol.toLowerCase();
	if (proto !== 'https:' && proto !== 'ssh:') return null;
	const host = parsedUrl.hostname.toLowerCase().replace(/\.$/, '');
	if (!GITHUB_HOSTS.has(host)) return null;
	const port = parsedUrl.port;
	if (proto === 'https:' && port && port !== '443') return null;
	if (proto === 'ssh:' && port && port !== '22' && port !== '443') return null;
	const pathname = parsedUrl.pathname.replace(/^\/+/, '');
	const m = SLUG_RE.exec(pathname);
	return m && !['.', '..'].includes(m[1].split('/')[1]) ? m[1] : null;
}

const parsed = (r) => {
	try {
		const list = r && r.status === 0 ? JSON.parse(r.stdout) : null;
		return Array.isArray(list) ? list : null;
	} catch {
		return null;
	}
};

/**
 * Judge one push.
 *
 * Args:
 *     opts: { refUpdates: [{ lref, lsha, rref, rsha }], gh(args) -> { status, stdout, stderr }, localState, env, isTTY,
 *             mode ('shadow' warns and never holds) }
 *
 * Returns:
 *     { allow, warn, ghCalls, agentBypassBlocked, reason }
 */
export function evaluatePushGuard({ refUpdates = [], gh, localState = null, env = {}, isTTY = false, mode } = {}) {
	let ghCalls = 0;
	const out = (allow, warn = false, reason = '', agentBypassBlocked = false) => ({ allow, warn, ghCalls, agentBypassBlocked, reason });
	const call = (args) => {
		ghCalls++;
		try {
			return gh(args);
		} catch {
			return { status: 1, stdout: '', stderr: '' };
		}
	};

	const isAiShell = AI_MARKERS.some((k) => env[k]);
	const hasGhOverride = Boolean(env.GH_TOKEN || env.GH_HOST || env.GH_CONFIG_DIR);
	if (env.KIT_OWNER_PUSH === '1') {
		if (isAiShell) return out(false, false, 'KIT_OWNER_PUSH is the owner\'s own, from their own terminal; this shell is an AI\'s', true);
		if (isTTY) return out(true, false, 'owner push from their own terminal');
	}

	// Only an update of an existing branch can restart a running matrix: a new branch, a delete and a tag cannot.
	const updates = refUpdates.filter((u) => u && String(u.rref).startsWith(HEADS) && SHA.test(u.lsha) && SHA.test(u.rsha) && !ZERO.test(u.lsha) && !ZERO.test(u.rsha));
	let warning = '';
	let held = '';
	for (const u of updates) {
		const branch = u.rref.slice(HEADS.length);
		// A name that reads as an option never reaches gh.
		if (branch.startsWith('-')) return out(false, false, `the branch name ${branch} starts with "-"`);
		if (localState && localState.hasPr === false && (!localState.branch || localState.branch === branch)) continue;
		const prRes = call(['pr', 'list', `--head=${branch}`, '--state', 'open', '--json', 'number,state,isDraft,headRefName']);
		const prs = parsed(prRes);
		if (!prs) {
			if (isAiShell && (hasGhOverride || AUTH_CONFIG_ERR.test(String(prRes?.stderr || '')))) {
				return out(false, false, `gh failed auth/config in an AI shell while checking ${branch}`);
			}
			warning = `gh could not be asked about ${branch}, so its running checks are unknown`;
			continue;
		}
		const pr = prs.find((p) => p && p.state === 'OPEN' && (!p.headRefName || p.headRefName === branch));
		if (!pr) continue;
		const runRes = call(['run', 'list', '--commit', u.rsha, '--limit', '100', '--json', 'databaseId,status,conclusion']);
		const runs = parsed(runRes);
		if (!runs) {
			if (isAiShell && (hasGhOverride || AUTH_CONFIG_ERR.test(String(runRes?.stderr || '')))) {
				return out(false, false, `gh failed auth/config in an AI shell while checking PR ${pr.number}`);
			}
			warning = `gh could not list the runs of PR ${pr.number}, so its running checks are unknown`;
			continue;
		}
		const open = runs.filter((r) => r && r.status !== 'completed').length;
		if (open) held = `PR ${pr.number}: ${open} CI run(s) still running on ${u.rsha.slice(0, 12)}; wait for them to end (node .claude/ci-wait.mjs ${u.rsha}), then push`;
	}
	if (held) return mode === 'shadow' ? out(true, true, `shadow: ${held}`) : out(false, false, held);
	return out(true, Boolean(warning), warning);
}

/** The ref lines git gives a pre-push hook. */
const refLines = (text) => String(text).split('\n').map((l) => l.trim().split(/\s+/)).filter((p) => p.length === 4).map(([lref, lsha, rref, rsha]) => ({ lref, lsha, rref, rsha }));

function main(argv) {
	const args = argv.filter((a, i) => a !== '--mode' && argv[i - 1] !== '--mode');
	const at = argv.indexOf('--mode');
	const mode = at >= 0 ? argv[at + 1] : undefined;
	const slug = githubRepoOf(args[1]);
	// Only a GitHub push has checks gh can read.
	if (!slug) return 0;
	const refUpdates = refLines(fs.readFileSync(0, 'utf8'));
	// Strip untrusted gh auth/host/config overrides so an AI shell cannot redirect or break gh.
	const ghEnv = { ...process.env };
	for (const k of ['GH_TOKEN', 'GITHUB_TOKEN', 'GH_ENTERPRISE_TOKEN', 'GH_HOST', 'GH_CONFIG_DIR']) delete ghEnv[k];
	// gh starts from node's own folder, so a gh.exe planted in the project is not the one found first on Windows.
	const gh = (a) => spawnSync('gh', [...a, '-R', slug], { cwd: path.dirname(process.execPath), env: ghEnv, encoding: 'utf8', timeout: 20000, maxBuffer: 8 * 1024 * 1024 });
	const res = evaluatePushGuard({ refUpdates, gh, env: process.env, isTTY: Boolean(process.stderr.isTTY || process.stdout.isTTY), mode });
	if (!res.allow) {
		process.stderr.write(`Push blocked: ${res.reason}.\n`);
		return 1;
	}
	if (res.warn) process.stderr.write(`ci-push-guard warning: ${res.reason}.\n`);
	return 0;
}

if (isMain(import.meta.url, process.argv[1])) process.exitCode = main(process.argv.slice(2));
