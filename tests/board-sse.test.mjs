// Unit U5 (v2.6.4): HTTP security headers, /api/snapshot, /api/events, SSE /api/stream,
// RO kit-idle.json, RO #208 memory feed, and #132 T3 iframe / dashboardSurface probe tests.
// Pure ASCII, static ES imports only, zero CRITICAL imports, loopback 127.0.0.1:0 + temp sandbox only.
import { test } from './harness.mjs';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import kitTemp from '../user/kit-tools/kit-temp.cjs';
import {
	BOARD_CSP_HEADER,
	BOARD_SCHEMA_VERSION,
	SSE_MAX_CLIENTS,
	MEM_FEED_READ_CAP_BYTES,
	hasForwardedHeader,
	scrubBoardValue,
	readIdleSnapshot,
	loadSigningKey,
	createMemoryFeedReader,
	readMemoryFeed,
	resetMemoryFeed,
	createBoardServer,
	probeDashboardSurface,
	dashboardSurface,
	renderHtml,
	buildSummary,
} from '../user/kit-tools/board.mjs';
import { SSE_SCHEMA_VERSION } from '../user/kit-tools/stream-registry.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const BOARD_SCRIPT = path.resolve(HERE, '..', 'user', 'kit-tools', 'board.mjs');
const TEST_KEY = crypto.createHash('sha256').update('board-sse-u5-test-key-v264').digest();
const WRONG_KEY = crypto.createHash('sha256').update('board-sse-u5-wrong-key-v264').digest();
const SAMPLE_SK = '0123456789abcdef';

function makeTempDir(prefix = 'board-sse-') {
	const root = process.env.KIT_TEST_SANDBOX_ROOT;
	if (typeof root === 'string' && root.trim() !== '') {
		fs.mkdirSync(root, { recursive: true });
		return fs.mkdtempSync(path.join(root, prefix));
	}
	return kitTemp.makeTemp(prefix);
}

function rmSafe(dir) {
	try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* ignore cleanup errors */ }
}

function makeTempWorkspace(prefix = 'board-sse-ws-', opts = {}) {
	const dir = makeTempDir(prefix);
	const root = path.join(dir, 'repo');
	const common = opts.gitInit ? path.join(root, '.git') : path.join(dir, 'common');
	fs.mkdirSync(root, { recursive: true });
	if (opts.gitInit) {
		const r = spawnSync('git', ['init', '-q', root], { encoding: 'utf8', windowsHide: true });
		assert.equal(r.status, 0, `git init failed: ${r.stderr || r.stdout}`);
	} else {
		fs.mkdirSync(common, { recursive: true });
	}
	if (opts.config) {
		fs.writeFileSync(path.join(root, 'kit.config.json'), JSON.stringify(opts.config, null, 2) + '\n', 'utf8');
	}
	return { dir, root, common, memDir: path.join(common, 'kit-memory') };
}

// Local canonical JSON + HMAC-SHA256 signer matching the memory row wire format (no CRITICAL import).
function canonJson(v) {
	if (Array.isArray(v)) return `[${v.map((x) => (x === undefined ? 'null' : canonJson(x))).join(',')}]`;
	if (v !== null && typeof v === 'object') {
		return `{${Object.keys(v).filter((k) => v[k] !== undefined).sort().map((k) => `${JSON.stringify(k)}:${canonJson(v[k])}`).join(',')}}`;
	}
	return JSON.stringify(v === undefined ? null : v);
}

function signTestMemoryRow(row, key = TEST_KEY, kid = 'k1') {
	const stamped = { ...row, alg: 'hmac-sha256', kid: String(kid) };
	delete stamped.hmac;
	const hmac = crypto.createHmac('sha256', key).update(canonJson(stamped), 'utf8').digest('hex');
	return { ...stamped, hmac };
}

function makeMemRow(overrides = {}, key = TEST_KEY, kid = 'k1') {
	const base = {
		at: '2026-12-29T10:00:00.000Z',
		kind: 'mem:hit',
		sk: SAMPLE_SK,
		adapter: 'claude',
		mode: 'enforce',
		cardId: 'card-alpha',
		layer: 'L2',
		score: 0.9,
		...overrides,
	};
	return signTestMemoryRow(base, key, kid);
}

function recordNameForDir(dir) {
	const full = process.platform === 'win32' ? path.resolve(dir).toLowerCase() : path.resolve(dir);
	const hash = crypto.createHash('sha256').update(full).digest('hex').slice(0, 10);
	return `${full.replace(/[^A-Za-z0-9]/g, '-').slice(0, 100)}-${hash}`;
}

async function listenLoopback(ctrl) {
	await new Promise((resolve, reject) => {
		ctrl.server.once('error', reject);
		ctrl.server.listen(0, '127.0.0.1', () => {
			ctrl.server.off('error', reject);
			resolve();
		});
	});
	const addr = ctrl.server.address();
	return { host: addr.address, port: addr.port };
}

async function closeBoardCtrl(ctrl) {
	if (!ctrl) return;
	await new Promise((resolve) => {
		try {
			ctrl.close(() => resolve());
		} catch {
			resolve();
		}
	});
}

function httpRequest({ port, method = 'GET', reqPath = '/', headers = {} }) {
	return new Promise((resolve, reject) => {
		const req = http.request({
			host: '127.0.0.1',
			port,
			method,
			path: reqPath,
			headers: { Connection: 'close', ...headers },
		}, (res) => {
			let body = '';
			res.setEncoding('utf8');
			res.on('data', (chunk) => { body += chunk; });
			res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body }));
		});
		req.on('error', reject);
		req.end();
	});
}

function openSseClient({ port, reqPath = '/api/stream', headers = {} }) {
	return new Promise((resolve, reject) => {
		const chunks = [];
		const req = http.request({
			host: '127.0.0.1',
			port,
			method: 'GET',
			path: reqPath,
			headers: { Accept: 'text/event-stream', ...headers },
		}, (res) => {
			res.setEncoding('utf8');
			let ended = false;
			let buffer = '';
			const waiters = [];
			const notify = () => {
				for (let i = waiters.length - 1; i >= 0; i -= 1) {
					const w = waiters[i];
					if (w.pred(buffer)) {
						waiters.splice(i, 1);
						clearTimeout(w.timer);
						w.resolve(buffer);
					}
				}
			};
			res.on('data', (chunk) => {
				chunks.push(chunk);
				buffer += chunk;
				notify();
			});
			res.on('end', () => { ended = true; notify(); });
			res.on('close', () => { ended = true; notify(); });
			const waitFor = (pred, timeoutMs = 4000) => {
				if (pred(buffer)) return Promise.resolve(buffer);
				return new Promise((resW, rejW) => {
					const timer = setTimeout(() => {
						const idx = waiters.findIndex((x) => x.resolve === resW);
						if (idx >= 0) waiters.splice(idx, 1);
						rejW(new Error(`SSE waitFor timed out; buffer=${JSON.stringify(buffer.slice(0, 300))}`));
					}, timeoutMs);
					waiters.push({ pred, resolve: resW, timer });
				});
			};
			const close = () => {
				try { req.destroy(); } catch { /* ignore */ }
				try { res.destroy(); } catch { /* ignore */ }
			};
			resolve({
				status: res.statusCode,
				headers: res.headers,
				chunks,
				getBuffer: () => buffer,
				isEnded: () => ended,
				waitFor,
				close,
			});
		});
		req.on('error', reject);
		req.end();
	});
}

