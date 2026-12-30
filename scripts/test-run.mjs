// The guarded test runner: the way CI runs the suite, the only way to run it in the Cowork VM, and the way to run
// only the tests a change reaches.
//   node scripts/test-run.mjs [files...]            every test, in shards (no files: every tests/*.test.mjs)
//   node scripts/test-run.mjs --changed [files...]  only the tests that reach what changed since the map's commit
//   node scripts/test-run.mjs --map [files...]      every test, recording the coverage map (needs a clean tree)
//   node scripts/test-run.mjs --measure --files <file> [<file>] --budget <s>
//                                                   time one or two named test files, each in its own process, killed at the
//                                                   budget (1 to 300 s); it reads the times and runs no other test
//   --always <file>    with --changed: this file's tests run whatever the change reaches (CI's security set), once
//   --pick             --changed's pick: print the tests it would run, one per line, and run none (a builder's pick)
//                      Over half the suite reached, --changed runs every test and says so.
//   --shards <n>                                     processes to split the tests over (default: CPUs, at most 8)
//   --slice <i>/<n>                                  run only slice i (from 0) of n: CI splits the suite over n jobs,
//                                                    each running its own shards; files outside the harness run in slice 0.
//                                                    It needs --shards, the same on every slice. With --map, a slice writes
//                                                    tests/.map-part-<i>.json, which scripts/map-merge.mjs joins into one map.
//   --plan <sha>                                     with --slice: every slice packs its tests by the base map's times, longest
//                                                    first, when tests/.map.json is of that sha; otherwise every slice exits 2.
// Every run:
// 1. refuses to start above 80% of the temp disk's inodes used (exit 2), and warns above 50%;
// 2. sweeps the roots of finished or killed runs, before and after;
// 3. fails when the temp folder holds more entries after than before, and names them;
// 4. reports a fast-lane test over the cap (30 s, or KIT_TEST_FAST_MS in ms), never failing the run (K401); tests under
//    tests/slow are exempt, and a --map run is;
// 5. reports a fast-lane test file whose tests take over the file cap in all (60 s, 120 s on Windows, or
//    KIT_TEST_FILE_FAST_MS in ms), with the same exemptions, never failing the run.
// KIT_TIMES_OUT=<file> writes each test file's time in ms as JSON, the record lptShard packs by.
// A file that imports tests/harness.mjs is split over the shards; any other file runs whole, once.
// The full suite still runs in CI at every push: a changed run is for the owner's machine.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import kitTemp from '../project/.claude/kit-temp.cjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
let sandboxEnv = null;
if (fs.existsSync(path.join(HERE, 'test-env-sandbox.mjs'))) {
	({ sandboxEnv } = await import('./test-env-sandbox.mjs'));
}

const { inodeUse, sweepStale, sessionRoot, makeTemp, removeTemp } = kitTemp;
const TRACE = path.join(HERE, '..', 'tests', 'map-trace.cjs');
const LOAD_GUARD = path.join(HERE, '..', 'project', '.claude', 'load-guard.cjs');
const MAP_FILE = path.join('tests', '.map.json');
const posix = (p) => p.split(path.sep).join('/');
// A file by its folder's real name, as git names the repo: a short name (CI's RUNNER~1) or a junction otherwise
// reads as outside it. A file a test made and removed keeps the name it had.
const realNames = new Map();
const real = (p) => {
	if (!realNames.has(p)) { let r = p; try { r = fs.realpathSync.native(p); } catch { /* gone */ } realNames.set(p, r); }
	return realNames.get(p);
};

const git = (cwd, ...a) => spawnSync('git', ['--no-replace-objects', '-c', 'core.fsmonitor=false', '-c', 'core.hooksPath=/dev/null', ...a], { cwd, encoding: 'utf8' });

// EVT-0404 T2: agent-writable sticky rollback latch is removed; owner-only committed base config rollback only.
export const TEST_RUN_HARDENING_CONFIG = Object.freeze({
	rollbackLatchPath: null,
	envBypassAllowed: false,
});
const TRUSTED_BASE_REFS = Object.freeze([
	'refs/remotes/origin/HEAD',
	'refs/remotes/origin/main',
	'refs/remotes/origin/master',
	'refs/heads/main',
	'refs/heads/master',
]);
const SHA40 = /^[0-9a-f]{40}$/i;
const SAFE_REF = /^(?!-)[A-Za-z0-9._/@^~+-]{1,160}$/;
const BYPASS_ENV_KEYS = new Set([
	'KIT_TEST_RUN_BYPASS',
	'KIT_TEST_RUN_ROLLBACK',
	'KIT_EVT_0404_ROLLBACK',
	'KIT_ROLLBACK_LATCH',
	'KIT_CI_FIX_GATES_OFF',
	'KIT_MERGE_GATE_OFF',
]);

function logTestRunFault(root, cause) {
	try {
		const common = git(root, 'rev-parse', '--path-format=absolute', '--git-common-dir');
		if (common.status !== 0 || !common.stdout.trim()) return false;
		const logFile = path.join(path.resolve(common.stdout.trim()), 'kit-guard-open.log');
		const st = fs.lstatSync(logFile, { throwIfNoEntry: false });
		if (st && (st.isSymbolicLink() || !st.isFile() || st.nlink !== 1)) return false;
		fs.appendFileSync(logFile, `${JSON.stringify({
			at: new Date().toISOString(),
			hook: 'test-run',
			cause: String(cause || 'unknown').replace(/[^\x20-\x7e]/g, '?').slice(0, 240),
		})}\n`, 'utf8');
		return true;
	} catch {
		return false;
	}
}

function isUnsafeRegularFile(filePath, { allowMissing = true } = {}) {
	try {
		const st = fs.lstatSync(filePath);
		if (st.isSymbolicLink()) return `symlink rejected: ${filePath}`;
		if (!st.isFile()) return `non-regular file rejected: ${filePath}`;
		if (st.nlink !== 1) return `hardlink rejected (nlink=${st.nlink}): ${filePath}`;
		return null;
	} catch (e) {
		if (e && e.code === 'ENOENT' && allowMissing) return null;
		return `unsafe or unreadable file (${e?.code || 'error'}): ${filePath}`;
	}
}

/**
 * EVT-0404 T2: read owner-only rollback config strictly from committed base kit.config.json via --no-replace-objects.
 * Never honors agent-writable latch files or local env overrides.
 */
