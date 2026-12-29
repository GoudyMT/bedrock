#!/usr/bin/env node
// Intake #226-C1 (DRIFT-EMIT): Pure-Node deterministic rootId generator and ledger emitter for
// docs/ledger/findings.jsonl and docs/ledger/asks.jsonl. Zero dependencies; printable ASCII;
// fail-closed symlink/hardlink & secret guards; open category auto-grouping; idempotent emission.
//   node user/kit-tools/drift-emit.mjs sync [--root <repo>] [--build <ver>] [--evref <id>] [--json]
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { LEDGER_FILES, ROW_MAX_BYTES, appendLedgerRow, readLedger, rollupLedger, validateLedgerRow } from './ledger.mjs';

const SLUG_RE = /^[a-z][a-z0-9-]{1,31}$/;
const ROOT_ID_RE = /^DR-[a-z][a-z0-9-]{1,31}-[0-9a-f]{12}$/;
const SEMVER_RE = /^\d+\.\d+\.\d+(?:-[A-Za-z0-9.-]+)?$/;
const DATE_ONLY_RE = /^\d{4}-\d{2}-\d{2}$/;
const ISO_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2})$/;
const HOST_PATH_RE = /(?:(?<![A-Za-z0-9_])[A-Za-z]:[\\/][^\s"'(),;]+|\\\\[^\s\\]+\\[^\s"'(),;]+|(?<![A-Za-z0-9_])\/(?:home|Users|root|tmp|var\/folders|mnt\/[a-z])\/[^\s"'(),;]+)/g;
const SECRET_PATTERNS = [
	/sk-(?:ant-|proj-|svcacct-)?[A-Za-z0-9_-]{20,}/g,
	/\bgh[pousr]_[A-Za-z0-9]{30,}/g,
	/\bgithub_pat_[A-Za-z0-9_]{50,}/g,
	/\b[rs]k_(?:live|test)_[A-Za-z0-9]{16,}/g,
	/\bxox[abposr]-[A-Za-z0-9-]{20,}/g,
	/\bAIza[A-Za-z0-9_-]{35}/g,
	/\bAKIA[0-9A-Z]{16}\b/g,
	/\bnpm_[A-Za-z0-9]{36}\b/g,
	/-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*/g,
	/\beyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]*/g,
];

// High-signal domain patterns for open category classification. Unknown classes fall back to
// guardTarget basename slug so brand-new drift families auto-group with zero hardcoding.
const CATEGORY_RULES = [
	['gate-ceiling', /\b(?:timeout-minutes|gate line|gate:|cap line|floor line|owner-yes|grant ttl)\b/i],
	['hook-parity', /\b(?:hook|agy|adapter|parity|pre-push|pre-commit|workflow-guard)\b/i],
	['symlink-guard', /\b(?:symlink|junction|reparse|realpath|lstat|nlink|hardlink)\b/i],
	['memory-guard', /\b(?:tombstone|memory-core|memory-kill|shelf|curator|canary)\b/i],
	['recall-gate', /\b(?:recall|preflight|behave|graded|ruler|second-sweep)\b/i],
	['ci-timeout', /\b(?:timeout|timed out|flaky|flake|settle|ci-wait)\b/i],
	['test-pin', /\b(?:test-pin|test pin|planted|why-rule|test-check|test-integrity)\b/i],
	['secret-scan', /\b(?:secret|token|credential|redact|scrub|hmac)\b/i],
	['schema-drift', /\b(?:schema|ledger|contract|closeout|build-record|semver)\b/i],
	['budget-cap', /\b(?:budget|tier-budget|eta|cap|ceiling|spend|tokens)\b/i],
];