function makeMockStalledRes() {
	const res = new EventEmitter();
	res.statusCode = null;
	res.headers = null;
	res.headersSent = false;
	res.writableEnded = false;
	res.destroyed = false;
	res.writableNeedDrain = false;
	res.chunks = [];
	res.writeHead = (status, headers) => {
		res.statusCode = status;
		res.headers = { ...headers };
		res.headersSent = true;
	};
	res.flushHeaders = () => {};
	res.write = (chunk) => {
		res.chunks.push(String(chunk));
		return false;
	};
	res.end = () => { res.writableEnded = true; };
	res.destroy = () => {
		res.destroyed = true;
		res.writableEnded = true;
		res.emit('close');
	};
	return res;
}

const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// Helper: creates a file symlink when permitted, else a Windows directory junction containing the file.
function createLinkOrJunction(targetFile, linkPath, fallbackDirParent, fallbackLeafName) {
	try {
		fs.symlinkSync(targetFile, linkPath, 'file');
		return { mode: 'symlink', checkPath: linkPath };
	} catch (err) {
		if (process.platform !== 'win32' || !err || err.code !== 'EPERM') throw err;
		const realDir = path.join(fallbackDirParent, 'real-link-target');
		const junctionDir = path.join(fallbackDirParent, 'junction-dir');
		fs.mkdirSync(realDir, { recursive: true });
		const targetCopy = path.join(realDir, fallbackLeafName);
		fs.copyFileSync(targetFile, targetCopy);
		fs.symlinkSync(realDir, junctionDir, 'junction');
		return { mode: 'junction', checkPath: path.join(junctionDir, fallbackLeafName), junctionDir };
	}
}

// why: catches missing CSP/nosniff headers, non-loopback binds, bad Host/Forwarded acceptance, or mutating HTTP methods
test('1. HTTP security headers, loopback bind, Host, Forwarded/X-Forwarded-*, and read-only method guards', async () => {
	assert.ok(BOARD_CSP_HEADER.startsWith("default-src 'none'; style-src 'unsafe-inline'; script-src 'sha256-"));
	assert.equal(BOARD_CSP_HEADER.includes('connect-src'), false, 'v2.6.4 CSP must omit connect-src');
	assert.equal(hasForwardedHeader({ Forwarded: 'for=127.0.0.1' }), true);
	assert.equal(hasForwardedHeader({ 'x-forwarded-for': '10.0.0.1' }), true);
	assert.equal(hasForwardedHeader({ 'X-Forwarded-Host': 'evil.local' }), true);
	assert.equal(hasForwardedHeader({ 'X-FORWARDED-PROTO': 'https' }), true);
	assert.equal(hasForwardedHeader({ host: '127.0.0.1:4718' }), false);

	const ws = makeTempWorkspace('board-sse-sec-');
	const ctrl = createBoardServer(ws.root, { common: ws.common, memoryKey: TEST_KEY, pollMs: 0, pingMs: 0 });
	try {
		const { host, port } = await listenLoopback(ctrl);
		assert.equal(host, '127.0.0.1');
		assert.ok(Number.isInteger(port) && port > 0);

		const okIp = await httpRequest({ port, reqPath: '/api/health', headers: { Host: `127.0.0.1:${port}` } });
		assert.equal(okIp.status, 200);
		assert.equal(okIp.headers['content-security-policy'], BOARD_CSP_HEADER);
		assert.equal(okIp.headers['cache-control'], 'no-store');
		assert.equal(okIp.headers['x-content-type-options'], 'nosniff');

		const okLocal = await httpRequest({ port, reqPath: '/api/health', headers: { Host: `localhost:${port}` } });
		assert.equal(okLocal.status, 200);

		for (const badHost of ['evil.example:4718', `127.0.0.1:${port + 1}`, `127.0.0.1.evil.test:${port}`]) {
			const res = await httpRequest({ port, reqPath: '/api/snapshot', headers: { Host: badHost } });
			assert.equal(res.status, 403, `expected 403 for bad Host ${badHost}`);
			assert.equal(res.headers['content-security-policy'], BOARD_CSP_HEADER);
			assert.equal(res.headers['cache-control'], 'no-store');
			assert.equal(res.headers['x-content-type-options'], 'nosniff');
		}

		const fwdCases = [
			{ Forwarded: 'for=192.0.2.1;proto=http' },
			{ fOrWaRdEd: 'for=192.0.2.2' },
			{ 'X-Forwarded-For': '127.0.0.1' },
			{ 'x-forwarded-host': `127.0.0.1:${port}` },
			{ 'X-FORWARDED-PROTO': 'https' },
		];
		for (const hdrs of fwdCases) {
			const res = await httpRequest({ port, reqPath: '/api/snapshot', headers: { Host: `127.0.0.1:${port}`, ...hdrs } });
			assert.equal(res.status, 403, `expected 403 for forwarded header ${Object.keys(hdrs).join(',')}`);
		}

		for (const method of ['POST', 'PUT', 'DELETE']) {
			for (const reqPath of ['/', '/api/snapshot', '/api/events', '/api/stream']) {
				const res = await httpRequest({ port, method, reqPath, headers: { Host: `127.0.0.1:${port}` } });
				assert.equal(res.status, 405, `expected 405 for ${method} ${reqPath}`);
				assert.equal(res.headers['content-security-policy'], BOARD_CSP_HEADER);
				assert.equal(res.headers['cache-control'], 'no-store');
				assert.equal(res.headers['x-content-type-options'], 'nosniff');
			}
		}

		const htmlRes = await httpRequest({ port, reqPath: '/', headers: { Host: `127.0.0.1:${port}` } });
		assert.equal(htmlRes.status, 200);
		assert.equal(htmlRes.headers['content-security-policy'], BOARD_CSP_HEADER);
		assert.equal(htmlRes.headers['cache-control'], 'no-store');
		assert.equal(htmlRes.headers['x-content-type-options'], 'nosniff');
	} finally {
		await closeBoardCtrl(ctrl);
		rmSafe(ws.dir);
	}
});

