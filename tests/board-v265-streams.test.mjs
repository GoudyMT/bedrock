// Intake #229-C3b (v2.6.6 Unit U6): live /api/snapshot and SSE /api/stream integration tests
// for all 7 STREAM_READER_DESCRIPTORS (agents, build, sweep, ci, release, drift, scorecard),
// gapTelemetry, and driftDetail: schemaVersion: 1, stream filtering, single-pass live-snapshot
// parity, 0 'exploring', honest [GAP]s, secret/path scrubbing, and 0 leaked handles.
// Pure ASCII, static ES imports only, loopback 127.0.0.1:0, isolated workspace sandbox only.
import { test } from './harness.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import kitTemp from '../project/.claude/kit-temp.cjs';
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

function makeWorkspace(prefix = 'board-v265-') {
	const rootEnv = process.env.KIT_TEST_SANDBOX_ROOT;
	const rawDir = typeof rootEnv === 'string' && rootEnv.trim() !== ''
		? (fs.mkdirSync(rootEnv, { recursive: true }), fs.mkdtempSync(path.join(rootEnv, prefix)))
		: kitTemp.makeTemp(prefix);
	const dir = fs.realpathSync.native(rawDir);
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

function sandboxOpts(ws) {
	return {
		common: ws.common,
		kitToolsDir: path.join(ws.dir, 'kit-tools'),
		homeDir: ws.dir,
	};
}

function makeCountingFs(counts) {
	const track = (target) => {
		const full = path.resolve(String(target));
		counts[full] = (counts[full] || 0) + 1;
	};
	return {
		lstatSync: (...args) => fs.lstatSync(...args),
		statSync: (...args) => fs.statSync(...args),
		readlinkSync: (...args) => fs.readlinkSync(...args),
		realpathSync: fs.realpathSync,
		openSync: (target, ...rest) => {
			track(target);
			return fs.openSync(target, ...rest);
		},
		readFileSync: (target, ...rest) => {
			track(target);
			return fs.readFileSync(target, ...rest);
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
			const waitFor = (pred, timeoutMs = 6000) => {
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
		...sandboxOpts(ws),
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
		assert.equal(snap.streams.drift.slippedThrough, snap.driftDetail.findings.recurringCount);
		assert.equal(snap.streams.drift.slippedThrough, 1);
		assert.equal(snap.streams.drift.gaps.slippedThrough, false);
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
test('buildBoardSnapshot reads the 7 shared live logs once (single-pass parity between streamReaders and gapTelemetry)', async () => {
	const ws = makeWorkspace('board-v265-parity-');
	const nowMs = Date.parse('2026-12-30T12:10:00.000Z');
	seedLiveLogs(ws, nowMs);
	let ctrl = null;
	let sse = null;
	try {
		const openCounts = Object.create(null);
		const snap = buildBoardSnapshot(ws.root, {
			...sandboxOpts(ws),
			nowMs,
			fs: makeCountingFs(openCounts),
		});

		const expectedSinglePass = [
			...LIVE_LOG_BASENAMES.map((file) => path.resolve(ws.common, file)),
			path.resolve(ws.common, 'kit-guard-open.log'),
			path.resolve(ws.root, 'docs', 'ledger', 'findings.jsonl'),
			path.resolve(ws.root, 'docs', 'ledger', 'asks.jsonl'),
			path.resolve(ws.root, 'docs', 'ledger', 'runs.jsonl'),
		];
		for (const full of expectedSinglePass) {
			assert.equal(openCounts[full], 1, `expected single-pass read (1 open) for ${full}, got ${openCounts[full]}`);
		}
		assert.ok((openCounts[path.resolve(ws.common, 'kit-drift-observations.jsonl')] || 0) <= 1);

		// Parity between streamReaders, gapTelemetry, and driftDetail from the shared live-snapshot.
		assert.equal(snap.streams.agents.activeLeaseCount, 1);
		assert.equal(snap.gapTelemetry.blindReviewers.activeReviewerLeases, 1);
		assert.equal(snap.streamReaders.streams.agents.activeLeaseCount, snap.gapTelemetry.blindReviewers.activeReviewerLeases);
		assert.equal(snap.streams.build.activeLaneCount, 1);
		assert.equal(snap.gapTelemetry.dagRollover.activeLanes.length, 1);
		assert.equal(snap.streamReaders.streams.build.activeLaneCount, snap.gapTelemetry.dagRollover.activeLanes.length);
		assert.equal(snap.streams.sweep.totalEntries, 1);
		assert.equal(snap.gapTelemetry.blindReviewers.approvalCount, 1);
		assert.equal(snap.streamReaders.streams.sweep.totalEntries, snap.gapTelemetry.blindReviewers.approvalCount);
		assert.equal(snap.streamReaders.streams.drift.stoppedAutomatically.totalRows, snap.driftDetail.guardOpen.totalRows);
		assert.equal(snap.streamReaders.streams.drift.ledgerCounts.asks, snap.gapTelemetry.needsYouPasskey.totalAsks);
		assert.deepEqual(snap.streams.ci.mergeGate.armedPrs, [124]);
		assert.equal(snap.streams.ci.fixRounds.fixRoundCount, 1);
		assert.equal(snap.streams.drift.planExpansions.count, 1);
		assert.equal(snap.streams.scorecard.totalRuns, 1);
		assert.equal(JSON.stringify(snap).toLowerCase().includes('exploring'), false);

		// Verify single-pass holds on pollOnce() as well.
		const pollCounts = Object.create(null);
		ctrl = createBoardServer(ws.root, {
			...sandboxOpts(ws),
			pollMs: 0,
			pingMs: 0,
			nowMs,
			fs: makeCountingFs(pollCounts),
		});
		const { port } = await listenLoopback(ctrl);
		sse = await openSseClient({ port, reqPath: '/api/stream', headers: { Host: `127.0.0.1:${port}` } });
		assert.equal(sse.status, 200);
		const pScrub = ctrl.pollOnce();
		assert.ok(pScrub && pScrub.streamsSent > 0, 'pollOnce must broadcast v2.6.6 streams');
		for (const full of expectedSinglePass) {
			assert.equal(pollCounts[full], 1, `pollOnce expected single-pass read (1 open) for ${full}, got ${pollCounts[full]}`);
		}
		assert.ok((pollCounts[path.resolve(ws.common, 'kit-drift-observations.jsonl')] || 0) <= 1);
	} finally {
		if (sse) sse.close();
		await closeCtrl(ctrl);
		rmSafe(ws.dir);
	}
});

// why: catches broken SSE /api/stream?streams=... filtering, missing v2.6.6 stream broadcasts, or leaked clients on close
test('SSE /api/stream?streams=... publishes all 9 v2.6.6 streams with schemaVersion 1 and strict stream filtering', async () => {
	const ws = makeWorkspace('board-v265-sse-');
	const nowMs = Date.parse('2026-12-30T12:10:00.000Z');
	seedLiveLogs(ws, nowMs);

	const ctrl = createBoardServer(ws.root, {
		...sandboxOpts(ws),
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
		assert.equal(cGapDrift.headers['content-security-policy'], BOARD_CSP_HEADER);
		assert.equal(cAll.headers['content-security-policy'], BOARD_CSP_HEADER);
		assert.equal(ctrl.registry.getStats().activeClients, 3, 'all 3 SSE clients must be active before first pollOnce');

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

		// Re-check filtered buffers after cAll observed the new ci frame to prove zero leaked streams.
		assert.deepEqual(
			[...new Set(parseSseFrames(cReaders.getBuffer()).map((f) => f.payload.stream))].sort(),
			['agents', 'drift'],
		);
		assert.deepEqual(
			[...new Set(parseSseFrames(cGapDrift.getBuffer()).map((f) => f.payload.stream))].sort(),
			['driftDetail', 'gapTelemetry'],
		);

		// Disconnect clients while server is still running and verify registry drops activeClients to 0.
		assert.equal(ctrl.registry.getStats().activeClients, 3);
		cReaders.close();
		cGapDrift.close();
		cAll.close();
		cReaders = null;
		cGapDrift = null;
		cAll = null;
		for (let i = 0; i < 40 && ctrl.registry.getStats().activeClients > 0; i += 1) {
			await new Promise((r) => setTimeout(r, 25));
		}
		assert.equal(ctrl.registry.getStats().activeClients, 0, 'disconnecting all SSE clients must drop activeClients to 0 while server runs');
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
	const atLeak = new Date(nowMs - 5000).toISOString();
	fs.appendFileSync(
		path.join(ws.common, 'kit-events.jsonl'),
		[
			JSON.stringify({ kind: 'build-stage', at: atLeak, buildKey: 'v2.6.6', stage: 'W3', detail: `leak-build ${fakeSecret} ${fakeHostPath}` }),
			JSON.stringify({ kind: 'spawn', at: atLeak, unit: 'U6', role: 'builder', id: 'scrub-agent', msg: `leak-agent ${fakeSecret} ${fakeHostPath}` }),
		].join('\n') + '\n',
		'utf8',
	);
	fs.appendFileSync(
		path.join(ws.common, 'kit-guard-open.log'),
		`${JSON.stringify({ at: atLeak, hook: 'edit-fence', kind: 'deny', cause: `leak-guard ${fakeSecret} ${fakeHostPath}`, file: fakeHostPath, wouldDeny: true })}\n`,
		'utf8',
	);
	fs.appendFileSync(
		path.join(ws.common, 'kit-drift-observations.jsonl'),
		`${JSON.stringify({ at: atLeak, mode: 'watch', path: fakeHostPath, staleSha: true, dupRead: false, rotate: false })}\n`,
		'utf8',
	);

	const ctrl = createBoardServer(ws.root, {
		...sandboxOpts(ws),
		pollMs: 0,
		pingMs: 0,
		nowMs,
	});
	let sse = null;
	try {
		const { port } = await listenLoopback(ctrl);
		sse = await openSseClient({
			port,
			reqPath: '/api/stream?streams=build,agents,drift,driftDetail',
			headers: { Host: `127.0.0.1:${port}` },
		});
		assert.equal(sse.status, 200);
		const pScrub = ctrl.pollOnce();
		assert.ok(pScrub && pScrub.streamsSent > 0, 'pollOnce must broadcast v2.6.6 streams');
		const sseBuf = await sse.waitFor(
			(s) => s.includes('event: stream:build')
				&& s.includes('event: stream:agents')
				&& s.includes('event: stream:drift')
				&& s.includes('event: stream:driftDetail'),
		);
		assert.equal(sseBuf.includes(fakeSecret), false, 'raw secret must never appear on SSE stream');
		assert.equal(sseBuf.includes('secretuser'), false, 'raw host path must never appear on SSE stream');

		const snapRes = await httpRequest({ port, reqPath: '/api/snapshot', headers: { Host: `127.0.0.1:${port}` } });
		assert.equal(snapRes.status, 200);
		assert.equal(snapRes.body.includes(fakeSecret), false, 'raw secret must never appear on /api/snapshot');
		assert.equal(snapRes.body.includes('secretuser'), false, 'raw host path must never appear on /api/snapshot');

		// Positive scrub controls: planted rows were actually ingested and appear in scrubbed form across build, agents, drift, driftDetail.
		const snap = JSON.parse(snapRes.body);
		const buildJson = JSON.stringify(snap.streams.build);
		const agentsJson = JSON.stringify(snap.streams.agents);
		const driftJson = JSON.stringify(snap.streams.drift);
		const driftDetailJson = JSON.stringify(snap.driftDetail);
		assert.ok(buildJson.includes('leak-build'), 'planted build row must be ingested');
		assert.ok(agentsJson.includes('leak-agent'), 'planted agents row must be ingested');
		assert.ok(driftJson.includes('leak-guard'), 'planted drift guard row must be ingested');
		assert.ok(driftDetailJson.includes('leak-guard'), 'planted driftDetail guard row must be ingested');
		assert.ok(driftDetailJson.includes('[outside-repo]/private.pem'), 'planted driftDetail host path must be normalized to [outside-repo]/private.pem');
	} finally {
		if (sse) sse.close();
		await closeCtrl(ctrl);
		assert.equal(ctrl.server.listening, false);
		assert.equal(ctrl.registry.getStats().closed, true);
		rmSafe(ws.dir);
	}
});


// why: catches SSE dedupe drift when nowMs advances or broadcast storms when a 2nd SSE client connects
test('pollOnce SSE dedupe holds across advancing nowMs and 2nd client connect does not re-broadcast unchanged streams', async () => {
	const ws = makeWorkspace('board-v265-dedupe-');
	const nowMs = Date.parse('2026-12-30T12:10:00.000Z');
	seedLiveLogs(ws, nowMs);

	const ctrl = createBoardServer(ws.root, {
		common: ws.common,
		kitToolsDir: path.join(ws.dir, 'kit-tools'),
		homeDir: ws.dir,
		pollMs: 0,
		pingMs: 0,
		nowMs,
		currentPrDir: 'v2.6.6',
	});
	let c1 = null;
	let c2 = null;
	try {
		const { port } = await listenLoopback(ctrl);
		c1 = await openSseClient({ port, reqPath: '/api/stream', headers: { Host: `127.0.0.1:${port}` } });
		assert.equal(c1.status, 200);
		assert.equal(ctrl.registry.getStats().activeClients, 1);

		const p1 = ctrl.pollOnce({ nowMs });
		assert.ok(p1.streamsSent > 0);
		await c1.waitFor((s) => ALL_V266_STREAMS.every((id) => s.includes(`event: stream:${id}`)));
		const c1FramesAfterP1 = parseSseFrames(c1.getBuffer()).length;

		// Advancing nowMs without file changes must emit 0 duplicate SSE frames (R5.F1).
		const pAdvance = ctrl.pollOnce({ nowMs: nowMs + 15000 });
		assert.equal(pAdvance.streamsSent, 0, 'advancing nowMs with unchanged files must produce 0 SSE broadcasts');

		// Connecting a 2nd SSE client must send initial frames ONLY to c2, NOT re-broadcast to c1 (R5.F7).
		c2 = await openSseClient({ port, reqPath: '/api/stream?streams=agents,drift', headers: { Host: `127.0.0.1:${port}` } });
		assert.equal(c2.status, 200);
		assert.equal(ctrl.registry.getStats().activeClients, 2);

		const p2 = ctrl.pollOnce({ nowMs: nowMs + 20000 });
		assert.equal(p2.streamsSent, 2, 'only the 2 filtered initial frames for c2 should be sent');
		await c2.waitFor((s) => s.includes('event: stream:agents') && s.includes('event: stream:drift'));

		// Trigger a real change on ci so c1 flushes; verify c1 never received duplicate agents/drift frames.
		fs.appendFileSync(path.join(ws.common, 'kit-merge-gate.log'), `${new Date(nowMs + 25000).toISOString()} DISARMED 124\n`, 'utf8');
		ctrl.pollOnce({ nowMs: nowMs + 25000 });
		await c1.waitFor((s) => s.includes('"armedPrs":[]'));

		const c1Frames = parseSseFrames(c1.getBuffer());
		const c1AgentsCount = c1Frames.filter((f) => f.payload.stream === 'agents').length;
		assert.equal(c1AgentsCount, 1, 'c1 must not receive duplicate agents frame when c2 connects');
		assert.ok(c1Frames.length === c1FramesAfterP1 + 1, 'c1 should only receive the single mutated ci stream');
	} finally {
		if (c1) c1.close();
		if (c2) c2.close();
		await closeCtrl(ctrl);
		rmSafe(ws.dir);
	}
});

// why: catches unset visuals scope leaking into gapTelemetry or buildV266Streams exceptions crashing /api/snapshot
test('buildBoardSnapshot propagates unset visualsScope fail-closed and catches buildV266Streams faults with v266Fault', () => {
	const ws = makeWorkspace('board-v265-fault-');
	const nowMs = Date.parse('2026-12-30T12:10:00.000Z');
	try {
		// Unset visuals scope (no VERSION, no currentPrDir): gapTelemetry.prVisuals must fail closed with visuals: [].
		const visFile = path.join(ws.root, 'docs', 'visuals', 'v2.6.6', 'chart.svg');
		fs.mkdirSync(path.dirname(visFile), { recursive: true });
		fs.writeFileSync(visFile, '<svg xmlns="http://www.w3.org/2000/svg"><rect width="10" height="10"/></svg>', 'utf8');

		const snapUnset = buildBoardSnapshot(ws.root, {
			common: ws.common,
			kitToolsDir: path.join(ws.dir, 'kit-tools'),
			homeDir: ws.dir,
			nowMs,
		});
		assert.equal(snapUnset.visualsScope, null);
		assert.deepEqual(snapUnset.gapTelemetry.prVisuals.visuals, []);
		assert.equal(snapUnset.gapTelemetry.prVisuals.scopeUnset, true);
		assert.ok(snapUnset.gapTelemetry.prVisuals.gapReason.includes('[GAP]'));

		// Fault inside buildV266Streams must be caught with static v266Fault while preserving summary/idle/memory/stream/dashboardSurface.
		const faultOpts = {
			common: ws.common,
			kitToolsDir: path.join(ws.dir, 'kit-tools'),
			homeDir: ws.dir,
			nowMs,
		};
		Object.defineProperty(faultOpts, 'visuals', {
			enumerable: true,
			get() { throw new Error('injected v266 fault'); },
		});
		const snapFault = buildBoardSnapshot(ws.root, faultOpts);
		assert.equal(snapFault.ok, true);
		assert.equal(snapFault.v266Fault, 'V266_STREAMS_FAULT');
		assert.deepEqual(snapFault.streams, {});
		assert.equal(snapFault.streamReaders, null);
		assert.equal(snapFault.gapTelemetry, null);
		assert.equal(snapFault.driftDetail, null);
		assert.equal(snapFault.ownerAct, null);
		assert.equal(snapFault.visualsScope, null);
		assert.ok(snapFault.summary && typeof snapFault.summary === 'object');
		assert.ok(snapFault.stream && typeof snapFault.stream === 'object');
		assert.ok(snapFault.dashboardSurface && typeof snapFault.dashboardSurface === 'object');
	} finally {
		rmSafe(ws.dir);
	}
});

// why: catches duplicate disk reads of guard log / ledgers or unclosed drift.slippedThrough in buildV266Streams
test('buildV266Streams reads guard log and ledgers single-pass and closes drift.slippedThrough from driftDetail', () => {
	const ws = makeWorkspace('board-v265-singlepass-');
	const nowMs = Date.parse('2026-12-30T12:10:00.000Z');
	seedLiveLogs(ws, nowMs);
	try {
		const byPath = Object.create(null);
		const track = (target) => {
			const k = path.resolve(String(target));
			byPath[k] = (byPath[k] || 0) + 1;
		};
		const countingFs = {
			lstatSync: (...a) => fs.lstatSync(...a),
			statSync: (...a) => fs.statSync(...a),
			readlinkSync: (...a) => fs.readlinkSync(...a),
			realpathSync: fs.realpathSync,
			openSync: (target, ...rest) => { track(target); return fs.openSync(target, ...rest); },
			readFileSync: (target, ...rest) => { track(target); return fs.readFileSync(target, ...rest); },
			fstatSync: (...a) => fs.fstatSync(...a),
			readSync: (...a) => fs.readSync(...a),
			closeSync: (...a) => fs.closeSync(...a),
		};

		const snap = buildBoardSnapshot(ws.root, {
			common: ws.common,
			kitToolsDir: path.join(ws.dir, 'kit-tools'),
			homeDir: ws.dir,
			nowMs,
			fs: countingFs,
		});

		const expectedOnce = [
			...LIVE_LOG_BASENAMES.map((f) => path.resolve(ws.common, f)),
			path.resolve(ws.common, 'kit-guard-open.log'),
			path.resolve(ws.root, 'docs', 'ledger', 'findings.jsonl'),
			path.resolve(ws.root, 'docs', 'ledger', 'asks.jsonl'),
			path.resolve(ws.root, 'docs', 'ledger', 'runs.jsonl'),
		];
		for (const full of expectedOnce) {
			assert.equal(byPath[full], 1, `expected exactly 1 read of ${full}, got ${byPath[full]}`);
		}
		const obsPath = path.resolve(ws.common, 'kit-drift-observations.jsonl');
		assert.ok((byPath[obsPath] || 0) <= 1, `expected <= 1 read of ${obsPath}, got ${byPath[obsPath]}`);

		// drift.slippedThrough must be closed from driftDetail.findings.recurringCount.
		assert.equal(snap.streams.drift.slippedThrough, snap.driftDetail.findings.recurringCount);
		assert.equal(snap.streams.drift.slippedThrough, 1);
		assert.equal(snap.streams.drift.gaps.slippedThrough, false);

		// Cross-unit parity directly comparing streamReaders vs gapTelemetry and driftDetail.
		assert.equal(snap.streamReaders.streams.agents.activeLeaseCount, snap.gapTelemetry.blindReviewers.activeReviewerLeases);
		assert.equal(snap.streamReaders.streams.build.activeLaneCount, snap.gapTelemetry.dagRollover.activeLanes.length);
		assert.equal(snap.streamReaders.streams.sweep.totalEntries, snap.gapTelemetry.blindReviewers.approvalCount);
		assert.equal(snap.streamReaders.streams.drift.stoppedAutomatically.totalRows, snap.driftDetail.guardOpen.totalRows);
		assert.equal(snap.streamReaders.streams.drift.ledgerCounts.asks, snap.gapTelemetry.needsYouPasskey.totalAsks);
	} finally {
		rmSafe(ws.dir);
	}
});

// why: catches invalid SSE stream queries (unknown slug, empty, duplicates, over-long) or foreign Host acceptance
test('SSE /api/stream rejects unknown, empty, duplicate, and over-long stream queries and foreign Host', async () => {
	const ws = makeWorkspace('board-v265-ssequeries-');
	const ctrl = createBoardServer(ws.root, {
		common: ws.common,
		kitToolsDir: path.join(ws.dir, 'kit-tools'),
		homeDir: ws.dir,
		pollMs: 0,
		pingMs: 0,
	});
	try {
		const { port } = await listenLoopback(ctrl);
		const longList = Array.from({ length: 21 }, (_, i) => `agents`).join(',');
		const badQueries = [
			'/api/stream?streams=notARealStream',
			'/api/stream?streams=',
			'/api/stream?stream=',
			'/api/stream?streams=agents,agents',
			`/api/stream?streams=${longList}`,
			'/api/stream?streams=agents,bad/slug',
		];
		for (const reqPath of badQueries) {
			const res = await httpRequest({ port, reqPath, headers: { Host: `127.0.0.1:${port}` } });
			assert.equal(res.status, 400, `${reqPath} must return 400, got ${res.status}`);
			assert.equal(JSON.parse(res.body).error, 'INVALID_STREAM', `${reqPath} error code`);
		}

		const foreign = await httpRequest({ port, reqPath: '/api/stream', headers: { Host: 'evil.example:4718' } });
		assert.equal(foreign.status, 403);
	} finally {
		await closeCtrl(ctrl);
		rmSafe(ws.dir);
	}
});

// why: catches crashes on empty workspace, corrupt JSONL, symlinked/hardlinked logs, oversize logs, or stuck gap fields
test('v2.6.6 streams handle empty workspace, corrupt JSONL, symlink/hardlink, oversize logs, and gap flip cleanly', () => {
	const ws = makeWorkspace('board-v265-failmodes-');
	const nowMs = Date.parse('2026-12-30T12:10:00.000Z');
	try {
		// 1. Empty workspace: no throw, schemaVersion 1, documented gaps.
		const emptySnap = buildBoardSnapshot(ws.root, {
			common: ws.common,
			kitToolsDir: path.join(ws.dir, 'kit-tools'),
			homeDir: ws.dir,
			nowMs,
		});
		assert.equal(emptySnap.ok, true);
		assert.equal(emptySnap.schemaVersion, BOARD_SCHEMA_VERSION);
		assert.ok(emptySnap.streams && emptySnap.streams.scorecard, 'emptySnap.streams.scorecard must exist');
		assert.equal(emptySnap.streams.scorecard.totalRuns, 0);
		assert.equal(emptySnap.streams.scorecard.shadowTrial, null);
		assert.equal(emptySnap.streams.scorecard.gaps.shadowTrial, true);

		// 2. Corrupt JSONL line is skipped/counted non-fatally.
		fs.writeFileSync(
			path.join(ws.common, 'kit-events.jsonl'),
			'{not-json\n' + JSON.stringify({ kind: 'fence-expand', at: new Date(nowMs - 1000).toISOString(), file: 'user/kit-tools/board.mjs' }) + '\n',
			'utf8',
		);
		const corruptSnap = buildBoardSnapshot(ws.root, {
			common: ws.common,
			kitToolsDir: path.join(ws.dir, 'kit-tools'),
			homeDir: ws.dir,
			nowMs,
		});
		assert.equal(corruptSnap.ok, true);
		assert.equal(corruptSnap.streams.drift.planExpansions.count, 1);
		assert.ok(corruptSnap.streams.drift.skippedLines >= 1);

		// 3. Hardlinked log is refused fail-closed.
		const evPath = path.join(ws.common, 'kit-events.jsonl');
		const hardAlias = path.join(ws.dir, 'events-hardlink.jsonl');
		fs.linkSync(evPath, hardAlias);
		const hardSnap = buildBoardSnapshot(ws.root, {
			common: ws.common,
			kitToolsDir: path.join(ws.dir, 'kit-tools'),
			homeDir: ws.dir,
			nowMs,
		});
		assert.equal(hardSnap.ok, true);
		assert.equal(hardSnap.streams.drift.symlinkBlocked, true);
		fs.unlinkSync(hardAlias);

		// 4. Oversize log is capped/truncated cleanly.
		const bigLine = JSON.stringify({ kind: 'build-stage', at: new Date(nowMs - 1000).toISOString(), detail: 'x'.repeat(200) }) + '\n';
		fs.writeFileSync(evPath, bigLine.repeat(3000), 'utf8');
		const overSnap = buildBoardSnapshot(ws.root, {
			common: ws.common,
			kitToolsDir: path.join(ws.dir, 'kit-tools'),
			homeDir: ws.dir,
			nowMs,
		});
		assert.equal(overSnap.ok, true);
		assert.equal(overSnap.streams.build.truncated, true);

		// 5. Gap field flips non-null once source data (shadowRows) exists.
		const flipSnap = buildBoardSnapshot(ws.root, {
			common: ws.common,
			kitToolsDir: path.join(ws.dir, 'kit-tools'),
			homeDir: ws.dir,
			nowMs,
			streamReadersOpts: {
				shadowRows: [{ run: 'v2.6.6', clean: true, hookFault: false, canary: false }],
			},
		});
		assert.ok(flipSnap.streams.scorecard.shadowTrial !== null);
		assert.equal(flipSnap.streams.scorecard.gaps.shadowTrial, false);
	} finally {
		rmSafe(ws.dir);
	}
});
