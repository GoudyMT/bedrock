// Weekly #1 O-0 (v2.1.0 U4): scripts/diff-shadow.mjs is the zero-dep offline differential shadow runner. It feeds one
// corpus to an old and a new implementation, compares each stage checkpoint the two record, and groups every mismatch by
// a fingerprint of where and how the two split, so a port or a *-core split that passes its unit tests but drifts on real
// inputs is caught before merge (the benchmark: 97/100 unit pass hid 177/240 corpus mismatches). The rule text that makes
// a rewrite or port prove parity this way is pinned here too.
import { test } from './harness.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import kitTemp from '../project/.claude/kit-temp.cjs';

kitTemp.sessionRoot();
const TOOL = path.resolve('scripts/diff-shadow.mjs');
const load = async () => {
	assert.ok(fs.existsSync(TOOL), 'scripts/diff-shadow.mjs is not built yet');
	return import(pathToFileURL(TOOL).href);
};
const range = (n) => Array.from({ length: n }, (_, i) => i + 1);

// The reference implementation: two stages and an output.
const oldImpl = (x, cp) => {
	const parsed = x * 2;
	cp('parse', parsed);
	const emitted = parsed + 1;
	cp('emit', emitted);
	return emitted * 10;
};

// why: guards rule:test-value (Weekly #1 O-0 differential shadow parity: a port with the same outputs must report parity and no groups)
test('U4 diff-shadow runShadow reports parity for an identical port and groups each mismatch by its first diverging stage', async (t) => {
	assert.equal(fs.existsSync(path.resolve('scripts/diff-shadow.mjs')), true, 'scripts/diff-shadow.mjs exists');
	// why: catches a shadow runner that reports a drift where none is, or counts a matched input as a mismatch
	await t.test('an identical new implementation is full parity with no groups', async () => {
		const m = await load();
		assert.equal(typeof m.runShadow, 'function', 'diff-shadow.mjs exports runShadow');
		const r = await m.runShadow({ corpus: range(20), oldImpl, newImpl: (x, cp) => oldImpl(x, cp) });
		assert.equal(r.total, 20);
		assert.equal(r.matched, 20);
		assert.equal(r.mismatched, 0);
		assert.equal(r.parity, true);
		assert.deepEqual(r.groups, []);
	});

	// why: catches a port whose stage drift, dropped stage or throw is hidden behind a passing unit suite (177/240 corpus mismatch)
	await t.test('a drifting port is grouped by first diverging stage, a throw is its own group, and fingerprints are stable', async () => {
		const m = await load();
		const newImpl = (x, cp) => {
			if (x === 7) throw new TypeError('boom');
			const parsed = x % 2 === 0 ? x * 2 + 1 : x * 2;
			cp('parse', parsed);
			const emitted = x % 5 === 0 ? String(parsed + 1) : parsed + 1;
			cp('emit', emitted);
			return Number(emitted) * 10;
		};
		const r = await m.runShadow({ corpus: range(20), oldImpl, newImpl });
		assert.equal(r.total, 20);
		assert.equal(r.parity, false);
		// evens split at parse (10), odd multiples of 5 at emit (5, 15), and 7 throws.
		assert.equal(r.mismatched, 13);
		assert.equal(r.matched, 7);
		assert.deepEqual(r.groups.map((g) => [g.stage, g.count]), [['parse', 10], ['emit', 2], ['throw', 1]], 'groups sorted by count, largest first');
		for (const g of r.groups) assert.match(g.fingerprint, /^[0-9a-f]{12,64}$/, `${g.stage} fingerprint is hex`);
		assert.equal(new Set(r.groups.map((g) => g.fingerprint)).size, 3, 'each group has its own fingerprint');
		assert.equal(r.groups[0].samples[0], 1, 'the first parse sample is corpus index 1 (input 2)');
		assert.deepEqual(r.groups[2].samples, [6], 'the throw sample is corpus index 6 (input 7)');
		const again = await m.runShadow({ corpus: range(20), oldImpl, newImpl });
		assert.deepEqual(again.groups.map((g) => g.fingerprint), r.groups.map((g) => g.fingerprint), 'a rerun gives the same fingerprints');
	});

	// why: catches a port that drops a stage checkpoint or differs only in its final output, read as parity
	await t.test('a dropped stage and an output-only drift are both mismatches at the named stage', async () => {
		const m = await load();
		const dropped = await m.runShadow({ corpus: [1, 2, 3], oldImpl, newImpl: (x, cp) => { const p = x * 2; cp('parse', p); return (p + 1) * 10; } });
		assert.equal(dropped.parity, false);
		assert.deepEqual(dropped.groups.map((g) => [g.stage, g.count]), [['emit', 3]], 'a missing emit checkpoint splits at emit');
		const output = await m.runShadow({ corpus: [1, 2, 3], oldImpl, newImpl: (x, cp) => oldImpl(x, cp) + 1 });
		assert.deepEqual(output.groups.map((g) => [g.stage, g.count]), [['output', 3]], 'equal stages with a different return split at output');
	});

	// why: catches diff-shadow discarding checkpoints recorded before a throw or claiming parity when two runs diverge before throwing the same error
	await t.test('M-S3 checkpoints recorded before an error are compared first, including post-checkpoint mutation and same-error throws', async () => {
		const m = await load();
		// 1. Divergence at parse before a throw in emit must report parse, not throw.
		const beforeThrow = await m.runShadow({
			corpus: [1, 2],
			oldImpl,
			newImpl: (x, cp) => { cp('parse', x * 99); throw new TypeError('later'); },
		});
		assert.equal(beforeThrow.parity, false);
		assert.deepEqual(beforeThrow.groups.map((g) => [g.stage, g.count]), [['parse', 2]]);
		// 2. Both throw the same error, but diverge at a checkpoint (or checkpoint count) before throwing: never parity.
		const sameErrDrift = await m.runShadow({
			corpus: [1, 2],
			oldImpl: (x, cp) => { cp('parse', x * 2); throw new RangeError('halt'); },
			newImpl: (x, cp) => { if (x === 1) cp('parse', x * 3); throw new RangeError('halt'); },
		});
		assert.equal(sameErrDrift.parity, false);
		assert.equal(sameErrDrift.mismatched, 2);
		// 3. In-place mutation of a checkpointed object before throwing does not overwrite the recorded checkpoint snapshot.
		const mutatedObj = await m.runShadow({
			corpus: [1],
			oldImpl: (x, cp) => { const st = { v: x }; cp('parse', st); throw new Error('stop'); },
			newImpl: (x, cp) => { const st = { v: x }; cp('parse', st); st.v = 999; throw new Error('stop'); },
		});
		assert.equal(mutatedObj.parity, true, JSON.stringify(mutatedObj));
	});
});

