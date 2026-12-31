// V271-DASHBOARD-POLISH (v2.7.1) Unit U0b: Mechanical Producer-Consumer Contract & SSE Parity Test.
// Pure ASCII, static ES imports only, zero CRITICAL imports, zero dynamic imports, 0-CRITICAL state-gate compliant.
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from './harness.mjs';
import kitTemp from '../project/.claude/kit-temp.cjs';
import {
	BOARD_CSP_HEADER,
	BOARD_SSE_EVENT_NAMES,
	buildBoardSnapshot,
} from '../user/kit-tools/board.mjs';
import {
	V270_CLIENT_SCRIPT,
	V270_SCRIPT_HASH,
	adaptLiveSnapshot,
	renderV270Html,
} from '../user/kit-tools/board-ui.mjs';
import { readAgentFeed } from '../user/kit-tools/agent-feed.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const BOARD_SRC_PATH = path.resolve(HERE, '..', 'user', 'kit-tools', 'board.mjs');

export const EXPECTED_GAPS = Object.freeze([]);
const PHANTOM_SSE_EVENTS = Object.freeze(['snapshot', 'memory', 'agentFeed', 'stage']);
const REQUIRED_REAL_SSE_EVENTS = Object.freeze([
	'stream:agents',
	'stream:build',
	'stream:sweep',
	'stream:ci',
	'stream:release',
	'stream:drift',
	'stream:driftDetail',
	'stream:scorecard',
	'stream:gapTelemetry',
	'stream:agentFeed',
	'build-stage',
	'unit-close',
	'kit-events',
	'mem:check',
	'mem:pull',
	'mem:use',
	'mem:miss',
	'mem:abstain',
	'mem:hit',
	'mem:update',
	'mem:promote',
	'mem:dream_start',
	'mem:dream_done',
	'memory:fault',
	'memory:reset',
]);

