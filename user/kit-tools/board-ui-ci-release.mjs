// V270-DASHBOARD (v2.7.0) Unit U6: Tab 3 (CI v2) and Tab 4 (Release) renderers.
// Pure ASCII, read-only HTML rendering, zero external URLs, zero mutation forms.

import { escHtml } from './board-ui-shell.mjs';

export const rollbackLatchPath = null;

export const MERGE_GATE_CHECKS = Object.freeze([
	'Auto-merge not paused',
	'PR ready & clean checkout',
	'Repo auto-merge settings on',
	'CI & branch protection green',
	'No protected file edits & hooks wired',
	'Pre-PR review sweep cleared',
	'PR description passes audit',
	'Clean history & test integrity',
	'Safe change class & green main',
]);

function toAscii(value) {
	return String(value ?? '').replace(/[^\x20-\x7E]/g, ' ');
}

function esc(value) {
	return escHtml(toAscii(value));
}

function formatUsd(value) {
	if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) return null;
	return `$${value.toFixed(2)}`;
}

function getCiData(snapshot) {
	if (snapshot?.ci && typeof snapshot.ci === 'object') return snapshot.ci;
	if (snapshot?.streams?.ci && typeof snapshot.streams.ci === 'object') return snapshot.streams.ci;
	return {};
}

function getReleaseData(snapshot) {
	if (snapshot?.release && typeof snapshot.release === 'object') return snapshot.release;
	if (snapshot?.streams?.release && typeof snapshot.streams.release === 'object') return snapshot.streams.release;
	return {};
}

function getPrInfo(snapshot) {
	const ci = getCiData(snapshot);
	const rawNumber = snapshot?.pr?.number ?? ci.prNumber ?? null;
	const number =
		typeof rawNumber === 'number' && Number.isFinite(rawNumber) && rawNumber > 0
			? Math.floor(rawNumber)
			: null;
	const title = String(snapshot?.pr?.title ?? ci.prTitle ?? '').trim();
	return { number, title };
}

function renderPrHeader(snapshot) {
	const { number, title } = getPrInfo(snapshot);
	if (!number) {
		return (
			'<div class="col-h ci-pr-header" data-pr-state="waiting">' +
			'<span>Waiting for PR</span>' +
			'</div>'
		);
	}
	const heading = title ? `PR #${number} ${title}` : `PR #${number}`;
	return (
		`<div class="col-h ci-pr-header" data-pr-number="${number}">` +
		`<span>${esc(heading)}</span>` +
		`</div>`
	);
}

function resolveMergeGateChecks(ci) {
	const mg = ci?.mergeGate;
	const provided = Array.isArray(mg?.checks) ? mg.checks : [];
	const byLabel = new Map();
	for (const item of provided) {
		if (item && typeof item.label === 'string') {
			byLabel.set(item.label.trim().toLowerCase(), Boolean(item.ok));
		}
	}
	return MERGE_GATE_CHECKS.map((label, idx) => {
		const key = label.toLowerCase();
		let ok = false;
		if (byLabel.has(key)) {
			ok = byLabel.get(key);
		} else if (provided[idx] && typeof provided[idx].ok === 'boolean') {
			ok = provided[idx].ok;
		}
		return { label, ok };
	});
}

function renderMergeGateCard(ci) {
	const checks = resolveMergeGateChecks(ci);
	const computedPassed = checks.filter((c) => c.ok).length;
	const rawPassed = ci?.mergeGate?.passed;
	const passed =
		typeof rawPassed === 'number' && Number.isFinite(rawPassed)
			? Math.max(0, Math.min(9, Math.floor(rawPassed)))
			: computedPassed;
	const firstMissing = checks.find((c) => !c.ok);
	const subText =
		passed === 9
			? 'All 9 checks met'
			: firstMissing
				? `Waiting: ${firstMissing.label}`
				: 'Waiting for checks';
	return (
		'<details class="stat-btn mg-details" data-card="merge-gate">' +
		'<summary class="stat-summary">' +
		'<div class="st-k"><span>Merge gate</span></div>' +
		`<div class="st-v num">${passed} of 9 met</div>` +
		`<div class="st-s">${esc(subText)}</div>` +
		'</summary>' +
		'</details>'
	);
}