// Structured rule/error tokens that stay stable even when sweep vs closeout prose is paraphrased.
const RULE_KEY_PATTERNS = [
	/\b(rule:[a-z0-9-]+)\b/i,
	/\b(gate:[^\s:]+(?::[^\s]+)?)/i,
	/\b(timeout-minutes)\b/i,
	/\b(ERR_[A-Z0-9_]+|EACCES|ENOENT|ELOOP|EPERM)\b/,
	/\b(EVT-\d+|K\d{2,4}|NG\s*#?\d+)\b/i,
	/\b([A-Z][A-Z0-9]*_[A-Z0-9_]{2,})\b/,
];

const FS_SECURITY_ERR_RE = /symlink|symbolic link|ELOOP|junction|hardlink|nlink|plain directory|non-file|escapes|dev\/ino/i;
const sha256 = (text) => crypto.createHash('sha256').update(String(text)).digest('hex');

export function askIdForGrant(build, grantId) {
	const safeBuild = sanitizeAscii(build || '', 32);
	return `A-${safeBuild}-${sha256(String(grantId)).slice(0, 8)}`;
}

export function sanitizeAscii(text, maxLen = 180) {
	let s = String(text ?? '')
		.replace(/[\r\n\t]+/g, ' ')
		.replace(HOST_PATH_RE, '<path>')
		.replace(/[^\x20-\x7e]/g, ' ')
		.replace(/\s+/g, ' ')
		.trim();
	for (const re of SECRET_PATTERNS) s = s.replace(re, '<redacted>');
	return maxLen > 0 && s.length > maxLen ? s.slice(0, maxLen).trimEnd() : s;
}

export function hasSecretShape(text) {
	const s = String(text ?? '');
	return SECRET_PATTERNS.some((re) => {
		re.lastIndex = 0;
		return re.test(s);
	});
}

export function isFsSecurityError(err) {
	if (err && err.code === 'ELOOP') return true;
	return FS_SECURITY_ERR_RE.test(String(err && err.message ? err.message : err));
}

export function readRepoVersion(root) {
	try {
		const v = fs.readFileSync(path.join(root, 'VERSION'), 'utf8').trim();
		return SEMVER_RE.test(v) ? v : '';
	} catch {
		return '';
	}
}

/**
 * Normalizes a guard target (repo-relative path or tool:<name>) into canonical printable ASCII.
 * Strips host paths, line/col suffixes, backslashes, and leading ./; returns '-' when none.
 */
export function normalizeGuardTarget(raw) {
	const s = String(raw ?? '').trim();
	if (!s || s === '-') return '-';
	if (/^[A-Za-z]:[\\/]|^\\\\|^\/(?:home|Users|root|tmp|var\/folders|mnt\/[a-z])\//i.test(s)) return '-';
	const cleaned = s
		.replace(/\\/g, '/')
		.replace(/:\d+(?:[:-]\d+)?$/, '')
		.replace(/^(\.\/)+/, '');
	if (cleaned.startsWith('/') || cleaned.split('/').includes('..')) return '-';
	const norm = path.posix.normalize(cleaned).toLowerCase();
	if (!norm || norm === '.' || norm === '..' || norm.startsWith('../')) return '-';
	return sanitizeAscii(norm, 96) || '-';
}

export function extractFirstRepoFile(text) {
	const m = /(?:^|[\s"'\x60(,;])((?:user|project|scripts|tests|docs|rules|\.github)\/[A-Za-z0-9._/-]+\.[A-Za-z0-9]+)\b/.exec(String(text ?? ''));
	return m ? normalizeGuardTarget(m[1]) : '-';
}

/**
 * Shared guardTarget extractor used by both lanes.mjs and closeout.mjs sync so both emitters
 * resolve the same repo-relative target regardless of whether it came from f.where or f.text/f.claim.
 */
export function extractGuardTarget(rawWhere, fallbackText = '') {
	const direct = normalizeGuardTarget(rawWhere);
	if (direct !== '-') return direct;
	return extractFirstRepoFile(fallbackText);
}

/**
 * Extracts a structured rule/token key (e.g. rule:<id>, timeout-minutes, ERR_*, K392, BANNED_SEAT_RE)
 * when present, so rootId stays stable even when sweep vs closeout prose is paraphrased.
 */
export function extractRuleKey(text) {
	const s = sanitizeAscii(text, 240);
	for (const re of RULE_KEY_PATTERNS) {
		const m = re.exec(s);
		if (m && m[1]) return m[1].toLowerCase().replace(/\s+/g, '');
	}
	return '';
}

function toSlug(raw) {
	const s = String(raw ?? '')
		.toLowerCase()
		.replace(/[^a-z0-9]+/g, '-')
		.replace(/^-+|-+$/g, '')
		.slice(0, 32)
		.replace(/-+$/, '');
	return SLUG_RE.test(s) ? s : '';
}

/**
 * Open-category classifier: respects explicit valid category slug, matches high-signal domain
 * patterns, or auto-derives a slug from guardTarget basename so new drift classes auto-group.
 */
export function classifyDriftCategory(text, { category, guardTarget, cause } = {}) {
	const explicit = toSlug(category);
	if (explicit) return explicit;
	const hay = `${String(text ?? '')} ${String(guardTarget ?? '')} ${String(cause ?? '')}`;
	for (const [slug, re] of CATEGORY_RULES) {
		if (re.test(hay)) return slug;
	}
	const target = normalizeGuardTarget(guardTarget);
	if (target && target !== '-') {
		const base = path.posix.basename(target).replace(/\.(?:mjs|cjs|js|json|jsonl|yml|yaml|md|sh|ps1)$/i, '');
		const fromBase = toSlug(base);
		if (fromBase) return fromBase;
	}
	const fromCause = toSlug(cause);
	return fromCause || 'general';
}

/**
 * Strips only volatile tokens (40-hex SHAs, mixed-digit 7-12 hex short SHAs, semver, ISO timestamps,
 * :line:col suffixes, and contextual run/attempt/round/pr/issue/finding/line/col numbers) while
 * preserving meaningful numbers (HTTP 403/500, 512B caps) and plain English hex-letter words.
 */
export function normalizeFaultSignature(text) {
	return sanitizeAscii(text, 240)
		.toLowerCase()
		.replace(/\b[0-9a-f]{40}\b/g, '<sha>')
		.replace(/\b(?=[0-9a-f]*\d)(?=[0-9a-f]*[a-f])[0-9a-f]{7,12}\b/g, '<sha>')
		.replace(/\bv?\d+\.\d+\.\d+(?:-[a-z0-9.-]+)?\b/g, '<ver>')
		.replace(/\b\d{4}-\d{2}-\d{2}t\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:z|[+-]\d{2}:?\d{2})\b/g, '<ts>')
		.replace(/:\d+(?:[:-]\d+)?\b/g, '')
		.replace(/\b(?:run|attempt|round|pr|issue|finding|line|col)\s*#?\d+\b/g, '<n>')
		.replace(/\b[fr]-?\d+(?:\.\d+)?\b/g, '<id>')
		.replace(/[^a-z0-9<>/._ -]+/g, ' ')
		.replace(/\s+/g, ' ')
		.trim()
		.slice(0, 120);
}

function categorySourceFor(normTarget, normRule, signature) {
	if (normTarget !== '-' && normRule) {
		return `${normRule} ${normTarget}`;
	}
	return signature;
}

/**
 * Deterministic rootId generator (Req #3). Pure-Node owner of rootId normalization across all
 * emitters. Uses structured key (stage|category|guardTarget|ruleKey) when a repo guardTarget and
 * structured ruleKey are present so paraphrased sweep/closeout/CI wording matches identically;
 * falls back to normalized signature otherwise.
 */
export function computeRootId({ stage = 'build', category, guardTarget = '-', ruleKey = '', signature = '' } = {}) {
	const normStage = toSlug(stage) || 'build';
	const normTarget = normalizeGuardTarget(guardTarget);
	const normRule = sanitizeAscii(ruleKey || extractRuleKey(signature), 64).toLowerCase();
	const catSource = categorySourceFor(normTarget, normRule, signature);
	const normCat = classifyDriftCategory(catSource, { category, guardTarget: normTarget });
	const keyPart = normTarget !== '-' && normRule
		? `rule:${normRule}`
		: (normalizeFaultSignature(signature) || normTarget);
	const hash = sha256(`${normStage}|${normCat}|${normTarget}|${keyPart}`).slice(0, 12);
	return `DR-${normCat}-${hash}`;
}

export function normalizeRootId(raw, fallbackOpts) {
	const s = sanitizeAscii(raw, 64);
	if (ROOT_ID_RE.test(s)) return s;
	return computeRootId(fallbackOpts);
}

/**
 * Shared sweep finding adapter used by both lanes.mjs --emit-ledger and closeout.mjs sync so both
 * derive guardTarget, category, ruleKey, and rootId from the exact same logic.
 */
export function buildSweepFindingInput(f, { build, evRef, ts, verdict = 'confirmed' } = {}) {
	const text = String(f?.claim || f?.text || f?.where || f?.id || '');
	const guardTarget = extractGuardTarget(f?.where, text);
	const ruleKey = extractRuleKey(`${f?.rule || ''} ${f?.key || ''} ${text}`);
	const severity = ['critical', 'high', 'medium', 'low'].includes(f?.severity) ? f.severity : 'medium';
	const ref = evRef || (build ? `build-${build}` : 'sweep');
	return {
		id: f?.id || undefined,
		build,
		...(ts ? { ts } : {}),
		evRef: ref,
		stage: 'sweep',
		severity,
		verdict,
		guardTarget,
		ruleKey,
		signature: text || guardTarget,
	};
}

function hasSymlinkAncestor(targetPath, stopDir) {
	let cur = path.resolve(targetPath);
	const stop = stopDir ? path.resolve(stopDir) : null;
	for (;;) {
		try {
			const st = fs.lstatSync(cur);
			if (st.isSymbolicLink()) return true;
		} catch (e) {
			if (e.code !== 'ENOENT' && e.code !== 'ENOTDIR') return true;
		}
		if (stop && cur.toLowerCase() === stop.toLowerCase()) return false;
		const parent = path.dirname(cur);
		if (parent === cur) return false;
		cur = parent;
	}
}

function verifyExistingFileSafe(file, ledgerDir, name) {
	const lstat = fs.lstatSync(file, { throwIfNoEntry: false });
	if (!lstat) return;
	if (lstat.isSymbolicLink() || !lstat.isFile()) {
		throw new Error(`drift-emit: ${name} is a symlink or non-file`);
	}
	if (typeof lstat.nlink === 'number' && lstat.nlink !== 1) {
		throw new Error(`drift-emit: ${name} is a hardlink (nlink=${lstat.nlink})`);
	}
	const flags = fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0);
	let fd;
	try {
		fd = fs.openSync(file, flags);
		const fst = fs.fstatSync(fd);
		if (!fst.isFile() || (typeof fst.nlink === 'number' && fst.nlink !== 1)) {
			throw new Error(`drift-emit: ${name} failed fstat hardlink/file check`);
		}
		if (fst.dev !== lstat.dev || fst.ino !== lstat.ino) {
			throw new Error(`drift-emit: ${name} changed dev/ino during verification`);
		}
	} finally {
		if (fd !== undefined) fs.closeSync(fd);
	}
	const realDir = fs.realpathSync.native(ledgerDir);
	const realFile = fs.realpathSync.native(file);
	const rel = path.relative(realDir, realFile);
	if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) {
		throw new Error(`drift-emit: ${name} escapes docs/ledger`);
	}
}

function resolveLedgerTarget(root, kind, { requireLedgerDir = true } = {}) {
	if (!Object.hasOwn(LEDGER_FILES, kind)) throw new Error(`drift-emit: unknown ledger kind ${kind}`);
	const absRoot = path.resolve(root);
	const ledgerDir = path.join(absRoot, 'docs', 'ledger');
	const file = path.join(ledgerDir, LEDGER_FILES[kind]);
	if (hasSymlinkAncestor(ledgerDir, absRoot)) {
		throw new Error('drift-emit: docs/ledger traverses a symlink or junction');
	}
	let dirSt;
	try {
		dirSt = fs.lstatSync(ledgerDir);
	} catch (e) {
		if (e.code === 'ENOENT' && requireLedgerDir) return null;
		if (e.code === 'ENOENT') {
			fs.mkdirSync(ledgerDir, { recursive: true });
			dirSt = fs.lstatSync(ledgerDir);
		} else {
			throw e;
		}
	}
	if (dirSt.isSymbolicLink() || !dirSt.isDirectory()) {
		throw new Error('drift-emit: docs/ledger is not a plain directory');
	}
	verifyExistingFileSafe(file, ledgerDir, LEDGER_FILES[kind]);
	return file;
}

function verifyRollupSiblingsSafe(root, file, kind) {
	const ledgerDir = path.dirname(file);
	const archiveDir = path.join(ledgerDir, 'archive');
	if (hasSymlinkAncestor(archiveDir, path.resolve(root))) {
		throw new Error('drift-emit: docs/ledger/archive traverses a symlink or junction');
	}
	const archiveSt = fs.lstatSync(archiveDir, { throwIfNoEntry: false });
	if (archiveSt && (archiveSt.isSymbolicLink() || !archiveSt.isDirectory())) {
		throw new Error('drift-emit: docs/ledger/archive is not a plain directory');
	}
	const name = LEDGER_FILES[kind];
	const gz = path.join(archiveDir, `${name}.gz`);
	verifyExistingFileSafe(`${file}.tmp`, ledgerDir, `${name}.tmp`);
	verifyExistingFileSafe(`${file}.archive.json`, ledgerDir, `${name}.archive.json`);
	verifyExistingFileSafe(`${file}.archive.json.tmp`, ledgerDir, `${name}.archive.json.tmp`);
	verifyExistingFileSafe(gz, ledgerDir, `archive/${name}.gz`);
	verifyExistingFileSafe(`${gz}.tmp`, ledgerDir, `archive/${name}.gz.tmp`);
	return archiveDir;
}

/**
 * Pre-write safety check exported for callers (like ci-fix.mjs and lanes.mjs) that must refuse
 * symlinks, junctions, or hardlinks on ledgers and archive siblings BEFORE mutating build records.
 */
export function assertLedgerSafe(root, kind, opts = {}) {
	const file = resolveLedgerTarget(root, kind, opts);
	if (file !== null) verifyRollupSiblingsSafe(root, file, kind);
	return file;
}

function fitRowBudget(row, trimOrder) {
	const out = { ...row };
	while (Buffer.byteLength(JSON.stringify(out)) > ROW_MAX_BYTES) {
		let shrunk = false;
		for (const key of trimOrder) {
			if (typeof out[key] === 'string' && out[key].length > 24) {
				const over = Buffer.byteLength(JSON.stringify(out)) - ROW_MAX_BYTES;
				out[key] = out[key].slice(0, Math.max(24, out[key].length - over)).trimEnd();
				shrunk = true;
				break;
			}
		}
		if (!shrunk) break;
	}
	return out;
}

export function buildFindingRow({
	id,
	build,
	ts = new Date().toISOString(),
	evRef = 'auto-emit',
	stage = 'build',
	severity = 'medium',
	verdict = 'confirmed',
	guardTarget = '-',
	category,
	ruleKey = '',
	signature = '',
	rootId,
	count = 1,
}) {
	const normTarget = normalizeGuardTarget(guardTarget);
	const normRule = sanitizeAscii(ruleKey || extractRuleKey(signature), 64).toLowerCase();
	const normCat = classifyDriftCategory(categorySourceFor(normTarget, normRule, signature), { category, guardTarget: normTarget });
	const normRootId = normalizeRootId(rootId, { stage, category: normCat, guardTarget: normTarget, ruleKey: normRule, signature });
	const safeId = sanitizeAscii(id || `F-${normRootId.slice(-8)}`, 40) || `F-${normRootId.slice(-8)}`;
	const safeBuild = sanitizeAscii(build || '', 32);
	if (!safeBuild) throw new Error('drift-emit: build version is required');
	const safeEvRef = sanitizeAscii(evRef || 'auto-emit', 40) || 'auto-emit';
	const row = fitRowBudget({
		id: safeId,
		build: safeBuild,
		ts,
		evRef: safeEvRef,
		stage,
		severity,
		verdict,
		rootId: normRootId,
		count: Number.isInteger(count) && count >= 1 ? count : 1,
		category: normCat,
		guardTarget: normTarget,
	}, ['guardTarget', 'evRef', 'id']);
	const v = validateLedgerRow('findings', row);
	if (!v.ok) throw new Error(`drift-emit: invalid finding row: ${v.errors.join('; ')}`);
	return row;
}

export function buildAskRow({
	id,
	build,
	ts = new Date().toISOString(),
	evRef = 'auto-emit',
	kind = 'ruling',
	askText,
	askSha256,
	rootCause,
	guardTarget = '-',
	category,
	ruleKey = '',
	rootId,
	count = 1,
}) {
	if (hasSecretShape(rootCause)) throw new Error('drift-emit: rootCause holds a secret shape');
	const sha = typeof askSha256 === 'string' && /^[0-9a-f]{64}$/i.test(askSha256)
		? askSha256.toLowerCase()
		: sha256(String(askText ?? 'owner-ask'));
	const normTarget = normalizeGuardTarget(guardTarget);
	let safeCause = sanitizeAscii(rootCause, 160);
	if (safeCause.length < 20) {
		safeCause = sanitizeAscii(`${safeCause} (guard target: ${normTarget})`, 160);
	}
	if (safeCause.length < 20) {
		safeCause = 'owner ruling recorded for guarded build change';
	}
	if (sha256(safeCause) === sha) {
		safeCause = sanitizeAscii(`root cause: ${safeCause}`, 160);
	}
	const normCat = classifyDriftCategory(safeCause, { category, guardTarget: normTarget });
	const normRootId = normalizeRootId(rootId, { stage: 'gate', category: normCat, guardTarget: normTarget, ruleKey, signature: safeCause });
	const safeId = sanitizeAscii(id || `A-${sha.slice(0, 8)}`, 40) || `A-${sha.slice(0, 8)}`;
	const safeBuild = sanitizeAscii(build || '', 32);
	if (!safeBuild) throw new Error('drift-emit: build version is required');
	const safeEvRef = sanitizeAscii(evRef || 'auto-emit', 40) || 'auto-emit';
	const row = fitRowBudget({
		id: safeId,
		build: safeBuild,
		ts,
		evRef: safeEvRef,
		kind: sanitizeAscii(kind, 24) || 'ruling',
		askSha256: sha,
		rootCause: safeCause,
		guardTarget: normTarget,
		rootId: normRootId,
		category: normCat,
		count: Number.isInteger(count) && count >= 1 ? count : 1,
	}, ['rootCause', 'guardTarget', 'evRef', 'id']);
	const v = validateLedgerRow('asks', row);
	if (!v.ok) throw new Error(`drift-emit: invalid ask row: ${v.errors.join('; ')}`);
	return row;
}

function readLedgerCaps(root) {
	let maxBytes = 65536;
	let keepRecent = 10;
	try {
		const cfg = JSON.parse(fs.readFileSync(path.join(path.resolve(root), 'kit.config.json'), 'utf8'));
		if (Number.isInteger(cfg?.caps?.ledgerMaxBytes) && cfg.caps.ledgerMaxBytes > 0) maxBytes = cfg.caps.ledgerMaxBytes;
		if (Number.isInteger(cfg?.caps?.ledgerKeepRecent) && cfg.caps.ledgerKeepRecent >= 0) keepRecent = cfg.caps.ledgerKeepRecent;
	} catch { /* defaults */ }
	return { maxBytes, keepRecent };
}

function ensureLedgerCap(root, file, kind, row) {
	const { maxBytes, keepRecent } = readLedgerCaps(root);
	const rowBytes = Buffer.byteLength(`${JSON.stringify(row)}\n`);
	let curSize = 0;
	let needsLeadingLf = 0;
	try {
		const st = fs.statSync(file);
		curSize = st.size;
		if (curSize > 0) {
			const buf = Buffer.alloc(1);
			const fd = fs.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0));
			try { fs.readSync(fd, buf, 0, 1, curSize - 1); } finally { fs.closeSync(fd); }
			if (buf[0] !== 10) needsLeadingLf = 1;
		}
	} catch (e) {
		if (e.code !== 'ENOENT') throw e;
	}
	if (curSize + needsLeadingLf + rowBytes <= maxBytes) return { rolledUp: false };
	if (curSize === 0) {
		throw new Error(`drift-emit: ${LEDGER_FILES[kind]} row (${rowBytes} B) exceeds caps.ledgerMaxBytes (${maxBytes})`);
	}
	const archiveDir = verifyRollupSiblingsSafe(root, file, kind);
	rollupLedger({ file, kind, archiveDir, keepRecent, openEvRefs: [row.evRef] });
	const afterSize = fs.statSync(file).size;
	if (afterSize + rowBytes > maxBytes) {
		throw new Error(`drift-emit: ${LEDGER_FILES[kind]} would exceed caps.ledgerMaxBytes (${maxBytes}) after rollup`);
	}
	return { rolledUp: true };
}

