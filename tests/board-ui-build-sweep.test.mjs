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

// why: guards the owner's locked v2.7.1 contract: V271 U1 T1-1/T1-2/T1-3 Tab 1 Build visual & interactive parity with v270-tab1-build-slate-tonal.html
test('renderBuildTab T1-1 removes duplicate ASCII -> next to SVG down-arrow', () => {
	const snapshot = {
		lanes: [
			{
				id: 1,
				units: [
					{ id: 'U1', title: 'Core socket', status: 'done' },
					{ id: 'U3', title: 'Hooks', status: 'active', step: 2 },
					{ id: 'U9', title: 'kit.mjs', status: 'pending' },
				],
			},
			{ id: 2, units: [] },
			{ id: 3, units: [] },
			{ id: 4, units: [] },
		],
	};
	const html = renderBuildTab(snapshot);
	assertSafeAsciiHtml(html, 'build T1-1 arrow');
	assert.equal(html.includes('pipe-arrow'), true, 'must render wireframe pipe-arrow container');
	assert.equal(html.includes('<svg'), true, 'must render SVG down-arrow');
	assert.equal(html.includes('-&gt;'), false, 'must NOT render duplicate ASCII -&gt; next to SVG arrow');
	assert.equal(html.includes('lane-roll-txt'), false, 'must NOT render duplicate lane-roll-txt span');
});

// why: guards the owner's locked v2.7.1 contract: V271 U1 T1-2 borderless lane columns with X of Y done header and Standby empty state
test('renderBuildTab T1-2 renders borderless lane-col columns with X of Y done headers and Standby lane', () => {
	const snapshot = {
		lanes: [
			{
				id: 1,
				units: [
					{ id: 'U1', title: 'Core socket', status: 'done' },
					{ id: 'U3', title: 'Hooks', status: 'active' },
					{ id: 'U9', title: 'kit.mjs', status: 'pending' },
				],
			},
			{
				id: 2,
				units: [
					{ id: 'U2', title: 'Plan check', status: 'done' },
					{ id: 'U4', title: 'Memory', status: 'done' },
					{ id: 'U5', title: 'Recall', status: 'active' },
				],
			},
			{ id: 3, units: [] },
			{ id: 4, units: [] },
		],
	};
	const html = renderBuildTab(snapshot);
	assertSafeAsciiHtml(html, 'build T1-2 lanes');
	assert.equal(html.includes('lanes-4col'), true, 'must use wireframe lanes-4col grid');
	assert.equal(html.includes('lane-col'), true, 'must render borderless lane-col columns');
	assert.equal(html.includes('build-lane"'), false, 'must not wrap lanes in bordered build-lane boxes');
	assert.equal(html.includes('1 of 3 done'), true, 'Lane 1 header must show 1 of 3 done');
	assert.equal(html.includes('2 of 3 done'), true, 'Lane 2 header must show 2 of 3 done');
	assert.equal(html.includes('Standby'), true, 'Empty lane header must show Standby');
	assert.equal(html.includes('u-standby'), true, 'Empty lane body must use u-standby');
	assert.equal(/border-radius\s*:\s*999px/i.test(html), false, 'must have zero border-radius: 999px');
});

