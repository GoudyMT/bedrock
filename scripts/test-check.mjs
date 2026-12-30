#!/usr/bin/env node
// The test check (T15 Part A, the owner 2026-11-10): holds each test a change adds or edits to the kit's bar for a new
// test (rule:test-value): it fails first, it earns its place, it sits in the right lane, and it is owed at all.
//   node scripts/test-check.mjs <base> [--strict] [--static-only] [--a1-only] [--slice i/n] [--budget <seconds>] [--record <build record>] [--files <csv>]
//   --files <csv> narrows the changed test files to the listed repo-relative paths (a unit's own tests, #225-C1), before
//   A1..A6 read them; an empty, absolute, drive or `..` entry exits 2.
//   --static-only reads the files and runs no test and no mutation, so it answers in under a second; --strict still
//   fails on what it finds.
//   A1 fails first      the change's test files run against the base commit's code: a new test must fail there, on an
//                       assertion. A changed test that passes there adds no catch, and is named. Two pass on the base
//                       by design and are proven on the new code (build 16): a test tagged "// planted: {"file", "was",
//                       "to"}" fails on each bug it names, planted there; a changed test (or one tagged "// renamed
//                       from: <old name>") whose old version fails there was edited because the code changed, and is
//                       listed for the owner as trimmed or adapted. A5 measures a fix test whose file the base lacks on
//                       the commit before its fix. Off Windows, a test marked { windows: true } and a planted bug
//                       tagged "os": "win32" are left to the Windows job, whose part (--windows) measures only those.
//                       The Security Hybrid (Intake #27 U0a): an untagged test that passes on the base and reaches only
//                       general JS is auto-proved when a flip of a line the change made fails it on an assertion; one
//                       that reaches a security or guard path, a non-JS file or no production file still needs the tag.
//   A2 earns its place  the test carries "// why: guards <rule or the owner's decision>", or catches a flip in the
//                       lines the change made (the mutation check, with a map of only these tests). U21: a why line
//                       "doc claim:", "pin:" or "guard proof:" is named as its kind and needs no flip.
//   A3 right lane       a test that needs another machine, a real service, a browser or a live model sits in tests/slow,
//                       and a suite takes test from tests/harness.mjs (where there is one), which the shards split.
//   A4 owed             a change of prose, wiring or removals only, that adds a test, is named.
//   A5 fix ledger       with --record <build record>: each test the record's sweep.fixes names gets its A1 verdict; a
//                       fix whose test does not fail first, or is not added or changed here, is named (K105). An item or
//                       fix row says "none: metadata-only" instead of a test only from 2.2.0 with kit.config.json
//                       buildRecordParity on enforce, and never for a high, critical, security or owner fix.
//   A6 names its use   the test carries one why line: guards rule:<id>, guards the owner's <decision>, or catches
//                       <the real failure> in six words or more, or one of the exempt kinds (doc claim:, pin:, guard
//                       proof:) with six words or more after the colon (tests/test-format.test.mjs holds every test to it).
//   A new test in a file the base lacks fails first when that file cannot load there; a loop that makes tests is one
//   unit, run by its file.
// CI runs it with --strict (K24): exit 1 on any finding but a test the time budget left unmeasured, which is named
// only. Without --strict it reports and exits 0. Exit 2: it could not run.
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import kitTemp from '../project/.claude/kit-temp.cjs';

