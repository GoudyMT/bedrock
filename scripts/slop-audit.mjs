#!/usr/bin/env node
// scripts/slop-audit.mjs (#221-P6, v2.5.2): a read-only report of helpers copied inside one code layer.
//   node scripts/slop-audit.mjs [--root <dir>] [--json]
// The layers are scripts/, user/kit-tools/, user/kit-hooks/, user/skills/, project/.claude/ and project/.agents/; a copy is
// compared only with copies in its own layer, since the kit syncs some files across layers on purpose (user/skills/ to
// project/.agents/, project/.claude/ to user/kit-tools/). tests/ and docs/ folders are never read, nor is a linked file or
// folder. Each .mjs, .cjs and .js file is read with round-zero's lexer, so comments, strings, template text and regex
// literals are blanked; a named function (a declaration, or a const set to an arrow or a function expression) of
// MIN_LINES lines or more and MIN_TOKENS tokens or more is keyed by its name and its code tokens. Two or more files of one
// layer holding the same key are a group: copies that differ only in comments, spacing or literal text group, copies that
// differ in any name or operator do not.
// A twin pair in docs/rule-enforcers.json whose files are byte for byte the same is a synced mirror and counts as one
// file. A group no code calls (a call by name in the defining file, or in any other file read when the function is
// exported) is listed as dead and left to the dead-code audit, never reported here.
// Report only: a run exits 0 whatever it finds and writes nothing (a warning line per group, and a ::warning:: summary
// under GitHub Actions); 2 is a usage error. The cleanup itself is owner-locked work of its own (v2.6.1).
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { lexJs } from './round-zero.mjs';

const LAYERS = ['scripts', 'user/kit-tools', 'user/kit-hooks', 'user/skills', 'project/.claude', 'project/.agents'];
const SKIP_DIRS = new Set(['tests', 'docs', 'node_modules', '.git', 'worktrees']);
const CODE_EXT = /\.(?:mjs|cjs|js)$/;
const MAX_FILE_BYTES = 2 * 1024 * 1024;
const MIN_LINES = 5;
const MIN_TOKENS = 30;
const TWINS_FILE = 'docs/rule-enforcers.json';
const USAGE = 'usage: node scripts/slop-audit.mjs [--root <dir>] [--json]';
const NAME = '[A-Za-z_$][\\w$]*';

function parseArgs(args) {
	const opts = { root: path.join(path.dirname(fileURLToPath(import.meta.url)), '..'), json: false };
	for (let i = 0; i < args.length; i++) {
		if (args[i] === '--json') opts.json = true;
		else if (args[i] === '--root' && args[i + 1] && !args[i + 1].startsWith('--')) opts.root = args[++i];
		else throw new Error(USAGE);
	}
	opts.root = path.resolve(opts.root);
	let st = null;
	try { st = fs.statSync(opts.root); } catch { /* refused below */ }
	if (!st || !st.isDirectory()) throw new Error(`slop-audit: ${opts.root} is not a folder`);
	return opts;
}

// Every code file of one layer, by its repo path, sorted; a link (file, folder or junction) is never followed.
function layerFiles(root, layer) {
	const out = [];
	const visit = (dir) => {
		let entries;
		try { entries = fs.readdirSync(path.join(root, dir), { withFileTypes: true }); } catch { return; }
		for (const e of entries) {
			const rel = `${dir}/${e.name}`;
			if (e.isSymbolicLink()) continue;
			if (e.isDirectory()) { if (!SKIP_DIRS.has(e.name)) visit(rel); } else if (e.isFile() && CODE_EXT.test(e.name)) out.push(rel);
		}
	};
	let st = null;
	try { st = fs.lstatSync(path.join(root, layer)); } catch { return out; }
	if (st.isDirectory()) visit(layer);
	return out.sort();
}

// The twin pairs docs/rule-enforcers.json lists, joined into groups of files that must stay the same.
function twinGroups(root) {
	let doc;
	try { doc = JSON.parse(fs.readFileSync(path.join(root, TWINS_FILE), 'utf8')); } catch { return []; }
	const parent = new Map();
	const find = (x) => { while (parent.get(x) !== x) x = parent.get(x); return x; };
	for (const pair of Array.isArray(doc?.twins) ? doc.twins : []) {
		if (!Array.isArray(pair) || !pair.every((f) => typeof f === 'string')) continue;
		for (const f of pair) if (!parent.has(f)) parent.set(f, f);
		for (const f of pair.slice(1)) parent.set(find(f), find(pair[0]));
	}
	const groups = new Map();
	for (const f of parent.keys()) groups.set(find(f), [...(groups.get(find(f)) || []), f]);
	return [...groups.values()];
}

