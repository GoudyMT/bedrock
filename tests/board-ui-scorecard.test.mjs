import { test } from './harness.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {
	rollbackLatchPath,
	renderScorecardTab,
} from '../user/kit-tools/board-ui-scorecard.mjs';
import { SLATE_TONAL_CSS } from '../user/kit-tools/board-ui-shell.mjs';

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

// why: guards the owner's locked v2.7.1 contract: V271 U6 T6-1: flex space-between layout on .pillar-h matching v270-tab6-scorecard.html
test('T6-1: renders flex space-between layout on all 4 .pillar-h headers', () => {
	const html = renderScorecardTab(makeLiveSnapshot());
	const matches = html.match(/<div class="pillar-h"[^>]*>/g) || [];
	assert.equal(matches.length, 4, 'expected 4 .pillar-h headers');
	for (const tag of matches) {
		assert.equal(
			/display\s*:\s*flex/.test(tag) && /justify-content\s*:\s*space-between/.test(tag),
			true,
			`pillar-h must declare flex space-between layout: ${tag}`,
		);
	}
});

// why: guards the owner's locked v2.7.1 contract: V271 U6 T6-2: Recent builds trend fits cleanly inside fixed-height 712x662 panel without flex squish/clipping
test('T6-2: recent builds trend and sibling cards prevent flex shrinkage and avoid nested scroll clipping', () => {
	const html = renderScorecardTab(makeLiveSnapshot());
	assert.equal(
		/<details[^>]*class="foot-bar"[^>]*data-recent-builds="live"[^>]*flex-shrink\s*:\s*0/.test(html) ||
		/<details[^>]*data-recent-builds="live"[^>]*flex-shrink\s*:\s*0/.test(html),
		true,
		'Recent builds trend <details> must set flex-shrink:0 so it is never squished or clipped',
	);
	assert.equal(
		/<div class="scroll-wrap">[\s\S]*<div class="scroll-y">/.test(html),
		false,
		'must not double-nest overflow-y scroll containers (.scroll-wrap > .scroll-y)',
	);
});

// why: guards the owner's locked v2.7.1 contract: V271 U6 T6-3: stage cards read elapsedMin, durationMin, and durMin; Clean Run popover uses <details><summary> with 0px layout shift
test('T6-3: stage cards read elapsedMin, durationMin, and durMin fields', () => {
	const snap = makeLiveSnapshot();
	snap.streams.scorecard.stageGrades.scorecardTab.stages = [
		{ stage: 'build', status: 'complete', grade: 'A+', score: 98, elapsedMin: 141, pushes: 1 },
		{ stage: 'sweep', status: 'complete', grade: 'A+', score: 100, durationMin: 27, pushes: 0 },
		{ stage: 'ci', status: 'complete', grade: 'B+', score: 88, durMin: 22, pushes: 2 },
		{ stage: 'release', status: 'complete', grade: 'A-', score: 92, elapsedMin: 15, durationMin: 99, pushes: 1 },
	];
	const html = renderScorecardTab(snap);
	assert.equal(html.includes('141m, 1 push'), true, 'should read elapsedMin');
	assert.equal(html.includes('27m, 0 pushes'), true, 'should read durationMin');
	assert.equal(html.includes('22m, 2 pushes'), true, 'should read durMin');
	assert.equal(html.includes('15m, 1 push'), true, 'should prefer elapsedMin when present');
});

// why: guards the owner's locked v2.7.1 contract: V271 U6 T6-3: Clean Run popover uses <details><summary> matching wireframe-lock assertDomDelta with 0px layout shift
test('T6-3: Clean Run popover uses <details><summary> with absolute-positioned .mg-panel (0px layout shift)', () => {
	const html = renderScorecardTab(makeLiveSnapshot());
	const cleanDetailsMatch = html.match(/<details\b[^>]*data-clean-run-details="true"[^>]*>[\s\S]*?<\/details>/);
	assert.ok(cleanDetailsMatch, 'Clean Run card must be a <details data-clean-run-details="true"> element');
	const block = cleanDetailsMatch[0];
	assert.equal(block.includes('<summary'), true, 'Clean Run <details> must contain <summary>');
	assert.equal(block.includes('Clean run'), true);
	assert.equal(block.includes('2 of 2 passed'), true);
	assert.equal(html.includes('class="col-box tab-scorecard"'), true, 'Scorecard root must include tab-scorecard class for :has() inline panel toggle');
	assert.equal(html.includes('class="mg-panel" data-clean-popover="true" data-panel="clean-run"'), true, 'Clean Run inline .mg-panel must render outside .top-strip for 0px shift without covering active sections');
	assert.equal(html.includes('Build step completed'), true);
	assert.equal(html.includes('0 files added mid-build'), true);
	assert.equal(html.includes('&#10003;'), true, 'checkmarks must use pure ASCII HTML entity &#10003;');
});

// why: guards the owner's locked v2.7.1 contract: V271 U6 hard invariants: pure ASCII source, zero undefined CSS classes, zero 999px radius, zero innerHTML
test('V271 invariants: source is pure ASCII, zero undefined CSS classes, zero 999px radius, zero innerHTML', () => {
	const src = fs.readFileSync(new URL('../user/kit-tools/board-ui-scorecard.mjs', import.meta.url), 'utf8');
	assert.equal(/[^\x00-\x7F]/.test(src), false, 'board-ui-scorecard.mjs source must be pure ASCII');
	assert.equal(/\binnerHTML\b/.test(src), false, 'must not use innerHTML');
	assert.equal(/border-radius\s*:\s*999px/i.test(src), false, 'must not use border-radius: 999px');
	assert.equal(src.includes('stat-summary'), true, 'v2.7.1 scorecard must render stat-summary details');
	assert.equal(/https?:\/\//i.test(src), false, 'must not contain external URLs');

	const definedClasses = new Set();
	for (const m of SLATE_TONAL_CSS.matchAll(/\.([A-Za-z_-][A-Za-z0-9_-]*)/g)) {
		definedClasses.add(m[1]);
	}
	for (const html of [renderScorecardTab(makeColdSnapshot()), renderScorecardTab(makeLiveSnapshot())]) {
		assert.equal(/[^\x00-\x7F]/.test(html), false, 'rendered HTML must be pure ASCII');
		for (const m of html.matchAll(/class="([^"]+)"/g)) {
			for (const cls of m[1].split(/\s+/).filter(Boolean)) {
				assert.equal(definedClasses.has(cls), true, `undefined CSS class used in scorecard: .${cls}`);
			}
		}
	}
});
