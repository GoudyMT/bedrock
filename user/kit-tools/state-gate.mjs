#!/usr/bin/env node
// Intake #232-D -- Trust Rails (R10, Option C): 4-Tier Trust Rails + Two-Layer Autonomous Fix Pipeline State Gate
// Trust Model (NG #92, NG #93, NG #232, RESIDUAL_PRE_10):
//   - 4-Tier Classifier (classifyTier -> 'LOW' | 'MEDIUM' | 'HIGH' | 'CRITICAL'):
//     * LOW (Autonomous Day 1): safe docs/**/*.md, reports/**/*.md, results/**, tests/{docs,ui}/**/*.test.mjs,
//       root README.md / CHANGELOG.md / NEW-PROJECT.md / EXISTING-PROJECT.md / LICENSE / NOTICE.
//     * MEDIUM (Autonomous Day 1): regular non-High/non-Critical user/kit-tools/*.mjs (including downstream
//       callers of locked helpers like contracts.mjs / safe-read.mjs), helper scripts/*.mjs, user/skills/** (excl. approve.mjs),
//       project/.agents/**, user/agents/**, project/_Templates/**, and tests/*.test.mjs with LOW/MEDIUM subjects.
//     * HIGH (Owner-gated Day 1 -> Promotable Bucket Slot via PROMOTED_HIGH_BUCKETS): explicit HIGH_BUCKETS
//       map ('memory' and 'factory-runners'); 1-line toggle flips hooks + CI with zero hook/CI rewrite.
//     * CRITICAL (Owner-only FOREVER -- immutably hard-sealed in code, never promotable): security/hook/gate/
//       policy/workflow/installer surface, user/skills/**/approve.mjs, Locked Plans (docs/{builds,ledger,migrations,plans}/** & project/_*),
//       core security user/kit-tools/ & scripts/, plus Upstream-Only & Workflow/Githook Exec-Root Critical Seal
//       (fail-closed on unreadable / unlexable / >512 KB CRITICAL files) and static lexical dynamic-evasion defense-in-depth.
//   - Layer 1 (Local state-gate.cjs PreToolUse rail + .githooks/pre-push --pre-push): armed-scoped drift barrier.
//   - Layer 2 (Remote .github/workflows/workflow-guard.yml): git tree 120000 check + trusted main state-gate.mjs --ci-classify (0 PR exec).
import cp from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const OFFICIAL_NAME = 'Intake #232-D -- Trust Rails';
export const TRUST_TIERS = Object.freeze(['LOW', 'MEDIUM', 'HIGH', 'CRITICAL']);
export const TIER_RANK = Object.freeze({ LOW: 0, MEDIUM: 1, HIGH: 2, CRITICAL: 3 });
export const AUTONOMOUS_DAY1_TIERS = Object.freeze(new Set(['LOW', 'MEDIUM']));

export const STAGE_ORDER = Object.freeze([
  'S1:ISSUE',
  'S2:ROOT_CAUSE',
  'S3:SCOPED_FIX',
  'S4:TESTS_CI_PARITY',
  'S5:REAL_BASE_SIM',
  'S6:BLIND_XFAM_AUDIT',
  'S7:ZERO_CONFLICT',
]);

export const VALID_FAMILIES = Object.freeze(['claude', 'gemini', 'openai', 'codex', 'grok']);
const SHA40_RE = /^[0-9a-f]{40}$/i;
const SHA64_RE = /^[0-9a-f]{64}$/i;
const ZERO_SHA_RE = /^0+$/;
const FILE_LINE_RE = /^[A-Za-z0-9_./-]+\.[A-Za-z0-9]+:[1-9]\d*$/;
const SAFE_PATCH_BASENAME_RE = /^[A-Za-z0-9._-]+$/;
const SHELL_TOOLS = new Set(['Bash', 'PowerShell', 'Monitor', 'mcp__terminal__run_in_terminal']);

const LOW_ROOT_FILES = new Set([
  'README.md',
  'CHANGELOG.md',
  'NEW-PROJECT.md',
  'EXISTING-PROJECT.md',
  'LICENSE',
  'NOTICE',
]);

const FORBIDDEN_BASENAME_RE = /^(?:agents\.md|claude[^/]*\.md|approve\.mjs|memory-base\.jsonl|kit\.config\.json|package(?:-lock)?\.json|vendor-index\.json|scrub\.local\.json|rule-enforcers\.json|untagged-allowlist\.json|model-floors\.json|holds\.json|settings(?:\.local)?\.json|agent-markers\.json|\.gitignore|\.gitattributes)$/i;
const LOCKED_DOCS_SUBDIR_RE = /^docs\/(?:builds|ledger|migrations|plans)(?:\/|$)/i;
const LOCKED_PROJECT_TRACKING_RE = /^project\/_(?:Start Here|Session Log|State|Working Memory|List|Master Roadmap|Active Plan|Loop Learnings|Decisions)/i;

export const CRITICAL_KIT_TOOL_STEMS = Object.freeze(new Set([
  'state-gate',
  'merge-gate',
  'grant',
  'owner-grant',
  'owner-yes',
  'kit-approve',
  'ci-fix',
  'ci-fix-gates',
  'closeout',
  'hold-check',
  'lock-core',
  'safe-spawn',
  'secret-patterns',
  'trusted-verify',
  'unit-lock',
  'judgment-guard',
  'memory-canary',
  'memory-hook-core',
  'memory-kill',
  'memory-tombstone',
  'agy-adapter',
  'gear-bridge',
  'plugin-launch',
  'kit-launch',
  'kit-start',
  'spof20-core',
  'spof22-core',
  'safe-read',
  'contracts',
  'guard-rows',
  'kit-temp',
  'tool-helpers',
]));

export const TIER0_KIT_TOOLS = Object.freeze(new Set([
  'state-gate.mjs',
  'merge-gate.mjs',
  'grant.mjs',
  'owner-grant.cjs',
  'owner-yes.cjs',
  'kit-approve.cjs',
  'ci-fix.mjs',
  'ci-fix-gates.mjs',
  'closeout.mjs',
  'hold-check.mjs',
  'lock-core.cjs',
  'safe-spawn.cjs',
  'secret-patterns.mjs',
  'trusted-verify.mjs',
  'unit-lock.mjs',
  'judgment-guard.mjs',
  'memory-canary.mjs',
  'memory-hook-core.mjs',
  'memory-kill.mjs',
  'memory-tombstone.mjs',
  'agy-adapter.cjs',
  'gear-bridge.cjs',
  'plugin-launch.cjs',
  'kit-launch.cjs',
  'kit-start.cjs',
  'spof20-core.cjs',
  'spof22-core.cjs',
  'safe-read.mjs',
  'contracts.mjs',
  'guard-rows.mjs',
  'kit-temp.cjs',
  'tool-helpers.cjs',
  'agent-markers.json',
  'watch-toast.ps1',
]));

export const CRITICAL_SCRIPTS = Object.freeze(new Set([
  'kit.mjs',
  'verify.mjs',
  'kit-agy-install.mjs',
  'ci-install-check.mjs',
  'ci-map-resolve.mjs',
  'map-merge.mjs',
  'cross-os-codeql-check.mjs',
  'release-tag-verify.mjs',
  'release-verify.mjs',
  'safe-git.mjs',
  'security-contract-verify.mjs',
  'spawn-check.mjs',
  'test-check.mjs',
  'test-integrity.mjs',
  'test-run.mjs',
  'merge-on-green.mjs',
  'pre-pr-closure.mjs',
  'postmerge-check.mjs',
  'rule-map.mjs',
  'checks-manifest.mjs',
  'checks-manifest.json',
  'agy-ro-settings.json',
]));

const HIGH_MEMORY_KIT_TOOLS = new Set([
  'memory-bridge.mjs',
  'memory-core.mjs',
  'memory-curator.mjs',
  'memory-dream.mjs',
  'memory-episodes.mjs',
  'memory-eval.mjs',
  'memory-intent.mjs',
  'memory-lifecycle.mjs',
  'memory-shards.mjs',
  'm4a-pyramid.mjs',
]);

const HIGH_FACTORY_KIT_TOOLS = new Set([
  'board.mjs',
  'event-log.mjs',
  'lane-ctl.mjs',
  'lane-reaper.mjs',
  'lanes.mjs',
  'ledger.mjs',
  'live-base-check.mjs',
  'plan-check.mjs',
  'plan-drift.mjs',
  'plan-preflight-core.mjs',
  'pre-b6-engine.mjs',
  'provider-socket.mjs',
  'recovery-rail.mjs',
  'shadow-graduation.mjs',
  'warm.mjs',
  'worker.mjs',
  'worktree-pool.mjs',
  'handoff.mjs',
  'lead-handoff.mjs',
  'lead-state.mjs',
  'hub-bus.mjs',
  'context-budget-core.mjs',
  'drift-tripwire.mjs',
]);

const HIGH_FACTORY_SCRIPTS_RE = /^scripts\/(?:recall|kit-run|ci-|build-record|coherence-audit|cutover-verify|mutation-check|pre-grade-check|reliability-check|round-zero)[A-Za-z0-9_-]*\.mjs$/;

export const HIGH_BUCKETS = Object.freeze({
  memory: Object.freeze([
    'memory/**',
    'user/kit-tools/memory-{bridge,core,curator,dream,episodes,eval,intent,lifecycle,shards}.mjs',
    'user/kit-tools/m4a-pyramid.mjs',
    'user/kit-tools/memory-adapters/**',
  ]),
  'factory-runners': Object.freeze([
    'user/kit-tools/{board,event-log,lane-ctl,lane-reaper,lanes,ledger,live-base-check,plan-check,plan-drift,plan-preflight-core,pre-b6-engine,provider-socket,recovery-rail,shadow-graduation,warm,worker,worktree-pool,handoff,lead-handoff,lead-state,hub-bus,context-budget-core,drift-tripwire}.mjs',
    'scripts/{recall*,kit-run,ci-*,build-record,coherence-audit,cutover-verify,mutation-check,pre-grade-check,reliability-check,round-zero}*.mjs',
  ]),
});

// Empty Day 1: promoting a HIGH bucket after adversarial sims is a 1-line manifest toggle (zero hook/CI rewrite).
// CRITICAL is NEVER promotable by config -- immutably hard-sealed in code.
export const PROMOTED_HIGH_BUCKETS = new Set();

const SAFE_NODE_BUILTINS = new Set([
  'assert', 'assert/strict', 'buffer', 'child_process', 'cluster', 'console', 'constants',
  'crypto', 'dgram', 'diagnostics_channel', 'dns', 'dns/promises', 'domain', 'events',
  'fs', 'fs/promises', 'http', 'http2', 'https', 'inspector', 'inspector/promises',
  'net', 'os', 'path', 'path/posix', 'path/win32', 'perf_hooks', 'process',
  'punycode', 'querystring', 'readline', 'readline/promises', 'repl', 'stream',
  'stream/consumers', 'stream/promises', 'stream/web', 'string_decoder', 'sys', 'test',
  'timers', 'timers/promises', 'tls', 'trace_events', 'tty', 'url', 'util', 'util/types',
  'v8', 'wasi', 'worker_threads', 'zlib',
]);

const REGEX_PREV_KEYWORDS = new Set([
  'return', 'case', 'throw', 'in', 'of', 'typeof', 'void', 'delete',
  'new', 'yield', 'await', 'else', 'do', 'export', 'default',
]);
const REGEX_PREV_PUNCS = new Set([
  '(', '[', '{', ',', ';', ':', '?', '=', '!', '&', '|', '^', '~',
  '+', '-', '*', '/', '%', '<', '>', '=>', '===', '!==', '==', '!=',
  '<=', '>=', '&&', '||', '??', '+=', '-=', '*=', '/=', '%=', '...',
]);
const BANNED_JS_IDENTIFIERS = new Set([
  'eval', 'Function', 'AsyncFunction', 'GeneratorFunction', 'AsyncGeneratorFunction',
  'Reflect', 'compileFunction', 'runInContext', 'runInNewContext', 'runInThisContext',
  'createContext', 'dlopen', 'Worker',
]);
const BANNED_BRACKET_PROPS = new Set([
  'eval', 'Function', 'constructor', 'Reflect', 'require', 'mainModule', 'dlopen', 'binding',
  'compileFunction', 'runInContext', 'runInNewContext', 'runInThisContext', 'createRequire', 'Worker',
]);
const TEST_SCAFFOLD_HELPERS = new Set([
  'tests/harness.mjs',
  'project/.claude/kit-temp.cjs',
  'user/kit-tools/kit-temp.cjs',
]);

function canonicalJson(val) {
  if (val === null || typeof val !== 'object') return JSON.stringify(val);
  if (Array.isArray(val)) return '[' + val.map((item) => canonicalJson(item)).join(',') + ']';
  const keys = Object.keys(val).sort();
  return '{' + keys.map((k) => JSON.stringify(k) + ':' + canonicalJson(val[k])).join(',') + '}';
}

function runGitSafe(repoDir, args, extraOpts = {}) {
  const env = { ...process.env };
  for (const k of Object.keys(env)) {
    if (/^(?:GIT_|NODE_OPTIONS$|KIT_RED_RUN_SECRET$)/i.test(k)) delete env[k];
  }
  return cp.spawnSync('git', ['--no-replace-objects', '-C', repoDir, '-c', 'core.fsmonitor=false', ...args], {
    cwd: path.dirname(process.execPath),
    encoding: extraOpts.encoding !== undefined ? extraOpts.encoding : 'utf8',
    shell: false,
    windowsHide: true,
    timeout: extraOpts.timeout || 15000,
    maxBuffer: extraOpts.maxBuffer || 32 * 1024 * 1024,
    input: extraOpts.input,
    env,
  });
}

function hasSymlinkSegment(rootDir, relPosix) {
  if (!rootDir) return false;
  let rootReal;
  try {
    const rootSt = fs.lstatSync(rootDir);
    if (rootSt.isSymbolicLink() || !rootSt.isDirectory()) return true;
    rootReal = fs.realpathSync(rootDir);
  } catch {
    return true;
  }
  const segs = relPosix.split('/').filter(Boolean);
  let cur = rootDir;
  for (const seg of segs) {
    cur = path.join(cur, seg);
    let st;
    try {
      st = fs.lstatSync(cur);
    } catch (e) {
      if (e && e.code === 'ENOENT') break;
      return true;
    }
    if (st.isSymbolicLink()) return true;
  }
  try {
    if (fs.existsSync(cur)) {
      const targetReal = fs.realpathSync(cur);
      const fold = (p) => (process.platform === 'win32' ? p.toLowerCase() : p);
      const rel = path.relative(fold(rootReal), fold(targetReal));
      if (rel === '..' || rel.startsWith('..' + path.sep) || path.isAbsolute(rel)) return true;
    }
  } catch {
    return true;
  }
  return false;
}

function readRegularFileSafe(filePath, maxBytes = 1024 * 1024) {
  const abs = path.resolve(filePath);
  const dir = path.dirname(abs);
  const dst = fs.lstatSync(dir);
  if (dst.isSymbolicLink() || !dst.isDirectory()) throw new Error('SYMLINK_PARENT');
  const st = fs.lstatSync(abs);
  if (st.isSymbolicLink() || !st.isFile() || st.nlink !== 1 || st.size > maxBytes) {
    throw new Error('UNSAFE_FILE');
  }
  const buf = fs.readFileSync(abs);
  if (buf.length > maxBytes) throw new Error('OVERSIZE_FILE');
  return buf;
}

export function normalizeSafeRelPath(rawPath) {
  if (typeof rawPath !== 'string' || rawPath.length === 0 || rawPath.length > 4096) return null;
  if (/[\x00-\x1f\x7f]/.test(rawPath)) return null;
  if (rawPath.includes('\\') || rawPath.includes(':')) return null;
  if (rawPath.startsWith('/') || rawPath.endsWith('/') || rawPath.includes('//')) return null;
  const segs = rawPath.split('/');
  for (let i = 0; i < segs.length; i++) {
    const seg = segs[i];
    if (!seg || seg === '.' || seg === '..') return null;
    if (seg.startsWith('.') && !(i === 1 && segs[0] === 'project' && seg === '.agents')) return null;
    if (/[. ]$/.test(seg)) return null;
  }
  return rawPath;
}

function normalizeRelAllowDotDir(rawPath) {
  if (typeof rawPath !== 'string' || rawPath.length === 0 || rawPath.length > 4096) return null;
  if (/[\x00-\x1f\x7f]/.test(rawPath)) return null;
  if (rawPath.includes('\\') || rawPath.includes(':')) return null;
  if (rawPath.startsWith('/') || rawPath.endsWith('/') || rawPath.includes('//')) return null;
  const segs = rawPath.split('/');
  for (const seg of segs) {
    if (!seg || seg === '.' || seg === '..') return null;
    if (/[. ]$/.test(seg)) return null;
  }
  return rawPath;
}

const MAX_SEAL_FILE_BYTES = 512 * 1024;
const EXEC_SCRIPT_REF_RE = /(?<![A-Za-z0-9_-])((?:scripts|user\/kit-tools|user\/kit-hooks|user\/skills)\/[A-Za-z0-9._/-]+\.(?:mjs|cjs|js))(?![A-Za-z0-9_.-])/g;

function isJsPath(rel) {
  return /\.(?:mjs|cjs|js)$/.test(rel);
}

function isExecSurfacePath(rel) {
  return /^\.github\/workflows\/.+\.ya?ml$/.test(rel)
    || /^\.githooks\/.+$/.test(rel)
    || /^project\/\.githooks\/.+$/.test(rel);
}

export function isCriticalManifestPath(rawPath) {
  const norm = normalizeRelAllowDotDir(rawPath);
  if (!norm) return true;
  const segs = norm.split('/');
  const base = segs[segs.length - 1];
  if (FORBIDDEN_BASENAME_RE.test(base) || /^version$/i.test(norm)) return true;
  if (/^(?:user\/skills|project\/\.agents)\/(?:.+\/)?approve\.mjs$/i.test(norm)) return true;
  if (/^(?:\.githooks|\.github|\.claude|\.kit|project\/\.claude|project\/\.githooks|project\/\.kit|user\/kit-hooks|rules|standards|project\/standards)(?:\/|$)/.test(norm)) {
    return true;
  }
  for (let i = 0; i < segs.length; i++) {
    const seg = segs[i];
    if (seg === '.claude' || seg === '.githooks' || seg === '.github' || seg === '.kit' || seg === '.git') return true;
    if (seg.startsWith('.') && !(i === 1 && segs[0] === 'project' && seg === '.agents')) return true;
  }
  if (LOCKED_DOCS_SUBDIR_RE.test(norm) || LOCKED_PROJECT_TRACKING_RE.test(norm)) return true;
  if (norm === 'docs/rule-enforcers.json' || norm === 'docs/untagged-allowlist.json' || norm === 'reports/model-floors.json') return true;
  if (norm === 'user/kit-tools/audits' || norm.startsWith('user/kit-tools/audits/')) return true;
  if (norm.startsWith('user/kit-tools/')) {
    const sub = norm.slice('user/kit-tools/'.length);
    if (TIER0_KIT_TOOLS.has(sub)) return true;
    if (!sub.includes('/')) {
      const stem = sub.replace(/\.(?:mjs|cjs|js)$/, '');
      if (CRITICAL_KIT_TOOL_STEMS.has(stem)) return true;
      if (!sub.endsWith('.mjs')) return true;
    }
  }
  if (norm.startsWith('scripts/')) {
    const sub = norm.slice('scripts/'.length);
    if (CRITICAL_SCRIPTS.has(sub) || /^checks-manifest\./i.test(sub)) return true;
  }
  if (norm === 'tests/harness.mjs' || norm === 'tests/kit-helpers.mjs' || norm === 'tests/cpu-report.cjs' || norm === 'tests/map-trace.cjs') {
    return true;
  }
  return false;
}

export const isTier0ManifestPath = isCriticalManifestPath;

export function matchHighBucket(norm) {
  if (typeof norm !== 'string' || !norm || isCriticalManifestPath(norm)) return null;
  if (norm.startsWith('memory/') || norm.startsWith('user/kit-tools/memory-adapters/')) {
    return 'memory';
  }
  if (norm.startsWith('user/kit-tools/')) {
    const sub = norm.slice('user/kit-tools/'.length);
    if (HIGH_MEMORY_KIT_TOOLS.has(sub)) return 'memory';
    if (HIGH_FACTORY_KIT_TOOLS.has(sub)) return 'factory-runners';
  }
  if (HIGH_FACTORY_SCRIPTS_RE.test(norm)) {
    return 'factory-runners';
  }
  return null;
}

