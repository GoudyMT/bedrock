// Intake #229-C3a (v2.6.6 Unit U5): read-only gap-telemetry aggregation, safe local SVG sanitizer,
// and owner-act passkey URL validation over live-snapshot.mjs + safe-read.mjs.
import { test } from './harness.mjs';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import kitTemp from '../project/.claude/kit-temp.cjs';
import { readLiveSnapshot } from '../user/kit-tools/live-snapshot.mjs';
import {
	APPROVE_KINDS,
	DEFAULT_APPROVE_PORT,
	DEFAULT_SPAWN_TTL_MS,
	GAP_TELEMETRY_ROLLBACK_CONFIG,
	GAP_TELEMETRY_SCHEMA_VERSION,
	GAP_TELEMETRY_STREAM_DESCRIPTOR,
	MAX_GAP_LOG_BYTES,
	NODE_BARRED_FLAGS,
	buildGapTelemetry,
	buildGapTelemetrySnapshot,
	buildNeedsYouPasskeyLinks,
	buildPasskeyLink,
	readAgentTelemetry,
	readBlindReviewerProgress,
	readCheckTelemetry,
	readDagRolloverQueue,
	readLiveEta,
	readPrVisualsGap,
	resolveOwnerActUrl,
	resolveSafeLocalSvg,
	sanitizeGapText,
	validateOwnerActUrl,
} from '../user/kit-tools/gap-telemetry.mjs';

function mkFixture(goldenMode = 'shadow') {
	const dir = fs.realpathSync.native(kitTemp.makeTemp('gap-tel-'));
	const common = path.join(dir, 'git-common');
	fs.mkdirSync(common, { recursive: true });
	fs.mkdirSync(path.join(dir, 'docs', 'visuals'), { recursive: true });
	fs.mkdirSync(path.join(dir, 'docs', 'ledger'), { recursive: true });
	fs.writeFileSync(path.join(dir, 'kit.config.json'), JSON.stringify({
		contextLimits: { worker: 110000, lead: 250000, reviewerCloseout: 315000 },
		goldenLine: { mode: goldenMode, promptCacheTtlDefault: '1h', rollbackTargets: { keeperEnabled: false } },
	}));
	return { dir, common };
}

function sha16(text) {
	return crypto.createHash('sha256').update(String(text), 'utf8').digest('hex').slice(0, 16);
}

function linkDir(target, at) {
	fs.symlinkSync(target, at, process.platform === 'win32' ? 'junction' : 'dir');
}

// why: guards rule:security-standards GAP_TELEMETRY_STREAM_DESCRIPTOR and module constants stay frozen, read-only GET, and null rollbackLatchPath
test('GAP_TELEMETRY_STREAM_DESCRIPTOR and module constants are frozen, read-only GET, and rollbackLatchPath null', () => {
	assert.equal(GAP_TELEMETRY_SCHEMA_VERSION, 1);
	assert.equal(MAX_GAP_LOG_BYTES, 512 * 1024);
	assert.equal(DEFAULT_SPAWN_TTL_MS, 15 * 60 * 1000);
	assert.equal(DEFAULT_APPROVE_PORT, 47831);
	assert.equal(Object.isFrozen(GAP_TELEMETRY_STREAM_DESCRIPTOR), true);
	assert.equal(GAP_TELEMETRY_STREAM_DESCRIPTOR.id, 'gapTelemetry');
	assert.equal(GAP_TELEMETRY_STREAM_DESCRIPTOR.readOnly, true);
	assert.equal(GAP_TELEMETRY_STREAM_DESCRIPTOR.method, 'GET');
	assert.equal(GAP_TELEMETRY_STREAM_DESCRIPTOR.boardMethod, 'GET');
	assert.equal(GAP_TELEMETRY_STREAM_DESCRIPTOR.schemaVersion, 1);
	assert.equal(GAP_TELEMETRY_STREAM_DESCRIPTOR.rollbackLatchPath, null);
	assert.equal(typeof GAP_TELEMETRY_STREAM_DESCRIPTOR.build, 'function');
	assert.equal(typeof GAP_TELEMETRY_STREAM_DESCRIPTOR.read, 'function');
	assert.equal(Object.isFrozen(GAP_TELEMETRY_ROLLBACK_CONFIG), true);
	assert.equal(GAP_TELEMETRY_ROLLBACK_CONFIG.rollbackLatchPath, null);
	assert.equal(Object.isFrozen(APPROVE_KINDS), true);
	assert.deepEqual([...APPROVE_KINDS].sort(), ['owner-act', 'run-script', 'test-scope']);
	assert.equal(Object.isFrozen(NODE_BARRED_FLAGS), true);
	assert.equal(NODE_BARRED_FLAGS.includes('-e'), true);
	assert.equal(NODE_BARRED_FLAGS.includes('--import'), true);
});

// why: catches duplicate leases, collapsed empty-unit spawns, immortal stale spawns, wrong tier or policy, or unclamped cacheHitPct.
test('readAgentTelemetry merges leases, separates empty-unit spawns with 15m TTL, clamps tokens, and applies T1-T4 and family policy', () => {
	const { dir, common } = mkFixture('enforce');
	try {
		const nowMs = Date.parse('2026-12-30T12:05:00.000Z');
		const longRole = 'custom-very-long-role-name-exceeding-32-chars';
		const longUnit = 'UNIT-VERY-LONG-IDENTIFIER-EXCEEDING-32';

		// Live leases + 1 expired lease (must be excluded by contracts.mjs activeLeases)
		fs.writeFileSync(path.join(common, 'kit-leases.json'), JSON.stringify({
			leases: [
				{ id: 'checker-a1b2', role: 'checker', unit: 'U1', session: 'sess-1', expiresAt: '2026-12-30T12:15:00.000Z', expiresAtMs: nowMs + 600000 },
				{ id: 'test-reviewer-c3d4', role: 'test-reviewer', unit: '', session: 'sess-2', expiresAt: '2026-12-30T12:15:00.000Z', expiresAtMs: nowMs + 600000 },
				{ id: 'long-slot-1', role: longRole, unit: longUnit, session: 'sess-long', expiresAt: '2026-12-30T12:15:00.000Z', expiresAtMs: nowMs + 600000 },
				{ id: 'checker-expired', role: 'checker', unit: 'U9', session: 'sess-old', expiresAt: '2026-12-30T11:00:00.000Z', expiresAtMs: nowMs - 60000 },
			],
		}) + '\n');

		const eventRows = [
			{ kind: 'lease', at: '2026-12-30T12:00:00.000Z', unit: 'U1', role: 'checker', msg: 'acquire checker-a1b2' },
			{ kind: 'lease', at: '2026-12-30T12:00:10.000Z', unit: '', role: 'test-reviewer', msg: 'acquire test-reviewer-c3d4' },
			{ kind: 'lease', at: '2026-12-30T12:00:15.000Z', unit: longUnit, role: longRole, msg: 'acquire long-slot-1' },
			{ kind: 'spawn', at: '2026-12-30T12:00:20.000Z', unit: '', role: 'researcher', msg: 'Agent concurrent' },
			{ kind: 'spawn', at: '2026-12-30T12:00:40.000Z', unit: '', role: 'researcher', msg: 'Agent concurrent' },
			{ kind: 'spawn', at: '2026-12-30T12:01:00.000Z', unit: '', role: 'researcher', msg: 'Agent concurrent' },
			{ kind: 'spawn', at: '2026-12-30T12:01:20.000Z', unit: '', role: 'general', msg: 'Agent concurrent' },
			{ kind: 'spawn', at: '2026-12-30T12:02:00.000Z', unit: 'U2', role: 'worker', msg: 'Agent concurrent' },
			{ kind: 'spawn', at: '2026-12-30T12:02:30.000Z', unit: 'U3', role: 'builder', msg: 'Agent concurrent' },
		];
		fs.writeFileSync(path.join(common, 'kit-events.jsonl'), eventRows.map((r) => JSON.stringify(r)).join('\n') + '\n');

		// Context source 1: standard usage.json object
		const usageDir = path.join(dir, 'session-u2');
		fs.mkdirSync(usageDir, { recursive: true });
		fs.writeFileSync(path.join(usageDir, 'usage.json'), JSON.stringify({
			turns: [{ inputTokens: 1000, cachedReadTokens: 9000, cacheCreationTokens: 0, outputTokens: 500 }],
		}));

		// Context source 2: signals.json + array sibling usage.json
		const sigDir = path.join(dir, 'session-u1');
		fs.mkdirSync(sigDir, { recursive: true });
		const sigFile = path.join(sigDir, 'signals.json');
		fs.writeFileSync(sigFile, JSON.stringify({ contextTokensUsed: 55000 }));
		fs.writeFileSync(path.join(sigDir, 'usage.json'), JSON.stringify([
			{ inputTokens: 1000, cachedReadTokens: 3000, cacheCreationTokens: 0, outputTokens: 200 },
		]));

		// Context source 3: negative-token usage.json and transcript.jsonl (clamped to [0, 100])
		const negDir = path.join(dir, 'session-neg');
		fs.mkdirSync(negDir, { recursive: true });
		const negUsage = path.join(negDir, 'usage.json');
		fs.writeFileSync(negUsage, JSON.stringify([{ inputTokens: -200000, cachedReadTokens: 250000, outputTokens: 100 }]));
		const negTx = path.join(negDir, 'transcript.jsonl');
		fs.writeFileSync(negTx, JSON.stringify({
			message: { role: 'assistant', id: 'msg-neg', usage: { input_tokens: -200000, cache_read_input_tokens: 250000, output_tokens: 50 } },
		}) + '\n');
		const negSub = path.join(negDir, 'sub');
		fs.mkdirSync(negSub, { recursive: true });
		const negCacheUsage = path.join(negSub, 'usage.json');
		fs.writeFileSync(negCacheUsage, JSON.stringify([{ inputTokens: 1000, cachedReadTokens: -500, outputTokens: 50 }]));

		const out = readAgentTelemetry(dir, common, {
			nowMs,
			agentMeta: {
				'worker:U2': { model: 'claude-sonnet-5-5', family: 'C1M' },
				'checker:U1': { model: 'gemini-4-neon', family: 'ACP' },
				'builder:U3': { model: 'claude-haiku-5-5', family: 'C1M' },
				'test-reviewer-c3d4': { model: 'claude-fable-5-2', family: 'C1M' },
			},
			contextSources: {
				'worker:U2': path.join(usageDir, 'usage.json'),
				'checker:U1': sigFile,
				'spawn:researcher:1': negUsage,
				'spawn:researcher:2': negTx,
				'spawn:researcher:3': negCacheUsage,
			},
		});

		assert.equal(out.schemaVersion, 1);
		assert.equal(out.spawnTtlMs, DEFAULT_SPAWN_TTL_MS);
		assert.equal(out.agents.length, 9);
		assert.equal(out.expiredSpawnCount, 0);

		const researchers = out.agents.filter((a) => a.role === 'researcher');
		assert.deepEqual(researchers.map((r) => r.id), ['spawn:researcher:1', 'spawn:researcher:2', 'spawn:researcher:3']);
		assert.equal(researchers.every((r) => r.source === 'spawn' && r.livenessGap === true && r.stale === false), true);
		assert.equal(researchers[0].cacheHitPct, 100);
		assert.equal(researchers[1].cacheHitPct, 100);
		assert.equal(researchers[2].cacheHitPct, 0);

		const w2 = out.agents.find((a) => a.id === 'spawn:worker:U2');
		assert.equal(w2.tier, 'T2');
		assert.equal(w2.contextTokens, 10500);
		assert.equal(w2.contextGap, false);
		assert.equal(w2.cacheHitPct, 90);
		assert.equal(w2.maxPings, 9);
		assert.equal(w2.keeperEnabled, true);
		assert.equal(w2.heartbeatActive, true);
		// Deterministic cacheExpiresAt based on 5m C1M TTL from 12:02:00 -> 12:07:00
		assert.equal(w2.cacheExpiresAt, '2026-12-30T12:07:00.000Z');

		const b3 = out.agents.find((a) => a.id === 'spawn:builder:U3');
		assert.equal(b3.tier, 'T1');

		const chk = out.agents.find((a) => a.id === 'checker:U1');
		assert.equal(chk.slotId, 'checker-a1b2');
		assert.equal(chk.source, 'lease');
		assert.equal(chk.livenessGap, false);
		assert.equal(chk.tier, 'T3');
		assert.equal(chk.contextTokens, 55000);
		assert.equal(chk.contextPct, 50);
		assert.equal(chk.cacheHitPct, 75);
		assert.equal(chk.maxPings, 0);
		assert.equal(chk.heartbeatActive, false);

		const tr = out.agents.find((a) => a.slotId === 'test-reviewer-c3d4');
		assert.equal(tr.tier, 'T4');

		// 32-char aligned role/unit truncation on long lease
		const longRec = out.agents.find((a) => a.slotId === 'long-slot-1');
		assert.equal(longRec.role.length, 32);
		assert.equal(longRec.unit.length, 32);

		// 15m TTL expiry moves spawn-only agents to staleAgents
		const laterMs = nowMs + DEFAULT_SPAWN_TTL_MS + 60000;
		const aged = readAgentTelemetry(dir, common, { nowMs: laterMs });
		assert.equal(aged.agents.filter((a) => a.source === 'spawn').length, 0);
		assert.equal(aged.expiredSpawnCount, 6);
		assert.equal(aged.staleAgents.length, 6);
		assert.equal(aged.staleAgents.every((a) => a.stale === true && a.status === 'stale' && a.livenessGap === true), true);

		// Active rollback latch disables keeper and caps pings at 0
		const latchPath = path.join(common, 'g8-golden-rollback.json');
		fs.writeFileSync(latchPath, JSON.stringify({ active: true, reason: 'test latch' }));
		const rolled = readAgentTelemetry(dir, common, {
			nowMs,
			agentMeta: { 'worker:U2': { model: 'claude-sonnet-5-5', family: 'C1M' } },
		});
		const w2Rolled = rolled.agents.find((a) => a.id === 'spawn:worker:U2');
		assert.equal(w2Rolled.rollbackActive, true);
		assert.equal(w2Rolled.keeperEnabled, false);
		assert.equal(w2Rolled.maxPings, 0);
		assert.equal(w2Rolled.heartbeatActive, false);
		fs.unlinkSync(latchPath);

		// unit-close retires unit-scoped spawn
		fs.appendFileSync(path.join(common, 'kit-events.jsonl'), JSON.stringify({
			kind: 'unit-close',
			at: '2026-12-30T12:04:00.000Z',
			unit: 'U2',
			role: 'lead',
			msg: 'closed',
		}) + '\n');
		const afterClose = readAgentTelemetry(dir, common, { nowMs });
		assert.equal(afterClose.agents.some((a) => a.id === 'spawn:worker:U2'), false);
	} finally {
		fs.rmSync(dir, { recursive: true, force: true });
	}
});