export function readOwnerTestRunRollbackConfig({ root, baseRef = null } = {}) {
	if (!root) return { ok: true, disabled: false, rollbackLatchPath: null, envBypassAllowed: false, source: 'default', baseSha: null };
	const top = git(root, 'rev-parse', '--show-toplevel');
	if (top.status !== 0) {
		return { ok: true, disabled: false, rollbackLatchPath: null, envBypassAllowed: false, source: 'default', baseSha: null };
	}
	const candidates = baseRef ? [baseRef] : TRUSTED_BASE_REFS;
	let baseSha = null;
	for (const ref of candidates) {
		if (typeof ref !== 'string' || !SAFE_REF.test(ref)) continue;
		const r = git(root, 'rev-parse', '--verify', '--quiet', '--end-of-options', `${ref}^{commit}`);
		if (r.status === 0 && SHA40.test(r.stdout.trim())) { baseSha = r.stdout.trim(); break; }
	}
	if (!baseSha) {
		return { ok: true, disabled: false, rollbackLatchPath: null, envBypassAllowed: false, source: 'default', baseSha: null };
	}
	if (git(root, 'cat-file', '-e', `${baseSha}:kit.config.json`).status !== 0) {
		return { ok: true, disabled: false, rollbackLatchPath: null, envBypassAllowed: false, source: 'default', baseSha };
	}
	const shown = git(root, 'show', '--end-of-options', `${baseSha}:kit.config.json`);
	if (shown.status !== 0) {
		const error = `EVT-0404: unreadable kit.config.json at trusted base ${baseSha.slice(0, 12)}`;
		logTestRunFault(root, error);
		return { ok: false, disabled: false, rollbackLatchPath: null, envBypassAllowed: false, error, baseSha };
	}
	let parsed;
	try { parsed = JSON.parse(shown.stdout); } catch {
		const error = `EVT-0404: corrupt JSON in kit.config.json at trusted base ${baseSha.slice(0, 12)}`;
		logTestRunFault(root, error);
		return { ok: false, disabled: false, rollbackLatchPath: null, envBypassAllowed: false, error, baseSha };
	}
	if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
		const error = `EVT-0404: invalid kit.config.json at trusted base ${baseSha.slice(0, 12)}`;
		logTestRunFault(root, error);
		return { ok: false, disabled: false, rollbackLatchPath: null, envBypassAllowed: false, error, baseSha };
	}
	const badLatch = (Object.hasOwn(parsed, 'rollbackLatchPath') && parsed.rollbackLatchPath !== null)
		|| ['testRun', 'evt0404', 'mergeGate'].some((k) => parsed[k] && typeof parsed[k] === 'object' && !Array.isArray(parsed[k]) && Object.hasOwn(parsed[k], 'rollbackLatchPath') && parsed[k].rollbackLatchPath !== null);
	if (badLatch) {
		const error = `EVT-0404: non-null rollbackLatchPath rejected in ${baseSha.slice(0, 12)}:kit.config.json`;
		logTestRunFault(root, error);
		return { ok: false, disabled: false, rollbackLatchPath: null, envBypassAllowed: false, error, baseSha };
	}
	const disabled = Boolean(parsed.testRun && typeof parsed.testRun === 'object' && parsed.testRun.mode === 'off');
	return { ok: true, disabled, rollbackLatchPath: null, envBypassAllowed: false, source: `${baseSha.slice(0, 12)}:kit.config.json`, baseSha };
}

function stripBypassEnv(env) {
	const out = {};
	for (const [k, v] of Object.entries(env || {})) {
		if (!BYPASS_ENV_KEYS.has(k.toUpperCase())) out[k] = v;
	}
	return out;
}

