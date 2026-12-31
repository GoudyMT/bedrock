import { test } from './harness.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import crypto from 'node:crypto';
import kitTemp from '../project/.claude/kit-temp.cjs';
import {
	BOARD_CSP_HEADER,
	buildSummary,
	createBoardServer,
	renderHtml,
} from '../user/kit-tools/board.mjs';

const TEST_KEY = Buffer.alloc(32, 0x4b);

function makeTempWorkspace(prefix) {
	const dir = fs.realpathSync.native(kitTemp.makeTemp(prefix));
	const root = path.join(dir, 'repo');
	const common = path.join(root, '.git');
	fs.mkdirSync(common, { recursive: true });
	return { dir, root, common };
}

function rmSafe(dir) {
	try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ }
}

function listenLoopback(ctrl) {
	return new Promise((resolve, reject) => {
		ctrl.server.once('error', reject);
		ctrl.server.listen(0, '127.0.0.1', () => {
			ctrl.server.off('error', reject);
			const addr = ctrl.server.address();
			resolve({ host: addr.address, port: addr.port });
		});
	});
}

function closeCtrl(ctrl) {
	if (!ctrl) return Promise.resolve();
	return ctrl.close();
}

function httpRequest({ port, reqPath = '/', method = 'GET', headers = {} }) {
	return new Promise((resolve, reject) => {
		const req = http.request({
			host: '127.0.0.1',
			port,
			path: reqPath,
			method,
			headers: { Connection: 'close', ...headers },
		}, (res) => {
			let body = '';
			res.setEncoding('utf8');
			res.on('data', (chunk) => { body += chunk; });
			res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body }));
		});
		req.setTimeout(5000, () => req.destroy(new Error(`HTTP timeout for ${method} ${reqPath}`)));
		req.on('error', reject);
		req.end();
	});
}

function extractInlineScript(html) {
	const openTag = html.indexOf('<script>');
	const closeTag = openTag >= 0 ? html.indexOf('</script>', openTag + 8) : -1;
	assert.ok(openTag >= 0 && closeTag > openTag, 'inline script block must exist');
	return html.slice(openTag + 8, closeTag);
}

