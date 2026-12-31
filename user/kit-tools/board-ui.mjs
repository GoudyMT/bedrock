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

function adaptLiveSnapshot(raw) {
	const snap = raw && typeof raw === 'object' ? raw : {};
	const streams = snap.streams && typeof snap.streams === 'object' ? snap.streams : {};
	const out = { ...snap };

	// 1. Branch & stage progression
	if (!out.branch) {
		out.branch = snap.summary?.branch || streams.build?.branch || 'main';
	}
	const stageGrades = streams.scorecard?.stageGrades || null;
	const pill = stageGrades?.topBarPill || null;
	if (!out.activeStage && pill?.activeStage) {
		out.activeStage = String(pill.activeStage).toLowerCase();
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

	// 2. Agents rail (from streams.agents.activeLeases + streams.agents.agents)
	if (!Array.isArray(out.agents) && streams.agents && typeof streams.agents === 'object') {
		const merged = [];
		const seenIds = new Set();
		const leases = Array.isArray(streams.agents.activeLeases) ? streams.agents.activeLeases : [];
		for (const lease of leases) {
			if (!lease || typeof lease !== 'object') continue;
			const id = String(lease.id || `${lease.role || 'agent'}:${lease.unit || merged.length + 1}`);
			if (seenIds.has(id)) continue;
			seenIds.add(id);
			const expMs = lease.expiresAt ? Date.parse(lease.expiresAt) : NaN;
			const ttlSec = Number.isFinite(expMs) ? Math.max(0, Math.round((expMs - Date.now()) / 1000)) : null;
			merged.push({
				id,
				name: lease.role ? `${lease.role} (${lease.unit || 'active'})` : id,
				role: lease.role || 'agent',
				status: 'active',
				cacheHitPct: null,
				contextPct: null,
				cacheTtlSec: ttlSec,
				task: lease.unit ? `Unit ${lease.unit}` : '',
			});
		}
		const streamAgents = Array.isArray(streams.agents.agents) ? streams.agents.agents : [];
		for (const ag of streamAgents) {
			if (!ag || typeof ag !== 'object') continue;
			const id = String(ag.id || `${ag.role || 'agent'}:${ag.unit || merged.length + 1}`);
			if (seenIds.has(id)) continue;
			seenIds.add(id);
			merged.push({
				id,
				name: ag.name || (ag.role ? `${ag.role} (${ag.unit || 'task'})` : id),
				role: ag.role || 'agent',
				status: ag.status || 'active',
				cacheHitPct: typeof ag.cacheHitPct === 'number' ? ag.cacheHitPct : null,
				contextPct: typeof ag.contextPct === 'number' ? ag.contextPct : null,
				cacheTtlSec: typeof ag.cacheExpiresMs === 'number' ? Math.max(0, Math.round(ag.cacheExpiresMs / 1000)) : null,
				tier: ag.tier || null,
				task: ag.task || (ag.unit ? `Unit ${ag.unit}` : ''),
			});
		}
		if (merged.length > 0) out.agents = merged;
	}

	// 3. Build lanes (convert live streams.build.lanes { lane, units: number, files, status } + recentEvents into unit cards)
	if (!Array.isArray(out.lanes) && streams.build && typeof streams.build === 'object') {
		const rawLanes = Array.isArray(streams.build.lanes) ? streams.build.lanes : [];
		const recentEvs = Array.isArray(streams.build.recentEvents) ? streams.build.recentEvents : [];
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
			if (rl && typeof rl === 'object') {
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

	// 4. Top-half KPIs from live scorecard, spend, and drift streams
	if (!out.kpis || typeof out.kpis !== 'object') {
		const kpis = {};
		const sc = streams.scorecard || null;
		const runs = Array.isArray(sc?.recentBuilds) ? sc.recentBuilds : (Array.isArray(snap.summary?.runs) ? snap.summary.runs : []);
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
		}
		const spend = streams.agents?.spend || null;
		if (spend && typeof spend.usdRun === 'number' && Number.isFinite(spend.usdRun)) {
			const costPts = runs.map((r) => Number(((r?.apiUsd || 0) + (r?.subEqUsd || 0)).toFixed(2))).filter((n) => n > 0);
			kpis.cost = {
				value: `$${spend.usdRun.toFixed(2)}`,
				sub: `${spend.runSpawns || 0} spawns`,
				delta: '$0 K198',
				tone: 'neutral',
				points: costPts.length > 0 ? costPts : [spend.usdRun],
			};
		}
		const dr = streams.drift || null;
		if (dr && typeof dr === 'object') {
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

	// 5. Health pills & asks
	if (!out.health || typeof out.health !== 'object') {
		const mem = snap.memory && typeof snap.memory === 'object' ? snap.memory : null;
		const memState = mem?.killed ? 'killed' : (mem?.streamFault ? 'watch' : 'active');
		const memSub = mem?.shelf?.totalCards
			? `${mem.shelf.totalCards} cards, ${mem.totalVerified || 0} events`
			: (mem?.totalVerified ? `${mem.totalVerified} verified events` : 'Ready');
		out.health = {
			memory: { state: memState, sub: memSub },
		};
	}
	if (!Array.isArray(out.asks) && Array.isArray(snap.gapTelemetry?.needsYou?.items)) {
		out.asks = snap.gapTelemetry.needsYou.items;
	}

	return out;
}

export function renderV270Html(snapshot, opts = {}) {
	const snap = adaptLiveSnapshot(snapshot);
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
