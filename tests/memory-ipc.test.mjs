// U2 (V275-MEM20-FAST): Cross-platform IPC transport tests (constants, path guards,
// action batcher, live local pipe/socket round-trip, 3-strike fail-open breaker,
// oversize-line rejection, and clean shutdown).
import { test } from './harness.mjs';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import kitTemp from '../user/kit-tools/kit-temp.cjs';
import * as ipc from '../user/kit-tools/memory-ipc.mjs';

function uniqueNs(tag) {
	return `v275-ipc-${tag}-${process.pid}-${crypto.randomBytes(4).toString('hex')}`;
}

function makeSafeTempDir(prefix = 'ipc-') {
	if (process.platform === 'win32') return kitTemp.makeTemp(prefix);
	const candidates = [];
	const addCandidate = (dir, { requireExists = false } = {}) => {
		const clean = typeof dir === 'string' ? dir.trim() : '';
		if (!clean || ipc.isForbiddenPosixTempPath(clean)) return;
		if (requireExists && !fs.existsSync(clean)) return;
		if (!candidates.includes(clean)) candidates.push(clean);
	};
	addCandidate(process.env.XDG_RUNTIME_DIR, { requireExists: true });
	try {
		addCandidate(os.userInfo().homedir);
	} catch {}
	try {
		addCandidate(os.homedir());
	} catch {}
	addCandidate(process.cwd());

	const leaf = `${prefix}${process.pid}-${crypto.randomBytes(3).toString('hex')}`;
	let lastErr = null;
	for (const candidate of candidates) {
		try {
			const base = path.join(candidate, '.mk-t');
			fs.mkdirSync(base, { recursive: true, mode: 0o700 });
			const dir = path.join(base, leaf);
			fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
			if (ipc.isForbiddenPosixTempPath(fs.realpathSync(dir))) {
				fs.rmSync(dir, { recursive: true, force: true });
				continue;
			}
			return dir;
		} catch (err) {
			lastErr = err;
		}
	}
	throw lastErr || new Error('IPC_SAFE_TEMP_DIR_UNAVAILABLE');
}

function sendRawLine(endpoint, payload, { waitForClose = false } = {}) {
	return new Promise((resolve, reject) => {
		const sock = net.createConnection(endpoint);
		let data = '';
		let settled = false;
		const done = (err, res) => {
			if (settled) return;
			settled = true;
			clearTimeout(timer);
			try { sock.destroy(); } catch {}
			if (err) reject(err);
			else resolve(res);
		};
		const timer = setTimeout(() => done(new Error('RAW_IPC_TIMEOUT')), 3000);
		if (typeof timer.unref === 'function') timer.unref();

		sock.on('error', (err) => {
			if (waitForClose && data.includes('\n')) {
				done(null, { raw: data, closed: true });
			} else {
				done(err);
			}
		});
		sock.on('connect', () => {
			sock.write(payload);
		});
		sock.on('data', (chunk) => {
			data += chunk.toString('utf8');
			if (!waitForClose && data.includes('\n')) {
				done(null, { raw: data, closed: false });
			}
		});
		sock.on('close', () => {
			done(null, { raw: data, closed: true });
		});
	});
}

// why: guards rule:security-standards - locks exported IPC transport constants against accidental drift from brief contract
test('U2 memory-ipc exports exact transport constants', () => {
	assert.equal(ipc.DEFAULT_IPC_BACKLOG, 2048);
	assert.equal(ipc.MACOS_SUN_PATH_MAX_BYTES, 104);
	assert.equal(ipc.DEFAULT_MAX_LINE_BYTES, 262_144);
	assert.equal(ipc.DEFAULT_MAX_STRIKES, 3);
	assert.equal(ipc.DEFAULT_IDLE_TIMEOUT_MS, 300_000);
	assert.equal(ipc.DEFAULT_REQUEST_TIMEOUT_MS, 1500);
	assert.equal(ipc.IPC_ACTION_BUFFER_THRESHOLD, 16);
});

