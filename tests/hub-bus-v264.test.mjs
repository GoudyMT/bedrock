// Unit U1 (#242 + #207-P1): hub-bus v2.6.4 tests (static ES imports only, pure ASCII).
import { test } from './harness.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import kitTemp from '../user/kit-tools/kit-temp.cjs';
import {
	EVENT_MAX_BYTES,
	INDEX_MAX_BYTES,
	C1_PTR_MAX_BYTES,
	BUS_CLASSES,
	REQUEST_ID_RE,
	THREAD_ID_RE,
	DEFAULT_COOLDOWN_MS,
	validateBusEvent,
	busEmit,
	busPeek,
	busInbox,
	isCooldownEligible,
	cooldownGroupKey,
	createCooldownRouter,
} from '../user/kit-tools/hub-bus.mjs';

function withTempDir(fn) {
	const dir = kitTemp.makeTemp('hub-bus-v264-');
	try {
		return fn(dir);
	} finally {
		kitTemp.removeTemp(dir);
	}
}

const baseEvent = (overrides = {}) => ({
	id: 'ev-1',
	cls: 'C1',
	at: '2026-12-29T08:00:00.000Z',
	from: 'worker-u1',
	to: 'lead',
	key: 'unit-u1',
	msg: 'ready',
	...overrides,
});

// why: catches regressions in classic 7-field bus event persistence or bus size constants
test('backward compatibility: classic 7-field events persist exact 7 fields and keep bus constants', () => {
	assert.equal(EVENT_MAX_BYTES, 400);
	assert.equal(INDEX_MAX_BYTES, 800);
	assert.equal(C1_PTR_MAX_BYTES, 120);
	assert.deepEqual([...BUS_CLASSES], ['C0', 'C1', 'C2']);
	assert.equal(DEFAULT_COOLDOWN_MS, 5000);

	withTempDir((dir) => {
		const res = busEmit(dir, baseEvent());
		assert.equal(res.ok, true);
		assert.deepEqual(Object.keys(res.event), ['id', 'cls', 'at', 'from', 'to', 'key', 'msg']);
		assert.equal(fs.existsSync(path.join(dir, 'cooldown-state.json')), false);

		const rawLine = fs.readFileSync(path.join(dir, 'events.jsonl'), 'utf8').trim();
		assert.deepEqual(Object.keys(JSON.parse(rawLine)), ['id', 'cls', 'at', 'from', 'to', 'key', 'msg']);

		const peek = busPeek(dir);
		assert.equal(peek.ok, true);
		assert.equal(peek.count, 1);

		const inbox = busInbox(dir, { to: 'lead' });
		assert.equal(inbox.ok, true);
		assert.equal(inbox.events.length, 1);
		assert.equal(inbox.nextSeq, 1);
		assert.equal(inbox.nextOffset, Buffer.byteLength(`${rawLine}\n`, 'utf8'));
	});
});

// why: catches invalid requestId/threadId acceptance or 400 B event cap bypass
test('validates and persists optional requestId and threadId and counts them toward 400 B cap', () => {
	assert.ok(REQUEST_ID_RE.test('req_01.ab-CD'));
	assert.ok(THREAD_ID_RE.test('thr_01.ab-CD'));

	const validWithIds = baseEvent({
		requestId: 'req_2026.12-01',
		threadId: 'thread-abc_09.1',
	});
	assert.equal(validateBusEvent(validWithIds).ok, true);
	assert.equal(validateBusEvent(baseEvent({ requestId: 'a'.repeat(64), threadId: 'b'.repeat(64) })).ok, true);

	// Invalid requestId / threadId values must be rejected.
	const badValues = ['', 'a'.repeat(65), 'has space', 'line\nbreak', 'slash/id', `non-ascii-${String.fromCharCode(0xe9)}`, 123, null, {}];
	for (const bad of badValues) {
		assert.equal(validateBusEvent(baseEvent({ requestId: bad })).ok, false, `bad requestId rejected: ${JSON.stringify(bad)}`);
		assert.equal(validateBusEvent(baseEvent({ threadId: bad })).ok, false, `bad threadId rejected: ${JSON.stringify(bad)}`);
	}

	// Enforce <= 400 B cap including requestId and threadId.
	const probe = baseEvent({ cls: 'C0', requestId: 'r'.repeat(64), threadId: 't'.repeat(64), msg: 'x' });
	const overhead = Buffer.byteLength(JSON.stringify(probe)) - 1;
	const exact400 = { ...probe, msg: 'x'.repeat(EVENT_MAX_BYTES - overhead) };
	const over401 = { ...probe, msg: 'x'.repeat(EVENT_MAX_BYTES - overhead + 1) };
	assert.equal(Buffer.byteLength(JSON.stringify(exact400)), 400);
	assert.equal(Buffer.byteLength(JSON.stringify(over401)), 401);
	assert.equal(validateBusEvent(exact400).ok, true, '400 B event with requestId+threadId passes');
	assert.equal(validateBusEvent(over401).ok, false, '401 B event with requestId+threadId rejected');

	withTempDir((dir) => {
		assert.equal(busEmit(dir, over401).ok, false);
		assert.equal(fs.existsSync(path.join(dir, 'events.jsonl')), false);

		const r = busEmit(dir, validWithIds);
		assert.equal(r.ok, true);
		assert.equal(r.event.requestId, 'req_2026.12-01');
		assert.equal(r.event.threadId, 'thread-abc_09.1');

		const byReq = busInbox(dir, { requestId: 'req_2026.12-01' });
		assert.equal(byReq.ok, true);
		assert.equal(byReq.events.length, 1);
		assert.equal(byReq.events[0].threadId, 'thread-abc_09.1');

		const byOtherThread = busInbox(dir, { threadId: 'thread-other' });
		assert.equal(byOtherThread.ok, true);
		assert.equal(byOtherThread.events.length, 0);
	});
});

