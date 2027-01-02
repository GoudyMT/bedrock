// Zero-dep Pure-Node IDF lexical rule router (Intake #224-C1 Option 1, v2.6.1).
// Shared by Claude (scripts/kit.mjs:ruleCues via static relative import) and Antigravity
// (user/kit-tools/agy-adapter.cjs:preInvocation).
// Stage 1 runs validated cues in rules/cues.json; Stage 2 runs general, rule-ID-free anchor-IDF lexical matching
// using prebuilt rules/rule-index.json (shipped in RUNTIME_DATA so installed layouts need no rules/*.md).
// Kill switches: KIT_RULE_CUES=off disables Stage 1 + Stage 2; KIT_RULE_ROUTER=off disables Stage 2;
// KIT_RULE_ROUTER=shadow computes Stage 2 without injecting it and logs structured <=400B ASCII JSONL soak records.
// Unified fail-closed symlink check (hasSymlinkSegment + systemLink, matching agy-adapter.cjs:hasLink):
// symlinked rule-index.json or parent warns once on stderr and disables ONLY Stage 2 -- Stage 1 cues stay active.
// O(N) ReDoS-free (2000-char prefix slice, Set tokenization).
import fs from 'node:fs';
import path from 'node:path';

export const CUE_TEXT_MAX = 2000;
export const MAX_ROUTED_RULES = 2;
export const MAX_STAGE2_QUOTE_BYTES = 500;
export const SHADOW_SOAK_MIN_RUNS = 10;

// Matches agy-adapter.cjs:systemLink so macOS /var, /tmp, /etc system links are never false-blocked.
export const systemLink = (p) => process.platform === 'darwin' && ['/var', '/tmp', '/etc'].includes(p);

// Minimal English stop words: intentionally preserves domain-bearing words used in base rule tags
// (before, after, session, rule, rules, one, two, end, out, new) so base tag phrases remain intact.
const STOP = new Set([
  'a', 'an', 'the', 'is', 'am', 'are', 'was', 'were', 'be', 'been', 'being',
  'i', 'my', 'me', 'we', 'our', 'us', 'you', 'your', 'they', 'their', 'he', 'she', 'it', 'its',
  'to', 'of', 'in', 'on', 'at', 'by', 'for', 'from', 'with', 'into', 'onto', 'over', 'under', 'about',
  'and', 'or', 'but', 'not', 'no', 'nor', 'so', 'if', 'then', 'than', 'that', 'this', 'these', 'those',
  'do', 'does', 'did', 'done', 'has', 'have', 'had', 'can', 'could', 'will', 'would', 'shall', 'should', 'may', 'might', 'must',
  'what', 'which', 'who', 'whom', 'how', 'when', 'where', 'why', 'any', 'all', 'some', 'each', 'only',
  'now', 'here', 'there', 'just', 'also', 'too', 'very', 'more', 'most', 'still', 'yet', 'during', 'out', 'next', 'first',
  'make', 'made', 'get', 'got', 'go', 'going', 'use', 'using', 'used',
  'want', 'need', 'needs', 'like', 'know', 'say', 'says', 'said', 'ask', 'asked', 'please', 'help',
]);

export function normToken(raw) {
  let w = String(raw || '').toLowerCase().replace(/^[^a-z0-9]+|[^a-z0-9]+$/g, '');
  if (!w || w.length < 2) return '';
  if (STOP.has(w)) return '';
  if (w.length > 6 && w.endsWith('ation')) w = w.slice(0, -5);
  else if (w.length > 6 && w.endsWith('ison')) w = w.slice(0, -4);
  else if (w.length > 5 && w.endsWith('ion')) w = w.slice(0, -3);
  else if (w.length > 5 && w.endsWith('ies')) w = w.slice(0, -3) + 'y';
  else if (w.length > 5 && w.endsWith('ied')) w = w.slice(0, -3) + 'y';
  else if (w.length > 5 && w.endsWith('ing')) w = w.slice(0, -3);
  else if (w.length > 4 && w.endsWith('ed')) w = w.slice(0, -2);
  else if (w.length > 4 && w.endsWith('es') && !w.endsWith('ses')) w = w.slice(0, -2);
  else if (w.length > 3 && w.endsWith('s') && !w.endsWith('ss') && !w.endsWith('us')) w = w.slice(0, -1);
  if (w.length > 4 && w.endsWith('e') && !w.endsWith('ee')) w = w.slice(0, -1);
  return STOP.has(w) ? '' : w;
}

export function tokenize(text) {
  const parts = String(text || '').toLowerCase().split(/[^a-z0-9]+/);
  const out = [];
  for (const p of parts) {
    const t = normToken(p);
    if (t) out.push(t);
  }
  return out;
}

// Fail-closed symlink/junction check matching agy-adapter.cjs:hasLink exactly:
// any readlink-able segment or non-ENOENT/ENOTDIR lstat error counts as a link; systemLink() exempted.
export function hasSymlinkSegment(targetPath) {
  try {
    let cur = path.resolve(targetPath);
    for (;;) {
      try {
        const st = fs.lstatSync(cur);
        if (!systemLink(cur)) {
          if (st.isSymbolicLink()) return true;
          try { fs.readlinkSync(cur); return true; } catch { /* not a link */ }
        }
      } catch (e) {
        if (!e || (e.code !== 'ENOENT' && e.code !== 'ENOTDIR')) return true;
      }
      const parent = path.dirname(cur);
      if (parent === cur) return false;
      cur = parent;
    }
  } catch {
    return true;
  }
}