// why: catches regressions in world-writable temp path rejection and macOS 104-byte sun_path guard
test('U2 isForbiddenPosixTempPath and assertSafePosixSocketPath enforce POSIX socket security', () => {
	assert.equal(ipc.isForbiddenPosixTempPath('/tmp'), true);
	assert.equal(ipc.isForbiddenPosixTempPath('/tmp/mk.sock'), true);
	assert.equal(ipc.isForbiddenPosixTempPath('/var/tmp/mk.sock'), true);
	assert.equal(ipc.isForbiddenPosixTempPath('/private/tmp/mk.sock'), true);
	assert.equal(ipc.isForbiddenPosixTempPath('/private/var/tmp/mk.sock'), true);
	assert.equal(ipc.isForbiddenPosixTempPath('///TMP//nested/mk.sock'), true);
	assert.equal(ipc.isForbiddenPosixTempPath(''), false);
	assert.equal(ipc.isForbiddenPosixTempPath('/run/user/1000/method-kit/mk.sock'), false);
	assert.equal(ipc.isForbiddenPosixTempPath(['', 'home', 'dev', '.method-kit', 'run', 'mk.sock'].join('/')), false);

	assert.throws(() => ipc.assertSafePosixSocketPath(''), /IPC_INVALID_SOCKET_PATH/);
	assert.throws(() => ipc.assertSafePosixSocketPath('/tmp/bad.sock'), /IPC_FORBIDDEN_TMP_SOCKET/);
	assert.throws(() => ipc.assertSafePosixSocketPath('/var/tmp/bad.sock'), /IPC_FORBIDDEN_TMP_SOCKET/);
	assert.throws(() => ipc.assertSafePosixSocketPath('/private/tmp/bad.sock'), /IPC_FORBIDDEN_TMP_SOCKET/);

	const prefix = ['', 'Users', 'dev', '.method-kit', 'run', ''].join('/');
	const exact104 = prefix + 'a'.repeat(ipc.MACOS_SUN_PATH_MAX_BYTES - Buffer.byteLength(prefix, 'utf8'));
	const over104 = `${exact104}x`;
	assert.equal(Buffer.byteLength(exact104, 'utf8'), ipc.MACOS_SUN_PATH_MAX_BYTES);
	assert.equal(ipc.assertSafePosixSocketPath(exact104, { platform: 'darwin' }), exact104);
	assert.throws(
		() => ipc.assertSafePosixSocketPath(over104, { platform: 'darwin' }),
		/IPC_SUN_PATH_TOO_LONG/,
	);
	assert.equal(ipc.assertSafePosixSocketPath(over104, { platform: 'linux' }), over104);
});

// why: catches preparePosixSocketPath creating parent dir, refusing regular file unlink, and rejecting unsafe targets
test('U2 preparePosixSocketPath prepares directory, refuses regular file unlink, and rejects dir target', () => {
	const tmpDir = makeSafeTempDir();
	try {
		const sockDir = path.join(tmpDir, 'nested-run');
		const sockPath = path.join(sockDir, 'mk-test.sock');
		const prepared = ipc.preparePosixSocketPath(sockPath, { platform: 'linux' });
		assert.equal(prepared.dir, sockDir);
		assert.equal(prepared.socketPath, sockPath);
		assert.equal(fs.existsSync(sockDir), true);

		fs.writeFileSync(sockPath, 'regular-file', 'utf8');
		assert.equal(fs.existsSync(sockPath), true);
		assert.throws(
			() => ipc.preparePosixSocketPath(sockPath, { platform: 'linux' }),
			/IPC_SOCKET_PATH_NOT_SOCKET/,
		);
		assert.equal(fs.existsSync(sockPath), true);

		const dirAsSock = path.join(sockDir, 'already-a-dir');
		fs.mkdirSync(dirAsSock);
		assert.throws(
			() => ipc.preparePosixSocketPath(dirAsSock, { platform: 'linux' }),
			/IPC_SOCKET_PATH_IS_DIR/,
		);
		assert.throws(
			() => ipc.preparePosixSocketPath('/tmp/forbidden.sock', { platform: 'linux' }),
			/IPC_FORBIDDEN_TMP_SOCKET/,
		);
	} finally {
		fs.rmSync(tmpDir, { recursive: true, force: true });
	}
});

