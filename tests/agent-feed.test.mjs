// Read-only hub-bus agent feed reader tests (V270-DASHBOARD Unit U2, #242 Pt2).
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from './harness.mjs';
import kitTemp from '../project/.claude/kit-temp.cjs';
import {
	AGENT_FEED_MAX_ITEMS,
	AGENT_FEED_SCHEMA_VERSION,
	AGENT_FEED_STREAM_DESCRIPTOR,
	readAgentFeed,
} from '../user/kit-tools/agent-feed.mjs';

function makeTempDir(prefix = 'agent-feed-test-') {
	return fs.realpathSync.native(kitTemp.makeTemp(prefix));
}

function makeEvent(overrides = {}) {
	return {
		id: 'ev-1',
		cls: 'C1',
		at: '2026-12-30T10:00:00.000Z',
		from: 'build-lead',
		to: 'main-hub',
		key: 'unit:u2',
		msg: 'unit u2 ready',
		...overrides,
	};
}

function writeBusEvents(commonDir, lines, { direct = false } = {}) {
	const busDir = direct ? commonDir : path.join(commonDir, 'kit-bus');
	fs.mkdirSync(busDir, { recursive: true });
	const payload = lines.map((line) => (typeof line === 'string' ? line : JSON.stringify(line))).join('\n') + '\n';
	const eventsPath = path.join(busDir, 'events.jsonl');
	fs.writeFileSync(eventsPath, payload, 'utf8');
	return { busDir, eventsPath };
}

// why: guards the owner's locked v2.7.0 contract: v2.7.0 dashboard contract
test('absent bus dir, missing events.jsonl, and missing common return clean empty state', (t) => {
	const dir = makeTempDir();
	t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

	const expectedEmpty = {
		schemaVersion: 1,
		stream: 'agentFeed',
		readOnly: true,
		rollbackLatchPath: null,
		items: [],
		decisionsCount: 0,
		openDecisionsCount: 0,
		totalCount: 0,
		truncated: false,
		skippedMalformed: 0,
		readError: null,
		symlinkBlocked: false,
	};

	assert.deepEqual(readAgentFeed(null), expectedEmpty);
	assert.deepEqual(readAgentFeed(''), expectedEmpty);
	assert.deepEqual(readAgentFeed(dir), expectedEmpty);

	// Bus dir exists, but events.jsonl is absent.
	fs.mkdirSync(path.join(dir, 'kit-bus'), { recursive: true });
	assert.deepEqual(readAgentFeed(dir), expectedEmpty);
});

