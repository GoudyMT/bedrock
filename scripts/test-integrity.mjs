#!/usr/bin/env node
// The test integrity check (K367, rule:test-integrity): CI's judge of every commit a PR carries, in place of the pre-push
// hold. Each commit in the range is read against its own parent, so a test the base lacks (the red commit's own) is held
// as soon as a later commit weakens it.
//   node scripts/test-integrity.mjs <base-sha> [--retests <file>]
// Run in the head checkout. Exit 0: pass. Exit 1: a finding. Exit 2: it could not run (no base, an unreadable base, a
// shallow clone, no git), said on stderr.
// A commit that touches a test path must only add: a new test file, or lines inside a test( block its parent lacks (and
// blank or // comment lines). A changed or deleted line, a deleted or renamed file, a changed binary file, or an added
// line in an old test is a finding. A commit whose subject starts with retest: is exempt for test paths only, must touch
// nothing else, and is listed (--retests as JSON [{sha, subject, files}], and one "retest: <short sha> <subject>" line
// in GITHUB_STEP_SUMMARY) for the owner's merge yes.
// With --retests, each retest: commit, and the branch as a whole over the paths they name, may rewrite a test but not
// weaken it: a lost or softer assertion, fewer table rows, an early return, a swallowed failure, a skip, or a test that
// is gone and not moved word for word is a WEAKENED_ASSERTION finding.
// Security: git is found by walking PATH for an absolute folder (never the project folder), each run starts from node's
// own folder, replace objects and every GIT_* variable are off, and a merge is read by its combined diff (--cc).
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { isMainModule } from './script-util-core.mjs';

const TEST_DIRS = new Set(['test', 'tests', '__tests__', 'spec']);
// A test path as the pre-push scan and unit-lock count it: case-insensitive.
const isTest = (rel) => {
	const parts = rel.toLowerCase().split('/');
	return parts.slice(0, -1).some((d) => TEST_DIRS.has(d)) || /\.(test|spec)\./.test(parts[parts.length - 1]);
};
const RETEST = /^retest(\([^)]*\))?!?:/;
// A test runner's config picks which files and cases run, as the CI wiring does.
const RUNNER_CONFIG = /(^|\/)(?:(?:vite|vitest|jest|playwright|karma|ava|cypress|wtr)\.(?:config|workspace)(?:\.[\w-]+)?\.(?:[cm]?[jt]sx?|json)|\.mocharc(?:\.\w+)?)$/i;
const isRunner = (f) => f === 'scripts/test-run.mjs' || f.startsWith('.github/workflows/') || RUNNER_CONFIG.test(f);
// Control characters out of anything printed; in a step-summary line, a subject sits in a code span with backticks,
// angle brackets and ampersands taken out, so no HTML comment or tag can hide the lines after it.
const clean = (s) => String(s).replace(/[\u0000-\u001f\u007f]/g, '');
const span = (s) => `\`${clean(s).replace(/[`<>&]/g, '')}\``;
const label = (r) => `${r.kind}: ${r.sha.slice(0, SHORT)} ${span(r.subject)}`;
const SHORT = 7;
const EMPTY_TREE = '4b825dc642cb6eb9a060e54bf8d69288fbee4904';
const HUNK_FASTPATH_MIN_BYTES = 65536;
const WEAK_REMEDY = 'A retest: commit may rewrite a test, not weaken it: put the check back, or move the test word for word.';
const REMEDY = 'If the change is meant: reword the commit to retest: (a retest: commit holds test files only), then force-push the feature branch after the owner\'s yes. CI lists every retest: commit for the owner\'s merge yes.';

class CannotRun extends Error {}

