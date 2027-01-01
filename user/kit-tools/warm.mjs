// K364 (patch 1.51.1, U18): warm agents. agent-model.cjs loads this file (../kit-tools/warm.mjs in the install layout) to read
// an agent's context size and the open agents of a session; it is also the CLI that logs a reset:
//   node user/kit-tools/warm.mjs reset --agent <id> --role <role> --tokens <n> --reason <text> --log <file>
// The size is read the way call-cap.cjs reads a transcript: each assistant message id once (its last line), and the last
// message in order sets the size, as input + cache read + cache creation + output tokens.
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { isPrintableAsciiBuffer } from './tool-helpers.cjs';
import { emitCtxKnee, emitScorecardMetrics } from './event-log.mjs';

const _require = createRequire(import.meta.url);
const O_NOFOLLOW = fs.constants.O_NOFOLLOW || 0;
export const G8_GOLDEN_LINE_SHADOW_BASENAME = 'g8-golden-line-shadow.jsonl';
export const EVT_0401_SHADOW_BASENAME = 'evt-0401-warm-lane-shadow.jsonl';
const WARM_SHADOW_ROW_MAX = 400;

function warmShadowRedact(s, max = 64, fallback = '') {
	const cleaned = String(s == null ? '' : s).replace(/[^\x20-\x7e]/g, ' ').replace(/\s+/g, ' ').trim();
	return (cleaned || fallback).slice(0, max);
}
function warmShadowCanon(v) {
	if (v === null || typeof v === 'boolean' || typeof v === 'string') return JSON.stringify(v);
	if (typeof v === 'number') return Number.isFinite(v) ? JSON.stringify(v) : 'null';
	if (Array.isArray(v)) return `[${v.map(warmShadowCanon).join(',')}]`;
	if (v && typeof v === 'object') {
		return `{${Object.keys(v).sort().filter((k) => v[k] !== undefined).map((k) => `${JSON.stringify(k)}:${warmShadowCanon(v[k])}`).join(',')}}`;
	}
	return 'null';
}
function ensurePlainWarmShadowDir(dir) {
	const abs = path.resolve(dir);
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
function isWarmShadowTestIsolated() {
	if (process.env.NODE_TEST_CONTEXT || process.env.KIT_TEST_ARGS || process.env.KIT_TEST_RUN === '1' || process.env.NODE_ENV === 'test' || process.env.CI) return true;
	const tmp = path.resolve(os.tmpdir()).toLowerCase();
	const cfg = String(process.env.KIT_CLAUDE_HOME || process.env.CLAUDE_CONFIG_DIR || '');
	if (cfg && path.resolve(cfg).toLowerCase().startsWith(tmp)) return true;
	return false;
}
function appendWarmShadowJsonl(file, payload, shrinkKeys = []) {
	let fd = null;
	try {
		if (!ensurePlainWarmShadowDir(path.dirname(file))) return { ok: false, hookFault: true, reason: 'parent_not_plain_dir' };
		const pre = fs.lstatSync(file, { throwIfNoEntry: false, bigint: true });
		if (pre && (pre.isSymbolicLink() || !pre.isFile() || pre.nlink !== 1n)) {
			return { ok: false, hookFault: true, reason: 'target_symlink_or_non_regular_or_nlink' };
		}
		const clean = { ...payload };
		delete clean.evRef;
		delete clean.rowSha256;
		let row = null;
		let line = '';
		for (const cap of [48, 32, 16]) {
			const trial = { ...clean };
			for (const k of shrinkKeys) {
				if (typeof trial[k] === 'string' && trial[k].length > cap) trial[k] = trial[k].slice(0, cap);
			}
			const digest = crypto.createHash('sha256').update(warmShadowCanon(trial)).digest('hex');
			row = { ...trial, rowSha256: digest };
			line = JSON.stringify(row);
			if (Buffer.byteLength(line, 'utf8') <= WARM_SHADOW_ROW_MAX && /^[\x20-\x7e]+$/.test(line)) break;
			row = null;
		}
		if (!row) return { ok: false, hookFault: true, reason: 'row_exceeds_400b_or_non_ascii' };
		const flags = pre
			? (fs.constants.O_APPEND | fs.constants.O_WRONLY | O_NOFOLLOW)
			: (fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_APPEND | fs.constants.O_WRONLY | O_NOFOLLOW);
		fd = fs.openSync(file, flags, 0o600);
		const fst = fs.fstatSync(fd, { bigint: true });
		if (!fst.isFile() || fst.nlink !== 1n) return { ok: false, hookFault: true, reason: 'fstat_nlink_or_non_file' };
		if (pre && (fst.dev !== pre.dev || fst.ino !== pre.ino)) return { ok: false, hookFault: true, reason: 'fstat_dev_ino_mismatch' };
		if (!pre) {
			const post = fs.lstatSync(file, { bigint: true });
			if (post.isSymbolicLink() || post.dev !== fst.dev || post.ino !== fst.ino) return { ok: false, hookFault: true, reason: 'post_create_mismatch' };
		}
		fs.writeSync(fd, `${line}\n`, undefined, 'utf8');
		if (process.platform !== 'win32') { try { fs.chmodSync(file, 0o600); } catch { /* best-effort */ } }
		return { ok: true, hookFault: false, file, row };
	} catch (err) {
		return { ok: false, hookFault: true, reason: warmShadowRedact((err && err.code) || (err && err.message) || 'write_error', 64) };
	} finally {
		if (fd !== null) { try { fs.closeSync(fd); } catch { /* ignore */ } }
	}
}
export function emitG8GoldenLineShadow(record = {}, opts = {}) {
	try {
		const override = opts.filePath || process.env.KIT_G8_SHADOW_PATH || '';
		if (!override && isWarmShadowTestIsolated()) return { ok: true, skipped: true, hookFault: false };
		const file = override || path.join(os.homedir(), '.t3', 'scratch', G8_GOLDEN_LINE_SHADOW_BASENAME);
		const payload = {
			at: warmShadowRedact(record.at || new Date().toISOString(), 40),
			source: warmShadowRedact(record.source || 'warm', 24, 'warm'),
			family: warmShadowRedact(record.family || 'C1M', 16, 'C1M'),
			state: warmShadowRedact(record.state || 'ACTIVE_BURST', 24, 'ACTIVE_BURST'),
			ok: record.ok !== false,
			canary: Boolean(record.canary),
			rollbackActive: Boolean(record.rollbackActive),
		};
		if (Number.isFinite(Number(record.pingCount))) payload.pingCount = Math.trunc(Number(record.pingCount));
		if (record.probe) payload.probe = warmShadowRedact(record.probe, 48);
		return appendWarmShadowJsonl(file, payload, ['probe', 'source', 'state']);
	} catch {
		return { ok: false, hookFault: true, reason: 'emit_error' };
	}
}
export function emitEvt0401Shadow(record = {}, opts = {}) {
	try {
		const override = opts.filePath || process.env.KIT_EVT_0401_SHADOW_PATH || '';
		if (!override && isWarmShadowTestIsolated()) return { ok: true, skipped: true, hookFault: false };
		const file = override || path.join(os.homedir(), '.t3', 'scratch', EVT_0401_SHADOW_BASENAME);
		const payload = {
			at: warmShadowRedact(record.at || new Date().toISOString(), 40),
			source: warmShadowRedact(record.source || 'warm', 24, 'warm'),
			op: warmShadowRedact(record.op || 'unknown', 24, 'unknown'),
			ok: record.ok !== false,
			canary: Boolean(record.canary),
			hookFault: Boolean(record.hookFault),
		};
		if (record.role) payload.role = warmShadowRedact(record.role, 32);
		if (Number.isFinite(Number(record.tokens))) payload.tokens = Math.trunc(Number(record.tokens));
		if (record.probe) payload.probe = warmShadowRedact(record.probe, 48);
		return appendWarmShadowJsonl(file, payload, ['probe', 'role', 'op', 'source']);
	} catch {
		return { ok: false, hookFault: true, reason: 'emit_error' };
	}
}

export function readWarmLaneRollbackLatch(commonDir) {
	try {
		const mod = _require('./lane-ctl.mjs');
		if (mod && typeof mod.readRollbackLatch === 'function') return mod.readRollbackLatch(commonDir);
	} catch { /* standalone copy fallback below */ }
	if (!commonDir || typeof commonDir !== 'string') return { active: false, present: false };
	const file = path.join(commonDir, 'evt-0401-rollback.json');
	let st;
	try { st = fs.lstatSync(file); } catch (e) {
		if (e && e.code === 'ENOENT') return { active: false, present: false };
		return { active: true, present: true, exitCode: 2, hookFault: true, reason: 'stat_error' };
	}
	if (st.isSymbolicLink() || !st.isFile()) return { active: true, present: true, exitCode: 2, hookFault: true, reason: 'symlink_or_non_file' };
	if (st.size > 4096) return { active: true, present: true, reason: 'size_exceeded' };
	let fd;
	try {
		fd = fs.openSync(file, fs.constants.O_RDONLY | O_NOFOLLOW);
		const buf = fs.readFileSync(fd);
		if (buf.length > 4096) return { active: true, present: true, reason: 'size_exceeded' };
		if (!isPrintableAsciiBuffer(buf)) return { active: true, present: true, reason: 'non_ascii' };
		const doc = JSON.parse(buf.toString('utf8'));
		if (!doc || typeof doc !== 'object' || Array.isArray(doc) || typeof doc.active !== 'boolean') {
			return { active: true, present: true, reason: 'corrupt_json' };
		}
		return doc.active
			? { active: true, present: true, reason: String(doc.reason || 'rollback_active').slice(0, 256) }
			: { active: false, present: true, reason: String(doc.reason || '') };
	} catch (e) {
		if (e && e.code === 'ELOOP') return { active: true, present: true, exitCode: 2, hookFault: true, reason: 'symlink_or_non_file' };
		return { active: true, present: true, reason: 'corrupt_json' };
	} finally {
		if (fd !== undefined) {
			try { fs.closeSync(fd); } catch { /* ignore */ }
		}
	}
}

const DEFAULT_CONTEXT_LIMITS = { worker: 110000, warm: 110000, lead: 250000, reviewerCloseout: 315000, calibrated: false };
const DEFAULT_WARM_LANE_LIMITS = { workerCap: 110000, workerWarn: 93500, checkerCap: 60000, maxLanes: 4, maxLookahead: 1, capsuleMaxBytes: 4096 };
const CLAUDE_MAX_IDLE_MS = 40.5 * 60 * 1000;
const AGY_MAX_IDLE_MS = 5 * 60 * 1000;
const MAX_CLAUDE_PINGS = 9;

function readWarmLaneLimits() {
	const here = path.dirname(fileURLToPath(import.meta.url));
	const home = process.env.KIT_CLAUDE_HOME || process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), '.claude');
	const candidates = [path.resolve(here, '..', '..', 'kit.config.json'), path.join(home, 'kit.config.json')];
	try {
		const inst = JSON.parse(fs.readFileSync(path.join(home, 'kit-install.json'), 'utf8'));
		if (inst && typeof inst.kitDir === 'string' && inst.kitDir) candidates.push(path.join(inst.kitDir, 'kit.config.json'));
	} catch { /* defaults stand */ }
	for (const file of candidates) {
		try {
			const cfg = JSON.parse(fs.readFileSync(file, 'utf8'));
			if (cfg && cfg.warmLane && typeof cfg.warmLane === 'object') {
				const out = { ...DEFAULT_WARM_LANE_LIMITS };
				for (const [k, defVal] of Object.entries(DEFAULT_WARM_LANE_LIMITS)) {
					const raw = cfg.warmLane[k];
					if (Number.isInteger(raw) && raw > 0) out[k] = Math.min(raw, defVal);
				}
				return Object.freeze(out);
			}
		} catch { /* try next */ }
	}
	return Object.freeze({ ...DEFAULT_WARM_LANE_LIMITS });
}