// why: catches deterministic namespace hashing and cross-platform Windows pipe vs POSIX UDS endpoint resolution
test('U2 computeNamespaceHash and resolveIpcEndpoint map Windows named pipes and POSIX UDS', () => {
	const h1 = ipc.computeNamespaceHash('alpha');
	const h2 = ipc.computeNamespaceHash('alpha');
	const h3 = ipc.computeNamespaceHash('beta');
	assert.match(h1, /^[0-9a-f]{12}$/);
	assert.equal(h1, h2);
	assert.notEqual(h1, h3);
	assert.equal(ipc.computeNamespaceHash(), ipc.computeNamespaceHash('default'));

	const win = ipc.resolveIpcEndpoint({ namespace: 'alpha', platform: 'win32' });
	assert.equal(win.platform, 'win32');
	assert.equal(win.kind, 'named-pipe');
	assert.equal(win.endpoint, `\\\\.\\pipe\\mk-mem-${h1}`);
	assert.equal(win.dir, null);
	assert.equal(win.hash, h1);

	const linuxXdg = ipc.resolveIpcEndpoint({
		namespace: 'alpha',
		platform: 'linux',
		env: { XDG_RUNTIME_DIR: '/run/user/1000' },
		homeDir: ['', 'home', 'dev'].join('/'),
	});
	assert.equal(linuxXdg.kind, 'unix-socket');
	assert.equal(linuxXdg.dir, '/run/user/1000/method-kit');
	assert.equal(linuxXdg.endpoint, `/run/user/1000/method-kit/mk-${h1.slice(0, 8)}.sock`);

	const darwinHome = ipc.resolveIpcEndpoint({
		namespace: 'alpha',
		platform: 'darwin',
		env: {},
		homeDir: ['', 'Users', 'dev'].join('/'),
	});
	assert.equal(darwinHome.kind, 'unix-socket');
	assert.equal(darwinHome.dir, ['', 'Users', 'dev', '.method-kit', 'run'].join('/'));
	assert.equal(darwinHome.endpoint, ['', 'Users', 'dev', '.method-kit', 'run', `mk-${h1.slice(0, 8)}.sock`].join('/'));

	assert.throws(
		() => ipc.resolveIpcEndpoint({ namespace: 'alpha', platform: 'linux', runtimeDir: '/tmp/unsafe' }),
		/IPC_FORBIDDEN_TMP_SOCKET/,
	);
});

