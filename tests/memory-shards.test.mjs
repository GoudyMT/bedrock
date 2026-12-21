// U1 (EVT-0461-P3 S1/S3/S4): Sharded L2, HMAC B-Offset Index, $0 Router & Cold Archive tests.
import { test } from './harness.mjs';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import kitTemp from '../project/.claude/kit-temp.cjs';

kitTemp.sessionRoot();

const MOD = path.resolve('user/kit-tools/memory-shards.mjs');
const SHARDS_JSON = path.resolve('docs/memory/shards.json');

async function loadShards() {
	assert.ok(fs.existsSync(MOD), 'user/kit-tools/memory-shards.mjs does not exist yet');
	return import(pathToFileURL(MOD).href);
}

const makeDir = () => fs.realpathSync.native(kitTemp.makeTemp('mem-shards-'));

// why: catches missing memory-shards.mjs exports, invalid docs/memory/shards.json, or classifySubject path-fence/NFKC bypasses
test('U1 memory-shards.mjs $0 classifySubject enforces double invisible strip pre+post NFKC, path fence, and project-adapter exclusion', async () => {
	const m = await loadShards();
	for (const fn of [
		'loadShardsConfig', 'inShard', 'classifySubject', 'planShardSplit',
		'shouldUseBOffsetIndex', 'buildKeyIndex', 'writeBOffsetIndex', 'readBOffsetIndex',
		'lookupBOffsetIndex', 'archiveColdCards',
	]) {
		assert.equal(typeof m[fn], 'function', `memory-shards.mjs must export ${fn}`);
	}
	assert.ok(fs.existsSync(SHARDS_JSON), 'docs/memory/shards.json must exist');
	const cfg = m.loadShardsConfig(SHARDS_JSON);
	assert.equal(cfg.ok, true);
	assert.ok(Array.isArray(cfg.shards) && cfg.shards.length >= 3);

	// standards/project-adapter.md must be excluded from 'kit' shard.
	const adapterSubj = m.classifySubject('standards/project-adapter.md', cfg);
	assert.notEqual(adapterSubj.shard, 'kit', 'standards/project-adapter.md must be excluded from kit shard');

	// Double invisible strip pre+post NFKC (ZWSP, Hangul filler U+3164, Cf chars).
	const sneaky = `user\u200B/kit\u3164-tools\uFEFF/memory-core.mjs`;
	const cleanSubj = m.classifySubject(sneaky, cfg);
	assert.equal(cleanSubj.fenced, false);
	assert.equal(cleanSubj.normalized, 'user/kit-tools/memory-core.mjs');
	assert.equal(cleanSubj.shard, 'kit');

	// Path fence rejects dangerous absolute/network/UNC/traversal paths.
	for (const bad of [
		'/opt/secret/a.js',
		'/srv/app/a.js',
		'/var/log/a.js',
		'/cygdrive/c/foo.js',
		'smb://host/share/a.js',
		'/mnt/c/Users/Max/a.js',
		'\\\\server\\share\\a.js',
		'~/secrets.txt',
		'file:///etc/passwd',
		'C:\\Windows\\System32\\cmd.exe',
		'../../etc/passwd',
	]) {
		const res = m.classifySubject(bad, cfg);
		assert.equal(res.fenced, true, `path fence must reject ${bad}`);
	}
});

// why: catches broken Split-on-Overflow thresholds or missing _part-N <= 209,715 B fallback
test('U1 planShardSplit splits >= 80% of 256 KB with >= 25 clustered cards and caps pathless _part-N at 209,715 B', async () => {
	const m = await loadShards();
	const clustered = Array.from({ length: 30 }, (_, i) => ({
		id: `bill-${i}`,
		kind: 'trap',
		class: `c-${i}`,
		cue: 'x'.repeat(200),
		files: [`src/billing/mod-${i}.mjs`],
		sev: 1,
		trust: 1,
	}));
	// Simulate shard bytes >= 80% of 256 KB (209,715 B)
	const split = m.planShardSplit('project', clustered, { currentBytes: 215000 });
	assert.equal(split.shouldSplit, true);
	assert.equal(split.targetShard, 'project--src-billing');

	// Pathless overflow -> _part-N chunks each <= 209,715 B
	const pathless = Array.from({ length: 700 }, (_, i) => ({
		id: `pl-${i}`,
		kind: 'trap',
		class: `pc-${i}`,
		cue: 'z'.repeat(300),
		files: [],
		sev: 1,
		trust: 1,
	}));
	const parts = m.planShardSplit('project', pathless, { currentBytes: 260000 });
	assert.equal(parts.shouldSplit, true);
	assert.ok(Array.isArray(parts.parts) && parts.parts.length >= 2);
	for (let i = 0; i < parts.parts.length; i += 1) {
		assert.equal(parts.parts[i].name, `project_part-${i + 1}`);
		assert.ok(parts.parts[i].bytes <= 209715, `_part-${i + 1} must be <= 209,715 B`);
	}
});