export function emitFindingRow(root, input, opts = {}) {
	const file = resolveLedgerTarget(root, 'findings', opts);
	if (file === null) return { emitted: false, skipped: 'no-ledger-dir', row: null };
	const row = buildFindingRow(input);
	if (fs.existsSync(file)) {
		const existing = readLedger(file, 'findings');
		if (!existing.ok) throw new Error(`drift-emit: findings.jsonl is corrupt: ${existing.errors[0]}`);
		const dup = existing.rows.find((r) => (
			r.build === row.build
			&& r.stage === row.stage
			&& (r.rootId === row.rootId || (input.id && r.id === row.id))
			&& !(r.verdict === 'confirmed' && row.verdict === 'fixed')
		));
		if (dup) return { emitted: false, duplicate: true, row: dup };
	}
	ensureLedgerCap(root, file, 'findings', row);
	verifyExistingFileSafe(file, path.dirname(file), LEDGER_FILES.findings);
	appendLedgerRow(file, 'findings', row);
	return { emitted: true, duplicate: false, row };
}

export function emitAskRow(root, input, opts = {}) {
	const file = resolveLedgerTarget(root, 'asks', opts);
	if (file === null) return { emitted: false, skipped: 'no-ledger-dir', row: null };
	const row = buildAskRow(input);
	if (fs.existsSync(file)) {
		const existing = readLedger(file, 'asks');
		if (!existing.ok) throw new Error(`drift-emit: asks.jsonl is corrupt: ${existing.errors[0]}`);
		const hasExplicitId = Boolean(input && typeof input.id === 'string' && input.id.trim());
		const dup = existing.rows.find((r) => {
			if (r.build !== row.build) return false;
			if (r.id === row.id) return true;
			return !hasExplicitId && r.askSha256 === row.askSha256;
		});
		if (dup) return { emitted: false, duplicate: true, row: dup };
	}
	ensureLedgerCap(root, file, 'asks', row);
	verifyExistingFileSafe(file, path.dirname(file), LEDGER_FILES.asks);
	appendLedgerRow(file, 'asks', row);
	return { emitted: true, duplicate: false, row };
}