// why: catches 16+ agent action buffering threshold and batcher flush/fallback semantics
test('U2 shouldBufferActionsViaIpc and createActionBatcher enforce threshold, batching, and fallback', async () => {
	assert.equal(ipc.shouldBufferActionsViaIpc(0), false);
	assert.equal(ipc.shouldBufferActionsViaIpc(15), false);
	assert.equal(ipc.shouldBufferActionsViaIpc(Number.NaN), false);
	assert.equal(ipc.shouldBufferActionsViaIpc('bad'), false);
	assert.equal(ipc.shouldBufferActionsViaIpc(16), true);
	assert.equal(ipc.shouldBufferActionsViaIpc(24), true);

	const localWrites = [];
	const lowBatcher = ipc.createActionBatcher({
		activeAgentCount: 4,
		localFallbackWriter: async (batch) => localWrites.push(batch),
	});
	const lowRes = await lowBatcher.push({ id: 1 });
	assert.equal(lowRes.ok, true);
	assert.equal(lowRes.via, 'local');
	assert.equal(lowRes.count, 1);
	assert.equal(localWrites.length, 1);
	assert.equal(lowBatcher.getStats().usingIpc, false);

	const ipcPayloads = [];
	const fakeClient = {
		async request(op, payload) {
			ipcPayloads.push({ op, payload });
			return { ok: true, fallback: false, buffered: payload.events.length };
		},
	};
	const highBatcher = ipc.createActionBatcher({
		client: fakeClient,
		activeAgentCount: ipc.IPC_ACTION_BUFFER_THRESHOLD,
		maxBatchSize: 3,
		localFallbackWriter: async (batch) => localWrites.push(batch),
	});
	assert.equal((await highBatcher.flush()).via, 'noop');
	assert.equal((await highBatcher.push({ id: 'a' })).via, 'buffered');
	assert.equal((await highBatcher.push({ id: 'b' })).via, 'buffered');
	assert.equal(highBatcher.getStats().pending, 2);

	const autoFlush = await highBatcher.push({ id: 'c' });
	assert.equal(autoFlush.via, 'ipc');
	assert.equal(autoFlush.count, 3);
	assert.equal(ipcPayloads.length, 1);
	assert.equal(ipcPayloads[0].op, 'action_buffer');
	assert.equal(ipcPayloads[0].payload.events.length, 3);

	await highBatcher.push({ id: 'd' });
	const manualFlush = await highBatcher.flush();
	assert.equal(manualFlush.via, 'ipc');
	assert.equal(manualFlush.count, 1);
	assert.equal(highBatcher.getStats().totalFlushedIpc, 4);
	assert.equal(highBatcher.getStats().usingIpc, true);
});

// why: catches real local IPC round-trip for ping, recall, action_buffer, inbox_push, and clean shutdown
test('U2 createIpcServer and createIpcClient complete live local round-trip and clean shutdown', async () => {
	const ns = uniqueNs('roundtrip');
	const runtimeDir = process.platform === 'win32' ? null : makeSafeTempDir();
	let server = null;
	let client = null;
	try {
		server = await ipc.createIpcServer({
			namespace: ns,
			runtimeDir,
			onRecall: async (req) => [{ id: 'card-1', q: req.q }],
		});
		assert.equal(server.backlog, ipc.DEFAULT_IPC_BACKLOG);

		client = ipc.createIpcClient({ namespace: ns, runtimeDir });

		const pong = await client.ping();
		assert.equal(pong.ok, true);
		assert.equal(pong.op, 'ping');
		assert.equal(pong.pong, true);
		assert.equal(pong.pid, process.pid);
		assert.equal(pong.fallback, false);
		assert.equal(pong.breakerOpen, false);

		const rec = await client.recall('ipc roundtrip');
		assert.equal(rec.ok, true);
		assert.equal(rec.op, 'recall');
		assert.equal(rec.hits.length, 1);
		assert.equal(rec.hits[0].id, 'card-1');

		const bufRes = await client.bufferActions([{ kind: 'edit', seq: 1 }, { kind: 'edit', seq: 2 }]);
		assert.equal(bufRes.ok, true);
		assert.equal(bufRes.buffered, 2);
		assert.equal(server.getBufferedActions().length, 2);

		const inboxRes = await client.pushInbox({ id: 'item-1', lane: 'fast' });
		assert.equal(inboxRes.ok, true);
		assert.equal(inboxRes.queued, true);
		assert.equal(server.getQueuedInbox().length, 1);

		const unknownRes = await client.request('unknown_op_xyz');
		assert.equal(unknownRes.ok, false);
		assert.match(unknownRes.error, /UNKNOWN_OP/);

		const stats = server.getStats();
		assert.equal(stats.totalRequests, 5);
		assert.equal(stats.closed, false);
	} finally {
		if (client) client.close();
		if (server) await server.close();
		if (runtimeDir) fs.rmSync(runtimeDir, { recursive: true, force: true });
	}
	assert.equal(server.getStats().closed, true);
});

