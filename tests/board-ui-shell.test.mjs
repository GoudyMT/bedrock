import { test } from './harness.mjs';
import assert from 'node:assert/strict';
import {
	SLATE_TONAL_CSS,
	escHtml,
	SIMPLE_BANNED_TOKENS,
	V270_TABS,
	renderTopHalf,
	renderNeedsYouBar,
	renderTabBar,
	renderAgentsRail,
} from '../user/kit-tools/board-ui-shell.mjs';

// why: guards the owner's locked v2.7.0 contract: v2.7.0 dashboard contract
test('escHtml neutralizes HTML special characters safely', () => {
	assert.equal(
		escHtml('<script>alert("xss" & \'1\')</script>'),
		'&lt;script&gt;alert(&quot;xss&quot; &amp; &#39;1&#39;)&lt;/script&gt;',
	);
	assert.equal(escHtml(null), '');
	assert.equal(escHtml(undefined), '');
	assert.equal(escHtml(42), '42');
});

// why: guards the owner's locked v2.7.0 contract: v2.7.0 dashboard contract
test('SIMPLE_BANNED_TOKENS and V270_TABS are frozen and complete', () => {
	assert.equal(Object.isFrozen(SIMPLE_BANNED_TOKENS), true);
	for (const tok of ['JSONL', 'HMAC', 'SSE', 'CSP', 'SHA-256', 'O_NOFOLLOW', 'T1', 'T2', 'T3', 'T4', 'worktree']) {
		assert.equal(SIMPLE_BANNED_TOKENS.includes(tok), true, `missing banned token ${tok}`);
	}
	assert.equal(Object.isFrozen(V270_TABS), true);
	assert.equal(V270_TABS.length, 7);
	assert.deepEqual(
		V270_TABS.map((t) => t.id),
		['build', 'sweep', 'ci', 'release', 'drift', 'scorecard', 'memory'],
	);
	assert.deepEqual(
		V270_TABS.map((t) => t.label),
		['Build', 'Sweep', 'CI', 'Release', 'Drift', 'Scorecard', 'Memory'],
	);
	assert.deepEqual(
		V270_TABS.filter((t) => t.stageTab).map((t) => t.id),
		['build', 'sweep', 'ci', 'release'],
	);
	assert.deepEqual(
		V270_TABS.filter((t) => !t.stageTab).map((t) => t.id),
		['drift', 'scorecard', 'memory'],
	);
});