export function isValidSemver(ver) {
	return typeof ver === 'string' && SEMVER_RE.test(ver) && !ver.includes('..') && !ver.includes('/') && !ver.includes('\\');
}

function readBuildInputSafe(root, filename) {
	const absRoot = path.resolve(root);
	const buildsDir = path.join(absRoot, 'docs', 'builds');
	if (hasSymlinkAncestor(buildsDir, absRoot)) {
		throw new Error('drift-emit: docs/builds traverses a symlink or junction');
	}
	const dirSt = fs.lstatSync(buildsDir, { throwIfNoEntry: false });
	if (!dirSt) return null;
	if (dirSt.isSymbolicLink() || !dirSt.isDirectory()) {
		throw new Error('drift-emit: docs/builds is not a plain directory');
	}
	const file = path.join(buildsDir, filename);
	const lstat = fs.lstatSync(file, { throwIfNoEntry: false });
	if (!lstat) return null;
	if (lstat.isSymbolicLink() || !lstat.isFile()) {
		throw new Error(`drift-emit: ${filename} is a symlink or non-file`);
	}
	const realDir = fs.realpathSync.native(buildsDir);
	const realFile = fs.realpathSync.native(file);
	const rel = path.relative(realDir, realFile);
	if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) {
		throw new Error(`drift-emit: ${filename} escapes docs/builds`);
	}
	const flags = fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0);
	let fd;
	try {
		fd = fs.openSync(file, flags);
		const fst = fs.fstatSync(fd);
		if (!fst.isFile() || fst.dev !== lstat.dev || fst.ino !== lstat.ino) {
			throw new Error(`drift-emit: ${filename} changed dev/ino during read`);
		}
		const text = fs.readFileSync(fd, 'utf8');
		return { text, mtimeIso: fst.mtime.toISOString() };
	} finally {
		if (fd !== undefined) fs.closeSync(fd);
	}
}

