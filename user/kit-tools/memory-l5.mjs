// Unit U3 (v2.7.4 / V274-MEM20-CRIT): L5 Global Shelf (~/.method-kit/global/).
// Pure Node ESM, 0 external deps, pure ASCII, 0 v2.7.5 imports, 100% OS-portable.
// Security invariants:
//   1. Default root uses os.homedir() (~/.method-kit/global/), overridable via opts.l5Dir or env.MK_L5_GLOBAL_DIR.
//   2. Out-of-repo HMAC key at <l5Dir>/.l5.key (0600 on POSIX, auto-generated on first write).
//   3. Fail-closed read verification: every L5 card verifies HMAC-SHA256; tampered/unsigned rows are quarantined.
//   4. Border Scrub Gate (fail-closed on write): blocks secrets, tokens, private keys, emails/PII, local paths, prompt injection.
//   5. Hard Worker Read-Only Fence: writeL5Card and applyL5ThreeWayMerge fail closed with L5_WORKER_RO_FENCE for any worker/subagent role.
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { hasSymlinkAncestor } from './contracts.mjs';
import {
	findSecretShape,
	HARD_REJECT_RE,
	PROMPT_INJECTION_RE,
	stripInvisible,
} from './memory-curator.mjs';
import { SECRET_VALUE } from './secret-patterns.mjs';

export const L5_ALLOWED_WRITER_ROLES = Object.freeze(new Set(['owner', 'hub', 'cli', 'dream']));
export const L5_DEFAULT_KID = 'l5k1';
export const L5_CARD_MAX_BYTES = 768;
export const L5_SHELF_MAX_BYTES = 1024 * 1024;

const FORBIDDEN_PROTO_KEYS = Object.freeze(new Set(['__proto__', 'constructor', 'prototype']));
const L5_PRIVILEGED_CLASSES = Object.freeze(new Set([
	'hard-rule', 'l1-core', 'tier-0', 'owner-lock', 'mk-locked-intake',
]));
const L5_PRIVILEGED_LAYERS = Object.freeze(new Set([
	'L0', 'L1', 'L5-SAFETY', 'L5-CORE',
]));
const L5_PRIVILEGED_TAGS = Object.freeze(new Set([
	'tier-0', 'security-pin', 'hard-rule', 'l1-core', 'owner-lock', 'mk-locked-intake',
]));