// why: catches malformed JSON error response and 3-strike fail-open breaker disconnect/fallback regressions
test('U2 server rejects malformed JSON and client trips 3-strike breaker on repeated malformed JSON', async () => {
	const ns = uniqueNs('strikes');
	const runtimeDir = process.platform === 'win32' ? null : makeSafeTempDir();
	let server = null;
	let rawBadServer = null;
	let client = null;
	try {
		server = await ipc.createIpcServer({ namespace: ns, runtimeDir });
		const badReply = await sendRawLine(server.endpoint, '{not-valid-json\n');
		const parsedBad = JSON.parse(badReply.raw.trim());
		assert.equal(parsedBad.ok, false);
		assert.equal(parsedBad.error, 'INVALID_JSON');

		const badNs = uniqueNs('badjson');
		const badEp = ipc.resolveIpcEndpoint({ namespace: badNs, runtimeDir });
		if (badEp.kind === 'unix-socket') {
			ipc.preparePosixSocketPath(badEp.endpoint, { platform: badEp.platform });
		}
		let serverHits = 0;
		rawBadServer = net.createServer((sock) => {
			sock.on('data', () => {
				serverHits += 1;
				sock.write('malformed-not-json\n');
				sock.end();
			});
		});
		await new Promise((resolve, reject) => {
			rawBadServer.once('error', reject);
			rawBadServer.listen(badEp.endpoint, () => {
				rawBadServer.removeListener('error', reject);
				resolve();
			});
		});

		client = ipc.createIpcClient({
			endpoint: badEp.endpoint,
			persistent: false,
			maxStrikes: ipc.DEFAULT_MAX_STRIKES,
			fallbackHandlers: {
				recall: async () => ({ hits: [{ id: 'local-fallback' }] }),
			},
		});

		const r1 = await client.recall('q1');
		assert.equal(r1.fallback, true);
		assert.equal(r1.strikes, 1);
		assert.equal(r1.breakerOpen, false);

		const r2 = await client.recall('q2');
		assert.equal(r2.fallback, true);
		assert.equal(r2.strikes, 2);
		assert.equal(r2.breakerOpen, false);

		const r3 = await client.recall('q3');
		assert.equal(r3.fallback, true);
		assert.equal(r3.strikes, ipc.DEFAULT_MAX_STRIKES);
		assert.equal(r3.breakerOpen, true);

		const r4 = await client.recall('q4');
		assert.equal(r4.fallback, true);
		assert.equal(r4.breakerOpen, true);
		assert.equal(r4.reason, 'BREAKER_OPEN');
		assert.equal(r4.hits[0].id, 'local-fallback');

		const state = client.getState();
		assert.equal(state.transportCalls, ipc.DEFAULT_MAX_STRIKES);
		assert.equal(state.fallbackCalls, 4);
		assert.equal(serverHits, ipc.DEFAULT_MAX_STRIKES);

		client.resetBreaker();
		assert.equal(client.getState().strikes, 0);
		assert.equal(client.getState().breakerOpen, false);
	} finally {
		if (client) client.close();
		if (server) await server.close();
		if (rawBadServer) {
			await new Promise((resolve) => rawBadServer.close(() => resolve()));
		}
		if (runtimeDir) fs.rmSync(runtimeDir, { recursive: true, force: true });
	}
});

// why: catches memory-exhaustion regressions by enforcing oversize-line frame rejection and socket close
test('U2 createIpcServer rejects oversize lines exceeding maxLineBytes and disconnects client', async () => {
	const ns = uniqueNs('oversize');
	const runtimeDir = process.platform === 'win32' ? null : makeSafeTempDir();
	let server = null;
	try {
		server = await ipc.createIpcServer({
			namespace: ns,
			runtimeDir,
			maxLineBytes: 256,
		});
		const bigPayload = 'x'.repeat(600);
		const res = await sendRawLine(server.endpoint, bigPayload, { waitForClose: true });
		assert.equal(res.closed, true);
		const parsed = JSON.parse(res.raw.trim());
		assert.equal(parsed.ok, false);
		assert.equal(parsed.error, 'IPC_FRAME_TOO_LARGE');
	} finally {
		if (server) await server.close();
		if (runtimeDir) fs.rmSync(runtimeDir, { recursive: true, force: true });
	}
});

