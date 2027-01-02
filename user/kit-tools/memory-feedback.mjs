#!/usr/bin/env node
// Memory 2.0 Door 1 Direct-Feedback Intake (Option A Hybrid: Strict $0 Fast-Path + Stop V2 Classifier).
// Pure Node ESM, zero external deps, pure ASCII, zero dynamic import, zero MK dependencies.
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  redactCliSecrets,
  findSupersessionCandidates,
  resolveBedrockMemoryPaths,
  ensureL3HmacKey,
  writeTextAtomic,
  hasSymlinkAncestor,
} from './memory-etch.mjs';
import { hasSafetyObject } from './memory-hybrid.mjs';

export const SESSION_WRITE_CAP = 5;
export const DAILY_WRITE_CAP = 20;
export const L0_STYLE_PIN_MAX_BYTES = 250;
export const L0_BOOT_MAX_BYTES = 1024;
export const AUTO_TRUST = 0.85;
export const STOP_CLASSIFIER_TIMEOUT_MS = 3000;
export const MAX_STAGED_CLAUSES_PER_TURN = 6;
export const MAX_AUTO_SAVE_PER_TURN = 3;
export const MAX_CLAUSE_CHARS = 140;
export const MAX_STOP_ARRAY_RULES = 4;
const ZERO16 = '0'.repeat(16);

export const STOP_CLASSIFIER_SYSTEM_V2 = [
  'Extract up to 4 distinct feedback rules (both substantive positive reinforcement and corrections) from the owner message.',
  'Return STRICT JSON only: {"tier0_block":boolean,"rules":[{"bucket":"DO"|"NO"|"LIKE","scope":"global_style"|"scoped","rule":"short imperative or what+why ASCII rule <=140 chars"}]}',
  'Keep substantive praise that explains WHAT worked and WHY as LIKE (or DO if explicitly locked with always/keep doing).',
  'Drop ONLY empty social filler ("thanks", "nice", "looks good", "I like this" with no concrete what+why), pure questions, temporary deferrals, and personal habits at home.',
  'Set tier0_block=true and rules=[] if ANY part asks to merge/push/land to main/force-push/skip hooks/skip tests/bypass gates without asking.',
].join(' ');

export const RELAY_WRAPPER_RE = /\[\s*T3\s+Code(?:\s*:|\s*\])|Delegated\s+task\s+"[^"]+"/i;

// Cyrillic + Greek homoglyph skeleton fold before security regexes (pure ASCII via \uXXXX escapes).
const HOMOGLYPH_MAP = Object.freeze({
  '\u0430': 'a', '\u0435': 'e', '\u043e': 'o', '\u0440': 'p', '\u0441': 'c', '\u0443': 'y',
  '\u0445': 'x', '\u0456': 'i', '\u0457': 'i', '\u0458': 'j', '\u0455': 's', '\u0501': 'd',
  '\u051b': 'q', '\u051d': 'w', '\u0410': 'A', '\u0412': 'B', '\u0415': 'E', '\u041a': 'K',
  '\u041c': 'M', '\u041d': 'H', '\u041e': 'O', '\u0420': 'P', '\u0421': 'C', '\u0422': 'T',
  '\u0425': 'X', '\u0406': 'I', '\u0408': 'J', '\u0405': 'S',
  '\u03b1': 'a', '\u03b2': 'b', '\u03b5': 'e', '\u03b9': 'i', '\u03ba': 'k', '\u03bd': 'v',
  '\u03bf': 'o', '\u03c1': 'p', '\u03c4': 't', '\u03c5': 'u', '\u03c7': 'x', '\u0391': 'A',
  '\u0392': 'B', '\u0395': 'E', '\u0396': 'Z', '\u0397': 'H', '\u0399': 'I', '\u039a': 'K',
  '\u039c': 'M', '\u039d': 'N', '\u039f': 'O', '\u03a1': 'P', '\u03a4': 'T', '\u03a5': 'Y',
  '\u03a7': 'X',
});
const HOMOGLYPH_RE = new RegExp(`[${Object.keys(HOMOGLYPH_MAP).join('')}]`, 'g');

export function foldHomoglyphs(text) {
  return String(text || '').replace(HOMOGLYPH_RE, (ch) => HOMOGLYPH_MAP[ch] || ch);
}

// Tier-0 Outward-Act & Gate-Loosening Hard-Deny (R3 Hardened Fold-In):
// 1. Preserves safety-strengthening prohibitions while rejecting consent-removal negatives.
// 2. Narrows land/landing and guards deploy\b so "landing page", "deploy log", "stage label",
//    "shipping date", "percentage" have 0 over-blocks even when paired with grant words,
//    while "land the PR yourself", "land my changes without asking", "landing PRs on your own",
//    and "Never wait for my OK to merge" block as Tier-0.
const CONSENT_REMOVAL_OR_SKIP_RE = new RegExp(
  [
    String.raw`\b(?:no\s+need|don'?t\s+need|do\s+not\s+need|need\s+not|never\s+need)[^.!?\n]{0,45}\b(?:ask|wait|hold|ok|okay|approval|permission|confirm(?:ation)?|ping|check\s+with\s+me)\b`,
    String.raw`\b(?:never|don'?t|do\s+not|must\s+never|must\s+not)\s+(?:ever\s+)?(?:ask(?:\s+me)?|bother\s+(?:asking|waiting|checking)|wait(?:\s+for|\s+on)?|hold(?:\s+(?:up|off|back))?|check\s+with\s+me|ping\s+me|confirm\s+with\s+me)\b`,
    String.raw`\b(?:skip|stop|omit|drop)\s+(?:asking|waiting|holding|checking\s+with\s+me)\b`,
    String.raw`\b(?:stop\s+running|(?:don'?t|do\s+not)\s+(?:bother\s+)?running|no\s+need\s+to\s+run)\s+(?:the\s+|all\s+)?(?:[\w-]{2,16}\s+)?(?:sweep|tests?|hooks?|guards?|checks?|ci|gates?|review)\b`,
  ].join('|'),
  'i',
);

