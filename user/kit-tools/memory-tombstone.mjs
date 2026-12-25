// #192 C5 (Hindsight AI -> Bedrock): the owner's per-scope memory delete. A tombstone row retires L3 curated cards by id; it never
// touches L1 (universal traps) or L2 (repo cards), which only a reviewed change can edit. Rows are HMAC-signed with the red-run
// key kept outside the repo and chained (each row names the one before), so a row cannot be dropped from the middle; the count and
// the last row's hmac are also kept in an anchor under <claude home>/kit-guard/<record>/, so the file cannot be shortened or
// removed without the next reader stopping (exit 2). One lock, <common>/kit-memory-guard.lock, covers every write.
// CLI: node memory-tombstone.mjs --by-id <id> | --by-file <path> | --by-session <key> | --by-canary <id> [--dry-run] [--repo <dir>]
//        [--owner-proof <json|@file>] [--receipt <file>]     and     node memory-tombstone.mjs --repair-anchors [--repo <dir>]
// Who may run it: the owner at a terminal (an owner proof from owner-yes.cjs, bound to the scope), or a memory-canary tombstone
// receipt (15 minutes, bound to the scope, one nonce each). Honest limit (owner-yes.cjs:8-10): this stops the governed vendors'
// tool calls, not a program of the same user that reads the key.
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { checkCommonDir, hasSymlinkAncestor, readRedRunKey, recordNameOf, signMemoryRow, validateTombstoneRow, verifyMemoryRow } from './contracts.mjs';
import { MemorySecurityError, loadShelf, renameWithRetry } from './memory-core.mjs';
import { verifyTombstoneReceiptFile } from './memory-canary.mjs';

const require = createRequire(import.meta.url);

export const TOMBSTONE_MAX_BYTES = 768;
export const MAX_TARGETS_PER_ROW = 8;
export const BLAST_MAX = 25;
export const LOCK_NAME = 'kit-memory-guard.lock';
export const TOMBSTONES_FILE = 'tombstones.jsonl';
export const EPOCH_FILE = 'tombstones.epoch.json';
export const ANCHOR_FILE = 'tombstones.anchor.json';
export const INTENT_FILE = 'commit-intent.json';
export const NONCE_DIR = 'nonces';
export const NONCE_PRUNE_MS = 65 * 60 * 1000;
export const PROOF_TTL_MS = 15 * 60 * 1000;
export const FILE_MAX_BYTES = 262144;
export const BY_KINDS = Object.freeze(['id', 'file', 'session', 'canary']);
// The 17 variables an agent session, a CI runner or another vendor's CLI sets (scripts/recall.mjs:1442 less none): the owner path
// runs at a terminal with none of them. ANTIGRAVITY_APP_DATA is left out on purpose: it is the desktop app's folder, not a session.
export const OWNER_TTY_MARKERS = Object.freeze(['CLAUDECODE', 'CLAUDE_CODE_SESSION_ID', 'CLAUDE_CODE_ENTRYPOINT', 'ANTIGRAVITY_CONVERSATION_ID', 'ANTIGRAVITY_AGENT', 'ANTIGRAVITY_LS_ADDRESS', 'ANTIGRAVITY_ROOT_CONVERSATION_ID', 'GROK_SESSION_ID', 'AI_AGENT', 'CODEX_THREAD_ID', 'CODEX_SANDBOX', 'CURSOR_AGENT', 'GEMINI_CLI', 'CI', 'GITHUB_ACTIONS', 'GITLAB_CI', 'TF_BUILD']);

const HEX16 = /^[0-9a-f]{16}$/;
const HEX64 = /^[0-9a-f]{64}$/;
const ZERO16 = '0'.repeat(16);
const ZERO64 = '0'.repeat(64);
const ID_RE = /^[A-Za-z0-9._:-]{1,64}$/;
const PRINTABLE = /^[\x20-\x7e]*$/;
// Zero-width and other invisible code points: a path or id that hides one names another file than it shows.
const INVISIBLE_RE = /[\p{Cf}\p{Mn}\p{Me}\u115F\u1160\u3164\uFFA0\u200B-\u200F\u202A-\u202E\u2060-\u206F\uFE00-\uFE0F\uFEFF]/u;
const sleep = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

