import { test } from './harness.mjs';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import kitTemp from '../project/.claude/kit-temp.cjs';
import * as boardMod from '../user/kit-tools/board.mjs';
import { V270_CLIENT_SCRIPT } from '../user/kit-tools/board-ui.mjs';
const {
	BOARD_CSP_HEADER,
	BOARD_SSE_EVENT_NAMES,
	buildSummary,
	createBoardServer,
	renderHtml,
} = boardMod;

const HERE = path.dirname(fileURLToPath(import.meta.url));
const WORKSPACE_ROOT = path.resolve(HERE, '..');
const TEST_KEY = Buffer.alloc(32, 0x4b);

function makeTempWorkspace(prefix) {
	const dir = fs.realpathSync.native(kitTemp.makeTemp(prefix));
	const root = path.join(dir, 'repo');
	const common = path.join(root, '.git');
	fs.mkdirSync(common, { recursive: true });
	return { dir, root, common };
}

function makeTempGitWorkspace(prefix, branch = 'feat-v271-e2e') {
	const dir = fs.realpathSync.native(kitTemp.makeTemp(prefix));
	const root = path.join(dir, 'repo');
	fs.mkdirSync(root, { recursive: true });
	const init = spawnSync('git', ['init', '-q', '-b', 'main', root], {
		encoding: 'utf8',
		windowsHide: true,
	});
	assert.equal(init.status, 0, `repo init failed: ${init.stderr || init.stdout}`);
	if (branch && branch !== 'main') {
		const sw = spawnSync('git', ['checkout', '-q', '-b', branch], { cwd: root, encoding: 'utf8', windowsHide: true });
		assert.equal(sw.status, 0, `git checkout failed: ${sw.stderr || sw.stdout}`);
	}
	const commit = spawnSync(
		'git',
		['-c', 'user.name=e2e', '-c', 'user.email=e2e@local', '-c', 'commit.gpgsign=false', 'commit', '--allow-empty', '-q', '-m', 'init'],
		{ cwd: root, encoding: 'utf8', windowsHide: true },
	);
	assert.equal(commit.status, 0, `git commit failed: ${commit.stderr || commit.stdout}`);
	const common = fs.realpathSync.native(path.join(root, '.git'));
	const guardHome = path.join(dir, 'guard-home');
	const kitToolsDir = path.join(dir, 'kit-tools-dir');
	fs.mkdirSync(guardHome, { recursive: true });
	fs.mkdirSync(kitToolsDir, { recursive: true });
	return { dir, root, common, guardHome, kitToolsDir };
}

function writeJson(filePath, obj) {
	fs.mkdirSync(path.dirname(filePath), { recursive: true });
	fs.writeFileSync(filePath, `${JSON.stringify(obj)}\n`, 'utf8');
}

function writeJsonl(filePath, rows) {
	fs.mkdirSync(path.dirname(filePath), { recursive: true });
	const text = rows.map((r) => (typeof r === 'string' ? r : JSON.stringify(r))).join('\n');
	fs.writeFileSync(filePath, `${text}\n`, 'utf8');
}

function canonJson(v) {
	if (Array.isArray(v)) return `[${v.map((x) => (x === undefined ? 'null' : canonJson(x))).join(',')}]`;
	if (v !== null && typeof v === 'object') {
		return `{${Object.keys(v).filter((k) => v[k] !== undefined).sort().map((k) => `${JSON.stringify(k)}:${canonJson(v[k])}`).join(',')}}`;
	}
	return JSON.stringify(v === undefined ? null : v);
}

function signMemRow(row, key = TEST_KEY, kid = 'k1') {
	const stamped = { ...row, alg: 'hmac-sha256', kid };
	delete stamped.hmac;
	const hmac = crypto.createHmac('sha256', key).update(canonJson(stamped), 'utf8').digest('hex');
	return { ...stamped, hmac };
}

function recordNameForDir(dir) {
	const full = process.platform === 'win32' ? path.resolve(dir).toLowerCase() : path.resolve(dir);
	const hash = crypto.createHash('sha256').update(full).digest('hex').slice(0, 10);
	return `${full.replace(/[^A-Za-z0-9]/g, '-').slice(0, 100)}-${hash}`;
}

