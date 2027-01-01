'use strict';
// W12 (Intake #145): process-tier shell linter PreToolUse hook.
// Catches malformed shell syntax (unclosed quotes, braces, parens) and missing relative `node ./x` script paths.
// Zero updatedInput, pure ASCII denial messages strictly <= 128 bytes.
// Follows holds.json mode ("log" -> "enforce"); in "log" mode it appends one row and returns null.
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

const HOOK = 'shell-lint';
const MAX_DENY = 128;
const SHELLS = new Set(['Bash', 'PowerShell', 'Monitor', 'mcp__terminal__run_in_terminal']);

function toAscii128(text) {
	const clean = String(text || '').replace(/[^\x0a\x20-\x7e]/g, '?');
	if (Buffer.byteLength(clean, 'utf8') <= MAX_DENY) return clean;
	return clean.slice(0, MAX_DENY - 3) + '...';
}

function denyMessage(issue, alt) {
	const msg = `Blocked (shell-lint): ${issue}.\nSafe alt: ${alt}.`;
	if (Buffer.byteLength(msg, 'utf8') <= MAX_DENY && /^[\x0a\x20-\x7e]*$/.test(msg)) return msg;
	const prefix = 'Blocked (shell-lint): ';
	const suffix = `.\nSafe alt: ${alt}.`;
	const room = Math.max(8, MAX_DENY - Buffer.byteLength(prefix + suffix, 'utf8'));
	const trimmed = String(issue || '').replace(/[^\x20-\x7e]/g, '?').slice(0, room);
	return toAscii128(`${prefix}${trimmed}${suffix}`);
}

function commonDirFs(from) {
	if (typeof from !== 'string' || !from) return null;
	let dir = path.resolve(from);
	for (;;) {
		const dotGit = path.join(dir, '.git');
		try {
			const st = fs.statSync(dotGit);
			if (st.isDirectory()) return dotGit;
			if (st.isFile()) {
				const m = /^gitdir:\s*(.+)$/m.exec(fs.readFileSync(dotGit, 'utf8'));
				if (!m) return null;
				const gitdir = path.resolve(dir, m[1].trim());
				try { return path.resolve(gitdir, fs.readFileSync(path.join(gitdir, 'commondir'), 'utf8').trim()); } catch { return gitdir; }
			}
		} catch { /* walk up */ }
		const up = path.dirname(dir);
		if (up === dir) return null;
		dir = up;
	}
}

function logFinding(cwd, reason) {
	try {
		const common = commonDirFs(cwd);
		if (!common) return;
		const cleanReason = toAscii128(reason);
		const row = { kind: 'shell-lint', id: HOOK, hook: HOOK, mode: 'log', reason: cleanReason, cause: cleanReason, at: new Date().toISOString() };
		fs.appendFileSync(path.join(common, 'kit-guard-open.log'), `${JSON.stringify(row)}\n`);
	} catch { /* logging must never break hook execution */ }
}

function readMode() {
	try {
		const hm = require('./hold-mode.cjs');
		return typeof hm.mode === 'function' ? hm.mode(HOOK) : 'enforce';
	} catch {
		return 'enforce';
	}
}

// Parse heredoc delimiter at `<<`, `<<-` with optional quotes or backslash.
function matchHeredoc(cmd, idx) {
	if (cmd[idx] !== '<' || cmd[idx + 1] !== '<') return null;
	if (cmd[idx + 2] === '<') return null; // bash here-string <<<
	let j = idx + 2;
	let stripTabs = false;
	if (cmd[j] === '-') { stripTabs = true; j++; }
	while (j < cmd.length && (cmd[j] === ' ' || cmd[j] === '\t')) j++;
	let quote = '';
	if (cmd[j] === "'" || cmd[j] === '"') { quote = cmd[j]; j++; }
	else if (cmd[j] === '\\') { j++; }
	let delim = '';
	while (j < cmd.length) {
		const ch = cmd[j];
		if (quote) {
			if (ch === quote) { j++; break; }
			delim += ch;
		} else if (/[ \t\r\n;&|()<>]/.test(ch)) {
			break;
		} else {
			delim += ch;
		}
		j++;
	}
	if (!delim) return null;
	return { delim, stripTabs, next: j };
}

