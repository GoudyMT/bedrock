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
		'/mnt/c/' + 'Users/example/a.js',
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

function writeSignedFixture(m, { name = 'kit', rowCount = 3, baseSha = 'a'.repeat(40), kitBaseSha8 = '12345678', withShard = true } = {}) {
	const dir = makeDir();
	const shardsDir = path.join(dir, 'shards');
	fs.mkdirSync(shardsDir, { recursive: true });
	const shardFile = path.join(shardsDir, `${name}.jsonl`);
	const rows = Array.from({ length: rowCount }, (_, i) => ({
		id: `row-${i}`, kind: 'trap', class: `cls-${i}`, cue: `Cue number ${i}`, files: ['a/b.mjs'], sev: 1, trust: 1,
	}));
	fs.writeFileSync(shardFile, `${rows.map((r) => JSON.stringify(r)).join('\n')}\n`);
	const key = crypto.randomBytes(32);
	const index = m.buildKeyIndex({ shards: withShard ? [{ name, filePath: shardFile }] : [], l1Cards: [], baseSha, kitBaseSha8 });
	const indexPath = m.writeBOffsetIndex({ commonDir: dir, index, key });
	return { dir, shardsDir, shardFile, key, index, indexPath, baseSha, kitBaseSha8 };
}

const failsClosed = (code) => (err) => err && err.exitCode === 2 && err.hookFault === true && (code === undefined || err.code === code);

// why: catches an index that verifies under the wrong key or after its body was edited without re-signing
test('readBOffsetIndex fails closed on a wrong key and on a tampered index body', async () => {
	const m = await loadShards();
	const fx = writeSignedFixture(m);
	assert.equal(m.readBOffsetIndex({ indexPath: fx.indexPath, key: fx.key, shardsDir: fx.shardsDir }).ok, true);

	assert.throws(
		() => m.readBOffsetIndex({ indexPath: fx.indexPath, key: crypto.randomBytes(32), shardsDir: fx.shardsDir }),
		failsClosed('INDEX_HMAC_TAMPER'),
		'wrong key must fail closed',
	);
	assert.throws(
		() => m.readBOffsetIndex({ indexPath: fx.indexPath, key: null, shardsDir: fx.shardsDir }),
		failsClosed('NULL_KEY'),
		'missing key must fail closed',
	);

	const doc = JSON.parse(fs.readFileSync(fx.indexPath, 'utf8'));
	doc.keys['file:evil.mjs'] = [{ shard: 'kit', offset: 0, length: 10, id: 'row-0', layer: 'L2', security: false }];
	fs.writeFileSync(fx.indexPath, JSON.stringify(doc));
	assert.throws(
		() => m.readBOffsetIndex({ indexPath: fx.indexPath, key: fx.key, shardsDir: fx.shardsDir }),
		failsClosed('INDEX_HMAC_TAMPER'),
		'edited index body must fail closed',
	);

	fs.writeFileSync(fx.indexPath, '{not json');
	assert.throws(
		() => m.readBOffsetIndex({ indexPath: fx.indexPath, key: fx.key, shardsDir: fx.shardsDir }),
		failsClosed('CORRUPT_INDEX'),
	);
});

// why: catches an mtime/size shortcut that trusts a shard whose bytes changed but whose stat did not
test('readBOffsetIndex detects same-size, same-mtime shard drift by hashing content', async () => {
	const m = await loadShards();
	const fx = writeSignedFixture(m);
	const before = fs.statSync(fx.shardFile);
	const original = fs.readFileSync(fx.shardFile, 'utf8');
	const mutated = original.replace('Cue number 1', 'Cue number 9');
	assert.equal(mutated.length, original.length, 'fixture edit must keep the byte size');
	assert.notEqual(mutated, original);
	fs.writeFileSync(fx.shardFile, mutated);
	fs.utimesSync(fx.shardFile, before.atime, before.mtime);
	assert.equal(fs.statSync(fx.shardFile).size, before.size);

	assert.throws(
		() => m.readBOffsetIndex({ indexPath: fx.indexPath, key: fx.key, shardsDir: fx.shardsDir }),
		failsClosed('SHARD_SHA_DRIFT'),
	);
});

