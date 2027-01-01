#!/usr/bin/env node
// Round zero (U1, Build 1): the kit judges its own code before any work starts. Every gate runs, none stops the others,
// and one line names each finding, so a bad tree is read whole in one run.
//   node scripts/round-zero.mjs [--root <dir>]
//   node scripts/round-zero.mjs --day0 --list <_List.jsonl> --plan <plan.json> [--apply]
// The gates, each skipped when its input is absent under the root:
//   JS files        every .mjs, .cjs and .js file is read by a small lexer (regex literals before strings and comments,
//                   escapes, ${...} inside templates); one it cannot read to the end is a finding, never passed.
//   clock oracles   a test or gate file that reads the clock (Date.now, new Date, Date(), Date.parse, Date.UTC,
//                   performance.now, process.hrtime, process.uptime, one of them through a computed key, or the bare name
//                   Date or performance used as a value: an alias, a destructure, Date[k](), globalThis.Date) is a finding
//                   unless CLOCK_ALLOWED names the file.
//   hooks           every settings*.json: a hook command with a shell token (||, &&, |, ;, &, <(, >(, $(, a backtick or a
//                   newline) is a finding, as is a command that runs a shell (sh -c, env -S, watch, flock -c, behind any
//                   prefix); on Windows each other command is also read by PowerShell's own parser. A hook that could allow in
//                   silence is a finding too: a guard event with no onFailure "block", a background guard, and a wired script
//                   whose output never reaches the model (plain text, a bare systemMessage, another event's name).
//   twins           .kit/twin-manifest.json ({ "groups": [ { "name", "files": [...] } ] }), else the kit's own list: the
//                   files of a group must be byte for byte the same, and a file that cannot be read is a finding.
//   duplicates      a code file name (case-folded, .mjs/.cjs/.js of one stem the same name) that appears twice across user/,
//                   project/ and scripts/ is a finding unless one twin group lists every copy or DUPLICATE_ALLOWED names it.
//                   A tracked, byte-identical project/.agents/skills/ copy of a user/skills/ file counts as that one file.
// Exit 0 clean, 1 any finding, 2 a usage error. The report holds no time, so a run on one tree twice is the same text.
// --day0 moves list rows only by running the project's own .claude/state.mjs (it never writes the list file), one command
// per row of the plan, and prints the open count before and after; with no --apply it prints the commands and runs none.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { isMain } from '../project/.claude/cli.mjs';
import safeSpawn from '../user/kit-tools/safe-spawn.cjs';

const SKIP_DIRS = new Set(['.git', 'node_modules']);
const JS = /\.(mjs|cjs|js)$/;
const TEST_DIRS = new Set(['test', 'tests', '__tests__', 'spec']);
// Gate scripts that must hold no clock read (the tests are found by their folder or their .test. name).
const GATE_FILES = new Set(['scripts/round-zero.mjs', 'scripts/test-integrity.mjs', 'scripts/spawn-check.mjs', 'scripts/word-check.mjs']);
// The files that read the clock today, each for a stamp or a time budget in a fixture, never a gate's oracle. A file added
// to this list needs the same reason; a new test with a clock read is a finding.
const CLOCK_REASON = 'a fixture stamp or a run time limit, not a gate oracle';
const CLOCK_ALLOWED = new Map([
	'approve-cleared.test.mjs', 'ci-budget.test.mjs', 'ci-fix-hook.test.mjs', 'ci-fix.test.mjs', 'closeout.test.mjs', 'flip-plan.test.mjs',
	'flow-lock.test.mjs', 'guard-dispatch.test.mjs', 'guard-prompts.test.mjs', 'guards-hold.test.mjs', 'guards-outside.test.mjs',
	'handoff.test.mjs', 'harness.mjs', 'hook-tiers.test.mjs', 'kit-helpers.mjs', 'kit-hooks.test.mjs', 'kit-install.test.mjs',
	'kit-report.test.mjs', 'kit-rules.test.mjs', 'kit-sweep.test.mjs', 'kit-temp.test.mjs', 'lead-state-gate.test.mjs', 'loop.test.mjs',
	'model-table-enforcers.test.mjs', 'own-hook-error.test.mjs', 'owner-grant.test.mjs', 'owner-yes-record.test.mjs', 'recall-arms.test.mjs',
	'resume-packet.test.mjs', 'rule-cues-quiet.test.mjs', 'safe-spawn.test.mjs', 'side-job.test.mjs', 'state.test.mjs', 'sweep-lock.test.mjs',
	'sweep-proven.test.mjs', 'sweep-resume.test.mjs', 'sweep-trips.test.mjs', 'test-check.test.mjs', 'test-lock.test.mjs', 'unit-check.test.mjs',
	'use-check.test.mjs', 'warm-agents.test.mjs', 'watch.test.mjs', 'why-at-write.test.mjs', 'coherence-audit.test.mjs', 'test-contract.test.mjs',
].map((f) => [`tests/${f}`, CLOCK_REASON]));

// The kit's own twin groups: one file copied to the places that load it alone (scripts/kit.mjs writes or install copies).
const TWINS = [
	['safe-spawn', ['project/.claude/safe-spawn.cjs', 'user/kit-hooks/safe-spawn.cjs', 'user/kit-tools/safe-spawn.cjs', 'user/kit-tools/audits/safe-spawn.cjs']],
	['ci-digest', ['project/.claude/ci-digest.mjs', 'user/kit-tools/ci-digest.mjs']],
	['owner-yes', ['project/.claude/owner-yes.cjs', 'user/kit-tools/owner-yes.cjs']],
	['pr-body-audit', ['project/.claude/pr-body-audit.mjs', 'user/kit-tools/audits/pr-body-audit.mjs']],
	['pr-body-audit-core', ['project/.claude/pr-body-audit-core.mjs', 'user/kit-tools/audits/pr-body-audit-core.mjs']],
	['pr-body-audit-lean', ['project/.claude/pr-body-audit-lean.mjs', 'user/kit-tools/audits/pr-body-audit-lean.mjs']],
	['kit-temp', ['project/.claude/kit-temp.cjs', 'user/kit-tools/kit-temp.cjs']],
	['canary-phrase', ['project/.claude/canary-phrase.mjs', 'user/kit-tools/audits/canary-phrase.mjs']],
	['name-check', ['project/.claude/name-check.mjs', 'user/kit-tools/audits/name-check.mjs']],
	['no-attribution', ['project/.claude/no-attribution.mjs', 'user/kit-tools/audits/no-attribution.mjs']],
	['plan-graph', ['project/.claude/plan-graph.mjs', 'user/kit-tools/plan-graph.mjs']],
	['version-bump-check', ['project/.claude/version-bump-check.mjs', 'user/kit-tools/audits/version-bump-check.mjs']],
	['visuals', ['project/.claude/visuals.mjs', 'user/kit-tools/audits/visuals.mjs']],
].map(([name, files]) => ({ name, files }));

