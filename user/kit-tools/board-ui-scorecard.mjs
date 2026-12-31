// V270-DASHBOARD (v2.7.0) Unit U8: Tab 6 Scorecard and #228 Pt2 Section Report Card renderer.
// Pure ASCII, read-only HTML rendering, zero external URLs, zero mutation controls.
import { escHtml } from './board-ui-shell.mjs';

export const rollbackLatchPath = null;

/** Documented KPI equations matching build-totals.mjs (kept self-contained so UI modules never pull in CRITICAL build-totals.mjs). */
const KPI_EQUATIONS = Object.freeze({
	accuracy: Object.freeze({
		id: 'accuracy',
		label: 'Accuracy',
		unit: '%',
		goodDirection: 'higher',
		fields: Object.freeze(['firstPassPct', 'repPct', 'cleanRun', 'streak', 'contractFaults']),
		formula: 'firstPassPct != null ? firstPassPct : (repPct != null ? clamp(100 - repPct, 0, 100) : null)',
	}),
	time: Object.freeze({
		id: 'time',
		label: 'Time',
		unit: 'ms',
		goodDirection: 'lower',
		fields: Object.freeze(['elapsedMs']),
		formula: 'elapsedMs = max(at) - min(at) over >=2 scoped kit-events.jsonl ISO timestamps (computeTotals excludes build-stage; recordBuildRun unions stage + non-stage timestamps; null if <2)',
	}),
	cost: Object.freeze({
		id: 'cost',
		label: 'Cost',
		unit: 'usd',
		goodDirection: 'lower',
		fields: Object.freeze(['apiUsd', 'subEqUsd']),
		formula: 'totalUsd = hasCost ? round((apiUsd ?? 0) + (subEqUsd ?? 0)) : null; capPct = totalUsd != null ? round((totalUsd / costCapUsd) * 100) : null',
	}),
	drift: Object.freeze({
		id: 'drift',
		label: 'Drift',
		unit: 'count',
		goodDirection: 'lower',
		fields: Object.freeze(['exp']),
		formula: 'total = exp != null ? exp + driftFindings + driftAsks : (driftFindings + driftAsks > 0 ? driftFindings + driftAsks : null)',
	}),
});

const DEFAULT_STREAK_TARGET = 10;
const NOT_MEASURED = 'Not measured';

const STAGE_META = Object.freeze([
	Object.freeze({ key: 'build', label: 'Build' }),
	Object.freeze({ key: 'sweep', label: 'Sweep' }),
	Object.freeze({ key: 'ci', label: 'CI & Pushes' }),
	Object.freeze({ key: 'release', label: 'Release' }),
]);