// why: guards the owner's locked v2.7.0 contract: catches broken v2.7.0 GET / rendering, missing 7-tab shell, Build eval pill, Agent Feed drawer, Memory C1 copy, or unsafe HTML/URLs
test('GET / renders v2.7.0 7-tab dashboard with Build eval pill, Agent Feed drawer, Memory C1, 0 innerHTML, and 0 external URLs', async (t) => {
	const ws = makeTempWorkspace('board-v270-ui-');
	const ctrl = createBoardServer(ws.root, {
		common: ws.common,
		memoryKey: TEST_KEY,
		pollMs: 0,
		pingMs: 0,
	});
	t.after(async () => {
		await closeCtrl(ctrl);
		rmSafe(ws.dir);
	});

	const { port } = await listenLoopback(ctrl);
	const res = await httpRequest({ port, reqPath: '/', headers: { Host: `127.0.0.1:${port}` } });
	assert.equal(res.status, 200);
	assert.equal(res.headers['content-type'], 'text/html; charset=utf-8');
	assert.ok(res.body.startsWith('<!doctype html>'), 'GET / must return HTML5 doctype');

	for (const tabId of ['build', 'sweep', 'ci', 'release', 'drift', 'scorecard', 'memory']) {
		assert.ok(res.body.includes(`data-tab="${tabId}"`), `missing tab button for ${tabId}`);
		assert.ok(res.body.includes(`data-tab-panel="${tabId}"`), `missing tab panel for ${tabId}`);
	}

	assert.ok(res.body.includes('Build eval'), 'top bar must include Build eval pill');
	assert.ok(res.body.includes('data-drawer="agent-feed"'), 'HTML must include #242 Agent Feed drawer');
	assert.ok(res.body.includes('data-drawer-open="agent-feed"'), 'tab bar must include Agent Feed drawer button');
	assert.ok(res.body.includes('Contributed'), 'Tab 7 Memory must include #230 C1 Contributed column');
	assert.ok(res.body.includes('Reused'), 'Tab 7 Memory must include #230 C1 Reused column');
	assert.ok(res.body.includes('Writes L3 only'), 'Tab 7 Memory must include Curator Writes L3 only label');

	assert.equal(res.body.includes('innerHTML'), false, 'v2.7.0 HTML and inline script must have 0 innerHTML');
	assert.equal(/https?:\/\//i.test(res.body), false, 'v2.7.0 HTML must contain 0 external URLs');

	const tabRes = await httpRequest({
		port,
		reqPath: '/?tab=memory&filter=all',
		headers: { Host: `127.0.0.1:${port}` },
	});
	assert.equal(tabRes.status, 200);
	assert.ok(tabRes.body.includes('data-active-tab="memory"'), 'query ?tab=memory must set active tab');
});

// why: guards the owner's locked v2.7.0 contract: catches CSP drift, wrong sha256 hash order, missing connect-src self, or re-introduced frame-ancestors none
test('Content-Security-Policy matches BOARD_CSP_HEADER with dual script-src hashes, img-src self, connect-src self, and no frame-ancestors none', async (t) => {
	const ws = makeTempWorkspace('board-v270-csp-');
	const ctrl = createBoardServer(ws.root, {
		common: ws.common,
		memoryKey: TEST_KEY,
		pollMs: 0,
		pingMs: 0,
	});
	t.after(async () => {
		await closeCtrl(ctrl);
		rmSafe(ws.dir);
	});

	assert.ok(BOARD_CSP_HEADER.includes("img-src 'self'"), 'CSP must include img-src self');
	assert.ok(BOARD_CSP_HEADER.includes("connect-src 'self'"), 'CSP must include connect-src self');
	assert.equal(BOARD_CSP_HEADER.includes('frame-ancestors'), false, 'CSP must omit frame-ancestors none for T3 iframe');

	const scriptMatch = BOARD_CSP_HEADER.match(/script-src 'sha256-([A-Za-z0-9+/=]+)' 'sha256-([A-Za-z0-9+/=]+)'/);
	assert.ok(scriptMatch, `BOARD_CSP_HEADER must contain dual script-src sha256 hashes: ${BOARD_CSP_HEADER}`);

	const legacyHtml = renderHtml(buildSummary(ws.root));
	const legacyHash = crypto.createHash('sha256').update(extractInlineScript(legacyHtml), 'utf8').digest('base64');
	assert.equal(scriptMatch[1], legacyHash, 'first script-src hash must match legacy INLINE_SCRIPT_HASH');

	const { port } = await listenLoopback(ctrl);
	const res = await httpRequest({ port, reqPath: '/', headers: { Host: `127.0.0.1:${port}` } });
	assert.equal(res.status, 200);
	assert.equal(res.headers['content-security-policy'], BOARD_CSP_HEADER);
	assert.equal(res.headers['x-content-type-options'], 'nosniff');

	const v270Hash = crypto.createHash('sha256').update(extractInlineScript(res.body), 'utf8').digest('base64');
	assert.equal(scriptMatch[2], v270Hash, 'second script-src hash must match V270_SCRIPT_HASH');
});

// why: guards the owner's locked v2.7.0 contract: catches unwired agentFeed, stageGrades, or memory.contributions on GET /api/snapshot
test('GET /api/snapshot includes streams.agentFeed, live streams.scorecard.stageGrades, and memory.contributions', async (t) => {
	const ws = makeTempWorkspace('board-v270-snap-');
	fs.writeFileSync(
		path.join(ws.common, 'kit-events.jsonl'),
		`${JSON.stringify({
			kind: 'build-stage',
			at: '2026-12-30T12:00:00.000Z',
			buildKey: 'v2.7.0',
			stage: 'Build',
			detail: 'Wave 4 unit U11 active',
		})}\n`,
		'utf8',
	);
	const busDir = path.join(ws.common, 'kit-bus');
	fs.mkdirSync(busDir, { recursive: true });
	fs.writeFileSync(
		path.join(busDir, 'events.jsonl'),
		`${JSON.stringify({
			id: 'ev-u11-1',
			at: '2026-12-30T12:01:00.000Z',
			from: 'lead',
			to: 'hub',
			cls: 'C1',
			key: 'decision:u11',
			msg: 'Wave 4 final wire-in ready for review',
		})}\n`,
		'utf8',
	);

	const ctrl = createBoardServer(ws.root, {
		common: ws.common,
		memoryKey: TEST_KEY,
		pollMs: 0,
		pingMs: 0,
	});
	t.after(async () => {
		await closeCtrl(ctrl);
		rmSafe(ws.dir);
	});

	const { port } = await listenLoopback(ctrl);
	const res = await httpRequest({ port, reqPath: '/api/snapshot', headers: { Host: `127.0.0.1:${port}` } });
	assert.equal(res.status, 200);
	assert.equal(res.headers['content-security-policy'], BOARD_CSP_HEADER);

	const snap = JSON.parse(res.body);
	assert.equal(snap.ok, true);
	assert.ok(snap.streams && snap.streams.agentFeed && typeof snap.streams.agentFeed === 'object');
	assert.equal(snap.streams.agentFeed.stream, 'agentFeed');
	assert.equal(snap.streams.agentFeed.readOnly, true);
	assert.equal(snap.streams.agentFeed.items.length, 1);
	assert.equal(snap.streams.agentFeed.openDecisionsCount, 1);

	assert.ok(snap.streams.scorecard && snap.streams.scorecard.stageGrades, 'stageGrades must be populated');
	assert.equal(snap.streams.scorecard.stageGrades.buildKey, 'v2.7.0');

	assert.ok(snap.memory && typeof snap.memory === 'object');
	assert.equal(
		Object.prototype.hasOwnProperty.call(snap.memory, 'contributions'),
		true,
		'memory.contributions property must exist on snapshot',
	);
	assert.ok(
		snap.memory.contributions === null || typeof snap.memory.contributions === 'object',
		'memory.contributions must be an object or null',
	);

	// Live streams.* adapter check: verify seeded server populates Build lanes, Agents rail, KPIs, and Build eval on GET /
	const nowMs = Date.now();
	const iso = (s) => new Date(nowMs + s * 1000).toISOString();
	fs.mkdirSync(path.join(ws.root, 'docs', 'ledger'), { recursive: true });
	fs.writeFileSync(path.join(ws.common, 'kit-lane-state.json'), JSON.stringify({
		epoch: 2,
		lanes: {
			L1: { lane: 'L1', role: 'builder', units: 2, files: ['user/kit-tools/board-ui.mjs'], status: 'done' },
			L2: { lane: 'L2', role: 'builder', units: 1, files: ['user/kit-tools/agent-feed.mjs'], status: 'active' },
		},
	}) + '\n', 'utf8');
	fs.writeFileSync(path.join(ws.common, 'kit-leases.json'), JSON.stringify({
		leases: [{ id: 'lead-v270', role: 'lead', unit: 'U11', session: 'sess-lead', expiresAt: iso(1800), expiresAtMs: nowMs + 1800000 }],
	}) + '\n', 'utf8');
	fs.writeFileSync(path.join(ws.common, 'kit-spend-state.json'), JSON.stringify({
		run: 'v2.7.0', runSpawns: 11, usdRun: 1.42, apiUsdRun: 0.84, subEqUsdRun: 0.58,
	}) + '\n', 'utf8');
	fs.writeFileSync(path.join(ws.root, 'docs', 'ledger', 'runs.jsonl'), [
		JSON.stringify({ ver: '2.6.6', build: '2.6.6', ts: '2026-12-30T13:44:00Z', evRef: 'EVT-0847', cleanRun: true, streak: 6, apiUsd: 0.96, subEqUsd: 0.62, exp: 0 }),
		JSON.stringify({ ver: '2.7.0', build: '2.7.0', ts: '2026-12-30T23:06:00Z', evRef: 'EVT-0852', cleanRun: true, streak: 7, apiUsd: 0.84, subEqUsd: 0.58, exp: 0 }),
	].join('\n') + '\n', 'utf8');

	const htmlRes = await httpRequest({ port, reqPath: '/?tab=build', headers: { Host: `127.0.0.1:${port}` } });
	assert.equal(htmlRes.status, 200);
	assert.equal(htmlRes.body.includes('No agents yet'), false, 'Agents rail must populate from live streams.agents');
	assert.equal(htmlRes.body.includes('Waiting for first Stage 0 event'), false, 'Build tab must populate from live streams.build');
	assert.equal(htmlRes.body.includes('$1.42'), true, 'Cost KPI must reflect live spendState usdRun');
});

// why: guards the owner's locked v2.7.0 contract: read-only GET-only dashboard server and v2.7.0 CSP header on 405 responses
test('POST / and POST /api/snapshot return 405 Method Not Allowed (strictly read-only)', async (t) => {
	assert.equal(BOARD_CSP_HEADER.includes("connect-src 'self'"), true);
	const ws = makeTempWorkspace('board-v270-ro-');
	const ctrl = createBoardServer(ws.root, {
		common: ws.common,
		memoryKey: TEST_KEY,
		pollMs: 0,
		pingMs: 0,
	});
	t.after(async () => {
		await closeCtrl(ctrl);
		rmSafe(ws.dir);
	});

	const { port } = await listenLoopback(ctrl);
	const postRoot = await httpRequest({ port, method: 'POST', reqPath: '/', headers: { Host: `127.0.0.1:${port}` } });
	assert.equal(postRoot.status, 405);
	assert.equal(postRoot.headers.allow, 'GET');

	const postSnap = await httpRequest({ port, method: 'POST', reqPath: '/api/snapshot', headers: { Host: `127.0.0.1:${port}` } });
	assert.equal(postSnap.status, 405);
	assert.equal(postSnap.headers.allow, 'GET');
});