// why: catches /api/snapshot schema drift or snapshot polls stealing new memory rows from live SSE clients
test('2a. /api/snapshot schemaVersion: 1 and does NOT steal new memory rows from connected SSE clients', async () => {
	const ws = makeTempWorkspace('board-sse-snap-');
	fs.mkdirSync(ws.memDir, { recursive: true });
	const ctrl = createBoardServer(ws.root, {
		common: ws.common,
		memoryKey: TEST_KEY,
		pollMs: 0,
		pingMs: 0,
		env: { T3CODE_DESKTOP_HOST_SCOPE: '1', SystemRoot: 'C:\\Windows' },
		platform: 'win32',
	});
	let sse = null;
	try {
		const { port } = await listenLoopback(ctrl);

		sse = await openSseClient({ port, reqPath: '/api/stream?stream=memory', headers: { Host: `127.0.0.1:${port}` } });
		assert.equal(sse.status, 200);
		assert.equal(sse.headers['content-type'], 'text/event-stream; charset=utf-8');
		assert.equal(sse.headers['cache-control'], 'no-store');
		assert.equal(sse.headers['x-content-type-options'], 'nosniff');
		assert.equal(sse.headers['content-security-policy'], BOARD_CSP_HEADER);

		const row = makeMemRow({ kind: 'mem:hit', cardId: 'card-no-steal', reason: 'sse-sync-check' });
		fs.writeFileSync(path.join(ws.memDir, 'mem-events.jsonl'), `${JSON.stringify(row)}\n`, 'utf8');

		const snapRes = await httpRequest({ port, reqPath: '/api/snapshot', headers: { Host: `127.0.0.1:${port}` } });
		assert.equal(snapRes.status, 200);
		const snap = JSON.parse(snapRes.body);
		assert.equal(snap.ok, true);
		assert.equal(snap.schemaVersion, BOARD_SCHEMA_VERSION);
		assert.ok(snap.summary && typeof snap.summary === 'object');
		assert.equal(snap.idle, null);
		assert.equal(snap.idleFault, null);
		assert.ok(snap.memory && snap.memory.ok === true);
		assert.equal(snap.memory.rows.length, 1);
		assert.equal(snap.memory.rows[0].cardId, 'card-no-steal');
		assert.ok(snap.stream && snap.stream.activeClients === 1);
		assert.ok(snap.dashboardSurface && snap.dashboardSurface.t3HostDetected === true);

		const buf = await sse.waitFor((s) => s.includes('card-no-steal'));
		assert.ok(buf.includes('event: mem:hit\n'), 'SSE client must receive mem:hit frame even when /api/snapshot polled first');
		assert.ok(buf.includes('"schemaVersion":1'));
	} finally {
		if (sse) sse.close();
		await closeBoardCtrl(ctrl);
		rmSafe(ws.dir);
	}
});

// why: catches broken /api/events offset pagination, stream filtering, or acceptance of invalid since/stream queries
test('2b. /api/events?since= reads kit-events.jsonl, advances offset, filters stream, and rejects invalid since/stream', async () => {
	const ws = makeTempWorkspace('board-sse-ev-');
	const evFile = path.join(ws.common, 'kit-events.jsonl');
	const row1 = { kind: 'build-stage', at: '2026-12-29T10:01:00.000Z', buildKey: 'V264', stage: 'S1', detail: 'wave1' };
	const row2 = { kind: 'gate', at: '2026-12-29T10:02:00.000Z', msg: 'gate-pass', stream: 'scorecard' };
	fs.writeFileSync(evFile, `${JSON.stringify(row1)}\n${JSON.stringify(row2)}\n`, 'utf8');

	const ctrl = createBoardServer(ws.root, { common: ws.common, memoryKey: TEST_KEY, pollMs: 0, pingMs: 0 });
	try {
		const { port } = await listenLoopback(ctrl);

		const r1 = await httpRequest({ port, reqPath: '/api/events?since=0', headers: { Host: `127.0.0.1:${port}` } });
		assert.equal(r1.status, 200);
		assert.equal(r1.headers['content-security-policy'], BOARD_CSP_HEADER);
		const d1 = JSON.parse(r1.body);
		assert.equal(d1.ok, true);
		assert.equal(d1.schemaVersion, 1);
		assert.equal(d1.events.length, 2);
		assert.equal(d1.events[0].stage, 'S1');
		assert.equal(d1.events[0].schemaVersion, 1);
		assert.equal(d1.events[1].kind, 'gate');
		assert.ok(d1.nextOffset > 0);
		assert.equal(d1.rotated, false);

		const row3 = { kind: 'build-stage', at: '2026-12-29T10:03:00.000Z', buildKey: 'V264', stage: 'S2', detail: 'wave2' };
		fs.appendFileSync(evFile, `${JSON.stringify(row3)}\n`, 'utf8');

		const r2 = await httpRequest({ port, reqPath: `/api/events?since=${d1.nextOffset}`, headers: { Host: `127.0.0.1:${port}` } });
		assert.equal(r2.status, 200);
		const d2 = JSON.parse(r2.body);
		assert.equal(d2.events.length, 1);
		assert.equal(d2.events[0].stage, 'S2');
		assert.ok(d2.nextOffset > d1.nextOffset);

		const rFiltered = await httpRequest({ port, reqPath: '/api/events?since=0&stream=scorecard', headers: { Host: `127.0.0.1:${port}` } });
		assert.equal(rFiltered.status, 200);
		const dFiltered = JSON.parse(rFiltered.body);
		assert.equal(dFiltered.events.length, 1);
		assert.equal(dFiltered.events[0].stream, 'scorecard');

		for (const badQuery of ['since=abc', 'since=-1', 'since=1.5']) {
			const bad = await httpRequest({ port, reqPath: `/api/events?${badQuery}`, headers: { Host: `127.0.0.1:${port}` } });
			assert.equal(bad.status, 400, `expected 400 for ?${badQuery}`);
			assert.equal(JSON.parse(bad.body).error, 'INVALID_SINCE');
		}

		const badStream = await httpRequest({ port, reqPath: '/api/events?since=0&stream=bad/slug', headers: { Host: `127.0.0.1:${port}` } });
		assert.equal(badStream.status, 400);
		assert.equal(JSON.parse(badStream.body).error, 'INVALID_STREAM');
	} finally {
		await closeBoardCtrl(ctrl);
		rmSafe(ws.dir);
	}
});

// why: catches 9th SSE client bypassing the 8-client 503 cap, missing :ping keepalives, or unclosed registry state
test('2c. SSE /api/stream enforces 8-client cap (9th -> 503 SSE_MAX_CLIENTS), emits :ping keepalive, and closes cleanly', async () => {
	assert.equal(SSE_MAX_CLIENTS, 8);
	assert.equal(SSE_SCHEMA_VERSION, 1);
	const ws = makeTempWorkspace('board-sse-cap-');
	const ctrl = createBoardServer(ws.root, {
		common: ws.common,
		memoryKey: TEST_KEY,
		pollMs: 0,
		pingMs: 30,
	});
	const clients = [];
	try {
		const { port } = await listenLoopback(ctrl);

		for (let i = 0; i < 8; i += 1) {
			const c = await openSseClient({ port, reqPath: '/api/stream', headers: { Host: `127.0.0.1:${port}` } });
			assert.equal(c.status, 200, `client ${i + 1} should connect`);
			clients.push(c);
		}
		assert.equal(ctrl.registry.getStats().activeClients, 8);

		const ninth = await httpRequest({ port, reqPath: '/api/stream', headers: { Host: `127.0.0.1:${port}` } });
		assert.equal(ninth.status, 503);
		const ninthDoc = JSON.parse(ninth.body);
		assert.equal(ninthDoc.ok, false);
		assert.equal(ninthDoc.error, 'SSE_MAX_CLIENTS');
		assert.equal(ninthDoc.maxClients, 8);

		// Fast-configured pingMs emits :ping keepalive over real HTTP SSE stream.
		const pingBuf = await clients[0].waitFor((s) => s.includes(':ping\n\n'));
		assert.ok(pingBuf.includes(':ping\n\n'));

		await closeBoardCtrl(ctrl);
		assert.equal(ctrl.registry.getStats().closed, true);
		assert.equal(ctrl.registry.getStats().activeClients, 0);
		assert.equal(ctrl.server.listening, false);
	} finally {
		for (const c of clients) c.close();
		await closeBoardCtrl(ctrl);
		rmSafe(ws.dir);
	}
});