export const WARM_LANE_LIMITS = readWarmLaneLimits();

// Context limits from kit.config.json (repo copy or installed kitDir), falling back to locked defaults when absent.
function readContextLimits() {
	const here = path.dirname(fileURLToPath(import.meta.url));
	const home = process.env.KIT_CLAUDE_HOME || process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), '.claude');
	const candidates = [path.resolve(here, '..', '..', 'kit.config.json'), path.join(home, 'kit.config.json')];
	try {
		const inst = JSON.parse(fs.readFileSync(path.join(home, 'kit-install.json'), 'utf8'));
		if (inst && typeof inst.kitDir === 'string' && inst.kitDir) candidates.push(path.join(inst.kitDir, 'kit.config.json'));
	} catch { /* defaults stand */ }
	for (const file of candidates) {
		try {
			const cfg = JSON.parse(fs.readFileSync(file, 'utf8'));
			if (cfg && cfg.contextLimits && typeof cfg.contextLimits === 'object') {
				const out = { ...DEFAULT_CONTEXT_LIMITS };
				for (const [k, defVal] of Object.entries(DEFAULT_CONTEXT_LIMITS)) {
					const raw = cfg.contextLimits[k];
					if (typeof defVal === 'number') {
						if (Number.isInteger(raw) && raw > 0) out[k] = Math.min(raw, defVal);
					} else if (typeof defVal === 'boolean' && typeof raw === 'boolean') {
						out[k] = raw;
					}
				}
				return Object.freeze(out);
			}
		} catch { /* try next */ }
	}
	return Object.freeze({ ...DEFAULT_CONTEXT_LIMITS });
}