// why: catches a validly signed index for a different base commit or kit base being accepted
test('readBOffsetIndex rejects an expectedBaseSha or expectedKitBaseSha8 mismatch with INDEX_BASE_MISMATCH', async () => {
	const m = await loadShards();
	const fx = writeSignedFixture(m);
	const args = { indexPath: fx.indexPath, key: fx.key, shardsDir: fx.shardsDir };

	assert.equal(m.readBOffsetIndex({ ...args, expectedBaseSha: fx.baseSha, expectedKitBaseSha8: fx.kitBaseSha8 }).ok, true);
	assert.throws(() => m.readBOffsetIndex({ ...args, expectedBaseSha: 'b'.repeat(40) }), failsClosed('INDEX_BASE_MISMATCH'));
	assert.throws(() => m.readBOffsetIndex({ ...args, expectedBaseSha: 'not-a-sha' }), failsClosed('INDEX_BASE_MISMATCH'));
	assert.throws(() => m.readBOffsetIndex({ ...args, expectedKitBaseSha8: '87654321' }), failsClosed('INDEX_KIT_BASE_MISMATCH'));
});

// why: catches an index that names no shard passing as valid, which would skip every shard drift check
test('readBOffsetIndex rejects an index with empty shards unless allowEmptyShards is true', async () => {
	const m = await loadShards();
	const fx = writeSignedFixture(m, { withShard: false });
	const args = { indexPath: fx.indexPath, key: fx.key, shardsDir: fx.shardsDir };
	assert.deepEqual(fx.index.shards, {});
	assert.throws(() => m.readBOffsetIndex(args), failsClosed('EMPTY_INDEX_SHARDS'));
	assert.throws(() => m.readBOffsetIndex({ ...args, allowEmptyShards: 'yes' }), failsClosed('EMPTY_INDEX_SHARDS'), 'only strict true opts in');
	assert.equal(m.readBOffsetIndex({ ...args, allowEmptyShards: true }).ok, true);
});

// why: catches planShardSplit splitting too early, on too small a cluster, or on single-segment paths
test('planShardSplit negative cases: under threshold, small cluster, shallow paths, and non-array input', async () => {
	const m = await loadShards();
	const mk = (n, files) => Array.from({ length: n }, (_, i) => ({ id: `c-${i}`, kind: 'trap', class: `c-${i}`, cue: 'x', files: files(i), sev: 1, trust: 1 }));

	const under = m.planShardSplit('project', mk(30, (i) => [`src/billing/m-${i}.mjs`]), { currentBytes: 209714 });
	assert.deepEqual(under, { shouldSplit: false, targetShard: null, parts: null }, 'one byte under 80% must not split');
	const atLimit = m.planShardSplit('project', mk(30, (i) => [`src/billing/m-${i}.mjs`]), { currentBytes: 209715 });
	assert.equal(atLimit.shouldSplit, true, 'exactly 80% splits');

	const smallCluster = m.planShardSplit('project', mk(24, (i) => [`src/billing/m-${i}.mjs`]), { currentBytes: 215000 });
	assert.equal(smallCluster.shouldSplit, true);
	assert.equal(smallCluster.targetShard, null, '24 clustered cards are below the 25 minimum, so no cluster shard');
	assert.ok(Array.isArray(smallCluster.parts) && smallCluster.parts[0].name === 'project_part-1');

	const shallow = m.planShardSplit('project', mk(30, (i) => [`m-${i}.mjs`]), { currentBytes: 215000 });
	assert.equal(shallow.targetShard, null, 'single-segment paths never form a cluster');
	assert.ok(Array.isArray(shallow.parts));

	for (const bad of [null, undefined, 'nope', {}]) {
		assert.deepEqual(m.planShardSplit('project', bad), { shouldSplit: false, targetShard: null, parts: null }, `non-array ${String(bad)} must not split`);
	}
});

