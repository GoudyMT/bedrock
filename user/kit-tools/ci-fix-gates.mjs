#!/usr/bin/env node
// Intake #182 + Addendum 1 (M8 Closeout Gate) + Addendum 2 (M4b Full test-check Pre-Push Parity):
// Mechanical CI-fix gates (M1..M8) with zero external dependencies and fail-closed HMAC custody.
// Exported for direct invocation by U4 (merge-gate.mjs) and U9 (verify.mjs, ci-fix.mjs, recovery-rail.mjs).
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const kitTemp = require('./kit-temp.cjs');

export const CODE_TEST_PATHS = Object.freeze(['scripts', 'user', 'project', 'tests', 'rules', 'kit.config.json']);
export const RECEIPT_MAX_BYTES = 1024;
export const RECEIPT_MAX_TTL_MS = 4 * 60 * 60 * 1000;
export const RECEIPT_SKEW_MS = 60 * 1000;
export const HMAC_KEY_REL = 'kit-guard/hmac.key';
export const USED_NONCES_REL = 'kit-ci-fix/used-nonces.jsonl';
export const DEFAULT_M4B_RECEIPT_REL = 'kit-ci-fix/m4b-receipt.json';
export const ROLLBACK_LATCH_PATH = null;
export const ALLOWLIST_ENV_KEYS = Object.freeze(['PATH', 'SYSTEMROOT', 'COMSPEC', 'PATHEXT', 'WINDIR', 'NODE_ENV']);

const HERE = path.dirname(fileURLToPath(import.meta.url));
const KIT_ROOT = path.resolve(HERE, '..', '..');
const SHA40_RE = /^[0-9a-f]{40}$/i;
const HMAC64_RE = /^[0-9a-f]{64}$/;
const SAFE_REF_RE = /^(?!-)[A-Za-z0-9._/@^~+-]{1,160}$/;
const PRINTABLE_ASCII = /^[\x20-\x7e]*$/;
const PRINTABLE_ASCII_TEXT = /^[\x20-\x7e\r\n]*$/;
const NONCE_RE = /^[A-Za-z0-9._-]{8,128}$/;

// Canonical twin pairs matching scripts/verify.mjs TWINS.
export const CANONICAL_TWINS = Object.freeze([
	...['user/kit-hooks', 'user/kit-tools', 'user/kit-tools/audits'].map((d) => ['project/.claude/safe-spawn.cjs', `${d}/safe-spawn.cjs`]),
	...['ci-digest.mjs', 'owner-yes.cjs', 'kit-temp.cjs', 'plan-graph.mjs'].map((f) => [`project/.claude/${f}`, `user/kit-tools/${f}`]),
	...['pr-body-audit.mjs', 'pr-body-audit-lean.mjs', 'canary-phrase.mjs', 'name-check.mjs', 'no-attribution.mjs', 'version-bump-check.mjs', 'visuals.mjs'].map((f) => [`project/.claude/${f}`, `user/kit-tools/audits/${f}`]),
	...['adr/audit.mjs', 'brainstorm/compile-record.mjs', 'brainstorm/sheet.mjs', 'closeout/answers.mjs', 'closeout/audit.mjs', 'pre-pr-sweep/approve.mjs', 'pre-pr-sweep/audit.mjs', 'pre-pr-sweep/slots.mjs', 'preview-test/audit.mjs', 'release-notes/audit.mjs'].map((f) => [`user/skills/${f}`, `project/.agents/skills/${f}`]),
]);

const GITHOOK_TWINS = Object.freeze([
	['.githooks/pre-commit', 'project/.githooks/pre-commit'],
	['.githooks/pre-push', 'project/.githooks/pre-push'],
	['.githooks/commit-msg', 'project/.githooks/commit-msg'],
]);

const OWNER_TTY_RE = /^(?:project\/)?(?:\.claude|\.githooks|\.agents)(?:\/|$)/i;
const CI_PROTECTED_RE = /^(?:\.github(?:\/|$)|\.kit(?:\/|$)|(?:AGENTS|CLAUDE|CLAUDE\.local)\.md$|standards\/project-adapter\.md$|docs\/untagged-allowlist\.json$)/i;
const CLOSEOUT_FILE_RE = /^docs\/builds\/[^/]+\.closeout\.json$/i;
const JS_CODE_RE = /\.(?:[cm]?js|[cm]?ts)$/i;
const TEST_FILE_RE = /^(?:tests?\/|__tests__\/).*\.(?:test|spec)\.[cm]?[jt]sx?$/i;

