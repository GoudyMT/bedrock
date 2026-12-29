// Unit U1 (#207-P1): SSE stream registry and router tests (static ES imports only, pure ASCII).
import { test } from './harness.mjs';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
	SSE_MAX_CLIENTS,
	SSE_PING_MS,
	SSE_DRAIN_TIMEOUT_MS,
	SSE_SCHEMA_VERSION,
	stampEvent,
	formatSseFrame,
	createStreamRegistry,
} from '../user/kit-tools/stream-registry.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const MOD_PATH = path.resolve(HERE, '..', 'user', 'kit-tools', 'stream-registry.mjs');

function makeMockRes({ stall = false, useNeedDrainProp = false, throwOnWrite = false } = {}) {
	const res = new EventEmitter();
	res.statusCode = null;
	res.headers = null;
	res.headersSent = false;
	res.writableEnded = false;
	res.destroyed = false;
	res.writableNeedDrain = false;
	res.chunks = [];
	res.endedBody = '';
	res.flushed = false;
	res.stall = stall;
	res.writeHead = (status, headers) => {
		res.statusCode = status;
		res.headers = { ...headers };
		res.headersSent = true;
	};
	res.flushHeaders = () => {
		res.flushed = true;
	};
	res.write = (chunk) => {
		if (throwOnWrite) throw new Error('simulated write failure');
		res.chunks.push(String(chunk));
		if (res.stall) {
			if (useNeedDrainProp) {
				res.writableNeedDrain = true;
				return true;
			}
			return false;
		}
		return true;
	};
	res.end = (body) => {
		if (body !== undefined) res.endedBody += String(body);
		res.writableEnded = true;
	};
	res.destroy = () => {
		res.destroyed = true;
		res.writableEnded = true;
		res.emit('close');
	};
	return res;
}

