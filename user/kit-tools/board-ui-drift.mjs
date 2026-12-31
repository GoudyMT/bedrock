// V270-DASHBOARD (v2.7.0) Unit U7: Tab 5 Drift renderer with weakest-area radar.
// Pure ASCII, read-only HTML rendering, zero external URLs, zero mutation forms.

import { escHtml } from './board-ui-shell.mjs';

export const rollbackLatchPath = null;

const VALID_FILTERS = Object.freeze(['all', 'slipped', 'caught', 'plan']);
const BANNED_STATUS_RE = new RegExp('(?:agent\\s+)?expl' + 'oring', 'gi');

function toAscii(value) {
  return String(value ?? '').replace(/[^\x20-\x7E]/g, ' ');
}

function cleanText(value) {
  return toAscii(value).replace(BANNED_STATUS_RE, '').replace(/\s{2,}/g, ' ').trim();
}

function nonEmptyString(value) {
  if (typeof value !== 'string') return null;
  const cleaned = cleanText(value);
  return cleaned.length > 0 ? cleaned : null;
}

function normalizeFilter(value) {
  const f = typeof value === 'string' ? value.trim().toLowerCase() : 'all';
  return VALID_FILTERS.includes(f) ? f : 'all';
}

function normalizeKind(rawKind) {
  const k = String(rawKind ?? '').trim().toLowerCase();
  if (k === 'slipped' || k === 'slip' || k === 'finding' || k === 'ask') return 'slipped';
  if (k === 'caught' || k === 'blocked' || k === 'tripwire' || k === 'fence') return 'caught';
  if (k === 'plan' || k === 'expand' || k === 'expanded' || k === 'fence-expand') return 'plan';
  return 'slipped';
}

function normalizeRow(raw, fallbackKind, idx) {
  if (!raw || typeof raw !== 'object') {
    const title = nonEmptyString(typeof raw === 'string' ? raw : null);
    if (!title) return null;
    return {
      id: `${fallbackKind}-${idx + 1}`,
      kind: fallbackKind,
      title,
      stage: null,
      lever: fallbackKind === 'caught' ? 'Edit-fence' : (fallbackKind === 'plan' ? 'Plan expand' : 'Finding'),
      status: null,
      agent: null,
      guard: null,
      outcome: null,
      why: null,
      scope: null,
      source: null,
      rootId: null,
      repeatLabel: null,
      seenInLabel: null,
      guardTarget: null,
    };
  }

  const kind = raw.kind ? normalizeKind(raw.kind) : fallbackKind;
  const title =
    nonEmptyString(raw.title) ||
    nonEmptyString(raw.file) ||
    nonEmptyString(raw.path) ||
    nonEmptyString(raw.summary) ||
    nonEmptyString(raw.message) ||
    'Untitled item';

  const id = nonEmptyString(raw.id) || `${kind}-${idx + 1}`;
  return {
    id,
    kind,
    title,
    stage: nonEmptyString(raw.stage) || nonEmptyString(raw.unit),
    lever:
      nonEmptyString(raw.lever) ||
      nonEmptyString(raw.source) ||
      (kind === 'caught' ? 'Edit-fence' : (kind === 'plan' ? 'Plan expand' : 'Finding')),
    status: nonEmptyString(raw.status) || nonEmptyString(raw.closureStatus),
    agent: nonEmptyString(raw.agent),
    guard: nonEmptyString(raw.guard),
    outcome: nonEmptyString(raw.outcome),
    why: nonEmptyString(raw.why) || nonEmptyString(raw.reason),
    scope: nonEmptyString(raw.scope),
    source: nonEmptyString(raw.source),
    rootId: nonEmptyString(raw.rootId),
    repeatLabel: nonEmptyString(raw.repeatLabel),
    seenInLabel: nonEmptyString(raw.seenInLabel),
    guardTarget: nonEmptyString(raw.guardTarget),
  };
}

