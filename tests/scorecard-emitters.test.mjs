// Live Scorecard 4/12 Quadrant Emitters + absorbed V21-W12/13 & build-totals --write tests (V272-ROUTER-CRIT U9).
import { test } from './harness.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import kitTemp from '../project/.claude/kit-temp.cjs';
import * as el from '../user/kit-tools/event-log.mjs';
import * as bt from '../user/kit-tools/build-totals.mjs';
import * as sc from '../user/kit-tools/stage-scorecard.mjs';
import * as warm from '../user/kit-tools/warm.mjs';
import * as contracts from '../user/kit-tools/contracts.mjs';

kitTemp.sessionRoot();

const BUILD_TOTALS = path.resolve('user/kit-tools/build-totals.mjs');
const STAGE_SCORECARD = path.resolve('user/kit-tools/stage-scorecard.mjs');

const makeDir = (prefix) => fs.realpathSync.native(kitTemp.makeTemp(prefix));

function initTempGitRepo(prefix = 'u9-repo-') {
	const repo = makeDir(prefix);
	const git = (...args) => {
		const r = spawnSync('git', ['-C', repo, '-c', 'user.name=t', '-c', 'user.email=t@t', ...args], {
			encoding: 'utf8',
			windowsHide: true,
		});
		assert.equal(r.status, 0, `git ${args.join(' ')}: ${r.stderr}`);
		return r.stdout.trim();
	};
	git('init', '-q', '-b', 'feat/v272-u9');
	fs.writeFileSync(path.join(repo, 'VERSION'), '2.7.2\n');
	fs.writeFileSync(path.join(repo, 'README.md'), 'init\n');
	git('add', '.');
	git('commit', '-qm', 'chore: init repo');
	const common = git('rev-parse', '--path-format=absolute', '--git-common-dir');
	return { repo, common, git };
}

function writeClaudeTranscript(file) {
	const lines = [
		{ message: { role: 'user', content: 'First prompt' } },
		{
			message: {
				id: 'msg-1',
				role: 'assistant',
				usage: {
					input_tokens: 1000,
					cache_read_input_tokens: 0,
					cache_creation_input_tokens: 4000,
					output_tokens: 100,
				},
				content: [{ type: 'tool_use', id: 'tu-1', name: 'PowerShell', input: { command: 'echo ok' } }],
			},
		},
		{
			message: {
				role: 'user',
				content: [{ type: 'tool_result', tool_use_id: 'tu-1', content: 'x'.repeat(240) }],
			},
		},
		{ message: { role: 'user', content: 'Second prompt' } },
		{
			message: {
				id: 'msg-2',
				role: 'assistant',
				usage: {
					input_tokens: 500,
					cache_read_input_tokens: 4500,
					cache_creation_input_tokens: 1000,
					output_tokens: 100,
				},
				content: [{ type: 'text', text: 'done' }],
			},
		},
	];
	fs.writeFileSync(file, `${lines.map((l) => JSON.stringify(l)).join('\n')}\n`);
}

