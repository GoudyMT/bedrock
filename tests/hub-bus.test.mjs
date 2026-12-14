// Speed and Flow U3 (#54): Kit-side durable notification bus (zero-dep, pure ASCII).
//
// Contract pinned here (user/kit-tools/hub-bus.mjs):
//   EVENT_MAX_BYTES = 400
//   INDEX_MAX_BYTES = 800
//   C1_PTR_MAX_BYTES = 120
//   BUS_CLASSES = Object.freeze(['C0', 'C1', 'C2'])
//   validateBusEvent(row) -> { ok, errors }
//     Requires plain object { id, cls, at, from, to, key, msg }:
//     - cls in ['C0', 'C1', 'C2'], at finite ISO timestamp, non-empty strings for id/from/to/key/msg
//     - serialized JSON <= 400 B, pure printable ASCII (no newlines/control/non-ASCII)
//     - C1 msg/pointer <= 120 B
//   busEmit(dir, event, opts?) -> { ok, event?, index?, notice?, errors? }
//     - Acquires mkdirSync lock at path.join(dir, '.lock') and releases in finally
//     - Denies unlocked writes (opts.unlocked === true or held lock past lockTimeoutMs)
//     - Denies symlink targets for dir, events.jsonl, or status-index.json
//     - Appends validated JSON line to events.jsonl (<= 400 B)
//     - Atomically writes status-index.json via temp file + renameSync (<= 800 B, tail-3)
//     - C0: silent (notice: null, wake: false)
//     - C1: coalesced pointer (notice: { wake: true, coalesced: true, urgent: false, pointer <= 120 B })
//     - C2: urgent (notice: { wake: true, coalesced: false, urgent: true, pointer <= 120 B })
//   busPeek(dir) -> { ok, index, tail, count, errors? }
//   busInbox(dir, { to?, cls?, includeC0? }?) -> { ok, events, coalesced, errors? }
import { test } from './harness.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import kitTemp from '../project/.claude/kit-temp.cjs';

kitTemp.sessionRoot();
const SRC = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const BUS = path.join(SRC, 'user', 'kit-tools', 'hub-bus.mjs');
const load = async () => {
	assert.ok(fs.existsSync(BUS), 'user/kit-tools/hub-bus.mjs is missing');
	return import(pathToFileURL(BUS).href);
};