// why: guards rule:test-value (Weekly #1 O-0: the runner is a zero-dep offline CLI, so a shadow gate never needs the network or a package)
test('U4 diff-shadow CLI runs a corpus file offline, exits 0 on parity, 1 on drift and 2 on bad use, and imports only node builtins', async (t) => {
	assert.equal(fs.existsSync(path.resolve('scripts/diff-shadow.mjs')), true, 'scripts/diff-shadow.mjs exists');
	const dir = kitTemp.makeTemp('diff-shadow-');
	const put = (name, text) => { fs.writeFileSync(path.join(dir, name), text); return path.join(dir, name); };
	const oldMod = put('old.mjs', 'export default (x, cp) => { cp("parse", x * 2); return x * 2 + 1; };\n');
	const sameMod = put('same.mjs', 'export default (x, cp) => { cp("parse", x + x); return x + x + 1; };\n');
	const driftMod = put('drift.mjs', 'export default (x, cp) => { cp("parse", x > 3 ? x * 3 : x * 2); return x * 2 + 1; };\n');
	const corpus = put('corpus.json', JSON.stringify([1, 2, 3, 4, 5, 6]));
	const cli = (...args) => spawnSync(process.execPath, [TOOL, ...args], { cwd: dir, encoding: 'utf8' });
	const lastJson = (s) => { try { return JSON.parse(String(s).trim().split('\n').pop()); } catch { return null; } };

	// why: catches a CLI that exits 0 on a drifting port, so CI would pass a rewrite that changes behaviour
	await t.test('parity exits 0, drift exits 1 with its groups, bad use exits 2', () => {
		assert.ok(fs.existsSync(TOOL), 'scripts/diff-shadow.mjs is not built yet');
		const ok = cli('--old', oldMod, '--new', sameMod, '--corpus', corpus);
		assert.equal(ok.status, 0, ok.stdout + ok.stderr);
		assert.equal(lastJson(ok.stdout)?.parity, true, ok.stdout);
		const bad = cli('--old', oldMod, '--new', driftMod, '--corpus', corpus);
		assert.equal(bad.status, 1, bad.stdout + bad.stderr);
		const out = lastJson(bad.stdout);
		assert.equal(out?.parity, false, bad.stdout);
		assert.equal(out.mismatched, 3);
		assert.deepEqual(out.groups.map((g) => [g.stage, g.count]), [['parse', 3]]);
		assert.equal(cli('--old', oldMod, '--new', sameMod).status, 2, 'no --corpus is a usage error');
		const notArray = put('obj.json', JSON.stringify({ a: 1 }));
		assert.equal(cli('--old', oldMod, '--new', sameMod, '--corpus', notArray).status, 2, 'a corpus that is not a JSON array is a usage error');
	});

	// why: catches a shadow runner that pulls a package or reaches the network (the dropped live HTTP shadow, Non-Goal #9)
	await t.test('the runner imports only node: builtins and reaches no network', () => {
		assert.ok(fs.existsSync(TOOL), 'scripts/diff-shadow.mjs is not built yet');
		const src = fs.readFileSync(TOOL, 'utf8');
		const specs = [...src.matchAll(/(?:\bfrom\s*|\bimport\s*\(\s*|\brequire\s*\(\s*)(['"])([^'"]+)\1/g)].map((m) => m[2]);
		for (const s of specs) assert.match(s, /^node:/, `diff-shadow.mjs imports ${s}, not a node: builtin`);
		assert.doesNotMatch(src, /\bfetch\s*\(|node:https?\b|node:net\b|node:dgram\b/, 'diff-shadow.mjs reaches the network');
	});
});

// why: guards rule:test-value (Weekly #1 O-0: the rule that a rewrite or port proves RED differential shadow parity lives in the rule text and both twins)
test('U4 RED differential shadow parity is written into rules/testing.md, the tdd skill twins and the sweep angles twins', () => {
	const files = ['rules/testing.md', 'user/skills/tdd/SKILL.md', 'project/.agents/skills/tdd/SKILL.md', 'user/skills/pre-pr-sweep/references/angles.md', 'project/.agents/skills/pre-pr-sweep/references/angles.md'];
	for (const f of files) {
		const buf = fs.readFileSync(path.resolve(f));
		const text = buf.toString('utf8');
		assert.match(text, /differential shadow/i, `${f} names differential shadow parity`);
		assert.match(text, /diff-shadow\.mjs/, `${f} names scripts/diff-shadow.mjs`);
		assert.ok(buf.length < 14000, `${f} is ${buf.length} B, over the 14,000 B band`);
		assert.ok(buf.every((b) => b < 0x80), `${f} holds a non-ASCII byte`);
	}
	assert.match(fs.readFileSync(path.resolve('rules/testing.md'), 'utf8'), /rewrite-or-port/, 'rules/testing.md names the rewrite-or-port trigger');
	assert.ok(fs.readFileSync(path.resolve(files[1])).equals(fs.readFileSync(path.resolve(files[2]))), 'the tdd SKILL.md twins are byte-identical');
	assert.ok(fs.readFileSync(path.resolve(files[3])).equals(fs.readFileSync(path.resolve(files[4]))), 'the angles.md twins are byte-identical');
});