export const CONTEXT_LIMITS = readContextLimits();

// An agent at or over this many context tokens is over the limit: it is reset, not messaged or continued.
export const WARM_LIMIT = CONTEXT_LIMITS.warm;

const SIZE_FIELDS = ['input_tokens', 'cache_read_input_tokens', 'cache_creation_input_tokens', 'output_tokens'];

// A usage count is never below zero: a negative field (a bad or crafted line) would offset the others and shrink the
// size the knee fence reads.
const count = (x) => Math.max(0, Number(x) || 0);
const sumUsage = (u, fields) => fields.reduce((t, k) => t + count(u && u[k]), 0);

function geminiRowTokens(row) {
	if (!row || row.type !== 'PLANNER_RESPONSE') return 0;
	const u = row.usageMetadata && typeof row.usageMetadata === 'object' ? row.usageMetadata : null;
	// promptTokenCount already holds the cached tokens when it is at least that large. A negative prompt
	// clamps to zero and does not hold them, so the cached count is added only then.
	if (u && (u.promptTokenCount != null || u.candidatesTokenCount != null || u.thoughtsTokenCount != null)) {
		const prompt = count(u.promptTokenCount);
		const cached = count(u.cachedContentTokenCount);
		return prompt + (prompt >= cached ? 0 : cached) + count(u.candidatesTokenCount) + count(u.thoughtsTokenCount);
	}
	return count(row.input_tokens) + count(row.cache_read_tokens) + count(row.output_tokens);
}

// Visible text of a Gemini planner row, or null when the row is a tool call or thought-only. Undefined when the
// row is not a planner response, so a Claude transcript keeps its own reading.
export function geminiReport(entry) {
	if (!entry || entry.type !== 'PLANNER_RESPONSE') return undefined;
	const cand = entry.candidates && entry.candidates[0];
	const parts = cand && cand.content && cand.content.parts;
	if (!Array.isArray(parts)) return null;
	if (parts.some((p) => p && p.functionCall)) return null;
	const text = parts.filter((p) => p && p.thought !== true && typeof p.text === 'string').map((p) => p.text).join('\n').trim();
	return text || null;
}

function grokUsageTokens(doc) {
	const turns = Array.isArray(doc) ? doc : doc && Array.isArray(doc.turns) ? doc.turns : [];
	if (!turns.length) return 0;
	const last = turns[turns.length - 1];
	if (!last || typeof last !== 'object') return 0;
	if (Number(last.totalTokens) > 0) return Number(last.totalTokens);
	return count(last.inputTokens) + count(last.cachedReadTokens) + count(last.cacheCreationTokens) + count(last.outputTokens);
}

/**
 * Live context size for a Claude JSONL, Gemini transcript JSONL, or Grok session folder / signals.json / usage.json.
 * Throws when source cannot be read.
 */
export function liveContextMeter(source) {
	const st = fs.statSync(source);
	if (st.isDirectory()) {
		const sigFile = path.join(source, 'signals.json');
		const useFile = path.join(source, 'usage.json');
		if (fs.existsSync(sigFile)) {
			const sig = JSON.parse(fs.readFileSync(sigFile, 'utf8'));
			if (Number(sig && sig.contextTokensUsed) > 0) return { tokens: Number(sig.contextTokensUsed), provider: 'grok' };
			if (fs.existsSync(useFile)) return { tokens: grokUsageTokens(JSON.parse(fs.readFileSync(useFile, 'utf8'))), provider: 'grok' };
			return { tokens: 0, provider: 'grok' };
		}
		if (fs.existsSync(useFile)) return { tokens: grokUsageTokens(JSON.parse(fs.readFileSync(useFile, 'utf8'))), provider: 'grok' };
		const txFile = path.join(source, 'transcript.jsonl');
		if (fs.existsSync(txFile)) return liveContextMeter(txFile);
		throw new Error(`unreadable context source directory: ${source}`);
	}
	const raw = fs.readFileSync(source, 'utf8');
	const base = path.basename(String(source)).toLowerCase();
	if (base === 'signals.json' || base === 'usage.json') {
		const doc = JSON.parse(raw);
		if (base === 'signals.json') {
			if (Number(doc && doc.contextTokensUsed) > 0) return { tokens: Number(doc.contextTokensUsed), provider: 'grok' };
			const useFile = path.join(path.dirname(source), 'usage.json');
			if (fs.existsSync(useFile)) return { tokens: grokUsageTokens(JSON.parse(fs.readFileSync(useFile, 'utf8'))), provider: 'grok' };
			return { tokens: 0, provider: 'grok' };
		}
		return { tokens: grokUsageTokens(doc), provider: 'grok' };
	}
	const calls = new Map();
	let anonUsage = null;
	let sawClaudeUsage = false;
	let isGemini = false;
	let geminiTokens = 0;
	for (const line of raw.split('\n')) {
		if (!line.trim()) continue;
		let row;
		try { row = JSON.parse(line); } catch { continue; }
		if (!row || typeof row !== 'object') continue;
		if (row.type === 'PLANNER_RESPONSE' || row.type === 'USER_INPUT' || row.source === 'MODEL' || row.source === 'USER_EXPLICIT') {
			isGemini = true;
			const n = geminiRowTokens(row);
			if (n > 0) geminiTokens = n;
			continue;
		}
		const m = row.message;
		if (m && m.role === 'assistant' && m.usage) {
			sawClaudeUsage = true;
			if (m.id) calls.set(m.id, m.usage);
			else anonUsage = m.usage;
		}
	}
	// Each provider's size is kept apart and the larger one stands, so a Gemini-shaped line in a Claude transcript can
	// never zero the Claude size.
	const last = calls.size ? [...calls.values()].pop() : anonUsage;
	const claudeTokens = last ? sumUsage(last, SIZE_FIELDS) : 0;
	const provider = geminiTokens > claudeTokens ? 'gemini' : (sawClaudeUsage ? 'claude' : (isGemini ? 'gemini' : 'claude'));
	return { tokens: Math.max(claudeTokens, geminiTokens), provider };
}