// why: catches `**/foo` failing to match a root-level foo, and the exclude and case rules of shard globs
test('inShard globs: **/foo matches root-level and nested foo but not lookalikes', async () => {
	const m = await loadShards();
	const shard = { name: 'g', globs: ['**/foo'] };
	assert.equal(m.inShard('foo', shard), true, 'root-level foo');
	assert.equal(m.inShard('./foo', shard), true, 'dot-slash root-level foo');
	assert.equal(m.inShard('a/foo', shard), true);
	assert.equal(m.inShard('a/b/foo', shard), true);
	assert.equal(m.inShard('foobar', shard), false);
	assert.equal(m.inShard('a/xfoo', shard), false);
	assert.equal(m.inShard('a/foo/bar', shard), false);

	assert.equal(m.inShard('README.md', { globs: ['**/*.md'] }), true, 'root-level markdown');
	assert.equal(m.inShard('docs/a.md', { globs: ['**/*.md'], excludeGlobs: ['docs/**'] }), false, 'exclude wins over include');
	assert.equal(m.inShard('a.md', { globs: [] }), false, 'empty globs match nothing');

	if (process.platform === 'win32') {
		assert.equal(m.inShard('A/FOO', shard), true, 'Windows globs compare case-insensitively');
	} else {
		assert.equal(m.inShard('A/FOO', shard), false);
	}
});

// why: catches #176 C1 router tie-break drift, non-determinism across shard orderings, or fail-open on corrupt shards.json
test('#176 C1 router enforces locked deterministic tie-break order and fails closed on corrupt shards.json', async () => {
	const m = await loadShards();
	assert.equal(m.SHARD_CARD_CLIFF, 740);
	assert.deepEqual(m.C1_ROUTER_TIE_BREAK, ['score:desc', 'priority:desc', 'specificity:desc', 'shardId:asc']);
	assert.equal(typeof m.routeShardsC1, 'function');

	const cfg = m.loadShardsConfig(SHARDS_JSON);
	assert.equal(cfg.ok, true);
	assert.equal(cfg.cardCliffThreshold, 740);
	assert.deepEqual(cfg.router.tieBreak, m.C1_ROUTER_TIE_BREAK);

	// Locked tie-break: score desc -> priority desc -> specificity desc -> shardId lex asc, regardless of input order.
	const candidates = [
		{ shardId: 'z-low-score', score: 5, priority: 999, specificity: 999 },
		{ shardId: 'b-tie', score: 10, priority: 50, specificity: 20 },
		{ shardId: 'a-tie', score: 10, priority: 50, specificity: 20 },
		{ shardId: 'c-high-spec', score: 10, priority: 50, specificity: 30 },
		{ shardId: 'd-high-prio', score: 10, priority: 80, specificity: 1 },
		{ shardId: 'e-top-score', score: 12, priority: 1, specificity: 1 },
	];
	const r1 = m.routeShardsC1({ candidates }, cfg);
	const r2 = m.routeShardsC1({ candidates: [...candidates].reverse() }, cfg);
	assert.equal(r1.ok, true);
	assert.deepEqual(r1.routes.map((r) => r.shardId), ['e-top-score', 'd-high-prio', 'c-high-spec', 'a-tie', 'b-tie', 'z-low-score']);
	assert.deepEqual(r2.routes.map((r) => r.shardId), r1.routes.map((r) => r.shardId), 'C1 router must be deterministic across repeated/reordered runs');
	assert.equal(r1.shard, 'e-top-score');

	// Path-based routing stays deterministic even when shards array is reversed.
	const shuffledCfg = { ...cfg, shards: [...cfg.shards].reverse() };
	const p1 = m.routeShardsC1('user/kit-tools/memory-core.mjs', cfg);
	const p2 = m.routeShardsC1('user/kit-tools/memory-core.mjs', shuffledCfg);
	assert.equal(p1.ok, true);
	assert.equal(p1.shard, 'kit');
	assert.deepEqual(p2.routes, p1.routes);

	// Path fence still blocks dangerous paths.
	const fenced = m.routeShardsC1('../../etc/passwd', cfg);
	assert.equal(fenced.ok, false);
	assert.equal(fenced.fenced, true);
	assert.equal(fenced.shard, null);

	// Fail closed on corrupt shards.json variants.
	const dir = makeDir();
	const badConfigs = [
		['invalid JSON', '{not-json'],
		['non-ASCII', JSON.stringify({ version: 2, shards: [{ name: 'caf\u00e9', globs: ['**'] }] })],
		['missing shards array', JSON.stringify({ version: 2 })],
		['duplicate shard names', JSON.stringify({ version: 2, shards: [{ name: 'dup', globs: ['a/**'] }, { name: 'dup', globs: ['b/**'] }] })],
		['tampered tieBreak', JSON.stringify({ version: 2, router: { tieBreak: ['shardId:desc'] }, shards: [{ name: 'kit', globs: ['**'] }] })],
	];
	for (const [label, body] of badConfigs) {
		const f = path.join(dir, `${label.replace(/[^a-z0-9]/gi, '_')}.json`);
		fs.writeFileSync(f, body, 'utf8');
		assert.throws(
			() => m.loadShardsConfig(f),
			(err) => err && err.exitCode === 2 && err.hookFault === true,
			`loadShardsConfig must fail closed on ${label}`,
		);
		assert.throws(
			() => m.routeShardsC1('src/a.mjs', f),
			(err) => err && err.exitCode === 2 && err.hookFault === true,
			`routeShardsC1 must fail closed on ${label}`,
		);
	}
});