// R2-F1: spawn-check's mask blanks a template from one backtick to the next, so a ${...} expression (and a template
// nested in one) reads as text: an assert in a nested template counted, and a process.exit inside ${...} hid. This
// mask blanks template text only and keeps each ${...} as code, nested templates included.
function maskJs(src) {
	const out = src.split('');
	const blank = (from, to) => { for (let k = from; k < to; k++) if (out[k] !== '\n') out[k] = ' '; };
	const n = src.length;
	const open = [];
	let i = 0;
	let last = '';
	const regexAllowed = () => !last || /[(,=:[!&|?{};+\-*%<>~^]/.test(last) || /^(return|typeof|case|do|else|in|of|new|delete|void|throw|yield|await)$/.test(last);
	// Template text from j to its closing backtick or its next ${, blanked; returns where code resumes.
	const text = (j) => {
		const from = j;
		while (j < n && src[j] !== '`') {
			if (src[j] === '\\') { j += 2; continue; }
			if (src[j] === '$' && src[j + 1] === '{') { blank(from, j); open.push(0); last = '{'; return j + 2; }
			j++;
		}
		blank(from, Math.min(j, n));
		last = 'str';
		return j + 1;
	};
	while (i < n) {
		const c = src[i];
		const d = src[i + 1];
		if (c === '/' && d === '/') { const e = src.indexOf('\n', i); const end = e < 0 ? n : e; blank(i, end); i = end; continue; }
		if (c === '/' && d === '*') { const e = src.indexOf('*/', i + 2); const end = e < 0 ? n : e + 2; blank(i, end); i = end; continue; }
		if (c === '`') { i = text(i + 1); continue; }
		if (c === '"' || c === "'") {
			let j = i + 1;
			while (j < n && src[j] !== c && src[j] !== '\n') { if (src[j] === '\\') j++; j++; }
			blank(i + 1, Math.min(j, n));
			i = j + 1;
			last = 'str';
			continue;
		}
		if (c === '{' && open.length) open[open.length - 1]++;
		if (c === '}' && open.length) {
			if (open[open.length - 1] === 0) { open.pop(); i = text(i + 1); continue; }
			open[open.length - 1]--;
		}
		if (c === '/' && regexAllowed()) {
			let j = i + 1;
			let cls = false;
			while (j < n && src[j] !== '\n') {
				if (src[j] === '\\') { j += 2; continue; }
				if (src[j] === '[') cls = true;
				else if (src[j] === ']') cls = false;
				else if (src[j] === '/' && !cls) break;
				j++;
			}
			blank(i + 1, Math.min(j, n));
			i = j + 1;
			while (i < n && /[a-z]/i.test(src[i])) i++;
			last = 're';
			continue;
		}
		if (/\s/.test(c)) { i++; continue; }
		if (/[\w$]/.test(c)) {
			let j = i;
			while (j < n && /[\w$]/.test(src[j])) j++;
			last = src.slice(i, j);
			i = j;
			continue;
		}
		last = c;
		i++;
	}
	return out.join('');
}

function findGit() {
	const here = path.resolve(process.cwd());
	const names = process.platform === 'win32' ? ['git.exe'] : ['git'];
	for (const dir of String(process.env.PATH || process.env.Path || '').split(path.delimiter)) {
		if (!dir || !path.isAbsolute(dir)) continue;
		const abs = path.resolve(dir);
		if (abs === here || abs.startsWith(here + path.sep)) continue;
		for (const n of names) {
			const f = path.join(abs, n);
			try { if (fs.statSync(f).isFile()) return f; } catch { /* not here */ }
		}
	}
	return null;
}

const ENV = {};
// GIT_INDEX_FILE stays: git commit -a and git commit -- <path> stage into a temporary index, and the staged check must read that one.
for (const [k, v] of Object.entries(process.env)) if (!/^GIT_/i.test(k) || /^GIT_INDEX_FILE$/i.test(k)) ENV[k] = v;
Object.assign(ENV, { GIT_NO_REPLACE_OBJECTS: '1', GIT_OPTIONAL_LOCKS: '0', GIT_ATTR_SOURCE: EMPTY_TREE, NoDefaultCurrentDirectoryInExePath: '1' });
const NO_PROGRAMS = ['-c', 'core.fsmonitor=false', '-c', 'core.attributesFile=', '-c', 'core.quotePath=false', '-c', 'protocol.allow=never'];
let GIT = null;
const WORK = process.cwd();
// git on the head checkout: the folder is named with -C, the process starts in node's own folder.
function gitRaw(args, input) {
	return spawnSync(GIT, ['-C', WORK, ...NO_PROGRAMS, ...args], { cwd: path.dirname(process.execPath), env: ENV, encoding: 'utf8', maxBuffer: 1 << 30, windowsHide: true, timeout: 120000, input });
}
function git(args) {
	const r = gitRaw(args);
	if (r.error || r.status !== 0) throw new CannotRun(`git ${args[0]} failed: ${String((r.stderr || (r.error && r.error.message) || '')).trim().split('\n')[0]}`);
	return r.stdout;
}

// A slash starts a regex literal after an operator, an opening bracket, a comma or a keyword such as return, not after a
// value. regexEnd is the index of the closing slash on the same line, or -1 when the literal does not close there.
const REGEX_BEFORE = /(^|[(,=:[!&|?{};+*%<>~^\-]|\b(return|typeof|case|do|else|in|of|void|throw|yield|await|delete|new|instanceof))\s*$/;
function regexStart(before) { return REGEX_BEFORE.test(before); }
function regexEnd(l, k) {
	let cls = false;
	for (let m = k + 1; m < l.length; m++) {
		const c = l[m];
		if (c === "\\") { m++; continue; }
		if (cls) { if (c === "]") cls = false; continue; }
		if (c === "[") cls = true;
		else if (c === "/") return m;
	}
	return -1;
}
// The text from one {line, col} to another (to exclusive), lines joined with a newline.
function textBetween(lines, from, to) {
	if (from[0] === to[0]) return lines[from[0]].slice(from[1], to[1]);
	let out = lines[from[0]].slice(from[1]);
	for (let j = from[0] + 1; j < to[0]; j++) out += `\n${lines[j]}`;
	return `${out}\n${lines[to[0]].slice(0, to[1])}`;
}
// Where a test( call that opens at line i of a file closes: {line, col} of its closing bracket, the top-level commas
// {line, col} between its arguments, or null when it never closes, or when anything but a semicolon or a comment follows
// the close on that line. Strings, template literals (with their ${} parts), comments and regex literals are read, so
// one that opens in this call cannot carry the close into later lines.
function closeOf(lines, i) {
	let depth = 0;
	let mode = "n";
	const tmpl = [];
	const commas = [];
	for (let j = i; j < lines.length; j++) {
		const l = lines[j];
		for (let k = 0; k < l.length; k++) {
			const ch = l[k];
			const nx = l[k + 1];
			if (mode === "b") { if (ch === "*" && nx === "/") { mode = "n"; k++; } continue; }
			if (mode === "t") {
				if (ch === "\\") k++;
				else if (ch === "`") mode = "n";
				else if (ch === "$" && nx === "{") { tmpl.push(depth); depth++; mode = "n"; k++; }
				continue;
			}
			if (ch === "/" && nx === "/") break;
			if (ch === "/" && nx === "*") { mode = "b"; k++; continue; }
			if (ch === "\"" || ch === "'") {
				for (k++; k < l.length && l[k] !== ch; k++) if (l[k] === "\\") k++;
				continue;
			}
			if (ch === "`") { mode = "t"; continue; }
			if (ch === "/" && regexStart(l.slice(0, k)) && regexEnd(l, k) > k) { k = regexEnd(l, k); continue; }
			if (ch === "(" || ch === "{" || ch === "[") depth++;
			else if (ch === ",") { if (depth === 1) commas.push({ line: j, col: k }); }
			else if (ch === ")" || ch === "}" || ch === "]") {
				if (ch === "}" && tmpl.length && depth - 1 === tmpl[tmpl.length - 1]) { tmpl.pop(); depth--; mode = "t"; continue; }
				depth--;
				if (depth < 0) return null;
				if (depth === 0) return /^\s*;?\s*(\/\/.*)?$/.test(l.slice(k + 1)) ? { line: j, col: k, commas } : null;
			}
		}
	}
	return null;
}
// The test( blocks of a file as line indexes: a call that opens in column 0 (with the // comment lines right above it),
// closed by closeOf. A call that is not complete on its own lines is no block.
function blocks(lines) {
	const out = [];
	for (let i = 0; i < lines.length; i++) {
		if (!/^test\(/.test(lines[i])) continue;
		const close = closeOf(lines, i);
		if (!close) continue;
		let start = i;
		while (start > 0 && /^\/\//.test(lines[start - 1])) start--;
		out.push({ start, at: i, end: close.line, header: lines[i].trim(), close: close.col, commas: close.commas });
	}
	return out;
}
// The tree entry of the path p at rev, as ls-tree prints it: '' when the path is absent. The path is read from the top of
// the repository and literally, so a name with ':' or a folder run from a subfolder is read like any other. Any failure of
// the lookup is no answer: the check cannot run (exit 2), and a failed read is never taken for an absent file.
function entry(rev, p) {
	const r = gitRaw(['ls-tree', '-z', '--full-tree', rev, '--', `:(top,literal)${p}`]);
	if (r.status !== 0) throw new CannotRun(`cannot read ${p} at ${rev.slice(0, SHORT)}: ${String(r.stderr || '').trim().split('\n')[0]}`);
	return r.stdout;
}
const holds = (rev, p) => entry(rev, p) !== '';
const text = (rev, p) => {
	const m = /^\d+ blob ([0-9a-f]+)\t/.exec(entry(rev, p));
	if (!m) return '';
	const r = gitRaw(['cat-file', 'blob', m[1]]);
	if (r.status !== 0) throw new CannotRun(`cannot read the blob of ${p} at ${rev.slice(0, SHORT)}`);
	return r.stdout;
};

// A fresh block's arguments are read as a whole: a string literal name, then an optional flat object literal, then a
// function literal. Anything else (a comma expression, a call, a bare name) runs code at load time, so it is no block.
const STR_LIT = /^(?:'(?:[^'\\\n]|\\.)*'|"(?:[^"\\\n]|\\.)*"|`(?:[^`\\$\n]|\\.|\$(?!\{))*`)$/;
const OBJ_LIT = /^\{[^{}]*\}$/;
const RUNS = /[\w$\]).]\s*\(|(?<![=!<>])=(?![=>])|\+\+|--|=>|`|\.\.\.|\b(?:await|new|yield|delete)\b/;
const inertOptions = (o) => OBJ_LIT.test(o) && !RUNS.test(o.replace(/'(?:[^'\\\n]|\\.)*'|"(?:[^"\\\n]|\\.)*"/g, '0'));
const FN_LIT = /^(?:async\s+)?(?:function\b|(?:\([^()]*\)|[A-Za-z_$][\w$]*)\s*=>)/;
function freshShape(lines, b) {
	const from = [[b.at, 5], ...b.commas.map((c) => [c.line, c.col + 1])];
	const to = [...b.commas.map((c) => [c.line, c.col]), [b.end, b.close]];
	const args = to.map((t, n) => textBetween(lines, from[n], t).trim());
	if (args.length === 2) return STR_LIT.test(args[0]) && FN_LIT.test(args[1]);
	if (args.length === 3) return STR_LIT.test(args[0]) && inertOptions(args[1]) && FN_LIT.test(args[2]);
	return false;
}

// U1: a test that proves nothing. The block's code is read with comments, strings and regex literals blanked (so a word in
// a comment or a message is no assertion), and its assertion calls are read with their arguments cut at the top level.
const ASSERT_CALL = /(?<![\w$.])assert(?:\.(\w+))?\s*\(/g;
const EQUAL_FAMILY = /^(equal|strictEqual|deepEqual|deepStrictEqual|notEqual|notStrictEqual|notDeepEqual|notDeepStrictEqual|match|doesNotMatch)$/;
const LITERAL = /^(?:true|false|null|undefined|NaN|-?\d[\d_.]*n?|'(?:[^'\\]|\\.)*'|"(?:[^"\\]|\\.)*"|`[^`$]*`)$/;
const MOCK_MAKER = /\b(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*(?:\w+\.)?(?:mock\.(?:fn|method|getter|setter)|jest\.(?:fn|spyOn)|sinon\.(?:stub|spy|fake))\s*\(/g;
const ANY_ASSERT = /(?<![\w$.])(?:assert|expect|should|fail)\b|\b\w*(?:[Aa]ssert|[Ee]xpect|[Cc]heck|[Vv]erify|[Mm]ust|[Ee]nsure)\w*\s*\(|\bthrow\b|\.(?:rejects|throws|plan|assert)\b/;
// The top-level arguments of the call whose "(" is at open in code text, cut with the same brackets the masked text shows.
function argsAt(code, masked, open) {
	const out = [];
	let depth = 0;
	let from = open + 1;
	for (let k = open; k < masked.length; k++) {
		const ch = masked[k];
		if (ch === '(' || ch === '[' || ch === '{') depth++;
		else if (ch === ')' || ch === ']' || ch === '}') {
			depth--;
			if (depth === 0) { const last = code.slice(from, k).trim(); if (last) out.push(last); return out; }
		} else if (ch === ',' && depth === 1) { out.push(code.slice(from, k).trim()); from = k + 1; }
	}
	return out;
}
// A test that ends the process, or rewrites assert or process, reports green whatever the code does.
const ENDS = /(?<![\w$.])process\s*\.\s*(?:exit|abort|reallyExit)\s*\(/g;
const REDEFINES = /(?<![\w$.])assert(?:\s*\.\s*\w+)?\s*=(?![=>])(?!\s*(?:require|await\s+import)\b)|(?<![\w$.])process(?:\s*\.\s*(?:exit|abort|reallyExit|emit))?\s*=(?![=>])|Object\s*\.\s*(?:assign|defineProperty|defineProperties)\s*\(\s*(?:assert|process)\s*[,)]|mock\s*\.\s*method\s*\(\s*assert\b/g;

// Option A P2 (V273 U4): tautology, dead-branch/short-circuit, env-wrap, and >64 KiB hunk fast-path detectors.
const JS_ASSERT_CALL_RE = /\b(?:assert(?:\.\w+)?|expect\s*\([^)]*\)\s*\.\w+)\s*\(/;
const TOP_LEVEL_BLOCK_START_RE = /^(?:(?:export\s+)?(?:async\s+)?function\b|(?:test|it|describe|suite)(?:\.\w+)*\s*\(|(?:const|let|var)\s+assert\w*\s*=)/;
const TOP_LEVEL_BLOCK_END_RE = /^\s*\}\s*\)\s*;?\s*$|^\}\s*$/;

function findMatchingDelim(masked, openIdx, openCh, closeCh) {
	let depth = 0;
	for (let i = openIdx; i < masked.length; i++) {
		if (masked[i] === openCh) depth += 1;
		else if (masked[i] === closeCh) {
			depth -= 1;
			if (depth === 0) return i;
		}
	}
	return -1;
}

function splitTopLevelArgs(src, masked, innerStart, innerEnd) {
	const args = [];
	let p = 0;
	let b = 0;
	let c = 0;
	let segStart = innerStart;
	for (let i = innerStart; i < innerEnd; i++) {
		const ch = masked[i];
		if (ch === '(') p++;
		else if (ch === ')') p--;
		else if (ch === '[') b++;
		else if (ch === ']') b--;
		else if (ch === '{') c++;
		else if (ch === '}') c--;
		else if (ch === ',' && p === 0 && b === 0 && c === 0) {
			args.push(src.slice(segStart, i).trim());
			segStart = i + 1;
		}
	}
	const tail = src.slice(segStart, innerEnd).trim();
	if (tail) args.push(tail);
	return args;
}

function normExpr(expr) {
	let s = String(expr || '').trim().replace(/\s+/g, ' ');
	while (s.startsWith('(') && s.endsWith(')')) {
		let depth = 0;
		let q = '';
		let wrapsWhole = true;
		for (let i = 0; i < s.length; i++) {
			const ch = s[i];
			if (q) {
				if (ch === '\\') { i += 1; continue; }
				if (ch === q) q = '';
				continue;
			}
			if (ch === '"' || ch === "'" || ch === '`') { q = ch; continue; }
			if (ch === '(') depth += 1;
			else if (ch === ')') {
				depth -= 1;
				if (depth === 0 && i < s.length - 1) { wrapsWhole = false; break; }
			}
		}
		if (!wrapsWhole || depth !== 0) break;
		const inner = s.slice(1, -1).trim();
		if (!inner) break;
		s = inner;
	}
	return s;
}

function splitTopLevelLogical(expr, op) {
	const parts = [];
	let p = 0;
	let b = 0;
	let c = 0;
	let q = '';
	let segStart = 0;
	for (let i = 0; i < expr.length; i++) {
		const ch = expr[i];
		if (q) {
			if (ch === '\\') { i += 1; continue; }
			if (ch === q) q = '';
			continue;
		}
		if (ch === '"' || ch === "'" || ch === '`') { q = ch; continue; }
		if (ch === '(') p++;
		else if (ch === ')') p--;
		else if (ch === '[') b++;
		else if (ch === ']') b--;
		else if (ch === '{') c++;
		else if (ch === '}') c--;
		else if (p === 0 && b === 0 && c === 0 && expr.slice(i, i + op.length) === op) {
			parts.push(expr.slice(segStart, i).trim());
			i += op.length - 1;
			segStart = i + 1;
		}
	}
	if (parts.length === 0) return null;
	parts.push(expr.slice(segStart).trim());
	return parts;
}

function parseConstLiteral(expr) {
	const s = normExpr(expr);
	if (s === 'true') return { ok: true, val: true };
	if (s === 'false') return { ok: true, val: false };
	if (s === 'null') return { ok: true, val: null };
	if (s === 'undefined') return { ok: true, val: undefined };
	if (/^-?\d+(?:\.\d+)?$/.test(s)) return { ok: true, val: Number(s) };
	if (/^'[^']*'$/.test(s) || /^"[^"]*"$/.test(s) || /^`[^`$]*`$/.test(s)) return { ok: true, val: s.slice(1, -1) };
	return { ok: false };
}

function evalConstBinOp(s) {
	const bin = /^(.+?)\s*(===|==|!==|!=|<=|>=|<|>)\s*(.+)$/.exec(s);
	if (!bin) return { ok: false };
	const l = parseConstLiteral(bin[1]);
	const r = parseConstLiteral(bin[3]);
	if (!l.ok || !r.ok) return { ok: false };
	switch (bin[2]) {
		case '===': return { ok: true, val: l.val === r.val };
		case '==': return { ok: true, val: l.val == r.val };
		case '!==': return { ok: true, val: l.val !== r.val };
		case '!=': return { ok: true, val: l.val != r.val };
		case '<': return { ok: true, val: l.val < r.val };
		case '<=': return { ok: true, val: l.val <= r.val };
		case '>': return { ok: true, val: l.val > r.val };
		case '>=': return { ok: true, val: l.val >= r.val };
		default: return { ok: false };
	}
}

function isConstantTruthyExpr(expr, falsyIdents = new Set(), depth = 0) {
	if (depth > 8) return false;
	const s = normExpr(expr);
	if (!s) return false;
	const orParts = splitTopLevelLogical(s, '||');
	if (orParts) return orParts.some((part) => isConstantTruthyExpr(part, falsyIdents, depth + 1));
	const andParts = splitTopLevelLogical(s, '&&');
	if (andParts) return andParts.every((part) => isConstantTruthyExpr(part, falsyIdents, depth + 1));
	if (s.startsWith('!') && !s.startsWith('!=')) return isConstantFalsyExpr(s.slice(1), falsyIdents, depth + 1);
	if (s === '[]' || s === '{}') return true;
	const lit = parseConstLiteral(s);
	if (lit.ok) return Boolean(lit.val);
	const cmp = evalConstBinOp(s);
	if (cmp.ok) return Boolean(cmp.val);
	return false;
}

function isConstantFalsyExpr(expr, falsyIdents = new Set(), depth = 0) {
	if (depth > 8) return false;
	const s = normExpr(expr);
	if (!s) return false;
	if (s === 'NaN') return true;
	if (falsyIdents.has(s)) return true;
	const orParts = splitTopLevelLogical(s, '||');
	if (orParts) return orParts.every((part) => isConstantFalsyExpr(part, falsyIdents, depth + 1));
	const andParts = splitTopLevelLogical(s, '&&');
	if (andParts) return andParts.some((part) => isConstantFalsyExpr(part, falsyIdents, depth + 1));
	if (s.startsWith('!') && !s.startsWith('!=')) return isConstantTruthyExpr(s.slice(1), falsyIdents, depth + 1);
	const lit = parseConstLiteral(s);
	if (lit.ok) return !lit.val;
	const cmp = evalConstBinOp(s);
	if (cmp.ok) return !cmp.val;
	return false;
}

function isTruthyLiteral(expr) {
	const s = normExpr(expr);
	if (s === '[]' || s === '{}') return true;
	const lit = parseConstLiteral(s);
	return lit.ok && Boolean(lit.val);
}

function isTautologyPair(a, b, { allowComputedSelf = false } = {}) {
	const na = normExpr(a);
	const nb = normExpr(b);
	if (!na || na !== nb) return false;
	if (!allowComputedSelf) return true;
	return parseConstLiteral(na).ok || /^[A-Za-z_$][\w$.]*$/.test(na);
}

function countJsTautologies(src, masked = maskJs(String(src || '')), opts = {}) {
	let count = 0;
	const eqRe = /(?<![\w$.])assert\.(?:strictEqual|equal|deepStrictEqual|deepEqual)\s*\(/g;
	let m;
	while ((m = eqRe.exec(masked)) !== null) {
		const open = m.index + m[0].length - 1;
		const close = findMatchingDelim(masked, open, '(', ')');
		if (close < 0) continue;
		const args = splitTopLevelArgs(src, masked, open + 1, close);
		if (args.length >= 2 && isTautologyPair(args[0], args[1], opts)) count += 1;
	}
	const okRe = /(?<![\w$.])assert(?:\.ok)?\s*\(/g;
	while ((m = okRe.exec(masked)) !== null) {
		const open = m.index + m[0].length - 1;
		const close = findMatchingDelim(masked, open, '(', ')');
		if (close < 0) continue;
		const args = splitTopLevelArgs(src, masked, open + 1, close);
		if (args.length >= 1 && (isTruthyLiteral(args[0]) || isConstantTruthyExpr(args[0]))) count += 1;
	}
	const expRe = /(?<![\w$.])expect\s*\(/g;
	while ((m = expRe.exec(masked)) !== null) {
		const open = m.index + m[0].length - 1;
		const close = findMatchingDelim(masked, open, '(', ')');
		if (close < 0) continue;
		const actual = normExpr(src.slice(open + 1, close));
		const tail = masked.slice(close + 1);
		const matcher = /^\s*\.\s*(toBe|toEqual|toStrictEqual|toBeTruthy|toBeDefined)\s*\(/.exec(tail);
		if (!matcher) continue;
		const mOpen = close + 1 + matcher[0].length - 1;
		const mClose = findMatchingDelim(masked, mOpen, '(', ')');
		if (mClose < 0) continue;
		if (matcher[1] === 'toBeTruthy' || matcher[1] === 'toBeDefined') {
			if (isTruthyLiteral(actual) || isConstantTruthyExpr(actual)) count += 1;
		} else {
			const expected = normExpr(src.slice(mOpen + 1, mClose));
			if (isTautologyPair(actual, expected, opts)) count += 1;
		}
	}
	return count;
}

function analyzeJsControlFlow(src, masked = maskJs(String(src || ''))) {
	let deadBranches = 0;
	let envWrappedAsserts = 0;
	const falsyIdents = new Set();
	const declRe = /\b(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*([^;\n]+)/g;
	let dm;
	while ((dm = declRe.exec(masked)) !== null) {
		const name = dm[1];
		const eqPos = masked.indexOf('=', dm.index);
		const lineEnd = src.indexOf('\n', eqPos);
		const rawRhs = src.slice(eqPos + 1, lineEnd < 0 ? src.length : lineEnd).split(';')[0].trim();
		if (isConstantFalsyExpr(rawRhs)) {
			const restAfter = masked.slice(dm.index + dm[0].length);
			if (!new RegExp(`\\b${name}\\s*=(?!=)`).test(restAfter)) falsyIdents.add(name);
		}
	}
	const ifRe = /\bif\s*\(/g;
	let m;
	while ((m = ifRe.exec(masked)) !== null) {
		const open = m.index + m[0].length - 1;
		const close = findMatchingDelim(masked, open, '(', ')');
		if (close < 0) continue;
		const rawCond = src.slice(open + 1, close).trim();
		const maskedCond = masked.slice(open + 1, close);
		const afterParen = close + 1;
		const rest = masked.slice(afterParen);
		const openBrace = /^\s*\{/.exec(rest);
		let bodyMasked;
		if (openBrace) {
			const bOpen = afterParen + openBrace[0].length - 1;
			const bClose = findMatchingDelim(masked, bOpen, '{', '}');
			bodyMasked = bClose >= 0 ? masked.slice(bOpen, bClose + 1) : rest;
		} else {
			bodyMasked = (rest.split(/[;\n]/)[0] || '');
		}
		if (!JS_ASSERT_CALL_RE.test(bodyMasked)) continue;
		if (isConstantFalsyExpr(rawCond, falsyIdents)) deadBranches += 1;
		else if (/\bprocess\.env\b/.test(maskedCond)) envWrappedAsserts += 1;
	}
	const scRe = /(?:^|[;{\n,])\s*([^;\n{}]+?)\s*&&\s*(?:assert(?:\.\w+)?|expect\s*\()/gm;
	while ((m = scRe.exec(masked)) !== null) {
		const rawSeg = src.slice(m.index, m.index + m[0].length);
		const lhsIdx = rawSeg.lastIndexOf('&&');
		if (lhsIdx < 0) continue;
		const rawLhs = rawSeg.slice(0, lhsIdx).replace(/^[;{\n,\s]+/, '').trim();
		if (rawLhs && isConstantFalsyExpr(rawLhs, falsyIdents)) deadBranches += 1;
	}
	const orRe = /\btrue\s*\|\|\s*(?:assert(?:\.\w+)?|expect\s*\()/g;
	while (orRe.exec(masked) !== null) deadBranches += 1;
	return { deadBranches, envWrappedAsserts };
}

function findEnclosingRange(src, startIdx, endIdx) {
	let lo = src.lastIndexOf('\n', Math.max(0, startIdx - 1));
	lo = lo < 0 ? 0 : lo + 1;
	let cursor = lo;
	let foundStart = false;
	while (cursor > 0) {
		const lineEnd = src.indexOf('\n', cursor);
		const line = src.slice(cursor, lineEnd < 0 ? src.length : lineEnd);
		if (TOP_LEVEL_BLOCK_START_RE.test(line)) {
			let cPos = cursor;
			while (cPos > 0) {
				const prevEnd = cPos - 1;
				const prevStart = src.lastIndexOf('\n', Math.max(0, prevEnd - 1)) + 1;
				const prevLine = src.slice(prevStart, prevEnd);
				if (/^\s*\/\//.test(prevLine)) cPos = prevStart;
				else break;
			}
			lo = cPos;
			foundStart = true;
			break;
		}
		const prevNl = src.lastIndexOf('\n', cursor - 2);
		cursor = prevNl < 0 ? 0 : prevNl + 1;
		if (cursor === 0) {
			const firstLineEnd = src.indexOf('\n');
			const firstLine = src.slice(0, firstLineEnd < 0 ? src.length : firstLineEnd);
			if (TOP_LEVEL_BLOCK_START_RE.test(firstLine)) { lo = 0; foundStart = true; }
			break;
		}
	}
	if (!foundStart) lo = Math.max(0, startIdx - 2048);
	let hi = src.indexOf('\n', endIdx);
	hi = hi < 0 ? src.length : hi + 1;
	while (hi < src.length) {
		const nextNl = src.indexOf('\n', hi);
		const line = src.slice(hi, nextNl < 0 ? src.length : nextNl);
		if (TOP_LEVEL_BLOCK_END_RE.test(line)) { hi = nextNl < 0 ? src.length : nextNl + 1; break; }
		if (TOP_LEVEL_BLOCK_START_RE.test(line)) break;
		if (nextNl < 0) { hi = src.length; break; }
		hi = nextNl + 1;
	}
	return [lo, hi];
}

function extractTopLevelAssertHelpers(src, excludeRanges = []) {
	const out = [];
	const re = /^function\s+(assert\w*)\s*\([^)]*\)\s*\{/gm;
	let m;
	while ((m = re.exec(src)) !== null) {
		const start = m.index;
		const end = src.indexOf('\n}\n', start);
		if (end > start && end - start < 4096) {
			const hEnd = end + 3;
			if (!excludeRanges.some(([lo, hi]) => start < hi && hEnd > lo)) out.push(src.slice(start, hEnd));
		}
	}
	return out.join('\n');
}

function computeDiffHunks(beforeText, afterText) {
	const a = String(beforeText || '').replace(/\r\n/g, '\n');
	const b = String(afterText || '').replace(/\r\n/g, '\n');
	if (a === b) return [];
	const minLen = Math.min(a.length, b.length);
	let prefix = 0;
	while (prefix < minLen && a.charCodeAt(prefix) === b.charCodeAt(prefix)) prefix++;
	let suffix = 0;
	const maxSuffix = minLen - prefix;
	while (suffix < maxSuffix && a.charCodeAt(a.length - 1 - suffix) === b.charCodeAt(b.length - 1 - suffix)) suffix++;
	return [{ bStart: prefix, bEnd: a.length - suffix, aStart: prefix, aEnd: b.length - suffix }];
}

function extractHunkScopedPair(beforeText, afterText, hunks) {
	if (!hunks || hunks.length === 0) return null;
	if (beforeText.length <= HUNK_FASTPATH_MIN_BYTES && afterText.length <= HUNK_FASTPATH_MIN_BYTES) return null;
	const sortedHunks = [...hunks].sort((x, y) => x.bStart - y.bStart);
	const rawWindows = sortedHunks.map((h) => findEnclosingRange(beforeText, h.bStart, h.bEnd));
	const bm = [rawWindows[0]];
	for (let i = 1; i < rawWindows.length; i++) {
		const prev = bm[bm.length - 1];
		if (rawWindows[i][0] <= prev[1] + 256) prev[1] = Math.max(prev[1], rawWindows[i][1]);
		else bm.push(rawWindows[i]);
	}
	const am = bm.map(([bLo, bHi]) => {
		let deltaBefore = 0;
		let deltaInside = 0;
		for (const h of sortedHunks) {
			const d = (h.aEnd - h.aStart) - (h.bEnd - h.bStart);
			if (h.bEnd <= bLo) deltaBefore += d;
			else if (h.bStart >= bLo && h.bEnd <= bHi) deltaInside += d;
			else return null;
		}
		const aLo = bLo + deltaBefore;
		const aHi = bHi + deltaBefore + deltaInside;
		if (aLo < 0 || aHi < aLo || aHi > afterText.length) return null;
		return [aLo, aHi];
	});
	if (am.some((r) => r === null)) return null;
	const bSize = bm.reduce((s, [a, b]) => s + (b - a), 0);
	const aSize = am.reduce((s, [a, b]) => s + (b - a), 0);
	if (bSize > HUNK_FASTPATH_MIN_BYTES || aSize > HUNK_FASTPATH_MIN_BYTES) return null;
	const beforeHelpers = extractTopLevelAssertHelpers(beforeText, bm);
	const afterHelpers = extractTopLevelAssertHelpers(afterText, am);
	const bSlice = (beforeHelpers ? `${beforeHelpers}\n` : '') + bm.map(([a, b]) => beforeText.slice(a, b)).join('\n');
	const aSlice = (afterHelpers ? `${afterHelpers}\n` : '') + am.map(([a, b]) => afterText.slice(a, b)).join('\n');
	const balanced = (s) => {
		const ms = maskJs(s);
		let d = 0;
		for (let i = 0; i < ms.length; i++) {
			if (ms[i] === '{') d++;
			else if (ms[i] === '}') { d--; if (d < 0) return false; }
		}
		return d === 0;
	};
	if (!balanced(bSlice) || !balanced(aSlice)) return null;
	return { beforeSlice: bSlice, afterSlice: aSlice };
}

function weakness(body, filePath = '') {
	const masked = maskJs(body);
	if (masked.search(ENDS) >= 0) return 'ends the process, so the run reads green with tests unrun';
	if (masked.search(REDEFINES) >= 0) return 'redefines assert or process, so its checks prove nothing';
	const calls = [...masked.matchAll(ASSERT_CALL)].map((m) => ({ method: m[1] || 'ok', args: argsAt(body, masked, m.index + m[0].length - 1) }));
	if (!calls.length && !ANY_ASSERT.test(masked)) return 'asserts nothing: no assertion call in its body';
	// Tier-2 (Intake #97 T2): new tests cannot be skipped/todo/only, return early above assertions, or swallow failures.
	const m = measure(masked, body, masked, true);
	if (m.skips > 0) return 'is skipped or marked todo/only, so it does not run';
	if (m.returns > 0) return 'returns early above an assertion';
	if (m.swallowed > 0) return 'swallows a failed assertion';
	const cf = analyzeJsControlFlow(body, masked);
	if (cf.deadBranches > 0) return 'guards an assertion behind a dead branch or constant-falsy short-circuit';
	if (cf.envWrappedAsserts > 0) return 'wraps an assertion inside a process.env conditional';
	if (countJsTautologies(body, masked) > 0) return 'asserts a constant tautology (such as assert.strictEqual(7, 7) or expect(1).toBe(1)): it passes whatever the code does';
	// A constant: a value the code cannot change (true, 1, a literal), or the same text on both sides of an equality.
	const constant = (c) => (EQUAL_FAMILY.test(c.method) ? c.args.length >= 2 && (c.args.slice(0, 2).every((a) => LITERAL.test(a)) || c.args[0] === c.args[1]) : /^(ok|assert|ifError|doesNotThrow)$/.test(c.method) && c.args.length >= 1 && LITERAL.test(c.args[0]));
	if (calls.length && calls.every(constant)) return 'asserts only a constant (such as assert.ok(true)): it passes whatever the code does';
	const names = [...masked.matchAll(MOCK_MAKER)].map((m) => m[1]);
	if (calls.length && names.length) {
		const onMock = (c) => c.args.slice(0, 2).some((a) => /\.mock\b/.test(a) || names.some((n) => new RegExp(`(?<![\\w$.])${n.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\b`).test(a)));
		if (calls.every(onMock)) return 'asserts only on a mock it made itself: it checks the stand-in, not the code';
	}
	const wc = scanWallClockTight(body, { filePath });
	if (wc.tight.length) {
		const first = wc.tight[0];
		return first.kind === 'bespoke-kit-map-dir-scale'
			? `uses bespoke process.env.KIT_MAP_DIR scaling (${first.snippet}); use timeLimit() or isCoverageMapped() from tests/harness.mjs`
			: `has tight wall-clock assertion (${first.snippet}) without timeLimit() or isCoverageMapped()`;
	}
	return null;
}

// Tier-2 retest weakness check (Intake #97 T2 + V273 U4): blocks retests that downgrade real checks to tautologies,
// dead branches, env-wrapped assertions, zero assertions, process.exit, or assert/process redefinitions, while allowing
// computed equal-tier rewrites.
function retestWeakness(body) {
	const masked = maskJs(body);
	if (masked.search(ENDS) >= 0) return 'ends the process, so the run reads green with tests unrun';
	if (masked.search(REDEFINES) >= 0) return 'redefines assert or process, so its checks prove nothing';
	const calls = [...masked.matchAll(ASSERT_CALL)].map((m) => ({ method: m[1] || 'ok', args: argsAt(body, masked, m.index + m[0].length - 1) }));
	if (!calls.length && !ANY_ASSERT.test(masked)) return 'asserts nothing: no assertion call in its body';
	const cf = analyzeJsControlFlow(body, masked);
	if (cf.deadBranches > 0) return 'guards an assertion behind a dead branch or constant-falsy short-circuit';
	if (cf.envWrappedAsserts > 0) return 'wraps an assertion inside a process.env conditional';
	if (countJsTautologies(body, masked, { allowComputedSelf: true }) > 0) return 'asserts a constant tautology (such as assert.strictEqual(7, 7) or expect(1).toBe(1)): it passes whatever the code does';
	const literalOnly = (c) => (EQUAL_FAMILY.test(c.method) ? c.args.length >= 2 && c.args.slice(0, 2).every((a) => LITERAL.test(a)) : /^(ok|assert|ifError|doesNotThrow)$/.test(c.method) && c.args.length >= 1 && LITERAL.test(c.args[0]));
	if (calls.length && calls.every(literalOnly)) return 'asserts only a constant (such as assert.ok(true)): it passes whatever the code does';
	return null;
}

const M5_TIGHT_THRESHOLD_MS = 10000;
const MAP_INFRA_TEST_RE = /(?:^|\/)tests\/(?:harness|map-merge-parity|map-trace)\.test\.mjs$|(?:^|\/)tests\/harness\.mjs$/i;
const WALL_CLOCK_GUARD_RE = /\bisCoverageMapped\s*\(|\bslowness\b/;
function parseMsValue(raw, scale = 1) {
	const cleaned = String(raw || '').replace(/_/g, '').replace(/n$/, '').trim();
	const parts = cleaned.split('*').map((p) => Number(p.trim()));
	if (!parts.length || parts.some((n) => !Number.isFinite(n))) return null;
	const prod = parts.reduce((a, b) => a * b, 1);
	return Number.isFinite(prod) ? prod * scale : null;
}

/**
 * Tier-2 M5 wall-clock scanner (Intake #97 T2 + v2.6.5 root fix): detects tight (<10s) vs loose (>=10s) wall-clock
 * assertions across Date.now(), performance.now(), process.hrtime(.bigint), and .elapsedMs / elapsed / took not
 * guarded by timeLimit(), isCoverageMapped(), or self-calibrating slowness, plus bespoke process.env.KIT_MAP_DIR
 * scaling multipliers outside harness/map infrastructure tests.
 */
export function scanWallClockTight(src, { thresholdMs = M5_TIGHT_THRESHOLD_MS, filePath = '' } = {}) {
	const masked = maskJs(String(src || '').replace(/\r/g, ''));
	const lines = masked.split('\n');
	const tight = [];
	const loose = [];
	const isMapInfra = Boolean(filePath) && MAP_INFRA_TEST_RE.test(String(filePath).replace(/\\/g, '/'));
	const numTok = '(\\d[\\d_eE.]*n?(?:\\s*\\*\\s*\\d[\\d_eE.]*)?)';
	const constLimits = new Map();
	const constDeclRe = new RegExp(`\\b(?:const|let|var)\\s+([A-Za-z_$][\\w$]*)\\s*=\\s*${numTok}\\s*;?`);
	// Compute per-line guard status scoped to enclosing test( blocks when multiple blocks exist.
	const guardedLine = new Array(lines.length).fill(false);
	const fileBlocks = blocks(lines);
	if (fileBlocks.length) {
		for (const b of fileBlocks) {
			const body = lines.slice(b.at, b.end + 1).join('\n');
			if (WALL_CLOCK_GUARD_RE.test(body)) {
				for (let k = b.at; k <= b.end; k++) guardedLine[k] = true;
			}
		}
	} else if (WALL_CLOCK_GUARD_RE.test(masked)) {
		guardedLine.fill(true);
	}
	const pushHit = (lineNo, ms, kind, snippet) => {
		const entry = { line: lineNo, ms, kind, snippet: snippet.trim().slice(0, 120) };
		if (ms === null || ms < thresholdMs) tight.push(entry);
		else loose.push(entry);
	};
	for (let i = 0; i < lines.length; i++) {
		const trimmed = lines[i].trim();
		if (!trimmed) continue;
		const cDecl = trimmed.match(constDeclRe);
		if (cDecl && !/\b(?:timeLimit|isCoverageMapped)\s*\(/.test(trimmed)) {
			const val = parseMsValue(cDecl[2], 1);
			if (val !== null) constLimits.set(cDecl[1], val);
		}
		if (!isMapInfra && /\bprocess\.env\.KIT_MAP_DIR\b/.test(trimmed) && /(?:\?\s*\d|:\s*\d|\*\s*\d|\*=\s*\d)/.test(trimmed)) {
			pushHit(i + 1, null, 'bespoke-kit-map-dir-scale', trimmed);
		}
		if (guardedLine[i] || /\btimeLimit\s*\(/.test(trimmed)) continue;
		const isBusyWait = /\bwhile\s*\(\s*(?:Date|performance)\.now\s*\(/.test(trimmed) && !/\b(?:assert|expect)\b/.test(trimmed);
		const dFwd = !isBusyWait && trimmed.match(new RegExp(`Date\\.now\\s*\\(\\s*\\)\\s*-\\s*(?!\\d)[^;\\n<>]+?<=?\\s*${numTok}`));
		if (dFwd) pushHit(i + 1, parseMsValue(dFwd[1], 1), 'date-now-forward', trimmed);
		const dRev = trimmed.match(new RegExp(`${numTok}\\s*>=?\\s*\\(?\\s*Date\\.now\\s*\\(\\s*\\)\\s*-\\s*(?!\\d)[^;\\n<>]+`));
		if (dRev) pushHit(i + 1, parseMsValue(dRev[1], 1), 'date-now-reversed', trimmed);
		const pFwd = !isBusyWait && trimmed.match(new RegExp(`performance\\.now\\s*\\(\\s*\\)\\s*-\\s*(?!\\d)[^;\\n<>]+?<=?\\s*${numTok}`));
		if (pFwd) pushHit(i + 1, parseMsValue(pFwd[1], 1), 'performance-now-forward', trimmed);
		const pRev = trimmed.match(new RegExp(`${numTok}\\s*>=?\\s*\\(?\\s*performance\\.now\\s*\\(\\s*\\)\\s*-\\s*(?!\\d)[^;\\n<>]+`));
		if (pRev) pushHit(i + 1, parseMsValue(pRev[1], 1), 'performance-now-reversed', trimmed);
		if (/process\.hrtime(?:\.bigint)?\s*\(/.test(trimmed)) {
			const isBig = /process\.hrtime\.bigint\s*\(/.test(trimmed);
			let scale = isBig ? 1e-6 : 1000;
			if (/\/\s*(?:1e6|1_000_000|1000000|1_000_000n|1000000n)\b|\*\s*1000/.test(trimmed)) scale = 1;
			const hrFwd = trimmed.match(new RegExp(`process\\.hrtime(?:\\.bigint)?\\s*\\([^)]*\\)[^;\\n]*?<=?\\s*${numTok}`));
			if (hrFwd) pushHit(i + 1, parseMsValue(hrFwd[1], scale), 'hrtime-forward', trimmed);
		}
		if (!isBusyWait && !/\bwhile\s*\(/.test(trimmed)) {
			const eFwd = trimmed.match(new RegExp(`(?:\\b[A-Za-z_$][\\w$]*\\.elapsedMs|\\b(?:elapsedMs|elapsed|took))\\s*<=?\\s*(?:${numTok}|([A-Za-z_$][\\w$]*))`));
			if (eFwd) {
				const ms = eFwd[1] ? parseMsValue(eFwd[1], 1) : (constLimits.has(eFwd[2]) ? constLimits.get(eFwd[2]) : undefined);
				if (ms !== undefined) pushHit(i + 1, ms, 'elapsed-forward', trimmed);
			}
			const eRev = trimmed.match(new RegExp(`(?:${numTok}|([A-Za-z_$][\\w$]*))\\s*>=?\\s*(?:\\b[A-Za-z_$][\\w$]*\\.elapsedMs|\\b(?:elapsedMs|elapsed|took))\\b`));
			if (eRev) {
				const ms = eRev[1] ? parseMsValue(eRev[1], 1) : (constLimits.has(eRev[2]) ? constLimits.get(eRev[2]) : undefined);
				if (ms !== undefined) pushHit(i + 1, ms, 'elapsed-reversed', trimmed);
			}
		}
	}
	return { tight, loose };
}
// The faults of the new test( blocks in lines: each named by its test name.
function weakTests(lines, list, filePath = '') {
	const out = [];
	for (const b of list) {
		const first = b.commas[0];
		const raw = first ? textBetween(lines, [b.at, 5], [first.line, first.col]).trim() : '';
		const name = raw.replace(/^(['"`])([\s\S]*)\1$/, '$2');
		const fault = weakness(textBetween(lines, [b.at, 0], [b.end, lines[b.end].length]), filePath);
		if (fault) out.push(`test "${name}" ${fault}`);
	}
	return out;
}

// Weekly #1: what one test, or the rest of a file, checks. Tier 3 pins a value or a throw, 2 a shape, 1 only truth.
const CASE_CALL = /(?<![\w$.])(?:test|it)(?:\s*\.\s*(?:skip|todo|only))?\s*\(/g;
const CHECK_CALL = /(?<![\w$])(?:assert(?:\s*\.\s*(\w+))?|expect)\s*\(/g;
const PINS = /^(?:equal|strictEqual|deepEqual|deepStrictEqual|throws|rejects)$/;
const SHAPES = /^(?:match|doesNotMatch|notEqual|notStrictEqual|notDeepEqual|notDeepStrictEqual)$/;
const SKIPS = /\b(?:skip|todo)\s*:(?!\s*false\b)|\bonly\s*:\s*true\b|(?<![\w$])(?:test|it|describe|suite|t|ctx|context)\s*\.\s*(?:skip|todo|only)\s*\(/g;
// A finally that returns, breaks or continues drops the failure its try threw (R2-F1).
const ABRUPT = /(?<![\w$.])(?:return|break|continue)\b/;
const DROPPED_REJECTION = /\.catch\(\s*(?:\(\s*[\w$]*\s*\)|[\w$]+)\s*=>\s*(?:\{\s*\}|null|undefined|0)\s*\)/g;
// The index of the bracket that closes the one at open in masked code, or -1.
function closer(code, open) {
	let depth = 0;
	for (let k = open; k < code.length; k++) {
		if ('([{'.includes(code[k])) depth++;
		else if (')]}'.includes(code[k]) && --depth === 0) return k;
	}
	return -1;
}
function elements(code, open) {
	const end = closer(code, open);
	if (end < 0) return 0;
	let depth = 0;
	let from = open + 1;
	let count = 0;
	for (let k = open + 1; k <= end; k++) {
		if ('([{'.includes(code[k])) depth++;
		else if (k < end && ')]}'.includes(code[k])) depth--;
		else if (k === end || (code[k] === ',' && depth === 0)) { if (code.slice(from, k).trim()) count++; from = k + 1; }
	}
	return count;
}
// The rows of the tables a part loops over: a literal array, or a name the file gives one.
function tableRows(whole, part) {
	let rows = 0;
	for (const m of part.matchAll(/\bfor\s*(?:await\s*)?\(\s*(?:const|let|var)\s+(?:\[[^\]]*\]|\{[^}]*\}|[\w$]+)\s+of\s+(\[|[A-Za-z_$][\w$]*)|(?<![\w$.])([A-Za-z_$][\w$]*)\s*\.\s*forEach\s*\(/g)) {
		const what = m[1] || m[2];
		if (what === '[') { rows += elements(part, m.index + m[0].length - 1); continue; }
		const named = new RegExp(`\\b(?:const|let|var)\\s+${what.replace(/[\\$]/g, '\\$&')}\\s*=\\s*\\[`).exec(whole);
		if (named) rows += elements(whole, named.index + named[0].length - 1);
	}
	return rows;
}
// src and code are one part, its text and its masked text; whole is the file's masked text.
// scoped: src is one test, so a value-returning return in its own body (not a nested function's) counts as early (R2-F1).
function measure(whole, src, code, scoped = false) {
	const checks = [...code.matchAll(CHECK_CALL)];
	const tiers = checks.map((m) => {
		const open = m.index + m[0].length - 1;
		if (m[0].startsWith('expect')) {
			const matcher = /^\)\s*(?:\.\s*(?:resolves|rejects))?\s*\.\s*(not\s*\.\s*)?(\w+)/.exec(code.slice(closer(code, open)));
			if (!matcher) return 1;
			if (/^(?:toBe|toEqual|toStrictEqual|toThrow|toThrowError|toHaveBeenCalledWith|toHaveLength)$/.test(matcher[2])) return matcher[1] ? 2 : 3;
			return /^(?:toMatch|toContain|toHaveProperty|toBeInstanceOf|toBeCloseTo|toBeGreaterThan|toBeLessThan)/.test(matcher[2]) ? 2 : 1;
		}
		const method = m[1] || 'ok';
		if (PINS.test(method)) return 3;
		const anything = /,\s*\/(?:\.|\.\*|\.\+|)\/[a-z]*\s*[,)]/.test(src.slice(open, closer(code, open) + 1));
		return SHAPES.test(method) && !anything ? 2 : 1;
	});
	const last = checks.length ? checks[checks.length - 1].index : -1;
	let swallowed = (code.match(DROPPED_REJECTION) || []).length;
	for (const m of code.matchAll(/(?<![\w$.])try\s*\{/g)) {
		const end = closer(code, m.index + m[0].length - 1);
		if (end < 0 || code.slice(m.index, end).search(CHECK_CALL) < 0) continue;
		let after = end;
		const caught = /^\}\s*catch\s*(?:\([^)]*\))?\s*\{/.exec(code.slice(end));
		if (caught) {
			const open = end + caught[0].length - 1;
			after = closer(code, open);
			if (!/(?<![\w$])(?:assert|expect|throw)\b/.test(code.slice(open, after))) swallowed++;
			if (after < 0) continue;
		}
		const fin = /^\}\s*finally\s*\{/.exec(code.slice(after));
		const at = fin ? after + fin[0].length - 1 : -1;
		if (fin && ABRUPT.test(code.slice(at, closer(code, at)))) swallowed++;
	}
	let valued = 0;
	if (scoped) {
		let depth = 0;
		for (let k = 0; k < last; k++) {
			if (code[k] === '{') depth++;
			else if (code[k] === '}') depth--;
			else if (depth === 1 && /^return\b(?!\s*[;}\r\n])/.test(code.slice(k, k + 12)) && !/[\w$.]/.test(code[k - 1] || '')) valued++;
		}
	}
	return {
		tiers,
		rows: tableRows(whole, code),
		returns: [...code.matchAll(/(?<![\w$.])return\s*(?=[;}\r\n])/g)].filter((m) => m.index < last).length + valued,
		swallowed,
		skips: (code.match(SKIPS) || []).length,
		ends: (code.match(ENDS) || []).length + (code.match(REDEFINES) || []).length,
	};
}
// The tests of a file, and what the rest of it (helpers, tables) checks.
function casesOf(source) {
	const src = source.replace(/\r/g, '');
	const code = maskJs(src);
	const cases = [];
	let rest = '';
	let restCode = '';
	let from = 0;
	for (const m of code.matchAll(CASE_CALL)) {
		if (m.index < from) continue;
		const open = m.index + m[0].length - 1;
		const end = closer(code, open);
		if (end < 0) continue;
		const named = /^\s*(['"`])((?:\\.|(?!\1)[\s\S])*)\1/.exec(src.slice(open + 1, end));
		const part = src.slice(m.index, end + 1);
		cases.push({ name: named ? named[2] : part.slice(0, 80), text: part, measure: measure(code, part, code.slice(m.index, end + 1), true) });
		rest += src.slice(from, m.index);
		restCode += code.slice(from, m.index);
		from = end + 1;
	}
	rest += src.slice(from);
	restCode += code.slice(from);
	return { cases, rest: measure(code, rest, restCode), restText: rest, restCode };
}
function softer(was, now) {
	const at = (m, tier) => m.tiers.filter((t) => t >= tier).length;
	if (at(now, 1) < at(was, 1)) return 'loses an assertion';
	if (at(now, 2) < at(was, 2) || at(now, 3) < at(was, 3)) return 'uses a weaker matcher';
	if (now.rows < was.rows) return 'drops table rows';
	if (now.returns > was.returns) return 'returns early above an assertion';
	if (now.swallowed > was.swallowed) return 'swallows a failed assertion';
	if (now.skips > was.skips) return 'is now skipped';
	if (now.ends > was.ends) return 'now ends the process or redefines assert';
	return null;
}
function tamperDelta(wasText, nowText, { allowComputedSelf = true } = {}) {
	const wMasked = maskJs(wasText);
	const nMasked = maskJs(nowText);
	if (countJsTautologies(nowText, nMasked, { allowComputedSelf }) > countJsTautologies(wasText, wMasked, { allowComputedSelf })) {
		return 'introduces a tautological assertion';
	}
	const cfW = analyzeJsControlFlow(wasText, wMasked);
	const cfN = analyzeJsControlFlow(nowText, nMasked);
	if (cfN.deadBranches > cfW.deadBranches) return 'guards an assertion behind a dead branch or constant-falsy short-circuit';
	if (cfN.envWrappedAsserts > cfW.envWrappedAsserts) return 'wraps an assertion inside a process.env conditional';
	return null;
}
// What the test paths of one change weaken, as [path, why]. A test is matched word for word anywhere (a move), then by
// its name in its own file, then (a rename in place) by a test of the same strength new to that file.
function weakenedMaps(before, after, paths, opts = {}) {
	const allowComputedSelf = opts.allowComputedSelf !== undefined ? Boolean(opts.allowComputedSelf) : true;
	const left = [...after].flatMap(([p, file]) => file.cases.map((c) => ({ ...c, p })));
	const take = (match) => {
		const k = left.findIndex(match);
		return k < 0 ? null : left.splice(k, 1)[0];
	};
	const out = [];
	const open = [];
	for (const [p, file] of before) {
		for (const c of file.cases) if (!take((n) => n.p === p && n.text === c.text) && !take((n) => n.text === c.text)) open.push({ p, c });
	}
	const renamed = [];
	for (const { p, c } of open) {
		const to = take((n) => n.p === p && n.name === c.name);
		if (!to) { renamed.push({ p, c }); continue; }
		const wcAfter = scanWallClockTight(to.text, { filePath: p }).tight;
		const wcBefore = scanWallClockTight(c.text, { filePath: p }).tight;
		const wcAdded = wcAfter.length > wcBefore.length
			? (wcAfter[0].kind === 'bespoke-kit-map-dir-scale'
				? `introduces bespoke process.env.KIT_MAP_DIR scaling (${wcAfter[0].snippet}); use timeLimit() or isCoverageMapped()`
				: `introduces tight wall-clock assertion (${wcAfter[0].snippet}) without timeLimit() or isCoverageMapped()`)
			: null;
		const why = softer(c.measure, to.measure)
			|| tamperDelta(c.text, to.text, { allowComputedSelf })
			|| (!retestWeakness(c.text) ? retestWeakness(to.text) : null)
			|| wcAdded;
		if (why) out.push([p, `test "${c.name}" ${why}`]);
	}
	for (const { p, c } of renamed) {
		const old = new Set(before.get(p).cases.map((x) => x.name));
		const wasWeak = Boolean(retestWeakness(c.text));
		const wcBefore = scanWallClockTight(c.text, { filePath: p }).tight.length;
		const okRename = (n) => (
			n.p === p
			&& !old.has(n.name)
			&& !softer(c.measure, n.measure)
			&& !tamperDelta(c.text, n.text, { allowComputedSelf })
			&& (wasWeak || !retestWeakness(n.text))
			&& scanWallClockTight(n.text, { filePath: p }).tight.length <= wcBefore
		);
		if (!take(okRename)) out.push([p, `test "${c.name}" is gone and not moved word for word`]);
	}
	const none = { tiers: [], rows: 0, returns: 0, swallowed: 0, skips: 0, ends: 0 };
	for (const p of paths) {
		const wasFile = before.get(p);
		const was = wasFile ? wasFile.rest : none;
		const now = after.get(p);
		let why = now ? softer(was, wasFile ? now.rest : { ...now.rest, skips: 0, returns: 0, swallowed: 0 }) : (was.tiers.length && 'is gone with the checks outside its tests');
		if (!why && now && wasFile && typeof wasFile.restText === 'string' && typeof now.restText === 'string') {
			why = tamperDelta(wasFile.restText, now.restText, { allowComputedSelf });
		}
		if (why) out.push([p, `the code outside its tests ${why}`]);
	}
	return out;
}
function evaluateJsDiff(beforeText, afterText, { filePath = 'test.mjs', hunks = null, allowComputedSelf = false } = {}) {
	const bNorm = String(beforeText || '').replace(/\r\n/g, '\n');
	const aNorm = String(afterText || '').replace(/\r\n/g, '\n');
	const resolvedHunks = Array.isArray(hunks) ? hunks : computeDiffHunks(bNorm, aNorm);
	const scoped = extractHunkScopedPair(bNorm, aNorm, resolvedHunks);
	const evalBefore = scoped ? scoped.beforeSlice : bNorm;
	const evalAfter = scoped ? scoped.afterSlice : aNorm;
	const findings = weakenedMaps(
		new Map([[filePath, casesOf(evalBefore)]]),
		new Map([[filePath, casesOf(evalAfter)]]),
		[filePath],
		{ allowComputedSelf },
	);
	return { ok: findings.length === 0, findings, fastPath: Boolean(scoped) };
}
function weakened(oldRev, newRev, paths) {
	if (paths.length === 1 && holds(oldRev, paths[0]) && holds(newRev, paths[0])) {
		const p = paths[0];
		const oldText = text(oldRev, p).replace(/\r\n/g, '\n');
		const newText = text(newRev, p).replace(/\r\n/g, '\n');
		if (oldText.length > HUNK_FASTPATH_MIN_BYTES || newText.length > HUNK_FASTPATH_MIN_BYTES) {
			const scoped = extractHunkScopedPair(oldText, newText, computeDiffHunks(oldText, newText));
			if (scoped) return weakenedMaps(new Map([[p, casesOf(scoped.beforeSlice)]]), new Map([[p, casesOf(scoped.afterSlice)]]), paths);
		}
	}
	const read = (rev) => new Map(paths.filter((p) => holds(rev, p)).map((p) => [p, casesOf(text(rev, p))]));
	return weakenedMaps(read(oldRev), read(newRev), paths);
}
function stagedEntry(p) {
	const r = gitRaw(['ls-files', '-s', '-z', '--', `:(top,literal)${p}`]);
	if (r.status !== 0) throw new CannotRun(`cannot read staged ${p}: ${String(r.stderr || '').trim().split('\n')[0]}`);
	return r.stdout;
}
const holdsStaged = (p) => stagedEntry(p) !== '';
const textStaged = (p) => {
	const m = /^\d+ ([0-9a-f]+)\s+\d+\t/.exec(stagedEntry(p));
	if (!m) return '';
	const r = gitRaw(['cat-file', 'blob', m[1]]);
	if (r.status !== 0) throw new CannotRun(`cannot read the staged blob of ${p}`);
	return r.stdout;
};
function weakenedStaged(oldRev, paths) {
	if (paths.length === 1 && holds(oldRev, paths[0]) && holdsStaged(paths[0])) {
		const p = paths[0];
		const oldText = text(oldRev, p).replace(/\r\n/g, '\n');
		const newText = textStaged(p).replace(/\r\n/g, '\n');
		if (oldText.length > HUNK_FASTPATH_MIN_BYTES || newText.length > HUNK_FASTPATH_MIN_BYTES) {
			const scoped = extractHunkScopedPair(oldText, newText, computeDiffHunks(oldText, newText));
			if (scoped) return weakenedMaps(new Map([[p, casesOf(scoped.beforeSlice)]]), new Map([[p, casesOf(scoped.afterSlice)]]), paths);
		}
	}
	const before = new Map(paths.filter((p) => holds(oldRev, p)).map((p) => [p, casesOf(text(oldRev, p))]));
	const after = new Map(paths.filter((p) => holdsStaged(p)).map((p) => [p, casesOf(textStaged(p))]));
	return weakenedMaps(before, after, paths);
}

// Why a commit's change to one test path is not a pure addition, or null. parents is empty for a root commit.
function judgePath(c, parents, p) {
	const merge = parents.length > 1;
	const range = merge ? ['--cc', c] : parents.length ? [parents[0], c] : ['--root', c];
	const patch = git(['diff-tree', '-p', '-U0', '--no-renames', '--text', '--no-commit-id', '-r', ...range, '--', `:(top,literal)${p}`]);
	// A clean merge has no combined hunk: each line comes from a parent, and each parent's side is judged below.
	if (!/^diff /m.test(patch)) return merge ? null : 'its change cannot be read';
	if (/^deleted file mode/m.test(patch)) return 'the test file is deleted or moved';
	if (/^new file mode/m.test(patch)) {
		const raw = text(c, p);
		const whole = raw.split('\n');
		const faults = weakTests(whole, blocks(whole), p);
		if (!faults.length) {
			const topBespoke = scanWallClockTight(raw, { filePath: p }).tight.find((h) => h.kind === 'bespoke-kit-map-dir-scale');
			if (topBespoke) faults.push(`uses bespoke process.env.KIT_MAP_DIR scaling (${topBespoke.snippet}); use timeLimit() or isCoverageMapped() from tests/harness.mjs`);
		}
		return faults.join('; ') || null;
	}
	if (/^(Binary files |GIT binary patch)/m.test(patch)) return 'a binary test file is changed';
	const mode = /^old mode (\d+)\r?\nnew mode (\d+)/m.exec(patch);
	if (mode && mode[1].slice(0, 2) !== mode[2].slice(0, 2)) return 'the file type is changed';
	const added = [];
	let cols = 1;
	let next = 0;
	let hunks = 0;
	for (const l of patch.split('\n')) {
		const h = /^(@{2,}) .*? \+(\d+)(?:,\d+)? @{2,}(?: |$)/.exec(l);
		if (h) { cols = h[1].length - 1; next = Number(h[2]); hunks++; continue; }
		if (l.startsWith('@@')) return 'a hunk header cannot be read';
		if (!hunks || l === '' || l[0] === '\\') continue;
		const mark = l.slice(0, cols);
		if (mark.includes('-')) return 'a line of the test is changed or removed';
		if (/^\++$/.test(mark)) added.push(next);
		next++;
	}
	if (!added.length) return null;
	const lines = text(c, p).split('\n');
	const known = new Set(parents.flatMap((q) => text(q, p).split('\n').map((x) => x.trim())));
	// A new block is a complete top-level test( call the parent lacks, and every line of it is an added line.
	const addedSet = new Set(added);
	// A block inside another test( block's lines (an old test's body) is no fresh block, whatever its own lines look like.
	const all = blocks(lines);
	const fresh = all.filter((b) => !known.has(b.header) && Array.from({ length: b.end - b.at + 1 }, (_, d) => b.at + d + 1).every((n) => addedSet.has(n)) && freshShape(lines, b) && !all.some((o) => o !== b && o.at < b.at && b.end <= o.end));
	for (const n of added) {
		const line = lines[n - 1] === undefined ? '' : lines[n - 1];
		if (line.trim() === '' || /^\s*\/\//.test(line)) continue;
		if (!fresh.some((b) => n - 1 >= b.start && n - 1 <= b.end)) return `a line is added outside a complete new test( block (line ${n})`;
	}
	return weakTests(lines, fresh, p).join('; ') || null;
}

function run(base, headRef = 'HEAD') {
	GIT = findGit();
	if (!GIT) throw new CannotRun('git was not found on PATH (only absolute PATH folders outside this checkout count)');
	if (/^-/.test(String(base)) || /^-/.test(String(headRef))) throw new CannotRun(`invalid git ref starting with '-': ${base}`);
	if (git(['rev-parse', '--is-shallow-repository']).trim() !== 'false') throw new CannotRun('this clone is shallow, so the history a weakening could sit in may be cut off: fetch the full history (fetch-depth: 0)');
	const r = gitRaw(['rev-parse', '--verify', '--quiet', '--end-of-options', `${base}^{commit}`]);
	if (r.status !== 0 || !r.stdout.trim()) throw new CannotRun(`the base ${base} is not a commit here`);
	const baseSha = r.stdout.trim();
	const hr = gitRaw(['rev-parse', '--verify', '--quiet', '--end-of-options', `${headRef}^{commit}`]);
	if (hr.status !== 0 || !hr.stdout.trim()) throw new CannotRun(`the head ${headRef} is not a commit here`);
	const headSha = hr.stdout.trim();
	const mb = gitRaw(['merge-base', baseSha, headSha]);
	if (mb.status !== 0) throw new CannotRun(`no merge base between ${base} and ${headRef}`);
	const findings = [];
	const retests = [];
	const flagged = new Set();
	const weaken = (at, oldRev, newRev, paths, where) => {
		for (const [p, why] of weakened(oldRev, newRev, paths)) {
			if (where && flagged.has(p)) continue;
			flagged.add(p);
			findings.push(`${at} ${p}: WEAKENED_ASSERTION: ${why}${where}`);
		}
	};
	for (const c of git(['rev-list', '--reverse', '--topo-order', headSha, '--not', baseSha]).split('\n').filter(Boolean)) {
		const parents = git(['rev-list', '--parents', '-n', '1', c]).trim().split(' ').slice(1);
		const subject = git(['log', '-1', '--format=%s', c]).split('\n')[0];
		const range = parents.length > 1 ? ['--cc', c] : parents.length ? [parents[0], c] : ['--root', c];
		const files = git(['diff-tree', '-r', '-z', '--no-renames', '--name-only', '--no-commit-id', ...range]).split('\0').filter(Boolean).sort();
		const short = c.slice(0, SHORT);
		if (RETEST.test(subject)) {
			const stray = files.filter((f) => !isTest(f));
			for (const f of stray) findings.push(`${short} ${f}: a retest: commit may touch test files only`);
			if (!stray.length) retests.push({ sha: c, subject, files, kind: 'retest' });
			if (parents.length) weaken(short, parents[0], c, files.filter(isTest), '');
			continue;
		}
		// The test runner and the CI wiring decide which tests run, so a commit that edits them is listed for the merge yes.
		if (files.some(isRunner)) retests.push({ sha: c, subject, files, kind: 'runner' });
		const judged = new Set();
		for (const f of files.filter(isTest)) {
			const why = judgePath(c, parents, f);
			if (why) { judged.add(f); findings.push(`${short} ${f}: ${why}`); }
		}
		// A merge may not drop or weaken what its branch's own side did, but it brings the other side's edits. So a test
		// path is judged against an in-range parent only when that parent's side changed the path since the merge-base of
		// the parents. A merge whose copy matches neither side is already judged by the combined diff above.
		if (parents.length > 1) {
			const inRange = new Set(git(['rev-list', headSha, '--not', baseSha]).split('\n').filter(Boolean));
			const mbase = gitRaw(['merge-base', '--octopus', ...parents]);
			if (mbase.status !== 0 && mbase.status !== 1) throw new CannotRun(`no merge base of the parents of ${short}`);
			const anc = mbase.status === 0 ? mbase.stdout.trim().split('\n')[0] : null;
			const touched = new Set();
			for (const q of parents) {
				for (const f of git(['diff-tree', '-r', '-z', '--no-renames', '--name-only', '--no-commit-id', q, c]).split('\0').filter(Boolean)) if (isTest(f)) touched.add(f);
			}
			for (const f of [...touched].sort()) {
				if (judged.has(f)) continue;
				const here = entry(c, f);
								const ancEntry = anc ? entry(anc, f) : '';
				for (const q of parents.filter((p) => inRange.has(p))) {
					if (entry(q, f) === here) continue;
					if (entry(q, f) === ancEntry) continue;
					if (!holds(q, f) && !holds(c, f)) continue;
					const why = judgePath(c, [q], f);
					if (why) findings.push(`${short} ${f}: ${why} (against parent ${q.slice(0, SHORT)})`);
				}
			}
		}
	}
	// The whole branch against its base: a test path the base holds and HEAD differs on must be named by a retest: commit
	// or be a permitted pure addition. This sees what no single commit's diff shows (a merge that takes its own side).
	const named = new Set(retests.filter((t) => t.kind === 'retest').flatMap((t) => t.files));
	const head = headSha;
	for (const f of git(['diff-tree', '-r', '-z', '--no-renames', '--name-only', baseSha, headSha]).split('\0').filter(Boolean).sort()) {
		if (!isTest(f) || named.has(f) || !holds(baseSha, f)) continue;
		const why = judgePath(headSha, [baseSha], f);
		if (why) findings.push(`${head.slice(0, SHORT)} ${f}: ${why} (the whole branch against the base)`);
	}
	// A path a retest: commit names is exempt from the line rule above, never from this: the branch's net change to it.
	if (named.size) weaken(head.slice(0, SHORT), mb.stdout.trim(), head, [...named].filter(isTest).sort(), ' (the whole branch against the base)');
	return { findings, retests, baseSha };
}

function judgeStagedPath(hasHead, p) {
	if (!hasHead) {
		const raw = textStaged(p).replace(/\r/g, '');
		const whole = raw.split('\n');
		const faults = weakTests(whole, blocks(whole), p);
		if (!faults.length) {
			const topBespoke = scanWallClockTight(raw, { filePath: p }).tight.find((h) => h.kind === 'bespoke-kit-map-dir-scale');
			if (topBespoke) faults.push(`uses bespoke process.env.KIT_MAP_DIR scaling (${topBespoke.snippet}); use timeLimit() or isCoverageMapped() from tests/harness.mjs`);
		}
		return faults.join('; ') || null;
	}
	const patch = git(['diff', '--cached', '-p', '-U0', '--no-renames', '--text', 'HEAD', '--', `:(top,literal)${p}`]);
	if (!/^diff /m.test(patch)) return null;
	if (/^deleted file mode/m.test(patch)) return 'the test file is deleted or moved';
	if (/^new file mode/m.test(patch)) {
		const raw = textStaged(p).replace(/\r/g, '');
		const whole = raw.split('\n');
		const faults = weakTests(whole, blocks(whole), p);
		if (!faults.length) {
			const topBespoke = scanWallClockTight(raw, { filePath: p }).tight.find((h) => h.kind === 'bespoke-kit-map-dir-scale');
			if (topBespoke) faults.push(`uses bespoke process.env.KIT_MAP_DIR scaling (${topBespoke.snippet}); use timeLimit() or isCoverageMapped() from tests/harness.mjs`);
		}
		return faults.join('; ') || null;
	}
	if (/^(Binary files |GIT binary patch)/m.test(patch)) return 'a binary test file is changed';
	const mode = /^old mode (\d+)\r?\nnew mode (\d+)/m.exec(patch);
	if (mode && mode[1].slice(0, 2) !== mode[2].slice(0, 2)) return 'the file type is changed';
	const added = [];
	let cols = 1;
	let next = 0;
	let hunks = 0;
	for (const l of patch.split('\n')) {
		const h = /^(@{2,}) .*? \+(\d+)(?:,\d+)? @{2,}(?: |$)/.exec(l);
		if (h) { cols = h[1].length - 1; next = Number(h[2]); hunks++; continue; }
		if (l.startsWith('@@')) return 'a hunk header cannot be read';
		if (!hunks || l === '' || l[0] === '\\') continue;
		const mark = l.slice(0, cols);
		if (mark.includes('-')) return 'a line of the test is changed or removed';
		if (/^\++$/.test(mark)) added.push(next);
		next++;
	}
	if (!added.length) return null;
	const lines = textStaged(p).replace(/\r/g, '').split('\n');
	const known = new Set(text('HEAD', p).replace(/\r/g, '').split('\n').map((x) => x.trim()));
	const addedSet = new Set(added);
	const all = blocks(lines);
	const fresh = all.filter((b) => !known.has(b.header) && Array.from({ length: b.end - b.at + 1 }, (_, d) => b.at + d + 1).every((n) => addedSet.has(n)) && freshShape(lines, b) && !all.some((o) => o !== b && o.at < b.at && b.end <= o.end));
	for (const n of added) {
		const line = lines[n - 1] === undefined ? '' : lines[n - 1];
		if (line.trim() === '' || /^\s*\/\//.test(line)) continue;
		if (!fresh.some((b) => n - 1 >= b.start && n - 1 <= b.end)) return `a line is added outside a complete new test( block (line ${n})`;
	}
	return weakTests(lines, fresh, p).join('; ') || null;
}

function readSubject(msgFile) {
	let raw;
	try { raw = fs.readFileSync(msgFile, 'utf8'); } catch (e) { throw new CannotRun(`cannot read commit message file ${msgFile}: ${e.message}`); }
	for (const line of raw.replace(/\r/g, '').split('\n')) {
		const trimmed = line.trim();
		if (!trimmed || trimmed.startsWith('#')) continue;
		return trimmed;
	}
	return '';
}

// The shadow switch is read from a committed kit.config.json (the base of a push, HEAD of a commit), never the working
// tree: the change under judgement cannot switch off its own check. No commit to read, or any failure, means blocking.
function isHookShadowMode(rev) {
	try {
		if (!rev) return false;
		const raw = text(rev, 'kit.config.json');
		if (!raw) return false;
		const cfg = JSON.parse(raw);
		return Boolean(cfg && cfg.testIntegrityHook === 'shadow');
	} catch {
		return false;
	}
}

// A merge in progress is judged on its own side only: a test path the branch's side (HEAD) changed since the merge-base of
// the parents may not be dropped or weakened by the merge. A path the branch did not touch comes from the other side.
function judgeStagedMerge(mergeHeads) {
	const mbase = gitRaw(['merge-base', '--octopus', 'HEAD', ...mergeHeads]);
	if (mbase.status !== 0 && mbase.status !== 1) throw new CannotRun('no merge base for the merge in progress');
	const anc = mbase.status === 0 ? mbase.stdout.trim().split('\n')[0] : null;
	const files = git(['diff', '--cached', '--no-renames', '--name-only', '-z', 'HEAD']).split('\0').filter(Boolean).sort().filter(isTest);
	const findings = [];
	for (const f of files) {
		if (anc && entry('HEAD', f) === entry(anc, f)) continue;
		const why = judgeStagedPath(true, f);
		if (why) findings.push(`staged ${f}: ${why} (merge in progress)`);
	}
	return findings;
}

function runStaged(msgFile) {
	GIT = findGit();
	if (!GIT) throw new CannotRun('git was not found on PATH (only absolute PATH folders outside this checkout count)');
	const headRes = gitRaw(['rev-parse', '--verify', '--quiet', 'HEAD^{commit}']);
	const hasHead = headRes.status === 0 && Boolean(headRes.stdout.trim());
	const rev = hasHead ? 'HEAD' : null;
	const mh = gitRaw(['rev-parse', '--git-path', 'MERGE_HEAD']);
	if (mh.status === 0 && mh.stdout.trim()) {
		const mhPath = path.resolve(WORK, mh.stdout.trim());
		if (fs.existsSync(mhPath)) {
			let heads;
			try { heads = fs.readFileSync(mhPath, 'utf8').split('\n').map((l) => l.trim()).filter(Boolean); } catch (e) { throw new CannotRun(`cannot read MERGE_HEAD: ${e.message}`); }
			if (!hasHead || !heads.length || !heads.every((h) => /^[0-9a-f]{40,64}$/.test(h))) throw new CannotRun('MERGE_HEAD cannot be read');
			return { findings: judgeStagedMerge(heads), retests: [], rev };
		}
	}
	const subject = readSubject(msgFile);
	const files = git(['diff', '--cached', '--no-renames', '--name-only', '-z', hasHead ? 'HEAD' : EMPTY_TREE]).split('\0').filter(Boolean).sort();
	const testFiles = files.filter(isTest);
	const findings = [];
	if (RETEST.test(subject)) {
		const stray = files.filter((f) => !isTest(f));
		for (const f of stray) findings.push(`staged ${f}: a retest: commit may touch test files only`);
		if (hasHead && testFiles.length) {
			for (const [p, why] of weakenedStaged('HEAD', testFiles)) findings.push(`staged ${p}: WEAKENED_ASSERTION: ${why}`);
		}
		return { findings, retests: [], rev };
	}
	if (!testFiles.length) return { findings: [], retests: [], rev };
	for (const f of testFiles) {
		const why = judgeStagedPath(hasHead, f);
		if (why) findings.push(`staged ${f}: ${why}`);
	}
	return { findings, retests: [], rev };
}

export { maskJs, weakness, softer, casesOf, isTest, isRunner, HUNK_FASTPATH_MIN_BYTES, countJsTautologies, analyzeJsControlFlow, extractHunkScopedPair, weakenedMaps, evaluateJsDiff, isConstantTruthyExpr, isConstantFalsyExpr };

if (isMainModule(import.meta.url)) try {
	const args = process.argv.slice(2);
	const stagedAt = args.indexOf('--staged');
	const hookMode = args.includes('--hook');
	if (stagedAt >= 0) {
		const msgFile = args[stagedAt + 1];
		if (!msgFile) throw new CannotRun('--staged needs a commit message file');
		const { findings, rev } = runStaged(msgFile);
		if (findings.length) {
			if (isHookShadowMode(rev)) {
				console.log(`test-integrity: shadow (${findings.length} finding(s), not blocking)`);
			} else {
				for (const f of findings) console.log(`FAIL  ${clean(f)}`);
				console.log(`test-integrity: ${findings.length} finding(s). ${findings.every((x) => x.includes('WEAKENED_ASSERTION')) ? WEAK_REMEDY : REMEDY}`);
				process.exitCode = 1;
			}
		} else console.log('test-integrity: passed');
	} else {
		const at = args.indexOf('--retests');
		const file = at >= 0 ? args[at + 1] : null;
		if (at >= 0 && !file) throw new CannotRun('--retests needs a file');
		const headAt = args.indexOf('--head');
		const headArg = headAt >= 0 ? args[headAt + 1] : 'HEAD';
		if (headAt >= 0 && !headArg) throw new CannotRun('--head needs a commit ref');
		const base = args.filter((a, i) => a !== '--hook' && (at < 0 || (i !== at && i !== at + 1)) && (headAt < 0 || (i !== headAt && i !== headAt + 1)))[0];
		if (!base) throw new CannotRun('usage: node scripts/test-integrity.mjs <base-sha> [--head <sha>] [--retests <file>] | --staged <msg-file>');
		const { findings, retests, baseSha } = run(base, headArg);
		if (file) fs.writeFileSync(file, `${JSON.stringify(retests, null, 2)}\n`);
		const summary = process.env.GITHUB_STEP_SUMMARY;
		if (summary && retests.length) fs.appendFileSync(summary, `${retests.map((r) => label(r)).join('\n')}\n`);
		for (const r of retests) console.log(label(r));
		if (findings.length) {
			if (hookMode && isHookShadowMode(baseSha)) {
				console.log(`test-integrity: shadow (${findings.length} finding(s), not blocking)`);
			} else {
				for (const f of findings) console.log(`FAIL  ${clean(f)}`);
				console.log(`test-integrity: ${findings.length} finding(s). ${findings.every((x) => x.includes('WEAKENED_ASSERTION')) ? WEAK_REMEDY : REMEDY}`);
				process.exitCode = 1;
			}
		} else console.log('test-integrity: passed');
	}
} catch (e) {
	console.error(`test-integrity: cannot run: ${e.message}`);
	process.exitCode = 2;
}
