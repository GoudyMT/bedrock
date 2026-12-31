import { test } from './harness.mjs';
import assert from 'node:assert/strict';
import * as shellMod from '../user/kit-tools/board-ui-shell.mjs';
const {
	LOCKED_GEOMETRY,
	DESIGN_TOKENS,
	WIREFRAME_MANIFEST_SHA256,
	ROOT_SELECTOR,
	DEFINED_CSS_CLASSES,
	LOCKED_SHELL_CSS,
	SLATE_TONAL_CSS,
	escHtml,
	SIMPLE_BANNED_TOKENS,
	V270_TABS,
	renderTopHalf,
	renderNeedsYouBar,
	renderTabBar,
	renderAgentsRail,
} = shellMod;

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

// why: guards the owner's locked v2.7.1 contract: U0a locks geometry (712x662) and all 27 canonical DESIGN_TOKENS from board-ui-tokens.mjs
test('SLATE_TONAL_CSS consumes LOCKED_GEOMETRY (712x662) and all 27 DESIGN_TOKENS from board-ui-tokens.mjs', () => {
	assert.equal(LOCKED_GEOMETRY?.width, 712);
	assert.equal(LOCKED_GEOMETRY?.height, 662);
	assert.equal(ROOT_SELECTOR, '.board');
	assert.match(String(WIREFRAME_MANIFEST_SHA256 || ''), /^[a-f0-9]{64}$/);
	assert.equal(Array.isArray(DEFINED_CSS_CLASSES) && DEFINED_CSS_CLASSES.length >= 250, true);
	assert.equal(typeof LOCKED_SHELL_CSS === 'string' && LOCKED_SHELL_CSS.includes('.board'), true);
	assert.equal(Object.keys(DESIGN_TOKENS || {}).length, 27);
	assert.equal(SLATE_TONAL_CSS.includes('max-width: 712px'), true, 'must lock .board width to 712px');
	assert.equal(SLATE_TONAL_CSS.includes('height: 662px'), true, 'must lock .board height to 662px');
	assert.equal(SLATE_TONAL_CSS.includes('max-width: 760px'), false, 'must eliminate 760px drift');
	assert.equal(SLATE_TONAL_CSS.includes('height: 640px'), false, 'must eliminate 640px drift');
	for (const [key, val] of Object.entries(DESIGN_TOKENS)) {
		assert.equal(SLATE_TONAL_CSS.includes(`${key}: ${val}`), true, `missing token ${key}: ${val}`);
	}
});

// why: guards the owner's locked v2.7.1 contract: U0a restores header status dot, Sound on toggle, Simple|Dev control, and Needs you [N] badge
test('renderTopHalf restores blue status dot, Sound on toggle, Simple|Dev control, and Needs you count pill', () => {
	const html = renderTopHalf({
		branch: 'feat/v271',
		state: 'Running',
		updatedAge: '2s ago',
		asks: [
			{ id: 'ask-1', title: 'Approve hook wiring', age: '2m' },
			{ id: 'ask-2', title: 'Confirm release tag', age: '1m' },
		],
	}, { mode: 'simple' });
	assert.equal(/[^\x00-\x7F]/.test(html), false, 'HTML must be pure ASCII');
	assert.match(html, /class="b-status"[^>]*><span class="dot"[^>]*var\(--blue\)[^>]*><\/span><span class="b-status-txt">Running<\/span>/);
	assert.match(html, /data-sound-toggle[^>]*>Sound on<\/button>/);
	assert.match(html, /data-mode="simple"[^>]*>Simple<\/button>/);
	assert.match(html, /data-mode="dev"[^>]*>Dev<\/button>/);
	assert.match(html, /class="b-needs-h"/);
	assert.match(html, /is-dot-beacon/);
	assert.match(html, /Needs you/);
	assert.match(html, /data-needs-count="2"[^>]*>2<\/span>/);
});

