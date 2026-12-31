#!/usr/bin/env node
// Intake #229-C3a (v2.6.6 Unit U5 -- GAP-TELEMETRY Core): strictly read-only gap-telemetry
// aggregator, safe local SVG sanitizer for GET /api/visuals/<path>, and owner-act passkey URL
// helpers built over live-snapshot.mjs (U1) and safe-read.mjs (Target 1).
// Scope boundary: read-only (readOnly: true, method: GET, 0 writes, 0 appendEventBestEffort calls,
// 0 network, 0 gh spawns, pure ASCII, rollbackLatchPath: null). NEVER reads kit-sweep-rules.json
// or the K218 sweep canary file.
import fs from 'node:fs';
import path from 'node:path';
import { bespokeVisualFaults } from './audits/visuals.mjs';
import { MAX_CLAUDE_PINGS, ROLLBACK_LATCH_FILE, ROLLBACK_TARGETS, resolveFamilyPolicy } from './cache-keeper.mjs';
import { activeLeases } from './contracts.mjs';
import { LEDGER_FILES, ROW_MAX_BYTES, validateLedgerRow } from './ledger.mjs';
import {
	REDACTED_SECRET,
	readSafeJson,
	readSafeJsonl,
	resolveLiveSnapshot,
	scrubLiveText,
} from './live-snapshot.mjs';
import { canonicalModelId } from './model-table.mjs';
import { units as parsePlanUnits } from './plan-graph.mjs';
import {
	REDACTED_PATH,
	SAFE_READ_MAX_BYTES,
	SafeReadError,
	hasSymlinkAncestor,
	readBoundedFile,
	readBoundedText,
} from './safe-read.mjs';
import { MIN_SAMPLES, estimateEta, verifyUniversalEtaNotice } from './task-eta.mjs';
import { TIER_CATALOG } from './tier-budget.mjs';
import { runDirectly } from './tool-helpers.cjs';

export const GAP_TELEMETRY_SCHEMA_VERSION = 1;
export const MAX_GAP_LOG_BYTES = SAFE_READ_MAX_BYTES;
export const MAX_SVG_BYTES = SAFE_READ_MAX_BYTES;
export const MAX_VISUAL_DEPTH = 4;
export const MAX_VISUALS_WALK_ENTRIES = 256;
export const DEFAULT_SPAWN_TTL_MS = 15 * 60 * 1000;
export const DEFAULT_APPROVE_PORT = 47831;
export const CHECK_ROW_MAX_BYTES = 400;
export const GAP_TELEMETRY_ROLLBACK_CONFIG = Object.freeze({
	rollbackLatchPath: null,
});

// Mirrored frozen constants from kit-approve.cjs (avoids .cjs dynamic loading / createRequire).
export const APPROVE_KINDS = Object.freeze(['run-script', 'test-scope', 'owner-act']);
export const NODE_BARRED_FLAGS = Object.freeze([
	'-e',
	'--eval',
	'-p',
	'--print',
	'-r',
	'--require',
	'--import',
	'--loader',
	'--experimental-loader',
	'--input-type',
	'-i',
	'--interactive',
]);

const SWEEP_STARTS_DIR = 'kit-sweep-starts';
const ETA_GATE_FILE = 'kit-shadow-intake-193-eta-gate.jsonl';
const MAX_SWEEP_START_DIRS = 64;
const MAX_SWEEP_START_FILES = 64;
const MAX_STALE_SPAWNS = 32;
const MAX_LANES = 4;
const LANE_STATE_MAX_BYTES = 16384;

