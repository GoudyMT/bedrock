import { test } from './harness.mjs';
import assert from 'node:assert/strict';
import cp from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import kitTemp from '../project/.claude/kit-temp.cjs';
import {
  checkContent,
  isUiCraftFile,
} from '../scripts/ui-craft-check.mjs';

kitTemp.sessionRoot();
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..');
const SCRIPT_PATH = path.join(REPO_ROOT, 'scripts', 'ui-craft-check.mjs');

// why: catches regressions in pill-radius detection or craft-allow exemptions
test('Rule 1 (no-pill-soup): flags border-radius 999px and 9999px, allows concentric radii and craft-allow', () => {
  const sample = [
    '.badge { border-radius: 999px; }',
    '.chip { border-radius: 9999px; }',
    '.ok { border-radius: 7px; }',
    '/* border-radius: 999px; */',
    '.allowed { border-radius: 999px; /* craft-allow: circular dot */ }',
  ].join('\n');

  const v = checkContent(sample, 'styles.css');
  assert.equal(v.length, 2);
  assert.deepEqual(v.map((x) => [x.line, x.rule]), [
    [1, 'no-pill-soup'],
    [2, 'no-pill-soup'],
  ]);
});

// why: catches regressions in flagging forced uppercase CSS declarations
test('Rule 2 (no-uppercase-css): flags text-transform: uppercase, ignores comments and sentence case', () => {
  const sample = [
    '.hdr { text-transform: uppercase; }',
    '<div style="text-transform:uppercase">Title</div>',
    '/* text-transform: uppercase; */',
    '.clean { text-transform: none; }',
  ].join('\n');

  const v = checkContent(sample, 'page.html');
  assert.equal(v.length, 2);
  assert.deepEqual(v.map((x) => [x.line, x.rule]), [
    [1, 'no-uppercase-css'],
    [2, 'no-uppercase-css'],
  ]);
});

// why: catches regressions in middot separator detection or false positives in regexes
test('Rule 3 (no-middot-chains): flags middot and &middot; in UI copy, ignores comments and JS regex literals', () => {
  const sample = [
    'const html = `',
    '  <p>6 Units \u00b7 2 Waves</p>',
    '  <span>Alpha &middot; Beta</span>',
    '  <!-- 6 Units \u00b7 2 Waves -->',
    '  <p>6 units, 2 waves</p>',
    '`;',
    '// comment with \u00b7 middot',
    "const clean = s.replace(/\\s*[\\u00b7\u00b7]\\s*/g, ', ');",
  ].join('\n');

  const v = checkContent(sample, 'panel-ui.mjs');
  assert.equal(v.length, 2);
  assert.deepEqual(v.map((x) => [x.line, x.rule]), [
    [2, 'no-middot-chains'],
    [3, 'no-middot-chains'],
  ]);
});

// why: catches regressions in em dash detection or marked empty-cell exemptions
test('Rule 4 (no-em-dash): flags em dashes and &mdash; in UI/SVG copy, ignores comments, regexes, and marked empty cells', () => {
  const sample = [
    'const html = `',
    '  <p>Fast gates \u2014 zero drift</p>',
    '  <span>Start &mdash; Finish</span>',
    '  <td data-empty-cell>\u2014</td>',
    '  <td>\u2014</td> <!-- empty-cell -->',
    '  <!-- comment \u2014 ignored -->',
    '`;',
    '/* block comment \u2014 ignored */',
    '// line comment \u2014 ignored',
    "const cleaned = s.replace(/\\s*[\\u2014\u2014]\\s*/g, ', ');",
  ].join('\n');

  const v = checkContent(sample, 'view-ui.mjs');
  assert.equal(v.length, 2);
  assert.deepEqual(v.map((x) => [x.line, x.rule]), [
    [2, 'no-em-dash'],
    [3, 'no-em-dash'],
  ]);
});