// why: catches >740-card routing failing to split past the 256 KB / 740-card cliff or producing non-deterministic shard partitions
test('#176 routeCardsOverCliff deterministically routes >740 cards across bounded shards <= 256 KB', async () => {
	const m = await loadShards();
	assert.equal(typeof m.routeCardsOverCliff, 'function');
	const cfg = m.loadShardsConfig(SHARDS_JSON);

	const cards = [];
	for (let i = 0; i < 760; i += 1) {
		const id = `card-${String(i).padStart(4, '0')}`;
		let file;
		if (i < 40) file = `user/kit-tools/mod-${i}.mjs`;
		else if (i < 80) file = `tests/t-${i}.test.mjs`;
		else if (i < 120) file = `docs/d-${i}.md`;
		else if (i < 170) file = `project/billing/b-${i}.mjs`;
		else file = `project/app/item-${i}.mjs`;
		cards.push({
			id,
			kind: 'trap',
			class: `cls-${i}`,
			cue: `Deterministic shard card ${i} with bounded payload ${'x'.repeat(240)}`,
			files: [file],
			sev: 1,
			trust: 1,
		});
	}

	const res1 = m.routeCardsOverCliff(cards, cfg);
	const res2 = m.routeCardsOverCliff([...cards].reverse(), cfg);
	assert.equal(res1.ok, true);
	assert.equal(res1.overCliff, true);
	assert.equal(res1.totalCards, 760);
	assert.ok(res1.shardCount >= 5, `expected split across >=5 shards, got ${res1.shardCount}`);

	const seen = new Set();
	for (const [name, bucket] of Object.entries(res1.shards)) {
		assert.ok(bucket.bytes <= m.SHARD_MAX_BYTES, `shard ${name} bytes (${bucket.bytes}) must stay <= 256 KB`);
		assert.ok(bucket.cards.length <= m.SHARD_CARD_CLIFF, `shard ${name} count (${bucket.cards.length}) must stay <= 740`);
		for (const c of bucket.cards) {
			assert.equal(seen.has(c.id), false, `duplicate card ${c.id} across shards`);
			seen.add(c.id);
		}
	}
	assert.equal(seen.size, 760, 'every single card must be preserved across shards');

	// Deterministic across reversed input order.
	assert.deepEqual(Object.keys(res2.shards), Object.keys(res1.shards));
	for (const name of Object.keys(res1.shards)) {
		assert.deepEqual(res2.shards[name].cards.map((c) => c.id), res1.shards[name].cards.map((c) => c.id));
	}

	// >=800 cards targeting a single shard must still split under the 740-card and 256 KB caps.
	const singleShardCards = Array.from({ length: 810 }, (_, i) => ({
		id: `mono-${String(i).padStart(4, '0')}`,
		kind: 'trap',
		class: `mono-${i}`,
		cue: `Single-shard cliff card ${i} ${'z'.repeat(120)}`,
		files: [`project/app/mono-${i}.mjs`],
		sev: 1,
		trust: 1,
	}));
	const monoRes = m.routeCardsOverCliff(singleShardCards, cfg);
	assert.equal(monoRes.ok, true);
	assert.equal(monoRes.overCliff, true);
	assert.ok(monoRes.shardCount >= 2, `810 single-shard cards must split into >=2 buckets, got ${monoRes.shardCount}`);
	let monoTotal = 0;
	for (const [name, bucket] of Object.entries(monoRes.shards)) {
		assert.ok(bucket.cards.length <= m.SHARD_CARD_CLIFF, `mono shard ${name} count (${bucket.cards.length}) must stay <= 740`);
		assert.ok(bucket.bytes <= m.SHARD_MAX_BYTES, `mono shard ${name} bytes (${bucket.bytes}) must stay <= 256 KB`);
		monoTotal += bucket.cards.length;
	}
	assert.equal(monoTotal, 810, 'every single-shard card must be preserved');
});

