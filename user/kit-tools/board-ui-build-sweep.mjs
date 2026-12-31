// V270-DASHBOARD (v2.7.0) Unit U5: Tab 1 (Build) and Tab 2 (Sweep v5) renderers.
// Pure ASCII, read-only HTML rendering, zero external URLs, zero mutation forms.

import { escHtml } from './board-ui-shell.mjs';

export const MAX_LANES = 4;
export const rollbackLatchPath = null;

const SWEEP_STEPS = Object.freeze([
	Object.freeze({ id: 1, label: '1. Setup', title: 'Setup' }),
	Object.freeze({ id: 2, label: '2. Review', title: 'Review' }),
	Object.freeze({ id: 3, label: '3. Sort', title: 'Sort' }),
	Object.freeze({ id: 4, label: '4. Fix', title: 'Fix' }),
	Object.freeze({ id: 5, label: '5. Final check', title: 'Final check' }),
]);

const PRE_CI_CHECKS = Object.freeze([
	'Failing-first tests',
	'Verify quick and coherence',
	'Report audit',
	'Outcome receipt',
	'Pre-PR Step-6 gate',
]);

const REVIEWER_GROUPS = Object.freeze(['Security', 'Fresh-eyes', 'Test quality']);

function toAscii(text) {
	return String(text ?? '').replace(/[^\x20-\x7E]/g, ' ');
}

function safeText(value) {
	return escHtml(toAscii(value));
}

function normalizeLanes(snapshot) {
	const raw = Array.isArray(snapshot?.lanes)
		? snapshot.lanes
		: Array.isArray(snapshot?.streams?.build?.lanes)
			? snapshot.streams.build.lanes
			: [];
	const lanes = [];
	for (let i = 0; i < MAX_LANES; i += 1) {
		const item = raw[i];
		if (item && typeof item === 'object') {
			const units = Array.isArray(item.units) ? item.units.filter(Boolean) : [];
			lanes.push({ id: item.id || i + 1, label: `Lane ${i + 1}`, units });
		} else {
			lanes.push({ id: i + 1, label: `Lane ${i + 1}`, units: [] });
		}
	}
	return lanes;
}

function extractStageDetails(snapshot) {
	const details = [];
	const seen = new Set();
	const push = (val) => {
		if (typeof val !== 'string') return;
		const trimmed = val.trim();
		if (!trimmed || seen.has(trimmed)) return;
		seen.add(trimmed);
		details.push(trimmed);
	};

	push(snapshot?.summary?.latestStage?.detail);
	push(snapshot?.summary?.buildStage?.detail);
	push(snapshot?.summary?.stageDetail);
	push(snapshot?.summary?.latestStageDetail);
	push(snapshot?.streams?.build?.stageDetail);
	push(snapshot?.streams?.build?.detail);

	const eventArrays = [
		snapshot?.summary?.events,
		snapshot?.summary?.recentEvents,
		snapshot?.streams?.build?.events,
		snapshot?.events,
	];
	for (const arr of eventArrays) {
		if (!Array.isArray(arr)) continue;
		for (const ev of arr) {
			if (!ev || typeof ev !== 'object') continue;
			if (ev.kind === 'build-stage' || ev.type === 'build-stage') {
				push(ev.detail);
			}
		}
	}
	return details;
}

function renderRolloverArrow() {
	return (
		'<div class="lane-roll" aria-hidden="true">' +
		'<svg width="10" height="12" viewBox="0 0 10 12" fill="none">' +
		'<line x1="5" y1="0" x2="5" y2="8" stroke="#b8944c" stroke-width="1.2"/>' +
		'<polyline points="2,6 5,10 8,6" stroke="#b8944c" stroke-width="1.2" fill="none"/>' +
		'</svg>' +
		'<span class="lane-roll-txt">-&gt;</span>' +
		'</div>'
	);
}

function renderUnitCard(unit) {
	const id = safeText(unit.id || 'unit');
	const title = safeText(unit.title || 'Untitled unit');
	const rawStatus = typeof unit.status === 'string' ? unit.status.toLowerCase() : 'pending';
	const status = rawStatus === 'done' || rawStatus === 'active' || rawStatus === 'held' ? rawStatus : 'pending';
	const wave = typeof unit.wave === 'string' && unit.wave.trim()
		? `<span class="wave-tag num">${safeText(unit.wave.trim())}</span>`
		: '';
	const statusTxt = status === 'done' ? 'OK' : status === 'active' ? 'Run' : status === 'held' ? 'Hold' : 'Wait';
	return (
		`<div class="unit-card is-${status}" data-unit-id="${id}">` +
		`<div class="unit-top"><span class="unit-id num">${id}</span>${wave}<span class="unit-st num">${statusTxt}</span></div>` +
		`<div class="unit-title">${title}</div>` +
		`</div>`
	);
}