// why: catches regressions in flagging thick left-border accent bars
test('Rule 5 (no-thick-left-border): flags border-left >= 2px solid, allows 1px solid and comments', () => {
  const sample = [
    '.card-a { border-left: 3px solid #e05d65; }',
    '.card-b { border-left: 2px solid var(--accent); }',
    '.card-ok { border-left: 1px solid var(--border); }',
    '/* border-left: 4px solid red; */',
  ].join('\n');

  const v = checkContent(sample, 'layout.css');
  assert.equal(v.length, 2);
  assert.deepEqual(v.map((x) => [x.line, x.rule]), [
    [1, 'no-thick-left-border'],
    [2, 'no-thick-left-border'],
  ]);
});

// why: catches internal jargon tokens leaking into public SVG diagrams
test('Rule 6 (no-svg-jargon): flags internal jargon tokens in .svg only, ignores XML comments', () => {
  const svgBad = [
    '<svg xmlns="http://www.w3.org/2000/svg">',
    '  <text>Runs verify.mjs on push</text>',
    '  <text>Streams over SSE</text>',
    '  <text>Signed with HMAC</text>',
    '  <text>Rule K198</text>',
    '  <text>Returns HTTP 403 and HTTP 503</text>',
    '  <!-- verify.mjs SSE HMAC K198 HTTP 403 HTTP 503 -->',
    '  <text>Plain English explanation</text>',
    '</svg>',
  ].join('\n');

  const vSvg = checkContent(svgBad, 'docs/visuals/example.svg');
  assert.equal(vSvg.length, 5);
  assert.ok(vSvg.every((x) => x.rule === 'no-svg-jargon'));
  assert.deepEqual(vSvg.map((x) => x.line), [2, 3, 4, 5, 6]);

  const vJs = checkContent('const x = "verify.mjs SSE HMAC K198 HTTP 403 HTTP 503";', 'dashboard-ui.mjs');
  assert.equal(vJs.filter((x) => x.rule === 'no-svg-jargon').length, 0);
});

// why: catches misclassifying test files or missing UI source files from craft checks
test('isUiCraftFile classifies UI files and excludes tests and checker itself', () => {
  assert.equal(isUiCraftFile('docs/visuals/flow.svg'), true);
  assert.equal(isUiCraftFile('scripts/build-readme-visuals.mjs'), true);
  assert.equal(isUiCraftFile('tests/ui-craft-check.test.mjs'), false);
  assert.equal(isUiCraftFile('scripts/ui-craft-check.mjs'), false);
  assert.equal(isUiCraftFile('scripts/verify.mjs'), false);
});

// why: catches wrong CLI exit codes when ui-craft-check scans dirty or clean files
test('CLI exits 1 on violations and 0 on clean files', () => {
  const tmpDir = kitTemp.makeTemp('bedrock-ui-craft-');
  try {
    const badFile = path.join(tmpDir, 'bad.svg');
    const cleanFile = path.join(tmpDir, 'clean.svg');
    fs.writeFileSync(badFile, '<svg><text>Uses SSE and verify.mjs</text></svg>\n', 'utf8');
    fs.writeFileSync(cleanFile, '<svg><text>Clean diagram label</text></svg>\n', 'utf8');

    const failRun = cp.spawnSync(process.execPath, [SCRIPT_PATH, '--files', badFile, '--json'], {
      encoding: 'utf8',
      windowsHide: true,
    });
    assert.equal(failRun.status, 1);
    const parsed = JSON.parse(failRun.stdout);
    assert.equal(parsed.ok, false);
    assert.equal(parsed.violationCount, 1);
    assert.equal(parsed.violations[0].rule, 'no-svg-jargon');

    const passRun = cp.spawnSync(process.execPath, [SCRIPT_PATH, cleanFile], {
      encoding: 'utf8',
      windowsHide: true,
    });
    assert.equal(passRun.status, 0);
    assert.match(passRun.stdout, /PASS/);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
