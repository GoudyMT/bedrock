'use strict';
// kit-approve/v1 (M7, intake #101 and #104 option 2b): the owner's yes as a passkey tap, with no model in the loop.
// A request names one action (a script run or a test-scope run), the live repo (root, HEAD, base ref), the bytes the
// action will run (closureSha256) and the state of the worktree (worktreeDirtySha256). The owner's authenticator signs
// the SHA-256 of that request (WebAuthn, ES256 only, user presence and verification both required). The hooks accept
// the yes only while every one of those facts still holds, for at most 30 minutes, and never once the owner's rollback
// file is there. Zero dependencies: node's own crypto, fs, http and child_process.
//
//   node kit-approve.cjs status
//   node kit-approve.cjs enroll [--port N]                      serve the one-time enrollment page
//   node kit-approve.cjs approve --kind run-script|test-scope|owner-act [--cwd DIR] [--port N] -- <command words>
//
// Where it keeps its files: <Claude folder>/kit-guard/ (this file sits in <Claude folder>/kit-tools/). The Claude
// folder is the one above this file; no environment variable, flag or argument moves any of it (R3: no injected
// resolver, clock, relying party or key path reaches a production call; the test-only seam is exports.testing).
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const http = require('http');
const { spawnSync } = require('child_process');

const SCHEMA = 'kit-approve/v1';
const TTL_MS = 30 * 60 * 1000;
const SKEW_MS = 60 * 1000;
const DEFAULT_PORT = 47831;
const MAX_BODY = 32 * 1024;
const LOCK_WAIT_MS = 1500;
const LOCK_STALE_MS = 15000;
const MAX_FILES = 200;
const MAX_FILE_BYTES = 4 * 1024 * 1024;
const MAX_DIRTY = 5000;
// The only kinds the owner's tap can approve. test-scope:* (any sub-kind) is refused, as is any other.
const KINDS = new Set(['run-script', 'test-scope', 'owner-act']);
const OWNER_ACT_RE = /^ci-fix (?:gate-yes|attempt-2) [^\x00-\x1f\x7f`]+$/;
const SHA64_RE = /^[0-9a-f]{64}$/i;
const SAFE_REF_RE = /^[A-Za-z0-9._/-]+$/;
const FLAG_UP = 0x01;
const FLAG_UV = 0x04;
const FLAG_BE = 0x08;
const FLAG_BS = 0x10;
const FLAG_AT = 0x40;

const FILES = { key: 'kit-approve-pubkey.json', state: 'kit-approve-state.json', rollback: 'kit-approve-rollback.json', config: 'kit-approve-config.json', lock: 'kit-approve.lock', receipts: 'kit-approve-receipts' };

// What no tap approves, whatever the kind: a command that destroys, reaches outward, or switches a guard off.
const BANS = [
	['destructive', /(?:^|\s)(?:rm|rmdir|del|erase|rd|shred|mkfs|dd|truncate|format|remove-item|ri)(?=\s|$)/i],
	['destructive', /\bgit\s+(?:clean|reset\s+--hard|branch\s+-d|checkout\s+--|stash\s+(?:drop|clear)|worktree\s+remove|filter-branch|update-ref\s+-d)\b/i],
	['outward', /\bgit\s+(?:push|remote|send-email)\b/i],
	['outward', /(?:^|\s)(?:gh|curl|wget|scp|ssh|sftp|ftp|rsync|nc|ncat|twine|invoke-webrequest|invoke-restmethod|iwr|irm)(?=\s|$)/i],
	['outward', /\b(?:npm|pnpm|yarn)\s+(?:publish|login|adduser|token|dist-tag|deprecate|unpublish)\b/i],
	['bypass', /--no-verify|--no-gpg-sign|core\.hookspath|\bGIT_[A-Z_]+=|NODE_OPTIONS|--ignore-env|\benv\s+-i\b|-encodedcommand|\binvoke-expression\b|(?:^|\s)(?:iex|eval|sudo|runas)(?=\s|$)|\bKIT_[A-Z_]+=|\bCLAUDE[A-Z_]*=/i],
];
const NODE_BARRED = new Set(['-e', '--eval', '-p', '--print', '-r', '--require', '--import', '--loader', '--experimental-loader', '--input-type', '-i', '--interactive']);
const SCRIPT_EXT = /\.(?:mjs|cjs|js)$/i;
const NO_GO_DIRS = new Set(['.git', '.claude', '.githooks', 'kit-guard', 'node_modules']);

const sha256 = (b) => crypto.createHash('sha256').update(b).digest('hex');
const sha256raw = (b) => crypto.createHash('sha256').update(b).digest();

// EVT-0485 C3: fail-open Tier-0 shadow emitters for kit-approve-shadow.jsonl and shadow-evt-0485-shadow-telemetry.jsonl.
// Honors R3 (zero KIT_ or bracketed env reads, pure ASCII, no host paths, rollbackLatchPath: null).
const APPROVE_SHADOW_BASENAME = 'kit-approve-shadow.jsonl';
const TELEMETRY_SHADOW_BASENAME = 'shadow-evt-0485-shadow-telemetry.jsonl';
const SHADOW_ROW_MAX = 400;
const SHADOW_CONFIG = Object.freeze({
	approveBasename: APPROVE_SHADOW_BASENAME,
	telemetryBasename: TELEMETRY_SHADOW_BASENAME,
	rollbackLatchPath: null,
	maxBytes: SHADOW_ROW_MAX,
});
const SHADOW_SECRET_PATTERNS = [
	/sk-ant-[A-Za-z0-9_-]{20,}/g,
	/\bsk-(?:proj-|svcacct-)?[A-Za-z0-9_-]{32,}/g,
	/\b[rs]k_(?:live|test)_[A-Za-z0-9]{16,}/g,
	/\bwhsec_[A-Za-z0-9]{24,}/g,
	/\bgh[pousr]_[A-Za-z0-9]{30,}/g,
	/\bgithub_pat_[A-Za-z0-9_]{50,}/g,
	/\bxox[abposr]-[A-Za-z0-9-]{20,}/g,
	/\bAIza[A-Za-z0-9_-]{35}\b/g,
	/\bnpm_[A-Za-z0-9]{36}\b/g,
	/\bAKIA[0-9A-Z]{16}\b/g,
	/-----BEGIN [A-Z ]*PRIVATE KEY( BLOCK)?-----/g,
	/\bAccountKey=[A-Za-z0-9+/]{40,}={0,2}/g,
	/\bglpat-[A-Za-z0-9_-]{20,}/g,
	/\bhf_[A-Za-z0-9]{30,}/g,
	/\bSG\.[A-Za-z0-9_-]{20,}\.[A-Za-z0-9_-]{20,}/g,
	/\bGOCSPX-[A-Za-z0-9_-]{20,}/g,
	/\bxai-[A-Za-z0-9_-]{20,}/g,
	/\bya29\.[A-Za-z0-9_.-]{20,}/g,
	/(?<![A-Za-z0-9_/-])1\/\/[A-Za-z0-9_-]{20,}/g,
	/hooks\.slack\.com\/services\/T[A-Za-z0-9]+\/B[A-Za-z0-9]+\/[A-Za-z0-9]{20,}/g,
	/PuTTY-User-Key-File-\d+:/g,
	/\beyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/g,
	/\b[a-z][a-z0-9+.-]*:\/\/[^\s:/@]+:[^\s@/$<{]{6,}@[^\s/]+/gi,
	/\bauthorization\s*:\s*(?:bearer|basic|token)\s+[^\s"'$<{]{16,}/gi,
	/\bBearer\s+[A-Za-z0-9._~+/=-]{16,}/g,
	/(api[_-]?key|secret|token|password|bearer)["']?\s*[:=]\s*["'][^"'\s]{16,}["']/gi,
	/(api[_-]?key|secret|token|passw(?:or)?d|access[_-]?key)\w*\s*[:=]\s*(?![A-Za-z_]\w*(?:\.\w+)+\b)[A-Za-z0-9+/=_.~-]{16,}(?![^\s;,])/gi,
];
function shadowRedact(val, max = 64, fallback = 'unknown') {
	let s = String(val == null ? '' : val);
	for (const re of SHADOW_SECRET_PATTERNS) {
		re.lastIndex = 0;
		s = s.replace(re, '[REDACTED]');
	}
	s = s.replace(/[^\x20-\x7e]/g, '?').trim().slice(0, max);
	return s || fallback;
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
function appendShadowJsonl(file, payload, shrinkKeys) {
	let fd = null;
	try {
		const dir = path.dirname(file);
		if (!ensurePlainShadowDir(dir)) {
			return { ok: false, hookFault: true, reason: 'parent_not_plain_dir' };
		}
		const pre = fs.lstatSync(file, { throwIfNoEntry: false, bigint: true });
		if (pre && (pre.isSymbolicLink() || !pre.isFile() || pre.nlink !== 1n)) {
			return { ok: false, hookFault: true, reason: 'target_symlink_or_non_regular_or_nlink' };
		}
		const clean = { ...payload };
		delete clean.evRef;
		delete clean.rowSha256;
		let row = null;
		let line = '';
		for (const cap of [48, 32, 16, 8]) {
			const trial = { ...clean };
			for (const k of shrinkKeys) {
				if (typeof trial[k] === 'string' && trial[k].length > cap) trial[k] = trial[k].slice(0, cap);
			}
			const digest = sha256(canon(trial));
			row = { ...trial, rowSha256: digest };
			line = JSON.stringify(row);
			if (Buffer.byteLength(line, 'utf8') <= SHADOW_ROW_MAX && /^[\x20-\x7e]+$/.test(line)) break;
			row = null;
		}
		if (!row) return { ok: false, hookFault: true, reason: 'row_exceeds_400b_or_non_ascii' };
		const nof = fs.constants.O_NOFOLLOW || 0;
		const flags = pre
			? (fs.constants.O_APPEND | fs.constants.O_WRONLY | nof)
			: (fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_APPEND | fs.constants.O_WRONLY | nof);
		fd = fs.openSync(file, flags, 0o600);
		const fst = fs.fstatSync(fd, { bigint: true });
		if (!fst.isFile() || fst.nlink !== 1n) {
			return { ok: false, hookFault: true, reason: 'fstat_nlink_or_non_file' };
		}
		if (pre && (fst.dev !== pre.dev || fst.ino !== pre.ino)) {
			return { ok: false, hookFault: true, reason: 'fstat_dev_ino_mismatch' };
		}
		if (!pre) {
			const post = fs.lstatSync(file, { bigint: true });
			if (post.isSymbolicLink() || post.dev !== fst.dev || post.ino !== fst.ino) {
				return { ok: false, hookFault: true, reason: 'post_create_mismatch' };
			}
		}
		fs.writeSync(fd, `${line}\n`, undefined, 'utf8');
		if (process.platform !== 'win32') {
			try { fs.chmodSync(file, 0o600); } catch { /* best-effort */ }
		}
		return { ok: true, hookFault: false, file, row };
	} catch (err) {
		return { ok: false, hookFault: true, reason: shadowRedact((err && err.code) || (err && err.message) || 'write_error', 48) };
	} finally {
		if (fd !== null) { try { fs.closeSync(fd); } catch { /* ignore */ } }
	}
}
function emitApproveShadow(record = {}, opts = {}) {
	try {
		const override = opts.filePath || '';
		if (process.env.NODE_TEST_CONTEXT && !override) return { ok: true, skipped: true, hookFault: false };
		const file = override || path.join(os.homedir(), '.t3', 'scratch', APPROVE_SHADOW_BASENAME);
		const rawMode = opts.mode || record.mode || 'live-build-soak';
		const mode = rawMode === 'batch-soak' ? 'batch-soak' : 'live-build-soak';
		const payload = {
			at: shadowRedact(record.at || new Date().toISOString(), 40),
			canary: Boolean(record.canary),
			mode,
			action: shadowRedact(record.action, 48, 'approve'),
			decision: shadowRedact(record.decision, 24, 'deny'),
			verified: Boolean(record.verified),
			kind: shadowRedact(record.kind, 32, 'run-script'),
			hookFault: Boolean(record.hookFault),
		};
		return appendShadowJsonl(file, payload, ['action', 'kind', 'decision']);
	} catch {
		return { ok: false, hookFault: true, reason: 'emit_error' };
	}
}
function emitShadowTelemetry(record = {}, opts = {}) {
	try {
		const override = opts.filePath || '';
		if (process.env.NODE_TEST_CONTEXT && !override) return { ok: true, skipped: true, hookFault: false };
		const file = override || path.join(os.homedir(), '.t3', 'scratch', TELEMETRY_SHADOW_BASENAME);
		const rawMode = opts.mode || record.mode || 'live-build-soak';
		const mode = rawMode === 'batch-soak' ? 'batch-soak' : 'live-build-soak';
		const payload = {
			at: shadowRedact(record.at || new Date().toISOString(), 40),
			canary: Boolean(record.canary),
			shadowId: shadowRedact(record.shadowId, 48, 'shadow-101-m7-approve'),
			mode,
			ok: record.ok !== false,
			fp: Number.isInteger(record.fp) ? record.fp : 0,
			hookFault: Boolean(record.hookFault),
		};
		return appendShadowJsonl(file, payload, ['shadowId']);
	} catch {
		return { ok: false, hookFault: true, reason: 'emit_error' };
	}
}
const b64u = (b) => Buffer.from(b).toString('base64url');
const fromB64u = (s) => (typeof s === 'string' && /^[A-Za-z0-9_-]*$/.test(s) ? Buffer.from(s, 'base64url') : null);
const posix = (p) => String(p).split(path.sep).join('/');
const WIN = process.platform === 'win32';
const sameText = (a, b) => (WIN ? String(a).toLowerCase() === String(b).toLowerCase() : a === b);

/** Canonical JSON: sorted keys, no spaces; only plain data (a function, undefined or NaN throws). */
function canon(v) {
	if (v === null || typeof v === 'boolean' || typeof v === 'string') return JSON.stringify(v);
	if (typeof v === 'number') { if (!Number.isFinite(v)) throw new Error('canon: not a finite number'); return JSON.stringify(v); }
	if (Array.isArray(v)) return `[${v.map(canon).join(',')}]`;
	if (v && typeof v === 'object') return `{${Object.keys(v).sort().map((k) => `${JSON.stringify(k)}:${canon(v[k])}`).join(',')}}`;
	throw new Error('canon: not plain data');
}
/** The challenge the authenticator signs: base64url of SHA-256 of the canonical request. */
const challengeOf = (payload) => b64u(sha256raw(canon(payload)));
const argsHashOf = (args) => sha256(canon(args));

/** A command line split into words, or null when it holds anything a shell would act on (fail closed). */
function parseCommand(text) {
	const s = String(text ?? '');
	if (!s.trim() || /[\r\n\0`$]/.test(s)) return null;
	const out = [];
	let cur = '';
	let has = false;
	let q = '';
	for (let i = 0; i < s.length; i++) {
		const c = s[i];
		if (q) {
			if (c === q) q = '';
			else if (q === '"' && c === '\\' && s[i + 1] === '"') { cur += '"'; i++; } else cur += c;
		} else if (c === '"' || c === "'") { q = c; has = true; } else if (/\s/.test(c)) {
			if (has || cur) { out.push(cur); cur = ''; has = false; }
		} else if (/[;&|<>(){}]/.test(c)) return null;
		else { cur += c; has = true; }
	}
	if (q) return null;
	if (has || cur) out.push(cur);
	return out.length ? out : null;
}