export function renderBuildTab(snapshot, opts = {}) {
	const snap = snapshot && typeof snapshot === 'object' ? snapshot : {};
	const mode = opts && opts.mode === 'dev' ? 'dev' : 'simple';
	const lanes = normalizeLanes(snap);
	let totalUnits = 0;
	let doneUnits = 0;
	for (const lane of lanes) {
		for (const u of lane.units) {
			totalUnits += 1;
			if (u.status === 'done') doneUnits += 1;
		}
	}

	const stageDetails = extractStageDetails(snap);
	const stageBannerHtml = stageDetails.length > 0
		? `<div class="build-stage-note" data-build-stage-detail="true">` +
			stageDetails.map((d) => `<span class="build-stage-item">${safeText(d)}</span>`).join(' ') +
			`</div>`
		: '';

	const emptyBannerHtml = totalUnits === 0
		? '<div class="build-wait" data-build-waiting="true">Waiting for first Stage 0 event</div>'
		: '';

	const lanesHtml = lanes
		.map((lane) => {
			const chain = lane.units.length === 0
				? '<div class="lane-empty">Idle lane</div>'
				: lane.units
					.map((unit, idx) => (idx > 0 ? renderRolloverArrow() : '') + renderUnitCard(unit))
					.join('');
			return (
				`<div class="build-lane" data-lane="${lane.id}">` +
				`<div class="lane-h"><span>${safeText(lane.label)}</span><span class="num">${lane.units.length}</span></div>` +
				`<div class="lane-chain">${chain}</div>` +
				`</div>`
			);
		})
		.join('');

	return (
		`<section class="col-box build-panel" data-tab-panel="build" data-mode="${mode}" aria-label="Build lanes">` +
		`<div class="col-h"><span>Build lanes</span><span class="num">Units: ${doneUnits} of ${totalUnits} done</span></div>` +
		`${stageBannerHtml}` +
		`${emptyBannerHtml}` +
		`<div class="build-lanes-grid" data-max-lanes="${MAX_LANES}">${lanesHtml}</div>` +
		`</section>`
	);
}

function resolveSweepData(snapshot) {
	if (snapshot?.streams?.sweep && typeof snapshot.streams.sweep === 'object') {
		return snapshot.streams.sweep;
	}
	if (snapshot?.sweep && typeof snapshot.sweep === 'object') {
		return snapshot.sweep;
	}
	return {};
}

function renderInfoPopover(stepId, text) {
	return (
		`<details class="sw-info" data-info-popover="${stepId}">` +
		`<summary class="sw-info-btn" aria-label="Step info">?</summary>` +
		`<div class="popover sw-info-pop">${safeText(text)}</div>` +
		`</details>`
	);
}

function renderSweepReviewers(sweep) {
	const reviewers = Array.isArray(sweep.reviewers) ? sweep.reviewers.filter(Boolean) : [];
	if (reviewers.length === 0) {
		return REVIEWER_GROUPS.map((group) =>
			`<details class="sw-group" data-reviewer-group="${safeText(group)}">` +
			`<summary class="sw-group-h"><span>${safeText(group)}</span><span class="num">Not measured</span></summary>` +
			`<div class="sw-group-body"><div class="sw-empty">Waiting for reviewer reports</div></div>` +
			`</details>`
		).join('');
	}
	return REVIEWER_GROUPS.map((group) => {
		const list = reviewers.filter((r) => String(r.group || '').toLowerCase() === group.toLowerCase());
		const rows = list.length === 0
			? '<div class="sw-empty">No reviewers assigned</div>'
			: list.map((r, idx) => {
				const rid = safeText(r.id || `rev-${idx + 1}`);
				const rname = safeText(r.name || 'Reviewer');
				const rstatus = r.status === 'done' ? 'OK' : r.status === 'active' ? 'Run' : 'Wait';
				const rfind = typeof r.findings === 'number' && Number.isFinite(r.findings)
					? `${r.findings} found`
					: 'Not measured';
				return (
					`<details class="sw-rev-row" data-reviewer-id="${rid}">` +
					`<summary class="sw-rev-sum"><span>${rname}</span><span class="num">${rstatus}</span></summary>` +
					`<div class="sw-rev-det"><span class="num">${safeText(rfind)}</span></div>` +
					`</details>`
				);
			}).join('');
		return (
			`<details class="sw-group" data-reviewer-group="${safeText(group)}" open>` +
			`<summary class="sw-group-h"><span>${safeText(group)}</span><span class="num">${list.length}</span></summary>` +
			`<div class="sw-group-body">${rows}</div>` +
			`</details>`
		);
	}).join('');
}

