#!/usr/bin/env node
// Strictly read-only live agent telemetry auto-discovery (v2.7.2 U10, CLASS-B-1).
// Uses safe-read.mjs (O_NOFOLLOW + 512 KiB cap + ancestor symlink/junction check)
// and kit-tools-util-core.mjs shadowRedact. Zero writes, zero child processes, pure ASCII.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
	SAFE_READ_MAX_BYTES,
	hasSymlinkAncestor,
	readBoundedText,
} from './safe-read.mjs';
import { shadowRedact } from './kit-tools-util-core.mjs';

export const DISCOVER_MAX_BYTES = SAFE_READ_MAX_BYTES;
export const DISCOVER_MAX_FILES = 16;
export const DISCOVER_MAX_DEPTH = 3;
export const DEFAULT_CONTEXT_CAP_TOKENS = 200000;

const TELEMETRY_EXT_RE = /\.(?:jsonl|json)$/i;
const SESSION_SUBDIRS = Object.freeze([
	'kit-agent-sessions',
	'kit-sessions',
]);

const isObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const toFiniteNum = (v) => (typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : null);

function encodeClaudeProjectSlug(rootDir) {
	if (typeof rootDir !== 'string' || !rootDir.trim()) return null;
	const resolved = path.resolve(rootDir);
	const slug = resolved.replace(/[:\\/]+/g, '-').replace(/^-+|-+$/g, '');
	return slug || null;
}

function defaultSearchDirs(opts = {}) {
	const dirs = [];
	const seen = new Set();
	const push = (d) => {
		if (typeof d !== 'string' || !d.trim()) return;
		const abs = path.resolve(d);
		const key = (opts.platform || process.platform) === 'win32' ? abs.toLowerCase() : abs;
		if (seen.has(key)) return;
		seen.add(key);
		dirs.push(abs);
	};

	if (Array.isArray(opts.dirs)) {
		for (const d of opts.dirs) push(d);
		return dirs;
	}

	if (typeof opts.commonDir === 'string' && opts.commonDir.trim()) {
		for (const sub of SESSION_SUBDIRS) push(path.join(opts.commonDir, sub));
	}
	if (typeof opts.root === 'string' && opts.root.trim()) {
		for (const sub of SESSION_SUBDIRS) push(path.join(opts.root, '.kit', sub));
		push(path.join(opts.root, '.claude', 'sessions'));
		const env = isObject(opts.env) ? opts.env : process.env;
		const home = opts.claudeHome
			|| (typeof env.CLAUDE_HOME === 'string' && env.CLAUDE_HOME.trim() ? env.CLAUDE_HOME.trim() : null)
			|| (opts.includeGlobalHome === true ? (env.HOME || env.USERPROFILE || os.homedir()) : null);
		if (typeof home === 'string' && home.trim()) {
			const slug = encodeClaudeProjectSlug(opts.root);
			if (slug) push(path.join(home, '.claude', 'projects', slug));
		}
	}
	return dirs;
}

function sanitizeId(raw, fallback) {
	const clean = shadowRedact(raw, 64, fallback);
	return clean || fallback;
}

function sanitizeModel(raw) {
	if (typeof raw !== 'string' || !raw.trim()) return null;
	return shadowRedact(raw, 64, null);
}

function sanitizeTimestamp(raw) {
	if (typeof raw !== 'string' || !raw.trim()) return null;
	const s = shadowRedact(raw, 40, null);
	if (!s) return null;
	return Number.isFinite(Date.parse(s)) ? s : null;
}

