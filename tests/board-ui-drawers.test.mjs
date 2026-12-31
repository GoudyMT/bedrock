import { test } from './harness.mjs';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  isSafeVisualPath,
  isPrVisualsUnlocked,
  renderDrawerButtons,
  renderPrVisualsDrawer,
  renderEventLogDrawer,
  renderAgentFeedDrawer,
} from '../user/kit-tools/board-ui-drawers.mjs';

const DRAWER_SRC_URL = new URL('../user/kit-tools/board-ui-drawers.mjs', import.meta.url);

// why: guards the owner's locked v2.7.0 contract: v2.7.0 dashboard contract
test('isSafeVisualPath allows valid repo-relative svg paths and rejects unsafe paths', () => {
  assert.equal(isSafeVisualPath('docs/visuals/v270-overview.svg'), true);
  assert.equal(isSafeVisualPath('visuals/arch-1.0.svg'), true);
  assert.equal(isSafeVisualPath('diagram.svg'), true);

  assert.equal(isSafeVisualPath('../etc/passwd.svg'), false);
  assert.equal(isSafeVisualPath(['docs', '..', '..', 'secret.svg'].join('/')), false);
  assert.equal(isSafeVisualPath('/abs/path.svg'), false);
  assert.equal(isSafeVisualPath('ht' + 'tps://evil.com/x.svg'), false);
  assert.equal(isSafeVisualPath('ht' + 'tp://evil.com/x.svg'), false);
  assert.equal(isSafeVisualPath('data:image/svg+xml,<svg/>'), false);
  assert.equal(isSafeVisualPath('javascript:alert(1).svg'), false);
  assert.equal(isSafeVisualPath('foo.png'), false);
  assert.equal(isSafeVisualPath('a\\b.svg'), false);
  assert.equal(isSafeVisualPath('docs/a.svg?x=1'), false);
  assert.equal(isSafeVisualPath('docs/a.svg#frag'), false);
  assert.equal(isSafeVisualPath(''), false);
  assert.equal(isSafeVisualPath(null), false);
});

// why: guards the owner's locked v2.7.0 contract: v2.7.0 dashboard contract
test('isPrVisualsUnlocked locks during build/sweep and unlocks from ci onward', () => {
  assert.equal(isPrVisualsUnlocked({ stage: 'build' }, 'build'), false);
  assert.equal(isPrVisualsUnlocked({ stage: 'sweep' }, 'sweep'), false);
  assert.equal(isPrVisualsUnlocked({ stage: 'build', pr: { number: 12 } }, 'build'), false);
  assert.equal(isPrVisualsUnlocked({ stage: 'sweep', pr: { number: 12 } }, 'sweep'), false);

  assert.equal(isPrVisualsUnlocked({ stage: 'ci' }, 'ci'), true);
  assert.equal(isPrVisualsUnlocked({ stage: 'release' }, 'release'), true);
  assert.equal(isPrVisualsUnlocked({}, 'ci'), true);
  assert.equal(isPrVisualsUnlocked({}, 'release'), true);
  assert.equal(isPrVisualsUnlocked({ stage: 'drift', pr: { number: 42 } }, 'drift'), true);
  assert.equal(isPrVisualsUnlocked({ streams: { ci: { prNumber: 77 } } }, 'scorecard'), true);
  assert.equal(isPrVisualsUnlocked({ stage: 'drift' }, 'drift'), false);
});

// why: guards the owner's locked v2.7.0 contract: v2.7.0 dashboard contract
test('renderDrawerButtons disables PR & visuals in build/sweep and shows exception-only badge', () => {
  const buildHtml = renderDrawerButtons(
    {
      stage: 'build',
      events: [{ at: '10:00', kind: 'unit', detail: 'start' }],
      streams: { agentFeed: { items: [{ kind: 'log', summary: 'routine' }] } },
    },
    'build'
  );
  assert.match(buildHtml, /data-drawer-open="pr-visuals"/);
  assert.match(buildHtml, /disabled/);
  assert.match(buildHtml, /aria-disabled="true"/);
  assert.match(buildHtml, /Event log \(1\)/);
  assert.match(buildHtml, /data-drawer-open="agent-feed"/);
  assert.doesNotMatch(buildHtml, /drawer-badge/);

  const ciHtml = renderDrawerButtons(
    {
      stage: 'ci',
      pr: { number: 55 },
      events: new Array(250).fill(0).map((_, i) => ({ at: '10:00', kind: 'ev', detail: String(i) })),
      streams: {
        agentFeed: {
          items: [
            { kind: 'decision', decisionState: 'open', summary: 'Need confirm' },
            { kind: 'decision', decisionState: 'open', summary: 'Second open' },
          ],
        },
      },
    },
    'ci'
  );
  assert.doesNotMatch(ciHtml, /aria-disabled="true"/);
  assert.match(ciHtml, /Event log \(200\)/);
  assert.match(ciHtml, /class="drawer-badge num">2</);
});

