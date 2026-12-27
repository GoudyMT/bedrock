// #221-P6-CLEANUP-A U1 (v2.6.1): the shared helpers in user/kit-tools/tool-helpers.cjs. The file holds what 22 groups of tool
// files used to copy; these tests pin each helper's behaviour on real folders and real processes (no mocks), and one test proves
// an installed layout (the tool files copied into a lone folder) still loads it, so the try/catch fallbacks in the hooks that
// require spof20-core.cjs and lock-core.cjs never read a missing helper as "no module".
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import kitTemp from '../project/.claude/kit-temp.cjs';
import { test } from './harness.mjs';
import { fileURLToPath, pathToFileURL } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const TOOLS = path.join(HERE, '..', 'user', 'kit-tools');
const HELPERS = path.join(TOOLS, 'tool-helpers.cjs');
const require = createRequire(import.meta.url);

function loaded() {
	assert.ok(fs.existsSync(HELPERS), 'user/kit-tools/tool-helpers.cjs exists');
	return require(HELPERS);
}

function tmp() {
	return kitTemp.makeTemp('tool-helpers-');
}

// why: pin: tool-helpers.cjs exports all 15 deduplicated shared helpers
test('exports every shared helper', () => {
	const h = loaded();
	for (const name of [
		'runDirectly', 'isPrintableAsciiBuffer', 'isPureAsciiBuffer', 'makeFault', 'lstatOrNull', 'pidAlive', 'canonJson',
		'sameRepo', 'isLinkPath', 'writeAtomic', 'isWorkingTreeKeyPath', 'validateKitGuardKeyPath', 'markerCandidates',
		'loadAgentMarkers', 'agentEnv',
	]) assert.equal(typeof h[name], 'function', name);
});

// why: pin: tool-helpers.cjs loads cleanly from both ESM import and CJS require
test('both .mjs and .cjs callers load it (named import and require)', async () => {
	loaded();
	const esm = await import(pathToFileURL(HELPERS).href);
	assert.equal(typeof esm.runDirectly, 'function');
	assert.equal(typeof esm.canonJson, 'function');
	assert.equal(esm.canonJson, require(HELPERS).canonJson);
});

// why: catches runDirectly returning true when imported instead of executed directly
test('runDirectly: true only for the module node was started on', () => {
	const h = loaded();
	const dir = tmp();
	try {
		const probe = path.join(dir, 'probe.mjs');
		fs.writeFileSync(probe, `import { createRequire } from 'node:module';\nconst r = createRequire(import.meta.url)(${JSON.stringify(HELPERS)}).runDirectly(import.meta.url);\nprocess.stdout.write(String(r));\n`);
		const out = spawnSync(process.execPath, [probe], { encoding: 'utf8' });
		assert.equal(out.stdout, 'true');
		const via = path.join(dir, 'via.mjs');
		fs.writeFileSync(via, `import ${JSON.stringify(pathToFileURL(probe).href)};\n`);
		const imported = spawnSync(process.execPath, [via], { encoding: 'utf8' });
		assert.equal(imported.stdout, 'false');
		assert.equal(h.runDirectly('not a url'), false);
	} finally {
		fs.rmSync(dir, { recursive: true, force: true });
	}
});

// why: guards rule:security-standards ASCII buffer checks accept tab, LF, CR, and 0x20-0x7e only
test('isPrintableAsciiBuffer and isPureAsciiBuffer: tab, LF, CR and 0x20-0x7e only', () => {
	const h = loaded();
	for (const fn of [h.isPrintableAsciiBuffer, h.isPureAsciiBuffer]) {
		assert.equal(fn(Buffer.from('plain text\r\n\t~')), true);
		assert.equal(fn(Buffer.alloc(0)), true);
		assert.equal(fn(Buffer.from([0x41, 0x00])), false);
		assert.equal(fn(Buffer.from([0x7f])), false);
		assert.equal(fn(Buffer.from([0xc3, 0xa9])), false);
	}
});

// why: guards rule:security-standards makeFault sets exitCode 2 and hookFault true
test('makeFault: exitCode 2, hookFault, the given code', () => {
	const h = loaded();
	const e = h.makeFault('boom', 'X_FAULT');
	assert.ok(e instanceof Error);
	assert.equal(e.message, 'boom');
	assert.equal(e.code, 'X_FAULT');
	assert.equal(e.exitCode, 2);
	assert.equal(e.hookFault, true);
	assert.equal(typeof h.makeFault('m').code, 'string');
});

