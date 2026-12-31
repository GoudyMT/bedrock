import { test } from './harness.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { rollbackLatchPath, renderMemoryTab } from '../user/kit-tools/board-ui-memory.mjs';

const MODULE_PATH = new URL('../user/kit-tools/board-ui-memory.mjs', import.meta.url);

function makeBaseSnapshot(overrides = {}) {
  return {
    pr: { number: 125, title: 'Live Board', version: 'v2.7.0', baseVersion: 'v2.6.6' },
    memory: {
      killState: 'armed',
      hmacOk: true,
      totalVerified: 42,
      totalRejected: 0,
      streamFault: false,
      drops: 0,
      ringBytes: 84 * 1024,
      ringCapBytes: 512 * 1024,
      dreamingActive: false,
      lastDreamAt: '4m ago',
      dream: {
        merged: 2,
        pruned: 1,
        freedBytes: 12 * 1024,
        queuedPairs: 3,
        promoted: 1,
      },
      counts: {
        byKind: {
          'mem:check': 42,
          'mem:pull': 22,
          'mem:use': 16,
          'mem:miss': 4,
          'mem:abstain': 2,
        },
      },
      shelf: {
        l1: 14,
        l1Cap: 25,
        l1BytesCap: 64 * 1024,
        l2Bytes: 42 * 1024,
        l2CapBytes: 256 * 1024,
        l2Notes: 68,
        l3Sessions: 4,
        l3SessionsCap: 8,
        l3Notes: 12,
      },
      events: [
        {
          id: 'm1',
          kind: 'mem:use',
          role: 'ci-diagnoser',
          layer: 'L1',
          title: 'Windows POSIX path separator rule',
          score: 6.4,
          bytes: 310,
          ago: '2s',
          provider: 'Claude',
        },
        {
          id: 'm2',
          kind: 'mem:abstain',
          role: 'u14-builder',
          layer: 'L2',
          title: 'Older cache tip below floor',
          score: 2.8,
          bytes: 180,
          reason: 'low_score',
          ago: '11s',
          provider: 'Antigravity',
        },
        {
          id: 'm3',
          kind: 'mem:miss',
          role: 'ci-diagnoser',
          layer: 'L2',
          title: 'Windows shortcut edge case',
          score: 0,
          bytes: 0,
          reason: 'no_match',
          ago: '16s',
          provider: 'Claude',
        },
        {
          id: 'm4',
          kind: 'mem:abstain',
          role: 'Build Lead',
          layer: 'L2',
          title: 'Long recall trimmed',
          score: 4.5,
          bytes: 512,
          reason: 'budget_cap',
          ago: '22s',
          provider: 'Claude',
        },
        {
          id: 'm5',
          kind: 'mem:abstain',
          role: 'Build Lead',
          layer: 'L1',
          title: 'Paused lookup',
          score: 0,
          bytes: 0,
          reason: 'killed',
          ago: '30s',
          provider: 'Claude',
        },
      ],
      contributions: {
        totals: { saved: 6, contributed: 6, reused: 14 },
        byRole: [
          { role: 'Build Lead', access: 'Read-only', pulled: 10, used: 8, contributed: 2, reused: 5 },
          { role: 'ci-diagnoser', access: 'Read-only', pulled: 6, used: 5, contributed: 3, reused: 7 },
          { role: 'u14-builder', access: 'Read-only', pulled: 6, used: 3, contributed: 1, reused: 2 },
        ],
      },
      ...overrides,
    },
  };
}

// why: guards the owner's locked v2.7.0 contract: v2.7.0 dashboard contract
test('exports rollbackLatchPath null and renderMemoryTab function', () => {
  assert.equal(rollbackLatchPath, null);
  assert.equal(typeof renderMemoryTab, 'function');
});