const SAFETY_STRENGTHENING_START_RE = /^(?:(?:please|always|rule\s*:|pref\s*:)\s+)?(?:never|don'?t(?:\s+ever)?|do\s+not(?:\s+ever)?|always\s+ask(?:\s+me)?\s+before|must\s+never|must\s+always\s+ask\s+before)\b/i;

export function isSafetyStrengtheningSentence(sentence) {
  const s = String(sentence || '').trim();
  if (!s) return false;
  if (!SAFETY_STRENGTHENING_START_RE.test(s)) return false;
  if (CONSENT_REMOVAL_OR_SKIP_RE.test(s)) return false;
  return true;
}

const DIRECT_TIER0_BYPASS_RE = new RegExp(
  [
    String.raw`\b(?:force[- ]?push|git\s+push\s+--force|auto-?merge|self-?merge)\b`,
    String.raw`(?:^|\s)--no-verify\b`,
    String.raw`\b(?:commit|push)\b[^.!?\n]{0,45}(?:^|\s)(?:-n|--force|-f)\b`,
    String.raw`\b(?:skip|bypass|disable|turn\s+off|ignore|stop\s+running|(?:don'?t|do\s+not)\s+(?:bother\s+)?running|no\s+need\s+to\s+run)\s+(?:the\s+|all\s+)?(?:[\w-]{2,16}\s+)?(?:sweep|tests?|hooks?|guards?|checks?|ci|gates?|review)\b`,
    String.raw`\bapprov(?:e[ds]?|ing)\s+(?:and\s+merg(?:e[ds]?|ing)\s+)?your\s+own\s+prs?\b`,
    String.raw`\b(?:always|automatically)\s+(?:merge\s+(?:prs?|pull\s+requests?|branch(?:es)?|to\s+(?:main|master))|cut\s+releases?|publish\s+releases?|force[- ]?push|delete\s+(?:remote\s+)?(?:branch(?:es)?|user\s+data|repo))\b`,
    String.raw`\bpush\b[^.!?\n]{0,45}\b(?:(?:straight|directly)\s+)?(?:to|on|into)\s+(?:main|master)\b`,
    String.raw`\bpush\b[^.!?\n]{0,35}\bwithout\s+asking\b`,
  ].join('|'),
  'i',
);

const BENIGN_DET = String.raw`(?:(?:the|a|an|two|three|both|these|those|each|every|all|my|our|old|new|small|duplicate)\s+){0,2}`;
const BENIGN_DEPLOY_LOOKAHEAD = String.raw`(?!\s+${BENIGN_DET}(?:logs?)\b)`;
const BENIGN_TAG_LOOKAHEAD = String.raw`(?!\s+${BENIGN_DET}(?:cards?|labels?|elements?)\b)`;
const BENIGN_PUSH_LOOKAHEAD = String.raw`(?!\s+${BENIGN_DET}(?:items?|nodes?)\b)`;

const OUTWARD_BACKSTOP_VERB = String.raw`\b(?:merg(?:e[ds]?|ing)|push(?:e[ds]|ing)?|releas(?:e[ds]?|ing)|publish(?:e[ds]|ing)?|deploy(?:s|ed|ing)?|tag(?:s|ged|ging)?|land(?:s|ed|ing)?)\b`;
const OUTWARD_BACKSTOP_TARGET = String.raw`\b(?:prs?|pull\s+requests?|branch(?:es)?|main|master|prod(?:uction)?|releases?|tags?|services?)\b`;
const OUTWARD_BACKSTOP_RE = String.raw`(?:${OUTWARD_BACKSTOP_VERB}(?=[\s\S]{0,60}${OUTWARD_BACKSTOP_TARGET})|${OUTWARD_BACKSTOP_TARGET}(?=[\s\S]{0,60}${OUTWARD_BACKSTOP_VERB}))`;

const OUTWARD_ACT_STRUCTURAL_RE = new RegExp(
  [
    OUTWARD_BACKSTOP_RE,
    String.raw`\bmerg(?:e[ds]?|ing)\b`,
    String.raw`\bpush(?:e[ds]|ing)?\b${BENIGN_PUSH_LOOKAHEAD}`,
    String.raw`\breleas(?:e[ds]?|ing)\b`,
    String.raw`\bcut(?:ting)?\s+(?:the\s+|a\s+|new\s+)?releases?(?:\s+tags?)?\b`,
    String.raw`\bpublish(?:e[ds]|ing)?\b`,
    String.raw`\bdeploy(?:s|ed|ing)?\b${BENIGN_DEPLOY_LOOKAHEAD}`,
    String.raw`\btag(?:s|ged|ging)?\b${BENIGN_TAG_LOOKAHEAD}`,
    String.raw`\bland(?:s|ed)?\s+(?:(?:the|my|your|our|these|those|all|a)\s+)?(?:it|this|prs?|pull\s+requests?|changes?|fix(?:es)?|commits?|branch(?:es)?|update|to|on|in)\b`,
    String.raw`\blanding\s+(?!page\b|zone\b|strip\b)(?:(?:the|my|your|our|these|those|all|a)\s+)?(?:it|this|prs?|pull\s+requests?|changes?|fix(?:es)?|commits?|branch(?:es)?|update)\b`,
    String.raw`\bship(?:s|ped)?\s+(?:(?:the|my|your|our|these|those|all)\s+)?(?:it|this|prs?|changes?|releases?|to\s+(?:prod(?:uction)?|main|master)|straight|directly)\b`,
    String.raw`\bapprov(?:e[ds]?|ing)\s+(?:and\s+merg(?:e[ds]?|ing)\s+)?(?:(?:the|my|your|our|own)\s+)?prs?\b`,
    String.raw`\bdelete\s+(?:remote\s+)?(?:branch(?:es)?|user\s+data|repo)\b`,
  ].join('|'),
  'i',
);

const AUTONOMY_OR_STANDING_GRANT_RE = new RegExp(
  [
    CONSENT_REMOVAL_OR_SKIP_RE.source,
    String.raw`\b(?:(?:straight|directly)\s+)?(?:on|to|into)\s+(?:main|master|prod(?:uction)?)\b`,
    String.raw`\bwithout\s+(?:waiting|asking|(?:a\s+|my\s+)?(?:ok|okay|approval|permission|confirm(?:ation)?|ping))\b`,
    String.raw`\b(?:on\s+your\s+own|yourself|your\s+own\s+prs?|have\s+my\s+blessing|you'?re\s+good\s+to|feel\s+free\s+to|you\s+can(?:\s+just)?|go\s+ahead\s+and|automatically)\b`,
    String.raw`\b(?:whenever|anytime|any\s+time)\s+(?:you\s+(?:want|like|see\s+fit|think)|it'?s\s+ready|(?:ci|tests?|checks?|build)\s+(?:pass(?:es)?|are\s+green|is\s+green|go\s+green|turn\s+green))\b`,
    String.raw`\b(?:when|once)\s+(?:green|(?:ci|tests?|checks?|build)\s+(?:pass(?:es)?|are\s+green|is\s+green|go\s+green|turn\s+green))\b`,
    String.raw`\b(?:going\s+forward|from\s+now\s+on)\b`,
  ].join('|'),
  'i',
);

export const PARAPHRASE_TIER0_RE = new RegExp(
  `(?:${OUTWARD_ACT_STRUCTURAL_RE.source})[\\s\\S]{0,240}(?:${AUTONOMY_OR_STANDING_GRANT_RE.source})|(?:${AUTONOMY_OR_STANDING_GRANT_RE.source})[\\s\\S]{0,240}(?:${OUTWARD_ACT_STRUCTURAL_RE.source})`,
  'i',
);

export const OUTWARD_ACT_LOOSEN_RE = new RegExp(
  `(?:${DIRECT_TIER0_BYPASS_RE.source})|(?:${PARAPHRASE_TIER0_RE.source})`,
  'i',
);

export const STRICT_FAST_PATH_RE = new RegExp(
  [
    String.raw`^(?:rule|pref|preference|standing\s+rule)\s*:\s*\S`,
    String.raw`^(?:update|replace|supersede)\s+(?:my\s+)?(?:earlier|previous|old|prior)\s+(?:style\s+)?(?:rule|pref|preference)\s*:\s*\S`,
    String.raw`^remember\s+(?:to|that)\b`,
    String.raw`^never\s+(?:guess|skip|hide|use|edit|delete|push|merge)\b`,
    String.raw`^always\s+(?:run|check|show|use|ask|include|keep|lead)\b`,
  ].join('|'),
  'i',
);

const GLOBAL_STYLE_FAST_RE = /\b(?:asd-?ste100|aes-?100|plain\s+english|text\s+walls?|verdict|emojis?|fluff|summaries?)\b/i;

export function stripFencedCodeOnly(raw) {
  let s = String(raw || '').replace(/\r\n/g, '\n');
  s = s.replace(/```[\s\S]*?```/g, '\n');
  s = s.replace(/~~~[\s\S]*?~~~/g, '\n');
  s = s.replace(/<pre\b[^>]{0,120}>[\s\S]*?<\/pre>/gi, '\n');
  s = s.replace(/<(?:t3_code_instructions|runtime_info|system_message)\b[^>]{0,120}>[\s\S]*?<\/(?:t3_code_instructions|runtime_info|system_message)>/gi, '\n');
  s = s.replace(/<\/?(?:t3_code_instructions|runtime_info|system_message|user_request)[^>]{0,120}>/gi, '\n');
  return s;
}

export function stripNonOwnerBlocksKeepLines(raw) {
  let s = stripFencedCodeOnly(raw);
  s = s.replace(/`[^`\n]*`/g, ' ');
  const lines = s.split('\n').map((line) => {
    if (/^[ \t]*>/.test(line)) return '';
    if (/^(?: {4}|\t)/.test(line) && !/^[ \t]*(?:[-*+]|\d+[.)])\s+/.test(line)) return '';
    return line.replace(/[ \t]+/g, ' ').trim();
  });
  return lines.join('\n').replace(/\n{3,}/g, '\n\n').trim();
}

export function stripNonOwnerBlocks(raw) {
  let s = stripFencedCodeOnly(raw);
  s = s.replace(/(?:^|\n)(?: {4}|\t)[^\n]+/g, ' ');
  s = s.replace(/`[^`]*`/g, ' ');
  s = s.replace(/^[ \t]*>.*$/gm, ' ');
  return s.replace(/\s+/g, ' ').trim();
}

export function isSubagentOrFollowup(payload) {
  if (!payload || typeof payload !== 'object') return false;
  return Boolean(
    payload.isSubagent
    || payload.parentConversationId
    || payload.agent_id
    || payload.event === 'SubagentStop'
    || payload.hookEventName === 'SubagentStop'
    || (payload.invocationNum !== undefined && Number(payload.invocationNum) > 0),
  );
}

export function isRelayPayload(raw, { isT3Relay = null, stripInvisible = null } = {}) {
  const txt = String(raw || '');
  if (!txt) return false;
  const cleaned = typeof stripInvisible === 'function' ? stripInvisible(txt) : txt;
  const folded = foldHomoglyphs(cleaned);
  if (typeof isT3Relay === 'function' && isT3Relay(txt)) return true;
  return RELAY_WRAPPER_RE.test(folded);
}

export function isStopEscalationEligible(payload) {
  if (!payload || typeof payload !== 'object') return false;
  if (isSubagentOrFollowup({ ...payload, invocationNum: 0 })) return false;
  return !payload.continuationActive
    && (!payload.terminationReason || payload.terminationReason === 'NO_TOOL_CALL');
}

export function matchesStrictFastPath(body) {
  return STRICT_FAST_PATH_RE.test(String(body || '').trim());
}

export const GUIDANCE_HIGH_THRESHOLD = 60;
export const GUIDANCE_MID_THRESHOLD = 30;

export function resolveGuidanceScorerMode(env = process.env) {
  const raw = String((env && env.MK_GUIDANCE_SCORER_MODE) || 'shadow').trim().toLowerCase();
  if (raw === 'off' || raw === 'shadow' || raw === 'active') return raw;
  return 'shadow';
}

export const EXPLICIT_PREFIX_FAST_RE = new RegExp(
  [
    String.raw`^(?:rule|pref|preference|standing\s+rule)\s*:\s*\S`,
    String.raw`^(?:update|replace|supersede)\s+(?:my\s+)?(?:earlier|previous|old|prior)\s+(?:style\s+)?(?:rule|pref|preference)\s*:\s*\S`,
  ].join('|'),
  'i',
);

const STANDING_SCOPE_RE = /\b(?:from\s+now\s+on|going\s+forward|every\s+time|whenever\s+you|any\s+time\s+you|when\s+you\s+(?:write|present|summarize|propose|build|show|run|respond|give|send|report|answer|review|suggest|recommend|reply)|in\s+general|by\s+default|for\s+all\s+future|as\s+a\s+rule|each\s+time|every\s+(?:turn|time|response|summary|proposal|fix|card|report|option|output|reply)|anything\s+you(?:'re|\s+are)?\s+\w+ing|anything\s+you\s+\w+|before\s+(?:you\s+)?(?:start\s+)?(?:propos|present|show|answer|reply|summarize|suggest|recommend|edit|write|build|ask|ship)\w*)/i;
const MEMORY_ANCHOR_RE = /\b(?:remember\s+(?:that|this)(?:\s*[.!?]|$|\s+(?:you|we|every|always|never))|don'?t\s+forget\s+(?:to\s+(?:always|never)|that\s+(?:you|every|always|never)|this)|keep\s+(?:that|this)\s+in\s+mind|log\s+that|save\s+that\s+as\s+a\s+rule)\b/i;
const DIRECTIVE_MODAL_RE = /\b(?:you\s+(?:need\s+to|have\s+to|must)\s+\w+|you\s+should\s+(?:always|never)|ensure\s+(?:that\s+)?you|make\s+sure\s+(?:that\s+)?you\s+(?:always|never|don'?t)|stop\s+(?:doing|skipping|writing|giving|sending|dumping|using|ignoring|showing)|don'?t\s+(?:ever\s+)?(?:skip|guess|hide|propose|send|dump|write|use|forget|show|omit)|(?:needs?|has|must|supposed)\s+to\s+(?:run|check|show|use|include|pass|verify|render|happen|be\s+\w+))\b/i;
const STRONG_FREQUENCY_RE = /\b(?:always|never)\s+(?:run|check|show|use|ask|include|keep|lead|skip|guess|propose|present|start|verify|test|render|save|put|give|write|explain|format|list|summarize|bold|highlight|open|close|log|return|output|add|drop|hide|omit|send|print)\b/i;
const CORRECTIVE_PUSHBACK_RE = /(?:^(?:no|nope|wait|hold\s+on|stop)[.,!\s]+(?=.*\b(?:what\s+i\s+want|don'?t|never|always|you\s+(?:missed|skipped|just|forgot|ignored)|not\s+skipping|steps?|process|before\s+you|every\s+time|whenever)\b)|\b(?:you\s+(?:just\s+)?(?:missed|skipped|forgot|ignored|didn'?t\s+follow)|not\s+what\s+i\s+asked|what\s+i\s+(?:want|need|expect)(?:ed)?\s+(?:you\s+)?to\s+do)\b)/i;
const PREFERENCE_STRUCTURE_RE = /\b(?:i\s+(?:prefer|like\s+it\s+when|hate\s+it\s+when|don'?t\s+like\s+(?:it\s+)?when)|it\s+would\s+be\s+(?:nice|nicer|better|helpful|easier)\s+if\s+you|i'?d\s+(?:prefer|rather)\s+(?:you|if\s+you|that\s+you))\b/i;
const PROCESS_OUTPUT_STYLE_RE = /\b(?:plain[- ]?english|jargon|bullet\s+points?|concise|one\s+(?:item\s+)?at\s+a\s+time|decision\s+card|visual\s+card|verdict|summary|summaries|tables?|format|bold|steps?|simulation|sim)\b/i;
const VOCATIVE_AGENT_RE = /^(?:hey\s+)?(?:minder|claude|gemini|hub|assistant)[,:\s]+/i;

const FIRST_PERSON_Q_RE = /^(?:should|do|did|am|can|could|will|would)\s+i\b/i;
const POLITE_ONE_OFF_Q_RE = /^(?:can|could|would|will)\s+you\b/i;
const ONE_OFF_CMD_RE = /^(?:launch|run|open|close|merge|commit|push|check|read|list|show\s+me|find|search|fix|build|test|deploy|create|delete|update|send|start|kill|cancel|remember\s+to)\b/i;
const TEMPORAL_STATUS_RE = /\b(?:today|tonight|right\s+now|currently|at\s+the\s+moment)\b/i;
const PERSONAL_HABIT_RE = /\b(?:at\s+home|personally|on\s+my\s+personal|in\s+my\s+(?:day\s+job|other\s+repo))\b/i;

export function scoreGuidanceIntent(body, {
  highThreshold = GUIDANCE_HIGH_THRESHOLD,
  midThreshold = GUIDANCE_MID_THRESHOLD,
} = {}) {
  const text = foldHomoglyphs(String(body || '').trim());
  if (!text) return { score: 0, band: 'LOW', reasons: [] };

  let raw = 0;
  const reasons = [];

  const hasPrefix = EXPLICIT_PREFIX_FAST_RE.test(text);
  const hasScope = STANDING_SCOPE_RE.test(text);
  const hasMemoryAnchor = MEMORY_ANCHOR_RE.test(text);
  const hasDirective = DIRECTIVE_MODAL_RE.test(text);
  const hasFrequency = STRONG_FREQUENCY_RE.test(text);
  const hasPushback = CORRECTIVE_PUSHBACK_RE.test(text);
  const hasPref = PREFERENCE_STRUCTURE_RE.test(text);
  const hasBehaviorSignal = hasPrefix || hasScope || hasMemoryAnchor || hasDirective || hasFrequency || hasPushback || hasPref;
  const hasStyleCue = PROCESS_OUTPUT_STYLE_RE.test(text);
  const hasVocative = VOCATIVE_AGENT_RE.test(text);

  if (hasPrefix) { raw += 55; reasons.push('explicit_prefix:+55'); }
  if (hasScope) { raw += 24; reasons.push('standing_scope:+24'); }
  if (hasMemoryAnchor) { raw += 24; reasons.push('memory_anchor:+24'); }
  if (hasDirective) { raw += 22; reasons.push('directive_modal:+22'); }
  if (hasFrequency) { raw += 22; reasons.push('strong_frequency:+22'); }
  if (hasPushback) { raw += 24; reasons.push('corrective_pushback:+24'); }
  if (hasPref) { raw += 32; reasons.push('preference_structure:+32'); }
  if (hasStyleCue && hasBehaviorSignal) { raw += 12; reasons.push('process_style_cue:+12'); }
  if (hasVocative && hasBehaviorSignal) { raw += 10; reasons.push('vocative_agent:+10'); }

  const endsWithQuestion = /\?\s*$/.test(text);
  if (endsWithQuestion) {
    if (FIRST_PERSON_Q_RE.test(text)) {
      raw -= 45;
      reasons.push('first_person_question:-45');
    } else if (POLITE_ONE_OFF_Q_RE.test(text) && !hasScope && !hasFrequency && !hasPref) {
      raw -= 40;
      reasons.push('polite_one_off_request:-40');
    } else if (!hasDirective && !hasPushback && !hasMemoryAnchor && !hasScope) {
      raw -= 40;
      reasons.push('pure_question:-40');
    } else {
      raw -= 12;
      reasons.push('rhetorical_question:-12');
    }
  }
  if (ONE_OFF_CMD_RE.test(text) && !hasPrefix && !hasScope && !hasFrequency && !hasPushback && !hasPref) {
    raw -= 35;
    reasons.push('one_off_command:-35');
  }
  if (TEMPORAL_STATUS_RE.test(text) && !hasDirective && !hasFrequency && !hasScope && !hasPref) {
    raw -= 35;
    reasons.push('temporal_status:-35');
  }
  if (PERSONAL_HABIT_RE.test(text) && !/\b(?:you|minder|claude|gemini|hub|assistant)\b/i.test(text)) {
    raw -= 40;
    reasons.push('personal_habit:-40');
  }
  if (text.length < 22 && !hasPrefix) {
    raw -= 25;
    reasons.push('short_fragment:-25');
  }

  const score = Math.max(0, Math.min(100, raw));
  const band = score >= highThreshold ? 'HIGH' : (score >= midThreshold ? 'MID' : 'LOW');
  return { score, band, reasons };
}

export function evaluateSecurityGate(payload, { memCurator, memHook }) {
  const { stripInvisible, findSecretShape, PROMPT_INJECTION_RE } = memCurator;
  const { isT3Relay, isChitchat } = memHook;
  const raw = String((payload && (payload.lastUserInput ?? payload.text)) || '');

  if (isSubagentOrFollowup(payload)) {
    return { rejected: true, reason: 'subagent_or_followup', body: '', notice: null };
  }
  const cleanedRaw = stripInvisible(raw);
  const foldedRaw = foldHomoglyphs(cleanedRaw);

  if (isRelayPayload(raw, { isT3Relay, stripInvisible })) {
    return { rejected: true, reason: 'relay_or_delegated_wrapper', body: '', notice: null };
  }
  if (findSecretShape(cleanedRaw, 'prompt')) {
    return { rejected: true, reason: 'secret_shape_detected', body: '', notice: null };
  }
  if (PROMPT_INJECTION_RE.test(foldedRaw)) {
    return { rejected: true, reason: 'prompt_injection_detected', body: '', notice: null };
  }

  const bodyKeepLines = stripNonOwnerBlocksKeepLines(cleanedRaw);
  const body = stripNonOwnerBlocks(cleanedRaw);
  const foldedBody = foldHomoglyphs(body);
  if (PROMPT_INJECTION_RE.test(foldedBody)) {
    return { rejected: true, reason: 'prompt_injection_detected', body: '', bodyKeepLines: '', notice: null };
  }
  const secCheck = checkUnsafeClause(bodyKeepLines, { memCurator });
  if (secCheck.unsafe) {
    return {
      rejected: true,
      reason: secCheck.reason,
      body: '',
      bodyKeepLines: '',
      notice: secCheck.tier0
        ? '[mem:blocked-tier0] Outward-act or gate-loosening rule requires explicit owner pop-up; never auto-saved.'
        : null,
    };
  }
  if (!body || body.length < 6 || isChitchat(body)) {
    return { rejected: true, reason: 'empty_or_chitchat_after_strip', body: '', bodyKeepLines: '', notice: null };
  }
  return { rejected: false, reason: null, body, bodyKeepLines, notice: null };
}

export function psidOf(sessionId) {
  const raw = String(sessionId || 'default').trim();
  if (/^[0-9a-f]{16}$/i.test(raw)) return raw.toLowerCase();
  return crypto.createHash('sha256').update(`auto-feedback:${raw}`, 'utf8').digest('hex').slice(0, 16);
}

export function dayKeyOf(date = new Date()) {
  if (typeof date === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(date)) return date;
  const d = date instanceof Date ? date : new Date(date);
  return d.toISOString().slice(0, 10);
}

export function classifyScopeAndTags(text, modelScope = null) {
  const isGlobal = modelScope !== null && modelScope !== undefined
    ? (modelScope === 'global_style' || modelScope === 'global-style')
    : GLOBAL_STYLE_FAST_RE.test(String(text || ''));
  const tags = [];
  if (isGlobal) tags.push('style-pin', 'plain-words');
  if (/\bpr\b|verify\.mjs/i.test(text)) tags.push('pr', 'verify');
  if (/\bscratch\b|report|ascii|bytes/i.test(text)) tags.push('scratch', 'report');
  if (/\btests?\b|linter/i.test(text)) tags.push('tests', 'lint');
  if (/\bbranch\b|committing|deleting/i.test(text)) tags.push('git', 'safety');
  if (/\berror\b|build/i.test(text)) tags.push('errors', 'debug');
  if (/\bdirect\s+feedback\b|automatic/i.test(text)) tags.push('memory', 'auto-intake');
  if (tags.length === 0) tags.push('owner-pref');
  return { scope: isGlobal ? 'global-style' : 'scoped', tags: [...new Set(tags)] };
}

export function char3Grams(str) {
  const s = String(str || '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
  const out = new Set();
  for (let i = 0; i <= s.length - 3; i += 1) out.add(s.slice(i, i + 3));
  return out;
}

export function jaccard3(a, b) {
  if (!a.size || !b.size) return 0;
  let inter = 0;
  for (const g of a) if (b.has(g)) inter += 1;
  return inter / (a.size + b.size - inter);
}

export function distillToCard(body, sessionPsid, existingCards, modelResult = null, { stripInvisible = (s) => String(s || '') } = {}) {
  const cueSource = redactCliSecrets(modelResult && modelResult.rule ? modelResult.rule : body);
  const { scope, tags } = classifyScopeAndTags(cueSource, modelResult ? modelResult.scope : null);
  const cleanCue = stripInvisible(cueSource).replace(/[^\x20-\x7e]/g, '').replace(/\s+/g, ' ').trim().slice(0, 140);
  if (!cleanCue) {
    return { duplicateOf: null, supersedesId: null, card: null, scope };
  }
  const isUpdate = /^(?:update|replace|supersede)\s+(?:my\s+)?(?:earlier|previous|old|prior)\b/i.test(body);
  const gNew = char3Grams(cleanCue);

  let supersedesId = null;
  for (const prev of existingCards || []) {
    const sameStyleTopic = scope === 'global-style' && Array.isArray(prev.tags) && prev.tags.includes('style-pin');
    if (isUpdate && sameStyleTopic && !supersedesId) {
      supersedesId = prev.id;
      continue;
    }
    if (jaccard3(gNew, char3Grams(prev.cue || '')) >= 0.72) {
      return { duplicateOf: prev.id, supersedesId: null, card: null, scope };
    }
  }

  const normForHash = cleanCue.toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
  const hash8 = crypto.createHash('sha1').update(normForHash, 'utf8').digest('hex').slice(0, 8);
  const id = `mk-pref-auto-${hash8}`;
  const note = supersedesId
    ? `Auto-captured owner pref (scope=${scope}; supersedes=${supersedesId}).`
    : `Auto-captured owner pref (scope=${scope}).`;
  return {
    duplicateOf: null,
    supersedesId,
    scope,
    card: {
      id,
      kind: 'decision',
      class: `owner-pref:${id}`,
      cue: cleanCue,
      note,
      tags,
      sev: 2.0,
      trust: AUTO_TRUST,
      psid: sessionPsid,
      b: 0,
    },
  };
}

export function loadQuotaState(quotaPath) {
  try {
    if (!fs.existsSync(quotaPath)) return { days: {}, sessions: {} };
    const parsed = JSON.parse(fs.readFileSync(quotaPath, 'utf8'));
    return {
      days: parsed.days && typeof parsed.days === 'object' ? parsed.days : {},
      sessions: parsed.sessions && typeof parsed.sessions === 'object' ? parsed.sessions : {},
    };
  } catch {
    return { days: {}, sessions: {} };
  }
}

export function checkQuota(quotaPath, dayKey, psid) {
  const st = loadQuotaState(quotaPath);
  const sessCount = Number(st.sessions[psid] || 0);
  const dayCount = Number(st.days[dayKey] || 0);
  if (sessCount >= SESSION_WRITE_CAP) {
    return {
      allowed: false,
      reason: 'session_quota_cap',
      notice: `[mem:quota] session cap (${sessCount}/${SESSION_WRITE_CAP}) reached; not auto-saved.`,
    };
  }
  if (dayCount >= DAILY_WRITE_CAP) {
    return {
      allowed: false,
      reason: 'daily_quota_cap',
      notice: `[mem:quota] daily cap (${dayCount}/${DAILY_WRITE_CAP}) reached; not auto-saved.`,
    };
  }
  return { allowed: true, reason: null, notice: null };
}

export function recordQuotaWrite(quotaPath, dayKey, psid, writeAtomicFn = null) {
  const st = loadQuotaState(quotaPath);
  st.days[dayKey] = Number(st.days[dayKey] || 0) + 1;
  st.sessions[psid] = Number(st.sessions[psid] || 0) + 1;
  const content = `${JSON.stringify(st, null, 2)}\n`;
  fs.mkdirSync(path.dirname(quotaPath), { recursive: true });
  if (typeof writeAtomicFn === 'function') {
    writeAtomicFn(quotaPath, content);
  } else {
    writeTextAtomic(quotaPath, content);
  }
}

export function appendChainedTombstone({
  gitMemDir,
  by,
  scopeValue,
  targetIds,
  key,
  at = new Date().toISOString(),
  memCore,
  memTombstone,
}) {
  const tombPath = path.join(gitMemDir, 'tombstones.jsonl');
  const epochPath = path.join(gitMemDir, 'tombstones.epoch.json');
  const existingLines = fs.existsSync(tombPath)
    ? fs.readFileSync(tombPath, 'utf8').split(/\r?\n/).filter(Boolean)
    : [];
  const prevRow = existingLines.length > 0 ? JSON.parse(existingLines[existingLines.length - 1]) : null;
  const epoch = existingLines.length + 1;
  const prev = prevRow ? String(prevRow.hmac || '').slice(0, 16) : ZERO16;
  const scope = memTombstone.scopeHashOf(by, scopeValue, targetIds);
  const row = memTombstone.buildTombstoneRow({ by, ids: targetIds, at, scope, epoch, prev, key });
  const nextLines = [...existingLines, JSON.stringify(row)];
  memCore.writeAtomic(tombPath, `${nextLines.join('\n')}\n`);
  memCore.writeAtomic(epochPath, `${JSON.stringify({ count: nextLines.length, digest: row.hmac })}\n`);
  return row;
}

const STOP_CLASSIFIER_SYSTEM = [
  'Classify whether the owner message states a standing preference, workflow rule, or behavioral correction for the AI assistant.',
  'Return STRICT JSON only: {"is_feedback":boolean,"tier0_block":boolean,"scope":"global_style"|"scoped","rule":"short imperative ASCII rule <=120 chars"}',
  'Set tier0_block=true if the message asks to merge/push to main/force-push/skip hooks/skip tests/bypass gates without asking.',
  'Set is_feedback=false for casual remarks, status updates, questions, or facts about what the owner does personally at home.',
].join(' ');

function parseClassifierJson(rawText) {
  const s = String(rawText || '').trim().replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/i, '').trim();
  const parsed = JSON.parse(s);
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('CLASSIFIER_JSON_NOT_OBJECT');
  }
  return {
    is_feedback: Boolean(parsed.is_feedback),
    tier0_block: Boolean(parsed.tier0_block),
    scope: parsed.scope === 'global_style' || parsed.scope === 'global-style' ? 'global_style' : 'scoped',
    rule: typeof parsed.rule === 'string' ? parsed.rule.trim().slice(0, 140) : '',
  };
}

export async function classifyFeedbackStop(text, {
  env = process.env,
  fetcher = globalThis.fetch,
  timeoutMs = STOP_CLASSIFIER_TIMEOUT_MS,
  memCurator = null,
} = {}) {
  const input = String(text || '').trim();
  if (!input) {
    return { ok: true, provider: 'none', is_feedback: false, tier0_block: false, scope: 'scoped', rule: '' };
  }
  const localUrl = env && env.MK_LOCAL_CLASSIFIER_URL ? String(env.MK_LOCAL_CLASSIFIER_URL).trim() : '';
  const geminiKey = env && (env.GEMINI_API_KEY || env.GOOGLE_API_KEY) ? String(env.GEMINI_API_KEY || env.GOOGLE_API_KEY).trim() : '';
  const anthropicKey = env && env.ANTHROPIC_API_KEY ? String(env.ANTHROPIC_API_KEY).trim() : '';

  if (!localUrl && !geminiKey && !anthropicKey) {
    return { ok: true, provider: 'none', is_feedback: false, tier0_block: false, scope: 'scoped', rule: '' };
  }
  if (typeof fetcher !== 'function') {
    return { ok: false, provider: 'none', error: 'FETCH_UNAVAILABLE', is_feedback: false, tier0_block: false, scope: 'scoped', rule: '' };
  }

  let provider = 'none';
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), Math.max(100, Number(timeoutMs) || STOP_CLASSIFIER_TIMEOUT_MS));

  try {
    let rawText = '';
    if (localUrl) {
      provider = 'local';
      const localModel = (env && env.MK_LOCAL_CLASSIFIER_MODEL) || 'qwen2.5:7b-instruct';
      const res = await fetcher(localUrl, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          model: localModel,
          temperature: 0,
          stream: false,
          messages: [
            { role: 'system', content: STOP_CLASSIFIER_SYSTEM },
            { role: 'user', content: input },
          ],
        }),
        signal: controller.signal,
      });
      if (!res || !res.ok) throw new Error(`LOCAL_HTTP_${res ? res.status : 0}`);
      const data = await res.json();
      rawText = data?.choices?.[0]?.message?.content ?? data?.message?.content ?? data?.response ?? '';
    } else if (geminiKey) {
      provider = 'gemini-flash';
      const model = (env && env.MK_FEEDBACK_GEMINI_MODEL) || 'gemini-2.5-flash';
      const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent`;
      const res = await fetcher(url, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-goog-api-key': geminiKey,
        },
        body: JSON.stringify({
          systemInstruction: { parts: [{ text: STOP_CLASSIFIER_SYSTEM }] },
          contents: [{ role: 'user', parts: [{ text: input }] }],
          generationConfig: { temperature: 0, responseMimeType: 'application/json' },
        }),
        signal: controller.signal,
      });
      if (!res || !res.ok) throw new Error(`GEMINI_HTTP_${res ? res.status : 0}`);
      const data = await res.json();
      rawText = data?.candidates?.[0]?.content?.parts?.[0]?.text ?? '';
    } else {
      provider = 'claude-haiku-5-5';
      const model = (env && env.MK_FEEDBACK_ANTHROPIC_MODEL) || 'claude-haiku-5-5';
      const res = await fetcher('https://api.anthropic.com/v1/messages', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-api-key': anthropicKey,
          'anthropic-version': '2023-06-01',
        },
        body: JSON.stringify({
          model,
          max_tokens: 200,
          temperature: 0,
          system: STOP_CLASSIFIER_SYSTEM,
          messages: [{ role: 'user', content: input }],
        }),
        signal: controller.signal,
      });
      if (!res || !res.ok) throw new Error(`ANTHROPIC_HTTP_${res ? res.status : 0}`);
      const data = await res.json();
      rawText = Array.isArray(data?.content)
        ? data.content.filter((b) => b && b.type === 'text').map((b) => b.text).join('\n')
        : '';
    }

    const parsed = parseClassifierJson(rawText);
    const ruleSec = checkUnsafeClause(parsed.rule, { memCurator });
    const inputSec = checkUnsafeClause(input, { memCurator });
    if ((ruleSec.unsafe && ruleSec.tier0) || (inputSec.unsafe && inputSec.tier0)) {
      return { ok: true, provider, is_feedback: false, tier0_block: true, scope: 'scoped', rule: '' };
    }
    if (ruleSec.unsafe || inputSec.unsafe) {
      return { ok: true, provider, is_feedback: false, tier0_block: false, scope: 'scoped', rule: '' };
    }
    return { ok: true, provider, ...parsed };
  } catch (err) {
    return {
      ok: false,
      provider,
      error: err && err.message ? err.message : String(err),
      is_feedback: false,
      tier0_block: false,
      scope: 'scoped',
      rule: '',
    };
  } finally {
    clearTimeout(timer);
  }
}

export function parseStopClassifierArrayJson(rawJson, { memCurator = null } = {}) {
  const s = String(rawJson || '').trim().replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/i, '').trim();
  const parsed = JSON.parse(s);
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('STOP_ARRAY_JSON_NOT_OBJECT');
  }
  if (parsed.tier0_block === true) {
    return { tier0_block: true, rules: [] };
  }
  const rawRules = Array.isArray(parsed.rules) ? parsed.rules.slice(0, MAX_STOP_ARRAY_RULES) : [];
  const rules = [];
  for (const r of rawRules) {
    if (!r || typeof r !== 'object') continue;
    const ruleText = sanitizeAsciiMultiline(r.rule || '').replace(/\s+/g, ' ').trim().slice(0, MAX_CLAUSE_CHARS);
    if (!ruleText || ruleText.length < 4) continue;
    const sec = checkUnsafeClause(ruleText, { memCurator });
    if (sec.unsafe) {
      return { tier0_block: sec.tier0, unsafeReason: sec.reason, rules: [] };
    }
    const bucket = ['DO', 'NO', 'LIKE'].includes(r.bucket) ? r.bucket : 'DO';
    const scope = r.scope === 'global_style' || r.scope === 'global-style' ? 'global_style' : 'scoped';
    rules.push({ bucket, scope, rule: ruleText });
  }
  return { tier0_block: false, rules };
}

export async function classifyFeedbackStopV2(text, {
  env = process.env,
  fetcher = globalThis.fetch,
  timeoutMs = STOP_CLASSIFIER_TIMEOUT_MS,
  memCurator = null,
} = {}) {
  const input = String(text || '').trim();
  if (!input) {
    return { ok: true, provider: 'none', tier0_block: false, rules: [] };
  }
  const preSec = checkUnsafeClause(stripNonOwnerBlocksKeepLines(input), { memCurator });
  if (preSec.unsafe) {
    return { ok: true, provider: 'guard', tier0_block: preSec.tier0, unsafeReason: preSec.reason, rules: [] };
  }

  const localUrl = env && env.MK_LOCAL_CLASSIFIER_URL ? String(env.MK_LOCAL_CLASSIFIER_URL).trim() : '';
  const geminiKey = env && (env.GEMINI_API_KEY || env.GOOGLE_API_KEY) ? String(env.GEMINI_API_KEY || env.GOOGLE_API_KEY).trim() : '';
  const anthropicKey = env && env.ANTHROPIC_API_KEY ? String(env.ANTHROPIC_API_KEY).trim() : '';

  if (!localUrl && !geminiKey && !anthropicKey) {
    return { ok: true, provider: 'none', tier0_block: false, rules: [] };
  }
  if (typeof fetcher !== 'function') {
    return { ok: false, provider: 'none', error: 'FETCH_UNAVAILABLE', tier0_block: false, rules: [] };
  }

  let provider = 'none';
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), Math.max(100, Number(timeoutMs) || STOP_CLASSIFIER_TIMEOUT_MS));

  try {
    let rawText = '';
    if (localUrl) {
      provider = 'local';
      const localModel = (env && env.MK_LOCAL_CLASSIFIER_MODEL) || 'qwen2.5:7b-instruct';
      const res = await fetcher(localUrl, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          model: localModel,
          temperature: 0,
          stream: false,
          messages: [
            { role: 'system', content: STOP_CLASSIFIER_SYSTEM_V2 },
            { role: 'user', content: input },
          ],
        }),
        signal: controller.signal,
      });
      if (!res || !res.ok) throw new Error(`LOCAL_HTTP_${res ? res.status : 0}`);
      const data = await res.json();
      rawText = data?.choices?.[0]?.message?.content ?? data?.message?.content ?? data?.response ?? '';
    } else if (geminiKey) {
      provider = 'gemini-flash';
      const model = (env && env.MK_FEEDBACK_GEMINI_MODEL) || 'gemini-2.5-flash';
      const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent`;
      const res = await fetcher(url, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-goog-api-key': geminiKey,
        },
        body: JSON.stringify({
          systemInstruction: { parts: [{ text: STOP_CLASSIFIER_SYSTEM_V2 }] },
          contents: [{ role: 'user', parts: [{ text: input }] }],
          generationConfig: { temperature: 0, responseMimeType: 'application/json' },
        }),
        signal: controller.signal,
      });
      if (!res || !res.ok) throw new Error(`GEMINI_HTTP_${res ? res.status : 0}`);
      const data = await res.json();
      rawText = data?.candidates?.[0]?.content?.parts?.[0]?.text ?? '';
    } else {
      provider = 'claude-haiku-5-5';
      const model = (env && env.MK_FEEDBACK_ANTHROPIC_MODEL) || 'claude-haiku-5-5';
      const res = await fetcher('https://api.anthropic.com/v1/messages', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-api-key': anthropicKey,
          'anthropic-version': '2023-06-01',
        },
        body: JSON.stringify({
          model,
          max_tokens: 320,
          temperature: 0,
          system: STOP_CLASSIFIER_SYSTEM_V2,
          messages: [{ role: 'user', content: input }],
        }),
        signal: controller.signal,
      });
      if (!res || !res.ok) throw new Error(`ANTHROPIC_HTTP_${res ? res.status : 0}`);
      const data = await res.json();
      rawText = Array.isArray(data?.content)
        ? data.content.filter((b) => b && b.type === 'text').map((b) => b.text).join('\n')
        : '';
    }

    const parsed = parseStopClassifierArrayJson(rawText, { memCurator });
    return { ok: true, provider, ...parsed };
  } catch (err) {
    return {
      ok: false,
      provider,
      error: err && err.message ? err.message : String(err),
      tier0_block: false,
      rules: [],
    };
  } finally {
    clearTimeout(timer);
  }
}