// why: guards the owner's locked v2.7.0 contract: v2.7.0 dashboard contract
test('projects kind, summary, groupKey, and decisionState deterministically', (t) => {
	const dir = makeTempDir();
	t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

	const rows = [
		makeEvent({
			id: 'ev-1',
			cls: 'C2',
			at: '2026-12-30T10:00:01.000Z',
			from: 'build-lead',
			to: 'owner',
			key: 'gate:u3-apply',
			msg: 'Wave 2 paused awaiting owner apply',
			requestId: 'req-u3',
			threadId: 'thr-lead',
		}),
		makeEvent({
			id: 'ev-2',
			cls: 'C1',
			at: '2026-12-30T10:01:00.000Z',
			from: 'intake-hub',
			to: 'main-hub',
			key: 'ask:scope-lock',
			msg: 'Confirm v2.7.0 scope lock',
			requestId: 'req-scope',
		}),
		makeEvent({
			id: 'ev-3',
			cls: 'C1',
			at: '2026-12-30T10:02:00.000Z',
			from: 'owner',
			to: 'build-lead',
			key: 'gate:u3-apply',
			msg: 'Safety check-in approved for U3',
			requestId: 'req-u3',
		}),
		makeEvent({
			id: 'ev-4',
			cls: 'C1',
			at: '2026-12-30T10:03:00.000Z',
			from: 'build-lead',
			to: 'main-hub',
			key: 'decision:merge-lane',
			msg: 'Waiting on merge lane pick',
		}),
		makeEvent({
			id: 'ev-5',
			cls: 'C1',
			at: '2026-12-30T10:04:00.000Z',
			from: 'main-hub',
			to: 'build-lead',
			key: 'decision:merge-lane',
			msg: 'Merge lane closed cleanly',
		}),
		makeEvent({
			id: 'ev-6',
			cls: 'C1',
			at: '2026-12-30T10:05:00.000Z',
			from: 'u2-builder',
			to: 'build-lead',
			key: 'unit:u2-status',
			msg: 'Tests green 14/14',
		}),
		makeEvent({
			id: 'ev-7',
			cls: 'C0',
			at: '2026-12-30T10:06:00.000Z',
			from: 'watch-loop',
			to: 'main-hub',
			key: 'heartbeat:bus',
			msg: 'Index refreshed',
		}),
	];

	writeBusEvents(dir, rows);
	const res = readAgentFeed(dir);

	assert.equal(res.schemaVersion, AGENT_FEED_SCHEMA_VERSION);
	assert.equal(res.stream, 'agentFeed');
	assert.equal(res.readOnly, true);
	assert.equal(res.rollbackLatchPath, null);
	assert.equal(res.readError, null);
	assert.equal(res.symlinkBlocked, false);
	assert.equal(res.skippedMalformed, 0);
	assert.equal(res.truncated, false);
	assert.equal(res.totalCount, 7);
	assert.equal(res.items.length, 7);

	// ev-1: C2 urgent -> resolved by ev-3 via matching requestId/key + "approved"
	assert.equal(res.items[0].seq, 1);
	assert.equal(res.items[0].kind, 'urgent');
	assert.equal(res.items[0].groupKey, 'gate:u3-apply');
	assert.equal(res.items[0].summary, 'Wave 2 paused awaiting owner apply');
	assert.equal(res.items[0].decisionState, 'resolved');
	assert.equal(res.items[0].requestId, 'req-u3');
	assert.equal(res.items[0].threadId, 'thr-lead');

	// ev-2: C1 ask:* -> decision, stays open
	assert.equal(res.items[1].seq, 2);
	assert.equal(res.items[1].kind, 'decision');
	assert.equal(res.items[1].decisionState, 'open');

	// ev-3: C1 gate:* -> decision, no later resolver so open
	assert.equal(res.items[2].kind, 'decision');
	assert.equal(res.items[2].decisionState, 'open');

	// ev-4: C1 decision:* -> resolved by ev-5 via matching key + "closed"
	assert.equal(res.items[3].kind, 'decision');
	assert.equal(res.items[3].decisionState, 'resolved');

	// ev-5: C1 decision:* -> itself has no later event
	assert.equal(res.items[4].kind, 'decision');

	// ev-6: C1 non-decision key -> sync, decisionState null
	assert.equal(res.items[5].kind, 'sync');
	assert.equal(res.items[5].decisionState, null);

	// ev-7: C0 -> log, decisionState null
	assert.equal(res.items[6].kind, 'log');
	assert.equal(res.items[6].decisionState, null);

	// 5 decision/urgent items (ev-1..ev-5), 2 resolved (ev-1, ev-4), 3 open (ev-2, ev-3, ev-5)
	assert.equal(res.decisionsCount, 5);
	assert.equal(res.openDecisionsCount, 3);
});

// why: guards the owner's locked v2.7.0 contract: v2.7.0 dashboard contract
test('filters by cls (string or array) and filter=decisions/all', (t) => {
	const dir = makeTempDir();
	t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

	writeBusEvents(dir, [
		makeEvent({ id: 'e1', cls: 'C0', key: 'hb:1', msg: 'heartbeat' }),
		makeEvent({ id: 'e2', cls: 'C1', key: 'unit:u1', msg: 'sync update' }),
		makeEvent({ id: 'e3', cls: 'C1', key: 'ask:approval', msg: 'need approval' }),
		makeEvent({ id: 'e4', cls: 'C2', key: 'gate:stop', msg: 'urgent hold' }),
	]);

	const onlyC2 = readAgentFeed(dir, { cls: 'C2' });
	assert.deepEqual(onlyC2.items.map((x) => x.id), ['e4']);
	assert.equal(onlyC2.decisionsCount, 1);
	assert.equal(onlyC2.openDecisionsCount, 1);

	const c0AndC2 = readAgentFeed(dir, { cls: ['C0', 'C2'] });
	assert.deepEqual(c0AndC2.items.map((x) => x.id), ['e1', 'e4']);

	const decisionsOnly = readAgentFeed(dir, { filter: 'decisions' });
	assert.deepEqual(decisionsOnly.items.map((x) => x.id), ['e3', 'e4']);
	assert.equal(decisionsOnly.decisionsCount, 2);

	const allItems = readAgentFeed(dir, { filter: 'all' });
	assert.equal(allItems.items.length, 4);
});

