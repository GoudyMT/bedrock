// V270-DASHBOARD (v2.7.0) Unit U10: HTML Composer and CSP-Hashed SSE Hydrator.
// Pure ASCII, read-only HTML rendering, zero external URLs, zero mutation controls.

import crypto from 'node:crypto';
import {
	SLATE_TONAL_CSS,
	escHtml,
	V270_TABS,
	renderTopHalf,
	renderTabBar,
	renderAgentsRail,
} from './board-ui-shell.mjs';
import {
	renderDrawerButtons,
	renderPrVisualsDrawer,
	renderEventLogDrawer,
	renderAgentFeedDrawer,
} from './board-ui-drawers.mjs';
import { renderBuildTab, renderSweepTab } from './board-ui-build-sweep.mjs';
import { renderCiTab, renderReleaseTab } from './board-ui-ci-release.mjs';
import { renderDriftTab } from './board-ui-drift.mjs';
import { renderScorecardTab } from './board-ui-scorecard.mjs';
import { renderMemoryTab } from './board-ui-memory.mjs';

export const rollbackLatchPath = null;

const VALID_TAB_IDS = new Set(V270_TABS.map((t) => t.id));

const COMPOSER_CSS = `
.workspace-main { min-height: 0; display: flex; flex-direction: column; overflow: hidden; }
.tab-panel { flex: 1; min-height: 0; display: flex; flex-direction: column; overflow: hidden; }
.tab-panel[hidden] { display: none !important; }
.drawer-scrim {
  position: absolute; inset: 0; background: rgba(7, 10, 15, 0.58);
  z-index: 35; display: none;
}
.drawer-scrim.is-open { display: block; }
.overlay-drawer {
  position: absolute; top: 8px; right: 8px; bottom: 8px; width: 320px; max-width: calc(100% - 16px);
  background: #161e2c; border: 1px solid #32425c; border-radius: var(--r-card);
  padding: 10px 11px; z-index: 40; box-shadow: -14px 0 36px rgba(0, 0, 0, 0.72);
  display: none; flex-direction: column; gap: 6px; overflow: hidden;
}
.overlay-drawer.is-open { display: flex; }
`.trim();