function isObj(value) {
	return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function isNum(value) {
	return typeof value === 'number' && Number.isFinite(value);
}

function toAscii(text) {
	return String(text ?? '').replace(/[^\x20-\x7E]/g, ' ');
}

function esc(value) {
	return escHtml(toAscii(value));
}

function formatInt(value) {
	if (!isNum(value)) return NOT_MEASURED;
	return Math.round(value).toString().replace(/\B(?=(\d{3})+(?!\d))/g, ',');
}

function formatUsd(value) {
	if (!isNum(value)) return NOT_MEASURED;
	return `$${value.toFixed(2)}`;
}

function formatPct(value) {
	if (!isNum(value)) return NOT_MEASURED;
	const rounded = Math.round(value * 10) / 10;
	return `${rounded}%`;
}

function formatTokensCompact(value) {
	if (!isNum(value)) return NOT_MEASURED;
	if (value >= 1000) {
		return `${(value / 1000).toFixed(1)}K`;
	}
	return formatInt(value);
}

function formatPushes(count) {
	if (!isNum(count)) return NOT_MEASURED;
	const n = Math.max(0, Math.round(count));
	return n === 1 ? '1 push' : `${n} pushes`;
}

function stageDurationMin(row) {
	if (!isObj(row)) return null;
	if (isNum(row.elapsedMin)) return row.elapsedMin;
	if (isNum(row.durationMin)) return row.durationMin;
	if (isNum(row.durMin)) return row.durMin;
	return null;
}

function totalSpendOf(run) {
	if (!isObj(run)) return null;
	if (isNum(run.totalUsd)) return run.totalUsd;
	const hasApi = isNum(run.apiUsd);
	const hasSub = isNum(run.subEqUsd);
	if (!hasApi && !hasSub) return null;
	return (hasApi ? run.apiUsd : 0) + (hasSub ? run.subEqUsd : 0);
}

function formatHookSpeed(run) {
	if (!isObj(run)) return NOT_MEASURED;
	const hasP50 = isNum(run.hookP50);
	const hasP95 = isNum(run.hookP95);
	if (!hasP50 && !hasP95) return NOT_MEASURED;
	if (hasP50 && hasP95) {
		return `${Math.round(run.hookP50)}ms typical / ${Math.round(run.hookP95)}ms p95`;
	}
	if (hasP50) return `${Math.round(run.hookP50)}ms typical`;
	return `${Math.round(run.hookP95)}ms p95`;
}

function formatLinesChanged(run) {
	if (!isObj(run)) return NOT_MEASURED;
	const hasAdd = isNum(run.add);
	const hasDel = isNum(run.del);
	if (!hasAdd && !hasDel) {
		const hasCode = isNum(run.codeAdd);
		const hasTest = isNum(run.testAdd);
		if (!hasCode && !hasTest) return NOT_MEASURED;
		const sumAdd = (hasCode ? run.codeAdd : 0) + (hasTest ? run.testAdd : 0);
		return `+${formatInt(sumAdd)} / -0`;
	}
	return `+${formatInt(hasAdd ? run.add : 0)} / -${formatInt(hasDel ? run.del : 0)}`;
}

function renderPrHeader(snapshot) {
	const pr = isObj(snapshot && snapshot.pr) ? snapshot.pr : null;
	const branch = snapshot && typeof snapshot.branch === 'string' && snapshot.branch.trim()
		? snapshot.branch.trim()
		: '';
	const titleParts = [];
	if (pr && pr.number !== null && pr.number !== undefined && String(pr.number).trim() !== '') {
		titleParts.push(`PR #${String(pr.number).trim()}`);
	}
	if (pr && typeof pr.title === 'string' && pr.title.trim()) {
		titleParts.push(pr.title.trim());
	} else if (titleParts.length === 0 && branch) {
		titleParts.push(branch);
	}
	const heading = titleParts.length > 0 ? titleParts.join(' ') : 'Scorecard';
	const rightText = branch && titleParts.length > 0 && pr && pr.title ? branch : 'Base parity';
	return (
		'<div class="col-h">' +
		`<span>${esc(heading)}</span>` +
		`<span class="num">${esc(rightText)}</span>` +
		'</div>'
	);
}

function renderCleanRunItems(sc) {
	if (sc && sc.cleanRun === true) {
		return (
			'<div class="chk-item"><span><span style="color:var(--ok);">&#10003;</span> Build step completed</span></div>' +
			'<div class="chk-item"><span><span style="color:var(--ok);">&#10003;</span> 0 files added mid-build</span></div>'
		);
	}
	if (sc && sc.cleanRun === false) {
		return (
			'<div class="chk-item"><span><span style="color:var(--warn);">&#33;</span> Clean run criteria not met</span></div>' +
			'<div class="chk-item"><span><span style="color:var(--dim);">&#8226;</span> Check stage faults or mid-build additions</span></div>'
		);
	}
	return '<div class="chk-item"><span><span style="color:var(--dim);">&#8226;</span> Waiting for first completed build</span></div>';
}

function renderTopCards(sc) {
	// Card 1: Clean run (<details><summary> popover with 0px layout shift via absolute .mg-panel)
	let cleanVal = NOT_MEASURED;
	let cleanStyle = 'color:var(--dim);';
	if (sc && sc.cleanRun === true) {
		cleanVal = '2 of 2 passed';
		cleanStyle = 'color:var(--ok);';
	} else if (sc && sc.cleanRun === false) {
		cleanVal = '0 of 2';
		cleanStyle = 'color:var(--warn);';
	}

	// Card 2: Clean-run streak
	const streakTarget = sc && Number.isInteger(sc.streakTarget) && sc.streakTarget >= 1
		? sc.streakTarget
		: DEFAULT_STREAK_TARGET;
	const streakVal = sc && isNum(sc.streak)
		? `${Math.max(0, Math.round(sc.streak))} of ${streakTarget} builds`
		: NOT_MEASURED;
	const streakStyle = sc && isNum(sc.streak) ? '' : 'color:var(--dim);';

	// Card 3: New safety-check trial
	const trial = sc && isObj(sc.shadowTrial) && sc.shadowTrial.active ? sc.shadowTrial : null;
	let trialVal = 'No active trials';
	let trialStyle = 'color:var(--dim);';
	let trialBody = '<div class="chk-item"><span><span style="color:var(--dim);">&#8226;</span> No safety checks currently in shadow trial</span></div>';
	if (trial) {
		const runs = isNum(trial.consecutiveClean)
			? Math.round(trial.consecutiveClean)
			: (isNum(trial.passedRuns) ? Math.round(trial.passedRuns) : (isNum(trial.runs) ? Math.round(trial.runs) : 0));
		const minRuns = isNum(trial.minRuns) && trial.minRuns >= 1 ? Math.round(trial.minRuns) : 10;
		const rem = Math.max(0, minRuns - runs);
		trialVal = `${runs} of ${minRuns} commits`;
		trialStyle = 'color:var(--blue);';
		trialBody = (
			'<div class="chk-item"><span><span style="color:var(--blue);">&#8226;</span> Watching quietly before turning on</span></div>' +
			`<div class="chk-item"><span><span style="color:var(--ok);">&#10003;</span> ${rem} more clean commits to promote</span></div>`
		);
	}

	return (
		'<div class="top-strip" data-scorecard-top="true">' +
		'<details class="mg-details" data-clean-run-details="true" style="padding:4px 7px;">' +
		'<summary class="stat-summary" style="gap:1px;">' +
		'<div class="st-k">Clean run</div>' +
		`<div class="st-v num" style="${cleanStyle}">${esc(cleanVal)}</div>` +
		'</summary>' +
		'</details>' +
		'<div class="stat-box" style="padding:4px 7px;gap:1px;">' +
		'<div class="st-k">Clean-run streak</div>' +
		`<div class="st-v num" style="${streakStyle}">${esc(streakVal)}</div>` +
		'</div>' +
		'<details class="mg-details" data-trial-details="true" style="padding:4px 7px;">' +
		'<summary class="stat-summary" style="gap:1px;">' +
		'<div class="st-k">New safety-check trial</div>' +
		`<div class="st-v num" style="${trialStyle}">${esc(trialVal)}</div>` +
		'</summary>' +
		'</details>' +
		'</div>' +
		'<div class="mg-panel" data-clean-popover="true" data-panel="clean-run" style="display:flex;flex-direction:column;gap:3px;" hidden>' +
		renderCleanRunItems(sc) +
		'</div>' +
		'<div class="mg-panel" data-trial-popover="true" data-panel="trial" style="display:flex;flex-direction:column;gap:3px;" hidden>' +
		trialBody +
		'</div>'
	);
}

function gradeColor(grade) {
	if (typeof grade !== 'string') return 'var(--dim)';
	if (grade.startsWith('A')) return 'var(--ok)';
	if (grade.startsWith('B')) return 'var(--blue)';
	if (grade.startsWith('C')) return 'var(--warn)';
	return 'var(--crit)';
}

function renderSectionReportCard(sc) {
	const tab = sc && isObj(sc.stageGrades) && isObj(sc.stageGrades.scorecardTab)
		? sc.stageGrades.scorecardTab
		: null;

	if (!tab) {
		const pendingCells = STAGE_META.map((meta) => (
			'<div class="st-cell" style="padding:4px 6px;gap:1px;">' +
			`<div class="st-cell-top"><span>${esc(meta.label)}</span><strong class="num" style="color:var(--dim);">${NOT_MEASURED}</strong></div>` +
			`<div class="st-cell-sub">${NOT_MEASURED}</div>` +
			'</div>'
		)).join('');
		return (
			'<section class="stage-card" data-section-report-card="waiting" style="padding:5px 7px;gap:4px;flex-shrink:0;">' +
			'<div class="stage-h">' +
			'<span>Section report card</span>' +
			'<span class="num" style="font-size:8px;color:var(--dim);">Waiting for stage grades</span>' +
			'</div>' +
			`<div class="stage-grid">${pendingCells}</div>` +
			'<div class="split-bar-wrap">' +
			'<div class="split-bar"><div style="width:0%;"></div></div>' +
			`<div class="split-meta"><span>Build vs. wrap-up split: ${NOT_MEASURED}</span><span>Target 80/20 to 90/10</span></div>` +
			'</div>' +
			'</section>'
		);
	}

	const stageMap = new Map();
	if (Array.isArray(tab.stages)) {
		for (const item of tab.stages) {
			if (isObj(item) && typeof item.stage === 'string') {
				stageMap.set(item.stage.toLowerCase(), item);
			}
		}
	}

	const cellsHtml = STAGE_META.map((meta) => {
		const row = stageMap.get(meta.key) || null;
		const hasGrade = row && typeof row.grade === 'string' && row.grade.trim() !== '' && row.grade !== '--';
		const gradeText = hasGrade ? row.grade.trim() : NOT_MEASURED;
		const color = hasGrade ? gradeColor(row.grade.trim()) : 'var(--dim)';
		const durVal = stageDurationMin(row);
		const subText = row && row.status !== 'pending' && durVal !== null
			? `${Math.round(durVal)}m, ${formatPushes(row.pushes)}`
			: NOT_MEASURED;
		return (
			'<div class="st-cell" style="padding:4px 6px;gap:1px;">' +
			`<div class="st-cell-top"><span>${esc(meta.label)}</span><strong class="num" style="color:${color};">${esc(gradeText)}</strong></div>` +
			`<div class="st-cell-sub num">${esc(subText)}</div>` +
			'</div>'
		);
	}).join('');

	const split = isObj(tab.split) ? tab.split : null;
	const targetLabel = split && typeof split.target === 'string' && split.target.trim()
		? split.target.trim()
		: '80/20';
	const buildPct = split && isNum(split.buildPct) ? Math.max(0, Math.min(100, Math.round(split.buildPct))) : null;
	const wrapRaw = split && isNum(split.wrapUpPct) ? split.wrapUpPct : (split && isNum(split.wrapPct) ? split.wrapPct : null);
	const wrapUpPct = wrapRaw !== null ? Math.max(0, Math.min(100, Math.round(wrapRaw))) : null;
	const splitMet = split && split.met === true;
	const statusText = buildPct !== null && wrapUpPct !== null
		? `${buildPct}% build / ${wrapUpPct}% wrap-up (target ${targetLabel}${splitMet ? ' met' : ''})`
		: `Target ${targetLabel} (${NOT_MEASURED})`;
	const statusColor = splitMet ? 'var(--ok)' : 'var(--muted)';
	const barBuildW = buildPct !== null ? buildPct : 0;
	const barWrapW = wrapUpPct !== null ? wrapUpPct : 0;

	return (
		'<section class="stage-card" data-section-report-card="live" style="padding:5px 7px;gap:4px;flex-shrink:0;">' +
		'<div class="stage-h">' +
		'<span>Section report card</span>' +
		`<span class="num" style="font-size:8px;color:${statusColor};">${esc(statusText)}</span>` +
		'</div>' +
		`<div class="stage-grid">${cellsHtml}</div>` +
		'<div class="split-bar-wrap">' +
		'<div class="split-bar">' +
		`<div style="width:${barBuildW}%;background:var(--ok);"></div>` +
		`<div style="width:${barWrapW}%;background:var(--blue);"></div>` +
		'</div>' +
		'<div class="split-meta num">' +
		`<span>Build time: ${buildPct !== null ? `${buildPct}%` : NOT_MEASURED}</span>` +
		`<span>Wrap-up: ${wrapUpPct !== null ? `${wrapUpPct}%` : NOT_MEASURED}</span>` +
		'</div>' +
		'</div>' +
		'</section>'
	);
}

function renderPillarRow(label, valueText, color) {
	const style = color ? ` style="color:${color};"` : (valueText === NOT_MEASURED ? ' style="color:var(--dim);"' : '');
	return (
		'<div class="p-kv">' +
		`<span>${esc(label)}</span>` +
		`<strong class="num"${style}>${esc(valueText)}</strong>` +
		'</div>'
	);
}

function renderPillars(run) {
	const hasRun = isObj(run);
	const rework = hasRun && isNum(run.repPct) ? `${formatPct(run.repPct)} redone` : NOT_MEASURED;
	const reworkColor = hasRun && isNum(run.repPct) ? (run.repPct <= 5 ? 'var(--ok)' : 'var(--warn)') : '';
	const contractFaults = hasRun && isNum(run.contractFaults) ? formatInt(run.contractFaults) : NOT_MEASURED;
	const airbags = hasRun && isNum(run.airbags) ? formatInt(run.airbags) : NOT_MEASURED;
	const airbagsColor = hasRun && isNum(run.airbags) && run.airbags > 0 ? 'var(--warn)' : '';

	const hookSpeed = formatHookSpeed(run);
	const peakContext = hasRun && isNum(run.kneeMaxPct) ? formatPct(run.kneeMaxPct) : NOT_MEASURED;
	const handoffs = hasRun && isNum(run.handoffs) ? formatInt(run.handoffs) : NOT_MEASURED;

	const spend = totalSpendOf(run);
	const totalSpend = spend !== null ? formatUsd(spend) : NOT_MEASURED;
	const cacheHit = hasRun && isNum(run.subHitPct) ? formatPct(run.subHitPct) : NOT_MEASURED;
	const cacheColor = hasRun && isNum(run.subHitPct) ? (run.subHitPct >= 90 ? 'var(--ok)' : '') : '';
	const tokTurn = hasRun && isNum(run.tokTurn) ? formatTokensCompact(run.tokTurn) : NOT_MEASURED;

	const filesAdded = hasRun && isNum(run.exp) ? formatInt(run.exp) : NOT_MEASURED;
	const safetyCheckins = hasRun && isNum(run.asks) ? formatInt(run.asks) : NOT_MEASURED;
	const linesChanged = formatLinesChanged(run);

	const pillarHStyle = 'display:flex;justify-content:space-between;align-items:center;padding-bottom:3px;margin-bottom:1px;';
	const pillarCardStyle = 'padding:5px 7px;gap:2px;';

	return (
		'<div class="pillar-grid" data-scorecard-pillars="true" style="gap:5px;flex-shrink:0;">' +
		`<div class="pillar-card" style="${pillarCardStyle}">` +
		`<div class="pillar-h" style="${pillarHStyle}"><span>Quality &amp; safety</span><span style="font-size:8px;color:${hasRun ? 'var(--ok)' : 'var(--dim)'};font-weight:500;">${hasRun ? 'Measured' : 'Cold start'}</span></div>` +
		renderPillarRow('Rework', rework, reworkColor) +
		renderPillarRow('Contract faults', contractFaults, '') +
		renderPillarRow('Unplanned stops', airbags, airbagsColor) +
		'</div>' +
		`<div class="pillar-card" style="${pillarCardStyle}">` +
		`<div class="pillar-h" style="${pillarHStyle}"><span>Speed &amp; flow</span><span style="font-size:8px;color:${hasRun ? 'var(--ok)' : 'var(--dim)'};font-weight:500;">${hasRun ? 'Measured' : 'Cold start'}</span></div>` +
		renderPillarRow('Hook speed', hookSpeed, '') +
		renderPillarRow('Peak context', peakContext, '') +
		renderPillarRow('Handoffs', handoffs, '') +
		'</div>' +
		`<div class="pillar-card" style="${pillarCardStyle}">` +
		`<div class="pillar-h" style="${pillarHStyle}"><span>Cost &amp; efficiency</span><span style="font-size:8px;color:${hasRun ? 'var(--ok)' : 'var(--dim)'};font-weight:500;">${hasRun ? 'Measured' : 'Cold start'}</span></div>` +
		renderPillarRow('Total spend', totalSpend, '') +
		renderPillarRow('Cache hit', cacheHit, cacheColor) +
		renderPillarRow('Tokens per turn', tokTurn, '') +
		'</div>' +
		`<div class="pillar-card" style="${pillarCardStyle}">` +
		`<div class="pillar-h" style="${pillarHStyle}"><span>Plan discipline</span><span style="font-size:8px;color:${hasRun ? 'var(--ok)' : 'var(--dim)'};font-weight:500;">${hasRun ? 'Measured' : 'Cold start'}</span></div>` +
		renderPillarRow('Files added mid-build', filesAdded, '') +
		renderPillarRow('Safety check-ins', safetyCheckins, '') +
		renderPillarRow('Lines changed', linesChanged, '') +
		'</div>' +
		'</div>'
	);
}

function renderKpiEquationsPanel() {
	const entries = Object.values(KPI_EQUATIONS);
	const rows = entries.map((eq) => {
		const fields = Array.isArray(eq.fields) ? eq.fields.join(', ') : '';
		return (
			'<div class="p-kv" style="flex-direction:column;align-items:flex-start;gap:2px;padding:3px 0;border-bottom:1px solid var(--hair);">' +
			`<div><strong style="color:var(--ink);">${esc(eq.label)}</strong> <span class="mono" style="font-size:7.5px;color:var(--dim);">(${esc(eq.unit)}, ${esc(eq.goodDirection)} is better)</span></div>` +
			`<div class="mono" style="font-size:7.5px;color:var(--muted);">${esc(eq.formula)}</div>` +
			(fields ? `<div style="font-size:7.2px;color:var(--dim);">Fields: ${esc(fields)}</div>` : '') +
			'</div>'
		);
	}).join('');
	return (
		'<details class="foot-bar" data-kpi-equations="true" style="padding:4px 7px;flex-shrink:0;">' +
		'<summary class="foot-top" style="cursor:pointer;list-style:none;">' +
		'<span style="color:var(--ink);font-weight:600;">KPI equations</span>' +
		`<span class="num" style="font-size:8px;color:var(--dim);">${entries.length} documented</span>` +
		'</summary>' +
		`<div style="padding-top:4px;border-top:1px solid var(--hair);">${rows}</div>` +
		'</details>'
	);
}

function renderRecentBuildsTrend(sc) {
	const builds = sc && Array.isArray(sc.recentBuilds) ? sc.recentBuilds : [];
	if (builds.length === 0) {
		return (
			'<details class="foot-bar" data-recent-builds="empty" style="padding:4px 7px;flex-shrink:0;">' +
			'<summary class="foot-top" style="cursor:pointer;list-style:none;">' +
			'<span style="color:var(--ink);font-weight:600;">Recent builds trend</span>' +
			'<span class="num" style="font-size:8px;color:var(--dim);">0 runs recorded</span>' +
			'</summary>' +
			'<div style="font-size:8px;color:var(--dim);padding-top:4px;border-top:1px solid var(--hair);">' +
			'No completed builds recorded yet.' +
			'</div>' +
			'</details>'
		);
	}

	const header = (
		'<div class="hist-row" style="color:var(--dim);font-weight:600;">' +
		'<span>Build</span><span>Cost</span><span>Cache</span><span>Rework</span><span>Clean run</span>' +
		'</div>'
	);
	const body = builds.map((row) => {
		const buildName = row && row.build ? String(row.build) : NOT_MEASURED;
		const costVal = totalSpendOf(row);
		const costText = costVal !== null ? formatUsd(costVal) : NOT_MEASURED;
		const cacheText = row && isNum(row.subHitPct) ? formatPct(row.subHitPct) : NOT_MEASURED;
		const reworkText = row && isNum(row.repPct) ? formatPct(row.repPct) : NOT_MEASURED;
		const cleanText = row && row.cleanRun === true ? 'Pass' : (row && row.cleanRun === false ? 'Fail' : NOT_MEASURED);
		const cleanColor = row && row.cleanRun === true ? 'var(--ok)' : (row && row.cleanRun === false ? 'var(--warn)' : 'var(--dim)');
		return (
			'<div class="hist-row num">' +
			`<span style="font-weight:600;color:var(--ink);">${esc(buildName)}</span>` +
			`<span>${esc(costText)}</span>` +
			`<span>${esc(cacheText)}</span>` +
			`<span>${esc(reworkText)}</span>` +
			`<span style="color:${cleanColor};">${esc(cleanText)}</span>` +
			'</div>'
		);
	}).join('');

	return (
		'<details class="foot-bar" data-recent-builds="live" style="padding:4px 7px;flex-shrink:0;">' +
		'<summary class="foot-top" style="cursor:pointer;list-style:none;">' +
		'<span style="color:var(--ink);font-weight:600;">Recent builds trend</span>' +
		`<span class="num" style="font-size:8px;color:var(--muted);">${builds.length} recent</span>` +
		'</summary>' +
		`<div style="padding-top:4px;border-top:1px solid var(--hair);">${header}${body}</div>` +
		'</details>'
	);
}

/** Render Tab 6 (Scorecard) HTML from a read-only board snapshot. */
export function renderScorecardTab(snapshot, opts = {}) {
	void opts;
	const snap = isObj(snapshot) ? snapshot : {};
	const streams = isObj(snap.streams) ? snap.streams : {};
	const sc = isObj(streams.scorecard) ? streams.scorecard : null;
	const latestRun = sc && isObj(sc.latestRun)
		? sc.latestRun
		: (isObj(snap.latestRun) ? snap.latestRun : null);

	return (
		'<div class="col-box tab-scorecard" data-tab-panel="scorecard" style="padding:7px 9px;gap:5px;">' +
		renderPrHeader(snap) +
		renderTopCards(sc) +
		'<div class="scroll-y" style="gap:4px;">' +
		renderSectionReportCard(sc) +
		renderPillars(latestRun) +
		renderKpiEquationsPanel() +
		renderRecentBuildsTrend(sc) +
		'</div>' +
		'</div>'
	);
}
