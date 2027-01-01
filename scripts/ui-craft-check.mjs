#!/usr/bin/env node
/**
 * Mechanical UI/UX & Outward Visual Craft Gate (Bedrock)
 * Enforces the Bedrock UI/UX & Outward Visual Craft Standard across UI renderers,
 * HTML, CSS, SVG, and JSX/TSX. Pure Node.js ESM, zero external dependencies, pure ASCII.
 *
 * Usage:
 *   node scripts/ui-craft-check.mjs [file1 file2 ...]
 *   node scripts/ui-craft-check.mjs --files f1,f2
 *   node scripts/ui-craft-check.mjs --staged [--cwd <dir>]
 *   node scripts/ui-craft-check.mjs --default [--cwd <dir>]
 *   node scripts/ui-craft-check.mjs ... --json
 */
import cp from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const RULES = Object.freeze({
  'no-pill-soup': {
    id: 'no-pill-soup',
    message: 'Avoid pill soup (border-radius: 999px/9999px); use concentric radii (4-10px) or explicit /* craft-allow: ... */',
    extensions: new Set(['.mjs', '.js', '.html', '.css', '.svg', '.tsx', '.jsx']),
  },
  'no-uppercase-css': {
    id: 'no-uppercase-css',
    message: 'Avoid ALL CAPS CSS (text-transform: uppercase); use sentence case',
    extensions: new Set(['.mjs', '.js', '.html', '.css', '.svg', '.tsx', '.jsx']),
  },
  'no-middot-chains': {
    id: 'no-middot-chains',
    message: 'Avoid middot chains (middot / &middot;) in UI copy; use commas or separate layout columns',
    extensions: new Set(['.mjs', '.js', '.html', '.svg', '.tsx', '.jsx']),
  },
  'no-em-dash': {
    id: 'no-em-dash',
    message: 'Avoid em dashes (em-dash / &mdash;) in UI copy or outward visuals',
    extensions: new Set(['.mjs', '.js', '.html', '.svg', '.tsx', '.jsx']),
  },
  'no-thick-left-border': {
    id: 'no-thick-left-border',
    message: 'Avoid thick colored left borders (border-left >= 2px solid); use <= 1px hairlines',
    extensions: new Set(['.mjs', '.js', '.html', '.css', '.svg', '.tsx', '.jsx']),
  },
  'no-svg-jargon': {
    id: 'no-svg-jargon',
    message: 'Avoid internal jargon in outward SVG visuals (.mjs, SSE, HMAC, K198, HTTP 403/503)',
    extensions: new Set(['.svg']),
  },
});

const RULE_PATTERNS = [
  {
    id: 'no-pill-soup',
    re: /border-radius\s*:\s*(?:999|9999)px\b/i,
  },
  {
    id: 'no-uppercase-css',
    re: /text-transform\s*:\s*uppercase\b/i,
  },
  {
    id: 'no-middot-chains',
    re: /&middot;|\u00b7/i,
  },
  {
    id: 'no-em-dash',
    re: /&mdash;|\u2014/i,
  },
  {
    id: 'no-thick-left-border',
    re: /border-left\s*:\s*(?:[2-9]|[1-9]\d+)px\s+solid\b/i,
  },
  {
    id: 'no-svg-jargon',
    re: /\.mjs\b|\bSSE\b|\bHMAC\b|\bK198\b|\bHTTP\s+403\b|\bHTTP\s+503\b/,
  },
];

const UI_ALWAYS_EXTS = new Set(['.html', '.css', '.svg', '.tsx', '.jsx']);
const UI_JS_NAME_RE = /(?:^|[-_/\\])(?:ui|workbench|dashboard|visuals?|renderer|panel|view)(?:[-_.]|$)/i;
const TEST_OR_SELF_RE = /(?:^|[\\/])(?:tests?|__tests__|fixtures)[\\/]|\.(?:test|spec)\.[cm]?[jt]sx?$|(?:^|[\\/])ui-craft-check\.mjs$/i;

export function isUiCraftFile(filePath) {
  const norm = String(filePath || '').replace(/\\/g, '/');
  if (!norm || TEST_OR_SELF_RE.test(norm)) return false;
  const ext = path.extname(norm).toLowerCase();
  if (UI_ALWAYS_EXTS.has(ext)) return true;
  if (ext === '.mjs' || ext === '.js') {
    const base = path.basename(norm);
    return UI_JS_NAME_RE.test(base);
  }
  return false;
}

