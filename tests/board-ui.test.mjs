import crypto from 'node:crypto';
import { test } from './harness.mjs';
import assert from 'node:assert/strict';
import {
	rollbackLatchPath,
	V270_CLIENT_SCRIPT,
	V270_SCRIPT_HASH,
	renderV270Html,
} from '../user/kit-tools/board-ui.mjs';

const ALL_TABS = ['build', 'sweep', 'ci', 'release', 'drift', 'scorecard', 'memory'];

function extractSingleScriptBody(html) {
	const lower = html.toLowerCase();
	const openIdx = lower.indexOf('<script');
	assert.notEqual(openIdx, -1, 'expected 1 inline <script> tag, found 0');
	assert.equal(lower.indexOf('<script', openIdx + 7), -1, 'expected exactly 1 inline <script> tag, found multiple');
	const tagEnd = lower.indexOf('>', openIdx);
	assert.notEqual(tagEnd, -1, 'unclosed <script> opening tag');
	const closeIdx = lower.indexOf('</script', tagEnd + 1);
	assert.notEqual(closeIdx, -1, 'missing </script> closing tag');
	assert.equal(lower.indexOf('</script', closeIdx + 8), -1, 'expected single </script> closing tag');
	return html.slice(tagEnd + 1, closeIdx);
}

// why: guards the owner's locked v2.7.0 contract: v2.7.0 dashboard contract
test('exports rollbackLatchPath null and V270_SCRIPT_HASH matches exact <script> body sha256', () => {
	assert.equal(rollbackLatchPath, null);
	assert.equal(typeof V270_CLIENT_SCRIPT, 'string');
	assert.equal(V270_CLIENT_SCRIPT.length > 0, true);
	assert.equal(V270_CLIENT_SCRIPT.toLowerCase().includes('</script'), false, 'client script must not contain </script>');

	const html = renderV270Html({});
	assert.equal(html.startsWith('<!doctype html>'), true, 'must emit HTML5 doctype');
	assert.equal(html.includes('<meta charset="utf-8">'), true);
	assert.equal(html.includes('<meta name="viewport" content="width=device-width, initial-scale=1">'), true);
	assert.equal(html.includes('<title>Build Dashboard</title>'), true);

	const scriptBody = extractSingleScriptBody(html);
	assert.equal(scriptBody, V270_CLIENT_SCRIPT, 'emitted <script> body must match V270_CLIENT_SCRIPT verbatim');

	const computedHash = crypto.createHash('sha256').update(scriptBody, 'utf8').digest('base64');
	assert.equal(V270_SCRIPT_HASH, computedHash, 'V270_SCRIPT_HASH must equal base64 sha256 of <script> body');
	assert.equal(
		html.includes(`script-src &#39;sha256-${V270_SCRIPT_HASH}&#39;`),
		true,
		'default CSP meta must embed exact sha256 script hash',
	);
});

// why: guards the owner's locked v2.7.0 contract: v2.7.0 dashboard contract
test('all 7 tab panels render cleanly and opts.tab / opts.activeTab activates target while hiding others', () => {
	const defaultHtml = renderV270Html({});
	for (const id of ALL_TABS) {
		const panelRe = new RegExp(`<section[^>]*data-tab-panel="${id}"[^>]*>`, 'i');
		const m = defaultHtml.match(panelRe);
		assert.ok(m, `missing panel section for tab ${id}`);
		const isHidden = /\bhidden\b/.test(m[0]);
		if (id === 'build') {
			assert.equal(isHidden, false, 'default build panel must not be hidden');
		} else {
			assert.equal(isHidden, true, `non-active panel ${id} must be hidden by default`);
		}
	}

	const memHtml = renderV270Html({}, { tab: 'memory' });
	for (const id of ALL_TABS) {
		const panelRe = new RegExp(`<section[^>]*data-tab-panel="${id}"[^>]*>`, 'i');
		const m = memHtml.match(panelRe);
		assert.ok(m, `missing panel section for tab ${id} when memory active`);
		const isHidden = /\bhidden\b/.test(m[0]);
		if (id === 'memory') {
			assert.equal(isHidden, false, 'memory panel must be visible when opts.tab = memory');
		} else {
			assert.equal(isHidden, true, `panel ${id} must be hidden when opts.tab = memory`);
		}
	}

	const invalidTabHtml = renderV270Html({}, { activeTab: 'nonexistent-tab' });
	const buildTag = invalidTabHtml.match(/<section[^>]*data-tab-panel="build"[^>]*>/i);
	assert.ok(buildTag, 'build panel must exist on invalid tab fallback');
	assert.equal(/\bhidden\b/.test(buildTag[0]), false, 'invalid tab must clamp to build');
});