const { makeTemp, removeTemp } = kitTemp;
const HERE = path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1'));
const git = (cwd, ...a) => spawnSync('git', a, { cwd, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
const TEST_FILE = /^tests\/.*\.test\.mjs$/;
// The --files list as a set of repo-relative forward-slash paths, or { error } naming the bad entry (#225-C1): an empty
// list or entry, an absolute or drive path, or a `..` segment is refused, never read as "every test".
export function scopeFiles(files) {
	if (!Array.isArray(files) || files.length === 0) return { error: '--files takes a non-empty list of test files' };
	const out = new Set();
	for (const raw of files) {
		const rel = typeof raw === 'string' ? raw.trim().replace(/\\/g, '/').replace(/^(\.\/)+/, '') : '';
		if (!rel) return { error: '--files takes a non-empty list of test files (an entry is empty)' };
		if (path.isAbsolute(rel) || rel.startsWith('/') || /^[A-Za-z]:/.test(rel)) return { error: `--files takes repo-relative paths, got ${JSON.stringify(rel)}` };
		if (rel.split('/').includes('..')) return { error: `--files takes paths inside the repo, got ${JSON.stringify(rel)}` };
		out.add(rel);
	}
	return out;
}
// A planted bug goes only into a source file inside the temp checkout (R2-F4): a relative path with no `..`, no link,
// that still resolves inside the checkout, and never a test file, which could plant its own bug and pass vacuously.
// Returns the absolute path, or null when the tag is refused.
function plantPath(at, file) {
	const rel = typeof file === 'string' ? file.replace(/\\/g, '/') : '';
	if (!rel || path.isAbsolute(rel) || /^[A-Za-z]:/.test(rel) || rel.split('/').includes('..') || TEST_FILE.test(rel.replace(/^\.\//, ''))) return null;
	const src = path.resolve(at, rel);
	try {
		if (fs.lstatSync(src).isSymbolicLink()) return null;
		const top = fs.realpathSync.native(at);
		const real = path.relative(top, fs.realpathSync.native(src));
		if (!real || real.startsWith('..') || path.isAbsolute(real) || TEST_FILE.test(real.replace(/\\/g, '/'))) return null;
	} catch {
		// A file that is not there is named by the caller as planted text not found.
	}
	return src;
}
// What a large test needs (rule:test-lanes): another host, a browser, a live model.
// An import that takes test itself (or it) from node:test; a hook such as after or before is no test.
const OWN_TEST = /^import\s+(?:[A-Za-z_$][\w$]*\s*(?:,\s*)?|(?:[A-Za-z_$][\w$]*\s*,\s*)?\{(?:[^}]*,)?\s*(?:test|it)\b[^}]*\}\s*)from\s*(['"])node:test\1/;
// A URL only counts where a call reaches it: a test of a pattern names hosts in strings it never visits.
const LARGE = /\b(fetch|https?\.(get|request)|goto)\(\s*['"`]https?:\/\/(?!127\.0\.0\.1|localhost|\[::1\])[a-z0-9.-]+\.[a-z]{2,}|\b(playwright|puppeteer|chromium\.launch)\b|ANTHROPIC_API_KEY|\bclaude(\.exe)?['"]?\s*,\s*\[\s*['"]-p['"]/i;

// The top-level test parse and the why rule live in the kit's hook folder, so the edit fence and handoff-gate judge the
// same rule this check does (K368, U21).
import whyRule from '../user/kit-hooks/why-rule.cjs';
// Intake #27 U0a: the Security Hybrid's route table and auto-proof live in unit-check.mjs, so both tools route alike.
import { autoProveForTest, proofRoute } from '../user/kit-tools/unit-check.mjs';
import { changedLines } from './mutation-check.mjs';

const { NAMED, LOOP, headOf, whyFault, tests, codeLines, loadRuleIndex } = whyRule;
export { whyFault, tests, proofRoute };

/**
 * Whether a test's new version only loses lines of its old one (its name aside): each code line it keeps is an old
 * line, in the old order, and at least one is gone. A line edited in place is not a loss.
 *
 * Args:
 *     oldBody: the test's text on the base
 *     newBody: its text now
 *
 * Returns:
 *     true when the new version is the old one less some lines
 */
export function removedOnly(oldBody, newBody) {
	const lines = (b) => b.split('\n').filter((l) => !/^\s*\/\//.test(l)).map((l) => l.trim().replace(NAMED, 'test(""')).filter(Boolean);
	const [was, now] = [lines(oldBody), lines(newBody)];
	let i = 0;
	for (const l of now) { while (i < was.length && was[i] !== l) i++; if (i === was.length) return false; i++; }
	return now.length < was.length;
}

const ALLOWLIST_ENV_KEYS = Object.freeze(['PATH', 'SYSTEMROOT', 'COMSPEC', 'PATHEXT', 'WINDIR', 'NODE_ENV']);

/**
 * Strict allowlist environment for isolated --a1-only execution (Intake #182 M4, NG #388).
 */
export function buildAllowlistEnv(extra = {}, baseEnv = process.env, tempHome = null) {
	const out = {};
	const wanted = new Set(ALLOWLIST_ENV_KEYS);
	for (const [k, v] of Object.entries(baseEnv || {})) {
		if (v === undefined) continue;
		const up = k.toUpperCase();
		if (wanted.has(up)) out[up] = String(v);
	}
	if (tempHome) {
		const iso = path.resolve(tempHome);
		out.HOME = iso;
		out.USERPROFILE = iso;
		out.TMP = iso;
		out.TEMP = iso;
		out.APPDATA = iso;
		out.LOCALAPPDATA = iso;
		out.XDG_CONFIG_HOME = iso;
	}
	out.GIT_CONFIG_NOSYSTEM = '1';
	out.GIT_CONFIG_GLOBAL = '/dev/null';
	out.GIT_TERMINAL_PROMPT = '0';
	out.GIT_CONFIG_COUNT = '1';
	out.GIT_CONFIG_KEY_0 = 'credential.helper';
	out.GIT_CONFIG_VALUE_0 = '';
	for (const [k, v] of Object.entries(extra || {})) {
		if (v !== undefined) out[k] = String(v);
	}
	return out;
}

/**
 * Bulk-read base commit blobs in a single `git --no-replace-objects cat-file --batch` call (Intake #182 M4).
 */
export function batchReadBaseBlobs(root, baseSha, relPaths) {
	const out = new Map();
	const wanted = [...new Set((relPaths || []).map((p) => String(p).replace(/\\/g, '/').replace(/^\.\//, '')).filter(Boolean))];
	if (!wanted.length) return out;
	const listed = git(root, '--no-replace-objects', 'ls-tree', '-r', '-z', '--full-tree', baseSha, '--', ...wanted);
	if (listed.status !== 0) return out;
	const rows = listed.stdout.split('\0')
		.map((row) => /^100(?:644|755) blob ([0-9a-f]+)\t([\s\S]+)$/.exec(row))
		.filter(Boolean);
	if (!rows.length) return out;
	const batch = spawnSync('git', ['--no-replace-objects', 'cat-file', '--batch'], {
		cwd: root,
		input: rows.map((m) => `${m[1]}\n`).join(''),
		maxBuffer: 128 * 1024 * 1024,
		windowsHide: true,
	});
	if (batch.status !== 0 || !Buffer.isBuffer(batch.stdout)) return out;
	let at = 0;
	for (const [, , rel] of rows) {
		const eol = batch.stdout.indexOf(10, at);
		if (eol < 0) break;
		const size = Number(batch.stdout.toString('latin1', at, eol).split(' ')[2]);
		if (!Number.isInteger(size) || size < 0 || eol + 1 + size > batch.stdout.length) break;
		out.set(rel, batch.stdout.subarray(eol + 1, eol + 1 + size).toString('utf8'));
		at = eol + 2 + size;
	}
	return out;
}

// Run some tests of some files in a folder, one file at a time, so every result is keyed by its own file ("<file>::
// <name>"): the build 14 sweep found a passing test that took a red result of the same name from another file. Returns
// the keys that went red (true on an assertion), .seen (every key with a result) and, when a file ran past the time
// left or never started, .cut (the keys that have a result). A file that could not load is keyed "file:<file>".
function run(dir, keys, env, left, { allowlistEnv = false, tempHome = null } = {}) {
	const red = new Map();
	red.seen = new Set();
	red.why = new Map();
	let cut = false;
	const { NODE_TEST_CONTEXT: _c, KIT_SHARD: _s, KIT_MAP_DIR: _m, KIT_MAP_TEST: _t, KIT_RUN_AT: _a, ...base } = process.env;
	// TAP writes a Windows path with each backslash doubled.
	const slash = (s) => s.replace(/\\\\/g, '\\').replace(/\\/g, '/');
	for (const f of [...new Set(keys.map((k) => k.slice(0, k.indexOf('::'))))]) {
		// One read of the time left: a second could land on 0, which spawnSync reads as no limit (the K95 sweep).
		const ms = Math.min(600000, left());
		if (ms <= 0) { cut = true; continue; }
		const only = path.join(dir, '.test-check-only.json');
		fs.writeFileSync(only, JSON.stringify(keys.filter((k) => k.startsWith(`${f}::`))));
		const abs = path.join(dir, f);
		const childEnv = allowlistEnv
			? buildAllowlistEnv({ ...env, KIT_ONLY: only, KIT_REPO: dir, KIT_MAP_OFF: '1' }, base, tempHome || (env && env.KIT_CLAUDE_HOME) || null)
			: { ...base, ...env, KIT_ONLY: only, KIT_REPO: dir, KIT_MAP_OFF: '1' };
		const r = spawnSync(process.execPath, ['--test', '--test-reporter=tap', '--test-concurrency=1', abs], { cwd: dir, encoding: 'utf8', timeout: ms, killSignal: 'SIGKILL', maxBuffer: 64 * 1024 * 1024, env: childEnv });
		const out = String(r.stdout || '');
		// Stopped early (the budget, or output past the buffer): the tests with a result keep it, the rest are named as
		// not checked (the K95 sweep: every test was named so, and the finished ones' findings were lost).
		if (r.error) cut = true;
		const isFile = (name) => slash(name) === slash(abs);
		// TAP writes a backslash or # in a test's name with a backslash before it (PR 52: "cd\" read as never run).
		const plain = (name) => name.replace(/\\([\\#])/g, '$1');
		for (const m of out.matchAll(/^(?:not ok|ok) \d+ - (.*?)(?: # .*)?$/gm)) if (!isFile(m[1])) red.seen.add(`${f}::${plain(m[1])}`);
		// Each top-level "not ok <n> - <name>" with its YAML block up to the next result line.
		for (const m of out.matchAll(/^not ok \d+ - (.*?)(?: # .*)?\n([\s\S]*?)(?=^(?:ok|not ok) \d+ - |^1\.\.|(?![\s\S]))/gm)) {
			// A file that could not load (an import the base lacks), or ended non-zero, fails as a whole under its own path;
			// K148 keeps the module it could not find, so the check names that cause once.
			if (isFile(m[1])) {
				red.set(`file:${f}`, false);
				// Node writes the load error as comment lines before the file's result, not inside its block.
				// The build 19 sweep: only the loader's own line counts (ERR_MODULE_NOT_FOUND ... imported from), on one line, as
				// path characters, so a test file cannot print markup or a forged line into the step summary through it; the
				// copy's folder is taken off as written and as the file system resolves it.
				// K170 (the S1 replay of 1.45.0): a require() the base cannot satisfy is the loader's own line too, followed by
				// its require stack.
				const miss = `${out}\n${r.stderr || ''}`.match(/ERR_MODULE_NOT_FOUND\]?:? Cannot find (module|package) '([\w./\\@~:+-]+)' imported from /)
					|| `${out}\n${r.stderr || ''}`.match(/Error: Cannot find (module) '([\w./\\@~:+-]+)'\r?\n[#\s]*Require stack:/);
				if (miss) {
					let real = dir;
					try { real = fs.realpathSync.native(dir); } catch { /* as given */ }
					let name = [dir, real].reduce((s, d) => s.replace(new RegExp(`^${slash(d).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}/`, 'i'), ''), slash(miss[2]));
					// A require() names the module as the file wrote it; a relative one is named from the repo, as an import is.
					if (/^\.\.?\//.test(name)) name = path.posix.normalize(path.posix.join(path.posix.dirname(slash(f)), name));
					red.why.set(f, miss[1] === 'package' ? `the package ${name}` : name);
				}
			}
			else red.set(`${f}::${plain(m[1])}`, /ERR_ASSERTION|AssertionError/.test(m[2]));
		}
	}
	if (cut) red.cut = new Set(red.seen);
	return red;
}

/**
 * The names of the tests that run in every test file under a folder: each test( at the margin with a literal name, less
 * a test marked skip or todo and less a line inside a block comment (E-4). A test.skip( or test.todo( is no test( call, and
 * a line comment never starts with test(, so neither reaches the match.
 *
 * Args:
 *     dir: the tests folder
 *
 * Returns:
 *     [name] in file order
 */
export function executingNames(dir) {
	const out = [];
	const walk = (d) => {
		let es = [];
		try { es = fs.readdirSync(d, { withFileTypes: true }); } catch { return; }
		for (const e of es.sort((a, b) => (a.name < b.name ? -1 : 1))) {
			const p = path.join(d, e.name);
			if (e.isDirectory()) { if (e.name !== 'node_modules') walk(p); } else if (/\.test\.mjs$/.test(e.name)) {
				let text = '';
				try { text = fs.readFileSync(p, 'utf8'); } catch { continue; }
				// A line whose masked copy does not open with test( sits in a comment or a string.
				const code = codeLines(text.split('\n'));
				for (const m of text.matchAll(/^test\(\s*(['"`])((?:\\.|(?!\1)[^\\\n])*)\1([^\n]*)/gm)) {
					if (!code[text.slice(0, m.index).split('\n').length - 1].startsWith('test(')) continue;
					const opt = /^\s*,\s*\{([^}]*)\}/.exec(m[3]);
					if (opt && /\b(skip|todo)\s*:\s*(?!false\b)/.test(opt[1])) continue;
					out.push(m[2]);
				}
			}
		}
	};
	walk(dir);
	return out;
}

let cliStaticOnly = false;
let cliA1Only = false;

// What a record says instead of a test for release metadata (RETRO-G1 M3). The build record check holds the rest: the
// files it covers, the base's own setting and the local rollback switch.
const META_ONLY = 'none: metadata-only';
const ROLLBACK_FILE = 'build-record-parity-rollback.json';
const ROLLBACK_MAX_BYTES = 4096;

// The local rollback switch, read as build-record.mjs reads it: a small plain file opened without following a link.
// Anything else there counts as rolled back.
function rolledBack(root) {
	const common = git(root, 'rev-parse', '--git-common-dir');
	if (common.status !== 0) return true;
	const at = path.join(path.resolve(root, common.stdout.trim()), ROLLBACK_FILE);
	try {
		if (!fs.lstatSync(at).isFile()) return true;
	} catch (e) {
		return e.code !== 'ENOENT';
	}
	let fd = null;
	try {
		fd = fs.openSync(at, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0));
		const st = fs.fstatSync(fd);
		if (!st.isFile() || st.size > ROLLBACK_MAX_BYTES) return true;
		const buf = Buffer.alloc(st.size);
		fs.readSync(fd, buf, 0, st.size, 0);
		return JSON.parse(buf.toString('utf8'))?.rollback !== false;
	} catch {
		return true;
	} finally {
		if (fd !== null) fs.closeSync(fd);
	}
}

// With a base, the base's own kit.config.json must say enforce too, so a pull request cannot switch the mode on for itself.
function metaOnlyOpen(root, version, base) {
	const [major, minor] = String(version).split('.').map(Number);
	if (!(major > 2 || (major === 2 && minor >= 2))) return false;
	const on = (raw) => {
		const parity = JSON.parse(raw)?.buildRecordParity;
		return parity?.mode === 'enforce' && parity.rollback === false;
	};
	try {
		if (base) {
			const shown = git(root, '--no-replace-objects', 'show', `${base}:kit.config.json`);
			if (shown.status !== 0 || !on(shown.stdout)) return false;
		}
		return on(fs.readFileSync(path.join(root, 'kit.config.json'), 'utf8')) && !rolledBack(root);
	} catch { return false; }
}

export function check(root, base, { strict = false, slice = null, budget = null, record = null, items = [], version = null, sweepCommit = null, windowsPart = false, mustCoverIds = [], staticOnly = false, a1Only = false, allowlistEnv = false, files = null } = {}) {
	staticOnly = staticOnly || cliStaticOnly;
	a1Only = a1Only || cliA1Only;
	const useAllowlistEnv = Boolean(allowlistEnv || a1Only);
	const scoped = files === null ? null : scopeFiles(files);
	if (scoped !== null && !(scoped instanceof Set)) return { code: 2, text: `test check: ${scoped.error}` };
	if (staticOnly && a1Only) return { code: 2, text: 'test check: --a1-only and --static-only cannot be combined' };
	// K95 (build 12): a step that would run past the budget is not started or is stopped, and its tests are named.
	const deadline = budget === null ? Infinity : Date.now() + budget;
	const left = () => Math.max(0, deadline - Date.now());
	let deadlineHit = false;
	const say = (s) => process.stderr.write(`test check: ${s}\n`);
	const findings = [];
	const note = (key, rule, text, spot) => findings.push({ key, rule, text, spot });
	// Where a test that does not fail first sits, what to add and how to run its suite alone, in one short line.
	const spotOf = (t) => {
		const lines = fs.readFileSync(path.join(root, t.file), 'utf8').split('\n');
		const at = lines.findIndex((l) => l.startsWith('test(') && l.includes(t.name)) + 1 || 1;
		const line = (only) => `      ${t.file}:${at}: make it fail first, or tag it "// planted: {\\"file\\", \\"was\\", \\"to\\"}"; rerun: node --test ${only}${t.file}`;
		const named = /^[\w .,:-]+$/.test(t.name) ? line(`--test-name-pattern "${t.name}" `) : '';
		return named && Buffer.byteLength(named) <= 250 ? named : line('').slice(0, 250);
	};
	const baseSha = git(root, 'rev-parse', '--verify', '--end-of-options', `${base}^{commit}`).stdout.trim();
	if (!/^[0-9a-f]{40,64}$/.test(baseSha)) return { code: 2, text: `test check: base "${base}" is not a commit` };
	const changed = git(root, 'diff', '--name-status', '--no-renames', `${baseSha}...HEAD`).stdout.split('\n').filter(Boolean).map((l) => l.split('\t'));
	// #225-C1: with --files, only the listed test files are read by A1..A6 (the rest of the change is left to the full run).
	const testFiles = changed.filter(([s, f]) => s !== 'D' && TEST_FILE.test(f) && (scoped === null || scoped.has(f))).map(([, f]) => f);
	// A copy of the repo at a commit, with this change's test files and the harness laid over it.
	const checkoutAt = (dir, sha) => {
		const c = git(path.dirname(dir), 'clone', '--quiet', '--no-hardlinks', '--no-checkout', root, dir);
		const co = c.status === 0 ? git(dir, '-c', 'advice.detachedHead=false', 'checkout', '--quiet', sha === 'HEAD' ? git(root, 'rev-parse', 'HEAD').stdout.trim() : sha) : c;
		if (co.status === 0) {
			for (const f of new Set([...testFiles, 'tests/harness.mjs'])) {
				fs.mkdirSync(path.dirname(path.join(dir, f)), { recursive: true });
				fs.copyFileSync(path.join(root, f), path.join(dir, f));
			}
		}
		return co;
	};
	// The Security Hybrid's proof of untagged tests that pass on the base, by key: a HEAD copy is mapped for these tests
	// alone (V8 coverage through test-run.mjs --map), and each test's reached files are routed and, on the auto route, its
	// reached lines this change made are flipped until one fails it on an assertion. A map that cannot be made proves none.
	const securityHybrid = (list) => {
		const out = new Map();
		const at = makeTemp('test-check-auto-');
		const home = makeTemp('test-check-home-');
		const onlyDir = makeTemp('test-check-only-');
		try {
			const ms = left();
			const headSha = git(root, 'rev-parse', 'HEAD').stdout.trim();
			const cl = ms > 0 ? git(path.dirname(at), 'clone', '--quiet', '--no-hardlinks', '--no-checkout', root, at) : { status: 1 };
			const co = cl.status === 0 ? git(at, '-c', 'advice.detachedHead=false', 'checkout', '--quiet', headSha) : cl;
			if (ms <= 0 || co.status !== 0) return out;
			const onlyFile = path.join(onlyDir, 'only.json');
			fs.writeFileSync(onlyFile, JSON.stringify(list.map((t) => t.key)));
			const { NODE_TEST_CONTEXT: _c, KIT_SHARD: _s, KIT_MAP_DIR: _m, KIT_MAP_TEST: _t, KIT_RUN_AT: _a, KIT_ONLY: _o, ...env } = process.env;
			const mapped = spawnSync(process.execPath, [path.join(HERE, 'test-run.mjs'), '--map', '--shards', '1', '--only', onlyFile, ...new Set(list.map((t) => t.file))], { cwd: at, encoding: 'utf8', killSignal: 'SIGKILL', maxBuffer: 64 * 1024 * 1024, env: { ...env, KIT_CLAUDE_HOME: home, CLAUDE_CONFIG_DIR: home }, ...(budget === null ? {} : { timeout: ms }) });
			let map;
			try { map = mapped.status === 0 ? JSON.parse(fs.readFileSync(path.join(at, 'tests', '.map.json'), 'utf8')).tests : null; } catch { map = null; }
			if (!map) return out;
			const scope = changedLines(root, baseSha) || {};
			for (const t of list) {
				if (left() <= 0) break;
				const lines = map[t.key]?.lines || {};
				const reached = Object.keys(lines);
				const only = Object.fromEntries(reached.map((f) => [f, new Set(lines[f].filter((n) => scope[f] instanceof Set && scope[f].has(n)))]));
				out.set(t.key, autoProveForTest(at, t.file, t.name, reached, only));
			}
		} finally {
			removeTemp(at);
			removeTemp(home);
			removeTemp(onlyDir);
		}
		return out;
	};
	const proven = [];
	let newOrChanged = [];
	// A test whose only change is its comment lines (a why line added) adds no catch to prove: it gets A6 only (the
	// build 14 PR: 38 retagged tests were held to fail first again).
	const retagged = [];
	const codeOf = (b) => b.split('\n').filter((l) => !/^\s*\/\//.test(l)).join('\n');
	// T10 (build 17): a test moved word for word out of another test file (a file split) is no new test. It counts as
	// moved only when that file held it on the base and holds it no more; a copy left in both is new.
	const moved = [];
	let baseTests = null;
	// The build 17 sweep: and only when every line of its new file outside the tests (imports, helpers, stand-ins) is a
	// line of the old one, so a copy whose file makes it run differently is checked as new.
	const outside = (text, found) => { let t = String(text); for (const b of found.values()) t = t.replace(b, ''); return new Set(t.split('\n').map((l) => l.trim()).filter((l) => l && !l.startsWith('//'))); };
	const baseText = new Map();
	const movedFrom = (f, name, body) => {
		if (!baseTests) {
			baseTests = new Map();
			// Batch-read all base test blobs in a single cat-file --batch call so --static-only stays fast on large repos (#169).
			const listed = git(root, 'ls-tree', '-r', '-z', baseSha, '--', 'tests');
			const rows = (listed.status === 0 ? listed.stdout : '').split('\0')
				.map((row) => /^100(?:644|755) blob ([0-9a-f]+)\t([\s\S]+)$/.exec(row))
				.filter((m) => m && TEST_FILE.test(m[2]));
			if (rows.length) {
				const batch = spawnSync('git', ['--no-replace-objects', 'cat-file', '--batch'], {
					cwd: root,
					input: rows.map((m) => `${m[1]}\n`).join(''),
					maxBuffer: 128 * 1024 * 1024,
					windowsHide: true,
				});
				if (batch.status === 0 && Buffer.isBuffer(batch.stdout)) {
					let at = 0;
					for (const [, , g] of rows) {
						const eol = batch.stdout.indexOf(10, at);
						if (eol < 0) break;
						const size = Number(batch.stdout.toString('latin1', at, eol).split(' ')[2]);
						if (!Number.isInteger(size) || size < 0 || eol + 1 + size > batch.stdout.length) break;
						const t = batch.stdout.subarray(eol + 1, eol + 1 + size).toString('utf8');
						baseText.set(g, t);
						baseTests.set(g, tests(t));
						at = eol + 2 + size;
					}
				}
			}
		}
		const text = fs.readFileSync(path.join(root, f), 'utf8');
		const mine = outside(text, tests(text));
		for (const [g, was] of baseTests) {
			if (g === f || was.get(name) !== body) continue;
			const theirs = outside(baseText.get(g), was);
			if ([...mine].some((l) => !theirs.has(l))) continue;
			let now = '';
			try { now = fs.readFileSync(path.join(root, g), 'utf8'); } catch { /* the file is gone */ }
			if (!tests(now).has(name)) return g;
		}
		return null;
	};
	const baseChangedBlobs = batchReadBaseBlobs(root, baseSha, testFiles);
	for (const f of testFiles) {
		const now = tests(fs.readFileSync(path.join(root, f), 'utf8'));
		const onBase = baseChangedBlobs.has(f);
		const was = tests(onBase ? baseChangedBlobs.get(f) : '');
		for (const name of now.twice) note(`${f}::${name}`, 'A1', 'two tests in this file share the name: the check reads only the last, so give each its own');
		if (/^\s*(describe|suite|it)\(/m.test(fs.readFileSync(path.join(root, f), 'utf8'))) note(f, 'A1', 'a describe, suite or it block: the check reads only test() at the margin, so the tests inside go unchecked');
		for (const [name, body] of now) {
			if (was.get(name) === body) continue;
			if (!was.has(name)) { const g = movedFrom(f, name, body); if (g) { moved.push(`    moved ${f}::${name}: from ${g}`); continue; } }
			if (was.has(name) && codeOf(was.get(name)) === codeOf(body)) { retagged.push({ key: `${f}::${name}`, body }); continue; }
			// A loop's tests are named at run time: its pattern, the written name with each ${...} read as any text.
			const loop = now.loops.has(name) ? new RegExp(`^${name.split(/\$\{[^}]*\}/).map((p) => p.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('.*?')}$`) : null;
			// The version this test replaces: its own on the base, or the one it names as renamed from (gone from the file now).
			const from = (/^\s*\/\/ renamed from: (.+?)\s*$/m.exec(headOf(body)) || [])[1];
			const old = was.has(name) ? { name, body: was.get(name) } : from && was.has(from) && !now.has(from) ? { name: from, body: was.get(from) } : null;
			// A new name over the same code is no new test (PR 52): its why line is all there is to check.
			const untitled = (b) => codeOf(b).replace(NAMED, 'test(""');
			if (old && untitled(old.body) === untitled(body)) { retagged.push({ key: `${f}::${name}`, body }); continue; }
			newOrChanged.push({ key: `${f}::${name}`, file: f, name, body, isNew: !was.has(name), newFile: !onBase, loop, old });
		}
	}
	// The keys a run gave this test: its own, or each name its loop made in its own file, less the names a plain test of
	// that file has (the build 14 sweep: a loop's pattern took another test's red result).
	const plainNames = new Map(testFiles.map((f) => [f, new Set([...tests(fs.readFileSync(path.join(root, f), 'utf8')).keys()])]));
	const namesOf = (t, seen) => (t.loop
		? [...seen].filter((k) => k.startsWith(`${t.file}::`) && t.loop.test(k.slice(t.file.length + 2)) && !plainNames.get(t.file).has(k.slice(t.file.length + 2)))
		: [t.key].filter((k) => seen.has(k)));
	// A slice (i/n) takes every n-th changed test, in key order, so a PR that changes many tests is checked on several
	// machines at once instead of timing out on one (K13, the 1.27.0 build: 616 changed tests ran past 15 minutes).
	const allKeys = new Set(newOrChanged.map((t) => t.key));
	const allNew = newOrChanged.filter((t) => t.isNew && !t.old);
	if (slice) newOrChanged = newOrChanged.sort((a, b) => (a.key < b.key ? -1 : 1)).filter((_, k) => k % slice.n === slice.i);
	// The owner, 2026-11-18: what only Windows can show is measured on Windows. A test marked { windows: true } is
	// skipped elsewhere, and a planted bug tagged "os": "win32" shows only there. Off Windows each is left to the Windows
	// job and named; that job's part (--windows) measures them and nothing else.
	const plantsOf = (t) => [...headOf(t.body).matchAll(/^\s*\/\/ planted: (.*)$/gm)].map((m) => {
		try { const p = JSON.parse(m[1]); if (p && [p.file, p.was, p.to].every((x) => typeof x === 'string' && x)) return p; } catch { /* named below */ }
		return null;
	});
	const onWindows = process.platform === 'win32';
	const windowsOnly = (t) => /^test\((['"`])(?:\\.|(?!\1).)*\1,\s*\{[^}\n]*\bwindows:\s*true\b/m.test(t.body);
	const forWindows = (t) => windowsOnly(t) || plantsOf(t).some((p) => p && p.os === 'win32');
	const leftToWindows = [];
	if (windowsPart) newOrChanged = newOrChanged.filter(forWindows);
	else if (!onWindows) {
		for (const t of newOrChanged.filter(windowsOnly)) leftToWindows.push(`    left to the Windows job ${t.key}: it runs only on Windows`);
		newOrChanged = newOrChanged.filter((t) => !windowsOnly(t));
	}
	if (!windowsPart && !a1Only) {
		// A4: a change with no code in it, that still adds a test.
		const code = changed.filter(([s, f]) => s !== 'D' && !TEST_FILE.test(f) && /\.(c?js|mjs|sh)$|^(project\/)?\.githooks\//.test(f));
		if (!code.length) for (const t of newOrChanged.filter((x) => x.isNew)) note(t.key, 'A4', 'a test added by a change of prose, wiring or removals only: is it owed?');
		// A3: the right lane, by what the test needs.
		for (const t of newOrChanged) if (LARGE.test(t.body) && !t.file.startsWith('tests/slow/')) note(t.key, 'A3', 'needs another machine, a real service, a browser or a model: it belongs in tests/slow');
		// A3 too: a suite with its own node:test takes no part in the shards. Read once, by the first slice.
		for (const f of fs.existsSync(path.join(root, 'tests', 'harness.mjs')) && (!slice || slice.i === 0) ? testFiles : []) {
			const lines = fs.readFileSync(path.join(root, f), 'utf8').split('\n');
			const code = codeLines(lines);
			const own = lines.some((l, k) => /^import\b/.test(code[k]) && OWN_TEST.test(lines.slice(k, k + 8).join('\n')));
			if (own) note(f, 'A3', `takes test from 'node:test': import it from '${path.posix.relative(path.posix.dirname(f), 'tests/harness.mjs').replace(/^(?!\.)/, './')}', or the shards cannot split this suite`);
		}
	}
	if (newOrChanged.length && !staticOnly) {
		// A1: the change's test files on the base commit's code.
		say(`A1: ${newOrChanged.length} test(s) on the base commit, ${budget === null ? 'no time budget' : `${Math.round(left() / 1000)} s of the budget left`}`);
		kitTemp.sessionRoot();
		const copy = makeTemp('test-check-');
		const home = makeTemp('test-check-home-');
		const pending = [];
		try {
			const co = checkoutAt(copy, baseSha);
			if (co.status !== 0) return { code: 2, text: `test check: could not make the base copy: ${co.stderr}` };
			// A loop is run by its whole file: the harness takes exact names, and a loop's names exist only at run time.
			const keys = [...new Set(newOrChanged.map((t) => (t.loop ? `${t.file}::*` : t.key)))];
			const red = run(copy, keys, { KIT_CLAUDE_HOME: home, CLAUDE_CONFIG_DIR: home }, left, { allowlistEnv: useAllowlistEnv, tempHome: home });
			if (red.cut) deadlineHit = true;
			for (const t of newOrChanged) {
				const names = namesOf(t, red.seen);
				const reds = names.filter((n) => red.has(n));
				// A loop named only by placeholders would match every test of its file.
				if (t.loop && !t.name.replace(/\$\{[^}]*\}/g, '').trim()) note(t.key, 'A1', 'not checked: a loop named only by placeholders');
				else if (red.cut && !names.length) note(t.key, 'A1', 'not checked: the time budget ran out');
				// K105: a new test in a file the base does not have, with no result of its own because that file cannot load
				// there, fails first; the fix ledger still names it (a fix's test should load on the code it fixes). A file the
				// base has that cannot load proves nothing about the test (N12: still named).
				// K148: a file the base has that cannot load there is one cause, named once by its file, not a failed test each.
				else if (!names.length && red.has(`file:${t.file}`)) {
					if (t.newFile) t.loadOnly = true;
					else if (!findings.some((x) => x.key === t.file && x.rule === 'A1')) {
						const who = /(^|\/)main$/.test(base) ? 'main' : 'the base';
						const need = red.why.get(t.file);
						note(t.file, 'A1', `${who} cannot load this: ${need ? `it lacks ${need}` : 'the file ended before its tests ran'}. Its tests are not measured there (the file could not load); land what it needs on ${who} first, as its own small PR`);
					}
				}
				else if (!reds.length) pending.push(t);
				else if (!reds.some((n) => red.get(n))) note(t.key, 'A1', 'fails on the base commit, but not on an assertion (a crash or a missing file)');
			}
		} finally {
			removeTemp(copy);
			removeTemp(home);
		}
		// Build 16 (the owner, 2026-11-18): two tests pass on the base by design, each proven on the new code instead.
		// A planted-bug test guards code that was already right: it fails on each bug it names, planted in the new code.
		// A changed (or renamed) test whose old version fails on the new code was edited because the code changed. The
		// check cannot tell a forced edit from a weakened one, so each is listed for the owner: trimmed (only lines lost,
		// no looser than deleting the test, which the check never sees) or adapted.
		const provable = pending.filter((t) => !t.loop && (plantsOf(t).length || t.old));
		const fail = (t, why) => note(t.key, 'A1', `${t.isNew ? 'passes on the base commit' : 'changed, and passes on the base commit'}${why}`);
		// Intake #27 U0a, the Security Hybrid: an untagged test that passes on the base is auto-proved when it reaches only
		// general JS and a flip of a line this change made fails it on an assertion; security and guard paths, non-JS and
		// 0-coverage tests still need a // planted: tag (unit-check.mjs holds the route table both tools read).
		const untaggedPending = pending.filter((x) => !provable.includes(x));
		const routed = untaggedPending.some((x) => !x.loop) ? securityHybrid(untaggedPending.filter((x) => !x.loop)) : new Map();
		for (const t of untaggedPending) {
			const r = routed.get(t.key);
			if (r && r.faults.length === 0) { proven.push(`    auto-proved ${t.key}: fails on an assertion with the flip ${r.kill}`); t.proof = `auto-proved by the flip ${r.kill}`; continue; }
			const why = r && r.route === 'planted' ? ', and it reaches a security or guard path, a non-JS file or no production file, so it needs a // planted: tag' : '';
			note(t.key, 'A1', `${t.isNew ? 'passes on the base commit: it does not fail first' : 'changed, and passes on the base commit: it adds no catch'}${why}`, spotOf(t));
		}
		if (provable.length) {
			const at = makeTemp('test-check-head-');
			const home2 = makeTemp('test-check-home-');
			const env = { KIT_CLAUDE_HOME: home2, CLAUDE_CONFIG_DIR: home2 };
			try {
				const co = checkoutAt(at, 'HEAD');
				for (const t of provable) {
					if (co.status !== 0) { fail(t, ': its proof on the new code could not run'); continue; }
					const all = plantsOf(t);
					// Off Windows a planted bug tagged for Windows is left to the Windows job; the rest are measured here.
					const plants = onWindows ? all : all.filter((p) => !p || p.os !== 'win32');
					if (all.length > plants.length) leftToWindows.push(`    left to the Windows job ${t.key}: ${all.length - plants.length} planted bug(s) show only on Windows`);
					if (all.length && !plants.length) { t.proof = 'left to the Windows job'; continue; }
					if (plants.length) {
						let why = null;
						for (const p of plants) {
							if (!p) { why = ', and a planted tag is not JSON naming its file, was and to'; break; }
							const src = plantPath(at, p.file);
							if (!src) { why = `, and its planted file ${p.file} is not a source file inside the checkout`; break; }
							const text = fs.existsSync(src) ? fs.readFileSync(src, 'utf8') : '';
							if (text.split(p.was).length !== 2) { why = `, and its planted text is not found once in ${p.file}`; break; }
							fs.writeFileSync(src, text.replace(p.was, () => p.to));
							const red = run(at, [t.key], env, left, { allowlistEnv: useAllowlistEnv, tempHome: home2 });
							if (red.cut) deadlineHit = true;
							fs.writeFileSync(src, text);
							if (red.cut && !red.seen.has(t.key)) { why = ': not checked: the time budget ran out'; break; }
							if (!red.seen.has(t.key)) { why = `, and it did not run with its planted bug in ${p.file}`; break; }
							if (red.get(t.key) !== true) { why = `, and passes with its planted bug in ${p.file} (${JSON.stringify(p.was.slice(0, 60))})`; break; }
						}
						if (why) fail(t, why);
						else proven.push(`    planted ${t.key}: fails on each of its ${plants.length} planted bug(s)`), t.proof = 'fails on its planted bug(s)';
						continue;
					}
					// The old test in its own file, with the helpers it had, on the new code.
					const file = path.join(at, t.file);
					const text = fs.readFileSync(file, 'utf8');
					fs.writeFileSync(file, baseChangedBlobs.has(t.file) ? baseChangedBlobs.get(t.file) : git(root, 'show', `${baseSha}:${t.file}`).stdout);
					const key = `${t.file}::${t.old.name}`;
					const red = run(at, [key], env, left, { allowlistEnv: useAllowlistEnv, tempHome: home2 });
					if (red.cut) deadlineHit = true;
					fs.writeFileSync(file, text);
					if (red.cut && !red.seen.has(key)) fail(t, ': not checked: the time budget ran out');
					else if (!red.seen.has(key)) fail(t, ': it adds no catch, and its old version does not run on the new code');
					else if (!red.has(key)) fail(t, ': it adds no catch, and its old version passes on the new code');
					else if (red.get(key) !== true) fail(t, ': it adds no catch, and its old version fails on the new code only by a crash');
					else if (removedOnly(t.old.body, t.body)) proven.push(`    trimmed ${t.key}: only loses lines, and its old version fails on the new code`), t.proof = 'only loses lines the new code forced';
					else proven.push(`    adapted ${t.key}: edited, and its old version fails on the new code`), t.proof = 'an edit the new code forced';
				}
			} finally {
				removeTemp(at);
				removeTemp(home2);
			}
		}
	}
	// M3: a "none: metadata-only" claim is judged from the files alone, so --static-only holds it too.
	if (record && !windowsPart && (!slice || slice.i === 0)) {
		const open = metaOnlyOpen(root, version, baseSha);
		const only = 'is accepted only from 2.2.0 with buildRecordParity.mode enforce and rollback false';
		for (const i of items) if (i && (i.test === META_ONLY || i.tests === META_ONLY) && !open) note(i.id, 'A5', `"${META_ONLY}" ${only}`);
		for (const f of record) {
			if (!f || f.test !== META_ONLY) continue;
			const owed = ['critical', 'high'].includes(f.severity) || f.security === true || f.owner === true;
			if (owed) note(f.id, 'A5', `a high, critical, security or owner-rule fix names a test, never "${META_ONLY}"`);
			else if (!open) note(f.id, 'A5', `"${META_ONLY}" ${only}`);
		}
	}
	// A5 runs before the A2 flip run, the slow step, so a time budget spent on flips still leaves the ledger its proof.
	// A5 (K105): each test the fix ledger names gets its A1 verdict, and the PR's fix line may claim only that. A fix
	// whose test does not fail first, or is not one this change adds or changes, is a finding. With slices, the slice
	// holding the test states its verdict, and the first slice names a test no slice holds.
	const ledger = [];
	if (record && !staticOnly) {
		const mine = new Map(newOrChanged.map((t) => [t.key, t]));
		for (const f of record) {
			if (windowsPart && !mine.has(f.test)) continue;
			const head = `${f.id} (${f.severity})`;
			if (f.test === 'no test: no real input' || f.test === META_ONLY) { if (!slice || slice.i === 0) ledger.push(`    ${head} ${f.test}`); continue; }
			if (!allKeys.has(f.test)) {
				if (!slice || slice.i === 0) { ledger.push(`    ${head} ${f.test}: not added or changed here`); note(f.id, 'A5', 'the test it names is not one this change adds or changes'); }
				continue;
			}
			if (!mine.has(f.test)) continue;
			// A fix's test runs against the code it fixes, so a test that is red there only because its file cannot load
			// proves nothing about the fix (the build 14 sweep: a file made unloadable on purpose read "fails first").
			// K148 keys a file's load finding by the file (the build 19 sweep: looked up by test alone it read "fails first").
			const a1 = findings.find((x) => x.rule === 'A1' && (x.key === f.test || x.key === f.test.slice(0, f.test.indexOf('::'))));
			const t = mine.get(f.test);
			let why = a1 ? a1.text : t.loadOnly ? 'fails on the base commit only because its file cannot load there' : null;
			let ok = t.proof || 'fails first';
			// Build 16: a test whose file is new on the branch is measured on the commit before its fix, where it loads.
			const fixSha = !a1 && t.loadOnly && f.commit ? git(root, 'rev-parse', '--verify', '--quiet', '--end-of-options', `${f.commit}^{commit}`).stdout.trim() : '';
			const before = fixSha ? git(root, 'rev-parse', '--verify', '--quiet', `${fixSha}^`).stdout.trim() : '';
			if (before) {
				const at = makeTemp('test-check-fix-');
				const home3 = makeTemp('test-check-home-');
				try {
					const co = checkoutAt(at, before);
					// A fix often adds the function its test imports, and a missing named import stops the whole file
					// loading. Read each local module whole there, so a test that calls what the fix added fails on that
					// call (not an assertion: still named), and the rest run on the code before the fix.
					if (co.status === 0) {
						const tf = path.join(at, f.test.slice(0, f.test.indexOf('::')));
						let k = 0;
						fs.writeFileSync(tf, fs.readFileSync(tf, 'utf8').replace(/^import \{([^}]*)\} from (['"])(\.{1,2}\/[^'"]+)\2;$/gm, (_, names, q, from) => { k++; return `import * as fixBefore${k} from ${q}${from}${q};\nconst {${names.replace(/\bas\b/g, ':')}} = fixBefore${k};`; }));
					}
					const red = co.status === 0 ? run(at, [f.test], { KIT_CLAUDE_HOME: home3, CLAUDE_CONFIG_DIR: home3 }, left) : null;
					const on = `${fixSha.slice(0, 9)}^`;
					if (!red || red.has(`file:${f.test.slice(0, f.test.indexOf('::'))}`) && !red.seen.has(f.test)) why = `cannot load on ${on}, the commit before its fix, either`;
					else if (red.cut && !red.seen.has(f.test)) why = 'not checked on the commit before its fix: the time budget ran out';
					else if (!red.has(f.test)) why = `passes on ${on}, the commit before its fix`;
					else if (red.get(f.test) !== true) why = `fails on ${on}, but not on an assertion (a crash or a missing file)`;
					else { why = null; ok = `fails first on ${on}`; }
				} finally {
					removeTemp(at);
					removeTemp(home3);
				}
			}
			ledger.push(`    ${head} ${f.test}: ${why || ok}`);
			if (why) note(f.id, 'A5', `the test it names ${why}`);
		}
	}
	{
		// A2: a reason tag, or a flip it catches in the lines the change made. A tag counts only when the rule it names is
		// in the rule index, or it names the owner (K12, the 1.27.0 sweep: any "why: guards" text passed, so a tag naming
		// no real rule kept a test in the never-cut group); a tag naming no known rule is named, and read as no tag.
		let index = '';
		try { index = fs.readFileSync(path.join(root, 'project', 'standards', 'INDEX.md'), 'utf8'); } catch { /* none: no rule counts */ }
		const ids = (text) => new Set([...text.matchAll(/^\| ([a-z0-9-]+) \|/gm)].map((m) => m[1]));
		const known = ids(index);
		// The index read is the change's own copy, so a change could add a row and tag a test with it (K36). Such a rule
		// counts, and is named so the owner reads the new rule beside the test it keeps.
		const before = ids(git(root, 'show', `${baseSha}:project/standards/INDEX.md`).stdout || '');
		const tagged = (t) => {
			const head = headOf(t.body);
			const rules = [...head.matchAll(/\/\/ why: guards\b.*?\brule:([a-z0-9-]+)/g)].map((m) => m[1]);
			const unknown = rules.filter((r) => !known.has(r));
			if (unknown.length) note(t.key, 'A2', `names rule:${unknown.join(', rule:')}, which is not in the rule index`);
			const added = rules.filter((r) => known.has(r) && !before.has(r));
			if (added.length) note(t.key, 'A2', `names rule:${added.join(', rule:')}, a rule this change itself adds to the rule index`);
			return (rules.length > 0 && unknown.length === 0) || /\/\/ why: guards\b[^\n]*\bthe owner/.test(head) || /^\/\/ why: (doc claim|pin|guard proof):/m.test(head);
		};
		// K131 (build 17): A2 asks only whether each untagged test catches some flip, so the map is made of those tests
		// alone and each stops running once it has caught one (--until-caught): the same verdict per test, without the
		// whole file's tests on every flip (PR 52: part 0 spent 11 of its 11.5 minutes here). A2 is then sliced by test, as
		// A1 is, since no slice maps a whole file.
		const a2Pool = windowsPart || a1Only ? [] : newOrChanged;
		const untagged = a2Pool.filter((t) => !tagged(t));
		if (untagged.length && !staticOnly && !a1Only) {
			kitTemp.sessionRoot();
			say(`A2: ${untagged.length} untagged test(s) in ${[...new Set(untagged.map((x) => x.file))].join(', ')} measured against the flips of this change, ${budget === null ? 'no time budget' : `${Math.round(left() / 1000)} s of the budget left`}`);
			// A loop's names are made at run time, so its whole file is mapped (KIT_ONLY reads <file>::* for that).
			const onlyFile = path.join(makeTemp('test-check-only-'), 'only.json');
			fs.writeFileSync(onlyFile, JSON.stringify([...new Set(untagged.map((t) => (t.loop ? `${t.file}::*` : t.key)))]));
			const step = (args) => { const ms = left(); return ms > 0 ? spawnSync(process.execPath, args, { cwd: root, encoding: 'utf8', killSignal: 'SIGKILL', maxBuffer: 64 * 1024 * 1024, env: process.env, ...(budget === null ? {} : { timeout: ms }) }) : { status: null, error: { code: 'ETIMEDOUT' } }; };
			// The build 17 sweep: the map made here covers these tests alone, so the tree's own map is put back after, for the
			// packed and --changed runs that read it.
			const mapPath = path.join(root, 'tests', '.map.json');
			let keptMap = null;
			try { keptMap = fs.readFileSync(mapPath); } catch { /* none to keep */ }
			const flipsFile = path.join(makeTemp('test-check-flips-'), 'flips.json');
			let mapped, m;
			try {
				mapped = step([path.join(HERE, 'test-run.mjs'), '--map', '--shards', '1', '--only', onlyFile, ...new Set(untagged.map((t) => t.file))]);
				m = mapped.status === 0 ? step([path.join(HERE, 'mutation-check.mjs'), '--base', baseSha, '--json', flipsFile, '--timeout', '60000', '--until-caught']) : mapped;
			} finally {
				if (keptMap) fs.writeFileSync(mapPath, keptMap); else fs.rmSync(mapPath, { force: true });
			}
			const outOfTime = (m.error && m.error.code === 'ETIMEDOUT') || (mapped.error && mapped.error.code === 'ETIMEDOUT');
			if (outOfTime) deadlineHit = true;
			const flips = !outOfTime && fs.existsSync(flipsFile) ? JSON.parse(fs.readFileSync(flipsFile, 'utf8')).flips : null;
			for (const t of untagged) {
				if (outOfTime) note(t.key, 'A2', 'not measured: the time budget ran out');
				else if (!flips) note(t.key, 'A2', `not measured (${String(m.stderr || m.stdout).trim().split('\n').pop() || 'the mutation check could not run'})`);
				else if (!flips.some((f) => (f.caughtBy || []).some((k) => k === t.key || (t.loop && k.startsWith(`${t.file}::`) && t.loop.test(k.slice(t.file.length + 2)))))) note(t.key, 'A2', 'catches no flip in the lines this change made, and names no rule it guards (// why: guards <rule>)');
			}
		}
	}
	// A7 (K152, build 20; the owner's test standard): every new test is named in the build record, by the item or the
	// sweep fix it serves, so the count of new tests is a choice the record shows. A medium or low fix goes as a row in an
	// existing test; one that adds a new test is named unless it carries a reason (no existing test reaches its module).
	// High, critical and security fixes may add one. Checked once, by the first slice.
	if (record && !windowsPart && (!slice || slice.i === 0)) {
		const named = new Set([...items.map((i) => i && i.test), ...items.flatMap((i) => (i && Array.isArray(i.tests) ? i.tests : [])), ...record.map((f) => f && f.test)].filter(Boolean));
		for (const t of allNew) if (!named.has(t.key)) note(t.key, 'A7', 'a new test the build record does not name: name it under the item or sweep fix it serves');
			// U22 (1.50.1 sweep): each key an item names must be a test at HEAD (a key that is not is named), and, when the
			// record's sweep commit is a real commit, a test the sweep already had: one written after it is no fix's test.
			// Each file is read once per commit, at HEAD and at the sweep.
			const parsed = new Map();
			const testsOf = (rev, file) => {
				const k = `${rev}:${file}`;
				if (!parsed.has(k)) { const r = git(root, 'show', k); parsed.set(k, r.status === 0 ? tests(r.stdout) : null); }
				return parsed.get(k);
			};
			const hasTest = (m, name) => !!m && (m.has(name) || [...m.loops].some((l) => new RegExp(`^${l.split(/\$\{[^}]*\}/).map((p) => p.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('.*?')}$`).test(name)));
			const sweepSha = typeof sweepCommit === 'string' ? git(root, 'rev-parse', '--verify', '--quiet', '--end-of-options', `${sweepCommit}^{commit}`).stdout.trim() : '';
			const itemKeys = new Set(items.flatMap((i) => (i ? [i.test, ...(Array.isArray(i.tests) ? i.tests : [])] : [])).filter((k) => typeof k === 'string' && k !== META_ONLY));
			for (const key of itemKeys) {
				const cut = key.indexOf('::');
				const file = cut > 0 ? key.slice(0, cut) : '';
				const name = cut > 0 ? key.slice(cut + 2) : '';
				const real = TEST_FILE.test(file) && !file.split('/').includes('..') && name.length > 0;
				if (!real || !hasTest(testsOf('HEAD', file), name)) { note(key, 'A7', 'names no test at HEAD: name a test the file holds'); continue; }
				if (/^[0-9a-f]{40,64}$/.test(sweepSha) && !hasTest(testsOf(sweepSha, file), name)) note(key, 'A7', 'a test added after the sweep: name it under its fix row');
			}
		const newKeys = new Set(allNew.map((t) => t.key));
		for (const f of record) {
			// The build 20 sweep: only a security flag of true counts, and a reason is a few words, not one.
			if (!newKeys.has(f.test) || f.security === true || /^(high|critical)$/i.test(String(f.severity)) || (typeof f.reason === 'string' && f.reason.trim().split(/\s+/).length >= 3)) continue;
			note(f.id, 'A7', `a ${f.severity} fix adds a new test (${f.test}): make it a row in an existing test, or give the fix a reason`);
		}
	}
	// A6: each new or changed test names what it guards in a why line of the kit's shape; A2 names an unknown rule.
	// A comment-only change is checked once, by the first slice.
	const rules = loadRuleIndex(root);
	for (const t of windowsPart || a1Only ? [] : [...newOrChanged, ...(!slice || slice.i === 0 ? retagged : [])]) {
		const fault = whyFault(t.body, rules);
		if (fault) note(t.key, 'A6', fault);
	}
	// E-4: each id the build record says a test must cover is named by a test that runs. Checked once, by the first slice.
	if (mustCoverIds.length && !windowsPart && !a1Only && (!slice || slice.i === 0)) {
		const names = executingNames(path.join(root, 'tests'));
		// The id is a whole token: K48 is not covered by a test named K480 or xK48.
		const named = (id) => new RegExp(`(^|[^A-Za-z0-9])${id.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}([^A-Za-z0-9]|$)`);
		for (const id of mustCoverIds) if (!names.some((n) => named(id).test(n))) note(id, 'E-4', 'no test that runs has this id in its name (a skipped, todo or commented test does not count)');
	}
	const lines = [`Test check: ${newOrChanged.length} new or changed test(s) since ${baseSha.slice(0, 9)}, ${findings.length} finding(s)`];
	for (const f of findings) lines.push(`    ${f.rule} ${f.key}: ${f.text}`, ...(f.spot ? [f.spot] : []));
	if (proven.length) lines.push(`Proven on the new code instead of the base: ${proven.length}`, ...proven);
	// Named by count only past 20: a file split moves hundreds.
	if (moved.length) lines.push(`Moved unchanged from another file: ${moved.length}`, ...(moved.length <= 20 ? moved : []));
	if (leftToWindows.length) lines.push(`Left to the Windows job (its test check part runs them): ${leftToWindows.length}`, ...leftToWindows);
	if (record && ledger.length) lines.push(`Fix ledger: ${record.length} fix(es)`, ...ledger);
	// v2.6.5 U2 (fail-closed A2 timeout): strict mode fails closed on ANY finding, including time-budget timeouts,
	// printing the unmeasured test keys and an sb.v1 springboard rather than silently exempting timeouts.
	const timedOutKeys = [...new Set(findings.filter((f) => /the time budget ran out$/.test(f.text)).map((f) => f.key))];
	if (timedOutKeys.length > 0) lines.push('Unmeasured tests (time budget ran out): ' + timedOutKeys.join(', '));
	if (timedOutKeys.length > 0 || left() <= 0) deadlineHit = true;
	const strictFail = Boolean(strict && (findings.length > 0 || (deadlineHit && timedOutKeys.length > 0)));
	const safeSha = /^[0-9a-f]{7,40}$/i.test(String(baseSha || '')) ? String(baseSha).slice(0, 8) : 'unknown';
	const springboard = strictFail && deadlineHit ? JSON.stringify({
		v: 'sb.v1',
		gate: 'test-check-a2',
		lane: 'mechanical',
		state: 'SPRINGBOARD_RECOVER',
		sha: safeSha,
		at: 'test-check',
		next: 'node scripts/test-check.mjs origin/main',
	}) : null;
	const mode = staticOnly ? 'static-only' : (a1Only ? 'a1-only' : 'full');
	return {
		code: strictFail ? 1 : 0,
		text: lines.join('\n'),
		findings,
		timedOutKeys,
		springboard,
		staticOnly: Boolean(staticOnly),
		a1Only: Boolean(a1Only),
		mode,
		staticChecked: !a1Only && !windowsPart,
		a1Checked: !staticOnly,
		plantedChecked: !staticOnly,
		deadlineHit: Boolean(deadlineHit),
		baseSha,
	};
}

function isMainModule() {
	if (!process.argv[1]) return false;
	const self = fileURLToPath(import.meta.url);
	try {
		return fs.realpathSync(process.argv[1]) === fs.realpathSync(self);
	} catch {
		return path.resolve(process.argv[1]) === path.resolve(self);
	}
}

if (isMainModule()) {
	const args = process.argv.slice(2);
	const asJson = args.includes('--json');
	const base = args.find((a, k) => !a.startsWith('--') && !['--slice', '--budget', '--record', '--files'].includes(args[k - 1]));
	if (!base) { process.stderr.write('usage: node scripts/test-check.mjs <base> [--strict] [--static-only] [--a1-only] [--files <csv>] [--json]\n'); process.exitCode = 2; }
	else {
		const top = git(process.cwd(), 'rev-parse', '--show-toplevel').stdout.trim();
		const at = args.indexOf('--slice');
		const m = at >= 0 ? /^(\d+)\/(\d+)$/.exec(args[at + 1] || '') : null;
		const slice = m && Number(m[1]) < Number(m[2]) ? { i: Number(m[1]), n: Number(m[2]) } : null;
		const bt = args.indexOf('--budget');
		const secs = bt >= 0 && /^\d+$/.test(args[bt + 1] || '') ? Number(args[bt + 1]) : null;
		// --files <csv|path>: the unit's own test files (#225-C1). Supports repeated --files <path> (safe for commas in filenames) or comma-separated CSV.
		const fileValues = [];
		let hasFilesFlag = false;
		let badFilesFlag = false;
		for (let i = 0; i < args.length; i++) {
			if (args[i] !== '--files') continue;
			hasFilesFlag = true;
			const val = args[i + 1];
			if (val === undefined || val.startsWith('--')) { badFilesFlag = true; break; }
			fileValues.push(val);
			i++;
		}
		const files = !hasFilesFlag ? null : badFilesFlag ? [] : fileValues.length > 1 ? fileValues : (fileValues[0].includes(',') && !fs.existsSync(path.join(top, fileValues[0])) ? fileValues[0].split(',') : [fileValues[0]]);
		// --record <build record>: the fix ledger whose tests get a verdict (K105).
		const rt = args.indexOf('--record');
		let record = null;
		let items = [];
		let version = null;
		let sweepCommit = null;
		let mustCoverIds = [];
		let bad = null;
		if (rt >= 0) {
			try {
				const j = JSON.parse(fs.readFileSync(args[rt + 1] || '', 'utf8'));
				record = j.sweep.fixes; items = Array.isArray(j.items) ? j.items : []; sweepCommit = typeof j.sweep.commit === 'string' ? j.sweep.commit : null;
				version = typeof j.version === 'string' ? j.version : null;
				if (j.mustCoverIds !== undefined) mustCoverIds = Array.isArray(j.mustCoverIds) && j.mustCoverIds.every((x) => typeof x === 'string' && x.trim()) ? j.mustCoverIds : null;
			} catch { /* named below */ }
			if (!Array.isArray(record)) bad = `test check: cannot read the fix ledger (sweep.fixes) in "${args[rt + 1] || ''}"`;
			else if (mustCoverIds === null) bad = `test check: mustCoverIds in "${args[rt + 1] || ''}" must be a list of ids`;
		}
		let r;
		cliStaticOnly = args.includes('--static-only');
		cliA1Only = args.includes('--a1-only');
		try {
			r = at >= 0 && !slice ? { code: 2, text: 'test check: --slice takes i/n, with i under n' }
			: bt >= 0 && secs === null ? { code: 2, text: 'test check: --budget takes whole seconds' }
				: bad ? { code: 2, text: bad }
					: args.includes('--windows') && process.platform !== 'win32' ? { code: 2, text: 'test check: --windows measures what only Windows shows, so it runs on Windows' }
							: check(path.resolve(top || '.'), base, { strict: args.includes('--strict'), slice, budget: secs === null ? null : secs * 1000, record, items, version, sweepCommit, windowsPart: args.includes('--windows'), mustCoverIds, staticOnly: cliStaticOnly, a1Only: cliA1Only, files });
		} finally {
			cliStaticOnly = false;
			cliA1Only = false;
		}
		if (asJson) process.stdout.write(JSON.stringify({ ok: r.code === 0, code: r.code, mode: r.mode || null, staticOnly: Boolean(r.staticOnly), a1Only: Boolean(r.a1Only), staticChecked: Boolean(r.staticChecked), a1Checked: Boolean(r.a1Checked), plantedChecked: Boolean(r.plantedChecked), deadlineHit: Boolean(r.deadlineHit), baseSha: r.baseSha || null, findings: r.findings || [], text: r.text }) + '\n');
		else process.stdout.write(r.text + '\n');
		if (r.springboard) process.stderr.write(r.springboard + '\n');
		process.exitCode = r.code;
	}
}
