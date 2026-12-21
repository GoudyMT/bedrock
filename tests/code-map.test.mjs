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
	git(root, ['init', '-q']);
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