/**
 * Reads only newly appended complete newline-terminated lines after prev.cursor, never consuming a partial trailing line.
 */
export function readContextIncremental(file, prev = { cursor: 0, tokens: 0 }) {
	const priorCursor = prev && Number.isInteger(prev.cursor) && prev.cursor >= 0 ? prev.cursor : 0;
	let tokens = prev && Number.isFinite(prev.tokens) ? Math.max(0, prev.tokens) : 0;
	const size = fs.statSync(file).size;
	const from = size < priorCursor ? 0 : priorCursor;
	if (size < priorCursor) tokens = 0;
	if (from === size) return { cursor: from, tokens };
	const fd = fs.openSync(file, 'r');
	let buf;
	try {
		buf = Buffer.alloc(size - from);
		fs.readSync(fd, buf, 0, buf.length, from);
	} finally {
		fs.closeSync(fd);
	}
	const lastNl = buf.lastIndexOf(0x0a);
	if (lastNl < 0) return { cursor: from, tokens };
	const text = buf.subarray(0, lastNl + 1).toString('utf8');
	for (const line of text.split('\n')) {
		if (!line.trim()) continue;
		let row;
		try { row = JSON.parse(line); } catch { continue; }
		if (!row || typeof row !== 'object') continue;
		if (row.type === 'PLANNER_RESPONSE') {
			const n = geminiRowTokens(row);
			if (n > 0) tokens = n;
			continue;
		}
		const m = row.message;
		if (m && m.role === 'assistant' && m.usage) tokens = sumUsage(m.usage, SIZE_FIELDS);
	}
	return { cursor: from + lastNl + 1, tokens };
}

function toolResultChars(content) {
	if (typeof content === 'string') return content.length;
	if (!Array.isArray(content)) return 0;
	let total = 0;
	for (const b of content) {
		if (typeof b === 'string') total += b.length;
		else if (b && b.type === 'text' && typeof b.text === 'string') total += b.text.length;
	}
	return total;
}

/**
 * Summarizes context growth across user turns: prompt turns, tokens/turn, assistant calls/turn, and shell output chars.
 */
export function summarizeTurnGrowth(file) {
	const raw = fs.readFileSync(file, 'utf8');
	let turns = 0;
	const calls = new Map();
	const gSizes = [];
	const toolNames = new Map();
	let anonCount = 0;
	let shChars = 0;
	for (const line of raw.split('\n')) {
		if (!line.trim()) continue;
		let row;
		try { row = JSON.parse(line); } catch { continue; }
		if (!row || typeof row !== 'object') continue;
		if (row.type === 'USER_INPUT') { turns++; continue; }
		if (row.type === 'PLANNER_RESPONSE') { gSizes.push(geminiRowTokens(row)); continue; }
		const m = row.message;
		if (!m) continue;
		if (m.role === 'user') {
			if (typeof m.content === 'string') {
				turns++;
			} else if (Array.isArray(m.content)) {
				let hasResult = false;
				for (const b of m.content) {
					if (b && b.type === 'tool_result') {
						hasResult = true;
						const name = toolNames.get(String(b.tool_use_id || '')) || '';
						if (/^(?:bash|powershell)$/i.test(name)) shChars += toolResultChars(b.content);
					}
				}
				if (!hasResult && m.content.length > 0) turns++;
			}
		} else if (m.role === 'assistant') {
			if (m.usage) {
				const id = m.id || `__anon_${++anonCount}`;
				calls.set(id, sumUsage(m.usage, SIZE_FIELDS));
			}
			if (Array.isArray(m.content)) {
				for (const b of m.content) {
					if (b && b.type === 'tool_use' && b.id) toolNames.set(String(b.id), String(b.name || ''));
				}
			}
		}
	}
	if (turns === 0) return { turns: 0, tokTurn: 0, callTurn: 0, shChars: 0 };
	const sizes = gSizes.length ? gSizes : [...calls.values()];
	const firstTokens = sizes.length ? sizes[0] : 0;
	const lastTokens = sizes.length ? sizes[sizes.length - 1] : 0;
	return {
		turns,
		tokTurn: (lastTokens - firstTokens) / turns,
		callTurn: sizes.length / turns,
		shChars,
	};
}

/**
 * Summarizes prompt-cache reuse and cache-write tokens across unique assistant messages in a transcript JSONL.
 */
export function summarizeCacheMetrics(file) {
	const raw = fs.readFileSync(file, 'utf8');
	const claudeCalls = new Map();
	let anonCount = 0;
	let gInput = 0;
	let gRead = 0;
	let gCalls = 0;
	for (const line of raw.split('\n')) {
		if (!line.trim()) continue;
		let row;
		try { row = JSON.parse(line); } catch { continue; }
		if (!row || typeof row !== 'object') continue;
		if (row.type === 'PLANNER_RESPONSE') {
			const u = row.usageMetadata && typeof row.usageMetadata === 'object' ? row.usageMetadata : null;
			if (u) {
				const prompt = count(u.promptTokenCount);
				const cached = count(u.cachedContentTokenCount);
				gRead += cached;
				gInput += Math.max(0, prompt - cached);
				gCalls += 1;
			}
			continue;
		}
		const m = row.message;
		if (m && m.role === 'assistant' && m.usage) {
			const id = m.id || `__anon_${++anonCount}`;
			claudeCalls.set(id, m.usage);
		}
	}
	let inputTokens = gInput;
	let cacheReadTokens = gRead;
	let cacheCreationTokens = 0;
	for (const u of claudeCalls.values()) {
		inputTokens += count(u.input_tokens);
		cacheReadTokens += count(u.cache_read_input_tokens);
		cacheCreationTokens += count(u.cache_creation_input_tokens);
	}
	const calls = claudeCalls.size + gCalls;
	const denom = inputTokens + cacheReadTokens + cacheCreationTokens;
	return {
		subHitPct: denom > 0 ? Math.round((cacheReadTokens / denom) * 1000) / 10 : null,
		subCwTok: Math.round(cacheCreationTokens),
		cacheReadTokens: Math.round(cacheReadTokens),
		inputTokens: Math.round(inputTokens),
		cacheCreationTokens: Math.round(cacheCreationTokens),
		calls,
	};
}