// why: guards rule:instruments-and-evals catches missing event-log.mjs live emitters for ctx-knee (.pct), subHitPct, subCwTok, tokTurn, callTurn, shChars, repPct
test('event-log emitters write contracts-valid ctx-knee and scorecard metric events', () => {
	const common = makeDir('u9-evlog-');

	assert.equal(typeof el.emitCtxKnee, 'function', 'event-log.mjs must export emitCtxKnee');
	assert.equal(typeof el.computeCacheMetrics, 'function', 'event-log.mjs must export computeCacheMetrics');
	assert.equal(typeof el.emitScorecardMetrics, 'function', 'event-log.mjs must export emitScorecardMetrics');

	const cache = el.computeCacheMetrics({
		input_tokens: 500,
		cache_read_input_tokens: 4500,
		cache_creation_input_tokens: 1000,
	});
	assert.equal(cache.subHitPct, 75);
	assert.equal(cache.subCwTok, 1000);

	const kneeRes = el.emitCtxKnee(common, {
		role: 'builder',
		tokens: 96000,
		limit: 110000,
		buildKey: 'feat-v272-u9',
		at: '2026-12-30T10:05:00.000Z',
	});
	assert.equal(kneeRes.ok, true);
	assert.equal(kneeRes.row.kind, 'ctx-knee');
	assert.equal(kneeRes.row.pct, 87);
	assert.equal(contracts.validateEvent(kneeRes.row).ok, true);

	const metRes = el.emitScorecardMetrics(common, {
		kind: 'handback',
		role: 'builder',
		unit: 'U9',
		buildKey: 'feat-v272-u9',
		subHitPct: 88.5,
		subCwTok: 1200,
		tokTurn: 500,
		callTurn: 1.5,
		shChars: 240,
		repPct: 12.5,
		at: '2026-12-30T10:10:00.000Z',
	});
	assert.equal(metRes.ok, true);
	assert.equal(contracts.validateEvent(metRes.row).ok, true);
	assert.equal(metRes.row.subHitPct, 88.5);
	assert.equal(metRes.row.subCwTok, 1200);
	assert.equal(metRes.row.tokTurn, 500);
	assert.equal(metRes.row.callTurn, 1.5);
	assert.equal(metRes.row.shChars, 240);
	assert.equal(metRes.row.repPct, 12.5);

	const emptyRes = el.emitScorecardMetrics(common, { role: 'builder' });
	assert.equal(emptyRes.ok, false);
	assert.equal(emptyRes.skipped, true);

	const rows = fs.readFileSync(path.join(common, 'kit-events.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
	assert.equal(rows.length, 2);
});

// why: guards rule:instruments-and-evals catches warm.mjs missing summarizeCacheMetrics and emitTurnAndCacheMetrics for tokTurn/callTurn/shChars/subHitPct/subCwTok/ctx-knee
test('warm.mjs summarizes cache metrics and emits turn, cache, and ctx-knee events from a transcript', () => {
	const common = makeDir('u9-warm-');
	const txFile = path.join(common, 'tx.jsonl');
	writeClaudeTranscript(txFile);

	assert.equal(typeof warm.summarizeCacheMetrics, 'function', 'warm.mjs must export summarizeCacheMetrics');
	assert.equal(typeof warm.emitTurnAndCacheMetrics, 'function', 'warm.mjs must export emitTurnAndCacheMetrics');

	const cache = warm.summarizeCacheMetrics(txFile);
	assert.equal(cache.subCwTok, 5000);
	assert.equal(cache.cacheReadTokens, 4500);
	assert.equal(cache.inputTokens, 1500);
	assert.equal(cache.subHitPct, 40.9);
	assert.equal(cache.calls, 2);

	const emitted = warm.emitTurnAndCacheMetrics(common, txFile, {
		role: 'builder',
		unit: 'U9',
		buildKey: 'feat-v272-u9',
		limit: 6500,
		at: '2026-12-30T10:15:00.000Z',
	});
	assert.equal(emitted.ok, true);
	assert.equal(emitted.event.ok, true);
	assert.equal(emitted.event.row.tokTurn, 500);
	assert.equal(emitted.event.row.callTurn, 1);
	assert.equal(emitted.event.row.shChars, 240);
	assert.equal(emitted.event.row.subHitPct, 40.9);
	assert.equal(emitted.event.row.subCwTok, 5000);
	assert.ok(emitted.knee && emitted.knee.ok === true, 'must emit ctx-knee when tokens >= 85% of limit');
	assert.equal(emitted.knee.row.pct, 93);
});

// why: guards rule:instruments-and-evals catches build-totals.mjs missing repPct derivation, missing --write persistence, and stage-scorecard closeout wiring
test('build-totals.mjs aggregates all emitted scorecard metrics, derives repPct from repUsd/cost, and writes runs.jsonl via stage-scorecard --write-totals', () => {
	assert.equal(typeof warm.emitTurnAndCacheMetrics, 'function', 'warm.mjs must export emitTurnAndCacheMetrics');
	assert.equal(typeof el.emitScorecardMetrics, 'function', 'event-log.mjs must export emitScorecardMetrics');
	const { repo, common } = initTempGitRepo('u9-totals-');
	const txFile = path.join(repo, 'tx.jsonl');
	writeClaudeTranscript(txFile);

	// Emit build-stage lifecycle + live warm metrics + rework spend (no explicit repPct to test derivation)
	el.appendEvent(common, { kind: 'build-stage', buildKey: 'feat-v272-u9', stage: 'S0', src: 'wave0', detail: 'loop start', at: '2026-12-30T09:00:00.000Z' });
	el.appendEvent(common, { kind: 'build-stage', buildKey: 'feat-v272-u9', stage: 'build', src: 'lead', detail: 'loop done', at: '2026-12-30T10:20:00.000Z' });
	el.appendEvent(common, { kind: 'build-stage', buildKey: 'feat-v272-u9', stage: 'sweep', src: 'sweep', detail: 'pass', at: '2026-12-30T10:25:00.000Z' });
	el.appendEvent(common, { kind: 'build-stage', buildKey: 'feat-v272-u9', stage: 'sweep-outcome', src: 'sweep', detail: 'pass', at: '2026-12-30T10:30:00.000Z' });
	el.appendEvent(common, { kind: 'build-stage', buildKey: 'feat-v272-u9', stage: 'ci', src: 'lead', detail: 'loop done', at: '2026-12-30T10:35:00.000Z' });
	el.appendEvent(common, { kind: 'build-stage', schemaVersion: 1, stream: 'scorecard', buildKey: 'v2.7.2', stage: 'release', src: 'closeout-cue', detail: 'release tag v2.7.2', at: '2026-12-30T10:40:00.000Z' });

	warm.emitTurnAndCacheMetrics(common, txFile, {
		role: 'builder',
		unit: 'U9',
		buildKey: 'feat-v272-u9',
		limit: 6500,
		at: '2026-12-30T10:15:00.000Z',
	});
	el.emitScorecardMetrics(common, {
		kind: 'round',
		role: 'builder',
		unit: 'U9',
		buildKey: 'feat-v272-u9',
		apiUsd: 10,
		repN: 1,
		repUsd: 2.5,
		at: '2026-12-30T10:16:00.000Z',
	});

	// 1. Direct computeTotals check
	const evRows = fs.readFileSync(path.join(common, 'kit-events.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
	const computed = bt.computeTotals({
		events: evRows,
		build: 'v272-u9',
		ver: '2.7.2',
		evRef: 'EVT-U9',
		ts: '2026-12-30T10:40:00.000Z',
		buildKey: 'feat-v272-u9',
	});
	assert.equal(computed.kneeMaxPct, 93);
	assert.equal(computed.subHitPct, 41);
	assert.equal(computed.subCwTok, 5000);
	assert.equal(computed.tokTurn, 500);
	assert.equal(computed.callTurn, 1);
	assert.equal(computed.shChars, 240);
	assert.equal(computed.repPct, 25);

	// 2. readStageScorecard exposes live metrics summary
	const snap = sc.readStageScorecard(common, { releaseBoundaries: false });
	assert.ok(snap.scorecardTab.metrics, 'scorecardTab.metrics must be populated from live event rows');
	assert.equal(snap.scorecardTab.metrics.kneeMaxPct, 93);
	assert.equal(snap.scorecardTab.metrics.subHitPct, 40.9);
	assert.equal(snap.scorecardTab.metrics.subCwTok, 5000);
	assert.equal(snap.scorecardTab.metrics.tokTurn, 500);
	assert.equal(snap.scorecardTab.metrics.callTurn, 1);
	assert.equal(snap.scorecardTab.metrics.shChars, 240);
	assert.equal(snap.scorecardTab.metrics.repPct, 25);

	// 3. stage-scorecard sync --write-totals persists docs/ledger/runs.jsonl cleanly
	const syncRes = spawnSync(
		process.execPath,
		[STAGE_SCORECARD, 'sync', common, '--repo-root', repo, '--build-key', 'feat-v272-u9', '--write-totals'],
		{ encoding: 'utf8', windowsHide: true },
	);
	assert.equal(syncRes.status, 0, syncRes.stdout + syncRes.stderr);
	const syncDoc = JSON.parse(syncRes.stdout);
	assert.equal(syncDoc.ok, true);
	assert.ok(syncDoc.totals && syncDoc.totals.ok === true, 'sync --write-totals must return totals result');

	const runsFile = path.join(repo, 'docs', 'ledger', 'runs.jsonl');
	assert.ok(fs.existsSync(runsFile), 'docs/ledger/runs.jsonl must be written by --write-totals');
	const runRow = JSON.parse(fs.readFileSync(runsFile, 'utf8').trim());
	assert.equal(runRow.kneeMaxPct, 93);
	assert.equal(runRow.subHitPct, 41);
	assert.equal(runRow.subCwTok, 5000);
	assert.equal(runRow.tokTurn, 500);
	assert.equal(runRow.callTurn, 1);
	assert.equal(runRow.shChars, 240);
	assert.equal(runRow.repPct, 25);

	// 4. build-totals.mjs --write CLI remains idempotent on duplicate run
	const btRes = spawnSync(
		process.execPath,
		[BUILD_TOTALS, '--write', '--root', repo, '--events', path.join(common, 'kit-events.jsonl'), '--build-key', 'feat-v272-u9', '--ver', '2.7.2', '--json'],
		{ encoding: 'utf8', windowsHide: true },
	);
	assert.equal(btRes.status, 0, btRes.stdout + btRes.stderr);
	assert.equal(JSON.parse(btRes.stdout).duplicate, true);
});