function stripBlockCommentsPreserveLines(text, ext) {
  let out = text;
  if (ext !== '.svg') {
    let prev;
    do {
      prev = out;
      out = out.replace(/\/\*[\s\S]*?\*\//g, (m) => m.replace(/[^\n]/g, ' '));
    } while (out !== prev);
  }
  if (ext !== '.css') {
    let prev;
    do {
      prev = out;
      out = out.replace(/<!--[\s\S]*?-->/g, (m) => m.replace(/[^\n]/g, ' '));
    } while (out !== prev);
  }
  return out;
}

function stripJsLineComment(line) {
  const m = line.match(/(^|[\s;{}(),])\/\/.*$/);
  if (!m) return line;
  const idx = m.index + m[1].length;
  return line.slice(0, idx);
}

function maskJsRegexLiterals(line) {
  return line.replace(
    /([(=\[,:!?\s])\/(?![/*>\s])((?:\\.|[^/\\\n])+)\/(?:[dgimsuvy]+|(?=[,);]))/g,
    (full, lead) => lead + ' '.repeat(full.length - lead.length)
  );
}

function parseCraftAllow(rawLine) {
  const m = String(rawLine || '').match(/craft-allow(?:\s*:\s*([^\n*<>]+))?/i);
  if (!m) return null;
  const detail = (m[1] || '').trim();
  const explicitRules = Object.keys(RULES).filter((id) =>
    new RegExp(`\\b${id}\\b`, 'i').test(detail)
  );
  return {
    all: explicitRules.length === 0,
    rules: new Set(explicitRules),
  };
}

function isRuleAllowedByLine(rawLines, lineIdx, ruleId) {
  const check = (idx) => {
    if (idx < 0 || idx >= rawLines.length) return false;
    const allow = parseCraftAllow(rawLines[idx]);
    if (!allow) return false;
    return allow.all || allow.rules.has(ruleId);
  };
  return check(lineIdx) || check(lineIdx - 1);
}

function isMarkedEmptyCellFallback(rawLine, prevRawLine) {
  const markerRe = /\bdata-empty-cell\b|empty-cell/i;
  return markerRe.test(rawLine || '') || markerRe.test(prevRawLine || '');
}

export function checkContent(content, filePath = '<memory>.html') {
  const ext = path.extname(String(filePath || '')).toLowerCase() || '.html';
  const rawLines = String(content || '').split(/\r?\n/);
  const stripped = stripBlockCommentsPreserveLines(String(content || ''), ext);
  const strippedLines = stripped.split(/\r?\n/);
  const isJsLike = ext === '.mjs' || ext === '.js' || ext === '.tsx' || ext === '.jsx' || ext === '.html';

  const violations = [];

  for (let i = 0; i < strippedLines.length; i++) {
    let line = strippedLines[i];
    if (isJsLike) {
      line = stripJsLineComment(line);
    }
    if (!line.trim()) continue;

    const lineNoRegex = isJsLike ? maskJsRegexLiterals(line) : line;
    const rawLine = rawLines[i] || '';
    const prevRawLine = i > 0 ? rawLines[i - 1] : '';

    for (const ruleDef of RULE_PATTERNS) {
      const meta = RULES[ruleDef.id];
      if (!meta.extensions.has(ext)) continue;

      const target = (ruleDef.id === 'no-middot-chains' || ruleDef.id === 'no-em-dash')
        ? lineNoRegex
        : line;

      const match = ruleDef.re.exec(target);
      if (!match) continue;

      if (isRuleAllowedByLine(rawLines, i, ruleDef.id)) continue;
      if (ruleDef.id === 'no-em-dash' && isMarkedEmptyCellFallback(rawLine, prevRawLine)) continue;

      violations.push({
        file: filePath,
        line: i + 1,
        rule: ruleDef.id,
        match: match[0],
        message: meta.message,
        snippet: rawLine.trim().slice(0, 140),
      });
    }
  }

  return violations;
}

export function getStagedUiFiles(cwd = process.cwd()) {
  const res = cp.spawnSync('git', ['diff', '--cached', '--name-only', '--diff-filter=ACMR'], {
    cwd,
    encoding: 'utf8',
    windowsHide: true,
  });
  if (res.status !== 0) return [];
  return String(res.stdout || '')
    .split(/\r?\n/)
    .map((s) => s.trim())
    .filter(Boolean)
    .filter((f) => isUiCraftFile(f));
}

export function getDefaultUiFiles(cwd = process.cwd()) {
  const found = [];
  const visualsDir = path.resolve(cwd, 'docs', 'visuals');
  if (fs.existsSync(visualsDir) && fs.statSync(visualsDir).isDirectory()) {
    const entries = fs.readdirSync(visualsDir, { withFileTypes: true })
      .filter((e) => e.isFile() && e.name.toLowerCase().endsWith('.svg'))
      .map((e) => `docs/visuals/${e.name}`)
      .sort();
    found.push(...entries);
  }
  const readmeVisualsScript = path.resolve(cwd, 'scripts', 'build-readme-visuals.mjs');
  if (fs.existsSync(readmeVisualsScript) && fs.statSync(readmeVisualsScript).isFile()) {
    found.push('scripts/build-readme-visuals.mjs');
  }
  return found;
}

export function checkFiles(filePaths, { cwd = process.cwd() } = {}) {
  const checkedFiles = [];
  const missingFiles = [];
  const violations = [];

  for (const fp of filePaths) {
    const abs = path.isAbsolute(fp) ? fp : path.resolve(cwd, fp);
    if (!fs.existsSync(abs) || !fs.statSync(abs).isFile()) {
      missingFiles.push(fp);
      continue;
    }
    const displayPath = path.isAbsolute(fp) ? fp : fp.replace(/\\/g, '/');
    checkedFiles.push(displayPath);
    const content = fs.readFileSync(abs, 'utf8');
    violations.push(...checkContent(content, displayPath));
  }

  return {
    ok: missingFiles.length === 0 && violations.length === 0,
    checkedFiles,
    missingFiles,
    violationCount: violations.length,
    violations,
  };
}

export function formatViolationsText(result) {
  const lines = [];
  if (result.missingFiles && result.missingFiles.length > 0) {
    for (const mf of result.missingFiles) {
      lines.push(`MISSING: ${mf}`);
    }
  }
  for (const v of result.violations) {
    lines.push(`${v.file}:${v.line} [${v.rule}] ${v.snippet}`);
  }
  if (lines.length === 0) {
    lines.push(`ui-craft-check: PASS (${result.checkedFiles.length} file(s), 0 violations)`);
  } else {
    lines.push(`ui-craft-check: FAIL (${result.violationCount} violation(s) across ${result.checkedFiles.length} file(s))`);
  }
  return lines.join('\n');
}

export function parseArgs(argv) {
  const opts = {
    files: [],
    staged: false,
    useDefault: false,
    json: false,
    cwd: process.cwd(),
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--staged') {
      opts.staged = true;
    } else if (a === '--default') {
      opts.useDefault = true;
    } else if (a === '--json') {
      opts.json = true;
    } else if (a === '--cwd' && i + 1 < argv.length) {
      opts.cwd = argv[++i];
    } else if (a === '--files' && i + 1 < argv.length) {
      const parts = argv[++i].split(',').map((s) => s.trim()).filter(Boolean);
      opts.files.push(...parts);
    } else if (a.startsWith('--files=')) {
      const parts = a.slice('--files='.length).split(',').map((s) => s.trim()).filter(Boolean);
      opts.files.push(...parts);
    } else if (!a.startsWith('--')) {
      opts.files.push(a);
    }
  }
  return opts;
}

export function runCli(argv = process.argv.slice(2)) {
  const opts = parseArgs(argv);
  const targets = [...opts.files];

  if (opts.staged) {
    targets.push(...getStagedUiFiles(opts.cwd));
  }
  if (opts.useDefault || (!opts.staged && targets.length === 0)) {
    targets.push(...getDefaultUiFiles(opts.cwd));
  }

  const deduped = [...new Set(targets)];
  const result = checkFiles(deduped, { cwd: opts.cwd });

  if (opts.json) {
    console.log(JSON.stringify(result, null, 2));
  } else {
    console.log(formatViolationsText(result));
  }

  return result.ok ? 0 : 1;
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));
if (isMain) {
  process.exit(runCli());
}