const WORKER_ROLES = Object.freeze(new Set([
	'worker', 'subagent', 'builder', 'researcher', 'verifier', 'auditor', 'reviewer', 'spawned',
]));
const ENV_TRUTHY_RE = /^(?:1|true|yes)$/i;
const HEX_64_RE = /^[0-9a-f]{64}$/i;
const EMAIL_PII_RE = /\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/;
const WIN_DRIVE_PATH_RE = /\b[A-Za-z]:[\\/][^\s"'<>|]+/;
const UNC_PATH_RE = /\\\\[A-Za-z0-9._-]+\\[^\s"'<>|]+/;
const POSIX_LOCAL_PATH_RE = /(?:^|[\s"'=(])\/(?:[Uu]sers|home|root|var|etc|opt|mnt)\/[^\s"'<>|]+/;
const FILE_URI_RE = /\bfile:\/\/[^\s"'<>|]+/i;
const VISUAL_REF_RE = /(?:^|\s)#r\d{2,}\b/i;

const RENAME_RETRY_CODES = new Set(['EPERM', 'EACCES', 'EBUSY']);
const RENAME_MAX_ATTEMPTS = 8;
const SLEEP_ARR = new Int32Array(new SharedArrayBuffer(4));

function sleepSync(ms) {
	Atomics.wait(SLEEP_ARR, 0, 0, Math.max(1, ms));
}

function writeTextAtomic(filePath, text) {
	const dir = path.dirname(filePath);
	fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
	const tmp = path.join(dir, `.tmp.${path.basename(filePath)}.${process.pid}.${crypto.randomBytes(6).toString('hex')}`);
	fs.writeFileSync(tmp, text, { encoding: 'utf8', mode: 0o600 });
	for (let attempt = 1; attempt <= RENAME_MAX_ATTEMPTS; attempt += 1) {
		try {
			fs.renameSync(tmp, filePath);
			return;
		} catch (err) {
			if (err && RENAME_RETRY_CODES.has(err.code) && attempt < RENAME_MAX_ATTEMPTS) {
				sleepSync(Math.min(200, 10 * 2 ** (attempt - 1)));
				continue;
			}
			try { fs.unlinkSync(tmp); } catch { /* ignore */ }
			throw err;
		}
	}
}

export function matchesSecretValue(text) {
	if (typeof text !== 'string' || text === '') return false;
	for (const [, re] of SECRET_VALUE) {
		if (re.test(text)) return true;
	}
	return false;
}

// ---------------------------------------------------------------------------
// 1. Self-Contained Worker Role Detection (6 Worker Env Vars)
// ---------------------------------------------------------------------------

export function isWorkerRole(role) {
	const norm = String(role || '').trim().toLowerCase();
	if (!norm) return false;
	return WORKER_ROLES.has(norm);
}

export function detectWorkerEnvRole(env = process.env) {
	if (!env || typeof env !== 'object') return null;
	if (
		ENV_TRUTHY_RE.test(String(env.T3_DELEGATED_CHILD || '').trim())
		|| ENV_TRUTHY_RE.test(String(env.MK_IS_SUBAGENT || '').trim())
		|| ENV_TRUTHY_RE.test(String(env.AGY_SUBAGENT || '').trim())
		|| ENV_TRUTHY_RE.test(String(env.MK_WORKER_SESSION || '').trim())
		|| ENV_TRUTHY_RE.test(String(env.CLAUDE_SUBAGENT || '').trim())
		|| Boolean(String(env.T3_PARENT_THREAD_ID || '').trim())
	) {
		return 'worker';
	}
	for (const raw of [env.MK_AGENT_ROLE, env.KIT_AGENT_ROLE, env.MK_ROLE]) {
		const norm = String(raw || '').trim().toLowerCase();
		if (!norm) continue;
		if (isWorkerRole(norm) || !L5_ALLOWED_WRITER_ROLES.has(norm)) {
			return isWorkerRole(norm) ? norm : 'worker';
		}
	}
	return null;
}

// ---------------------------------------------------------------------------
// 2. Portable L5 Paths & Out-of-Repo HMAC Key (.l5.key)
// ---------------------------------------------------------------------------

export function resolveL5Paths({ l5Dir = null, env = process.env } = {}) {
	const fromOpt = typeof l5Dir === 'string' && l5Dir.trim() ? l5Dir.trim() : '';
	const fromEnv = !fromOpt && env && typeof env.MK_L5_GLOBAL_DIR === 'string' && env.MK_L5_GLOBAL_DIR.trim()
		? env.MK_L5_GLOBAL_DIR.trim()
		: '';
	const rootDir = path.resolve(fromOpt || fromEnv || path.join(os.homedir(), '.method-kit', 'global'));
	return {
		rootDir,
		keyPath: path.join(rootDir, '.l5.key'),
		corePath: path.join(rootDir, 'l5-core.jsonl'),
		activePath: path.join(rootDir, 'g-active.jsonl'),
		archivePath: path.join(rootDir, 'g-archive.jsonl'),
		syncConfigPath: path.join(rootDir, 'sync.config.json'),
	};
}

function validateExistingKeyStat(st, absKey) {
	if (st.isSymbolicLink()) {
		throw new Error(`L5_SYMLINK_REJECTED: ${absKey}`);
	}
	if (!st.isFile() || st.nlink > 1) {
		throw new Error(`L5_KEY_INVALID_FILE: ${absKey}`);
	}
	if (process.platform !== 'win32' && (st.mode & 0o777) !== 0o600) {
		throw new Error(`L5_KEY_PERMISSIONS_UNSAFE: ${absKey}`);
	}
}

export function ensureL5HmacKey(keyPath, { createIfMissing = false } = {}) {
	const rawPath = String(keyPath || '').trim();
	if (!rawPath) {
		throw new Error('L5_KEY_INVALID_FILE: empty key path');
	}
	const absKey = path.resolve(rawPath);
	if (hasSymlinkAncestor(absKey)) {
		throw new Error(`L5_SYMLINK_REJECTED: ${absKey}`);
	}
	let existingStat = null;
	try {
		existingStat = fs.lstatSync(absKey);
	} catch (err) {
		if (!err || err.code !== 'ENOENT') throw err;
	}
	if (existingStat) {
		validateExistingKeyStat(existingStat, absKey);
		const raw = fs.readFileSync(absKey, 'utf8').trim();
		if (!HEX_64_RE.test(raw)) {
			throw new Error(`L5_KEY_CORRUPT: ${absKey}`);
		}
		return raw.toLowerCase();
	}
	if (!createIfMissing) return null;

	const dir = path.dirname(absKey);
	if (hasSymlinkAncestor(dir)) {
		throw new Error(`L5_SYMLINK_REJECTED: ${dir}`);
	}
	fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
	const keyHex = crypto.randomBytes(32).toString('hex');
	try {
		fs.writeFileSync(absKey, `${keyHex}\n`, { encoding: 'utf8', mode: 0o600, flag: 'wx' });
	} catch (err) {
		if (err && err.code === 'EEXIST') {
			const st = fs.lstatSync(absKey);
			validateExistingKeyStat(st, absKey);
			const existing = fs.readFileSync(absKey, 'utf8').trim();
			if (!HEX_64_RE.test(existing)) {
				throw new Error(`L5_KEY_CORRUPT: ${absKey}`);
			}
			return existing.toLowerCase();
		}
		throw err;
	}
	if (process.platform !== 'win32') {
		try { fs.chmodSync(absKey, 0o600); } catch { /* ignore */ }
	}
	return keyHex;
}

// ---------------------------------------------------------------------------
// 3. Canonical HMAC-SHA256 Signing & Fail-Closed Verification
// ---------------------------------------------------------------------------

export function hasForbiddenPrototypeKey(val, seen = new Set()) {
	if (val === null || typeof val !== 'object') return false;
	if (seen.has(val)) return false;
	seen.add(val);
	if (Array.isArray(val)) {
		for (const item of val) {
			if (hasForbiddenPrototypeKey(item, seen)) return true;
		}
		return false;
	}
	for (const key of Object.getOwnPropertyNames(val)) {
		if (FORBIDDEN_PROTO_KEYS.has(key)) return true;
		if (hasForbiddenPrototypeKey(val[key], seen)) return true;
	}
	return false;
}

function canonicalizeValue(val) {
	if (val === null || typeof val !== 'object') return val;
	if (Array.isArray(val)) return val.map(canonicalizeValue);
	const sorted = Object.create(null);
	for (const k of Object.keys(val).sort()) {
		if (FORBIDDEN_PROTO_KEYS.has(k)) continue;
		if (val[k] !== undefined) sorted[k] = canonicalizeValue(val[k]);
	}
	return sorted;
}

function canonicalPayloadForHmac(row) {
	const copy = { ...row };
	delete copy.sig;
	delete copy.kid;
	delete copy._layer;
	return JSON.stringify(canonicalizeValue(copy));
}

export function signL5Card(card, keyHex, kid = L5_DEFAULT_KID) {
	if (!card || typeof card !== 'object' || Array.isArray(card)) {
		throw new Error('L5_INVALID_CARD');
	}
	if (hasForbiddenPrototypeKey(card)) {
		throw new Error('L5_FORBIDDEN_PROTOTYPE_KEY');
	}
	if (!HEX_64_RE.test(String(keyHex || ''))) {
		throw new Error('L5_INVALID_HMAC_KEY');
	}
	const clean = { ...card };
	delete clean.sig;
	delete clean.kid;
	delete clean._layer;
	const payload = canonicalPayloadForHmac(clean);
	const sig = crypto.createHmac('sha256', keyHex).update(payload, 'utf8').digest('hex');
	return { ...clean, kid, sig };
}

export function safeTimingEqual(a, b) {
	if (typeof a !== 'string' || typeof b !== 'string') return false;
	if (Buffer.byteLength(a, 'utf8') !== Buffer.byteLength(b, 'utf8')) return false;
	const bufA = Buffer.from(a, 'utf8');
	const bufB = Buffer.from(b, 'utf8');
	if (bufA.length !== bufB.length) return false;
	return crypto.timingSafeEqual(bufA, bufB);
}

export function verifyL5Card(row, keyHex) {
	if (!row || typeof row !== 'object' || Array.isArray(row)) return false;
	if (hasForbiddenPrototypeKey(row)) return false;
	if (!HEX_64_RE.test(String(keyHex || ''))) return false;
	if (typeof row.sig !== 'string' || row.sig.length === 0) return false;
	const payload = canonicalPayloadForHmac(row);
	const expected = crypto.createHmac('sha256', keyHex).update(payload, 'utf8').digest('hex');
	return safeTimingEqual(row.sig.toLowerCase(), expected.toLowerCase());
}

// ---------------------------------------------------------------------------
// 4. Hard Worker Read-Only Fence
// ---------------------------------------------------------------------------

export function assertL5WriterRole(role, { env = process.env } = {}) {
	const envWorker = detectWorkerEnvRole(env);
	if (envWorker) {
		return { ok: false, reason: 'L5_WORKER_RO_FENCE', role: envWorker, source: 'env' };
	}
	const norm = String(role || '').trim().toLowerCase();
	if (!norm || isWorkerRole(norm) || !L5_ALLOWED_WRITER_ROLES.has(norm)) {
		return { ok: false, reason: 'L5_WORKER_RO_FENCE', role: norm || 'unknown', source: 'role' };
	}
	return { ok: true, role: norm };
}

// ---------------------------------------------------------------------------
// 5. Border Scrub Gate (Fail-Closed on Write)
// ---------------------------------------------------------------------------

function scrubLocalPathText(text) {
	return String(text || '')
		.replace(WIN_DRIVE_PATH_RE, (m) => {
			const ext = path.extname(m);
			return ext ? `*${ext}` : '<local-path>';
		})
		.replace(POSIX_LOCAL_PATH_RE, (m) => {
			const lead = /^[\s"'=(]/.test(m) ? m[0] : '';
			const ext = path.extname(m);
			return `${lead}${ext ? `*${ext}` : '<local-path>'}`;
		})
		.replace(UNC_PATH_RE, '<unc-path>')
		.replace(FILE_URI_RE, '<file-uri>');
}

export function borderScrubL5Card(card, { mode = 'reject', allowPrivileged = false } = {}) {
	if (!card || typeof card !== 'object' || Array.isArray(card)) {
		return { ok: false, reason: 'L5_INVALID_CARD', violations: ['invalid_card_object'], cleanSuggestion: null };
	}

	const violations = [];
	if (hasForbiddenPrototypeKey(card)) {
		violations.push('card:forbidden_prototype_key');
	}

	if (!allowPrivileged) {
		if (Object.hasOwn(card, 'security') && card.security !== undefined && card.security !== false) {
			violations.push('security:privilege_escalation_detected');
		}
		if (Object.hasOwn(card, 'tier') && card.tier !== undefined && card.tier !== null) {
			violations.push('tier:privilege_escalation_detected');
		}
		if (Object.hasOwn(card, 'pinned') && card.pinned !== undefined && card.pinned !== false) {
			violations.push('pinned:privilege_escalation_detected');
		}
		const cls = String(card.class || '').trim().toLowerCase();
		if (cls) {
			for (const p of L5_PRIVILEGED_CLASSES) {
				if (cls === p || cls.startsWith(`${p}:`)) {
					violations.push('class:privilege_escalation_detected');
					break;
				}
			}
		}
		const layer = String(card._layer || '').trim().toUpperCase();
		if (layer && L5_PRIVILEGED_LAYERS.has(layer)) {
			violations.push('_layer:privilege_escalation_detected');
		}
		if (Array.isArray(card.tags)) {
			card.tags.forEach((t, idx) => {
				const nt = String(t || '').trim().toLowerCase();
				for (const p of L5_PRIVILEGED_TAGS) {
					if (nt === p || nt.startsWith(`${p}:`)) {
						violations.push(`tags[${idx}]:privilege_escalation_detected`);
						break;
					}
				}
			});
		}
	}

	const fieldsToCheck = [
		['id', card.id],
		['class', card.class],
		['topic', card.topic],
		['cue', card.cue],
		['do', card.do],
		['note', card.note],
	];
	if (Array.isArray(card.tags)) {
		card.tags.forEach((t, idx) => fieldsToCheck.push([`tags[${idx}]`, t]));
	}
	if (Array.isArray(card.files)) {
		card.files.forEach((f, idx) => fieldsToCheck.push([`files[${idx}]`, f]));
	}

	for (const [name, rawVal] of fieldsToCheck) {
		if (rawVal === undefined || rawVal === null) continue;
		const str = stripInvisible(String(rawVal));
		if (!str) continue;

		if (findSecretShape(str, name) || matchesSecretValue(str)) {
			violations.push(`${name}:secret_detected`);
		}
		if (EMAIL_PII_RE.test(str)) {
			violations.push(`${name}:email_pii_detected`);
		}
		if (WIN_DRIVE_PATH_RE.test(str) || UNC_PATH_RE.test(str) || POSIX_LOCAL_PATH_RE.test(str) || FILE_URI_RE.test(str)) {
			violations.push(`${name}:local_path_detected`);
		}
		if (card.globalRef !== true && VISUAL_REF_RE.test(str)) {
			violations.push(`${name}:project_visual_ref_detected`);
		}
		if (PROMPT_INJECTION_RE.test(str)) {
			violations.push(`${name}:prompt_injection_detected`);
		}
		if (HARD_REJECT_RE.test(str)) {
			violations.push(`${name}:unsafe_command_detected`);
		}
	}

	if (violations.length === 0) {
		return { ok: true, violations: [], card };
	}

	const hasHardSecretOrAttack = violations.some((v) =>
		v.includes('secret_detected')
		|| v.includes('email_pii_detected')
		|| v.includes('prompt_injection_detected')
		|| v.includes('unsafe_command_detected')
		|| v.includes('privilege_escalation_detected')
		|| v.includes('forbidden_prototype_key'));

	const cleanSuggestion = hasHardSecretOrAttack
		? null
		: {
			...card,
			...(card.topic ? { topic: scrubLocalPathText(card.topic) } : {}),
			...(card.cue ? { cue: scrubLocalPathText(card.cue) } : {}),
			...(card.do ? { do: scrubLocalPathText(card.do) } : {}),
			...(card.note ? { note: scrubLocalPathText(card.note) } : {}),
			...(Array.isArray(card.files) ? { files: card.files.map(scrubLocalPathText) } : {}),
		};

	if (mode === 'scrub' && cleanSuggestion) {
		return { ok: true, scrubbed: true, violations, card: cleanSuggestion };
	}

	return {
		ok: false,
		reason: 'L5_BORDER_SCRUB_BLOCKED',
		violations,
		cleanSuggestion,
	};
}

// ---------------------------------------------------------------------------
// 6. Read & Write L5 Global Shelf
// ---------------------------------------------------------------------------

function resolveShelfFile(paths, shelf) {
	const s = String(shelf || 'active').trim().toLowerCase();
	if (s === 'core' || s === 'l5-core') return { filePath: paths.corePath, layer: 'L5-CORE' };
	if (s === 'archive' || s === 'g-archive') return { filePath: paths.archivePath, layer: 'G-ARCHIVE' };
	return { filePath: paths.activePath, layer: 'L5' };
}

function pathExistsOrSymlink(filePath) {
	try {
		fs.lstatSync(filePath);
		return true;
	} catch {
		return false;
	}
}

function readVerifiedL5File(filePath, keyHex, defaultLayer) {
	let st;
	try {
		st = fs.lstatSync(filePath);
	} catch (err) {
		if (err && err.code === 'ENOENT') {
			return { cards: [], quarantined: [], tamperedCount: 0 };
		}
		throw err;
	}
	if (hasSymlinkAncestor(filePath) || st.isSymbolicLink()) {
		throw new Error(`L5_SYMLINK_REJECTED: ${filePath}`);
	}
	if (!st.isFile() || st.nlink > 1) {
		throw new Error(`L5_SHELF_INVALID_FILE: ${filePath}`);
	}
	if (st.size > L5_SHELF_MAX_BYTES) {
		throw new Error(`L5_SHELF_EXCEEDS_MAX_BYTES: ${filePath} (${st.size} > ${L5_SHELF_MAX_BYTES})`);
	}
	const raw = fs.readFileSync(filePath, 'utf8');
	const lines = raw.split(/\r?\n/).filter((l) => l.trim().length > 0);
	const cards = [];
	const quarantined = [];

	for (let i = 0; i < lines.length; i += 1) {
		let parsed;
		try {
			parsed = JSON.parse(lines[i]);
		} catch {
			quarantined.push({ line: i + 1, reason: 'corrupt_json' });
			continue;
		}
		if (hasForbiddenPrototypeKey(parsed)) {
			quarantined.push({ line: i + 1, id: parsed && parsed.id ? parsed.id : null, reason: 'forbidden_prototype_key' });
			continue;
		}
		if (!keyHex || !verifyL5Card(parsed, keyHex)) {
			quarantined.push({ line: i + 1, id: parsed && parsed.id ? parsed.id : null, reason: 'hmac_invalid_or_unsigned' });
			continue;
		}
		const layer = (parsed.security === true || parsed.tier === 0) ? 'L5-SAFETY' : defaultLayer;
		cards.push({ ...parsed, _layer: layer, scope: parsed.scope || 'global' });
	}

	return { cards, quarantined, tamperedCount: quarantined.length };
}

export function readL5Shelf({ l5Dir = null, env = process.env, shelf = 'active', includeCore = false } = {}) {
	const paths = resolveL5Paths({ l5Dir, env });
	const target = resolveShelfFile(paths, shelf);
	const keyHex = ensureL5HmacKey(paths.keyPath, { createIfMissing: false });

	const targets = includeCore && target.filePath !== paths.corePath
		? [{ filePath: paths.corePath, layer: 'L5-CORE' }, target]
		: [target];

	const anyFileExists = targets.some((t) => pathExistsOrSymlink(t.filePath));
	if (!anyFileExists) {
		return {
			ok: true,
			paths,
			cards: [],
			quarantined: [],
			tamperedCount: 0,
			keyPresent: Boolean(keyHex),
		};
	}

	const allCards = [];
	const allQuarantined = [];
	for (const t of targets) {
		const res = readVerifiedL5File(t.filePath, keyHex, t.layer);
		allCards.push(...res.cards);
		allQuarantined.push(...res.quarantined);
	}

	return {
		ok: Boolean(keyHex) && allQuarantined.length === 0,
		...(keyHex ? {} : { reason: 'L5_KEY_MISSING' }),
		paths,
		cards: allCards,
		quarantined: allQuarantined,
		tamperedCount: allQuarantined.length,
		keyPresent: Boolean(keyHex),
	};
}

export function writeL5Card(card, {
	role = '',
	l5Dir = null,
	env = process.env,
	shelf = 'active',
	scrubMode = 'reject',
	kid = L5_DEFAULT_KID,
} = {}) {
	// 1. Hard Worker Read-Only Fence
	const roleCheck = assertL5WriterRole(role, { env });
	if (!roleCheck.ok) {
		return { ok: false, reason: 'L5_WORKER_RO_FENCE', role: roleCheck.role };
	}

	// 2. Border Scrub Gate (Fail-Closed); only owner role may set privileged fields
	const scrub = borderScrubL5Card(card, { mode: scrubMode, allowPrivileged: roleCheck.role === 'owner' });
	if (!scrub.ok) {
		return {
			ok: false,
			reason: scrub.reason,
			violations: scrub.violations,
			cleanSuggestion: scrub.cleanSuggestion,
		};
	}

	// 3. Out-of-repo HMAC key + sign + atomic append
	const paths = resolveL5Paths({ l5Dir, env });
	const target = resolveShelfFile(paths, shelf);
	if (hasSymlinkAncestor(paths.rootDir) || hasSymlinkAncestor(target.filePath)) {
		return { ok: false, reason: 'L5_SYMLINK_REJECTED' };
	}
	const keyHex = ensureL5HmacKey(paths.keyPath, { createIfMissing: true });
	const candidate = {
		...scrub.card,
		id: String(scrub.card.id || `l5-${Date.now()}`).trim(),
		scope: 'global',
		recordedAt: scrub.card.recordedAt || new Date().toISOString(),
	};
	const signed = signL5Card(candidate, keyHex, kid);
	const line = JSON.stringify(signed);
	if (Buffer.byteLength(line, 'utf8') > L5_CARD_MAX_BYTES) {
		return { ok: false, reason: 'L5_CARD_EXCEEDS_MAX_BYTES', bytes: Buffer.byteLength(line, 'utf8'), maxBytes: L5_CARD_MAX_BYTES };
	}
	if (!verifyL5Card(signed, keyHex)) {
		return { ok: false, reason: 'L5_SIGN_SELF_CHECK_FAILED' };
	}

	fs.mkdirSync(path.dirname(target.filePath), { recursive: true, mode: 0o700 });
	const existing = fs.existsSync(target.filePath) ? fs.readFileSync(target.filePath, 'utf8') : '';
	const prefix = existing ? (existing.endsWith('\n') ? existing : `${existing}\n`) : '';
	writeTextAtomic(target.filePath, `${prefix}${line}\n`);

	return {
		ok: true,
		role: roleCheck.role,
		shelf: target.layer,
		path: target.filePath,
		keyPath: paths.keyPath,
		card: { ...signed, _layer: (signed.security === true || signed.tier === 0) ? 'L5-SAFETY' : target.layer },
	};
}

// ---------------------------------------------------------------------------
// 7. 3-Way Same-Card Conflict Preservation
// ---------------------------------------------------------------------------

function cardContentDigest(card) {
	if (!card || typeof card !== 'object') return '';
	return crypto.createHash('sha256').update(canonicalPayloadForHmac(card), 'utf8').digest('hex');
}

export function mergeL5ShelvesThreeWay({
	baseCards = [],
	localCards = [],
	remoteCards = [],
	keyHex = null,
	kid = L5_DEFAULT_KID,
	nowIso = new Date().toISOString(),
} = {}) {
	const baseMap = new Map((Array.isArray(baseCards) ? baseCards : []).filter((c) => c && c.id).map((c) => [c.id, c]));
	const localMap = new Map((Array.isArray(localCards) ? localCards : []).filter((c) => c && c.id).map((c) => [c.id, c]));
	const remoteMap = new Map((Array.isArray(remoteCards) ? remoteCards : []).filter((c) => c && c.id).map((c) => [c.id, c]));
	const allIds = new Set([...baseMap.keys(), ...localMap.keys(), ...remoteMap.keys()]);

	const maybeSign = (c) => {
		if (!keyHex || !HEX_64_RE.test(String(keyHex))) return c;
		return signL5Card(c, keyHex, kid);
	};

	const merged = [];
	const conflicts = [];
	let keptLocalCount = 0;
	let keptRemoteCount = 0;

	for (const id of allIds) {
		const base = baseMap.get(id) || null;
		const local = localMap.get(id) || null;
		const remote = remoteMap.get(id) || null;

		if (local && !remote) {
			if (!base || cardContentDigest(local) !== cardContentDigest(base)) {
				merged.push(maybeSign(local));
				keptLocalCount += 1;
			}
			continue;
		}
		if (!local && remote) {
			if (!base || cardContentDigest(remote) !== cardContentDigest(base)) {
				merged.push(maybeSign(remote));
				keptRemoteCount += 1;
			}
			continue;
		}
		if (!local && !remote) continue;

		const localHash = cardContentDigest(local);
		const remoteHash = cardContentDigest(remote);
		if (localHash === remoteHash) {
			merged.push(maybeSign(local));
			keptLocalCount += 1;
			continue;
		}

		const baseHash = base ? cardContentDigest(base) : null;
		if (base && localHash === baseHash) {
			merged.push(maybeSign(remote));
			keptRemoteCount += 1;
			continue;
		}
		if (base && remoteHash === baseHash) {
			merged.push(maybeSign(local));
			keptLocalCount += 1;
			continue;
		}

		// Same-card offline collision: preserve local + write signed <id>__conflict_remote with merge-conflict tag
		merged.push(maybeSign(local));
		keptLocalCount += 1;

		const conflictId = `${id}__conflict_remote`;
		const mergedTags = Array.from(new Set([
			...(Array.isArray(remote.tags) ? remote.tags : []),
			'merge-conflict',
		]));
		const conflictRemote = {
			...remote,
			id: conflictId,
			scope: remote.scope || 'global',
			tags: mergedTags,
			conflictOf: id,
			conflictAt: nowIso,
		};
		delete conflictRemote.sig;
		delete conflictRemote.kid;
		delete conflictRemote._layer;

		merged.push(maybeSign(conflictRemote));
		keptRemoteCount += 1;
		conflicts.push({
			id,
			conflictId,
			keptLocal: true,
			keptRemote: true,
		});
	}

	return {
		ok: true,
		cards: merged,
		conflicts,
		conflictCount: conflicts.length,
		keptLocalCount,
		keptRemoteCount,
	};
}

export function applyL5ThreeWayMerge({
	l5Dir = null,
	env = process.env,
	shelf = 'active',
	role = '',
	baseCards = [],
	remoteCards = [],
	kid = L5_DEFAULT_KID,
	nowIso = new Date().toISOString(),
} = {}) {
	const roleCheck = assertL5WriterRole(role, { env });
	if (!roleCheck.ok) {
		return { ok: false, reason: 'L5_WORKER_RO_FENCE', role: roleCheck.role };
	}

	const paths = resolveL5Paths({ l5Dir, env });
	const target = resolveShelfFile(paths, shelf);
	if (hasSymlinkAncestor(paths.rootDir) || hasSymlinkAncestor(target.filePath)) {
		return { ok: false, reason: 'L5_SYMLINK_REJECTED' };
	}
	const keyHex = ensureL5HmacKey(paths.keyPath, { createIfMissing: true });
	const localRes = readL5Shelf({ l5Dir, env, shelf });
	if (!localRes.ok && localRes.tamperedCount > 0) {
		return { ok: false, reason: 'L5_LOCAL_SHELF_TAMPERED', tamperedCount: localRes.tamperedCount };
	}

	// Border-scrub every incoming remote card before merging (0 B secret leak, no privilege escalation)
	const cleanRemote = [];
	const rejectedRemote = [];
	for (const rc of (Array.isArray(remoteCards) ? remoteCards : [])) {
		const scrub = borderScrubL5Card(rc, { mode: 'reject', allowPrivileged: false });
		if (!scrub.ok) {
			rejectedRemote.push({ id: rc && rc.id ? rc.id : null, reason: scrub.reason, violations: scrub.violations });
			continue;
		}
		cleanRemote.push(scrub.card);
	}

	const mergeRes = mergeL5ShelvesThreeWay({
		baseCards,
		localCards: localRes.cards,
		remoteCards: cleanRemote,
		keyHex,
		kid,
		nowIso,
	});

	fs.mkdirSync(path.dirname(target.filePath), { recursive: true, mode: 0o700 });
	const body = mergeRes.cards.length > 0
		? `${mergeRes.cards.map((c) => JSON.stringify(c)).join('\n')}\n`
		: '';
	writeTextAtomic(target.filePath, body);

	return {
		ok: true,
		path: target.filePath,
		cards: mergeRes.cards,
		conflicts: mergeRes.conflicts,
		conflictCount: mergeRes.conflictCount,
		rejectedRemote,
	};
}
