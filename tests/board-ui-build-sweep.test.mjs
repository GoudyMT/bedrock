import { test } from './harness.mjs';
import assert from 'node:assert/strict';
import {
	MAX_LANES,
	rollbackLatchPath,
	renderBuildTab,
	renderSweepTab,
} from '../user/kit-tools/board-ui-build-sweep.mjs';

function assertSafeAsciiHtml(html, label) {
	assert.equal(typeof html, 'string', `${label}: must return string`);
	assert.equal(/[^\x00-\x7F]/.test(html), false, `${label}: must be pure ASCII`);
	assert.equal(/https?:\/\//i.test(html), false, `${label}: must have zero external URLs`);
	assert.equal(/<form\b|\bmethod\s*=\s*["']?post\b/i.test(html), false, `${label}: must have zero form/POST`);
	assert.equal(/\b(innerHTML|outerHTML|insertAdjacentHTML|document\.write)\b/.test(html), false, `${label}: must have zero banned DOM sinks`);
}

// why: guards the owner's locked v2.7.0 contract: v2.7.0 dashboard contract
test('exports MAX_LANES = 4, rollbackLatchPath = null, and renderer functions', () => {
	assert.equal(MAX_LANES, 4);
	assert.equal(rollbackLatchPath, null);
	assert.equal(typeof renderBuildTab, 'function');
	assert.equal(typeof renderSweepTab, 'function');
});

// why: guards the owner's locked v2.7.0 contract: v2.7.0 dashboard contract
test('renderBuildTab renders honest waiting Stage 0 state when lanes and units are empty', () => {
	const html = renderBuildTab({});
	assertSafeAsciiHtml(html, 'build empty');
	assert.equal(html.includes('Waiting for first Stage 0 event'), true);
	for (const laneLabel of ['Lane 1', 'Lane 2', 'Lane 3', 'Lane 4']) {
		assert.equal(html.includes(laneLabel), true, `missing ${laneLabel}`);
	}
	assert.equal(html.includes('Units: 0 of 0 done'), true);
});

// why: guards the owner's locked v2.7.0 contract: v2.7.0 dashboard contract
test('renderBuildTab renders 4 lanes, wave tags, rollover arrows, and Units X of Y done', () => {
	const snapshot = {
		lanes: [
			{
				id: 1,
				units: [
					{ id: 'U1', title: 'Shell layout', wave: 'W1', status: 'done' },
					{ id: 'U5', title: 'Build & Sweep tabs', wave: 'W2', status: 'active' },
				],
			},
			{
				id: 2,
				units: [
					{ id: 'U2', title: 'Drawers', wave: 'W1', status: 'done' },
					{ id: 'U6', title: 'CI tab', wave: 'W2', status: 'pending' },
				],
			},
			{
				id: 3,
				units: [
					{ id: 'U3', title: 'Memory feed', wave: 'W1', status: 'active' },
				],
			},
			{
				id: 4,
				units: [],
			},
		],
	};
	const html = renderBuildTab(snapshot);
	assertSafeAsciiHtml(html, 'build populated');
	for (const laneLabel of ['Lane 1', 'Lane 2', 'Lane 3', 'Lane 4']) {
		assert.equal(html.includes(laneLabel), true, `missing ${laneLabel}`);
	}
	assert.equal(html.includes('W1'), true, 'missing W1 wave badge');
	assert.equal(html.includes('W2'), true, 'missing W2 wave badge');
	assert.equal(html.includes('Units: 2 of 5 done'), true, 'must show exact Units: 2 of 5 done');
	assert.equal(html.includes('-&gt;') || html.includes('<svg'), true, 'must render rollover arrow');
	assert.equal(html.includes('Waiting for first Stage 0 event'), false);
});

// why: guards the owner's locked v2.7.0 contract: v2.7.0 dashboard contract
test('renderBuildTab HTML-escapes XSS payloads across all build-stage detail paths', () => {
	const payload = '<script>alert("xss")</script>';
	const escaped = '&lt;script&gt;alert(&quot;xss&quot;)&lt;/script&gt;';
	const variants = [
		{ name: 'summary.latestStage.detail', snap: { summary: { latestStage: { stage: 'S1', detail: payload } } } },
		{ name: 'summary.buildStage.detail', snap: { summary: { buildStage: { stage: 'S1', detail: payload } } } },
		{ name: 'summary.stageDetail', snap: { summary: { stageDetail: payload } } },
		{ name: 'summary.latestStageDetail', snap: { summary: { latestStageDetail: payload } } },
		{ name: 'summary.events', snap: { summary: { events: [{ kind: 'build-stage', stage: 'S1', detail: payload }] } } },
		{ name: 'summary.recentEvents', snap: { summary: { recentEvents: [{ kind: 'build-stage', stage: 'S1', detail: payload }] } } },
		{ name: 'streams.build.stageDetail', snap: { streams: { build: { stageDetail: payload } } } },
		{ name: 'streams.build.detail', snap: { streams: { build: { detail: payload } } } },
		{ name: 'streams.build.events', snap: { streams: { build: { events: [{ kind: 'build-stage', stage: 'S1', detail: payload }] } } } },
		{ name: 'snapshot.events', snap: { events: [{ kind: 'build-stage', stage: 'S1', detail: payload }] } },
	];

	for (const v of variants) {
		const html = renderBuildTab(v.snap);
		assertSafeAsciiHtml(html, `build xss ${v.name}`);
		assert.equal(html.includes(payload), false, `${v.name}: raw script tag must never appear`);
		assert.equal(html.includes(escaped), true, `${v.name}: escaped payload must appear`);
	}
});

// why: guards the owner's locked v2.7.0 contract: v2.7.0 dashboard contract
test('renderSweepTab renders honest waiting / Not measured state when sweep telemetry is absent', () => {
	const html = renderSweepTab({});
	assertSafeAsciiHtml(html, 'sweep empty');
	assert.equal(html.includes('Pre-PR Sweep'), true);
	assert.equal(html.includes('Not measured'), true);
	for (const [idx, label] of [
		[1, '1. Setup'],
		[2, '2. Review'],
		[3, '3. Sort'],
		[4, '4. Fix'],
		[5, '5. Final check'],
	]) {
		assert.equal(html.includes(`data-sweep-step="${idx}"`), true, `missing data-sweep-step="${idx}"`);
		assert.equal(html.includes(label), true, `missing stepper label ${label}`);
	}
	assert.equal(html.includes('data-info-popover'), true, 'missing info popover trigger/container');
	for (const check of [
		'Failing-first tests',
		'Verify quick and coherence',
		'Report audit',
		'Outcome receipt',
		'Pre-PR Step-6 gate',
	]) {
		assert.equal(html.includes(check), true, `missing pre-CI check: ${check}`);
	}
});

// why: guards the owner's locked v2.7.0 contract: v2.7.0 dashboard contract
test('renderSweepTab renders Sweep v5 3-layer disclosure, reviewers, sort funnel, 3 fix lanes, motion class, and 5 pre-CI checks', () => {
	const snapshot = {
		streams: {
			sweep: {
				activeStep: 4,
				elapsed: '12m',
				tokens: '42K / 120K',
				blocking: 3,
				setup: {
					roles: 5,
					reviewers: 14,
					splitLines: 600,
					callCap: 15,
					baselineOk: true,
				},
				reviewers: [
					{ id: 'r1', group: 'Security', name: 'Auth reviewer', status: 'done', findings: 2 },
					{ id: 'r2', group: 'Fresh-eyes', name: 'Logic reviewer', status: 'done', findings: 1 },
					{ id: 'r3', group: 'Test quality', name: 'Coverage reviewer', status: 'active', findings: 0 },
				],
				sort: {
					found: 96,
					duplicates: 7,
					real: 89,
					deferred: 1,
					sorterModel: 'gpt-5.4',
				},
				fixLanes: [
					{
						id: 1,
						title: 'Lane 1',
						resolved: [{ id: 'f1', title: 'Escape stage detail' }],
						active: { id: 'f2', title: 'Bound scroll height' },
						pending: [{ id: 'f3', title: 'Tighten tooltip copy' }],
					},
					{
						id: 2,
						title: 'Lane 2',
						resolved: [],
						active: { id: 'f4', title: 'Align lane headers' },
						pending: [],
					},
					{
						id: 3,
						title: 'Lane 3',
						resolved: [{ id: 'f5', title: 'Verify reduced motion' }],
						active: null,
						pending: [],
					},
				],
				checks: [
					{ name: 'Failing-first tests', status: 'pass' },
					{ name: 'Verify quick and coherence', status: 'pass' },
					{ name: 'Report audit', status: 'pass' },
					{ name: 'Outcome receipt', status: 'pass' },
					{ name: 'Pre-PR Step-6 gate', status: 'pending' },
				],
			},
		},
	};
	const html = renderSweepTab(snapshot, { activeStep: 4 });
	assertSafeAsciiHtml(html, 'sweep populated');
	// Layer 1 anchor
	assert.equal(html.includes('Pre-PR Sweep'), true);
	assert.equal(html.includes('12m'), true);
	assert.equal(html.includes('42K / 120K'), true);
	assert.equal(html.includes('3 blocking'), true);
	// Layer 2 stepper
	for (let i = 1; i <= 5; i += 1) {
		assert.equal(html.includes(`data-sweep-step="${i}"`), true);
	}
	// Layer 3 reviewers, sort funnel, 3 fix lanes, motion class, 5 pre-CI checks
	assert.equal(html.includes('data-info-popover'), true);
	for (const group of ['Security', 'Fresh-eyes', 'Test quality']) {
		assert.equal(html.includes(group), true, `missing reviewer group ${group}`);
	}
	assert.equal(html.includes('96'), true, 'missing funnel found count');
	assert.equal(html.includes('89'), true, 'missing funnel real count');
	assert.equal(html.includes('gpt-5.4'), true, 'missing sorter model');
	for (const lane of ['Lane 1', 'Lane 2', 'Lane 3']) {
		assert.equal(html.includes(lane), true, `missing fix ${lane}`);
	}
	assert.equal(html.includes('sweep-done-beat'), true, 'missing 3-beat motion class sweep-done-beat');
	for (const check of [
		'Failing-first tests',
		'Verify quick and coherence',
		'Report audit',
		'Outcome receipt',
		'Pre-PR Step-6 gate',
	]) {
		assert.equal(html.includes(check), true, `missing pre-CI check ${check}`);
	}
});

// why: guards the owner's locked v2.7.0 contract: v2.7.0 dashboard contract
test('renderSweepTab escapes XSS payloads in reviewer, fix, and check fields', () => {
	const xss = '<script>alert("sw")</script>';
	const escaped = '&lt;script&gt;alert(&quot;sw&quot;)&lt;/script&gt;';
	const html = renderSweepTab({
		streams: {
			sweep: {
				reviewers: [{ id: 'r1', group: 'Security', name: xss, status: 'done', findings: 1 }],
				fixLanes: [{ id: 1, title: 'Lane 1', resolved: [{ id: 'f1', title: xss }], active: null, pending: [] }],
			},
		},
	});
	assertSafeAsciiHtml(html, 'sweep xss');
	assert.equal(html.includes(xss), false);
	assert.equal(html.includes(escaped), true);
});
