// Intake #229-C3b (v2.6.6 Unit U6): live /api/snapshot and SSE /api/stream integration tests
// for all 7 STREAM_READER_DESCRIPTORS (agents, build, sweep, ci, release, drift, scorecard),
// gapTelemetry, and driftDetail: schemaVersion: 1, stream filtering, single-pass live-snapshot
// parity, 0 'exploring', honest [GAP]s, secret/path scrubbing, and 0 leaked handles.
// Pure ASCII, static ES imports only, loopback 127.0.0.1:0, KIT_TEST_SANDBOX_ROOT only.
import { test } from './harness.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import {
	BOARD_CSP_HEADER,
	BOARD_SCHEMA_VERSION,
	buildBoardSnapshot,
	createBoardServer,
} from '../user/kit-tools/board.mjs';

const READER_STREAM_IDS = Object.freeze(['agents', 'build', 'sweep', 'ci', 'release', 'drift', 'scorecard']);
const ALL_V266_STREAMS = Object.freeze([...READER_STREAM_IDS, 'gapTelemetry', 'driftDetail']);
const LIVE_LOG_BASENAMES = Object.freeze([
	'kit-events.jsonl',
	'kit-leases.json',
	'kit-sweep-approvals.jsonl',
	'kit-lane-state.json',
	'kit-spend-state.json',
	'kit-merge-gate.log',
	'kit-fix-rounds.jsonl',
]);

function sandboxBase() {
	const root = process.env.KIT_TEST_SANDBOX_ROOT;
	if (typeof root === 'string' && root.trim() !== '') {
		fs.mkdirSync(root, { recursive: true });
		return root;
	}
	return os.tmpdir();
}

function makeWorkspace(prefix = 'board-v265-') {
	const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(sandboxBase(), prefix)));
	const root = path.join(dir, 'repo');
	const common = path.join(dir, 'common');
	fs.mkdirSync(path.join(root, 'docs', 'ledger'), { recursive: true });
	fs.mkdirSync(path.join(root, 'docs', 'builds'), { recursive: true });
	fs.mkdirSync(common, { recursive: true });
	return { dir, root, common };
}

function rmSafe(dir) {
	try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* ignore cleanup */ }
}