function renderSweepSortFunnel(sort) {
	const s = sort && typeof sort === 'object' ? sort : {};
	const fmt = (v) => (typeof v === 'number' && Number.isFinite(v) ? String(v) : 'Not measured');
	const sorterModel = typeof s.sorterModel === 'string' && s.sorterModel.trim()
		? safeText(s.sorterModel.trim())
		: 'Not measured';
	return (
		`<div class="sw-funnel" data-sweep-funnel="true">` +
		`<div class="fn-box"><span class="fn-k">Found</span><span class="fn-v num">${safeText(fmt(s.found))}</span></div>` +
		`<div class="fn-box"><span class="fn-k">Duplicates</span><span class="fn-v num">${safeText(fmt(s.duplicates))}</span></div>` +
		`<div class="fn-box"><span class="fn-k">Real</span><span class="fn-v num">${safeText(fmt(s.real))}</span></div>` +
		`<div class="fn-box"><span class="fn-k">Deferred</span><span class="fn-v num">${safeText(fmt(s.deferred))}</span></div>` +
		`</div>` +
		`<div class="sw-sort-meta"><span>Sorter model</span><span class="num">${sorterModel}</span></div>`
	);
}

function renderSweepFixLanes(sweep) {
	const raw = Array.isArray(sweep.fixLanes) ? sweep.fixLanes : [];
	const lanes = [];
	for (let i = 0; i < 3; i += 1) {
		const item = raw[i];
		if (item && typeof item === 'object') {
			lanes.push({
				id: item.id || i + 1,
				title: item.title || `Lane ${i + 1}`,
				resolved: Array.isArray(item.resolved) ? item.resolved.filter(Boolean) : [],
				active: item.active && typeof item.active === 'object' ? item.active : null,
				pending: Array.isArray(item.pending) ? item.pending.filter(Boolean) : [],
			});
		} else {
			lanes.push({ id: i + 1, title: `Lane ${i + 1}`, resolved: [], active: null, pending: [] });
		}
	}
	return (
		`<div class="sw-fix-grid" data-fix-lanes="3">` +
		lanes.map((lane) => {
			const doneItems = lane.resolved
				.map((r) => `<div class="fl-done-row">${safeText(r.title || r.id || 'Resolved item')}</div>`)
				.join('');
			const doneStack = (
				`<details class="fl-done-pill sweep-done-beat" data-resolved-count="${lane.resolved.length}">` +
				`<summary class="fl-done-top"><span>OK ${lane.resolved.length} resolved</span><span class="num">Stack</span></summary>` +
				`<div class="fl-done-list">${doneItems || '<div class="sw-empty">None yet</div>'}</div>` +
				`</details>`
			);
			const activeHtml = lane.active
				? `<div class="fl-item is-act sweep-done-beat"><div class="fli-title">${safeText(lane.active.title || lane.active.id || 'Active fix')}</div><div class="fli-sub">In progress</div></div>`
				: '';
			const pendHtml = lane.pending
				.map((p) => `<div class="fl-item is-pend"><div class="fli-title">${safeText(p.title || p.id || 'Pending fix')}</div><div class="fli-sub">Pending</div></div>`)
				.join('');
			return (
				`<div class="fl-col" data-fix-lane="${lane.id}">` +
				`<div class="fl-h"><span>${safeText(lane.title)}</span><span class="num">${lane.resolved.length} OK</span></div>` +
				`${doneStack}${activeHtml}${pendHtml}` +
				`</div>`
			);
		}).join('') +
		`</div>`
	);
}

function renderSweepChecks(sweep) {
	const list = Array.isArray(sweep.checks) ? sweep.checks.filter(Boolean) : [];
	return (
		`<div class="sw-checks" data-pre-ci-checks="5">` +
		PRE_CI_CHECKS.map((label) => {
			const match = list.find((c) => String(c.name || '').toLowerCase() === label.toLowerCase());
			const st = match && typeof match.status === 'string' ? match.status.toLowerCase() : 'missing';
			const stLabel = st === 'pass' || st === 'ok' ? 'OK' : st === 'fail' ? 'Fail' : st === 'pending' ? 'Pending' : 'Not measured';
			return (
				`<div class="sw-check-row is-${safeText(st)}">` +
				`<span>${safeText(label)}</span>` +
				`<span class="num">${safeText(stLabel)}</span>` +
				`</div>`
			);
		}).join('') +
		`</div>`
	);
}

