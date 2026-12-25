#!/usr/bin/env node
// The CI push guard (U6, Speed & Flow 2.2.0): a push onto an open PR (ready or draft) whose checks are still running on
// the remote head restarts them, so it waits for the matrix to end. Only the live gh answer can block: the local state
// file never does (it may be stale or provisional), and with gh unreachable the push goes with a warning.
//
// Usage (from the pre-push hook, with its ref lines on stdin):
//   node .claude/ci-push-guard.mjs <remote> <url> [--mode shadow]
// Exit 0 the push may go, 1 held.
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { isMain } from './cli.mjs';

const ZERO = /^0+$/;
const SHA = /^[0-9a-f]{40,64}$/i;
const HEADS = 'refs/heads/';
// #214 U7: this list is the core floor. agent-markers.json (toolMarkers + sessionMarkers, never ciMarkers) can only add to
// it. A registry that is a link, not a plain file, unreadable or not valid JSON fails closed (the push is held); an absent
// one (a lone copy of this file) leaves the floor.
const AI_MARKERS_FLOOR = ['AI_AGENT', 'CLAUDECODE', 'ANTIGRAVITY_AGENT', 'CLAUDE_CODE_SESSION_ID', 'ANTIGRAVITY_CONVERSATION_ID', 'GROK_SESSION_ID'];
const HERE = path.dirname(fileURLToPath(import.meta.url));
function aiMarkerNames() {
	const fail = (file, why) => new Error(`agent-markers.json cannot be trusted (${why}): ${file}`);
	const near = path.join(HERE, 'agent-markers.json');
	const repoRoot = path.resolve(HERE, '..', '..');
	const candidates = fs.existsSync(path.join(repoRoot, 'scripts', 'kit.mjs')) ? [near, path.join(repoRoot, 'user', 'kit-tools', 'agent-markers.json')] : [near];
	for (const file of candidates) {
		let st;
		try { st = fs.lstatSync(file); } catch (e) { if (e && e.code === 'ENOENT') continue; throw fail(file, `stat ${e && e.code}`); }
		if (st.isSymbolicLink() || !st.isFile()) throw fail(file, 'not a plain file');
		if (st.size > 4096) throw fail(file, 'too large');
		let doc;
		let fd = null;
		try {
			fd = fs.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0));
			if (!fs.fstatSync(fd).isFile()) throw new Error('not a plain file');
			doc = JSON.parse(fs.readFileSync(fd, 'utf8'));
		} catch (e) {
			throw fail(file, `read ${e && (e.code || e.message)}`);
		} finally {
			if (fd !== null) try { fs.closeSync(fd); } catch { /* ignore */ }
		}
		if (!doc || typeof doc !== 'object' || Array.isArray(doc)) throw fail(file, 'not an object');
		for (const k of ['toolMarkers', 'sessionMarkers', 'ciMarkers']) {
			if (!Array.isArray(doc[k]) || doc[k].length > 64 || !doc[k].every((n) => typeof n === 'string' && /^[A-Za-z_][A-Za-z0-9_]{0,63}$/.test(n))) throw fail(file, `bad ${k}`);
		}
		return [...new Set([...AI_MARKERS_FLOOR, ...doc.toolMarkers, ...doc.sessionMarkers])];
	}
	return AI_MARKERS_FLOOR;
}
const GITHUB_HOSTS = new Set(['github.com', 'ssh.github.com']);
const SLUG_RE = /^([A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?\/[A-Za-z0-9._-]+?)(?:\.git)?\/?$/;
const AUTH_CONFIG_ERR = /\b(auth|login|logged in|token|credential|config|unauthorized|forbidden|401|403|gh_token|gh_host|gh_config_dir)\b/i;
export const CI_PUSH_GUARD_SHADOW_BASENAME = 'ci-full-matrix-batch-shadow.jsonl';
const CI_PUSH_SHADOW_ROW_MAX = 400;
const O_NOFOLLOW = fs.constants.O_NOFOLLOW || 0;

function ciPushShadowRedact(s, max = 64, fallback = '') {
	const cleaned = String(s == null ? '' : s).replace(/[^\x20-\x7e]/g, ' ').replace(/\s+/g, ' ').trim();
	return (cleaned || fallback).slice(0, max);
}
function ciPushShadowCanon(v) {
	if (v === null || typeof v === 'boolean' || typeof v === 'string') return JSON.stringify(v);
	if (typeof v === 'number') return Number.isFinite(v) ? JSON.stringify(v) : 'null';
	if (Array.isArray(v)) return `[${v.map(ciPushShadowCanon).join(',')}]`;
	if (v && typeof v === 'object') {
		return `{${Object.keys(v).sort().filter((k) => v[k] !== undefined).map((k) => `${JSON.stringify(k)}:${ciPushShadowCanon(v[k])}`).join(',')}}`;
	}
	return 'null';
}
function ensurePlainCiPushShadowDir(dir) {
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
function isCiPushShadowTestIsolated() {
	if (process.env.NODE_TEST_CONTEXT || process.env.KIT_TEST_ARGS || process.env.KIT_TEST_RUN === '1' || process.env.NODE_ENV === 'test' || process.env.CI) return true;
	const tmp = path.resolve(os.tmpdir()).toLowerCase();
	const cfg = String(process.env.KIT_CLAUDE_HOME || process.env.CLAUDE_CONFIG_DIR || '');
	if (cfg && path.resolve(cfg).toLowerCase().startsWith(tmp)) return true;
	return false;
}
export function emitCiPushGuardShadow(record = {}, opts = {}) {
	let fd = null;
	try {
		const override = opts.filePath || process.env.KIT_CI_PUSH_SHADOW_PATH || '';
		if (!override && isCiPushShadowTestIsolated()) return { ok: true, skipped: true, hookFault: false };
		const file = override || path.join(os.homedir(), '.t3', 'scratch', CI_PUSH_GUARD_SHADOW_BASENAME);
		if (!ensurePlainCiPushShadowDir(path.dirname(file))) return { ok: false, hookFault: true, reason: 'parent_not_plain_dir' };
		const pre = fs.lstatSync(file, { throwIfNoEntry: false, bigint: true });
		if (pre && (pre.isSymbolicLink() || !pre.isFile() || pre.nlink !== 1n)) {
			return { ok: false, hookFault: true, reason: 'target_symlink_or_non_regular_or_nlink' };
		}
		const clean = {
			at: ciPushShadowRedact(record.at || new Date().toISOString(), 40),
			mode: ciPushShadowRedact(record.mode || 'enforce', 16, 'enforce'),
			allow: Boolean(record.allow),
			wouldBlock: Boolean(record.wouldBlock),
			warn: Boolean(record.warn),
			ok: record.ok !== false,
			canary: Boolean(record.canary),
			hookFault: Boolean(record.hookFault),
		};
		if (Number.isFinite(Number(record.ghCalls))) clean.ghCalls = Math.trunc(Number(record.ghCalls));
		if (record.agentBypassBlocked) clean.agentBypassBlocked = true;
		if (record.probe) clean.probe = ciPushShadowRedact(record.probe, 48);
		let row = null;
		let line = '';
		for (const cap of [48, 32, 16]) {
			const trial = { ...clean };
			for (const k of ['probe', 'mode']) {
				if (typeof trial[k] === 'string' && trial[k].length > cap) trial[k] = trial[k].slice(0, cap);
			}
			const digest = crypto.createHash('sha256').update(ciPushShadowCanon(trial)).digest('hex');
			row = { ...trial, rowSha256: digest };
			line = JSON.stringify(row);
			if (Buffer.byteLength(line, 'utf8') <= CI_PUSH_SHADOW_ROW_MAX && /^[\x20-\x7e]+$/.test(line)) break;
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
		return { ok: false, hookFault: true, reason: ciPushShadowRedact((err && err.code) || (err && err.message) || 'write_error', 64) };
	} finally {
		if (fd !== null) { try { fs.closeSync(fd); } catch { /* ignore */ } }
	}
}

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

	let aiMarkers;
	try {
		aiMarkers = aiMarkerNames();
	} catch (e) {
		return out(false, false, e.message);
	}
	const isAiShell = aiMarkers.some((k) => env[k]);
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
	try {
		emitCiPushGuardShadow({
			mode: mode || 'enforce',
			allow: Boolean(res.allow),
			wouldBlock: !res.allow || (mode === 'shadow' && Boolean(res.warn) && String(res.reason || '').startsWith('shadow:')),
			warn: Boolean(res.warn),
			ghCalls: res.ghCalls,
			agentBypassBlocked: Boolean(res.agentBypassBlocked),
			ok: true,
			canary: false,
			hookFault: false,
		});
	} catch { /* fail-open shadow telemetry */ }
	if (!res.allow) {
		process.stderr.write(`Push blocked: ${res.reason}.\n`);
		return 1;
	}
	if (res.warn) process.stderr.write(`ci-push-guard warning: ${res.reason}.\n`);
	return 0;
}

if (isMain(import.meta.url, process.argv[1])) process.exitCode = main(process.argv.slice(2));