function renderMergeGatePanel(ci) {
	const checks = resolveMergeGateChecks(ci);
	const listHtml = checks
		.map((c, idx) => {
			const cls = c.ok ? 'mg-item' : 'mg-item is-miss';
			const mark = c.ok ? '&#10003;' : 'x';
			const markColor = c.ok ? 'var(--green)' : 'var(--red)';
			const spanFull = idx === checks.length - 1 ? 'grid-column:1/-1;' : '';
			const missStyle = c.ok ? '' : 'color:var(--ink);font-weight:600;';
			return (
				`<div class="${cls}" style="justify-content:flex-start;align-items:center;gap:5px;${missStyle}${spanFull}">` +
				`<span class="num" style="color:${markColor};flex-shrink:0;">${mark}</span>` +
				`<span>${idx + 1}. ${esc(c.label)}</span>` +
				'</div>'
			);
		})
		.join('');
	return `<div class="mg-panel" data-panel="merge-gate" hidden>${listHtml}</div>`;
}

const ACTIVE_ROUND_STATUSES = new Set([
	'active',
	'running',
	'in_progress',
	'in-progress',
	'pending',
	'diagnosing',
	'fixing',
]);

const DONE_ROUND_STATUSES = new Set([
	'done',
	'complete',
	'completed',
	'passed',
	'fixed',
	'closed',
	'green',
]);

function normalizeRound(raw, fallbackNumber) {
	const rawNum = raw.number ?? raw.round;
	const number =
		typeof rawNum === 'number' && Number.isFinite(rawNum) && rawNum > 0
			? Math.floor(rawNum)
			: fallbackNumber;
	return {
		number,
		elapsedLabel: raw.elapsedLabel ?? raw.elapsed ?? null,
		costUsd: raw.costUsd,
		checks: Array.isArray(raw.checks) ? raw.checks : [],
		failedCount: raw.failedCount,
		summary: raw.summary,
		status: String(raw.status ?? raw.state ?? '').trim().toLowerCase(),
		active: raw.active === true,
		completed: raw.completed === true,
	};
}

function resolveCiRounds(ci) {
	const rawRounds = Array.isArray(ci?.rounds)
		? ci.rounds.filter((r) => r && typeof r === 'object')
		: [];
	const explicitActive =
		ci?.activeRound && typeof ci.activeRound === 'object'
			? normalizeRound(ci.activeRound, 1)
			: null;
	const explicitPrior = Array.isArray(ci?.priorRounds)
		? ci.priorRounds.filter((r) => r && typeof r === 'object').map((r, i) => normalizeRound(r, i + 1))
		: [];
	const explicitCompleted = Array.isArray(ci?.completedRounds)
		? ci.completedRounds
				.filter((r) => r && typeof r === 'object')
				.map((r, i) => normalizeRound(r, i + 1))
		: [];

	let activeRound = explicitActive;
	let priorRounds = explicitPrior.length > 0 ? explicitPrior : explicitCompleted;

	if (rawRounds.length > 0) {
		const normalized = rawRounds.map((r, i) => normalizeRound(r, i + 1));
		if (!activeRound) {
			const markedActive = normalized.filter(
				(r) => r.active || ACTIVE_ROUND_STATUSES.has(r.status),
			);
			if (markedActive.length > 0) {
				activeRound = markedActive.reduce((a, b) => (b.number >= a.number ? b : a));
			} else {
				const allExplicitDone = normalized.every(
					(r) => r.completed || DONE_ROUND_STATUSES.has(r.status),
				);
				if (!allExplicitDone) {
					activeRound = normalized.reduce((a, b) => (b.number >= a.number ? b : a));
				}
			}
		}
		if (priorRounds.length === 0) {
			priorRounds = normalized.filter((r) => r !== activeRound && (!activeRound || r.number !== activeRound.number));
		}
	}

	const roundsCount =
		typeof ci?.roundsCount === 'number' && Number.isFinite(ci.roundsCount) && ci.roundsCount >= 0
			? Math.floor(ci.roundsCount)
			: rawRounds.length > 0
				? rawRounds.length
				: activeRound || priorRounds.length > 0
					? (activeRound ? 1 : 0) + priorRounds.length
					: null;

	return { activeRound, priorRounds, roundsCount };
}