// Single-pass multi-character sanitization patterns (CodeQL js/incomplete-multi-character-sanitization).
const MULTI_CHAR_REPLACE_RE = /\.replace\s*\(\s*\/((?:\\\/|[^/\r\n])+)\/([a-z]*)\s*,\s*(?:''|""|``)\s*\)/g;
const MULTI_CHAR_TOKEN_RE = /<script|<\/script|<\/|<!--|--!?>|\.\.\/|\.\.\\|<iframe|<style|<object|<embed|javascript:/i;
const UNSAFE_SHELL_RE = /\b(?:execSync|exec)\s*\(\s*`[^`]*\$\{|\bspawn(?:Sync)?\s*\([^)]*shell\s*:\s*true/;

function isObject(v) {
	return v !== null && typeof v === 'object' && !Array.isArray(v);
}

function posix(p) {
	return String(p || '').replace(/\\/g, '/').replace(/^\.\//, '');
}

function sha256Hex(input) {
	return crypto.createHash('sha256').update(input).digest('hex');
}

function canonJson(v) {
	if (Array.isArray(v)) return `[${v.map((x) => (x === undefined ? 'null' : canonJson(x))).join(',')}]`;
	if (isObject(v)) {
		return `{${Object.keys(v).filter((k) => v[k] !== undefined).sort().map((k) => `${JSON.stringify(k)}:${canonJson(v[k])}`).join(',')}}`;
	}
	return JSON.stringify(v === undefined ? null : v);
}

const systemLink = (p) => process.platform === 'darwin' && ['/var', '/tmp', '/etc'].includes(p);

function isLinkPath(p) {
	try {
		if (systemLink(p)) return false;
		if (fs.lstatSync(p).isSymbolicLink()) return true;
		fs.readlinkSync(p);
		return true;
	} catch {
		return false;
	}
}

function hasSymlinkAncestor(targetPath, stopAt = null) {
	const abs = path.resolve(targetPath);
	const stop = stopAt ? path.resolve(stopAt) : null;
	const fold = (s) => (process.platform === 'win32' ? s.toLowerCase() : s);
	let cur = abs;
	for (;;) {
		if (isLinkPath(cur)) return true;
		if (stop && fold(cur) === fold(stop)) break;
		const up = path.dirname(cur);
		if (up === cur) break;
		cur = up;
	}
	return false;
}

function gitRun(cwd, args, { timeout = 30000 } = {}) {
	return spawnSync('git', ['-C', path.resolve(cwd), '-c', 'core.fsmonitor=false', '--no-replace-objects', ...args], {
		cwd: path.dirname(process.execPath),
		encoding: 'utf8',
		timeout,
		maxBuffer: 64 * 1024 * 1024,
		shell: false,
		windowsHide: true,
	});
}

function commonDirOf(repoRoot) {
	const r = gitRun(repoRoot, ['rev-parse', '--path-format=absolute', '--git-common-dir']);
	if (r.status !== 0 || !r.stdout.trim()) return null;
	return path.resolve(r.stdout.trim());
}

/**
 * Append a fail-closed gate fault to <commonDir>/kit-guard-open.log without following symlinks.
 */
export function logGateFault(repoRoot, gate, cause) {
	try {
		const common = commonDirOf(repoRoot);
		if (!common || hasSymlinkAncestor(common)) return false;
		const logFile = path.join(common, 'kit-guard-open.log');
		if (isLinkPath(logFile)) return false;
		const st = fs.lstatSync(logFile, { throwIfNoEntry: false });
		if (st && (st.isSymbolicLink() || !st.isFile() || st.nlink !== 1)) return false;
		const row = JSON.stringify({
			at: new Date().toISOString(),
			hook: 'ci-fix-gates',
			gate: String(gate || 'unknown'),
			cause: String(cause || 'unknown').replace(/[^\x20-\x7e]/g, '?').slice(0, 240),
		});
		fs.appendFileSync(logFile, `${row}\n`, 'utf8');
		return true;
	} catch {
		return false;
	}
}

function readSafeRegularAscii(filePath, { maxBytes = RECEIPT_MAX_BYTES, stopAt = null } = {}) {
	const abs = path.resolve(filePath);
	if (hasSymlinkAncestor(abs, stopAt) || isLinkPath(abs)) {
		return { ok: false, exists: true, code: 'SYMLINK_REJECTED', error: `symlink or junction rejected: ${abs}` };
	}
	const st = fs.lstatSync(abs, { throwIfNoEntry: false });
	if (!st) return { ok: false, exists: false, code: 'MISSING_FILE', error: `file is missing: ${abs}` };
	if (st.isSymbolicLink() || !st.isFile()) return { ok: false, exists: true, code: 'NOT_REGULAR_FILE', error: `not a regular file: ${abs}` };
	if (st.nlink !== 1) return { ok: false, exists: true, code: 'HARDLINK_REJECTED', error: `hardlink rejected (nlink=${st.nlink}): ${abs}` };
	if (st.size > maxBytes) return { ok: false, exists: true, code: 'FILE_OVERSIZE', error: `file exceeds ${maxBytes} bytes: ${abs}` };
	const text = fs.readFileSync(abs, 'utf8');
	if (!PRINTABLE_ASCII_TEXT.test(text)) {
		return { ok: false, exists: true, code: 'NON_ASCII_FILE', error: `non-ASCII or control bytes rejected: ${abs}` };
	}
	return { ok: true, exists: true, text };
}

function writeAtomicAscii(filePath, content, { maxBytes = RECEIPT_MAX_BYTES, stopAt = null } = {}) {
	const abs = path.resolve(filePath);
	if (!PRINTABLE_ASCII_TEXT.test(content)) throw new Error('refusing non-ASCII write');
	if (Buffer.byteLength(content, 'utf8') > maxBytes) throw new Error(`content exceeds ${maxBytes} bytes`);
	if (hasSymlinkAncestor(path.dirname(abs), stopAt)) throw new Error(`symlink ancestor rejected: ${path.dirname(abs)}`);
	fs.mkdirSync(path.dirname(abs), { recursive: true, mode: 0o700 });
	if (hasSymlinkAncestor(path.dirname(abs), stopAt)) throw new Error(`symlink ancestor rejected after mkdir: ${path.dirname(abs)}`);
	const pre = fs.lstatSync(abs, { throwIfNoEntry: false });
	if (pre && (pre.isSymbolicLink() || !pre.isFile() || pre.nlink !== 1)) {
		throw new Error(`unsafe target file: ${abs}`);
	}
	const tmp = `${abs}.${process.pid}.${crypto.randomBytes(6).toString('hex')}.tmp`;
	const fd = fs.openSync(tmp, fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_WRONLY, 0o600);
	try {
		fs.writeFileSync(fd, content, 'utf8');
	} finally {
		fs.closeSync(fd);
	}
	try {
		fs.renameSync(tmp, abs);
	} catch (err) {
		try { fs.unlinkSync(tmp); } catch { /* ignore */ }
		throw err;
	}
}

/**
 * Owner-only config rollback check (rollbackLatchPath: null, zero env bypasses).
 * Reads kit.config.json strictly from the trusted base commit via --no-replace-objects.
 */
export function isCiFixGatesDisabled(repoRoot, baseRef) {
	try {
		if (typeof baseRef !== 'string' || !SAFE_REF_RE.test(baseRef)) return false;
		let baseCommit = baseRef;
		if (!SHA40_RE.test(baseCommit)) {
			const resolved = gitRun(repoRoot, ['rev-parse', '--verify', '--quiet', '--end-of-options', `${baseRef}^{commit}`]);
			if (resolved.status !== 0) return false;
			baseCommit = resolved.stdout.trim();
			if (!SHA40_RE.test(baseCommit)) return false;
		}
		const shown = gitRun(repoRoot, ['show', '--end-of-options', `${baseCommit}:kit.config.json`]);
		if (shown.status !== 0 || !shown.stdout) return false;
		const parsed = JSON.parse(shown.stdout);
		return Boolean(isObject(parsed) && parsed.ciFixGates === 'off');
	} catch {
		return false;
	}
}

/**
 * Compute deterministic 64-hex SHA-256 over `git ls-tree -r <ref> -- scripts user project tests rules kit.config.json`.
 * Docs-only edits and docs/builds/*.closeout.json sit outside CODE_TEST_PATHS and preserve this SHA.
 */
export function computeCodeTestsTreeSha(repoRoot, ref = 'HEAD', { paths = CODE_TEST_PATHS } = {}) {
	if (typeof ref !== 'string' || !SAFE_REF_RE.test(ref)) {
		throw new Error(`invalid git ref for codeTestsTreeSha: ${JSON.stringify(ref)}`);
	}
	const resolved = gitRun(repoRoot, ['rev-parse', '--verify', '--quiet', '--end-of-options', `${ref}^{commit}`]);
	if (resolved.status !== 0 || !SHA40_RE.test(resolved.stdout.trim())) {
		throw new Error(`unreadable commit ref ${ref}`);
	}
	const commitSha = resolved.stdout.trim();
	const ls = gitRun(repoRoot, ['ls-tree', '-r', '--full-tree', commitSha, '--', ...paths]);
	if (ls.status !== 0) {
		throw new Error(`git ls-tree failed for ${ref}: ${String(ls.stderr || '').trim()}`);
	}
	return sha256Hex(ls.stdout);
}

/**
 * Build strict allowlist environment for isolated A1 test-check execution (NG #388).
 */
export function buildIsolatedA1Env({ baseEnv = process.env, tempDir, extra = {} } = {}) {
	if (!tempDir || typeof tempDir !== 'string') throw new Error('tempDir is required for buildIsolatedA1Env');
	const out = {};
	const wanted = new Set(ALLOWLIST_ENV_KEYS);
	for (const [k, v] of Object.entries(baseEnv || {})) {
		if (v === undefined) continue;
		const up = k.toUpperCase();
		if (wanted.has(up)) out[up] = String(v);
	}
	const iso = path.resolve(tempDir);
	out.HOME = iso;
	out.USERPROFILE = iso;
	out.TMP = iso;
	out.TEMP = iso;
	out.APPDATA = iso;
	out.LOCALAPPDATA = iso;
	out.XDG_CONFIG_HOME = iso;
	out.GIT_CONFIG_NOSYSTEM = '1';
	out.GIT_CONFIG_GLOBAL = '/dev/null';
	out.GIT_TERMINAL_PROMPT = '0';
	out.GIT_CONFIG_COUNT = '1';
	out.GIT_CONFIG_KEY_0 = 'credential.helper';
	out.GIT_CONFIG_VALUE_0 = '';
	for (const [k, v] of Object.entries(extra || {})) {
		if (v !== undefined) out[k] = String(v);
	}
	return out;
}

// ============================================================================
// M6: Pinned HMAC Custody & Nonce Replay Guard
// ============================================================================

export function hmacKeyPathFor(repoRoot) {
	const common = commonDirOf(repoRoot);
	if (!common) throw new Error('cannot resolve git common dir for hmac.key');
	return path.join(common, HMAC_KEY_REL);
}

export function readHmacKey(repoRoot, { keyPath = null } = {}) {
	try {
		const target = keyPath ? path.resolve(keyPath) : hmacKeyPathFor(repoRoot);
		const common = commonDirOf(repoRoot);
		const stopAt = keyPath ? null : common;
		if (hasSymlinkAncestor(target, stopAt) || isLinkPath(target)) return null;
		const st = fs.lstatSync(target, { throwIfNoEntry: false });
		if (!st || st.isSymbolicLink() || !st.isFile() || st.nlink !== 1 || st.size !== 32) return null;
		const buf = fs.readFileSync(target);
		return buf.length === 32 ? buf : null;
	} catch {
		return null;
	}
}

export function ensureHmacKey(repoRoot, { keyPath = null } = {}) {
	const existing = readHmacKey(repoRoot, { keyPath });
	if (existing) return existing;
	const target = keyPath ? path.resolve(keyPath) : hmacKeyPathFor(repoRoot);
	const common = commonDirOf(repoRoot);
	const stopAt = keyPath ? null : common;
	if (hasSymlinkAncestor(path.dirname(target), stopAt) || isLinkPath(target)) {
		throw new Error(`refusing to create hmac.key through symlink: ${target}`);
	}
	const st = fs.lstatSync(target, { throwIfNoEntry: false });
	if (st) {
		throw new Error(`existing hmac.key is invalid or unsafe: ${target}`);
	}
	fs.mkdirSync(path.dirname(target), { recursive: true, mode: 0o700 });
	const buf = crypto.randomBytes(32);
	const fd = fs.openSync(target, fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_WRONLY, 0o600);
	try {
		fs.writeFileSync(fd, buf);
	} finally {
		fs.closeSync(fd);
	}
	return buf;
}

export function signGateReceipt(payload, key) {
	if (!isObject(payload)) throw new TypeError('receipt payload must be an object');
	if (!key || !(Buffer.isBuffer(key) || typeof key === 'string')) {
		throw new Error('HMAC signing key is required');
	}
	const body = { ...payload, alg: 'hmac-sha256' };
	delete body.hmac;
	const mac = crypto.createHmac('sha256', key).update(canonJson(body), 'utf8').digest('hex');
	return { ...body, hmac: mac };
}

/**
 * Strict 64-hex HMAC verification BEFORE crypto.timingSafeEqual (never throws on truncated/forged/non-hex HMAC).
 */
export function verifyGateReceiptHmac(doc, key) {
	try {
		if (!isObject(doc)) return false;
		if (doc.alg !== 'hmac-sha256') return false;
		if (typeof doc.hmac !== 'string' || !HMAC64_RE.test(doc.hmac)) return false;
		if (!key || !(Buffer.isBuffer(key) || typeof key === 'string')) return false;
		const body = { ...doc };
		delete body.hmac;
		const expected = crypto.createHmac('sha256', key).update(canonJson(body), 'utf8').digest();
		const got = Buffer.from(doc.hmac, 'hex');
		if (got.length !== 32 || expected.length !== 32 || got.length !== expected.length) return false;
		return crypto.timingSafeEqual(got, expected);
	} catch {
		return false;
	}
}

export function isNonceUsed(repoRoot, nonce, { nonceLogPath = null } = {}) {
	if (typeof nonce !== 'string' || !NONCE_RE.test(nonce)) return { ok: false, used: true, error: 'invalid nonce format' };
	const common = commonDirOf(repoRoot);
	const file = nonceLogPath ? path.resolve(nonceLogPath) : (common ? path.join(common, USED_NONCES_REL) : null);
	if (!file) return { ok: false, used: true, error: 'cannot resolve nonce log path' };
	const stopAt = nonceLogPath ? null : common;
	const read = readSafeRegularAscii(file, { maxBytes: 1024 * 1024, stopAt });
	if (!read.exists) return { ok: true, used: false };
	if (!read.ok) return { ok: false, used: true, error: read.error };
	for (const line of read.text.split(/\r?\n/)) {
		if (!line.trim()) continue;
		let row;
		try { row = JSON.parse(line); } catch { return { ok: false, used: true, error: 'corrupt used-nonces.jsonl' }; }
		if (row && row.nonce === nonce) return { ok: true, used: true };
	}
	return { ok: true, used: false };
}

export function checkAndConsumeNonce(repoRoot, nonce, { nonceLogPath = null } = {}) {
	const check = isNonceUsed(repoRoot, nonce, { nonceLogPath });
	if (!check.ok) return { ok: false, replayed: false, error: check.error };
	if (check.used) return { ok: false, replayed: true, error: `nonce ${nonce} was already consumed` };
	const common = commonDirOf(repoRoot);
	const file = nonceLogPath ? path.resolve(nonceLogPath) : path.join(common, USED_NONCES_REL);
	const stopAt = nonceLogPath ? null : common;
	if (hasSymlinkAncestor(path.dirname(file), stopAt) || isLinkPath(file)) {
		return { ok: false, replayed: false, error: `unsafe nonce log path: ${file}` };
	}
	fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
	const st = fs.lstatSync(file, { throwIfNoEntry: false });
	if (st && (st.isSymbolicLink() || !st.isFile() || st.nlink !== 1)) {
		return { ok: false, replayed: false, error: `unsafe nonce log file: ${file}` };
	}
	const entry = JSON.stringify({ at: new Date().toISOString(), nonce });
	fs.appendFileSync(file, `${entry}\n`, { encoding: 'utf8', mode: 0o600 });
	return { ok: true, replayed: false };
}

// ============================================================================
// M4b: Full test-check Pre-Push Parity Gate (Addendum 2)
// ============================================================================

/**
 * Validate test-check CLI arguments for M4b full pre-push parity.
 * Rejects --static-only, --a1-only, --slice, and --budget.
 */
export function validateTestCheckFlags(argv) {
	const args = Array.isArray(argv) ? argv.map(String) : [];
	const errors = [];
	for (const arg of args) {
		if (arg === '--static-only') errors.push('M4b forbids --static-only pre-push');
		if (arg === '--a1-only') errors.push('M4b forbids --a1-only sans full static+A1 pre-push');
		if (arg === '--slice' || arg.startsWith('--slice=')) errors.push('M4b forbids --slice pre-push');
		if (arg === '--budget' || arg.startsWith('--budget=')) errors.push('M4b forbids --budget pre-push');
	}
	return { ok: errors.length === 0, errors };
}

export function mintM4bReceipt({
	repoRoot,
	baseSha,
	headSha = null,
	codeTestsTreeSha = null,
	key = null,
	receiptPath = null,
	mode = 'full',
	staticChecked = true,
	a1Checked = true,
	plantedChecked = true,
	slice = null,
	budget = null,
	deadlineHit = false,
	findingsCount = 0,
	exitCode = 0,
	issuedAt = new Date().toISOString(),
	nonce = crypto.randomBytes(16).toString('hex'),
} = {}) {
	const signingKey = key || ensureHmacKey(repoRoot);
	const resolvedHead = headSha || gitRun(repoRoot, ['rev-parse', '--verify', '--quiet', 'HEAD']).stdout.trim();
	const resolvedTree = codeTestsTreeSha || computeCodeTestsTreeSha(repoRoot, 'HEAD');
	const doc = signGateReceipt({
		mode,
		baseSha: String(baseSha || ''),
		headSha: String(resolvedHead || ''),
		codeTestsTreeSha: String(resolvedTree || ''),
		staticChecked: Boolean(staticChecked),
		a1Checked: Boolean(a1Checked),
		plantedChecked: Boolean(plantedChecked),
		slice,
		budget,
		deadlineHit: Boolean(deadlineHit),
		findingsCount: Number(findingsCount),
		exitCode: Number(exitCode),
		issuedAt: String(issuedAt),
		nonce: String(nonce),
	}, signingKey);
	if (receiptPath) {
		const common = repoRoot ? commonDirOf(repoRoot) : null;
		const stopAt = common && path.resolve(receiptPath).startsWith(common) ? common : null;
		writeAtomicAscii(receiptPath, `${JSON.stringify(doc)}\n`, { maxBytes: RECEIPT_MAX_BYTES, stopAt });
	}
	return doc;
}

/**
 * Verify an M4b full test-check parity receipt object.
 * Strict 64-hex HMAC validation runs BEFORE crypto.timingSafeEqual.
 */
export function verifyM4bReceipt(doc, {
	key,
	expectedBaseSha = null,
	expectedCodeTestsTreeSha = null,
	allowA1Only = false,
	maxAgeMs = RECEIPT_MAX_TTL_MS,
	nowMs = Date.now(),
} = {}) {
	const errors = [];
	if (!isObject(doc)) return { ok: false, errors: ['receipt is not a JSON object'] };
	const serialized = JSON.stringify(doc);
	if (!PRINTABLE_ASCII.test(serialized)) errors.push('receipt contains non-ASCII or control characters');
	if (Buffer.byteLength(serialized, 'utf8') > RECEIPT_MAX_BYTES) errors.push(`receipt exceeds ${RECEIPT_MAX_BYTES} bytes`);

	// Strict 64-hex validation BEFORE crypto.timingSafeEqual.
	if (typeof doc.hmac !== 'string' || !HMAC64_RE.test(doc.hmac)) {
		errors.push('receipt hmac must be strict 64 lowercase hex');
	} else if (!verifyGateReceiptHmac(doc, key)) {
		errors.push('receipt HMAC verification failed');
	}

	if (allowA1Only) {
		if (doc.mode !== 'full' && doc.mode !== 'a1-only') errors.push(`unsupported receipt mode: ${JSON.stringify(doc.mode)}`);
		if (doc.mode === 'full' && doc.staticChecked !== true) errors.push('full receipt requires staticChecked: true');
		if (doc.a1Checked !== true) errors.push('receipt requires a1Checked: true');
	} else {
		if (doc.mode !== 'full') errors.push(`M4b requires mode==="full", got ${JSON.stringify(doc.mode)}`);
		if (doc.staticOnly === true) errors.push('M4b rejects staticOnly receipts');
		if (doc.a1Only === true) errors.push('M4b rejects a1Only receipts');
		if (doc.staticChecked !== true) errors.push('M4b requires staticChecked: true');
		if (doc.a1Checked !== true) errors.push('M4b requires a1Checked: true');
		if (doc.plantedChecked !== true) errors.push('M4b requires plantedChecked: true');
	}

	if (doc.slice !== null) errors.push('M4b rejects sliced test-check receipts (--slice)');
	if (doc.budget !== null) errors.push('M4b rejects budgeted test-check receipts (--budget)');
	if (doc.deadlineHit !== false) errors.push('M4b rejects deadlineHit: true receipts');
	if (doc.findingsCount !== 0) errors.push(`receipt has findingsCount=${JSON.stringify(doc.findingsCount)}`);
	if (doc.exitCode !== 0) errors.push(`receipt has exitCode=${JSON.stringify(doc.exitCode)}`);

	if (typeof doc.baseSha !== 'string' || !SHA40_RE.test(doc.baseSha)) errors.push('baseSha must be 40-hex');
	else if (expectedBaseSha && doc.baseSha.toLowerCase() !== String(expectedBaseSha).toLowerCase()) {
		errors.push(`baseSha mismatch (${doc.baseSha} != ${expectedBaseSha})`);
	}

	if (typeof doc.codeTestsTreeSha !== 'string' || !HMAC64_RE.test(doc.codeTestsTreeSha)) {
		errors.push('codeTestsTreeSha must be 64-hex');
	} else if (expectedCodeTestsTreeSha && doc.codeTestsTreeSha !== expectedCodeTestsTreeSha) {
		errors.push(`stale codeTestsTreeSha (${doc.codeTestsTreeSha.slice(0, 12)} != ${expectedCodeTestsTreeSha.slice(0, 12)})`);
	}

	if (typeof doc.nonce !== 'string' || !NONCE_RE.test(doc.nonce)) errors.push('nonce is missing or invalid');

	const issMs = typeof doc.issuedAt === 'string' ? Date.parse(doc.issuedAt) : Number.NaN;
	if (Number.isNaN(issMs)) errors.push('issuedAt is not a valid ISO timestamp');
	else {
		if (issMs > nowMs + RECEIPT_SKEW_MS) errors.push('receipt issuedAt is in the future');
		if (nowMs - issMs > maxAgeMs) errors.push('receipt has expired');
	}

	return { ok: errors.length === 0, errors };
}

/**
 * M4b Pre-Push Parity Gate: skips docs-only diffs (HEAD codeTestsTreeSha === base codeTestsTreeSha),
 * requires fresh full HMAC receipt bound to codeTestsTreeSha otherwise, repeatable, fail-closed + logged.
 */
export function checkM4bPrePushParity(repoRoot, {
	baseSha,
	headRef = 'HEAD',
	receipt = null,
	receiptPath = null,
	key = null,
	maxAgeMs = RECEIPT_MAX_TTL_MS,
	nowMs = Date.now(),
	log = true,
} = {}) {
	const root = path.resolve(repoRoot);
	const fail = (code, errors) => {
		if (log) logGateFault(root, 'M4b', `${code}: ${errors.join('; ')}`);
		return { ok: false, gate: 'M4b', skipped: false, code, errors };
	};

	let baseCommit;
	try {
		if (typeof baseSha !== 'string' || !SAFE_REF_RE.test(baseSha)) throw new Error('missing or invalid baseSha');
		const br = gitRun(root, ['rev-parse', '--verify', '--quiet', '--end-of-options', `${baseSha}^{commit}`]);
		if (br.status !== 0 || !SHA40_RE.test(br.stdout.trim())) throw new Error(`unreadable base commit ${baseSha}`);
		baseCommit = br.stdout.trim();
	} catch (err) {
		return fail('TREE_UNREADABLE', [String(err.message || err)]);
	}

	if (isCiFixGatesDisabled(root, baseCommit)) {
		logGateFault(root, 'M4b', `DISABLED_BY_CONFIG: ciFixGates=off in ${baseCommit.slice(0, 12)}:kit.config.json`);
		return { ok: true, gate: 'M4b', skipped: true, code: 'DISABLED_BY_CONFIG', errors: [] };
	}

	let baseTreeSha;
	let headTreeSha;
	try {
		baseTreeSha = computeCodeTestsTreeSha(root, baseCommit);
		headTreeSha = computeCodeTestsTreeSha(root, headRef);
	} catch (err) {
		return fail('TREE_UNREADABLE', [String(err.message || err)]);
	}

	if (headTreeSha === baseTreeSha) {
		return { ok: true, gate: 'M4b', skipped: true, code: 'SKIP_DOCS_ONLY_DIFF', codeTestsTreeSha: headTreeSha, errors: [] };
	}

	const signingKey = key || readHmacKey(root);
	if (!signingKey) return fail('MISSING_HMAC_KEY', ['pinned hmac.key is missing or unsafe']);

	let doc = receipt;
	if (!doc) {
		const common = commonDirOf(root);
		const file = receiptPath ? path.resolve(receiptPath) : (common ? path.join(common, DEFAULT_M4B_RECEIPT_REL) : null);
		if (!file) return fail('MISSING_RECEIPT', ['cannot resolve M4b receipt path']);
		const stopAt = receiptPath ? null : common;
		const read = readSafeRegularAscii(file, { maxBytes: RECEIPT_MAX_BYTES, stopAt });
		if (!read.ok) return fail(read.code || 'RECEIPT_UNREADABLE', [read.error]);
		try {
			doc = JSON.parse(read.text);
		} catch {
			return fail('CORRUPT_RECEIPT', [`corrupt JSON in ${file}`]);
		}
	}

	const verified = verifyM4bReceipt(doc, {
		key: signingKey,
		expectedBaseSha: baseCommit,
		expectedCodeTestsTreeSha: headTreeSha,
		allowA1Only: false,
		maxAgeMs,
		nowMs,
	});
	if (!verified.ok) return fail('INVALID_RECEIPT', verified.errors);
	return { ok: true, gate: 'M4b', skipped: false, code: 'PASS', codeTestsTreeSha: headTreeSha, errors: [] };
}

// ============================================================================
// M1: Twin Drift Gate
// ============================================================================

export function checkM1Twins(repoRoot, { pairs = CANONICAL_TWINS, githookPairs = GITHOOK_TWINS } = {}) {
	const root = path.resolve(repoRoot);
	const drifted = [];
	const warnings = [];
	const errors = [];
	let checked = 0;

	const inspectPair = (srcRel, dstRel, warnOnly) => {
		const aPath = path.join(root, srcRel);
		const bPath = path.join(root, dstRel);
		const aStat = fs.lstatSync(aPath, { throwIfNoEntry: false });
		const bStat = fs.lstatSync(bPath, { throwIfNoEntry: false });
		if (!aStat && !bStat) return;
		checked++;
		if ((aStat && aStat.isSymbolicLink()) || (bStat && bStat.isSymbolicLink()) || isLinkPath(aPath) || isLinkPath(bPath)) {
			errors.push(`SYMLINK_REJECTED: ${srcRel} <-> ${dstRel}`);
			return;
		}
		if (!aStat || !bStat || !aStat.isFile() || !bStat.isFile()) {
			const msg = `missing twin: ${srcRel} <-> ${dstRel}`;
			if (warnOnly) warnings.push(msg);
			else drifted.push(msg);
			return;
		}
		const aBuf = fs.readFileSync(aPath);
		const bBuf = fs.readFileSync(bPath);
		if (!aBuf.equals(bBuf)) {
			const msg = `twin drift: ${srcRel} != ${dstRel}`;
			if (warnOnly) warnings.push(msg);
			else drifted.push(msg);
		}
	};

	for (const [a, b] of pairs) inspectPair(a, b, false);
	for (const [a, b] of githookPairs) inspectPair(a, b, true);

	return {
		ok: drifted.length === 0 && errors.length === 0,
		gate: 'M1',
		checked,
		drifted,
		warnings,
		errors,
	};
}

// ============================================================================
// M2+M3: Diff-Scoped Zero-Dep Security/Lint Gate (No Local CodeQL CLI)
// ============================================================================

function hasTightLoopGuard(lines, lineIdx) {
	const start = Math.max(0, lineIdx - 4);
	const end = Math.min(lines.length - 1, lineIdx + 4);
	const windowText = lines.slice(start, end + 1).join('\n');
	return /\b(?:while|do)\s*[\({]/.test(windowText) && /\bwhile\s*\([^)]*(?:!==|!=)[^)]*\)/.test(windowText);
}

export function checkM3DiffLint(repoRoot, { baseSha = null, headRef = 'HEAD', files = null } = {}) {
	const root = path.resolve(repoRoot);
	let targets = [];
	if (Array.isArray(files)) {
		targets = files.map(posix);
	} else if (baseSha && SAFE_REF_RE.test(baseSha) && SAFE_REF_RE.test(headRef)) {
		const diff = gitRun(root, ['diff', '--name-only', '--no-renames', '--diff-filter=ACMR', `${baseSha}...${headRef}`]);
		if (diff.status !== 0) {
			return { ok: false, gate: 'M3', scanned: 0, findings: [{ file: '', line: 0, rule: 'M3-diff', message: 'cannot compute diff for M3 lint' }] };
		}
		targets = diff.stdout.split(/\r?\n/).map((s) => posix(s.trim())).filter(Boolean);
	}

	const findings = [];
	let scanned = 0;
	for (const rel of [...new Set(targets)]) {
		if (!JS_CODE_RE.test(rel) || TEST_FILE_RE.test(rel)) continue;
		const abs = path.join(root, rel);
		if (isLinkPath(abs)) continue;
		const st = fs.lstatSync(abs, { throwIfNoEntry: false });
		if (!st || !st.isFile()) continue;
		scanned++;
		const text = fs.readFileSync(abs, 'utf8');
		const lines = text.split(/\r?\n/);
		for (let i = 0; i < lines.length; i++) {
			const line = lines[i];
			const trimmed = line.trim();
			if (!trimmed || trimmed.startsWith('//') || trimmed.startsWith('*')) continue;
			MULTI_CHAR_REPLACE_RE.lastIndex = 0;
			let m;
			while ((m = MULTI_CHAR_REPLACE_RE.exec(line)) !== null) {
				if (MULTI_CHAR_TOKEN_RE.test(m[1]) && !hasTightLoopGuard(lines, i)) {
					findings.push({
						file: rel,
						line: i + 1,
						rule: 'js/incomplete-multi-character-sanitization',
						message: `single-pass multi-character replace without loop guard: ${trimmed.slice(0, 100)}`,
					});
				}
			}
			if (UNSAFE_SHELL_RE.test(line)) {
				findings.push({
					file: rel,
					line: i + 1,
					rule: 'M3-unsafe-shell',
					message: `unsafe shell execution shape: ${trimmed.slice(0, 100)}`,
				});
			}
		}
	}

	return { ok: findings.length === 0, gate: 'M3', scanned, findings };
}

// ============================================================================
// M4: Isolated A1-Only Runner
// ============================================================================

export function runM4A1Only(repoRoot, { baseSha, strict = true, testCheckPath = null, timeoutMs = 120000 } = {}) {
	const root = path.resolve(repoRoot);
	const script = testCheckPath ? path.resolve(testCheckPath) : path.join(KIT_ROOT, 'scripts', 'test-check.mjs');
	if (!fs.existsSync(script) || isLinkPath(script)) {
		return { ok: false, gate: 'M4', exitCode: 2, findings: [], error: `test-check.mjs missing or linked: ${script}` };
	}
	const tempDir = kitTemp.makeTemp('ci-fix-m4-a1-');
	try {
		const env = buildIsolatedA1Env({ baseEnv: process.env, tempDir });
		const args = [script, String(baseSha), '--a1-only', '--json'];
		if (strict) args.push('--strict');
		const r = spawnSync(process.execPath, args, {
			cwd: root,
			env,
			encoding: 'utf8',
			timeout: timeoutMs,
			maxBuffer: 64 * 1024 * 1024,
			shell: false,
			windowsHide: true,
		});
		let parsed = null;
		try { parsed = JSON.parse(r.stdout || '{}'); } catch { parsed = null; }
		return {
			ok: r.status === 0 && Boolean(parsed && parsed.ok),
			gate: 'M4',
			exitCode: r.status ?? 2,
			findings: (parsed && Array.isArray(parsed.findings)) ? parsed.findings : [],
			deadlineHit: Boolean(parsed && parsed.deadlineHit),
			output: `${r.stdout || ''}${r.stderr || ''}`,
		};
	} finally {
		fs.rmSync(tempDir, { recursive: true, force: true });
	}
}

// ============================================================================
// M5: Protected Boundary Classifier
// ============================================================================

export function checkM5ProtectedFiles(changedFiles = []) {
	const files = Array.isArray(changedFiles) ? changedFiles.map(posix).filter(Boolean) : [];
	const ownerTtyHits = [];
	const ciProtectedHits = [];
	for (const f of files) {
		if (OWNER_TTY_RE.test(f)) ownerTtyHits.push(f);
		if (CI_PROTECTED_RE.test(f)) ciProtectedHits.push(f);
	}
	const protectedHits = [...new Set([...ownerTtyHits, ...ciProtectedHits])].sort();
	return {
		ok: protectedHits.length === 0,
		gate: 'M5',
		protectedHits,
		ownerTtyHits: [...new Set(ownerTtyHits)].sort(),
		ciProtectedHits: [...new Set(ciProtectedHits)].sort(),
	};
}

// ============================================================================
// M7: CI-Mirror Script Inventory
// ============================================================================

export function checkM7CiMirror(repoRoot) {
	const root = path.resolve(repoRoot);
	const ciPath = path.join(root, '.github', 'workflows', 'ci.yml');
	if (!fs.existsSync(ciPath) || isLinkPath(ciPath)) {
		return { ok: false, gate: 'M7', scripts: [], missing: [], error: 'ci.yml missing or linked' };
	}
	const text = fs.readFileSync(ciPath, 'utf8');
	const scripts = new Set();
	for (const m of text.matchAll(/\b(?:scripts\/[A-Za-z0-9._-]+\.(?:m?js|cjs)|project\/\.claude\/[A-Za-z0-9._-]+\.(?:m?js|cjs))\b/g)) {
		scripts.add(m[0]);
	}
	const sorted = [...scripts].sort();
	const missing = sorted.filter((rel) => !fs.existsSync(path.join(root, rel)));
	return { ok: missing.length === 0, gate: 'M7', scripts: sorted, missing };
}

// ============================================================================
// M8: Closeout Gate (Addendum 1)
// ============================================================================

export function checkM8CloseoutGate(repoRoot, {
	baseSha,
	headRef = 'HEAD',
	changedFiles = null,
	receipt = null,
	receiptPath = null,
	key = null,
	consumeNonce = false,
	nonceLogPath = null,
	maxAgeMs = RECEIPT_MAX_TTL_MS,
	nowMs = Date.now(),
	log = true,
} = {}) {
	const root = path.resolve(repoRoot);
	const fail = (code, errors) => {
		if (log) logGateFault(root, 'M8', `${code}: ${errors.join('; ')}`);
		return { ok: false, gate: 'M8', skipped: false, code, errors };
	};

	let baseCommit;
	try {
		if (typeof baseSha !== 'string' || !SAFE_REF_RE.test(baseSha)) throw new Error('missing or invalid baseSha');
		const br = gitRun(root, ['rev-parse', '--verify', '--quiet', '--end-of-options', `${baseSha}^{commit}`]);
		if (br.status !== 0 || !SHA40_RE.test(br.stdout.trim())) throw new Error(`unreadable base commit ${baseSha}`);
		baseCommit = br.stdout.trim();
	} catch (err) {
		return fail('DIFF_UNREADABLE', [String(err.message || err)]);
	}

	if (isCiFixGatesDisabled(root, baseCommit)) {
		logGateFault(root, 'M8', `DISABLED_BY_CONFIG: ciFixGates=off in ${baseCommit.slice(0, 12)}:kit.config.json`);
		return { ok: true, gate: 'M8', skipped: true, code: 'DISABLED_BY_CONFIG', errors: [] };
	}

	let diffFiles = [];
	try {
		if (Array.isArray(changedFiles)) {
			diffFiles = changedFiles.map(posix);
		} else {
			const df = gitRun(root, ['diff', '--name-only', '--no-renames', `${baseCommit}...${headRef}`]);
			if (df.status !== 0) {
				const mb = gitRun(root, ['merge-base', baseCommit, headRef]);
				if (mb.status !== 0) {
					const ls = gitRun(root, ['ls-tree', '-r', '--name-only', headRef]);
					if (ls.status !== 0) throw new Error('cannot read diff for M8 closeout gate');
					diffFiles = ls.stdout.split(/\r?\n/).map((s) => posix(s.trim())).filter(Boolean);
				} else {
					throw new Error('cannot read diff for M8 closeout gate');
				}
			} else {
				diffFiles = df.stdout.split(/\r?\n/).map((s) => posix(s.trim())).filter(Boolean);
			}
		}
	} catch (err) {
		return fail('DIFF_UNREADABLE', [String(err.message || err)]);
	}

	const closeoutTouched = diffFiles.some((f) => CLOSEOUT_FILE_RE.test(f));
	if (!closeoutTouched) {
		return { ok: true, gate: 'M8', skipped: true, code: 'NO_CLOSEOUT_CHANGE', errors: [] };
	}

	let headTreeSha;
	try {
		headTreeSha = computeCodeTestsTreeSha(root, headRef);
	} catch (err) {
		return fail('TREE_UNREADABLE', [String(err.message || err)]);
	}

	const signingKey = key || readHmacKey(root);
	if (!signingKey) return fail('MISSING_HMAC_KEY', ['pinned hmac.key is missing or unsafe']);

	let doc = receipt;
	if (!doc) {
		const common = commonDirOf(root);
		const file = receiptPath ? path.resolve(receiptPath) : (common ? path.join(common, DEFAULT_M4B_RECEIPT_REL) : null);
		if (!file) return fail('MISSING_RECEIPT', ['cannot resolve M8 closeout receipt path']);
		const stopAt = receiptPath ? null : common;
		const read = readSafeRegularAscii(file, { maxBytes: RECEIPT_MAX_BYTES, stopAt });
		if (!read.ok) return fail(read.code || 'RECEIPT_UNREADABLE', [read.error]);
		try {
			doc = JSON.parse(read.text);
		} catch {
			return fail('CORRUPT_RECEIPT', [`corrupt JSON in ${file}`]);
		}
	}

	const verified = verifyM4bReceipt(doc, {
		key: signingKey,
		expectedBaseSha: baseCommit,
		expectedCodeTestsTreeSha: headTreeSha,
		allowA1Only: true,
		maxAgeMs,
		nowMs,
	});
	if (!verified.ok) return fail('INVALID_CLOSEOUT_RECEIPT', verified.errors);

	if (consumeNonce) {
		const nonceRes = checkAndConsumeNonce(root, doc.nonce, { nonceLogPath });
		if (!nonceRes.ok) {
			return fail(nonceRes.replayed ? 'NONCE_REPLAY' : 'NONCE_FAULT', [nonceRes.error]);
		}
	}

	return { ok: true, gate: 'M8', skipped: false, code: 'PASS', codeTestsTreeSha: headTreeSha, errors: [] };
}

/**
 * Orchestrator invoking M1, M3, M4b, M5, and M8 for pre-push / autofix callers (U4 merge-gate, U9 verify/recovery-rail).
 */
export function runPrePushGates(repoRoot, {
	baseSha,
	headRef = 'HEAD',
	receipt = null,
	receiptPath = null,
	key = null,
	changedFiles = null,
	consumeM8Nonce = false,
	nowMs = Date.now(),
} = {}) {
	const root = path.resolve(repoRoot);
	const m1 = checkM1Twins(root);
	const m3 = checkM3DiffLint(root, { baseSha, headRef, files: changedFiles });
	const m4b = checkM4bPrePushParity(root, { baseSha, headRef, receipt, receiptPath, key, nowMs });
	const m8 = checkM8CloseoutGate(root, { baseSha, headRef, changedFiles, receipt, receiptPath, key, consumeNonce: consumeM8Nonce, nowMs });
	let filesForM5 = changedFiles;
	if (!Array.isArray(filesForM5) && baseSha && SAFE_REF_RE.test(baseSha)) {
		const df = gitRun(root, ['diff', '--name-only', '--no-renames', `${baseSha}...${headRef}`]);
		filesForM5 = df.status === 0 ? df.stdout.split(/\r?\n/).map((s) => s.trim()).filter(Boolean) : [];
	}
	const m5 = checkM5ProtectedFiles(filesForM5 || []);
	const ok = m1.ok && m3.ok && m4b.ok && m8.ok;
	return { ok, gates: { M1: m1, M3: m3, M4b: m4b, M5: m5, M8: m8 } };
}