// why: guards the owner's locked v2.7.0 contract: v2.7.0 dashboard contract
test('caps output items to newest <= 200 and supports clamped limit option', (t) => {
	const dir = makeTempDir();
	t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

	const rows = [];
	for (let i = 1; i <= 230; i += 1) {
		rows.push(makeEvent({
			id: `ev-${i}`,
			cls: 'C0',
			at: `2026-12-30T10:${String(Math.floor(i / 60)).padStart(2, '0')}:${String(i % 60).padStart(2, '0')}.000Z`,
			key: `log:${i}`,
			msg: `row ${i}`,
		}));
	}
	writeBusEvents(dir, rows);

	assert.equal(AGENT_FEED_MAX_ITEMS, 200);
	const capped = readAgentFeed(dir);
	assert.equal(capped.items.length, 200);
	assert.equal(capped.totalCount, 230);
	assert.equal(capped.truncated, true);
	assert.equal(capped.items[0].id, 'ev-31');
	assert.equal(capped.items[0].seq, 31);
	assert.equal(capped.items[199].id, 'ev-230');
	assert.equal(capped.items[199].seq, 230);

	// Custom limit clamped to 1..200.
	const small = readAgentFeed(dir, { limit: 5 });
	assert.equal(small.items.length, 5);
	assert.equal(small.truncated, true);
	assert.equal(small.items[0].id, 'ev-226');

	const overCap = readAgentFeed(dir, { limit: 999 });
	assert.equal(overCap.items.length, 200);

	const underMin = readAgentFeed(dir, { limit: 0 });
	assert.equal(underMin.items.length, 1);
	assert.equal(underMin.items[0].id, 'ev-230');
});

// why: guards the owner's locked v2.7.0 contract: v2.7.0 dashboard contract
test('fails closed on > 512 KiB oversize events.jsonl', (t) => {
	const dir = makeTempDir();
	t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

	const busDir = path.join(dir, 'kit-bus');
	fs.mkdirSync(busDir, { recursive: true });
	const line = JSON.stringify(makeEvent({ cls: 'C0', msg: 'x'.repeat(180) })) + '\n';
	const repeats = Math.ceil((512 * 1024 + 4096) / Buffer.byteLength(line));
	fs.writeFileSync(path.join(busDir, 'events.jsonl'), line.repeat(repeats), 'utf8');

	const res = readAgentFeed(dir);
	assert.deepEqual(res.items, []);
	assert.equal(res.truncated, true);
	assert.equal(res.readError, 'FILE_OVERSIZE');
	assert.equal(res.symlinkBlocked, false);
	assert.equal(res.readOnly, true);
	assert.equal(res.rollbackLatchPath, null);
});

// why: guards the owner's locked v2.7.0 contract: v2.7.0 dashboard contract
test('tolerates corrupt JSONL and schema-invalid rows while returning valid rows', (t) => {
	const dir = makeTempDir();
	t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

	writeBusEvents(dir, [
		'{not valid json',
		JSON.stringify({ id: 'bad-cls', cls: 'C9', at: '2026-12-30T10:00:00.000Z', from: 'a', to: 'b', key: 'k', msg: 'm' }),
		makeEvent({ id: 'good-1', cls: 'C1', key: 'unit:u2', msg: 'first valid' }),
		JSON.stringify({ id: 'extra-field', cls: 'C0', at: '2026-12-30T10:00:00.000Z', from: 'a', to: 'b', key: 'k', msg: 'm', extra: 1 }),
		makeEvent({ id: 'good-2', cls: 'C2', key: 'gate:u2', msg: 'second valid' }),
	]);

	const res = readAgentFeed(dir);
	assert.equal(res.readError, null);
	assert.equal(res.skippedMalformed, 3);
	assert.equal(res.totalCount, 2);
	assert.deepEqual(res.items.map((x) => x.id), ['good-1', 'good-2']);
	assert.deepEqual(res.items.map((x) => x.seq), [1, 2]);
});