// why: catches lstatOrNull swallowing non-ENOENT errors instead of rethrowing
test('lstatOrNull: a missing path is null, a present one a Stats, another error throws', () => {
	const h = loaded();
	const dir = tmp();
	try {
		assert.equal(h.lstatOrNull(path.join(dir, 'nope')), null);
		assert.ok(h.lstatOrNull(dir).isDirectory());
		assert.throws(() => h.lstatOrNull('bad\0path'), (e) => e.code !== 'ENOENT');
		if (process.platform !== 'win32') {
			const file = path.join(dir, 'f');
			fs.writeFileSync(file, 'x');
			assert.throws(() => h.lstatOrNull(path.join(file, 'child')), (e) => e.code === 'ENOTDIR');
		}
	} finally {
		fs.rmSync(dir, { recursive: true, force: true });
	}
});

// why: catches pidAlive treating invalid or exited PIDs as alive
test('pidAlive: this process is alive; a bad pid or a gone process is not', () => {
	const h = loaded();
	assert.equal(h.pidAlive(process.pid), true);
	assert.equal(h.pidAlive(0), false);
	assert.equal(h.pidAlive(-5), false);
	assert.equal(h.pidAlive(1.5), false);
	assert.equal(h.pidAlive('12'), false);
	const done = spawnSync(process.execPath, ['-e', '0']);
	assert.equal(h.pidAlive(done.pid), false);
});

// why: catches key-order or array-order regressions in canonJson
test('canonJson: keys sorted at every depth, undefined dropped, arrays keep order', () => {
	const h = loaded();
	assert.equal(h.canonJson({ b: 1, a: { d: 2, c: [3, undefined, { z: 1, y: undefined }] }, u: undefined }), '{"a":{"c":[3,null,{"z":1}],"d":2},"b":1}');
	assert.equal(h.canonJson(undefined), 'null');
	assert.equal(h.canonJson(null), 'null');
	assert.equal(h.canonJson('s'), '"s"');
	assert.equal(h.canonJson([]), '[]');
	assert.equal(h.canonJson({}), '{}');
});

// why: catches path-normalization or non-string regressions in sameRepo
test('sameRepo: one folder by two spellings is the same; strings only', () => {
	const h = loaded();
	const dir = tmp();
	try {
		assert.equal(h.sameRepo(dir, path.join(dir, '.', 'x', '..')), true);
		assert.equal(h.sameRepo(dir, path.dirname(dir)), false);
		assert.equal(h.sameRepo('', dir), false);
		assert.equal(h.sameRepo(dir, null), false);
		assert.equal(h.sameRepo(path.join(dir, 'gone'), path.join(dir, 'gone')), true);
	} finally {
		fs.rmSync(dir, { recursive: true, force: true });
	}
});

// why: guards rule:security-standards isLinkPath detects links and fails closed on non-ENOENT stat errors
test('isLinkPath: a link is true, a plain file or a missing path is false', { windows: 'also' }, (t) => {
	const h = loaded();
	const dir = tmp();
	try {
		const file = path.join(dir, 'f');
		fs.writeFileSync(file, 'x');
		assert.equal(h.isLinkPath(file), false);
		assert.equal(h.isLinkPath(path.join(dir, 'missing')), false);
		assert.equal(h.isLinkPath('bad\0path'), true, 'non-ENOENT lstat errors fail closed');
		const targetDir = path.join(dir, 'sub');
		fs.mkdirSync(targetDir);
		const link = path.join(dir, 'l');
		try {
			fs.symlinkSync(process.platform === 'win32' ? targetDir : file, link, process.platform === 'win32' ? 'junction' : undefined);
		} catch {
			t.skip('symlinks are not allowed here');
			return;
		}
		assert.equal(h.isLinkPath(link), true);
	} finally {
		fs.rmSync(dir, { recursive: true, force: true });
	}
});

// why: catches temp-file leaks or non-atomic replacement in writeAtomic
test('writeAtomic: creates folders, writes the content, leaves no tmp file, replaces an existing file', () => {
	const h = loaded();
	const dir = tmp();
	try {
		const target = path.join(dir, 'a', 'b', 'out.txt');
		h.writeAtomic(target, 'one');
		assert.equal(fs.readFileSync(target, 'utf8'), 'one');
		h.writeAtomic(target, 'two');
		assert.equal(fs.readFileSync(target, 'utf8'), 'two');
		assert.deepEqual(fs.readdirSync(path.dirname(target)), ['out.txt']);
	} finally {
		fs.rmSync(dir, { recursive: true, force: true });
	}
});