// A fast-lane test over this many ms is reported (K401, the owner's yes 2026-11-23: runner speed alone made 7 of PR 71's
// 29 reds, so time is a report and a trend, not a gate); KIT_TEST_FAST_MS sets another cap. tests/slow is exempt.
const FAST_CAP_MS = 30000;
// H5 (2.2.0): one file's tests in all over this many ms are reported too; Windows runs the same tests about twice as slow.
// KIT_TEST_FILE_FAST_MS sets another.
const FILE_CAP_MS = process.platform === 'win32' ? 120000 : 60000;
// TAP names no file once several files share one node process, so the runner also writes a JUnit report, which names
// each test's file and its time in seconds. Its reporter both writes stdout (the TAP the runner reads) and the file.
const reporters = (xml) => ['--test-reporter=tap', '--test-reporter=junit', '--test-reporter-destination=stdout', `--test-reporter-destination=${xml}`];
const unxml = (s) => s.replace(/&(#39|apos|quot|lt|gt|amp);/g, (_, e) => ({ '#39': "'", apos: "'", quot: '"', lt: '<', gt: '>', amp: '&' })[e]);
// The tests in a JUnit report over the cap, with their file and time in ms (rounded up).
// files: the test files the run that wrote this xml ran. Node 22's junit leaves the file attribute out, so a run of one
// file names that file, and a run of several leaves it unnamed.
function overCap(xml, cap, files) {
	if (!fs.existsSync(xml)) return [];
	const over = [];
	for (const m of fs.readFileSync(xml, 'utf8').matchAll(/<testcase ([^>]*?)\/?>/g)) {
		const at = Object.fromEntries([...m[1].matchAll(/(\w+)="([^"]*)"/g)].map(([, k, v]) => [k, unxml(v)]));
		const ms = Math.ceil(Number(at.time) * 1000);
		if (ms > cap) over.push({ name: at.name, file: at.file || (files.length === 1 ? files[0] : undefined), files, ms });
	}
	return over;
}

// Each top-level test of a JUnit report, as its attributes. A test with subtests is written as a testsuite, so only what
// sits outside every testsuite, and each outermost testsuite, is taken.
function topCases(xml) {
	const out = [];
	let depth = 0;
	for (const m of fs.readFileSync(xml, 'utf8').matchAll(/<(\/?)(testsuite|testcase)\b((?:\s+[\w:-]+="[^"]*")*)\s*(\/?)>/g)) {
		const [, close, tag, attrs, self] = m;
		if (close) { if (tag === 'testsuite') depth--; continue; }
		if (depth === 0) out.push(Object.fromEntries([...attrs.matchAll(/([\w:-]+)="([^"]*)"/g)].map(([, k, v]) => [k, unxml(v)])));
		if (tag === 'testsuite' && !self) depth++;
	}
	return out;
}

// The time of each file's tests in ms, summed over the shards. A report of several files names none, so a test is placed
// by its name; a name two files hold, or one built at run time, is left out.
function fileTimes(xmls) {
	const owner = new Map();
	for (const f of new Set(xmls.flatMap((x) => (x.files.length > 1 ? x.files : [])))) {
		for (const t of testRanges(fs.readFileSync(f, 'utf8'))) if (t.name !== null) owner.set(t.name, owner.has(t.name) && owner.get(t.name) !== f ? null : f);
	}
	const ms = new Map();
	for (const { xml, files } of xmls) {
		if (!fs.existsSync(xml)) continue;
		for (const at of topCases(xml)) {
			const file = at.file || (files.length === 1 ? files[0] : owner.get(at.name));
			const took = Number(at.time) * 1000;
			if (file && Number.isFinite(took)) ms.set(file, (ms.get(file) || 0) + took);
		}
	}
	return ms;
}

/**
 * LPT packing of test files into runners by their recorded times: the longest file first, each onto the least loaded
 * runner, so the runners finish together. A file with no recorded time counts as the middle recorded one.
 *
 * Args:
 *     files: the test files to split
 *     n: how many runners
 *     times: {file: ms}, as KIT_TIMES_OUT writes it
 *
 * Returns:
 *     n lists that together hold each file once; the same input gives the same lists on every runner
 */
export function lptShard(files, n, times = {}) {
	const timed = (f) => Number.isFinite(times[f]) && times[f] >= 0;
	const known = files.filter(timed).map((f) => times[f]).sort((a, b) => a - b);
	const fill = known.length ? known[Math.floor(known.length / 2)] : 1;
	const ms = (f) => Math.max(1, timed(f) ? times[f] : fill);
	const buckets = Array.from({ length: Math.max(1, n) }, () => []);
	const load = buckets.map(() => 0);
	for (const f of [...files].sort((a, b) => ms(b) - ms(a) || (a < b ? -1 : a > b ? 1 : 0))) {
		const i = load.indexOf(Math.min(...load));
		buckets[i].push(f);
		load[i] += ms(f);
	}
	return buckets;
}

function parseArgs(args) {
	const o = { shards: Math.min(8, os.availableParallelism()), map: false, changed: false, files: [], slice: null, always: [], pick: false, badShards: false, unknownFlag: null };
	for (let i = 0; i < args.length; i++) {
		if (args[i] === '--shards') {
			const raw = args[++i];
			if (!/^[1-9]\d*$/.test(String(raw || ''))) o.badShards = true;
			else o.shards = Number(raw);
			o.shardsGiven = true;
		}
		else if (args[i] === '--always') o.always.push(path.resolve(args[++i] || ''));
		// K170 (the S1 replay of 1.40.0): --pick alone is the same pick, never the whole suite.
		else if (args[i] === '--pick') { o.pick = true; o.changed = true; }
		// The build 17 sweep: a list of test keys (as KIT_ONLY reads them) given by name, since the runner takes KIT_ONLY
		// out of its shards' environment.
		else if (args[i] === '--only') o.only = path.resolve(args[++i] || '');
		else if (args[i] === '--slice') {
			const m = /^(\d+)\/(\d+)$/.exec(args[++i] || '');
			// A slice out of range would run nothing and pass, so a bad one stops the run.
			o.slice = m && Number(m[1]) < Number(m[2]) ? [Number(m[1]), Number(m[2])] : 'bad';
		}
		else if (args[i] === '--plan') o.plan = args[++i] || '';
		else if (args[i] === '--map') o.map = true;
		else if (args[i] === '--changed') o.changed = true;
		else if (args[i] === '--owner-yes') o.ownerYes = true;
		else if (String(args[i]).startsWith('-')) o.unknownFlag = args[i];
		else o.files.push(path.resolve(args[i]));
	}
	return o;
}

// K136: where install puts a kit code file, as the repo folder it came from: a project's .claude, and the Claude
// folder's kit-tools, kit-hooks and skills. The first reading that names a file the repo has wins (a Claude folder is
// itself a .claude folder, so its kit-tools are tried as project/.claude first, then as user/kit-tools).
const INSTALLED = [[/\/\.claude\/((?:[^/]+\/)*[^/]+)$/, 'project/.claude/'], [/\/(kit-tools\/(?:[^/]+\/)*[^/]+)$/, 'user/'], [/\/(kit-hooks\/[^/]+)$/, 'user/'], [/\/(skills\/(?:[^/]+\/)*[^/]+)$/, 'user/']];
function installedSource(file, root) {
	for (const [re, into] of INSTALLED) {
		const m = re.exec(file);
		if (!m) continue;
		const rel = into + m[1];
		if (fs.existsSync(path.join(root, rel))) return rel;
	}
	return null;
}

// The lines a V8 coverage result ran, per file inside the repo. Ranges are painted outer to inner, so a function
// that never ran inside one that did reads as not run; a line counts when any character on it ran.
function ranLines(result, root, into) {
	for (const s of result || []) {
		let file = s.url;
		if (file.startsWith('file:')) file = fileURLToPath(file);
		if (!path.isAbsolute(file) || !/\.(mjs|cjs|js)$/.test(file)) continue;
		let rel = posix(path.relative(root, real(file)));
		// K136 (build 18): a test that installs the kit runs the guards from the installed copies outside the repo, which
		// were dropped here. Such a copy counts as the repo file it came from when the repo has it (install copies these
		// byte for byte), and that file's text places the lines, since the copy is often gone by now.
		const copy = rel.startsWith('..') ? file : null;
		if (copy) rel = installedSource(posix(file), root);
		if (!rel || rel.startsWith('..') || rel.startsWith('tests/') || rel.includes('node_modules/')) continue;
		let text;
		try { text = fs.readFileSync(path.join(root, rel), 'utf8'); } catch { continue; } // a file a test made and removed
		const ranges = s.functions.flatMap((fn) => fn.ranges).sort((a, b) => (b.endOffset - b.startOffset) - (a.endOffset - a.startOffset));
		// The build 18 sweep: install fills a {{...}} placeholder in (the Claude folder's path), which moves every later
		// offset of the copy. The script's own range spans the copy, so its length less the repo text's, shared over the
		// placeholders (all one name, one value), gives each one's growth; an offset is moved back past each it follows.
		// A copy whose growth cannot be shared out evenly is left out rather than credited to the wrong line.
		const at = copy ? [...text.matchAll(/\{\{([A-Z_]+)\}\}/g)] : [];
		let back = (o) => o;
		if (at.length) {
			const grown = Math.max(...ranges.map((r) => r.endOffset)) - text.length;
			if (new Set(at.map((m) => m[1])).size > 1 || grown % at.length) continue;
			const each = grown / at.length;
			back = (o) => { let d = 0; for (const m of at) { const end = m.index + d + m[0].length + each; if (o >= end) d += each; else if (o > m.index + d) return m.index; } return o - d; };
		}
		const count = new Int32Array(text.length);
		for (const r of ranges) count.fill(r.count, back(r.startOffset), Math.min(back(r.endOffset), text.length));
		const set = (into[rel] ||= new Set());
		let line = 1;
		for (let i = 0; i < text.length; i++) {
			if (text[i] === '\n') { line++; continue; }
			if (count[i] > 0) set.add(line);
		}
	}
}

export function buildMap(mapDir, root, sha) {
	const tests = {};
	const realRoot = real(root);
	const list = fs.existsSync(path.join(mapDir, 'tests.jsonl')) ? fs.readFileSync(path.join(mapDir, 'tests.jsonl'), 'utf8').trim().split('\n') : [];
	for (const entry of list.filter(Boolean).map((l) => JSON.parse(l))) {
		const file = typeof entry.file === 'string' ? entry.file : '';
		const abs = file ? path.resolve(realRoot, file) : '';
		const rel = abs ? path.relative(realRoot, abs) : '';
		let isFile = false;
		if (file && !path.isAbsolute(file) && rel && rel.split(path.sep)[0] !== '..' && !path.isAbsolute(rel)) {
			try { isFile = fs.statSync(abs).isFile(); } catch { /* phantom */ }
		}
		if (!isFile) throw new Error(`test-run: phantom map entry ${entry.file}::${entry.name} (file does not exist in ${realRoot})`);
		const dir = path.join(mapDir, entry.id);
		const lines = {};
		const reads = new Set();
		let ms = null;
		for (const f of fs.readdirSync(dir)) {
			const p = path.join(dir, f);
			// Intake #1: each test's ms is kept as a finite number of 0 or more, so flip-plan.mjs can run a flip's fastest tests first.
			if (f === 'ms') { const v = Number(fs.readFileSync(p, 'utf8')); ms = Number.isFinite(v) && v >= 0 ? v : 0; continue; }
			if (f.endsWith('.json')) ranLines(JSON.parse(fs.readFileSync(p, 'utf8')).result, root, lines);
			else if (f.startsWith('reads-')) {
				for (const abs of fs.readFileSync(p, 'utf8').split('\n').filter(Boolean)) {
					const rel = posix(path.relative(root, real(abs)));
					if (!rel.startsWith('..') && !path.isAbsolute(rel)) reads.add(rel);
				}
			}
		}
		tests[`${entry.file}::${entry.name}`] = { lines: Object.fromEntries(Object.entries(lines).map(([k, v]) => [k, [...v].sort((a, b) => a - b)])), reads: [...reads].sort(), ...(ms === null ? {} : { ms }) };
	}
	return { sha, made: new Date().toISOString(), tests };
}

// Each top-level test in a file, by the line its test( call starts on; a name built at run time is null.
function testRanges(text) {
	const starts = [];
	text.split('\n').forEach((l, i) => {
		// A name counts only as one whole literal before the next argument; `'a' + 'b'` or `test (` read as unknown, so the
		// whole file runs (the build 14 sweep: both kept an edited test from running).
		const m = /^\s*test\s*\(\s*(['"`])((?:\\.|(?!\1).)*)\1\s*[,)]/.exec(l);
		if (/^\s*test\s*\(/.test(l)) starts.push({ line: i + 1, name: m && !(m[1] === '`' && m[2].includes('${')) ? m[2].replace(/\\(.)/g, '$1') : null });
	});
	return starts.map((s, i) => ({ ...s, end: i + 1 < starts.length ? starts[i + 1].line - 1 : Infinity }));
}

// Changed lines per file since a commit: old-side lines (to match the map) and new-side lines (to match test files).
function changes(root, sha) {
	const out = {};
	const at = (f) => (out[f] ||= { old: new Set(), now: new Set(), whole: false });
	let file = null;
	// Text diffs whatever an attributes file says, and paths unquoted; git ends a path holding a space with a tab. Any
	// changed file the hunks did not place (binary, or a name git still quotes) runs every test that reaches it (the
	// build 14 sweep).
	const diff = git(root, '-c', 'core.quotePath=false', 'diff', '-U0', '--no-color', '--no-renames', '--text', '--no-ext-diff', '--no-textconv', sha, '--').stdout;
	for (const l of diff.split('\n')) {
		if (l.startsWith('--- ')) file = l === '--- /dev/null' ? null : l.slice(6).replace(/\t$/, '');
		else if (l.startsWith('+++ ')) { if (l !== '+++ /dev/null') file = l.slice(6).replace(/\t$/, ''); at(file); }
		else if (l.startsWith('@@') && file) {
			const [, a, b = '1', c, d = '1'] = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/.exec(l);
			const span = (start, n, set) => {
				if (+n === 0) { set.add(+start); set.add(+start + 1); } else for (let i = 0; i < +n; i++) set.add(+start + i);
			};
			span(a, b, at(file).old);
			span(c, d, at(file).now);
		}
	}
	for (const f of git(root, 'ls-files', '--others', '--exclude-standard').stdout.split('\n').filter(Boolean)) at(f).whole = true;
	for (const f of git(root, 'diff', '-z', '--name-only', '--no-renames', sha, '--').stdout.split('\0').filter(Boolean)) if (!out[f] || (!out[f].old.size && !out[f].now.size)) at(f).whole = true;
	return out;
}

/**
 * The tests a change reaches, by the coverage map.
 *
 * Returns:
 *     { only: ["<file>::<name>" or "<file>::*"], why } - why is set when every test must run instead
 */
function select(root, files, strict = false) {
	const mapPath = path.join(root, MAP_FILE);
	if (!fs.existsSync(mapPath)) return { why: `no coverage map at ${posix(MAP_FILE)} (make one with --map)` };
	const map = JSON.parse(fs.readFileSync(mapPath, 'utf8'));
	if (git(root, 'cat-file', '-e', `${map.sha}^{commit}`).status !== 0) return { why: `the map's commit ${String(map.sha).slice(0, 12)} is not in this repo (make a new one with --map)` };
	// A map off HEAD names the tests of another line of history; a strict caller (--pick) is refused, not given a pick.
	if (strict && git(root, 'merge-base', '--is-ancestor', map.sha, 'HEAD').status !== 0) return { stale: map.sha };
	const testFiles = new Map(files.map((f) => [posix(path.relative(root, real(f))), f]));
	const only = new Set();
	const entries = Object.entries(map.tests);
	const reaches = (read, f) => { const r = read.replace(/\/$/, ''); return r === f || f.startsWith(r + '/'); };
	for (const [f, ch] of Object.entries(changes(root, map.sha))) {
		if (testFiles.has(f)) {
			const ranges = testRanges(fs.existsSync(testFiles.get(f)) ? fs.readFileSync(testFiles.get(f), 'utf8') : '');
			const hit = [...ch.now].map((n) => ranges.find((r) => n >= r.line && n <= r.end));
			if (ch.whole || hit.some((r) => !r || r.name === null)) only.add(`${f}::*`);
			else for (const r of hit) only.add(`${f}::${r.name}`);
			// A test the map has never seen is new: it runs.
			for (const r of ranges) if (r.name !== null && !map.tests[`${f}::${r.name}`]) only.add(`${f}::${r.name}`);
			// A test that reads test files as data (the pin check) runs too: 1.35.0's PR run skipped it and main went red.
			for (const [key, t] of entries) if (!key.startsWith(`${f}::`) && t.reads.some((r) => reaches(r, f))) only.add(key);
			continue;
		}
		let found = false;
		for (const [key, t] of entries) {
			const lines = t.lines[f];
			if ((lines && (ch.whole || lines.some((n) => ch.old.has(n)))) || t.reads.some((r) => reaches(r, f))) { only.add(key); found = true; }
		}
		// Code no test has ever reached: run each test file that names it.
		if (!found && /\.(mjs|cjs|js)$/.test(f) && !entries.some(([, t]) => t.lines[f])) {
			for (const [tf, abs] of testFiles) if (fs.readFileSync(abs, 'utf8').includes(path.posix.basename(f))) only.add(`${tf}::*`);
		}
	}
	return { only: [...only].sort() };
}

// A run killed at CI's cap prints nothing it buffered, so each shard says which test it is in every minute, and its
// result the moment it ends.
const BEAT_MS = Number(process.env.KIT_RUN_BEAT_MS) || 60000;
const GIT_NO_MAINTENANCE = [
	['gc.auto', '0'],
	['maintenance.auto', 'false'],
];

// Disable Git background auto-maintenance in test child processes without touching repo or user git config.
// safe-spawn.cjs strips GIT_CONFIG_*, so fixtures that run git through safe-spawn also set these keys locally.
export function withGitNoMaintenance(env) {
	const out = { ...env };
	// Windows env names are case-insensitive: fold any case variant to uppercase so none is dropped.
	for (const k of Object.keys(out)) {
		if (/^git_config_(count|parameters|key_\d+|value_\d+)$/i.test(k) && k !== k.toUpperCase()) {
			out[k.toUpperCase()] = out[k];
			delete out[k];
		}
	}
	const rawText = typeof out.GIT_CONFIG_COUNT === 'string' ? out.GIT_CONFIG_COUNT.trim() : '';
	const parsed = /^\d+$/.test(rawText) ? Number(rawText) : 0;
	const raw = parsed <= 2147483647 ? parsed : 0;
	const lastVal = new Map();
	let count = 0;
	while (count < raw && typeof out[`GIT_CONFIG_KEY_${count}`] === 'string') {
		lastVal.set(out[`GIT_CONFIG_KEY_${count}`].toLowerCase(), out[`GIT_CONFIG_VALUE_${count}`]);
		count += 1;
	}
	for (const [key, value] of GIT_NO_MAINTENANCE) {
		if (lastVal.get(key) === value) continue;
		out[`GIT_CONFIG_KEY_${count}`] = key;
		out[`GIT_CONFIG_VALUE_${count}`] = value;
		count += 1;
	}
	if (count > 0) out.GIT_CONFIG_COUNT = String(count);
	// Git reads GIT_CONFIG_PARAMETERS after COUNT/KEY, so its values would win over ours without this.
	if (typeof out.GIT_CONFIG_PARAMETERS === 'string' && out.GIT_CONFIG_PARAMETERS.trim() && !out.GIT_CONFIG_PARAMETERS.trimEnd().endsWith("'gc.auto'='0' 'maintenance.auto'='false'")) {
		out.GIT_CONFIG_PARAMETERS += " 'gc.auto'='0' 'maintenance.auto'='false'";
	}
	return out;
}

function runOne(args, env, label, atFile) {
	const t0 = Date.now();
	return new Promise((resolve) => {
		// Run from inside a test, node:test's own context variable would make the child report in its binary protocol.
		// A run inside a run (the runner's own tests) must not inherit the outer run's shard, selection or map.
		const { NODE_TEST_CONTEXT, KIT_SHARD, KIT_PACK, KIT_ONLY, KIT_MAP_DIR, KIT_TRACE_DIR, KIT_MAP_ROOT, KIT_MAP_TEST, KIT_MAP_OFF, KIT_RUN_AT, KIT_TIMES_OUT, ...base } = process.env;
		const cleanBase = stripBypassEnv(base);
		const overrideUpper = new Set(Object.keys(env).map((k) => k.toUpperCase()));
		for (const k of Object.keys(cleanBase)) {
			if (overrideUpper.has(k.toUpperCase())) delete cleanBase[k];
		}
		const childEnv = withGitNoMaintenance({ ...cleanBase, ...(env.KIT_MAP_DIR ? {} : { KIT_MAP_OFF: '1' }), ...env, KIT_RUN_AT: atFile });
		const child = spawn(process.execPath, args, { env: childEnv });
		let out = '';
		child.stdout.on('data', (d) => { out += d; });
		child.stderr.on('data', (d) => { out += d; });
		// The harness writes each test's name as it starts; node's own report names a test only once it ends, so a
		// file outside the harness shows the last one that finished.
		const where = () => {
			try { return `at '${fs.readFileSync(atFile, 'utf8')}'`; } catch { /* no harnessed test has started */ }
			const done = [...out.matchAll(/^(?:not )?ok \d+ - (.+)$/gm)].pop();
			return done ? `past '${done[1]}'` : 'at its start';
		};
		const beat = setInterval(() => {
			process.stdout.write(`test-run: ${label} ${where()} after ${Math.round((Date.now() - t0) / 1000)} s\n`);
		}, BEAT_MS);
		beat.unref();
		const pass = (sig) => () => child.kill(sig);
		const sigs = ['SIGINT', 'SIGTERM', 'SIGHUP'].map((s) => [s, pass(s)]);
		// Ahead of the run root's own handler, which exits: the tests hear the signal first and remove their roots.
		for (const [s, h] of sigs) process.prependListener(s, h);
		child.on('close', (code, sig) => {
			clearInterval(beat);
			for (const [s, h] of sigs) process.off(s, h);
			const num = (k) => Number((new RegExp(`^# ${k} (\\d+)`, 'm').exec(out) || [])[1] || 0);
			const s = (Date.now() - t0) / 1000;
			const skipped = num('skipped') ? `, skipped ${num('skipped')}` : '';
			process.stdout.write(`test-run: ${label} done, pass ${num('pass')}, fail ${num('fail')}${skipped} in ${s.toFixed(1)} s\n`);
			resolve({ status: code ?? 128 + (os.constants.signals[sig] || 0), out, pass: num('pass'), fail: num('fail'), skipped: num('skipped'), s });
		});
	});
}

// The unix path of a file: URL, as text: node 22 prints a Windows file as file:///C:/x, which is read the same on every OS
// (fileURLToPath refuses a drive path off Windows).
const urlPath = (u) => {
	const p = decodeURIComponent(u.replace(/^file:\/\//, ''));
	return /^\/[A-Za-z]:/.test(p) ? p.slice(1) : p;
};

/**
 * The test files that hold a failing test, read from a TAP report: node 22 prints no file for a test once several files
 * share one process, but the failing test's stack names it.
 *
 * Args:
 *     tap: the TAP text of one shard
 *     root: the repo's root folder
 *
 * Returns:
 *     The repo-relative posix paths of the test files whose stack frames sit in a failing test, sorted, once each; [] when
 *     no test failed. A frame in node itself or under node_modules, and a frame outside root, names no file.
 */
export function failedFilesOf(tap, root) {
	const base = root.replace(/\\/g, '/').replace(/\/+$/, '');
	// A drive letter's case is no part of the name on Windows.
	const drive = /^[A-Za-z]:/.test(base);
	const lead = drive ? base.toLowerCase() : base;
	const found = new Set();
	let failing = false;
	for (const line of tap.split('\n')) {
		const head = /^\s*(not )?ok \d+/.exec(line);
		if (head) { failing = Boolean(head[1]); continue; }
		if (!failing) continue;
		for (const m of line.matchAll(/file:\/\/[^\s)]+?(?=:\d+:\d+)/g)) {
			const abs = urlPath(m[0]);
			const cmp = drive ? abs.toLowerCase() : abs;
			if (!cmp.startsWith(`${lead}/`)) continue;
			const rel = abs.slice(base.length + 1);
			if (rel.split('/').includes('node_modules') || !/\.test\.[cm]?[jt]s$/.test(rel)) continue;
			found.add(rel);
		}
	}
	return [...found].sort();
}

const MEASURE_USAGE = 'test-run: --measure takes --files <file> [<file>] (one or two, no wildcard) and --budget <seconds> (a whole number, 1 to 300)';
const MEASURE_MAX_FILES = 2;
const MEASURE_MAX_BUDGET_S = 300;

// --measure's own arguments: the files after --files (or --files=<file>) and the budget; any other word is a usage error.
function parseMeasure(args) {
	const files = [];
	let budget = null;
	let inFiles = false;
	for (let i = 0; i < args.length; i++) {
		const a = args[i];
		if (a === '--measure') inFiles = false;
		else if (a === '--files') inFiles = true;
		else if (a.startsWith('--files=')) { inFiles = false; files.push(a.slice('--files='.length)); }
		else if (a === '--budget') { inFiles = false; budget = args[++i] ?? ''; }
		else if (a.startsWith('--budget=')) { inFiles = false; budget = a.slice('--budget='.length); }
		else if (inFiles && !a.startsWith('-')) files.push(a);
		else return null;
	}
	if (files.length < 1 || files.length > MEASURE_MAX_FILES || files.some((f) => !f || /[*?[\]{}()|!@+]/.test(f))) return null;
	if (budget === null || !/^\d+$/.test(budget) || Number(budget) < 1 || Number(budget) > MEASURE_MAX_BUDGET_S) return null;
	return { files, budget: Number(budget) };
}

// One or two named test files, each in its own node process one after the other, each timed; the run is killed where the
// budget ends. It reads the time of the files and nothing else: no map, no shards, no other test.
async function measure(argv) {
	const m = parseMeasure(argv);
	if (!m) {
		process.stderr.write(`${MEASURE_USAGE}\n`);
		return 2;
	}
	const top = git(process.cwd(), 'rev-parse', '--show-toplevel');
	const root = real(top.status === 0 ? path.resolve(top.stdout.trim()) : process.cwd());
	sessionRoot();
	const work = makeTemp('kit-measure-');
	try {
		// A run inside a run must not inherit the outer run's shard, selection or map, and the files run inside an
		// isolated sandbox environment, as every test does.
		const { NODE_TEST_CONTEXT, KIT_SHARD, KIT_PACK, KIT_ONLY, KIT_MAP_DIR, KIT_TRACE_DIR, KIT_MAP_ROOT, KIT_MAP_TEST, KIT_MAP_OFF, KIT_RUN_AT, ...base } = process.env;
		let env;
		if (sandboxEnv) {
			env = withGitNoMaintenance({ ...sandboxEnv(work, stripBypassEnv(base)), KIT_MAP_OFF: '1', KIT_REPO: root });
		} else {
			const claudeDir = path.join(work, 'claude');
			fs.mkdirSync(claudeDir);
			env = withGitNoMaintenance({ ...stripBypassEnv(base), KIT_MAP_OFF: '1', KIT_REPO: root, KIT_CLAUDE_HOME: claudeDir, CLAUDE_CONFIG_DIR: claudeDir });
		}
		const t0 = Date.now();
		let ok = true;
		for (const f of m.files) {
			const abs = path.resolve(f);
			const left = m.budget * 1000 - (Date.now() - t0);
			const start = Date.now();
			const code = left <= 0 ? null : await new Promise((resolve) => {
				const child = spawn(process.execPath, ['--test', abs], { env, stdio: 'ignore' });
				const timer = setTimeout(() => { child.kill(); resolve(null); }, left);
				child.on('close', (c) => { clearTimeout(timer); resolve(c); });
			});
			const name = posix(path.relative(root, real(abs)));
			const s = ((Date.now() - start) / 1000).toFixed(1);
			if (code === 0) process.stdout.write(`test-run: measure ${name}: ${s} s\n`);
			else {
				ok = false;
				process.stdout.write(code === null ? `test-run: measure ${name}: killed at the budget after ${s} s\n` : `test-run: measure ${name}: failed after ${s} s\n`);
			}
		}
		process.stdout.write('test-run: measure total ' + ((Date.now() - t0) / 1000).toFixed(1) + ' s of ' + m.budget + ' s\n');
		return ok ? 0 : 1;
	} finally {
		removeTemp(work);
	}
}

export async function main(argv) {
	if (argv.includes('--measure')) return measure(argv);
	const o = parseArgs(argv);
	if (o.unknownFlag) {
		process.stderr.write(`test-run: unknown option ${o.unknownFlag}\n`);
		return 2;
	}
	if (o.badShards) {
		process.stderr.write('test-run: --shards takes a whole number of 1 or more\n');
		return 2;
	}
	if (o.slice === 'bad') {
		process.stderr.write('test-run: --slice takes i/n with 0 <= i < n\n');
		return 2;
	}
	// Every slice must split the tests the same way, so the shard count is named, not read from each runner's CPUs.
	if (o.slice && !o.shardsGiven) {
		process.stderr.write('test-run: --slice needs --shards <n>, the same on every slice, or the slices split the tests differently\n');
		return 2;
	}
	// --plan packs the slices by the base map's times, so it takes a slice and the base map's sha.
	if (o.plan !== undefined && !o.slice) {
		process.stderr.write('test-run: --plan takes the sha of the base map, with --slice\n');
		return 2;
	}
	const cap = process.env.KIT_TEST_FAST_MS === undefined ? FAST_CAP_MS : Number(process.env.KIT_TEST_FAST_MS);
	if (!(cap > 0)) {
		process.stderr.write('test-run: KIT_TEST_FAST_MS takes a number of ms above 0\n');
		return 2;
	}
	const fileCap = process.env.KIT_TEST_FILE_FAST_MS === undefined ? FILE_CAP_MS : Number(process.env.KIT_TEST_FILE_FAST_MS);
	if (!(fileCap > 0)) {
		process.stderr.write('test-run: KIT_TEST_FILE_FAST_MS takes a number of ms above 0\n');
		return 2;
	}
	const tmp = os.tmpdir();
	const use = inodeUse(tmp);
	if (use.level === 'refuse') {
		process.stderr.write(`test-run: ${use.text}: refuse to run above ${kitTemp.REFUSE_PCT}%. Clear old temp folders first.\n`);
		return 2;
	}
	if (use.level === 'warn') process.stderr.write(`test-run: warning, ${use.text}\n`);
	const top = git(process.cwd(), 'rev-parse', '--show-toplevel');
	const root = real(top.status === 0 ? path.resolve(top.stdout.trim()) : process.cwd());
	// EVT-0404 T2: validate owner-only rollback config from committed base ref (fail closed on corrupt config or non-null rollbackLatchPath).
	const ownerCfg = readOwnerTestRunRollbackConfig({ root });
	if (!ownerCfg.ok) {
		process.stderr.write(`test-run: ${ownerCfg.error}\n`);
		return 2;
	}
	// EVT-0404 T2: reject symlinked or hardlinked --only file or explicit test files before running anything.
	if (o.only) {
		const onlyFault = isUnsafeRegularFile(o.only, { allowMissing: false });
		if (onlyFault) {
			logTestRunFault(root, `unsafe --only file: ${onlyFault}`);
			process.stderr.write(`test-run: ${onlyFault}\n`);
			return 2;
		}
	}
	for (const f of o.files) {
		const fileFault = isUnsafeRegularFile(f, { allowMissing: true });
		if (fileFault) {
			logTestRunFault(root, `unsafe test file: ${fileFault}`);
			process.stderr.write(`test-run: ${fileFault}\n`);
			return 2;
		}
	}
	// A slice packs by the base map only when that map is of the --plan commit. Missing, or of another sha, exits 2 before
	// any test runs: a slice that packed by other times than its siblings' would run some tests twice and skip others.
	if (o.plan !== undefined) {
		const mapFile = path.join(root, MAP_FILE);
		const mapFault = isUnsafeRegularFile(mapFile, { allowMissing: true });
		if (mapFault) {
			logTestRunFault(root, `unsafe map file for --plan: ${mapFault}`);
			process.stderr.write(`test-run: --plan ${o.plan.slice(0, 12)}: ${mapFault}\n`);
			return 2;
		}
		let base = null;
		try { base = JSON.parse(fs.readFileSync(mapFile, 'utf8')); } catch { /* no base map: refused below */ }
		if (base?.sha !== o.plan) {
			process.stderr.write(`test-run: --plan ${o.plan.slice(0, 12)}: the map at ${posix(MAP_FILE)} is missing or of another commit\n`);
			return 2;
		}
	}
	if (o.changed) {
		const mapFile = path.join(root, MAP_FILE);
		const mapFault = isUnsafeRegularFile(mapFile, { allowMissing: true });
		if (mapFault) {
			logTestRunFault(root, `unsafe map file for --changed: ${mapFault}`);
			process.stderr.write(`test-run: ${mapFault}\n`);
			return 2;
		}
	}
	if (o.map) {
		const dirty = git(root, 'status', '--porcelain', '--untracked-files=no').stdout.trim();
		if (dirty) {
			process.stderr.write(`test-run: a map's line numbers must match its commit; commit or stash these first:\n${dirty}\n`);
			return 2;
		}
	}
	// The commit the map's line numbers belong to is the one the run starts on, whatever is committed meanwhile.
	const mapSha = o.map ? git(root, 'rev-parse', 'HEAD').stdout.trim() : '';
	const testsDir = fs.existsSync(path.join(root, 'tests')) ? path.join(root, 'tests') : path.join(HERE, '..', 'tests');
	// The slow lane's tests are exempt from the fast-lane cap.
	const slowDir = real(path.join(testsDir, 'slow'));
	const inSlow = (f) => { const r = path.relative(slowDir, real(f)); return !!r && !r.startsWith('..') && !path.isAbsolute(r); };
	// K150 (build 20): a full run, or --changed, which widens to every test the change reaches, is CI's job; on the owner's
	// machine it costs minutes and finds what CI finds (K59 was a notice, and build 19 reran about 170 tests anyway). It
	// runs here only with --owner-yes, given after the owner's pop-up yes. A map needs every test; --pick runs
	// none (it implies --changed, K170).
	if ((o.changed || !o.files.length) && !o.map && !(o.pick && o.changed) && !process.env.CI) {
		if (!o.ownerYes) {
			process.stderr.write('test-run: refused: a full or --changed run is CI\'s job. Run only the tests you changed (node --test <file>); CI runs the rest after you push. With the owner\'s pop-up yes: add --owner-yes.\n');
			process.exit(2);
		}
		process.stdout.write('test-run: a local run past the changed tests, on the owner\'s yes.\n');
	}
	const loadForced = process.env.LOAD_GUARD_MAX !== undefined || process.env.LOAD_GUARD_GPU_MAX !== undefined;
	if (!o.pick && !process.env.CI && (process.env.KIT_LOAD_GUARD_OFF !== '1' || loadForced)) {
		const guard = createRequire(import.meta.url)(LOAD_GUARD);
		const threshold = process.env.LOAD_GUARD_MAX !== undefined ? Number(process.env.LOAD_GUARD_MAX) : guard.DEFAULT_MAX;
		const gpuThreshold = process.env.LOAD_GUARD_GPU_MAX !== undefined
			? Number(process.env.LOAD_GUARD_GPU_MAX)
			: process.env.LOAD_GUARD_MAX !== undefined ? Math.max(guard.DEFAULT_GPU_MAX, threshold) : guard.DEFAULT_GPU_MAX;
		const busy = await guard.busyPercent();
		const gpus = guard.gpuBusy();
		const check = guard.checkLoad({ busy, threshold, top: busy > threshold ? guard.topProcesses() : [], gpus, gpuThreshold });
		if (!check.ok) {
			process.stderr.write(`${check.message}\n`);
			return 1;
		}
	}
	// Every test process's temp folder lands in this run's own root, so another program's temp files cannot count
	// as growth, and a run killed outright is swept by the next one.
	const runRoot = sessionRoot();
	// K108: a full run reads tests/ at the top and CI's slow lane reads tests/slow, so a test file anywhere else under
	// tests/ would run in no lane. Refuse the run and name it, rather than let its failures reach no one.
	if (!o.files.length) {
		const lost = [];
		// lane: 'top' (tests/ itself: the full run), 'slow' (tests/slow at any depth: CI's slow lane, find -type f), or
		// 'none'. A link is named wherever it sits: neither lane follows one (the build 15 sweep: tests/slow as a junction
		// left the slow lane empty, and its required check read the skip as a pass).
		const walk = (d, lane) => { for (const e of fs.readdirSync(d, { withFileTypes: true })) {
			const p = path.join(d, e.name);
			const rel = path.relative(root, p).split(path.sep).join('/');
			if (e.isSymbolicLink()) lost.push(`${rel} (a link)`);
			else if (e.isDirectory()) { if (!(d === testsDir && e.name === 'node_modules')) walk(p, d === testsDir && e.name === 'slow' ? 'slow' : lane === 'slow' ? 'slow' : 'none'); }
			// Any test-shaped file no lane runs: one outside both lanes, or one with another extension or case.
			else if (e.isFile() && /\.test\.[cm]?[jt]s$/i.test(e.name) && !(lane !== 'none' && e.name.endsWith('.test.mjs'))) lost.push(rel);
		} };
		walk(testsDir, 'top');
		if (lost.length) {
			process.stderr.write(`test-run: these test files run in no lane (only *.test.mjs files in tests/ itself and under tests/slow run, and no lane follows a link); move them:\n${lost.map((f) => `  ${f}`).join('\n')}\n`);
			return 2;
		}
	}
	const files = o.files.length ? o.files : fs.readdirSync(testsDir).filter((f) => f.endsWith('.test.mjs')).map((f) => path.join(testsDir, f));
	const harnessed = files.filter((f) => fs.readFileSync(f, 'utf8').includes('harness.mjs'));
	const whole = files.filter((f) => !harnessed.includes(f));
	if (files.some((f) => !inSlow(f))) process.stdout.write(`test-run: fast-lane cap ${cap} ms\n`);

	const work = makeTemp('kit-run-');
	const status = await (async () => {
		// Every test runs inside an isolated sandbox (home, temp, and provider folders): a test that loses its own
		// lands inside this run's sandbox root, never in the owner's real home.
		let env;
		if (sandboxEnv) {
			env = { ...sandboxEnv(work, {}, { sandboxRoot: runRoot, tmpDir: runRoot }), KIT_REPO: root };
		} else {
			const claudeDir = path.join(work, 'claude');
			fs.mkdirSync(claudeDir);
			env = { KIT_REPO: root, KIT_CLAUDE_HOME: claudeDir, CLAUDE_CONFIG_DIR: claudeDir };
		}
		let shardFiles = harnessed;
		// #221-P3 Part (a): skip multi-shard process spawn overhead when 1-2 test files are passed explicitly without --shards.
		let shards = !o.shardsGiven && o.files.length > 0 && o.files.length <= 2 ? 1 : o.shards;
		if (o.only) env.KIT_ONLY = o.only;
		if (o.changed) {
			const pick = select(root, harnessed, o.pick);
			if (pick.stale) {
				process.stderr.write(`test-run: --pick: the map at ${posix(MAP_FILE)} is of ${pick.stale}, not an ancestor of HEAD; name the test files to run, or make a new map with --map\n`);
				return 1;
			}
			if (!pick.why) {
				// --always: files that run whatever the change reaches (CI's security set), added here so each test runs once.
				for (const f of o.always) pick.only.push(`${posix(path.relative(root, real(f)))}::*`);
				pick.only = [...new Set(pick.only)].sort();
				// Over half the suite, the selection costs more than it saves (PR 49: 556 of 921 took 235 s, the whole 209 s).
				const all = harnessed.map((f) => posix(path.relative(root, real(f))));
				const keys = new Set(Object.keys(JSON.parse(fs.readFileSync(path.join(root, MAP_FILE), 'utf8')).tests).filter((k) => all.includes(k.slice(0, k.indexOf('::')))));
				for (const k of pick.only) if (!k.endsWith('::*')) keys.add(k);
				const n = [...keys].filter((k) => pick.only.includes(k) || pick.only.includes(`${k.slice(0, k.indexOf('::'))}::*`)).length;
				if (n * 2 > keys.size && !o.pick) pick.why = `${n} of ${keys.size} tests reach what changed, over half`;
			}
			if (o.pick) {
				process.stdout.write(pick.why ? `test-run: ${pick.why}; every test\n` : `${pick.only.join('\n')}\n`);
				return 0;
			}
			if (pick.why) process.stdout.write(`test-run: ${pick.why}; running every test.\n`);
			else {
				shardFiles = harnessed.filter((f) => pick.only.some((k) => k.startsWith(posix(path.relative(root, real(f))) + '::')));
				fs.writeFileSync(path.join(work, 'only.json'), JSON.stringify(pick.only));
				env.KIT_ONLY = path.join(work, 'only.json');
				shards = Math.max(1, Math.min(shards, pick.only.length));
				process.stdout.write(`test-run: ${pick.only.length} test(s) reach what changed since the map's commit.\n`);
			}
		}
		if (o.map) {
			env.KIT_MAP_DIR = path.join(work, 'map');
			env.KIT_TRACE_DIR = env.KIT_MAP_DIR;
			env.KIT_MAP_ROOT = root;
			fs.mkdirSync(env.KIT_MAP_DIR);
			env.NODE_OPTIONS = `${process.env.NODE_OPTIONS || ''} --import ${pathToFileURL(TRACE).href}`.trim(); // a URL: --require would first read the package.json in the child's folder
		}
		// K123 (build 17): with a map that kept each test's time, the tests are packed over every shard,
		// longest first onto the least loaded, so the shards finish together; a test with no time goes round robin.
		const totalShards = shards * (o.slice ? o.slice[1] : 1);
		// The build 17 sweep: slices run on other machines, each with its own map (or none), so they split by name alone,
		// unless --plan names the base map's commit (checked above), which every slice then packs by.
		const packs = o.slice ? o.plan !== undefined : !o.map;
		if (packs && shardFiles.length && totalShards > 1 && fs.existsSync(path.join(root, MAP_FILE))) {
			let times = {};
			try { times = JSON.parse(fs.readFileSync(path.join(root, MAP_FILE), 'utf8')).tests || {}; } catch { /* no map to pack by */ }
			const files = new Set(shardFiles.map((f) => posix(path.relative(root, real(f)))));
			const only = env.KIT_ONLY ? JSON.parse(fs.readFileSync(env.KIT_ONLY, 'utf8')) : null;
			const runs = (k) => !only || only.includes(k) || only.includes(`${k.slice(0, k.indexOf('::'))}::*`);
			const timed = Object.entries(times).filter(([k, t]) => typeof t.ms === 'number' && files.has(k.slice(0, k.indexOf('::'))) && runs(k)).sort((a, b) => b[1].ms - a[1].ms || (a[0] < b[0] ? -1 : 1));
			if (timed.length) {
				const load = new Array(totalShards).fill(0);
				const count = new Array(totalShards).fill(0);
				const pack = {};
				// #219 (v2.5.2): a 0 ms test adds no load, so least-loaded-first put every one on a single shard; it goes to
				// the shard with the fewest tests instead (then the least loaded), and a tie on load goes to the fewer tests.
				const better = (ms) => (i, s) => (ms === 0
					? count[i] < count[s] || (count[i] === count[s] && load[i] < load[s])
					: load[i] < load[s] || (load[i] === load[s] && count[i] < count[s]));
				for (const [k, t] of timed) {
					const wins = better(t.ms);
					let s = 0;
					for (let i = 1; i < totalShards; i++) if (wins(i, s)) s = i;
					pack[k] = s;
					load[s] += t.ms;
					count[s]++;
				}
				fs.writeFileSync(path.join(work, 'pack.json'), JSON.stringify(pack));
				env.KIT_PACK = path.join(work, 'pack.json');
				process.stdout.write(`test-run: ${timed.length} test(s) packed by last run time over ${totalShards} shard(s)\n`);
			}
		}
		const t0 = Date.now();
		const jobs = [];
		const xmls = [];
		// A slice runs its own shards of n x shards in all, so the slices together run each test once.
		const [slice, slices] = o.slice || [0, 1];
		const total = shards * slices;
		const name = o.slice ? `slice ${slice + 1}/${slices} ` : '';
		if (shardFiles.length) {
			for (let j = 0; j < shards; j++) {
				const k = slice * shards + j;
				const xml = path.join(work, `junit-${k}.xml`);
				xmls.push({ xml, files: shardFiles });
				jobs.push(runOne(['--test', ...reporters(xml), '--test-concurrency=1', ...shardFiles], { ...env, KIT_SHARD: `${k}/${total}` }, `${name}shard ${k + 1}/${total}`, path.join(work, `at-${j}.txt`)));
			}
		}
		if (whole.length && slice === 0) {
			const xml = path.join(work, 'junit-whole.xml');
			xmls.push({ xml, files: whole });
			jobs.push(runOne(['--test', ...reporters(xml), ...whole], env, 'the unsharded files', path.join(work, 'at-whole.txt')));
		}
		const results = await Promise.all(jobs);
		for (const r of results) if (r.status !== 0) process.stdout.write(r.out);
		// A shard of several files reports no file for a failing test: name each file that holds one.
		for (const f of [...new Set(results.filter((r) => r.status !== 0).flatMap((r) => failedFilesOf(r.out, root)))].sort()) process.stdout.write(`test-run: failed in ${f}\n`);
		// A traced run (--map) measures every test, so the cap does not hold it: a main push still writes its map.
		const late = o.map ? [] : xmls.flatMap((x) => overCap(x.xml, cap, x.files)).filter((t) => !(t.file ? inSlow(t.file) : t.files.every(inSlow)));
		for (const t of late) {
			const line = `test-run: fast-lane test over the cap (report only): ${t.name} in ${t.file ? posix(path.relative(root, real(t.file))) : "one of the run's files"}, ${t.ms} ms (cap ${cap} ms)\n`;
			process.stdout.write(line);
			process.stderr.write(line);
		}
		// H5: the file cap, report only, over the tests this run ran (a slice holds only its share of a file).
		const spent = [...fileTimes(xmls)].map(([f, ms]) => [posix(path.relative(root, real(f))), Math.ceil(ms), f]).sort((a, b) => (a[0] < b[0] ? -1 : 1));
		for (const [rel, ms, f] of o.map ? [] : spent) {
			if (ms <= fileCap || inSlow(f)) continue;
			const line = `test-run: per-file fast-lane cap (report only): ${rel} took ${ms} ms in all (cap ${fileCap} ms, KIT_TEST_FILE_FAST_MS)\n`;
			process.stdout.write(line);
			process.stderr.write(line);
		}
		if (process.env.KIT_TIMES_OUT) fs.writeFileSync(path.resolve(root, process.env.KIT_TIMES_OUT), `${JSON.stringify(Object.fromEntries(spent.map(([rel, ms]) => [rel, ms])))}\n`);
		const sum =(k) => results.reduce((n, r) => n + r[k], 0);
		const label = `${name}${shardFiles.length ? `${shards} shards` : 'no shards'}`;
		const skipped = sum('skipped') ? `, skipped ${sum('skipped')}` : '';
		process.stdout.write(`test-run: ${label}, pass ${sum('pass')}, fail ${sum('fail')}${skipped} in ${((Date.now() - t0) / 1000).toFixed(1)} s\n`);
		if (o.map && results.some((r) => r.status !== 0)) {
			// A map of a run with a failing shard would leave out the tests that did not finish.
			process.stdout.write('test-run: map not written: a shard failed\n');
		} else if (o.map) {
			// A slice writes its own part, which scripts/map-merge.mjs joins into the whole suite's map.
			const out = o.slice ? path.join('tests', `.map-part-${o.slice[0]}.json`) : MAP_FILE;
			const map = buildMap(env.KIT_MAP_DIR, root, mapSha);
			fs.writeFileSync(path.join(root, out), JSON.stringify(map));
			process.stdout.write(`test-run: map of ${Object.keys(map.tests).length} test(s) at ${mapSha.slice(0, 12)} in ${posix(out)}\n`);
		}
		return results.some((r) => r.status !== 0) ? 1 : 0;
	})().finally(() => removeTemp(work));

	sweepStale(runRoot);
	const added = fs.readdirSync(runRoot);
	if (added.length) {
		process.stderr.write(`test-run: temp growth: ${added.length} in ${runRoot}:\n${added.map((n) => `  ${n}`).join('\n')}\n`);
		return status || 1;
	}
	process.stdout.write(`test-run: temp growth: 0 in ${runRoot}\n`);
	return status;
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
	process.exitCode = await main(process.argv.slice(2));
}