// why: catches SVG XSS, DOCTYPE/ENTITY, quote-safe on*=, split-entity schemes, SMIL, external href/src, traversal, allowedDir escape, or symlink/hardlink bypass.
test('resolveSafeLocalSvg enforces docs/visuals and currentPrDir scoping, blocks all active SVG vectors, and marks PR gap', () => {
	const { dir } = mkFixture();
	try {
		const visDir = path.join(dir, 'docs', 'visuals');
		const prDir = path.join(visDir, 'v2.6.6');
		const otherDir = path.join(visDir, 'v2.6.5');
		fs.mkdirSync(prDir, { recursive: true });
		fs.mkdirSync(otherDir, { recursive: true });

		const goodSvg = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 10 10"><rect width="10" height="10"/></svg>';
		fs.writeFileSync(path.join(prDir, 'overview.svg'), goodSvg);
		fs.writeFileSync(path.join(otherDir, 'old.svg'), goodSvg);

		const badVectors = {
			'xss-script.svg': '<svg><script>alert(1)</script></svg>',
			'xss-foreign.svg': '<svg><foreignObject><body/></foreignObject></svg>',
			'xss-entity.svg': '<svg><a href="javascript&#58;alert(1)"><rect width="5" height="5"/></a></svg>',
			'xss-hex-split.svg': '<svg><a href="java&#x73;cript:alert(1)"><rect width="5" height="5"/></a></svg>',
			'xss-named-split.svg': '<svg><a href="jav&#x09;a&#x73;cript&colon;alert(1)"><rect width="5" height="5"/></a></svg>',
			'xss-data.svg': '<svg><a href="data:text/html,<svg/>"><rect width="5" height="5"/></a></svg>',
			'xss-ext-href.svg': '<svg><a href="https://evil.example/a"><rect width="5" height="5"/></a></svg>',
			'xss-ext-src.svg': '<svg><image src="https://evil.example/a.png"/></svg>',
			'xss-proto-rel.svg': '<svg><a xlink:href="//evil.example/a"><rect width="5" height="5"/></a></svg>',
			'xss-slash-on.svg': '<svg/onload=alert(1)><rect width="5" height="5"/></svg>',
			'xss-attr-gt.svg': '<svg data-x=">" onload="alert(1)"><rect width="5" height="5"/></svg>',
			'xss-doctype.svg': '<!DOCTYPE svg [<!ENTITY x "<script>alert(1)</script>">]><svg>&x;</svg>',
			'xss-smil-set.svg': '<svg><rect width="5" height="5"><set attributeName="fill" to="red"/></rect></svg>',
			'xss-smil-anim.svg': '<svg><rect width="5" height="5"><animate attributeName="x" from="0" to="10"/></rect></svg>',
			'xss-smil-xform.svg': '<svg><rect width="5" height="5"><animateTransform attributeName="transform" type="rotate" from="0" to="90"/></rect></svg>',
			'xss-smil-motion.svg': '<svg><rect width="5" height="5"><animateMotion path="M0,0 L10,10"/></rect></svg>',
		};
		for (const [name, body] of Object.entries(badVectors)) {
			fs.writeFileSync(path.join(visDir, name), body);
		}

		// Hardlink outside docs/visuals
		const hardTarget = path.join(dir, 'outside.svg');
		fs.writeFileSync(hardTarget, goodSvg);
		fs.linkSync(hardTarget, path.join(visDir, 'hardlinked.svg'));

		// Directory junction escaping docs/visuals
		const extDir = path.join(dir, 'ext-visuals');
		fs.mkdirSync(extDir, { recursive: true });
		fs.writeFileSync(path.join(extDir, 'escaped.svg'), goodSvg);
		linkDir(extDir, path.join(visDir, 'junc-sub'));

		// PR gap: unset scope fails closed; scoped currentPrDir lists only that PR's safe SVGs
		const prGapUnset = readPrVisualsGap(dir);
		assert.equal(prGapUnset.gap, true);
		assert.equal(prGapUnset.scopeUnset, true);
		assert.equal(prGapUnset.pr, null);
		assert.deepEqual(prGapUnset.prs, []);
		assert.equal(prGapUnset.prDrawerUnlocked, false);
		assert.equal(prGapUnset.offlineOnly, true);
		assert.deepEqual(prGapUnset.visuals, []);

		const prGap = readPrVisualsGap(dir, { currentPrDir: 'v2.6.6' });
		assert.equal(prGap.gap, true);
		assert.equal(prGap.scopeUnset, false);
		assert.deepEqual(prGap.visuals.map((v) => v.name), ['v2.6.6/overview.svg']);

		const prGapJunc = readPrVisualsGap(dir, { currentPrDir: 'junc-sub' });
		assert.equal(prGapJunc.symlinkBlocked, true);
		assert.deepEqual(prGapJunc.visuals, []);

		// Primary signature: resolveSafeLocalSvg(relPath, opts)
		const ok = resolveSafeLocalSvg('v2.6.6/overview.svg', { root: dir, currentPrDir: 'v2.6.6' });
		assert.equal(ok.ok, true);
		assert.equal(ok.status, 200);
		assert.equal(ok.headers['content-security-policy'], "default-src 'none'; sandbox");
		assert.equal(ok.headers['x-content-type-options'], 'nosniff');
		assert.equal(ok.headers['cache-control'], 'no-store');

		// Legacy positional signature: resolveSafeLocalSvg(root, relPath)
		const okPos = resolveSafeLocalSvg(dir, 'v2.6.6/overview.svg');
		assert.equal(okPos.ok, true);
		assert.equal(okPos.status, 200);

		// Cross-PR directory rejected when currentPrDir / allowedDir is set
		const crossPr = resolveSafeLocalSvg('v2.6.5/old.svg', { root: dir, currentPrDir: 'v2.6.6' });
		assert.equal(crossPr.ok, false);
		assert.equal(crossPr.status, 403);

		const badAllowed = resolveSafeLocalSvg('v2.6.6/overview.svg', { root: dir, allowedDir: '../outside' });
		assert.equal(badAllowed.ok, false);
		assert.equal(badAllowed.status, 403);

		for (const name of Object.keys(badVectors)) {
			const res = resolveSafeLocalSvg(name, { root: dir });
			assert.equal(res.ok, false, `expected ${name} to fail`);
			assert.equal(res.status, 403, `expected 403 for ${name}, got ${res.status}`);
		}
		assert.equal(resolveSafeLocalSvg('../outside-secret.json', { root: dir }).status, 400);
		assert.equal(resolveSafeLocalSvg('hardlinked.svg', { root: dir }).status, 403);
		assert.equal(resolveSafeLocalSvg('junc-sub/escaped.svg', { root: dir }).status, 403);
	} finally {
		fs.rmSync(dir, { recursive: true, force: true });
	}
});

