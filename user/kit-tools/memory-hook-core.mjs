// Intake #204 (v2.6.0 U5): Vendor-neutral memory hook core.
// Pure Node (node:* + kit modules), pure ASCII, zero deps, rollbackLatchPath: null.
// Kill switch always runs first via isMemoryKilled() sans killOpts (tamper/del -> exitCode 2).
// File/config tamper fails safe on Ch1: mem:off(fault), 0 B, exit 0.
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { MEMORY_OUTCOME_KINDS, deriveCanonicalSessionKey, hasSymlinkAncestor, readRedRunKey, signMemoryRow, validateMemoryOutcomeRow, verifyMemoryRow } from './contracts.mjs';
import { assertSafeRegularFile, loadShelf, MemorySecurityError, selectWithAbstain } from './memory-core.mjs';
import { callerProvFromEnv } from './memory-episodes.mjs';
import { isMemoryKilled } from './memory-kill.mjs';
import { readBoundedText, SafeReadError, scrubText } from './safe-read.mjs';
import safeSpawn from './safe-spawn.cjs';

export const SOAK_FILE = 'shadow-intake-204-vendor-neutral-memory.jsonl';
export const SOAK_MAX_BYTES = 400;
export const RECEIPT_PURPOSE = 'mem-receipt';
export const SOAK_PURPOSE = 'mem-soak';
export const MIN_PROMPT_CHARS = 12;
export const ROLLBACK_LATCH_PATH = null;
export const KNOWN_MODES = Object.freeze(['off', 'shadow', 'enforce']);
export const PROVIDERS = Object.freeze(['claude', 'agy', 'codex', 't3', 'generic']);
export const ALLOWED_ADAPTERS = PROVIDERS;
export const MEM_EVENTS_FILE = 'mem-events.jsonl';
export const MEM_EVENTS_ROT_FILE = 'mem-events.1.jsonl';
export const MEM_EVENTS_MAX_BYTES = 256 * 1024;
export const MEM_EVENTS_LOCK = 'mem-events.lock';
export const MEM_EVENTS_LOCK_BOUND_MS = 200;
export const SEAL_PURPOSE = 'mem-seal';
export const ROTATION_SEAL_FILE = 'rotation-seal.json';
export const ROTATION_SEAL_MAX_BYTES = 512;
export const ACTION_TAP_DIR = 'actions';
export const ACTION_TAP_MAX_BYTES = 512;
export const ACTION_TAP_FILE_MAX_BYTES = 256 * 1024;
export const WORKSPACE_PEEK_MAX_FILES = 16;
export const TURN0_BADGE_MAX_BYTES = 120;
export const MEM_BADGES_FEED_FILE = 'mem-badges.jsonl';
export const MEM_BADGES_FEED_MAX_BYTES = 65536;
export const MEM_BADGE_PURPOSE = 'mem-badge';
export const MEM_DAEMON_STATUS_FILE = 'mem-daemon-status.json';
export const MEM_DAEMON_STATUS_MAX_BYTES = 8192;
export const MEM_DAEMON_STATUS_PURPOSE = 'mem-daemon-status';
export const FEED_SCHEMA_VERSION = 1;

const MEM_LOCK_STALE_MS = 5000;
const SCRUB_LOCAL_MAX_BYTES = 16384;
const UNIT_FILES_MAX_BYTES = 16384;
const KID_RE = /^k\d+$/;
const PROHIBITED_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const CANONICAL_FALLBACK_PROVIDERS = new Set(['claude', 'agy', 'antigravity', 'codex', 'grok']);
const SLEEP_ARR = new Int32Array(new SharedArrayBuffer(4));
const RETRY_IO = new Set(['EPERM', 'EACCES', 'EBUSY']);
const OPEN_APPEND_FLAGS = fs.constants.O_WRONLY | fs.constants.O_APPEND | fs.constants.O_CREAT | (fs.constants.O_NOFOLLOW || 0);
const ACTION_CMD_TOOLS = new Set(['bash', 'powershell', 'pwsh', 'cmd', 'zsh', 'sh', 'fish', 'terminal', 'run_command', 'execute_command', 'shell', 'exec_command']);
const ACTION_EDIT_TOOLS = new Set(['edit', 'edit_file', 'write', 'write_file', 'write_to_file', 'replace_file_content', 'multi_replace_file_content', 'multiedit', 'notebookedit', 'apply_patch', 'strreplace', 'str_replace_editor', 'replace_in_file', 'apply_diff', 'create_file', 'patch']);
const ACTION_READ_TOOLS = new Set(['read', 'read_file', 'view_file', 'grep', 'grep_search', 'glob', 'find_by_name', 'list_dir', 'ls']);