// why: catches stalled SSE clients not evicted after drainTimeoutMs or blocking broadcasts to healthy clients
test('2d. SSE /api/stream evicts stalled client after drainTimeoutMs while 7 healthy clients receive latest broadcast', async () => {
	const ws = makeTempWorkspace('board-sse-stall-');
	const evFile = path.join(ws.common, 'kit-events.jsonl');
	fs.writeFileSync(evFile, '', 'utf8');

	const ctrl = createBoardServer(ws.root, {
		common: ws.common,
		memoryKey: TEST_KEY,
		pollMs: 0,
		pingMs: 0,
		drainTimeoutMs: 50,
		startFromBeginning: true,
	});
	const healthy = [];
	try {
		const { port } = await listenLoopback(ctrl);

		const stalledRes = makeMockStalledRes();
		const addedStalled = ctrl.registry.addClient(stalledRes, { id: 'stalled-client' });
		assert.equal(addedStalled.ok, true);

		for (let i = 0; i < 7; i += 1) {
			const c = await openSseClient({ port, reqPath: '/api/stream', headers: { Host: `127.0.0.1:${port}` } });
			assert.equal(c.status, 200);
			healthy.push(c);
		}
		assert.equal(ctrl.registry.getStats().activeClients, 8);

		// 9th client is still rejected while 1 stalled + 7 healthy occupy all 8 slots.
		const denied = await httpRequest({ port, reqPath: '/api/stream', headers: { Host: `127.0.0.1:${port}` } });
		assert.equal(denied.status, 503);
		assert.equal(JSON.parse(denied.body).error, 'SSE_MAX_CLIENTS');

		// First event triggers backpressure on stalled-client.
		fs.appendFileSync(evFile, `${JSON.stringify({ kind: 'build-stage', at: '2026-12-29T10:10:00.000Z', buildKey: 'V264', stage: 'S1-first' })}\n`, 'utf8');
		const p1 = ctrl.pollOnce();
		assert.equal(p1.eventsSent, 8);

		// Wait until drainTimeoutMs evicts stalled-client.
		for (let tries = 0; tries < 40 && ctrl.registry.hasClient('stalled-client'); tries += 1) {
			await wait(15);
		}
		const stats = ctrl.registry.getStats();
		assert.equal(ctrl.registry.hasClient('stalled-client'), false);
		assert.equal(stalledRes.destroyed, true);
		assert.equal(stats.activeClients, 7);
		assert.ok(stats.droppedStalledIds.includes('stalled-client'));

		const stalledChunksBefore = stalledRes.chunks.length;
		fs.appendFileSync(evFile, `${JSON.stringify({ kind: 'build-stage', at: '2026-12-29T10:11:00.000Z', buildKey: 'V264', stage: 'S2-latest' })}\n`, 'utf8');
		const p2 = ctrl.pollOnce();
		assert.equal(p2.eventsSent, 7);
		assert.equal(stalledRes.chunks.length, stalledChunksBefore);

		for (const c of healthy) {
			const buf = await c.waitFor((s) => s.includes('S2-latest'));
			assert.ok(buf.includes('"stage":"S2-latest"'));
			assert.ok(buf.includes('"schemaVersion":1'));
		}
	} finally {
		for (const c of healthy) c.close();
		await closeBoardCtrl(ctrl);
		rmSafe(ws.dir);
	}
});

// why: catches /api/stream ignoring board.stream: "off" instead of returning 503 STREAM_DISABLED
test('2e. SSE /api/stream respects board.stream: "off" with 503 STREAM_DISABLED', async () => {
	const ws = makeTempWorkspace('board-sse-off-', { config: { board: { stream: 'off' } } });
	const ctrl = createBoardServer(ws.root, { common: ws.common, memoryKey: TEST_KEY, pollMs: 0, pingMs: 0 });
	try {
		const { port } = await listenLoopback(ctrl);
		const res = await httpRequest({ port, reqPath: '/api/stream', headers: { Host: `127.0.0.1:${port}` } });
		assert.equal(res.status, 503);
		const doc = JSON.parse(res.body);
		assert.equal(doc.ok, false);
		assert.equal(doc.error, 'STREAM_DISABLED');
	} finally {
		await closeBoardCtrl(ctrl);
		rmSafe(ws.dir);
	}
});

// why: catches unscrubbed idle snapshots or fail-open reads on corrupt JSON, hardlinks, or symlinks/junctions
test('3. RO kit-idle.json: absent, valid scrubbed, corrupt JSON, hardlink (nlink>1), and symlink/junction fail-closed', async () => {
	const ws = makeTempWorkspace('board-sse-idle-');
	const idlePath = path.join(ws.common, 'kit-idle.json');
	const ctrl = createBoardServer(ws.root, { common: ws.common, memoryKey: TEST_KEY, pollMs: 0, pingMs: 0 });
	try {
		const { port } = await listenLoopback(ctrl);

		// Absent -> idle: null, idleFault: null.
		const absentUnit = readIdleSnapshot(ws.common);
		assert.equal(absentUnit.ok, true);
		assert.equal(absentUnit.present, false);
		assert.equal(absentUnit.idle, null);
		assert.equal(absentUnit.fault, null);

		const snapAbsent = JSON.parse((await httpRequest({ port, reqPath: '/api/snapshot', headers: { Host: `127.0.0.1:${port}` } })).body);
		assert.equal(snapAbsent.idle, null);
		assert.equal(snapAbsent.idleFault, null);

		// Present valid JSON with secret & host path -> returned scrubbed.
		const fakeTok = ['ghp_', 'a'.repeat(36)].join('');
		const fakeWinPath = ['C:', 'Users', 'alice', 'work', 'secret.key'].join('\\');
		fs.writeFileSync(idlePath, JSON.stringify({
			status: 'idle',
			idleMinutes: 12,
			note: `leak ${fakeTok} at ${fakeWinPath}`,
		}) + '\n', 'utf8');
		const validUnit = readIdleSnapshot(ws.common);
		assert.equal(validUnit.ok, true);
		assert.equal(validUnit.present, true);
		assert.equal(validUnit.idle.status, 'idle');
		assert.equal(validUnit.idle.idleMinutes, 12);
		assert.equal(validUnit.idle.note.includes(fakeTok), false);
		assert.equal(validUnit.idle.note.includes('alice'), false);
		assert.ok(validUnit.idle.note.includes('[redacted]'));
		assert.ok(validUnit.idle.note.includes('<path>'));

		const snapValid = JSON.parse((await httpRequest({ port, reqPath: '/api/snapshot', headers: { Host: `127.0.0.1:${port}` } })).body);
		assert.equal(snapValid.idleFault, null);
		assert.equal(snapValid.idle.status, 'idle');
		assert.equal(snapValid.idle.note.includes(fakeTok), false);

		// Corrupt JSON -> fail-closed.
		fs.writeFileSync(idlePath, '{not valid json', 'utf8');
		const corruptUnit = readIdleSnapshot(ws.common);
		assert.equal(corruptUnit.ok, false);
		assert.equal(corruptUnit.idle, null);
		assert.equal(corruptUnit.fault, 'CORRUPT_IDLE_JSON');
		const snapCorrupt = JSON.parse((await httpRequest({ port, reqPath: '/api/snapshot', headers: { Host: `127.0.0.1:${port}` } })).body);
		assert.equal(snapCorrupt.idle, null);
		assert.equal(snapCorrupt.idleFault, 'CORRUPT_IDLE_JSON');

		// Hardlink (nlink > 1) -> fail-closed.
		fs.writeFileSync(idlePath, JSON.stringify({ status: 'idle' }) + '\n', 'utf8');
		const hardlinkCopy = path.join(ws.dir, 'idle-hardlink.json');
		fs.linkSync(idlePath, hardlinkCopy);
		const hardUnit = readIdleSnapshot(ws.common);
		assert.equal(hardUnit.ok, false);
		assert.equal(hardUnit.idle, null);
		assert.equal(hardUnit.fault, 'HARDLINK_REJECTED');
		const snapHard = JSON.parse((await httpRequest({ port, reqPath: '/api/snapshot', headers: { Host: `127.0.0.1:${port}` } })).body);
		assert.equal(snapHard.idle, null);
		assert.equal(snapHard.idleFault, 'HARDLINK_REJECTED');
		fs.unlinkSync(hardlinkCopy);

		// Symlink (or directory junction fallback on non-admin Windows) -> fail-closed.
		const targetFile = path.join(ws.dir, 'real-idle-target.json');
		fs.writeFileSync(targetFile, JSON.stringify({ status: 'linked' }) + '\n', 'utf8');
		fs.unlinkSync(idlePath);
		const linked = createLinkOrJunction(targetFile, idlePath, ws.dir, 'kit-idle.json');
		const linkUnit = linked.mode === 'symlink'
			? readIdleSnapshot(ws.common)
			: readIdleSnapshot(ws.common, { filePath: linked.checkPath, stopAt: ws.dir });
		assert.equal(linkUnit.ok, false);
		assert.equal(linkUnit.idle, null);
		assert.equal(linkUnit.fault, 'SYMLINK_REJECTED');
		if (linked.mode === 'symlink') {
			const snapSym = JSON.parse((await httpRequest({ port, reqPath: '/api/snapshot', headers: { Host: `127.0.0.1:${port}` } })).body);
			assert.equal(snapSym.idle, null);
			assert.equal(snapSym.idleFault, 'SYMLINK_REJECTED');
		}
	} finally {
		await closeBoardCtrl(ctrl);
		rmSafe(ws.dir);
	}
});

