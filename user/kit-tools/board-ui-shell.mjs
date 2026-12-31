// V270-DASHBOARD (v2.7.0) Unit U3 / V271 U0a: Slate Tonal shell, canonical tokens, popovers, tab bar, and agents rail.
// Pure ASCII, read-only HTML rendering, zero external URLs, zero mutation forms.

import {
	LOCKED_GEOMETRY,
	DESIGN_TOKENS,
	WIREFRAME_MANIFEST_SHA256,
	ROOT_SELECTOR,
	DEFINED_CSS_CLASSES,
	LOCKED_SHELL_CSS,
} from './board-ui-tokens.mjs';

export {
	LOCKED_GEOMETRY,
	DESIGN_TOKENS,
	WIREFRAME_MANIFEST_SHA256,
	ROOT_SELECTOR,
	DEFINED_CSS_CLASSES,
	LOCKED_SHELL_CSS,
};

export const rollbackLatchPath = null;

export const SIMPLE_BANNED_TOKENS = Object.freeze([
	'JSONL',
	'HMAC',
	'SSE',
	'CSP',
	'SHA-256',
	'O_NOFOLLOW',
	'T1',
	'T2',
	'T3',
	'T4',
	'worktree',
]);

export const V270_TABS = Object.freeze([
	Object.freeze({ id: 'build', label: 'Build', stageTab: true }),
	Object.freeze({ id: 'sweep', label: 'Sweep', stageTab: true }),
	Object.freeze({ id: 'ci', label: 'CI', stageTab: true }),
	Object.freeze({ id: 'release', label: 'Release', stageTab: true }),
	Object.freeze({ id: 'drift', label: 'Drift', stageTab: false }),
	Object.freeze({ id: 'scorecard', label: 'Scorecard', stageTab: false }),
	Object.freeze({ id: 'memory', label: 'Memory', stageTab: false }),
]);

