import { test } from './harness.mjs';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  rollbackLatchPath,
  renderDriftTab,
} from '../user/kit-tools/board-ui-drift.mjs';
import { SLATE_TONAL_CSS } from '../user/kit-tools/board-ui-shell.mjs';

const DRIFT_SRC_URL = new URL('../user/kit-tools/board-ui-drift.mjs', import.meta.url);
const FORBIDDEN_EXPLORE_RE = new RegExp('expl' + 'oring', 'i');

function makeRichSnapshot() {
  return {
    branch: 'feat/v270-live-board',
    pr: { number: 125, title: 'Live Board (v2.7.0)', base: 'v2.6.6' },
    streams: {
      drift: {
        expandedCount: 3,
      },
      driftDetail: {
        slipped: [
          {
            id: 's1',
            title: 'Windows path separator broke CI again',
            stage: 'CI',
            lever: 'Finding',
            status: 'regressed',
            rootId: 'DR-hook-parity-4a91bc02e811',
            repeatLabel: 'Repeat 3x',
            seenInLabel: 'Seen in v2.5.4, v2.5.5, v2.6.0',
            guardTarget: 'cross-os-codeql-check',
          },
          {
            id: 's2',
            title: 'Downstream file reader missing from unit plan',
            stage: 'Build',
            lever: 'Ask ruling',
            status: 'open',
          },
        ],
        caught: [
          {
            id: 'c1',
            title: 'Blocked write outside U25 scope',
            stage: 'Build',
            lever: 'Edit-fence',
            agent: 'u25-builder (Lane 1)',
            guard: 'Stay inside U25 file list',
            outcome: 'Stopped automatically',
          },
          {
            id: 'c2',
            title: 'Duplicate reads of holds config',
            stage: 'Build',
            lever: 'Tripwire',
            agent: 'u14-builder (Lane 2)',
            guard: 'Duplicate-read watch',
            outcome: 'Logged in drift observations',
          },
        ],
        plan: [
          {
            id: 'e1',
            title: 'hook-path.mjs (+48 code lines)',
            stage: 'U25',
            lever: 'Plan expand',
            why: 'Windows POSIX separator helper',
            scope: 'Lane 1 (U25)',
            source: 'fence-expand event',
          },
          {
            id: 'e2',
            title: 'holds-reader.mjs (+94 code lines)',
            stage: 'U7',
            lever: 'Plan expand',
            why: 'Downstream reader missed in brief',
            scope: 'Lane 3 (U7)',
            source: 'fence-expand event',
          },
          {
            id: 'e3',
            title: 'holds-reader.test.mjs (+61 test lines)',
            stage: 'U7',
            lever: 'Plan expand',
            why: 'Unit tests for added reader',
            scope: 'Lane 3 (U7)',
            source: 'fence-expand event',
          },
        ],
        weakAreas: [
          {
            area: 'Hook latency',
            category: 'latency',
            detail: 'edit-fence averaged 290ms on large diffs',
            hint: 'optimize hook',
          },
          {
            area: 'Duplicate helper',
            category: 'slop',
            detail: '2 copies of path normalizer remain',
            target: 'shared util',
          },
        ],
      },
    },
  };
}

// why: guards the owner's locked v2.7.0 contract: v2.7.0 dashboard contract
test('rollbackLatchPath is exported as null', () => {
  assert.equal(rollbackLatchPath, null);
});