function collectDriftRows(snapshot) {
  const drift = snapshot?.streams?.drift && typeof snapshot.streams.drift === 'object'
    ? snapshot.streams.drift
    : {};
  const detail = snapshot?.streams?.driftDetail;

  const slipped = [];
  const caught = [];
  const plan = [];

  const pushTo = (kind, arr) => {
    if (!Array.isArray(arr)) return;
    for (let i = 0; i < arr.length; i += 1) {
      const row = normalizeRow(arr[i], kind, i);
      if (!row) continue;
      if (row.kind === 'caught') caught.push(row);
      else if (row.kind === 'plan') plan.push(row);
      else slipped.push(row);
    }
  };

  if (Array.isArray(detail)) {
    pushTo('slipped', detail);
  } else if (detail && typeof detail === 'object') {
    if (Array.isArray(detail.items)) pushTo('slipped', detail.items);
    pushTo('slipped', detail.slipped);
    pushTo('caught', detail.caught);
    pushTo('plan', detail.plan);
    pushTo('plan', detail.expandedFiles);
  } else {
    if (Array.isArray(drift.items)) pushTo('slipped', drift.items);
    pushTo('slipped', drift.slipped);
    pushTo('caught', drift.caught);
    pushTo('plan', drift.plan);
    pushTo('plan', drift.expandedFiles);
  }

  return { slipped, caught, plan, all: [...slipped, ...caught, ...plan] };
}

function collectRadar(snapshot, opts) {
  const detail = snapshot?.streams?.driftDetail && typeof snapshot.streams.driftDetail === 'object'
    ? snapshot.streams.driftDetail
    : {};
  const drift = snapshot?.streams?.drift && typeof snapshot.streams.drift === 'object'
    ? snapshot.streams.drift
    : {};

  const rawRadar = opts.radar ?? detail.radar ?? drift.radar ?? snapshot?.streams?.radar ?? null;
  const rawAreas =
    opts.weakAreas ??
    detail.weakAreas ??
    drift.weakAreas ??
    snapshot?.streams?.weakAreas ??
    (rawRadar && Array.isArray(rawRadar.items) ? rawRadar.items : null) ??
    (rawRadar && Array.isArray(rawRadar.weakAreas) ? rawRadar.weakAreas : null);

  const items = Array.isArray(rawAreas)
    ? rawAreas
        .filter((item) => item && typeof item === 'object')
        .map((item) => ({
          area: nonEmptyString(item.area) || nonEmptyString(item.name) || 'Area',
          category: nonEmptyString(item.category),
          detail: nonEmptyString(item.detail) || nonEmptyString(item.summary) || '',
          tag: nonEmptyString(item.hint)
            ? `Hint: ${cleanText(item.hint)}`
            : (nonEmptyString(item.target) ? `Target: ${cleanText(item.target)}` : null),
        }))
    : [];

  const updatedLabel =
    rawRadar && typeof rawRadar === 'object' ? nonEmptyString(rawRadar.stamp) || nonEmptyString(rawRadar.updatedLabel) : null;

  return { items, updatedLabel };
}

function renderHeader(snapshot) {
  const pr = snapshot?.pr && typeof snapshot.pr === 'object' ? snapshot.pr : {};
  const prNum = pr.number ?? snapshot?.streams?.ci?.prNumber ?? null;
  const branch = nonEmptyString(snapshot?.branch) || nonEmptyString(snapshot?.git?.branch);

  if (typeof prNum === 'number' && Number.isFinite(prNum) && prNum > 0) {
    const title = nonEmptyString(pr.title);
    const base = nonEmptyString(pr.base);
    const left = title ? `PR #${Math.floor(prNum)} ${title}` : `PR #${Math.floor(prNum)}`;
    const right = base ? `Base ${base}` : (branch || '');
    return (
      '<div class="col-h">' +
      `<span>${escHtml(left)}</span>` +
      (right ? `<span class="num">${escHtml(right)}</span>` : '') +
      '</div>'
    );
  }

  const label = branch || 'No active branch';
  return (
    '<div class="col-h">' +
    `<span class="mono">${escHtml(label)}</span>` +
    '<span class="num">No PR open</span>' +
    '</div>'
  );
}

function statusBadgeForRow(row) {
  if (row.kind === 'caught') {
    return '<span style="color:var(--green);">&#10003; </span><span class="drift-kind-lbl" style="color:var(--green);">Caught</span>';
  }
  if (row.kind === 'plan') {
    return '<span class="drift-kind-lbl" style="color:var(--muted);">Plan</span>';
  }

  const st = (row.status || '').toLowerCase();
  if (st === 'regressed') {
    return '<span class="ex-badge red">Regressed</span>';
  }
  if (st === 'tracked') {
    return '<span class="ex-badge blue">Tracked</span>';
  }
  if (st === 'verified') {
    return '<span class="ex-badge green">Verified</span>';
  }
  if (row.repeatLabel) {
    return `<span class="ex-badge red">${escHtml(row.repeatLabel)}</span>`;
  }
  if (st === 'open') {
    return '<span class="ex-badge gold">Open</span>';
  }
  return '<span class="drift-kind-lbl" style="color:var(--gold);">Slipped</span>';
}