function renderActiveRound(round) {
	if (!round || typeof round !== 'object') {
		return (
			'<div class="round-box" data-round-state="waiting">' +
			'<div class="round-head">' +
			'<span>Active round</span>' +
			'<div class="round-meta num"><span>Not measured</span></div>' +
			'</div>' +
			'<div class="c-empty">Waiting for CI checks</div>' +
			'</div>'
		);
	}
	const num =
		typeof round.number === 'number' && Number.isFinite(round.number) && round.number > 0
			? Math.floor(round.number)
			: 1;
	let roundClass = 'round-box';
	if (num >= 4) roundClass += ' round-crit';
	else if (num === 3) roundClass += ' round-watch';

	const elapsed = round.elapsedLabel ? esc(round.elapsedLabel) : 'Not measured';
	const costStr = formatUsd(round.costUsd);
	const costHtml = costStr ? `<span>${esc(costStr)}</span>` : '<span>Not measured</span>';

	const checks = Array.isArray(round.checks) ? round.checks.filter(Boolean) : [];
	const rowsHtml =
		checks.length === 0
			? '<div class="c-empty">No checks reported yet</div>'
			: checks
					.map((c, idx) => {
						const status = String(c.status || c.state || 'check').toLowerCase();
						let badgeHtml = '<span class="c-kind">Check</span>';
						let stateColor = 'var(--muted)';
						let statePrefix = '';
						let stateWeight = '500';
						if (status === 'failed' || status === 'error') {
							badgeHtml = '<span class="ex-badge red">Failed</span>';
							stateColor = 'var(--blue)';
							stateWeight = '600';
						} else if (status === 'flake' || status === 'retried') {
							badgeHtml = '<span class="ex-badge gold">Flake</span>';
							stateColor = 'var(--green)';
							statePrefix = '&#10003; ';
						} else if (status === 'passed' || status === 'green' || status === 'ok') {
							stateColor = 'var(--green)';
							statePrefix = '&#10003; ';
						}
						const title = esc(c.title || c.name || `Check ${idx + 1}`);
						const time = c.time || c.duration || c.elapsedLabel ? esc(c.time || c.duration || c.elapsedLabel) : '-';
						const rawState =
							c.stateLabel ||
							c.conclusion ||
							(status === 'passed' || status === 'green' || status === 'ok'
								? 'Passed'
								: status === 'flake' || status === 'retried'
									? 'Retried'
									: status === 'failed' || status === 'error'
										? 'Failed'
										: 'Running');
						const stateLabel = esc(rawState);
						const detail = c.detail ? `<div class="c-detail">${esc(c.detail)}</div>` : '';
						return (
							`<div class="c-row" data-check-status="${esc(status)}" style="flex-direction:column;gap:4px;">` +
							'<div class="c-main" style="display:grid;grid-template-columns:48px minmax(0,1fr) 48px 64px;align-items:center;gap:7px;width:100%;">' +
							`<span>${badgeHtml}</span>` +
							`<span class="c-title" style="white-space:nowrap;overflow:hidden;text-overflow:ellipsis;">${title}</span>` +
							`<span class="num" style="font-size:8px;color:var(--dim);text-align:right;">${time}</span>` +
							`<span style="font-size:8.5px;text-align:right;color:${stateColor};font-weight:${stateWeight};">${statePrefix}${stateLabel}</span>` +
							'</div>' +
							`${detail}` +
							'</div>'
						);
					})
					.join('');

	return (
		`<div class="${roundClass}" data-round="${num}">` +
		'<div class="round-head">' +
		`<span style="display:inline-flex;align-items:center;gap:6px;"><span class="dot" style="background:var(--blue);"></span>Round ${num} &#8226; Active</span>` +
		`<div class="round-meta num" style="display:flex;gap:10px;"><span>${elapsed}</span>${costHtml}</div>` +
		'</div>' +
		`${rowsHtml}` +
		'</div>'
	);
}

function renderPriorRounds(priorRounds) {
	const list = Array.isArray(priorRounds) ? priorRounds.filter(Boolean) : [];
	if (list.length === 0) return '';
	return list
		.map((r, idx) => {
			const num =
				typeof r.number === 'number' && Number.isFinite(r.number) && r.number > 0
					? Math.floor(r.number)
					: idx + 1;
			const failedCount =
				typeof r.failedCount === 'number' && Number.isFinite(r.failedCount)
					? Math.max(0, Math.floor(r.failedCount))
					: null;
			const headText =
				failedCount !== null
					? `Round ${num} - ${failedCount} failed, fixed`
					: `Round ${num} - Complete`;
			const metaParts = [];
			if (r.elapsedLabel) metaParts.push(esc(r.elapsedLabel));
			const costStr = formatUsd(r.costUsd);
			if (costStr) metaParts.push(esc(costStr));
			const metaText = metaParts.length > 0 ? metaParts.join(' / ') : 'Not measured';
			const summary = esc(r.summary || 'Prior round completed.');
			return (
				`<details class="round-done" data-prior-round="${num}">` +
				'<summary class="round-done-top">' +
				`<span style="color:var(--green);font-weight:600;">&#10003; ${esc(headText)}</span>` +
				`<span class="num" style="color:var(--dim);">${metaText}</span>` +
				'</summary>' +
				`<div class="round-done-body">${summary}</div>` +
				'</details>'
			);
		})
		.join('');
}