function extractUsageFromObject(obj) {
	if (!isObject(obj)) return null;
	const msg = isObject(obj.message) ? obj.message : null;
	const usage = isObject(obj.usage)
		? obj.usage
		: (msg && isObject(msg.usage) ? msg.usage : null);

	const inputTokens = usage ? toFiniteNum(usage.input_tokens) : toFiniteNum(obj.input_tokens);
	const cacheReadTokens = usage ? toFiniteNum(usage.cache_read_input_tokens) : toFiniteNum(obj.cache_read_input_tokens);
	const cacheCreateTokens = usage ? toFiniteNum(usage.cache_creation_input_tokens) : toFiniteNum(obj.cache_creation_input_tokens);
	const explicitContextTokens = toFiniteNum(obj.contextTokens)
		?? toFiniteNum(obj.context_tokens)
		?? toFiniteNum(obj.total_tokens)
		?? (usage ? (toFiniteNum(usage.contextTokens) ?? toFiniteNum(usage.total_tokens)) : null);
	const explicitContextPct = toFiniteNum(obj.contextPct) ?? toFiniteNum(obj.context_pct);
	const explicitCacheHitPct = toFiniteNum(obj.cacheHitPct) ?? toFiniteNum(obj.cache_hit_pct);
	const rawModel = (msg && typeof msg.model === 'string' && msg.model)
		|| (typeof obj.model === 'string' && obj.model)
		|| null;

	const hasAnyToken = inputTokens !== null || cacheReadTokens !== null || cacheCreateTokens !== null || explicitContextTokens !== null;
	if (!hasAnyToken && explicitContextPct === null && explicitCacheHitPct === null) {
		return null;
	}

	const totalInput = (inputTokens ?? 0) + (cacheReadTokens ?? 0) + (cacheCreateTokens ?? 0);
	const contextTokens = explicitContextTokens !== null
		? Math.round(explicitContextTokens)
		: (hasAnyToken ? Math.round(totalInput) : null);

	let cacheHitPct = explicitCacheHitPct !== null ? Math.min(100, Math.round(explicitCacheHitPct)) : null;
	if (cacheHitPct === null && cacheReadTokens !== null && totalInput > 0) {
		cacheHitPct = Math.min(100, Math.round((cacheReadTokens / totalInput) * 100));
	}

	const cap = toFiniteNum(obj.contextCapTokens) ?? toFiniteNum(obj.context_cap_tokens);
	const rawId = obj.sessionId || obj.session_id || obj.agentId || obj.id || null;
	const rawTs = obj.timestamp || obj.updatedAt || obj.at || null;

	return {
		rawId,
		rawModel,
		rawTs,
		contextTokens,
		explicitContextPct,
		cacheHitPct,
		contextCapTokens: cap && cap > 0 ? Math.round(cap) : null,
	};
}

/**
 * Parses bounded JSONL or JSON agent session content into a redacted telemetry summary.
 * Returns null if no usage/context fields are present.
 */
export function parseContextJsonl(text, opts = {}) {
	if (typeof text !== 'string' || !text.trim()) return null;
	const defaultCap = toFiniteNum(opts.contextCapTokens) || DEFAULT_CONTEXT_CAP_TOKENS;
	const fallbackId = typeof opts.fallbackId === 'string' && opts.fallbackId.trim() ? opts.fallbackId.trim() : null;

	let best = null;
	const lines = text.split(/\r?\n/);
	for (const line of lines) {
		const trimmed = line.trim();
		if (!trimmed || trimmed[0] !== '{') continue;
		let obj;
		try {
			obj = JSON.parse(trimmed);
		} catch {
			continue;
		}
		const extracted = extractUsageFromObject(obj);
		if (extracted) best = extracted;
	}

	if (!best) {
		// Fallback for single pretty-printed JSON file (signals.json / usage.json).
		const whole = text.trim();
		if (whole.startsWith('{')) {
			try {
				const obj = JSON.parse(whole);
				best = extractUsageFromObject(obj);
			} catch {
				return null;
			}
		}
	}
	if (!best) return null;

	const contextCapTokens = best.contextCapTokens || Math.round(defaultCap);
	const contextTokens = best.contextTokens;
	const contextPct = best.explicitContextPct !== null
		? Math.min(100, Math.round(best.explicitContextPct))
		: (contextTokens !== null && contextCapTokens > 0
			? Math.min(100, Math.round((contextTokens / contextCapTokens) * 100))
			: null);
	const id = sanitizeId(best.rawId || fallbackId, 'session');
	const model = sanitizeModel(best.rawModel);
	const updatedAt = sanitizeTimestamp(best.rawTs);

	return {
		id,
		model,
		contextTokens,
		contextPct,
		cacheHitPct: best.cacheHitPct,
		contextCapTokens,
		updatedAt,
	};
}

