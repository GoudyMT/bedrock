// Intake #229-C2 (v2.6.6 U4 STREAM-READERS): unit, single-pass snapshot parity, adversarial,
// and CLI tests for all 7 read-only stream readers built over live-snapshot.mjs and safe-read.mjs.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import kitTemp from '../project/.claude/kit-temp.cjs';
import { test } from './harness.mjs';
import * as streamReadersMod from '../user/kit-tools/stream-readers.mjs';
import {
	REDACTED_PATH,
	REDACTED_SECRET,
	readLiveSnapshot,
} from '../user/kit-tools/live-snapshot.mjs';
import {
	buildAllStreams,
	buildStreamReadersSnapshot,
	DEFAULT_SPAWN_TTL_MS,
	DEFAULT_STREAK_TARGET,
	MAX_STREAM_LOG_BYTES,
	readAgentsStream,
	readBuildStream,
	readCiStream,
	readDriftStream,
	readReleaseStream,
	readScorecardStream,
	readSweepStream,
	STREAM_READER_DESCRIPTORS,
	STREAM_READER_MAP,
	STREAM_READERS_ROLLBACK_CONFIG,
	STREAM_READERS_SCHEMA_VERSION,
	sanitizeStreamText,
} from '../user/kit-tools/stream-readers.mjs';