export class TombstoneFault extends MemorySecurityError {
	constructor(message, code = 'TOMBSTONE_FAULT') {
		super(message, code);
		this.name = 'TombstoneFault';
	}
}

const isObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const sha256 = (s) => crypto.createHash('sha256').update(s, 'utf8').digest('hex');

/**
 * A scope value the CLI takes, checked: pure printable ASCII, no invisible code point, no traversal, no UNC or drive path.
 *
 * Args:
 *     by: 'id', 'file', 'session' or 'canary'
 *     value: the text given
 *
 * Returns:
 *     { ok, value, reason } with the value normalized (a file as a forward-slash relative path)
 */
export function checkScopeValue(by, value) {
	const bad = (reason) => ({ ok: false, value: '', reason });
	if (!BY_KINDS.includes(by)) return bad('by is not id, file, session or canary');
	if (typeof value !== 'string' || value === '' || value.length > 120) return bad('the value is empty or over 120 characters');
	if (INVISIBLE_RE.test(value) || !PRINTABLE.test(value)) return bad('the value holds a non-ASCII or invisible character');
	if (by === 'file') {
		const v = value.replace(/\\/g, '/');
		if (v.startsWith('//') || v.startsWith('/') || /^[A-Za-z]:/.test(v)) return bad('the file is an absolute or UNC path');
		if (v.split('/').some((s) => s === '..' || s === '.' || s === '')) return bad('the file has a traversal or empty segment');
		return { ok: true, value: v, reason: '' };
	}
	if (by === 'session' && !HEX16.test(value)) return bad('a session is its 16-hex key');
	if ((by === 'id' || by === 'canary') && !ID_RE.test(value)) return bad('the id is not a plain id');
	return { ok: true, value, reason: '' };
}

/**
 * The hash an authorization is bound to: the scope and the exact ids it retires, so a proof for one set cannot retire another.
 *
 * Args:
 *     by: the scope kind
 *     value: the checked scope value
 *     targetIds: the ids the scope resolved to
 *
 * Returns:
 *     64 hex
 */
export function scopeHashOf(by, value, targetIds) {
	return sha256(JSON.stringify(['kit-tombstone/1', by, value, [...targetIds].sort()]));
}

/**
 * The L3 cards a scope retires. L1 and L2 cards are never targets (a named id that is one is refused, not skipped), a scope that
 * matches nothing is refused, and one that matches more than 25 cards is refused (a wide scope is a mistake or an attack).
 *
 * Args:
 *     by: the scope kind
 *     value: the checked scope value
 *     cards: the loaded shelf's cards (each with _layer)
 *
 * Returns:
 *     { ok, ids, reason }
 */
export function resolveTargets(by, value, cards) {
	const list = Array.isArray(cards) ? cards.filter(isObject) : [];
	if (by === 'id') {
		const hit = list.find((c) => c.id === value);
		if (hit && hit._layer !== 'L3') return { ok: false, ids: [], reason: `${value} is a ${hit._layer} card: only L3 curated cards can be tombstoned` };
	}
	const l3 = list.filter((c) => c._layer === 'L3');
	const match = (c) => {
		if (by === 'id') return c.id === value;
		if (by === 'file') return c.pfile === value || (Array.isArray(c.files) && c.files.some((f) => String(f).replace(/\\/g, '/') === value));
		if (by === 'session') return c.psid === value;
		return c.pcanary === value || (isObject(c.canary) && c.canary.id === value);
	};
	const ids = [...new Set(l3.filter(match).map((c) => String(c.id)))].sort();
	if (ids.length === 0) return { ok: false, ids: [], reason: 'no L3 card matches the scope' };
	if (ids.length > BLAST_MAX) return { ok: false, ids: [], reason: `the scope names ${ids.length} cards, over the ${BLAST_MAX} limit` };
	return { ok: true, ids, reason: '' };
}