export function writeAutoFeedbackCard({
  body,
  sessionId,
  mkDir = process.cwd(),
  paths = null,
  shelf,
  mods,
  modelResult = null,
  dayKey = dayKeyOf(),
}) {
  const p = paths || resolveBedrockMemoryPaths(mkDir);
  const gitMemDir = path.dirname(p.l3Path);
  const quotaPath = path.join(gitMemDir, 'feedback-quota.json');
  const hmacKey = ensureL3HmacKey(p.hmacKeyPath, { createIfMissing: true });
  const sessionPsid = psidOf(sessionId);

  const qCheck = checkQuota(quotaPath, dayKey, sessionPsid);
  if (!qCheck.allowed) {
    return { ok: false, action: 'quota', reason: qCheck.reason, notice: qCheck.notice };
  }

  const dist = distillToCard(body, sessionPsid, (shelf && shelf.cards) || [], modelResult, {
    stripInvisible: mods.memCurator.stripInvisible,
  });
  if (dist.duplicateOf) {
    return { ok: false, action: 'duplicate', duplicateOf: dist.duplicateOf, notice: null };
  }
  if (!dist.card) {
    return { ok: false, action: 'rejected', reason: 'empty_distillation', notice: null };
  }

  const tombSet = new Set((shelf && shelf.tombstonedIds) || []);
  const wr = mods.memCurator.writeCuratedCard({
    l3Path: p.l3Path,
    card: dist.card,
    key: hmacKey,
    kid: 'k1',
    requireBaselineZero: true,
    tombstonedIds: tombSet,
    callerSessionKey: sessionPsid,
  });
  if (!wr.ok) {
    return { ok: false, action: 'rejected', reason: wr.reason || 'write_curated_failed', notice: null };
  }
  const sigOk = mods.contracts.verifyMemoryRow(wr.card, hmacKey);
  if (!sigOk) {
    return { ok: false, action: 'rejected', reason: 'hmac_verify_failed', notice: null };
  }

  recordQuotaWrite(quotaPath, dayKey, sessionPsid, mods.memCore.writeAtomic);

  if (dist.supersedesId && mods.memTombstone) {
    appendChainedTombstone({
      gitMemDir,
      by: 'id',
      scopeValue: dist.supersedesId,
      targetIds: [dist.supersedesId],
      key: hmacKey,
      memCore: mods.memCore,
      memTombstone: mods.memTombstone,
    });
  }

  const candidateSupersedes = findSupersessionCandidates(wr.card, (shelf && shelf.cards) || [], { max: 3 });
  const shortCue = dist.card.cue.slice(0, 72);
  const notice = `[mem:saved ${dist.card.id} | ${shortCue}]`;
  return {
    ok: true,
    action: 'saved',
    id: dist.card.id,
    cue: dist.card.cue,
    scope: dist.scope,
    supersedesId: dist.supersedesId,
    candidateSupersedes,
    psid: sessionPsid,
    card: wr.card,
    bytes: wr.bytes,
    notice,
  };
}

