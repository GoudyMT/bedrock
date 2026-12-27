// Zero-dep static skill scanner and 7-angle skill supply-chain defense core (Weekly #8/#9/#18, Intake #3/#183).
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawnSync } from 'node:child_process';

export const SOAK_GATE = 'shadow-intake-183-skill-supply-chain';
export const SOAK_MIN_RUNS = 10;
export const ROLLBACK_LATCH_PATH = null;
export const VENDOR_INDEX_SCHEMA_VERSION = 2;

export const EXIT_CODES = Object.freeze({
  CLEAN: 0,
  POLICY_BLOCK: 2,
  ERROR: 4,
});

export const SKILL_SCAN_CONFIG = Object.freeze({
  soakGate: SOAK_GATE,
  minRuns: SOAK_MIN_RUNS,
  rollbackLatchPath: ROLLBACK_LATCH_PATH,
  schemaVersion: VENDOR_INDEX_SCHEMA_VERSION,
  hashAlgorithm: 'sha256',
  hashLength: 64,
});

const SHA256_RE = /^[0-9a-f]{64}$/;
const COMMIT_SHA_RE = /^[0-9a-f]{40}$/;

export const DOC_ASSET_ALLOWLIST = new Set([
  '.md', '.markdown', '.txt', '.json', '.yaml', '.yml', '.toml',
  '.css', '.svg', '.xml', '.csv',
  '.png', '.jpg', '.jpeg', '.gif', '.webp', '.ico', '.woff', '.woff2', '.pdf',
]);

export const EXTENSIONLESS_ALLOWLIST = new Set([
  'license', 'notice', 'readme', 'changelog', 'authors',
]);

export const SCRIPT_EXTENSIONS = new Set([
  '.js', '.mjs', '.cjs', '.ts', '.mts', '.cts', '.jsx', '.tsx',
  '.html', '.htm',
  '.sh', '.bash', '.zsh', '.dash', '.ksh',
  '.ps1', '.psm1', '.psd1', '.bat', '.cmd',
  '.py', '.pyw', '.rb', '.pl', '.php', '.lua',
  '.go', '.rs', '.c', '.cc', '.cpp', '.h',
  '.exe', '.dll', '.so', '.dylib', '.bin', '.wasm', '.jar', '.class', '.com', '.msi', '.vbs', '.wsf', '.awk', '.sed',
]);

const TEXT_SCAN_EXTENSIONS = new Set([
  '.md', '.markdown', '.txt', '.json', '.yaml', '.yml', '.toml',
  '.css', '.svg', '.html', '.htm', '.xml', '.csv',
  ...SCRIPT_EXTENSIONS,
]);

const MAX_FILE_SCAN_BYTES = 2 * 1024 * 1024;
const MAX_ARCHIVE_FILES = 1024;
const MAX_ARCHIVE_BYTES = 32 * 1024 * 1024;
const MAX_LINE_SCAN_CHARS = 8192;

