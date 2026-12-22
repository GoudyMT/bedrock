#!/usr/bin/env node
// Release notes audit (rule:post-merge-check): the checks a script can see in public prose. It cannot tell whether a
// claim is true; each claim is still audited by hand to the file, test or measurement that proves it.
//
// Usage: node audit.mjs <notes.md> <version>   (run from the project folder, so package.json is found)
// Exit 0 = clean; 1 = faults, one per line.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';

const SELF = fileURLToPath(import.meta.url);
const toPosix = (p) => p.split(path.sep).join('/');
const fold = (p) => (process.platform === 'win32' || process.platform === 'darwin' ? p.toLowerCase() : p);
function hasLink(p) {
  let cur = path.resolve(p);
  for (;;) {
    try {
      if (fs.lstatSync(cur).isSymbolicLink() && !(process.platform === 'darwin' && ['/var', '/tmp', '/etc'].includes(cur))) return true;
    } catch (e) {
      if (e.code !== 'ENOENT' && e.code !== 'ENOTDIR') return true;
    }
    const up = path.dirname(cur);
    if (up === cur) return false;
    cur = up;
  }
}
const realOf = (p) => { try { return fs.realpathSync.native(p); } catch { return path.resolve(p); } };
function gitRootOf(startDir) {
  let cur = realOf(startDir);
  for (;;) {
    try { if (fs.existsSync(path.join(cur, '.git'))) return cur; } catch { /* keep walking */ }
    const up = path.dirname(cur);
    if (up === cur) return null;
    cur = up;
  }
}
function insideDir(child, parent) {
  if (!child || !parent) return false;
  const c = fold(path.resolve(child));
  const p = fold(path.resolve(parent));
  const sep = p.endsWith(path.sep) ? p : p + path.sep;
  return c === p || c.startsWith(sep);
}
const MIRROR_SKILL_RE = /^(.*)\/(\.agents|\.codex|\.claude)\/skills\//i;
const AGENTS_DIR_RE = /(?:^|\/)\.(?:agents|codex)(?:\/|$)/i;
const USER_CLAUDE_REAL = realOf(path.join(os.homedir(), '.claude'));
const MIRROR_INFO = (() => {
  for (const p of [SELF, realOf(SELF)]) {
    const m = MIRROR_SKILL_RE.exec(toPosix(p));
    if (!m) continue;
    const parent = m[1] || '/';
    if (m[2].toLowerCase() === '.claude') {
      const dotClaude = path.join(parent, m[2]);
      if (!fs.existsSync(path.join(parent, '.git')) || fold(realOf(dotClaude)) === fold(USER_CLAUDE_REAL)) continue;
    }
    return { mirror: true, repoRoot: gitRootOf(parent) || realOf(parent) };
  }
  return { mirror: false, repoRoot: null };
})();
const IS_MIRROR = MIRROR_INFO.mirror;
function kitRoot() {
  if (!IS_MIRROR) return path.resolve(path.dirname(SELF), '..', '..');
  const rawHome = path.resolve(process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), '.claude'));
  if (AGENTS_DIR_RE.test(toPosix(rawHome))) throw new Error('K539: refusing kit home inside .agents');
  if (hasLink(rawHome)) throw new Error('K539: invalid or linked kit home');
  let stHome, realHome;
  try { stHome = fs.lstatSync(rawHome); realHome = fs.realpathSync.native(rawHome); } catch { throw new Error(`K539: installed kit home missing at ${rawHome}`); }
  if (stHome.isSymbolicLink() || !stHome.isDirectory() || AGENTS_DIR_RE.test(toPosix(realHome))) throw new Error('K539: invalid or linked kit home');
  if (insideDir(realHome, MIRROR_INFO.repoRoot) || insideDir(realHome, gitRootOf(process.cwd()))) throw new Error('K539: refusing kit home inside repository');
  for (const [name, fn] of [['kit-install.json', 'isFile'], ['kit-tools', 'isDirectory'], ['kit-hooks', 'isDirectory']]) {
    let st;
    try { st = fs.lstatSync(path.join(realHome, name)); } catch { throw new Error(`K539: missing ${name} in ${realHome}`); }
    if (st.isSymbolicLink() || !st[fn]()) throw new Error(`K539: invalid or linked ${name} in ${realHome}`);
  }
  let installMeta;
  try { installMeta = JSON.parse(fs.readFileSync(path.join(realHome, 'kit-install.json'), 'utf8')); } catch { throw new Error(`K539: invalid kit-install.json in ${realHome}`); }
  if (!installMeta || typeof installMeta !== 'object' || Array.isArray(installMeta) || typeof installMeta.version !== 'string' || !installMeta.version.trim()) {
    throw new Error(`K539: invalid kit-install.json in ${realHome}`);
  }
  return realHome;
}
const KIT_ROOT = kitRoot();
const req = createRequire(import.meta.url);
function kitPath(...parts) {
  const target = path.resolve(KIT_ROOT, ...parts);
  if (!IS_MIRROR) return target;
  const base = fold(KIT_ROOT.endsWith(path.sep) ? KIT_ROOT : KIT_ROOT + path.sep);
  if (!fold(target).startsWith(base)) throw new Error(`K539: helper escapes kit root: ${parts.join('/')}`);
  const relParts = path.relative(KIT_ROOT, target).split(path.sep).filter(Boolean);
  let cur = KIT_ROOT;
  for (let i = 0; i < relParts.length - 1; i++) {
    cur = path.join(cur, relParts[i]);
    let stSeg;
    try { stSeg = fs.lstatSync(cur); } catch { throw new Error(`K539: missing helper ${parts.join('/')}`); }
    if (stSeg.isSymbolicLink() || !stSeg.isDirectory()) throw new Error(`K539: helper escapes kit root: ${parts.join('/')}`);
  }
  let st, realTarget;
  try { st = fs.lstatSync(target); realTarget = fs.realpathSync.native(target); } catch { throw new Error(`K539: missing helper ${parts.join('/')}`); }
  if (st.isSymbolicLink() || !st.isFile() || fold(realTarget) !== fold(target) || !fold(realTarget).startsWith(base) || AGENTS_DIR_RE.test(toPosix(realTarget))) throw new Error(`K539: helper escapes kit root: ${parts.join('/')}`);
  return realTarget;
}
const safeSpawn = req(kitPath('kit-tools', 'audits', 'safe-spawn.cjs'));