// why: guards the owner's locked v2.7.0 contract: v2.7.0 dashboard contract
test('V270_CLIENT_SCRIPT and full HTML obey zero-innerHTML, pure-ASCII, zero external URLs, zero mutation rules', () => {
	const html = renderV270Html({
		branch: 'feat/v270',
		reachedStages: ['build', 'sweep', 'ci', 'release'],
	});

	for (const [label, text] of [
		['V270_CLIENT_SCRIPT', V270_CLIENT_SCRIPT],
		['renderV270Html output', html],
	]) {
		assert.equal(/[^\x00-\x7F]/.test(text), false, `${label} must be pure ASCII`);
		assert.equal(/https?:\/\//i.test(text), false, `${label} must contain zero external URLs`);
		assert.equal(/\binnerHTML\b/.test(text), false, `${label} must contain zero innerHTML`);
		assert.equal(/\bouterHTML\b/.test(text), false, `${label} must contain zero outerHTML`);
		assert.equal(/\binsertAdjacentHTML\b/.test(text), false, `${label} must contain zero insertAdjacentHTML`);
		assert.equal(/\bdocument\.write\b/.test(text), false, `${label} must contain zero document.write`);
		assert.equal(/\beval\s*\(/.test(text), false, `${label} must contain zero eval(`);
		assert.equal(/\bnew\s+Function\b/.test(text), false, `${label} must contain zero new Function`);
		assert.equal(/<form\b/i.test(text), false, `${label} must contain zero <form> tags`);
	}

	assert.equal(V270_CLIENT_SCRIPT.includes('/api/stream'), true, 'client script must connect to /api/stream');
	assert.equal(V270_CLIENT_SCRIPT.includes('EventSource'), true, 'client script must use EventSource');
	assert.equal(V270_CLIENT_SCRIPT.includes('history.replaceState'), true, 'client script must sync URL via replaceState');
	assert.equal(V270_CLIENT_SCRIPT.includes('data-locked'), true, 'client script must guard locked tabs');
	assert.equal(V270_CLIENT_SCRIPT.includes('data-drawer-open'), true, 'client script must handle drawer open');
	assert.equal(V270_CLIENT_SCRIPT.includes('Escape'), true, 'client script must handle Escape key');
	assert.equal(V270_CLIENT_SCRIPT.includes('data-flt'), true, 'client script must handle agent feed filter');
	assert.equal(V270_CLIENT_SCRIPT.includes('data-drift-filter'), true, 'client script must handle drift filter');
	assert.equal(V270_CLIENT_SCRIPT.includes('data-mem-view'), true, 'client script must handle memory view toggle');
	assert.equal(V270_CLIENT_SCRIPT.includes('data-mode'), true, 'client script must handle Simple/Dev mode toggle');
	for (const phantom of ['snapshot', 'memory', 'agentFeed', 'stage']) {
		assert.equal(
			new RegExp(`addEventListener\\(\\s*['"]${phantom}['"]`).test(V270_CLIENT_SCRIPT),
			false,
			`client script must NOT subscribe to phantom SSE event ${phantom}`,
		);
	}
	for (const evName of [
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
		'mem:dream_start',
		'mem:dream_done',
		'memory:fault',
		'memory:reset',
	]) {
		assert.equal(V270_CLIENT_SCRIPT.includes(`'${evName}'`), true, `client script must listen for real SSE event ${evName}`);
	}
	assert.equal(V270_CLIENT_SCRIPT.includes('textContent'), true, 'client script must update DOM via textContent');
});

// why: guards the owner's locked v2.7.0 contract: v2.7.0 dashboard contract
test('XSS payloads in summary.latestStage.detail, agentFeed, and memory are strictly HTML-escaped', () => {
	const xssPayload = '<script>alert("xss")</script><img src=x onerror=alert(1)>';
	const html = renderV270Html({
		summary: {
			latestStage: { detail: xssPayload },
		},
		streams: {
			agentFeed: {
				seq: 12,
				items: [
					{
						from: 'Hub',
						to: 'Worker',
						decisionState: 'open',
						summary: xssPayload,
					},
				],
			},
		},
		memory: {
			events: [
				{
					id: 'ev-xss',
					kind: 'mem:use',
					title: xssPayload,
					role: 'Lead',
					provider: 'local',
				},
			],
		},
	}, { tab: 'memory', view: 'stream' });

	assert.equal(html.includes('<script>alert('), false, 'raw <script>alert payload must never appear');
	assert.equal(html.includes('<img src=x'), false, 'raw <img payload must never appear');
	assert.equal(html.includes('&lt;script&gt;'), true, 'opening script tag must be HTML-escaped');
	assert.equal(html.includes('&quot;xss&quot;'), true, 'quoted payload must be HTML-escaped');
	assert.equal(html.includes('&lt;/script&gt;'), true, 'closing script tag must be HTML-escaped');
	// Verify still only the single CSP-hashed script tag exists
	extractSingleScriptBody(html);
});

// why: guards the owner's locked v2.7.0 contract: v2.7.0 dashboard contract
test('integrated U3, U4, U9 features and custom opts.cspHeader are rendered properly', () => {
	const customCsp = "default-src 'none'; script-src 'sha256-custom'; connect-src 'self'";
	const html = renderV270Html({
		branch: 'feat/v270',
		reachedStages: ['build', 'sweep', 'ci', 'release'],
		streams: {
			scorecard: {
				stageGrades: {
					topBarPill: {
						activeSection: 'Build',
						activeGrade: 'A',
						splitLabel: '85/15',
					},
				},
			},
			agentFeed: {
				seq: 5,
				items: [
					{ from: 'Lead', to: 'U10', decisionState: 'open', summary: 'Approve composer' },
				],
			},
		},
		memory: {
			contributions: {
				totals: { saved: 4 },
				byRole: [
					{ role: 'Lead', access: 'Read-only', pulled: 10, used: 8, contributed: 2, reused: 3 },
				],
			},
		},
	}, { tab: 'memory', cspHeader: customCsp });

	// U3: Build eval 4th pill
	assert.equal(html.includes('Build eval'), true, 'must include U3 Build eval 4th pill');
	// U4: #242 Agent Feed drawer
	assert.equal(html.includes('data-flt="decisions"'), true, 'must include U4 Agent Feed decisions filter');
	assert.equal(html.includes('data-drawer="agent-feed"'), true, 'must include U4 Agent Feed drawer');
	// U9: #230 C1 Tab 7 Memory
	assert.equal(html.includes('Contributed'), true, 'must include U9 Contributed column');
	assert.equal(html.includes('Reused'), true, 'must include U9 Reused column');
	assert.equal(html.includes('Writes L3 only'), true, 'must include U9 Writes L3 only');
	// Custom CSP header escaped properly in meta tag
	assert.equal(
		html.includes('<meta http-equiv="Content-Security-Policy" content="default-src &#39;none&#39;; script-src &#39;sha256-custom&#39;; connect-src &#39;self&#39;">'),
		true,
		'opts.cspHeader must be HTML-escaped and reflected in CSP meta tag',
	);

	// Mechanical CSS coverage: every class emitted across all 7 tabs and drawers must be defined in embedded CSS
	const richHtml = renderV270Html({
		branch: 'feat/v270-dashboard',
		state: 'CI active',
		reachedStages: ['build', 'sweep', 'ci', 'release'],
		asks: [{ id: 'ask-1', title: 'Approve merge', summary: 'Owner tap', age: '2m', href: '/approve' }],
		kpis: {
			accuracy: { value: '100%', sub: '7 clean runs', delta: '+2%', tone: 'good', points: [96, 98, 100] },
			time: { value: '18m', sub: 'Build + wrap-up', delta: '-3m', tone: 'good', points: [24, 21, 18] },
			cost: { value: '$1.42', sub: '$0 K198', delta: '-$0.14', tone: 'neutral', points: [1.6, 1.5, 1.42] },
			drift: { value: '0', sub: '0 slipped', delta: '0', tone: 'good', points: [1, 0, 0] },
		},
		agents: [
			{ id: 'lead-1', name: 'Lead', role: 'lead', status: 'active', cacheHitPct: 96, contextPct: 42, cacheTtlSec: 1200, tier: 'T1', task: 'U11' },
		],
		lanes: [
			{ id: 1, units: [{ id: 'U1', title: 'Stage grades', wave: 'W1', status: 'done' }] },
		],
		streams: {
			scorecard: {
				cleanRun: true,
				streak: 7,
				streakTarget: 10,
				stageGrades: {
					buildKey: 'v2.7.0',
					topBarPill: { activeStage: 'CI', activeGrade: 'A+', splitBadge: '90/10' },
					scorecardTab: {
						overallGrade: 'A+',
						stages: [{ stage: 'Build', status: 'complete', grade: 'A+', durMin: 18, sharePct: 90 }],
						split: { target: '80/20', buildPct: 90, wrapUpPct: 10 },
					},
				},
			},
			agentFeed: {
				seq: 3,
				openDecisionsCount: 1,
				items: [{ id: 'ev-1', from: 'lead', to: 'hub', cls: 'C1', kind: 'decision', decisionState: 'open', key: 'decision:u11', summary: 'Ready' }],
			},
		},
		memory: {
			totalVerified: 6,
			shelf: { totalCards: 6, byLayer: { L1: 2, L2: 2, L3: 2 } },
			rows: [{ kind: 'mem:use', cardId: 'l3-1', layer: 'L3', role: 'builder', score: 8.4, at: '2026-12-30T12:00:00Z' }],
			contributions: {
				totals: { contributed: 4, reused: 3 },
				byRole: { lead: { contributed: 2, reused: 1 }, builder: { contributed: 2, reused: 2 } },
			},
		},
	}, { tab: 'memory' });
	const styleBlocks = [...richHtml.matchAll(/<style>([\s\S]*?)<\/style>/g)].map((m) => m[1]);
	assert.ok(styleBlocks.length > 0, 'embedded <style> block must exist');
	const defined = new Set();
	for (const css of styleBlocks) {
		for (const m of css.matchAll(/\.([A-Za-z_][A-Za-z0-9_-]*)/g)) {
			defined.add(m[1]);
		}
	}
	const bodyHtml = richHtml.slice(richHtml.indexOf('</style>') + 8, richHtml.indexOf('<script>'));
	const missing = new Set();
	for (const m of bodyHtml.matchAll(/class="([^"]+)"/g)) {
		for (const tok of m[1].split(/\s+/)) {
			if (tok && !defined.has(tok)) missing.add(tok);
		}
	}
	assert.deepEqual([...missing].sort(), [], `undefined CSS classes found: ${[...missing].sort().join(', ')}`);
});

// why: guards the owner's locked v2.7.1 contract: client SSE hydrator listens for real server event names and wires DOM controls
test('V270_CLIENT_SCRIPT subscribes to real board SSE events and maps stages safely', () => {
	assert.equal(V270_CLIENT_SCRIPT.includes("'stream:agentFeed'"), true);
	assert.equal(V270_CLIENT_SCRIPT.includes("'stream:scorecard'"), true);
	assert.equal(V270_CLIENT_SCRIPT.includes("'stream:agents'"), true);
	assert.equal(V270_CLIENT_SCRIPT.includes("'stream:build'"), true);
	assert.equal(V270_CLIENT_SCRIPT.includes("'stream:sweep'"), true);
	assert.equal(V270_CLIENT_SCRIPT.includes("'stream:ci'"), true);
	assert.equal(V270_CLIENT_SCRIPT.includes("'stream:release'"), true);
	assert.equal(V270_CLIENT_SCRIPT.includes("'stream:drift'"), true);
	assert.equal(V270_CLIENT_SCRIPT.includes("'stream:driftDetail'"), true);
	assert.equal(V270_CLIENT_SCRIPT.includes("'stream:gapTelemetry'"), true);
	assert.equal(V270_CLIENT_SCRIPT.includes("'build-stage'"), true);
	assert.equal(V270_CLIENT_SCRIPT.includes("'unit-close'"), true);
	assert.equal(V270_CLIENT_SCRIPT.includes("'kit-events'"), true);
	assert.equal(V270_CLIENT_SCRIPT.includes("'memory:fault'"), true);
	assert.equal(V270_CLIENT_SCRIPT.includes("'memory:reset'"), true);
	assert.equal(V270_CLIENT_SCRIPT.includes('STAGE_TAB_MAP'), true);
	assert.equal(V270_CLIENT_SCRIPT.includes('unwrapStreamFrame'), true);
	assert.equal(V270_CLIENT_SCRIPT.includes('feed-row-meta'), true);
	assert.equal(V270_CLIENT_SCRIPT.includes('ex-badge'), true);
	assert.equal(V270_CLIENT_SCRIPT.includes('(#230 C1)'), false, 'client script must not append stray (#230 C1) ticket suffix');
	assert.equal(V270_CLIENT_SCRIPT.includes('data-ev-flt'), true, 'client script must wire event log filter tabs');
	// Clean unkeyed cold start keeps Memory pill Active instead of Watch
	const coldHtml = renderV270Html({ memory: { streamFault: 'NULL_KEY', coldStartUnkeyed: true, totalVerified: 0 } });
	assert.equal(coldHtml.includes('class="mem-alert-crit"'), false, 'unkeyed cold start must not render red memory fault banner');
	const faultHtml = renderV270Html({ memory: { streamFault: 'NULL_KEY', coldStartUnkeyed: false } });
	assert.equal(faultHtml.includes('class="mem-alert-crit"'), true, 'real NULL_KEY fault must still render red memory fault banner');
});