/**
 * Emits turn-growth (tokTurn, callTurn, shChars), cache (subHitPct, subCwTok), and optional ctx-knee (.pct)
 * events to <common>/kit-events.jsonl from a transcript JSONL.
 */
export function emitTurnAndCacheMetrics(common, file, opts = {}) {
	const growth = summarizeTurnGrowth(file);
	const cache = summarizeCacheMetrics(file);
	const event = emitScorecardMetrics(common, {
		kind: opts.kind || 'handback',
		role: opts.role,
		unit: opts.unit,
		buildKey: opts.buildKey,
		evRef: opts.evRef,
		at: opts.at,
		tokTurn: growth.tokTurn,
		callTurn: growth.callTurn,
		shChars: growth.shChars,
		...(cache.subHitPct !== null ? { subHitPct: cache.subHitPct } : {}),
		...(cache.calls > 0 ? { subCwTok: cache.subCwTok } : {}),
	}, { bestEffort: opts.bestEffort === true, env: opts.env });
	let knee = null;
	const limit = Number(opts.limit);
	if (Number.isFinite(limit) && limit > 0) {
		const meter = liveContextMeter(file);
		const fence = evaluateKneeFence({ tokens: meter.tokens, limit });
		if (fence.pct >= 85) {
			knee = emitCtxKnee(common, {
				role: opts.role,
				tokens: meter.tokens,
				limit,
				pct: fence.pct,
				buildKey: opts.buildKey,
				evRef: opts.evRef,
				at: opts.at,
				msg: fence.msg,
			}, { bestEffort: opts.bestEffort === true, env: opts.env });
		}
	}
	return { ok: Boolean(event && event.ok), growth, cache, knee, event };
}

const unitNum = (id) => { const m = /^U(\d+)$/i.exec(String(id || '').trim()); return m ? Number(m[1]) : null; };
const SHA40 = /^[0-9a-f]{40}$/i;
const nonEmptyStr = (v) => typeof v === 'string' && v.trim() !== '';
const nonNegFinite = (v) => typeof v === 'number' && Number.isFinite(v) && v >= 0;

// Whether an open warm agent may take the next unit. A miss names the rule that held it.
export function warmContinue(agent, next, state) {
	const a = agent && typeof agent === 'object' ? agent : {};
	const n = next && typeof next === 'object' ? next : {};
	const s = state && typeof state === 'object' ? state : {};
	if (s.commonDir) {
		const latch = readWarmLaneRollbackLatch(s.commonDir);
		if (latch.active) {
			return { ok: false, reason: latch.reason || 'rollback latch active', coldMode: true, exitCode: latch.exitCode, hookFault: latch.hookFault };
		}
	}
	const aRole = nonEmptyStr(a.role) ? a.role.trim().toLowerCase() : '';
	const nRole = nonEmptyStr(n.role) ? n.role.trim().toLowerCase() : '';
	if (!aRole || !nRole || aRole !== nRole) return { ok: false, reason: 'role missing or differs' };
	if (/^(?:test-reviewer|checker)$/i.test(aRole)) return { ok: false, reason: 'checker and test-reviewer never roll over' };
	const aLane = nonEmptyStr(a.lane) ? a.lane.trim() : '';
	const nLane = nonEmptyStr(n.lane) ? n.lane.trim() : '';
	if (!aLane || !nLane || aLane !== nLane) return { ok: false, reason: 'lane missing or differs' };
	if (!nonNegFinite(a.tokens)) return { ok: false, reason: 'tokens missing or not finite' };
	if (a.tokens >= WARM_LANE_LIMITS.workerCap) return { ok: false, reason: 'tokens at the warm limit' };
	if (typeof a.head !== 'string' || typeof s.head !== 'string' || !SHA40.test(a.head) || !SHA40.test(s.head)) {
		return { ok: false, reason: 'head missing or not a 40-hex sha' };
	}
	if (a.head.toLowerCase() !== s.head.toLowerCase()) return { ok: false, reason: 'stale head' };
	const ahead = unitNum(n.unit);
	if (ahead === null) return { ok: false, reason: 'invalid next unit' };
	if (aRole === 'tester') {
		const builder = unitNum(s.builderUnit);
		if (builder === null) return { ok: false, reason: 'invalid builder unit' };
		if (ahead > builder + WARM_LANE_LIMITS.maxLookahead) return { ok: false, reason: 'more than one unit ahead of the builder' };
	}
	return { ok: true };
}

// A live context may roll into the next unit of the same role and lane. A cold test-reviewer or checker never does.
// Warm-lane mode raises the tester/builder cap to <110K and allows bounded reuse gated by (ctx - C) < 12.5 * C / T.
export function rolloverEligible(o) {
	if (!o || typeof o !== 'object') return false;
	if (o.commonDir && readWarmLaneRollbackLatch(o.commonDir).active) return false;
	const role = nonEmptyStr(o.role) ? o.role.trim() : '';
	const nextRole = nonEmptyStr(o.nextRole) ? o.nextRole.trim() : '';
	const lane = nonEmptyStr(o.lane) ? o.lane.trim() : '';
	const nextLane = nonEmptyStr(o.nextLane) ? o.nextLane.trim() : '';
	if (!role || !nextRole || !lane || !nextLane) return false;
	if (/^(?:test-reviewer|checker)$/i.test(role)) return false;
	if (!nonNegFinite(o.tokens)) return false;
	if (!nonNegFinite(o.compactions) || !nonNegFinite(o.retries) || !nonNegFinite(o.rollovers)) return false;
	if (o.compactions !== 0 || o.retries !== 0) return false;
	if (role.toLowerCase() !== nextRole.toLowerCase()) return false;
	if (lane !== nextLane) return false;
	const isWarmLane = o.warmLane === true || o.capsuleTokens !== undefined || o.remainingTurns !== undefined;
	if (!isWarmLane) {
		if (!(o.tokens < 75000) || o.rollovers !== 0) return false;
		return true;
	}
	if (!(o.tokens < WARM_LANE_LIMITS.workerCap)) return false;
	if (o.capsuleTokens !== undefined && o.remainingTurns !== undefined) {
		const c = Number(o.capsuleTokens);
		const t = Number(o.remainingTurns);
		if (!Number.isFinite(c) || c <= 0 || !Number.isFinite(t) || t <= 0) return false;
		if ((o.tokens - c) >= (12.5 * c) / t) return false;
	}
	return true;
}