function getPathSurface(rawPath) {
  const norm = normalizeSafeRelPath(rawPath);
  if (!norm || isCriticalManifestPath(norm)) return null;

  const highBucket = matchHighBucket(norm);
  if (highBucket) {
    return {
      norm,
      tier: 'HIGH',
      bucket: highBucket,
      kind: isJsPath(norm) ? 'JS_MODULE' : 'STATIC_HIGH',
      surface: 'HIGH_BUCKET:' + highBucket,
    };
  }

  if (LOW_ROOT_FILES.has(norm)) {
    return { norm, tier: 'LOW', bucket: null, kind: 'STATIC_LOW', surface: 'ROOT_DOC' };
  }
  if (norm.startsWith('docs/') && norm.endsWith('.md')) {
    return { norm, tier: 'LOW', bucket: null, kind: 'STATIC_LOW', surface: 'DOC_MD' };
  }
  if (norm.startsWith('reports/') && norm.endsWith('.md')) {
    return { norm, tier: 'LOW', bucket: null, kind: 'STATIC_LOW', surface: 'REPORT_MD' };
  }
  if (norm.startsWith('results/')) {
    return { norm, tier: 'LOW', bucket: null, kind: isJsPath(norm) ? 'JS_MODULE' : 'STATIC_LOW', surface: 'RESULTS' };
  }
  if (/^tests\/(?:docs|ui)\/(?:[A-Za-z0-9_-]+\/)*[A-Za-z0-9_-]+\.test\.mjs$/.test(norm)) {
    return { norm, tier: 'LOW', bucket: null, kind: 'SUB_TEST_MJS', surface: 'SUB_TEST_MJS' };
  }

  if (/^user\/kit-tools\/[A-Za-z0-9_-]+\.mjs$/.test(norm)) {
    return { norm, tier: 'MEDIUM', bucket: null, kind: 'JS_MODULE', surface: 'KIT_TOOL_MJS' };
  }
  if (/^scripts\/[A-Za-z0-9_-]+\.mjs$/.test(norm)) {
    return { norm, tier: 'MEDIUM', bucket: null, kind: 'JS_MODULE', surface: 'HELPER_SCRIPT_MJS' };
  }
  if (
    norm.startsWith('user/skills/')
    || norm.startsWith('project/.agents/')
    || norm.startsWith('user/agents/')
    || norm.startsWith('project/_Templates/')
  ) {
    return { norm, tier: 'MEDIUM', bucket: null, kind: isJsPath(norm) ? 'JS_MODULE' : 'STATIC_MEDIUM', surface: 'SKILLS_AGENTS_TEMPLATES' };
  }
  if (/^tests\/[A-Za-z0-9_-]+\.test\.mjs$/.test(norm)) {
    return { norm, tier: 'MEDIUM', bucket: null, kind: 'TOP_TEST_MJS', surface: 'TOP_TEST_MJS' };
  }

  return null;
}

function resolvePromotedHighSet(opts = {}) {
  const src = opts && opts.promotedHighBuckets !== undefined ? opts.promotedHighBuckets : PROMOTED_HIGH_BUCKETS;
  const out = new Set();
  if (src && typeof src[Symbol.iterator] === 'function') {
    for (const item of src) {
      const k = String(item || '').trim();
      // CRITICAL is immutably hard-sealed in code: only named HIGH_BUCKETS keys can EVER be promoted.
      if (Object.prototype.hasOwnProperty.call(HIGH_BUCKETS, k)) out.add(k);
    }
  }
  return out;
}

function makeClassificationResult(pathStr, tier, { bucket = null, buckets = null, surface = null, reason = '' } = {}, opts = {}) {
  // CRITICAL is NEVER autonomous regardless of PROMOTED_HIGH_BUCKETS or caller options.
  let autonomous = false;
  if (AUTONOMOUS_DAY1_TIERS.has(tier)) {
    autonomous = true;
  } else if (tier === 'HIGH') {
    const promoted = resolvePromotedHighSet(opts);
    const reqBuckets = Array.isArray(buckets) && buckets.length > 0 ? buckets : (bucket ? [bucket] : []);
    autonomous = reqBuckets.length > 0 && reqBuckets.every((b) => Object.prototype.hasOwnProperty.call(HIGH_BUCKETS, b) && promoted.has(b));
  }
  return {
    path: pathStr,
    tier,
    bucket: tier === 'HIGH' ? bucket : null,
    autonomous,
    protected: !autonomous,
    surface: surface || tier,
    reason,
  };
}

function isSafeNodeBuiltin(spec) {
  if (typeof spec !== 'string') return false;
  if (spec.startsWith('node:')) return SAFE_NODE_BUILTINS.has(spec.slice(5));
  return SAFE_NODE_BUILTINS.has(spec);
}

function decodeJsEscape(src, idx) {
  const nx = src[idx];
  if (nx === 'n') return { ch: '\n', step: 1 };
  if (nx === 'r') return { ch: '\r', step: 1 };
  if (nx === 't') return { ch: '\t', step: 1 };
  if (nx === '0') return { ch: '\0', step: 1 };
  if (nx === 'x' && /^[0-9a-fA-F]{2}$/.test(src.slice(idx + 1, idx + 3))) {
    return { ch: String.fromCharCode(parseInt(src.slice(idx + 1, idx + 3), 16)), step: 3 };
  }
  if (nx === 'u') {
    if (src[idx + 1] === '{') {
      const close = src.indexOf('}', idx + 2);
      if (close > idx + 2 && close <= idx + 8 && /^[0-9a-fA-F]+$/.test(src.slice(idx + 2, close))) {
        const cpVal = parseInt(src.slice(idx + 2, close), 16);
        if (cpVal <= 0x10ffff) return { ch: String.fromCodePoint(cpVal), step: close - idx + 1 };
      }
      return { fault: 'BAD_UNICODE_ESCAPE' };
    }
    if (/^[0-9a-fA-F]{4}$/.test(src.slice(idx + 1, idx + 5))) {
      return { ch: String.fromCharCode(parseInt(src.slice(idx + 1, idx + 5), 16)), step: 5 };
    }
    return { fault: 'BAD_UNICODE_ESCAPE' };
  }
  return { ch: nx, step: 1 };
}

function canStartRegex(prev) {
  if (!prev || prev.type === 'tpl_head' || prev.type === 'tpl_mid') return true;
  if (prev.type === 'id') return REGEX_PREV_KEYWORDS.has(prev.value);
  if (prev.type === 'op' || prev.type === 'punc') return REGEX_PREV_PUNCS.has(prev.value);
  return false;
}

function isIdStart(c) {
  return (c >= 65 && c <= 90) || (c >= 97 && c <= 122) || c === 95 || c === 36;
}

function isIdPart(c) {
  return isIdStart(c) || (c >= 48 && c <= 57);
}

function analyzeLexedTokensForSeal(toks) {
  const localSpecs = new Set();
  const importStrIndices = new Set();
  const staticCreateReqIds = new Set();
  const createReqDefIndices = new Set();
  let evasionReason = '';

  const isModuleSpec = (sp) => sp === 'node:module' || sp === 'module';
  const isDotPrev = (idx) => toks[idx - 1]?.value === '.' || toks[idx - 1]?.value === '?.';

  // First pass: enforce unaliased createRequire bindings & reject member/aliased createRequire evasions
  for (let i = 0; i < toks.length; i++) {
    const t = toks[i];
    if (t.type !== 'id' || t.value !== 'createRequire') continue;
    if (isDotPrev(i)) {
      evasionReason = evasionReason || 'MEMBER_CREATE_REQUIRE_EVASION';
      continue;
    }
    const importNamedUnaliased = toks[i - 2]?.type === 'id'
      && toks[i - 2]?.value === 'import'
      && toks[i - 1]?.value === '{'
      && ((toks[i + 1]?.value === '}' && toks[i + 2]?.value === 'from' && isModuleSpec(toks[i + 3]?.value))
        || (toks[i + 1]?.value === ',' && toks[i + 2]?.value === '}' && toks[i + 3]?.value === 'from' && isModuleSpec(toks[i + 4]?.value)));
    if (importNamedUnaliased) continue;

    const hasMetaUrlArg = toks[i + 1]?.value === '('
      && toks[i + 2]?.value === 'import'
      && toks[i + 3]?.value === '.'
      && toks[i + 4]?.value === 'meta'
      && toks[i + 5]?.value === '.'
      && toks[i + 6]?.value === 'url'
      && toks[i + 7]?.value === ')';

    const constBindOk = toks[i - 3]?.value === 'const'
      && toks[i - 2]?.type === 'id'
      && toks[i - 1]?.value === '='
      && hasMetaUrlArg
      && toks[i + 8]?.value !== '(';

    const inlineStaticCallOk = hasMetaUrlArg
      && toks[i + 8]?.value === '('
      && toks[i + 9]?.type === 'str'
      && toks[i + 10]?.value === ')';

    if (constBindOk) {
      staticCreateReqIds.add(toks[i - 2].value);
      createReqDefIndices.add(i - 2);
    } else if (inlineStaticCallOk) {
      const sp = toks[i + 9].value;
      importStrIndices.add(i + 9);
      if (isModuleSpec(sp)) {
        evasionReason = evasionReason || 'DYNAMIC_MODULE_BUILTIN_EVASION';
      } else if (!isSafeNodeBuiltin(sp)) {
        localSpecs.add(sp);
      }
    } else {
      evasionReason = evasionReason || 'ALIASED_OR_DYNAMIC_CREATE_REQUIRE';
    }
  }

  for (let i = 0; i < toks.length; i++) {
    const t = toks[i];
    if (t.type === 'id' && BANNED_JS_IDENTIFIERS.has(t.value)) {
      evasionReason = evasionReason || ('DYNAMIC_EVASION_ID:' + t.value);
    }
    if (t.type === 'id' && t.value === 'constructor') {
      if (isDotPrev(i)) {
        evasionReason = evasionReason || 'MEMBER_CONSTRUCTOR_EVASION';
      } else if (toks[i + 1]?.value !== '(') {
        evasionReason = evasionReason || 'CONSTRUCTOR_BINDING_EVASION';
      }
    }
    if ((t.type === 'str' || t.type === 'tpl') && toks[i - 1]?.value === '[' && BANNED_BRACKET_PROPS.has(t.value)) {
      evasionReason = evasionReason || ('BRACKET_EVASION:' + t.value);
    }

    // Tighten staticCreateReqIds AND require: forbid member .require, aliasing (const r = require), passing as value, or dynamic args
    if (t.type === 'id' && (t.value === 'require' || staticCreateReqIds.has(t.value))) {
      if (createReqDefIndices.has(i)) continue;
      if (isDotPrev(i)) {
        evasionReason = evasionReason || 'MEMBER_REQUIRE_EVASION';
        continue;
      }
      if (toks[i + 1]?.value === '(' && toks[i + 2]?.type === 'str' && toks[i + 3]?.value === ')') {
        const sp = toks[i + 2].value;
        importStrIndices.add(i + 2);
        if (isModuleSpec(sp)) {
          evasionReason = evasionReason || 'DYNAMIC_MODULE_BUILTIN_EVASION';
        } else if (!isSafeNodeBuiltin(sp)) {
          localSpecs.add(sp);
        }
      } else {
        evasionReason = evasionReason || 'ALIASED_OR_DYNAMIC_REQUIRE_EVASION';
      }
      continue;
    }

    if (t.type === 'id' && t.value === 'import' && !isDotPrev(i)) {
      const nx = toks[i + 1];
      if (nx?.value === '(') {
        const arg = toks[i + 2];
        const close = toks[i + 3];
        if (arg?.type === 'str' && close?.value === ')') {
          importStrIndices.add(i + 2);
          if (isModuleSpec(arg.value)) {
            evasionReason = evasionReason || 'DYNAMIC_MODULE_BUILTIN_EVASION';
          } else if (!isSafeNodeBuiltin(arg.value)) {
            localSpecs.add(arg.value);
          }
        } else {
          evasionReason = evasionReason || 'DYNAMIC_IMPORT_EVASION';
        }
      } else if (nx?.type === 'str') {
        importStrIndices.add(i + 1);
        if (isModuleSpec(nx.value)) {
          evasionReason = evasionReason || 'ALIASED_OR_UNSAFE_MODULE_IMPORT';
        } else if (!isSafeNodeBuiltin(nx.value)) {
          localSpecs.add(nx.value);
        }
      } else if (nx?.value !== '.') {
        let k = i + 1;
        while (k < toks.length && toks[k].value !== ';' && !(toks[k].type === 'id' && toks[k].value === 'from')) k++;
        if (toks[k]?.value === 'from' && toks[k + 1]?.type === 'str') {
          importStrIndices.add(k + 1);
          const spec = toks[k + 1].value;
          if (isModuleSpec(spec)) {
            const exactUnaliased = nx?.value === '{'
              && toks[i + 2]?.type === 'id' && toks[i + 2]?.value === 'createRequire'
              && ((toks[i + 3]?.value === '}' && k === i + 4) || (toks[i + 3]?.value === ',' && toks[i + 4]?.value === '}' && k === i + 5));
            if (!exactUnaliased) {
              evasionReason = evasionReason || 'ALIASED_OR_UNSAFE_MODULE_IMPORT';
            }
          } else if (!isSafeNodeBuiltin(spec)) {
            localSpecs.add(spec);
          }
        } else {
          evasionReason = evasionReason || 'UNPARSED_IMPORT';
        }
      }
      continue;
    }

    if (t.type === 'id' && t.value === 'export' && !isDotPrev(i)) {
      const nx = toks[i + 1];
      if (nx?.value === '*' || nx?.value === '{') {
        let k = i + 1;
        while (k < toks.length && toks[k].value !== ';') {
          if (toks[k].type === 'id' && toks[k].value === 'from') {
            if (toks[k + 1]?.type === 'str') {
              importStrIndices.add(k + 1);
              const spec = toks[k + 1].value;
              if (isModuleSpec(spec)) {
                evasionReason = evasionReason || 'ALIASED_OR_UNSAFE_MODULE_IMPORT';
              } else if (!isSafeNodeBuiltin(spec)) {
                localSpecs.add(spec);
              }
            } else {
              evasionReason = evasionReason || 'UNPARSED_EXPORT_FROM';
            }
            break;
          }
          if (toks[k].value === '}' && !(toks[k + 1]?.type === 'id' && toks[k + 1]?.value === 'from')) break;
          k++;
        }
      }
    }
  }

  return {
    clean: !evasionReason,
    evasionReason: evasionReason || null,
    localSpecs: [...localSpecs],
    importStrIndices,
  };
}

const LEX_RESULT_CACHE = new Map();

/**
 * Pure O(n) single-pass JS/MJS/CJS lexical tokenizer & static dynamic-evasion detector (NEVER executes target code; immune to ReDoS).
 * Fails closed (ok: false) on unclosed comments/strings/templates/regexes, oversize (>512 KB), or unicode identifier escapes.
 */
export function lexJsForSeal(src) {
  if (typeof src !== 'string' || src.length > MAX_SEAL_FILE_BYTES || Buffer.byteLength(src, 'utf8') > MAX_SEAL_FILE_BYTES) {
    return { ok: false, clean: false, reason: 'INVALID_OR_OVERSIZE_JS' };
  }
  if (src.includes('\0')) {
    return { ok: false, clean: false, reason: 'NUL_BYTE_IN_JS' };
  }
  const cacheKey = src.length <= 4096
    ? ('S:' + src)
    : ('H:' + src.length + ':' + crypto.createHash('sha1').update(src, 'utf8').digest('hex'));
  if (LEX_RESULT_CACHE.has(cacheKey)) {
    return LEX_RESULT_CACHE.get(cacheKey);
  }
  const tokens = [];
  const n = src.length;
  let i = 0;
  const tplStack = [];

  if (n >= 2 && src[0] === '#' && src[1] === '!') {
    while (i < n && src[i] !== '\n') i++;
  }

  const scanTemplateSegment = (isHead) => {
    let val = '';
    while (i < n) {
      const ch = src[i];
      if (ch === '\\') {
        if (i + 1 >= n) return { ok: false, reason: 'UNCLOSED_TEMPLATE_ESCAPE' };
        if (src[i + 1] === '\r' && src[i + 2] === '\n') { i += 3; continue; }
        if (src[i + 1] === '\n' || src[i + 1] === '\r') { i += 2; continue; }
        const dec = decodeJsEscape(src, i + 1);
        if (dec.fault) return { ok: false, reason: dec.fault };
        val += dec.ch;
        i += 1 + dec.step;
        continue;
      }
      if (ch === '\x60') {
        i++;
        tokens.push({ type: isHead ? 'tpl' : 'tpl_tail', value: val });
        return { ok: true };
      }
      if (ch === '$' && src[i + 1] === '{') {
        i += 2;
        tokens.push({ type: isHead ? 'tpl_head' : 'tpl_mid', value: val });
        tplStack.push(0);
        return { ok: true };
      }
      val += ch;
      i++;
    }
    return { ok: false, reason: 'UNCLOSED_TEMPLATE_LITERAL' };
  };

  while (i < n) {
    const ch = src[i];
    if (ch === ' ' || ch === '\t' || ch === '\r' || ch === '\n' || ch === '\f' || ch === '\v') {
      i++;
      continue;
    }
    if (ch === '/' && i + 1 < n) {
      if (src[i + 1] === '/') {
        i += 2;
        while (i < n && src[i] !== '\n') i++;
        continue;
      }
      if (src[i + 1] === '*') {
        i += 2;
        let closed = false;
        while (i < n) {
          if (src[i] === '*' && src[i + 1] === '/') {
            i += 2;
            closed = true;
            break;
          }
          i++;
        }
        if (!closed) return { ok: false, reason: 'UNCLOSED_BLOCK_COMMENT' };
        continue;
      }
    }
    if (ch === '\\') {
      return { ok: false, reason: 'UNICODE_IDENT_ESCAPE_REJECTED' };
    }
    if (ch === '\x60') {
      i++;
      const tr = scanTemplateSegment(true);
      if (!tr.ok) return tr;
      continue;
    }
    if (ch === '}' && tplStack.length > 0) {
      const top = tplStack[tplStack.length - 1];
      if (top === 0) {
        tplStack.pop();
        i++;
        const tr = scanTemplateSegment(false);
        if (!tr.ok) return tr;
        continue;
      }
      tplStack[tplStack.length - 1] = top - 1;
      tokens.push({ type: 'punc', value: '}' });
      i++;
      continue;
    }
    if (ch === '{' && tplStack.length > 0) {
      tplStack[tplStack.length - 1]++;
      tokens.push({ type: 'punc', value: '{' });
      i++;
      continue;
    }
    if (ch === "'" || ch === '"') {
      const quote = ch;
      let val = '';
      let closed = false;
      i++;
      while (i < n) {
        const c = src[i];
        if (c === '\\') {
          if (i + 1 >= n) return { ok: false, reason: 'UNCLOSED_STRING_ESCAPE' };
          if (src[i + 1] === '\r' && src[i + 2] === '\n') { i += 3; continue; }
          if (src[i + 1] === '\n' || src[i + 1] === '\r') { i += 2; continue; }
          const dec = decodeJsEscape(src, i + 1);
          if (dec.fault) return { ok: false, reason: dec.fault };
          val += dec.ch;
          i += 1 + dec.step;
          continue;
        }
        if (c === quote) {
          closed = true;
          i++;
          break;
        }
        if (c === '\n' || c === '\r') {
          return { ok: false, reason: 'UNCLOSED_STRING_LITERAL' };
        }
        val += c;
        i++;
      }
      if (!closed) return { ok: false, reason: 'UNCLOSED_STRING_LITERAL' };
      tokens.push({ type: 'str', value: val });
      continue;
    }
    if (ch === '/' && canStartRegex(tokens[tokens.length - 1])) {
      i++;
      let inClass = false;
      let closed = false;
      while (i < n) {
        const c = src[i];
        if (c === '\\') {
          if (i + 1 >= n || src[i + 1] === '\n' || src[i + 1] === '\r') return { ok: false, reason: 'UNCLOSED_REGEX' };
          i += 2;
          continue;
        }
        if (c === '\n' || c === '\r') return { ok: false, reason: 'UNCLOSED_REGEX' };
        if (c === '[') inClass = true;
        else if (c === ']') inClass = false;
        else if (c === '/' && !inClass) {
          closed = true;
          i++;
          while (i < n && isIdPart(src.charCodeAt(i))) i++;
          break;
        }
        i++;
      }
      if (!closed) return { ok: false, reason: 'UNCLOSED_REGEX' };
      tokens.push({ type: 'regex', value: '//' });
      continue;
    }
    const code = ch.charCodeAt(0);
    if (code >= 48 && code <= 57) {
      let num = '';
      while (i < n && (isIdPart(src.charCodeAt(i)) || src[i] === '.')) num += src[i++];
      tokens.push({ type: 'num', value: num });
      continue;
    }
    if (isIdStart(code) || (ch === '#' && i + 1 < n && isIdStart(src.charCodeAt(i + 1)))) {
      let id = src[i++];
      while (i < n && isIdPart(src.charCodeAt(i))) id += src[i++];
      if (i < n && src[i] === '\\') return { ok: false, reason: 'UNICODE_IDENT_ESCAPE_REJECTED' };
      tokens.push({ type: 'id', value: id });
      continue;
    }
    const s3 = src.slice(i, i + 3);
    if (s3 === '===' || s3 === '!==' || s3 === '...' || s3 === '>>>' || s3 === '**=' || s3 === '&&=' || s3 === '||=' || s3 === '??=') {
      tokens.push({ type: 'op', value: s3 });
      i += 3;
      continue;
    }
    const s2 = src.slice(i, i + 2);
    if (['=>', '==', '!=', '<=', '>=', '&&', '||', '??', '++', '--', '+=', '-=', '*=', '/=', '%=', '?.', '**', '<<', '>>'].includes(s2)) {
      tokens.push({ type: 'op', value: s2 });
      i += 2;
      continue;
    }
    if ('()[]{};,.?:'.includes(ch)) {
      tokens.push({ type: 'punc', value: ch });
      i++;
      continue;
    }
    tokens.push({ type: 'op', value: ch });
    i++;
  }
  if (tplStack.length > 0) return { ok: false, clean: false, reason: 'UNCLOSED_TEMPLATE_INTERP' };
  const analysis = analyzeLexedTokensForSeal(tokens);
  const res = Object.freeze({
    ok: true,
    tokens,
    clean: analysis.clean,
    evasionReason: analysis.evasionReason,
    localSpecs: Object.freeze([...analysis.localSpecs]),
    importStrIndices: analysis.importStrIndices,
  });
  if (LEX_RESULT_CACHE.size >= 1536) {
    LEX_RESULT_CACHE.delete(LEX_RESULT_CACHE.keys().next().value);
  }
  LEX_RESULT_CACHE.set(cacheKey, res);
  return res;
}