function seedLiveLogs(ws, nowMs) {
	const futureIso = new Date(nowMs + 600000).toISOString();
	const at1 = new Date(nowMs - 120000).toISOString();
	const at2 = new Date(nowMs - 60000).toISOString();

	fs.writeFileSync(path.join(ws.root, 'VERSION'), '2.6.6\n', 'utf8');
	fs.writeFileSync(path.join(ws.root, 'kit.config.json'), JSON.stringify({
		leadEditFence: 'shadow',
		board: { cleanRunStreakTarget: 10 },
	}) + '\n', 'utf8');

	fs.writeFileSync(path.join(ws.common, 'kit-events.jsonl'), [
		JSON.stringify({ kind: 'lease', at: at1, unit: 'U6', role: 'checker', msg: 'acquire checker-u6' }),
		JSON.stringify({ kind: 'spawn', at: at1, unit: 'U6', role: 'builder', msg: 'build U6' }),
		JSON.stringify({ kind: 'build-stage', at: at2, buildKey: 'v2.6.6', stage: 'W3', src: 'unit', detail: 'wave3' }),
		JSON.stringify({ kind: 'fence-expand', at: at2, file: 'user/kit-tools/board.mjs' }),
	].join('\n') + '\n', 'utf8');

	fs.writeFileSync(path.join(ws.common, 'kit-leases.json'), JSON.stringify({
		leases: [
			{ id: 'checker-u6', role: 'checker', unit: 'U6', session: 'sess-u6', expiresAt: futureIso, expiresAtMs: nowMs + 600000 },
		],
	}) + '\n', 'utf8');

	fs.writeFileSync(path.join(ws.common, 'kit-sweep-approvals.jsonl'), [
		JSON.stringify({ time: at1, kind: 'decision', decision: 'approved', tier: 'security', agents: 2, head: 'c357e6cb' }),
	].join('\n') + '\n', 'utf8');

	fs.writeFileSync(path.join(ws.common, 'kit-lane-state.json'), JSON.stringify({
		epoch: 2,
		lanes: {
			L1: { lane: 'L1', role: 'builder', units: 1, files: ['user/kit-tools/board.mjs'], status: 'active' },
		},
		flushHistory: [],
	}) + '\n', 'utf8');

	fs.writeFileSync(path.join(ws.common, 'kit-spend-state.json'), JSON.stringify({
		run: 'v2.6.6',
		runSpawns: 3,
		usdRun: 1.25,
		apiUsdRun: 0.75,
		subEqUsdRun: 0.50,
		heads: { 'builder-u6': 1 },
	}) + '\n', 'utf8');

	fs.writeFileSync(path.join(ws.common, 'kit-merge-gate.log'), `${at2} ARMED https://example.invalid/o/r/pull/124 c357e6cb\n`, 'utf8');

	fs.writeFileSync(path.join(ws.common, 'kit-fix-rounds.jsonl'), [
		JSON.stringify({ at: at2, kind: 'fixRound', runId: 'run-1', attempt: 1, limit: 2, source: 'sweep' }),
	].join('\n') + '\n', 'utf8');

	fs.writeFileSync(path.join(ws.common, 'kit-guard-open.log'), [
		JSON.stringify({ at: at2, hook: 'edit-fence', kind: 'deny', cause: 'outside unit lock', wouldDeny: true }),
	].join('\n') + '\n', 'utf8');

	fs.writeFileSync(path.join(ws.common, 'kit-drift-observations.jsonl'), [
		JSON.stringify({ at: at2, mode: 'watch', path: 'user/kit-tools/board.mjs', staleSha: true, dupRead: false, rotate: false }),
	].join('\n') + '\n', 'utf8');

	// Valid ledger rows for findings, asks, and runs.
	const findings = [
		{ ver: 1, build: '2.6.5', ts: '2026-12-28T10:00:00Z', id: 'f-1', rootId: 'csp-header-order', evRef: 'EVT-1', stage: 'sweep', severity: 'high', verdict: 'confirmed', count: 1 },
		{ ver: 1, build: '2.6.6', ts: '2026-12-30T10:00:00Z', id: 'f-2', rootId: 'csp-header-order', evRef: 'EVT-2', stage: 'sweep', severity: 'high', verdict: 'confirmed', count: 1 },
	];
	fs.writeFileSync(path.join(ws.root, 'docs', 'ledger', 'findings.jsonl'), findings.map((r) => JSON.stringify(r)).join('\n') + '\n', 'utf8');

	const asks = [
		{ ver: '2.6.6', build: '2.6.6', ts: '2026-12-30T10:05:00Z', id: 'a-1', evRef: 'EVT-3', kind: 'owner-act', count: 1, askSha256: 'a'.repeat(64), rootCause: 'manual owner approval required before gate passkey step' },
	];
	fs.writeFileSync(path.join(ws.root, 'docs', 'ledger', 'asks.jsonl'), asks.map((r) => JSON.stringify(r)).join('\n') + '\n', 'utf8');

	const runs = [
		{ ver: '2.6.5', build: '2.6.5', ts: '2026-12-28T12:00:00Z', evRef: 'EVT-0', cleanRun: true, streak: 3, apiUsd: 0.5, subEqUsd: 0.5, exp: 0 },
	];
	fs.writeFileSync(path.join(ws.root, 'docs', 'ledger', 'runs.jsonl'), runs.map((r) => JSON.stringify(r)).join('\n') + '\n', 'utf8');
}