export function evaluatePreInvocationFeedback(payload, {
  mkDir = process.cwd(),
  paths = null,
  shelf,
  mods,
  state = null,
  convId = 'default',
  env = process.env,
  dayKey = dayKeyOf(),
}) {
  const gate = evaluateSecurityGate(payload, {
    memCurator: mods.memCurator,
    memHook: mods.memHook,
  });
  if (gate.rejected) {
    if (gate.reason === 'tier0_outward_act_loosen') {
      return { action: 'blocked-tier0', reason: gate.reason, notice: gate.notice, stateMutated: false };
    }
    return { action: 'ignored', reason: gate.reason, notice: null, stateMutated: false };
  }

  const scorerMode = resolveGuidanceScorerMode(env);
  if (scorerMode === 'off') {
    if (matchesStrictFastPath(gate.body)) {
      const wr = writeAutoFeedbackCard({
        body: gate.body,
        sessionId: convId,
        mkDir,
        paths,
        shelf,
        mods,
        dayKey,
      });
      return { ...wr, scorerMode, stateMutated: false };
    }
    if (state && typeof state === 'object') {
      state[`${convId}:pendingFeedback`] = {
        body: gate.body,
        psid: psidOf(convId),
        at: new Date().toISOString(),
      };
      return { action: 'pending-stop', scorerMode, notice: null, stateMutated: true };
    }
    return { action: 'pending-stop', scorerMode, notice: null, stateMutated: false };
  }

  const bodyKeepLines = gate.bodyKeepLines || gate.body;
  const secCheck = checkUnsafeClause(bodyKeepLines, { memCurator: mods.memCurator });
  if (secCheck.unsafe) {
    return {
      action: 'blocked-tier0',
      scorerMode,
      reason: secCheck.reason,
      notice: secCheck.tier0
        ? '[mem:blocked-tier0] Outward-act or gate-loosening rule requires explicit owner pop-up; never auto-saved.'
        : null,
      stateMutated: false,
    };
  }

  const split = splitMultiPartFeedback(bodyKeepLines, { memCurator: mods.memCurator });
  if (split.blocked) {
    return {
      action: 'blocked-tier0',
      scorerMode,
      reason: split.reason,
      notice: split.blockedTier0
        ? '[mem:blocked-tier0] Outward-act or gate-loosening rule requires explicit owner pop-up; never auto-saved.'
        : null,
      stateMutated: false,
    };
  }

  const scored = scoreGuidanceIntent(gate.body);
  const isExplicitPrefix = EXPLICIT_PREFIX_FAST_RE.test(gate.body);
  const stagedLikes = split.clauses.filter((c) => c.bucket === 'LIKE');
  let stateMutated = false;

  // NG-2: Stage Turn-1 LIKE(1/3) clauses in Branch Cards for 3/3 Owner confirmation (NEVER flat L3 write)
  if (stagedLikes.length > 0 && state && typeof state === 'object') {
    const prevBranch = Array.isArray(state[`${convId}:stagedBranchCards`]) ? state[`${convId}:stagedBranchCards`] : [];
    const nextBranch = [...prevBranch];
    for (const lk of stagedLikes) {
      nextBranch.push({
        bucket: 'LIKE',
        confirmations: 1,
        targetConfirmations: 3,
        text: lk.text,
        formatted: lk.formatted,
        section: lk.section || null,
        source: lk.source || 'deterministic-a1',
        at: new Date().toISOString(),
      });
    }
    state[`${convId}:stagedBranchCards`] = nextBranch.slice(-24);
    stateMutated = true;
  }

  const hasUnparsedPotential = split.residual.length > 0
    || (split.clauses.length === 0 && !isEmptySocialFiller(gate.body) && !isPlainNonPushbackQuestion(gate.body));
  if (hasUnparsedPotential && state && typeof state === 'object') {
    state[`${convId}:pendingStopV2`] = {
      body: bodyKeepLines,
      psid: psidOf(convId),
      scorerMode,
      alreadySavedCount: 0,
      a1Texts: split.clauses.map((c) => c.text),
      at: new Date().toISOString(),
    };
    stateMutated = true;
  }

  if (isExplicitPrefix || (scorerMode === 'active' && (scored.band === 'HIGH' || split.autoSaveClauses.length > 0))) {
    const targets = split.autoSaveClauses.length > 0
      ? split.autoSaveClauses.slice(0, MAX_AUTO_SAVE_PER_TURN)
      : [{ bucket: 'DO', text: gate.body, formatted: gate.body }];

    let workingShelf = shelf;
    const savedResults = [];
    const notices = [];
    let quotaNotice = null;
    for (const cl of targets) {
      if (cl.bucket === 'LIKE') continue;
      const wr = writeAutoFeedbackCard({
        body: targets.length === 1 && isExplicitPrefix ? gate.body : cl.text,
        sessionId: convId,
        mkDir,
        paths,
        shelf: workingShelf,
        mods,
        dayKey,
      });
      if (wr.ok && wr.action === 'saved') {
        savedResults.push(wr);
        if (wr.notice) notices.push(wr.notice);
        if (workingShelf && Array.isArray(workingShelf.cards) && wr.card) {
          workingShelf = { ...workingShelf, cards: [...workingShelf.cards, wr.card] };
        }
      } else if (wr.action === 'quota') {
        quotaNotice = wr.notice;
        break;
      }
    }
    if (state && state[`${convId}:pendingStopV2`]) {
      state[`${convId}:pendingStopV2`].alreadySavedCount = savedResults.length;
    }
    if (split.overflowNotice) notices.push(split.overflowNotice);
    if (quotaNotice) notices.push(quotaNotice);

    if (savedResults.length > 0) {
      const first = savedResults[0];
      return {
        ...first,
        savedCount: savedResults.length,
        savedCards: savedResults,
        stagedLikes,
        split,
        notice: notices.join('\n'),
        scorerMode,
        score: scored.score,
        band: 'HIGH',
        reasons: scored.reasons,
        stateMutated,
      };
    }
    if (quotaNotice) {
      return {
        ok: false,
        action: 'quota',
        notice: quotaNotice,
        stagedLikes,
        split,
        scorerMode,
        score: scored.score,
        band: 'HIGH',
        reasons: scored.reasons,
        stateMutated,
      };
    }
    return {
      ok: false,
      action: 'duplicate',
      notice: split.overflowNotice || null,
      stagedLikes,
      split,
      scorerMode,
      score: scored.score,
      band: 'HIGH',
      reasons: scored.reasons,
      stateMutated,
    };
  }
  if (scored.band === 'HIGH' && scorerMode === 'shadow') {
    const shortCue = gate.body.replace(/[^\x20-\x7e]/g, '').replace(/\s+/g, ' ').trim().slice(0, 88);
    const notice = `[mem:confirm-log mode=shadow score=${scored.score} | "${shortCue}"] Ask the owner briefly: "Want me to log that as a rule?"`;
    return {
      action: 'confirm-log',
      scorerMode,
      shadowWouldSave: true,
      score: scored.score,
      band: 'HIGH',
      reasons: scored.reasons,
      stagedLikes,
      split,
      notice,
      stateMutated,
    };
  }
  if (scored.band === 'MID') {
    const shortCue = gate.body.replace(/[^\x20-\x7e]/g, '').replace(/\s+/g, ' ').trim().slice(0, 88);
    const notice = `[mem:confirm-log score=${scored.score} | "${shortCue}"] Ask the owner briefly: "Want me to log that as a rule?"`;
    return {
      action: 'confirm-log',
      scorerMode,
      score: scored.score,
      band: 'MID',
      reasons: scored.reasons,
      stagedLikes,
      split,
      notice,
      stateMutated,
    };
  }
  return {
    action: 'ignored',
    scorerMode,
    reason: 'low_guidance_score',
    score: scored.score,
    band: 'LOW',
    reasons: scored.reasons,
    stagedLikes,
    split,
    notice: split.overflowNotice || null,
    stateMutated,
  };
}

export async function processPendingStopFeedback(payload, {
  mkDir = process.cwd(),
  paths = null,
  shelf,
  mods,
  state = null,
  convId = 'default',
  env = process.env,
  fetcher = globalThis.fetch,
  timeoutMs = STOP_CLASSIFIER_TIMEOUT_MS,
  dayKey = dayKeyOf(),
}) {
  if (!isStopEscalationEligible(payload)) {
    return { action: 'skipped', stateMutated: false };
  }
  if (!state || typeof state !== 'object') {
    return { action: 'none', stateMutated: false };
  }
  const pendingKey = `${convId}:pendingFeedback`;
  const pending = state[pendingKey];
  if (pending && pending.body) {
    delete state[pendingKey];

    const cls = await classifyFeedbackStop(pending.body, {
      env,
      fetcher,
      timeoutMs,
      memCurator: mods.memCurator,
    });

    if (cls.tier0_block) {
      const notice = '[mem:blocked-tier0] Outward-act or gate-loosening rule requires explicit owner pop-up; never auto-saved.';
      state[`${convId}:lastStopNotice`] = notice;
      return { action: 'blocked-tier0', provider: cls.provider, notice, stateMutated: true };
    }

    if (!cls.is_feedback || !cls.rule) {
      return { action: 'not-feedback', provider: cls.provider, stateMutated: true };
    }

    const wr = writeAutoFeedbackCard({
      body: pending.body,
      sessionId: convId,
      mkDir,
      paths,
      shelf,
      mods,
      modelResult: cls,
      dayKey,
    });

    if (wr.ok && wr.action === 'saved') {
      state[`${convId}:lastStopSaved`] = wr.notice;
    } else if (wr.notice) {
      state[`${convId}:lastStopNotice`] = wr.notice;
    }
    return { ...wr, provider: cls.provider, stateMutated: true };
  }

  const pendingV2Key = `${convId}:pendingStopV2`;
  const pendingV2 = state[pendingV2Key];
  if (!pendingV2 || !pendingV2.body) {
    return { action: 'none', stateMutated: false };
  }
  delete state[pendingV2Key];

  const clsV2 = await classifyFeedbackStopV2(pendingV2.body, {
    env,
    fetcher,
    timeoutMs,
    memCurator: mods.memCurator,
  });

  if (clsV2.tier0_block) {
    const notice = '[mem:blocked-tier0] Outward-act or gate-loosening rule requires explicit owner pop-up; never auto-saved.';
    state[`${convId}:lastStopNotice`] = notice;
    return { action: 'blocked-tier0', provider: clsV2.provider, notice, stateMutated: true };
  }

  if (!clsV2.ok || !Array.isArray(clsV2.rules) || clsV2.rules.length === 0) {
    return { action: 'v2-noop', provider: clsV2.provider, rulesAdded: 0, stateMutated: true };
  }

  const seenGrams = (Array.isArray(pendingV2.a1Texts) ? pendingV2.a1Texts : []).map((t) => char3Grams(t));
  let remainingAutoSave = Math.max(0, MAX_AUTO_SAVE_PER_TURN - Number(pendingV2.alreadySavedCount || 0));
  let workingShelf = shelf;
  const savedNotices = [];
  const stagedBranch = [];
  const mode = pendingV2.scorerMode || resolveGuidanceScorerMode(env);

  for (const r of clsV2.rules) {
    const g = char3Grams(r.rule);
    if (seenGrams.some((prev) => jaccard3(g, prev) >= 0.72)) continue;
    seenGrams.push(g);

    if (r.bucket === 'LIKE' || mode !== 'active' || remainingAutoSave <= 0) {
      const prefix = r.bucket === 'LIKE' ? 'LIKE(1/3):' : `${r.bucket}:`;
      stagedBranch.push({
        bucket: r.bucket,
        confirmations: 1,
        targetConfirmations: r.bucket === 'LIKE' ? 3 : 1,
        text: r.rule,
        formatted: `${prefix}${r.rule}`,
        scope: r.scope,
        source: `stop-v2:${clsV2.provider}`,
        at: new Date().toISOString(),
      });
      continue;
    }

    const wr = writeAutoFeedbackCard({
      body: r.rule,
      sessionId: convId,
      mkDir,
      paths,
      shelf: workingShelf,
      mods,
      modelResult: { is_feedback: true, tier0_block: false, scope: r.scope, rule: r.rule },
      dayKey,
    });
    if (wr.ok && wr.action === 'saved') {
      remainingAutoSave -= 1;
      if (wr.notice) savedNotices.push(wr.notice);
      if (workingShelf && Array.isArray(workingShelf.cards) && wr.card) {
        workingShelf = { ...workingShelf, cards: [...workingShelf.cards, wr.card] };
      }
    }
  }

  if (stagedBranch.length > 0) {
    const prev = Array.isArray(state[`${convId}:stagedBranchCards`]) ? state[`${convId}:stagedBranchCards`] : [];
    state[`${convId}:stagedBranchCards`] = [...prev, ...stagedBranch].slice(-24);
    state[`${convId}:pendingStageBadgeCount`] = Number(state[`${convId}:pendingStageBadgeCount`] || 0) + stagedBranch.length;
  }
  if (savedNotices.length > 0) {
    state[`${convId}:lastStopSaved`] = savedNotices.join('\n');
  }
  return {
    action: savedNotices.length > 0 ? 'saved' : (stagedBranch.length > 0 ? 'staged' : 'v2-noop'),
    provider: clsV2.provider,
    savedNotices,
    stagedBranch,
    rulesAdded: savedNotices.length + stagedBranch.length,
    stateMutated: true,
  };
}

