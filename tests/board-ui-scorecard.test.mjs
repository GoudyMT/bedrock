import { test } from './harness.mjs';
import assert from 'node:assert/strict';
import {
	rollbackLatchPath,
	renderScorecardTab,
} from '../user/kit-tools/board-ui-scorecard.mjs';

function makeColdSnapshot() {
	return {
		branch: 'feat/v270-scorecard',
		pr: { number: 125, title: 'Live Board (v2.7.0)' },
		streams: {
			scorecard: {
				totalRuns: 0,
				cleanRun: null,
				streak: null,
				streakTarget: 10,
				recentBuilds: [],
				shadowTrial: null,
				stageGrades: null,
				latestRun: null,
			},
		},
	};
}

function makeLiveSnapshot() {
	return {
		branch: 'feat/v270-scorecard',
		pr: { number: 125, title: 'Live Board (v2.7.0)' },
		streams: {
			scorecard: {
				totalRuns: 3,
				cleanRun: true,
				streak: 7,
				streakTarget: 10,
				latestRun: {
					repPct: 3.8,
					contractFaults: 0,
					airbags: 1,
					hookP50: 4,
					hookP95: 18,
					kneeMaxPct: 74,
					handoffs: 11,
					apiUsd: 3.4,
					subEqUsd: 5.0,
					subHitPct: 91,
					tokTurn: 17800,
					exp: 0,
					asks: 3,
					add: 1280,
					del: 290,
				},
				shadowTrial: {
					active: true,
					runs: 8,
					passedRuns: 8,
					consecutiveClean: 8,
					minRuns: 10,
					eligible: false,
					verdict: 'DENY',
				},
				recentBuilds: [
					{ build: 'v2.6.6', cleanRun: true, streak: 7, apiUsd: 3.4, subEqUsd: 5.0, subHitPct: 91, repPct: 3.8, exp: 0 },
					{ build: 'v2.6.4', cleanRun: true, streak: 6, apiUsd: 4.1, subEqUsd: 5.0, subHitPct: 88, repPct: 4.9, exp: 0 },
					{ build: 'v2.6.2', cleanRun: false, streak: 0, apiUsd: 4.85, subEqUsd: 5.0, subHitPct: 85, repPct: 5.6, exp: 1 },
				],
				stageGrades: {
					buildKey: 'feat/v270-scorecard',
					complete: true,
					scorecardTab: {
						buildKey: 'feat/v270-scorecard',
						complete: true,
						overallGrade: 'A',
						overallScore: 95,
						stages: [
							{ stage: 'build', status: 'complete', grade: 'A+', score: 98, durMin: 142, pushes: 1 },
							{ stage: 'sweep', status: 'complete', grade: 'A+', score: 100, durMin: 28, pushes: 0 },
							{ stage: 'ci', status: 'complete', grade: 'B+', score: 88, durMin: 22, pushes: 2 },
							{ stage: 'release', status: 'complete', grade: 'A-', score: 92, durMin: 16, pushes: 1 },
						],
						split: {
							target: '80/20',
							buildPct: 83,
							wrapUpPct: 17,
							complete: true,
							met: true,
							deltaPp: 3,
						},
					},
				},
			},
		},
	};
}

// why: guards the owner's locked v2.7.0 contract: v2.7.0 dashboard contract
test('board-ui-scorecard exports rollbackLatchPath=null and renderScorecardTab function', () => {
	assert.equal(rollbackLatchPath, null);
	assert.equal(typeof renderScorecardTab, 'function');
});