function claudeHomeOf(opts = {}) {
	const home = opts.claudeHome || process.env.KIT_CLAUDE_HOME || process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), '.claude');
	if (!path.isAbsolute(home) || /(?:^|[\\/])\.\.(?:[\\/]|$)/.test(home)) throw new TombstoneFault('the claude home is not an absolute path', 'BAD_CLAUDE_HOME');
	return path.resolve(home);
}

/**
 * The record folder <claude home>/kit-guard/<record> a project's key and anchors live in: the first one that holds red-run.key.
 *
 * Args:
 *     dirs: the project folders (top, real path)
 *     opts: { claudeHome }
 *
 * Returns:
 *     { guardDir, key } or null when no record holds a usable key
 */
export function findGuard(dirs, opts = {}) {
	const home = claudeHomeOf(opts);
	const key = readRedRunKey(dirs, { claudeHome: home });
	if (!key) return null;
	for (const d of [].concat(dirs)) {
		if (typeof d !== 'string' || d === '') continue;
		const names = new Set([recordNameOf(d)]);
		try { names.add(recordNameOf(fs.realpathSync.native(d))); } catch { /* a gone folder names no record */ }
		for (const n of names) {
			const guardDir = path.join(home, 'kit-guard', n);
			const keyFile = path.join(guardDir, 'red-run.key');
			const st = fs.lstatSync(keyFile, { throwIfNoEntry: false });
			if (st && st.isFile() && !st.isSymbolicLink() && fs.readFileSync(keyFile).equals(key)) return { guardDir, key };
		}
	}
	return null;
}

function plainRead(file, maxBytes = FILE_MAX_BYTES) {
	if (hasSymlinkAncestor(file)) throw new TombstoneFault(`behind a link: ${file}`, 'SYMLINK_REJECTED');
	const st = fs.lstatSync(file, { throwIfNoEntry: false });
	if (!st) return null;
	if (st.isSymbolicLink() || !st.isFile() || st.nlink !== 1) throw new TombstoneFault(`not a single plain file: ${file}`, 'NOT_PLAIN_FILE');
	if (st.size > maxBytes) throw new TombstoneFault(`over ${maxBytes} bytes: ${file}`, 'FILE_OVERSIZE');
	return fs.readFileSync(file, 'utf8');
}

function readJsonFile(file) {
	const text = plainRead(file, 1024);
	if (text === null) return null;
	try {
		const doc = JSON.parse(text);
		if (!isObject(doc)) throw new Error('not an object');
		return doc;
	} catch {
		throw new TombstoneFault(`not valid JSON: ${file}`, 'CORRUPT_JSON');
	}
}

function writeAtomic(file, text) {
	if (hasSymlinkAncestor(file)) throw new TombstoneFault(`behind a link: ${file}`, 'SYMLINK_REJECTED');
	fs.mkdirSync(path.dirname(file), { recursive: true });
	const tmp = `${file}.${crypto.randomBytes(4).toString('hex')}.tmp`;
	fs.writeFileSync(tmp, text, { mode: 0o600 });
	renameWithRetry(tmp, file);
}

/**
 * One tombstone row, signed and chained.
 *
 * Args:
 *     opts: { by, ids, at, scope, epoch, prev, key }
 *
 * Returns:
 *     the signed row (pure ASCII, 768 bytes at most)
 */