export function renderSweepTab(snapshot, opts = {}) {
	const snap = snapshot && typeof snapshot === 'object' ? snapshot : {};
	const sweep = resolveSweepData(snap);
	const rawStep = Number(opts?.activeStep ?? sweep.activeStep ?? 1);
	const activeStep = rawStep >= 1 && rawStep <= 5 ? Math.floor(rawStep) : 1;

	const elapsed = typeof sweep.elapsed === 'string' && sweep.elapsed.trim() ? safeText(sweep.elapsed.trim()) : 'Not measured';
	const tokens = typeof sweep.tokens === 'string' && sweep.tokens.trim() ? safeText(sweep.tokens.trim()) : 'Not measured';
	const hasBlocking = typeof sweep.blocking === 'number' && Number.isFinite(sweep.blocking);
	const blockingTxt = hasBlocking ? `${sweep.blocking} blocking` : '0 blocking';

	const setup = sweep.setup && typeof sweep.setup === 'object' ? sweep.setup : {};
	const setupRoles = typeof setup.roles === 'number' ? String(setup.roles) : 'Not measured';
	const setupReviewers = typeof setup.reviewers === 'number' ? String(setup.reviewers) : 'Not measured';
	const setupSplit = typeof setup.splitLines === 'number' ? `${setup.splitLines} lines` : 'Not measured';
	const setupCap = typeof setup.callCap === 'number' ? `${setup.callCap} calls` : 'Not measured';

	const stepperHtml = SWEEP_STEPS.map((st) => {
		const isAct = st.id === activeStep;
		const cls = isAct ? 'sw-step is-active' : 'sw-step';
		const aria = isAct ? ' aria-current="step"' : '';
		return `<button type="button" class="${cls}" data-sweep-step="${st.id}"${aria}>${safeText(st.label)}</button>`;
	}).join('');

	const stepInfoMap = {
		1: 'Baseline and coherence check before splitting reviewer roles at 600 lines.',
		2: 'Independent blind reviewers grouped under Security, Fresh-eyes, and Test quality.',
		3: 'Cross-family sorter merges duplicates and confirms real blocking items.',
		4: 'Three file-disjoint fix lanes with 3-beat completion motion (prefers-reduced-motion respected).',
		5: 'Exact five pre-CI checks required before opening or updating the PR.',
	};

	const activeMeta = SWEEP_STEPS[activeStep - 1];

	return (
		`<section class="col-box sweep-panel" data-tab-panel="sweep" aria-label="Pre-PR Sweep">` +
		`<div class="sw-anchor" data-sweep-anchor="true">` +
		`<span class="sw-anchor-t"><strong>Pre-PR Sweep</strong></span>` +
		`<span class="sw-anchor-m num">${elapsed}</span>` +
		`<span class="sw-anchor-m num">${tokens}</span>` +
		`<button type="button" class="sw-blocking-btn num" data-sweep-blocking="true">${safeText(blockingTxt)}</button>` +
		`</div>` +
		`<div class="sw-stepper" role="tablist" aria-label="Sweep steps">${stepperHtml}</div>` +
		`<div class="sw-body scroll-y" data-sweep-body="${activeStep}">` +
		`<div class="sw-subhead">` +
		`<span>${safeText(activeMeta.title)}</span>` +
		`${renderInfoPopover(activeStep, stepInfoMap[activeStep])}` +
		`</div>` +
		`<div class="sw-stage-sec" data-sweep-panel="1">` +
		`<div class="sw-kv-grid">` +
		`<div><span>Roles</span><span class="num">${safeText(setupRoles)}</span></div>` +
		`<div><span>Reviewers</span><span class="num">${safeText(setupReviewers)}</span></div>` +
		`<div><span>Auto-split</span><span class="num">${safeText(setupSplit)}</span></div>` +
		`<div><span>Call cap</span><span class="num">${safeText(setupCap)}</span></div>` +
		`</div>` +
		`</div>` +
		`<div class="sw-stage-sec" data-sweep-panel="2">${renderSweepReviewers(sweep)}</div>` +
		`<div class="sw-stage-sec" data-sweep-panel="3">${renderSweepSortFunnel(sweep.sort)}</div>` +
		`<div class="sw-stage-sec" data-sweep-panel="4">${renderSweepFixLanes(sweep)}</div>` +
		`<div class="sw-stage-sec" data-sweep-panel="5">${renderSweepChecks(sweep)}</div>` +
		`</div>` +
		`</section>`
	);
}