// PR Body v4 public readability gate (L1.4, from 2.3.0): code-constant shadow/observe mode until soak graduation.
const PR_BODY_V4_GATE_MODE = 'shadow';
const rawArgs = process.argv.slice(2);
const v4Enforce = rawArgs.includes('--v4-enforce') || PR_BODY_V4_GATE_MODE === 'enforce';
// L1.6 Flowers First (from 2.4.1): warn-only while it soaks. The soak ends after minRuns clean runs and the owner's yes
// (a change to this constant, made by the owner); no latch file and no environment variable can switch it, and a rollback
// is the owner's git revert. --flowers-enforce is the check's own test switch, never a setting.
const FLOWERS_FIRST_GATE_MODE = 'shadow';
const FLOWERS_SOAK = { id: 'shadow-intake-168-pr-visuals-bespoke', minRuns: 10, rollbackLatchPath: null };
const flowersEnforce = rawArgs.includes('--flowers-enforce') || FLOWERS_FIRST_GATE_MODE === 'enforce';
const posArgs = rawArgs.filter((a) => a !== '--v4-enforce' && a !== '--flowers-enforce');
const [file, version] = posArgs;
if (!file || !version) {
  console.log('Usage: node audit.mjs <notes.md> <version>');
  process.exit(2);
}
const semverFrom = (ver, floor) => {
  const p = String(ver || '').replace(/^v/, '').split('.').map(Number);
  if (p.length !== 3 || p.some((n) => !Number.isInteger(n) || n < 0)) return false;
  for (let i = 0; i < 3; i++) if (p[i] !== floor[i]) return p[i] > floor[i];
  return true;
};
const text = fs.readFileSync(file, 'utf8');
const flatText = text.replace(/\r\n?/g, '\n');
const faults = [];
const lines = flatText.split('\n');
const each = (re, what) => lines.forEach((l, i) => { if (re.test(l)) faults.push(`line ${i + 1}: ${what}`); });