const SAFE_PATH_SEGMENT_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,120}$/;
// Active SVG content blocks complementing audits/visuals.mjs SVG_ACTIVE_RE:
// blocks <!DOCTYPE / <!ENTITY / <![CDATA[, quote-safe on*= event handlers, namespace-prefixed
// active/SMIL tags, <style>@import/external url(), external <use>, external href/xlink:href/src,
// backslash-authority refs, SMIL dynamic URLs, and entity-split schemes.
const SVG_DOCTYPE_ENTITY_RE = /<!\s*(?:DOCTYPE|ENTITY)\b/i;
const SVG_CDATA_RE = /<!\[\s*CDATA\s*\[/i;
const SVG_EVENT_ATTR_RE = /(?:^|[\s/"'>])on[a-z]+\s*=/i;
const SVG_ACTIVE_TAG_RE = /<\s*(?:[A-Za-z_][\w.-]*:)?(?:script|foreignObject|iframe|object|embed|applet|handler|listener|base|meta|link)\b/i;
const SVG_SMIL_TAG_RE = /<\s*(?:[A-Za-z_][\w.-]*:)?(?:animate|animateTransform|animateMotion|animateColor|set|discard|mpath)\b/i;
const SVG_URI_SCHEME_RE = /(?:javascript\s*:|vbscript\s*:)/i;
const SVG_EXTERNAL_REF_RE = /(?:(?:[A-Za-z_][\w.-]*:)?href|src)\s*=\s*["']?\s*(?:(?:javascript|vbscript|data|https?|ftp|file)\s*:|[\\/]{2})/i;
const SVG_COMPACT_REF_RE = /(?:javascript:|vbscript:|(?:(?:[A-Za-z_][\w.-]*:)?href|src)=["']?(?:(?:javascript|vbscript|data|https?|ftp|file):|[\\/]{2}))/i;
const SVG_SMIL_ATTR_RE = /\b(?:to|values|from)\s*=\s*["']?[^"'>]*(?:(?:javascript|vbscript|data|https?|ftp|file)\s*:|[\\/]{2})/i;
const SVG_SMIL_COMPACT_RE = /(?:to|values|from)=["']?[^"'>]*(?:(?:javascript|vbscript|data|https?|ftp|file):|[\\/]{2})/i;

const REVIEWER_ROLE_RE = /(?:review|checker|sweep|audit)/i;
const SAFE_CLI_ARG_RE = /^[A-Za-z0-9._/:=-]{1,120}$/;
const SCRIPT_EXT_RE = /\.(?:mjs|cjs|js)$/i;
const OWNER_ACT_RE = /^ci-fix (?:gate-yes|attempt-2) [^\x00-\x1f\x7f`]+$/;
const BANNED_APPROVE_CMD_RE = /(?:--no-verify|--no-gpg-sign|core\.hookspath|\bgit\s+(?:push|clean|reset\s+--hard)\b|\b(?:rm|del|curl|wget|gh|sudo|eval|iex)\b|&&|\|\||[;&|`$<>\r\n]|\$\()/i;
const TAILSCALE_HOST_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)*\.ts\.net$/;
const EXTRA_HOST_PATH_RE = /(?<![\w.~-])(?:file:\/\/[^\s"',;)<>|]+|\/(?:tmp|var\/folders|private\/var\/folders|mnt\/[a-z])\/[^\s"',;)<>|]+)/gi;
const EXTRA_BEARER_RE = /\bBearer\s+[A-Za-z0-9._~+/=-]{16,}/gi;

const isObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const normPath = (p) => {
	const s = String(p).replace(/^\\\\\?\\UNC\\/, '\\\\').replace(/^\\\\\?\\/, '');
	return process.platform === 'win32' || process.platform === 'darwin' ? s.toLowerCase() : s;
};
const normRelSlash = (p) => String(p || '').trim().replace(/\\/g, '/').replace(/^(\.\/)+/, '').toLowerCase();

function isInsideRealDir(realBase, realTarget) {
	const rel = path.relative(normPath(realBase), normPath(realTarget));
	return Boolean(rel && rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel));
}

/** Scrubs secrets, host paths, traversal segments, and non-ASCII bytes via live-snapshot/safe-read. */
export function sanitizeGapText(val, max = 160) {
	if (typeof val !== 'string') return '';
	let s = scrubLiveText(val);
	s = s.replace(EXTRA_BEARER_RE, REDACTED_SECRET);
	s = s.replace(EXTRA_HOST_PATH_RE, REDACTED_PATH);
	s = s.replace(/[^\x20-\x7e]/g, ' ').trim();
	return s.length > max ? s.slice(0, max) : s;
}

function sanitizeOpt(val, max = 160) {
	const s = sanitizeGapText(val, max);
	return s || null;
}

function sanitizeContractName(val, max = 96) {
	if (typeof val !== 'string' || !val.trim()) return null;
	const normalized = val.trim().replace(/\\/g, '/');
	const base = path.posix.basename(normalized);
	if (!base || base === '.' || base === '..') return null;
	return sanitizeOpt(base, max);
}

function normalizeTailscaleHost(host) {
	if (typeof host !== 'string') return null;
	const h = host.trim().toLowerCase();
	if (!h || h.endsWith('.') || /\.local$/i.test(h) || !TAILSCALE_HOST_RE.test(h)) return null;
	return h;
}

function parseTtlMs(ttlText) {
	if (typeof ttlText !== 'string') return null;
	const m = ttlText.trim().match(/^(\d+)(ms|s|m|h)$/i);
	if (!m) return null;
	const n = Number(m[1]);
	const unit = m[2].toLowerCase();
	if (unit === 'ms') return n;
	if (unit === 's') return n * 1000;
	if (unit === 'm') return n * 60 * 1000;
	if (unit === 'h') return n * 60 * 60 * 1000;
	return null;
}

function resolveModelTier(model) {
	if (typeof model !== 'string' || !model.trim()) return null;
	const canonical = canonicalModelId(model.trim()) || model.trim().toLowerCase();
	for (const tierKey of Object.keys(TIER_CATALOG)) {
		const entries = TIER_CATALOG[tierKey] || [];
		if (entries.some((e) => e.id === canonical || (e.alias && e.alias.toLowerCase() === canonical))) {
			return `T${tierKey}`;
		}
	}
	return null;
}

const NAMED_HTML_ENTITIES = Object.freeze(Object.assign(Object.create(null), {
	colon: ':',
	sol: '/',
	quot: '"',
	apos: "'",
	lt: '<',
	gt: '>',
	amp: '&',
	tab: '',
	newline: '',
}));

const HTML_ENTITY_RE = /&#x([0-9a-f]+);?|&#([0-9]+);?|&(colon|sol|quot|apos|lt|gt|amp|tab|newline);/gi;

function decodeHtmlEntities(text) {
	return String(text || '').replace(HTML_ENTITY_RE, (_, hex, dec, named) => {
		if (hex !== undefined) {
			const code = Number.parseInt(hex, 16);
			return Number.isFinite(code) && code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : '';
		}
		if (dec !== undefined) {
			const code = Number.parseInt(dec, 10);
			return Number.isFinite(code) && code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : '';
		}
		return NAMED_HTML_ENTITIES[named.toLowerCase()] ?? '';
	});
}

function normalizeSafeSvgRel(requestedName) {
	if (typeof requestedName !== 'string' || !requestedName) return null;
	if (requestedName.includes('\\') || /[\x00-\x1f\x7f]/.test(requestedName)) return null;
	if (requestedName.startsWith('/') || /^[A-Za-z]:/.test(requestedName)) return null;
	let trimmed = requestedName;
	if (trimmed.startsWith('docs/visuals/')) {
		trimmed = trimmed.slice('docs/visuals/'.length);
	}
	if (!trimmed) return null;
	const parts = trimmed.split('/');
	if (parts.length < 1 || parts.length > MAX_VISUAL_DEPTH) return null;
	for (const seg of parts) {
		if (!seg || seg === '.' || seg === '..' || !SAFE_PATH_SEGMENT_RE.test(seg)) return null;
	}
	if (!parts[parts.length - 1].toLowerCase().endsWith('.svg')) return null;
	return parts.join('/');
}

function normalizeSafeDirRel(dirRel) {
	if (typeof dirRel !== 'string' || !dirRel.trim()) return null;
	let s = dirRel.trim();
	if (s.includes('\\') || /[\x00-\x1f\x7f]/.test(s)) return null;
	if (s.startsWith('/') || /^[A-Za-z]:/.test(s)) return null;
	if (s.startsWith('docs/visuals/')) s = s.slice('docs/visuals/'.length);
	s = s.replace(/\/+$/, '');
	if (!s) return null;
	const parts = s.split('/');
	if (parts.length < 1 || parts.length >= MAX_VISUAL_DEPTH) return null;
	for (const seg of parts) {
		if (!seg || seg === '.' || seg === '..' || !SAFE_PATH_SEGMENT_RE.test(seg)) return null;
	}
	return parts.join('/');
}

function checkPlainDir(dirPath, stopAt = null) {
	if (!dirPath || typeof dirPath !== 'string') {
		return { ok: false, missing: true, symlinkBlocked: false };
	}
	const abs = path.resolve(dirPath);
	if (hasSymlinkAncestor(abs, stopAt || abs)) {
		return { ok: false, missing: false, symlinkBlocked: true };
	}
	let st;
	try {
		st = fs.lstatSync(abs);
	} catch (err) {
		if (err && err.code === 'ENOENT') return { ok: false, missing: true, symlinkBlocked: false };
		return { ok: false, missing: false, symlinkBlocked: true };
	}
	if (st.isSymbolicLink() || !st.isDirectory()) {
		return { ok: false, missing: false, symlinkBlocked: true };
	}
	return { ok: true, missing: false, symlinkBlocked: false };
}

function readContainedText(baseDir, relPath, maxBytes = MAX_GAP_LOG_BYTES, stopAtOverride = null) {
	if (!baseDir || typeof baseDir !== 'string' || !relPath || typeof relPath !== 'string') {
		return { ok: false, missing: true, text: '', oversize: false, symlinkBlocked: false, errorCode: null };
	}
	const absBase = path.resolve(baseDir);
	const stopAt = stopAtOverride ? path.resolve(stopAtOverride) : absBase;
	const baseCheck = checkPlainDir(absBase, stopAt);
	if (!baseCheck.ok) {
		return { ok: false, missing: baseCheck.missing, text: '', oversize: false, symlinkBlocked: baseCheck.symlinkBlocked, errorCode: null };
	}
	const target = path.resolve(absBase, relPath);
	if (!isInsideRealDir(absBase, target)) {
		return { ok: false, missing: false, text: '', oversize: false, symlinkBlocked: true, errorCode: 'PATH_TRAVERSAL' };
	}
	try {
		const text = readBoundedText(target, { maxBytes, stopAt });
		const realBase = fs.realpathSync.native(absBase);
		const realTarget = fs.realpathSync.native(target);
		if (!isInsideRealDir(realBase, realTarget)) {
			return { ok: false, missing: false, text: '', oversize: false, symlinkBlocked: true, errorCode: 'SYMLINK_REJECTED' };
		}
		return { ok: true, missing: false, text, oversize: false, symlinkBlocked: false, errorCode: null };
	} catch (err) {
		if (err instanceof SafeReadError) {
			if (err.code === 'MISSING_FILE') {
				return { ok: false, missing: true, text: '', oversize: false, symlinkBlocked: false, errorCode: null };
			}
			if (err.code === 'FILE_OVERSIZE') {
				return { ok: false, missing: false, text: '', oversize: true, symlinkBlocked: false, errorCode: 'FILE_OVERSIZE' };
			}
			if (err.code === 'SYMLINK_REJECTED' || err.code === 'HARDLINK_REJECTED' || err.code === 'FILE_CHANGED') {
				return { ok: false, missing: false, text: '', oversize: false, symlinkBlocked: true, errorCode: err.code };
			}
			return { ok: false, missing: false, text: '', oversize: false, symlinkBlocked: false, errorCode: err.code };
		}
		return { ok: false, missing: false, text: '', oversize: false, symlinkBlocked: true, errorCode: 'READ_FAULT' };
	}
}

function parseGrokUsageDoc(doc) {
	const turns = Array.isArray(doc) ? doc : (isObject(doc) && Array.isArray(doc.turns) ? doc.turns : []);
	if (!turns.length) return { tokens: 0, cacheHitPct: null };
	const last = turns[turns.length - 1];
	if (!isObject(last)) return { tokens: 0, cacheHitPct: null };
	const pos = (x) => Math.max(0, Number(x) || 0);
	const inputTokens = pos(last.inputTokens);
	const cachedReadTokens = pos(last.cachedReadTokens);
	const tokens = Number(last.totalTokens) > 0
		? Math.round(Number(last.totalTokens))
		: Math.round(inputTokens + cachedReadTokens + pos(last.cacheCreationTokens) + pos(last.outputTokens));
	let cacheHitPct = null;
	if (Number.isFinite(last.cachedReadTokens) && Number.isFinite(last.inputTokens)) {
		const denom = cachedReadTokens + inputTokens;
		if (denom > 0) cacheHitPct = Math.min(100, Math.max(0, Math.round((cachedReadTokens / denom) * 100)));
	}
	return { tokens, cacheHitPct };
}

function parseTranscriptBuffer(text) {
	const pos = (x) => Math.max(0, Number(x) || 0);
	const sizeFields = ['input_tokens', 'cache_read_input_tokens', 'cache_creation_input_tokens', 'output_tokens'];
	const calls = new Map();
	let anonUsage = null;
	let sawClaudeUsage = false;
	let isGemini = false;
	let geminiTokens = 0;
	for (const line of text.split(/\r?\n/)) {
		const trimmed = line.trim();
		if (!trimmed) continue;
		let row;
		try { row = JSON.parse(trimmed); } catch { continue; }
		if (!isObject(row)) continue;
		if (row.type === 'PLANNER_RESPONSE' || row.type === 'USER_INPUT' || row.source === 'MODEL' || row.source === 'USER_EXPLICIT') {
			isGemini = true;
			if (row.type === 'PLANNER_RESPONSE') {
				const u = isObject(row.usageMetadata) ? row.usageMetadata : null;
				let n = 0;
				if (u && (u.promptTokenCount != null || u.candidatesTokenCount != null || u.thoughtsTokenCount != null)) {
					const prompt = pos(u.promptTokenCount);
					const cached = pos(u.cachedContentTokenCount);
					n = prompt + (prompt >= cached ? 0 : cached) + pos(u.candidatesTokenCount) + pos(u.thoughtsTokenCount);
				} else {
					n = pos(row.input_tokens) + pos(row.cache_read_tokens) + pos(row.output_tokens);
				}
				if (n > 0) geminiTokens = n;
			}
			continue;
		}
		const m = row.message;
		if (isObject(m) && m.role === 'assistant' && isObject(m.usage)) {
			sawClaudeUsage = true;
			if (m.id) calls.set(m.id, m.usage);
			else anonUsage = m.usage;
		}
	}
	const last = calls.size ? [...calls.values()].pop() : anonUsage;
	const claudeTokens = last ? sizeFields.reduce((t, k) => t + pos(last[k]), 0) : 0;
	let cacheHitPct = null;
	if (last && Number.isFinite(last.cache_read_input_tokens) && Number.isFinite(last.input_tokens)) {
		const cached = pos(last.cache_read_input_tokens);
		const input = pos(last.input_tokens);
		const denom = cached + input;
		if (denom > 0) cacheHitPct = Math.min(100, Math.max(0, Math.round((cached / denom) * 100)));
	}
	const provider = geminiTokens > claudeTokens ? 'gemini' : (sawClaudeUsage ? 'claude' : (isGemini ? 'gemini' : 'claude'));
	return { tokens: Math.round(Math.max(claudeTokens, geminiTokens)), cacheHitPct, provider };
}

// Single bounded (512 KiB), O_NOFOLLOW + lstat/fstat dev/ino + nlink===1 context reader via safe-read.mjs.
function readSafeContextMetrics(sourcePath, stopBase) {
	if (typeof sourcePath !== 'string' || !sourcePath.trim()) {
		return { ok: false, tokens: null, cacheHitPct: null, provider: null, symlinkBlocked: false };
	}
	const resolved = path.resolve(sourcePath);
	const stopAt = stopBase ? path.resolve(stopBase) : path.dirname(resolved);
	let st;
	try {
		st = fs.lstatSync(resolved);
	} catch {
		return { ok: false, tokens: null, cacheHitPct: null, provider: null, symlinkBlocked: false };
	}
	if (st.isSymbolicLink() || hasSymlinkAncestor(resolved, stopAt)) {
		return { ok: false, tokens: null, cacheHitPct: null, provider: null, symlinkBlocked: true };
	}
	const candidates = st.isDirectory()
		? [path.join(resolved, 'signals.json'), path.join(resolved, 'usage.json'), path.join(resolved, 'transcript.jsonl')]
		: [resolved];

	let targetFile = null;
	let bounded = null;
	for (const cand of candidates) {
		const rel = path.relative(stopAt, cand);
		if (!rel || rel === '..' || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) {
			return { ok: false, tokens: null, cacheHitPct: null, provider: null, symlinkBlocked: true };
		}
		const r = readContainedText(stopAt, rel, MAX_GAP_LOG_BYTES, stopAt);
		if (r.symlinkBlocked) {
			return { ok: false, tokens: null, cacheHitPct: null, provider: null, symlinkBlocked: true };
		}
		if (r.ok) {
			targetFile = cand;
			bounded = r;
			break;
		}
	}
	if (!targetFile || !bounded) {
		return { ok: false, tokens: null, cacheHitPct: null, provider: null, symlinkBlocked: false };
	}

	const base = path.basename(targetFile).toLowerCase();
	if (base === 'usage.json') {
		try {
			const doc = JSON.parse(bounded.text);
			const parsed = parseGrokUsageDoc(doc);
			return { ok: true, tokens: parsed.tokens, cacheHitPct: parsed.cacheHitPct, provider: 'grok', symlinkBlocked: false };
		} catch {
			return { ok: false, tokens: null, cacheHitPct: null, provider: null, symlinkBlocked: false };
		}
	}
	if (base === 'signals.json') {
		let tokens = null;
		try {
			const doc = JSON.parse(bounded.text);
			if (Number(doc && doc.contextTokensUsed) > 0) tokens = Math.round(Number(doc.contextTokensUsed));
		} catch {
			return { ok: false, tokens: null, cacheHitPct: null, provider: null, symlinkBlocked: false };
		}
		let cacheHitPct = null;
		let symlinkBlocked = false;
		const sibPath = path.join(path.dirname(targetFile), 'usage.json');
		const sibRel = path.relative(stopAt, sibPath);
		if (sibRel && !sibRel.startsWith(`..${path.sep}`) && !path.isAbsolute(sibRel)) {
			const sib = readSafeJson(sibPath, { maxBytes: MAX_GAP_LOG_BYTES, stopAt, allowArray: true, scrub: false });
			if (sib.symlinkBlocked) symlinkBlocked = true;
			if (sib.present && !sib.readError && sib.data !== null) {
				const parsed = parseGrokUsageDoc(sib.data);
				cacheHitPct = parsed.cacheHitPct;
				if (tokens === null) tokens = parsed.tokens;
			}
		}
		return { ok: tokens !== null, tokens, cacheHitPct, provider: 'grok', symlinkBlocked };
	}

	const tx = parseTranscriptBuffer(bounded.text);
	return { ok: true, tokens: tx.tokens, cacheHitPct: tx.cacheHitPct, provider: tx.provider, symlinkBlocked: false };
}

function canonicalAgentKey(role, unit, fallbackId) {
	const r = sanitizeOpt(role, 32);
	const u = sanitizeOpt(unit, 32);
	if (r && u) return sanitizeOpt(`${r}:${u}`, 64);
	return sanitizeOpt(fallbackId, 64) || r || u || null;
}

function spawnAgentKey(role, unit, seq) {
	const r = sanitizeOpt(role, 32) || 'agent';
	const u = sanitizeOpt(unit, 32);
	if (u) return sanitizeOpt(`spawn:${r.slice(0, 25)}:${u}`, 64);
	return sanitizeOpt(`spawn:${r.slice(0, 44)}:${seq}`, 64);
}

function parseLeaseEventMsg(msg) {
	if (typeof msg !== 'string') return { verb: null, slotId: null };
	const m = msg.trim().match(/^(acquire|release)\s+(\S+)/i);
	if (!m) return { verb: null, slotId: null };
	return { verb: m[1].toLowerCase(), slotId: sanitizeOpt(m[2], 64) };
}

function inspectRollbackLatchFile(commonDir) {
	if (!commonDir || typeof commonDir !== 'string') {
		return { forcedActive: false, symlinkBlocked: false };
	}
	const absCommon = path.resolve(commonDir);
	const latchPath = path.join(absCommon, ROLLBACK_LATCH_FILE);
	if (hasSymlinkAncestor(latchPath, absCommon)) {
		return { forcedActive: true, symlinkBlocked: true };
	}
	let st;
	try {
		st = fs.lstatSync(latchPath);
	} catch (err) {
		if (err && err.code === 'ENOENT') return { forcedActive: false, symlinkBlocked: false };
		return { forcedActive: true, symlinkBlocked: false };
	}
	if (st.isSymbolicLink() || !st.isFile() || st.nlink !== 1) {
		return { forcedActive: true, symlinkBlocked: true };
	}
	return { forcedActive: false, symlinkBlocked: false };
}

// ============================================================================
// 1. Per-agent telemetry (LEASE_ROLES merge, spawn:<role>:<unit||seq> 15m TTL,
//    512 KiB context parse, T1..T4, resolveFamilyPolicy, deterministic cacheExpiresAt)
// ============================================================================
export function readAgentTelemetry(root, commonDir, opts = {}) {
	const nowMs = Number.isFinite(opts.nowMs) ? opts.nowMs : Date.now();
	const spawnTtlMs = Number.isFinite(opts.spawnTtlMs) && opts.spawnTtlMs > 0
		? opts.spawnTtlMs
		: DEFAULT_SPAWN_TTL_MS;
	const snap = resolveLiveSnapshot({
		commonDir,
		common: commonDir,
		snapshot: opts.snapshot,
		nowMs,
		maxBytes: opts.maxBytes,
		laneStateMaxBytes: LANE_STATE_MAX_BYTES,
	});
	const cfgRes = root
		? readSafeJson(path.join(root, 'kit.config.json'), { maxBytes: 128 * 1024, stopAt: root, scrub: false })
		: { present: false, data: null };
	const cfg = cfgRes.present && isObject(cfgRes.data) ? cfgRes.data : {};
	const ctxLimits = isObject(cfg.contextLimits) ? cfg.contextLimits : { worker: 110000, lead: 250000, reviewerCloseout: 315000 };
	const gl = isObject(cfg.goldenLine) ? cfg.goldenLine : {};
	const defaultTtlStr = typeof gl.promptCacheTtlDefault === 'string' ? gl.promptCacheTtlDefault : ROLLBACK_TARGETS.promptCacheTtl;
	const defaultTtlMs = parseTtlMs(defaultTtlStr) ?? 3600000;
	const keeperEnabledDefault = Boolean(gl.rollbackTargets && gl.rollbackTargets.keeperEnabled === true);
	const agentMeta = isObject(opts.agentMeta) ? opts.agentMeta : {};
	const contextSources = isObject(opts.contextSources) ? opts.contextSources : {};
	const contextBase = typeof opts.contextBase === 'string' ? opts.contextBase : root;
	const latchCheck = inspectRollbackLatchFile(commonDir);

	const ev = snap.logs.events;
	const leasesEntry = snap.logs.leases;
	const leasesOk = Boolean(leasesEntry && leasesEntry.present && !leasesEntry.readError && !leasesEntry.symlinkBlocked && isObject(leasesEntry.data));
	const liveLeases = leasesOk && Array.isArray(leasesEntry.data.leases)
		? activeLeases(leasesEntry.data.leases, nowMs)
		: [];
	const liveSlotIds = new Set(liveLeases.map((l) => sanitizeOpt(l.id, 64)).filter(Boolean));
	const byAgent = new Map();
	const spawnAtByKey = new Map();
	let symlinkBlocked = Boolean(ev.symlinkBlocked || leasesEntry.symlinkBlocked || latchCheck.symlinkBlocked);
	let spawnSeq = 0;

	const lookupMeta = (key, slotId, role, unit) => {
		if (isObject(agentMeta[key])) return agentMeta[key];
		if (slotId && isObject(agentMeta[slotId])) return agentMeta[slotId];
		if (role && unit) {
			const ru = sanitizeOpt(`${role}:${unit}`, 64);
			if (ru && isObject(agentMeta[ru])) return agentMeta[ru];
		}
		return {};
	};

	const touch = (key, role, unit, slotId = null, source = 'lease') => {
		const cleanKey = sanitizeOpt(key, 64) || sanitizeOpt(role, 32) || 'agent';
		const cleanRole = sanitizeOpt(role, 32);
		const cleanUnit = sanitizeOpt(unit, 32);
		let rec = byAgent.get(cleanKey);
		if (!rec) {
			const meta = lookupMeta(cleanKey, slotId, cleanRole, cleanUnit);
			const effRole = cleanRole || sanitizeOpt(meta.role, 32) || 'worker';
			const effUnit = cleanUnit || sanitizeOpt(meta.unit, 32);
			const cleanModel = sanitizeOpt(meta.model, 64);
			const fam = sanitizeOpt(meta.family, 16);
			const pol = resolveFamilyPolicy(fam || 'C1M', { commonDir });
			const rollbackActive = Boolean(pol.rollbackActive || latchCheck.forcedActive);
			const ttlMs = fam
				? (parseTtlMs(pol.promptCacheTtl) ?? defaultTtlMs)
				: (rollbackActive ? (parseTtlMs(pol.promptCacheTtl) ?? defaultTtlMs) : defaultTtlMs);
			const maxPings = rollbackActive
				? 0
				: (Number.isInteger(pol.maxPings) ? pol.maxPings : MAX_CLAUDE_PINGS);
			const keeperEnabled = rollbackActive
				? false
				: (fam
					? Boolean(pol.keeperEnabled === true && gl.mode === 'enforce')
					: Boolean(keeperEnabledDefault && gl.mode === 'enforce'));
			const cap = effRole === 'lead'
				? (Number.isFinite(ctxLimits.lead) ? ctxLimits.lead : 250000)
				: (Number.isFinite(ctxLimits.worker) ? ctxLimits.worker : 110000);
			const isSpawnOnly = source === 'spawn';
			const isContextOnly = source === 'context';
			const isUnverifiedLease = source === 'lease' && !leasesOk;
			const livenessGap = isSpawnOnly || isContextOnly || isUnverifiedLease;
			const livenessGapReason = isSpawnOnly
				? '[GAP] spawn-only event has no lease or retirement writer; expires after spawnTtlMs'
				: (isContextOnly
					? '[GAP] context-only agent has no lease or retirement writer'
					: (isUnverifiedLease ? '[GAP] leases file unreadable' : ''));
			rec = {
				id: cleanKey,
				slotId: sanitizeOpt(slotId, 64),
				source,
				status: 'active',
				stale: false,
				livenessGap,
				livenessGapReason,
				spawnExpiresAt: null,
				role: effRole,
				unit: effUnit,
				session: null,
				model: cleanModel,
				modelGap: !cleanModel,
				tier: resolveModelTier(cleanModel),
				contextTokens: null,
				contextCapTokens: cap,
				contextPct: null,
				contextGap: true,
				cacheHitPct: null,
				cacheTtlMs: ttlMs,
				cacheExpiresAt: null,
				keeperEnabled,
				rollbackActive,
				maxPings,
				heartbeatActive: Boolean(keeperEnabled && maxPings > 0),
				leaseExpiresAt: null,
				lastSeenAt: null,
			};
			byAgent.set(cleanKey, rec);
		} else {
			if (slotId && !rec.slotId) rec.slotId = sanitizeOpt(slotId, 64);
			if (source === 'lease' && rec.source === 'spawn') {
				rec.source = 'lease';
				rec.livenessGap = !leasesOk;
				rec.livenessGapReason = leasesOk ? '' : '[GAP] leases file unreadable';
				rec.spawnExpiresAt = null;
			}
		}
		return rec;
	};

	const retireBySlot = (slotId) => {
		if (!slotId) return;
		for (const [k, rec] of byAgent.entries()) {
			if (rec.slotId === slotId || k === slotId) {
				byAgent.delete(k);
				spawnAtByKey.delete(k);
			}
		}
	};

	for (const row of ev.rows) {
		const role = sanitizeOpt(row.role, 32);
		const unit = sanitizeOpt(row.unit, 32);
		if (row.kind === 'spawn') {
			if (!role && !unit) continue;
			spawnSeq += 1;
			const key = spawnAgentKey(role, unit, spawnSeq);
			if (!key) continue;
			const rec = touch(key, role, unit, null, 'spawn');
			if (typeof row.at === 'string') {
				rec.lastSeenAt = sanitizeOpt(row.at, 40);
				const ts = Date.parse(row.at);
				if (Number.isFinite(ts)) {
					spawnAtByKey.set(rec.id, ts);
					rec.spawnExpiresAt = new Date(ts + spawnTtlMs).toISOString();
					if (Number.isFinite(rec.cacheTtlMs)) {
						rec.cacheExpiresAt = new Date(ts + rec.cacheTtlMs).toISOString();
					}
				}
			}
		} else if (row.kind === 'lease') {
			const { verb, slotId } = parseLeaseEventMsg(row.msg);
			const key = canonicalAgentKey(role, unit, slotId);
			if (verb === 'release') {
				if (key) {
					byAgent.delete(key);
					spawnAtByKey.delete(key);
				}
				retireBySlot(slotId);
			} else if (verb === 'acquire') {
				if (leasesOk && slotId && !liveSlotIds.has(slotId)) continue;
				if (!key) continue;
				const rec = touch(key, role, unit, slotId, 'lease');
				if (typeof row.at === 'string') {
					rec.lastSeenAt = sanitizeOpt(row.at, 40);
					const ts = Date.parse(row.at);
					if (Number.isFinite(ts) && Number.isFinite(rec.cacheTtlMs)) {
						rec.cacheExpiresAt = new Date(ts + rec.cacheTtlMs).toISOString();
					}
				}
			}
		} else if (row.kind === 'handback') {
			const key = canonicalAgentKey(role, unit, null);
			if (key) {
				byAgent.delete(key);
				spawnAtByKey.delete(key);
			}
			if (unit) {
				const sKey = spawnAgentKey(role, unit, 0);
				if (sKey) {
					byAgent.delete(sKey);
					spawnAtByKey.delete(sKey);
				}
			}
		} else if (row.kind === 'unit-close') {
			if (!unit) continue;
			for (const [k, rec] of byAgent.entries()) {
				if (rec.unit === unit) {
					byAgent.delete(k);
					spawnAtByKey.delete(k);
				}
			}
		}
	}

	for (const l of liveLeases) {
		const slotId = sanitizeOpt(l.id, 64);
		const lRole = sanitizeOpt(l.role, 32);
		const lUnit = sanitizeOpt(l.unit, 32);
		const key = canonicalAgentKey(lRole, lUnit, slotId);
		if (!key) continue;
		const rec = touch(key, lRole, lUnit, slotId, 'lease');
		if (typeof l.session === 'string' && l.session) rec.session = sanitizeOpt(l.session, 64);
		if (typeof l.expiresAt === 'string') rec.leaseExpiresAt = sanitizeOpt(l.expiresAt, 40);
	}

	for (const [id, src] of Object.entries(contextSources)) {
		const cleanId = sanitizeOpt(id, 64) || id;
		let rec = byAgent.get(cleanId);
		if (!rec) {
			for (const candidate of byAgent.values()) {
				const ru = candidate.role && candidate.unit ? sanitizeOpt(`${candidate.role}:${candidate.unit}`, 64) : null;
				if (candidate.slotId === cleanId || (ru && ru === cleanId)) {
					rec = candidate;
					break;
				}
			}
		}
		if (!rec) rec = touch(cleanId, agentMeta[id]?.role, agentMeta[id]?.unit, null, 'context');
		const metered = readSafeContextMetrics(src, contextBase);
		if (metered.symlinkBlocked) symlinkBlocked = true;
		if (metered.ok) {
			rec.contextTokens = metered.tokens;
			rec.contextPct = rec.contextCapTokens > 0
				? Math.min(100, Math.round((metered.tokens / rec.contextCapTokens) * 100))
				: null;
			rec.contextGap = false;
			if (metered.cacheHitPct !== null) rec.cacheHitPct = metered.cacheHitPct;
		}
	}

	const agents = [];
	const allStale = [];
	for (const rec of byAgent.values()) {
		if (rec.source === 'spawn') {
			const ts = spawnAtByKey.get(rec.id);
			const isExpired = !Number.isFinite(ts) || (nowMs - ts) > spawnTtlMs;
			if (isExpired) {
				rec.status = 'stale';
				rec.stale = true;
				rec.livenessGap = true;
				rec.livenessGapReason = '[GAP] spawn-only event exceeded spawnTtlMs without lease or retirement event';
				allStale.push(rec);
				continue;
			}
		}
		agents.push(rec);
	}

	return {
		schemaVersion: GAP_TELEMETRY_SCHEMA_VERSION,
		spawnTtlMs,
		agents,
		staleAgents: allStale.slice(-MAX_STALE_SPAWNS),
		expiredSpawnCount: allStale.length,
		skippedLines: ev.skippedLines || 0,
		truncated: Boolean(ev.truncated),
		symlinkBlocked,
		readError: ev.readError || leasesEntry.readError || null,
	};
}

// ============================================================================
// 2. Offline PR gap + Safe Local SVG Sanitizer (reuses audits/visuals.mjs SVG_ACTIVE_RE
//    and safe-read.mjs O_NOFOLLOW + hasSymlinkAncestor + dev/ino + nlink===1)
// ============================================================================
export function resolveSafeLocalSvg(arg1, arg2, arg3) {
	let root;
	let requestedName;
	let opts;
	if (typeof arg2 === 'string') {
		root = arg1;
		requestedName = arg2;
		opts = isObject(arg3) ? arg3 : {};
	} else {
		requestedName = arg1;
		opts = isObject(arg2) ? arg2 : {};
		root = typeof opts.root === 'string'
			? opts.root
			: (typeof opts.repoRoot === 'string' ? opts.repoRoot : process.cwd());
	}

	const deny = (status, reason) => ({
		ok: false,
		status,
		reason,
		relPath: null,
		headers: Object.freeze({
			'content-type': 'text/plain; charset=utf-8',
			'cache-control': 'no-store',
			'x-content-type-options': 'nosniff',
		}),
		body: null,
	});

	const normRel = normalizeSafeSvgRel(requestedName);
	if (!normRel) {
		return deny(400, 'invalid svg path');
	}

	const rawScope = opts.currentPrDir !== undefined ? opts.currentPrDir : opts.allowedDir;
	let scopeDir = null;
	if (rawScope !== undefined && rawScope !== null) {
		scopeDir = normalizeSafeDirRel(rawScope);
		if (!scopeDir) {
			return deny(403, 'invalid allowed visual dir');
		}
		if (!normRel.startsWith(`${scopeDir}/`)) {
			return deny(403, 'visual outside current PR directory');
		}
	}

	const absRoot = path.resolve(root);
	const visualsDir = path.join(absRoot, 'docs', 'visuals');
	if (hasSymlinkAncestor(visualsDir, absRoot)) {
		return deny(403, 'symlink or hardlink blocked');
	}
	const dirCheck = checkPlainDir(visualsDir, absRoot);
	if (dirCheck.missing) return deny(404, 'svg not found');
	if (!dirCheck.ok) return deny(403, 'symlink or hardlink blocked');

	const maxBytes = Number.isFinite(opts.maxBytes) && opts.maxBytes > 0
		? Math.min(Math.floor(opts.maxBytes), MAX_SVG_BYTES)
		: MAX_SVG_BYTES;
	const fullPath = path.resolve(visualsDir, normRel);
	if (!isInsideRealDir(visualsDir, fullPath)) {
		return deny(400, 'invalid svg path');
	}

	let rawBuf;
	try {
		rawBuf = readBoundedFile(fullPath, { maxBytes, stopAt: absRoot });
		const realVis = fs.realpathSync.native(visualsDir);
		const realFull = fs.realpathSync.native(fullPath);
		if (!isInsideRealDir(realVis, realFull)) {
			return deny(403, 'symlink or hardlink blocked');
		}
		if (scopeDir) {
			const realScope = fs.realpathSync.native(path.join(visualsDir, scopeDir));
			if (!isInsideRealDir(realScope, realFull)) {
				return deny(403, 'visual outside current PR directory');
			}
		}
	} catch (err) {
		if (err instanceof SafeReadError) {
			if (err.code === 'MISSING_FILE') return deny(404, 'svg not found');
			if (err.code === 'FILE_OVERSIZE') return deny(413, 'svg exceeds byte cap');
			if (err.code === 'SYMLINK_REJECTED' || err.code === 'HARDLINK_REJECTED' || err.code === 'FILE_CHANGED') {
				return deny(403, 'symlink or hardlink blocked');
			}
			return deny(403, 'not a regular file');
		}
		return deny(403, 'symlink or hardlink blocked');
	}

	// R1.F2: reject UTF-16/UTF-32 BOMs, embedded NUL bytes, and invalid UTF-8 sequences before tag checks.
	if (
		(rawBuf.length >= 2 && ((rawBuf[0] === 0xff && rawBuf[1] === 0xfe) || (rawBuf[0] === 0xfe && rawBuf[1] === 0xff))) ||
		(rawBuf.length >= 4 && rawBuf[0] === 0x00 && rawBuf[1] === 0x00 && rawBuf[2] === 0xfe && rawBuf[3] === 0xff) ||
		rawBuf.includes(0x00)
	) {
		return deny(403, 'active content blocked under CSP');
	}
	let text;
	try {
		text = new TextDecoder('utf-8', { fatal: true }).decode(rawBuf);
	} catch {
		return deny(403, 'active content blocked under CSP');
	}
	if (text.startsWith('\uFEFF')) {
		text = text.slice(1);
	}
	const xmlDeclMatch = text.match(/^\s*<\?xml\b([^?]*)\?>/i);
	if (xmlDeclMatch && /\bencoding\s*=/i.test(xmlDeclMatch[1])) {
		const encMatch = xmlDeclMatch[1].match(/\bencoding\s*=\s*(?:"([^"]*)"|'([^']*)')/i);
		const enc = encMatch ? (encMatch[1] ?? encMatch[2] ?? '').trim().toLowerCase() : '';
		if (enc !== 'utf-8' && enc !== 'utf8') {
			return deny(403, 'active content blocked under CSP');
		}
	}

	if (!/<svg\b/i.test(text)) return deny(415, 'not an svg document');

	const docRel = `docs/visuals/${normRel}`;
	const visualFaults = bespokeVisualFaults({
		visualPaths: [docRel],
		version: '2.6.6',
		root: null,
		svgs: { [docRel]: text },
	});
	if (visualFaults.some((f) => f.includes('contains active content'))) {
		return deny(403, 'active content blocked under CSP');
	}

	const hasUnsafeStyleOrUse = (str) => {
		const styleRe = /<\s*(?:[A-Za-z_][\w.-]*:)?style\b[^>]*>([\s\S]*?)(?:<\/\s*(?:[A-Za-z_][\w.-]*:)?style\s*>|$)/gi;
		let m;
		while ((m = styleRe.exec(str)) !== null) {
			const css = m[1];
			if (/@import\b/i.test(css)) return true;
			const urlRe = /url\s*\(\s*(?:["']\s*)?([^)"']*)/gi;
			let um;
			while ((um = urlRe.exec(css)) !== null) {
				if (!um[1].trim().startsWith('#')) return true;
			}
		}
		const useRe = /<\s*(?:[A-Za-z_][\w.-]*:)?use\b([^>]*)>/gi;
		while ((m = useRe.exec(str)) !== null) {
			const attrs = m[1];
			const hrefRe = /(?:^|[\s/"'])(?:[A-Za-z_][\w.-]*:)?href\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+))/gi;
			let hm;
			while ((hm = hrefRe.exec(attrs)) !== null) {
				const val = (hm[1] ?? hm[2] ?? hm[3] ?? '').trim();
				if (val && !val.startsWith('#')) return true;
			}
		}
		return false;
	};

	const decoded = decodeHtmlEntities(text);
	const compact = decoded.replace(/[\x00-\x20\x7f]+/g, '');
	if (
		SVG_DOCTYPE_ENTITY_RE.test(text) ||
		SVG_DOCTYPE_ENTITY_RE.test(decoded) ||
		SVG_DOCTYPE_ENTITY_RE.test(compact) ||
		SVG_CDATA_RE.test(text) ||
		SVG_CDATA_RE.test(decoded) ||
		SVG_EVENT_ATTR_RE.test(text) ||
		SVG_EVENT_ATTR_RE.test(decoded) ||
		SVG_ACTIVE_TAG_RE.test(text) ||
		SVG_ACTIVE_TAG_RE.test(decoded) ||
		SVG_SMIL_TAG_RE.test(text) ||
		SVG_SMIL_TAG_RE.test(decoded) ||
		SVG_URI_SCHEME_RE.test(text) ||
		SVG_URI_SCHEME_RE.test(decoded) ||
		SVG_EXTERNAL_REF_RE.test(text) ||
		SVG_EXTERNAL_REF_RE.test(decoded) ||
		SVG_COMPACT_REF_RE.test(compact) ||
		SVG_SMIL_ATTR_RE.test(text) ||
		SVG_SMIL_ATTR_RE.test(decoded) ||
		SVG_SMIL_COMPACT_RE.test(compact) ||
		hasUnsafeStyleOrUse(text) ||
		hasUnsafeStyleOrUse(decoded)
	) {
		return deny(403, 'active content blocked under CSP');
	}

	return {
		ok: true,
		status: 200,
		reason: '',
		relPath: normRel,
		headers: Object.freeze({
			'content-type': 'image/svg+xml; charset=utf-8',
			'content-security-policy': "default-src 'none'; sandbox",
			'x-content-type-options': 'nosniff',
			'cache-control': 'no-store',
		}),
		body: text,
	};
}

export function readPrVisualsGap(root, opts = {}) {
	const rawScope = opts.currentPrDir !== undefined ? opts.currentPrDir : opts.allowedDir;
	if (opts.currentPrDir === null || rawScope === undefined || rawScope === null || (typeof rawScope === 'string' && !rawScope.trim())) {
		return {
			schemaVersion: GAP_TELEMETRY_SCHEMA_VERSION,
			gap: true,
			gapReason: '[GAP] visuals scope unset (currentPrDir/allowedDir required); offline PR poller writer absent (0 gh spawns)',
			scopeUnset: true,
			pr: null,
			prs: [],
			prDrawerUnlocked: false,
			visuals: [],
			truncated: false,
			relSvgCoveredBy: '#225-C6 (v2.6.1)',
			offlineOnly: true,
			symlinkBlocked: false,
		};
	}
	const scopeDir = normalizeSafeDirRel(rawScope);
	if (!scopeDir) {
		return {
			schemaVersion: GAP_TELEMETRY_SCHEMA_VERSION,
			gap: true,
			gapReason: '[GAP] visuals scope invalid; offline PR poller writer absent (0 gh spawns)',
			scopeUnset: true,
			pr: null,
			prs: [],
			prDrawerUnlocked: false,
			visuals: [],
			truncated: false,
			relSvgCoveredBy: '#225-C6 (v2.6.1)',
			offlineOnly: true,
			symlinkBlocked: false,
		};
	}

	const visuals = [];
	let symlinkBlocked = false;
	let truncated = false;
	let walkedEntries = 0;
	const absRoot = path.resolve(root);
	const visualsDir = path.join(absRoot, 'docs', 'visuals');
	const scopedAbsDir = path.join(visualsDir, scopeDir);
	const dirCheck = checkPlainDir(visualsDir, absRoot);
	const scopedCheck = dirCheck.ok ? checkPlainDir(scopedAbsDir, absRoot) : { ok: false, missing: true, symlinkBlocked: false };
	if (dirCheck.symlinkBlocked || scopedCheck.symlinkBlocked) {
		symlinkBlocked = true;
	} else if (dirCheck.ok && scopedCheck.ok) {
		const startDepth = scopeDir.split('/').length + 1;
		const walk = (absDir, relPrefix, depth) => {
			if (depth > MAX_VISUAL_DEPTH || truncated) return;
			let entries;
			try {
				entries = fs.readdirSync(absDir).sort();
			} catch {
				symlinkBlocked = true;
				return;
			}
			for (const name of entries) {
				walkedEntries += 1;
				if (walkedEntries > MAX_VISUALS_WALK_ENTRIES) {
					truncated = true;
					return;
				}
				const full = path.join(absDir, name);
				const rel = relPrefix ? `${relPrefix}/${name}` : name;
				if (hasSymlinkAncestor(full, absRoot)) {
					symlinkBlocked = true;
					continue;
				}
				let st;
				try {
					st = fs.lstatSync(full);
				} catch {
					symlinkBlocked = true;
					continue;
				}
				if (st.isSymbolicLink()) {
					symlinkBlocked = true;
					continue;
				}
				if (st.isDirectory()) {
					if (SAFE_PATH_SEGMENT_RE.test(name)) {
						walk(full, rel, depth + 1);
					}
					continue;
				}
				if (!normalizeSafeSvgRel(rel)) continue;
				const checked = resolveSafeLocalSvg(rel, { ...opts, root: absRoot, currentPrDir: scopeDir });
				if (checked.ok) {
					visuals.push({ name: rel, route: `/api/visuals/${rel}`, safe: true });
				} else if (checked.status === 403 && checked.reason.includes('symlink')) {
					symlinkBlocked = true;
				}
			}
		};
		walk(scopedAbsDir, scopeDir, startDepth);
	}

	return {
		schemaVersion: GAP_TELEMETRY_SCHEMA_VERSION,
		gap: true,
		gapReason: '[GAP] offline PR poller writer absent (0 gh spawns)',
		scopeUnset: false,
		pr: null,
		prs: [],
		prDrawerUnlocked: false,
		visuals,
		truncated,
		relSvgCoveredBy: '#225-C6 (v2.6.1)',
		offlineOnly: true,
		symlinkBlocked,
	};
}

// ============================================================================
// 3. Blind reviewer progress (activeLeases + approve.mjs log events via live-snapshot,
//    open-round sha16 slot files under kit-sweep-starts/<sha>/, 64 historical dir cap;
//    NEVER opens kit-sweep-rules.json or the K218 canary)
// ============================================================================
function readSingleStartDir(commonDir, shaName) {
	if (!SAFE_PATH_SEGMENT_RE.test(shaName)) {
		return { ok: false, started: 0, retries: 0, truncated: false, symlinkBlocked: false };
	}
	const absCommon = path.resolve(commonDir);
	const shaDir = path.join(absCommon, SWEEP_STARTS_DIR, shaName);
	const dCheck = checkPlainDir(shaDir, absCommon);
	if (dCheck.missing) {
		return { ok: false, started: 0, retries: 0, truncated: false, symlinkBlocked: false };
	}
	if (!dCheck.ok) {
		return { ok: false, started: 0, retries: 0, truncated: false, symlinkBlocked: dCheck.symlinkBlocked };
	}
	let files;
	try {
		files = fs.readdirSync(shaDir).sort();
	} catch {
		return { ok: false, started: 0, retries: 0, truncated: false, symlinkBlocked: true };
	}
	const filesTruncated = files.length > MAX_SWEEP_START_FILES;
	let symlinkBlocked = false;
	let started = 0;
	let retries = 0;
	for (const fileName of files.slice(0, MAX_SWEEP_START_FILES)) {
		if (!SAFE_PATH_SEGMENT_RE.test(fileName)) continue;
		const full = path.join(shaDir, fileName);
		if (hasSymlinkAncestor(full, absCommon)) {
			symlinkBlocked = true;
			continue;
		}
		let st;
		try {
			st = fs.lstatSync(full);
		} catch {
			symlinkBlocked = true;
			continue;
		}
		if (st.isSymbolicLink() || st.nlink !== 1) {
			symlinkBlocked = true;
			continue;
		}
		if (!st.isFile()) continue;
		if (fileName.endsWith('.retry')) retries += 1;
		else started += 1;
	}
	return { ok: true, started, retries, truncated: filesTruncated, symlinkBlocked };
}

function readSweepStartSlotsSafe(commonDir, openRoundShas = []) {
	if (!commonDir || typeof commonDir !== 'string') {
		return {
			startedSlots: 0,
			retrySlotFiles: 0,
			slotDirs: [],
			historicalRoundDirs: [],
			historicalRoundDirsCount: 0,
			historicalRoundDirsTruncated: false,
			truncated: false,
			symlinkBlocked: false,
		};
	}
	const absCommon = path.resolve(commonDir);
	const startsRoot = path.join(absCommon, SWEEP_STARTS_DIR);
	const check = checkPlainDir(startsRoot, absCommon);
	if (check.missing) {
		return {
			startedSlots: 0,
			retrySlotFiles: 0,
			slotDirs: [],
			historicalRoundDirs: [],
			historicalRoundDirsCount: 0,
			historicalRoundDirsTruncated: false,
			truncated: false,
			symlinkBlocked: false,
		};
	}
	if (!check.ok) {
		return {
			startedSlots: 0,
			retrySlotFiles: 0,
			slotDirs: [],
			historicalRoundDirs: [],
			historicalRoundDirsCount: 0,
			historicalRoundDirsTruncated: false,
			truncated: false,
			symlinkBlocked: true,
		};
	}

	let symlinkBlocked = false;
	let startedSlots = 0;
	let retrySlotFiles = 0;
	let truncated = false;
	const slotDirs = [];
	const openSet = new Set(openRoundShas);

	for (const shaName of openSet) {
		const res = readSingleStartDir(absCommon, shaName);
		if (res.symlinkBlocked) symlinkBlocked = true;
		if (res.truncated) truncated = true;
		if (res.ok) {
			startedSlots += res.started;
			retrySlotFiles += res.retries;
			slotDirs.push({ sha: sanitizeGapText(shaName, 64), started: res.started, retries: res.retries });
		}
	}

	let allEntries;
	try {
		allEntries = fs.readdirSync(startsRoot).sort();
	} catch {
		return {
			startedSlots,
			retrySlotFiles,
			slotDirs,
			historicalRoundDirs: [],
			historicalRoundDirsCount: 0,
			historicalRoundDirsTruncated: false,
			truncated,
			symlinkBlocked: true,
		};
	}
	const histNames = allEntries.filter((n) => !openSet.has(n) && SAFE_PATH_SEGMENT_RE.test(n));
	const histWithMtime = histNames.map((name) => {
		let mtimeMs = -1;
		try {
			const st = fs.lstatSync(path.join(startsRoot, name));
			if (!st.isSymbolicLink() && st.isDirectory() && Number.isFinite(st.mtimeMs)) {
				mtimeMs = st.mtimeMs;
			}
		} catch {
			mtimeMs = -1;
		}
		return { name, mtimeMs };
	});
	histWithMtime.sort((a, b) => (b.mtimeMs - a.mtimeMs) || a.name.localeCompare(b.name));
	const historicalRoundDirsTruncated = histWithMtime.length > MAX_SWEEP_START_DIRS;
	if (historicalRoundDirsTruncated) truncated = true;
	const historicalRoundDirs = [];
	for (const { name: shaName } of histWithMtime.slice(0, MAX_SWEEP_START_DIRS)) {
		const res = readSingleStartDir(absCommon, shaName);
		if (res.symlinkBlocked) symlinkBlocked = true;
		if (res.truncated) truncated = true;
		if (res.ok) {
			historicalRoundDirs.push({ sha: sanitizeGapText(shaName, 64), started: res.started, retries: res.retries });
		}
	}

	return {
		startedSlots,
		retrySlotFiles,
		slotDirs,
		historicalRoundDirs,
		historicalRoundDirsCount: histWithMtime.length,
		historicalRoundDirsTruncated,
		truncated,
		symlinkBlocked,
	};
}

export function readBlindReviewerProgress(commonDir, opts = {}) {
	const nowMs = Number.isFinite(opts.nowMs) ? opts.nowMs : Date.now();
	const snap = resolveLiveSnapshot({
		commonDir,
		common: commonDir,
		snapshot: opts.snapshot,
		nowMs,
		maxBytes: opts.maxBytes,
		laneStateMaxBytes: LANE_STATE_MAX_BYTES,
	});
	const app = snap.logs.sweepApprovals;
	const ev = snap.logs.events;
	const leasesEntry = snap.logs.leases;

	const byContract = new Map();
	const lineShas = Array.isArray(app.lineSha16s) ? app.lineSha16s : [];
	for (let i = 0; i < app.rows.length; i += 1) {
		const r = app.rows[i];
		const cKey = (typeof r.contractId === 'string' && r.contractId) ||
			(typeof r.contract === 'string' && r.contract) ||
			'__default__';
		let list = byContract.get(cKey);
		if (!list) {
			list = [];
			byContract.set(cKey, list);
		}
		list.push({ row: r, sha: typeof lineShas[i] === 'string' ? lineShas[i] : '' });
	}
	const openRoundShas = [];
	for (const entries of byContract.values()) {
		let lastOutcomeIdx = -1;
		for (let i = 0; i < entries.length; i += 1) {
			if (entries[i].row.kind === 'outcome') lastOutcomeIdx = i;
		}
		for (let i = lastOutcomeIdx + 1; i < entries.length; i += 1) {
			const { row: r, sha } = entries[i];
			const isClearing = (r.kind === 'decision' && r.decision === 'approved') || r.kind === 'owner-yes';
			if (isClearing && sha && !openRoundShas.includes(sha)) {
				openRoundShas.push(sha);
			}
		}
	}
	const starts = readSweepStartSlotsSafe(commonDir, openRoundShas);

	const leasesOk = Boolean(leasesEntry && leasesEntry.present && !leasesEntry.readError && !leasesEntry.symlinkBlocked && isObject(leasesEntry.data));
	const liveLeases = leasesOk && Array.isArray(leasesEntry.data.leases)
		? activeLeases(leasesEntry.data.leases, nowMs)
		: [];
	const reviewerLeases = [];
	for (const l of liveLeases) {
		if (!REVIEWER_ROLE_RE.test(String(l.role || ''))) continue;
		reviewerLeases.push({
			id: sanitizeOpt(l.id, 64),
			role: sanitizeOpt(l.role, 32),
			unit: sanitizeOpt(l.unit, 32),
			expiresAt: sanitizeOpt(l.expiresAt, 40),
		});
	}

	let spawnedReviewerEvents = 0;
	let handbackReviewerEvents = 0;
	for (const row of ev.rows) {
		if (!REVIEWER_ROLE_RE.test(String(row.role || ''))) continue;
		if (row.kind === 'spawn') spawnedReviewerEvents += 1;
		else if (row.kind === 'handback') handbackReviewerEvents += 1;
	}

	const countsByKind = { decision: 0, 'owner-yes': 0, retry: 0, outcome: 0, pause: 0, resume: 0, warning: 0, other: 0 };
	let approvalCount = 0;
	let refusedCount = 0;
	let lastApproval = null;
	let paused = false;
	let lastPause = null;
	let lastResume = null;
	const retries = [];
	const outcomes = [];

	for (const row of app.rows) {
		const kind = sanitizeOpt(row.kind, 32);
		if (!kind) continue;
		if (Object.hasOwn(countsByKind, kind)) countsByKind[kind] += 1;
		else countsByKind.other += 1;

		if (kind === 'decision') {
			const decision = sanitizeOpt(row.decision, 24);
			if (decision === 'approved') {
				approvalCount += 1;
				lastApproval = {
					time: sanitizeOpt(row.time, 40),
					kind,
					decision,
					contract: sanitizeContractName(row.contract),
					head: sanitizeOpt(row.head, 40),
					agents: Number.isInteger(row.agents) ? row.agents : null,
				};
			} else if (decision === 'refused') {
				refusedCount += 1;
			}
		} else if (kind === 'owner-yes') {
			approvalCount += 1;
			lastApproval = {
				time: sanitizeOpt(row.time, 40),
				kind,
				decision: 'owner-yes',
				contract: sanitizeContractName(row.contract),
				head: sanitizeOpt(row.head, 40),
				agents: Number.isInteger(row.agents) ? row.agents : null,
				roleOf: Array.isArray(row.roleOf) ? row.roleOf.filter((n) => Number.isInteger(n)) : null,
			};
		} else if (kind === 'retry') {
			retries.push({
				time: sanitizeOpt(row.time, 40),
				contract: sanitizeContractName(row.contract),
				role: Number.isInteger(row.role) ? row.role : null,
				crashed: sanitizeOpt(row.crashed, 64),
			});
		} else if (kind === 'outcome') {
			const roles = Array.isArray(row.roles)
				? row.roles.filter((r) => isObject(r)).map((r) => ({
					agent: sanitizeOpt(r.agent, 64),
					model: sanitizeOpt(r.model, 64),
					tokens: Number.isFinite(r.tokens) ? Math.round(r.tokens) : null,
					role: sanitizeOpt(r.role, 40),
					...(r.crashed ? { crashed: sanitizeOpt(r.crashed, 64) } : {}),
					...(r.crashedAlive ? { crashedAlive: true } : {}),
				}))
				: [];
			outcomes.push({
				time: sanitizeOpt(row.time, 40),
				contract: sanitizeContractName(row.contract),
				findings: Number.isInteger(row.findings) ? row.findings : null,
				real: Number.isInteger(row.real) ? row.real : null,
				duplicates: Number.isInteger(row.duplicates) ? row.duplicates : null,
				tokens: Number.isFinite(row.tokens) ? Math.round(row.tokens) : null,
				roles,
			});
		} else if (kind === 'pause') {
			paused = true;
			lastPause = {
				time: sanitizeOpt(row.time, 40),
				reason: sanitizeOpt(row.reason, 160),
			};
		} else if (kind === 'resume') {
			paused = false;
			lastPause = null;
			lastResume = {
				time: sanitizeOpt(row.time || row.at, 40),
				proof: sanitizeOpt(row.proof, 32),
			};
		}
	}

	return {
		schemaVersion: GAP_TELEMETRY_SCHEMA_VERSION,
		gap: false,
		gapReason: '',
		canaryNeverRead: true,
		activeReviewerLeases: reviewerLeases.length,
		spawnedReviewerEvents,
		handbackReviewerEvents,
		approvalCount,
		refusedCount,
		countsByKind,
		openRoundShas,
		startedSlots: starts.startedSlots,
		retrySlotFiles: starts.retrySlotFiles,
		slotDirs: starts.slotDirs,
		historicalRoundDirs: starts.historicalRoundDirs,
		historicalRoundDirsCount: starts.historicalRoundDirsCount,
		historicalRoundDirsTruncated: starts.historicalRoundDirsTruncated,
		retries,
		outcomes,
		paused,
		lastPause,
		lastResume,
		lastApprovalAt: lastApproval ? lastApproval.time : null,
		lastApprovalKind: lastApproval ? lastApproval.kind : null,
		lastContract: lastApproval ? lastApproval.contract : null,
		leases: reviewerLeases,
		skippedLines: (app.skippedLines || 0) + (ev.skippedLines || 0),
		truncated: Boolean(app.truncated || ev.truncated || starts.truncated),
		symlinkBlocked: Boolean(app.symlinkBlocked || ev.symlinkBlocked || leasesEntry.symlinkBlocked || starts.symlinkBlocked),
	};
}

// ============================================================================
// 4. Emitters (READ-ONLY): reads emitter events from kit-events.jsonl via live-snapshot
//    (verify-quick, coherence-audit, audit), bounded <= 400 B, SECRET_VALUE scrubbed.
//    NEVER writes or calls appendEventBestEffort().
// ============================================================================
function buildBoundedCheckEntry(row) {
	const base = {
		kind: sanitizeOpt(row.kind, 16),
		ok: Boolean(row.ok),
		faults: Number.isInteger(row.faults) ? row.faults : null,
		msg: sanitizeOpt(row.msg, 140),
		at: sanitizeOpt(row.at, 40),
	};
	if (Buffer.byteLength(JSON.stringify(base), 'utf8') <= CHECK_ROW_MAX_BYTES) return base;
	let cap = 100;
	while (cap >= 0) {
		const candidate = { ...base, msg: base.msg ? base.msg.slice(0, cap) : null };
		if (Buffer.byteLength(JSON.stringify(candidate), 'utf8') <= CHECK_ROW_MAX_BYTES) return candidate;
		cap -= 20;
	}
	return { ...base, msg: null };
}

export function readCheckTelemetry(commonDir, opts = {}) {
	const snap = resolveLiveSnapshot({
		commonDir,
		common: commonDir,
		snapshot: opts.snapshot,
		nowMs: opts.nowMs,
		maxBytes: opts.maxBytes,
		laneStateMaxBytes: LANE_STATE_MAX_BYTES,
	});
	const ev = snap.logs.events;
	const latest = { 'verify-quick': null, 'coherence-audit': null, audit: null, 'test-check': null, 'pre-pr-step6': null };
	for (const row of ev.rows) {
		const toolKey = (row.tool && Object.hasOwn(latest, row.tool))
			? row.tool
			: ((row.kind && Object.hasOwn(latest, row.kind)) ? row.kind : null);
		if (!toolKey) continue;
		latest[toolKey] = buildBoundedCheckEntry(row);
	}
	return {
		schemaVersion: GAP_TELEMETRY_SCHEMA_VERSION,
		readOnly: true,
		checks: latest,
		skippedLines: ev.skippedLines || 0,
		truncated: Boolean(ev.truncated),
		symlinkBlocked: Boolean(ev.symlinkBlocked),
		readError: ev.readError || null,
	};
}

// ============================================================================
// 5. #193 Live ETA (delegates directly to ./task-eta.mjs; gate log
//    kit-shadow-intake-193-eta-gate.jsonl supplies lastGateRow only,
//    not duration samples; calibrated estimates require caller [{seat8, c, minutes}])
// ============================================================================
export function readLiveEta(commonDir, opts = {}) {
	const absCommon = commonDir && typeof commonDir === 'string' ? path.resolve(commonDir) : null;
	const gateLog = absCommon
		? readSafeJsonl(path.join(absCommon, ETA_GATE_FILE), {
			maxBytes: MAX_GAP_LOG_BYTES,
			stopAt: absCommon,
			tailOnOversize: true,
		})
		: { rows: [], skippedLines: 0, truncated: false, symlinkBlocked: false, readError: null };

	const expectedSeat = typeof opts.expectedSeat === 'string' ? opts.expectedSeat : '';
	const c = Number.isInteger(opts.c) ? opts.c : 4;
	const rem = Number.isFinite(opts.rem) ? opts.rem : 1;
	const kind = opts.kind === 'sess' ? 'sess' : 'quota';
	const model = typeof opts.model === 'string' ? opts.model : '';

	const fromGate = gateLog.rows.filter(
		(r) => typeof r.seat8 === 'string' && Number.isInteger(r.c) && Number.isFinite(r.minutes) && r.minutes > 0,
	);
	const history = Array.isArray(opts.history) ? opts.history : fromGate;
	const hasSamples = history.length > 0;

	const estimate = estimateEta({ history, expectedSeat, c, rem, kind });
	const verified = verifyUniversalEtaNotice(estimate, { expectedSeat, c, rem, model });
	const lastGate = gateLog.rows.length ? gateLog.rows[gateLog.rows.length - 1] : null;

	return {
		schemaVersion: GAP_TELEMETRY_SCHEMA_VERSION,
		gap: !hasSamples,
		gapReason: hasSamples ? '' : '[GAP] no live seat-duration [{seat8, c, minutes}] samples available',
		status: verified.ok ? estimate.status : verified.status,
		ok: verified.ok,
		reason: verified.ok ? '' : sanitizeGapText(verified.reason || estimate.reason, 140),
		seat8: sanitizeOpt(estimate.seat8, 16),
		c: estimate.c,
		rem: estimate.rem,
		n: estimate.n,
		minSamples: MIN_SAMPLES,
		lowMin: verified.ok ? estimate.lowMin : null,
		highMin: verified.ok ? estimate.highMin : null,
		gateRowsCount: gateLog.rows.length,
		lastGateRow: lastGate ? {
			at: sanitizeOpt(lastGate.at, 40),
			label: sanitizeOpt(lastGate.label, 40),
			seat8: sanitizeOpt(lastGate.seat8, 16),
			c: Number.isInteger(lastGate.c) ? lastGate.c : null,
			status: sanitizeOpt(lastGate.status, 16),
			flagged: Boolean(lastGate.flagged),
		} : null,
		skippedLines: gateLog.skippedLines || 0,
		truncated: Boolean(gateLog.truncated),
		symlinkBlocked: Boolean(gateLog.symlinkBlocked),
		readError: gateLog.readError || null,
	};
}

// ============================================================================
// 6. DAG rollover queue (plan-graph.mjs W1..WN + laneState.lanes + MAX_LANES=4;
//    surfaces readLaneState faults: fault / error / symlinkBlocked)
// ============================================================================
function decodeLaneStateEntry(entry) {
	if (!entry || entry.missing) {
		return { state: null, fault: false, error: null, symlinkBlocked: false };
	}
	if (entry.symlinkBlocked) {
		return { state: null, fault: true, error: 'kit-lane-state.json is a symlink or non-file', symlinkBlocked: true };
	}
	if (entry.readError) {
		if (entry.readError === 'INVALID_JSON') {
			return { state: null, fault: true, error: 'kit-lane-state.json is corrupt JSON', symlinkBlocked: false };
		}
		if (entry.readError === 'FILE_OVERSIZE') {
			return { state: null, fault: true, error: `kit-lane-state.json exceeds ${LANE_STATE_MAX_BYTES} bytes`, symlinkBlocked: false };
		}
		if (entry.readError === 'NOT_REGULAR_FILE') {
			return { state: null, fault: true, error: 'kit-lane-state.json is a symlink or non-file', symlinkBlocked: false };
		}
		return { state: null, fault: true, error: sanitizeGapText(entry.readError, 160) || 'kit-lane-state.json unreadable', symlinkBlocked: false };
	}
	if (Number.isFinite(entry.bytes) && entry.bytes > LANE_STATE_MAX_BYTES) {
		return { state: null, fault: true, error: `kit-lane-state.json exceeds ${LANE_STATE_MAX_BYTES} bytes`, symlinkBlocked: false };
	}
	const doc = entry.data;
	if (!isObject(doc) || !Number.isInteger(doc.epoch) || doc.epoch < 0) {
		return { state: null, fault: true, error: 'kit-lane-state.json has invalid schema', symlinkBlocked: false };
	}
	return { state: doc, fault: false, error: null, symlinkBlocked: false };
}

export function readDagRolloverQueue(root, commonDir, opts = {}) {
	const planRel = typeof opts.planPath === 'string' ? opts.planPath : null;
	let parsedUnits = [];
	let symlinkBlocked = false;
	if (planRel && root) {
		const planRaw = readContainedText(root, planRel, MAX_GAP_LOG_BYTES, root);
		symlinkBlocked = planRaw.symlinkBlocked;
		if (planRaw.ok) {
			parsedUnits = parsePlanUnits(planRaw.text) || [];
		}
	}

	const snap = resolveLiveSnapshot({
		commonDir,
		common: commonDir,
		snapshot: opts.snapshot,
		nowMs: opts.nowMs,
		maxBytes: opts.maxBytes,
		laneStateMaxBytes: LANE_STATE_MAX_BYTES,
	});
	const laneDecoded = decodeLaneStateEntry(snap.logs.laneState);
	const laneState = laneDecoded.state;
	const laneFault = laneDecoded.fault;
	const laneError = laneDecoded.error;
	if (laneDecoded.symlinkBlocked) symlinkBlocked = true;

	const byId = new Map(parsedUnits.map((u) => [u.id.toUpperCase(), u]));
	const waveOf = new Map();
	const computeWave = (id, visiting = new Set()) => {
		if (waveOf.has(id)) return waveOf.get(id);
		if (visiting.has(id)) return 1;
		visiting.add(id);
		const u = byId.get(id);
		if (!u || !u.after || u.after.length === 0) {
			waveOf.set(id, 1);
			return 1;
		}
		let maxDep = 0;
		for (const dep of u.after) {
			maxDep = Math.max(maxDep, computeWave(dep.toUpperCase(), visiting));
		}
		const w = maxDep + 1;
		waveOf.set(id, w);
		return w;
	};

	const laneRecords = laneState && isObject(laneState.lanes)
		? Object.values(laneState.lanes).filter((l) => isObject(l))
		: [];
	const activeByFile = new Map();
	const activeByLaneId = new Map();
	const activeLanes = [];
	for (const l of laneRecords) {
		const lid = sanitizeOpt(l.lane, 32);
		if (!lid) continue;
		const files = Array.isArray(l.files) ? l.files.map(normRelSlash).filter(Boolean) : [];
		activeByLaneId.set(lid.toUpperCase(), lid);
		for (const f of files) activeByFile.set(f, lid);
		activeLanes.push({
			lane: lid,
			role: sanitizeOpt(l.role, 32),
			status: sanitizeOpt(l.status, 24) || 'active',
			filesCount: files.length,
			lookahead: Number.isInteger(l.lookahead) ? l.lookahead : 0,
		});
	}

	const chains = Array.from({ length: MAX_LANES }, (_, idx) => ({
		lane: idx + 1,
		units: [],
	}));

	const ordered = [...parsedUnits].sort((a, b) => computeWave(a.id.toUpperCase()) - computeWave(b.id.toUpperCase()));
	ordered.forEach((u, i) => {
		const wave = computeWave(u.id.toUpperCase());
		const slot = i % MAX_LANES;
		let activeLaneId = activeByLaneId.get(u.id.toUpperCase()) || null;
		if (!activeLaneId && u.files) {
			for (const f of u.files) {
				const hit = activeByFile.get(normRelSlash(f));
				if (hit) { activeLaneId = hit; break; }
			}
		}
		chains[slot].units.push({
			id: sanitizeGapText(u.id, 32),
			wave: `W${wave}`,
			after: u.after.map((d) => sanitizeGapText(d, 32)),
			activeLaneId,
			nextUnitId: null,
		});
	});

	for (const chain of chains) {
		for (let i = 0; i < chain.units.length - 1; i += 1) {
			chain.units[i].nextUnitId = chain.units[i + 1].id;
		}
	}

	return {
		schemaVersion: GAP_TELEMETRY_SCHEMA_VERSION,
		maxLanes: MAX_LANES,
		totalUnits: ordered.length,
		activeLanes,
		chains,
		fault: laneFault,
		error: laneError,
		symlinkBlocked,
	};
}

// ============================================================================
// 7. "Needs you" + owner-act passkey URL helpers (shared with Wave 3 U6 board.mjs)
//    Allows ONLY http://localhost:<port> (47831) or https://<tailscaleHost> (*.ts.net)
// ============================================================================
export function validateOwnerActUrl(rawUrl, opts = {}) {
	const invalid = (reason) => ({ ok: false, url: null, origin: null, mode: null, reason });
	if (typeof rawUrl !== 'string' || !rawUrl.trim()) {
		return invalid('owner-act URL is empty');
	}
	const trimmed = rawUrl.trim();
	if (/[\x00-\x1f\x7f\s]/.test(trimmed)) {
		return invalid('owner-act URL contains control or whitespace characters');
	}
	let parsed;
	try {
		parsed = new URL(trimmed);
	} catch {
		return invalid('owner-act URL is malformed');
	}
	if (parsed.username || parsed.password) {
		return invalid('owner-act URL must not contain credentials');
	}
	if (parsed.pathname !== '/' || parsed.search !== '' || parsed.hash !== '') {
		return invalid('owner-act URL must not contain a path, query, or hash');
	}
	if (parsed.hostname.endsWith('.')) {
		return invalid('owner-act URL must not use a trailing-dot host');
	}
	const expectedPort = Number.isInteger(opts.port) && opts.port >= 1024 && opts.port <= 65535
		? opts.port
		: DEFAULT_APPROVE_PORT;

	if (parsed.protocol === 'http:') {
		if (parsed.hostname.toLowerCase() !== 'localhost') {
			return invalid('HTTP owner-act URL must use localhost');
		}
		const portNum = parsed.port ? Number(parsed.port) : -1;
		if (portNum !== expectedPort) {
			return invalid(`HTTP localhost owner-act URL must use port ${expectedPort}`);
		}
		const origin = `http://localhost:${expectedPort}`;
		return { ok: true, url: origin, origin, mode: 'localhost', reason: '' };
	}

	if (parsed.protocol === 'https:') {
		const tsHost = normalizeTailscaleHost(parsed.hostname);
		if (!tsHost) {
			return invalid('HTTPS owner-act URL must use a *.ts.net Tailscale host');
		}
		if (parsed.port !== '') {
			return invalid('HTTPS Tailscale owner-act URL must use default port 443');
		}
		const origin = `https://${tsHost}`;
		return { ok: true, url: origin, origin, mode: 'tailscale', reason: '' };
	}

	return invalid('owner-act URL must use http://localhost:<port> or https://<host>.ts.net');
}

export function resolveOwnerActUrl(opts = {}) {
	const cfg = isObject(opts) ? opts : {};
	const port = Number.isInteger(cfg.port) && cfg.port >= 1024 && cfg.port <= 65535
		? cfg.port
		: DEFAULT_APPROVE_PORT;
	const localOrigin = `http://localhost:${port}`;
	let rawTs = typeof cfg.tailscaleHost === 'string' ? cfg.tailscaleHost : null;
	if (!rawTs && typeof cfg.approveConfigDir === 'string' && cfg.approveConfigDir) {
		const absCfgDir = path.resolve(cfg.approveConfigDir);
		const cfgRes = readSafeJson(path.join(absCfgDir, 'kit-approve-config.json'), {
			maxBytes: 16 * 1024,
			stopAt: absCfgDir,
			scrub: false,
		});
		if (cfgRes.present && !cfgRes.readError && isObject(cfgRes.data) && !Object.keys(cfgRes.data).some((k) => /funnel/i.test(k))) {
			rawTs = typeof cfgRes.data.tailscaleHost === 'string' ? cfgRes.data.tailscaleHost : null;
		}
	}
	const tsHost = normalizeTailscaleHost(rawTs);
	const tailscaleOrigin = tsHost ? `https://${tsHost}` : null;
	const passkeyOrigin = tailscaleOrigin || localOrigin;
	const passkeyOrigins = tailscaleOrigin ? [localOrigin, tailscaleOrigin] : [localOrigin];

	if (typeof cfg.url === 'string') {
		const checked = validateOwnerActUrl(cfg.url, { port });
		if (!checked.ok) {
			return {
				ok: false,
				url: null,
				origin: null,
				port,
				localOrigin,
				tailscaleOrigin: null,
				passkeyOrigin: null,
				passkeyOrigins: [],
				mode: null,
				reason: checked.reason,
			};
		}
		return {
			ok: true,
			url: checked.url,
			origin: checked.origin,
			port,
			localOrigin,
			tailscaleOrigin,
			passkeyOrigin: checked.origin,
			passkeyOrigins,
			mode: checked.mode,
			reason: '',
		};
	}

	return {
		ok: true,
		url: passkeyOrigin,
		origin: passkeyOrigin,
		port,
		localOrigin,
		tailscaleOrigin,
		passkeyOrigin,
		passkeyOrigins,
		mode: tailscaleOrigin ? 'tailscale' : 'localhost',
		reason: '',
	};
}

function readValidatedAsksLedger(absRoot, maxBytes = MAX_GAP_LOG_BYTES) {
	if (!absRoot || typeof absRoot !== 'string') {
		return { rows: [], skippedLines: 0, truncated: false, symlinkBlocked: false, readError: null };
	}
	const cap = Number.isFinite(maxBytes) && maxBytes > 0
		? Math.min(Math.floor(maxBytes), MAX_GAP_LOG_BYTES)
		: MAX_GAP_LOG_BYTES;
	const ledgerDir = path.join(absRoot, 'docs', 'ledger');
	if (hasSymlinkAncestor(ledgerDir, absRoot)) {
		return { rows: [], skippedLines: 0, truncated: false, symlinkBlocked: true, readError: null };
	}
	const asksPath = path.join(ledgerDir, LEDGER_FILES.asks);
	let text;
	try {
		text = readBoundedText(asksPath, { maxBytes: cap, stopAt: absRoot });
	} catch (err) {
		if (err instanceof SafeReadError) {
			if (err.code === 'MISSING_FILE') {
				return { rows: [], skippedLines: 0, truncated: false, symlinkBlocked: false, readError: null };
			}
			if (err.code === 'SYMLINK_REJECTED' || err.code === 'HARDLINK_REJECTED') {
				return { rows: [], skippedLines: 0, truncated: false, symlinkBlocked: true, readError: null };
			}
			if (err.code === 'FILE_OVERSIZE') {
				return { rows: [], skippedLines: 0, truncated: true, symlinkBlocked: false, readError: 'FILE_OVERSIZE' };
			}
			return { rows: [], skippedLines: 0, truncated: false, symlinkBlocked: false, readError: err.code };
		}
		return { rows: [], skippedLines: 0, truncated: false, symlinkBlocked: false, readError: 'READ_FAULT' };
	}

	try {
		const realRoot = fs.realpathSync.native(absRoot);
		const realFile = fs.realpathSync.native(asksPath);
		if (!isInsideRealDir(realRoot, realFile)) {
			return { rows: [], skippedLines: 0, truncated: false, symlinkBlocked: true, readError: null };
		}
	} catch {
		return { rows: [], skippedLines: 0, truncated: false, symlinkBlocked: false, readError: 'FILE_CHANGED' };
	}

	// Newline-terminated lines only so an in-progress torn trailing write is safely ignored.
	const lastNl = text.lastIndexOf('\n');
	const complete = lastNl >= 0 ? text.slice(0, lastNl) : '';
	const rows = [];
	let skippedLines = 0;
	for (const raw of complete.split('\n')) {
		const line = raw.replace(/\r$/, '');
		if (!line.trim()) continue;
		let parsed;
		try {
			parsed = JSON.parse(line);
		} catch {
			skippedLines += 1;
			continue;
		}
		if (!isObject(parsed) || Buffer.byteLength(line, 'utf8') > ROW_MAX_BYTES || !validateLedgerRow('asks', parsed).ok) {
			skippedLines += 1;
			continue;
		}
		rows.push(parsed);
	}
	return { rows, skippedLines, truncated: false, symlinkBlocked: false, readError: null };
}

export function buildPasskeyLink(kind, rawCmd, opts = {}) {
	const allowedKinds = new Set(APPROVE_KINDS);
	const resolved = resolveOwnerActUrl(opts);
	const cleanKind = typeof kind === 'string' ? kind.trim() : '';
	const rawStr = typeof rawCmd === 'string' ? rawCmd : '';
	const hasControlOrNewline = /[\r\n\x00-\x1f\x7f]/.test(rawStr);
	const cmdStr = rawStr.trim();
	const args = cmdStr ? cmdStr.split(/\s+/).filter(Boolean) : [];
	let kindShapeOk = false;

	if (cleanKind === 'owner-act') {
		kindShapeOk = args.length > 0 && OWNER_ACT_RE.test(cmdStr);
	} else if (cleanKind === 'run-script' || cleanKind === 'test-scope') {
		const prog = args.length ? path.posix.basename(args[0].replace(/\\/g, '/')).toLowerCase().replace(/\.exe$/, '') : '';
		const rest = args.slice(1);
		const hasBarredNodeFlag = rest.some((a) => {
			const lower = a.toLowerCase();
			for (const f of NODE_BARRED_FLAGS) {
				if (a === f || lower === f || a.startsWith(`${f}=`) || lower.startsWith(`${f}=`)) {
					return true;
				}
			}
			return false;
		});
		const hasOptionTerminator = rest.includes('--');
		const hasScriptFile = rest.some((a) => !a.startsWith('-') && SCRIPT_EXT_RE.test(a) && !path.posix.isAbsolute(a));
		kindShapeOk = (prog === 'node' || prog === 'nodejs') &&
			!hasBarredNodeFlag &&
			!hasOptionTerminator &&
			hasScriptFile &&
			(cleanKind === 'test-scope' ? rest[0] === '--test' && rest.length >= 2 : rest.length >= 1);
	}

	const cmdSafe = !hasControlOrNewline &&
		args.length > 0 &&
		kindShapeOk &&
		!BANNED_APPROVE_CMD_RE.test(rawStr) &&
		args.every((a) => SAFE_CLI_ARG_RE.test(a));
	const eligible = resolved.ok === true && allowedKinds.has(cleanKind) && cmdSafe;
	return {
		eligible,
		mode: eligible ? 'passkey-link' : 'pc-only',
		boardMethod: 'GET',
		mutatesBoard: false,
		ownerActUrl: eligible ? resolved.passkeyOrigin : null,
		passkeyOrigin: eligible ? resolved.passkeyOrigin : null,
		passkeyOrigins: eligible ? resolved.passkeyOrigins : [],
		tailscaleOrigin: eligible ? resolved.tailscaleOrigin : null,
		cliCommand: eligible ? `node kit-approve.cjs approve --kind ${cleanKind} -- ${args.join(' ')}` : null,
	};
}

export function buildNeedsYouPasskeyLinks(root, commonDir, opts = {}) {
	const allowedKinds = [...APPROVE_KINDS];
	const resolved = resolveOwnerActUrl(opts);
	const absRoot = root && typeof root === 'string' ? path.resolve(root) : null;
	let ledgerParsed;
	if (Array.isArray(opts.asks)) {
		const meta = isObject(opts.asksMeta) ? opts.asksMeta : {};
		ledgerParsed = {
			rows: opts.asks.filter((r) => isObject(r) && validateLedgerRow('asks', r).ok),
			skippedLines: Number.isInteger(meta.skippedLines) && meta.skippedLines >= 0 ? meta.skippedLines : 0,
			truncated: Boolean(meta.truncated),
			symlinkBlocked: Boolean(meta.symlinkBlocked),
			readError: typeof meta.readError === 'string' ? meta.readError : null,
		};
	} else {
		ledgerParsed = readValidatedAsksLedger(absRoot, opts.maxBytes);
	}

	const snap = resolveLiveSnapshot({
		commonDir,
		common: commonDir,
		snapshot: opts.snapshot,
		nowMs: opts.nowMs,
		maxBytes: opts.maxBytes,
		laneStateMaxBytes: LANE_STATE_MAX_BYTES,
	});
	const ev = snap.logs.events;
	const askEvents = ev.rows.filter((r) => r.kind === 'ask');

	const asks = [];
	for (const r of ledgerParsed.rows) {
		if (!isObject(r)) continue;
		asks.push({
			id: sanitizeOpt(r.id, 64) || `ask-${asks.length + 1}`,
			build: sanitizeOpt(r.build, 32),
			ts: sanitizeOpt(r.ts, 40),
			evRef: sanitizeOpt(r.evRef, 64),
			kind: sanitizeOpt(r.kind, 32),
			askSha256: sanitizeOpt(r.askSha256, 64),
			summary: sanitizeGapText(r.rootCause || 'Historical ledger ask', 140),
			mode: 'pc-only',
			boardMethod: 'GET',
			mutatesBoard: false,
			ownerActUrl: null,
			passkeyOrigin: null,
			passkeyOrigins: [],
			tailscaleOrigin: null,
			cliCommand: null,
		});
	}

	const pendingRequests = Array.isArray(opts.pendingRequests) ? opts.pendingRequests : [];
	const passkeyLinks = pendingRequests.filter((r) => isObject(r)).map((r, idx) => {
		const link = buildPasskeyLink(r.kind, r.cmd, opts);
		return {
			id: sanitizeOpt(r.id, 64) || `req-${idx + 1}`,
			summary: sanitizeGapText(r.summary || 'Owner approval required', 140),
			...link,
		};
	});

	const gapReason = resolved.ok
		? '[GAP] docs/ledger/asks.jsonl is historical (no open/resolved status or passkey cmd)'
		: `[GAP] explicit ownerActUrl invalid (${sanitizeGapText(resolved.reason, 80)}); docs/ledger/asks.jsonl is historical`;

	return {
		schemaVersion: GAP_TELEMETRY_SCHEMA_VERSION,
		boardReadOnly: true,
		boardMethod: 'GET',
		ownerActUrl: resolved.ok ? resolved.passkeyOrigin : null,
		passkeyOrigin: resolved.ok ? resolved.passkeyOrigin : null,
		passkeyOrigins: resolved.ok ? resolved.passkeyOrigins : [],
		tailscaleOrigin: resolved.ok ? resolved.tailscaleOrigin : null,
		allowedKinds,
		totalAsks: asks.length,
		askEventCount: askEvents.length,
		openCount: null,
		openCountGap: true,
		gapReason,
		asks,
		passkeyLinks,
		skippedLines: (ledgerParsed.skippedLines || 0) + (ev.skippedLines || 0),
		truncated: Boolean(ledgerParsed.truncated || ev.truncated),
		symlinkBlocked: Boolean(ledgerParsed.symlinkBlocked || ev.symlinkBlocked),
		readError: ledgerParsed.readError || ev.readError || null,
	};
}

/**
 * Unified read-only gap-telemetry snapshot builder. Accepts either an options object
 * ({ root, repoRoot, commonDir, common, snapshot, nowMs, ... }) or positional (root, commonDir, opts).
 * Shares one single-pass live-snapshot across all 7 areas via resolveLiveSnapshot.
 */
export function buildGapTelemetry(arg1 = {}, arg2 = undefined, arg3 = undefined) {
	let root;
	let commonDir;
	let opts;
	if (typeof arg1 === 'string') {
		root = arg1;
		commonDir = typeof arg2 === 'string' ? arg2 : path.join(root, '.git');
		opts = isObject(arg3) ? arg3 : {};
	} else {
		opts = isObject(arg1) ? arg1 : {};
		root = typeof opts.root === 'string'
			? opts.root
			: (typeof opts.repoRoot === 'string' ? opts.repoRoot : process.cwd());
		commonDir = typeof opts.commonDir === 'string'
			? opts.commonDir
			: (typeof opts.common === 'string' ? opts.common : path.join(root, '.git'));
	}

	const nowMs = Number.isFinite(opts.nowMs) ? opts.nowMs : Date.now();
	const snapshot = resolveLiveSnapshot({
		commonDir,
		common: commonDir,
		snapshot: opts.snapshot,
		nowMs,
		maxBytes: opts.maxBytes,
		laneStateMaxBytes: LANE_STATE_MAX_BYTES,
	});
	const sharedOpts = { ...opts, snapshot, nowMs };
	const needsYouOpts = {
		...(Array.isArray(opts.asks) ? { asks: opts.asks } : {}),
		...(isObject(opts.asksMeta) ? { asksMeta: opts.asksMeta } : {}),
		...(isObject(opts.needsYou) ? opts.needsYou : {}),
		snapshot,
		nowMs,
	};

	return {
		schemaVersion: GAP_TELEMETRY_SCHEMA_VERSION,
		readOnly: true,
		method: 'GET',
		boardMethod: 'GET',
		rollbackLatchPath: null,
		agentTelemetry: readAgentTelemetry(root, commonDir, sharedOpts),
		prVisuals: readPrVisualsGap(root, isObject(opts.visuals) ? opts.visuals : {}),
		blindReviewers: readBlindReviewerProgress(commonDir, sharedOpts),
		checkTelemetry: readCheckTelemetry(commonDir, sharedOpts),
		liveEta: readLiveEta(commonDir, isObject(opts.eta) ? opts.eta : {}),
		dagRollover: readDagRolloverQueue(root, commonDir, sharedOpts),
		needsYouPasskey: buildNeedsYouPasskeyLinks(root, commonDir, needsYouOpts),
	};
}

export function buildGapTelemetrySnapshot(root, commonDir, opts = {}) {
	return buildGapTelemetry(root, commonDir, opts);
}

export const GAP_TELEMETRY_STREAM_DESCRIPTOR = Object.freeze({
	id: 'gapTelemetry',
	key: 'gapTelemetry',
	schemaVersion: GAP_TELEMETRY_SCHEMA_VERSION,
	readOnly: true,
	method: 'GET',
	boardMethod: 'GET',
	rollbackLatchPath: null,
	relSvgCoveredBy: '#225-C6 (v2.6.1)',
	build: buildGapTelemetry,
	read: (root, commonDir, opts = {}) => buildGapTelemetry(root, commonDir, opts),
});

export function main(argv = process.argv.slice(2)) {
	const flag = (name) => {
		const i = argv.indexOf(name);
		return i >= 0 && i + 1 < argv.length ? argv[i + 1] : null;
	};
	const root = path.resolve(flag('--root') || process.cwd());
	const commonDir = flag('--common') ? path.resolve(flag('--common')) : path.join(root, '.git');
	const svgName = flag('--svg');
	const allowedDir = flag('--allowed-dir');
	const section = flag('--section');

	if (svgName !== null) {
		const svgOpts = { root, ...(allowedDir ? { allowedDir } : {}) };
		const res = resolveSafeLocalSvg(svgName, svgOpts);
		process.stdout.write(`${JSON.stringify({ ok: res.ok, status: res.status, reason: res.reason, relPath: res.relPath, headers: res.headers })}\n`);
		return res.ok ? 0 : 2;
	}

	const snap = buildGapTelemetry({ root, commonDir, planPath: flag('--plan') });
	if (section !== null) {
		const valid = ['agentTelemetry', 'prVisuals', 'blindReviewers', 'checkTelemetry', 'liveEta', 'dagRollover', 'needsYouPasskey'];
		if (!valid.includes(section)) {
			process.stderr.write(`unknown section: ${sanitizeGapText(section, 40)}\n`);
			return 2;
		}
		process.stdout.write(`${JSON.stringify(snap[section], null, 2)}\n`);
		return 0;
	}
	process.stdout.write(`${JSON.stringify(snap, null, 2)}\n`);
	return 0;
}

if (runDirectly(import.meta.url)) {
	process.exitCode = main();
}