export const V270_CLIENT_SCRIPT = `(function () {
  'use strict';

  var board = document.querySelector('.board');
  var activeTab = board ? (board.getAttribute('data-active-tab') || 'build') : 'build';
  var activeFilter = '';
  var openDrawerId = null;

  function syncUrl(patch) {
    if (!window.history || typeof window.history.replaceState !== 'function') return;
    try {
      var url = new URL(window.location.href);
      if (patch && typeof patch.tab === 'string' && patch.tab) {
        url.searchParams.set('tab', patch.tab);
      }
      if (patch && typeof patch.filter === 'string') {
        if (patch.filter) url.searchParams.set('filter', patch.filter);
        else url.searchParams.delete('filter');
      }
      if (patch && typeof patch.view === 'string' && patch.view) {
        url.searchParams.set('view', patch.view);
      }
      if (patch && typeof patch.mode === 'string' && patch.mode) {
        url.searchParams.set('mode', patch.mode);
      }
      window.history.replaceState(null, '', url.pathname + url.search + url.hash);
    } catch (_err) {
      // Ignore URL sync failures in restricted contexts.
    }
  }

  function activateTab(tabId) {
    if (!tabId) return;
    var btn = document.querySelector('button[data-tab="' + tabId + '"]');
    if (!btn) return;
    if (btn.disabled || btn.getAttribute('data-locked') === 'true' || btn.getAttribute('aria-disabled') === 'true') {
      return;
    }
    activeTab = tabId;
    if (board) board.setAttribute('data-active-tab', tabId);

    var buttons = document.querySelectorAll('button[data-tab]');
    for (var i = 0; i < buttons.length; i += 1) {
      var b = buttons[i];
      var isSel = b.getAttribute('data-tab') === tabId;
      b.classList.toggle('is-active', isSel);
      b.setAttribute('aria-selected', isSel ? 'true' : 'false');
      if (isSel) b.setAttribute('aria-current', 'page');
      else b.removeAttribute('aria-current');
    }

    var panels = document.querySelectorAll('[data-tab-panel]');
    for (var j = 0; j < panels.length; j += 1) {
      var p = panels[j];
      var match = p.getAttribute('data-tab-panel') === tabId;
      if (match) p.removeAttribute('hidden');
      else p.setAttribute('hidden', '');
    }

    syncUrl({ tab: tabId, filter: activeFilter });
  }

  function closeAllDrawers() {
    openDrawerId = null;
    var drawers = document.querySelectorAll('[data-drawer]');
    for (var i = 0; i < drawers.length; i += 1) {
      drawers[i].classList.remove('is-open');
    }
    var scrims = document.querySelectorAll('[data-drawer-backdrop]');
    for (var j = 0; j < scrims.length; j += 1) {
      scrims[j].classList.remove('is-open');
    }
  }

  function openDrawer(drawerId) {
    if (!drawerId) return;
    if (openDrawerId === drawerId) {
      closeAllDrawers();
      return;
    }
    closeAllDrawers();
    var drawer = document.querySelector('[data-drawer="' + drawerId + '"]');
    var scrim = document.querySelector('[data-drawer-backdrop="' + drawerId + '"]');
    if (!drawer) return;
    openDrawerId = drawerId;
    drawer.classList.add('is-open');
    if (scrim) scrim.classList.add('is-open');
  }

  function applyAgentFeedFilter(flt) {
    var mode = flt === 'all' ? 'all' : 'decisions';
    activeFilter = mode;
    var btns = document.querySelectorAll('[data-flt]');
    for (var i = 0; i < btns.length; i += 1) {
      var b = btns[i];
      var on = b.getAttribute('data-flt') === mode;
      b.classList.toggle('is-on', on);
      b.setAttribute('aria-pressed', on ? 'true' : 'false');
    }
    var rows = document.querySelectorAll('#busRows .feed-row');
    for (var j = 0; j < rows.length; j += 1) {
      var row = rows[j];
      var hasBadge = row.querySelector('.ex-badge') !== null;
      if (mode === 'all' || hasBadge) row.removeAttribute('hidden');
      else row.setAttribute('hidden', '');
    }
    syncUrl({ tab: activeTab, filter: mode });
  }

  function applyDriftFilter(flt) {
    var mode = flt || 'all';
    activeFilter = mode;
    var btns = document.querySelectorAll('[data-drift-filter]');
    for (var i = 0; i < btns.length; i += 1) {
      var b = btns[i];
      var key = b.getAttribute('data-drift-filter');
      var on = key === mode;
      b.setAttribute('aria-pressed', on ? 'true' : 'false');
      if (key === 'all') b.classList.toggle('is-on', on);
      else b.classList.toggle('is-sel', on);
    }
    syncUrl({ tab: activeTab, filter: mode });
  }

  function applyMemoryView(view) {
    var next = view === 'stream' ? 'stream' : 'rates';
    var btns = document.querySelectorAll('[data-mem-view]');
    for (var i = 0; i < btns.length; i += 1) {
      var b = btns[i];
      var on = b.getAttribute('data-mem-view') === next;
      b.classList.toggle('is-on', on);
      b.setAttribute('aria-pressed', on ? 'true' : 'false');
    }
    syncUrl({ tab: activeTab, view: next });
  }

  function applyModeToggle(mode) {
    var next = mode === 'dev' ? 'dev' : 'simple';
    if (board) board.setAttribute('data-mode', next);
    var btns = document.querySelectorAll('[data-mode]');
    for (var i = 0; i < btns.length; i += 1) {
      var b = btns[i];
      if (b.tagName !== 'BUTTON') continue;
      var on = b.getAttribute('data-mode') === next;
      b.classList.toggle('is-active', on);
      b.setAttribute('aria-pressed', on ? 'true' : 'false');
    }
    syncUrl({ tab: activeTab, mode: next });
  }

  document.addEventListener('click', function (ev) {
    var target = ev.target;
    if (!target || typeof target.closest !== 'function') return;

    var tabBtn = target.closest('button[data-tab]');
    if (tabBtn) {
      activateTab(tabBtn.getAttribute('data-tab'));
      return;
    }

    var openBtn = target.closest('[data-drawer-open]');
    if (openBtn) {
      if (openBtn.disabled || openBtn.getAttribute('aria-disabled') === 'true') return;
      openDrawer(openBtn.getAttribute('data-drawer-open'));
      return;
    }

    var closeBtn = target.closest('[data-drawer-close]');
    if (closeBtn) {
      closeAllDrawers();
      return;
    }

    var scrim = target.closest('[data-drawer-backdrop]');
    if (scrim) {
      closeAllDrawers();
      return;
    }

    var fltBtn = target.closest('[data-flt]');
    if (fltBtn) {
      applyAgentFeedFilter(fltBtn.getAttribute('data-flt'));
      return;
    }

    var driftBtn = target.closest('[data-drift-filter]');
    if (driftBtn) {
      applyDriftFilter(driftBtn.getAttribute('data-drift-filter'));
      return;
    }

    var memBtn = target.closest('[data-mem-view]');
    if (memBtn) {
      applyMemoryView(memBtn.getAttribute('data-mem-view'));
      return;
    }

    var modeBtn = target.closest('button[data-mode]');
    if (modeBtn) {
      applyModeToggle(modeBtn.getAttribute('data-mode'));
    }
  });

  document.addEventListener('keydown', function (ev) {
    if (ev.key === 'Escape' && openDrawerId !== null) {
      closeAllDrawers();
    }
  });

  function safeParse(raw) {
    try {
      return JSON.parse(raw);
    } catch (_err) {
      return null;
    }
  }

  function updateHeaderFromPayload(data) {
    if (!data || typeof data !== 'object') return;
    var headRight = document.querySelector('.b-head-r');
    if (headRight) {
      var spans = headRight.querySelectorAll(':scope > span');
      if (spans[0] && typeof data.updatedAge === 'string') {
        spans[0].textContent = data.updatedAge;
      }
      if (spans[1] && typeof data.state === 'string') {
        spans[1].textContent = data.state;
      }
    }
    var branchEl = document.querySelector('.b-branch');
    if (branchEl && typeof data.branch === 'string') {
      branchEl.textContent = data.branch;
    }
  }

  function updateMemoryFromPayload(data) {
    if (!data || typeof data !== 'object') return;
    var pill = document.querySelector('[data-pill="memory"]');
    if (!pill) return;
    var st = pill.querySelector('.mem-st');
    var sub = pill.querySelector('.pill-sub');
    if (st && typeof data.label === 'string') st.textContent = data.label;
    if (sub && typeof data.sub === 'string') sub.textContent = data.sub;
  }

  function updateAgentFeedFromPayload(data) {
    if (!data || typeof data !== 'object') return;
    var seqEl = document.querySelector('.drawer-seq');
    if (seqEl && typeof data.seq === 'number') {
      seqEl.textContent = 'seq #' + Math.floor(data.seq);
    }
    var busRows = document.getElementById('busRows');
    if (!busRows || !Array.isArray(data.items)) return;
    var nodes = [];
    for (var i = 0; i < data.items.length && i < 200; i += 1) {
      var item = data.items[i];
      if (!item || typeof item !== 'object') continue;
      var row = document.createElement('div');
      row.className = 'feed-row';

      var top = document.createElement('div');
      top.className = 'feed-row-top';
      var route = document.createElement('span');
      route.className = 'feed-route';
      route.textContent = String(item.from || 'unknown') + ' -> ' + String(item.to || 'unknown');
      var at = document.createElement('span');
      at.className = 'feed-at num';
      at.textContent = String(item.at || item.ago || '');
      top.appendChild(route);
      top.appendChild(at);

      var sum = document.createElement('div');
      sum.className = 'feed-summary';
      sum.textContent = String(item.summary || item.msg || item.message || '');

      row.appendChild(top);
      row.appendChild(sum);
      nodes.push(row);
    }
    if (nodes.length > 0 && typeof busRows.replaceChildren === 'function') {
      busRows.replaceChildren.apply(busRows, nodes);
    }
  }

  var STAGE_TAB_MAP = {
    s0: 'build',
    s1: 'build',
    s2: 'build',
    s3: 'build',
    build: 'build',
    'unit-lock': 'build',
    'unit-close': 'build',
    s4: 'sweep',
    sweep: 'sweep',
    'pre-pr-sweep': 'sweep',
    s5: 'ci',
    ci: 'ci',
    'pre-push': 'ci',
    'ci-push': 'ci',
    s6: 'release',
    release: 'release',
    postmerge: 'release',
  };

  function resolveStageTabId(raw) {
    if (typeof raw !== 'string') return '';
    var key = raw.trim().toLowerCase();
    return Object.prototype.hasOwnProperty.call(STAGE_TAB_MAP, key) ? STAGE_TAB_MAP[key] : '';
  }

  function updateStageFromPayload(data) {
    if (!data || typeof data !== 'object') return;
    var tabId = resolveStageTabId(data.stage || data.activeStage || '');
    if (tabId) {
      var stageBtn = document.querySelector('button[data-tab="' + tabId + '"]');
      if (stageBtn) {
        stageBtn.disabled = false;
        stageBtn.removeAttribute('disabled');
        stageBtn.removeAttribute('aria-disabled');
        stageBtn.removeAttribute('data-locked');
        stageBtn.classList.remove('is-locked');
      }
    }
    var detailBox = document.querySelector('[data-build-stage-detail]');
    if (detailBox && typeof data.detail === 'string') {
      var item = document.createElement('span');
      item.className = 'build-stage-item';
      item.textContent = data.detail;
      if (typeof detailBox.replaceChildren === 'function') {
        detailBox.replaceChildren(item);
      }
    }
  }

  function unwrapStreamFrame(payload) {
    if (payload && typeof payload === 'object' && payload.data && typeof payload.data === 'object') {
      return payload.data;
    }
    return payload;
  }

  if (typeof window.EventSource === 'function') {
    var es = new window.EventSource('/api/stream');
    es.addEventListener('snapshot', function (ev) {
      var payload = safeParse(ev.data);
      updateHeaderFromPayload(payload);
    });
    es.addEventListener('memory', function (ev) {
      var payload = safeParse(ev.data);
      updateMemoryFromPayload(unwrapStreamFrame(payload));
    });
    es.addEventListener('memory:reset', function (ev) {
      var payload = safeParse(ev.data);
      updateMemoryFromPayload(unwrapStreamFrame(payload));
    });
    es.addEventListener('memory:fault', function () {
      updateMemoryFromPayload({ streamFault: true, status: 'Watch' });
    });
    es.addEventListener('agentFeed', function (ev) {
      var payload = safeParse(ev.data);
      updateAgentFeedFromPayload(unwrapStreamFrame(payload));
    });
    es.addEventListener('stream:agentFeed', function (ev) {
      var payload = safeParse(ev.data);
      updateAgentFeedFromPayload(unwrapStreamFrame(payload));
    });
    es.addEventListener('stream:scorecard', function (ev) {
      var payload = unwrapStreamFrame(safeParse(ev.data));
      if (payload && payload.stageGrades && payload.stageGrades.topBarPill) {
        updateStageFromPayload({ stage: payload.stageGrades.topBarPill.activeStage });
      }
    });
    es.addEventListener('build-stage', function (ev) {
      var payload = safeParse(ev.data);
      updateStageFromPayload(unwrapStreamFrame(payload));
    });
    es.addEventListener('unit-close', function (ev) {
      var payload = safeParse(ev.data);
      updateStageFromPayload(unwrapStreamFrame(payload));
    });
    es.addEventListener('stage', function (ev) {
      var payload = safeParse(ev.data);
      updateStageFromPayload(unwrapStreamFrame(payload));
    });
  }
})();`;