export function renderCiTab(snapshot, opts = {}) {
	void opts;
	const ci = getCiData(snapshot);
	const { activeRound, priorRounds, roundsCount } = resolveCiRounds(ci);
	const timeVal = ci.elapsedLabel ? esc(ci.elapsedLabel) : 'Not measured';
	const timeSub =
		roundsCount === null
			? 'No rounds yet'
			: `${roundsCount} ${roundsCount === 1 ? 'round' : 'rounds'} so far`;
	const fixCostStr = formatUsd(ci.fixCostUsd);
	const fixCostVal = fixCostStr ? esc(fixCostStr) : 'Not measured';
	const fixCostSub = fixCostStr ? 'Included in build cost' : 'Not measured';

	return (
		'<section class="col-box tab-ci" aria-label="CI">' +
		`${renderPrHeader(snapshot)}` +
		'<div class="top-strip">' +
		`${renderMergeGateCard(ci)}` +
		'<div class="stat-box" data-card="time-in-ci">' +
		'<div class="st-k"><span>Time in CI</span></div>' +
		`<div class="st-v num">${timeVal}</div>` +
		`<div class="st-s">${esc(timeSub)}</div>` +
		'</div>' +
		'<div class="stat-box" data-card="ci-fix-cost">' +
		'<div class="st-k"><span>CI fix cost</span></div>' +
		`<div class="st-v num">${fixCostVal}</div>` +
		`<div class="st-s">${esc(fixCostSub)}</div>` +
		'</div>' +
		'</div>' +
		'<div class="scroll-wrap"><div class="scroll-y">' +
		`${renderMergeGatePanel(ci)}` +
		`${renderActiveRound(activeRound)}` +
		`${renderPriorRounds(priorRounds)}` +
		'</div></div>' +
		'</section>'
	);
}

function renderReleaseChecksCard(rel, isKitRepo) {
	const defaultTotal = isKitRepo ? 14 : 5;
	const rawPassed = rel.checksPassed;
	const rawTotal = rel.checksTotal;
	const hasCount = typeof rawPassed === 'number' && Number.isFinite(rawPassed);
	const total =
		typeof rawTotal === 'number' && Number.isFinite(rawTotal) && rawTotal > 0
			? Math.floor(rawTotal)
			: defaultTotal;
	const valText = hasCount ? `${Math.max(0, Math.floor(rawPassed))} of ${total} passed` : 'Not measured';
	const subText = rel.checksSub ? esc(rel.checksSub) : isKitRepo ? 'Kit release checks' : 'Consumer base checks';
	const steps = Array.isArray(rel.checkSteps) ? rel.checkSteps.filter(Boolean) : [];
	const stepsHtml =
		steps.length === 0
			? '<div class="chk-item" style="justify-content:flex-start;gap:5px;">Not measured</div>'
			: steps
					.map((s) => {
						const st = String(s.status || '').toLowerCase();
						const cls = st === 'active' ? 'chk-item is-active' : 'chk-item';
						const mark = st === 'passed' ? '&#10003;' : st === 'active' ? '&#8226;' : 'o';
						const markColor =
							st === 'passed' ? 'var(--green)' : st === 'active' ? 'var(--blue)' : 'var(--dim)';
						const itemStyle =
							st === 'active'
								? 'justify-content:flex-start;gap:5px;color:var(--ink);font-weight:600;'
								: 'justify-content:flex-start;gap:5px;';
						return (
							`<div class="${cls}" style="${itemStyle}">` +
							`<span class="num" style="color:${markColor};flex-shrink:0;">${mark}</span>` +
							`<span>${esc(s.label || '')}</span>` +
							'</div>'
						);
					})
					.join('');
	return (
		'<details class="stat-btn rel-checks-details" data-card="release-checks">' +
		'<summary class="stat-summary">' +
		'<div class="st-k"><span>Release checks</span></div>' +
		`<div class="st-v num">${esc(valText)}</div>` +
		`<div class="st-s">${subText}</div>` +
		'</summary>' +
		'</details>'
	);
}