each(/[^\x20-\x7E\r\n]/, 'non-ASCII character (public prose is ASCII)');
// K96 (build 12): a flag in code is code, not a dash, as the build record's check reads it: the dash rule reads prose,
// with code spans and fenced code blocks left out.
// Read as CommonMark does (the build 12 sweep): a fence opens with up to 3 spaces and 3 or more of one mark (a
// backtick fence's info has no backtick), and closes only with the same mark, at least as long, and nothing after it;
// a code span closes only on a run of backticks as long as the one that opened it.
// A code span may run onto the next line inside one paragraph (the build 13 sweep: read a line at a time, a span's
// closing mark paired with the next span's opening one and hid the prose between them), so spans are taken from the
// fence-free text whole, never across a blank line, and their marks and contents become spaces in place.
let fence = null;
const fenceFree = lines.map((l) => {
  if (fence) {
    const close = /^ {0,3}(`+|~+)\s*$/.exec(l);
    if (close && close[1][0] === fence[0] && close[1].length >= fence.length) fence = null;
    return '';
  }
  const open = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(l);
  if (open && !(open[1][0] === '`' && open[2].includes('`'))) { fence = open[1]; return ''; }
  return l;
});
const blank = (m) => m.replace(/[^\n]/g, ' ');
const prose = fenceFree.join('\n').replace(/(`+)(?!`)((?:(?!\n[ \t]*\n)[\s\S])*?[^`])\1(?!`)/g, blank).split('\n');
prose.forEach((p, i) => { if (/(^|[^-])--([^-]|$)/.test(p)) faults.push(`line ${i + 1}: double hyphen (public prose is dash-free)`); });
// How the release was made is never public text: tool names, agent words, and "written by AI" phrasing, in prose or in
// code, since the page shows both. A product feature that uses AI ("answers with your own AI key") is a claim about
// the product, so bare "AI" is not flagged. K102 (build 13): a path is a file's name, not a tool reference, so a path
// such as .claude/loop-state.json or ~/.claude/kit-tools is read without its words, wherever it sits.
// In code, a lowercase name is a program or a key (the `claude` command whose version the kit checks), so code is read
// for the products' own capitalized names and the how-it-was-made phrases; prose is read for every word, in any case.
const pathless = (l) => l.replace(/[^\s`'"()<>]*[/\\][^\s`'"()<>]*|(?<![\w.])\.[A-Za-z][\w.-]*/g, ' ');
const TOOL_WORDS = /\b(Claude|ChatGPT|GPT-?\d*|Copilot|subagents?|coding agents?|AI agents?|assistant model|language model)\b/i;
const TOOL_NAMES = /\b(Claude|ChatGPT|GPT-?\d*|Copilot)\b/;
lines.forEach((l, i) => { if (TOOL_WORDS.test(pathless(prose[i])) || TOOL_NAMES.test(pathless(l))) faults.push(`line ${i + 1}: AI or tool reference`); });
each({ test: (l) => /\b(written|generated|built|reviewed|drafted|made|coded) (by|with) (an? )?(AI|LLM|model|agent)/i.test(pathless(l)) }, 'AI or tool reference (how it was made)');
each(/\]\((?:\.\.?\/)*(?:_|docs\/(?:plans|sweeps|superpowers)\/)[^)]*\)/, 'link into gitignored notes');
each(/\b\d[\d,]* (?:tests?|mutants?|findings?)\b|\b(?:fixed|closed|resolved) \d[\d,]* (?:bugs?|issues?|defects?)\b|\b(?:vitest|playwright|eslint|test suite|lint)\b/i, 'test or tooling tally (say what users get)');

// The agents' confirmation phrase never goes out (rule:agent-canary). Check every active phrase returned by
// canaryPhrases() (sweep record plus main checkout standards), falling back to an inline lookup when copied standalone.
{
  const words = (s) => ` ${String(s || '').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim()} `;
  let phrases = null;
  try {
    const { canaryPhrases } = await import(pathToFileURL(kitPath('kit-tools', 'audits', 'canary-phrase.mjs')).href);
    phrases = canaryPhrases(process.cwd());
  } catch (e) { if (IS_MIRROR || /^K539:/.test(e?.message)) throw e; /* standalone copy without canary-phrase.mjs */ }
  if (phrases === null) {
    phrases = [];
    const seen = new Set();
    const add = (p) => { const w = words(p); if (w.trim() && !seen.has(w)) { seen.add(w); phrases.push(p); } };
    const common = safeSpawn.gitRead(process.cwd(), ['rev-parse', '--path-format=absolute', '--git-common-dir'], { encoding: 'utf8' });
    if (common.status === 0) {
      const commonDir = common.stdout.trim();
      const root = path.dirname(commonDir);
      try {
        const rec = JSON.parse(fs.readFileSync(path.join(commonDir, 'kit-sweep-rules.json'), 'utf8'));
        const head = safeSpawn.gitRead(process.cwd(), ['rev-parse', 'HEAD'], { encoding: 'utf8' });
        if (rec && head.status === 0 && rec.head === head.stdout.trim()) {
          if (typeof rec.phrase === 'string') add(rec.phrase);
          if (typeof rec.file === 'string' && rec.file.trim()) {
            const commonReal = fs.realpathSync.native(commonDir);
            const target = path.resolve(commonDir, rec.file);
            const targetReal = fs.realpathSync.native(target);
            const rel = path.relative(commonReal, targetReal);
            const parts = rel.split(path.sep);
            const st = fs.lstatSync(target);
            if (rel && rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel) && parts.length >= 2 && parts[0].startsWith('kit-sweep-') && st.isFile() && !st.isSymbolicLink()) {
              const hit = fs.readFileSync(targetReal, 'utf8').match(/^\s*Confirmation phrase: .* with: (.+?)\s*$/m);
              if (hit) add(hit[1]);
            }
          }
        }
      } catch { /* no sweep record: read the main checkout */ }
      const index = path.join(root, 'standards', 'INDEX.md');
      // An older index holds both rows, and a custom adapter file is named on its own row, so that row wins.
      const rows = fs.existsSync(index) ? fs.readFileSync(index, 'utf8') : '';
      const row = rows.match(/^\|\s*agent-team-adapter\s*\|[^|\n]*\|\s*`([^`]+)`/m) || rows.match(/^\|\s*swarm-contract\s*\|[^|\n]*\|\s*`([^`]+)`/m);
      const p = path.join(root, row ? row[1] : 'standards/agent-teams.md');
      const m = fs.existsSync(p) && fs.readFileSync(p, 'utf8').match(/^\s*Confirmation phrase: .* with: (.+?)\s*$/m);
      if (m) add(m[1]);
    }
  }
  const hay = words(text);
  if (phrases.some((p) => hay.includes(words(p)))) faults.push('the agents\' confirmation phrase appears; it never goes in public text');
}