function extractClientSseListeners(script) {
	const found = new Set();
	const re = /\bes\.addEventListener\(\s*['"]([^'"]+)['"]/g;
	let m;
	while ((m = re.exec(script)) !== null) {
		found.add(m[1]);
	}
	return found;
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
			let closed = false;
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
				buffer += chunk;
				notify();
			});
			res.on('end', () => { closed = true; notify(); });
			res.on('close', () => { closed = true; notify(); });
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
				getBuffer: () => buffer,
				isClosed: () => closed,
				waitFor,
				close,
			});
		});
		req.on('error', reject);
		req.end();
	});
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

// why: guards the owner's locked v2.7.1 contract: guards the full v2.7.1 zero-mock live E2E pipeline across all 7 tabs, 3 drawers, CSP/ASCII/no-GAP invariants, and live HTTP SSE frames
test('Zero-Mock 7-Tab + 3-Drawer + Live-SSE E2E over real temp git repo and createBoardServer', async () => {
	const ws = makeTempGitWorkspace('board-v271-e2e-', 'feat-v271-e2e');
	const nowMs = Date.now();
	const iso = (deltaSec) => new Date(nowMs + deltaSec * 1000).toISOString();
	const memDir = path.join(ws.common, 'kit-memory');
	const busDir = path.join(ws.common, 'kit-bus');
	const shadowDir = path.join(ws.common, 'shadow');
	const buildsDir = path.join(ws.root, 'docs', 'builds');
	const ledgerDir = path.join(ws.root, 'docs', 'ledger');
	const visualsDir = path.join(ws.root, 'docs', 'visuals', 'v2.7.1');
	const memDocsDir = path.join(ws.root, 'docs', 'memory');

	// Seed real red-run signing key on disk (loaded by loadSigningKey via claudeHome) and kit-source record (for Kit-repo release checks).
	const guardRecDir = path.join(ws.guardHome, 'kit-guard', recordNameForDir(ws.root));
	fs.mkdirSync(guardRecDir, { recursive: true });
	fs.writeFileSync(path.join(guardRecDir, 'red-run.key'), TEST_KEY);
	writeJson(path.join(ws.kitToolsDir, 'kit-source.json'), {
		sourceRoot: WORKSPACE_ROOT,
		gitCommonDir: ws.common,
	});

	// Root config & VERSION
	fs.writeFileSync(path.join(ws.root, 'VERSION'), '2.7.1\n', 'utf8');
	writeJson(path.join(ws.root, 'kit.config.json'), {
		board: { cleanRunStreakTarget: 10 },
		goldenLine: { mode: 'enforce', rollbackTargets: { keeperEnabled: true, maxPings: 4 } },
		cacheKeeper: { enabled: true, maxPings: 4 },
	});

	// Top half, Agents, Tab 1 Build, and Event Log fixtures
	const evFile = path.join(ws.common, 'kit-events.jsonl');
	writeJsonl(evFile, [
		{ kind: 'build-stage', at: iso(-600), buildKey: 'v2.7.1', stage: 'S0', detail: 'Wave 0 started for v2.7.1 E2E' },
		{ kind: 'build-stage', at: iso(-500), buildKey: 'v2.7.1', stage: 'build', detail: 'Wave 1 build active' },
		{ kind: 'spawn', at: iso(-480), unit: 'U8-E2E', role: 'builder', msg: 'Wire zero-mock E2E suite' },
		{ kind: 'unit-close', at: iso(-420), buildKey: 'v2.7.1', unit: 'U7-MEM', head: '1234567' },
		{ kind: 'fence-expand', at: iso(-360), file: 'user/kit-tools/board-ui.mjs' },
		{ kind: 'check', tool: 'verify-quick', at: iso(-300), status: 'pass', ok: true, msg: 'verify-quick passed' },
		{ kind: 'check', tool: 'coherence-audit', at: iso(-290), status: 'pass', ok: true, msg: 'coherence-audit passed' },
		{ kind: 'check', tool: 'audit', at: iso(-280), status: 'pass', ok: true, msg: 'report audit passed' },
		{ kind: 'build-stage', at: iso(-240), buildKey: 'v2.7.1', stage: 'sweep', detail: 'Sweep stage active' },
		{ kind: 'build-stage', at: iso(-180), buildKey: 'v2.7.1', stage: 'ci', detail: 'CI stage active' },
		{ kind: 'build-stage', at: iso(-120), buildKey: 'v2.7.1', stage: 'release', detail: 'Release stage active' },
		{ kind: 'build-stage', at: iso(-60), buildKey: 'v2.7.1', stage: 'ship', detail: 'Release stage complete' },
	]);
	writeJson(path.join(ws.common, 'kit-lane-state.json'), {
		epoch: 3,
		lanes: {
			L1: { lane: 'L1', role: 'builder', units: 2, files: ['user/kit-tools/board-ui.mjs', 'user/kit-tools/board-ui-memory.mjs'], status: 'done' },
			L2: { lane: 'L2', role: 'builder', units: 1, files: ['tests/board-v270-ui.test.mjs'], status: 'active' },
		},
		flushHistory: [],
	});
	writeJson(path.join(ws.common, 'kit-leases.json'), {
		leases: [
			{ id: 'lead:U8-E2E', role: 'lead', unit: 'U8-E2E', model: 'sonnet', expiresAt: iso(1800), expiresAtMs: nowMs + 1800000 },
			{ id: 'security-reviewer:SW1', role: 'security-reviewer', unit: 'SW1', model: 'opus', expiresAt: iso(1800), expiresAtMs: nowMs + 1800000 },
			{ id: 'fresh-eyes-reviewer:SW2', role: 'fresh-eyes-reviewer', unit: 'SW2', model: 'sonnet', expiresAt: iso(1800), expiresAtMs: nowMs + 1800000 },
			{ id: 'test-quality-reviewer:SW3', role: 'test-quality-reviewer', unit: 'SW3', model: 'haiku', expiresAt: iso(1800), expiresAtMs: nowMs + 1800000 },
		],
	});
	writeJson(path.join(ws.common, 'kit-spend-state.json'), {
		run: 'run-v271-e2e',
		runSpawns: 7,
		usdRun: 2.34,
		apiUsdRun: 1.54,
		subEqUsdRun: 0.8,
		heads: { abc1234: 3 },
	});
	writeJsonl(path.join(ws.common, 'kit-guard-open.log'), [
		{ at: iso(-350), hook: 'edit-fence', cause: 'Blocked out-of-fence edit attempt', wouldDeny: true },
	]);
	writeJsonl(path.join(ws.common, 'kit-guard-latency.log'), [
		{ at: iso(-340), ms: 11 },
		{ at: iso(-330), ms: 19 },
		{ at: iso(-320), ms: 44 },
	]);
	writeJsonl(path.join(ledgerDir, 'runs.jsonl'), [
		{
			ver: '2.7.1',
			build: 'v2.7.1',
			ts: iso(-300),
			evRef: 'EVT-E2E-1',
			cleanRun: true,
			streak: 6,
			repPct: 2.5,
			contractFaults: 0,
			airbags: 0,
			hookP50: 14,
			hookP95: 38,
			kneeMaxPct: 62,
			handoffs: 1,
			apiUsd: 1.54,
			subEqUsd: 0.8,
			subHitPct: 94.5,
			tokTurn: 4200,
			exp: 1,
			asks: 1,
			add: 240,
			del: 80,
		},
	]);
	writeJsonl(path.join(ledgerDir, 'findings.jsonl'), [
		{
			id: 'F-271',
			build: 'v2.7.1',
			ts: iso(-260),
			evRef: 'EVT-E2E-F1',
			stage: 'sweep',
			severity: 'high',
			verdict: 'confirmed',
			rootId: 'R-E2E-SLIP',
			count: 1,
		},
	]);
	writeJsonl(path.join(ledgerDir, 'asks.jsonl'), [
		{
			id: 'A-271',
			build: 'v2.7.1',
			ts: iso(-250),
			evRef: 'EVT-E2E-A1',
			kind: 'approve',
			askSha256: 'a'.repeat(64),
			rootCause: 'Owner release sign-off',
			count: 1,
		},
	]);
	writeJsonl(path.join(ledgerDir, 'list-moves.jsonl'), [
		{
			row: 'M-271',
			field: 'Deferred polish item',
			origin: 'backlog',
			source: 'build-lead',
			time: iso(-240),
			evRef: 'EVT-E2E-M1',
			targetBuild: 'v2.7.2',
		},
	]);

	// Tab 2 Sweep fixtures
	writeJsonl(path.join(ws.common, 'kit-sweep-approvals.jsonl'), [
		{ time: iso(-230), kind: 'decision', tier: 'feature', decision: 'approved', roles: 3, agents: 4 },
		{ time: iso(-200), kind: 'outcome', tier: 'feature', findings: 8, real: 5, duplicates: 3, roles: 3 },
	]);
	writeJson(path.join(ws.common, 'kit-sweep-rules.json'), {
		roles: 3,
		reviewers: 4,
		splitLines: 600,
		callCap: 25,
	});
	fs.mkdirSync(path.join(ws.common, 'kit-sweep-starts', 'abcdef0123456789'), { recursive: true });
	fs.writeFileSync(path.join(ws.common, 'kit-sweep-starts', 'abcdef0123456789', 'security-slot-1'), 'started\n', 'utf8');
	fs.writeFileSync(path.join(ws.common, 'kit-sweep-starts', 'abcdef0123456789', 'fresh-eyes-slot-1'), 'started\n', 'utf8');
	fs.writeFileSync(path.join(ws.common, 'kit-sweep-starts', 'abcdef0123456789', 'test-quality-slot-1'), 'started\n', 'utf8');

	// Tab 3 CI & Tab 4 Release fixtures
	writeJson(path.join(ws.common, 'kit-ci-state.json'), {
		prNumber: 271,
		prTitle: 'v2.7.1 dashboard zero-mock E2E',
		prState: 'open',
		headSha: 'abcdef1234567890',
		elapsedLabel: '11m',
		fixCostUsd: 0.31,
		roundsCount: 2,
		activeRound: {
			number: 2,
			elapsedLabel: '4m',
			costUsd: 0.09,
			checks: [{ title: 'e2e-suite-check', status: 'passed', time: '18s', stateLabel: 'Passed' }],
		},
		priorRounds: [
			{ number: 1, failedCount: 1, elapsedLabel: '7m', costUsd: 0.22, summary: 'Resolved lint warning in round 1' },
		],
		mergeGateChecks: {
			passed: 8,
			checks: [
				{ label: 'Auto-merge not paused', ok: true },
				{ label: 'PR ready & clean checkout', ok: true },
				{ label: 'Repo auto-merge settings on', ok: true },
				{ label: 'CI & branch protection green', ok: true },
				{ label: 'No protected file edits & hooks wired', ok: true },
				{ label: 'Pre-PR review sweep cleared', ok: true },
				{ label: 'PR description passes audit', ok: true },
				{ label: 'Clean history & test integrity', ok: true },
				{ label: 'Safe change class & green main', ok: false },
			],
		},
	});
	writeJsonl(path.join(ws.common, 'kit-release-checks.jsonl'), [
		{ label: 'Build record valid', status: 'passed' },
		{ label: 'Closeout verified', status: 'passed' },
		{ label: 'Tag signed', status: 'active' },
	]);
	writeJson(path.join(ws.common, 'kit-recall-ci-green.json'), {
		applicable: true,
		passed: 4,
		total: 4,
		preflight: 'CI green',
		facts: ['4 of 4 recall checks green'],
	});
	writeJson(path.join(ws.common, 'kit-postmerge-state.json'), {
		passed: 5,
		total: 5,
		elapsedLabel: '3m',
		rows: [{ title: 'Main branch verification', count: '50/50', stateLabel: 'Passed', status: 'passed' }],
	});
	fs.writeFileSync(path.join(ws.common, 'kit-push.log'), `${iso(-90)} refs/tags/v2.7.1 abcdef1234567890\n`, 'utf8');
	writeJson(path.join(buildsDir, '2.7.1.json'), { version: '2.7.1' });
	writeJson(path.join(buildsDir, '2.7.1.closeout.json'), {
		ok: true,
		passed: 6,
		total: 6,
		elapsedLabel: '4m',
		summary: 'Step 6 green E2E',
	});
	writeJsonl(path.join(buildsDir, '2.7.1.cifix.jsonl'), [
		{ round: 1, cause: 'lint', elapsedLabel: '7m', costUsd: 0.22, failedCount: 1, summary: 'Resolved lint warning in round 1' },
	]);
	writeJsonl(
		path.join(shadowDir, 'shadow-evt-0434-dashboard-feed.jsonl'),
		Array.from({ length: 10 }, (_, idx) => ({
			at: iso(-500 + idx * 10),
			ok: true,
			hookFault: false,
			canary: false,
		})),
	);

	// Tab 7 Memory fixtures (L2 repo shelf + HMAC-signed L3 shelf + HMAC-signed mem-events.jsonl)
	writeJsonl(path.join(memDocsDir, 'cards.jsonl'), [
		{
			id: 'l2-repo-card',
			kind: 'recipe',
			class: 'e2e-repo',
			cue: 'Seed full disk fixtures for live board',
			sev: 6,
			trust: 1.2,
			prole: 'builder',
			pprov: 'claude',
		},
	]);
	writeJsonl(path.join(memDir, 'curated-cards.jsonl'), [
		signMemRow({
			id: 'l3-curated-card',
			kind: 'decision',
			class: 'e2e-curated',
			cue: 'Zero-mock E2E verifies all 7 tabs and 3 drawers',
			sev: 7,
			trust: 1.0,
			prole: 'reviewer',
			pprov: 'claude',
		}, TEST_KEY),
	]);
	writeJsonl(path.join(memDir, 'mem-events.jsonl'), [
		signMemRow({
			at: iso(-220),
			kind: 'mem:check',
			sk: '0123456789abcdef',
			adapter: 'claude',
			mode: 'enforce',
			cardId: 'l2-repo-card',
			layer: 'L2',
			role: 'builder',
			score: 7.5,
			bytes: 240,
		}, TEST_KEY),
		signMemRow({
			at: iso(-215),
			kind: 'mem:pull',
			sk: '0123456789abcdef',
			adapter: 'claude',
			mode: 'enforce',
			cardId: 'l2-repo-card',
			layer: 'L2',
			role: 'builder',
			score: 7.5,
			bytes: 240,
		}, TEST_KEY),
		signMemRow({
			at: iso(-210),
			kind: 'mem:use',
			sk: '0123456789abcdef',
			adapter: 'claude',
			mode: 'enforce',
			cardId: 'l2-repo-card',
			layer: 'L2',
			role: 'lead',
			score: 7.5,
			bytes: 240,
		}, TEST_KEY),
		signMemRow({
			at: iso(-205),
			kind: 'mem:use',
			sk: '0123456789abcdef',
			adapter: 'claude',
			mode: 'enforce',
			cardId: 'l3-curated-card',
			layer: 'L3',
			role: 'builder',
			score: 8.1,
			bytes: 310,
		}, TEST_KEY),
		signMemRow({
			at: iso(-190),
			kind: 'mem:dream_done',
			sk: '0123456789abcdef',
			adapter: 'claude',
			mode: 'enforce',
			merged: 2,
			pruned: 1,
			freedBytes: 2048,
		}, TEST_KEY),
	]);

	// Drawers: Hub bus (C1 + C2) & PR visual SVG
	writeJsonl(path.join(busDir, 'events.jsonl'), [
		{
			id: 'bus-e2e-1',
			at: iso(-150),
			from: 'lead',
			to: 'hub',
			cls: 'C1',
			key: 'decision:e2e-ship',
			msg: 'Ship v2.7.1 zero-mock E2E signoff',
		},
		{
			id: 'bus-e2e-2',
			at: iso(-140),
			from: 'reviewer',
			to: 'lead',
			cls: 'C2',
			key: 'urgent:e2e-check',
			msg: 'Confirm live SSE frame delivery',
		},
	]);
	fs.mkdirSync(visualsDir, { recursive: true });
	fs.writeFileSync(
		path.join(visualsDir, 'sample.svg'),
		'<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 12 12"><rect width="12" height="12"/></svg>\n',
		'utf8',
	);

	// Boot REAL createBoardServer(tmpDir) with zero mock data overrides (only sandbox guardHome/kitToolsDir + fast pollMs).
	const ctrl = createBoardServer(ws.root, {
		claudeHome: ws.guardHome,
		kitToolsDir: ws.kitToolsDir,
		pollMs: 50,
		pingMs: 0,
	});
	let sse = null;
	try {
		const { port } = await listenLoopback(ctrl);
		const hostHeaders = { Host: `127.0.0.1:${port}` };

		// 1. Verify GET /api/snapshot serves real live data across all streams and memory
		const snapRes = await httpRequest({ port, reqPath: '/api/snapshot', headers: hostHeaders });
		assert.equal(snapRes.status, 200);
		assert.equal(snapRes.headers['content-security-policy'], BOARD_CSP_HEADER);
		const snap = JSON.parse(snapRes.body);
		assert.equal(snap.ok, true);
		assert.equal(snap.branch, 'feat-v271-e2e');
		assert.equal(snap.memory.ok, true, 'real signing key from disk must verify HMAC memory rows');
		assert.equal(snap.memory.hmacOk, true);
		assert.equal(snap.memory.shelf.totalCards, 2, 'L2 + L3 cards must load from disk');
		assert.equal(snap.memory.shelf.l2Notes, 1, 'L2 shelf card must load from disk');
		assert.equal(snap.memory.shelf.l3Notes, 1, 'L3 curated card must verify from disk');
		assert.equal(snap.memory.rows.length, 5, 'all 5 HMAC-signed memory rows must verify');
		assert.equal(snap.streams.agentFeed.items.length, 2);
		assert.equal(snap.streams.agentFeed.seq, 2);
		assert.equal(snap.streams.ci.ciState.prNumber, 271);
		assert.equal(snap.streams.release.isKitRepo, true);

		// 2. Hit GET /?tab=<each> for ALL 7 tabs and verify live non-fallback rendering + strict security/ASCII invariants
		const tabs = ['build', 'sweep', 'ci', 'release', 'drift', 'scorecard', 'memory'];
		const htmlByTab = Object.create(null);
		for (const tab of tabs) {
			const res = await httpRequest({ port, reqPath: `/?tab=${tab}`, headers: hostHeaders });
			assert.equal(res.status, 200, `GET /?tab=${tab} must return 200`);
			assert.equal(res.headers['content-security-policy'], BOARD_CSP_HEADER, `tab=${tab} must preserve dual-hash CSP`);
			assert.equal(res.headers['x-content-type-options'], 'nosniff');
			assert.equal(res.body.includes(`data-active-tab="${tab}"`), true, `tab=${tab} must set active tab`);
			assert.equal(res.body.includes('innerHTML'), false, `tab=${tab} must have 0 innerHTML`);
			assert.equal(/https?:\/\//i.test(res.body), false, `tab=${tab} must have 0 external URLs`);
			assert.equal(res.body.includes('[GAP]'), false, `tab=${tab} must have 0 leaked [GAP] literals`);
			assert.equal(/[^\x00-\x7F]/.test(res.body), false, `tab=${tab} HTML must be pure ASCII`);
			htmlByTab[tab] = res.body;
		}

		// Top half & Agents rail live data
		const buildHtml = htmlByTab.build;
		assert.equal(buildHtml.includes('feat-v271-e2e'), true, 'top bar must show real git branch');
		assert.equal(buildHtml.includes('$2.34'), true, 'Cost KPI must show live spendState usdRun');
		assert.equal(buildHtml.includes('No agents yet'), false, 'Agents rail must not fall back to empty state');
		assert.equal(buildHtml.includes('lead (U8-E2E)'), true, 'Agents rail must render seeded lead lease');
		assert.equal(buildHtml.includes('Build eval'), true, 'top bar must render Build eval pill');

		// Tab 1 Build live data
		assert.equal(buildHtml.includes('Waiting for first Stage 0 event'), false, 'Build tab must not show waiting fallback');
		assert.equal(buildHtml.includes('board-ui.mjs'), true, 'Build tab must render seeded L1 lane file');
		assert.equal(buildHtml.includes('board-v270-ui.test.mjs'), true, 'Build tab must render seeded L2 lane file');
		assert.equal(buildHtml.includes('Wave 0 started for v2.7.1 E2E'), true, 'Build tab must render stage detail');

		// Tab 2 Sweep live data
		const sweepHtml = htmlByTab.sweep;
		assert.equal(sweepHtml.includes('5 blocking'), true, 'Sweep tab must show live blocking count');
		assert.equal(sweepHtml.includes('security-reviewer'), true, 'Sweep tab must show live reviewer lease');
		assert.equal(sweepHtml.includes('600 lines'), true, 'Sweep tab must render seeded splitLines');
		assert.equal(sweepHtml.includes('25 calls'), true, 'Sweep tab must render seeded callCap');
		assert.equal(sweepHtml.includes('Verify quick and coherence'), true, 'Sweep tab must render pre-CI checks');
		assert.equal(sweepHtml.includes('Outcome receipt'), true, 'Sweep tab must render outcome receipt check');

		// Tab 3 CI live data
		const ciHtml = htmlByTab.ci;
		assert.equal(ciHtml.includes('PR #271'), true, 'CI tab must render seeded PR number');
		assert.equal(ciHtml.includes('v2.7.1 dashboard zero-mock E2E'), true, 'CI tab must render seeded PR title');
		assert.equal(ciHtml.includes('8 of 9 met'), true, 'CI tab must render seeded gate checks');
		assert.equal(ciHtml.includes('e2e-suite-check'), true, 'CI tab must render active round check');
		assert.equal(ciHtml.includes('Resolved lint warning in round 1'), true, 'CI tab must render prior round summary');
		assert.equal(ciHtml.includes('$0.31'), true, 'CI tab must render fix cost');

		// Tab 4 Release live data
		const releaseHtml = htmlByTab.release;
		assert.equal(releaseHtml.includes('2 of 3 passed'), true, 'Release tab must render release check counts');
		assert.equal(releaseHtml.includes('4 of 4 passed'), true, 'Release tab must render Recall K198 counts');
		assert.equal(releaseHtml.includes('Main branch verification'), true, 'Release tab must render postmerge rows');
		assert.equal(releaseHtml.includes('v2.7.1 published'), true, 'Release tab must render owner tag from kit-push.log');
		assert.equal(releaseHtml.includes('Step 6 green E2E'), true, 'Release tab must render pre-merge step 6 summary');
		assert.equal(releaseHtml.includes('Deferred polish item'), true, 'Release tab must render rollover list-move item');

		// Tab 5 Drift live data
		const driftHtml = htmlByTab.drift;
		assert.equal(driftHtml.includes('No drift items recorded'), false, 'Drift tab must not render empty fallback');
		assert.equal(driftHtml.includes('R-E2E-SLIP'), true, 'Drift tab must render seeded slipped finding');
		assert.equal(driftHtml.includes('Blocked out-of-fence edit attempt'), true, 'Drift tab must render caught guard row');
		assert.equal(driftHtml.includes('user/kit-tools/board-ui.mjs'), true, 'Drift tab must render fence-expand plan row');

		// Tab 6 Scorecard live data
		const scorecardHtml = htmlByTab.scorecard;
		assert.equal(scorecardHtml.includes('2 of 2 passed'), true, 'Scorecard tab must render clean run status');
		assert.equal(scorecardHtml.includes('6 of 10 builds'), true, 'Scorecard tab must render clean-run streak');
		assert.equal(scorecardHtml.includes('10 of 10 commits'), true, 'Scorecard tab must render shadow trial progress');
		assert.equal(scorecardHtml.includes('2.5% redone'), true, 'Scorecard tab must render rework pillar');
		assert.equal(scorecardHtml.includes('94.5%'), true, 'Scorecard tab must render cache hit pillar');
		assert.equal(scorecardHtml.includes('4.2K'), true, 'Scorecard tab must render tokens-per-turn pillar');
		assert.equal(scorecardHtml.includes('+240 / -80'), true, 'Scorecard tab must render lines-changed pillar');
		assert.equal(scorecardHtml.includes('data-section-report-card="live"'), true, 'Scorecard tab must render live section report card');

		// Tab 7 Memory live data (both rates + stream views)
		const memHtml = htmlByTab.memory;
		assert.equal(memHtml.includes('Active, verified'), true, 'Memory tab must show verified health');
		assert.equal(memHtml.includes('1 local notes'), true, 'Memory tab must show seeded L3 shelf notes');
		assert.equal(memHtml.includes('Seed full disk fixtures for live board'), true, 'Memory tab must render joined L2 card cue');
		assert.equal(memHtml.includes('Zero-mock E2E verifies all 7 tabs and 3 drawers'), true, 'Memory tab must render joined L3 card cue');
		assert.equal(memHtml.includes('Contributed'), true, 'Memory tab must render C1 Contributed header');
		assert.equal(memHtml.includes('Reused'), true, 'Memory tab must render C1 Reused header');
		assert.equal(memHtml.includes('Writes L3 only'), true, 'Memory tab must render Curator row');

		// 3 Drawers live data + real /api/visuals/<path> SVG fetch
		assert.equal(ciHtml.includes('/api/visuals/v2.7.1/sample.svg'), true, 'PR visuals drawer must render seeded SVG card');
		assert.equal(ciHtml.includes('No visuals attached yet.'), false, 'PR visuals drawer must not show empty fallback');
		const svgRes = await httpRequest({ port, reqPath: '/api/visuals/v2.7.1/sample.svg', headers: hostHeaders });
		assert.equal(svgRes.status, 200, 'GET /api/visuals/v2.7.1/sample.svg must return 200');
		assert.equal(svgRes.headers['content-type'], 'image/svg+xml; charset=utf-8');
		assert.equal(svgRes.body.includes('<svg'), true);

		assert.equal(buildHtml.includes('No events recorded yet.'), false, 'Event log drawer must not show empty fallback');
		assert.equal(buildHtml.includes('ev-row'), true, 'Event log drawer must render live event rows');

		assert.equal(buildHtml.includes('No matching agent feed messages yet.'), false, 'Agent feed drawer must not show empty fallback');
		assert.equal(buildHtml.includes('seq #2'), true, 'Agent feed drawer must show live bus seq');
		assert.equal(buildHtml.includes('Ship v2.7.1 zero-mock E2E signoff'), true, 'Agent feed drawer must render seeded C1 decision');
		assert.equal(buildHtml.includes('Confirm live SSE frame delivery'), true, 'Agent feed drawer must render seeded C2 urgent row');

		// Assert zero "Not measured" fallbacks inside ALL 7 outer seeded active tab panels (never silent on missing match)
		const allTabs = ['build', 'sweep', 'ci', 'release', 'drift', 'scorecard', 'memory'];
		for (let ti = 0; ti < allTabs.length; ti += 1) {
			const tab = allTabs[ti];
			const html = htmlByTab[tab];
			const startMarker = `<section class="tab-panel" data-tab-panel="${tab}"`;
			const startIdx = html.indexOf(startMarker);
			assert.equal(startIdx >= 0, true, `outer <section class="tab-panel" data-tab-panel="${tab}"> must exist`);
			const nextMarker = ti + 1 < allTabs.length
				? `<section class="tab-panel" data-tab-panel="${allTabs[ti + 1]}"`
				: '</div><div class="drawer-scrim"';
			const endIdx = html.indexOf(nextMarker, startIdx + startMarker.length);
			assert.equal(endIdx > startIdx, true, `outer panel end boundary for ${tab} must be found`);
			const panelHtml = html.slice(startIdx, endIdx);
			assert.equal(panelHtml.length > 50, true, `outer panel HTML for ${tab} must be non-empty (got ${panelHtml.length} chars)`);
			const nmIdx = panelHtml.indexOf('Not measured');
			const ctx = nmIdx >= 0 ? panelHtml.slice(Math.max(0, nmIdx - 60), nmIdx + 60) : '';
			assert.equal(nmIdx === -1, true, `seeded ${tab} tab panel must not render "Not measured" fallback: ${ctx}`);
		}

		// 3. Live HTTP SSE test: connect to GET /api/stream, append live events to .git/kit-events.jsonl, verify wire frames & listener parity
		const clientListeners = extractClientSseListeners(V270_CLIENT_SCRIPT);
		const allowedServerEvents = new Set(BOARD_SSE_EVENT_NAMES);
		assert.equal(clientListeners.size > 0, true, 'V270_CLIENT_SCRIPT must register EventSource listeners');

		sse = await openSseClient({ port, reqPath: '/api/stream', headers: hostHeaders });
		assert.equal(sse.status, 200);
		assert.equal(sse.headers['content-type'], 'text/event-stream; charset=utf-8');
		assert.equal(sse.headers['content-security-policy'], BOARD_CSP_HEADER);

		const liveMarker = 'Live SSE E2E heartbeat frame';
		const leaseMarker = 'Live SSE lease row for Event Log';
		fs.appendFileSync(
			evFile,
			`${JSON.stringify({ kind: 'build-stage', at: new Date().toISOString(), buildKey: 'v2.7.1', stage: 'S6', detail: liveMarker })}\n` +
			`${JSON.stringify({ kind: 'lease', at: new Date().toISOString(), unit: 'U8', agent: 'lead', detail: leaseMarker })}\n`,
			'utf8',
		);

		const wireBuf = await sse.waitFor((buf) => buf.includes(liveMarker) && buf.includes(leaseMarker) && buf.includes('event: kit-events'), 4000);
		const wireEvents = [];
		const evRe = /^event:\s*([^\r\n]+)$/gm;
		let m;
		while ((m = evRe.exec(wireBuf)) !== null) {
			wireEvents.push(m[1].trim());
		}
		assert.equal(wireEvents.includes('build-stage'), true, 'live SSE wire must emit event: build-stage');
		assert.equal(wireEvents.includes('kit-events'), true, 'live SSE wire must emit event: kit-events for non-build-stage rows');
		assert.equal(wireEvents.length >= 2, true, 'must observe both build-stage and kit-events on the wire');
		for (const evName of wireEvents) {
			if (evName === 'lease') continue;
			assert.equal(clientListeners.has(evName), true, `wire SSE event "${evName}" must match V270_CLIENT_SCRIPT listener`);
			assert.equal(allowedServerEvents.has(evName), true, `wire SSE event "${evName}" must be in BOARD_SSE_EVENT_NAMES`);
		}

		// Cleanly abort/close SSE client before server shutdown
		sse.close();
		sse = null;
	} finally {
		if (sse) sse.close();
		await closeCtrl(ctrl);
		assert.equal(ctrl.registry.getStats().closed, true, 'SSE registry must close cleanly');
		assert.equal(ctrl.registry.getStats().activeClients, 0, '0 leaked SSE clients after close');
		assert.equal(ctrl.server.listening, false, 'HTTP server must not remain listening');
		rmSafe(ws.dir);
	}
});