// why: catches broken B-Offset index HMAC binding, kitBaseSha8 naming, >64 L1 exemption, mtime/ino blob SHA recheck, or cold archive protection
test('U1 B-Offset index enforces HMAC, kitBaseSha8 naming, L1 >64 exemption, drift blob-SHA recheck, and cold archive protects live high-sev/security/decision', async () => {
	const m = await loadShards();
	assert.equal(m.shouldUseBOffsetIndex({ cardCount: 501, lookupP95Ms: 2, preCommitP95Ms: 100 }), true);
	assert.equal(m.shouldUseBOffsetIndex({ cardCount: 100, lookupP95Ms: 16, preCommitP95Ms: 100 }), true);
	assert.equal(m.shouldUseBOffsetIndex({ cardCount: 100, lookupP95Ms: 2, preCommitP95Ms: 301 }), true);
	assert.equal(m.shouldUseBOffsetIndex({ cardCount: 100, lookupP95Ms: 2, preCommitP95Ms: 100 }), false);

	const dir = makeDir();
	const shardsDir = path.join(dir, 'shards');
	fs.mkdirSync(shardsDir, { recursive: true });
	const shardFile = path.join(shardsDir, 'kit.jsonl');

	// Write 70 cards sharing the same file key + 1 L1 card sharing it -> L1 must be exempt from >64 posting cap.
	const rows = [];
	for (let i = 0; i < 70; i += 1) {
		rows.push({
			id: `l2-${String(i).padStart(3, '0')}`,
			kind: 'trap',
			class: `cls-${i}`,
			cue: `Trap ${i}`,
			files: ['user/kit-tools/shared.mjs'],
			syms: ['fnA'],
			fps: ['fp:shared'],
			sev: 1,
			trust: 1,
			security: i === 0,
		});
	}
	fs.writeFileSync(shardFile, rows.map((r) => JSON.stringify(r)).join('\n') + '\n');
	const l1Cards = [{
		id: 'l1-exempt',
		kind: 'trap',
		class: 'cls-l1',
		cue: 'L1 trap',
		files: ['user/kit-tools/shared.mjs'],
		sev: 2,
		trust: 1,
		security: true,
		_layer: 'L1',
	}];

	const key = crypto.randomBytes(32);
	const baseSha = 'a'.repeat(40);
	const kitBaseSha8 = '12345678';
	const idx = m.buildKeyIndex({
		shards: [{ name: 'kit', filePath: shardFile }],
		l1Cards,
		baseSha,
		kitBaseSha8,
	});
	const filePostings = idx.keys['file:user/kit-tools/shared.mjs'] || [];
	assert.ok(filePostings.some((p) => p.id === 'l1-exempt'), 'L1 card must be exempt from >64 posting cap demotion');
	assert.ok(filePostings.filter((p) => p.layer !== 'L1').length <= 64, 'L2 postings must be capped at 64');
	assert.equal(filePostings.find((p) => p.id === 'l2-000').security, true, 'security flag must be serialized in posting');

	const idxPath = m.writeBOffsetIndex({ commonDir: dir, index: idx, key });
	assert.ok(path.basename(idxPath) === `base-index.${baseSha}.${kitBaseSha8}.json`, 'index filename must embed baseSha and kitBaseSha8');

	const loaded = m.readBOffsetIndex({ indexPath: idxPath, key, shardsDir });
	assert.equal(loaded.ok, true);
	const hits = m.lookupBOffsetIndex(loaded.index, { files: ['user/kit-tools/shared.mjs'], syms: ['fnA'], fps: ['fp:shared'] });
	assert.ok(hits.length > 0);

	// Tamper L2 shard content (same or different mtime) -> readBOffsetIndex must fail-closed with exitCode 2.
	fs.writeFileSync(shardFile, fs.readFileSync(shardFile, 'utf8') + '{"id":"injected"}\n');
	assert.throws(
		() => m.readBOffsetIndex({ indexPath: idxPath, key, shardsDir }),
		(err) => err && err.exitCode === 2 && err.hookFault === true,
		'L2 blob SHA drift must fail-closed with exitCode 2',
	);

	// Cold archive protects live high-sev, security, and decision cards, and rotates <= 256 KB.
	const archiveDir = path.join(dir, 'arch');
	fs.mkdirSync(archiveDir, { recursive: true });
	const candidates = [
		{ id: 'c-low', kind: 'trap', class: 'x', cue: 'old low', sev: 1, trust: 0.2, retired: true },
		{ id: 'c-high', kind: 'trap', class: 'y', cue: 'live high', sev: 2, trust: 1.0, retired: false },
		{ id: 'c-sec', kind: 'trap', class: 'z', cue: 'live sec', sev: 1, trust: 1.0, security: true, retired: false },
		{ id: 'c-dec', kind: 'decision', class: 'd', cue: 'live north star', sev: 1, trust: 1.0, retired: false },
	];
	const archRes = m.archiveColdCards({ archiveDir, cards: candidates });
	assert.deepEqual(archRes.archivedIds, ['c-low']);
	assert.equal(archRes.blockedIds.length, 3);
	assert.ok(fs.existsSync(path.join(archiveDir, 'archive.jsonl')));
});
