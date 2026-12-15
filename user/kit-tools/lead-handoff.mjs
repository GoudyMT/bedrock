#!/usr/bin/env node
// Opt-in advisory lead self-handoff: reads Claude and Gemini transcripts (including flat Gemini planner rows),
// writes bounded non-plan .kit/lead-handoff-state.json (<=4096 B pure ASCII, symlink-safe), and returns advisory
// context without ever hard-blocking. Pure ASCII, Node built-ins only.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

export const STATE_REL_PATH = '.kit/lead-handoff-state.json';
export const STATE_MAX_BYTES = 4096;
export const LEAD_ADVISORY_CAP = 250000;

const O_NOFOLLOW = fs.constants.O_NOFOLLOW || 0;
const TAIL_BYTES = 512 * 1024;

function isPrintableAsciiBuffer(buf) {
	for (let i = 0; i < buf.length; i += 1) {
		const b = buf[i];
		if (b >= 0x20 && b <= 0x7e) continue;
		if (b === 0x0a || b === 0x0d || b === 0x09) continue;
		return false;
	}
	return true;
}

function lstatOrNull(p) {
	try {
		return fs.lstatSync(p);
	} catch (e) {
		if (e && e.code === 'ENOENT') return null;
		throw e;
	}
}

function count(x) {
	return Math.max(0, Number(x) || 0);
}

// Parse lead context tokens from a Claude JSONL or Gemini PLANNER_RESPONSE transcript (both nested usageMetadata and flat rows).
export function readLeadTokens(transcriptPath) {
	if (!transcriptPath || typeof transcriptPath !== 'string') {
		return { tokens: 0, provider: 'unknown' };
	}
	const st = lstatOrNull(transcriptPath);
	if (!st || st.isSymbolicLink() || !st.isFile()) {
		return { tokens: 0, provider: 'unknown' };
	}
	const size = st.size;
	const from = Math.max(0, size - TAIL_BYTES);
	const buf = Buffer.alloc(size - from);
	const fd = fs.openSync(transcriptPath, fs.constants.O_RDONLY | O_NOFOLLOW);
	try {
		fs.readSync(fd, buf, 0, buf.length, from);
	} finally {
		fs.closeSync(fd);
	}
	const rawLines = buf.toString('utf8').split('\n');
	const lines = from > 0 ? rawLines.slice(1) : rawLines;

	let claude = null;
	let geminiTokens = 0;
	let sawGemini = false;
	for (const line of lines) {
		if (!line.trim()) continue;
		let row;
		try { row = JSON.parse(line); } catch { continue; }
		if (!row || typeof row !== 'object') continue;
		if (row.type === 'PLANNER_RESPONSE') {
			sawGemini = true;
			const u = row.usageMetadata && typeof row.usageMetadata === 'object' ? row.usageMetadata : null;
			const hasMeta = u && (u.promptTokenCount != null || u.candidatesTokenCount != null || u.thoughtsTokenCount != null);
			if (hasMeta) {
				const prompt = count(u.promptTokenCount);
				const cached = count(u.cachedContentTokenCount);
				const n = prompt + (prompt >= cached ? 0 : cached) + count(u.candidatesTokenCount) + count(u.thoughtsTokenCount);
				if (n > 0) geminiTokens = n;
			} else {
				// Flat Gemini PLANNER_RESPONSE shape without usageMetadata.
				const n = count(row.input_tokens) + count(row.cache_read_tokens) + count(row.output_tokens);
				if (n > 0) geminiTokens = n;
			}
			continue;
		}
		const m = row.message;
		if (m && m.role === 'assistant' && m.usage) claude = m.usage;
	}
	const claudeTokens = claude
		? count(claude.input_tokens) + count(claude.cache_read_input_tokens) + count(claude.cache_creation_input_tokens)
		: 0;
	if (sawGemini && geminiTokens >= claudeTokens) {
		return { tokens: geminiTokens, provider: 'gemini' };
	}
	return { tokens: claudeTokens, provider: claude ? 'claude' : (sawGemini ? 'gemini' : 'unknown') };
}