export function escHtml(value) {
	if (value === null || value === undefined) return '';
	return String(value)
		.replace(/&/g, '&amp;')
		.replace(/</g, '&lt;')
		.replace(/>/g, '&gt;')
		.replace(/"/g, '&quot;')
		.replace(/'/g, '&#39;');
}

function toAscii(text) {
	return String(text ?? '').replace(/[^\x20-\x7E]/g, ' ');
}

function sanitizeSimpleText(text, mode) {
	let out = toAscii(text);
	if (mode !== 'simple') return out;
	for (const tok of SIMPLE_BANNED_TOKENS) {
		const escaped = tok.replace(/[-/\\^$*+?.()|[\]{}]/g, '\\$&');
		out = out.replace(new RegExp(`\\b${escaped}\\b`, 'gi'), '');
	}
	return out.replace(/\s{2,}/g, ' ').trim();
}

function validateSafeHref(href) {
	if (typeof href !== 'string') return null;
	const trimmed = href.trim();
	if (!trimmed) return null;
	if (/^\/[A-Za-z0-9._\-/?=&%#]*$/.test(trimmed) && !trimmed.startsWith('//')) {
		return trimmed;
	}
	if (/^#[A-Za-z0-9._\-]+$/.test(trimmed)) {
		return trimmed;
	}
	return null;
}

function normalizeTone(tone) {
	if (tone === 'good' || tone === 'watch' || tone === 'critical' || tone === 'neutral') {
		return tone;
	}
	return 'neutral';
}

function formatDurationCompact(sec) {
	if (typeof sec !== 'number' || !Number.isFinite(sec) || sec < 0) return null;
	const total = Math.floor(sec);
	const mins = Math.floor(total / 60);
	const rem = total % 60;
	if (mins >= 60) {
		const hrs = Math.floor(mins / 60);
		const rmin = mins % 60;
		return `${hrs}h ${rmin}m`;
	}
	return `${mins}m ${rem}s`;
}

function sparklineColorForTone(tone) {
	if (tone === 'good') return '#5aa882';
	if (tone === 'watch') return '#b8944c';
	if (tone === 'critical') return '#e05d65';
	return '#5b9bf8';
}

function renderSparklineSvg(points, tone) {
	const color = sparklineColorForTone(tone);
	const nums = Array.isArray(points)
		? points.filter((p) => typeof p === 'number' && Number.isFinite(p))
		: [];
	if (nums.length === 0) {
		return (
			'<svg class="kpi-spark" width="42" height="16" viewBox="0 0 42 16" aria-hidden="true">' +
			'<line x1="2" y1="12" x2="40" y2="12" stroke="#2a364b" stroke-width="1" stroke-dasharray="2 2"/>' +
			'</svg>'
		);
	}
	if (nums.length === 1) {
		return (
			`<svg class="kpi-spark" width="42" height="16" viewBox="0 0 42 16" aria-hidden="true">` +
			`<line x1="2" y1="8" x2="40" y2="8" stroke="${color}" stroke-width="1.35" stroke-opacity="0.45"/>` +
			`<rect x="19.5" y="6.5" width="3" height="3" fill="${color}"/>` +
			`</svg>`
		);
	}
	const min = Math.min(...nums);
	const max = Math.max(...nums);
	const span = max - min || 1;
	const coords = nums.map((val, idx) => {
		const x = nums.length === 1 ? 21 : 2 + (idx * 38) / (nums.length - 1);
		const y = nums.length === 1 ? 8 : 13 - ((val - min) / span) * 10;
		return { x: Number(x.toFixed(1)), y: Number(y.toFixed(1)) };
	});
	const polyPoints = coords.map((c) => `${c.x},${c.y}`).join(' ');
	const rects = coords
		.map(
			(c) =>
				`<rect x="${(c.x - 1.5).toFixed(1)}" y="${(c.y - 1.5).toFixed(1)}" width="3" height="3" fill="${color}"/>`,
		)
		.join('');
	return (
		`<svg class="kpi-spark" width="42" height="16" viewBox="0 0 42 16" aria-hidden="true">` +
		`<polyline fill="none" stroke="${color}" stroke-width="1.35" points="${polyPoints}"/>` +
		`${rects}` +
		`</svg>`
	);
}

const TOKEN_CSS_DECLS = Object.entries(DESIGN_TOKENS)
	.map(([k, v]) => `  ${k}: ${v};`)
	.join('\n');

export const SLATE_TONAL_CSS = `
*, *::before, *::after { box-sizing: border-box; }
html, body {
  margin: 0; padding: 0;
  background: #0c0f15;
  color: #e6edf3;
  font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
  -webkit-text-size-adjust: 100%;
}
.num { font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; font-variant-numeric: tabular-nums; }
.mono { font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; }
.hidden { display: none !important; }

.board {
${TOKEN_CSS_DECLS}
  --surf: var(--surface);
  --bdr: var(--border);
  --bdr-hi: var(--border-hi);
  --hair: var(--hairline);
  --ok: var(--green);
  --warn: var(--gold);
  --crit: var(--red);
  --hover-legacy: #1d2637;
  position: relative;
  width: ${LOCKED_GEOMETRY.width}px;
  max-width: ${LOCKED_GEOMETRY.width}px;
  height: ${LOCKED_GEOMETRY.height}px;
  min-height: ${LOCKED_GEOMETRY.height}px;
  margin: 0 auto;
  background: var(--bg);
  border: 1px solid #242e40;
  border-radius: var(--r-frame);
  padding: 10px 12px 12px;
  display: flex;
  flex-direction: column;
  gap: 8px;
  color: var(--ink);
  color-scheme: dark;
  overflow: hidden;
}

.dot { width: 5.5px; height: 5.5px; border-radius: 50%; display: inline-block; flex-shrink: 0; }
.tone-good {
  background: linear-gradient(135deg, rgba(90,168,130,0.06) 0%, var(--surf) 76%);
  border-color: rgba(90,168,130,0.22);
}
.tone-neutral { background: var(--surf); border-color: var(--bdr); }
.tone-watch {
  background: linear-gradient(135deg, rgba(184,148,76,0.07) 0%, var(--surf) 76%);
  border-color: rgba(184,148,76,0.28);
}
.tone-critical {
  background: linear-gradient(135deg, rgba(224,93,101,0.18) 0%, var(--surf) 76%);
  border-color: rgba(224,93,101,0.62);
}

@keyframes routineFade {
  0% { opacity: 0.42; }
  100% { opacity: 1; }
}
@keyframes watchArrival {
  0% { box-shadow: 0 0 0 2px rgba(184,148,76,0.45); }
  100% { box-shadow: 0 0 0 0 rgba(184,148,76,0); }
}
@keyframes criticalBeacon {
  0%, 100% { border-color: rgba(224,93,101,0.85); box-shadow: 0 0 0 0 rgba(224,93,101,0.25), inset 0 0 10px rgba(224,93,101,0.09); }
  50% { border-color: rgba(224,93,101,0.34); box-shadow: 0 0 0 3px rgba(224,93,101,0), inset 0 0 3px rgba(224,93,101,0.02); }
}
@keyframes dotBeacon {
  0%, 100% { opacity: 1; box-shadow: 0 0 0 3px rgba(224,93,101,0.28); }
  50% { opacity: 0.4; box-shadow: 0 0 0 0 rgba(224,93,101,0); }
}
.is-tier0-tick { animation: routineFade 700ms ease-out; }
.is-tier1-watch { animation: watchArrival 1.6s ease-out 1; }
.is-beacon { animation: criticalBeacon 1.9s ease-in-out infinite; }
.is-dot-beacon { animation: dotBeacon 1.9s ease-in-out infinite; }

/* Header */
.b-head {
  height: 24px; flex-shrink: 0;
  display: flex; align-items: center; justify-content: space-between;
  padding-bottom: 5px; border-bottom: 1px solid var(--hair);
}
.b-head-l { display: flex; align-items: baseline; gap: 10px; min-width: 0; }
.b-title { font-size: 13.5px; font-weight: 600; letter-spacing: -0.01em; }
.b-branch { font-size: 10px; color: var(--dim); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.b-head-r { display: flex; align-items: center; gap: 10px; font-size: 9.5px; color: var(--muted); flex-shrink: 0; }
.b-status { display: inline-flex; align-items: center; gap: 5px; color: var(--ink); }
.b-sound { background: none; border: none; color: var(--muted); font: inherit; cursor: pointer; padding: 0; }
.b-sound:hover { color: var(--ink); }
.mode-toggle { display: inline-flex; background: var(--surf); border: 1px solid var(--bdr); border-radius: var(--r-badge); padding: 1px; gap: 1px; }
.mode-btn {
  background: none; border: none; color: var(--dim); font: inherit; font-size: 8.5px;
  padding: 1.5px 6px; border-radius: var(--r-bar); cursor: pointer;
}
.mode-btn.is-active { background: var(--elev); color: var(--ink); }

/* Needs you */
.anchor { position: relative; flex-shrink: 0; }
.b-needs {
  background: var(--surf); border: 1px solid var(--bdr); border-radius: var(--r-card);
  padding: 6px 10px; min-height: 34px; max-height: 60px; overflow-y: auto;
  display: flex; flex-direction: column; justify-content: center; gap: 3px;
}
.b-needs.has-ask {
  background: linear-gradient(135deg, rgba(224,93,101,0.10) 0%, var(--surf) 74%);
  border-color: rgba(224,93,101,0.52);
  min-height: 52px;
}
.b-needs-h { display: flex; align-items: center; justify-content: space-between; font-size: 9.5px; font-weight: 600; color: var(--ink); }
.b-needs-lbl { display: inline-flex; align-items: center; gap: 6px; }
.b-needs-meta { font-size: 8.5px; color: var(--dim); font-weight: 400; }
.b-needs-clear { display: flex; align-items: center; justify-content: space-between; font-size: 9.5px; color: var(--muted); }
.b-needs-ok { display: inline-flex; align-items: center; gap: 6px; }
.needs-item { font-size: 9.5px; }
.needs-summary {
  list-style: none; display: flex; align-items: center; justify-content: space-between; gap: 8px; cursor: pointer;
}
.needs-summary::-webkit-details-marker { display: none; }
.needs-detail {
  margin-top: 4px; padding-top: 4px; border-top: 1px solid var(--hair);
  display: flex; flex-direction: column; gap: 3px; font-size: 8.5px; color: var(--muted);
}
.needs-link {
  color: var(--blue); text-decoration: none; font-size: 8.5px; font-weight: 500;
  border: 1px solid var(--bdr-hi); background: var(--elev); padding: 1.5px 6px; border-radius: var(--r-badge);
}
.needs-link:hover { background: var(--hover); }
.needs-cmd { font-size: 8px; color: var(--ink); background: var(--bg); padding: 2px 5px; border-radius: var(--r-badge); }

/* 4 KPI Cards */
.b-kpis { display: grid; grid-template-columns: repeat(4, minmax(0, 1fr)); gap: 6px; flex-shrink: 0; }
.kpi-btn {
  border: 1px solid var(--bdr); border-radius: var(--r-card);
  padding: 6px 9px; height: 52px; display: flex; flex-direction: column; justify-content: space-between;
  cursor: pointer; text-align: left; color: inherit; font-family: inherit; font-size: 9px;
  transition: background 110ms ease, border-color 120ms ease;
}
.kpi-btn:hover { background: var(--elev); border-color: var(--bdr-hi); }
.kpi-btn.is-open { border-color: var(--blue); box-shadow: 0 0 0 1px rgba(91,155,248,0.55); }
.kpi-top { display: flex; justify-content: space-between; align-items: center; font-size: 9px; color: var(--muted); }
.kpi-mid { display: flex; align-items: flex-end; justify-content: space-between; gap: 4px; }
.kpi-val { font-size: 15px; font-weight: 600; line-height: 1.05; }
.kpi-sub { font-size: 8px; color: var(--dim); margin-top: 1px; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.delta-good { font-size: 8.5px; color: var(--ok); }
.delta-watch { font-size: 8.5px; color: var(--warn); }
.delta-critical { font-size: 8.5px; color: var(--crit); }
.delta-neutral { font-size: 8.5px; color: var(--muted); }

/* 4 Health Pills */
.b-pills { display: grid; grid-template-columns: repeat(4, minmax(0, 1fr)); gap: 6px; flex-shrink: 0; }
.pill-btn, .pill-details {
  position: relative; background: var(--surf); border: 1px solid var(--bdr); border-radius: var(--r-card);
  padding: 5px 8px; height: 40px; display: flex; flex-direction: column; justify-content: center; gap: 2px;
  cursor: pointer; text-align: left; color: inherit; font-family: inherit; font-size: 8.5px; min-width: 0;
}
.pill-btn:hover, .pill-details:hover { background: var(--elev); border-color: var(--bdr-hi); }
.pill-btn.is-open { border-color: var(--blue); box-shadow: 0 0 0 1px rgba(91,155,248,0.55); }
.pill-details > summary { list-style: none; display: flex; flex-direction: column; gap: 2px; cursor: pointer; }
.pill-details > summary::-webkit-details-marker { display: none; }
.pill-top { display: flex; justify-content: space-between; align-items: center; gap: 4px; font-size: 8.5px; color: var(--muted); }
.pill-top strong { color: var(--ink); font-size: 9px; font-weight: 600; white-space: nowrap; }
.pill-sub { font-size: 7.8px; color: var(--dim); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.pill-btn.is-alert-red {
  background: linear-gradient(135deg, rgba(224,93,101,0.20) 0%, var(--surf) 76%);
  border-color: rgba(224,93,101,0.62);
}
.pill-btn.is-alert-red .alert-st { color: var(--crit); }
.pill-btn.mem-active {
  background: linear-gradient(135deg, rgba(90,168,130,0.06) 0%, var(--surf) 76%);
  border-color: rgba(90,168,130,0.22);
}
.pill-btn.mem-active .mem-st { color: var(--ok); }
.pill-btn.mem-dreaming {
  background: linear-gradient(135deg, rgba(167,139,250,0.10) 0%, var(--surf) 76%);
  border-color: rgba(167,139,250,0.34);
}
.pill-btn.mem-dreaming .mem-st { color: var(--purple); }
.pill-btn.mem-watch {
  background: linear-gradient(135deg, rgba(184,148,76,0.07) 0%, var(--surf) 76%);
  border-color: rgba(184,148,76,0.28);
}
.pill-btn.mem-watch .mem-st { color: var(--warn); }
.pill-btn.mem-killed {
  background: linear-gradient(135deg, rgba(224,93,101,0.20) 0%, var(--surf) 76%);
  border-color: rgba(224,93,101,0.62);
}
.pill-btn.mem-killed .mem-st { color: var(--crit); }

/* Tab bar */
.b-tabs {
  height: 26px; flex-shrink: 0;
  display: flex; align-items: center; justify-content: space-between;
  border-bottom: 1px solid var(--bdr); font-size: 10px;
}
.b-tabs-l { display: flex; align-items: center; gap: 12px; }
.tab-item {
  color: var(--muted); font-weight: 500; height: 26px; display: inline-flex; align-items: center; gap: 4px;
  border-bottom: 2px solid transparent; background: none; border-top: none; border-left: none; border-right: none;
  padding: 0; font-family: inherit; font-size: inherit; cursor: pointer;
}
.tab-item.is-active { color: var(--ink); border-bottom-color: var(--blue); }
.tab-item.is-locked { color: #3d485a; cursor: not-allowed; }
.tab-ind { font-size: 9px; line-height: 1; }
.tab-ind-done { color: var(--ok); }
.tab-ind-active { color: var(--blue); }
.tab-ind-mem { color: var(--ok); }
.tab-r { display: flex; align-items: center; gap: 5px; }
.log-btn {
  font-size: 8.5px; font-weight: 500; color: var(--muted); background: var(--surf);
  border: 1px solid var(--bdr); border-radius: var(--r-inner); padding: 2.5px 8px; cursor: pointer;
}
.log-btn:hover { color: var(--ink); background: var(--elev); border-color: var(--blue); }
.log-btn.is-dis { color: #3e495c; border-color: #192130; cursor: default; }

/* 2-column bounded workspace */
.workspace {
  flex: 1; min-height: 0; position: relative;
  display: grid; grid-template-columns: 184px minmax(0, 1fr); gap: 8px;
}
.col-box {
  position: relative; background: var(--surf); border: 1px solid var(--bdr);
  border-radius: var(--r-card); padding: 8px 9px;
  display: flex; flex-direction: column; gap: 6px; min-height: 0; overflow: hidden;
}
.col-h { display: flex; justify-content: space-between; align-items: center; font-size: 10px; font-weight: 600; flex-shrink: 0; }
.col-h span:last-child { font-size: 8.5px; font-weight: 400; color: var(--dim); }
.scroll-y { flex: 1; min-height: 0; overflow-y: auto; display: flex; flex-direction: column; gap: 5px; padding-right: 3px; }
.scroll-y::-webkit-scrollbar { width: 4px; }
.scroll-y::-webkit-scrollbar-thumb { background: #2a364b; border-radius: 4px; }

/* Agents rail */
.ag-card {
  background: var(--elev); border: 1px solid #263246; border-radius: var(--r-inner);
  padding: 6px 7px; font-size: 8.5px; color: var(--muted); flex-shrink: 0;
}
.ag-card[open] { border-color: var(--blue); background: var(--hover); }
.ag-summary { list-style: none; display: flex; flex-direction: column; gap: 3.5px; cursor: pointer; }
.ag-summary::-webkit-details-marker { display: none; }
.ag-top { display: flex; justify-content: space-between; align-items: center; gap: 4px; font-size: 9px; }
.ag-name { font-weight: 600; color: var(--ink); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.cache-good { color: var(--ok); font-weight: 600; }
.cache-neutral { color: var(--muted); }
.cache-low { color: var(--crit); font-weight: 600; }
.ctx-row { display: flex; align-items: center; gap: 5px; }
.ctx-lbl { font-size: 7.5px; color: var(--dim); white-space: nowrap; }
.ctx-bar { flex: 1; height: 3.5px; background: #0c1018; border-radius: var(--r-bar); overflow: hidden; }
.ctx-bar > i { display: block; height: 100%; background: var(--blue); border-radius: var(--r-bar); }
.ctx-bar > i.warn { background: var(--warn); }
.ag-exp { margin-top: 4px; padding-top: 4px; border-top: 1px solid var(--hair); display: flex; flex-direction: column; gap: 2.5px; font-size: 8px; }
.ag-exp-kv { display: flex; justify-content: space-between; gap: 6px; color: var(--dim); }
.ag-exp-kv span:last-child { color: var(--ink); text-align: right; }
.ag-tier { font-size: 7.5px; color: var(--dim); padding: 0.5px 4px; border-radius: var(--r-badge); background: var(--bg); }

/* Popovers, drawers, tooltips */
.popover {
  position: absolute; top: calc(100% + 5px); right: 0; width: 282px; max-width: calc(100% - 8px);
  background: #161e2c; border: 1px solid #32425c; border-radius: var(--r-card);
  padding: 10px 11px; z-index: 40; box-shadow: 0 18px 42px rgba(0,0,0,0.72);
  display: flex; flex-direction: column; gap: 5.5px; font-size: 9px;
}
.popover[hidden] { display: none !important; }
.popover.is-open { display: flex; }
.popover.align-left { left: 0; right: auto; }
.popover.align-right { right: 0; left: auto; }
.pop-h { display: flex; justify-content: space-between; align-items: center; padding-bottom: 5px; border-bottom: 1px solid var(--hair); font-weight: 600; font-size: 10px; color: var(--ink); }
.pop-kv { display: flex; justify-content: space-between; align-items: center; gap: 8px; }
.pop-kv span:first-child { color: var(--muted); }
.pop-kv span:last-child { color: var(--ink); font-weight: 500; text-align: right; }
.pop-why { font-size: 8.5px; color: var(--muted); line-height: 1.4; padding-top: 5px; border-top: 1px solid var(--hair); }
.pop-foot { display: flex; justify-content: space-between; align-items: center; padding-top: 5px; border-top: 1px solid var(--hair); font-size: 8px; color: var(--dim); }
.workspace .drawer-scrim, .drawer-scrim {
  position: absolute; inset: 0; background: rgba(7, 10, 15, 0.52);
  z-index: 35; display: none;
}
.workspace .drawer-scrim.is-open, .drawer-scrim.is-open { display: block; }
.workspace .overlay-drawer, .overlay-drawer, .side-drawer {
  position: absolute; top: 0; right: 0; bottom: 0; width: 274px; max-width: calc(100% - 12px);
  background: #161e2c; border: 1px solid #32425c; border-radius: var(--r-card);
  padding: 9px 10px; z-index: 40; box-shadow: -14px 0 36px rgba(0,0,0,0.72);
  display: none; flex-direction: column; gap: 6px; overflow: hidden;
}
.workspace .overlay-drawer.is-open, .overlay-drawer.is-open { display: flex; }
.side-drawer { display: flex; }
.feed-drawer, .workspace .overlay-drawer.feed-drawer { width: 356px; max-width: calc(100% - 12px); }
.has-tip { position: relative; }
.has-tip::after {
  content: attr(data-tip);
  position: absolute; left: 50%; bottom: calc(100% + 4px); transform: translateX(-50%);
  background: #161e2c; border: 1px solid #32425c; border-radius: var(--r-badge);
  color: var(--ink); font-size: 8px; padding: 3px 6px; white-space: nowrap;
  opacity: 0; pointer-events: none;
  transition: opacity 120ms ease 350ms;
}
.has-tip:hover::after, .has-tip:focus-visible::after { opacity: 1; }
.kpi-spark { flex-shrink: 0; display: block; }

/* Drawers & buttons (U4) */
.drawer-tabs { display: flex; align-items: center; gap: 5px; }
.drawer-tab-btn {
  display: inline-flex; align-items: center; gap: 4px;
  font-size: 8.5px; font-weight: 500; font-family: inherit;
  color: var(--muted); background: var(--surf);
  border: 1px solid var(--bdr); border-radius: var(--r-inner);
  padding: 2.5px 7px; cursor: pointer;
}
.drawer-tab-btn:hover:not(:disabled) { color: var(--ink); background: var(--elev); border-color: var(--blue); }
.drawer-tab-btn.has-urgent { border-color: rgba(224,93,101,0.52); background: rgba(224,93,101,0.08); color: var(--ink); }
.drawer-tab-btn:disabled, .drawer-tab-btn.is-dis { color: #3e495c; border-color: #192130; cursor: default; opacity: 0.7; }
.drawer-badge {
  display: inline-flex; align-items: center; justify-content: center;
  min-width: 14px; height: 14px; padding: 0 4px; border-radius: 7px;
  font-size: 7.5px; font-weight: 600; background: var(--elev); color: var(--ink);
}
.b-status-txt { color: inherit; }
.kpi-pop, .pill-pop { z-index: 45; }
.drawer-badge.amber { background: rgba(184,148,76,0.22); color: #e2c278; }
.drawer-badge.red { background: rgba(224,93,101,0.24); color: #f28b92; }
.drawer-head {
  display: flex; align-items: center; justify-content: space-between; gap: 8px;
  padding-bottom: 6px; border-bottom: 1px solid var(--hair); flex-shrink: 0;
}
.drawer-title { font-size: 11px; font-weight: 600; color: var(--ink); }
.drawer-sub { font-size: 8px; color: var(--dim); }
.drawer-seq { font-size: 8px; color: var(--dim); margin-left: 6px; white-space: nowrap; flex-shrink: 0; }
.drawer-close {
  background: var(--elev); border: 1px solid var(--bdr); color: var(--muted);
  border-radius: var(--r-badge); font-size: 9px; padding: 2px 6px; cursor: pointer;
  white-space: nowrap; flex-shrink: 0;
}
.drawer-close:hover { color: var(--ink); border-color: var(--bdr-hi); }
.drawer-meta { display: flex; flex-direction: column; gap: 3px; font-size: 8.5px; color: var(--muted); }
.meta-row { display: flex; justify-content: space-between; gap: 6px; }
.drawer-body { flex: 1; min-height: 0; overflow-y: auto; display: flex; flex-direction: column; gap: 5px; }
.drawer-foot { padding-top: 6px; border-top: 1px solid var(--hair); font-size: 8px; color: var(--dim); }
.drawer-empty { font-size: 9px; color: var(--dim); padding: 14px 8px; text-align: center; }
.pr-visuals-drawer, .event-log-drawer, .feed-drawer { color: var(--ink); }
.visual-grid { display: grid; grid-template-columns: 1fr; gap: 6px; }
.visual-card { margin: 0; background: var(--elev); border: 1px solid var(--bdr); border-radius: var(--r-inner); padding: 6px; }
.visual-card img { width: 100%; height: auto; display: block; border-radius: var(--r-badge); }
.visual-card figcaption { font-size: 11px; color: var(--muted); margin-top: 4px; line-height: 1.3; }
.visual-skeleton { height: 96px; border-radius: var(--r-inner); background: var(--elev); border: 1px dashed var(--bdr-hi); }
.flt-row { display: flex; align-items: center; gap: 4px; flex-shrink: 0; }
.ev-row {
  background: var(--elev); border: 1px solid var(--hair); border-radius: var(--r-inner);
  padding: 5px 7px; font-size: 8px; display: grid;
  grid-template-columns: 34px 44px minmax(0, 1fr); align-items: baseline; gap: 6px;
}
.ev-at { font-size: 7.5px; color: var(--dim); white-space: nowrap; }
.ev-kind { font-weight: 600; color: var(--blue); font-size: 7.8px; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.ev-detail { color: var(--ink); min-width: 0; overflow-wrap: anywhere; }
.feed-alert {
  background: rgba(224,93,101,0.12); border: 1px solid rgba(224,93,101,0.45);
  border-radius: var(--r-inner); padding: 5px 7px; font-size: 8.5px; color: #f28b92;
}
.fd-summary { display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); gap: 5px; font-size: 8.5px; color: var(--muted); }
.fd-stat {
  background: var(--surf); border: 1px solid var(--bdr); border-radius: var(--r-inner);
  padding: 4px 6px; display: flex; justify-content: space-between; align-items: center; gap: 4px;
  color: var(--ink); font-weight: 500; font-size: 8px;
}
.fd-filters, .fd-tabs { display: flex; align-items: center; gap: 4px; }
.feed-row {
  background: var(--elev); border: 1px solid var(--bdr); border-radius: var(--r-inner);
  padding: 6px 7px; display: flex; flex-direction: column; gap: 3px; font-size: 8.5px;
}
.feed-row-top { display: flex; align-items: center; justify-content: space-between; gap: 6px; }
.feed-route { font-weight: 600; color: var(--ink); font-size: 8.5px; }
.feed-at { font-size: 7.5px; color: var(--dim); }
.feed-row-meta { display: flex; align-items: center; justify-content: space-between; gap: 6px; font-size: 7.8px; color: var(--dim); }
.feed-key { color: var(--muted); }
.feed-summary { color: var(--ink); line-height: 1.3; }
.feed-badges { display: flex; align-items: center; gap: 4px; }

/* Shared badges, strips, buttons, panels (U5..U9) */
.ex-badge {
  display: inline-flex; align-items: center; padding: 1px 5px; border-radius: var(--r-badge);
  font-size: 7.5px; font-weight: 600; background: var(--elev); color: var(--muted); border: 1px solid var(--bdr);
}
.ex-badge.red, .red { color: #f28b92; border-color: rgba(224,93,101,0.45); background: rgba(224,93,101,0.12); }
.ex-badge.amber, .amber { color: #e2c278; border-color: rgba(184,148,76,0.45); background: rgba(184,148,76,0.12); }
.ex-badge.gold, .gold { color: #e2c278; border-color: rgba(184,148,76,0.45); background: rgba(184,148,76,0.12); }
.ex-badge.blue, .blue { color: #8ab8fb; border-color: rgba(91,155,248,0.42); background: rgba(91,155,248,0.12); }
.ex-badge.green, .green { color: #7ecba3; border-color: rgba(90,168,130,0.42); background: rgba(90,168,130,0.12); }
.top-strip { display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); gap: 6px; flex-shrink: 0; }
.stat-box, .stat-btn {
  background: var(--elev); border: 1px solid var(--bdr); border-radius: var(--r-inner);
  padding: 6px 8px; display: flex; flex-direction: column; gap: 2px;
  text-align: left; color: var(--ink); font-family: inherit; min-width: 0;
}
.stat-btn { cursor: pointer; }
.stat-btn:hover { background: var(--hover); border-color: var(--bdr-hi); }
.stat-btn.is-on, .f-btn.is-on { border-color: var(--blue); background: rgba(91,155,248,0.12); color: var(--ink); }
.stat-btn.is-dream { border-color: rgba(167,139,250,0.45); background: rgba(167,139,250,0.10); }
.st-k { font-size: 8px; color: var(--muted); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.st-v { font-size: 11px; font-weight: 600; color: var(--ink); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.st-s { font-size: 7.5px; color: var(--dim); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.st-cell { background: var(--elev); border: 1px solid var(--bdr); border-radius: var(--r-inner); padding: 6px 7px; display: flex; flex-direction: column; gap: 2px; }
.st-cell-top { display: flex; justify-content: space-between; align-items: center; font-size: 8.5px; font-weight: 600; color: var(--ink); }
.st-cell-sub { font-size: 7.5px; color: var(--dim); }
.scroll-wrap { flex: 1; min-height: 0; overflow-y: auto; display: flex; flex-direction: column; gap: 6px; padding-right: 2px; }
.f-btn {
  background: var(--elev); border: 1px solid var(--bdr); border-radius: var(--r-badge);
  color: var(--muted); font-family: inherit; font-size: 8px; font-weight: 500;
  padding: 2.5px 7px; cursor: pointer;
}
.f-btn:hover { color: var(--ink); border-color: var(--bdr-hi); }
.chk-item { display: flex; align-items: center; justify-content: space-between; gap: 6px; font-size: 8px; color: var(--muted); padding: 2px 0; }
.inline-panel {
  background: var(--bg); border: 1px solid var(--hair); border-radius: var(--r-inner);
  padding: 6px 8px; display: flex; flex-direction: column; gap: 3px; font-size: 8px;
}
.is-done { color: var(--ok); }
.is-miss, .is-missing { color: var(--dim); }
.is-pend { opacity: 0.78; }
.is-exp { border-color: var(--bdr-hi); }
.is-on { border-color: var(--blue); color: var(--ink); }

/* Tab 1 Build & Tab 2 Sweep v5 (U5) */
.build-panel, .sweep-panel { flex: 1; min-height: 0; display: flex; flex-direction: column; gap: 6px; }
.build-stage-note {
  background: var(--elev); border: 1px solid var(--bdr); border-radius: var(--r-inner);
  padding: 5px 8px; display: flex; flex-direction: column; gap: 2px; font-size: 8.5px; color: var(--muted); flex-shrink: 0;
}
.build-stage-item { color: var(--ink); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.build-wait { font-size: 9px; color: var(--dim); padding: 4px 2px; }
.build-lanes-grid {
  flex: 1; min-height: 0; display: grid; grid-template-columns: repeat(4, minmax(0, 1fr)); gap: 6px; overflow-y: auto;
}
.build-lane {
  background: var(--bg); border: 1px solid var(--hair); border-radius: var(--r-inner);
  padding: 6px; display: flex; flex-direction: column; gap: 5px; min-width: 0;
}
.lane-h {
  display: flex; justify-content: space-between; align-items: center;
  font-size: 8.5px; font-weight: 600; color: var(--muted); padding-bottom: 3px; border-bottom: 1px solid var(--hair);
}
.lane-chain { display: flex; flex-direction: column; gap: 4px; }
.lane-empty { font-size: 8px; color: var(--dim); padding: 8px 2px; text-align: center; }
.unit-card {
  background: var(--elev); border: 1px solid var(--bdr); border-radius: var(--r-badge);
  padding: 5px 6px; display: flex; flex-direction: column; gap: 2px; font-size: 8px;
}
.unit-top { display: flex; align-items: center; justify-content: space-between; gap: 4px; }
.unit-id { font-weight: 600; color: var(--ink); }
.unit-st { font-size: 7.5px; color: var(--ok); }
.unit-title { color: var(--muted); font-size: 7.8px; line-height: 1.25; }
.wave-tag {
  font-size: 7px; font-weight: 600; padding: 0.5px 4px; border-radius: var(--r-badge);
  background: rgba(91,155,248,0.14); color: #8ab8fb;
}
.lane-roll { display: flex; align-items: center; justify-content: center; gap: 4px; font-size: 7.5px; color: var(--warn); }
.lane-roll-txt { color: var(--warn); }
.sw-anchor { display: flex; align-items: center; justify-content: space-between; gap: 8px; font-size: 8.5px; color: var(--muted); }
.sw-anchor-t { font-weight: 600; color: var(--ink); }
.sw-anchor-m { font-size: 8px; color: var(--dim); }
.sw-blocking-btn {
  background: var(--elev); border: 1px solid var(--bdr); border-radius: var(--r-badge);
  color: var(--ink); font-size: 8px; padding: 2px 6px; cursor: pointer;
}
.sw-stepper { display: grid; grid-template-columns: repeat(5, minmax(0, 1fr)); gap: 4px; }
.sw-step {
  background: var(--elev); border: 1px solid var(--bdr); border-radius: var(--r-badge);
  padding: 4px 5px; font-size: 8px; text-align: center; color: var(--muted); cursor: pointer;
}
.sw-body { flex: 1; min-height: 0; overflow-y: auto; display: flex; flex-direction: column; gap: 6px; }
.sw-subhead { display: flex; align-items: center; justify-content: space-between; font-size: 9px; font-weight: 600; color: var(--ink); }
.sw-stage-sec { display: flex; flex-direction: column; gap: 5px; }
.sw-info { position: relative; display: inline-flex; }
.sw-info-btn {
  background: var(--elev); border: 1px solid var(--bdr); color: var(--muted);
  border-radius: 50%; width: 16px; height: 16px; font-size: 8px; cursor: pointer;
}
.sw-info-pop {
  position: absolute; top: 20px; right: 0; width: 200px; z-index: 30;
  background: #161e2c; border: 1px solid #32425c; border-radius: var(--r-inner); padding: 6px 8px; font-size: 8px; color: var(--muted);
}
.sw-group { background: var(--elev); border: 1px solid var(--bdr); border-radius: var(--r-inner); padding: 6px; }
.sw-group-h { display: flex; justify-content: space-between; align-items: center; font-size: 8.5px; font-weight: 600; color: var(--ink); margin-bottom: 4px; }
.sw-group-body { display: flex; flex-direction: column; gap: 3px; }
.sw-empty { font-size: 8.5px; color: var(--dim); padding: 6px 0; }
.sw-rev-row { background: var(--bg); border: 1px solid var(--hair); border-radius: var(--r-badge); padding: 4px 6px; font-size: 8px; }
.sw-rev-sum { cursor: pointer; display: flex; justify-content: space-between; color: var(--ink); }
.sw-rev-det { margin-top: 4px; padding-top: 4px; border-top: 1px solid var(--hair); color: var(--muted); }
.sw-funnel { display: grid; grid-template-columns: repeat(4, minmax(0, 1fr)); gap: 5px; }
.fn-box { background: var(--elev); border: 1px solid var(--bdr); border-radius: var(--r-inner); padding: 5px 6px; text-align: center; }
.fn-k { font-size: 7.5px; color: var(--dim); }
.fn-v { font-size: 11px; font-weight: 600; color: var(--ink); }
.sw-sort-meta { display: flex; justify-content: space-between; align-items: center; font-size: 8px; color: var(--muted); }
.sw-fix-grid { display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); gap: 5px; }
.fl-col { background: var(--bg); border: 1px solid var(--hair); border-radius: var(--r-inner); padding: 5px; display: flex; flex-direction: column; gap: 4px; }
.fl-h { display: flex; justify-content: space-between; align-items: center; font-size: 8px; font-weight: 600; color: var(--muted); }
.fl-done-top { display: flex; justify-content: space-between; font-size: 7.8px; color: var(--ok); }
.fl-done-list { display: flex; flex-direction: column; gap: 3px; max-height: 90px; overflow-y: auto; }
.fl-done-row { display: flex; justify-content: space-between; gap: 4px; font-size: 7.8px; color: var(--muted); }
.fl-done-pill { font-size: 7px; color: var(--ok); }
.sweep-done-beat { transition: opacity 220ms ease; }
.fl-item { background: var(--elev); border: 1px solid var(--bdr); border-radius: var(--r-badge); padding: 4px 5px; font-size: 7.8px; }
.fli-title { color: var(--ink); font-weight: 500; }
.fli-sub { color: var(--dim); font-size: 7.4px; }
.sw-checks { display: flex; flex-direction: column; gap: 3px; }
.sw-check-row { display: flex; justify-content: space-between; font-size: 8px; padding: 3px 6px; background: var(--elev); border-radius: var(--r-badge); }
.sw-kv-grid { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 4px; font-size: 8px; }
.sw-kv-grid > div { display: flex; justify-content: space-between; align-items: center; gap: 6px; }

/* Tab 3 CI & Tab 4 Release (U6) */
.tab-ci, .tab-release { flex: 1; min-height: 0; display: flex; flex-direction: column; gap: 6px; }
.ci-pr-header {
  display: flex; align-items: center; justify-content: space-between; gap: 8px;
  font-size: 9px; color: var(--muted); padding-bottom: 4px; border-bottom: 1px solid var(--hair);
}
.mg-details, .rel-checks-details, .recall-details { position: relative; background: var(--elev); border: 1px solid var(--bdr); border-radius: var(--r-inner); padding: 5px 7px; }
.stat-summary { list-style: none; cursor: pointer; display: flex; flex-direction: column; gap: 2px; }
.stat-summary::-webkit-details-marker { display: none; }
.mg-panel {
  background: var(--elev); border: 1px solid #303e54; border-radius: var(--r-inner);
  padding: 7px 9px; display: grid; grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 4px 12px; font-size: 8px; flex-shrink: 0;
}
.mg-panel[hidden], .inline-panel[hidden] { display: none !important; }
.tab-ci:has(.mg-details[open]) .mg-panel[data-panel="merge-gate"],
.tab-release:has(.rel-checks-details[open]) .inline-panel[data-panel="release-checks"],
.tab-release:has(.recall-details[open]) .inline-panel[data-panel="recall-k198"] {
  display: grid !important;
}
.tab-scorecard:has([data-clean-run-details][open]) .mg-panel[data-panel="clean-run"],
.tab-scorecard:has([data-trial-details][open]) .mg-panel[data-panel="trial"] {
  display: flex !important;
}
.mg-item { display: flex; justify-content: space-between; font-size: 7.8px; color: var(--muted); }
.round-box, .stage-box { background: var(--bg); border: 1px solid var(--hair); border-radius: var(--r-inner); padding: 6px 8px; display: flex; flex-direction: column; gap: 4px; }
.round-head, .stage-head { display: flex; justify-content: space-between; align-items: center; font-size: 8.5px; font-weight: 600; color: var(--ink); }
.round-meta, .stage-meta { font-size: 7.8px; color: var(--dim); }
.c-empty, .r-empty { font-size: 8.5px; color: var(--dim); padding: 6px 0; }
.c-row, .r-row { background: var(--elev); border: 1px solid var(--bdr); border-radius: var(--r-badge); padding: 4px 6px; font-size: 8px; display: flex; justify-content: space-between; gap: 6px; }
.c-main, .r-main { display: flex; flex-direction: column; gap: 1px; min-width: 0; }
.c-title, .r-title { color: var(--ink); font-weight: 500; }
.c-kind, .c-detail { font-size: 7.5px; color: var(--dim); }
.round-done, .stage-done { background: var(--elev); border: 1px solid var(--bdr); border-radius: var(--r-inner); padding: 5px 7px; font-size: 8px; }
.round-done-top, .stage-done-top { display: flex; justify-content: space-between; align-items: center; cursor: pointer; color: var(--ink); }
.stage-done-r { color: var(--dim); font-size: 7.5px; }
.round-done-body, .stage-done-body { margin-top: 4px; padding-top: 4px; border-top: 1px solid var(--hair); display: flex; flex-direction: column; gap: 3px; }
.roll-bar { background: var(--elev); border: 1px solid var(--bdr); border-radius: var(--r-inner); padding: 6px 8px; display: flex; flex-direction: column; gap: 4px; font-size: 8px; }
.roll-body { display: flex; flex-direction: column; gap: 3px; }
.roll-row { display: flex; justify-content: space-between; font-size: 8px; color: var(--muted); }
.handoff-confirmed { color: var(--ok); }
.handoff-unconfirmed { color: var(--warn); }

/* Tab 5 Drift (U7) */
.drift-panel { flex: 1; min-height: 0; display: flex; flex-direction: column; gap: 6px; }
.ledger-box { flex: 1; min-height: 0; background: var(--bg); border: 1px solid var(--hair); border-radius: var(--r-inner); padding: 6px 8px; display: flex; flex-direction: column; gap: 5px; }
.ledger-head { display: flex; justify-content: space-between; align-items: center; font-size: 8.5px; font-weight: 600; color: var(--ink); }
.drift-rows { display: flex; flex-direction: column; gap: 4px; }
.drift-empty { font-size: 8.5px; color: var(--dim); padding: 10px 0; text-align: center; }
.d-row {
  display: flex; flex-direction: column; gap: 4px; padding: 5.5px 5px; margin: 0 -5px;
  border-bottom: 1px solid var(--hair); border-radius: var(--r-inner);
  background: transparent; border-left: none; border-right: none; border-top: none;
  width: calc(100% + 10px); text-align: left; color: inherit; font-family: inherit; cursor: pointer;
}
.d-row:last-child { border-bottom: none; }
.d-row:hover, .d-row.is-exp { background: var(--hover); }
.d-main { display: flex; justify-content: space-between; align-items: center; gap: 6px; font-size: 8px; }
.d-title { color: var(--ink); font-weight: 500; }
.d-stage, .d-lever, .drift-kind-lbl { font-size: 7.5px; color: var(--dim); }
.d-exp { margin-top: 4px; padding-top: 4px; border-top: 1px solid var(--hair); font-size: 7.8px; color: var(--muted); }
.radar-bar { background: var(--elev); border: 1px solid var(--bdr); border-radius: var(--r-inner); padding: 6px 8px; display: flex; flex-direction: column; gap: 4px; }
.radar-top { display: flex; justify-content: space-between; align-items: center; font-size: 8.5px; }
.radar-title { font-weight: 600; color: var(--ink); }
.radar-stamp { font-size: 7.5px; color: var(--dim); }
.radar-body { display: flex; flex-direction: column; gap: 3px; }
.radar-row { display: flex; justify-content: space-between; font-size: 8px; color: var(--muted); }
.radar-area { color: var(--ink); }
.radar-tag { font-size: 7.5px; color: var(--warn); }
.radar-empty { font-size: 8px; color: var(--dim); }

/* Tab 6 Scorecard (U8) */
.stage-card { background: var(--bg); border: 1px solid var(--hair); border-radius: var(--r-inner); padding: 6px 8px; display: flex; flex-direction: column; gap: 5px; }
.stage-h { display: flex; justify-content: space-between; align-items: center; font-size: 8.5px; font-weight: 600; color: var(--ink); }
.stage-grid { display: grid; grid-template-columns: repeat(4, minmax(0, 1fr)); gap: 5px; }
.split-bar-wrap { display: flex; flex-direction: column; gap: 3px; }
.split-bar { height: 6px; border-radius: var(--r-bar); background: var(--elev); overflow: hidden; display: flex; }
.split-meta { display: flex; justify-content: space-between; font-size: 7.5px; color: var(--dim); }
.pillar-grid { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 6px; }
.pillar-card { background: var(--elev); border: 1px solid var(--bdr); border-radius: var(--r-inner); padding: 6px 8px; display: flex; flex-direction: column; gap: 3px; }
.pillar-h { display: flex; justify-content: space-between; align-items: center; padding-bottom: 4px; border-bottom: 1px solid var(--hair); font-size: 8.5px; font-weight: 600; color: var(--ink); margin-bottom: 2px; }
.p-kv { display: flex; justify-content: space-between; font-size: 8px; color: var(--muted); }
.foot-bar { background: var(--elev); border: 1px solid var(--bdr); border-radius: var(--r-inner); padding: 5px 8px; font-size: 8px; }
.foot-top { display: flex; justify-content: space-between; align-items: center; cursor: pointer; color: var(--ink); font-weight: 500; }
.hist-row { display: flex; justify-content: space-between; font-size: 7.8px; color: var(--muted); padding: 2px 0; }

/* Tab 7 Memory (U9) */
.mem-tab { flex: 1; min-height: 0; display: flex; flex-direction: column; gap: 6px; }
.mem-pr-head { display: flex; justify-content: space-between; align-items: center; font-size: 8.5px; color: var(--muted); }
.mem-alert-crit {
  display: flex; align-items: center; gap: 6px; padding: 5px 8px; border-radius: var(--r-inner);
  background: rgba(224,93,101,0.16); border: 1px solid rgba(224,93,101,0.55); font-size: 8.5px; color: #f28b92;
}
.mem-alert-dot { width: 6px; height: 6px; border-radius: 50%; background: var(--crit); flex-shrink: 0; }
.mem-alert-msg { color: #f28b92; font-weight: 500; }
.flow-card {
  background: var(--bg); border: 1px solid var(--hair); border-radius: var(--r-inner);
  padding: 7px 9px; display: flex; flex-direction: column; gap: 6px; flex-shrink: 0;
}
.zone-labels {
  display: grid; grid-template-columns: 2fr 1px 1fr; gap: 8px;
  font-size: 7.5px; font-weight: 600; color: var(--dim);
}
.shelves-split { display: grid; grid-template-columns: 2fr 1px 1fr; gap: 8px; align-items: stretch; }
.ro-trio { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 6px; }
.v-div { width: 1px; background: var(--bdr); }
.shelf {
  background: var(--elev); border: 1px solid var(--bdr); border-radius: var(--r-inner);
  padding: 6px 7px; display: flex; flex-direction: column; gap: 4px;
  color: var(--ink); font-family: inherit; text-align: left;
}
.shelf.is-l3 { border-color: rgba(90,168,130,0.38); background: linear-gradient(135deg, rgba(90,168,130,0.08) 0%, var(--elev) 75%); cursor: pointer; }
.sh-top { display: flex; justify-content: space-between; align-items: center; gap: 4px; font-size: 8.5px; font-weight: 600; }
.sh-bar { height: 4px; background: var(--bg); border-radius: var(--r-bar); overflow: hidden; }
.sh-bar > i { display: block; height: 100%; background: var(--blue); border-radius: var(--r-bar); }
.shelf.is-l3 .sh-bar > i { background: var(--ok); }
.sh-meta { display: flex; justify-content: space-between; align-items: center; font-size: 7.5px; color: var(--dim); }
.dream-bars { display: flex; align-items: center; gap: 2px; height: 6px; }
.conduit-svg { width: 100%; height: 34px; display: block; }
.end-strip { display: grid; grid-template-columns: 2fr 1px 1fr; gap: 8px; align-items: center; }
.end-chip {
  background: var(--elev); border: 1px solid var(--bdr); border-radius: var(--r-badge);
  padding: 4px 7px; display: flex; justify-content: space-between; align-items: center; font-size: 8px; color: var(--muted);
}
.end-chip.is-cur { border-color: rgba(90,168,130,0.35); color: var(--ok); }
.feed-box {
  flex: 1; min-height: 0; background: var(--bg); border: 1px solid var(--hair); border-radius: var(--r-inner);
  padding: 6px 8px; display: flex; flex-direction: column; gap: 5px;
}
.feed-head { display: flex; justify-content: space-between; align-items: center; gap: 8px; font-size: 8.5px; font-weight: 600; color: var(--ink); }
.view-tabs { display: inline-flex; gap: 4px; }
.mem-kind { font-size: 7.5px; font-weight: 600; padding: 1px 4px; border-radius: var(--r-badge); background: var(--elev); color: var(--muted); }
.mem-kind-use { color: var(--ok); background: rgba(90,168,130,0.14); }
.mem-kind-upd { color: var(--blue); background: rgba(91,155,248,0.14); }
.mem-kind-dream { color: var(--purple); background: rgba(167,139,250,0.14); }
.mem-empty { font-size: 8.5px; color: var(--dim); padding: 10px 0; text-align: center; }
.m-main { display: flex; justify-content: space-between; align-items: center; gap: 6px; font-size: 8px; }
.m-title { color: var(--ink); font-weight: 500; }
.m-meta { display: flex; align-items: center; gap: 6px; font-size: 7.5px; color: var(--dim); }
.m-who { color: var(--muted); }
.m-ago { color: var(--dim); }
.m-exp { margin-top: 3px; padding-top: 3px; border-top: 1px solid var(--hair); font-size: 7.8px; color: var(--muted); }
.mat-row {
  display: grid; grid-template-columns: 1.2fr 1.1fr 0.7fr 0.7fr 0.9fr 0.8fr 1fr; gap: 6px;
  align-items: center; padding: 4px 6px; border-bottom: 1px solid var(--hair); font-size: 8px; color: var(--muted);
}
.mat-head { font-size: 7.5px; font-weight: 600; color: var(--dim); border-bottom-color: var(--bdr); padding-bottom: 5px; }
.mat-role { color: var(--ink); font-weight: 500; }
.mat-acc { color: var(--dim); }
.mat-contrib, .mat-reused { color: var(--ink); font-weight: 500; }
.is-writer { color: var(--ok); }
.tip-dotted {
  border-bottom: 1px dotted var(--muted); cursor: help; position: relative;
}
.tip-dotted::after {
  content: attr(data-tooltip);
  position: absolute; left: 50%; bottom: calc(100% + 4px); transform: translateX(-50%);
  background: #161e2c; border: 1px solid #32425c; border-radius: var(--r-badge);
  color: var(--ink); font-size: 7.8px; padding: 3px 6px; white-space: nowrap;
  opacity: 0; pointer-events: none; z-index: 45;
  transition: opacity 120ms ease 350ms;
}
.tip-dotted:hover::after, .tip-dotted:focus-visible::after { opacity: 1; }

@media (max-width: 720px) {
  .board { width: 100%; max-width: 100%; min-width: 0; height: auto; min-height: 662px; overflow-x: hidden; }
  .b-head { flex-wrap: wrap; gap: 4px; }
  .b-head-r { flex-wrap: wrap; }
  .b-kpis, .b-pills { grid-template-columns: repeat(2, minmax(0, 1fr)); }
  .b-tabs { flex-wrap: wrap; gap: 4px; }
  .workspace { grid-template-columns: minmax(0, 1fr); overflow: visible; }
  .overlay-drawer { width: 100%; max-width: 100%; }
}

@media (prefers-reduced-motion: reduce) {
  .is-tier0-tick, .is-tier1-watch, .is-beacon, .is-dot-beacon { animation: none !important; }
  *, *::before, *::after { transition-duration: 0.01ms !important; transition-delay: 0ms !important; }
}
`.trim();

export function renderNeedsYouBar(snapshot, opts = {}) {
	const mode = opts.mode === 'dev' ? 'dev' : 'simple';
	const asks = Array.isArray(snapshot?.asks)
		? snapshot.asks.filter((a) => a && a.status !== 'resolved' && a.status !== 'approved')
		: [];
	if (asks.length === 0) {
		return (
			'<div class="b-needs" data-needs-state="clear">' +
			'<div class="b-needs-clear">' +
			'<span class="b-needs-ok"><span class="dot" style="background:var(--green);"></span><strong>Needs you</strong> - All clear</span>' +
			'<span class="num">0 waiting</span>' +
			'</div>' +
			'</div>'
		);
	}
	const itemsHtml = asks
		.map((ask, idx) => {
			const id = escHtml(ask.id || `ask-${idx + 1}`);
			const title = escHtml(sanitizeSimpleText(ask.title || 'Action required', mode));
			const summary = escHtml(sanitizeSimpleText(ask.summary || '', mode));
			const age = ask.age ? `<span class="num">${escHtml(toAscii(ask.age))}</span>` : '';
			const safeHref = validateSafeHref(ask.href);
			const linkHtml = safeHref
				? `<a class="needs-link" href="${escHtml(safeHref)}">Open check-in</a>`
				: '';
			const cmdHtml = ask.command
				? `<code class="needs-cmd mono">${escHtml(toAscii(ask.command))}</code>`
				: '';
			return (
				`<details class="needs-item" data-ask-id="${id}">` +
				`<summary class="needs-summary">` +
				`<span>${title}</span>` +
				`<span>${age}</span>` +
				`</summary>` +
				`<div class="needs-detail">` +
				(summary ? `<div>${summary}</div>` : '') +
				(linkHtml ? `<div>${linkHtml}</div>` : '') +
				(cmdHtml ? `<div>${cmdHtml}</div>` : '') +
				`</div>` +
				`</details>`
			);
		})
		.join('');
	return (
		`<div class="b-needs has-ask is-beacon" data-needs-state="open">` +
		`<div class="b-needs-h">` +
		`<span class="b-needs-lbl"><span class="dot is-dot-beacon" style="background:var(--red);"></span>Needs you <span class="ex-badge red num" data-needs-count="${asks.length}">${asks.length}</span></span>` +
		`<span class="num b-needs-meta">${asks.length} waiting</span>` +
		`</div>` +
		itemsHtml +
		`</div>`
	);
}

function renderMemoryPill(memory, mode) {
	const rawState = String(memory?.state || 'active').toLowerCase();
	let cls = 'mem-active';
	let label = 'Active';
	if (rawState === 'dreaming') {
		cls = 'mem-dreaming';
		label = 'Dreaming';
	} else if (rawState === 'watch') {
		cls = 'mem-watch';
		label = 'Watch';
	} else if (rawState === 'killed') {
		cls = 'mem-killed is-beacon';
		label = 'Killed';
	}
	const displayLabel = escHtml(sanitizeSimpleText(memory?.label || label, mode));
	const sub = escHtml(sanitizeSimpleText(memory?.sub || 'Ready', mode));
	return (
		`<button type="button" class="pill-btn ${cls}" data-pill="memory" aria-expanded="false" aria-controls="pill-pop-memory">` +
		`<div class="pill-top"><span>Memory</span><strong class="mem-st">${displayLabel}</strong></div>` +
		`<div class="pill-sub">${sub}</div>` +
		`</button>`
	);
}

function getBuildEvalModel(snapshot) {
	const pill = snapshot?.streams?.scorecard?.stageGrades?.topBarPill || null;
	const defaultSections = [
		{ name: 'Build', grade: 'Not measured' },
		{ name: 'Sweep', grade: 'Not measured' },
		{ name: 'CI', grade: 'Not measured' },
		{ name: 'Release', grade: 'Not measured' },
	];
	if (!pill) {
		return {
			headline: 'Not measured',
			sub: 'Waiting for eval data',
			splitLabel: '',
			sections: defaultSections,
		};
	}
	const stageNames = { build: 'Build', sweep: 'Sweep', ci: 'CI', release: 'Release' };
	const rawSection = pill.activeSection || pill.activeStage || 'Build';
	const normSectionKey = String(rawSection).trim().toLowerCase();
	const activeSection = toAscii(stageNames[normSectionKey] || rawSection);
	const activeGrade = toAscii(pill.activeGrade || 'Not measured');
	const rawSplit = pill.splitLabel || pill.splitBadge || '';
	const splitLabel = rawSplit ? toAscii(rawSplit) : '';
	let sections = defaultSections;
	if (Array.isArray(pill.sections) && pill.sections.length > 0) {
		sections = pill.sections;
	} else if (Array.isArray(pill.dropdown?.stages) && pill.dropdown.stages.length > 0) {
		sections = pill.dropdown.stages.map((s) => {
			const k = String(s?.stage || '').trim().toLowerCase();
			return {
				name: stageNames[k] || String(s?.stage || 'Stage'),
				grade: s?.grade && s.grade !== '--' ? String(s.grade) : 'Not measured',
			};
		});
	}
	return {
		headline: `${activeSection} ${activeGrade}`,
		sub: splitLabel ? `Split ${splitLabel}` : 'Per-section grades',
		splitLabel,
		sections,
	};
}

function renderBuildEvalPill(snapshot) {
	const model = getBuildEvalModel(snapshot);
	return (
		`<button type="button" class="pill-btn" data-pill="build-eval" aria-expanded="false" aria-controls="pill-pop-build-eval">` +
		`<div class="pill-top"><span>Build eval</span><strong class="num">${escHtml(model.headline)}</strong></div>` +
		`<div class="pill-sub">${escHtml(model.sub)}</div>` +
		`</button>`
	);
}

function renderKpiPopover(key, label, data, mode, alignCls) {
	const val = escHtml(toAscii(data?.value ?? 'Not measured'));
	const sub = escHtml(sanitizeSimpleText(data?.sub ?? 'Waiting for data', mode));
	const delta = data?.delta ? escHtml(toAscii(data.delta)) : 'Not measured';
	const whyByKey = {
		accuracy: 'Measures how often units pass checks on the first round without rework.',
		time: 'Tracks critical-chain speed while keeping harmless lane wait outside wall-clock time.',
		cost: 'Keeping active seats above 95% cache hit keeps multi-hour builds under budget.',
		drift: 'Tracks off-plan edits and guard nudges so items return to plan early.',
	};
	const rows = Array.isArray(data?.popoverRows) && data.popoverRows.length > 0
		? data.popoverRows.map((entry) => {
			const k = Array.isArray(entry) ? entry[0] : entry?.label;
			const v = Array.isArray(entry) ? entry[1] : entry?.value;
			return `<div class="pop-kv"><span>${escHtml(sanitizeSimpleText(k || '', mode))}</span><span class="num">${escHtml(toAscii(v ?? 'Not measured'))}</span></div>`;
		}).join('')
		: (
			`<div class="pop-kv"><span>Current</span><span class="num">${val}</span></div>` +
			`<div class="pop-kv"><span>Summary</span><span>${sub}</span></div>` +
			`<div class="pop-kv"><span>Delta</span><span class="num">${delta}</span></div>`
		);
	return (
		`<div class="popover kpi-pop ${alignCls}" id="kpi-pop-${key}" data-kpi-pop="${key}" role="dialog" aria-label="${escHtml(label)} details" data-close-on="escape backdrop" hidden>` +
		`<div class="pop-h"><span>${escHtml(label)}</span><span class="num">${val}</span></div>` +
		rows +
		`<div class="pop-why">${escHtml(sanitizeSimpleText(whyByKey[key] || '', mode))}</div>` +
		`<div class="pop-foot"><span>Read-only metric</span><span>Click outside or Esc</span></div>` +
		`</div>`
	);
}

function renderPillPopovers(snapshot, health, mode) {
	const stops = health.unplannedStops || {};
	const stopsVal = escHtml(toAscii(stops.value ?? '0'));
	const stopsSub = escHtml(sanitizeSimpleText(stops.sub ?? '0 crashes', mode));

	const checkins = health.safetyCheckins || {};
	const waiting = Number.isFinite(checkins.waiting) ? checkins.waiting : 0;
	const approved = Number.isFinite(checkins.approved) ? checkins.approved : 0;
	const checkinVal = waiting >= 1 ? `${waiting} waiting` : `${approved} approved`;

	const memory = health.memory || {};
	const memLabel = escHtml(sanitizeSimpleText(memory.label || memory.state || 'Active', mode));
	const memSub = escHtml(sanitizeSimpleText(memory.sub || 'Ready', mode));

	const evalModel = getBuildEvalModel(snapshot);
	const evalRows = evalModel.sections
		.map(
			(s) =>
				`<div class="pop-kv"><span>${escHtml(toAscii(s.name))}</span>` +
				`<span class="num">${escHtml(toAscii(s.grade || 'Not measured'))}</span></div>`,
		)
		.join('');
	const splitRow = evalModel.splitLabel
		? `<div class="pop-kv"><span>Split</span><span class="num">${escHtml(evalModel.splitLabel)}</span></div>`
		: '';

	return (
		`<div class="popover pill-pop align-left" id="pill-pop-stops" data-pill-pop="stops" role="dialog" aria-label="Unplanned stops details" data-close-on="escape backdrop" hidden>` +
		`<div class="pop-h"><span>Unplanned stops</span><span class="num">${stopsVal}</span></div>` +
		`<div class="pop-kv"><span>Breakdown</span><span>${stopsSub}</span></div>` +
		`<div class="pop-why">Unplanned stops lose in-flight work and force a cold context reload.</div>` +
		`<div class="pop-foot"><span>Read-only metric</span><span>Click outside or Esc</span></div>` +
		`</div>` +
		`<div class="popover pill-pop" id="pill-pop-checkins" data-pill-pop="checkins" style="left:25%;right:auto;" role="dialog" aria-label="Safety check-ins details" data-close-on="escape backdrop" hidden>` +
		`<div class="pop-h"><span>Safety check-ins</span><span class="num">${escHtml(checkinVal)}</span></div>` +
		`<div class="pop-kv"><span>Waiting on you</span><span class="num">${waiting}</span></div>` +
		`<div class="pop-kv"><span>Approved</span><span class="num">${approved}</span></div>` +
		`<div class="pop-why">Protected files and outward actions pause for explicit approval before continuing.</div>` +
		`<div class="pop-foot"><span>Read-only metric</span><span>Click outside or Esc</span></div>` +
		`</div>` +
		`<div class="popover pill-pop align-right" id="pill-pop-memory" data-pill-pop="memory" role="dialog" aria-label="Memory details" data-close-on="escape backdrop" hidden>` +
		`<div class="pop-h"><span>Memory</span><span>${memLabel}</span></div>` +
		`<div class="pop-kv"><span>Status</span><span>${memSub}</span></div>` +
		`<div class="pop-why">Memory shares proven project notes so agents do not repeat solved mistakes.</div>` +
		`<div class="pop-foot"><span>Read-only metric</span><span>Click outside or Esc</span></div>` +
		`</div>` +
		`<div class="popover pill-pop align-right" id="pill-pop-build-eval" data-pill-pop="build-eval" role="dialog" aria-label="Build eval details" data-close-on="escape backdrop" hidden>` +
		`<div class="pop-h"><span>Build eval</span><span class="num">${escHtml(evalModel.headline)}</span></div>` +
		`${evalRows}${splitRow}` +
		`<div class="pop-foot"><span>Section grades</span><span>Click outside or Esc</span></div>` +
		`</div>`
	);
}

function statusDotColorForState(stateText) {
	const norm = String(stateText || '').trim().toLowerCase();
	if (norm === 'complete' || norm === 'completed' || norm === 'done' || norm === 'passed') {
		return 'var(--green)';
	}
	if (norm === 'blocked' || norm === 'error' || norm === 'failed') {
		return 'var(--red)';
	}
	if (norm === 'paused' || norm === 'watch' || norm === 'waiting') {
		return 'var(--gold)';
	}
	return 'var(--blue)';
}

export function renderTopHalf(snapshot, opts = {}) {
	const mode = opts.mode === 'dev' ? 'dev' : 'simple';
	const branch = escHtml(toAscii(snapshot?.branch || 'main'));
	const rawState = sanitizeSimpleText(snapshot?.state || 'Running', mode);
	const state = escHtml(rawState);
	const statusDotColor = statusDotColorForState(rawState);
	const soundOn = opts.soundOn !== false;
	const updatedAge = escHtml(toAscii(snapshot?.updatedAge || 'just now'));
	const simpleActive = mode === 'simple' ? ' is-active' : '';
	const devActive = mode === 'dev' ? ' is-active' : '';

	const kpis = snapshot?.kpis || {};
	const kpiDefs = [
		{ key: 'accuracy', label: 'Accuracy', data: kpis.accuracy, align: 'align-left' },
		{ key: 'time', label: 'Time', data: kpis.time, align: 'align-left' },
		{ key: 'cost', label: 'Cost', data: kpis.cost, align: 'align-right' },
		{ key: 'drift', label: 'Drift', data: kpis.drift, align: 'align-right' },
	];
	const kpiCards = kpiDefs
		.map(({ key, label, data }) => {
			const tone = normalizeTone(data?.tone);
			const val = escHtml(toAscii(data?.value ?? 'Not measured'));
			const sub = escHtml(sanitizeSimpleText(data?.sub ?? 'Waiting for data', mode));
			const delta = data?.delta ? escHtml(toAscii(data.delta)) : '';
			const spark = renderSparklineSvg(data?.points, tone);
			return (
				`<button type="button" class="kpi-btn tone-${tone}" data-kpi="${key}" aria-expanded="false" aria-controls="kpi-pop-${key}">` +
				`<div class="kpi-top"><span>${label}</span>` +
				(delta ? `<span class="delta-${tone} num">${delta}</span>` : '') +
				`</div>` +
				`<div class="kpi-mid">` +
				`<div><div class="kpi-val num">${val}</div><div class="kpi-sub">${sub}</div></div>` +
				`${spark}` +
				`</div>` +
				`</button>`
			);
		})
		.join('');
	const kpiPopovers = kpiDefs
		.map(({ key, label, data, align }) => renderKpiPopover(key, label, data, mode, align))
		.join('');

	const health = snapshot?.health || {};
	const stops = health.unplannedStops || {};
	const stopsVal = escHtml(toAscii(stops.value ?? '0'));
	const stopsSub = escHtml(sanitizeSimpleText(stops.sub ?? '0 crashes', mode));
	const stopsTone = normalizeTone(stops.tone);

	const checkins = health.safetyCheckins || {};
	const waiting = Number.isFinite(checkins.waiting) ? checkins.waiting : 0;
	const approved = Number.isFinite(checkins.approved) ? checkins.approved : 0;
	const checkinCls = waiting >= 1 ? 'is-alert-red is-beacon' : 'tone-neutral';
	const checkinVal = waiting >= 1 ? `${waiting} waiting` : `${approved} approved`;
	const checkinSub = waiting >= 1 ? `${approved} approved so far` : 'None waiting on you';

	return (
		`<header class="b-head">` +
		`<div class="b-head-l">` +
		`<span class="b-title">Build Dashboard</span>` +
		`<span class="b-branch mono">${branch}</span>` +
		`</div>` +
		`<div class="b-head-r">` +
		`<span class="num">${updatedAge}</span>` +
		`<span class="b-status"><span class="dot" style="background:${statusDotColor};"></span><span class="b-status-txt">${state}</span></span>` +
		`<button type="button" class="b-sound" data-sound-toggle aria-pressed="${soundOn ? 'true' : 'false'}">${soundOn ? 'Sound on' : 'Sound off'}</button>` +
		`<div class="mode-toggle" role="group" aria-label="View mode">` +
		`<button type="button" class="mode-btn${simpleActive}" data-mode="simple" aria-pressed="${mode === 'simple' ? 'true' : 'false'}">Simple</button>` +
		`<button type="button" class="mode-btn${devActive}" data-mode="dev" aria-pressed="${mode === 'dev' ? 'true' : 'false'}">Dev</button>` +
		`</div>` +
		`</div>` +
		`</header>` +
		`<div class="anchor">${renderNeedsYouBar(snapshot, opts)}</div>` +
		`<div class="anchor"><div class="b-kpis">${kpiCards}</div>${kpiPopovers}</div>` +
		`<div class="anchor"><div class="b-pills">` +
		`<button type="button" class="pill-btn tone-${stopsTone}" data-pill="stops" aria-expanded="false" aria-controls="pill-pop-stops">` +
		`<div class="pill-top"><span>Unplanned stops</span><strong class="num">${stopsVal}</strong></div>` +
		`<div class="pill-sub">${stopsSub}</div>` +
		`</button>` +
		`<button type="button" class="pill-btn ${checkinCls}" data-pill="checkins" aria-expanded="false" aria-controls="pill-pop-checkins">` +
		`<div class="pill-top"><span>Safety check-ins</span><strong class="alert-st num">${escHtml(checkinVal)}</strong></div>` +
		`<div class="pill-sub">${escHtml(checkinSub)}</div>` +
		`</button>` +
		`${renderMemoryPill(health.memory, mode)}` +
		`${renderBuildEvalPill(snapshot)}` +
		`</div>${renderPillPopovers(snapshot, health, mode)}</div>`
	);
}

export function renderTabBar(snapshot, activeTab = 'build', opts = {}) {
	const stageOrder = ['build', 'sweep', 'ci', 'release'];
	const reached = new Set(['build']);
	if (Array.isArray(snapshot?.reachedStages)) {
		for (const s of snapshot.reachedStages) {
			if (typeof s === 'string' && s) reached.add(s.toLowerCase());
		}
	}
	const activeStage = typeof snapshot?.activeStage === 'string' && snapshot.activeStage
		? snapshot.activeStage.toLowerCase()
		: '';
	if (activeStage) {
		reached.add(activeStage);
	}
	const completed = new Set();
	if (Array.isArray(snapshot?.completedStages)) {
		for (const s of snapshot.completedStages) {
			if (typeof s === 'string' && s) completed.add(s.toLowerCase());
		}
	}
	const activeStageIdx = stageOrder.indexOf(activeStage);
	if (activeStageIdx > 0) {
		for (let i = 0; i < activeStageIdx; i += 1) {
			completed.add(stageOrder[i]);
		}
	}
	const isDoneState = /^(complete|completed|done)$/i.test(String(snapshot?.state || '').trim());
	if (isDoneState) {
		for (const s of stageOrder) {
			if (reached.has(s)) completed.add(s);
		}
	}

	const tabButtons = V270_TABS.map((tab) => {
		const isLocked = tab.stageTab && !reached.has(tab.id);
		const isActive = tab.id === activeTab && !isLocked;
		const isCompleted = tab.stageTab && !isLocked && completed.has(tab.id) && !isActive;
		const classes = ['tab-item'];
		if (isActive) classes.push('is-active');
		if (isLocked) classes.push('is-locked');
		const lockedAttrs = isLocked ? ' disabled aria-disabled="true" data-locked="true"' : '';
		const activeAttr = isActive ? ' aria-current="page"' : '';
		let indHtml = '';
		if (isCompleted) {
			indHtml = '<span class="tab-ind tab-ind-done" aria-hidden="true">&#10003;</span>';
		} else if (isActive) {
			indHtml = '<span class="tab-ind tab-ind-active" aria-hidden="true">&#8226;</span>';
		} else if (tab.id === 'memory') {
			indHtml = '<span class="tab-ind tab-ind-mem" aria-hidden="true">&#8226;</span>';
		}
		return (
			`<button type="button" class="${classes.join(' ')}" data-tab="${tab.id}"${lockedAttrs}${activeAttr}>` +
			`${indHtml}${escHtml(tab.label)}` +
			`</button>`
		);
	}).join('');
	const rightHtml = typeof opts.drawerButtonsHtml === 'string' ? toAscii(opts.drawerButtonsHtml) : '';
	return (
		`<nav class="b-tabs" aria-label="Dashboard sections">` +
		`<div class="b-tabs-l">${tabButtons}</div>` +
		`<div class="tab-r">${rightHtml}</div>` +
		`</nav>`
	);
}

function renderCachePct(cacheHitPct) {
	if (typeof cacheHitPct !== 'number' || !Number.isFinite(cacheHitPct)) {
		return '<span class="cache-neutral num">-</span>';
	}
	const pct = Math.round(cacheHitPct);
	let cls = 'cache-neutral';
	if (pct >= 95) cls = 'cache-good';
	else if (pct < 80) cls = 'cache-low';
	return `<span class="${cls} num">${pct}%</span>`;
}

export function renderAgentsRail(snapshot, activeTab = 'build', opts = {}) {
	const mode = opts.mode === 'dev' ? 'dev' : 'simple';
	const agents = Array.isArray(snapshot?.agents) ? snapshot.agents.filter(Boolean) : [];
	const sorted = [...agents].sort((a, b) => {
		const aLead = a.role === 'lead' ? 0 : 1;
		const bLead = b.role === 'lead' ? 0 : 1;
		return aLead - bLead;
	});
	const activeCount = sorted.filter((a) => a.status !== 'done').length;
	const doneCount = sorted.length - activeCount;

	const cardsHtml = sorted.length === 0
		? '<div class="ag-card"><div class="ag-top"><span class="ag-name">No agents yet</span></div></div>'
		: sorted
			.map((agent, idx) => {
				const id = escHtml(agent.id || `agent-${idx + 1}`);
				const name = escHtml(sanitizeSimpleText(agent.name || 'Agent', mode));
				const cacheHtml = renderCachePct(agent.cacheHitPct);
				const hasCtx = typeof agent.contextPct === 'number' && Number.isFinite(agent.contextPct);
				const ctxPct = hasCtx ? Math.max(0, Math.min(100, Math.round(agent.contextPct))) : 0;
				const ctxHtml = hasCtx
					? `<div class="ctx-row"><span class="ctx-lbl num">Ctx ${ctxPct}%</span>` +
						`<div class="ctx-bar"><i${ctxPct >= 80 ? ' class="warn"' : ''} style="width:${ctxPct}%"></i></div></div>`
					: '<div class="ctx-row"><span class="ctx-lbl">Context: Not measured</span></div>';
				const ttlStr = formatDurationCompact(agent.cacheTtlSec);
				const cacheLine = ttlStr ? `Cache expires: ${ttlStr} left` : 'Cache expires: -';
				const keepaliveActive = agent.keeperEnabled === true && Number(agent.maxPings) > 0;
				const keepaliveRow = keepaliveActive
					? '<div class="ag-exp-kv"><span>Keepalive</span><span>Keepalive active</span></div>'
					: '';
				const tierTag = mode === 'dev' && agent.tier
					? `<span class="ag-tier mono">${escHtml(toAscii(agent.tier))}</span>`
					: '';
				const taskText = sanitizeSimpleText(agent.task || '', mode);
				const taskRow = taskText
					? `<div class="ag-exp-kv"><span>Task</span><span>${escHtml(taskText)}</span></div>`
					: '';
				const modelRow = agent.model
					? `<div class="ag-exp-kv"><span>Model</span><span class="mono">${escHtml(toAscii(agent.model))}</span></div>`
					: '';
				const tokensRow = typeof agent.tokens === 'number' && Number.isFinite(agent.tokens) && agent.tokens > 0
					? `<div class="ag-exp-kv"><span>Tokens</span><span class="num">${Math.round(agent.tokens / 1000)}K</span></div>`
					: '';
				return (
					`<details class="ag-card" data-agent-expand="${id}" data-tab-ctx="${escHtml(activeTab)}">` +
					`<summary class="ag-summary">` +
					`<div class="ag-top"><span class="ag-name">${name}</span>${tierTag}${cacheHtml}</div>` +
					`${ctxHtml}` +
					`</summary>` +
					`<div class="ag-exp">` +
					`<div class="ag-exp-kv"><span>Cache</span><span class="num">${escHtml(cacheLine)}</span></div>` +
					`${modelRow}` +
					`${tokensRow}` +
					`${keepaliveRow}` +
					`${taskRow}` +
					`</div>` +
					`</details>`
				);
			})
			.join('');

	return (
		`<aside class="col-box" aria-label="Agents">` +
		`<div class="col-h"><span>Agents</span><span class="num">${activeCount} active, ${doneCount} done</span></div>` +
		`<div class="scroll-y">${cardsHtml}</div>` +
		`</aside>`
	);
}
