const MAX_EVENTS = 200;
const MAX_FEED_ITEMS = 200;
const SAFE_SVG_RE = /^[A-Za-z0-9._/-]+\.svg$/;
const UNSAFE_SCHEME_RE = /(?:https?|data|javascript):/i;

/**
 * Pure local HTML escaper so this Wave-1 module stays dependency-free.
 * @param {unknown} value
 * @returns {string}
 */
function escHtml(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

/**
 * Strict allowlist validator for repo-relative SVG paths served via /api/visuals/.
 * @param {unknown} relPath
 * @returns {boolean}
 */
export function isSafeVisualPath(relPath) {
  if (typeof relPath !== 'string' || relPath.length === 0) return false;
  if (relPath.startsWith('/')) return false;
  if (relPath.includes('\\')) return false;
  if (relPath.includes('..')) return false;
  if (relPath.includes('//')) return false;
  if (relPath.includes('?') || relPath.includes('#')) return false;
  if (UNSAFE_SCHEME_RE.test(relPath)) return false;
  return SAFE_SVG_RE.test(relPath);
}

/**
 * PR & visuals stays locked during Build and Sweep, unlocking from CI onward.
 * @param {any} snapshot
 * @param {string} [activeTab]
 * @returns {boolean}
 */
export function isPrVisualsUnlocked(snapshot, activeTab = '') {
  const stage = String(snapshot?.stage || snapshot?.currentStage || activeTab || '').toLowerCase();
  if (stage === 'build' || stage === 'sweep') return false;
  if (stage === 'ci' || stage === 'release' || stage === 'done' || stage === 'postmerge') {
    return true;
  }
  return Boolean(snapshot?.pr?.number || snapshot?.streams?.ci?.prNumber);
}

function getAgentFeed(snapshot) {
  const raw = snapshot?.streams?.agentFeed ?? snapshot?.agentFeed ?? null;
  if (!raw || typeof raw !== 'object') return { items: [] };
  if (Array.isArray(raw)) return { items: raw };
  const items = Array.isArray(raw.items)
    ? raw.items
    : (Array.isArray(raw.messages) ? raw.messages : []);
  return { ...raw, items };
}

function getEvents(snapshot, opts = {}) {
  const candidate = opts.events ?? snapshot?.events ?? snapshot?.eventLog ?? snapshot?.streams?.events;
  return Array.isArray(candidate) ? candidate : [];
}

function isUrgentItem(item) {
  if (!item || typeof item !== 'object') return false;
  return item.urgent === true || item.cls === 'C2' || item.priority === 'urgent';
}

function isDecisionItem(item) {
  if (!item || typeof item !== 'object') return false;
  return item.decisionState === 'open' || item.kind === 'decision' || item.cls === 'C1';
}

function countOpenDecisions(feed) {
  if (typeof feed.openDecisionsCount === 'number' && Number.isFinite(feed.openDecisionsCount)) {
    return Math.max(0, Math.floor(feed.openDecisionsCount));
  }
  let count = 0;
  for (const item of feed.items) {
    if (item && item.decisionState === 'open') count += 1;
  }
  return count;
}

/**
 * Renders the compact right-edge tab bar buttons that open the overlay drawers.
 * @param {any} snapshot
 * @param {string} [activeTab]
 * @param {object} [opts]
 * @returns {string}
 */
export function renderDrawerButtons(snapshot, activeTab = 'build', opts = {}) {
  const unlocked = isPrVisualsUnlocked(snapshot, activeTab);
  const events = getEvents(snapshot, opts);
  const rawCount = typeof opts.eventCount === 'number' ? opts.eventCount : events.length;
  const eventCount = Math.max(0, Math.min(MAX_EVENTS, Math.floor(Number(rawCount) || 0)));
  const feed = getAgentFeed(snapshot);
  const openDecisionsCount = countOpenDecisions(feed);

  const prAttrs = unlocked
    ? 'class="drawer-tab-btn" data-drawer-open="pr-visuals"'
    : 'class="drawer-tab-btn is-locked" data-drawer-open="pr-visuals" disabled aria-disabled="true"';

  const badgeHtml = openDecisionsCount > 0
    ? ` <span class="drawer-badge num">${escHtml(openDecisionsCount)}</span>`
    : '';

  return [
    '<div class="drawer-tabs" role="group" aria-label="Overlay drawers">',
    `  <button type="button" ${prAttrs}>PR &amp; visuals</button>`,
    `  <button type="button" class="drawer-tab-btn" data-drawer-open="event-log">Event log (${escHtml(eventCount)})</button>`,
    `  <button type="button" class="drawer-tab-btn" data-drawer-open="agent-feed" aria-label="Agent feed and decisions">Agent feed${badgeHtml}</button>`,
    '</div>',
  ].join('\n');
}

function normalizeVisualItems(snapshot, opts = {}) {
  const raw = opts.visuals ?? snapshot?.visuals ?? snapshot?.pr?.visuals ?? snapshot?.streams?.ci?.visuals;
  if (!Array.isArray(raw)) return [];
  const safe = [];
  for (const entry of raw) {
    const relPath = typeof entry === 'string' ? entry : entry?.path;
    if (!isSafeVisualPath(relPath)) continue;
    const label = typeof entry === 'object' && entry?.label ? String(entry.label) : relPath;
    const alt = typeof entry === 'object' && entry?.alt ? String(entry.alt) : label;
    safe.push({ path: relPath, label, alt });
  }
  return safe;
}

/**
 * Renders the 0 px shift right-edge PR & visuals overlay drawer.
 * @param {any} snapshot
 * @param {object} [opts]
 * @returns {string}
 */
export function renderPrVisualsDrawer(snapshot, opts = {}) {
  const pr = snapshot?.pr || snapshot?.streams?.ci?.pr || {};
  const prNum = pr.number ?? snapshot?.streams?.ci?.prNumber ?? null;
  const prTitle = pr.title ? escHtml(pr.title) : 'No pull request open yet';
  const prState = pr.state ? escHtml(pr.state) : 'pending';
  const prHead = pr.headSha ? escHtml(String(pr.headSha).slice(0, 12)) : 'not measured';
  const generating = Boolean(
    opts.generating || snapshot?.visualsGenerating || pr.visualsGenerating
  );
  const visuals = normalizeVisualItems(snapshot, opts);

  let bodyHtml;
  if (visuals.length > 0) {
    const cards = visuals.map((item) => (
      `<figure class="visual-card">` +
      `<img src="/api/visuals/${escHtml(item.path)}" loading="lazy" alt="${escHtml(item.alt)}">` +
      `<figcaption>${escHtml(item.label)}</figcaption>` +
      `</figure>`
    ));
    if (generating) {
      cards.push('<div class="visual-skeleton" data-skeleton="pr-visuals" aria-busy="true">Generating visuals...</div>');
    }
    bodyHtml = `<div class="visual-grid">${cards.join('')}</div>`;
  } else if (generating) {
    bodyHtml = '<div class="visual-skeleton" data-skeleton="pr-visuals" aria-busy="true">Generating visuals...</div>';
  } else {
    bodyHtml = '<div class="drawer-empty">No visuals attached yet.</div>';
  }

  const prLabel = prNum !== null && prNum !== undefined ? `PR #${escHtml(prNum)}` : 'PR pending';

  return [
    '<div class="drawer-scrim" data-drawer-backdrop="pr-visuals" aria-hidden="true"></div>',
    '<aside class="overlay-drawer pr-visuals-drawer" data-drawer="pr-visuals" role="dialog" aria-modal="false" aria-label="PR and visuals" data-close-on="escape backdrop">',
    '  <div class="drawer-head">',
    '    <div>',
    '      <div class="drawer-title">PR &amp; visuals</div>',
    '      <div class="drawer-sub">Read-only pull request metadata and local SVG diagrams</div>',
    '    </div>',
    '    <button type="button" class="drawer-close" data-drawer-close="pr-visuals" aria-label="Close PR and visuals drawer">Close</button>',
    '  </div>',
    '  <div class="drawer-meta">',
    `    <div class="meta-row"><span>Pull request</span><strong class="num">${prLabel}</strong></div>`,
    `    <div class="meta-row"><span>Title</span><strong>${prTitle}</strong></div>`,
    `    <div class="meta-row"><span>State</span><strong>${prState}</strong></div>`,
    `    <div class="meta-row"><span>Head</span><strong class="num">${prHead}</strong></div>`,
    '  </div>',
    `  <div class="drawer-body">${bodyHtml}</div>`,
    '  <div class="drawer-foot">Read-only overlay (GET only, click outside or Esc)</div>',
    '</aside>',
  ].join('\n');
}

/**
 * Renders the 0 px shift right-edge bounded Event log overlay drawer.
 * @param {any} snapshot
 * @param {object} [opts]
 * @returns {string}
 */
export function renderEventLogDrawer(snapshot, opts = {}) {
  const allEvents = getEvents(snapshot, opts);
  const bounded = allEvents.slice(-MAX_EVENTS).reverse();
  const countLabel = `Showing ${bounded.length} of ${allEvents.length}`;

  const bodyHtml = bounded.length === 0
    ? '<div class="drawer-empty">No events recorded yet.</div>'
    : bounded.map((ev) => {
      const at = escHtml(ev?.at ?? ev?.ts ?? ev?.time ?? '');
      const kind = escHtml(ev?.kind ?? ev?.type ?? 'event');
      const detail = escHtml(ev?.detail ?? ev?.message ?? ev?.summary ?? '');
      return (
        '<div class="ev-row">' +
        `<span class="ev-at num">${at}</span>` +
        `<span class="ev-kind">${kind}</span>` +
        `<span class="ev-detail">${detail}</span>` +
        '</div>'
      );
    }).join('\n');

  return [
    '<div class="drawer-scrim" data-drawer-backdrop="event-log" aria-hidden="true"></div>',
    '<aside class="overlay-drawer event-log-drawer" data-drawer="event-log" role="dialog" aria-modal="false" aria-label="Event log" data-close-on="escape backdrop">',
    '  <div class="drawer-head">',
    '    <div>',
    '      <div class="drawer-title">Event log</div>',
    `      <div class="drawer-sub num">${escHtml(countLabel)}</div>`,
    '    </div>',
    '    <button type="button" class="drawer-close" data-drawer-close="event-log" aria-label="Close event log drawer">Close</button>',
    '  </div>',
    `  <div class="drawer-body scroll-y">${bodyHtml}</div>`,
    '  <div class="drawer-foot">Read-only log (capped at 200 entries, click outside or Esc)</div>',
    '</aside>',
  ].join('\n');
}

/**
 * Renders the #242 read-only Agent feed & decisions overlay drawer.
 * @param {any} snapshot
 * @param {object} [opts]
 * @returns {string}
 */
export function renderAgentFeedDrawer(snapshot, opts = {}) {
  const feed = getAgentFeed(snapshot);
  const activeFilter = opts.filter === 'all' ? 'all' : 'decisions';
  const boundedItems = feed.items.slice(0, MAX_FEED_ITEMS);
  const openDecisionsCount = countOpenDecisions(feed);
  const urgentCount = boundedItems.filter(isUrgentItem).length;
  const seqText = typeof feed.seq === 'number' && Number.isFinite(feed.seq)
    ? `seq #${Math.floor(feed.seq)}`
    : 'seq --';

  let alertHtml = '';
  if (feed.symlinkBlocked || feed.readError) {
    const alertMsg = feed.readError
      ? String(feed.readError)
      : 'Agent feed path blocked by symlink guard.';
    alertHtml = `<div class="feed-alert" role="alert" data-feed-alert="true">${escHtml(alertMsg)}</div>`;
  }

  const visibleItems = activeFilter === 'all'
    ? boundedItems
    : boundedItems.filter((item) => isUrgentItem(item) || isDecisionItem(item));

  const rowsHtml = visibleItems.length === 0
    ? '<div class="drawer-empty">No matching agent feed messages yet.</div>'
    : visibleItems.map((item) => {
      const from = escHtml(item?.from ?? 'unknown');
      const to = escHtml(item?.to ?? 'unknown');
      const ago = escHtml(item?.at ?? item?.ago ?? item?.timestamp ?? '');
      const groupKey = escHtml(item?.groupKey ?? item?.key ?? '');
      const summary = escHtml(item?.summary ?? item?.msg ?? item?.message ?? '');
      const badges = [];
      if (isUrgentItem(item)) {
        badges.push('<span class="ex-badge red">Urgent</span>');
      }
      if (item?.decisionState === 'open') {
        badges.push('<span class="ex-badge amber">Open decision</span>');
      }
      const badgeStr = badges.length > 0 ? `<span class="feed-badges">${badges.join('')}</span>` : '';
      return [
        '<div class="feed-row">',
        `  <div class="feed-row-top"><span class="feed-route">${from} -&gt; ${to}</span><span class="feed-at num">${ago}</span></div>`,
        `  <div class="feed-row-meta"><span class="feed-key num">${groupKey}</span>${badgeStr}</div>`,
        `  <div class="feed-summary">${summary}</div>`,
        '</div>',
      ].join('\n');
    }).join('\n');

  const decOn = activeFilter === 'decisions' ? ' is-on' : '';
  const allOn = activeFilter === 'all' ? ' is-on' : '';

  return [
    '<div class="drawer-scrim" data-drawer-backdrop="agent-feed" aria-hidden="true"></div>',
    '<aside class="overlay-drawer feed-drawer" data-drawer="agent-feed" role="dialog" aria-modal="false" aria-label="Agent feed and decisions" data-close-on="escape backdrop">',
    '  <div class="drawer-head">',
    '    <div>',
    '      <div class="drawer-title">Agent feed &amp; decisions</div>',
    '      <div class="drawer-sub">Read-only view of hub-to-agent messages (cursor synced, 0 edits)</div>',
    '    </div>',
    `    <span class="num drawer-seq">${escHtml(seqText)}</span>`,
    '    <button type="button" class="drawer-close" data-drawer-close="agent-feed" aria-label="Close agent feed drawer">Close</button>',
    '  </div>',
    '  <div class="fd-summary">',
    `    <div class="fd-stat"><span>Urgent waiting</span><strong class="num">${escHtml(urgentCount)} open</strong></div>`,
    `    <div class="fd-stat"><span>Open decisions</span><strong class="num">${escHtml(openDecisionsCount)} open</strong></div>`,
    `    <div class="fd-stat"><span>Total loaded</span><strong class="num">${escHtml(boundedItems.length)}</strong></div>`,
    '  </div>',
    '  <div class="fd-filters">',
    '    <div class="fd-tabs" role="group" aria-label="Filter agent feed">',
    `      <button type="button" class="f-btn${decOn}" data-flt="decisions" aria-pressed="${activeFilter === 'decisions'}">Decisions &amp; urgent</button>`,
    `      <button type="button" class="f-btn${allOn}" data-flt="all" aria-pressed="${activeFilter === 'all'}">All messages</button>`,
    '    </div>',
    '  </div>',
    alertHtml,
    `  <div class="drawer-body scroll-y" id="busRows">${rowsHtml}</div>`,
    '  <div class="drawer-foot">Read-only bus (GET only, click outside or Esc)</div>',
    '</aside>',
  ].filter(Boolean).join('\n');
}