const sha = (s) => crypto.createHash('sha256').update(s).digest('hex');

// The files of a layer a byte-identical listed twin stands for: [kept, dropped] pairs, the kept file first by name.
function mirrorsIn(root, files, twins) {
	const pairs = [];
	const inLayer = new Set(files);
	for (const group of twins) {
		const byBytes = new Map();
		for (const f of group.filter((g) => inLayer.has(g)).sort()) {
			let bytes;
			try { bytes = fs.readFileSync(path.join(root, f)); } catch { continue; }
			const h = sha(bytes);
			byBytes.set(h, [...(byBytes.get(h) || []), f]);
		}
		for (const same of byBytes.values()) for (const f of same.slice(1)) pairs.push([same[0], f]);
	}
	return pairs;
}

// From the "(" at `open`, the index of its matching ")" in lexed code, or -1.
function closeOf(code, open, a, b) {
	let depth = 0;
	for (let k = open; k < code.length; k++) {
		if (code[k] === a) depth++;
		else if (code[k] === b && --depth === 0) return k;
	}
	return -1;
}

const nextChar = (code, from) => { let k = from; while (k < code.length && /\s/.test(code[k])) k++; return k; };

// The named functions of one lexed file whose body is a block: { name, at, line, lines, key }.
function functionsOf(code) {
	const found = [];
	const breaks = [];
	for (let k = code.indexOf('\n'); k >= 0; k = code.indexOf('\n', k + 1)) breaks.push(k);
	// The 1-based line of an index: one more than the newlines before it.
	const lineOf = (k) => {
		let lo = 0;
		let hi = breaks.length;
		while (lo < hi) { const mid = (lo + hi) >> 1; if (breaks[mid] < k) lo = mid + 1; else hi = mid; }
		return lo + 1;
	};
	const heads = [
		new RegExp(`(?<![\\w$.])(?:async\\s+)?function\\s*\\*?\\s*(${NAME})\\s*\\(`, 'g'),
		new RegExp(`(?<![\\w$.])(?:const|let|var)\\s+(${NAME})\\s*=\\s*(?:async\\s+)?(?:function\\b\\s*\\*?\\s*(?:${NAME})?\\s*)?\\(`, 'g'),
	];
	for (const re of heads) {
		for (const m of code.matchAll(re)) {
			const open = m.index + m[0].length - 1;
			const close = closeOf(code, open, '(', ')');
			if (close < 0) continue;
			let brace = nextChar(code, close + 1);
			// A const set to "(...)" is a function only when "=>" follows (an arrow) or the head said function.
			if (re === heads[1] && !/\bfunction\b/.test(m[0])) {
				if (code.slice(brace, brace + 2) !== '=>') continue;
				brace = nextChar(code, brace + 2);
			}
			if (code[brace] !== '{') continue;
			const end = closeOf(code, brace, '{', '}');
			if (end < 0) continue;
			const name = m[1];
			const tokens = code.slice(open, end + 1).match(/[\p{L}\p{N}_$]+|\S/gu) || [];
			const start = m.index + (m[0].length - m[0].trimStart().length);
			const line = lineOf(start);
			const lines = lineOf(end) - line + 1;
			if (lines < MIN_LINES || tokens.length < MIN_TOKENS) continue;
			found.push({ name, line, lines, key: sha(`${name}\n${tokens.join(' ')}`) });
		}
	}
	return found;
}

// Lexed code with import and export lists and require destructures blanked, so a name there is not counted as a call.
const withoutBindings = (code) => code.replace(/\b(?:import|export)\s*\{[^}]*\}|\b(?:const|let|var)\s*\{[^}]*\}\s*=\s*require\b|\bmodule\s*\.\s*exports\s*=\s*\{[^}]*\}/g, (s) => s.replace(/[^\n]/g, ' '));

const escapeRe = (s) => s.replace(/[\\^$.*+?()[\]{}|]/g, '\\$&');

// Calls of a name: "name(" not after a dot and not its own declaration.
function callsIn(code, name) {
	const re = new RegExp(`(?<![\\w$.])${escapeRe(name)}\\s*\\(`, 'g');
	let n = 0;
	for (const m of code.matchAll(re)) {
		const before = code.slice(Math.max(0, m.index - 40), m.index);
		if (!/\bfunction\s*\*?\s*$/.test(before)) n++;
	}
	return n;
}