// why: catches hub-bus gaining third-party dependencies or non-ASCII characters
test('hub-bus is zero-dep (node built-ins only) and pure ASCII', async () => {
	await load();
	const src = fs.readFileSync(BUS, 'utf8');
	const specs = [...src.matchAll(/(?:\bfrom\s+|\bimport\s*\(\s*|\brequire\s*\(\s*|^\s*import\s+)['"]([^'"]+)['"]/gm)].map((m) => m[1]);
	assert.deepEqual(specs.filter((s) => !s.startsWith('node:')), [], 'a non built-in import');
	assert.ok([...src].every((c) => c.charCodeAt(0) < 128), 'the module is pure ASCII');
});

// why: catches hub-bus accepting >400 B rows, non-ASCII text, bad timestamps, invalid classes, or >120 B C1 pointers
test('validateBusEvent enforces <=400 B pure ASCII schema {id, cls, at, from, to, key, msg} and <=120 B C1 pointer', async () => {
	const mod = await load();
	assert.equal(mod.EVENT_MAX_BYTES, 400);
	assert.equal(mod.INDEX_MAX_BYTES, 800);
	assert.equal(mod.C1_PTR_MAX_BYTES, 120);
	assert.deepEqual([...mod.BUS_CLASSES], ['C0', 'C1', 'C2']);
	assert.equal(typeof mod.validateBusEvent, 'function');

	const base = {
		id: 'ev-1',
		cls: 'C1',
		at: '2026-12-14T04:00:00.000Z',
		from: 'worker-a',
		to: 'lead',
		key: 'unit-u3',
		msg: 'u3 red tests ready',
	};
	assert.equal(mod.validateBusEvent(base).ok, true, 'valid C1 event passes');
	assert.equal(mod.validateBusEvent({ ...base, cls: 'C0' }).ok, true, 'valid C0 event passes');
	assert.equal(mod.validateBusEvent({ ...base, cls: 'C2' }).ok, true, 'valid C2 event passes');

	const over400 = mod.validateBusEvent({ ...base, cls: 'C0', msg: 'x'.repeat(350) });
	assert.equal(over400.ok, false, 'event > 400 B must be denied');

	const overC1 = mod.validateBusEvent({ ...base, cls: 'C1', msg: 'm'.repeat(121) });
	assert.equal(overC1.ok, false, 'C1 pointer > 120 B must be denied');

	const nonAscii = mod.validateBusEvent({ ...base, msg: `bad ${String.fromCharCode(0x2014)} dash` });
	assert.equal(nonAscii.ok, false, 'non-ASCII event must be denied');

	const withNewline = mod.validateBusEvent({ ...base, msg: 'line1\nline2' });
	assert.equal(withNewline.ok, false, 'newline in event field must be denied');

	const badCls = mod.validateBusEvent({ ...base, cls: 'C9' });
	assert.equal(badCls.ok, false, 'unknown class must be denied');

	const badAt = mod.validateBusEvent({ ...base, at: 'not-a-date' });
	assert.equal(badAt.ok, false, 'non-finite timestamp must be denied');

	const missingKey = { ...base };
	delete missingKey.key;
	assert.equal(mod.validateBusEvent(missingKey).ok, false, 'missing required field must be denied');
});

// why: catches broken mkdirSync locking, status-index >800 B / non-tail-3, or wrong C0/C1/C2 wake and coalescing rules
test('busEmit uses mkdirSync lock + atomic status-index (<=800 B tail-3) and enforces C0 silent / C1 coalesced <=120 B / C2 urgent', async () => {
	const mod = await load();
	assert.equal(typeof mod.busEmit, 'function');
	assert.equal(typeof mod.busPeek, 'function');
	assert.equal(typeof mod.busInbox, 'function');

	const dir = kitTemp.makeTemp('hub-bus-');
	const ev = (i, cls, key, msg) => ({
		id: `ev-${i}`,
		cls,
		at: `2026-12-14T04:00:0${i}.000Z`,
		from: 'worker-1',
		to: 'lead',
		key,
		msg,
	});

	const r0 = mod.busEmit(dir, ev(1, 'C0', 'hb', 'heartbeat ok'));
	assert.equal(r0.ok, true, JSON.stringify(r0));
	assert.equal(r0.notice, null, 'C0 must be silent (notice: null)');

	const r1 = mod.busEmit(dir, ev(2, 'C1', 'build-u3', 'step 1 done'));
	assert.equal(r1.ok, true, JSON.stringify(r1));
	assert.equal(r1.notice?.wake, true, 'C1 wakes via coalesced pointer');
	assert.equal(r1.notice?.coalesced, true, 'C1 is coalesced');
	assert.equal(r1.notice?.urgent, false, 'C1 is not urgent');
	assert.ok(Buffer.byteLength(r1.notice.pointer) <= 120, 'C1 pointer <= 120 B');
	assert.match(r1.notice.pointer, /^[\x20-\x7e]+$/, 'C1 pointer is pure ASCII');

	const r1b = mod.busEmit(dir, ev(3, 'C1', 'build-u3', 'step 2 done'));
	assert.equal(r1b.ok, true, JSON.stringify(r1b));

	const r2 = mod.busEmit(dir, ev(4, 'C2', 'gate-hold', 'security hold triggered'));
	assert.equal(r2.ok, true, JSON.stringify(r2));
	assert.equal(r2.notice?.wake, true, 'C2 wakes urgently');
	assert.equal(r2.notice?.urgent, true, 'C2 is urgent');
	assert.equal(r2.notice?.coalesced, false, 'C2 is never coalesced');

	const r3 = mod.busEmit(dir, ev(5, 'C0', 'hb', 'heartbeat 2'));
	assert.equal(r3.ok, true, JSON.stringify(r3));

	// Lock directory must be released after emit.
	assert.equal(fs.existsSync(path.join(dir, '.lock')), false, '.lock directory released after emit');

	// status-index.json must be <= 800 B, pure ASCII, and hold tail-3 only.
	const idxPath = path.join(dir, 'status-index.json');
	const rawIdx = fs.readFileSync(idxPath, 'utf8');
	assert.ok(Buffer.byteLength(rawIdx) <= 800, `status-index.json must be <= 800 B, got ${Buffer.byteLength(rawIdx)}`);
	assert.ok([...rawIdx].every((c) => c.charCodeAt(0) < 128), 'status-index.json is pure ASCII');

	const peek = mod.busPeek(dir);
	assert.equal(peek.ok, true, JSON.stringify(peek));
	assert.equal(peek.tail.length, 3, 'status-index.json keeps tail-3');
	assert.deepEqual(peek.tail.map((e) => e.id), ['ev-3', 'ev-4', 'ev-5']);

	// busInbox omits C0 by default, coalesces C1 by key (keeping ev-3 over ev-2), and preserves C2 urgent.
	const inbox = mod.busInbox(dir, { to: 'lead' });
	assert.equal(inbox.ok, true, JSON.stringify(inbox));
	const ids = inbox.events.map((e) => e.id);
	assert.equal(ids.includes('ev-1'), false, 'C0 silent event omitted from default inbox');
	assert.equal(ids.includes('ev-2'), false, 'older coalesced C1 event collapsed by key');
	assert.equal(ids.includes('ev-3'), true, 'latest coalesced C1 event kept');
	assert.equal(ids.includes('ev-4'), true, 'C2 urgent event preserved');
});

// why: catches unlocked writes, held-lock clobbers, oversize/non-ASCII writes, or symlink target writes succeeding
test('busEmit denies unlocked writes, held locks, >400 B / non-ASCII rows, and symlink targets', async () => {
	const mod = await load();
	const dir = kitTemp.makeTemp('hub-bus-deny-');
	const valid = {
		id: 'ev-ok',
		cls: 'C1',
		at: '2026-12-14T04:01:00.000Z',
		from: 'w',
		to: 'lead',
		key: 'k1',
		msg: 'hello',
	};

	const unlocked = mod.busEmit(dir, valid, { unlocked: true });
	assert.equal(unlocked.ok, false, 'explicit unlocked write must be denied');
	assert.equal(fs.existsSync(path.join(dir, 'events.jsonl')), false, 'denied unlocked write creates no events.jsonl');

	// Simulate held lock via mkdirSync('.lock').
	fs.mkdirSync(path.join(dir, '.lock'));
	const contended = mod.busEmit(dir, valid, { lockTimeoutMs: 25 });
	assert.equal(contended.ok, false, 'write while .lock is held must fail closed');
	fs.rmdirSync(path.join(dir, '.lock'));

	// Oversize / non-ASCII must not write to disk.
	assert.equal(mod.busEmit(dir, { ...valid, cls: 'C0', msg: 'a'.repeat(380) }).ok, false);
	assert.equal(mod.busEmit(dir, { ...valid, msg: `x${String.fromCharCode(0xe9)}` }).ok, false);
	assert.equal(fs.existsSync(path.join(dir, 'events.jsonl')), false, 'invalid rows never create events.jsonl');

	// Symlink target check (if OS permits symlink creation).
	const symDir = kitTemp.makeTemp('hub-bus-sym-');
	const outside = path.join(kitTemp.makeTemp('hub-bus-out-'), 'target.jsonl');
	fs.writeFileSync(outside, '');
	let linked = false;
	try {
		fs.symlinkSync(outside, path.join(symDir, 'events.jsonl'));
		linked = true;
	} catch { /* Windows without symlink privilege */ }
	if (linked) {
		const symRes = mod.busEmit(symDir, valid);
		assert.equal(symRes.ok, false, 'symlink events.jsonl target must be denied');
		assert.equal(fs.readFileSync(outside, 'utf8'), '', 'symlink target must remain untouched');
		assert.equal(mod.busInbox(symDir).ok, false, 'busInbox must deny symlink events.jsonl');
	}
});