// why: catches fail-open memory feed reads when signing key is null or missing
test('4a. RO memory feed NULL_KEY fail-closed (0 rows) and loadSigningKey isolated lookup', () => {
	const ws = makeTempWorkspace('board-sse-nullkey-');
	fs.mkdirSync(ws.memDir, { recursive: true });
	const row = makeMemRow({ cardId: 'card-secret' });
	fs.writeFileSync(path.join(ws.memDir, 'mem-events.jsonl'), `${JSON.stringify(row)}\n`, 'utf8');

	const isolatedHome = path.join(ws.dir, 'isolated-guard-home');
	fs.mkdirSync(isolatedHome, { recursive: true });
	try {
		assert.equal(loadSigningKey(ws.root, ws.common, isolatedHome), null);

		const nullRes = readMemoryFeed({ repoRoot: ws.root, commonDir: ws.common, key: null });
		assert.equal(nullRes.ok, false);
		assert.equal(nullRes.streamFault, 'NULL_KEY');
		assert.deepEqual(nullRes.rows, []);

		const missingKeyRes = readMemoryFeed({ repoRoot: ws.root, commonDir: ws.common, claudeHome: isolatedHome });
		assert.equal(missingKeyRes.ok, false);
		assert.equal(missingKeyRes.streamFault, 'NULL_KEY');
		assert.deepEqual(missingKeyRes.rows, []);

		// Install a real 32-byte key in isolatedHome/kit-guard/<record>/red-run.key and verify lookup succeeds.
		const recDir = path.join(isolatedHome, 'kit-guard', recordNameForDir(ws.root));
		fs.mkdirSync(recDir, { recursive: true });
		fs.writeFileSync(path.join(recDir, 'red-run.key'), TEST_KEY);
		const loaded = loadSigningKey(ws.root, ws.common, isolatedHome);
		assert.ok(Buffer.isBuffer(loaded));
		assert.equal(loaded.length, 32);
		assert.equal(loaded.equals(TEST_KEY), true);
	} finally {
		rmSafe(ws.dir);
	}
});

// why: catches dropped or duplicated memory rows across .1.jsonl log rotation or archive-only cold starts
test('4b. RO memory feed valid HMAC rows, .1.jsonl rotation drain (arch.ino === lastIno), and archive-only cold start (0 dupes)', () => {
	const ws = makeTempWorkspace('board-sse-rot-');
	fs.mkdirSync(ws.memDir, { recursive: true });
	const activePath = path.join(ws.memDir, 'mem-events.jsonl');
	const archPath = path.join(ws.memDir, 'mem-events.1.jsonl');
	try {
		const reader = createMemoryFeedReader({ repoRoot: ws.root, commonDir: ws.common, key: TEST_KEY });

		const r1 = makeMemRow({ at: '2026-12-29T10:20:01.000Z', cardId: 'card-1', kind: 'mem:check' });
		fs.writeFileSync(activePath, `${JSON.stringify(r1)}\n`, 'utf8');
		const p1 = reader.poll();
		assert.equal(p1.ok, true);
		assert.equal(p1.newRows.length, 1);
		assert.equal(p1.newRows[0].cardId, 'card-1');

		// Append r2 to active, rotate active -> .1.jsonl (preserving ino === lastIno), create new active with r3.
		const r2 = makeMemRow({ at: '2026-12-29T10:20:02.000Z', cardId: 'card-2', kind: 'mem:pull' });
		const r3 = makeMemRow({ at: '2026-12-29T10:20:03.000Z', cardId: 'card-3', kind: 'mem:use' });
		fs.appendFileSync(activePath, `${JSON.stringify(r2)}\n`, 'utf8');
		fs.renameSync(activePath, archPath);
		fs.writeFileSync(activePath, `${JSON.stringify(r3)}\n`, 'utf8');

		const p2 = reader.poll();
		assert.equal(p2.ok, true);
		assert.equal(p2.rotatedDrained, true);
		assert.deepEqual(p2.newRows.map((x) => x.cardId), ['card-2', 'card-3']);
		assert.equal(p2.totalVerified, 3);

		// Repeated poll with no new data yields 0 duplicates.
		const p3 = reader.poll();
		assert.equal(p3.ok, true);
		assert.equal(p3.newRows.length, 0);
		assert.equal(p3.totalVerified, 3);

		// Archive-only cold start (active absent): repeated polls must produce 0 duplicates.
		fs.unlinkSync(activePath);
		const coldReader = createMemoryFeedReader({ repoRoot: ws.root, commonDir: ws.common, key: TEST_KEY });
		const c1 = coldReader.poll();
		assert.equal(c1.ok, true);
		assert.deepEqual(c1.newRows.map((x) => x.cardId), ['card-1', 'card-2']);
		assert.equal(c1.totalVerified, 2);

		const c2 = coldReader.poll();
		assert.equal(c2.ok, true);
		assert.equal(c2.newRows.length, 0);
		assert.equal(c2.totalVerified, 2);

		const c3 = coldReader.poll();
		assert.equal(c3.ok, true);
		assert.equal(c3.newRows.length, 0);
		assert.equal(c3.totalVerified, 2);
	} finally {
		rmSafe(ws.dir);
	}
});