// why: guards rule:security-standards validateKitGuardKeyPath fails closed on invalid, symlinked, working-tree, and omitted-opts paths
test('validateKitGuardKeyPath: the same fail-closed reasons the canary and intent copies gave', () => {
	const h = loaded();
	const dir = tmp();
	const noLink = () => false;
	try {
		const bad = (p, opts, hasLink) => h.validateKitGuardKeyPath(p, opts, hasLink || noLink);
		assert.equal(bad('', {}).code, 'MISSING_KEY_PATH');
		assert.equal(bad('rel/kit-guard/k', {}).code, 'INVALID_KEY_PATH');
		assert.equal(bad(path.join(dir, 'kit-guard', '..', 'k'), {}).code, 'INVALID_KEY_PATH');
		assert.equal(bad(path.join(dir, 'k'), {}).reason, 'key_path_outside_kit_guard');
		assert.equal(bad(path.join(dir, 'kit-guard', 'k'), undefined, noLink).ok, true, 'undefined opts defaults cleanly');
		assert.equal(bad(path.join(dir, 'kit-guard', 'k'), null, noLink).ok, true, 'null opts defaults cleanly');
		assert.equal(bad(path.join(dir, 'kit-guard', 'k'), {}, () => true).code, 'SYMLINK_REJECTED');
		fs.mkdirSync(path.join(dir, 'tree', '.git'), { recursive: true });
		fs.mkdirSync(path.join(dir, 'tree', 'kit-guard'), { recursive: true });
		const inTree = path.join(dir, 'tree', 'kit-guard', 'k');
		assert.equal(bad(inTree, { stopAt: dir }).code, 'WORKING_TREE_KEY_REJECTED');
		const ok = path.join(dir, 'tree', '.git', 'kit-guard', 'k');
		const good = bad(ok, { repoRoot: path.join(dir, 'tree'), stopAt: dir });
		assert.equal(good.ok, true);
		assert.equal(good.keyPath, path.resolve(ok));
		assert.equal(h.isWorkingTreeKeyPath(inTree, { stopAt: dir }), true);
		assert.equal(h.isWorkingTreeKeyPath(ok, { repoRoot: path.join(dir, 'tree'), stopAt: dir }), false);
	} finally {
		fs.rmSync(dir, { recursive: true, force: true });
	}
});

// why: guards rule:security-standards markerCandidates resolves the caller dir and repo fallback in kit source repos only
test('markerCandidates: the folder beside the caller; the repo copy only inside a kit source repo', () => {
	const h = loaded();
	const dir = tmp();
	try {
		const installed = path.join(dir, 'a', 'b');
		fs.mkdirSync(installed, { recursive: true });
		assert.deepEqual(h.markerCandidates(installed), [path.join(installed, 'agent-markers.json')]);
		const src = path.join(dir, 'src');
		fs.mkdirSync(path.join(src, 'scripts'), { recursive: true });
		fs.writeFileSync(path.join(src, 'scripts', 'kit.mjs'), '');
		const projClaude = path.join(src, 'project', '.claude');
		fs.mkdirSync(projClaude, { recursive: true });
		assert.deepEqual(h.markerCandidates(projClaude), [path.join(projClaude, 'agent-markers.json'), path.join(src, 'user', 'kit-tools', 'agent-markers.json')]);
		assert.equal(h.markerCandidates().length, 2);
	} finally {
		fs.rmSync(dir, { recursive: true, force: true });
	}
});