function leverColor(kind, status) {
  if (kind === 'caught') return 'var(--green)';
  if (kind === 'plan') return 'var(--muted)';
  const st = (status || '').toLowerCase();
  if (st === 'regressed') return 'var(--red)';
  if (st === 'tracked') return 'var(--blue)';
  return 'var(--gold)';
}

function renderExpCell(label, value, opts = {}) {
  const cls = opts.mono ? ' class="mono"' : '';
  const col = opts.warn ? 'var(--gold)' : 'var(--ink)';
  return `<div>${label}<strong${cls} style="display:block;color:${col};font-weight:500;margin-top:1px;">${escHtml(value)}</strong></div>`;
}

function renderExpandedDetails(row, isExp) {
  const cells = [];

  if (row.kind === 'slipped') {
    if (row.status) {
      cells.push(renderExpCell('Closure status', row.status));
    }
    if (row.repeatLabel) {
      cells.push(renderExpCell('Repeat', row.repeatLabel));
    }
    if (row.seenInLabel) {
      cells.push(renderExpCell('Recurrence', row.seenInLabel));
    }
    if (row.rootId) {
      cells.push(renderExpCell('Root ID', row.rootId, { mono: true }));
    }
    if (row.guardTarget) {
      cells.push(renderExpCell('Guard target', row.guardTarget, { warn: row.guardTarget.startsWith('Needs') }));
    }
    if (cells.length === 0) {
      cells.push(renderExpCell('Source', row.lever || 'Finding'));
    }
  } else if (row.kind === 'caught') {
    if (row.agent) cells.push(renderExpCell('Agent', row.agent));
    if (row.guard) cells.push(renderExpCell('Guard', row.guard));
    if (row.outcome) cells.push(renderExpCell('Outcome', row.outcome));
    if (row.rootId) cells.push(renderExpCell('Root ID', row.rootId, { mono: true }));
    if (row.guardTarget) cells.push(renderExpCell('Guard target', row.guardTarget));
    if (cells.length === 0) {
      cells.push(renderExpCell('Outcome', 'Stopped automatically'));
    }
  } else {
    if (row.why) cells.push(renderExpCell('Why expanded', row.why));
    if (row.scope) cells.push(renderExpCell('Scope', row.scope));
    if (row.source) cells.push(renderExpCell('Source', row.source));
    if (row.rootId) cells.push(renderExpCell('Root ID', row.rootId, { mono: true }));
    if (row.guardTarget) cells.push(renderExpCell('Guard target', row.guardTarget));
    if (cells.length === 0) {
      cells.push(renderExpCell('Source', 'fence-expand event'));
    }
  }

  const hiddenAttr = isExp ? '' : ' hidden';
  return (
    `<div class="d-exp"${hiddenAttr}>` +
    `<div style="display:grid;grid-template-columns:repeat(3,minmax(0,1fr));gap:8px;font-size:8px;color:var(--dim);">${cells.join('')}</div>` +
    '</div>'
  );
}

function renderDriftRows(rows, activeFilter, expandedRowId) {
  const visible = activeFilter === 'all'
    ? rows.all
    : rows.all.filter((row) => row.kind === activeFilter);

  if (visible.length === 0) {
    return '<div class="drift-empty">No drift items recorded for this view yet.</div>';
  }

  return visible.map((row) => {
    const isExp = expandedRowId !== null && expandedRowId === row.id;
    const rowCls = isExp ? 'd-row is-exp' : 'd-row';
    const badge = statusBadgeForRow(row);
    const stageText = row.stage ? escHtml(row.stage) : '';
    const leverCol = leverColor(row.kind, row.status);
    const expHtml = renderExpandedDetails(row, isExp);

    return (
      `<button type="button" class="${rowCls}" data-drift-row="${escHtml(row.id)}" data-drift-cat="${escHtml(row.kind)}" aria-expanded="${isExp ? 'true' : 'false'}">` +
      '<div class="d-main" style="display:grid;grid-template-columns:62px minmax(0,1fr) 44px 72px;align-items:center;gap:7px;font-size:8.8px;">' +
      `<span>${badge}</span>` +
      `<span class="d-title" style="white-space:nowrap;overflow:hidden;text-overflow:ellipsis;">${escHtml(row.title)}</span>` +
      `<span class="d-stage" style="text-align:right;">${stageText}</span>` +
      `<span class="d-lever" style="color:${leverCol};text-align:right;font-weight:500;">${escHtml(row.lever || '')}</span>` +
      '</div>' +
      expHtml +
      '</button>'
    );
  }).join('');
}