// Scan shell command for unclosed quotes, parens, or braces while respecting comments, escapes, here-strings, and heredocs.
function findSyntaxIssue(cmd, isPowerShell) {
	let quote = '';
	let ansiC = false;
	let parens = 0;
	let braces = 0;
	let pendingHeredocs = [];
	let atWordStart = true;

	for (let i = 0; i < cmd.length; i++) {
		const ch = cmd[i];
		const next = cmd[i + 1];

		if (ch === '\n' && !quote && pendingHeredocs.length > 0) {
			let pos = i + 1;
			while (pendingHeredocs.length > 0 && pos <= cmd.length) {
				const hd = pendingHeredocs.shift();
				while (pos <= cmd.length) {
					const nl = cmd.indexOf('\n', pos);
					const end = nl < 0 ? cmd.length : nl;
					let line = cmd.slice(pos, end).replace(/\r$/, '');
					if (hd.stripTabs) line = line.replace(/^\t+/, '');
					pos = nl < 0 ? cmd.length + 1 : nl + 1;
					if (line === hd.delim) break;
				}
			}
			i = pos - 1;
			atWordStart = true;
			continue;
		}

		// PowerShell here-string (@' ... '@ or @" ... "@) at end of line.
		if (isPowerShell && !quote && ch === '@' && (next === "'" || next === '"')) {
			const nl = cmd.indexOf('\n', i + 2);
			const rest = nl < 0 ? cmd.slice(i + 2) : cmd.slice(i + 2, nl);
			if (/^[ \t]*\r?$/.test(rest) && nl >= 0) {
				const closeMark = `${next}@`;
				let pos = nl + 1;
				let closed = false;
				while (pos <= cmd.length) {
					const endNl = cmd.indexOf('\n', pos);
					const end = endNl < 0 ? cmd.length : endNl;
					const line = cmd.slice(pos, end).replace(/\r$/, '');
					if (line.startsWith(closeMark)) {
						i = pos + closeMark.length - 1;
						closed = true;
						break;
					}
					if (endNl < 0) break;
					pos = endNl + 1;
				}
				if (!closed) return { issue: 'unclosed here-string', alt: `close ${closeMark} at line start` };
				atWordStart = false;
				continue;
			}
		}

		// PowerShell block comment <# ... #>
		if (isPowerShell && !quote && ch === '<' && next === '#') {
			const close = cmd.indexOf('#>', i + 2);
			if (close < 0) return { issue: 'unclosed block comment', alt: 'close <# with #>' };
			i = close + 1;
			atWordStart = true;
			continue;
		}

		// Line comments (# ...) in Bash and PowerShell when at word boundary.
		if (!quote && ch === '#' && atWordStart) {
			const nl = cmd.indexOf('\n', i + 1);
			if (nl < 0) break;
			i = nl - 1;
			atWordStart = true;
			continue;
		}

		if (quote === "'") {
			if (ansiC && ch === '\\' && i + 1 < cmd.length) { i++; continue; }
			if (isPowerShell && ch === "'" && next === "'") { i++; continue; }
			if (ch === "'") { quote = ''; ansiC = false; }
			continue;
		}

		if (quote === '"') {
			if (isPowerShell && ch === '`' && i + 1 < cmd.length) { i++; continue; }
			if (!isPowerShell && ch === '\\' && i + 1 < cmd.length) { i++; continue; }
			if (ch === '"') quote = '';
			continue;
		}

		// Unquoted escape
		if (!isPowerShell && ch === '\\' && i + 1 < cmd.length) {
			i++;
			atWordStart = false;
			continue;
		}
		if (isPowerShell && ch === '`' && i + 1 < cmd.length) {
			i++;
			atWordStart = false;
			continue;
		}

		// Bash heredoc start
		if (!isPowerShell && ch === '<' && next === '<') {
			const hd = matchHeredoc(cmd, i);
			if (hd) {
				pendingHeredocs.push(hd);
				i = hd.next - 1;
				atWordStart = true;
				continue;
			}
		}

		if (ch === "'" || ch === '"') {
			quote = ch;
			ansiC = !isPowerShell && ch === "'" && cmd[i - 1] === '$';
			atWordStart = false;
			continue;
		}

		if (ch === '(') { parens++; atWordStart = true; continue; }
		if (ch === ')') { if (parens > 0) parens--; atWordStart = false; continue; }
		if (ch === '{') { braces++; atWordStart = isPowerShell || cmd[i - 1] !== '$'; continue; }
		if (ch === '}') { if (braces > 0) braces--; atWordStart = false; continue; }

		atWordStart = /[\s;&|\n]/.test(ch);
	}

	if (quote === "'") return { issue: 'unclosed single quote', alt: 'close the quote' };
	if (quote === '"') return { issue: 'unclosed double quote', alt: 'close the quote' };
	if (parens > 0) return { issue: 'unclosed paren', alt: 'balance ( and )' };
	if (braces > 0) return { issue: 'unclosed brace', alt: 'balance { and }' };
	return null;
}