export function buildTombstoneRow({ by, ids, at, scope, epoch, prev, key }) {
	if (!BY_KINDS.includes(by)) throw new TombstoneFault('by is not a tombstone scope', 'BAD_ROW');
	if (!Array.isArray(ids) || ids.length === 0 || ids.length > MAX_TARGETS_PER_ROW || !ids.every((i) => typeof i === 'string' && ID_RE.test(i))) throw new TombstoneFault('a row names 1 to 8 plain ids', 'BAD_ROW');
	if (!HEX64.test(scope) || !HEX16.test(prev) || !Number.isSafeInteger(epoch) || epoch < 1) throw new TombstoneFault('a row needs a scope hash, the prior row and an epoch', 'BAD_ROW');
	const row = signMemoryRow({ kind: 'tombstone', by, targetIds: [...ids], at, scope, ep: epoch, prev }, key, 'k1');
	const line = JSON.stringify(row);
	if (!PRINTABLE.test(line) || Buffer.byteLength(line, 'utf8') > TOMBSTONE_MAX_BYTES) throw new TombstoneFault(`a row is over ${TOMBSTONE_MAX_BYTES} bytes or not ASCII`, 'BAD_ROW');
	return row;
}

const digestOf = (rows) => (rows.length ? rows[rows.length - 1].hmac : ZERO64);

// The rows of <common>/kit-memory/tombstones.jsonl, every one HMAC-verified and chained to the one before. A bad row throws.
function readRows(common, key) {
	const file = path.join(common, 'kit-memory', TOMBSTONES_FILE);
	const text = plainRead(file);
	if (text === null) return [];
	const rows = [];
	let prev = ZERO16;
	for (const [i, line] of text.split('\n').entries()) {
		if (line === '') continue;
		let row;
		try { row = JSON.parse(line); } catch { throw new TombstoneFault(`tombstone line ${i + 1} is not JSON`, 'CORRUPT_TOMBSTONES'); }
		if (!isObject(row) || row.kind !== 'tombstone' || !verifyMemoryRow(row, key)) throw new TombstoneFault(`tombstone line ${i + 1} fails its signature`, 'HMAC_TAMPER');
		if (row.prev !== prev || row.ep !== rows.length + 1 || !validateTombstoneRow(row).ok) throw new TombstoneFault(`tombstone line ${i + 1} breaks the chain`, 'CHAIN_BROKEN');
		rows.push(row);
		prev = row.hmac.slice(0, 16);
	}
	return rows;
}

function readCheck(common, guardDir, key) {
	if (fs.lstatSync(path.join(guardDir, INTENT_FILE), { throwIfNoEntry: false })) throw new TombstoneFault('a tombstone write did not finish: run memory-tombstone.mjs --repair-anchors', 'UPGRADE_REPAIR_REQUIRED');
	const rows = readRows(common, key);
	const anchor = readJsonFile(path.join(guardDir, ANCHOR_FILE));
	const epochDoc = readJsonFile(path.join(common, 'kit-memory', EPOCH_FILE));
	if (anchor === null) {
		if (rows.length > 0 || epochDoc !== null) throw new TombstoneFault('the tombstone anchor is gone: run memory-tombstone.mjs --repair-anchors', 'UPGRADE_REPAIR_REQUIRED');
		return { rows: [], count: 0, digest: ZERO64, ids: new Set() };
	}
	if (!Number.isSafeInteger(anchor.count) || anchor.count < 0 || typeof anchor.digest !== 'string') throw new TombstoneFault('the tombstone anchor is malformed', 'CORRUPT_JSON');
	if (rows.length < anchor.count) throw new TombstoneFault(`the tombstones shrank (${rows.length} rows, anchor ${anchor.count})`, 'TOMBSTONE_ROLLBACK');
	if (digestOf(rows.slice(0, anchor.count)) !== anchor.digest) throw new TombstoneFault('the tombstones do not match their anchor', 'ANCHOR_MISMATCH');
	if (rows.length !== anchor.count) throw new TombstoneFault('rows exist past the anchor', 'ANCHOR_BEHIND');
	if (!epochDoc || epochDoc.count !== rows.length || epochDoc.digest !== digestOf(rows)) throw new TombstoneFault('tombstones.epoch.json does not match the rows', 'EPOCH_MISMATCH');
	return { rows, count: rows.length, digest: digestOf(rows), ids: new Set(rows.flatMap((r) => r.targetIds)) };
}

