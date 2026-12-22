// V241-PATCH U1 (Intake #167): zero-dep pure-Node code-map tests.
// Covers B1 (O(n) binding-resolved call graph), B2 (git-blob-SHA clean-HEAD cache + lstat + dirty overlay),
// B3 (spawn-aware K150 advisory test ranker), B4 (<=1,036 B focus capsule),
// and all 5 Neon R3 hardening notes (SECRET_PATH/traversal/AMBIGUOUS/NOT FOUND/Linux symlink,
// safeStat() rejecting \\ and \0, line-indexed cjsObject edges, >512 KB HEAD blob fallback,
// CLI focus|callers|impact|tests|overview + codeMap.mode:"off").
import { test } from './harness.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import kitTemp from '../project/.claude/kit-temp.cjs';

kitTemp.sessionRoot();
const SRC = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const CODE_MAP = path.join(SRC, 'user', 'kit-tools', 'code-map.mjs');

const load = async () => {
	assert.ok(fs.existsSync(CODE_MAP), 'user/kit-tools/code-map.mjs is missing');
	return import(pathToFileURL(CODE_MAP).href);
};

function makeTmpDir(prefix) {
	return kitTemp.makeTemp(`code-map-${prefix}-`);
}

function writeFiles(root, files) {
	for (const [rel, content] of Object.entries(files)) {
		const abs = path.join(root, ...rel.split('/'));
		fs.mkdirSync(path.dirname(abs), { recursive: true });
		fs.writeFileSync(abs, content, 'utf8');
	}
}

function git(cwd, args) {
	const r = spawnSync('git', args, {
		cwd,
		encoding: 'utf8',
		env: {
			...process.env,
			GIT_AUTHOR_NAME: 'Max Goudy',
			GIT_AUTHOR_EMAIL: 'goudymt@gmail.com',
			GIT_COMMITTER_NAME: 'Max Goudy',
			GIT_COMMITTER_EMAIL: 'goudymt@gmail.com',
		},
	});
	if (r.status !== 0) {
		throw new Error(`git ${args.join(' ')} failed (${r.status}): ${r.stderr || r.stdout}`);
	}
	return (r.stdout || '').trim();
}

function initGitRepo(root, files) {
	writeFiles(root, files);
	git(root, ['init', '-q', '-b', 'main']);
	git(root, ['config', 'user.name', 'Max Goudy']);
	git(root, ['config', 'user.email', 'goudymt@gmail.com']);
	git(root, ['config', 'core.autocrlf', 'false']);
	git(root, ['add', '.']);
	git(root, ['commit', '-q', '--no-verify', '-m', 'init']);
	return git(root, ['rev-parse', 'HEAD']);
}

function runCli(args, cwd = SRC) {
	return spawnSync(process.execPath, [CODE_MAP, ...args], {
		cwd,
		encoding: 'utf8',
		timeout: 30000,
	});
}