function mkTempFixture() {
	const dir = fs.realpathSync.native(kitTemp.makeTemp('stream-readers-'));
	const common = path.join(dir, 'git-common');
	fs.mkdirSync(common, { recursive: true });
	fs.mkdirSync(path.join(dir, 'docs', 'ledger'), { recursive: true });
	fs.mkdirSync(path.join(dir, 'docs', 'builds'), { recursive: true });
	return { dir, common };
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

// why: catches missing, mutable, clashing, or invented descriptors across the seven read-only stream tabs
test('exports seven frozen read-only descriptors with schemaVersion 1 and zero route clashes', () => {
	const expectedIds = ['agents', 'build', 'sweep', 'ci', 'release', 'drift', 'scorecard'];
	const ids = STREAM_READER_DESCRIPTORS.map((d) => d.id);
	assert.deepEqual(ids, expectedIds);
	assert.equal(new Set(ids).size, 7);
	assert.equal(STREAM_READERS_SCHEMA_VERSION, 1);
	assert.equal(MAX_STREAM_LOG_BYTES, 512 * 1024);
	assert.equal(DEFAULT_SPAWN_TTL_MS, 15 * 60 * 1000);
	assert.equal(DEFAULT_STREAK_TARGET, 10);
	assert.equal(Object.isFrozen(STREAM_READER_DESCRIPTORS), true);
	assert.equal(Object.isFrozen(STREAM_READER_MAP), true);
	assert.equal(Object.isFrozen(STREAM_READERS_ROLLBACK_CONFIG), true);
	assert.equal(STREAM_READERS_ROLLBACK_CONFIG.rollbackLatchPath, null);

	// Zero clash with stream-registry, memory, driftDetail, or gapTelemetry.
	assert.equal(STREAM_READER_MAP.memory, undefined);
	assert.equal(STREAM_READER_MAP.driftDetail, undefined);
	assert.equal(STREAM_READER_MAP.gapTelemetry, undefined);

	for (const d of STREAM_READER_DESCRIPTORS) {
		assert.equal(Object.isFrozen(d), true);
		assert.equal(Object.isFrozen(d.sources), true);
		assert.equal(d.key, d.id);
		assert.equal(d.tab, d.id);
		assert.equal(d.readOnly, true);
		assert.equal(d.schemaVersion, 1);
		assert.equal(d.rollbackLatchPath, null);
		assert.equal(typeof d.build, 'function');
		assert.ok(Array.isArray(d.sources) && d.sources.length >= (d.id === 'sweep' ? 1 : 2));
		assert.equal(d.sources.some((s) => s.includes('kit-postmerge-check') || s.includes('kit-shadow-trials') || s.includes('kit-sweep-rules.json')), false);
	}

	const { dir, common } = mkTempFixture();
	try {
		const snap = buildStreamReadersSnapshot({ root: dir, common });
		assert.equal(snap.schemaVersion, 1);
		assert.equal(snap.readOnly, true);
		assert.equal(snap.rollbackLatchPath, null);
		assert.deepEqual(Object.keys(snap.streams), expectedIds);
		const alias = buildAllStreams({ root: dir, common });
		assert.deepEqual(Object.keys(alias.streams), expectedIds);
	} finally {
		fs.rmSync(dir, { recursive: true, force: true });
	}
});

// why: catches duplicate disk reads of the seven shared live logs when injecting or auto-reading a live snapshot
test('reuses an injected live-snapshot with zero extra disk reads and single-pass parity across all streams', () => {
	const { dir, common } = mkTempFixture();
	try {
		const tNow = Date.parse('2026-12-30T10:07:00Z');
		const futureIso = new Date(tNow + 600000).toISOString();
		fs.writeFileSync(path.join(common, 'kit-events.jsonl'), [
			JSON.stringify({ kind: 'spawn', at: '2026-12-30T10:01:00Z', unit: 'U4', role: 'builder', msg: 'start U4' }),
			JSON.stringify({ kind: 'build-stage', at: '2026-12-30T10:02:00Z', buildKey: 'v2.6.6', stage: 'unit-lock', src: 'unit', head: 'c357e6cb' }),
			JSON.stringify({ kind: 'fence-expand', at: '2026-12-30T10:03:00Z', file: 'user/kit-tools/stream-readers.mjs' }),
		].join('\n') + '\n');
		fs.writeFileSync(path.join(common, 'kit-leases.json'), JSON.stringify({
			leases: [{ id: 'builder:U4', role: 'builder', unit: 'U4', expiresAt: futureIso, expiresAtMs: tNow + 600000 }],
		}) + '\n');
		fs.writeFileSync(path.join(common, 'kit-spend-state.json'), JSON.stringify({
			run: 'run-u4',
			runSpawns: 2,
			usdRun: 1.5,
			apiUsdRun: 1.0,
			subEqUsdRun: 0.5,
			heads: { c357e6cb552d: 1 },
		}) + '\n');
		fs.writeFileSync(path.join(common, 'kit-lane-state.json'), JSON.stringify({
			epoch: 2,
			lanes: { L1: { lane: 'L1', role: 'builder', units: 1, files: ['user/kit-tools/stream-readers.mjs'], status: 'active' } },
			flushHistory: [],
		}) + '\n');
		fs.writeFileSync(path.join(common, 'kit-sweep-approvals.jsonl'), JSON.stringify({
			time: '2026-12-30T10:04:00Z',
			kind: 'decision',
			tier: 'feature',
			decision: 'approved',
			roles: 4,
		}) + '\n');
		fs.writeFileSync(path.join(common, 'kit-merge-gate.log'), '2026-12-30T10:05:00Z ARMED https://github.com/o/r/pull/124 c357e6cb552d51aff28bad605e64fc34ad0b7f8c required=ci\n');
		fs.writeFileSync(path.join(common, 'kit-fix-rounds.jsonl'), JSON.stringify({
			at: '2026-12-30T10:06:00Z',
			runId: 'r1',
			logicalId: 'ciFix',
			kind: 'ciFix',
			attempt: 1,
			limit: 2,
			source: 'ci-fix',
		}) + '\n');

		const sharedNames = [
			'kit-events.jsonl',
			'kit-leases.json',
			'kit-spend-state.json',
			'kit-lane-state.json',
			'kit-sweep-approvals.jsonl',
			'kit-merge-gate.log',
			'kit-fix-rounds.jsonl',
		];

		// Pre-read live snapshot once, then inject into buildStreamReadersSnapshot -> 0 additional opens of the 7 shared logs.
		const preCounts = Object.create(null);
		const preFs = makeCountingFs(preCounts);
		const liveSnap = readLiveSnapshot({ commonDir: common, nowMs: tNow, fs: preFs });
		for (const name of sharedNames) {
			assert.equal(preCounts[name], 1, `pre-read opens ${name} once`);
		}

		const injectCounts = Object.create(null);
		const injectFs = makeCountingFs(injectCounts);
		const fromInjected = buildStreamReadersSnapshot({
			root: dir,
			common,
			snapshot: liveSnap,
			nowMs: tNow,
			fs: injectFs,
		});
		for (const name of sharedNames) {
			assert.equal(injectCounts[name] || 0, 0, `injected snapshot must not reopen ${name}`);
		}

		// Calling buildStreamReadersSnapshot without a pre-read snapshot still opens each shared log at most once (even kit-events.jsonl used by 3 streams).
		const directCounts = Object.create(null);
		const directFs = makeCountingFs(directCounts);
		const fromDirect = buildStreamReadersSnapshot({
			root: dir,
			common,
			nowMs: tNow,
			fs: directFs,
		});
		for (const name of sharedNames) {
			assert.equal(directCounts[name], 1, `single-pass snapshot opens ${name} once`);
		}

		assert.deepEqual(fromDirect.streams, fromInjected.streams);
		assert.equal(fromInjected.streams.agents.activeLeaseCount, 1);
		assert.equal(fromInjected.streams.build.activeLaneCount, 1);
		assert.equal(fromInjected.streams.drift.planExpansions.count, 1);
		assert.deepEqual(fromInjected.streams.ci.mergeGate.armedPrs, [124]);
		assert.equal(fromInjected.streams.ci.fixRounds.ciFixCount, 1);
		assert.equal(fromInjected.streams.sweep.totalEntries, 1);
	} finally {
		fs.rmSync(dir, { recursive: true, force: true });
	}
});

// why: catches wrong parsing of spawn TTL, unit-close seat retirement, dead handback handling, env fence, spend, and lane state
test('agents and build readers enforce 15m unleased spawn TTL, unit-close retirement, drop handback, and keep honest agent gaps', () => {
	const { dir, common } = mkTempFixture();
	try {
		const tNow = Date.parse('2026-12-30T10:07:00Z');
		const futureIso = new Date(tNow + 600000).toISOString();
		fs.writeFileSync(path.join(dir, 'kit.config.json'), JSON.stringify({ leadEditFence: 'shadow' }) + '\n');
		fs.writeFileSync(path.join(common, 'kit-leases.json'), JSON.stringify({
			leases: [
				{ id: 'checker-a1b2c3d4', role: 'checker', unit: 'U1', expiresAt: futureIso, expiresAtMs: tNow + 600000 },
				{ id: 'builder:U3', role: 'builder', unit: 'U3', expiresAt: futureIso, expiresAtMs: tNow + 600000 },
			],
		}) + '\n');
		fs.writeFileSync(path.join(common, 'kit-spend-state.json'), JSON.stringify({
			run: 'sess-123',
			runSpawns: 5,
			usdRun: 3.25,
			apiUsdRun: 2.0,
			subEqUsdRun: 1.25,
			heads: { c357e6cb552d: 3 },
		}) + '\n');
		fs.writeFileSync(path.join(common, 'kit-events.jsonl'), [
			JSON.stringify({ kind: 'spawn', at: '2026-12-28T08:00:00Z', unit: 'U0', role: 'builder', msg: 'stale unleased spawn' }),
			JSON.stringify({ kind: 'spawn', at: '2026-12-28T08:00:00Z', unit: 'U3', role: 'builder', msg: 'old spawn with active lease' }),
			JSON.stringify({ kind: 'spawn', at: '2026-12-30T10:00:00Z', unit: 'U1', role: 'builder', msg: 'Agent concurrent' }),
			JSON.stringify({ kind: 'spawn', at: '2026-12-30T10:01:00Z', unit: 'U2', role: 'builder', msg: 'Agent concurrent' }),
			// Dead handback event must NOT retire builder:U2.
			JSON.stringify({ kind: 'handback', at: '2026-12-30T10:01:30Z', unit: 'U2', role: 'builder', msg: 'legacy handback' }),
			JSON.stringify({ kind: 'lease', at: '2026-12-30T10:02:00Z', role: 'checker', unit: 'U1', msg: 'acquire checker-a1b2c3d4' }),
			JSON.stringify({ kind: 'lease', at: '2026-12-30T10:04:00Z', role: 'checker', unit: 'U1', msg: 'release checker-a1b2c3d4' }),
			JSON.stringify({ kind: 'build-stage', at: '2026-12-30T10:05:00Z', buildKey: 'v2.6.6', stage: 'unit-lock', src: 'unit', head: 'c357e6cb', detail: 'U1 locked' }),
			JSON.stringify({ kind: 'unit-close', at: '2026-12-30T10:06:00Z', unit: 'U1', msg: 'U1 closed' }),
		].join('\n') + '\n');
		fs.writeFileSync(path.join(common, 'kit-lane-state.json'), JSON.stringify({
			epoch: 3,
			lanes: {
				L1: { lane: 'L1', role: 'builder', units: 2, files: ['user/kit-tools/stream-readers.mjs'], status: 'active', freshCheckerRequired: false },
				L2: { lane: 'L2', role: 'tester', units: 1, files: ['tests/stream-readers.test.mjs'], status: 'flushed', freshCheckerRequired: true },
			},
			locks: {},
			receipts: {},
			flushHistory: [{ at: '2026-12-30T09:59:00Z' }],
		}) + '\n');

		const shadow = readAgentsStream({ root: dir, common, nowMs: tNow, ttlMs: DEFAULT_SPAWN_TTL_MS, env: {} });
		assert.equal(shadow.leadEditFence, 'shadow');
		assert.equal(shadow.leadViewOnly, false);

		const agents = readAgentsStream({ root: dir, common, nowMs: tNow, ttlMs: DEFAULT_SPAWN_TTL_MS, env: { KIT_LEAD_EDIT_FENCE: 'enforce' } });
		assert.equal(agents.leadEditFence, 'enforce');
		assert.equal(agents.leadViewOnly, true);
		assert.equal(agents.activeLeaseCount, 2);
		assert.equal(agents.activeLeases[0].unit, 'U1');
		assert.equal(agents.agents.length, 5);
		const byId = Object.fromEntries(agents.agents.map((a) => [a.id, a]));
		assert.equal(byId['checker-a1b2c3d4'].status, 'done');
		assert.equal(byId['builder:U1'].status, 'done');
		assert.equal(byId['builder:U2'].status, 'active');
		assert.equal(byId['builder:U3'].status, 'active');
		assert.equal(byId['builder:U0'].status, 'expired');
		// Honest per-agent [GAP] fields stay null, and status never fabricates 'exploring'.
		for (const seat of agents.agents) {
			assert.equal(seat.contextPct, null);
			assert.equal(seat.cacheHitPct, null);
			assert.equal(seat.cacheExpiresMs, null);
			assert.equal(seat.tier, null);
			assert.notEqual(seat.status, 'exploring');
		}
		assert.equal(JSON.stringify(agents).includes('exploring'), false);
		assert.equal(agents.spend.run, 'sess-123');
		assert.equal(agents.spend.runSpawns, 5);
		assert.equal(agents.spend.usdRun, 3.25);
		assert.equal(agents.spend.apiUsdRun, 2.0);
		assert.equal(agents.spend.subEqUsdRun, 1.25);
		assert.equal(agents.spend.heads.c357e6cb552d, 3);

		const build = readBuildStream({ common });
		assert.equal(build.maxLanes, 4);
		assert.equal(build.epoch, 3);
		assert.equal(build.activeLaneCount, 1);
		assert.equal(build.lanes.length, 2);
		assert.equal(build.lanes[0].units, 2);
		assert.deepEqual(build.lanes[0].files, ['user/kit-tools/stream-readers.mjs']);
		assert.equal(build.lanes[0].status, 'active');
		assert.equal(build.lanes[1].status, 'flushed');
		assert.equal(build.lanes[1].freshCheckerRequired, true);
		assert.equal(build.flushCount, 1);
		assert.equal(build.laneFault, null);
		assert.equal(build.recentEvents.length, 2);
		assert.equal(build.recentEvents[0].kind, 'unit-close');
		assert.equal(build.recentEvents[1].kind, 'build-stage');
		assert.equal(build.recentEvents[1].stage, 'unit-lock');
	} finally {
		fs.rmSync(dir, { recursive: true, force: true });
	}
});

// why: catches wrong parsing of sweep approvals/pause, plain-text merge-gate log, fix-rounds reset, and release honest gaps
test('sweep, ci, and release readers parse live formats accurately and keep honest gaps null', () => {
	const { dir, common } = mkTempFixture();
	try {
		fs.writeFileSync(path.join(dir, 'VERSION'), '2.6.6\n');
		fs.writeFileSync(path.join(dir, 'docs', 'builds', '2.6.6.json'), JSON.stringify({ version: '2.6.6' }) + '\n');
		fs.writeFileSync(path.join(dir, 'docs', 'builds', '2.6.6.closeout.json'), JSON.stringify({ ok: true }) + '\n');
		fs.writeFileSync(path.join(dir, 'docs', 'builds', '2.6.6.cifix.jsonl'), [
			JSON.stringify({ round: 1, cause: 'code' }),
			'{bad cifix line',
		].join('\n') + '\n');
		fs.writeFileSync(path.join(common, 'kit-sweep-rules.json'), JSON.stringify({ head: 'c357e6cb', file: 'AGENTS.md', phrase: 'ok' }) + '\n');
		fs.writeFileSync(path.join(common, 'kit-sweep-approvals.jsonl'), [
			JSON.stringify({ time: '2026-12-30T11:00:00Z', kind: 'decision', tier: 'feature', decision: 'approved', roles: 5, prev: '' }),
			JSON.stringify({ time: '2026-12-30T11:15:00Z', kind: 'outcome', tier: 'feature', findings: 12, real: 9, duplicates: 3, prev: 'aaa' }),
			JSON.stringify({ time: '2026-12-30T11:16:00Z', kind: 'pause', reason: 'tokens over budget', prev: 'bbb' }),
		].join('\n') + '\n');
		fs.writeFileSync(path.join(common, 'kit-merge-gate.log'), [
			'2026-12-30T11:20:00Z ARMED https://github.com/owner/repo/pull/118 c357e6cb552d51aff28bad605e64fc34ad0b7f8c required=ci,lint',
			'2026-12-30T11:25:00Z ARMED https://github.com/owner/repo/pull/119 c357e6cb552d51aff28bad605e64fc34ad0b7f8c unread',
			'2026-12-30T11:30:00Z DISARMED 118',
			'2026-12-30T11:32:00Z ARMED https://github.com/owner/repo/pull/120 c357e6cb552d51aff28bad605e64fc34ad0b7f8c required=ci',
			'2026-12-30T11:35:00Z AUTOFIX 120 aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
			'garbage unparseable line',
		].join('\n') + '\n');
		fs.writeFileSync(path.join(common, 'kit-fix-rounds.jsonl'), [
			JSON.stringify({ at: '2026-12-30T11:21:00Z', runId: 'run-1', logicalId: 'ciFix', kind: 'ciFix', attempt: 1, limit: 2, source: 'ci-fix' }),
			JSON.stringify({ at: '2026-12-30T11:22:00Z', runId: 'run-reset', logicalId: 'ciFix', kind: 'reset', attempt: 1, limit: 2, source: 'ci-wait' }),
			JSON.stringify({ at: '2026-12-30T11:23:00Z', runId: 'run-2', logicalId: 'ciFix', kind: 'ciFix', attempt: 1, limit: 2, source: 'ci-fix' }),
			JSON.stringify({ at: '2026-12-30T11:24:00Z', runId: 'run-3', logicalId: 'fixRound', kind: 'fixRound', attempt: 1, limit: 2, source: 'loop' }),
		].join('\n') + '\n');

		const sweep = readSweepStream({ common });
		assert.equal(sweep.totalEntries, 3);
		assert.equal(Object.hasOwn(sweep, 'rulesPresent'), false);
		assert.equal(sweep.latestDecision.at, '2026-12-30T11:00:00Z');
		assert.equal(sweep.latestDecision.decision, 'approved');
		assert.equal(sweep.latestOutcome.real, 9);
		assert.equal(sweep.paused, true);
		assert.equal(sweep.pauseReason, 'tokens over budget');
		assert.equal(sweep.gaps.pauseIntegrity, true);
		assert.equal(sweep.gaps.pausedUnknown, false);

		const ci = readCiStream({ root: dir, common });
		assert.equal(ci.mergeGate.totalRows, 5);
		assert.deepEqual(ci.mergeGate.armedPrs, [119]);
		assert.equal(ci.mergeGate.latest.action, 'AUTOFIX');
		assert.equal(ci.mergeGate.latest.pr, 120);
		assert.equal(ci.fixRounds.ciFixCount, 1);
		assert.equal(ci.fixRounds.fixRoundCount, 1);
		assert.equal(ci.fixRounds.recent[0].runId, 'run-3');
		assert.equal(ci.fixRounds.recent[0].logicalId, 'fixRound');
		assert.equal(ci.cifix.version, '2.6.6');
		assert.equal(ci.cifix.lineCount, 1);
		assert.equal(ci.cifix.skippedLines, 1);
		assert.equal(ci.skippedLines, 2);

		// Path-traversal version override must be rejected without escaping docs/builds.
		const ciTrav = readCiStream({ root: dir, common, version: '../../etc/passwd' });
		assert.equal(ciTrav.cifix.version, null);
		assert.equal(ciTrav.cifix.lineCount, 0);

		const rel = readReleaseStream({ root: dir });
		assert.equal(rel.version, '2.6.6');
		assert.equal(rel.artifacts.buildRecord, true);
		assert.equal(rel.artifacts.closeout, true);
		assert.equal(rel.artifacts.cutover, false);
		assert.equal(rel.postmerge, null);
		assert.equal(rel.recallStatus, null);
		assert.equal(rel.gaps.postmerge, true);
		assert.equal(rel.gaps.recallStatus, true);
	} finally {
		fs.rmSync(dir, { recursive: true, force: true });
	}
});

// why: catches wrong ledger validation, missed skippedLines, hardcoded streakTarget, exploring leakage, or missing shadowTrial gap
test('drift and scorecard readers validate ledgers under 512 KiB cap, honour streakTarget, and report honest gaps', () => {
	const { dir, common } = mkTempFixture();
	try {
		fs.writeFileSync(path.join(dir, 'kit.config.json'), JSON.stringify({ board: { cleanRunStreakTarget: 15 } }) + '\n');
		fs.writeFileSync(path.join(common, 'kit-events.jsonl'), [
			JSON.stringify({ at: '2026-12-30T12:00:00Z', kind: 'fence-expand', file: 'user/kit-tools/stream-readers.mjs' }),
			JSON.stringify({ at: '2026-12-30T12:01:00Z', kind: 'fence-expand', file: ['..', '..', 'etc', 'passwd'].join('/') }),
		].join('\n') + '\n');
		fs.writeFileSync(path.join(common, 'kit-guard-open.log'), [
			JSON.stringify({ at: '2026-12-30T12:02:00Z', hook: 'edit-fence', cause: 'outside unit list', wouldDeny: true }),
		].join('\n') + '\n');
		fs.writeFileSync(path.join(dir, 'docs', 'ledger', 'findings.jsonl'), [
			JSON.stringify({ id: 'F1', build: 'v2.6.5', ts: '2026-12-30T12:00:00Z', evRef: 'ev1', stage: 'sweep', severity: 'high', verdict: 'confirmed', rootId: 'R1', count: 2 }),
			JSON.stringify({ id: 'F-BAD', count: 1 }),
		].join('\n') + '\n');
		fs.writeFileSync(path.join(dir, 'docs', 'ledger', 'runs.jsonl'), [
			JSON.stringify({ ver: '2.6.5', build: 'v2.6.5', ts: '2026-12-30T12:00:00Z', evRef: 'ev1', cleanRun: true, streak: 4, apiUsd: 2.5, subEqUsd: 1.0, exp: 0 }),
			'{corrupt run line',
		].join('\n') + '\n');

		const drift = readDriftStream({ root: dir, common });
		assert.equal(drift.planExpansions.count, 2);
		assert.ok(drift.planExpansions.files.includes('user/kit-tools/stream-readers.mjs'));
		assert.equal(JSON.stringify(drift).includes('etc/passwd'), false);
		assert.equal(JSON.stringify(drift).includes('../'), false);
		assert.equal(drift.stoppedAutomatically.totalRows, 1);
		assert.equal(drift.stoppedAutomatically.byHook['edit-fence'], 1);
		assert.equal(drift.ledgerCounts.findings, 2);
		assert.equal(drift.skippedLines, 1);
		assert.equal(drift.slippedThrough, null);
		assert.equal(drift.gaps.slippedThrough, true);
		assert.equal(JSON.stringify(drift).includes('exploring'), false);

		// Without live shadowRows, shadowTrial and stageGrades stay honest [GAP]s (null).
		const scoreGap = readScorecardStream({ root: dir });
		assert.equal(scoreGap.totalRuns, 1);
		assert.equal(scoreGap.cleanRun, true);
		assert.equal(scoreGap.streak, 4);
		assert.equal(scoreGap.streakTarget, 15);
		assert.equal(scoreGap.skippedLines, 1);
		assert.equal(scoreGap.shadowTrial, null);
		assert.equal(scoreGap.gaps.shadowTrial, true);
		assert.equal(scoreGap.stageGrades, null);
		assert.equal(scoreGap.gaps.stageGrades, true);

		// When caller passes live shadowRows, evaluateShadowWindow computes the graduation verdict.
		const shadowRows = Array.from({ length: 10 }, (_, i) => ({
			at: `2026-12-30T12:1${i}:00Z`,
			ok: true,
			hookFault: false,
			canary: false,
		}));
		const scoreLive = readScorecardStream({ root: dir, shadowRows });
		assert.equal(scoreLive.shadowTrial.active, true);
		assert.equal(scoreLive.shadowTrial.consecutiveClean, 10);
		assert.equal(scoreLive.shadowTrial.verdict, 'ALLOW');
		assert.equal(scoreLive.gaps.shadowTrial, false);
		assert.equal(scoreLive.stageGrades, null);
		assert.equal(scoreLive.gaps.stageGrades, true);
	} finally {
		fs.rmSync(dir, { recursive: true, force: true });
	}
});

// why: catches crashes, secret or host-path leaks, oversized ledger bypass, or symlink/hardlink bypasses under hostile logs
test('scrubs secrets and traversal paths, handles 30 percent corrupt logs and torn tails, bounds 512 KiB, and splits symlinkBlocked vs readError', () => {
	const { dir, common } = mkTempFixture();
	try {
		const fakeAnt = ['sk', 'ant', 'api03', 'A'.repeat(24)].join('-');
		const fakeGl = ['glpat', 'B'.repeat(24)].join('-');
		const fakeGh = ['ghp', 'C'.repeat(34)].join('_');
		const fakeWinPath = ['C:', 'Users', 'alice', 'secret.txt'].join('\\');
		const fakePosixPath = ['', 'home', 'bob', 'work', 'file.js'].join('/');
		const fakeTrav = ['..', '..', 'etc', 'shadow'].join('/');

		// 7 valid + 3 corrupt (30%) + 1 torn tail without trailing newline.
		const goodLines = [
			JSON.stringify({ at: '2026-12-30T13:00:00Z', hook: 'edit-fence', cause: `leaked ${fakeAnt} and ${fakeGl} at ${fakeWinPath}` }),
			JSON.stringify({ at: '2026-12-30T13:01:00Z', hook: 'owner-proof', cause: `token ${fakeGh} in ${fakePosixPath} and ${fakeTrav}` }),
			JSON.stringify({ at: '2026-12-30T13:02:00Z', hook: 'call-cap', cause: 'normal warning' }),
			JSON.stringify({ at: '2026-12-30T13:03:00Z', hook: 'call-cap', cause: 'ok' }),
			JSON.stringify({ at: '2026-12-30T13:04:00Z', hook: 'call-cap', cause: 'ok' }),
			JSON.stringify({ at: '2026-12-30T13:05:00Z', hook: 'call-cap', cause: 'ok' }),
			JSON.stringify({ at: '2026-12-30T13:06:00Z', hook: 'call-cap', cause: 'ok' }),
		];
		const badLines = ['{corrupt json', 'not-json-at-all', '["array-not-obj"]'];
		const tornTail = '{"at":"2026-12-30T13:07:00Z","hook":"torn"';
		fs.writeFileSync(path.join(common, 'kit-guard-open.log'), [...goodLines, ...badLines].join('\n') + '\n' + tornTail);

		const drift = readDriftStream({ root: dir, common, findings: [], asks: [] });
		assert.equal(drift.stoppedAutomatically.totalRows, 7);
		assert.equal(drift.skippedLines, 3);
		assert.equal(drift.truncated, true);
		assert.equal(drift.symlinkBlocked, false);
		assert.equal(drift.readError, null);
		const serialized = JSON.stringify(drift);
		for (const forbidden of [fakeAnt, fakeGl, fakeGh, 'alice', 'bob', 'etc/shadow', '../']) {
			assert.equal(serialized.includes(forbidden), false, `must not leak ${forbidden}`);
		}
		assert.ok(serialized.includes(REDACTED_SECRET));
		assert.ok(serialized.includes(REDACTED_PATH));
		assert.equal(/^[\x20-\x7e]*$/.test(serialized), true);

		// Direct sanitizeStreamText scrubs secrets, host paths, traversal, and non-ASCII.
		const clean = sanitizeStreamText(`tok ${fakeAnt} at ${fakeWinPath} ${fakeTrav} \u2603`);
		assert.equal(clean.includes(fakeAnt), false);
		assert.equal(clean.includes('alice'), false);
		assert.equal(clean.includes('../'), false);
		assert.equal(/^[\x20-\x7e]*$/.test(clean), true);

		// >512 KiB log tail truncation on live JSONL log (sweep approvals).
		const padLine = JSON.stringify({ time: '2026-12-30T13:10:00Z', kind: 'decision', tier: 'fix', decision: 'approved', pad: 'x'.repeat(200) }) + '\n';
		const repeatCount = Math.ceil((MAX_STREAM_LOG_BYTES + 4096) / padLine.length);
		fs.writeFileSync(path.join(common, 'kit-sweep-approvals.jsonl'), padLine.repeat(repeatCount));
		const sweep = readSweepStream({ common });
		assert.equal(sweep.truncated, true);
		assert.equal(sweep.symlinkBlocked, false);
		assert.equal(sweep.readError, null);
		assert.ok(sweep.totalEntries > 0);

		// >512 KiB ledger fails closed with FILE_OVERSIZE (unified 512 KiB cap aligned with drift-detail.mjs), NOT symlinkBlocked.
		const runRow = JSON.stringify({ ver: '2.6.5', build: 'v2.6.5', ts: '2026-12-30T12:00:00Z', evRef: 'ev1', cleanRun: true, streak: 1 }) + '\n';
		const bigLedgerCount = Math.ceil((MAX_STREAM_LOG_BYTES + 4096) / runRow.length);
		fs.writeFileSync(path.join(dir, 'docs', 'ledger', 'runs.jsonl'), runRow.repeat(bigLedgerCount));
		const scoreBig = readScorecardStream({ root: dir });
		assert.equal(scoreBig.truncated, true);
		assert.equal(scoreBig.symlinkBlocked, false);
		assert.equal(scoreBig.readError, 'FILE_OVERSIZE');
		assert.equal(scoreBig.totalRuns, null);
		assert.equal(scoreBig.streak, null);
		assert.equal(scoreBig.gaps.runsLedger, true);

		// Unconditional hardlink rejection (nlink === 2): symlinkBlocked === true, readError === null.
		const target = path.join(dir, 'outside-target.log');
		fs.writeFileSync(target, '2026-12-30T13:20:00Z ARMED https://github.com/o/r/pull/99 c357e6cb552d51aff28bad605e64fc34ad0b7f8c required=ci\n');
		fs.linkSync(target, path.join(common, 'kit-merge-gate.log'));
		const ciHardlink = readCiStream({ root: dir, common });
		assert.equal(ciHardlink.symlinkBlocked, true);
		assert.equal(ciHardlink.readError, null);
		assert.equal(ciHardlink.mergeGate.totalRows, 0);

		// Unconditional directory junction rejection: symlinkBlocked === true, readError === null.
		const outsideCommon = path.join(dir, 'outside-common');
		fs.mkdirSync(outsideCommon, { recursive: true });
		fs.writeFileSync(path.join(outsideCommon, 'kit-events.jsonl'), JSON.stringify({ kind: 'spawn', at: '2026-12-30T13:21:00Z', role: 'builder', unit: 'U9' }) + '\n');
		const junctionCommon = path.join(dir, 'junction-common');
		fs.symlinkSync(outsideCommon, junctionCommon, process.platform === 'win32' ? 'junction' : 'dir');
		const agentsJunction = readAgentsStream({ root: dir, common: junctionCommon });
		assert.equal(agentsJunction.symlinkBlocked, true);
		assert.equal(agentsJunction.readError, null);
		assert.equal(agentsJunction.agents.length, 0);

		// Hardlinked ledger file fails closed with symlinkBlocked === true, readError === null.
		fs.rmSync(path.join(dir, 'docs', 'ledger', 'runs.jsonl'), { force: true });
		const outsideLedger = path.join(dir, 'outside-runs.jsonl');
		fs.writeFileSync(outsideLedger, runRow);
		fs.linkSync(outsideLedger, path.join(dir, 'docs', 'ledger', 'runs.jsonl'));
		const scoreHardlink = readScorecardStream({ root: dir });
		assert.equal(scoreHardlink.symlinkBlocked, true);
		assert.equal(scoreHardlink.readError, null);
		assert.equal(scoreHardlink.totalRuns, null);
		assert.equal(scoreHardlink.streak, null);
		assert.equal(scoreHardlink.gaps.runsLedger, true);
	} finally {
		fs.rmSync(dir, { recursive: true, force: true });
	}
});

// why: catches accidental filesystem writes, gh spawning, network calls, or non-ASCII bytes in stream-readers source
test('guarantees zero writes, zero gh spawns, zero network calls, and pure ASCII source', () => {
	const { dir, common } = mkTempFixture();
	try {
		fs.writeFileSync(path.join(common, 'kit-events.jsonl'), JSON.stringify({ kind: 'spawn', at: '2026-12-30T14:00:00Z', role: 'builder', unit: 'U4' }) + '\n');
		const beforeDir = fs.readdirSync(dir).sort();
		const beforeCommon = fs.readdirSync(common).sort();
		const snap = buildStreamReadersSnapshot({ root: dir, common });
		const afterDir = fs.readdirSync(dir).sort();
		const afterCommon = fs.readdirSync(common).sort();

		assert.deepEqual(afterDir, beforeDir);
		assert.deepEqual(afterCommon, beforeCommon);
		assert.equal(snap.readOnly, true);
		assert.equal(snap.rollbackLatchPath, null);

		const src = fs.readFileSync(path.resolve('user', 'kit-tools', 'stream-readers.mjs'), 'utf8');
		assert.equal(/^[\x09\x0a\x0d\x20-\x7e]*$/.test(src), true, 'stream-readers.mjs is 100% pure ASCII');
		for (const forbidden of ['writeFileSync', 'appendFileSync', 'mkdirSync', 'rmSync', 'unlinkSync', 'renameSync', 'fetch(', 'http.request', 'https.request', "'gh'", '"gh"']) {
			assert.equal(src.includes(forbidden), false, `read-only module must not contain ${forbidden}`);
		}
	} finally {
		fs.rmSync(dir, { recursive: true, force: true });
	}
});

// why: catches broken standalone CLI flags, invalid JSON output, or missing error exit code on unknown streams
test('stream-readers CLI outputs valid JSON for all streams or a single stream and exits 2 on unknown stream ids', () => {
	const { dir } = mkTempFixture();
	try {
		const cli = path.resolve('user', 'kit-tools', 'stream-readers.mjs');
		const allRes = spawnSync(process.execPath, [cli, '--root', dir, '--json'], { encoding: 'utf8', windowsHide: true });
		assert.equal(allRes.status, 0, allRes.stderr);
		const parsed = JSON.parse(allRes.stdout);
		assert.equal(parsed.schemaVersion, 1);
		assert.equal(parsed.readOnly, true);
		assert.equal(parsed.rollbackLatchPath, null);
		assert.equal(Object.keys(parsed.streams).length, 7);

		const oneRes = spawnSync(process.execPath, [cli, '--root', dir, '--stream', 'build', '--json'], { encoding: 'utf8', windowsHide: true });
		assert.equal(oneRes.status, 0, oneRes.stderr);
		const build = JSON.parse(oneRes.stdout);
		assert.equal(build.tab, 'build');
		assert.equal(build.readOnly, true);
		assert.equal(build.maxLanes, 4);

		const badRes = spawnSync(process.execPath, [cli, '--root', dir, '--stream', 'no-such-stream'], { encoding: 'utf8', windowsHide: true });
		assert.equal(badRes.status, 2);
	} finally {
		fs.rmSync(dir, { recursive: true, force: true });
	}
});

// why: catches R2.F2 regression if sweep stream opens, stats, or exposes K218 canary kit-sweep-rules.json
test('R2.F2: readSweepStream never opens or lstats kit-sweep-rules.json and omits rulesPresent', () => {
	const { dir, common } = mkTempFixture();
	try {
		assert.equal(STREAM_READER_MAP.sweep.sources.some((s) => s.includes('kit-sweep-rules.json')), false);
		fs.writeFileSync(path.join(common, 'kit-sweep-rules.json'), JSON.stringify({ canary: true }) + '\n');
		fs.writeFileSync(path.join(common, 'kit-sweep-approvals.jsonl'), JSON.stringify({
			time: '2026-12-30T11:00:00Z',
			kind: 'decision',
			tier: 'feature',
			decision: 'approved',
			roles: 3,
		}) + '\n');

		const touched = [];
		const guardFs = {
			lstatSync: (p, ...rest) => {
				if (path.basename(String(p)) === 'kit-sweep-rules.json') touched.push('lstatSync');
				return fs.lstatSync(p, ...rest);
			},
			statSync: (p, ...rest) => {
				if (path.basename(String(p)) === 'kit-sweep-rules.json') touched.push('statSync');
				return fs.statSync(p, ...rest);
			},
			readlinkSync: (...args) => fs.readlinkSync(...args),
			realpathSync: fs.realpathSync,
			openSync: (p, ...rest) => {
				if (path.basename(String(p)) === 'kit-sweep-rules.json') touched.push('openSync');
				return fs.openSync(p, ...rest);
			},
			fstatSync: (...args) => fs.fstatSync(...args),
			readSync: (...args) => fs.readSync(...args),
			closeSync: (...args) => fs.closeSync(...args),
		};

		const sweep = readSweepStream({ common, fs: guardFs });
		assert.deepEqual(touched, []);
		assert.equal(Object.hasOwn(sweep, 'rulesPresent'), false);
		assert.equal(sweep.totalEntries, 1);
		assert.equal(sweep.paused, false);
		assert.equal(sweep.gaps.pausedUnknown, false);
	} finally {
		fs.rmSync(dir, { recursive: true, force: true });
	}
});

// why: catches R2.F3 fail-open paused:false when sweep approvals log is truncated, errored, or symlink-blocked
test('R2.F3: readSweepStream fails closed to paused null with pausedUnknown gap on truncated, errored, or symlinkBlocked logs', () => {
	const { dir, common } = mkTempFixture();
	try {
		// Clean read without pause -> paused: false, pausedUnknown: false.
		fs.writeFileSync(path.join(common, 'kit-sweep-approvals.jsonl'), JSON.stringify({
			time: '2026-12-30T11:00:00Z', kind: 'decision', decision: 'approved',
		}) + '\n');
		const clean = readSweepStream({ common });
		assert.equal(clean.paused, false);
		assert.equal(clean.gaps.pauseIntegrity, true);
		assert.equal(clean.gaps.pausedUnknown, false);

		// Truncated approvals without pause in tail -> paused: null, pausedUnknown: true.
		const padLine = JSON.stringify({ time: '2026-12-30T11:01:00Z', kind: 'decision', decision: 'approved', pad: 'z'.repeat(120) }) + '\n';
		fs.writeFileSync(path.join(common, 'kit-sweep-approvals.jsonl'), padLine.repeat(40));
		const truncNoPause = readSweepStream({ common, maxBytes: 1024 });
		assert.equal(truncNoPause.truncated, true);
		assert.equal(truncNoPause.paused, null);
		assert.equal(truncNoPause.gaps.pauseIntegrity, true);
		assert.equal(truncNoPause.gaps.pausedUnknown, true);

		// Truncated approvals WITH explicit pause in tail -> paused stays true, pausedUnknown: false.
		const pauseLine = JSON.stringify({ time: '2026-12-30T11:02:00Z', kind: 'pause', reason: 'budget hit' }) + '\n';
		fs.writeFileSync(path.join(common, 'kit-sweep-approvals.jsonl'), padLine.repeat(40) + pauseLine);
		const truncPaused = readSweepStream({ common, maxBytes: 1024 });
		assert.equal(truncPaused.truncated, true);
		assert.equal(truncPaused.paused, true);
		assert.equal(truncPaused.pauseReason, 'budget hit');
		assert.equal(truncPaused.gaps.pausedUnknown, false);

		// Hardlinked approvals -> symlinkBlocked: true, paused: null, pausedUnknown: true.
		fs.rmSync(path.join(common, 'kit-sweep-approvals.jsonl'), { force: true });
		const target = path.join(dir, 'linked-approvals.jsonl');
		fs.writeFileSync(target, pauseLine);
		fs.linkSync(target, path.join(common, 'kit-sweep-approvals.jsonl'));
		const blocked = readSweepStream({ common });
		assert.equal(blocked.symlinkBlocked, true);
		assert.equal(blocked.readError, null);
		assert.equal(blocked.paused, null);
		assert.equal(blocked.gaps.pausedUnknown, true);
	} finally {
		fs.rmSync(dir, { recursive: true, force: true });
	}
});

// why: catches R2.F4/R10.F4 guard log suppression on events symlinkBlocked and verifies pre-read cfg.guardLog seam
test('R2.F4 and R10.F4: readDriftStream reads kit-guard-open.log independently of events symlinkBlocked and honours cfg.guardLog', () => {
	const { dir, common } = mkTempFixture();
	try {
		const outside = path.join(dir, 'outside-events.jsonl');
		fs.writeFileSync(outside, JSON.stringify({ kind: 'fence-expand', at: '2026-12-30T12:00:00Z', file: 'a.mjs' }) + '\n');
		fs.linkSync(outside, path.join(common, 'kit-events.jsonl'));
		fs.writeFileSync(path.join(common, 'kit-guard-open.log'), JSON.stringify({
			at: '2026-12-30T12:01:00Z', hook: 'edit-fence', cause: 'independent guard read', wouldDeny: true,
		}) + '\n');

		const drift = readDriftStream({ root: dir, common, findings: [], asks: [] });
		assert.equal(drift.symlinkBlocked, true);
		assert.equal(drift.planExpansions.count, 0);
		assert.equal(drift.stoppedAutomatically.totalRows, 1);
		assert.equal(drift.stoppedAutomatically.byHook['edit-fence'], 1);

		// Pre-read cfg.guardLog seam performs 0 disk opens of kit-guard-open.log.
		const counts = Object.create(null);
		const countingFs = makeCountingFs(counts);
		const injected = readDriftStream({
			root: dir,
			common,
			fs: countingFs,
			findings: [],
			asks: [],
			guardLog: {
				rows: [
					{ at: '2026-12-30T12:02:00Z', hook: 'owner-proof', cause: 'pre-read seam', wouldDeny: true },
					{ at: '2026-12-30T12:03:00Z', hook: 'owner-proof', cause: 'pre-read seam 2', wouldDeny: false },
				],
				skippedLines: 2,
				truncated: true,
				symlinkBlocked: false,
				readError: null,
			},
		});
		assert.equal(counts['kit-guard-open.log'] || 0, 0);
		assert.equal(injected.stoppedAutomatically.totalRows, 2);
		assert.equal(injected.stoppedAutomatically.byHook['owner-proof'], 2);
		assert.equal(injected.skippedLines, 2);
		assert.equal(injected.truncated, true);
	} finally {
		fs.rmSync(dir, { recursive: true, force: true });
	}
});

// why: catches R2.F6/R6.F6 mismatch in active ledger counts, findingsRes/asksRes seams, and driftDetail slippedThrough seam
test('R2.F6 and R6.F6: readDriftStream counts active ledger rows only, accepts findingsRes/asksRes, and closes slippedThrough via driftDetail', () => {
	const { dir, common } = mkTempFixture();
	try {
		const findingsRows = [
			{ id: 'F1', build: 'v2.6.6', ts: '2026-12-30T12:00:00Z', evRef: 'e1', stage: 'sweep', severity: 'high', verdict: 'confirmed', rootId: 'R1', count: 2 },
			{ id: 'F2', build: 'v2.6.6', ts: '2026-12-30T12:01:00Z', evRef: 'e2', stage: 'sweep', severity: 'low', verdict: 'refuted', rootId: 'R2', count: 5 },
			{ id: 'F3', build: 'v2.6.6', ts: '2026-12-30T12:02:00Z', evRef: 'e3', stage: 'sweep', severity: 'low', verdict: 'duplicate', rootId: 'R3', count: 4 },
			{ id: 'F4', build: 'v2.6.6', ts: '2026-12-30T12:03:00Z', evRef: 'e4', stage: 'sweep', severity: 'low', verdict: 'out-of-scope', rootId: 'R4', count: 3 },
			{ id: 'F5', build: 'v2.6.6', ts: '2026-12-30T12:04:00Z', evRef: 'e5', stage: 'sweep', severity: 'low', verdict: 'false-positive', rootId: 'R5', count: 2 },
			{ id: 'F6', kind: 'verify', build: 'v2.6.6', ts: '2026-12-30T12:05:00Z', evRef: 'e6', rootId: 'R1', verifiedInBuild: 'v2.6.6', count: 1 },
		];
		const asksRows = [
			{ id: 'A1', build: 'v2.6.6', ts: '2026-12-30T12:00:00Z', evRef: 'e1', kind: 'repeat', count: 3 },
			{ id: 'A2', build: 'v2.6.6', ts: '2026-12-30T12:01:00Z', evRef: 'e2', kind: 'verify', count: 2 },
			{ id: 'A3', build: 'v2.6.6', ts: '2026-12-30T12:02:00Z', evRef: 'e3', kind: 'repeat', verdict: 'refuted', count: 4 },
		];

		const d1 = readDriftStream({
			root: dir,
			common,
			findingsRes: { rows: findingsRows, skippedLines: 1, truncated: false, symlinkBlocked: false, readError: null },
			asksRes: { rows: asksRows, skippedLines: 2, truncated: true, symlinkBlocked: false, readError: null },
			driftDetail: { findings: { recurringCount: 3 } },
		});
		assert.equal(d1.ledgerCounts.findings, 2);
		assert.equal(d1.ledgerCounts.asks, 3);
		assert.equal(d1.skippedLines, 3);
		assert.equal(d1.truncated, true);
		assert.equal(d1.slippedThrough, 3);
		assert.equal(d1.gaps.slippedThrough, false);

		const d2 = readDriftStream({ root: dir, common, findings: findingsRows, asks: asksRows });
		assert.equal(d2.slippedThrough, null);
		assert.equal(d2.gaps.slippedThrough, true);
	} finally {
		fs.rmSync(dir, { recursive: true, force: true });
	}
});

// why: catches R10.F2 missing export or torn trailing line counted as skippedLine in readLedgerSafe
test('R10.F2: exported readLedgerSafe ignores torn trailing line without counting skippedLines and fails closed on oversize', async () => {
	const mod = streamReadersMod;
	assert.equal(typeof mod.readLedgerSafe, 'function');
	const { dir } = mkTempFixture();
	try {
		const validRow = JSON.stringify({
			ver: '2.6.6', build: 'v2.6.6', ts: '2026-12-30T12:00:00Z', evRef: 'ev1', cleanRun: true, streak: 2,
		});
		const tornTail = '{"ver":"2.6.6","build":"v2.6.6"';
		fs.writeFileSync(path.join(dir, 'docs', 'ledger', 'runs.jsonl'), `${validRow}\n${tornTail}`);
		const res = mod.readLedgerSafe(dir, 'runs');
		assert.equal(res.rows.length, 1);
		assert.equal(res.skippedLines, 0);
		assert.equal(res.truncated, false);
		assert.equal(res.readError, null);
		assert.equal(res.symlinkBlocked, false);

		const over = mod.readLedgerSafe(dir, 'runs', 32);
		assert.equal(over.rows.length, 0);
		assert.equal(over.truncated, true);
		assert.equal(over.readError, 'FILE_OVERSIZE');
	} finally {
		fs.rmSync(dir, { recursive: true, force: true });
	}
});

// why: catches R10.F3 fake zeros on unreadable runs.jsonl and R10.F5 duplicate VERSION opens in buildStreamReadersSnapshot
test('R10.F3 and R10.F5: scorecard reports honest null gaps on unreadable runs.jsonl and snapshot reads VERSION once', () => {
	const { dir, common } = mkTempFixture();
	try {
		// Clean empty runs.jsonl -> 0, runsLedger gap false.
		const emptyScore = readScorecardStream({ root: dir });
		assert.equal(emptyScore.totalRuns, 0);
		assert.equal(emptyScore.streak, 0);
		assert.equal(emptyScore.gaps.runsLedger, false);

		// Oversized runs.jsonl -> totalRuns: null, streak: null, runsLedger gap true.
		const runRow = JSON.stringify({ ver: '2.6.6', build: 'v2.6.6', ts: '2026-12-30T12:00:00Z', evRef: 'ev1', cleanRun: true, streak: 1 }) + '\n';
		fs.writeFileSync(path.join(dir, 'docs', 'ledger', 'runs.jsonl'), runRow.repeat(30));
		const overScore = readScorecardStream({ root: dir, maxBytes: 256 });
		assert.equal(overScore.readError, 'FILE_OVERSIZE');
		assert.equal(overScore.totalRuns, null);
		assert.equal(overScore.streak, null);
		assert.equal(overScore.gaps.runsLedger, true);

		// Hardlinked runs.jsonl -> totalRuns: null, streak: null, runsLedger gap true.
		fs.rmSync(path.join(dir, 'docs', 'ledger', 'runs.jsonl'), { force: true });
		const outside = path.join(dir, 'outside-runs.jsonl');
		fs.writeFileSync(outside, runRow);
		fs.linkSync(outside, path.join(dir, 'docs', 'ledger', 'runs.jsonl'));
		const linkScore = readScorecardStream({ root: dir });
		assert.equal(linkScore.symlinkBlocked, true);
		assert.equal(linkScore.readError, null);
		assert.equal(linkScore.totalRuns, null);
		assert.equal(linkScore.streak, null);
		assert.equal(linkScore.gaps.runsLedger, true);

		// R10.F5: VERSION is opened once per buildStreamReadersSnapshot and shared by ci + release.
		fs.rmSync(path.join(dir, 'docs', 'ledger', 'runs.jsonl'), { force: true });
		fs.writeFileSync(path.join(dir, 'VERSION'), '2.6.6\n');
		const counts = Object.create(null);
		const snap = buildStreamReadersSnapshot({ root: dir, common, fs: makeCountingFs(counts) });
		assert.equal(counts.VERSION, 1);
		assert.equal(snap.streams.ci.cifix.version, '2.6.6');
		assert.equal(snap.streams.release.version, '2.6.6');
	} finally {
		fs.rmSync(dir, { recursive: true, force: true });
	}
});

// why: catches R17.F1 secret, host-path, or traversal leaks across all free-text stream surfaces while verifying scrubbed survival
test('R17.F1: scrubs secrets, host paths, and traversal across every free-text stream surface with positive survival control', () => {
	const { dir, common } = mkTempFixture();
	try {
		const fakeAnt = ['sk', 'ant', 'api03', 'X'.repeat(24)].join('-');
		const fakeGh = ['ghp', 'Y'.repeat(34)].join('_');
		const fakeWinPath = ['C:', 'Users', 'alice', 'private', 'key.pem'].join('\\');
		const fakeTrav = ['..', '..', 'etc', 'shadow'].join('/');
		const tNow = Date.parse('2026-12-30T15:00:00Z');

		fs.writeFileSync(path.join(common, 'kit-events.jsonl'), [
			JSON.stringify({ kind: 'spawn', at: '2026-12-30T14:58:00Z', role: 'builder', unit: 'U4', msg: `canary-event-msg ${fakeAnt} ${fakeWinPath}` }),
			JSON.stringify({ kind: 'build-stage', at: '2026-12-30T14:59:00Z', buildKey: 'v2.6.6', stage: 'build', detail: `canary-detail ${fakeGh} ${fakeTrav}` }),
			JSON.stringify({ kind: 'fence-expand', at: '2026-12-30T14:59:30Z', file: fakeWinPath }),
		].join('\n') + '\n');
		fs.writeFileSync(path.join(common, 'kit-sweep-approvals.jsonl'), JSON.stringify({
			time: '2026-12-30T14:59:40Z', kind: 'pause', reason: `canary-pause-reason ${fakeAnt} ${fakeTrav}`,
		}) + '\n');
		fs.writeFileSync(path.join(common, 'kit-merge-gate.log'), [
			`2026-12-30T14:59:45Z ARMED https://github.com/o/r/pull/77 c357e6cb552d51aff28bad605e64fc34ad0b7f8c canary-gate-detail ${fakeGh} ${fakeWinPath}`,
		].join('\n') + '\n');
		fs.writeFileSync(path.join(common, 'kit-guard-open.log'), JSON.stringify({
			at: '2026-12-30T14:59:50Z', hook: 'edit-fence', cause: `canary-guard-cause ${fakeAnt} ${fakeTrav}`, wouldDeny: true,
		}) + '\n');
		fs.writeFileSync(path.join(dir, 'kit.config.json'), JSON.stringify({ leadEditFence: 'leaked-fence-mode' }) + '\n');

		const snap = buildStreamReadersSnapshot({ root: dir, common, nowMs: tNow });
		const serialized = JSON.stringify(snap);
		for (const forbidden of [fakeAnt, fakeGh, 'alice', 'key.pem', 'etc/shadow', '../', 'leaked-fence-mode']) {
			assert.equal(serialized.includes(forbidden), false, `must not leak ${forbidden}`);
		}
		assert.equal(snap.streams.agents.leadEditFence, 'shadow');
		assert.equal(/^[\x20-\x7e]*$/.test(serialized), true);
		assert.ok(serialized.includes(REDACTED_SECRET));
		assert.ok(serialized.includes(REDACTED_PATH));
		for (const survivor of ['canary-event-msg', 'canary-detail', 'canary-pause-reason', 'canary-gate-detail', 'canary-guard-cause']) {
			assert.ok(serialized.includes(survivor), `positive control missing ${survivor}`);
		}
	} finally {
		fs.rmSync(dir, { recursive: true, force: true });
	}
});

// why: catches R17.F2 shadowTrial graduation false-ALLOW cases and streakTarget default vs config override
test('R17.F2: scorecard shadowTrial denies 9 clean, hookFault, canary, and streak-reset cases and respects streakTarget 15 vs 10', () => {
	const { dir } = mkTempFixture();
	try {
		const mkRows = (n, extra = {}) => Array.from({ length: n }, (_, i) => ({
			at: `2026-12-30T12:${String(i).padStart(2, '0')}:00Z`,
			ok: true,
			hookFault: false,
			canary: false,
			...extra,
		}));

		// Default streakTarget is 10 when kit.config.json is absent.
		const nineClean = readScorecardStream({ root: dir, shadowRows: mkRows(9) });
		assert.equal(nineClean.streakTarget, 10);
		assert.equal(nineClean.shadowTrial.consecutiveClean, 9);
		assert.equal(nineClean.shadowTrial.eligible, false);
		assert.equal(nineClean.shadowTrial.verdict, 'DENY');

		// 10 clean + 1 hookFault -> DENY.
		const withFault = readScorecardStream({
			root: dir,
			shadowRows: [...mkRows(10), { at: '2026-12-30T12:20:00Z', ok: true, hookFault: true, canary: false }],
		});
		assert.equal(withFault.shadowTrial.eligible, false);
		assert.equal(withFault.shadowTrial.verdict, 'DENY');

		// 10 clean + 1 canary -> DENY.
		const withCanary = readScorecardStream({
			root: dir,
			shadowRows: [...mkRows(10), { at: '2026-12-30T12:21:00Z', ok: true, hookFault: false, canary: true }],
		});
		assert.equal(withCanary.shadowTrial.eligible, false);
		assert.equal(withCanary.shadowTrial.verdict, 'DENY');

		// Failure resets streak.
		const resetRows = [
			...mkRows(8),
			{ at: '2026-12-30T12:30:00Z', ok: false, hookFault: false, canary: false },
			...mkRows(3),
		];
		const withReset = readScorecardStream({ root: dir, shadowRows: resetRows });
		assert.equal(withReset.shadowTrial.consecutiveClean, 3);
		assert.equal(withReset.shadowTrial.eligible, false);
		assert.equal(withReset.shadowTrial.verdict, 'DENY');

		// Config streakTarget 15 overrides default 10.
		fs.writeFileSync(path.join(dir, 'kit.config.json'), JSON.stringify({ board: { cleanRunStreakTarget: 15 } }) + '\n');
		const target15 = readScorecardStream({ root: dir, shadowRows: mkRows(10) });
		assert.equal(target15.streakTarget, 15);
		assert.equal(target15.shadowTrial.verdict, 'ALLOW');
	} finally {
		fs.rmSync(dir, { recursive: true, force: true });
	}
});

// why: catches R17.F3 CLI git-init discovery, bad-stream stderr formatting, and missing --stream value exit 2
test('R17.F3: CLI discovers .git common dir after git init, returns seeded unit, and exits 2 with clean stderr on bad or missing --stream', () => {
	const { dir } = mkTempFixture();
	try {
		const gitInit = spawnSync('git', ['init', '-q', '-b', 'main'], { cwd: dir, encoding: 'utf8', windowsHide: true });
		assert.equal(gitInit.status, 0, gitInit.stderr);
		const nowIso = new Date().toISOString();
		fs.writeFileSync(path.join(dir, '.git', 'kit-events.jsonl'), JSON.stringify({
			kind: 'spawn', at: nowIso, role: 'builder', unit: 'U4-CLI', msg: 'seeded cli spawn',
		}) + '\n');

		const cli = path.resolve('user', 'kit-tools', 'stream-readers.mjs');
		const okRes = spawnSync(process.execPath, [cli, '--root', dir, '--stream', 'agents', '--json'], { encoding: 'utf8', windowsHide: true });
		assert.equal(okRes.status, 0, okRes.stderr);
		const payload = JSON.parse(okRes.stdout);
		assert.equal(payload.tab, 'agents');
		assert.ok(payload.agents.some((a) => a.unit === 'U4-CLI'));

		const badRes = spawnSync(process.execPath, [cli, '--root', dir, '--stream', 'bogus-stream'], { encoding: 'utf8', windowsHide: true });
		assert.equal(badRes.status, 2);
		assert.ok(badRes.stderr.trim().length > 0);
		assert.equal(badRes.stderr.includes('    at '), false);

		const missingVal = spawnSync(process.execPath, [cli, '--root', dir, '--stream'], { encoding: 'utf8', windowsHide: true });
		assert.equal(missingVal.status, 2);
		assert.ok(missingVal.stderr.trim().length > 0);
		assert.equal(missingVal.stderr.includes('    at '), false);

		const flagAsVal = spawnSync(process.execPath, [cli, '--root', dir, '--stream', '--json'], { encoding: 'utf8', windowsHide: true });
		assert.equal(flagAsVal.status, 2);
	} finally {
		fs.rmSync(dir, { recursive: true, force: true });
	}
});

// why: guards rule:kit-standards - catches R17.F4 filesystem mutations, unallowlisted imports, or write-method calls during snapshot execution
test('R17.F4: zero-writes invariant verified by content hashes, mtimes, throwing fs Proxy, and source import allowlist', async () => {
	const { dir, common } = mkTempFixture();
	try {
		const evFile = path.join(common, 'kit-events.jsonl');
		const verFile = path.join(dir, 'VERSION');
		fs.writeFileSync(evFile, JSON.stringify({ kind: 'spawn', at: '2026-12-30T14:00:00Z', role: 'builder', unit: 'U4' }) + '\n');
		fs.writeFileSync(verFile, '2.6.6\n');

		const fingerprint = (files) => files.map((f) => ({
			file: f,
			sha256: crypto.createHash('sha256').update(fs.readFileSync(f)).digest('hex'),
			mtimeMs: fs.statSync(f).mtimeMs,
		}));
		const tracked = [evFile, verFile];
		const before = fingerprint(tracked);

		const writeMethods = new Set([
			'writeFileSync', 'appendFileSync', 'mkdirSync', 'rmSync', 'unlinkSync',
			'renameSync', 'copyFileSync', 'truncateSync', 'chmodSync', 'chownSync',
			'utimesSync', 'linkSync', 'symlinkSync', 'writeSync',
		]);
		const roFs = new Proxy(fs, {
			get(target, prop) {
				if (writeMethods.has(String(prop))) {
					return () => { throw new Error(`forbidden fs write method: ${String(prop)}`); };
				}
				if (prop === 'openSync') {
					return (p, flags, ...rest) => {
						const writeMask = fs.constants.O_WRONLY | fs.constants.O_RDWR | fs.constants.O_CREAT | fs.constants.O_TRUNC | fs.constants.O_APPEND;
						if (typeof flags === 'number' && (flags & writeMask) !== 0) {
							throw new Error(`forbidden openSync write flags: ${flags}`);
						}
						return target.openSync(p, flags, ...rest);
					};
				}
				return target[prop];
			},
		});

		const snap = buildStreamReadersSnapshot({ root: dir, common, fs: roFs });
		assert.equal(snap.readOnly, true);
		assert.deepEqual(fingerprint(tracked), before);

		const srcPath = fileURLToPath(new URL('../user/kit-tools/stream-readers.mjs', import.meta.url));
		const src = fs.readFileSync(srcPath, 'utf8');
		const allowlist = new Set([
			'node:fs',
			'node:path',
			'./contracts.mjs',
			'./kit-tools-util-core.mjs',
			'./lane-ctl.mjs',
			'./ledger.mjs',
			'./live-snapshot.mjs',
			'./merge-gate.mjs',
			'./agent-telemetry-discover.mjs',
			'./safe-read.mjs',
			'./safe-spawn.cjs',
			'./shadow-graduation.mjs',
			'./tool-helpers.cjs',
		]);
		const imports = [...src.matchAll(/^\s*import\s+[\s\S]*?\s+from\s+['"]([^'"]+)['"]\s*;/gm)].map((m) => m[1]);
		assert.ok(imports.length >= 5);
		assert.equal(imports.includes('./lane-ctl.mjs'), false);
		for (const spec of imports) {
			assert.ok(allowlist.has(spec), `unexpected import specifier: ${spec}`);
		}
		// F4: verify copied lane constants in gap-telemetry.mjs and stream-readers.mjs match lane-ctl.mjs.
		const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
		const laneCtlSrc = fs.readFileSync(path.join(repoRoot, 'user', 'kit-tools', 'lane-ctl.mjs'), 'utf8');
		const gapSrc = fs.readFileSync(path.join(repoRoot, 'user', 'kit-tools', 'gap-telemetry.mjs'), 'utf8');
		const readConst = (text, re, label) => {
			const m = text.match(re);
			assert.ok(m, `missing ${label}`);
			return Number(m[1]);
		};
		const laneMax = readConst(laneCtlSrc, /export\s+const\s+MAX_LANES\s*=\s*(\d+)\s*;/, 'lane-ctl MAX_LANES');
		const laneStateMax = readConst(laneCtlSrc, /export\s+const\s+STATE_MAX_BYTES\s*=\s*(\d+)\s*;/, 'lane-ctl STATE_MAX_BYTES');
		assert.equal(laneMax, 4);
		assert.equal(laneStateMax, 16384);
		assert.equal(readConst(gapSrc, /const\s+MAX_LANES\s*=\s*(\d+)\s*;/, 'gap-telemetry MAX_LANES'), laneMax);
		assert.equal(readConst(gapSrc, /const\s+LANE_STATE_MAX_BYTES\s*=\s*(\d+)\s*;/, 'gap-telemetry LANE_STATE_MAX_BYTES'), laneStateMax);
		assert.equal(readConst(src, /const\s+MAX_LANES\s*=\s*(\d+)\s*;/, 'stream-readers MAX_LANES'), laneMax);
		assert.equal(readConst(src, /const\s+STATE_MAX_BYTES\s*=\s*(\d+)\s*;/, 'stream-readers STATE_MAX_BYTES'), laneStateMax);
	} finally {
		fs.rmSync(dir, { recursive: true, force: true });
	}
});

// why: catches R17.F5 off-by-one byte boundary bugs at exact MAX vs MAX+1 for logs (tail-wins) and ledgers (fail-closed)
test('R17.F5: enforces exact MAX vs MAX+1 byte boundary for tail-wins log and fail-closed ledger', () => {
	const { dir, common } = mkTempFixture();
	try {
		// Log boundary: construct rows summing to exact cap (1024 bytes), then cap + 1 bytes.
		const cap = 1024;
		const firstRow = JSON.stringify({ time: '2026-12-30T10:00:00Z', kind: 'decision', decision: 'approved', reason: 'FIRST-MARKER' }) + '\n';
		const lastRow = JSON.stringify({ time: '2026-12-30T10:09:00Z', kind: 'decision', decision: 'approved', reason: 'LAST-MARKER' }) + '\n';
		const middleBase = '{"time":"2026-12-30T10:05:00Z","kind":"decision","decision":"approved","pad":""}\n';
		const rem = cap - Buffer.byteLength(firstRow, 'utf8') - Buffer.byteLength(lastRow, 'utf8') - Buffer.byteLength(middleBase, 'utf8');
		const exactMid = JSON.stringify({ time: '2026-12-30T10:05:00Z', kind: 'decision', decision: 'approved', pad: 'a'.repeat(rem) }) + '\n';
		const exactLog = firstRow + exactMid + lastRow;
		assert.equal(Buffer.byteLength(exactLog, 'utf8'), cap);

		const logFile = path.join(common, 'kit-sweep-approvals.jsonl');
		fs.writeFileSync(logFile, exactLog);
		const atCap = readSweepStream({ common, maxBytes: cap });
		assert.equal(atCap.truncated, false);
		assert.equal(atCap.totalEntries, 3);
		assert.equal(atCap.recent[0].reason, 'LAST-MARKER');
		assert.equal(atCap.recent[2].reason, 'FIRST-MARKER');

		// MAX + 1 bytes -> truncated: true, tail-wins (LAST-MARKER survives, FIRST-MARKER dropped).
		const overMid = JSON.stringify({ time: '2026-12-30T10:05:00Z', kind: 'decision', decision: 'approved', pad: 'a'.repeat(rem + 1) }) + '\n';
		const overLog = firstRow + overMid + lastRow;
		assert.equal(Buffer.byteLength(overLog, 'utf8'), cap + 1);
		fs.writeFileSync(logFile, overLog);
		const overCap = readSweepStream({ common, maxBytes: cap });
		assert.equal(overCap.truncated, true);
		assert.equal(overCap.totalEntries, 2);
		assert.equal(overCap.recent[0].reason, 'LAST-MARKER');
		assert.equal(overCap.recent.some((r) => r.reason === 'FIRST-MARKER'), false);

		// Ledger boundary: exact cap vs cap + 1 bytes using valid rows.
		const runRow = JSON.stringify({ ver: '2.6.6', build: 'v2.6.6', ts: '2026-12-30T10:00:00Z', evRef: 'e1', cleanRun: true, streak: 1 }) + '\n';
		const runRowLen = Buffer.byteLength(runRow, 'utf8');
		const baseCount = 8;
		const exactLedgerCap = runRowLen * baseCount;
		const ledgerFile = path.join(dir, 'docs', 'ledger', 'runs.jsonl');
		fs.writeFileSync(ledgerFile, runRow.repeat(baseCount));
		const ledgerAtCap = readScorecardStream({ root: dir, maxBytes: exactLedgerCap });
		assert.equal(ledgerAtCap.truncated, false);
		assert.equal(ledgerAtCap.readError, null);
		assert.equal(ledgerAtCap.totalRuns, baseCount);
		assert.equal(ledgerAtCap.streak, 1);

		const runRowPlus1 = JSON.stringify({ ver: '2.6.6', build: 'v2.6.6', ts: '2026-12-30T10:00:00Z', evRef: 'e1x', cleanRun: true, streak: 1 }) + '\n';
		const overLedger = runRow.repeat(baseCount - 1) + runRowPlus1;
		assert.equal(Buffer.byteLength(overLedger, 'utf8'), exactLedgerCap + 1);
		fs.writeFileSync(ledgerFile, overLedger);
		const ledgerOverCap = readScorecardStream({ root: dir, maxBytes: exactLedgerCap });
		assert.equal(ledgerOverCap.truncated, true);
		assert.equal(ledgerOverCap.readError, 'FILE_OVERSIZE');
		assert.equal(ledgerOverCap.totalRuns, null);
		assert.equal(ledgerOverCap.streak, null);
		assert.equal(ledgerOverCap.gaps.runsLedger, true);
	} finally {
		fs.rmSync(dir, { recursive: true, force: true });
	}
});

// why: catches R17.F6 and R10.F1 spawn TTL boundaries, fence precedence/normalization, leadEditFenceSource, and multiple handbacks
test('R17.F6 and R10.F1: enforces spawn TTL boundaries, fence precedence table, leadEditFenceSource, and ignores multiple handbacks', () => {
	const { dir, common } = mkTempFixture();
	try {
		const tNow = Date.parse('2026-12-30T16:00:00Z');
		const ttl = DEFAULT_SPAWN_TTL_MS;
		fs.writeFileSync(path.join(common, 'kit-events.jsonl'), [
			JSON.stringify({ kind: 'spawn', at: new Date(tNow - ttl + 1000).toISOString(), role: 'builder', unit: 'U-ACTIVE' }),
			JSON.stringify({ kind: 'spawn', at: new Date(tNow - ttl - 1000).toISOString(), role: 'builder', unit: 'U-EXPIRED' }),
			JSON.stringify({ kind: 'handback', at: new Date(tNow - 500).toISOString(), role: 'builder', unit: 'U-ACTIVE', msg: 'handback 1' }),
			JSON.stringify({ kind: 'handback', at: new Date(tNow - 200).toISOString(), role: 'builder', unit: 'U-ACTIVE', msg: 'handback 2' }),
		].join('\n') + '\n');

		const defaultTtlRes = readAgentsStream({ root: dir, common, nowMs: tNow, env: {} });
		const byId = Object.fromEntries(defaultTtlRes.agents.map((a) => [a.id, a]));
		assert.equal(byId['builder:U-ACTIVE'].status, 'active');
		assert.equal(byId['builder:U-EXPIRED'].status, 'expired');

		// Custom shorter ttlMs expires U-ACTIVE too.
		const customTtlRes = readAgentsStream({ root: dir, common, nowMs: tNow, ttlMs: 60000, env: {} });
		const byIdCustom = Object.fromEntries(customTtlRes.agents.map((a) => [a.id, a]));
		assert.equal(byIdCustom['builder:U-ACTIVE'].status, 'expired');

		// Fence precedence and strict normalization table.
		const cases = [
			{ cfg: undefined, env: {}, want: 'shadow', src: 'worktree' },
			{ cfg: 'shadow', env: {}, want: 'shadow', src: 'worktree' },
			{ cfg: 'enforce', env: {}, want: 'enforce', src: 'worktree' },
			{ cfg: 'Enforce', env: {}, want: 'shadow', src: 'worktree' },
			{ cfg: 'enforced', env: {}, want: 'shadow', src: 'worktree' },
			{ cfg: 'shadow', env: { KIT_LEAD_EDIT_FENCE: 'enforce' }, want: 'enforce', src: 'env' },
			{ cfg: 'shadow', env: { KIT_LEAD_EDIT_FENCE: 'Enforce' }, want: 'shadow', src: 'worktree' },
			{ cfg: 'enforce', env: { KIT_LEAD_EDIT_FENCE: 'enforced' }, want: 'enforce', src: 'worktree' },
		];
		for (const c of cases) {
			const cfgPath = path.join(dir, 'kit.config.json');
			if (c.cfg === undefined) fs.rmSync(cfgPath, { force: true });
			else fs.writeFileSync(cfgPath, JSON.stringify({ leadEditFence: c.cfg }) + '\n');
			const out = readAgentsStream({ root: dir, common, nowMs: tNow, env: c.env });
			assert.equal(out.leadEditFence, c.want, `cfg=${c.cfg} env=${JSON.stringify(c.env)}`);
			assert.equal(out.leadViewOnly, c.want === 'enforce');
			assert.equal(out.leadEditFenceSource, c.src);
		}
	} finally {
		fs.rmSync(dir, { recursive: true, force: true });
	}
});

// why: catches R17.F7 hardlink (nlink=2/3), file symlink, or docs/ledger junction bypass across all stream surfaces
test('R17.F7: rejects hardlinks (nlink=2 and 3), file symlinks, and docs/ledger junctions with symlinkBlocked true and readError null', () => {
	const cases = [
		{ name: 'events', rel: ['git-common', 'kit-events.jsonl'], content: '{"kind":"spawn","at":"2026-12-30T10:00:00Z","role":"b","unit":"U1"}\n', read: (d, c, f) => readAgentsStream({ root: d, common: c, fs: f }) },
		{ name: 'leases', rel: ['git-common', 'kit-leases.json'], content: '{"leases":[]}\n', read: (d, c, f) => readAgentsStream({ root: d, common: c, fs: f }) },
		{ name: 'spend-state', rel: ['git-common', 'kit-spend-state.json'], content: '{"run":"r1"}\n', read: (d, c, f) => readAgentsStream({ root: d, common: c, fs: f }) },
		{ name: 'lane-state', rel: ['git-common', 'kit-lane-state.json'], content: '{"epoch":1,"lanes":{}}\n', read: (d, c, f) => readBuildStream({ common: c, fs: f }) },
		{ name: 'approvals', rel: ['git-common', 'kit-sweep-approvals.jsonl'], content: '{"time":"2026-12-30T10:00:00Z","kind":"decision","decision":"approved"}\n', read: (d, c, f) => readSweepStream({ common: c, fs: f }) },
		{ name: 'merge-gate', rel: ['git-common', 'kit-merge-gate.log'], content: '2026-12-30T10:00:00Z DISARMED 1\n', read: (d, c, f) => readCiStream({ root: d, common: c, fs: f }) },
		{ name: 'fix-rounds', rel: ['git-common', 'kit-fix-rounds.jsonl'], content: '{"at":"2026-12-30T10:00:00Z","kind":"ciFix","runId":"r1"}\n', read: (d, c, f) => readCiStream({ root: d, common: c, fs: f }) },
		{ name: 'guard-open', rel: ['git-common', 'kit-guard-open.log'], content: '{"at":"2026-12-30T10:00:00Z","hook":"edit-fence"}\n', read: (d, c, f) => readDriftStream({ root: d, common: c, findings: [], asks: [], fs: f }) },
		{ name: 'findings-ledger', rel: ['docs', 'ledger', 'findings.jsonl'], content: '{"id":"F1","build":"v2.6.6","ts":"2026-12-30T10:00:00Z","evRef":"e1","stage":"sweep","severity":"high","verdict":"confirmed","rootId":"R1"}\n', read: (d, c, f) => readDriftStream({ root: d, common: c, asks: [], fs: f }) },
		{ name: 'asks-ledger', rel: ['docs', 'ledger', 'asks.jsonl'], content: '{"id":"A1","build":"v2.6.6","ts":"2026-12-30T10:00:00Z","evRef":"e1","kind":"repeat"}\n', read: (d, c, f) => readDriftStream({ root: d, common: c, findings: [], fs: f }) },
		{ name: 'runs-ledger', rel: ['docs', 'ledger', 'runs.jsonl'], content: '{"ver":"2.6.6","build":"v2.6.6","ts":"2026-12-30T10:00:00Z","evRef":"e1","cleanRun":true,"streak":1}\n', read: (d, c, f) => readScorecardStream({ root: d, fs: f }) },
	];

	for (const tc of cases) {
		const { dir, common } = mkTempFixture();
		try {
			const src = path.join(dir, 'outside-src.dat');
			const dst = path.join(dir, ...tc.rel);
			fs.writeFileSync(src, tc.content);
			// nlink = 2
			fs.linkSync(src, dst);
			const res2 = tc.read(dir, common, fs);
			assert.equal(res2.symlinkBlocked, true, `${tc.name} nlink=2 must set symlinkBlocked`);
			assert.equal(res2.readError, null, `${tc.name} nlink=2 must keep readError null`);

			// nlink = 3
			fs.linkSync(src, path.join(dir, 'outside-src-extra.dat'));
			const res3 = tc.read(dir, common, fs);
			assert.equal(res3.symlinkBlocked, true, `${tc.name} nlink=3 must set symlinkBlocked`);
			assert.equal(res3.readError, null, `${tc.name} nlink=3 must keep readError null`);

			// File symlink (or mocked lstatSync when unprivileged Windows returns EPERM/EACCES).
			fs.rmSync(dst, { force: true });
			let useMock = false;
			try {
				fs.symlinkSync(src, dst, 'file');
			} catch (err) {
				if (err && (err.code === 'EPERM' || err.code === 'EACCES')) {
					useMock = true;
					fs.writeFileSync(dst, tc.content);
				} else {
					throw err;
				}
			}
			const symlinkFs = useMock
				? new Proxy(fs, {
					get(target, prop) {
						if (prop === 'lstatSync') {
							return (p, ...rest) => {
								const st = target.lstatSync(p, ...rest);
								if (path.resolve(String(p)) === path.resolve(dst)) {
									return { ...st, isSymbolicLink: () => true, isFile: () => false, nlink: 1 };
								}
								return st;
							};
						}
						return target[prop];
					},
				})
				: fs;
			const resSym = tc.read(dir, common, symlinkFs);
			assert.equal(resSym.symlinkBlocked, true, `${tc.name} file symlink must set symlinkBlocked`);
			assert.equal(resSym.readError, null, `${tc.name} file symlink must keep readError null`);
		} finally {
			fs.rmSync(dir, { recursive: true, force: true });
		}
	}

	// docs/ledger directory junction rejection.
	const { dir, common } = mkTempFixture();
	try {
		const outsideLedgerDir = path.join(dir, 'outside-ledger-dir');
		fs.mkdirSync(outsideLedgerDir, { recursive: true });
		fs.writeFileSync(path.join(outsideLedgerDir, 'runs.jsonl'), '{"ver":"2.6.6","build":"v2.6.6","ts":"2026-12-30T10:00:00Z","evRef":"e1","cleanRun":true,"streak":1}\n');
		fs.rmSync(path.join(dir, 'docs', 'ledger'), { recursive: true, force: true });
		fs.symlinkSync(outsideLedgerDir, path.join(dir, 'docs', 'ledger'), process.platform === 'win32' ? 'junction' : 'dir');
		const scoreJunc = readScorecardStream({ root: dir });
		assert.equal(scoreJunc.symlinkBlocked, true);
		assert.equal(scoreJunc.readError, null);
		assert.equal(scoreJunc.totalRuns, null);
		const driftJunc = readDriftStream({ root: dir, common });
		assert.equal(driftJunc.symlinkBlocked, true);
		assert.equal(driftJunc.readError, null);
	} finally {
		fs.rmSync(dir, { recursive: true, force: true });
	}
});

// why: catches R17.F8 regressions in empty-fixture defaults/gaps and positive version override handling
test('R17.F8: empty fixture returns exact zero/null defaults and gaps, and positive version override works without VERSION file', () => {
	const { dir, common } = mkTempFixture();
	try {
		const snap = buildStreamReadersSnapshot({ root: dir, common });
		const { agents, build, sweep, ci, release, drift, scorecard } = snap.streams;

		assert.equal(agents.leadEditFence, 'shadow');
		assert.equal(agents.leadEditFenceSource, 'worktree');
		assert.equal(agents.leadViewOnly, false);
		assert.equal(agents.activeLeaseCount, 0);
		assert.deepEqual(agents.agents, []);
		assert.equal(agents.gaps.perAgentTelemetry, true);

		assert.equal(build.epoch, 0);
		assert.equal(build.activeLaneCount, 0);
		assert.deepEqual(build.lanes, []);
		assert.equal(build.laneFault, null);

		assert.equal(sweep.totalEntries, 0);
		assert.equal(sweep.latestDecision, null);
		assert.equal(sweep.latestOutcome, null);
		assert.equal(sweep.paused, false);
		assert.equal(sweep.pauseReason, null);
		assert.equal(sweep.gaps.pauseIntegrity, true);
		assert.equal(sweep.gaps.pausedUnknown, false);

		assert.equal(ci.mergeGate.totalRows, 0);
		assert.deepEqual(ci.mergeGate.armedPrs, []);
		assert.equal(ci.fixRounds.ciFixCount, 0);
		assert.equal(ci.fixRounds.fixRoundCount, 0);
		assert.equal(ci.cifix.version, null);
		assert.equal(ci.cifix.lineCount, 0);

		assert.equal(release.version, null);
		assert.equal(release.expectedRecordCount, 0);
		assert.equal(release.postmerge, null);
		assert.equal(release.recallStatus, null);
		assert.equal(release.gaps.postmerge, true);
		assert.equal(release.gaps.recallStatus, true);

		assert.equal(drift.planExpansions.count, 0);
		assert.equal(drift.stoppedAutomatically.totalRows, 0);
		assert.equal(drift.ledgerCounts.findings, 0);
		assert.equal(drift.ledgerCounts.asks, 0);
		assert.equal(drift.slippedThrough, null);
		assert.equal(drift.gaps.slippedThrough, true);

		assert.equal(scorecard.totalRuns, 0);
		assert.equal(scorecard.cleanRun, null);
		assert.equal(scorecard.streak, 0);
		assert.equal(scorecard.streakTarget, 10);
		assert.equal(scorecard.shadowTrial, null);
		assert.equal(scorecard.stageGrades, null);
		assert.equal(scorecard.gaps.shadowTrial, true);
		assert.equal(scorecard.gaps.stageGrades, true);
		assert.equal(scorecard.gaps.runsLedger, false);

		// Positive version override works without VERSION file on disk.
		fs.writeFileSync(path.join(dir, 'docs', 'builds', '2.6.6.json'), JSON.stringify({ version: '2.6.6' }) + '\n');
		fs.writeFileSync(path.join(dir, 'docs', 'builds', '2.6.6.cifix.jsonl'), JSON.stringify({ round: 1 }) + '\n');
		const ciVer = readCiStream({ root: dir, common, version: '2.6.6' });
		assert.equal(ciVer.cifix.version, '2.6.6');
		assert.equal(ciVer.cifix.lineCount, 1);
		const relVer = readReleaseStream({ root: dir, version: '2.6.6' });
		assert.equal(relVer.version, '2.6.6');
		assert.equal(relVer.artifacts.buildRecord, true);
	} finally {
		fs.rmSync(dir, { recursive: true, force: true });
	}
});
