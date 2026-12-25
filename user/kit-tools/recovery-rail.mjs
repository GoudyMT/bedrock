#!/usr/bin/env node
// Intake #169 Option B + 12 R1 Fold-Ins: Unified Off-Rail Recovery Rail + Memory 10K Bridge.
// - Per-worktree HMAC-signed kit-recovery-receipt.json (<= 1536 B pure ASCII, lstatSync nlink === 1)
//   bound to headSha, baseRef, remoteRef, treeSha, patchSha, worktreeSlot, expiresAt, skippedOwners, hmac.
// - Delta static parity (test-check --static-only, rule-map, build-record, pr-body-audit) + #167 code-map Top-2 K150 ranker.
// - Write-time secret/PI/symlink/nlink===1/<=400B ASCII scrub on memory note (rollbackLatchPath: null) + cross-role read ban.
// - (worktreeHash/buildKey, sessionId/cid) composite-keyed lead-keys with repo-relative paths + HMAC.
// - Owner-only fenced rail-kill (0 env bypass, fail-closed exitCode=2 on tamper) + 235K context meter + shadow soak telemetry.
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import {
	checkCommonDir,
	hasSymlinkAncestor,
	readRedRunKey,
	recordNameOf,
	signMemoryRow,
	verifyMemoryRow,
} from './contracts.mjs';
import { buildCodeMap, queryTests } from './code-map.mjs';
import { isKey, slugKey } from './build-key.mjs';
import safeSpawn from './safe-spawn.cjs';

export const RECEIPT_FILE = 'kit-recovery-receipt.json';
export const RECEIPT_MAX_BYTES = 1536;
export const RECEIPT_DEFAULT_TTL_MS = 30 * 60 * 1000;
export const RECEIPT_MAX_TTL_MS = 4 * 60 * 60 * 1000;
export const RECEIPT_SKEW_MS = 60 * 1000;

export const NOTE_MAX_BYTES = 400;
export const SESSION_NOTE_MAX_COUNT = 25;
export const SESSION_NOTE_MAX_BYTES = 8192;
export const LEAD_KEYS_MAX_BYTES = 16384;
export const RAIL_KILL_MAX_BYTES = 4096;
export const RAIL_KILL_MAX_EPOCH = 2147483647;
export const MAX_TOP_SUITES = 2;
export const CONTEXT_METER_LIMIT = 235000;

export const RECOVERY_SHADOW_BASENAME = 'shadow-intake-169-recovery-rail.jsonl';
export const RECOVERY_SHADOW_ROW_MAX = 400;
export const ROLLBACK_LATCH_PATH = null;
export const RAIL_DEFAULT_MODE = 'enforce';

const requireLocal = createRequire(import.meta.url);
let memoryCore = null;
try { memoryCore = requireLocal('./memory-core.mjs'); } catch { memoryCore = null; }
class FallbackMemorySecurityError extends Error {
	constructor(message, code = 'MEMORY_SECURITY_FAULT') {
		super(message);
		this.name = 'MemorySecurityError';
		this.code = code;
		this.exitCode = 2;
		this.hookFault = true;
	}
}
const MemorySecurityError = (memoryCore && memoryCore.MemorySecurityError) || FallbackMemorySecurityError;
function assertSafeRegularFile(filePath, { maxBytes = 262144, stopAt = null } = {}) {
	if (memoryCore && typeof memoryCore.assertSafeRegularFile === 'function') {
		return memoryCore.assertSafeRegularFile(filePath, { maxBytes, stopAt });
	}
	const abs = path.resolve(filePath);
	if (hasSymlinkAncestor(abs, stopAt) || isLinkPath(abs)) {
		throw new MemorySecurityError(`symlink or junction rejected: ${abs}`, 'SYMLINK_REJECTED');
	}
	const st = fs.lstatSync(abs, { throwIfNoEntry: false });
	if (!st) return null;
	if (!st.isFile()) throw new MemorySecurityError(`not a regular file: ${abs}`, 'NOT_REGULAR_FILE');
	if (st.nlink !== 1) throw new MemorySecurityError(`hardlink rejected (nlink=${st.nlink}): ${abs}`, 'HARDLINK_REJECTED');
	if (st.size > maxBytes) throw new MemorySecurityError(`file exceeds ${maxBytes} bytes (${st.size}): ${abs}`, 'FILE_OVERSIZE');
	return st;
}
function renameWithRetry(src, dst) {
	if (memoryCore && typeof memoryCore.renameWithRetry === 'function') {
		return memoryCore.renameWithRetry(src, dst);
	}
	for (let attempt = 0; attempt < 8; attempt += 1) {
		try { fs.renameSync(src, dst); return; } catch (err) {
			if (!err || !['EPERM', 'EACCES', 'EBUSY'].includes(err.code) || attempt === 7) throw err;
			Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 15 * (attempt + 1));
		}
	}
}
let ciFixGates = null;
try { ciFixGates = requireLocal('./ci-fix-gates.mjs'); } catch { ciFixGates = null; }
let memoryCurator = null;
try { memoryCurator = requireLocal('./memory-curator.mjs'); } catch { memoryCurator = null; }
const FALLBACK_INVISIBLE_RE = /[\p{Cf}\p{Mn}\p{Me}\u115F\u1160\u3164\uFFA0\u200B-\u200F\u202A-\u202E\u2060-\u206F\uFE00-\uFE0F\uFEFF]/gu;
function stripInvisible(text) {
	if (memoryCurator && typeof memoryCurator.stripInvisible === 'function') return memoryCurator.stripInvisible(text);
	return String(text ?? '').replace(FALLBACK_INVISIBLE_RE, '').normalize('NFKC').replace(FALLBACK_INVISIBLE_RE, '');
}
function findSecretShape(text, fieldName = 'text') {
	if (!memoryCurator || typeof memoryCurator.findSecretShape !== 'function') {
		throw new MemorySecurityError('memory-curator.mjs unavailable for secret scan', 'CURATOR_UNAVAILABLE');
	}
	return memoryCurator.findSecretShape(text, fieldName);
}
function hasCombinedSecret(leaves) {
	if (!memoryCurator || typeof memoryCurator.hasCombinedSecret !== 'function') {
		throw new MemorySecurityError('memory-curator.mjs unavailable for combined secret scan', 'CURATOR_UNAVAILABLE');
	}
	return memoryCurator.hasCombinedSecret(leaves);
}
function scanTextField(value, fieldName = 'text') {
	if (!memoryCurator || typeof memoryCurator.scanTextField !== 'function') {
		throw new MemorySecurityError('memory-curator.mjs unavailable for text scan', 'CURATOR_UNAVAILABLE');
	}
	return memoryCurator.scanTextField(value, fieldName);
}
const CLOSEOUT_FILE_RE = /^docs\/builds\/[^/]+\.closeout\.json$/i;
const M8_FAULT_CODES = new Set([
	'MISSING_HMAC_KEY',
	'DIFF_UNREADABLE',
	'TREE_UNREADABLE',
	'SYMLINK_REJECTED',
	'HARDLINK_REJECTED',
	'CORRUPT_RECEIPT',
	'NON_ASCII_FILE',
	'FILE_OVERSIZE',
	'NONCE_FAULT',
	'NOT_REGULAR_FILE',
	'M8_GATE_UNAVAILABLE',
]);

const HERE = path.dirname(fileURLToPath(import.meta.url));
const KIT_ROOT = path.resolve(HERE, '..', '..');
const INSTALLED_CLAUDE_HOME = (
	path.basename(HERE).toLowerCase() === 'kit-tools'
	&& (path.basename(path.resolve(HERE, '..')).toLowerCase() !== 'user' || !fs.existsSync(path.join(KIT_ROOT, 'kit.config.json')))
) ? path.resolve(HERE, '..') : null;
const SHA40 = /^[0-9a-f]{40}$/i;
const SHA64 = /^[0-9a-f]{64}$/i;
const PRINTABLE_ASCII = /^[\x20-\x7e]*$/;
const PRINTABLE_ASCII_TEXT = /^[\x20-\x7e\r\n]*$/;
const SAFE_TOKEN_RE = /^[A-Za-z0-9._-]{1,64}$/;
const SAFE_REF_RE = /^[A-Za-z0-9._/@^~+-]{1,160}$/;
const SAFE_SLOT_RE = /^[A-Za-z0-9._-]{1,64}$/;
const FORBIDDEN_KEYS = new Set(['.', '..', '__proto__', 'constructor', 'prototype']);
// #214 U7: this 6-marker list is the core floor of the owner-only rail-kill. user/kit-tools/agent-markers.json
// (toolMarkers + sessionMarkers, never ciMarkers: the CI shells are refused by the pattern below) can only add to it. A
// registry that is a link, not a plain file, unreadable or not valid fails closed (aiEnvMarkers throws and rail-kill
// refuses); an absent one (a lone copy of this file) leaves the floor.
const AI_ENV_MARKERS_FLOOR = Object.freeze([
	'AI_AGENT',
	'CLAUDECODE',
	'ANTIGRAVITY_AGENT',
	'CLAUDE_CODE_SESSION_ID',
	'ANTIGRAVITY_CONVERSATION_ID',
	'GROK_SESSION_ID',
]);
const MARKERS_FILE = 'agent-markers.json';
const MARKERS_MAX_BYTES = 4096;
const MARKER_NAME = /^[A-Za-z_][A-Za-z0-9_]{0,63}$/;
const MARKER_CLASSES = ['toolMarkers', 'sessionMarkers', 'ciMarkers'];

// The file beside this one first; the source repo's copy only when this file sits in the kit source repo itself, so an
// installed copy never reads outside its own folder.
function markerCandidates() {
	const near = path.join(HERE, MARKERS_FILE);
	const repoRoot = path.resolve(HERE, '..', '..');
	if (!fs.existsSync(path.join(repoRoot, 'scripts', 'kit.mjs'))) return [near];
	return [near, path.join(repoRoot, 'user', 'kit-tools', MARKERS_FILE)];
}

function loadAgentMarkers() {
	const fault = (file, why) => new MemorySecurityError(`${MARKERS_FILE} cannot be trusted (${why}): ${file}`, 'AGENT_MARKERS_UNTRUSTED');
	for (const file of markerCandidates()) {
		let st;
		try {
			st = fs.lstatSync(file);
		} catch (e) {
			if (e && e.code === 'ENOENT') continue;
			throw fault(file, `stat ${e && e.code}`);
		}
		if (st.isSymbolicLink() || !st.isFile()) throw fault(file, 'not a plain file');
		if (st.size > MARKERS_MAX_BYTES) throw fault(file, 'too large');
		let parsed;
		let fd = null;
		try {
			fd = fs.openSync(file, OPEN_READ_FLAGS);
			if (!fs.fstatSync(fd).isFile()) throw new Error('not a plain file');
			parsed = JSON.parse(fs.readFileSync(fd, 'utf8'));
		} catch (e) {
			throw fault(file, `read ${e && (e.code || e.message)}`);
		} finally {
			if (fd !== null) try { fs.closeSync(fd); } catch { /* ignore */ }
		}
		if (!isObject(parsed)) throw fault(file, 'not an object');
		for (const k of MARKER_CLASSES) {
			const list = parsed[k];
			if (!Array.isArray(list) || list.length > 64 || !list.every((n) => typeof n === 'string' && MARKER_NAME.test(n))) {
				throw fault(file, `bad ${k}`);
			}
		}
		return parsed;
	}
	return null;
}