// One printable line: control and non-ASCII characters out, so a file name or a command cannot forge a report line.
const clean = (s, max = 100) => String(s).replace(/[^\x20-\x7e]+/g, '?').slice(0, max);
const rel = (root, p) => path.relative(root, p).split(path.sep).join('/');

// The files git lists under root (tracked, or new and not ignored), or null when root is not a git work tree. A file git
// ignores is no part of the code a commit holds, so it is never judged. The one exception is .claude/settings*.json: hookGate
// reads those from disk too, because an ignored local settings file still runs hooks.
function gitFiles(root) {
	const inside = safeSpawn.gitRead(root, ['rev-parse', '--is-inside-work-tree'], { encoding: 'utf8' });
	if (inside.status !== 0 || String(inside.stdout).trim() !== 'true') return null;
	const r = safeSpawn.gitRead(root, ['ls-files', '-z', '--cached', '--others', '--exclude-standard'], { encoding: 'utf8' });
	if (r.status !== 0) return null;
	return [...new Set(String(r.stdout).split('\0').filter(Boolean))].sort();
}

// The files under dir that pass keep: git's own list in a git work tree, else a folder tree walk in name order, no link
// followed.
function walk(root, keep) {
	const listed = gitFiles(root);
	if (listed) {
		const skip = (parts) => parts.some((s, k) => SKIP_DIRS.has(s) || (s === 'worktrees' && parts[k - 1] === '.claude'));
		return listed.filter((f) => {
			const parts = f.split('/');
			if (skip(parts.slice(0, -1)) || !keep(parts[parts.length - 1])) return false;
			try { return fs.lstatSync(path.join(root, f)).isFile(); } catch { return false; }
		}).map((f) => path.join(root, f));
	}
	const out = [];
	const visit = (d) => {
		let es = [];
		try { es = fs.readdirSync(d, { withFileTypes: true }); } catch { return; }
		for (const e of es.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))) {
			const p = path.join(d, e.name);
			if (e.isDirectory()) {
				if (SKIP_DIRS.has(e.name) || (e.name === 'worktrees' && path.basename(d) === '.claude')) continue;
				visit(p);
			} else if (e.isFile() && keep(e.name)) out.push(p);
		}
	};
	visit(root);
	return out;
}

// The last character before a "{" that makes it an object literal (a value is expected there), not a block.
const OBJECT_AFTER = new Set(['=', '(', ',', '[', '?', '&', '|', '!', '+', '-', '*', '%', '<', '>', '~', '^', '${', '...']);
// "of" is not here: it is a keyword only inside a for head, and a plain name anywhere else.
const REGEX_AFTER = new Set(['return', 'typeof', 'instanceof', 'in', 'new', 'delete', 'void', 'throw', 'case', 'do', 'else', 'yield', 'await']);
// The heads whose closing bracket starts a statement, so a slash after it opens a regex.
const COND_HEAD = new Set(['if', 'while', 'for', 'with', 'catch']);

/**
 * Read a JavaScript source to its end. Comments, strings, template text and regex literals are blanked in `code` (newlines
 * kept, so a line number still counts); the code inside a template's ${...} stays. A slash opens a regex literal after an
 * operator, an opening bracket or a keyword such as return, and divides after a value, so a quote inside a regex never
 * opens a string.
 *
 * Returns:
 *     { code, computed } where computed lists { key, at } for each 'Date'-style string used as a computed property, or
 *     { error } when the source ends inside a string, comment, template or regex, or closes a brace it never opened
 */
// The value a string or template body's escapes spell (\x44, \u0044, \u{44}, \D), so an escaped key reads as its name.
function unescapeJs(body) {
	return body.replace(/\\(?:x([0-9A-Fa-f]{2})|u\{([0-9A-Fa-f]+)\}|u([0-9A-Fa-f]{4})|\r?\n|([\s\S]))/g, (m, x, cp, u, ch) => {
		const code = x || cp || u;
		if (code) { const v = parseInt(code, 16); return v <= 0x10ffff ? String.fromCodePoint(v) : ''; }
		return ch === undefined ? '' : ({ n: '\n', r: '\r', t: '\t', b: '\b', f: '\f', v: '\v', 0: '\0' })[ch] ?? ch;
	});
}