// why: catches torn trailing JSONL lines being skipped or falsely rejected before write completion
test('4c. RO memory feed holds torn trailing line without skipping until completed', () => {
	const ws = makeTempWorkspace('board-sse-torn-');
	fs.mkdirSync(ws.memDir, { recursive: true });
	const activePath = path.join(ws.memDir, 'mem-events.jsonl');
	try {
		const reader = createMemoryFeedReader({ repoRoot: ws.root, commonDir: ws.common, key: TEST_KEY });
		const r1 = makeMemRow({ cardId: 'card-full-1' });
		const r2 = makeMemRow({ cardId: 'card-torn-2' });
		const r2Line = `${JSON.stringify(r2)}\n`;
		const half = Math.floor(r2Line.length / 2);

		fs.writeFileSync(activePath, `${JSON.stringify(r1)}\n${r2Line.slice(0, half)}`, 'utf8');
		const p1 = reader.poll();
		assert.equal(p1.ok, true);
		assert.deepEqual(p1.newRows.map((x) => x.cardId), ['card-full-1']);
		assert.equal(p1.cursor.heldTornTail, true);
		assert.equal(p1.totalRejected, 0);

		// Complete the torn trailing line.
		fs.appendFileSync(activePath, r2Line.slice(half), 'utf8');
		const p2 = reader.poll();
		assert.equal(p2.ok, true);
		assert.deepEqual(p2.newRows.map((x) => x.cardId), ['card-torn-2']);
		assert.equal(p2.cursor.heldTornTail, false);
		assert.equal(p2.totalVerified, 2);
		assert.equal(p2.totalRejected, 0);
	} finally {
		rmSafe(ws.dir);
	}
});

// why: catches missing 512 KiB per-poll read cap enforcement or broken memory:reset recovery across API, SSE, and CLI
test('4d. RO memory feed <= 512 KiB per-poll read cap (READ_CAP_EXCEEDED) and memory:reset recovery (API, SSE, CLI)', async () => {
	assert.equal(MEM_FEED_READ_CAP_BYTES, 512 * 1024);
	const ws = makeTempWorkspace('board-sse-cap512-', { gitInit: true });
	fs.mkdirSync(ws.memDir, { recursive: true });
	const activePath = path.join(ws.memDir, 'mem-events.jsonl');
	const archPath = path.join(ws.memDir, 'mem-events.1.jsonl');
	const rowLine = `${JSON.stringify(makeMemRow({ cardId: 'card-bulk', reason: 'padding-to-exceed-512kib-read-cap' }))}\n`;
	const repeats = Math.ceil((MEM_FEED_READ_CAP_BYTES + 4096) / Buffer.byteLength(rowLine, 'utf8'));
	const bigPayload = rowLine.repeat(repeats);
	assert.ok(Buffer.byteLength(bigPayload, 'utf8') > MEM_FEED_READ_CAP_BYTES);

	const ctrl = createBoardServer(ws.root, { common: ws.common, memoryKey: TEST_KEY, pollMs: 0, pingMs: 0 });
	let sse = null;
	try {
		const { port } = await listenLoopback(ctrl);
		sse = await openSseClient({ port, reqPath: '/api/stream?stream=memory', headers: { Host: `127.0.0.1:${port}` } });
		assert.equal(sse.status, 200);

		fs.writeFileSync(activePath, bigPayload, 'utf8');
		fs.writeFileSync(archPath, rowLine, 'utf8');

		const pFail = ctrl.pollOnce();
		assert.equal(pFail.memoryFault, 'READ_CAP_EXCEEDED');
		const faultState = ctrl.memoryReader.poll();
		assert.equal(faultState.ok, false);
		assert.equal(faultState.streamFault, 'READ_CAP_EXCEEDED');
		assert.deepEqual(faultState.rows, []);

		// Wait for memory:fault SSE broadcast.
		await sse.waitFor((s) => s.includes('READ_CAP_EXCEEDED'));

		// 1) Clear via ctrl.resetMemory() (seekToEnd) -> broadcasts memory:reset and resumes cleanly.
		const reset1 = ctrl.resetMemory();
		assert.equal(reset1.ok, true);
		assert.equal(reset1.event, 'memory:reset');
		assert.equal(reset1.clearedFault, 'READ_CAP_EXCEEDED');
		await sse.waitFor((s) => s.includes('event: memory:reset'));

		const afterReset1 = ctrl.memoryReader.poll();
		assert.equal(afterReset1.ok, true);
		assert.equal(afterReset1.streamFault, null);

		// 2) Trigger READ_CAP_EXCEEDED on a fresh reader and clear via CLI `board.mjs memory:reset` (safe ftruncateSync).
		const reader2 = createMemoryFeedReader({ repoRoot: ws.root, commonDir: ws.common, key: TEST_KEY });
		const f2 = reader2.poll();
		assert.equal(f2.ok, false);
		assert.equal(f2.streamFault, 'READ_CAP_EXCEEDED');

		const cliRes = spawnSync(process.execPath, [BOARD_SCRIPT, 'memory:reset', '--root', ws.root], {
			encoding: 'utf8',
			windowsHide: true,
		});
		assert.equal(cliRes.status, 0, `CLI memory:reset failed: ${cliRes.stderr || cliRes.stdout}`);
		const cliDoc = JSON.parse(cliRes.stdout.trim());
		assert.equal(cliDoc.ok, true);
		assert.equal(cliDoc.event, 'memory:reset');
		assert.ok(Array.isArray(cliDoc.truncated));
		assert.ok(cliDoc.truncated.includes('mem-events.jsonl'));
		assert.ok(cliDoc.truncated.includes('mem-events.1.jsonl'));
		assert.equal(fs.statSync(activePath).size, 0);
		assert.equal(fs.statSync(archPath).size, 0);

		// Faulted reader auto-recovers once external CLI memory:reset truncated both logs to 0 bytes.
		const recovered = reader2.poll();
		assert.equal(recovered.ok, true);
		assert.equal(recovered.streamFault, null);

		// 3) Verify resetMemoryFeed with truncate:true refuses a hardlinked mem-events.jsonl (fail-closed, file intact).
		fs.writeFileSync(activePath, rowLine, 'utf8');
		const hardCopy = path.join(ws.dir, 'mem-hardlink.jsonl');
		fs.linkSync(activePath, hardCopy);
		const refused = resetMemoryFeed(null, { common: ws.common, truncate: true });
		assert.equal(refused.ok, false);
		assert.equal(refused.fault, 'HARDLINK_REJECTED');
		assert.equal(fs.statSync(activePath).size, Buffer.byteLength(rowLine, 'utf8'));
		fs.unlinkSync(hardCopy);
	} finally {
		if (sse) sse.close();
		await closeBoardCtrl(ctrl);
		rmSafe(ws.dir);
	}
});