// why: guards the owner's locked v2.7.0 contract: v2.7.0 dashboard contract
test('cold-start state renders honest Not measured values, No active trials, and zero fake stage grades', () => {
	const html = renderScorecardTab(makeColdSnapshot());
	assert.equal(/[^\x00-\x7F]/.test(html), false, 'HTML must be pure ASCII');
	assert.equal(/https?:\/\//i.test(html), false, 'HTML must have zero external URLs');
	assert.equal(/<form\b|\bPOST\b/i.test(html), false, 'HTML must have zero forms or POST');

	// PR header parity
	assert.equal(html.includes('PR #125'), true);
	assert.equal(html.includes('Live Board (v2.7.0)'), true);

	// 3 compact top cards
	assert.equal(html.includes('Clean run'), true);
	assert.equal(html.includes('Clean-run streak'), true);
	assert.equal(html.includes('New safety-check trial'), true);
	assert.equal(html.includes('No active trials'), true);

	// All 4 pillar titles and 12 metric labels present
	for (const label of [
		'Quality &amp; safety',
		'Rework',
		'Contract faults',
		'Unplanned stops',
		'Speed &amp; flow',
		'Hook speed',
		'Peak context',
		'Handoffs',
		'Cost &amp; efficiency',
		'Total spend',
		'Cache hit',
		'Tokens per turn',
		'Plan discipline',
		'Files added mid-build',
		'Safety check-ins',
		'Lines changed',
	]) {
		assert.equal(html.includes(label), true, `missing label: ${label}`);
	}

	// Zero fake grades when stageGrades === null
	assert.equal(html.includes('Waiting for stage grades'), true);
	assert.equal(html.includes('Not measured'), true);
	assert.equal(/>\s*(?:A\+|A-|A|B\+|B-|B|C\+|C-|C)\s*</.test(html), false, 'must not render fake letter grades');
});

// why: guards the owner's locked v2.7.0 contract: v2.7.0 dashboard contract
test('failed clean run renders 0 of 2 and live shadow trial renders plain English copy', () => {
	const snap = makeColdSnapshot();
	snap.streams.scorecard.cleanRun = false;
	snap.streams.scorecard.streak = 0;
	snap.streams.scorecard.streakTarget = 10;
	snap.streams.scorecard.shadowTrial = {
		active: true,
		runs: 4,
		passedRuns: 4,
		consecutiveClean: 4,
		minRuns: 10,
		eligible: false,
	};
	const html = renderScorecardTab(snap);
	assert.equal(html.includes('0 of 2'), true);
	assert.equal(html.includes('0 of 10 builds'), true);
	assert.equal(html.includes('Watching quietly before turning on'), true);
	assert.equal(html.includes('4 of 10'), true);
});

// why: guards the owner's locked v2.7.0 contract: v2.7.0 dashboard contract
test('live snapshot renders 3 top cards, all 4 pillars, KPI equations disclosure, recent builds trend, and section report card', () => {
	const html = renderScorecardTab(makeLiveSnapshot());
	assert.equal(/[^\x00-\x7F]/.test(html), false, 'HTML must be pure ASCII');
	assert.equal(/https?:\/\//i.test(html), false, 'HTML must have zero external URLs');
	assert.equal(/<form\b|\bPOST\b/i.test(html), false, 'HTML must have zero forms or POST');

	// Top cards
	assert.equal(html.includes('2 of 2 passed'), true);
	assert.equal(html.includes('7 of 10 builds'), true);
	assert.equal(html.includes('Watching quietly before turning on'), true);
	assert.equal(html.includes('8 of 10'), true);

	// Pillar live values
	assert.equal(html.includes('3.8%'), true);
	assert.equal(html.includes('4ms typical / 18ms p95'), true);
	assert.equal(html.includes('74%'), true);
	assert.equal(html.includes('11'), true);
	assert.equal(html.includes('$8.40'), true);
	assert.equal(html.includes('91%'), true);
	assert.equal(html.includes('17.8K'), true);
	assert.equal(html.includes('+1,280 / -290'), true);

	// KPI equations disclosure panel (<details>)
	assert.equal(html.includes('<details'), true);
	assert.equal(html.includes('KPI equations'), true);
	for (const kpi of ['Accuracy', 'Time', 'Cost', 'Drift']) {
		assert.equal(html.includes(kpi), true, `missing KPI equation: ${kpi}`);
	}

	// Recent builds trend
	assert.equal(html.includes('Recent builds trend'), true);
	assert.equal(html.includes('v2.6.6'), true);
	assert.equal(html.includes('v2.6.4'), true);
	assert.equal(html.includes('v2.6.2'), true);

	// #228 Pt2 Section report card
	assert.equal(html.includes('Section report card'), true);
	assert.equal(html.includes('Build'), true);
	assert.equal(html.includes('Sweep'), true);
	assert.equal(html.includes('CI &amp; Pushes'), true);
	assert.equal(html.includes('Release'), true);
	assert.equal(html.includes('A+'), true);
	assert.equal(html.includes('B+'), true);
	assert.equal(html.includes('A-'), true);
	assert.equal(html.includes('142m'), true);
	assert.equal(html.includes('28m'), true);
	assert.equal(html.includes('22m'), true);
	assert.equal(html.includes('16m'), true);
	assert.equal(html.includes('83%'), true);
	assert.equal(html.includes('17%'), true);
	assert.equal(html.includes('80/20'), true);
});

// why: guards the owner's locked v2.7.0 contract: v2.7.0 dashboard contract
test('escapes XSS across PR header, recent builds, and stage grades', () => {
	const snap = makeLiveSnapshot();
	snap.pr.title = '<script>alert("pr")</script>';
	snap.streams.scorecard.recentBuilds[0].build = '<img src=x onerror="bad()">';
	snap.streams.scorecard.stageGrades.scorecardTab.stages[0].grade = '<b>A+</b>';
	snap.streams.scorecard.stageGrades.scorecardTab.split.target = '80/20" onmouseover="x';
	const html = renderScorecardTab(snap);
	assert.equal(html.includes('<script>'), false);
	assert.equal(html.includes('<img'), false);
	assert.equal(html.includes('<b>A+</b>'), false);
	assert.equal(html.includes('&lt;script&gt;'), true);
	assert.equal(html.includes('&lt;img'), true);
	assert.equal(html.includes('&lt;b&gt;A+&lt;/b&gt;'), true);
	assert.equal(html.includes('onmouseover="x'), false);
});

// why: guards the owner's locked v2.7.0 contract: v2.7.0 dashboard contract
test('handles missing/null snapshot safely without throwing', () => {
	const html = renderScorecardTab(null);
	assert.equal(typeof html, 'string');
	assert.equal(html.includes('Clean run'), true);
	assert.equal(html.includes('No active trials'), true);
	assert.equal(html.includes('Waiting for stage grades'), true);
	assert.equal(/[^\x00-\x7F]/.test(html), false);
});