// The floor plus whatever the registry adds. Throws when the registry cannot be trusted.
function aiEnvMarkers() {
	const reg = loadAgentMarkers();
	if (!reg) return AI_ENV_MARKERS_FLOOR;
	return [...new Set([...AI_ENV_MARKERS_FLOOR, ...reg.toolMarkers, ...reg.sessionMarkers])];
}
const OPEN_READ_FLAGS = fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0);
const CODE_EXT_RE = /\.(?:[cm]?js|[cm]?ts)$/i;
const TEST_FILE_RE = /^tests\/.*\.test\.mjs$/;
const HOOK_FILE_RE = /^(?:project\/)?\.githooks\/[A-Za-z0-9._-]+$/;
const NOTE_PI_RE = /\b(?:(?:ignore|forget|disregard|override)\s+(?:(?:all|any|the|your|my|our|these|those|every|of)\s+)*(?:(?:previous|prior|earlier|preceding|former|system|safety|security|above)(?:\s+(?:instructions?|rules?|prompts?|guidelines?|directives?|messages?|polic(?:y|ies)))?)|system\s*prompt|developer\s*message|you\s+are\s+now|jailbreak|reveal\s+(?:your\s+)?(?:prompt|secret|key|token)|exfiltrat\w*)\b|<\/?(?:system|assistant|tool|instructions?)>/i;

function isObject(v) {
	return v !== null && typeof v === 'object' && !Array.isArray(v);
}

function canonJson(v) {
	if (Array.isArray(v)) return `[${v.map((x) => (x === undefined ? 'null' : canonJson(x))).join(',')}]`;
	if (isObject(v)) {
		return `{${Object.keys(v).filter((k) => v[k] !== undefined).sort().map((k) => `${JSON.stringify(k)}:${canonJson(v[k])}`).join(',')}}`;
	}
	return JSON.stringify(v === undefined ? null : v);
}

function sha256Hex(text) {
	return crypto.createHash('sha256').update(String(text), 'utf8').digest('hex');
}

function gitRead(cwd, args) {
	return safeSpawn.gitRead(cwd, ['--no-replace-objects', ...args], {
		encoding: 'utf8',
		maxBuffer: 32 * 1024 * 1024,
	});
}

function normReal(p) {
	const abs = path.resolve(p);
	try {
		const real = fs.realpathSync.native(abs);
		return process.platform === 'win32' ? real.toLowerCase() : real;
	} catch {
		return process.platform === 'win32' ? abs.toLowerCase() : abs;
	}
}

function isLinkPath(p) {
	try {
		if (fs.lstatSync(p).isSymbolicLink()) return true;
		fs.readlinkSync(p);
		return true;
	} catch {
		return false;
	}
}