// why: catches historical sweep-dir inflation, host-path contract leaks, stale pause after resume, canary reads, or write-side side effects.
test('readBlindReviewerProgress scopes open-round sha16 slots, caps historicalRoundDirs at 64, clears pause on resume, never reads canary, and readCheckTelemetry is strictly RO', () => {
	const { dir, common } = mkFixture();
	try {
		const nowMs = Date.parse('2026-12-30T12:05:00.000Z');
		fs.writeFileSync(path.join(common, 'kit-leases.json'), JSON.stringify({
			leases: [
				{ id: 'checker-r1', role: 'checker', unit: 'U1', session: 's1', expiresAt: '2026-12-30T12:15:00.000Z', expiresAtMs: nowMs + 600000 },
				{ id: 'checker-old', role: 'checker', unit: 'U0', session: 's0', expiresAt: '2026-12-30T11:00:00.000Z', expiresAtMs: nowMs - 5000 },
			],
		}) + '\n');

		const tok = ['sk', 'ant', 'a'.repeat(24)].join('-');
		const evLines = [
			JSON.stringify({ kind: 'spawn', at: '2026-12-30T12:00:00.000Z', unit: 'U1', role: 'reviewer', msg: 'Agent concurrent' }),
			JSON.stringify({ kind: 'verify', tool: 'verify-quick', ok: true, faults: 0, msg: `clean ${tok}`, at: '2026-12-30T12:01:00.000Z' }),
			JSON.stringify({ kind: 'static', tool: 'coherence-audit', ok: false, faults: 2, msg: '2 faults found', at: '2026-12-30T12:02:00.000Z' }),
			JSON.stringify({ kind: 'static', tool: 'audit', ok: true, faults: 0, msg: 'notes clean', at: '2026-12-30T12:03:00.000Z' }),
		];
		const eventsPath = path.join(common, 'kit-events.jsonl');
		const eventsRaw = evLines.join('\n') + '\n';
		fs.writeFileSync(eventsPath, eventsRaw);

		const headSha = 'a'.repeat(40);
		const winContract = ['C:', 'Users', 'alice', 'worktrees', 'reports', 'sweeps', '2026-12-29-v2.6.5-contract.json'].join('\\');
		const nixContract = ['', 'Users', 'alice', 'repo', 'reports', 'sweeps', '2026-12-30-v2.6.6-contract.json'].join('/');

		const closedDecLine = JSON.stringify({
			time: '2026-12-30T12:01:00.000Z', kind: 'decision', contract: winContract,
			hash: 'b'.repeat(64), agents: 2, decision: 'approved', head: headSha, prev: '',
		});
		const refusedLine = JSON.stringify({
			time: '2026-12-30T12:01:30.000Z', kind: 'decision', contract: winContract,
			hash: 'b'.repeat(64), agents: 2, decision: 'refused', head: headSha, prev: '',
		});
		const outcomeLine = JSON.stringify({
			time: '2026-12-30T12:02:00.000Z', kind: 'outcome', contract: winContract,
			findings: 3, real: 2, duplicates: 1, tokens: 42000,
			roles: [
				{ agent: 'ag-1', model: 'claude-opus-5-5', tokens: 20000, role: 'security' },
				{ agent: 'ag-2', model: 'gemini-4-neon', tokens: 22000, role: 'correctness', crashed: 'ag-crashed-1' },
			],
			prev: '',
		});
		const pauseLine = JSON.stringify({ time: '2026-12-30T12:02:15.000Z', kind: 'pause', reason: 'tokens over budget', prev: '' });
		const resumeLine = JSON.stringify({ time: '2026-12-30T12:02:30.000Z', kind: 'resume', proof: 'popup', tap: 'tap-1', at: '2026-12-30T12:02:30.000Z', prev: '' });
		const openOwnerYesLine = JSON.stringify({
			time: '2026-12-30T12:03:00.000Z', kind: 'owner-yes', contract: nixContract,
			hash: 'd'.repeat(64), agents: 2, roleOf: [0, 1], head: headSha, prev: '',
		});
		const retryLine = JSON.stringify({
			time: '2026-12-30T12:03:30.000Z', kind: 'retry', contract: nixContract,
			hash: 'd'.repeat(64), role: 2, crashed: 'ag-crashed-2', prev: '',
		});
		const warnLine = JSON.stringify({ time: '2026-12-30T12:04:00.000Z', kind: 'warning', contract: nixContract, reason: 'model mismatch', prev: '' });

		fs.writeFileSync(
			path.join(common, 'kit-sweep-approvals.jsonl'),
			[closedDecLine, refusedLine, outcomeLine, pauseLine, resumeLine, openOwnerYesLine, retryLine, warnLine].join('\n') + '\n',
		);

		const closedSha = sha16(closedDecLine);
		const openSha = sha16(openOwnerYesLine);
		const closedDir = path.join(common, 'kit-sweep-starts', closedSha);
		fs.mkdirSync(closedDir, { recursive: true });
		for (let k = 1; k <= 5; k += 1) fs.writeFileSync(path.join(closedDir, `old-slot-${k}`), `old-${k}`);
		for (let i = 0; i < 65; i += 1) {
			const hDir = path.join(common, 'kit-sweep-starts', `hist-${String(i).padStart(3, '0')}`);
			fs.mkdirSync(hDir, { recursive: true });
			fs.writeFileSync(path.join(hDir, 'slot-1'), 'old');
		}
		const openDir = path.join(common, 'kit-sweep-starts', openSha);
		fs.mkdirSync(openDir, { recursive: true });
		fs.writeFileSync(path.join(openDir, 'slot-1'), 'tool-use-1');
		fs.writeFileSync(path.join(openDir, 'slot-2'), 'tool-use-2');
		fs.writeFileSync(path.join(openDir, 'slot-2.retry'), 'tool-use-2r');

		// Canary path on disk (as hostile directory) must NEVER be opened or read
		fs.mkdirSync(path.join(common, 'kit-sweep-rules.json'), { recursive: true });
		const openedPaths = [];
		const origOpenSync = fs.openSync;
		const origReadFileSync = fs.readFileSync;
		fs.openSync = function patchedOpenSync(p, ...rest) {
			openedPaths.push(String(p));
			return origOpenSync.call(this, p, ...rest);
		};
		fs.readFileSync = function patchedReadFileSync(p, ...rest) {
			openedPaths.push(String(p));
			return origReadFileSync.call(this, p, ...rest);
		};
		let prog;
		try {
			prog = readBlindReviewerProgress(common, { nowMs });
		} finally {
			fs.openSync = origOpenSync;
			fs.readFileSync = origReadFileSync;
		}
		assert.equal(prog.gap, false);
		assert.equal(openedPaths.some((p) => p.endsWith('kit-sweep-rules.json')), false);
		assert.equal(prog.symlinkBlocked, false);
		assert.equal(prog.activeReviewerLeases, 1);
		assert.equal(prog.spawnedReviewerEvents, 1);
		assert.equal(prog.approvalCount, 2);
		assert.equal(prog.refusedCount, 1);
		assert.equal(prog.countsByKind.decision, 2);
		assert.equal(prog.countsByKind['owner-yes'], 1);
		assert.equal(prog.countsByKind.retry, 1);
		assert.equal(prog.countsByKind.outcome, 1);
		assert.equal(prog.countsByKind.pause, 1);
		assert.equal(prog.countsByKind.resume, 1);
		assert.equal(prog.countsByKind.warning, 1);
		assert.deepEqual(prog.openRoundShas, [openSha]);
		assert.equal(prog.startedSlots, 2);
		assert.equal(prog.retrySlotFiles, 1);
		assert.equal(prog.slotDirs.length, 1);
		assert.equal(prog.historicalRoundDirs.length, 64);
		assert.equal(prog.historicalRoundDirsCount, 66);
		assert.equal(prog.historicalRoundDirsTruncated, true);
		assert.equal(prog.truncated, true);
		assert.equal(prog.paused, false);
		assert.equal(prog.lastPause, null);
		assert.equal(prog.lastResume.proof, 'popup');
		assert.equal(prog.lastContract, '2026-12-30-v2.6.6-contract.json');
		assert.equal(prog.outcomes[0].contract, '2026-12-29-v2.6.5-contract.json');
		assert.equal(prog.retries[0].contract, '2026-12-30-v2.6.6-contract.json');
		assert.equal(JSON.stringify(prog).includes('alice'), false);
		assert.equal(JSON.stringify(prog).includes('CANARY-DO-NOT-OPEN-K218'), false);

		// Read-only check telemetry reads emitter events without mutating kit-events.jsonl
		const checks = readCheckTelemetry(common);
		assert.equal(checks.readOnly, true);
		assert.equal(checks.checks['verify-quick'].ok, true);
		assert.equal(checks.checks['verify-quick'].msg.includes(tok), false);
		assert.equal(Buffer.byteLength(JSON.stringify(checks.checks['verify-quick']), 'utf8') <= 400, true);
		assert.equal(checks.checks['coherence-audit'].ok, false);
		assert.equal(checks.checks['coherence-audit'].faults, 2);
		assert.equal(checks.checks.audit.ok, true);
		assert.equal(fs.readFileSync(eventsPath, 'utf8'), eventsRaw);
	} finally {
		fs.rmSync(dir, { recursive: true, force: true });
	}
});