// why: catches bad HMAC, unknown adapters, prototype pollution, unescaped XSS, secret/path leaks, or symlink/hardlink bypasses
test('4e. Adversarial memory feed: bad HMAC, unknown adapter, proto-keys, XSS escaping, secret/path scrub, hardlink/symlink, memoryTab off', async () => {
	const ws = makeTempWorkspace('board-sse-adv-', { gitInit: true });
	fs.mkdirSync(ws.memDir, { recursive: true });
	const activePath = path.join(ws.memDir, 'mem-events.jsonl');
	const evFile = path.join(ws.common, 'kit-events.jsonl');

	const fakeVal = ['ghp_', '0123456789', 'b'.repeat(26)].join('');
	const winPath = ['C:', 'Users', 'alice', 'private', 'id_rsa'].join('\\');
	const posixPath = ['', 'Users', 'alice', 'private', 'id_rsa'].join('/');
	const xssPayload = '<script>alert("xss")</script>';

	const validRow = makeMemRow({
		cardId: 'card-scrub',
		adapter: 'claude',
		reason: `tok ${fakeVal}`,
		turnId: winPath,
		sessionId: posixPath,
	});
	const xssRow = makeMemRow({
		cardId: 'card-xss',
		adapter: 't3',
		reason: xssPayload,
	});
	const badHmacRow = makeMemRow({ cardId: 'card-bad-hmac' }, WRONG_KEY);
	const tamperedRow = { ...makeMemRow({ cardId: 'card-tampered' }), cardId: 'card-tampered-edited' };
	const badAdapterRow = makeMemRow({ cardId: 'card-bad-adapter', adapter: 'rogue-agent' });
	const protoKeys = ['__proto__', 'constructor', 'prototype'];
	const protoRows = [
		makeMemRow({ cardId: 'card-p1', adapter: protoKeys[0] }),
		makeMemRow({ cardId: protoKeys[1], adapter: 'claude' }),
		makeMemRow({ cardId: protoKeys[2], adapter: 'claude' }),
		makeMemRow({ cardId: 'card-p4', adapter: 'claude', layer: protoKeys[0] }),
	];

	// Write a kit-events.jsonl row with XSS detail to verify HTML escaping on GET / as well.
	fs.writeFileSync(evFile, `${JSON.stringify({ kind: 'build-stage', at: '2026-12-29T10:30:00.000Z', buildKey: 'V264', stage: 'S1', detail: xssPayload })}\n`, 'utf8');

	const lines = [
		validRow,
		xssRow,
		badHmacRow,
		tamperedRow,
		badAdapterRow,
		...protoRows,
	].map((r) => JSON.stringify(r)).join('\n') + '\n';
	fs.writeFileSync(activePath, lines, 'utf8');

	const ctrl = createBoardServer(ws.root, { common: ws.common, memoryKey: TEST_KEY, pollMs: 0, pingMs: 0 });
	try {
		const { port } = await listenLoopback(ctrl);

		const snapRes = await httpRequest({ port, reqPath: '/api/snapshot', headers: { Host: `127.0.0.1:${port}` } });
		assert.equal(snapRes.status, 200);
		assert.equal(snapRes.headers['content-type'], 'application/json; charset=utf-8');
		assert.equal(snapRes.headers['x-content-type-options'], 'nosniff');
		assert.equal(snapRes.headers['content-security-policy'], BOARD_CSP_HEADER);
		assert.equal(snapRes.body.includes(fakeVal), false, 'raw secret must never appear in snapshot');
		assert.equal(snapRes.body.includes('alice'), false, 'raw host path must never appear in snapshot');

		const reader = createMemoryFeedReader({ repoRoot: ws.root, commonDir: ws.common, key: TEST_KEY });
		const res = reader.poll();
		assert.equal(res.ok, true);
		assert.equal(res.rows.length, 3, 'validRow, xssRow, and card-p4 (with proto layer ignored) pass');
		assert.equal(res.totalRejected, 6, 'badHmac + tampered + badAdapter + 3 proto adapter/cardId rows rejected');

		// Verify null-prototype maps (Object.create(null)) and zero prototype pollution.
		for (const map of [res.counts.byKind, res.counts.byAdapter, res.counts.byLayer, res.counts.byCardId]) {
			assert.equal(Object.getPrototypeOf(map), null, 'count map must be Object.create(null)');
			for (const pk of protoKeys) {
				assert.equal(Object.prototype.hasOwnProperty.call(map, pk), false, `proto key ${pk} must not be stored`);
			}
		}

		// Verify secret & host path scrubbing on verified row.
		const rScrub = res.rows.find((r) => r.cardId === 'card-scrub');
		assert.ok(rScrub);
		assert.equal(rScrub.reason.includes(fakeVal), false);
		assert.ok(rScrub.reason.includes('[redacted]'));
		assert.equal(rScrub.turnId.includes('alice'), false);
		assert.equal(rScrub.turnId, '<path>');
		assert.equal(rScrub.sessionId.includes('alice'), false);
		assert.equal(rScrub.sessionId, '<path>');

		// Verify scrubBoardValue strips proto keys into null-prototype object.
		const scrubbedObj = scrubBoardValue({ ok: 'yes', [protoKeys[1]]: 'bad', secret: fakeVal });
		assert.equal(Object.getPrototypeOf(scrubbedObj), null);
		assert.equal(Object.prototype.hasOwnProperty.call(scrubbedObj, protoKeys[1]), false);
		assert.equal(scrubbedObj.secret, '[redacted]');

		// Verify XSS payload in rendered HTML (GET / and renderHtml) is HTML-escaped.
		const htmlRes = await httpRequest({ port, reqPath: '/', headers: { Host: `127.0.0.1:${port}` } });
		assert.equal(htmlRes.status, 200);
		assert.equal(htmlRes.body.includes(xssPayload), false, 'raw XSS payload must be escaped in HTML');
		assert.ok(htmlRes.body.includes('&lt;script&gt;alert(&quot;xss&quot;)&lt;/script&gt;'));
		const directHtml = renderHtml(buildSummary(ws.root));
		assert.equal(directHtml.includes(xssPayload), false);

		// Hardlink (nlink > 1) on mem-events.jsonl -> fail-closed.
		const hardLink = path.join(ws.dir, 'mem-adv-hardlink.jsonl');
		fs.linkSync(activePath, hardLink);
		const hardRes = readMemoryFeed({ repoRoot: ws.root, commonDir: ws.common, key: TEST_KEY });
		assert.equal(hardRes.ok, false);
		assert.equal(hardRes.streamFault, 'HARDLINK_REJECTED');
		assert.deepEqual(hardRes.rows, []);
		fs.unlinkSync(hardLink);

		// Symlink (or directory junction on non-admin Windows) -> fail-closed.
		const extFile = path.join(ws.dir, 'external-mem.jsonl');
		fs.writeFileSync(extFile, `${JSON.stringify(validRow)}\n`, 'utf8');
		fs.unlinkSync(activePath);
		const linked = createLinkOrJunction(extFile, activePath, ws.dir, 'mem-events.jsonl');
		if (linked.mode === 'symlink') {
			const symRes = readMemoryFeed({ repoRoot: ws.root, commonDir: ws.common, key: TEST_KEY });
			assert.equal(symRes.ok, false);
			assert.equal(symRes.streamFault, 'SYMLINK_REJECTED');
			assert.deepEqual(symRes.rows, []);
		} else {
			// Replace kit-memory dir with a Windows junction to test hasSymlinkAncestor rejection.
			fs.rmSync(ws.memDir, { recursive: true, force: true });
			const realMemTarget = path.join(ws.dir, 'real-mem-target');
			fs.mkdirSync(realMemTarget, { recursive: true });
			fs.writeFileSync(path.join(realMemTarget, 'mem-events.jsonl'), `${JSON.stringify(validRow)}\n`, 'utf8');
			fs.symlinkSync(realMemTarget, ws.memDir, 'junction');
			const juncRes = readMemoryFeed({ repoRoot: ws.root, commonDir: ws.common, key: TEST_KEY });
			assert.equal(juncRes.ok, false);
			assert.equal(juncRes.streamFault, 'SYMLINK_REJECTED');
			assert.deepEqual(juncRes.rows, []);
			fs.unlinkSync(ws.memDir);
			fs.mkdirSync(ws.memDir, { recursive: true });
		}

		// board.memoryTab: "off" disables feed cleanly (even with key: null).
		fs.writeFileSync(path.join(ws.root, 'kit.config.json'), JSON.stringify({ board: { memoryTab: 'off' } }) + '\n', 'utf8');
		const offRes = readMemoryFeed({ repoRoot: ws.root, commonDir: ws.common, key: null });
		assert.equal(offRes.ok, true);
		assert.equal(offRes.enabled, false);
		assert.equal(offRes.streamFault, null);
		assert.deepEqual(offRes.rows, []);
	} finally {
		await closeBoardCtrl(ctrl);
		rmSafe(ws.dir);
	}
});

