// Shift-left lane-parity checks for scripts/verify.mjs --lane-parity.
import { test } from './harness.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import kitTemp from '../project/.claude/kit-temp.cjs';

kitTemp.sessionRoot();
const VERIFY = path.resolve('scripts/verify.mjs');

const tempDir = (prefix) => fs.realpathSync.native(kitTemp.makeTemp(prefix));
const write = (dir, rel, text) => {
	fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
	fs.writeFileSync(path.join(dir, rel), text);
};
const gitIn = (dir) => (...a) => spawnSync('git', ['-C', dir, '-c', 'user.name=t', '-c', 'user.email=t@t', ...a], { encoding: 'utf8' });

function makeRepo(files = {}) {
	const dir = tempDir('lane-parity-');
	const g = gitIn(dir);
	g('init', '-q', '-b', 'main');
	write(dir, 'src/base.mjs', 'export const base = 1;\n');
	for (const [rel, text] of Object.entries(files)) write(dir, rel, text);
	g('add', '.');
	g('commit', '-qm', 'base');
	return dir;
}

function runVerify(cwd, args) {
	return spawnSync(process.execPath, [VERIFY, ...args], {
		cwd,
		encoding: 'utf8',
		timeout: 60000,
	});
}

// why: catches verify.mjs --lane-parity failing to pass clean JS changes or returning invalid JSON
test('verify --lane-parity passes clean ASCII JS changes and outputs valid JSON', () => {
	const repo = makeRepo();
	write(repo, 'src/ok.mjs', 'export const ok = true;\n');
	const r = runVerify(repo, ['--lane-parity', '--json']);
	assert.equal(r.status, 0, `expected exit 0, got ${r.status}: ${r.stdout}${r.stderr}`);
	const out = JSON.parse(r.stdout);
	assert.equal(out.ok, true);
	assert.ok(Array.isArray(out.checks), 'checks should be an array');
	const ids = out.checks.map((c) => c.id);
	assert.ok(ids.includes('ascii'), 'should include ascii check');
	assert.ok(ids.includes('syntax'), 'should include syntax check');
	assert.ok(ids.includes('twins'), 'should include twins check');
	const human = runVerify(repo, ['--lane-parity']);
	assert.equal(human.status, 0, human.stdout + human.stderr);
	assert.match(human.stdout, /verify --lane-parity: pass/);
});

// why: catches verify.mjs --lane-parity missing syntax errors, non-ASCII text, or drifted twin pairs
test('verify --lane-parity fails on syntax errors, non-ASCII files, and drifted twins', () => {
	// 1. Syntax error
	const badSyntax = makeRepo();
	write(badSyntax, 'src/bad.mjs', 'export const broken = (\n');
	const rSyn = runVerify(badSyntax, ['--lane-parity', '--json']);
	assert.equal(rSyn.status, 1, `syntax error should exit 1: ${rSyn.stdout}${rSyn.stderr}`);
	const jSyn = JSON.parse(rSyn.stdout);
	assert.equal(jSyn.ok, false);
	assert.equal(jSyn.checks.find((c) => c.id === 'syntax')?.status, 'fail');

	// 2. Non-ASCII byte
	const badAscii = makeRepo();
	write(badAscii, 'docs/note.md', 'cafe \u00e9\n');
	const rAsc = runVerify(badAscii, ['--lane-parity', '--json']);
	assert.equal(rAsc.status, 1, `non-ASCII should exit 1: ${rAsc.stdout}${rAsc.stderr}`);
	const jAsc = JSON.parse(rAsc.stdout);
	assert.equal(jAsc.ok, false);
	assert.equal(jAsc.checks.find((c) => c.id === 'ascii')?.status, 'fail');

	// 3. Twin drift
	const badTwin = makeRepo({
		'project/.claude/pr-body-audit-core.mjs': 'export const x = 1;\n',
		'user/kit-tools/audits/pr-body-audit-core.mjs': 'export const x = 2;\n',
	});
	const rTwin = runVerify(badTwin, ['--lane-parity', '--json']);
	assert.equal(rTwin.status, 1, `twin drift should exit 1: ${rTwin.stdout}${rTwin.stderr}`);
	const jTwin = JSON.parse(rTwin.stdout);
	assert.equal(jTwin.ok, false);
	assert.equal(jTwin.checks.find((c) => c.id === 'twins')?.status, 'fail');
});
