#!/usr/bin/env node
// Names which of seven triggers a branch's diff meets, so the plan check can require a Dual-Horizon section when one is
// met. The seven: a new source module, a public export or CLI, a contract or state file, a UI or visual file, a tier-0
// guard or hook file, three or more source files, and a rewrite or port (which also owes a Differential Shadow section).
//   node horizon-trigger.mjs --base <ref> [--label <label>]...
// Prints one JSON line { triggers, labelIgnored } and exits 0. A bugfix label never switches a trigger off: labelIgnored
// only reports that one was given beside a met trigger. Exit 2 on a usage error (no --base, or a --base that starts with
// a dash, which git would read as an option), 1 when git cannot read the diff.
import path from 'node:path';
import { realpathSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import safeSpawn from './safe-spawn.cjs';

const TRIGGERS = ['new-source-module', 'public-export-or-cli', 'contract-or-state', 'ui-or-visual', 'tier0-guard-or-hook', 'multi-file-or-component', 'rewrite-or-port'];
const MULTI_FILE = 3;
const CORE_FILE = /-core\.[a-z]+$/i;
const REWRITE_MIN_LINES = 20;
const REWRITE_SHARE = 0.5;
const SOURCE_EXT = /\.(?:mjs|cjs|js|jsx|ts|tsx|py)$/i;
const UI_EXT = /\.(?:css|scss|html|svg|vue|svelte|jsx|tsx)$/i;
const CONTRACT_FILE = /(?:^|\/)(?:state|contracts|event-log|list-data)\.(?:mjs|cjs)$/;
const GUARD_FILE = /^(?:user\/kit-hooks\/|\.githooks\/|project\/\.githooks\/)|(?:^|\/)guard[^/]*\.(?:mjs|cjs)$/;
const EXPORT_LINE = /^\+\s*(?:export\s*[{*]|export\s|module\.exports\b|exports\.[A-Za-z_$])|^\+#!\/usr\/bin\/env\b/;
const LABEL = /bugfix|fix:/i;

// A file counts as source when it is code and not a test or a note.
const isSource = (f) => SOURCE_EXT.test(f) && !/^(?:tests?|docs)\//.test(f) && !/\.test\.[a-z]+$/i.test(f);

// The diff of the branch since it left base (three dots: the merge base, so a base that moved on adds nothing of its own).
// Names print raw (quotepath off) and with fixed a/ b/ prefixes whatever the user's git config says.
const DIFF_ARGS = ['-c', 'core.quotepath=false', 'diff'];
const PREFIXES = ['--src-prefix=a/', '--dst-prefix=b/'];

// A file header's name: git wraps a name with a quote, a backslash, a tab or a newline in double quotes and C-escapes it.
function unquoteC(s) {
	const bytes = [];
	const SIMPLE = { n: 10, t: 9, r: 13, a: 7, b: 8, f: 12, v: 11 };
	for (let i = 0; i < s.length; i++) {
		const c = s[i];
		if (c !== '\\' || i + 1 >= s.length) { bytes.push(...Buffer.from(c)); continue; }
		const n = s[++i];
		if (/[0-7]/.test(n)) {
			let oct = n;
			while (oct.length < 3 && /[0-7]/.test(s[i + 1] ?? '')) oct += s[++i];
			bytes.push(parseInt(oct, 8) & 255);
		} else if (n in SIMPLE) bytes.push(SIMPLE[n]);
		else bytes.push(...Buffer.from(n));
	}
	return Buffer.from(bytes).toString('utf8');
}

/** The files base...HEAD changed, each with its status letter and the lines it added; or { fault }. */
function changes(root, base) {
	const names = safeSpawn.gitRead(root, [...DIFF_ARGS, '--name-status', '--no-renames', '-z', `${base}...HEAD`, '--'], { encoding: 'utf8', maxBuffer: 1 << 26 });
	if (names.status !== 0) return { fault: String(names.stderr || 'git could not read the diff').trim() };
	const parts = names.stdout.split('\0').filter((x) => x !== '');
	const files = [];
	for (let i = 0; i + 1 < parts.length; i += 2) files.push({ status: parts[i][0], file: parts[i + 1].replace(/\\/g, '/'), added: [] });
	const body = safeSpawn.gitRead(root, [...DIFF_ARGS, ...PREFIXES, '-U0', '--no-color', '--no-renames', `${base}...HEAD`, '--'], { encoding: 'utf8', maxBuffer: 1 << 28 });
	if (body.status !== 0) return { fault: String(body.stderr || 'git could not read the diff').trim() };
	// A "+++ b/<path>" line is a file header only between its "diff --git" line and the first "@@" hunk: below that, a line a file
	// added that happens to read "++ b/..." is content. The header may end in a tab (git adds one after a name with a space).
	let current = null;
	let inHeader = false;
	for (const line of body.stdout.split('\n')) {
		if (line.startsWith('diff --git ')) { inHeader = true; current = null; continue; }
		if (line.startsWith('@@ ')) { inHeader = false; continue; }
		if (inHeader) {
			if (line === '+++ /dev/null') { current = null; continue; }
			const m = /^\+\+\+ (?:"b\/((?:[^"\\]|\\.)*)"|b\/(.+))$/.exec(line);
			if (m) {
				const name = (m[1] !== undefined ? unquoteC(m[1]) : m[2].replace(/[\t\r]+$/, '')).replace(/\\/g, '/');
				current = files.find((f) => f.file === name) || null;
				if (!current) return { fault: `the diff names ${name}, which the file list does not` };
			}
			continue;
		}
		if (current && line.startsWith('+')) current.added.push(line.replace(/\r$/, ''));
		else if (current && line.startsWith('-')) current.removed = (current.removed || 0) + 1;
	}
	// A whole-file rewrite is measured against the file's size at the merge base, read only for an edit big enough to count.
	const big = files.filter((f) => f.status === 'M' && isSource(f.file) && f.removed >= REWRITE_MIN_LINES);
	if (big.length) {
		const mb = safeSpawn.gitRead(root, ['merge-base', base, 'HEAD'], { encoding: 'utf8' });
		if (mb.status !== 0) return { fault: String(mb.stderr || 'git could not find the merge base').trim() };
		for (const f of big) {
			const old = safeSpawn.gitRead(root, ['cat-file', '-p', `${mb.stdout.trim()}:${f.file}`], { encoding: 'utf8', maxBuffer: 1 << 28 });
			if (old.status === 0) f.baseLines = old.stdout.split('\n').length - (old.stdout.endsWith('\n') ? 1 : 0);
		}
	}
	return { files };
}