const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// why: guard proof: stream-registry.mjs stays zero-dep, static-import only, pure ASCII, and pins SSE constants
test('stream-registry is zero-dep, static-import only, and pure ASCII', () => {
	const src = fs.readFileSync(MOD_PATH, 'utf8');
	assert.ok([...src].every((c) => c.charCodeAt(0) < 128), 'module must be pure ASCII');
	const fromSpecs = [...src.matchAll(/^\s*import\b[^'"]*['"]([^'"]+)['"]/gm)].map((m) => m[1]);
	assert.deepEqual(fromSpecs.filter((s) => !s.startsWith('node:')), [], 'no external imports');
	assert.equal(SSE_MAX_CLIENTS, 8);
	assert.equal(SSE_PING_MS, 15000);
	assert.equal(SSE_DRAIN_TIMEOUT_MS, 5000);
	assert.equal(SSE_SCHEMA_VERSION, 1);
});

// why: catches missing 8-client SSE cap enforcement, 503 rejection, or listener leaks on rejected clients
test('enforces <= 8 concurrent SSE clients and rejects 9th with 503 SSE_MAX_CLIENTS', () => {
	const reg = createStreamRegistry({
		pingMs: 0,
		defaultHeaders: { 'Content-Security-Policy': "default-src 'none'" },
	});
	const responses = [];
	try {
		for (let i = 1; i <= 8; i++) {
			const res = makeMockRes();
			const added = reg.addClient(res, { id: `c-${i}` });
			assert.equal(added.ok, true);
			assert.equal(added.status, 200);
			assert.equal(added.clientId, `c-${i}`);
			assert.equal(res.statusCode, 200);
			assert.equal(res.headers['Content-Type'], 'text/event-stream; charset=utf-8');
			assert.equal(res.headers['Cache-Control'], 'no-store');
			assert.equal(res.headers['Connection'], 'keep-alive');
			assert.equal(res.headers['Content-Security-Policy'], "default-src 'none'");
			responses.push(res);
		}
		assert.equal(reg.getStats().activeClients, 8);

		const ninth = makeMockRes();
		const denied = reg.addClient(ninth, { id: 'c-9' });
		assert.equal(denied.ok, false);
		assert.equal(denied.status, 503);
		assert.equal(denied.reason, 'SSE_MAX_CLIENTS');
		assert.equal(denied.clientId, null);
		assert.equal(ninth.statusCode, 503);
		assert.equal(ninth.writableEnded, true);
		assert.equal(JSON.parse(ninth.endedBody).error, 'SSE_MAX_CLIENTS');
		assert.equal(ninth.listenerCount('close'), 0, 'rejected client leaks 0 close listeners');
		assert.equal(ninth.listenerCount('error'), 0, 'rejected client leaks 0 error listeners');
		assert.equal(ninth.listenerCount('drain'), 0, 'rejected client leaks 0 drain listeners');
		assert.equal(reg.getStats().activeClients, 8);

		// Disconnecting one client frees a slot immediately.
		responses[0].emit('close');
		assert.equal(reg.getStats().activeClients, 7);
		assert.equal(responses[0].listenerCount('close'), 0);

		const replacement = makeMockRes();
		const accepted = reg.register(replacement, { id: 'c-9b' });
		assert.equal(accepted.ok, true);
		assert.equal(accepted.status, 200);
		assert.equal(reg.getStats().activeClients, 8);
	} finally {
		reg.close();
	}
});

// why: catches missing :ping keepalive frames or leaked ping timers after close()
test('sends periodic :ping keepalive frames at configured pingMs and stops cleanly', async () => {
	const reg = createStreamRegistry({ pingMs: 25 });
	const res = makeMockRes();
	try {
		const added = reg.addClient(res, { id: 'ping-1' });
		assert.equal(added.ok, true);
		await wait(80);
		const pings = res.chunks.filter((c) => c === ':ping\n\n');
		assert.ok(pings.length >= 2, `expected >= 2 :ping keepalives, got ${pings.length}`);
	} finally {
		reg.close();
	}
	const afterCloseCount = res.chunks.length;
	await wait(60);
	assert.equal(res.chunks.length, afterCloseCount, 'no pings written after close()');
});

// why: catches stalled SSE clients not evicted after drainTimeoutMs or blocking healthy broadcasts
test('stalled client drops after drainTimeoutMs while 7 healthy clients receive latest event', async () => {
	const drops = [];
	const reg = createStreamRegistry({
		maxClients: 8,
		pingMs: 0,
		drainTimeoutMs: 45,
		onDrop: (clientId, reason) => drops.push({ clientId, reason }),
	});

	const stalledRes = makeMockRes({ stall: true });
	const healthy = [];
	try {
		assert.equal(reg.addClient(stalledRes, { id: 'stalled-1' }).ok, true);
		for (let i = 1; i <= 7; i++) {
			const r = makeMockRes();
			assert.equal(reg.addClient(r, { id: `healthy-${i}` }).ok, true);
			healthy.push(r);
		}
		assert.equal(reg.getStats().activeClients, 8);

		const b1 = reg.broadcast({ id: 'ev-1', kind: 'build-stage', stage: 'S1' });
		assert.equal(b1.sent, 8);
		assert.equal(b1.stalled, 1);
		assert.equal(b1.schemaVersion, 1);

		// Second broadcast while still stalled must not stack/reset drain timer.
		await wait(15);
		const b2 = reg.broadcast({ id: 'ev-2', kind: 'build-stage', stage: 'S2' });
		assert.equal(b2.sent, 8);
		assert.equal(b2.stalled, 1);

		// Wait past drainTimeoutMs for stalled-1 to be evicted.
		await wait(60);

		const stats = reg.getStats();
		assert.equal(stats.activeClients, 7);
		assert.deepEqual(stats.droppedStalledIds, ['stalled-1']);
		assert.equal(stats.totalDropped, 1);
		assert.equal(stats.schemaVersion, 1);
		assert.equal(stalledRes.destroyed, true);
		assert.deepEqual(drops, [{ clientId: 'stalled-1', reason: 'drain_timeout' }]);

		// Broadcast latest event: all 7 healthy clients receive it; stalled-1 does not.
		const stalledChunksBefore = stalledRes.chunks.length;
		const b3 = reg.broadcast({ id: 'ev-3', kind: 'build-stage', stage: 'S3-latest' });
		assert.equal(b3.sent, 7);
		assert.equal(b3.stalled, 0);
		assert.equal(stalledRes.chunks.length, stalledChunksBefore);

		for (const r of healthy) {
			assert.equal(r.chunks.length, 3);
			assert.ok(r.chunks[2].includes('"stage":"S3-latest"'));
			assert.ok(r.chunks[2].includes('"schemaVersion":1'));
		}
	} finally {
		reg.close();
	}
});

// why: catches premature eviction of a recovering SSE client that emits drain before drainTimeoutMs
test('client that emits drain before drainTimeoutMs stays connected (including writableNeedDrain)', async () => {
	const drops = [];
	const reg = createStreamRegistry({
		pingMs: 0,
		drainTimeoutMs: 60,
		onDrop: (clientId, reason) => drops.push({ clientId, reason }),
	});
	const res = makeMockRes({ stall: true, useNeedDrainProp: true });
	try {
		assert.equal(reg.addClient(res, { id: 'recover-1' }).ok, true);
		reg.broadcast({ id: 'e1', kind: 'ask', msg: 'hello' });
		await wait(15);
		res.stall = false;
		res.writableNeedDrain = false;
		res.emit('drain');
		await wait(70);
		assert.equal(reg.hasClient('recover-1'), true);
		assert.deepEqual(reg.getStats().droppedStalledIds, []);
		assert.deepEqual(drops, []);

		const b2 = reg.broadcast({ id: 'e2', kind: 'ask', msg: 'still-alive' });
		assert.equal(b2.sent, 1);
		assert.ok(res.chunks[1].includes('"msg":"still-alive"'));
	} finally {
		reg.close();
	}
});

// why: catches missing schemaVersion stamp, broken stream filtering, or unsanitized CRLF in SSE frames
test('stamps schemaVersion: 1, filters by stream slug, and sanitizes SSE frames', () => {
	const stamped = stampEvent({ kind: 'gate', msg: 'ok' });
	assert.equal(stamped.schemaVersion, 1);
	const frame = formatSseFrame({ id: 'x\n1', kind: 'gate\r\ncheck', msg: 'safe' });
	assert.ok(frame.startsWith('id: x 1\nevent: gate check\ndata: '));
	assert.ok(frame.endsWith('\n\n'));
	const dataLine = frame.split('\n').find((l) => l.startsWith('data: '));
	assert.equal(JSON.parse(dataLine.slice(6)).schemaVersion, 1);

	const reg = createStreamRegistry({ pingMs: 0 });
	const allRes = makeMockRes();
	const scoreRes = makeMockRes();
	const multiRes = makeMockRes();
	try {
		reg.addClient(allRes, { id: 'all', stream: 'all' });
		reg.addClient(scoreRes, { id: 'score', stream: 'scorecard' });
		reg.addClient(multiRes, { id: 'multi', stream: ['scorecard', 'alerts'] });

		const r1 = reg.broadcast({ id: 'm1', kind: 'stage-grade', stream: 'scorecard' });
		assert.equal(r1.sent, 3);
		assert.equal(r1.skipped, 0);

		const r2 = reg.broadcast({ id: 'm2', kind: 'gate', stream: 'alerts' });
		assert.equal(r2.sent, 2);
		assert.equal(r2.skipped, 1);

		const r3 = reg.broadcast({ id: 'm3', kind: 'build-stage', stream: 'build' });
		assert.equal(r3.sent, 1);
		assert.equal(r3.skipped, 2);

		assert.equal(allRes.chunks.length, 3);
		assert.equal(scoreRes.chunks.length, 1);
		assert.equal(multiRes.chunks.length, 2);
	} finally {
		reg.close();
	}
});

// why: catches leaked sockets, listeners, or timers after close() or post-close client acceptance
test('close() ends all clients, clears all listeners and timers, and refuses new clients', () => {
	const reg = createStreamRegistry({ pingMs: 30, drainTimeoutMs: 5000 });
	const r1 = makeMockRes({ stall: true });
	const r2 = makeMockRes();
	reg.addClient(r1, { id: 'a' });
	reg.addClient(r2, { id: 'b' });
	reg.broadcast({ id: 'ev', kind: 'build-stage' }); // arms drain timer on r1

	const closed = reg.close();
	assert.equal(closed.ok, true);
	assert.equal(closed.closed, true);
	assert.equal(reg.getStats().activeClients, 0);
	assert.equal(reg.getStats().closed, true);
	assert.equal(r1.destroyed || r1.writableEnded, true);
	assert.equal(r2.writableEnded, true);
	assert.equal(r1.listenerCount('close'), 0);
	assert.equal(r1.listenerCount('error'), 0);
	assert.equal(r1.listenerCount('drain'), 0);
	assert.equal(r2.listenerCount('close'), 0);

	const late = makeMockRes();
	const denied = reg.addClient(late, { id: 'c' });
	assert.equal(denied.ok, false);
	assert.equal(denied.status, 503);
	assert.equal(denied.reason, 'REGISTRY_CLOSED');
});

// why: catches client-ID collisions overwriting live sockets or bypassing the maxClients cap
test('client-ID collisions never overwrite existing sockets or bypass maxClients cap', () => {
	const reg = createStreamRegistry({ maxClients: 50, pingMs: 0 });
	try {
		assert.equal(reg.getStats().maxClients, SSE_MAX_CLIENTS);
		const r1 = makeMockRes();
		const r2 = makeMockRes();
		const r3 = makeMockRes();
		const a1 = reg.addClient(r1, { id: 'q' });
		const a2 = reg.addClient(r2, { id: 'q-3' });
		const a3 = reg.addClient(r3, { id: 'q' });
		assert.equal(a1.ok, true);
		assert.equal(a2.ok, true);
		assert.equal(a3.ok, true);
		assert.equal(new Set([a1.clientId, a2.clientId, a3.clientId]).size, 3);
		assert.equal(reg.getStats().activeClients, 3);
		r2.emit('close');
		assert.equal(reg.getStats().activeClients, 2);
		assert.equal(reg.hasClient(a3.clientId), true);
	} finally {
		reg.close();
	}
});