// why: catches broken byteOffset/sinceOffset/afterSeq cursor replay, torn-line skips, or invalid cursor acceptance
test('busInbox supports byteOffset, sinceOffset, and afterSeq cursor replay and resume', () => {
	withTempDir((dir) => {
		const empty = busInbox(dir);
		assert.equal(empty.ok, true);
		assert.deepEqual(empty.events, []);
		assert.equal(empty.nextOffset, 0);
		assert.equal(empty.nextSeq, 0);

		assert.equal(busEmit(dir, baseEvent({ id: 'e1', cls: 'C0', key: 'hb', msg: 'hb1' })).ok, true);
		assert.equal(busEmit(dir, baseEvent({ id: 'e2', cls: 'C1', key: 'k1', msg: 'step1' })).ok, true);
		assert.equal(busEmit(dir, baseEvent({ id: 'e3', cls: 'C2', key: 'gate:sec', msg: 'hold1' })).ok, true);

		const first = busInbox(dir, { to: 'lead' });
		assert.equal(first.ok, true);
		assert.deepEqual(first.events.map((e) => e.id), ['e2', 'e3']);
		assert.equal(first.nextSeq, 3);
		assert.ok(first.nextOffset > 0);

		// Caught up via byteOffset and afterSeq.
		const caughtOffset = busInbox(dir, { to: 'lead', byteOffset: first.nextOffset });
		assert.equal(caughtOffset.ok, true);
		assert.deepEqual(caughtOffset.events, []);
		assert.equal(caughtOffset.nextOffset, first.nextOffset);
		assert.equal(caughtOffset.nextSeq, 3);

		const caughtSeq = busInbox(dir, { to: 'lead', afterSeq: first.nextSeq });
		assert.equal(caughtSeq.ok, true);
		assert.deepEqual(caughtSeq.events, []);
		assert.equal(caughtSeq.nextSeq, 3);

		// Append two more events (one C0, one C2) and resume.
		assert.equal(busEmit(dir, baseEvent({ id: 'e4', cls: 'C0', key: 'hb', msg: 'hb2' })).ok, true);
		assert.equal(busEmit(dir, baseEvent({ id: 'e5', cls: 'C2', key: 'ask:owner', msg: 'confirm' })).ok, true);

		const resumedOffset = busInbox(dir, { to: 'lead', sinceOffset: first.nextOffset });
		assert.equal(resumedOffset.ok, true);
		assert.deepEqual(resumedOffset.events.map((e) => e.id), ['e5']);
		assert.equal(resumedOffset.nextSeq, 5);
		assert.ok(resumedOffset.nextOffset > first.nextOffset);

		const resumedSeqWithC0 = busInbox(dir, { to: 'lead', afterSeq: first.nextSeq, includeC0: true });
		assert.equal(resumedSeqWithC0.ok, true);
		assert.deepEqual(resumedSeqWithC0.events.map((e) => e.id), ['e4', 'e5']);
		assert.equal(resumedSeqWithC0.nextSeq, 5);

		// Half-written trailing line does not advance nextOffset past it; once finished it resumes cleanly.
		const logFile = path.join(dir, 'events.jsonl');
		const partial = JSON.stringify(baseEvent({ id: 'e6', cls: 'C2', key: 'gate:final', msg: 'done' }));
		fs.appendFileSync(logFile, partial.slice(0, 20));
		const mid = busInbox(dir, { to: 'lead', byteOffset: resumedOffset.nextOffset });
		assert.equal(mid.ok, true);
		assert.deepEqual(mid.events, []);
		assert.equal(mid.nextOffset, resumedOffset.nextOffset);
		fs.appendFileSync(logFile, `${partial.slice(20)}\n`);
		const finished = busInbox(dir, { to: 'lead', byteOffset: mid.nextOffset });
		assert.equal(finished.ok, true);
		assert.deepEqual(finished.events.map((e) => e.id), ['e6']);
		assert.equal(finished.nextSeq, 6);

		// Truncation/offset past EOF resets cleanly to 0.
		const pastEof = busInbox(dir, { to: 'lead', byteOffset: finished.nextOffset + 9999 });
		assert.equal(pastEof.ok, true);
		assert.equal(pastEof.events.length > 0, true);

		// Invalid cursors fail closed.
		assert.equal(busInbox(dir, { byteOffset: -1 }).ok, false);
		assert.equal(busInbox(dir, { afterSeq: -2 }).ok, false);
		assert.equal(busInbox(dir, { byteOffset: 1.5 }).ok, false);
	});
});

