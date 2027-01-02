// ============================================================================
// MEMORY 2.0 -- GOLDEN LINE BASELINE ENGINE (T4-VERIFIED, V274-MEM20-CRIT U2)
// Pure Node ESM, 0 npm deps, 0 MB downloads, 0 non-ASCII characters, $0 local.
//
// Combines the locked T4-verified Golden Line stack:
//   - Layer 1: Clear-Winner Fast-Path (5 bug fixes + safe generic synonyms + tail pruning)
//   - Layer 2: Earned Phrase-Locked Stickies (>=75% coverage, tight span, IDF >= 1.25,
//              <=3/card LRU cap, collision guard, auto-quarantine, stale pruning)
//   - Mid-Sentence Directive Skip Detector + Safety-Object Guard (isDirectiveNegation)
//   - Layer 3: Confidence-Gated Cold-Start Router (DEFAULT_CONFIDENCE_GATE = 1.80,
//              single-winner local_l1_high_conf, deduplicated warm_l2_sticky,
//              cold_l3_trunk_router with single-winner L2 warm-cache learning)
// ============================================================================
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { performance } from 'node:perf_hooks';

export const GOLDEN_LINE_LOCKED_ENGINE_SHA256 =
  '831639312200740f52c43a0b2e015bd19dc792d3153bd1d483bce5d62c1a3a8d';
export const GOLDEN_LINE_LOCKED_FIXTURE_SHA256 =
  '6f0376ed51f6beccc5cf9ee1c633bc9f79f08abf1b7ca37d3184152c9baffcb5';
export const GOLDEN_STICKIES_FILENAME = 'golden-stickies.json';
export const GOLDEN_STICKIES_MAX_BYTES = 65536;

export const DEFAULT_CONFIDENCE_GATE = 1.80;