function walkBounded(dir, baseDir, depth, maxDepth, maxEntries, fsImpl, platform, out) {
	if (depth > maxDepth || out.length >= maxEntries) return;
	if (hasSymlinkAncestor(dir, baseDir, { fs: fsImpl, platform })) return;
	let entries;
	try {
		entries = fsImpl.readdirSync(dir, { withFileTypes: true });
	} catch {
		return;
	}
	for (const entry of entries) {
		if (out.length >= maxEntries) break;
		const full = path.join(dir, entry.name);
		let st;
		try {
			st = fsImpl.lstatSync(full);
		} catch {
			continue;
		}
		if (st.isSymbolicLink()) continue;
		if (st.isDirectory()) {
			walkBounded(full, baseDir, depth + 1, maxDepth, maxEntries, fsImpl, platform, out);
		} else if (st.isFile() && TELEMETRY_EXT_RE.test(entry.name)) {
			if (st.nlink !== 1 || st.size > DISCOVER_MAX_BYTES) continue;
			out.push({ path: full, baseDir, mtimeMs: st.mtimeMs || 0, name: entry.name });
		}
	}
}

/**
 * Strictly read-only bounded auto-discovery of active agent telemetry JSONL/JSON files.
 * Returns [] cleanly when no candidate directories or telemetry files exist.
 */
export function discoverAgentTelemetry(opts = {}) {
	const cfg = isObject(opts) ? opts : {};
	const fsImpl = cfg.fs || fs;
	const platform = cfg.platform || process.platform;
	const maxFiles = Number.isInteger(cfg.maxFiles) && cfg.maxFiles > 0
		? Math.min(cfg.maxFiles, DISCOVER_MAX_FILES)
		: DISCOVER_MAX_FILES;
	const maxDepth = Number.isInteger(cfg.maxDepth) && cfg.maxDepth >= 0
		? Math.min(cfg.maxDepth, DISCOVER_MAX_DEPTH)
		: DISCOVER_MAX_DEPTH;
	const maxBytes = Number.isFinite(cfg.maxBytes) && cfg.maxBytes >= 0
		? Math.min(Math.floor(cfg.maxBytes), SAFE_READ_MAX_BYTES)
		: SAFE_READ_MAX_BYTES;
	const contextCapTokens = toFiniteNum(cfg.contextCapTokens) || DEFAULT_CONTEXT_CAP_TOKENS;

	const dirs = defaultSearchDirs(cfg);
	const candidates = [];
	const maxWalk = maxFiles * 4;
	for (const dir of dirs) {
		if (candidates.length >= maxWalk) break;
		if (hasSymlinkAncestor(dir, dir, { fs: fsImpl, platform })) continue;
		let st;
		try {
			st = fsImpl.lstatSync(dir);
		} catch {
			continue;
		}
		if (st.isSymbolicLink() || !st.isDirectory()) continue;
		walkBounded(dir, dir, 0, maxDepth, maxWalk, fsImpl, platform, candidates);
	}

	candidates.sort((a, b) => b.mtimeMs - a.mtimeMs || a.path.localeCompare(b.path));

	const results = [];
	for (const cand of candidates) {
		if (results.length >= maxFiles) break;
		let text;
		try {
			text = readBoundedText(cand.path, {
				maxBytes,
				stopAt: cand.baseDir,
				fs: fsImpl,
				platform,
			});
		} catch {
			continue;
		}
		const fallbackId = path.basename(cand.name, path.extname(cand.name));
		const parsed = parseContextJsonl(text, { contextCapTokens, fallbackId });
		if (!parsed) continue;
		results.push({
			...parsed,
			source: cand.path,
			baseDir: cand.baseDir,
		});
	}
	return results;
}

/**
 * Returns { contextSources, contextBase, entries } suitable for gap-telemetry.mjs.
 * When nothing is discovered, returns { contextSources: null, contextBase: null, entries: [] }.
 */
export function discoverContextSources(opts = {}) {
	const entries = discoverAgentTelemetry(opts);
	if (entries.length === 0) {
		return { contextSources: null, contextBase: null, entries: [] };
	}
	const primaryBase = entries[0].baseDir;
	const contextSources = Object.create(null);
	for (const entry of entries) {
		if (entry.baseDir === primaryBase) {
			contextSources[entry.id] = entry.source;
		}
	}
	return {
		contextSources,
		contextBase: primaryBase,
		entries,
	};
}