// why: catches broken C2/ask/gate cooldown coalescing in busEmit or createCooldownRouter
test('C2/ask/gate cooldown dedup coalesces bursts in busEmit and createCooldownRouter', () => {
	assert.equal(isCooldownEligible(baseEvent({ cls: 'C2', key: 'any' })), true);
	assert.equal(isCooldownEligible(baseEvent({ cls: 'C1', key: 'ask:owner' })), true);
	assert.equal(isCooldownEligible(baseEvent({ cls: 'C1', key: 'gate:sec' })), true);
	assert.equal(isCooldownEligible(baseEvent({ cls: 'C1', key: 'build-step' })), false);
	assert.equal(cooldownGroupKey(baseEvent({ cls: 'C2', to: 'lead', key: 'gate:sec' })), 'C2:lead:gate:sec');
	assert.equal(cooldownGroupKey(baseEvent(), 'custom:bucket'), 'custom:bucket');

	withTempDir((dir) => {
		// Without cooldownMs, C2 burst emits every event (backward compat).
		const plain1 = busEmit(dir, baseEvent({ id: 'p1', cls: 'C2', key: 'gate:plain', at: '2026-12-29T08:00:00.000Z' }));
		const plain2 = busEmit(dir, baseEvent({ id: 'p2', cls: 'C2', key: 'gate:plain', at: '2026-12-29T08:00:01.000Z' }));
		assert.equal(plain1.ok, true);
		assert.equal(plain2.ok, true);
		assert.equal(plain1.wake, true);
		assert.equal(plain2.wake, true);
	});

	withTempDir((dir) => {
		// With cooldownMs, C2/ask/gate bursts within 5000ms coalesce cleanly.
		const t0 = '2026-12-29T08:00:00.000Z';
		const t1 = '2026-12-29T08:00:01.500Z';
		const t2 = '2026-12-29T08:00:03.000Z';
		const t3 = '2026-12-29T08:00:06.000Z';

		const e1 = busEmit(dir, baseEvent({ id: 'c2-1', cls: 'C2', key: 'gate:sec', at: t0 }), { cooldownMs: 5000 });
		assert.equal(e1.ok, true);
		assert.equal(e1.suppressed, false);
		assert.equal(e1.wake, true);
		assert.equal(e1.notice.cooldown.active, false);
		assert.equal(e1.notice.cooldown.groupKey, 'C2:lead:gate:sec');

		const e2 = busEmit(dir, baseEvent({ id: 'c2-2', cls: 'C2', key: 'gate:sec', at: t1 }), { cooldownMs: 5000 });
		assert.equal(e2.ok, true);
		assert.equal(e2.suppressed, true);
		assert.equal(e2.wake, false);
		assert.equal(e2.notice, null);
		assert.equal(e2.cooldown.active, true);
		assert.equal(e2.cooldown.suppressedCount, 1);
		assert.equal(e2.cooldown.retryAfterMs, 3500);

		const e3 = busEmit(dir, baseEvent({ id: 'c2-3', cls: 'C2', key: 'gate:sec', at: t2 }), { cooldownMs: 5000 });
		assert.equal(e3.ok, true);
		assert.equal(e3.suppressed, true);
		assert.equal(e3.cooldown.suppressedCount, 2);

		// Past cooldown window: wakes again and reports prior suppressedCount = 2.
		const e4 = busEmit(dir, baseEvent({ id: 'c2-4', cls: 'C2', key: 'gate:sec', at: t3 }), { cooldownMs: 5000 });
		assert.equal(e4.ok, true);
		assert.equal(e4.suppressed, false);
		assert.equal(e4.wake, true);
		assert.equal(e4.cooldown.suppressedCount, 2);

		// Ask events on C1 also coalesce under custom groupKey.
		const a1 = busEmit(dir, baseEvent({ id: 'ask-1', cls: 'C1', key: 'ask:owner', at: t0 }), { cooldownMs: 5000, groupKey: 'ask-group' });
		const a2 = busEmit(dir, baseEvent({ id: 'ask-2', cls: 'C1', key: 'ask:owner', at: t1 }), { cooldownMs: 5000, groupKey: 'ask-group' });
		assert.equal(a1.suppressed, false);
		assert.equal(a2.suppressed, true);

		// Only non-suppressed events persisted (c2-1, c2-4, ask-1).
		const inbox = busInbox(dir, { to: 'lead' });
		assert.deepEqual(inbox.events.map((e) => e.id), ['c2-1', 'c2-4', 'ask-1']);

		// Invalid cooldown options fail closed.
		assert.equal(busEmit(dir, baseEvent(), { cooldownMs: -5 }).ok, false);
		assert.equal(busEmit(dir, baseEvent(), { cooldownMs: 5000, groupKey: 'bad key!' }).ok, false);
	});

	// In-memory router for SSE/board bursts.
	const router = createCooldownRouter({ cooldownMs: 5000 });
	const r1 = router.route({ id: 'g1', kind: 'gate', stream: 'alerts', at: '2026-12-29T08:00:00.000Z' });
	const r2 = router.route({ id: 'g2', kind: 'gate', stream: 'alerts', at: '2026-12-29T08:00:02.000Z' });
	const r3 = router.route({ id: 'g3', kind: 'gate', stream: 'alerts', at: '2026-12-29T08:00:05.000Z' });
	const r4 = router.route({ id: 'b1', kind: 'build-stage', stream: 'build', at: '2026-12-29T08:00:01.000Z' });
	assert.equal(r1.emit, true);
	assert.equal(r2.emit, false);
	assert.equal(r2.suppressed, true);
	assert.equal(r2.retryAfterMs, 3000);
	assert.equal(r3.emit, true);
	assert.equal(r3.suppressedCount, 1);
	assert.equal(r4.emit, true);
	assert.equal(router.getStats().totalSuppressed, 1);
});

