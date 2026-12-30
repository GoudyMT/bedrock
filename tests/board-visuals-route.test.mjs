// Intake #229-C3b (v2.6.6 Unit U6): live loopback HTTP tests for GET /api/visuals/<path>,
// BOARD_CSP_HEADER img-src 'self' directive order, active-SVG/traversal/link rejections,
// Host/Forwarded/method security rails, and owner-act passkey URL validation.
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

function sandboxBase() {
	const root = process.env.KIT_TEST_SANDBOX_ROOT;
	if (typeof root === 'string' && root.trim() !== '') {
		fs.mkdirSync(root, { recursive: true });
		return root;
	}
	return os.tmpdir();
}

function makeWorkspace(prefix = 'board-vis-') {
	const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(sandboxBase(), prefix)));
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
			let body = '';
			res.setEncoding('utf8');
			res.on('data', (chunk) => { body += chunk; });
			res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body }));
		});
		req.on('error', reject);
		req.end();
	});
}

// why: catches wrong CSP directive order, missing img-src self, premature connect-src, or HTML meta CSP drift
test('BOARD_CSP_HEADER appends img-src self at the end, omits connect-src, and matches renderHtml and GET /', async () => {
	assert.ok(BOARD_CSP_HEADER.startsWith("default-src 'none'; style-src 'unsafe-inline'; script-src 'sha256-"));
	assert.ok(BOARD_CSP_HEADER.endsWith("; img-src 'self'"), `expected img-src self at end of CSP: ${BOARD_CSP_HEADER}`);
	assert.equal(BOARD_CSP_HEADER.includes('connect-src'), false, 'connect-src must stay omitted until v2.7.0');

	const ws = makeWorkspace('board-vis-csp-');
	const ctrl = createBoardServer(ws.root, { common: ws.common, pollMs: 0, pingMs: 0, currentPrDir: 'pr-229' });
	try {
		const html = renderHtml(buildSummary(ws.root));
		assert.ok(html.includes(`<meta http-equiv="Content-Security-Policy" content="${BOARD_CSP_HEADER}">`));

		const { port } = await listenLoopback(ctrl);
		const res = await httpRequest({ port, reqPath: '/', headers: { Host: `127.0.0.1:${port}` } });
		assert.equal(res.status, 200);
		assert.equal(res.headers['content-security-policy'], BOARD_CSP_HEADER);
		assert.ok(res.body.includes(`<meta http-equiv="Content-Security-Policy" content="${BOARD_CSP_HEADER}">`));
		assert.equal(res.body.includes('connect-src'), false);
	} finally {
		await closeCtrl(ctrl);
		rmSafe(ws.dir);
	}
});