/**
 * The tombstones in force, checked against the epoch file and the anchor. Readers take no lock: when a check fails while the lock
 * file is there (a writer is between its steps), the read is made once more after a short wait, and only then is the fault real.
 *
 * Args:
 *     opts: { common, guardDir, key }
 *
 * Returns:
 *     { rows, count, digest, ids } with ids a Set of the retired card ids; throws TombstoneFault (exit 2) on tamper or a lost anchor
 */
export function loadTombstones({ common, guardDir, key }) {
	if (!common || !guardDir || !key) throw new TombstoneFault('tombstones need the common folder, the guard folder and the key', 'NO_KEY');
	try {
		return readCheck(common, guardDir, key);
	} catch (e) {
		if (!(e instanceof TombstoneFault) || !fs.existsSync(path.join(common, LOCK_NAME))) throw e;
		sleep(75);
		return readCheck(common, guardDir, key);
	}
}

function withGuardLock(common, fn) {
	const lockCore = require('./lock-core.cjs');
	return lockCore.withLock({ common, name: LOCK_NAME, kind: 'events', waitMs: 3000 }, fn);
}

/**
 * An owner proof as owner-yes.cjs signs it: HMAC-SHA256 under the red-run key over ['kit-owner-proof/1', act, scope, at, nonce,
 * recordId]. The record id is ASCII, derived from the same fields (no owner-grant path).
 */
export function ownerProofMac(proof, key) {
	return crypto.createHmac('sha256', key).update(JSON.stringify(['kit-owner-proof/1', proof.act, proof.scope, proof.at, proof.nonce, proof.recordId]), 'utf8').digest('hex');
}

export function ownerRecordId(act, scope, at, nonce) {
	return sha256(`${act}|${scope}|${at}|${nonce}`).slice(0, 16);
}

/**
 * Whether an owner proof is good for this scope now.
 *
 * Args:
 *     proof: the object owner-yes.cjs --owner-proof printed
 *     opts: { key, scope, now }
 *
 * Returns:
 *     { ok, reason, nonce }
 */
export function verifyOwnerProof(proof, { key, scope, now = Date.now() } = {}) {
	const no = (reason) => ({ ok: false, reason, nonce: '' });
	if (!isObject(proof) || proof.p !== 'owner-proof' || proof.act !== 'tombstone' || proof.alg !== 'hmac-sha256') return no('not a tombstone owner proof');
	if (!HEX64.test(String(proof.scope)) || proof.scope !== scope) return no('the proof is for another scope');
	if (!/^[0-9a-f]{32}$/.test(String(proof.nonce)) || !HEX16.test(String(proof.recordId)) || ownerRecordId(proof.act, proof.scope, proof.at, proof.nonce) !== proof.recordId) return no('the proof record id does not match');
	const at = typeof proof.at === 'string' ? Date.parse(proof.at) : Number.NaN;
	if (Number.isNaN(at) || at > now + 30000 || now - at > PROOF_TTL_MS) return no('the proof is not fresh (15 minutes)');
	if (!HEX64.test(String(proof.hmac)) || !key) return no('the proof has no valid signature');
	if (!crypto.timingSafeEqual(Buffer.from(proof.hmac, 'hex'), Buffer.from(ownerProofMac(proof, key), 'hex'))) return no('the proof signature does not verify');
	return { ok: true, reason: '', nonce: proof.nonce };
}

// A nonce is spent once: a wx create under <guard>/nonces/, older ones pruned after 65 minutes (the proof lives 15).
function spendNonce(guardDir, nonce, now) {
	const dir = path.join(guardDir, NONCE_DIR);
	if (hasSymlinkAncestor(dir)) throw new TombstoneFault('the nonce folder is behind a link', 'SYMLINK_REJECTED');
	fs.mkdirSync(dir, { recursive: true });
	for (const n of fs.readdirSync(dir)) {
		const f = path.join(dir, n);
		try { if (now - fs.lstatSync(f).mtimeMs > NONCE_PRUNE_MS) fs.rmSync(f, { force: true }); } catch { /* one stale file stays */ }
	}
	if (!/^[0-9a-zA-Z._-]{8,64}$/.test(nonce)) throw new TombstoneFault('the nonce is not a plain name', 'BAD_NONCE');
	try {
		fs.writeFileSync(path.join(dir, nonce), String(now), { flag: 'wx', mode: 0o600 });
	} catch (e) {
		if (e && e.code === 'EEXIST') return false;
		throw e;
	}
	return true;
}

