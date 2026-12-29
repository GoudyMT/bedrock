// The Antigravity installer (K298). Copies the adapter and the skills into the places Antigravity reads, writes its
// hook file, and merges the Grok config. Every install path is checked for a link first, and no path that a shell
// would read may hold a metacharacter, because the hook command is a shell line.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { assertTestWriteSafe } from './test-env-sandbox.mjs';

const { throughLink } = createRequire(import.meta.url)('../user/kit-tools/owner-yes.cjs');

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ADAPTER_SOURCE = path.resolve(HERE, '..', 'user', 'kit-tools', 'agy-adapter.cjs');
// The judgment guard (NG #126): the hook and the module it loads, kept at the same relative places.
const GUARD_HOOK = ['kit-hooks', 'judgment-guard.cjs'];
const GUARD_TOOL = ['kit-tools', 'judgment-guard.mjs'];
const SKILL_NAME = /^[a-z0-9-]{1,64}$/;
const SHELL_META = /[&|^<>"%\r\n\0$;`\\'\t!()]/;
const GUIDE = 'K298: cloud push is off by default; configure per-project push setup explicitly.';
const COMPAT_LINE = 'hooks = false';
const SKILLS_ENTRY = '~/.claude/skills/*-rules';
const SKILLS_LINE = `ignore = ["${SKILLS_ENTRY}"]`;
// A TOML table header line, with any comment after it.
const TABLE_LINE = /^\s*\[\[?\s*[A-Za-z0-9_."' -]+\s*\]\]?\s*(#.*)?$/;

const posix = (p) => String(p).split('\\').join('/');
const sha256 = (bytes) => crypto.createHash('sha256').update(bytes).digest('hex');

/**
 * Validates an install path against empty, relative, traversal (..), UNC, and control-character bypasses (Intake #98 T2).
 */
export function validateInstallPath(p, label = 'path') {
  if (typeof p !== 'string' || p.trim() === '') {
    throw new Error(`Refused: invalid ${label}: path must be a non-empty string`);
  }
  if (/[\x00-\x1f\x7f]/.test(p)) {
    throw new Error(`Refused: invalid ${label}: control or NUL character in path`);
  }
  if (/^(?:\\\\|\/\/)/.test(p)) {
    throw new Error(`Refused: invalid ${label}: UNC network path is not permitted`);
  }
  if (/(?:^|[\\/])\.\.(?:[\\/]|$)/.test(p)) {
    throw new Error(`Refused: invalid ${label}: path traversal segment '..' is not permitted`);
  }
  if (!path.isAbsolute(p)) {
    throw new Error(`Refused: invalid ${label}: relative path is not permitted`);
  }
  return path.resolve(p);
}

// A path from the filesystem root to the target: every existing part must be a real folder or file, not a link. The
// walk is the one the owner's grant uses, which lets a Windows short name and the macOS system links through.
function refuseLinks(target) {
  let cur = path.resolve(target);
  for (;;) {
    try {
      fs.lstatSync(cur);
      break;
    } catch (e) {
      if (e.code !== 'ENOENT' && e.code !== 'ENOTDIR') throw e;
    }
    const up = path.dirname(cur);
    if (up === cur) return;
    cur = up;
  }
  if (throughLink(cur)) throw new Error('Refused: symlink or junction in install path');
}

// Every write goes through here: the folder is checked for links before and after it is made, and a file that is already a
// link is refused, so a link planted under an install path between the checks cannot redirect the write.
function writeSafe(file, data) {
  refuseLinks(path.dirname(file));
  fs.mkdirSync(path.dirname(file), { recursive: true });
  refuseLinks(path.dirname(file));
  let st = null;
  try { st = fs.lstatSync(file); } catch (e) { if (e.code !== 'ENOENT') throw e; }
  if (st && (st.isSymbolicLink() || !st.isFile() || st.nlink > 1)) {
    throw new Error('Refused: symlink, junction, hardlink, or non-file in install path');
  }
  // The bytes go to a temp file in the checked folder, renamed over the target: a rename replaces a link and never writes through it.
  const tmp = path.join(path.dirname(file), `.${path.basename(file)}.${process.pid}.tmp`);
  fs.writeFileSync(tmp, data, { flag: 'wx' });
  try {
    fs.renameSync(tmp, file);
  } catch (err) {
    try { fs.unlinkSync(tmp); } catch { /* ignore */ }
    throw err;
  }
}

// The TOML array that opens at `from`, over as many lines as it takes: its strings, the last character before it closes
// that is neither space nor comment, or null when it never closes.
function readArray(text, from) {
  const strings = [];
  let depth = 0;
  let quote = '';
  let opened = 0;
  let last = from;
  for (let i = from; i < text.length; i++) {
    const c = text[i];
    if (quote) {
      if (c === '\\' && quote === '"') i++;
      else if (c === quote) {
        strings.push(text.slice(opened, i));
        quote = '';
      }
      last = i;
    } else if (c === '#') {
      const eol = text.indexOf('\n', i);
      i = eol < 0 ? text.length : eol;
    } else if (!/\s/.test(c)) {
      if (c === ']' && --depth === 0) return { strings, last };
      if (c === '[') depth++;
      if (c === '"' || c === "'") {
        quote = c;
        opened = i + 1;
      }
      last = i;
    }
  }
  return null;
}

// Sets one key inside its own table and nowhere else. A missing table is added at the end and a missing key under its
// header. With an entry, the key is a list that keeps what it holds and gains the entry once.
function mergeToml(text, header, key, line, entry) {
  const lines = text.split(/\r?\n/);
  const at = lines.findIndex((l) => l.replace(/#.*$/, '').replace(/\s+/g, '') === `[${header}]`);
  if (at < 0) {
    const body = text.endsWith('\n') || text === '' ? text : `${text}\n`;
    return `${body}\n[${header}]\n${line}\n`;
  }
  const next = lines.findIndex((l, i) => i > at && TABLE_LINE.test(l));
  const end = next < 0 ? lines.length : next;
  const own = new RegExp(`^\\s*${key}\\s*=`);
  const has = lines.findIndex((l, i) => i > at && i < end && own.test(l));
  if (has < 0 || !entry) {
    if (has < 0) lines.splice(at + 1, 0, line);
    else lines[has] = line;
    return lines.join('\n');
  }
  const joined = lines.join('\n');
  const value = lines.slice(0, has).join('\n').length + 1 + lines[has].indexOf('=') + 1;
  const open = value + /^\s*/.exec(joined.slice(value))[0].length;
  const list = joined[open] === '[' ? readArray(joined, open) : null;
  if (!list) throw new Error(`Refused: ${key} in the [${header}] table of the grok config is not a list`);
  if (list.strings.includes(entry)) return joined;
  const comma = joined[list.last] === '[' || joined[list.last] === ',' ? '' : ',';
  return `${joined.slice(0, list.last + 1)}${comma} "${entry}"${joined.slice(list.last + 1)}`;
}

// A node is taken only when it starts and names its version; a file that merely has the name is not one.
function runsAsNode(file) {
  const got = spawnSync(file, ['--version'], { encoding: 'utf8', timeout: 10000, windowsHide: true, shell: false, cwd: path.dirname(process.execPath) });
  return got.status === 0 && /^v\d+\.\d+\.\d+/.test(String(got.stdout));
}

/**
 * The node a hook may fall back to (SPOF-03): the pinned one while it runs, else the first verified node on PATH.
 *
 * Args:
 *     pinned: the node path recorded at install
 *     env: the environment whose PATH is searched
 *
 * Returns:
 *     a node path, or null; a relative PATH entry is never searched
 */
export function resolveNode({ pinned, env = process.env } = {}) {
  const exe = process.platform === 'win32' ? 'node.exe' : 'node';
  const listed = String(env.PATH || env.Path || '').split(path.delimiter);
  for (const file of [pinned, ...listed.filter((d) => d && path.isAbsolute(d)).map((d) => path.join(d, exe))]) {
    if (file && path.isAbsolute(file) && fs.existsSync(file) && runsAsNode(file)) return file;
  }
  return null;
}

/**
 * Installs the Antigravity adapter, its hooks, its skills and the Grok config.
 *
 * Args:
 *     projectDir: the project folder that gets .agents/
 *     claudeHome: the Claude folder that gets kit-tools/ and kit-agy/ (the adapter and its recorded shas)
 *     grokHome: the Grok folder (config.toml and hooks/)
 *     geminiHome: optional global Gemini folder (writes config/hooks.json when supplied; CLI defaults to ~/.gemini)
 *     skillsDir: the user-layer skills folder to copy from; by default the kit's own user/skills beside this script,
 *         else <claudeHome>/skills, never a folder read from where the command was started
 *     nodePath: the node binary the hook command runs
 *
 * Returns:
 *     { guide }: the push-setup line the owner reads after install
 */
export async function installAgy({ projectDir, claudeHome, grokHome, geminiHome, skillsDir, nodePath = process.execPath }) {
  const kitSkills = path.resolve(HERE, '..', 'user', 'skills');
  const skills = skillsDir !== undefined ? skillsDir : fs.existsSync(kitSkills) ? kitSkills : path.join(claudeHome, 'skills');
  // Every input is validated and checked for links before the first write, so a failure never leaves half an install.
  const toCheck = [['projectDir', projectDir], ['claudeHome', claudeHome], ['grokHome', grokHome], ['skillsDir', skills], ['nodePath', nodePath]];
  if (geminiHome !== undefined) toCheck.push(['geminiHome', geminiHome]);
  for (const [label, p] of toCheck) {
    validateInstallPath(p, label);
  }
  const writeRoots = [projectDir, claudeHome, grokHome];
  if (geminiHome !== undefined) writeRoots.push(geminiHome);
  for (const p of writeRoots) assertTestWriteSafe(p);
  const linkCheck = [projectDir, claudeHome, grokHome, skills, ADAPTER_SOURCE];
  if (geminiHome !== undefined) linkCheck.push(geminiHome);
  for (const p of linkCheck) refuseLinks(p);

  // K517: node itself often sits behind a link (an fnm, nvm-windows or Volta junction), which is how the owner installs it, so
  // it is not refused as a link. The hook records the real path the link leads to, and that path gets the metacharacter check.
  let realNodePath;
  try {
    realNodePath = fs.realpathSync(nodePath);
  } catch (e) {
    throw new Error(`Held: the node path ${nodePath} cannot be read (${e.code || e.message})`);
  }
  const nodePosix = posix(realNodePath);
  const adapterInstalled = path.join(claudeHome, 'kit-tools', 'agy-adapter.cjs');
  const adapterPosix = posix(adapterInstalled);
  const guardInstalled = path.join(claudeHome, ...GUARD_HOOK);
  const guardPosix = posix(guardInstalled);
  if (SHELL_META.test(nodePosix) || SHELL_META.test(adapterPosix) || SHELL_META.test(guardPosix)) {
    throw new Error('Held: hook launch failure: metacharacter in path');
  }
  const adapterBytes = fs.readFileSync(ADAPTER_SOURCE);

  // Skills: a plain skill folder is copied; a rule pack is never copied (the Claude side keeps those).
  let names;
  try { names = fs.readdirSync(skills); } catch (e) { throw new Error(`Held: the skills folder ${skills} cannot be read (${e.code || e.message})`); }
  const destSkills = path.join(projectDir, '.agents', 'skills');
  const realSkillsRoot = fs.realpathSync.native(skills);
  const foldPath = (p) => (process.platform === 'win32' ? p.toLowerCase() : p);
  const copies = [];
  for (const name of names) {
    if (!SKILL_NAME.test(name) || name.endsWith('-rules')) continue;
    // A linked skill folder would copy from outside the skills folder.
    const folder = fs.lstatSync(path.join(skills, name));
    if (folder.isSymbolicLink() || !folder.isDirectory()) continue;
    const src = path.join(skills, name, 'SKILL.md');
    let srcStat;
    try { srcStat = fs.lstatSync(src); } catch { continue; }
    if (srcStat.isSymbolicLink() || !srcStat.isFile() || srcStat.nlink > 1) continue;
    const realSrc = fs.realpathSync.native(src);
    const relSrc = path.relative(foldPath(realSkillsRoot), foldPath(realSrc));
    if (!relSrc || relSrc.startsWith('..') || path.isAbsolute(relSrc)) continue;
    copies.push([path.join(destSkills, name, 'SKILL.md'), fs.readFileSync(src)]);
  }
  if (copies.length === 0) throw new Error(`Held: the skills folder ${skills} holds no skill to copy`);
  const guardCopies = [GUARD_HOOK, GUARD_TOOL].map((rel) => [path.join(claudeHome, ...rel), fs.readFileSync(path.resolve(HERE, '..', 'user', ...rel))]);

  // The Grok config is merged before any write too: a config the merge refuses stops the install with nothing written.
  const tomlPath = path.join(grokHome, 'config.toml');
  let toml = fs.existsSync(tomlPath) ? fs.readFileSync(tomlPath, 'utf8') : '';
  toml = mergeToml(toml, 'compat.claude', 'hooks', COMPAT_LINE);
  toml = mergeToml(toml, 'skills', 'ignore', SKILLS_LINE, SKILLS_ENTRY);

  // The adapter: a real copy, with its bytes recorded outside the repo for the adapter's own check.
  writeSafe(adapterInstalled, adapterBytes);
  writeSafe(path.join(claudeHome, 'kit-agy', 'adapter.sha'), sha256(adapterBytes));
  for (const [dest, bytes] of [...guardCopies, ...copies]) writeSafe(dest, bytes);

  // The hook file: every event runs the adapter with the recorded node. A PreToolUse failure to launch is a deny.
  // sort reads a fixed deny file in both POSIX sh and Windows cmd.exe; the single-quoted echo backs up POSIX sh.
  const denyFile = path.join(claudeHome, 'kit-agy', 'deny.json');
  const denyMsg = 'Held: hook launch failure. Run node scripts/kit-agy-install.mjs from the project.';
  writeSafe(denyFile, `${JSON.stringify({ decision: 'deny', reason: denyMsg })}\n`);
  const denyPosix = posix(denyFile);
  const run = `"${nodePosix}" "${adapterPosix}"`;
  const fallback = ` || sort "${denyPosix}" || echo '${JSON.stringify({ decision: 'deny', reason: denyMsg })}'`;
  // Flat AGY entries (Intake #204): no nested { hooks: [...] } wrapper, and matcher: "*" on every event.
  const hooks = {
    hooks: {
      SessionStart: [{ matcher: '*', type: 'command', command: run }],
      PreInvocation: [{ matcher: '*', type: 'command', command: run }],
      PreToolUse: [
        { matcher: '*', type: 'command', command: run + fallback },
        { matcher: '*', type: 'command', command: `"${nodePosix}" "${guardPosix}"` + fallback },
      ],
      PostToolUse: [{ matcher: '*', type: 'command', command: run }],
      Stop: [{ matcher: '*', type: 'command', command: run }],
    },
  };
  const hooksText = `${JSON.stringify(hooks, null, 2)}\n`;
  writeSafe(path.join(projectDir, '.agents', 'hooks.json'), hooksText);
  writeSafe(path.join(claudeHome, 'kit-agy', 'hooks.sha'), sha256(hooksText));
  if (geminiHome !== undefined) {
    const globalHooksPath = path.join(geminiHome, 'config', 'hooks.json');
    writeSafe(globalHooksPath, hooksText);
    writeSafe(path.join(claudeHome, 'kit-agy', 'global-hooks.sha'), sha256(hooksText));
  }

  // The Grok config: the Claude hooks stay off and the rule packs are ignored; every other key is kept as it is.
  writeSafe(tomlPath, toml);

  // The Grok hook: one shell-free argument list, so no shell reads it.
  const kitHook = {
    name: 'kit',
    args: [
      /node\.exe$/i.test(nodePosix) ? nodePosix : 'node.exe',
      posix(path.join(claudeHome, 'kit-tools', 'kit-start.cjs')),
      posix(path.join(claudeHome, 'kit-tools', 'kit-launch.cjs')),
      posix(path.join(claudeHome, 'kit-hooks', 'kit-gate.cjs')),
    ],
  };
  writeSafe(path.join(grokHome, 'hooks', 'kit.json'), `${JSON.stringify(kitHook, null, 2)}\n`);

  return { guide: GUIDE };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const homeDir = process.env.USERPROFILE || process.env.HOME || '';
  const claudeHome = process.env.KIT_CLAUDE_HOME || path.join(homeDir, '.claude');
  const grokHome = process.env.GROK_HOME || path.join(homeDir, '.grok');
  const geminiHome = process.env.GEMINI_HOME || path.join(homeDir, '.gemini');
  installAgy({ projectDir: process.cwd(), claudeHome, grokHome, geminiHome })
    .then((r) => process.stdout.write(`${r.guide}\n`))
    .catch((e) => {
      process.stderr.write(`${e.message}\n`);
      process.exitCode = 1;
    });
}