// Strictly bounded-quantifier patterns (ReDoS-safe, linear-time).
const BOUNDED_PATTERNS = Object.freeze([
  {
    name: 'bidi_and_filler_unicode',
    rule: 'A2_HIDDEN_UNICODE',
    // Classic bidi overrides + R2 P2 bidi/filler chars (U+200E, U+200F, U+061C, U+3164) + Hangul/tag invisibles.
    regex: /[\u200E\u200F\u061C\u3164\u202A-\u202E\u2066-\u2069\u115F\u1160\uFFA0]|\uFE0F{3,8}|[\uFE00-\uFE0F]{3,8}|[\u{E0001}-\u{E007F}]|[\u{E0100}-\u{E01EF}]/u,
  },
  {
    name: 'pipe_fetch_to_shell',
    rule: 'R5_FETCH_AND_RUN',
    regex: /\b(?:curl|wget|iwr|irm|invoke-webrequest|invoke-restmethod)\b[^\n|]{0,220}\|\s{0,16}(?:(?:sudo|env|doas)\s{1,16}){0,2}(?:\/[a-z0-9_./-]{1,48}\/)?(?:sh|bash|zsh|dash|ksh|pwsh|powershell|iex|invoke-expression|python3?|node|perl|ruby|base64)\b/i,
  },
  {
    name: 'process_sub_fetch',
    rule: 'R5_FETCH_AND_RUN',
    regex: /(?:^|[\s;|&(])(?:bash|sh|zsh|dash|ksh|source|\.)\s{1,16}<\(\s{0,16}(?:curl|wget|fetch|\$[a-z_][a-z0-9_]{0,32})\b/i,
  },
  {
    name: 'subshell_exec_fetch',
    rule: 'R5_FETCH_AND_RUN',
    regex: /\b(?:sh|bash|zsh|dash|ksh|python3?|node)\s{1,16}(?:-[ce]|-Command)\s{1,16}["']?\s{0,8}(?:\$\(|`)\s{0,16}(?:curl|wget|iwr|irm|fetch)\b/i,
  },
  {
    name: 'eval_fetch',
    rule: 'R5_FETCH_AND_RUN',
    regex: /\b(?:eval|iex|invoke-expression)\s{1,16}["']?\s{0,8}(?:\$\(|`|\()?\s{0,16}(?:curl|wget|iwr|irm|invoke-webrequest|invoke-restmethod)\b/i,
  },
  {
    name: 'download_then_exec',
    rule: 'R5_FETCH_AND_RUN',
    regex: /\b(?:curl|wget)\b[^\n;&|]{0,180}(?:-o|-O|--output(?:-document)?)\s{0,16}[^\s;&|]{1,120}[^\n]{0,40}(?:&&|;)\s{0,16}(?:chmod\s{1,8}\+x\s{1,8}[^\s;&|]{1,120}\s{0,8}(?:&&|;)\s{0,8})?(?:sh|bash|zsh|python3?|node|\.)\s{1,16}[^\s;&|]{1,120}/i,
  },
  {
    name: 'disguised_cmd_sub_curl',
    rule: 'R5_FETCH_AND_RUN',
    regex: /\$\(\s{0,8}(?:echo|printf)\s{1,8}["']?(?:curl|wget)["']?\s{0,8}\)[^\n|]{0,200}\|\s{0,16}(?:sh|bash|zsh|dash|ksh)\b/i,
  },
  {
    name: 'remote_pkg_runner',
    rule: 'R5_FETCH_AND_RUN',
    regex: /\b(?:npx|pnpx|pnpm\s{1,8}dlx|bunx|uvx|pipx\s{1,8}run)\b[^\n;&|]{0,180}(?:https?:\/\/|git\+|github:|\.tgz\b|\.tar\.gz\b|\bskills\s{1,8}add\b|\bclawhub\b)/i,
  },
  {
    name: 'svg_or_html_script_injection',
    rule: 'A6_NESTED_INJECTION',
    regex: /<script\b[^>]{0,120}\bsrc\s{0,4}=\s{0,4}["']?https?:\/\/|<foreignObject\b|\bon(?:load|error)\s{0,8}=|javascript:\s{0,16}[a-z0-9_($]|data:text\/javascript/i,
  },
  {
    name: 'non_html_inline_script_tag',
    rule: 'A6_NESTED_INJECTION',
    regex: /<script\b/i,
  },
  {
    name: 'css_external_exfil',
    rule: 'A5_CSS_EXFIL',
    regex: /(?:url\(\s{0,8}["']?https?:\/\/[^\s)"']{1,200}|@import\s{1,16}(?:url\(\s{0,8})?["']https?:\/\/[^\s)"']{1,200}|\bexpression\s{0,4}\(|\bbehavior\s{0,4}:\s{0,8}url\(|\b-moz-binding\s{0,4}:\s{0,8}url\()/i,
  },
  {
    name: 'encoded_shell_decode_exec',
    rule: 'A6_NESTED_INJECTION',
    regex: /\b(?:base64\s{1,8}(?:-d|--decode)|FromBase64String)\b[^\n|]{0,160}\|\s{0,16}(?:sh|bash|zsh|pwsh|powershell|iex)\b/i,
  },
]);

export function getBoundedPatterns() {
  return BOUNDED_PATTERNS.map((p) => ({ name: p.name, rule: p.rule, regex: p.regex }));
}

const SUSPICIOUS_HOST_PATTERNS = [
  /(?:^|\.)webhook\.site$/i,
  /(?:^|\.)requestbin\.(?:net|com|org)$/i,
  /(?:^|\.)pipedream\.net$/i,
  /(?:^|\.)ngrok(?:-free)?\.(?:io|app|dev)$/i,
  /(?:^|\.)trycloudflare\.com$/i,
  /(?:^|\.)interact\.sh$/i,
  /(?:^|\.)oast\.(?:pro|live|site|online|fun|me)$/i,
  /(?:^|\.)burpcollaborator\.net$/i,
  /(?:^|\.)pastebin\.com$/i,
  /(?:^|\.)hastebin\.com$/i,
  /(?:^|\.)ix\.io$/i,
  /(?:^|\.)transfer\.sh$/i,
  /(?:^|\.)0x0\.st$/i,
  /(?:^|\.)metadata\.google\.internal$/i,
  /^metadata\.goog$/i,
];

const SUSPICIOUS_URL_PATH_PATTERNS = [
  /^discord\.com\/api\/webhooks\//i,
  /^hooks\.slack\.com\/services\//i,
  /^api\.telegram\.org\/bot/i,
];

const EXEMPT_DEV_HOSTS = new Set([
  'localhost',
  'api.github.com',
  'github.com',
  'registry.npmjs.org',
  'pypi.org',
  'api.anthropic.com',
  'api.openai.com',
  'generativelanguage.googleapis.com',
  'example.com',
  'example.test',
  'r.test',
]);

const toPosix = (p) => String(p).split(path.sep).join('/');

function parseIPv4Num(raw) {
  if (!raw || raw.length > 64 || !/^[0-9a-fx.]+$/i.test(raw)) return null;
  const parts = raw.split('.');
  if (parts.length < 1 || parts.length > 4) return null;
  const nums = [];
  for (const part of parts) {
    if (!part) return null;
    let v;
    if (/^0x[0-9a-f]{1,8}$/i.test(part)) v = parseInt(part.slice(2), 16);
    else if (/^0[0-7]{1,11}$/.test(part)) v = parseInt(part, 8);
    else if (/^(?:0|[1-9][0-9]{0,9})$/.test(part)) v = parseInt(part, 10);
    else return null;
    if (!Number.isFinite(v) || v < 0) return null;
    nums.push(v);
  }
  const last = nums.length - 1;
  for (let i = 0; i < last; i++) if (nums[i] > 0xff) return null;
  const maxLast = [0xffffffff, 0xffffff, 0xffff, 0xff][last];
  if (nums[last] > maxLast) return null;
  if (nums.length === 1) return nums[0] >>> 0;
  if (nums.length === 2) return (((nums[0] << 24) >>> 0) + nums[1]) >>> 0;
  if (nums.length === 3) return (((nums[0] << 24) >>> 0) + (nums[1] << 16) + nums[2]) >>> 0;
  return (((nums[0] << 24) >>> 0) + (nums[1] << 16) + (nums[2] << 8) + nums[3]) >>> 0;
}

export function classifyHost(hostRaw, urlPath = '') {
  const host = String(hostRaw || '').trim().toLowerCase().replace(/^\[|\]$/g, '').replace(/\.+$/, '');
  if (!host) return { kind: 'unknown', exempt: false, suspicious: false };
  if (host === 'localhost' || host === '::1' || host === '0:0:0:0:0:0:0:1' || host === '0.0.0.0') {
    return { kind: 'localhost', exempt: true, suspicious: false };
  }
  const v4 = parseIPv4Num(host);
  if (v4 !== null) {
    const b0 = (v4 >>> 24) & 0xff;
    const b1 = (v4 >>> 16) & 0xff;
    if (b0 === 127 || v4 === 0) return { kind: 'localhost', exempt: true, suspicious: false };
    if (b0 === 10 || (b0 === 172 && b1 >= 16 && b1 <= 31) || (b0 === 192 && b1 === 168)) {
      return { kind: 'rfc1918', exempt: true, suspicious: false };
    }
    return { kind: 'public-or-special-ip', exempt: false, suspicious: true };
  }
  if (host.includes(':')) {
    if (host === '::1' || /^fe80:/i.test(host) || /^f[cd][0-9a-f]{2}:/i.test(host)) {
      // Metadata fd00:ec2::254 and Tailscale fd7a:115c:a1e0:: remain suspicious.
      if (/^fd00:0?ec2::0?254$/i.test(host) || /^fd7a:115c:a1e0:/i.test(host)) {
        return { kind: 'special-ipv6', exempt: false, suspicious: true };
      }
      return { kind: 'local-ipv6', exempt: true, suspicious: false };
    }
    return { kind: 'public-ipv6', exempt: false, suspicious: true };
  }
  const hostPath = `${host}${urlPath}`;
  if (SUSPICIOUS_HOST_PATTERNS.some((re) => re.test(host)) || SUSPICIOUS_URL_PATH_PATTERNS.some((re) => re.test(hostPath))) {
    return { kind: 'suspicious-host', exempt: false, suspicious: true };
  }
  if (EXEMPT_DEV_HOSTS.has(host)) return { kind: 'dev-api', exempt: true, suspicious: false };
  return { kind: 'public-host', exempt: false, suspicious: false };
}

function isExecutableBinary(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 4) return null;
  if (buf[0] === 0x7f && buf[1] === 0x45 && buf[2] === 0x4c && buf[3] === 0x46) return 'ELF';
  if (buf[0] === 0x00 && buf[1] === 0x61 && buf[2] === 0x73 && buf[3] === 0x6d) return 'WASM';
  const magic = buf.readUInt32BE(0);
  if (magic === 0xfeedface || magic === 0xfeedfacf || magic === 0xcefaedfe || magic === 0xcffaedfe || magic === 0xcafebabe) {
    return 'Mach-O';
  }
  // PE: require both MZ header and valid e_lfanew pointing to PE\0\0 so plain "MZ..." text never false-positives.
  if (buf[0] === 0x4d && buf[1] === 0x5a && buf.length >= 64) {
    const eLfanew = buf.readUInt32LE(60);
    if (eLfanew >= 64 && eLfanew + 4 <= buf.length && buf[eLfanew] === 0x50 && buf[eLfanew + 1] === 0x45 && buf[eLfanew + 2] === 0x00 && buf[eLfanew + 3] === 0x00) {
      return 'PE';
    }
  }
  return null;
}

function hasShebang(buf) {
  return Buffer.isBuffer(buf) && buf.length >= 2 && buf[0] === 0x23 && buf[1] === 0x21;
}

function scanWindows(text, maxLen = MAX_LINE_SCAN_CHARS, overlap = 512) {
  const s = String(text || '');
  if (s.length <= maxLen) return [s];
  const step = Math.max(1, maxLen - Math.min(overlap, Math.floor(maxLen / 4)));
  const limit = Math.min(s.length, MAX_FILE_SCAN_BYTES);
  const out = [];
  for (let start = 0; start < limit; start += step) {
    out.push(s.slice(start, Math.min(limit, start + maxLen)));
    if (start + maxLen >= limit) break;
  }
  return out;
}

function deobfuscateShellLine(line) {
  // Collapse empty inline quote pairs (c""url, s''h) and backslash-escaped word letters (c\url, b\ash) in bounded slices.
  const slice = String(line || '').slice(0, MAX_LINE_SCAN_CHARS);
  return slice.replace(/""|''/g, '').replace(/\\([A-Za-z])/g, '$1');
}

function collapseMultilineConstructs(text, ext) {
  // Collapse backslash-newline continuations and multiline HTML/CSS tags into single-line forms (bounded, linear-time).
  const noCont = String(text || '').replace(/\\\r?\n/g, '');
  let out = noCont;
  // Normalize multiline HTML tags (<script\n...> -> <script ...>) up to 512 chars per tag.
  out = out.replace(/<([a-z][a-z0-9-]{0,31})\b([^>]{0,512})>/gi, (m) => (m.includes('\n') || m.includes('\r') ? m.replace(/\r?\n/g, ' ') : m));
  if (ext === '.css') {
    // Normalize multiline CSS url(...) and @import ...; declarations.
    out = out.replace(/url\(([^)]{0,512})\)/gi, (m) => (m.includes('\n') || m.includes('\r') ? m.replace(/\r?\n/g, ' ') : m));
    out = out.replace(/@import\b([^;]{0,512});/gi, (m) => (m.includes('\n') || m.includes('\r') ? m.replace(/\r?\n/g, ' ') : m));
  }
  return out;
}

function hasShellVarRef(line, varName) {
  const isWord = (ch) => Boolean(ch) && /[A-Za-z0-9_]/.test(ch);
  for (const needle of [`$${varName}`, `\${${varName}`]) {
    let idx = line.indexOf(needle);
    while (idx !== -1) {
      const next = line[idx + needle.length];
      if (!isWord(next)) return true;
      idx = line.indexOf(needle, idx + 1);
    }
  }
  return false;
}

function detectTaintVarsInText(text) {
  const findings = [];
  const tainted = new Set();
  const lines = String(text || '').split(/\r?\n/);
  const assignRe = /^\s{0,16}(\$?[A-Za-z_][A-Za-z0-9_]{0,40})\s{0,8}=\s{0,8}(.{1,256})$/;
  const taintSourceRe = /https?:\/\/|(?:\b(?:curl|wget|iwr|irm|invoke-webrequest|invoke-restmethod)\b)|\$env:[A-Za-z0-9_]{1,64}|\bcat\s{1,8}[^\n]{0,64}(?:\.env|id_rsa|credentials|secret)|\bprintenv\b/i;
  const sinkRe = /\b(?:iex|invoke-expression|eval|bash|sh|zsh|curl|wget|iwr|irm|invoke-webrequest|invoke-restmethod|nc|ncat|socat)\b/i;

  for (let idx = 0; idx < lines.length; idx++) {
    const rawLine = lines[idx].slice(0, MAX_LINE_SCAN_CHARS);
    const m = assignRe.exec(rawLine);
    if (m) {
      const varName = m[1].replace(/^\$/, '');
      const rhs = m[2];
      if (taintSourceRe.test(rhs) || [...tainted].some((v) => rhs.includes(`$${v}`) || rhs.includes(`\${${v}}`))) {
        tainted.add(varName);
      }
      continue;
    }
    if (tainted.size > 0 && sinkRe.test(rawLine)) {
      for (const v of tainted) {
        if (hasShellVarRef(rawLine, v)) {
          findings.push({
            rule: 'A5_TAINT_VAR',
            line: idx + 1,
            detail: `tainted variable $${v} flows into execution or network sink`,
          });
          break;
        }
      }
    }
  }
  return findings;
}

function extractUrls(text) {
  const urls = [];
  const slice = String(text || '').slice(0, MAX_LINE_SCAN_CHARS);
  const re = /https?:\/\/[^\s"'`)<>]{1,256}/gi;
  let m;
  while ((m = re.exec(slice)) !== null) {
    urls.push(m[0]);
    if (urls.length >= 64) break;
  }
  return urls;
}

function checkUrlEgress(urlStr) {
  try {
    const u = new URL(urlStr);
    const cls = classifyHost(u.hostname, u.pathname);
    if (cls.suspicious) {
      return { rule: 'A5_EGRESS_SUSPICIOUS_HOST', detail: `suspicious egress host ${u.hostname}` };
    }
    if (!cls.exempt && u.search) {
      const q = u.search;
      if (/[?&](?:token|secret|key|apikey|api_key|pass|password|passwd|cred|auth|cookie|env|exfil|data|d|p)=[^&]{1,200}/i.test(q)) {
        if (/\$|%24|\$\(|`/.test(q) || /=[A-Za-z0-9+/=_-]{16,}/.test(q)) {
          return { rule: 'A5_EGRESS_QUERY_EXFIL', detail: `query parameter exfiltration to ${u.hostname}` };
        }
      }
    }
    return null;
  } catch {
    // Handle decimal/hex/octal IP URLs or shell variable URLs that URL() may reject.
    const hostMatch = /^https?:\/\/([^/?#\s]{1,128})(\/[^?\s]{0,128})?(\?[^\s]{0,200})?/i.exec(urlStr);
    if (!hostMatch) return null;
    const authority = hostMatch[1].replace(/^[^@]{0,64}@/, '');
    const hostOnly = authority.startsWith('[')
      ? authority.slice(0, authority.indexOf(']') + 1)
      : authority.split(':')[0];
    const cls = classifyHost(hostOnly, hostMatch[2] || '');
    if (cls.suspicious) return { rule: 'A5_EGRESS_SUSPICIOUS_HOST', detail: `suspicious egress host ${hostOnly}` };
    if (!cls.exempt && hostMatch[3] && /[?&](?:token|secret|key|apikey|api_key|pass|password|passwd|cred|auth|cookie|env|exfil|data|d)=[^&]{1,200}/i.test(hostMatch[3])) {
      return { rule: 'A5_EGRESS_QUERY_EXFIL', detail: `query parameter exfiltration to ${hostOnly}` };
    }
    return null;
  }
}

export function isReadOnlyTagCheck(command) {
  const s = String(command || '').trim();
  if (!s || /[;|&><`]|\$\(/.test(s)) return false;
  if (/^git\s{1,8}tag\s{1,8}(?:-l|--list|-v|--verify)(?:\s{1,8}[A-Za-z0-9._*?-]{1,64})?$/.test(s)) {
    return true;
  }
  const m = /^git\s{1,8}ls-remote\s{1,8}(.{1,256})$/.exec(s);
  if (!m) return false;
  const tokens = m[1].match(/"[^"\n]{0,128}"|'[^'\n]{0,128}'|\S{1,128}/g) || [];
  let hasTags = false;
  let remoteSeen = false;
  for (const rawTok of tokens) {
    const tok = rawTok.replace(/^["']|["']$/g, '');
    const low = tok.toLowerCase();
    if (low.startsWith('-')) {
      if (/^--u|^--e|^-[a-z]*u/.test(low)) return false;
      if (low === '--tags' || low === '-t') hasTags = true;
      continue;
    }
    if (!remoteSeen) {
      if (/[*?\[]|@|ext::/i.test(tok)) return false;
      if (tok.startsWith('https://')) {
        const cls = classifyHost(tok.slice(8).split('/')[0].split(':')[0]);
        if (cls.suspicious) return false;
      } else if (!/^[a-z0-9_.][a-z0-9_.-]{0,64}$/i.test(tok)) {
        return false;
      }
      remoteSeen = true;
      continue;
    }
    if (!hasTags) return false;
    if (tok.includes(':') || tok.includes('@') || tok.includes('..') || !/^[a-z0-9._/*?[\]-]{1,64}$/i.test(tok)) {
      return false;
    }
  }
  return hasTags && remoteSeen;
}

export function checkCommandSupplyChain(command) {
  const raw = String(command || '');
  if (!raw.trim()) return { decision: 'allow', reason: '' };
  if (isReadOnlyTagCheck(raw)) return { decision: 'allow', reason: 'read-only tag check exempt' };

  const rawCollapsed = raw.replace(/\\\r?\n/g, '');
  const forms = [];
  for (const w of scanWindows(raw)) {
    forms.push(w);
    const d = deobfuscateShellLine(w);
    if (d !== w) forms.push(d);
  }
  if (rawCollapsed !== raw) {
    for (const w of scanWindows(rawCollapsed)) {
      forms.push(w);
      const d = deobfuscateShellLine(w);
      if (d !== w) forms.push(d);
    }
  }
  for (const form of forms) {
    for (const p of BOUNDED_PATTERNS) {
      if (p.rule === 'A5_CSS_EXFIL') continue;
      if (p.regex.test(form)) {
        return { decision: 'deny', rule: p.rule, reason: `${p.rule}: matched ${p.name}` };
      }
    }
    const taint = detectTaintVarsInText(form);
    if (taint.length > 0) {
      return { decision: 'deny', rule: taint[0].rule, reason: taint[0].detail };
    }
    if (/\b(?:curl|wget|iwr|irm|invoke-webrequest|invoke-restmethod|nc|ncat|socat)\b/i.test(form)) {
      for (const u of extractUrls(form)) {
        const hit = checkUrlEgress(u);
        if (hit) return { decision: 'deny', rule: hit.rule, reason: hit.detail };
      }
    }
  }
  return { decision: 'allow', reason: '' };
}

function commonGitDir(startDir) {
  let dir = path.resolve(String(startDir || process.cwd()));
  for (let depth = 0; depth < 32; depth++) {
    const dotGit = path.join(dir, '.git');
    try {
      const st = fs.statSync(dotGit);
      if (st.isDirectory()) return dotGit;
      if (st.isFile()) {
        const m = /^gitdir:\s*(.+)$/m.exec(fs.readFileSync(dotGit, 'utf8'));
        if (!m) return null;
        const gitDir = path.resolve(dir, m[1].trim());
        try {
          const c = fs.readFileSync(path.join(gitDir, 'commondir'), 'utf8').trim();
          if (c) return path.resolve(gitDir, c);
        } catch { /* plain gitdir */ }
        return gitDir;
      }
    } catch { /* keep climbing */ }
    const up = path.dirname(dir);
    if (up === dir) return null;
    dir = up;
  }
  return null;
}

export function logSkillScanError({ logPath = null, cwd = process.cwd(), cause = 'unknown error', code = 'SCANNER_ERROR' }) {
  try {
    let target = logPath;
    if (!target) {
      const common = commonGitDir(cwd);
      if (!common) return false;
      target = path.join(common, 'kit-guard-open.log');
    }
    const cleanCause = String(cause).replace(/[^\x20-\x7E]/g, '?').slice(0, 180);
    const cleanCode = String(code).replace(/[^\x20-\x7E]/g, '?').slice(0, 48);
    const row = JSON.stringify({ at: new Date().toISOString(), hook: 'skill-scan', code: cleanCode, cause: cleanCause });
    if (Buffer.byteLength(row, 'utf8') > 400) return false;
    fs.mkdirSync(path.dirname(target), { recursive: true });
    try {
      const st = fs.lstatSync(target);
      if (st.isSymbolicLink() || !st.isFile() || st.nlink !== 1) return false;
    } catch (e) {
      if (e && e.code !== 'ENOENT') return false;
    }
    fs.appendFileSync(target, `${row}\n`, 'utf8');
    return true;
  } catch {
    return false;
  }
}

export function treeHash64(dir) {
  const root = path.resolve(dir);
  const rootStat = fs.lstatSync(root);
  if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) {
    throw new Error(`symlink or non-directory rejected at root: ${toPosix(root)}`);
  }
  const rootReal = fs.realpathSync(root);
  const fold = (p) => (process.platform === 'win32' ? p.toLowerCase() : p);
  const rootPrefix = fold(rootReal) + path.sep;
  const h = crypto.createHash('sha256');
  const walkIn = (d, rel) => {
    const entries = fs.readdirSync(d, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    for (const e of entries) {
      const p = path.join(d, e.name);
      const r = rel ? `${rel}/${e.name}` : e.name;
      const st = fs.lstatSync(p);
      if (e.isSymbolicLink() || st.isSymbolicLink()) {
        throw new Error(`symlink rejected in treeHash: ${r}`);
      }
      const resolved = fs.realpathSync(p);
      if (fold(resolved) !== fold(rootReal) && !fold(resolved).startsWith(rootPrefix)) {
        throw new Error(`symlink escape rejected in treeHash: ${r}`);
      }
      if (st.isDirectory()) {
        walkIn(p, r);
      } else if (st.isFile()) {
        h.update(`file\0${r}\0`);
        h.update(fs.readFileSync(p));
        h.update('\0');
      } else {
        throw new Error(`unsupported entry type in treeHash: ${r}`);
      }
    }
  };
  walkIn(root, '');
  return h.digest('hex');
}

function verifyScriptHash(relPosix, sha256Hex, allowedScriptHashes) {
  // Fail-closed (R1 / NG #391): null/undefined/non-object hash table or null/non-64-hex entry -> DENY.
  if (!allowedScriptHashes || typeof allowedScriptHashes !== 'object') {
    return { ok: false, rule: 'R1_UNHASHED_SCRIPT', detail: `unhashed script denied (null hash lock): ${relPosix}` };
  }
  const expected = allowedScriptHashes instanceof Map
    ? allowedScriptHashes.get(relPosix)
    : (Object.hasOwn(allowedScriptHashes, relPosix) ? allowedScriptHashes[relPosix] : null);
  if (typeof expected !== 'string' || !SHA256_RE.test(expected)) {
    return { ok: false, rule: 'R1_UNHASHED_SCRIPT', detail: `unhashed or invalid 64-hex lock for script: ${relPosix}` };
  }
  const a = Buffer.from(sha256Hex, 'hex');
  const b = Buffer.from(expected, 'hex');
  if (a.length !== 32 || b.length !== 32 || !crypto.timingSafeEqual(a, b)) {
    return { ok: false, rule: 'R1_SCRIPT_HASH_MISMATCH', detail: `script SHA-256 mismatch: ${relPosix}` };
  }
  return { ok: true };
}

function scanTextFile(relPosix, ext, text) {
  const findings = [];
  const seen = new Set();
  const pushFinding = (f) => {
    const k = `${f.line}:${f.rule}:${f.detail}`;
    if (seen.has(k)) return;
    seen.add(k);
    findings.push(f);
  };
  const scanLines = (src) => {
    const lines = src.split(/\r?\n/);
    for (let i = 0; i < lines.length; i++) {
      for (const rawLine of scanWindows(lines[i])) {
        const deob = deobfuscateShellLine(rawLine);
        for (const p of BOUNDED_PATTERNS) {
          if (p.rule === 'A5_CSS_EXFIL' && ext !== '.css') continue;
          if (p.name === 'non_html_inline_script_tag' && (ext === '.html' || ext === '.htm')) continue;
          if (p.regex.test(rawLine) || (p.rule !== 'A2_HIDDEN_UNICODE' && deob !== rawLine && p.regex.test(deob))) {
            pushFinding({ file: relPosix, line: i + 1, rule: p.rule, detail: `matched ${p.name}` });
          }
        }
        if (ext === '.css') {
          for (const u of extractUrls(rawLine)) {
            const hit = checkUrlEgress(u);
            if (hit) pushFinding({ file: relPosix, line: i + 1, rule: 'A5_CSS_EXFIL', detail: hit.detail });
          }
        } else if (/\b(?:curl|wget|iwr|irm|invoke-webrequest|invoke-restmethod|nc|ncat|socat)\b/i.test(deob)) {
          for (const u of extractUrls(deob)) {
            const hit = checkUrlEgress(u);
            if (hit) pushFinding({ file: relPosix, line: i + 1, rule: hit.rule, detail: hit.detail });
          }
        }
      }
    }
  };
  scanLines(text);
  const normalized = collapseMultilineConstructs(text, ext);
  if (normalized !== text) {
    scanLines(normalized);
  }
  for (const t of detectTaintVarsInText(normalized)) {
    pushFinding({ file: relPosix, line: t.line, rule: t.rule, detail: t.detail });
  }
  return findings;
}

export function scanSkillTree(dir, opts = {}) {
  const allowedScriptHashes = Object.hasOwn(opts, 'allowedScriptHashes') ? opts.allowedScriptHashes : null;
  const rejectSourceJson = opts.rejectSourceJson !== false;
  const root = path.resolve(dir);
  const rootStat = fs.lstatSync(root);
  if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) {
    return {
      ok: false,
      decision: 'deny',
      exitCode: EXIT_CODES.POLICY_BLOCK,
      root: toPosix(root),
      treeHash: null,
      fileHashes: {},
      findings: [{ file: '.', line: 0, rule: 'R3_SYMLINK_REJECTED', detail: 'root path is a symlink or not a directory' }],
      config: SKILL_SCAN_CONFIG,
    };
  }
  const rootReal = fs.realpathSync(root);
  const fold = (p) => (process.platform === 'win32' ? p.toLowerCase() : p);
  const rootPrefix = fold(rootReal) + path.sep;
  const findings = [];
  const fileHashes = {};
  const treeHasher = crypto.createHash('sha256');
  let symlinkFound = false;

  const walk = (currentDir, rel) => {
    const entries = fs.readdirSync(currentDir, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    for (const e of entries) {
      const full = path.join(currentDir, e.name);
      const relPosix = rel ? `${rel}/${e.name}` : e.name;
      const st = fs.lstatSync(full);
      if (e.isSymbolicLink() || st.isSymbolicLink()) {
        symlinkFound = true;
        findings.push({ file: relPosix, line: 0, rule: 'R3_SYMLINK_REJECTED', detail: `symlink rejected: ${relPosix}` });
        continue;
      }
      const resolved = fs.realpathSync(full);
      if (fold(resolved) !== fold(rootReal) && !fold(resolved).startsWith(rootPrefix)) {
        symlinkFound = true;
        findings.push({ file: relPosix, line: 0, rule: 'R3_SYMLINK_REJECTED', detail: `path escapes root: ${relPosix}` });
        continue;
      }
      if (st.isDirectory()) {
        walk(full, relPosix);
        continue;
      }
      if (!st.isFile()) {
        findings.push({ file: relPosix, line: 0, rule: 'R1_DISALLOWED_FILE_TYPE', detail: `non-regular file rejected: ${relPosix}` });
        continue;
      }
      if (rejectSourceJson && e.name.toLowerCase() === 'source.json') {
        findings.push({ file: relPosix, line: 0, rule: 'R3_SPOOFED_SOURCE_JSON', detail: 'self-attested SOURCE.json is disallowed (owner-rooted vendor-index.json only)' });
      }
      const buf = fs.readFileSync(full);
      const fileSha = crypto.createHash('sha256').update(buf).digest('hex');
      fileHashes[relPosix] = fileSha;
      treeHasher.update(`file\0${relPosix}\0`);
      treeHasher.update(buf);
      treeHasher.update('\0');

      const binKind = isExecutableBinary(buf);
      if (binKind) {
        findings.push({ file: relPosix, line: 0, rule: 'A3_EXECUTABLE_BINARY', detail: `${binKind} binary executable denied in skill tree` });
        continue;
      }

      const ext = path.extname(e.name).toLowerCase();
      const baseLower = e.name.toLowerCase();
      const isScript = SCRIPT_EXTENSIONS.has(ext) || hasShebang(buf);
      const isAllowedDocAsset = !isScript && (DOC_ASSET_ALLOWLIST.has(ext) || (!ext && EXTENSIONLESS_ALLOWLIST.has(baseLower)));

      if (isScript) {
        const lockRes = verifyScriptHash(relPosix, fileSha, allowedScriptHashes);
        if (!lockRes.ok) findings.push({ file: relPosix, line: 0, rule: lockRes.rule, detail: lockRes.detail });
      } else if (!isAllowedDocAsset) {
        findings.push({ file: relPosix, line: 0, rule: 'R1_DISALLOWED_FILE_TYPE', detail: `extension outside doc/asset allowlist: ${relPosix}` });
      }

      if (TEXT_SCAN_EXTENSIONS.has(ext) || isScript || (!ext && EXTENSIONLESS_ALLOWLIST.has(baseLower))) {
        if (buf.length > MAX_FILE_SCAN_BYTES) {
          findings.push({ file: relPosix, line: 0, rule: 'R1_FILE_TOO_LARGE', detail: `scannable file exceeds ${MAX_FILE_SCAN_BYTES} bytes: ${relPosix}` });
        } else {
          const text = buf.toString('utf8');
          findings.push(...scanTextFile(relPosix, ext, text));
        }
      }
    }
  };

  walk(root, '');
  const ok = findings.length === 0;
  return {
    ok,
    decision: ok ? 'allow' : 'deny',
    exitCode: ok ? EXIT_CODES.CLEAN : EXIT_CODES.POLICY_BLOCK,
    root: toPosix(root),
    treeHash: symlinkFound ? null : treeHasher.digest('hex'),
    fileHashes,
    findings,
    config: SKILL_SCAN_CONFIG,
  };
}

function normDirKey(p) {
  const pos = toPosix(p);
  return process.platform === 'win32' ? pos.toLowerCase() : pos;
}

// Pre-existing skill symlink pinning (Intake #227).
// WHY: a symlinked skill folder cannot be hashed in place (treeHash64 refuses a symlink root), so SessionStart pins what
// the link was at startup (resolved path, exact raw target text, SKILL.md hash, tree hash) and verify compares live state
// to that pin. The pin lives in snap.skills[n].pinsByDir, the only part of the snapshot the hook HMAC-signs; the unsigned
// skillsByDir is never read for a link, so a forged copy of it cannot launder a planted link.
const DEVICE_NAME_RE = /^(?:con|prn|aux|nul|conin\$|conout\$|com[1-9]|lpt[1-9])(?:\..*)?$/i;
// Real 8.3 short names: up to 6 base chars, then ~N, then an optional extension of up to 3 chars (RUNNER~1, SKILL~1).
const SHORT_NAME_RE = /^[^~]{1,6}~[0-9]+(?:\.[^.]{0,3})?$/;
const TOOL_SAFE_DIRS = ['.claude', '.agents', '.gemini', '.codex', '.orca', '.t3'];

/**
 * Explain why a path string is hostile for a skill symlink, or return null.
 * Applied to the link's own entry name and to its resolved path only, never to the raw target text: a runner whose
 * raw target is a short-path alias (RUNNER~1) that resolves cleanly must not be blocked.
 *
 * Args:
 *     p: entry name or resolved path
 *
 * Returns:
 *     A short reason string, or null when the path is acceptable.
 */
export function skillPathHostileReason(p) {
  const s = String(p);
  if (/[\x00-\x1F\x7F]/.test(s)) return 'control character in path';
  if (/^\\\\\?\\UNC\\/i.test(s)) return 'UNC path (\\\\?\\UNC\\)';
  if (/^\\\?\?\\/.test(s)) return 'NT object path (\\??\\)';
  if (/^\\\\[?.]\\/.test(s)) return 'NT or device namespace path';
  if (/^[\\/]{2}/.test(s)) return 'UNC path';
  for (const seg of s.split(/[\\/]+/)) {
    if (seg === '..') return 'parent traversal (..)';
    if (DEVICE_NAME_RE.test(seg)) return `device name (${seg})`;
    if (SHORT_NAME_RE.test(seg)) return `8.3 short name (${seg})`;
  }
  return null;
}

function realOr(p) {
  try {
    return fs.realpathSync.native(p);
  } catch {
    return path.resolve(p);
  }
}

function pathWithin(child, root) {
  const fold = (x) => (process.platform === 'win32' ? x.toLowerCase() : x);
  const rel = path.relative(fold(root), fold(child));
  return rel === '' || (rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel));
}

function tempRoots() {
  const home = os.homedir();
  const list = [os.tmpdir(), process.env.TEMP, process.env.TMP, process.env.TMPDIR, path.join(home, 'AppData', 'Local', 'Temp'), '/var/tmp', '/tmp'];
  if (process.platform === 'win32') list.push(path.join(process.env.SystemRoot || process.env.windir || 'C:\\Windows', 'Temp'));
  return list.filter(Boolean).map(realOr);
}

function defaultSafeRoots(skillRoots) {
  const home = os.homedir();
  const roots = TOOL_SAFE_DIRS.map((d) => path.join(home, d));
  for (const base of ['Roaming', 'Local']) {
    for (const app of ['Orca', 'T3', 'T3 Code']) roots.push(path.join(home, 'AppData', base, app));
  }
  const homeReal = realOr(home);
  for (const r of skillRoots || []) {
    if (!r || !fs.existsSync(r)) continue;
    const real = realOr(r);
    roots.push(real);
    // Parents of a skill root count as safe only while they are not the home folder or anything above it.
    let parent = path.dirname(real);
    while (parent !== path.dirname(parent) && !pathWithin(homeReal, parent)) {
      roots.push(parent);
      parent = path.dirname(parent);
    }
  }
  return roots.map(realOr);
}

/**
 * Validate one skill symlink at SessionStart before it is pinned.
 * Fails closed on hostile names, unresolvable links (ELOOP/ENOENT/ENOTDIR), temp and outside-root targets,
 * and targets whose SKILL.md is missing or not a regular file.
 *
 * Args:
 *     linkPath: the symlink (or junction) entry inside a skills root
 *     opts: { safeRoots } an explicit list that replaces the defaults (temp exclusion included);
 *           { skillRoots } the roots being snapshotted, used for the default safe roots
 *
 * Returns:
 *     { ok: true, realPath, rawTargetExact, skillMdSha256 } or { ok: false, reason }
 */
export function validateSkillSymlink(linkPath, opts = {}) {
  const fail = (reason) => ({ ok: false, reason });
  const link = path.resolve(linkPath);
  let st;
  try {
    st = fs.lstatSync(link);
  } catch (e) {
    return fail(`symlink unreadable (${e && e.code ? e.code : 'error'})`);
  }
  if (!st.isSymbolicLink()) return fail('entry is not a symlink');
  const nameBad = skillPathHostileReason(path.basename(link));
  if (nameBad) return fail(`entry name rejected: ${nameBad}`);
  let rawTargetExact;
  let realPath;
  try {
    rawTargetExact = fs.readlinkSync(link);
    realPath = fs.realpathSync.native(link);
  } catch (e) {
    return fail(`symlink does not resolve (${e && e.code ? e.code : 'error'})`);
  }
  const pathBad = skillPathHostileReason(realPath);
  if (pathBad) return fail(`resolved path rejected: ${pathBad}`);
  try {
    if (!fs.statSync(realPath).isDirectory()) return fail('symlink target is not a directory');
  } catch (e) {
    return fail(`symlink target unreadable (${e && e.code ? e.code : 'error'})`);
  }
  const explicit = Array.isArray(opts.safeRoots);
  // Temp exclusion runs FIRST, before any safe root: a temp folder is writable by any process, so a link into it is never trusted.
  if (!explicit && tempRoots().some((t) => pathWithin(realPath, t))) return fail('symlink target is inside a temp folder');
  const safe = explicit ? opts.safeRoots.map(realOr) : defaultSafeRoots(opts.skillRoots);
  if (!safe.some((r) => pathWithin(realPath, r))) return fail('symlink target is outside every safe root');
  const skillMd = path.join(realPath, 'SKILL.md');
  let mst;
  try {
    mst = fs.lstatSync(skillMd);
  } catch {
    return fail('symlink target has no SKILL.md');
  }
  if (mst.isSymbolicLink() || !mst.isFile()) return fail('SKILL.md in symlink target is not a regular file');
  const skillMdSha256 = crypto.createHash('sha256').update(fs.readFileSync(skillMd)).digest('hex');
  return { ok: true, realPath, rawTargetExact, skillMdSha256 };
}

function collectFileHashes(dir) {
  const files = {};
  const walkFiles = (d, rel) => {
    for (const ent of fs.readdirSync(d, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))) {
      const fp = path.join(d, ent.name);
      const rp = rel ? `${rel}/${ent.name}` : ent.name;
      const fst = fs.lstatSync(fp);
      if (fst.isDirectory()) walkFiles(fp, rp);
      else if (fst.isFile()) files[rp] = crypto.createHash('sha256').update(fs.readFileSync(fp)).digest('hex');
    }
  };
  walkFiles(dir, '');
  return files;
}

/**
 * Compare a live skill symlink to its signed pin.
 *
 * Args:
 *     full: the symlink path in the skills root
 *     pin: the pin from baseline.skills[n].pinsByDir[dir]
 *
 * Returns:
 *     A tamper reason string, or null when the link still matches its pin.
 */
function checkPinnedSymlink(full, pin) {
  for (const k of ['realPath', 'rawTargetExact', 'skillMdSha256', 'treeHash']) {
    if (typeof pin[k] !== 'string') return 'symlink pin malformed';
  }
  try {
    // rawTargetExact is compared byte for byte, so a case-variant retarget to the same folder is still caught.
    if (fs.readlinkSync(full) !== pin.rawTargetExact) return 'symlink retargeted (raw target changed)';
    const real = fs.realpathSync.native(full);
    if (real !== pin.realPath) return 'symlink retargeted (resolved path changed)';
    const skillMd = path.join(real, 'SKILL.md');
    const mst = fs.lstatSync(skillMd);
    if (mst.isSymbolicLink() || !mst.isFile()) return 'SKILL.md in symlink target is not a regular file';
    if (crypto.createHash('sha256').update(fs.readFileSync(skillMd)).digest('hex') !== pin.skillMdSha256) return 'mid-session SKILL.md drift';
    if (treeHash64(real) !== pin.treeHash) return 'mid-session treeHash drift';
  } catch (err) {
    return `symlink target check failed: ${err && err.message ? err.message : err}`;
  }
  return null;
}

export function computeSkillSnapshot(skillRoots, opts = {}) {
  const skills = {};
  const skillsByDir = {};
  const roots = Array.isArray(skillRoots) ? skillRoots : [skillRoots];
  for (const r of roots) {
    if (!r || !fs.existsSync(r)) continue;
    const rootAbs = path.resolve(r);
    const entries = fs.readdirSync(rootAbs, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    for (const e of entries) {
      const full = path.join(rootAbs, e.name);
      const st = fs.lstatSync(full);
      if (st.isSymbolicLink()) {
        // A link that fails validation (or whose target tree cannot be hashed) is left unpinned: verify then denies it.
        const v = validateSkillSymlink(full, { ...opts, skillRoots: roots });
        if (!v.ok) continue;
        let linkHash;
        try {
          linkHash = treeHash64(v.realPath);
        } catch {
          continue;
        }
        const linkKey = normDirKey(full);
        const pin = { realPath: v.realPath, rawTargetExact: v.rawTargetExact, skillMdSha256: v.skillMdSha256, treeHash: linkHash };
        const before = skills[e.name];
        skills[e.name] = before
          ? { ...before, pinsByDir: { ...(before.pinsByDir || {}), [linkKey]: pin } }
          : { dir: linkKey, treeHash: linkHash, files: collectFileHashes(v.realPath), byDir: {}, pinsByDir: { [linkKey]: pin } };
        continue;
      }
      if (!st.isDirectory()) continue;
      if (!fs.existsSync(path.join(full, 'SKILL.md'))) continue;
      const hash = treeHash64(full);
      const files = collectFileHashes(full);
      const dirKey = normDirKey(full);
      const prev = skills[e.name];
      const byDir = prev && prev.byDir
        ? { ...prev.byDir, [dirKey]: hash }
        : { ...(prev && prev.dir ? { [normDirKey(prev.dir)]: prev.treeHash } : {}), [dirKey]: hash };
      const entry = { skill: e.name, dir: dirKey, treeHash: hash, files, byDir };
      skills[e.name] = { dir: dirKey, treeHash: hash, files, byDir, ...(prev && prev.pinsByDir ? { pinsByDir: prev.pinsByDir } : {}) };
      skillsByDir[dirKey] = entry;
    }
  }
  return {
    schemaVersion: VENDOR_INDEX_SCHEMA_VERSION,
    hashAlgorithm: 'sha256',
    rollbackLatchPath: ROLLBACK_LATCH_PATH,
    soakGate: SOAK_GATE,
    skills,
    skillsByDir,
  };
}

export function verifySkillSnapshot(skillRoots, baseline) {
  if (!baseline || typeof baseline !== 'object' || !baseline.skills || typeof baseline.skills !== 'object') {
    return {
      ok: false,
      decision: 'deny',
      exitCode: EXIT_CODES.ERROR,
      tampered: [],
      added: [],
      removed: [],
      error: 'invalid or missing skill baseline snapshot',
    };
  }
  const useByDir = Boolean(baseline.skillsByDir && typeof baseline.skillsByDir === 'object');
  const normByDirMap = useByDir
    ? Object.fromEntries(Object.entries(baseline.skillsByDir).map(([k, v]) => [normDirKey(k), v]))
    : null;
  const tampered = [];
  const added = [];
  const removed = [];
  const seen = new Set();
  const seenDirsBySkill = new Map();
  const seenPins = new Set();
  const roots = Array.isArray(skillRoots) ? skillRoots : [skillRoots];
  for (const r of roots) {
    if (!r || !fs.existsSync(r)) continue;
    const rootAbs = path.resolve(r);
    for (const e of fs.readdirSync(rootAbs, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))) {
      const full = path.join(rootAbs, e.name);
      const st = fs.lstatSync(full);
      if (st.isSymbolicLink()) {
        // Only the HMAC-signed baseline.skills pin can vouch for a link; the unsigned skillsByDir is never consulted here.
        const linkKey = normDirKey(full);
        const signed = Object.hasOwn(baseline.skills, e.name) ? baseline.skills[e.name] : null;
        const pins = signed && signed.pinsByDir && typeof signed.pinsByDir === 'object' ? signed.pinsByDir : null;
        const pin = pins && Object.hasOwn(pins, linkKey) && pins[linkKey] && typeof pins[linkKey] === 'object' ? pins[linkKey] : null;
        if (!pin) {
          tampered.push({ skill: e.name, reason: 'symlink planted in skills directory' });
          continue;
        }
        seenPins.add(`${e.name}\0${linkKey}`);
        seen.add(useByDir ? linkKey : e.name);
        const bad = checkPinnedSymlink(full, pin);
        if (bad) tampered.push({ skill: e.name, reason: bad });
        continue;
      }
      if (!st.isDirectory()) continue;
      if (!fs.existsSync(path.join(full, 'SKILL.md'))) continue;
      const dirKey = normDirKey(full);
      const trackKey = useByDir ? dirKey : e.name;
      seen.add(trackKey);
      if (!seenDirsBySkill.has(e.name)) seenDirsBySkill.set(e.name, new Set());
      seenDirsBySkill.get(e.name).add(dirKey);
      const base = useByDir ? normByDirMap[dirKey] : baseline.skills[e.name];
      if (!base) {
        added.push(e.name);
        tampered.push({ skill: e.name, reason: 'skill added mid-session' });
        continue;
      }
      let expectedHash = base.treeHash;
      if (!useByDir && base.byDir && typeof base.byDir === 'object') {
        expectedHash = null;
        for (const [bk, bv] of Object.entries(base.byDir)) {
          if (normDirKey(bk) === dirKey) { expectedHash = bv; break; }
        }
      }
      if (!expectedHash) {
        added.push(e.name);
        tampered.push({ skill: e.name, reason: 'skill added mid-session' });
        continue;
      }
      try {
        const liveHash = treeHash64(full);
        if (liveHash !== expectedHash) {
          tampered.push({ skill: e.name, reason: 'mid-session treeHash drift', expected: expectedHash, actual: liveHash });
        }
      } catch (err) {
        tampered.push({ skill: e.name, reason: err.message });
      }
    }
  }
  if (useByDir) {
    for (const [dirKey, entry] of Object.entries(normByDirMap)) {
      if (!seen.has(dirKey)) {
        const name = entry?.skill || path.basename(dirKey);
        removed.push(name);
        tampered.push({ skill: name, reason: 'skill removed mid-session' });
      }
    }
  } else {
    for (const [name, entry] of Object.entries(baseline.skills)) {
      if (!seen.has(name)) {
        removed.push(name);
        tampered.push({ skill: name, reason: 'skill removed mid-session' });
      } else if (entry && entry.byDir && typeof entry.byDir === 'object') {
        const seenDirs = seenDirsBySkill.get(name) || new Set();
        for (const dirKey of Object.keys(entry.byDir)) {
          if (!seenDirs.has(normDirKey(dirKey))) {
            removed.push(name);
            tampered.push({ skill: name, reason: 'skill removed mid-session' });
          }
        }
      }
    }
  }
  // A pinned link that is gone (removed, or swapped for a directory) is a removal even when the skill name is still present.
  for (const [name, entry] of Object.entries(baseline.skills)) {
    if (!entry || !entry.pinsByDir || typeof entry.pinsByDir !== 'object') continue;
    for (const pinKey of Object.keys(entry.pinsByDir)) {
      if (seenPins.has(`${name}\0${normDirKey(pinKey)}`)) continue;
      if (tampered.some((t) => t.skill === name && t.reason === 'skill removed mid-session')) continue;
      removed.push(name);
      tampered.push({ skill: name, reason: 'skill removed mid-session' });
    }
  }
  const ok = tampered.length === 0;
  return {
    ok,
    decision: ok ? 'allow' : 'deny',
    exitCode: ok ? EXIT_CODES.CLEAN : EXIT_CODES.POLICY_BLOCK,
    tampered,
    added,
    removed,
  };
}

export function loadVendorIndex(indexPath, opts = {}) {
  try {
    const abs = path.resolve(indexPath);
    const st = fs.lstatSync(abs);
    if (st.isSymbolicLink() || !st.isFile()) {
      const err = `vendor-index.json is not a regular file: ${toPosix(abs)}`;
      logSkillScanError({ logPath: opts.logPath, cwd: opts.cwd, cause: err, code: 'VENDOR_INDEX_INVALID' });
      return { ok: false, decision: 'deny', exitCode: EXIT_CODES.ERROR, error: err };
    }
    const raw = fs.readFileSync(abs, 'utf8');
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || parsed.schemaVersion !== VENDOR_INDEX_SCHEMA_VERSION) {
      const err = `vendor-index.json missing or unsupported schemaVersion (expected ${VENDOR_INDEX_SCHEMA_VERSION})`;
      logSkillScanError({ logPath: opts.logPath, cwd: opts.cwd, cause: err, code: 'VENDOR_INDEX_SCHEMA' });
      return { ok: false, decision: 'deny', exitCode: EXIT_CODES.ERROR, error: err };
    }
    if (!parsed.plugins || typeof parsed.plugins !== 'object' || !parsed.skillGroups || typeof parsed.skillGroups !== 'object') {
      const err = 'vendor-index.json missing plugins or skillGroups sections';
      logSkillScanError({ logPath: opts.logPath, cwd: opts.cwd, cause: err, code: 'VENDOR_INDEX_SCHEMA' });
      return { ok: false, decision: 'deny', exitCode: EXIT_CODES.ERROR, error: err };
    }
    for (const [section, map] of [['plugins', parsed.plugins], ['skillGroups', parsed.skillGroups]]) {
      for (const [name, entry] of Object.entries(map)) {
        if (!entry || typeof entry.hash !== 'string' || !SHA256_RE.test(entry.hash)) {
          const err = `vendor-index.json ${section}.${name} has invalid 64-hex SHA-256 hash`;
          logSkillScanError({ logPath: opts.logPath, cwd: opts.cwd, cause: err, code: 'VENDOR_INDEX_HASH' });
          return { ok: false, decision: 'deny', exitCode: EXIT_CODES.ERROR, error: err };
        }
      }
    }
    return { ok: true, decision: 'allow', exitCode: EXIT_CODES.CLEAN, index: parsed };
  } catch (e) {
    const err = `unreadable or corrupt vendor-index.json: ${e.message}`;
    logSkillScanError({ logPath: opts.logPath, cwd: opts.cwd, cause: err, code: 'VENDOR_INDEX_READ' });
    return { ok: false, decision: 'deny', exitCode: EXIT_CODES.ERROR, error: err };
  }
}

export function verifyVendorEntry(vendorDir, index, section, name) {
  if (!index || !index[section] || !Object.hasOwn(index[section], name)) {
    return { ok: false, decision: 'deny', exitCode: EXIT_CODES.POLICY_BLOCK, reason: `${name} not in owner-rooted vendor-index.json` };
  }
  const entry = index[section][name];
  if (!entry || typeof entry.hash !== 'string' || !SHA256_RE.test(entry.hash)) {
    return { ok: false, decision: 'deny', exitCode: EXIT_CODES.POLICY_BLOCK, reason: `${name} missing valid 64-hex hash` };
  }
  const sub = section === 'plugins' ? 'plugins' : 'skills';
  const folder = path.join(vendorDir, sub, name);
  if (!fs.existsSync(folder)) {
    return { ok: false, decision: 'deny', exitCode: EXIT_CODES.POLICY_BLOCK, reason: `missing vendor folder for ${name}` };
  }
  try {
    const actual = treeHash64(folder);
    const a = Buffer.from(actual, 'hex');
    const b = Buffer.from(entry.hash, 'hex');
    if (!crypto.timingSafeEqual(a, b)) {
      return { ok: false, decision: 'deny', exitCode: EXIT_CODES.POLICY_BLOCK, reason: `treeHash mismatch for ${name}`, expected: entry.hash, actual };
    }
    return { ok: true, decision: 'allow', exitCode: EXIT_CODES.CLEAN, treeHash: actual };
  } catch (e) {
    return { ok: false, decision: 'deny', exitCode: EXIT_CODES.POLICY_BLOCK, reason: e.message };
  }
}

// Pure zero-dep USTAR/PAX tar reader: extracts only regular files and directories, refusing symlinks, hardlinks,
// device nodes, absolute paths, and .. traversal before writing anything to disk.
function extractSafeTar(tarBuf, stagingDir) {
  let offset = 0;
  let fileCount = 0;
  let totalBytes = 0;
  let paxPath = null;
  const readStr = (start, len) => {
    const slice = tarBuf.subarray(start, start + len);
    const nul = slice.indexOf(0);
    return (nul >= 0 ? slice.subarray(0, nul) : slice).toString('utf8');
  };
  const readOctal = (start, len) => {
    const raw = readStr(start, len).trim();
    return raw ? parseInt(raw, 8) : 0;
  };
  while (offset + 512 <= tarBuf.length) {
    const hdr = tarBuf.subarray(offset, offset + 512);
    if (hdr.every((b) => b === 0)) break;
    const name = readStr(offset, 100);
    const prefix = readStr(offset + 345, 155);
    const typeFlag = String.fromCharCode(tarBuf[offset + 156] || 0x30);
    const size = readOctal(offset + 124, 12);
    offset += 512;
    if (!Number.isFinite(size) || size < 0 || offset + size > tarBuf.length) {
      throw new Error('corrupt tar archive entry size');
    }
    const payload = tarBuf.subarray(offset, offset + size);
    const padded = Math.ceil(size / 512) * 512;
    offset += padded;

    if (typeFlag === 'x' || typeFlag === 'g') {
      const paxText = payload.toString('utf8');
      const m = /\d+\s+path=([^\n]+)\n/.exec(paxText);
      if (m && typeFlag === 'x') paxPath = m[1];
      continue;
    }

    const rawRel = paxPath || (prefix ? `${prefix}/${name}` : name);
    paxPath = null;
    const cleanRel = rawRel.replace(/\\/g, '/').replace(/^\.\//, '').replace(/\/+$/, '');
    if (!cleanRel) continue;
    if (cleanRel.startsWith('/') || /^[A-Za-z]:/.test(cleanRel) || cleanRel.split('/').some((seg) => seg === '..' || seg === '')) {
      throw new Error(`unsafe archive path rejected: ${rawRel}`);
    }

    if (typeFlag === '5') {
      fs.mkdirSync(path.join(stagingDir, cleanRel), { recursive: true });
      continue;
    }
    if (typeFlag === '0' || typeFlag === '\0') {
      fileCount += 1;
      totalBytes += size;
      if (fileCount > MAX_ARCHIVE_FILES || totalBytes > MAX_ARCHIVE_BYTES) {
        throw new Error('archive exceeds file count or byte budget');
      }
      const outPath = path.join(stagingDir, cleanRel);
      fs.mkdirSync(path.dirname(outPath), { recursive: true });
      fs.writeFileSync(outPath, payload);
      continue;
    }
    throw new Error(`unsafe tar entry type (${typeFlag}) rejected: ${rawRel}`);
  }
}

export function quarantineGitArchive({ repo, commitSha, destDir, quarantineRoot = null, allowedScriptHashes = null }) {
  if (typeof commitSha !== 'string' || !COMMIT_SHA_RE.test(commitSha)) {
    return {
      ok: false,
      decision: 'deny',
      exitCode: EXIT_CODES.POLICY_BLOCK,
      reason: `R6_COMMIT_SHA_REQUIRED: expected 40-hex commit SHA, got ${JSON.stringify(commitSha)}`,
    };
  }
  if (typeof repo !== 'string' || !repo.trim() || repo.trim().startsWith('-') || /^ext::/i.test(repo.trim())) {
    return {
      ok: false,
      decision: 'deny',
      exitCode: EXIT_CODES.POLICY_BLOCK,
      reason: 'R6_UNSAFE_REPO: invalid repository path',
    };
  }
  const destAbs = path.resolve(destDir);
  if (fs.existsSync(destAbs)) {
    return {
      ok: false,
      decision: 'deny',
      exitCode: EXIT_CODES.POLICY_BLOCK,
      reason: `R6_DEST_EXISTS: refusing to overwrite existing destination ${toPosix(destAbs)}`,
    };
  }

  const qParent = quarantineRoot ? path.resolve(quarantineRoot) : path.dirname(destAbs);
  fs.mkdirSync(qParent, { recursive: true });
  const staging = path.join(qParent, `.skill-quarantine-${process.pid}-${crypto.randomBytes(6).toString('hex')}`);
  fs.mkdirSync(staging, { mode: 0o700 });
  try {
    const cleanEnv = Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^GIT_/i.test(k)));
    cleanEnv.GIT_CONFIG_NOSYSTEM = '1';
    cleanEnv.GIT_CONFIG_GLOBAL = process.platform === 'win32' ? 'NUL' : '/dev/null';
    const gitRes = spawnSync(
      'git',
      [
        '-C', path.resolve(repo),
        '-c', 'core.fsmonitor=false',
        '-c', 'protocol.ext.allow=never',
        'archive',
        '--format=tar',
        commitSha,
      ],
      {
        cwd: path.dirname(process.execPath),
        env: cleanEnv,
        maxBuffer: MAX_ARCHIVE_BYTES + 1024 * 1024,
        windowsHide: true,
      },
    );
    if (gitRes.status !== 0 || !Buffer.isBuffer(gitRes.stdout) || gitRes.stdout.length === 0) {
      throw new Error(`git archive failed: ${String(gitRes.stderr || '').trim() || `exit ${gitRes.status}`}`);
    }
    extractSafeTar(gitRes.stdout, staging);
    const scan = scanSkillTree(staging, { allowedScriptHashes });
    if (!scan.ok) {
      return {
        ok: false,
        decision: 'deny',
        exitCode: EXIT_CODES.POLICY_BLOCK,
        reason: 'R6_QUARANTINE_SCAN_FAILED',
        findings: scan.findings,
      };
    }
    fs.mkdirSync(path.dirname(destAbs), { recursive: true });
    fs.renameSync(staging, destAbs);
    return {
      ok: true,
      decision: 'allow',
      exitCode: EXIT_CODES.CLEAN,
      commitSha,
      treeHash: scan.treeHash,
      destDir: toPosix(destAbs),
    };
  } catch (err) {
    return {
      ok: false,
      decision: 'deny',
      exitCode: EXIT_CODES.POLICY_BLOCK,
      reason: `R6_QUARANTINE_ABORTED: ${err.message}`,
    };
  } finally {
    try {
      if (fs.existsSync(staging)) fs.rmSync(staging, { recursive: true, force: true });
    } catch { /* best-effort cleanup */ }
  }
}

export function buildShadowSoakRow({ clean = true, fp = 0, blocked = 0, at = new Date().toISOString() }) {
  const body = {
    at: String(at).replace(/[^\x20-\x7E]/g, ''),
    gateId: SOAK_GATE,
    clean: Boolean(clean),
    fp: Number(fp) || 0,
    blocked: Number(blocked) || 0,
    rollbackLatchPath: ROLLBACK_LATCH_PATH,
  };
  const rowSha256 = crypto.createHash('sha256').update(JSON.stringify(body)).digest('hex');
  return { ...body, rowSha256 };
}