function isCriticalScanDir(relDir) {
  if (!relDir) return true;
  if (!relDir.startsWith('tests/') && isCriticalManifestPath(relDir)) return true;
  return relDir === 'user' || relDir === 'user/kit-tools' || relDir === 'user/skills' || relDir === 'scripts' || relDir === 'project';
}

function walkDiskRepoFiles(rootDir) {
  const jsFiles = [];
  const execSurfaceFiles = [];
  let scanFault = null;
  if (!rootDir) return { jsFiles, execSurfaceFiles, scanFault };
  if (!fs.existsSync(rootDir)) {
    return { jsFiles, execSurfaceFiles, scanFault: 'MISSING_ROOT_DIR' };
  }
  try {
    const rootSt = fs.lstatSync(rootDir);
    if (rootSt.isSymbolicLink() || !rootSt.isDirectory()) {
      return { jsFiles, execSurfaceFiles, scanFault: 'SYMLINK_OR_NON_DIR_ROOT' };
    }
  } catch {
    return { jsFiles, execSurfaceFiles, scanFault: 'UNREADABLE_ROOT_DIR' };
  }

  const stack = [''];
  while (stack.length > 0) {
    const relDir = stack.pop();
    const absDir = relDir ? path.join(rootDir, relDir) : rootDir;
    let entries;
    try {
      const st = fs.lstatSync(absDir);
      if (st.isSymbolicLink() || !st.isDirectory()) {
        if (isCriticalScanDir(relDir)) scanFault = scanFault || ('SYMLINK_CRITICAL_DIR:' + (relDir || '.'));
        continue;
      }
      entries = fs.readdirSync(absDir, { withFileTypes: true });
    } catch {
      if (isCriticalScanDir(relDir)) scanFault = scanFault || ('UNREADABLE_CRITICAL_DIR:' + (relDir || '.'));
      continue;
    }
    for (const ent of entries) {
      if (ent.name === '.git' || ent.name === 'node_modules' || ent.name === '.t3') continue;
      const childRel = relDir ? relDir + '/' + ent.name : ent.name;
      if (ent.isSymbolicLink()) {
        if (isJsPath(childRel)) jsFiles.push(childRel);
        else if (isExecSurfacePath(childRel)) execSurfaceFiles.push(childRel);
        if (isCriticalScanDir(childRel)) scanFault = scanFault || ('SYMLINK_CRITICAL_ENTRY:' + childRel);
        continue;
      }
      if (ent.isDirectory()) {
        stack.push(childRel);
      } else if (isJsPath(childRel)) {
        jsFiles.push(childRel);
      } else if (isExecSurfacePath(childRel)) {
        execSurfaceFiles.push(childRel);
      } else if (!ent.isFile() && !childRel.startsWith('tests/') && isCriticalManifestPath(childRel)) {
        scanFault = scanFault || ('NON_REGULAR_CRITICAL_ENTRY:' + childRel);
      }
    }
  }
  return {
    jsFiles: jsFiles.sort(),
    execSurfaceFiles: execSurfaceFiles.sort(),
    scanFault,
  };
}

function attachReaderGraphHelpers(reader) {
  let parsedCache = new Map();
  let upstreamCriticalSet = null;

  reader.parseJs = (rel) => {
    if (parsedCache.has(rel)) return parsedCache.get(rel);
    const res = parseJsLexicalAndImports(rel, reader);
    parsedCache.set(rel, res);
    return res;
  };

  reader.getUpstreamCriticalSet = () => {
    if (upstreamCriticalSet !== null) return upstreamCriticalSet;
    upstreamCriticalSet = computeUpstreamCriticalSet(reader);
    return upstreamCriticalSet;
  };

  return reader;
}

function createDiskReader(rootDir, overlayMap = null) {
  const cache = new Map();
  let diskWalk = null;
  let jsFilesList = null;
  let execSurfaceList = null;
  let gitIndexSymlinks = null;

  const ensureWalk = () => {
    if (diskWalk !== null) return diskWalk;
    diskWalk = walkDiskRepoFiles(rootDir);
    return diskWalk;
  };

  const loadGitIndexSymlinks = () => {
    if (gitIndexSymlinks !== null) return gitIndexSymlinks;
    gitIndexSymlinks = new Set();
    if (!overlayMap && rootDir && fs.existsSync(path.join(rootDir, '.git'))) {
      const ls = runGitSafe(rootDir, ['ls-files', '-s', '-z']);
      if (ls.status === 0) {
        for (const entry of String(ls.stdout || '').split('\0')) {
          if (!entry) continue;
          const m = /^120000\s+[0-9a-f]+\s+\d+\t(.+)$/i.exec(entry);
          if (m) gitIndexSymlinks.add(m[1]);
        }
      }
    }
    return gitIndexSymlinks;
  };

  const hasGitIndexSymlinkSegment = (norm) => {
    const syms = loadGitIndexSymlinks();
    if (syms.size === 0) return false;
    if (syms.has(norm)) return true;
    const segs = norm.split('/');
    let prefix = '';
    for (let i = 0; i < segs.length - 1; i++) {
      prefix = prefix ? prefix + '/' + segs[i] : segs[i];
      if (syms.has(prefix)) return true;
    }
    return false;
  };

  const reader = {
    memo: new Map(),
    getScanFault() {
      const w = ensureWalk();
      if (w.scanFault) return w.scanFault;
      for (const s of loadGitIndexSymlinks()) {
        if (!s.startsWith('tests/') && isCriticalManifestPath(s)) {
          return 'GIT_INDEX_SYMLINK_CRITICAL:' + s;
        }
      }
      return null;
    },
    listJsFiles() {
      if (jsFilesList !== null) return jsFilesList;
      const set = new Set(ensureWalk().jsFiles);
      for (const s of loadGitIndexSymlinks()) {
        if (isJsPath(s)) set.add(s);
      }
      if (overlayMap) {
        for (const [k, ov] of Object.entries(overlayMap)) {
          if (!isJsPath(k)) continue;
          if (ov && ov.status === 'removed') set.delete(k);
          else if (ov && (ov.status === 'present' || ov.status === 'error')) set.add(k);
        }
      }
      jsFilesList = [...set].sort();
      return jsFilesList;
    },
    listExecSurfaceFiles() {
      if (execSurfaceList !== null) return execSurfaceList;
      const set = new Set(ensureWalk().execSurfaceFiles);
      for (const s of loadGitIndexSymlinks()) {
        if (isExecSurfacePath(s)) set.add(s);
      }
      if (overlayMap) {
        for (const [k, ov] of Object.entries(overlayMap)) {
          if (!isExecSurfacePath(k)) continue;
          if (ov && ov.status === 'removed') set.delete(k);
          else if (ov && (ov.status === 'present' || ov.status === 'error')) set.add(k);
        }
      }
      execSurfaceList = [...set].sort();
      return execSurfaceList;
    },
    read(rel) {
      if (cache.has(rel)) return cache.get(rel);
      const norm = normalizeRelAllowDotDir(rel);
      if (!norm) {
        const fault = { exists: false, fault: true, reason: 'UNSAFE_REL_PATH' };
        cache.set(rel, fault);
        return fault;
      }
      if (overlayMap && Object.prototype.hasOwnProperty.call(overlayMap, norm)) {
        const ov = overlayMap[norm];
        if (!ov || ov.status === 'error') {
          const fault = { exists: false, fault: true, reason: 'OVERLAY_ERROR' };
          cache.set(rel, fault);
          return fault;
        }
        if (ov.status === 'removed') {
          const gone = { exists: false, fault: false };
          cache.set(rel, gone);
          return gone;
        }
        if (typeof ov.content !== 'string' || ov.content.length > MAX_SEAL_FILE_BYTES || Buffer.byteLength(ov.content, 'utf8') > MAX_SEAL_FILE_BYTES) {
          const fault = { exists: false, fault: true, reason: 'OVERLAY_NON_STRING_OR_OVERSIZE' };
          cache.set(rel, fault);
          return fault;
        }
        const ok = { exists: true, fault: false, content: ov.content };
        cache.set(rel, ok);
        return ok;
      }
      if (!rootDir) {
        const miss = { exists: false, fault: false };
        cache.set(rel, miss);
        return miss;
      }
      if (hasSymlinkSegment(rootDir, norm) || hasGitIndexSymlinkSegment(norm)) {
        const fault = { exists: false, fault: true, reason: 'SYMLINK_SEGMENT' };
        cache.set(rel, fault);
        return fault;
      }
      const abs = path.join(rootDir, norm);
      if (!fs.existsSync(abs)) {
        const miss = { exists: false, fault: false };
        cache.set(rel, miss);
        return miss;
      }
      try {
        const st = fs.lstatSync(abs);
        if (st.isSymbolicLink() || !st.isFile() || st.size > MAX_SEAL_FILE_BYTES) {
          const fault = { exists: false, fault: true, reason: 'NON_REGULAR_OR_OVERSIZE' };
          cache.set(rel, fault);
          return fault;
        }
        const content = fs.readFileSync(abs, 'utf8');
        if (content.length > MAX_SEAL_FILE_BYTES || Buffer.byteLength(content, 'utf8') > MAX_SEAL_FILE_BYTES) {
          const fault = { exists: false, fault: true, reason: 'OVERSIZE_CONTENT' };
          cache.set(rel, fault);
          return fault;
        }
        const ok = { exists: true, fault: false, content };
        cache.set(rel, ok);
        return ok;
      } catch {
        const fault = { exists: false, fault: true, reason: 'READ_ERROR' };
        cache.set(rel, fault);
        return fault;
      }
    },
  };
  return attachReaderGraphHelpers(reader);
}

const COMMIT_READER_CACHE = new Map();

function createGitCommitReader(repoDir, commitSha) {
  const cacheKey = path.resolve(repoDir) + '\0' + String(commitSha).toLowerCase();
  if (COMMIT_READER_CACHE.has(cacheKey)) return COMMIT_READER_CACHE.get(cacheKey);

  const cache = new Map();
  let treeModes = null;
  let jsFilesList = null;
  let execSurfaceList = null;
  let jsBatchLoaded = false;

  const loadTree = () => {
    if (treeModes !== null) return treeModes;
    treeModes = new Map();
    const ls = runGitSafe(repoDir, ['ls-tree', '-r', '-z', commitSha]);
    if (ls.status !== 0) {
      treeModes = false;
      return treeModes;
    }
    for (const entry of String(ls.stdout || '').split('\0')) {
      if (!entry) continue;
      const tab = entry.indexOf('\t');
      if (tab < 0) continue;
      const meta = entry.slice(0, tab).trim().split(/\s+/);
      const fileRel = entry.slice(tab + 1);
      treeModes.set(fileRel, { mode: meta[0], type: meta[1], sha: meta[2] });
    }
    return treeModes;
  };

  const preloadAllSealBlobsBatch = () => {
    if (jsBatchLoaded) return;
    jsBatchLoaded = true;
    const tm = loadTree();
    if (!tm) return;
    const shaToRels = new Map();
    for (const [rel, info] of tm.entries()) {
      if ((!isJsPath(rel) && !isExecSurfacePath(rel)) || cache.has(rel)) continue;
      if (info.mode === '120000' || info.type !== 'blob') {
        cache.set(rel, { exists: false, fault: true, reason: 'GIT_SYMLINK_OR_NON_BLOB' });
        continue;
      }
      if (!shaToRels.has(info.sha)) shaToRels.set(info.sha, []);
      shaToRels.get(info.sha).push(rel);
    }
    const shas = [...shaToRels.keys()];
    if (shas.length === 0) return;
    const batch = runGitSafe(repoDir, ['cat-file', '--batch'], {
      input: shas.join('\n') + '\n',
      encoding: null,
      maxBuffer: 64 * 1024 * 1024,
    });
    if (batch.status !== 0 || !Buffer.isBuffer(batch.stdout)) return;
    const buf = batch.stdout;
    let off = 0;
    while (off < buf.length) {
      const nl = buf.indexOf(10, off);
      if (nl < 0) break;
      const hdr = buf.subarray(off, nl).toString('utf8').trim();
      const parts = hdr.split(' ');
      const sha = parts[0];
      if (parts[1] !== 'blob') break;
      const size = Number(parts[2]);
      if (!Number.isFinite(size) || size < 0 || nl + 1 + size > buf.length) break;
      const rels = shaToRels.get(sha) || [];
      if (size > MAX_SEAL_FILE_BYTES) {
        for (const r of rels) cache.set(r, { exists: false, fault: true, reason: 'GIT_BLOB_OVERSIZE' });
      } else {
        const content = buf.subarray(nl + 1, nl + 1 + size).toString('utf8');
        for (const r of rels) cache.set(r, { exists: true, fault: false, content });
      }
      off = nl + 1 + size + 1;
    }
  };

  const reader = attachReaderGraphHelpers({
    memo: new Map(),
    getScanFault() {
      const tm = loadTree();
      if (tm === false) return 'GIT_LS_TREE_FAILED';
      for (const [rel, info] of tm.entries()) {
        if (!rel.startsWith('tests/') && isCriticalManifestPath(rel) && (info.mode === '120000' || info.type !== 'blob')) {
          return 'GIT_SYMLINK_OR_NON_BLOB_CRITICAL:' + rel;
        }
      }
      return null;
    },
    listJsFiles() {
      if (jsFilesList !== null) return jsFilesList;
      const tm = loadTree();
      if (!tm) {
        jsFilesList = [];
        return jsFilesList;
      }
      preloadAllSealBlobsBatch();
      jsFilesList = [...tm.keys()].filter((k) => isJsPath(k)).sort();
      return jsFilesList;
    },
    listExecSurfaceFiles() {
      if (execSurfaceList !== null) return execSurfaceList;
      const tm = loadTree();
      if (!tm) {
        execSurfaceList = [];
        return execSurfaceList;
      }
      preloadAllSealBlobsBatch();
      execSurfaceList = [...tm.keys()].filter((k) => isExecSurfacePath(k)).sort();
      return execSurfaceList;
    },
    read(rel) {
      if (cache.has(rel)) return cache.get(rel);
      const norm = normalizeRelAllowDotDir(rel);
      if (!norm) {
        const fault = { exists: false, fault: true, reason: 'UNSAFE_REL_PATH' };
        cache.set(rel, fault);
        return fault;
      }
      const tm = loadTree();
      if (tm === false) {
        const fault = { exists: false, fault: true, reason: 'GIT_LS_TREE_FAILED' };
        cache.set(rel, fault);
        return fault;
      }
      if (!tm.has(norm)) {
        const miss = { exists: false, fault: false };
        cache.set(rel, miss);
        return miss;
      }
      const info = tm.get(norm);
      if (info.mode === '120000' || info.type !== 'blob') {
        const fault = { exists: false, fault: true, reason: 'GIT_SYMLINK_OR_NON_BLOB' };
        cache.set(rel, fault);
        return fault;
      }
      const cat = runGitSafe(repoDir, ['cat-file', '-p', info.sha]);
      if (cat.status !== 0 || typeof cat.stdout !== 'string' || cat.stdout.length > MAX_SEAL_FILE_BYTES || Buffer.byteLength(cat.stdout, 'utf8') > MAX_SEAL_FILE_BYTES) {
        const fault = { exists: false, fault: true, reason: 'GIT_BLOB_READ_FAILED' };
        cache.set(rel, fault);
        return fault;
      }
      const ok = { exists: true, fault: false, content: cat.stdout };
      cache.set(rel, ok);
      return ok;
    },
  });

  if (COMMIT_READER_CACHE.size >= 16) {
    const firstKey = COMMIT_READER_CACHE.keys().next().value;
    COMMIT_READER_CACHE.delete(firstKey);
  }
  COMMIT_READER_CACHE.set(cacheKey, reader);
  return reader;
}