// why: catches fail-open bus reads or writes when cooldown-state.json is a non-plain file or symlink
test('pathFault fails closed on non-plain files and symlinks (including cooldown-state.json)', () => {
	// Cross-platform non-plain file fault: planting a directory where a bus file belongs.
	withTempDir((dir) => {
		fs.mkdirSync(path.join(dir, 'cooldown-state.json'));
		const emitRes = busEmit(dir, baseEvent({ cls: 'C2', key: 'gate:sec' }), { cooldownMs: 5000 });
		assert.equal(emitRes.ok, false);
		assert.match(emitRes.errors[0], /cooldown-state\.json/);
		assert.equal(busPeek(dir).ok, false);
		assert.equal(busInbox(dir).ok, false);
	});

	// Symlink fault check when OS grants symlink privilege.
	withTempDir((dir) => {
		withTempDir((outsideDir) => {
			const outside = path.join(outsideDir, 'outside.json');
			fs.writeFileSync(outside, '{}');
			let linked = false;
			try {
				fs.symlinkSync(outside, path.join(dir, 'cooldown-state.json'));
				linked = true;
			} catch { /* OS without symlink privilege */ }
			if (linked) {
				const emitRes = busEmit(dir, baseEvent({ cls: 'C2', key: 'gate:sec' }), { cooldownMs: 5000 });
				assert.equal(emitRes.ok, false);
				assert.equal(fs.readFileSync(outside, 'utf8'), '{}');
				assert.equal(busInbox(dir).ok, false);
				assert.equal(busPeek(dir).ok, false);
			}
		});
	});
});
