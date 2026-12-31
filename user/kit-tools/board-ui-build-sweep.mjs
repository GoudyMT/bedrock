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

const RAW_HOOK_VERDICT_RE = /^(?:pass|fail|ok|skip|warn|error|[a-z0-9_-]+:(?:pass|fail|ok|skip|warn|error))$/i;

function extractStageDetails(snapshot) {
	const details = [];
	const seen = new Set();
	const push = (val) => {
		if (typeof val !== 'string') return;
		const trimmed = val.trim();
		if (!trimmed || RAW_HOOK_VERDICT_RE.test(trimmed) || seen.has(trimmed)) return;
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

const BUILD_TAB_CSS = `
.build-panel .lanes-4col { display: grid; grid-template-columns: repeat(4, minmax(0, 1fr)); gap: 6px; flex: 1; min-height: 0; overflow-y: auto; padding-right: 2px; }
.build-panel .lanes-4col::-webkit-scrollbar { width: 4px; }
.build-panel .lanes-4col::-webkit-scrollbar-thumb { background: #2a364b; border-radius: 4px; }
.build-panel .lane-col { display: flex; flex-direction: column; gap: 4.5px; min-width: 0; background: transparent; border: none; padding: 0; }
.build-panel .lane-h { display: flex; justify-content: space-between; align-items: baseline; padding-bottom: 4px; border-bottom: 1px solid var(--hairline, #1b2331); font-size: 9px; font-weight: 600; color: var(--ink, #e6edf3); }
.build-panel .lane-h span:last-child { font-size: 7.5px; font-weight: 400; color: var(--dim, #68758a); }
.build-panel .u-done-btn { display: flex; flex-direction: column; gap: 3px; font-size: 8px; color: var(--green, #5aa882); padding: 4.5px 6px; background: rgba(76,195,138,0.08); border: 1px solid rgba(76,195,138,0.28); border-radius: var(--r-inner, 5px); cursor: pointer; text-align: left; font-family: inherit; transition: background 100ms ease, border-color 120ms ease; }
.build-panel .u-done-btn:hover { background: rgba(76,195,138,0.14); border-color: rgba(76,195,138,0.48); }
.build-panel .u-done-top { list-style: none; display: flex; justify-content: space-between; align-items: center; gap: 4px; width: 100%; cursor: pointer; }
.build-panel .u-done-top::-webkit-details-marker { display: none; }
.build-panel .u-done-list { margin-top: 3px; padding-top: 4px; border-top: 1px solid rgba(76,195,138,0.18); display: flex; flex-direction: column; gap: 3px; color: var(--muted, #93a0b2); font-size: 7.5px; }
.build-panel .u-done-item { display: flex; justify-content: space-between; align-items: center; gap: 4px; }
.build-panel .u-done-item strong { color: var(--ink, #e6edf3); font-weight: 500; }
.build-panel .u-active { background: var(--elev, #192130); border: 1px solid rgba(91,155,248,0.48); border-radius: var(--r-inner, 5px); padding: 6px 6.5px; font-size: 8px; color: var(--muted, #93a0b2); cursor: pointer; text-align: left; font-family: inherit; transition: background 100ms ease, border-color 120ms ease; }
.build-panel .u-active:hover { background: var(--hover, #1e283a); }
.build-panel .u-active.is-held { border-color: rgba(224,93,101,0.55); background: rgba(224,93,101,0.08); }
.build-panel .u-card { list-style: none; display: flex; flex-direction: column; gap: 3px; cursor: pointer; }
.build-panel .u-card::-webkit-details-marker { display: none; }
.build-panel .u-top { display: flex; justify-content: space-between; align-items: center; gap: 3px; }
.build-panel .u-top strong { color: var(--ink, #e6edf3); font-size: 9px; font-weight: 600; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.build-panel .u-sub { font-size: 8px; color: var(--muted, #93a0b2); line-height: 1.25; }
.build-panel .u-active.is-held .u-sub { color: #f0959b; }
.build-panel .step-dots { display: flex; gap: 2.5px; margin-top: 2px; }
.build-panel .step-dots i { width: 4.5px; height: 4.5px; border-radius: 50%; background: #263246; display: inline-block; }
.build-panel .step-dots i.on { background: var(--blue, #5b9bf8); }
.build-panel .step-dots i.done { background: var(--green, #5aa882); }
.build-panel .u-exp { margin-top: 4px; padding-top: 4px; border-top: 1px solid var(--hairline, #1b2331); display: flex; flex-direction: column; gap: 2px; font-size: 7.5px; color: var(--dim, #68758a); line-height: 1.3; }
.build-panel .u-exp strong { color: var(--ink, #e6edf3); font-weight: 500; }
.build-panel .pipe-arrow { display: flex; align-items: center; justify-content: center; color: var(--dim, #68758a); line-height: 0.65; }
.build-panel .u-next { background: var(--bg, #0c0f15); border: 1px solid var(--border, #202a3b); border-radius: var(--r-inner, 5px); padding: 5px 6px; display: flex; flex-direction: column; gap: 2px; font-size: 8px; color: var(--muted, #93a0b2); }
.build-panel .u-next strong { color: var(--ink, #e6edf3); font-size: 8.5px; font-weight: 600; }
.build-panel .u-standby { border: 1px dashed var(--border, #202a3b); border-radius: var(--r-inner, 5px); padding: 8px 6px; font-size: 8px; color: var(--dim, #68758a); text-align: center; line-height: 1.35; }
.build-panel .u-standby strong { color: var(--muted, #93a0b2); display: block; margin-bottom: 2px; }
`;

function normalizeUnitStatus(unit) {
	const rawStatus = typeof unit?.status === 'string' ? unit.status.toLowerCase() : 'pending';
	if (rawStatus === 'done' || rawStatus === 'active' || rawStatus === 'held') return rawStatus;
	return 'pending';
}

function formatUnitHeading(unit) {
	const rawId = toAscii(unit?.id || 'unit').trim();
	const rawTitle = toAscii(unit?.title || '').trim();
	if (!rawTitle) return safeText(rawId || 'Untitled unit');
	if (rawId && rawTitle.toLowerCase().startsWith(rawId.toLowerCase())) {
		return safeText(rawTitle);
	}
	return safeText(rawId ? `${rawId} ${rawTitle}` : rawTitle);
}

function renderRolloverArrow() {
	return (
		'<div class="pipe-arrow" aria-hidden="true">' +
		'<svg width="10" height="12" viewBox="0 0 10 12" fill="none">' +
		'<line x1="5" y1="1" x2="5" y2="9" stroke="currentColor" stroke-width="1.2"/>' +
		'<polyline points="2.5,6.5 5,9.5 7.5,6.5" stroke="currentColor" stroke-width="1.2" fill="none"/>' +
		'</svg>' +
		'</div>'
	);
}

function renderStepDots(unit) {
	const total = Number.isInteger(unit?.totalSteps) && unit.totalSteps > 0
		? Math.min(8, unit.totalSteps)
		: 5;
	const rawStep = Number.isInteger(unit?.step)
		? unit.step
		: (typeof unit?.progress === 'number' && Number.isFinite(unit.progress)
			? Math.max(1, Math.min(total, Math.ceil((unit.progress / 100) * total)))
			: 1);
	const step = Math.max(1, Math.min(total, rawStep));
	let dots = '';
	for (let i = 1; i <= total; i += 1) {
		if (i < step) dots += '<i class="done"></i>';
		else if (i === step) dots += '<i class="on"></i>';
		else dots += '<i></i>';
	}
	return `<div class="step-dots" aria-label="Step ${step} of ${total}">${dots}</div>`;
}

function renderDonePill(laneId, doneUnits) {
	const count = doneUnits.length;
	const summaryTitle = count === 1
		? formatUnitHeading(doneUnits[0])
		: safeText(doneUnits.map((u) => toAscii(u?.id || 'unit').trim()).filter(Boolean).join(', '));
	const countLabel = count === 1 ? 'done' : `${count} done`;
	const itemsHtml = doneUnits
		.map((u) => {
			const heading = formatUnitHeading(u);
			const wave = typeof u?.wave === 'string' && u.wave.trim()
				? `<span class="wave-tag num">${safeText(u.wave.trim())}</span>`
				: '';
			const note = typeof u?.note === 'string' && u.note.trim()
				? safeText(u.note.trim())
				: (typeof u?.duration === 'string' && u.duration.trim() ? safeText(u.duration.trim()) : 'done');
			return (
				`<div class="u-done-item">` +
				`<strong>${heading}</strong>` +
				`<span>${wave ? `${wave} ` : ''}${note}</span>` +
				`</div>`
			);
		})
		.join('');
	return (
		`<details class="u-done-btn" data-done="L${safeText(laneId)}">` +
		`<summary class="u-done-top">` +
		`<span>&#10003; ${summaryTitle}</span>` +
		`<span class="num">${safeText(countLabel)}</span>` +
		`</summary>` +
		`<div class="u-done-list">${itemsHtml}</div>` +
		`</details>`
	);
}

function renderActiveOrHeldCard(unit, status) {
	const id = safeText(unit.id || 'unit');
	const heading = formatUnitHeading(unit);
	const isHeld = status === 'held';
	const wave = typeof unit.wave === 'string' && unit.wave.trim()
		? `<span class="wave-tag num">${safeText(unit.wave.trim())}</span>`
		: '';
	const holdRef = typeof unit.holdId === 'string' && unit.holdId.trim()
		? unit.holdId.trim()
		: (typeof unit.askId === 'string' && unit.askId.trim() ? unit.askId.trim() : '');
	const badgeHtml = isHeld
		? `<span class="ex-badge red">${safeText(holdRef ? `Held ${holdRef}` : 'Held')}</span>`
		: `<span class="num" style="color:var(--blue);font-weight:600;">${safeText(
			typeof unit.phase === 'string' && unit.phase.trim() ? unit.phase.trim() : 'Running',
		)}</span>`;
	const subText = isHeld
		? safeText(unit.detail || unit.holdReason || 'Waiting on approval')
		: safeText(unit.detail || unit.stepLabel || 'In progress');
	const expRows = [];
	if (typeof unit.agent === 'string' && unit.agent.trim()) {
		expRows.push(`<div><strong>Agent:</strong> ${safeText(unit.agent.trim())}</div>`);
	}
	if (wave) {
		expRows.push(`<div><strong>Wave:</strong> ${safeText(unit.wave.trim())}</div>`);
	}
	if (typeof unit.scope === 'string' && unit.scope.trim()) {
		expRows.push(`<div><strong>Scope:</strong> ${safeText(unit.scope.trim())}</div>`);
	}
	if (expRows.length === 0) {
		expRows.push(`<div><strong>Unit:</strong> ${id}</div>`);
	}
	return (
		`<details class="u-active${isHeld ? ' is-held' : ''}" data-unit="${id}" data-unit-id="${id}">` +
		`<summary class="u-card">` +
		`<div class="u-top"><strong>${heading}</strong>${wave}${badgeHtml}</div>` +
		`<span class="u-sub">${subText}</span>` +
		`${renderStepDots(unit)}` +
		`</summary>` +
		`<div class="u-exp">${expRows.join('')}</div>` +
		`</details>`
	);
}

function renderNextCard(unit, prevUnitId) {
	const id = safeText(unit.id || 'unit');
	const heading = formatUnitHeading(unit);
	const wave = typeof unit.wave === 'string' && unit.wave.trim()
		? `<span class="wave-tag num">${safeText(unit.wave.trim())}</span>`
		: '';
	const subText = typeof unit.detail === 'string' && unit.detail.trim()
		? safeText(unit.detail.trim())
		: (prevUnitId ? safeText(`Starts after ${prevUnitId}`) : 'Queued');
	return (
		`<div class="u-next" data-unit-id="${id}">` +
		`<div class="u-top"><strong>${heading}</strong>${wave}</div>` +
		`<span class="u-sub">${subText}</span>` +
		`</div>`
	);
}

export function renderBuildTab(snapshot, opts = {}) {
	const snap = snapshot && typeof snapshot === 'object' ? snapshot : {};
	const mode = opts && opts.mode === 'dev' ? 'dev' : 'simple';
	const lanes = normalizeLanes(snap);
	let totalUnits = 0;
	let doneUnits = 0;
	let activeUnits = 0;
	let queuedUnits = 0;
	for (const lane of lanes) {
		for (const u of lane.units) {
			totalUnits += 1;
			const st = normalizeUnitStatus(u);
			if (st === 'done') doneUnits += 1;
			else if (st === 'active' || st === 'held') activeUnits += 1;
			else queuedUnits += 1;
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
			const total = lane.units.length;
			if (total === 0) {
				return (
					`<div class="lane-col" data-lane="${safeText(lane.id)}">` +
					`<div class="lane-h"><span>${safeText(lane.label)}</span><span>Standby</span></div>` +
					`<div class="u-standby"><strong>Open lane</strong>Ready to pick up the next unblocked unit</div>` +
					`</div>`
				);
			}
			const laneDone = [];
			const laneActive = [];
			const laneNext = [];
			for (const u of lane.units) {
				const st = normalizeUnitStatus(u);
				if (st === 'done') laneDone.push(u);
				else if (st === 'active' || st === 'held') laneActive.push({ unit: u, status: st });
				else laneNext.push(u);
			}
			const parts = [];
			let lastUnitId = '';
			if (laneDone.length > 0) {
				parts.push(renderDonePill(lane.id, laneDone));
				lastUnitId = toAscii(laneDone[laneDone.length - 1]?.id || '').trim();
			}
			for (let i = 0; i < laneActive.length; i += 1) {
				if (i > 0) parts.push(renderRolloverArrow());
				const entry = laneActive[i];
				parts.push(renderActiveOrHeldCard(entry.unit, entry.status));
				lastUnitId = toAscii(entry.unit?.id || '').trim();
			}
			for (let i = 0; i < laneNext.length; i += 1) {
				if (parts.length > 0) parts.push(renderRolloverArrow());
				const nextUnit = laneNext[i];
				parts.push(renderNextCard(nextUnit, lastUnitId));
				lastUnitId = toAscii(nextUnit?.id || '').trim();
			}
			return (
				`<div class="lane-col" data-lane="${safeText(lane.id)}">` +
				`<div class="lane-h"><span>${safeText(lane.label)}</span><span class="num">${laneDone.length} of ${total} done</span></div>` +
				`${parts.join('')}` +
				`</div>`
			);
		})
		.join('');

	const summaryMeta = totalUnits === 0
		? 'Units: 0 of 0 done'
		: `Units: ${doneUnits} of ${totalUnits} done (${activeUnits} active, ${queuedUnits} queued)`;

	return (
		`<section class="col-box build-panel" data-tab-panel="build" data-mode="${mode}" aria-label="Build lanes">` +
		`<style>${BUILD_TAB_CSS}</style>` +
		`<div class="col-h"><span>Build lanes</span><span class="num">${summaryMeta}</span></div>` +
		`${stageBannerHtml}` +
		`${emptyBannerHtml}` +
		`<div class="lanes-4col" data-max-lanes="${MAX_LANES}">${lanesHtml}</div>` +
		`</section>`
	);
}

const SWEEP_TAB_CSS = `
.sweep-panel { flex: 1; min-height: 0; display: flex; flex-direction: column; gap: 6px; }
.sweep-panel .sw-anchor { display: flex; justify-content: space-between; align-items: center; gap: 8px; flex-shrink: 0; padding-bottom: 6px; border-bottom: 1px solid var(--hairline, #1b2331); }
.sweep-panel .sw-anchor-l { display: flex; align-items: baseline; gap: 7px; min-width: 0; }
.sweep-panel .sw-anchor-t { font-size: 9.5px; font-weight: 600; color: var(--ink, #e6edf3); }
.sweep-panel .sw-anchor-tier { font-size: 8px; color: var(--dim, #68758a); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.sweep-panel .sw-anchor-r { display: flex; align-items: center; gap: 8px; font-size: 8px; color: var(--muted, #93a0b2); flex-shrink: 0; }
.sweep-panel .sw-anchor-m { font-size: 8px; color: var(--muted, #93a0b2); }
.sweep-panel .sw-blocking-btn { font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; font-size: 7.5px; font-weight: 600; padding: 2px 6px; border-radius: var(--r-badge, 4px); border: 1px solid rgba(224,93,101,0.50); background: rgba(224,93,101,0.15); color: var(--red, #e05d65); cursor: pointer; }
.sweep-panel .sw-blocking-btn.is-clear { border-color: var(--border, #202a3b); background: var(--elev, #192130); color: var(--muted, #93a0b2); }
.sweep-panel .sw-stepper { display: grid; grid-template-columns: repeat(5, minmax(0, 1fr)); gap: 4px; flex-shrink: 0; }
.sweep-panel .sw-step { background: var(--elev, #192130); border: 1px solid var(--border, #202a3b); border-radius: var(--r-inner, 5px); padding: 5px 6px; display: flex; flex-direction: column; gap: 2px; cursor: pointer; text-align: left; color: inherit; font-family: inherit; transition: background 100ms ease, border-color 120ms ease; }
.sweep-panel .sw-step:hover { background: var(--hover, #1e283a); border-color: #36455e; }
.sweep-panel .sw-step.is-active { background: var(--hover, #1e283a); border-color: var(--blue, #5b9bf8); color: var(--ink, #e6edf3); }
.sweep-panel .sw-step.is-done { background: linear-gradient(135deg, rgba(76,195,138,0.05) 0%, var(--elev, #192130) 82%); }
.sweep-panel .sw-step.is-pend { opacity: 0.65; }
.sweep-panel .st-top { display: flex; justify-content: space-between; align-items: center; gap: 4px; font-size: 8px; font-weight: 600; color: var(--ink, #e6edf3); width: 100%; }
.sweep-panel .st-ind { font-size: 8px; line-height: 1; color: var(--dim, #68758a); }
.sweep-panel .sw-step.is-done .st-ind { color: var(--green, #5aa882); }
.sweep-panel .sw-step.is-active .st-ind { color: var(--blue, #5b9bf8); }
.sweep-panel .st-sub { font-size: 7px; color: var(--dim, #68758a); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.sweep-panel .sw-body { flex: 1; min-height: 0; overflow-y: auto; display: flex; flex-direction: column; gap: 6px; position: relative; }
.sweep-panel .sw-subhead { display: flex; justify-content: space-between; align-items: center; flex-shrink: 0; min-height: 20px; font-size: 8.5px; font-weight: 600; color: var(--ink, #e6edf3); }
.sweep-panel .sw-stage-sec { flex: 1; min-height: 0; display: flex; flex-direction: column; gap: 6px; }
.sweep-panel .sw-stage-sec[hidden] { display: none !important; }
.sweep-panel .sw-info { position: relative; display: inline-flex; align-items: center; flex-shrink: 0; }
.sweep-panel .sw-info-btn { list-style: none; width: 18px; height: 18px; border-radius: 9px; border: 1px solid #2e3d55; background: var(--elev, #192130); color: var(--muted, #93a0b2); font-size: 9px; font-weight: 700; display: inline-flex; align-items: center; justify-content: center; cursor: pointer; padding: 0; line-height: 1; flex-shrink: 0; }
.sweep-panel .sw-info-btn::-webkit-details-marker { display: none; }
.sweep-panel .sw-info[open] .sw-info-btn, .sweep-panel .sw-info-btn:hover { color: var(--ink, #e6edf3); border-color: var(--blue, #5b9bf8); background: var(--hover, #1e283a); }
.sweep-panel .sw-info-pop { position: absolute; top: 22px; right: 0; width: 260px; max-width: 286px; z-index: 30; background: #141c29; border: 1px solid #354663; border-radius: 7px; padding: 8px 10px; box-shadow: 0 12px 28px rgba(0,0,0,0.68); font-size: 8px; color: var(--muted, #93a0b2); line-height: 1.45; }
.sweep-panel .sw-info-pop strong { display: block; color: var(--ink, #e6edf3); margin-bottom: 3px; font-size: 8.5px; }
.sweep-panel .sw-kv-grid { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 5px; font-size: 8px; }
.sweep-panel .sw-kv-grid > div { display: flex; justify-content: space-between; align-items: center; gap: 8px; background: var(--elev, #192130); border: 1px solid var(--border, #202a3b); border-radius: var(--r-inner, 5px); padding: 6px 8px; color: var(--muted, #93a0b2); }
.sweep-panel .sw-kv-grid > div span:last-child { color: var(--ink, #e6edf3); font-weight: 600; }
.sweep-panel .sw-group { background: var(--elev, #192130); border: 1px solid var(--border, #202a3b); border-radius: var(--r-inner, 5px); padding: 6px 8px; }
.sweep-panel .sw-group-h { list-style: none; display: flex; justify-content: space-between; align-items: center; gap: 8px; font-size: 8.5px; font-weight: 600; color: var(--ink, #e6edf3); cursor: pointer; }
.sweep-panel .sw-group-h::-webkit-details-marker { display: none; }
.sweep-panel .sw-group-body { display: flex; flex-direction: column; gap: 3px; margin-top: 5px; padding-top: 5px; border-top: 1px solid var(--hairline, #1b2331); }
.sweep-panel .sw-empty { font-size: 8px; color: var(--dim, #68758a); padding: 4px 0; }
.sweep-panel .sw-rev-row { background: var(--bg, #0c0f15); border: 1px solid var(--hairline, #1b2331); border-radius: var(--r-badge, 4px); padding: 4px 6px; font-size: 8px; }
.sweep-panel .sw-rev-sum { list-style: none; cursor: pointer; display: flex; justify-content: space-between; align-items: center; gap: 8px; color: var(--ink, #e6edf3); }
.sweep-panel .sw-rev-sum::-webkit-details-marker { display: none; }
.sweep-panel .sw-rev-det { margin-top: 4px; padding-top: 4px; border-top: 1px solid var(--hairline, #1b2331); color: var(--muted, #93a0b2); }
.sweep-panel .sw-funnel { display: grid; grid-template-columns: repeat(4, minmax(0, 1fr)); gap: 5px; flex-shrink: 0; }
.sweep-panel .fn-box { background: var(--elev, #192130); border: 1px solid var(--border, #202a3b); border-radius: var(--r-inner, 5px); padding: 6px 7px; display: flex; flex-direction: column; gap: 1.5px; text-align: left; }
.sweep-panel .fn-k { font-size: 7px; color: var(--dim, #68758a); }
.sweep-panel .fn-v { font-size: 12px; font-weight: 600; color: var(--ink, #e6edf3); }
.sweep-panel .sw-sort-meta { display: flex; justify-content: space-between; align-items: center; gap: 8px; font-size: 8px; color: var(--muted, #93a0b2); background: var(--elev, #192130); border: 1px solid var(--border, #202a3b); border-radius: var(--r-inner, 5px); padding: 6px 8px; }
.sweep-panel .sw-sort-meta span:last-child { color: var(--ink, #e6edf3); font-weight: 600; }
.sweep-panel .sw-fix-grid { flex: 1; min-height: 0; display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); gap: 6px; align-items: stretch; }
.sweep-panel .fl-col { background: var(--bg, #0c0f15); border: 1px solid var(--hairline, #1b2331); border-radius: 6px; padding: 6px; display: flex; flex-direction: column; gap: 5px; min-height: 0; height: 100%; overflow-y: auto; }
.sweep-panel .fl-col::-webkit-scrollbar { width: 3px; }
.sweep-panel .fl-col::-webkit-scrollbar-thumb { background: #293345; border-radius: 3px; }
.sweep-panel .fl-h { display: flex; justify-content: space-between; align-items: center; gap: 6px; font-size: 8px; color: var(--muted, #93a0b2); padding-bottom: 4px; border-bottom: 1px solid var(--hairline, #1b2331); flex-shrink: 0; }
.sweep-panel .fl-h strong { color: var(--ink, #e6edf3); font-size: 8.5px; font-weight: 600; }
.sweep-panel .fl-st { font-weight: 600; }
.sweep-panel .fl-st.is-active { color: var(--blue, #5b9bf8); }
.sweep-panel .fl-st.is-done { color: var(--green, #5aa882); }
.sweep-panel .fl-done-pill { background: linear-gradient(135deg, rgba(76,195,138,0.06) 0%, var(--surface, #131924) 80%); border: 1px solid rgba(76,195,138,0.22); border-radius: var(--r-inner, 5px); padding: 4.5px 6px; display: flex; flex-direction: column; gap: 3px; flex-shrink: 0; }
.sweep-panel .fl-done-top { list-style: none; display: flex; justify-content: space-between; align-items: center; gap: 4px; font-size: 7.5px; color: var(--green, #5aa882); font-weight: 600; cursor: pointer; }
.sweep-panel .fl-done-top::-webkit-details-marker { display: none; }
.sweep-panel .fl-done-list { margin-top: 2px; padding-top: 3px; border-top: 1px solid var(--hairline, #1b2331); max-height: 92px; overflow-y: auto; display: flex; flex-direction: column; gap: 2.5px; font-size: 7px; color: var(--muted, #93a0b2); }
.sweep-panel .fl-done-row { display: flex; justify-content: space-between; gap: 4px; font-size: 7.5px; color: var(--muted, #93a0b2); }
.sweep-panel .fl-item { background: var(--elev, #192130); border: 1px solid var(--border, #202a3b); border-radius: var(--r-inner, 5px); padding: 5.5px 6px; display: flex; flex-direction: column; gap: 3px; flex-shrink: 0; }
.sweep-panel .fl-item.is-act { border-color: rgba(91,155,248,0.50); }
.sweep-panel .fl-item.is-pend { opacity: 0.78; border-style: dashed; }
.sweep-panel .fli-title { font-size: 8px; font-weight: 600; color: var(--ink, #e6edf3); line-height: 1.25; }
.sweep-panel .fli-sub { font-size: 7px; color: var(--dim, #68758a); }
.sweep-panel .sw-checks { display: flex; flex-direction: column; gap: 4px; }
.sweep-panel .sw-check-row { display: flex; justify-content: space-between; align-items: center; gap: 8px; font-size: 8.5px; padding: 6px 8px; background: var(--elev, #192130); border: 1px solid var(--border, #202a3b); border-radius: var(--r-inner, 5px); color: var(--ink, #e6edf3); }
.sweep-panel .sw-check-row.is-pass span:last-child, .sweep-panel .sw-check-row.is-ok span:last-child { color: var(--green, #5aa882); font-weight: 600; }
.sweep-panel .sw-check-row.is-fail span:last-child { color: var(--red, #e05d65); font-weight: 600; }
.sweep-panel .sw-check-row.is-pending span:last-child { color: var(--blue, #5b9bf8); }
.sweep-panel .sw-check-row.is-missing span:last-child { color: var(--dim, #68758a); }
.sweep-panel .sweep-done-beat { transition: opacity 220ms ease; }
@media (prefers-reduced-motion: reduce) { .sweep-panel .sweep-done-beat { transition: none; animation: none; } }
`;

function resolveSweepData(snapshot) {
	if (snapshot?.streams?.sweep && typeof snapshot.streams.sweep === 'object') {
		return snapshot.streams.sweep;
	}
	if (snapshot?.sweep && typeof snapshot.sweep === 'object') {
		return snapshot.sweep;
	}
	return {};
}

function renderInfoPopover(stepId, title, text) {
	return (
		`<details class="sw-info" data-info-popover="${stepId}">` +
		`<summary class="sw-info-btn" aria-label="Step info">?</summary>` +
		`<div class="popover sw-info-pop"><strong>${safeText(title)}</strong>${safeText(text)}</div>` +
		`</details>`
	);
}

function renderSweepReviewers(sweep) {
	const reviewers = Array.isArray(sweep.reviewers) ? sweep.reviewers.filter(Boolean) : [];
	if (reviewers.length === 0) {
		return REVIEWER_GROUPS.map((group) =>
			`<details class="sw-group" data-reviewer-group="${safeText(group)}">` +
			`<summary class="sw-group-h"><span>${safeText(group)}</span> <span class="num">Not measured</span></summary>` +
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
					`<summary class="sw-rev-sum"><span>${rname}</span> <span class="num">${rstatus}</span></summary>` +
					`<div class="sw-rev-det"><span class="num">${safeText(rfind)}</span></div>` +
					`</details>`
				);
			}).join('');
		return (
			`<details class="sw-group" data-reviewer-group="${safeText(group)}" open>` +
			`<summary class="sw-group-h"><span>${safeText(group)}</span> <span class="num">${list.length}</span></summary>` +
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
		`<div class="fn-box"><span class="fn-k">Found</span> <span class="fn-v num">${safeText(fmt(s.found))}</span></div>` +
		`<div class="fn-box"><span class="fn-k">Duplicates</span> <span class="fn-v num">${safeText(fmt(s.duplicates))}</span></div>` +
		`<div class="fn-box"><span class="fn-k">Real</span> <span class="fn-v num">${safeText(fmt(s.real))}</span></div>` +
		`<div class="fn-box"><span class="fn-k">Deferred</span> <span class="fn-v num">${safeText(fmt(s.deferred))}</span></div>` +
		`</div>` +
		`<div class="sw-sort-meta"><span>Sorter model</span> <span class="num">${sorterModel}</span></div>`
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
				.map((r) => `<div class="fl-done-row">&#10003; ${safeText(r.title || r.id || 'Resolved item')}</div>`)
				.join('');
			const doneStack = (
				`<details class="fl-done-pill sweep-done-beat" data-resolved-count="${lane.resolved.length}">` +
				`<summary class="fl-done-top"><span>&#10003; ${lane.resolved.length} resolved</span> <span class="num">&#8250;</span></summary>` +
				`<div class="fl-done-list">${doneItems || '<div class="sw-empty">None yet</div>'}</div>` +
				`</details>`
			);
			const activeHtml = lane.active
				? `<div class="fl-item is-act sweep-done-beat"><div class="fli-title">${safeText(lane.active.title || lane.active.id || 'Active fix')}</div><div class="fli-sub">In progress</div></div>`
				: '';
			const pendHtml = lane.pending
				.map((p) => `<div class="fl-item is-pend"><div class="fli-title">${safeText(p.title || p.id || 'Pending fix')}</div><div class="fli-sub">Pending</div></div>`)
				.join('');
			const laneStatus = lane.active
				? '<span class="fl-st is-active">Fixing</span>'
				: lane.pending.length > 0
					? '<span class="fl-st">Queued</span>'
					: lane.resolved.length > 0
						? '<span class="fl-st is-done">&#10003; Merged</span>'
						: `<span class="fl-st num">${lane.resolved.length} OK</span>`;
			return (
				`<div class="fl-col" data-fix-lane="${lane.id}">` +
				`<div class="fl-h"><strong>${safeText(lane.title)}</strong> ${laneStatus}</div>` +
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
				`<span>${safeText(label)}</span> ` +
				`<span class="num">${safeText(stLabel)}</span>` +
				`</div>`
			);
		}).join('') +
		`</div>`
	);
}