// why: catches broken #132 dashboardSurface resolution across t3/os/auto, T3 host env, KIT_NO_DASHBOARD, CI, and headless modes
test('5. #132 T3 iframe / dashboardSurface probe: t3|os|auto, T3 host env, no isTTY gate, KIT_NO_DASHBOARD=1, headless/CI, and /api/snapshot', async () => {
	const wsAuto = makeTempWorkspace('board-sse-surf-auto-');
	const wsT3 = makeTempWorkspace('board-sse-surf-t3-', { config: { dashboardSurface: 't3' } });
	const wsOs = makeTempWorkspace('board-sse-surf-os-', { config: { dashboardSurface: 'os' } });
	const ctrl = createBoardServer(wsAuto.root, {
		common: wsAuto.common,
		memoryKey: TEST_KEY,
		pollMs: 0,
		pingMs: 0,
		env: { T3CODE_DESKTOP_HOST_SCOPE: '1', T3CODE_IFRAME: '1', SystemRoot: 'C:\\Windows' },
		platform: 'win32',
	});
	try {
		assert.equal(dashboardSurface(wsAuto.root), 'auto');
		assert.equal(dashboardSurface(wsT3.root), 't3');
		assert.equal(dashboardSurface(wsOs.root), 'os');

		// Auto + T3 host env + iframe flag -> resolved: 't3', gatedOnTty: false.
		const pT3Iframe = probeDashboardSurface(wsAuto.root, {
			platform: 'win32',
			url: 'http://127.0.0.1:4718/',
			env: { T3CODE_DESKTOP_HOST_SCOPE: '1', T3CODE_IFRAME: '1', SystemRoot: 'C:\\Windows' },
		});
		assert.equal(pT3Iframe.configured, 'auto');
		assert.equal(pT3Iframe.resolved, 't3');
		assert.equal(pT3Iframe.t3HostDetected, true);
		assert.equal(pT3Iframe.iframeSupported, true);
		assert.equal(pT3Iframe.gatedOnTty, false);
		assert.equal(pT3Iframe.loopbackOnly, true);

		// Auto + T3 host env without iframe flag -> detects T3 host, launches OS browser without requiring TTY.
		const pT3Os = probeDashboardSurface(wsAuto.root, {
			platform: 'win32',
			url: 'http://127.0.0.1:4718/',
			env: { T3CODE_DESKTOP_HOST_SCOPE: '1', SystemRoot: 'C:\\Windows' },
		});
		assert.equal(pT3Os.t3HostDetected, true);
		assert.equal(pT3Os.osLaunchAvailable, true);
		assert.equal(pT3Os.resolved, 'os');
		assert.equal(pT3Os.reason, 'auto_os_in_t3_host');
		assert.equal(pT3Os.gatedOnTty, false);

		// Configured dashboardSurface: 't3'.
		const pCfgT3 = probeDashboardSurface(wsT3.root, {
			platform: 'linux',
			url: 'http://127.0.0.1:4718/',
			env: { T3_THREAD_ID: 'thread-123' },
		});
		assert.equal(pCfgT3.configured, 't3');
		assert.equal(pCfgT3.resolved, 't3');
		assert.equal(pCfgT3.t3HostDetected, true);
		assert.equal(pCfgT3.gatedOnTty, false);

		// Configured dashboardSurface: 'os' with desktop display (no TTY needed).
		const pCfgOs = probeDashboardSurface(wsOs.root, {
			platform: 'linux',
			url: 'http://127.0.0.1:4718/',
			env: { DISPLAY: ':0' },
		});
		assert.equal(pCfgOs.configured, 'os');
		assert.equal(pCfgOs.resolved, 'os');
		assert.equal(pCfgOs.osLaunchAvailable, true);
		assert.equal(pCfgOs.gatedOnTty, false);

		// KIT_NO_DASHBOARD=1 overrides all surfaces.
		const pNoDash = probeDashboardSurface(wsT3.root, {
			platform: 'win32',
			url: 'http://127.0.0.1:4718/',
			env: { KIT_NO_DASHBOARD: '1', T3CODE_DESKTOP_HOST_SCOPE: '1', T3CODE_IFRAME: '1', SystemRoot: 'C:\\Windows' },
		});
		assert.equal(pNoDash.disabledByEnv, true);
		assert.equal(pNoDash.resolved, 'none');
		assert.equal(pNoDash.reason, 'kit_no_dashboard');

		// CI detection suppresses launch.
		const pCi = probeDashboardSurface(wsAuto.root, {
			platform: 'linux',
			url: 'http://127.0.0.1:4718/',
			env: { CI: 'true', DISPLAY: ':0' },
		});
		assert.equal(pCi.isCi, true);
		assert.equal(pCi.osLaunchAvailable, false);
		assert.equal(pCi.resolved, 'none');
		assert.equal(pCi.reason, 'ci');

		// Headless Linux detection (no DISPLAY / WAYLAND_DISPLAY / iframe).
		const pHeadless = probeDashboardSurface(wsAuto.root, {
			platform: 'linux',
			url: 'http://127.0.0.1:4718/',
			env: {},
		});
		assert.equal(pHeadless.headless, true);
		assert.equal(pHeadless.osLaunchAvailable, false);
		assert.equal(pHeadless.resolved, 'none');
		assert.equal(pHeadless.reason, 'headless');

		// dashboardSurface probe via /api/snapshot.
		const { port } = await listenLoopback(ctrl);
		const snapRes = await httpRequest({ port, reqPath: '/api/snapshot', headers: { Host: `127.0.0.1:${port}` } });
		assert.equal(snapRes.status, 200);
		const snap = JSON.parse(snapRes.body);
		assert.equal(snap.dashboardSurface.configured, 'auto');
		assert.equal(snap.dashboardSurface.resolved, 't3');
		assert.equal(snap.dashboardSurface.t3HostDetected, true);
		assert.equal(snap.dashboardSurface.iframeSupported, true);
		assert.equal(snap.dashboardSurface.gatedOnTty, false);
		assert.equal(snap.dashboardSurface.loopbackOnly, true);
	} finally {
		await closeBoardCtrl(ctrl);
		rmSafe(wsAuto.dir);
		rmSafe(wsT3.dir);
		rmSafe(wsOs.dir);
	}
});