// why: catches uncalibrated ETA guesses, missing gate-file handling, wrong lane-ctl object parsing, or swallowed lane faults.
test('readLiveEta handles absent gap and calibrated samples, and readDagRolloverQueue maps waves and surfaces lane faults', () => {
	const { dir, common } = mkFixture();
	try {
		// Absent gate file -> honest [GAP]
		const missingEta = readLiveEta(common, { expectedSeat: 'a1b2c3d4', c: 4, rem: 1, model: 'claude-haiku-5-5' });
		assert.equal(missingEta.gap, true);
		assert.equal(missingEta.status, 'UNMEASURED');
		assert.equal(missingEta.gateRowsCount, 0);

		// Gate file with soak row but no duration minutes -> still honest [GAP]
		fs.writeFileSync(path.join(common, 'kit-shadow-intake-193-eta-gate.jsonl'), JSON.stringify({
			at: '2026-12-30T12:00:00.000Z',
			label: 'soak-1',
			seat8: 'a1b2c3d4',
			c: 4,
			status: 'CALIBRATED',
			flagged: false,
			labeller: 'auto',
			rollbackLatchPath: null,
		}) + '\n');
		const gateOnlyEta = readLiveEta(common, { expectedSeat: 'a1b2c3d4', c: 4, rem: 1, model: 'claude-haiku-5-5' });
		assert.equal(gateOnlyEta.gap, true);
		assert.equal(gateOnlyEta.status, 'UNMEASURED');
		assert.equal(gateOnlyEta.gateRowsCount, 1);
		assert.equal(gateOnlyEta.lastGateRow.seat8, 'a1b2c3d4');

		// Calibrated samples
		const samples = [
			{ seat8: 'a1b2c3d4', c: 4, minutes: 10 },
			{ seat8: 'a1b2c3d4', c: 4, minutes: 12 },
			{ seat8: 'a1b2c3d4', c: 4, minutes: 14 },
		];
		const cal = readLiveEta(common, { history: samples, expectedSeat: 'a1b2c3d4', c: 4, rem: 1, model: 'claude-haiku-5-5' });
		assert.equal(cal.gap, false);
		assert.equal(cal.status, 'CALIBRATED');
		assert.equal(cal.ok, true);
		assert.ok(cal.lowMin > 0 && cal.highMin >= cal.lowMin);

		// Banned model refused by task-eta.mjs
		const banned = readLiveEta(common, { history: samples, expectedSeat: 'a1b2c3d4', c: 4, rem: 1, model: 'claude-opus-5-5' });
		assert.equal(banned.status, 'REFUSED');
		assert.equal(banned.ok, false);

		// Lane state + plan graph W1..W3 rollover
		const lanesFile = path.join(common, 'kit-lane-state.json');
		fs.writeFileSync(lanesFile, JSON.stringify({
			epoch: 2,
			lanes: {
				L1: { lane: 'L1', worktree: 'wt-1', role: 'builder', files: ['src/a.mjs'], status: 'active', lookahead: 0 },
			},
			locks: {},
			receipts: {},
			flushHistory: [],
		}) + '\n');

		const planMd = [
			'# Plan',
			'## Units',
			'| ID | Files | Runs |',
			'| --- | --- | --- |',
			'| U1 | `src/a.mjs` | parallel |',
			'| U2 | `src/b.mjs` | parallel |',
			'| U3 | `src/c.mjs` | after U1 |',
			'| U4 | `src/d.mjs` | parallel |',
			'| U5 | `src/e.mjs` | after U3 |',
		].join('\n') + '\n';
		fs.writeFileSync(path.join(dir, 'plan.md'), planMd);

		const dag = readDagRolloverQueue(dir, common, { planPath: 'plan.md' });
		assert.equal(dag.maxLanes, 4);
		assert.equal(dag.totalUnits, 5);
		assert.equal(dag.fault, false);
		assert.equal(dag.error, null);
		assert.equal(dag.activeLanes.length, 1);
		assert.equal(dag.activeLanes[0].lane, 'L1');
		assert.equal(dag.chains[0].units[0].id, 'U1');
		assert.equal(dag.chains[0].units[0].activeLaneId, 'L1');
		assert.equal(dag.chains[0].units[0].wave, 'W1');
		assert.equal(dag.chains[0].units[0].nextUnitId, 'U5');
		assert.equal(dag.chains[0].units[1].wave, 'W3');

		// Corrupt lane state surfaces fault
		fs.writeFileSync(lanesFile, '{corrupt-lane-json');
		const corruptDag = readDagRolloverQueue(dir, common, { planPath: 'plan.md' });
		assert.equal(corruptDag.fault, true);
		assert.equal(corruptDag.error.toLowerCase().includes('corrupt'), true);
		assert.equal(corruptDag.symlinkBlocked, false);

		// Junction at kit-lane-state.json surfaces fault + symlinkBlocked
		fs.unlinkSync(lanesFile);
		const laneTargetDir = path.join(dir, 'lane-junc-target');
		fs.mkdirSync(laneTargetDir, { recursive: true });
		linkDir(laneTargetDir, lanesFile);
		const juncDag = readDagRolloverQueue(dir, common, { planPath: 'plan.md' });
		assert.equal(juncDag.fault, true);
		assert.equal(juncDag.symlinkBlocked, true);
	} finally {
		fs.rmSync(dir, { recursive: true, force: true });
	}
});

// why: catches invalid owner-act passkey origins, NODE_BARRED bypasses, disallowed kinds, or root/docs junction escapes.
test('validateOwnerActUrl, resolveOwnerActUrl, and buildNeedsYouPasskeyLinks enforce localhost:47831 or *.ts.net, KINDS, NODE_BARRED, and asks.jsonl junction checks', () => {
	const { dir, common } = mkFixture();
	try {
		// Direct URL validation helper for U6 board.mjs reuse
		assert.equal(validateOwnerActUrl('http://localhost:47831').ok, true);
		assert.equal(validateOwnerActUrl('http://localhost:47831').mode, 'localhost');
		assert.equal(validateOwnerActUrl('https://dev-pc.tail9a.ts.net').ok, true);
		assert.equal(validateOwnerActUrl('https://dev-pc.tail9a.ts.net').mode, 'tailscale');
		assert.equal(validateOwnerActUrl('http://127.0.0.1:47831').ok, false);
		assert.equal(validateOwnerActUrl('http://dev-pc.tail9a.ts.net').ok, false);
		assert.equal(validateOwnerActUrl('https://dev-pc.local').ok, false);
		assert.equal(validateOwnerActUrl('https://evil.example.com').ok, false);
		assert.equal(validateOwnerActUrl('javascript:alert(1)').ok, false);
		assert.equal(validateOwnerActUrl('http://user:pass@localhost:47831').ok, false);

		const resLocal = resolveOwnerActUrl();
		assert.equal(resLocal.ok, true);
		assert.equal(resLocal.url, 'http://localhost:47831');
		assert.deepEqual(resLocal.passkeyOrigins, ['http://localhost:47831']);

		const resTs = resolveOwnerActUrl({ tailscaleHost: 'dev-pc.tail9a.ts.net' });
		assert.equal(resTs.ok, true);
		assert.equal(resTs.url, 'https://dev-pc.tail9a.ts.net');
		assert.deepEqual(resTs.passkeyOrigins, ['http://localhost:47831', 'https://dev-pc.tail9a.ts.net']);

		const resBadTs = resolveOwnerActUrl({ tailscaleHost: 'dev-pc.local' });
		assert.equal(resBadTs.ok, true);
		assert.equal(resBadTs.url, 'http://localhost:47831');
		assert.equal(resBadTs.tailscaleOrigin, null);

		// asks.jsonl + pending requests
		const asksFile = path.join(dir, 'docs', 'ledger', 'asks.jsonl');
		fs.writeFileSync(asksFile, JSON.stringify({
			id: 'ASK-1',
			build: 'v2.6.6',
			ts: '2026-12-30T12:00:00.000Z',
			evRef: 'ev-101',
			kind: 'permission',
			askSha256: 'a'.repeat(64),
			rootCause: 'Verification script required owner approval before execution',
		}) + '\n');

		const links = buildNeedsYouPasskeyLinks(dir, common, {
			pendingRequests: [
				{ id: 'R1', kind: 'run-script', cmd: 'node tools/check-sample.mjs --quick', summary: 'Run check' },
				{ id: 'R2', kind: 'owner-act', cmd: 'ci-fix gate-yes PR-124', summary: 'Owner CI gate approval' },
				{ id: 'R3', kind: 'shell-exec', cmd: 'node tools/check-sample.mjs', summary: 'Unknown kind' },
				{ id: 'R4', kind: 'run-script', cmd: 'git push --no-verify origin main', summary: 'Unsafe push' },
				{ id: 'R5', kind: 'run-script', cmd: 'node -e console.log(1)', summary: 'Barred node -e flag' },
				{ id: 'R6', kind: 'run-script', cmd: 'node --import=./evil.mjs tools/check-sample.mjs', summary: 'Barred node --import=' },
				{ id: 'R7', kind: 'owner-act', cmd: 'arbitrary command', summary: 'Bad owner-act syntax' },
			],
		});

		const approveTool = ['kit', 'approve'].join('-') + '.cjs';
		assert.equal(links.boardReadOnly, true);
		assert.equal(links.boardMethod, 'GET');
		assert.equal(links.ownerActUrl, 'http://localhost:47831');
		assert.equal(links.passkeyOrigin, 'http://localhost:47831');
		assert.deepEqual(links.allowedKinds.slice().sort(), ['owner-act', 'run-script', 'test-scope']);
		assert.equal(links.totalAsks, 1);
		assert.equal(links.openCount, null);
		assert.equal(links.openCountGap, true);
		assert.equal(links.asks[0].id, 'ASK-1');
		assert.equal(links.asks[0].mode, 'pc-only');

		assert.equal(links.passkeyLinks[0].mode, 'passkey-link');
		assert.equal(links.passkeyLinks[0].mutatesBoard, false);
		// pin: 1
		assert.equal(links.passkeyLinks[0].cliCommand, `node ${approveTool} approve --kind run-script -- node tools/check-sample.mjs --quick`);
		assert.equal(links.passkeyLinks[1].mode, 'passkey-link');
		assert.equal(links.passkeyLinks[1].cliCommand, `node ${approveTool} approve --kind owner-act -- ci-fix gate-yes PR-124`);
		assert.equal(links.passkeyLinks[2].mode, 'pc-only');
		assert.equal(links.passkeyLinks[3].mode, 'pc-only');
		assert.equal(links.passkeyLinks[4].mode, 'pc-only');
		assert.equal(links.passkeyLinks[5].mode, 'pc-only');
		assert.equal(links.passkeyLinks[6].mode, 'pc-only');

		const tsLink = buildPasskeyLink('test-scope', 'node --test specs/sample.test.mjs', { tailscaleHost: 'dev-pc.tail9a.ts.net' });
		assert.equal(tsLink.eligible, true);
		assert.equal(tsLink.ownerActUrl, 'https://dev-pc.tail9a.ts.net');
		assert.equal(tsLink.passkeyOrigin, 'https://dev-pc.tail9a.ts.net');

		// Junction at root/docs is caught because stopAt = root
		const extDocs = path.join(dir, 'ext-docs');
		fs.mkdirSync(path.join(extDocs, 'ledger'), { recursive: true });
		fs.writeFileSync(path.join(extDocs, 'ledger', 'asks.jsonl'), JSON.stringify({ id: 'ASK-ESC' }) + '\n');
		const docsJuncRoot = path.join(dir, 'docs-junc-root');
		fs.mkdirSync(docsJuncRoot, { recursive: true });
		linkDir(extDocs, path.join(docsJuncRoot, 'docs'));
		const docsJuncAsks = buildNeedsYouPasskeyLinks(docsJuncRoot, common);
		assert.equal(docsJuncAsks.symlinkBlocked, true);
		assert.equal(docsJuncAsks.totalAsks, 0);
	} finally {
		fs.rmSync(dir, { recursive: true, force: true });
	}
});

