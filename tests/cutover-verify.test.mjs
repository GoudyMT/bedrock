// EVT-0289 SPOF-14: a read-only, repeatable check of the pointers a cutover moves.
//
// Contract pinned here (scripts/cutover-verify.mjs):
//   export verifyCutover({ home }) -> { ok, checks: [{ name, ok, detail }] }
//   CLI: node scripts/cutover-verify.mjs --home <claude folder>   exit 0 when every check passes, 1 when one fails
//   It reads <home>/kit-install.json: its kitDir (holding scripts/kit.mjs), its node, and every file it records.
//   It writes nothing.
import { test } from './harness.mjs';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import kitTemp from '../project/.claude/kit-temp.cjs';

kitTemp.sessionRoot();
const SRC = path.resolve('scripts/cutover-verify.mjs');
const sha = (b) => crypto.createHash('sha256').update(b).digest('hex');
const load = async () => {
	assert.ok(fs.existsSync(SRC), 'scripts/cutover-verify.mjs is missing');
	return import(pathToFileURL(SRC).href);
};
const put = (root, rel, text) => {
	fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
	fs.writeFileSync(path.join(root, rel), text);
};
const snapshot = (dir) => fs.readdirSync(dir, { recursive: true }).map(String).sort()
	.map((rel) => { const f = path.join(dir, rel); return fs.statSync(f).isFile() ? `${rel} ${sha(fs.readFileSync(f))}` : rel; });

function world() {
	const home = kitTemp.makeTemp('cutover-home-');
	const kit = kitTemp.makeTemp('cutover-kit-');
	put(kit, 'scripts/kit.mjs', 'export const kit = 1;\n');
	put(home, 'kit-tools/kit.mjs', 'export const kit = 1;\n');
	const record = { kitDir: kit, node: process.execPath, files: { 'kit-tools/kit.mjs': sha('export const kit = 1;\n') } };
	const stamp = (over = {}) => put(home, 'kit-install.json', JSON.stringify({ ...record, ...over }));
	stamp();
	return { home, kit, stamp };
}

// why: catches a cutover check that passes a broken pointer, or that changes what it was asked only to read
test('cutover-verify passes a whole install and names each broken pointer without writing anything', async () => {
	const { verifyCutover } = await load();
	const good = world();
	const before = [snapshot(good.home), snapshot(good.kit)];
	const ok = verifyCutover({ home: good.home });
	assert.equal(ok.ok, true, JSON.stringify(ok.checks));
	assert.ok(ok.checks.length >= 3, 'the record, the kit folder and the files are each checked');
	assert.deepEqual([snapshot(good.home), snapshot(good.kit)], before, 'the check wrote something');

	const breaks = [
		['no record', (w) => fs.rmSync(path.join(w.home, 'kit-install.json'))],
		['record not JSON', (w) => put(w.home, 'kit-install.json', '{')],
		['kit folder gone', (w) => w.stamp({ kitDir: path.join(w.home, 'gone') })],
		['node gone', (w) => w.stamp({ node: path.join(w.home, 'gone', 'node') })],
		['recorded file gone', (w) => fs.rmSync(path.join(w.home, 'kit-tools', 'kit.mjs'))],
		['recorded file changed', (w) => put(w.home, 'kit-tools/kit.mjs', 'changed\n')],
	];
	for (const [what, breakIt] of breaks) {
		const w = world();
		breakIt(w);
		const held = [snapshot(w.home), snapshot(w.kit)];
		const r = verifyCutover({ home: w.home });
		assert.equal(r.ok, false, `${what} passed`);
		assert.ok(r.checks.some((c) => !c.ok && c.name && c.detail), `${what}: no failed check is named`);
		assert.deepEqual([snapshot(w.home), snapshot(w.kit)], held, `${what}: the check wrote something`);
	}
});

// why: catches a CLI that exits 0 on a broken cutover, so a script waiting on it moves on
test('cutover-verify exits 0 on a whole install and 1 on a broken one', () => {
	assert.ok(fs.existsSync(SRC), 'scripts/cutover-verify.mjs is missing');
	const w = world();
	const run = () => spawnSync(process.execPath, [SRC, '--home', w.home], { encoding: 'utf8', timeout: 30000, windowsHide: true });
	const good = run();
	assert.equal(good.status, 0, good.stdout + good.stderr);
	fs.rmSync(path.join(w.home, 'kit-tools', 'kit.mjs'));
	const bad = run();
	assert.equal(bad.status, 1, bad.stdout + bad.stderr);
	assert.match(bad.stdout + bad.stderr, /kit-tools\/kit\.mjs/);
});
