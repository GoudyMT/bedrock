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
import { scrubText } from './safe-read.mjs';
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

const MEM_LOCK_STALE_MS = 5000;
const SCRUB_LOCAL_MAX_BYTES = 16384;
const KID_RE = /^k\d+$/;
const PROHIBITED_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const CANONICAL_FALLBACK_PROVIDERS = new Set(['claude', 'agy', 'antigravity', 'codex', 'grok']);
const SLEEP_ARR = new Int32Array(new SharedArrayBuffer(4));
const RETRY_IO = new Set(['EPERM', 'EACCES', 'EBUSY']);
const OPEN_APPEND_FLAGS = fs.constants.O_WRONLY | fs.constants.O_APPEND | fs.constants.O_CREAT | (fs.constants.O_NOFOLLOW || 0);

const PRINTABLE_ASCII = /^[\x20-\x7e]*$/;
const PROVIDER_RE = /^[a-z][a-z0-9-]{1,23}$/;
const INVISIBLE_RE = /[\p{Cf}\p{Mn}\p{Me}\u115F\u1160\u3164\uFFA0\u200B-\u200F\u202A-\u202E\u2060-\u206F\uFE00-\uFE0F\uFEFF]/gu;
const CHITCHAT_RE = /^(?:hi|hey|hello|yo|ok|okay|yes|yep|yeah|no|nope|nah|sure|cool|nice|great|good|thanks|thank\s+you|thx|ty|got\s+it|sounds\s+good|looks\s+good|lgtm|awesome|perfect|done|bye|goodbye|morning|good\s+morning|good\s+night|please|ack|understood|noted|cheers|will\s+do|go\s+ahead|carry\s+on|continue)[!.?,\s]*$/i;
const T3_RELAY_RE = /^\s*\[T3 Code:.*sent this message,\s*not the user\.\]|^\[T3 Code:\s*the agent in T3 thread/i;
const FILE_PATH_RE = /(?:^|[\s"'`(])(?:[A-Za-z]:[\\/][^\s"'`)]+|\/(?:[A-Za-z0-9._-]+\/)+[A-Za-z0-9._-]+|\.{0,2}[\\/]?[A-Za-z0-9._-]+(?:[\\/][A-Za-z0-9._-]+)+\.[A-Za-z0-9]{1,10})(?=$|[\s"'`),:;!?])/;
const MEM_TOKEN_RE = /\[mem:([A-Za-z0-9_.:-]+)\]/gi;
const STAGE_MAP = Object.freeze({
	UserPromptSubmit: 'prompt',
	PreInvocation: 'prompt',
	SessionStart: 'prompt',
	prompt: 'prompt',
	PreToolUse: 'pre_edit',
	pre_edit: 'pre_edit',
	preTool: 'pre_edit',
	PostToolUse: 'post_edit',
	post_edit: 'post_edit',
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

	const rawSession = String(input.session_id || input.conversationId || input.sessionId || '');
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

	const promptText = stripInvisible(input.prompt ?? input.lastUserInput ?? input.text ?? '');
	if (stage === 'prompt') {
		if (isT3Relay(promptText)) {
			appendSoakRow({ commonDir, key, row: { prov, sk: sKey, ev: stage, mode, ch1: 'mem:0', n: 0, b: 0, tc: turnCount, mm: 0, r: 't3-relay' } });
			return makeZero(mode, 'mem:0', 't3_relay', { provider: prov, sessionKey: sKey, turnCount, stage, repoRoot });
		}
		if (promptText.trim().length < MIN_PROMPT_CHARS) {
			appendSoakRow({ commonDir, key, row: { prov, sk: sKey, ev: stage, mode, ch1: 'mem:0', n: 0, b: 0, tc: turnCount, mm: 0, r: 'empty' } });
			return makeZero(mode, 'mem:0', 'short_prompt', { provider: prov, sessionKey: sKey, turnCount, stage, repoRoot });
		}
		if (isChitchat(promptText)) {
			appendSoakRow({ commonDir, key, row: { prov, sk: sKey, ev: stage, mode, ch1: 'mem:0', n: 0, b: 0, tc: turnCount, mm: 0, r: 'chitchat' } });
			return makeZero(mode, 'mem:0', 'chitchat', { provider: prov, sessionKey: sKey, turnCount, stage, repoRoot });
		}
		if (hasFilePath(promptText) && opts.deferPathToPreEdit !== false) {
			appendSoakRow({ commonDir, key, row: { prov, sk: sKey, ev: stage, mode, ch1: 'mem:0', n: 0, b: 0, tc: turnCount, mm: 0, r: 'path-defer' } });
			return makeZero(mode, 'mem:0', 'path_defer_pre_edit', { provider: prov, sessionKey: sKey, turnCount, stage, repoRoot });
		}
	}

	let shelf;
	try {
		shelf = loadShelf({ repoRoot, commonDir });
	} catch (err) {
		const code = (err instanceof MemorySecurityError && err.code) || 'SHELF_FAULT';
		appendSoakRow({ commonDir, key, row: { prov, sk: sKey, ev: stage, mode, ch1: 'mem:off(fault)', n: 0, b: 0, tc: turnCount, mm: 0, r: 'fault' } });
		return makeZero(mode, 'mem:off(fault)', code, { ok: false, fault: true, provider: prov, sessionKey: sKey, turnCount, stage, repoRoot });
	}

	const toolInput = isObject(input.tool_input) ? input.tool_input : {};
	const files = Array.isArray(input.files)
		? input.files
		: (toolInput.file_path ? [String(toolInput.file_path)] : []);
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
		return makeZero(mode, 'mem:0', 'abstain', { provider: prov, sessionKey: sKey, turnCount, stage, repoRoot, ...metaExtra });
	}

	const cardIds = sel.ranked.map((r) => (r.card || r).id);
	if (mode === 'shadow') {
		appendSoakRow({ commonDir, key, row: { prov, sk: sKey, ev: stage, mode: 'shadow', ch1: 'mem:off(shadow)', n: cardIds.length, b: 0, tc: turnCount, mm: 0, r: 'shadow' } });
		return makeZero('shadow', 'mem:off(shadow)', 'shadow', { provider: prov, sessionKey: sKey, turnCount, stage, repoRoot, shadowMatchedIds: cardIds, ...metaExtra });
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
	const rawSession = typeof params.sessionId === 'string'
		? params.sessionId
		: (typeof params.session_id === 'string' ? params.session_id : '');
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