function resolveBuildMeta(root, ver, explicitTs, closeoutRead, cifixRead) {
	const buildRead = readBuildInputSafe(root, `${ver}.json`);
	let rec = null;
	if (buildRead) {
		try { rec = JSON.parse(buildRead.text); } catch { rec = null; }
	}
	const fixedIds = new Set();
	if (rec && rec.sweep && Array.isArray(rec.sweep.fixes)) {
		for (const fx of rec.sweep.fixes) {
			const id = fx && (fx.finding || fx.id);
			if (typeof id === 'string' && id) fixedIds.add(id);
		}
	}
	let ts = explicitTs;
	if (!ts && rec && typeof rec.date === 'string') {
		const d = rec.date.trim();
		if (ISO_RE.test(d)) ts = d;
		else if (DATE_ONLY_RE.test(d)) ts = `${d}T00:00:00.000Z`;
	}
	if (!ts) {
		if (closeoutRead && closeoutRead.mtimeIso) ts = closeoutRead.mtimeIso;
		else if (cifixRead && cifixRead.mtimeIso) ts = cifixRead.mtimeIso;
	}
	return { ts: ts || new Date().toISOString(), fixedIds };
}

function tsFromRecord(rec, fallbackTs) {
	const at = rec && rec.proof && rec.proof.at;
	if (typeof at === 'number' && Number.isFinite(at) && at > 0) {
		const iso = new Date(at).toISOString();
		if (ISO_RE.test(iso)) return iso;
	}
	if (typeof at === 'string' && ISO_RE.test(at)) return at;
	return fallbackTs;
}