// why: guards the owner's locked v2.7.0 contract: v2.7.0 dashboard contract
test('SLATE_TONAL_CSS is pure ASCII, has locked tokens, reduced motion, and zero external URLs', () => {
	assert.equal(typeof SLATE_TONAL_CSS, 'string');
	assert.equal(/[^\x00-\x7F]/.test(SLATE_TONAL_CSS), false, 'CSS must be pure ASCII');
	assert.equal(/https?:\/\//i.test(SLATE_TONAL_CSS), false, 'CSS must have zero external URLs');
	for (const token of [
		'#0c0f15',
		'#131924',
		'#192130',
		'#1d2637',
		'#202a3b',
		'#1b2331',
		'#5aa882',
		'#b8944c',
		'#e05d65',
		'10px',
		'7px',
		'5px',
		'4px',
		'3px',
		'tabular-nums',
		'prefers-reduced-motion',
		'350ms',
	]) {
		assert.equal(SLATE_TONAL_CSS.includes(token), true, `missing CSS token ${token}`);
	}
	assert.equal(/\b(innerHTML|outerHTML|insertAdjacentHTML|document\.write|eval)\b/.test(SLATE_TONAL_CSS), false);
});

// why: guards the owner's locked v2.7.0 contract: v2.7.0 dashboard contract
test('renderTopHalf renders 4 KPIs with inline SVG sparklines and single-point square marks', () => {
	const snap = {
		branch: 'feat/v270-ui',
		state: 'Running',
		updatedAge: '2s ago',
		kpis: {
			accuracy: { value: '80%', sub: 'clean first pass', delta: '+4 pts', tone: 'good', points: [80] },
			time: { value: '3h 07m', sub: 'elapsed', delta: '+7m', tone: 'neutral', points: [10, 20, 30] },
			cost: { value: '$5.39', sub: '84% avg cache', delta: '40% plan', tone: 'good', points: [1, 3, 5.39] },
			drift: { value: '19', sub: '7 open', delta: '+0.2/u', tone: 'watch', points: [5, 12, 19] },
		},
		health: {
			unplannedStops: { value: '1', sub: '1 crash, 0 hard stops', tone: 'neutral' },
			safetyCheckins: { waiting: 0, approved: 3 },
			memory: { state: 'active', label: 'Active', sub: 'Build Lead used path note' },
		},
		streams: {
			scorecard: { stageGrades: null },
		},
	};
	const html = renderTopHalf(snap, { mode: 'simple' });
	assert.equal(/[^\x00-\x7F]/.test(html), false, 'HTML must be pure ASCII');
	assert.equal(/https?:\/\//i.test(html), false, 'HTML must have zero external URLs');
	assert.equal(/<form\b|\bPOST\b/i.test(html), false, 'must have zero form/POST mutations');
	for (const label of ['Accuracy', 'Time', 'Cost', 'Drift']) {
		assert.equal(html.includes(label), true, `missing KPI ${label}`);
	}
	assert.equal((html.match(/<svg\b/g) || []).length >= 4, true, 'must render 4 KPI svg sparklines');
	assert.equal(html.includes('<polyline'), true, 'sparkline must use straight polyline');
	assert.equal(html.includes('<rect'), true, 'sparkline must render square rect marks for single-point runs');
	assert.equal(html.includes('Unplanned stops'), true);
	assert.equal(html.includes('Safety check-ins'), true);
	assert.equal(html.includes('Memory'), true);
	assert.equal(html.includes('Build eval'), true, '4th pill must use locked label Build eval');
	assert.equal(html.includes('Stage Grade'), false, 'must never leak raw Stage Grade label');
	assert.equal(html.includes('Not measured'), true, 'null stageGrades must render honest Not measured');
});

// why: guards the owner's locked v2.7.0 contract: v2.7.0 dashboard contract
test('renderTopHalf displays live Build eval grade and dropdown sections when seeded', () => {
	const snap = {
		branch: 'main',
		state: 'Running',
		updatedAge: '1s ago',
		health: {
			unplannedStops: { value: '0', sub: '0 crashes', tone: 'neutral' },
			safetyCheckins: { waiting: 1, approved: 2 },
			memory: { state: 'dreaming', label: 'Dreaming', sub: '1 cycle running' },
		},
		streams: {
			scorecard: {
				stageGrades: {
					topBarPill: {
						label: 'Stage Grade',
						activeSection: 'Build',
						activeGrade: 'A+',
						splitLabel: '80/20',
						sections: [
							{ name: 'Build', grade: 'A+' },
							{ name: 'Sweep', grade: 'Not measured' },
							{ name: 'CI', grade: 'Not measured' },
							{ name: 'Release', grade: 'Not measured' },
						],
					},
				},
			},
		},
	};
	const html = renderTopHalf(snap, { mode: 'dev' });
	assert.equal(html.includes('Build eval'), true);
	assert.equal(html.includes('Stage Grade'), false);
	assert.equal(html.includes('Build A+'), true);
	assert.equal(html.includes('80/20'), true);
	assert.equal(html.includes('is-alert-red'), true, 'waiting >= 1 must trigger alert red on Safety check-ins');
	assert.equal(html.includes('mem-dreaming'), true, 'dreaming memory state must set dreaming class');
	for (const sec of ['Build', 'Sweep', 'CI', 'Release']) {
		assert.equal(html.includes(sec), true);
	}
});

// why: guards the owner's locked v2.7.0 contract: v2.7.0 dashboard contract
test('renderNeedsYouBar has zero forms/POST, escapes XSS, and handles empty state', () => {
	const emptyHtml = renderNeedsYouBar({ asks: [] });
	assert.equal(emptyHtml.includes('All clear'), true);
	assert.equal(/<form\b|\bPOST\b/i.test(emptyHtml), false);

	const xssAsk = {
		id: 'ask-1',
		title: '<img src=x onerror="alert(1)"> Approve wiring',
		summary: 'Needs <script>bad()</script> check',
		age: '4m ago',
		command: 'node approve.mjs --id "ask-1"',
		href: '/owner-act?id=ask-1',
	};
	const openHtml = renderNeedsYouBar({ asks: [xssAsk] });
	assert.equal(openHtml.includes('<img'), false);
	assert.equal(openHtml.includes('<script>'), false);
	assert.equal(openHtml.includes('&lt;img'), true);
	assert.equal(openHtml.includes('&lt;script&gt;'), true);
	assert.equal(openHtml.includes('is-beacon'), true);
	assert.equal(/<form\b|\bPOST\b/i.test(openHtml), false);
	assert.equal(openHtml.includes('href="/owner-act?id=ask-1"'), true);

	const unsafeHrefHtml = renderNeedsYouBar({
		asks: [{ id: 'ask-2', title: 'Bad link', href: 'javascript:alert(1)' }],
	});
	assert.equal(/javascript:/i.test(unsafeHrefHtml), false, 'must block javascript: hrefs');
});

// why: guards the owner's locked v2.7.0 contract: v2.7.0 dashboard contract
test('renderTabBar disables unreached future stage tabs while keeping cross-cutting tabs clickable', () => {
	const html = renderTabBar(
		{ activeStage: 'build', reachedStages: ['build'] },
		'build',
		{ drawerButtonsHtml: '<button type="button" class="log-btn">Event log (5) &gt;</button>' },
	);
	assert.equal(html.includes('data-tab="build"'), true);
	assert.match(html, /data-tab="sweep"[^>]*disabled[^>]*aria-disabled="true"[^>]*data-locked="true"/);
	assert.match(html, /data-tab="ci"[^>]*disabled[^>]*aria-disabled="true"[^>]*data-locked="true"/);
	assert.match(html, /data-tab="release"[^>]*disabled[^>]*aria-disabled="true"[^>]*data-locked="true"/);

	for (const cross of ['drift', 'scorecard', 'memory']) {
		const re = new RegExp(`data-tab="${cross}"[^>]*data-locked="true"`);
		assert.equal(re.test(html), false, `${cross} must stay unlocked`);
	}
	assert.equal(html.includes('Event log (5)'), true);
});

// why: guards the owner's locked v2.7.0 contract: v2.7.0 dashboard contract
test('renderAgentsRail enforces cacheHitPct thresholds, passive countdown, and Simple mode', () => {
	const snap = {
		agents: [
			{
				id: 'lead',
				name: 'Build Lead',
				role: 'lead',
				tier: 'T1',
				status: 'active',
				cacheHitPct: 97,
				cacheTtlSec: 3420,
				keeperEnabled: false,
				maxPings: 0,
				contextPct: 42,
				task: 'Monitoring JSONL worktree build',
			},
			{
				id: 'w1',
				name: 'Worker 1',
				role: 'worker',
				tier: 'T2',
				status: 'active',
				cacheHitPct: 86,
				cacheTtlSec: 210,
				keeperEnabled: true,
				maxPings: 2,
				contextPct: null,
				task: 'Editing shell',
			},
			{
				id: 'w2',
				name: 'Worker 2',
				role: 'worker',
				tier: 'T3',
				status: 'active',
				cacheHitPct: 72,
				cacheTtlSec: 90,
				keeperEnabled: false,
				maxPings: 0,
				contextPct: 85,
				task: 'Testing rail',
			},
			{
				id: 'w3',
				name: 'Worker 3',
				role: 'worker',
				tier: 'T4',
				status: 'done',
				cacheHitPct: null,
				cacheTtlSec: null,
				contextPct: null,
				task: 'Finished setup',
			},
		],
	};

	const simpleHtml = renderAgentsRail(snap, 'build', { mode: 'simple' });
	assert.equal(/[^\x00-\x7F]/.test(simpleHtml), false, 'rail HTML must be pure ASCII');
	assert.equal(simpleHtml.includes('cache-good'), true, '>=95% must have cache-good class');
	assert.equal(simpleHtml.includes('cache-low'), true, '<80% must have cache-low class');
	assert.equal(simpleHtml.includes('86%'), true, '80-94% must render percentage neutrally');
	assert.equal(simpleHtml.includes('>-<') || simpleHtml.includes('>-</span>'), true, 'null cacheHitPct must render -');
	assert.equal(simpleHtml.includes('Not measured'), true, 'null contextPct must render Not measured');
	assert.equal(simpleHtml.includes('Cache expires'), true, 'must render passive Cache expires countdown');
	assert.equal(/heartbeat/i.test(simpleHtml), false, 'must never imply a heartbeat when keeper is off');
	assert.equal(simpleHtml.includes('data-agent-expand'), true, 'must support inline expand');
	for (const tok of SIMPLE_BANNED_TOKENS) {
		const re = new RegExp(`\\b${tok.replace(/[-/\\^$*+?.()|[\]{}]/g, '\\$&')}\\b`);
		assert.equal(re.test(simpleHtml), false, `Simple mode must not leak banned token ${tok}`);
	}

	const devHtml = renderAgentsRail(snap, 'build', { mode: 'dev' });
	assert.equal(devHtml.includes('T1'), true, 'Dev mode may show tier tags');
	assert.equal(devHtml.includes('Keepalive active'), true, 'may show keepalive only when keeperEnabled && maxPings > 0');
});

// why: guards the owner's locked v2.7.0 contract: Build eval pill maps real stage-scorecard.mjs topBarPill shape
test('renderTopHalf Build eval pill maps real stage-scorecard topBarPill shape', () => {
	const html = renderTopHalf({
		streams: {
			scorecard: {
				stageGrades: {
					buildKey: 'v2.7.0',
					topBarPill: {
						label: 'Stage Grade',
						activeStage: 'ci',
						activeGrade: 'A',
						splitBadge: '84/16',
						dropdown: {
							stages: [
								{ stage: 'build', grade: 'A+' },
								{ stage: 'sweep', grade: 'A-' },
								{ stage: 'ci', grade: 'A' },
								{ stage: 'release', grade: '--' },
							],
						},
					},
				},
			},
		},
	});
	assert.equal(html.includes('Build eval'), true);
	assert.equal(html.includes('Stage Grade'), false);
	assert.equal(html.includes('CI A'), true, 'must map activeStage ci -> CI');
	assert.equal(html.includes('Split 84/16'), true, 'must map splitBadge');
	assert.equal(html.includes('A+'), true, 'must map dropdown.stages grades');
	assert.equal(html.includes('A-'), true, 'must map sweep grade');
});
