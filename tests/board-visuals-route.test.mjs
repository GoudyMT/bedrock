// Intake #229-C3b (v2.6.6 Unit U6): live loopback HTTP tests for GET /api/visuals/<path>,
// BOARD_CSP_HEADER img-src 'self' directive order, active-SVG/traversal/link/input-shape rejections,
// Host/Forwarded/method security rails, visuals scope caching, and owner-act passkey URL validation.
// For [GAP] telemetry contracts, SSE stream filtering, and single-pass parity, see tests/board-v265-streams.test.mjs.
// Pure ASCII, static ES imports only, loopback 127.0.0.1:0, isolated workspace sandbox only.
import { test } from './harness.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import path from 'node:path';
import kitTemp from '../project/.claude/kit-temp.cjs';
import {
	BOARD_CSP_HEADER,
	BOARD_SCHEMA_VERSION,
	buildBoardSnapshot,
	buildSummary,
	createBoardServer,
	renderHtml,
} from '../user/kit-tools/board.mjs';

const VALID_SVG = [
	'<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 240 80" width="240" height="80">',
	'<rect x="4" y="4" width="232" height="72" rx="8" fill="#181d24" stroke="#2a313b"/>',
	'<text x="20" y="46" fill="#e6e9ee" font-size="14">Current PR Diagram</text>',
	'</svg>',
].join('\n');

function makeWorkspace(prefix = 'board-vis-') {
	const dir = fs.realpathSync.native(kitTemp.makeTemp(prefix));
	const root = path.join(dir, 'repo');
	const common = path.join(dir, 'common');
	fs.mkdirSync(root, { recursive: true });
	fs.mkdirSync(common, { recursive: true });
	return { dir, root, common };
}

function rmSafe(dir) {
	try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* ignore cleanup */ }
}