// why: guards the owner's locked v2.7.0 contract: v2.7.0 dashboard contract
test('renderPrVisualsDrawer only renders safe /api/visuals/ images and shows skeleton when generating', () => {
  const html = renderPrVisualsDrawer({
    pr: { number: 42, title: 'Add <script>alert(1)</script> drawer', state: 'open' },
    visuals: [
      'docs/visuals/v270-overview.svg',
      '../etc/passwd.svg',
      'ht' + 'tps://evil.com/x.svg',
      'data:image/svg+xml;base64,abc',
      'a\\b.svg',
      'foo.png',
    ],
  });
  assert.match(html, /data-drawer="pr-visuals"/);
  assert.match(html, /role="dialog"/);
  assert.match(html, /aria-modal="false"/);
  assert.match(html, /src="\/api\/visuals\/docs\/visuals\/v270-overview\.svg"/);
  assert.match(html, /loading="lazy"/);
  assert.doesNotMatch(html, /etc\/passwd/);
  assert.doesNotMatch(html, /evil\.com/);
  assert.doesNotMatch(html, /foo\.png/);
  assert.equal(html.toLowerCase().includes('<script>'), false);
  assert.match(html, /&lt;script&gt;alert\(1\)&lt;\/script&gt;/);

  const skelHtml = renderPrVisualsDrawer({ pr: { number: 42 }, visualsGenerating: true, visuals: [] });
  assert.match(skelHtml, /data-skeleton="pr-visuals"/);
  assert.match(skelHtml, /aria-busy="true"/);
});