// why: catches missing sandbox/nosniff/no-store headers or cross-PR leaks on GET /api/visuals/<path>
test('GET /api/visuals/<path> serves current-PR SVG with sandbox CSP and blocks cross-PR, root, and unset scopes', async () => {
	const ws = makeWorkspace('board-vis-ok-');
	writeVisual(ws.root, ['pr-229', 'overview.svg'], VALID_SVG);
	writeVisual(ws.root, ['pr-100', 'other.svg'], VALID_SVG);
	writeVisual(ws.root, ['root-level.svg'], VALID_SVG);

	const ctrl = createBoardServer(ws.root, {
		common: ws.common,
		pollMs: 0,
		pingMs: 0,
		currentPrDir: 'pr-229',
	});
	try {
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
		const crossDoc = JSON.parse(crossRes.body);
		assert.equal(crossDoc.ok, false);
		assert.equal(crossDoc.schemaVersion, BOARD_SCHEMA_VERSION);
		assert.equal(crossRes.body.includes(ws.root), false);

		// Root-level visual outside currentPrDir must fail closed with 403.
		const rootRes = await httpRequest({
			port,
			reqPath: '/api/visuals/root-level.svg',
			headers: { Host: `127.0.0.1:${port}` },
		});
		assert.equal(rootRes.status, 403);

		// Missing SVG inside allowed currentPrDir returns 404 JSON.
		const missingRes = await httpRequest({
			port,
			reqPath: '/api/visuals/pr-229/missing.svg',
			headers: { Host: `127.0.0.1:${port}` },
		});
		assert.equal(missingRes.status, 404);
		assert.equal(JSON.parse(missingRes.body).ok, false);
	} finally {
		await closeCtrl(ctrl);
		rmSafe(ws.dir);
	}

	// Default scope derived from repo VERSION when currentPrDir is omitted, and fail-closed when VERSION is absent.
	const wsVer = makeWorkspace('board-vis-ver-');
	fs.writeFileSync(path.join(wsVer.root, 'VERSION'), '2.6.6\n', 'utf8');
	writeVisual(wsVer.root, ['v2.6.6', 'chart.svg'], VALID_SVG);
	writeVisual(wsVer.root, ['v2.6.5', 'old.svg'], VALID_SVG);
	const ctrlVer = createBoardServer(wsVer.root, { common: wsVer.common, pollMs: 0, pingMs: 0 });
	const wsNoVer = makeWorkspace('board-vis-nover-');
	writeVisual(wsNoVer.root, ['v2.6.6', 'chart.svg'], VALID_SVG);
	const ctrlNoVer = createBoardServer(wsNoVer.root, { common: wsNoVer.common, pollMs: 0, pingMs: 0 });
	try {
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

		const { port: pNoVer } = await listenLoopback(ctrlNoVer);
		const deniedUnset = await httpRequest({
			port: pNoVer,
			reqPath: '/api/visuals/v2.6.6/chart.svg',
			headers: { Host: `127.0.0.1:${pNoVer}` },
		});
		assert.equal(deniedUnset.status, 403);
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
	const goodFile = writeVisual(ws.root, [prDir, 'clean.svg'], VALID_SVG);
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

	const ctrl = createBoardServer(ws.root, {
		common: ws.common,
		pollMs: 0,
		pingMs: 0,
		allowedVisualsDir: prDir,
	});
	try {
		const { port } = await listenLoopback(ctrl);
		assert.ok(fs.existsSync(goodFile));

		const badPaths = [
			'/api/visuals/',
			'/api/visuals/../package.json',
			'/api/visuals/%2e%2e/package.json',
			`/api/visuals/${prDir}/..%2fpr-100%2fother.svg`,
			`/api/visuals/${prDir}/sub%5cfile.svg`,
			`/api/visuals/${prDir}/%c0%af.svg`,
			`/api/visuals/${prDir}/not-svg.png`,
		];
		for (const reqPath of badPaths) {
			const res = await httpRequest({ port, reqPath, headers: { Host: `127.0.0.1:${port}` } });
			assert.ok(res.status === 400 || res.status === 403 || res.status === 404, `${reqPath} got ${res.status}`);
			assert.equal(res.body.includes(ws.root), false);
		}

		const hardRes = await httpRequest({
			port,
			reqPath: `/api/visuals/${prDir}/hard.svg`,
			headers: { Host: `127.0.0.1:${port}` },
		});
		assert.equal(hardRes.status, 403);
		assert.equal(JSON.parse(hardRes.body).ok, false);

		const symRes = await httpRequest({
			port,
			reqPath: symReqPath,
			headers: { Host: `127.0.0.1:${port}` },
		});
		assert.equal(symRes.status, 403);
		assert.equal(JSON.parse(symRes.body).ok, false);
	} finally {
		await closeCtrl(ctrl);
		rmSafe(ws.dir);
	}
});

// why: catches active SVG vectors (DOCTYPE/ENTITY, script, quote-safe on*=, split-entity schemes, SMIL) slipping past the route
test('GET /api/visuals/<path> rejects XML DOCTYPE/ENTITY, quote-safe on*=, split-entity schemes, external refs, and SMIL', async () => {
	const ws = makeWorkspace('board-vis-xss-');
	const prDir = 'pr-229';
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

	const ctrl = createBoardServer(ws.root, {
		common: ws.common,
		pollMs: 0,
		pingMs: 0,
		currentPrDir: prDir,
	});
	try {
		const { port } = await listenLoopback(ctrl);
		for (const name of Object.keys(vectors)) {
			const res = await httpRequest({
				port,
				reqPath: `/api/visuals/${prDir}/${name}`,
				headers: { Host: `127.0.0.1:${port}` },
			});
			assert.equal(res.status, 403, `expected 403 for active SVG ${name}, got ${res.status}`);
			const doc = JSON.parse(res.body);
			assert.equal(doc.ok, false);
			assert.equal(doc.schemaVersion, BOARD_SCHEMA_VERSION);
		}
	} finally {
		await closeCtrl(ctrl);
		rmSafe(ws.dir);
	}
});

// why: catches POST/PUT/DELETE, Forwarded/X-Forwarded-*, or DNS-rebinding Host headers bypassing visuals route guards
test('GET /api/visuals/<path> preserves POST 405, Forwarded 403, and bad Host 403 rails', async () => {
	const ws = makeWorkspace('board-vis-rails-');
	writeVisual(ws.root, ['pr-229', 'safe.svg'], VALID_SVG);
	const ctrl = createBoardServer(ws.root, {
		common: ws.common,
		pollMs: 0,
		pingMs: 0,
		currentPrDir: 'pr-229',
	});
	try {
		const { port } = await listenLoopback(ctrl);
		const target = '/api/visuals/pr-229/safe.svg';

		for (const method of ['POST', 'PUT', 'DELETE']) {
			const res = await httpRequest({ port, method, reqPath: target, headers: { Host: `127.0.0.1:${port}` } });
			assert.equal(res.status, 405, `${method} ${target} must return 405`);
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
	} finally {
		await closeCtrl(ctrl);
		rmSafe(ws.dir);
	}
});

// why: catches unvalidated owner-act passkey URLs leaking attacker origins into /api/snapshot or gapTelemetry
test('owner-act passkey URL validation accepts localhost:47831 and *.ts.net and rejects unsafe URLs fail-closed', async () => {
	const ws = makeWorkspace('board-vis-owneract-');
	try {
		const snapDefault = buildBoardSnapshot(ws.root, { common: ws.common });
		assert.ok(snapDefault.ownerAct && snapDefault.ownerAct.ok === true);
		assert.equal(snapDefault.ownerAct.url, 'http://localhost:47831');
		assert.equal(snapDefault.ownerAct.mode, 'localhost');
		assert.equal(snapDefault.gapTelemetry.needsYouPasskey.ownerActUrl, 'http://localhost:47831');

		const snapLocal = buildBoardSnapshot(ws.root, {
			common: ws.common,
			ownerActUrl: 'http://localhost:47831',
		});
		assert.equal(snapLocal.ownerAct.ok, true);
		assert.equal(snapLocal.ownerAct.url, 'http://localhost:47831');
		assert.equal(snapLocal.ownerAct.mode, 'localhost');

		const snapTs = buildBoardSnapshot(ws.root, {
			common: ws.common,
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
				common: ws.common,
				ownerActUrl: badUrl,
			});
			assert.equal(snapBad.ownerAct.ok, false, `expected bad ownerActUrl rejected: ${badUrl}`);
			assert.equal(snapBad.ownerAct.url, null);
			assert.notEqual(snapBad.gapTelemetry.needsYouPasskey.ownerActUrl, badUrl);
		}

		// Verify live HTTP /api/snapshot exposes validated Tailscale owner-act URL cleanly.
		const ctrl = createBoardServer(ws.root, {
			common: ws.common,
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