function extractEsListeners(script) {
	const found = [];
	const re = /\bes\.addEventListener\(\s*['"]([^'"]+)['"]/g;
	let m;
	while ((m = re.exec(script)) !== null) {
		found.push(m[1]);
	}
	return found;
}

function makeTempDir(prefix = 'board-parity-') {
	return fs.realpathSync.native(kitTemp.makeTemp(prefix));
}

function writeJson(filePath, obj) {
	fs.mkdirSync(path.dirname(filePath), { recursive: true });
	fs.writeFileSync(filePath, JSON.stringify(obj) + '\n', 'utf8');
}

function writeJsonl(filePath, rows) {
	fs.mkdirSync(path.dirname(filePath), { recursive: true });
	fs.writeFileSync(filePath, rows.map((r) => (typeof r === 'string' ? r : JSON.stringify(r))).join('\n') + '\n', 'utf8');
}

function canonJson(v) {
	if (Array.isArray(v)) return `[${v.map((x) => (x === undefined ? 'null' : canonJson(x))).join(',')}]`;
	if (v !== null && typeof v === 'object') {
		return `{${Object.keys(v).filter((k) => v[k] !== undefined).sort().map((k) => `${JSON.stringify(k)}:${canonJson(v[k])}`).join(',')}}`;
	}
	return JSON.stringify(v === undefined ? null : v);
}

function signMemRow(row, key, kid = 'k1') {
	const stamped = { ...row, alg: 'hmac-sha256', kid };
	delete stamped.hmac;
	const hmac = crypto.createHmac('sha256', key).update(canonJson(stamped), 'utf8').digest('hex');
	return { ...stamped, hmac };
}

// why: guards the owner's locked v2.7.1 contract: guards v2.7.1 SSE contract parity so client never subscribes to unemitted phantom events
test('SSE parity: V270_CLIENT_SCRIPT subscribes only to real board.mjs SSE events with zero phantoms', () => {
	assert.equal(Array.isArray(BOARD_SSE_EVENT_NAMES), true, 'board.mjs must export BOARD_SSE_EVENT_NAMES');
	const allowed = new Set(BOARD_SSE_EVENT_NAMES);
	const boardSrc = fs.readFileSync(BOARD_SRC_PATH, 'utf8');
	assert.equal(boardSrc.includes('stream:${slug}'), true, 'board.mjs must broadcast stream:<slug> frames');
	assert.equal(boardSrc.includes("'memory:fault'"), true, 'board.mjs must broadcast memory:fault frames');
	assert.equal(boardSrc.includes("'memory:reset'"), true, 'board.mjs must broadcast memory:reset frames');

	const subscribed = extractEsListeners(V270_CLIENT_SCRIPT);
	assert.equal(subscribed.length > 0, true, 'client script must register EventSource listeners');

	for (const phantom of PHANTOM_SSE_EVENTS) {
		assert.equal(subscribed.includes(phantom), false, `phantom SSE listener "${phantom}" must be removed`);
	}
	for (const ev of subscribed) {
		assert.equal(allowed.has(ev), true, `client SSE listener "${ev}" is not in BOARD_SSE_EVENT_NAMES`);
	}
	for (const reqEv of REQUIRED_REAL_SSE_EVENTS) {
		assert.equal(subscribed.includes(reqEv), true, `client must subscribe to real SSE event "${reqEv}"`);
	}
});

// why: guards the owner's locked v2.7.1 contract: guards v2.7.1 CSP dual-hash invariant (legacy hash first, V270_SCRIPT_HASH second, no frame-ancestors none)
test('CSP dual-hash order keeps legacy hash first, V270_SCRIPT_HASH second, and preserves T3 iframe rules', () => {
	const matches = [...BOARD_CSP_HEADER.matchAll(/'sha256-([A-Za-z0-9+/=]+)'/g)].map((m) => m[1]);
	assert.equal(matches.length, 2, 'BOARD_CSP_HEADER must contain exactly 2 sha256 script hashes');
	assert.equal(matches[1], V270_SCRIPT_HASH, 'V270_SCRIPT_HASH must be SECOND in BOARD_CSP_HEADER');
	assert.notEqual(matches[0], V270_SCRIPT_HASH, 'legacy INLINE_SCRIPT_HASH must be FIRST');
	assert.equal(BOARD_CSP_HEADER.includes("img-src 'self'"), true);
	assert.equal(BOARD_CSP_HEADER.includes("connect-src 'self'"), true);
	assert.equal(BOARD_CSP_HEADER.includes('frame-ancestors'), false);
});

// why: guards the owner's locked v2.7.1 contract: guards end-to-end producer -> adaptLiveSnapshot -> renderV270Html parity across all 7 tabs, top half, and 3 drawers
test('full producer-to-consumer parity: real buildBoardSnapshot -> adaptLiveSnapshot -> renderV270Html populates all surfaces', () => {
	const dir = makeTempDir('board-parity-full-');
	const root = path.join(dir, 'repo');
	const common = path.join(dir, 'common');
	const memDir = path.join(common, 'kit-memory');
	const busDir = path.join(common, 'kit-bus');
	const shadowDir = path.join(common, 'shadow');
	const nowMs = Date.parse('2026-12-31T10:15:00.000Z');
	const futureIso = new Date(nowMs + 900000).toISOString();
	const memKey = crypto.createHash('sha256').update('parity-test-mem-key').digest();

	try {
		fs.mkdirSync(root, { recursive: true });
		fs.mkdirSync(memDir, { recursive: true });
		fs.mkdirSync(busDir, { recursive: true });
		fs.mkdirSync(shadowDir, { recursive: true });
		fs.writeFileSync(path.join(root, 'VERSION'), '2.7.1\n', 'utf8');
		writeJson(path.join(root, 'kit.config.json'), {
			board: { cleanRunStreakTarget: 10 },
			goldenLine: { mode: 'enforce', rollbackTargets: { keeperEnabled: true, maxPings: 4 } },
			cacheKeeper: { enabled: true, maxPings: 4 },
		});

		// Build records & ledgers using path.join segments (zero repo-relative literal strings).
		const buildsDir = path.join(root, 'docs', 'builds');
		const ledgerDir = path.join(root, 'docs', 'ledger');
		const visualsDir = path.join(root, 'docs', 'visuals', 'v2.7.1');
		fs.mkdirSync(visualsDir, { recursive: true });
		fs.writeFileSync(path.join(visualsDir, 'arch.svg'), '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 10 10"><rect width="10" height="10"/></svg>\n', 'utf8');

		writeJson(path.join(buildsDir, '2.7.1.json'), { version: '2.7.1' });
		writeJson(path.join(buildsDir, '2.7.1.closeout.json'), {
			ok: true,
			passed: 6,
			total: 6,
			elapsedLabel: '4m',
			summary: 'Step 6 green',
		});
		writeJsonl(path.join(buildsDir, '2.7.1.cifix.jsonl'), [
			{ round: 1, cause: 'lint', elapsedLabel: '3m', costUsd: 0.18, failedCount: 1, summary: 'Fixed lint check' },
		]);
		writeJsonl(path.join(ledgerDir, 'runs.jsonl'), [
			{
				ver: '2.7.1',
				build: 'v2.7.1',
				ts: '2026-12-31T10:00:00.000Z',
				evRef: 'ev-run-1',
				cleanRun: true,
				streak: 5,
				repPct: 2.5,
				contractFaults: 0,
				airbags: 0,
				hookP50: 14,
				hookP95: 38,
				kneeMaxPct: 62,
				handoffs: 1,
				apiUsd: 0.9,
				subEqUsd: 0.35,
				subHitPct: 94.5,
				tokTurn: 4200,
				exp: 1,
				add: 240,
				del: 80,
			},
		]);
		writeJsonl(path.join(ledgerDir, 'findings.jsonl'), [
			{
				id: 'F-101',
				build: 'v2.7.1',
				ts: '2026-12-31T10:01:00.000Z',
				evRef: 'ev-f1',
				stage: 'sweep',
				severity: 'high',
				verdict: 'confirmed',
				rootId: 'R-SSE',
				count: 1,
			},
		]);
		writeJsonl(path.join(ledgerDir, 'asks.jsonl'), [
			{
				id: 'A-101',
				build: 'v2.7.1',
				ts: '2026-12-31T10:02:00.000Z',
				evRef: 'ev-a1',
				kind: 'approve',
				askSha256: 'a'.repeat(64),
				rootCause: 'Owner sign-off',
				count: 1,
			},
		]);
		writeJsonl(path.join(ledgerDir, 'list-moves.jsonl'), [
			{
				row: 'M-101',
				field: 'Deferred polish task',
				origin: 'backlog',
				source: 'build-lead',
				time: '2026-12-31T10:03:00.000Z',
				evRef: 'ev-m1',
				targetBuild: 'v2.7.2',
			},
		]);

		// Live common dir fixtures
		writeJsonl(path.join(common, 'kit-events.jsonl'), [
			{ kind: 'build-stage', at: '2026-12-31T09:55:00.000Z', buildKey: 'v2.7.1', stage: 'S0', detail: 'Wave 0 started' },
			{ kind: 'spawn', at: '2026-12-31T09:56:00.000Z', unit: 'U0b', role: 'builder', msg: 'Wire contract parity' },
			{ kind: 'unit-close', at: '2026-12-31T10:04:00.000Z', buildKey: 'v2.7.1', unit: 'U0a', head: '1234567' },
			{ kind: 'fence-expand', at: '2026-12-31T10:05:00.000Z', file: 'user/kit-tools/board-ui.mjs' },
			{ kind: 'check', tool: 'verify-quick', at: '2026-12-31T10:06:00.000Z', status: 'pass', ok: true, msg: 'verify quick ok' },
			{ kind: 'check', tool: 'audit', at: '2026-12-31T10:07:00.000Z', status: 'pass', ok: true, msg: 'audit ok' },
			{ kind: 'build-stage', at: '2026-12-31T10:12:00.000Z', buildKey: 'v2.7.1', stage: 'sweep', detail: 'Sweep stage' },
		]);
		writeJson(path.join(common, 'kit-leases.json'), {
			leases: [
				{ id: 'builder:U0b', role: 'builder', unit: 'U0b', model: 'sonnet', expiresAt: futureIso, expiresAtMs: nowMs + 900000 },
			],
		});
		writeJson(path.join(common, 'kit-spend-state.json'), {
			run: 'run-271',
			runSpawns: 3,
			usdRun: 1.25,
			apiUsdRun: 0.9,
			subEqUsdRun: 0.35,
			heads: { abc1234: 2 },
		});
		writeJson(path.join(common, 'kit-lane-state.json'), {
			epoch: 1,
			lanes: {
				L1: { lane: 'L1', role: 'builder', units: 2, files: ['user/kit-tools/board-ui.mjs'], status: 'active' },
			},
			flushHistory: [],
		});
		writeJsonl(path.join(common, 'kit-sweep-approvals.jsonl'), [
			{ time: '2026-12-31T10:05:00.000Z', kind: 'decision', tier: 'feature', decision: 'approved', roles: 3 },
			{ time: '2026-12-31T10:09:00.000Z', kind: 'outcome', tier: 'feature', findings: 6, real: 4, duplicates: 2 },
		]);
		writeJson(path.join(common, 'kit-sweep-rules.json'), {
			roles: 3,
			splitLines: 600,
			callCap: 25,
		});
		writeJson(path.join(common, 'kit-ci-state.json'), {
			prNumber: 126,
			prTitle: 'v2.7.1 dashboard parity',
			prState: 'open',
			headSha: 'abcdef1234567890',
			elapsedLabel: '9m',
			fixCostUsd: 0.22,
			roundsCount: 2,
			activeRound: {
				number: 2,
				elapsedLabel: '4m',
				costUsd: 0.04,
				checks: [{ title: 'unit-tests', status: 'passed', time: '22s', stateLabel: 'Passed' }],
			},
			priorRounds: [
				{ number: 1, failedCount: 1, elapsedLabel: '5m', costUsd: 0.18, summary: 'Lint fixed' },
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
		writeJsonl(path.join(common, 'kit-release-checks.jsonl'), [
			{ label: 'Build record valid', status: 'passed' },
			{ label: 'Closeout verified', status: 'passed' },
			{ label: 'Tag signed', status: 'active' },
		]);
		writeJson(path.join(common, 'kit-recall-ci-green.json'), {
			applicable: true,
			passed: 4,
			total: 4,
			preflight: 'CI green',
			facts: ['4/4 recall checks passed'],
		});
		writeJson(path.join(common, 'kit-postmerge-state.json'), {
			passed: 5,
			total: 5,
			elapsedLabel: '2m',
			rows: [{ title: 'Main CI green', count: '45/45', stateLabel: 'Passed', status: 'passed' }],
		});
		fs.writeFileSync(path.join(common, 'kit-push.log'), '2026-12-31T10:12:00.000Z refs/tags/v2.7.1 abcdef1234567890\n', 'utf8');
		writeJsonl(path.join(common, 'kit-guard-open.log'), [
			{ at: '2026-12-31T10:08:00.000Z', hook: 'edit-fence', cause: 'Out-of-fence path blocked', wouldDeny: true },
		]);
		writeJsonl(path.join(common, 'kit-guard-latency.log'), [
			{ at: '2026-12-31T10:08:00.000Z', ms: 12 },
			{ at: '2026-12-31T10:09:00.000Z', ms: 20 },
			{ at: '2026-12-31T10:10:00.000Z', ms: 42 },
		]);
		writeJsonl(path.join(shadowDir, 'shadow-evt-0434-dashboard-feed.jsonl'), Array.from({ length: 10 }, (_, i) => ({
			at: `2026-12-31T09:1${i}:00.000Z`,
			ok: true,
			hookFault: false,
			canary: false,
		})));
		writeJsonl(path.join(busDir, 'events.jsonl'), [
			{
				id: 'bus-1',
				cls: 'C1',
				at: '2026-12-31T10:11:00.000Z',
				from: 'build-lead',
				to: 'owner',
				key: 'decision:v271-parity',
				msg: 'Confirm parity lock',
			},
		]);
		writeJsonl(path.join(memDir, 'mem-events.jsonl'), [
			signMemRow({
				at: '2026-12-31T10:10:00.000Z',
				kind: 'mem:use',
				sk: '0123456789abcdef',
				adapter: 'claude',
				mode: 'enforce',
				cardId: 'card-parity-1',
				layer: 'L3',
				role: 'builder',
				score: 7.5,
				bytes: 240,
			}, memKey),
		]);

		const rawSnap = buildBoardSnapshot(root, {
			common,
			nowMs,
			memoryKey: memKey,
			isKitRepo: true,
			currentPrDir: 'v2.7.1',
			needsYou: {
				pendingRequests: [
					{ id: 'pk-1', kind: 'merge', cmd: 'merge-pr 126', summary: 'Approve PR 126 merge' },
				],
			},
		});
		const adapted = adaptLiveSnapshot(rawSnap);

		// Top half & branch
		assert.equal(typeof adapted.branch, 'string');
		assert.equal(adapted.branch.length > 0, true);
		assert.equal(Array.isArray(adapted.asks) && adapted.asks.length >= 1, true, 'asks must map gapTelemetry.needsYouPasskey + open decisions');
		assert.notEqual(adapted.kpis?.cost?.delta, '$0 K198', 'hardcoded $0 K198 delta must be removed');
		assert.ok(adapted.health?.unplannedStops, 'health.unplannedStops must be populated');
		assert.ok(adapted.health?.safetyCheckins, 'health.safetyCheckins must be populated');
		assert.ok(adapted.health?.memory, 'health.memory must be populated');
		assert.equal(Object.prototype.hasOwnProperty.call(adapted.health, 'buildEval'), true, 'health.buildEval must be present');

		// Agents rail
		assert.equal(Array.isArray(adapted.agents) && adapted.agents.length >= 1, true);
		assert.equal(adapted.agents[0].keeperEnabled, true);
		assert.equal(adapted.agents[0].maxPings, 4);

		// Tab 2 Sweep
		assert.ok(adapted.sweep && typeof adapted.sweep === 'object');
		assert.equal(adapted.sweep.blocking, 4);
		assert.equal(adapted.sweep.setup.roles, 3);
		assert.equal(adapted.sweep.setup.splitLines, 600);
		assert.equal(adapted.sweep.setup.callCap, 25);
		assert.equal(adapted.sweep.sort.found, 6);
		assert.equal(adapted.sweep.sort.duplicates, 2);
		assert.equal(adapted.sweep.sort.real, 4);
		assert.equal(Array.isArray(adapted.sweep.checks) && adapted.sweep.checks.length > 0, true);

		// Tab 3 CI
		assert.equal(adapted.pr?.number, 126);
		assert.equal(adapted.ci?.mergeGate?.passed, 8);
		assert.equal(adapted.ci?.roundsCount, 2);
		assert.equal(adapted.ci?.activeRound?.number, 2);
		assert.equal(Array.isArray(adapted.ci?.priorRounds) && adapted.ci.priorRounds.length >= 1, true);

		// Tab 4 Release
		assert.equal(adapted.release?.isKitRepo, true);
		assert.equal(adapted.release?.checksPassed, 2);
		assert.equal(adapted.release?.checksTotal, 3);
		assert.equal(adapted.release?.recall?.passed, 4);
		assert.equal(adapted.release?.postmerge?.passed, 5);
		assert.equal(adapted.release?.ownerTag?.tag, 'v2.7.1');
		assert.equal(adapted.release?.preMergeStep6?.passed, 6);
		assert.equal(Array.isArray(adapted.release?.rolloverItems) && adapted.release.rolloverItems.length >= 1, true);

		// Tab 5 Drift
		assert.equal(Array.isArray(adapted.driftDetail?.slipped) && adapted.driftDetail.slipped.length >= 1, true);
		assert.equal(Array.isArray(adapted.driftDetail?.caught) && adapted.driftDetail.caught.length >= 1, true);
		assert.equal(Array.isArray(adapted.driftDetail?.plan) && adapted.driftDetail.plan.length >= 1, true);
		assert.ok(adapted.driftDetail?.radar, 'driftDetail.radar must be populated');

		// Tab 6 Scorecard
		assert.ok(adapted.streams?.scorecard?.latestRun, 'scorecard.latestRun must be populated');
		assert.equal(adapted.streams.scorecard.recentBuilds[0].subHitPct, 94.5);
		assert.equal(adapted.streams.scorecard.recentBuilds[0].repPct, 2.5);
		assert.equal(adapted.streams.scorecard.shadowTrial?.active, true);

		// Tab 7 Memory
		assert.equal(adapted.memory?.killState, 'armed');
		assert.equal(adapted.memory?.hmacOk, true);
		assert.equal(adapted.memory?.drops, 0);
		assert.equal(typeof adapted.memory?.ringBytes, 'number');
		assert.equal(typeof adapted.memory?.ringCapBytes, 'number');
		assert.ok(adapted.memory?.dream && typeof adapted.memory.dream === 'object');
		assert.equal(typeof adapted.memory?.dreamingActive, 'boolean');
		assert.ok(adapted.memory?.shelf && typeof adapted.memory.shelf.l1Cap === 'number');
		assert.equal(Array.isArray(adapted.memory?.events) && adapted.memory.events.length === 1, true);
		assert.equal(adapted.memory.events[0].title, 'card-parity-1');
		assert.equal(adapted.memory.events[0].provider, 'claude');

		// Drawers
		assert.equal(Array.isArray(adapted.visuals) && adapted.visuals.length === 1, true);
		assert.equal(typeof adapted.stage, 'string');
		assert.equal(Array.isArray(adapted.events) && adapted.events.length >= 1, true);
		assert.equal(adapted.streams?.agentFeed?.seq, 1);

		// Rendered HTML checks across tabs + Mechanical 49-Pipe Live-Wiring Scorecard
		const html = renderV270Html(rawSnap, { tab: 'ci' });
		const htmlBuild = renderV270Html(rawSnap, { tab: 'build' });
		const htmlSweep = renderV270Html(rawSnap, { tab: 'sweep' });
		const htmlRelease = renderV270Html(rawSnap, { tab: 'release' });
		const htmlDrift = renderV270Html(rawSnap, { tab: 'drift' });
		const htmlScore = renderV270Html(rawSnap, { tab: 'scorecard' });
		const htmlMem = renderV270Html(rawSnap, { tab: 'memory' });
		assert.equal(html.includes('PR #126'), true);
		assert.equal(html.includes('8 of 9 met'), true);
		assert.equal(html.includes('Confirm parity lock'), true);
		assert.equal(html.includes('card-parity-1'), true);
		assert.equal(/[^\x00-\x7F]/.test(html), false, 'rendered HTML must be pure ASCII');

		const LIVE_PIPES = [
			// Top Half (12 pipes)
			['1:header.branch', () => typeof adapted.branch === 'string' && adapted.branch.length > 0 && htmlBuild.includes(adapted.branch)],
			['2:header.updatedAge', () => typeof rawSnap.at === 'string' && V270_CLIENT_SCRIPT.includes('tickUpdatedAge') && V270_CLIENT_SCRIPT.includes('5000')],
			['3:header.buildState', () => typeof adapted.state === 'string' && adapted.state.length > 0 && V270_CLIENT_SCRIPT.includes('b-status-txt')],
			['4:top.needsYou', () => Array.isArray(adapted.asks) && htmlBuild.includes('data-needs-state')],
			['5:kpi.accuracy', () => Boolean(adapted.kpis?.accuracy) && htmlBuild.includes('data-kpi="accuracy"')],
			['6:kpi.time', () => Boolean(adapted.kpis?.time) && htmlBuild.includes('data-kpi="time"')],
			['7:kpi.cost', () => Boolean(adapted.kpis?.cost) && adapted.kpis.cost.delta !== '$0 K198' && htmlBuild.includes('data-kpi="cost"')],
			['8:kpi.drift', () => Boolean(adapted.kpis?.drift) && htmlBuild.includes('data-kpi="drift"')],
			['9:pill.unplannedStops', () => Boolean(adapted.health?.unplannedStops) && htmlBuild.includes('data-pill="stops"')],
			['10:pill.safetyCheckins', () => Boolean(adapted.health?.safetyCheckins) && htmlBuild.includes('data-pill="checkins"')],
			['11:pill.memory', () => Boolean(adapted.health?.memory) && htmlBuild.includes('data-pill="memory"')],
			['12:pill.buildEval', () => Boolean(adapted.health?.buildEval || adapted.streams?.scorecard?.stageGrades) && htmlBuild.includes('data-pill="build-eval"')],
			// Left Rail (4 pipes)
			['13:rail.agentsList', () => Array.isArray(adapted.agents) && adapted.agents.length > 0 && V270_CLIENT_SCRIPT.includes("'stream:agents'")],
			['14:rail.contextPct', () => adapted.agents.some((a) => 'contextPct' in a)],
			['15:rail.cacheHitTtl', () => adapted.agents.some((a) => 'cacheHitPct' in a && 'cacheTtlSec' in a)],
			['16:rail.keepalive', () => adapted.agents.some((a) => 'keeperEnabled' in a && 'maxPings' in a)],
			// Tab 1 Build (3 pipes)
			['17:tab1.stageDetail', () => V270_CLIENT_SCRIPT.includes("'build-stage'") && V270_CLIENT_SCRIPT.includes("'unit-close'")],
			['18:tab1.buildLanes', () => Array.isArray(adapted.lanes) && htmlBuild.includes('lanes-4col') && V270_CLIENT_SCRIPT.includes("'stream:build'")],
			['19:tab1.stageUnlock', () => htmlBuild.includes('data-tab="build"') && V270_CLIENT_SCRIPT.includes("'stream:scorecard'")],
			// Tab 2 Sweep (5 pipes)
			['20:tab2.sweepAnchorStepper', () => Boolean(adapted.sweep) && htmlSweep.includes('data-sweep-step') && V270_CLIENT_SCRIPT.includes("'stream:sweep'")],
			['21:tab2.sweepSetup', () => Boolean(adapted.sweep?.setup) && adapted.sweep.setup.roles === 3],
			['22:tab2.sweepReviewers', () => Array.isArray(adapted.sweep?.reviewers)],
			['23:tab2.sweepSortFunnel', () => Boolean(adapted.sweep?.sort) && adapted.sweep.sort.real === 4],
			['24:tab2.sweepFixLanesChecks', () => Array.isArray(adapted.sweep?.fixLanes) && Array.isArray(adapted.sweep?.checks)],
			// Tab 3 CI (5 pipes)
			['25:tab3.prHeader', () => adapted.pr?.number === 126 && html.includes('PR #126')],
			['26:tab3.mergeGate9Checks', () => Array.isArray(adapted.ci?.mergeGate?.checks) && adapted.ci.mergeGate.checks.length === 9],
			['27:tab3.timeAndFixCost', () => adapted.ci?.roundsCount === 2 && adapted.ci?.fixCostUsd === 0.22],
			['28:tab3.activeRoundChecks', () => Boolean(adapted.ci?.activeRound?.checks?.length) && V270_CLIENT_SCRIPT.includes("'stream:ci'")],
			['29:tab3.priorRounds', () => Array.isArray(adapted.ci?.priorRounds) && adapted.ci.priorRounds.length === 1],
			// Tab 4 Release (5 pipes)
			['30:tab4.releaseChecks', () => adapted.release?.checksPassed === 2 && adapted.release?.checksTotal === 3 && htmlRelease.includes('Build record valid')],
			['31:tab4.timeInRelease', () => 'elapsedLabel' in (adapted.release || {})],
			['32:tab4.recallK198', () => adapted.release?.recall?.passed === 4 && adapted.release?.recall?.total === 4],
			['33:tab4.postmerge', () => adapted.release?.postmerge?.passed === 5 && adapted.release?.postmerge?.total === 5],
			['34:tab4.ownerTagStep6Rollover', () => Boolean(adapted.release?.ownerTag) && V270_CLIENT_SCRIPT.includes("'stream:release'")],
			// Tab 5 Drift (3 pipes)
			['35:tab5.driftFilterRows', () => adapted.driftDetail.slipped.length >= 1 && adapted.driftDetail.caught.length >= 1 && adapted.driftDetail.plan.length >= 1 && htmlDrift.includes('data-drift-row')],
			['36:tab5.weakestAreaRadar', () => Boolean(adapted.driftDetail?.radar) && V270_CLIENT_SCRIPT.includes("'stream:driftDetail'")],
			['37:tab5.driftPrBranchHeader', () => htmlDrift.includes('PR #126')],
			// Tab 6 Scorecard (4 pipes)
			['38:tab6.top3Cards', () => adapted.streams.scorecard.shadowTrial?.active === true && htmlScore.includes('Clean run')],
			['39:tab6.sectionReportCard', () => htmlScore.includes('Section report card') && V270_CLIENT_SCRIPT.includes("'stream:scorecard'")],
			['40:tab6.fourPillars', () => Boolean(adapted.streams.scorecard.latestRun) && htmlScore.includes('pillar-h')],
			['41:tab6.recentBuildsTrend', () => adapted.streams.scorecard.recentBuilds[0].subHitPct === 94.5 && adapted.streams.scorecard.recentBuilds[0].repPct === 2.5],
			// Tab 7 Memory (5 pipes)
			['42:tab7.top3HealthCards', () => adapted.memory.killState === 'armed' && adapted.memory.hmacOk === true && typeof adapted.memory.ringBytes === 'number'],
			['43:tab7.shelfGaugesL0L3', () => typeof adapted.memory.shelf?.l1Cap === 'number' && htmlMem.includes('Base (L0)')],
			['44:tab7.liveTurnStream', () => adapted.memory.events.length === 1 && adapted.memory.events[0].title === 'card-parity-1' && V270_CLIENT_SCRIPT.includes("'mem:use'")],
			['45:tab7.agentHitRatesTable', () => htmlMem.includes('rates-table') && htmlMem.includes('Contributed') && htmlMem.includes('Reused')],
			['46:tab7.localL3Dreaming', () => typeof adapted.memory.dreamingActive === 'boolean' && V270_CLIENT_SCRIPT.includes("'mem:dream_start'")],
			// 3 Drawers (3 pipes)
			['47:drawer.prVisuals', () => adapted.visuals.length === 1 && html.includes('data-drawer="pr-visuals"')],
			['48:drawer.eventLog', () => adapted.events.length >= 1 && htmlBuild.includes('data-drawer="event-log"') && V270_CLIENT_SCRIPT.includes("'kit-events'")],
			['49:drawer.agentFeed', () => adapted.streams.agentFeed.seq === 1 && htmlBuild.includes('data-drawer="agent-feed"') && V270_CLIENT_SCRIPT.includes("'stream:agentFeed'")],
		];

		assert.equal(LIVE_PIPES.length, 49, 'inventory must cover all 49 audit pipes');
		let wired = 0;
		const unwiredNames = [];
		for (const [pipeId, checkFn] of LIVE_PIPES) {
			if (checkFn()) {
				wired += 1;
			} else if (!EXPECTED_GAPS.includes(pipeId)) {
				unwiredNames.push(pipeId);
			}
		}
		const unwired = LIVE_PIPES.length - wired;
		const pct = Math.round((wired / LIVE_PIPES.length) * 100);
		const scorecardLine = `Live-Wired: ${wired}/${LIVE_PIPES.length} (${pct}%) | Static/Partial: 0/${LIVE_PIPES.length} | Unwired/GAP: ${unwired}/${LIVE_PIPES.length}`;
		assert.deepEqual(unwiredNames, [], `unwired pipes detected: ${unwiredNames.join(', ')}`);
		assert.equal(wired, 49, `expected 49/49 live-wired pipes, got ${scorecardLine}`);
		assert.equal(unwired, 0);
		assert.equal(EXPECTED_GAPS.length, 0);
		assert.equal(scorecardLine, 'Live-Wired: 49/49 (100%) | Static/Partial: 0/49 | Unwired/GAP: 0/49');
	} finally {
		fs.rmSync(dir, { recursive: true, force: true });
	}
});

// why: guards the owner's locked v2.7.1 contract: guards dual-schema Method-Kit bus.mjs adapter while preserving strict empty-state contract
test('dual-bus RO adapter reads Method-Kit bus.mjs schema with scrubbing and keeps empty state byte-identical', () => {
	const empty = readAgentFeed(null);
	assert.deepEqual(empty, {
		schemaVersion: 1,
		stream: 'agentFeed',
		readOnly: true,
		rollbackLatchPath: null,
		items: [],
		decisionsCount: 0,
		openDecisionsCount: 0,
		totalCount: 0,
		truncated: false,
		skippedMalformed: 0,
		readError: null,
		symlinkBlocked: false,
	});

	const dir = makeTempDir('board-parity-bus-');
	try {
		const fakeTok = ['ghp', 'A'.repeat(36)].join('_');
		const fakeWinPath = ['C:', 'Users', 'alice', 'secret.txt'].join('\\');
		writeJsonl(path.join(dir, 'events.jsonl'), [
			{
				id: 'mk-1',
				seq: 42,
				ts: '2026-12-31T10:00:00.000Z',
				class: 2,
				from: 'intake-hub',
				to: 'build-lead',
				kind: 'gate',
				ref: 'v2.7.1',
				coalesceKey: 'gate:u0b-parity',
				summary: `Check token ${fakeTok} at ${fakeWinPath}`,
			},
			{
				id: 'mk-2',
				seq: 43,
				ts: '2026-12-31T10:01:00.000Z',
				class: 1,
				from: 'build-lead',
				to: 'main-hub',
				kind: 'decision',
				coalesceKey: 'decision:ship',
				summary: 'Ready for review',
			},
		]);

		const res = readAgentFeed(null, { busDir: dir });
		assert.equal(res.readError, null);
		assert.equal(res.items.length, 2);
		assert.equal(res.items[0].seq, 42);
		assert.equal(res.items[0].cls, 'C2');
		assert.equal(res.items[0].kind, 'urgent');
		assert.equal(res.items[0].groupKey, 'gate:u0b-parity');
		assert.equal(res.items[0].summary.includes(fakeTok), false, 'secret must be scrubbed');
		assert.equal(res.items[0].summary.includes('alice'), false, 'host path must be scrubbed');
		assert.equal(res.items[1].cls, 'C1');
		assert.equal(res.items[1].kind, 'decision');
		assert.equal(res.openDecisionsCount, 2);

		// Explicit dir stays isolated even if KIT_BUS_DIR is set unless allowEnvFallback is opted in.
		const isolatedDir = makeTempDir('board-parity-bus-iso-');
		try {
			const isoRes = readAgentFeed(isolatedDir, { env: { KIT_BUS_DIR: dir } });
			assert.equal(isoRes.items.length, 0);
			const envRes = readAgentFeed(isolatedDir, { env: { KIT_BUS_DIR: dir }, allowEnvFallback: true });
			assert.equal(envRes.items.length, 2);
		} finally {
			fs.rmSync(isolatedDir, { recursive: true, force: true });
		}
	} finally {
		fs.rmSync(dir, { recursive: true, force: true });
	}
});

// why: guards the owner's locked v2.7.1 contract: guards RO fallback bridge to Method-Kit baseline-metrics.jsonl when mem-events.jsonl is absent
test('dual-memory RO fallback bridge reads configured baseline-metrics.jsonl while keeping unconfigured sandboxes clean', () => {
	const dir = makeTempDir('board-parity-mem-');
	const root = path.join(dir, 'repo');
	const common = path.join(dir, 'common');
	const metricsPath = path.join(dir, 'baseline-metrics.jsonl');
	try {
		fs.mkdirSync(root, { recursive: true });
		fs.mkdirSync(common, { recursive: true });
		writeJsonl(metricsPath, [
			{ at: '2026-12-31T10:00:00.000Z', kind: 'mem:check', role: 'lead', layer: 'L2', cardId: 'mk-card-1', score: 6.2, bytes: 180, adapter: 'claude' },
			{ at: '2026-12-31T10:01:00.000Z', kind: 'mem:use', role: 'lead', layer: 'L2', cardId: 'mk-card-1', score: 6.2, bytes: 180, adapter: 'claude' },
		]);

		// Unconfigured sandbox stays clean (no ambient leakage).
		const cleanSnap = buildBoardSnapshot(root, { common, memoryKey: null });
		assert.equal(cleanSnap.memory.rows.length, 0);

		// Configured baselineMetricsPath bridges Method-Kit memory telemetry RO.
		const bridgedSnap = buildBoardSnapshot(root, {
			common,
			memoryKey: null,
			memoryOpts: { baselineMetricsPath: metricsPath },
		});
		assert.equal(bridgedSnap.memory.ok, true);
		assert.equal(bridgedSnap.memory.hmacOk, false, 'unverified baseline-metrics bridge must never report hmacOk true');
		assert.equal(bridgedSnap.memory.totalVerified, 0, 'unverified baseline-metrics bridge must report totalVerified 0');
		assert.equal(bridgedSnap.memory.rows.length, 2);
		assert.equal(bridgedSnap.memory.rows[0].verified, false, 'bridge rows must have verified false');
		assert.equal(bridgedSnap.memory.counts.byKind['mem:use'], 1);
		const adapted = adaptLiveSnapshot(bridgedSnap);
		assert.equal(adapted.memory.events.length, 2);
		assert.equal(adapted.memory.events[1].title, 'mk-card-1');
		const memHtml = renderV270Html(bridgedSnap, { tab: 'memory' });
		assert.equal(memHtml.includes('Unverified bridge (baseline-metrics.jsonl)'), true, 'Tab 7 must disclose unverified bridge source');
		assert.equal(memHtml.includes('Signed feed: Verified'), false, 'Tab 7 must not display Signed feed: Verified for unverified bridge');
		const boardSrc = fs.readFileSync(BOARD_SRC_PATH, 'utf8');
		assert.equal(boardSrc.includes("eventName: 'kit-events'"), true, 'board.mjs must broadcast real kit-events SSE frames');
	} finally {
		fs.rmSync(dir, { recursive: true, force: true });
	}
});

// why: guards the owner's locked v2.7.1 contract: guards interactive DOM-mutating click handlers and feed metadata preservation in V270_CLIENT_SCRIPT
test('V270_CLIENT_SCRIPT wires all interactive DOM controls, 5s updatedAge tick, and preserves agentFeed metadata', () => {
	const requiredHooks = [
		'data-kpi',
		'data-kpi-pop',
		'data-pill',
		'data-pill-pop',
		'data-sweep-step',
		'data-sweep-panel',
		'data-drift-filter',
		'.d-row',
		'data-drift-row',
		'.d-exp',
		'data-mem-panel',
		'data-mem-detail',
		'data-mem-view',
		'data-mem-pane',
		'data-mem-l3',
		'data-row',
		'.m-exp',
		'is-dev',
		'feed-row-meta',
		'ex-badge',
		'setInterval',
		'5000',
	];
	for (const hook of requiredHooks) {
		assert.equal(V270_CLIENT_SCRIPT.includes(hook), true, `V270_CLIENT_SCRIPT must wire ${hook}`);
	}
	assert.equal(/\binnerHTML\b/.test(V270_CLIENT_SCRIPT), false, 'zero innerHTML allowed');
	assert.equal(/[^\x00-\x7F]/.test(V270_CLIENT_SCRIPT), false, 'pure ASCII only');
});