// why: guards the owner's locked v2.7.0 contract: v2.7.0 dashboard contract
test('renders exact PR header parity and falls back to active branch when no PR exists', () => {
  const prHtml = renderDriftTab(makeRichSnapshot());
  assert.match(prHtml, /PR #125/);
  assert.match(prHtml, /Live Board \(v2\.7\.0\)/);
  assert.match(prHtml, /v2\.6\.6/);

  const branchHtml = renderDriftTab({
    branch: 'feat/no-pr-yet',
    streams: { drift: {}, driftDetail: { slipped: [], caught: [], plan: [] } },
  });
  assert.match(branchHtml, /feat\/no-pr-yet/);
  assert.doesNotMatch(branchHtml, /PR #undefined/);
  assert.doesNotMatch(branchHtml, /PR #null/);
});

// why: guards the owner's locked v2.7.0 contract: v2.7.0 dashboard contract
test('renders 3 clickable filter cards and single All (N) reset button with disjoint sum math', () => {
  const html = renderDriftTab(makeRichSnapshot());

  // 3 compact 2-line clickable filter cards
  assert.match(html, /data-drift-filter="slipped"/);
  assert.match(html, /Slipped through/);
  assert.match(html, /data-drift-filter="caught"/);
  assert.match(html, /Stopped automatically/);
  assert.match(html, /data-drift-filter="plan"/);
  assert.match(html, /Plan expansions/);

  // Exact counts: 2 slipped + 2 caught + 3 plan = 7 total
  assert.match(html, /2 items/);
  assert.match(html, /2 caught/);
  assert.match(html, /3 files/);

  // Single All (N) reset control
  const allButtons = html.match(/data-drift-filter="all"/g) || [];
  assert.equal(allButtons.length, 1);
  assert.match(html, /All \(7\)/);

  // Zero duplicate filter pills for the 3 categories (1 per category)
  assert.equal((html.match(/data-drift-filter="slipped"/g) || []).length, 1);
  assert.equal((html.match(/data-drift-filter="caught"/g) || []).length, 1);
  assert.equal((html.match(/data-drift-filter="plan"/g) || []).length, 1);

  // List heading
  assert.match(html, /What to tighten next/);
});

// why: guards the owner's locked v2.7.0 contract: v2.7.0 dashboard contract
test('filters rows accurately for plan, caught, slipped, and all', () => {
  const snap = makeRichSnapshot();

  const planHtml = renderDriftTab(snap, { filter: 'plan' });
  assert.match(planHtml, /hook-path\.mjs/);
  assert.match(planHtml, /holds-reader\.mjs/);
  assert.match(planHtml, /holds-reader\.test\.mjs/);
  assert.doesNotMatch(planHtml, /Windows path separator broke CI again/);
  assert.doesNotMatch(planHtml, /Blocked write outside U25 scope/);
  assert.equal((planHtml.match(/class="d-row\b/g) || []).length, 3);

  const caughtHtml = renderDriftTab(snap, { filter: 'caught' });
  assert.match(caughtHtml, /Blocked write outside U25 scope/);
  assert.match(caughtHtml, /Duplicate reads of holds config/);
  assert.doesNotMatch(caughtHtml, /hook-path\.mjs/);
  assert.doesNotMatch(caughtHtml, /Windows path separator broke CI again/);
  assert.equal((caughtHtml.match(/class="d-row\b/g) || []).length, 2);

  const slippedHtml = renderDriftTab(snap, { filter: 'slipped' });
  assert.match(slippedHtml, /Windows path separator broke CI again/);
  assert.match(slippedHtml, /Downstream file reader missing from unit plan/);
  assert.doesNotMatch(slippedHtml, /hook-path\.mjs/);
  assert.doesNotMatch(slippedHtml, /Blocked write outside U25 scope/);
  assert.equal((slippedHtml.match(/class="d-row\b/g) || []).length, 2);

  const allHtml = renderDriftTab(snap, { filter: 'all' });
  assert.equal((allHtml.match(/class="d-row\b/g) || []).length, 7);
});

// why: guards the owner's locked v2.7.0 contract: v2.7.0 dashboard contract
test('renders rootId, repeatLabel, seenInLabel, and guardTarget ONLY when live-backed', () => {
  const snapWith = makeRichSnapshot();
  const htmlWith = renderDriftTab(snapWith, { expandedRowId: 's1' });
  assert.match(htmlWith, /DR-hook-parity-4a91bc02e811/);
  assert.match(htmlWith, /Repeat 3x/);
  assert.match(htmlWith, /Seen in v2\.5\.4, v2\.5\.5, v2\.6\.0/);
  assert.match(htmlWith, /cross-os-codeql-check/);

  // Item s2 has none of those live fields
  const htmlWithout = renderDriftTab(snapWith, { filter: 'slipped', expandedRowId: 's2' });
  const s2Slice = htmlWithout.slice(htmlWithout.indexOf('Downstream file reader missing'));
  assert.doesNotMatch(s2Slice, /Root ID/);
  assert.doesNotMatch(s2Slice, /Repeat/);
  assert.doesNotMatch(s2Slice, /Seen in/);
  assert.doesNotMatch(s2Slice, /Guard target/);
});

// why: guards the owner's locked v2.7.0 contract: v2.7.0 dashboard contract
test('never emits banned status wording anywhere in output or source', () => {
  const dirtySnap = {
    branch: 'feat/test',
    streams: {
      drift: {},
      driftDetail: {
        slipped: [
          {
            id: 'x1',
            title: 'Agent ' + 'expl' + 'oring timeout bug',
            status: 'agent ' + 'expl' + 'oring',
            stage: 'CI',
          },
        ],
        caught: [],
        plan: [],
      },
    },
  };
  const html = renderDriftTab(dirtySnap);
  assert.doesNotMatch(html, FORBIDDEN_EXPLORE_RE);

  const src = readFileSync(DRIFT_SRC_URL, 'utf8');
  assert.doesNotMatch(src, FORBIDDEN_EXPLORE_RE);
});

// why: guards the owner's locked v2.7.0 contract: v2.7.0 dashboard contract
test('renders #221-P11 Weakest-area radar footer for Kit repos and hides when disabled with no data', () => {
  const htmlWithData = renderDriftTab(makeRichSnapshot());
  assert.match(htmlWithData, /Weakest-area radar/);
  assert.match(htmlWithData, /#221-P11/);
  assert.match(htmlWithData, /Hook latency/);
  assert.match(htmlWithData, /edit-fence averaged 290ms/);
  assert.match(htmlWithData, /Duplicate helper/);

  // Empty state when isKitRepo !== false and no audit rows exist
  const emptyKitHtml = renderDriftTab(
    { branch: 'main', streams: { drift: {}, driftDetail: { slipped: [], caught: [], plan: [] } } },
    { isKitRepo: true }
  );
  assert.match(emptyKitHtml, /Weakest-area radar/);
  assert.match(emptyKitHtml, /#221-P11/);
  assert.match(emptyKitHtml, /Not measured yet|No audit rows/i);

  // Hidden on consumer repo when no radar data exists
  const consumerHtml = renderDriftTab(
    { branch: 'main', streams: { drift: {}, driftDetail: { slipped: [], caught: [], plan: [] } } },
    { isKitRepo: false }
  );
  assert.doesNotMatch(consumerHtml, /Weakest-area radar/);
});

// why: guards the owner's locked v2.7.0 contract: v2.7.0 dashboard contract
test('escapes XSS across PR header, drift rows, metadata, and radar rows', () => {
  const xssSnap = {
    pr: { number: 99, title: '<script>alert(1)</script>', base: '<b>main</b>' },
    streams: {
      drift: {},
      driftDetail: {
        slipped: [
          {
            id: 'xss1',
            title: '<img src=x onerror=alert(2)>',
            stage: '<svg/onload=alert(3)>',
            lever: '<a href="x">bad</a>',
            rootId: '"><script>alert(4)</script>',
            repeatLabel: '<b>2x</b>',
            seenInLabel: '<i>v1</i>',
            guardTarget: '<u>check</u>',
          },
        ],
        caught: [],
        plan: [],
        weakAreas: [
          {
            area: '<script>radar()</script>',
            detail: '<img src=x onerror=alert(5)>',
            hint: '<b>fix</b>',
          },
        ],
      },
    },
  };
  const html = renderDriftTab(xssSnap, { expandedRowId: 'xss1' });
  assert.doesNotMatch(html, /<script>/i);
  assert.doesNotMatch(html, /<img\s/i);
  assert.doesNotMatch(html, /<svg\/onload/i);
  assert.match(html, /&lt;script&gt;alert\(1\)&lt;\/script&gt;/);
  assert.match(html, /&lt;img src=x onerror=alert\(2\)&gt;/);
  assert.match(html, /&lt;script&gt;radar\(\)&lt;\/script&gt;/);
});

// why: guards the owner's locked v2.7.0 contract: v2.7.0 dashboard contract
test('source enforces pure ASCII, zero external URLs, zero dangerous DOM sinks, and static shell import', () => {
  const src = readFileSync(DRIFT_SRC_URL, 'utf8');

  // Pure ASCII in source and rendered output
  assert.doesNotMatch(src, /[^\x00-\x7F]/, 'source must be pure ASCII');
  const html = renderDriftTab(makeRichSnapshot());
  assert.doesNotMatch(html, /[^\x00-\x7F]/, 'rendered HTML must be pure ASCII');

  // Zero external URLs
  const httpRe = new RegExp('ht' + 'tps?://', 'i');
  assert.doesNotMatch(src, httpRe);
  assert.doesNotMatch(html, httpRe);

  // Zero dangerous sinks / forms / mutations
  assert.doesNotMatch(src, new RegExp('inner' + 'HTML|outer' + 'HTML|insertAdjacent' + 'HTML|document\\.' + 'write'));
  assert.doesNotMatch(src, /\beval\s*\(|\bnew\s+Function\b/);
  assert.doesNotMatch(src, /<form\b|\bPOST\b/i);

  // Static ES import ONLY from ./board-ui-shell.mjs
  assert.match(src, /^import\s+\{\s*escHtml\s*\}\s+from\s+'\.\/board-ui-shell\.mjs';/m);
  const imports = src.match(/^import\s+/gm) || [];
  assert.equal(imports.length, 1);
  assert.doesNotMatch(src, /\bimport\s*\(/);
});

// why: guards the owner's locked v2.7.1 contract: V271 U5 T5-1: clean d-row classes, 4-col grid parity, zero undefined CSS classes, zero 999px radius
test('T5-1: emits clean d-row classes, v270-tab5-drift grid parity, and zero undefined CSS classes', () => {
  const snap = makeRichSnapshot();
  const collapsedHtml = renderDriftTab(snap);
  const expandedHtml = renderDriftTab(snap, { expandedRowId: 's1' });
  const filteredHtml = renderDriftTab(snap, { filter: 'slipped' });

  // No missing-space concatenation bug
  assert.doesNotMatch(collapsedHtml, /d-rowis-exp/);
  assert.doesNotMatch(expandedHtml, /d-rowis-exp/);
  assert.match(collapsedHtml, /class="d-row"/);
  assert.match(expandedHtml, /class="d-row is-exp"/);

  // 4-column grid alignment matching v270-tab5-drift.html
  assert.match(collapsedHtml, /class="d-main"[^>]*grid-template-columns:\s*62px minmax\(0,\s*1fr\) 44px 72px/);

  // Zero border-radius: 999px
  const src = readFileSync(DRIFT_SRC_URL, 'utf8');
  assert.doesNotMatch(src, /border-radius\s*:\s*999px/i);
  assert.doesNotMatch(collapsedHtml, /border-radius\s*:\s*999px/i);

  // Every emitted CSS class must exist in SLATE_TONAL_CSS
  const cssClasses = new Set();
  for (const m of SLATE_TONAL_CSS.matchAll(/\.([a-zA-Z_-][a-zA-Z0-9_-]*)/g)) {
    cssClasses.add(m[1]);
  }
  for (const html of [collapsedHtml, expandedHtml, filteredHtml]) {
    for (const m of html.matchAll(/\bclass="([^"]+)"/g)) {
      for (const cls of m[1].split(/\s+/).filter(Boolean)) {
        assert.ok(cssClasses.has(cls), `Undefined CSS class emitted: .${cls}`);
      }
    }
  }
});

// why: guards the owner's locked v2.7.1 contract: V271 U5 T5-2: data-drift-row + data-drift-cat + inline hidden .d-exp for interactive DOM parity
test('T5-2: every .d-row carries data-drift-row, data-drift-cat, and inline .d-exp hidden by default', () => {
  const snap = makeRichSnapshot();
  const defaultHtml = renderDriftTab(snap);

  // All 7 rows carry data-drift-row and valid data-drift-cat
  const rowButtons = defaultHtml.match(/<button\b[^>]*class="d-row(?:\s+is-exp)?"[^>]*>/g) || [];
  assert.equal(rowButtons.length, 7);
  let slipped = 0;
  let caught = 0;
  let plan = 0;
  for (const tag of rowButtons) {
    assert.match(tag, /\bdata-drift-row="[^"]+"/);
    const catMatch = tag.match(/\bdata-drift-cat="(slipped|caught|plan)"/);
    assert.ok(catMatch, `Missing valid data-drift-cat on row: ${tag}`);
    if (catMatch[1] === 'slipped') slipped += 1;
    else if (catMatch[1] === 'caught') caught += 1;
    else if (catMatch[1] === 'plan') plan += 1;
  }
  assert.equal(slipped, 2);
  assert.equal(caught, 2);
  assert.equal(plan, 3);

  // All 7 rows contain inline .d-exp hidden by default, with no inline display style overriding [hidden]
  const hiddenExps = defaultHtml.match(/<div class="d-exp" hidden>/g) || [];
  assert.equal(hiddenExps.length, 7);
  assert.doesNotMatch(defaultHtml, /<div class="d-exp"[^>]*style="[^"]*display:/i);

  // When expandedRowId is set, only that row's .d-exp is revealed (no hidden attr)
  const expandedHtml = renderDriftTab(snap, { expandedRowId: 's1' });
  const revealedExps = expandedHtml.match(/<div class="d-exp">/g) || [];
  const stillHiddenExps = expandedHtml.match(/<div class="d-exp" hidden>/g) || [];
  assert.equal(revealedExps.length, 1);
  assert.equal(stillHiddenExps.length, 6);

  // Caught label keeps exact text 'Caught' inside .drift-kind-lbl for client classifyDriftRow parity
  assert.match(defaultHtml, /&#10003;\s*<\/span><span class="drift-kind-lbl"[^>]*>Caught<\/span>/);
});

// why: guards the owner's locked v2.7.1 contract: V271 U5 T5-3: amber/green filter card values matching v270-tab5-drift.html
test('T5-3: renders amber/gold slipped and green caught filter card values with active is-on state', () => {
  const snap = makeRichSnapshot();
  const html = renderDriftTab(snap, { filter: 'slipped' });

  // Slipped card has active is-on class and var(--gold) value
  assert.match(html, /class="stat-btn is-on" data-drift-filter="slipped"/);
  assert.match(html, /data-drift-filter="slipped"[\s\S]*?style="color:var\(--gold\);">2 items<\/div>/);

  // Caught card has var(--green) value
  assert.match(html, /data-drift-filter="caught"[\s\S]*?style="color:var\(--green\);">2 caught<\/div>/);

  // Plan card has neutral ink value
  assert.match(html, /data-drift-filter="plan"[\s\S]*?<div class="st-v num">3 files<\/div>/);
});