// 3-branch Keep-Warm / Rotate-Capsule / DEAD_CUT rule for warm-lane workers.
export function decideWarmLaneAction({
	role = 'builder',
	provider = 'claude',
	ctxTokens = 0,
	capsuleTokens = 15900,
	remainingTurns = 1,
	remainingInLaneRoleUnits = 1,
	lastUnitRetried = false,
	idleMs = 0,
	pingsSent = 0,
	commonDir = null,
} = {}) {
	if (commonDir) {
		const latch = readWarmLaneRollbackLatch(commonDir);
		if (latch.active) {
			return { action: 'DEAD_CUT', reason: latch.reason || 'rollback_active', coldMode: true, durationMs: 0, costUsd: 0, exitCode: latch.exitCode, hookFault: latch.hookFault };
		}
	}
	const cleanRole = String(role || '').trim().toLowerCase();
	if (/^(?:test-reviewer|checker)$/i.test(cleanRole)) {
		return { action: 'DEAD_CUT', reason: 'checker_zero_rollover', durationMs: 0, costUsd: 0 };
	}
	const rem = Number(remainingInLaneRoleUnits);
	if (!Number.isFinite(rem) || rem <= 0) {
		return { action: 'DEAD_CUT', reason: 'no_remaining_units', durationMs: 0, costUsd: 0 };
	}
	const ctx = Math.max(0, Number(ctxTokens) || 0);
	const cap = Math.max(1, Number(capsuleTokens) || 15900);
	const turns = Math.max(1, Number(remainingTurns) || 1);
	const idle = Math.max(0, Number(idleMs) || 0);
	const pings = Math.max(0, Number(pingsSent) || 0);
	const prov = String(provider || 'claude').trim().toLowerCase();
	const isAgy = /^(?:agy|antigravity|gemini)$/i.test(prov);

	if (ctx >= WARM_LANE_LIMITS.workerCap) return { action: 'ROTATE_CAPSULE', reason: 'ctx_cap_reached' };
	if (lastUnitRetried === true) return { action: 'ROTATE_CAPSULE', reason: 'last_unit_retried' };
	if (isAgy && idle > AGY_MAX_IDLE_MS) return { action: 'ROTATE_CAPSULE', reason: 'agy_idle_exceeded' };
	if (!isAgy && (idle > CLAUDE_MAX_IDLE_MS || pings >= MAX_CLAUDE_PINGS)) {
		return { action: 'ROTATE_CAPSULE', reason: pings >= MAX_CLAUDE_PINGS ? 'claude_ping_cap' : 'claude_idle_exceeded' };
	}
	if ((ctx - cap) >= (12.5 * cap) / turns) {
		return { action: 'ROTATE_CAPSULE', reason: 'capsule_beats_warm' };
	}
	return { action: 'KEEP_WARM', reason: 'warm_favorable' };
}

// Live caller wiring into cache-keeper.mjs for warm-lane keep-alive planning.
export function planWarmLaneKeepAlive({
	sessionId = 'warm-lane',
	family = 'C1M',
	provider = 'claude',
	commonDir = null,
	state = 'DIRTY_WORKDAY',
	breakEvenMs = 30 * 60 * 1000,
	nowMs = Date.now(),
	role = 'builder',
	ctxTokens = 50000,
	capsuleTokens = 15900,
	remainingTurns = 1,
	remainingInLaneRoleUnits = 1,
	lastUnitRetried = false,
	idleMs = 0,
	pingsSent = 0,
	model = '',
	effort = 'low',
} = {}) {
	const decision = decideWarmLaneAction({
		role,
		provider,
		ctxTokens,
		capsuleTokens,
		remainingTurns,
		remainingInLaneRoleUnits,
		lastUnitRetried,
		idleMs,
		pingsSent,
		commonDir,
	});
	const { CacheKeeper, KEEPER_STATES } = _require('./cache-keeper.mjs');
	const keeper = new CacheKeeper({ sessionId, family, commonDir });
	keeper.pingCount = Math.max(0, Number(pingsSent) || 0);
	if (decision.action === 'DEAD_CUT') {
		const cut = keeper.deadCut();
		return { ...decision, keeperPlan: { allow: false, pings: 0, reason: decision.reason, cut } };
	}
	if (decision.action === 'ROTATE_CAPSULE') {
		return { ...decision, keeperPlan: { allow: false, pings: 0, reason: decision.reason } };
	}
	keeper.classifyState({
		isDirtyWorkday: state === KEEPER_STATES.DIRTY_WORKDAY,
		isChildOrCi: state === KEEPER_STATES.CHILD_OR_CI,
		isActiveBurst: state === KEEPER_STATES.ACTIVE_BURST,
		breakEvenMs,
		nowMs,
	});
	const keeperPlan = keeper.planPing({ nowMs, commonDir, model, effort });
	return { ...decision, keeperPlan };
}

const READ_TOOLS = new Set(['Read', 'View', 'read_file', 'view_file', 'Grep', 'Glob', 'grep_search', 'find_by_name', 'SubagentHandback']);
const SHELL_TOOLS = new Set(['Bash', 'PowerShell', 'Monitor', 'mcp__terminal__run_in_terminal', 'run_command']);
const UNSAFE_SHELL_RE = /[;&|<>$`{}\n\r()]/;
const HIDING_RE = new RegExp(`[${['2018-201F', '0085', '2028', '2029', '000B', '000C'].map((h) => h.split('-').map((x) => String.fromCharCode(parseInt(x, 16))).join('-')).join('')}]`);
const HANDOFF_DIR = path.dirname(fileURLToPath(import.meta.url)).replace(/\\/g, '/');

function isUnsafeGitFlag(w) {
	if (/^--./.test(w)) {
		const flag = w.slice(2).split('=')[0].toLowerCase();
		return ['output', 'output-directory', 'ext-diff', 'textconv', 'open-files-in-pager'].some((o) => o.startsWith(flag));
	}
	return /^-[^-]*[oO]/.test(w);
}

function isAllowedAtKneeShell(command) {
	const raw = String(command || '').trim();
	if (!raw || UNSAFE_SHELL_RE.test(raw) || HIDING_RE.test(raw)) return false;
	const words = raw.split(/\s+/).filter(Boolean);
	if (!words.length) return false;
	const prog = words[0].replace(/^['"]|['"]$/g, '').split(/[\\/]/).pop().replace(/\.exe$/i, '').toLowerCase();
	if (prog === 'node') {
		const script = (words[1] || '').replace(/^['"]|['"]$/g, '').replace(/\\/g, '/');
		const sub = words[2] || '';
		const pinnedLocal = script === 'user/kit-tools/handoff.mjs' || script === `${HANDOFF_DIR}/handoff.mjs`;
		return pinnedLocal && sub === 'phase-write';
	}
	if (prog !== 'git' || words.length < 2) return false;
	const rest = words.slice(1);
	if (rest.some((w) => /[*?[\]'"\\{}~$`,@()]/.test(w))) return false;
	let k = 0;
	while (k < rest.length && /^-/.test(rest[k])) {
		if (rest[k] === '-C') k += 2;
		else if (rest[k] === '--no-pager') k += 1;
		else return false;
	}
	// git status is never a knee read: it runs the repo's clean filter on changed files. git diff runs an external diff
	// or a textconv program unless both are switched off, and git log runs textconv unless it is; an option after -- is a
	// path, so a guard counts only before it.
	const sub = rest[k];
	if (sub !== 'diff' && sub !== 'log') return false;
	const args = rest.slice(k + 1);
	if (args.some(isUnsafeGitFlag)) return false;
	const opts = args.includes('--') ? args.slice(0, args.indexOf('--')) : args;
	if (!opts.includes('--no-textconv')) return false;
	return sub === 'log' || opts.includes('--no-ext-diff');
}