function renderReleaseChecksPanel(rel) {
	const steps = Array.isArray(rel.checkSteps) ? rel.checkSteps : [];
	const stepsHtml =
		steps.length === 0
			? '<div class="chk-item" style="justify-content:flex-start;gap:5px;">Not measured</div>'
			: steps
					.map((s) => {
						const label = typeof s === 'string' ? s : s && s.label ? s.label : 'Check';
						const ok = typeof s === 'object' && s !== null ? Boolean(s.ok) : true;
						const mark = ok ? '&#10003;' : 'x';
						const markColor = ok ? 'var(--green)' : 'var(--red)';
						return (
							`<div class="chk-item" style="justify-content:flex-start;gap:5px;">` +
							`<span class="num" style="color:${markColor};flex-shrink:0;">${mark}</span>` +
							`<span>${esc(label)}</span>` +
							'</div>'
						);
					})
					.join('');
	return `<div class="inline-panel" data-panel="release-checks" style="display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:4px 12px;padding:7px 9px;" hidden>${stepsHtml}</div>`;
}

function renderRecallCard(rel, isKitRepo) {
	const recall = rel.recall && typeof rel.recall === 'object' ? rel.recall : null;
	const applicable = Boolean(isKitRepo && recall && recall.applicable !== false);
	if (!applicable) {
		return (
			'<div class="stat-box" data-card="recall-k198" data-recall="na">' +
			'<div class="st-k"><span>Recall (K198)</span></div>' +
			'<div class="st-v num">Not applicable</div>' +
			'<div class="st-s">Non-graded or consumer build</div>' +
			'</div>'
		);
	}
	const hasCounts =
		typeof recall.passed === 'number' &&
		Number.isFinite(recall.passed) &&
		typeof recall.total === 'number' &&
		Number.isFinite(recall.total) &&
		recall.total > 0;
	const allPassed = hasCounts && Math.floor(recall.passed) >= Math.floor(recall.total);
	const valText = hasCounts
		? `${Math.max(0, Math.floor(recall.passed))} of ${Math.floor(recall.total)} passed`
		: 'Not measured';
	const valStyle = allPassed ? ' style="color:var(--green);"' : '';
	const subText = recall.preflight ? esc(recall.preflight) : 'Facts only';
	const facts = Array.isArray(recall.facts) ? recall.facts.filter(Boolean) : [];
	const factsHtml =
		facts.length === 0
			? '<div class="chk-item" style="justify-content:flex-start;gap:5px;">Not measured</div>'
			: facts
					.map(
						(f) =>
							'<div class="chk-item" style="justify-content:flex-start;gap:5px;">' +
							'<span class="num" style="color:var(--green);flex-shrink:0;">&#10003;</span>' +
							`<span>${esc(f)}</span>` +
							'</div>',
					)
					.join('');
	return (
		'<details class="stat-btn recall-details" data-card="recall-k198">' +
		'<summary class="stat-summary">' +
		'<div class="st-k"><span>Recall (K198)</span></div>' +
		`<div class="st-v num"${valStyle}>${esc(valText)}</div>` +
		`<div class="st-s">${subText}</div>` +
		'</summary>' +
		'</details>'
	);
}

function renderRecallPanel(rel, isKitRepo) {
	const recall = rel.recall && typeof rel.recall === 'object' ? rel.recall : null;
	const applicable = Boolean(isKitRepo && recall && recall.applicable !== false);
	if (!applicable) return '';
	const facts = Array.isArray(recall.facts) ? recall.facts.filter(Boolean) : [];
	const factsHtml =
		facts.length === 0
			? '<div class="chk-item" style="justify-content:flex-start;gap:5px;">Not measured</div>'
			: facts
					.map(
						(f) =>
							'<div class="chk-item" style="justify-content:flex-start;gap:5px;">' +
							'<span class="num" style="color:var(--green);flex-shrink:0;">&#10003;</span>' +
							`<span>${esc(f)}</span>` +
							'</div>',
					)
					.join('');
	return `<div class="inline-panel" data-panel="recall-k198" style="display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:4px 12px;padding:7px 9px;" hidden>${factsHtml}</div>`;
}