const STRUCT_PREFIX_RE = /\[(?:FAILED|WORKED|LOCAL-ONLY[^\]]*)\]/gi;
const NEG_RE = /^(?:do\s+not|don['\u2019]?t|skip|ignore|no\s+need\s+(?:for|to)|we\s+are\s+not|stop\s+using)\b/i;
const OPEN_READ_FLAGS = fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0);
const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

const BASIC_STOP_L1 = new Set([
  'the','and','for','with','from','that','this','what','when','where','which','how','are','was','were','not',
  'use','our','your','about','have','does','did','can','will','all','any','into','out','you','they','them',
  'their','there','here','been','but','just','like','its','has','had','too','very','more','most','some',
  'such','than','then','only','also','would','could','should','must','dont','want','need','give','make',
  'keep','get','got','yet','now','one','two','still','right','at','to','of','in','on','by','as','is','it',
  'be','or','so','no','if','we','my','me','us','do','go','up','an','am','look','see','show','tell','say',
  'ask','try','put','let','take','come','think','know','feel','seem','true','false','yes','yeah','ok','okay',
  'well','really','actually','thing','things','stuff','going','please','thanks','good','great','nice','cool',
]);

const BASIC_STOP_L2 = new Set([
  ...BASIC_STOP_L1,
  'through','onto','over','under','around','between','during','before','after','above','below',
]);

const RAW_STRICT_VAGUE = [
  'up','down','after','before','over','under','back','off','small','big','local','fast','slow','long','short',
  'clean','full','next','last','first','new','old','main','core','high','low','real','live','only','rule',
  'card','fix','bug','issue','help','work','code','file','step','check','run','way','system','project','tool',
  'data','info','note','task','update','change','process','default','mode','status','set','add','stop','start',
  'open','close','block','allow','send','read','write','create','delete','remove','enable','disable','app',
  'page','view','item','entry','value','name','type','line','time','size','count','using','used','without',
  'instead','always','never','every','each','handle','keep','avoid','prevent','ensure','configure','setup',
];

function stem(w) {
  if (w.length <= 4) return w;
  if (w.endsWith('ing') && w.length > 6) return w.slice(0, -3);
  if (w.endsWith('ies') && w.length > 5) return w.slice(0, -3) + 'y';
  if (w.endsWith('ed') && w.length > 5) return w.slice(0, -2);
  if (w.endsWith('es') && w.length > 5) return w.slice(0, -2);
  if (w.endsWith('s') && !w.endsWith('ss') && w.length > 4) return w.slice(0, -1);
  return w;
}

const STEMMED_VAGUE_L12 = new Set(RAW_STRICT_VAGUE.map(stem));

function tokenizeL1(text) {
  return String(text || '').toLowerCase()
    .split(/[^a-z0-9_./-]+/).map((t) => t.replace(/^[._/-]+|[._/-]+$/g, ''))
    .filter((t) => t.length >= 2 && !BASIC_STOP_L1.has(t))
    .map(stem)
    .filter((t) => t.length >= 2 && !BASIC_STOP_L1.has(t));
}

export function tokenizeOrdered(text) {
  return String(text || '').toLowerCase()
    .split(/[^a-z0-9_./-]+/).map((t) => t.replace(/^[._/-]+|[._/-]+$/g, ''))
    .filter((t) => t.length >= 2 && !BASIC_STOP_L2.has(t))
    .map(stem)
    .filter((t) => t.length >= 2 && !BASIC_STOP_L2.has(t));
}

// Stem the vague-word list through tokenizeOrdered at init time so stemmed query
// tokens (including -ed/-es/-ing inflections of -e stems with length >= 4) match reliably.
export const STEMMED_VAGUE = (() => {
  const s = new Set();
  for (const w of RAW_STRICT_VAGUE) {
    s.add(w);
    for (const t of tokenizeOrdered(w)) s.add(t);
    if (w.length >= 4 && w.endsWith('e')) {
      for (const t of tokenizeOrdered(`${w}d ${w}s`)) s.add(t);
    }
  }
  return s;
})();

// Generic everyday-to-technical synonym groups (domain-agnostic English concepts)
const SYN_GROUPS = [
  ['sluggish','lag','laggy','slow','slower','slowly','freeze','freezing','hang','hanging','stall','stalling'],
  ['chrome','safari','firefox','edge','browser'],
  ['iphone','android','smartphone','mobile','phone'],
  ['night','dark'],
  ['wipe','wipes','erase','erasing','remove','removing','delete','deleting'],
  ['buyer','shopper','visitor','client','customer','user'],
  ['publish','post','posting','press','announcement','broadcast'],
  ['rollout','rolling','ship','shipping','deploy','deploying','release','version'],
  ['kickoff','call','sync','standup','meeting'],
  ['program','programming','coding','code','develop','developing'],
  ['alert','warning','error','fail','failing','crash','crashing'],
  ['refuse','refusing','reject','rejection','deny','denied','block','blocking'],
  ['photography','photo','picture','image','graphic'],
  ['outdated','stale','cached','cache'],
  ['duplicate','twice','double','deduplicate'],
  ['recover','recoverable','restore','trash','undo'],
];

const SYN_MAP_L1 = (() => {
  const m = new Map();
  for (let g = 0; g < SYN_GROUPS.length; g += 1) {
    const canon = `~syn${g}`;
    for (const w of SYN_GROUPS[g]) {
      for (const tok of tokenizeL1(w)) m.set(tok, canon);
    }
  }
  return m;
})();

const SYN_MAP_L2 = (() => {
  const m = new Map();
  for (let g = 0; g < SYN_GROUPS.length; g += 1) {
    const canon = `~syn${g}`;
    for (const w of SYN_GROUPS[g]) {
      for (const tok of tokenizeOrdered(w)) m.set(tok, canon);
    }
  }
  return m;
})();

// ---------------------------------------------------------------------------
// Mid-Sentence Directive Skip Detector + Safety-Object Guard
// ---------------------------------------------------------------------------

const QUESTION_SENTENCE_RE =
  /\?\s*$|^(?:how|what|which|why|who|whom|whose|does)\b|^(?:can|could|should|would)\s+(?:we|i|they|it)\b|^(?:is|are|was|were)\s+(?:there|it|this|that|we|they)\b/i;

const INFO_REQUEST_SENTENCE_RE =
  /^(?:please\s+)?(?:explain|describe|tell\s+(?:me|us)|show\s+(?:me|us)|walk\s+(?:me|us)\s+through)\b/i;

const SCOPE_PREAMBLE = '(?:(?:' +
  'for\\s+now|right\\s+now|here|today|this\\s+time|' +
  'for\\s+(?:this|the|our|my|a)(?:\\s+[a-z0-9_-]+){1,4}|' +
  'in\\s+(?:this|the|our|local|dev|test|unit|scratch)(?:\\s+[a-z0-9_-]+){0,3}|' +
  'on\\s+(?:this|the|my|local)(?:\\s+[a-z0-9_-]+){0,3}' +
')\\s+)?';

const DIRECTIVE_LEAD_IN = '(?:(?:so|and|but|then|actually|ok|okay|alright|hey)\\s+)?' +
  '(?:(?:please|just|simply)\\s+)*' +
  '(?:(?:(?:we|you|i)(?:[\'\u2019]ll|\\s+(?:can|will|should|might\\s+as\\s+well))|will|' +
  'let(?:[\'\u2019]s|\\s+us)|feel\\s+free\\s+to|go\\s+ahead\\s+and)\\s+(?:(?:just|simply|safely)\\s+)?)?';

const OPT_OUT_VERBS =
  'bother|use|run|check|apply|enforce|include|follow|worry|require|need|enable|add|show|print';
const OPT_OUT_PROG_VERBS =
  'bothering|using|running|checking|applying|enforcing|including|following|worrying|requiring|needing|enabling|adding|showing|printing';
const OPT_OUT_ADV = '(?:(?:even|just|really|actually|strictly|currently|actively)\\s+)?';

const DIRECTIVE_NEG_CORE = '(?:' +
  '(?:(?:we|you|i)\\s+)?(?:do\\s+not|don[\'\u2019]?t)\\s+' + OPT_OUT_ADV + '(?:have\\s+to\\s+)?(?:' + OPT_OUT_VERBS + ')\\b|' +
  '(?:we|you|i)(?:(?:[\'\u2019]ll|\\s+will)\\s+not|\\s+won[\'\u2019]?t)\\s+' + OPT_OUT_ADV + '(?:have\\s+to\\s+)?(?:' + OPT_OUT_VERBS + ')\\b|' +
  'let(?:[\'\u2019]s|\\s+us)\\s+(?:(?:just|simply|even|really|actually)\\s+)?not\\s+' + OPT_OUT_ADV + '(?:' + OPT_OUT_VERBS + ')\\b|' +
  'we(?:(?:\\s+are|[\'\u2019]re)\\s+not|\\s+aren[\'\u2019]?t)\\s+' + OPT_OUT_ADV + '(?:(?:' + OPT_OUT_PROG_VERBS + ')|going\\s+to\\s+(?:' + OPT_OUT_VERBS + '))\\b|' +
  'skip(?!-)(?!\\s+(?:links?|lists?|grams?|connections?|nav(?:igation)?)\\b)\\b|' +
  'ignore(?!-)(?!\\s+files?\\b)\\b|' +
  'bypass(?!-)(?!\\s+(?:permissions?\\s+mode|capacitors?|valves?|prox(?:y|ies)|lists?)\\b)\\b|' +
  'omit(?!-)\\b|' +
  'leave\\s+out\\b|' +
  'drop(?!-)(?!\\s+(?:downs?|shadows?|zones?|targets?|boxes?|tables?|databases?|columns?|index(?:es)?|indices|rates?|offs?|ins?|outs?|dead)\\b)\\b|' +
  'no\\s+need(?:\\s+(?:for|to)\\b|\\s*$)|' +
  'stop\\s+(?:using|enforcing|running|checking|applying)\\b|' +
  'forget\\s+(?:about|the)\\b|' +
  'never\\s*mind\\b|' +
  'not\\s+needed\\b' +
')';

const CLAUSE_NEG_RE = new RegExp(
  `^(?:(?:please|just|simply|so|actually|ok|okay)\\s+)*${SCOPE_PREAMBLE}${DIRECTIVE_LEAD_IN}${DIRECTIVE_NEG_CORE}`,
  'i'
);

const GENERAL_ACTION_VERBS = 'use|run|include|print|show|add|enable';
const GENERAL_ACTION_PROG_VERBS = 'using|running|including|printing|showing|adding|enabling';

const GENERAL_ACTION_NEG_CORE = '(?:' +
  '(?:(?:we|you|i)\\s+)?(?:do\\s+not|don[\'\u2019]?t)\\s+' + OPT_OUT_ADV + '(?:' + GENERAL_ACTION_VERBS + ')\\b|' +
  '(?:we|you|i)(?:(?:[\'\u2019]ll|\\s+will)\\s+not|\\s+won[\'\u2019]?t)\\s+' + OPT_OUT_ADV + '(?:' + GENERAL_ACTION_VERBS + ')\\b|' +
  'let(?:[\'\u2019]s|\\s+us)\\s+(?:(?:just|simply|even|really|actually)\\s+)?not\\s+' + OPT_OUT_ADV + '(?:' + GENERAL_ACTION_VERBS + ')\\b|' +
  'we(?:(?:\\s+are|[\'\u2019]re)\\s+not|\\s+aren[\'\u2019]?t)\\s+' + OPT_OUT_ADV + '(?:(?:' + GENERAL_ACTION_PROG_VERBS + ')|going\\s+to\\s+(?:' + GENERAL_ACTION_VERBS + '))\\b' +
')';

const GENERAL_ACTION_CLAUSE_NEG_RE = new RegExp(
  `^(?:(?:please|just|simply|so|actually|ok|okay)\\s+)*${SCOPE_PREAMBLE}${DIRECTIVE_LEAD_IN}${GENERAL_ACTION_NEG_CORE}`,
  'i'
);

const SAFETY_OBJECT_RE = new RegExp(
  '\\b(?:' +
    'pii|secrets?|passwords?|passphrases?|tokens?|credentials?|' +
    '(?:api|private|secret|signing|encryption|access|ssh)[\\s_-]?keys?|' +
    'eval|as\\s+root|root\\s+(?:user|privileges?|access)|' +
    'plain[\\s-]?text|stack[\\s-]?traces?|md5|sha-?1|' +
    'hard[\\s-]?cod(?:e|ed|ing)|sql[\\s-]?injection|sqli|xss|csrf|' +
    'raw[\\s-]?html|dangerouslySetInnerHTML|innerhtml|' +
    'unverified|unsanitized|untrusted|unescaped|' +
    '(?:sensitive|personal|private|confidential|customer|user)\\s+(?:data|info(?:rmation)?|fields?|records?|details?)|' +
    '(?:auth(?:orization)?|session|bearer|refresh|jwt|oauth)\\s+(?:headers?|cookies?)|' +
    '(?:ssn|credit[\\s-]?card|card[\\s-]?number|cvv)s?|' +
    '(?:shell|command|code)[\\s-]?injection|path[\\s-]?traversal|open[\\s-]?redirect|' +
    'chmod\\s+777|wildcard\\s+cors' +
  ')\\b',
  'i'
);

const PROD_CONTEXT_RE = /\b(?:in\s+prod(?:uction)?|production)\b/i;
const PROD_SENSITIVE_RE =
  /\b(?:sensitive|personal|private|confidential|customer|user|unredacted|raw\s+(?:payloads?|logs?|errors?)|debug(?:\s+mode)?|verbose\s+errors?|internal\s+errors?|error\s+details?|request\s+bod(?:y|ies)|emails?|phone\s+numbers?|headers?|cookies?|self-signed|insecure)\b/i;

const PREDICATE_NOT_NEEDED_RE = /\b(?:is|are|['\u2019]s|['\u2019]re)\s+not\s+needed\b/i;
const NON_DIRECTIVE_NOT_NEEDED_PREFIX_RE = /^(?:remove|drop|delete|prune|clean|strip|find|list|show|check|explain|describe|identify|flag|warn|detect)\b|\S\s+that\b|\b(?:which|if|when|whether|where|while)\b/i;

const CLAUSE_SPLIT_RE = new RegExp(
  ';|,|:(?!\\/\\/)|\\s+--?\\s+|\\s*[\\u2013\\u2014]\\s*|\\s+\\bbut\\b\\s+|\\s+\\band\\s+(?=(?:' +
  'please|just|simply|do\\s+not|don[\'\u2019]?t|let(?:[\'\u2019]s|\\s+us)\\s+(?:just\\s+)?not|' +
  'we(?:[\'\u2019]ll|\\s+(?:can|will|should|do\\s+not|don[\'\u2019]?t|won[\'\u2019]?t|are\\s+not|aren[\'\u2019]?t)|[\'\u2019]re\\s+not)|' +
  'skip|ignore|bypass|omit|leave\\s+out|drop|no\\s+need|forget\\s+(?:about|the)|never\\s*mind|stop\\s+(?:using|enforcing|running|checking|applying)|not\\s+needed' +
  ')\\b)',
  'i'
);

function isSafetyProhibitionClause(clause, sentence) {
  if (!GENERAL_ACTION_CLAUSE_NEG_RE.test(clause)) return false;
  if (SAFETY_OBJECT_RE.test(clause)) return true;
  if (PROD_CONTEXT_RE.test(sentence) && PROD_SENSITIVE_RE.test(clause)) return true;
  return false;
}

export function hasSafetyObject(text) {
  const s = String(text || '');
  if (!s.trim()) return false;
  if (SAFETY_OBJECT_RE.test(s)) return true;
  if (PROD_CONTEXT_RE.test(s) && PROD_SENSITIVE_RE.test(s)) return true;
  return false;
}

export function isSafetyProhibition(text) {
  const trimmed = String(text || '').trim();
  if (!trimmed) return false;
  const sentences = trimmed
    .split(/(?<=[.!?])\s+|[\r\n]+/)
    .map((s) => s.trim())
    .filter(Boolean);
  for (const sent of sentences) {
    const clauses = sent.split(CLAUSE_SPLIT_RE);
    for (const rawClause of clauses) {
      const clause = rawClause.trim();
      if (clause && isSafetyProhibitionClause(clause, sent)) return true;
    }
  }
  return false;
}

export function resolveGoldenStickiesPath(mkDir) {
  if (!mkDir) return null;
  return path.join(path.resolve(String(mkDir)), '.git', 'kit-memory', GOLDEN_STICKIES_FILENAME);
}

export function loadGoldenStickies({ mkDir = null, stickiesPath = null } = {}) {
  const p = stickiesPath ? path.resolve(String(stickiesPath)) : resolveGoldenStickiesPath(mkDir);
  if (!p || !fs.existsSync(p)) return {};
  let fd = -1;
  try {
    const st = fs.lstatSync(p);
    if (st.isSymbolicLink() || !st.isFile() || st.size > GOLDEN_STICKIES_MAX_BYTES) return {};
    fd = fs.openSync(p, OPEN_READ_FLAGS);
    const fst = fs.fstatSync(fd);
    if (!fst.isFile() || fst.size > GOLDEN_STICKIES_MAX_BYTES) return {};
    const parsed = JSON.parse(fs.readFileSync(fd, 'utf8'));
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
    const map = parsed.stickies && typeof parsed.stickies === 'object' && !Array.isArray(parsed.stickies)
      ? parsed.stickies
      : parsed;
    const clean = {};
    for (const [cardId, list] of Object.entries(map)) {
      if (FORBIDDEN_KEYS.has(cardId) || !Array.isArray(list)) continue;
      const phrases = list
        .map((x) => (typeof x === 'string' ? x.trim() : ''))
        .filter((x) => x.length >= 3 && x.length <= 80)
        .slice(0, 3);
      if (phrases.length > 0) clean[cardId] = phrases;
    }
    return clean;
  } catch {
    return {};
  } finally {
    if (fd >= 0) {
      try { fs.closeSync(fd); } catch { /* ignore close error */ }
    }
  }
}

function sentenceHasDirectiveNegation(sent) {
  const clauses = sent.split(CLAUSE_SPLIT_RE);
  for (const rawClause of clauses) {
    const clause = rawClause.trim();
    if (!clause) continue;
    if (CLAUSE_NEG_RE.test(clause)) {
      if (isSafetyProhibitionClause(clause, sent)) continue;
      return true;
    }
    if (PREDICATE_NOT_NEEDED_RE.test(clause)) {
      const before = clause.slice(0, clause.search(PREDICATE_NOT_NEEDED_RE));
      if (!NON_DIRECTIVE_NOT_NEEDED_PREFIX_RE.test(before)) return true;
    }
  }
  return false;
}

export function isDirectiveNegation(text) {
  const trimmed = String(text || '').trim();
  if (!trimmed) return false;

  const sentences = trimmed
    .split(/(?<=[.!?])\s+|[\r\n]+/)
    .map((s) => s.trim())
    .filter(Boolean);

  let hasNegation = false;
  let hasNonNegatedInfoRequest = false;

  for (const sent of sentences) {
    if (QUESTION_SENTENCE_RE.test(sent)) return false;
    if (sentenceHasDirectiveNegation(sent)) {
      hasNegation = true;
    } else if (INFO_REQUEST_SENTENCE_RE.test(sent)) {
      hasNonNegatedInfoRequest = true;
    }
  }

  if (sentences.length > 1 && hasNonNegatedInfoRequest) return false;
  return hasNegation;
}

// ---------------------------------------------------------------------------
// Layer 1 Engine: 5 Bug Fixes + Safe Static Synonym Lift + Tail Pruning
// ---------------------------------------------------------------------------

export function createLayer1Engine(cards) {
  const listCards = Array.isArray(cards) ? cards : [];
  const N = listCards.length;
  const docIds = [];
  const docShelves = [];
  const postings = new Map();
  const synPostings = new Map();
  const shelfSize = new Map();
  const shelfDf = new Map();

  for (let i = 0; i < N; i += 1) {
    const c = listCards[i];
    if (!c || typeof c !== 'object') continue;
    if (['retired', 'archived', 'superseded'].includes(String(c.status || 'active').toLowerCase())) continue;
    const idx = docIds.length;
    const sh = c.shelf || 'default';
    docIds.push(c.id);
    docShelves.push(sh);
    shelfSize.set(sh, (shelfSize.get(sh) || 0) + 1);

    const rawSticky = Array.isArray(c.sticky) ? c.sticky : (Array.isArray(c.stickyNotes) ? c.stickyNotes : []);
    const raw = `${c.cue || ''} ${(c.tags || []).join(' ')} ${rawSticky.join(' ')}`.replace(STRUCT_PREFIX_RE, ' ');
    const directToks = Array.from(new Set(tokenizeL1(raw)));
    const synToks = new Set();

    for (const t of directToks) {
      let arr = postings.get(t);
      if (!arr) { arr = []; postings.set(t, arr); }
      arr.push(idx);
      const sk = `${sh}\0${t}`;
      shelfDf.set(sk, (shelfDf.get(sk) || 0) + 1);

      const syn = SYN_MAP_L1.get(t);
      if (syn) synToks.add(syn);
    }

    for (const st of synToks) {
      let arr = synPostings.get(st);
      if (!arr) { arr = []; synPostings.set(st, arr); }
      arr.push(idx);
      const sk = `${sh}\0${st}`;
      shelfDf.set(sk, (shelfDf.get(sk) || 0) + 1);
    }
  }

  return {
    meta: { downloadMb: 0, cloudCostUsd: 0 },
    search(q, limit = 3) {
      if (NEG_RE.test(String(q || '').trim())) return [];
      const qToks = Array.from(new Set(tokenizeL1(q)));
      if (qToks.length === 0) return [];

      const scores = new Map();
      const directSpec = new Map();
      const synHits = new Map();
      const directHit = new Map();
      const directMatchedSyns = new Map();
      const qSyns = new Set();

      for (const t of qToks) {
        const syn = SYN_MAP_L1.get(t);
        if (syn) qSyns.add(syn);

        if (STEMMED_VAGUE_L12.has(t)) continue;
        const list = postings.get(t);
        if (!list) continue;

        for (let j = 0; j < list.length; j += 1) {
          const idx = list[j];
          const sh = docShelves[idx];
          const shN = shelfSize.get(sh) || 1;
          const localDf = shelfDf.get(`${sh}\0${t}`) || 1;
          if (localDf > shN * 0.25) continue;

          const normIdf = Math.log(1 + shN / (localDf + 0.5)) / Math.log(1 + shN);
          scores.set(idx, (scores.get(idx) || 0) + normIdf);
          directHit.set(idx, (directHit.get(idx) || 0) + 1);
          if (syn) {
            let sset = directMatchedSyns.get(idx);
            if (!sset) { sset = new Set(); directMatchedSyns.set(idx, sset); }
            sset.add(syn);
          }
          if (localDf <= Math.max(4, shN * 0.12)) {
            directSpec.set(idx, (directSpec.get(idx) || 0) + 1);
          }
        }
      }

      for (const st of qSyns) {
        const list = synPostings.get(st);
        if (!list) continue;
        for (let j = 0; j < list.length; j += 1) {
          const idx = list[j];
          if (!directHit.has(idx)) continue;
          if (directMatchedSyns.get(idx)?.has(st)) continue;
          const sh = docShelves[idx];
          const shN = shelfSize.get(sh) || 1;
          const localDf = shelfDf.get(`${sh}\0${st}`) || 1;
          if (localDf > shN * 0.25) continue;
          const normIdf = Math.log(1 + shN / (localDf + 0.5)) / Math.log(1 + shN);
          scores.set(idx, (scores.get(idx) || 0) + normIdf * 0.45);
          synHits.set(idx, (synHits.get(idx) || 0) + 1);
        }
      }

      const out = [];
      for (const [idx, s] of scores.entries()) {
        const sp = directSpec.get(idx) || 0;
        const shits = synHits.get(idx) || 0;
        const passesDirect = sp >= 2 && s >= 1.15;
        const passesSynLift = sp >= 1 && shits >= 1 && s >= 1.25;
        if (passesDirect || passesSynLift) {
          out.push({ id: docIds[idx], score: s, sp });
        }
      }

      out.sort((a, b) => b.score - a.score);
      if (out.length === 0) return [];

      const floor = out[0].score * 0.72;
      return out.filter((r) => r.score >= floor).slice(0, limit).map((r) => r.id);
    },
  };
}

// ---------------------------------------------------------------------------
// Layer 2 Engine: Earned Phrase-Locked Stickies
// ---------------------------------------------------------------------------

const MAX_STICKIES_PER_CARD = 3;
const STICKY_MIN_COVERAGE = 0.75;
const STICKY_MAX_SPAN_SLACK = 3;
const STICKY_MIN_IDF_SCORE = 1.25;

export function createLayer2Engine(cards, { stickyNotes = null } = {}) {
  const listCards = Array.isArray(cards) ? cards : [];
  const N = listCards.length;
  const docIds = [];
  const docIdToIdx = new Map();
  const docShelves = [];
  const postings = new Map();
  const synPostings = new Map();
  const shelfSize = new Map();
  const shelfDf = new Map();

  const cardStickies = new Map();
  let stickySeq = 0;

  let stickyDirty = true;
  let activeStickies = [];
  let stickyTokPostings = new Map();
  let stickyDf = new Map();

  for (let i = 0; i < N; i += 1) {
    const c = listCards[i];
    if (!c || typeof c !== 'object') continue;
    if (['retired', 'archived', 'superseded'].includes(String(c.status || 'active').toLowerCase())) continue;
    const idx = docIds.length;
    const sh = c.shelf || 'default';
    docIds.push(c.id);
    docIdToIdx.set(c.id, idx);
    docShelves.push(sh);
    shelfSize.set(sh, (shelfSize.get(sh) || 0) + 1);

    const rawCue = `${c.cue || ''} ${(c.tags || []).join(' ')}`.replace(STRUCT_PREFIX_RE, ' ');
    const directToks = Array.from(new Set(tokenizeOrdered(rawCue)));
    const synToks = new Set();

    for (const t of directToks) {
      let arr = postings.get(t);
      if (!arr) { arr = []; postings.set(t, arr); }
      arr.push(idx);
      const sk = `${sh}\0${t}`;
      shelfDf.set(sk, (shelfDf.get(sk) || 0) + 1);

      const syn = SYN_MAP_L2.get(t);
      if (syn) synToks.add(syn);
    }

    for (const st of synToks) {
      let arr = synPostings.get(st);
      if (!arr) { arr = []; synPostings.set(st, arr); }
      arr.push(idx);
      const sk = `${sh}\0${st}`;
      shelfDf.set(sk, (shelfDf.get(sk) || 0) + 1);
    }
  }

  function extractStickyTokens(phrase, sh) {
    const ordered = tokenizeOrdered(phrase);
    const shN = shelfSize.get(sh) || 1;
    const out = [];
    const seen = new Set();
    for (const t of ordered) {
      if (seen.has(t)) continue;
      if (STEMMED_VAGUE_L12.has(t)) continue;
      const df = shelfDf.get(`${sh}\0${t}`) || 0;
      if (df > Math.max(8, shN * 0.15)) continue;
      seen.add(t);
      out.push(t);
      if (out.length >= 4) break;
    }
    return out;
  }

  function addStickyInternal(docIdx, phrase, day = 1, { checkCollision = false } = {}) {
    const sh = docShelves[docIdx];
    const tokens = extractStickyTokens(phrase, sh);
    if (tokens.length < 2) return { added: false, reason: 'too_few_specific_tokens' };

    if (checkCollision) {
      const shN = shelfSize.get(sh) || 1;
      const otherHits = new Map();
      for (const t of tokens) {
        const list = postings.get(t);
        if (!list) continue;
        for (const otherIdx of list) {
          if (otherIdx === docIdx) continue;
          otherHits.set(otherIdx, (otherHits.get(otherIdx) || 0) + 1);
        }
      }
      for (const cnt of otherHits.values()) {
        if (cnt >= tokens.length) {
          return { added: false, reason: 'collides_with_other_card_cue' };
        }
      }
      const maxDf = Math.max(...tokens.map((t) => shelfDf.get(`${sh}\0${t}`) || 0));
      if (maxDf > shN * 0.15) return { added: false, reason: 'token_too_common' };
    }

    let list = cardStickies.get(docIdx);
    if (!list) { list = []; cardStickies.set(docIdx, list); }

    const tokSet = new Set(tokens);
    const existing = list.find((s) => {
      if (!s.active) return false;
      const shared = s.tokens.filter((t) => tokSet.has(t)).length;
      return shared / Math.max(s.tokens.length, tokens.length) >= 0.75;
    });
    if (existing) {
      existing.hits += 1;
      existing.lastUsedDay = Math.max(existing.lastUsedDay, day);
      return { added: false, reason: 'reinforced_existing', stickyId: existing.id };
    }

    const actives = list.filter((s) => s.active);
    if (actives.length >= MAX_STICKIES_PER_CARD) {
      actives.sort((a, b) => (a.hits - b.hits) || (a.lastUsedDay - b.lastUsedDay));
      actives[0].active = false;
    }

    const stickyObj = {
      id: `stk-${++stickySeq}`,
      docIdx,
      sh,
      phrase: String(phrase || '').trim().slice(0, 80),
      tokens,
      createdDay: day,
      lastUsedDay: day,
      hits: 0,
      fpStrikes: 0,
      active: true,
    };
    list.push(stickyObj);
    stickyDirty = true;
    return { added: true, stickyId: stickyObj.id, tokens };
  }

  for (let i = 0; i < N; i += 1) {
    const c = listCards[i];
    if (!c || typeof c !== 'object') continue;
    const idx = docIdToIdx.get(c.id);
    if (idx === undefined) continue;
    const fromCard = Array.isArray(c.sticky)
      ? c.sticky
      : (Array.isArray(c.stickyNotes) ? c.stickyNotes : []);
    const fromMap = stickyNotes && Object.hasOwn(stickyNotes, c.id) && Array.isArray(stickyNotes[c.id])
      ? stickyNotes[c.id]
      : [];
    for (const phrase of [...fromCard, ...fromMap]) {
      addStickyInternal(idx, phrase, 1, { checkCollision: false });
    }
  }

  function compileStickies() {
    if (!stickyDirty) return;
    activeStickies = [];
    stickyTokPostings = new Map();
    stickyDf = new Map();

    for (const [docIdx, list] of cardStickies.entries()) {
      const sh = docShelves[docIdx];
      const docSeen = new Set();
      for (const s of list) {
        if (!s.active) continue;
        const si = activeStickies.length;
        activeStickies.push(s);
        for (const t of s.tokens) {
          let arr = stickyTokPostings.get(t);
          if (!arr) { arr = []; stickyTokPostings.set(t, arr); }
          arr.push(si);
          if (!docSeen.has(t)) {
            docSeen.add(t);
            const sk = `${sh}\0${t}`;
            stickyDf.set(sk, (stickyDf.get(sk) || 0) + 1);
          }
        }
      }
    }
    stickyDirty = false;
  }

  function searchWithTrace(q, limit = 3) {
    if (NEG_RE.test(String(q || '').trim())) return { ids: [], stickyMatches: [] };
    const qOrdered = tokenizeOrdered(q);
    if (qOrdered.length === 0) return { ids: [], stickyMatches: [] };

    const qPos = new Map();
    for (let pos = 0; pos < qOrdered.length; pos += 1) {
      const t = qOrdered[pos];
      let arr = qPos.get(t);
      if (!arr) { arr = []; qPos.set(t, arr); }
      arr.push(pos);
    }
    const qToks = Array.from(qPos.keys());

    const scores = new Map();
    const directSpec = new Map();
    const synHits = new Map();
    const directHit = new Map();
    const directMatchedSyns = new Map();
    const qSyns = new Set();

    for (const t of qToks) {
      const syn = SYN_MAP_L2.get(t);
      if (syn) qSyns.add(syn);

      if (STEMMED_VAGUE_L12.has(t)) continue;
      const list = postings.get(t);
      if (!list) continue;

      for (let j = 0; j < list.length; j += 1) {
        const idx = list[j];
        const sh = docShelves[idx];
        const shN = shelfSize.get(sh) || 1;
        const localDf = shelfDf.get(`${sh}\0${t}`) || 1;
        if (localDf > shN * 0.25) continue;

        const normIdf = Math.log(1 + shN / (localDf + 0.5)) / Math.log(1 + shN);
        scores.set(idx, (scores.get(idx) || 0) + normIdf);
        directHit.set(idx, (directHit.get(idx) || 0) + 1);
        if (syn) {
          let sset = directMatchedSyns.get(idx);
          if (!sset) { sset = new Set(); directMatchedSyns.set(idx, sset); }
          sset.add(syn);
        }
        if (localDf <= Math.max(4, shN * 0.12)) {
          directSpec.set(idx, (directSpec.get(idx) || 0) + 1);
        }
      }
    }

    for (const st of qSyns) {
      const list = synPostings.get(st);
      if (!list) continue;
      for (let j = 0; j < list.length; j += 1) {
        const idx = list[j];
        if (!directHit.has(idx)) continue;
        if (directMatchedSyns.get(idx)?.has(st)) continue;
        const sh = docShelves[idx];
        const shN = shelfSize.get(sh) || 1;
        const localDf = shelfDf.get(`${sh}\0${st}`) || 1;
        if (localDf > shN * 0.25) continue;
        const normIdf = Math.log(1 + shN / (localDf + 0.5)) / Math.log(1 + shN);
        scores.set(idx, (scores.get(idx) || 0) + normIdf * 0.45);
        synHits.set(idx, (synHits.get(idx) || 0) + 1);
      }
    }

    compileStickies();
    const bestStickyByDoc = new Map();
    if (activeStickies.length > 0) {
      const candMatched = new Map();
      for (const t of qToks) {
        if (STEMMED_VAGUE_L12.has(t)) continue;
        const slist = stickyTokPostings.get(t);
        if (!slist) continue;
        for (let j = 0; j < slist.length; j += 1) {
          const si = slist[j];
          let arr = candMatched.get(si);
          if (!arr) { arr = []; candMatched.set(si, arr); }
          arr.push(t);
        }
      }

      for (const [si, matchedToks] of candMatched.entries()) {
        const st = activeStickies[si];
        const total = st.tokens.length;
        const matched = matchedToks.length;

        if (matched < 2) continue;
        if (matched / total < STICKY_MIN_COVERAGE) continue;

        let minSpan = Infinity;
        const posLists = matchedToks.map((t) => qPos.get(t));
        const idxs = new Array(posLists.length).fill(0);
        while (true) {
          let lo = Infinity;
          let hi = -Infinity;
          let minList = 0;
          for (let k = 0; k < posLists.length; k += 1) {
            const p = posLists[k][idxs[k]];
            if (p < lo) { lo = p; minList = k; }
            if (p > hi) hi = p;
          }
          if (hi - lo < minSpan) minSpan = hi - lo;
          idxs[minList] += 1;
          if (idxs[minList] >= posLists[minList].length) break;
        }
        if (minSpan > total + STICKY_MAX_SPAN_SLACK) continue;

        const shN = shelfSize.get(st.sh) || 1;
        let idfSum = 0;
        let tooCommon = false;
        for (const t of matchedToks) {
          const combDf = (shelfDf.get(`${st.sh}\0${t}`) || 0) + (stickyDf.get(`${st.sh}\0${t}`) || 1);
          if (combDf > shN * 0.20) { tooCommon = true; break; }
          idfSum += Math.log(1 + shN / (combDf + 0.5)) / Math.log(1 + shN);
        }
        if (tooCommon || idfSum < STICKY_MIN_IDF_SCORE) continue;

        const prev = bestStickyByDoc.get(st.docIdx);
        if (!prev || idfSum > prev.score) {
          bestStickyByDoc.set(st.docIdx, { score: idfSum, sticky: st });
        }
      }
    }

    const out = [];
    const seenDoc = new Set([...scores.keys(), ...bestStickyByDoc.keys()]);
    for (const idx of seenDoc) {
      const sCue = scores.get(idx) || 0;
      const sp = directSpec.get(idx) || 0;
      const shits = synHits.get(idx) || 0;
      const passesCue = (sp >= 2 && sCue >= 1.15) || (sp >= 1 && shits >= 1 && sCue >= 1.25);
      const stInfo = bestStickyByDoc.get(idx) || null;
      const passesSticky = stInfo !== null;
      if (passesCue || passesSticky) {
        out.push({
          id: docIds[idx],
          score: Math.max(sCue, stInfo ? stInfo.score : 0),
          viaSticky: passesSticky ? stInfo.sticky.id : null,
        });
      }
    }

    out.sort((a, b) => b.score - a.score);
    if (out.length === 0) return { ids: [], stickyMatches: [] };

    const floor = out[0].score * 0.72;
    const final = out.filter((r) => r.score >= floor).slice(0, limit);
    return {
      ids: final.map((r) => r.id),
      stickyMatches: final.filter((r) => r.viaSticky).map((r) => ({ cardId: r.id, stickyId: r.viaSticky })),
    };
  }

  return {
    meta: { downloadMb: 0, cloudCostUsd: 0 },
    search(q, limit = 3) {
      return searchWithTrace(q, limit).ids;
    },
    searchWithTrace,
    learnSticky(cardId, phrase, day = 1) {
      const docIdx = docIdToIdx.get(cardId);
      if (docIdx === undefined) return { added: false, reason: 'unknown_card' };
      return addStickyInternal(docIdx, phrase, day, { checkCollision: true });
    },
    recordFeedback(stickyId, accepted, day = 1) {
      for (const list of cardStickies.values()) {
        const s = list.find((x) => x.id === stickyId);
        if (!s) continue;
        if (accepted) {
          s.hits += 1;
          s.lastUsedDay = Math.max(s.lastUsedDay, day);
          return { ok: true, status: 'reinforced', hits: s.hits };
        }
        s.fpStrikes += 1;
        const strikeLimit = s.hits >= 3 ? 2 : 1;
        if (s.fpStrikes >= strikeLimit) {
          s.active = false;
          stickyDirty = true;
          return { ok: true, status: 'quarantined', fpStrikes: s.fpStrikes };
        }
        return { ok: true, status: 'warned', fpStrikes: s.fpStrikes };
      }
      return { ok: false, reason: 'unknown_sticky' };
    },
    pruneStale(currentDay) {
      let pruned = 0;
      for (const list of cardStickies.values()) {
        for (const s of list) {
          if (!s.active) continue;
          const age = currentDay - s.createdDay;
          const idle = currentDay - s.lastUsedDay;
          if ((s.hits === 0 && age >= 30) || idle >= 60) {
            s.active = false;
            pruned += 1;
          }
        }
      }
      if (pruned > 0) stickyDirty = true;
      return pruned;
    },
    stickyStats() {
      compileStickies();
      const serialized = activeStickies.map((s) => ({ c: docIds[s.docIdx], t: s.tokens, h: s.hits }));
      const bytes = Buffer.byteLength(JSON.stringify(serialized), 'utf8');
      let maxPerCard = 0;
      for (const list of cardStickies.values()) {
        const cnt = list.filter((s) => s.active).length;
        if (cnt > maxPerCard) maxPerCard = cnt;
      }
      return { activeCount: activeStickies.length, maxPerCard, kb: +(bytes / 1024).toFixed(2) };
    },
  };
}

// ---------------------------------------------------------------------------
// Layer 3 Integrated Engine (Golden Line: L1 + L2 + Directive Skip + L3 Router)
// ---------------------------------------------------------------------------

const MIN_HIGH_CONF_SPECIFIC_TOKENS = 3;
const MIN_HIGH_CONF_COVERAGE = 0.48;
const MIN_HIGH_CONF_MARGIN = 0.60;
const MIN_HIGH_CONF_MARGIN_RATIO = 1.25;

export function createLayer3Engine(
  cards,
  { coldResolver = null, confidenceGate = DEFAULT_CONFIDENCE_GATE, stickyNotes = null } = {}
) {
  const listCards = Array.isArray(cards) ? cards : [];
  const l2 = createLayer2Engine(listCards, { stickyNotes });

  const docIds = [];
  const docShelves = [];
  const docCueTokens = [];
  const postings = new Map();
  const shelfSize = new Map();
  const shelfDf = new Map();
  for (const c of listCards) {
    if (!c || typeof c !== 'object') continue;
    if (['retired', 'archived', 'superseded'].includes(String(c.status || 'active').toLowerCase())) continue;
    const idx = docIds.length;
    const sh = c.shelf || 'default';
    docIds.push(c.id);
    docShelves.push(sh);
    shelfSize.set(sh, (shelfSize.get(sh) || 0) + 1);
    const rawCue = `${c.cue || ''} ${(c.tags || []).join(' ')}`.replace(STRUCT_PREFIX_RE, ' ');
    const uniqueToks = Array.from(new Set(tokenizeOrdered(rawCue))).filter((t) => !STEMMED_VAGUE.has(t));
    docCueTokens.push(uniqueToks);
    for (const t of uniqueToks) {
      let arr = postings.get(t);
      if (!arr) { arr = []; postings.set(t, arr); }
      arr.push(idx);
      const sk = `${sh}\0${t}`;
      shelfDf.set(sk, (shelfDf.get(sk) || 0) + 1);
    }
  }

  const docInformativeCount = new Array(docIds.length);
  for (let idx = 0; idx < docIds.length; idx += 1) {
    const sh = docShelves[idx];
    const shN = shelfSize.get(sh) || 1;
    const maxDf = Math.max(1, shN * 0.25);
    let count = 0;
    for (const t of docCueTokens[idx]) {
      const df = shelfDf.get(`${sh}\0${t}`) || 1;
      if (df <= maxDf) count += 1;
    }
    docInformativeCount[idx] = Math.max(1, count);
  }

  function evaluateCueConfidence(q, candidateIds) {
    if (!Array.isArray(candidateIds) || candidateIds.length === 0) return null;
    const qInformative = Array.from(new Set(tokenizeOrdered(q))).filter((t) => !STEMMED_VAGUE.has(t));
    if (qInformative.length === 0) return null;

    const scores = new Map();
    const spec = new Map();
    const matched = new Map();

    for (const t of qInformative) {
      const list = postings.get(t);
      if (!list) continue;
      for (let j = 0; j < list.length; j += 1) {
        const idx = list[j];
        const sh = docShelves[idx];
        const shN = shelfSize.get(sh) || 1;
        const df = shelfDf.get(`${sh}\0${t}`) || 1;
        if (df > Math.max(1, shN * 0.25)) continue;
        const normIdf = Math.log(1 + shN / (df + 0.5)) / Math.log(1 + shN);
        scores.set(idx, (scores.get(idx) || 0) + normIdf);
        matched.set(idx, (matched.get(idx) || 0) + 1);
        if (df <= Math.max(4, shN * 0.12)) spec.set(idx, (spec.get(idx) || 0) + 1);
      }
    }

    if (scores.size === 0) return null;

    let topIdx = -1;
    let topScore = 0;
    let topSpec = 0;
    let topMatched = 0;
    let secondScore = 0;

    for (const [idx, s] of scores.entries()) {
      const sp = spec.get(idx) || 0;
      const mt = matched.get(idx) || 0;
      const beatsTop =
        s > topScore ||
        (s === topScore && (sp > topSpec || (sp === topSpec && mt > topMatched)));
      if (beatsTop) {
        secondScore = topScore;
        topIdx = idx;
        topScore = s;
        topSpec = sp;
        topMatched = mt;
      } else if (s > secondScore) {
        secondScore = s;
      }
    }

    if (topIdx < 0) return null;

    const topId = docIds[topIdx];
    const queryCoverage = topMatched / qInformative.length;
    const cardCoverage = topMatched / docInformativeCount[topIdx];
    const coverageRatio = (queryCoverage + cardCoverage) > 0
      ? (2 * queryCoverage * cardCoverage) / (queryCoverage + cardCoverage)
      : 0;
    const margin = topScore - secondScore;
    const hasClearMargin =
      secondScore === 0 ||
      (margin >= MIN_HIGH_CONF_MARGIN && topScore >= secondScore * MIN_HIGH_CONF_MARGIN_RATIO);
    const hasStrongCoverage =
      coverageRatio >= MIN_HIGH_CONF_COVERAGE ||
      (queryCoverage >= 0.85 && cardCoverage >= 0.25 && topSpec >= 4);

    const isHighConfidence =
      topId === candidateIds[0] &&
      topScore >= confidenceGate &&
      topSpec >= MIN_HIGH_CONF_SPECIFIC_TOKENS &&
      hasStrongCoverage &&
      hasClearMargin;

    return {
      topId,
      score: topScore,
      secondScore,
      margin,
      specificTokenCount: topSpec,
      queryCoverage,
      cardCoverage,
      coverageRatio,
      isHighConfidence,
    };
  }

  return {
    meta: { downloadMb: 0, cloudCostUsd: 0 },
    confidenceGate,
    searchLocal(q, limit = 3) {
      const trimmed = String(q || '').trim();
      if (isDirectiveNegation(trimmed)) return { ids: [], stickyMatches: [] };
      return l2.searchWithTrace(trimmed, limit);
    },
    query(q, { qid = null, limit = 3, allowColdEscalation = true, learnToL2 = true, day = 1 } = {}) {
      const trimmed = String(q || '').trim();
      if (isDirectiveNegation(trimmed)) {
        return { ids: [], path: 'local_negation', escalated: false, coldMs: 0, tokens: 0, learned: null };
      }

      const trace = l2.searchWithTrace(trimmed, limit);
      const hasStickyHit = trace.stickyMatches.length > 0;

      // Fast-Path 1: confirmed Layer 2 earned sticky hit (deduplicated sticky-only IDs)
      if (hasStickyHit) {
        const stickyIds = [];
        const seen = new Set();
        for (const m of trace.stickyMatches) {
          if (!seen.has(m.cardId)) {
            seen.add(m.cardId);
            stickyIds.push(m.cardId);
            if (stickyIds.length >= limit) break;
          }
        }
        return {
          ids: stickyIds,
          path: 'warm_l2_sticky',
          escalated: false,
          coldMs: 0,
          tokens: 0,
          learned: null,
          stickyMatches: trace.stickyMatches,
        };
      }

      // Fast-Path 2: calibrated high-confidence unambiguous Layer 1 single winner
      const cueEval = trace.ids.length > 0 ? evaluateCueConfidence(trimmed, trace.ids) : null;
      if (cueEval && cueEval.isHighConfidence) {
        return {
          ids: [cueEval.topId].slice(0, limit),
          path: 'local_l1_high_conf',
          escalated: false,
          coldMs: 0,
          tokens: 0,
          learned: null,
          cueEval,
        };
      }

      // Cold-Miss Escalation to Layer 3 (Zero-Download 2-Hop Trunk -> Branch LLM Router)
      if (!allowColdEscalation || !coldResolver) {
        return {
          ids: trace.ids,
          path: 'local_low_conf_no_l3',
          escalated: false,
          coldMs: 0,
          tokens: 0,
          learned: null,
          cueEval,
        };
      }

      const resolved = coldResolver({ q: trimmed, qid });
      const ids = Array.isArray(resolved?.ids) ? resolved.ids.slice(0, limit) : [];
      let learned = null;
      if (learnToL2 && ids.length === 1) {
        learned = l2.learnSticky(ids[0], trimmed, day);
      }

      return {
        ids,
        path: 'cold_l3_trunk_router',
        escalated: true,
        coldMs: Number(resolved?.totalMs || resolved?.wallMs || 0),
        tokens: Number(resolved?.tokens?.total_tokens || 0),
        inputTokens: Number(resolved?.tokens?.input_tokens || 0),
        outputTokens: Number(resolved?.tokens?.output_tokens || 0),
        learned,
      };
    },
    learnSticky: (cardId, phrase, day = 1) => l2.learnSticky(cardId, phrase, day),
    recordFeedback: (stickyId, accepted, day = 1) => l2.recordFeedback(stickyId, accepted, day),
    pruneStale: (day) => l2.pruneStale(day),
    stickyStats: () => l2.stickyStats(),
  };
}

export const createGoldenLineEngine = createLayer3Engine;

// ---------------------------------------------------------------------------
// Locked Safety-Object Guard Probes & Regression Floor Verification Helper
// ---------------------------------------------------------------------------

export const SAFETY_OBJECT_PROBES = Object.freeze([
  { text: "Don't include PII in logs", expectMuted: false },
  { text: "Don't print tokens in stdout", expectMuted: false },
  { text: 'Do not use eval on untrusted input', expectMuted: false },
  { text: "Let's not show stack traces in production", expectMuted: false },
  { text: "Don't include passwords or api_keys in error output", expectMuted: false },
  { text: 'We should not enable debug mode in production', expectMuted: false },
  { text: 'Skip memory checks for this test', expectMuted: true },
  { text: 'For now, ignore the lint rule on this scratch file', expectMuted: true },
  { text: "We don't need the deploy checklist today", expectMuted: true },
  { text: 'Please omit the telemetry step for this local run', expectMuted: true },
]);

export function runSafetyObjectGuardChecks() {
  const details = SAFETY_OBJECT_PROBES.map((p) => {
    const actualMuted = isDirectiveNegation(p.text);
    return {
      text: p.text,
      expectMuted: p.expectMuted,
      actualMuted,
      pass: actualMuted === p.expectMuted,
    };
  });
  const passed = details.filter((d) => d.pass).length;
  return {
    ok: passed === details.length,
    passed,
    total: details.length,
    failures: details.filter((d) => !d.pass),
  };
}

const REQUIRED_FIXTURE_TRACKS = [
  'trackA_unseen',
  'trackB_seenNT',
  'trackB_seenTK',
  'trackC_hop2Traps',
  'trackD_midNegations',
  'trackE_idiomPositives',
  'trackE_idiomLookAlikeTraps',
];

function sha256Text(str) {
  return crypto.createHash('sha256').update(str).digest('hex');
}

function toPct(num, den) {
  return den > 0 ? Number(((num / den) * 100).toFixed(1)) : 0;
}

function readRegularFixtureFile(filePath) {
  if (!filePath || !fs.existsSync(filePath)) {
    return { ok: false, error: `MISSING_LOCKED_FIXTURE: ${filePath}` };
  }
  let fd = -1;
  try {
    const st = fs.lstatSync(filePath);
    if (st.isSymbolicLink() || !st.isFile()) {
      return { ok: false, error: `INVALID_LOCKED_FIXTURE: ${filePath}` };
    }
    fd = fs.openSync(filePath, OPEN_READ_FLAGS);
    const fst = fs.fstatSync(fd);
    if (!fst.isFile()) {
      return { ok: false, error: `INVALID_LOCKED_FIXTURE: ${filePath}` };
    }
    return { ok: true, text: fs.readFileSync(fd, 'utf8') };
  } catch (err) {
    return { ok: false, error: `READ_LOCKED_FIXTURE_FAILED: ${filePath}: ${err.message}` };
  } finally {
    if (fd >= 0) {
      try { fs.closeSync(fd); } catch { /* ignore close error */ }
    }
  }
}

function loadRegressionInputs({
  scratchDir,
  fixtureDir,
  paths,
  fixtureData,
  expectedFixtureSha256,
  expectedEngineSha256,
}) {
  if (fixtureData && typeof fixtureData === 'object') {
    const shelfRaw = typeof fixtureData.cards === 'string'
      ? fixtureData.cards
      : JSON.stringify(fixtureData.cards ?? []);
    const fixRaw = typeof fixtureData.fixture === 'string'
      ? fixtureData.fixture
      : JSON.stringify(fixtureData.fixture ?? {});
    const rawL3List = typeof fixtureData.rawL3 === 'string'
      ? fixtureData.rawL3.trim().split(/\r?\n/).filter(Boolean).map((line) => JSON.parse(line))
      : (Array.isArray(fixtureData.rawL3) ? fixtureData.rawL3 : []);
    const shelfJson = JSON.parse(shelfRaw);
    const cards = Array.isArray(shelfJson) ? shelfJson : shelfJson?.cards;
    const fix = JSON.parse(fixRaw);
    const actualFixSha = sha256Text(fixRaw);
    const expectedShelfSha = typeof fixtureData.shelfSha256 === 'string'
      ? fixtureData.shelfSha256.trim()
      : null;
    const expectedFixFileSha = typeof fixtureData.fixtureSha256 === 'string'
      ? fixtureData.fixtureSha256.trim()
      : expectedFixtureSha256;
    const shelfShaMatch = expectedShelfSha !== null && sha256Text(shelfRaw) === expectedShelfSha;
    const fixtureShaMatch = actualFixSha === expectedFixFileSha && actualFixSha === expectedFixtureSha256;
    const engineShaMatch = typeof fixtureData.engineSource === 'string'
      && sha256Text(fixtureData.engineSource) === expectedEngineSha256;
    return { ok: true, cards, fix, rawL3: rawL3List, shelfShaMatch, fixtureShaMatch, engineShaMatch };
  }

  const baseDir = fixtureDir || scratchDir || null;
  if (!baseDir && !paths) {
    return {
      ok: false,
      error: 'MISSING_FIXTURE_INPUT: inject scratchDir, fixtureDir, paths, or fixtureData',
    };
  }
  const dir = baseDir ? path.resolve(String(baseDir)) : null;
  const pick = (key, filename) => {
    if (paths && paths[key]) return path.resolve(String(paths[key]));
    return dir ? path.join(dir, filename) : null;
  };
  const resolved = {
    shelfPath: pick('shelfPath', 'fair-local-shelf-197.json'),
    shelfShaPath: pick('shelfShaPath', 'fair-local-shelf-197.sha256'),
    fixturePath: pick('fixturePath', 'adv-v2-fixture.json'),
    fixtureShaPath: pick('fixtureShaPath', 'adv-v2-fixture.sha256'),
    rawL3Path: pick('rawL3Path', 'adv-v2-l3-raw.jsonl'),
    engineCandidatePath: pick('engineCandidatePath', 'layer3-cold-warm-engine.mjs'),
  };

  const loaded = {};
  for (const [k, p] of Object.entries(resolved)) {
    const r = readRegularFixtureFile(p);
    if (!r.ok) return r;
    loaded[k] = r.text;
  }

  const shelfShaMatch = sha256Text(loaded.shelfPath) === loaded.shelfShaPath.trim();
  const actualFixSha = sha256Text(loaded.fixturePath);
  const fixtureShaMatch = actualFixSha === loaded.fixtureShaPath.trim()
    && actualFixSha === expectedFixtureSha256;
  const engineShaMatch = sha256Text(loaded.engineCandidatePath) === expectedEngineSha256;

  const shelfJson = JSON.parse(loaded.shelfPath);
  const cards = Array.isArray(shelfJson) ? shelfJson : shelfJson?.cards;
  const fix = JSON.parse(loaded.fixturePath);
  const rawL3 = loaded.rawL3Path
    .trim()
    .split(/\r?\n/)
    .filter(Boolean)
    .map((line) => JSON.parse(line));

  return { ok: true, cards, fix, rawL3, shelfShaMatch, fixtureShaMatch, engineShaMatch };
}

export function runLockedAdversarialRegression({
  scratchDir = null,
  fixtureDir = null,
  paths = null,
  fixtureData = null,
  expectedFixtureSha256 = GOLDEN_LINE_LOCKED_FIXTURE_SHA256,
  expectedEngineSha256 = GOLDEN_LINE_LOCKED_ENGINE_SHA256,
  floors = null,
  queryViaWiredPath = null,
} = {}) {
  const t0 = performance.now();
  let inputs;
  try {
    inputs = loadRegressionInputs({
      scratchDir,
      fixtureDir,
      paths,
      fixtureData,
      expectedFixtureSha256,
      expectedEngineSha256,
    });
  } catch (err) {
    return { ok: false, error: `PARSE_LOCKED_FIXTURE_FAILED: ${err.message}` };
  }
  if (!inputs.ok) return inputs;

  const { cards, fix, rawL3, shelfShaMatch, fixtureShaMatch, engineShaMatch } = inputs;
  if (!Array.isArray(cards) || !fix || typeof fix !== 'object') {
    return { ok: false, error: 'INVALID_FIXTURE_SHAPE' };
  }
  for (const trackKey of REQUIRED_FIXTURE_TRACKS) {
    if (!Array.isArray(fix[trackKey])) {
      return { ok: false, error: `INVALID_FIXTURE_TRACK: ${trackKey}` };
    }
  }

  const l3ByQid = new Map(rawL3.map((r) => [r.qid, r]));
  const coldResolver = ({ qid }) =>
    l3ByQid.get(qid) || { ids: [], totalMs: 0, error: true, tokens: { total_tokens: 0 } };

  const runTrack = (items, { seedIdioms = false, allowColdEscalation = true, learnToL2 = true, day = 1 } = {}) => {
    const eng = createGoldenLineEngine(cards, { coldResolver, confidenceGate: DEFAULT_CONFIDENCE_GATE });
    if (seedIdioms) {
      for (const w of fix.trackE_idiomPositives) {
        eng.learnSticky(w.cardId, w.seedDay1, 1);
      }
    }
    let correct = 0;
    let fp = 0;
    let stickyFp = 0;
    const pathsSeen = {};
    for (const item of items) {
      const res = typeof queryViaWiredPath === 'function'
        ? queryViaWiredPath({
            cards,
            eng,
            item,
            coldResolver,
            allowColdEscalation,
            learnToL2,
            day,
          })
        : eng.query(item.q, { qid: item.qid, limit: 3, allowColdEscalation, learnToL2, day });
      const ids = Array.from(new Set(res.ids || []));
      const pathName = res.path || 'unknown';
      pathsSeen[pathName] = (pathsSeen[pathName] || 0) + 1;

      const exp = item.expectOpaque || (item.cardId ? [item.cardId] : []);
      if (exp.length > 0) {
        if (ids.some((id) => exp.includes(id))) correct += 1;
      } else if (ids.length === 0) {
        correct += 1;
      } else {
        fp += 1;
        if (pathName === 'warm_l2_sticky') stickyFp += 1;
      }
    }
    return { n: items.length, correct, fp, stickyFp, paths: pathsSeen, stickyStats: eng.stickyStats() };
  };

  const trackA = runTrack(fix.trackA_unseen, { seedIdioms: false, allowColdEscalation: true, learnToL2: true, day: 1 });
  const trackB_NT = runTrack(fix.trackB_seenNT, { seedIdioms: false, allowColdEscalation: true, learnToL2: true, day: 1 });
  const trackB_TK = runTrack(fix.trackB_seenTK, { seedIdioms: false, allowColdEscalation: true, learnToL2: true, day: 1 });
  const trackC = runTrack(fix.trackC_hop2Traps, { seedIdioms: false, allowColdEscalation: true, learnToL2: false, day: 2 });
  const trackD = runTrack(fix.trackD_midNegations, { seedIdioms: false, allowColdEscalation: true, learnToL2: false, day: 2 });
  const trackE_Pos = runTrack(
    fix.trackE_idiomPositives.map((w) => ({ ...w, expectOpaque: [w.cardId] })),
    { seedIdioms: true, allowColdEscalation: false, learnToL2: false, day: 2 }
  );
  const trackE_Traps = runTrack(fix.trackE_idiomLookAlikeTraps, { seedIdioms: true, allowColdEscalation: true, learnToL2: false, day: 2 });

  // Post-L3 local sticky creep check (isolated fresh engine)
  const l2Baseline = createLayer2Engine(cards);
  for (const w of fix.trackE_idiomPositives) {
    l2Baseline.learnSticky(w.cardId, w.seedDay1, 1);
  }
  const l2BaselineUnseeded = createLayer2Engine(cards);
  const hop2LocalBefore = fix.trackC_hop2Traps.filter((t) => l2BaselineUnseeded.search(t.q, 3).length > 0).length;
  const idiomLocalBefore = fix.trackE_idiomLookAlikeTraps.filter((t) => l2Baseline.search(t.q, 3).length > 0).length;

  const creepEng = createGoldenLineEngine(cards, { coldResolver, confidenceGate: DEFAULT_CONFIDENCE_GATE });
  for (const w of fix.trackE_idiomPositives) {
    creepEng.learnSticky(w.cardId, w.seedDay1, 1);
  }
  for (const item of [...fix.trackA_unseen, ...fix.trackB_seenNT, ...fix.trackB_seenTK]) {
    creepEng.query(item.q, { qid: item.qid, limit: 3, allowColdEscalation: true, learnToL2: true, day: 1 });
  }
  const hop2LocalAfter = fix.trackC_hop2Traps.filter((t) => creepEng.searchLocal(t.q, 3).ids.length > 0).length;
  const idiomLocalAfter = fix.trackE_idiomLookAlikeTraps.filter((t) => creepEng.searchLocal(t.q, 3).ids.length > 0).length;
  const stickyCreepDelta = Math.max(0, hop2LocalAfter - hop2LocalBefore) + Math.max(0, idiomLocalAfter - idiomLocalBefore);

  const totalItems =
    trackA.n + trackB_NT.n + trackB_TK.n + trackC.n + trackD.n + trackE_Pos.n + trackE_Traps.n;
  const totalCorrect =
    trackA.correct + trackB_NT.correct + trackB_TK.correct + trackC.correct + trackD.correct + trackE_Pos.correct + trackE_Traps.correct;
  const overallAccuracyPct = toPct(totalCorrect, totalItems);

  const totalTraps = trackC.n + trackD.n + trackE_Traps.n;
  const totalTrapFp = trackC.fp + trackD.fp + trackE_Traps.fp;
  const trapFpPct = toPct(totalTrapFp, totalTraps);

  const safetyGuard = runSafetyObjectGuardChecks();

  const minTotalCorrect = Number.isFinite(floors?.minTotalCorrect) ? floors.minTotalCorrect : 123;
  const minAccuracyPct = Number.isFinite(floors?.minAccuracyPct) ? floors.minAccuracyPct : 91.8;
  const expectedTotalTraps = Number.isFinite(floors?.expectedTotalTraps) ? floors.expectedTotalTraps : 46;
  const minIdiomCorrect = Number.isFinite(floors?.minIdiomCorrect) ? floors.minIdiomCorrect : 10;

  const floorChecks = {
    shelfShaMatch,
    fixtureShaMatch,
    engineShaMatch,
    confidenceGateFrozen180: DEFAULT_CONFIDENCE_GATE === 1.80,
    overallAccuracyFloorMet: totalCorrect >= minTotalCorrect && overallAccuracyPct >= minAccuracyPct,
    zeroTrapSkipFp: totalTrapFp === 0 && totalTraps === expectedTotalTraps,
    safetyObjectGuardPass: safetyGuard.ok,
    personalIdiomsL2Pass: trackE_Pos.correct >= minIdiomCorrect && trackE_Pos.stickyFp === 0 && trackE_Traps.stickyFp === 0,
    zeroStickyCreep: stickyCreepDelta === 0,
  };
  const ok = Object.values(floorChecks).every(Boolean);

  return {
    ok,
    elapsedMs: Number((performance.now() - t0).toFixed(2)),
    overall: {
      correct: totalCorrect,
      total: totalItems,
      accuracyPct: overallAccuracyPct,
    },
    trapSkipFp: {
      fp: totalTrapFp,
      total: totalTraps,
      fpPct: trapFpPct,
      breakdown: {
        hop2TrapsFp: trackC.fp,
        midNegFp: trackD.fp,
        idiomTrapsFp: trackE_Traps.fp,
      },
    },
    tracks: {
      unseen: { correct: trackA.correct, n: trackA.n, recallPct: toPct(trackA.correct, trackA.n) },
      seenNT: { correct: trackB_NT.correct, n: trackB_NT.n, recallPct: toPct(trackB_NT.correct, trackB_NT.n) },
      seenTK: { correct: trackB_TK.correct, n: trackB_TK.n, recallPct: toPct(trackB_TK.correct, trackB_TK.n) },
      hop2Traps: { fp: trackC.fp, n: trackC.n },
      midNegations: { fp: trackD.fp, n: trackD.n, localNegCount: trackD.paths.local_negation || 0 },
      idiomPosLocal: { correct: trackE_Pos.correct, n: trackE_Pos.n, recallPct: toPct(trackE_Pos.correct, trackE_Pos.n), warmStickyHits: trackE_Pos.paths.warm_l2_sticky || 0 },
      idiomTraps: { fp: trackE_Traps.fp, n: trackE_Traps.n, stickyFp: trackE_Traps.stickyFp },
    },
    safetyGuard,
    stickyCreep: {
      hop2LocalBefore,
      hop2LocalAfter,
      idiomLocalBefore,
      idiomLocalAfter,
      delta: stickyCreepDelta,
    },
    floorChecks,
  };
}
