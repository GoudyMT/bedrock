'use strict';
const fs = require('fs');
const path = require('path');
const os = require('os');
// How both guards (guard-delete.cjs, guard-outward.cjs) read a command, in one place (M27): a spelling read right
// here is read right by both. It reads the text the way its shell will, then splits it into commands and words;
// each guard matches its own rules on the result. A value built at run time stays unread.
const BACKSLASH = String.fromCharCode(92);
const BACKTICK = String.fromCharCode(96);
const LF = String.fromCharCode(10);
const CR = String.fromCharCode(13);
// The longest a brace expansion may grow: groups side by side multiply (x{a,b}{c,d} is four words).
const MAX_PLAIN = 100000;
// The most brace groups read; past it the rest asks. Far more than any real command holds.
const MAX_GROUPS = 500;
// < and > start a redirection, read inside a command (its target is marked), not a break between commands.
const SEGMENT_BREAKS = new Set([';', '|', '&', '(', ')', '{', '}', LF]);

// Characters a shell reads like ASCII ones: curly quotes, Unicode dashes and spaces.
function normalize(text) {
	let out = '';
	for (const ch of text) {
		const c = ch.codePointAt(0);
		if (c >= 0x2018 && c <= 0x201b) out += "'";
		else if (c >= 0x201c && c <= 0x201e) out += '"';
		else if (c >= 0x2013 && c <= 0x2015) out += '-';
		else if (c === 0xa0 || c === 0x85 || c === 0x1680 || (c >= 0x2000 && c <= 0x200a) || c === 0x2028 || c === 0x2029 || c === 0x202f || c === 0x205f || c === 0x3000 || c === 0xfeff) out += ' ';
		else out += ch;
	}
	return out;
}