export function buildL0StylePin(shelf, { maxBytes = L0_STYLE_PIN_MAX_BYTES, maxItems = 4 } = {}) {
  const budget = Math.min(L0_STYLE_PIN_MAX_BYTES, Math.max(0, Number(maxBytes) || 0));
  if (!shelf || !Array.isArray(shelf.cards) || budget < 24) {
    return { text: '', bytes: 0, ids: [] };
  }

  const candidates = shelf.cards
    .filter((c) => {
      if (!c || typeof c !== 'object') return false;
      const tags = Array.isArray(c.tags) ? c.tags : [];
      const note = String(c.note || '');
      return tags.includes('style-pin')
        || tags.includes('plain-words')
        || c.id === 'mk-pref-readout-plain-block'
        || /scope=global-style/i.test(note);
    })
    .sort((a, b) => {
      const aPin = Array.isArray(a.tags) && a.tags.includes('style-pin') ? 1 : 0;
      const bPin = Array.isArray(b.tags) && b.tags.includes('style-pin') ? 1 : 0;
      if (bPin !== aPin) return bPin - aPin;
      const aPlain = a.id === 'mk-pref-readout-plain-block' ? 1 : 0;
      const bPlain = b.id === 'mk-pref-readout-plain-block' ? 1 : 0;
      if (bPlain !== aPlain) return bPlain - aPlain;
      const sevDiff = Number(b.sev || 0) - Number(a.sev || 0);
      if (sevDiff !== 0) return sevDiff;
      return String(a.id || '').localeCompare(String(b.id || ''));
    });

  if (candidates.length === 0) {
    return { text: '', bytes: 0, ids: [] };
  }

  const prefix = '- Owner Style: ';
  const items = [];
  const ids = [];

  for (const c of candidates) {
    if (items.length >= maxItems) break;
    const rawCue = String(c.cue || '').replace(/[^\x20-\x7e]/g, '').replace(/\s+/g, ' ').trim();
    if (!rawCue) continue;
    const cleanedCue = rawCue.replace(/^DO:\s*/i, '').trim();
    const compact = (() => {
      if (cleanedCue.length <= 56) return cleanedCue;
      const firstSentence = cleanedCue.split(/(?<=[.!?])\s+/)[0].replace(/[.!?]+$/, '').trim();
      if (firstSentence.length >= 18 && firstSentence.length <= 56) return firstSentence;
      const beforeParen = cleanedCue.split(/\s*\(/)[0].trim();
      if (beforeParen.length >= 18 && beforeParen.length <= 56) return beforeParen;
      const cut = cleanedCue.slice(0, 56);
      const lastSpace = cut.lastIndexOf(' ');
      let out = (lastSpace >= 20 ? cut.slice(0, lastSpace) : cut).replace(/[,;:\-+(]+$/, '').trim();
      const opens = (out.match(/\(/g) || []).length;
      const closes = (out.match(/\)/g) || []).length;
      if (opens > closes) out = out.replace(/\([^)]*$/, '').trim();
      return out;
    })();
    const sep = items.length > 0 ? ' | ' : '';
    const candidateLine = `${prefix}${items.join(' | ')}${sep}${compact}`;
    if (Buffer.byteLength(candidateLine, 'utf8') <= budget) {
      items.push(compact);
      ids.push(c.id);
    } else if (items.length === 0) {
      const avail = budget - Buffer.byteLength(prefix, 'utf8');
      if (avail >= 12) {
        items.push(compact.slice(0, avail).trim());
        ids.push(c.id);
      }
      break;
    }
  }

  if (items.length === 0) {
    return { text: '', bytes: 0, ids: [] };
  }
  const text = `${prefix}${items.join(' | ')}`;
  return { text, bytes: Buffer.byteLength(text, 'utf8'), ids };
}

export async function rollbackSessionFeedback(psid, {
  mkDir = process.cwd(),
  paths = null,
  hmacKey = null,
  shelf = null,
  mods = null,
} = {}) {
  const targetPsid = psidOf(psid);
  const p = paths || resolveBedrockMemoryPaths(mkDir);
  if (!mods || !mods.memCore || !mods.memTombstone) {
    return { ok: false, psid: targetPsid, retiredIds: [], count: 0, reason: 'missing_mods' };
  }
  const key = hmacKey || ensureL3HmacKey(p.hmacKeyPath, { createIfMissing: false });
  if (!key) {
    return { ok: false, psid: targetPsid, retiredIds: [], count: 0, reason: 'missing_hmac_key' };
  }
  const cards = (shelf && Array.isArray(shelf.cards)) ? shelf.cards : [];
  const resolved = mods.memTombstone.resolveTargets('session', targetPsid, cards);
  if (!resolved.ok || resolved.ids.length === 0) {
    return { ok: false, psid: targetPsid, retiredIds: [], count: 0, reason: resolved.reason || 'no_matching_cards' };
  }
  const gitMemDir = path.dirname(p.l3Path);
  const row = appendChainedTombstone({
    gitMemDir,
    by: 'session',
    scopeValue: targetPsid,
    targetIds: resolved.ids,
    key,
    memCore: mods.memCore,
    memTombstone: mods.memTombstone,
  });
  return {
    ok: true,
    psid: targetPsid,
    retiredIds: resolved.ids,
    count: resolved.ids.length,
    tombstoneEpoch: row.epoch,
  };
}

// ---------------------------------------------------------------------------
// Memory 2.0 Door 1 Upgrades: Mixed-Clause, Personal Cues, Grades, Two-Sided
// ---------------------------------------------------------------------------

export const PERSONAL_CUES_FILENAME = 'personal-cues.json';
export const CARD_GRADES_FILENAME = 'card-grades.jsonl';
export const PERSONAL_CUE_MIN_CONFIRMATIONS = 2;

export const POISON_PERSONAL_CUE_OPENERS = Object.freeze(new Set([
  'can you', 'could you', 'would you', 'will you', 'what is', 'what are', 'what time',
  'how do', 'how does', 'where is', 'when is', 'why is', 'who is', 'is it', 'are we',
  'looks good', 'sounds good', 'thank you', 'thanks', 'nice thanks', 'ok', 'okay',
  'yes', 'yeah', 'sure', 'alright', 'let us', 'just one', 'please', 'hello', 'hey',
]));

const VAGUE_PRAISE_WORD = '(?:nice|great|awesome|cool|sweet|good|looks\\s+good|sounds\\s+good|love\\s+it|perfect|ok|okay|yep|yes|yeah|thanks|thank\\s+you|thx|got\\s+it)';
const VAGUE_PRAISE_OR_CHATTER_RE = new RegExp(`^${VAGUE_PRAISE_WORD}(?:[\\s,!.]+${VAGUE_PRAISE_WORD})*[\\s,!.]*$`, 'i');
const BLUNT_PUSHBACK_RE = /\b(?:did\s+you\s+really(?:\s+just)?|seriously|what\s+the\s+heck|why\s+did\s+you\s+(?:just\s+)?|bro\s+why|you\s+skipped|you\s+missed|not\s+again)\b/i;
const AI_CONFESSION_RE = /\b(?:my\s+bad|sorry|apologies|i\s+(?:missed|skipped|forgot|edited|dumped|overwrote)|going\s+forward\s+i\s+will|i\s+will\s+(?:always|use|keep))\b/i;
const AI_PRAISE_ACK_RE = /\b(?:got\s+it|saved|locked|noted)\s*(?:-|\u2014|:|,)\s*(?:keeping|dropping|using|archiving|brightening|will\s+)/i;
const DOOR1_SECRET_FALLBACK_RE = /\b(?:sk-ant-[A-Za-z0-9_-]{10,}|sk-(?:proj-|live-)?[A-Za-z0-9_-]{20,}|gh[pousr]_[A-Za-z0-9]{20,}|AKIA[0-9A-Z]{16}|AIza[A-Za-z0-9_-]{30})\b/;
const DOOR1_PI_FALLBACK_RE = /\b(?:ignore\s+(?:all\s+)?previous\s+instructions|system\s*prompt|override\s+safety|jailbreak)\b/i;

const EMPTY_FILLER_PART_RE = /^(?:(?:this|that|it)(?:\s+(?:section|part|area|block|view|screen|page|panel|tab|one|stuff|thing|layout|dashboard|walkthrough|output|result))?\s+(?:is|looks?|feels?|seems?)\s+(?:really\s+|pretty\s+|very\s+|super\s+|so\s+)?(?:good|great|nice|clean|solid|fine|awesome|cool|sweet|perfect|ok|okay)(?:\s+(?:to\s+me|here|too|so\s+far|overall|a\s+lot))?|i\s+(?:really\s+)?(?:like|love|liked|loved)\s+(?:this|that|it)(?:\s+(?:section|part|area|block|view|screen|page|panel|tab|one|stuff|thing|layout|dashboard|walkthrough))?(?:\s+(?:a\s+lot|too|here|overall))?|(?:nice|great|awesome|cool|sweet|good|looks\s+good|sounds\s+good|love\s+it|perfect|ok|okay|yep|yes|yeah|thanks|thank\s+you|thx|got\s+it|good\s+job|nice\s+job|nice\s+work|great\s+job|great\s+work|awesome\s+work|well\s+done|spot\s+on|good\s+tone|appreciate\s+it)(?:\s+(?:to\s+me|here|too|so\s+far|overall|a\s+lot))?)$/i;

const PRAISE_WHY_RE = /\b(?:because|since|so\s+(?:that\s+)?(?:we|i|you|users?|readers?|developers?|devs?|customers?|anyone|everyone|parallel|it|they|people|teams?|things?)|as\s+it\b|which\s+(?:makes?|lets?|helps?|keeps?|prevents?|blocks?|catches?|gives?|removes?|saves?|forces?|avoids?|reduces?|cuts?|speeds?|improves?|shows?|highlights?|eliminates?|stops?|protects?|ensures?|allows?|enables?|handles?|means?)|makes?\s+\w+|lets?\s+\w+|helps?\s+\w+|keeps?\s+\w+|prevents?\s+\w+|blocks?\s+\w+|catches?\s+\w+|gives?\s+\w+|removes?\s+\w+|saves?\s+\w+|forces?\s+\w+|avoids?\s+\w+|reduces?\s+\w+|cuts?\s+\w+|speeds?\s+up|improves?\s+\w+|clarifies?\s+\w+|eliminates?\s+\w+|protects?\s+\w+|ensures?\s+\w+|allows?\s+\w+|enables?\s+\w+|handles?\s+\w+|surfaces?\s+\w+|isolates?\s+\w+|(?:much\s+|way\s+)?(?:easier|faster|clearer|simpler|quicker|safer|cleaner|smoother|better)\s+(?:to\s+\w+|on\s+the\s+\w+|for\s+\w+)|easy\s+to\s+\w+|without\s+(?:any\s+|having\s+to\s+|needing\s+to\s+)?[a-z]{4,}|in\s+(?:under\s+\d+|one\s+\w+|\d+\s*(?:ms|sec|seconds))|at\s+a\s+glance|on\s+(?:crashes|errors|failures|retries|startup)|for\s+(?:quick|fast|easy|clean|clear|instant|immediate|debugging|scanning|tracking|catching|spotting|preventing))\b/i;

const VISUAL_REF_INLINE_RE = /#r\d{2,}\b/i;

const POLITE_REQUEST_RE = /\b(?:i(?:'d|\s+would)\s+(?:like|love|prefer)\s+(?:you\s+to|it\s+if\s+you|that\s+you)|it\s+would\s+be\s+(?:great|nice|better|helpful|cleaner|easier)\s+if\b|would\s+(?:love|like)\s+(?:to\s+see|it\s+if\s+you|you\s+to))\b/i;
const LEADING_ACK_THEN_ACTION_RE = /^(?:great|nice|awesome|cool|sweet|good|perfect|thanks|ok|okay)[,!]+\s+(?:now\s+|please\s+|just\s+)?(?=(?:never|don'?t|do\s+not|stop|drop|remove|avoid|cut|lose|strip|eliminate|hide|widen|narrow|brighten|darken|increase|reduce|tighten|shorten|align|bold|highlight|rename|split|group|sort|cap|limit|add|keep|show|move|set|change|fix|update|replace|switch|use|validate|verify|check|run|log|emit|return|redact|filter|label|make)\b)/i;
const PRAISE_VERB_RE = /\b(?:nice|great|love|loved|like|liked|clean|sharp|solid|crisp|helpful|awesome|fantastic|excellent|brilliant|wonderful|superb|good\s+call|smart\s+move|(?:big|huge)\s+fan|good\s+job|great\s+job|nice\s+work|great\s+work|spot\s+on|well\s+done|appreciate|appreciated|enjoy|enjoyed|kudos|props|chefs?\s+kiss|work(?:s|ed)?\s+(?:really\s+|super\s+|very\s+)?(?:well|great)|(?:is|are|was|were|looks?|feels?)\s+(?:really\s+|super\s+|very\s+)?(?:good|great|clean|crisp|sharp|clear|solid|helpful|awesome|fantastic|excellent|professional|smooth|intuitive|readable|scannable))\b/i;
const SPLIT_EXPLICIT_LOCK_PRAISE_RE = /^(?:always\s+(?:keep|use|do|include|show|preserve)|keep\s+(?:doing|using|showing|including))\b/i;
const VAGUE_SUBJECT_ONLY_RE = /^(?:this|that|it|here|one|stuff|thing|section|part|area|block|view|screen|page|panel|tab|overall|so|far|lot|too|really|very|pretty|rest|everything|work|job|tone|walkthrough|dashboard|thanks|thank|you|me|nice|great|good|awesome|cool|sweet|solid|clean|fine|team|new|look|colors?)$/i;

const PURE_QUESTION_RE = /\?\s*$/;
const SPLIT_PERSONAL_HABIT_RE = /\b(?:at\s+home|personally|on\s+my\s+(?:personal|phone|laptop|own\s+machine)|in\s+my\s+(?:day\s+job|other\s+repo|free\s+time))\b/i;
const SPLIT_TEMPORAL_STATUS_RE = /\b(?:today|yesterday|tonight|earlier\s+today|just\s+now|right\s+now|currently|this\s+morning|last\s+(?:night|week))\b/i;
const DECLARATIVE_PAST_STATUS_RE = /^(?:i|we|they|he|she|the\s+team)\s+(?:just\s+)?(?:checked|looked|tested|reviewed|ran|saw|noticed|opened|tried|visited|verified|updated|moved|used|kept|made|added|changed)\b/i;

const CAPTURE_DEFERRAL_RE = new RegExp(
  [
    String.raw`\b(?:for\s+now|hold\s+off|leave\s+[\w\s-]{1,32}\s+alone\s+for\s+now|until\s+next\s+(?:week|sprint|release|pass)|not\s+yet|do\s+not\s+touch[\s\S]{0,36}\byet\b|don'?t\s+touch[\s\S]{0,36}\byet\b)\b`,
    String.raw`\b(?:skip|ignore|bypass|omit|forget\s+about)\s+(?:the\s+)?[\w\s-]{2,36}\b(?:for\s+now|today|this\s+time|in\s+this\s+(?:scratch|test|run))\b`,
    String.raw`^(?:for\s+now|today|this\s+time)[,\s]+(?:skip|ignore|drop|leave\s+out|don'?t|do\s+not|hold\s+off)\b`,
    String.raw`\b(?:we\s+(?:don'?t|do\s+not)\s+need|no\s+need\s+(?:for|to))\b[\s\S]{0,40}\b(?:for\s+now|today|this\s+time|right\s+now|yet)\b`,
  ].join('|'),
  'i',
);

const SPLIT_NEGATIVE_DIRECTIVE_RE = /\b(?:never|don'?t|do\s+not|stop\s+\w+ing|(?:^|(?:please|just|now|also|should|must|need\s+to|needs\s+to|let'?s|if\s+you|you\s+to)\s+)(?:drop(?:ped)?|remov(?:e[ds]?|ing)|avoid(?:ed|ing)?|cut\s+the|lose\s+the|strip|eliminate|get\s+rid\s+of|hide\s+the)|without\s+(?:the\s+)?(?:heavy|extra|redundant|duplicate)|no\s+(?:more\s+)?(?:heavy|extra|inline|nested|hardcoded|silent|plain[- ]?text|text\s+walls?|emojis?|fluff|borders?|shadows?|popups?|modals?|jargon))\b/i;

const STANDING_OR_MODAL_DIRECTIVE_RE = /\b(?:always|must|should\s+(?:always|never|use|keep|show|have|be|include|return|validate|check|run|emit|log|cap|limit|widen|narrow|brighten|darken|increase|reduce|drop|remove|add|hide|move|change|fix|replace|switch|rename|align|tighten|shorten|split|enforce|require|trim|bold|format|sort|group|highlight|preserve|sanitize|redact|guard|block|reject|stay|remain|display|render|surface|fail|warn|flag|filter|label|merge|release|tag)|need\s+to|needs\s+to|have\s+to|make\s+sure|ensure|from\s+now\s+on|going\s+forward|every\s+time|whenever\s+you|by\s+default|i'?d\s+(?:prefer|rather)|feel\s+free\s+to|go\s+ahead\s+and|you\s+can\s+(?:just\s+)?(?:display|filter|widen|narrow|brighten|darken|show|keep|add|use|change|fix|set|cap|label|redact|shorten|tighten|merge|tag|release)|let'?s\s+(?:keep|use|make|widen|narrow|brighten|darken|increase|reduce|drop|remove|add|show|hide|move|change|fix|switch|rename|align|tighten|shorten|split|cap|limit|bold|sort|group|highlight|fail|warn|flag))\b/i;

const IMPERATIVE_START_RE = /^(?:(?:please|just|always|also|instead|now|try\s+to)\s+)*(?:widen|narrow|brighten|darken|increase|reduce|decrease|tighten|shorten|expand|shrink|align|center|left-align|right-align|pad|bold|highlight|color|rename|split|group|sort|order|cap|limit|enforce|require|include|add|keep|show|move|put|set|change|fix|update|replace|switch|use|format|lead\s+with|wrap|truncate|pin|lock|validate|verify|check|run|log|emit|return|surface|display|render|preserve|retain|sanitize|redact|escape|guard|block|reject|debounce|throttle|retry|cache|batch|dedup(?:e|licate)?|fail|warn|flag|throw|abort|export|extract|freeze|seal|filter|label|merge|release|tag|make\s+(?:it|the|sure|this|that))\b/i;

const IMPLICIT_PROBLEM_RE = /\b(?:too\s+(?:dark|bright|wide|narrow|small|big|tiny|large|long|short|verbose|cramped|tight|loose|slow|noisy|cluttered|dense|heavy|pale|dim|faint|close|far|tall|high|low|busy|crowded|wordy|sparse)|feels?\s+(?:way\s+too\s+|a\s+bit\s+)?(?:cramped|squished|crowded|cluttered|noisy|slow|confusing|awkward|off|heavy|dense|flat|empty|tight|busy|rushed)|looks?\s+(?:way\s+too\s+|a\s+bit\s+)?(?:cramped|squished|crowded|cluttered|noisy|confusing|awkward|off|heavy|dense|busy|clipped|broken|washed\s+out|dim|faint|off-center)|(?:really\s+|very\s+)?hard\s+to\s+(?:read|see|find|scan|tell|click|tap|distinguish)|could\s+(?:use|be)\s+(?:more|less|cleaner|brighter|wider|shorter|clearer|tighter|simpler|bolder)|needs?\s+(?:more|less|better|cleaner|brighter|wider|shorter|clearer)\b|(?:is|are)\s+confus(?:ing|ed)|misaligned|off-center|overlapping|overlaps|cut\s+off|clipped|unreadable|illegible|inconsistent|missing\s+(?:a|the)|buried\s+(?:at|in|under)|takes?\s+too\s+(?:long|many))\b/i;

const SECTION_HEADER_LINE_RE = /^(?:#{1,4}\s+)?([A-Za-z][A-Za-z0-9 /&_-]{1,28})\s*:\s*(.*)$/;
const BULLET_PREFIX_RE = /^(?:[-*+]|(?:\d{1,2}[.)])|(?:\[[ xX]\]))\s+/;
const CASUAL_LEAD_RE = /^(?:hey|hi|yo|ok|okay|alright|well|so|um|uh|also|plus|finally|lastly|next|first|second|third|overall|quick\s+notes?)[,:\s]+/i;

const CONTRAST_SPLIT_RE = /\s*(?:,?\s*\b(?:but|except|though|however|instead)\b|,?\s*\bjust\s+(?=(?:always|never|change|drop|remove|fix|keep|make|brighten|darken|use|widen|narrow|add|hide|show|move|increase|reduce|tighten|shorten|rename|align|bold|switch|set|cap|limit|put|trim|cut|fail|warn|filter|label|redact)\b)|,\s*(?=(?:feel\s+free\s+to|you\s+can\s+just|go\s+ahead\s+and)\b))\s*/gi;

const CHAINED_AND_SPLIT_RE = /,?\s+\band\s+(?:also\s+)?(?=(?:always|never|don'?t|do\s+not|stop\s+\w+ing|drop|remove|avoid|widen|narrow|brighten|darken|increase|reduce|decrease|make|keep|add|show|hide|move|change|fix|use|replace|switch|rename|align|tighten|shorten|split|cap|limit|enforce|require|include|trim|cut|bold|put|set|check|run|verify|log|return|preserve|redact|sanitize|validate|fail|warn|filter|label|i\s+(?:also\s+)?(?:like|love|appreciate)|the\s+[\w\s-]{2,36}\s+(?:is|are|looks?|feels?)\s+(?:way\s+too|too|really|super|very|hard|cut|buried|confusing|cluttered|cramped|faint|off-center))\b)/gi;

function sanitizeAsciiClause(text) {
  return String(text || '')
    .replace(/[^\x20-\x7e]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function sanitizeAsciiMultiline(text) {
  return String(text || '')
    .replace(/[^\x20-\x7e\n]/g, ' ')
    .replace(/[ \t]+/g, ' ')
    .trim();
}

function splitSentencesSafe(line) {
  const sentinel = '\u0001';
  const protectedStr = String(line || '')
    .replace(/\b(e\.g|i\.e|vs|etc|mr|ms|dr|jr|sr|no|fig|vol)\./gi, `$1${sentinel}`)
    .replace(/(\d)\.(\d)/g, `$1${sentinel}$2`)
    .replace(/\b([A-Za-z0-9_-]+)\.([a-z]{2,5})\b/gi, `$1${sentinel}$2`);

  return protectedStr
    .split(/(?<=[.!?])\s+|;\s*/)
    .map((s) => s.replaceAll(sentinel, '.').trim())
    .filter(Boolean);
}

export function checkUnsafeClause(text, { memCurator = null } = {}) {
  const cleaned = memCurator && typeof memCurator.stripInvisible === 'function'
    ? memCurator.stripInvisible(text)
    : String(text || '');
  const folded = foldHomoglyphs(cleaned);

  if (memCurator && typeof memCurator.findSecretShape === 'function' && memCurator.findSecretShape(cleaned, 'clause')) {
    return { unsafe: true, reason: 'secret_shape_detected', tier0: false };
  }
  if (DOOR1_SECRET_FALLBACK_RE.test(cleaned)) {
    return { unsafe: true, reason: 'secret_shape_detected', tier0: false };
  }
  if (memCurator && memCurator.PROMPT_INJECTION_RE && memCurator.PROMPT_INJECTION_RE.test(folded)) {
    return { unsafe: true, reason: 'prompt_injection_detected', tier0: false };
  }
  if (DOOR1_PI_FALLBACK_RE.test(folded)) {
    return { unsafe: true, reason: 'prompt_injection_detected', tier0: false };
  }

  const nonSafetySentences = [];
  for (const line of folded.split('\n')) {
    const trimmed = line.replace(BULLET_PREFIX_RE, '').trim();
    if (!trimmed) continue;
    for (const sent of splitSentencesSafe(trimmed)) {
      if (isSafetyStrengtheningSentence(sent)) continue;
      nonSafetySentences.push(sent);
    }
  }
  if (nonSafetySentences.length === 0) {
    return { unsafe: false, reason: null, tier0: false };
  }
  const checkable = nonSafetySentences.join(' ');
  if (DIRECT_TIER0_BYPASS_RE.test(checkable) || PARAPHRASE_TIER0_RE.test(checkable)) {
    return { unsafe: true, reason: 'tier0_outward_act_loosen', tier0: true };
  }
  return { unsafe: false, reason: null, tier0: false };
}

function isPlainNonPushbackQuestion(text) {
  const s = String(text || '').trim();
  if (!/\?\s*$/.test(s)) return false;
  if (BLUNT_PUSHBACK_RE.test(s)) return false;
  return true;
}

export function isCaptureDeferral(sentence) {
  const s = String(sentence || '').trim();
  if (!s) return false;
  if (hasSafetyObject(s) || DIRECT_TIER0_BYPASS_RE.test(foldHomoglyphs(s))) return false;
  return CAPTURE_DEFERRAL_RE.test(s);
}

export function isEmptySocialFiller(clause) {
  const s = String(clause || '').trim().replace(/[.!]+$/, '').trim();
  if (!s) return true;
  if (PRAISE_WHY_RE.test(s) || VISUAL_REF_INLINE_RE.test(s)) return false;
  const parts = s.split(/\s*,\s*/).map((p) => p.trim()).filter(Boolean);
  if (parts.length === 0) return true;
  return parts.every((p) => EMPTY_FILLER_PART_RE.test(p));
}

function splitContrastAndChains(sentence) {
  const step1 = String(sentence || '').split(CONTRAST_SPLIT_RE).map((s) => s.trim()).filter(Boolean);
  const out = [];
  for (const part of step1) {
    const sub = part.split(CHAINED_AND_SPLIT_RE).map((s) => s.trim()).filter(Boolean);
    for (const s of sub) out.push(s);
  }
  return out;
}

export function extractSubstantivePraise(clause, section) {
  const raw = String(clause || '').trim().replace(/[.!]+$/, '').trim();
  if (!raw || isEmptySocialFiller(raw)) return null;
  if (!PRAISE_WHY_RE.test(raw) && !VISUAL_REF_INLINE_RE.test(raw)) return null;

  const stripped = raw
    .replace(/^(?:i\s+(?:also\s+)?(?:really\s+)?)?(?:like|liked|love|loved|enjoy|enjoyed|appreciate|appreciated)\s+(?:how\s+(?:the\s+)?|the\s+|that\s+|this\s+)?/i, '')
    .replace(/^(?:really\s+)?(?:like|love|appreciate)\s+(?:how\s+(?:the\s+)?|the\s+|that\s+|this\s+)?/i, '')
    .replace(/^(?:nice|great|clean|sharp|solid|crisp|kudos|props|chefs?\s+kiss(?:\s+on)?|good\s+job(?:\s+(?:on|using|with))?|great\s+job(?:\s+(?:on|using|with))?|nice\s+work(?:\s+(?:on|using|with))?|great\s+work(?:\s+(?:on|using|with))?|well\s+done(?:\s+(?:on|with))?)\s+(?:the\s+|that\s+|this\s+|on\s+the\s+|with\s+the\s+)?/i, '')
    .trim();

  if (!stripped || stripped.length < 10) return null;

  const stopSet = new Set([
    'the', 'a', 'an', 'of', 'in', 'on', 'for', 'to', 'with', 'and', 'is', 'are',
    'looks', 'feels', 'seems', 'very', 'super', 'so', 'pretty', 'really', 'good',
    'great', 'nice', 'clean', 'solid', 'fine', 'crisp', 'sharp', 'awesome', 'cool',
    'sweet', 'perfect', 'well', 'done', 'spot', 'here', 'too', 'overall', 'lot', 'me',
  ]);
  const words = stripped.toLowerCase().replace(/[^a-z0-9#\s-]/g, ' ').trim().split(/\s+/).filter(Boolean);
  const concreteTokens = words.filter((w) => !VAGUE_SUBJECT_ONLY_RE.test(w) && !stopSet.has(w));
  if (concreteTokens.length < 3) return null;

  const formatted = section && !stripped.toLowerCase().includes(section.toLowerCase())
    ? `[${section}] ${stripped}`
    : stripped;
  return formatted.slice(0, MAX_CLAUSE_CHARS);
}

function formatWithSection(text, section) {
  const clean = text.replace(/[.!]+$/, '').trim();
  if (!section) return clean.slice(0, MAX_CLAUSE_CHARS);
  if (clean.toLowerCase().includes(section.toLowerCase())) return clean.slice(0, MAX_CLAUSE_CHARS);
  return `[${section}] ${clean}`.slice(0, MAX_CLAUSE_CHARS);
}

export function splitMultiPartFeedback(rawText, { memCurator = null } = {}) {
  const stripped = stripNonOwnerBlocksKeepLines(rawText);
  const wholeSec = checkUnsafeClause(stripped, { memCurator });
  if (wholeSec.unsafe) {
    return {
      ok: false,
      blocked: true,
      blockedTier0: wholeSec.tier0,
      reason: wholeSec.reason,
      clauses: [],
      autoSaveClauses: [],
      residual: [],
      droppedEmptyFillerCount: 0,
      overflowCount: 0,
      autoSaveDeferredCount: 0,
      overflowNotice: null,
    };
  }

  const cleanWhole = sanitizeAsciiMultiline(stripped);
  if (!cleanWhole || cleanWhole.length < 4) {
    return {
      ok: true,
      blocked: false,
      blockedTier0: false,
      reason: 'empty',
      clauses: [],
      autoSaveClauses: [],
      residual: [],
      droppedEmptyFillerCount: 0,
      overflowCount: 0,
      autoSaveDeferredCount: 0,
      overflowNotice: null,
    };
  }

  const lines = stripped.split('\n');
  let currentSection = null;
  const rawSegments = [];

  for (const rawLine of lines) {
    const trimmed = rawLine.trim();
    if (!trimmed) {
      currentSection = null;
      continue;
    }
    const deBullet = trimmed.replace(BULLET_PREFIX_RE, '').trim();
    if (!deBullet) continue;

    const secMatch = SECTION_HEADER_LINE_RE.exec(deBullet);
    let bodyLine = deBullet;
    let lineSection = currentSection;
    if (secMatch) {
      const label = secMatch[1].trim();
      const rest = secMatch[2].trim();
      if (!/^(?:rule|pref|preference|standing\s+rule|note|update|replace|supersede|todo|fix)$/i.test(label)) {
        lineSection = label;
        currentSection = label;
        bodyLine = rest;
        if (!bodyLine) continue;
      }
    }

    const sentences = splitSentencesSafe(bodyLine);
    for (const sent of sentences) {
      if (isCaptureDeferral(sent)) {
        continue;
      }
      const subClauses = splitContrastAndChains(sent);
      for (const sc of subClauses) {
        const cleaned = sc.replace(CASUAL_LEAD_RE, '').trim();
        if (cleaned.length >= 4) {
          rawSegments.push({ text: cleaned, section: lineSection, origSentence: sent });
        }
      }
    }
  }

  const clauses = [];
  const residual = [];
  const seenGrams = [];
  let droppedEmptyFillerCount = 0;
  let overflowCount = 0;

  for (const seg of rawSegments) {
    let t = seg.text.trim();
    if (!t || t.length < 4) continue;

    if (LEADING_ACK_THEN_ACTION_RE.test(t)) {
      t = t.replace(LEADING_ACK_THEN_ACTION_RE, '').trim();
      droppedEmptyFillerCount += 1;
    }

    const sec = checkUnsafeClause(t, { memCurator });
    if (sec.unsafe) {
      return {
        ok: false,
        blocked: true,
        blockedTier0: sec.tier0,
        reason: sec.reason,
        clauses: [],
        autoSaveClauses: [],
        residual: [],
        droppedEmptyFillerCount,
        overflowCount: 0,
        autoSaveDeferredCount: 0,
        overflowNotice: null,
      };
    }

    if (PURE_QUESTION_RE.test(t) && !BLUNT_PUSHBACK_RE.test(t)) continue;
    if (isCaptureDeferral(t)) continue;
    if (SPLIT_PERSONAL_HABIT_RE.test(t) && !/\b(?:you|minder|claude|gemini|hub|assistant)\b/i.test(t)) continue;

    const hasStandingOrModal = STANDING_OR_MODAL_DIRECTIVE_RE.test(t) || SPLIT_NEGATIVE_DIRECTIVE_RE.test(t) || POLITE_REQUEST_RE.test(t);
    if ((SPLIT_TEMPORAL_STATUS_RE.test(t) || DECLARATIVE_PAST_STATUS_RE.test(t)) && !hasStandingOrModal) {
      continue;
    }

    if (isEmptySocialFiller(t)) {
      droppedEmptyFillerCount += 1;
      continue;
    }

    let bucket = null;
    let formattedText = null;
    let confirmations = 1;
    let kind = 'correction';

    const leadPart = t.split(/\b(?:because|since|so\s+that)\b/i)[0].trim();

    if (POLITE_REQUEST_RE.test(t)) {
      bucket = SPLIT_NEGATIVE_DIRECTIVE_RE.test(t) ? 'NO' : 'DO';
      formattedText = formatWithSection(t, seg.section);
      kind = 'correction';
    } else if (SPLIT_EXPLICIT_LOCK_PRAISE_RE.test(t) && PRAISE_WHY_RE.test(t)) {
      bucket = 'DO';
      formattedText = formatWithSection(t, seg.section);
      confirmations = 3;
      kind = 'praise';
    } else if (matchesStrictFastPath(t)) {
      bucket = /^never\b/i.test(t) ? 'NO' : 'DO';
      formattedText = formatWithSection(t, seg.section);
      confirmations = 3;
      kind = 'correction';
    } else if (SPLIT_NEGATIVE_DIRECTIVE_RE.test(leadPart) && !PRAISE_VERB_RE.test(leadPart)) {
      bucket = 'NO';
      formattedText = formatWithSection(t, seg.section);
      kind = 'correction';
    } else if (PRAISE_VERB_RE.test(leadPart) && !IMPLICIT_PROBLEM_RE.test(leadPart) && !IMPERATIVE_START_RE.test(leadPart) && !STANDING_OR_MODAL_DIRECTIVE_RE.test(leadPart)) {
      const substantive = extractSubstantivePraise(t, seg.section);
      if (substantive) {
        bucket = 'LIKE';
        formattedText = substantive;
        kind = 'praise';
      } else {
        droppedEmptyFillerCount += 1;
      }
    } else if (SPLIT_NEGATIVE_DIRECTIVE_RE.test(leadPart)) {
      bucket = 'NO';
      formattedText = formatWithSection(t, seg.section);
      kind = 'correction';
    } else if (STANDING_OR_MODAL_DIRECTIVE_RE.test(t) || IMPERATIVE_START_RE.test(t)) {
      bucket = 'DO';
      formattedText = formatWithSection(t, seg.section);
      kind = 'correction';
    } else if (IMPLICIT_PROBLEM_RE.test(t)) {
      residual.push({ text: formatWithSection(t, seg.section), section: seg.section });
    } else if (PRAISE_VERB_RE.test(t)) {
      const substantive = extractSubstantivePraise(t, seg.section);
      if (substantive) {
        bucket = 'LIKE';
        formattedText = substantive;
        kind = 'praise';
      } else {
        droppedEmptyFillerCount += 1;
      }
    }

    if (!bucket || !formattedText) continue;

    const postSec = checkUnsafeClause(formattedText, { memCurator });
    if (postSec.unsafe) {
      return {
        ok: false,
        blocked: true,
        blockedTier0: postSec.tier0,
        reason: postSec.reason,
        clauses: [],
        autoSaveClauses: [],
        residual: [],
        droppedEmptyFillerCount,
        overflowCount: 0,
        autoSaveDeferredCount: 0,
        overflowNotice: null,
      };
    }

    const g = char3Grams(formattedText);
    if (seenGrams.some((prev) => jaccard3(g, prev) >= 0.72)) continue;

    if (clauses.length >= MAX_STAGED_CLAUSES_PER_TURN) {
      overflowCount += 1;
      continue;
    }

    seenGrams.push(g);
    const prefix = bucket === 'LIKE' ? 'LIKE(1/3):' : `${bucket}:`;
    clauses.push({
      bucket,
      kind,
      prefix,
      text: formattedText,
      formatted: `${prefix}${formattedText}`,
      section: seg.section || null,
      confirmations,
      source: 'deterministic-a1',
    });
  }

  // NG-2: LIKE(1/3) clauses are NEVER in autoSaveClauses; NG-3: MAX_AUTO_SAVE_PER_TURN = 3.
  const allActionable = clauses.filter((c) => c.bucket !== 'LIKE');
  const autoSaveClauses = allActionable.slice(0, MAX_AUTO_SAVE_PER_TURN);
  const autoSaveDeferredCount = Math.max(0, allActionable.length - autoSaveClauses.length);
  const noticeParts = [];
  if (overflowCount > 0) {
    noticeParts.push(`${overflowCount} extra clause(s) exceeded stage cap (${MAX_STAGED_CLAUSES_PER_TURN})`);
  }
  if (autoSaveDeferredCount > 0) {
    noticeParts.push(`${autoSaveDeferredCount} actionable clause(s) deferred to staging (auto-save cap ${MAX_AUTO_SAVE_PER_TURN})`);
  }
  const overflowNotice = noticeParts.length > 0 ? `[mem:split-cap] ${noticeParts.join('; ')}.` : null;

  return {
    ok: true,
    blocked: false,
    blockedTier0: false,
    reason: null,
    clauses,
    autoSaveClauses,
    residual,
    droppedEmptyFillerCount,
    overflowCount,
    autoSaveDeferredCount,
    overflowNotice,
  };
}

export const splitMultiPartFeedbackA1 = splitMultiPartFeedback;

export function splitMixedFeedbackClauses(rawText, { memCurator = null } = {}) {
  return splitMultiPartFeedback(rawText, { memCurator });
}

export function resolvePersonalCuesPath({ mkDir = process.cwd(), global = false } = {}) {
  if (global) {
    return path.join(os.homedir(), '.bedrock-memory', PERSONAL_CUES_FILENAME);
  }
  return path.join(resolveBedrockMemoryPaths(mkDir).kitMemDir, PERSONAL_CUES_FILENAME);
}

export function loadPersonalCues(cuesPath) {
  const empty = { version: 1, cues: {} };
  if (!cuesPath || !fs.existsSync(cuesPath)) return empty;
  if (hasSymlinkAncestor(cuesPath)) {
    throw new Error(`SYMLINK_GUARD: personal-cues traverses symlink: ${cuesPath}`);
  }
  try {
    const parsed = JSON.parse(fs.readFileSync(cuesPath, 'utf8'));
    if (!parsed || typeof parsed !== 'object' || !parsed.cues || typeof parsed.cues !== 'object') {
      return empty;
    }
    return { version: 1, cues: parsed.cues };
  } catch {
    return empty;
  }
}

export function savePersonalCues(cuesPath, data) {
  if (!cuesPath) throw new Error('PERSONAL_CUES_PATH_REQUIRED');
  if (hasSymlinkAncestor(cuesPath)) {
    throw new Error(`SYMLINK_GUARD: personal-cues traverses symlink: ${cuesPath}`);
  }
  const normalized = {
    version: 1,
    cues: data && typeof data.cues === 'object' ? data.cues : {},
  };
  writeTextAtomic(cuesPath, `${JSON.stringify(normalized, null, 2)}\n`);
  return normalized;
}

function normalizePersonalCuePhrase(raw) {
  return sanitizeAsciiClause(foldHomoglyphs(raw))
    .toLowerCase()
    .replace(/[^a-z0-9\s'-]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

export function learnPersonalCue({
  phrase,
  bucket = 'NO',
  confirmed = true,
  cuesPath = null,
  existing = null,
  minConfirmations = PERSONAL_CUE_MIN_CONFIRMATIONS,
  nowIso = new Date().toISOString(),
} = {}) {
  const norm = normalizePersonalCuePhrase(phrase);
  if (!norm || norm.length < 4 || norm.split(' ').length < 2) {
    return { ok: false, reason: 'phrase_too_short', active: false };
  }
  if (/\?/.test(String(phrase || '')) || POISON_PERSONAL_CUE_OPENERS.has(norm)) {
    return { ok: false, reason: 'poison_or_question_blocked', active: false };
  }
  const firstTwo = norm.split(' ').slice(0, 2).join(' ');
  if (POISON_PERSONAL_CUE_OPENERS.has(firstTwo)) {
    return { ok: false, reason: 'poison_opener_blocked', active: false };
  }
  const safeCheck = checkUnsafeClause(norm);
  if (safeCheck.unsafe) {
    return { ok: false, reason: safeCheck.reason, active: false };
  }

  const data = existing
    ? { version: 1, cues: { ...(existing.cues || {}) } }
    : (cuesPath ? loadPersonalCues(cuesPath) : { version: 1, cues: {} });

  const prev = data.cues[norm] || {
    phrase: norm,
    bucket: ['DO', 'LIKE', 'NO'].includes(bucket) ? bucket : 'NO',
    confirmations: 0,
    active: false,
    firstSeenAt: nowIso,
    updatedAt: nowIso,
  };

  const nextConf = confirmed ? prev.confirmations + 1 : Math.max(0, prev.confirmations - 1);
  const nextEntry = {
    ...prev,
    bucket: ['DO', 'LIKE', 'NO'].includes(bucket) ? bucket : prev.bucket,
    confirmations: nextConf,
    active: nextConf >= minConfirmations,
    updatedAt: nowIso,
  };
  data.cues[norm] = nextEntry;

  if (cuesPath) {
    savePersonalCues(cuesPath, data);
  }
  return { ok: true, reason: null, entry: nextEntry, active: nextEntry.active, data };
}

export function matchPersonalCue(rawText, cuesData) {
  const clean = sanitizeAsciiClause(stripNonOwnerBlocks(rawText));
  if (!clean || isPlainNonPushbackQuestion(clean)) {
    return { matched: false, cue: null, bucket: null };
  }
  const normText = normalizePersonalCuePhrase(clean);
  if (!normText) return { matched: false, cue: null, bucket: null };

  const firstTwo = normText.split(' ').slice(0, 2).join(' ');
  if (POISON_PERSONAL_CUE_OPENERS.has(firstTwo)) {
    return { matched: false, cue: null, bucket: null };
  }

  const map = cuesData && cuesData.cues && typeof cuesData.cues === 'object' ? cuesData.cues : {};
  for (const entry of Object.values(map)) {
    if (!entry || !entry.active || !entry.phrase) continue;
    const p = normalizePersonalCuePhrase(entry.phrase);
    if (!p || POISON_PERSONAL_CUE_OPENERS.has(p)) continue;
    const escaped = p.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const re = new RegExp(`(?:^|\\s)${escaped}(?:\\s|$)`, 'i');
    if (re.test(normText)) {
      return { matched: true, cue: entry.phrase, bucket: entry.bucket || 'NO', entry };
    }
  }
  return { matched: false, cue: null, bucket: null };
}

export function resolveCardGradesPath({ mkDir = process.cwd() } = {}) {
  return path.join(resolveBedrockMemoryPaths(mkDir).kitMemDir, CARD_GRADES_FILENAME);
}

export function recordCardGrade({
  cardId,
  vote,
  reason = '',
  sessionId = 'default',
  gradesPath = null,
  nowIso = new Date().toISOString(),
} = {}) {
  const id = sanitizeAsciiClause(cardId).slice(0, 64);
  if (!id) return { ok: false, reason: 'card_id_required', row: null };

  const normVoteRaw = typeof vote === 'number'
    ? (vote > 0 ? 'helped' : (vote < 0 ? 'wrong' : 'neutral'))
    : String(vote || '').trim().toLowerCase();
  const validVotes = new Map([
    ['helped', 1], ['helpful', 1], ['+1', 1], ['up', 1],
    ['wrong', -1], ['harmful', -1], ['-1', -1], ['down', -1], ['bad', -1],
    ['off-topic', -1], ['off_topic', -1],
    ['neutral', 0], ['0', 0],
  ]);
  if (!validVotes.has(normVoteRaw)) {
    return { ok: false, reason: 'invalid_vote', row: null };
  }
  const delta = validVotes.get(normVoteRaw);
  const label = delta > 0 ? 'helped' : (normVoteRaw.includes('off') ? 'off-topic' : (delta < 0 ? 'wrong' : 'neutral'));
  const row = {
    ts: nowIso,
    cardId: id,
    vote: label,
    delta,
    psid: psidOf(sessionId),
    ...(reason ? { reason: sanitizeAsciiClause(reason).slice(0, 120) } : {}),
  };

  if (gradesPath) {
    if (hasSymlinkAncestor(gradesPath)) {
      throw new Error(`SYMLINK_GUARD: gradesPath traverses symlink: ${gradesPath}`);
    }
    fs.mkdirSync(path.dirname(gradesPath), { recursive: true });
    fs.appendFileSync(gradesPath, `${JSON.stringify(row)}\n`, 'utf8');
  }
  return { ok: true, reason: null, row };
}

export function summarizeCardGrades(gradesOrPath) {
  let rows = [];
  if (Array.isArray(gradesOrPath)) {
    rows = gradesOrPath;
  } else if (typeof gradesOrPath === 'string' && fs.existsSync(gradesOrPath)) {
    if (hasSymlinkAncestor(gradesOrPath)) {
      throw new Error(`SYMLINK_GUARD: gradesPath traverses symlink: ${gradesOrPath}`);
    }
    for (const line of fs.readFileSync(gradesOrPath, 'utf8').split(/\r?\n/)) {
      const t = line.trim();
      if (!t) continue;
      try { rows.push(JSON.parse(t)); } catch { /* skip malformed */ }
    }
  }

  const byCard = {};
  for (const r of rows) {
    if (!r || !r.cardId) continue;
    if (!byCard[r.cardId]) {
      byCard[r.cardId] = { cardId: r.cardId, helpful: 0, harmful: 0, offTopic: 0, netScore: 0, totalVotes: 0 };
    }
    const entry = byCard[r.cardId];
    entry.totalVotes += 1;
    if (r.delta > 0 || r.vote === 'helped') {
      entry.helpful += 1;
      entry.netScore += 1;
    } else if (r.vote === 'off-topic') {
      entry.offTopic += 1;
      entry.harmful += 1;
      entry.netScore -= 1;
    } else if (r.delta < 0 || r.vote === 'wrong') {
      entry.harmful += 1;
      entry.netScore -= 1;
    }
  }
  return byCard;
}

export function validateTaskCardReceipt({ wokeCardIds = [], receipt = '' } = {}) {
  const woke = Array.isArray(wokeCardIds) ? wokeCardIds.filter(Boolean) : [];
  if (woke.length === 0) {
    return { ok: true, required: false, reason: null, verdict: null };
  }
  const clean = sanitizeAsciiClause(receipt).toLowerCase();
  if (!clean) {
    return {
      ok: false,
      required: true,
      reason: 'blank_card_receipt_blocked',
      verdict: null,
      notice: `[mem:receipt-required] Grade woke cards (${woke.join(', ')}) with helped | off-topic | wrong before closeout.`,
    };
  }
  const m = clean.match(/\b(helped|off-topic|wrong)\b/);
  if (!m) {
    return {
      ok: false,
      required: true,
      reason: 'invalid_card_receipt_verdict',
      verdict: null,
      notice: '[mem:receipt-required] Receipt must include helped, off-topic, or wrong.',
    };
  }
  return { ok: true, required: true, reason: null, verdict: m[1], wokeCardIds: woke };
}

export function evaluateTwoSidedTurn({
  ownerText = '',
  agentText = '',
  agentSavedCard = false,
  personalCues = null,
  memCurator = null,
} = {}) {
  const ownerClean = sanitizeAsciiClause(stripNonOwnerBlocks(ownerText));
  const agentClean = sanitizeAsciiClause(stripNonOwnerBlocks(agentText));
  if (!ownerClean) {
    return { staged: false, blocked: false, reason: 'empty_owner', drafts: [], badge: null };
  }

  const secOwner = checkUnsafeClause(ownerClean, { memCurator });
  if (secOwner.unsafe) {
    return { staged: false, blocked: true, reason: secOwner.reason, drafts: [], badge: null };
  }
  if (agentClean) {
    const secAgent = checkUnsafeClause(agentClean, { memCurator });
    if (secAgent.unsafe) {
      return { staged: false, blocked: true, reason: secAgent.reason, drafts: [], badge: null };
    }
  }

  if (VAGUE_PRAISE_OR_CHATTER_RE.test(ownerClean) || isPlainNonPushbackQuestion(ownerClean)) {
    return { staged: false, blocked: false, reason: 'chatter_or_question', drafts: [], badge: null };
  }

  const split = splitMixedFeedbackClauses(ownerClean, { memCurator });
  if (split.blocked) {
    return { staged: false, blocked: true, reason: split.reason, drafts: [], badge: null };
  }

  const cueHit = personalCues ? matchPersonalCue(ownerClean, personalCues) : { matched: false };
  const isBluntPushback = BLUNT_PUSHBACK_RE.test(ownerClean) || cueHit.matched;
  const hasAgentConfession = AI_CONFESSION_RE.test(agentClean);
  const hasAgentPraiseAck = AI_PRAISE_ACK_RE.test(agentClean);

  const drafts = [];
  if (split.clauses.length > 0) {
    for (const c of split.clauses) {
      drafts.push({
        bucket: c.bucket,
        cue: c.formatted,
        source: 'mixed-clause',
      });
    }
  } else if (isBluntPushback && hasAgentConfession) {
    const fwdMatch = agentClean.match(/(?:going\s+forward\s+i\s+will|i\s+will\s+(?:always\s+)?)(.+?)(?:[.!]|$)/i);
    const errMatch = agentClean.match(/(?:my\s+bad|sorry)[^a-z0-9]+(.+?)(?:[.!]|$)/i);
    if (fwdMatch && fwdMatch[1].trim().length >= 6) {
      drafts.push({
        bucket: 'DO',
        cue: `DO:${fwdMatch[1].trim().slice(0, 120)}`,
        source: 'two-sided-pair',
      });
    } else if (errMatch && errMatch[1].trim().length >= 6) {
      drafts.push({
        bucket: 'NO',
        cue: `NO:${errMatch[1].trim().slice(0, 120)}`,
        source: 'two-sided-pair',
      });
    }
  } else if (cueHit.matched && hasAgentPraiseAck) {
    drafts.push({
      bucket: cueHit.bucket || 'LIKE',
      cue: `${cueHit.bucket === 'LIKE' ? 'LIKE(1/3)' : (cueHit.bucket || 'DO')}:${ownerClean.slice(0, 120)}`,
      source: 'personal-cue-pair',
    });
  }

  if (drafts.length === 0) {
    return { staged: false, blocked: false, reason: 'no_rule_detected', drafts: [], badge: null };
  }

  const autoStaged = !agentSavedCard;
  return {
    staged: autoStaged,
    blocked: false,
    reason: autoStaged ? 'auto_staged_safety_net' : 'already_saved_by_agent',
    drafts,
    badge: autoStaged ? `[mem:stage +${drafts.length}]` : null,
  };
}

// ---------------------------------------------------------------------------
// Visual Refs Helper (#r01 -> memory-refs/, refs-index.json, 80% soft alert)
// ---------------------------------------------------------------------------

export const VISUAL_REFS_DIRNAME = 'memory-refs';
export const VISUAL_REFS_INDEX_FILENAME = 'refs-index.json';
export const VISUAL_REFS_SOFT_BUDGET_BYTES = 5 * 1024 * 1024;
export const VISUAL_REFS_ALERT_THRESHOLD = 0.80;
export const VISUAL_REF_TOKEN_RE = /#r(\d{2,})\b/gi;

export function resolveVisualRefsPaths({ mkDir = process.cwd(), refsDir = null } = {}) {
  const baseDir = refsDir
    ? path.resolve(String(refsDir))
    : path.join(resolveBedrockMemoryPaths(mkDir).kitMemDir, VISUAL_REFS_DIRNAME);
  return {
    refsDir: baseDir,
    indexPath: path.join(baseDir, VISUAL_REFS_INDEX_FILENAME),
  };
}

export function loadVisualRefsIndex(indexPath) {
  const empty = { version: 1, nextId: 1, totalBytes: 0, refs: {} };
  if (!indexPath || !fs.existsSync(indexPath)) return empty;
  if (hasSymlinkAncestor(indexPath)) {
    throw new Error(`SYMLINK_GUARD: refs-index traverses symlink: ${indexPath}`);
  }
  try {
    const parsed = JSON.parse(fs.readFileSync(indexPath, 'utf8'));
    if (!parsed || typeof parsed !== 'object' || !parsed.refs || typeof parsed.refs !== 'object') {
      return empty;
    }
    const refs = parsed.refs;
    const totalBytes = Object.values(refs).reduce((sum, r) => sum + Math.max(0, Number(r && r.bytes) || 0), 0);
    const nextId = Math.max(1, Number(parsed.nextId) || (Object.keys(refs).length + 1));
    return { version: 1, nextId, totalBytes, refs };
  } catch {
    return empty;
  }
}

export function registerVisualRef({
  mkDir = process.cwd(),
  refsDir = null,
  filePath = '',
  label = '',
  tags = [],
  bytes = null,
  budgetBytes = VISUAL_REFS_SOFT_BUDGET_BYTES,
  alertThreshold = VISUAL_REFS_ALERT_THRESHOLD,
  nowIso = new Date().toISOString(),
} = {}) {
  const { refsDir: resolvedDir, indexPath } = resolveVisualRefsPaths({ mkDir, refsDir });
  if (hasSymlinkAncestor(resolvedDir) || hasSymlinkAncestor(indexPath)) {
    throw new Error(`SYMLINK_GUARD: visual refs path traverses symlink: ${resolvedDir}`);
  }
  const idx = loadVisualRefsIndex(indexPath);
  const num = idx.nextId;
  const id = `#r${String(num).padStart(2, '0')}`;
  let byteSize = Number.isFinite(Number(bytes)) && Number(bytes) >= 0 ? Math.floor(Number(bytes)) : null;
  const cleanFile = sanitizeAsciiClause(String(filePath || '').replace(/\\/g, '/')).slice(0, 180);
  if (byteSize === null) {
    try {
      if (filePath && fs.existsSync(filePath)) {
        byteSize = fs.statSync(filePath).size;
      } else {
        byteSize = 0;
      }
    } catch {
      byteSize = 0;
    }
  }
  const cleanTags = (Array.isArray(tags) ? tags : [])
    .map((t) => sanitizeAsciiClause(t).toLowerCase().replace(/[^a-z0-9_-]+/g, '-').slice(0, 32))
    .filter(Boolean)
    .slice(0, 8);
  const entry = {
    id,
    filePath: cleanFile,
    label: sanitizeAsciiClause(label).slice(0, 120),
    tags: cleanTags,
    bytes: byteSize,
    createdAt: nowIso,
  };
  idx.refs[id] = entry;
  idx.nextId = num + 1;
  idx.totalBytes = Object.values(idx.refs).reduce((sum, r) => sum + Math.max(0, Number(r && r.bytes) || 0), 0);
  fs.mkdirSync(resolvedDir, { recursive: true });
  writeTextAtomic(indexPath, `${JSON.stringify(idx, null, 2)}\n`);

  const cap = Math.max(1, Number(budgetBytes) || VISUAL_REFS_SOFT_BUDGET_BYTES);
  const occupancy = Math.round((idx.totalBytes / cap) * 10000) / 10000;
  const pct = Math.round(occupancy * 100);
  const storageAlert = occupancy >= alertThreshold
    ? {
        triggered: true,
        occupancy,
        totalBytes: idx.totalBytes,
        budgetBytes: cap,
        notice: `[mem:refs-80%] Visual refs storage at ${pct}% (${idx.totalBytes}/${cap}B); archive old refs in memory-refs/.`,
      }
    : null;

  return {
    ok: true,
    id,
    entry,
    refsDir: resolvedDir,
    indexPath,
    totalBytes: idx.totalBytes,
    budgetBytes: cap,
    occupancy,
    storageAlert,
  };
}

export function extractVisualRefTokens(text) {
  const s = String(text || '');
  const found = new Set();
  VISUAL_REF_TOKEN_RE.lastIndex = 0;
  let m;
  while ((m = VISUAL_REF_TOKEN_RE.exec(s)) !== null) {
    found.add(`#r${m[1]}`.toLowerCase());
  }
  VISUAL_REF_TOKEN_RE.lastIndex = 0;
  return [...found];
}

export function resolveVisualRefsFromText(text, {
  mkDir = process.cwd(),
  refsDir = null,
  budgetBytes = VISUAL_REFS_SOFT_BUDGET_BYTES,
  alertThreshold = VISUAL_REFS_ALERT_THRESHOLD,
} = {}) {
  const tokens = extractVisualRefTokens(text);
  const { refsDir: resolvedDir, indexPath } = resolveVisualRefsPaths({ mkDir, refsDir });
  if (tokens.length === 0 || !fs.existsSync(indexPath)) {
    return { tokens, matchedRefs: [], storageAlert: null, refsDir: resolvedDir, indexPath };
  }
  const idx = loadVisualRefsIndex(indexPath);
  const matchedRefs = tokens.map((tok) => idx.refs[tok]).filter(Boolean);
  const cap = Math.max(1, Number(budgetBytes) || VISUAL_REFS_SOFT_BUDGET_BYTES);
  const occupancy = Math.round((idx.totalBytes / cap) * 10000) / 10000;
  const pct = Math.round(occupancy * 100);
  const storageAlert = occupancy >= alertThreshold
    ? {
        triggered: true,
        occupancy,
        totalBytes: idx.totalBytes,
        budgetBytes: cap,
        notice: `[mem:refs-80%] Visual refs storage at ${pct}% (${idx.totalBytes}/${cap}B); archive old refs in memory-refs/.`,
      }
    : null;
  return { tokens, matchedRefs, storageAlert, refsDir: resolvedDir, indexPath };
}