// why: catches redundant disk reads or numeric drift between a pre-read live-snapshot and buildGapTelemetry output.
test('buildGapTelemetry consumes injected live-snapshot with single-pass parity and zero re-reads of shared logs', () => {
	const { dir, common } = mkFixture('enforce');
	try {
		const nowMs = Date.parse('2026-12-30T12:05:00.000Z');
		const approvalLine = JSON.stringify({
			time: '2026-12-30T12:03:00.000Z',
			kind: 'owner-yes',
			contract: '2026-12-30-v2.6.6-contract.json',
			agents: 2,
			head: 'b'.repeat(40),
		});
		fs.writeFileSync(path.join(common, 'kit-events.jsonl'), [
			JSON.stringify({ kind: 'spawn', at: '2026-12-30T12:01:00.000Z', role: 'worker', unit: 'U5', msg: 'start U5' }),
			JSON.stringify({ kind: 'verify', tool: 'verify-quick', ok: true, faults: 0, msg: 'ok', at: '2026-12-30T12:02:00.000Z' }),
		].join('\n') + '\n');
		fs.writeFileSync(path.join(common, 'kit-leases.json'), JSON.stringify({
			leases: [{ id: 'checker-1', role: 'checker', unit: 'U5', expiresAt: '2026-12-30T12:15:00.000Z', expiresAtMs: nowMs + 600000 }],
		}) + '\n');
		fs.writeFileSync(path.join(common, 'kit-sweep-approvals.jsonl'), approvalLine + '\n');
		fs.writeFileSync(path.join(common, 'kit-lane-state.json'), JSON.stringify({
			epoch: 3,
			lanes: { L1: { lane: 'L1', role: 'builder', files: ['src/x.mjs'], status: 'active' } },
			locks: {},
			receipts: {},
			flushHistory: [],
		}) + '\n');

		const fresh = buildGapTelemetry({ root: dir, commonDir: common, nowMs });
		const preSnap = readLiveSnapshot({ commonDir: common, nowMs });

		// Mutate all 4 shared logs on disk after preSnap; injected snapshot MUST win without re-reading them
		fs.unlinkSync(path.join(common, 'kit-events.jsonl'));
		fs.unlinkSync(path.join(common, 'kit-leases.json'));
		fs.unlinkSync(path.join(common, 'kit-sweep-approvals.jsonl'));
		fs.unlinkSync(path.join(common, 'kit-lane-state.json'));

		const injected = buildGapTelemetry({ root: dir, commonDir: common, snapshot: preSnap, nowMs });
		assert.deepEqual(injected, fresh);
		assert.equal(injected.agentTelemetry.agents.length, 2);
		assert.equal(injected.blindReviewers.approvalCount, 1);
		assert.equal(injected.blindReviewers.openRoundShas[0], sha16(approvalLine));
		assert.equal(injected.checkTelemetry.checks['verify-quick'].ok, true);
		assert.equal(injected.dagRollover.activeLanes.length, 1);

		// Alias buildGapTelemetrySnapshot returns identical structure
		const aliasOut = buildGapTelemetrySnapshot(dir, common, { snapshot: preSnap, nowMs });
		assert.deepEqual(aliasOut, injected);
	} finally {
		fs.rmSync(dir, { recursive: true, force: true });
	}
});

// why: catches crashes, secret leaks, host-path leaks, or oversized log reads under 30% corrupt JSONL stress.
test('30% corrupt JSONL, >512 KiB log truncation, hardlink blocking, and secret/host-path scrubbing hold fail-closed', () => {
	const { dir, common } = mkFixture();
	try {
		const sk = ['sk', 'ant', 'x'.repeat(24)].join('-');
		const gl = ['glpat', 'y'.repeat(24)].join('-');
		const ghp = ['ghp', 'z'.repeat(34)].join('_');
		const winHost = ['C:', 'Users', 'alice', 'secret', 'file.txt'].join('\\');
		const nixHost = ['', 'home', 'alice', 'secret', 'file.txt'].join('/');

		const lines = [];
		for (let i = 0; i < 7; i += 1) {
			lines.push(JSON.stringify({
				id: `ASK-${i}`,
				build: 'v2.6.6',
				ts: '2026-12-30T12:00:00.000Z',
				evRef: `ev-${i}`,
				kind: 'permission',
				askSha256: 'a'.repeat(64),
				rootCause: `Owner permission required before running verification ${i}`,
			}));
		}
		lines.push('{corrupt-1');
		lines.push('not-json-2');
		lines.push('{"torn-tail-3":');
		fs.writeFileSync(path.join(dir, 'docs', 'ledger', 'asks.jsonl'), `${lines.join('\n')}\n`);
		fs.writeFileSync(path.join(common, 'kit-events.jsonl'), JSON.stringify({
			kind: 'verify',
			tool: 'verify-quick',
			ok: true,
			faults: 0,
			msg: `leak ${sk} ${gl} ${ghp} ${winHost} ${nixHost}`,
			at: '2026-12-30T12:00:00.000Z',
		}) + '\n');
		fs.writeFileSync(path.join(common, 'kit-leases.json'), JSON.stringify({
			leases: [{ id: 'slot-1', role: `checker-${sk}`, unit: `U1-${winHost}`, expiresAt: '2026-12-30T13:00:00.000Z', expiresAtMs: Date.now() + 600000 }],
		}) + '\n');

		const snap = buildGapTelemetry({
			root: dir,
			commonDir: common,
			needsYou: {
				pendingRequests: [
					{ id: 'R-LEAK', kind: 'run-script', cmd: `node ${sk}`, summary: `leak ${sk} ${gl} ${ghp} ${winHost} ${nixHost}` },
				],
			},
		});
		assert.equal(snap.needsYouPasskey.totalAsks, 7);
		assert.equal(snap.needsYouPasskey.skippedLines, 3);
		assert.equal(snap.checkTelemetry.checks['verify-quick'].msg.startsWith('leak '), true);
		assert.equal(snap.needsYouPasskey.passkeyLinks[0].summary.startsWith('leak '), true);
		const dump = JSON.stringify(snap);
		assert.equal(dump.includes(sk), false);
		assert.equal(dump.includes(gl), false);
		assert.equal(dump.includes(ghp), false);
		assert.equal(dump.includes('alice'), false);
		assert.equal(sanitizeGapText(`tok=${gl} path=${nixHost}`).includes('alice'), false);
		assert.equal(sanitizeGapText(`tok=${gl} path=${nixHost}`).includes(gl), false);

		// Oversized >512 KiB kit-events.jsonl tail truncation
		const padLine = JSON.stringify({
			kind: 'verify',
			tool: 'verify-quick',
			ok: true,
			faults: 0,
			msg: 'x'.repeat(120),
			at: '2026-12-30T12:00:00.000Z',
		}) + '\n';
		const big = padLine.repeat(Math.ceil((MAX_GAP_LOG_BYTES + 4096) / padLine.length));
		fs.writeFileSync(path.join(common, 'kit-events.jsonl'), big);
		const chk = readCheckTelemetry(common);
		assert.equal(chk.truncated, true);
		assert.equal(chk.checks['verify-quick'].ok, true);

		// Hardlink fail-closed on ETA gate file
		const ext = path.join(dir, 'ext-eta.jsonl');
		fs.writeFileSync(ext, JSON.stringify({ seat8: 'a1b2c3d4', c: 4, minutes: 10 }) + '\n');
		fs.linkSync(ext, path.join(common, 'kit-shadow-intake-193-eta-gate.jsonl'));
		const etaHard = readLiveEta(common, { expectedSeat: 'a1b2c3d4', c: 4, rem: 1 });
		assert.equal(etaHard.symlinkBlocked, true);
		assert.equal(etaHard.gap, true);
	} finally {
		fs.rmSync(dir, { recursive: true, force: true });
	}
});