export const V270_SCRIPT_HASH = crypto
	.createHash('sha256')
	.update(V270_CLIENT_SCRIPT, 'utf8')
	.digest('base64');

function toAscii(value) {
	return String(value ?? '').replace(/[^\x20-\x7E]/g, ' ');
}

function resolveActiveTab(opts) {
	const raw = String(opts?.activeTab || opts?.tab || 'build').trim().toLowerCase();
	return VALID_TAB_IDS.has(raw) ? raw : 'build';
}

function renderPanelHost(id, activeTab, innerHtml) {
	const hiddenAttr = id === activeTab ? '' : ' hidden';
	return `<section class="tab-panel" data-tab-panel="${id}"${hiddenAttr}>${innerHtml}</section>`;
}

export function renderV270Html(snapshot, opts = {}) {
	const snap = snapshot && typeof snapshot === 'object' ? snapshot : {};
	const options = opts && typeof opts === 'object' ? opts : {};
	const activeTab = resolveActiveTab(options);
	const mode = options.mode === 'dev' ? 'dev' : 'simple';

	const defaultCsp =
		"default-src 'none'; style-src 'unsafe-inline'; script-src 'sha256-" +
		V270_SCRIPT_HASH +
		"'; img-src 'self'; connect-src 'self'";
	const cspValue = typeof options.cspHeader === 'string' && options.cspHeader.trim()
		? toAscii(options.cspHeader.trim())
		: defaultCsp;

	const drawerButtonsHtml = renderDrawerButtons(snap, activeTab, options);
	const topHalfHtml = renderTopHalf(snap, options);
	const tabBarHtml = renderTabBar(snap, activeTab, { ...options, drawerButtonsHtml });
	const agentsRailHtml = renderAgentsRail(snap, activeTab, options);

	const panelsHtml = [
		renderPanelHost('build', activeTab, renderBuildTab(snap, options)),
		renderPanelHost('sweep', activeTab, renderSweepTab(snap, options)),
		renderPanelHost('ci', activeTab, renderCiTab(snap, options)),
		renderPanelHost('release', activeTab, renderReleaseTab(snap, options)),
		renderPanelHost('drift', activeTab, renderDriftTab(snap, options)),
		renderPanelHost('scorecard', activeTab, renderScorecardTab(snap, options)),
		renderPanelHost('memory', activeTab, renderMemoryTab(snap, options)),
	].join('');

	const drawersHtml = [
		renderPrVisualsDrawer(snap, options),
		renderEventLogDrawer(snap, options),
		renderAgentFeedDrawer(snap, options),
	].join('');

	return (
		'<!doctype html>' +
		'<html lang="en">' +
		'<head>' +
		'<meta charset="utf-8">' +
		'<meta name="viewport" content="width=device-width, initial-scale=1">' +
		`<meta http-equiv="Content-Security-Policy" content="${escHtml(cspValue)}">` +
		'<title>Build Dashboard</title>' +
		`<style>${SLATE_TONAL_CSS}\n${COMPOSER_CSS}</style>` +
		'</head>' +
		'<body>' +
		`<main class="board" data-active-tab="${activeTab}" data-mode="${mode}">` +
		topHalfHtml +
		tabBarHtml +
		'<div class="workspace">' +
		agentsRailHtml +
		`<div class="workspace-main">${panelsHtml}</div>` +
		'</div>' +
		drawersHtml +
		'</main>' +
		`<script>${V270_CLIENT_SCRIPT}</script>` +
		'</body>' +
		'</html>'
	);
}