// why: guards the owner's locked v2.7.1 contract: V271 U1 T1-3 held unit red badge/border, collapsed green completed pills, and progress dots
test('renderBuildTab T1-3 renders is-held red badge, collapsed u-done-btn pill, and step-dots', () => {
	const snapshot = {
		lanes: [
			{
				id: 1,
				units: [
					{ id: 'U1', title: 'Core socket', wave: 'W1', status: 'done' },
					{ id: 'U3', title: 'Hooks', wave: 'W2', status: 'held', holdId: 'I6', step: 2, totalSteps: 5, detail: 'Waiting on top ask' },
					{ id: 'U9', title: 'kit.mjs', wave: 'W3', status: 'pending' },
				],
			},
			{
				id: 2,
				units: [
					{ id: 'U2', title: 'Plan check', wave: 'W1', status: 'done' },
					{ id: 'U4', title: 'Memory', wave: 'W1', status: 'done' },
					{ id: 'U5', title: 'Adapters', wave: 'W2', status: 'active', step: 3, totalSteps: 5, detail: 'Check round 1 of 2' },
				],
			},
			{ id: 3, units: [] },
			{ id: 4, units: [] },
		],
	};
	const html = renderBuildTab(snapshot);
	assertSafeAsciiHtml(html, 'build T1-3 states');
	// Collapsed green completed pills
	assert.equal(html.includes('u-done-btn'), true, 'must render collapsed green completed pill u-done-btn');
	assert.equal(html.includes('&#10003;'), true, 'completed pill must use ASCII entity &#10003;');
	assert.equal(html.includes('2 done'), true, 'multi-done pill must show 2 done');
	assert.equal(html.includes('u-done-list'), true, 'completed pill must include expandable u-done-list');
	// Held unit red border/badge
	assert.equal(html.includes('u-active is-held'), true, 'held unit must have u-active is-held classes');
	assert.equal(html.includes('ex-badge red'), true, 'held unit must render red ex-badge');
	assert.equal(html.includes('Held I6'), true, 'held unit badge must display hold id when present');
	// Progress dots
	assert.equal(html.includes('step-dots'), true, 'active and held units must render step-dots');
	assert.equal(html.includes('<i class="done"></i><i class="on"></i><i></i><i></i><i></i>'), true, 'U3 step 2 of 5 must render 1 done, 1 on, 3 pending dots');
	assert.equal(html.includes('<i class="done"></i><i class="done"></i><i class="on"></i><i></i><i></i>'), true, 'U5 step 3 of 5 must render 2 done, 1 on, 2 pending dots');
	// Queued next unit
	assert.equal(html.includes('u-next'), true, 'pending unit must render u-next card');
	assert.equal(html.includes('Starts after U3'), true, 'pending unit must show Starts after preceding unit');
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

// why: guards the owner's locked v2.7.1 contract: V271 U2 T2-1 show only active step body with hidden attribute on inactive panels + active highlight and step counts
test('renderSweepTab T2-1 hides inactive data-sweep-panel bodies with hidden attribute and renders step counts', () => {
	const snapshot = {
		streams: {
			sweep: {
				activeStep: 4,
				elapsed: '18m elapsed',
				tokens: '2.58M / 12.39M tok',
				blocking: 1,
				setup: { roles: 5, reviewers: 14, splitLines: 600, callCap: 15, baselineOk: true },
				reviewers: [
					{ id: 'r1', group: 'Security', name: 'Rev 1', status: 'done', findings: 10 },
					{ id: 'r2', group: 'Fresh-eyes', name: 'Rev 2', status: 'done', findings: 8 },
					{ id: 'r3', group: 'Test quality', name: 'Rev 3', status: 'active', findings: 0 },
				],
				sort: { found: 96, duplicates: 7, real: 89, deferred: 1, sorterModel: 'gpt-5.4' },
				fixLanes: [
					{ id: 1, title: 'Lane 1', resolved: [{ id: 'f1', title: 'Fix 1' }], active: { id: 'f2', title: 'Fix 2' }, pending: [] },
					{ id: 2, title: 'Lane 2', resolved: [{ id: 'f3', title: 'Fix 3' }], active: null, pending: [] },
					{ id: 3, title: 'Lane 3', resolved: [], active: null, pending: [] },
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
	assertSafeAsciiHtml(html, 'sweep T2-1');
	for (const hiddenStep of [1, 2, 3, 5]) {
		const re = new RegExp(`<div[^>]*data-sweep-panel="${hiddenStep}"[^>]*\\bhidden\\b`);
		assert.equal(re.test(html), true, `inactive panel ${hiddenStep} must have hidden attribute`);
	}
	const activePanelMatch = html.match(/<div[^>]*data-sweep-panel="4"[^>]*>/);
	assert.ok(activePanelMatch, 'active panel 4 must exist');
	assert.equal(/\bhidden\b/.test(activePanelMatch[0]), false, 'active panel 4 must NOT have hidden attribute');
	assert.equal(html.includes('.sw-stage-sec[hidden]'), true, 'CSS must hide .sw-stage-sec[hidden]');
	assert.equal(html.includes('sw-step is-active'), true, 'active step button must have is-active class');
	assert.equal(html.includes('sw-step is-done'), true, 'completed step buttons must have is-done class');
	assert.equal(html.includes('sw-step is-pend'), true, 'pending step button must have is-pend class');
	assert.equal(html.includes('st-sub'), true, 'step buttons must render st-sub step count');
	assert.equal(html.includes('Ready'), true, 'step 1 subtext must show Ready when baselineOk');
	assert.equal(html.includes('2 of 3'), true, 'step 2 subtext must show reviewer completion count');
	assert.equal(html.includes('89 real'), true, 'step 3 subtext must show real issue count');
	assert.equal(html.includes('2/89 done'), true, 'step 4 subtext must show resolved/total fix count');
	assert.equal(html.includes('4 of 5'), true, 'step 5 subtext must show passed pre-CI checks count');
});

// why: guards the owner's locked v2.7.1 contract: V271 U2 T2-2 flex space-between and non-glued labels on kv-grid, group-h, sort-meta, and fl-h headers
test('renderSweepTab T2-2 renders flex space-between rules and non-glued labels', () => {
	const snapshot = {
		streams: {
			sweep: {
				activeStep: 1,
				setup: { roles: 5, reviewers: 14, splitLines: 600, callCap: 15 },
				reviewers: [{ id: 'r1', group: 'Security', name: 'Rev 1', status: 'done', findings: 2 }],
				sort: { found: 96, duplicates: 7, real: 89, deferred: 1, sorterModel: 'gpt-5.4' },
				fixLanes: [{ id: 1, title: 'Lane 1', resolved: [], active: null, pending: [] }],
			},
		},
	};
	const html = renderSweepTab(snapshot, { activeStep: 1 });
	assertSafeAsciiHtml(html, 'sweep T2-2');
	assert.equal(html.includes('.sw-kv-grid > div'), true, 'CSS must style .sw-kv-grid > div');
	assert.equal(html.includes('.sw-group-h'), true, 'CSS must style .sw-group-h');
	assert.equal(html.includes('.sw-sort-meta'), true, 'CSS must style .sw-sort-meta');
	assert.equal(html.includes('.fl-h'), true, 'CSS must style .fl-h');
	assert.equal(html.includes('justify-content: space-between'), true, 'CSS must use justify-content: space-between');
	const bodyHtml = html.includes('</style>') ? html.slice(html.indexOf('</style>') + 8) : html;
	let plainText = '';
	let inTag = false;
	for (let i = 0; i < bodyHtml.length; i += 1) {
		const ch = bodyHtml[i];
		if (ch === '<') inTag = true;
		else if (ch === '>') inTag = false;
		else if (!inTag) plainText += ch;
	}
	assert.equal(plainText.includes('Roles5'), false, 'must not glue Roles5');
	assert.equal(plainText.includes('Reviewers14'), false, 'must not glue Reviewers14');
	assert.equal(plainText.includes('Lane 10 OK'), false, 'must not glue Lane 10 OK');
	assert.equal(plainText.includes('Sorter modelgpt-5.4'), false, 'must not glue Sorter modelgpt-5.4');
});

// why: guards the owner's locked v2.7.1 contract: V271 U2 T2-3 clean circular ? help icon preserving wireframe-lock .sw-info summary -> .sw-info[open] hook
test('renderSweepTab T2-3 renders circular ? help icon with details.sw-info hook and zero 999px radius', () => {
	const html = renderSweepTab({}, { activeStep: 1 });
	assertSafeAsciiHtml(html, 'sweep T2-3');
	assert.equal(html.includes('<details class="sw-info"'), true, 'must keep details.sw-info for wireframe-lock hook');
	assert.equal(html.includes('<summary class="sw-info-btn" aria-label="Step info">?</summary>'), true, 'must render ? inside summary');
	assert.equal(html.includes('.sw-info-btn::-webkit-details-marker'), true, 'CSS must hide native details marker on ? icon');
	assert.equal(html.includes('list-style: none'), true, 'CSS must set list-style: none on summary');
	assert.equal(/border-radius\s*:\s*(9px|50%)/.test(html), true, 'circular ? icon must use border-radius 9px or 50%');
	assert.equal(/border-radius\s*:\s*999px/i.test(html), false, 'must have zero border-radius: 999px');
});

// why: guards the owner's locked v2.7.1 contract: V271 U2 T2-4 3 full-height vertical fix lanes and tier subtitle matching v270-tab2-sweep-v5.html
test('renderSweepTab T2-4 renders 3 full-height vertical fix lanes and tier subtitle', () => {
	const html = renderSweepTab({
		streams: {
			sweep: {
				activeStep: 4,
				tier: 'Feature + Security',
				fixLanes: [
					{ id: 1, title: 'Lane 1', resolved: [{ id: 'f1', title: 'Fix A' }], active: { id: 'f2', title: 'Fix B' }, pending: [] },
					{ id: 2, title: 'Lane 2', resolved: [], active: { id: 'f3', title: 'Fix C' }, pending: [] },
					{ id: 3, title: 'Lane 3', resolved: [{ id: 'f4', title: 'Fix D' }], active: null, pending: [] },
				],
			},
		},
	}, { activeStep: 4 });
	assertSafeAsciiHtml(html, 'sweep T2-4');
	assert.equal(html.includes('sw-anchor-tier'), true, 'anchor must render tier subtitle element');
	assert.equal(html.includes('Feature + Security'), true, 'anchor must display tier subtitle');
	assert.equal(html.includes('data-fix-lanes="3"'), true, 'must render 3 fix lanes grid');
	for (const laneId of [1, 2, 3]) {
		assert.equal(html.includes(`data-fix-lane="${laneId}"`), true, `missing fix lane ${laneId}`);
	}
	assert.equal(html.includes('height: 100%'), true, 'fix lane columns must stretch to full vertical height');
	assert.equal(html.includes('grid-template-columns: repeat(3, minmax(0, 1fr))'), true, 'fix lanes must use 3 equal columns');
});

// why: guards the owner's locked v2.7.1 contract: extractStageDetails filters raw hook verdict strings out of build-stage-note
test('renderBuildTab filters raw hook verdict strings from build-stage-note while keeping human details', () => {
	const html = renderBuildTab({
		events: [
			{ kind: 'build-stage', detail: 'pass' },
			{ kind: 'build-stage', detail: 'message:pass' },
			{ kind: 'build-stage', detail: 'fail' },
			{ kind: 'build-stage', detail: 'branch:pass' },
			{ kind: 'build-stage', detail: 'branch:fail' },
			{ kind: 'build-stage', detail: 'message:fail' },
			{ kind: 'build-stage', detail: 'Wave 1 lanes running cleanly' },
		],
	});
	assertSafeAsciiHtml(html, 'build stage verdict filter');
	assert.equal(html.includes('message:pass'), false, 'must filter raw message:pass verdict');
	assert.equal(html.includes('branch:fail'), false, 'must filter raw branch:fail verdict');
	assert.equal(html.includes('Wave 1 lanes running cleanly'), true, 'must preserve human stage detail');
});