function computeSweepStepCounts(sweep) {
	const setup = sweep.setup && typeof sweep.setup === 'object' ? sweep.setup : {};
	const reviewers = Array.isArray(sweep.reviewers) ? sweep.reviewers.filter(Boolean) : [];
	const sort = sweep.sort && typeof sweep.sort === 'object' ? sweep.sort : {};
	const fixLanes = Array.isArray(sweep.fixLanes) ? sweep.fixLanes.filter(Boolean) : [];
	const checks = Array.isArray(sweep.checks) ? sweep.checks.filter(Boolean) : [];

	const step1 = setup.baselineOk === true
		? 'Ready'
		: (typeof setup.reviewers === 'number' && Number.isFinite(setup.reviewers) ? `${setup.reviewers} rev` : 'Waiting');

	const doneRev = reviewers.filter((r) => r.status === 'done').length;
	const step2 = reviewers.length > 0
		? `${doneRev} of ${reviewers.length}`
		: (typeof setup.reviewers === 'number' && Number.isFinite(setup.reviewers) ? `0 of ${setup.reviewers}` : 'Waiting');

	const step3 = typeof sort.real === 'number' && Number.isFinite(sort.real)
		? `${sort.real} real`
		: 'Waiting';

	let resolvedTotal = 0;
	let openTotal = 0;
	for (const lane of fixLanes) {
		if (Array.isArray(lane.resolved)) resolvedTotal += lane.resolved.filter(Boolean).length;
		if (lane.active && typeof lane.active === 'object') openTotal += 1;
		if (Array.isArray(lane.pending)) openTotal += lane.pending.filter(Boolean).length;
	}
	const fixDenom = typeof sort.real === 'number' && Number.isFinite(sort.real) && sort.real > 0
		? sort.real
		: resolvedTotal + openTotal;
	const step4 = fixDenom > 0 ? `${resolvedTotal}/${fixDenom} done` : 'Waiting';

	const passedChecks = PRE_CI_CHECKS.filter((label) => {
		const match = checks.find((c) => String(c.name || '').toLowerCase() === label.toLowerCase());
		const st = match && typeof match.status === 'string' ? match.status.toLowerCase() : '';
		return st === 'pass' || st === 'ok';
	}).length;
	const step5 = passedChecks > 0 ? `${passedChecks} of 5` : 'Waiting';

	return { 1: step1, 2: step2, 3: step3, 4: step4, 5: step5 };
}