function renderPostmergeSection(rel, isKitRepo) {
	const pm = rel.postmerge && typeof rel.postmerge === 'object' ? rel.postmerge : null;
	if (!pm) {
		return (
			'<div class="stage-box" data-stage="postmerge" data-gap="true">' +
			'<div class="stage-head">' +
			'<span>Post-merge verification</span>' +
			'<div class="stage-meta num"><span>Not measured</span></div>' +
			'</div>' +
			'<div class="r-empty">Not measured</div>' +
			'</div>'
		);
	}
	const defaultTotal = isKitRepo ? 14 : 5;
	const total =
		typeof pm.total === 'number' && Number.isFinite(pm.total) && pm.total > 0
			? Math.floor(pm.total)
			: defaultTotal;
	const countText =
		typeof pm.passed === 'number' && Number.isFinite(pm.passed)
			? `${Math.max(0, Math.floor(pm.passed))} of ${total} passed`
			: 'Not measured';
	const elapsed = pm.elapsedLabel ? `${esc(pm.elapsedLabel)} elapsed` : 'Not measured';
	const rows = Array.isArray(pm.rows) ? pm.rows.filter(Boolean) : [];
	const rowsHtml =
		rows.length === 0
			? '<div class="r-empty">Not measured</div>'
			: rows
					.map((r) => {
						const title = esc(r.title || 'Verification step');
						const count = r.count ? esc(r.count) : '-';
						const stateLabel = esc(r.stateLabel || 'Pending');
						const status = esc(String(r.status || 'pending').toLowerCase());
						const isPassed = status === 'passed' || status === 'done' || status === 'ok';
						const isActive = status === 'active' || status === 'verifying' || status === 'running';
						const stateColor = isPassed ? 'var(--green)' : isActive ? 'var(--blue)' : 'var(--dim)';
						const stateWeight = isActive ? '600' : '500';
						const statePrefix = isPassed ? '&#10003; ' : '';
						return (
							`<div class="r-row" data-verify-status="${status}">` +
							'<div class="r-main" style="display:grid;grid-template-columns:minmax(0,1fr) 68px 66px;align-items:center;gap:7px;width:100%;">' +
							`<span class="r-title" style="white-space:nowrap;overflow:hidden;text-overflow:ellipsis;">${title}</span>` +
							`<span class="num" style="font-size:8px;color:var(--dim);text-align:right;">${count}</span>` +
							`<span style="font-size:8.5px;text-align:right;color:${stateColor};font-weight:${stateWeight};">${statePrefix}${stateLabel}</span>` +
							'</div>' +
							'</div>'
						);
					})
					.join('');
	return (
		'<div class="stage-box" data-stage="postmerge">' +
		'<div class="stage-head">' +
		'<span style="display:inline-flex;align-items:center;gap:6px;"><span class="dot" style="background:var(--blue);"></span>Post-merge verification</span>' +
		`<div class="stage-meta num" style="display:flex;gap:10px;"><span>${esc(countText)}</span><span>${elapsed}</span></div>` +
		'</div>' +
		`${rowsHtml}` +
		'</div>'
	);
}

function renderOwnerTagSection(rel) {
	const tag = rel.ownerTag && typeof rel.ownerTag === 'object' ? rel.ownerTag : null;
	const rightText = tag?.tag ? `${esc(tag.tag)} published` : 'Not measured';
	const elapsed = tag?.elapsedLabel ? ` / ${esc(tag.elapsedLabel)}` : '';
	const summary = esc(tag?.summary || 'Waiting for tag and release notes.');
	return (
		'<details class="stage-done" data-stage="owner-tag" style="background:rgba(76,195,138,0.06);border:1px solid rgba(76,195,138,0.22);">' +
		'<summary class="stage-done-top">' +
		'<span style="color:var(--green);font-weight:600;">&#10003; Owner tag &amp; release</span>' +
		`<span class="stage-done-r num">${rightText}${elapsed}</span>` +
		'</summary>' +
		`<div class="stage-done-body" style="color:var(--muted);border-top-color:rgba(76,195,138,0.18);">${summary}</div>` +
		'</details>'
	);
}