export function lexJs(src) {
	const n = src.length;
	const out = Array.from({ length: n }, (_, k) => (src[k] === '\n' ? '\n' : ' '));
	const computed = [];
	const stack = [];
	// Open ternaries per brace level: a ":" closing one is a value colon, any other is a label, a case or an object key.
	const qs = [0];
	const open = (kind) => { stack.push(kind); qs.push(0); };
	const close = () => { qs.pop(); return stack.pop(); };
	let paren = 0;
	// One entry per open "(": whether it is a statement head, a for head, and whether that for head has had its ";".
	const pStack = [];
	// A function or class expression waiting for its body brace: that brace closes a value, so a slash after it divides.
	let pending = null;
	let colonValue = false;
	const fail = (error) => ({ error });
	const put = (a, b) => { for (let k = a; k < b; k++) out[k] = src[k]; };
	// The end of template text from `from`: where it stops (after the closing backtick, or after a "${"), or null.
	const template = (from) => {
		for (let k = from; k < n; k++) {
			const c = src[k];
			if (c === '\\') k++;
			else if (c === '`') return { next: k + 1, open: false };
			else if (c === '$' && src[k + 1] === '{') return { next: k + 2, open: true };
		}
		return null;
	};
	let i = 0;
	let regexOk = true;
	let last = '';
	let lastWord = '';
	let priorWord = '';
	const isName = () => /[\p{L}\p{N}_$]/u.test(last);
	const inForHead = () => {
		const top = pStack[pStack.length - 1];
		return Boolean(top && top.isFor && !top.semi && /[\p{L}\p{N}_$\]}]/u.test(last));
	};
	// async is a modifier only when what it decorates follows on the same line; before an operator it is a plain name.
	const isAsyncModifier = (from) => {
		let p = from;
		const lim = Math.min(n, from + 200);
		while (p < lim) {
			if (src[p] === ' ' || src[p] === '\t') { p++; continue; }
			if (src[p] === '/' && src[p + 1] === '*') {
				const end = src.indexOf('*/', p + 2);
				if (end < 0 || end >= lim || src.slice(p + 2, end).includes('\n')) return false;
				p = end + 2;
				continue;
			}
			return /^[\p{L}\p{N}_$([*'"#]/u.test(src.slice(p, p + 2));
		}
		return false;
	};
	// Whether a value (not a statement) starts at the next token; `arrow` also counts the position after =>.
	const valueAfter = (arrow) => regexOk && (last === ':' ? colonValue : OBJECT_AFTER.has(last) || (arrow && last === '=>')
		|| (isName() && (REGEX_AFTER.has(lastWord) || lastWord === 'of') && lastWord !== 'else' && lastWord !== 'do'));
	if (src.startsWith('#!')) while (i < n && src[i] !== '\n') i++;
	while (i < n) {
		const c = src[i];
		const d = src[i + 1];
		if (/\s/.test(c)) { i++; continue; }
		if (c === '/' && d === '/') { while (i < n && src[i] !== '\n') i++; continue; }
		if (c === '/' && d === '*') {
			const e = src.indexOf('*/', i + 2);
			if (e < 0) return fail('unterminated comment');
			i = e + 2;
			continue;
		}
		if (c === '"' || c === "'") {
			let k = i + 1;
			for (;;) {
				if (k >= n || src[k] === '\n') return fail('unterminated string');
				if (src[k] === '\\') { k += src[k + 1] === '\r' && src[k + 2] === '\n' ? 3 : 2; continue; }
				if (src[k] === c) break;
				k++;
			}
			let j = k + 1;
			while (j < n && /[ \t]/.test(src[j])) j++;
			if (last === '[' && src[j] === ']') computed.push({ key: unescapeJs(src.slice(i + 1, k)), at: i });
			i = k + 1;
			regexOk = false;
			last = c;
			continue;
		}
		if (c === '`') {
			const t = template(i + 1);
			if (!t) return fail('unterminated template');
			if (t.open) open('tpl');
			else if (last === '[') {
				// A static template key (obj[`Date`]) names the property as a quoted one does.
				let j = t.next;
				while (j < n && /[ \t]/.test(src[j])) j++;
				if (src[j] === ']') computed.push({ key: unescapeJs(src.slice(i + 1, t.next - 1)), at: i });
			}
			i = t.next;
			regexOk = t.open;
			last = t.open ? '${' : '`';
			continue;
		}
		if (c === '{') {
			// An object literal opens where a value is expected (after an operator, a bracket, a value keyword, a ternary
			// colon or an object key); a block opens after ) => ; } { or else/do, a label or a case. A division follows the
			// closing brace of an object or of a function or class expression, a regex that of a block.
			if (pending && pending.paren === paren && pending.depth === stack.length) { open('fexpr'); pending = null; } else open(valueAfter(false) ? 'obj' : '{');
			put(i, i + 1);
			i++;
			regexOk = true;
			last = c;
			continue;
		}
		if (c === '}') {
			const top = close();
			if (top === undefined) return fail('a closing brace with no opening one');
			if (top === 'obj' || top === 'fexpr') { put(i, i + 1); i++; regexOk = false; last = c; continue; }
			if (top === 'tpl') {
				const t = template(i + 1);
				if (!t) return fail('unterminated template');
				if (t.open) open('tpl');
				i = t.next;
				regexOk = t.open;
				last = t.open ? '${' : '`';
				continue;
			}
			put(i, i + 1);
			i++;
			regexOk = true;
			last = c;
			continue;
		}
		if (c === '/') {
			if (!regexOk) { put(i, i + 1); i++; regexOk = true; last = c; continue; }
			let k = i + 1;
			let cls = false;
			for (;;) {
				if (k >= n || src[k] === '\n') return fail('unterminated regular expression');
				const ch = src[k];
				if (ch === '\\') { k += 2; continue; }
				if (cls) { if (ch === ']') cls = false; } else if (ch === '[') cls = true;
				else if (ch === '/') break;
				k++;
			}
			k++;
			while (k < n && /[A-Za-z]/.test(src[k])) k++;
			i = k;
			regexOk = false;
			last = '/';
			continue;
		}
		if (/[\p{L}\p{N}_$]/u.test(c)) {
			let k = i;
			while (k < n && /[\p{L}\p{N}_$]/u.test(src[k])) k++;
			const word = src.slice(i, k);
			put(i, k);
			// async only decorates the function that follows, so it leaves the state as the token before it set it.
			if (word === 'async' && last !== '.' && isAsyncModifier(k)) { i = k; continue; }
			let after = k;
			while (after < n && /\s/.test(src[after])) after++;
			if ((word === 'function' || word === 'class') && last !== '.' && src[after] !== ':' && valueAfter(true)) pending = { paren, depth: stack.length };
			// A keyword after a dot is a property name (obj.in), so it ends a value like any name.
			regexOk = (REGEX_AFTER.has(word) || (word === 'of' && inForHead())) && last !== '.';
			priorWord = isName() ? lastWord : '';
			lastWord = last === '.' ? '' : word;
			last = word[word.length - 1];
			i = k;
			continue;
		}
		if (c === '.' && d === '.' && src[i + 2] === '.') { put(i, i + 3); i += 3; regexOk = true; last = '...'; continue; }
		if (c === '=' && d === '>') { put(i, i + 2); i += 2; regexOk = true; last = '=>'; continue; }
		// a postfix ++ or -- ends a value, so a slash after it divides
		if ((c === '+' || c === '-') && d === c) { put(i, i + 2); i += 2; regexOk = false; last = c; continue; }
		if (c === '?' && (d === '?' || (d === '.' && !/[0-9]/.test(src[i + 2] || '')))) { put(i, i + 2); i += 2; regexOk = true; last = d === '.' ? '.' : '?'; continue; }
		if (c === '?') qs[qs.length - 1]++;
		if (c === ':') {
			const ternary = qs[qs.length - 1] > 0;
			if (ternary) qs[qs.length - 1]--;
			colonValue = ternary || stack[stack.length - 1] === 'obj';
		}
		let closed = null;
		if (c === '(') {
			paren++;
			const word = isName() ? lastWord : '';
			const head = word === 'await' && priorWord === 'for' ? 'for' : word;
			pStack.push({ cond: COND_HEAD.has(head), isFor: head === 'for', semi: false });
		}
		if (c === ')') { paren = Math.max(0, paren - 1); closed = pStack.pop(); if (pending && paren < pending.paren) pending = null; }
		if (c === ';') { pending = null; if (pStack.length) pStack[pStack.length - 1].semi = true; }
		put(i, i + 1);
		i++;
		if (c === ')') regexOk = Boolean(closed && closed.cond);
		else regexOk = c !== ']';
		last = c;
	}
	return stack.length ? fail('a brace that never closes') : { code: out.join(''), computed };
}

const CLOCKS = [
	['Date.now', /\bDate\s*\.\s*now\b/g],
	['Date.parse', /\bDate\s*\.\s*parse\b/g],
	['Date.UTC', /\bDate\s*\.\s*UTC\b/g],
	['new Date', /\bnew\s+Date\b/g],
	['performance.now', /\bperformance\s*\.\s*now\b/g],
	['process.hrtime', /\bprocess\s*\??\.\s*hrtime\b/g],
	['process.uptime', /\bprocess\s*\??\.\s*uptime\b/g],
	['Date()', /(?<!\bnew\s+)(?<![\w$.])Date\s*\(/g],
];
// A bare Date or performance used as a value (an alias, a destructure, Date[k](), Date?.now(), globalThis.Date) reads the
// clock however it is spelled later, so the name itself is the finding; an object key `{ Date: 1 }` and a property
// `x.Date` are not the global.
const CLOCK_GLOBAL = /(?<![\w$.])((?:(?:globalThis|global|self|window)\s*\??\.\s*)?)(Date|performance)(?![\w$])/g;
const COMPUTED_CLOCK = new Set(['Date', 'performance', 'hrtime', 'now', 'uptime', 'timeOrigin']);
const lineAt = (text, at) => text.slice(0, at).split('\n').length;

function isTestOrGate(file) {
	const parts = file.toLowerCase().split('/');
	return GATE_FILES.has(file) || parts.slice(0, -1).some((d) => TEST_DIRS.has(d)) || /\.(test|spec)\./.test(parts[parts.length - 1]);
}

// Whether the object braces around `at` are a destructuring target: they, or an object holding them, follow const, let or
// var, or close before a lone =. A key there (const { Date: D } = globalThis) pulls the global out, so it is a read.
function inPattern(code, at) {
	let from = at;
	for (;;) {
		let k = from - 1;
		for (let depth = 0; k >= 0; k--) {
			if (code[k] === '}') depth++;
			else if (code[k] === '{') { if (!depth) break; depth--; }
		}
		if (k < 0) return false;
		if (/\b(?:const|let|var)\s*$/.test(code.slice(Math.max(0, k - 12), k))) return true;
		let e = k;
		for (let depth = 0; e < code.length; e++) {
			if (code[e] === '{') depth++;
			else if (code[e] === '}' && !--depth) break;
		}
		const next = /^\s*(\S)(\S?)/.exec(code.slice(e + 1));
		if (!next) return false;
		if (next[1] === '=' && next[2] !== '=' && next[2] !== '>') return true;
		if (next[1] !== '}' && next[1] !== ',') return false;
		from = k;
	}
}

// Every JS file read by the lexer, and the clock reads of the test and gate files among them.
function jsGate(root) {
	const found = [];
	for (const p of walk(root, (name) => JS.test(name))) {
		const file = rel(root, p);
		let src;
		try { src = fs.readFileSync(p, 'utf8'); } catch (e) { found.push(`${file}: cannot be read (${clean(e.code || e.message, 20)})`); continue; }
		const lexed = lexJs(src);
		if (lexed.error) { found.push(`${file}: cannot be read as JavaScript (${lexed.error})`); continue; }
		if (!isTestOrGate(file) || CLOCK_ALLOWED.has(file)) continue;
		const named = new Set();
		for (const [name, re] of CLOCKS) for (const m of lexed.code.matchAll(re)) { for (let k = 0; k < m[0].length; k++) named.add(m.index + k); found.push(`${file}:${lineAt(lexed.code, m.index)} clock read ${name}`); }
		for (const m of lexed.code.matchAll(CLOCK_GLOBAL)) {
			const key = !m[1] && /[{,]\s*$/.test(lexed.code.slice(0, m.index)) && /^\s*:/.test(lexed.code.slice(m.index + m[2].length)) && !inPattern(lexed.code, m.index);
			if (!key && !named.has(m.index + m[1].length)) found.push(`${file}:${lineAt(lexed.code, m.index)} clock read through the bare name ${m[2]}`);
		}
		for (const k of lexed.computed) if (COMPUTED_CLOCK.has(k.key)) found.push(`${file}:${lineAt(src, k.at)} clock read through a computed key ['${k.key}']`);
	}
	return found;
}

// The shell tokens of one hook command, quoted text left out (a quoted ; is text); $( and a backtick run even in "...".
// The quotes are read left to right, so a ' inside "..." is plain text and never hides a $( after it; an unclosed quote
// leaves the rest read as bare.
function shellTokens(command) {
	let bare = '';
	let subst = false;
	let quote = '';
	let start = 0;
	for (let k = 0; k < command.length; k++) {
		const c = command[k];
		if (quote === "'") { if (c === "'") { quote = ''; bare += '""'; } continue; }
		if (c === '`' || (c === '$' && command[k + 1] === '(')) subst = true;
		if (quote === '"') {
			if (c === '\\') k++;
			else if (c === '"') { quote = ''; bare += '""'; }
			continue;
		}
		if (c === '"' || c === "'") { quote = c; start = k; continue; }
		bare += c;
	}
	if (quote) {
		const rest = command.slice(start + 1);
		bare += rest;
		if (/\$\(|`/.test(rest)) subst = true;
	}
	const found = [...new Set(bare.match(/<\(|>\(|\|\||&&|\||;|&/g) || [])];
	if (/[\r\n]/.test(bare)) found.push('a newline');
	if (subst) found.push('$( or a backtick');
	return found;
}

const PS_SCRIPT = [
	'$cmds = @(ConvertFrom-Json $env:RZ_CMDS)',
	'function Get-RzKinds($ts) { foreach ($x in $ts) { [string]$x.Kind; if ($x.NestedTokens) { Get-RzKinds $x.NestedTokens } } }',
	'for ($i = 0; $i -lt $cmds.Count; $i++) {',
	'  $t = $null; $e = $null',
	'  [void][System.Management.Automation.Language.Parser]::ParseInput([string]$cmds[$i], [ref]$t, [ref]$e)',
	'  $bad = @(Get-RzKinds $t | Where-Object { @("Pipe","AndAnd","OrOr","Semi","Ampersand","DollarParen","NewLine") -contains $_ })',
	'  if ($e.Count -gt 0) { Write-Output ([string]$i + ":parse error: " + $e[0].Message) }',
	'  elseif ($bad.Count -gt 0) { Write-Output ([string]$i + ":" + ($bad -join ",")) }',
	'}',
].join('\n');

// PowerShell's own parser over the commands (Windows only, and only where powershell.exe is found): its errors and the
// pipe, chain, semicolon, call and sub-expression tokens. Returns { out: Map(index -> message), error }. On Windows a
// missing powershell.exe or a run that does not end cleanly is an error: a hook is never passed unread.
function powershellFindings(commands) {
	const out = new Map();
	if (process.platform !== 'win32' || !commands.length) return { out };
	const exe = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
	if (!fs.existsSync(exe)) return { out, error: 'powershell.exe is not found' };
	const r = spawnSync(exe, ['-NoProfile', '-NonInteractive', '-Command', PS_SCRIPT], { cwd: path.dirname(process.execPath), shell: false, windowsHide: true, encoding: 'utf8', timeout: 60000, env: { ...process.env, RZ_CMDS: JSON.stringify(commands) } });
	if (r.error || r.status !== 0) return { out, error: 'its parser run did not finish' };
	for (const line of String(r.stdout).split(/\r?\n/)) {
		const m = /^(\d+):(.*)$/.exec(line);
		if (m) out.set(Number(m[1]), clean(m[2], 80));
	}
	return { out };
}

// watch hands its argument to sh -c; flock does so only with -c (or --command), checked apart in shellWrapper.
const SHELL_WRAPPERS = new Set(['sh', 'bash', 'zsh', 'dash', 'ksh', 'cmd', 'powershell', 'pwsh', 'fish', 'csh', 'tcsh', 'ash', 'mksh', 'wsl', 'watch']);
const baseName = (word) => word.split(/[\\/]/).pop().toLowerCase().replace(/\.exe$/, '');
// The shell a command runs through, or '' : the first shell word after any NAME=value and env words with their options
// (-i, -u NAME, -C DIR, -S STRING, --, NAME=value), with the folder, the case and a .exe dropped.
function shellWrapper(command) {
	// One word is every quoted or bare piece that touches the next (s''h is sh), with its quotes dropped.
	const words = [...String(command).matchAll(/(?:"[^"]*"|'[^']*'|[^\s"'])+/g)].map((m) => m[0].replace(/"([^"]*)"|'([^']*)'/g, '$1$2'));
	let i = 0;
	while (i < words.length) {
		const w = words[i];
		if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(w)) { i++; continue; }
		if (baseName(w) === 'env') {
			i++;
			while (i < words.length) {
				const o = words[i];
				if (o === '--') { i++; break; }
				if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(o)) { i++; continue; }
				if (/^(-S|--split-string)$/.test(o)) return shellWrapper(words.slice(i + 1).join(' '));
				const joined = /^(?:-S|--split-string=)(.+)$/.exec(o);
				if (joined) return shellWrapper(joined[1]);
				if (/^(-u|-C|--unset|--chdir)$/.test(o)) { i += 2; continue; }
				if (o.startsWith('-')) { i++; continue; }
				break;
			}
			continue;
		}
		// A prefix command (nice, timeout, nohup, xargs, busybox) hands the rest to a shell, so a shell word anywhere counts.
		const names = words.slice(i).map(baseName);
		const shell = names.find((name) => SHELL_WRAPPERS.has(name));
		if (shell) return shell;
		const lock = names.indexOf('flock');
		if (lock >= 0 && words.slice(lock + 1).some((o) => /^(?:--command(?:=.*)?|-[A-Za-z]*c.*)$/.test(o))) return 'flock -c';
		// env anywhere behind a prefix still takes -S, so its words are read again from the env word on.
		const env = names.indexOf('env', 1);
		return env > 0 ? shellWrapper(words.slice(i + env).join(' ')) : '';
	}
	return '';
}

// The command strings of a parsed settings file: every "command" string at any depth, in file order.
function commandsOf(node, out = []) {
	if (Array.isArray(node)) for (const x of node) commandsOf(x, out);
	else if (node && typeof node === 'object') {
		for (const [k, v] of Object.entries(node)) {
			if (k === 'command' && typeof v === 'string') out.push(v);
			else commandsOf(v, out);
		}
	}
	return out;
}

// A hook that fails to start or answers badly blocks the call only on these events, and only with onFailure "block".
const GUARD_EVENTS = new Set(['PreToolUse', 'PreSkillShellCommand', 'ConfigChange']);
// A background hook on one of these can never stop what it judges.
const NO_ASYNC_EVENTS = new Set(['PreToolUse', 'PreSkillShellCommand', 'PermissionRequest', 'ConfigChange', 'UserPromptSubmit', 'UserPromptExpansion', 'Stop', 'SubagentStop']);
// The events whose plain exit-0 output Claude Code hands on; on every other one it goes to the debug log only.
const TEXT_EVENTS = new Set(['SessionStart', 'UserPromptSubmit', 'UserPromptExpansion', 'PreCompact', 'PostModelSwitch', 'WorktreeCreate']);
const PLAIN_OUTPUT = /\b(?:console\.log|process\.stdout\.write)\(\s*(?:'(?!\{)[^'\n]|"(?!\{)[^"\n]|`(?!\{|\$\{)[^`])/;
const BARE_MESSAGE = /JSON\.stringify\(\s*\{\s*systemMessage\b[^{}]*\}\s*\)/;

// The script a hook entry runs, when it sits under the root: its name and its source with whole-line comments dropped.
function wiredScript(root, settings, h) {
	const words = [String(h.command || ''), ...(Array.isArray(h.args) ? h.args.map(String) : [])].flatMap((w, k) => (k ? [w] : [...w.matchAll(/"([^"]*)"|'([^']*)'|(\S+)/g)].map((m) => m[1] ?? m[2] ?? m[3])));
	const word = words.find((w) => JS.test(w));
	if (!word) return null;
	const folder = path.dirname(settings);
	const project = path.basename(folder) === '.claude' ? path.dirname(folder) : folder;
	const file = path.resolve(project, word.replace(/\{\{PROJECT_DIR\}\}|\$\{CLAUDE_PROJECT_DIR\}|\$CLAUDE_PROJECT_DIR|%CLAUDE_PROJECT_DIR%/g, () => project));
	if (path.relative(root, file).startsWith('..') || path.isAbsolute(path.relative(root, file))) return null;
	try { return { name: path.basename(file), words, src: fs.readFileSync(file, 'utf8').replace(/^\s*\/\/.*$/gm, '') }; } catch { return null; }
}

// One settings file's hooks by event. `judged` is false for a file git does not list: the owner's own local hooks are
// not the tree's code, so only a background guard is named there.
function channelFaults(root, settings, doc, judged) {
	const found = [];
	const file = rel(root, settings);
	const hooks = doc && typeof doc === 'object' && doc.hooks && typeof doc.hooks === 'object' ? doc.hooks : {};
	for (const [event, groups] of Object.entries(hooks)) {
		for (const g of Array.isArray(groups) ? groups : []) {
			for (const h of g && Array.isArray(g.hooks) ? g.hooks : []) {
				if (!h || typeof h !== 'object') continue;
				const at = `${file}: ${clean(event, 40)} hook`;
				if (NO_ASYNC_EVENTS.has(event)) for (const key of ['async', 'asyncRewake']) if (h[key]) found.push(`${at} sets ${key} on a blocking event, so it can never block`);
				if (h.type === 'mcp_tool') {
					if (h.onFailure !== 'block') found.push(`${at} mcp_tool lacks onFailure: "block", so a failed call allows in silence`);
					if (typeof h.timeout !== 'number' || !Number.isFinite(h.timeout) || h.timeout <= 0 || h.timeout > 10) {
						found.push(`${at} mcp_tool timeout must be <= 10s (got ${clean(String(h.timeout), 20)})`);
					}
				}
				if (!judged) continue;
				if (GUARD_EVENTS.has(event) && h.type !== 'mcp_tool' && h.onFailure !== 'block') found.push(`${at} lacks onFailure: "block", so a hook that fails to run allows the call`);
				const script = wiredScript(root, settings, h);
				if (!script) continue;
				// The kit's own compact hook shows the owner a message on purpose; its other modes name their events.
				if (script.name === 'kit-hook.cjs' && event === 'PreCompact' && script.words.includes('pre-compact')) continue;
				const of = `${at} script ${clean(script.name, 40)}`;
				if ((event === 'Stop' || event === 'SubagentStop') && /\bprocess\.exit\(\s*1\s*\)|\bprocess\.exitCode\s*=\s*1\b/.test(script.src)) {
					found.push(`${of} uses exit 1 on ${clean(event, 40)} (use exit 2 + stderr to block)`);
				}
				const names = [...script.src.matchAll(/hookEventName\s*:\s*['"](\w+)['"]/g)].map((m) => m[1]);
				if (names.length && !names.includes(event)) found.push(`${of} names hookEventName ${clean(names[0], 40)}, so its answer is refused`);
				if (BARE_MESSAGE.test(script.src)) found.push(`${of} prints a bare systemMessage, which the model never reads`);
				if (!TEXT_EVENTS.has(event) && PLAIN_OUTPUT.test(script.src)) found.push(`${of} prints plain text at exit 0, which only the debug log keeps`);
			}
		}
	}
	return found;
}

function hookGate(root) {
	const found = [];
	// A project's own .claude/settings*.json is often gitignored (the local one) yet it still runs hooks, so it is read from
	// the folder whatever git lists.
	const named = (name) => /^settings.*\.json$/i.test(name);
	const own = [];
	try { for (const e of fs.readdirSync(path.join(root, '.claude'), { withFileTypes: true })) if (e.isFile() && named(e.name)) own.push(path.join(root, '.claude', e.name)); } catch { /* no .claude folder */ }
	const listed = new Set(walk(root, named));
	const files = [...new Set([...listed, ...own])].sort();
	for (const p of files) {
		const file = rel(root, p);
		let doc;
		try { doc = JSON.parse(fs.readFileSync(p, 'utf8')); } catch { found.push(`${file}: cannot be read as JSON`); continue; }
		found.push(...channelFaults(root, p, doc, listed.has(p)));
		const commands = commandsOf(doc);
		const open = [];
		commands.forEach((cmd, n) => {
			const tokens = shellTokens(cmd);
			const wrapper = shellWrapper(cmd);
			if (tokens.length) found.push(`${file}: hook command ${n + 1} holds the shell token ${tokens.map((t) => `"${t}"`).join(', ')}: ${clean(cmd, 60)}`);
			else if (wrapper) found.push(`${file}: hook command ${n + 1} runs through the shell ${wrapper}: ${clean(cmd, 60)}`);
			else open.push(n);
		});
		const ps = powershellFindings(open.map((n) => commands[n]));
		if (ps.error) found.push(`${file}: the hook commands were not read by PowerShell's parser (${ps.error})`);
		open.forEach((n, k) => { if (ps.out.has(k)) found.push(`${file}: hook command ${n + 1} fails PowerShell's parser (${ps.out.get(k)}): ${clean(commands[n], 60)}`); });
	}
	return found;
}

function twinGate(root) {
	const found = [];
	let groups = TWINS;
	let own = true;
	const manifest = path.join(root, '.kit', 'twin-manifest.json');
	if (fs.existsSync(manifest)) {
		own = false;
		try {
			groups = JSON.parse(fs.readFileSync(manifest, 'utf8')).groups;
			if (!Array.isArray(groups) || !groups.every((g) => g && typeof g.name === 'string' && Array.isArray(g.files) && g.files.every((f) => typeof f === 'string'))) throw new Error('shape');
		} catch { return { found: ['.kit/twin-manifest.json: cannot be read as { "groups": [ { "name", "files": [...] } ] }'], listed: [] }; }
	}
	const listed = groups.map((g) => new Set(g.files.map((f) => rel(root, path.resolve(root, f)))));
	for (const g of groups) {
		// The kit's own list asks only of a tree that holds the group: a root with none of its files is another project.
		if (own && !g.files.some((f) => fs.existsSync(path.join(root, f)))) continue;
		const sums = g.files.map((f) => {
			const abs = path.resolve(root, f);
			if (path.relative(root, abs).startsWith('..') || path.isAbsolute(path.relative(root, abs))) return { f, bad: 'is outside the root' };
			try { return { f, sum: crypto.createHash('sha256').update(fs.readFileSync(abs)).digest('hex') }; } catch (e) { return { f, bad: `cannot be read (${clean(e.code || e.message, 20)})` }; }
		});
		for (const s of sums.filter((x) => x.bad)) found.push(`twin group ${clean(g.name, 40)}: ${clean(s.f)} ${s.bad}`);
		const good = sums.filter((x) => x.sum);
		for (const s of good.filter((x) => x.sum !== good[0].sum)) found.push(`twin group ${clean(g.name, 40)}: ${clean(s.f)} differs from ${clean(good[0].f)}`);
	}
	return { found, listed };
}

// The only code files that may share a name without a twin group: each skill's own audit.mjs (one per skill folder, a
// different check each), the two test-value.mjs tools (the scripts/ gate and the older user/ tool, retired in Build 6), and
// the ci-fix hook and its tool (one stem, two programs: the hook fence and the fixer CLI).
const DUPLICATE_ALLOWED = [/^user\/skills\/[^/]+\/audit\.mjs$/, /^scripts\/test-value\.mjs$/, /^user\/kit-tools\/test-value\.mjs$/, /^user\/kit-hooks\/ci-fix\.cjs$/, /^user\/kit-tools\/ci-fix\.mjs$/];

// The tracked files under project/.agents/skills/ that are byte for byte their user/skills/ file: one source, written to
// both places, so the pair is one file here. A drifted copy is no mirror and is counted.
function skillMirrors(root) {
	const r = safeSpawn.gitRead(root, ['ls-files', '-z', '--cached', '--', 'user/skills', 'project/.agents/skills'], { encoding: 'utf8' });
	const tracked = new Set(r.status === 0 ? String(r.stdout).split('\0').filter(Boolean) : []);
	const same = (a, b) => { try { return fs.readFileSync(path.join(root, a)).equals(fs.readFileSync(path.join(root, b))); } catch { return false; } };
	return new Set([...tracked].filter((f) => {
		const source = f.replace(/^project\/\.agents\/skills\//, 'user/skills/');
		return source !== f && tracked.has(source) && same(f, source);
	}));
}

// A code file name that appears more than once across user/, project/ and scripts/ is a copy that no twin group watches,
// so it can drift unseen. `groups` is one Set of root-relative files per twin group.
function duplicateGate(root, groups) {
	const byName = new Map();
	const mirrors = skillMirrors(root);
	for (const p of walk(root, (name) => JS.test(name))) {
		const file = rel(root, p);
		if (!/^(user|project|scripts)\//.test(file) || mirrors.has(file)) continue;
		// One name per case-folded stem: Helper.cjs and helper.mjs are the same module name to a reader and a case-blind disk.
		const name = file.split('/').pop().toLowerCase().replace(/\.(mjs|cjs|js)$/, '');
		byName.set(name, [...(byName.get(name) || []), file]);
	}
	const found = [];
	for (const [, files] of [...byName].sort()) {
		const name = files[0].split('/').pop();
		const open = files.filter((f) => !DUPLICATE_ALLOWED.some((re) => re.test(f)));
		// The copies are watched only when one group lists every one of them: two groups of two leave the pairs free to drift.
		const covered = groups.some((g) => open.every((f) => g.has(f)));
		if (files.length > 1 && open.length && !covered) found.push(`duplicate basename ${clean(name, 60)}: ${files.map((f) => clean(f)).join(', ')} (no twin group lists it)`);
	}
	return found;
}

/** Every gate over the tree under root, none stopping the others: the finding lines, sorted. */
export function runAllChecks(root) {
	const base = path.resolve(root);
	const twins = twinGate(base);
	return [...jsGate(base), ...hookGate(base), ...twins.found, ...duplicateGate(base, twins.listed)].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
}

// The count line of a state.mjs list: its last non-empty line, as the list prints it.
function openCount(stateFile, dir) {
	const r = spawnSync(process.execPath, [stateFile, 'list'], { cwd: dir, shell: false, windowsHide: true, encoding: 'utf8', timeout: 60000 });
	return String(r.stdout || r.stderr || '').split('\n').map((l) => l.trim()).filter(Boolean).pop() || 'no list output';
}

// The only keys a day-0 plan row may carry: close rows give the id and the note text, fold rows the id and the target.
const PLAN_KEYS = { close: ['id', 'reason'], fold: ['id', 'into'] };

function day0(args) {
	const at = (flag) => { const i = args.indexOf(flag); return i >= 0 ? args[i + 1] : undefined; };
	const list = at('--list');
	const planFile = at('--plan');
	if (!list || !planFile) { console.error('usage: node scripts/round-zero.mjs --day0 --list <_List.jsonl> --plan <plan.json> [--apply]'); return 2; }
	const dir = path.dirname(path.resolve(list));
	const state = path.join(dir, '.claude', 'state.mjs');
	let plan;
	try { plan = JSON.parse(fs.readFileSync(planFile, 'utf8')); } catch { console.error(`round-zero: ${clean(planFile)} cannot be read as JSON`); return 2; }
	const close = Array.isArray(plan.close) ? plan.close : [];
	const fold = Array.isArray(plan.fold) ? plan.fold : [];
	const bad = [...close.filter((r) => !r || typeof r.id !== 'string' || typeof r.reason !== 'string'), ...fold.filter((r) => !r || typeof r.id !== 'string' || typeof r.into !== 'string')];
	if (!fs.existsSync(state) || bad.length) { console.error(`round-zero: ${fs.existsSync(state) ? 'a plan row lacks its id, reason or into' : `${clean(state)} is not there`}`); return 2; }
	// A plan row names what to close and why; any other key (a severity, a status) would grade or reopen the row, so the
	// whole plan is refused, with the keys named, before one command runs.
	const stray = [];
	for (const [kind, entries, allowed] of [['close', close, PLAN_KEYS.close], ['fold', fold, PLAN_KEYS.fold]]) {
		for (const r of entries) for (const k of Object.keys(r)) if (!allowed.includes(k)) stray.push(`${kind} ${clean(r.id, 40)} sets ${clean(k, 40)}`);
	}
	if (stray.length) { console.error(`round-zero: the plan sets a key beyond the close tag and the note, nothing written: ${stray.join('; ')}`); return 1; }
	// Each row is two state.mjs commands: its tag first (it may refuse a row that needs proof, and says so), then its note,
	// written only once the tag held and added after the row's old note, never over it.
	const rows = [...close.map((r) => ({ id: r.id, text: r.reason })), ...fold.map((r) => ({ id: r.id, text: `folded into ${r.into}` }))];
	const oldNote = (id) => {
		try {
			for (const line of fs.readFileSync(path.resolve(list), 'utf8').split('\n')) {
				try { const row = JSON.parse(line); if (row && row.id === id) return typeof row.note === 'string' ? row.note.trim() : ''; } catch { /* not a row line */ }
			}
		} catch { /* no list to read */ }
		return '';
	};
	const show = (c) => c.map((x) => clean(x, 60)).join(' ');
	const run = (c) => {
		const r = spawnSync(process.execPath, [state, ...c], { cwd: dir, shell: false, windowsHide: true, encoding: 'utf8', timeout: 60000 });
		console.log(`${r.status === 0 ? 'done' : 'refused'}: ${show(c)}${r.status === 0 ? '' : ` -> ${clean(String(r.stdout || r.stderr).trim().split('\n')[0], 120)}`}`);
		return r.status === 0;
	};
	const apply = args.includes('--apply');
	console.log(`open before: ${openCount(state, dir)}`);
	let refused = 0;
	for (const row of rows) {
		const tag = ['item', 'set', row.id, 'tag', 'closed'];
		if (!apply) {
			console.log(`would run: node .claude/state.mjs ${show(tag)}`);
			console.log(`would run: node .claude/state.mjs ${show(['item', 'set', row.id, 'note', row.text])} (after the old note)`);
			continue;
		}
		if (!run(tag)) { refused++; continue; }
		const before = oldNote(row.id);
		if (!run(['item', 'set', row.id, 'note', before ? `${before} | ${row.text}` : row.text])) refused++;
	}
	if (apply) console.log(`open after: ${openCount(state, dir)}`);
	return refused ? 1 : 0;
}

function main(argv) {
	const args = argv.slice(2);
	if (args.includes('--day0')) return day0(args);
	const known = ['--root'];
	const bad = args.filter((a, i) => !known.includes(a) && args[i - 1] !== '--root');
	const at = args.indexOf('--root');
	if (bad.length || (at >= 0 && !args[at + 1])) { console.error('usage: node scripts/round-zero.mjs [--root <dir>]'); return 2; }
	const root = path.resolve(at >= 0 ? args[at + 1] : path.join(path.dirname(fileURLToPath(import.meta.url)), '..'));
	if (!fs.existsSync(root)) { console.error(`round-zero: ${clean(root)} is not there`); return 2; }
	const found = runAllChecks(root);
	for (const f of found) console.log(f);
	console.log(found.length ? `round-zero: ${found.length} finding(s)` : 'round-zero: clean');
	return found.length ? 1 : 0;
}

if (isMain(import.meta.url, process.argv[1])) process.exitCode = main(process.argv);