// why: catches broken call-graph binding resolution, shadowing, constant folding, re-exports, or dynamic load edges in code-map
test('U1 B1: O(n) binding-resolved call graph, shadowing, constant-path folding, re-exports, dynamic loads', async () => {
	const mod = await load();
	const dir = makeTmpDir('b1');
	writeFiles(dir, {
		'src/core.mjs': [
			'export function load(x) { return x + 1; }',
			'export function helper(x) { return x * 2; }',
			'export const VERSION = "1.0";',
		].join('\n'),
		'src/barrel.mjs': [
			'export { load as boot } from "./core.mjs";',
			'export * from "./core.mjs";',
			'export * as coreNs from "./core.mjs";',
		].join('\n'),
		'src/cycle-a.mjs': 'export * from "./cycle-b.mjs";\nexport function cycA() { return 1; }\n',
		'src/cycle-b.mjs': 'export * from "./cycle-a.mjs";\nexport function cycB() { return 2; }\n',
		'src/cjs-base.cjs': 'function alpha() { return 1; }\nfunction beta() { return 2; }\nmodule.exports = { alpha, beta };\n',
		'src/cjs-spread.cjs': 'const base = require("./cjs-base.cjs");\nmodule.exports = { ...base, gamma() { return 3; } };\n',
		'src/caller.mjs': [
			'import path from "node:path";',
			'import { fileURLToPath, pathToFileURL } from "node:url";',
			'import { boot, helper } from "./barrel.mjs";',
			'import { cycA } from "./cycle-b.mjs";',
			'import base from "./cjs-base.cjs";',
			'const ROOT = path.dirname(fileURLToPath(import.meta.url));',
			'const DYN_TARGET = path.join(ROOT, "core.mjs");',
			'const makePath = (name) => path.join(ROOT, name);',
			'export async function run(arg) {',
			'  const a = boot(1);',
			'  const b = helper(2);',
			'  const c = cycA();',
			'  const d = base.alpha();',
			'  const e = base.beta();',
			'  const m1 = await import(pathToFileURL(DYN_TARGET).href);',
			'  const m2 = await import(pathToFileURL(makePath("barrel.mjs")).href);',
			'  const dyn = await import(arg);',
			'  return { a, b, c, d, e, m1, m2, dyn };',
			'}',
			'export function shadowed() {',
			'  const helper = () => 99;',
			'  const load = () => 100;',
			'  return helper() + load();',
			'}',
		].join('\n'),
		'src/unrelated.mjs': 'function load() { return 0; }\nexport function useLocal() { return load(); }\n',
		'src/types.ts': 'import type { Foo } from "./core.mjs";\nimport { load } from "./core.mjs";\nexport function tsRun(): number { return load(1); }\n',
	});

	const map = mod.buildCodeMap(dir, { useCache: false });
	assert.equal(map.ok, true);

	// Resolved callers of src/core.mjs#load: caller.mjs via barrel boot (line 10) and types.ts (line 3),
	// NOT unrelated.mjs and NOT shadowed() in caller.mjs.
	const loadCallers = mod.queryCallers(map, 'src/core.mjs#load');
	assert.equal(loadCallers.ok, true);
	const loadFiles = loadCallers.callers.map((c) => `${c.file}:${c.line}`);
	assert.ok(loadFiles.some((x) => x.startsWith('src/caller.mjs:10')), `expected caller.mjs:10 in ${loadFiles}`);
	assert.ok(loadFiles.some((x) => x.startsWith('src/types.ts:3')), `expected types.ts:3 in ${loadFiles}`);
	assert.ok(!loadFiles.some((x) => x.startsWith('src/unrelated.mjs')), `unexpected FP from unrelated.mjs: ${loadFiles}`);
	assert.ok(!loadFiles.some((x) => x === 'src/caller.mjs:23'), `unexpected shadowed FP: ${loadFiles}`);

	// Shadowed helper() at line 23 must NOT be counted as a call to src/core.mjs#helper
	const helperCallers = mod.queryCallers(map, 'src/core.mjs#helper');
	assert.equal(helperCallers.ok, true);
	assert.ok(helperCallers.callers.some((c) => c.file === 'src/caller.mjs' && c.line === 11));
	assert.ok(!helperCallers.callers.some((c) => c.file === 'src/caller.mjs' && c.line === 23), 'local shadow must not count as caller');

	// Cyclic re-export resolves without infinite loop
	const cycCallers = mod.queryCallers(map, 'src/cycle-a.mjs#cycA');
	assert.equal(cycCallers.ok, true);
	assert.ok(cycCallers.callers.some((c) => c.file === 'src/caller.mjs' && c.line === 12));

	// Constant-path folding resolved DYN_TARGET and makePath("barrel.mjs"), while import(arg) is flagged dynamic
	const callerInfo = map.files['src/caller.mjs'];
	assert.ok(callerInfo.imports.some((i) => i.target === 'src/core.mjs'), 'expected constant-folded import to src/core.mjs');
	assert.ok(callerInfo.imports.some((i) => i.target === 'src/barrel.mjs'), 'expected helper-folded import to src/barrel.mjs');
	assert.ok(callerInfo.dynamicLoads.length >= 1, 'expected unresolvable import(arg) in dynamicLoads');

	// CJS spread exports alpha, beta, gamma
	const spreadInfo = map.files['src/cjs-spread.cjs'];
	assert.ok(spreadInfo.resolvedExports.has('alpha') && spreadInfo.resolvedExports.has('gamma'));
});