// why: catches broken standalone CLI flags or missing fail-closed exit code 2 on invalid sections or unsafe SVGs.
test('gap-telemetry CLI outputs valid read-only JSON and exits 2 on unknown sections or unsafe SVGs', () => {
	const { dir, common } = mkFixture();
	try {
		const cli = fileURLToPath(new URL('../user/kit-tools/gap-telemetry.mjs', import.meta.url));
		fs.writeFileSync(path.join(dir, 'docs', 'outside.svg'), '<svg xmlns="http://www.w3.org/2000/svg"><rect width="5" height="5"/></svg>');

		const allRes = spawnSync(process.execPath, [cli, '--root', dir, '--common', common, '--json'], { encoding: 'utf8', windowsHide: true, timeout: 20000 });
		assert.equal(allRes.status, 0, allRes.stderr);
		assert.equal(allRes.stderr.includes('at '), false);
		const parsed = JSON.parse(allRes.stdout);
		assert.equal(parsed.schemaVersion, 1);
		assert.equal(parsed.readOnly, true);
		assert.equal(parsed.method, 'GET');
		assert.equal(parsed.rollbackLatchPath, null);

		const secRes = spawnSync(process.execPath, [cli, '--root', dir, '--common', common, '--section', 'checkTelemetry'], { encoding: 'utf8', windowsHide: true, timeout: 20000 });
		assert.equal(secRes.status, 0, secRes.stderr);
		assert.equal(secRes.stderr.includes('at '), false);
		assert.equal(JSON.parse(secRes.stdout).readOnly, true);

		const badSec = spawnSync(process.execPath, [cli, '--root', dir, '--common', common, '--section', 'nope'], { encoding: 'utf8', windowsHide: true, timeout: 20000 });
		assert.equal(badSec.status, 2);
		assert.equal(badSec.stderr.includes('at '), false);

		const badSvg = spawnSync(process.execPath, [cli, '--root', dir, '--common', common, '--svg', '../outside.svg'], { encoding: 'utf8', windowsHide: true, timeout: 20000 });
		assert.equal(badSvg.status, 2);
		assert.equal(badSvg.stderr.includes('at '), false);
	} finally {
		fs.rmSync(dir, { recursive: true, force: true });
	}
});


// why: catches R1.F1 namespace-prefixed SVG/SMIL/CDATA/style/use bypasses, R1.F2 UTF-16/32 BOM/NUL/non-UTF-8 encoding, and R1.F3 backslash-authority/SMIL dynamic URLs.
test('resolveSafeLocalSvg blocks namespace-prefixed active/SMIL tags, CDATA, style/@import, external use, bad encodings/BOM/NUL, and backslash/SMIL URLs', () => {
	const { dir } = mkFixture();
	try {
		const visDir = path.join(dir, 'docs', 'visuals', 'v2.6.6');
		fs.mkdirSync(visDir, { recursive: true });

		// Valid SVGs with safe fragment url(#grad), local <use href="#id"/>, and UTF-8 XML declaration must pass
		const safeSvg = '<?xml version="1.0" encoding="UTF-8"?>\n<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 10 10"><defs><linearGradient id="g"/><rect id="r" width="5" height="5"/></defs><style>.a{fill:url(#g);}</style><use href="#r"/></svg>';
		fs.writeFileSync(path.join(visDir, 'safe-defs.svg'), safeSvg, 'utf8');
		const okRes = resolveSafeLocalSvg('v2.6.6/safe-defs.svg', { root: dir, currentPrDir: 'v2.6.6' });
		assert.equal(okRes.ok, true, okRes.reason);
		assert.equal(okRes.status, 200);

		const textVectors = {
			'ns-script.svg': '<svg xmlns:s="http://www.w3.org/2000/svg"><s:script>alert(1)</s:script></svg>',
			'ns-foreign.svg': '<svg xmlns:s="http://www.w3.org/2000/svg"><s:foreignObject><body/></s:foreignObject></svg>',
			'ns-iframe.svg': '<svg xmlns:x="http://www.w3.org/1999/xhtml"><x:iframe src="about:blank"/></svg>',
			'ns-handler.svg': '<svg xmlns:x="http://www.w3.org/2000/svg"><x:handler/></svg>',
			'ns-listener.svg': '<svg xmlns:x="http://www.w3.org/2000/svg"><x:listener/></svg>',
			'ns-applet.svg': '<svg xmlns:x="http://www.w3.org/1999/xhtml"><x:applet/></svg>',
			'ns-base.svg': '<svg xmlns:x="http://www.w3.org/1999/xhtml"><x:base href="https://evil.example/"/></svg>',
			'ns-meta.svg': '<svg xmlns:x="http://www.w3.org/1999/xhtml"><x:meta http-equiv="refresh"/></svg>',
			'ns-link.svg': '<svg xmlns:x="http://www.w3.org/1999/xhtml"><x:link rel="stylesheet"/></svg>',
			'ns-smil-set.svg': '<svg xmlns:s="http://www.w3.org/2000/svg"><rect><s:set attributeName="x" to="1"/></rect></svg>',
			'ns-smil-anim.svg': '<svg xmlns:s="http://www.w3.org/2000/svg"><rect><s:animate attributeName="x" from="0" to="1"/></rect></svg>',
			'ns-smil-xform.svg': '<svg xmlns:s="http://www.w3.org/2000/svg"><rect><s:animateTransform attributeName="transform"/></rect></svg>',
			'ns-smil-motion.svg': '<svg xmlns:s="http://www.w3.org/2000/svg"><rect><s:animateMotion path="M0,0"/></rect></svg>',
			'ns-smil-color.svg': '<svg xmlns:s="http://www.w3.org/2000/svg"><rect><s:animateColor attributeName="fill"/></rect></svg>',
			'ns-smil-discard.svg': '<svg xmlns:s="http://www.w3.org/2000/svg"><s:discard begin="1s"/></svg>',
			'ns-smil-mpath.svg': '<svg xmlns:s="http://www.w3.org/2000/svg"><s:mpath href="#p"/></svg>',
			'cdata.svg': '<svg><![CDATA[<script>alert(1)</script>]]></svg>',
			'bom-entity.svg': '\uFEFF<!DOCTYPE svg [<!ENTITY a "x">]><svg>&a;</svg>',
			'style-import.svg': '<svg><style>@import url("https://evil.example/a.css");</style></svg>',
			'style-url-ext.svg': '<svg><style>.a{background:url(https://evil.example/a.png);}</style></svg>',
			'use-ext.svg': '<svg><use href="https://evil.example/a.svg#x"/></svg>',
			'use-rel.svg': '<svg><use xlink:href="other.svg#x"/></svg>',
			'enc-utf16.svg': '<?xml version="1.0" encoding="UTF-16"?><svg><rect width="5" height="5"/></svg>',
			'enc-latin1.svg': '<?xml version="1.0" encoding="ISO-8859-1"?><svg><rect width="5" height="5"/></svg>',
			'backslash-href.svg': '<svg><a href="\\\\evil.example/a"><rect width="5" height="5"/></a></svg>',
			'mixed-slash-href.svg': '<svg><a xlink:href="/\\evil.example/a"><rect width="5" height="5"/></a></svg>',
			'smil-to-js.svg': '<svg><rect to="javascript:alert(1)"/></svg>',
			'smil-values-https.svg': '<svg><rect values="https://evil.example/a"/></svg>',
			'smil-from-bs.svg': '<svg><rect from="\\\\evil.example/a"/></svg>',
		};
		for (const [name, body] of Object.entries(textVectors)) {
			fs.writeFileSync(path.join(visDir, name), body, 'utf8');
			const res = resolveSafeLocalSvg(`v2.6.6/${name}`, { root: dir, currentPrDir: 'v2.6.6' });
			assert.equal(res.ok, false, `expected ${name} to fail`);
			assert.equal(res.status, 403, `expected 403 for ${name}, got ${res.status}`);
		}

		// Raw byte encoding vectors: UTF-16 LE/BE BOM, UTF-32 BOM, embedded NUL, invalid UTF-8
		const byteVectors = {
			'utf16le-bom.svg': Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from('<svg></svg>', 'utf16le')]),
			'utf16be-bom.svg': Buffer.from([0xfe, 0xff, 0x00, 0x3c, 0x00, 0x73, 0x00, 0x76, 0x00, 0x67, 0x00, 0x3e]),
			'utf32be-bom.svg': Buffer.from([0x00, 0x00, 0xfe, 0xff, 0x00, 0x00, 0x00, 0x3c]),
			'nul-byte.svg': Buffer.from('<svg><rect\x00/></svg>', 'latin1'),
			'invalid-utf8.svg': Buffer.concat([Buffer.from('<svg>'), Buffer.from([0xc3, 0x28]), Buffer.from('</svg>')]),
		};
		for (const [name, buf] of Object.entries(byteVectors)) {
			fs.writeFileSync(path.join(visDir, name), buf);
			const res = resolveSafeLocalSvg(`v2.6.6/${name}`, { root: dir, currentPrDir: 'v2.6.6' });
			assert.equal(res.ok, false, `expected ${name} to fail`);
			assert.equal(res.status, 403, `expected 403 for ${name}, got ${res.status}`);
		}
	} finally {
		fs.rmSync(dir, { recursive: true, force: true });
	}
});