// why: guards the owner's locked v2.7.1 contract: U0a adds pure-ASCII tab state indicators matching locked wireframes
test('renderTabBar renders pure-ASCII state indicators for completed, active, and memory tabs', () => {
	const html = renderTabBar(
		{ activeStage: 'ci', reachedStages: ['build', 'sweep', 'ci'] },
		'ci',
	);
	assert.equal(/[^\x00-\x7F]/.test(html), false, 'tab bar must be pure ASCII');
	assert.match(html, /data-tab="build"[^>]*>.*?&#10003;.*?Build<\/button>/);
	assert.match(html, /data-tab="sweep"[^>]*>.*?&#10003;.*?Sweep<\/button>/);
	assert.match(html, /data-tab="ci"[^>]*>.*?&#8226;.*?CI<\/button>/);
	assert.match(html, /data-tab="memory"[^>]*>.*?&#8226;.*?Memory<\/button>/);
});

// why: guards the owner's locked v2.7.1 contract: U0a renders 0px-shift floating popovers on all 4 KPIs and all 4 Health Pills
test('renderTopHalf renders 0px-shift floating popovers for all 4 KPIs and all 4 Health Pills', () => {
	const html = renderTopHalf({
		branch: 'main',
		state: 'Running',
		kpis: {
			accuracy: { value: '88%', sub: 'first pass', delta: '+4 pts', tone: 'good' },
			time: { value: '1h 12m', sub: 'elapsed', delta: '-5m', tone: 'good' },
			cost: { value: '$4.90', sub: '93% cache', delta: '14% cap', tone: 'good' },
			drift: { value: '2', sub: '2 caught', delta: '0 slipped', tone: 'neutral' },
		},
		health: {
			unplannedStops: { value: '0', sub: '0 crashes', tone: 'neutral' },
			safetyCheckins: { waiting: 0, approved: 1 },
			memory: { state: 'active', label: 'Active', sub: 'Ready' },
		},
	});
	for (const key of ['accuracy', 'time', 'cost', 'drift']) {
		assert.match(html, new RegExp(`data-kpi="${key}"`));
		assert.match(html, new RegExp(`class="popover kpi-pop[^"]*"[^>]*data-kpi-pop="${key}"[^>]*hidden`));
	}
	for (const key of ['stops', 'checkins', 'memory', 'build-eval']) {
		assert.match(html, new RegExp(`data-pill="${key}"`));
		assert.match(html, new RegExp(`class="popover pill-pop[^"]*"[^>]*data-pill-pop="${key}"[^>]*hidden`));
	}
	assert.match(SLATE_TONAL_CSS, /\.popover\s*\{[^}]*position:\s*absolute;[^}]*z-index:\s*40;/s);
});

// why: guards the owner's locked v2.7.1 contract: U0a adds missing shared CSS rules across tabs (.d-row, flex space-between, .roll-bar, sentence case zones, floating .mg-panel, 11px figcaption)
test('SLATE_TONAL_CSS includes all required shared U0a layout and component rules', () => {
	assert.match(SLATE_TONAL_CSS, /\.d-row\s*\{[^}]*background:\s*transparent;/s);
	for (const sel of ['.pillar-h', '.sw-kv-grid > div', '.sw-group-h', '.sw-sort-meta', '.fl-h', '.fd-stat']) {
		const esc = sel.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
		assert.match(
			SLATE_TONAL_CSS,
			new RegExp(`${esc}\\s*\\{[^}]*display:\\s*flex;[^}]*justify-content:\\s*space-between;`, 's'),
			`missing flex space-between on ${sel}`,
		);
	}
	assert.match(SLATE_TONAL_CSS, /\.roll-bar\s*\{[^}]*font-size:\s*8px;/s);
	assert.match(SLATE_TONAL_CSS, /\.zone-labels\s*\{[^}]*grid-template-columns:\s*2fr 1px 1fr;/s);
	assert.match(SLATE_TONAL_CSS, /\.end-strip\s*\{[^}]*grid-template-columns:\s*2fr 1px 1fr;/s);
	assert.equal(/text-transform:\s*uppercase/i.test(SLATE_TONAL_CSS), false, 'must not uppercase zone-labels');
	assert.match(SLATE_TONAL_CSS, /\.mg-panel\s*\{[^}]*display:\s*grid;/s);
	assert.doesNotMatch(SLATE_TONAL_CSS, /\.mg-panel\s*\{[^}]*position:\s*absolute;/s);
	assert.match(SLATE_TONAL_CSS, /html,\s*body\s*\{[^}]*background:\s*#0c0f15;/s);
	assert.match(SLATE_TONAL_CSS, /\.kpi-btn\s*\{[^}]*font-size:\s*9px;/s);
	assert.match(SLATE_TONAL_CSS, /\.pill-btn,\s*\.pill-details\s*\{[^}]*font-size:\s*8\.5px;/s);
	assert.match(SLATE_TONAL_CSS, /\.ev-row\s*\{[^}]*grid-template-columns:\s*34px 44px minmax\(0,\s*1fr\);/s);
	assert.match(SLATE_TONAL_CSS, /\.workspace\s+\.overlay-drawer[^}]*width:\s*274px;/s);
	assert.match(SLATE_TONAL_CSS, /\.feed-drawer[^}]*width:\s*356px;/s);
	assert.match(SLATE_TONAL_CSS, /\.visual-card figcaption\s*\{[^}]*font-size:\s*11px;/s);
	assert.match(SLATE_TONAL_CSS, /\.workspace\s+\.overlay-drawer/);
});