function isExported(code, name) {
	const n = escapeRe(name);
	return new RegExp(`\\bexport\\s+(?:default\\s+)?(?:async\\s+)?(?:function\\s*\\*?\\s*|(?:const|let|var)\\s+)${n}(?![\\w$])|\\bexport\\s*\\{[^}]*(?<![\\w$])${n}(?![\\w$])|\\bmodule\\s*\\.\\s*exports\\b[^;]*(?<![\\w$.])${n}(?![\\w$])|\\bexports\\s*\\.\\s*${n}(?![\\w$])`).test(code);
}

/**
 * Audit one tree.
 *
 * Args:
 *     root: the repo folder to read
 *
 * Returns:
 *     { files, groups, dead, mirrors, unread, redundantLines }: groups and dead as { layer, name, lines, callers, sites:
 *     [{ file, line }] }, mirrors as [kept, dropped] file pairs, unread as the files the lexer could not read
 */
export function audit(root) {
	const twins = twinGroups(root);
	const lexed = new Map();
	const unread = [];
	const mirrors = [];
	const perLayer = [];
	for (const layer of LAYERS) {
		const files = layerFiles(root, layer);
		const pairs = mirrorsIn(root, files, twins);
		mirrors.push(...pairs);
		const dropped = new Set(pairs.map(([, f]) => f));
		const kept = [];
		for (const f of files.filter((g) => !dropped.has(g))) {
			let src;
			try {
				if (fs.lstatSync(path.join(root, f)).size > MAX_FILE_BYTES) { unread.push(f); continue; }
				src = fs.readFileSync(path.join(root, f), 'utf8');
			} catch { unread.push(f); continue; }
			const r = lexJs(src);
			if (r.error) { unread.push(f); continue; }
			lexed.set(f, r.code);
			kept.push(f);
		}
		perLayer.push([layer, kept]);
	}
	const calls = new Map([...lexed].map(([f, code]) => [f, withoutBindings(code)]));
	const defines = new Map([...lexed].map(([f, code]) => [f, new Set(functionsOf(code).map((fn) => fn.name))]));
	const groups = [];
	const dead = [];
	for (const [layer, files] of perLayer) {
		const byKey = new Map();
		for (const f of files) {
			for (const fn of functionsOf(lexed.get(f))) byKey.set(fn.key, [...(byKey.get(fn.key) || []), { file: f, ...fn }]);
		}
		for (const sites of byKey.values()) {
			if (new Set(sites.map((s) => s.file)).size < 2) continue;
			const { name, lines } = sites[0];
			let callers = 0;
			for (const s of sites) {
				callers += callsIn(calls.get(s.file), name);
				if (!isExported(lexed.get(s.file), name)) continue;
				for (const [other, code] of calls) if (other !== s.file && !defines.get(other).has(name)) callers += callsIn(code, name);
			}
			const row = { layer, name, lines, callers, sites: sites.map((s) => ({ file: s.file, line: s.line })) };
			(callers > 0 ? groups : dead).push(row);
		}
	}
	const redundantLines = groups.reduce((sum, g) => sum + g.lines * (g.sites.length - 1), 0);
	return { files: lexed.size, groups, dead, mirrors, unread: unread.sort(), redundantLines };
}

export function main(args) {
	let opts;
	try { opts = parseArgs(args); } catch (err) {
		process.stderr.write(`${err.message}\n`);
		return 2;
	}
	let report;
	try { report = audit(opts.root); } catch (err) {
		// Report only: an audit that cannot finish says so and still leaves the job green.
		process.stdout.write(`slop-audit: could not finish (report only): ${err.message}\n`);
		return 0;
	}
	if (opts.json) {
		process.stdout.write(`${JSON.stringify(report, null, 1)}\n`);
		return 0;
	}
	for (const f of report.unread) process.stdout.write(`slop-audit: note: cannot read ${f}\n`);
	for (const g of report.groups) {
		process.stdout.write(`slop-audit: warn: ${g.layer} ${g.name} x${g.sites.length} (${g.lines} lines, ${g.callers} callers): ${g.sites.map((s) => `${s.file}:${s.line}`).join(', ')}\n`);
	}
	const summary = report.groups.length
		? `${report.groups.length} duplicate group(s), ${report.redundantLines} redundant line(s), ${report.files} file(s) scanned (report only)`
		: `clean, ${report.files} file(s) scanned (report only)`;
	process.stdout.write(`slop-audit: ${summary}\n`);
	if (report.groups.length && process.env.GITHUB_ACTIONS === 'true') process.stdout.write(`::warning title=slop-audit::${summary}\n`);
	return 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) process.exitCode = main(process.argv.slice(2));