// why: guards the owner's locked v2.7.0 contract: v2.7.0 dashboard contract
test('renderEventLogDrawer renders bounded escaped events and clean empty state', () => {
  const emptyHtml = renderEventLogDrawer({ events: [] });
  assert.match(emptyHtml, /data-drawer="event-log"/);
  assert.match(emptyHtml, /No events recorded yet/);

  const events = new Array(210).fill(0).map((_, i) => ({
    at: `12:${String(i % 60).padStart(2, '0')}`,
    kind: i === 209 ? '<b>alert</b>' : 'unit',
    detail: `event-${i}`,
  }));
  const html = renderEventLogDrawer({ events });
  assert.match(html, /event-209/);
  assert.doesNotMatch(html, /event-0"/);
  assert.doesNotMatch(html, />event-0</);
  assert.match(html, /&lt;b&gt;alert&lt;\/b&gt;/);
  const rowCount = (html.match(/class="ev-row"/g) || []).length;
  assert.equal(rowCount, 200);
});

// why: guards the owner's locked v2.7.0 contract: v2.7.0 dashboard contract
test('renderAgentFeedDrawer renders locked filters, routing, exception badges, XSS escaping, and tamper notices', () => {
  const html = renderAgentFeedDrawer({
    streams: {
      agentFeed: {
        seq: 48,
        items: [
          {
            from: 'Build Lead',
            to: 'Main Hub',
            at: '1m 12s',
            groupKey: 'gate:u4',
            summary: 'Check <img src=x onerror=alert(1)> urgent',
            urgent: true,
            decisionState: 'open',
            kind: 'decision',
          },
          {
            from: 'watch-loop',
            to: 'Main Hub',
            at: '9m',
            groupKey: 'heartbeat:bus',
            summary: 'Routine sync ok',
            kind: 'sync',
          },
        ],
      },
    },
  });

  assert.match(html, /data-drawer="agent-feed"/);
  assert.match(html, /data-flt="decisions"[^>]*>Decisions &amp; urgent</);
  assert.match(html, /data-flt="all"[^>]*>All messages</);
  assert.match(html, /Build Lead -&gt; Main Hub/);
  assert.match(html, /gate:u4/);
  assert.match(html, /Urgent/);
  assert.match(html, /Open decision/);
  assert.doesNotMatch(html, /<img src=x/);
  assert.match(html, /&lt;img src=x onerror=alert\(1\)&gt;/);

  const allHtml = renderAgentFeedDrawer(
    {
      streams: {
        agentFeed: {
          items: [
            {
              from: 'watch-loop',
              to: 'Main Hub',
              at: '9m',
              groupKey: 'heartbeat:bus',
              summary: 'Routine sync ok',
              kind: 'sync',
            },
          ],
        },
      },
    },
    { filter: 'all' }
  );
  assert.match(allHtml, /watch-loop -&gt; Main Hub/);
  assert.match(allHtml, /Routine sync ok/);
  assert.doesNotMatch(allHtml, /class="ex-badge/);

  const errHtml = renderAgentFeedDrawer({
    streams: {
      agentFeed: {
        symlinkBlocked: true,
        readError: 'symlink rejected',
        items: [],
      },
    },
  });
  assert.match(errHtml, /data-feed-alert="true"/);
  assert.match(errHtml, /symlink rejected/i);

  assert.doesNotMatch(html, /<form/i);
  assert.doesNotMatch(html, /method="post"/i);
  assert.doesNotMatch(html, /type="submit"/i);
  assert.doesNotMatch(html, />Approve</i);
  assert.doesNotMatch(html, />Reject</i);
});

// why: guards the owner's locked v2.7.0 contract: v2.7.0 dashboard contract
test('board-ui-drawers.mjs is pure ASCII with zero external URLs and zero banned APIs', () => {
  const src = readFileSync(DRAWER_SRC_URL, 'utf8');
  for (let i = 0; i < src.length; i += 1) {
    assert.ok(src.charCodeAt(i) < 128, `Non-ASCII character at index ${i}`);
  }
  assert.doesNotMatch(src, new RegExp('ht' + 'tps?://', 'i'));
  assert.doesNotMatch(src, new RegExp('inner' + 'HTML'));
  assert.doesNotMatch(src, new RegExp('outer' + 'HTML'));
  assert.doesNotMatch(src, new RegExp('insert' + 'AdjacentHTML'));
  assert.doesNotMatch(src, new RegExp('document\\.' + 'write'));
  assert.doesNotMatch(src, new RegExp('\\be' + 'val\\s*\\('));
  assert.doesNotMatch(src, new RegExp('new\\s+Func' + 'tion\\b'));
  assert.doesNotMatch(src, /board-ui-shell\.mjs/);
});

// why: guards the owner's locked v2.7.1 contract: U0a fixes drawer button order, pure-ASCII chevrons/dot, workspace anchoring, relative timestamps, and Event Log msg field
test('U0a drawer order, pure-ASCII labels, workspace anchor, relative timestamps, and event msg', () => {
  const btns = renderDrawerButtons(
    {
      stage: 'ci',
      pr: { number: 12 },
      events: [{ ts: '2026-12-31T16:50:00Z', kind: 'unit', msg: 'done' }],
      streams: { agentFeed: { items: [{ from: 'Lead', to: 'Hub', ts: '2026-12-31T16:55:00Z', msg: 'ok' }] } },
    },
    'ci'
  );
  assert.equal(/[^\x00-\x7F]/.test(btns), false, 'drawer buttons must be pure ASCII');
  assert.match(btns, /PR &amp; visuals &#8250;/);
  assert.match(btns, /&#8226; Agent feed \(1\) &#8250;/);
  assert.match(btns, /Event log \(1\) &#8250;/);
  const prIdx = btns.indexOf('data-drawer-open="pr-visuals"');
  const feedIdx = btns.indexOf('data-drawer-open="agent-feed"');
  const logIdx = btns.indexOf('data-drawer-open="event-log"');
  assert.ok(prIdx >= 0 && feedIdx > prIdx && logIdx > feedIdx, 'drawer button order must be PR & visuals -> Agent feed -> Event log');

  const nowMs = Date.parse('2026-12-31T17:00:00Z');
  const evHtml = renderEventLogDrawer(
    {
      events: [
        { ts: '2026-12-31T16:50:00Z', kind: 'unit-close', unit: 'U3' },
        { ts: '2026-12-31T16:55:00Z', kind: 'audit' },
        { ts: '2026-12-31T16:58:00Z', kind: 'merge', msg: 'newest event' },
      ],
    },
    { now: nowMs }
  );
  assert.match(evHtml, /data-drawer-anchor="workspace"/);
  assert.match(evHtml, /class="flt-row"/);
  assert.match(evHtml, /data-ev-flt="all"/);
  assert.match(evHtml, /data-ev-flt="handoffs"/);
  assert.match(evHtml, /data-ev-flt="units"/);
  assert.match(evHtml, /data-ev-flt="you"/);
  assert.match(evHtml, /newest event/);
  assert.match(evHtml, /Unit U3/);
  assert.match(evHtml, /Audit check recorded/);
  assert.doesNotMatch(evHtml, /<span class="ev-detail"><\/span>/, 'Event log detail must never be blank');
  assert.ok(evHtml.indexOf('newest event') < evHtml.indexOf('Unit U3'), 'Event log must render newest-first');
  assert.match(evHtml, /2m ago/);
  assert.match(evHtml, /10m ago/);

  const feedHtml = renderAgentFeedDrawer(
    {
      streams: {
        agentFeed: {
          items: [
            { from: 'Build Lead', to: 'Main Hub', timestamp: '2026-12-31T16:57:00Z', kind: 'decision', msg: 'locked plan' },
          ],
        },
      },
    },
    { now: nowMs }
  );
  assert.match(feedHtml, /data-drawer-anchor="workspace"/);
  assert.match(feedHtml, /3m ago/);

  const prHtml = renderPrVisualsDrawer({ pr: { number: 12 }, visuals: ['docs/a.svg'] });
  assert.match(prHtml, /data-drawer-anchor="workspace"/);
});