function renderPreMergeStep6Section(rel, isKitRepo) {
	if (!isKitRepo) return '';
	const pre = rel.preMergeStep6 && typeof rel.preMergeStep6 === 'object' ? rel.preMergeStep6 : null;
	const hasCounts =
		typeof pre?.passed === 'number' &&
		Number.isFinite(pre.passed) &&
		typeof pre?.total === 'number' &&
		Number.isFinite(pre.total);
	const countText = hasCounts
		? `${Math.max(0, Math.floor(pre.passed))} of ${Math.floor(pre.total)} checks`
		: 'Not measured';
	const elapsed = pre?.elapsedLabel ? ` / ${esc(pre.elapsedLabel)}` : '';
	const summary = esc(pre?.summary || 'Kit-only pre-merge Step 6 and closeout checks.');
	return (
		'<details class="stage-done" data-stage="pre-merge-step6" style="background:rgba(76,195,138,0.06);border:1px solid rgba(76,195,138,0.22);">' +
		'<summary class="stage-done-top">' +
		'<span style="color:var(--green);font-weight:600;">&#10003; Pre-merge Step 6 &amp; closeout</span>' +
		`<span class="stage-done-r num">${esc(countText)}${elapsed}</span>` +
		'</summary>' +
		`<div class="stage-done-body" style="color:var(--muted);border-top-color:rgba(76,195,138,0.18);">${summary}</div>` +
		'</details>'
	);
}

function renderRolloverFooter(rel) {
	const items = Array.isArray(rel.rolloverItems) ? rel.rolloverItems.filter(Boolean) : [];
	const unconfirmedCount = items.filter((item) => item.confirmed !== true).length;
	const confirmedCount = items.length - unconfirmedCount;
	const metaText =
		items.length === 0
			? '0 deferred'
			: `${confirmedCount} confirmed, ${unconfirmedCount} unconfirmed`;
	const rowsHtml =
		items.length === 0
			? '<div class="roll-row"><span>No rolled over items recorded.</span></div>'
			: items
					.map((item) => {
						const id = esc(item.id || 'item');
						const title = esc(item.title || 'Deferred item');
						const dest = item.destination ? esc(item.destination) : 'pending';
						const target = item.targetBuild ? ` (${esc(item.targetBuild)})` : '';
						if (item.confirmed === true) {
							return (
								`<div class="roll-row handoff-confirmed">` +
								`<span><strong>${id}</strong> ${title}</span>` +
								`<span class="num">Confirmed -> ${dest}${target}</span>` +
								'</div>'
							);
						}
						return (
							`<div class="roll-row handoff-unconfirmed">` +
							`<span><strong>${id}</strong> ${title}</span>` +
							`<span class="num">Awaiting receipt confirmation</span>` +
							'</div>'
						);
					})
					.join('');
	return (
		'<details class="roll-bar" data-stage="rollover" style="font-size:8px;">' +
		'<summary class="stage-done-top">' +
		'<span style="color:var(--ink);font-weight:600;">Cleanup &amp; rolled over items</span>' +
		`<span class="stage-done-r num">${esc(metaText)}</span>` +
		'</summary>' +
		`<div class="roll-body" style="font-size:8px;padding-top:4px;border-top:1px solid var(--hair);">${rowsHtml}</div>` +
		'</details>'
	);
}

export function renderReleaseTab(snapshot, opts = {}) {
	void opts;
	const rel = getReleaseData(snapshot);
	const isKitRepo = rel.isKitRepo === true;
	const timeVal = rel.elapsedLabel ? esc(rel.elapsedLabel) : 'Not measured';
	const timeSub = rel.elapsedSub ? esc(rel.elapsedSub) : 'Post-merge verification';

	return (
		'<section class="col-box tab-release" aria-label="Release">' +
		`${renderPrHeader(snapshot)}` +
		'<div class="top-strip">' +
		`${renderReleaseChecksCard(rel, isKitRepo)}` +
		'<div class="stat-box" data-card="time-in-release">' +
		'<div class="st-k"><span>Time in Release</span></div>' +
		`<div class="st-v num">${timeVal}</div>` +
		`<div class="st-s">${timeSub}</div>` +
		'</div>' +
		`${renderRecallCard(rel, isKitRepo)}` +
		'</div>' +
		'<div class="scroll-wrap"><div class="scroll-y">' +
		`${renderReleaseChecksPanel(rel)}` +
		`${renderRecallPanel(rel, isKitRepo)}` +
		`${renderPostmergeSection(rel, isKitRepo)}` +
		`${renderOwnerTagSection(rel)}` +
		`${renderPreMergeStep6Section(rel, isKitRepo)}` +
		`${renderRolloverFooter(rel)}` +
		'</div></div>' +
		'</section>'
	);
}
