#!/usr/bin/env node
// Patch-only R2+ re-verification gate (#234) + absorbed #248 C3 dropped[] ledger.
// Zero external deps, pure Node ESM. Uses safe-read.mjs, safe-spawn.cjs, and owner-grant.cjs.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { SafeReadError, hasSymlinkAncestor, readBoundedText } from './safe-read.mjs';

const require = createRequire(import.meta.url);
const { gitRead } = require('./safe-spawn.cjs');
const { FRESH_MS, hashOf, isGrantRevoked } = require('./owner-grant.cjs');

export const MAX_ROUNDS = 2;
export const MAX_PATCH_REGRESSIONS = 2;
export const LEDGER_FILE = 'kit-reverify-ledger.json';
export const DEFAULT_KEY_REL = path.join('kit-guard', 'hmac.key');

const HEX64_RE = /^[0-9a-f]{64}$/i;
const SHA40_RE = /^[0-9a-f]{40}$/i;
const CRITICAL_TIERS = new Set(['tier0', 'tier-0', 'critical', 'p0']);
const PASS_STATUSES = new Set(['PASS', 'FIXED', 'VERIFIED', 'RESOLVED']);
const FORBIDDEN_FLAGS = new Set(['--max-rounds', '--owner-override', '--ledger', '--hmac-key']);

export class ReverifyGateError extends Error {
	constructor(message, code = 'REVERIFY_GATE_ERROR', exitCode = 3) {
		super(message);
		this.name = 'ReverifyGateError';
		this.code = code;
		this.exitCode = exitCode;
	}
}

export function isValidHex64(s) {
	return typeof s === 'string' && HEX64_RE.test(s.trim());
}

export function isValidSha40(s) {
	return typeof s === 'string' && SHA40_RE.test(s.trim());
}