// Strip bash heredoc bodies from a command while preserving lines outside heredocs.
function stripHeredocBodies(cmd) {
	let out = '';
	let quote = '';
	let ansiC = false;
	let pendingHeredocs = [];
	let atWordStart = true;

	for (let i = 0; i < cmd.length; i++) {
		const ch = cmd[i];
		const next = cmd[i + 1];

		if (ch === '\n' && !quote && pendingHeredocs.length > 0) {
			out += '\n';
			let pos = i + 1;
			while (pendingHeredocs.length > 0 && pos <= cmd.length) {
				const hd = pendingHeredocs.shift();
				while (pos <= cmd.length) {
					const nl = cmd.indexOf('\n', pos);
					const end = nl < 0 ? cmd.length : nl;
					let line = cmd.slice(pos, end).replace(/\r$/, '');
					if (hd.stripTabs) line = line.replace(/^\t+/, '');
					pos = nl < 0 ? cmd.length + 1 : nl + 1;
					if (line === hd.delim) break;
				}
			}
			i = pos - 1;
			atWordStart = true;
			continue;
		}

		if (!quote && ch === '#' && atWordStart) {
			const nl = cmd.indexOf('\n', i + 1);
			if (nl < 0) { out += cmd.slice(i); break; }
			out += cmd.slice(i, nl);
			i = nl - 1;
			atWordStart = true;
			continue;
		}

		if (quote === "'") {
			out += ch;
			if (ansiC && ch === '\\' && i + 1 < cmd.length) { out += next; i++; continue; }
			if (ch === "'") { quote = ''; ansiC = false; }
			continue;
		}

		if (quote === '"') {
			out += ch;
			if (ch === '\\' && i + 1 < cmd.length) { out += next; i++; continue; }
			if (ch === '"') quote = '';
			continue;
		}

		if (ch === '\\' && i + 1 < cmd.length) {
			out += ch + next;
			i++;
			atWordStart = false;
			continue;
		}

		if (ch === '<' && next === '<') {
			const hd = matchHeredoc(cmd, i);
			if (hd) {
				pendingHeredocs.push(hd);
				out += cmd.slice(i, hd.next);
				i = hd.next - 1;
				atWordStart = true;
				continue;
			}
		}

		if (ch === "'" || ch === '"') {
			quote = ch;
			ansiC = ch === "'" && cmd[i - 1] === '$';
			out += ch;
			atWordStart = false;
			continue;
		}

		out += ch;
		atWordStart = /[\s;&|\n({]/.test(ch) && !(ch === '{' && cmd[i - 1] === '$');
	}
	return out;
}

// Split a single line on `;`, `&&`, `||` outside quotes.
function splitSegments(line, isPowerShell) {
	const segs = [];
	let cur = '';
	let quote = '';
	let ansiC = false;

	for (let i = 0; i < line.length; i++) {
		const ch = line[i];
		const next = line[i + 1];

		if (quote === "'") {
			cur += ch;
			if (ansiC && ch === '\\' && i + 1 < line.length) { cur += next; i++; continue; }
			if (isPowerShell && ch === "'" && next === "'") { cur += next; i++; continue; }
			if (ch === "'") { quote = ''; ansiC = false; }
			continue;
		}
		if (quote === '"') {
			cur += ch;
			if (isPowerShell && ch === '`' && i + 1 < line.length) { cur += next; i++; continue; }
			if (!isPowerShell && ch === '\\' && i + 1 < line.length) { cur += next; i++; continue; }
			if (ch === '"') quote = '';
			continue;
		}
		if (!isPowerShell && ch === '\\' && i + 1 < line.length) {
			cur += ch + next;
			i++;
			continue;
		}
		if (isPowerShell && ch === '`' && i + 1 < line.length) {
			cur += ch + next;
			i++;
			continue;
		}
		if (ch === "'" || ch === '"') {
			quote = ch;
			ansiC = !isPowerShell && ch === "'" && line[i - 1] === '$';
			cur += ch;
			continue;
		}
		if (ch === ';') {
			segs.push(cur);
			cur = '';
			continue;
		}
		if ((ch === '&' && next === '&') || (ch === '|' && next === '|')) {
			segs.push(cur);
			cur = '';
			i++;
			continue;
		}
		cur += ch;
	}
	segs.push(cur);
	return segs;
}

// Check simple `cd <dir>; node ./x` segments for missing explicit relative script paths.
function findMissingNodeScript(cmd, initialCwd, isPowerShell = false) {
	if (!initialCwd || typeof initialCwd !== 'string') return null;
	// Strip heredoc bodies before scanning segments so prose never triggers path checks.
	const cleaned = isPowerShell ? cmd : stripHeredocBodies(cmd);
	const lines = cleaned.split(/\r?\n/);
	let curDir = path.resolve(initialCwd);
	let dirExists = true;
	try { dirExists = fs.existsSync(curDir); } catch { dirExists = false; }

	for (const rawLine of lines) {
		const trimmed = rawLine.trim();
		if (!trimmed || trimmed.startsWith('#')) continue;
		const segments = splitSegments(trimmed, isPowerShell);
		for (const seg of segments) {
			const s = seg.trim().replace(/^\(\s*/, '').replace(/\s*\)$/, '');
			if (!s || s.startsWith('#')) continue;
			const cdMatch = /^(?:cd|chdir|pushd|set-location|sl|push-location)\s+(.+)$/i.exec(s);
			if (cdMatch) {
				const rawTarget = cdMatch[1].trim().replace(/^["']|["']$/g, '').split(/\s+/)[0];
				if (rawTarget && !/[$`*?<>]/.test(rawTarget)) {
					curDir = path.resolve(curDir, rawTarget);
					try { dirExists = fs.existsSync(curDir); } catch { dirExists = false; }
				} else {
					dirExists = false;
				}
				continue;
			}
			const nodeMatch = /^node(?:\.exe)?\s+(?:\.\.?[\\/][^\s;&|'")]*|["']\.[\\/][^"']+["'])/i.exec(s);
			if (!nodeMatch || !dirExists) continue;
			const rawArg = s.replace(/^node(?:\.exe)?\s+/i, '').trim().split(/\s+/)[0];
			const scriptArg = rawArg.replace(/^["']|["']$/g, '');
			if (!/^\.[\\/]/.test(scriptArg)) continue;
			if (/[$`*?<>]/.test(scriptArg)) continue;
			const fullPath = path.resolve(curDir, scriptArg);
			if (!fs.existsSync(fullPath)) {
				return { issue: `missing script ${scriptArg}`, alt: 'check path or cd first' };
			}
		}
	}
	return null;
}

// Strip comments, heredoc bodies, PS here-strings, and quoted string contents so shadow scans ignore prose/URLs.
function stripQuotedAndComments(cmd, isPowerShell) {
	const src = isPowerShell ? cmd : stripHeredocBodies(cmd);
	let out = '';
	let quote = '';
	let ansiC = false;
	let atWordStart = true;

	for (let i = 0; i < src.length; i++) {
		const ch = src[i];
		const next = src[i + 1];

		if (isPowerShell && !quote && ch === '@' && (next === "'" || next === '"')) {
			const nl = src.indexOf('\n', i + 2);
			const rest = nl < 0 ? src.slice(i + 2) : src.slice(i + 2, nl);
			if (/^[ \t]*\r?$/.test(rest) && nl >= 0) {
				const closeMark = `${next}@`;
				let pos = nl + 1;
				while (pos <= src.length) {
					const endNl = src.indexOf('\n', pos);
					const end = endNl < 0 ? src.length : endNl;
					const line = src.slice(pos, end).replace(/\r$/, '');
					if (line.startsWith(closeMark)) {
						i = pos + closeMark.length - 1;
						break;
					}
					if (endNl < 0) { i = src.length; break; }
					pos = endNl + 1;
				}
				out += '""';
				atWordStart = false;
				continue;
			}
		}

		if (isPowerShell && !quote && ch === '<' && next === '#') {
			const close = src.indexOf('#>', i + 2);
			if (close < 0) break;
			i = close + 1;
			atWordStart = true;
			continue;
		}

		if (!quote && ch === '#' && atWordStart) {
			const nl = src.indexOf('\n', i + 1);
			if (nl < 0) break;
			out += '\n';
			i = nl;
			atWordStart = true;
			continue;
		}

		if (quote === "'") {
			if (ansiC && ch === '\\' && i + 1 < src.length) { i++; continue; }
			if (isPowerShell && ch === "'" && next === "'") { i++; continue; }
			if (ch === "'") { quote = ''; ansiC = false; out += "'"; }
			continue;
		}

		if (quote === '"') {
			if (isPowerShell && ch === '`' && i + 1 < src.length) { i++; continue; }
			if (!isPowerShell && ch === '\\' && i + 1 < src.length) { i++; continue; }
			if (ch === '"') { quote = ''; out += '"'; }
			continue;
		}

		if (!isPowerShell && ch === '\\' && i + 1 < src.length) {
			i++;
			out += ' ';
			atWordStart = false;
			continue;
		}
		if (isPowerShell && ch === '`' && i + 1 < src.length) {
			i++;
			out += ' ';
			atWordStart = false;
			continue;
		}

		if (ch === "'" || ch === '"') {
			quote = ch;
			ansiC = !isPowerShell && ch === "'" && src[i - 1] === '$';
			out += ch;
			atWordStart = false;
			continue;
		}

		out += ch;
		atWordStart = /[\s;&|\n({]/.test(ch) && !(ch === '{' && src[i - 1] === '$');
	}
	return out;
}

// Detect sleep/poll loops and unmanaged nohup / & background jobs (shadow-mode only).
function findBgOrPollIssue(cmd, isPowerShell = false) {
	if (!cmd || typeof cmd !== 'string') return null;
	const clean = stripQuotedAndComments(cmd, isPowerShell);

	if (isPowerShell) {
		if (/\b(?:while|for|foreach|do)\b[\s\S]*?\b(?:start-sleep|sleep)\b/i.test(clean)) {
			return { issue: 'sleep/poll loop detected', alt: 'use reactive wake or event wait' };
		}
		return null;
	}

	if (/\b(?:while|until|for)\b[\s\S]*?\bsleep\b/i.test(clean)) {
		return { issue: 'sleep/poll loop detected', alt: 'use reactive wake or event wait' };
	}

	if (/(?:^|[;&|\n(])\s*nohup\b/i.test(clean)) {
		return { issue: 'unmanaged nohup background job', alt: 'use managed background task' };
	}

	for (let i = 0; i < clean.length; i++) {
		if (clean[i] !== '&') continue;
		const prev = clean[i - 1] || '';
		const next = clean[i + 1] || '';
		if (next === '&' || prev === '&') { i++; continue; }
		if (prev === '>' || prev === '<') continue;
		if (next === '>') continue;
		return { issue: 'unmanaged background job (&)', alt: 'use managed background task' };
	}

	return null;
}

function check(input) {
	if (!input || typeof input !== 'object') return null;
	const tool = String(input.tool_name || '');
	if (!SHELLS.has(tool)) return null;
	const cmd = input.tool_input && typeof input.tool_input.command === 'string' ? input.tool_input.command : '';
	if (!cmd) return null;
	const isPowerShell = tool === 'PowerShell';
	const finding = findSyntaxIssue(cmd, isPowerShell) || findMissingNodeScript(cmd, input.cwd || process.cwd(), isPowerShell);
	if (!finding) {
		const shadow = findBgOrPollIssue(cmd, isPowerShell);
		if (shadow) logFinding(input.cwd || process.cwd(), denyMessage(shadow.issue, shadow.alt));
		return null;
	}
	const reason = denyMessage(finding.issue, finding.alt);
	if (readMode() === 'log') {
		logFinding(input.cwd || process.cwd(), reason);
		return null;
	}
	return {
		hookSpecificOutput: {
			hookEventName: 'PreToolUse',
			permissionDecision: 'deny',
			permissionDecisionReason: reason,
		},
	};
}

// Validate a shadow-intake-145-hook-hints.jsonl row contract.
function validateShadowRow(row) {
	if (!row || typeof row !== 'object' || Array.isArray(row)) return false;
	const keys = ['at', 'canary', 'hook', 'openDelta', 'fpDelta', 'hookFault', 'rowSha256'];
	for (const k of keys) if (!(k in row)) return false;
	if (typeof row.at !== 'string' || Number.isNaN(Date.parse(row.at))) return false;
	if (typeof row.canary !== 'string' || !row.canary) return false;
	if (typeof row.hook !== 'string' || !row.hook) return false;
	if (typeof row.openDelta !== 'number' || typeof row.fpDelta !== 'number' || typeof row.hookFault !== 'number') return false;
	if (!/^[0-9a-f]{64}$/.test(String(row.rowSha256))) return false;
	if ('rollbackLatchPath' in row && row.rollbackLatchPath !== null) return false;
	const line = JSON.stringify(row);
	if (!/^[\x20-\x7e]*$/.test(line) || Buffer.byteLength(line, 'utf8') > 400) return false;
	const payload = { ...row };
	delete payload.rowSha256;
	const expect = crypto.createHash('sha256').update(JSON.stringify(payload)).digest('hex');
	return row.rowSha256 === expect;
}

if (require.main === module) {
	let input = null;
	try { input = JSON.parse(fs.readFileSync(0, 'utf8') || '{}'); } catch { input = null; }
	const out = check(input);
	if (out) process.stdout.write(JSON.stringify(out));
}

module.exports = { check, findSyntaxIssue, findMissingNodeScript, findBgOrPollIssue, validateShadowRow, denyMessage };