function isToolAllowedAtKnee(toolName, toolInput) {
	const name = String(toolName || '');
	if (READ_TOOLS.has(name)) return true;
	if (SHELL_TOOLS.has(name)) {
		if (name === 'Monitor') return false;
		const ti = toolInput && typeof toolInput === 'object' ? toolInput : {};
		return isAllowedAtKneeShell(ti.command ?? ti.CommandLine ?? '');
	}
	return false;
}

/**
 * Evaluates the 85%/100% two-zone context knee fence for a tool call.
 */
export function evaluateKneeFence({ tokens, limit, tool_name, tool_input } = {}) {
	const tok = Number(tokens) || 0;
	const lim = Number(limit) || 0;
	if (lim <= 0 || tok <= 0) return { decision: 'allow', pct: 0, msg: '' };
	const pct = Math.floor((tok * 100) / lim);
	if (tok * 100 < lim * 85) return { decision: 'allow', pct, msg: '' };
	if (tok < lim) {
		return {
			decision: 'warn',
			pct,
			msg: `Context at ${pct}% (${tok}/${lim}): wrap up current step or write handoff.`.slice(0, 160),
		};
	}
	if (isToolAllowedAtKnee(tool_name, tool_input)) return { decision: 'allow', pct, msg: '' };
	return {
		decision: 'deny',
		pct,
		msg: `Context limit reached (${pct}%: ${tok}/${lim}): mutating tools blocked; wrap up or reset.`.slice(0, 160),
	};
}

// The context size of a transcript: the last assistant message's usage. Throws on a file that cannot be read.
export function contextSize(file) {
	const calls = new Map();
	for (const line of fs.readFileSync(file, 'utf8').split('\n')) {
		if (!line.trim()) continue;
		let m;
		try { m = JSON.parse(line).message; } catch { continue; }
		if (m && m.role === 'assistant' && m.usage && m.id) calls.set(m.id, m.usage);
	}
	const last = [...calls.values()].pop();
	return last ? sumUsage(last, SIZE_FIELDS) : 0;
}

// The first value of a labelled brief line, read as lineValues in agent-model.cjs reads it (this file is its own module, so
// it copies the rule): case-insensitive, a list marker and emphasis around the label allowed, edge emphasis dropped; null
// when there is no such line.
function lineValue(text, label) {
	const re = new RegExp(`^[ \\t]*(?:[-*+][ \\t]+)?[*_\`]*(?:${label})[*_\`]*[ \\t]*:[*_\`]*[ \\t]*(.*)$`, 'im');
	const m = re.exec(text);
	return m ? m[1].trim().replace(/^[*`]+|[*`]+$/g, '').trim() : null;
}