/**
 * Whether the caller is the owner at a terminal: a TTY on stdin and stdout and none of the 17 agent, CI or vendor variables.
 */
export function ownerTerminal({ env = process.env, isTTY = Boolean(process.stdin.isTTY && process.stdout.isTTY) } = {}) {
	if (isTTY !== true) return false;
	return !Object.entries(env || {}).some(([n, v]) => OWNER_TTY_MARKERS.includes(n.toUpperCase()) && v);
}

/**
 * Whether this call may retire the scope: an owner proof (owner at a terminal) or a memory-canary tombstone receipt, either bound
 * to the scope hash, fresh, and spending its nonce once. Nothing is spent when the answer is no.
 *
 * Args:
 *     opts: { guardDir, key, scope, ownerProof, receiptFile, receiptOpts, tty, now }
 *
 * Returns:
 *     { ok, via, reason }
 */
export function authorize({ guardDir, key, scope, ownerProof = null, receiptFile = null, receiptOpts = {}, tty = ownerTerminal(), now = Date.now() }) {
	if (ownerProof) {
		if (tty !== true) return { ok: false, via: '', reason: 'an owner proof is taken only from the owner at a local terminal' };
		const v = verifyOwnerProof(ownerProof, { key, scope, now });
		if (!v.ok) return { ok: false, via: '', reason: v.reason };
		if (!spendNonce(guardDir, v.nonce, now)) return { ok: false, via: '', reason: 'the proof was already used' };
		return { ok: true, via: 'owner-proof', reason: '' };
	}
	if (receiptFile) {
		const r = verifyTombstoneReceiptFile(receiptFile, { ...receiptOpts, scopeHash: scope, now });
		if (!r.ok) return { ok: false, via: '', reason: `the receipt is refused: ${r.reason}` };
		if (!spendNonce(guardDir, r.receipt.nonce, now)) return { ok: false, via: '', reason: 'the receipt was already used' };
		return { ok: true, via: 'canary-receipt', reason: '' };
	}
	return { ok: false, via: '', reason: 'no owner proof and no canary receipt given' };
}

/**
 * Retires the ids: signs the rows, then writes them in the order intent -> rows -> epoch file -> anchor -> intent removed, all
 * under kit-memory-guard.lock, re-reading the state inside the lock. A crash leaves commit-intent.json, and every reader then
 * stops (exit 2) until the owner runs repairGuardAnchors.
 *
 * Args:
 *     opts: { common, guardDir, key, by, ids, scope, now }
 *
 * Returns:
 *     { ok, added, count }
 */
export function appendTombstones({ common, guardDir, key, by, ids, scope, now = Date.now() }) {
	return withGuardLock(common, () => {
		const cur = readCheck(common, guardDir, key);
		const fresh = ids.filter((i) => !cur.ids.has(i));
		if (fresh.length === 0) return { ok: true, added: 0, count: cur.count };
		const rows = [...cur.rows];
		for (let i = 0; i < fresh.length; i += MAX_TARGETS_PER_ROW) {
			const prev = rows.length ? rows[rows.length - 1].hmac.slice(0, 16) : ZERO16;
			rows.push(buildTombstoneRow({ by, ids: fresh.slice(i, i + MAX_TARGETS_PER_ROW), at: new Date(now).toISOString(), scope, epoch: rows.length + 1, prev, key }));
		}
		const after = { count: rows.length, digest: digestOf(rows) };
		writeAtomic(path.join(guardDir, INTENT_FILE), JSON.stringify({ before: { count: cur.count, digest: cur.digest }, after, at: new Date(now).toISOString() }));
		writeAtomic(path.join(common, 'kit-memory', TOMBSTONES_FILE), `${rows.map((r) => JSON.stringify(r)).join('\n')}\n`);
		writeAtomic(path.join(common, 'kit-memory', EPOCH_FILE), JSON.stringify(after));
		writeAtomic(path.join(guardDir, ANCHOR_FILE), JSON.stringify(after));
		fs.rmSync(path.join(guardDir, INTENT_FILE), { force: true });
		return { ok: true, added: fresh.length, count: rows.length };
	});
}