// why: guards the owner's locked v2.7.0 contract: v2.7.0 dashboard contract
test('fails closed on hardlinked or symlinked events.jsonl', (t) => {
	const dir = makeTempDir();
	t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

	const { busDir, eventsPath } = writeBusEvents(dir, [
		makeEvent({ id: 'ev-link', cls: 'C1', key: 'unit:u2', msg: 'hello' }),
	]);

	// Hardlink test (works without admin privileges on Windows and POSIX).
	const hardlinkPath = path.join(dir, 'events-hardlink.jsonl');
	fs.linkSync(eventsPath, hardlinkPath);

	const hardRes = readAgentFeed(dir);
	assert.deepEqual(hardRes.items, []);
	assert.equal(hardRes.symlinkBlocked, true);
	assert.equal(hardRes.readError, 'HARDLINK_REJECTED');

	// Symlink test (guarded if Windows denies symlink creation without privilege).
	const symBusDir = path.join(dir, 'sym-bus');
	fs.mkdirSync(symBusDir, { recursive: true });
	const targetFile = path.join(dir, 'real-events.jsonl');
	fs.writeFileSync(targetFile, JSON.stringify(makeEvent({ id: 'ev-sym' })) + '\n', 'utf8');
	const symPath = path.join(symBusDir, 'events.jsonl');
	let symlinkCreated = false;
	try {
		fs.symlinkSync(targetFile, symPath);
		symlinkCreated = true;
	} catch (err) {
		if (!err || !['EPERM', 'EACCES'].includes(err.code)) throw err;
	}
	if (symlinkCreated) {
		const symRes = readAgentFeed(null, { busDir: symBusDir });
		assert.deepEqual(symRes.items, []);
		assert.equal(symRes.symlinkBlocked, true);
		assert.equal(symRes.readError, 'SYMLINK_REJECTED');
	}
	assert.ok(busDir.length > 0);
});

// why: guards the owner's locked v2.7.0 contract: v2.7.0 dashboard contract
test('scrubs secret values and host paths from summary and identifiers', (t) => {
	const dir = makeTempDir();
	t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

	const synthToken = ['ghp', '_A1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6Q7r8'].join('');
	const winPrefix = ['C:', 'Users', 'Alice'].join('\\');
	const winPath = [winPrefix, 'secret', 'file.txt'].join('\\');
	const macPrefix = ['', 'Users', 'alice'].join('/');
	const macPath = [macPrefix, 'secret', 'token.env'].join('/');

	writeBusEvents(dir, [
		makeEvent({
			id: 'ev-sec',
			cls: 'C0',
			from: 'worker-1',
			to: 'main-hub',
			key: 'audit:leak-check',
			msg: `tok=${synthToken} win=${winPath} mac=${macPath}`,
		}),
	]);

	const res = readAgentFeed(dir);
	assert.equal(res.items.length, 1);
	const { summary } = res.items[0];
	assert.equal(summary.includes(synthToken), false);
	assert.equal(summary.includes(winPrefix), false);
	assert.equal(summary.includes(macPrefix), false);
	assert.equal(summary.includes('[redacted]'), true);
	assert.equal(summary.includes('<path>'), true);
});

// why: guards the owner's locked v2.7.0 contract: v2.7.0 dashboard contract
test('exports frozen AGENT_FEED_STREAM_DESCRIPTOR with GET readOnly contract', (t) => {
	const dir = makeTempDir();
	t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

	assert.equal(Object.isFrozen(AGENT_FEED_STREAM_DESCRIPTOR), true);
	assert.equal(AGENT_FEED_STREAM_DESCRIPTOR.id, 'agentFeed');
	assert.equal(AGENT_FEED_STREAM_DESCRIPTOR.key, 'agentFeed');
	assert.equal(AGENT_FEED_STREAM_DESCRIPTOR.stream, 'agentFeed');
	assert.equal(AGENT_FEED_STREAM_DESCRIPTOR.schemaVersion, 1);
	assert.equal(AGENT_FEED_STREAM_DESCRIPTOR.readOnly, true);
	assert.equal(AGENT_FEED_STREAM_DESCRIPTOR.method, 'GET');
	assert.equal(AGENT_FEED_STREAM_DESCRIPTOR.maxBytes, 512 * 1024);
	assert.equal(typeof AGENT_FEED_STREAM_DESCRIPTOR.readSnapshot, 'function');

	writeBusEvents(dir, [makeEvent({ id: 'ev-desc', cls: 'C1', key: 'ask:check', msg: 'check descriptor' })]);
	const snap = AGENT_FEED_STREAM_DESCRIPTOR.readSnapshot(dir);
	assert.equal(snap.items.length, 1);
	assert.equal(snap.items[0].id, 'ev-desc');
	assert.equal(snap.items[0].kind, 'decision');
});