// why: guards rule:security-standards loadAgentMarkers and agentEnv fail closed on corrupt, oversized, or non-file registries
test('loadAgentMarkers and agentEnv: floor alone without a registry; floor plus registry; fail closed on a bad one', () => {
	const h = loaded();
	const dir = tmp();
	try {
		const floor = ['A_ONE', 'CI'];
		assert.equal(h.loadAgentMarkers(dir), null);
		assert.deepEqual(h.agentEnv(floor, dir), floor);
		const reg = path.join(dir, 'agent-markers.json');
		fs.writeFileSync(reg, JSON.stringify({ toolMarkers: ['T_ONE'], sessionMarkers: ['S_ONE'], ciMarkers: ['CI', 'C_ONE'] }));
		assert.deepEqual(h.agentEnv(floor, dir).sort(), ['A_ONE', 'CI', 'C_ONE', 'S_ONE', 'T_ONE']);
		fs.writeFileSync(reg, JSON.stringify({ toolMarkers: ['bad name'], sessionMarkers: [], ciMarkers: [] }));
		assert.throws(() => h.agentEnv(floor, dir), /agent-markers\.json cannot be trusted \(bad toolMarkers\)/);
		fs.writeFileSync(reg, '{not json');
		assert.throws(() => h.loadAgentMarkers(dir), /cannot be trusted \(read /);
		fs.writeFileSync(reg, '[]');
		assert.throws(() => h.loadAgentMarkers(dir), /not an object/);
		fs.writeFileSync(reg, ' '.repeat(5000));
		assert.throws(() => h.loadAgentMarkers(dir), /too large/);
		const custom = (file, why) => Object.assign(new Error(`custom ${why}`), { code: 'CUSTOM' });
		assert.throws(() => h.loadAgentMarkers(dir, custom), (e) => e.code === 'CUSTOM');
		fs.rmSync(reg);
		fs.mkdirSync(reg);
		assert.throws(() => h.loadAgentMarkers(dir), /not a plain file/);
	} finally {
		fs.rmSync(dir, { recursive: true, force: true });
	}
});

// why: pin: installed spof20-core.cjs, spof22-core.cjs, and lock-core.cjs load sibling tool-helpers.cjs cleanly
test('install layout: spof20-core.cjs, spof22-core.cjs and lock-core.cjs load tool-helpers.cjs from a lone copy of the tool folder', () => {
	loaded();
	const dir = tmp();
	try {
		const installed = path.join(dir, 'proj', '.claude', 'kit-tools');
		fs.mkdirSync(installed, { recursive: true });
		const files = ['tool-helpers.cjs', 'spof20-core.cjs', 'spof22-core.cjs', 'lock-core.cjs'];
		for (const f of files) {
			assert.ok(fs.existsSync(path.join(TOOLS, f)), `${f} exists in the source tools folder`);
			fs.copyFileSync(path.join(TOOLS, f), path.join(installed, f));
		}
		const script = [
			'const path = require("node:path");',
			'const dir = process.argv[1];',
			'const out = {};',
			'for (const f of ["spof20-core.cjs", "spof22-core.cjs", "lock-core.cjs"]) {',
			'  const m = require(path.join(dir, f));',
			'  out[f] = typeof m === "object" && Object.keys(m).length > 0;',
			'}',
			'out.helpers = Object.keys(require.cache).some((k) => k.endsWith("tool-helpers.cjs") && path.dirname(k) === path.resolve(dir));',
			'process.stdout.write(JSON.stringify(out));',
		].join('\n');
		const run = spawnSync(process.execPath, ['-e', script, installed], { encoding: 'utf8' });
		assert.equal(run.status, 0, run.stderr);
		assert.deepEqual(JSON.parse(run.stdout), { 'spof20-core.cjs': true, 'spof22-core.cjs': true, 'lock-core.cjs': true, helpers: true });
		// Without the helper beside them the core files must fail to load loudly, never silently.
		fs.rmSync(path.join(installed, 'tool-helpers.cjs'));
		const missing = spawnSync(process.execPath, ['-e', 'require(require("node:path").join(process.argv[1], "spof20-core.cjs"))', installed], { encoding: 'utf8' });
		assert.notEqual(missing.status, 0);
		assert.match(missing.stderr, /tool-helpers/);
	} finally {
		fs.rmSync(dir, { recursive: true, force: true });
	}
});

// why: guards rule:security-standards shared agentEnv gives the cores the full floor plus agent-markers.json registry
test('the shared agent-env helper gives the cores the same list as their own floor and the repo registry', () => {
	const h = loaded();
	const spof20 = require(path.join(TOOLS, 'spof20-core.cjs'));
	assert.ok(spof20 && typeof spof20 === 'object');
	const reg = h.loadAgentMarkers(TOOLS);
	assert.ok(reg && Array.isArray(reg.toolMarkers));
	const merged = h.agentEnv(['CLAUDECODE'], TOOLS);
	for (const n of [...reg.toolMarkers, ...reg.sessionMarkers, ...reg.ciMarkers]) assert.ok(merged.includes(n), n);
	assert.ok(merged.includes('CLAUDECODE'));
});