export function normalizeRepoPath(p) {
	return String(p || '')
		.trim()
		.replace(/\\/g, '/')
		.replace(/^\.\//, '');
}

function sortKeysDeep(value) {
	if (Array.isArray(value)) return value.map(sortKeysDeep);
	if (value && typeof value === 'object') {
		const out = {};
		for (const k of Object.keys(value).sort()) {
			if (value[k] !== undefined) out[k] = sortKeysDeep(value[k]);
		}
		return out;
	}
	return value;
}

export function canonicalJson(value) {
	return JSON.stringify(sortKeysDeep(value));
}

function stripField(obj, field) {
	const copy = { ...obj };
	delete copy[field];
	return copy;
}

export function computeHmac(payload, keyHex, omitField = 'manifestHmac') {
	if (!isValidHex64(keyHex)) {
		throw new ReverifyGateError('HMAC key must be a 64-hex string', 'HMAC_KEY_INVALID', 3);
	}
	const body = typeof payload === 'object' && payload !== null ? stripField(payload, omitField) : payload;
	return crypto
		.createHmac('sha256', Buffer.from(keyHex.trim(), 'hex'))
		.update(canonicalJson(body), 'utf8')
		.digest('hex');
}

export function verifyHmac(payload, keyHex, sigHex, omitField = 'manifestHmac') {
	if (!isValidHex64(keyHex) || !isValidHex64(sigHex)) return false;
	const expected = computeHmac(payload, keyHex, omitField);
	const a = Buffer.from(expected, 'hex');
	const b = Buffer.from(sigHex.trim(), 'hex');
	return a.length === b.length && crypto.timingSafeEqual(a, b);
}

export function resolveGitCommonDir(repoDir) {
	const res = gitRead(repoDir, ['rev-parse', '--git-common-dir']);
	if (res.status !== 0) {
		throw new ReverifyGateError(`git rev-parse --git-common-dir failed: ${String(res.stderr || '').trim()}`, 'GIT_ERROR', 3);
	}
	const raw = String(res.stdout || '').trim();
	return path.isAbsolute(raw) ? raw : path.resolve(repoDir, raw);
}

export function getRealDiffFiles(repoDir, baseSha) {
	if (!isValidSha40(baseSha)) {
		throw new ReverifyGateError('baseSha must be a 40-hex commit SHA', 'INVALID_BASE_SHA', 3);
	}
	const res = gitRead(repoDir, ['diff', '--name-only', `${baseSha.trim()}..HEAD`]);
	if (res.status !== 0) {
		throw new ReverifyGateError(`git diff failed: ${String(res.stderr || '').trim()}`, 'GIT_DIFF_ERROR', 3);
	}
	const lines = String(res.stdout || '')
		.split(/\r?\n/)
		.map(normalizeRepoPath)
		.filter(Boolean);
	return [...new Set(lines)].sort();
}

export function readKeyHex(keyPath) {
	const raw = readBoundedText(keyPath, { maxBytes: 4096 }).trim();
	if (!isValidHex64(raw)) {
		throw new ReverifyGateError('HMAC key file must contain a 64-hex secret', 'HMAC_KEY_INVALID', 3);
	}
	return raw.toLowerCase();
}

export function initKey(keyPath) {
	const abs = path.resolve(keyPath);
	if (hasSymlinkAncestor(abs)) {
		throw new SafeReadError(`symlink or junction rejected: ${abs}`, 'SYMLINK_REJECTED');
	}
	fs.mkdirSync(path.dirname(abs), { recursive: true, mode: 0o700 });
	if (fs.existsSync(abs)) {
		return readKeyHex(abs);
	}
	const keyHex = crypto.randomBytes(32).toString('hex');
	fs.writeFileSync(abs, `${keyHex}\n`, { flag: 'wx', mode: 0o600 });
	return keyHex;
}

function writeJsonAtomic(filePath, data) {
	const abs = path.resolve(filePath);
	if (hasSymlinkAncestor(abs)) {
		throw new SafeReadError(`symlink or junction rejected: ${abs}`, 'SYMLINK_REJECTED');
	}
	const dir = path.dirname(abs);
	fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
	if (hasSymlinkAncestor(dir)) {
		throw new SafeReadError(`symlink or junction rejected: ${dir}`, 'SYMLINK_REJECTED');
	}
	const tmp = path.join(dir, `.${path.basename(abs)}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`);
	fs.writeFileSync(tmp, `${JSON.stringify(data, null, 2)}\n`, { flag: 'wx', mode: 0o600 });
	fs.renameSync(tmp, abs);
}

function defaultLedgerPath(repoDir) {
	return path.join(resolveGitCommonDir(repoDir), LEDGER_FILE);
}

function defaultKeyPath(repoDir) {
	return path.join(resolveGitCommonDir(repoDir), DEFAULT_KEY_REL);
}

export function loadLedger(ledgerPath, keyHex) {
	const abs = path.resolve(ledgerPath);
	if (!fs.existsSync(abs)) {
		if (hasSymlinkAncestor(abs)) {
			throw new SafeReadError(`symlink or junction rejected: ${abs}`, 'SYMLINK_REJECTED');
		}
		return null;
	}
	const text = readBoundedText(abs);
	let ledger;
	try {
		ledger = JSON.parse(text);
	} catch {
		throw new ReverifyGateError('ledger is not valid JSON', 'LEDGER_INVALID', 3);
	}
	if (!ledger || typeof ledger !== 'object') {
		throw new ReverifyGateError('ledger payload is invalid', 'LEDGER_INVALID', 3);
	}
	if (!verifyHmac(ledger, keyHex, ledger.ledgerHmac, 'ledgerHmac')) {
		throw new ReverifyGateError('ledger HMAC check failed', 'LEDGER_HMAC_INVALID', 3);
	}
	return ledger;
}

function saveLedger(ledgerPath, payload, keyHex) {
	const record = stripField(payload, 'ledgerHmac');
	record.ledgerHmac = computeHmac(record, keyHex, 'ledgerHmac');
	writeJsonAtomic(ledgerPath, record);
	return record;
}

export function sealManifest({ manifest, keyHex, keyPath, repoDir, ledgerPath }) {
	if (!manifest || typeof manifest !== 'object') {
		throw new ReverifyGateError('manifest object is required', 'MANIFEST_INVALID', 3);
	}
	if (!isValidSha40(manifest.baseSha)) {
		throw new ReverifyGateError('manifest.baseSha must be a 40-hex commit SHA', 'INVALID_BASE_SHA', 3);
	}
	if (!Array.isArray(manifest.findings)) {
		throw new ReverifyGateError('manifest.findings must be an array', 'MANIFEST_INVALID', 3);
	}
	const effectiveKey = keyHex || readKeyHex(keyPath || defaultKeyPath(repoDir));
	if (!isValidHex64(effectiveKey)) {
		throw new ReverifyGateError('HMAC key must be a 64-hex string', 'HMAC_KEY_INVALID', 3);
	}
	const baseSha = manifest.baseSha.trim().toLowerCase();
	const effectiveLedgerPath = ledgerPath || defaultLedgerPath(repoDir);
	const existing = loadLedger(effectiveLedgerPath, effectiveKey);
	if (existing && (existing.manifestHmac || Array.isArray(existing.findingIds))) {
		throw new ReverifyGateError(
			`write-once ledger already sealed (baseSha=${existing.baseSha}); re-sealing is forbidden`,
			'RESEAL_FORBIDDEN',
			3
		);
	}
	if (existing && String(existing.baseSha || '').toLowerCase() !== baseSha) {
		throw new ReverifyGateError(
			`write-once baseSha mismatch: ledger locked to ${existing.baseSha}, got ${baseSha}`,
			'RESEAL_FORBIDDEN',
			3
		);
	}
	const unsigned = {
		version: manifest.version || 1,
		baseSha,
		findings: manifest.findings.map((f) => ({
			id: String(f.id || '').trim(),
			file: f.file ? normalizeRepoPath(f.file) : '',
			severity: f.severity ? String(f.severity) : 'medium',
			...(f.summary ? { summary: String(f.summary) } : {}),
		})),
	};
	const manifestHmac = computeHmac(unsigned, effectiveKey, 'manifestHmac');
	const sealed = { ...unsigned, manifestHmac };

	saveLedger(
		effectiveLedgerPath,
		{
			version: 1,
			baseSha,
			manifestHmac,
			findingIds: unsigned.findings.map((f) => f.id),
			round: existing ? existing.round : 1,
			deferred: existing && Array.isArray(existing.deferred) ? existing.deferred : [],
			dropped: existing && Array.isArray(existing.dropped) ? existing.dropped : [],
			updatedAt: new Date().toISOString(),
		},
		effectiveKey
	);

	return sealed;
}

export function verifyOwnerGrant({ grantPath, now = Date.now(), patternBreak, hardStop }) {
	if (!grantPath || !String(grantPath).trim()) {
		return { ok: false, reason: 'missing --owner-grant for round > 2' };
	}
	if (!patternBreak || !String(patternBreak).trim()) {
		return { ok: false, reason: 'missing --pattern-break for round > 2' };
	}
	if (!hardStop || !String(hardStop).trim()) {
		return { ok: false, reason: 'missing --hard-stop for round > 2' };
	}
	const abs = path.resolve(grantPath);
	const raw = readBoundedText(abs, { maxBytes: 64 * 1024 });
	let g;
	try {
		g = JSON.parse(raw);
	} catch {
		return { ok: false, reason: 'owner grant JSON is invalid' };
	}
	if (!g || typeof g !== 'object' || g.hash !== hashOf(g)) {
		return { ok: false, reason: 'owner grant integrity hash mismatch' };
	}
	if (isGrantRevoked(path.dirname(abs), g)) {
		return { ok: false, reason: 'owner grant has been revoked' };
	}
	const at = Date.parse(g.at);
	if (!Number.isFinite(at) || now < at - 60_000 || now - at > FRESH_MS) {
		return { ok: false, reason: 'owner grant is expired' };
	}
	return { ok: true, grant: g };
}

function parseLineRef(finding) {
	if (Number.isInteger(finding.line) && finding.line > 0) return finding.line;
	const rawFile = String(finding.file || '');
	const m = rawFile.match(/:(\d+)$/);
	return m ? Number(m[1]) : 0;
}

function fileWithoutLine(rawFile) {
	return normalizeRepoPath(String(rawFile || '').replace(/:\d+$/, ''));
}

function isCriticalTier(finding) {
	const sev = String(finding.severity || '').trim().toLowerCase();
	const tier = String(finding.tier || '').trim().toLowerCase();
	return CRITICAL_TIERS.has(sev) || CRITICAL_TIERS.has(tier);
}

function mergeDropped(prior, incoming, round, nowIso) {
	const out = Array.isArray(prior) ? prior.map((d) => ({ ...d })) : [];
	const seen = new Set(out.map((d) => `${d.id}::${d.round}::${d.reason}`));
	for (const entry of incoming) {
		const id = String((entry && entry.id) || '').trim();
		const reason = String((entry && entry.reason) || '').trim();
		if (!id) {
			throw new ReverifyGateError('dropped[] entry missing finding id', 'DROPPED_ID_REQUIRED', 3);
		}
		if (!reason) {
			throw new ReverifyGateError(`dropped[] entry for ${id} requires an explicit reason`, 'DROPPED_REASON_REQUIRED', 3);
		}
		const key = `${id}::${round}::${reason}`;
		if (!seen.has(key)) {
			seen.add(key);
			out.push({ id, reason, round, at: nowIso });
		}
	}
	return out;
}

function failResult(code, reason, extra = {}) {
	return {
		ok: false,
		exitCode: 3,
		verdict: 'ERROR',
		code,
		reason,
		...extra,
	};
}

export function evaluateReverify({
	repoDir,
	manifest,
	findings = [],
	patchFiles = null,
	dropped = [],
	round,
	keyHex = null,
	keyPath = null,
	ledgerPath = null,
	ownerGrantPath = null,
	patternBreak = null,
	hardStop = null,
	now = Date.now(),
}) {
	try {
		const effectiveKey = keyHex || readKeyHex(keyPath || defaultKeyPath(repoDir));
		if (!isValidHex64(effectiveKey)) {
			return failResult('HMAC_KEY_INVALID', 'HMAC key must be a 64-hex string');
		}
		if (!manifest || typeof manifest !== 'object' || !isValidSha40(manifest.baseSha) || !Array.isArray(manifest.findings)) {
			return failResult('MANIFEST_INVALID', 'manifest must contain 40-hex baseSha and findings array');
		}
		const baseSha = manifest.baseSha.trim().toLowerCase();
		if (!verifyHmac(manifest, effectiveKey, manifest.manifestHmac, 'manifestHmac')) {
			return failResult('MANIFEST_HMAC_INVALID', 'manifest HMAC verification failed');
		}

		const effectiveLedgerPath = ledgerPath || defaultLedgerPath(repoDir);
		const ledger = loadLedger(effectiveLedgerPath, effectiveKey);
		if (ledger && String(ledger.baseSha || '').toLowerCase() !== baseSha) {
			return failResult('RESEAL_FORBIDDEN', `write-once baseSha mismatch: ledger=${ledger.baseSha}, manifest=${baseSha}`);
		}

		const roundNum = Number(round);
		if (!Number.isInteger(roundNum) || roundNum < 1) {
			return failResult('INVALID_ROUND', 'round must be a positive integer');
		}
		if (ledger && Number(ledger.round) >= roundNum) {
			return failResult('ROUND_ROLLBACK', `round rollback or replay forbidden: ledger=${ledger.round}, requested=${roundNum}`);
		}
		if (roundNum > MAX_ROUNDS) {
			const grantCheck = verifyOwnerGrant({ grantPath: ownerGrantPath, now, patternBreak, hardStop });
			if (!grantCheck.ok) {
				return failResult('ROUND_LIMIT_EXCEEDED', `round ${roundNum} exceeds MAX_ROUNDS=${MAX_ROUNDS}: ${grantCheck.reason}`);
			}
		}

		const patchFileSet = getRealDiffFiles(repoDir, baseSha);
		const diffSet = new Set(patchFileSet);
		if (Array.isArray(patchFiles)) {
			const outside = patchFiles.map(normalizeRepoPath).filter((f) => f && !diffSet.has(f));
			if (outside.length > 0) {
				return failResult(
					'PATCH_FILES_NOT_IN_DIFF',
					`patchFiles outside real git diff (${baseSha}..HEAD): ${outside.join(', ')}`,
					{ patchFileSet }
				);
			}
		}

		const nowIso = new Date(now).toISOString();
		const priorDropped = ledger && Array.isArray(ledger.dropped) ? ledger.dropped : [];
		const mergedDropped = mergeDropped(priorDropped, Array.isArray(dropped) ? dropped : [], roundNum, nowIso);
		const droppedIds = new Set(mergedDropped.map((d) => d.id));

		const manifestIds = new Set(manifest.findings.map((f) => String(f.id || '').trim()).filter(Boolean));
		const seenManifestIds = new Set();
		const unresolved = [];
		const deferred = [];
		const regressions = [];

		for (const f of Array.isArray(findings) ? findings : []) {
			const id = String((f && f.id) || '').trim();
			const status = String((f && f.status) || '').trim().toUpperCase();
			if (f && f.kind === 'PATCH_REGRESSION') {
				const regFile = fileWithoutLine(f.file);
				const line = parseLineRef(f);
				const reproCmd = String(f.reproCmd || '').trim();
				if (!isCriticalTier(f) || status !== 'FAIL' || !diffSet.has(regFile) || line <= 0 || !reproCmd) {
					return failResult(
						'INVALID_REGRESSION_EVIDENCE',
						`PATCH_REGRESSION ${id || '<unnamed>'} requires tier0/critical, FAIL, real diff file, file:line, and reproCmd`
					);
				}
				regressions.push({ id, file: regFile, line, severity: f.severity || f.tier, reproCmd, round: roundNum });
				if (regressions.length > MAX_PATCH_REGRESSIONS) {
					return failResult(
						'REGRESSION_CAP_EXCEEDED',
						`PATCH_REGRESSION count exceeds MAX_PATCH_REGRESSIONS=${MAX_PATCH_REGRESSIONS}`
					);
				}
				continue;
			}

			if (manifestIds.has(id)) {
				seenManifestIds.add(id);
				if (!PASS_STATUSES.has(status)) {
					unresolved.push({ id, status: status || 'OPEN', file: fileWithoutLine(f.file), round: roundNum });
				}
			} else {
				deferred.push({
					id: id || `HUNT-${roundNum}-${deferred.length + 1}`,
					file: fileWithoutLine(f.file),
					severity: f && f.severity ? String(f.severity) : 'low',
					summary: f && f.summary ? String(f.summary) : '',
					round: roundNum,
					reason: 'out-of-scope-hunt',
					at: nowIso,
				});
			}
		}

		const missingIds = [...manifestIds].filter((id) => !seenManifestIds.has(id) && !droppedIds.has(id));
		if (missingIds.length > 0) {
			return failResult(
				'SILENT_DROP_FORBIDDEN',
				`manifest finding(s) missing without PASS or explicit dropped[] reason: ${missingIds.join(', ')}`,
				{ missingIds }
			);
		}

		const priorDeferred = ledger && Array.isArray(ledger.deferred) ? ledger.deferred : [];
		const mergedDeferred = [...priorDeferred, ...deferred];

		saveLedger(
			effectiveLedgerPath,
			{
				version: 1,
				baseSha,
				manifestHmac: manifest.manifestHmac,
				round: roundNum,
				deferred: mergedDeferred,
				dropped: mergedDropped,
				updatedAt: nowIso,
			},
			effectiveKey
		);

		const failed = unresolved.length > 0 || regressions.length > 0;
		return {
			ok: !failed,
			exitCode: failed ? 1 : 0,
			verdict: failed ? 'FAIL' : 'PASS',
			code: failed ? 'REVERIFY_FAIL' : 'REVERIFY_PASS',
			reason: failed
				? `${unresolved.length} unresolved R1 finding(s), ${regressions.length} patch regression(s)`
				: `all R1 findings verified or explicitly dropped (${deferred.length} quarantined to deferred[])`,
			round: roundNum,
			baseSha,
			patchFileSet,
			unresolved,
			deferred,
			dropped: mergedDropped,
			regressions,
			ledgerPath: effectiveLedgerPath,
		};
	} catch (err) {
		if (err instanceof SafeReadError || err instanceof ReverifyGateError) {
			return failResult(err.code, err.message);
		}
		return failResult('REVERIFY_GATE_ERROR', String((err && err.message) || err));
	}
}

function parseCliArgs(argv) {
	const flags = {};
	const positional = [];
	for (let i = 0; i < argv.length; i++) {
		const tok = argv[i];
		const tokName = tok.includes('=') ? tok.slice(0, tok.indexOf('=')) : tok;
		if (FORBIDDEN_FLAGS.has(tokName)) {
			throw new ReverifyGateError(`forbidden bypass flag: ${tokName}`, 'BYPASS_FLAG_FORBIDDEN', 3);
		}
		if (tok.startsWith('--')) {
			const eq = tok.indexOf('=');
			if (eq > 0) {
				flags[tok.slice(2, eq)] = tok.slice(eq + 1);
			} else {
				const next = argv[i + 1];
				if (next !== undefined && !next.startsWith('--')) {
					flags[tok.slice(2)] = next;
					i++;
				} else {
					flags[tok.slice(2)] = 'true';
				}
			}
		} else {
			positional.push(tok);
		}
	}
	return { cmd: positional[0] || '', flags };
}

function readJsonFile(filePath) {
	return JSON.parse(readBoundedText(filePath));
}

function runCli(argv) {
	try {
		const { cmd, flags } = parseCliArgs(argv);
		if (cmd === 'init-key') {
			const out = flags['out'] || defaultKeyPath(flags['repo'] || process.cwd());
			initKey(out);
			process.stdout.write(`${JSON.stringify({ ok: true, keyPath: path.resolve(out) })}\n`);
			return 0;
		}
		if (cmd === 'seal') {
			const repoDir = path.resolve(flags['repo'] || process.cwd());
			const manifest = readJsonFile(flags['manifest']);
			const sealed = sealManifest({
				manifest,
				repoDir,
			});
			process.stdout.write(`${JSON.stringify(sealed, null, 2)}\n`);
			return 0;
		}
		if (cmd === 'verify') {
			const repoDir = path.resolve(flags['repo'] || process.cwd());
			const manifest = readJsonFile(flags['manifest']);
			const findings = flags['findings'] ? readJsonFile(flags['findings']) : [];
			const dropped = flags['dropped'] ? readJsonFile(flags['dropped']) : [];
			const patchFiles = flags['patch-files']
				? String(flags['patch-files'])
						.split(',')
						.map((s) => s.trim())
						.filter(Boolean)
				: null;
			const res = evaluateReverify({
				repoDir,
				manifest,
				findings,
				patchFiles,
				dropped,
				round: Number(flags['round'] || 2),
				ownerGrantPath: flags['owner-grant'] || null,
				patternBreak: flags['pattern-break'] || null,
				hardStop: flags['hard-stop'] || null,
			});
			process.stdout.write(`${JSON.stringify(res, null, 2)}\n`);
			return res.exitCode;
		}
		throw new ReverifyGateError('usage: reverify-gate.mjs <init-key|seal|verify> [flags]', 'USAGE_ERROR', 3);
	} catch (err) {
		const code = (err && err.code) || 'REVERIFY_GATE_ERROR';
		const exitCode = (err && err.exitCode) || 3;
		process.stderr.write(`${JSON.stringify({ ok: false, code, reason: String((err && err.message) || err) })}\n`);
		return exitCode;
	}
}

const isDirect = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isDirect) {
	process.exit(runCli(process.argv.slice(2)));
}