function parseModuleLocal(source) {
  const text = String(source || '').replace(/\r\n/g, '\n');
  const m = text.match(/^---\n([\s\S]*?)\n---\n/);
  if (!m) return null;
  const meta = { paths: [], tags: {} };
  for (const line of m[1].split('\n')) {
    const item = line.match(/^\s+- "(.*)"$/);
    if (item) { meta.paths.push(item[1]); continue; }
    const tag = line.match(/^\s+([a-z0-9-]+):\s*(.+)$/);
    if (tag) { meta.tags[tag[1]] = tag[2].split(',').map((w) => w.trim()).filter(Boolean); continue; }
    const kv = line.match(/^(\w+):\s*(.*)$/);
    if (kv && kv[2]) meta[kv[1]] = kv[2];
  }
  return { meta, body: text.slice(m[0].length).replace(/^\n/, '') };
}

function headingsLocal(text) {
  const out = [];
  let fenced = false;
  text.split('\n').forEach((l, i) => {
    if (/^\s*```/.test(l)) { fenced = !fenced; return; }
    const m = !fenced && l.match(/^(#{2,3}) (.*?)(?: \{#([^}]+)\})?\s*$/);
    if (m && m[3]) out.push({ level: m[1].length, title: m[2], id: m[3], line: i + 1 });
  });
  return out;
}

// Split a paragraph into complete sentences without ever cutting mid-sentence or inside code/parens.
function splitCompleteSentences(paragraph) {
  let text = String(paragraph || '');
  let prev;
  do {
    prev = text;
    text = text.replace(/\s*<!--[\s\S]*?-->\s*$/g, '');
  } while (text !== prev);
  text = text.trim();
  if (!text) return [];
  const out = [];
  let start = 0;
  let depth = 0;
  let inCode = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (ch === '`') { inCode = !inCode; continue; }
    if (inCode) continue;
    if (ch === '(') depth += 1;
    else if (ch === ')' && depth > 0) depth -= 1;
    if (depth === 0 && (ch === '.' || ch === '!' || ch === '?')) {
      const next = text[i + 1];
      if (ch === '.' && /^\d+$/.test(text.slice(start, i).trim())) continue;
      const prev = i > 0 ? text[i - 1] : '';
      if (ch === '.' && /[a-z0-9]/i.test(prev) && next && /[a-z0-9]/i.test(next)) continue;
      if (next === '"' || next === ')' || next === '*') {
        let end = i + 1;
        while (end < text.length && /["')*]/.test(text[end])) end++;
        if (end >= text.length || /\s/.test(text[end])) {
          out.push(text.slice(start, end).trim());
          start = end;
          while (start < text.length && /\s/.test(text[start])) start++;
          i = start - 1;
        }
        continue;
      }
      if (!next || /\s/.test(next)) {
        out.push(text.slice(start, i + 1).trim());
        start = i + 1;
        while (start < text.length && /\s/.test(text[start])) start++;
        i = start - 1;
      }
    }
  }
  if (start < text.length) {
    const tail = text.slice(start).trim();
    if (tail) out.push(tail);
  }
  return out;
}

export function hasBalancedParens(text) {
  let depth = 0;
  let inCode = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (ch === '`') { inCode = !inCode; continue; }
    if (inCode) continue;
    if (ch === '(') depth += 1;
    else if (ch === ')') {
      depth -= 1;
      if (depth < 0) return false;
    }
  }
  return depth === 0 && !inCode;
}

// Check that a segment starts cleanly on a complete sentence or line/list boundary in sourceText when provided.
function hasCleanStart(seg, sourceText) {
  if (/^(?:is|are|was|were|be|been|being|and|or|but|that|which|who|to|of|in|for|with|by|at|on|from|then|so|as)\b/.test(seg)) {
    return false;
  }
  if (/^[,;:)\]]/.test(seg)) return false;
  if (typeof sourceText !== 'string') {
    return /^[A-Z0-9*"'`]/.test(seg);
  }
  let pos = sourceText.indexOf(seg);
  if (pos < 0) return false;
  while (pos >= 0) {
    if (pos === 0) return true;
    const before = sourceText.slice(Math.max(0, pos - 64), pos);
    // Start of line, list bullet/number at start of line, or start of a new sentence (NEVER after ';')
    if (/(?:^|\r|\n)$/.test(before)) return true;
    if (/(?:^|\n)[ \t]*(?:[-*]|\d+\.)\s+$/.test(before)) return true;
    if (/[.!?]["')*]*\s+$/.test(before)) return true;
    pos = sourceText.indexOf(seg, pos + 1);
  }
  return false;
}

// Verify a quote (possibly joined by ' ... ') has zero mid-sentence chops at BOTH starts and ends,
// with NO curated-segment exemption: every segment has balanced parens/backticks, clean start,
// NEVER ends with ';', ':', ':**', ',', '-', '/' or a dangling word, and ends cleanly on [.!?]
// (optionally followed by ["')*]) OR strictly at a newline/EOF line boundary in sourceText (NEVER at ';').
export function isCleanQuote(quote, sourceText = null) {
  const q = String(quote || '').trim();
  if (!q || Buffer.byteLength(q, 'utf8') > MAX_STAGE2_QUOTE_BYTES) return false;
  const segments = q.split(' ... ');
  for (let i = 0; i < segments.length; i++) {
    const seg = segments[i].trim();
    if (seg.length < 16) return false;
    if (!hasBalancedParens(seg)) return false;
    if (!hasCleanStart(seg, sourceText)) return false;
    // Reject trailing ':', ':**', ';', ',', '-', '/' on EVERY segment (no bold lead-in or semicolon stops!)
    if (/[:,;\-\/]$/.test(seg)) return false;
    if (/:\*\*$/.test(seg)) return false;
    if (/\b(?:not|and|or|the|a|an|to|of|in|for|with|by|at|on|from|that|this)$/i.test(seg)) return false;
    const endsSentence = /[.!?]["')*]*$/.test(seg);
    if (!endsSentence) {
      if (typeof sourceText !== 'string') return false;
      const idx = sourceText.indexOf(seg);
      if (idx < 0) return false;
      const after = sourceText[idx + seg.length];
      if (after !== undefined && after !== '\n' && after !== '\r') {
        return false;
      }
    }
  }
  return true;
}

// Trim a single verbatim segment to <= maxBytes ONLY at a complete sentence boundary
// (NEVER cuts at ';', ':', ':**', or mid-sentence at a plain space).
function trimVerbatimAtBoundary(text, maxBytes) {
  let s = String(text || '');
  let prev;
  do {
    prev = s;
    s = s.replace(/\s*<!--[\s\S]*?-->\s*$/g, '');
  } while (s !== prev);
  s = s.trim();
  const isBadEnd = (x) => /(?::(?:\*\*)?|[;,\-\/])$/.test(x);
  if (Buffer.byteLength(s, 'utf8') <= maxBytes) {
    if (!isBadEnd(s) && hasBalancedParens(s)) return s;
  }

  const sents = splitCompleteSentences(s);
  const picked = [];
  for (const sent of sents) {
    if (isBadEnd(sent) || !hasBalancedParens(sent)) break;
    if (!/[.!?]["')*]*$/.test(sent)) break;
    const cand = picked.length ? `${picked.join(' ')} ${sent}` : sent;
    if (Buffer.byteLength(cand, 'utf8') <= maxBytes) picked.push(sent);
    else break;
  }
  return picked.join(' ');
}

// Fit an array of verbatim segments joined by ' ... ' into <= maxBytes cleanly (zero mid-sentence chop).
export function fitQuoteSegments(segments, maxBytes = MAX_STAGE2_QUOTE_BYTES) {
  const clean = (segments || []).map((x) => {
    let s = String(x || '');
    let prev;
    do {
      prev = s;
      s = s.replace(/\s*<!--[\s\S]*?-->\s*$/g, '');
    } while (s !== prev);
    return s.trim();
  }).filter(Boolean);
  if (clean.length === 0) return '';
  const sep = ' ... ';
  const sepBytes = Buffer.byteLength(sep, 'utf8');
  const isBadEnd = (c) => /(?::(?:\*\*)?|[;,\-\/])$/.test(c);
  const full = clean.join(sep);
  if (Buffer.byteLength(full, 'utf8') <= maxBytes && clean.every((c) => !isBadEnd(c) && hasBalancedParens(c))) {
    return full;
  }

  const out = [];
  let used = 0;
  for (let i = 0; i < clean.length; i++) {
    const seg = clean[i];
    const extraSep = out.length > 0 ? sepBytes : 0;
    const rem = maxBytes - used - extraSep;
    if (rem < 40) break;
    if (Buffer.byteLength(seg, 'utf8') <= rem && !isBadEnd(seg) && hasBalancedParens(seg)) {
      out.push(seg);
      used += extraSep + Buffer.byteLength(seg, 'utf8');
    } else if (out.length === 0) {
      const trimmed = trimVerbatimAtBoundary(seg, rem);
      if (trimmed) {
        out.push(trimmed);
        used += Buffer.byteLength(trimmed, 'utf8');
      }
    } else {
      const trimmed = trimVerbatimAtBoundary(seg, rem);
      if (trimmed && trimmed.length >= 24) {
        out.push(trimmed);
        used += extraSep + Buffer.byteLength(trimmed, 'utf8');
      }
      break;
    }
  }
  return out.join(sep);
}

// Extract operative verbatim rule/steps from a rule section -- ZERO mid-sentence chop,
// skips "Why:" rationale and colon intros, keeps consecutive numbered steps,
// ONLY picks complete sentences (never splits on ';'), checks never / security / stop clauses INDEPENDENTLY
// without ever squeezing or chopping the primary complete sentence, and enforces <= MAX_STAGE2_QUOTE_BYTES (500 B).
export function extractVerbatimQuote(sectionLines, maxBytes = MAX_STAGE2_QUOTE_BYTES) {
  const paragraphs = [];
  let fenced = false;
  for (const raw of sectionLines) {
    const line = raw.trim();
    if (/^```/.test(line)) { fenced = !fenced; continue; }
    if (fenced) continue;
    if (!line || line.startsWith('#') || line.startsWith('|') || line.startsWith('<!--')) continue;
    if (line.length < 20) continue;
    const cleaned = line.replace(/^[-*]\s+/, '').replace(/\s*<!--[\s\S]*?-->\s*$/g, '').trim();
    if (cleaned.length >= 20) paragraphs.push(cleaned);
  }
  if (paragraphs.length === 0) return '';

  // Skip leading "Why:" rationale lines, colon-ending intro headers, and paragraphs with no complete <=maxBytes sentence
  const isWhy = (p) => /^why:/i.test(p);
  const isColonIntro = (p) => /:(?:\*\*)?$/.test(p);
  const hasFittingSentence = (p) => Boolean(trimVerbatimAtBoundary(p, maxBytes));
  const isOperative = (p) => /^\d+\.\s/.test(p) || /^\*\*/.test(p) || p.length >= 90;
  let startIdx = paragraphs.findIndex((p) => !isWhy(p) && !isColonIntro(p) && isOperative(p) && hasFittingSentence(p));
  if (startIdx < 0) startIdx = paragraphs.findIndex((p) => !isWhy(p) && !isColonIntro(p) && hasFittingSentence(p));
  if (startIdx < 0) startIdx = paragraphs.findIndex((p) => !isWhy(p) && hasFittingSentence(p));
  if (startIdx < 0) startIdx = 0;

  // Build primary segment(s): if starting on a numbered list ("1. ..."), collect consecutive numbered steps
  const primaryParts = [];
  if (/^1\.\s/.test(paragraphs[startIdx])) {
    let expectedNum = 1;
    for (let i = startIdx; i < paragraphs.length; i++) {
      const m = /^(\d+)\.\s/.exec(paragraphs[i]);
      if (!m || Number(m[1]) !== expectedNum) break;
      const cand = [...primaryParts, paragraphs[i]].join(' ... ');
      if (primaryParts.length > 0 && Buffer.byteLength(cand, 'utf8') > maxBytes - 110) break;
      primaryParts.push(paragraphs[i]);
      expectedNum += 1;
    }
  } else {
    primaryParts.push(paragraphs[startIdx]);
  }

  // Strip trailing "Why: ..." rationale sentences from primaryParts when making room for critical extras
  const stripTrailingWhy = (p) => {
    const sents = splitCompleteSentences(p);
    if (sents.length > 1 && /^why:/i.test(sents[sents.length - 1])) {
      return sents.slice(0, -1).join(' ');
    }
    return p;
  };
  const trimmedPrimaryParts = primaryParts.map(stripTrailingWhy);
  const primaryFullFitted = fitQuoteSegments(trimmedPrimaryParts, maxBytes);
  const firstPrimarySent = trimmedPrimaryParts.length === 1
    ? (splitCompleteSentences(trimmedPrimaryParts[0])[0] || trimmedPrimaryParts[0])
    : trimmedPrimaryParts[0];
  const minPrimaryBytes = Buffer.byteLength(firstPrimarySent, 'utf8');

  // Independently check critical guard clauses: never, security, stop, never granted, superseded, temp files, refuses, temporary
  const independentPatterns = [
    { key: 'never', re: /\bnever\b/i },
    { key: 'security', re: /\bsecurity\b/i },
    { key: 'stop', re: /\bstop\b/i },
    { key: 'never-granted', re: /\bnever granted\b/i },
    { key: 'superseded', re: /\bsuperseded\b/i },
    { key: 'temp-files', re: /\btemp files\b/i },
    { key: 'refuses', re: /\brefuses\b/i },
    { key: 'temporary', re: /\btemporary\b/i },
  ];

  const operativeParas = paragraphs.filter((p) => !isWhy(p));
  const sectionText = operativeParas.join('\n');
  const sepBytes = Buffer.byteLength(' ... ', 'utf8');
  const maxExtrasBudget = Math.max(0, maxBytes - minPrimaryBytes - sepBytes);
  const extras = [];
  const usedExtras = new Set();
  let extrasUsed = 0;

  for (const { re } of independentPatterns) {
    if (!re.test(sectionText)) continue;
    const currentMin = [primaryFullFitted || firstPrimarySent, ...extras].join(' ... ');
    if (re.test(currentMin)) continue;
    const remForExtra = maxExtrasBudget - extrasUsed - (extras.length > 0 ? sepBytes : 0);
    if (remForExtra < 24) continue;
    // Pick the best matching COMPLETE verbatim sentence that fits without chopping the primary sentence
    let bestHit = null;
    let bestBold = false;
    for (const para of operativeParas) {
      for (const sent of splitCompleteSentences(para)) {
        if (!re.test(sent)) continue;
        if (!hasBalancedParens(sent) || /(?::(?:\*\*)?|[;,\-\/])$/.test(sent) || !/[.!?]["')*]*$/.test(sent)) continue;
        if (Buffer.byteLength(sent, 'utf8') > remForExtra) continue;
        if (usedExtras.has(sent) || trimmedPrimaryParts.includes(sent) || (primaryFullFitted && primaryFullFitted.includes(sent))) continue;
        const isBold = primaryParts.length === 1 && /^\*\*/.test(sent);
        if (!bestHit || (isBold && !bestBold) || (isBold === bestBold && sent.length < bestHit.length)) {
          bestHit = sent;
          bestBold = isBold;
        }
      }
    }
    if (bestHit) {
      extras.push(bestHit);
      usedExtras.add(bestHit);
      extrasUsed += (extras.length > 1 ? sepBytes : 0) + Buffer.byteLength(bestHit, 'utf8');
    }
  }

  if (extras.length === 0) {
    return fitQuoteSegments(primaryParts, maxBytes);
  }
  const fullWithExtras = fitQuoteSegments([...trimmedPrimaryParts, ...extras], maxBytes);
  if (fullWithExtras && Buffer.byteLength(fullWithExtras, 'utf8') <= maxBytes && extras.every((e) => fullWithExtras.includes(e))) {
    return fullWithExtras;
  }
  const primaryBudget = maxBytes - extrasUsed - sepBytes;
  const fittedPrimary = fitQuoteSegments(trimmedPrimaryParts, primaryBudget);
  if (!fittedPrimary) {
    return fitQuoteSegments(primaryParts, maxBytes);
  }
  return fitQuoteSegments([fittedPrimary, ...extras], maxBytes);
}

/**
 * Deterministic JSON-serializable rule index built during `kit.mjs build` and shipped in RUNTIME_DATA
 * as `rules/rule-index.json` so both Claude and AGY installed layouts run Stage 2 IDF routing without
 * needing `rules/*.md` on disk. Every Stage-2 quote is strictly capped at <= MAX_STAGE2_QUOTE_BYTES (500 B).
 */
export function buildRuleIndexData(kit) {
  const dir = path.join(kit, 'rules');
  const files = fs.readdirSync(dir).filter((n) => n.endsWith('.md')).sort();
  const cuesPath = path.join(dir, 'cues.json');
  let cuesList = [];
  try {
    cuesList = JSON.parse(fs.readFileSync(cuesPath, 'utf8')).cues || [];
  } catch {
    cuesList = [];
  }
  const cueByRule = new Map();
  for (const c of cuesList) {
    if (c && c.rule && !cueByRule.has(c.rule)) cueByRule.set(c.rule, c);
  }

  const rules = [];
  const df = new Map();
  const anchorDf = new Map();
  for (const f of files) {
    const parsed = parseModuleLocal(fs.readFileSync(path.join(dir, f), 'utf8'));
    if (!parsed || !parsed.meta.id) continue;
    const { meta, body } = parsed;
    const home = meta.id === 'core'
      ? 'AGENTS.md'
      : meta.load === 'files'
        ? `.claude/rules/${meta.id}.md`
        : `standards/${meta.id}.md`;
    const lines = body.split('\n');
    const hs = headingsLocal(body);
    for (let i = 0; i < hs.length; i++) {
      const h = hs[i];
      const secLines = lines.slice(h.line, i + 1 < hs.length ? hs[i + 1].line - 1 : lines.length);
      const secText = secLines.join(' ');
      const rawTags = meta.tags[h.id] || [];
      const idTokens = [...new Set(tokenize(h.id.replace(/-/g, ' ')))].sort();
      const titleTokens = tokenize(h.title);
      const tagTokens = rawTags.flatMap((t) => tokenize(t));
      const anchorTokens = [...new Set([...idTokens, ...titleTokens, ...tagTokens])].sort();
      for (const tok of anchorTokens) anchorDf.set(tok, (anchorDf.get(tok) || 0) + 1);
      const bodySet = new Set([...anchorTokens, ...tokenize(secText)]);
      for (const tok of bodySet) df.set(tok, (df.get(tok) || 0) + 1);
      const tagPhrases = rawTags
        .map((t) => [...new Set(tokenize(t))])
        .filter((arr) => arr.length >= 2);
      const cueEntry = cueByRule.get(h.id);
      const kitBase = path.resolve(kit);
      const cueSourcePath = cueEntry && cueEntry.source ? path.resolve(kitBase, cueEntry.source) : null;
      const cueRel = cueSourcePath ? path.relative(kitBase, cueSourcePath) : '';
      const cueInKit = Boolean(cueSourcePath && cueRel && !cueRel.startsWith('..') && !path.isAbsolute(cueRel));
      const cueSourceText = cueInKit && fs.existsSync(cueSourcePath)
        ? fs.readFileSync(cueSourcePath, 'utf8').replace(/\r\n/g, '\n')
        : null;
      let quote = '';
      let usedCue = false;
      if (
        cueEntry
        && Array.isArray(cueEntry.quotes)
        && cueEntry.quotes.length
        && cueSourceText
        && cueEntry.quotes.every((q) => isCleanQuote(q, cueSourceText))
      ) {
        const cueCand = fitQuoteSegments(cueEntry.quotes, MAX_STAGE2_QUOTE_BYTES);
        if (isCleanQuote(cueCand, cueSourceText)) {
          quote = cueCand;
          usedCue = true;
        }
      }
      if (!quote) {
        const rawQuote = extractVerbatimQuote(secLines, MAX_STAGE2_QUOTE_BYTES);
        quote = fitQuoteSegments(rawQuote.split(' ... '), MAX_STAGE2_QUOTE_BYTES);
      }
      const sourceForCheck = usedCue ? cueSourceText : body;
      // P1-B + P2-1 build-time gate: fail closed if ANY rule quote exceeds 500B or chops at start/end (ZERO curated exemption!)
      if (!isCleanQuote(quote, sourceForCheck)) {
        throw new Error(`buildRuleIndexData: rule "${h.id}" produced an unclean or mid-sentence-chopped quote (${Buffer.byteLength(quote, 'utf8')}B): ${quote}`);
      }
      rules.push({
        id: h.id,
        home: (usedCue && cueEntry.home) || home,
        source: (usedCue && cueEntry.source) || `rules/${f}`,
        idTokens,
        anchorTokens,
        tagPhrases,
        quote,
      });
    }
  }
  const dfObj = {};
  for (const k of [...df.keys()].sort()) dfObj[k] = df.get(k);
  const anchorDfObj = {};
  for (const k of [...anchorDf.keys()].sort()) anchorDfObj[k] = anchorDf.get(k);
  return {
    version: 2,
    N: Math.max(1, rules.length),
    df: dfObj,
    anchorDf: anchorDfObj,
    rules,
  };
}

function hydrateIndex(raw, cuesList) {
  const N = Math.max(1, Number(raw && raw.N) || (raw && raw.rules ? raw.rules.length : 1));
  const dfMap = new Map(Object.entries((raw && raw.df) || {}));
  const anchorDfMap = new Map(Object.entries((raw && raw.anchorDf) || (raw && raw.df) || {}));
  const rules = ((raw && raw.rules) || []).map((r) => ({
    id: r.id,
    home: r.home,
    source: r.source,
    idSet: new Set(r.idTokens || []),
    anchorSet: new Set(r.anchorTokens || []),
    tagPhrases: Array.isArray(r.tagPhrases) ? r.tagPhrases : [],
    quote: r.quote || '',
  }));
  const idf = (tok) => Math.log((N + 1) / ((dfMap.get(tok) || 0) + 1)) + 1;
  const anchorIdf = (tok) => Math.log((N + 1) / ((anchorDfMap.get(tok) || 0) + 1)) + 1;
  return { rules, cuesList, idf, anchorIdf, hasIndex: rules.length > 0 };
}

const INDEX_CACHE = new Map();
const WARNED_MISSING = new Set();

function warnOnce(key, msg) {
  if (!WARNED_MISSING.has(key)) {
    WARNED_MISSING.add(key);
    process.stderr.write(`[kit-rule-router] warning: ${msg}\n`);
  }
}

export function loadRuleIndex(kit) {
  const dir = path.join(kit, 'rules');
  if (!fs.existsSync(dir)) return null;
  const cuesPath = path.join(dir, 'cues.json');
  const indexPath = path.join(dir, 'rule-index.json');

  // N5: Stage 1 cues (rules/cues.json) always load when readable -- symlink checks NEVER silently kill Stage 1.
  let cuesMtime = 'none';
  try { cuesMtime = String(fs.statSync(cuesPath).mtimeMs); } catch { /* none */ }
  let cuesList = [];
  try { cuesList = JSON.parse(fs.readFileSync(cuesPath, 'utf8')).cues || []; } catch { cuesList = []; }

  // N5: If rule-index.json OR any parent folder (rules/, kit/, ~/.claude) is a symlink/junction,
  // warn once on stderr and disable ONLY Stage 2 -- Stage 1 cues stay active!
  if (hasSymlinkSegment(indexPath)) {
    warnOnce(`linkidx:${indexPath}`, `refused symlinked Stage-2 rule-index path at ${indexPath}; Stage 1 cues remain active`);
    return { rules: [], cuesList, idf: () => 1, anchorIdf: () => 1, hasIndex: false };
  }

  let indexMtime = 'none';
  try { indexMtime = String(fs.statSync(indexPath).mtimeMs); } catch { /* none */ }

  if (indexMtime !== 'none') {
    const sig = `json:${indexMtime}|cues:${cuesMtime}`;
    const cached = INDEX_CACHE.get(kit);
    if (cached && cached.sig === sig) return cached.index;
    try {
      const raw = JSON.parse(fs.readFileSync(indexPath, 'utf8'));
      const index = hydrateIndex(raw, cuesList);
      INDEX_CACHE.set(kit, { sig, index });
      return index;
    } catch (e) {
      warnOnce(`parse:${indexPath}`, `invalid rule-index.json at ${indexPath} (${e.message}); falling back to Stage 1 cues`);
      return { rules: [], cuesList, idf: () => 1, anchorIdf: () => 1, hasIndex: false };
    }
  }

  // Fallback for synthetic/dev fixtures that have rules/*.md without prebuilt rules/rule-index.json
  let mdFiles = [];
  try { mdFiles = fs.readdirSync(dir).filter((n) => n.endsWith('.md')).sort(); } catch { mdFiles = []; }
  if (mdFiles.length === 0) {
    warnOnce(`missing:${indexPath}`, `rules/rule-index.json missing under ${kit}; Stage 2 IDF router unavailable`);
    return { rules: [], cuesList, idf: () => 1, anchorIdf: () => 1, hasIndex: false };
  }
  let sig = `md:${cuesMtime}|`;
  for (const f of mdFiles) {
    try { sig += `${f}:${fs.statSync(path.join(dir, f)).mtimeMs}|`; } catch { /* skip */ }
  }
  const cached = INDEX_CACHE.get(kit);
  if (cached && cached.sig === sig) return cached.index;
  const raw = buildRuleIndexData(kit);
  const index = hydrateIndex(raw, cuesList);
  INDEX_CACHE.set(kit, { sig, index });
  return index;
}

function phraseMatchesInWindow(qSeq, phraseTokens, windowSize = 8) {
  if (phraseTokens.length < 2 || qSeq.length < phraseTokens.length) return false;
  const positions = phraseTokens.map((pt) => {
    const idxs = [];
    for (let i = 0; i < qSeq.length; i++) if (qSeq[i] === pt) idxs.push(i);
    return idxs;
  });
  if (positions.some((p) => p.length === 0)) return false;
  for (const start of positions[0]) {
    let ok = true;
    for (let k = 1; k < positions.length; k++) {
      if (!positions[k].some((pos) => Math.abs(pos - start) <= windowSize)) {
        ok = false;
        break;
      }
    }
    if (ok) return true;
  }
  return false;
}

// N4: append one <=400B ASCII shadow-soak JSONL record (never logs raw prompt text; refuses symlinks).
export function writeShadowRecord(logPath, record) {
  if (!logPath || typeof logPath !== 'string') return false;
  const abs = path.resolve(logPath);
  if (hasSymlinkSegment(abs)) {
    warnOnce(`shadowlink:${abs}`, `refused symlinked shadow log path ${abs}`);
    return false;
  }
  const line = JSON.stringify(record);
  if (Buffer.byteLength(line, 'utf8') > 400 || /[^\x20-\x7e]/.test(line)) return false;
  try {
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.appendFileSync(abs, line + '\n', 'utf8');
    return true;
  } catch {
    return false;
  }
}

export function logShadowCrash({ env = process.env, host = 'claude', promptBytes = 0, elapsedMs = 0 } = {}) {
  const mode = String((env && env.KIT_RULE_ROUTER) || '').toLowerCase();
  const logPath = env && env.KIT_RULE_ROUTER_SHADOW_LOG;
  if (mode !== 'shadow' || !logPath) return false;
  return writeShadowRecord(logPath, {
    ts: new Date().toISOString(),
    host: String(host || 'claude'),
    mode: 'shadow',
    stage1: [],
    stage2: [],
    collision: false,
    crash: true,
    stage1Count: 0,
    stage2Count: 0,
    lineCount: 0,
    elapsedMs: Math.max(0, Number(elapsedMs) || 0),
    promptBytes: Math.max(0, Number(promptBytes) || 0),
  });
}

export function evaluateRouterShadowSoak(records = [], { minRuns = SHADOW_SOAK_MIN_RUNS } = {}) {
  const byHost = new Map();
  for (const r of records || []) {
    const h = String((r && r.host) || 'unknown');
    if (!byHost.has(h)) byHost.set(h, []);
    byHost.get(h).push(r);
  }
  const hosts = {};
  let allPass = byHost.size > 0;
  for (const [host, rows] of byHost.entries()) {
    let streak = 0;
    let maxStreak = 0;
    let collisions = 0;
    let crashes = 0;
    for (const row of rows) {
      const bad = !row
        || row.collision === true
        || row.crash === true
        || (Number(row.stage2Count) > 0 && Number(row.lineCount) > MAX_ROUTED_RULES);
      if (row && row.collision === true) collisions += 1;
      if (row && row.crash === true) crashes += 1;
      if (bad) streak = 0;
      else {
        streak += 1;
        if (streak > maxStreak) maxStreak = streak;
      }
    }
    const pass = streak >= minRuns && collisions === 0 && crashes === 0;
    if (!pass) allPass = false;
    hosts[host] = { total: rows.length, contiguousClean: streak, maxStreak, collisions, crashes, pass };
  }
  return { ok: allPass, minRuns, hosts };
}

export function routeRulesDetailed({ kit, prompt = '', env = process.env, maxRules = MAX_ROUTED_RULES, host = 'claude' } = {}) {
  const t0 = Date.now();
  const routerMode = String((env && env.KIT_RULE_ROUTER) || 'on').toLowerCase();
  const shadowMode = routerMode === 'shadow';
  try {
    if (env && env.KIT_RULE_CUES === 'off') {
      return { stage1: [], stage2: [], lines: [], text: '', cuesDisabled: true, routerDisabled: true, shadowMode: false, shadowRecord: null };
    }
    if (!kit) return { stage1: [], stage2: [], lines: [], text: '', cuesDisabled: false, routerDisabled: false, shadowMode: false, shadowRecord: null };
    const cuesPath = path.join(kit, 'rules', 'cues.json');
    if (!fs.existsSync(cuesPath)) {
      return { stage1: [], stage2: [], lines: [], text: '', cuesDisabled: false, routerDisabled: false, shadowMode: false, shadowRecord: null };
    }
    const text = String(prompt || '').slice(0, CUE_TEXT_MAX);
    if (!text.trim()) return { stage1: [], stage2: [], lines: [], text: '', cuesDisabled: false, routerDisabled: false, shadowMode: false, shadowRecord: null };

    const idx = loadRuleIndex(kit);
    if (!idx) return { stage1: [], stage2: [], lines: [], text: '', cuesDisabled: false, routerDisabled: false, shadowMode: false, shadowRecord: null };

    // Stage 1: curated verbatim cues in rules/cues.json (P2-a: uncapped -- preserves exact base behavior)
    const stage1Ids = [];
    const results = [];
    const seenIds = new Set();
    for (const c of idx.cuesList) {
      try {
        if (new RegExp(c.when, 'i').test(text)) {
          results.push(`rule:${c.rule} (${c.home}): ${c.quotes.join(' ... ')}`);
          stage1Ids.push(c.rule);
          seenIds.add(c.rule);
        }
      } catch { /* ignore invalid regex */ }
    }

    if (routerMode === 'off') {
      return { stage1: stage1Ids, stage2: [], lines: results, text: results.join('\n'), cuesDisabled: false, routerDisabled: true, shadowMode: false, shadowRecord: null };
    }

    // Compute raw Stage 2 candidates BEFORE deduplicating against Stage 1 or capping at maxRules,
    // so N4 shadow-soak collision detection genuinely detects overlap or cap overflow.
    const rawStage2Ids = [];
    const rawStage2ById = new Map();

    const explicitIds = [...text.matchAll(/\brule:([a-z0-9-]+)\b/gi)].map((m) => m[1].toLowerCase());
    for (const eid of explicitIds) {
      if (rawStage2ById.has(eid)) continue;
      const r = idx.rules.find((x) => x.id === eid);
      if (r && r.quote) {
        rawStage2Ids.push(r.id);
        rawStage2ById.set(r.id, r);
      }
    }

    if (rawStage2Ids.length === 0) {
      const qSeq = tokenize(text);
      const qSet = new Set(qSeq);
      if (qSet.size >= 2 && idx.rules.length > 0) {
        const scored = [];
        for (const r of idx.rules) {
          if (!r.quote) continue;
          const matched = [];
          let scoreSum = 0;
          let highCount = 0;
          let uniqueAnchorCount = 0;
          let idHits = 0;
          for (const tok of qSet) {
            if (!r.anchorSet.has(tok)) continue;
            const w = (idx.idf(tok) + idx.anchorIdf(tok)) / 2;
            matched.push(tok);
            scoreSum += w;
            if (w >= 3.0) highCount += 1;
            if (idx.anchorIdf(tok) >= 3.7) uniqueAnchorCount += 1;
            if (r.idSet.has(tok)) idHits += 1;
          }
          if (matched.length < 2) continue;

          let phraseBonus = 0;
          let strongPhrase = false;
          for (const p of r.tagPhrases) {
            if (phraseMatchesInWindow(qSeq, p, 8)) {
              const pIdf = p.reduce((s, t) => s + (idx.idf(t) + idx.anchorIdf(t)) / 2, 0);
              const hasUnique = p.some((t) => idx.anchorIdf(t) >= 3.7);
              if (hasUnique && pIdf >= 5.8) {
                strongPhrase = true;
                phraseBonus += 2.5;
              }
            }
          }

          // General, rule-ID-free blended (body + anchor) IDF qualification.
          const qualifies =
            (strongPhrase && scoreSum >= 5.5)
            || (highCount >= 2 && uniqueAnchorCount >= 1 && scoreSum >= 5.8)
            || (highCount >= 1 && idHits >= 1 && scoreSum >= 5.2);
          if (!qualifies) continue;

          const score = scoreSum + phraseBonus + idHits * 1.25;
          scored.push({ rule: r, score });
        }

        if (scored.length > 0) {
          scored.sort((a, b) => b.score - a.score || a.rule.id.localeCompare(b.rule.id));
          // Uniform, rule-ID-free threshold (no per-rule carve-outs).
          const minTopScore = results.length > 0 ? 6.5 : 5.8;
          const top = scored[0];
          if (top.score >= minTopScore) {
            for (const item of scored) {
              if (item.score >= minTopScore && item.score >= top.score * 0.85) {
                rawStage2Ids.push(item.rule.id);
                rawStage2ById.set(item.rule.id, item.rule);
              }
            }
          }
        }
      }
    }

    // Deduplicate against Stage 1 and cap to maxRules for injection
    const stage2Candidates = [];
    const stage2Lines = [];
    for (const id of rawStage2Ids) {
      if (results.length + stage2Candidates.length >= maxRules) break;
      if (seenIds.has(id)) continue;
      const r = rawStage2ById.get(id);
      if (!r) continue;
      stage2Candidates.push(r.id);
      stage2Lines.push(`rule:${r.id} (${r.home}): ${r.quote}`);
    }

    if (shadowMode) {
      // N4: collision computed BEFORE deduplicating/capping
      const collision = rawStage2Ids.some((id) => stage1Ids.includes(id))
        || (stage1Ids.length + rawStage2Ids.length) > maxRules;
      const shadowRecord = {
        ts: new Date().toISOString(),
        host: String(host || 'claude'),
        mode: 'shadow',
        stage1: stage1Ids,
        stage2: stage2Candidates,
        collision,
        crash: false,
        stage1Count: stage1Ids.length,
        stage2Count: stage2Candidates.length,
        lineCount: stage1Ids.length + stage2Candidates.length,
        elapsedMs: Math.max(0, Date.now() - t0),
        promptBytes: Buffer.byteLength(text, 'utf8'),
      };
      if (env && env.KIT_RULE_ROUTER_SHADOW_LOG) {
        writeShadowRecord(env.KIT_RULE_ROUTER_SHADOW_LOG, shadowRecord);
      }
      return {
        stage1: stage1Ids,
        stage2: stage2Candidates,
        rawStage2: rawStage2Ids,
        lines: results,
        text: results.join('\n'),
        cuesDisabled: false,
        routerDisabled: false,
        shadowMode: true,
        shadowRecord,
      };
    }

    const finalLines = [...results, ...stage2Lines];
    return {
      stage1: stage1Ids,
      stage2: stage2Candidates,
      rawStage2: rawStage2Ids,
      lines: finalLines,
      text: finalLines.join('\n'),
      cuesDisabled: false,
      routerDisabled: false,
      shadowMode: false,
      shadowRecord: null,
    };
  } catch (err) {
    if (shadowMode) {
      logShadowCrash({ env, host, promptBytes: 0, elapsedMs: Date.now() - t0 });
    }
    throw err;
  }
}

export function routeRules(opts = {}) {
  return routeRulesDetailed(opts).text;
}