// No attribution block in public notes (rule:outward-acts). This skill is user level, so it keeps its own copy of the
// project's .claude/no-attribution.mjs check; a test holds both to one corpus.
const ENTITIES = { nbsp: ' ', lt: '<', gt: '>', amp: '&', quot: '"' };
const BY = 'requested(?:[\\s*_~-]|<[^>\\n]*>)*by(?![a-z0-9])';
const LEAD = '(?:[ \\t>#*_`~|+\\-[\\]()]|\\d+[.)]\\s|<[^>\\n]*>)*';
const AT_START = new RegExp(`^(${LEAD})(${BY})`, 'gim');
const STYLED = new RegExp(`(?:[_*~[(|]|(?<!-)>|=["'])\\s*${BY}|${BY}\\s*(?:\\*\\*|@|\\[)`, 'i');

// Disguises fall away first: entities, invisible characters, odd spaces, and the wrappers that hide a line from view.
const plain = (text) => text
	// A browser reads a number, and the five names below, with no semicolon too (&#82equested).
	.replace(/&(?:#(\d+);?|#x([\da-f]+);?|([a-z]+);|(nbsp|lt|gt|amp|quot))/gi, (_, dec, hex, name, bare) => {
		if (name || bare) return ENTITIES[(name || bare).toLowerCase()] ?? '';
		const code = dec ? Number(dec) : parseInt(hex, 16);
		return code > 0x10FFFF ? ' ' : String.fromCodePoint(code);
	})
	.replace(/[\p{Cf}\x00-\x08\x0B\x0E-\x1F\x7F]/gu, '')
	.replace(/[\u00A0\u2000-\u200A\u202F\u205F\u3000]/g, ' ')
	.replace(/<!-{2,}|-{2,}>|^\[[^\]\n]*\]:\s*(?:#|<>)\s*[("']/gm, '\n');
// Markup inside a word hides it from the reader of the source, not the page: Re**quested**, Req<b></b>uested.
// Tags and empty links come out until none is left, as uncommented() does for comments, so no removal can join a new one;
// a lone angle bracket left over goes too, so no part of a tag survives.
const untagged = (text) => { let t = String(text), was; do { was = t; t = t.replace(/<[^>\n]*>/g, '').replace(/!?\[\]\([^)\n]*\)/g, ''); } while (t !== was); return t.replace(/[<>]/g, ''); };
const unbroken = (text) => untagged(text).replace(/(?<=\w)(\*{1,2}|_{1,2}|~~)(?=\w)|(?<=\w)(\*{1,2}|_{1,2}|~~)(?=\s+by\b)/gi, '');