/**
 * Deterministically syncs docs/builds/<ver>.closeout.json and docs/builds/<ver>.cifix.jsonl
 * into docs/ledger/findings.jsonl and docs/ledger/asks.jsonl (idempotent).
 * Validates semver build versions and enforces plain non-symlink reads under docs/builds/.
 * Preserves real build timestamps, maps in-build fixed closeout findings to verdict:'fixed',
 * and skips single bad/secret-shaped rows with a stderr note instead of aborting halfway.
 */
export function syncBuildLedgers(root, { build, evRef, ts, requireLedgerDir = true } = {}) {
	const hasExplicit = build !== undefined && build !== null && String(build).trim() !== '';
	const ver = hasExplicit ? String(build).trim() : readRepoVersion(root);
	if (!ver) {
		if (build !== undefined && build !== null) {
			throw new Error('drift-emit: invalid build version (expected semver)');
		}
		return { ok: true, build: null, findingsEmitted: 0, findingsSkipped: 0, asksEmitted: 0, asksSkipped: 0, warnings: [] };
	}
	if (!isValidSemver(ver)) {
		throw new Error(`drift-emit: invalid build version (expected semver): ${sanitizeAscii(ver, 40)}`);
	}
	const ref = evRef || `build-${ver}`;
	const closeoutRead = readBuildInputSafe(root, `${ver}.closeout.json`);
	const cifixRead = readBuildInputSafe(root, `${ver}.cifix.jsonl`);
	const meta = resolveBuildMeta(root, ver, ts, closeoutRead, cifixRead);
	let findingsEmitted = 0;
	let findingsSkipped = 0;
	let asksEmitted = 0;
	let asksSkipped = 0;
	const warnings = [];

	if (closeoutRead) {
		const co = JSON.parse(closeoutRead.text);
		const list = Array.isArray(co.findings) ? co.findings : [];
		for (const f of list) {
			if (!f || typeof f !== 'object') continue;
			const verdict = (f.verdict === 'fixed' || f.status === 'fixed' || (f.id && meta.fixedIds.has(f.id))) ? 'fixed' : 'confirmed';
			try {
				const input = buildSweepFindingInput(f, { build: ver, evRef: ref, ts: meta.ts, verdict });
				const res = emitFindingRow(root, input, { requireLedgerDir });
				if (res.emitted) findingsEmitted++;
				else findingsSkipped++;
			} catch (e) {
				if (isFsSecurityError(e)) throw e;
				const msg = `skipped closeout finding ${f.id || 'unknown'}: ${e.message}`;
				warnings.push(msg);
				process.stderr.write(`drift-emit: note: ${msg}\n`);
				findingsSkipped++;
			}
		}
	}

	if (cifixRead) {
		const lines = cifixRead.text.split(/\r?\n/).filter((l) => l.trim());
		for (let i = 0; i < lines.length; i++) {
			let rec;
			try { rec = JSON.parse(lines[i]); } catch { continue; }
			if (!rec || typeof rec !== 'object') continue;
			const firstFile = Array.isArray(rec.files) && rec.files.length ? rec.files[0] : '-';
			const isGate = typeof rec.key === 'string' && rec.key.startsWith('gate:');
			const rowTs = tsFromRecord(rec, meta.ts);
			if (isGate || rec.grant) {
				const act = rec.proof && typeof rec.proof.act === 'string' ? rec.proof.act : String(rec.key || 'gate-yes');
				const causeText = isGate
					? `owner approved gate line change in ${normalizeGuardTarget(firstFile)}`
					: String(rec.fix || `owner approved retry attempt ${rec.attempt || 2} in ${normalizeGuardTarget(firstFile)}`);
				const grantId = typeof rec.grant === 'string' && rec.grant
					? rec.grant
					: (rec.proof && typeof rec.proof.id === 'string' && rec.proof.id ? rec.proof.id : null);
				const askId = grantId ? askIdForGrant(ver, grantId) : `A-${ver}-${i + 1}`;
				try {
					const res = emitAskRow(root, {
						id: askId,
						build: ver,
						ts: rowTs,
						evRef: ref,
						kind: 'ruling',
						askText: act,
						rootCause: causeText,
						guardTarget: firstFile,
						ruleKey: extractRuleKey(`${rec.key || ''} ${causeText}`),
					}, { requireLedgerDir });
					if (res.emitted) asksEmitted++;
					else asksSkipped++;
				} catch (e) {
					if (isFsSecurityError(e)) throw e;
					const msg = `skipped cifix ask line ${i + 1}: ${e.message}`;
					warnings.push(msg);
					process.stderr.write(`drift-emit: note: ${msg}\n`);
					asksSkipped++;
				}
			}
			if (!isGate) {
				try {
					const sig = `${rec.key || ''} ${rec.cause || ''} ${rec.fix || ''}`;
					const res = emitFindingRow(root, {
						id: `CI-${ver}-${i + 1}`,
						build: ver,
						ts: rowTs,
						evRef: ref,
						stage: 'ci',
						severity: Number(rec.attempt) >= 2 ? 'high' : 'medium',
						verdict: 'confirmed',
						guardTarget: firstFile,
						category: rec.cause === 'pin' ? 'test-pin' : undefined,
						ruleKey: extractRuleKey(sig),
						signature: sig,
					}, { requireLedgerDir });
					if (res.emitted) findingsEmitted++;
					else findingsSkipped++;
				} catch (e) {
					if (isFsSecurityError(e)) throw e;
					const msg = `skipped cifix finding line ${i + 1}: ${e.message}`;
					warnings.push(msg);
					process.stderr.write(`drift-emit: note: ${msg}\n`);
					findingsSkipped++;
				}
			}
		}
	}

	return { ok: true, build: ver, findingsEmitted, findingsSkipped, asksEmitted, asksSkipped, warnings };
}