// The Role: and Lane: lines of an agent's brief (its first user message); a role is its first word after markup, lower-cased
// (as roleOf in agent-model.cjs reads it); null when a line is missing.
function briefOf(file) {
	for (const line of fs.readFileSync(file, 'utf8').split('\n')) {
		if (!line.trim()) continue;
		let m;
		try { m = JSON.parse(line).message; } catch { continue; }
		if (!m || m.role !== 'user') continue;
		const text = typeof m.content === 'string' ? m.content : Array.isArray(m.content) ? m.content.map((b) => (b && typeof b.text === 'string' ? b.text : '')).join('\n') : '';
		const role = lineValue(text, 'role');
		const word = role === null ? null : /^[*_`\s]*([a-z][\w-]*)/i.exec(role);
		return { role: word ? word[1].toLowerCase() : null, lane: lineValue(text, 'lane') || null };
	}
	return { role: null, lane: null };
}

// The agentType in agent-<id>.meta.json beside a transcript, a plugin prefix dropped and lower-cased; '' when the file is
// missing, unreadable or names none.
function typeOf(file) {
	try {
		const t = JSON.parse(fs.readFileSync(file.replace(/\.jsonl$/, '.meta.json'), 'utf8')).agentType;
		return typeof t === 'string' ? t.split(':').pop().trim().toLowerCase() : '';
	} catch {
		return '';
	}
}

// The agents of a session's subagents folder: one {id, role, lane, tokens, file} per agent-*.jsonl. A folder that is not
// there has no agents. A file that cannot be read throws, so the caller fails open (K364 S7).
export function openAgents(dir) {
	let names;
	try {
		names = fs.readdirSync(dir);
	} catch (err) {
		if (err && err.code === 'ENOENT') return [];
		throw err;
	}
	return names.filter((n) => /^agent-.+\.jsonl$/.test(n)).sort().map((n) => {
		const file = path.join(dir, n);
		const { role, lane } = briefOf(file);
		const type = typeOf(file);
		// A typed agent is its type (as warmRole reads a spawn); a general agent or an untyped one is its Role: line.
		const typed = type && type !== 'general-purpose' ? type : null;
		return { id: n.slice('agent-'.length, -'.jsonl'.length), role: typed || role, lane, tokens: contextSize(file), file };
	});
}

const DEFAULT_CACHE_TTL_MS = 5 * 60 * 1000;
// Thrash: at least this many calls, with more than half of them cold.
const THRASH_MIN_CALLS = 4;

/**
 * Measures how well a run of model calls reused the prompt cache.
 *
 * Args:
 *     events: [{ at: milliseconds, prefixHash }] in call order
 *     options: { cacheTtlMs } how long a prefix stays cached after its last call
 *
 * Returns:
 *     { hits, coldMisses, hitRate, prefixChurn, cacheThrash }; churn counts calls whose prefix differs from the one before
 */
export function trackPrefixAffinity(events, { cacheTtlMs = DEFAULT_CACHE_TTL_MS } = {}) {
	let hits = 0;
	let coldMisses = 0;
	let prefixChurn = 0;
	let last = null;
	for (const e of Array.isArray(events) ? events : []) {
		const changed = last !== null && e.prefixHash !== last.prefixHash;
		if (changed) prefixChurn += 1;
		if (last !== null && !changed && e.at >= last.at && e.at - last.at <= cacheTtlMs) hits += 1;
		else coldMisses += 1;
		last = e;
	}
	const calls = hits + coldMisses;
	return { hits, coldMisses, hitRate: calls ? hits / calls : 0, prefixChurn, cacheThrash: calls >= THRASH_MIN_CALLS && coldMisses * 2 > calls };
}

// The reset flags, each with its value; null when one is missing or has no value.
const FLAGS = ['--agent', '--role', '--tokens', '--reason', '--log'];
function flagsOf(args) {
	const out = {};
	for (const f of FLAGS) {
		const i = args.indexOf(f);
		const v = i >= 0 ? args[i + 1] : undefined;
		if (v === undefined || v.startsWith('--')) return null;
		out[f.slice(2)] = v;
	}
	return out;
}

// The absolute git common dir of cwd, or null outside a repo.
function gitCommonDir(cwd) {
	const safeSpawn = _require('./safe-spawn.cjs');
	const r = safeSpawn.gitRead(cwd, ['rev-parse', '--path-format=absolute', '--git-common-dir'], { encoding: 'utf8', timeout: 10000 });
	const out = r.status === 0 ? String(r.stdout || '').trim() : '';
	return out ? path.resolve(out) : null;
}

// Logs one reset or plans a warm-lane keep-alive via cache-keeper.mjs. Exit 2 on a bad call.
function main(argv) {
	if (argv[0] === 'keep-alive') {
		const get = (f) => {
			const i = argv.indexOf(f);
			return i >= 0 && i + 1 < argv.length ? argv[i + 1] : undefined;
		};
		// A numeric flag that is passed must be a finite count >= 0; anything else is a bad call (exit 2), never a silent NaN.
		const nums = {};
		for (const [flag, def] of [['--tokens', 50000], ['--capsule-tokens', 15900], ['--idle-ms', 0], ['--pings', 0]]) {
			const raw = get(flag);
			if (raw === undefined) { nums[flag] = def; continue; }
			const n = String(raw).trim() === '' ? NaN : Number(raw);
			if (!Number.isFinite(n) || n < 0) {
				process.stderr.write(`warm.mjs keep-alive: ${flag} must be a finite number >= 0\n`);
				process.exitCode = 2;
				return;
			}
			nums[flag] = n;
		}
		const provider = String(get('--provider') || 'claude').trim().toLowerCase();
		// A non-Claude provider never gets Claude's --fork-session ping args: its family defaults to ACP unless one is named.
		const familyFlag = get('--family');
		const family = familyFlag || (provider === 'claude' ? 'C1M' : 'ACP');
		// With no --common the git common dir is resolved, so the g8-golden-rollback.json latch is always read.
		const commonDir = get('--common') || gitCommonDir(process.cwd());
		const res = planWarmLaneKeepAlive({
			sessionId: get('--session') || 'warm-lane',
			family,
			provider,
			commonDir,
			role: get('--role') || 'builder',
			ctxTokens: nums['--tokens'],
			capsuleTokens: nums['--capsule-tokens'],
			remainingTurns: Number(get('--remaining-turns') || 1),
			remainingInLaneRoleUnits: Number(get('--remaining-units') || 1),
			idleMs: nums['--idle-ms'],
			pingsSent: nums['--pings'],
		});
		const exitCode = res.exitCode || (res.keeperPlan && res.keeperPlan.exitCode) || 0;
		const hookFault = Boolean(res.hookFault || (res.keeperPlan && res.keeperPlan.hookFault));
		try {
			emitG8GoldenLineShadow({
				source: 'warm',
				family,
				state: String((res.keeperPlan && res.keeperPlan.state) || (res.allow ? 'KEEP_ALIVE' : (res.reason || 'SKIP'))),
				pingCount: nums['--pings'],
				ok: !hookFault && exitCode === 0,
				canary: false,
				rollbackActive: Boolean(res.rollbackActive || (res.keeperPlan && res.keeperPlan.reason === 'rollback_active')),
			});
			emitEvt0401Shadow({
				source: 'warm',
				op: 'keep-alive',
				role: get('--role') || 'builder',
				tokens: nums['--tokens'],
				ok: !hookFault && exitCode === 0,
				canary: false,
				hookFault,
			});
		} catch { /* fail-open shadow telemetry */ }
		process.stdout.write(`${JSON.stringify(res)}\n`);
		process.exitCode = exitCode;
		return;
	}
	const flags = argv[0] === 'reset' ? flagsOf(argv.slice(1)) : null;
	const tokens = flags ? Number(flags.tokens) : NaN;
	if (!flags || !Number.isFinite(tokens)) {
		process.stderr.write('usage: node user/kit-tools/warm.mjs reset --agent <id> --role <role> --tokens <n> --reason <text> --log <file> | keep-alive [--common <dir>]\n');
		process.exitCode = 2;
		return;
	}
	const row = { kind: 'reset', agent: flags.agent, role: flags.role, tokens, reason: flags.reason, at: new Date().toISOString() };
	fs.appendFileSync(flags.log, `${JSON.stringify(row)}\n`);
	try {
		const commonDir = gitCommonDir(process.cwd());
		if (commonDir && WARM_LIMIT > 0) {
			emitCtxKnee(commonDir, {
				role: flags.role,
				tokens,
				limit: WARM_LIMIT,
				at: row.at,
				msg: flags.reason,
			}, { bestEffort: true });
		}
	} catch { /* fail-open telemetry */ }
	try {
		emitEvt0401Shadow({
			source: 'warm',
			op: 'reset',
			role: flags.role,
			tokens,
			ok: true,
			canary: false,
			hookFault: false,
		});
	} catch { /* fail-open shadow telemetry */ }
	process.stdout.write(`${JSON.stringify(row)}\n`);
}

if (process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url) main(process.argv.slice(2));