// why: catches inaccurate line numbers on CommonJS object member call edges in code-map
test('U1 Neon R3: line-indexed cjsObject edges record exact line numbers per member call', async () => {
	const mod = await load();
	const dir = makeTmpDir('cjsobj');
	writeFiles(dir, {
		'lib/util.cjs': 'exports.foo = () => 1;\nexports.bar = () => 2;\n',
		'lib/use.cjs': [
			'const util = require("./util.cjs");',
			'function a() {',
			'  return util.foo();',
			'}',
			'function b() {',
			'  const x = util.bar();',
			'  const y = util.foo();',
			'  return x + y;',
			'}',
			'module.exports = { a, b };',
		].join('\n'),
	});

	const map = mod.buildCodeMap(dir, { useCache: false });
	const fooCallers = mod.queryCallers(map, 'lib/util.cjs#foo');
	assert.equal(fooCallers.ok, true);
	const fooLines = fooCallers.callers.filter((c) => c.file === 'lib/use.cjs').map((c) => c.line).sort((a, b) => a - b);
	assert.deepEqual(fooLines, [3, 7], 'cjsObject edges must preserve exact lines [3, 7]');
	assert.ok(fooCallers.callers.every((c) => c.edgeKind === 'cjsObject'));

	const barCallers = mod.queryCallers(map, 'lib/util.cjs#bar');
	assert.equal(barCallers.ok, true);
	const barLines = barCallers.callers.filter((c) => c.file === 'lib/use.cjs').map((c) => c.line);
	assert.deepEqual(barLines, [6], 'cjsObject bar edge must be at line 6');
});

// why: catches quadratic or exponential ReDoS stalls in the code-map lexer on hostile inputs
test('U1 B1 ReDoS: O(n) lexer handles hostile 50 KB inputs quickly', async () => {
	const mod = await load();
	const hostile = [
		'/* ' + '*'.repeat(20000) + ' */',
		'const s = "' + '\\"'.repeat(10000) + '";',
		'const r = /' + '[a/b]'.repeat(4000) + '/g;',
		'const t = `' + '${1 + 2}'.repeat(2000) + '`;',
	].join('\n');
	const tokens = mod.tokenize(hostile);
	assert.ok(tokens.length > 0 && tokens.length <= hostile.length, `expected linear token count, got ${tokens.length}`);
});

// why: catches clean-HEAD cache misses, dirty overlay drift, tampered cache acceptance, or junction traversal in code-map
test('U1 B2: git-blob-SHA clean-HEAD cache, warm reuse, dirty overlay, tamper refusal, junction refusal', async () => {
	const mod = await load();
	const dir = makeTmpDir('b2');
	const headSha = initGitRepo(dir, {
		'src/a.mjs': 'export function greet() { return "hi"; }\n',
		'src/b.mjs': 'import { greet } from "./a.mjs";\nexport function main() { return greet(); }\n',
	});

	// Cold build writes cache pack
	const cold = mod.buildCodeMap(dir);
	assert.equal(cold.ok, true);
	assert.equal(cold.cache.hit, false);
	const commonDir = git(dir, ['rev-parse', '--git-common-dir']);
	const absCommon = path.resolve(dir, commonDir);
	const packPath = path.join(absCommon, 'kit-code-map', `map.${headSha.slice(0, 8)}.json`);
	assert.ok(fs.existsSync(packPath), `expected pack at ${packPath}`);
	const cleanPackBytes = fs.readFileSync(packPath, 'utf8');
	const [headerLine] = cleanPackBytes.split('\n');
	const header = JSON.parse(headerLine);
	assert.equal(header.headSha, headSha);
	assert.match(header.sha256, /^[0-9a-f]{64}$/);

	// Warm build reuses shards
	const warm = mod.buildCodeMap(dir);
	assert.equal(warm.ok, true);
	assert.equal(warm.cache.hit, true);
	assert.equal(warm.cache.parsedCount, 0);

	// Dirty edit in memory only: pack on disk stays byte-identical to clean build
	fs.writeFileSync(
		path.join(dir, 'src', 'b.mjs'),
		'import { greet } from "./a.mjs";\nexport function main() { return greet() + greet(); }\nexport function extraDirty() { return 42; }\n',
		'utf8'
	);
	const dirty = mod.buildCodeMap(dir);
	assert.equal(dirty.ok, true);
	assert.ok(dirty.files['src/b.mjs'].exports.some((e) => e.name === 'extraDirty'), 'dirty overlay must show extraDirty');
	assert.equal(fs.readFileSync(packPath, 'utf8'), cleanPackBytes, 'dirty build must not mutate clean-HEAD pack');

	// Tampered cache file is refused and rebuilt
	fs.writeFileSync(packPath, cleanPackBytes.replace('"greet"', '"tampered"'), 'utf8');
	const afterTamper = mod.buildCodeMap(dir);
	assert.equal(afterTamper.ok, true);
	assert.equal(afterTamper.cache.refused, true);

	// Junctioned / symlinked cache directory is refused (no write through link)
	const outsideDir = makeTmpDir('b2-outside');
	const cacheDir = path.join(absCommon, 'kit-code-map');
	fs.rmSync(cacheDir, { recursive: true, force: true });
	fs.symlinkSync(outsideDir, cacheDir, process.platform === 'win32' ? 'junction' : 'dir');
	const afterLink = mod.buildCodeMap(dir);
	assert.equal(afterLink.ok, true);
	assert.equal(afterLink.cache.refused, true);
	assert.equal(fs.readdirSync(outsideDir).length, 0, 'must never write through symlink/junction cache dir');
});