function makeCountingFs(counts) {
	return {
		lstatSync: (...args) => fs.lstatSync(...args),
		statSync: (...args) => fs.statSync(...args),
		readlinkSync: (...args) => fs.readlinkSync(...args),
		realpathSync: fs.realpathSync,
		openSync: (target, ...rest) => {
			const base = path.basename(String(target));
			counts[base] = (counts[base] || 0) + 1;
			return fs.openSync(target, ...rest);
		},
		fstatSync: (...args) => fs.fstatSync(...args),
		readSync: (...args) => fs.readSync(...args),
		closeSync: (...args) => fs.closeSync(...args),
	};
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

async function closeCtrl(ctrl) {
	if (!ctrl) return;
	await new Promise((resolve) => {
		try { ctrl.close(() => resolve()); } catch { resolve(); }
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
			if (String(res.headers['content-type'] || '').toLowerCase().startsWith('text/event-stream')) {
				try { req.destroy(); } catch { /* ignore */ }
				try { res.destroy(); } catch { /* ignore */ }
				resolve({ status: res.statusCode, headers: res.headers, body: '' });
				return;
			}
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
		const req = http.request({
			host: '127.0.0.1',
			port,
			method: 'GET',
			path: reqPath,
			headers: { Accept: 'text/event-stream', ...headers },
		}, (res) => {
			res.setEncoding('utf8');
			let buffer = '';
			const waiters = [];
			const notify = () => {
				for (let i = waiters.length - 1; i >= 0; i -= 1) {
					if (waiters[i].pred(buffer)) {
						const w = waiters.splice(i, 1)[0];
						clearTimeout(w.timer);
						w.resolve(buffer);
					}
				}
			};
			res.on('data', (chunk) => {
				buffer += chunk;
				notify();
			});
			res.on('end', notify);
			res.on('close', notify);
			const waitFor = (pred, timeoutMs = 4000) => {
				if (pred(buffer)) return Promise.resolve(buffer);
				return new Promise((resW, rejW) => {
					const timer = setTimeout(() => {
						const idx = waiters.findIndex((x) => x.resolve === resW);
						if (idx >= 0) waiters.splice(idx, 1);
						rejW(new Error(`SSE timeout; buffer=${JSON.stringify(buffer.slice(0, 300))}`));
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
				getBuffer: () => buffer,
				waitFor,
				close,
			});
		});
		req.on('error', reject);
		req.end();
	});
}

function parseSseFrames(raw) {
	const frames = [];
	for (const block of String(raw || '').split('\n\n')) {
		const trimmed = block.trim();
		if (!trimmed || trimmed.startsWith(':')) continue;
		let event = 'message';
		let data = '';
		for (const line of trimmed.split('\n')) {
			if (line.startsWith('event:')) event = line.slice(6).trim();
			else if (line.startsWith('data:')) data += line.slice(5).trim();
		}
		if (!data) continue;
		frames.push({ event, payload: JSON.parse(data) });
	}
	return frames;
}

// why: catches missing stream descriptors, schemaVersion drift, broken honest GAPs, or exploring strings in /api/snapshot
test('/api/snapshot exposes all 7 stream readers, gapTelemetry, and driftDetail with schemaVersion 1, honest GAPs, and 0 exploring', async () => {
	const ws = makeWorkspace('board-v265-snap-');
	const nowMs = Date.parse('2026-12-30T12:10:00.000Z');
	seedLiveLogs(ws, nowMs);

	const ctrl = createBoardServer(ws.root, {
		common: ws.common,
		pollMs: 0,
		pingMs: 0,
		nowMs,
		currentPrDir: 'v2.6.6',
	});
	try {
		const { port } = await listenLoopback(ctrl);
		const res = await httpRequest({ port, reqPath: '/api/snapshot', headers: { Host: `127.0.0.1:${port}` } });
		assert.equal(res.status, 200);
		assert.equal(res.headers['content-security-policy'], BOARD_CSP_HEADER);
		assert.equal(res.body.toLowerCase().includes('exploring'), false, 'snapshot must never emit exploring');

		const snap = JSON.parse(res.body);
		assert.equal(snap.ok, true);
		assert.equal(snap.schemaVersion, BOARD_SCHEMA_VERSION);
		assert.ok(snap.summary && typeof snap.summary === 'object');
		assert.ok(snap.stream && typeof snap.stream === 'object');
		assert.ok(snap.dashboardSurface && typeof snap.dashboardSurface === 'object');

		// All 7 stream readers + gapTelemetry + driftDetail exposed under streams and top-level fields.
		assert.ok(snap.streamReaders && snap.streamReaders.schemaVersion === 1 && snap.streamReaders.readOnly === true);
		assert.ok(snap.streams && typeof snap.streams === 'object');
		for (const id of ALL_V266_STREAMS) {
			assert.ok(snap.streams[id] && typeof snap.streams[id] === 'object', `missing stream ${id} on snapshot.streams`);
			assert.equal(snap.streams[id].schemaVersion, 1, `stream ${id} must carry schemaVersion 1`);
		}
		for (const id of READER_STREAM_IDS) {
			assert.deepEqual(snap.streams[id], snap.streamReaders.streams[id]);
			assert.equal(snap.streams[id].readOnly, true);
		}
		assert.deepEqual(snap.streams.gapTelemetry, snap.gapTelemetry);
		assert.deepEqual(snap.streams.driftDetail, snap.driftDetail);

		// Honest [GAP]s preserved cleanly across readers and gapTelemetry.
		assert.equal(snap.streams.agents.gaps.perAgentTelemetry, true);
		assert.equal(snap.streams.sweep.gaps.pauseIntegrity, true);
		assert.equal(snap.streams.release.postmerge, null);
		assert.equal(snap.streams.release.recallStatus, null);
		assert.equal(snap.streams.drift.slippedThrough, null);
		assert.equal(snap.streams.scorecard.shadowTrial, null);
		assert.equal(snap.streams.scorecard.stageGrades, null);
		assert.equal(snap.gapTelemetry.readOnly, true);
		assert.equal(snap.gapTelemetry.method, 'GET');
		assert.equal(snap.gapTelemetry.prVisuals.gap, true);
		assert.deepEqual(snap.gapTelemetry.prVisuals.prs, []);
		assert.equal(snap.gapTelemetry.liveEta.gap, true);

		// driftDetail recurrence grouping wired cleanly.
		assert.equal(snap.driftDetail.findings.recurringCount, 1);
		assert.equal(snap.driftDetail.findings.groups[0].repeatLabel, 'Repeat 2x');
		assert.equal(snap.driftDetail.asks.groups[0].repeatLabel, null);
		assert.equal(snap.driftDetail.driftObservations.counts.staleSha, 1);
		assert.equal(snap.driftDetail.guardOpen.totalRows, 1);
	} finally {
		await closeCtrl(ctrl);
		assert.equal(ctrl.server.listening, false);
		assert.equal(ctrl.registry.getStats().closed, true);
		rmSafe(ws.dir);
	}
});

// why: catches duplicate disk reads of the 7 shared live logs or number drift between stream-readers and gap-telemetry
test('buildBoardSnapshot reads the 7 shared live logs once (single-pass parity between streamReaders and gapTelemetry)', () => {
	const ws = makeWorkspace('board-v265-parity-');
	const nowMs = Date.parse('2026-12-30T12:10:00.000Z');
	seedLiveLogs(ws, nowMs);
	try {
		const openCounts = Object.create(null);
		const snap = buildBoardSnapshot(ws.root, {
			common: ws.common,
			nowMs,
			fs: makeCountingFs(openCounts),
		});

		for (const file of LIVE_LOG_BASENAMES) {
			assert.equal(openCounts[file], 1, `expected single-pass read (1 open) for ${file}, got ${openCounts[file]}`);
		}

		// Parity between streamReaders and gapTelemetry from the shared live-snapshot.
		assert.equal(snap.streams.agents.activeLeaseCount, 1);
		assert.equal(snap.gapTelemetry.blindReviewers.activeReviewerLeases, 1);
		assert.equal(snap.streams.build.activeLaneCount, 1);
		assert.equal(snap.gapTelemetry.dagRollover.activeLanes.length, 1);
		assert.equal(snap.streams.sweep.totalEntries, 1);
		assert.equal(snap.gapTelemetry.blindReviewers.approvalCount, 1);
		assert.deepEqual(snap.streams.ci.mergeGate.armedPrs, [124]);
		assert.equal(snap.streams.ci.fixRounds.fixRoundCount, 1);
		assert.equal(snap.streams.drift.planExpansions.count, 1);
		assert.equal(snap.streams.scorecard.totalRuns, 1);
		assert.equal(JSON.stringify(snap).toLowerCase().includes('exploring'), false);
	} finally {
		rmSafe(ws.dir);
	}
});

// why: catches broken SSE /api/stream?streams=... filtering, missing v2.6.6 stream broadcasts, or leaked clients on close
test('SSE /api/stream?streams=... publishes all 9 v2.6.6 streams with schemaVersion 1 and strict stream filtering', async () => {
	const ws = makeWorkspace('board-v265-sse-');
	const nowMs = Date.parse('2026-12-30T12:10:00.000Z');
	seedLiveLogs(ws, nowMs);

	const ctrl = createBoardServer(ws.root, {
		common: ws.common,
		pollMs: 0,
		pingMs: 0,
		nowMs,
		currentPrDir: 'v2.6.6',
	});
	let cReaders = null;
	let cGapDrift = null;
	let cAll = null;
	try {
		const { port } = await listenLoopback(ctrl);

		// Invalid streams query must fail closed with 400 INVALID_STREAM.
		const badRes = await httpRequest({
			port,
			reqPath: '/api/stream?streams=agents,bad/slug',
			headers: { Host: `127.0.0.1:${port}` },
		});
		assert.equal(badRes.status, 400);
		assert.equal(JSON.parse(badRes.body).error, 'INVALID_STREAM');

		cReaders = await openSseClient({
			port,
			reqPath: '/api/stream?streams=agents,drift',
			headers: { Host: `127.0.0.1:${port}` },
		});
		cGapDrift = await openSseClient({
			port,
			reqPath: '/api/stream?streams=gapTelemetry,driftDetail',
			headers: { Host: `127.0.0.1:${port}` },
		});
		cAll = await openSseClient({
			port,
			reqPath: '/api/stream',
			headers: { Host: `127.0.0.1:${port}` },
		});
		assert.equal(cReaders.status, 200);
		assert.equal(cGapDrift.status, 200);
		assert.equal(cAll.status, 200);
		assert.equal(cReaders.headers['content-security-policy'], BOARD_CSP_HEADER);

		const p1 = ctrl.pollOnce();
		assert.ok(p1.streamsSent > 0, 'pollOnce must publish v2.6.6 streams to connected clients');

		await cReaders.waitFor((s) => s.includes('event: stream:agents') && s.includes('event: stream:drift'));
		await cGapDrift.waitFor((s) => s.includes('event: stream:gapTelemetry') && s.includes('event: stream:driftDetail'));
		await cAll.waitFor((s) => ALL_V266_STREAMS.every((id) => s.includes(`event: stream:${id}`)));

		const fReaders = parseSseFrames(cReaders.getBuffer());
		assert.deepEqual(
			[...new Set(fReaders.map((f) => f.payload.stream))].sort(),
			['agents', 'drift'],
			'streams=agents,drift client must receive only agents and drift',
		);
		for (const f of fReaders) {
			assert.equal(f.payload.schemaVersion, 1);
			assert.equal(f.payload.data.schemaVersion, 1);
		}

		const fGapDrift = parseSseFrames(cGapDrift.getBuffer());
		assert.deepEqual(
			[...new Set(fGapDrift.map((f) => f.payload.stream))].sort(),
			['driftDetail', 'gapTelemetry'],
			'streams=gapTelemetry,driftDetail client must receive only gapTelemetry and driftDetail',
		);
		for (const f of fGapDrift) {
			assert.equal(f.payload.schemaVersion, 1);
			assert.equal(f.payload.data.schemaVersion, 1);
		}

		const fAll = parseSseFrames(cAll.getBuffer());
		const seenAll = new Set(fAll.map((f) => f.payload.stream));
		for (const id of ALL_V266_STREAMS) {
			assert.equal(seenAll.has(id), true, `unfiltered SSE client missing stream ${id}`);
		}
		assert.equal(cAll.getBuffer().toLowerCase().includes('exploring'), false);

		// A second poll with no state change emits 0 duplicate stream broadcasts; mutating merge-gate triggers a new ci frame.
		const pNoop = ctrl.pollOnce();
		assert.equal(pNoop.streamsSent, 0);

		const at3 = new Date(nowMs - 10000).toISOString();
		fs.appendFileSync(path.join(ws.common, 'kit-merge-gate.log'), `${at3} DISARMED 124\n`, 'utf8');
		const pUpdate = ctrl.pollOnce();
		assert.ok(pUpdate.streamsSent > 0);
		await cAll.waitFor((s) => s.includes('"armedPrs":[]'));
	} finally {
		if (cReaders) cReaders.close();
		if (cGapDrift) cGapDrift.close();
		if (cAll) cAll.close();
		await closeCtrl(ctrl);
		assert.equal(ctrl.server.listening, false);
		assert.equal(ctrl.registry.getStats().closed, true);
		assert.equal(ctrl.registry.getStats().activeClients, 0);
		rmSafe(ws.dir);
	}
});

// why: catches secret tokens or host paths leaking across /api/snapshot and SSE /api/stream payloads
test('v2.6.6 streams scrub secrets and host paths across /api/snapshot and SSE /api/stream', async () => {
	const ws = makeWorkspace('board-v265-scrub-');
	const nowMs = Date.parse('2026-12-30T12:10:00.000Z');
	seedLiveLogs(ws, nowMs);

	const fakeSecret = ['ghp_', '9876543210', 'z'.repeat(26)].join('');
	const fakeHostPath = ['C:', 'Users', 'secretuser', 'keys', 'private.pem'].join('\\');
	fs.appendFileSync(
		path.join(ws.common, 'kit-events.jsonl'),
		`${JSON.stringify({ kind: 'build-stage', at: new Date(nowMs - 5000).toISOString(), buildKey: 'v2.6.6', stage: 'W3', detail: `leak ${fakeSecret} ${fakeHostPath}` })}\n`,
		'utf8',
	);

	const ctrl = createBoardServer(ws.root, {
		common: ws.common,
		pollMs: 0,
		pingMs: 0,
		nowMs,
	});
	let sse = null;
	try {
		const { port } = await listenLoopback(ctrl);
		sse = await openSseClient({
			port,
			reqPath: '/api/stream?streams=build',
			headers: { Host: `127.0.0.1:${port}` },
		});
		ctrl.pollOnce();
		const sseBuf = await sse.waitFor((s) => s.includes('event: stream:build'));
		assert.equal(sseBuf.includes(fakeSecret), false, 'raw secret must never appear on SSE stream');
		assert.equal(sseBuf.includes('secretuser'), false, 'raw host path must never appear on SSE stream');

		const snapRes = await httpRequest({ port, reqPath: '/api/snapshot', headers: { Host: `127.0.0.1:${port}` } });
		assert.equal(snapRes.status, 200);
		assert.equal(snapRes.body.includes(fakeSecret), false, 'raw secret must never appear on /api/snapshot');
		assert.equal(snapRes.body.includes('secretuser'), false, 'raw host path must never appear on /api/snapshot');
	} finally {
		if (sse) sse.close();
		await closeCtrl(ctrl);
		assert.equal(ctrl.server.listening, false);
		assert.equal(ctrl.registry.getStats().closed, true);
		rmSafe(ws.dir);
	}
});