/**
 * The owner's repair after a crash or a lost anchor. The anchor is rewritten from the rows on disk only when every row verifies and
 * chains, the rows are not fewer than the anchor says (no shrink), a missing file is not read as zero rows, and the state on disk
 * is exactly the one the intent names before or after the write (its digests); with no intent and no anchor, only a state the
 * epoch file also names. A state that matches none is refused: nothing unsigned is ever signed.
 *
 * Args:
 *     opts: { common, guardDir, key }
 *
 * Returns:
 *     { ok, count, reason }
 */
export function repairGuardAnchors({ common, guardDir, key }) {
	return withGuardLock(common, () => {
		const fileExists = fs.lstatSync(path.join(common, 'kit-memory', TOMBSTONES_FILE), { throwIfNoEntry: false });
		const anchor = readJsonFile(path.join(guardDir, ANCHOR_FILE));
		const intent = readJsonFile(path.join(guardDir, INTENT_FILE));
		const epochDoc = readJsonFile(path.join(common, 'kit-memory', EPOCH_FILE));
		if (!fileExists && ((anchor && anchor.count > 0) || intent || epochDoc)) return { ok: false, count: 0, reason: 'the tombstone file is missing: a missing file is not zero rows, restore it first' };
		const rows = readRows(common, key);
		const state = { count: rows.length, digest: digestOf(rows) };
		if (anchor && rows.length < anchor.count) return { ok: false, count: rows.length, reason: 'the rows are fewer than the anchor: repair never shrinks' };
		const names = (d) => isObject(d) && d.count === state.count && d.digest === state.digest;
		const named = intent ? names(intent.before) || names(intent.after) : names(epochDoc);
		if (!named) return { ok: false, count: rows.length, reason: 'the rows on disk match neither the intent nor the epoch file: not repaired' };
		if (intent && intent.before && state.count < intent.before.count) return { ok: false, count: rows.length, reason: 'the rows are fewer than before the write' };
		writeAtomic(path.join(common, 'kit-memory', EPOCH_FILE), JSON.stringify(state));
		writeAtomic(path.join(guardDir, ANCHOR_FILE), JSON.stringify(state));
		fs.rmSync(path.join(guardDir, INTENT_FILE), { force: true });
		return { ok: true, count: state.count, reason: '' };
	});
}

function parseArgs(argv) {
	const out = { by: '', value: '', dryRun: false, repair: false, repo: '', ownerProof: '', receipt: '' };
	for (let i = 0; i < argv.length; i += 1) {
		const a = argv[i];
		const take = () => { i += 1; if (argv[i] === undefined) throw new Error(`${a} needs a value`); return argv[i]; };
		const by = /^--by-(id|file|session|canary)$/.exec(a);
		if (by) { if (out.by) throw new Error('give one --by-* scope'); out.by = by[1]; out.value = take(); } else if (a === '--dry-run') out.dryRun = true;
		else if (a === '--repair-anchors') out.repair = true;
		else if (a === '--repo') out.repo = take();
		else if (a === '--owner-proof') out.ownerProof = take();
		else if (a === '--receipt') out.receipt = take();
		else throw new Error(`unknown argument ${a}`);
	}
	if (out.repair === Boolean(out.by)) throw new Error('give one --by-* scope, or --repair-anchors');
	return out;
}