// why: catches crashes or OOM when code-map encounters >512 KB source files or HEAD blobs
test('U1 Neon R3: >512 KB file and HEAD blob fallback skips cleanly without crashing', async () => {
	const mod = await load();
	const dir = makeTmpDir('bigblob');
	const bigContent = 'export const BIG = "' + 'x'.repeat(530 * 1024) + '";\n';
	initGitRepo(dir, {
		'src/small.mjs': 'export function ok() { return 1; }\n',
		'src/huge.mjs': bigContent,
	});

	// Cold build on clean HEAD with >512 KB committed blob
	const map1 = mod.buildCodeMap(dir);
	assert.equal(map1.ok, true);
	assert.ok(map1.files['src/small.mjs'], 'small file must be indexed');
	assert.equal(map1.skippedFiles['src/huge.mjs'], 'size_cap');

	// Dirty edit to small.mjs while huge.mjs remains >512 KB in HEAD
	fs.writeFileSync(path.join(dir, 'src', 'huge.mjs'), 'export const TINY = 1;\n', 'utf8');
	const map2 = mod.buildCodeMap(dir);
	assert.equal(map2.ok, true);
	assert.ok(map2.files['src/huge.mjs'], 'dirty small version of huge.mjs should be overlaid in memory');
});

// why: catches spawn-only or import-linked test suites being missed by the K150 advisory ranker
test('U1 B3: spawn-aware K150 advisory test ranker discovers import and spawn-only tests', async () => {
	const mod = await load();
	const dir = makeTmpDir('b3');
	writeFiles(dir, {
		'user/kit-tools/cli-tool.mjs': 'export function runTool() { return 1; }\n',
		'user/kit-tools/lib-tool.mjs': 'export function calc(x) { return x * 2; }\n',
		'tests/cli-tool.test.mjs': [
			'import { spawnSync } from "node:child_process";',
			'import path from "node:path";',
			'const TOOL = path.join(process.cwd(), "user", "kit-tools", "cli-tool.mjs");',
			'spawnSync(process.execPath, [TOOL, "--help"]);',
		].join('\n'),
		'tests/lib-heavy.test.mjs': [
			'import { calc } from "../user/kit-tools/lib-tool.mjs";',
			'calc(1); calc(2); calc(3); calc(4);',
		].join('\n'),
		'tests/lib-light.test.mjs': [
			'import { calc } from "../user/kit-tools/lib-tool.mjs";',
			'calc(1);',
		].join('\n'),
		'tests/unrelated.test.mjs': 'const x = 1;\n',
	});

	const map = mod.buildCodeMap(dir, { useCache: false });

	const cliTests = mod.queryTests(map, 'user/kit-tools/cli-tool.mjs');
	assert.equal(cliTests.ok, true);
	assert.equal(cliTests.advisory, true);
	assert.equal(cliTests.tests[0].file, 'tests/cli-tool.test.mjs');
	assert.ok(cliTests.tests[0].reasons.includes('spawns'));

	const libTests = mod.queryTests(map, 'user/kit-tools/lib-tool.mjs');
	assert.equal(libTests.ok, true);
	assert.equal(libTests.tests[0].file, 'tests/lib-heavy.test.mjs');
	assert.equal(libTests.tests[1].file, 'tests/lib-light.test.mjs');
});