// A command the way its shell will read it: escapes, carets, empty expansions and braces gone. Each guard reads this
// beside the text as written, so one rule covers every spelling these make. Values built at run time stay unread.
function plainText(text, tool) {
	let s = normalize(text).replace(/[\\`^]\r?\n/g, '');
	s = s.replace(/`(?=\S)/g, '');
	if (!/powershell/i.test(String(tool))) s = s.split(/(\s+)/).map((w) => (/^["']?[A-Za-z]:\\/.test(w) ? w : w.replace(/\\(?!\\)/g, ''))).join('');
	if (/\bcmd\b/i.test(s)) s = s.replace(/\^(?=[\w.-])/g, '');
	s = s.replace(/\$\(\s*\)|\$\{\s*\}|\$""|\$''/g, '').replace(/\$(?=['"])/g, '').replace(/(?<=\S)(?:''|"")(?=\S)/g, '');
	if (/powershell/i.test(String(tool))) return s;
	// A group's prefix is read whole (it starts after a space, a brace, a quote or the text's start): a prefix that may
	// start anywhere made each read scan a long run of signs again from every place in it (the 1.23.0 sweep).
	// K241 (build 23a): the suffix runs on over later groups, so groups side by side multiply as bash reads them
	// ({.,x}{claude,y} is .claude .y xclaude xy); inside an outer group it stops at that group's brace (side below).
	const brace = /(?<![^\s{}'"])([^\s{}'"]*)\{([^\s{}]*,[^\s{}]*)\}([^\s'"]*)/;
	// A sequence group ({r..r}m, {1..3}, {a..e..2}) is a brace expansion too (the 1.23.0 sweep).
	const sequence = /(?<![^\s{}'"])([^\s{}'"]*)\{([A-Za-z]|-?\d+)\.\.([A-Za-z]|-?\d+)(?:\.\.(-?\d+))?\}([^\s'"]*)/;
	// Every group is expanded: a fixed count let decoy groups hide a later one (the 1.23.0 mutation check, M27). Each
	// pass removes one group, so it ends; the size cap stops a nested blow-up, and what is left asks (below).
	// Each pass scans the whole text, so the passes are bounded too: a hook that runs past its timeout blocks.
	// A group inside another one ({push,{origin,main}}) adds its words to the outer group, as bash reads it, so the
	// outer group is read on a later pass.
	const inGroup = (offset) => {
		const before = s.slice(Math.max(s.lastIndexOf(' ', offset), s.lastIndexOf(LF, offset), s.lastIndexOf('\t', offset)) + 1, offset);
		return before.split('{').length > before.split('}').length;
	};
	// Inside an outer group, the prefix and suffix stop at that group's commas: {push,{origin,main}} is push origin main.
	const wrap = (items, a, c, offset) => {
		if (!inGroup(offset)) return items.map((x) => a + x + c).join(' ');
		const i = a.lastIndexOf(',') + 1;
		const j = c.includes(',') ? c.indexOf(',') : c.length;
		return a.slice(0, i) + items.map((x) => a.slice(i) + x + c.slice(0, j)).join(',') + c.slice(j);
	};
	// K241 (build 23a): bash leaves a group with no comma and no sequence as text ({x}, {}, ${P}), and the group around
	// one still expands ({{x},de} is {x} de). Such text groups are set aside first, innermost out, as two signs no shell
	// text holds, so the groups around them read as plain groups; they are put back after.
	const OPEN = '\u0001';
	const CLOSE = '\u0002';
	const textGroup = /\{([^\s{},]*)\}/g;
	const isSeq = (b) => /^([A-Za-z]|-?\d+)\.\.([A-Za-z]|-?\d+)(\.\.-?\d+)?$/.test(b);
	if (!s.includes(OPEN) && !s.includes(CLOSE)) {
		for (let pass = 0; pass < MAX_GROUPS; pass++) {
			const next = s.replace(textGroup, (m, b) => (isSeq(b) ? m : OPEN + b + CLOSE));
			if (next === s) break;
			s = next;
		}
	}
	// Inside an outer group the suffix stops at the first brace; the rest of the text is left as it was.
	const side = (items, a, c, offset) => {
		if (!inGroup(offset)) return wrap(items, a, c, offset);
		const k = c.search(/[{}]/);
		return k < 0 ? wrap(items, a, c, offset) : wrap(items, a, c.slice(0, k), offset) + c.slice(k);
	};
	for (let pass = 0; pass < MAX_GROUPS && (brace.test(s) || sequence.test(s)) && s.length < MAX_PLAIN; pass++) {
		// The leftmost group first, of either kind, so a group's suffix carries the groups after it ({a,b}{1..2}).
		const atSeq = s.search(sequence);
		const atBrace = s.search(brace);
		if (atSeq >= 0 && (atBrace < 0 || atSeq < atBrace)) {
			s = s.replace(sequence, (m, a, from, to, step, c, offset) => {
				const items = seqItems(from, to, step);
				return items ? side(items, a, c, offset) : m.replace('..', '\u0000');
			});
		} else s = s.replace(brace, (m, a, b, c, offset) => side(b.split(','), a, c, offset));
	}
	// Past the cap the rest is unread: a word the guards always ask on stands in for it.
	if (brace.test(s) || sequence.test(s) || s.includes('\u0000')) s = s.split('\u0000').join('..') + ' ; git push ; rm -rf /';
	return s.split(OPEN).join('{').split(CLOSE).join('}');
}

// The words of a sequence group, or null when it is not one bash expands or holds too many to read.
function seqItems(from, to, step) {
	const letters = /^[A-Za-z]$/.test(from);
	if (letters !== /^[A-Za-z]$/.test(to)) return null;
	const a = letters ? from.charCodeAt(0) : Number(from);
	const b = letters ? to.charCodeAt(0) : Number(to);
	const by = Math.abs(Number(step || 1)) || 1;
	if (Math.abs(b - a) / by > MAX_GROUPS) return null;
	const out = [];
	for (let x = a; a <= b ? x <= b : x >= b; x += a <= b ? by : -by) out.push(letters ? String.fromCharCode(x) : String(x));
	return out;
}

// The text with PowerShell block comments (<# ... #>) and line comments (a # that starts a word, to the line's
// end) cut out.
function withoutComments(text) {
	return text.replace(/<#[\s\S]*?(#>|$)/g, ' ').replace(/(^|[\s;|&(){}])#[^\n]*/g, '$1');
}

// Line continuations (PowerShell backtick, bash backslash) join one command across lines.
function joinContinuations(text) {
	let out = text;
	for (const mark of [BACKTICK, BACKSLASH]) {
		out = out.split(mark + CR + LF).join(' ').split(mark + LF).join(' ');
	}
	return out;
}

// Splits text into commands (at ; | & ( ) { } < > and newlines) and each command into words, keeping quoted
// text in one word. Quote characters are dropped; a word that held quoted text is marked, so its content can be
// read again as a nested command. Each command keeps the break that ended it, so a pipeline can be followed back.
function tokenize(text) {
	const segments = [];
	let segment = [];
	let current = '';
	let inWord = false;
	let quoted = false;
	let quote = '';
	// How much of the word came before its first quote: cmd reads cd"C:\x" as cd C:\x.
	let lead = -1;
	// The word after < or > is a redirection's file, not one of the command's own words.
	let redirect = false;
	const endWord = () => {
		if (inWord) {
			segment.push({ value: current, quoted, redirect, lead });
			redirect = false;
		}
		current = '';
		inWord = false;
		quoted = false;
		lead = -1;
	};
	const endSegment = (end) => {
		endWord();
		redirect = false;
		const last = segments[segments.length - 1];
		if (segment.length > 0) {
			segment.end = end;
			segment.opens = end === '{' ? 1 : 0;
			segment.closes = end === '}' ? 1 : 0;
			segment.endsGroup = end === ')';
			segments.push(segment);
		} else if (last) {
			// && and || are kept as one break; a pipe followed by a line break still feeds the next line.
			if ((end === '&' || end === '|') && last.end === end) last.end = end + end;
			// |& pipes both streams, so it stays a pipe.
			else if (end === '&' && last.end === '|') last.end = '|&';
			else if (!(['|', '||', '&&'].includes(last.end) && end === LF)) last.end = end;
			if (end === '{') last.opens++;
			if (end === '}') last.closes++;
			if (end === ')') last.endsGroup = true;
		}
		segment = [];
	};
	const chars = [...text];
	for (let c = 0; c < chars.length; c++) {
		const ch = chars[c];
		if (quote) {
			if (ch === quote) quote = '';
			else current += ch;
			continue;
		}
		if (ch === "'" || ch === '"') {
			quote = ch;
			if (!quoted) lead = current.length;
			quoted = true;
			inWord = true;
		} else if ((ch === '&' || ch === '|') && redirect && !inWord && /[<>]/.test(chars[c - 1])) {
			// 2>&1, >&2 and >| are one redirection, not a break.
			continue;
		} else if (ch === '&' && chars[c + 1] === '>') {
			// &> sends both streams to a file.
			continue;
		} else if (SEGMENT_BREAKS.has(ch)) {
			endSegment(ch);
		} else if (ch === '<' || ch === '>') {
			// A stream number glued to the redirection (2>) is part of it, not a word. PowerShell's *> keeps its *, which
			// bash reads as a wildcard target.
			if (inWord && !quoted && /^\d+$/.test(current)) inWord = false;
			endWord();
			redirect = true;
		} else if (ch.charCodeAt(0) <= 32 || ch === ',') {
			endWord();
		} else {
			current += ch;
			inWord = true;
		}
	}
	endSegment('');
	return segments;
}

// The shared reader's second reading (T16b, design B2, the owner's lock 2026-11-12): the same command with each
// spelling of a fact the guards rule on written one way, so the kind of a hold comes from the fact and not from the
// spelling (K1, the 1.27.0 sweep). Each guard reads this beside the text as written and keeps the stricter answer, so
// this reading can only add a hold, never lift one (the plan check's P1 and P5).
//   - a path to git or gh, quoted or not, with any Windows suffix or trailing dot: the bare name
//   - a variable added to (GIT_DIR+=x), or set through PowerShell's Env: drive, $env:, New-Item or the .NET setter:
//     a plain NAME=value
//   - every way of starting a program with the environment cleared or the markers unset: env -i
function canonical(text, tool = '') {
	let s = String(text);
	if (!/powershell/i.test(String(tool))) {
		s = s.replace(/"((?:[^"\\]|\\.)*)"/g, (m, inner) => (inner.includes('\\"') ? '"' + inner.replace(/\\(["\\])/g, (_, ch) => (ch === '"' ? "''" : '\\\\')) + '"' : m));
	}
	// A PowerShell script wrapper (gh.ps1) is the program too, with a path or bare (the 1.28.0 sweep, P17).
	s = s.replace(/(["'])([^"'\n]*[\\/])?(git|gh)(\.(exe|cmd|bat|com|ps1))?[. ]*\1/gi, (m, q, dir, name, suffix) => (dir || suffix ? name : m));
	s = s.replace(/(^|[\s;|&(])(?:[A-Za-z]:)?[^\s"';|&()]*[\\/](git|gh)(\.(exe|cmd|bat|com|ps1))?\.*(?=\s|$)/gi, '$1$2');
	s = s.replace(/(^|[\s;|&(])(git|gh)\.(exe|cmd|bat|com|ps1)\.*(?=\s|$)/gi, '$1$2');
	s = s.replace(/\b([A-Za-z_]\w*)\+=/g, '$1=');
	s = s.replace(/\b(set-item|si|new-item|ni|set-content|sc)\s+(-path\s+)?['"]?env:\\?([A-Za-z_]\w*)['"]?\s+(-value\s+)?/gi, '$3=');
	s = s.replace(/\$\{?env:([A-Za-z_]\w*)\}?\s*=/gi, '$1=');
	s = s.replace(/\[(system\.)?environment\]::setenvironmentvariable\(\s*['"]([A-Za-z_]\w*)['"]\s*,/gi, '$2=');
	s = s.replace(/\benv(\.exe)?\s+(-[A-Za-z]*i[A-Za-z]*|--ignore-env\w*)(?=\s)/gi, 'env -i');
	s = s.replace(/\bexec\s+-[A-Za-z]*c[A-Za-z]*(?=\s)/gi, 'env -i');
	s = s.replace(/-usenewenvironment\b/gi, ' env -i ');
	s = s.replace(/\bunset\s+(-[vf]\s+)?["']?\$\{!(CLAUDE|AI_)[^}]*\}["']?/gi, 'env -i ');
	s = s.replace(/\b(export\s+-n|declare\s+\+x|typeset\s+\+x)\s+/gi, 'unset ');
	return s;
}

// F10 (K297): a search for the push marker's name (git show x | Select-String 'KIT_OWNER_PUSH' | % Line) reads text; it
// sets and runs nothing, since a searcher never runs its pattern.
const SEARCHERS = new Set(['select-string', 'sls', 'grep', 'findstr']);

/**
 * One plain pipe of reads with the marker's name taken out of what its searchers look for, for the push guard to rule
 * on the rest of the command alone.
 *
 * Args:
 *     command: the shell command
 *     tool: the shell's tool name
 *
 * Returns:
 *     the command with each single-quoted search term naming the marker written as 'x', or null when the command is
 *     anything but git show, log, diff or grep, searchers and (in PowerShell) % Line joined by single pipes
 */
function searchBlanked(command, tool) {
	const s = String(command);
	// No second command, redirect, variable, substitution, group or comment, and no sign past plain ASCII.
	if (/[^\x20-\x7e]|[;&<>$`(){}#]/.test(s)) return null;
	let blanked = false;
	const stages = s.split('|').map((stage) => {
		// A pipe inside quotes cuts a quote in two: not read.
		if (["'", '"'].some((q) => (stage.split(q).length - 1) % 2)) return null;
		const words = stage.trim().split(/\s+/);
		const head = words[0].toLowerCase();
		if (head === 'git') return /^(show|log|diff|grep)$/.test(words[words[1] === '-C' ? 3 : 1] || '') ? stage : null;
		if (/powershell/i.test(String(tool)) && (head === '%' || head === 'foreach-object')) return words.length === 2 && words[1] === 'Line' ? stage : null;
		if (!SEARCHERS.has(head)) return null;
		return stage.replace(/(?<=\s)'[A-Za-z0-9_ .-]*KIT_OWNER_PUSH[A-Za-z0-9_ .-]*'(?=\s|$)/gi, () => { blanked = true; return "'x'"; });
	});
	return blanked && stages.every((x) => x !== null) ? stages.join('|') : null;
}

const ENV_SAFE_NAMES = new Set(['.env.example', '.env.sample', '.env.template']);
const ENV_REAL_SAMPLES = ['.env', '.env.local', '.env.production', '.env.development', '.env.staging', '.env.test', '.env.secret'];
const CRED_SUFFIX_RE = /(?:^|[\\/])(?:\.ssh(?:[\\/]|$)|\.gnupg(?:[\\/]|$)|\.aws[\\/](?:credentials(?:[\\/]?$)|sso[\\/]cache(?:[\\/]|$))|\.config[\\/](?:gh[\\/]hosts\.yml(?:[\\/]?$)|gcloud[\\/](?:application_default_credentials\.json|credentials\.db|access_tokens\.db|legacy_credentials)(?:[\\/]|$)|(?:xai|grok|anthropic)[\\/](?:auth|credentials)\.json(?:[\\/]?$))|\.git-credentials(?:[\\/]?$)|\.kube[\\/]config(?:[\\/]?$)|\.docker[\\/]config\.json(?:[\\/]?$)|[._]netrc(?:[\\/]?$)|\.pypirc(?:[\\/]?$)|\.credentials\.json(?:[\\/]?$)|\.claude-probe(?:[\\/]|$)|kit-probes(?:[\\/]|$)|\.gemini[\\/](?:oauth_creds|google_accounts|credentials)\.json(?:[\\/]?$)|oauth_creds\.json(?:[\\/]?$)|\.(?:codex|grok|xai)[\\/](?:auth|credentials)\.json(?:[\\/]?$)|\.anthropic[\\/]credentials\.json(?:[\\/]?$)|\.kit-vault(?:[\\/]|$)|(?:kit-)?recall-vault(?:\.[a-z0-9_-]+)*(?:[\\/]?$))/i;
const CRED_DIR_RE = /(?:^|[\\/])(?:\.aws|\.kube|\.docker|\.config(?:[\\/](?:gh|gcloud|xai|grok|anthropic))?|\.gemini|\.codex|\.grok|\.xai|\.anthropic|\.claude-probe|kit-probes|\.kit-vault)[\\/]?$/i;
const SECRET_ENV_VAR_READ_RE = /(?:\$\{?|\$\{?env:|(?:^|[\s"'`(=:,;])env:[\\/]?|%|process\.env(?:\.|\[['"])|os\.(?:environ(?:\.|\[['"]|\s*\.\s*get\s*\(\s*['"])|getenv\s*\(\s*['"])|\[(?:System\.)?Environment\]::GetEnvironmentVariable\s*\(\s*['"]|printenv(?:\s+-[A-Za-z0-9]+)*\s+['"]?)(?:ANTHROPIC_API_KEY|ANTHROPIC_AWS_API_KEY|ANTHROPIC_AUTH_TOKEN|ANTHROPIC_IDENTITY_TOKEN(?:_FILE)?|CLAUDE_CODE_OAUTH_TOKEN|OPENAI_API_KEY|OPENAI_OIDC_TOKEN|GEMINI_API_KEY|GOOGLE_API_KEY|GOOGLE_OAUTH_ACCESS_TOKEN|XAI_API_KEY|XAI_OIDC_TOKEN|GROK_API_KEY|KIT_RECALL_OIDC_TOKEN_[A-Z0-9_]+)\b/i;
const RED_KEY_RE = /(?:^|[\\/])(?:red-run\.key|kit-guard(?:[\\/]|$))/i;
const LOCK_DIR_RE = /(?:^|[\\/])kit-unit-locks(?:[\\/]|$)/i;
const READ_TOOLS = new Set(['Read', 'View', 'read_file', 'view_file']);
const SEARCH_TOOLS = new Set(['Grep', 'Glob', 'grep_search', 'find_by_name']);
const SHELL_TOOLS = new Set(['Bash', 'PowerShell', 'Monitor', 'mcp__terminal__run_in_terminal', 'run_command']);
const LISTED_ROLE = /^(?:[\w.-]+:)?(builder|tester|writer|checker|reviewer|implementer|researcher|scanner|auditor|verifier|test-writer|test-reviewer|drafter|explore|plan|general-purpose)$/i;
const NON_SECRET_SAMPLES = ['.git', '.gitignore', '.claude', '.kit', '.vscode', '.github', 'src', 'tests', 'scripts', 'docs', 'node_modules', 'package.json', 'index.js', 'README.md', 'file.txt', 'app.local'];
const SECRET_CRED_PATHS = [
	['.ssh'],
	['.ssh', 'id_rsa'],
	['.gnupg'],
	['.gnupg', 'secring.gpg'],
	['.aws'],
	['.aws', 'credentials'],
	['.config', 'gh'],
	['.config', 'gh', 'hosts.yml'],
	['.git-credentials'],
	['.kube'],
	['.kube', 'config'],
	['.docker'],
	['.docker', 'config.json'],
	['.netrc'],
	['_netrc'],
	['.pypirc'],
	['.credentials.json'],
	['.claude-probe'],
	['kit-probes'],
	['.gemini'],
	['.gemini', 'oauth_creds.json'],
	['.gemini', 'google_accounts.json'],
	['.config', 'gcloud'],
	['.config', 'gcloud', 'application_default_credentials.json'],
	['.codex'],
	['.codex', 'auth.json'],
	['.grok'],
	['.grok', 'auth.json'],
	['.xai'],
	['.xai', 'auth.json'],
	['.anthropic', 'credentials.json'],
	['.kit-vault'],
	['kit-recall-vault.json'],
	['kit-recall-vault.dpapi'],
];
const SECRET_RED_PATHS = [
	['red-run.key'],
	['kit-guard'],
	['kit-guard', 'red-run.key'],
	['kit-guard', 'holds.json'],
];
const LOCK_TARGET_PATHS = [
	['kit-unit-locks'],
	['kit-unit-locks', 'U1.lock'],
];
const SECRET_DIR_NAMES = new Set(['.ssh', '.gnupg', '.aws', 'gh', 'gcloud', '.kube', '.docker', '.gemini', '.codex', '.grok', '.xai', '.anthropic', '.claude-probe', 'kit-probes', '.kit-vault', 'kit-guard', 'kit-unit-locks']);
const SECRET_ANCHORS = new Set([
	'id_rsa', 'secring.gpg', 'credentials', 'hosts.yml', 'config', 'config.json',
	'.credentials.json', 'oauth_creds.json', 'google_accounts.json', 'application_default_credentials.json',
	'credentials.db', 'access_tokens.db', 'kit-recall-vault.json', 'kit-recall-vault.dpapi',
	'red-run.key', 'holds.json', 'u1.lock',
	'.ssh', '.gnupg', '.aws', '.config', 'gh', 'gcloud', '.kube', '.docker', '.gemini', '.codex', '.grok', '.xai', '.anthropic', '.claude-probe', 'kit-probes', '.kit-vault', 'kit-guard', 'kit-unit-locks',
]);
const GLOB_LIMITS = { maxDepth: 3, maxVisitedDirs: 64, maxMatches: 256 };

function isSubagentCaller(input) {
	if (!input || typeof input !== 'object') return false;
	if (input.agent_id || input.agentId) return true;
	const role = String(input.agent_type || input.agentRole || input.subagent_type || '').trim();
	return Boolean(role && LISTED_ROLE.test(role));
}

function denyRead(reason) {
	return { hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: reason } };
}

function userHomeDir() {
	return process.env.HOME || process.env.USERPROFILE || os.homedir() || '';
}

function expandUserPath(raw) {
	const s = String(raw || '').trim();
	const home = userHomeDir();
	if (!home) return s;
	if (s === '~') return home;
	if (/^~[\\/]/.test(s)) return path.join(home, s.slice(2));
	return s;
}

// Resolve symlinks and NTFS junctions through the deepest existing ancestor so links to secrets are read as the secret.
function resolveRealPath(raw, cwd) {
	const expanded = expandUserPath(raw);
	if (!expanded) return '';
	const abs = path.resolve(cwd || process.cwd(), expanded);
	try { return fs.realpathSync.native(abs); } catch { /* may not exist yet; walk up to deepest existing parent */ }
	let cur = abs;
	const tail = [];
	while (cur && cur !== path.dirname(cur)) {
		if (fs.existsSync(cur)) {
			try { return path.join(fs.realpathSync.native(cur), ...tail.reverse()); } catch { return abs; }
		}
		tail.push(path.basename(cur));
		cur = path.dirname(cur);
	}
	return abs;
}

function isUnsafeEnvBasename(name) {
	const lower = String(name || '').toLowerCase();
	if (lower !== '.env' && !lower.startsWith('.env.')) return false;
	return !ENV_SAFE_NAMES.has(lower);
}

// Translate a glob pattern segment to a RegExp over filenames to catch .env*, .?nv, ~/.ss?, and similar masks.
function envGlobToRe(glob) {
	const seg = String(glob || '').trim().replace(/\\/g, '/').split('/').pop() || '';
	if (!seg) return null;
	let out = '^';
	for (let i = 0; i < seg.length; i++) {
		const ch = seg[i];
		if (ch === '*') out += '.*';
		else if (ch === '?') out += '[^/]';
		else if (ch === '[') {
			const end = seg.indexOf(']', i + 1);
			if (end > i + 1) {
				const inner = seg.slice(i + 1, end);
				out += `[${inner.startsWith('!') ? '^' + inner.slice(1) : inner}]`;
				i = end;
				continue;
			}
			out += '\\[';
		} else out += ch.replace(/[.+^${}()|\\]/g, '\\$&');
	}
	out += '$';
	try { return new RegExp(out, 'i'); } catch { return null; }
}

function matchesSpecificGlob(globSeg, targets) {
	const re = envGlobToRe(globSeg);
	if (!re) return false;
	if (!targets.some((t) => re.test(t))) return false;
	// Reject broad wildcards (*, .*, *.*) that match ordinary non-secret paths.
	return !NON_SECRET_SAMPLES.some((n) => re.test(n));
}

function isUnsafeEnvGlob(glob) {
	const raw = String(glob || '').trim().replace(/\\/g, '/');
	if (!raw) return false;
	const parts = raw.split('/').filter(Boolean);
	for (const part of parts) {
		if (part === '**') continue;
		if (isUnsafeEnvBasename(part)) return true;
		if (/[*?[]/.test(part) && matchesSpecificGlob(part, ENV_REAL_SAMPLES)) return true;
	}
	return false;
}

function globMatchesTuple(parts, tuple) {
	if (parts.length < tuple.length) return false;
	const slice = parts.slice(parts.length - tuple.length);
	const anchoredMulti = tuple.length >= 2 && slice.some((s) => !/[*?[]/.test(s) && SECRET_ANCHORS.has(s.toLowerCase()));
	for (let i = 0; i < tuple.length; i++) {
		const seg = slice[i];
		const target = tuple[i];
		if (!/[*?[]/.test(seg)) {
			if (seg.toLowerCase() !== target.toLowerCase()) return false;
			continue;
		}
		// Multi-segment patterns anchored by a literal secret name (~/.*/id_rsa, ~/.config/*/hosts.yml) bypass
		// NON_SECRET_SAMPLES exemption, while respecting POSIX dotfile boundaries on leading-*.
		if (anchoredMulti) {
			if (target.startsWith('.') && !(seg.startsWith('.') || seg.startsWith('?') || seg.startsWith('['))) return false;
			const re = envGlobToRe(seg);
			if (!re || !re.test(target)) return false;
			continue;
		}
		// Inside an already-matched secret directory (.ssh, .gnupg, gh, etc.), even tail wildcards target secret files.
		const insideSecretDir = i > 0 && SECRET_DIR_NAMES.has(tuple[i - 1].toLowerCase());
		if (insideSecretDir) {
			const re = envGlobToRe(seg);
			if (!re || !re.test(target)) return false;
		} else if (!matchesSpecificGlob(seg, [target])) {
			return false;
		}
	}
	return true;
}

function splitGlobRootAndSegments(rawGlob, baseDir) {
	const expanded = expandUserPath(rawGlob).trim().replace(/\\/g, '/');
	if (!expanded || !/[*?[]/.test(expanded)) return null;
	const resolvedBase = path.resolve(baseDir || process.cwd());
	let startDir = resolvedBase;
	let rest = expanded;
	const unc = /^(\/\/[^/]+\/[^/]+)(?:\/(.*))?$/.exec(expanded);
	const drv = /^([A-Za-z]:)(?:\/(.*))?$/.exec(expanded);
	if (unc) {
		startDir = `${unc[1]}/`;
		rest = unc[2] || '';
	} else if (drv && (expanded.length === 2 || expanded[2] === '/')) {
		startDir = `${drv[1]}/`;
		rest = drv[2] || '';
	} else if (expanded.startsWith('/')) {
		startDir = process.platform === 'win32' ? path.parse(resolvedBase).root : '/';
		rest = expanded.slice(1);
	}
	const segs = rest.split('/').filter((s) => s !== '' && s !== '.');
	while (segs[0] === '..') {
		startDir = path.dirname(startDir);
		segs.shift();
	}
	return segs.length ? { startDir, segs } : null;
}

// Expand bounded brace lists like `.{e,}nv` or `**/{.env,y}` so search/read glob filters cannot bypass literal/wildcard checks.
function expandGlobBraces(raw, maxItems = 64) {
	const s = String(raw || '').trim().replace(/\\/g, '/');
	if (!s || !s.includes('{')) return { patterns: [s], truncated: false };
	const innerBrace = /\{([^{}]*,[^{}]*)\}/;
	let queue = [s];
	let truncated = false;
	for (let pass = 0; pass < 16; pass++) {
		let changed = false;
		const next = [];
		for (const item of queue) {
			const m = innerBrace.exec(item);
			if (!m) {
				next.push(item);
				continue;
			}
			changed = true;
			const pre = item.slice(0, m.index);
			const post = item.slice(m.index + m[0].length);
			for (const alt of m[1].split(',')) {
				if (next.length >= maxItems) { truncated = true; break; }
				next.push(`${pre}${alt}${post}`);
			}
			if (truncated) break;
		}
		queue = next;
		if (truncated || !changed) break;
	}
	if (queue.some((x) => innerBrace.test(x))) truncated = true;
	return { patterns: queue, truncated };
}

function globCanMatchDotfile(rawGlob, isPs = false) {
	const s = expandUserPath(rawGlob).trim().replace(/\\/g, '/');
	if (!s || !/[*?[]/.test(s)) return false;
	const parts = s.split('/').filter((p) => p && p !== '.' && p !== '..' && p !== '**');
	for (const seg of parts) {
		if (!/[*?[]/.test(seg)) continue;
		if (isPs || seg.startsWith('.') || seg.startsWith('?') || seg.startsWith('[')) return true;
		if (matchesSpecificGlob(seg, ENV_REAL_SAMPLES) || matchesSpecificGlob(seg, [...SECRET_DIR_NAMES])) return true;
	}
	return false;
}

// Expand a glob pattern against the real filesystem under strict depth, directory, and result bounds so wildcard
// masks resolving to .env files, symlinks, or host credential directories are inspected directly.
function expandGlobMatches(rawGlob, baseDir, opts = {}) {
	const parsed = splitGlobRootAndSegments(rawGlob, baseDir);
	const makeRes = (arr, truncated) => {
		Object.defineProperty(arr, 'truncated', { value: Boolean(truncated), enumerable: false });
		return arr;
	};
	if (!parsed) return makeRes([], false);
	const maxDepth = opts.maxDepth ?? GLOB_LIMITS.maxDepth;
	const maxVisitedDirs = opts.maxVisitedDirs ?? GLOB_LIMITS.maxVisitedDirs;
	const maxMatches = opts.maxMatches ?? GLOB_LIMITS.maxMatches;
	const isPs = /powershell/i.test(String(opts.tool || ''));
	let segs = parsed.segs;
	if (opts.recursive && segs.length === 1 && segs[0] !== '**') segs = ['**', segs[0]];
	const matches = [];
	const seenDirs = new Set();
	let visitedDirs = 0;
	let truncated = false;

	const entryMatches = (entry, seg) => {
		if (!/[*?[]/.test(seg)) {
			return process.platform === 'win32' ? entry.toLowerCase() === seg.toLowerCase() : entry === seg;
		}
		const dotSpecific = matchesSpecificGlob(seg, ENV_REAL_SAMPLES) || matchesSpecificGlob(seg, [...SECRET_DIR_NAMES]);
		if (entry.startsWith('.') && !(seg.startsWith('.') || seg.startsWith('?') || seg.startsWith('[') || isPs || dotSpecific)) {
			return false;
		}
		const re = envGlobToRe(seg);
		return Boolean(re && re.test(entry));
	};

	const walk = (curDir, idx, recDepth) => {
		if (matches.length >= maxMatches) { truncated = true; return; }
		if (idx === segs.length) {
			matches.push(curDir);
			return;
		}
		const seg = segs[idx];
		if (seg === '..') {
			walk(path.dirname(curDir), idx + 1, recDepth);
			return;
		}
		if (seg === '**') {
			let nextIdx = idx + 1;
			while (segs[nextIdx] === '**') nextIdx++;
			walk(curDir, nextIdx, recDepth);
			if (visitedDirs >= maxVisitedDirs || matches.length >= maxMatches) { truncated = true; return; }
			let entries;
			try { entries = fs.readdirSync(curDir, { withFileTypes: true }); } catch { return; }
			if (recDepth >= maxDepth) {
				if (entries.some((e) => e.name !== '.git' && e.name !== 'node_modules' && (e.isDirectory() || e.isSymbolicLink()))) {
					truncated = true;
				}
				return;
			}
			visitedDirs++;
			for (const ent of entries) {
				if (matches.length >= maxMatches || visitedDirs >= maxVisitedDirs) { truncated = true; break; }
				if (ent.name === '.git' || ent.name === 'node_modules') continue;
				const child = path.join(curDir, ent.name);
				let isDir = ent.isDirectory();
				if (!isDir && ent.isSymbolicLink()) {
					try { isDir = fs.statSync(child).isDirectory(); } catch { isDir = false; }
				}
				if (!isDir) continue;
				let realChild = child;
				try { realChild = fs.realpathSync.native(child); } catch { /* keep logical */ }
				if (seenDirs.has(realChild)) continue;
				seenDirs.add(realChild);
				walk(child, idx, recDepth + 1);
			}
			return;
		}
		if (!/[*?[]/.test(seg)) {
			const child = path.join(curDir, seg);
			let exists = false;
			try { fs.lstatSync(child); exists = true; } catch { exists = false; }
			if (exists) walk(child, idx + 1, recDepth);
			return;
		}
		if (visitedDirs >= maxVisitedDirs) { truncated = true; return; }
		let entries;
		try { entries = fs.readdirSync(curDir, { withFileTypes: true }); } catch { return; }
		visitedDirs++;
		for (const ent of entries) {
			if (!entryMatches(ent.name, seg)) continue;
			if (matches.length >= maxMatches) { truncated = true; break; }
			const child = path.join(curDir, ent.name);
			if (idx + 1 === segs.length) {
				matches.push(child);
				continue;
			}
			if (ent.name === '.git' || ent.name === 'node_modules') continue;
			let isDir = ent.isDirectory();
			if (!isDir && ent.isSymbolicLink()) {
				try { isDir = fs.statSync(child).isDirectory(); } catch { isDir = false; }
			}
			if (isDir) walk(child, idx + 1, recDepth);
		}
	};

	walk(parsed.startDir, 0, 0);
	return makeRes(matches, truncated);
}

function checkFileGlobPattern(rawPat, searchRoot, isAgent, tool, allowRecursive) {
	const pat = String(rawPat || '').trim();
	if (!pat) return null;
	const isPs = /powershell/i.test(String(tool || ''));
	const { patterns, truncated: braceTruncated } = expandGlobBraces(pat);
	if (braceTruncated && globCanMatchDotfile(pat, isPs)) {
		return 'Held: brace glob exceeded scan limits and may match secret files.';
	}
	for (const p of patterns) {
		const normP = expandUserPath(p).replace(/\\/g, '/');
		if (RED_KEY_RE.test(normP)) return 'Held: red-run.key and kit-guard paths cannot be searched.';
		if (isAgent && LOCK_DIR_RE.test(normP)) return 'Held: kit-unit-locks cannot be searched by a subagent.';
		if (CRED_SUFFIX_RE.test(normP)) return 'Held: host credential paths cannot be searched.';
		if (normP.split('/').some((seg) => seg && seg.split(':').some(isUnsafeEnvBasename))) {
			return 'Held: secret .env files cannot be matched by search globs.';
		}
		const litFault = checkCandidatePath(p, searchRoot, isAgent, false);
		if (litFault) return litFault;
		if (/[*?[]/.test(p)) {
			const globFault = checkGlobPath(normP, isAgent);
			if (globFault) return globFault;
			const hits = expandGlobMatches(p, searchRoot, { recursive: allowRecursive && (!/[\\/]/.test(p) || p.includes('**')), tool });
			for (const hit of hits) {
				const hitFault = checkCandidatePath(hit, searchRoot, isAgent, false);
				if (hitFault) return hitFault;
			}
			if (hits.truncated && globCanMatchDotfile(p, isPs)) {
				return 'Held: dotfile glob exceeded scan limits and may match secret files; name specific safe files instead.';
			}
		}
	}
	return null;
}

function checkGlobPath(raw, isAgent) {
	const s = String(raw || '').trim().replace(/\\/g, '/');
	if (!s || !/[*?[]/.test(s)) return null;
	const parts = s.split('/').filter((p) => p && p !== '**' && p !== '.');
	if (parts.length) {
		if (SECRET_RED_PATHS.some((t) => globMatchesTuple(parts, t))) {
			return 'Held: red-run.key and kit-guard paths cannot be read or searched by any session.';
		}
		if (isAgent && LOCK_TARGET_PATHS.some((t) => globMatchesTuple(parts, t))) {
			return 'Held: kit-unit-locks cannot be read or searched by a subagent.';
		}
		if (SECRET_CRED_PATHS.some((t) => globMatchesTuple(parts, t))) {
			return 'Held: host credential files (~/.ssh, ~/.aws, ~/.config/gh, ~/.git-credentials, ~/.gnupg, ~/.kube, ~/.docker) are not readable by tools.';
		}
	}
	if (isUnsafeEnvGlob(s)) {
		return 'Held: secret .env files cannot be matched by search globs.';
	}
	return null;
}

function checkCandidatePath(raw, cwd, isAgent, allowGlob = true) {
	const s = String(raw || '').trim();
	if (!s) return null;
	const norm = expandUserPath(s).replace(/\\/g, '/');
	const real = resolveRealPath(s, cwd).replace(/\\/g, '/');
	if (RED_KEY_RE.test(norm) || RED_KEY_RE.test(real)) {
		return 'Held: red-run.key and kit-guard paths cannot be read or searched by any session.';
	}
	if (isAgent && (LOCK_DIR_RE.test(norm) || LOCK_DIR_RE.test(real))) {
		return 'Held: kit-unit-locks cannot be read or searched by a subagent.';
	}
	if (CRED_SUFFIX_RE.test(norm) || CRED_SUFFIX_RE.test(real)) {
		return 'Held: host credential files (~/.ssh, ~/.aws, ~/.config/gh, ~/.git-credentials, ~/.gnupg, ~/.kube, ~/.docker) are not readable by tools.';
	}
	const rawLast = norm.split('/').pop() || '';
	const realLast = real.split('/').pop() || '';
	if (rawLast.split(':').some(isUnsafeEnvBasename) || realLast.split(':').some(isUnsafeEnvBasename)) {
		return 'Held: secret .env files cannot be read (use .env.example, .env.sample, or .env.template).';
	}
	if (allowGlob && /[*?[{]/.test(norm)) {
		const globFault = checkFileGlobPattern(s, cwd, isAgent, '', s.includes('**'));
		if (globFault) return globFault;
	}
	return null;
}

/**
 * F1.2: a command with the strings a program joins at run time folded into the one string they make, so the path
 * checks read the name the program opens. It mirrors test-scope's normalizeInlineJs (user/kit-hooks/test-scope.cjs):
 * '.e'+'nv' (JS and PowerShell alike), 'a'.concat('b'), ['a','b'].join(''), String.fromCharCode(46,101), a simple
 * const/let/var string binding, and a shell or PowerShell variable set earlier in the same command (f=.en; cat ${f}v).
 * The result is a reading for the checks only, read beside the text as written: it can add a hold, never lift one.
 *
 * Args:
 *     cmd: the shell command as written
 *
 * Returns:
 *     the command with each such string folded (the text unchanged when there is none)
 */
function foldInlineStrings(cmd) {
	let s = String(cmd || '');
	const STR = `'([^'\\\\]*)'|"([^"\\\\]*)"|${BACKTICK}([^${BACKTICK}$\\\\]*)${BACKTICK}`;
	const STR_NC = `'[^'\\\\]*'|"[^"\\\\]*"|${BACKTICK}[^${BACKTICK}$\\\\]*${BACKTICK}`;
	const strOf = (m) => m[1] ?? m[2] ?? m[3] ?? '';
	const parts = (list) => [...list.matchAll(new RegExp(STR, 'g'))].map(strOf);
	// A folded string keeps the quote of its first piece, so a shell string around the code still closes where it did.
	const lit = (v, q = "'") => {
		const quote = [q, "'", '"', BACKTICK].find((c) => !v.includes(c)) || "'";
		return quote + v + quote;
	};
	const quoteOf = (a1, a2) => (a1 !== undefined ? "'" : a2 !== undefined ? '"' : BACKTICK);
	s = s.replace(/String\.fromCharCode\(\s*(\d+(?:\s*,\s*\d+)*)\s*\)/gi, (_, nums) => lit(String.fromCharCode(...nums.split(',').map((n) => Number(n.trim()) & 0xffff))));
	const vars = new Map();
	for (let pass = 0; pass < 6; pass++) {
		const prev = s;
		s = s.replace(new RegExp(`(?:${STR})\\s*\\+\\s*(?:${STR})`, 'g'), (_, a1, a2, a3, b1, b2, b3) => lit((a1 ?? a2 ?? a3) + (b1 ?? b2 ?? b3), quoteOf(a1, a2)));
		s = s.replace(new RegExp(`(?:${STR})\\.concat\\(\\s*((?:${STR_NC})(?:\\s*,\\s*(?:${STR_NC}))*)\\s*\\)`, 'g'), (_, a1, a2, a3, rest) => lit((a1 ?? a2 ?? a3) + parts(rest).join(''), quoteOf(a1, a2)));
		s = s.replace(new RegExp(`\\[\\s*((?:${STR_NC})(?:\\s*,\\s*(?:${STR_NC}))*)\\s*\\]\\.join\\(\\s*(?:(?:${STR}))?\\s*\\)`, 'g'), (_, list, b1, b2, b3) => lit(parts(list).join(b1 ?? b2 ?? b3 ?? ','), list.trim()[0]));
		// The bindings: JS const/let/var, PowerShell $name = '...', and a shell name=value (export, local and env prefixes too).
		vars.clear();
		for (const m of s.matchAll(new RegExp(`\\b(?:const|let|var)\\s+([A-Za-z_$][\\w$]*)\\s*=\\s*(?:${STR})`, 'g'))) vars.set(`js:${m[1]}`, m[2] ?? m[3] ?? m[4] ?? '');
		for (const m of s.matchAll(new RegExp(`\\$([A-Za-z_]\\w*)\\s*=\\s*(?:${STR})`, 'g'))) vars.set(`sh:${m[1].toLowerCase()}`, m[2] ?? m[3] ?? m[4] ?? '');
		for (const m of s.matchAll(/(?:^|[\s;&|(])([A-Za-z_]\w*)=('[^'\n]*'|"[^"$`\\\n]*"|[^\s;&|'"`$()<>]+)/g)) vars.set(`sh:${m[1].toLowerCase()}`, m[2].replace(/^(['"])([\s\S]*)\1$/, '$2'));
		if (vars.size) {
			s = s.replace(/\$\{([A-Za-z_]\w*)\}|\$([A-Za-z_]\w*)\b(?!\s*=(?!=))/g, (m, b, p) => {
				const v = vars.get(`sh:${(b || p).toLowerCase()}`);
				return v === undefined ? m : v;
			});
			s = s.replace(/(\b(?:const|let|var)\s+|[.\w$])?([A-Za-z_$][\w$]*)(?!\s*[:=])/g, (m, pfx, name) => {
				if (pfx) return m;
				const v = vars.get(`js:${name}`);
				return v === undefined ? m : lit(v);
			});
		}
		if (s === prev) break;
	}
	return s;
}

// F1.3: the folders a recursive or hidden-file reader reads past one level are scanned for a real .env, a few levels
// down, within the glob limits; .git and node_modules are skipped.
function realEnvUnder(dir, depth) {
	const queue = [[dir, 0]];
	let visited = 0;
	while (queue.length && visited < GLOB_LIMITS.maxVisitedDirs) {
		const [cur, d] = queue.shift();
		visited++;
		let entries;
		try { entries = fs.readdirSync(cur, { withFileTypes: true }); } catch { continue; }
		for (const e of entries) {
			if (!e.isDirectory() && isUnsafeEnvBasename(e.name)) return path.join(cur, e.name);
			if (e.isDirectory() && d < depth && e.name !== '.git' && e.name !== 'node_modules') queue.push([path.join(cur, e.name), d + 1]);
		}
	}
	return '';
}

// Options of grep and rg whose value is the next word, so the value is never read as the pattern or a folder.
const SEARCH_VALUED = /^(?:-[ABCmefdDgtTjM]|--(?:include|exclude|exclude-dir|regexp|file|max-count|context|after-context|before-context|devices|directories|label|binary-files|glob|iglob|type|type-not|threads|max-columns|max-depth|ignore-file|encoding|replace|sort|sortr|colors?))$/;
const CONTENT_READERS = new Set(['get-content', 'gc', 'cat', 'type', 'select-string', 'sls']);
const progOf = (w) => path.basename(String(w || '').replace(/\\/g, '/')).toLowerCase().replace(/\.(exe|cmd|bat)$/, '');
// A word the guard cannot read the value of: a variable, a substitution, a cmd %VAR% or a glob.
const UNREAD_WORD = /[$`%*?[]/;

// The folders a recursive or hidden-file read reaches in one command (its words), or null when it is no such read.
function recursiveReadDirs(words, cwd) {
	const prog = progOf(words[0]);
	const rest = words.slice(1);
	const dirOf = (a) => {
		if (UNREAD_WORD.test(a)) return cwd;
		try { const p = path.resolve(cwd, expandUserPath(a)); return fs.statSync(p).isDirectory() ? p : ''; } catch { return ''; }
	};
	if (prog === 'grep' || prog === 'rg') {
		const reach = prog === 'grep'
			? rest.some((a) => /^--recursive$|^--dereference-recursive$|^-d$|^--directories=recurse$/.test(a) || /^-[a-zA-Z]*[rR]/.test(a))
			: rest.some((a) => /^--(?:hidden|no-ignore[\w-]*|unrestricted)$/.test(a) || /^-[a-zA-Z.]*[u.]/.test(a));
		if (!reach) return null;
		const free = [];
		let pattern = false;
		for (let i = 0; i < rest.length; i++) {
			const a = rest[i];
			if (a === '--') { free.push(...rest.slice(i + 1)); break; }
			if (a.startsWith('-')) {
				if (/^(?:-[ef]|--regexp|--file)$/.test(a) || /^(?:-[ef].|--regexp=|--file=)/.test(a)) pattern = true;
				if (SEARCH_VALUED.test(a)) i++;
				continue;
			}
			free.push(a);
		}
		const paths = pattern ? free : free.slice(1);
		if (!paths.length) return [cwd];
		return paths.map(dirOf).filter(Boolean);
	}
	if (prog === 'tar') {
		// tar -t / --list only lists an archive's table of contents; it does not recursively read directories on disk.
		const isList = rest.some((a) => a === '--list' || (/^-[a-zA-Z]+$/.test(a) && a.includes('t') && !/[crux]/.test(a)));
		if (isList) return null;
		let baseDir = cwd;
		const extraDirs = [];
		const inputs = [];
		const applyTarDir = (target) => {
			if (!target || UNREAD_WORD.test(target)) { extraDirs.push(cwd); baseDir = cwd; }
			else {
				const resolved = path.resolve(baseDir, expandUserPath(target));
				baseDir = resolved;
				extraDirs.push(resolved);
			}
		};
		for (let i = 0; i < rest.length; i++) {
			const a = rest[i];
			if (a === '-f' || a === '--file' || /^-[a-zA-Z]*f$/.test(a)) { i++; continue; }
			if (a === '-C' || /^--(?:dir[a-z]*|cd)$/.test(a)) { applyTarDir(rest[++i] || ''); continue; }
			const joinedDir = /^(?:-C(.+)|--(?:dir[a-z]*|cd)=(.*))$/.exec(a);
			if (joinedDir) { applyTarDir(joinedDir[1] ?? joinedDir[2] ?? ''); continue; }
			if (a.startsWith('-')) continue;
			inputs.push({ arg: a, base: baseDir });
		}
		const tarDirOf = ({ arg, base }) => {
			if (!UNREAD_WORD.test(arg)) {
				try { const p = path.resolve(base, expandUserPath(arg)); return fs.statSync(p).isDirectory() ? p : ''; } catch { return ''; }
			}
			// Only narrow to a static prefix when the rest is a pure *?[ glob with no $, %, `, .., or dot-glob segments.
			if (/[$%`]/.test(arg)) return base;
			const norm = arg.replace(/\\/g, '/');
			if (norm.split('/').some((seg) => seg === '..' || (seg.startsWith('.') && /[*?[]/.test(seg)))) return base;
			const firstWild = norm.search(/[*?[]/);
			const slashBefore = firstWild > 0 ? norm.lastIndexOf('/', firstWild) : -1;
			if (slashBefore > 0) {
				const prefix = norm.slice(0, slashBefore);
				try { const p = path.resolve(base, expandUserPath(prefix)); if (fs.statSync(p).isDirectory()) return p; } catch { /* fall through */ }
			}
			return base;
		};
		return [...extraDirs, ...inputs.map(tarDirOf)].filter(Boolean);
	}
	if (prog === 'cp') {
		if (!rest.some((a) => /^--(?:recursive|archive)$/.test(a) || /^-[a-zA-Z]*[rRa]/.test(a))) return null;
		const free = rest.filter((a) => !a.startsWith('-'));
		return free.slice(0, -1).map(dirOf).filter(Boolean);
	}
	return null;
}

// A PowerShell folder list that shows hidden files or walks down (-Force, -Recurse, by any prefix PowerShell takes),
// as its words, or null when it is not one: the folders it lists.
function listedDirs(words, cwd) {
	if (!['get-childitem', 'gci', 'ls', 'dir'].includes(progOf(words[0]))) return null;
	const rest = words.slice(1);
	if (!rest.some((a) => /^-(?:r|re|rec|recu|recur|recurs|recurse|fo|for|forc|force|depth)$/i.test(a))) return null;
	const dirs = [];
	for (let i = 0; i < rest.length; i++) {
		const a = rest[i];
		if (/^-(?:path|literalpath|lp)$/i.test(a)) { dirs.push(rest[++i] || ''); continue; }
		if (a.startsWith('-')) { if (/^-(?:filter|include|exclude|depth|attributes)$/i.test(a)) i++; continue; }
		dirs.push(a);
	}
	const found = dirs.filter(Boolean).map((a) => {
		if (UNREAD_WORD.test(a)) return cwd;
		try { const p = path.resolve(cwd, expandUserPath(a)); return fs.statSync(p).isDirectory() ? p : ''; } catch { return ''; }
	}).filter(Boolean);
	return dirs.length ? found : [cwd];
}

// F1.3: a hard link made to a file the guard cannot name. A link to a named secret is held by the path checks; a link
// whose target is a variable, a substitution or a glob is not readable, so it is held here. A symbolic link (ln -s) is
// read through by the path checks and stays as it is.
function unreadHardLink(words, foldedText) {
	const prog = progOf(words[0]);
	const rest = words.slice(1);
	if (prog === 'ln') {
		if (rest.some((a) => a === '--symbolic' || /^-[a-zA-Z]*s/.test(a))) return false;
		return rest.some((a) => !a.startsWith('-') && UNREAD_WORD.test(a));
	}
	if (prog === 'new-item' || prog === 'ni') {
		const kind = rest.findIndex((a) => /^-(?:itemtype|type|it)$/i.test(a));
		if (!(kind >= 0 && /^hardlink$/i.test(rest[kind + 1] || '')) && !rest.some((a) => /^-(?:itemtype|type|it):hardlink$/i.test(a))) return false;
		return rest.some((a) => !a.startsWith('-') && UNREAD_WORD.test(a)) || /\$|\(/.test(foldedText);
	}
	const at = words.findIndex((w) => progOf(w) === 'mklink');
	if (at >= 0 && words.slice(at + 1).some((a) => /^\/h$/i.test(a))) return words.slice(at + 1).some((a) => !a.startsWith('/') && UNREAD_WORD.test(a));
	return false;
}
// The node forms: fs.link, fs.linkSync and fs.promises.link with a first argument that is not one plain string.
const NODE_LINK_RE = /(?:\bfs|\bpromises|require\(\s*['"](?:node:)?fs(?:\/promises)?['"]\s*\)|\blinkSync)\s*(?:\.\s*link(?:Sync)?\s*)?\(\s*([^,)]*)/gi;
function unreadNodeLink(text) {
	for (const m of text.matchAll(NODE_LINK_RE)) {
		if (!/link/i.test(m[0])) continue;
		const arg = m[1].trim();
		if (!/^(?:'[^'\\]*'|"[^"\\]*")$/.test(arg)) return true;
	}
	return false;
}

// F1.6: a command that prints the whole environment (or a part a wildcard picks), as its words: printenv with no name,
// env with no program to run, set with no assignment (cmd prints every variable, or every one a prefix starts), and a
// PowerShell list of the Env: drive.
function envDump(words) {
	const w = words.slice();
	while (w.length && /^[A-Za-z_]\w*=/.test(w[0])) w.shift();
	if (/^cmd(\.exe)?$/i.test(progOf(w[0]))) {
		w.shift();
		while (w.length && /^\/[a-z](:.*)?$/i.test(w[0])) w.shift();
	}
	const prog = progOf(w[0]);
	const rest = w.slice(1);
	if (prog === 'printenv') {
		const names = rest.filter((a) => !a.startsWith('-'));
		return names.length === 0 || names.some((a) => UNREAD_WORD.test(a));
	}
	if (prog === 'env') {
		for (let i = 0; i < rest.length; i++) {
			const a = rest[i];
			if (/^(?:-S|--split-string)/.test(a)) return false;
			if (/^(?:-u|--unset|-C|--chdir)$/.test(a)) { i++; continue; }
			if (a.startsWith('-') || /^[A-Za-z_]\w*=/.test(a)) continue;
			return false;
		}
		return true;
	}
	if (prog === 'set') return rest.length === 0 || (rest.length === 1 && !/[=]/.test(rest[0]) && !/^[-+/]/.test(rest[0]));
	if (['get-childitem', 'gci', 'ls', 'dir', 'get-item', 'gi'].includes(prog)) {
		return rest.some((a) => {
			const m = /^(?:-(?:path|literalpath)[:=])?env:[\\/]?(.*)$/i.exec(a);
			return Boolean(m) && (m[1] === '' || /[*?[]/.test(m[1]));
		});
	}
	return false;
}

/**
 * Inspect Read, Grep, Glob, or shell calls for secret .env files, host credentials,
 * red-run.key / KIT_RED_RUN_SECRET, or subagent reads inside kit-unit-locks.
 */
function checkEnvRead(input) {
	if (!input || !input.tool_name) return null;
	const tool = String(input.tool_name);
	const t = input.tool_input || {};
	const cwd = input.cwd || process.env.CLAUDE_PROJECT_DIR || process.cwd();
	const isAgent = isSubagentCaller(input);

	if (READ_TOOLS.has(tool) || SEARCH_TOOLS.has(tool)) {
		const pathFields = [t.file_path, t.Path, t.AbsolutePath, t.TargetFile, t.path, t.file, t.SearchPath, t.SearchDirectory];
		for (const p of pathFields) {
			const fault = checkCandidatePath(p, cwd, isAgent, true);
			if (fault) return denyRead(fault);
		}
		if (SEARCH_TOOLS.has(tool)) {
			const searchRoot = t.path || t.SearchPath || t.SearchDirectory || cwd;
			// A search rooted at a credential folder reads the files in it (~/.aws holds credentials, ~/.config holds gh).
			for (const p of [t.path, t.SearchPath, t.SearchDirectory]) {
				if (!p) continue;
				const norm = expandUserPath(String(p)).replace(/\\/g, '/');
				if (CRED_DIR_RE.test(norm) || CRED_DIR_RE.test(resolveRealPath(String(p), cwd).replace(/\\/g, '/'))) return denyRead('Held: host credential folders cannot be searched.');
			}
			const allPatterns = [t.glob, t.pattern, t.Pattern, ...(Array.isArray(t.Includes) ? t.Includes : [])];
			for (const g of allPatterns) {
				if (!g) continue;
				const gs = String(g);
				if (RED_KEY_RE.test(gs)) return denyRead('Held: red-run.key and kit-guard paths cannot be searched.');
				if (isAgent && LOCK_DIR_RE.test(gs)) return denyRead('Held: kit-unit-locks cannot be searched by a subagent.');
				if (CRED_SUFFIX_RE.test(gs)) return denyRead('Held: host credential paths cannot be searched.');
			}
			// Never interpret Grep's content regex `t.pattern` as a file glob; expand and match only file-glob parameters.
			const isGlobTool = tool === 'Glob' || tool === 'find_by_name';
			const fileGlobs = [
				...(t.glob ? [t.glob] : []),
				...(Array.isArray(t.Includes) ? t.Includes : []),
				...(isGlobTool ? [t.pattern, t.Pattern].filter(Boolean) : []),
			];
			for (const g of fileGlobs) {
				const globFault = checkFileGlobPattern(g, searchRoot, isAgent, tool, true);
				if (globFault) return denyRead(globFault);
			}
		}
		return null;
	}

	if (SHELL_TOOLS.has(tool)) {
		const cmd = String(t.command || t.CommandLine || '');
		if (!cmd.trim()) return null;
		// Fast exit on commands with no path punctuation, globs, secret keywords, inline string building (F1.2), a
		// recursive reader or link maker (F1.3) or an environment dump (F1.6); preserves the K379 long-command budget.
		if (!/[.~\\/*?[{+$%]|kit_red_run_secret|secret-tool|red-run|kit-guard|kit-unit-locks|credentials|oauth_creds|recall-vault|kit-vault|claude-probe|kit-probes|netrc|pypirc|gcloud|codex|gemini|grok|xai|api_key|auth_token|oauth_token|identity_token|oidc_token|env|node\b|pwsh|powershell|fromcharcode|readfilesync|writefilesync|appendfilesync|linksync|get-content|\b(?:set|grep|rg|tar|cp|ln|mklink|new-item|ni|get-childitem|gci|get-item|gi|ls|dir)\b/i.test(cmd)) return null;
		// Windows reads environment names in any case ($env:kit_red_run_secret, %Kit_Red_Run_Secret%).
		if (/\bKIT_RED_RUN_SECRET\b/i.test(cmd) || /\bsecret-tool\b/.test(cmd)) {
			return denyRead('Held: red-run secrets and secret-tool lookups are not readable from a shell command.');
		}
		if (SECRET_ENV_VAR_READ_RE.test(cmd)) {
			return denyRead('Held: vendor API key and OAuth token environment values are not readable from a shell command.');
		}
		// Strip shell comments first so decoys like "#/.env.example" cannot mask or inject safe names, while checking
		// brace/escape expansions beside clean text.
		const clean = withoutComments(joinContinuations(normalize(cmd), tool));
		const plain = /[{}'"]|\\|\$\(/.test(clean) ? plainText(clean, tool) : clean;
		const surfaces = plain !== clean ? [clean, plain] : [clean];
		// F1.2 / F1.3: the same text with run-time strings folded ('.e'+'nv', f=.en; cat ${f}v), read beside it.
		const folded = foldInlineStrings(clean);
		if (folded !== clean) {
			surfaces.push(folded);
			const foldedPlain = plainText(folded, tool);
			if (foldedPlain !== folded) surfaces.push(foldedPlain);
		}
		const isPs = /powershell/i.test(tool);
		for (const surface of surfaces) {
			const segs = tokenize(surface);
			for (let i = 0; i < segs.length; i++) {
				const words = segs[i].filter((x) => !x.redirect).map((x) => x.value);
				while (words.length && /^[A-Za-z_]\w*=/.test(words[0])) words.shift();
				if (!words.length) continue;
				if (envDump(words)) return denyRead('Held: a dump of the whole environment (printenv, env, set, the Env: drive) can print KIT_RED_RUN_SECRET; read the one variable you need by name.');
				if (unreadHardLink(words, segs[i].map((x) => x.value).join(' '))) return denyRead('Held: a hard link to a file named by a variable, a substitution or a wildcard is refused; name the file it links.');
				const recursive = recursiveReadDirs(words, cwd);
				const listed = isPs || /^(get-childitem|gci)$/.test(progOf(words[0])) ? listedDirs(words, cwd) : null;
				const readsListed = listed && segs.slice(i + 1).some((seg) => CONTENT_READERS.has(progOf((seg.find((x) => !x.redirect) || {}).value)));
				for (const dir of [...(recursive || []), ...(readsListed ? listed : [])]) {
					const found = realEnvUnder(dir, GLOB_LIMITS.maxDepth);
					if (found) return denyRead(`Held: this reads every file under ${dir.replace(/\\/g, '/')}, hidden ones included, and ${path.relative(dir, found).replace(/\\/g, '/')} there is a secret env file; name the files you mean, or leave .env out.`);
				}
			}
			if (unreadNodeLink(surface)) return denyRead('Held: a hard link to a file named by a variable, a substitution or a wildcard is refused; name the file it links.');
		}
		const homeSlash = userHomeDir().replace(/\\/g, '/');
		for (const base of [...surfaces, cmd]) {
			const stripped = base.replace(/~[\\/]/g, `${homeSlash}/`);
			for (const surface of [base, stripped]) {
				if (SECRET_ENV_VAR_READ_RE.test(surface)) return denyRead('Held: vendor API key and OAuth token environment values are not readable from a shell command.');
				if (RED_KEY_RE.test(surface)) return denyRead('Held: red-run.key and kit-guard paths cannot be read from a shell command.');
				if (isAgent && LOCK_DIR_RE.test(surface)) return denyRead('Held: kit-unit-locks cannot be read by a subagent.');
				if (CRED_SUFFIX_RE.test(surface)) return denyRead('Held: host credential files (~/.ssh, ~/.aws, ~/.config/gh, ~/.git-credentials, ~/.gnupg, ~/.kube, ~/.docker) are not readable from a shell command.');
			}
		}
		// Match embedded .env filenames including git show HEAD:.env and PowerShell -Path:.env before checking ENV_SAFE.
		const envTokenRe = /(?:^|[\s"'`=:(;\\/])(\.env(?:\.[A-Za-z0-9_-]+)*)(?=$|[\s"'`:;|&),\\/#])/gi;
		for (const surface of [...surfaces, cmd.replace(/#.*/g, '')]) {
			for (const m of surface.matchAll(envTokenRe)) {
				if (isUnsafeEnvBasename(m[1])) {
					return denyRead(`Held: secret env file ${m[1]} cannot be read (use .env.example, .env.sample, or .env.template).`);
				}
			}
		}
		// Resolve path-like and glob shell tokens to catch symlinks, junctions, and wildcard masks pointing to secrets.
		for (const surface of surfaces) {
			for (const seg of tokenize(surface)) {
				for (const entry of seg) {
					const tok = entry && entry.value;
					if (!tok) continue;
					const candidate = tok.startsWith('-') && tok.includes('=') ? tok.slice(tok.indexOf('=') + 1) : tok;
					if (!candidate || candidate.startsWith('-') || !/[\\/.~*?[{]/.test(candidate)) continue;
					const bare = candidate.replace(/^['"]|['"]$/g, '');
					const literalFault = checkCandidatePath(bare, cwd, isAgent, false);
					if (literalFault) return denyRead(literalFault);
					if (/[*?[{]/.test(bare)) {
						const globFault = checkFileGlobPattern(bare, cwd, isAgent, tool, bare.includes('**'));
						if (globFault) return denyRead(globFault);
					}
				}
			}
		}
		return null;
	}

	return null;
}

// Door 2 of the preflight: where a repo's .kit/preflight-policy.json enforces it, a direct write on a build branch needs
// the lock plan-check --preflight wrote for that branch, that base and the plan as it is now. It reads files only (no git
// runs in a hook). Notes and records stay open: docs/**, *.md, .kit/** and .claude/plans/**. A detached HEAD is on no
// branch, so it is no build branch here, and shell writes are not direct writes.
const PREFLIGHT_WRITES = new Set(['Write', 'Edit', 'MultiEdit', 'NotebookEdit']);
const PREFLIGHT_EXEMPT = /^(?:docs\/|\.kit\/|\.claude\/plans\/)|\.md$/i;
const PREFLIGHT_READ_MAX = 4 * 1024 * 1024;

// A plain file's text, null when there is none; a link, a folder or an oversized file throws.
function plainFileText(file) {
	let st;
	try { st = fs.lstatSync(file); } catch (e) {
		if (e.code === 'ENOENT') return null;
		throw e;
	}
	if (st.isSymbolicLink() || !st.isFile() || st.size > PREFLIGHT_READ_MAX) throw new Error(`${path.basename(file)} is a link, not a plain file, or too large`);
	return fs.readFileSync(file, 'utf8');
}

function normSeg(s) {
	return s.replace(/:.*$/, '').replace(/[. ]+$/, '').toLowerCase();
}

function hasDotGitSegment(file) {
	return file.split(/[\\/]+/).some((s) => normSeg(s) === '.git');
}

function isPreflightLockFile(file) {
	return normSeg(path.basename(file)) === 'kit-preflight-lock.json';
}

function isInsideDir(target, dir) {
	const a = process.platform === 'win32' ? target.toLowerCase() : target;
	const b = process.platform === 'win32' ? dir.toLowerCase() : dir;
	const rel = path.relative(b, a);
	return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

function gitDirsOf(root) {
	const dotGit = path.join(root, '.git');
	let gitDir = dotGit;
	const st = fs.lstatSync(dotGit);
	if (st.isFile()) {
		const text = plainFileText(dotGit);
		const m = text !== null && /^gitdir:\s*(.+)$/m.exec(text);
		if (!m) throw new Error('.git file has no gitdir');
		gitDir = path.resolve(root, m[1].trim());
	} else if (!st.isDirectory()) {
		throw new Error('.git is not a folder or file');
	}
	let common = gitDir;
	try {
		common = path.resolve(gitDir, fs.readFileSync(path.join(gitDir, 'commondir'), 'utf8').trim());
	} catch { /* not a linked worktree */ }
	return { gitDir, common };
}

function isRealGitRoot(dir) {
	const dotGit = path.join(dir, '.git');
	try {
		const st = fs.lstatSync(dotGit);
		if (st.isDirectory()) return fs.lstatSync(path.join(dotGit, 'HEAD')).isFile();
		if (st.isFile()) {
			const text = plainFileText(dotGit);
			const m = text !== null && /^gitdir:\s*(.+)$/m.exec(text);
			if (!m) return false;
			return fs.lstatSync(path.join(path.resolve(dir, m[1].trim()), 'HEAD')).isFile();
		}
	} catch { /* not a real git root */ }
	return false;
}

function repoRootForDir(startDir) {
	for (let dir = startDir; ; dir = path.dirname(dir)) {
		if (isRealGitRoot(dir)) return dir;
		if (path.dirname(dir) === dir) return null;
	}
}

// The repo a path sits in: its worktree root, or null outside every repo.
function repoAbove(file) {
	return repoRootForDir(path.dirname(file));
}

function insideGitDirs(file, root) {
	try {
		const { gitDir, common } = gitDirsOf(root);
		for (const d of [gitDir, common]) {
			if (isInsideDir(file, d)) return true;
			try {
				if (isInsideDir(file, fs.realpathSync(d))) return true;
			} catch { /* realpath unavailable */ }
		}
	} catch { /* unreadable git dir handled by caller */ }
	return false;
}

// Why a write to this absolute path is held, or null.
function preflightFaultFor(file, cwd) {
	if (isPreflightLockFile(file)) return 'direct writes to kit-preflight-lock.json are held';
	if (hasDotGitSegment(file)) return 'direct writes inside .git are held';
	if (cwd) {
		const cwdRoot = repoRootForDir(path.resolve(cwd));
		if (cwdRoot !== null && insideGitDirs(file, cwdRoot)) return 'direct writes inside the git common directory are held';
	}
	const root = repoAbove(file);
	if (root === null) return null;
	if (insideGitDirs(file, root)) return 'direct writes inside the git common directory are held';
	const kitDir = path.join(root, '.kit');
	try {
		const kst = fs.lstatSync(kitDir);
		if (kst.isSymbolicLink() || !kst.isDirectory()) return '.kit is a link or not a folder';
	} catch (e) {
		if (e.code === 'ENOENT' || e.code === 'ENOTDIR') return null;
		return 'the preflight policy folder cannot be read';
	}
	const policyFile = path.join(kitDir, 'preflight-policy.json');
	// Present at all, a link included, is a policy to read; only a plain absence turns the door off.
	try { fs.lstatSync(policyFile); } catch (e) {
		if (e.code === 'ENOENT' || e.code === 'ENOTDIR') return null;
		return 'the preflight policy cannot be read';
	}
	const rawRel = path.relative(root, file).split(path.sep).join('/');
	const segs = rawRel.split('/');
	const hasStream = segs.some((s) => s.includes(':'));
	const normRel = segs.map((s) => s.replace(/:.*$/, '').replace(/[. ]+$/, '')).join('/');
	if (!hasStream && !segs.some((s) => normSeg(s) === '.git') && normRel.toLowerCase() !== '.kit/preflight-policy.json' && PREFLIGHT_EXEMPT.test(normRel)) return null;
	let pattern;
	let policy;
	try {
		policy = JSON.parse(plainFileText(policyFile));
		if (!policy || typeof policy !== 'object' || Array.isArray(policy)) return '.kit/preflight-policy.json is not a JSON object';
		if (policy.enforceDirectWrites !== true) return null;
		if (typeof policy.buildBranchPattern !== 'string' || policy.buildBranchPattern.length > 200) return '.kit/preflight-policy.json names no buildBranchPattern';
		pattern = new RegExp(policy.buildBranchPattern);
	} catch (e) {
		return `.kit/preflight-policy.json cannot be used (${String(e && e.message).slice(0, 80)})`;
	}
	try {
		const { gitDir, common } = gitDirsOf(root);
		const head = /^ref:\s*refs\/heads\/(.+?)\s*$/m.exec(fs.readFileSync(path.join(gitDir, 'HEAD'), 'utf8'));
		const branch = head ? head[1] : '';
		if (!branch || !pattern.test(branch)) return null;
		const text = plainFileText(path.join(common, 'kit-preflight-lock.json'));
		if (text === null) return `branch ${branch} is a build branch with no preflight lock`;
		const lock = JSON.parse(text);
		if (!lock || typeof lock !== 'object' || Array.isArray(lock) || lock.ok !== true) return 'the preflight lock is not a clean lock';
		if (lock.branch !== branch) return `the preflight lock is for another branch than ${branch}`;
		if (!/^[0-9a-f]{40}$/i.test(String(lock.baseSha)) || (policy.baseSha !== undefined && lock.baseSha !== policy.baseSha)) return 'the preflight lock is for another base than the policy names';
		const plan = typeof lock.planPath === 'string' && lock.planPath ? plainFileText(path.resolve(root, lock.planPath)) : null;
		if (plan === null) return 'the plan the preflight lock names is missing';
		const live = require('crypto').createHash('sha256').update(plan.replace(/\r\n/g, '\n')).digest('hex');
		return live === lock.planSha256 ? null : 'the plan changed after its preflight lock was written';
	} catch (e) {
		return `the preflight lock cannot be checked (${String(e && e.message).slice(0, 80)})`;
	}
}

/**
 * Door 2: holds a direct write on a build branch that has no matching preflight lock.
 *
 * Args:
 *     input: the hook input (tool_name, tool_input, cwd)
 *
 * Returns:
 *     a deny answer, or null when the write is free or the call is no direct write
 */
function preflightHold(input) {
	if (!input || !PREFLIGHT_WRITES.has(String(input.tool_name))) return null;
	const t = input.tool_input || {};
	const raw = String(t.file_path || t.notebook_path || t.TargetFile || t.Path || '').trim();
	if (!raw) return null;
	const cwd = input.cwd || process.env.CLAUDE_PROJECT_DIR || process.cwd();
	// The path as written and the file a link leads to are both held, so no link moves a write past the exempt folders.
	for (const file of new Set([path.resolve(cwd, expandUserPath(raw)), resolveRealPath(raw, cwd)])) {
		const why = preflightFaultFor(file, cwd);
		if (why !== null) return denyRead(`Held: preflight lock: ${why}. The lead runs plan-check.mjs <plan.md> --preflight on this branch.`);
	}
	return null;
}

module.exports = { BACKSLASH, BACKTICK, LF, CR, LISTED_ROLE, isSubagentCaller, expandGlobMatches, normalize, plainText, withoutComments, joinContinuations, tokenize, canonical, searchBlanked, foldInlineStrings, checkEnvRead, preflightHold };
