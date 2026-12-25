#!/usr/bin/env node
// U4 (#221-P3): Read-only slow tool call and guard latency auditor.
// Mines .git/kit-guard-latency.log and Claude JSONL transcripts using bounded
// streaming reads (lstatSync symlink/junction refusal, 16 MB cap), excludes
// human-wait idle gaps (>600s) and clock skew, computes p50/p95/p99/max per
// hook and command class, and emits command-class tokens only (no raw shell
// args or env values). Strictly advisory (exit 0 on valid runs, zero writes,
// zero auto-PR/merge, rollbackLatchPath: null). Pure ASCII, Node built-ins only.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const MAX_FILE_BYTES = 16 * 1024 * 1024;
export const DEFAULT_IDLE_GAP_MS = 600_000;
export const HOOK_P95_THRESHOLD_MS = 100;
export const HOOK_MAX_THRESHOLD_MS = 1000;
export const TOOL_P95_THRESHOLD_MS = 2000;
export const TOOL_MAX_THRESHOLD_MS = 5000;

const CHUNK_BYTES = 64 * 1024;
const MAX_DIR_DEPTH = 4;
const O_NOFOLLOW = fs.constants.O_NOFOLLOW || 0;

const BANNED_FLAGS = new Set([
	'--auto-pr',
	'--auto-merge',
	'--fix',
	'--write',
	'--edit',
	'--delete',
	'--purge',
	'--rotate',
	'--truncate',
]);

const USAGE =
	'usage: node user/kit-tools/tool-latency-audit.mjs ' +
	'[--repo <dir>] [--guard-log <file>] [--transcript <file|dir>]... ' +
	'[--idle-gap-ms <ms>] [--max-bytes <bytes>] [--json]\n';

const SECRET_LIKE_RE =
	/(?:^|[_-])(?:sk|ghp|gho|ghu|ghs|ghr|github|akia|aiza|xox|bearer|token|secret|passwd|password|apikey|api_key)(?:[_-]|$)/i;
const SAFE_TOKEN_RE = /^[A-Za-z0-9._-]{1,48}$/;
const SAFE_SUBCMD_RE = /^[a-z][a-z0-9-]{0,20}$/;
const SAFE_SCRIPT_RE = /^[A-Za-z0-9._-]{1,48}\.(?:m|c)?js$/;
const PS_CMDLET_RE = /^[A-Z][a-z]+-[A-Z][A-Za-z]{1,32}$/;

function round1(n) {
	return Math.round(n * 10) / 10;
}

function lstatOrNull(p) {
	try {
		return fs.lstatSync(p);
	} catch (e) {
		if (e && e.code === 'ENOENT') return null;
		throw e;
	}
}

function toAscii(s) {
	return String(s || '').replace(/[^\x20-\x7e]/g, '');
}

function sanitizeToken(raw, fallback = 'unknown') {
	const cleaned = toAscii(raw).trim();
	if (!cleaned || !SAFE_TOKEN_RE.test(cleaned) || SECRET_LIKE_RE.test(cleaned)) {
		return fallback;
	}
	return cleaned;
}

function stripLeadingEnvAndWrappers(command) {
	let text = toAscii(command).trim();
	// Strip leading PowerShell $env:KEY=...; or $VAR=...; assignments.
	for (let i = 0; i < 12; i += 1) {
		const psAssign = /^\$(?:env:)?[A-Za-z_][A-Za-z0-9_]*\s*=\s*(?:"[^"]*"|'[^']*'|[^;\r\n]*)\s*;\s*/i.exec(text);
		if (psAssign) {
			text = text.slice(psAssign[0].length).trim();
			continue;
		}
		const shAssign = /^(?:(?:export|set|env)\s+)?[A-Za-z_][A-Za-z0-9_]*=(?:"[^"]*"|'[^']*'|[^\s;&|]*)\s*(?:;\s*)?/.exec(text);
		if (shAssign) {
			text = text.slice(shAssign[0].length).trim();
			continue;
		}
		break;
	}
	return text;
}