// why: catches focus capsules exceeding the 1,036-byte pure-ASCII budget or dropping truncation markers
test('U1 B4: focus capsule strictly <= 1,036 B pure ASCII with +N more truncation', async () => {
	const mod = await load();
	const dir = makeTmpDir('b4');
	const exportsList = Array.from({ length: 40 }, (_, i) => `export function veryLongExportedFunctionName_${i}() { return ${i}; }`).join('\n');
	const files = { 'src/hub.mjs': exportsList + '\n' };
	for (let i = 0; i < 45; i++) {
		files[`src/consumer_${String(i).padStart(2, '0')}.mjs`] =
			`import { veryLongExportedFunctionName_0 } from "./hub.mjs";\nveryLongExportedFunctionName_0();\n`;
	}
	writeFiles(dir, files);

	const map = mod.buildCodeMap(dir, { useCache: false });
	const res = mod.queryFocus(map, 'src/hub.mjs');
	assert.equal(res.ok, true);
	assert.ok(Buffer.byteLength(res.capsule, 'utf8') <= 1036, `capsule was ${Buffer.byteLength(res.capsule, 'utf8')} B (> 1036 B)`);
	assert.equal(res.bytes, Buffer.byteLength(res.capsule, 'utf8'));
	assert.match(res.capsule, /\+\d+ more/);
	assert.ok(/^[\x20-\x7e\n]+$/.test(res.capsule), 'capsule must be pure ASCII');
});

// why: catches path traversal, NUL/backslash injection, secret-file reads, or ambiguous lookup bugs in safeStat
test('U1 Neon R3 hardening: safeStat rejects \\\\, \\0, traversal, SECRET_PATH; AMBIGUOUS and NOT FOUND', async () => {
	const mod = await load();
	const dir = makeTmpDir('hardening');
	writeFiles(dir, {
		'src/a.mjs': 'export function dupName() { return 1; }\n',
		'src/b.mjs': 'export function dupName() { return 2; }\n',
		'.env': 'API_KEY=not-a-real-secret\n',
		'secrets/config.mjs': 'export const X = 1;\n',
		'id_rsa': 'dummy\n',
	});

	// safeStat rejects backslash and NUL byte
	const bs = mod.safeStat(dir, 'src\\a.mjs');
	assert.equal(bs.ok, false);
	assert.equal(bs.code, 'INVALID_PATH');

	const nul = mod.safeStat(dir, 'src/a.mjs\0.txt');
	assert.equal(nul.ok, false);
	assert.equal(nul.code, 'INVALID_PATH');

	// Traversal rejected
	const trav = mod.safeStat(dir, '../outside.mjs');
	assert.equal(trav.ok, false);
	assert.equal(trav.code, 'TRAVERSAL');

	// SECRET_PATH rejected
	for (const sec of ['.env', 'secrets/config.mjs', 'id_rsa']) {
		const r = mod.safeStat(dir, sec);
		assert.equal(r.ok, false, `expected ${sec} to be refused`);
		assert.equal(r.code, 'SECRET_PATH');
	}

	const map = mod.buildCodeMap(dir, { useCache: false });
	// Secret files must never be indexed
	assert.equal(map.files['secrets/config.mjs'], undefined);

	// AMBIGUOUS bare symbol
	const amb = mod.queryFocus(map, 'dupName');
	assert.equal(amb.ok, false);
	assert.equal(amb.code, 'AMBIGUOUS');
	assert.equal(amb.candidates.length, 2);

	// NOT FOUND file and symbol
	const nf1 = mod.queryFocus(map, 'src/does-not-exist.mjs');
	assert.equal(nf1.ok, false);
	assert.equal(nf1.code, 'NOT_FOUND');

	const nf2 = mod.queryFocus(map, 'src/a.mjs#nope');
	assert.equal(nf2.ok, false);
	assert.equal(nf2.code, 'NOT_FOUND');

	// SECRET_PATH via queryFocus
	const sp = mod.queryFocus(map, '.env');
	assert.equal(sp.ok, false);
	assert.equal(sp.code, 'SECRET_PATH');
});

// why: catches POSIX file symlinks escaping repo containment in code-map safeStat
test('U1 Neon R3 hardening: Linux/POSIX file symlink rejected by safeStat', { needs: 'posix' }, async () => {
	const mod = await load();
	const dir = makeTmpDir('posix-sym');
	const outside = makeTmpDir('posix-out');
	fs.writeFileSync(path.join(outside, 'leak.mjs'), 'export const X = 1;\n', 'utf8');
	fs.symlinkSync(path.join(outside, 'leak.mjs'), path.join(dir, 'link.mjs'));

	const res = mod.safeStat(dir, 'link.mjs');
	assert.equal(res.ok, false);
	assert.equal(res.code, 'SYMLINK');

	const map = mod.buildCodeMap(dir, { useCache: false });
	assert.equal(map.files['link.mjs'], undefined);
});