function main(argv) {
	if (argv[0] !== 'sync') {
		process.stderr.write('usage: node user/kit-tools/drift-emit.mjs sync [--root <repo>] [--build <ver>] [--evref <id>] [--json]\n');
		return 2;
	}
	let root = process.cwd();
	let build;
	let evRef;
	let json = false;
	for (let i = 1; i < argv.length; i++) {
		if (argv[i] === '--root' && argv[i + 1]) root = path.resolve(argv[++i]);
		else if (argv[i] === '--build' && argv[i + 1]) build = argv[++i];
		else if (argv[i] === '--evref' && argv[i + 1]) evRef = argv[++i];
		else if (argv[i] === '--json') json = true;
		else {
			process.stderr.write(`drift-emit: unknown argument ${argv[i]}\n`);
			return 2;
		}
	}
	try {
		const res = syncBuildLedgers(root, { build, evRef });
		if (json) process.stdout.write(`${JSON.stringify(res)}\n`);
		else process.stdout.write(`drift-emit: synced ${res.build || 'none'} (findings +${res.findingsEmitted}, asks +${res.asksEmitted})\n`);
		return 0;
	} catch (e) {
		process.stderr.write(`drift-emit: ${e.message}\n`);
		return 1;
	}
}

const ranDirectly = () => {
	try { return fs.realpathSync.native(process.argv[1]) === fs.realpathSync.native(fileURLToPath(import.meta.url)); } catch { return false; }
};
if (ranDirectly()) process.exitCode = main(process.argv.slice(2));