// why: catches R14.F1 traversal paths targeting existing outside.svg, backslash forms, absolute paths, and NUL bytes.
test('resolveSafeLocalSvg rejects existing ../outside.svg, nested traversal, backslash, absolute, and NUL paths', () => {
	const { dir } = mkFixture();
	try {
		const visDir = path.join(dir, 'docs', 'visuals');
		const prDir = path.join(visDir, 'v2.6.6');
		fs.mkdirSync(prDir, { recursive: true });
		const goodSvg = '<svg xmlns="http://www.w3.org/2000/svg"><rect width="5" height="5"/></svg>';
		const outsideSvg = path.join(dir, 'docs', 'outside.svg');
		fs.writeFileSync(outsideSvg, goodSvg);
		fs.writeFileSync(path.join(prDir, 'overview.svg'), goodSvg);

		const badPaths = [
			'../outside.svg',
			'v2.6.6/../../outside.svg',
			'v2.6.6\\overview.svg',
			'..\\outside.svg',
			outsideSvg,
			'/etc/passwd.svg',
			'v2.6.6/overview.svg\0.svg',
		];
		for (const p of badPaths) {
			const res = resolveSafeLocalSvg(p, { root: dir, currentPrDir: 'v2.6.6' });
			assert.equal(res.ok, false, `expected ${p} to fail`);
			assert.ok(res.status === 400 || res.status === 403, `expected 400/403 for ${p}, got ${res.status}`);
		}

		// 8018eab8 regression: embedded NUL byte inside SVG body must be rejected fail-closed with 403
		fs.writeFileSync(path.join(prDir, 'nul-body.svg'), Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><rect\x00 width="5" height="5"/></svg>', 'latin1'));
		const nulBodyRes = resolveSafeLocalSvg('v2.6.6/nul-body.svg', { root: dir, currentPrDir: 'v2.6.6' });
		assert.equal(nulBodyRes.ok, false, 'expected embedded NUL byte SVG body to fail');
		assert.equal(nulBodyRes.status, 403);
	} finally {
		fs.rmSync(dir, { recursive: true, force: true });
	}
});

// why: catches R5.F3/R7.F1 unscoped docs/visuals scan and unbounded directory walk.
test('readPrVisualsGap fails closed when scope is unset and caps directory walk at 256 entries', () => {
	const { dir } = mkFixture();
	try {
		const prDir = path.join(dir, 'docs', 'visuals', 'v2.6.6');
		fs.mkdirSync(prDir, { recursive: true });
		const goodSvg = '<svg xmlns="http://www.w3.org/2000/svg"><rect width="5" height="5"/></svg>';
		fs.writeFileSync(path.join(prDir, 'a.svg'), goodSvg);

		const unset = readPrVisualsGap(dir);
		assert.deepEqual(unset.visuals, []);
		assert.equal(unset.scopeUnset, true);
		assert.equal(unset.gapReason.includes('[GAP]'), true);

		const nullScope = readPrVisualsGap(dir, { currentPrDir: null });
		assert.deepEqual(nullScope.visuals, []);
		assert.equal(nullScope.scopeUnset, true);

		for (let i = 0; i < 260; i += 1) {
			fs.writeFileSync(path.join(prDir, `img-${String(i).padStart(3, '0')}.svg`), goodSvg);
		}
		const capped = readPrVisualsGap(dir, { currentPrDir: 'v2.6.6' });
		assert.equal(capped.scopeUnset, false);
		assert.equal(capped.truncated, true);
		assert.equal(capped.visuals.length <= 256, true);
	} finally {
		fs.rmSync(dir, { recursive: true, force: true });
	}
});

// why: catches R5.F1 volatile cacheExpiresMs, R7.F3/F4 dishonest livenessGap on unreadable leases and context sources, and R14.F7 rollback latch bypasses.
test('readAgentTelemetry emits deterministic cacheExpiresAt, marks livenessGap on unreadable leases/context sources, and fails closed on corrupt/linked rollback latches', () => {
	const { dir, common } = mkFixture('enforce');
	try {
		const now1 = Date.parse('2026-12-30T12:05:00.000Z');
		const now2 = Date.parse('2026-12-30T12:05:30.000Z');
		fs.writeFileSync(path.join(common, 'kit-events.jsonl'), [
			JSON.stringify({ kind: 'spawn', at: '2026-12-30T12:02:00.000Z', unit: 'U2', role: 'worker', msg: 'start' }),
			JSON.stringify({ kind: 'lease', at: '2026-12-30T12:02:10.000Z', unit: 'U1', role: 'checker', msg: 'acquire chk-1' }),
		].join('\n') + '\n');
		// Corrupt leases file -> !leasesOk
		fs.writeFileSync(path.join(common, 'kit-leases.json'), '{corrupt-leases');
		const ctxDir = path.join(dir, 'ctx-only');
		fs.mkdirSync(ctxDir, { recursive: true });
		fs.writeFileSync(path.join(ctxDir, 'usage.json'), JSON.stringify({
			turns: [{ inputTokens: 1000, cachedReadTokens: 1000, outputTokens: 100 }],
		}));

		const opts1 = {
			nowMs: now1,
			agentMeta: { 'worker:U2': { model: 'claude-sonnet-5-5', family: 'C1M' } },
			contextSources: { 'ctx-agent': path.join(ctxDir, 'usage.json') },
		};
		const r1 = readAgentTelemetry(dir, common, opts1);
		const r2 = readAgentTelemetry(dir, common, { ...opts1, nowMs: now2 });

		const w1 = r1.agents.find((a) => a.id === 'spawn:worker:U2');
		const w2 = r2.agents.find((a) => a.id === 'spawn:worker:U2');
		assert.equal(w1.cacheExpiresAt, '2026-12-30T12:07:00.000Z');
		assert.equal(w2.cacheExpiresAt, w1.cacheExpiresAt);
		assert.equal('cacheExpiresMs' in w1, false);

		// R7.F3: acquire-only record when leases unreadable must have livenessGap: true
		const chk = r1.agents.find((a) => a.id === 'checker:U1');
		assert.equal(chk.livenessGap, true);
		assert.equal(chk.livenessGapReason.includes('[GAP]'), true);

		// R7.F4: context-only source must have livenessGap: true
		const ctxAgent = r1.agents.find((a) => a.id === 'ctx-agent');
		assert.equal(ctxAgent.source, 'context');
		assert.equal(ctxAgent.livenessGap, true);
		assert.equal(ctxAgent.livenessGapReason.includes('[GAP]'), true);

		// R14.F7: rollback latch cases
		const latchPath = path.join(common, 'g8-golden-rollback.json');
		fs.writeFileSync(latchPath, JSON.stringify({ active: false }));
		const inactive = readAgentTelemetry(dir, common, opts1).agents.find((a) => a.id === 'spawn:worker:U2');
		assert.equal(inactive.rollbackActive, false);
		assert.equal(inactive.keeperEnabled, true);

		// Corrupt JSON latch -> fail closed
		fs.writeFileSync(latchPath, '{corrupt');
		const corrupt = readAgentTelemetry(dir, common, opts1).agents.find((a) => a.id === 'spawn:worker:U2');
		assert.equal(corrupt.rollbackActive, true);
		assert.equal(corrupt.keeperEnabled, false);

		// Hardlink latch -> fail closed
		fs.unlinkSync(latchPath);
		const extLatch = path.join(dir, 'ext-latch.json');
		fs.writeFileSync(extLatch, JSON.stringify({ active: false }));
		fs.linkSync(extLatch, latchPath);
		const hard = readAgentTelemetry(dir, common, opts1).agents.find((a) => a.id === 'spawn:worker:U2');
		assert.equal(hard.rollbackActive, true);
		assert.equal(hard.keeperEnabled, false);

		// Junction latch -> fail closed
		fs.unlinkSync(latchPath);
		const juncTarget = path.join(dir, 'latch-junc-dir');
		fs.mkdirSync(juncTarget, { recursive: true });
		linkDir(juncTarget, latchPath);
		const junc = readAgentTelemetry(dir, common, opts1).agents.find((a) => a.id === 'spawn:worker:U2');
		assert.equal(junc.rollbackActive, true);
		assert.equal(junc.keeperEnabled, false);
	} finally {
		fs.rmSync(dir, { recursive: true, force: true });
	}
});

// why: catches R5.F4 invalid explicit ownerActUrl fallback to localhost and R14.F2 spoof URLs, NODE_BARRED_FLAGS, and shell/newline/-- cmd injections.
test('owner-act URL validation rejects look-alike spoofs, fails closed to pc-only on invalid explicit url, and blocks all NODE_BARRED_FLAGS and shell metacharacters', () => {
	const { dir, common } = mkFixture();
	try {
		const spoofUrls = [
			'https://evil.com/.ts.net',
			'https://x.ts.net.evil.com',
			'https://x.ts.net@evil.com',
			'https://ts.net',
			'http://localhost:47832',
			'http://localhost:47831.evil.com',
			'http://localhost:47831/path',
			'http://localhost:47831?q=1',
			'http://localhost:47831#frag',
			'https://x.ts.net.',
			'https://x.ts.net:8443',
			'http://localhost.:47831',
		];
		for (const u of spoofUrls) {
			const v = validateOwnerActUrl(u);
			assert.equal(v.ok, false, `expected spoof URL rejected: ${u}`);
		}

		// R5.F4: invalid explicit url fails closed (no localhost fallback)
		const badRes = resolveOwnerActUrl({ url: 'https://evil.example.com' });
		assert.equal(badRes.ok, false);
		assert.equal(badRes.url, null);
		assert.equal(badRes.origin, null);
		assert.equal(badRes.passkeyOrigin, null);
		assert.deepEqual(badRes.passkeyOrigins, []);

		const badLink = buildPasskeyLink('run-script', 'node tools/check.mjs', { url: 'https://evil.example.com' });
		assert.equal(badLink.eligible, false);
		assert.equal(badLink.mode, 'pc-only');
		assert.equal(badLink.ownerActUrl, null);
		assert.equal(badLink.passkeyOrigin, null);
		assert.deepEqual(badLink.passkeyOrigins, []);
		assert.equal(badLink.tailscaleOrigin, null);
		assert.equal(badLink.cliCommand, null);

		const badNeeds = buildNeedsYouPasskeyLinks(dir, common, { url: 'https://evil.example.com' });
		assert.equal(badNeeds.ownerActUrl, null);
		assert.equal(badNeeds.passkeyOrigin, null);
		assert.equal(badNeeds.gapReason.includes('[GAP]'), true);

		// R14.F2: every flag in NODE_BARRED_FLAGS blocked as both `f` and `f=x`
		for (const f of NODE_BARRED_FLAGS) {
			const r1 = buildPasskeyLink('run-script', `node ${f} tools/check.mjs`);
			assert.equal(r1.mode, 'pc-only', `expected barred flag ${f} rejected`);
			assert.equal(r1.eligible, false);
			const r2 = buildPasskeyLink('run-script', `node ${f}=x tools/check.mjs`);
			assert.equal(r2.mode, 'pc-only', `expected barred flag ${f}=x rejected`);
			assert.equal(r2.eligible, false);
		}

		// Shell metacharacters, newlines, and -- option-terminator injection
		const badCmds = [
			'node tools/check.mjs; echo pwn',
			'node tools/check.mjs && echo pwn',
			'node tools/check.mjs || echo pwn',
			'node tools/check.mjs | cat',
			'node tools/check.mjs `id`',
			'node tools/check.mjs $(id)',
			'node tools/check.mjs > out.txt',
			'node tools/check.mjs < in.txt',
			'node tools/check.mjs\necho pwn',
			'node tools/check.mjs\recho pwn',
			'node tools/check.mjs -- --evil',
		];
		for (const cmd of badCmds) {
			const res = buildPasskeyLink('run-script', cmd);
			assert.equal(res.mode, 'pc-only', `expected unsafe cmd rejected: ${JSON.stringify(cmd)}`);
			assert.equal(res.eligible, false);
		}
	} finally {
		fs.rmSync(dir, { recursive: true, force: true });
	}
});

// why: catches R7.F2/R9.F1 cross-contract round closing, R7.F6 content reads or lexical-only hist sort, and R14.F4 pause/resume ordering.
test('readBlindReviewerProgress isolates per-contract open rounds via contractId, sorts historical dirs by mtime desc, counts slots via lstat only, and tracks pause/resume order', () => {
	const { dir, common } = mkFixture();
	try {
		const headSha = 'c'.repeat(40);
		const wt1 = ['', 'wt1', 'reports', 'sweeps', 'same-contract.json'].join('/');
		const wt2 = ['', 'wt2', 'reports', 'sweeps', 'same-contract.json'].join('/');
		const cA = JSON.stringify({
			time: '2026-12-30T12:00:00.000Z', kind: 'decision', decision: 'approved',
			contract: wt1, agents: 2, head: headSha, prev: '',
		});
		const cB = JSON.stringify({
			time: '2026-12-30T12:01:00.000Z', kind: 'decision', decision: 'approved',
			contract: wt2, agents: 2, head: headSha, prev: '',
		});
		const outB = JSON.stringify({
			time: '2026-12-30T12:02:00.000Z', kind: 'outcome',
			contract: wt2, findings: 1, real: 1, duplicates: 0, tokens: 1000, roles: [], prev: '',
		});
		// Pause after resume (equal timestamp and later) -> paused: true with scrubbed reason
		const secret = ['sk', 'ant', 'p'.repeat(24)].join('-');
		const r1 = JSON.stringify({ time: '2026-12-30T12:03:00.000Z', kind: 'resume', proof: 'popup', prev: '' });
		const p1 = JSON.stringify({ time: '2026-12-30T12:03:00.000Z', kind: 'pause', reason: `paused leak ${secret}`, prev: '' });

		fs.writeFileSync(
			path.join(common, 'kit-sweep-approvals.jsonl'),
			[cA, cB, outB, r1, p1].join('\n') + '\n',
		);

		// Open slot dir for cA with a large >4KB file (proves lstat-only counting, no 4KB read cap failure)
		const shaA = sha16(cA);
		const openDir = path.join(common, 'kit-sweep-starts', shaA);
		fs.mkdirSync(openDir, { recursive: true });
		fs.writeFileSync(path.join(openDir, 'big-slot-1'), 'x'.repeat(10000));

		// 66 historical dirs: make z-newest-0 and z-newest-1 newest by mtime, and a-oldest-0 oldest
		const baseSec = Math.floor(Date.parse('2026-12-30T10:00:00.000Z') / 1000);
		for (let i = 0; i < 66; i += 1) {
			const name = i < 2 ? `a-oldest-${i}` : `z-hist-${String(i).padStart(3, '0')}`;
			const hDir = path.join(common, 'kit-sweep-starts', name);
			fs.mkdirSync(hDir, { recursive: true });
			fs.writeFileSync(path.join(hDir, 'slot-1'), 'ok');
			const t = baseSec + i * 10;
			fs.utimesSync(hDir, t, t);
		}

		const prog = readBlindReviewerProgress(common);
		assert.deepEqual(prog.openRoundShas, [shaA]);
		assert.equal(prog.startedSlots, 1);
		assert.equal(prog.paused, true);
		assert.ok(prog.lastPause && prog.lastPause.reason.startsWith('paused leak '));
		assert.equal(prog.lastPause.reason.includes(secret), false);
		assert.equal(prog.historicalRoundDirs.length, 64);
		assert.equal(prog.historicalRoundDirs.some((d) => d.sha === 'a-oldest-0'), false);
		assert.equal(prog.historicalRoundDirs.some((d) => d.sha === 'z-hist-065'), true);
	} finally {
		fs.rmSync(dir, { recursive: true, force: true });
	}
});

// why: catches R10.F2 unvalidated asks.jsonl or missing opts.asks seam, R14.F5 tail-wins/400B cap, R14.F6 positive scrub gaps, and R14.F8 ETA boundaries.
test('buildNeedsYouPasskeyLinks validates asks.jsonl with opts.asks seam, readCheckTelemetry enforces tail-wins and 400B cap, scrub covers all secret shapes, and readLiveEta checks exact bounds', () => {
	const { dir, common } = mkFixture();
	try {
		const validAsk = {
			id: 'ASK-OK',
			build: 'v2.6.6',
			ts: '2026-12-30T12:00:00.000Z',
			evRef: 'ev-1',
			kind: 'permission',
			askSha256: 'a'.repeat(64),
			rootCause: 'Valid root cause text exceeding twenty characters',
		};
		const badAsk = { id: 'ASK-BAD', rootCause: 'too short' };
		const asksFile = path.join(dir, 'docs', 'ledger', 'asks.jsonl');
		fs.writeFileSync(asksFile, `${JSON.stringify(validAsk)}\n${JSON.stringify(badAsk)}\n{"torn-tail":`);

		const validated = buildNeedsYouPasskeyLinks(dir, common);
		assert.equal(validated.totalAsks, 1);
		assert.equal(validated.asks[0].id, 'ASK-OK');
		assert.equal(validated.skippedLines, 1);

		// Pre-read opts.asks seam bypasses disk read
		const preRead = buildNeedsYouPasskeyLinks(dir, common, {
			asks: [validAsk],
			asksMeta: { skippedLines: 4, truncated: false, symlinkBlocked: false, readError: null },
		});
		assert.equal(preRead.totalAsks, 1);
		assert.equal(preRead.skippedLines, 4);

		// Oversize asks.jsonl fails closed with FILE_OVERSIZE
		fs.writeFileSync(asksFile, `${JSON.stringify(validAsk)}\n`.repeat(Math.ceil((MAX_GAP_LOG_BYTES + 4096) / 150)));
		const overAsks = buildNeedsYouPasskeyLinks(dir, common);
		assert.equal(overAsks.totalAsks, 0);
		assert.equal(overAsks.truncated, true);
		assert.equal(overAsks.readError, 'FILE_OVERSIZE');

		// R14.F5: oversize kit-events.jsonl tail-wins + 5000-char msg capped <= 400B
		const headRow = JSON.stringify({ kind: 'verify', tool: 'verify-quick', ok: true, faults: 0, msg: 'old-head', at: '2026-12-30T10:00:00.000Z' }) + '\n';
		const padRow = JSON.stringify({ kind: 'verify', tool: 'audit', ok: true, faults: 0, msg: 'p'.repeat(180), at: '2026-12-30T11:00:00.000Z' }) + '\n';
		const tailRow = JSON.stringify({ kind: 'verify', tool: 'verify-quick', ok: false, faults: 1, msg: `tail-marker ${'z'.repeat(5000)}`, at: '2026-12-30T12:00:00.000Z' }) + '\n';
		fs.writeFileSync(
			path.join(common, 'kit-events.jsonl'),
			headRow + padRow.repeat(Math.ceil((MAX_GAP_LOG_BYTES + 4096) / padRow.length)) + tailRow,
		);
		const chk = readCheckTelemetry(common);
		assert.equal(chk.truncated, true);
		assert.equal(chk.checks['verify-quick'].ok, false);
		assert.equal(chk.checks['verify-quick'].msg.startsWith('tail-marker '), true);
		assert.equal(chk.checks['verify-quick'].msg.includes('old-head'), false);
		assert.equal(Buffer.byteLength(JSON.stringify(chk.checks['verify-quick']), 'utf8') <= 400, true);

		// R14.F6: positive scrub assertions across secret shapes & host paths
		const aws = ['AKIA', '0123456789ABCDEF'].join('');
		const bearer = ['Bearer ', 'tok_', 'b'.repeat(24)].join('');
		const urlCred = ['https://', 'user', ':', 'pass123456', '@example.com/a'].join('');
		const jwt = ['eyJ', 'a'.repeat(12), '.eyJ', 'b'.repeat(12), '.', 'c'.repeat(12)].join('');
		const winMixed = ['C:', 'Users', 'Bob', 'Secret', 'f.txt'].join('\\');
		const fileUrl = ['file://', '/Users', '/Bob/secret.txt'].join('');
		for (const sample of [aws, bearer, urlCred, jwt, winMixed, fileUrl]) {
			const cleaned = sanitizeGapText(`leak ${sample}`);
			assert.equal(cleaned.startsWith('leak '), true, `prefix lost for ${sample}`);
			assert.equal(cleaned.includes(sample), false, `secret not scrubbed: ${sample}`);
			assert.ok(cleaned.includes('[redacted]') || cleaned.includes('<path>'), `missing redaction marker for ${cleaned}`);
		}

		// R14.F8: exact lowMin/highMin + REFUSED/UNMEASURED for seat/c mismatch and <3 samples
		const samples = [
			{ seat8: 'a1b2c3d4', c: 4, minutes: 10 },
			{ seat8: 'a1b2c3d4', c: 4, minutes: 12 },
			{ seat8: 'a1b2c3d4', c: 4, minutes: 14 },
		];
		const cal = readLiveEta(common, { history: samples, expectedSeat: 'a1b2c3d4', c: 4, rem: 1, model: 'claude-haiku-5-5' });
		assert.equal(cal.status, 'CALIBRATED');
		assert.equal(cal.lowMin, 12);
		assert.equal(cal.highMin, 15.9);

		const seatMismatch = readLiveEta(common, { history: samples, expectedSeat: 'ffffffff', c: 4, rem: 1, model: 'claude-haiku-5-5' });
		assert.equal(seatMismatch.ok, false);
		assert.ok(seatMismatch.status === 'UNMEASURED' || seatMismatch.status === 'REFUSED');

		const cMismatch = readLiveEta(common, { history: samples, expectedSeat: 'a1b2c3d4', c: 99, rem: 1, model: 'claude-haiku-5-5' });
		assert.equal(cMismatch.ok, false);
		assert.ok(cMismatch.status === 'UNMEASURED' || cMismatch.status === 'REFUSED');

		const tooFew = readLiveEta(common, { history: samples.slice(0, 2), expectedSeat: 'a1b2c3d4', c: 4, rem: 1, model: 'claude-haiku-5-5' });
		assert.equal(tooFew.ok, false);
		assert.equal(tooFew.status, 'UNMEASURED');
	} finally {
		fs.rmSync(dir, { recursive: true, force: true });
	}
});