// why: catches directory symlinks or Windows junctions escaping repo containment in code-map safeStat
test('U1 Neon R3 hardening: directory symlink/junction in repo rejected by safeStat', { windows: 'also' }, async () => {
	const mod = await load();
	const dir = makeTmpDir('dir-sym');
	const outside = makeTmpDir('dir-out');
	fs.writeFileSync(path.join(outside, 'leak.mjs'), 'export const X = 1;\n', 'utf8');
	fs.symlinkSync(outside, path.join(dir, 'linked'), process.platform === 'win32' ? 'junction' : 'dir');

	const res = mod.safeStat(dir, 'linked/leak.mjs');
	assert.equal(res.ok, false);
	assert.equal(res.code, 'SYMLINK');
});

// why: catches broken CLI subcommands or ignored codeMap.mode off setting in code-map
test('U1 Neon R3 CLI: focus|callers|impact|tests|overview and codeMap.mode: "off"', async () => {
	await load();
	const dir = makeTmpDir('cli');
	initGitRepo(dir, {
		'src/leaf.mjs': 'export function leafFn() { return 1; }\n',
		'src/mid.mjs': 'import { leafFn } from "./leaf.mjs";\nexport function midFn() { return leafFn(); }\n',
		'src/top.mjs': 'import { midFn } from "./mid.mjs";\nexport function topFn() { return midFn(); }\n',
		'tests/leaf.test.mjs': 'import { leafFn } from "../src/leaf.mjs";\nleafFn();\n',
	});

	// focus
	const f = runCli(['focus', 'src/leaf.mjs#leafFn', '--repo', dir]);
	assert.equal(f.status, 0, f.stderr);
	assert.match(f.stdout, /FOCUS src\/leaf\.mjs#leafFn/);
	assert.ok(Buffer.byteLength(f.stdout, 'utf8') <= 1036);

	// callers
	const c = runCli(['callers', 'src/leaf.mjs#leafFn', '--repo', dir, '--json']);
	assert.equal(c.status, 0, c.stderr);
	const cJson = JSON.parse(c.stdout);
	assert.equal(cJson.ok, true);
	assert.ok(cJson.callers.some((x) => x.file === 'src/mid.mjs'));

	// impact (transitive: mid.mjs and top.mjs)
	const imp = runCli(['impact', 'src/leaf.mjs', '--repo', dir, '--json']);
	assert.equal(imp.status, 0, imp.stderr);
	const impJson = JSON.parse(imp.stdout);
	assert.equal(impJson.ok, true);
	assert.ok(impJson.files.includes('src/mid.mjs'));
	assert.ok(impJson.files.includes('src/top.mjs'));

	// tests
	const t = runCli(['tests', 'src/leaf.mjs', '--repo', dir, '--json']);
	assert.equal(t.status, 0, t.stderr);
	const tJson = JSON.parse(t.stdout);
	assert.equal(tJson.ok, true);
	assert.equal(tJson.advisory, true);
	assert.equal(tJson.tests[0].file, 'tests/leaf.test.mjs');

	// overview
	const ov = runCli(['overview', '--repo', dir, '--json']);
	assert.equal(ov.status, 0, ov.stderr);
	const ovJson = JSON.parse(ov.stdout);
	assert.equal(ovJson.ok, true);
	assert.equal(ovJson.files, 4);

	// NOT FOUND exits non-zero
	const nf = runCli(['focus', 'src/missing.mjs', '--repo', dir]);
	assert.notEqual(nf.status, 0);
	assert.match(nf.stderr + nf.stdout, /NOT_FOUND|NOT FOUND/);

	// SECRET_PATH exits non-zero
	const sp = runCli(['focus', '.env', '--repo', dir]);
	assert.notEqual(sp.status, 0);
	assert.match(sp.stderr + sp.stdout, /SECRET_PATH/);

	// codeMap.mode: "off" disables CLI cleanly
	fs.writeFileSync(path.join(dir, 'kit.config.json'), JSON.stringify({ codeMap: { mode: 'off' } }), 'utf8');
	const off = runCli(['focus', 'src/leaf.mjs', '--repo', dir, '--json']);
	assert.equal(off.status, 0, off.stderr);
	const offJson = JSON.parse(off.stdout);
	assert.equal(offJson.disabled, true);
});

// why: catches Windows NTFS ADS colon paths and trailing dot/space SECRET_FILE bypasses in code-map safeStat
test('Sweep L1 R1-F4: safeStat rejects colons (NTFS ADS) and trailing dot/space SECRET_FILE variants', async () => {
	const mod = await load();
	const dir = makeTmpDir('r1f4');
	writeFiles(dir, {
		'src/a.mjs': 'export const a = 1;\n',
		'.env': 'SECRET=1\n',
	});

	for (const ads of ['.env::$DATA', 'src/a.mjs::$DATA', 'foo:bar']) {
		const r = mod.safeStat(dir, ads);
		assert.equal(r.ok, false, `expected ${ads} to be rejected`);
		assert.equal(r.code, 'INVALID_PATH', `expected INVALID_PATH for ${ads}, got ${r.code}`);
	}

	for (const sec of ['.env.', '.env ', '.env . ', 'id_rsa.', 'id_rsa ', 'secrets /config.mjs', 'secrets./config.mjs', 'cert.pem.', 'cert.key ']) {
		const r = mod.safeStat(dir, sec);
		assert.equal(r.ok, false, `expected ${sec} to be rejected`);
		assert.equal(r.code, 'SECRET_PATH', `expected SECRET_PATH for ${sec}, got ${r.code}`);
	}
});

// why: catches symlink/junction commonDir ancestors and hard-linked cache pack paths in code-map
test('Sweep L1 R1-F5: symlink/junction ancestor of commonDir and hard-linked packPath are refused', async () => {
	const mod = await load();
	const dir = makeTmpDir('r1f5');
	const headSha = initGitRepo(dir, {
		'src/a.mjs': 'export function a() { return 1; }\n',
	});

	// 1. Hard-linked packPath (nlink !== 1) is refused on both read and write
	const cold = mod.buildCodeMap(dir);
	assert.equal(cold.ok, true);
	const absCommon = path.resolve(dir, git(dir, ['rev-parse', '--git-common-dir']));
	const packPath = path.join(absCommon, 'kit-code-map', `map.${headSha.slice(0, 8)}.json`);
	const hardCopy = path.join(absCommon, 'kit-code-map', 'hardlink-pack.json');
	fs.linkSync(packPath, hardCopy);
	const afterHardLink = mod.buildCodeMap(dir);
	assert.equal(afterHardLink.ok, true);
	assert.equal(afterHardLink.cache.refused, true, 'hard-linked packPath must be refused');
	fs.rmSync(hardCopy, { force: true });

	// 2. Repo accessed through a symlinked/junctioned ancestor directory refuses cache & index writes
	const linkRoot = path.join(makeTmpDir('r1f5-link'), 'repo-link');
	fs.symlinkSync(dir, linkRoot, process.platform === 'win32' ? 'junction' : 'dir');
	fs.rmSync(path.join(absCommon, 'kit-code-map'), { recursive: true, force: true });
	const viaLink = mod.buildCodeMap(linkRoot);
	assert.equal(viaLink.ok, true);
	assert.equal(viaLink.cache.refused, true, 'symlinked commonDir ancestor must refuse cache');
	assert.equal(fs.existsSync(path.join(absCommon, 'kit-code-map')), false, 'must not create cache dir through symlinked ancestor');
});

// why: catches staged renames or staged new files missing from the live code-map overlay
test('Sweep L1 R6-F1: staged rename (git mv) and staged new file (git add) are reflected in live map', async () => {
	const mod = await load();
	const dir = makeTmpDir('r6f1');
	initGitRepo(dir, {
		'src/old.mjs': 'export function legacy() { return 1; }\n',
		'src/app.mjs': 'import { legacy } from "./old.mjs";\nexport function run() { return legacy(); }\n',
	});
	// Warm cache first
	assert.equal(mod.buildCodeMap(dir).ok, true);

	// Stage rename src/old.mjs -> src/renamed.mjs and stage a brand new file src/added.mjs
	git(dir, ['mv', 'src/old.mjs', 'src/renamed.mjs']);
	fs.writeFileSync(path.join(dir, 'src', 'added.mjs'), 'import { legacy } from "./renamed.mjs";\nexport function useRenamed() { return legacy(); }\n', 'utf8');
	git(dir, ['add', 'src/added.mjs']);

	const map = mod.buildCodeMap(dir);
	assert.equal(map.ok, true);
	assert.equal(map.files['src/old.mjs'], undefined, 'renamed-away HEAD file must not remain in live map');
	assert.ok(map.files['src/renamed.mjs'], 'renamed destination must be in live map');
	assert.ok(map.files['src/added.mjs'], 'staged new file must be in live map');
	const callers = mod.queryCallers(map, 'src/renamed.mjs#legacy');
	assert.equal(callers.ok, true);
	assert.ok(callers.callers.some((c) => c.file === 'src/added.mjs' && c.line === 2), 'staged new file must resolve callers to renamed file');
});

// why: catches codeMap.mode off at repo root being bypassed when invoked from a subdirectory
test('Sweep L1 R6-F2: codeMap.mode: "off" at repo root disables buildCodeMap from subdirectory', async () => {
	const mod = await load();
	const dir = makeTmpDir('r6f2');
	initGitRepo(dir, {
		'kit.config.json': JSON.stringify({ codeMap: { mode: 'off' } }),
		'src/a.mjs': 'export function a() { return 1; }\n',
	});
	const res = mod.buildCodeMap(path.join(dir, 'src'));
	assert.equal(res.ok, true);
	assert.equal(res.disabled, true);
});

// why: catches Windows CRLF working-tree files thrashing the clean-HEAD blob-SHA cache in code-map
test('Sweep L1 R6-F3: clean HEAD files with CRLF on disk do not thrash cache', async () => {
	const mod = await load();
	const dir = makeTmpDir('r6f3');
	initGitRepo(dir, {
		'src/a.mjs': 'export function a() {\n  return 1;\n}\n',
	});
	// Simulate CRLF checkout on disk while git status considers file clean (core.autocrlf=true)
	git(dir, ['config', 'core.autocrlf', 'true']);
	fs.writeFileSync(path.join(dir, 'src', 'a.mjs'), 'export function a() {\r\n  return 1;\r\n}\r\n', 'utf8');

	const cold = mod.buildCodeMap(dir);
	assert.equal(cold.ok, true);
	const warm = mod.buildCodeMap(dir);
	assert.equal(warm.ok, true);
	assert.equal(warm.cache.hit, true);
	assert.equal(warm.cache.parsedCount, 0, 'CRLF clean file must not cause cache thrash');
});

// why: catches CRLF backslash line continuations corrupting string or template tokenization in code-map
test('Sweep L1 R6-F4: tokenize handles \\\\\\r\\n line continuation in strings and templates', async () => {
	const mod = await load();
	const src = [
		'const s = "hello\\\r\nworld";',
		'const t = `foo\\\r\nbar`;',
		'export function after() { return s + t; }',
	].join('\r\n');
	const tokens = mod.tokenize(src);
	const strTok = tokens.find((tk) => tk.type === 'str');
	assert.ok(strTok && strTok.value === 'helloworld', `expected joined string, got ${JSON.stringify(strTok)}`);
	const fnTok = tokens.find((tk) => tk.type === 'id' && tk.value === 'after');
	assert.ok(fnTok && fnTok.line === 5, `expected function after on line 5, got ${JSON.stringify(fnTok)}`);
});

// why: catches named ESM import statements recording false ref callers on the import line in code-map
test('Sweep L1 R6-F5: named ESM import does not record a false ref caller on the import line', async () => {
	const mod = await load();
	const dir = makeTmpDir('r6f5');
	writeFiles(dir, {
		'src/a.mjs': 'export function greet() { return "hi"; }\nexport function unused() { return 0; }\n',
		'src/b.mjs': [
			'import { greet, unused } from "./a.mjs";',
			'export function run() {',
			'  return greet();',
			'}',
		].join('\n'),
	});
	const map = mod.buildCodeMap(dir, { useCache: false });
	const greetCallers = mod.queryCallers(map, 'src/a.mjs#greet');
	assert.equal(greetCallers.ok, true);
	assert.deepEqual(greetCallers.callers.map((c) => `${c.file}:${c.line}:${c.kind}`), ['src/b.mjs:3:call']);

	const unusedCallers = mod.queryCallers(map, 'src/a.mjs#unused');
	assert.equal(unusedCallers.ok, true);
	assert.deepEqual(unusedCallers.callers, [], 'unused named import must have zero callers');
});