// why: catches regressions in U4 50k-card B-Offset index capacity thresholds, scaling limits, and fail-closed cap enforcement
test('U4 memory-shards.mjs supports 50k-card B-Offset index capacity tiers and fails closed above capacity', async () => {
	const m = await import('../user/kit-tools/memory-shards.mjs');
	assert.equal(m.INDEX_50K_CARD_CAPACITY, 50000);
	assert.equal(m.INDEX_50K_MAX_BYTES, 16 * 1024 * 1024);
	assert.equal(m.INDEX_50K_POSTING_CAP, 256);
	assert.equal(typeof m.resolveBOffsetCapacity, 'function');

	const stdCap = m.resolveBOffsetCapacity({ cardCount: 250 });
	assert.equal(stdCap.tier, 'standard');
	assert.equal(stdCap.maxBytes, m.INDEX_MAX_BYTES);
	assert.equal(stdCap.postingCap, m.POSTING_CAP);
	assert.equal(stdCap.withinCapacity, true);

	const scaleCap = m.resolveBOffsetCapacity({ cardCount: 50000 });
	assert.equal(scaleCap.tier, '50k');
	assert.equal(scaleCap.maxCards, 50000);
	assert.equal(scaleCap.maxBytes, m.INDEX_50K_MAX_BYTES);
	assert.equal(scaleCap.postingCap, m.INDEX_50K_POSTING_CAP);
	assert.equal(scaleCap.withinCapacity, true);
	assert.equal(m.shouldUseBOffsetIndex({ cardCount: 50000 }), true);

	const overCap = m.resolveBOffsetCapacity({ cardCount: 50001 });
	assert.equal(overCap.withinCapacity, false);

	// Multi-shard >500-card build triggers 50k tier and round-trips through writeBOffsetIndex/readBOffsetIndex.
	const dir = makeDir();
	const shardsDir = path.join(dir, 'shards');
	fs.mkdirSync(shardsDir, { recursive: true });
	const shardSpecs = [];
	for (let s = 0; s < 3; s += 1) {
		const filePath = path.join(shardsDir, `part-${s}.jsonl`);
		const lines = [];
		for (let i = 0; i < 200; i += 1) {
			lines.push(JSON.stringify({
				id: `s${s}-c${String(i).padStart(3, '0')}`,
				kind: 'trap',
				class: `cls-${s}-${i}`,
				cue: `Scale card ${s}-${i}`,
				files: [`src/mod-${s}/f-${i}.mjs`],
				sev: 1,
				trust: 1,
			}));
		}
		fs.writeFileSync(filePath, `${lines.join('\n')}\n`);
		shardSpecs.push({ name: `part-${s}`, filePath });
	}

	const key = crypto.randomBytes(32);
	const baseSha = 'c'.repeat(40);
	const kitBaseSha8 = '87654321';
	const idx = m.buildKeyIndex({ shards: shardSpecs, l1Cards: [], baseSha, kitBaseSha8 });
	assert.equal(idx.cardCount, 600);
	assert.equal(idx.capacityLimit, 50000);
	assert.equal(idx.capacityTier, '50k');

	const idxPath = m.writeBOffsetIndex({ commonDir: dir, index: idx, key });
	const loaded = m.readBOffsetIndex({ indexPath: idxPath, key, shardsDir });
	assert.equal(loaded.ok, true);
	assert.equal(loaded.index.cardCount, 600);
	assert.equal(loaded.index.capacityTier, '50k');

	// Fail closed when card count exceeds maxCards or 50k cap.
	assert.throws(
		() => m.buildKeyIndex({ shards: shardSpecs, l1Cards: [], baseSha, kitBaseSha8, maxCards: 100 }),
		(err) => err && err.exitCode === 2 && err.hookFault === true && err.code === 'INDEX_CARD_CAPACITY_EXCEEDED',
	);
	assert.throws(
		() => m.writeBOffsetIndex({ commonDir: dir, index: { ...idx, cardCount: 50001 }, key }),
		(err) => err && err.exitCode === 2 && err.hookFault === true && err.code === 'INDEX_CARD_CAPACITY_EXCEEDED',
	);
});