/** Why no tap may approve this command, or '' when it is a plain script run. */
function banReason(kind, args) {
	if (typeof kind === 'string' && kind.startsWith('test-scope:')) return 'test-scope:* is never approved by a tap';
	if (!KINDS.has(kind)) return `kind ${JSON.stringify(String(kind).slice(0, 40))} is not one a tap approves`;
	if (kind === 'owner-act') {
		const act = Array.isArray(args) ? (args.length === 1 ? String(args[0]) : args.join(' ')) : '';
		return OWNER_ACT_RE.test(act) ? '' : 'owner-act only approves ci-fix gate-yes or ci-fix attempt-2 acts';
	}
	const text = args.join(' ');
	for (const [what, re] of BANS) if (re.test(text)) return `a ${what} command is never approved by a tap`;
	return '';
}

// ---- the files a request is about ------------------------------------------------------------------------------

const BUILTINS = new Set(require('module').builtinModules);
const SPEC_RES = [
	/\bimport\s+(?:[\w*${}\s,]+?\s+from\s+)?(['"])([^'"\n]+)\1/g,
	/\bexport\s+(?:\*|\{[^}]*\})(?:\s+as\s+\w+)?\s+from\s+(['"])([^'"\n]+)\1/g,
	/\brequire\s*\(\s*(['"])([^'"\n]+)\1\s*\)/g,
	/\bimport\s*\(\s*(['"])([^'"\n]+)\1\s*\)/g,
	/\bcreateRequire\s*\(\s*import\.meta\.url\s*\)\s*\(\s*(['"])([^'"\n]+)\1\s*\)/g,
];
const NON_LITERAL = [/\brequire\s*\(\s*(?!['"])/, /\bimport\s*\(\s*(?!['"])/];
// A loader reached by another name (createRequire, or require held as a value) can load what no pattern above sees. Only
// the loop's own named files may hold one or a computed load: each such load takes a builtin, or a file outside the repo
// whose hash is checked before it runs, and the files themselves are still hashed here, so any change ends the yes.
const ALIASED = [/\bcreateRequire\b/, /\brequire\b(?!\s*\(|\.main\b)/];
const TRY_EXT = ['', '.js', '.mjs', '.cjs', '.json', '/index.js', '/index.mjs', '/index.cjs'];

class Refuse extends Error {}
const refuse = (why) => { throw new Refuse(why); };

const inside = (root, p) => { const r = path.relative(root, p); return r !== '' && !r.startsWith('..') && !path.isAbsolute(r); };

const LOOP_ALLOWED_FILES = new Set(['.claude/loop.mjs', '.claude/owner-yes.cjs', '.claude/kit-temp.cjs', '.claude/safe-spawn.cjs']);

/** Every file a script reaches by a static import or require, hashed: fails closed on a bare, unresolved or computed one. */
function closureSha256(repoRoot, files) {
	const root = fs.realpathSync.native(repoRoot);
	const seen = new Map();
	// files may come relative or absolute (request() hands absolute paths), so the check reads them against the root.
	const allowLoop = files.length === 1 && posix(path.relative(root, path.resolve(root, files[0]))) === '.claude/loop.mjs';
	const queue = files.map((f) => path.resolve(root, f));
	while (queue.length) {
		const file = queue.pop();
		const rel = posix(path.relative(root, file));
		if (seen.has(rel)) continue;
		if (!inside(root, file)) refuse(`${rel} is outside the repo`);
		if (rel.split('/').some((seg) => NO_GO_DIRS.has(seg)) && !(allowLoop && LOOP_ALLOWED_FILES.has(rel))) refuse(`${rel} is in a folder no tap approves`);
		const st = fs.lstatSync(file, { throwIfNoEntry: false });
		if (!st || !st.isFile() || st.isSymbolicLink()) refuse(`${rel} is missing, a link or not a file`);
		if (!sameText(fs.realpathSync.native(file), file)) refuse(`${rel} is reached through a link`);
		if (st.size > MAX_FILE_BYTES || seen.size >= MAX_FILES) refuse('the files this reaches are too many or too large to hash');
		const bytes = fs.readFileSync(file);
		seen.set(rel, sha256(bytes));
		if (!SCRIPT_EXT.test(rel)) continue;
		const text = bytes.toString('utf8');
		const loopOwn = allowLoop && LOOP_ALLOWED_FILES.has(rel);
		if (!loopOwn && NON_LITERAL.some((re) => re.test(text))) refuse(`${rel} loads a module by a computed name`);
		if (!loopOwn && ALIASED.some((re) => re.test(text))) refuse(`${rel} loads a module through another name for require`);
		for (const re of SPEC_RES) {
			re.lastIndex = 0;
			for (let m = re.exec(text); m; m = re.exec(text)) {
				const spec = m[2];
				if (spec.startsWith('node:') || BUILTINS.has(spec)) continue;
				if (!/^\.{1,2}\//.test(spec)) refuse(`${rel} imports ${JSON.stringify(spec.slice(0, 60))}, which is not a file in the repo`);
				const base = path.resolve(path.dirname(file), spec);
				const hit = TRY_EXT.map((e) => base + e).find((c) => fs.lstatSync(c, { throwIfNoEntry: false })?.isFile());
				if (!hit) refuse(`${rel} imports ${JSON.stringify(spec.slice(0, 60))}, which does not resolve to a file`);
				queue.push(hit);
			}
		}
	}
	// A gitignored file never shows in worktreeDirtySha256, so a change to it could slip under a yes: refuse it. Exit 0
	// means one is ignored; 1 none; anything else (not a repo) leaves the closure as hashed.
	const ig = gitRun(root, ['check-ignore', '--', ...seen.keys()]);
	if (ig.status === 0) refuse(`${ig.stdout.trim().split('\n')[0]} is ignored by git`);
	return sha256([...seen].sort(([a], [b]) => (a < b ? -1 : 1)).map(([rel, h]) => `${rel}\0${h}\n`).join(''));
}

const gitEnv = () => ({ ...Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^GIT_/i.test(k))), NoDefaultCurrentDirectoryInExePath: '1' });
const gitRun = (dir, args) => spawnSync('git', ['-C', dir, '--no-optional-locks', '-c', 'core.fsmonitor=false', ...args], {
	encoding: 'utf8', timeout: 15000, windowsHide: true, maxBuffer: 16 * 1024 * 1024, cwd: path.dirname(process.execPath), env: gitEnv(),
});

/** The live repo: its top folder, HEAD commit and base branch, read from git now. Throws when git cannot say. */
function liveGit(cwd) {
	const top = gitRun(cwd, ['rev-parse', '--show-toplevel']);
	const head = gitRun(cwd, ['rev-parse', '--verify', '-q', 'HEAD']);
	if (top.status !== 0 || head.status !== 0 || !/^[0-9a-f]{40}$/.test(head.stdout.trim())) throw new Refuse('git could not name the repo and its HEAD');
	let base = '';
	const sym = gitRun(cwd, ['symbolic-ref', '-q', '--short', 'refs/remotes/origin/HEAD']);
	if (sym.status === 0 && /^origin\/[\w./-]+$/.test(sym.stdout.trim())) base = sym.stdout.trim().slice('origin/'.length);
	else base = ['main', 'master'].find((b) => gitRun(cwd, ['rev-parse', '--verify', '-q', `refs/heads/${b}`]).status === 0) || '';
	if (!base) throw new Refuse('git could not name the base branch');
	const root = posix(fs.realpathSync.native(top.stdout.trim()));
	return { repoRoot: WIN ? root.toLowerCase() : root, headSha: head.stdout.trim(), baseRef: base };
}

/** One hash of everything the worktree holds that git does not: each changed or new file's state and bytes. */
function worktreeDirtySha256(repoRoot) {
	const r = gitRun(repoRoot, ['status', '--porcelain=v1', '-z', '--untracked-files=all', '--no-renames']);
	if (r.status !== 0) refuse('git could not read the worktree state');
	const entries = r.stdout.split('\0').filter(Boolean);
	if (entries.length > MAX_DIRTY) refuse('the worktree holds too many changes to hash');
	const rows = entries.map((e) => {
		const xy = e.slice(0, 2);
		const rel = e.slice(3);
		const file = path.join(repoRoot, rel);
		const st = fs.lstatSync(file, { throwIfNoEntry: false });
		let state = 'gone';
		if (st && st.isSymbolicLink()) state = `link:${fs.readlinkSync(file)}`;
		else if (st && st.isFile()) { if (st.size > MAX_FILE_BYTES) refuse(`${rel} is too large to hash`); state = sha256(fs.readFileSync(file)); } else if (st) state = 'other';
		return `${xy}\0${rel}\0${state}\n`;
	}).sort();
	return sha256(rows.join(''));
}

const SAFE_NODE_FLAGS = new Set(['--no-warnings', '--enable-source-maps', '--trace-warnings', '--experimental-vm-modules']);

/** The live repo for an owner-act: top folder, hashed common dir, HEAD, and merge-base with the base ref. */
function liveOwnerActGit(cwd) {
	const top = gitRun(cwd, ['rev-parse', '--show-toplevel']);
	const common = gitRun(cwd, ['rev-parse', '--git-common-dir']);
	const head = gitRun(cwd, ['rev-parse', '--verify', '-q', 'HEAD']);
	if (top.status !== 0 || common.status !== 0 || head.status !== 0 || !/^[0-9a-f]{40}$/.test(head.stdout.trim())) {
		throw new Refuse('git could not name the repo, common dir and HEAD');
	}
	const rootRaw = posix(fs.realpathSync.native(top.stdout.trim()));
	const repoRoot = WIN ? rootRaw.toLowerCase() : rootRaw;
	const commonResolved = path.resolve(cwd, common.stdout.trim());
	const commonRaw = posix(fs.realpathSync.native(commonResolved));
	const repoCommonDirSha256 = sha256(WIN ? commonRaw.toLowerCase() : commonRaw);
	const headSha = head.stdout.trim();
	const refs = [];
	const ghBase = typeof process.env.GITHUB_BASE_REF === 'string' ? process.env.GITHUB_BASE_REF.trim() : '';
	if (ghBase && SAFE_REF_RE.test(ghBase)) {
		refs.push(`origin/${ghBase}`, ghBase);
	}
	refs.push('origin/main', 'main', 'origin/master', 'master');
	let baseRef = '';
	let baseSha = '';
	for (const ref of refs) {
		const mb = gitRun(cwd, ['merge-base', 'HEAD', ref]);
		if (mb.status === 0 && /^[0-9a-f]{40}$/.test(mb.stdout.trim())) {
			baseRef = ref.replace(/^origin\//, '');
			baseSha = mb.stdout.trim();
			break;
		}
	}
	if (!baseSha) {
		baseRef = 'HEAD';
		baseSha = headSha;
	}
	return { repoRoot, repoCommonDirSha256, headSha, baseSha, baseRef };
}

/** SHA-256 hex digest of a base64url-encoded DER SPKI public key, or '' when invalid. */
function spkiSha256(spkiB64u) {
	const buf = fromB64u(spkiB64u);
	return buf && buf.length > 0 ? sha256(buf) : '';
}

/** Parse approvePubkeySha256 from kit.config.json: a 64-hex string or a 1..2 distinct 64-hex rotation list. */
function parsePinValue(raw) {
	if (raw === undefined || raw === null) return { present: false, ok: true, pins: [], reason: '' };
	if (typeof raw === 'string') {
		if (!SHA64_RE.test(raw)) return { present: true, ok: false, pins: [], reason: 'passkey_pin_malformed' };
		return { present: true, ok: true, pins: [raw.toLowerCase()], reason: '' };
	}
	if (Array.isArray(raw)) {
		if (raw.length < 1 || raw.length > 2) return { present: true, ok: false, pins: [], reason: 'passkey_pin_malformed' };
		const norm = [];
		for (const item of raw) {
			if (typeof item !== 'string' || !SHA64_RE.test(item)) return { present: true, ok: false, pins: [], reason: 'passkey_pin_malformed' };
			norm.push(item.toLowerCase());
		}
		if (new Set(norm).size !== norm.length) return { present: true, ok: false, pins: [], reason: 'passkey_pin_malformed' };
		return { present: true, ok: true, pins: [...norm].sort(), reason: '' };
	}
	return { present: true, ok: false, pins: [], reason: 'passkey_pin_malformed' };
}

/**
 * Scan approvePubkeySha256 across origin/main, main, origin/master, master, HEAD, and GITHUB_BASE_REF.
 * Fails closed on malformed JSON/pin or disjoint conflicting pins across refs; supports 2-key rotation lists.
 */
function pinnedPubkeySha256(cwd) {
	const refs = ['origin/main', 'main', 'origin/master', 'master', 'HEAD'];
	const ghBase = typeof process.env.GITHUB_BASE_REF === 'string' ? process.env.GITHUB_BASE_REF.trim() : '';
	if (ghBase && SAFE_REF_RE.test(ghBase)) {
		refs.push(`origin/${ghBase}`, ghBase);
	}
	const seenRefs = new Set();
	const found = [];
	for (const ref of refs) {
		if (seenRefs.has(ref)) continue;
		seenRefs.add(ref);
		const exists = gitRun(cwd, ['rev-parse', '--verify', '-q', ref]);
		if (exists.status !== 0) continue;
		const shown = gitRun(cwd, ['show', `${ref}:kit.config.json`]);
		if (shown.status !== 0) continue;
		let cfg;
		try { cfg = JSON.parse(shown.stdout); } catch {
			return { ok: false, pinned: true, pins: [], malformed: true, conflict: false, reason: 'passkey_pin_malformed' };
		}
		if (!cfg || typeof cfg !== 'object' || Array.isArray(cfg)) {
			return { ok: false, pinned: true, pins: [], malformed: true, conflict: false, reason: 'passkey_pin_malformed' };
		}
		const parsed = parsePinValue(cfg.approvePubkeySha256);
		if (!parsed.ok) {
			return { ok: false, pinned: true, pins: [], malformed: true, conflict: false, reason: 'passkey_pin_malformed' };
		}
		if (parsed.present) found.push({ ref, pins: parsed.pins });
	}
	if (!found.length) return { ok: true, pinned: false, pins: [], malformed: false, conflict: false, reason: '' };
	let common = new Set(found[0].pins);
	for (let i = 1; i < found.length; i++) {
		const next = new Set(found[i].pins);
		common = new Set([...common].filter((h) => next.has(h)));
	}
	if (common.size === 0) {
		return { ok: false, pinned: true, pins: [], malformed: false, conflict: true, reason: 'passkey_pin_conflict' };
	}
	return { ok: true, pinned: true, pins: [...common].sort(), malformed: false, conflict: false, reason: '' };
}

/**
 * Cryptographic + structural verification of an archived/embedded owner-act receipt.
 * Always runs ES256 checkAssertion locally and in CI (zero GITHUB_ACTIONS bypass).
 */
function verifyOwnerActReceipt({ receipt, acts, expectedBaseSha = '', expectedCommonDirSha256 = '', pins = [], now = Date.now(), checkExpiry = false } = {}) {
	if (!receipt || typeof receipt !== 'object' || Array.isArray(receipt)) return { ok: false, reason: 'passkey_missing_receipt' };
	if (receipt.v !== SCHEMA || receipt.kind !== 'owner-act') return { ok: false, reason: 'passkey_missing_receipt' };
	const p = receipt.payload;
	if (!p || typeof p !== 'object' || Array.isArray(p) || p.v !== SCHEMA || p.kind !== 'owner-act') return { ok: false, reason: 'passkey_missing_receipt' };
	if (typeof p.act !== 'string' || !OWNER_ACT_RE.test(p.act) || !Array.isArray(acts) || !acts.includes(p.act)) {
		return { ok: false, reason: 'passkey_act_mismatch' };
	}
	let computedChallenge;
	try { computedChallenge = challengeOf(p); } catch { return { ok: false, reason: 'passkey_signature_invalid' }; }
	if (typeof receipt.challenge !== 'string' || receipt.challenge !== computedChallenge) {
		return { ok: false, reason: 'passkey_signature_invalid' };
	}
	if (!Number.isFinite(p.issuedAt) || !Number.isFinite(p.expiresAt) || p.expiresAt - p.issuedAt > TTL_MS || p.expiresAt < p.issuedAt) {
		return { ok: false, reason: 'passkey_signature_invalid' };
	}
	if (!Number.isFinite(receipt.approvedAt)) return { ok: false, reason: 'passkey_signature_invalid' };
	if (checkExpiry && (now > p.expiresAt || now < p.issuedAt - SKEW_MS)) {
		return { ok: false, reason: 'passkey_expired' };
	}
	if (typeof receipt.spki !== 'string' || typeof receipt.rpId !== 'string' || typeof receipt.origin !== 'string') {
		return { ok: false, reason: 'passkey_signature_invalid' };
	}
	let originHost = '';
	try { originHost = new URL(receipt.origin).hostname; } catch { return { ok: false, reason: 'passkey_signature_invalid' }; }
	if (originHost !== receipt.rpId || /\.local$/i.test(originHost) || !(originHost === 'localhost' || originHost.endsWith('.ts.net'))) {
		return { ok: false, reason: 'passkey_signature_invalid' };
	}
	const keyHash = spkiSha256(receipt.spki);
	if (!keyHash) return { ok: false, reason: 'passkey_signature_invalid' };
	if (Array.isArray(pins) && pins.length > 0 && !pins.includes(keyHash)) {
		return { ok: false, reason: 'passkey_pin_mismatch' };
	}
	if (typeof p.baseSha !== 'string' || !/^[0-9a-f]{40}$/i.test(p.baseSha)) {
		return { ok: false, reason: 'passkey_base_sha_mismatch' };
	}
	if (expectedBaseSha && p.baseSha.toLowerCase() !== String(expectedBaseSha).toLowerCase()) {
		return { ok: false, reason: 'passkey_base_sha_mismatch' };
	}
	if (expectedCommonDirSha256 && p.repoCommonDirSha256 !== expectedCommonDirSha256) {
		return { ok: false, reason: 'passkey_repo_mismatch' };
	}
	const got = checkAssertion({
		assertion: { response: receipt.assertion },
		challenge: receipt.challenge,
		key: { spki: receipt.spki, rpId: receipt.rpId, origin: receipt.origin },
		rpId: receipt.rpId,
		origins: [receipt.origin],
	});
	if (got.why) return { ok: false, reason: `passkey_signature_invalid: ${got.why}` };
	return { ok: true, reason: '', challenge: receipt.challenge, act: p.act, spkiSha256: keyHash, approvedAt: receipt.approvedAt };
}

/**
 * Determine whether passkey-only owner-act verification is required (fail-closed on enrolled OR pinned).
 * Returns { required, ok, hookFault, enrolled, pinned, rolledBack, pins, localSpkiSha256, reason }.
 */
function isPasskeyRequired(cwd, { homeDir = '' } = {}) {
	const pin = pinnedPubkeySha256(cwd);
	if (!pin.ok) {
		return { required: true, ok: false, hookFault: true, enrolled: false, pinned: true, rolledBack: false, pins: [], localSpkiSha256: '', reason: pin.reason };
	}
	let enrolled = false;
	let rolledBack = false;
	let localSpkiSha256 = '';
	if (homeDir) {
		const dir = path.join(homeDir, 'kit-guard');
		try {
			const dirSt = fs.lstatSync(dir, { throwIfNoEntry: false });
			if (dirSt && (dirSt.isSymbolicLink() || !dirSt.isDirectory())) {
				return { required: true, ok: false, hookFault: true, enrolled: false, pinned: pin.pinned, rolledBack: false, pins: pin.pins, localSpkiSha256: '', reason: 'passkey_guard_dir_invalid' };
			}
			if (dirSt) {
				try { rolledBack = fs.lstatSync(path.join(dir, FILES.rollback), { throwIfNoEntry: false }) !== undefined; } catch { rolledBack = true; }
				const keyObj = readJson(path.join(dir, FILES.key));
				if (keyObj) {
					if (keyObj.v !== 1 || typeof keyObj.spki !== 'string') {
						return { required: true, ok: false, hookFault: true, enrolled: false, pinned: pin.pinned, rolledBack, pins: pin.pins, localSpkiSha256: '', reason: 'passkey_key_malformed' };
					}
					enrolled = true;
					localSpkiSha256 = spkiSha256(keyObj.spki);
				}
			}
		} catch {
			return { required: true, ok: false, hookFault: true, enrolled: false, pinned: pin.pinned, rolledBack: false, pins: pin.pins, localSpkiSha256: '', reason: 'passkey_guard_dir_invalid' };
		}
	}
	if (rolledBack) {
		if (pin.pinned) {
			return { required: true, ok: false, hookFault: true, enrolled, pinned: true, rolledBack: true, pins: pin.pins, localSpkiSha256, reason: 'passkey_rolled_back' };
		}
		return { required: false, ok: true, hookFault: false, enrolled, pinned: false, rolledBack: true, pins: [], localSpkiSha256, reason: '' };
	}
	if (pin.pinned) {
		if (homeDir && !enrolled) {
			return { required: true, ok: false, hookFault: true, enrolled: false, pinned: true, rolledBack: false, pins: pin.pins, localSpkiSha256: '', reason: 'passkey_pinned_but_not_enrolled' };
		}
		if (enrolled && (!localSpkiSha256 || !pin.pins.includes(localSpkiSha256))) {
			return { required: true, ok: false, hookFault: true, enrolled: true, pinned: true, rolledBack: false, pins: pin.pins, localSpkiSha256, reason: 'passkey_pin_mismatch' };
		}
		return { required: true, ok: true, hookFault: false, enrolled, pinned: true, rolledBack: false, pins: pin.pins, localSpkiSha256, reason: '' };
	}
	if (enrolled) {
		return { required: true, ok: true, hookFault: false, enrolled: true, pinned: false, rolledBack: false, pins: localSpkiSha256 ? [localSpkiSha256] : [], localSpkiSha256, reason: '' };
	}
	return { required: false, ok: true, hookFault: false, enrolled: false, pinned: false, rolledBack: false, pins: [], localSpkiSha256: '', reason: '' };
}

/**
 * The action a command is: its kind, words, working folder and the script files it runs. Null when it is not one
 * plain script or test run (fail closed).
 */
function actionOf(kind, args, cwd) {
	if (!Array.isArray(args) || !args.length || !args.every((a) => typeof a === 'string')) return null;
	if (kind === 'owner-act') {
		const act = args.length === 1 ? args[0] : args.join(' ');
		if (!OWNER_ACT_RE.test(act)) return null;
		return { kind: 'owner-act', act, args: [act], cwd: path.resolve(String(cwd || process.cwd())), files: [] };
	}
	const prog = path.basename(args[0].replace(/\\/g, '/')).toLowerCase().replace(/\.exe$/, '');
	if (prog !== 'node' && prog !== 'nodejs') return null;
	const rest = args.slice(1);
	if (rest.some((a) => NODE_BARRED.has(a) || /^--(?:eval|print|require|import|loader)=/.test(a))) return null;
	let files = [];
	if (kind === 'run-script') {
		const at = rest.findIndex((a) => !a.startsWith('-'));
		if (at < 0 || rest.slice(0, at).some((a) => !SAFE_NODE_FLAGS.has(a))) return null;
		files = [rest[at]];
	} else if (kind === 'test-scope') {
		if (rest[0] !== '--test') return null;
		const tail = rest.slice(1);
		if (tail.some((a) => a.startsWith('-') && !SAFE_NODE_FLAGS.has(a))) return null;
		files = tail.filter((a) => !a.startsWith('-'));
		if (!files.length) return null;
	} else return null;
	if (!files.every((f) => SCRIPT_EXT.test(f) && !path.isAbsolute(f))) return null;
	return { kind, args, cwd: path.resolve(String(cwd || process.cwd())), files };
}

// ---- the key, the state and the lock ---------------------------------------------------------------------------

const sleep = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

function readJson(file) {
	const st = fs.lstatSync(file, { throwIfNoEntry: false });
	if (!st) return null;
	if (st.isSymbolicLink() || !st.isFile()) refuse(`${path.basename(file)} is a link or not a file`);
	return JSON.parse(fs.readFileSync(file, 'utf8'));
}
function writeAtomic(file, value) {
	const tmp = `${file}.tmp-${process.pid}-${crypto.randomBytes(4).toString('hex')}`;
	const fd = fs.openSync(tmp, 'wx', 0o600);
	try { fs.writeSync(fd, `${JSON.stringify(value, null, 2)}\n`); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
	for (let i = 0; ; i++) {
		try { fs.renameSync(tmp, file); return; } catch (e) { if (i >= 4) { fs.rmSync(tmp, { force: true }); throw e; } sleep(20); }
	}
}

/** One owner-yes per challenge: the verdict for a signed counter (R1-v2, C4 and C5). */
function counterVerdict({ stored, counterRequired, enrolledBe, be, bs, signCount }) {
	if (bs && !be) return 'backup state is set without backup eligibility';
	if (be !== enrolledBe) return 'backup eligibility changed since enrollment';
	if (!Number.isInteger(signCount) || signCount < 0) return 'the counter is not a number';
	if (counterRequired) return signCount > stored ? '' : (signCount === 0 ? 'this key must count and sent 0' : 'the counter did not go up (a copied key or a replay)');
	if (signCount === 0) {
		if (stored > 0) return 'the counter went from above 0 back to 0';
		return be && bs ? '' : 'a zero counter is only allowed from a synced passkey';
	}
	return signCount > stored ? '' : 'the counter went backwards or stood still';
}

// ---- WebAuthn --------------------------------------------------------------------------------------------------

/** The assertion's checks that need no state: type, origin, challenge, rp id, user flags, ES256 signature. */
function checkAssertion({ assertion, challenge, key, rpId, origins }) {
	const r = assertion && assertion.response;
	if (!r || typeof r !== 'object') return { why: 'no assertion' };
	const authData = fromB64u(r.authenticatorData);
	const clientRaw = fromB64u(r.clientDataJSON);
	const sig = fromB64u(r.signature);
	if (!authData || !clientRaw || !sig || authData.length < 37) return { why: 'the assertion is malformed' };
	let client;
	try { client = JSON.parse(clientRaw.toString('utf8')); } catch { return { why: 'clientDataJSON is not JSON' }; }
	if (!client || client.type !== 'webauthn.get') return { why: 'clientData type is not webauthn.get' };
	if (client.challenge !== challenge) return { why: 'the challenge is not the one asked' };
	if (!origins.includes(client.origin)) return { why: 'the origin is not the owner\'s page' };
	if (client.crossOrigin !== undefined && client.crossOrigin !== false) return { why: 'a cross-origin ceremony' };
	if (!crypto.timingSafeEqual(authData.subarray(0, 32), sha256raw(rpId))) return { why: 'the relying party hash does not match' };
	const flags = authData[32];
	if (!(flags & FLAG_UP)) return { why: 'user presence was not proven' };
	if (!(flags & FLAG_UV)) return { why: 'user verification was not proven' };
	const signCount = authData.readUInt32BE(33);
	const signed = Buffer.concat([authData, sha256raw(clientRaw)]);
	let pub;
	try { pub = crypto.createPublicKey({ key: fromB64u(key.spki), format: 'der', type: 'spki' }); } catch { return { why: 'the stored key cannot be read' }; }
	if (pub.asymmetricKeyType !== 'ec' || pub.asymmetricKeyDetails.namedCurve !== 'prime256v1') return { why: 'the stored key is not P-256' };
	const enc = sig.length === 64 ? 'ieee-p1363' : 'der';
	let ok = false;
	try { ok = crypto.verify('sha256', signed, { key: pub, dsaEncoding: enc }, sig); } catch { ok = false; }
	if (!ok) return { why: 'the signature is not the owner\'s' };
	return { signCount, be: flags & FLAG_BE ? 1 : 0, bs: flags & FLAG_BS ? 1 : 0 };
}

// CBOR, only what an attestation object and a COSE key hold: unsigned, negative, bytes, text, array, map.
function cbor(buf, at = 0, depth = 0) {
	if (depth > 8 || at >= buf.length) throw new Refuse('bad CBOR');
	const head = buf[at];
	const major = head >> 5;
	let info = head & 31;
	let off = at + 1;
	if (info === 24) { info = buf[off]; off += 1; } else if (info === 25) { info = buf.readUInt16BE(off); off += 2; } else if (info === 26) { info = buf.readUInt32BE(off); off += 4; } else if (info > 26) throw new Refuse('bad CBOR');
	if (major === 0) return [info, off];
	if (major === 1) return [-1 - info, off];
	if (major === 2 || major === 3) {
		if (off + info > buf.length) throw new Refuse('bad CBOR');
		const raw = buf.subarray(off, off + info);
		return [major === 2 ? Buffer.from(raw) : raw.toString('utf8'), off + info];
	}
	if (major === 4 || major === 5) {
		if (info > 64) throw new Refuse('bad CBOR');
		const out = major === 4 ? [] : new Map();
		for (let i = 0; i < info; i++) {
			const [k, o1] = cbor(buf, off, depth + 1);
			off = o1;
			if (major === 4) out.push(k);
			else { const [v, o2] = cbor(buf, off, depth + 1); off = o2; out.set(k, v); }
		}
		return [out, off];
	}
	throw new Refuse('bad CBOR');
}

/** An enrollment's key and flags from a registration response, ES256 over P-256 only (R3: no soft key, no other alg). */
function checkAttestation({ attestation, challenge, origins }) {
	const r = attestation && attestation.response;
	if (!r || typeof r !== 'object') return { why: 'no attestation' };
	const clientRaw = fromB64u(r.clientDataJSON);
	const obj = fromB64u(r.attestationObject);
	if (!clientRaw || !obj) return { why: 'the attestation is malformed' };
	let client;
	try { client = JSON.parse(clientRaw.toString('utf8')); } catch { return { why: 'clientDataJSON is not JSON' }; }
	if (!client || client.type !== 'webauthn.create') return { why: 'clientData type is not webauthn.create' };
	if (client.challenge !== challenge) return { why: 'the challenge is not the one asked' };
	if (!origins.includes(client.origin)) return { why: 'the origin is not the owner\'s page' };
	if (client.crossOrigin !== undefined && client.crossOrigin !== false) return { why: 'a cross-origin ceremony' };
	let authData;
	try { authData = cbor(obj)[0].get('authData'); } catch { return { why: 'the attestation object cannot be read' }; }
	if (!Buffer.isBuffer(authData) || authData.length < 55) return { why: 'no authenticator data' };
	const rpId = new URL(client.origin).hostname;
	if (!crypto.timingSafeEqual(authData.subarray(0, 32), sha256raw(rpId))) return { why: 'the relying party hash does not match' };
	const flags = authData[32];
	if (!(flags & FLAG_UP) || !(flags & FLAG_UV) || !(flags & FLAG_AT)) return { why: 'presence, verification and a credential are all required' };
	const idLen = authData.readUInt16BE(53);
	const credentialId = authData.subarray(55, 55 + idLen);
	let cose;
	try { cose = cbor(authData, 55 + idLen)[0]; } catch { return { why: 'the public key cannot be read' }; }
	if (!(cose instanceof Map) || cose.get(1) !== 2 || cose.get(3) !== -7 || cose.get(-1) !== 1) return { why: 'only an ES256 P-256 key is accepted' };
	const x = cose.get(-2);
	const y = cose.get(-3);
	if (!Buffer.isBuffer(x) || !Buffer.isBuffer(y) || x.length !== 32 || y.length !== 32) return { why: 'the public key is the wrong size' };
	let spki;
	try { spki = crypto.createPublicKey({ key: { kty: 'EC', crv: 'P-256', x: b64u(x), y: b64u(y) }, format: 'jwk' }).export({ type: 'spki', format: 'der' }); } catch { return { why: 'the public key is not a point on P-256' }; }
	const be = flags & FLAG_BE ? 1 : 0;
	const bs = flags & FLAG_BS ? 1 : 0;
	if (bs && !be) return { why: 'backup state is set without backup eligibility' };
	return { credentialId: b64u(credentialId), spki: b64u(spki), be, bs, counterRequired: !(be && bs), rpId, origin: client.origin };
}

// ---- the approver ----------------------------------------------------------------------------------------------

/**
 * The approver over one Claude folder. The production object takes no argument; every argument below is the test
 * seam, and only exports.testing hands it out (R3).
 */
function makeApprover(deps = {}) {
	const home = deps.home || path.dirname(__dirname);
	const dir = path.join(home, 'kit-guard');
	const now = deps.now || (() => Date.now());
	const git = deps.gitResolver || liveGit;
	const ownerActGit = deps.ownerActGitResolver || liveOwnerActGit;
	const fault = deps.faultInjector || (() => {});
	const file = (name) => (name === 'key' && deps.pubkeyPath ? deps.pubkeyPath : path.join(dir, FILES[name]));

	const dirOk = () => {
		const st = fs.lstatSync(dir, { throwIfNoEntry: false });
		if (st && (st.isSymbolicLink() || !st.isDirectory())) refuse('the guard folder is a link or not a folder');
		return Boolean(st);
	};
	// The rollback file in any form (a file, a link, a folder, unreadable) switches the tap off: fail closed.
	const rolledBack = () => {
		try { return fs.lstatSync(file('rollback'), { throwIfNoEntry: false }) !== undefined; } catch { return true; }
	};
	const config = () => {
		const c = readJson(file('config'));
		if (c === null) return { tailscaleHost: null };
		if (typeof c !== 'object' || Array.isArray(c) || Object.keys(c).some((k) => /funnel/i.test(k))) refuse('the config names funnel or is not an object');
		const h = c.tailscaleHost;
		if (h === undefined || h === null || h === '') return { tailscaleHost: null };
		if (typeof h !== 'string' || !/^[a-z0-9-]+(?:\.[a-z0-9-]+)*\.ts\.net$/.test(h) || /\.local$/i.test(h)) refuse('tailscaleHost must be a name ending in .ts.net');
		return { tailscaleHost: h };
	};
	const originsFor = (port) => {
		const o = [`http://localhost:${port}`];
		const { tailscaleHost } = config();
		if (tailscaleHost) o.push(`https://${tailscaleHost}`);
		return o;
	};
	const loadKey = () => {
		const k = readJson(file('key'));
		if (!k) return null;
		if (k.v !== 1 || typeof k.credentialId !== 'string' || typeof k.spki !== 'string' || typeof k.rpId !== 'string' || typeof k.origin !== 'string' || typeof k.counterRequired !== 'boolean' || ![0, 1].includes(k.be) || ![0, 1].includes(k.bs)) refuse('the key file is not one this build wrote');
		const host = new URL(k.origin).hostname;
		if (host !== k.rpId || /\.local$/i.test(host) || !(host === 'localhost' || host.endsWith('.ts.net'))) refuse('the key was not enrolled at a page this build serves');
		return deps.expectedRpId ? { ...k, rpId: deps.expectedRpId } : k;
	};
	const loadState = () => {
		const s = readJson(file('state'));
		if (s === null) return { v: 1, counter: 0, pending: {}, approvals: {}, spent: {}, enroll: null };
		if (s.v !== 1 || !s.pending || !s.approvals || !s.spent || !Number.isInteger(s.counter)) refuse('the state file is not one this build wrote');
		return s;
	};
	const withLock = (fn) => {
		fs.mkdirSync(dir, { recursive: true });
		dirOk();
		const lock = file('lock');
		const start = Date.now();
		for (;;) {
			try { fs.closeSync(fs.openSync(lock, 'wx', 0o600)); break; } catch (e) {
				if (e.code !== 'EEXIST') throw e;
				const st = fs.lstatSync(lock, { throwIfNoEntry: false });
				if (st && Date.now() - st.mtimeMs > LOCK_STALE_MS) { fs.rmSync(lock, { force: true }); continue; }
				if (Date.now() - start > LOCK_WAIT_MS) refuse('another approval is writing; try again');
				sleep(25);
			}
		}
		try { return fn(); } finally { fs.rmSync(lock, { force: true }); }
	};
	const prune = (s) => {
		const t = now();
		for (const m of ['pending', 'approvals', 'spent']) for (const [c, v] of Object.entries(s[m])) if ((m === 'spent' ? v : v.expiresAt) < t) delete s[m][c];
		if (s.enroll && s.enroll.expiresAt < t) s.enroll = null;
		return s;
	};
	const guarded = (fn) => { try { return fn(); } catch (e) { if (e instanceof Refuse) return { ok: false, why: e.message }; throw e; } };

	/** The facts a request holds, read live. */
	const facts = (action) => {
		const g = git(action.cwd);
		const root = g.repoRoot;
		const out = { ...g, closureSha256: closureSha256(root, action.files.map((f) => path.resolve(action.cwd, f))), worktreeDirtySha256: worktreeDirtySha256(root) };
		return out;
	};

	return {
		home, dir, originsFor, config,
		status() {
			return guarded(() => {
				const exists = dirOk();
				const key = exists ? loadKey() : null;
				const s = exists ? prune(loadState()) : null;
				return { ok: true, enrolled: Boolean(key), rpId: key ? key.rpId : null, counterRequired: key ? key.counterRequired : null, rolledBack: exists && rolledBack(), pending: s ? Object.keys(s.pending).length : 0, approvals: s ? Object.keys(s.approvals).length : 0 };
			});
		},
		/** Start an enrollment: a one-time challenge the page's create() call answers. */
		beginEnroll() {
			return guarded(() => withLock(() => {
				if (rolledBack()) refuse('the rollback file is there');
				if (loadKey()) refuse('a key is already enrolled; the owner removes the key file to enroll again');
				const s = prune(loadState());
				const challenge = b64u(crypto.randomBytes(32));
				s.enroll = { challenge, expiresAt: now() + TTL_MS };
				writeAtomic(file('state'), s);
				return { ok: true, challenge };
			}));
		},
		finishEnroll(attestation, port) {
			return guarded(() => withLock(() => {
				if (rolledBack()) refuse('the rollback file is there');
				if (loadKey()) refuse('a key is already enrolled');
				const s = prune(loadState());
				if (!s.enroll) refuse('no enrollment is waiting');
				const got = checkAttestation({ attestation, challenge: s.enroll.challenge, origins: originsFor(port) });
				if (got.why) refuse(got.why);
				fs.mkdirSync(dir, { recursive: true });
				writeAtomic(file('key'), { v: 1, credentialId: got.credentialId, spki: got.spki, be: got.be, bs: got.bs, counterRequired: got.counterRequired, rpId: got.rpId, origin: got.origin, enrolledAt: now() });
				s.enroll = null;
				s.counter = 0;
				writeAtomic(file('state'), s);
				return { ok: true, counterRequired: got.counterRequired, rpId: got.rpId };
			}));
		},
		/** Write one pending request for an action; returns its challenge and what the page shows. */
		request(action) {
			return guarded(() => withLock(() => {
				if (rolledBack()) refuse('the rollback file is there');
				const key = loadKey();
				if (!key) refuse('no key is enrolled yet (node kit-approve.cjs enroll)');
				const why = banReason(action.kind, action.args);
				if (why) refuse(why);
				const t = now();
				let payload;
				let displayCmd;
				if (action.kind === 'owner-act') {
					const g = ownerActGit(action.cwd);
					const act = action.act || (action.args.length === 1 ? action.args[0] : action.args.join(' '));
					payload = { v: SCHEMA, kind: 'owner-act', act, argsHash: argsHashOf([act]), repoRoot: g.repoRoot, repoCommonDirSha256: g.repoCommonDirSha256, baseSha: g.baseSha, headSha: g.headSha, baseRef: g.baseRef, issuedAt: t, expiresAt: t + TTL_MS, nonce: b64u(crypto.randomBytes(16)) };
					displayCmd = act.slice(0, 300);
				} else {
					const f = facts(action);
					payload = { v: SCHEMA, kind: action.kind, argsHash: argsHashOf(action.args), repoRoot: f.repoRoot, headSha: f.headSha, baseRef: f.baseRef, closureSha256: f.closureSha256, worktreeDirtySha256: f.worktreeDirtySha256, issuedAt: t, expiresAt: t + TTL_MS, nonce: b64u(crypto.randomBytes(16)) };
					displayCmd = action.args.join(' ').slice(0, 300);
				}
				const challenge = challengeOf(payload);
				const s = prune(loadState());
				s.pending[challenge] = { payload, expiresAt: payload.expiresAt, display: { kind: action.kind, command: displayCmd } };
				writeAtomic(file('state'), s);
				return { ok: true, challenge, payload, rpId: key.rpId, credentialId: key.credentialId };
			}));
		},
		pendingOf(challenge) {
			return guarded(() => {
				if (!dirOk() || rolledBack()) return { ok: false, why: 'nothing is waiting' };
				const key = loadKey();
				const s = prune(loadState());
				const c = challenge || Object.keys(s.pending).sort((a, b) => s.pending[b].payload.issuedAt - s.pending[a].payload.issuedAt)[0];
				const p = c && s.pending[c];
				if (!key || !p) return { ok: false, why: 'nothing is waiting' };
				return { ok: true, challenge: c, display: p.display, payload: p.payload, rpId: key.rpId, credentialId: key.credentialId };
			});
		},
		/** The owner's signed answer: every check, then one locked atomic write of the counter, the spent challenge and the yes. */
		submit(assertion, port) {
			return guarded(() => withLock(() => {
				if (rolledBack()) refuse('the rollback file is there');
				const key = loadKey();
				if (!key) refuse('no key is enrolled');
				const s = prune(loadState());
				const clientRaw = fromB64u(assertion && assertion.response && assertion.response.clientDataJSON);
				let challenge = null;
				try { challenge = JSON.parse(clientRaw.toString('utf8')).challenge; } catch { refuse('clientDataJSON is not JSON'); }
				if (typeof challenge !== 'string') refuse('no challenge in the assertion');
				if (s.spent[challenge]) refuse('this challenge was already used');
				const p = s.pending[challenge];
				if (!p) refuse('no request is waiting for this challenge');
				const { payload } = p;
				if (challengeOf(payload) !== challenge) refuse('the stored request does not match its challenge');
				const t = now();
				if (payload.expiresAt - payload.issuedAt > TTL_MS || t > payload.expiresAt || t < payload.issuedAt - SKEW_MS) refuse('the request is outside its 30 minutes');
				if (assertion.rawId !== undefined && assertion.rawId !== key.credentialId) refuse('the credential is not the enrolled one');
				if (assertion.id !== undefined && assertion.id !== key.credentialId) refuse('the credential is not the enrolled one');
				const got = checkAssertion({ assertion, challenge, key, rpId: key.rpId, origins: [key.origin] });
				if (got.why) refuse(got.why);
				if (port !== undefined && !originsFor(port).includes(key.origin)) refuse('the enrolled page is not one this server serves');
				const bad = counterVerdict({ stored: s.counter, counterRequired: key.counterRequired, enrolledBe: key.be, be: got.be, bs: got.bs, signCount: got.signCount });
				if (bad) refuse(bad);
				// The yes holds only for the repo as it was asked: read it again now, after the tap.
				if (payload.kind === 'owner-act') {
					const live = ownerActGit(payload.repoRoot);
					if (live.repoCommonDirSha256 !== payload.repoCommonDirSha256 || live.headSha !== payload.headSha || live.baseSha !== payload.baseSha) {
						refuse('the repo moved while the request waited');
					}
				} else {
					const live = git(payload.repoRoot);
					if (live.repoRoot !== payload.repoRoot || live.headSha !== payload.headSha || live.baseRef !== payload.baseRef) refuse('the repo moved while the request waited');
				}
				fault('verified');
				delete s.pending[challenge];
				s.spent[challenge] = payload.expiresAt;
				const { authenticatorData, clientDataJSON, signature } = assertion.response;
				s.approvals[challenge] = { payload, approvedAt: t, expiresAt: payload.expiresAt, assertion: { authenticatorData, clientDataJSON, signature } };
				s.counter = got.signCount;
				fault('before-write');
				writeAtomic(file('state'), s);
				if (payload.kind === 'owner-act') {
					const rDir = file('receipts');
					fs.mkdirSync(rDir, { recursive: true });
					const rDirSt = fs.lstatSync(rDir);
					if (rDirSt.isSymbolicLink() || !rDirSt.isDirectory()) refuse('the receipts folder is a link or not a folder');
					const receipt = {
						v: SCHEMA,
						kind: 'owner-act',
						challenge,
						approvedAt: t,
						spki: key.spki,
						credentialId: key.credentialId,
						rpId: key.rpId,
						origin: key.origin,
						payload,
						assertion: { authenticatorData, clientDataJSON, signature },
					};
					writeAtomic(path.join(rDir, `${challenge}.json`), receipt);
				}
				fault('after-write');
				emitApproveShadow({ at: new Date(t).toISOString(), canary: false, action: 'submit', decision: 'allow', verified: true, kind: payload.kind, hookFault: false }, { filePath: deps.shadowLogPath, mode: deps.shadowMode });
				emitShadowTelemetry({ at: new Date(t).toISOString(), canary: false, shadowId: 'shadow-101-m7-approve', ok: true, fp: 0, hookFault: false }, { filePath: deps.telemetryLogPath, mode: deps.shadowMode });
				return { ok: true, challenge };
			}));
		},
		/** The newest live approval for exactly this action, repo and bytes, or null. */
		approvalOf(action) {
			try {
				if (!dirOk() || rolledBack()) return null;
				const key = loadKey();
				if (!key) return null;
				const s = prune(loadState());
				const argsHash = argsHashOf(action.args);
				const t = now();
				// A yes counts only with the owner's signature over its challenge: a record written into the state file by hand is void.
				const signedFor = (ch, a) => Boolean(a && typeof a === 'object' && !checkAssertion({ assertion: { response: a }, challenge: ch, key, rpId: key.rpId, origins: [key.origin] }).why);
				const live = Object.entries(s.approvals).filter(([ch, { payload: p, expiresAt, assertion }]) => p.v === SCHEMA && p.kind === action.kind && p.argsHash === argsHash && t <= expiresAt && t <= p.expiresAt && p.expiresAt - p.issuedAt <= TTL_MS && challengeOf(p) === ch && signedFor(ch, assertion));
				if (!live.length) return null;
				const f = facts(action);
				let best = null;
				for (const [challenge, { payload: p, approvedAt }] of live) {
					if (p.repoRoot === f.repoRoot && p.headSha === f.headSha && p.baseRef === f.baseRef && p.closureSha256 === f.closureSha256 && p.worktreeDirtySha256 === f.worktreeDirtySha256) {
						if (!best || approvedAt > best.approvedAt) best = { challenge, approvedAt };
					}
				}
				if (best) emitApproveShadow({ at: new Date(t).toISOString(), canary: false, action: 'verify', decision: 'allow', verified: true, kind: action.kind, hookFault: false }, { filePath: deps.shadowLogPath, mode: deps.shadowMode });
				return best;
			} catch { return null; }
		},
		/** Whether the owner approved exactly this action, on exactly this repo and these bytes, and the yes is still live. */
		isApproved(action) {
			return Boolean(this.approvalOf(action));
		},
		/** The newest live, unspent, ES256-verified owner-act receipt for one of acts on cwd, or null. */
		ownerActApproval(acts, cwd, { pins = [], spentChallenges = new Set() } = {}) {
			try {
				if (!Array.isArray(acts) || !acts.length || !dirOk() || rolledBack()) return null;
				const key = loadKey();
				if (!key) return null;
				const live = ownerActGit(cwd);
				const t = now();
				const rDir = file('receipts');
				const rSt = fs.lstatSync(rDir, { throwIfNoEntry: false });
				if (!rSt || rSt.isSymbolicLink() || !rSt.isDirectory()) return null;
				const usePins = Array.isArray(pins) && pins.length > 0 ? pins : [spkiSha256(key.spki)];
				let best = null;
				for (const name of fs.readdirSync(rDir).filter((n) => n.endsWith('.json')).sort()) {
					const f = path.join(rDir, name);
					let receipt;
					try { receipt = readJson(f); } catch { continue; }
					if (!receipt || typeof receipt.challenge !== 'string' || spentChallenges.has(receipt.challenge)) continue;
					const v = verifyOwnerActReceipt({
						receipt,
						acts,
						expectedBaseSha: live.baseSha,
						expectedCommonDirSha256: live.repoCommonDirSha256,
						pins: usePins,
						now: t,
						checkExpiry: true,
					});
					if (!v.ok) continue;
					if (!best || v.approvedAt > best.approvedAt) {
						best = { challenge: v.challenge, act: v.act, approvedAt: v.approvedAt, receipt };
					}
				}
				return best;
			} catch { return null; }
		},
	};
}

/** The hook's question: the live approval ({ challenge, approvedAt }) for this call, or null. Any trouble answers null. */
function ownerApproval(input, kind) {
	try {
		const t = input && input.tool_input;
		const tool = String((input && input.tool_name) || '');
		if (!['Bash', 'PowerShell'].includes(tool) || !t || typeof t.command !== 'string' || !input.cwd) return null;
		const action = actionOf(kind, parseCommand(t.command), input.cwd);
		return action ? production().approvalOf(action) : null;
	} catch { return null; }
}

/** The hook's question: did the owner tap yes for this call? Any trouble answers no. */
function ownerApproved(input, kind) {
	return Boolean(ownerApproval(input, kind));
}
let prod = null;
const production = () => prod || (prod = makeApprover());

// ---- the ceremony page and its loopback server -------------------------------------------------------------------

const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
const jsonForScript = (v) => JSON.stringify(v).replace(/</g, '\\u003c').replace(/>/g, '\\u003e').replace(/&/g, '\\u0026').replace(/\u2028/g, '\\u2028').replace(/\u2029/g, '\\u2029');

const PAGE_JS = `
const d = JSON.parse(document.getElementById('d').textContent);
const out = document.getElementById('out');
const u8 = (s) => Uint8Array.from(atob(s.replace(/-/g, '+').replace(/_/g, '/')), (c) => c.charCodeAt(0));
const b64u = (buf) => btoa(String.fromCharCode(...new Uint8Array(buf))).replace(/\\+/g, '-').replace(/\\//g, '_').replace(/=+$/, '');
document.getElementById('go').addEventListener('click', async () => {
  out.textContent = 'Waiting for your passkey...';
  try {
    let body;
    if (d.mode === 'enroll') {
      const c = await navigator.credentials.create({ publicKey: { challenge: u8(d.challenge), rp: { id: d.rpId, name: 'Kit approve' }, user: { id: u8(d.userId), name: 'owner', displayName: 'Owner' },
        pubKeyCredParams: [{ type: 'public-key', alg: -7 }], authenticatorSelection: { userVerification: 'required', residentKey: 'preferred' }, attestation: 'none', timeout: 120000 } });
      const codeEl = document.getElementById('code');
      body = { id: c.id, rawId: b64u(c.rawId), enrollCode: codeEl ? codeEl.value.trim() : '', response: { attestationObject: b64u(c.response.attestationObject), clientDataJSON: b64u(c.response.clientDataJSON) } };
    } else {
      const c = await navigator.credentials.get({ publicKey: { challenge: u8(d.challenge), rpId: d.rpId, allowCredentials: [{ type: 'public-key', id: u8(d.credentialId) }], userVerification: 'required', timeout: 120000 } });
      body = { id: c.id, rawId: b64u(c.rawId), response: { authenticatorData: b64u(c.response.authenticatorData), clientDataJSON: b64u(c.response.clientDataJSON), signature: b64u(c.response.signature) } };
    }
    const r = await fetch(d.mode === 'enroll' ? '/enroll' : '/assert', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
    const j = await r.json();
    out.textContent = j.ok ? 'Done. You can close this page.' : 'Refused: ' + j.why;
  } catch (e) { out.textContent = 'Stopped: ' + e.name; }
});`;

/** The ceremony page: action text is escaped, data rides in an inert JSON block, the one script is nonce-gated. */
function pageHtml({ mode, challenge, rpId, credentialId, display, payload, nonce }) {
	const data = { mode, challenge, rpId, credentialId: credentialId || null, userId: b64u(crypto.randomBytes(16)) };
	const rows = mode === 'enroll' ? '<p>Enroll this device as the owner\'s approval key (one time).</p><p><label>Terminal code: <input id="code" type="text" autocomplete="off"></label></p>' : [
		`<p class="k">${esc(display.kind)}</p>`, `<pre>${esc(display.command)}</pre>`,
		`<p>Repo ${esc(payload.repoRoot)}<br>HEAD ${esc(payload.headSha.slice(0, 12))} on ${esc(payload.baseRef)}<br>Valid until ${esc(new Date(payload.expiresAt).toISOString())}</p>`].join('');
	return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Kit approve</title>
<style nonce="${nonce}">body{font:16px system-ui,sans-serif;max-width:40rem;margin:2rem auto;padding:0 1rem}pre{white-space:pre-wrap;word-break:break-all;background:#f3f3f3;padding:.75rem}button{font:inherit;padding:.75rem 1.25rem}.k{font-weight:600}</style></head>
<body><h1>${mode === 'enroll' ? 'Enroll approval key' : 'Approve this action?'}</h1>${rows}<p><button id="go" type="button">${mode === 'enroll' ? 'Enroll with passkey' : 'Approve with passkey'}</button></p><p id="out" role="status"></p>
<script type="application/json" id="d">${jsonForScript(data)}</script><script nonce="${nonce}">${PAGE_JS}</script></body></html>`;
}

/** The loopback server for one ceremony. Binds 127.0.0.1 only; a tailnet name reaches it through tailscale serve. */
function startServer(approver, { port = DEFAULT_PORT, mode = 'approve', enrollCode = '', onDone = () => {} } = {}) {
	const cfg = approver.config();
	const origins = approver.originsFor(port);
	const hosts = new Set([`127.0.0.1:${port}`, `localhost:${port}`, ...(cfg.tailscaleHost ? [cfg.tailscaleHost] : [])]);
	const wantCode = mode === 'enroll' ? String(enrollCode || crypto.randomBytes(4).toString('hex')).trim().toUpperCase() : '';
	const headers = (nonce) => ({
		'cache-control': 'no-store', 'x-content-type-options': 'nosniff', 'referrer-policy': 'no-referrer', 'x-frame-options': 'DENY',
		'content-security-policy': `default-src 'none'; script-src 'nonce-${nonce}'; style-src 'nonce-${nonce}'; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'`,
	});
	const send = (res, code, type, body, nonce = '') => { res.writeHead(code, { ...headers(nonce), 'content-type': type }); res.end(body); };
	const server = http.createServer((req, res) => {
		const host = String(req.headers.host || '').toLowerCase();
		if (!hosts.has(host)) return send(res, 421, 'text/plain', 'wrong host');
		const url = new URL(req.url, 'http://x');
		if (req.method === 'GET' && url.pathname === '/') {
			const nonce = b64u(crypto.randomBytes(16));
			let model;
			if (mode === 'enroll') {
				const b = approver.beginEnroll();
				if (!b.ok) return send(res, 409, 'text/plain', b.why);
				const rpId = new URL(origins.find((o) => new URL(o).host === host || (host.startsWith('127.0.0.1') && o.startsWith('http://localhost'))) || origins[0]).hostname;
				model = { mode, challenge: b.challenge, rpId };
			} else {
				const p = approver.pendingOf(url.searchParams.get('c') || '');
				if (!p.ok) return send(res, 404, 'text/plain', p.why);
				model = { mode, challenge: p.challenge, rpId: p.rpId, credentialId: p.credentialId, display: p.display, payload: p.payload };
			}
			return send(res, 200, 'text/html; charset=utf-8', pageHtml({ ...model, nonce }), nonce);
		}
		const want = mode === 'enroll' ? '/enroll' : '/assert';
		if (req.method === 'POST' && url.pathname === want) {
			const origin = String(req.headers.origin || '');
			if (!origins.includes(origin) || !/^application\/json\b/i.test(String(req.headers['content-type'] || ''))) return send(res, 403, 'application/json', '{"ok":false,"why":"not the owner\'s page"}');
			let size = 0;
			const chunks = [];
			req.on('data', (c) => { size += c.length; if (size > MAX_BODY) req.destroy(); else chunks.push(c); });
			req.on('end', () => {
				let body = null;
				try { body = JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch { /* below */ }
				if (body && mode === 'enroll') {
					const got = typeof body.enrollCode === 'string' ? body.enrollCode.trim().toUpperCase() : '';
					if (got.length !== wantCode.length || !crypto.timingSafeEqual(Buffer.from(got), Buffer.from(wantCode))) {
						return send(res, 403, 'application/json', '{"ok":false,"why":"wrong enrollment code"}');
					}
				}
				const r = !body ? { ok: false, why: 'not JSON' } : mode === 'enroll' ? approver.finishEnroll(body, port) : approver.submit(body, port);
				send(res, r.ok ? 200 : 400, 'application/json', JSON.stringify({ ok: r.ok, why: r.why }));
				if (r.ok) onDone(r);
			});
			return undefined;
		}
		return send(res, 404, 'text/plain', 'not found');
	});
	server.listen(port, '127.0.0.1');
	return server;
}

// ---- the command line ------------------------------------------------------------------------------------------

const HELP = `kit-approve (${SCHEMA}): the owner's yes as a passkey tap
  node kit-approve.cjs status
  node kit-approve.cjs enroll [--port N]
  node kit-approve.cjs approve --kind run-script|test-scope|owner-act [--cwd DIR] [--port N] -- <command words>
Phone: set "tailscaleHost" (a name ending .ts.net) in kit-guard/kit-approve-config.json, then tailscale serve to this port. Never a public tunnel.
`;

function main(argv, out = (s) => process.stdout.write(s)) {
	const dashAt = argv.indexOf('--');
	if ((dashAt > -1 ? argv.slice(0, dashAt) : argv).some((a) => /^-/.test(a) && /funnel|rp-?id|pubkey|origin|^--now|^--home|^--clock|^--resolver/i.test(String(a).split('=')[0]))) { out('refused: that flag is not one this tool takes\n'); return 2; }
	const cmd = argv[0];
	const flag = (name) => { const i = argv.indexOf(name); return i > -1 && i < (argv.indexOf('--') > -1 ? argv.indexOf('--') : argv.length) ? argv[i + 1] : undefined; };
	const port = flag('--port') === undefined ? DEFAULT_PORT : Number(flag('--port'));
	if (!Number.isInteger(port) || port < 1024 || port > 65535) { out('refused: --port must be 1024 to 65535\n'); return 2; }
	const approver = production();
	if (cmd === 'status') { out(`${JSON.stringify(approver.status(), null, 2)}\n`); return 0; }
	if (cmd !== 'enroll' && cmd !== 'approve') { out(HELP); return cmd ? 2 : 0; }
	let server;
	if (cmd === 'enroll') {
		if (!(process.stdin && process.stdin.isTTY && process.stdout && process.stdout.isTTY)) { out('refused: enroll must run from the owner\'s terminal (TTY)\n'); return 1; }
		const s = approver.status();
		if (!s.ok || s.enrolled || s.rolledBack) { out(`refused: ${s.why || (s.enrolled ? 'a key is already enrolled' : 'the rollback file is there')}\n`); return 1; }
		const enrollCode = crypto.randomBytes(4).toString('hex').toUpperCase();
		server = startServer(approver, { port, mode: 'enroll', enrollCode, onDone: () => finish(0) });
		out(`Open http://localhost:${port}/ on this PC, or your .ts.net page, enter code ${enrollCode}, and tap your passkey.\n`);
	} else {
		const dash = argv.indexOf('--');
		const words = dash > -1 ? argv.slice(dash + 1) : [];
		const action = actionOf(flag('--kind'), words, flag('--cwd') || process.cwd());
		if (!action) { out('refused: give --kind run-script|test-scope|owner-act and, after --, one node script, node --test run, or ci-fix owner-act\n'); return 2; }
		const r = approver.request(action);
		if (!r.ok) { out(`refused: ${r.why}\n`); return 1; }
		server = startServer(approver, { port, mode: 'approve', onDone: () => finish(0) });
		out(`Open http://localhost:${port}/?c=${r.challenge} and tap your passkey. Valid for 30 minutes.\n`);
	}
	const timer = setTimeout(() => finish(1), TTL_MS);
	function finish(code) { clearTimeout(timer); server.close(); setTimeout(() => process.exit(code), 100); }
	return undefined;
}

const FROM_SOURCE = path.basename(__dirname) === 'kit-tools' && path.basename(path.dirname(__dirname)) === 'user' && fs.existsSync(path.join(__dirname, '..', '..', 'scripts', 'kit.mjs'));

module.exports = {
	SCHEMA, TTL_MS, KINDS, DEFAULT_PORT, OWNER_ACT_RE,
	// The hook's call: one input and a kind. A third argument is ignored; nothing here reads an environment variable.
	ownerApproved: (input, kind) => ownerApproved(input, kind),
	ownerApproval: (input, kind) => ownerApproval(input, kind),
	pinnedPubkeySha256,
	isPasskeyRequired,
	verifyOwnerActReceipt,
	spkiSha256,
	liveOwnerActGit,
	ownerActApprovalForHome: (home, acts, cwd, opts) => makeApprover({ home }).ownerActApproval(acts, cwd, opts),
	main,
	// Test-only seam (R3): the launcher and the CLI never reach for it, and only the kit's source copy (user/kit-tools/ beside
	// scripts/kit.mjs) hands it out; an installed copy in a Claude folder exports none.
	testing: FROM_SOURCE ? { makeApprover, canon, challengeOf, argsHashOf, closureSha256, worktreeDirtySha256, counterVerdict, checkAssertion, checkAttestation, cbor, parseCommand, banReason, actionOf, liveGit, liveOwnerActGit, parsePinValue, pinnedPubkeySha256, isPasskeyRequired, verifyOwnerActReceipt, spkiSha256, pageHtml, startServer, esc, FILES, emitApproveShadow, emitShadowTelemetry, SHADOW_CONFIG } : undefined,
};

if (require.main === module) {
	const code = main(process.argv.slice(2));
	if (code !== undefined) process.exitCode = code;
}