function headTokens(command) {
	const cleaned = stripLeadingEnvAndWrappers(command);
	if (!cleaned) return [];
	// Stop at command separators so we only classify the leading command head.
	const head = cleaned.split(/[|;&\r\n]/, 1)[0].trim();
	if (!head) return [];
	return head.split(/\s+/).slice(0, 4);
}

/**
 * Classifies a tool call into a safe command-class token without echoing raw
 * Bash/PowerShell arguments, file paths, or environment values (NG #475).
 */
export function classifyToolCall(toolName, input) {
	const baseTool = sanitizeToken(toolName, 'unknown');
	const lower = baseTool.toLowerCase();
	const isPowerShell = lower === 'powershell' || lower === 'pwsh';
	const isShell = isPowerShell || lower === 'bash' || lower === 'shell' || lower === 'run_command';
	if (!isShell) return baseTool;

	const prefix = isPowerShell ? 'PowerShell' : 'Bash';
	const rawCmd =
		input && typeof input === 'object'
			? input.command || input.cmd || input.script || ''
			: '';
	const tokens = headTokens(rawCmd);
	if (tokens.length === 0) return `${prefix}:empty`;

	const firstRaw = tokens[0].replace(/^["']|["']$/g, '');
	if (isPowerShell && PS_CMDLET_RE.test(firstRaw)) {
		return `${prefix}:${firstRaw}`;
	}

	const baseCmd = path.basename(firstRaw).replace(/\.(?:exe|cmd|bat)$/i, '');
	if (PS_CMDLET_RE.test(baseCmd)) {
		return `${prefix}:${baseCmd}`;
	}
	const cmdLower = baseCmd.toLowerCase();
	if (!SAFE_TOKEN_RE.test(cmdLower) || SECRET_LIKE_RE.test(cmdLower)) {
		return `${prefix}:other`;
	}

	if (cmdLower === 'node') {
		const second = (tokens[1] || '').replace(/^["']|["']$/g, '');
		if (second === '-e' || second === '--eval' || second === '-p' || second === '--print') {
			return `${prefix}:node:eval`;
		}
		if (second === '--test') {
			return `${prefix}:node:test`;
		}
		if (second && !second.startsWith('-')) {
			const scriptBase = path.basename(second);
			if (SAFE_SCRIPT_RE.test(scriptBase) && !SECRET_LIKE_RE.test(scriptBase)) {
				return `${prefix}:node:${scriptBase}`;
			}
		}
		return `${prefix}:node`;
	}

	if (cmdLower === 'git' || cmdLower === 'npm' || cmdLower === 'npx' || cmdLower === 'pnpm' || cmdLower === 'yarn' || cmdLower === 'gh') {
		const second = (tokens[1] || '').replace(/^["']|["']$/g, '');
		if (SAFE_SUBCMD_RE.test(second) && !SECRET_LIKE_RE.test(second)) {
			return `${prefix}:${cmdLower}:${second}`;
		}
		return `${prefix}:${cmdLower}`;
	}

	return `${prefix}:${cmdLower}`;
}

function percentile(sorted, p) {
	if (sorted.length === 0) return 0;
	const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
	return sorted[idx];
}

export function computeStats(samples) {
	if (!samples || samples.length === 0) {
		return { count: 0, meanMs: 0, p50Ms: 0, p95Ms: 0, p99Ms: 0, maxMs: 0, totalMs: 0 };
	}
	const sorted = samples.slice().sort((a, b) => a - b);
	let total = 0;
	for (let i = 0; i < sorted.length; i += 1) total += sorted[i];
	return {
		count: sorted.length,
		meanMs: round1(total / sorted.length),
		p50Ms: round1(percentile(sorted, 50)),
		p95Ms: round1(percentile(sorted, 95)),
		p99Ms: round1(percentile(sorted, 99)),
		maxMs: round1(sorted[sorted.length - 1]),
		totalMs: round1(total),
	};
}

function forEachBoundedLine(filePath, maxBytes, onLine, skippedFiles) {
	const st = lstatOrNull(filePath);
	if (!st) return { scanned: false, missing: true };
	if (st.isSymbolicLink()) {
		skippedFiles.push({ reason: 'symlink', file: toAscii(path.basename(filePath)) });
		return { scanned: false };
	}
	if (!st.isFile()) {
		skippedFiles.push({ reason: 'not_regular_file', file: toAscii(path.basename(filePath)) });
		return { scanned: false };
	}
	if (st.size > maxBytes) {
		skippedFiles.push({ reason: 'oversize', file: toAscii(path.basename(filePath)) });
		return { scanned: false };
	}

	let fd;
	try {
		fd = fs.openSync(filePath, fs.constants.O_RDONLY | O_NOFOLLOW);
	} catch (e) {
		if (e && (e.code === 'ELOOP' || e.code === 'EPERM' || e.code === 'EINVAL')) {
			skippedFiles.push({ reason: 'symlink', file: toAscii(path.basename(filePath)) });
		}
		return { scanned: false };
	}

	try {
		const fst = fs.fstatSync(fd);
		if (!fst.isFile()) {
			skippedFiles.push({ reason: 'not_regular_file', file: toAscii(path.basename(filePath)) });
			return { scanned: false };
		}
		if (fst.size > maxBytes) {
			skippedFiles.push({ reason: 'oversize', file: toAscii(path.basename(filePath)) });
			return { scanned: false };
		}

		const buf = Buffer.alloc(Math.min(CHUNK_BYTES, Math.max(1, fst.size)));
		let totalRead = 0;
		let carry = '';
		while (totalRead < maxBytes) {
			const toRead = Math.min(buf.length, maxBytes - totalRead);
			const n = fs.readSync(fd, buf, 0, toRead, null);
			if (n <= 0) break;
			totalRead += n;
			const text = carry + buf.toString('utf8', 0, n);
			const parts = text.split('\n');
			carry = parts.pop() || '';
			for (let i = 0; i < parts.length; i += 1) {
				onLine(parts[i]);
			}
		}
		if (carry) onLine(carry);
		return { scanned: true };
	} finally {
		fs.closeSync(fd);
	}
}

function collectTranscriptFiles(targetPath, skippedFiles, outFiles, depth = 0) {
	if (depth > MAX_DIR_DEPTH) return;
	const st = lstatOrNull(targetPath);
	if (!st) return;
	if (st.isSymbolicLink()) {
		skippedFiles.push({ reason: 'symlink', file: toAscii(path.basename(targetPath)) });
		return;
	}
	if (st.isFile()) {
		outFiles.push(targetPath);
		return;
	}
	if (!st.isDirectory()) return;

	let names;
	try {
		names = fs.readdirSync(targetPath).sort();
	} catch {
		return;
	}
	for (const name of names) {
		const child = path.join(targetPath, name);
		const cst = lstatOrNull(child);
		if (!cst) continue;
		if (cst.isSymbolicLink()) {
			skippedFiles.push({ reason: 'symlink', file: toAscii(name) });
			continue;
		}
		if (cst.isDirectory()) {
			collectTranscriptFiles(child, skippedFiles, outFiles, depth + 1);
		} else if (cst.isFile() && /\.jsonl$/i.test(name)) {
			outFiles.push(child);
		}
	}
}

function parseTimestampMs(row) {
	const raw = row.timestamp ?? row.ts ?? row.at;
	if (typeof raw === 'number' && Number.isFinite(raw)) return raw;
	if (typeof raw === 'string' && raw.trim() !== '') {
		const ms = Date.parse(raw);
		if (Number.isFinite(ms)) return ms;
	}
	return null;
}

function scanGuardLog(filePath, maxBytes, hookSamples, state) {
	const res = forEachBoundedLine(
		filePath,
		maxBytes,
		(line) => {
			const trimmed = line.trim();
			if (!trimmed) return;
			let row;
			try {
				row = JSON.parse(trimmed);
			} catch {
				state.sources.guardLog.skippedLines += 1;
				return;
			}
			if (!row || typeof row !== 'object' || typeof row.hook !== 'string') {
				state.sources.guardLog.skippedLines += 1;
				return;
			}
			if (typeof row.ms !== 'number' || !Number.isFinite(row.ms) || row.ms < 0) {
				state.excluded.clockSkew += 1;
				return;
			}
			const hookName = sanitizeToken(path.basename(row.hook), 'unknown-hook');
			if (!hookSamples.has(hookName)) hookSamples.set(hookName, []);
			hookSamples.get(hookName).push(row.ms);
			state.sources.guardLog.rows += 1;
		},
		state.skippedFiles,
	);
	if (res.scanned) state.sources.guardLog.scanned += 1;
}

function scanTranscript(filePath, maxBytes, idleGapMs, toolSamples, state) {
	const pending = new Map();
	const recordCall = (toolClass, ms) => {
		if (!Number.isFinite(ms) || ms < 0) {
			state.excluded.clockSkew += 1;
			return;
		}
		if (ms > idleGapMs) {
			state.excluded.idleGap += 1;
			return;
		}
		if (!toolSamples.has(toolClass)) toolSamples.set(toolClass, []);
		toolSamples.get(toolClass).push(ms);
		state.sources.transcripts.calls += 1;
	};

	const res = forEachBoundedLine(
		filePath,
		maxBytes,
		(line) => {
			const trimmed = line.trim();
			if (!trimmed) return;
			let row;
			try {
				row = JSON.parse(trimmed);
			} catch {
				state.sources.transcripts.skippedLines += 1;
				return;
			}
			if (!row || typeof row !== 'object') {
				state.sources.transcripts.skippedLines += 1;
				return;
			}

			const tsMs = parseTimestampMs(row);
			const blocks = Array.isArray(row.message?.content)
				? row.message.content
				: Array.isArray(row.content)
					? row.content
					: null;

			if (blocks) {
				for (const block of blocks) {
					if (!block || typeof block !== 'object') continue;
					if (block.type === 'tool_use' && typeof block.id === 'string' && block.id) {
						if (tsMs === null) {
							state.sources.transcripts.skippedLines += 1;
							continue;
						}
						pending.set(block.id, {
							toolClass: classifyToolCall(block.name, block.input),
							startMs: tsMs,
						});
					} else if (block.type === 'tool_result' && typeof block.tool_use_id === 'string') {
						const start = pending.get(block.tool_use_id);
						if (!start) continue;
						pending.delete(block.tool_use_id);
						if (tsMs === null) {
							state.sources.transcripts.skippedLines += 1;
							continue;
						}
						recordCall(start.toolClass, tsMs - start.startMs);
					}
				}
				return;
			}

			if ((row.type === 'tool_use' || row.type === 'tool_call') && typeof row.id === 'string' && row.id) {
				if (tsMs !== null) {
					pending.set(row.id, {
						toolClass: classifyToolCall(row.name || row.tool_name, row.input),
						startMs: tsMs,
					});
				} else {
					state.sources.transcripts.skippedLines += 1;
				}
				return;
			}

			if (row.type === 'tool_result') {
				const refId = row.tool_use_id || row.call_id || row.id;
				if (typeof refId === 'string' && pending.has(refId)) {
					const start = pending.get(refId);
					pending.delete(refId);
					if (tsMs !== null) {
						recordCall(start.toolClass, tsMs - start.startMs);
					} else {
						state.sources.transcripts.skippedLines += 1;
					}
					return;
				}
				const directMs = row.duration_ms ?? row.durationMs ?? row.ms;
				if (typeof directMs === 'number') {
					recordCall(classifyToolCall(row.tool_name || row.name, row.input), directMs);
				}
				return;
			}

			if (tsMs === null && (row.timestamp !== undefined || row.ts !== undefined || row.at !== undefined)) {
				state.sources.transcripts.skippedLines += 1;
			}
		},
		state.skippedFiles,
	);
	if (res.scanned) state.sources.transcripts.scanned += 1;
}

export function auditLatency(options = {}) {
	const maxBytes = Math.min(
		MAX_FILE_BYTES,
		Math.max(1, Number.isFinite(options.maxBytes) ? Math.floor(options.maxBytes) : MAX_FILE_BYTES),
	);
	const idleGapMs =
		Number.isFinite(options.idleGapMs) && options.idleGapMs >= 0
			? options.idleGapMs
			: DEFAULT_IDLE_GAP_MS;

	const state = {
		sources: {
			guardLog: { scanned: 0, rows: 0, skippedLines: 0 },
			transcripts: { scanned: 0, calls: 0, skippedLines: 0 },
		},
		excluded: {
			idleGap: 0,
			clockSkew: 0,
		},
		skippedFiles: [],
	};

	const hookSamples = new Map();
	const toolSamples = new Map();

	const guardLogPath =
		options.guardLog ||
		(options.repo ? path.join(options.repo, '.git', 'kit-guard-latency.log') : null);
	if (guardLogPath) {
		scanGuardLog(guardLogPath, maxBytes, hookSamples, state);
	}

	const transcriptTargets = Array.isArray(options.transcripts) ? options.transcripts : [];
	const transcriptFiles = [];
	for (const target of transcriptTargets) {
		collectTranscriptFiles(target, state.skippedFiles, transcriptFiles, 0);
	}
	for (const file of transcriptFiles) {
		scanTranscript(file, maxBytes, idleGapMs, toolSamples, state);
	}

	const hooks = {};
	const flaggedHooks = [];
	for (const name of [...hookSamples.keys()].sort()) {
		const stats = computeStats(hookSamples.get(name));
		hooks[name] = stats;
		const reasons = [];
		if (stats.p95Ms > HOOK_P95_THRESHOLD_MS) reasons.push(`p95>${HOOK_P95_THRESHOLD_MS}ms`);
		if (stats.maxMs > HOOK_MAX_THRESHOLD_MS) reasons.push(`max>${HOOK_MAX_THRESHOLD_MS}ms`);
		if (reasons.length > 0) {
			flaggedHooks.push({ kind: 'slow_hook', name, ...stats, reasons });
		}
	}

	const toolClasses = {};
	const flaggedTools = [];
	for (const name of [...toolSamples.keys()].sort()) {
		const stats = computeStats(toolSamples.get(name));
		toolClasses[name] = stats;
		const reasons = [];
		if (stats.p95Ms > TOOL_P95_THRESHOLD_MS) reasons.push(`p95>${TOOL_P95_THRESHOLD_MS}ms`);
		if (stats.maxMs > TOOL_MAX_THRESHOLD_MS) reasons.push(`max>${TOOL_MAX_THRESHOLD_MS}ms`);
		if (reasons.length > 0) {
			flaggedTools.push({ kind: 'slow_tool', name, ...stats, reasons });
		}
	}

	return {
		ok: true,
		advisory: true,
		rollbackLatchPath: null,
		thresholds: {
			hookP95Ms: HOOK_P95_THRESHOLD_MS,
			hookMaxMs: HOOK_MAX_THRESHOLD_MS,
			toolP95Ms: TOOL_P95_THRESHOLD_MS,
			toolMaxMs: TOOL_MAX_THRESHOLD_MS,
			idleGapMs,
			maxFileBytes: maxBytes,
		},
		sources: state.sources,
		excluded: state.excluded,
		skippedFiles: state.skippedFiles,
		hooks,
		toolClasses,
		flaggedHooks,
		flaggedTools,
		findings: [...flaggedHooks, ...flaggedTools],
	};
}

export function formatReport(report) {
	const lines = [];
	lines.push('tool-latency-audit (read-only, advisory)');
	lines.push(
		`sources: guard_logs=${report.sources.guardLog.scanned} rows=${report.sources.guardLog.rows} ` +
			`transcripts=${report.sources.transcripts.scanned} calls=${report.sources.transcripts.calls}`,
	);
	lines.push(
		`excluded: idle_gap=${report.excluded.idleGap} clock_skew=${report.excluded.clockSkew} ` +
			`skipped_files=${report.skippedFiles.length}`,
	);

	const hookNames = Object.keys(report.hooks);
	if (hookNames.length > 0) {
		lines.push('hooks:');
		for (const name of hookNames) {
			const s = report.hooks[name];
			lines.push(`  ${name} n=${s.count} p50=${s.p50Ms}ms p95=${s.p95Ms}ms p99=${s.p99Ms}ms max=${s.maxMs}ms`);
		}
	}

	const toolNames = Object.keys(report.toolClasses);
	if (toolNames.length > 0) {
		lines.push('tool_classes:');
		for (const name of toolNames) {
			const s = report.toolClasses[name];
			lines.push(`  ${name} n=${s.count} p50=${s.p50Ms}ms p95=${s.p95Ms}ms p99=${s.p99Ms}ms max=${s.maxMs}ms`);
		}
	}

	if (report.findings.length > 0) {
		lines.push('flagged:');
		for (const f of report.findings) {
			lines.push(`  [${f.kind}] ${f.name} (${f.reasons.join(', ')}) p95=${f.p95Ms}ms max=${f.maxMs}ms`);
		}
	} else {
		lines.push('flagged: none');
	}
	return `${lines.join('\n')}\n`;
}

export function parseArgs(argv) {
	const opts = {
		repo: null,
		guardLog: null,
		transcripts: [],
		json: false,
		idleGapMs: DEFAULT_IDLE_GAP_MS,
		maxBytes: MAX_FILE_BYTES,
	};
	for (let i = 0; i < argv.length; i += 1) {
		const a = argv[i];
		if (BANNED_FLAGS.has(a)) {
			return { error: `tool-latency-audit: read-only tool; banned mutation flag: ${toAscii(a)}\n` };
		}
		if (a === '--json') {
			opts.json = true;
		} else if (a === '--repo') {
			const next = argv[++i];
			if (!next || next.startsWith('-')) return { error: USAGE };
			opts.repo = next;
		} else if (a === '--guard-log') {
			const next = argv[++i];
			if (!next || next.startsWith('-')) return { error: USAGE };
			opts.guardLog = next;
		} else if (a === '--transcript') {
			const next = argv[++i];
			if (!next || next.startsWith('-')) return { error: USAGE };
			opts.transcripts.push(next);
		} else if (a === '--idle-gap-ms') {
			const next = Number(argv[++i]);
			if (!Number.isFinite(next) || next < 0) return { error: USAGE };
			opts.idleGapMs = next;
		} else if (a === '--max-bytes') {
			const next = Number(argv[++i]);
			if (!Number.isFinite(next) || next <= 0) return { error: USAGE };
			opts.maxBytes = Math.min(MAX_FILE_BYTES, Math.floor(next));
		} else {
			return { error: `tool-latency-audit: unknown option: ${toAscii(a)}\n${USAGE}` };
		}
	}
	if (!opts.guardLog && !opts.repo && opts.transcripts.length === 0) {
		opts.repo = process.cwd();
	}
	return { opts };
}

export function main(argv) {
	const parsed = parseArgs(argv);
	if (parsed.error) {
		process.stderr.write(parsed.error);
		return 2;
	}
	const report = auditLatency(parsed.opts);
	const out = parsed.opts.json ? `${JSON.stringify(report)}\n` : formatReport(report);
	process.stdout.write(out);
	return 0;
}

function runDirectly() {
	try {
		return fs.realpathSync(process.argv[1]) === fs.realpathSync(fileURLToPath(import.meta.url));
	} catch {
		return false;
	}
}

if (runDirectly()) {
	process.exitCode = main(process.argv.slice(2));
}