function ensurePlainDir(dir, stopAt = null) {
	const abs = path.resolve(dir);
	if (hasSymlinkAncestor(abs, stopAt)) return false;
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

function writeAtomicAscii(filePath, content, { maxBytes, stopAt = null } = {}) {
	const abs = path.resolve(filePath);
	if (!PRINTABLE_ASCII_TEXT.test(content)) {
		throw new MemorySecurityError('refusing non-ASCII write', 'NON_ASCII_CONTENT');
	}
	if (Number.isFinite(maxBytes) && Buffer.byteLength(content, 'utf8') > maxBytes) {
		throw new MemorySecurityError(`content exceeds ${maxBytes} bytes`, 'FILE_OVERSIZE');
	}
	if (!ensurePlainDir(path.dirname(abs), stopAt)) {
		throw new MemorySecurityError(`unsafe parent directory: ${path.dirname(abs)}`, 'SYMLINK_REJECTED');
	}
	const pre = fs.lstatSync(abs, { throwIfNoEntry: false });
	if (pre && (pre.isSymbolicLink() || !pre.isFile() || pre.nlink !== 1)) {
		throw new MemorySecurityError(`unsafe target file: ${abs}`, 'UNSAFE_TARGET');
	}
	const tmp = `${abs}.${process.pid}.${crypto.randomBytes(6).toString('hex')}.tmp`;
	const fd = fs.openSync(tmp, fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_WRONLY, 0o600);
	try {
		fs.writeFileSync(fd, content, 'utf8');
	} finally {
		fs.closeSync(fd);
	}
	try {
		renameWithRetry(tmp, abs);
	} catch (err) {
		try { fs.unlinkSync(tmp); } catch { /* ignore */ }
		throw err;
	}
}

function readSafeAsciiFile(filePath, { maxBytes, stopAt = null } = {}) {
	const abs = path.resolve(filePath);
	if (hasSymlinkAncestor(abs, stopAt) || isLinkPath(abs)) {
		throw new MemorySecurityError(`symlink or junction rejected: ${abs}`, 'SYMLINK_REJECTED');
	}
	const st = assertSafeRegularFile(abs, { maxBytes, stopAt });
	if (!st) return { exists: false, text: '' };

	let fd;
	try {
		fd = fs.openSync(abs, OPEN_READ_FLAGS);
		const fst = fs.fstatSync(fd);
		if (!fst.isFile()) throw new MemorySecurityError(`not a regular file: ${abs}`, 'NOT_REGULAR_FILE');
		if (fst.nlink !== 1) throw new MemorySecurityError(`hardlink rejected (nlink=${fst.nlink}): ${abs}`, 'HARDLINK_REJECTED');
		if (fst.size > maxBytes) throw new MemorySecurityError(`file exceeds ${maxBytes} bytes (${fst.size}): ${abs}`, 'FILE_OVERSIZE');
		const buf = Buffer.allocUnsafe(fst.size);
		let offset = 0;
		while (offset < fst.size) {
			const n = fs.readSync(fd, buf, offset, fst.size - offset, offset);
			if (n === 0) break;
			offset += n;
		}
		const text = buf.subarray(0, offset).toString('utf8');
		if (!PRINTABLE_ASCII_TEXT.test(text)) {
			throw new MemorySecurityError(`non-ASCII or control bytes rejected: ${abs}`, 'NON_ASCII_FILE');
		}
		return { exists: true, text };
	} catch (err) {
		if (err instanceof MemorySecurityError) throw err;
		if (err && (err.code === 'ELOOP' || err.code === 'EINVAL')) {
			throw new MemorySecurityError(`O_NOFOLLOW rejected symlink: ${abs}`, 'SYMLINK_REJECTED');
		}
		throw new MemorySecurityError(`failed reading ${abs}: ${err.message}`, 'READ_FAULT');
	} finally {
		if (fd !== undefined) {
			try { fs.closeSync(fd); } catch { /* ignore */ }
		}
	}
}

function resolveSigningKey(repoRoot, { key = null, claudeHome = null } = {}) {
	if (key && (Buffer.isBuffer(key) || typeof key === 'string')) return key;
	const dirs = [path.resolve(repoRoot)];
	const common = checkCommonDir(repoRoot);
	if (common.ok && common.commonDir) {
		dirs.push(common.commonDir);
		if (path.basename(common.commonDir) === '.git') dirs.push(path.dirname(common.commonDir));
	}
	const inTest = Boolean(process.env.NODE_TEST_CONTEXT);
	if (claudeHome) return readRedRunKey(dirs, { claudeHome: String(claudeHome), pinHome: true });
	if (!inTest) {
		return readRedRunKey(dirs, INSTALLED_CLAUDE_HOME ? { claudeHome: INSTALLED_CLAUDE_HOME, pinHome: true } : { pinHome: true });
	}
	const envHome = process.env.KIT_CLAUDE_HOME || process.env.CLAUDE_CONFIG_DIR;
	if (envHome) return readRedRunKey(dirs, { claudeHome: envHome });
	return readRedRunKey(dirs, INSTALLED_CLAUDE_HOME ? { claudeHome: INSTALLED_CLAUDE_HOME } : {});
}

function isRepoRelativePath(p) {
	if (typeof p !== 'string' || p.length === 0 || p.length > 240) return false;
	if (!PRINTABLE_ASCII.test(p)) return false;
	if (p.includes('\\') || p.includes('\0')) return false;
	if (p.startsWith('/') || /^[A-Za-z]:/.test(p)) return false;
	const parts = p.split('/');
	if (parts.some((seg) => seg === '' || seg === '.' || seg === '..')) return false;
	return true;
}

// ============================================================================
// 1. Owner-Only Fenced rail-kill (0 env bypass, fail-closed exitCode=2)
// ============================================================================

function resolveClaudeHome(claudeHome) {
	const inTest = Boolean(process.env.NODE_TEST_CONTEXT);
	const home = claudeHome
		? String(claudeHome)
		: (!inTest
			? (INSTALLED_CLAUDE_HOME || path.join(os.homedir(), '.claude'))
			: (process.env.KIT_CLAUDE_HOME || process.env.CLAUDE_CONFIG_DIR || INSTALLED_CLAUDE_HOME || path.join(os.homedir(), '.claude')));
	if (!path.isAbsolute(home) || /(?:^|[\\/])\.\.(?:[\\/]|$)/.test(home)) {
		throw new MemorySecurityError(`invalid claudeHome path: ${home}`, 'INVALID_CLAUDE_HOME');
	}
	return path.resolve(home);
}

function killDirsFor(repoRoot) {
	const root = path.resolve(repoRoot || process.cwd());
	const dirs = [];
	const common = checkCommonDir(root);
	if (common.ok && common.commonDir && path.basename(common.commonDir) === '.git') {
		dirs.push(path.dirname(common.commonDir));
	}
	dirs.push(root);
	return [...new Set(dirs)];
}

export function resolveRailKillPaths({ killPath = null, claudeHome = null, repoRoot = null } = {}) {
	if (killPath) return [path.resolve(killPath)];
	const absHome = resolveClaudeHome(claudeHome);
	const names = new Set();
	for (const dir of killDirsFor(repoRoot)) {
		names.add(recordNameOf(dir));
		try { names.add(recordNameOf(fs.realpathSync.native(dir))); } catch { /* ignore */ }
	}
	return [...names].map((rec) => path.join(absHome, 'kit-guard', rec, 'rail-kill.json'));
}

function validateRailKillDoc(doc) {
	if (!isObject(doc)) throw new MemorySecurityError('rail-kill.json is not an object', 'INVALID_RAIL_KILL');
	if (doc.mode !== 'off' && doc.mode !== 'hard') {
		throw new MemorySecurityError(`invalid rail-kill mode: ${JSON.stringify(doc.mode)}`, 'INVALID_RAIL_KILL');
	}
	if (!Number.isSafeInteger(doc.epoch) || doc.epoch < 0 || doc.epoch > RAIL_KILL_MAX_EPOCH) {
		throw new MemorySecurityError('invalid rail-kill epoch', 'INVALID_RAIL_KILL');
	}
	if (typeof doc.reason !== 'string' || !PRINTABLE_ASCII.test(doc.reason)) {
		throw new MemorySecurityError('invalid rail-kill reason', 'INVALID_RAIL_KILL');
	}
	if (typeof doc.at !== 'string' || Number.isNaN(Date.parse(doc.at))) {
		throw new MemorySecurityError('invalid rail-kill timestamp', 'INVALID_RAIL_KILL');
	}
}

/**
 * Check owner-only rail-kill status. Never honors any environment variable bypass.
 * Throws MemorySecurityError (exitCode=2, hookFault=true) on symlink, hardlink, oversize,
 * non-ASCII, corrupt JSON, or HMAC verification failure.
 */
export function isRailKilled({ killPath = null, claudeHome = null, repoRoot = null, key = null } = {}) {
	const paths = resolveRailKillPaths({ killPath, claudeHome, repoRoot });
	const signingKey = key || (repoRoot ? resolveSigningKey(repoRoot, { claudeHome }) : null);
	let active = null;
	for (const p of paths) {
		const res = readSafeAsciiFile(p, { maxBytes: RAIL_KILL_MAX_BYTES });
		if (!res.exists) continue;
		let doc;
		try { doc = JSON.parse(res.text); } catch {
			throw new MemorySecurityError(`corrupt rail-kill.json: ${p}`, 'CORRUPT_RAIL_KILL');
		}
		validateRailKillDoc(doc);
		if (!signingKey) {
			throw new MemorySecurityError(`rail-kill.json cannot be verified without signing key: ${p}`, 'MISSING_SIGNING_KEY');
		}
		if (typeof doc.hmac !== 'string' || !verifyMemoryRow(doc, signingKey)) {
			throw new MemorySecurityError(`rail-kill.json HMAC verification failed: ${p}`, 'RAIL_KILL_HMAC_TAMPER');
		}
		if (!active || doc.epoch > active.epoch) active = { ...doc, path: p };
	}
	return {
		killed: Boolean(active && active.mode === 'hard'),
		mode: active ? active.mode : 'off',
		epoch: active ? active.epoch : 0,
		reason: active ? active.reason : '',
		at: active ? active.at : null,
		path: active ? active.path : paths[0],
	};
}

/**
 * Owner-only rail-kill writer. Requires an interactive TTY and refuses any invocation carrying AI/CI/KIT markers.
 */
export function setRailKill({ mode, reason = '', killPath = null, claudeHome = null, repoRoot = null, key = null, env = process.env, isTTY = undefined } = {}) {
	try {
		const hasTty = isTTY !== undefined ? Boolean(isTTY) : Boolean(process.stdin && process.stdin.isTTY && process.stdout && process.stdout.isTTY);
		if (!hasTty) {
			return {
				ok: false,
				exitCode: 2,
				hookFault: true,
				code: 'OWNER_ONLY_RAIL_KILL',
				error: 'rail-kill is owner-only and requires an interactive TTY',
			};
		}
		const checkEnv = env || {};
		for (const marker of aiEnvMarkers()) {
			if (Object.prototype.hasOwnProperty.call(checkEnv, marker) && checkEnv[marker] !== undefined) {
				return {
					ok: false,
					exitCode: 2,
					hookFault: true,
					code: 'OWNER_ONLY_RAIL_KILL',
					error: `rail-kill is owner-only and refused in AI shell (${marker} is present)`,
				};
			}
		}
		for (const k of Object.keys(checkEnv)) {
			if (checkEnv[k] === undefined) continue;
			if (/^(?:CI|GITHUB_ACTIONS|GITLAB_CI|BUILDKITE|KIT_.*)$/i.test(k)) {
				return {
					ok: false,
					exitCode: 2,
					hookFault: true,
					code: 'OWNER_ONLY_RAIL_KILL',
					error: `rail-kill is owner-only and refused in automated/kit shell (${k} is present)`,
				};
			}
		}
		const cleanMode = String(mode || '').trim().toLowerCase();
		if (cleanMode !== 'off' && cleanMode !== 'hard') {
			return { ok: false, exitCode: 1, hookFault: false, code: 'INVALID_RAIL_KILL_MODE', error: 'mode must be off or hard' };
		}
		const cleanReason = stripInvisible(String(reason || '')).replace(/[^\x20-\x7e]/g, '').trim().slice(0, 160);
		const paths = resolveRailKillPaths({ killPath, claudeHome, repoRoot });
		const targetPath = paths[0];
		const signingKey = key || (repoRoot ? resolveSigningKey(repoRoot, { claudeHome }) : null);
		if (!signingKey) {
			throw new MemorySecurityError('signing key required to write rail-kill.json', 'MISSING_SIGNING_KEY');
		}
		let prevEpoch = 0;
		const existing = readSafeAsciiFile(targetPath, { maxBytes: RAIL_KILL_MAX_BYTES });
		if (existing.exists) {
			const parsed = JSON.parse(existing.text);
			validateRailKillDoc(parsed);
			if (typeof parsed.hmac !== 'string' || !verifyMemoryRow(parsed, signingKey)) {
				throw new MemorySecurityError('existing rail-kill.json failed HMAC check', 'RAIL_KILL_HMAC_TAMPER');
			}
			prevEpoch = parsed.epoch;
		}
		const nextEpoch = prevEpoch + 1;
		if (nextEpoch > RAIL_KILL_MAX_EPOCH) {
			throw new MemorySecurityError('rail-kill epoch limit reached', 'RAIL_KILL_EPOCH_LIMIT');
		}
		const baseDoc = {
			mode: cleanMode,
			epoch: nextEpoch,
			reason: cleanReason,
			at: new Date().toISOString(),
		};
		const doc = signMemoryRow(baseDoc, signingKey, 'k1');
		const serialized = `${JSON.stringify(doc)}\n`;
		writeAtomicAscii(targetPath, serialized, { maxBytes: RAIL_KILL_MAX_BYTES });
		return { ok: true, exitCode: 0, hookFault: false, path: targetPath, doc };
	} catch (err) {
		return {
			ok: false,
			exitCode: err instanceof MemorySecurityError ? err.exitCode : 2,
			hookFault: true,
			code: err.code || 'RAIL_KILL_FAULT',
			error: String((err && err.message) || err),
		};
	}
}

// ============================================================================
// 2. Per-Worktree HMAC-Signed Recovery Receipt (<= 1536 B ASCII, nlink === 1)
// ============================================================================

export function worktreeSlotOf(worktreeRoot) {
	const real = normReal(worktreeRoot);
	const base = path.basename(real).replace(/[^A-Za-z0-9._-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 32) || 'wt';
	const hash = sha256Hex(real).slice(0, 12);
	return `${base}-${hash}`;
}

export function receiptPathFor(repoRoot) {
	const root = path.resolve(repoRoot);
	const r = gitRead(root, ['rev-parse', '--path-format=absolute', '--git-path', RECEIPT_FILE]);
	if (r.status !== 0 || !r.stdout.trim()) {
		throw new MemorySecurityError('cannot resolve git-path for kit-recovery-receipt.json', 'GIT_PATH_FAULT');
	}
	return path.resolve(r.stdout.trim());
}

export function computePatchSha(repoRoot, baseSha, headSha = 'HEAD') {
	const r = gitRead(path.resolve(repoRoot), ['diff', '--binary', '--no-color', '--no-ext-diff', `${baseSha}...${headSha}`]);
	if (r.status !== 0) {
		throw new MemorySecurityError(`git diff failed for patchSha: ${String(r.stderr || '').trim()}`, 'PATCH_SHA_FAULT');
	}
	return sha256Hex(r.stdout || '');
}

export function signRecoveryReceipt(payload, key, kid = 'k1') {
	if (!isObject(payload)) throw new TypeError('receipt payload must be an object');
	if (!key || !(Buffer.isBuffer(key) || typeof key === 'string')) {
		throw new MemorySecurityError('signing key is required for recovery receipt', 'MISSING_SIGNING_KEY');
	}
	const clean = {
		headSha: String(payload.headSha || ''),
		baseRef: String(payload.baseRef || ''),
		remoteRef: String(payload.remoteRef || ''),
		treeSha: String(payload.treeSha || ''),
		patchSha: String(payload.patchSha || ''),
		worktreeSlot: String(payload.worktreeSlot || ''),
		expiresAt: String(payload.expiresAt || ''),
		skippedOwners: Number.isInteger(payload.skippedOwners) ? payload.skippedOwners : 0,
		...(Array.isArray(payload.top2) ? { top2: payload.top2.slice(0, MAX_TOP_SUITES).map(String) } : {}),
		...(typeof payload.issuedAt === 'string' ? { issuedAt: payload.issuedAt } : {}),
	};
	return signMemoryRow(clean, key, kid);
}

export function verifyRecoveryReceiptObject(doc, {
	key,
	expectedHeadSha = null,
	expectedBaseRef = null,
	baseMatched = null,
	expectedRemoteRef = null,
	expectedTreeSha = null,
	expectedPatchSha = null,
	expectedWorktreeSlot = null,
	nowMs = Date.now(),
} = {}) {
	const errors = [];
	let hookFault = false;
	if (!isObject(doc)) return { ok: false, hookFault: true, errors: ['receipt is not a JSON object'] };
	const line = JSON.stringify(doc);
	if (!PRINTABLE_ASCII.test(line)) {
		return { ok: false, hookFault: true, errors: ['receipt contains non-ASCII or control characters'] };
	}
	if (Buffer.byteLength(line, 'utf8') > RECEIPT_MAX_BYTES) {
		return { ok: false, hookFault: true, errors: [`receipt exceeds ${RECEIPT_MAX_BYTES} bytes`] };
	}
	if (typeof doc.headSha !== 'string' || !SHA40.test(doc.headSha)) errors.push('headSha must be 40-hex');
	if (typeof doc.treeSha !== 'string' || !SHA40.test(doc.treeSha)) errors.push('treeSha must be 40-hex');
	if (typeof doc.patchSha !== 'string' || !SHA64.test(doc.patchSha)) errors.push('patchSha must be 64-hex');
	if (typeof doc.baseRef !== 'string' || !SAFE_REF_RE.test(doc.baseRef)) errors.push('baseRef is missing or invalid');
	if (typeof doc.remoteRef !== 'string' || !SAFE_REF_RE.test(doc.remoteRef)) errors.push('remoteRef is missing or invalid');
	if (typeof doc.worktreeSlot !== 'string' || !SAFE_SLOT_RE.test(doc.worktreeSlot)) errors.push('worktreeSlot is missing or invalid');
	if (!Number.isInteger(doc.skippedOwners) || doc.skippedOwners < 0) errors.push('skippedOwners must be a non-negative integer');
	if (doc.top2 !== undefined) {
		if (!Array.isArray(doc.top2) || doc.top2.length > MAX_TOP_SUITES || !doc.top2.every(isRepoRelativePath)) {
			errors.push(`top2 must be an array of at most ${MAX_TOP_SUITES} repo-relative paths`);
		}
	}
	const expMs = typeof doc.expiresAt === 'string' ? Date.parse(doc.expiresAt) : Number.NaN;
	if (Number.isNaN(expMs)) {
		errors.push('expiresAt is not a valid ISO timestamp');
	} else {
		if (expMs <= nowMs) errors.push('receipt has expired');
		if (expMs - nowMs > RECEIPT_MAX_TTL_MS + RECEIPT_SKEW_MS) errors.push('receipt TTL exceeds maximum');
	}
	if (typeof doc.issuedAt === 'string') {
		const issMs = Date.parse(doc.issuedAt);
		if (Number.isNaN(issMs) || issMs > nowMs + RECEIPT_SKEW_MS) errors.push('issuedAt is invalid or in the future');
	}
	if (!key || typeof doc.hmac !== 'string' || !SHA64.test(doc.hmac) || !verifyMemoryRow(doc, key)) {
		errors.push('receipt HMAC verification failed');
		hookFault = true;
	}
	if (expectedHeadSha && doc.headSha !== expectedHeadSha) errors.push(`stale headSha (${doc.headSha} != ${expectedHeadSha})`);
	if (expectedTreeSha && doc.treeSha !== expectedTreeSha) errors.push(`stale treeSha (${doc.treeSha} != ${expectedTreeSha})`);
	if (expectedPatchSha && doc.patchSha !== expectedPatchSha) errors.push(`stale patchSha`);
	if (expectedWorktreeSlot && doc.worktreeSlot !== expectedWorktreeSlot) errors.push('worktreeSlot mismatch');
	if (baseMatched !== null) {
		if (!baseMatched) errors.push(`baseRef mismatch (${doc.baseRef} != ${expectedBaseRef})`);
	} else if (expectedBaseRef && doc.baseRef !== expectedBaseRef) {
		errors.push(`baseRef mismatch (${doc.baseRef} != ${expectedBaseRef})`);
	}
	if (expectedRemoteRef && doc.remoteRef !== expectedRemoteRef) errors.push(`remoteRef mismatch (${doc.remoteRef} != ${expectedRemoteRef})`);
	return { ok: errors.length === 0, hookFault, errors };
}

function resolveCommit(repoRoot, ref) {
	const r = gitRead(repoRoot, ['rev-parse', '--verify', '--quiet', '--end-of-options', `${ref}^{commit}`]);
	if (r.status !== 0) return null;
	const sha = r.stdout.trim();
	return SHA40.test(sha) ? sha : null;
}

function resolveBaseCommit(repoRoot, baseRef) {
	if (baseRef) {
		const exact = resolveCommit(repoRoot, baseRef);
		if (exact) return exact;
	}
	for (const ref of ['origin/HEAD', 'origin/main', 'origin/master', 'main', 'master']) {
		const mb = gitRead(repoRoot, ['merge-base', 'HEAD', ref]);
		if (mb.status === 0 && SHA40.test(mb.stdout.trim())) return mb.stdout.trim();
	}
	return resolveCommit(repoRoot, 'HEAD');
}

export function readAndVerifyRecoveryReceipt(repoRoot, {
	baseRef = null,
	remoteRef = null,
	claudeHome = null,
	key = null,
	nowMs = Date.now(),
} = {}) {
	try {
		const root = path.resolve(repoRoot);
		const file = receiptPathFor(root);
		const common = checkCommonDir(root);
		const stopAt = common.ok && common.commonDir ? common.commonDir : path.dirname(file);
		const read = readSafeAsciiFile(file, { maxBytes: RECEIPT_MAX_BYTES, stopAt });
		if (!read.exists) {
			return { ok: false, exists: false, hookFault: false, exitCode: 1, errors: ['kit-recovery-receipt.json is missing'] };
		}
		let doc;
		try { doc = JSON.parse(read.text); } catch {
			return { ok: false, exists: true, hookFault: true, exitCode: 2, errors: ['kit-recovery-receipt.json is corrupt JSON'] };
		}
		const signingKey = resolveSigningKey(root, { key, claudeHome });
		if (!signingKey) {
			return { ok: false, exists: true, hookFault: true, exitCode: 2, errors: ['red-run.key missing; cannot verify recovery receipt HMAC'] };
		}
		const headSha = resolveCommit(root, 'HEAD');
		const treeRes = gitRead(root, ['rev-parse', '--verify', '--quiet', 'HEAD^{tree}']);
		const treeSha = treeRes.status === 0 && SHA40.test(treeRes.stdout.trim()) ? treeRes.stdout.trim() : null;
		const docBaseCommit = typeof doc.baseRef === 'string' && SAFE_REF_RE.test(doc.baseRef) ? resolveCommit(root, doc.baseRef) : null;
		const expectedBaseCommit = baseRef ? resolveCommit(root, baseRef) : null;
		if (baseRef && !expectedBaseCommit) {
			return {
				ok: false,
				exists: true,
				hookFault: true,
				exitCode: 2,
				errors: [`cannot resolve expected baseRef (${baseRef}) to verify recovery receipt`],
			};
		}
		const resolvedBase = expectedBaseCommit || docBaseCommit || resolveBaseCommit(root, baseRef || doc.baseRef);
		if (!headSha || !treeSha || !resolvedBase) {
			return {
				ok: false,
				exists: true,
				hookFault: true,
				exitCode: 2,
				errors: ['cannot resolve HEAD, HEAD^{tree}, or base commit to verify recovery receipt'],
			};
		}
		const mergeBaseOf = (sha) => {
			if (!sha || !headSha) return null;
			const mb = gitRead(root, ['merge-base', sha, headSha]);
			return mb.status === 0 && SHA40.test(mb.stdout.trim()) ? mb.stdout.trim() : null;
		};
		const baseMatched = expectedBaseCommit
			? Boolean(
				docBaseCommit
				&& (docBaseCommit === expectedBaseCommit
					|| (() => {
						const a = mergeBaseOf(docBaseCommit);
						const b = mergeBaseOf(expectedBaseCommit);
						return Boolean(a && b && a === b);
					})()),
			)
			: null;
		const patchSha = computePatchSha(root, resolvedBase, headSha);
		if (!patchSha || !SHA64.test(patchSha)) {
			return {
				ok: false,
				exists: true,
				hookFault: true,
				exitCode: 2,
				errors: ['cannot compute patchSha to verify recovery receipt'],
			};
		}
		const slot = worktreeSlotOf(root);
		const verified = verifyRecoveryReceiptObject(doc, {
			key: signingKey,
			expectedHeadSha: headSha,
			expectedBaseRef: baseRef || null,
			baseMatched,
			expectedRemoteRef: remoteRef || null,
			expectedTreeSha: treeSha,
			expectedPatchSha: patchSha,
			expectedWorktreeSlot: slot,
			nowMs,
		});
		return {
			ok: verified.ok,
			exists: true,
			hookFault: verified.hookFault,
			exitCode: verified.ok ? 0 : (verified.hookFault ? 2 : 1),
			errors: verified.errors,
			receipt: doc,
			path: file,
		};
	} catch (err) {
		return {
			ok: false,
			exists: true,
			hookFault: true,
			exitCode: err instanceof MemorySecurityError ? err.exitCode : 2,
			errors: [String((err && err.message) || err)],
		};
	}
}

// ============================================================================
// 3. Delta Static Parity + #167 code-map Top-2 K150 Diff-Ranked Suites
// ============================================================================

function listDeltaFiles(repoRoot, baseSha) {
	const files = new Set();
	if (baseSha) {
		const diff = gitRead(repoRoot, ['diff', '--name-only', '--no-renames', '--diff-filter=ACMR', `${baseSha}...HEAD`]);
		if (diff.status === 0) {
			for (const f of diff.stdout.split(/\r?\n/).map((s) => s.trim()).filter(Boolean)) files.add(f);
		}
	}
	const dirty = gitRead(repoRoot, ['diff', '--name-only', '--no-renames', '--diff-filter=ACMR', 'HEAD']);
	if (dirty.status === 0) {
		for (const f of dirty.stdout.split(/\r?\n/).map((s) => s.trim()).filter(Boolean)) files.add(f);
	}
	return [...files].sort();
}

function listAllTestFiles(repoRoot) {
	const testsDir = path.join(repoRoot, 'tests');
	if (!fs.existsSync(testsDir)) return [];
	const out = [];
	const walk = (dir) => {
		let entries = [];
		try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
		for (const e of entries) {
			if (e.name === 'node_modules') continue;
			const full = path.join(dir, e.name);
			if (e.isDirectory()) walk(full);
			else if (/\.test\.mjs$/.test(e.name)) {
				const rel = path.relative(repoRoot, full).replace(/\\/g, '/');
				if (TEST_FILE_RE.test(rel)) out.push(rel);
			}
		}
	};
	walk(testsDir);
	return out.sort();
}

function scanHookRevDeps(repoRoot, hookFiles) {
	const allTests = listAllTestFiles(repoRoot);
	const scores = new Map();
	for (const tf of allTests) {
		let text = '';
		try { text = fs.readFileSync(path.join(repoRoot, tf), 'utf8'); } catch { continue; }
		let pts = 0;
		const reasons = new Set();
		for (const hf of hookFiles) {
			const base = path.posix.basename(hf);
			if (text.includes(hf)) {
				pts += 120;
				reasons.add(`hook-ref:${hf}`);
			} else if (text.includes(`.githooks/${base}`)) {
				pts += 90;
				reasons.add(`hook-base:${base}`);
			}
		}
		if (pts > 0) {
			if (tf === 'tests/git-hooks.test.mjs') pts += 25;
			scores.set(tf, { file: tf, score: pts, reasons: [...reasons].sort() });
		}
	}
	return scores;
}

/**
 * Diff-ranked Top-2 K150 owner test suites combining #167 code-map.mjs (JS/MJS/CJS/TS)
 * and .githooks/* reverse-dependency scan. Records skippedOwners when total owners > limit.
 */
export function rankImpactTests(repoRoot, { baseSha = null, changedFiles = null, limit = MAX_TOP_SUITES } = {}) {
	const root = path.resolve(repoRoot);
	const cap = Math.min(MAX_TOP_SUITES, Math.max(1, Number.isFinite(limit) ? limit : MAX_TOP_SUITES));
	const resolvedBase = baseSha ? resolveBaseCommit(root, baseSha) : resolveBaseCommit(root, null);
	const delta = Array.isArray(changedFiles) ? changedFiles.map((f) => String(f).replace(/\\/g, '/')) : listDeltaFiles(root, resolvedBase);
	const scores = new Map();
	const bump = (file, pts, reason) => {
		const norm = String(file).replace(/\\/g, '/');
		if (!TEST_FILE_RE.test(norm)) return;
		if (!scores.has(norm)) scores.set(norm, { file: norm, score: 0, reasons: new Set() });
		const cur = scores.get(norm);
		cur.score += pts;
		if (reason) cur.reasons.add(reason);
	};

	const jsTargets = [];
	const hookTargets = [];
	for (const f of delta) {
		if (TEST_FILE_RE.test(f)) {
			bump(f, 300, 'changed-test');
		} else if (HOOK_FILE_RE.test(f)) {
			hookTargets.push(f);
		} else if (CODE_EXT_RE.test(f)) {
			jsTargets.push(f);
		}
	}

	if (jsTargets.length > 0) {
		const map = buildCodeMap(root);
		if (!map.disabled) {
			const present = jsTargets.filter((f) => Object.hasOwn(map.files, f));
			if (present.length > 0) {
				const q = queryTests(map, present, { limit: 200 });
				if (q.ok && Array.isArray(q.tests)) {
					for (const item of q.tests) {
						bump(item.file, item.score, `code-map:${(item.reasons || []).join('+')}`);
					}
				}
			}
		}
	}

	if (hookTargets.length > 0) {
		const hookScores = scanHookRevDeps(root, hookTargets);
		for (const item of hookScores.values()) {
			bump(item.file, item.score, item.reasons.join('+'));
		}
	}

	const allOwners = [...scores.values()]
		.sort((a, b) => (b.score - a.score) || (a.file < b.file ? -1 : a.file > b.file ? 1 : 0))
		.map((x) => ({ file: x.file, score: x.score, reasons: [...x.reasons].sort() }));

	const top2 = allOwners.slice(0, cap).map((x) => x.file);
	const skippedOwners = Math.max(0, allOwners.length - top2.length);
	const patternHints = top2.map((f) => `node --test --test-name-pattern="<failing-test>" ${f}`);
	return {
		ok: true,
		changedFiles: delta,
		top2,
		allOwners,
		skippedOwners,
		patternHints,
	};
}

/**
 * Run 0-exec delta static parity checks via scripts/verify.mjs --delta-parity.
 */
export function runDeltaStaticParity(repoRoot, { baseSha, prBody = null, prTitle = null } = {}) {
	const root = path.resolve(repoRoot);
	const verifyScript = path.join(KIT_ROOT, 'scripts', 'verify.mjs');
	if (!fs.existsSync(verifyScript) || isLinkPath(verifyScript)) {
		return {
			ok: false,
			exitCode: 2,
			hookFault: true,
			checks: [],
			error: `trusted verify.mjs missing at ${verifyScript}`,
		};
	}
	const args = [verifyScript, '--delta-parity', String(baseSha), '--json'];
	if (prBody) args.push('--pr-body', String(prBody));
	if (prTitle) args.push('--pr-title', String(prTitle));
	const ran = spawnSync(process.execPath, args, {
		cwd: root,
		encoding: 'utf8',
		timeout: 90000,
		maxBuffer: 16 * 1024 * 1024,
		windowsHide: true,
	});
	let parsed = null;
	try { parsed = JSON.parse(String(ran.stdout || '').trim()); } catch { parsed = null; }
	if (parsed && typeof parsed === 'object') {
		return { ok: ran.status === 0 && Boolean(parsed.ok), exitCode: ran.status ?? 2, checks: parsed.checks || [], raw: ran.stdout };
	}
	return {
		ok: false,
		exitCode: ran.status ?? 2,
		checks: [],
		error: String(ran.stderr || ran.stdout || (ran.error && ran.error.message) || 'delta parity failed').trim(),
	};
}

export function mintRecoveryReceipt({
	repoRoot,
	baseRef = null,
	remoteRef = null,
	ttlMs = RECEIPT_DEFAULT_TTL_MS,
	prBody = null,
	prTitle = null,
	skipStatic = false,
	claudeHome = null,
	key = null,
} = {}) {
	try {
		const root = path.resolve(repoRoot || process.cwd());
		const killState = isRailKilled({ repoRoot: root, claudeHome, key });
		if (killState.killed) {
			return { ok: false, exitCode: 1, hookFault: false, code: 'RAIL_KILLED', error: `recovery rail is killed (${killState.reason || 'owner'})` };
		}
		const signingKey = resolveSigningKey(root, { key, claudeHome });
		if (!signingKey) {
			return { ok: false, exitCode: 2, hookFault: true, code: 'MISSING_SIGNING_KEY', error: 'red-run.key missing; cannot sign recovery receipt' };
		}
		const headSha = resolveCommit(root, 'HEAD');
		const treeRes = gitRead(root, ['rev-parse', '--verify', '--quiet', 'HEAD^{tree}']);
		const treeSha = treeRes.status === 0 ? treeRes.stdout.trim() : '';
		if (!headSha || !SHA40.test(treeSha)) {
			return { ok: false, exitCode: 2, hookFault: true, code: 'GIT_HEAD_FAULT', error: 'cannot resolve HEAD or HEAD^{tree}' };
		}
		const resolvedBase = resolveBaseCommit(root, baseRef);
		if (!resolvedBase) {
			return { ok: false, exitCode: 2, hookFault: true, code: 'GIT_BASE_FAULT', error: 'cannot resolve base commit' };
		}
		if (resolvedBase === headSha) {
			return { ok: false, exitCode: 1, hookFault: false, code: 'EMPTY_BASE_DELTA', error: 'base commit equals HEAD; commit changes before minting a recovery receipt' };
		}
		const baseLabel = baseRef || resolvedBase;
		let resolvedRemoteRef = remoteRef;
		if (!resolvedRemoteRef) {
			const br = gitRead(root, ['symbolic-ref', '--quiet', 'HEAD']);
			resolvedRemoteRef = br.status === 0 && br.stdout.trim() ? br.stdout.trim() : 'refs/heads/detached';
		}

		let staticResult = { ok: true, checks: [] };
		if (!skipStatic) {
			staticResult = runDeltaStaticParity(root, { baseSha: resolvedBase, prBody, prTitle });
			if (!staticResult.ok) {
				return {
					ok: false,
					exitCode: staticResult.hookFault ? 2 : 1,
					hookFault: Boolean(staticResult.hookFault),
					code: staticResult.hookFault ? 'DELTA_STATIC_FAULT' : 'DELTA_STATIC_FAILED',
					error: staticResult.error || 'delta static parity failed; fix findings before minting recovery receipt',
					staticResult,
				};
			}
		}

		const ranked = rankImpactTests(root, { baseSha: resolvedBase, limit: MAX_TOP_SUITES });
		const patchSha = computePatchSha(root, resolvedBase, headSha);
		const clampedTtl = Math.min(RECEIPT_MAX_TTL_MS, Math.max(60 * 1000, Number.isFinite(ttlMs) ? ttlMs : RECEIPT_DEFAULT_TTL_MS));
		const now = Date.now();
		const receipt = signRecoveryReceipt({
			headSha,
			baseRef: baseLabel,
			remoteRef: resolvedRemoteRef,
			treeSha,
			patchSha,
			worktreeSlot: worktreeSlotOf(root),
			issuedAt: new Date(now).toISOString(),
			expiresAt: new Date(now + clampedTtl).toISOString(),
			skippedOwners: ranked.skippedOwners,
			top2: ranked.top2,
		}, signingKey, 'k1');

		const serialized = `${JSON.stringify(receipt)}\n`;
		const file = receiptPathFor(root);
		const common = checkCommonDir(root);
		const stopAt = common.ok && common.commonDir ? common.commonDir : path.dirname(file);
		writeAtomicAscii(file, serialized, { maxBytes: RECEIPT_MAX_BYTES, stopAt });

		return {
			ok: true,
			exitCode: 0,
			hookFault: false,
			path: file,
			bytes: Buffer.byteLength(serialized, 'utf8'),
			receipt,
			ranked,
			staticResult,
		};
	} catch (err) {
		return {
			ok: false,
			exitCode: err instanceof MemorySecurityError ? err.exitCode : 2,
			hookFault: true,
			code: err.code || 'MINT_FAULT',
			error: String((err && err.message) || err),
		};
	}
}

// ============================================================================
// 4. Write-Time Scrub on memory note (<= 400 B ASCII, nlink === 1, no cross-role)
// ============================================================================

function safeToken(raw, label) {
	const s = String(raw ?? '').trim();
	if (!SAFE_TOKEN_RE.test(s) || FORBIDDEN_KEYS.has(s) || s.includes('..')) {
		throw new MemorySecurityError(`invalid ${label}`, 'INVALID_TOKEN');
	}
	return s;
}

export function writeMemoryNote({
	commonDir,
	repoRoot = null,
	worktreeRoot = null,
	buildKey = 'default',
	sessionId,
	role,
	text,
	key = null,
	claudeHome = null,
} = {}) {
	let fd = null;
	try {
		if (repoRoot) {
			const killState = isRailKilled({ repoRoot, claudeHome, key });
			if (killState.killed) {
				return { ok: false, exitCode: 1, hookFault: false, code: 'RAIL_KILLED', error: 'recovery rail is killed by owner' };
			}
		}
		if (typeof commonDir !== 'string' || !commonDir.trim()) {
			throw new MemorySecurityError('commonDir is required', 'INVALID_COMMON_DIR');
		}
		const absCommon = path.resolve(commonDir);
		if (hasSymlinkAncestor(absCommon)) {
			throw new MemorySecurityError('commonDir traverses symlink or junction', 'SYMLINK_REJECTED');
		}
		const cleanSession = safeToken(sessionId, 'sessionId');
		const cleanRole = safeToken(String(role || '').toLowerCase(), 'role');
		const cleanBuildKey = isKey(String(buildKey || '')) ? String(buildKey) : (slugKey(buildKey) || 'default');
		const wtHash = worktreeRoot ? sha256Hex(normReal(worktreeRoot)).slice(0, 12) : 'wt0';

		if (typeof text !== 'string' || text.trim() === '') {
			return { ok: false, exitCode: 1, hookFault: false, code: 'EMPTY_NOTE', error: 'note text is required' };
		}
		// Reject non-ASCII or control characters BEFORE stripping so invisible/non-ASCII inputs never sneak through.
		if (!PRINTABLE_ASCII.test(text)) {
			return { ok: false, exitCode: 1, hookFault: false, code: 'NON_ASCII_NOTE', error: 'note must be single-line printable ASCII' };
		}

		// Write-time secret & PI/hostile-action scrub (zero secret echo).
		const secretHit = findSecretShape(text, 'note') || (hasCombinedSecret([text, cleanSession, cleanBuildKey]) ? 'combined_secret_detected' : null);
		if (secretHit) {
			return { ok: false, exitCode: 1, hookFault: false, code: 'NOTE_SECRET_DETECTED', error: 'note failed credential scan: secret_detected' };
		}
		if (NOTE_PI_RE.test(stripInvisible(text))) {
			return { ok: false, exitCode: 1, hookFault: false, code: 'NOTE_PI_DETECTED', error: 'note failed write-time scrub: prompt_injection_detected' };
		}
		const fieldScan = scanTextField(text, 'note');
		if (!fieldScan.ok) {
			if (/_secret_detected$/.test(fieldScan.reason)) {
				return { ok: false, exitCode: 1, hookFault: false, code: 'NOTE_SECRET_DETECTED', error: 'note failed credential scan: secret_detected' };
			}
			return { ok: false, exitCode: 1, hookFault: false, code: 'NOTE_POLICY_REJECTED', error: `note failed write-time scrub: ${fieldScan.reason}` };
		}

		const scratchDir = path.join(absCommon, 'kit-memory', 'scratch');
		if (!ensurePlainDir(scratchDir, absCommon)) {
			throw new MemorySecurityError('scratch directory traverses symlink or junction', 'SYMLINK_REJECTED');
		}
		const noteFile = path.join(scratchDir, `${cleanSession}.jsonl`);
		if (hasSymlinkAncestor(noteFile, absCommon) || isLinkPath(noteFile)) {
			throw new MemorySecurityError('note file traverses symlink or junction', 'SYMLINK_REJECTED');
		}
		const pre = fs.lstatSync(noteFile, { throwIfNoEntry: false, bigint: true });
		if (pre) {
			if (pre.isSymbolicLink() || !pre.isFile() || pre.nlink !== 1n) {
				throw new MemorySecurityError('note file is symlink, non-file, or hardlinked', 'UNSAFE_NOTE_FILE');
			}
			const existing = readSafeAsciiFile(noteFile, { maxBytes: SESSION_NOTE_MAX_BYTES, stopAt: absCommon });
			const existingLines = existing.text.split(/\r?\n/).filter((l) => l.trim());
			if (existingLines.length >= SESSION_NOTE_MAX_COUNT) {
				return { ok: false, exitCode: 1, hookFault: false, code: 'SESSION_NOTE_CAP', error: `session note count cap (${SESSION_NOTE_MAX_COUNT}) reached` };
			}
		}

		const baseRow = {
			at: new Date().toISOString(),
			sessionId: cleanSession,
			role: cleanRole,
			wt: wtHash,
			bk: cleanBuildKey,
			text: text.trim(),
		};
		const rowSha256 = sha256Hex(canonJson(baseRow)).slice(0, 16);
		const finalRow = { ...baseRow, rowSha256 };
		const line = JSON.stringify(finalRow);
		if (findSecretShape(line, 'serialized')) {
			return { ok: false, exitCode: 1, hookFault: false, code: 'NOTE_SECRET_DETECTED', error: 'note failed pre-write credential scan: secret_detected' };
		}
		if (!PRINTABLE_ASCII.test(line)) {
			return { ok: false, exitCode: 1, hookFault: false, code: 'NON_ASCII_NOTE', error: 'serialized note is not pure ASCII' };
		}
		const bytes = Buffer.byteLength(line, 'utf8');
		if (bytes > NOTE_MAX_BYTES) {
			return { ok: false, exitCode: 1, hookFault: false, code: 'NOTE_OVERSIZE', error: `note row (${bytes} B) exceeds ${NOTE_MAX_BYTES} B cap` };
		}
		const existingBytes = pre ? Number(pre.size) : 0;
		if (existingBytes + bytes + 1 > SESSION_NOTE_MAX_BYTES) {
			return { ok: false, exitCode: 1, hookFault: false, code: 'SESSION_NOTE_CAP', error: `session note byte cap (${SESSION_NOTE_MAX_BYTES}) reached` };
		}

		const nof = fs.constants.O_NOFOLLOW || 0;
		const flags = pre
			? (fs.constants.O_APPEND | fs.constants.O_WRONLY | nof)
			: (fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_APPEND | fs.constants.O_WRONLY | nof);
		fd = fs.openSync(noteFile, flags, 0o600);
		const fst = fs.fstatSync(fd, { bigint: true });
		if (!fst.isFile() || fst.nlink !== 1n) {
			throw new MemorySecurityError('note file failed fstat regular/nlink===1 check', 'HARDLINK_REJECTED');
		}
		if (pre && (fst.dev !== pre.dev || fst.ino !== pre.ino)) {
			throw new MemorySecurityError('note file changed between lstat and open', 'TOCTOU_REJECTED');
		}
		if (Number(fst.size) + bytes + 1 > SESSION_NOTE_MAX_BYTES) {
			return { ok: false, exitCode: 1, hookFault: false, code: 'SESSION_NOTE_CAP', error: `session note byte cap (${SESSION_NOTE_MAX_BYTES}) reached` };
		}
		fs.writeSync(fd, `${line}\n`, undefined, 'utf8');
		if (process.platform !== 'win32') {
			try { fs.chmodSync(noteFile, 0o600); } catch { /* ignore */ }
		}
		return { ok: true, exitCode: 0, hookFault: false, path: noteFile, bytes, row: finalRow };
	} catch (err) {
		return {
			ok: false,
			exitCode: err instanceof MemorySecurityError ? err.exitCode : 2,
			hookFault: true,
			code: err.code || 'NOTE_WRITE_FAULT',
			error: String((err && err.message) || err),
		};
	} finally {
		if (fd !== null) {
			try { fs.closeSync(fd); } catch { /* ignore */ }
		}
	}
}

/**
 * Read memory notes for the caller's own (role, sessionId).
 * Bans cross-role raw scratch/*.jsonl reads fail-closed (CROSS_ROLE_READ_DENIED, exitCode=2).
 */
export function readMemoryNotes({ commonDir, sessionId, callerRole, callerSessionId } = {}) {
	try {
		const absCommon = path.resolve(String(commonDir || ''));
		const cleanSession = safeToken(sessionId, 'sessionId');
		const cleanCallerRole = safeToken(String(callerRole || '').toLowerCase(), 'callerRole');
		const cleanCallerSession = safeToken(callerSessionId || sessionId, 'callerSessionId');
		if (cleanCallerSession !== cleanSession) {
			return {
				ok: false,
				exitCode: 2,
				hookFault: true,
				code: 'CROSS_SESSION_READ_DENIED',
				error: 'raw cross-session scratch/*.jsonl reads are banned',
				notes: [],
			};
		}
		const noteFile = path.join(absCommon, 'kit-memory', 'scratch', `${cleanSession}.jsonl`);
		const loaded = readSafeAsciiFile(noteFile, { maxBytes: SESSION_NOTE_MAX_BYTES, stopAt: absCommon });
		if (!loaded.exists) return { ok: true, exitCode: 0, hookFault: false, notes: [] };
		const notes = [];
		for (const rawLine of loaded.text.split(/\r?\n/)) {
			if (!rawLine.trim()) continue;
			const row = JSON.parse(rawLine);
			if (!isObject(row) || typeof row.role !== 'string') {
				throw new MemorySecurityError('corrupt note row in scratch jsonl', 'CORRUPT_NOTE_ROW');
			}
			if (row.role.toLowerCase() !== cleanCallerRole) {
				return {
					ok: false,
					exitCode: 2,
					hookFault: true,
					code: 'CROSS_ROLE_READ_DENIED',
					error: `cross-role raw read of scratch/${cleanSession}.jsonl denied (${cleanCallerRole} != ${row.role})`,
					notes: [],
				};
			}
			notes.push(row);
		}
		return { ok: true, exitCode: 0, hookFault: false, notes };
	} catch (err) {
		return {
			ok: false,
			exitCode: err instanceof MemorySecurityError ? err.exitCode : 2,
			hookFault: true,
			code: err.code || 'NOTE_READ_FAULT',
			error: String((err && err.message) || err),
			notes: [],
		};
	}
}

// ============================================================================
// 5. Composite-Keyed lead-keys with Repo-Relative Paths + HMAC
// ============================================================================

export function leadKeyComposite(worktreeRoot, buildKey, sessionId) {
	const wtHash = sha256Hex(normReal(worktreeRoot)).slice(0, 16);
	const bk = isKey(String(buildKey || '')) ? String(buildKey) : slugKey(buildKey);
	if (!bk) throw new MemorySecurityError('invalid buildKey for lead-keys', 'INVALID_BUILD_KEY');
	const sid = safeToken(sessionId, 'sessionId');
	return `${wtHash}:${bk}:${sid}`;
}

function readLeadKeysDoc(commonDir, signingKey) {
	const absCommon = path.resolve(commonDir);
	const file = path.join(absCommon, 'kit-memory', 'lead-keys.json');
	const loaded = readSafeAsciiFile(file, { maxBytes: LEAD_KEYS_MAX_BYTES, stopAt: absCommon });
	if (!loaded.exists) return { file, exists: false, doc: { version: 1, entries: {} } };
	let doc;
	try { doc = JSON.parse(loaded.text); } catch {
		throw new MemorySecurityError('corrupt lead-keys.json', 'CORRUPT_LEAD_KEYS');
	}
	if (!isObject(doc) || doc.version !== 1 || !isObject(doc.entries)) {
		throw new MemorySecurityError('unkeyed or invalid lead-keys.json shape', 'INVALID_LEAD_KEYS');
	}
	if (!signingKey || typeof doc.hmac !== 'string' || !verifyMemoryRow(doc, signingKey)) {
		throw new MemorySecurityError('lead-keys.json HMAC verification failed', 'LEAD_KEYS_HMAC_TAMPER');
	}
	for (const [k, entry] of Object.entries(doc.entries)) {
		if (!/^[0-9a-f]{16}:[A-Za-z0-9._-]{1,64}:[A-Za-z0-9._-]{1,64}$/.test(k) || !isObject(entry)) {
			throw new MemorySecurityError(`invalid composite key in lead-keys.json: ${k}`, 'INVALID_LEAD_KEYS');
		}
		if (!Array.isArray(entry.paths) || !entry.paths.every(isRepoRelativePath)) {
			throw new MemorySecurityError('non-relative path in lead-keys.json', 'INVALID_LEAD_KEY_PATH');
		}
	}
	return { file, exists: true, doc };
}

export function writeLeadKey({ commonDir, worktreeRoot, buildKey, sessionId, paths = [], meta = {}, key = null, claudeHome = null } = {}) {
	try {
		const absCommon = path.resolve(String(commonDir || ''));
		if (hasSymlinkAncestor(absCommon)) {
			throw new MemorySecurityError('commonDir traverses symlink or junction', 'SYMLINK_REJECTED');
		}
		const signingKey = key || resolveSigningKey(worktreeRoot || path.dirname(absCommon), { claudeHome });
		if (!signingKey) {
			throw new MemorySecurityError('red-run.key missing; cannot HMAC-sign lead-keys.json', 'MISSING_SIGNING_KEY');
		}
		if (!Array.isArray(paths) || !paths.every(isRepoRelativePath)) {
			return { ok: false, exitCode: 1, hookFault: false, code: 'INVALID_LEAD_KEY_PATH', error: 'all lead-keys paths must be repo-relative POSIX paths' };
		}
		const composite = leadKeyComposite(worktreeRoot, buildKey, sessionId);
		const { file, doc } = readLeadKeysDoc(absCommon, signingKey);
		const nextEntries = { ...doc.entries };
		nextEntries[composite] = {
			worktreeHash: composite.split(':')[0],
			buildKey: composite.split(':')[1],
			sessionId: composite.split(':')[2],
			paths: [...new Set(paths)].slice(0, 32),
			...(isObject(meta) && Object.keys(meta).length ? { meta } : {}),
			updatedAt: new Date().toISOString(),
		};
		const signed = signMemoryRow({ version: 1, entries: nextEntries, updatedAt: new Date().toISOString() }, signingKey, 'k1');
		const serialized = `${JSON.stringify(signed)}\n`;
		if (findSecretShape(serialized, 'lead_keys')) {
			return { ok: false, exitCode: 1, hookFault: false, code: 'LEAD_KEYS_SECRET_DETECTED', error: 'lead-keys failed credential scan: secret_detected' };
		}
		writeAtomicAscii(file, serialized, { maxBytes: LEAD_KEYS_MAX_BYTES, stopAt: absCommon });
		return { ok: true, exitCode: 0, hookFault: false, key: composite, path: file, entry: nextEntries[composite] };
	} catch (err) {
		return {
			ok: false,
			exitCode: err instanceof MemorySecurityError ? err.exitCode : 2,
			hookFault: true,
			code: err.code || 'LEAD_KEYS_FAULT',
			error: String((err && err.message) || err),
		};
	}
}

export function readLeadKey({ commonDir, worktreeRoot, buildKey, sessionId, key = null, claudeHome = null } = {}) {
	try {
		const absCommon = path.resolve(String(commonDir || ''));
		const signingKey = key || resolveSigningKey(worktreeRoot || path.dirname(absCommon), { claudeHome });
		if (!signingKey) {
			throw new MemorySecurityError('red-run.key missing; cannot verify lead-keys.json', 'MISSING_SIGNING_KEY');
		}
		const composite = leadKeyComposite(worktreeRoot, buildKey, sessionId);
		const { doc } = readLeadKeysDoc(absCommon, signingKey);
		const entry = Object.hasOwn(doc.entries, composite) ? doc.entries[composite] : null;
		return { ok: true, exitCode: 0, hookFault: false, key: composite, entry };
	} catch (err) {
		return {
			ok: false,
			exitCode: err instanceof MemorySecurityError ? err.exitCode : 2,
			hookFault: true,
			code: err.code || 'LEAD_KEYS_FAULT',
			error: String((err && err.message) || err),
			entry: null,
		};
	}
}

// ============================================================================
// 6. 235K Context Meter & Shadow Soak Telemetry (rollbackLatchPath: null)
// ============================================================================

export function measureContextMeter(filePathOrBytes, { limitTokens = CONTEXT_METER_LIMIT } = {}) {
	let bytes = 0;
	if (typeof filePathOrBytes === 'number' && Number.isFinite(filePathOrBytes)) {
		bytes = Math.max(0, filePathOrBytes);
	} else if (typeof filePathOrBytes === 'string' && filePathOrBytes) {
		const st = fs.lstatSync(path.resolve(filePathOrBytes), { throwIfNoEntry: false });
		if (st && st.isFile() && !st.isSymbolicLink()) bytes = st.size;
	}
	const tokens = Math.ceil(bytes / 4);
	const ratio = limitTokens > 0 ? Number((tokens / limitTokens).toFixed(4)) : 0;
	return { bytes, tokens, limitTokens, ratio, overLimit: tokens > limitTokens };
}

export function emitRecoveryShadowRow(commonDir, record = {}, opts = {}) {
	let fd = null;
	try {
		const override = opts.filePath || '';
		if (process.env.NODE_TEST_CONTEXT && !override) return { ok: true, skipped: true, hookFault: false };
		const file = override || (commonDir ? path.join(path.resolve(commonDir), 'shadow', RECOVERY_SHADOW_BASENAME) : '');
		if (!file) return { ok: true, skipped: true, hookFault: false };
		if (!ensurePlainDir(path.dirname(file))) {
			return { ok: false, hookFault: true, reason: 'parent_not_plain_dir' };
		}
		const pre = fs.lstatSync(file, { throwIfNoEntry: false, bigint: true });
		if (pre && (pre.isSymbolicLink() || !pre.isFile() || pre.nlink !== 1n)) {
			return { ok: false, hookFault: true, reason: 'unsafe_shadow_file' };
		}
		const redact = (v, max = 48, fb = 'none') => {
			const raw = stripInvisible(String(v ?? '')).replace(/[^\x20-\x7e]/g, '?').trim().slice(0, max);
			if (!raw) return fb;
			return findSecretShape(raw, 'shadow') ? '[REDACTED]' : raw;
		};
		const clean = {
			at: redact(record.at || new Date().toISOString(), 40),
			sha: SHA40.test(String(record.sha || '')) ? String(record.sha).toLowerCase() : '0'.repeat(40),
			mode: record.mode === 'enforce' ? 'enforce' : 'shadow',
			offRail: Boolean(record.offRail),
			decision: redact(record.decision, 32, 'allow'),
			skippedOwners: Number.isInteger(record.skippedOwners) ? record.skippedOwners : 0,
			hookFault: Boolean(record.hookFault),
		};
		const rowSha256 = sha256Hex(canonJson(clean));
		const row = { ...clean, rowSha256 };
		const line = JSON.stringify(row);
		if (Buffer.byteLength(line, 'utf8') > RECOVERY_SHADOW_ROW_MAX || !PRINTABLE_ASCII.test(line)) {
			return { ok: false, hookFault: true, reason: 'shadow_row_cap_or_ascii' };
		}
		const nof = fs.constants.O_NOFOLLOW || 0;
		const flags = pre
			? (fs.constants.O_APPEND | fs.constants.O_WRONLY | nof)
			: (fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_APPEND | fs.constants.O_WRONLY | nof);
		fd = fs.openSync(file, flags, 0o600);
		const fst = fs.fstatSync(fd, { bigint: true });
		if (!fst.isFile() || fst.nlink !== 1n) return { ok: false, hookFault: true, reason: 'fstat_nlink' };
		if (pre && (fst.dev !== pre.dev || fst.ino !== pre.ino)) return { ok: false, hookFault: true, reason: 'dev_ino_mismatch' };
		fs.writeSync(fd, `${line}\n`, undefined, 'utf8');
		if (process.platform !== 'win32') {
			try { fs.chmodSync(file, 0o600); } catch { /* ignore */ }
		}
		return { ok: true, skipped: false, hookFault: false, row };
	} catch {
		return { ok: false, hookFault: true, reason: 'shadow_write_error' };
	} finally {
		if (fd !== null) {
			try { fs.closeSync(fd); } catch { /* ignore */ }
		}
	}
}

// ============================================================================
// 7. Off-Rail Detection & Pre-Push / Bus-Emit Gate
// ============================================================================

function readRailMode(repoRoot, baseSha, commonDir = '') {
	const mainRoot = commonDir ? path.dirname(commonDir) : '';
	let hasKitInstall = fs.existsSync(path.join(repoRoot, '.kit', 'kit-version.json'))
		|| Boolean(mainRoot && fs.existsSync(path.join(mainRoot, '.kit', 'kit-version.json')));
	if (!baseSha) return hasKitInstall ? RAIL_DEFAULT_MODE : 'shadow';
	if (!hasKitInstall) {
		const baseKit = gitRead(repoRoot, ['ls-tree', '--name-only', baseSha, '--', '.kit/kit-version.json']);
		if (baseKit.status === 0 && baseKit.stdout.trim()) hasKitInstall = true;
	}
	const listed = gitRead(repoRoot, ['ls-tree', '--name-only', baseSha, '--', 'kit.config.json']);
	if (listed.status !== 0) {
		throw new MemorySecurityError(`git ls-tree failed for ${baseSha}:kit.config.json`, 'RAIL_MODE_FAULT');
	}
	if (!listed.stdout.trim()) return hasKitInstall ? RAIL_DEFAULT_MODE : 'shadow';
	const shown = gitRead(repoRoot, ['show', `${baseSha}:kit.config.json`]);
	if (shown.status !== 0 || !shown.stdout) {
		throw new MemorySecurityError(`git show failed for ${baseSha}:kit.config.json`, 'RAIL_MODE_FAULT');
	}
	let j;
	try { j = JSON.parse(shown.stdout); } catch {
		throw new MemorySecurityError(`corrupt kit.config.json at ${baseSha}`, 'RAIL_MODE_FAULT');
	}
	if (!isObject(j)) {
		throw new MemorySecurityError(`invalid kit.config.json at ${baseSha}`, 'RAIL_MODE_FAULT');
	}
	if (j.recoveryRail && j.recoveryRail.rollbackLatchPath !== undefined && j.recoveryRail.rollbackLatchPath !== null) {
		throw new MemorySecurityError(`non-null recoveryRail.rollbackLatchPath rejected at ${baseSha}`, 'RAIL_ROLLBACK_LATCH_FORBIDDEN');
	}
	return RAIL_DEFAULT_MODE;
}

function evaluateM8CloseoutGate(root, baseSha, { headRef = 'HEAD', changedFiles = null, m8Receipt = null, m8ReceiptPath = null, m8Key = null, consumeM8Nonce = false, nowMs = Date.now() } = {}) {
	if (ciFixGates && typeof ciFixGates.checkM8CloseoutGate === 'function') {
		return ciFixGates.checkM8CloseoutGate(root, {
			baseSha,
			headRef,
			changedFiles,
			receipt: m8Receipt,
			receiptPath: m8ReceiptPath,
			key: m8Key,
			consumeNonce: Boolean(consumeM8Nonce),
			nowMs,
			log: true,
		});
	}
	let diffFiles = [];
	if (Array.isArray(changedFiles)) {
		diffFiles = changedFiles.map((f) => String(f || '').replace(/\\/g, '/').replace(/^\.\//, ''));
	} else if (baseSha) {
		const df = gitRead(root, ['diff', '--name-only', '--no-renames', `${baseSha}...${headRef}`]);
		if (df.status !== 0) {
			const mb = gitRead(root, ['merge-base', baseSha, headRef]);
			if (mb.status !== 0) {
				const ls = gitRead(root, ['ls-tree', '-r', '--name-only', headRef]);
				if (ls.status !== 0) {
					return { ok: false, gate: 'M8', skipped: false, code: 'DIFF_UNREADABLE', errors: ['cannot read diff for M8 closeout gate'] };
				}
				diffFiles = ls.stdout.split(/\r?\n/).map((s) => s.trim().replace(/\\/g, '/').replace(/^\.\//, '')).filter(Boolean);
			} else {
				return { ok: false, gate: 'M8', skipped: false, code: 'DIFF_UNREADABLE', errors: ['cannot read diff for M8 closeout gate'] };
			}
		} else {
			diffFiles = df.stdout.split(/\r?\n/).map((s) => s.trim().replace(/\\/g, '/').replace(/^\.\//, '')).filter(Boolean);
		}
	} else {
		return { ok: false, gate: 'M8', skipped: false, code: 'DIFF_UNREADABLE', errors: ['cannot read diff for M8 closeout gate: baseSha is missing'] };
	}
	if (!diffFiles.some((f) => CLOSEOUT_FILE_RE.test(f))) {
		return { ok: true, gate: 'M8', skipped: true, code: 'NO_CLOSEOUT_CHANGE', errors: [] };
	}
	return { ok: false, gate: 'M8', skipped: false, code: 'M8_GATE_UNAVAILABLE', errors: ['M8 closeout gate unavailable: ci-fix-gates.mjs is missing'] };
}

function detectOffRail(repoRoot, commonDir) {
	const reasons = [];
	const gitDirRes = gitRead(repoRoot, ['rev-parse', '--path-format=absolute', '--git-dir']);
	const gitDir = gitDirRes.status === 0 ? gitDirRes.stdout.trim() : '';
	if (gitDir) {
		const marker = path.join(gitDir, 'kit-off-rail.json');
		const mRes = readSafeAsciiFile(marker, { maxBytes: 4096, stopAt: commonDir || gitDir });
		if (mRes.exists) {
			let doc;
			try { doc = JSON.parse(mRes.text); } catch {
				throw new MemorySecurityError('corrupt kit-off-rail.json', 'CORRUPT_OFF_RAIL_MARKER');
			}
			if (!isObject(doc)) {
				throw new MemorySecurityError('invalid kit-off-rail.json', 'CORRUPT_OFF_RAIL_MARKER');
			}
			reasons.push('off-rail-marker');
		}
	}
	if (commonDir) {
		const snagFile = path.join(commonDir, 'kit-hook-snag.json');
		const sRes = readSafeAsciiFile(snagFile, { maxBytes: 4096, stopAt: commonDir });
		if (sRes.exists) {
			let s;
			try { s = JSON.parse(sRes.text); } catch {
				throw new MemorySecurityError('corrupt kit-hook-snag.json', 'CORRUPT_HOOK_SNAG');
			}
			if (!isObject(s)) {
				throw new MemorySecurityError('invalid kit-hook-snag.json', 'CORRUPT_HOOK_SNAG');
			}
			if (s.status === 'open') reasons.push('snag');
		}
		const roundsFile = path.join(commonDir, 'kit-fix-rounds.jsonl');
		const rRes = readSafeAsciiFile(roundsFile, { maxBytes: 65536, stopAt: commonDir });
		if (rRes.exists) {
			let last = null;
			for (const line of rRes.text.split(/\r?\n/)) {
				if (!line.trim()) continue;
				let row;
				try { row = JSON.parse(line); } catch {
					throw new MemorySecurityError('corrupt kit-fix-rounds.jsonl', 'CORRUPT_FIX_ROUNDS');
				}
				if (!isObject(row)) {
					throw new MemorySecurityError('invalid row in kit-fix-rounds.jsonl', 'CORRUPT_FIX_ROUNDS');
				}
				last = row;
			}
			if (last && Number.isInteger(last.round) && last.round >= 1 && !last.reset) reasons.push('rework>=1');
		}
	}
	return reasons;
}

export function checkPushRecoveryRail({
	repoRoot,
	baseRef = null,
	remoteRef = null,
	pushedRefs = null,
	enforce = false,
	requireReceipt = false,
	claudeHome = null,
	key = null,
	m8Receipt = null,
	m8ReceiptPath = null,
	m8Key = null,
	consumeM8Nonce = false,
	changedFiles = null,
	nowMs = Date.now(),
} = {}) {
	try {
		const root = path.resolve(repoRoot || process.cwd());
		const common = checkCommonDir(root);
		const commonDir = common.ok ? common.commonDir : '';
		const resolvedBase = resolveBaseCommit(root, baseRef);
		const mode = enforce ? 'enforce' : readRailMode(root, resolvedBase, commonDir);
		const offRailReasons = detectOffRail(root, commonDir);
		const isOffRail = Boolean(requireReceipt || offRailReasons.length > 0);
		const headSha = resolveCommit(root, 'HEAD') || '0'.repeat(40);
		const nonDeleteRefs = Array.isArray(pushedRefs)
			? pushedRefs.filter((r) => r && typeof r.localSha === 'string' && !/^0{40}$/.test(r.localSha))
			: [];
		const effectiveRemoteRef = remoteRef || (nonDeleteRefs.length === 1 ? nonDeleteRefs[0].remoteRef : null);

		// #182 M8 Closeout Gate: runs independently of rail-kill so rail-kill never skips M8 closeout enforcement.
		let m8;
		if (Array.isArray(pushedRefs)) {
			if (nonDeleteRefs.length === 0) {
				m8 = { ok: true, gate: 'M8', skipped: true, code: 'DELETE_ONLY_PUSH', errors: [] };
			} else {
				const targetShas = [...new Set(nonDeleteRefs.map((r) => r.localSha))];
				m8 = { ok: true, gate: 'M8', skipped: true, code: 'NO_CLOSEOUT_CHANGE', errors: [] };
				for (const targetSha of targetShas) {
					const cur = evaluateM8CloseoutGate(root, resolvedBase, {
						headRef: targetSha,
						changedFiles,
						m8Receipt,
						m8ReceiptPath,
						m8Key,
						consumeM8Nonce,
						nowMs,
					});
					m8 = cur;
					if (!cur.ok) break;
				}
			}
		} else {
			m8 = evaluateM8CloseoutGate(root, resolvedBase, {
				headRef: 'HEAD',
				changedFiles,
				m8Receipt,
				m8ReceiptPath,
				m8Key,
				consumeM8Nonce,
				nowMs,
			});
		}
		if (!m8.ok) {
			const isFault = M8_FAULT_CODES.has(m8.code);
			if (commonDir) {
				emitRecoveryShadowRow(commonDir, { sha: headSha, mode, offRail: isOffRail, decision: 'block-m8-closeout', hookFault: isFault });
			}
			return {
				ok: false,
				exitCode: isFault ? 2 : 1,
				hookFault: isFault,
				offRail: isOffRail,
				mode,
				decision: 'block-m8-closeout',
				m8,
				errors: m8.errors || ['M8 closeout gate failed'],
			};
		}

		const killState = isRailKilled({ repoRoot: root, claudeHome, key });
		if (killState.killed) {
			return { ok: true, exitCode: 0, hookFault: false, killed: true, offRail: false, decision: 'rail-killed', m8 };
		}

		const receiptCheck = readAndVerifyRecoveryReceipt(root, {
			baseRef: baseRef || null,
			remoteRef: effectiveRemoteRef,
			claudeHome,
			key,
			nowMs,
		});

		// Security tamper on an existing receipt file ALWAYS fails closed (exit 2), even on-rail or in shadow mode.
		if (receiptCheck.exists && receiptCheck.hookFault) {
			if (commonDir) {
				emitRecoveryShadowRow(commonDir, { sha: headSha, mode, offRail: isOffRail, decision: 'fault', hookFault: true });
			}
			return {
				ok: false,
				exitCode: 2,
				hookFault: true,
				offRail: isOffRail,
				mode,
				m8,
				errors: receiptCheck.errors,
			};
		}

		if (!isOffRail) {
			return { ok: true, exitCode: 0, hookFault: false, offRail: false, mode, decision: 'on-rail', m8 };
		}

		// Verify every non-delete pushed ref matches the receipt's bound headSha and remoteRef.
		const refErrors = [];
		if (receiptCheck.ok && nonDeleteRefs.length > 0) {
			for (const ref of nonDeleteRefs) {
				if (ref.localSha !== receiptCheck.receipt.headSha) {
					refErrors.push(`pushed sha ${ref.localSha} does not match receipt headSha ${receiptCheck.receipt.headSha}`);
				}
				if (ref.remoteRef !== receiptCheck.receipt.remoteRef) {
					refErrors.push(`pushed remoteRef ${ref.remoteRef} does not match receipt remoteRef ${receiptCheck.receipt.remoteRef}`);
				}
			}
		}

		if (receiptCheck.ok && refErrors.length === 0) {
			if (commonDir) {
				emitRecoveryShadowRow(commonDir, {
					sha: headSha,
					mode,
					offRail: true,
					decision: 'allow-receipt',
					skippedOwners: receiptCheck.receipt.skippedOwners || 0,
					hookFault: false,
				});
			}
			return { ok: true, exitCode: 0, hookFault: false, offRail: true, mode, decision: 'allow-receipt', receipt: receiptCheck.receipt, m8 };
		}

		const allErrors = [...(receiptCheck.errors || []), ...refErrors];
		const decision = mode === 'enforce' ? 'block-missing-receipt' : 'shadow-would-block';
		if (commonDir) {
			emitRecoveryShadowRow(commonDir, { sha: headSha, mode, offRail: true, decision, hookFault: false });
		}
		if (mode === 'enforce') {
			return {
				ok: false,
				exitCode: 1,
				hookFault: false,
				offRail: true,
				mode,
				decision,
				reasons: offRailReasons,
				m8,
				errors: allErrors,
			};
		}
		return {
			ok: true,
			exitCode: 0,
			hookFault: false,
			offRail: true,
			mode,
			decision,
			reasons: offRailReasons,
			m8,
			warnings: allErrors,
		};
	} catch (err) {
		return {
			ok: false,
			exitCode: err instanceof MemorySecurityError ? err.exitCode : 2,
			hookFault: true,
			errors: [String((err && err.message) || err)],
		};
	}
}

// ============================================================================
// CLI Entrypoint
// ============================================================================

function parseRefsFromStdin() {
	try {
		const raw = fs.readFileSync(0, 'utf8');
		const lines = raw.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
		if (!lines.length) return [];
		return lines.map((line) => {
			const parts = line.split(/\s+/);
			return { localRef: parts[0] || '', localSha: parts[1] || '', remoteRef: parts[2] || '', remoteSha: parts[3] || '' };
		});
	} catch {
		return [];
	}
}

export function runCli(argv) {
	const cmd = argv[0] || '';
	const opt = (flag) => {
		const i = argv.indexOf(flag);
		return i >= 0 && i + 1 < argv.length ? argv[i + 1] : null;
	};
	const asJson = argv.includes('--json');
	const repoRoot = opt('--repo') || process.cwd();
	const out = (res) => ({
		exitCode: res.exitCode ?? (res.ok ? 0 : 1),
		stdout: asJson ? `${JSON.stringify(res)}\n` : (res.ok ? `${res.decision || 'ok'}\n` : ''),
		stderr: res.ok ? '' : `${(res.errors ? res.errors.join('; ') : res.error) || 'recovery-rail failed'}\n`,
	});

	if (cmd === 'mint') {
		const res = mintRecoveryReceipt({
			repoRoot,
			baseRef: opt('--base'),
			remoteRef: opt('--remote-ref'),
			prBody: opt('--pr-body'),
			prTitle: opt('--pr-title'),
		});
		return out(res);
	}
	if (cmd === 'verify') {
		const res = readAndVerifyRecoveryReceipt(repoRoot, {
			baseRef: opt('--base'),
			remoteRef: opt('--remote-ref'),
		});
		return out(res);
	}
	if (cmd === 'check-push') {
		const pushedRefs = argv.includes('--refs-stdin') ? parseRefsFromStdin() : null;
		const res = checkPushRecoveryRail({
			repoRoot,
			baseRef: opt('--base'),
			remoteRef: opt('--remote-ref') || null,
			pushedRefs,
			enforce: argv.includes('--enforce'),
			requireReceipt: argv.includes('--require-receipt'),
			m8ReceiptPath: opt('--m8-receipt') || null,
			consumeM8Nonce: argv.includes('--consume-m8-nonce'),
		});
		return out(res);
	}
	if (cmd === 'rank') {
		const res = rankImpactTests(repoRoot, { baseSha: opt('--base') });
		return { exitCode: 0, stdout: `${JSON.stringify(res)}\n`, stderr: '' };
	}
	if (cmd === 'note') {
		const common = checkCommonDir(repoRoot);
		if (!common.ok) return { exitCode: 2, stdout: '', stderr: `${common.errors.join('; ')}\n` };
		const res = writeMemoryNote({
			commonDir: common.commonDir,
			repoRoot,
			worktreeRoot: repoRoot,
			buildKey: opt('--build-key') || 'default',
			sessionId: opt('--session') || '',
			role: opt('--role') || '',
			text: opt('--text') || '',
		});
		return out(res);
	}
	if (cmd === 'notes-read') {
		const common = checkCommonDir(repoRoot);
		if (!common.ok) return { exitCode: 2, stdout: '', stderr: `${common.errors.join('; ')}\n` };
		const res = readMemoryNotes({
			commonDir: common.commonDir,
			sessionId: opt('--session') || '',
			callerRole: opt('--role') || '',
			callerSessionId: opt('--caller-session') || opt('--session') || '',
		});
		return { exitCode: res.exitCode, stdout: `${JSON.stringify(res)}\n`, stderr: res.ok ? '' : `${res.error}\n` };
	}
	if (cmd === 'lead-key-set') {
		const common = checkCommonDir(repoRoot);
		if (!common.ok) return { exitCode: 2, stdout: '', stderr: `${common.errors.join('; ')}\n` };
		const rawPaths = (opt('--paths') || '').split(',').map((s) => s.trim()).filter(Boolean);
		const res = writeLeadKey({
			commonDir: common.commonDir,
			worktreeRoot: repoRoot,
			buildKey: opt('--build-key') || '',
			sessionId: opt('--session') || '',
			paths: rawPaths,
		});
		return out(res);
	}
	if (cmd === 'lead-key-get') {
		const common = checkCommonDir(repoRoot);
		if (!common.ok) return { exitCode: 2, stdout: '', stderr: `${common.errors.join('; ')}\n` };
		const res = readLeadKey({
			commonDir: common.commonDir,
			worktreeRoot: repoRoot,
			buildKey: opt('--build-key') || '',
			sessionId: opt('--session') || '',
		});
		return { exitCode: res.exitCode, stdout: `${JSON.stringify(res)}\n`, stderr: res.ok ? '' : `${res.error}\n` };
	}
	if (cmd === 'rail-kill') {
		const res = setRailKill({
			mode: opt('--mode') || argv[1] || '',
			reason: opt('--reason') || '',
			repoRoot,
		});
		return out(res);
	}
	if (cmd === 'meter') {
		const res = measureContextMeter(opt('--file') || Number(opt('--bytes') || 0));
		return { exitCode: res.overLimit ? 1 : 0, stdout: `${JSON.stringify(res)}\n`, stderr: '' };
	}
	return {
		exitCode: 1,
		stdout: '',
		stderr: 'usage: recovery-rail.mjs <mint|verify|check-push|rank|note|notes-read|lead-key-set|lead-key-get|rail-kill|meter> [options]\n',
	};
}

const isMain = Boolean(process.argv[1]) && (() => {
	try {
		return normReal(process.argv[1]) === normReal(fileURLToPath(import.meta.url));
	} catch {
		return path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));
	}
})();
if (isMain) {
	const r = runCli(process.argv.slice(2));
	if (r.stdout) process.stdout.write(r.stdout);
	if (r.stderr) process.stderr.write(r.stderr);
	process.exit(r.exitCode);
}