// why: guards the owner's locked v2.7.0 contract: v2.7.0 dashboard contract
test('renders PR header parity and 3 clickable 2-line top cards', () => {
  const html = renderMemoryTab(makeBaseSnapshot(), { openPanel: 'health' });
  assert.match(html, /PR #125/);
  assert.match(html, /Memory health/);
  assert.match(html, /Background cleanup/);
  assert.match(html, /Recall usefulness/);
  assert.match(html, /Kill switch/);
  assert.match(html, /84/);
  assert.match(html, /512 KB/);
  assert.match(html, /73% helped/);
  assert.match(html, /Idle/);
  assert.doesNotMatch(html, /mem-alert-crit/);
});

// why: guards the owner's locked v2.7.0 contract: v2.7.0 dashboard contract
test('renders Background cleanup dreaming state and expanded details', () => {
  const html = renderMemoryTab(makeBaseSnapshot({ dreamingActive: true }), { openPanel: 'dream' });
  assert.match(html, /Dreaming now\.\.\./);
  assert.match(html, /2 merged/);
  assert.match(html, /1 pruned/);
  assert.match(html, /12 KB/);
  assert.match(html, /Haiku 5\.5/);
  assert.match(html, /\$0 when idle/);
  assert.match(html, /is-dream/);
});

// why: guards the owner's locked v2.7.0 contract: v2.7.0 dashboard contract
test('renders Recall usefulness expanded counts', () => {
  const html = renderMemoryTab(makeBaseSnapshot(), { openPanel: 'use' });
  assert.match(html, /42/);
  assert.match(html, /22/);
  assert.match(html, /16/);
  assert.match(html, /73% helped/);
});

// why: guards the owner's locked v2.7.0 contract: v2.7.0 dashboard contract
test('renders Tier-2 red alert banner mem-alert-crit on each critical fault', () => {
  const cases = [
    { name: 'killed', patch: { killState: 'killed' } },
    { name: 'hmacOk false', patch: { hmacOk: false } },
    { name: 'streamFault true', patch: { streamFault: true } },
    { name: 'drops > 0', patch: { drops: 3 } },
  ];
  for (const c of cases) {
    const html = renderMemoryTab(makeBaseSnapshot(c.patch));
    assert.match(html, /mem-alert-crit/, `expected mem-alert-crit for ${c.name}`);
  }
});

// why: guards the owner's locked v2.7.0 contract: v2.7.0 dashboard contract
test('renders Read-only vs Writable divider, inline SVG conduit, and Curator saved count', () => {
  const html = renderMemoryTab(makeBaseSnapshot());
  assert.match(html, /Read-only, git-pinned/);
  assert.match(html, /Core L1/);
  assert.match(html, /Project L2/);
  assert.match(html, /v-div/);
  assert.match(html, /Writable &amp; cleanup/);
  assert.match(html, /Local L3/);
  assert.match(html, /sessions/);
  assert.match(html, /local notes/);
  assert.match(html, /<svg[^>]*data-conduit-speed="180"/);
  assert.match(html, /data-burst-pool="4"/);
  assert.match(html, /Active agents \(read-only\)/);
  assert.match(html, /Curator/);
  assert.match(html, /Writes L3 only/);
  assert.match(html, /6 saved/);
  assert.match(html, /prefers-reduced-motion/);
});

// why: guards the owner's locked v2.7.0 contract: v2.7.0 dashboard contract
test('Curator saved count falls back to totals.contributed then 0 saved', () => {
  const contributedOnly = renderMemoryTab(
    makeBaseSnapshot({ contributions: { totals: { contributed: 9 }, byRole: [] } }),
  );
  assert.match(contributedOnly, /9 saved/);

  const absent = renderMemoryTab(makeBaseSnapshot({ contributions: null }));
  assert.match(absent, /0 saved/);
});

// why: guards the owner's locked v2.7.0 contract: v2.7.0 dashboard contract
test('renders Live stream view with lexical score vs 4.0 and plain-English skip reasons', () => {
  const html = renderMemoryTab(makeBaseSnapshot(), { view: 'stream' });
  assert.match(html, /data-mem-view="stream"/);
  assert.match(html, /data-mem-view="rates"/);
  assert.match(html, /Live stream/);
  assert.match(html, /Agent hit rates/);
  assert.match(html, /6\.4/);
  assert.match(html, /4\.0/);
  assert.match(html, /Score below 4\.0/);
  assert.match(html, /No matching notes/);
  assert.match(html, /Turn budget reached/);
  assert.match(html, /Memory paused/);
});

// why: guards the owner's locked v2.7.0 contract: v2.7.0 dashboard contract
test('renders Agent hit rates view with split Contributed and Reused columns', () => {
  const html = renderMemoryTab(makeBaseSnapshot(), { view: 'rates' });
  assert.match(html, /Role/);
  assert.match(html, /Access/);
  assert.match(html, /Pulled/);
  assert.match(html, /Used/);
  assert.match(html, /Contributed/);
  assert.match(html, /Reused/);
  assert.match(html, /Effectiveness/);
  assert.match(html, /Read-only/);
  assert.match(html, /Writes L3 only/);
  assert.match(html, /Build Lead/);
  assert.match(html, /80% helped/);
  assert.match(html, /6 saved/);
  // Verify split columns rather than merged "Contributed / Reused" header
  assert.doesNotMatch(html, /Contributed\s*\/\s*Reused/);
});

// why: guards the owner's locked v2.7.0 contract: v2.7.0 dashboard contract
test('Agent hit rates view falls back to -- when contributions is null or empty', () => {
  const html = renderMemoryTab(makeBaseSnapshot({ contributions: null }), { view: 'rates' });
  assert.match(html, /--/);
  assert.match(html, /0 saved/);
  assert.match(html, /Curator/);
  assert.doesNotMatch(html, /<span class="mat-role">--<\/span>/, 'must not render empty placeholder ghost row');
});

// why: guards the owner's locked v2.7.0 contract: v2.7.0 dashboard contract
test('renders dotted-underline tooltips with 350ms first delay and 0ms sibling delay', () => {
  const html = renderMemoryTab(makeBaseSnapshot(), { view: 'rates' });
  assert.match(html, /class="[^"]*\btip-dotted\b[^"]*"/);
  assert.match(html, /data-tooltip="[^"]+"/);
  assert.match(html, /350\s*ms|data-tip-delay="350"/);
  assert.match(html, /0\s*ms|data-tip-sibling-delay="0"/);
});

// why: guards the owner's locked v2.7.0 contract: v2.7.0 dashboard contract
test('has zero footer clutter below the bottom table', () => {
  const html = renderMemoryTab(makeBaseSnapshot(), { view: 'rates' });
  assert.doesNotMatch(html, /<footer\b/i);
  assert.doesNotMatch(html, /mem-footer|feed-footer|table-footer/i);
});

// why: guards the owner's locked v2.7.0 contract: v2.7.0 dashboard contract
test('escapes XSS payloads in dynamic fields and tooltips', () => {
  const snap = makeBaseSnapshot({
    events: [
      {
        id: 'x"><script>alert(1)</script>',
        kind: 'mem:use',
        role: '<img src=x onerror=alert(1)>',
        layer: 'L1',
        title: '<svg onload=alert(1)>note',
        score: 5.5,
        bytes: 120,
        ago: '1s',
        provider: '<b>bad</b>',
      },
    ],
    contributions: {
      totals: { saved: 1 },
      byRole: [
        { role: '<script>evil()</script>', access: 'Read-only', pulled: 1, used: 1, contributed: 1, reused: 0 },
      ],
    },
  });
  const streamHtml = renderMemoryTab(snap, { view: 'stream', expRow: 'x"><script>alert(1)</script>' });
  const ratesHtml = renderMemoryTab(snap, { view: 'rates' });
  for (const h of [streamHtml, ratesHtml]) {
    assert.doesNotMatch(h, /<script/i);
    assert.doesNotMatch(h, /<img\b/i);
    assert.doesNotMatch(h, /<[^>]*\bonerror=/i);
    assert.doesNotMatch(h, /<[^>]*\bonload=/i);
  }
  assert.match(streamHtml, /&lt;svg onload=alert\(1\)&gt;/);
  assert.match(ratesHtml, /&lt;script&gt;evil\(\)&lt;\/script&gt;/);
});

// why: guards the owner's locked v2.7.0 contract: v2.7.0 dashboard contract
test('module source enforces pure ASCII, zero external URLs, zero unsafe sinks, zero forms', () => {
  const src = fs.readFileSync(MODULE_PATH, 'utf8');
  assert.equal(/[^\x09\x0A\x0D\x20-\x7E]/.test(src), false, 'module must be pure ASCII');
  assert.doesNotMatch(src, /https?:\/\//i);

  const banned = [
    ['inner', 'HTML'].join(''),
    ['outer', 'HTML'].join(''),
    ['insert', 'Adjacent', 'HTML'].join(''),
    ['document', '.', 'write'].join(''),
    ['\\be', 'val\\s*\\('].join(''),
    ['\\bnew\\s+Func', 'tion\\b'].join(''),
    ['<fo', 'rm\\b'].join(''),
    ['method\\s*=\\s*["\']?PO', 'ST'].join(''),
  ];
  for (const pat of banned) {
    assert.equal(new RegExp(pat, 'i').test(src), false, `banned pattern found: ${pat}`);
  }
});

// why: guards the owner's locked v2.7.0 contract: Tab 7 Memory maps real memory-contrib.mjs object-keyed byRole
test('Agent hit rates renders real object-keyed byRole from memory-contrib', () => {
  const html = renderMemoryTab({
    memory: {
      contributions: {
        totals: { contributed: 7, reused: 5 },
        byRole: {
          lead: { role: 'lead', contributed: 4, reused: 3 },
          worker: { role: 'worker', contributed: 3, reused: 2 },
        },
      },
    },
  }, { view: 'rates' });
  assert.equal(html.includes('lead'), true);
  assert.equal(html.includes('worker'), true);
  assert.equal(html.includes('>4<'), true);
  assert.equal(html.includes('>3<'), true);
  assert.equal(html.includes('7 saved'), true);
});

// V271-DASHBOARD-POLISH U7 (T7-1 .. T7-5) + wireframe-lock.json hooks

// why: guards the owner's locked v2.7.1 contract: dashboard parity and live piping
test('T7-1: 3-child zone-labels/end-strip use 2fr 1px 1fr alignment and sentence case', () => {
  const html = renderMemoryTab(makeBaseSnapshot(), { view: 'stream' });
  assert.match(html, /grid-template-columns:\s*2fr 1px 1fr/);
  const zlMatch = html.match(/<div class="zone-labels">([\s\S]*?)<\/div>/);
  assert.ok(zlMatch, 'expected .zone-labels block');
  assert.equal((zlMatch[1].match(/<span\b/g) || []).length, 3, 'zone-labels must have 3 children');
  const esMatch = html.match(/<div class="end-strip">([\s\S]*?)<\/div><\/div><div class="feed-box">/);
  assert.ok(esMatch, 'expected .end-strip block');
  const endChips = (esMatch[1].match(/<div class="end-chip/g) || []).length;
  assert.equal(endChips, 2, 'end-strip must have 2 end-chip children plus 1 spacer');
  assert.match(esMatch[1], /<span aria-hidden="true"><\/span>/, 'end-strip must include middle spacer');
  assert.doesNotMatch(html, /text-transform:\s*uppercase/i);
  assert.doesNotMatch(html, />OK Used</);
});

// why: guards the owner's locked v2.7.1 contract: dashboard parity and live piping
test('T7-2: renders BOTH stream and rates panes with wireframe-lock hooks and .rates-table', () => {
  const ratesDefault = renderMemoryTab(makeBaseSnapshot(), { view: 'rates' });
  assert.match(ratesDefault, /data-mem-pane="stream"[^>]*data-mem-view-panel="stream"/);
  assert.match(ratesDefault, /data-mem-pane="rates"[^>]*data-mem-view-panel="rates"/);
  assert.match(ratesDefault, /class="rates-table"/);
  // Active rates pane is not hidden; inactive stream pane has hidden class (not HTML hidden attr)
  assert.match(ratesDefault, /class="mem-pane"[^>]*data-mem-pane="rates"/);
  assert.match(ratesDefault, /class="mem-pane hidden"[^>]*data-mem-pane="stream"/);
  assert.doesNotMatch(ratesDefault, /data-mem-view-panel="rates"[^>]*\bhidden\b/);

  const streamActive = renderMemoryTab(makeBaseSnapshot(), { view: 'stream' });
  assert.match(streamActive, /class="mem-pane"[^>]*data-mem-pane="stream"/);
  assert.match(streamActive, /class="mem-pane hidden"[^>]*data-mem-pane="rates"/);
});

// why: guards the owner's locked v2.7.1 contract: dashboard parity and live piping
test('T7-3: interactive top 3 cards use health/cleanup/usefulness with dual detail/panel-body attrs and relative age', () => {
  const snap = makeBaseSnapshot({
    lastDreamAt: '2026-12-31T17:10:00.000Z',
    events: [
      {
        id: 'm-iso',
        kind: 'mem:use',
        role: 'ci-diagnoser',
        layer: 'L1',
        title: 'ISO timestamp event',
        score: 6.4,
        bytes: 310,
        at: '2026-12-31T17:13:55.000Z',
        provider: 'Claude',
      },
    ],
  });
  snap.at = '2026-12-31T17:14:00.000Z';

  const html = renderMemoryTab(snap, { view: 'stream' });
  assert.match(html, /data-mem-panel="health"/);
  assert.match(html, /data-mem-panel="cleanup"/);
  assert.match(html, /data-mem-panel="usefulness"/);
  assert.match(html, /class="inline-panel hidden"[^>]*data-mem-detail="health"[^>]*data-mem-panel-body="health"/);
  assert.match(html, /class="inline-panel hidden"[^>]*data-mem-detail="cleanup"[^>]*data-mem-panel-body="cleanup"/);
  assert.match(html, /class="inline-panel hidden"[^>]*data-mem-detail="usefulness"[^>]*data-mem-panel-body="usefulness"/);
  assert.doesNotMatch(html, /data-mem-panel-body="health"[^>]*\bhidden(?!=)/);
  assert.match(html, /Idle \(4m ago\)/);
  assert.match(html, /5s ago/);

  const openCleanup = renderMemoryTab(snap, { openPanel: 'cleanup' });
  assert.match(openCleanup, /class="inline-panel"[^>]*data-mem-detail="cleanup"[^>]*data-mem-panel-body="cleanup"/);
  const openUsefulness = renderMemoryTab(snap, { openPanel: 'usefulness' });
  assert.match(openUsefulness, /class="inline-panel"[^>]*data-mem-detail="usefulness"[^>]*data-mem-panel-body="usefulness"/);
});

// why: guards the owner's locked v2.7.1 contract: dashboard parity and live piping
test('T7-4: renders Base (L0) shelf card alongside L1, L2, and L3', () => {
  const snap = makeBaseSnapshot();
  snap.memory.shelf.l0Bytes = Math.round(19.9 * 1024);
  snap.memory.shelf.l0CapBytes = 24 * 1024;
  const html = renderMemoryTab(snap);
  assert.match(html, /Base \(L0\)/);
  assert.match(html, /19\.9 KB/);
  assert.match(html, /Core L1/);
  assert.match(html, /Project L2/);
  assert.match(html, /Local L3/);
});

// why: guards the owner's locked v2.7.1 contract: dashboard parity and live piping
test('T7-5: strips (#230 C1) ticket ID and enforces no 999px border-radius', () => {
  const html = renderMemoryTab(makeBaseSnapshot(), { view: 'rates' });
  assert.doesNotMatch(html, /#230/);
  assert.doesNotMatch(html, /\bC1\b/);
  const src = fs.readFileSync(MODULE_PATH, 'utf8');
  assert.doesNotMatch(src, /999px/);
  // Clean unkeyed cold start must NOT render red fault banner, while non-cold-start NULL_KEY still alerts
  const coldUnkeyed = renderMemoryTab(makeBaseSnapshot({ streamFault: 'NULL_KEY', coldStartUnkeyed: true, totalVerified: 0 }));
  assert.doesNotMatch(coldUnkeyed, /mem-alert-crit/, 'unkeyed cold start must not trigger red memory fault banner');
  const realNullKey = renderMemoryTab(makeBaseSnapshot({ streamFault: 'NULL_KEY', coldStartUnkeyed: false }));
  assert.match(realNullKey, /mem-alert-crit/, 'non-cold-start NULL_KEY must still trigger red alert');
});