export function renderSweepTab(snapshot, opts = {}) {
	const snap = snapshot && typeof snapshot === 'object' ? snapshot : {};
	const sweep = resolveSweepData(snap);
	const rawStep = Number(opts?.activeStep ?? sweep.activeStep ?? 1);
	const activeStep = rawStep >= 1 && rawStep <= 5 ? Math.floor(rawStep) : 1;

	const tierRaw =
		(typeof sweep.tier === 'string' && sweep.tier.trim()) ||
		(typeof sweep.tierLabel === 'string' && sweep.tierLabel.trim()) ||
		(typeof sweep.latestDecision?.tier === 'string' && sweep.latestDecision.tier.trim()) ||
		(typeof sweep.latestOutcome?.tier === 'string' && sweep.latestOutcome.tier.trim()) ||
		'Feature + Security';
	const elapsed = typeof sweep.elapsed === 'string' && sweep.elapsed.trim() ? safeText(sweep.elapsed.trim()) : 'Not measured';
	const tokens = typeof sweep.tokens === 'string' && sweep.tokens.trim() ? safeText(sweep.tokens.trim()) : 'Not measured';
	const hasBlocking = typeof sweep.blocking === 'number' && Number.isFinite(sweep.blocking);
	const blockingCount = hasBlocking ? sweep.blocking : 0;
	const blockingTxt = `${blockingCount} blocking`;
	const blockingCls = blockingCount > 0 ? 'sw-blocking-btn num' : 'sw-blocking-btn is-clear num';

	const setup = sweep.setup && typeof sweep.setup === 'object' ? sweep.setup : {};
	const setupRoles = typeof setup.roles === 'number' ? String(setup.roles) : 'Not measured';
	const setupReviewers = typeof setup.reviewers === 'number' ? String(setup.reviewers) : 'Not measured';
	const setupSplit = typeof setup.splitLines === 'number' ? `${setup.splitLines} lines` : 'Not measured';
	const setupCap = typeof setup.callCap === 'number' ? `${setup.callCap} calls` : 'Not measured';

	const stepCounts = computeSweepStepCounts(sweep);
	const stepperHtml = SWEEP_STEPS.map((st) => {
		const isAct = st.id === activeStep;
		const isDone = st.id < activeStep;
		const stateCls = isAct ? ' is-active' : (isDone ? ' is-done' : ' is-pend');
		const aria = isAct ? ' aria-current="step"' : '';
		const glyph = isDone ? '&#10003;' : (isAct ? '&#9679;' : '&#9675;');
		return (
			`<button type="button" class="sw-step${stateCls}" data-sweep-step="${st.id}"${aria}>` +
			`<span class="st-top"><span>${safeText(st.label)}</span> <span class="st-ind">${glyph}</span></span>` +
			`<span class="st-sub num">${safeText(stepCounts[st.id])}</span>` +
			`</button>`
		);
	}).join('');

	const stepInfoMap = {
		1: { title: 'What happens in Setup?', body: 'Baseline and coherence check before splitting reviewer roles at 600 lines.' },
		2: { title: 'What happens in Review?', body: 'Independent blind reviewers grouped under Security, Fresh-eyes, and Test quality.' },
		3: { title: 'What happens in Sort?', body: 'Cross-family sorter merges duplicates and confirms real blocking items.' },
		4: { title: 'What happens in Fix?', body: 'Three file-disjoint fix lanes with 3-beat completion motion (prefers-reduced-motion respected).' },
		5: { title: 'What happens in Final check?', body: 'Exact five pre-CI checks required before opening or updating the PR.' },
	};

	const activeMeta = SWEEP_STEPS[activeStep - 1];
	const activeInfo = stepInfoMap[activeStep];
	const panelHidden = (stepNum) => (stepNum === activeStep ? '' : ' hidden');

	return (
		`<section class="col-box sweep-panel" data-tab-panel="sweep" aria-label="Pre-PR Sweep">` +
		`<style>${SWEEP_TAB_CSS}</style>` +
		`<div class="sw-anchor" data-sweep-anchor="true">` +
		`<div class="sw-anchor-l">` +
		`<span class="sw-anchor-t"><strong>Pre-PR Sweep</strong></span> ` +
		`<span class="sw-anchor-tier">${safeText(tierRaw)}</span>` +
		`</div>` +
		`<div class="sw-anchor-r">` +
		`<span class="sw-anchor-m num">${elapsed}</span> ` +
		`<span class="sw-anchor-m num">${tokens}</span> ` +
		`<button type="button" class="${blockingCls}" data-sweep-blocking="true">${safeText(blockingTxt)}</button>` +
		`</div>` +
		`</div>` +
		`<div class="sw-stepper" role="tablist" aria-label="Sweep steps">${stepperHtml}</div>` +
		`<div class="sw-body scroll-y" data-sweep-body="${activeStep}">` +
		`<div class="sw-subhead">` +
		`<span>${safeText(activeMeta.title)}</span>` +
		`${renderInfoPopover(activeStep, activeInfo.title, activeInfo.body)}` +
		`</div>` +
		`<div class="sw-stage-sec" data-sweep-panel="1"${panelHidden(1)}>` +
		`<div class="sw-kv-grid">` +
		`<div><span>Roles</span> <span class="num">${safeText(setupRoles)}</span></div>` +
		`<div><span>Reviewers</span> <span class="num">${safeText(setupReviewers)}</span></div>` +
		`<div><span>Auto-split</span> <span class="num">${safeText(setupSplit)}</span></div>` +
		`<div><span>Call cap</span> <span class="num">${safeText(setupCap)}</span></div>` +
		`</div>` +
		`</div>` +
		`<div class="sw-stage-sec" data-sweep-panel="2"${panelHidden(2)}>${renderSweepReviewers(sweep)}</div>` +
		`<div class="sw-stage-sec" data-sweep-panel="3"${panelHidden(3)}>${renderSweepSortFunnel(sweep.sort)}</div>` +
		`<div class="sw-stage-sec" data-sweep-panel="4"${panelHidden(4)}>${renderSweepFixLanes(sweep)}</div>` +
		`<div class="sw-stage-sec" data-sweep-panel="5"${panelHidden(5)}>${renderSweepChecks(sweep)}</div>` +
		`</div>` +
		`</section>`
	);
}