export function writeLeadHandoffState(repoRoot, {
	role = 'lead',
	tokens = 0,
	advisory = '',
	nextStep = 'Capture state and start a fresh lead session.',
	at = new Date().toISOString(),
} = {}) {
	if (!repoRoot || typeof repoRoot !== 'string') {
		return { ok: false, reason: 'missing_repo_root' };
	}
	const kitDir = path.join(repoRoot, '.kit');
	const statePath = path.join(kitDir, 'lead-handoff-state.json');

	const dirSt = lstatOrNull(kitDir);
	if (dirSt && (dirSt.isSymbolicLink() || !dirSt.isDirectory())) {
		return { ok: false, exitCode: 2, hookFault: true, reason: 'symlink_or_non_dir' };
	}
	if (!dirSt) {
		fs.mkdirSync(kitDir, { recursive: true });
	}
	const fileSt = lstatOrNull(statePath);
	if (fileSt && (fileSt.isSymbolicLink() || !fileSt.isFile())) {
		return { ok: false, exitCode: 2, hookFault: true, reason: 'symlink_or_non_file' };
	}

	const tok = Number(tokens);
	if (!Number.isFinite(tok) || tok < 0) return { ok: false, reason: 'invalid_tokens' };
	const doc = {
		at: String(at),
		role: String(role || 'lead'),
		tokens: Math.trunc(tok),
		advisory: String(advisory || ''),
		nextStep: String(nextStep || ''),
	};
	const payload = `${JSON.stringify(doc)}\n`;
	const buf = Buffer.from(payload, 'utf8');
	if (buf.length > STATE_MAX_BYTES) return { ok: false, reason: 'size_exceeded' };
	if (!isPrintableAsciiBuffer(buf)) return { ok: false, reason: 'non_ascii' };

	const tmpPath = `${statePath}.${process.pid}.${crypto.randomBytes(6).toString('hex')}.tmp`;
	const fd = fs.openSync(tmpPath, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | O_NOFOLLOW, 0o600);
	try {
		fs.writeSync(fd, buf);
	} finally {
		fs.closeSync(fd);
	}
	try {
		fs.renameSync(tmpPath, statePath);
	} catch (e) {
		try { fs.unlinkSync(tmpPath); } catch { /* ignore */ }
		return { ok: false, reason: e && e.code ? e.code : 'rename_failed' };
	}
	return { ok: true, path: statePath, bytes: buf.length, state: doc };
}

export function readLeadHandoffState(repoRoot) {
	if (!repoRoot || typeof repoRoot !== 'string') {
		return { ok: false, reason: 'missing_repo_root' };
	}
	const statePath = path.join(repoRoot, STATE_REL_PATH);
	const st = lstatOrNull(statePath);
	if (!st) return { ok: false, missing: true, reason: 'missing' };
	if (st.isSymbolicLink() || !st.isFile()) {
		return { ok: false, exitCode: 2, hookFault: true, reason: 'symlink_or_non_file' };
	}
	if (st.size > STATE_MAX_BYTES) return { ok: false, reason: 'size_exceeded' };
	let fd;
	try {
		fd = fs.openSync(statePath, fs.constants.O_RDONLY | O_NOFOLLOW);
		const buf = fs.readFileSync(fd);
		if (buf.length > STATE_MAX_BYTES) return { ok: false, reason: 'size_exceeded' };
		if (!isPrintableAsciiBuffer(buf)) return { ok: false, reason: 'non_ascii' };
		const doc = JSON.parse(buf.toString('utf8'));
		if (!doc || typeof doc !== 'object' || Array.isArray(doc)) return { ok: false, reason: 'corrupt_json' };
		if (typeof doc.at !== 'string' || typeof doc.role !== 'string' || !Number.isFinite(doc.tokens) || typeof doc.advisory !== 'string' || typeof doc.nextStep !== 'string') {
			return { ok: false, reason: 'invalid_schema' };
		}
		return { ok: true, state: doc };
	} catch (e) {
		if (e && e.code === 'ELOOP') return { ok: false, exitCode: 2, hookFault: true, reason: 'symlink_or_non_file' };
		return { ok: false, reason: 'corrupt_json' };
	} finally {
		if (fd !== undefined) {
			try { fs.closeSync(fd); } catch { /* ignore */ }
		}
	}
}

export function evaluateLeadHandoff({
	repoRoot = '',
	transcriptPath = '',
	tokens = null,
	cap = LEAD_ADVISORY_CAP,
	optIn = false,
	nextStep = 'Capture state in .kit/lead-handoff-state.json and start a fresh lead session.',
} = {}) {
	if (optIn !== true) {
		return { advisory: false, decision: 'allow', hardBlock: false, tokens: 0, cap };
	}
	const measured = Number.isFinite(Number(tokens)) && tokens !== null
		? Math.max(0, Math.trunc(Number(tokens)))
		: readLeadTokens(transcriptPath).tokens;
	if (measured < cap) {
		return { advisory: false, decision: 'allow', hardBlock: false, tokens: measured, cap };
	}
	const msg = `Lead context at ${measured.toLocaleString('en-US')} (cap ${cap.toLocaleString('en-US')}): advisory self-handoff state saved; start fresh when ready.`.slice(0, 160);
	let written = null;
	if (repoRoot) {
		written = writeLeadHandoffState(repoRoot, {
			role: 'lead',
			tokens: measured,
			advisory: msg,
			nextStep,
		});
	}
	return {
		advisory: true,
		decision: 'allow',
		hardBlock: false,
		tokens: measured,
		cap,
		additionalContext: msg,
		written,
	};
}