const PRINTABLE_ASCII = /^[\x20-\x7e]*$/;
const MULTILINE_ASCII = /^[\x09\x0a\x0d\x20-\x7e]*$/;
const DAEMON_STATE_RE = /^[a-z0-9._:-]{1,32}$/i;
const PROVIDER_RE = /^[a-z][a-z0-9-]{1,23}$/;
const INVISIBLE_RE = /[\p{Cf}\p{Mn}\p{Me}\u115F\u1160\u3164\uFFA0\u200B-\u200F\u202A-\u202E\u2060-\u206F\uFE00-\uFE0F\uFEFF]/gu;
const CHITCHAT_RE = /^(?:hi|hey|hello|yo|ok|okay|yes|yep|yeah|no|nope|nah|sure|cool|nice|great|good|thanks|thank\s+you|thx|ty|got\s+it|sounds\s+good|looks\s+good|lgtm|awesome|perfect|done|bye|goodbye|morning|good\s+morning|good\s+night|please|ack|understood|noted|cheers|will\s+do|go\s+ahead|carry\s+on|continue)[!.?,\s]*$/i;
const T3_RELAY_RE = /^\s*\[T3 Code:.*sent this message,\s*not the user\.\]|^\[T3 Code:\s*the agent in T3 thread/i;
const FILE_PATH_RE = /(?:^|[\s"'`(])(?:[A-Za-z]:[\\/][^\s"'`)]+|\/(?:[A-Za-z0-9._-]+\/)+[A-Za-z0-9._-]+|\.{0,2}[\\/]?[A-Za-z0-9._-]+(?:[\\/][A-Za-z0-9._-]+)+\.[A-Za-z0-9]{1,10})(?=$|[\s"'`),:;!?])/;
const MEM_TOKEN_RE = /\[mem:([A-Za-z0-9_.:-]+)\]/gi;
export const STAGE_MAP = Object.freeze({
	UserPromptSubmit: 'prompt',
	PreInvocation: 'prompt',
	SessionStart: 'prompt',
	prompt: 'prompt',
	PreToolUse: 'pre_edit',
	pre_edit: 'pre_edit',
	preTool: 'pre_edit',
	PostToolUse: 'post_edit',
	post_edit: 'post_edit',
	postTool: 'post_edit',
	post_tool: 'post_edit',
	PreCompact: 'pre_compact',
	pre_compact: 'pre_compact',
	'pre-compact': 'pre_compact',
	Stop: 'stop',
	SubagentStop: 'stop',
	stop: 'stop',
	reply: 'stop',
});

function isObject(v) {
	return v !== null && typeof v === 'object' && !Array.isArray(v);
}

function cleanAscii(v, maxLen = 64) {
	return String(v ?? '').replace(INVISIBLE_RE, '').replace(/[^\x20-\x7e]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, maxLen);
}

export function stripInvisible(text) {
	return String(text ?? '').replace(INVISIBLE_RE, '').normalize('NFKC').replace(INVISIBLE_RE, '');
}

function normProvider(raw) {
	const p = String(raw ?? 'generic').trim().toLowerCase();
	return PROVIDER_RE.test(p) ? p : 'generic';
}

function commonDirOf(root) {
	if (!root) return null;
	const top = path.resolve(String(root));
	const dotGit = path.join(top, '.git');
	let st = null;
	try { st = fs.lstatSync(dotGit); } catch { return null; }
	if (st.isSymbolicLink()) return null;
	if (st.isDirectory()) return dotGit;
	if (!st.isFile()) return null;
	try {
		const m = /^gitdir:\s*(.+)$/m.exec(fs.readFileSync(dotGit, 'utf8'));
		if (!m) return null;
		const gitdir = path.resolve(top, m[1].trim());
		try {
			const rel = fs.readFileSync(path.join(gitdir, 'commondir'), 'utf8').trim();
			return rel ? path.resolve(gitdir, rel) : gitdir;
		} catch {
			return gitdir;
		}
	} catch {
		return null;
	}
}

/**
 * Resolve the project root and git commonDir by walking up from cwd.
 * Pins repoRoot to the nearest git repo or kit marker; never trusts caller repoRoot overrides.
 */
export function findProject(cwd = process.cwd()) {
	const start = path.resolve(String(cwd || process.cwd()));
	let repoRoot = null;
	try {
		const r = safeSpawn.gitRead(start, ['rev-parse', '--show-toplevel'], { encoding: 'utf8', timeout: 5000 });
		if (r && r.status === 0 && String(r.stdout || '').trim()) {
			repoRoot = path.resolve(String(r.stdout).trim());
		}
	} catch { /* fall back to fs walk */ }
	if (!repoRoot) {
		for (let dir = start; ; dir = path.dirname(dir)) {
			if (fs.existsSync(path.join(dir, '.git'))
				|| fs.existsSync(path.join(dir, '.kit', 'kit-version.json'))
				|| (fs.existsSync(path.join(dir, 'scripts', 'kit.mjs')) && fs.existsSync(path.join(dir, 'rules')))) {
				repoRoot = dir;
				break;
			}
			const up = path.dirname(dir);
			if (up === dir) break;
		}
	}
	const pinned = repoRoot || start;
	return { repoRoot: pinned, commonDir: commonDirOf(pinned), found: Boolean(repoRoot) };
}

/**
 * Length-prefixed SHA-256 session key so boundary shifts like (a, /b) vs (a/, b)
 * or (ab, c) vs (a, bc) never collide.
 */
export function computeSessionKey(provider, sessionId, worktreeId = '') {
	const p = String(provider ?? '');
	const s = String(sessionId ?? '');
	const w = String(worktreeId ?? '');
	const input = `${Buffer.byteLength(p, 'utf8')}:${p}\0${Buffer.byteLength(s, 'utf8')}:${s}\0${Buffer.byteLength(w, 'utf8')}:${w}`;
	return crypto.createHash('sha256').update(input, 'utf8').digest('hex').slice(0, 16);
}

/**
 * Read memoryPromptRoute strictly from origin/main:kit.config.json.
 * Default is "shadow" (0 B delivered). Never reads memoryAdapters or agent latches.
 */
export function readMemoryPromptRoute(repoRoot) {
	if (!repoRoot) return { mode: 'shadow', fault: false, source: 'default', rollbackLatchPath: null };
	let rev = '';
	try {
		const r = safeSpawn.gitRead(repoRoot, ['--no-replace-objects', 'rev-parse', '--verify', '--quiet', 'origin/main^{commit}'], { encoding: 'utf8', timeout: 5000 });
		if (r && r.status === 0) rev = String(r.stdout || '').trim();
	} catch {
		return { mode: 'shadow', fault: false, source: 'default', rollbackLatchPath: null };
	}
	if (!rev) return { mode: 'shadow', fault: false, source: 'default', rollbackLatchPath: null };
	let shown;
	try {
		shown = safeSpawn.gitRead(repoRoot, ['--no-replace-objects', 'show', `${rev}:kit.config.json`], { encoding: 'utf8', timeout: 5000 });
	} catch {
		return { mode: 'shadow', fault: true, source: 'config-fault', rollbackLatchPath: null };
	}
	if (!shown || shown.status !== 0 || !shown.stdout) {
		return { mode: 'shadow', fault: false, source: 'default', rollbackLatchPath: null };
	}
	let cfg;
	try {
		cfg = JSON.parse(String(shown.stdout));
	} catch {
		return { mode: 'shadow', fault: true, source: 'config-fault', rollbackLatchPath: null };
	}
	if (!isObject(cfg)) return { mode: 'shadow', fault: true, source: 'config-fault', rollbackLatchPath: null };
	const raw = cfg.memoryPromptRoute;
	if (typeof raw === 'string' && KNOWN_MODES.includes(raw)) {
		return { mode: raw, fault: false, source: 'origin/main:kit.config.json', rollbackLatchPath: null };
	}
	return { mode: 'shadow', fault: false, source: 'default', rollbackLatchPath: null };
}

export function isT3Relay(text) {
	return T3_RELAY_RE.test(stripInvisible(text));
}

export function isChitchat(text) {
	const cleaned = stripInvisible(text).trim();
	if (!cleaned) return true;
	return CHITCHAT_RE.test(cleaned);
}

export function hasFilePath(text) {
	return FILE_PATH_RE.test(stripInvisible(text));
}

/**
 * Extract non-banned card tags referenced in a pathless prompt so selectWithAbstain
 * can match relevant cards without altering memory-core's hard-key ranker.
 */
export function extractPromptTags(text, cards) {
	const low = stripInvisible(text).toLowerCase();
	if (!low || !Array.isArray(cards)) return [];
	const found = new Set();
	for (const card of cards) {
		if (!isObject(card) || !Array.isArray(card.tags)) continue;
		for (const raw of card.tags) {
			const tag = String(raw || '').trim().toLowerCase();
			if (!tag || tag === 'security' || tag.startsWith('rule:')) continue;
			const phrase = tag.replace(/[-_]+/g, ' ');
			if (low.includes(tag) || (phrase.length >= 4 && low.includes(phrase))) {
				found.add(tag);
			}
		}
	}
	return [...found];
}

function defaultClaudeHome() {
	return process.env.KIT_CLAUDE_HOME || process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), '.claude');
}

function keyDirsFor(repoRoot, commonDir) {
	const dirs = [];
	if (commonDir && path.basename(commonDir) === '.git') dirs.push(path.dirname(commonDir));
	if (repoRoot) dirs.push(repoRoot);
	return [...new Set(dirs)];
}

function loadSigningKey(repoRoot, commonDir, claudeHome = null) {
	try {
		const home = typeof claudeHome === 'string' && claudeHome !== '' ? claudeHome : defaultClaudeHome();
		return readRedRunKey(keyDirsFor(repoRoot, commonDir), { claudeHome: home });
	} catch {
		return null;
	}
}

/**
 * Create an HMAC-signed memory delivery receipt bound to sKey + turnCount + p:"mem-receipt".
 */
export function createMemoryReceipt({ key, provider = 'generic', sessionKey, turnCount = 0, cardIds = [], at = null, kid = 'k1' } = {}) {
	if (!key || !(Buffer.isBuffer(key) || typeof key === 'string')) {
		return null;
	}
	if (typeof sessionKey !== 'string' || !/^[0-9a-f]{16}$/.test(sessionKey)) {
		throw new TypeError('sessionKey must be 16 hex chars');
	}
	if (!Number.isSafeInteger(turnCount) || turnCount < 0) {
		throw new TypeError('turnCount must be a non-negative integer');
	}
	const ids = (Array.isArray(cardIds) ? cardIds : []).slice(0, 8).map((x) => cleanAscii(x, 32)).filter(Boolean);
	const row = {
		v: 1,
		p: RECEIPT_PURPOSE,
		prov: normProvider(provider),
		sk: sessionKey,
		tc: turnCount,
		ids,
		at: at && !Number.isNaN(Date.parse(at)) ? String(at) : new Date().toISOString(),
	};
	return signMemoryRow(row, key, kid);
}

/**
 * Verify an HMAC memory receipt: checks signature, purpose discriminator, sessionKey,
 * turnCount match/floor, and optional anti-replay seenTurns set.
 */
export function verifyMemoryReceipt(receipt, { key, expectedSessionKey = null, expectedTurnCount = undefined, minTurnCount = undefined, seenTurns = null } = {}) {
	if (!isObject(receipt)) return { ok: false, reason: 'invalid_receipt' };
	if (receipt.p !== RECEIPT_PURPOSE) return { ok: false, reason: 'bad_purpose' };
	if (!key) return { ok: false, reason: 'missing_key' };
	if (typeof receipt.sk !== 'string' || !/^[0-9a-f]{16}$/.test(receipt.sk)) return { ok: false, reason: 'bad_session_key' };
	if (!Number.isSafeInteger(receipt.tc) || receipt.tc < 0) return { ok: false, reason: 'bad_turn_count' };
	if (!verifyMemoryRow(receipt, key)) return { ok: false, reason: 'bad_hmac' };
	if (expectedSessionKey !== null && receipt.sk !== expectedSessionKey) return { ok: false, reason: 'session_mismatch' };
	if (expectedTurnCount !== undefined && receipt.tc !== expectedTurnCount) return { ok: false, reason: 'turn_mismatch' };
	if (minTurnCount !== undefined && receipt.tc < minTurnCount) return { ok: false, reason: 'turn_stale' };
	const replayKey = `${receipt.sk}:${receipt.tc}`;
	if (seenTurns && (seenTurns instanceof Set ? seenTurns.has(replayKey) : Array.isArray(seenTurns) && seenTurns.includes(replayKey))) {
		return { ok: false, reason: 'replayed_receipt' };
	}
	return { ok: true, reason: null, replayKey, ids: Array.isArray(receipt.ids) ? receipt.ids : [] };
}

/**
 * Scan the FULL reply (every line) after stripping invisible characters + NFKC.
 * Verifies any [mem:...] indicator against HMAC receipts bound to sessionKey + turnCount.
 */
export function scanReplyIndicators(replyText, { receipts = [], key = null, expectedSessionKey = null, expectedTurnCount = undefined, seenTurns = null } = {}) {
	const cleaned = stripInvisible(replyText);
	const claimed = [];
	const re = new RegExp(MEM_TOKEN_RE.source, 'gi');
	let m;
	while ((m = re.exec(cleaned)) !== null) {
		claimed.push(String(m[1]));
	}
	const list = Array.isArray(receipts) ? receipts : (receipts ? [receipts] : []);
	const verifiedIds = new Set();
	let validCount = 0;
	let invalidReason = null;
	for (const rcpt of list) {
		const v = verifyMemoryReceipt(rcpt, { key, expectedSessionKey, expectedTurnCount, seenTurns });
		if (v.ok) {
			validCount += 1;
			for (const id of v.ids) verifiedIds.add(id);
		} else if (!invalidReason) {
			invalidReason = v.reason;
		}
	}
	const verifiedList = [...verifiedIds];
	if (claimed.length === 0) {
		const missed = verifiedList.length > 0;
		return {
			ok: !missed,
			verified: !missed && validCount > 0,
			claimed: [],
			receiptIds: verifiedList,
			mismatch: missed,
			reason: missed ? 'missing_indicator' : 'none',
			indicator: verifiedList.length > 0 ? `mem:${verifiedList.length}` : 'mem:0',
		};
	}
	if (validCount === 0) {
		return {
			ok: false,
			verified: false,
			claimed,
			receiptIds: [],
			mismatch: true,
			reason: invalidReason || 'unbacked_indicator',
			indicator: 'mem:off(unverified)',
		};
	}
	for (const token of claimed) {
		if (/^\d+$/.test(token)) {
			const n = Number.parseInt(token, 10);
			if (n > verifiedList.length) {
				return {
					ok: false,
					verified: false,
					claimed,
					receiptIds: verifiedList,
					mismatch: true,
					reason: 'count_mismatch',
					indicator: 'mem:off(mismatch)',
				};
			}
		} else if (!verifiedIds.has(token)) {
			return {
				ok: false,
				verified: false,
				claimed,
				receiptIds: verifiedList,
				mismatch: true,
				reason: 'id_mismatch',
				indicator: 'mem:off(mismatch)',
			};
		}
	}
	return {
		ok: true,
		verified: true,
		claimed,
		receiptIds: verifiedList,
		mismatch: false,
		reason: 'verified',
		indicator: `mem:${verifiedList.length}`,
	};
}

/**
 * Append a pure-ASCII <= 400 B HMAC soak row under <commonDir>/kit-memory/.
 * Refuses symlinks, hardlinks, non-regular files, non-ASCII, and oversize rows.
 */
export function appendSoakRow({ commonDir, key = null, row, kid = 'k1' } = {}) {
	if (!commonDir || !isObject(row)) return { ok: false, reason: 'missing_target' };
	const absCommon = path.resolve(commonDir);
	const memDir = path.join(absCommon, 'kit-memory');
	if (hasSymlinkAncestor(memDir, absCommon)) return { ok: false, reason: 'symlink_rejected' };
	const soakPath = path.join(memDir, SOAK_FILE);
	const base = {
		v: 1,
		p: SOAK_PURPOSE,
		prov: normProvider(row.prov),
		sk: /^[0-9a-f]{16}$/.test(String(row.sk || '')) ? String(row.sk) : '0000000000000000',
		ev: cleanAscii(row.ev || 'prompt', 16),
		mode: KNOWN_MODES.includes(row.mode) ? row.mode : 'shadow',
		ch1: cleanAscii(row.ch1 || 'mem:0', 24),
		n: Number.isSafeInteger(row.n) && row.n >= 0 ? row.n : 0,
		b: Number.isSafeInteger(row.b) && row.b >= 0 ? row.b : 0,
		tc: Number.isSafeInteger(row.tc) && row.tc >= 0 ? row.tc : 0,
		mm: row.mm ? 1 : 0,
		r: cleanAscii(row.r || 'ok', 20),
		rl: null,
		at: row.at && !Number.isNaN(Date.parse(row.at)) ? String(row.at) : new Date().toISOString(),
	};
	const stamped = key ? signMemoryRow(base, key, kid) : base;
	const line = JSON.stringify(stamped);
	if (!PRINTABLE_ASCII.test(line)) return { ok: false, reason: 'non_ascii' };
	if (Buffer.byteLength(line, 'utf8') > SOAK_MAX_BYTES) return { ok: false, reason: 'soak_oversize' };
	try {
		fs.mkdirSync(memDir, { recursive: true });
		assertSafeRegularFile(soakPath, { maxBytes: 262144, stopAt: absCommon });
		fs.appendFileSync(soakPath, `${line}\n`, { encoding: 'utf8', mode: 0o600 });
		return { ok: true, path: soakPath, row: stamped, bytes: Buffer.byteLength(line, 'utf8') };
	} catch {
		return { ok: false, reason: 'soak_write_fault' };
	}
}

function renderLines(ranked) {
	const out = [];
	for (const item of ranked) {
		const c = item.card || item;
		if (!c || !c.id) continue;
		const cue = cleanAscii(c.cue || c.do || '', 240);
		const note = c.note ? cleanAscii(c.note, 200) : '';
		out.push(note ? `[${cleanAscii(c.id, 32)}|${cleanAscii(c.kind, 16)}] ${cue} -- ${note}` : `[${cleanAscii(c.id, 32)}|${cleanAscii(c.kind, 16)}] ${cue}`);
	}
	return out.join('\n');
}

function makeZero(mode, ch1, reason, extra = {}) {
	return {
		ok: true,
		fault: false,
		exitCode: 0,
		mode,
		ch1,
		ch2: '',
		text: '',
		bytes: 0,
		cards: [],
		receipt: null,
		reason,
		rollbackLatchPath: ROLLBACK_LATCH_PATH,
		...extra,
	};
}

function sha256Short(obj) {
	return crypto.createHash('sha256').update(JSON.stringify(obj), 'utf8').digest('hex').slice(0, 16);
}

function sanitizeRelPath(raw) {
	let s = stripInvisible(raw).trim().replace(/^"(.*)"$/, '$1').replace(/\\/g, '/').replace(/^\.\//, '');
	if (!s || s.length > 160 || !PRINTABLE_ASCII.test(s)) return null;
	if (s.startsWith('/') || /^[A-Za-z]:/.test(s) || /(?:^|\/)\.\.(?:\/|$)/.test(s)) return null;
	return s;
}

/**
 * Peek workspace target files (explicit signals + git-dirty files + active kit-unit-files.txt)
 * so PreInvocation can match path-scoped cards on vague prompts without blocking or throwing.
 */
export function peekWorkspaceSignals(repoRoot, { commonDir = null, workspaceSignals = null, gitPeek = true } = {}) {
	const found = new Set();
	const addPath = (raw) => {
		if (found.size >= WORKSPACE_PEEK_MAX_FILES) return;
		const clean = sanitizeRelPath(raw);
		if (clean) found.add(clean);
	};
	if (Array.isArray(workspaceSignals)) {
		for (const item of workspaceSignals) addPath(item);
	}
	if (gitPeek && repoRoot && found.size < WORKSPACE_PEEK_MAX_FILES) {
		try {
			const r = safeSpawn.gitRead(repoRoot, ['status', '--porcelain', '-uall'], { encoding: 'utf8', timeout: 2000 });
			if (r && r.status === 0 && r.stdout) {
				for (const line of String(r.stdout).split(/\r?\n/)) {
					if (line.length < 4) continue;
					const tail = line.slice(3).trim();
					const arrow = tail.indexOf(' -> ');
					addPath(arrow >= 0 ? tail.slice(arrow + 4) : tail);
				}
			}
		} catch { /* fail-open on git status fault */ }
	}
	if (commonDir && found.size < WORKSPACE_PEEK_MAX_FILES) {
		try {
			const absCommon = path.resolve(commonDir);
			const unitFile = path.join(absCommon, 'kit-unit-files.txt');
			const st = assertSafeRegularFile(unitFile, { maxBytes: UNIT_FILES_MAX_BYTES, stopAt: absCommon });
			if (st) {
				for (const rawLine of fs.readFileSync(unitFile, 'utf8').split(/\r?\n/)) {
					const trimmed = rawLine.trim();
					if (!trimmed || trimmed.startsWith('#')) continue;
					addPath(trimmed.replace(/^(?:edit|create)\s*:\s*/i, ''));
				}
			}
		} catch { /* fail-open on unit-files read fault */ }
	}
	return [...found];
}

function buildRotationSeal({ provider, sessionKey, turnCount, input, key = null, kid = 'k1', localPatterns = [] }) {
	const rev = Number.isSafeInteger(input.rev) && input.rev >= 0 ? input.rev : 0;
	const trayBookmark = Number.isSafeInteger(input.trayBookmark) && input.trayBookmark >= 0 ? input.trayBookmark : 0;
	const rawAnchors = Array.isArray(input.openBugAnchors) ? input.openBugAnchors : (Array.isArray(input.openAnchors) ? input.openAnchors : []);
	const rawReceipts = Array.isArray(input.activeReceipts) ? input.activeReceipts : [];
	const flushedCount = Array.isArray(input.flushedOwnerRules)
		? input.flushedOwnerRules.length
		: (Number.isSafeInteger(input.flushedCount) && input.flushedCount >= 0 ? input.flushedCount : 0);
	const anchors = rawAnchors.slice(0, 4).map((x) => scrubField(x, localPatterns, 48)).filter(Boolean);
	const receipts = rawReceipts.slice(0, 4).map((x) => scrubField(x, localPatterns, 48)).filter(Boolean);
	const at = input.at && !Number.isNaN(Date.parse(input.at)) ? String(input.at) : new Date().toISOString();

	const makePacket = (openAnchors, activeReceipts) => {
		const body = {
			v: 1,
			p: SEAL_PURPOSE,
			prov: normProvider(provider),
			sk: sessionKey,
			tc: turnCount,
			rev,
			trayBookmark,
			flushedCount,
			openAnchors,
			activeReceipts,
			at,
		};
		const withSha = { ...body, sha: sha256Short(body) };
		return key ? signMemoryRow(withSha, key, kid) : withSha;
	};

	let pkt = makePacket(anchors, receipts);
	while (Buffer.byteLength(JSON.stringify(pkt), 'utf8') > ROTATION_SEAL_MAX_BYTES && (receipts.length > 0 || anchors.length > 0)) {
		if (receipts.length > 0) receipts.pop();
		else anchors.pop();
		pkt = makePacket(anchors, receipts);
	}
	return pkt;
}

/**
 * Verify a PreCompact Rotation Seal packet (SHA-256 checksum + optional HMAC and sessionKey binding).
 */
export function verifyRotationSeal(packet, { key = null, expectedSessionKey = null } = {}) {
	const rev = isObject(packet) && Number.isSafeInteger(packet.rev) && packet.rev >= 0 ? packet.rev : 0;
	const drift = (reason) => ({ ok: false, drift: true, reason, badge: `[mem:seal DRIFT rev=${rev}]` });
	if (!isObject(packet)) return drift('invalid_seal');
	if (packet.v !== 1 || packet.p !== SEAL_PURPOSE) return drift('bad_purpose');
	if (typeof packet.sk !== 'string' || !/^[0-9a-f]{16}$/.test(packet.sk)) return drift('bad_session_key');
	if (typeof packet.sha !== 'string' || !/^[0-9a-f]{16}$/.test(packet.sha)) return drift('bad_checksum');
	if (expectedSessionKey !== null && packet.sk !== expectedSessionKey) return drift('session_mismatch');
	const body = { ...packet };
	delete body.sha;
	delete body.alg;
	delete body.kid;
	delete body.hmac;
	const expectedSha = sha256Short(body);
	if (!crypto.timingSafeEqual(Buffer.from(packet.sha, 'hex'), Buffer.from(expectedSha, 'hex'))) {
		return drift('checksum_mismatch');
	}
	if (key && packet.hmac !== undefined && !verifyMemoryRow(packet, key)) {
		return drift('bad_hmac');
	}
	return { ok: true, drift: false, reason: null, badge: `[mem:seal OK rev=${rev}]` };
}

/**
 * Compute per-session rotation seal filename under kit-memory, falling back to ROTATION_SEAL_FILE when no sessionKey is provided.
 */
export function rotationSealFileName(sessionKey = null) {
	if (typeof sessionKey === 'string' && sessionKey.trim() !== '') {
		const hash = crypto.createHash('sha256').update(sessionKey.trim(), 'utf8').digest('hex').slice(0, 16);
		return `rotation-seal-${hash}.json`;
	}
	return ROTATION_SEAL_FILE;
}

function consumeSealFileSafe(sealPath, stopAt) {
	try {
		if (hasSymlinkAncestor(sealPath, stopAt)) return false;
		const st = fs.lstatSync(sealPath, { throwIfNoEntry: false });
		if (!st || st.isSymbolicLink() || !st.isFile() || st.nlink !== 1) return false;
		fs.unlinkSync(sealPath);
		return true;
	} catch {
		return false;
	}
}

function writeSealFileAtomic(commonDir, sealPacket) {
	if (!commonDir) return { ok: false, reason: 'missing_target', path: null };
	const absCommon = path.resolve(commonDir);
	const memDir = path.join(absCommon, 'kit-memory');
	const sealKey = isObject(sealPacket) && typeof sealPacket.sk === 'string' && sealPacket.sk.trim() !== '' ? sealPacket.sk : null;
	const sealPath = path.join(memDir, rotationSealFileName(sealKey));
	if (hasSymlinkAncestor(sealPath, absCommon)) return { ok: false, reason: 'symlink_rejected', path: null };
	const line = JSON.stringify(sealPacket);
	if (!PRINTABLE_ASCII.test(line) || Buffer.byteLength(line, 'utf8') > ROTATION_SEAL_MAX_BYTES) {
		return { ok: false, reason: 'seal_oversize', path: null };
	}
	let tmp = null;
	let fd;
	try {
		fs.mkdirSync(memDir, { recursive: true });
		const prev = fs.lstatSync(sealPath, { throwIfNoEntry: false });
		if (prev && (prev.isSymbolicLink() || !prev.isFile() || prev.nlink !== 1)) {
			return { ok: false, reason: 'unsafe_target', path: null };
		}
		assertSafeRegularFile(sealPath, { maxBytes: 4096, stopAt: absCommon });
		tmp = `${sealPath}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
		fd = fs.openSync(tmp, 'wx', 0o600);
		fs.writeSync(fd, `${line}\n`, null, 'utf8');
		fs.fsyncSync(fd);
		fs.closeSync(fd);
		fd = undefined;
		for (let i = 0; i < 6; i += 1) {
			try {
				fs.renameSync(tmp, sealPath);
				tmp = null;
				break;
			} catch (e) {
				if (!e || !RETRY_IO.has(e.code) || i === 5) throw e;
				sleepBrief(10 * (i + 1));
			}
		}
		return { ok: true, reason: null, path: sealPath };
	} catch {
		if (fd !== undefined) { try { fs.closeSync(fd); } catch { /* best effort */ } }
		if (tmp) { try { fs.rmSync(tmp, { force: true }); } catch { /* best effort */ } }
		return { ok: false, reason: 'seal_write_fault', path: null };
	}
}

function hasProhibitedOwnKeys(obj) {
	if (!isObject(obj)) return false;
	for (const k of Object.keys(obj)) {
		if (PROHIBITED_KEYS.has(k)) return true;
	}
	return false;
}

function sanitizeBadgeInner(raw) {
	const cleaned = stripInvisible(raw)
		.replace(/[\r\n\t]+/g, ' ')
		.replace(/[^\x20-\x7e]/g, ' ')
		.replace(/\[/g, '(')
		.replace(/\]/g, ')')
		.replace(/\s+/g, ' ')
		.trim();
	return cleaned;
}

/**
 * Format a single out-of-band Turn-0 badge as pure bracketed ASCII bounded to <= TURN0_BADGE_MAX_BYTES.
 */
export function formatTurn0Badge(badge, opts = {}) {
	const rawCap = opts && Number.isFinite(Number(opts.maxBytes)) ? Math.floor(Number(opts.maxBytes)) : TURN0_BADGE_MAX_BYTES;
	const cap = Math.min(TURN0_BADGE_MAX_BYTES, Math.max(0, rawCap));
	if (cap < 3) return '';
	let inner = '';
	if (typeof badge === 'string') {
		const trimmed = stripInvisible(badge).trim();
		const unwrapped = trimmed.startsWith('[') && trimmed.endsWith(']') && trimmed.length >= 2
			? trimmed.slice(1, -1)
			: trimmed;
		inner = sanitizeBadgeInner(unwrapped);
	} else if (isObject(badge)) {
		if (typeof badge.badge === 'string' && badge.badge.trim() !== '') {
			const trimmed = stripInvisible(badge.badge).trim();
			const unwrapped = trimmed.startsWith('[') && trimmed.endsWith(']') && trimmed.length >= 2
				? trimmed.slice(1, -1)
				: trimmed;
			inner = sanitizeBadgeInner(unwrapped);
		} else if (typeof badge.text === 'string' && badge.text.trim() !== '') {
			const trimmed = stripInvisible(badge.text).trim();
			const unwrapped = trimmed.startsWith('[') && trimmed.endsWith(']') && trimmed.length >= 2
				? trimmed.slice(1, -1)
				: trimmed;
			inner = sanitizeBadgeInner(unwrapped);
		} else {
			const parts = [];
			if (typeof badge.kind === 'string' && badge.kind.trim() !== '') parts.push(badge.kind.trim());
			if (typeof badge.status === 'string' && badge.status.trim() !== '') parts.push(badge.status.trim());
			else if (typeof badge.state === 'string' && badge.state.trim() !== '') parts.push(badge.state.trim());
			if (typeof badge.label === 'string' && badge.label.trim() !== '') parts.push(badge.label.trim());
			if (typeof badge.value === 'string' && badge.value.trim() !== '') parts.push(badge.value.trim());
			if (Number.isSafeInteger(badge.rev) && badge.rev >= 0) parts.push(`rev=${badge.rev}`);
			if (Number.isSafeInteger(badge.count) && badge.count >= 0) parts.push(String(badge.count));
			inner = sanitizeBadgeInner(parts.join(' '));
		}
	}
	if (!inner) return '';
	const clipped = inner.slice(0, cap - 2).trim();
	if (!clipped) return '';
	return `[${clipped}]`;
}

function selectTurn0Badges(badges = [], opts = {}) {
	const rawCap = opts && Number.isFinite(Number(opts.maxBytes)) ? Math.floor(Number(opts.maxBytes)) : TURN0_BADGE_MAX_BYTES;
	const cap = Math.min(TURN0_BADGE_MAX_BYTES, Math.max(0, rawCap));
	if (cap < 3) return { badges: [], badgeStrip: '', bytes: 0 };
	const sep = typeof opts?.separator === 'string' && PRINTABLE_ASCII.test(opts.separator) && opts.separator.length > 0 && opts.separator.length <= 4
		? opts.separator
		: ' ';
	const list = Array.isArray(badges) ? badges : (badges ? [badges] : []);
	const seen = new Set();
	const chosen = [];
	let usedBytes = 0;
	const sepBytes = Buffer.byteLength(sep, 'utf8');
	for (const item of list) {
		const formatted = formatTurn0Badge(item, { maxBytes: cap });
		if (!formatted || seen.has(formatted)) continue;
		const b = Buffer.byteLength(formatted, 'utf8');
		const nextBytes = chosen.length === 0 ? b : usedBytes + sepBytes + b;
		if (nextBytes > cap) continue;
		seen.add(formatted);
		chosen.push(formatted);
		usedBytes = nextBytes;
	}
	const badgeStrip = chosen.join(sep);
	return { badges: chosen, badgeStrip, bytes: Buffer.byteLength(badgeStrip, 'utf8') };
}

/**
 * Format an out-of-band Turn-0 badge strip bounded strictly to <= TURN0_BADGE_MAX_BYTES (120 B) UTF-8, pure ASCII.
 */
export function formatTurn0BadgeStrip(badges = [], opts = {}) {
	return selectTurn0Badges(badges, opts).badgeStrip;
}

function readLockedFeedText(filePath, { maxBytes, stopAt }) {
	const abs = path.resolve(filePath);
	if (hasSymlinkAncestor(abs, stopAt)) {
		return { ok: false, fault: true, present: true, text: '', reason: 'SYMLINK_REJECTED' };
	}
	let st;
	try {
		st = fs.lstatSync(abs, { throwIfNoEntry: false });
	} catch {
		return { ok: false, fault: true, present: true, text: '', reason: 'STAT_FAULT' };
	}
	if (!st) {
		return { ok: true, fault: false, present: false, text: '', reason: 'absent' };
	}
	if (st.isSymbolicLink()) {
		return { ok: false, fault: true, present: true, text: '', reason: 'SYMLINK_REJECTED' };
	}
	if (!st.isFile()) {
		return { ok: false, fault: true, present: true, text: '', reason: 'NOT_REGULAR_FILE' };
	}
	if (st.nlink !== 1) {
		return { ok: false, fault: true, present: true, text: '', reason: 'HARDLINK_REJECTED' };
	}
	if (st.size > maxBytes) {
		return { ok: false, fault: true, present: true, text: '', reason: 'FILE_OVERSIZE' };
	}
	try {
		assertSafeRegularFile(abs, { maxBytes, stopAt });
		const text = readBoundedText(abs, { maxBytes, stopAt });
		if (Buffer.byteLength(text, 'utf8') > maxBytes) {
			return { ok: false, fault: true, present: true, text: '', reason: 'FILE_OVERSIZE' };
		}
		return { ok: true, fault: false, present: true, text, reason: 'ok' };
	} catch (err) {
		const code = (err instanceof MemorySecurityError || err instanceof SafeReadError) && err.code
			? err.code
			: 'READ_FAULT';
		return { ok: false, fault: true, present: true, text: '', reason: code };
	}
}

/**
 * Atomically build and persist a Rotation Seal packet under <commonDir>/kit-memory/rotation-seal.json.
 */
export function flushRotationSeal({ commonDir, provider = 'generic', sessionKey, turnCount = 0, input = {}, key = null, kid = 'k1', localPatterns = [] } = {}) {
	const seal = buildRotationSeal({ provider, sessionKey, turnCount, input, key, kid, localPatterns });
	const wr = writeSealFileAtomic(commonDir, seal);
	const sealBytes = Buffer.byteLength(JSON.stringify(seal), 'utf8');
	return {
		ok: wr.ok,
		reason: wr.reason,
		path: wr.path,
		seal,
		sealBytes,
		sealPersisted: wr.ok,
		badge: `[mem:seal ${wr.ok ? 'OK' : 'DRIFT'} rev=${seal.rev}]`,
	};
}

/**
 * Read and verify the per-session persisted Rotation Seal file on Turn-1 prompt via verifyRotationSeal.
 * Clean no-op when absent; reports DRIFT on tamper, symlink, oversize, bad checksum/HMAC, or session mismatch.
 * When consume is true, unlinks the safe regular seal file after verification so Turn-1 fires once.
 */
export function verifyPersistedRotationSeal({ commonDir, repoRoot = null, claudeHome = null, key = undefined, expectedSessionKey = null, consume = false } = {}) {
	if (!commonDir) {
		return { present: false, ok: true, drift: false, status: null, reason: 'absent', badge: '', rev: null, seal: null, path: null, consumed: false };
	}
	const absCommon = path.resolve(commonDir);
	const sealPath = path.join(absCommon, 'kit-memory', rotationSealFileName(expectedSessionKey));
	const raw = readLockedFeedText(sealPath, { maxBytes: ROTATION_SEAL_MAX_BYTES + 2, stopAt: absCommon });
	if (!raw.present) {
		return { present: false, ok: true, drift: false, status: null, reason: 'absent', badge: '', rev: null, seal: null, path: sealPath, consumed: false };
	}
	const failDrift = (reason, rev = 0, allowConsume = false) => {
		const consumed = consume && allowConsume ? consumeSealFileSafe(sealPath, absCommon) : false;
		return {
			present: true,
			ok: false,
			drift: true,
			status: 'DRIFT',
			reason,
			badge: `[mem:seal DRIFT rev=${rev}]`,
			rev,
			seal: null,
			path: sealPath,
			consumed,
		};
	};
	if (raw.fault) return failDrift(raw.reason, 0, false);
	const trimmed = raw.text.trim();
	if (!trimmed || !PRINTABLE_ASCII.test(trimmed) || Buffer.byteLength(trimmed, 'utf8') > ROTATION_SEAL_MAX_BYTES) {
		return failDrift('invalid_seal', 0, true);
	}
	let packet;
	try {
		packet = JSON.parse(trimmed);
	} catch {
		return failDrift('invalid_json', 0, true);
	}
	if (!isObject(packet) || hasProhibitedOwnKeys(packet)) {
		return failDrift('invalid_seal', 0, true);
	}
	const rev = Number.isSafeInteger(packet.rev) && packet.rev >= 0 ? packet.rev : 0;
	const signingKey = key !== undefined ? key : loadSigningKey(repoRoot, absCommon, claudeHome);
	if (signingKey && packet.hmac === undefined) {
		return failDrift('missing_hmac', rev, true);
	}
	const verdict = verifyRotationSeal(packet, { key: signingKey, expectedSessionKey });
	const consumed = consume ? consumeSealFileSafe(sealPath, absCommon) : false;
	return {
		present: true,
		ok: verdict.ok,
		drift: verdict.drift,
		status: verdict.ok ? 'OK' : 'DRIFT',
		reason: verdict.reason,
		badge: verdict.badge,
		rev,
		seal: verdict.ok ? packet : null,
		path: sealPath,
		consumed,
	};
}

/**
 * Locked disk/IPC feed reader for <commonDir>/kit-memory/mem-badges.jsonl (max 65,536 B, schema v: 1).
 * Enforces lstatSync no-symlink + hasSymlinkAncestor + assertSafeRegularFile + HMAC verification.
 * Clean no-op when absent; fail-closed (mem:off(fault), 0 badges, fault: true) on any tamper or fault.
 */
export function readMemoryFeedBadges({ commonDir, repoRoot = null, claudeHome = null, key = undefined, expectedSessionKey = null, nowMs = Date.now() } = {}) {
	if (!commonDir) {
		return { ok: true, fault: false, present: false, ch1: null, path: null, rows: [], badges: [], badgeStrip: '', bytes: 0, reason: 'absent' };
	}
	const absCommon = path.resolve(commonDir);
	const filePath = path.join(absCommon, 'kit-memory', MEM_BADGES_FEED_FILE);
	const failClosed = (reason) => ({
		ok: false,
		fault: true,
		present: true,
		ch1: 'mem:off(fault)',
		path: filePath,
		rows: [],
		badges: [],
		badgeStrip: '',
		bytes: 0,
		reason,
	});
	const raw = readLockedFeedText(filePath, { maxBytes: MEM_BADGES_FEED_MAX_BYTES, stopAt: absCommon });
	if (!raw.present) {
		return { ok: true, fault: false, present: false, ch1: null, path: filePath, rows: [], badges: [], badgeStrip: '', bytes: 0, reason: 'absent' };
	}
	if (raw.fault) return failClosed(raw.reason);
	const lines = raw.text.split(/\r?\n/).filter((l) => l.length > 0);
	if (lines.length === 0) {
		return { ok: true, fault: false, present: true, ch1: null, path: filePath, rows: [], badges: [], badgeStrip: '', bytes: 0, reason: 'empty' };
	}
	const signingKey = key !== undefined ? key : loadSigningKey(repoRoot, absCommon, claudeHome);
	if (!signingKey) return failClosed('MISSING_KEY');

	const rows = [];
	const rawBadges = [];
	for (const line of lines) {
		if (!PRINTABLE_ASCII.test(line)) return failClosed('NON_ASCII');
		let row;
		try {
			row = JSON.parse(line);
		} catch {
			return failClosed('INVALID_JSON');
		}
		if (!isObject(row) || hasProhibitedOwnKeys(row)) return failClosed('INVALID_SCHEMA');
		if (row.v !== FEED_SCHEMA_VERSION) return failClosed('INVALID_SCHEMA');
		if (row.p !== MEM_BADGE_PURPOSE) return failClosed('BAD_PURPOSE');
		if (row.at !== undefined && (typeof row.at !== 'string' || Number.isNaN(Date.parse(row.at)))) {
			return failClosed('INVALID_SCHEMA');
		}
		if (row.expiresAt !== undefined && (typeof row.expiresAt !== 'string' || Number.isNaN(Date.parse(row.expiresAt)))) {
			return failClosed('INVALID_SCHEMA');
		}
		if (row.sk !== undefined && (typeof row.sk !== 'string' || !/^[0-9a-f]{16}$/.test(row.sk))) {
			return failClosed('INVALID_SCHEMA');
		}
		if (!verifyMemoryRow(row, signingKey)) return failClosed('BAD_HMAC');
		const formatted = formatTurn0Badge(row);
		if (!formatted) return failClosed('INVALID_SCHEMA');
		if (row.expiresAt !== undefined && Date.parse(row.expiresAt) <= nowMs) continue;
		if (expectedSessionKey !== null && row.sk !== undefined && row.sk !== expectedSessionKey) continue;
		rows.push(row);
		rawBadges.push(formatted);
	}
	const strip = selectTurn0Badges(rawBadges, { maxBytes: TURN0_BADGE_MAX_BYTES });
	return {
		ok: true,
		fault: false,
		present: true,
		ch1: null,
		path: filePath,
		rows,
		badges: strip.badges,
		badgeStrip: strip.badgeStrip,
		bytes: strip.bytes,
		reason: 'ok',
	};
}

/**
 * Locked disk/IPC feed reader for <commonDir>/kit-memory/mem-daemon-status.json (max 8,192 B, schema v: 1).
 * Enforces lstatSync no-symlink + hasSymlinkAncestor + assertSafeRegularFile + HMAC verification.
 * Clean no-op when absent; fail-closed (mem:off(fault), 0 badges, fault: true) on any tamper or fault.
 */
export function readDaemonStatusFeed({ commonDir, repoRoot = null, claudeHome = null, key = undefined } = {}) {
	if (!commonDir) {
		return { ok: true, fault: false, present: false, ch1: null, path: null, status: null, badge: '', reason: 'absent' };
	}
	const absCommon = path.resolve(commonDir);
	const filePath = path.join(absCommon, 'kit-memory', MEM_DAEMON_STATUS_FILE);
	const failClosed = (reason) => ({
		ok: false,
		fault: true,
		present: true,
		ch1: 'mem:off(fault)',
		path: filePath,
		status: null,
		badge: '',
		reason,
	});
	const raw = readLockedFeedText(filePath, { maxBytes: MEM_DAEMON_STATUS_MAX_BYTES, stopAt: absCommon });
	if (!raw.present) {
		return { ok: true, fault: false, present: false, ch1: null, path: filePath, status: null, badge: '', reason: 'absent' };
	}
	if (raw.fault) return failClosed(raw.reason);
	if (!raw.text.trim() || !MULTILINE_ASCII.test(raw.text)) return failClosed('NON_ASCII');
	let row;
	try {
		row = JSON.parse(raw.text);
	} catch {
		return failClosed('INVALID_JSON');
	}
	if (!isObject(row) || hasProhibitedOwnKeys(row)) return failClosed('INVALID_SCHEMA');
	if (row.v !== FEED_SCHEMA_VERSION) return failClosed('INVALID_SCHEMA');
	if (row.p !== MEM_DAEMON_STATUS_PURPOSE) return failClosed('BAD_PURPOSE');
	const stateVal = row.state !== undefined ? row.state : row.status;
	if (typeof stateVal !== 'string' || !DAEMON_STATE_RE.test(stateVal)) return failClosed('INVALID_SCHEMA');
	if (row.at !== undefined && (typeof row.at !== 'string' || Number.isNaN(Date.parse(row.at)))) {
		return failClosed('INVALID_SCHEMA');
	}
	if (row.badge !== undefined && typeof row.badge !== 'string') return failClosed('INVALID_SCHEMA');
	const signingKey = key !== undefined ? key : loadSigningKey(repoRoot, absCommon, claudeHome);
	if (!signingKey) return failClosed('MISSING_KEY');
	if (!verifyMemoryRow(row, signingKey)) return failClosed('BAD_HMAC');
	let badge = '';
	if (row.badge !== undefined) {
		if (row.badge !== '') {
			badge = formatTurn0Badge(row.badge);
			if (!badge) return failClosed('INVALID_SCHEMA');
		}
	} else {
		badge = formatTurn0Badge({ kind: 'mem:daemon', label: stateVal });
	}
	return {
		ok: true,
		fault: false,
		present: true,
		ch1: null,
		path: filePath,
		status: row,
		badge,
		reason: 'ok',
	};
}

/**
 * Combined locked disk/IPC feed reader for mem-badges.jsonl and mem-daemon-status.json.
 * Fails closed with mem:off(fault) and 0 badges if either feed faults.
 */
export function readMemoryFeeds({ commonDir, repoRoot = null, claudeHome = null, key = undefined, expectedSessionKey = null, nowMs = Date.now() } = {}) {
	const badgesFeed = readMemoryFeedBadges({ commonDir, repoRoot, claudeHome, key, expectedSessionKey, nowMs });
	if (badgesFeed.fault) {
		return {
			ok: false,
			fault: true,
			present: true,
			ch1: 'mem:off(fault)',
			badges: [],
			badgeStrip: '',
			bytes: 0,
			daemonStatus: null,
			badgesFeed,
			daemonFeed: null,
			reason: badgesFeed.reason,
		};
	}
	const daemonFeed = readDaemonStatusFeed({ commonDir, repoRoot, claudeHome, key });
	if (daemonFeed.fault) {
		return {
			ok: false,
			fault: true,
			present: true,
			ch1: 'mem:off(fault)',
			badges: [],
			badgeStrip: '',
			bytes: 0,
			daemonStatus: null,
			badgesFeed,
			daemonFeed,
			reason: daemonFeed.reason,
		};
	}
	const combined = [...badgesFeed.badges, ...(daemonFeed.badge ? [daemonFeed.badge] : [])];
	const strip = selectTurn0Badges(combined, { maxBytes: TURN0_BADGE_MAX_BYTES });
	const present = badgesFeed.present || daemonFeed.present;
	return {
		ok: true,
		fault: false,
		present,
		ch1: null,
		badges: strip.badges,
		badgeStrip: strip.badgeStrip,
		bytes: strip.bytes,
		daemonStatus: daemonFeed.status,
		badgesFeed,
		daemonFeed,
		reason: present ? 'ok' : 'absent',
	};
}

function classifyActionTool(toolName) {
	const low = String(toolName || '').trim().toLowerCase();
	if (ACTION_CMD_TOOLS.has(low)) return 'cmd';
	if (ACTION_EDIT_TOOLS.has(low)) return 'edit';
	if (ACTION_READ_TOOLS.has(low)) return 'read';
	return 'other';
}

function buildActionTapRecord({ provider, sessionKey, turnCount, input, toolName, key = null, kid = 'k1', localPatterns = [] }) {
	const toolInput = isObject(input.tool_input) ? input.tool_input : (isObject(input.toolInput) ? input.toolInput : {});
	const toolResp = isObject(input.tool_response) ? input.tool_response : (isObject(input.toolResponse) ? input.toolResponse : (isObject(input.result) ? input.result : {}));
	const rawTool = toolName || input.tool_name || input.toolName || (isObject(input.toolCall) ? input.toolCall.name : '') || 'unknown';
	const normTool = cleanAscii(String(rawTool).trim(), 48) || 'unknown';
	const cat = classifyActionTool(normTool);
	const rawFiles = [];
	if (Array.isArray(input.files)) rawFiles.push(...input.files);
	for (const candidate of [toolInput.file_path, toolInput.path, toolInput.target_file, toolInput.TargetFile, toolInput.Path, input.file_path, input.path]) {
		if (typeof candidate === 'string' && candidate.trim() !== '') rawFiles.push(candidate);
	}
	const files = [...new Set(rawFiles.map((f) => scrubField(String(f).replace(/\\/g, '/'), localPatterns, 96)).filter(Boolean))].slice(0, 4);
	const rawCmd = toolInput.command ?? toolInput.CommandLine ?? toolInput.cmd ?? input.command ?? '';
	let cmd = rawCmd !== '' ? scrubField(rawCmd, localPatterns, 120) : '';
	const rawExit = input.exitCode ?? input.exit_code ?? toolResp.exitCode ?? toolResp.exit_code;
	const exitCode = Number.isSafeInteger(rawExit) ? rawExit : null;
	const failed = Boolean((exitCode !== null && exitCode !== 0) || input.failed === true || toolResp.isError === true || toolResp.failed === true);
	const pinned = cat === 'cmd' && failed;
	const rawSummary = input.error ?? input.summary ?? toolResp.stderr ?? toolResp.error ?? '';
	let summary = rawSummary !== '' ? scrubField(rawSummary, localPatterns, 120) : '';
	const at = input.at && !Number.isNaN(Date.parse(input.at)) ? String(input.at) : new Date().toISOString();

	const makeRow = (c, s, f) => {
		const row = {
			v: 1,
			p: 'mem-action',
			at,
			prov: normProvider(provider),
			sk: sessionKey,
			tc: turnCount,
			tool: normTool,
			cat,
			files: f,
			...(c ? { cmd: c } : {}),
			...(exitCode !== null ? { exitCode } : {}),
			failed,
			pinned,
			...(s ? { summary: s } : {}),
		};
		return key ? signMemoryRow(row, key, kid) : row;
	};

	let row = makeRow(cmd, summary, files);
	if (Buffer.byteLength(JSON.stringify(row), 'utf8') > ACTION_TAP_MAX_BYTES) {
		summary = summary.slice(0, 48);
		cmd = cmd.slice(0, 64);
		row = makeRow(cmd, summary, files.slice(0, 2));
	}
	if (Buffer.byteLength(JSON.stringify(row), 'utf8') > ACTION_TAP_MAX_BYTES) {
		row = makeRow(cmd.slice(0, 32), '', files.slice(0, 1));
	}
	return row;
}

function appendActionTapRow(commonDir, sessionKey, row) {
	if (!commonDir) return { ok: false, reason: 'missing_target', path: null };
	const absCommon = path.resolve(commonDir);
	const memDir = path.join(absCommon, 'kit-memory');
	const actionsDir = path.join(memDir, ACTION_TAP_DIR);
	if (hasSymlinkAncestor(actionsDir, absCommon)) return { ok: false, reason: 'symlink_rejected', path: null };
	const actionPath = path.join(actionsDir, `agent-${sessionKey}.jsonl`);
	const line = JSON.stringify(row);
	if (!PRINTABLE_ASCII.test(line) || Buffer.byteLength(line, 'utf8') > ACTION_TAP_MAX_BYTES) {
		return { ok: false, reason: 'action_oversize', path: null };
	}
	try {
		fs.mkdirSync(actionsDir, { recursive: true });
		const wr = appendLineVerified(actionPath, `${line}\n`, ACTION_TAP_FILE_MAX_BYTES, absCommon);
		return wr.ok ? { ok: true, reason: null, path: actionPath } : { ok: false, reason: wr.reason || 'action_write_fault', path: null };
	} catch {
		return { ok: false, reason: 'action_write_fault', path: null };
	}
}

/**
 * Single core entry point shared by all 5 thin adapters (claude, agy, codex, t3, generic).
 * Always calls isMemoryKilled() first sans killOpts (tamper/delete throws exitCode=2).
 */
export function handleMemoryHook(event = {}, opts = {}) {
	// Kill switch ALWAYS runs first with zero arguments (never passes caller killOpts).
	const procKilled = isMemoryKilled();

	const input = isObject(event) ? event : {};
	const prov = normProvider(opts.provider || input.provider || 'generic');
	const rawEvent = String(input.hook_event_name || input.hookEventName || input.event || 'prompt');
	const stage = STAGE_MAP[rawEvent] || 'prompt';
	const { repoRoot, commonDir } = findProject(input.cwd || process.cwd());

	// Also check kill state on the pinned project root when cwd differs from process.cwd() (no caller killOpts).
	const claudeHome = typeof opts.claudeHome === 'string' && opts.claudeHome !== '' ? opts.claudeHome : null;
	const killed = procKilled
		|| (path.resolve(repoRoot) !== path.resolve(process.cwd()) && isMemoryKilled({ repoRoot }))
		|| (claudeHome !== null && isMemoryKilled({ repoRoot, claudeHome }));

	const rawSession = String(input.session_id || input.conversation_id || input.conversationId || input.sessionId || '');
	const worktreeId = String(input.worktreeId || repoRoot);
	const sKey = computeSessionKey(prov, rawSession, worktreeId);
	const turnCount = Number.isSafeInteger(input.turnCount) && input.turnCount >= 0 ? input.turnCount : 0;
	const key = loadSigningKey(repoRoot, commonDir, claudeHome);
	const turnId = input.turnId ?? input.turn_id;
	const role = input.role;
	const toolName = typeof input.tool_name === 'string' && input.tool_name.trim() !== '' ? cleanAscii(input.tool_name, 64) : undefined;
	const metaExtra = {
		...(turnId !== undefined && turnId !== null && String(turnId) !== '' ? { turnId: cleanAscii(turnId, 64) } : {}),
		...(role !== undefined && role !== null && String(role) !== '' ? { role: cleanAscii(role, 32) } : {}),
		...(toolName ? { toolName } : {}),
	};

	if (killed) {
		appendSoakRow({ commonDir, key, row: { prov, sk: sKey, ev: stage, mode: 'off', ch1: 'mem:off(kill)', n: 0, b: 0, tc: turnCount, mm: 0, r: 'kill' } });
		return makeZero('off', 'mem:off(kill)', 'killed', { provider: prov, sessionKey: sKey, turnCount, stage, repoRoot });
	}

	const cfg = readMemoryPromptRoute(repoRoot);
	if (cfg.fault) {
		appendSoakRow({ commonDir, key, row: { prov, sk: sKey, ev: stage, mode: 'shadow', ch1: 'mem:off(fault)', n: 0, b: 0, tc: turnCount, mm: 0, r: 'config-fault' } });
		return makeZero('shadow', 'mem:off(fault)', 'config_fault', { ok: false, fault: true, provider: prov, sessionKey: sKey, turnCount, stage, repoRoot });
	}

	const mode = cfg.mode;
	if (mode === 'off') {
		return makeZero('off', 'mem:off', 'route_off', { provider: prov, sessionKey: sKey, turnCount, stage, repoRoot });
	}

	if (stage === 'pre_compact') {
		const absCommon = commonDir ? path.resolve(commonDir) : null;
		const scrubCfg = absCommon ? loadLocalScrubPatterns(path.join(absCommon, 'kit-memory'), repoRoot, absCommon) : { ok: true, patterns: [] };
		if (!scrubCfg.ok) {
			appendSoakRow({ commonDir, key, row: { prov, sk: sKey, ev: 'pre_compact', mode, ch1: 'mem:off(fault)', n: 0, b: 0, tc: turnCount, mm: 0, r: 'scrub-fault' } });
			return makeZero(mode, 'mem:off(fault)', scrubCfg.reason, { ok: false, fault: true, provider: prov, sessionKey: sKey, turnCount, stage, repoRoot, seal: null, sealPersisted: false, ...metaExtra });
		}
		const seal = buildRotationSeal({ provider: prov, sessionKey: sKey, turnCount, input, key, localPatterns: scrubCfg.patterns });
		const sealBytes = Buffer.byteLength(JSON.stringify(seal), 'utf8');
		const badge = `[mem:seal OK rev=${seal.rev}]`;
		if (mode === 'shadow') {
			appendSoakRow({ commonDir, key, row: { prov, sk: sKey, ev: 'pre_compact', mode: 'shadow', ch1: 'mem:off(shadow)', n: 0, b: 0, tc: turnCount, mm: 0, r: 'pre-compact' } });
			return makeZero('shadow', 'mem:off(shadow)', 'pre_compact_shadow', { provider: prov, sessionKey: sKey, turnCount, stage, repoRoot, seal, sealBytes, sealPersisted: false, badge, ...metaExtra });
		}
		const wr = writeSealFileAtomic(commonDir, seal);
		const flushBadge = wr.ok ? badge : `[mem:seal DRIFT rev=${seal.rev}]`;
		appendSoakRow({ commonDir, key, row: { prov, sk: sKey, ev: 'pre_compact', mode: 'enforce', ch1: 'mem:seal', n: 0, b: 0, tc: turnCount, mm: 0, r: wr.ok ? 'pre-compact' : 'seal-fault' } });
		return makeZero('enforce', 'mem:seal', wr.ok ? 'pre_compact_sealed' : wr.reason, {
			provider: prov,
			sessionKey: sKey,
			turnCount,
			stage,
			repoRoot,
			seal,
			sealBytes,
			sealPersisted: wr.ok,
			sealStatus: wr.ok ? 'OK' : 'DRIFT',
			sealPath: wr.path,
			badge: flushBadge,
			...metaExtra,
		});
	}

	if (stage === 'post_edit') {
		const absCommon = commonDir ? path.resolve(commonDir) : null;
		const scrubCfg = absCommon ? loadLocalScrubPatterns(path.join(absCommon, 'kit-memory'), repoRoot, absCommon) : { ok: true, patterns: [] };
		if (!scrubCfg.ok) {
			appendSoakRow({ commonDir, key, row: { prov, sk: sKey, ev: 'post_edit', mode, ch1: 'mem:off(fault)', n: 0, b: 0, tc: turnCount, mm: 0, r: 'scrub-fault' } });
			return makeZero(mode, 'mem:off(fault)', scrubCfg.reason, { ok: false, fault: true, provider: prov, sessionKey: sKey, turnCount, stage, repoRoot, actionTap: null, tapped: false, ...metaExtra });
		}
		const actionTap = buildActionTapRecord({ provider: prov, sessionKey: sKey, turnCount, input, toolName, key, localPatterns: scrubCfg.patterns });
		if (mode === 'shadow') {
			appendSoakRow({ commonDir, key, row: { prov, sk: sKey, ev: 'post_edit', mode: 'shadow', ch1: 'mem:off(shadow)', n: 0, b: 0, tc: turnCount, mm: 0, r: 'post-edit' } });
			return makeZero('shadow', 'mem:off(shadow)', 'post_edit_shadow', { provider: prov, sessionKey: sKey, turnCount, stage, repoRoot, actionTap, tapped: false, ...metaExtra });
		}
		const wr = appendActionTapRow(commonDir, sKey, actionTap);
		appendSoakRow({ commonDir, key, row: { prov, sk: sKey, ev: 'post_edit', mode: 'enforce', ch1: 'mem:tap', n: 0, b: 0, tc: turnCount, mm: 0, r: wr.ok ? 'action-tap' : 'tap-fault' } });
		return makeZero('enforce', 'mem:tap', wr.ok ? 'post_edit_tapped' : wr.reason, {
			provider: prov,
			sessionKey: sKey,
			turnCount,
			stage,
			repoRoot,
			actionTap,
			tapped: wr.ok,
			actionPath: wr.path,
			...metaExtra,
		});
	}

	if (stage === 'stop') {
		const replyText = String(input.replyText ?? input.lastAssistantMessage ?? input.reply ?? '');
		const scan = scanReplyIndicators(replyText, {
			receipts: input.receipts || (input.receipt ? [input.receipt] : []),
			key,
			expectedSessionKey: sKey,
			expectedTurnCount: input.expectedTurnCount,
			seenTurns: opts.seenTurns || null,
		});
		appendSoakRow({
			commonDir,
			key,
			row: { prov, sk: sKey, ev: 'stop', mode, ch1: scan.indicator, n: scan.receiptIds.length, b: 0, tc: turnCount, mm: scan.mismatch ? 1 : 0, r: scan.mismatch ? 'stop-mismatch' : 'stop-ok' },
		});
		return makeZero(mode, scan.indicator, scan.reason, {
			ok: scan.ok,
			provider: prov,
			sessionKey: sKey,
			turnCount,
			stage,
			repoRoot,
			replyScan: scan,
			mismatch: scan.mismatch,
		});
	}

	let turn0Extra = {};
	if (stage === 'prompt') {
		const feed = readMemoryFeeds({ commonDir, repoRoot, claudeHome, key, expectedSessionKey: sKey });
		if (feed.fault) {
			appendSoakRow({ commonDir, key, row: { prov, sk: sKey, ev: stage, mode, ch1: 'mem:off(fault)', n: 0, b: 0, tc: turnCount, mm: 0, r: 'feed-fault' } });
			return makeZero(mode, 'mem:off(fault)', feed.reason || 'FEED_FAULT', {
				ok: false,
				fault: true,
				provider: prov,
				sessionKey: sKey,
				turnCount,
				stage,
				repoRoot,
				turn0Badges: [],
				turn0BadgeStrip: '',
				sealStatus: null,
				sealCheck: null,
				feedFault: true,
				...metaExtra,
			});
		}
		const sealCheck = verifyPersistedRotationSeal({
			commonDir,
			repoRoot,
			claudeHome,
			key,
			expectedSessionKey: typeof input.sealSessionKey === 'string' ? input.sealSessionKey : sKey,
			consume: true,
		});
		const rawTurn0 = [];
		if (sealCheck.present && sealCheck.badge) rawTurn0.push(sealCheck.badge);
		if (feed.badges.length > 0) rawTurn0.push(...feed.badges);
		const turn0 = selectTurn0Badges(rawTurn0, { maxBytes: TURN0_BADGE_MAX_BYTES });
		const sealMeta = sealCheck.present
			? { status: sealCheck.status, ok: sealCheck.ok, drift: sealCheck.drift, rev: sealCheck.rev, reason: sealCheck.reason, badge: sealCheck.badge }
			: null;
		turn0Extra = {
			turn0Badges: turn0.badges,
			turn0BadgeStrip: turn0.badgeStrip,
			sealStatus: sealCheck.present ? sealCheck.status : null,
			sealCheck: sealMeta,
			...(sealCheck.present ? { badge: sealCheck.badge } : {}),
			...(feed.daemonStatus ? { daemonStatus: feed.daemonStatus } : {}),
		};
	}

	const promptText = stripInvisible(input.prompt ?? input.lastUserInput ?? input.text ?? '');
	if (stage === 'prompt') {
		if (isT3Relay(promptText)) {
			appendSoakRow({ commonDir, key, row: { prov, sk: sKey, ev: stage, mode, ch1: 'mem:0', n: 0, b: 0, tc: turnCount, mm: 0, r: 't3-relay' } });
			return makeZero(mode, 'mem:0', 't3_relay', { provider: prov, sessionKey: sKey, turnCount, stage, repoRoot, ...metaExtra, ...turn0Extra });
		}
		if (promptText.trim().length < MIN_PROMPT_CHARS) {
			appendSoakRow({ commonDir, key, row: { prov, sk: sKey, ev: stage, mode, ch1: 'mem:0', n: 0, b: 0, tc: turnCount, mm: 0, r: 'empty' } });
			return makeZero(mode, 'mem:0', 'short_prompt', { provider: prov, sessionKey: sKey, turnCount, stage, repoRoot, ...metaExtra, ...turn0Extra });
		}
		if (isChitchat(promptText)) {
			appendSoakRow({ commonDir, key, row: { prov, sk: sKey, ev: stage, mode, ch1: 'mem:0', n: 0, b: 0, tc: turnCount, mm: 0, r: 'chitchat' } });
			return makeZero(mode, 'mem:0', 'chitchat', { provider: prov, sessionKey: sKey, turnCount, stage, repoRoot, ...metaExtra, ...turn0Extra });
		}
		if (hasFilePath(promptText) && opts.deferPathToPreEdit !== false) {
			appendSoakRow({ commonDir, key, row: { prov, sk: sKey, ev: stage, mode, ch1: 'mem:0', n: 0, b: 0, tc: turnCount, mm: 0, r: 'path-defer' } });
			return makeZero(mode, 'mem:0', 'path_defer_pre_edit', { provider: prov, sessionKey: sKey, turnCount, stage, repoRoot, ...metaExtra, ...turn0Extra });
		}
	}

	let shelf;
	try {
		shelf = loadShelf({ repoRoot, commonDir });
	} catch (err) {
		const code = (err instanceof MemorySecurityError && err.code) || 'SHELF_FAULT';
		appendSoakRow({ commonDir, key, row: { prov, sk: sKey, ev: stage, mode, ch1: 'mem:off(fault)', n: 0, b: 0, tc: turnCount, mm: 0, r: 'fault' } });
		return makeZero(mode, 'mem:off(fault)', code, { ok: false, fault: true, provider: prov, sessionKey: sKey, turnCount, stage, repoRoot, turn0Badges: [], turn0BadgeStrip: '' });
	}

	const toolInput = isObject(input.tool_input) ? input.tool_input : {};
	const baseFiles = Array.isArray(input.files)
		? input.files
		: (toolInput.file_path ? [String(toolInput.file_path)] : []);
	const shouldPeek = stage === 'prompt'
		&& opts.workspacePeek !== false
		&& (rawEvent === 'PreInvocation' || Array.isArray(input.workspaceSignals) || opts.workspacePeek === true);
	const workspaceSignals = shouldPeek
		? peekWorkspaceSignals(repoRoot, { commonDir, workspaceSignals: input.workspaceSignals, gitPeek: opts.gitPeek !== false })
		: [];
	const files = workspaceSignals.length > 0 ? [...new Set([...baseFiles, ...workspaceSignals])] : baseFiles;
	const peekExtra = shouldPeek ? { workspaceSignals } : {};
	const tags = Array.isArray(input.tags)
		? input.tags
		: (stage === 'prompt' ? extractPromptTags(promptText, shelf.cards) : []);
	const query = {
		files,
		syms: Array.isArray(input.syms) ? input.syms : [],
		fps: Array.isArray(input.fps) ? input.fps : [],
		twins: Array.isArray(input.twins) ? input.twins : [],
		tags,
		text: promptText,
	};

	const sel = selectWithAbstain(shelf.cards, query);
	if (sel.abstain) {
		appendSoakRow({ commonDir, key, row: { prov, sk: sKey, ev: stage, mode, ch1: 'mem:0', n: 0, b: 0, tc: turnCount, mm: 0, r: 'abstain' } });
		recordMemHit({
			repoRoot,
			commonDir,
			key,
			claudeHome,
			env: opts.env,
			adapter: prov,
			sessionId: rawSession,
			kind: 'mem:abstain',
			mode,
			stage,
			reason: 'abstain',
			turnId,
			role,
		});
		return makeZero(mode, 'mem:0', 'abstain', { provider: prov, sessionKey: sKey, turnCount, stage, repoRoot, ...metaExtra, ...peekExtra, ...turn0Extra });
	}

	const cardIds = sel.ranked.map((r) => (r.card || r).id);
	if (mode === 'shadow') {
		appendSoakRow({ commonDir, key, row: { prov, sk: sKey, ev: stage, mode: 'shadow', ch1: 'mem:off(shadow)', n: cardIds.length, b: 0, tc: turnCount, mm: 0, r: 'shadow' } });
		return makeZero('shadow', 'mem:off(shadow)', 'shadow', { provider: prov, sessionKey: sKey, turnCount, stage, repoRoot, shadowMatchedIds: cardIds, ...metaExtra, ...peekExtra, ...turn0Extra });
	}

	const text = renderLines(sel.ranked);
	const bytes = Buffer.byteLength(text, 'utf8');
	const receipt = key ? createMemoryReceipt({ key, provider: prov, sessionKey: sKey, turnCount, cardIds }) : null;
	const ch1 = `mem:${cardIds.length}`;
	const shelfCardIds = shelf.cards.map((c) => c.id);
	appendSoakRow({ commonDir, key, row: { prov, sk: sKey, ev: stage, mode: 'enforce', ch1, n: cardIds.length, b: bytes, tc: turnCount, mm: 0, r: 'deliver' } });
	for (const item of sel.ranked) {
		const card = item.card || item;
		if (!card || !card.id) continue;
		const hit = recordMemHit({
			repoRoot,
			commonDir,
			key,
			claudeHome,
			env: opts.env,
			adapter: prov,
			sessionId: rawSession,
			kind: 'mem:use',
			mode: 'enforce',
			cardId: card.id,
			shelfCardIds,
			score: Number.isFinite(item.score) ? item.score : undefined,
			bytes,
			stage,
			layer: typeof card._layer === 'string' ? card._layer : undefined,
			reason: 'deliver',
			turnId,
			role,
		});
		if (!hit.ok && (hit.killed || hit.reason === 'lock_timeout' || hit.reason === 'LOCK_UNSAFE' || hit.reason === 'missing_canonical_sk' || hit.reason === 'invalid_adapter')) {
			break;
		}
	}
	return {
		ok: true,
		fault: false,
		exitCode: 0,
		mode: 'enforce',
		provider: prov,
		sessionKey: sKey,
		turnCount,
		stage,
		repoRoot,
		ch1,
		ch2: text,
		text,
		bytes,
		cards: sel.ranked,
		cardIds,
		receipt,
		reason: 'delivered',
		rollbackLatchPath: ROLLBACK_LATCH_PATH,
		...metaExtra,
		...peekExtra,
		...turn0Extra,
	};
}

function sleepBrief(ms) {
	if (ms > 0) Atomics.wait(SLEEP_ARR, 0, 0, ms);
}

function isPidAlive(pid) {
	if (!Number.isInteger(pid) || pid <= 0) return false;
	try {
		process.kill(pid, 0);
		return true;
	} catch (e) {
		return Boolean(e && e.code === 'EPERM');
	}
}

function loadLocalScrubPatterns(memDir, repoRoot, absCommon) {
	const candidates = [
		{ file: path.join(memDir, 'scrub.local.json'), stopAt: absCommon },
	];
	if (repoRoot) {
		candidates.push({ file: path.join(repoRoot, '.claude', 'scrub.local.json'), stopAt: repoRoot });
		candidates.push({ file: path.join(repoRoot, 'scrub.local.json'), stopAt: repoRoot });
	}
	const seenFiles = new Set();
	const collected = new Set();
	for (const { file, stopAt } of candidates) {
		const key = process.platform === 'win32' ? file.toLowerCase() : file;
		if (seenFiles.has(key)) continue;
		seenFiles.add(key);
		if (hasSymlinkAncestor(file, stopAt)) {
			return { ok: false, reason: 'SCRUB_CONFIG_FAULT', patterns: [] };
		}
		let st;
		try {
			st = fs.lstatSync(file);
		} catch (e) {
			if (e && e.code === 'ENOENT') continue;
			return { ok: false, reason: 'SCRUB_CONFIG_FAULT', patterns: [] };
		}
		if (st.isSymbolicLink() || !st.isFile() || st.nlink !== 1 || st.size > SCRUB_LOCAL_MAX_BYTES) {
			return { ok: false, reason: 'SCRUB_CONFIG_FAULT', patterns: [] };
		}
		let parsed;
		try {
			parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
		} catch {
			return { ok: false, reason: 'SCRUB_CONFIG_FAULT', patterns: [] };
		}
		let list = null;
		if (Array.isArray(parsed)) {
			list = parsed;
		} else if (isObject(parsed)) {
			if (parsed.patterns !== undefined && !Array.isArray(parsed.patterns)) {
				return { ok: false, reason: 'SCRUB_CONFIG_FAULT', patterns: [] };
			}
			if (parsed.words !== undefined && !Array.isArray(parsed.words)) {
				return { ok: false, reason: 'SCRUB_CONFIG_FAULT', patterns: [] };
			}
			list = [...(parsed.patterns || []), ...(parsed.words || [])];
		} else {
			return { ok: false, reason: 'SCRUB_CONFIG_FAULT', patterns: [] };
		}
		for (const item of list) {
			if (typeof item === 'string' && item.length >= 3 && item.length <= 128) {
				collected.add(item);
				if (collected.size >= 64) break;
			}
		}
	}
	return { ok: true, reason: null, patterns: [...collected] };
}

function scrubField(raw, localPatterns, maxLen = 64) {
	let s = scrubText(cleanAscii(String(raw ?? ''), 4096));
	for (const pat of localPatterns) {
		if (s.includes(pat)) s = s.split(pat).join('[redacted]');
	}
	return cleanAscii(s, maxLen);
}

function resolveCanonicalSk(adapter, params) {
	const env = isObject(params.env) ? params.env : process.env;
	const caller = callerProvFromEnv(env);
	if (caller) {
		return deriveCanonicalSessionKey(caller.provider, caller.sessionId);
	}
	const rawSession = typeof params.sessionId === 'string' && params.sessionId !== ''
		? params.sessionId
		: (typeof params.session_id === 'string' && params.session_id !== ''
			? params.session_id
			: (typeof params.conversation_id === 'string' && params.conversation_id !== ''
				? params.conversation_id
				: (typeof params.conversationId === 'string' ? params.conversationId : '')));
	if (rawSession.trim() !== '' && CANONICAL_FALLBACK_PROVIDERS.has(adapter)) {
		return deriveCanonicalSessionKey(adapter, rawSession);
	}
	return null;
}

function tryAcquireMemLock(lockPath, boundMs, stopAt) {
	if (hasSymlinkAncestor(lockPath, stopAt)) {
		return { acquired: false, reason: 'LOCK_UNSAFE' };
	}
	const cap = Math.min(MEM_EVENTS_LOCK_BOUND_MS, Math.max(1, Number(boundMs) || MEM_EVENTS_LOCK_BOUND_MS));
	const startMs = Date.now();
	const deadline = startMs + cap;
	const token = crypto.randomBytes(8).toString('hex');
	const payload = JSON.stringify({ pid: process.pid, token, at: startMs });
	for (;;) {
		try {
			fs.writeFileSync(lockPath, payload, { flag: 'wx', mode: 0o600 });
			return { acquired: true, token };
		} catch (e) {
			if (!e || (e.code !== 'EEXIST' && !RETRY_IO.has(e.code))) {
				return { acquired: false, reason: 'IO_FAULT' };
			}
			// N2: inspect lock target; reject non-file/symlink/hardlink immediately (LOCK_UNSAFE)
			// and atomically reclaim dead-PID or expired stale locks via unique rename with identity verify.
			try {
				const st = fs.lstatSync(lockPath, { bigint: true });
				if (st.isSymbolicLink() || !st.isFile() || st.nlink !== 1n) {
					return { acquired: false, reason: 'LOCK_UNSAFE' };
				}
				const staleIno = st.ino;
				const mtimeMs = Number(st.mtimeMs);
				let stale = Date.now() - mtimeMs > MEM_LOCK_STALE_MS;
				let staleToken = null;
				if (!stale) {
					try {
						const info = JSON.parse(fs.readFileSync(lockPath, 'utf8'));
						if (info && typeof info.token === 'string') staleToken = info.token;
						if (info && Number.isInteger(info.pid) && !isPidAlive(info.pid)) stale = true;
						else if (info && Number.isFinite(info.at) && Date.now() - info.at > MEM_LOCK_STALE_MS) stale = true;
					} catch {
						if (Date.now() - mtimeMs > 50) stale = true;
					}
				} else {
					try {
						const info = JSON.parse(fs.readFileSync(lockPath, 'utf8'));
						if (info && typeof info.token === 'string') staleToken = info.token;
					} catch { /* corrupt stale lock */ }
				}
				if (stale) {
					const reclaimPath = `${lockPath}.reclaim.${process.pid}.${crypto.randomBytes(4).toString('hex')}`;
					try {
						fs.renameSync(lockPath, reclaimPath);
						let identityMatch = true;
						try {
							const rst = fs.lstatSync(reclaimPath, { bigint: true });
							if (rst.ino !== staleIno) identityMatch = false;
							if (identityMatch && staleToken !== null) {
								const rInfo = JSON.parse(fs.readFileSync(reclaimPath, 'utf8'));
								if (!rInfo || rInfo.token !== staleToken) identityMatch = false;
							}
						} catch {
							if (staleToken !== null) identityMatch = false;
						}
						if (!identityMatch) {
							try { fs.renameSync(reclaimPath, lockPath); } catch { /* contender already replaced */ }
						} else {
							try { fs.rmSync(reclaimPath, { force: true }); } catch { /* best effort */ }
							continue;
						}
					} catch {
						// Another contender reclaimed or removed it first.
					}
				}
			} catch (stErr) {
				if (stErr && stErr.code === 'ENOENT') continue;
				return { acquired: false, reason: 'LOCK_UNSAFE' };
			}
			const rem = deadline - Date.now();
			const sleepCap = cap >= MEM_EVENTS_LOCK_BOUND_MS - 16 ? 16 : 0;
			if (rem <= sleepCap) {
				return { acquired: false, reason: 'lock_timeout' };
			}
			sleepBrief(Math.min(10, rem - sleepCap));
		}
	}
}

function releaseMemLock(lockPath, token) {
	try {
		const st = fs.lstatSync(lockPath);
		if (st.isSymbolicLink() || !st.isFile() || st.nlink !== 1) return;
		const info = JSON.parse(fs.readFileSync(lockPath, 'utf8'));
		if (info && info.token === token) fs.rmSync(lockPath, { force: true });
	} catch {
		// Best effort release.
	}
}

function rotateRingWithDevInoCheck(activePath, rotPath, maxBytes, addBytes, stopAt) {
	if (hasSymlinkAncestor(activePath, stopAt)) {
		throw new MemorySecurityError(`symlink rejected: ${activePath}`, 'SYMLINK_REJECTED');
	}
	if (!fs.existsSync(activePath)) return { rotated: false, swappedOk: null };
	const st = fs.lstatSync(activePath, { bigint: true });
	if (st.isSymbolicLink() || !st.isFile() || st.nlink !== 1n) {
		throw new MemorySecurityError(`unsafe mem-events file: ${activePath}`, 'UNSAFE_FILE');
	}
	if (Number(st.size) + addBytes <= maxBytes) return { rotated: false, swappedOk: null };
	const origDev = st.dev;
	const origIno = st.ino;
	if (hasSymlinkAncestor(rotPath, stopAt)) {
		throw new MemorySecurityError(`symlink rejected: ${rotPath}`, 'SYMLINK_REJECTED');
	}
	const prevRot = fs.lstatSync(rotPath, { throwIfNoEntry: false });
	if (prevRot && (prevRot.isSymbolicLink() || !prevRot.isFile() || prevRot.nlink !== 1)) {
		throw new MemorySecurityError(`unsafe rotated mem-events file: ${rotPath}`, 'UNSAFE_FILE');
	}
	for (let i = 0; i < 6; i += 1) {
		try {
			if (fs.existsSync(rotPath)) fs.rmSync(rotPath, { force: true });
			fs.renameSync(activePath, rotPath);
			break;
		} catch (e) {
			if (!e || !RETRY_IO.has(e.code) || i === 5) throw e;
			sleepBrief(10 * (i + 1));
		}
	}
	// N3 Windows dev/ino swap verification: rotated file must hold the original active file's dev/ino.
	const rotSt = fs.lstatSync(rotPath, { bigint: true });
	const swappedOk = rotSt.dev === origDev && rotSt.ino === origIno && rotSt.nlink === 1n && !rotSt.isSymbolicLink();
	return { rotated: true, swappedOk };
}

function appendLineVerified(activePath, line, maxBytes, stopAt) {
	assertSafeRegularFile(activePath, { maxBytes, stopAt });
	const preSt = fs.lstatSync(activePath, { bigint: true, throwIfNoEntry: false });
	let fd;
	try {
		fd = fs.openSync(activePath, OPEN_APPEND_FLAGS, 0o600);
		const fst = fs.fstatSync(fd, { bigint: true });
		if (!fst.isFile() || fst.nlink !== 1n) {
			return { ok: false, reason: 'UNSAFE_FILE' };
		}
		const postSt = fs.lstatSync(activePath, { bigint: true, throwIfNoEntry: false });
		if (!postSt || postSt.isSymbolicLink() || postSt.nlink !== 1n || postSt.dev !== fst.dev || postSt.ino !== fst.ino) {
			return { ok: false, reason: 'SWAP_DETECTED' };
		}
		if (preSt && (fst.dev !== preSt.dev || fst.ino !== preSt.ino)) {
			return { ok: false, reason: 'SWAP_DETECTED' };
		}
		fs.writeSync(fd, line, null, 'utf8');
		return { ok: true, reason: null };
	} finally {
		if (fd !== undefined) {
			try { fs.closeSync(fd); } catch { /* ignore close error */ }
		}
	}
}

/**
 * Intake #208 + #230 (v2.6.2 U7): Non-blocking memory hit/event recorder.
 * Always checks kill switch first (exitCode=2 fail-closed on tamper/delete/unsigned-with-key),
 * derives canonical 16-hex sk via callerProvFromEnv() + deriveCanonicalSessionKey() (never worktree
 * computeSessionKey), enforces ALLOWED_ADAPTERS, shelf cardId pin, ^k\d+$ kid, scrubText + scrub.local.json,
 * <=200ms bounded lock + atomic stale reclaim (N2), and 256 KiB x 2 ring with dev/ino swap verification (N3).
 * Operational faults never throw or block hooks (returns hookFault:false, dropped:true).
 */
export function recordMemHit(params = {}) {
	const t0 = Date.now();
	// Kill switch ALWAYS runs first with zero arguments (tamper/delete/unsigned throws exitCode=2).
	const procKilled = isMemoryKilled();
	const p = isObject(params) ? params : {};
	const resolved = p.commonDir && p.repoRoot
		? { repoRoot: path.resolve(String(p.repoRoot)), commonDir: path.resolve(String(p.commonDir)) }
		: findProject(p.cwd || process.cwd());
	const { repoRoot, commonDir } = resolved;
	const claudeHome = typeof p.claudeHome === 'string' && p.claudeHome !== '' ? p.claudeHome : null;
	const killed = procKilled
		|| (path.resolve(repoRoot) !== path.resolve(process.cwd()) && isMemoryKilled({ repoRoot }))
		|| (claudeHome !== null && isMemoryKilled({ repoRoot, claudeHome }));
	if (killed) {
		return { ok: false, dropped: true, hookFault: false, killed: true, reason: 'killed', elapsedMs: Date.now() - t0 };
	}
	try {
		if (!commonDir) {
			return { ok: false, dropped: true, hookFault: false, reason: 'missing_common_dir', elapsedMs: Date.now() - t0 };
		}
		const adapter = String(p.adapter || p.provider || 'generic').trim().toLowerCase();
		if (PROHIBITED_KEYS.has(adapter) || !ALLOWED_ADAPTERS.includes(adapter)) {
			return { ok: false, dropped: true, hookFault: false, reason: 'invalid_adapter', elapsedMs: Date.now() - t0 };
		}
		const kid = p.kid === undefined || p.kid === null ? 'k1' : String(p.kid);
		if (!KID_RE.test(kid)) {
			return { ok: false, dropped: true, hookFault: false, reason: 'invalid_kid', elapsedMs: Date.now() - t0 };
		}
		const kind = String(p.kind || 'mem:check');
		if (!MEMORY_OUTCOME_KINDS.includes(kind)) {
			return { ok: false, dropped: true, hookFault: false, reason: 'invalid_kind', elapsedMs: Date.now() - t0 };
		}
		if (p.mode !== undefined && !KNOWN_MODES.includes(p.mode)) {
			return { ok: false, dropped: true, hookFault: false, reason: 'invalid_mode', elapsedMs: Date.now() - t0 };
		}
		const mode = p.mode !== undefined ? p.mode : 'shadow';
		const canonicalSk = resolveCanonicalSk(adapter, p);
		if (!canonicalSk) {
			return { ok: false, dropped: true, hookFault: false, reason: 'missing_canonical_sk', elapsedMs: Date.now() - t0 };
		}

		const absCommon = path.resolve(commonDir);
		const memDir = path.join(absCommon, 'kit-memory');
		if (hasSymlinkAncestor(memDir, absCommon)) {
			return { ok: false, dropped: true, hookFault: false, reason: 'SYMLINK_REJECTED', elapsedMs: Date.now() - t0 };
		}
		fs.mkdirSync(memDir, { recursive: true });
		const scrubCfg = loadLocalScrubPatterns(memDir, repoRoot, absCommon);
		if (!scrubCfg.ok) {
			return { ok: false, dropped: true, hookFault: false, reason: scrubCfg.reason, elapsedMs: Date.now() - t0 };
		}
		const localPatterns = scrubCfg.patterns;
		const key = p.key !== undefined ? p.key : loadSigningKey(repoRoot, absCommon, claudeHome);
		if (!key) {
			return { ok: false, dropped: true, hookFault: false, reason: 'NULL_KEY', elapsedMs: Date.now() - t0 };
		}

		const row = {
			at: p.at && !Number.isNaN(Date.parse(p.at)) ? String(p.at) : new Date().toISOString(),
			kind,
			sk: canonicalSk,
			sessionId: canonicalSk,
			adapter,
			mode,
			verified: true,
		};
		if (p.cardId !== undefined && p.cardId !== null && String(p.cardId).trim() !== '') {
			const cid = cleanAscii(p.cardId, 64);
			if (!cid || PROHIBITED_KEYS.has(cid)) {
				return { ok: false, dropped: true, hookFault: false, reason: 'invalid_card_id', elapsedMs: Date.now() - t0 };
			}
			let allowedIds = Array.isArray(p.shelfCardIds) ? p.shelfCardIds : null;
			if (allowedIds === null) {
				const shelf = loadShelf({ repoRoot, commonDir: absCommon, key });
				allowedIds = shelf.cards.map((c) => c.id);
			}
			if (!allowedIds.includes(cid)) {
				return { ok: false, dropped: true, hookFault: false, reason: 'unknown_card_id', elapsedMs: Date.now() - t0 };
			}
			row.cardId = cid;
		}
		if (p.score !== undefined && Number.isFinite(Number(p.score)) && Number(p.score) >= 0) row.score = Number(p.score);
		if (p.bytes !== undefined && Number.isFinite(Number(p.bytes)) && Number(p.bytes) >= 0) row.bytes = Number(p.bytes);
		if (p.stage !== undefined) row.stage = scrubField(p.stage, localPatterns, 32);
		if (p.reason !== undefined) row.reason = scrubField(p.reason, localPatterns, 64);
		if (p.turnId !== undefined) row.turnId = scrubField(p.turnId, localPatterns, 64);
		if (p.role !== undefined) row.role = scrubField(p.role, localPatterns, 32);
		if (p.layer !== undefined) row.layer = scrubField(p.layer, localPatterns, 32);

		const stamped = signMemoryRow(row, key, kid);
		const verdict = validateMemoryOutcomeRow(stamped);
		if (!verdict.ok) {
			return { ok: false, dropped: true, hookFault: false, reason: 'contract_refused', errors: verdict.errors, elapsedMs: Date.now() - t0 };
		}
		const line = `${JSON.stringify(stamped)}\n`;
		const lineBytes = Buffer.byteLength(line, 'utf8');
		const lockPath = path.join(memDir, MEM_EVENTS_LOCK);
		const lockT0 = Date.now();
		const acq = tryAcquireMemLock(lockPath, p.lockBoundMs, absCommon);
		const lockElapsedMs = Date.now() - lockT0;
		if (!acq.acquired) {
			return { ok: false, dropped: true, hookFault: false, reason: acq.reason || 'lock_timeout', lockElapsedMs, elapsedMs: Date.now() - t0 };
		}
		try {
			const activePath = path.join(memDir, MEM_EVENTS_FILE);
			const rotPath = path.join(memDir, MEM_EVENTS_ROT_FILE);
			const maxBytes = Number.isInteger(p.maxBytes) && p.maxBytes > 0 ? Math.min(p.maxBytes, MEM_EVENTS_MAX_BYTES) : MEM_EVENTS_MAX_BYTES;
			const rot = rotateRingWithDevInoCheck(activePath, rotPath, maxBytes, lineBytes, absCommon);
			if (rot.rotated && !rot.swappedOk) {
				return { ok: false, dropped: true, hookFault: false, reason: 'SWAP_DETECTED', rotated: true, swappedOk: false, elapsedMs: Date.now() - t0 };
			}
			const wr = appendLineVerified(activePath, line, maxBytes, absCommon);
			if (!wr.ok) {
				return { ok: false, dropped: true, hookFault: false, reason: wr.reason, rotated: rot.rotated, swappedOk: rot.swappedOk, elapsedMs: Date.now() - t0 };
			}
			return {
				ok: true,
				dropped: false,
				hookFault: false,
				path: activePath,
				row: stamped,
				bytes: lineBytes,
				rotated: rot.rotated,
				swappedOk: rot.rotated ? rot.swappedOk : null,
				elapsedMs: Date.now() - t0,
			};
		} finally {
			releaseMemLock(lockPath, acq.token);
		}
	} catch (err) {
		if (err instanceof MemorySecurityError) {
			return { ok: false, dropped: true, hookFault: false, reason: err.code || 'UNSAFE_FILE', elapsedMs: Date.now() - t0 };
		}
		return { ok: false, dropped: true, hookFault: false, reason: 'IO_FAULT', elapsedMs: Date.now() - t0 };
	}
}