function resolveRelativeModule(fromRel, spec, reader) {
  if (typeof spec !== 'string') return null;
  const cleanSpec = spec.split('?')[0];
  if (!cleanSpec.startsWith('./') && !cleanSpec.startsWith('../')) return null;
  if (/[#%\\:]/.test(cleanSpec)) return null;
  const joined = path.posix.normalize(path.posix.join(path.posix.dirname(fromRel), cleanSpec));
  if (!joined || joined === '.' || joined === '..' || joined.startsWith('../') || joined.includes('/../')) return null;
  for (const cand of [joined, joined + '.mjs', joined + '.cjs', joined + '.js']) {
    const r = reader.read(cand);
    if (r.fault) return { fault: true, reason: r.reason };
    if (r.exists) return { fault: false, target: cand };
  }
  return null;
}

const BEST_EFFORT_SPAWN_FORBIDDEN_IDS = new Set([
  'import', 'require', 'createRequire', 'eval', 'Function', 'Reflect', 'constructor',
  'return', 'throw', 'execSync', 'execFileSync', 'exec', 'execFile', 'fork',
  'Worker', 'var', 'globalThis', 'global', 'window',
]);
const ASSIGN_OPS = new Set(['=', '+=', '-=', '*=', '/=', '%=', '**=', '&&=', '||=', '??=']);

function extractChildProcessSpawnBindings(toks) {
  const direct = new Set();
  const namespaces = new Set();
  const isCpSpec = (sp) => sp === 'node:child_process' || sp === 'child_process';
  const defIndices = new Set();
  for (let i = 0; i < toks.length; i++) {
    const t = toks[i];
    if (t.type === 'id' && t.value === 'import' && toks[i - 1]?.value !== '.') {
      let k = i + 1;
      while (k < toks.length && toks[k].value !== ';' && !(toks[k].type === 'id' && toks[k].value === 'from')) k++;
      if (toks[k]?.value === 'from' && toks[k + 1]?.type === 'str' && isCpSpec(toks[k + 1].value)) {
        if (toks[i + 1]?.value === '{') {
          let m = i + 2;
          while (m < k && toks[m].value !== '}') {
            if (toks[m].type === 'id' && (toks[m].value === 'spawn' || toks[m].value === 'spawnSync')) {
              if (toks[m + 1]?.type === 'id' && toks[m + 1]?.value === 'as' && toks[m + 2]?.type === 'id') {
                direct.add(toks[m + 2].value);
                defIndices.add(m + 2);
                m += 3;
                continue;
              }
              direct.add(toks[m].value);
              defIndices.add(m);
            }
            m++;
          }
        } else if (toks[i + 1]?.value === '*' && toks[i + 2]?.value === 'as' && toks[i + 3]?.type === 'id') {
          namespaces.add(toks[i + 3].value);
          defIndices.add(i + 3);
        } else if (toks[i + 1]?.type === 'id') {
          namespaces.add(toks[i + 1].value);
          defIndices.add(i + 1);
        }
      }
    } else if (t.type === 'id' && t.value === 'const') {
      if (toks[i + 1]?.type === 'id' && toks[i + 2]?.value === '=' && toks[i + 3]?.value === 'require' && toks[i + 4]?.value === '(' && toks[i + 5]?.type === 'str' && isCpSpec(toks[i + 5].value) && toks[i + 6]?.value === ')') {
        namespaces.add(toks[i + 1].value);
        defIndices.add(i + 1);
      } else if (toks[i + 1]?.value === '{') {
        const closeB = findMatchingDelim(toks, i + 1, '{', '}');
        if (closeB > i + 1 && toks[closeB + 1]?.value === '=' && toks[closeB + 2]?.value === 'require' && toks[closeB + 3]?.value === '(' && toks[closeB + 4]?.type === 'str' && isCpSpec(toks[closeB + 4].value) && toks[closeB + 5]?.value === ')') {
          for (let m = i + 2; m < closeB; m++) {
            if (toks[m].type === 'id' && (toks[m].value === 'spawn' || toks[m].value === 'spawnSync')) {
              if (toks[m + 1]?.value === ':' && toks[m + 2]?.type === 'id') {
                direct.add(toks[m + 2].value);
                defIndices.add(m + 2);
                m += 2;
              } else {
                direct.add(toks[m].value);
                defIndices.add(m);
              }
            }
          }
        }
      }
    }
  }
  // Drop any binding that is shadowed or reassigned anywhere else in the module
  for (let i = 0; i < toks.length; i++) {
    const t = toks[i];
    if (t.type !== 'id' || defIndices.has(i)) continue;
    if (!direct.has(t.value) && !namespaces.has(t.value)) continue;
    const prev = toks[i - 1];
    const next = toks[i + 1];
    const isShadow = (prev?.type === 'id' && (prev.value === 'const' || prev.value === 'let' || prev.value === 'var' || prev.value === 'function'))
      || (next?.type === 'op' && ASSIGN_OPS.has(next.value));
    if (isShadow) {
      direct.delete(t.value);
      namespaces.delete(t.value);
    }
  }
  return { direct, namespaces };
}
const PROTECTED_GATE_FILENAME_RE = /(?:^|[\s'"/])(?:owner-proof|guard-outward|guard-delete|guard-push|owner-yes|kit-approve|state-gate|merge-gate|closeout|ci-fix(?:-gates)?|hold-check|lock-core|safe-spawn|trusted-verify|unit-lock|judgment-guard)\.(?:mjs|cjs|js)(?:$|[\s'"])/;

function findMatchingDelim(toks, openIdx, openVal, closeVal) {
  let depth = 0;
  for (let k = openIdx; k < toks.length; k++) {
    if (toks[k].type === 'punc') {
      if (toks[k].value === openVal) depth++;
      else if (toks[k].value === closeVal) {
        depth--;
        if (depth === 0) return k;
      }
    }
  }
  return -1;
}

function findMatchingOpenDelim(toks, closeIdx, openVal, closeVal) {
  let depth = 0;
  for (let k = closeIdx; k >= 0; k--) {
    if (toks[k].type === 'punc') {
      if (toks[k].value === closeVal) depth++;
      else if (toks[k].value === openVal) {
        depth--;
        if (depth === 0) return k;
      }
    }
  }
  return -1;
}

function isBestEffortDiscardedSpawnTryBlock(toks, tokIdx) {
  let depth = 0;
  let tryOpen = -1;
  for (let k = tokIdx - 1; k >= 0; k--) {
    const tk = toks[k];
    if (tk.type === 'punc' && tk.value === '}') depth++;
    else if (tk.type === 'punc' && tk.value === '{') {
      if (depth === 0) {
        if (toks[k - 1]?.type === 'id' && toks[k - 1]?.value === 'try') {
          tryOpen = k;
        }
        break;
      }
      depth--;
    }
  }
  if (tryOpen < 0) return false;
  const tryClose = findMatchingDelim(toks, tryOpen, '{', '}');
  if (tryClose < 0 || toks[tryClose + 1]?.type !== 'id' || toks[tryClose + 1]?.value !== 'catch') {
    return false;
  }

  const cpBindings = extractChildProcessSpawnBindings(toks);
  if (cpBindings.direct.size === 0 && cpBindings.namespaces.size === 0) return false;

  const spawnSpans = [];
  for (let k = tryOpen + 1; k < tryClose; k++) {
    const tk = toks[k];
    if (tk.type === 'id' && BEST_EFFORT_SPAWN_FORBIDDEN_IDS.has(tk.value)) return false;
    if (tk.type === 'id' && toks[k + 1]?.value === '(') {
      let isTrustedSpawn = false;
      let callStart = k;
      if (toks[k - 1]?.value === '.' && toks[k - 2]?.type === 'id') {
        if ((tk.value === 'spawnSync' || tk.value === 'spawn') && cpBindings.namespaces.has(toks[k - 2].value)) {
          isTrustedSpawn = true;
          callStart = k - 2;
        }
      } else if (cpBindings.direct.has(tk.value)) {
        isTrustedSpawn = true;
      }
      if (isTrustedSpawn) {
        const prev = toks[callStart - 1];
        let stmtStartOk = false;
        if (prev && prev.type === 'punc' && (prev.value === '{' || prev.value === ';' || prev.value === '}')) {
          stmtStartOk = true;
        } else if (prev && prev.type === 'punc' && prev.value === ')') {
          const condOpen = findMatchingOpenDelim(toks, callStart - 1, '(', ')');
          if (condOpen > 0 && toks[condOpen - 1]?.type === 'id' && toks[condOpen - 1]?.value === 'if') {
            stmtStartOk = true;
          }
        }
        if (!stmtStartOk) return false;
        const callEnd = findMatchingDelim(toks, k + 1, '(', ')');
        if (callEnd < 0 || callEnd >= tryClose) return false;
        const after = toks[callEnd + 1];
        if (!after || after.type !== 'punc' || (after.value !== ';' && after.value !== '}')) return false;
        spawnSpans.push([k + 1, callEnd]);
      }
    }
  }
  if (spawnSpans.length === 0) return false;
  const inAnySpawnSpan = (idx) => spawnSpans.some(([open, close]) => idx > open && idx < close);
  const matchingSpawnSpan = (idx) => spawnSpans.find(([open, close]) => idx > open && idx < close) || null;

  // Reject any assignment operator inside any spawn call span (blocks `(globalThis.q = ...)` / `sink = p`)
  for (const [open, close] of spawnSpans) {
    for (let k = open + 1; k < close; k++) {
      if (toks[k].type === 'op' && ASSIGN_OPS.has(toks[k].value)) return false;
    }
  }

  const directSpan = matchingSpawnSpan(tokIdx);
  if (directSpan) {
    // Ensure tokIdx sits directly inside path.join(...) / join(...) inside the spawn args,
    // NOT nested inside an arbitrary wrapper call like `leak(path.join(...))`.
    const stack = [];
    for (let k = directSpan[0] + 1; k < tokIdx; k++) {
      const t = toks[k];
      if (t.type === 'punc' && (t.value === '(' || t.value === '[' || t.value === '{')) {
        stack.push({ ch: t.value, idx: k });
      } else if (t.type === 'punc' && (t.value === ')' || t.value === ']' || t.value === '}')) {
        stack.pop();
      }
    }
    for (const frame of stack) {
      if (frame.ch === '(') {
        const callee = toks[frame.idx - 1];
        if (!callee || callee.type !== 'id' || callee.value !== 'join') return false;
      }
    }
    return true;
  }

  // Allow block-scoped single-declarator `const <id> = ...;` inside the try block ONLY when:
  // - no extra assignment ops or depth-0 commas (multi-declarator) occur in the statement, and
  // - `<id>` is exclusively referenced in an `if (<id>)` guard and/or inside a matched discarded spawn/spawnSync call span.
  let stmtStart = tryOpen + 1;
  let d = 0;
  for (let k = tokIdx - 1; k > tryOpen; k--) {
    const t = toks[k];
    if (t.type === 'punc') {
      if (t.value === ')' || t.value === ']' || t.value === '}') d++;
      else if (t.value === '(' || t.value === '[' || t.value === '{') {
        if (d > 0) d--;
      } else if (d === 0 && t.value === ';') {
        stmtStart = k + 1;
        break;
      }
    }
  }
  if (
    toks[stmtStart]?.type !== 'id' ||
    toks[stmtStart]?.value !== 'const' ||
    toks[stmtStart + 1]?.type !== 'id' ||
    toks[stmtStart + 2]?.type !== 'op' ||
    toks[stmtStart + 2]?.value !== '=' ||
    tokIdx <= stmtStart + 2
  ) {
    return false;
  }
  const varName = toks[stmtStart + 1].value;
  let stmtEnd = -1;
  let fd = 0;
  for (let k = stmtStart + 3; k < tryClose; k++) {
    const t = toks[k];
    if (t.type === 'op' && ASSIGN_OPS.has(t.value)) return false;
    if (t.type === 'punc') {
      if (t.value === '(' || t.value === '[' || t.value === '{') fd++;
      else if (t.value === ')' || t.value === ']' || t.value === '}') fd--;
      else if (fd === 0 && t.value === ',') return false;
      else if (fd === 0 && t.value === ';') {
        stmtEnd = k;
        break;
      }
    }
  }
  if (stmtEnd < 0 || tokIdx >= stmtEnd) return false;

  let usedInSpawn = false;
  for (let k = stmtEnd + 1; k < tryClose; k++) {
    const t = toks[k];
    if (t.type !== 'id' || t.value !== varName) continue;
    if (toks[k - 1]?.type === 'punc' && toks[k - 1]?.value === '.') return false;
    if (toks[k + 1]?.type === 'op' && ASSIGN_OPS.has(toks[k + 1]?.value)) return false;
    if (inAnySpawnSpan(k)) {
      usedInSpawn = true;
      continue;
    }
    if (
      toks[k - 2]?.type === 'id' && toks[k - 2]?.value === 'if' &&
      toks[k - 1]?.type === 'punc' && toks[k - 1]?.value === '(' &&
      toks[k + 1]?.type === 'punc' && toks[k + 1]?.value === ')'
    ) {
      continue;
    }
    return false;
  }
  return usedInSpawn;
}

/**
 * Lexically analyzes one JS/MJS/CJS module without executing it:
 * - delegates token-level import/require extraction & dynamic evasion checks (.constructor, aliased createRequire/require,
 *   import(expr), eval, Function, Reflect, vm.run*, bracket evasion, unicode id escapes) to lexJsForSeal()
 * - extracts string/template/path.join literals with best-effort spawn context
 * - records readFault / lexFault / depFault so computeUpstreamCriticalSet fails closed on unreadable/unlexable/>512 KB CRITICAL files.
 */
function parseJsLexicalAndImports(rel, reader) {
  const fileRes = reader.read(rel);
  if (fileRes.fault || !fileRes.exists) {
    return {
      exists: false,
      readFault: Boolean(fileRes.fault),
      lexFault: false,
      depFault: false,
      clean: false,
      reason: (fileRes.reason || 'MISSING_SOURCE') + ':' + rel,
      resolvedDeps: [],
      strCandidates: [],
      joinedPaths: [],
      joinedPathEntries: [],
    };
  }
  const lex = lexJsForSeal(fileRes.content);
  if (!lex.ok) {
    return {
      exists: true,
      readFault: false,
      lexFault: true,
      depFault: false,
      clean: false,
      reason: 'LEX_FAIL:' + lex.reason + ':' + rel,
      resolvedDeps: [],
      strCandidates: [],
      joinedPaths: [],
      joinedPathEntries: [],
    };
  }

  const toks = lex.tokens;
  const importStrIndices = lex.importStrIndices;
  let evasionReason = lex.evasionReason ? (lex.evasionReason + ':' + rel) : '';
  const isTestFile = rel.startsWith('tests/') && rel.endsWith('.test.mjs');

  const strCandidates = [];
  const joinedPaths = [];
  const joinedPathEntries = [];
  const delimStack = [];
  for (let i = 0; i < toks.length; i++) {
    const t = toks[i];
    if (t.type === 'punc') {
      if (t.value === '(' || t.value === '[' || t.value === '{') delimStack.push(t.value);
      else if (t.value === ')' || t.value === ']' || t.value === '}') delimStack.pop();
      continue;
    }
    if (t.type === 'str' || t.type === 'tpl' || t.type === 'tpl_head' || t.type === 'tpl_mid' || t.type === 'tpl_tail') {
      if (!importStrIndices.has(i)) {
        strCandidates.push(t.value);
      }
      const inCallArgs = delimStack[delimStack.length - 1] === '(';
      const isSeqHead = !(toks[i - 1]?.value === ',' && toks[i - 2]?.type === 'str');
      if (inCallArgs && isSeqHead && t.type === 'str' && toks[i + 1]?.value === ',' && toks[i + 2]?.type === 'str') {
        const parts = [t.value];
        let m = i;
        while (toks[m + 1]?.value === ',' && toks[m + 2]?.type === 'str') {
          parts.push(toks[m + 2].value);
          m += 2;
        }
        if (parts.length >= 2) {
          const joined = parts.join('/');
          strCandidates.push(joined);
          joinedPaths.push(joined);
          joinedPathEntries.push({
            path: joined,
            bestEffortSpawn: !isTestFile && isBestEffortDiscardedSpawnTryBlock(toks, i),
          });
        }
      }
    }
  }

  const resolvedDeps = [];
  let depFault = false;
  let depFaultReason = '';
  for (const sp of lex.localSpecs) {
    const resolved = resolveRelativeModule(rel, sp, reader);
    if (resolved && resolved.fault) {
      depFault = true;
      depFaultReason = depFaultReason || ('DEP_READ_FAULT:' + resolved.reason + ':' + sp + ':' + rel);
    }
    if (!resolved || resolved.fault || !resolved.target) {
      evasionReason = evasionReason || ('UNRESOLVABLE_IMPORT:' + sp + ':' + rel);
    } else {
      resolvedDeps.push(resolved.target);
    }
  }

  return {
    exists: true,
    readFault: false,
    lexFault: false,
    depFault,
    depFaultReason,
    clean: !evasionReason,
    reason: depFaultReason || evasionReason || 'CLEAN',
    resolvedDeps: [...new Set(resolvedDeps)],
    strCandidates,
    joinedPaths,
    joinedPathEntries,
  };
}

/**
 * Upstream-Only & Exec-Root Critical Seal (R8):
 * 1. Scans all .github/workflows/*.ya?ml, .githooks/*, and project/.githooks/* files via the Base/Head reader (0 execution)
 *    for referenced (scripts|user/kit-tools|user/kit-hooks|user/skills)/...*.(mjs|cjs|js) gate scripts and seeds them as CRITICAL roots.
 * 2. Walks transitive JS/MJS/CJS relative imports from all CRITICAL roots so their helpers (e.g. scripts/script-helpers.mjs) seal CRITICAL.
 *    For dynamic path.join targets inside unclean CRITICAL files, seals them EXCEPT best-effort fire-and-forget dashboard spawns
 *    inside try/catch whose target is already an explicit HIGH bucket (e.g. loop.mjs -> board.mjs).
 * 3. Fails closed (criticalSealError = true -> classify ALL candidate files as CRITICAL) if any CRITICAL file cannot be read,
 *    cannot be lexed, is a symlink, or exceeds the 512 KB size cap.
 * Downstream MEDIUM callers that merely import a CRITICAL helper (e.g. contracts.mjs, safe-read.mjs) are NOT tainted.
 */
function computeUpstreamCriticalSet(reader) {
  const jsFiles = reader.listJsFiles();
  const execSurfaceFiles = typeof reader.listExecSurfaceFiles === 'function' ? reader.listExecSurfaceFiles() : [];
  const jsSet = new Set(jsFiles);
  const upstream = new Set();
  const queued = new Set();
  const queue = [];
  let sealFault = typeof reader.getScanFault === 'function' ? reader.getScanFault() : null;

  for (const wf of execSurfaceFiles) {
    upstream.add(wf);
    const wfRes = reader.read(wf);
    if (wfRes.fault || !wfRes.exists || typeof wfRes.content !== 'string' || wfRes.content.includes('\0')) {
      sealFault = sealFault || ('CRITICAL_EXEC_SURFACE_FAULT:' + (wfRes.reason || 'UNREADABLE_OR_NUL') + ':' + wf);
      continue;
    }
    EXEC_SCRIPT_REF_RE.lastIndex = 0;
    for (const m of wfRes.content.matchAll(EXEC_SCRIPT_REF_RE)) {
      const normRef = normalizeRelAllowDotDir(path.posix.normalize(m[1]));
      if (!normRef || normRef.startsWith('tests/')) continue;
      upstream.add(normRef);
      const refRes = reader.read(normRef);
      if (refRes.fault) {
        sealFault = sealFault || ('CRITICAL_EXEC_ROOT_FAULT:' + refRes.reason + ':' + normRef);
      } else if (refRes.exists && !queued.has(normRef)) {
        queued.add(normRef);
        queue.push(normRef);
      }
    }
  }

  for (const f of jsFiles) {
    if (f.startsWith('tests/')) continue;
    if (isCriticalManifestPath(f)) {
      upstream.add(f);
      if (!queued.has(f)) {
        queued.add(f);
        queue.push(f);
      }
    }
  }

  while (queue.length > 0) {
    const cur = queue.shift();
    const parsed = reader.parseJs(cur);
    if (parsed.readFault || !parsed.exists || parsed.lexFault || parsed.depFault) {
      sealFault = sealFault || ('CRITICAL_SEAL_FAULT:' + (parsed.reason || cur));
      continue;
    }
    const candidates = [...parsed.resolvedDeps];

    // Also seal path.join(__dirname, ..., '<tool>.mjs') targets inside CRITICAL hooks/runners that dynamically load them
    if (!parsed.clean) {
      const entries = Array.isArray(parsed.joinedPathEntries)
        ? parsed.joinedPathEntries
        : parsed.joinedPaths.map((p) => ({ path: p, bestEffortSpawn: false }));
      for (const entry of entries) {
        const nj = entry.path.replace(/\\/g, '/').trim();
        const joinCands = [];
        if (nj.startsWith('./') || nj.startsWith('../')) {
          joinCands.push(path.posix.normalize(path.posix.join(path.posix.dirname(cur), nj)));
        }
        const mKit = /(?:^|\/)(kit-tools\/[A-Za-z0-9_/-]+\.(?:mjs|cjs|js))$/.exec(nj);
        if (mKit) joinCands.push('user/' + mKit[1]);
        const mRepo = /(?:^|\/)((?:user\/kit-tools|scripts|user\/skills|project\/\.agents)\/[A-Za-z0-9_/-]+\.(?:mjs|cjs|js))$/.exec(nj);
        if (mRepo) joinCands.push(mRepo[1]);
        for (const jc of joinCands) {
          if (!isJsPath(jc) || jc.startsWith('tests/')) continue;
          // R8 Fix #1: best-effort fire-and-forget dashboard spawn of an explicit HIGH bucket (e.g. loop.mjs -> board.mjs)
          // inside try/catch with zero import/require/createRequire stays HIGH rather than UPSTREAM_OF_CRITICAL.
          if (entry.bestEffortSpawn && matchHighBucket(jc)) continue;
          if (jsSet.has(jc)) {
            candidates.push(jc);
          } else {
            const jcNorm = normalizeRelAllowDotDir(jc);
            if (jcNorm && reader.read(jcNorm).fault) {
              sealFault = sealFault || ('CRITICAL_JOINED_DEP_FAULT:' + jcNorm);
            }
          }
        }
      }
    }

    for (const dep of candidates) {
      if (dep.startsWith('tests/')) continue;
      upstream.add(dep);
      if (!queued.has(dep)) {
        queued.add(dep);
        queue.push(dep);
      }
    }
  }

  upstream.criticalSealError = Boolean(sealFault);
  upstream.errorReason = sealFault || '';
  return upstream;
}

function classifyNonTestJsOnReader(rel, surface, reader, stack = new Set()) {
  const upstreamCrit = reader.getUpstreamCriticalSet();
  if (upstreamCrit.criticalSealError) {
    return { tier: 'CRITICAL', bucket: null, reason: 'CRITICAL_SEAL_ERROR:' + upstreamCrit.errorReason };
  }
  if (isCriticalManifestPath(rel) || upstreamCrit.has(rel)) {
    return { tier: 'CRITICAL', bucket: null, reason: 'UPSTREAM_OF_CRITICAL:' + rel };
  }
  const parsed = reader.parseJs(rel);
  if (!parsed.exists || !parsed.clean) {
    return { tier: 'CRITICAL', bucket: null, reason: parsed.reason || ('UNCLEAN_JS:' + rel) };
  }

  // Walk non-Critical relative dependencies to ensure a MEDIUM/HIGH module cannot hide dynamic eval/import in a helper
  const nextStack = new Set(stack);
  nextStack.add(rel);
  for (const dep of parsed.resolvedDeps) {
    if (nextStack.has(dep)) continue;
    // Downstream import of a locked CRITICAL helper (contracts.mjs, safe-read.mjs, safe-spawn.cjs, etc.) is ALLOWED!
    if (isCriticalManifestPath(dep) || upstreamCrit.has(dep)) continue;
    const depSurf = getPathSurface(dep);
    if (!depSurf) {
      return { tier: 'CRITICAL', bucket: null, reason: 'CRITICAL_UNLISTED_DEP:' + dep };
    }
    const subRes = classifyNonTestJsOnReader(dep, depSurf, reader, nextStack);
    if (subRes.tier === 'CRITICAL' && !upstreamCrit.has(dep) && !isCriticalManifestPath(dep)) {
      return { tier: 'CRITICAL', bucket: null, reason: rel + '->' + subRes.reason };
    }
  }

  return { tier: surface.tier, bucket: surface.bucket, reason: 'STATIC_SEAL_CLEAN' };
}

function isProtectedHookOrRuleStringRef(rawStr) {
  if (typeof rawStr !== 'string' || !rawStr) return false;
  const ns = rawStr.replace(/\\/g, '/').trim();
  if (!ns || /^(?:\.\.\/)*project\/\.claude\/kit-temp\.cjs$/.test(ns) || /^(?:\.\.\/)*user\/kit-tools\/kit-temp\.cjs$/.test(ns)) {
    return false;
  }
  if (/(?:^|\/)(?:\.githooks|\.github|kit-hooks|audits)(?:\/|$)/.test(ns)) return true;
  if (/(?:^|\/)(?:project\/\.claude|\.claude)\/[A-Za-z0-9_.-]+/.test(ns)) return true;
  if (/(?:^|[\s'"/])(?:rules|standards|project\/standards)\/[A-Za-z0-9_./*-]+/.test(ns)) return true;
  if (/(?:^|\/)tests\/kit-helpers\.mjs$/.test(ns)) return true;
  if (PROTECTED_GATE_FILENAME_RE.test(ns)) return true;
  return false;
}

function classifyTestJsOnReader(rel, surface, reader) {
  const upstreamCrit = reader.getUpstreamCriticalSet();
  if (upstreamCrit.criticalSealError) {
    return { tier: 'CRITICAL', bucket: null, buckets: [], reason: 'CRITICAL_SEAL_ERROR:' + upstreamCrit.errorReason };
  }
  const parsed = reader.parseJs(rel);
  if (!parsed.exists || !parsed.clean) {
    return { tier: 'CRITICAL', bucket: null, buckets: [], reason: parsed.reason || ('UNCLEAN_TEST:' + rel) };
  }

  let maxTier = surface.kind === 'SUB_TEST_MJS' ? 'LOW' : 'MEDIUM';
  const highBuckets = new Set();
  const subjects = new Set();
  const isScaffoldSelfTest = rel === 'tests/harness.test.mjs' || rel === 'tests/kit-temp.test.mjs';

  for (const dep of parsed.resolvedDeps) {
    if (!isScaffoldSelfTest && TEST_SCAFFOLD_HELPERS.has(dep)) continue;
    subjects.add(dep);
  }

  if (surface.kind === 'TOP_TEST_MJS') {
    const stem = path.posix.basename(rel).replace(/\.test\.mjs$/, '');
    for (const dir of ['project/.claude', 'user/kit-hooks', 'user/kit-tools', 'scripts', 'tests']) {
      for (const ext of ['.mjs', '.cjs', '.js']) {
        const cand = dir + '/' + stem + ext;
        if (cand !== rel && reader.read(cand).exists) subjects.add(cand);
      }
    }
  }

  for (const s of parsed.strCandidates) {
    if (isProtectedHookOrRuleStringRef(s)) {
      return { tier: 'CRITICAL', bucket: null, buckets: [], reason: 'CRITICAL_SUBJECT_REF:' + rel };
    }
    const ns = s.replace(/\\/g, '/').trim();
    if (!ns) continue;
    if ((ns.startsWith('./') || ns.startsWith('../')) && !TEST_SCAFFOLD_HELPERS.has(path.posix.normalize(path.posix.join(path.posix.dirname(rel), ns.split('?')[0])))) {
      const joined = path.posix.normalize(path.posix.join(path.posix.dirname(rel), ns.split('?')[0]));
      if (joined && !joined.startsWith('../') && joined !== rel && !LOCKED_DOCS_SUBDIR_RE.test(joined) && reader.read(joined).exists) {
        subjects.add(joined);
      }
    }
    for (const m of ns.matchAll(/(?:^|[\s'"/])((?:user\/kit-tools|scripts|user\/skills|project\/\.agents|user\/agents|project\/_Templates|memory|docs|reports|results)\/[A-Za-z0-9_./-]+\.[A-Za-z0-9]+)(?=$|[\s'"?:])/g)) {
      const cand = m[1];
      if (LOCKED_DOCS_SUBDIR_RE.test(cand)) continue;
      if (!TEST_SCAFFOLD_HELPERS.has(cand) && (reader.read(cand).exists || isCriticalManifestPath(cand) || matchHighBucket(cand))) {
        subjects.add(cand);
      }
    }
  }

  if (surface.kind === 'TOP_TEST_MJS' && subjects.size === 0) {
    return { tier: 'CRITICAL', bucket: null, buckets: [], reason: 'TOP_TEST_WITHOUT_RESOLVED_SUBJECT:' + rel };
  }

  for (const sub of subjects) {
    if (isCriticalManifestPath(sub) || (sub.startsWith('tests/') && sub !== rel)) {
      return { tier: 'CRITICAL', bucket: null, buckets: [], reason: 'CRITICAL_TEST_SUBJECT:' + sub };
    }
    const subSurf = getPathSurface(sub);
    if (!subSurf) {
      return { tier: 'CRITICAL', bucket: null, buckets: [], reason: 'CRITICAL_UNLISTED_SUBJECT:' + sub };
    }
    let subRes;
    if (isJsPath(sub)) {
      subRes = classifyNonTestJsOnReader(sub, subSurf, reader);
    } else {
      subRes = { tier: subSurf.tier, bucket: subSurf.bucket };
    }
    if (subRes.tier === 'CRITICAL') {
      return { tier: 'CRITICAL', bucket: null, buckets: [], reason: 'CRITICAL_TEST_SUBJECT:' + sub };
    }
    if (TIER_RANK[subRes.tier] > TIER_RANK[maxTier]) {
      maxTier = subRes.tier;
    }
    if (subRes.tier === 'HIGH' && subRes.bucket) {
      highBuckets.add(subRes.bucket);
    }
  }

  const bucketArr = [...highBuckets].sort();
  return {
    tier: maxTier,
    bucket: maxTier === 'HIGH' ? (bucketArr.length === 1 ? bucketArr[0] : bucketArr.join('+')) : null,
    buckets: bucketArr,
    reason: 'SUBJECT_TEST_INHERITANCE:' + maxTier,
  };
}

function evaluateJsOnReader(norm, surface, reader) {
  if (surface.kind === 'TOP_TEST_MJS' || surface.kind === 'SUB_TEST_MJS') {
    return classifyTestJsOnReader(norm, surface, reader);
  }
  const res = classifyNonTestJsOnReader(norm, surface, reader);
  return { ...res, buckets: res.bucket ? [res.bucket] : [] };
}

function resolveDefaultGitReaders(repoDir, opts = {}) {
  if (opts._readers) return opts._readers;
  const headReader = opts.headOverlay
    ? createDiskReader(opts.baseRoot || repoDir, opts.headOverlay)
    : createDiskReader(repoDir, null);

  let baseReader = null;
  if (opts.baseRoot) {
    baseReader = createDiskReader(opts.baseRoot, null);
  } else if (repoDir && typeof opts.baseSha === 'string' && SHA40_RE.test(opts.baseSha)) {
    baseReader = createGitCommitReader(repoDir, opts.baseSha);
  } else if (repoDir && opts.skipGitBase !== true && fs.existsSync(path.join(repoDir, '.git'))) {
    const om = runGitSafe(repoDir, ['rev-parse', '--verify', '--quiet', 'refs/remotes/origin/main^{commit}']);
    if (om.status === 0 && SHA40_RE.test(String(om.stdout || '').trim())) {
      baseReader = createGitCommitReader(repoDir, String(om.stdout).trim());
    } else {
      const hd = runGitSafe(repoDir, ['rev-parse', '--verify', '--quiet', 'HEAD^{commit}']);
      if (hd.status === 0 && SHA40_RE.test(String(hd.stdout || '').trim())) {
        baseReader = createGitCommitReader(repoDir, String(hd.stdout).trim());
      }
    }
  }
  return { headReader, baseReader };
}

/**
 * R6 Trust Rails 4-Tier Classifier (classifyPath & classifyTier).
 * Default = fail-closed CRITICAL. NEVER executes target files. Scans BOTH base and head versions.
 */
export function classifyPath(rawPath, repoDir = null, opts = {}) {
  const surface = getPathSurface(rawPath);
  if (!surface) {
    return makeClassificationResult(String(rawPath), 'CRITICAL', {
      surface: 'CRITICAL_MANIFEST',
      reason: 'CRITICAL_MANIFEST_OR_UNLISTED_SURFACE',
    }, opts);
  }
  const { norm, kind } = surface;
  if (repoDir && !opts.headOverlay && hasSymlinkSegment(repoDir, norm)) {
    return makeClassificationResult(norm, 'CRITICAL', { surface: 'SYMLINK', reason: 'SYMLINK_SEGMENT' }, opts);
  }

  if (kind === 'STATIC_LOW' || kind === 'STATIC_MEDIUM' || kind === 'STATIC_HIGH') {
    if (repoDir || opts.baseRoot || opts.headOverlay) {
      const { headReader, baseReader } = resolveDefaultGitReaders(repoDir, opts);
      const headUp = headReader.getUpstreamCriticalSet();
      if (headUp.criticalSealError) {
        return makeClassificationResult(norm, 'CRITICAL', { surface: surface.surface, reason: 'HEAD_CRITICAL_SEAL_ERROR:' + headUp.errorReason }, opts);
      }
      const baseUp = baseReader ? baseReader.getUpstreamCriticalSet() : null;
      if (baseUp && baseUp.criticalSealError) {
        return makeClassificationResult(norm, 'CRITICAL', { surface: surface.surface, reason: 'BASE_CRITICAL_SEAL_ERROR:' + baseUp.errorReason }, opts);
      }
      if (headReader.read(norm).fault || (baseReader && baseReader.read(norm).fault)) {
        return makeClassificationResult(norm, 'CRITICAL', { surface: surface.surface, reason: 'UNSAFE_STATIC_BLOB' }, opts);
      }
    }
    return makeClassificationResult(norm, surface.tier, {
      bucket: surface.bucket,
      buckets: surface.bucket ? [surface.bucket] : [],
      surface: surface.surface,
      reason: 'SAFE_STATIC_' + surface.tier,
    }, opts);
  }

  if (!repoDir && !opts.baseRoot && !opts.headOverlay) {
    return makeClassificationResult(norm, 'CRITICAL', {
      surface: surface.surface,
      reason: 'MISSING_REPO_CONTEXT_FOR_JS_SEAL',
    }, opts);
  }

  const { headReader, baseReader } = resolveDefaultGitReaders(repoDir, opts);
  const headUp = headReader.getUpstreamCriticalSet();
  if (headUp.criticalSealError) {
    return makeClassificationResult(norm, 'CRITICAL', {
      surface: surface.surface,
      reason: 'HEAD_CRITICAL_SEAL_ERROR:' + headUp.errorReason,
    }, opts);
  }
  const baseUp = baseReader ? baseReader.getUpstreamCriticalSet() : null;
  if (baseUp && baseUp.criticalSealError) {
    return makeClassificationResult(norm, 'CRITICAL', {
      surface: surface.surface,
      reason: 'BASE_CRITICAL_SEAL_ERROR:' + baseUp.errorReason,
    }, opts);
  }
  const headBlob = headReader.read(norm);
  const baseBlob = baseReader ? baseReader.read(norm) : { exists: false, fault: false };

  if (headBlob.fault || baseBlob.fault) {
    return makeClassificationResult(norm, 'CRITICAL', {
      surface: surface.surface,
      reason: 'UNSAFE_OR_UNREADABLE_JS_BLOB',
    }, opts);
  }
  if (!headBlob.exists && !baseBlob.exists) {
    return makeClassificationResult(norm, 'CRITICAL', {
      surface: surface.surface,
      reason: 'MISSING_JS_SOURCE_BOTH_BASE_AND_HEAD',
    }, opts);
  }

  let finalTier = surface.tier === 'HIGH' ? 'HIGH' : (surface.kind === 'SUB_TEST_MJS' ? 'LOW' : 'MEDIUM');
  const allHighBuckets = new Set(surface.bucket ? [surface.bucket] : []);
  let reason = 'STATIC_SEAL_CLEAN';

  if (headBlob.exists) {
    const hRes = evaluateJsOnReader(norm, surface, headReader);
    if (hRes.tier === 'CRITICAL') {
      return makeClassificationResult(norm, 'CRITICAL', {
        surface: surface.surface,
        reason: 'HEAD_SEAL:' + hRes.reason,
      }, opts);
    }
    if (TIER_RANK[hRes.tier] > TIER_RANK[finalTier]) finalTier = hRes.tier;
    for (const b of hRes.buckets || []) allHighBuckets.add(b);
    reason = hRes.reason;
  }

  if (baseBlob.exists && baseReader) {
    const bRes = evaluateJsOnReader(norm, surface, baseReader);
    if (bRes.tier === 'CRITICAL') {
      return makeClassificationResult(norm, 'CRITICAL', {
        surface: surface.surface,
        reason: 'BASE_SEAL:' + bRes.reason,
      }, opts);
    }
    if (TIER_RANK[bRes.tier] > TIER_RANK[finalTier]) finalTier = bRes.tier;
    for (const b of bRes.buckets || []) allHighBuckets.add(b);
  }

  const bucketArr = [...allHighBuckets].sort();
  return makeClassificationResult(norm, finalTier, {
    bucket: finalTier === 'HIGH' ? (bucketArr.length === 1 ? bucketArr[0] : bucketArr.join('+')) : null,
    buckets: bucketArr,
    surface: surface.surface,
    reason,
  }, opts);
}

export function classifyTier(rawPath, repoDir = null, opts = {}) {
  return classifyPath(rawPath, repoDir, opts).tier;
}

export function isTier0Protected(rawPath, repoDir = null, opts = {}) {
  const res = classifyPath(rawPath, repoDir, opts);
  return !res.autonomous;
}

export function classifyPaths(paths, repoDir = null, opts = {}) {
  if (!Array.isArray(paths) || paths.length === 0) {
    return {
      tier: 'CRITICAL',
      autonomous: false,
      lowFiles: [],
      mediumFiles: [],
      highFiles: [],
      criticalFiles: [],
      gatedFiles: [],
      autonomousFiles: [],
      tier0Files: [],
      middleTierFiles: [],
      allowlistedFiles: [],
      details: [],
      reason: 'EMPTY_TOUCHED_SET',
    };
  }
  const sharedOpts = (repoDir || opts.baseRoot || opts.headOverlay)
    ? { ...opts, _readers: resolveDefaultGitReaders(repoDir, opts) }
    : opts;
  const lowFiles = [];
  const mediumFiles = [];
  const highFiles = [];
  const criticalFiles = [];
  const gatedFiles = [];
  const autonomousFiles = [];
  const details = [];
  let maxTier = 'LOW';

  for (const p of paths) {
    const s = String(p);
    const res = classifyPath(p, repoDir, sharedOpts);
    details.push(res);
    if (TIER_RANK[res.tier] > TIER_RANK[maxTier]) maxTier = res.tier;
    if (res.tier === 'LOW') lowFiles.push(s);
    else if (res.tier === 'MEDIUM') mediumFiles.push(s);
    else if (res.tier === 'HIGH') highFiles.push(s);
    else criticalFiles.push(s);

    if (res.autonomous) autonomousFiles.push(s);
    else gatedFiles.push(s);
  }

  return {
    tier: maxTier,
    autonomous: gatedFiles.length === 0,
    lowFiles,
    mediumFiles,
    highFiles,
    criticalFiles,
    gatedFiles,
    autonomousFiles,
    tier0Files: gatedFiles,
    middleTierFiles: autonomousFiles,
    allowlistedFiles: autonomousFiles,
    details,
    reason: gatedFiles.length > 0 ? 'TIER0_OWNER_REQUIRED' : ('AUTONOMOUS_' + maxTier),
  };
}

export function isPinnedCanonicalCommand(cmd) {
  const s = String(cmd || '').trim();
  if (!s || s.length > 512 || s.includes('..') || /[\r\n\x00-\x1f\x7f;&|\x60$<>]/.test(s)) return false;
  if (/\bnode(?:\.exe)?\s+(?:-e|-p|--eval|--print)\b/i.test(s)) return false;
  if (/^(?:true|false|:|exit\b|echo\b)/i.test(s)) return false;
  return /^node(?:\.exe)?\s+(?:--test\s+tests\/[A-Za-z0-9_./-]+\.test\.mjs|tests\/[A-Za-z0-9_./-]+\.test\.mjs|scripts\/(?:test-run|verify|kit|rule-map|word-check)\.mjs(?:\s+[A-Za-z0-9_./:=+-]+)*)$/i.test(s);
}

const GIT_VALUE_OPTS = new Set(['-c', '-C', '--git-dir', '--work-tree', '--namespace', '--super-prefix', '--config-env', '--attr-source', '--shallow-file']);
const GIT_OUTWARD_SUBS = new Set(['push', 'send-pack', 'send-email', 'request-pull']);
const SHELL_WRAPPERS = new Set(['env', 'command', 'builtin', 'exec', 'nohup', 'time', 'sudo', 'doas', 'timeout', 'nice', 'ionice', 'stdbuf', 'setsid', 'taskset', 'chrt', 'unbuffer']);
const ENV_VALUE_OPTS = new Set(['-u', '--unset', '-C', '--chdir', '-P', '--block-signal', '--default-signal', '--ignore-signal', '--argv0']);
const ENV_SHORT_VALS = new Set(['u', 'C', 'P', 'S']);
const TIMEOUT_VALUE_OPTS = new Set(['-s', '--signal', '-k', '--kill-after']);
const TIMEOUT_SHORT_VALS = new Set(['s', 'k']);
const SUDO_VALUE_OPTS = new Set(['-u', '-g', '-C', '-D', '-h', '-p', '-r', '-t', '-T', '-U', '--user', '--group', '--chdir', '--host', '--prompt', '--role', '--type', '--command-timeout', '--other-user', '--close-from']);
const SUDO_SHORT_VALS = new Set(['u', 'g', 'C', 'D', 'h', 'p', 'r', 't', 'T', 'U']);
const NICE_VALUE_OPTS = new Set(['-n', '--adjustment']);
const NICE_SHORT_VALS = new Set(['n']);
const IONICE_VALUE_OPTS = new Set(['-c', '-n', '-p', '-P', '-u', '--class', '--classdata']);
const IONICE_SHORT_VALS = new Set(['c', 'n', 'p', 'P', 'u']);
const STDBUF_VALUE_OPTS = new Set(['-i', '-o', '-e', '--input', '--output', '--error']);
const STDBUF_SHORT_VALS = new Set(['i', 'o', 'e']);
const TIME_VALUE_OPTS = new Set(['-o', '--output', '-f', '--format']);
const TIME_SHORT_VALS = new Set(['o', 'f']);
const EXEC_SHORT_VALS = new Set(['a']);
const TASKSET_VALUE_OPTS = new Set(['-c', '--cpu-list']);
const TASKSET_SHORT_VALS = new Set(['c']);
const XARGS_VALUE_OPTS = new Set(['-I', '-L', '-n', '-P', '-s', '-a', '-d', '-E', '--replace', '--max-lines', '--max-args', '--max-procs', '--max-chars', '--arg-file', '--delimiter', '--eof']);

function isDynamicShellToken(tok) {
  const s = String(tok || '');
  return /^\$|\$\(|\x60/.test(s);
}

function consumeShortFlagGroup(opt, valueLetters) {
  if (!opt.startsWith('-') || opt.startsWith('--') || opt.length <= 2) {
    return { needsNext: false, letter: '', attached: '' };
  }
  for (let j = 1; j < opt.length; j++) {
    const ch = opt[j];
    if (valueLetters.has(ch)) {
      if (j === opt.length - 1) return { needsNext: true, letter: ch, attached: '' };
      return { needsNext: false, letter: ch, attached: opt.slice(j + 1) };
    }
  }
  return { needsNext: false, letter: '', attached: '' };
}

function unwrapStartProcessArgs(rest) {
  const valueSkip = new Set(['-workingdirectory', '-wd', '-verb', '-windowstyle', '-credential', '-redirectstandardinput', '-redirectstandardoutput', '-redirectstandarderror']);
  let filePath = '';
  const argParts = [];
  for (let k = 0; k < rest.length; k++) {
    const w = rest[k];
    const wl = w.toLowerCase();
    if (wl === '-filepath' && k + 1 < rest.length) { filePath = rest[++k]; continue; }
    if ((wl === '-argumentlist' || wl === '-args') && k + 1 < rest.length) { argParts.push(rest[++k]); continue; }
    if (valueSkip.has(wl) && k + 1 < rest.length) { k++; continue; }
    if (w.startsWith('-')) continue;
    if (!filePath) filePath = w;
    else argParts.push(w);
  }
  return [filePath, ...argParts].filter(Boolean).join(' ');
}

function findGitDirsNoSpawn(startDir) {
  if (typeof startDir !== 'string' || !startDir.trim() || !path.isAbsolute(startDir)) return null;
  let dir = path.resolve(startDir);
  for (;;) {
    const dotGit = path.join(dir, '.git');
    let st = null;
    try {
      st = fs.lstatSync(dotGit);
    } catch (e) {
      if (e && e.code !== 'ENOENT') return { fault: true, gitDir: dotGit, commonDir: dotGit };
    }
    if (st) {
      if (st.isSymbolicLink()) return { fault: true, gitDir: dotGit, commonDir: dotGit };
      if (st.isDirectory()) return { fault: false, gitDir: dotGit, commonDir: dotGit };
      if (st.isFile()) {
        try {
          const m = /^gitdir:\s*(.+)$/m.exec(fs.readFileSync(dotGit, 'utf8'));
          if (!m) return { fault: true, gitDir: dotGit, commonDir: dotGit };
          const gitDir = path.resolve(dir, m[1].trim());
          let commonDir = gitDir;
          const cdFile = path.join(gitDir, 'commondir');
          if (fs.existsSync(cdFile)) {
            commonDir = path.resolve(gitDir, fs.readFileSync(cdFile, 'utf8').trim());
          }
          return { fault: false, gitDir, commonDir };
        } catch {
          return { fault: true, gitDir: dotGit, commonDir: dotGit };
        }
      }
      return { fault: true, gitDir: dotGit, commonDir: dotGit };
    }
    const up = path.dirname(dir);
    if (up === dir) return null;
    dir = up;
  }
}

function pathExistsOrFault(p) {
  try {
    fs.lstatSync(p);
    return true;
  } catch (e) {
    return Boolean(e && e.code !== 'ENOENT');
  }
}

export function isEnvStateGateArmed(env = process.env) {
  if (!env || typeof env !== 'object') return false;
  for (const k of ['KIT_AUTONOMOUS_FIX', 'KIT_STATE_GATE_ARMED']) {
    const v = String(env[k] ?? '').trim();
    if (v && v !== '0') return true;
  }
  return false;
}

export function isStateGateArmed(repoDir, env = process.env) {
  if (isEnvStateGateArmed(env)) return true;
  const dirs = findGitDirsNoSpawn(repoDir);
  if (!dirs) return false;
  if (dirs.fault) return true;
  for (const d of new Set([dirs.gitDir, dirs.commonDir])) {
    if (pathExistsOrFault(path.join(d, 'kit-state-gate')) || pathExistsOrFault(path.join(d, 'kit-state-gate.armed'))) {
      return true;
    }
  }
  return false;
}

export function isStateGateTamperCommand(cmd) {
  const s = String(cmd || '');
  const flat = s.replace(/['"\\\x60^]/g, '');
  if (/\bkit-state-gate(?:\.armed)?\b/i.test(flat)) return true;
  if (/(?:^|[\s/\\'"=])kit-state(?:-[a-z0-9.*?\[\]{}_-]*|[*?\[\]])/i.test(s) || /kit-state(?:-[a-z0-9.*?\[\]{}_-]*|[*?\[\]])/i.test(flat)) return true;
  if (/\b(?:unset\b|remove-item\b)[^\n;|&]*\bKIT_(?:AUTONOMOUS_FIX|STATE_GATE_ARMED)\b/i.test(flat)) return true;
  if (/(?:^|[\s;|&(])(?:-u|--unset)(?:=|\s+)\s*KIT_(?:AUTONOMOUS_FIX|STATE_GATE_ARMED)\b/i.test(flat)) return true;
  if (/(?:\$env:)?\bKIT_(?:AUTONOMOUS_FIX|STATE_GATE_ARMED)\s*=\s*(?:\$null|0|false|''|""|\s|$)/i.test(s)) return true;
  if (/(?:^|[\s;|&(])env\s+(?:-[a-zA-Z]*i[a-zA-Z]*|--ignore-environment)\b[^\n;|&]*(?:\bgit\b|\bgh\b|\bnode\b)/i.test(flat)) return true;
  return false;
}

function extractSubstitutions(raw) {
  const subs = [];
  let unclosed = false;
  let q = '';
  const s = String(raw || '');
  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    if (q === "'") {
      if (ch === "'") q = '';
      continue;
    }
    if (ch === '\\' && i + 1 < s.length) {
      i++;
      continue;
    }
    if (q === '"') {
      if (ch === '"') { q = ''; continue; }
    } else if (ch === "'" || ch === '"') {
      q = ch;
      continue;
    }
    if (ch === '\x60') {
      let j = i + 1;
      let inner = '';
      let closed = false;
      while (j < s.length) {
        if (s[j] === '\\' && j + 1 < s.length) {
          if (s[j + 1] === '\x60' || s[j + 1] === '\\' || s[j + 1] === '$') {
            inner += s[j + 1];
            j += 2;
            continue;
          }
          inner += s[j] + s[j + 1];
          j += 2;
          continue;
        }
        if (s[j] === '\x60') { closed = true; break; }
        inner += s[j++];
      }
      if (!closed) { unclosed = true; break; }
      if (inner.trim()) subs.push(inner);
      i = j;
      continue;
    }
    if ((ch === '$' || ch === '<' || ch === '>') && s[i + 1] === '(') {
      if (ch === '$' && s[i + 2] === '(') continue;
      let depth = 1;
      let j = i + 2;
      let sq = '';
      while (j < s.length && depth > 0) {
        const c = s[j];
        if (sq === "'") {
          if (c === "'") sq = '';
          j++;
          continue;
        }
        if (c === '\\' && j + 1 < s.length) { j += 2; continue; }
        if (sq === '"') {
          if (c === '"') sq = '';
          j++;
          continue;
        }
        if (c === "'" || c === '"') { sq = c; j++; continue; }
        if (c === '(') depth++;
        else if (c === ')') depth--;
        j++;
      }
      if (depth !== 0) { unclosed = true; break; }
      const inner = s.slice(i + 2, j - 1);
      if (inner.trim()) subs.push(inner);
      i = j - 1;
    }
  }
  return { subs, unclosed };
}

function splitShellSegments(raw) {
  const segs = [];
  let cur = '';
  let q = '';
  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i];
    if (q) {
      if (ch === q) q = '';
      else if (ch === '\\' && q === '"' && i + 1 < raw.length) { cur += ch + raw[++i]; continue; }
      cur += ch;
      continue;
    }
    if (ch === '"' || ch === "'") { q = ch; cur += ch; continue; }
    if (ch === ';' || ch === '\n' || ch === '\r' || ch === '|') {
      if (cur.trim()) segs.push(cur.trim());
      cur = '';
      if (ch === '|' && raw[i + 1] === '|') i++;
      continue;
    }
    if (ch === '&') {
      const prev = raw[i - 1] || '';
      const next = raw[i + 1] || '';
      if (prev === '>' || prev === '<' || next === '>') {
        cur += ch;
        continue;
      }
      if (cur.trim()) segs.push(cur.trim());
      cur = '';
      if (next === '&') i++;
      continue;
    }
    cur += ch;
  }
  if (cur.trim()) segs.push(cur.trim());
  return segs;
}

function tokenizeSegment(seg) {
  const trimmed = String(seg || '').trim().replace(/^[({&\s]+/, '').replace(/[)}\s]+$/, '');
  const toks = [];
  let cur = '';
  let q = '';
  for (let i = 0; i < trimmed.length; i++) {
    const ch = trimmed[i];
    if (q) {
      if (ch === q) q = '';
      else if (ch === '\\' && q === '"' && i + 1 < trimmed.length) cur += trimmed[++i];
      else cur += ch;
      continue;
    }
    if (ch === '"' || ch === "'") { q = ch; continue; }
    if (ch === '\\' && i + 1 < trimmed.length) { cur += trimmed[++i]; continue; }
    if (/\s/.test(ch)) {
      if (cur) { toks.push(cur); cur = ''; }
      continue;
    }
    cur += ch;
  }
  if (cur) toks.push(cur);
  return toks;
}

function programBase(tok) {
  return String(tok || '').replace(/^.*[\\/]/, '').replace(/\.(?:exe|cmd|bat|ps1)$/i, '').toLowerCase();
}

function isOutwardSegment(seg, depth = 0) {
  if (depth > 6) return true;
  const toks = tokenizeSegment(seg);
  if (toks.length === 0) return false;
  let i = 0;
  let viaXargs = false;
  let xargsHasReplace = false;
  while (i < toks.length) {
    if (toks[i] === '&' || toks[i] === '.') { i++; continue; }
    if (/^[A-Za-z_]\w*=/.test(toks[i])) { i++; continue; }
    const b = programBase(toks[i]);
    if (b === 'start-process' || b === 'saps') {
      const inner = unwrapStartProcessArgs(toks.slice(i + 1));
      return inner ? isOutwardGateCommand(inner, depth + 1) : false;
    }
    if (SHELL_WRAPPERS.has(b)) {
      i++;
      if (b === 'env') {
        while (i < toks.length) {
          const opt = toks[i];
          if (opt === '--') { i++; break; }
          if (/^[A-Za-z_]\w*=/.test(opt)) { i++; continue; }
          if (opt === '-S' || opt === '--split-string') {
            return isOutwardGateCommand(toks.slice(i + 1).join(' '), depth + 1);
          }
          if (opt.startsWith('--split-string=')) {
            const val = opt.slice('--split-string='.length);
            return isOutwardGateCommand([val, ...toks.slice(i + 1)].join(' '), depth + 1);
          }
          if (ENV_VALUE_OPTS.has(opt)) { i += 2; continue; }
          if (opt.startsWith('-')) {
            const grp = consumeShortFlagGroup(opt, ENV_SHORT_VALS);
            if (grp.letter === 'S') {
              if (grp.needsNext) return isOutwardGateCommand(toks.slice(i + 1).join(' '), depth + 1);
              return isOutwardGateCommand([grp.attached, ...toks.slice(i + 1)].join(' '), depth + 1);
            }
            i += grp.needsNext ? 2 : 1;
            continue;
          }
          break;
        }
        continue;
      }
      if (b === 'timeout') {
        while (i < toks.length) {
          const opt = toks[i];
          if (opt === '--') { i++; break; }
          if (TIMEOUT_VALUE_OPTS.has(opt)) { i += 2; continue; }
          if (opt.startsWith('-')) {
            i += consumeShortFlagGroup(opt, TIMEOUT_SHORT_VALS).needsNext ? 2 : 1;
            continue;
          }
          break;
        }
        if (i < toks.length) i++;
        continue;
      }
      if (b === 'sudo' || b === 'doas') {
        while (i < toks.length) {
          const opt = toks[i];
          if (opt === '--') { i++; break; }
          if (/^[A-Za-z_]\w*=/.test(opt)) { i++; continue; }
          if (SUDO_VALUE_OPTS.has(opt)) { i += 2; continue; }
          if (opt.startsWith('-')) {
            i += consumeShortFlagGroup(opt, SUDO_SHORT_VALS).needsNext ? 2 : 1;
            continue;
          }
          break;
        }
        continue;
      }
      if (b === 'nice') {
        while (i < toks.length) {
          const opt = toks[i];
          if (opt === '--') { i++; break; }
          if (NICE_VALUE_OPTS.has(opt)) { i += 2; continue; }
          if (opt.startsWith('-')) {
            i += consumeShortFlagGroup(opt, NICE_SHORT_VALS).needsNext ? 2 : 1;
            continue;
          }
          break;
        }
        continue;
      }
      if (b === 'ionice') {
        while (i < toks.length) {
          const opt = toks[i];
          if (opt === '--') { i++; break; }
          if (IONICE_VALUE_OPTS.has(opt)) { i += 2; continue; }
          if (opt.startsWith('-')) {
            i += consumeShortFlagGroup(opt, IONICE_SHORT_VALS).needsNext ? 2 : 1;
            continue;
          }
          break;
        }
        continue;
      }
      if (b === 'stdbuf') {
        while (i < toks.length) {
          const opt = toks[i];
          if (opt === '--') { i++; break; }
          if (STDBUF_VALUE_OPTS.has(opt)) { i += 2; continue; }
          if (opt.startsWith('-')) {
            i += consumeShortFlagGroup(opt, STDBUF_SHORT_VALS).needsNext ? 2 : 1;
            continue;
          }
          break;
        }
        continue;
      }
      if (b === 'time') {
        while (i < toks.length) {
          const opt = toks[i];
          if (opt === '--') { i++; break; }
          if (TIME_VALUE_OPTS.has(opt)) { i += 2; continue; }
          if (opt.startsWith('-')) {
            i += consumeShortFlagGroup(opt, TIME_SHORT_VALS).needsNext ? 2 : 1;
            continue;
          }
          break;
        }
        continue;
      }
      if (b === 'exec') {
        while (i < toks.length) {
          const opt = toks[i];
          if (opt === '--') { i++; break; }
          if (opt === '-a') { i += 2; continue; }
          if (opt.startsWith('-')) {
            i += consumeShortFlagGroup(opt, EXEC_SHORT_VALS).needsNext ? 2 : 1;
            continue;
          }
          break;
        }
        continue;
      }
      if (b === 'taskset') {
        let hadCpuList = false;
        while (i < toks.length) {
          const opt = toks[i];
          if (opt === '--') { i++; break; }
          if (TASKSET_VALUE_OPTS.has(opt)) { hadCpuList = true; i += 2; continue; }
          if (opt.startsWith('-')) {
            const grp = consumeShortFlagGroup(opt, TASKSET_SHORT_VALS);
            if (grp.letter === 'c') hadCpuList = true;
            i += grp.needsNext ? 2 : 1;
            continue;
          }
          break;
        }
        if (!hadCpuList && i < toks.length) i++;
        continue;
      }
      if (b === 'chrt') {
        while (i < toks.length) {
          const opt = toks[i];
          if (opt === '--') { i++; break; }
          if (opt.startsWith('-')) { i++; continue; }
          break;
        }
        if (i < toks.length) i++;
        continue;
      }
      while (i < toks.length) {
        const opt = toks[i];
        if (opt === '--') { i++; break; }
        if (opt.startsWith('-') || /^[A-Za-z_]\w*=/.test(opt)) { i++; continue; }
        break;
      }
      continue;
    }
    if (b === 'xargs') {
      viaXargs = true;
      i++;
      while (i < toks.length && toks[i].startsWith('-')) {
        const opt = toks[i];
        if (opt === '--') { i++; break; }
        if (/^(?:-[A-Za-z0-9]*[Ii]|--replace(?:=|$))/.test(opt)) xargsHasReplace = true;
        if (XARGS_VALUE_OPTS.has(opt)) { i += 2; continue; }
        i++;
      }
      continue;
    }
    if (b === 'eval' || b === 'invoke-expression' || b === 'iex') {
      const innerRaw = toks.slice(i + 1).join(' ');
      if (!innerRaw.trim()) return false;
      if (/\$[A-Za-z_{]/.test(seg)) return true;
      return isOutwardGateCommand(innerRaw, depth + 1);
    }
    if ((b === 'bash' || b === 'sh' || b === 'zsh' || b === 'dash' || b === 'ksh' || b === 'pwsh' || b === 'powershell') && i + 2 < toks.length) {
      const f = toks[i + 1].toLowerCase();
      if (f === '-c' || f === '-lc' || f === '-command') {
        return isOutwardGateCommand(toks.slice(i + 2).join(' '), depth + 1);
      }
    }
    if (b === 'cmd' && i + 2 < toks.length && /^\/[ck]$/i.test(toks[i + 1])) {
      return isOutwardGateCommand(toks.slice(i + 2).join(' '), depth + 1);
    }
    break;
  }
  if (i >= toks.length) return false;
  if (isDynamicShellToken(toks[i])) return true;
  const prog = programBase(toks[i]);
  const rest = toks.slice(i + 1);

  if (viaXargs) {
    if (/^(?:sh|bash|zsh|dash|ksh|cmd|pwsh|powershell|eval|iex|invoke-expression)$/.test(prog)) return true;
    if ((prog === 'git' || prog === 'gh' || prog === 'node') && (xargsHasReplace || rest.length === 0)) return true;
    if (prog === 'node' && !rest.some((x) => !x.startsWith('-'))) return true;
  }

  if (prog === 'git') {
    let k = 0;
    while (k < rest.length) {
      const a = rest[k];
      if (a === '-c') {
        if (/^(?:alias|remote|url|core\.hookspath)\b/i.test(String(rest[k + 1] || ''))) return true;
        k += 2;
        continue;
      }
      if (/^-c/i.test(a) && a.length > 2) {
        if (/^-c(?:alias|remote|url|core\.hookspath)\b/i.test(a)) return true;
        k += 1;
        continue;
      }
      if (a.startsWith('--') && a.includes('=')) { k += 1; continue; }
      if (GIT_VALUE_OPTS.has(a)) { k += 2; continue; }
      if (a.startsWith('-')) { k += 1; continue; }
      break;
    }
    const rawSub = String(rest[k] || '');
    if (isDynamicShellToken(rawSub)) return true;
    const sub = rawSub.toLowerCase();
    const subArgs = rest.slice(k + 1);
    if (viaXargs && (!sub || sub === 'config' || sub === 'remote' || sub === 'branch')) return true;
    if (GIT_OUTWARD_SUBS.has(sub)) return true;
    if ((sub === 'lfs' || sub === 'subtree') && String(subArgs[0] || '').toLowerCase() === 'push') return true;
    if (sub === 'update-ref' || sub === 'replace') return true;
    if (sub === 'config' && subArgs.some((x) => /(?:^|\.)alias\.|^remote\.|^url\.|^core\.hookspath$/i.test(x))) return true;
    if (sub === 'remote' && /^(?:set-url|add|remove|rm|rename)$/i.test(String(subArgs[0] || ''))) return true;
    if (sub === 'branch' && subArgs.some((x) => /^-(?:f|M|D|-force)$/.test(x)) && subArgs.some((x) => /^(?:main|master|origin\/main)$/i.test(x))) return true;
    return false;
  }

  if (prog === 'gh') {
    let k = 0;
    while (k < rest.length) {
      const a = rest[k];
      if (a === '-R' || a === '--repo' || a === '--hostname') { k += 2; continue; }
      if (/^--(?:repo|hostname)=/.test(a)) { k += 1; continue; }
      break;
    }
    const rawSub = String(rest[k] || '');
    const rawAct = String(rest[k + 1] || '');
    if (isDynamicShellToken(rawSub) || isDynamicShellToken(rawAct)) return true;
    const sub = rawSub.toLowerCase();
    const act = rawAct.toLowerCase();
    if (viaXargs && (!sub || (sub === 'pr' && !act) || sub === 'release' || sub === 'api')) return true;
    if (sub === 'alias' && /^(?:set|import|delete)$/i.test(act)) return true;
    if (sub === 'pr' && /^(?:create|merge|ready|edit|reopen|comment|review|close)$/.test(act)) return true;
    if (sub === 'release' && !/^(?:list|view|download)$/.test(act)) return true;
    if (sub === 'api') {
      for (let m = k + 1; m < rest.length; m++) {
        const w = rest[m];
        const wl = w.toLowerCase();
        if (w === '-X' || wl === '--method') {
          const verb = String(rest[m + 1] || '').toUpperCase();
          if (verb !== 'GET' && verb !== 'HEAD') return true;
          m++;
          continue;
        }
        if (/^-X.+/.test(w) && !/^-X(?:GET|HEAD)$/i.test(w)) return true;
        if (/^--method=/i.test(w) && !/^--method=(?:GET|HEAD)$/i.test(w)) return true;
        if (/^(?:-f|-F|--field|--raw-field|--input)(?:=|$)/.test(w)) return true;
        if (/\/(?:merge|pulls|releases)(?:\/|$|\?)/i.test(w)) return true;
      }
      return false;
    }
    return false;
  }

  if (prog === 'node') {
    const joined = rest.join(' ');
    if (/(?:^|[\s\\/])merge-gate\.mjs(?:\s|$)/i.test(joined)) return true;
    if (/(?:^|[\s\\/])release-check\.mjs(?:\s|$)/i.test(joined)) return true;
    return false;
  }

  return false;
}

export function isOutwardGateCommand(cmd, depth = 0) {
  if (depth > 6) return true;
  const s = String(cmd || '').trim();
  if (!s) return false;
  const { subs, unclosed } = extractSubstitutions(s);
  if (unclosed) return true;
  for (const sub of subs) {
    if (isOutwardGateCommand(sub, depth + 1)) return true;
  }
  for (const seg of splitShellSegments(s)) {
    if (isOutwardSegment(seg, depth)) return true;
  }
  return false;
}

export function resolveGitDir(repoDir) {
  const r = runGitSafe(repoDir, ['rev-parse', '--path-format=absolute', '--git-common-dir']);
  if (r.status !== 0) return null;
  const gd = String(r.stdout || '').trim();
  if (!gd || !path.isAbsolute(gd)) return null;
  try {
    const st = fs.lstatSync(gd);
    if (st.isSymbolicLink() || !st.isDirectory()) return null;
  } catch {
    return null;
  }
  return gd;
}

function queryRemoteMainSha(repoDir, target) {
  if (typeof target !== 'string' || !target.trim() || target.startsWith('-') || /[\x00-\x1f\x7f]/.test(target)) {
    return { ok: false, reason: 'UNSAFE_REMOTE_TARGET' };
  }
  const lsRes = runGitSafe(repoDir, ['ls-remote', '--end-of-options', target.trim(), 'refs/heads/main']);
  if (lsRes.status !== 0) {
    return { ok: false, reason: 'REMOTE_MAIN_LS_REMOTE_FAILED' };
  }
  let sha = '';
  for (const line of String(lsRes.stdout || '').split(/\r?\n/)) {
    const parts = line.trim().split(/\s+/);
    if (parts.length >= 2 && parts[1] === 'refs/heads/main') {
      sha = parts[0].toLowerCase();
      break;
    }
  }
  if (!SHA40_RE.test(sha)) {
    return { ok: false, reason: 'REMOTE_MAIN_REF_MISSING' };
  }
  if (runGitSafe(repoDir, ['cat-file', '-e', sha + '^{commit}']).status !== 0) {
    return { ok: false, reason: 'REMOTE_MAIN_COMMIT_NOT_FETCHED' };
  }
  return { ok: true, remoteMainSha: sha };
}

/**
 * Live remote main SHA resolution (Pattern-Break R3, kills P1-1):
 * Queries git ls-remote <remoteUrl || origin> refs/heads/main directly.
 * NEVER trusts spoofable local refs/remotes/origin/main, local refs/heads/main, or config.baseSha.
 * Fails closed whenever remote refs/heads/main cannot be resolved.
 */
export function resolveLiveBaseSha(repoDir, opts = {}) {
  const brRes = runGitSafe(repoDir, ['symbolic-ref', '--short', 'HEAD']);
  const branch = brRes.status === 0 ? String(brRes.stdout || '').trim() : '';
  if (!branch || branch === 'HEAD') {
    return { ok: false, reason: 'DETACHED_HEAD' };
  }
  const headRes = runGitSafe(repoDir, ['rev-parse', '--verify', 'HEAD^{commit}']);
  const headSha = headRes.status === 0 ? String(headRes.stdout || '').trim().toLowerCase() : '';
  if (!SHA40_RE.test(headSha)) {
    return { ok: false, reason: 'INVALID_HEAD_SHA' };
  }

  if (opts.pushedLocalSha) {
    const pushed = String(opts.pushedLocalSha).trim().toLowerCase();
    if (!SHA40_RE.test(pushed) || pushed !== headSha) {
      return { ok: false, reason: 'PUSH_SHA_MISMATCH_HEAD' };
    }
  }

  if (opts.requireCleanHead) {
    const unstaged = runGitSafe(repoDir, ['diff', '--no-renames', '--name-only', '-z', headSha]);
    const staged = runGitSafe(repoDir, ['diff', '--no-renames', '--cached', '--name-only', '-z', headSha]);
    const untracked = runGitSafe(repoDir, ['ls-files', '--others', '--exclude-standard', '-z']);
    if (
      unstaged.status !== 0
      || staged.status !== 0
      || untracked.status !== 0
      || String(unstaged.stdout || '').replace(/\0/g, '').trim()
      || String(staged.stdout || '').replace(/\0/g, '').trim()
      || String(untracked.stdout || '').replace(/\0/g, '').trim()
    ) {
      return { ok: false, reason: 'DIRTY_WORKTREE_DURING_PUSH' };
    }
  }

  const remoteName = typeof opts.remoteName === 'string' && opts.remoteName.trim() ? opts.remoteName.trim() : 'origin';
  const remoteUrl = typeof opts.remoteUrl === 'string' && opts.remoteUrl.trim() ? opts.remoteUrl.trim() : '';
  const primaryTarget = remoteUrl || remoteName;
  const primaryRes = queryRemoteMainSha(repoDir, primaryTarget);
  if (!primaryRes.ok) {
    return { ok: false, reason: primaryRes.reason };
  }

  // If pushing to a non-origin destination while origin is configured, also enforce origin's remote main
  if (remoteName !== 'origin') {
    const origCfg = runGitSafe(repoDir, ['config', '--get', 'remote.origin.url']);
    const origUrl = origCfg.status === 0 ? String(origCfg.stdout || '').trim() : '';
    if (origUrl && origUrl !== primaryTarget) {
      const origRes = queryRemoteMainSha(repoDir, origUrl);
      if (!origRes.ok || origRes.remoteMainSha !== primaryRes.remoteMainSha) {
        return { ok: false, reason: 'NON_ORIGIN_REMOTE_MISMATCH' };
      }
    }
  }

  const mbRes = runGitSafe(repoDir, ['merge-base', primaryRes.remoteMainSha, headSha]);
  const baseSha = mbRes.status === 0 ? String(mbRes.stdout || '').trim().toLowerCase() : '';
  if (!SHA40_RE.test(baseSha)) {
    return { ok: false, reason: 'MERGE_BASE_FAILED' };
  }
  return { ok: true, branch, remoteMainSha: primaryRes.remoteMainSha, baseSha, headSha };
}

export function deriveTouchedFiles(repoDir, baseSha, targetSha = 'HEAD') {
  if (!SHA40_RE.test(String(baseSha || ''))) {
    return { ok: false, reason: 'INVALID_BASE_SHA', files: [] };
  }
  if (runGitSafe(repoDir, ['rev-parse', '--verify', baseSha + '^{commit}']).status !== 0) {
    return { ok: false, reason: 'UNKNOWN_BASE_SHA', files: [] };
  }
  const files = new Set();
  const addZ = (res) => {
    if (res.status !== 0) return false;
    for (const entry of String(res.stdout || '').split('\0')) {
      const cleaned = entry.replace(/^[\r\n]+|[\r\n]+$/g, '');
      if (cleaned) files.add(cleaned);
    }
    return true;
  };
  if (!addZ(runGitSafe(repoDir, ['log', '--format=', '--name-only', '--no-renames', '-z', baseSha + '..' + targetSha]))) {
    return { ok: false, reason: 'GIT_LOG_RANGE_FAILED', files: [] };
  }
  if (!addZ(runGitSafe(repoDir, ['diff', '--no-renames', '--name-only', '-z', baseSha, targetSha]))) {
    return { ok: false, reason: 'GIT_DIFF_RANGE_FAILED', files: [] };
  }
  if (!addZ(runGitSafe(repoDir, ['diff', '--no-renames', '--name-only', '-z', baseSha]))) {
    return { ok: false, reason: 'GIT_DIFF_FAILED', files: [] };
  }
  if (!addZ(runGitSafe(repoDir, ['diff', '--no-renames', '--cached', '--name-only', '-z', baseSha]))) {
    return { ok: false, reason: 'GIT_DIFF_CACHED_FAILED', files: [] };
  }
  if (!addZ(runGitSafe(repoDir, ['ls-files', '--others', '--exclude-standard', '-z']))) {
    return { ok: false, reason: 'GIT_UNTRACKED_FAILED', files: [] };
  }
  return { ok: true, files: [...files].sort() };
}

export function liveTreeFingerprint(repoDir, baseSha, touchedFiles) {
  const h = crypto.createHash('sha256');
  h.update('kit-state-gate-tree/v2\0' + String(baseSha || '').toLowerCase() + '\0');
  const sorted = [...(touchedFiles || [])].sort();
  for (const rel of sorted) {
    const norm = normalizeSafeRelPath(rel);
    if (!norm || hasSymlinkSegment(repoDir, norm)) {
      return { ok: false, reason: 'UNSAFE_TOUCHED_PATH', path: rel };
    }
    const abs = path.join(repoDir, norm);
    h.update(norm + '\0');
    if (fs.existsSync(abs)) {
      const st = fs.lstatSync(abs);
      if (st.isSymbolicLink() || !st.isFile()) {
        return { ok: false, reason: 'NON_REGULAR_TOUCHED_FILE', path: rel };
      }
      const fh = crypto.createHash('sha256').update(fs.readFileSync(abs)).digest('hex');
      h.update('PRESENT:' + fh + '\0');
    } else {
      h.update('DELETED\0');
    }
  }
  return { ok: true, fingerprint: h.digest('hex') };
}

export function signStage6Receipt(payload, keyHex) {
  const clean = { ...payload };
  delete clean.hmac;
  const hmac = crypto.createHmac('sha256', Buffer.from(String(keyHex), 'utf8'))
    .update(canonicalJson(clean), 'utf8')
    .digest('hex');
  return { ...clean, hmac };
}

function verifyStage6Hmac(row, keyHex) {
  if (!row || typeof row.hmac !== 'string' || !SHA64_RE.test(row.hmac)) return false;
  if (!SHA64_RE.test(String(keyHex || ''))) return false;
  const expected = signStage6Receipt(row, keyHex).hmac;
  const a = Buffer.from(row.hmac.toLowerCase(), 'hex');
  const b = Buffer.from(expected.toLowerCase(), 'hex');
  return a.length === 32 && b.length === 32 && crypto.timingSafeEqual(a, b);
}

function isInsideTmpOutsideRepo(isoPath, repoDir) {
  if (typeof isoPath !== 'string' || !path.isAbsolute(isoPath)) return false;
  const fold = (p) => (process.platform === 'win32' ? p.toLowerCase() : p);
  const isoRes = fold(path.resolve(isoPath));
  const tmpRes = fold(path.resolve(os.tmpdir()));
  const repoRes = fold(path.resolve(repoDir));
  const relTmp = path.relative(tmpRes, isoRes);
  if (relTmp === '' || relTmp === '..' || relTmp.startsWith('..' + path.sep) || path.isAbsolute(relTmp)) return false;
  const relRepo = path.relative(repoRes, isoRes);
  if (relRepo === '' || (!(relRepo === '..' || relRepo.startsWith('..' + path.sep)) && !path.isAbsolute(relRepo))) return false;
  return true;
}

function stateGateRecordName(dir) {
  let resolved = path.resolve(dir);
  try { resolved = fs.realpathSync.native(resolved); } catch { /* fallback to resolved */ }
  const full = process.platform === 'win32' ? resolved.toLowerCase() : resolved;
  const h = crypto.createHash('sha256').update(full).digest('hex').slice(0, 10);
  return `${full.replace(/[^A-Za-z0-9]/g, '-').slice(0, 100)}-${h}`;
}

function isPathInsideDir(child, parent) {
  const rel = path.relative(path.resolve(parent), path.resolve(child));
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

export function s6HmacKeyPath(repoDir, opts = {}) {
  const env = (opts && opts.env) || process.env;
  const rawHome = (opts && typeof opts.claudeHome === 'string' && opts.claudeHome.trim())
    ? opts.claudeHome.trim()
    : (env.KIT_CLAUDE_HOME || env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), '.claude'));
  if (!path.isAbsolute(rawHome) || /(?:^|[\\/])\.\.(?:[\\/]|$)/.test(rawHome)) return null;
  const absHome = path.resolve(rawHome);
  const guardDir = path.join(absHome, 'kit-guard');
  const recDir = path.join(guardDir, stateGateRecordName(repoDir));
  return path.join(recDir, 's6-hmac.key');
}

export function verifySevenStageGate(repoDir, opts = {}) {
  if (typeof repoDir !== 'string' || !repoDir.trim() || !path.isAbsolute(repoDir)) {
    return { decision: 'DENY', gateOpen: false, reason: 'INVALID_REPO_DIR' };
  }
  const gitDir = resolveGitDir(repoDir);
  if (!gitDir) return { decision: 'DENY', gateOpen: false, reason: 'NOT_A_GIT_REPO' };

  const liveBase = resolveLiveBaseSha(repoDir, opts);
  if (!liveBase.ok) {
    return { decision: 'DENY', gateOpen: false, reason: liveBase.reason };
  }
  const baseSha = liveBase.baseSha;

  const derived = deriveTouchedFiles(repoDir, baseSha, liveBase.headSha);
  if (!derived.ok) return { decision: 'DENY', gateOpen: false, reason: derived.reason };

  const cls = classifyPaths(derived.files, repoDir, { baseSha, promotedHighBuckets: opts.promotedHighBuckets });
  if (!cls.autonomous || cls.gatedFiles.length > 0) {
    return {
      decision: 'DENY',
      gateOpen: false,
      tier: cls.tier,
      reason: 'TIER0_OWNER_REQUIRED',
      gatedFiles: cls.gatedFiles,
      criticalFiles: cls.criticalFiles,
      highFiles: cls.highFiles,
      mediumFiles: cls.mediumFiles,
      lowFiles: cls.lowFiles,
      autonomousFiles: cls.autonomousFiles,
      tier0Files: cls.tier0Files,
      middleTierFiles: cls.middleTierFiles,
      allowlistedFiles: cls.allowlistedFiles,
    };
  }

  const gateDir = path.join(gitDir, 'kit-state-gate');
  let gdSt;
  try {
    gdSt = fs.lstatSync(gateDir);
  } catch {
    return { decision: 'DENY', gateOpen: false, reason: 'MISSING_STATE_GATE_DIR' };
  }
  if (gdSt.isSymbolicLink() || !gdSt.isDirectory()) {
    return { decision: 'DENY', gateOpen: false, reason: 'SYMLINK_STATE_GATE_DIR' };
  }

  let config;
  let keyHex;
  let rows;
  try {
    config = JSON.parse(readRegularFileSafe(path.join(gateDir, 'config.json'), 64 * 1024).toString('utf8'));
    if (fs.lstatSync(path.join(gateDir, 's6-hmac.key'), { throwIfNoEntry: false })) {
      return { decision: 'DENY', gateOpen: false, reason: 'KEY_INSIDE_REPO_FORBIDDEN' };
    }
    const keyFile = s6HmacKeyPath(repoDir, opts);
    if (!keyFile) {
      return { decision: 'DENY', gateOpen: false, reason: 'INVALID_S6_KEY_PATH' };
    }
    if (isPathInsideDir(keyFile, repoDir) || isPathInsideDir(keyFile, gitDir)) {
      return { decision: 'DENY', gateOpen: false, reason: 'KEY_INSIDE_REPO_FORBIDDEN' };
    }
    const guardDir = path.dirname(path.dirname(keyFile));
    const recDir = path.dirname(keyFile);
    const guardSt = fs.lstatSync(guardDir, { throwIfNoEntry: false });
    const recSt = fs.lstatSync(recDir, { throwIfNoEntry: false });
    if (!guardSt || guardSt.isSymbolicLink() || !guardSt.isDirectory() || !recSt || recSt.isSymbolicLink() || !recSt.isDirectory()) {
      return { decision: 'DENY', gateOpen: false, reason: 'S6_KEY_DIR_UNSAFE_OR_MISSING' };
    }
    keyHex = readRegularFileSafe(keyFile, 1024).toString('utf8').trim();
    const rawLedger = readRegularFileSafe(path.join(gateDir, 'ledger.jsonl'), 512 * 1024).toString('utf8');
    rows = rawLedger.split(/\r?\n/).filter(Boolean).map((l) => JSON.parse(l));
  } catch (err) {
    return { decision: 'DENY', gateOpen: false, reason: 'STATE_GATE_READ_ERROR:' + err.message };
  }

  const builderFamily = String((config && config.builderFamily) || '').trim().toLowerCase();
  if (!VALID_FAMILIES.includes(builderFamily) || !SHA64_RE.test(keyHex)) {
    return { decision: 'DENY', gateOpen: false, reason: 'INVALID_CONFIG_OR_KEY' };
  }

  const fpRes = liveTreeFingerprint(repoDir, baseSha, derived.files);
  if (!fpRes.ok) return { decision: 'DENY', gateOpen: false, reason: fpRes.reason };
  const liveFp = fpRes.fingerprint;

  const byStage = new Map();
  let lastIdx = -1;
  for (const row of rows) {
    if (!row || typeof row !== 'object' || typeof row.stage !== 'string') {
      return { decision: 'DENY', gateOpen: false, reason: 'MALFORMED_LEDGER_ROW' };
    }
    const idx = STAGE_ORDER.indexOf(row.stage);
    if (idx < 0) return { decision: 'DENY', gateOpen: false, reason: 'UNKNOWN_STAGE:' + row.stage };
    if (idx < lastIdx) return { decision: 'DENY', gateOpen: false, reason: 'OUT_OF_ORDER_STAGE:' + row.stage };
    if (idx > lastIdx + 1) return { decision: 'DENY', gateOpen: false, reason: 'SKIPPED_STAGE_BEFORE:' + row.stage };
    lastIdx = idx;
    byStage.set(row.stage, row);
  }
  for (const st of STAGE_ORDER) {
    if (!byStage.has(st)) return { decision: 'DENY', gateOpen: false, reason: 'MISSING_' + st };
  }

  const s1 = byStage.get('S1:ISSUE');
  if (!isPinnedCanonicalCommand(s1.command) || typeof s1.exitCode !== 'number' || s1.exitCode === 0) {
    return { decision: 'DENY', gateOpen: false, reason: 'S1_INVALID_RED_REPRO' };
  }
  if (!SHA64_RE.test(String(s1.treeFingerprint || '')) || s1.treeFingerprint === liveFp) {
    return { decision: 'DENY', gateOpen: false, reason: 'S1_NOT_PRE_FIX_TREE' };
  }

  const s2 = byStage.get('S2:ROOT_CAUSE');
  if (typeof s2.liveStateDump !== 'string' || !s2.liveStateDump.trim() || !FILE_LINE_RE.test(String(s2.rootCauseAnchor || '')) || s2.guesses !== 0) {
    return { decision: 'DENY', gateOpen: false, reason: 'S2_INVALID_ROOT_CAUSE' };
  }

  const s3 = byStage.get('S3:SCOPED_FIX');
  if (!Array.isArray(s3.files) || s3.files.length === 0) {
    return { decision: 'DENY', gateOpen: false, reason: 'S3_MISSING_FILES' };
  }
  const s3Set = new Set(s3.files);
  for (const f of derived.files) {
    if (!s3Set.has(f)) return { decision: 'DENY', gateOpen: false, reason: 'S3_UNDECLARED_FILE:' + f };
  }

  const s4 = byStage.get('S4:TESTS_CI_PARITY');
  if (!isPinnedCanonicalCommand(s4.command) || s4.exitCode !== 0 || s4.treeFingerprint !== liveFp) {
    return { decision: 'DENY', gateOpen: false, reason: 'S4_PARITY_FAILED_OR_STALE' };
  }

  const s5 = byStage.get('S5:REAL_BASE_SIM');
  if (
    s5.mockOnly !== false
    || s5.exitCode !== 0
    || s5.cleanedUp !== true
    || String(s5.baseSha || '').toLowerCase() !== baseSha
    || s5.treeFingerprint !== liveFp
    || !isInsideTmpOutsideRepo(s5.isolatedCopyPath, repoDir)
  ) {
    return { decision: 'DENY', gateOpen: false, reason: 'S5_SIM_INVALID_OR_STALE' };
  }

  const s6 = byStage.get('S6:BLIND_XFAM_AUDIT');
  const audFam = String(s6.auditorFamily || '').trim().toLowerCase();
  if (
    s6.zeroContext !== true
    || s6.verdict !== 'PASS'
    || !VALID_FAMILIES.includes(audFam)
    || audFam === builderFamily
    || String(s6.baseSha || '').toLowerCase() !== baseSha
    || s6.treeFingerprint !== liveFp
    || !verifyStage6Hmac(s6, keyHex)
  ) {
    return { decision: 'DENY', gateOpen: false, reason: 'S6_AUDIT_INVALID_OR_SAME_FAMILY' };
  }

  const s7 = byStage.get('S7:ZERO_CONFLICT');
  if (s7.exitCode !== 0 || s7.conflicts !== 0 || s7.treeFingerprint !== liveFp) {
    return { decision: 'DENY', gateOpen: false, reason: 'S7_CONFLICT_OR_STALE' };
  }
  const liveDiffCheck = runGitSafe(repoDir, ['diff', '--check', baseSha]);
  if (liveDiffCheck.status !== 0) {
    return { decision: 'DENY', gateOpen: false, reason: 'S7_LIVE_DIFF_CHECK_FAILED' };
  }

  return {
    decision: 'GATE_OPEN',
    gateOpen: true,
    tier: cls.tier,
    baseSha,
    remoteMainSha: liveBase.remoteMainSha,
    treeFingerprint: liveFp,
    touchedFiles: derived.files,
    popupsRequired: 0,
  };
}

export function evaluatePrePush(repoDir, stdinText, opts = {}) {
  const lines = String(stdinText || '').split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  if (lines.length === 0) {
    return { decision: 'DENY', gateOpen: false, reason: 'EMPTY_PRE_PUSH_REFS' };
  }
  let lastRes = null;
  for (const line of lines) {
    const parts = line.split(/\s+/);
    if (parts.length !== 4) {
      return { decision: 'DENY', gateOpen: false, reason: 'MALFORMED_PRE_PUSH_STDIN' };
    }
    const [lref, lsha, rref, rsha] = parts;
    if (!SHA40_RE.test(lsha) || !SHA40_RE.test(rsha) || !rref.startsWith('refs/') || lref.startsWith('-') || rref.startsWith('-')) {
      return { decision: 'DENY', gateOpen: false, reason: 'MALFORMED_PRE_PUSH_STDIN' };
    }
    if (ZERO_SHA_RE.test(lsha)) {
      return { decision: 'DENY', gateOpen: false, reason: 'REF_DELETE_BLOCKED' };
    }
    if (rref === 'refs/heads/main' || rref === 'refs/heads/master' || rref.startsWith('refs/tags/')) {
      return { decision: 'DENY', gateOpen: false, reason: 'PROTECTED_REMOTE_REF' };
    }
    lastRes = verifySevenStageGate(repoDir, {
      remoteName: opts.remoteName || 'origin',
      remoteUrl: opts.remoteUrl || '',
      pushedLocalSha: lsha,
      requireCleanHead: true,
      promotedHighBuckets: opts.promotedHighBuckets,
    });
    if (lastRes.decision !== 'GATE_OPEN') return lastRes;
  }
  return lastRes || { decision: 'DENY', gateOpen: false, reason: 'EMPTY_PRE_PUSH_REFS' };
}

export function validatePatchBundle(patchPath, repoDir, opts = {}) {
  if (typeof patchPath !== 'string' || !patchPath.trim()) {
    return { ok: false, reason: 'INVALID_PATCH_PATH' };
  }
  const relPatch = path.basename(patchPath);
  if (!SAFE_PATCH_BASENAME_RE.test(relPatch) || relPatch.startsWith('-')) {
    return { ok: false, reason: 'UNSAFE_PATCH_BASENAME' };
  }
  let rawBuf;
  try {
    rawBuf = readRegularFileSafe(patchPath, 8 * 1024 * 1024);
  } catch (err) {
    return { ok: false, reason: 'UNSAFE_PATCH_FILE:' + err.message };
  }
  const sha256 = crypto.createHash('sha256').update(rawBuf).digest('hex');
  if (opts.expectedSha256) {
    if (!SHA64_RE.test(String(opts.expectedSha256)) || sha256 !== String(opts.expectedSha256).toLowerCase()) {
      return { ok: false, reason: 'SHA256_MISMATCH', sha256 };
    }
  }
  const text = rawBuf.toString('utf8');
  if (!text.trim()) return { ok: false, reason: 'EMPTY_PATCH', sha256 };
  if (/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/.test(text)) {
    return { ok: false, reason: 'CONTROL_CHAR_IN_PATCH', sha256 };
  }

  const lines = text.split(/\r?\n/);
  for (const line of lines) {
    if (/^(?:GIT binary patch|Binary files\s)/.test(line)) {
      return { ok: false, reason: 'BINARY_PATCH_REJECTED', sha256 };
    }
    if (/^(?:new file mode|deleted file mode|old mode|new mode)\s+120000\b/.test(line) || /^index\s+[0-9a-f]+\.\.[0-9a-f]+\s+120000\b/.test(line)) {
      return { ok: false, reason: 'SYMLINK_120000_REJECTED', sha256 };
    }
    if (/^(?:diff --git|--- |\+\+\+ |rename from |rename to |copy from |copy to )/.test(line)) {
      if (line.includes('"')) {
        return { ok: false, reason: 'C_QUOTED_PATH_REJECTED', sha256 };
      }
      if (line.startsWith('diff --git ')) {
        const m = /^diff --git a\/(\S+) b\/(\S+)$/.exec(line);
        if (!m || !normalizeSafeRelPath(m[1]) || !normalizeSafeRelPath(m[2])) {
          return { ok: false, reason: 'P1_OR_PATH_SMUGGLING_REJECTED', sha256 };
        }
      } else if (line.startsWith('--- ')) {
        const rhs = line.slice(4).split('\t')[0];
        if (rhs !== '/dev/null' && (!rhs.startsWith('a/') || !normalizeSafeRelPath(rhs.slice(2)))) {
          return { ok: false, reason: 'P1_OR_PATH_SMUGGLING_REJECTED', sha256 };
        }
      } else if (line.startsWith('+++ ')) {
        const rhs = line.slice(4).split('\t')[0];
        if (rhs !== '/dev/null' && (!rhs.startsWith('b/') || !normalizeSafeRelPath(rhs.slice(2)))) {
          return { ok: false, reason: 'P1_OR_PATH_SMUGGLING_REJECTED', sha256 };
        }
      }
    }
  }

  const numRes = runGitSafe(repoDir, ['apply', '--numstat', '-z', patchPath]);
  if (numRes.status !== 0) {
    return { ok: false, reason: 'NUMSTAT_FAILED', sha256 };
  }
  const tokens = String(numRes.stdout || '').split('\0');
  const files = [];
  for (let i = 0; i < tokens.length; i++) {
    const tok = tokens[i];
    if (!tok) continue;
    const parts = tok.split('\t');
    if (parts.length < 3) return { ok: false, reason: 'MALFORMED_NUMSTAT', sha256 };
    const [added, deleted, p1] = parts;
    if (added === '-' || deleted === '-') {
      return { ok: false, reason: 'BINARY_NUMSTAT_REJECTED', sha256 };
    }
    const rel = p1 || tokens[++i] || '';
    const norm = normalizeSafeRelPath(rel);
    if (!norm || hasSymlinkSegment(repoDir, norm)) {
      return { ok: false, reason: 'UNSAFE_PATCH_TARGET', sha256, target: rel };
    }
    files.push(norm);
  }
  if (files.length === 0) return { ok: false, reason: 'NO_FILES_IN_PATCH', sha256 };

  const sumRes = runGitSafe(repoDir, ['apply', '--summary', patchPath]);
  if (sumRes.status !== 0) return { ok: false, reason: 'SUMMARY_FAILED', sha256 };
  if (/\b120000\b/.test(String(sumRes.stdout || ''))) {
    return { ok: false, reason: 'SYMLINK_SUMMARY_REJECTED', sha256 };
  }

  const chkRes = runGitSafe(repoDir, ['apply', '--check', patchPath]);
  if (chkRes.status !== 0) {
    return { ok: false, reason: 'APPLY_CHECK_FAILED', sha256, detail: String(chkRes.stderr || '').trim() };
  }

  const cls = classifyPaths(files, repoDir);
  return {
    ok: true,
    reason: 'OK',
    sha256,
    files,
    tier: cls.tier,
    tier0Files: cls.tier0Files,
    allowlistedFiles: cls.allowlistedFiles,
    ownerTtyCommand: "git apply --stat '" + relPatch + "' && git apply --check '" + relPatch + "' && git apply '" + relPatch + "'",
  };
}

export function evaluateHookInput(input, env = process.env) {
  const safeInput = input && typeof input === 'object' ? input : {};
  const tool = String(safeInput.tool_name || '');
  const cmd = String((safeInput.tool_input && safeInput.tool_input.command) || '');
  if (!SHELL_TOOLS.has(tool)) {
    return { decision: 'PASS_THROUGH', gateOpen: false };
  }
  const tamper = isStateGateTamperCommand(cmd);
  const outward = !tamper && isOutwardGateCommand(cmd);
  if (!tamper && !outward) {
    return { decision: 'PASS_THROUGH', gateOpen: false };
  }
  const envRepo = typeof (env && env.CLAUDE_PROJECT_DIR) === 'string' ? env.CLAUDE_PROJECT_DIR.trim() : '';
  const cwdRepo = typeof safeInput.cwd === 'string' ? safeInput.cwd.trim() : '';
  const repoDir = envRepo || cwdRepo;
  const repoArmed = Boolean(repoDir && isStateGateArmed(repoDir, env));
  const cwdArmed = Boolean(cwdRepo && cwdRepo !== repoDir && isStateGateArmed(cwdRepo, env));
  if (!repoArmed && !cwdArmed) {
    return { decision: 'PASS_THROUGH', gateOpen: false, armed: false };
  }
  if (tamper) {
    return { decision: 'DENY', gateOpen: false, reason: 'TAMPER_STATE_GATE_BLOCKED' };
  }
  if (cwdArmed) {
    const cwdRes = verifySevenStageGate(cwdRepo, { env });
    if (!cwdRes.gateOpen) return cwdRes;
    if (!repoArmed) return cwdRes;
  }
  return verifySevenStageGate(repoDir, { env });
}

function isSecurityInvariantPath(rel) {
  const norm = String(rel || '').replace(/\\/g, '/');
  if (!norm) return false;
  if (norm.startsWith('.github/workflows/')) return true;
  if (norm.startsWith('.githooks/')) return true;
  if (
    norm === 'project/.claude/safe-spawn.cjs'
    || norm === 'user/kit-hooks/safe-spawn.cjs'
    || norm === 'user/kit-tools/safe-spawn.cjs'
    || norm === 'user/kit-tools/audits/safe-spawn.cjs'
  ) return true;
  if (/^user\/kit-hooks\/[^/]+\.cjs$/.test(norm)) return true;
  if (/^project\/\.claude\/[^/]+\.cjs$/.test(norm)) return true;
  if (norm === 'user/kit-tools/audits' || norm.startsWith('user/kit-tools/audits/')) return true;
  if (norm === 'user/kit-hooks/holds.json' || norm === 'user/kit-tools/agent-markers.json') return true;
  if (
    norm === 'scripts/security-contract-verify.mjs'
    || norm === 'scripts/spawn-check.mjs'
    || norm === 'project/.claude/secret-shapes.mjs'
    || norm === 'scripts/test-check.mjs'
  ) return true;
  return false;
}

export function computeSecurityDiffHash(changedPaths, { baseRoot, headOverlay = null } = {}) {
  const baseReader = createDiskReader(baseRoot);
  const headReader = headOverlay ? createDiskReader(baseRoot, headOverlay) : baseReader;
  const upstream = new Set([
    ...baseReader.getUpstreamCriticalSet(),
    ...headReader.getUpstreamCriticalSet(),
  ]);
  const uniqueChanged = [...new Set((changedPaths || []).map((p) => String(p || '').replace(/\\/g, '/')).filter(Boolean))].sort();
  const touchedSecurityFiles = uniqueChanged.filter((rel) => (
    isSecurityInvariantPath(rel)
    || isCriticalManifestPath(rel)
    || upstream.has(rel)
  ));

  const hashBlob = (reader, rel) => {
    const res = reader.read(rel);
    if (!res || (!res.exists && !res.fault)) return 'ABSENT';
    if (res.fault) return `ERR:${res.reason || 'FAULT'}`;
    return crypto.createHash('sha256').update(String(res.content ?? ''), 'utf8').digest('hex');
  };

  const hash = crypto.createHash('sha256');
  for (const rel of touchedSecurityFiles) {
    const baseSha = hashBlob(baseReader, rel);
    const headSha = hashBlob(headReader, rel);
    hash.update(`${rel}\0${baseSha}\0${headSha}\n`, 'utf8');
  }
  return {
    securityDiffHash: hash.digest('hex'),
    touchedSecurityFiles,
  };
}

function readCiBundle(ciBundleDirArg) {
  const ciBundleDir = path.resolve(ciBundleDirArg);
  const changedFile = path.join(ciBundleDir, 'changed.txt');
  if (!fs.existsSync(changedFile)) return { error: 'missing changed.txt' };
  const changedPaths = fs.readFileSync(changedFile, 'utf8').split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  const headOverlay = Object.create(null);
  const manifestPath = path.join(ciBundleDir, 'manifest.tsv');
  if (fs.existsSync(manifestPath)) {
    const lines = fs.readFileSync(manifestPath, 'utf8').split(/\r?\n/).filter(Boolean);
    for (const line of lines) {
      const [rel, status, blobName] = line.split('\t');
      if (!rel) continue;
      if (status === 'removed') {
        headOverlay[rel] = { status: 'removed' };
      } else if (status === 'symlink') {
        headOverlay[rel] = { status: 'error', reason: 'CI_SYMLINK_120000' };
      } else if (status === 'present' && blobName && /^[A-Za-z0-9._-]+$/.test(blobName)) {
        const bp = path.join(ciBundleDir, 'blobs', blobName);
        if (!fs.existsSync(bp)) {
          headOverlay[rel] = { status: 'error' };
        } else {
          const rawB64 = fs.readFileSync(bp, 'utf8').trim();
          const content = rawB64 ? Buffer.from(rawB64, 'base64').toString('utf8') : '';
          headOverlay[rel] = { status: 'present', content };
        }
      } else {
        headOverlay[rel] = { status: 'error' };
      }
    }
  }
  return { changedPaths, headOverlay };
}

function runCiSecurityHashCli(baseRootArg, ciBundleDirArg) {
  if (!baseRootArg || !ciBundleDirArg) {
    process.stderr.write('state-gate --ci-security-hash: missing baseRoot or ciBundleDir\n');
    return 2;
  }
  const baseRoot = path.resolve(baseRootArg);
  const bundle = readCiBundle(ciBundleDirArg);
  if (bundle.error) {
    process.stderr.write(`state-gate --ci-security-hash: ${bundle.error}\n`);
    return 2;
  }
  const res = computeSecurityDiffHash(bundle.changedPaths, { baseRoot, headOverlay: bundle.headOverlay });
  process.stdout.write(`${JSON.stringify(res)}\n`);
  return 0;
}

function runCiClassifyCli(baseRootArg, ciBundleDirArg) {
  if (!baseRootArg || !ciBundleDirArg) {
    process.stderr.write('state-gate --ci-classify: missing baseRoot or ciBundleDir\n');
    return 2;
  }
  const baseRoot = path.resolve(baseRootArg);
  const ciBundleDir = path.resolve(ciBundleDirArg);
  const changedFile = path.join(ciBundleDir, 'changed.txt');
  if (!fs.existsSync(changedFile)) {
    process.stderr.write('state-gate --ci-classify: missing changed.txt\n');
    return 2;
  }
  const changedPaths = fs.readFileSync(changedFile, 'utf8').split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  if (changedPaths.length === 0) {
    process.stderr.write('state-gate --ci-classify: empty changedPaths\n');
    return 2;
  }
  const headOverlay = Object.create(null);
  const manifestPath = path.join(ciBundleDir, 'manifest.tsv');
  if (fs.existsSync(manifestPath)) {
    const lines = fs.readFileSync(manifestPath, 'utf8').split(/\r?\n/).filter(Boolean);
    for (const line of lines) {
      const [rel, status, blobName] = line.split('\t');
      if (!rel) continue;
      if (status === 'removed') {
        headOverlay[rel] = { status: 'removed' };
      } else if (status === 'symlink') {
        headOverlay[rel] = { status: 'error', reason: 'CI_SYMLINK_120000' };
      } else if (status === 'present' && blobName && /^[A-Za-z0-9._-]+$/.test(blobName)) {
        const bp = path.join(ciBundleDir, 'blobs', blobName);
        if (!fs.existsSync(bp)) {
          headOverlay[rel] = { status: 'error' };
        } else {
          const rawB64 = fs.readFileSync(bp, 'utf8').trim();
          const content = rawB64 ? Buffer.from(rawB64, 'base64').toString('utf8') : '';
          headOverlay[rel] = { status: 'present', content };
        }
      } else {
        headOverlay[rel] = { status: 'error' };
      }
    }
  }
  const cls = classifyPaths(changedPaths, null, { baseRoot, headOverlay });
  if (cls.tier0Files.length > 0) {
    process.stdout.write(cls.tier0Files.join('\n') + '\n');
  }
  return 0;
}

function main() {
  const ciSecIdx = process.argv.indexOf('--ci-security-hash');
  if (ciSecIdx >= 0) {
    process.exit(runCiSecurityHashCli(process.argv[ciSecIdx + 1], process.argv[ciSecIdx + 2]));
  }

  const ciIdx = process.argv.indexOf('--ci-classify');
  if (ciIdx >= 0) {
    process.exit(runCiClassifyCli(process.argv[ciIdx + 1], process.argv[ciIdx + 2]));
  }

  const preIdx = process.argv.indexOf('--pre-push');
  if (preIdx >= 0) {
    const remoteName = process.argv[preIdx + 1] || 'origin';
    const remoteUrl = process.argv[preIdx + 2] || '';
    const topRes = runGitSafe(process.cwd(), ['rev-parse', '--path-format=absolute', '--show-toplevel']);
    const repoDir = topRes.status === 0 ? String(topRes.stdout || '').trim() : '';
    let stdinText = '';
    try {
      stdinText = fs.readFileSync(0, 'utf8');
    } catch {
      process.stderr.write('Push blocked (state-gate): could not read pre-push refs from stdin.\n');
      process.exit(1);
    }
    const res = evaluatePrePush(repoDir, stdinText, { remoteName, remoteUrl });
    if (res.decision !== 'GATE_OPEN') {
      const gated = res.reason === 'TIER0_OWNER_REQUIRED' || res.tier === 'CRITICAL' || res.tier === 'HIGH';
      const detail = gated
        ? (res.tier || 'CRITICAL') + ' path (' + (res.gatedFiles || res.tier0Files || []).slice(0, 5).join(', ') + ') requires 1 Owner TTY .patch + owner-approved'
        : 'Complete S1..S7 on clean live tree';
      process.stderr.write('Push blocked (state-gate ' + res.reason + '): ' + detail + '.\n');
      process.exit(1);
    }
    process.exit(0);
  }

  if (process.argv.includes('--hook')) {
    let input = {};
    try {
      const raw = fs.readFileSync(0, 'utf8');
      input = raw.trim() ? JSON.parse(raw) : {};
    } catch {
      process.stdout.write(JSON.stringify({
        hookSpecificOutput: {
          hookEventName: 'PreToolUse',
          permissionDecision: 'deny',
          permissionDecisionReason: 'State gate blocked: MALFORMED_HOOK_STDIN',
        },
      }));
      process.exit(0);
    }
    const res = evaluateHookInput(input);
    if (res.decision === 'DENY') {
      const gated = res.reason === 'TIER0_OWNER_REQUIRED' || res.tier === 'CRITICAL' || res.tier === 'HIGH';
      process.stdout.write(JSON.stringify({
        hookSpecificOutput: {
          hookEventName: 'PreToolUse',
          permissionDecision: 'deny',
          permissionDecisionReason: 'State gate blocked (' + res.reason + '): ' + (gated ? (res.tier || 'CRITICAL') + ' path requires 1 Owner TTY .patch + owner-approved' : 'Complete S1..S7 on live tree'),
        },
      }));
    }
    process.exit(0);
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url))) {
  main();
}