// why: catches missing or malformed hybrid provenance tag indexing (prov:/span:/supersedes:) in buildKeyIndex and lookupBOffsetIndex
test('U4 memory-shards.mjs indexes and queries hybrid provenance tags (prov:/span:/supersedes:) cleanly', async () => {
	const m = await import('../user/kit-tools/memory-shards.mjs');
	assert.deepEqual(m.PROVENANCE_KEY_PREFIXES, ['prov:', 'span:', 'supersedes:']);
	assert.equal(typeof m.extractProvenanceIndexKeys, 'function');

	const extracted = m.extractProvenanceIndexKeys({
		id: 'c-prov',
		tags: ['prov:run-42', 'sp:S10:1', 'span:S10:2', 'sup:old-1', 'supersedes:old-2', 'wn:sup:old-3', 'regular-tag'],
		source_span_ids: ['S10:3'],
		supersedes: ['old-4'],
		pprov: 'gemini',
	});
	assert.deepEqual(extracted, [
		'prov:gemini',
		'prov:run-42',
		'span:S10:1',
		'span:S10:2',
		'span:S10:3',
		'supersedes:old-1',
		'supersedes:old-2',
		'supersedes:old-3',
		'supersedes:old-4',
	]);

	const dir = makeDir();
	const shardsDir = path.join(dir, 'shards');
	fs.mkdirSync(shardsDir, { recursive: true });
	const shardFile = path.join(shardsDir, 'hybrid.jsonl');
	const rows = [
		{
			id: 'h-1',
			kind: 'recipe',
			class: 'hyb:1',
			cue: 'Hybrid provenance card one',
			files: ['user/kit-tools/memory-shards.mjs'],
			tags: ['prov:intake-255', 'sp:SP-101', 'sup:legacy-01'],
			sev: 1,
			trust: 1,
		},
		{
			id: 'h-2',
			kind: 'trap',
			class: 'hyb:2',
			cue: 'Hybrid provenance card two',
			files: ['user/kit-tools/memory-lifecycle.mjs'],
			tags: ['span:SP-202', 'supersedes:legacy-02'],
			pprov: 'codex',
			sev: 2,
			trust: 1,
		},
	];
	fs.writeFileSync(shardFile, `${rows.map((r) => JSON.stringify(r)).join('\n')}\n`);

	const l1Cards = [{
		id: 'l1-prov',
		kind: 'decision',
		class: 'l1-core',
		cue: 'L1 provenance decision',
		tags: ['prov:intake-255', 'sp:SP-L1'],
		sev: 2,
		trust: 1,
	}];

	const idx = m.buildKeyIndex({
		shards: [{ name: 'hybrid', filePath: shardFile }],
		l1Cards,
		baseSha: 'd'.repeat(40),
		kitBaseSha8: 'abcdef12',
	});

	assert.ok(Array.isArray(idx.keys['prov:intake-255']) && idx.keys['prov:intake-255'].length === 2);
	assert.ok(Array.isArray(idx.keys['span:SP-101']) && idx.keys['span:SP-101'][0].id === 'h-1');
	assert.ok(Array.isArray(idx.keys['supersedes:legacy-02']) && idx.keys['supersedes:legacy-02'][0].id === 'h-2');

	const byProv = m.lookupBOffsetIndex(idx, { prov: ['intake-255'] });
	assert.deepEqual(byProv.map((p) => p.id).sort(), ['h-1', 'l1-prov']);

	const bySpan = m.lookupBOffsetIndex(idx, { spans: ['SP-101', 'sp:SP-L1'] });
	assert.deepEqual(bySpan.map((p) => p.id).sort(), ['h-1', 'l1-prov']);

	const bySup = m.lookupBOffsetIndex(idx, { supersedes: ['legacy-02'] });
	assert.deepEqual(bySup.map((p) => p.id), ['h-2']);

	const byRawTags = m.lookupBOffsetIndex(idx, { tags: ['prov:codex', 'sup:legacy-01'] });
	assert.deepEqual(byRawTags.map((p) => p.id).sort(), ['h-1', 'h-2']);
});
