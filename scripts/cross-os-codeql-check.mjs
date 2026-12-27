#!/usr/bin/env node
// The cross-OS and CodeQL parity check (#225-C3). Four static classes cost a push each in the v2.6.0 wrap-up, and none of them
// shows on the machine that wrote the code: a single-pass sanitizer CodeQL flags, a junction removed with rmdirSync (Linux
// throws ENOTDIR), a raw temp folder that skips kit-temp, and a "// planted:" bug on a Windows-only fallback that Linux CI
// cannot reach. This reads only the lines a change adds, from the committed copy of each file, so an old file with an old habit
// in it never trips the check.
//   node scripts/cross-os-codeql-check.mjs [<base>] [--root <dir>] [--json]
// <base> defaults to origin/main. The change is <base>...HEAD; each file is read as git show HEAD:<path>, never from the working
// tree, so a dirty tree cannot hide or invent a finding.
// Exit 0 clean, 1 a finding was added, 2 the check could not run (a base git cannot resolve, a diff it cannot read).
// What it does not judge: a regex held in a variable (the call's first argument must be the literal), code a test builds as a
// string, and anything the Linux CI jobs already catch (assertion, mock, copy-list and pin-tag drift).
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { mask } from './spawn-check.mjs';

export { mask };

export const RULES = ['CODEQL_SINGLE_PASS_SANITIZE', 'CROSS_OS_JUNCTION_UNLINK', 'CROSS_OS_RAW_TMPDIR', 'CROSS_OS_PLANTED_WIN32_UNTAGGED'];