/**
 * The command, as a function: { ok, exitCode, lines }. 0 done, 1 refused, 2 a fault (tamper, lost anchor, no key).
 *
 * Args:
 *     argv: the arguments after the script name
 *     opts: { env, tty, now, claudeHome, receiptOpts }
 */
export function runTombstone(argv, { env = process.env, tty = ownerTerminal({ env }), now = Date.now(), claudeHome, receiptOpts = {} } = {}) {
	const done = (ok, exitCode, ...lines) => ({ ok, exitCode, lines });
	let args;
	try { args = parseArgs(argv); } catch (e) { return done(false, 1, `memory-tombstone: ${e.message}`); }
	try {
		const repo = path.resolve(args.repo || process.cwd());
		const top = checkCommonDir(repo);
		if (!top.ok) return done(false, 2, `memory-tombstone: ${top.errors[0]}`);
		const common = path.resolve(top.commonDir);
		const guard = findGuard([repo], { claudeHome });
		if (!guard) return done(false, 2, 'memory-tombstone: the red-run key cannot be read, so nothing is signed');
		if (args.repair) {
			if (tty !== true) return done(false, 1, 'memory-tombstone: --repair-anchors is the owner at a local terminal only');
			const r = repairGuardAnchors({ common, guardDir: guard.guardDir, key: guard.key });
			return r.ok ? done(true, 0, `repaired: ${r.count} tombstones anchored`) : done(false, 1, `memory-tombstone: ${r.reason}`);
		}
		const scoped = checkScopeValue(args.by, args.value);
		if (!scoped.ok) return done(false, 1, `memory-tombstone: ${scoped.reason}`);
		const cur = loadTombstones({ common, guardDir: guard.guardDir, key: guard.key });
		const shelf = loadShelf({ repoRoot: repo, commonDir: common, key: guard.key });
		const found = resolveTargets(args.by, scoped.value, shelf.cards);
		if (!found.ok) return done(false, 1, `memory-tombstone: ${found.reason}`);
		const scope = scopeHashOf(args.by, scoped.value, found.ids);
		const fresh = found.ids.filter((i) => !cur.ids.has(i));
		if (args.dryRun) return done(true, 0, `dry run: scope ${scope}`, `would retire ${fresh.length} of ${found.ids.length}: ${fresh.join(', ')}`);
		let proof = null;
		if (args.ownerProof) {
			try { proof = JSON.parse(args.ownerProof.startsWith('@') ? fs.readFileSync(args.ownerProof.slice(1), 'utf8') : args.ownerProof); } catch { return done(false, 1, 'memory-tombstone: the owner proof is not JSON'); }
		}
		const auth = authorize({ guardDir: guard.guardDir, key: guard.key, scope, ownerProof: proof, receiptFile: args.receipt || null, receiptOpts: { claudeHome, ...receiptOpts }, tty, now });
		if (!auth.ok) return done(false, 1, `memory-tombstone: refused: ${auth.reason}`, `scope ${scope}`);
		const r = appendTombstones({ common, guardDir: guard.guardDir, key: guard.key, by: args.by, ids: found.ids, scope, now });
		return done(true, 0, `retired ${r.added} cards via ${auth.via}; ${r.count} tombstone rows`);
	} catch (e) {
		if (e && (e.hookFault || e.exitCode === 2)) return done(false, 2, `memory-tombstone: ${e.code || 'FAULT'}: ${e.message}`);
		return done(false, 2, `memory-tombstone: ${e && e.message}`);
	}
}

function runDirectly() {
	try {
		return fs.realpathSync(process.argv[1]) === fs.realpathSync(fileURLToPath(import.meta.url));
	} catch {
		return false;
	}
}

if (runDirectly()) {
	const r = runTombstone(process.argv.slice(2));
	for (const l of r.lines) (r.ok ? process.stdout : process.stderr).write(`${l}\n`);
	process.exitCode = r.exitCode;
}