// why: catches idle-timeout shutdown closing the IPC server cleanly with no dangling handles
test('U2 createIpcServer triggers idle shutdown cleanly when no requests are active', async () => {
	const ns = uniqueNs('idle');
	const runtimeDir = process.platform === 'win32' ? null : makeSafeTempDir();
	let server = null;
	let shutdownCalled = false;
	try {
		let resolveIdle;
		const idleDone = new Promise((resolve) => { resolveIdle = resolve; });
		server = await ipc.createIpcServer({
			namespace: ns,
			runtimeDir,
			idleTimeoutMs: 80,
			onIdleShutdown: () => {
				shutdownCalled = true;
				resolveIdle();
			},
		});
		await idleDone;
		await new Promise((resolve) => setTimeout(resolve, 40));
		assert.equal(shutdownCalled, true);
		assert.equal(server.getStats().closed, true);
	} finally {
		if (server) await server.close();
		if (runtimeDir) fs.rmSync(runtimeDir, { recursive: true, force: true });
	}
});

// why: catches timed-out stale replies resolving a subsequent request or clearing breaker strikes
test('U2 persistent client drops stale reply after timeout and preserves strikes', async () => {
	const ns = uniqueNs('stale-reply');
	const runtimeDir = process.platform === 'win32' ? null : makeSafeTempDir();
	let server = null;
	let client = null;
	const timers = [];
	const delay = (ms) => new Promise((resolve) => {
		const t = setTimeout(resolve, ms);
		if (typeof t.unref === 'function') t.unref();
		timers.push(t);
	});

	let releaseA;
	const gateA = new Promise((resolve) => { releaseA = resolve; });
	let releaseA2;
	const gateA2 = new Promise((resolve) => { releaseA2 = resolve; });

	try {
		server = await ipc.createIpcServer({
			namespace: ns,
			runtimeDir,
			onRecall: async (req) => {
				if (req.q === 'A') {
					await Promise.race([gateA, delay(400)]);
					return { hits: ['A'] };
				}
				if (req.q === 'B') {
					releaseA();
					await delay(20);
					return { hits: ['B'] };
				}
				if (req.q === 'A2') {
					await Promise.race([gateA2, delay(400)]);
					return { hits: ['A2'] };
				}
				if (req.q === 'B2') {
					releaseA2();
					await delay(180);
					return { hits: ['B2'] };
				}
				return { hits: [] };
			},
		});

		client = ipc.createIpcClient({
			namespace: ns,
			runtimeDir,
			persistent: true,
			timeoutMs: 80,
			maxStrikes: 3,
			fallbackHandlers: {
				recall: async (payload) => ({ hits: [`fallback-${payload.q}`] }),
			},
		});

		const resA = await client.recall('A');
		assert.equal(resA.fallback, true);
		assert.equal(resA.strikes, 1);

		const resB = await client.recall('B');
		assert.equal(resB.fallback, false);
		assert.deepEqual(resB.hits, ['B']);

		const resA2 = await client.recall('A2');
		assert.equal(resA2.fallback, true);
		assert.equal(resA2.strikes, 1);

		const resB2 = await client.recall('B2');
		assert.equal(resB2.fallback, true);
		assert.equal(resB2.strikes, 2);
		assert.equal(client.getState().strikes, 2);
	} finally {
		releaseA();
		releaseA2();
		for (const t of timers) clearTimeout(t);
		if (client) client.close();
		if (server) await server.close();
		if (runtimeDir) fs.rmSync(runtimeDir, { recursive: true, force: true });
	}
});