// A code span in a sentence is prose about the line; one alone on its line is the line.
const noSpans = (body) => body.replace(/\[[xX]\]/g, ' ').replace(/(?<!\\)`[^`\n]*(?<!\\)`(?=[^\n]*\w)/g, ' ');

// At the start of a line, unless a plain lowercase "requested by" only continues the sentence above it.
function startsLine(body) {
	for (const m of body.matchAll(AT_START)) {
		const before = body.slice(0, m.index).split(/\r?\n|\r/);
		const above = before.length > 1 ? before[before.length - 2].trim() : '';
		// A list item's wrapped text continues its sentence too ("- the cleanup that was" / "  requested by ...").
		const listItem = /^([-*+]|\d+[.)])\s+\S/.test(above) && !/[.!?:]$/.test(above);
		if (m[1].trim() || !/^r/.test(m[2]) || !above || /^[#|>]/.test(above) || (/^-/.test(above) && !listItem)) return true;
	}
	return false;
}
// K143 (build 18): a comment inside a line is hidden on the page (Re<!---->quested by), so the text is also read with
// each one taken out, again until none is left (Re<!-<!---->->quested leaves Re<!-->quested, itself an empty comment).
const uncommented = (text) => { let t = String(text), was; do { was = t; t = t.replace(/<!--(?:>|->|[\s\S]*?-->)/g, ''); } while (t !== was); return t; };
{
  const body = plain(text);
  const prose = noSpans(body);
  const joined = noSpans(plain(uncommented(text)));
  if ([body, unbroken(body), joined, unbroken(joined)].some((p) => /claude-projects-attribution/i.test(p)) || [prose, unbroken(prose), joined, unbroken(joined)].some((p) => startsLine(p) || STYLED.test(p))) faults.push('an attribution block: no such marker or Requested by line goes in a release body');
}

const top = safeSpawn.gitRead(process.cwd(), ['rev-parse', '--show-toplevel'], { encoding: 'utf8' });
const root = top.status === 0 && top.stdout.trim() ? top.stdout.trim() : process.cwd();
let cardFormat = undefined;
try {
  const cfgPath = path.join(root, 'kit.config.json');
  const st = fs.lstatSync(cfgPath);
  if (st.isSymbolicLink() || !st.isFile()) faults.push('kit.config.json is not a plain file');
  else {
    const parsedCfg = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
    if (!parsedCfg || typeof parsedCfg !== 'object' || Array.isArray(parsedCfg)) faults.push('kit.config.json is not a JSON object');
    else cardFormat = parsedCfg.cardFormat;
  }
} catch (e) {
  if (e && e.code !== 'ENOENT') faults.push(`kit.config.json is unreadable or corrupt (${e.code || e.message})`);
}
let record = null;
const namedVer = version.replace(/^v/, '');
if (/^[\w.+-]+$/.test(namedVer)) {
  try { record = JSON.parse(fs.readFileSync(path.join(root, 'docs', 'builds', `${namedVer}.json`), 'utf8')); } catch { /* no record */ }
}

// K125: a Visuals section is checked by the script that writes it, kept beside the PR audits in the Claude folder.
// Any heading named Visuals, or a Visuals fold, is checked, so a wrong level or form is named, never skipped.
// 1.58.0 (EVT-0238): a section of commit-pinned screenshots passes with no paired Before image and no metrics table (the
// shared check reads it); a Screenshot image outside the section is never left unchecked.
const hasVisuals = /^#{1,6}[ \t]*Visuals[ \t]*$|<summary>\s*Visuals:/im.test(flatText);
const hasShots = /!\[Screenshot: /i.test(flatText);
// Release Notes v2 (EVT-0335): the H1 is "# <Brand>: <Title> (v<ver>)"; its Visuals section is a caption and pinned
// pictures, checked below in the shared check's pictures shape, not the metrics table of the older notes. A first line
// that ends "(v<ver>)" or notes with a "## What's new" section read as v2, so a malformed v2 title fails its own check
// rather than passing as v1 notes; v1 notes ("# <Brand> v<ver>") carry neither.
const firstLine = lines[0];
const V2 = /^#\s.*\(v\d+\.\d+\.\d+\)\s*$/.test(firstLine) || /^## What's new[ \t]*$/m.test(flatText);
if (V2) {
  const h1 = /^# ([^:#\n]+): ([^\n]+) \(v(\d+\.\d+\.\d+)\)$/.exec(firstLine);
  const brand = h1 ? h1[1] : '';
  const title = h1 ? h1[2] : '';
  const titleWords = title.split(' ').filter(Boolean);
  if (!h1) faults.push('line 1: release notes v2 open "# <Brand>: <Title> (v<version>)"');
  else if (brand !== brand.trim() || !/^[A-Za-z0-9][\x20-\x7e]{0,39}$/.test(brand)) faults.push('line 1: the brand is not a plain name (ASCII, up to 40 characters)');
  else if (title !== title.trim() || /\s{2,}/.test(title) || title.length > 32 || titleWords.length < 2 || titleWords.length > 4) faults.push('line 1: the title is not 2 to 4 plain words within 32 characters');
  else if (/(^|[\s-])(?:B\d+|Build[\s-]*\d+)\b/i.test(title)) faults.push('line 1: the title names a build number');
}
const bespokeActive = V2 && /^\d+\.\d+\.\d+$/.test(namedVer) && semverFrom(namedVer, [2, 4, 1]) && cardFormat !== 'value';
if (hasVisuals || hasShots || bespokeActive) {
  const { checkSection, locateAll, repoOf } = await import(pathToFileURL(kitPath('kit-tools', 'audits', 'visuals.mjs')).href);
  const flat = flatText;
  if (hasVisuals || bespokeActive) {
    const origin = safeSpawn.gitRead(root, ['remote', 'get-url', 'origin'], { encoding: 'utf8' });
    // From 2.4.1 the pictures are also read for L1.5: 2 to 6, each drawn for this release (visuals.mjs).
    const l15 = bespokeActive ? { version: namedVer, root } : {};
    const secFaults = checkSection(flat, '##', { require: bespokeActive, repo: origin.status === 0 ? repoOf(origin.stdout) : undefined, record, pictures: V2, ...l15 });
    const visHeadIdx = flat.split('\n').findIndex((l) => /^#{1,6}[ \t]*Visuals[ \t]*$|<summary>\s*Visuals:/i.test(l));
    const visHeadLine = visHeadIdx >= 0 ? visHeadIdx + 1 : 1;
    faults.push(...secFaults.map((f) => (V2 && !/^line \d+:/.test(f) ? `line ${visHeadLine}: ${f}` : f)));
  }
  const inside = locateAll(flat);
  let at = 0;
  flat.split('\n').forEach((l, i) => {
    if (/!\[Screenshot: /i.test(l) && !inside.some((s) => at >= s.start && at < s.end)) faults.push(`line ${i + 1}: a screenshot belongs inside the Visuals section`);
    at += l.length + 1;
  });
} else if (/->|\||\bto\b/.test(flatText)) {
  // K149: notes that claim a measured number moved carry the section too.
  const { claimedMoves } = await import(pathToFileURL(kitPath('kit-tools', 'audits', 'visuals.mjs')).href);
  const moves = claimedMoves(flatText);
  if (moves.length) faults.push(`a measured move with no Visuals: "${moves[0]}" needs a Visuals section`);
}

// Release Notes v2: the H1 names this version, 120 to 170 words, no fold, an unfolded Visuals section whose caption comes
// before its pinned pictures, an Upgrading & safety section, and a footer of one link.
if (V2) {
  const flat = flatText;
  const vlines = lines;
  const named = (/\(v(\d+\.\d+\.\d+)\)\s*$/.exec(vlines[0]) || [])[1];
  if (named && named !== version.replace(/^v/, '')) faults.push(`line 1: the title names v${named}, the release is ${version}`);
  // What is new is one section of bullets; v2 notes do not split it into the older notes' project and kit sections.
  const newsIndices = vlines.map((l, i) => (/^## What's new[ \t]*$/.test(l) ? i : -1)).filter((i) => i >= 0);
  const news = newsIndices.length;
  if (news !== 1) faults.push(`line ${news > 1 ? newsIndices[newsIndices.length - 1] + 1 : 1}: ${news} "## What's new" sections: release notes v2 carry one`);
  else {
    const from = newsIndices[0];
    const stop = vlines.findIndex((l, i) => i > from && /^#{1,2} /.test(l));
    if (!vlines.slice(from + 1, stop < 0 ? vlines.length : stop).some((l) => /^- \S/.test(l))) faults.push(`line ${from + 1}: "## What's new" lists no change`);
  }
  const legacyHeadIdx = vlines.findIndex((l) => /^#{1,6} What changed (for projects|in the kit itself)\s*$/.test(l));
  if (legacyHeadIdx >= 0) faults.push(`line ${legacyHeadIdx + 1}: release notes v2 list changes under "## What's new", not the older project and kit sections`);
  // A picture, an HTML image or private data is never outside the checked Visuals section.
  const { locateAll: sections, PRIVATE } = await import(pathToFileURL(kitPath('kit-tools', 'audits', 'visuals.mjs')).href);
  const v2Inside = sections(flat);
  const outside = [...v2Inside].reverse().reduce((t, s) => t.slice(0, s.start) + t.slice(s.end), flat);
  const lineOutside = (re) => {
    let pos = 0;
    for (let i = 0; i < vlines.length; i++) {
      if (!v2Inside.some((s) => pos >= s.start && pos < s.end) && re.test(vlines[i])) return i + 1;
      pos += vlines[i].length + 1;
    }
    return 1;
  };
  if (PRIVATE.test(outside)) faults.push(`line ${lineOutside(PRIVATE)}: a home folder, an email or a token outside the Visuals section`);
  if (/<img\b/i.test(flat)) faults.push(`line ${Math.max(1, vlines.findIndex((l) => /<img\b/i.test(l)) + 1)}: an HTML image: a picture is a markdown image pinned under docs/visuals/`);
  if (/!\[[^\]\n]*\](?:\(|\[)/.test(outside)) faults.push(`line ${lineOutside(/!\[[^\]\n]*\](?:\(|\[)/)}: a picture outside the ## Visuals section`);
  const words = flat.split(/\s+/).filter(Boolean).length;
  if (words < 120 || words > 170) faults.push(`line 1: ${words} words: release notes v2 run 120 to 170 words`);
  if (/<details\b/i.test(flat)) faults.push(`line ${Math.max(1, vlines.findIndex((l) => /<details\b/i.test(l)) + 1)}: a fold: release notes v2 show every section open`);
  if (!vlines.some((l) => /^## Upgrading & safety[ \t]*$/.test(l))) faults.push('line 1: no "## Upgrading & safety" section');
  const imageEntries = vlines.map((l, idx) => [idx + 1, l]).filter(([, l]) => /!\[/.test(l));
  const at = vlines.findIndex((l) => /^## Visuals[ \t]*$/.test(l));
  if (imageEntries.length && at < 0) faults.push(`line ${imageEntries[0][0]}: pictures with no ## Visuals section`);
  if (at >= 0) {
    const stop = vlines.findIndex((l, i) => i > at && /^#{1,2} /.test(l));
    const part = vlines.slice(at + 1, stop < 0 ? vlines.length : stop).filter((l) => l.trim());
    if (!part.length || /^\s*(!\[|<|\||#)/.test(part[0])) faults.push(`line ${at + 1}: Visuals: the caption comes first, before its picture`);
    if (!part.some((l) => /^!\[/.test(l))) faults.push(`line ${at + 1}: Visuals: no picture`);
  }
  if (imageEntries.length) {
    const { CHART_LINE, SCREEN_LINE, SHOT_LINE, repoOf } = await import(pathToFileURL(kitPath('kit-tools', 'audits', 'visuals.mjs')).href);
    const origin = safeSpawn.gitRead(root, ['remote', 'get-url', 'origin'], { encoding: 'utf8' });
    const repo = origin.status === 0 ? repoOf(origin.stdout) : undefined;
    for (const [lineNo, l] of imageEntries) {
      if (![CHART_LINE, SCREEN_LINE, SHOT_LINE].some((re) => re.test(l.trim()))) { faults.push(`line ${lineNo}: Visuals: a picture not pinned to a full commit under docs/visuals/`); continue; }
      const from = /github\.com\/([\w.-]+\/[\w.-]+)\//.exec(l)[1];
      if (repo !== undefined && (repo === null || from.toLowerCase() !== repo.toLowerCase())) faults.push(`line ${lineNo}: Visuals: a picture from ${from}, not this repo`);
    }
  }
  let lastIdx = vlines.length - 1;
  while (lastIdx > 0 && !vlines[lastIdx].trim()) lastIdx--;
  const last = (vlines[lastIdx] || '').trim();
  if ((last.match(/\]\(/g) || []).length !== 1) faults.push(`line ${Math.max(1, lastIdx + 1)}: the footer is not one line with one link`);
}

const pkg = path.join(root, 'package.json');
if (fs.existsSync(pkg)) {
  const want = JSON.parse(fs.readFileSync(pkg, 'utf8')).version;
  if (want && want !== version.replace(/^v/, '')) faults.push(`${V2 ? 'line 1: ' : ''}version: package.json says ${want}, the release says ${version}`);
}
if (V2) {
  for (let i = 0; i < faults.length; i++) if (!/^line \d+:/.test(faults[i])) faults[i] = `line 1: ${faults[i]}`;
}

// L1.4 public readability & internal-ID ban (from 2.3.0; internal-ID ban covers patches too).
{
  const verParts = String(version || '').replace(/^v/, '').split('.').map(Number);
  const from230 = verParts.length === 3 && verParts.every((n) => Number.isInteger(n) && n >= 0)
    && (verParts[0] > 2 || (verParts[0] === 2 && verParts[1] >= 3));
  const isPatch = verParts.length === 3 && verParts[2] > 0;
  if (from230) {
    const INTERNAL_IDS = [
      /\bEVT-\d+\b/i,
      /\bRETRO-G\d+\b/i,
      /\bIntake\s+#\d+/i,
      /\bWeekly\s+#\d+/i,
      /\bSPOF-\d+\b/i,
      /\bNG\s+#\d+/i,
      /\bK\d{2,4}\b/,
      /\bU[1-9]\b/,
    ];
    const SCRIPT_PATH_RE = /(?:scripts|project\/\.claude|user\/kit-tools|user\/kit-hooks|user\/skills)\/[\w./-]+\.(?:mjs|cjs|js)\b|\b[\w-]+\.(?:mjs|cjs)\b/i;
    const v4Faults = [];
    const decodedLines = plain(text).replace(/\r\n?/g, '\n').split('\n');
    for (let i = 0; i < decodedLines.length; i++) {
      const dec = decodedLines[i];
      const raw = lines[i] || '';
      const hit = INTERNAL_IDS.find((re) => re.test(dec) || re.test(raw));
      if (hit) v4Faults.push(`line ${i + 1}: internal tracking ID in public release notes (${hit})`);
    }
    if (V2) {
      const flatLines = lines;
      const from = flatLines.findIndex((l) => /^## What's new[ \t]*$/.test(l));
      if (from >= 0) {
        const stop = flatLines.findIndex((l, i) => i > from && /^#{1,2} /.test(l));
        const end = stop < 0 ? flatLines.length : stop;
        for (let i = from + 1; i < end; i++) {
          const m = /^- (.+)$/.exec(flatLines[i].trim());
          if (!m) continue;
          const item = m[1].trim();
          const wc = item.split(/\s+/).filter(Boolean).length;
          if (item.length < 20 || wc < 4) v4Faults.push(`line ${i + 1}: release note outcome is too terse (need >= 20 chars and >= 4 words)`);
          if (!isPatch && SCRIPT_PATH_RE.test(item)) v4Faults.push(`line ${i + 1}: internal script path in non-patch release notes (describe the user outcome instead)`);
        }
      }
    }
    if (v4Faults.length) {
      if (v4Enforce) faults.push(...v4Faults);
      else for (const f of v4Faults) process.stderr.write(`SHADOW ${f}\n`);
    }
  }
}

// L1.6 Flowers First / Dirt & Grass Below (from 2.4.1; 2.4.0 and earlier are grandfathered): the headline, the first
// change and the Visuals caption say what a person gets; counters and plumbing stay in the notes, under
// "### Supporting changes" (supportingItems), never dropped and never leading. A title that names the plumbing (a
// shared word stem) is the build's own subject, so its lead is not read. Warn-only while it soaks (FLOWERS_SOAK.minRuns).
if (V2 && semverFrom(version, [2, 4, 1]) && cardFormat !== 'value') {
  const PLUMBING = /\b(?:tests?|test count|coverage|shadow allowlist|allowlist rows?|day caps?|files? changed|lines? changed|lint(?:ing)?|refactor(?:s|ed|ing)?|renamed?|dependenc(?:y|ies)|version bumps?|ci|internal)\b/i;
  const stems = (s) => new Set((String(s || '').toLowerCase().match(/[a-z]{4,}/g) || []).map((w) => w.slice(0, 5)));
  const h1Name = (/^# [^:#\n]+: ([^\n]+) \(v/.exec(lines[0]) || [])[1] || '';
  const titleStems = stems(h1Name);
  const titleHit = h1Name.toLowerCase().match(PLUMBING);
  const exemptHeadline = (s) => {
    if (record && (record.plumbingIsHeadline === true || (record.card && record.card.plumbingIsHeadline === true))) return true;
    if ([...stems(s)].some((w) => titleStems.has(w))) return true;
    const hit = String(s || '').toLowerCase().match(PLUMBING);
    return Boolean(titleHit && hit && titleHit[0].slice(0, 3) === hit[0].slice(0, 3));
  };
  const plumbing = (s) => PLUMBING.test(s) && !exemptHeadline(s);
  const flat = lines;
  const from = flat.findIndex((l) => /^## What's new[ \t]*$/.test(l));
  const stop = from < 0 ? -1 : flat.findIndex((l, i) => i > from && /^#{1,2} /.test(l));
  const section = from < 0 ? [] : flat.slice(from + 1, stop < 0 ? flat.length : stop);
  const supportAt = section.findIndex((l) => /^### Supporting changes[ \t]*$/.test(l));
  const headline = (supportAt < 0 ? section : section.slice(0, supportAt)).map((l, i) => [from + 2 + i, l]).filter(([, l]) => /^- \S/.test(l));
  const l16 = [];
  if (headline.length && plumbing(headline[0][1])) l16.push(`line ${headline[0][0]}: L1.6 Flowers First: the first change is plumbing, lead with what a person gets`);
  headline.slice(1).forEach(([n, l]) => { if (plumbing(l)) l16.push(`line ${n}: L1.6 Dirt & Grass Below: a plumbing change belongs under "### Supporting changes", below the changes people notice`); });
  const vAt = flat.findIndex((l) => /^## Visuals[ \t]*$/.test(l));
  if (vAt >= 0) {
    const vStop = flat.findIndex((l, i) => i > vAt && /^#{1,2} /.test(l));
    const vSlice = flat.slice(vAt + 1, vStop < 0 ? flat.length : vStop);
    const capRel = vSlice.findIndex((l) => l.trim());
    const cap = capRel >= 0 ? vSlice[capRel] : '';
    if (cap && !/^\s*(!\[|<|\||#)/.test(cap) && plumbing(cap)) l16.push(`line ${vAt + 2 + capRel}: L1.6 Flowers First: the Visuals caption is plumbing, name what a person gets`);
  }
  if (flowersEnforce) faults.push(...l16);
  else for (const f of l16) process.stderr.write(`SHADOW ${f}\n`);
}

if (faults.length) {
  console.log(faults.join('\n'));
  process.exit(1);
}
console.log('Release notes audit: clean');
