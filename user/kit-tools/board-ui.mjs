// V270-DASHBOARD / V271-DASHBOARD-POLISH Unit U10 + U0b: HTML Composer, Producer-Consumer Adapter, and CSP-Hashed SSE Hydrator.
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
.board.is-dev, .dev { border-color: #2e3d55; }
.drawer-scrim {
  position: absolute; inset: 0; background: rgba(7, 10, 15, 0.58);
  z-index: 35; display: none;
}
.drawer-scrim.is-open { display: block; }
.overlay-drawer.is-open { display: flex; }
.kpi-pop, .pill-pop { z-index: 45; }
.mem-pane { display: flex; flex-direction: column; gap: 4px; }
.m-row {
  background: var(--elev); border: 1px solid var(--bdr); border-radius: var(--r-inner);
  padding: 5px 7px; text-align: left; color: var(--ink); font-family: inherit;
  display: flex; flex-direction: column; gap: 3px; cursor: pointer;
}
.m-row:hover, .m-row.is-exp { background: var(--hover); border-color: var(--bdr-hi); }
.b-status-txt { color: var(--muted); }
`.trim();

export const V270_CLIENT_SCRIPT = `(function () {
  'use strict';

  var board = document.querySelector('.board');
  var activeTab = board ? (board.getAttribute('data-active-tab') || 'build') : 'build';
  var activeFilter = '';
  var activeFeedFilter = 'decisions';
  var openDrawerId = null;
  var openKpiKey = null;
  var openPillKey = null;
  var snapAtRaw = board ? (board.getAttribute('data-snap-at') || '') : '';
  var parsedSnapAt = snapAtRaw ? Date.parse(snapAtRaw) : NaN;
  var lastEventMs = Number.isFinite(parsedSnapAt) ? parsedSnapAt : Date.now();
  var eventLogCount = 0;

  var evDrawerBtn = document.querySelector('[data-drawer-open="event-log"]');
  if (evDrawerBtn && evDrawerBtn.textContent) {
    var mEv = /\\((\\d+)\\)/.exec(evDrawerBtn.textContent);
    if (mEv) eventLogCount = Number(mEv[1]) || 0;
  }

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

  function formatRelativeAge(tsMs) {
    var diffSec = Math.max(0, Math.floor((Date.now() - tsMs) / 1000));
    if (diffSec < 10) return 'just now';
    if (diffSec < 60) return diffSec + 's ago';
    var mins = Math.floor(diffSec / 60);
    if (mins < 60) return mins + 'm ago';
    var hrs = Math.floor(mins / 60);
    return hrs + 'h ago';
  }

  function tickUpdatedAge() {
    var headRight = document.querySelector('.b-head-r');
    if (!headRight) return;
    var spans = headRight.querySelectorAll(':scope > span');
    if (spans[0]) {
      spans[0].textContent = formatRelativeAge(lastEventMs);
    }
  }

  function markFreshFrame() {
    lastEventMs = Date.now();
    tickUpdatedAge();
  }

  if (typeof window.setInterval === 'function') {
    window.setInterval(tickUpdatedAge, 5000);
  }

  function closePopovers() {
    openKpiKey = null;
    openPillKey = null;
    var pops = document.querySelectorAll('[data-kpi-pop], [data-pill-pop]');
    for (var i = 0; i < pops.length; i += 1) {
      pops[i].classList.remove('is-open');
      pops[i].setAttribute('hidden', '');
    }
    var btns = document.querySelectorAll('[data-kpi], button[data-pill]');
    for (var k = 0; k < btns.length; k += 1) {
      btns[k].classList.remove('is-open');
      btns[k].setAttribute('aria-expanded', 'false');
    }
    var dets = document.querySelectorAll('details[data-pill][open]');
    for (var j = 0; j < dets.length; j += 1) {
      dets[j].removeAttribute('open');
    }
  }

  function toggleKpiPopover(btn) {
    var key = btn.getAttribute('data-kpi') || '';
    if (!key) return;
    if (openKpiKey === key) {
      closePopovers();
      return;
    }
    closePopovers();
    openKpiKey = key;
    btn.classList.add('is-open');
    btn.setAttribute('aria-expanded', 'true');
    var existing = document.querySelector('[data-kpi-pop="' + key + '"]');
    if (existing) {
      existing.removeAttribute('hidden');
      existing.classList.add('is-open');
      return;
    }
    var anchor = btn.closest('.anchor') || btn.parentNode;
    if (!anchor) return;
    var pop = document.createElement('div');
    pop.className = 'popover kpi-pop is-open';
    pop.setAttribute('data-kpi-pop', key);
    pop.setAttribute('role', 'dialog');

    var labelEl = btn.querySelector('.kpi-top > span:first-child');
    var deltaEl = btn.querySelector('.kpi-top > span:nth-child(2)');
    var valEl = btn.querySelector('.kpi-val');
    var subEl = btn.querySelector('.kpi-sub');

    var rows = [
      ['Metric', labelEl ? labelEl.textContent : key],
      ['Current', valEl ? valEl.textContent : 'Not measured'],
      ['Detail', subEl ? subEl.textContent : 'Waiting for data'],
    ];
    if (deltaEl && deltaEl.textContent) {
      rows.push(['Delta', deltaEl.textContent]);
    }
    for (var i = 0; i < rows.length; i += 1) {
      var kv = document.createElement('div');
      kv.className = 'pop-kv';
      var kSpan = document.createElement('span');
      kSpan.textContent = rows[i][0];
      var vSpan = document.createElement('span');
      vSpan.className = 'num';
      vSpan.textContent = rows[i][1];
      kv.appendChild(kSpan);
      kv.appendChild(vSpan);
      pop.appendChild(kv);
    }
    anchor.appendChild(pop);
  }

  function togglePillPopover(btn) {
    if (btn.tagName === 'DETAILS') return;
    var key = btn.getAttribute('data-pill') || '';
    if (!key) return;
    if (openPillKey === key) {
      closePopovers();
      return;
    }
    closePopovers();
    openPillKey = key;
    btn.classList.add('is-open');
    btn.setAttribute('aria-expanded', 'true');
    var existing = document.querySelector('[data-pill-pop="' + key + '"]');
    if (existing) {
      existing.removeAttribute('hidden');
      existing.classList.add('is-open');
      return;
    }
    var anchor = btn.closest('.anchor') || btn.parentNode;
    if (!anchor) return;
    var pop = document.createElement('div');
    pop.className = 'popover pill-pop is-open';
    pop.setAttribute('data-pill-pop', key);
    pop.setAttribute('role', 'dialog');

    var titleEl = btn.querySelector('.pill-top > span');
    var valEl = btn.querySelector('.pill-top > strong');
    var subEl = btn.querySelector('.pill-sub');
    var rows = [
      ['Signal', titleEl ? titleEl.textContent : key],
      ['Status', valEl ? valEl.textContent : '--'],
      ['Summary', subEl ? subEl.textContent : '--'],
    ];
    for (var i = 0; i < rows.length; i += 1) {
      var kv = document.createElement('div');
      kv.className = 'pop-kv';
      var kSpan = document.createElement('span');
      kSpan.textContent = rows[i][0];
      var vSpan = document.createElement('span');
      vSpan.className = 'num';
      vSpan.textContent = rows[i][1];
      kv.appendChild(kSpan);
      kv.appendChild(vSpan);
      pop.appendChild(kv);
    }
    anchor.appendChild(pop);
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

    closePopovers();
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
    closePopovers();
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
    activeFeedFilter = mode;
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

  function applySweepStep(stepStr) {
    var step = Number(stepStr);
    if (!Number.isFinite(step) || step < 1 || step > 5) return;
    var stepTitles = { 1: 'Setup', 2: 'Review', 3: 'Sort', 4: 'Fix', 5: 'Final check' };
    var btns = document.querySelectorAll('[data-sweep-step]');
    for (var i = 0; i < btns.length; i += 1) {
      var b = btns[i];
      var isAct = Number(b.getAttribute('data-sweep-step')) === step;
      b.classList.toggle('is-active', isAct);
      if (isAct) b.setAttribute('aria-current', 'step');
      else b.removeAttribute('aria-current');
    }
    var body = document.querySelector('[data-sweep-body]');
    if (body) body.setAttribute('data-sweep-body', String(step));
    var subTitle = document.querySelector('.sw-subhead > span');
    if (subTitle && stepTitles[step]) subTitle.textContent = stepTitles[step];
    var panels = document.querySelectorAll('[data-sweep-panel]');
    for (var j = 0; j < panels.length; j += 1) {
      var p = panels[j];
      var match = Number(p.getAttribute('data-sweep-panel')) === step;
      if (match) p.removeAttribute('hidden');
      else p.setAttribute('hidden', '');
    }
  }

  function classifyDriftRow(row) {
    var lbl = row.querySelector('.drift-kind-lbl');
    if (lbl && lbl.textContent) {
      var txt = lbl.textContent.trim().toLowerCase();
      if (txt === 'caught') return 'caught';
      if (txt === 'plan') return 'plan';
      if (txt === 'slipped') return 'slipped';
    }
    return 'slipped';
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
    var rows = document.querySelectorAll('.d-row');
    for (var j = 0; j < rows.length; j += 1) {
      var row = rows[j];
      var kind = classifyDriftRow(row);
      if (mode === 'all' || kind === mode) row.removeAttribute('hidden');
      else row.setAttribute('hidden', '');
    }
    syncUrl({ tab: activeTab, filter: mode });
  }

  function toggleDriftRow(row) {
    if (!row) return;
    var exp = !row.classList.contains('is-exp');
    row.classList.toggle('is-exp', exp);
    row.setAttribute('aria-expanded', exp ? 'true' : 'false');
    var detail = row.querySelector('.d-exp');
    if (detail) {
      if (exp) detail.removeAttribute('hidden');
      else detail.setAttribute('hidden', '');
      return;
    }
    if (exp) {
      var box = document.createElement('div');
      box.className = 'd-exp';
      var titleEl = row.querySelector('.d-title');
      var stageEl = row.querySelector('.d-stage');
      var leverEl = row.querySelector('.d-lever');
      var item1 = document.createElement('div');
      item1.textContent = 'Source: ';
      var st1 = document.createElement('strong');
      st1.textContent = (leverEl && leverEl.textContent) ? leverEl.textContent : 'Drift record';
      item1.appendChild(st1);
      box.appendChild(item1);
      if (stageEl && stageEl.textContent) {
        var item2 = document.createElement('div');
        item2.textContent = 'Stage: ';
        var st2 = document.createElement('strong');
        st2.textContent = stageEl.textContent;
        item2.appendChild(st2);
        box.appendChild(item2);
      }
      if (titleEl && titleEl.textContent) {
        var item3 = document.createElement('div');
        item3.textContent = 'Detail: ';
        var st3 = document.createElement('strong');
        st3.textContent = titleEl.textContent;
        item3.appendChild(st3);
        box.appendChild(item3);
      }
      row.appendChild(box);
    }
  }

  function toggleMemoryPanel(panelName) {
    if (!panelName) return;
    var target = document.querySelector('[data-mem-detail="' + panelName + '"]');
    if (!target) return;
    var willOpen = target.classList.contains('hidden');
    var allDetails = document.querySelectorAll('[data-mem-detail]');
    for (var i = 0; i < allDetails.length; i += 1) {
      allDetails[i].classList.add('hidden');
    }
    var allBtns = document.querySelectorAll('[data-mem-panel]');
    for (var j = 0; j < allBtns.length; j += 1) {
      var b = allBtns[j];
      var match = willOpen && b.getAttribute('data-mem-panel') === panelName;
      b.classList.toggle('is-exp', match);
      b.setAttribute('aria-expanded', match ? 'true' : 'false');
    }
    if (willOpen) target.classList.remove('hidden');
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
    var panes = document.querySelectorAll('[data-mem-pane]');
    for (var j = 0; j < panes.length; j += 1) {
      var pane = panes[j];
      var match = pane.getAttribute('data-mem-pane') === next;
      pane.classList.toggle('hidden', !match);
    }
    var headTitle = document.querySelector('.mem-tab .feed-head > span');
    if (headTitle) {
      headTitle.textContent = next === 'stream'
        ? 'Live turn-by-turn activity'
        : 'Agent access, hit rate and reuse';
    }
    syncUrl({ tab: activeTab, view: next });
  }

  function toggleMemoryL3() {
    var flow = document.querySelector('.flow-card');
    var bars = document.querySelector('.dream-bars');
    var nextDream = flow ? !flow.classList.contains('is-dream') : true;
    if (flow) flow.classList.toggle('is-dream', nextDream);
    if (bars) bars.classList.toggle('is-active', nextDream);
    var l3Status = document.querySelector('.shelf.is-l3 .sh-meta span:last-child');
    if (l3Status) l3Status.textContent = nextDream ? 'Dreaming' : 'Ready';
    toggleMemoryPanel('dream');
  }

  function toggleMemoryRow(row) {
    if (!row) return;
    var exp = !row.classList.contains('is-exp');
    row.classList.toggle('is-exp', exp);
    row.setAttribute('aria-expanded', exp ? 'true' : 'false');
    var detail = row.querySelector('.m-exp');
    if (detail) {
      if (exp) detail.removeAttribute('hidden');
      else detail.setAttribute('hidden', '');
      return;
    }
    if (exp) {
      var box = document.createElement('div');
      box.className = 'm-exp';
      var titleEl = row.querySelector('.m-title');
      var whoEl = row.querySelector('.m-who');
      var agoEl = row.querySelector('.m-ago');
      var d1 = document.createElement('div');
      d1.textContent = 'Event: ';
      var s1 = document.createElement('strong');
      s1.textContent = (titleEl && titleEl.textContent) ? titleEl.textContent : 'Memory event';
      d1.appendChild(s1);
      var d2 = document.createElement('div');
      d2.textContent = 'Role: ';
      var s2 = document.createElement('strong');
      s2.textContent = (whoEl && whoEl.textContent) ? whoEl.textContent : '--';
      d2.appendChild(s2);
      var d3 = document.createElement('div');
      d3.textContent = 'When: ';
      var s3 = document.createElement('strong');
      s3.textContent = (agoEl && agoEl.textContent) ? agoEl.textContent : '--';
      d3.appendChild(s3);
      box.appendChild(d1);
      box.appendChild(d2);
      box.appendChild(d3);
      row.appendChild(box);
    }
  }

  function applyModeToggle(mode) {
    var next = mode === 'dev' ? 'dev' : 'simple';
    if (board) {
      board.setAttribute('data-mode', next);
      board.classList.toggle('is-dev', next === 'dev');
    }
    var btns = document.querySelectorAll('button[data-mode]');
    for (var i = 0; i < btns.length; i += 1) {
      var b = btns[i];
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

    var kpiBtn = target.closest('[data-kpi]');
    if (kpiBtn) {
      toggleKpiPopover(kpiBtn);
      return;
    }

    var pillBtn = target.closest('button[data-pill]');
    if (pillBtn) {
      togglePillPopover(pillBtn);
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

    var evFltBtn = target.closest('[data-ev-flt]');
    if (evFltBtn) {
      var evCat = evFltBtn.getAttribute('data-ev-flt') || 'all';
      var evBtns = document.querySelectorAll('[data-ev-flt]');
      for (var ei = 0; ei < evBtns.length; ei += 1) {
        var eOn = evBtns[ei].getAttribute('data-ev-flt') === evCat;
        evBtns[ei].classList.toggle('is-on', eOn);
        evBtns[ei].setAttribute('aria-pressed', eOn ? 'true' : 'false');
      }
      var evRows = document.querySelectorAll('.event-log-drawer .ev-row');
      for (var er = 0; er < evRows.length; er += 1) {
        var rCat = evRows[er].getAttribute('data-ev-cat') || 'other';
        var show = evCat === 'all' || rCat === evCat;
        evRows[er].classList.toggle('hidden', !show);
      }
      return;
    }

    var sweepStep = target.closest('[data-sweep-step]');
    if (sweepStep) {
      applySweepStep(sweepStep.getAttribute('data-sweep-step'));
      return;
    }

    var driftBtn = target.closest('[data-drift-filter]');
    if (driftBtn) {
      applyDriftFilter(driftBtn.getAttribute('data-drift-filter'));
      return;
    }

    var driftRow = target.closest('[data-drift-row], .d-row');
    if (driftRow) {
      toggleDriftRow(driftRow);
      return;
    }

    var memPanel = target.closest('[data-mem-panel]');
    if (memPanel) {
      toggleMemoryPanel(memPanel.getAttribute('data-mem-panel'));
      return;
    }

    var memBtn = target.closest('[data-mem-view]');
    if (memBtn) {
      applyMemoryView(memBtn.getAttribute('data-mem-view'));
      return;
    }

    var memL3 = target.closest('[data-mem-l3]');
    if (memL3) {
      toggleMemoryL3();
      return;
    }

    var memRow = target.closest('[data-row]');
    if (memRow) {
      toggleMemoryRow(memRow);
      return;
    }

    var modeBtn = target.closest('button[data-mode]');
    if (modeBtn) {
      applyModeToggle(modeBtn.getAttribute('data-mode'));
      return;
    }

    if (!target.closest('[data-kpi-pop]') && !target.closest('[data-pill-pop]')) {
      closePopovers();
    }
  });

  document.addEventListener('keydown', function (ev) {
    if (ev.key === 'Escape') {
      if (openDrawerId !== null) closeAllDrawers();
      closePopovers();
    }
  });

  function safeParse(raw) {
    try {
      return JSON.parse(raw);
    } catch (_err) {
      return null;
    }
  }

  function unwrapStreamFrame(payload) {
    if (payload && typeof payload === 'object' && payload.data && typeof payload.data === 'object') {
      return payload.data;
    }
    return payload;
  }

  function updateHeaderState(stateText, branchText) {
    if (typeof stateText === 'string' && stateText) {
      var statusTxt = document.querySelector('.b-status-txt');
      if (statusTxt) {
        statusTxt.textContent = stateText;
      } else {
        var headRight = document.querySelector('.b-head-r');
        if (headRight) {
          var spans = headRight.querySelectorAll(':scope > span');
          if (spans[1]) spans[1].textContent = stateText;
        }
      }
    }
    var branchEl = document.querySelector('.b-branch');
    if (branchEl && typeof branchText === 'string' && branchText) {
      branchEl.textContent = branchText;
    }
  }

  function updateKpiCard(key, value, sub, delta, points) {
    var btn = document.querySelector('[data-kpi="' + key + '"]');
    if (!btn) return;
    var valEl = btn.querySelector('.kpi-val');
    var subEl = btn.querySelector('.kpi-sub');
    if (valEl && typeof value === 'string') valEl.textContent = value;
    if (subEl && typeof sub === 'string') subEl.textContent = sub;
    if (typeof delta === 'string') {
      var deltaEl = btn.querySelector('.kpi-top > span:nth-child(2)');
      if (deltaEl) deltaEl.textContent = delta;
    }
    var spark = btn.querySelector('.kpi-spark');
    if (spark && Array.isArray(points) && points.length > 0) {
      var nums = [];
      for (var pi = 0; pi < points.length; pi += 1) {
        if (typeof points[pi] === 'number' && isFinite(points[pi])) nums.push(points[pi]);
      }
      if (nums.length > 0) {
        var svgNs = spark.namespaceURI;
        while (spark.firstChild) spark.removeChild(spark.firstChild);
        var color = '#5b9bf8';
        if (btn.classList.contains('tone-good')) color = '#5aa882';
        else if (btn.classList.contains('tone-watch')) color = '#b8944c';
        else if (btn.classList.contains('tone-critical')) color = '#e05d65';
        if (nums.length === 1) {
          var ln = document.createElementNS(svgNs, 'line');
          ln.setAttribute('x1', '2'); ln.setAttribute('y1', '8');
          ln.setAttribute('x2', '40'); ln.setAttribute('y2', '8');
          ln.setAttribute('stroke', color); ln.setAttribute('stroke-width', '1.35');
          ln.setAttribute('stroke-opacity', '0.45');
          spark.appendChild(ln);
          var dot = document.createElementNS(svgNs, 'rect');
          dot.setAttribute('x', '19.5'); dot.setAttribute('y', '6.5');
          dot.setAttribute('width', '3'); dot.setAttribute('height', '3');
          dot.setAttribute('fill', color);
          spark.appendChild(dot);
        } else {
          var mn = Math.min.apply(null, nums);
          var mx = Math.max.apply(null, nums);
          var sp = (mx - mn) || 1;
          var pts = [];
          for (var ci = 0; ci < nums.length; ci += 1) {
            var cx = (2 + (ci * 38) / (nums.length - 1)).toFixed(1);
            var cy = (13 - ((nums[ci] - mn) / sp) * 10).toFixed(1);
            pts.push(cx + ',' + cy);
          }
          var pl = document.createElementNS(svgNs, 'polyline');
          pl.setAttribute('fill', 'none'); pl.setAttribute('stroke', color);
          pl.setAttribute('stroke-width', '1.35'); pl.setAttribute('points', pts.join(' '));
          spark.appendChild(pl);
        }
      }
    }
  }

  function updateMemoryFromPayload(data) {
    if (!data || typeof data !== 'object') return;
    var pill = document.querySelector('[data-pill="memory"]');
    if (pill) {
      var st = pill.querySelector('.mem-st');
      var sub = pill.querySelector('.pill-sub');
      var nextLabel = typeof data.label === 'string'
        ? data.label
        : (typeof data.status === 'string' ? data.status : (data.streamFault ? 'Watch' : null));
      var nextSub = typeof data.sub === 'string'
        ? data.sub
        : (typeof data.fault === 'string' ? data.fault : (typeof data.reason === 'string' ? data.reason : null));
      if (st && nextLabel) st.textContent = nextLabel;
      if (sub && nextSub) sub.textContent = nextSub;
      if (data.streamFault || data.fault) {
        pill.classList.remove('mem-active', 'mem-dreaming');
        pill.classList.add('mem-watch');
      } else if (nextLabel === 'Dreaming') {
        pill.classList.remove('mem-active', 'mem-watch');
        pill.classList.add('mem-dreaming');
      } else if (nextLabel === 'Active') {
        pill.classList.remove('mem-watch', 'mem-dreaming', 'mem-killed');
        pill.classList.add('mem-active');
      }
    }
    var streamPane = document.querySelector('[data-mem-pane="stream"]');
    if (streamPane && typeof data.kind === 'string' && data.kind.indexOf('mem:') === 0) {
      var empty = streamPane.querySelector('.mem-empty');
      if (empty && empty.parentNode) empty.parentNode.removeChild(empty);
      var btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'm-row';
      btn.setAttribute('data-row', String(data.id || ('sse-' + Date.now())));
      var main = document.createElement('div');
      main.className = 'm-main';
      var badge = document.createElement('span');
      badge.className = data.kind === 'mem:use' ? 'mem-kind mem-kind-use' : 'mem-kind';
      badge.textContent = data.kind === 'mem:use' ? 'OK Used' : data.kind;
      var title = document.createElement('span');
      title.className = 'm-title';
      title.textContent = String(data.cardCue || data.cardId || data.title || data.reason || data.kind);
      var who = document.createElement('span');
      who.className = 'm-who';
      who.textContent = String(data.role || '--');
      var ago = document.createElement('span');
      ago.className = 'num m-ago';
      ago.textContent = 'just now';
      main.appendChild(badge);
      main.appendChild(title);
      main.appendChild(who);
      main.appendChild(ago);
      btn.appendChild(main);
      if (streamPane.firstChild) streamPane.insertBefore(btn, streamPane.firstChild);
      else streamPane.appendChild(btn);
    }
  }

  function updateDreamVisual(active) {
    var flow = document.querySelector('.flow-card');
    var bars = document.querySelector('.dream-bars');
    if (flow) flow.classList.toggle('is-dream', active);
    if (bars) bars.classList.toggle('is-active', active);
    var l3Status = document.querySelector('.shelf.is-l3 .sh-meta span:last-child');
    if (l3Status) l3Status.textContent = active ? 'Dreaming' : 'Ready';
    updateMemoryFromPayload({ label: active ? 'Dreaming' : 'Active', sub: active ? 'Cleanup running' : 'Cleanup idle' });
  }

  function appendEventLogRow(data) {
    if (!data || typeof data !== 'object') return;
    var body = document.querySelector('.event-log-drawer .drawer-body');
    if (body) {
      var empty = body.querySelector('.drawer-empty');
      if (empty && empty.parentNode) empty.parentNode.removeChild(empty);
      var row = document.createElement('div');
      row.className = 'ev-row';
      var at = document.createElement('span');
      at.className = 'ev-at num';
      at.textContent = String(data.at || new Date().toISOString());
      var kind = document.createElement('span');
      kind.className = 'ev-kind';
      kind.textContent = String(data.kind || 'event');
      var detail = document.createElement('span');
      detail.className = 'ev-detail';
      var evParts = [];
      if (data.detail) evParts.push(String(data.detail));
      else if (data.msg) evParts.push(String(data.msg));
      else if (data.summary) evParts.push(String(data.summary));
      else {
        if (data.unit) evParts.push('Unit ' + data.unit);
        if (data.stage) evParts.push('Stage ' + data.stage);
        if (data.tool) evParts.push(String(data.tool));
        if (data.file) evParts.push(String(data.file));
        if (data.role) evParts.push(String(data.role));
        if (data.head) evParts.push(String(data.head).slice(0, 8));
        if (typeof data.ok === 'boolean') evParts.push(data.ok ? 'pass' : 'fail');
      }
      detail.textContent = evParts.length > 0 ? evParts.join(' - ') : (String(data.kind || 'Event') + ' recorded');
      row.appendChild(at);
      row.appendChild(kind);
      row.appendChild(detail);
      if (body.firstChild) body.insertBefore(row, body.firstChild);
      else body.appendChild(row);
      while (body.children.length > 200) {
        body.removeChild(body.lastChild);
      }
    }
    eventLogCount = Math.min(200, eventLogCount + 1);
    var btn = document.querySelector('[data-drawer-open="event-log"]');
    if (btn) btn.textContent = 'Event log (' + eventLogCount + ')';
  }

  function updateAgentFeedFromPayload(data) {
    if (!data || typeof data !== 'object') return;
    var items = Array.isArray(data.items) ? data.items : [];
    var maxSeq = typeof data.seq === 'number' ? data.seq : 0;
    if (maxSeq === 0) {
      for (var s = 0; s < items.length; s += 1) {
        if (items[s] && typeof items[s].seq === 'number' && items[s].seq > maxSeq) {
          maxSeq = items[s].seq;
        }
      }
    }
    var seqEl = document.querySelector('.drawer-seq');
    if (seqEl && maxSeq > 0) {
      seqEl.textContent = 'seq #' + Math.floor(maxSeq);
    }
    var urgentCount = 0;
    var openCount = typeof data.openDecisionsCount === 'number' ? data.openDecisionsCount : 0;
    var countedOpen = 0;
    var busRows = document.getElementById('busRows');
    var nodes = [];
    for (var i = 0; i < items.length && i < 200; i += 1) {
      var item = items[i];
      if (!item || typeof item !== 'object') continue;
      var isUrgent = item.urgent === true || item.cls === 'C2' || item.priority === 'urgent';
      var isOpenDec = item.decisionState === 'open';
      if (isUrgent) urgentCount += 1;
      if (isOpenDec) countedOpen += 1;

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

      var meta = document.createElement('div');
      meta.className = 'feed-row-meta';
      var keyEl = document.createElement('span');
      keyEl.className = 'feed-key num';
      keyEl.textContent = String(item.groupKey || item.key || '');
      meta.appendChild(keyEl);

      if (isUrgent || isOpenDec) {
        var badges = document.createElement('span');
        badges.className = 'feed-badges';
        if (isUrgent) {
          var uBadge = document.createElement('span');
          uBadge.className = 'ex-badge red';
          uBadge.textContent = 'Urgent';
          badges.appendChild(uBadge);
        }
        if (isOpenDec) {
          var dBadge = document.createElement('span');
          dBadge.className = 'ex-badge amber';
          dBadge.textContent = 'Open decision';
          badges.appendChild(dBadge);
        }
        meta.appendChild(badges);
      }

      var sum = document.createElement('div');
      sum.className = 'feed-summary';
      sum.textContent = String(item.summary || item.msg || item.message || '');

      row.appendChild(top);
      row.appendChild(meta);
      row.appendChild(sum);
      nodes.push(row);
    }
    if (typeof data.openDecisionsCount !== 'number') openCount = countedOpen;
    var statNums = document.querySelectorAll('.fd-summary .fd-stat strong');
    if (statNums[0]) statNums[0].textContent = urgentCount + ' open';
    if (statNums[1]) statNums[1].textContent = openCount + ' open';
    if (statNums[2]) statNums[2].textContent = String(items.length);

    if (busRows && nodes.length > 0 && typeof busRows.replaceChildren === 'function') {
      busRows.replaceChildren.apply(busRows, nodes);
      applyAgentFeedFilter(activeFeedFilter);
    }
  }

  function updateAgentsFromPayload(data) {
    if (!data || typeof data !== 'object') return;
    if (data.spend && typeof data.spend.usdRun === 'number') {
      updateKpiCard('cost', '$' + data.spend.usdRun.toFixed(2), (data.spend.runSpawns || 0) + ' spawns');
    }
    var rail = document.querySelector('aside[aria-label="Agents"]');
    if (!rail) return;
    var list = Array.isArray(data.agents) ? data.agents : [];
    var headerCount = rail.querySelector('.col-h .num');
    if (headerCount && list.length > 0) {
      var act = 0;
      for (var i = 0; i < list.length; i += 1) {
        if (list[i] && list[i].status !== 'done') act += 1;
      }
      headerCount.textContent = act + ' active, ' + (list.length - act) + ' done';
    }
  }

  function updateBuildFromPayload(data) {
    if (!data || typeof data !== 'object') return;
    var waitEl = document.querySelector('[data-build-waiting]');
    if (waitEl && Array.isArray(data.lanes) && data.lanes.length > 0) {
      waitEl.setAttribute('hidden', '');
    }
  }

  function updateSweepFromPayload(data) {
    if (!data || typeof data !== 'object') return;
    var blockBtn = document.querySelector('[data-sweep-blocking]');
    if (blockBtn && data.latestOutcome && typeof data.latestOutcome.real === 'number') {
      blockBtn.textContent = data.latestOutcome.real + ' blocking';
    }
  }

  function updateCiFromPayload(data) {
    if (!data || typeof data !== 'object') return;
    var timeCard = document.querySelector('[data-card="time-in-ci"] .st-s');
    if (timeCard && data.fixRounds && typeof data.fixRounds.fixRoundCount === 'number') {
      var n = data.fixRounds.fixRoundCount;
      timeCard.textContent = n + (n === 1 ? ' round' : ' rounds') + ' so far';
    }
  }

  function updateReleaseFromPayload(data) {
    if (!data || typeof data !== 'object') return;
    var checksVal = document.querySelector('[data-card="release-checks"] .st-v');
    if (checksVal && data.releaseChecks && typeof data.releaseChecks.passed === 'number') {
      checksVal.textContent = data.releaseChecks.passed + ' of ' + data.releaseChecks.total + ' passed';
    }
  }

  function updateDriftFromPayload(data) {
    if (!data || typeof data !== 'object') return;
    var slipped = typeof data.slippedThrough === 'number' ? data.slippedThrough : 0;
    var exp = data.planExpansions && typeof data.planExpansions.count === 'number' ? data.planExpansions.count : 0;
    updateKpiCard('drift', String(slipped + exp), slipped + ' slipped, ' + exp + ' expanded');
    if (data.stoppedAutomatically && typeof data.stoppedAutomatically.totalRows === 'number') {
      var stopPill = document.querySelector('[data-pill="stops"]');
      if (stopPill) {
        var sv = stopPill.querySelector('.pill-top strong');
        var ss = stopPill.querySelector('.pill-sub');
        var n = data.stoppedAutomatically.totalRows;
        if (sv) sv.textContent = String(n);
        if (ss) ss.textContent = n === 0 ? '0 stops' : (n + ' guard stops');
      }
    }
  }

  function updateScorecardFromPayload(data) {
    if (!data || typeof data !== 'object') return;
    var pill = data.stageGrades && data.stageGrades.topBarPill ? data.stageGrades.topBarPill : null;
    if (pill) {
      if (pill.activeStage) {
        updateStageFromPayload({ stage: pill.activeStage });
        updateHeaderState(pill.activeStage + ' active', null);
      }
      var evalPill = document.querySelector('[data-pill="build-eval"]');
      if (evalPill) {
        var evalStrong = evalPill.querySelector('.pill-top strong');
        var evalSub = evalPill.querySelector('.pill-sub');
        var sec = pill.activeSection || pill.activeStage || 'Build';
        var gr = pill.activeGrade || 'Not measured';
        if (evalStrong) evalStrong.textContent = sec + ' ' + gr;
        if (evalSub && (pill.splitLabel || pill.splitBadge)) {
          evalSub.textContent = 'Split ' + (pill.splitLabel || pill.splitBadge);
        }
      }
    }
    var split = data.stageGrades && data.stageGrades.scorecardTab && data.stageGrades.scorecardTab.split
      ? data.stageGrades.scorecardTab.split
      : null;
    if (split && typeof split.totalMin === 'number' && split.totalMin > 0) {
      updateKpiCard('time', Math.round(split.totalMin) + 'm', 'Build ' + Math.round(split.buildPct || 0) + '% / Wrap ' + Math.round(split.wrapUpPct || 0) + '%');
    }
    if (Array.isArray(data.recentBuilds) && data.recentBuilds.length > 0) {
      var clean = 0;
      for (var i = 0; i < data.recentBuilds.length; i += 1) {
        if (data.recentBuilds[i] && data.recentBuilds[i].cleanRun) clean += 1;
      }
      var pct = Math.round((clean / data.recentBuilds.length) * 100);
      updateKpiCard('accuracy', pct + '%', (data.streak || clean) + ' clean streak');
    }
    var topCard = document.querySelector('[data-scorecard-top]');
    if (topCard) {
      var boxes = topCard.querySelectorAll('.stat-box .st-v');
      if (boxes[0] && typeof data.cleanRun === 'boolean') {
        boxes[0].textContent = data.cleanRun ? '2 of 2 passed' : '0 of 2';
      }
      if (boxes[1] && typeof data.streak === 'number') {
        boxes[1].textContent = Math.round(data.streak) + ' of ' + (data.streakTarget || 10) + ' builds';
      }
    }
  }

  function updateGapTelemetryFromPayload(data) {
    if (!data || typeof data !== 'object') return;
    if (data.needsYouPasskey && Array.isArray(data.needsYouPasskey.passkeyLinks)) {
      var waiting = data.needsYouPasskey.passkeyLinks.length;
      var checkinPill = document.querySelector('[data-pill="checkins"]');
      if (checkinPill && waiting > 0) {
        var st = checkinPill.querySelector('.alert-st');
        if (st) st.textContent = waiting + ' waiting';
      }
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

  if (typeof window.EventSource === 'function') {
    var es = new window.EventSource('/api/stream');
    es.addEventListener('stream:agents', function (ev) {
      markFreshFrame();
      updateAgentsFromPayload(unwrapStreamFrame(safeParse(ev.data)));
    });
    es.addEventListener('stream:build', function (ev) {
      markFreshFrame();
      updateBuildFromPayload(unwrapStreamFrame(safeParse(ev.data)));
    });
    es.addEventListener('stream:sweep', function (ev) {
      markFreshFrame();
      updateSweepFromPayload(unwrapStreamFrame(safeParse(ev.data)));
    });
    es.addEventListener('stream:ci', function (ev) {
      markFreshFrame();
      updateCiFromPayload(unwrapStreamFrame(safeParse(ev.data)));
    });
    es.addEventListener('stream:release', function (ev) {
      markFreshFrame();
      updateReleaseFromPayload(unwrapStreamFrame(safeParse(ev.data)));
    });
    es.addEventListener('stream:drift', function (ev) {
      markFreshFrame();
      updateDriftFromPayload(unwrapStreamFrame(safeParse(ev.data)));
    });
    es.addEventListener('stream:driftDetail', function (ev) {
      markFreshFrame();
      updateDriftFromPayload(unwrapStreamFrame(safeParse(ev.data)));
    });
    es.addEventListener('stream:scorecard', function (ev) {
      markFreshFrame();
      updateScorecardFromPayload(unwrapStreamFrame(safeParse(ev.data)));
    });
    es.addEventListener('stream:gapTelemetry', function (ev) {
      markFreshFrame();
      updateGapTelemetryFromPayload(unwrapStreamFrame(safeParse(ev.data)));
    });
    es.addEventListener('stream:agentFeed', function (ev) {
      markFreshFrame();
      updateAgentFeedFromPayload(unwrapStreamFrame(safeParse(ev.data)));
    });
    es.addEventListener('build-stage', function (ev) {
      markFreshFrame();
      var payload = unwrapStreamFrame(safeParse(ev.data));
      updateStageFromPayload(payload);
      if (payload && typeof payload.stage === 'string') updateHeaderState(payload.stage, null);
      appendEventLogRow(payload);
    });
    es.addEventListener('unit-close', function (ev) {
      markFreshFrame();
      var payload = unwrapStreamFrame(safeParse(ev.data));
      updateStageFromPayload(payload);
      appendEventLogRow(payload);
    });
    es.addEventListener('kit-events', function (ev) {
      markFreshFrame();
      appendEventLogRow(unwrapStreamFrame(safeParse(ev.data)));
    });
    es.addEventListener('mem:check', function (ev) {
      markFreshFrame();
      updateMemoryFromPayload(unwrapStreamFrame(safeParse(ev.data)));
    });
    es.addEventListener('mem:pull', function (ev) {
      markFreshFrame();
      updateMemoryFromPayload(unwrapStreamFrame(safeParse(ev.data)));
    });
    es.addEventListener('mem:use', function (ev) {
      markFreshFrame();
      updateMemoryFromPayload(unwrapStreamFrame(safeParse(ev.data)));
    });
    es.addEventListener('mem:miss', function (ev) {
      markFreshFrame();
      updateMemoryFromPayload(unwrapStreamFrame(safeParse(ev.data)));
    });
    es.addEventListener('mem:abstain', function (ev) {
      markFreshFrame();
      updateMemoryFromPayload(unwrapStreamFrame(safeParse(ev.data)));
    });
    es.addEventListener('mem:hit', function (ev) {
      markFreshFrame();
      updateMemoryFromPayload(unwrapStreamFrame(safeParse(ev.data)));
    });
    es.addEventListener('mem:update', function (ev) {
      markFreshFrame();
      updateMemoryFromPayload(unwrapStreamFrame(safeParse(ev.data)));
    });
    es.addEventListener('mem:promote', function (ev) {
      markFreshFrame();
      updateMemoryFromPayload(unwrapStreamFrame(safeParse(ev.data)));
    });
    es.addEventListener('mem:dream_start', function () {
      markFreshFrame();
      updateDreamVisual(true);
    });
    es.addEventListener('mem:dream_done', function () {
      markFreshFrame();
      updateDreamVisual(false);
    });
    es.addEventListener('memory:fault', function (ev) {
      markFreshFrame();
      var payload = unwrapStreamFrame(safeParse(ev.data)) || {};
      updateMemoryFromPayload({
        streamFault: true,
        label: payload.status || 'Watch',
        sub: payload.fault || 'Stream fault',
      });
    });
    es.addEventListener('memory:reset', function (ev) {
      markFreshFrame();
      var payload = unwrapStreamFrame(safeParse(ev.data)) || {};
      updateMemoryFromPayload({
        label: payload.label || 'Active',
        sub: payload.sub || 'Reset',
      });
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

function isObj(v) {
	return v !== null && typeof v === 'object' && !Array.isArray(v);
}

function relativeTimeLabel(isoStr, nowMs = Date.now()) {
	if (typeof isoStr !== 'string' || !isoStr.trim()) return 'just now';
	const parsed = Date.parse(isoStr);
	if (!Number.isFinite(parsed)) return toAscii(isoStr);
	const diffSec = Math.max(0, Math.floor((nowMs - parsed) / 1000));
	if (diffSec < 10) return 'just now';
	if (diffSec < 60) return `${diffSec}s ago`;
	const mins = Math.floor(diffSec / 60);
	if (mins < 60) return `${mins}m ago`;
	const hrs = Math.floor(mins / 60);
	if (hrs < 48) return `${hrs}h ago`;
	return `${Math.floor(hrs / 24)}d ago`;
}

function resolveActiveTab(opts) {
	const raw = String(opts?.activeTab || opts?.tab || 'build').trim().toLowerCase();
	return VALID_TAB_IDS.has(raw) ? raw : 'build';
}

function renderPanelHost(id, activeTab, innerHtml) {
	const hiddenAttr = id === activeTab ? '' : ' hidden';
	return `<section class="tab-panel" data-tab-panel="${id}"${hiddenAttr}>${innerHtml}</section>`;
}

function reviewerGroupOf(roleOrName) {
	const s = String(roleOrName || '').toLowerCase();
	if (s.includes('sec') || s.includes('guard') || s.includes('auth')) return 'Security';
	if (s.includes('test') || s.includes('qa') || s.includes('check')) return 'Test quality';
	return 'Fresh-eyes';
}

function findStageMetric(stageGrades, stageKey) {
	const stages = Array.isArray(stageGrades?.scorecardTab?.stages)
		? stageGrades.scorecardTab.stages
		: [];
	return stages.find((s) => String(s?.stage || '').trim().toLowerCase() === stageKey) || null;
}

export function adaptLiveSnapshot(raw) {
	const snap = isObj(raw) ? raw : {};
	const rawStreams = isObj(snap.streams) ? snap.streams : {};
	const streams = { ...rawStreams };
	const out = { ...snap, streams };
	const nowMs = Date.now();
	const gap = isObj(snap.gapTelemetry)
		? snap.gapTelemetry
		: (isObj(streams.gapTelemetry) ? streams.gapTelemetry : {});

	// 1. Branch, timestamps, and stage progression
	if (!out.branch) {
		out.branch = snap.summary?.branch || streams.build?.branch || 'main';
	}
	if (!out.at) {
		out.at = new Date(nowMs).toISOString();
	}
	if (!out.updatedAge) {
		out.updatedAge = relativeTimeLabel(out.at, nowMs);
	}
	const stageGrades = streams.scorecard?.stageGrades || null;
	const pill = stageGrades?.topBarPill || null;
	if (!out.activeStage && pill?.activeStage) {
		out.activeStage = String(pill.activeStage).toLowerCase();
	}
	if (!out.stage) {
		out.stage = out.activeStage || 'build';
	}
	if (!Array.isArray(out.reachedStages)) {
		const reached = ['build'];
		const stages = Array.isArray(pill?.dropdown?.stages) ? pill.dropdown.stages : [];
		for (const st of stages) {
			const name = String(st?.stage || '').trim().toLowerCase();
			if (name && st?.status && st.status !== 'pending' && !reached.includes(name)) {
				reached.push(name);
			}
		}
		if (out.activeStage && !reached.includes(out.activeStage)) {
			reached.push(out.activeStage);
		}
		out.reachedStages = reached;
	}
	if (!out.state) {
		if (pill?.activeStage) out.state = `${pill.activeStage} active`;
		else if (snap.summary?.realTime?.phase) out.state = String(snap.summary.realTime.phase);
	}

	// 2. Project top-level seq onto streams.agentFeed
	if (isObj(streams.agentFeed)) {
		let maxSeq = Number.isFinite(streams.agentFeed.seq) ? streams.agentFeed.seq : 0;
		const feedItems = Array.isArray(streams.agentFeed.items) ? streams.agentFeed.items : [];
		if (maxSeq === 0) {
			for (const it of feedItems) {
				if (it && Number.isInteger(it.seq) && it.seq > maxSeq) maxSeq = it.seq;
			}
		}
		streams.agentFeed = { ...streams.agentFeed, seq: maxSeq };
	}

	// 3. Agents rail: merge streams.agents + gapTelemetry.agentTelemetry + keeperConfig
	if (!Array.isArray(out.agents) && (isObj(streams.agents) || isObj(gap.agentTelemetry))) {
		const merged = [];
		const byId = new Map();
		const keeperCfg = isObj(streams.agents?.keeperConfig) ? streams.agents.keeperConfig : {};
		const defaultKeeper = Boolean(keeperCfg.keeperEnabled);
		const defaultMaxPings = Number.isInteger(keeperCfg.maxPings) ? keeperCfg.maxPings : 0;

		const gapAgents = Array.isArray(gap.agentTelemetry?.agents) ? gap.agentTelemetry.agents : [];
		const gapByKey = new Map();
		for (const ga of gapAgents) {
			if (!isObj(ga)) continue;
			if (ga.id) gapByKey.set(String(ga.id), ga);
			if (ga.slotId) gapByKey.set(String(ga.slotId), ga);
			if (ga.role && ga.unit) gapByKey.set(`${ga.role}:${ga.unit}`, ga);
		}
		const findGapAgent = (id, role, unit) => (
			gapByKey.get(String(id))
			|| (role && unit ? gapByKey.get(`${role}:${unit}`) : null)
			|| null
		);
		const ttlSecFrom = (ga, fallbackSec) => {
			if (ga && typeof ga.cacheExpiresAt === 'string') {
				const expMs = Date.parse(ga.cacheExpiresAt);
				if (Number.isFinite(expMs)) return Math.max(0, Math.round((expMs - nowMs) / 1000));
			}
			if (ga && typeof ga.cacheTtlMs === 'number' && Number.isFinite(ga.cacheTtlMs)) {
				return Math.max(0, Math.round(ga.cacheTtlMs / 1000));
			}
			return fallbackSec;
		};

		const leases = Array.isArray(streams.agents?.activeLeases) ? streams.agents.activeLeases : [];
		for (const lease of leases) {
			if (!isObj(lease)) continue;
			const id = String(lease.id || `${lease.role || 'agent'}:${lease.unit || merged.length + 1}`);
			if (byId.has(id)) continue;
			const expMs = lease.expiresAt ? Date.parse(lease.expiresAt) : NaN;
			const leaseTtl = Number.isFinite(expMs) ? Math.max(0, Math.round((expMs - nowMs) / 1000)) : null;
			const ga = findGapAgent(id, lease.role, lease.unit);
			const entry = {
				id,
				name: lease.name || (lease.role ? `${lease.role} (${lease.unit || 'active'})` : id),
				role: lease.role || 'agent',
				status: lease.status || 'active',
				model: lease.model || ga?.model || null,
				tokens: typeof lease.contextTokens === 'number'
					? lease.contextTokens
					: (typeof lease.tokens === 'number'
						? lease.tokens
						: (typeof ga?.contextTokens === 'number' ? ga.contextTokens : (typeof ga?.tokens === 'number' ? ga.tokens : null))),
				cacheHitPct: typeof lease.cacheHitPct === 'number' ? lease.cacheHitPct : (typeof ga?.cacheHitPct === 'number' ? ga.cacheHitPct : null),
				contextPct: typeof lease.contextPct === 'number' ? lease.contextPct : (typeof ga?.contextPct === 'number' ? ga.contextPct : null),
				cacheTtlSec: typeof lease.cacheTtlSec === 'number' ? lease.cacheTtlSec : ttlSecFrom(ga, leaseTtl),
				tier: lease.tier || ga?.tier || null,
				keeperEnabled: defaultKeeper || Boolean(lease.keeperEnabled) || Boolean(ga?.keeperEnabled),
				maxPings: defaultMaxPings > 0
					? defaultMaxPings
					: (Number.isInteger(lease.maxPings) && lease.maxPings > 0
						? lease.maxPings
						: (Number.isInteger(ga?.maxPings) ? ga.maxPings : 0)),
				task: lease.task || (lease.unit ? `Unit ${lease.unit}` : ''),
			};
			byId.set(id, entry);
			merged.push(entry);
		}
		const streamAgents = Array.isArray(streams.agents?.agents) ? streams.agents.agents : [];
		for (const ag of streamAgents) {
			if (!isObj(ag)) continue;
			const id = String(ag.id || `${ag.role || 'agent'}:${ag.unit || merged.length + 1}`);
			if (byId.has(id)) continue;
			const ga = findGapAgent(id, ag.role, ag.unit);
			const agTtl = typeof ag.cacheExpiresMs === 'number' ? Math.max(0, Math.round(ag.cacheExpiresMs / 1000)) : null;
			const entry = {
				id,
				name: ag.name || (ag.role ? `${ag.role} (${ag.unit || 'task'})` : id),
				role: ag.role || 'agent',
				status: ag.status || 'active',
				model: ag.model || ga?.model || null,
				tokens: typeof ag.contextTokens === 'number'
					? ag.contextTokens
					: (typeof ag.tokens === 'number'
						? ag.tokens
						: (typeof ga?.contextTokens === 'number' ? ga.contextTokens : (typeof ga?.tokens === 'number' ? ga.tokens : null))),
				cacheHitPct: typeof ag.cacheHitPct === 'number' ? ag.cacheHitPct : (typeof ga?.cacheHitPct === 'number' ? ga.cacheHitPct : null),
				contextPct: typeof ag.contextPct === 'number' ? ag.contextPct : (typeof ga?.contextPct === 'number' ? ga.contextPct : null),
				cacheTtlSec: ttlSecFrom(ga, agTtl),
				tier: ag.tier || ga?.tier || null,
				keeperEnabled: defaultKeeper || Boolean(ag.keeperEnabled) || Boolean(ga?.keeperEnabled),
				maxPings: defaultMaxPings > 0
					? defaultMaxPings
					: (Number.isInteger(ag.maxPings) && ag.maxPings > 0
						? ag.maxPings
						: (Number.isInteger(ga?.maxPings) ? ga.maxPings : 0)),
				task: ag.task || (ag.unit ? `Unit ${ag.unit}` : ''),
			};
			byId.set(id, entry);
			merged.push(entry);
		}
		for (const ga of gapAgents) {
			if (!isObj(ga) || !ga.id) continue;
			const id = String(ga.id);
			if (byId.has(id)) continue;
			const entry = {
				id,
				name: ga.role ? `${ga.role} (${ga.unit || 'active'})` : id,
				role: ga.role || 'agent',
				status: ga.status || 'active',
				model: ga.model || null,
				tokens: typeof ga.contextTokens === 'number' ? ga.contextTokens : (typeof ga.tokens === 'number' ? ga.tokens : null),
				cacheHitPct: typeof ga.cacheHitPct === 'number' ? ga.cacheHitPct : null,
				contextPct: typeof ga.contextPct === 'number' ? ga.contextPct : null,
				cacheTtlSec: ttlSecFrom(ga, null),
				tier: ga.tier || null,
				keeperEnabled: defaultKeeper || Boolean(ga.keeperEnabled),
				maxPings: defaultMaxPings > 0 ? defaultMaxPings : (Number.isInteger(ga.maxPings) ? ga.maxPings : 0),
				task: ga.unit ? `Unit ${ga.unit}` : '',
			};
			byId.set(id, entry);
			merged.push(entry);
		}
		if (merged.length > 0) out.agents = merged;
	}

	// 4. Tab 1 Build lanes (streams.build.lanes + recentEvents + gapTelemetry.dagRollover.chains fallback)
	if (!Array.isArray(out.lanes) && (isObj(streams.build) || isObj(gap.dagRollover))) {
		const rawLanes = Array.isArray(streams.build?.lanes) ? streams.build.lanes : [];
		const recentEvs = Array.isArray(streams.build?.recentEvents) ? streams.build.recentEvents : [];
		const dagChains = Array.isArray(gap.dagRollover?.chains) ? gap.dagRollover.chains : [];
		const unitEvents = [];
		const seenUnit = new Set();
		for (const ev of recentEvs) {
			if (ev && typeof ev.unit === 'string' && ev.unit && !seenUnit.has(ev.unit)) {
				seenUnit.add(ev.unit);
				unitEvents.push({
					id: ev.unit,
					title: ev.msg || ev.detail || `Unit ${ev.unit}`,
					status: ev.kind === 'unit-close' ? 'done' : 'active',
				});
			}
		}
		const adaptedLanes = [];
		for (let i = 0; i < 4; i += 1) {
			const rl = rawLanes[i];
			if (isObj(rl)) {
				if (Array.isArray(rl.units)) {
					adaptedLanes.push(rl);
				} else {
					const files = Array.isArray(rl.files) ? rl.files : [];
					const count = Number.isFinite(Number(rl.units)) ? Math.max(0, Math.floor(Number(rl.units))) : files.length;
					const cards = [];
					for (let k = 0; k < Math.max(count, files.length ? 1 : 0); k += 1) {
						const f = files[k] || '';
						const base = f ? f.split('/').pop() : `${rl.lane || `L${i + 1}`} unit ${k + 1}`;
						cards.push({
							id: `${rl.lane || `L${i + 1}`}.${k + 1}`,
							title: base,
							wave: `W${Math.min(4, i + 1)}`,
							status: rl.status === 'done' ? 'done' : 'active',
						});
					}
					adaptedLanes.push({ id: i + 1, label: `Lane ${i + 1}`, units: cards });
				}
			} else if (rawLanes.length === 0 && isObj(dagChains[i]) && Array.isArray(dagChains[i].units) && dagChains[i].units.length > 0) {
				adaptedLanes.push({
					id: i + 1,
					label: `Lane ${i + 1}`,
					units: dagChains[i].units.map((u, idx) => ({
						id: u.id || `U${idx + 1}`,
						title: u.title || u.id || `Unit ${idx + 1}`,
						wave: u.wave || `W${Math.min(4, i + 1)}`,
						status: u.status || 'active',
					})),
				});
			} else if (i === 0 && unitEvents.length > 0 && rawLanes.length === 0) {
				adaptedLanes.push({ id: 1, label: 'Lane 1', units: unitEvents });
			} else {
				adaptedLanes.push({ id: i + 1, label: `Lane ${i + 1}`, units: [] });
			}
		}
		if (adaptedLanes.some((l) => l.units.length > 0)) {
			out.lanes = adaptedLanes;
		}
	}

	// 5. Top-half KPIs (remove hardcoded $0 K198 delta; add elapsed fallback)
	if (!isObj(out.kpis)) {
		const kpis = {};
		const sc = streams.scorecard || null;
		const runs = (Array.isArray(sc?.recentBuilds) && sc.recentBuilds.length > 0)
			? sc.recentBuilds
			: (Array.isArray(snap.summary?.runs) ? snap.summary.runs : []);
		if (runs.length > 0) {
			const cleanCount = runs.filter((r) => r && r.cleanRun).length;
			const accPct = Math.round((cleanCount / runs.length) * 100);
			kpis.accuracy = {
				value: `${accPct}%`,
				sub: `${sc?.streak ?? cleanCount} clean streak`,
				delta: sc?.cleanRun ? 'Clean' : '',
				tone: accPct >= 90 ? 'good' : (accPct >= 75 ? 'watch' : 'critical'),
				points: runs.map((r) => (r && r.cleanRun ? 100 : 50)),
			};
		} else if (Number.isFinite(sc?.latestRun?.firstPassPct)) {
			const accPct = Math.round(sc.latestRun.firstPassPct);
			kpis.accuracy = {
				value: `${accPct}%`,
				sub: 'first pass',
				delta: sc?.cleanRun ? 'Clean' : '',
				tone: accPct >= 90 ? 'good' : (accPct >= 75 ? 'watch' : 'critical'),
				points: [accPct],
			};
		} else if (pill?.activeGrade && pill.activeGrade !== '--') {
			kpis.accuracy = {
				value: String(pill.activeGrade),
				sub: `${pill.activeStage || 'Build'} grade`,
				delta: '',
				tone: String(pill.activeGrade).startsWith('A') ? 'good' : 'watch',
				points: [],
			};
		}
		const split = stageGrades?.scorecardTab?.split || null;
		if (split && Number.isFinite(split.totalMin) && split.totalMin > 0) {
			kpis.time = {
				value: `${Math.round(split.totalMin)}m`,
				sub: `Build ${Math.round(split.buildPct || 0)}% / Wrap ${Math.round(split.wrapUpPct || 0)}%`,
				delta: pill?.splitBadge || '',
				tone: (split.buildPct || 0) >= 80 ? 'good' : 'watch',
				points: [Math.round(split.totalMin)],
			};
		} else if (snap.summary?.realTime?.elapsed && snap.summary.realTime.elapsed !== 'not started') {
			kpis.time = {
				value: String(snap.summary.realTime.elapsed),
				sub: String(snap.summary.realTime.phase || 'Live build'),
				delta: '',
				tone: 'neutral',
				points: [],
			};
		}
		const spend = streams.agents?.spend || null;
		if (spend && typeof spend.usdRun === 'number' && Number.isFinite(spend.usdRun)) {
			const costPts = runs.map((r) => Number(((r?.apiUsd || 0) + (r?.subEqUsd || 0)).toFixed(2))).filter((n) => n > 0);
			let deltaText = '';
			if (costPts.length >= 2) {
				const diff = costPts[costPts.length - 1] - costPts[costPts.length - 2];
				deltaText = `${diff >= 0 ? '+' : '-'}$${Math.abs(diff).toFixed(2)}`;
			}
			kpis.cost = {
				value: `$${spend.usdRun.toFixed(2)}`,
				sub: `${spend.runSpawns || 0} spawns`,
				delta: deltaText,
				tone: 'neutral',
				points: costPts.length > 0 ? costPts : [spend.usdRun],
			};
		}
		const dr = streams.drift || null;
		if (isObj(dr)) {
			const slipped = Number.isFinite(dr.slippedThrough) ? dr.slippedThrough : 0;
			const exp = Number.isFinite(dr.planExpansions?.count) ? dr.planExpansions.count : 0;
			const totalDrift = slipped + exp;
			kpis.drift = {
				value: String(totalDrift),
				sub: `${slipped} slipped, ${exp} expanded`,
				delta: totalDrift === 0 ? '0 drift' : `+${totalDrift}`,
				tone: totalDrift === 0 ? 'good' : (slipped > 0 ? 'critical' : 'watch'),
				points: runs.length > 0 ? runs.map((r) => (Number.isFinite(r?.exp) ? r.exp : 0)) : [totalDrift],
			};
		}
		if (Object.keys(kpis).length > 0) out.kpis = kpis;
	}

	// 6. Needs You asks (fix gapTelemetry.needsYouPasskey + open hub-bus decisions)
	const passkeyLinks = Array.isArray(gap.needsYouPasskey?.passkeyLinks)
		? gap.needsYouPasskey.passkeyLinks
		: [];
	const openFeedDecisions = Array.isArray(streams.agentFeed?.items)
		? streams.agentFeed.items.filter((it) => it && it.decisionState === 'open')
		: [];
	if (!Array.isArray(out.asks)) {
		const asks = [];
		const seenAsk = new Set();
		for (let i = 0; i < passkeyLinks.length; i += 1) {
			const pk = passkeyLinks[i];
			if (!isObj(pk)) continue;
			const id = String(pk.id || `passkey-${i + 1}`);
			if (seenAsk.has(id)) continue;
			seenAsk.add(id);
			asks.push({
				id,
				title: pk.summary || pk.kind || 'Approval required',
				summary: pk.summary || '',
				href: pk.ownerActUrl ? '/approve' : null,
				command: pk.cliCommand || null,
				status: 'open',
			});
		}
		for (let i = 0; i < openFeedDecisions.length; i += 1) {
			const d = openFeedDecisions[i];
			const id = String(d.id || `decision-${i + 1}`);
			if (seenAsk.has(id)) continue;
			seenAsk.add(id);
			asks.push({
				id,
				title: `${d.from || 'agent'} -> ${d.to || 'owner'}: ${d.groupKey || 'decision'}`,
				summary: d.summary || '',
				age: d.at ? relativeTimeLabel(d.at, nowMs) : '',
				status: 'open',
			});
		}
		out.asks = asks;
	}

	// 7. Health pills (unplannedStops, safetyCheckins, memory, buildEval)
	if (!isObj(out.health)) {
		const mem = isObj(snap.memory) ? snap.memory : null;
		const isRealMemFault = Boolean(mem?.streamFault) && !(mem?.streamFault === 'NULL_KEY' && mem?.coldStartUnkeyed === true);
		const memState = (mem?.killed || mem?.killState === 'killed')
			? 'killed'
			: (mem?.dreamingActive ? 'dreaming' : (isRealMemFault ? 'watch' : 'active'));
		const memSub = mem?.shelf?.totalCards
			? `${mem.shelf.totalCards} cards, ${mem.totalVerified || 0} events`
			: (mem?.totalVerified ? `${mem.totalVerified} verified events` : 'Ready');
		const stopRows = Number.isFinite(streams.drift?.stoppedAutomatically?.totalRows)
			? streams.drift.stoppedAutomatically.totalRows
			: (Number.isFinite(snap.summary?.latest?.airbags) ? snap.summary.latest.airbags : 0);
		const waitingCheckins = passkeyLinks.length + (Number.isFinite(streams.agentFeed?.openDecisionsCount)
			? streams.agentFeed.openDecisionsCount
			: openFeedDecisions.length);
		const approvedCheckins = Number.isFinite(streams.drift?.ledgerCounts?.asks)
			? streams.drift.ledgerCounts.asks
			: (Number.isFinite(snap.summary?.counts?.asks) ? snap.summary.counts.asks : 0);
		out.health = {
			unplannedStops: {
				value: String(stopRows),
				sub: stopRows === 0 ? '0 stops' : `${stopRows} guard stops`,
				tone: stopRows === 0 ? 'good' : (stopRows > 3 ? 'critical' : 'watch'),
			},
			safetyCheckins: {
				waiting: waitingCheckins,
				approved: approvedCheckins,
			},
			memory: {
				state: memState,
				label: memState === 'killed' ? 'Killed' : (memState === 'dreaming' ? 'Dreaming' : (memState === 'watch' ? 'Watch' : 'Active')),
				sub: memSub,
			},
			buildEval: pill || null,
		};
	}

	// 8. Tab 2 Sweep adaptation (project onto BOTH out.sweep and out.streams.sweep!)
	if (!isObj(out.sweep) && (isObj(streams.sweep) || isObj(snap.sweepRules) || isObj(gap.blindReviewers) || isObj(gap.checkTelemetry))) {
		const sw = isObj(streams.sweep) ? streams.sweep : {};
		const rules = isObj(snap.sweepRules) ? snap.sweepRules : {};
		const blind = isObj(gap.blindReviewers) ? gap.blindReviewers : {};
		const latestDec = isObj(sw.latestDecision) ? sw.latestDecision : null;
		const latestOut = isObj(sw.latestOutcome) ? sw.latestOutcome : null;

		const reviewers = [];
		const seenRev = new Set();
		const pushRev = (id, name, status, findings) => {
			const cleanId = String(id || `rev-${reviewers.length + 1}`);
			if (seenRev.has(cleanId)) return;
			seenRev.add(cleanId);
			reviewers.push({
				id: cleanId,
				name: String(name || cleanId),
				group: reviewerGroupOf(name || cleanId),
				status: status || 'active',
				findings: Number.isFinite(findings) ? findings : 0,
			});
		};
		const blindLeases = Array.isArray(blind.leases)
			? blind.leases
			: (Array.isArray(blind.reviewerLeases) ? blind.reviewerLeases : []);
		for (const l of blindLeases) {
			if (isObj(l)) pushRev(l.id, l.role || l.id, 'active', null);
		}
		if (Array.isArray(blind.startedSlots)) {
			for (const s of blind.startedSlots) {
				if (typeof s === 'string') pushRev(s, s, 'done', null);
				else if (isObj(s)) pushRev(s.id || s.slot, s.role || s.name || s.slot, s.status || 'done', s.findings);
			}
		}

		const rawChecks = { ...(isObj(gap.checkTelemetry?.checks) ? gap.checkTelemetry.checks : {}) };
		const evSources = [
			...(Array.isArray(streams.build?.recentEvents) ? streams.build.recentEvents : []),
			...(Array.isArray(snap.events) ? snap.events : []),
		];
		for (const ev of evSources) {
			if (!isObj(ev) || typeof ev.kind !== 'string') continue;
			if (['test-check', 'verify-quick', 'coherence-audit', 'audit', 'pre-pr-step6'].includes(ev.kind) && !rawChecks[ev.kind]) {
				rawChecks[ev.kind] = { ok: ev.ok !== false, status: ev.ok === false ? 'fail' : 'pass' };
			}
		}
		const checkStatusOf = (entry) => {
			if (!isObj(entry)) return 'missing';
			if (entry.ok === true || entry.status === 'pass' || entry.status === 'ok') return 'pass';
			if (entry.ok === false || entry.status === 'fail' || entry.status === 'error') return 'fail';
			return 'pending';
		};
		const checks = [];
		if (rawChecks['test-check'] || rawChecks['verify-quick']) {
			checks.push({ name: 'Failing-first tests', status: checkStatusOf(rawChecks['test-check'] || rawChecks['verify-quick']) });
		}
		if (rawChecks['verify-quick'] || rawChecks['coherence-audit']) {
			const vq = checkStatusOf(rawChecks['verify-quick']);
			const ca = checkStatusOf(rawChecks['coherence-audit']);
			const combined = (vq === 'fail' || ca === 'fail') ? 'fail' : ((vq === 'pass' || ca === 'pass') ? 'pass' : 'pending');
			checks.push({ name: 'Verify quick and coherence', status: combined });
		}
		if (rawChecks.audit) {
			checks.push({ name: 'Report audit', status: checkStatusOf(rawChecks.audit) });
		}
		if (latestOut) {
			checks.push({ name: 'Outcome receipt', status: 'pass' });
		}
		if (rawChecks['pre-pr-step6'] || streams.release?.artifacts?.closeout?.exists || streams.release?.artifacts?.closeout?.present || streams.release?.preMergeStep6) {
			checks.push({ name: 'Pre-PR Step-6 gate', status: rawChecks['pre-pr-step6'] ? checkStatusOf(rawChecks['pre-pr-step6']) : 'pass' });
		}

		const sweepStage = findStageMetric(stageGrades, 'sweep');
		let elapsed = null;
		if (sweepStage && Number.isFinite(sweepStage.durMin)) {
			elapsed = `${Math.round(sweepStage.durMin)}m`;
		} else if (latestDec?.at && latestOut?.at) {
			const d0 = Date.parse(latestDec.at);
			const d1 = Date.parse(latestOut.at);
			if (Number.isFinite(d0) && Number.isFinite(d1) && d1 >= d0) {
				elapsed = `${Math.max(1, Math.round((d1 - d0) / 60000))}m`;
			}
		}

		const blocking = Number.isFinite(latestOut?.real) ? latestOut.real : 0;
		const sort = latestOut ? {
			found: Number.isFinite(latestOut.findings) ? latestOut.findings : null,
			duplicates: Number.isFinite(latestOut.duplicates) ? latestOut.duplicates : null,
			real: Number.isFinite(latestOut.real) ? latestOut.real : null,
			deferred: (Number.isFinite(latestOut.findings) && Number.isFinite(latestOut.duplicates) && Number.isFinite(latestOut.real))
				? Math.max(0, latestOut.findings - latestOut.duplicates - latestOut.real)
				: 0,
			sorterModel: latestOut.tier || null,
		} : {};

		const setup = {
			roles: Number.isInteger(latestDec?.roles) ? latestDec.roles : (Number.isInteger(latestOut?.roles) ? latestOut.roles : (Number.isInteger(rules.roles) ? rules.roles : null)),
			reviewers: Number.isInteger(blind.lastApproval?.agents)
				? blind.lastApproval.agents
				: (Number.isInteger(rules.reviewers) ? rules.reviewers : (reviewers.length > 0 ? reviewers.length : null)),
			splitLines: Number.isInteger(rules.splitLines) ? rules.splitLines : 600,
			callCap: Number.isInteger(rules.callCap) ? rules.callCap : 25,
		};

		let activeStep = 1;
		if (checks.length > 0 && latestOut) activeStep = 5;
		else if (latestOut) activeStep = 3;
		else if (reviewers.length > 0) activeStep = 2;

		const latestTok = Number.isFinite(latestOut?.tokens)
			? `${Math.round(latestOut.tokens / 1000)}K tok`
			: (typeof latestOut?.tokens === 'string' && latestOut.tokens.trim()
				? latestOut.tokens.trim()
				: (Number.isFinite(streams.scorecard?.latestRun?.tokTurn)
					? `${(streams.scorecard.latestRun.tokTurn / 1000).toFixed(1)}K tok/t`
					: (Number.isFinite(streams.agents?.spend?.tokensRun)
						? `${Math.round(streams.agents.spend.tokensRun / 1000)}K tok`
						: null)));

		const adaptedSweep = {
			...sw,
			elapsed,
			tokens: latestTok,
			blocking,
			activeStep,
			setup,
			reviewers,
			sort,
			fixLanes: Array.isArray(sw.fixLanes) ? sw.fixLanes : [],
			checks,
		};
		out.sweep = adaptedSweep;
		streams.sweep = adaptedSweep;
	}

	// 9. Tab 3 CI & PR adaptation (project onto out.pr, out.ci, out.streams.ci)
	if (isObj(streams.ci)) {
		const ciStream = streams.ci;
		const ciState = isObj(ciStream.ciState) ? ciStream.ciState : {};
		const ciRounds = isObj(ciStream.ciRounds) ? ciStream.ciRounds : {};
		const mgChecks = isObj(ciStream.mergeGateChecks) ? ciStream.mergeGateChecks : null;
		const prNum = ciState.prNumber
			?? ciStream.mergeGate?.latest?.pr
			?? (Array.isArray(ciStream.mergeGate?.armedPrs) && ciStream.mergeGate.armedPrs.length > 0 ? ciStream.mergeGate.armedPrs[0] : null);
		if (!isObj(out.pr) && prNum) {
			out.pr = {
				number: prNum,
				title: ciState.prTitle || '',
				state: ciState.prState || 'open',
				headSha: ciState.headSha || ciStream.mergeGate?.latest?.sha || null,
				base: ciState.base || 'main',
			};
		}
		const ciStage = findStageMetric(stageGrades, 'ci');
		const elapsedLabel = ciRounds.elapsedLabel
			|| ciState.elapsedLabel
			|| (ciStage && Number.isFinite(ciStage.durMin) ? `${Math.round(ciStage.durMin)}m` : null);
		const roundsCount = Number.isInteger(ciRounds.roundsCount)
			? ciRounds.roundsCount
			: (Number.isInteger(ciStream.fixRounds?.fixRoundCount) && ciStream.fixRounds.fixRoundCount > 0
				? ciStream.fixRounds.fixRoundCount
				: (Number.isInteger(ciStream.fixRounds?.ciFixCount) ? ciStream.fixRounds.ciFixCount : 0));
		let priorRounds = Array.isArray(ciRounds.priorRounds) ? ciRounds.priorRounds : [];
		if (priorRounds.length === 0) {
			const fromCifix = Array.isArray(ciStream.cifix?.recent) ? ciStream.cifix.recent : [];
			const fromFix = Array.isArray(ciStream.fixRounds?.recent) ? ciStream.fixRounds.recent : [];
			if (fromCifix.length > 0) {
				priorRounds = fromCifix.map((r, idx) => ({
					number: Number.isInteger(r.round) ? r.round : idx + 1,
					failedCount: Number.isInteger(r.failedCount) ? r.failedCount : null,
					elapsedLabel: r.elapsedLabel || null,
					costUsd: Number.isFinite(r.costUsd) ? r.costUsd : null,
					summary: r.summary || r.cause || 'CI fix round',
				}));
			} else if (fromFix.length > 0) {
				priorRounds = fromFix.map((r, idx) => ({
					number: Number.isInteger(r.attempt) ? r.attempt : idx + 1,
					failedCount: null,
					elapsedLabel: null,
					costUsd: null,
					summary: `${r.kind || 'round'} (${r.source || 'ci'})`,
				}));
			}
		}
		const adaptedCi = {
			...ciStream,
			prNumber: prNum || null,
			prTitle: ciState.prTitle || out.pr?.title || '',
			mergeGate: {
				...(isObj(ciStream.mergeGate) ? ciStream.mergeGate : {}),
				...(mgChecks ? { checks: mgChecks.checks, passed: mgChecks.passed } : {}),
			},
			roundsCount,
			elapsedLabel,
			fixCostUsd: Number.isFinite(ciRounds.fixCostUsd) ? ciRounds.fixCostUsd : (Number.isFinite(ciState.fixCostUsd) ? ciState.fixCostUsd : null),
			activeRound: isObj(ciRounds.activeRound) ? ciRounds.activeRound : null,
			priorRounds,
		};
		if (!isObj(out.ci)) out.ci = adaptedCi;
		streams.ci = adaptedCi;
	}

	// 10. Tab 4 Release adaptation (project onto out.release & out.streams.release)
	if (isObj(streams.release)) {
		const rel = streams.release;
		const relStage = findStageMetric(stageGrades, 'release');
		const chk = isObj(rel.releaseChecks) ? rel.releaseChecks : null;
		const artifactSteps = [];
		if (!chk && isObj(rel.artifacts)) {
			artifactSteps.push({ label: 'Build record', status: rel.artifacts.buildRecord ? 'passed' : 'pending' });
			artifactSteps.push({ label: 'Closeout', status: rel.artifacts.closeout ? 'passed' : 'pending' });
			artifactSteps.push({ label: 'Cutover', status: rel.artifacts.cutover ? 'passed' : 'pending' });
		}
		const checksPassed = chk
			? chk.passed
			: (artifactSteps.length > 0 ? artifactSteps.filter((s) => s.status === 'passed').length : null);
		const checksTotal = chk
			? chk.total
			: (artifactSteps.length > 0 ? artifactSteps.length : null);
		const derivedPreMergeStep6 = isObj(rel.preMergeStep6)
			? rel.preMergeStep6
			: (isObj(rel.artifacts?.closeout) && (rel.artifacts.closeout.exists || rel.artifacts.closeout.present)
				? { passed: null, total: null, elapsedLabel: relStage && Number.isFinite(relStage.durMin) ? `${Math.round(relStage.durMin)}m` : null, summary: 'Closeout receipt recorded.' }
				: null);
		const adaptedRelease = {
			...rel,
			isKitRepo: rel.isKitRepo === true,
			checksPassed,
			checksTotal,
			checkSteps: chk ? chk.steps : artifactSteps,
			elapsedLabel: rel.elapsedLabel || (relStage && Number.isFinite(relStage.durMin) ? `${Math.round(relStage.durMin)}m` : null),
			recall: isObj(rel.recallStatus) ? rel.recallStatus : (isObj(rel.recall) ? rel.recall : null),
			postmerge: isObj(rel.postmerge) ? rel.postmerge : null,
			ownerTag: isObj(rel.ownerTag) ? rel.ownerTag : null,
			preMergeStep6: derivedPreMergeStep6,
			rolloverItems: Array.isArray(rel.rolloverItems) ? rel.rolloverItems : [],
		};
		if (!isObj(out.release)) out.release = adaptedRelease;
		streams.release = adaptedRelease;
	}

	// 11. Tab 5 Drift adaptation (project onto BOTH out.driftDetail and out.streams.driftDetail!)
	const rawDetail = isObj(streams.driftDetail)
		? streams.driftDetail
		: (isObj(snap.driftDetail) ? snap.driftDetail : null);
	if (rawDetail || isObj(streams.drift)) {
		const det = rawDetail || {};
		const slipped = Array.isArray(det.slipped)
			? det.slipped
			: (Array.isArray(det.findings?.groups)
				? det.findings.groups.map((g, idx) => ({
					id: g.rootId || `slip-${idx + 1}`,
					kind: 'slipped',
					title: g.rootId || g.latestId || `Finding group ${idx + 1}`,
					stage: g.stage || null,
					lever: g.severity || 'Finding',
					status: g.status || g.closureStatus || (g.recurring ? 'regressed' : 'open'),
					rootId: g.rootId || null,
					repeatLabel: g.count > 1 ? `Seen ${g.count}x` : null,
					seenInLabel: Array.isArray(g.builds) && g.builds.length > 0 ? g.builds.join(', ') : null,
					guardTarget: g.guardTarget || null,
				}))
				: []);
		const rawCaught = Array.isArray(det.caught)
			? det.caught
			: (Array.isArray(det.guardOpen?.recent) && det.guardOpen.recent.length > 0
				? det.guardOpen.recent
				: (Array.isArray(streams.drift?.stoppedAutomatically?.recent) ? streams.drift.stoppedAutomatically.recent : []));
		const caught = rawCaught.map((r, idx) => (isObj(r) && r.kind === 'caught' ? r : {
			id: r?.id || `caught-${idx + 1}`,
			kind: 'caught',
			title: r?.cause || r?.title || r?.hook || 'Guard stop',
			guard: r?.hook || r?.guard || 'guard',
			lever: r?.hook || r?.lever || 'Edit-fence',
			outcome: r?.wouldDeny ? 'Denied' : (r?.outcome || 'Stopped automatically'),
		}));
		const rawPlan = Array.isArray(det.plan)
			? det.plan
			: (Array.isArray(streams.drift?.planExpansions?.files)
				? streams.drift.planExpansions.files
				: (Array.isArray(snap.summary?.drift?.expandedFiles) ? snap.summary.drift.expandedFiles : []));
		const plan = rawPlan.map((f, idx) => (isObj(f) ? f : {
			id: `plan-${idx + 1}`,
			kind: 'plan',
			title: String(f),
			file: String(f),
			lever: 'Plan expand',
			source: 'fence-expand',
		}));

		let radar = det.radar || null;
		if (!radar) {
			const radarItems = [];
			if (Array.isArray(det.findings?.groups)) {
				for (const g of det.findings.groups.slice(0, 3)) {
					if (!isObj(g)) continue;
					radarItems.push({
						area: g.rootId || 'Finding cluster',
						category: g.stage || 'drift',
						detail: `${g.count || 1} finding(s) tracked`,
						hint: g.guardTarget || null,
					});
				}
			}
			const byHook = isObj(det.guardOpen?.byHook)
				? det.guardOpen.byHook
				: (isObj(streams.drift?.stoppedAutomatically?.byHook) ? streams.drift.stoppedAutomatically.byHook : null);
			if (byHook) {
				const topHooks = Object.entries(byHook).sort((a, b) => Number(b[1]) - Number(a[1])).slice(0, 3);
				for (const [hook, cnt] of topHooks) {
					radarItems.push({
						area: hook,
						category: 'guard',
						detail: `${cnt} automatic stop(s) recorded`,
					});
				}
			}
			radar = {
				stamp: radarItems.length > 0 ? 'Live' : 'Pending first audit',
				items: radarItems,
			};
		}

		const adaptedDetail = {
			...det,
			slipped,
			caught,
			plan,
			radar,
		};
		out.driftDetail = adaptedDetail;
		streams.driftDetail = adaptedDetail;
	}

	// 12. Tab 6 Scorecard adaptation (latestRun with spend + guardLatency fallback)
	if (isObj(streams.scorecard)) {
		const sc = streams.scorecard;
		let latestRun = isObj(sc.latestRun)
			? sc.latestRun
			: (isObj(out.latestRun) ? out.latestRun : (isObj(snap.summary?.latest) ? snap.summary.latest : null));
		if (!latestRun) {
			const spend = isObj(streams.agents?.spend) ? streams.agents.spend : null;
			const lat = isObj(snap.guardLatency) ? snap.guardLatency : null;
			const dr = isObj(streams.drift) ? streams.drift : null;
			if (spend || lat || dr) {
				latestRun = {
					apiUsd: Number.isFinite(spend?.apiUsdRun) ? spend.apiUsdRun : null,
					subEqUsd: Number.isFinite(spend?.subEqUsdRun) ? spend.subEqUsdRun : null,
					totalUsd: Number.isFinite(spend?.usdRun) ? spend.usdRun : null,
					hookP50: Number.isFinite(lat?.hookP50) ? lat.hookP50 : null,
					hookP95: Number.isFinite(lat?.hookP95) ? lat.hookP95 : null,
					exp: Number.isFinite(dr?.planExpansions?.count) ? dr.planExpansions.count : null,
					asks: Number.isFinite(dr?.ledgerCounts?.asks) ? dr.ledgerCounts.asks : null,
					airbags: Number.isFinite(dr?.stoppedAutomatically?.totalRows) ? dr.stoppedAutomatically.totalRows : null,
				};
			}
		}
		const adaptedScorecard = {
			...sc,
			latestRun,
			...(sc.cleanRun == null && typeof latestRun?.cleanRun === 'boolean' ? { cleanRun: latestRun.cleanRun } : {}),
			...(sc.stageGrades == null && isObj(snap.stageGrades) ? { stageGrades: snap.stageGrades } : {}),
		};
		streams.scorecard = adaptedScorecard;
		out.scorecard = adaptedScorecard;
		if (latestRun && !out.latestRun) out.latestRun = latestRun;
	}

	// 13. Tab 7 Memory adaptation (killState, hmacOk, drops, ringBytes, dream, shelf, rows -> events)
	if (isObj(snap.memory)) {
		const mem = snap.memory;
		const byLayer = isObj(mem.shelf?.byLayer) ? mem.shelf.byLayer : {};
		const rawShelf = isObj(mem.shelf) ? mem.shelf : {};
		const adaptedShelf = {
			...rawShelf,
			l0: Number.isFinite(rawShelf.l0) ? rawShelf.l0 : Number(byLayer.L0 || 0),
			l1: Number.isFinite(rawShelf.l1) ? rawShelf.l1 : Number(byLayer.L1 || 0),
			l1Cap: Number.isFinite(rawShelf.l1Cap) ? rawShelf.l1Cap : 32,
			l1BytesCap: Number.isFinite(rawShelf.l1BytesCap) ? rawShelf.l1BytesCap : 64 * 1024,
			l2Bytes: Number.isFinite(rawShelf.l2Bytes) ? rawShelf.l2Bytes : 0,
			l2CapBytes: Number.isFinite(rawShelf.l2CapBytes) ? rawShelf.l2CapBytes : 256 * 1024,
			l2Notes: Number.isFinite(rawShelf.l2Notes) ? rawShelf.l2Notes : Number(byLayer.L2 || 0),
			l3Sessions: Number.isFinite(rawShelf.l3Sessions) ? rawShelf.l3Sessions : (Number(byLayer.L3 || 0) > 0 ? 1 : 0),
			l3SessionsCap: Number.isFinite(rawShelf.l3SessionsCap) ? rawShelf.l3SessionsCap : 20,
			l3Notes: Number.isFinite(rawShelf.l3Notes) ? rawShelf.l3Notes : Number(byLayer.L3 || 0),
		};
		const events = Array.isArray(mem.events)
			? mem.events
			: (Array.isArray(mem.rows)
				? mem.rows.map((r, idx) => ({
					id: r.id || `mem-${idx + 1}`,
					kind: r.kind || 'mem:event',
					title: r.cardCue || r.cardId || r.reason || r.kind || 'Memory event',
					score: Number.isFinite(r.score) ? r.score : null,
					bytes: Number.isFinite(r.bytes) ? r.bytes : null,
					reason: r.reason || null,
					role: r.role || null,
					layer: r.layer || null,
					provider: r.adapter || r.provider || null,
					ago: relativeTimeLabel(r.at, nowMs),
				}))
				: []);
		out.memory = {
			...mem,
			killState: mem.killState || (mem.killed ? 'killed' : (mem.killMode && mem.killMode !== 'off' ? mem.killMode : 'armed')),
			hmacOk: typeof mem.hmacOk === 'boolean' ? mem.hmacOk : (Number(mem.totalRejected || 0) === 0),
			drops: Number.isFinite(mem.drops) ? mem.drops : Number(mem.totalRejected || 0),
			ringBytes: Number.isFinite(mem.ringBytes) ? mem.ringBytes : 0,
			ringCapBytes: Number.isFinite(mem.ringCapBytes) ? mem.ringCapBytes : 512 * 1024,
			dream: isObj(mem.dream) ? mem.dream : { merged: 0, pruned: 0, freedBytes: 0 },
			dreamingActive: Boolean(mem.dreamingActive),
			lastDreamAt: mem.lastDreamAt ?? null,
			shelf: adaptedShelf,
			events,
		};
	}

	// 14. Drawers: visuals & events
	if (!Array.isArray(out.visuals)) {
		const rawVis = Array.isArray(gap.prVisuals?.files)
			? gap.prVisuals.files
			: (Array.isArray(gap.prVisuals?.visuals) ? gap.prVisuals.visuals : []);
		out.visuals = rawVis
			.map((v) => {
				const p = typeof v === 'string' ? v : (v?.path || v?.name || '');
				if (!p) return null;
				return {
					path: p,
					label: (isObj(v) && v.label) ? v.label : p,
					alt: (isObj(v) && v.alt) ? v.alt : p,
				};
			})
			.filter(Boolean);
	}
	if (!Array.isArray(out.events)) {
		if (Array.isArray(snap.recentEvents) && snap.recentEvents.length > 0) {
			out.events = snap.recentEvents.slice(-200);
		} else if (Array.isArray(streams.build?.recentEvents) && streams.build.recentEvents.length > 0) {
			out.events = streams.build.recentEvents.slice(-200);
		} else {
			out.events = [];
		}
	}

	return out;
}

function renderDualPaneMemoryTab(snap, options) {
	const activeView = options.view === 'stream' ? 'stream' : 'rates';
	const ratesHtml = renderMemoryTab(snap, { ...options, view: 'rates' });
	const streamHtml = renderMemoryTab(snap, { ...options, view: 'stream' });
	const marker = '<div class="scroll-wrap"><div class="scroll-y">';
	const tail = '</div></div></div></section>';
	const extractInner = (html) => {
		const start = html.lastIndexOf(marker);
		const end = html.lastIndexOf(tail);
		if (start < 0 || end <= start) return null;
		return html.slice(start + marker.length, end);
	};
	const activeHtml = activeView === 'stream' ? streamHtml : ratesHtml;
	const ratesBody = extractInner(ratesHtml);
	const streamBody = extractInner(streamHtml);
	if (ratesBody === null || streamBody === null) return activeHtml;
	const splitAt = activeHtml.lastIndexOf(marker);
	const endAt = activeHtml.lastIndexOf(tail);
	const dualBody =
		`<div class="mem-pane${activeView === 'rates' ? '' : ' hidden'}" data-mem-pane="rates">${ratesBody}</div>` +
		`<div class="mem-pane${activeView === 'stream' ? '' : ' hidden'}" data-mem-pane="stream">${streamBody}</div>`;
	return activeHtml.slice(0, splitAt + marker.length) + dualBody + activeHtml.slice(endAt);
}

export function renderV270Html(snapshot, opts = {}) {
	const snap = adaptLiveSnapshot(snapshot);
	const options = isObj(opts) ? opts : {};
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
		renderPanelHost('memory', activeTab, renderDualPaneMemoryTab(snap, options)),
	].join('');

	const drawersHtml = [
		renderPrVisualsDrawer(snap, options),
		renderEventLogDrawer(snap, options),
		renderAgentFeedDrawer(snap, options),
	].join('');

	const boardClass = mode === 'dev' ? 'board is-dev' : 'board';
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
		`<main class="${boardClass}" data-active-tab="${activeTab}" data-mode="${mode}" data-snap-at="${escHtml(toAscii(snap.at || ''))}">` +
		topHalfHtml +
		tabBarHtml +
		'<div class="workspace">' +
		agentsRailHtml +
		`<div class="workspace-main">${panelsHtml}</div>` +
		drawersHtml +
		'</div>' +
		'</main>' +
		`<script>${V270_CLIENT_SCRIPT}</script>` +
		'</body>' +
		'</html>'
	);
}