// why: catches single-line maxLineBytes cap even when frame is below 2x buffer cap and ends with newline
test('U2 createIpcServer rejects 300-byte newline-terminated line when maxLineBytes is 256', async () => {
	const ns = uniqueNs('oversize-single-line');
	const runtimeDir = process.platform === 'win32' ? null : makeSafeTempDir();
	let server = null;
	try {
		server = await ipc.createIpcServer({
			namespace: ns,
			runtimeDir,
			maxLineBytes: 256,
		});
		const linePayload = `${'x'.repeat(300)}\n`;
		const res = await sendRawLine(server.endpoint, linePayload, { waitForClose: true });
		assert.equal(res.closed, true);
		const parsed = JSON.parse(res.raw.trim());
		assert.equal(parsed.ok, false);
		assert.equal(parsed.error, 'IPC_FRAME_TOO_LARGE');
	} finally {
		if (server) await server.close();
		if (runtimeDir) fs.rmSync(runtimeDir, { recursive: true, force: true });
	}
});

// why: catches client failing to enforce maxLineBytes on incoming server responses, tear down socket, and record strike
test('U2 createIpcClient rejects oversize response exceeding maxLineBytes, tears down socket, and records strike', async () => {
	const ns = uniqueNs('client-max-line');
	const runtimeDir = process.platform === 'win32' ? null : makeSafeTempDir();
	let rawServer = null;
	let client = null;
	const sockets = new Set();
	let resolveClosed;
	const socketClosed = new Promise((resolve) => { resolveClosed = resolve; });
	let closedSeen = false;

	try {
		const ep = ipc.resolveIpcEndpoint({ namespace: ns, runtimeDir });
		if (ep.kind === 'unix-socket') {
			ipc.preparePosixSocketPath(ep.endpoint, { platform: ep.platform });
		}
		rawServer = net.createServer((sock) => {
			sockets.add(sock);
			sock.on('close', () => {
				sockets.delete(sock);
				closedSeen = true;
				resolveClosed();
			});
			let buf = '';
			sock.on('data', (chunk) => {
				buf += chunk.toString('utf8');
				const nl = buf.indexOf('\n');
				if (nl !== -1) {
					const line = buf.slice(0, nl).trim();
					buf = buf.slice(nl + 1);
					const parsed = JSON.parse(line);
					const reqId = parsed && parsed.reqId !== undefined ? parsed.reqId : 1;
					const bigReply = `${JSON.stringify({ ok: true, op: 'recall', reqId, hits: ['x'.repeat(512)] })}\n`;
					sock.write(bigReply);
				}
			});
		});

		await new Promise((resolve, reject) => {
			rawServer.once('error', reject);
			rawServer.listen(ep.endpoint, () => {
				rawServer.removeListener('error', reject);
				resolve();
			});
		});

		client = ipc.createIpcClient({
			endpoint: ep.endpoint,
			persistent: true,
			maxLineBytes: 256,
			maxStrikes: 3,
			fallbackHandlers: {
				recall: async () => ({ hits: ['local-fallback'] }),
			},
		});

		const res = await client.recall('oversize-response');
		assert.equal(res.fallback, true);
		assert.equal(res.strikes, 1);
		assert.deepEqual(res.hits, ['local-fallback']);
		assert.equal(client.getState().strikes, 1);

		await Promise.race([
			socketClosed,
			new Promise((resolve) => setTimeout(resolve, 150)),
		]);
		assert.equal(closedSeen, true);
	} finally {
		if (client) client.close();
		for (const s of sockets) {
			if (!s.destroyed) s.destroy();
		}
		if (rawServer) {
			await new Promise((resolve) => rawServer.close(() => resolve()));
		}
		if (runtimeDir) fs.rmSync(runtimeDir, { recursive: true, force: true });
	}
});
