import { test } from './harness.mjs';
import assert from 'node:assert/strict';
import {
	MERGE_GATE_CHECKS,
	rollbackLatchPath,
	renderCiTab,
	renderReleaseTab,
} from '../user/kit-tools/board-ui-ci-release.mjs';

const EXPECTED_GATE_CHECKS = [
	'Auto-merge not paused',
	'PR ready & clean checkout',
	'Repo auto-merge settings on',
	'CI & branch protection green',
	'No protected file edits & hooks wired',
	'Pre-PR review sweep cleared',
	'PR description passes audit',
	'Clean history & test integrity',
	'Safe change class & green main',
];

function assertSafePureAscii(html, label) {
	assert.equal(typeof html, 'string', `${label}: must return string`);
	assert.equal(/[^\x00-\x7F]/.test(html), false, `${label}: must be pure ASCII`);
	assert.equal(/https?:\/\//i.test(html), false, `${label}: must have zero external URLs`);
	assert.equal(/<form\b/i.test(html), false, `${label}: must have zero forms`);
	assert.equal(/\bPOST\b/.test(html), false, `${label}: must have zero POST mutations`);
}

// why: guards the owner's locked v2.7.0 contract: v2.7.0 dashboard contract
test('exports rollbackLatchPath as null and frozen 9-item MERGE_GATE_CHECKS', () => {
	assert.equal(rollbackLatchPath, null);
	assert.equal(Object.isFrozen(MERGE_GATE_CHECKS), true);
	assert.equal(MERGE_GATE_CHECKS.length, 9);
	assert.deepEqual([...MERGE_GATE_CHECKS], EXPECTED_GATE_CHECKS);
});

// why: guards the owner's locked v2.7.0 contract: v2.7.0 dashboard contract
test('renderCiTab renders honest waiting state when no PR or CI data exists', () => {
	const html = renderCiTab({});
	assertSafePureAscii(html, 'ci-empty');
	assert.equal(html.includes('Waiting for PR'), true);
	assert.equal(html.includes('Merge gate'), true);
	assert.equal(html.includes('0 of 9 met'), true);
	assert.equal(html.includes('Time in CI'), true);
	assert.equal(html.includes('CI fix cost'), true);
	assert.equal(html.includes('Not measured'), true);
	for (const check of EXPECTED_GATE_CHECKS) {
		const escaped = check.replace(/&/g, '&amp;');
		assert.equal(html.includes(escaped), true, `missing check label: ${check}`);
	}
});

// why: guards the owner's locked v2.7.0 contract: v2.7.0 dashboard contract
test('renderCiTab renders PR header, 3-card top strip, exact 9 checks, active round, and collapsed prior rounds', () => {
	const snap = {
		pr: { number: 73, title: 'Open Rails (v2.6.0)' },
		ci: {
			mergeGate: {
				passed: 8,
				checks: EXPECTED_GATE_CHECKS.map((label, idx) => ({
					label,
					ok: idx !== 3,
				})),
			},
			elapsedLabel: '14m',
			roundsCount: 2,
			fixCostUsd: 0.31,
			activeRound: {
				number: 2,
				elapsedLabel: '5m',
				costUsd: 0.05,
				checks: [
					{
						id: 'win-shard-4',
						status: 'failed',
						title: 'Windows tests (shard 4 of 10)',
						time: '1m 58s',
						stateLabel: 'Diagnosing',
						detail: 'Expected POSIX separator',
					},
					{
						id: 'unit-shards',
						status: 'passed',
						title: 'Unit tests (9 of 10 shards)',
						time: '1m 12s',
						stateLabel: 'Passed',
					},
				],
			},
			priorRounds: [
				{
					number: 1,
					failedCount: 3,
					elapsedLabel: '9m',
					costUsd: 0.26,
					summary: '3 failures fixed in 1 push by ci-fixer.',
				},
			],
		},
	};
	const html = renderCiTab(snap);
	assertSafePureAscii(html, 'ci-active');
	assert.equal(html.includes('PR #73'), true);
	assert.equal(html.includes('Open Rails (v2.6.0)'), true);
	assert.equal(html.includes('Merge gate'), true);
	assert.equal(html.includes('8 of 9 met'), true);
	assert.equal(html.includes('Time in CI'), true);
	assert.equal(html.includes('14m'), true);
	assert.equal(html.includes('2 rounds'), true);
	assert.equal(html.includes('CI fix cost'), true);
	assert.equal(html.includes('$0.31'), true);
	assert.equal(html.includes('Round 2'), true);
	assert.equal(html.includes('round-watch'), false);
	assert.equal(html.includes('round-crit'), false);
	assert.equal(html.includes('Windows tests (shard 4 of 10)'), true);
	assert.equal(html.includes('<details'), true);
	assert.equal(html.includes('Round 1'), true);
	assert.equal(html.includes('$0.26'), true);
	for (const check of EXPECTED_GATE_CHECKS) {
		const escaped = check.replace(/&/g, '&amp;');
		assert.equal(html.includes(escaped), true, `missing merge gate check: ${check}`);
	}
});

// why: guards the owner's locked v2.7.0 contract: v2.7.0 dashboard contract
test('renderCiTab applies round-watch on Round 3 and round-crit on Round 4+', () => {
	const r3 = renderCiTab({
		pr: { number: 80, title: 'Retry watch' },
		ci: { activeRound: { number: 3, elapsedLabel: '4m', costUsd: 0.12, checks: [] } },
	});
	assertSafePureAscii(r3, 'ci-round3');
	assert.equal(r3.includes('Round 3'), true);
	assert.equal(r3.includes('round-watch'), true);
	assert.equal(r3.includes('round-crit'), false);

	const r4 = renderCiTab({
		pr: { number: 80, title: 'Retry crit' },
		ci: { activeRound: { number: 4, elapsedLabel: '8m', costUsd: 0.45, checks: [] } },
	});
	assertSafePureAscii(r4, 'ci-round4');
	assert.equal(r4.includes('Round 4'), true);
	assert.equal(r4.includes('round-crit'), true);

	const r5 = renderCiTab({
		pr: { number: 80, title: 'Retry crit 5' },
		ci: { activeRound: { number: 5, elapsedLabel: '12m', costUsd: 0.9, checks: [] } },
	});
	assert.equal(r5.includes('round-crit'), true);
});

// why: guards the owner's locked v2.7.0 contract: v2.7.0 dashboard contract
test('renderCiTab uses streams.ci fallback and escapes XSS payloads', () => {
	const html = renderCiTab({
		streams: {
			ci: {
				prNumber: 91,
				prTitle: '<script>alert("ci")</script>',
				activeRound: {
					number: 2,
					checks: [
						{ title: '<img src=x onerror=alert(1)>', status: 'failed', detail: 'bad <b>tag</b>' },
					],
				},
			},
		},
	});
	assertSafePureAscii(html, 'ci-xss');
	assert.equal(html.includes('PR #91'), true);
	assert.equal(html.includes('<script>'), false);
	assert.equal(html.includes('&lt;script&gt;'), true);
	assert.equal(html.includes('<img '), false);
	assert.equal(html.includes('&lt;img '), true);
	assert.equal(html.includes('<b>tag</b>'), false);
});

// why: guards the owner's locked v2.7.1 contract: V271 U3 T3-1/T3-2: floating 0px-shift .mg-panel inside .mg-details and left-aligned pure-ASCII check rows
test('renderCiTab renders floating 0px-shift mg-panel dropdown and left-aligned pure-ASCII check rows (T3-1, T3-2)', () => {
	const snap = {
		pr: { number: 73, title: 'Open Rails (v2.6.0)' },
		ci: {
			mergeGate: {
				passed: 8,
				checks: EXPECTED_GATE_CHECKS.map((label, idx) => ({
					label,
					ok: idx !== 3,
				})),
			},
			elapsedLabel: '14m',
			roundsCount: 2,
			fixCostUsd: 0.31,
			activeRound: {
				number: 2,
				elapsedLabel: '5m',
				costUsd: 0.05,
				checks: [
					{
						status: 'failed',
						title: 'Windows tests (shard 4 of 10)',
						time: '1m 58s',
						stateLabel: 'Diagnosing',
						detail: 'Expected POSIX separator',
					},
					{
						status: 'passed',
						title: 'Unit tests (9 of 10 shards)',
						time: '1m 12s',
						stateLabel: 'Passed',
					},
				],
			},
		},
	};
	const html = renderCiTab(snap);
	assertSafePureAscii(html, 'ci-t3-1-2');
	assert.equal(html.includes('999px'), false, 'must not use border-radius: 999px');
	// T3-1: .mg-panel renders inline in flow below .top-strip (never position:absolute covering active rounds) while .mg-details stays 0px shift
	assert.match(html, /<details class="stat-btn mg-details"[^>]*><summary class="stat-summary">/);
	assert.match(html, /<div class="mg-panel" data-panel="merge-gate" hidden>/);
	assert.equal(html.includes('position:absolute'), false, 'CI .mg-panel must expand inline, never covering active rounds');
	// T3-2: Left-aligned pure-ASCII check rows (&#10003; / x) in mg-panel and grid c-main in active round
	assert.match(
		html,
		/<div class="mg-item"[^>]*style="[^"]*justify-content:\s*flex-start;[^"]*"><span[^>]*color:var\(--green\)[^>]*>&#10003;<\/span><span>1\. Auto-merge not paused<\/span><\/div>/,
	);
	assert.match(
		html,
		/<div class="mg-item is-miss"[^>]*style="[^"]*justify-content:\s*flex-start;[^"]*"><span[^>]*color:var\(--red\)[^>]*>x<\/span><span>4\. CI &amp; branch protection green<\/span><\/div>/,
	);
	assert.match(html, /<div class="mg-item"[^>]*style="[^"]*grid-column:\s*1\/-1;[^"]*">.*9\. Safe change class/);
	assert.match(
		html,
		/<div class="c-main"[^>]*style="[^"]*display:\s*grid;[^"]*grid-template-columns:/,
	);
});

// why: guards the owner's locked v2.7.1 contract: V271 U3 T3-3: renderCiTab accepts ci.rounds[], ci.completedRounds[], and ci.activeRound/ci.priorRounds seamlessly
test('renderCiTab accepts ci.rounds[] and ci.completedRounds[] shapes seamlessly (T3-3)', () => {
	// Shape 1: ci.rounds[] with active + completed rounds (oldest-first) and alias fields
	const fromRounds = renderCiTab({
		pr: { number: 73, title: 'Open Rails (v2.6.0)' },
		ci: {
			elapsedLabel: '14m',
			fixCostUsd: 0.31,
			rounds: [
				{
					round: 1,
					status: 'completed',
					failedCount: 3,
					elapsed: '9m',
					costUsd: 0.26,
					summary: 'Fixed 3 path failures in 1 push.',
				},
				{
					round: 2,
					status: 'active',
					elapsed: '5m',
					costUsd: 0.05,
					checks: [
						{ name: 'Windows tests (shard 4 of 10)', status: 'failed', duration: '1m 58s', stateLabel: 'Diagnosing' },
						{ name: 'Vendor parity (5 providers)', status: 'passed', duration: '18s' },
					],
				},
			],
		},
	});
	assertSafePureAscii(fromRounds, 'ci-rounds-array');
	assert.equal(fromRounds.includes('2 rounds so far'), true);
	assert.equal(fromRounds.includes('data-round="2"'), true);
	assert.equal(fromRounds.includes('Windows tests (shard 4 of 10)'), true);
	assert.equal(fromRounds.includes('Vendor parity (5 providers)'), true);
	assert.equal(fromRounds.includes('data-prior-round="1"'), true);
	assert.equal(fromRounds.includes('Fixed 3 path failures in 1 push.'), true);
	assert.equal(fromRounds.includes('$0.26'), true);

	// Shape 2: ci.activeRound + ci.completedRounds[]
	const fromCompleted = renderCiTab({
		pr: { number: 74, title: 'Completed rounds shape' },
		ci: {
			activeRound: {
				number: 3,
				elapsedLabel: '3m',
				costUsd: 0.1,
				checks: [{ title: 'Lint', status: 'passed', time: '12s' }],
			},
			completedRounds: [
				{ number: 2, failedCount: 1, elapsedLabel: '4m', costUsd: 0.08, summary: 'Round 2 flake fixed.' },
				{ number: 1, failedCount: 2, elapsedLabel: '6m', costUsd: 0.15, summary: 'Round 1 unit fixes.' },
			],
		},
	});
	assertSafePureAscii(fromCompleted, 'ci-completed-rounds');
	assert.equal(fromCompleted.includes('3 rounds so far'), true);
	assert.equal(fromCompleted.includes('data-round="3"'), true);
	assert.equal(fromCompleted.includes('round-watch'), true);
	assert.equal(fromCompleted.includes('data-prior-round="2"'), true);
	assert.equal(fromCompleted.includes('Round 2 flake fixed.'), true);
	assert.equal(fromCompleted.includes('data-prior-round="1"'), true);
	assert.equal(fromCompleted.includes('Round 1 unit fixes.'), true);

	// Shape 3: ci.rounds[] where all rounds are completed (no active round)
	const allDone = renderCiTab({
		pr: { number: 75, title: 'All green' },
		ci: {
			rounds: [
				{ number: 1, status: 'passed', elapsedLabel: '4m', costUsd: 0.0, summary: 'Clean pass.' },
			],
		},
	});
	assertSafePureAscii(allDone, 'ci-all-done');
	assert.equal(allDone.includes('1 round so far'), true);
	assert.equal(allDone.includes('data-prior-round="1"'), true);
	assert.equal(allDone.includes('Clean pass.'), true);
});

// why: guards the owner's locked v2.7.0 contract: v2.7.0 dashboard contract
test('renderReleaseTab keeps PR header parity, shows honest gaps when postmerge absent, and marks non-graded Recall', () => {
	const snap = {
		pr: { number: 73, title: 'Open Rails (v2.6.0)' },
		release: {
			isKitRepo: false,
		},
	};
	const ciHtml = renderCiTab(snap);
	const relHtml = renderReleaseTab(snap);
	assertSafePureAscii(relHtml, 'rel-consumer-empty');
	assert.equal(ciHtml.includes('PR #73 Open Rails (v2.6.0)'), true);
	assert.equal(relHtml.includes('PR #73 Open Rails (v2.6.0)'), true);
	assert.equal(relHtml.includes('Release checks'), true);
	assert.equal(relHtml.includes('Not measured'), true);
	assert.equal(relHtml.includes('Time in Release'), true);
	assert.equal(relHtml.includes('Recall (K198)'), true);
	assert.equal(relHtml.includes('Not applicable'), true);
	assert.equal(relHtml.includes('Post-merge verification'), true);
	assert.equal(relHtml.includes('[GAP]'), false);
	assert.equal(relHtml.includes('Pre-merge Step 6 &amp; closeout'), false);
});

// why: guards the owner's locked v2.7.0 contract: v2.7.0 dashboard contract
test('renderReleaseTab renders full Kit release data, Recall facts, collapsed stages, and unconfirmed handoff alert', () => {
	const snap = {
		pr: { number: 73, title: 'Open Rails (v2.6.0)' },
		release: {
			isKitRepo: true,
			checksPassed: 11,
			checksTotal: 14,
			checksSub: 'Waiting: local PC & workbench',
			checkSteps: [
				{ label: 'Base checks (5 of 5)', status: 'passed' },
				{ label: 'Local PC release verify (4 of 7)', status: 'active' },
			],
			elapsedLabel: '24m',
			elapsedSub: 'Post-merge verification',
			recall: {
				applicable: true,
				passed: 17,
				total: 17,
				preflight: 'Auth & Quota OK',
				facts: [
					'Preflight: Auth & Quota OK',
					'17 of 17 behavior parity checks',
					'CI tree reused ($0.42)',
				],
			},
			postmerge: {
				passed: 11,
				total: 14,
				elapsedLabel: '11m',
				rows: [
					{ title: 'Local PC release verify', count: '4 of 7', status: 'active', stateLabel: 'Verifying' },
					{ title: 'Base release & plugin checks', count: '11 of 11', status: 'passed', stateLabel: 'Passed' },
				],
			},
			ownerTag: {
				tag: 'v2.6.0',
				elapsedLabel: '8m',
				summary: 'Owner approved tag v2.6.0 and published release notes.',
			},
			preMergeStep6: {
				passed: 9,
				total: 9,
				elapsedLabel: '5m',
				summary: 'All 9 pre-merge checks plus Cross-Family Step 6 passed.',
			},
			rolloverItems: [
				{ id: 'K418', title: 'Build record limits refresh', confirmed: true, destination: 'hub-state', targetBuild: 'v2.6.1' },
				{ id: 'K421', title: 'High-tier hook crash logging', confirmed: false, destination: 'hub-state', targetBuild: 'v2.6.1' },
			],
		},
	};
	const html = renderReleaseTab(snap);
	assertSafePureAscii(html, 'rel-kit-full');
	assert.equal(html.includes('PR #73 Open Rails (v2.6.0)'), true);
	assert.equal(html.includes('11 of 14 passed'), true);
	assert.equal(html.includes('24m'), true);
	assert.equal(html.includes('Recall (K198)'), true);
	assert.equal(html.includes('17 of 17 passed'), true);
	assert.equal(html.includes('Auth &amp; Quota OK'), true);
	assert.equal(html.includes('Post-merge verification'), true);
	assert.equal(html.includes('Local PC release verify'), true);
	assert.equal(html.includes('Owner tag &amp; release'), true);
	assert.equal(html.includes('v2.6.0'), true);
	assert.equal(html.includes('Pre-merge Step 6 &amp; closeout'), true);
	assert.equal(html.includes('9 of 9 checks'), true);
	assert.equal(html.includes('Cleanup &amp; rolled over items'), true);
	assert.equal(html.includes('K418'), true);
	assert.equal(html.includes('K421'), true);
	assert.equal(html.includes('handoff-unconfirmed'), true);
});

// why: guards the owner's locked v2.7.0 contract: v2.7.0 dashboard contract
test('renderReleaseTab renders Consumer 5-check cap and escapes XSS payloads', () => {
	const html = renderReleaseTab({
		pr: { number: 12, title: '<script>x()</script>' },
		release: {
			isKitRepo: false,
			checksPassed: 5,
			checksTotal: 5,
			rolloverItems: [
				{ id: 'R<1>', title: '<svg onload=alert(1)>', confirmed: false },
			],
		},
	});
	assertSafePureAscii(html, 'rel-xss');
	assert.equal(html.includes('5 of 5 passed'), true);
	assert.equal(html.includes('Not applicable'), true);
	assert.equal(html.includes('<script>'), false);
	assert.equal(html.includes('&lt;script&gt;'), true);
	assert.equal(html.includes('<svg '), false);
	assert.equal(html.includes('&lt;svg '), true);
	assert.equal(html.includes('handoff-unconfirmed'), true);
});

// why: guards the owner's locked v2.7.1 contract: V271 U4 T4-1..T4-4: Release tab visual & interactive parity (8px roll-bar, zero [GAP], 0px-shift floating dropdowns, green tint + pure-ASCII checkmark on done bars)
test('renderReleaseTab enforces T4-1..T4-4 visual and interactive parity', () => {
	const snap = {
		pr: { number: 73, title: 'Open Rails (v2.6.0)' },
		release: {
			isKitRepo: true,
			checksPassed: 11,
			checksTotal: 14,
			checksSub: 'Waiting: local PC & workbench',
			checkSteps: [
				{ label: 'Base checks (5 of 5)', status: 'passed' },
				{ label: 'Local PC release verify (4 of 7)', status: 'active' },
				{ label: 'Workbench audit & final re-run', status: 'pending' },
			],
			elapsedLabel: '24m',
			recall: {
				applicable: true,
				passed: 17,
				total: 17,
				preflight: 'Auth & Quota OK',
				facts: [
					'Preflight: Auth & Quota OK',
					'17 of 17 behavior parity checks',
				],
			},
			ownerTag: {
				tag: 'v2.6.0',
				elapsedLabel: '8m',
				summary: 'Owner approved tag v2.6.0.',
			},
			preMergeStep6: {
				passed: 9,
				total: 9,
				elapsedLabel: '5m',
				summary: 'All 9 pre-merge checks passed.',
			},
			rolloverItems: [
				{ id: 'K418', title: 'Build record limits refresh', confirmed: true, destination: 'hub-state' },
			],
		},
	};
	const html = renderReleaseTab(snap);
	assertSafePureAscii(html, 'rel-u4-parity');
	assert.equal(html.includes('999px'), false, 'must not use border-radius: 999px');

	// T4-1: .roll-bar font-size: 8px
	assert.match(html, /<details class="roll-bar"[^>]*style="[^"]*font-size:\s*8px;?/);

	// T4-2: No leaked [GAP] literal when postmerge is absent; clean Not measured instead
	assert.equal(html.includes('[GAP]'), false, 'must not leak [GAP] literal');
	assert.equal(html.includes('Not measured'), true);

	// T4-3: Inline 0px-top-strip-shift expandable panels (never position:absolute covering Post-merge verification)
	assert.match(html, /<details class="stat-btn rel-checks-details"[^>]*><summary class="stat-summary">/);
	assert.match(
		html,
		/<div class="inline-panel" data-panel="release-checks" style="display:grid;grid-template-columns:repeat\(2,minmax\(0,1fr\)\);gap:4px 12px;padding:7px 9px;" hidden>/,
	);
	assert.match(html, /<details class="stat-btn recall-details"[^>]*><summary class="stat-summary">/);
	assert.match(
		html,
		/<div class="inline-panel" data-panel="recall-k198" style="display:grid;grid-template-columns:repeat\(2,minmax\(0,1fr\)\);gap:4px 12px;padding:7px 9px;" hidden>/,
	);
	assert.equal(html.includes('position:absolute'), false, 'Release inline panels must expand in flow without covering Post-merge');

	// T4-4: Green tint + pure-ASCII &#10003; on Owner tag & Step 6 done bars
	assert.match(
		html,
		/<details class="stage-done" data-stage="owner-tag" style="[^"]*background:\s*rgba\(76,\s*195,\s*138,\s*0\.06\);[^"]*border:\s*1px solid rgba\(76,\s*195,\s*138,\s*0\.22\);/,
	);
	assert.match(
		html,
		/<span[^>]*color:\s*var\(--green\)[^>]*>&#10003; Owner tag &amp; release<\/span>/,
	);
	assert.match(
		html,
		/<details class="stage-done" data-stage="pre-merge-step6" style="[^"]*background:\s*rgba\(76,\s*195,\s*138,\s*0\.06\);[^"]*border:\s*1px solid rgba\(76,\s*195,\s*138,\s*0\.22\);/,
	);
	assert.match(
		html,
		/<span[^>]*color:\s*var\(--green\)[^>]*>&#10003; Pre-merge Step 6 &amp; closeout<\/span>/,
	);
});