function renderRadarFooter(radar, opts) {
  const isKitRepo = opts.isKitRepo !== false;
  if (radar.items.length === 0 && !isKitRepo) {
    return '';
  }

  const stampText = radar.updatedLabel || (radar.items.length > 0 ? 'Cached' : 'Pending first audit');

  let bodyHtml;
  if (radar.items.length > 0) {
    bodyHtml = radar.items.map((item, idx) => {
      const cat = item.category ? ` (${escHtml(item.category)})` : '';
      const tag = item.tag ? `<span class="radar-tag">${escHtml(item.tag)}</span>` : '';
      return (
        '<div class="radar-row">' +
        `<span><strong class="radar-area">${escHtml(idx + 1)}. ${escHtml(item.area)}${cat}:</strong> ${escHtml(item.detail)}</span>` +
        tag +
        '</div>'
      );
    }).join('');
  } else {
    bodyHtml =
      '<div class="radar-empty">' +
      '<strong>Not measured yet.</strong> No audit rows recorded; runs in the background so snapshots never block.' +
      '</div>';
  }

  return (
    '<div class="radar-bar" data-radar="weak-areas">' +
    '<div class="radar-top">' +
    '<span class="radar-title">Weakest-area radar (#221-P11)</span>' +
    `<span class="radar-stamp num">${escHtml(stampText)}</span>` +
    '</div>' +
    `<div class="radar-body">${bodyHtml}</div>` +
    '</div>'
  );
}

/**
 * Renders Tab 5 (Drift) main panel HTML with 3 disjoint filter cards,
 * a single All (N) reset control, inline-expandable rows, and the
 * Kit-only #221-P11 Weakest-area radar footer.
 *
 * @param {any} snapshot
 * @param {object} [opts]
 * @returns {string}
 */
export function renderDriftTab(snapshot, opts = {}) {
  const rows = collectDriftRows(snapshot);
  const slippedCount = rows.slipped.length;
  const caughtCount = rows.caught.length;
  const planCount = rows.plan.length;
  const totalCount = slippedCount + caughtCount + planCount;

  const activeFilter = normalizeFilter(opts.filter);
  const expandedRowId = nonEmptyString(opts.expandedRowId);
  const radar = collectRadar(snapshot, opts);

  const slippedLabel = slippedCount === 1 ? '1 item' : `${slippedCount} items`;
  const caughtLabel = `${caughtCount} caught`;
  const planLabel = planCount === 1 ? '1 file' : `${planCount} files`;

  const cardClass = (key) => (activeFilter === key ? 'stat-btn is-on' : 'stat-btn');
  const cardPressed = (key) => (activeFilter === key ? 'true' : 'false');

  return [
    '<section class="col-box drift-panel" data-tab-panel="drift" aria-label="Drift">',
    renderHeader(snapshot),
    '<div class="top-strip" role="group" aria-label="Drift categories">',
    `  <button type="button" class="${cardClass('slipped')}" data-drift-filter="slipped" aria-pressed="${cardPressed('slipped')}">`,
    '    <div class="st-k">Slipped through</div>',
    `    <div class="st-v num" style="color:${slippedCount > 0 ? 'var(--gold)' : 'var(--ink)'};">${escHtml(slippedLabel)}</div>`,
    '  </button>',
    `  <button type="button" class="${cardClass('caught')}" data-drift-filter="caught" aria-pressed="${cardPressed('caught')}">`,
    '    <div class="st-k">Stopped automatically</div>',
    `    <div class="st-v num" style="color:${caughtCount > 0 ? 'var(--green)' : 'var(--ink)'};">${escHtml(caughtLabel)}</div>`,
    '  </button>',
    `  <button type="button" class="${cardClass('plan')}" data-drift-filter="plan" aria-pressed="${cardPressed('plan')}">`,
    '    <div class="st-k">Plan expansions</div>',
    `    <div class="st-v num">${escHtml(planLabel)}</div>`,
    '  </button>',
    '</div>',
    '<div class="scroll-wrap">',
    '  <div class="scroll-y">',
    '    <div class="ledger-box">',
    '      <div class="ledger-head">',
    '        <span>What to tighten next</span>',
    `        <button type="button" class="f-btn${activeFilter === 'all' ? ' is-on' : ''}" data-drift-filter="all" aria-pressed="${cardPressed('all')}">All (${escHtml(totalCount)})</button>`,
    '      </div>',
    `      <div class="drift-rows">${renderDriftRows(rows, activeFilter, expandedRowId)}</div>`,
    '    </div>',
    renderRadarFooter(radar, opts),
    '  </div>',
    '</div>',
    '</section>',
  ].filter(Boolean).join('\n');
}