function writeVisual(root, relSegments, body) {
	const target = path.join(root, 'docs', 'visuals', ...relSegments);
	fs.mkdirSync(path.dirname(target), { recursive: true });
	fs.writeFileSync(target, body, 'utf8');
	return target;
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

function sandboxOpts(ws) {
	return {
		common: ws.common,
		kitToolsDir: path.join(ws.dir, 'kit-tools'),
		homeDir: ws.dir,
	};
}

function assertNoVisualPathLeak(res, wsRoot, label = 'visuals error') {
	const raw = res.body;
	const doc = JSON.parse(raw);
	const normRoot = wsRoot.replace(/\\/g, '/');
	assert.equal(doc.ok, false, `${label}: ok must be false`);
	assert.equal(doc.schemaVersion, BOARD_SCHEMA_VERSION, `${label}: schemaVersion`);
	assert.match(String(doc.error || ''), /^[A-Z][A-Z0-9_]{2,48}$/, `${label}: opaque static code, got ${doc.error}`);
	assert.equal(raw.includes(wsRoot), false, `${label}: raw body leaked ws.root`);
	assert.equal(raw.includes(normRoot), false, `${label}: raw body leaked forward-slash ws.root`);
	assert.equal(JSON.stringify(doc).includes(wsRoot), false, `${label}: doc leaked ws.root`);
	assert.equal(JSON.stringify(doc).includes(normRoot), false, `${label}: doc leaked forward-slash ws.root`);
	assert.equal(raw.toLowerCase().includes('docs/visuals'), false, `${label}: leaked docs/visuals`);
	return doc;
}

function rawHttp10Status({ port, reqPath }) {
	return new Promise((resolve, reject) => {
		const sock = net.connect({ host: '127.0.0.1', port }, () => {
			sock.write(`GET ${reqPath} HTTP/1.0\r\n\r\n`);
		});
		let data = '';
		sock.setEncoding('utf8');
		sock.setTimeout(5000, () => sock.destroy(new Error('raw HTTP/1.0 timeout')));
		sock.on('data', (chunk) => { data += chunk; });
		sock.on('end', () => {
			const m = /^HTTP\/\d\.\d\s+(\d{3})\b/.exec(data);
			resolve(m ? Number(m[1]) : 0);
		});
		sock.on('error', reject);
	});
}

async function closeCtrl(ctrl) {
	if (!ctrl) return;
	await new Promise((resolve) => {
		const timer = setTimeout(resolve, 3000);
		if (typeof timer.unref === 'function') timer.unref();
		try {
			ctrl.close(() => {
				clearTimeout(timer);
				resolve();
			});
		} catch {
			clearTimeout(timer);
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
		req.setTimeout(5000, () => req.destroy(new Error(`HTTP timeout for ${method} ${reqPath}`)));
		req.on('error', reject);
		req.end();
	});
}

// why: guards the owner's locked v2.7.0 contract: catches wrong CSP directive order, missing img-src/connect-src self, missing dual script-src hashes, or HTML meta CSP drift
test('BOARD_CSP_HEADER appends img-src self at the end, omits connect-src, and matches renderHtml and GET /', async () => {
	assert.ok(BOARD_CSP_HEADER.startsWith("default-src 'none'; style-src 'unsafe-inline'; script-src 'sha256-"));
	assert.match(BOARD_CSP_HEADER, /script-src 'sha256-[A-Za-z0-9+/=]+' 'sha256-[A-Za-z0-9+/=]+'/);
	assert.ok(BOARD_CSP_HEADER.endsWith("; img-src 'self'; connect-src 'self'"), `expected img-src self and connect-src self at end of CSP: ${BOARD_CSP_HEADER}`);
	assert.equal(BOARD_CSP_HEADER.includes("connect-src 'self'"), true, 'v2.7.0 CSP must include connect-src self');

	const ws = makeWorkspace('board-vis-csp-');
	const ctrl = createBoardServer(ws.root, { ...sandboxOpts(ws), pollMs: 0, pingMs: 0, currentPrDir: 'pr-229' });
	try {
		const html = renderHtml(buildSummary(ws.root, sandboxOpts(ws)));
		assert.ok(html.includes(`<meta http-equiv="Content-Security-Policy" content="${BOARD_CSP_HEADER}">`));

		const { port } = await listenLoopback(ctrl);
		const res = await httpRequest({ port, reqPath: '/', headers: { Host: `127.0.0.1:${port}` } });
		assert.equal(res.status, 200);
		assert.equal(res.headers['content-security-policy'], BOARD_CSP_HEADER);
		const metaMatch = res.body.match(/<meta http-equiv="Content-Security-Policy" content="([^"]+)">/);
		assert.equal(metaMatch !== null, true, 'GET / must include meta Content-Security-Policy');
		assert.equal(metaMatch[1].replace(/&#39;/g, "'"), BOARD_CSP_HEADER);
	} finally {
		await closeCtrl(ctrl);
		rmSafe(ws.dir);
	}
});

// why: catches missing sandbox/nosniff/no-store headers or cross-PR leaks on GET /api/visuals/<path>
test('GET /api/visuals/<path> serves current-PR SVG with sandbox CSP and blocks cross-PR, root, and unset scopes', async () => {
	const ws = makeWorkspace('board-vis-ok-');
	let ctrl = null;
	try {
		writeVisual(ws.root, ['pr-229', 'overview.svg'], VALID_SVG);
		writeVisual(ws.root, ['pr-100', 'other.svg'], VALID_SVG);
		writeVisual(ws.root, ['root-level.svg'], VALID_SVG);

		ctrl = createBoardServer(ws.root, {
			...sandboxOpts(ws),
			pollMs: 0,
			pingMs: 0,
			currentPrDir: 'pr-229',
		});
		const { host, port } = await listenLoopback(ctrl);
		assert.equal(host, '127.0.0.1');

		const okRes = await httpRequest({
			port,
			reqPath: '/api/visuals/pr-229/overview.svg',
			headers: { Host: `127.0.0.1:${port}` },
		});
		assert.equal(okRes.status, 200);
		assert.match(okRes.headers['content-type'], /^image\/svg\+xml(?:\s*;\s*charset=utf-8)?$/i);
		assert.equal(okRes.headers['content-security-policy'], "default-src 'none'; sandbox");
		assert.equal(okRes.headers['x-content-type-options'], 'nosniff');
		assert.equal(okRes.headers['cache-control'], 'no-store');
		assert.equal(okRes.body, VALID_SVG);

		// Cross-PR directory must fail closed with 403 JSON and zero host-path leaks.
		const crossRes = await httpRequest({
			port,
			reqPath: '/api/visuals/pr-100/other.svg',
			headers: { Host: `127.0.0.1:${port}` },
		});
		assert.equal(crossRes.status, 403);
		const crossDoc = assertNoVisualPathLeak(crossRes, ws.root, 'cross-PR');
		assert.equal(crossDoc.error, 'VISUAL_OUTSIDE_SCOPE');

		// Root-level visual outside currentPrDir must fail closed with 403.
		const rootRes = await httpRequest({
			port,
			reqPath: '/api/visuals/root-level.svg',
			headers: { Host: `127.0.0.1:${port}` },
		});
		assert.equal(rootRes.status, 403);
		assert.equal(assertNoVisualPathLeak(rootRes, ws.root, 'root-level').error, 'VISUAL_OUTSIDE_SCOPE');

		// Missing SVG inside allowed currentPrDir returns 404 JSON.
		const missingRes = await httpRequest({
			port,
			reqPath: '/api/visuals/pr-229/missing.svg',
			headers: { Host: `127.0.0.1:${port}` },
		});
		assert.equal(missingRes.status, 404);
		assert.equal(assertNoVisualPathLeak(missingRes, ws.root, 'missing').error, 'VISUAL_NOT_FOUND');
	} finally {
		await closeCtrl(ctrl);
		rmSafe(ws.dir);
	}

	// Default scope derived from repo VERSION when currentPrDir is omitted, and fail-closed when VERSION is absent.
	const wsVer = makeWorkspace('board-vis-ver-');
	const wsNoVer = makeWorkspace('board-vis-nover-');
	let ctrlVer = null;
	let ctrlNoVer = null;
	try {
		fs.writeFileSync(path.join(wsVer.root, 'VERSION'), '2.6.6\n', 'utf8');
		writeVisual(wsVer.root, ['v2.6.6', 'chart.svg'], VALID_SVG);
		writeVisual(wsVer.root, ['v2.6.5', 'old.svg'], VALID_SVG);
		ctrlVer = createBoardServer(wsVer.root, { ...sandboxOpts(wsVer), pollMs: 0, pingMs: 0 });
		writeVisual(wsNoVer.root, ['v2.6.6', 'chart.svg'], VALID_SVG);
		ctrlNoVer = createBoardServer(wsNoVer.root, { ...sandboxOpts(wsNoVer), pollMs: 0, pingMs: 0 });

		const { port: pVer } = await listenLoopback(ctrlVer);
		const okVer = await httpRequest({
			port: pVer,
			reqPath: '/api/visuals/v2.6.6/chart.svg',
			headers: { Host: `127.0.0.1:${pVer}` },
		});
		assert.equal(okVer.status, 200);
		assert.equal(okVer.headers['content-security-policy'], "default-src 'none'; sandbox");

		const deniedOld = await httpRequest({
			port: pVer,
			reqPath: '/api/visuals/v2.6.5/old.svg',
			headers: { Host: `127.0.0.1:${pVer}` },
		});
		assert.equal(deniedOld.status, 403);
		assert.equal(assertNoVisualPathLeak(deniedOld, wsVer.root, 'old-ver').error, 'VISUAL_OUTSIDE_SCOPE');

		const { port: pNoVer } = await listenLoopback(ctrlNoVer);
		const deniedUnset = await httpRequest({
			port: pNoVer,
			reqPath: '/api/visuals/v2.6.6/chart.svg',
			headers: { Host: `127.0.0.1:${pNoVer}` },
		});
		assert.equal(deniedUnset.status, 403);
		assert.equal(assertNoVisualPathLeak(deniedUnset, wsNoVer.root, 'unset-ver').error, 'VISUALS_SCOPE_UNSET');
	} finally {
		await closeCtrl(ctrlVer);
		await closeCtrl(ctrlNoVer);
		rmSafe(wsVer.dir);
		rmSafe(wsNoVer.dir);
	}
});

// why: catches path traversal, encoded dots, bad percent encoding, symlinks, junctions, or hardlinks bypassing SVG isolation
test('GET /api/visuals/<path> rejects traversal, encoded paths, symlinks/junctions, and hardlinks fail-closed', async () => {
	const ws = makeWorkspace('board-vis-sec-');
	const prDir = 'pr-229';
	let ctrl = null;
	try {
		const goodFile = writeVisual(ws.root, [prDir, 'clean.svg'], VALID_SVG);
		writeVisual(ws.root, [prDir, 'single.svg'], VALID_SVG);
		const hardTarget = writeVisual(ws.root, [prDir, 'hard.svg'], VALID_SVG);
		const hardAlias = path.join(ws.dir, 'hard-alias.svg');
		fs.linkSync(hardTarget, hardAlias);

		const extDir = path.join(ws.dir, 'outside-dir');
		fs.mkdirSync(extDir, { recursive: true });
		const extSvg = path.join(extDir, 'leak.svg');
		fs.writeFileSync(extSvg, VALID_SVG, 'utf8');

		const symFile = path.join(ws.root, 'docs', 'visuals', prDir, 'sym.svg');
		let symReqPath = `/api/visuals/${prDir}/sym.svg`;
		try {
			fs.symlinkSync(extSvg, symFile, 'file');
		} catch (err) {
			if (process.platform !== 'win32' || !err || err.code !== 'EPERM') throw err;
			const juncDir = path.join(ws.root, 'docs', 'visuals', prDir, 'junc');
			fs.symlinkSync(extDir, juncDir, 'junction');
			symReqPath = `/api/visuals/${prDir}/junc/leak.svg`;
		}

		ctrl = createBoardServer(ws.root, {
			...sandboxOpts(ws),
			pollMs: 0,
			pingMs: 0,
			allowedVisualsDir: prDir,
		});
		const { port } = await listenLoopback(ctrl);
		assert.ok(fs.existsSync(goodFile));

		// Positive controls: clean.svg and single-link copy beside hard.svg both return 200.
		const cleanRes = await httpRequest({ port, reqPath: `/api/visuals/${prDir}/clean.svg`, headers: { Host: `127.0.0.1:${port}` } });
		assert.equal(cleanRes.status, 200);
		assert.equal(cleanRes.body, VALID_SVG);
		const singleRes = await httpRequest({ port, reqPath: `/api/visuals/${prDir}/single.svg`, headers: { Host: `127.0.0.1:${port}` } });
		assert.equal(singleRes.status, 200);
		assert.equal(singleRes.body, VALID_SVG);

		const badCases = [
			{ reqPath: '/api/visuals/', status: 400, code: 'INVALID_VISUAL_PATH' },
			{ reqPath: '/api/visuals/../package.json', status: 400, code: 'INVALID_VISUAL_PATH' },
			{ reqPath: '/api/visuals/%2e%2e/package.json', status: 400, code: 'INVALID_VISUAL_PATH' },
			{ reqPath: `/api/visuals/${prDir}/..%2fpr-100%2fother.svg`, status: 400, code: 'INVALID_VISUAL_PATH' },
			{ reqPath: `/api/visuals/${prDir}/sub%5cfile.svg`, status: 400, code: 'INVALID_VISUAL_PATH' },
			{ reqPath: `/api/visuals/${prDir}/%c0%af.svg`, status: 400, code: 'INVALID_VISUAL_PATH' },
			{ reqPath: `/api/visuals/${prDir}/not-svg.png`, status: 400, code: 'INVALID_VISUAL_PATH' },
		];
		for (const tc of badCases) {
			const res = await httpRequest({ port, reqPath: tc.reqPath, headers: { Host: `127.0.0.1:${port}` } });
			assert.equal(res.status, tc.status, `${tc.reqPath} expected ${tc.status}, got ${res.status}`);
			const doc = assertNoVisualPathLeak(res, ws.root, tc.reqPath);
			assert.equal(doc.error, tc.code);
		}

		const hardRes = await httpRequest({
			port,
			reqPath: `/api/visuals/${prDir}/hard.svg`,
			headers: { Host: `127.0.0.1:${port}` },
		});
		assert.equal(hardRes.status, 403);
		assert.equal(assertNoVisualPathLeak(hardRes, ws.root, 'hard.svg').error, 'VISUAL_LINK_REJECTED');

		const symRes = await httpRequest({
			port,
			reqPath: symReqPath,
			headers: { Host: `127.0.0.1:${port}` },
		});
		assert.equal(symRes.status, 403);
		assert.equal(assertNoVisualPathLeak(symRes, ws.root, symReqPath).error, 'VISUAL_LINK_REJECTED');
	} finally {
		await closeCtrl(ctrl);
		rmSafe(ws.dir);
	}
});

// why: catches active SVG vectors (DOCTYPE/ENTITY, script, quote-safe on*=, split-entity schemes, SMIL) slipping past the route
test('GET /api/visuals/<path> rejects XML DOCTYPE/ENTITY, quote-safe on*=, split-entity schemes, external refs, and SMIL', async () => {
	const ws = makeWorkspace('board-vis-xss-');
	const prDir = 'pr-229';
	let ctrl = null;
	try {
		writeVisual(ws.root, [prDir, 'clean.svg'], VALID_SVG);
		const vectors = {
			'doctype.svg': '<!DOCTYPE svg PUBLIC "-//W3C//DTD SVG 1.1//EN" "http://example.invalid/svg.dtd"><svg xmlns="http://www.w3.org/2000/svg"><rect width="10" height="10"/></svg>',
			'entity.svg': '<!DOCTYPE svg [<!ENTITY xxe "boom">]><svg xmlns="http://www.w3.org/2000/svg"><text>&xxe;</text></svg>',
			'script.svg': '<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>',
			'onload-bare.svg': '<svg xmlns="http://www.w3.org/2000/svg" onload="alert(1)"><rect width="10" height="10"/></svg>',
			'onclick-quote.svg': '<svg xmlns="http://www.w3.org/2000/svg"><rect width="10" height="10" title="x"onclick="alert(1)"/></svg>',
			'onhover-slash.svg': '<svg xmlns="http://www.w3.org/2000/svg"><rect/onmouseover="alert(1)" width="10" height="10"/></svg>',
			'split-entity.svg': '<svg xmlns="http://www.w3.org/2000/svg"><a href="&#x6a;ava&#x73;cript:alert(1)"><rect width="10" height="10"/></a></svg>',
			'smil-animate.svg': '<svg xmlns="http://www.w3.org/2000/svg"><rect width="10" height="10"><animate attributeName="x" from="0" to="10" dur="1s"/></rect></svg>',
			'smil-set.svg': '<svg xmlns="http://www.w3.org/2000/svg"><a href="#"><set attributeName="href" to="javascript:alert(1)"/></a></svg>',
			'external-href.svg': '<svg xmlns="http://www.w3.org/2000/svg"><image href="https://evil.example/track.png" width="10" height="10"/></svg>',
			'foreign-obj.svg': '<svg xmlns="http://www.w3.org/2000/svg"><foreignObject width="10" height="10"><div>hi</div></foreignObject></svg>',
		};
		for (const [name, content] of Object.entries(vectors)) {
			writeVisual(ws.root, [prDir, name], content);
		}

		ctrl = createBoardServer(ws.root, {
			...sandboxOpts(ws),
			pollMs: 0,
			pingMs: 0,
			currentPrDir: prDir,
		});
		const { port } = await listenLoopback(ctrl);
		const cleanOk = await httpRequest({ port, reqPath: `/api/visuals/${prDir}/clean.svg`, headers: { Host: `127.0.0.1:${port}` } });
		assert.equal(cleanOk.status, 200);
		assert.equal(cleanOk.body, VALID_SVG);

		for (const [name, content] of Object.entries(vectors)) {
			const res = await httpRequest({
				port,
				reqPath: `/api/visuals/${prDir}/${name}`,
				headers: { Host: `127.0.0.1:${port}` },
			});
			assert.equal(res.status, 403, `expected 403 for active SVG ${name}, got ${res.status}`);
			const doc = assertNoVisualPathLeak(res, ws.root, name);
			assert.equal(doc.error, 'VISUAL_ACTIVE_CONTENT_BLOCKED');
			assert.equal(res.body.includes(content), false, `403 body must not echo vector ${name}`);
		}
	} finally {
		await closeCtrl(ctrl);
		rmSafe(ws.dir);
	}
});

// why: catches POST/PUT/DELETE, Forwarded/X-Forwarded-*, or DNS-rebinding Host headers bypassing visuals route guards
test('GET /api/visuals/<path> preserves POST 405, Forwarded 403, and bad Host 403 rails', async () => {
	const ws = makeWorkspace('board-vis-rails-');
	let ctrl = null;
	try {
		writeVisual(ws.root, ['pr-229', 'safe.svg'], VALID_SVG);
		ctrl = createBoardServer(ws.root, {
			...sandboxOpts(ws),
			pollMs: 0,
			pingMs: 0,
			currentPrDir: 'pr-229',
		});
		const { port } = await listenLoopback(ctrl);
		const target = '/api/visuals/pr-229/safe.svg';

		// Good-Host 200 controls (127.0.0.1:<port> and localhost:<port>).
		const goodIp = await httpRequest({ port, reqPath: target, headers: { Host: `127.0.0.1:${port}` } });
		assert.equal(goodIp.status, 200);
		const goodLocal = await httpRequest({ port, reqPath: target, headers: { Host: `localhost:${port}` } });
		assert.equal(goodLocal.status, 200);

		for (const method of ['POST', 'PUT', 'DELETE', 'HEAD', 'OPTIONS', 'PATCH']) {
			const res = await httpRequest({ port, method, reqPath: target, headers: { Host: `127.0.0.1:${port}` } });
			assert.equal(res.status, 405, `${method} ${target} must return 405`);
			assert.equal(res.headers.allow, 'GET', `${method} 405 must include Allow: GET`);
			if (method !== 'HEAD') assert.equal(res.body, 'read only\n');
		}

		for (const fwd of [
			{ Forwarded: 'for=192.0.2.10' },
			{ 'X-Forwarded-For': '127.0.0.1' },
			{ 'X-Forwarded-Host': `127.0.0.1:${port}` },
		]) {
			const res = await httpRequest({ port, reqPath: target, headers: { Host: `127.0.0.1:${port}`, ...fwd } });
			assert.equal(res.status, 403, `forwarded header ${Object.keys(fwd)[0]} must return 403`);
		}

		const badHost = await httpRequest({ port, reqPath: target, headers: { Host: 'evil.example:4718' } });
		assert.equal(badHost.status, 403);
		const noHostStatus = await rawHttp10Status({ port, reqPath: target });
		assert.equal(noHostStatus, 403, 'HTTP/1.0 request with missing Host must return 403');
	} finally {
		await closeCtrl(ctrl);
		rmSafe(ws.dir);
	}
});

// why: catches unvalidated owner-act passkey URLs leaking attacker origins into /api/snapshot or gapTelemetry
test('owner-act passkey URL validation accepts localhost:47831 and *.ts.net and rejects unsafe URLs fail-closed', async () => {
	const ws = makeWorkspace('board-vis-owneract-');
	try {
		const snapDefault = buildBoardSnapshot(ws.root, sandboxOpts(ws));
		assert.ok(snapDefault.ownerAct && snapDefault.ownerAct.ok === true);
		assert.equal(snapDefault.ownerAct.url, 'http://localhost:47831');
		assert.equal(snapDefault.ownerAct.mode, 'localhost');
		assert.equal(snapDefault.gapTelemetry.needsYouPasskey.ownerActUrl, 'http://localhost:47831');

		const snapLocal = buildBoardSnapshot(ws.root, {
			...sandboxOpts(ws),
			ownerActUrl: 'http://localhost:47831',
		});
		assert.equal(snapLocal.ownerAct.ok, true);
		assert.equal(snapLocal.ownerAct.url, 'http://localhost:47831');
		assert.equal(snapLocal.ownerAct.mode, 'localhost');

		const snapTs = buildBoardSnapshot(ws.root, {
			...sandboxOpts(ws),
			ownerActUrl: 'https://devbox.tail9a2b.ts.net',
		});
		assert.equal(snapTs.ownerAct.ok, true);
		assert.equal(snapTs.ownerAct.url, 'https://devbox.tail9a2b.ts.net');
		assert.equal(snapTs.ownerAct.mode, 'tailscale');
		assert.equal(snapTs.gapTelemetry.needsYouPasskey.ownerActUrl, 'https://devbox.tail9a2b.ts.net');

		const badUrls = [
			'http://127.0.0.1:47831',
			'http://localhost:9999',
			'https://evil.example',
			'https://devbox.local',
			'https://devbox.tail9a2b.ts.net:8443',
			'http://user:pass@localhost:47831',
			'javascript:alert(1)',
		];
		for (const badUrl of badUrls) {
			const snapBad = buildBoardSnapshot(ws.root, {
				...sandboxOpts(ws),
				ownerActUrl: badUrl,
			});
			assert.equal(snapBad.ownerAct.ok, false, `expected bad ownerActUrl rejected: ${badUrl}`);
			assert.equal(snapBad.ownerAct.url, null);
			assert.equal(snapBad.gapTelemetry.needsYouPasskey.ownerActUrl, null);
		}

		// Verify live HTTP /api/snapshot exposes validated Tailscale owner-act URL cleanly.
		const ctrl = createBoardServer(ws.root, {
			...sandboxOpts(ws),
			pollMs: 0,
			pingMs: 0,
			tailscaleHost: 'workstation.tail1234.ts.net',
		});
		try {
			const { port } = await listenLoopback(ctrl);
			const res = await httpRequest({ port, reqPath: '/api/snapshot', headers: { Host: `127.0.0.1:${port}` } });
			assert.equal(res.status, 200);
			const snap = JSON.parse(res.body);
			assert.equal(snap.ownerAct.ok, true);
			assert.equal(snap.ownerAct.url, 'https://workstation.tail1234.ts.net');
			assert.equal(snap.gapTelemetry.needsYouPasskey.ownerActUrl, 'https://workstation.tail1234.ts.net');
		} finally {
			await closeCtrl(ctrl);
			assert.equal(ctrl.server.listening, false);
		}
	} finally {
		rmSafe(ws.dir);
	}
});


// why: catches path/docs leaks in error JSON, missing Allow: GET on 405, or unrejected edge input shapes on /api/visuals
test('GET /api/visuals/<path> enforces static opaque error codes, Allow: GET on 405, and rejects edge input shapes', async () => {
	const ws = makeWorkspace('board-vis-shapes-');
	const prDir = 'pr-229';
	const ctrl = createBoardServer(ws.root, {
		common: ws.common,
		kitToolsDir: path.join(ws.dir, 'kit-tools'),
		homeDir: ws.dir,
		pollMs: 0,
		pingMs: 0,
		currentPrDir: prDir,
	});
	try {
		writeVisual(ws.root, [prDir, 'clean.svg'], VALID_SVG);
		writeVisual(ws.root, [prDir, 'empty.svg'], '');
		fs.writeFileSync(path.join(ws.root, 'docs', 'visuals', prDir, 'bad-utf8.svg'), Buffer.from([0x3c, 0x73, 0x76, 0x67, 0xff, 0xfe, 0x3e]));
		fs.mkdirSync(path.join(ws.root, 'docs', 'visuals', prDir, 'dir.svg'), { recursive: true });

		const { port } = await listenLoopback(ctrl);
		const good = await httpRequest({ port, reqPath: `/api/visuals/${prDir}/clean.svg`, headers: { Host: `127.0.0.1:${port}` } });
		assert.equal(good.status, 200);
		assert.equal(good.body, VALID_SVG);

		const assertNoPathLeak = (res, label) => {
			const raw = res.body;
			const doc = JSON.parse(raw);
			const normRoot = ws.root.replace(/\\/g, '/');
			assert.equal(doc.ok, false, `${label}: ok must be false`);
			assert.equal(doc.schemaVersion, BOARD_SCHEMA_VERSION, `${label}: schemaVersion`);
			assert.match(String(doc.error || ''), /^[A-Z][A-Z0-9_]{2,48}$/, `${label}: opaque static code, got ${doc.error}`);
			assert.equal(raw.includes(ws.root), false, `${label}: raw body leaked ws.root`);
			assert.equal(raw.includes(normRoot), false, `${label}: raw body leaked forward-slash ws.root`);
			assert.equal(JSON.stringify(doc).includes(ws.root), false, `${label}: doc leaked ws.root`);
			assert.equal(JSON.stringify(doc).includes(normRoot), false, `${label}: doc leaked forward-slash ws.root`);
			assert.equal(raw.toLowerCase().includes('docs/visuals'), false, `${label}: leaked docs/visuals`);
		};

		const cases = [
			{ reqPath: `/api/visuals/${prDir}/bad%00.svg`, status: 400, code: 'INVALID_VISUAL_PATH' },
			{ reqPath: `/api/visuals/${prDir}/%252e%252e.svg`, status: 400, code: 'INVALID_VISUAL_PATH' },
			{ reqPath: `/api/visuals/${prDir}/clean.svg?x=1`, status: 400, code: 'INVALID_VISUAL_PATH' },
			{ reqPath: `/api/visuals/${prDir}/clean.SVG`, status: 400, code: 'INVALID_VISUAL_PATH' },
			{ reqPath: `/api/visuals/${prDir}/`, status: 400, code: 'INVALID_VISUAL_PATH' },
			{ reqPath: `/api/visuals/${prDir}/sub/x.svg`, status: 404, code: 'VISUAL_NOT_FOUND' },
			{ reqPath: `/api/visuals/${prDir}/dir.svg`, status: 403, code: 'VISUAL_LINK_REJECTED' },
			{ reqPath: `/api/visuals/${prDir}/empty.svg`, status: 415, code: 'VISUAL_NOT_SVG' },
			{ reqPath: `/api/visuals/${prDir}/bad-utf8.svg`, status: 403, code: 'VISUAL_ACTIVE_CONTENT_BLOCKED' },
		];
		for (const tc of cases) {
			const res = await httpRequest({ port, reqPath: tc.reqPath, headers: { Host: `127.0.0.1:${port}` } });
			assert.equal(res.status, tc.status, `${tc.reqPath}: expected ${tc.status}, got ${res.status}`);
			assertNoPathLeak(res, tc.reqPath);
			assert.equal(JSON.parse(res.body).error, tc.code, `${tc.reqPath}: error code`);
		}

		// Method rails: HEAD, OPTIONS, PATCH, POST, PUT, DELETE all return 405 with Allow: GET.
		for (const method of ['HEAD', 'OPTIONS', 'PATCH', 'POST', 'PUT', 'DELETE']) {
			const res = await httpRequest({
				port,
				method,
				reqPath: `/api/visuals/${prDir}/clean.svg`,
				headers: { Host: `127.0.0.1:${port}` },
			});
			assert.equal(res.status, 405, `${method} must return 405`);
			assert.equal(res.headers.allow, 'GET', `${method} 405 must include Allow: GET`);
		}

		// Host rails: localhost:<port> allowed, missing/wrong-port/look-alike Host rejected 403.
		const okLocalhost = await httpRequest({ port, reqPath: `/api/visuals/${prDir}/clean.svg`, headers: { Host: `localhost:${port}` } });
		assert.equal(okLocalhost.status, 200);
		for (const badHost of [`127.0.0.1.evil.example:${port}`, `127.0.0.1:${port + 1}`, 'evil.example']) {
			const res = await httpRequest({ port, reqPath: `/api/visuals/${prDir}/clean.svg`, headers: { Host: badHost } });
			assert.equal(res.status, 403, `bad Host ${JSON.stringify(badHost)} must return 403`);
		}
		const missingHostStatus = await rawHttp10Status({ port, reqPath: `/api/visuals/${prDir}/clean.svg` });
		assert.equal(missingHostStatus, 403, 'missing Host header must return 403');
	} finally {
		await closeCtrl(ctrl);
		rmSafe(ws.dir);
	}
});

// why: catches extended active SVG vectors (case-folded tags/attrs, CSS @import/url, data/use href, BOMs, ns:script, oversize)
test('GET /api/visuals/<path> blocks extended active SVG vectors and oversized SVGs without echoing payload', async () => {
	const ws = makeWorkspace('board-vis-extxss-');
	const prDir = 'pr-229';
	const ctrl = createBoardServer(ws.root, {
		common: ws.common,
		kitToolsDir: path.join(ws.dir, 'kit-tools'),
		homeDir: ws.dir,
		pollMs: 0,
		pingMs: 0,
		currentPrDir: prDir,
	});
	try {
		writeVisual(ws.root, [prDir, 'clean.svg'], VALID_SVG);
		const vectors = {
			'upper-script.svg': '<svg xmlns="http://www.w3.org/2000/svg"><SCRIPT>alert("UPPER_MARKER")</SCRIPT></svg>',
			'upper-onload.svg': '<svg xmlns="http://www.w3.org/2000/svg" ONLOAD="alert(1)"><rect width="10" height="10"/></svg>',
			'xlink-js.svg': '<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink"><a xlink:href="javascript:alert(1)"><rect width="10" height="10"/></a></svg>',
			'style-import.svg': '<svg xmlns="http://www.w3.org/2000/svg"><style>@import url("https://evil.example/a.css");</style><rect width="10" height="10"/></svg>',
			'style-url.svg': '<svg xmlns="http://www.w3.org/2000/svg"><style>rect{fill:url(http://evil.example/p.png)}</style><rect width="10" height="10"/></svg>',
			'data-href.svg': '<svg xmlns="http://www.w3.org/2000/svg"><a href="data:text/html,<script>alert(1)</script>"><rect width="10" height="10"/></a></svg>',
			'use-ext.svg': '<svg xmlns="http://www.w3.org/2000/svg"><use href="http://evil.example/s.svg#x"/></svg>',
			'bom-entity.svg': '\uFEFF<!DOCTYPE svg [<!ENTITY xxe "BOM_XXE">]><svg xmlns="http://www.w3.org/2000/svg"><text>&xxe;</text></svg>',
			'ns-script.svg': '<svg xmlns="http://www.w3.org/2000/svg" xmlns:s="http://www.w3.org/2000/svg"><s:script>alert("NS_MARKER")</s:script></svg>',
		};
		for (const [name, body] of Object.entries(vectors)) {
			writeVisual(ws.root, [prDir, name], body);
		}
		// UTF-16LE BOM SVG
		fs.writeFileSync(
			path.join(ws.root, 'docs', 'visuals', prDir, 'utf16-bom.svg'),
			Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><rect width="10" height="10"/></svg>', 'utf16le')]),
		);
		// Oversized SVG (> 512 KiB)
		const bigBody = `<svg xmlns="http://www.w3.org/2000/svg"><text>${'A'.repeat(530 * 1024)}</text></svg>`;
		writeVisual(ws.root, [prDir, 'oversize.svg'], bigBody);

		const { port } = await listenLoopback(ctrl);
		const ok = await httpRequest({ port, reqPath: `/api/visuals/${prDir}/clean.svg`, headers: { Host: `127.0.0.1:${port}` } });
		assert.equal(ok.status, 200);

		for (const name of [...Object.keys(vectors), 'utf16-bom.svg']) {
			const res = await httpRequest({ port, reqPath: `/api/visuals/${prDir}/${name}`, headers: { Host: `127.0.0.1:${port}` } });
			assert.equal(res.status, 403, `${name} must return 403, got ${res.status}`);
			const doc = JSON.parse(res.body);
			assert.equal(doc.ok, false);
			assert.equal(doc.error, 'VISUAL_ACTIVE_CONTENT_BLOCKED');
			assert.equal(res.body.includes('UPPER_MARKER'), false);
			assert.equal(res.body.includes('BOM_XXE'), false);
			assert.equal(res.body.includes('NS_MARKER'), false);
			assert.equal(res.body.includes('evil.example'), false);
		}

		const over = await httpRequest({ port, reqPath: `/api/visuals/${prDir}/oversize.svg`, headers: { Host: `127.0.0.1:${port}` } });
		assert.equal(over.status, 413);
		assert.equal(JSON.parse(over.body).error, 'VISUAL_TOO_LARGE');
	} finally {
		await closeCtrl(ctrl);
		rmSafe(ws.dir);
	}
});

// why: catches invalid explicit ownerActUrl falling back to localhost in gapTelemetry or missing kit.config.json tailscaleHost
test('owner-act passkey URL validation rejects look-alike hosts, propagates invalid ownerActUrl to gapTelemetry, and forwards config tailscaleHost', async () => {
	const ws = makeWorkspace('board-vis-owneract2-');
	try {
		const lookAlikes = [
			'https://evil.ts.net.attacker.com',
			'https://ts.net',
			'http://devbox.tail9a2b.ts.net',
			'https://x.ts.net/path?q=1',
			'http://localhost:47831/path',
			'https://devbox.tail9a2b.ts.net@evil.example',
		];
		for (const badUrl of lookAlikes) {
			const snap = buildBoardSnapshot(ws.root, {
				common: ws.common,
				kitToolsDir: path.join(ws.dir, 'kit-tools'),
				homeDir: ws.dir,
				ownerActUrl: badUrl,
				needsYou: {
					pendingRequests: [{ id: 'req-1', kind: 'owner-act', cmd: 'ci-fix gate-yes PR1' }],
				},
			});
			assert.ok(snap.ownerAct && typeof snap.ownerAct === 'object', `snap.ownerAct must exist for ${badUrl}`);
			assert.equal(snap.ownerAct.ok, false, `must reject look-alike ${badUrl}`);
			assert.equal(snap.ownerAct.url, null);
			assert.equal(snap.gapTelemetry.needsYouPasskey.ownerActUrl, null, `gapTelemetry must not fall back to localhost for ${badUrl}`);
			assert.equal(snap.gapTelemetry.needsYouPasskey.passkeyLinks[0].eligible, false);
			assert.equal(snap.gapTelemetry.needsYouPasskey.passkeyLinks[0].mode, 'pc-only');
			assert.ok(snap.gapTelemetry.needsYouPasskey.gapReason.includes('[GAP]'));
		}

		// Config board.tailscaleHost must reach gapTelemetry.needsYouPasskey.passkeyOrigins.
		fs.writeFileSync(path.join(ws.root, 'kit.config.json'), JSON.stringify({
			board: { tailscaleHost: 'cfgbox.tail7777.ts.net' },
		}) + '\n', 'utf8');
		const snapCfgTs = buildBoardSnapshot(ws.root, {
			common: ws.common,
			kitToolsDir: path.join(ws.dir, 'kit-tools'),
			homeDir: ws.dir,
		});
		assert.equal(snapCfgTs.ownerAct.ok, true);
		assert.equal(snapCfgTs.ownerAct.url, 'https://cfgbox.tail7777.ts.net');
		assert.equal(Array.isArray(snapCfgTs.gapTelemetry.needsYouPasskey.passkeyOrigins), true);
		assert.equal(snapCfgTs.gapTelemetry.needsYouPasskey.passkeyOrigins.some((o) => o === 'https://cfgbox.tail7777.ts.net'), true);

		// Live /api/snapshot with invalid tailscaleHost: 'evil.example' must never expose evil.example.
		const ctrl = createBoardServer(ws.root, {
			common: ws.common,
			kitToolsDir: path.join(ws.dir, 'kit-tools'),
			homeDir: ws.dir,
			pollMs: 0,
			pingMs: 0,
			tailscaleHost: 'evil.example',
		});
		try {
			const { port } = await listenLoopback(ctrl);
			const res = await httpRequest({ port, reqPath: '/api/snapshot', headers: { Host: `127.0.0.1:${port}` } });
			assert.equal(res.status, 200);
			const snap = JSON.parse(res.body);
			assert.equal(res.body.includes('evil.example'), false);
			assert.equal(snap.ownerAct.tailscaleOrigin, null);
			assert.equal(snap.gapTelemetry.needsYouPasskey.tailscaleOrigin, null);
		} finally {
			await closeCtrl(ctrl);
		}
	} finally {
		rmSafe(ws.dir);
	}
});


// why: catches repeated git rev-parse spawns per request/poll or stale visuals scope cache after VERSION changes
test('createBoardServer caches visuals scope across requests and polls and invalidates on VERSION change', async () => {
	const ws = makeWorkspace('board-vis-cache-');
	const ctrl = createBoardServer(ws.root, {
		common: ws.common,
		kitToolsDir: path.join(ws.dir, 'kit-tools'),
		homeDir: ws.dir,
		pollMs: 0,
		pingMs: 0,
	});
	try {
		writeVisual(ws.root, ['v2.6.6', 'chart.svg'], VALID_SVG);
		const { port } = await listenLoopback(ctrl);
		assert.equal(typeof ctrl.getVisualsScopeResolves, 'function');

		// 3 requests + 2 polls with unchanged VERSION/HEAD must resolve visuals scope only once.
		for (let i = 0; i < 3; i += 1) {
			const r = await httpRequest({ port, reqPath: '/api/visuals/v2.6.6/chart.svg', headers: { Host: `127.0.0.1:${port}` } });
			assert.equal(r.status, 403);
			assert.equal(JSON.parse(r.body).error, 'VISUALS_SCOPE_UNSET');
		}
		ctrl.pollOnce();
		ctrl.pollOnce();
		assert.equal(ctrl.getVisualsScopeResolves(), 1, 'visuals scope must be cached across repeated requests and polls');

		// Writing VERSION invalidates cache; next request succeeds with 200 and caches the new scope.
		fs.writeFileSync(path.join(ws.root, 'VERSION'), '2.6.6\n', 'utf8');
		const ok1 = await httpRequest({ port, reqPath: '/api/visuals/v2.6.6/chart.svg', headers: { Host: `127.0.0.1:${port}` } });
		assert.equal(ok1.status, 200);
		const ok2 = await httpRequest({ port, reqPath: '/api/visuals/v2.6.6/chart.svg', headers: { Host: `127.0.0.1:${port}` } });
		assert.equal(ok2.status, 200);
		assert.equal(ctrl.getVisualsScopeResolves(), 2, 'cache must invalidate once on VERSION write and stay cached');
	} finally {
		await closeCtrl(ctrl);
		rmSafe(ws.dir);
	}
});