const MAX_BUFFER = 64 * 1024 * 1024;
const JS_FILE = /\.(?:mjs|cjs|js)$/;
const TEST_FILE = /^tests\/.+\.(?:mjs|cjs|js)$/;
const TEMP_TEST_EXEMPT = 'tests/kit-temp.test.mjs';
// What a loop must show to count as a convergence loop: it compares the text before and after, or tests what is left.
const CONVERGE = /!==?|\.test\s*\(|\.includes\s*\(|\.indexOf\s*\(/;

class CannotRun extends Error {}

// The git program, started from node's own folder so a git.exe planted in the checkout is not the one found first on Windows.
function git(root, args) {
	const r = spawnSync('git', ['--no-replace-objects', '-C', root, ...args], { cwd: path.dirname(process.execPath), encoding: 'utf8', maxBuffer: MAX_BUFFER, windowsHide: true, timeout: 90000 });
	if (r.error) throw new CannotRun(`git cannot run: ${r.error.message}`);
	return r;
}

function decodeGitQuoted(raw) {
	if (!raw.startsWith('"') || !raw.endsWith('"')) return raw;
	const inner = raw.slice(1, -1);
	const bytes = [];
	const map = { a: 7, b: 8, t: 9, n: 10, v: 11, f: 12, r: 13, '"': 34, '\\': 92 };
	for (let i = 0; i < inner.length; i++) {
		if (inner[i] !== '\\') {
			bytes.push(...Buffer.from(inner[i], 'utf8'));
			continue;
		}
		const next = inner[++i];
		if (next === undefined) throw new CannotRun(`truncated escape in diff path ${raw}`);
		if (next >= '0' && next <= '7') {
			const oct = inner.slice(i, i + 3);
			if (!/^[0-7]{3}$/.test(oct)) throw new CannotRun(`bad octal escape in diff path ${raw}`);
			bytes.push(parseInt(oct, 8));
			i += 2;
		} else if (next === 'u') {
			const hex = inner.slice(i + 1, i + 5);
			if (!/^[0-9a-fA-F]{4}$/.test(hex)) throw new CannotRun(`bad unicode escape in diff path ${raw}`);
			bytes.push(...Buffer.from(String.fromCharCode(parseInt(hex, 16)), 'utf8'));
			i += 4;
		} else if (map[next] !== undefined) {
			bytes.push(map[next]);
		} else {
			throw new CannotRun(`unknown escape \\${next} in diff path ${raw}`);
		}
	}
	return Buffer.from(bytes).toString('utf8');
}

/**
 * The lines a unified diff adds, per file.
 *
 * Args:
 *     diffText: the output of git diff -U0 --no-color
 *
 * Returns:
 *     Map of the new path to a Set of the added line numbers (1-based, in the new file)
 */
export function parseDiff(diffText) {
	const files = new Map();
	let current = null;
	let inHunk = false;
	let plusLeft = 0;
	let minusLeft = 0;
	for (const rawLine of String(diffText).split('\n')) {
		const line = rawLine.replace(/\r$/, '');
		if (inHunk) {
			if (line.startsWith('+') && plusLeft > 0) { plusLeft--; if (plusLeft === 0 && minusLeft === 0) inHunk = false; continue; }
			if (line.startsWith('-') && minusLeft > 0) { minusLeft--; if (plusLeft === 0 && minusLeft === 0) inHunk = false; continue; }
			if (line.startsWith('\\ ')) continue;
			inHunk = false;
		}
		if (line.startsWith('diff --git ')) { current = null; continue; }
		if (line.startsWith('+++ ')) {
			let name = line.slice(4).replace(/\t$/, '');
			if (name === '/dev/null') { current = null; continue; }
			if (name.startsWith('"')) name = decodeGitQuoted(name);
			if (name.startsWith('b/')) name = name.slice(2);
			current = name;
			if (!files.has(current)) files.set(current, new Set());
			continue;
		}
		const m = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/.exec(line);
		if (m && current) {
			minusLeft = m[2] === undefined ? 1 : Number(m[2]);
			const start = Number(m[3]);
			plusLeft = m[4] === undefined ? 1 : Number(m[4]);
			inHunk = plusLeft > 0 || minusLeft > 0;
			for (let k = 0; k < plusLeft; k++) files.get(current).add(start + k);
		}
	}
	return files;
}

const lineStarts = (text) => {
	const starts = [0];
	for (let i = 0; i < text.length; i++) if (text[i] === '\n') starts.push(i + 1);
	return starts;
};
const lineAt = (starts, offset) => {
	let lo = 0;
	let hi = starts.length - 1;
	while (lo < hi) {
		const mid = (lo + hi + 1) >> 1;
		if (starts[mid] <= offset) lo = mid; else hi = mid - 1;
	}
	return lo + 1;
};

// The offset of the bracket that closes the one at `open`, read in the masked text; -1 when it never closes.
function closer(masked, open) {
	let depth = 0;
	for (let k = open; k < masked.length; k++) {
		const c = masked[k];
		if (c === '(' || c === '[' || c === '{') depth++;
		else if (c === ')' || c === ']' || c === '}') { depth--; if (depth === 0) return k; }
	}
	return -1;
}

// The text of a call's first argument, from the original source, up to the comma that ends it at the call's own depth.
function firstArg(src, masked, open, close) {
	let depth = 0;
	for (let k = open + 1; k < close; k++) {
		const c = masked[k];
		if (c === '(' || c === '[' || c === '{') depth++;
		else if (c === ')' || c === ']' || c === '}') depth--;
		else if (c === ',' && depth === 0) return src.slice(open + 1, k);
	}
	return src.slice(open + 1, close);
}

// Every loop in the masked text as { from, to, text }, text being what decides whether it converges: a while's header and body,
// a do-while's body and header, a for's body only (its header's comparison is the counter, not the text).
function loopRegions(masked) {
	const out = [];
	const skipSpace = (k) => { while (k < masked.length && /\s/.test(masked[k])) k++; return k; };
	const bodyEnd = (k) => {
		if (masked[k] === '{') return closer(masked, k);
		let depth = 0;
		for (let j = k; j < masked.length; j++) {
			const c = masked[j];
			if (c === '(' || c === '[' || c === '{') depth++;
			else if (c === ')' || c === ']' || c === '}') { if (depth === 0) return j; depth--; }
			else if (c === ';' && depth === 0) return j;
		}
		return masked.length - 1;
	};
	for (const m of masked.matchAll(/\b(while|for|do)\b/g)) {
		const word = m[1];
		let at = skipSpace(m.index + word.length);
		if (word === 'do') {
			const end = bodyEnd(at);
			if (end < 0) continue;
			let to = end;
			const w = /^\s*while\s*\(/.exec(masked.slice(end + 1));
			let header = '';
			if (w) {
				const open = end + 1 + w[0].length - 1;
				const hc = closer(masked, open);
				if (hc > 0) { to = hc; header = masked.slice(open, hc + 1); }
			}
			out.push({ from: m.index, to, text: `${masked.slice(at, end + 1)}${header}` });
			continue;
		}
		if (masked[at] !== '(') continue;
		const hc = closer(masked, at);
		if (hc < 0) continue;
		const header = masked.slice(at, hc + 1);
		const bs = skipSpace(hc + 1);
		const be = bodyEnd(bs);
		const body = masked.slice(bs, be + 1);
		out.push({ from: m.index, to: be, text: word === 'while' ? `${header}${body}` : body });
	}
	return out;
}

// The tests in a file as { from, to, line, head }: every test( call, its range, and the text from the call to the end of its line.
function testRegions(src, masked, starts) {
	const out = [];
	for (const m of masked.matchAll(/(?<![\w$.])test\s*\(/g)) {
		const open = m.index + m[0].length - 1;
		const to = closer(masked, open);
		if (to < 0) continue;
		const eol = src.indexOf('\n', m.index);
		out.push({ from: m.index, to, line: lineAt(starts, m.index), head: src.slice(m.index, eol < 0 ? src.length : eol) });
	}
	return out;
}

const SANITIZE_ARG = [
	/<!--|--!?>/,
	/<\\?\/?script/i,
	/(?:\\\.|\.)(?:\\\.|\.)\\?[\\/]/,
	/\\\/\\\*|\\\*\\\/|['"`]\/\*|\*\/['"`]/,
];

/**
 * The findings in one file's text, limited to the lines the change adds.
 *
 * Args:
 *     rel: the repo-relative path with forward slashes
 *     src: the committed text of the file
 *     added: Set of the added line numbers
 *
 * Returns:
 *     array of { file, line, rule, why, fix }
 */
export function scanSource(rel, src, added) {
	const found = [];
	if (!JS_FILE.test(rel) || !added || !added.size) return found;
	const masked = mask(src);
	const starts = lineStarts(src);
	const touches = (from, to) => { for (let l = lineAt(starts, from); l <= lineAt(starts, to); l++) if (added.has(l)) return true; return false; };
	const isTest = TEST_FILE.test(rel);
	const tests = isTest ? testRegions(src, masked, starts) : [];
	const add = (offset, rule, why, fix) => found.push({ file: rel, line: lineAt(starts, offset), rule, why, fix });
	const calls = (name, dotted = false) => [...masked.matchAll(new RegExp(dotted ? String.raw`\.\s*${name}\s*\(` : String.raw`(?<![\w$])${name}\s*\(`, 'g'))].map((m) => {
		const open = m.index + m[0].length - 1;
		return { at: m.index, open, close: closer(masked, open) };
	}).filter((c) => c.close > 0);

	// CODEQL_SINGLE_PASS_SANITIZE: one .replace over a pattern whose removal can leave the pattern behind ("<<!-- x -->!-- y -->").
	const loops = loopRegions(masked);
	for (const name of ['replace', 'replaceAll']) {
		for (const c of calls(name, true)) {
			if (!touches(c.at, c.close)) continue;
			const arg = firstArg(src, masked, c.open, c.close);
			if (!SANITIZE_ARG.some((re) => re.test(arg))) continue;
			if (loops.some((l) => l.from <= c.at && c.at <= l.to && CONVERGE.test(l.text))) continue;
			add(c.at, 'CODEQL_SINGLE_PASS_SANITIZE', `.${name}(${arg.trim().slice(0, 50)}) strips a markup, script, ../ or block-comment pattern in one pass, which CodeQL flags (js/incomplete-multi-character-sanitization)`, 'repeat the replace in a loop until the text stops changing (while (prev !== (prev = prev.replace(...)))), or match the whole structure in one pattern');
		}
	}

	if (isTest) {
		const within = (offset) => tests.find((t) => t.from <= offset && offset <= t.to);
		// CROSS_OS_JUNCTION_UNLINK: Windows removes a junction with rmdirSync; Linux has a symlink there and throws ENOTDIR.
		for (const c of calls('rmdirSync')) {
			if (!touches(c.at, c.close)) continue;
			const region = within(c.at);
			const text = region ? src.slice(region.from, region.to + 1) : src;
			if (!/['"`]junction['"`]/.test(text)) continue;
			if (/(?:process\.platform|\bplatform\(\))\s*[!=]==?\s*['"`]win32['"`]/.test(text)) continue;
			add(c.at, 'CROSS_OS_JUNCTION_UNLINK', 'rmdirSync removes a junction here with no process.platform === \'win32\' guard; on Linux the junction is a symlink and rmdirSync throws ENOTDIR', "pick the call by platform: (process.platform === 'win32' ? fs.rmdirSync : fs.unlinkSync)(link)");
		}
		// CROSS_OS_RAW_TMPDIR: a temp folder made outside kitTemp is not the one the kit cleans up or keeps off a short Windows name.
		if (rel !== TEMP_TEST_EXEMPT) {
			for (const c of calls('tmpdir')) {
				if (touches(c.at, c.close)) add(c.at, 'CROSS_OS_RAW_TMPDIR', 'a test reads the raw tmpdir(), which skips kitTemp (its session root, short-name fix and cleanup)', 'use kitTemp.makeTemp(prefix) from project/.claude/kit-temp.cjs');
			}
			for (const c of calls('mkdtempSync')) {
				if (!touches(c.at, c.close)) continue;
				if (/\b(?:TEMP|TMPDIR|TMP)\b/.test(src.slice(c.open, c.close + 1))) add(c.at, 'CROSS_OS_RAW_TMPDIR', 'mkdtempSync builds a folder from the TEMP, TMP or TMPDIR variable, which is unset or different on another OS', 'use kitTemp.makeTemp(prefix) from project/.claude/kit-temp.cjs');
			}
		}
		// CROSS_OS_PLANTED_WIN32_UNTAGGED: a planted bug that drops only a Windows fallback fails on Linux, where the fallback never ran.
		const lines = src.split('\n');
		for (const n of added) {
			const text = lines[n - 1];
			if (text === undefined) continue;
			const m = /^\s*\/\/ planted: (.*)$/.exec(text);
			if (!m) continue;
			// A real comment only: the same line inside a template or string (a fixture) is not a planted tag. The slashes are
			// swapped for ;; and masked again, and ;; survives only where the text was code.
			const slashes = starts[n - 1] + text.indexOf('//');
			if (mask(`${src.slice(0, slashes)};;${src.slice(slashes + 2)}`)[slashes] !== ';') continue;
			let plant = null;
			try { plant = JSON.parse(m[1]); } catch { continue; }
			if (!plant || typeof plant.was !== 'string' || typeof plant.to !== 'string') continue;
			const bar = plant.was.indexOf('||');
			if (bar < 0 || plant.to.includes('||')) continue;
			const lhs = plant.was.slice(0, bar).trim();
			if (!lhs || !plant.to.includes(lhs)) continue;
			if (!/win32|msys|\[a-z\]|\[A-Za-z\]|\$1:|homedir|path\.sep|\\\\\\\\|\.replace\(/i.test(plant.was)) continue;
			if (plant.os === 'win32') continue;
			const offset = starts[n - 1];
			const own = within(offset) || tests.find((t) => t.from > offset);
			if (own && /^test\((['"`])(?:\\.|(?!\1).)*\1,\s*\{[^}\n]*\bwindows:\s*true\b/.test(own.head)) continue;
			add(offset, 'CROSS_OS_PLANTED_WIN32_UNTAGGED', 'a // planted: bug removes only the fallback after || (it keeps the left side), a Windows or MSYS path branch Linux never runs, so the test fails on Linux CI', 'add "os": "win32" to the planted JSON (the Windows job measures it), or plant a bug the left side shows on every OS');
		}
	}
	return found.sort((a, b) => a.line - b.line || (a.rule < b.rule ? -1 : 1));
}

/**
 * Run the four rules over base...HEAD of a repo.
 *
 * Args:
 *     root: the repo folder
 *     base: the ref or commit the change starts from
 *
 * Returns:
 *     array of findings; throws CannotRun when the base or the diff cannot be read
 */
export function check(root, base) {
	if (!base || String(base).startsWith('-')) throw new CannotRun(`the base "${base}" is not a ref or commit`);
	const resolved = git(root, ['rev-parse', '--verify', '--quiet', '--end-of-options', `${base}^{commit}`]);
	if (resolved.status !== 0) throw new CannotRun(`the base ${base} does not resolve to a commit in ${root}`);
	const diff = git(root, ['-c', 'color.diff=false', '-c', 'diff.noprefix=false', '-c', 'core.quotepath=false', 'diff', '-U0', '--no-color', '--no-ext-diff', '--no-textconv', '--no-renames', '--diff-filter=AMT', '--src-prefix=a/', '--dst-prefix=b/', `${resolved.stdout.trim()}...HEAD`, '--']);
	if (diff.status !== 0) throw new CannotRun(`the diff from ${base} cannot be read: ${String(diff.stderr || '').trim().slice(0, 200)}`);
	const found = [];
	for (const [rel, added] of parseDiff(diff.stdout)) {
		if (!JS_FILE.test(rel) || rel.split('/').includes('..')) continue;
		const shown = git(root, ['show', `HEAD:${rel}`]);
		if (shown.status !== 0) throw new CannotRun(`${rel} cannot be read at HEAD: ${String(shown.stderr || '').trim().slice(0, 200)}`);
		found.push(...scanSource(rel, shown.stdout, added));
	}
	return found;
}

export const lineOf = (f) => `${f.file}:${f.line} ${f.rule}\n  WHY: ${f.why}\n  FIX: ${f.fix}`;

/**
 * The command line: node scripts/cross-os-codeql-check.mjs [<base>] [--root <dir>] [--json]
 *
 * Args:
 *     argv: process.argv
 *
 * Returns:
 *     the exit code, 0 clean, 1 findings, 2 could not run
 */
export function main(argv) {
	const args = argv.slice(2);
	const json = args.includes('--json');
	const at = args.indexOf('--root');
	const root = path.resolve(at >= 0 ? String(args[at + 1] || '') : '.');
	const rest = args.filter((a, k) => a !== '--json' && a !== '--root' && !(at >= 0 && k === at + 1));
	if (at >= 0 && !args[at + 1]) { console.error('cross-os-codeql-check: --root needs a folder'); return 2; }
	if (rest.length > 1) { console.error('cross-os-codeql-check: at most one base'); return 2; }
	try {
		const found = check(root, rest[0] || 'origin/main');
		if (json) console.log(JSON.stringify({ ok: found.length === 0, findings: found }));
		else {
			for (const f of found) console.log(lineOf(f));
			console.log(`${found.length} cross-OS or CodeQL finding${found.length === 1 ? '' : 's'} in the added lines`);
		}
		return found.length ? 1 : 0;
	} catch (e) {
		if (!(e instanceof CannotRun)) throw e;
		console.error(`cross-os-codeql-check: ${e.message}`);
		return 2;
	}
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) process.exitCode = main(process.argv);