/** The triggers a set of changed files meets, in TRIGGERS order. */
export function triggersOf(files) {
	const met = new Set();
	const source = files.filter((f) => f.status !== 'D' && isSource(f.file));
	if (source.some((f) => f.status === 'A')) met.add('new-source-module');
	if (source.some((f) => f.added.some((l) => EXPORT_LINE.test(l)))) met.add('public-export-or-cli');
	if (files.some((f) => CONTRACT_FILE.test(f.file))) met.add('contract-or-state');
	if (files.some((f) => f.status !== 'D' && UI_EXT.test(f.file))) met.add('ui-or-visual');
	if (files.some((f) => GUARD_FILE.test(f.file))) met.add('tier0-guard-or-hook');
	if (source.length >= MULTI_FILE) met.add('multi-file-or-component');
	// A port (a source file deleted and re-added under another extension), a new *-core split, or a whole-file rewrite
	// passes its unit tests yet can drift on real inputs, so the plan owes a differential shadow (Weekly #1 O-0).
	const stem = (f) => f.replace(SOURCE_EXT, '');
	const gone = new Set(files.filter((f) => f.status === 'D' && isSource(f.file)).map((f) => stem(f.file)));
	const added = source.filter((f) => f.status === 'A');
	if (added.some((f) => gone.has(stem(f.file)) || CORE_FILE.test(f.file))
		|| source.some((f) => f.status === 'M' && f.removed >= REWRITE_MIN_LINES && f.removed >= REWRITE_SHARE * f.baseLines)) met.add('rewrite-or-port');
	return TRIGGERS.filter((t) => met.has(t));
}

function main(argv) {
	let base;
	const labels = [];
	for (let i = 0; i < argv.length; i++) {
		if (argv[i] === '--base') base = argv[++i];
		else if (argv[i] === '--label') labels.push(String(argv[++i] ?? ''));
	}
	if (typeof base !== 'string' || base === '' || base.startsWith('-')) {
		process.stderr.write('horizon-trigger: --base needs a git ref, and a ref cannot start with a dash\n');
		return 2;
	}
	const got = changes(process.cwd(), base);
	if (got.fault) {
		process.stderr.write(`horizon-trigger: ${got.fault}\n`);
		return 1;
	}
	const triggers = triggersOf(got.files);
	process.stdout.write(`${JSON.stringify({ triggers, labelIgnored: triggers.length > 0 && labels.some((l) => LABEL.test(l)) })}\n`);
	return 0;
}

// Runs only as a command, never when loop.mjs or a test imports it.
const entry = process.argv[1];
if (entry && (() => { try { return realpathSync(path.resolve(entry)) === realpathSync(fileURLToPath(import.meta.url)); } catch { return false; } })()) process.exitCode = main(process.argv.slice(2));
