#!/usr/bin/env node
// The kit's one tool: install the kit into ~/.claude or a project, find what a project changed
// (fold-back), bump the version, and scrub the kit for personal details before a push.
//
// Why hashes: each install records the hash of every file it wrote. Comparing that hash with the
// file today and with the kit today tells, per file, who changed it - the project, the kit, or
// both - without the kit needing a copy of every project. A file the owner changed is never
// overwritten; it is reported so the owner decides.
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import zlib from 'node:zlib';
import { fileURLToPath } from 'node:url';
import { routeRules, buildRuleIndexData, logShadowCrash } from '../user/kit-tools/rule-router-core.mjs';
import kitTemp from '../project/.claude/kit-temp.cjs';
import launch from '../user/kit-tools/kit-launch.cjs';
import { mergeOnGreen, renderMergeOnGreen, homeSpelling } from './merge-on-green.mjs';
import { retiredHits, retiredList, hitLine } from '../project/.claude/retired-check.mjs';
import { waiting as reportWaiting, unheard as reportUnheard, intakeHere as reportIntakeHere } from '../project/.claude/kit-report.mjs';
import { slotsIn } from '../user/skills/pre-pr-sweep/slots.mjs';
import { semverAbove } from './script-util-core.mjs';

// git runs a program the config names on some commands (core.fsmonitor on git status and git ls-files, proven on Git for
// Windows, 2026-11-11), and a project's git config is the agent's to write. Install runs inside a held fix line, so
// every git it runs turns that off, and fetches nothing (a partial clone fetches a missing object through a transport the
// config names). It starts from node's own folder: on Windows a program is looked for in the current folder first, and
// the fix line runs from the project, where the agent could leave a git.exe.
// A protocol.<name>.allow in the repo config beats protocol.allow, so each transport is named too (the security review on
// 0696ddf; no lazy fetch from these commands was reproduced on git 2.56, 2026-11-11).
import { NO_PROGRAMS, SAFE_CWD, safeGh, githubSlug } from './safe-git.mjs';

const STAMP_USER = 'kit-install.json';
const STAMP_PROJECT = path.join('.kit', 'kit-version.json');
// Files that hold the owner's details on purpose, and folders that are not kit content.
// .git: in a git worktree it is a file that holds the main checkout's path, not kit content.
const SCRUB_SKIP = new Set(['kit.config.json', 'scrub.local.json', '.git']);
// The backup folder (vendor.dir) holds third-party work kept as-is, with its own credits; it is not the owner's content.
const SCRUB_SKIP_DIRS = new Set(['.git', 'node_modules', 'reports', 'vendor']);
const SNAPSHOT_SKIP = new Set(['.git', 'node_modules', '.in_use']);
const PATH_PATTERN = /[A-Za-z]:\\+Users\\+|\/Users\/[^/\s]+|\/home\/[^/\s]+/;
const NON_ASCII = /[^\x00-\x7F]/;

const sha = (text) => crypto.createHash('sha256').update(text).digest('hex');
const toPosix = (p) => p.split(path.sep).join('/');
// A Windows checkout or editor may write CRLF: front matter is matched, and build writes, with LF only.
const lf = (text) => String(text).replace(/\r\n?/g, '\n');

function walk(dir, skipDirs = new Set()) {
  if (!fs.existsSync(dir)) return [];
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const full = path.join(dir, e.name);
    if (e.isDirectory()) return skipDirs.has(e.name) ? [] : walk(full, skipDirs);
    return [full];
  });
}

/**
 * K296, K492 (v1.56.0): a walk that lists plain files only and never follows a link. A junction on Windows reads as
 * neither a file nor a folder in walk(), so its path came back as a file and the read of it died on EISDIR, or a
 * folder link led the read out of the Claude folder. Each folder is held to the anchor by its real path too.
 *
 * Args:
 *     dir: the folder to walk
 *     skipDirs: names never entered or listed (a worktree's .git is a file, not a folder)
 *     anchor: the folder every path must stay inside (the Claude folder for a fold-back)
 *
 * Returns:
 *     the plain files found, as full paths
 */
export function walkSafe(dir, skipDirs = new Set(), anchor = dir) {
  let root = null;
  try { root = fs.realpathSync.native(anchor); } catch { return []; }
  const inside = (p) => { const r = path.relative(root, p); return r === '' || (!r.startsWith('..') && !path.isAbsolute(r)); };
  const out = [];
  const visit = (d) => {
    let st = null;
    try { st = fs.lstatSync(d); } catch { return; }
    if (st.isSymbolicLink() || !st.isDirectory()) return;
    let realD = null;
    try { realD = fs.realpathSync.native(d); } catch { return; }
    if (!inside(realD)) return;
    let names = [];
    try { names = fs.readdirSync(d, { withFileTypes: true }); } catch { return; }
    for (const e of names) {
      const full = path.join(d, e.name);
      if (e.isSymbolicLink() || skipDirs.has(e.name)) continue;
      if (e.isDirectory()) { visit(full); continue; }
      if (e.isFile()) out.push(full);
    }
  };
  visit(dir);
  return out;
}

/**
 * K295 (v1.56.0): a skip install reported and the owner never merged is a merge left undone. With strict, any such
 * file stops the run, named; without it the skips are only reported, as before.
 *
 * Args:
 *     res: { skipped: [{ file, reason }], merged: [file] } as install returns them
 *     opts: { strict }
 *
 * Returns:
 *     the files skipped and not merged
 */
export function assertZeroUnmergedSkips({ skipped = [], merged = [] } = {}, { strict = false } = {}) {
  const done = new Set(merged || []);
  const open = (skipped || []).map((s) => (s && typeof s === 'object' ? s.file : s)).filter((f) => f && !done.has(f));
  if (strict && open.length) throw new Error(`install --strict: ${open.length} skipped file(s) not merged: ${open.join(', ')}. Merge each by hand, then run install again with --merged <file>.`);
  return open;
}

// K135 (build 18): CI runs the base commit's kit.mjs over the PR's tree for scrub and build only, so the PR's own copy
// never judges its content. No other command reads it: install and the rest keep the kit folder this file sits in.
export const checkRoot = (kit) => (process.env.KIT_CHECK_ROOT ? path.resolve(process.env.KIT_CHECK_ROOT) : kit);

/** Claude Code's per-project folder name: every non-alphanumeric character becomes a dash. */
export function projectSlug(projectDir) {
  return path.resolve(projectDir).replace(/[^A-Za-z0-9]/g, '-');
}

/** Fill the kit's placeholders; a placeholder with no value is left as it is. */
export function render(text, { ownerName, ownerProfile, projectDir, claudeHome } = {}) {
  let out = text;
  if (ownerName !== undefined) out = out.replaceAll('{{OWNER_NAME}}', ownerName);
  if (ownerProfile !== undefined) out = out.replaceAll('{{OWNER_PROFILE}}', ownerProfile);
  if (projectDir !== undefined) out = out.replaceAll('{{PROJECT_DIR}}', projectDir);
  if (claudeHome !== undefined) out = out.replaceAll('{{CLAUDE_HOME}}', claudeHome);
  return out;
}

const thirdPartySkills = (config) => [
  ...(config.thirdPartySkills || []),
  ...((config.vendor && config.vendor.skillGroups) || []).flatMap((g) => g.skills),
];

// The kit's own inputs that install renders into every file it writes: a release install reads them from the bytes
// checked against the release tag, like the files it copies (the 1.26.0 sweep, C4).
const kitInputs = (kit) => {
  const config = JSON.parse(fs.readFileSync(path.join(kit, 'kit.config.json'), 'utf8'));
  return ['kit.config.json', 'VERSION'].map((f) => ({ src: path.join(kit, f) })).filter((e) => fs.existsSync(e.src));
};

// The owner's profile (K141): the kit repo is public, so it lives in the Claude folder as kit-owner-profile.md, the
// owner's own file, and never in the kit folder. Missing, it renders as nothing and install says where it goes.
export const PROFILE_FILE = 'kit-owner-profile.md';

function loadKit(kit, checked = null, home = null) {
  const read = (p) => (checked && checked.has(p) ? checked.get(p) : fs.readFileSync(p, 'utf8'));
  const config = JSON.parse(read(path.join(kit, 'kit.config.json')));
  const profilePath = home ? path.join(home, PROFILE_FILE) : null;
  const found = Boolean(profilePath) && fs.existsSync(profilePath);
  const ownerProfile = found ? fs.readFileSync(profilePath, 'utf8').trimEnd() : '';
  const version = read(path.join(kit, 'VERSION')).trim();
  const git = spawnSync('git', ['-C', kit, ...NO_PROGRAMS, 'rev-parse', '--short', 'HEAD'], { encoding: 'utf8', cwd: SAFE_CWD });
  const commit = git.status === 0 ? git.stdout.trim() : null;
  return { config, ownerProfile, profile: { path: profilePath, found }, version, commit };
}

// The Owner Context lines past the name in an installed CLAUDE.md: what a blank profile would write over.
const ownerContextLines = (text) => {
  const m = /^## Owner Context[ \t]*\n([\s\S]*?)(?=\n---|\n## |(?![\s\S]))/m.exec(String(text));
  return m ? m[1].split('\n').map((l) => l.trim()).filter((l) => l && !/^- Owner:/.test(l)) : [];
};

/**
 * The build 18 sweep: the profile left the kit folder, so the upgrade that deletes it must not blank the owner's
 * lines. Install user with no profile in the Claude folder refuses while the installed CLAUDE.md still holds Owner
 * Context lines, or while a kit-folder owner-profile.md (an older kit's place) holds lines never moved; the profile
 * is still never read from the kit folder. A project install never renders the profile: it is the owner's alone,
 * and a project folder gets committed.
 *
 * Args:
 *     ctx: the install context
 *     kitInfo: what loadKit read; a project install's profile is set to nothing here
 */
function guardProfile(ctx, kitInfo) {
  if (ctx.target !== 'user') { kitInfo.ownerProfile = ''; return; }
  if (kitInfo.profile.found || !kitInfo.profile.path) return;
  const to = toPosix(kitInfo.profile.path);
  const old = path.join(ctx.kit, 'owner-profile.md');
  if (fs.existsSync(old)) throw new Error(`Install refused: no owner profile at ${to}, and the kit folder still holds ${toPosix(old)}. Move it there (the kit folder is public), then install user again.`);
  const installed = path.join(ctx.home, 'CLAUDE.md');
  if (fs.existsSync(installed) && ownerContextLines(fs.readFileSync(installed, 'utf8')).length) {
    throw new Error(`Install refused: no owner profile at ${to}, and ${toPosix(installed)} still holds Owner Context lines that installing would blank. Copy those lines into ${to} (git show v1.43.1:owner-profile.md in the kit folder prints the last copy the kit kept), then install user again.`);
  }
}

// What install copies or reads: a change to any of these ships text no release holds (the owner, 2026-11-02). The
// config is rendered into the installed files, and the script decides what install does.
const RELEASE_PATHS = ['user', 'project', 'memory', 'scripts', 'VERSION', 'kit.config.json'];

// Release-copy install guard: ships in code-constant shadow mode (no env override).
export const RELEASE_COPY_GUARD_MODE = 'shadow';
// The always-on core floor: the markers this guard has always held. #214: user/kit-tools/agent-markers.json only ADDS
// to it (toolMarkers + sessionMarkers + ciMarkers here), so a missing file (a standalone fixture, an old kit folder)
// leaves exactly these, and a file that is a link, not a plain file, unreadable or malformed stops the command.
const RELEASE_COPY_AGENT_ENV = ['CLAUDECODE', 'CLAUDE_CODE_SESSION_ID', 'AI_AGENT', 'ANTIGRAVITY_CONVERSATION_ID', 'GROK_SESSION_ID', 'CI', 'GITHUB_ACTIONS'];
// --accept-host asks a shell's tool markers only (a session id alone is not a tool's shell): its floor is the two it checked.
const ACCEPT_HOST_TOOL_FLOOR = ['AI_AGENT', 'CLAUDECODE'];
const AGENT_MARKERS_REL = ['user', 'kit-tools', 'agent-markers.json'];
const AGENT_MARKER_CLASSES = ['toolMarkers', 'sessionMarkers', 'ciMarkers'];
const AGENT_MARKER_NAME = /^[A-Z][A-Z0-9_]{0,63}$/;

/**
 * Read the shared marker registry in the kit folder (#214).
 *
 * Args:
 *     kit: the kit folder (or its runtime copy)
 *
 * Returns:
 *     { toolMarkers, sessionMarkers, ciMarkers }, or null when the file is absent (the caller keeps its core floor).
 *     Throws (fails closed) when the file or a folder above it is a link, the file is not a plain file, cannot be read, or is
 *     not an object holding the three classes as arrays of upper-case names.
 */
export function readAgentMarkers(kit) {
  if (typeof kit !== 'string' || !kit) return null;
  const top = path.resolve(kit);
  const file = path.join(top, ...AGENT_MARKERS_REL);
  const stop = (why) => new Error(`agent-markers.json ${why}: nothing was done (fail closed). Put the kit's copy of user/kit-tools/agent-markers.json back, then run the command again.`);
  const chain = [path.join(top, AGENT_MARKERS_REL[0]), path.join(top, AGENT_MARKERS_REL[0], AGENT_MARKERS_REL[1]), file];
  for (const p of chain) {
    let st;
    try { st = fs.lstatSync(p); } catch (e) {
      if (e && e.code === 'ENOENT') return null;
      throw stop('cannot be read');
    }
    if (st.isSymbolicLink()) throw stop('is, or sits under, a link');
    if (p === file ? !st.isFile() : !st.isDirectory()) throw stop('is not a plain file');
  }
  let doc;
  try { doc = JSON.parse(fs.readFileSync(file, 'utf8')); } catch { throw stop('cannot be read as JSON'); }
  if (!doc || typeof doc !== 'object' || Array.isArray(doc)) throw stop('is not a JSON object');
  const out = {};
  for (const cls of AGENT_MARKER_CLASSES) {
    const list = doc[cls];
    if (!Array.isArray(list) || !list.every((n) => typeof n === 'string' && AGENT_MARKER_NAME.test(n))) throw stop(`has no valid ${cls} list`);
    out[cls] = list;
  }
  return out;
}

/** The release-copy guard's marker list: its core floor plus every class of the registry (a CI shell can never lift it). */
export function releaseCopyAgentEnv(kit) {
  const f = readAgentMarkers(kit);
  return [...new Set([...RELEASE_COPY_AGENT_ENV, ...(f ? [...f.toolMarkers, ...f.sessionMarkers, ...f.ciMarkers] : [])])];
}

/** The tool markers --accept-host refuses: its core floor plus the registry's toolMarkers only. */
export function acceptHostMarkers(kit) {
  const f = readAgentMarkers(kit);
  return [...new Set([...ACCEPT_HOST_TOOL_FLOOR, ...(f ? f.toolMarkers : [])])];
}

function realCanonicalPath(p) {
  const abs = path.resolve(String(p || '.'));
  const tail = [];
  let cur = abs;
  while (!fs.existsSync(cur) && path.dirname(cur) !== cur) {
    tail.unshift(path.basename(cur));
    cur = path.dirname(cur);
  }
  try { return path.join(fs.realpathSync.native(cur), ...tail); } catch { return abs; }
}

function normPathCase(p) {
  return process.platform === 'win32' || process.platform === 'darwin' ? p.toLowerCase() : p;
}

function sameCanonicalPath(a, b) {
  return normPathCase(realCanonicalPath(a)) === normPathCase(realCanonicalPath(b));
}

function isUnderCanonical(child, parent) {
  const c = normPathCase(realCanonicalPath(child));
  const p = normPathCase(realCanonicalPath(parent));
  const sep = p.endsWith(path.sep) ? p : p + path.sep;
  return c === p || c.startsWith(sep);
}

/**
 * Evaluate release-copy install hygiene for install user and install project.
 * Ignores any KIT_G7_MODE env override; mode is controlled strictly by the code constant.
 */
export function checkReleaseCopy({
  kit,
  home,
  target = 'user',
  fromSource = false,
  unreleased = false,
  repairing = false,
  env = process.env,
  isTTY = Boolean(process.stdin.isTTY && process.stdout.isTTY),
  mode = RELEASE_COPY_GUARD_MODE,
  userHomes = null,
  tmpRoot = null,
} = {}) {
  const resolvedMode = mode === 'enforce' ? 'enforce' : 'shadow';
  const homes = [];
  if (Array.isArray(userHomes) && userHomes.length) {
    for (const h of userHomes) if (h) homes.push(realCanonicalPath(h));
  } else {
    try { const u = os.userInfo().homedir; if (u) homes.push(realCanonicalPath(u)); } catch { /* fallback */ }
    try { const h = os.homedir(); if (h) homes.push(realCanonicalPath(h)); } catch { /* fallback */ }
  }
  const uniqHomes = [...new Set(homes.map((h) => normPathCase(h)))].map((k) => homes.find((h) => normPathCase(h) === k));
  const canonHome = realCanonicalPath(home);
  const canonTmp = realCanonicalPath(tmpRoot || os.tmpdir());
  const realClaudeDirs = uniqHomes.map((u) => realCanonicalPath(path.join(u, '.claude')));

  // Carveout (a): canonical home inside tmpdir, not real ~/.claude, and tmpdir is not user home or a parent of it.
  const tmpSafe = isUnderCanonical(canonHome, canonTmp)
    && !realClaudeDirs.some((rc) => sameCanonicalPath(canonHome, rc) || isUnderCanonical(canonHome, rc))
    && !uniqHomes.some((uh) => sameCanonicalPath(canonTmp, uh) || isUnderCanonical(uh, canonTmp));
  if (tmpSafe) {
    return { carvedOut: 'tmpdir', signals: [], reasons: [], wouldBlock: false, blocked: false, shadow: resolvedMode === 'shadow', mode: resolvedMode, role: '' };
  }

  // Carveout (b): strictly GITHUB_ACTIONS==='true' (not CI), under <userHome>/kit-probes, and no CLAUDECODE or AI_AGENT.
  // The probes folder must be a plain directory (not a link or junction), the home must not be or sit under a real
  // Claude folder, and no agent marker may be set (only CI and GITHUB_ACTIONS are expected here).
  const notLink = (p) => { try { return !fs.lstatSync(p).isSymbolicLink(); } catch { return false; } };
  // #214: toolMarkers + sessionMarkers + ciMarkers from the registry, over the core floor; a tampered registry throws.
  const agentEnvNames = releaseCopyAgentEnv(kit);
  const ciProbesSafe = env.GITHUB_ACTIONS === 'true'
    && agentEnvNames.every((k) => k === 'CI' || k === 'GITHUB_ACTIONS' || !env[k])
    && !realClaudeDirs.some((rc) => sameCanonicalPath(canonHome, rc) || isUnderCanonical(canonHome, rc))
    && uniqHomes.some((uh) => notLink(path.join(uh, 'kit-probes')) && isUnderCanonical(canonHome, path.join(uh, 'kit-probes')));
  if (ciProbesSafe) {
    return { carvedOut: 'ci-probes', signals: [], reasons: [], wouldBlock: false, blocked: false, shadow: resolvedMode === 'shadow', mode: resolvedMode, role: '' };
  }

  const ownerTty = Boolean(isTTY) && !agentEnvNames.some((k) => Boolean(env[k]));
  // kit.role comes from the repo's own config only: no include file, and no GIT_CONFIG_* variable can set it.
  const gitEnv = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith('GIT_CONFIG')));
  const git = (...a) => spawnSync('git', ['-C', kit, ...NO_PROGRAMS, ...a], { encoding: 'utf8', cwd: SAFE_CWD, env: gitEnv });
  const roleRes = git('config', '--local', '--no-includes', '--get', 'kit.role');
  const role = roleRes.status === 0 ? roleRes.stdout.trim().toLowerCase() : '';
  const signals = [];
  const reasons = [];

  if (unreleased && !ownerTty) {
    signals.push('TTY:unreleased');
    reasons.push('--unreleased onto a non-carved Claude config folder requires an interactive owner terminal.');
  }

  if (fromSource) {
    if (!ownerTty) {
      signals.push('TTY:from-source');
      reasons.push('--from-source requires an interactive owner terminal with no agent or CI markers.');
    }
    const wouldBlock = reasons.length > 0;
    return { carvedOut: null, signals, reasons, wouldBlock, blocked: wouldBlock && resolvedMode === 'enforce', shadow: resolvedMode === 'shadow', mode: resolvedMode, role };
  }

  // Source checkout signals: S1 (attached branch or linked worktree), S3 (>1 worktree), S4 (>1 branch), S5 (kit.role=source).
  const gitDirRes = git('rev-parse', '--path-format=absolute', '--git-dir');
  const commonDirRes = git('rev-parse', '--path-format=absolute', '--git-common-dir');
  if (gitDirRes.status === 0 && commonDirRes.status === 0 && !sameCanonicalPath(gitDirRes.stdout.trim(), commonDirRes.stdout.trim())) {
    signals.push('S1:worktree');
    reasons.push('this kit folder is a linked git worktree, not a standalone release copy.');
  }
  const symHead = git('symbolic-ref', '-q', 'HEAD');
  if (symHead.status === 0 && symHead.stdout.trim()) {
    signals.push('S1:branch');
    reasons.push(`this kit folder is on branch ${symHead.stdout.trim().replace(/^refs\/heads\//, '')}, not detached at a release tag.`);
  }
  const wtList = git('worktree', 'list', '--porcelain');
  if (wtList.status === 0) {
    const wtCount = wtList.stdout.split(/\r?\n/).filter((l) => l.startsWith('worktree ')).length;
    if (wtCount > 1) {
      signals.push('S3:multi-worktree');
      reasons.push(`this kit repository has ${wtCount} worktrees (looks like a development checkout).`);
    }
  }
  const brList = git('for-each-ref', '--format=%(refname:short)', 'refs/heads');
  if (brList.status === 0) {
    const brCount = brList.stdout.split(/\r?\n/).filter(Boolean).length;
    if (brCount > 1) {
      signals.push('S4:multi-branch');
      reasons.push(`this kit repository has ${brCount} local branches (looks like a development checkout).`);
    }
  }
  if (role === 'source') {
    signals.push('S5:role-source');
    reasons.push('git config kit.role is set to source on this checkout.');
  }

  // Directional S2 + cold unmarked TTY check when no source checkout signal fired.
  if (!signals.length) {
    const stamp = readStamp(path.join(home, STAMP_USER));
    const existingKitDir = stamp && typeof stamp.kitDir === 'string' && stamp.kitDir.trim() ? stamp.kitDir.trim() : '';
    if (existingKitDir) {
      const samePath = sameCanonicalPath(existingKitDir, kit);
      if (!samePath && role !== 'release') {
        signals.push('S2:moved-unmarked');
        reasons.push(`moving installed kitDir from ${toPosix(existingKitDir)} to ${toPosix(kit)} requires git config kit.role release on the new release copy.`);
      }
    } else if (role !== 'release' && !repairing && !ownerTty) {
      signals.push('TTY:cold-unmarked');
      reasons.push(`cold unmarked install ${target} onto ${toPosix(home)} requires an interactive owner terminal or kit.role=release.`);
    }
  }

  const wouldBlock = reasons.length > 0;
  return {
    carvedOut: null,
    signals,
    reasons,
    wouldBlock,
    blocked: wouldBlock && resolvedMode === 'enforce',
    shadow: resolvedMode === 'shadow',
    mode: resolvedMode,
    role,
  };
}

/**
 * Whether the kit folder is a release: HEAD exactly at tag v<VERSION>, and nothing changed, new or ignored under
 * the paths install copies. Only the CLI asks; install() itself also runs on fixture folders with no git.
 *
 * Returns:
 *     { describe, dirty: [files], problems: [lines] } - no problems means a release
 */
export function releaseState(kit) {
  const tag = 'v' + fs.readFileSync(path.join(kit, 'VERSION'), 'utf8').trim();
  const config = JSON.parse(fs.readFileSync(path.join(kit, 'kit.config.json'), 'utf8'));
  const paths = [...RELEASE_PATHS];
  // git status runs a program the config names: core.fsmonitor (off for every git install runs), or a filter that a
  // .gitattributes file names. The kit folder's own attributes and git config are in the fingerprint the held fix line
  // checks; the user's global attributes file is not read here. The rest of the global config stays (core.autocrlf
  // decides what a clean checkout looks like on Windows).
  const git = (...a) => spawnSync('git', ['-C', kit, ...NO_PROGRAMS, '-c', 'core.attributesFile=/dev/null', '-c', 'core.quotepath=false', ...a], { encoding: 'utf8', cwd: SAFE_CWD });
  // A kit folder copied inside another repo would read that repo's tags, so the kit folder must be the repo's top.
  const prefix = git('rev-parse', '--show-prefix');
  if (prefix.status !== 0) return { describe: null, dirty: [], problems: [`Not on release tag ${tag}: this kit folder has no git history.`] };
  if (prefix.stdout.trim()) return { describe: null, dirty: [], problems: [`Not on release tag ${tag}: this kit folder sits inside another git repo, not its own.`] };
  const describe = git('describe', '--tags', '--always').stdout.trim() || null;
  const problems = [];
  // HEAD is read once, as a commit id: the tag check and the tree below both name that commit, so a tag or HEAD moved
  // in between changes nothing install trusts (the 1.26.0 sweep, C3). A file moved after it no longer matches the tree.
  const head = git('rev-parse', '-q', '--verify', 'HEAD^{commit}').stdout.trim();
  if (!head || !git('tag', '--points-at', head).stdout.split(/\r?\n/).includes(tag)) problems.push(`Not on release tag ${tag}: HEAD is at ${describe}.`);
  // -z keeps names with spaces whole; a rename entry carries its old name as a second field, skipped here.
  const st = git('status', '--porcelain', '-z', '--ignored', '--untracked-files=all', '--', ...paths);
  // A failed status prints nothing, which must not read as a clean folder.
  if (st.status !== 0) problems.push(`git status failed in the kit folder, so what changed is unknown: ${(st.stderr || '').trim().split(/\r?\n/)[0] || `exit ${st.status}`}.`);
  const fields = st.status === 0 ? st.stdout.split('\0') : [];
  const dirty = [];
  for (let i = 0; i < fields.length; i++) {
    if (!fields[i]) continue;
    dirty.push(fields[i].slice(3));
    if (/^[RC]/.test(fields[i])) i++;
  }
  if (dirty.length) problems.push(`Changed or new files install would copy: ${dirty.slice(0, 10).join(', ')}${dirty.length > 10 ? `, and ${dirty.length - 10} more` : ''}.`);
  // The checked commit's tree, read here once: install checks every file it copies against this id.
  const tree = head ? git('rev-parse', '--verify', '-q', `${head}^{tree}`).stdout.trim() || null : null;
  return { describe, dirty, problems, tree };
}

/** The newest release tag the kit folder knows, or null. */
function newestTag(kit) {
  const r = spawnSync('git', ['-C', kit, ...NO_PROGRAMS, 'tag', '--list', 'v*', '--sort=-v:refname'], { encoding: 'utf8', cwd: SAFE_CWD });
  return r.status === 0 ? r.stdout.split(/\r?\n/).find((t) => /^v\d+\.\d+\.\d+$/.test(t)) || null : null;
}

/** How status names an install stamped as not a release, or null for a release or a stamp from before the check. */
function unreleasedText(stamp) {
  if (stamp.release !== false) return null;
  const dirty = (stamp.dirty || []).length;
  const left = (stamp.leftover || []).length;
  const extra = [dirty && `${dirty} uncommitted file(s)`, left && `${left} file(s) kept from an unreleased build`].filter(Boolean);
  return `unreleased ${stamp.describe || 'build'}${extra.length ? ` with ${extra.join(' and ')}` : ''}`;
}

// M13 (b) (build 11): a file only an unreleased build installed, changed here, is kept, and the install stays
// unreleased until it is gone; a reinstall keeps it again, so the line names it and the step that clears it.
const keptText = (stamp, fix) => ((stamp.leftover || []).length ? ` Kept from an unreleased build: ${stamp.leftover.join(', ')}. Keep what you need, remove it by hand, then run ${fix}.` : '');

// A git pull moves the kit folder onto main, off every release tag, so every fix line names a tag instead: one line
// that runs as typed in PowerShell and bash.
const releaseCheckout = (kit, tag) => `git -C "${toPosix(kit)}" fetch --tags; git -C "${toPosix(kit)}" checkout ${tag || '<newest v tag>'}`;

/**
 * List what the kit installs for one target.
 *
 * Args:
 *     ctx: { kit, home, target: 'user' | 'project', projectDir }
 *
 * Returns:
 *     { entries: [{ key, src, dest }], stampPath, memoryDir }
 */
// T13 (build 19): the two templates that assume an app with a client and HTML. They install where the project shows a
// UI, on request (--with-templates web), or where a copy is already in place, so no install retires one a project uses.
const APP_TEMPLATES = ['_Templates/_Component Spec Template.md', '_Templates/_Component Security Checklist.md'];
const UI_PACKAGES = /^(react|react-dom|preact|vue|nuxt|svelte|@sveltejs\/kit|solid-js|@angular\/core|next|astro|lit|@remix-run\/react|ember-source|electron|react-native|expo|gatsby|@builder\.io\/qwik|@tauri-apps\/api|alpinejs|htmx\.org|jquery)$/;
// The build 19 sweep: a package.json is read only as a plain file under 1 MB (a link to a device would hang install),
// with a byte-order mark taken off (PowerShell 5.1 writes one); a workspace's own package.json one level down
// (apps/*, packages/*) and a root index.html count too.
function uiPackage(file) {
  try {
    const st = fs.lstatSync(file);
    if (!st.isFile() || st.size > 1024 * 1024) return false;
    const pkg = JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, ''));
    return ['dependencies', 'devDependencies', 'peerDependencies'].some((k) => Object.keys((pkg && pkg[k]) || {}).some((n) => UI_PACKAGES.test(n)));
  } catch { return false; }
}
function showsUi(projectDir) {
  for (const d of ['components', 'src/components', 'app/components', 'index.html']) if (fs.existsSync(path.join(projectDir, d))) return true;
  if (uiPackage(path.join(projectDir, 'package.json'))) return true;
  for (const w of ['apps', 'packages']) {
    let names = [];
    try { names = fs.readdirSync(path.join(projectDir, w)).slice(0, 64); } catch { continue; }
    if (names.some((n) => uiPackage(path.join(projectDir, w, n, 'package.json')))) return true;
  }
  return false;
}

// SPOF-09: the CJS hooks require() ES modules, which node does unflagged from 20.19 and 22.12.
export function nodeFloorProblem(v = process.versions.node) {
  const [major, minor] = String(v).replace(/^v/, '').split('.').map(Number);
  const ok = (major === 20 && minor >= 19) || (major === 22 && minor >= 12) || major >= 23;
  return ok ? '' : `The kit needs Node 20.19 or later on 20, or 22.12 or later; this is ${v}. Install a newer Node, then run the command again.`;
}

// The first program of that name in an absolute PATH folder that answers --version; a relative folder is never read,
// and a shim that needs a shell never answers.
function verifiedProgram(name, folders = String(process.env.PATH ?? process.env.Path ?? '').split(path.delimiter)) {
  const exe = process.platform === 'win32' ? `${name}.exe` : name;
  for (const dir of folders) {
    if (!path.isAbsolute(dir) || !fs.existsSync(path.join(dir, exe))) continue;
    const r = spawnSync(path.join(dir, exe), ['--version'], { encoding: 'utf8', cwd: SAFE_CWD, timeout: 10000, windowsHide: true });
    if (r.status === 0) return { file: path.join(dir, exe), version: String(r.stdout).trim() };
  }
  return null;
}

/** SPOF-04: kit.mjs and verify.mjs run from the Claude folder. Their static imports are copied under */
// kit-tools/runtime/ in the kit's own layout, and the two top files point into it.
const RUNTIME_DIR = 'runtime';
const RUNTIME_TOPS = ['scripts/kit.mjs', 'scripts/verify.mjs'];
const RUNTIME_SCRIPTS = ['scripts/coherence-audit.mjs'];
const RUNTIME_DATA = ['VERSION', 'kit.config.json', 'CHANGELOG.md', 'rules/cues.json', 'rules/rule-index.json', 'user/kit-tools/agent-markers.json'];
const RUNTIME_ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), RUNTIME_DIR);
const resolveKit = (kit) => (kit && fs.existsSync(path.join(kit, 'VERSION')) ? kit : (fs.existsSync(path.join(RUNTIME_ROOT, 'VERSION')) ? RUNTIME_ROOT : kit));
const RELATIVE_IMPORT = /(\bfrom\s*|\bimport\s*\(\s*|\brequire\s*\(\s*|\bcreateRequire\s*\([^)]*\)\s*\(\s*|^import\s+)(['"])(\.{1,2}\/[^'"\n]+)\2/gm;

function runtimeEntries(kit, home) {
  if (!RUNTIME_TOPS.every((rel) => fs.existsSync(path.join(kit, rel)))) return [];
  const seen = new Set();
  const todo = [...RUNTIME_TOPS, ...RUNTIME_SCRIPTS];
  while (todo.length) {
    const rel = todo.pop();
    if (seen.has(rel) || rel.startsWith('..')) continue;
    const file = path.join(kit, rel);
    if (!fs.statSync(file, { throwIfNoEntry: false })?.isFile()) continue;
    seen.add(rel);
    for (const m of fs.readFileSync(file, 'utf8').matchAll(RELATIVE_IMPORT)) todo.push(path.posix.join(path.posix.dirname(rel), m[3]));
  }
  for (const rel of RUNTIME_DATA) {
    if (fs.statSync(path.join(kit, rel), { throwIfNoEntry: false })?.isFile()) seen.add(rel);
  }
  const entry = (key, rel, extra) => ({ key, src: path.join(kit, rel), dest: path.join(home, key), raw: true, ...extra });
  return [
    ...[...seen].sort().map((rel) => entry(`kit-tools/${RUNTIME_DIR}/${rel}`, rel)),
    ...RUNTIME_TOPS.map((rel) => entry(`kit-tools/${path.posix.basename(rel)}`, rel, { from: path.posix.dirname(rel) })),
  ];
}

const pointIntoRuntime = (text, from) => text.replace(RELATIVE_IMPORT, (m, lead, q, spec) => `${lead}${q}./${path.posix.join(RUNTIME_DIR, from, spec)}${q}`);

function plan({ kit, home, target, projectDir, withTemplates = [] }) {
  const entries = [];
  const add = (srcRoot, destRoot, prefix = '') => {
    for (const src of walk(srcRoot)) {
      const rel = toPosix(path.relative(srcRoot, src));
      entries.push({ key: prefix + rel, src, dest: path.join(destRoot, rel) });
    }
  };
  if (target === 'user') {
    add(path.join(kit, 'user'), home);
    entries.push(...runtimeEntries(kit, home));
    return { entries, stampPath: path.join(home, STAMP_USER) };
  }
  if (target !== 'project' || !projectDir) throw new Error('target must be "user" or "project <folder>"');
  const memoryDir = path.join(home, 'projects', projectSlug(projectDir), 'memory');
  add(path.join(kit, 'project'), projectDir);
  // The size baseline measures the kit repo's own files, so no project gets it.
  entries.splice(0, entries.length, ...entries.filter((e) => e.key !== '.kit/size-baseline.json'));
  const app = withTemplates.includes('web') || showsUi(projectDir) || APP_TEMPLATES.some((t) => fs.existsSync(path.join(projectDir, t)));
  if (!app) entries.splice(0, entries.length, ...entries.filter((e) => !APP_TEMPLATES.includes(e.key)));
  add(path.join(kit, 'memory'), memoryDir, 'memory/');
  // #214: the project's hooks read the shared marker registry from .claude/ (the kit keeps one copy, under user/kit-tools).
  // A kit folder with no registry (a synthetic fixture) adds nothing. Raw: it is data the hooks parse, never rendered.
  const markersSrc = path.join(kit, 'user', 'kit-tools', 'agent-markers.json');
  if (fs.existsSync(markersSrc)) entries.push({ key: '.claude/agent-markers.json', src: markersSrc, dest: path.join(projectDir, '.claude', 'agent-markers.json'), raw: true });
  return { entries, stampPath: path.join(projectDir, STAMP_PROJECT), memoryDir };
}

/**
 * Read every file a release install copies, once, and check each against the release tag's own tree (B20). The
 * release check and the fix line's fingerprint run before install reads the files, so a process left running could
 * swap one in between; the bytes install renders are the ones checked here, never read again.
 *
 * Returns:
 *     Map of source path to text
 */
function releaseBytes(kit, tree, entries) {
  const r = spawnSync('git', ['-C', kit, ...NO_PROGRAMS, 'ls-tree', '-r', '-z', '--full-tree', tree], { encoding: 'utf8', cwd: SAFE_CWD, maxBuffer: 64 * 1024 * 1024 });
  if (!/^[0-9a-f]{40,64}$/.test(String(tree)) || r.status !== 0) throw new Error('Install refused: the release tag\'s files could not be read in the kit folder.');
  const blobs = new Map();
  for (const line of r.stdout.split('\0')) {
    const m = /^\d+ blob ([0-9a-f]{40})\t(.+)$/s.exec(line);
    if (m) blobs.set(m[2], m[1]);
  }
  const out = new Map();
  const changed = [];
  for (const e of entries) {
    const rel = toPosix(path.relative(kit, e.src));
    const bytes = fs.readFileSync(e.src);
    const blob = crypto.createHash('sha1').update(`blob ${bytes.length}\0`).update(bytes).digest('hex');
    if (blobs.get(rel) !== blob) changed.push(rel);
    out.set(e.src, bytes.toString('utf8'));
  }
  if (changed.length) throw new Error(`Install refused: kit file(s) changed since the release check, so nothing was installed: ${changed.slice(0, 10).join(', ')}. Check out the release tag again, then rerun install.`);
  return out;
}

function renderEntry(kitInfo, entry, projectDir, home, checked = null) {
  const text = checked && checked.has(entry.src) ? checked.get(entry.src) : fs.readFileSync(entry.src, 'utf8');
  // The runtime copy is code, never rendered: kit.mjs holds the placeholders it fills.
  if (entry.raw) return entry.from ? pointIntoRuntime(text, entry.from) : text;
  // A project's .agents/skills mirror may be tracked in git, so it never gets this machine's Claude folder path.
  const mirrored = entry.key.startsWith('.agents/skills/');
  return render(text, {
    ownerName: kitInfo.config.ownerName,
    ownerProfile: kitInfo.ownerProfile,
    projectDir: projectDir ? toPosix(path.resolve(projectDir)) : undefined,
    claudeHome: home && !mirrored ? toPosix(path.resolve(home)) : undefined,
  });
}

const readStamp = (p) => ({ files: {}, ...(fs.existsSync(p) ? JSON.parse(fs.readFileSync(p, 'utf8')) : {}) });

// The 1.33.0 workbench verify (the owner, 2026-11-15, "Three-way merge"): a file the owner filled in and the kit also
// changed was skipped whole, so no release's rule change reached it. The version install last wrote is found among the
// kit folder's release tags (rendered as install renders it, and held to the hash the stamp recorded, so a wrong
// guess is never the base), and git merges the owner's edits and the kit's changes against it line by line. Returns
// { text } on a clean merge, { clashes } when a line both changed, or null when no tag gives the recorded base.
const MERGE_TAGS = 40;
// Args: ctx; src: the kit file the text is rendered from; renderOld: the old copy's text to what install wrote then;
// curBuf: the owner's file as bytes; base: the hash the stamp recorded; want: the kit's text now.
// Returns { text } on a clean merge, else { why } (a line both changed, or why it cannot be merged at all).
function threeWay({ ctx, src, renderOld, curBuf, base, want }) {
  // Text that is not UTF-8 would come back with its bytes replaced (the 1.33.1 sweep): it is never merged.
  const cur = curBuf.toString('utf8');
  if (!Buffer.from(cur, 'utf8').equals(curBuf)) return { why: 'it is not UTF-8 text, so it cannot be merged line by line' };
  const rel = toPosix(path.relative(ctx.kit, src));
  if (rel.startsWith('..') || path.isAbsolute(rel)) return { why: 'no release tag in the kit folder holds the version last installed here' };
  const git = (...a) => spawnSync('git', ['-C', ctx.kit, ...NO_PROGRAMS, ...a], { encoding: 'utf8', cwd: SAFE_CWD, maxBuffer: 16 * 1024 * 1024 });
  const tags = git('tag', '--list', 'v*', '--sort=-v:refname');
  let old = null;
  for (const tag of tags.status === 0 ? tags.stdout.split('\n').filter(Boolean).slice(0, MERGE_TAGS) : []) {
    const shown = git('show', `refs/tags/${tag}:${rel}`);
    if (shown.status !== 0) continue;
    const text = renderOld(shown.stdout);
    if (sha(text) === base) { old = text; break; }
  }
  if (old === null) return { why: 'no release tag in the kit folder holds the version last installed here' };
  // A file saved with Windows line endings is merged as lines, and keeps its endings.
  const crlf = /\r\n/.test(cur) && !/\r\n/.test(old) && !/\r\n/.test(want);
  const dir = kitTemp.makeTemp('kit-merge-');
  try {
    const at = (n, t) => { const p = path.join(dir, n); fs.writeFileSync(p, t); return p; };
    const r = spawnSync('git', [...NO_PROGRAMS, 'merge-file', '-p', at('yours', crlf ? cur.replace(/\r\n/g, '\n') : cur), at('base', old), at('kit', want)], { encoding: 'utf8', cwd: SAFE_CWD, maxBuffer: 16 * 1024 * 1024 });
    if (r.status === 0) return { text: crlf ? r.stdout.replace(/\n/g, '\r\n') : r.stdout };
    // git counts the clashes in its exit code; 128 and above, or none, is git's own error.
    if (r.status > 0 && r.status < 128) return { why: `${r.status} part${r.status === 1 ? '' : 's'} clash (a line both changed, or changes on lines next to each other)` };
    return { why: 'git could not merge it' };
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

// V3 (1.25.1): the files that guard a project - every script in .claude and every git hook. The launcher in the
// Claude config folder hashes them against a record kept there before every call, so one changed outside install holds
// every call; install always puts the kit's copy back, and fold-back never offers one to the kit.
// The project's own data (1.36.1): seeded by the first install, then the project's alone. A kit change to the template
// is never merged into it (the 1.36.0 template _State.json clashed in every project), updated, or folded back.
// T7 (build 12): the loop's bounds file too, the owner's from the first install, so no kit change loosens it.
export const DATA_FILES = ['_State.json', '_List.jsonl', '_Decisions.jsonl', '.claude/bounds.json'];
// 1.49.0 step 6: a limit added to the kit (ciFix) reached fresh installs only. A limit missing from the bounds file is
// added at the kit's value; nothing the owner set changes, and a file that does not read as one flat limits object is
// left alone. The build 23b sweep: each limit is offered once (the stamp keeps the names), so one the owner took out
// stays out; the edit lands in the top-level limits object, checked after; the file is replaced whole (a temp file
// renamed into place). Returns { changed, offered }: whether the file changed (or would, on a dry run), and every
// limit name the kit has now offered. The old copy goes to `keep` first.
function addMissingLimits(dest, want, dryRun, keep, offeredBefore = []) {
  const none = { changed: false, offered: offeredBefore };
  let mine, kits;
  if (fs.lstatSync(dest).isSymbolicLink()) return none;
  try { mine = JSON.parse(fs.readFileSync(dest, 'utf8')); kits = JSON.parse(want); } catch { return none; }
  const have = mine && mine.limits, add = kits && kits.limits;
  if (!have || typeof have !== 'object' || Array.isArray(have) || !add || typeof add !== 'object') return none;
  const offered = [...new Set([...offeredBefore, ...Object.keys(have), ...Object.keys(add)])].sort();
  const missing = Object.entries(add).filter(([k, v]) => !Object.hasOwn(have, k) && !offeredBefore.includes(k) && Number.isFinite(v));
  if (!missing.length) return { changed: false, offered };
  const text = fs.readFileSync(dest, 'utf8');
  // The top-level "limits": the last match whose result parses with the keys added there (an earlier nested object of
  // the same name is skipped, never edited).
  let next = null;
  for (const m of text.matchAll(/("limits"\s*:\s*\{)([^{}]*?)(\s*\})/g)) {
    const body = m[2].replace(/\s+$/, '');
    const extra = missing.map(([k, v]) => `${JSON.stringify(k)}: ${v}`).join(', ');
    const tryText = text.slice(0, m.index) + m[1] + body + (body.trim() ? ', ' : ' ') + extra + m[3] + text.slice(m.index + m[0].length);
    let got;
    try { got = JSON.parse(tryText); } catch { continue; }
    const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
    const { limits: gotLimits, ...gotRest } = got;
    const { limits: _l, ...mineRest } = mine;
    if (same(gotRest, mineRest) && Object.entries(have).every(([k, v]) => same(gotLimits[k], v)) && missing.every(([k, v]) => gotLimits[k] === v)) { next = tryText; break; }
  }
  if (next === null) return { changed: false, offered: offeredBefore };
  if (!dryRun) {
    fs.mkdirSync(path.dirname(keep), { recursive: true });
    fs.copyFileSync(dest, keep);
    const tmp = `${dest}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, next, { flag: 'wx' });
    fs.renameSync(tmp, dest);
  }
  return { changed: true, offered };
}
export const isGuarded = (key) => /^\.claude\/[^/]+\.(cjs|mjs)$/.test(key) || key === '.claude/memory-base.jsonl' || key === '.claude/agent-markers.json' || /^\.githooks\/[^/]+$/.test(key);
// K120 (1.42.0): in the Claude folder the kit's tools and hooks (the guard launcher among them) are its guard files: a
// changed one is put back, never kept or merged.
// The 1.42.0 sweep: every script the kit runs from there, a PowerShell one and a skill's own scripts included.
export const isUserTool = (key) => /^(kit-(tools|hooks)\/.+|skills\/.+)\.(cjs|mjs|js|ps1|sh)$/.test(key) || key === 'kit-tools/agent-markers.json';
// The kit's own git hooks, which the shims check the guard files before. Every other hook git knows gets a shim that
// runs the project's own hook of that name, so a host that keeps its hooks in .githooks keeps every one (1.25.1 sweep).
const GIT_HOOKS = ['pre-commit', 'commit-msg', 'pre-push'];
const OTHER_HOOKS = ['applypatch-msg', 'pre-applypatch', 'post-applypatch', 'pre-merge-commit', 'prepare-commit-msg', 'post-commit',
  'pre-rebase', 'post-checkout', 'post-merge', 'pre-receive', 'update', 'post-receive', 'post-update',
  'reference-transaction', 'pre-auto-gc', 'post-rewrite', 'sendemail-validate', 'fsmonitor-watchman',
  'p4-changelist', 'p4-prepare-changelist', 'p4-post-changelist', 'p4-pre-submit', 'post-index-change'];

/** Where the outside record and git hook shims of a project live (the launcher names them the same way). */
export function guardDir(home, projectDir) {
  return path.join(home, 'kit-guard', launch.recordName(projectDir));
}

/**
 * Intake #10 (v1.56.0): the 32-byte proof key the red-run, planted-run and unit-lock rows are signed with, kept in the
 * project's guard folder in the Claude folder, where a session in the project cannot read or swap it. A valid key (a
 * plain 32-byte file) is kept on reinstall; a link is removed, never written through, and the new key is made only
 * if no file is there by then. Owner read and write only.
 *
 * Returns:
 *     'kept' or 'made'
 */
export function provisionRedRunKey(home, projectDir) {
  const guardRoot = path.join(home, 'kit-guard');
  const dir = guardDir(home, projectDir);
  const file = path.join(dir, 'red-run.key');
  const outsideOf = (a, b) => { const r = path.relative(b, a); return r.startsWith('..') || path.isAbsolute(r); };
  const refuse = (p) => {
    throw new Error(`Install refused: the guard folder for red-run.key (${toPosix(p)}) is a link or leads out of the Claude folder, so no key was written.`);
  };
  fs.mkdirSync(home, { recursive: true });
  const realHome = fs.realpathSync.native(home);
  const guardSt = fs.lstatSync(guardRoot, { throwIfNoEntry: false });
  if (guardSt && (!guardSt.isDirectory() || guardSt.isSymbolicLink())) refuse(guardRoot);
  if (!guardSt) fs.mkdirSync(guardRoot, { recursive: true });
  const guardAfter = fs.lstatSync(guardRoot);
  const realGuard = fs.realpathSync.native(guardRoot);
  if (!guardAfter.isDirectory() || guardAfter.isSymbolicLink() || outsideOf(realGuard, realHome) || realGuard === realHome) refuse(guardRoot);
  const dirSt = fs.lstatSync(dir, { throwIfNoEntry: false });
  if (dirSt && (!dirSt.isDirectory() || dirSt.isSymbolicLink())) refuse(dir);
  if (!dirSt) fs.mkdirSync(dir, { recursive: true });
  const dirAfter = fs.lstatSync(dir);
  const realDir = fs.realpathSync.native(dir);
  if (!dirAfter.isDirectory() || dirAfter.isSymbolicLink() || outsideOf(realDir, realGuard) || realDir === realGuard || outsideOf(realDir, realHome)) refuse(dir);
  // A Claude folder kept inside the project would put the key where a session in the project reads it: none is made.
  if (!outsideOf(realDir, fs.realpathSync.native(projectDir))) return 'inside';
  const st = fs.lstatSync(file, { throwIfNoEntry: false });
  if (st && st.isFile() && !st.isSymbolicLink() && st.nlink === 1 && st.size === 32) {
    if (process.platform !== 'win32') fs.chmodSync(file, 0o600);
    return 'kept';
  }
  if (st && st.isDirectory() && !st.isSymbolicLink()) throw new Error(`Install refused: red-run.key at ${toPosix(file)} is a folder: remove it, then install project again.`);
  if (st) fs.rmSync(file);
  // wx: made only where no file is, so a link put there in between is never followed.
  fs.writeFileSync(file, crypto.randomBytes(32), { flag: 'wx', mode: 0o600 });
  if (process.platform !== 'win32') fs.chmodSync(file, 0o600);
  return 'made';
}

/**
 * Intake #10: the kit's own scripts a session may run, each with its SHA-256, so a hook can tell the kit's test runner
 * from a file of the same name a branch wrote. Plain files only, read where no part of the path is a link.
 *
 * Returns:
 *     { '<kit-relative path>': '<64 lowercase hex>' }
 */
export function kitScriptHashes(kit) {
  const root = path.resolve(kit);
  const dir = path.join(root, 'scripts');
  const out = {};
  const st = fs.lstatSync(dir, { throwIfNoEntry: false });
  if (!st || st.isSymbolicLink() || !st.isDirectory()) return out;
  for (const e of fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : 1))) {
    if (!e.isFile() || e.isSymbolicLink() || !/\.(mjs|cjs|js)$/.test(e.name)) continue;
    out[`scripts/${e.name}`] = crypto.createHash('sha256').update(fs.readFileSync(path.join(dir, e.name))).digest('hex');
  }
  return out;
}

/**
 * K81 (build 11): forget the guard record of a project folder the owner deleted, so the launcher stops reading it on
 * every call. Only when the folder is gone and the drive or share it was on answers: a project on an unplugged drive
 * or an offline share keeps its record, its git hook shims and the owner's accepted files. K94 (build 12): the folder
 * above it may be gone too (a deleted probe folder held its records for good), so only the root is asked. A drive
 * mounted on a folder that answers looks deleted (the parent check missed that as well); its project then comes back
 * with no record, and the launcher holds every call there until install project runs again: closed, not open.
 *
 * Args:
 *     home: the Claude folder that holds kit-guard
 *     dir: the deleted project folder
 *     exists: the existence check (a test stands in a drive that does not answer)
 *
 * Returns:
 *     { removed: [record folders], why: '' } or { removed: [], why } when nothing is removed
 */
export function forget({ home, dir, exists = fs.existsSync }) {
  const abs = path.resolve(String(dir || ''));
  // There unless the file system says it is not, in any case of its name: a folder the session cannot read, or one
  // spelled in another case, is a live project (the build 12 sweep).
  const missing = () => {
    try { fs.lstatSync(abs); return false; } catch (e) { if (e.code !== 'ENOENT') return false; }
    try { const base = path.basename(abs).toLowerCase(); return !fs.readdirSync(path.dirname(abs)).some((n) => n.toLowerCase() === base); } catch (e) { return e.code === 'ENOENT' || e.code === 'ENOTDIR'; }
  };
  if (!dir || exists(abs) || !missing()) return { removed: [], why: `${toPosix(abs)} is there: forget is only for a project folder that was deleted` };
  const root = path.parse(abs).root;
  if (!exists(root)) return { removed: [], why: `its drive or share (${toPosix(root)}) does not answer, so it may only be offline; its record stays` };
  const removed = [];
  for (const d of [guardDir(home, abs), legacyGuardDir(home, abs)].filter(Boolean)) {
    if (!fs.existsSync(d)) continue;
    fs.rmSync(d, { recursive: true, force: true });
    removed.push(toPosix(d));
  }
  return { removed, why: removed.length ? '' : `no guard record names ${toPosix(abs)}` };
}

/** Where 1.25.1 kept a project's record, when its name was too long for B13 to keep (C2); null when it is the same. */
function legacyGuardDir(home, projectDir) {
  const old = path.join(home, 'kit-guard', launch.legacyRecordName(projectDir));
  return old === guardDir(home, projectDir) ? null : old;
}

// A project's record, or the one 1.25.1 wrote under the long name, so an upgrade keeps the owner's accepts (C2).
const readRecord = (home, projectDir) => {
  for (const dir of [guardDir(home, projectDir), legacyGuardDir(home, projectDir)].filter(Boolean)) {
    try { return JSON.parse(fs.readFileSync(path.join(dir, 'record.json'), 'utf8')); } catch { /* next */ }
  }
  return null;
};

/**
 * Write a project's git hook shims into its record folder. Each asks the launcher first, then runs the project's own
 * hook. install project writes them; install user rewrites them for every recorded project, so a project installed
 * before a shim change never keeps an old shim that runs a hook unchecked (the 1.26.0 sweep, C9).
 *
 * Returns:
 *     the sha256 of each shim, by hook name
 */
export function writeShims(home, hooks, proj, nodePath = process.execPath) {
  fs.mkdirSync(hooks, { recursive: true });
  const launcher = toPosix(path.join(home, 'kit-tools', 'kit-launch.cjs'));
  const node = launch.stableNodePath(nodePath);
  // Single quotes, so no $, backtick or quote in a folder name is read by the shell (the 1.25.1 sweep); NODE_OPTIONS
  // cleared and node's own folder first, as the launcher's own entry does.
  const q = launch.shq;
  const head = ['#!/bin/sh', '# The kit\'s hook shim (V3): the guard files are checked from outside the project before the project\'s hook runs.',
    'NODE_OPTIONS=; export NODE_OPTIONS', `PATH=${q(launch.shellDir(path.dirname(node)))}:"$PATH"; export PATH`];
  for (const name of [...GIT_HOOKS, ...OTHER_HOOKS]) {
    const own = `${proj}/.githooks/${name}`;
    // Every shim that runs a project hook checks the guard files first (B19): a branch that carries a new hook would
    // otherwise run it in the same checkout that wrote it. The launcher then hands back a copy of the hook written from
    // the bytes it checked, and that copy runs, never the project's file read again (C11). A shim with no project hook
    // to run exits at once.
    const checkFirst = `run=$(${q(launch.shellDir(node))} ${q(launcher)} git-hook ${q(proj)} ${name} </dev/null) || exit 1`;
    // A launcher from before C11 (1.26.0) checks and prints no copy: the shim names the fix, never runs exec "" (K4).
    const older = `[ -n "$run" ] || { echo "Kit: the kit in the Claude folder is older than this project's; run kit.mjs install user from the release copy, then try again." >&2; exit 1; }`;
    const body = GIT_HOOKS.includes(name) ? [
      `[ -f ${q(own)} ] || { echo "Kit: .githooks/${name} is missing; run kit.mjs install project." >&2; exit 1; }`,
      checkFirst, older,
    ] : [`[ -x ${q(own)} ] || exit 0`, checkFirst, older];
    fs.writeFileSync(path.join(hooks, name), [...head, ...body, `KIT_HOOK_PROJECT=${q(proj)}; export KIT_HOOK_PROJECT`, 'exec "$run" "$@"', ''].join('\n'));
    fs.chmodSync(path.join(hooks, name), 0o755);
  }
  // A shim the kit no longer writes (push-to-checkout and proc-receive, dropped in 1.26.0) would still run its project
  // hook unchecked, so it goes.
  for (const e of fs.readdirSync(hooks)) if (![...GIT_HOOKS, ...OTHER_HOOKS].includes(e)) fs.rmSync(path.join(hooks, e), { force: true });
  return Object.fromEntries([...GIT_HOOKS, ...OTHER_HOOKS].map((name) => [name, crypto.createHash('sha256').update(fs.readFileSync(path.join(hooks, name))).digest('hex')]));
}

/**
 * Write the outside record and the git hook shims for a project. Each shim asks the launcher first, then runs the
 * project's own hook, so a hook swapped by a branch cannot pass the push in the same command that swapped it.
 *
 * Returns:
 *     the shims folder, in the form core.hooksPath takes
 */
function writeGuardRecord(ctx, kitInfo, files, keys, prev, isHost, skipped) {
  const dir = guardDir(ctx.home, ctx.projectDir);
  const hooks = path.join(dir, 'hooks');
  const proj = toPosix(path.resolve(ctx.projectDir));
  writeShims(ctx.home, hooks, proj, ctx.nodePath || process.execPath);
  // A guard file the kit did not write (a host's own tracked hook it skipped) is recorded as it is, so a swap of it
  // still holds every call.
  // A host's own guard file is recorded as it stands the first time; after that a change to it stays held, even through
  // a reinstall, until the owner accepts it with --accept-host (which the held fix line may not carry).
  const guarded = {};
  const host = [];
  // Every version of a host file the owner has accepted (B15): a host hook that differs between branches would
  // otherwise hold after each plain checkout, and accepting it on one branch held the other. A version never
  // accepted still holds every call.
  const accepted = {};
  const acceptedOf = (key) => [...new Set([...((prev && prev.accepted && prev.accepted[key]) || []), ...(prev && prev.files && prev.files[key] ? [prev.files[key]] : [])])].filter((h) => /^[0-9a-f]{64}$/.test(h));
  // Every other hook in .githooks is the host's: the shims run it, so it is recorded too. One that appears after the
  // first record holds every call until the owner accepts it (the second pass on 0772397).
  let extras = [];
  try { extras = fs.readdirSync(path.join(ctx.projectDir, '.githooks'), { withFileTypes: true }).filter((e) => !e.isDirectory()).map((e) => `.githooks/${e.name}`).filter((k) => !keys.includes(k)); } catch { /* none */ }
  // The folder list (E3) is the owner's file, recorded as it stands like a host's own hook: read only from the
  // project, a branch switch, a reset, a stash or a clean dropped it and every folder on it lost its hold (the
  // 1.29.0 sweep). Gone or changed since it was recorded, every call stays held until the owner accepts that.
  const LIST = '.claude/protected-folders.json';
  const listed = fs.existsSync(path.join(ctx.projectDir, LIST)) || Boolean(prev && prev.files && prev.files[LIST]);
  for (const key of [...keys.filter(isGuarded), ...extras, ...(listed ? [LIST] : [])].sort()) {
    const file = path.join(ctx.projectDir, key);
    if (key === LIST) {
      const was = prev && prev.files && prev.files[key];
      // One accepted version at a time: an older list the owner once accepted is not accepted again by itself.
      const known = was && /^[0-9a-f]{64}$/.test(was) ? [was] : [];
      const ok = (ctx.acceptHost || []).includes(key);
      const now = fs.existsSync(file) ? crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex') : null;
      if (!now && (!was || ok)) continue;
      host.push(key);
      if (was && !ok && (!now || !known.includes(now))) {
        guarded[key] = was;
        skipped.push({ file: key, reason: `the folder list ${now ? 'changed' : 'is gone'} since it was recorded, so every call stays held: put it back as it was, or the owner accepts the change in their own terminal with install project --accept-host ${key}` });
      } else guarded[key] = now;
      accepted[key] = [guarded[key]];
      continue;
    }
    if (extras.includes(key) && prev && !(prev.files && prev.files[key]) && !(ctx.acceptHost || []).includes(key)) {
      skipped.push({ file: key, reason: `a hook added to .githooks since the last install, so every call stays held: remove it, or the owner accepts it with install project --accept-host ${key}` });
      continue;
    }
    if (!extras.includes(key) && !isHost(key)) { if (files[key]) guarded[key] = files[key]; continue; }
    if (!fs.existsSync(file)) continue;
    host.push(key);
    // The first record (B16): with no record, "the kit never wrote this" came from the project stamp, which a branch
    // can edit in tracked mode and a script can edit in any. A file the kit ships, taken as the host's on that word
    // alone, holds every call until the owner accepts it (widened by the owner, 2026-11-11: whatever git tracks).
    // A file held this way stays in that state on later installs until one of its two ways out is taken (the 1.26.0
    // sweep: --force wrote the kit's copy and the hold stayed).
    // A file the kit ships is the host's only once the owner accepts it, on any install, not just the first (the 1.26.0
    // sweep: a guard file a later release adds, tracked by a branch first, was taken on a reinstall, C1; and a record
    // written before the owner had to accept kept its host entries, C10). The record keeps which keys the owner
    // accepted; a record with none of them holds each kit file it calls the host's until the owner accepts it.
    const ownerOk = ((prev && prev.ownerAccepted) || []).includes(key);
    const firstHold = !prev || !ownerOk || (prev.files && prev.files[key] === 'not yet accepted');
    if (firstHold && keys.includes(key) && !(ctx.acceptHost || []).includes(key)) {
      const now = crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
      if (files[key] && now === files[key]) {
        // The kit's own copy is there (install project --force put it back): it is the kit's file, not the host's.
        host.pop();
        guarded[key] = files[key];
        continue;
      }
      guarded[key] = 'not yet accepted';
      accepted[key] = [];
      skipped.push({ file: key, reason: `the kit ships this file and the project keeps its own, so every call stays held until the owner checks it: the owner accepts the project's file with install project --accept-host ${key}, or puts the kit's copy in its place with install project --force (that overwrites the project's file)` });
      continue;
    }
    const now = crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
    const was = prev && prev.files && prev.files[key];
    const known = acceptedOf(key);
    if (was && !known.includes(now) && !(ctx.acceptHost || []).includes(key)) {
      guarded[key] = was;
      skipped.push({ file: key, reason: `the host's own hook changed since it was recorded, so every call stays held: restore it from git, or the owner accepts it with install project --accept-host ${key}` });
    } else guarded[key] = now;
    accepted[key] = [...new Set([...known, guarded[key]])];
  }
  const shims = Object.fromEntries([...GIT_HOOKS, ...OTHER_HOOKS].map((name) => [name, crypto.createHash('sha256').update(fs.readFileSync(path.join(hooks, name))).digest('hex')]));
  const ownerAccepted = [...new Set([...((prev && prev.ownerAccepted) || []), ...(ctx.acceptHost || [])])].filter((k) => host.includes(k)).sort();
  const record = { projectDir: proj, kitDir: toPosix(path.resolve(ctx.kit)), kitFingerprint: launch.kitFingerprint(ctx.kit), version: kitInfo.version, files: guarded, host, accepted, ownerAccepted, shims, hooksPath: null };
  fs.writeFileSync(path.join(dir, 'record.json'), JSON.stringify(record, null, 2) + '\n');
  // A record 1.25.1 kept under the long name has moved here (C2); the old folder and its shims go.
  const old = legacyGuardDir(ctx.home, ctx.projectDir);
  if (old) fs.rmSync(old, { recursive: true, force: true });
  return toPosix(hooks);
}

/**
 * Take every old entry that runs a kit guard file itself out of .claude/settings.json and settings.local.json, keeping
 * a backup and every other line. A byte-order mark is read past (the second pass on 0772397: the parse failed and
 * the entry stayed).
 *
 * Returns:
 *     the files that changed, relative to the project
 */
function dropProjectGuardEntry(projectDir, backupDir) {
  const changed = [];
  for (const name of ['settings.json', 'settings.local.json']) {
    const file = path.join(projectDir, '.claude', name);
    let s;
    try { s = JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, '')); } catch { continue; }
    // Every PreToolUse hook that runs a kit guard from its kit place itself goes: the guard.cjs entry of 1.25.0 and the
    // separate guard entries of 1.24.0 and before alike (K49: those ran every guard twice beside the launcher). Only
    // that event and only those paths (.claude/<guard>.cjs, kit-hooks/<hook>.cjs): a project's own hook of the same
    // file name elsewhere is the project's (the 1.31.0 sweep). A group or hook of an odd shape is left as it is.
    if (!launch.oldGuardEntries(JSON.stringify(s)).length) continue;
    const named = (h) => launch.runsKitGuard(h).length > 0;
    s.hooks.PreToolUse = s.hooks.PreToolUse
      .map((e) => (e && typeof e === 'object' && Array.isArray(e.hooks) ? { ...e, hooks: e.hooks.filter((h) => !named(h)) } : e))
      .filter((e) => !(e && typeof e === 'object' && Array.isArray(e.hooks) && !e.hooks.length));
    if (!s.hooks.PreToolUse.length) delete s.hooks.PreToolUse;
    fs.mkdirSync(path.join(backupDir, '.claude'), { recursive: true });
    fs.copyFileSync(file, path.join(backupDir, '.claude', name));
    fs.writeFileSync(file, JSON.stringify(s, null, 2) + '\n');
    changed.push(`.claude/${name}`);
  }
  return changed;
}

/** The node install user recorded in a Claude config folder, which the launcher entry names. */
const homeNode = (home) => { try { return JSON.parse(fs.readFileSync(path.join(home, STAMP_USER), 'utf8')).node || null; } catch { return null; } };

/** The guard faults status reports for a project: files changed outside install, hooks turned off, no launcher. */
function guardFaults(home, projectDir) {
  const rec = readRecord(home, projectDir);
  const faults = [];
  if (!rec) return [`no outside guard record in ${toPosix(path.join(home, 'kit-guard'))}`];
  // The same check the launcher runs before every call (B22): guard files, the shims, .githooks extras, links and the
  // hooks path, so status never calls current what the launcher holds.
  const v = launch.verify(path.resolve(projectDir), rec, [], path.join(guardDir(home, projectDir), 'hooks'));
  const changed = v.changed;
  if (changed.length) faults.push(`${changed.length} kit guard file(s) changed outside install: ${changed.join(', ')}`);
  if (v.hooksPath) faults.push(`core.hooksPath changed outside install (now ${v.hooksPath})`);
  for (const name of ['settings.json', 'settings.local.json']) {
    let text = null;
    try { text = fs.readFileSync(path.join(projectDir, '.claude', name), 'utf8'); } catch { continue; }
    const why = launch.settingsProblem(text);
    if (why) faults.push(`.claude/${name}: ${why}`);
  }
  let user = null;
  try { user = JSON.parse(fs.readFileSync(path.join(home, 'settings.json'), 'utf8').replace(/^\uFEFF/, '')); } catch { /* none */ }
  if (!launch.launcherWired(user, path.join(home, 'kit-tools', 'kit-launch.cjs'), homeNode(home))) faults.push('the guard launcher is not wired whole in the Claude config folder settings.json (run kit.mjs install user)');
  // R7.2: the start script every call runs through, held to the hash install user recorded for it.
  // A record with no entry for it is a fault, not a pass (the commit security review).
  // K511 (v1.56.0): kit-start.cjs, which the launcher line now runs, is held the same way.
  let startFiles = null;
  try { startFiles = JSON.parse(fs.readFileSync(path.join(home, STAMP_USER), 'utf8')).files || {}; } catch { /* no record: install user is reported elsewhere */ }
  for (const name of startFiles ? ['kit-start.cjs'] : []) {
    const want = startFiles[`kit-tools/${name}`] || null;
    if (!want) { faults.push(`kit-tools/${name} has no install record (run kit.mjs install user)`); continue; }
    let now = null;
    // Raw bytes, as kit-start.cjs hashes them: decoded text reads different bad bytes as one character.
    try { now = crypto.createHash('sha256').update(fs.readFileSync(path.join(home, 'kit-tools', name))).digest('hex'); } catch { /* gone */ }
    if (now !== want) faults.push(`kit-tools/${name} changed outside install${now ? '' : ' (missing)'} (run kit.mjs install user)`);
  }
  return faults;
}

/**
 * Wire the kit gate into the Claude config folder's own settings.json, once, keeping everything else in it. The
 * gate must run in every folder, including one with no kit files to carry a hook (the owner, 2026-10-31).
 *
 * Returns:
 *     { gate: 'added', 'present' or a reason it was left alone,
 *       shellOffByKit: whether disableSkillShellExecution is on because the kit turned it on }
 */
// Weekly #2 (v1.56.0): the first Claude Code that runs a PreSkillShellCommand hook before a skill's shell command.
const SKILL_SHELL_HOOK_MIN = '2.1.332';
/** Whether a `claude --version` text names a Claude Code that runs the PreSkillShellCommand hook (unknown: no). */
export function skillShellHookSupported(text) {
  // Only a version that opens a line: a wrapper's own "node v22.x" line is not Claude Code's version.
  const m = /^\s*(\d+\.\d+\.\d+)\b/m.exec(String(text ?? ''));
  return Boolean(m) && !semverAbove(SKILL_SHELL_HOOK_MIN, m[1]);
}

/** Weekly #12: auto compact turned off, or a bash output cap outside 15000 to 40000, in the Claude folder settings. */
function sessionLimitFaults(home) {
  let s = null;
  try { s = JSON.parse(fs.readFileSync(path.join(home, 'settings.json'), 'utf8').replace(/^\uFEFF/, '')); } catch { return []; }
  const out = [];
  if (s && s.autoCompactEnabled === false) out.push('autoCompactEnabled is false, which lets a session run past its context: remove it');
  const cap = s && s.bashOutputMaxChars;
  if (cap !== undefined && (!Number.isInteger(cap) || cap < 15000 || cap > 40000)) out.push(`bashOutputMaxChars is ${JSON.stringify(cap)}: keep it from 15000 to 40000, or remove it`);
  return out;
}

/**
 * #221-P1: Claude Code prunes session history after cleanupPeriodDays (30 when unset). Reads that one integer from the
 * Claude folder's settings.json and names a setting under minDays, so history is kept long enough to learn from.
 * Advisory and read-only: it never writes the file, reads no other key, echoes no value but the integer, and never reads
 * through a link or a non-regular file (a symlink or junction on the folder or the file reads as a fault).
 *
 * Args:
 *     home: the Claude config folder
 *     opts.minDays: the least days of history that passes (default 180)
 *
 * Returns:
 *     Array of advisory lines, empty when cleanupPeriodDays is an integer of at least minDays
 */
export function retentionPeriodFaults(home, { minDays = 180 } = {}) {
  const fix = `set "cleanupPeriodDays": ${minDays} in ${toPosix(path.join(String(home || ''), 'settings.json'))} yourself (the kit never writes it)`;
  const file = path.join(String(home || ''), 'settings.json');
  let text;
  try {
    if (fs.lstatSync(String(home || '')).isSymbolicLink()) return [`cleanupPeriodDays not read: the Claude folder is a link, which is never followed; ${fix}`];
    const st = fs.lstatSync(file);
    if (st.isSymbolicLink() || !st.isFile()) return [`cleanupPeriodDays not read: settings.json is a link or not a plain file, which is never followed; ${fix}`];
    text = fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, '');
  } catch (e) {
    if (e && e.code === 'ENOENT') return [`cleanupPeriodDays is unset (Claude Code then prunes history after 30 days): ${fix}`];
    return [`cleanupPeriodDays not read: settings.json could not be read; ${fix}`];
  }
  let s;
  try { s = JSON.parse(text); } catch { return [`cleanupPeriodDays not read: settings.json is not valid JSON; ${fix}`]; }
  if (!s || typeof s !== 'object' || Array.isArray(s)) return [`cleanupPeriodDays not read: settings.json is not a JSON object; ${fix}`];
  if (!Object.hasOwn(s, 'cleanupPeriodDays')) return [`cleanupPeriodDays is unset (Claude Code then prunes history after 30 days): ${fix}`];
  const v = s.cleanupPeriodDays;
  if (typeof v !== 'number' || !Number.isInteger(v)) return [`cleanupPeriodDays is not a whole number (it is a ${typeof v === 'number' ? 'fraction' : typeof v}): ${fix}`];
  if (v < minDays) return [`cleanupPeriodDays is ${v}, so history older than ${v} days is pruned (the kit wants at least ${minDays}): ${fix}`];
  return [];
}

function hookCommandText(h) {
  if (!h || typeof h !== 'object') return '';
  const parts = [typeof h.command === 'string' ? h.command : '', ...(Array.isArray(h.args) ? h.args.map(String) : [])];
  return parts.join(' ').replace(/'\\''/g, "'").replace(/\\\\/g, '/').replace(/\\/g, '/');
}

/** The env-clearing line that starts a launcher through kit-start.cjs beside it (U1, v1.56.0). */
function startLine(launcher, nodePath, mode = '') {
  const start = toPosix(path.join(path.dirname(launcher), 'kit-start.cjs'));
  const stableNode = launch.stableNodePath(nodePath);
  return `NODE_OPTIONS= ${launch.shq(launch.shellDir(stableNode))} ${launch.shq(start)} ${launch.shq(toPosix(launcher))}${mode ? ` ${mode}` : ''}`;
}

function wireGate(home, dryRun, lead, { setModel = false, claudeVersion = null, shellOffByKit = false, nodePath = process.execPath } = {}) {
  const file = path.join(home, 'settings.json');
  let settings = {};
  if (fs.existsSync(file)) {
    try { settings = JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return { gate: 'settings.json is not valid JSON, so the gate was not added: fix it and install again', shellOffByKit }; }
  }
  // V3 (1.25.1): the guard launcher runs on every tool from here, where a project file cannot reach it, and refuses a
  // settings change that would turn the hooks off mid-session.
  // U1 (v1.56.0): the launcher starts through kit-start.cjs from a shell line that clears NODE_OPTIONS before node
  // loads (a settings env reaches every hook); kit-start.cjs holds itself and the launcher to the install record and
  // denies a call no guard answered. An entry of an older form is replaced, never kept beside the new one.
  const launcher = path.join(home, 'kit-tools', 'kit-launch.cjs');
  const node = launch.stableNodePath(nodePath);
  const skillShell = skillShellHookSupported(claudeVersion);
  const gate = { type: 'command', command: 'node', args: [toPosix(path.join(home, 'kit-hooks', 'kit-gate.cjs'))], timeout: 10 };
  const wants = [
    ['UserPromptSubmit', 'kit-gate.cjs', { hooks: [gate] }],
    // Weekly #20: a slash command's expanded prompt passes the same gate, and a gate that cannot run holds it.
    ['UserPromptExpansion', 'kit-gate.cjs', { hooks: [{ ...gate, onFailure: 'block' }] }],
    ['PreToolUse', 'kit-launch.cjs', { matcher: '.*', hooks: [{ type: 'command', command: startLine(launcher, node), timeout: 10, onFailure: 'block' }] }],
    ['ConfigChange', 'kit-launch.cjs', { hooks: [{ type: 'command', command: startLine(launcher, node, 'config-change'), timeout: 10, onFailure: 'block' }] }],
    // A start-up notice only: a session start that fails never blocks the session.
    ['SessionStart', 'kit-launch.cjs', { hooks: [{ type: 'command', command: `NODE_OPTIONS= ${launch.shq(launch.shellDir(node))} ${launch.shq(toPosix(launcher))} session-start`, timeout: 30 }] }],
  ];
  // Weekly #2: a skill's shell command runs through the guards where Claude Code has the hook; where it has not, skill
  // shell commands are turned off, since nothing would check them.
  if (skillShell) wants.push(['PreSkillShellCommand', 'kit-launch.cjs', { matcher: 'Bash|PowerShell', hooks: [{ type: 'command', command: startLine(launcher, node, 'skill-shell'), timeout: 10, onFailure: 'block' }] }]);
  const before = JSON.stringify(settings);
  for (const [event, file, entry] of wants) {
    const named = (h) => hookCommandText(h).includes(file);
    const list = ((settings.hooks ||= {})[event] ||= []);
    if (file === 'kit-gate.cjs' && event === 'UserPromptSubmit') {
      if (!list.some((e) => (e.hooks || []).some(named))) list.push(entry);
      continue;
    }
    if (list.length === 1 && JSON.stringify(list[0]) === JSON.stringify(entry)) continue;
    settings.hooks[event] = [...list.filter((e) => !(e.hooks || []).some(named)), entry];
  }
  if (!skillShell) {
    const named = (h) => hookCommandText(h).includes('kit-launch.cjs');
    const left = (settings.hooks.PreSkillShellCommand || []).filter((e) => !(e.hooks || []).some(named));
    if (left.length) settings.hooks.PreSkillShellCommand = left; else delete settings.hooks.PreSkillShellCommand;
    // Only the kit's own switch is remembered: one the owner had set is theirs, and stays after an upgrade.
    if (settings.disableSkillShellExecution !== true) shellOffByKit = true;
    settings.disableSkillShellExecution = true;
  } else if (shellOffByKit) {
    delete settings.disableSkillShellExecution;
    shellOffByKit = false;
  }
  // Weekly #4, #7, #9, #20: no workflow fan-out a session starts by itself, no skills synced in from claude.ai, and the
  // two skills that push and watch a PR on their own stay off. These are set every install; the cache times only seed.
  settings.disableWorkflows = true;
  settings.workflowKeywordTriggerEnabled = false;
  settings.ultracode = false;
  settings.syncClaudeAiSkills = false;
  settings.skillOverrides = { ...(settings.skillOverrides && typeof settings.skillOverrides === 'object' ? settings.skillOverrides : {}), 'ship-local': 'off', steward: 'off' };
  settings.permissions = settings.permissions && typeof settings.permissions === 'object' ? settings.permissions : {};
  const deny = Array.isArray(settings.permissions.deny) ? settings.permissions.deny : [];
  if (!deny.includes('Workflow')) settings.permissions.deny = [...deny, 'Workflow'];
  settings.promptCacheTtl ??= '1h';
  settings.subagentPromptCacheTtl ??= '5m';
  // E36 (build 24): the lead runs on the model and effort its table step names. L6b (v1.56.0): a model or effort the
  // owner set stays, unless install runs with --set-model; every other key the owner set stays too.
  if (lead && lead.model && (setModel || settings.model === undefined)) settings.model = lead.model;
  if (lead && lead.effort && (setModel || settings.effortLevel === undefined)) settings.effortLevel = lead.effort;
  if (JSON.stringify(settings) === before) return { gate: 'present', shellOffByKit };
  if (!dryRun) {
    fs.mkdirSync(home, { recursive: true });
    fs.writeFileSync(file, JSON.stringify(settings, null, 2) + '\n');
  }
  return { gate: 'added', shellOffByKit };
}

// K341 (build 24): a project's .kit/models.json may change a step's model, but not to a model below the step's floor and
// not on a never-drop step. Install project refuses such an override before it writes anything, naming the step (or
// models.json for a file it cannot read), and writes .claude/model-floors.json, the floors the installed
// .claude/model-override.mjs reads. The rule matches that file's: same family-and-generation rank as model-table.mjs.
function modelOverrideGate(ctx, kitInfo) {
  if (ctx.target !== 'project') return;
  const floors = {};
  for (const [name, s] of Object.entries(kitInfo.config.steps || {})) {
    if (s.floor === undefined && s.neverDrop !== true) continue;
    floors[name] = { model: s.model, ...(s.floor !== undefined ? { floor: s.floor } : {}), ...(s.neverDrop === true ? { neverDrop: true } : {}) };
  }
  const rank = (model) => { const m = String(model ?? '').toLowerCase(); return m.includes('opus') ? 3 : m.includes('sonnet') ? 2 : m.includes('haiku') ? 1 : 0; };
  const generation = (model) => { const m = /-(\d+(?:-\d+)*)$/.exec(String(model ?? '').toLowerCase()); return m ? m[1].split('-').map(Number) : []; };
  const meets = (model, floor) => {
    if (rank(floor) === 0) return false;
    if (rank(model) !== rank(floor)) return rank(model) > rank(floor);
    const a = generation(model), b = generation(floor);
    for (let i = 0; i < Math.max(a.length, b.length); i++) {
      const x = a[i] ?? 0, y = b[i] ?? 0;
      if (x !== y) return x > y;
    }
    return true;
  };
  const file = path.join(ctx.projectDir, '.kit', 'models.json');
  if (fs.existsSync(file)) {
    const shape = 'Its shape is {"steps":{"<step>":{"model":"<id>"}}}. Nothing was written: fix .kit/models.json, then run install project again.';
    let data;
    try {
      const raw = fs.readFileSync(file, 'utf8');
      data = JSON.parse(raw.charCodeAt(0) === 0xfeff ? raw.slice(1) : raw);
    } catch (e) {
      throw new Error(`Install refused: models.json cannot be read or does not parse (${e.message}). ${shape}`);
    }
    const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
    if (!isObj(data) || !isObj(data.steps)) throw new Error(`Install refused: models.json needs a steps object. ${shape}`);
    const faults = [];
    for (const [name, row] of Object.entries(data.steps)) {
      if (!isObj(row) || typeof row.model !== 'string' || !row.model.trim()) throw new Error(`Install refused: models.json step ${name} needs a model string. ${shape}`);
      if (!Object.hasOwn(floors, name)) continue;
      const f = floors[name];
      if (f.neverDrop && row.model !== f.model) faults.push(`step ${name} is never-drop (${f.model}): an override to ${row.model} is refused`);
      if (f.floor !== undefined && !meets(row.model, f.floor)) faults.push(`step ${name}: model ${row.model} is below its floor ${f.floor}`);
    }
    if (faults.length) throw new Error(`Install refused: ${faults.join('; ')}. Nothing was written: fix .kit/models.json, then run install project again.`);
  }
  if (ctx.dryRun) return;
  fs.mkdirSync(path.join(ctx.projectDir, '.claude'), { recursive: true });
  fs.writeFileSync(path.join(ctx.projectDir, '.claude', 'model-floors.json'), JSON.stringify({ steps: floors }, null, 1) + '\n');
}

/**
 * Copy the kit into ~/.claude (target 'user') or a project (target 'project').
 *
 * A file that is missing is created. A file the owner left as the last install wrote it is
 * updated to the kit's version. A file the owner changed is skipped and reported - unless force
 * is set, which replaces it and keeps the old copy in a dated backup folder.
 *
 * Args:
 *     ctx: { kit, home, target, projectDir, dryRun, force }
 *
 * Returns:
 *     { created, updated, replaced, retired, skipped: [{ file, reason }], merged, threeWayMerged, hostOwned, backupDir, version }
 */
// #200: install project on the kit folder itself (self-host) rewrites files the kit pin hashes (AGENTS.md, .githooks,
// core.hooksPath in .git/config), so the pin install user wrote, and the guard record's copy, are stale the moment
// install ends. The pin is refreshed only when it matched at the start AND the per-path changes since the start are all
// files install itself wrote; any other change, a link, or a pin that did not match leaves it alone (fail closed).
// These mirror the launcher's own fingerprint walk (user/kit-tools/kit-launch.cjs KIT_SKIP, GIT_KEEP, GIT_EXCLUDE,
// GIT_CONFIG); kitManifest's digest is checked against launch.kitFingerprint every time, so a drift in either is caught.
const PIN_KIT_SKIP = new Set(['reports', 'node_modules', 'tests', 'scrub.local.json', '.kit', '.t3', '.claude']);
const PIN_GIT_KEEP = new Set(['config', 'config.worktree', 'commondir', 'info', 'hooks']);
const PIN_GIT_EXCLUDE = new Set(['.git/info/exclude', '@gitdir/info/exclude', '@common/info/exclude']);
const PIN_GIT_CONFIG = new Set(['.git/config', '.git/config.worktree', '@gitdir/config', '@gitdir/config.worktree', '@common/config', '@common/config.worktree']);
// What install project may change in the git folder or beside the kit's own files without being a file it listed.
const PIN_OWN_WRITES = new Set(['.git/config', '.git/config.worktree', '.git/info/attributes', '@gitdir/config', '@gitdir/config.worktree', '@gitdir/info/attributes', '@common/config', '@common/config.worktree', '@common/info/attributes', '.gitattributes', 'CLAUDE.local.md']);

/**
 * The per-path manifest behind launch.kitFingerprint: every file the fingerprint hashes, by path.
 *
 * Args:
 *     kitDir: the kit folder
 *
 * Returns:
 *     { rows: Map of path to hash (or a folder line), digest } where digest equals launch.kitFingerprint(kitDir); null when a link is in the way
 */
export function kitManifest(kitDir) {
  const rows = new Map();
  const gitTop = (rel) => ['.git/', '@gitdir/', '@common/'].includes(rel);
  const walkTree = (abs, rel) => {
    for (const e of fs.readdirSync(abs, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))) {
      if (!rel && PIN_KIT_SKIP.has(e.name)) continue;
      if (gitTop(rel) && !PIN_GIT_KEEP.has(e.name)) continue;
      const r = rel + e.name;
      if (e.isSymbolicLink()) throw new Error('link');
      if (PIN_GIT_EXCLUDE.has(r)) continue;
      if (e.isDirectory()) walkTree(path.join(abs, e.name), r + '/');
      else if (e.isFile()) {
        const raw = fs.readFileSync(path.join(abs, e.name));
        rows.set(r, sha(PIN_GIT_CONFIG.has(r) ? launch.canonicalGitConfig(raw) : raw));
      }
    }
  };
  try {
    const top = path.resolve(kitDir);
    walkTree(top, '');
    const dotGit = path.join(top, '.git');
    if (fs.existsSync(dotGit) && fs.lstatSync(dotGit).isFile()) {
      const m = /^gitdir:\s*(.+?)\s*$/m.exec(fs.readFileSync(dotGit, 'utf8'));
      if (!m) throw new Error('a .git file that names no git folder');
      const own = path.resolve(top, m[1]);
      if (fs.lstatSync(own).isSymbolicLink()) throw new Error('link');
      rows.set('@gitdir', toPosix(own));
      walkTree(own, '@gitdir/');
      let common = null;
      try { common = path.resolve(own, fs.readFileSync(path.join(own, 'commondir'), 'utf8').trim()); } catch { /* none */ }
      if (common) {
        if (fs.lstatSync(common).isSymbolicLink()) throw new Error('link');
        rows.set('@common', toPosix(common));
        walkTree(common, '@common/');
      }
    }
  } catch { return null; }
  const h = crypto.createHash('sha256');
  for (const [k, v] of rows) h.update(`${k}\0${v}\n`);
  return { rows, digest: h.digest('hex') };
}

/**
 * Self-host start: whether install user's pin of the kit folder still matches it, and the manifest to compare the end with.
 *
 * Returns:
 *     { start (manifest or null), pin: { ok, why, stampFile, stampSha } }
 */
export function selfHostPinStart(ctx) {
  const stampFile = path.join(ctx.home, STAMP_USER);
  const start = kitManifest(ctx.kit);
  const no = (why) => ({ start, pin: { ok: false, why, stampFile, stampSha: null } });
  let st;
  try { st = fs.lstatSync(stampFile); } catch { return no('no install user record is there yet'); }
  if (st.isSymbolicLink() || !st.isFile()) return no('kit-install.json is a link or not a plain file');
  let raw, stamp;
  try { raw = fs.readFileSync(stampFile); stamp = JSON.parse(raw.toString('utf8')); } catch { return no('kit-install.json cannot be read'); }
  if (!stamp || typeof stamp.kitFingerprint !== 'string' || typeof stamp.kitDir !== 'string') return no('kit-install.json holds no kit folder pin');
  if (!sameCanonicalPath(stamp.kitDir, ctx.kit)) return no('kit-install.json pins another kit folder');
  if (!start) return no('the kit folder holds a link, so it cannot be pinned');
  if (start.digest !== launch.kitFingerprint(ctx.kit)) return no('the kit folder cannot be fingerprinted the way the launcher does');
  if (start.digest !== stamp.kitFingerprint) return no('the kit folder changed since install user pinned it');
  return { start, pin: { ok: true, why: '', stampFile, stampSha: sha(raw) } };
}

// A temp file renamed into place: a reader sees the old file or the new one, never half of one.
function writeJsonAtomic(file, doc) {
  const tmp = `${file}.${process.pid}.tmp`;
  try {
    fs.writeFileSync(tmp, JSON.stringify(doc, null, 2) + '\n', { flag: 'wx' });
    fs.renameSync(tmp, file);
  } finally {
    fs.rmSync(tmp, { force: true });
  }
}

/**
 * Self-host end: refresh the guard record's fingerprint and, only if the pin matched at the start, kit-install.json's.
 * Fails closed: a change outside the files install wrote, a link, or a stamp that changed under us leaves both alone and says why.
 *
 * Args:
 *     ctx: the install context
 *     started: selfHostPinStart's result
 *     written: the kit-relative paths install wrote (annotations after a space are ignored)
 *     skipped: the install's skipped list, which gets a line when a pin is left as it was
 *
 * Returns:
 *     { recordRefreshed, pinRefreshed }
 */
export function selfHostRepin(ctx, started, written, skipped) {
  const out = { recordRefreshed: false, pinRefreshed: false };
  const fixLine = 'run: node scripts/kit.mjs install user';
  const hold = (why) => { skipped.push({ file: 'kit-install.json', reason: `${why}, so the kit pin was left as it is; ${fixLine}` }); return out; };
  const end = kitManifest(ctx.kit);
  const fp = launch.kitFingerprint(ctx.kit);
  if (!started.start || !end || end.digest !== fp) return hold('the kit folder could not be fingerprinted after install');
  const own = new Set([...written.map((k) => String(k).split(' (')[0]), ...PIN_OWN_WRITES]);
  const stray = [...new Set([...started.start.rows.keys(), ...end.rows.keys()])].filter((p) => started.start.rows.get(p) !== end.rows.get(p) && !own.has(p));
  if (stray.length) return hold(`the kit folder changed during install outside the files install wrote (${stray.slice(0, 3).join(', ')}${stray.length > 3 ? ', ...' : ''})`);
  const recFile = path.join(guardDir(ctx.home, ctx.projectDir), 'record.json');
  try {
    const rst = fs.lstatSync(recFile);
    if (!rst.isSymbolicLink() && rst.isFile()) {
      writeJsonAtomic(recFile, { ...JSON.parse(fs.readFileSync(recFile, 'utf8')), kitFingerprint: fp });
      out.recordRefreshed = true;
    }
  } catch { /* no record: no guard file was recorded */ }
  if (!started.pin.ok) return hold(started.pin.why);
  try {
    const st = fs.lstatSync(started.pin.stampFile);
    const raw = fs.readFileSync(started.pin.stampFile);
    if (st.isSymbolicLink() || !st.isFile() || sha(raw) !== started.pin.stampSha) return hold('kit-install.json changed while install ran');
    writeJsonAtomic(started.pin.stampFile, { ...JSON.parse(raw.toString('utf8')), kitFingerprint: fp });
    out.pinRefreshed = true;
  } catch { return hold('kit-install.json could not be rewritten'); }
  return out;
}

/**
 * #192: tombstones retire memory cards and live outside the project tree (<git common dir>/kit-memory), with an anchor
 * beside the guard record that stops them being cut short. Install never writes them. It stops (UPGRADE_REPAIR_REQUIRED)
 * before writing anything when tombstones exist and their anchor is gone, or a tombstone write was left unfinished: a
 * reinstall then would carry on over state only the owner's repair can vouch for.
 *
 * Returns:
 *     Array of the tombstone files kept as they are (names under kit-memory/), empty when there are none
 */
export function tombstoneUpgradeCheck({ home, projectDir }) {
  const r = spawnSync('git', ['-C', projectDir, ...NO_PROGRAMS, 'rev-parse', '--git-common-dir'], { encoding: 'utf8', cwd: SAFE_CWD });
  if (r.status !== 0 || !String(r.stdout).trim()) return [];
  const common = path.resolve(projectDir, String(r.stdout).trim());
  const memDir = path.join(common, 'kit-memory');
  const present = [];
  for (const name of ['tombstones.jsonl', 'tombstones.epoch.json']) {
    let st = null;
    try { st = fs.lstatSync(path.join(memDir, name)); } catch { /* none */ }
    if (!st) continue;
    if (st.isSymbolicLink() || !st.isFile()) throw Object.assign(new Error(`UPGRADE_REPAIR_REQUIRED: kit-memory/${name} is a link or not a plain file, so nothing was installed. Restore it, then run node scripts/kit.mjs install project again.`), { code: 'UPGRADE_REPAIR_REQUIRED' });
    present.push(`kit-memory/${name}`);
  }
  const guard = guardDir(home, projectDir);
  const hasIntent = fs.existsSync(path.join(guard, 'commit-intent.json'));
  const hasAnchor = fs.existsSync(path.join(guard, 'tombstones.anchor.json'));
  if (hasIntent || (present.length && !hasAnchor)) {
    throw Object.assign(new Error(`UPGRADE_REPAIR_REQUIRED: ${hasIntent ? 'a tombstone write did not finish' : 'the tombstones have no anchor'}, so nothing was installed. The owner runs node memory-tombstone.mjs --repair-anchors in their own terminal, then install project again.`), { code: 'UPGRADE_REPAIR_REQUIRED' });
  }
  return present;
}

export function install(ctx) {
  const { entries, stampPath } = plan(ctx);
  // A release install copies only bytes that match the release tag (B20), and refuses when the release check found no
  // tree to match against (the 1.26.0 security review, S4): reading the folder then would trust whatever is there. A
  // fixture or --unreleased install has no release and reads the folder.
  const releaseRun = Boolean(ctx.release && ctx.release.release);
  if (releaseRun && !ctx.release.tree) throw new Error('Install refused: the release check found no tree for the release tag, so no kit file can be checked against it. Check out the release tag again, then rerun install.');
  const checked = releaseRun ? releaseBytes(ctx.kit, ctx.release.tree, [...entries, ...kitInputs(ctx.kit)]) : null;
  const kitInfo = loadKit(ctx.kit, checked, ctx.home);
  guardProfile(ctx, kitInfo);
  // #192: stops before any write when tombstones have lost their anchor; the files themselves are never written here.
  const keptTombstones = ctx.target === 'project' && ctx.home ? tombstoneUpgradeCheck({ home: ctx.home, projectDir: ctx.projectDir }) : [];
  // #200: the kit folder installing itself; the pin is read now, before install changes the files it hashes.
  const selfHost = ctx.target === 'project' && Boolean(ctx.home) && !ctx.dryRun && sameCanonicalPath(ctx.projectDir, ctx.kit);
  const pinStart = selfHost ? selfHostPinStart(ctx) : null;
  modelOverrideGate(ctx, kitInfo);
  const stamp = readStamp(stampPath);
  const files = { ...stamp.files };
  // Which guard files are a host's own (the review of 670b3a2): read from the record outside the project, never from
  // the project's stamp, which a script can edit. A file the record holds as the kit's is always put back; one it does
  // not hold is the host's only when git tracks it.
  const prevRecord = ctx.target === 'project' && ctx.home ? readRecord(ctx.home, ctx.projectDir) : null;
  const gitTracks = (f) => spawnSync('git', ['-C', ctx.projectDir, ...NO_PROGRAMS, 'ls-files', '--error-unmatch', f], { encoding: 'utf8', cwd: SAFE_CWD }).status === 0;
  const isHost = (key) => ((prevRecord && prevRecord.host) || []).includes(key) || (prevRecord ? !(prevRecord.files && prevRecord.files[key]) && gitTracks(key) : !stamp.files[key] && gitTracks(key));
  const created = [], updated = [], replaced = [], skipped = [], merged = [], threeWayMerged = [];
  const backupDir = path.join(path.dirname(stampPath), 'kit-backups', new Date().toISOString().replace(/[:.]/g, '-'));
  // A file the owner and the kit both changed is merged line by line (the 1.33.0 workbench verify, "Three-way merge"),
  // only where install may write it: never a guard file (a host's own hook stays the host's), a link, a dry run's
  // file, or from a kit folder that is no release (its text no tag holds would be the next merge's base). The owner's
  // copy goes to the dated backup folder first. Returns { merged } or { why } it was not.
  const releaseKit = Boolean(ctx.release && ctx.release.release);
  const again = `install ${ctx.target === 'user' ? 'user' : 'project'} again`;
  // A name with a space is quoted, so the printed command runs as given (K120).
  const handMerge = (key, why) => `changed here and in the kit, and ${why}, so nothing was written: merge the kit's copy into yours by hand, keeping your own lines, then run ${again} with --merged ${/\s/.test(key) ? `"${key}"` : key}`;
  const mergeInto = (key, dest, src, renderOld, base, want) => {
    if (isGuarded(key) || (ctx.target === 'user' && isUserTool(key))) return { why: 'it is a guard file, which install never merges' };
    if (fs.lstatSync(dest).isSymbolicLink()) return { why: 'it is a link, which install never writes through' };
    if (!releaseKit) return { why: 'this kit folder is no release, so no tag holds its text for the next merge' };
    const m = threeWay({ ctx, src, renderOld, curBuf: fs.readFileSync(dest), base, want });
    if (m.text === undefined) return m;
    if (!ctx.dryRun) {
      const keep = path.join(backupDir, key);
      fs.mkdirSync(path.dirname(keep), { recursive: true });
      fs.copyFileSync(dest, keep);
      fs.writeFileSync(dest, m.text);
    }
    threeWayMerged.push(key);
    return { merged: true };
  };
  const hostOwned = new Set(stamp.hostOwned || []);
  let limitsOffered = Array.isArray(stamp.limitsOffered) ? stamp.limitsOffered : [];
  const owed = {};
  let kept = false;
  for (const entry of entries) {
    const want = renderEntry(kitInfo, entry, ctx.projectDir, ctx.home, checked);
    const wantHash = sha(want);
    const write = () => {
      if (ctx.dryRun) return;
      fs.mkdirSync(path.dirname(entry.dest), { recursive: true });
      fs.writeFileSync(entry.dest, want);
      // Git skips a hook without the execute bit on macOS and Linux (Windows ignores the bit).
      if (/(^|[\\/])\.githooks[\\/]/.test(entry.dest)) fs.chmodSync(entry.dest, 0o755);
    };
    if (!fs.existsSync(entry.dest)) {
      write(); created.push(entry.key); files[entry.key] = wantHash;
      continue;
    }
    if (ctx.target === 'project' && DATA_FILES.includes(entry.key)) {
      files[entry.key] = stamp.files[entry.key] || wantHash;
      if (entry.key === '.claude/bounds.json') {
        const r = addMissingLimits(entry.dest, want, ctx.dryRun, path.join(backupDir, entry.key), Array.isArray(stamp.limitsOffered) ? stamp.limitsOffered : []);
        limitsOffered = r.offered;
        if (r.changed) { updated.push(entry.key); kept = true; }
      }
      continue;
    }
    const cur = sha(compared(entry.key, fs.readFileSync(entry.dest, 'utf8')));
    const base = stamp.files[entry.key];
    if (cur === wantHash) {
      files[entry.key] = wantHash;
    } else if (base && cur === base) {
      // A memory file can match its base with the memory service's metadata in it: that file as it was is kept first.
      if (!ctx.dryRun && entry.key.startsWith('memory/') && sha(fs.readFileSync(entry.dest, 'utf8')) !== base) {
        const keep = path.join(backupDir, entry.key);
        fs.mkdirSync(path.dirname(keep), { recursive: true });
        fs.copyFileSync(entry.dest, keep);
        kept = true;
      }
      write(); updated.push(entry.key); files[entry.key] = wantHash;
    } else if (ctx.force || (ctx.target === 'project' && isGuarded(entry.key) && !isHost(entry.key)) || (ctx.target === 'user' && isUserTool(entry.key))) {
      // A guard file the kit wrote and something else changed is put back (V3). One the kit never wrote (a host's own
      // tracked hook) is the host's: it is skipped below and recorded as it is (the 1.25.1 sweep).
      if (!ctx.dryRun) {
        const keep = path.join(backupDir, entry.key);
        fs.mkdirSync(path.dirname(keep), { recursive: true });
        fs.copyFileSync(entry.dest, keep);
        // A link is replaced, never written through (the 1.42.0 sweep): the kit's text would land in the file it names.
        if (fs.lstatSync(entry.dest).isSymbolicLink()) fs.rmSync(entry.dest);
      }
      write(); replaced.push(entry.key); files[entry.key] = wantHash;
    } else if ((ctx.merged || []).includes(entry.key) && (stamp.owed || {})[entry.key] === cur) {
      // T5 (1.36.0): --merged was taken on trust; a file left as it was when install named the merge holds none of the
      // kit's changes, and recording it would lose them for good. The same command a second time is the owner keeping
      // the file as it is, so the refusal is never a dead end (1.36.0 sweep).
      skipped.push({ file: entry.key, reason: 'recorded as merged, but the file is unchanged since install named the merge: merge the kit\'s copy into it first, or run the same command again to keep it as it is' });
      owed[entry.key] = `kept ${cur}`;
    } else if ((ctx.merged || []).includes(entry.key)) {
      // The owner merged the kit's changes into this file by hand: its text now stands on the current kit copy.
      merged.push(entry.key); files[entry.key] = wantHash;
    } else {
      const both = base && wantHash !== base;
      const m = both ? mergeInto(entry.key, entry.dest, entry.src, (t) => renderEntry(kitInfo, entry, ctx.projectDir, ctx.home, new Map([[entry.src, t]])), base, want) : null;
      if (m && m.merged) { files[entry.key] = wantHash; continue; }
      const reason = !base ? 'already exists and differs from the kit'
        : wantHash === base ? 'changed here - run fold-back'
        : handMerge(entry.key, m.why);
      skipped.push({ file: entry.key, reason });
      // The file as it stood when a merge was owed, so a later --merged on it unchanged is refused.
      if (both) owed[entry.key] = cur;
    }
  }
  // A team, client or open-source repo owns its CLAUDE.md. The kit then sits on top as an overlay: its CLAUDE.md goes
  // to a personal CLAUDE.local.md (Claude Code loads it by itself; keepKitLocal keeps it out of git), and the host
  // file is recorded as host-owned so no later check flags it. A tracked CLAUDE.md is taken as host-owned; an
  // untracked one of the owner's own is skipped unless install runs with --overlay.
  const claudeEntry = ctx.target === 'project' && skipped.find((s) => s.file === 'CLAUDE.md' && !stamp.files['CLAUDE.md']);
  const tracked = (f) => spawnSync('git', ['-C', ctx.projectDir, ...NO_PROGRAMS, 'ls-files', '--error-unmatch', f], { encoding: 'utf8', cwd: SAFE_CWD }).status === 0;
  if (claudeEntry && (hostOwned.has('CLAUDE.md') || ctx.overlay || tracked('CLAUDE.md'))) {
    skipped.splice(skipped.indexOf(claudeEntry), 1);
    hostOwned.add('CLAUDE.md');
    // The overlay imports AGENTS.md; a host-owned one would load the host's text in place of the kit's core rules.
    const agents = skipped.find((s) => s.file === 'AGENTS.md' && !stamp.files['AGENTS.md']);
    if (agents) agents.reason += "; CLAUDE.local.md imports it, so the kit's core rules are not loaded here - give them a home by hand";
    const local = path.join(ctx.projectDir, 'CLAUDE.local.md');
    const kitClaude = renderEntry(kitInfo, entries.find((e) => e.key === 'CLAUDE.md'), ctx.projectDir, ctx.home, checked);
    const text = [
      '<!-- The methodology kit\'s overlay (install --overlay); kept out of git. -->',
      '> **Kit overlay.** The CLAUDE.md here is owned by the host repo, and it wins any conflict with the kit rules',
      '> below. These rules load only on this machine: never copy them into the host\'s files. Name each sweep tier at',
      '> plan approval with the host project\'s budget in view (rule:pre-pr-deep-sweep); a lighter tier than the rule gives is',
      '> the owner\'s call.',
      '',
      kitClaude,
    ].join('\n');
    const had = fs.existsSync(local) ? sha(fs.readFileSync(local, 'utf8')) : null;
    if (!had || (had === stamp.files['CLAUDE.local.md'] && had !== sha(text))) {
      if (!ctx.dryRun) fs.writeFileSync(local, text);
      (had ? updated : created).push('CLAUDE.local.md');
      files['CLAUDE.local.md'] = sha(text);
    } else if (had === sha(text)) {
      files['CLAUDE.local.md'] = had;
    } else if ((ctx.merged || []).includes('CLAUDE.local.md') && (stamp.owed || {})['CLAUDE.local.md'] === had) {
      // T5's owed check, for the overlay too (the 1.42.0 sweep): the file as it was when install named the merge.
      skipped.push({ file: 'CLAUDE.local.md', reason: 'recorded as merged, but the file is unchanged since install named the merge: merge the kit\'s copy into it first, or run the same command again to keep it as it is' });
      owed['CLAUDE.local.md'] = `kept ${had}`;
    } else if (had !== stamp.files['CLAUDE.local.md'] && (sha(text) === stamp.files['CLAUDE.local.md'] || (ctx.merged || []).includes('CLAUDE.local.md'))) {
      // K120 (1.42.0): the owner's edits with nothing new from the kit (or recorded as merged by hand) are left as they
      // are; merging them again on every install made a backup each time.
      files['CLAUDE.local.md'] = sha(text);
    } else if (had !== stamp.files['CLAUDE.local.md']) {
      const claudeSrc = entries.find((e) => e.key === 'CLAUDE.md');
      const head = text.slice(0, text.length - kitClaude.length);
      const m = stamp.files['CLAUDE.local.md'] ? mergeInto('CLAUDE.local.md', local, claudeSrc.src, (t) => head + renderEntry(kitInfo, claudeSrc, ctx.projectDir, ctx.home, new Map([[claudeSrc.src, t]])), stamp.files['CLAUDE.local.md'], text) : { why: 'install has no record of the copy it wrote' };
      if (m.merged) files['CLAUDE.local.md'] = sha(text);
      else { skipped.push({ file: 'CLAUDE.local.md', reason: handMerge('CLAUDE.local.md', m.why) }); owed['CLAUDE.local.md'] = had; }
    }
  } else if (claudeEntry) {
    claudeEntry.reason += '; if another repo or team owns this file, run install with --overlay';
  }
  // Retired files: only ones this kit installed (they are in the stamp) and the owner left as installed are
  // removed, after a backup. A changed copy holds the owner's work, so it stays and is reported.
  const retired = [];
  const { memoryDir } = plan(ctx);
  // The config lists retired files, or maps each to the file or files that replace or need it; a retired file waits
  // until those are in place, or the project would lose the rules both hold.
  const retiredList = (kitInfo.config.retired || {})[ctx.target] || [];
  const replacedBy = Array.isArray(retiredList) ? {} : { ...retiredList };
  const retiredKeys = Array.isArray(retiredList) ? [...retiredList] : Object.keys(retiredList);
  // A retired user skill leaves the project's .agents/skills mirror too (role-rules skills are never mirrored).
  if (ctx.target === 'project') {
    const userList = (kitInfo.config.retired || {}).user || [];
    const mirrorOf = (k) => (/^skills\/(?![^/]+-rules\/)/.test(k) ? `.agents/${k}` : null);
    for (const key of Array.isArray(userList) ? userList : Object.keys(userList)) {
      const mirror = mirrorOf(key);
      if (!mirror) continue;
      retiredKeys.push(mirror);
      if (!Array.isArray(userList)) replacedBy[mirror] = [].concat(userList[key] || []).map(mirrorOf).filter(Boolean);
    }
  }
  // Files only an unreleased build installed go the same way, so a reinstall from a release leaves only the release.
  const planned = new Set(entries.map((e) => e.key));
  const branchOnly = stamp.release !== false ? [] : Object.keys(stamp.files)
    .filter((k) => !planned.has(k) && !retiredKeys.includes(k) && k !== 'CLAUDE.local.md');
  const leftover = [];
  for (const key of [...retiredKeys, ...branchOnly]) {
    const base = stamp.files[key];
    const heir = [].concat(replacedBy[key] || []).find((h) => skipped.some((s) => s.file === h));
    const root = key.startsWith('memory/') && memoryDir ? memoryDir : ctx.target === 'user' ? ctx.home : ctx.projectDir;
    const dest = path.join(root, key.startsWith('memory/') && memoryDir ? key.slice(7) : key);
    // M13 (g) (build 11): a key that climbs out of its folder (a hand-edited stamp) names a file install never wrote.
    const rel = path.relative(root, dest);
    if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) { delete files[key]; continue; }
    // The build 11 sweep: a key inside by its text can run through a link (a junction needs no admin) to a file
    // outside, so the folder it sits in is read as the file system resolves it.
    let realParent = null;
    let realRoot = null;
    try { realParent = fs.realpathSync.native(path.dirname(dest)); realRoot = fs.realpathSync.native(root); } catch { /* not there: nothing to remove */ }
    if (realParent && realRoot) {
      const inner = path.relative(realRoot, realParent);
      if (inner.startsWith('..') || path.isAbsolute(inner)) { delete files[key]; continue; }
    }
    // M13 (f) (build 11): on a case-folding file system a key the kit renamed by case alone is the shipped file itself.
    // Any platform: Linux mounts case-folding disks too (WSL on /mnt/c, exFAT, casefold ext4; the build 11 sweep), and
    // on a case-sensitive one the old name is only a file left behind.
    if ([...planned].some((k) => k !== key && k.toLowerCase() === key.toLowerCase())) { delete files[key]; continue; }
    if (heir && base && fs.existsSync(dest)) {
      skipped.push({ file: key, reason: `retired by the kit, but kept while ${heir} is skipped: merge ${heir}, then remove this file by hand` });
      continue;
    }
    if (!base || !fs.existsSync(dest)) { if (!fs.existsSync(dest)) delete files[key]; continue; }
    // M13 (c) (build 11): a memory file the owner's own MEMORY.md (skipped, so not rewritten) still links stays until
    // the link goes; removed, it leaves the index pointing at nothing.
    if (key.startsWith('memory/') && memoryDir && skipped.some((s) => s.file === 'memory/MEMORY.md')) {
      let index = '';
      try { index = fs.readFileSync(path.join(memoryDir, 'MEMORY.md'), 'utf8'); } catch { /* none */ }
      // Any Markdown link form: (name), (./name), (<name>), (name "title"), or a reference line "[x]: name".
      const name = key.slice(7).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      if (new RegExp(`(\\(\\s*<?|\\]:\\s*<?)(\\./)?${name}>?(\\s|\\)|$)`, 'm').test(index)) {
        skipped.push({ file: key, reason: `${branchOnly.includes(key) ? 'only an unreleased build installed it' : 'retired by the kit'}, and your MEMORY.md still links it (install leaves your changed copy as it is): remove the link, then remove this file by hand` });
        continue;
      }
    }
    if (sha(fs.readFileSync(dest, 'utf8')) !== base) {
      if (branchOnly.includes(key)) {
        skipped.push({ file: key, reason: 'only an unreleased build installed it, and it changed here - keep what you need, then remove it by hand' });
        leftover.push(key);
      } else skipped.push({ file: key, reason: 'retired by the kit, but changed here - run fold-back, then remove it by hand' });
      continue;
    }
    if (!ctx.dryRun) {
      const keep = path.join(backupDir, key);
      fs.mkdirSync(path.dirname(keep), { recursive: true });
      fs.copyFileSync(dest, keep);
      fs.rmSync(dest);
    }
    retired.push(key);
    delete files[key];
  }
  if (!ctx.dryRun) {
    fs.mkdirSync(path.dirname(stampPath), { recursive: true });
    const out = { version: kitInfo.version, commit: kitInfo.commit, kitDir: toPosix(path.resolve(ctx.kit)), kitFingerprint: launch.kitFingerprint(ctx.kit), installedAt: new Date().toISOString(), files };
    if (hostOwned.size) out.hostOwned = [...hostOwned].sort();
    if (Object.keys(owed).length) out.owed = owed;
    if (limitsOffered.length) out.limitsOffered = limitsOffered;
    // The node the launcher entry names (V3): kept here so status and the launcher can check the entry is the one written.
    const stableNode = launch.stableNodePath(ctx.nodePath || process.execPath);
    if (ctx.target === 'user') out.node = toPosix(stableNode);
    // SPOF-08: the folder of the git that answered, for the pinned PATH of guard children.
    const git = ctx.target === 'user' ? verifiedProgram('git') : null;
    if (git) out.gitDir = toPosix(path.dirname(git.file));
    // Intake #10: the kit folder and the hashes of its scripts, read by the hooks that run a kit script by path.
    if (ctx.target === 'user') { out.kitRoot = toPosix(path.resolve(ctx.kit)); out.kitScripts = kitScriptHashes(ctx.kit); }
    // Kept through a run that cannot wire settings.json, so a later upgrade still knows the switch was the kit's.
    if (ctx.target === 'user' && stamp.disableSkillShellByKit) out.disableSkillShellByKit = true;
    // Set by the CLI's release check; a stamp without it predates the check and reads as unknown, not unreleased.
    if (ctx.release) {
      // A kept branch-only file means the folder still holds more than the release.
      out.release = ctx.release.release && !leftover.length;
      out.describe = ctx.release.describe;
      if ((ctx.release.dirty || []).length) out.dirty = ctx.release.dirty;
      if (leftover.length) out.leftover = leftover;
    }
    fs.writeFileSync(stampPath, JSON.stringify(out, null, 2) + '\n');
    if (ctx.target === 'user') writeKitSource(ctx.home, ctx.kit);
    if (ctx.target === 'user') {
      const { gate, shellOffByKit } = wireGate(ctx.home, ctx.dryRun, kitInfo.config.steps?.lead, { setModel: ctx.setModel === true, claudeVersion: (ctx.claudeVersion || installedClaudeVersion)(), shellOffByKit: stamp.disableSkillShellByKit === true, nodePath: stableNode });
      if (gate !== 'added' && gate !== 'present') skipped.push({ file: 'settings.json', reason: gate });
      if (shellOffByKit !== Boolean(out.disableSkillShellByKit)) {
        if (shellOffByKit) out.disableSkillShellByKit = true; else delete out.disableSkillShellByKit;
        fs.writeFileSync(stampPath, JSON.stringify(out, null, 2) + '\n');
      }
      // Weekly #12: a session limit the owner's settings turn off is named, never changed here.
      for (const why of sessionLimitFaults(ctx.home)) skipped.push({ file: 'settings.json', reason: why });
      // Every recorded project gets this release's shims now, not at its next install project (the 1.26.0 sweep, C9).
      let names = [];
      try { names = fs.readdirSync(path.join(ctx.home, 'kit-guard')); } catch { /* no project recorded */ }
      for (const n of names) {
        const recFile = path.join(ctx.home, 'kit-guard', n, 'record.json');
        let rec = null;
        try { rec = JSON.parse(fs.readFileSync(recFile, 'utf8')); } catch { continue; }
        // K81 (build 11): a record whose folder cannot be found is named, never removed here. A folder on an unplugged
        // drive, a share offline or a folder renamed for a while is still a project: removing its record took its git
        // hook shims and the owner's accepted files with it (the build 11 sweep). The owner forgets a deleted one.
        if (rec && typeof rec.projectDir === 'string' && path.isAbsolute(rec.projectDir) && !fs.existsSync(rec.projectDir)) {
          skipped.push({ file: `kit-guard/${n}`, reason: `its project ${toPosix(rec.projectDir)} is not there; if you deleted it, run node "${toPosix(ctx.kit)}/scripts/kit.mjs" forget "${toPosix(rec.projectDir)}"` });
          continue;
        }
        if (!rec || typeof rec.projectDir !== 'string' || !fs.existsSync(rec.projectDir) || !rec.shims) continue;
        // The shims run a hook from the launcher's checked copy, and only a first-push-check that reads its project
        // from KIT_HOOK_PROJECT can run there (the 1.27.0 sweep): a project still on an older kit keeps its shims,
        // and is named, until install project brings its hooks up to this release. Only the file the record accepted
        // counts as the older kit (the security review of this fix): an edited one gets the new shims, and the
        // launcher holds it anyway.
        let fpc = null;
        try { fpc = fs.readFileSync(path.join(rec.projectDir, '.claude', 'first-push-check.mjs')); } catch { /* none */ }
        const recorded = fpc && (rec.files || {})['.claude/first-push-check.mjs'] === crypto.createHash('sha256').update(fpc).digest('hex');
        if (recorded && !fpc.toString('utf8').includes('process.env.KIT_HOOK_PROJECT')) {
          skipped.push({ file: `kit-guard/${n}`, reason: `${toPosix(path.resolve(rec.projectDir))} runs an older kit, so its git hook shims stay as they are; run install project there to bring them up to this release` });
          continue;
        }
        rec.shims = writeShims(ctx.home, path.join(ctx.home, 'kit-guard', n, 'hooks'), toPosix(path.resolve(rec.projectDir)), stableNode);
        fs.writeFileSync(recFile, JSON.stringify(rec, null, 2) + '\n');
      }
    }
    if (ctx.target === 'project') {
      const keys = entries.map((e) => e.key);
      const guards = keys.some(isGuarded);
      // A settings.json the owner changed keeps the PreToolUse entry that ran .claude/guard.cjs straight from the
      // project, which V3 takes away: it comes out here, with a backup, and the owner's other changes stay.
      for (const f of dropProjectGuardEntry(ctx.projectDir, backupDir)) replaced.push(`${f} (the old guard entries, which ran each guard twice)`);
      // The project's guards run only through the launcher in the Claude config folder (V3). Without it the shims could
      // not run, so the hooks stay on the project's own .githooks until install user has run.
      const launcher = fs.existsSync(path.join(ctx.home, 'kit-tools', 'kit-launch.cjs'));
      if (ctx.home && provisionRedRunKey(ctx.home, ctx.projectDir) === 'inside') {
        skipped.push({ file: 'red-run.key', reason: `the Claude folder ${toPosix(ctx.home)} sits inside this project, so no proof key was made: keep the Claude folder outside the project, then install project again` });
      }
      const shims = guards ? writeGuardRecord(ctx, kitInfo, files, keys, prevRecord, isHost, skipped) : null;
      const hooksPath = keepKitLocal(ctx.projectDir, [...Object.keys(files).filter((k) => !k.startsWith('memory/')), '.claude/model-floors.json'], [...hostOwned], launcher ? shims : null);
      if (shims && hooksPath === shims) {
        const recFile = path.join(guardDir(ctx.home, ctx.projectDir), 'record.json');
        fs.writeFileSync(recFile, JSON.stringify({ ...JSON.parse(fs.readFileSync(recFile, 'utf8')), hooksPath: shims }, null, 2) + '\n');
      }
      // #200: after keepKitLocal has written .git/config, the last file install touches in the kit folder.
      if (pinStart) selfHostRepin(ctx, pinStart, [...created, ...updated, ...replaced, ...retired, ...merged, ...threeWayMerged], skipped);
      let user = null;
      try { user = JSON.parse(fs.readFileSync(path.join(ctx.home, 'settings.json'), 'utf8')); } catch { /* none */ }
      if (guards && (!launcher || !launch.launcherWired(user, path.join(ctx.home, 'kit-tools', 'kit-launch.cjs'), homeNode(ctx.home)))) {
        skipped.push({ file: 'guard launcher', reason: `not wired in ${toPosix(path.join(ctx.home, 'settings.json'))}, so no guard runs here: run kit.mjs install user, then install project again` });
      }
    }
  }
  return { created, updated, replaced, retired, skipped, merged, threeWayMerged, hostOwned: [...hostOwned].sort(), backupDir: kept || replaced.length || retired.length || threeWayMerged.length ? backupDir : null, version: kitInfo.version, ownerProfile: kitInfo.profile, ...(keptTombstones.length ? { kept: keptTombstones } : {}) };
}

const LF_BEGIN = '# kit:lf:begin - keeps the kit guard files LF when git rewrites line ends (autocrlf); install rewrites this block';
const LF_END = '# kit:lf:end';
/**
 * EVT-0265: a checkout with core.autocrlf turns the guard files to CRLF, which the guard hash then reads as a change.
 * The kit's folders are marked LF in the repo's own info/attributes (kit stays local), or in the project's
 * .gitattributes when the owner tracks the kit. A repo that already forces LF for them gets no block. The owner's own
 * lines stay; a reinstall replaces the block and never repeats it.
 */
function keepGuardFilesLf(projectDir, gitCommonDir, prefix, tracked) {
  const git = (...a) => spawnSync('git', ['-C', projectDir, ...NO_PROGRAMS, ...a], { encoding: 'utf8', cwd: SAFE_CWD });
  const file = tracked ? path.join(projectDir, '.gitattributes') : path.join(gitCommonDir, 'info', 'attributes');
  const old = fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : null;
  // A CRLF attributes file (autocrlf, or an editor) is read as LF first, so the old block is found and never repeated.
  const own = (old || '').replace(/\r\n/g, '\n').replace(/\n?# kit:lf:begin[\s\S]*?# kit:lf:end\n?/g, '\n').replace(/^\n+/, '').trimEnd();
  const base = own ? own + '\n' : '';
  if (old !== null && old !== base) fs.writeFileSync(file, base);
  const lf = git('check-attr', 'eol', '--', '.claude/x.cjs', '.githooks/x').stdout.trim().split('\n').filter(Boolean);
  if (lf.length === 2 && lf.every((l) => /: eol: lf$/.test(l))) return;
  // info/attributes patterns are read from the repo root; a project .gitattributes from its own folder.
  const root = tracked ? '' : prefix;
  const block = [LF_BEGIN, `${root}.claude/** text eol=lf`, `${root}.githooks/** text eol=lf`, LF_END].join('\n') + '\n';
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, base + block);
}

/**
 * SPOF-03: put the kit's files back from the kit folder (the one given, or the one the install record names). It is
 * install run again, so a file the owner changed is kept as install keeps it.
 *
 * Args:
 *     ctx: the install context; target defaults to "user"
 *
 * Returns:
 *     what install returns
 */
export function repair(ctx) {
  const problem = nodeFloorProblem();
  if (problem) throw new Error(problem);
  const kit = ctx.kit || readStamp(path.join(ctx.home, STAMP_USER)).kitDir;
  if (!kit || !fs.existsSync(path.join(kit, 'VERSION'))) throw new Error('repair: no kit folder is recorded or given. Check out the newest release tag and run kit.mjs install user from it.');
  return install({ target: 'user', ...ctx, kit });
}

// Take the kit's hook entries out of the Claude folder's settings.json: left in, a launcher that is gone blocks every
// call. The file as it was is kept beside it.
function unwireGate(home, shellOffByKit) {
  const file = path.join(home, 'settings.json');
  let text, settings;
  try { text = fs.readFileSync(file, 'utf8'); settings = JSON.parse(text.replace(/^\uFEFF/, '')); } catch { return; }
  const named = (h) => /(?:^|[\s'"/])kit-(tools\/kit-(launch|start)|hooks\/kit-gate)\.cjs(?=$|[\s'"])/.test(hookCommandText(h));
  for (const [event, list] of Object.entries(settings.hooks || {})) {
    if (!Array.isArray(list)) continue;
    const left = list.map((e) => ({ ...e, hooks: (e.hooks || []).filter((h) => !named(h)) })).filter((e) => e.hooks.length);
    if (left.length) settings.hooks[event] = left; else delete settings.hooks[event];
  }
  if (shellOffByKit) delete settings.disableSkillShellExecution;
  const next = `${JSON.stringify(settings, null, 2)}\n`;
  if (next === text) return;
  fs.writeFileSync(`${file}.before-uninstall`, text);
  fs.writeFileSync(file, next);
}

/**
 * SPOF-03: remove what install user wrote, by its record. The owner's files stay: anything the record does not name,
 * and any file changed since install, the kit's own tools and hooks excepted.
 *
 * Args:
 *     home: the Claude config folder
 *
 * Returns:
 *     { removed, kept } - record keys
 */
export function uninstall({ home }) {
  const stampPath = path.join(home, STAMP_USER);
  if (!fs.existsSync(stampPath)) throw new Error(`uninstall: no ${STAMP_USER} in ${toPosix(home)}, so nothing was removed`);
  const stamp = readStamp(stampPath);
  const root = fs.realpathSync.native(home);
  const removed = [], kept = [];
  unwireGate(home, stamp.disableSkillShellByKit === true);
  for (const [key, want] of Object.entries(stamp.files)) {
    const dest = path.join(home, key);
    let parent;
    try { parent = fs.realpathSync.native(path.dirname(dest)); } catch { continue; }
    // A key or a link that leads out of the Claude folder names a file install never wrote.
    const rel = path.relative(root, path.join(parent, path.basename(dest)));
    if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) continue;
    let st;
    try { st = fs.lstatSync(dest); } catch { continue; }
    if (st.isSymbolicLink() || !st.isFile()) continue;
    if (!isUserTool(key) && sha(compared(key, fs.readFileSync(dest, 'utf8'))) !== want) { kept.push(key); continue; }
    fs.rmSync(dest);
    removed.push(key);
    for (let d = path.dirname(dest); path.relative(home, d) && !fs.readdirSync(d).length; d = path.dirname(d)) fs.rmdirSync(d);
  }
  fs.rmSync(path.join(home, 'kit-tools', 'kit-source.json'), { force: true });
  fs.rmSync(stampPath);
  return { removed, kept };
}

/**
 * Item 5: install user records where the kit checkout is (kit-tools/kit-source.json), for the board and the plugin.
 * Only a folder that is itself a git checkout is recorded; a plain copy leaves no file. Written whole or not at all.
 */
function writeKitSource(home, kit) {
  const git = (...a) => spawnSync('git', ['-C', kit, ...NO_PROGRAMS, ...a], { encoding: 'utf8', cwd: SAFE_CWD });
  const top = git('rev-parse', '--show-toplevel');
  const common = git('rev-parse', '--path-format=absolute', '--git-common-dir');
  if (top.status !== 0 || common.status !== 0) return;
  const same = (a, b) => path.resolve(a).toLowerCase() === path.resolve(b).toLowerCase();
  if (!same(top.stdout.trim(), kit)) return;
  const head = git('rev-parse', 'HEAD');
  const rootCommit = head.status === 0 && /^[0-9a-f]{40}$/i.test(head.stdout.trim()) ? head.stdout.trim() : null;
  const payload = {
    sourceRoot: toPosix(path.resolve(kit)),
    gitCommonDir: toPosix(path.resolve(common.stdout.trim())),
    ...(rootCommit ? { rootCommit } : {}),
  };
  const file = path.join(home, 'kit-tools', 'kit-source.json');
  const tmp = file + '.tmp-' + process.pid;
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(tmp, JSON.stringify(payload, null, 2) + '\n');
  fs.renameSync(tmp, file);
}

/**
 * Keep the kit out of git (rule:kit-stays-local): a marked block in the repo's own exclude file lists every kit
 * path. The exclude file is never pushed, so even the list stays private. A reinstall replaces the block and keeps
 * the owner's own lines; `"kit": "tracked"` in .kit/tracking.json removes it. A folder without git is left alone.
 *
 * Args:
 *     projectDir: the project folder
 *     keys: the installed kit paths, relative to the project folder
 */
function keepKitLocal(projectDir, keys, hostOwned = [], shims = null) {
  const git = (...a) => spawnSync('git', ['-C', projectDir, ...NO_PROGRAMS, ...a], { encoding: 'utf8', cwd: SAFE_CWD });
  const common = git('rev-parse', '--path-format=absolute', '--git-common-dir');
  if (common.status !== 0) return null;
  const prefix = git('rev-parse', '--show-prefix').stdout.trim();
  const file = path.join(common.stdout.trim(), 'info', 'exclude');
  const old = fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '';
  const own = old.replace(/\n?# kit:begin[\s\S]*?# kit:end\n?/g, '\n').replace(/^\n+/, '');
  const tracking = path.join(projectDir, '.kit', 'tracking.json');
  const cfg = fs.existsSync(tracking) ? JSON.parse(fs.readFileSync(tracking, 'utf8')) : {};
  // Anchored to the repo root; glob and comment characters in a name are escaped so each line names one path.
  const line = (p) => '/' + (prefix + p).replace(/[\\*?[\]!#]/g, (c) => '\\' + c);
  // The never list is the owner's own globs, kept here too so it stays private (a .gitignore is pushed).
  // Only the folder prefix is escaped; git drops trailing spaces from a pattern, so they are trimmed to match.
  const neverLines = (cfg.never || []).map((p) => line('') + p.trim().replace(/^\/+/, ''));
  // The local files the kit tells the owner to create (CLAUDE.local.md, .claude/*.local.json) are kept out too.
  // The kit's own CLAUDE.md and the personal local files never go public, even when the owner tracks the kit (the
  // owner, 2026-10-31); a host-owned CLAUDE.md is the host's to track.
  const privateKeys = ['CLAUDE.local.md', ...(keys.includes('CLAUDE.md') && !hostOwned.includes('CLAUDE.md') ? ['CLAUDE.md'] : [])];
  // The backups install keeps (of a file it replaced, retired or merged) hold the owner's text, private ones too.
  const privateLines = [...privateKeys.map(line), line('') + '.claude/*.local.json', line('.kit/kit-backups/')];
  const kitLines = cfg.kit === 'tracked' ? privateLines
    : [...new Set([...keys, '.kit/', '.claude/worktrees/', ...privateKeys])].sort().map(line).concat(line('') + '.claude/*.local.json');
  const block = kitLines.length + neverLines.length ? ['# kit:begin - kept local by the methodology kit (rule:kit-stays-local); install rewrites this block',
    ...kitLines, ...neverLines, '# kit:end'].join('\n') + '\n' : '';
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, (own.trimEnd() ? own.trimEnd() + '\n' : '') + block);
  keepGuardFilesLf(projectDir, common.stdout.trim(), prefix, cfg.kit === 'tracked');
  // The kit's git hooks hold the line for any tool (the commit check, the push guard, the first push gate). Another
  // hook manager already set stays; the setup says to add the kit's checks to it.
  // Absolute, so an agent worktree (which has no .githooks of its own: kit files stay untracked) runs the main
  // checkout's hooks too. Since V3 (1.25.1) it names the shims outside the project, which check the guard files before
  // the project's hook runs; the values earlier installs set (.githooks, relative or absolute) are upgraded.
  const hooksNow = git('config', 'core.hooksPath').stdout.trim();
  const kitValues = ['', `${prefix}.githooks`, toPosix(path.join(path.resolve(projectDir), '.githooks'))];
  if (shims && /\/kit-guard\/[^/]+\/hooks$/.test(toPosix(hooksNow))) kitValues.push(toPosix(hooksNow));
  const want = shims || toPosix(path.join(path.resolve(projectDir), '.githooks'));
  if (kitValues.includes(toPosix(hooksNow))) git('config', 'core.hooksPath', want);
  const hooksPath = toPosix(git('config', 'core.hooksPath').stdout.trim());
  // A project whose own first commits are already on a remote had its first push before the kit came: the gate is
  // done. Sharing history is not enough: a host-made README pulled in shares history while nothing of ours is out.
  const hasRemote = git('for-each-ref', '--count=1', 'refs/remotes/').stdout.trim();
  const head = git('rev-parse', '-q', '--verify', 'HEAD').stdout.trim();
  if (hasRemote && head && !git('rev-list', '--max-parents=0', 'HEAD', '--not', '--remotes').stdout.trim()) {
    fs.writeFileSync(path.join(common.stdout.trim(), 'kit-first-push-done'), '');
  }
  return hooksPath;
}

function diffText(a, b) {
  return kitTemp.withTemp('kitdiff-', (tmp) => {
    const fa = path.join(tmp, 'kit'), fb = path.join(tmp, 'here');
    fs.writeFileSync(fa, a); fs.writeFileSync(fb, b);
    const r = spawnSync('git', ['diff', '--no-index', '--no-color', '--', fa, fb], { encoding: 'utf8' });
    return (r.stdout || '').split('\n').slice(4).join('\n');
  });
}

/**
 * Compare a target with the kit and sort each file.
 *
 * Args:
 *     ctx: { kit, home, target, projectDir }
 *
 * Returns:
 *     { foldBack, update, conflict, added, missing, report } - foldBack: changed here only (a
 *     candidate for the kit); update: changed in the kit only; conflict: changed in both, or
 *     never installed and different; added: files here the kit has never seen; report: markdown.
 */
/**
 * Compare a project's old single standards file with the kit's rule modules, section by section. Sections are
 * matched by heading title (IDs and trailing spaces ignored); each section is its own lines up to the next heading.
 *
 * Returns:
 *     { changed: [{ id, module, title }], projectOnly: [title] }
 */
function oldLayoutFoldBack(kit, oldText) {
  const sectionsOf = (text) => {
    const lines = text.split('\n');
    const hs = headings(text);
    return hs.map((h, i) => ({ ...h, text: lines.slice(h.line, i + 1 < hs.length ? hs[i + 1].line - 1 : lines.length)
      .map((l) => l.trimEnd()).join('\n').trim() }));
  };
  const kitRules = new Map();
  const dir = path.join(kit, 'rules');
  for (const n of fs.readdirSync(dir).filter((x) => x.endsWith('.md'))) {
    const { meta, body } = parseModule(fs.readFileSync(path.join(dir, n), 'utf8'));
    for (const s of sectionsOf(body)) kitRules.set(s.title, { ...s, module: meta.id });
  }
  const changed = [], projectOnly = [];
  for (const s of sectionsOf(oldText)) {
    const k = kitRules.get(s.title);
    if (!k) projectOnly.push(s.title);
    else if (k.text !== s.text) changed.push({ id: k.id, module: k.module, title: s.title });
  }
  return { changed, projectOnly };
}

// N14 (1.36.0, reproduced on AI Essentials' memory 2026-11-15): Claude Code's memory adds metadata to a memory file's
// frontmatter (node_type, originSessionId, modified) and quotes its description. That is no edit of the project's, so
// a memory file is compared with them taken out and the description unquoted.
const metaKeys = /^[ \t]+(node_type|originSessionId|modified):.*\n/gm;
function memoryCore(text) {
  const m = /^---\n([\s\S]*?)\n---/.exec(text.replace(/\r\n/g, '\n'));
  if (!m) return text;
  const front = `${m[1]}\n`.replace(metaKeys, '').replace(/^description: "((?:[^"\\]|\\.)*)"$/m, (x, d) => `description: ${d.replace(/\\"/g, '"')}`);
  return text.replace(/\r\n/g, '\n').replace(m[0], `---\n${front.replace(/\n$/, '')}\n---`);
}
/** A file's text as install and fold-back compare it. */
const compared = (key, text) => (key.startsWith('memory/') ? memoryCore(text) : text);

export function foldBack(ctx) {
  const kitInfo = loadKit(ctx.kit, null, ctx.home);
  const { entries, stampPath, memoryDir } = plan(ctx);
  const stamp = readStamp(stampPath);
  const out = { foldBack: [], update: [], conflict: [], added: [], missing: [], guarded: [] };
  const diffs = [];
  for (const entry of entries) {
    // A host-owned file (rule:kit-stays-local, overlay) is the host repo's, never a kit file to fold back.
    if ((stamp.hostOwned || []).includes(entry.key)) continue;
    const want = renderEntry(kitInfo, entry, ctx.projectDir, ctx.home);
    const base = stamp.files[entry.key];
    if (!fs.existsSync(entry.dest)) { if (base) out.missing.push(entry.key); continue; }
    if (ctx.target === 'project' && DATA_FILES.includes(entry.key)) continue;
    const curText = fs.readFileSync(entry.dest, 'utf8');
    const cur = sha(compared(entry.key, curText)), wantHash = sha(want);
    if (cur === wantHash) continue;
    // A guard file that differs is never the project's own work to fold back: install puts the kit's copy back (V3).
    if (ctx.target === 'project' && isGuarded(entry.key)) {
      out.guarded.push(entry.key);
      diffs.push(`### ${entry.key} (guard file, changed outside install)\n\n\`\`\`diff\n${diffText(want, curText)}\n\`\`\`\n`);
      continue;
    }
    let bucket;
    if (!base) bucket = 'conflict';
    else if (cur !== base && wantHash === base) bucket = 'foldBack';
    else if (cur === base) bucket = 'update';
    else bucket = 'conflict';
    out[bucket].push(entry.key);
    if (bucket !== 'update') diffs.push(`### ${entry.key} (${bucket})\n\n\`\`\`diff\n${diffText(want, curText)}\n\`\`\`\n`);
  }
  const known = new Set(entries.map((e) => e.key));
  const scan = ctx.target === 'user'
    ? ['agents', 'skills'].flatMap((d) => walkSafe(path.join(ctx.home, d), new Set(), ctx.home).map((f) => toPosix(path.relative(ctx.home, f))))
        .filter((k) => !thirdPartySkills(kitInfo.config).some((s) => k.startsWith(`skills/${s}/`)))
    : walkSafe(memoryDir, new Set(), memoryDir).map((f) => 'memory/' + toPosix(path.relative(memoryDir, f)));
  for (const key of scan) {
    if (known.has(key)) continue;
    out.added.push(key);
    const abs = ctx.target === 'user' ? path.join(ctx.home, key) : path.join(memoryDir, key.slice('memory/'.length));
    diffs.push(`### ${key} (new here)\n\n\`\`\`\n${fs.readFileSync(abs, 'utf8')}\n\`\`\`\n`);
  }
  const where = ctx.target === 'user' ? '~/.claude' : path.basename(path.resolve(ctx.projectDir));
  const list = (title, items) => `## ${title} (${items.length})\n\n${items.map((i) => `- ${i}`).join('\n') || '- none'}\n`;
  // A project still on the old layout (one standards file) folds back section by section.
  const oldFile = ctx.target === 'project' ? path.join(ctx.projectDir, '_Working Standards.md') : null;
  const oldParts = [];
  if (oldFile && fs.existsSync(oldFile) && fs.existsSync(path.join(ctx.kit, 'rules'))) {
    out.oldLayout = oldLayoutFoldBack(ctx.kit, fs.readFileSync(oldFile, 'utf8'));
    oldParts.push(list('Old single standards file: sections changed here', out.oldLayout.changed.map((c) => `rule:${c.id} (${c.module}): ${c.title}`)),
      list('Old single standards file: sections the kit does not have', out.oldLayout.projectOnly));
  }
  out.report = [
    `# Fold-back report: ${where}`,
    `Kit ${kitInfo.version}; installed here at ${stamp.version || 'never'}.`,
    list('Fold back: changed here, a candidate for the kit', out.foldBack),
    list('Update: the kit moved on, run install to pull it', out.update),
    list('Conflict: changed here and in the kit (install merges them line by line from a release; a clash it names is merged by hand)', out.conflict),
    list('New here: the kit has never seen these', out.added),
    list('Missing here: installed once, now deleted', out.missing),
    list('Guard files changed outside install: run install project to put the kit\'s copies back', out.guarded),
    ...oldParts,
    '## Details\n',
    ...diffs,
  ].join('\n\n');
  return out;
}

/** Raise VERSION by one level and add a dated entry to the top of CHANGELOG.md. */
export function bump({ kit, level, note, date = new Date().toISOString().slice(0, 10) }) {
  const [maj, min, pat] = fs.readFileSync(path.join(kit, 'VERSION'), 'utf8').trim().split('.').map(Number);
  const next = level === 'major' ? `${maj + 1}.0.0` : level === 'minor' ? `${maj}.${min + 1}.0`
    : level === 'patch' ? `${maj}.${min}.${pat + 1}` : null;
  if (!next) throw new Error('level must be major, minor or patch');
  fs.writeFileSync(path.join(kit, 'VERSION'), next + '\n');
  const logPath = path.join(kit, 'CHANGELOG.md');
  const log = fs.readFileSync(logPath, 'utf8');
  const head = '# Changelog\n';
  const rest = log.startsWith(head) ? log.slice(head.length).replace(/^\n+/, '') : log;
  fs.writeFileSync(logPath, `${head}\n## ${next} - ${date}\n- ${note}\n\n${rest}`);
  return next;
}

/**
 * The text a PNG carries (tEXt, zTXt, iTXt chunks), one line per chunk. The pixels are binary and
 * hold nothing a reader sees as words, so only the text chunks are scrubbed.
 */
function pngText(buf) {
  const out = [];
  for (let at = 8; at + 8 <= buf.length;) {
    const len = buf.readUInt32BE(at);
    const type = buf.toString('latin1', at + 4, at + 8);
    const data = buf.subarray(at + 8, at + 8 + len);
    if (type === 'tEXt') out.push(data.toString('latin1'));
    else if (type === 'zTXt' || type === 'iTXt') {
      const key = data.indexOf(0);
      let body = data.subarray(key + 1);
      // zTXt: method byte, then deflate; iTXt: flag, method, language, translated keyword, then text.
      if (type === 'zTXt') body = zlib.inflateSync(body.subarray(1));
      else {
        const compressed = body[0] === 1;
        let rest = body.subarray(2);
        for (let n = 0; n < 2; n++) rest = rest.subarray(rest.indexOf(0) + 1);
        body = compressed ? zlib.inflateSync(rest) : rest;
      }
      out.push(`${data.toString('latin1', 0, key)}\0${body.toString('utf8')}`);
    }
    at += 12 + len;
  }
  return out.join('\n');
}

const SCRUB_STRIP_ENV = /^GIT_(?:DIR|WORK_TREE|INDEX_FILE)$/i;
const SCRUB_SHADOW_FILE = 'shadow-evt-0441-scrub-gitignore.jsonl';
const SCRUB_SHADOW_MAX_BYTES = 400;
const SCRUB_SHADOW_MAX_DELTA = 5;
const SCRUB_SHADOW_PATH_CAP = 28;

function scrubEnv(baseEnv = process.env) {
  const out = {};
  for (const [k, v] of Object.entries(baseEnv || {})) {
    if (!SCRUB_STRIP_ENV.test(k)) out[k] = v;
  }
  return out;
}

function scrubGit(kit, args, env) {
  return spawnSync('git', ['-C', path.resolve(kit), ...NO_PROGRAMS, ...args], {
    encoding: 'utf8',
    cwd: SAFE_CWD,
    env,
    timeout: 15000,
    maxBuffer: 64 * 1024 * 1024,
    windowsHide: true,
  });
}

function scrubFileList(kit, { includeIgnored = false, env = process.env } = {}) {
  const fullFallback = (fallback, hookFault = 0) => ({
    files: walkSafe(kit, SCRUB_SKIP_DIRS, kit),
    fallback,
    hookFault,
    commonDir: null,
  });
  if (includeIgnored) return fullFallback(false, 0);

  let root;
  try { root = fs.realpathSync.native(kit); } catch { return { files: [], fallback: true, hookFault: 0, commonDir: null }; }
  const cleanEnv = scrubEnv(env);
  const samePath = (a, b) => (process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b);

  // Git-aware listing runs only when kit itself is the repository toplevel; any other folder fails closed to walkSafe.
  const topRes = scrubGit(kit, ['rev-parse', '--show-toplevel'], cleanEnv);
  if (topRes.error || topRes.status !== 0) return fullFallback(true, 0);
  const topRaw = String(topRes.stdout || '').trim();
  if (!topRaw) return fullFallback(true, 0);
  let topReal;
  try { topReal = fs.realpathSync.native(topRaw); } catch { return fullFallback(true, 0); }
  if (!samePath(topReal, root)) return fullFallback(true, 0);

  let commonDir = null;
  const cdRes = scrubGit(kit, ['rev-parse', '--git-common-dir'], cleanEnv);
  if (!cdRes.error && cdRes.status === 0 && String(cdRes.stdout || '').trim()) {
    commonDir = path.resolve(kit, String(cdRes.stdout).trim());
  }

  // Tracked + untracked non-ignored files (honors .gitignore and common .git/info/exclude).
  const lsRes = scrubGit(kit, ['ls-files', '-z', '--cached', '--others', '--exclude-standard'], cleanEnv);
  if (lsRes.error || lsRes.status !== 0) return fullFallback(true, 1);
  const lsEntries = String(lsRes.stdout || '').split('\0').filter(Boolean);

  // Union with HEAD tree so blobs unstaged via git rm --cached and ignored remain scanned; fail closed on non-unborn errors.
  let headEntries = [];
  const treeRes = scrubGit(kit, ['ls-tree', '-r', '-z', '--name-only', 'HEAD'], cleanEnv);
  if (!treeRes.error && treeRes.status === 0) {
    headEntries = String(treeRes.stdout || '').split('\0').filter(Boolean);
  } else {
    const symRes = scrubGit(kit, ['symbolic-ref', '-q', 'HEAD'], cleanEnv);
    const symRef = !symRes.error && symRes.status === 0 ? String(symRes.stdout || '').trim() : '';
    const refRes = symRef ? scrubGit(kit, ['show-ref', '--verify', '--quiet', symRef], cleanEnv) : null;
    const isUnborn = Boolean(symRef && refRes && !refRes.error && refRes.status === 1);
    if (!isUnborn) return fullFallback(true, 1);
  }

  const inside = (p) => {
    const r = path.relative(root, p);
    return r === '' || (!r.startsWith('..') && !path.isAbsolute(r));
  };
  const candidates = [...new Set([...lsEntries, ...headEntries])].sort();
  const out = [];
  // #221-P4: one realpath per parent folder, not per file (1,158 calls over 142 folders in the live kit). The per-file
  // lstat below stays: a link or a non-file is still skipped one by one.
  const dirOkCache = new Map();
  const parentInside = (dir) => {
    if (!dirOkCache.has(dir)) {
      let ok = false;
      try { ok = inside(fs.realpathSync.native(dir)); } catch { ok = false; }
      dirOkCache.set(dir, ok);
    }
    return dirOkCache.get(dir);
  };
  for (const rel of candidates) {
    const parts = rel.split('/');
    if (!parts.length || parts.some((seg) => !seg || seg === '.' || seg === '..' || SCRUB_SKIP_DIRS.has(seg))) continue;
    const full = path.join(kit, ...parts);
    let st;
    try { st = fs.lstatSync(full); } catch { continue; }
    if (st.isSymbolicLink() || !st.isFile()) continue;
    if (!parentInside(path.dirname(full))) continue;
    out.push(full);
  }
  return { files: out, fallback: false, hookFault: 0, commonDir };
}

function scrubAsciiTrunc(rel, cap = SCRUB_SHADOW_PATH_CAP) {
  const clean = String(rel).replace(/[^\x20-\x7E]/g, '?');
  if (clean.length <= cap) return clean;
  return `${clean.slice(0, Math.max(1, cap - 3))}...`;
}

function buildScrubShadowRow({ at = new Date().toISOString(), canary = false, fp = 0, secMiss = 0, crash = 0, hookFault = 0, deltaAll = [] }) {
  const deltaCount = deltaAll.length;
  const delta = deltaAll.slice(0, SCRUB_SHADOW_MAX_DELTA).map((p) => scrubAsciiTrunc(p));
  const sign = (d) => {
    const body = { at: String(at).replace(/[^\x20-\x7E]/g, ''), canary: Boolean(canary), fp, secMiss, crash, hookFault, deltaCount, delta: d };
    return { ...body, rowSha256: sha(JSON.stringify(body)) };
  };
  let row = sign(delta);
  while (Buffer.byteLength(JSON.stringify(row), 'utf8') > SCRUB_SHADOW_MAX_BYTES && delta.length > 0) {
    delta.pop();
    row = sign(delta);
  }
  return row;
}

function writeScrubShadowRow(targetPath, row) {
  try {
    const dir = path.dirname(targetPath);
    fs.mkdirSync(dir, { recursive: true });
    if (fs.lstatSync(dir).isSymbolicLink()) return false;
    try {
      const st = fs.lstatSync(targetPath);
      if (st.isSymbolicLink() || !st.isFile() || st.nlink !== 1) return false;
    } catch (e) {
      if (e && e.code !== 'ENOENT') return false;
    }
    const line = JSON.stringify(row);
    if (Buffer.byteLength(line, 'utf8') > SCRUB_SHADOW_MAX_BYTES || /[^\x00-\x7F]/.test(line)) return false;
    fs.appendFileSync(targetPath, `${line}\n`, 'utf8');
    return true;
  } catch {
    return false;
  }
}

/**
 * Find personal details in the kit: words from scrub.local.json (kept out of git), home-folder
 * paths, and any non-ASCII byte. One hit per file and kind; a PNG is read by its text chunks.
 */
export function scrub({ kit, includeIgnored = false, shadowPath = null, canary = false, env = process.env }) {
  const localPath = path.join(kit, 'scrub.local.json');
  const words = fs.existsSync(localPath) ? JSON.parse(fs.readFileSync(localPath, 'utf8')).words || [] : [];
  const listed = scrubFileList(kit, { includeIgnored, env });
  const hits = [];
  const scannedRels = new Set();
  // #221-P4: the word patterns are compiled once, outside the file loop. The boundary is [^A-Za-z0-9] (an underscore or a
  // comma is a boundary), never \b, so a word beside an underscore is still a hit. A file whose whole text holds no hit is
  // never split into lines; one that does is scanned line by line for only the kinds its text holds, in the old order.
  const escWord = (w) => w.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const wordRes = words.map((w) => ({ kind: `word:${w}`, re: new RegExp(`(^|[^A-Za-z0-9])${escWord(w)}([^A-Za-z0-9]|$)`) }));
  for (const file of listed.files) {
    const rel = toPosix(path.relative(kit, file));
    if (SCRUB_SKIP.has(rel)) continue;
    scannedRels.add(rel);
    const text = /\.png$/i.test(rel) ? pngText(fs.readFileSync(file)) : fs.readFileSync(file, 'utf8');
    const need = wordRes.filter((w) => w.re.test(text));
    const needPath = PATH_PATTERN.test(text);
    const needAscii = NON_ASCII.test(text);
    const needCount = need.length + (needPath ? 1 : 0) + (needAscii ? 1 : 0);
    if (!needCount) continue;
    const seen = new Set();
    const hit = (kind, i) => { if (!seen.has(kind)) { seen.add(kind); hits.push({ file: rel, line: i + 1, kind }); } };
    const lines = text.split('\n');
    for (let i = 0; i < lines.length && seen.size < needCount; i++) {
      const line = lines[i];
      for (const w of need) if (w.re.test(line)) hit(w.kind, i);
      if (needPath && PATH_PATTERN.test(line)) hit('path', i);
      if (needAscii && NON_ASCII.test(line)) hit('non-ascii', i);
    }
  }
  const autoShadow = !shadowPath && !includeIgnored && listed.commonDir && !listed.fallback
    && !(env && (env.NODE_TEST_CONTEXT || env.CI || env.GITHUB_ACTIONS));
  const targetShadow = shadowPath || (autoShadow ? path.join(listed.commonDir, 'shadow', SCRUB_SHADOW_FILE) : null);
  if (targetShadow) {
    const fullRels = walkSafe(kit, SCRUB_SKIP_DIRS, kit)
      .map((f) => toPosix(path.relative(kit, f)))
      .filter((r) => !SCRUB_SKIP.has(r));
    const deltaAll = fullRels.filter((r) => !scannedRels.has(r)).sort();
    const row = buildScrubShadowRow({
      canary: Boolean(canary),
      fp: 0,
      secMiss: canary && hits.length === 0 ? 1 : 0,
      crash: 0,
      hookFault: listed.hookFault,
      deltaAll,
    });
    writeScrubShadowRow(targetShadow, row);
  }
  return hits;
}

/** Expand %VAR% and ${VAR} so a config path can name the user's own folders without spelling them out. */
const expandEnv = (p) => p.replace(/%([A-Za-z_]+)%|\$\{([A-Za-z_]+)\}/g, (m, a, b) => process.env[a || b] ?? m);

function copyTree(from, to) {
  fs.rmSync(to, { recursive: true, force: true });
  fs.cpSync(from, to, { recursive: true, filter: (src) => !SNAPSHOT_SKIP.has(path.basename(src)) });
}

function licenseName(dir) {
  const p = path.join(dir, 'LICENSE');
  if (!fs.existsSync(p)) return 'unknown';
  const head = fs.readFileSync(p, 'utf8').slice(0, 200);
  return /MIT License/.test(head) ? 'MIT' : /Apache License/.test(head) ? 'Apache-2.0' : 'see LICENSE';
}

/**
 * T10 (build 18): where the third-party backups live. The kit repo is public and the copies are other people's work,
 * so they moved to a private repo cloned beside the kit; kit.config.json "vendor.dir" names it, relative to the kit
 * folder. With no dir it is the kit's own vendor/, as before.
 *
 * Args:
 *     kit: the kit folder
 *     config: its kit.config.json
 *
 * Returns:
 *     the backup folder's absolute path
 */
export function vendorRoot(kit, config) {
  const dir = config && config.vendor && config.vendor.dir;
  return typeof dir === 'string' && dir ? path.resolve(kit, dir) : path.join(kit, 'vendor');
}

/**
 * What the kit keeps of its backups when they live elsewhere: vendor-index.json, one entry per plugin and skill
 * group with its credit and the skill names it holds, so the kit's own checks (every backup credited, every skill the
 * case map names exists) run where the backups are not, as in CI.
 *
 * Args:
 *     vendor: the backup folder
 *
 * Returns:
 *     { plugins, skillGroups }, each keyed by name
 */
// R3: full 64-hex SHA-256 over a backup folder's files, rejecting symlinks and symlink escapes.
export function treeHash(dir) {
  const root = path.resolve(dir);
  const rootStat = fs.lstatSync(root);
  if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) throw new Error(`symlink rejected in treeHash: ${toPosix(root)}`);
  const rootReal = fs.realpathSync(root);
  const fold = (p) => (process.platform === 'win32' ? p.toLowerCase() : p);
  const rootPrefix = fold(rootReal) + path.sep;
  const h = crypto.createHash('sha256');
  const walkIn = (d, rel) => {
    for (const e of fs.readdirSync(d, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))) {
      const p = path.join(d, e.name);
      const r = rel ? `${rel}/${e.name}` : e.name;
      const st = fs.lstatSync(p);
      if (e.isSymbolicLink() || st.isSymbolicLink()) throw new Error(`symlink rejected in treeHash: ${r}`);
      const resolved = fs.realpathSync(p);
      if (fold(resolved) !== fold(rootReal) && !fold(resolved).startsWith(rootPrefix)) throw new Error(`symlink escape rejected in treeHash: ${r}`);
      if (st.isDirectory()) walkIn(p, r);
      else { h.update(`file\0${r}\0`); h.update(fs.readFileSync(p)); h.update('\0'); }
    }
  };
  walkIn(root, '');
  return h.digest('hex');
}

export function vendorIndex(vendor, meta = {}) {
  const skillsIn = (d) => { const names = []; const look = (x) => { let es = []; try { es = fs.readdirSync(x, { withFileTypes: true }); } catch { return; } for (const e of es) { if (!e.isDirectory()) continue; if (fs.existsSync(path.join(x, e.name, 'SKILL.md'))) names.push(e.name); look(path.join(x, e.name)); } }; look(d); return names.sort(); };
  // R3: drop self-attested SOURCE.json; provenance comes only from owner-supplied metadata.
  const entry = (dir, src = {}, extra = {}) => ({
    version: src.version || null,
    ...(src.commit ? { commit: src.commit } : {}),
    author: src.author || 'unknown',
    license: src.license || 'unknown',
    repository: src.repository || 'unknown',
    licenseFile: fs.existsSync(path.join(dir, 'LICENSE')),
    ...(src.licenseNote ? { licenseNote: src.licenseNote } : {}),
    ...extra,
    hash: treeHash(dir),
  });
  const list = (d) => { try { return fs.readdirSync(d, { withFileTypes: true }).filter((e) => e.isDirectory()).map((e) => e.name).sort(); } catch { return []; } };
  const pluginMeta = (meta && meta.plugins) || {};
  const groupMeta = (meta && meta.skillGroups) || {};
  const plugins = Object.fromEntries(list(path.join(vendor, 'plugins')).map((n) => { const dir = path.join(vendor, 'plugins', n); return [n, entry(dir, pluginMeta[n] || {}, { skills: skillsIn(path.join(dir, 'skills')), rootSkill: fs.existsSync(path.join(dir, 'SKILL.md')) })]; }));
  const skillGroups = Object.fromEntries(list(path.join(vendor, 'skills')).map((n) => { const dir = path.join(vendor, 'skills', n); return [n, entry(dir, groupMeta[n] || {}, { skills: skillsIn(dir) })]; }));
  return {
    schemaVersion: 2,
    hashAlgorithm: 'sha256',
    soakGate: 'shadow-intake-183-skill-supply-chain',
    rollbackLatchPath: null,
    plugins,
    skillGroups,
  };
}
const writeVendorIndex = (kit, vendor, meta = null) => {
  let ownerMeta = meta;
  if (!ownerMeta) {
    try { ownerMeta = JSON.parse(fs.readFileSync(path.join(kit, 'vendor-index.json'), 'utf8')); } catch { ownerMeta = {}; }
  }
  fs.writeFileSync(path.join(kit, 'vendor-index.json'), JSON.stringify(vendorIndex(vendor, ownerMeta), null, 1) + '\n');
};

/**
 * Keep a credited copy of each third-party plugin and skill in the backup folder, so the kit can still
 * restore them if a source is deleted or unreachable. Each copy carries its LICENSE and a
 * SOURCE.json (version, commit, author, license, where it came from); CREDITS.md in the backup folder lists all.
 *
 * Args:
 *     ctx: { kit, home, date } - what to copy comes from kit.config.json "vendor"
 *
 * Returns:
 *     { plugins, skills, missing } - names copied, and names not found on this machine
 */
export function snapshot({ kit, home, date = new Date().toISOString().slice(0, 10) }) {
  const { config } = loadKit(kit);
  const want = config.vendor || {};
  const vendor = vendorRoot(kit, config);
  // The build 18 sweep: with the backups cloned elsewhere, a missing folder is a clone not made yet, and writing the
  // index from it would drop every backup this machine lacks.
  if (want.dir && !fs.existsSync(vendor)) throw new Error(`no backup folder at ${toPosix(vendor)}: clone the backups there first`);
  const installedPath = path.join(home, 'plugins', 'installed_plugins.json');
  const installed = fs.existsSync(installedPath) ? JSON.parse(fs.readFileSync(installedPath, 'utf8')).plugins || {} : {};
  const marketsPath = path.join(home, 'plugins', 'known_marketplaces.json');
  const markets = fs.existsSync(marketsPath) ? JSON.parse(fs.readFileSync(marketsPath, 'utf8')) : {};
  const marketUrl = (m) => {
    const src = markets[m] && markets[m].source;
    return src && src.source === 'github' && src.repo ? `https://github.com/${src.repo}` : `marketplace: ${m}`;
  };
  const out = { plugins: [], skills: [], missing: [] };
  const credits = [];
  const indexMeta = { plugins: {}, skillGroups: {} };
  const pluginDirs = {};
  // Plugins the desktop app delivers (an organization's catalog) live outside the plugin cache, in
  // folders named by id; they are found by the name in their plugin.json.
  const rootPlugins = {};
  for (const root of (want.pluginRoots || []).map(expandEnv)) {
    for (const file of walk(root)) {
      if (!file.endsWith(path.join('.claude-plugin', 'plugin.json'))) continue;
      const dir = path.dirname(path.dirname(file));
      try { rootPlugins[JSON.parse(fs.readFileSync(file, 'utf8')).name] ??= dir; } catch { /* not a plugin */ }
    }
  }
  for (const name of want.plugins || []) {
    const key = Object.keys(installed).find((k) => k.startsWith(name + '@'));
    // One entry per scope (user, each project); the most recently updated is the copy in use.
    const entry = key ? [...installed[key]].sort((a, b) => String(b.lastUpdated).localeCompare(String(a.lastUpdated)))[0]
      : rootPlugins[name] ? { installPath: rootPlugins[name] } : null;
    if (!entry || !fs.existsSync(entry.installPath)) { out.missing.push(name); continue; }
    const dest = path.join(vendor, 'plugins', name);
    copyTree(entry.installPath, dest);
    pluginDirs[name] = dest;
    const metaPath = path.join(dest, '.claude-plugin', 'plugin.json');
    const meta = fs.existsSync(metaPath) ? JSON.parse(fs.readFileSync(metaPath, 'utf8')) : {};
    const market = key ? key.split('@')[1] : 'desktop app catalog';
    const source = {
      name, version: entry.version || meta.version || null, commit: entry.gitCommitSha || null,
      marketplace: market, author: (meta.author && meta.author.name) || 'unknown',
      repository: meta.repository || meta.homepage || marketUrl(market),
      license: meta.license || licenseName(dest), snapshotAt: date,
    };
    const { licenseFrom, ...credit } = (want.credits || {})[name] || {};
    Object.assign(source, credit);
    // Same rule as skill groups: no LICENSE shipped -> the standard text from a plugin with that license.
    const fromPlugin = licenseFrom && licenseFrom.startsWith('plugin:') && pluginDirs[licenseFrom.slice(7)];
    if (fromPlugin && !fs.existsSync(path.join(dest, 'LICENSE'))) fs.copyFileSync(path.join(fromPlugin, 'LICENSE'), path.join(dest, 'LICENSE'));
    // R3: do not write self-attested SOURCE.json inside the backup folder; record provenance in owner-rooted vendor-index.json.
    fs.rmSync(path.join(dest, 'SOURCE.json'), { force: true });
    indexMeta.plugins[name] = source;
    credits.push(source);
    out.plugins.push(name);
  }
  for (const group of want.skillGroups || []) {
    const dest = path.join(vendor, 'skills', group.name);
    const copied = [];
    for (const skill of group.skills) {
      const from = path.join(home, 'skills', skill);
      // A skill on standby is not on this machine; its vendor copy is the only one left, so it stays.
      if (!fs.existsSync(from)) {
        out.missing.push(skill);
        if (fs.existsSync(path.join(dest, skill))) copied.push(skill);
        continue;
      }
      fs.rmSync(path.join(dest, skill), { recursive: true, force: true });
      copyTree(from, path.join(dest, skill));
      copied.push(skill);
    }
    if (!copied.length) continue;
    // A source with no LICENSE file on this machine gets the standard text of its license, copied
    // from a plugin that ships the same license, so the credit travels with the copy.
    const fromPlugin = group.licenseFrom && group.licenseFrom.startsWith('plugin:') && pluginDirs[group.licenseFrom.slice(7)];
    if (fromPlugin && fs.existsSync(path.join(fromPlugin, 'LICENSE'))) fs.copyFileSync(path.join(fromPlugin, 'LICENSE'), path.join(dest, 'LICENSE'));
    const source = { name: group.name, version: null, commit: null, author: group.copyright, repository: group.source,
      license: group.license, skills: copied, snapshotAt: date };
    fs.rmSync(path.join(dest, 'SOURCE.json'), { force: true });
    indexMeta.skillGroups[group.name] = source;
    credits.push(source);
    out.skills.push(...copied);
  }
  const rows = credits.map((c) => `| ${c.name} | ${c.author} | ${c.license} | ${c.repository} | ${c.version || '-'} | ${c.snapshotAt} | ${[c.licenseNote, c.note].filter(Boolean).join(' ') || '-'} |`);
  fs.mkdirSync(vendor, { recursive: true });
  fs.writeFileSync(path.join(vendor, 'CREDITS.md'), [
    '# Credits',
    '',
    "These are other people's work, kept here as a backup copy under their own licenses. Each folder keeps its",
    'LICENSE; provenance and 64-hex hashes live in owner-rooted vendor-index.json. Install from the source when it is up; restore from here only when it is not.',
    'Anything built on one of these copies credits it and records what was changed.',
    '',
    '| Name | Author | License | Source | Version | Copied | Notes |',
    '|---|---|---|---|---|---|---|',
    ...rows,
    '',
  ].join('\n'));
  writeVendorIndex(kit, vendor, indexMeta);
  return out;
}

/**
 * Bring a lost third-party skill back from the backup folder (vendor.dir) into ~/.claude/skills. For a plugin, its
 * skills come back as plain skills (its hooks and commands stay in the backup folder, plugins/<name>).
 * A skill folder that already exists is kept, never overwritten.
 *
 * Returns:
 *     { restored, kept } - skill names
 */
export function restore({ kit, home, name }) {
  const vendor = vendorRoot(kit, loadKit(kit).config);
  const plugin = path.join(vendor, 'plugins', name, 'skills');
  const group = path.join(vendor, 'skills', name);
  const out = { restored: [], kept: [] };
  const single = path.join(vendor, 'plugins', name);
  // The build 18 sweep: a skill is text an agent follows, and the backups now sit outside the reviewed repo, so only
  // a backup the kit's index names, with the same files it indexed, comes back.
  let index = {};
  try { index = JSON.parse(fs.readFileSync(path.join(kit, 'vendor-index.json'), 'utf8')); } catch { /* none: nothing is trusted */ }
  const has = (k) => Boolean(index[k]) && Object.hasOwn(index[k], name);
  const kind = has('plugins') ? 'plugins' : has('skillGroups') ? 'skills' : null;
  if (!kind) throw new Error(`${name} is not in vendor-index.json, so its backup is not restored`);
  const folder = path.join(vendor, kind, name);
  // A link would copy whatever it points at now, which no hash covers.
  const linkIn = (d) => fs.readdirSync(d, { withFileTypes: true }).some((e) => e.isSymbolicLink() || (e.isDirectory() && linkIn(path.join(d, e.name))));
  if (fs.existsSync(folder) && linkIn(folder)) throw new Error(`the backup of ${name} at ${toPosix(folder)} holds a link, which restore never follows`);
  const expectedHash = index[kind === 'plugins' ? 'plugins' : 'skillGroups'][name].hash;
  if (!fs.existsSync(folder) || typeof expectedHash !== 'string' || !/^[0-9a-f]{64}$/.test(expectedHash) || treeHash(folder) !== expectedHash) throw new Error(`the backup of ${name} at ${toPosix(folder)} differs from what vendor-index.json recorded: check it, then run vendor-index again`);
  // The copy comes only from the folder the index check read: a plugin's from plugins/, a skill group's from skills/.
  if (kind === 'skills') {
    for (const e of fs.readdirSync(group, { withFileTypes: true })) {
      if (!e.isDirectory()) continue;
      const dest = path.join(home, 'skills', e.name);
      if (fs.existsSync(dest)) { out.kept.push(e.name); continue; }
      fs.cpSync(path.join(group, e.name), dest, { recursive: true });
      out.restored.push(e.name);
    }
    return out;
  }
  if (!fs.existsSync(plugin) && fs.existsSync(path.join(single, 'SKILL.md'))) {
    const dest = path.join(home, 'skills', name);
    if (fs.existsSync(dest)) out.kept.push(name);
    else { fs.cpSync(single, dest, { recursive: true }); out.restored.push(name); }
    return out;
  }
  const root = fs.existsSync(plugin) ? plugin : null;
  if (!root) throw new Error(`no snapshot named ${name} in ${toPosix(vendor)}`);
  for (const e of fs.readdirSync(root, { withFileTypes: true })) {
    if (!e.isDirectory()) continue;
    const dest = path.join(home, 'skills', e.name);
    if (fs.existsSync(dest)) { out.kept.push(e.name); continue; }
    fs.cpSync(path.join(root, e.name), dest, { recursive: true });
    out.restored.push(e.name);
  }
  return out;
}

// The guards' onFailure "block" (a guard that crashes or times out stops the command) needs this Claude Code; an
// older one ignores the key, and the command runs.
const ON_FAILURE_MIN = '2.1.295';
let claudeVersionRead;
// One read per process: `claude --version`, or null where Claude Code is not on the PATH (CI, a cloud thread).
export function installedClaudeVersion() {
  if (claudeVersionRead === undefined) {
    // cmd looks in the current folder before the PATH, and session start runs in the project: from the home folder,
    // with that search turned off, only a claude on the PATH runs.
    const r = spawnSync('claude', ['--version'], { encoding: 'utf8', timeout: 8000, shell: process.platform === 'win32', cwd: os.homedir(), env: { ...process.env, NoDefaultCurrentDirectoryInExePath: '1' } });
    claudeVersionRead = r.status === 0 ? r.stdout : null;
  }
  return claudeVersionRead;
}

// K70 (1.36.0, the 2026-11-15 outside review): 2.1.325 fixed gaps in how Bash deny and ask rules match a command, and
// the kit's own rules rely on them (approve.mjs --resume is denied to a tool).
const RULES_MIN = '2.1.325';
/** The floor a Claude Code version misses first, as { min, line }, or null when it is new enough or cannot be read. */
function claudeCodeTooOld(text) {
  const m = /(\d+\.\d+\.\d+)/.exec(String(text ?? ''));
  if (!m) return null;
  if (semverAbove(ON_FAILURE_MIN, m[1])) return { min: ON_FAILURE_MIN, line: `Claude Code ${m[1]} is older than ${ON_FAILURE_MIN}: a guard that crashes or times out lets the command run. Run claude update.` };
  if (semverAbove(RULES_MIN, m[1])) return { min: RULES_MIN, line: `Claude Code ${m[1]} is older than ${RULES_MIN}: Bash deny and ask rules can miss a command, and the kit's settings rely on them. Run claude update; a package manager that has no ${RULES_MIN} yet (WinGet was at 2.1.318 on 2026-11-15) leaves npm i -g @anthropic-ai/claude-code@latest.` };
  return null;
}
/** A warning when Claude Code updates from the stable channel, which trailed the floor on 2026-11-15 (2.1.311), or ''. */
function stableChannelLine(home) {
  let s = null;
  try { s = JSON.parse(fs.readFileSync(path.join(home, 'settings.json'), 'utf8').replace(/^\uFEFF/, '')); } catch { return ''; }
  return s && s.autoUpdatesChannel === 'stable' ? `Claude Code: autoUpdatesChannel is "stable", which trails the latest channel and can stay under the kit's floor (${RULES_MIN}). Set it to "latest" in the Claude config folder's settings.json, or check the version at each update.` : '';
}

// E36: a role on a model the kit has not measured its roles on, or one kit.config.json "models" marks retiring. The
// role file in use wins over the table (an owner can move one by hand); a kit with no measured list says nothing.
function roleModelRows(kit, dir) {
  let config = {};
  try { config = JSON.parse(fs.readFileSync(path.join(kit, 'kit.config.json'), 'utf8')); } catch { return []; }
  const models = config.models || {};
  if (!Array.isArray(models.measured)) return [];
  const retiring = new Set(models.retiring || []);
  const rows = [];
  for (const role of Object.keys(config.roles || {}).sort()) {
    let model = config.roles[role].model;
    try {
      const front = /^---\r?\n([\s\S]*?)\r?\n---/.exec(fs.readFileSync(path.join(dir, 'agents', `${role}.md`), 'utf8'));
      // The build 23b sweep: a quoted value is the value inside the quotes.
      const m = front && /^model:\s*['"]?([^'"\s]+)['"]?\s*$/m.exec(front[1]);
      if (m) model = m[1];
    } catch { /* not installed: the table's model */ }
    // A family name (opus) is measured when the kit measured a model of that family.
    const measured = models.measured.includes(model) || (/^(opus|sonnet|haiku)$/i.test(model) && models.measured.some((x) => x.toLowerCase().includes(model.toLowerCase())));
    if (retiring.has(model)) rows.push({ role, model, retiring: true });
    else if (!measured) rows.push({ role, model, retiring: false });
  }
  return rows;
}

// E36: one list row for each role on a retiring or unmeasured model, added through the kit's own state.mjs (the
// project's copy is only checked to exist, never run). The id names the role and the model; state.mjs refuses a row
// whose id it already holds, so a later session start adds none, and a model change gives the role a new row. Nothing
// here throws out of session start, and no row is written through a linked .kit folder.
function addModelRows(kit, projectDir, rows) {
  const state = path.join(kit, 'project', '.claude', 'state.mjs');
  if (!rows.length || !fs.existsSync(state) || !fs.existsSync(path.join(projectDir, '.claude', 'state.mjs'))) return;
  for (const r of rows) {
    try {
      const slug = r.role.replace(/[^A-Za-z0-9]+/g, '-').slice(0, 20);
      const id = `model-${slug}-${crypto.createHash('sha256').update(`${r.role}|${r.model}`).digest('hex').slice(0, 8)}`;
      const reason = r.retiring ? 'is marked retiring' : 'the kit has not measured its roles on';
      const short = `${r.role} on ${r.model}: ${r.retiring ? 'retiring' : 'not measured'}`.slice(0, 60);
      const dir = path.join(projectDir, '.kit');
      fs.mkdirSync(dir, { recursive: true });
      if (fs.lstatSync(dir).isSymbolicLink()) return;
      const from = path.join('.kit', `model-row-${crypto.randomBytes(6).toString('hex')}.json`);
      fs.writeFileSync(path.join(projectDir, from), JSON.stringify({ id, title: `${r.role} runs on ${r.model}, which ${reason}`, short, tag: 'owner', origin: 'self' }), { flag: 'wx' });
      try {
        spawnSync(process.execPath, [state, 'item', 'add', '--from', from], { cwd: projectDir, encoding: 'utf8', timeout: 60000, windowsHide: true });
      } finally {
        fs.rmSync(path.join(projectDir, from), { force: true });
      }
    } catch {
      /* a row that cannot be written leaves the session start text as it is */
    }
  }
}

// E36: the role line session start names, for the roles rows above (the role file in use wins over the table).
function roleModelLine(kit, dir) {
  const named = roleModelRows(kit, dir).map((r) => {
    const file = `${toPosix(dir)}/agents/${r.role}.md`;
    return r.retiring ? `${r.role} runs on ${r.model}, which is marked retiring (${file})` : `${r.role} runs on ${r.model}, which the kit has not measured its roles on (${file})`;
  });
  // The build 23b sweep: the repair is on the owner's side (the role file wins over the kit's table, and changing the
  // table leaves the release checkout).
  return named.length ? `Kit roles: ${named.join('; ')}. Set the model line in that role file to a measured model, or measure the model first; the next release's table may move it.` : '';
}

/** K49: a line for each project settings file that still runs kit guards itself, as the shape before 1.25.1 did. */
function doubleRunLines(projectDir) {
  const out = [];
  for (const name of ['settings.json', 'settings.local.json']) {
    let text;
    try { text = fs.readFileSync(path.join(projectDir, '.claude', name), 'utf8'); } catch { continue; }
    const files = launch.oldGuardEntries(text);
    if (!files.length) continue;
    const record = name === 'settings.json' ? `, then record it with kit.mjs install project <folder> --merged .claude/${name}` : '';
    out.push(`Kit: .claude/${name} still runs kit guards itself (${files.join(', ')}), the shape before 1.25.1. The launcher in the Claude config folder already runs every guard, so each of these runs twice and no sweep reviewer can start. Remove those hook entries by hand, keep the rest of the file${record}.`);
  }
  return out;
}

/**
 * What a session should know at start: whether the kit has moved past this project, and which
 * skills apply to the cases this project turned on. The session-start hook adds it to Claude's
 * context, so nothing depends on anyone remembering to check.
 *
 * Args:
 *     ctx: { kit, home, projectDir }
 *
 * Returns:
 *     the message text (one or more lines)
 */
// K206: the rules name a kit tool, not a folder; this line names where this session's copy is. A plugin's root wins, as
// its tools live there. Said again after a compact, since session start runs again then.
export function kitToolsLine(dir) {
  const { full, tilde } = homeSpelling(dir);
  const tool = (p) => `node ${tilde}/${p}`;
  const ps = tilde === full ? '' : ` (PowerShell: the full paths, ${full}/skills/pre-pr-sweep/approve.mjs and ${full}/kit-tools/merge-gate.mjs)`;
  return `Kit tools this session: sweep approval ${tool('skills/pre-pr-sweep/approve.mjs')}; merge gate ${tool('kit-tools/merge-gate.mjs')}${ps}. Run these copies, not another Claude folder's.`;
}

// K175: under the plugin the kit's skill is named with the plugin's prefix; a session told /methodology-kit finds none.
export const skillCommand = (env = process.env) => (env.CLAUDE_PLUGIN_ROOT ? '/kit:methodology-kit' : '/methodology-kit');

/**
 * The start-up text a fresh session gets, built read-only for measure --real (the build 23b sweep): no question to GitHub
 * about newer releases (the count is left out), and no notice or session list written in the project.
 */
export function startHookText({ kit, home, projectDir, ahead = () => ({ count: 0 }) }) {
  return sessionStartReport({ kit, home, projectDir, source: 'startup', session: '', ahead, readOnly: true }) || '';
}
// I2 (v1.56.0): a compact, resume or clear starts a session again in the same minute the last one started; the
// Claude Code version and the newer-release count are read from the last full start, while it is fresh, instead of
// running claude --version and git ls-remote again.
const START_CACHE = 'session-start-cache.json';
const START_CACHE_TTL_MS = 12 * 60 * 60 * 1000;
const RESTART_SOURCES = new Set(['compact', 'resume', 'clear']);
function readStartCache(home) {
  const file = path.join(home, 'kit-guard', START_CACHE);
  try {
    if (!fs.lstatSync(file).isFile()) return null;
    const c = JSON.parse(fs.readFileSync(file, 'utf8'));
    return c && typeof c.at === 'number' && Date.now() - c.at < START_CACHE_TTL_MS ? c : null;
  } catch { return null; }
}
function writeStartCache(home, data) {
  const dir = path.join(home, 'kit-guard');
  try {
    if (fs.existsSync(dir) && fs.lstatSync(dir).isSymbolicLink()) return;
    fs.mkdirSync(dir, { recursive: true });
    const file = path.join(dir, START_CACHE);
    const st = fs.lstatSync(file, { throwIfNoEntry: false });
    if (st && !st.isFile()) return;
    fs.writeFileSync(file, `${JSON.stringify({ ...data, at: Date.now() })}\n`);
  } catch { /* the cache is only a time saver */ }
}

// Weekly #17 (v1.56.0): an API key in the session's environment beside a Claude login bills the key, not the
// subscription. Only whether each is there is read; no value is.
const KEY_VARS = ['ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN'];
function keyCoexistenceLine(home, env) {
  const keys = KEY_VARS.filter((k) => typeof env[k] === 'string' && env[k].trim() !== '');
  if (!keys.length) return '';
  let login = false;
  try {
    const file = path.join(home, '.credentials.json');
    if (fs.lstatSync(file).isFile()) login = Object.hasOwn(JSON.parse(fs.readFileSync(file, 'utf8')) || {}, 'claudeAiOauth');
  } catch { /* no login file here */ }
  if (!login) return '';
  return `Claude Code: ${keys.join(' and ')} is set in this session's environment and a Claude login (OAuth credentials) is also present: the key wins, so this session bills the API, not the subscription. Unset ${keys.join(' and ')} to use the login.`;
}

export function sessionStartReport({ kit, home, projectDir, source, session, env = process.env, claudeVersion = installedClaudeVersion, ahead: remote = remoteKitAhead, readOnly = false }) {
  const lines = [];
  const skill = skillCommand(env);
  const restart = RESTART_SOURCES.has(source);
  const cache = restart ? readStartCache(home) : null;
  lines.push(kitToolsLine(env.CLAUDE_PLUGIN_ROOT || home));
  const version = restart ? (cache ? cache.claude : null) : claudeVersion();
  const old = claudeCodeTooOld(version);
  if (old) lines.push(old.line);
  const coexist = keyCoexistenceLine(home, env);
  if (coexist) lines.push(coexist);
  // Weekly #11 (v1.56.0): an AGENTS.md no CLAUDE.md imports holds rules a Claude session never loads. Read only.
  if (!restart) {
    let shadow = [];
    try { shadow = launch.detectAgentsMdShadow(projectDir); } catch { /* the walk is only a hint */ }
    // Claude Code also loads CLAUDE.local.md and .claude/CLAUDE.md (the kit's overlay imports AGENTS.md from the first).
    shadow = shadow.filter((rel) => {
      const dir = path.join(projectDir, path.dirname(rel));
      return !['CLAUDE.local.md', path.join('.claude', 'CLAUDE.md')].some((f) => {
        const file = path.join(dir, f);
        try {
          if (!fs.lstatSync(file).isFile()) return false;
          return scanMarkdown(fs.readFileSync(file, 'utf8')).imports.some((imp) => path.resolve(path.dirname(file), imp).toLowerCase() === path.resolve(projectDir, rel).toLowerCase());
        } catch { return false; }
      });
    });
    if (shadow.length) lines.push(`AGENTS.md file(s) no CLAUDE.md imports, so a Claude session never loads their rules: ${shadow.slice(0, 10).join(', ')}${shadow.length > 10 ? `, and ${shadow.length - 10} more` : ''}. Add @AGENTS.md to the CLAUDE.md beside each if its rules should load.`);
  }
  const channel = stableChannelLine(home);
  if (channel) lines.push(channel);
  const roles = roleModelLine(kit, env.CLAUDE_PLUGIN_ROOT || home);
  if (roles) lines.push(roles);
  if (!readOnly) addModelRows(kit, projectDir, roleModelRows(kit, env.CLAUDE_PLUGIN_ROOT || home));
  // The orientation rule sits in a module, not the core, so after a compact it may not be in context yet.
  lines.push(...doubleRunLines(projectDir));
  // K153 (build 20): a stale note is named before a thread acts on it, not only at the closeout that fails on it.
  try {
    const hits = retiredHits(projectDir, retiredList());
    if (hits.length) lines.push(`Working memory keeps ${hits.length} line(s) of retired rule wording, and the closeout fails until each goes: ${hitLine(hits[0])}.${hits.length > 1 ? ` The rest: node .claude/state.mjs check.` : ''}`);
  } catch { /* the state check names a list it cannot read */ }
  if (source === 'compact') lines.push('After a compact: run rule:post-compact-orientation first (standards/INDEX.md names its file) - node .claude/resume-packet.mjs check, then the files its verdict names, before any edit.');
  // K112 (1.42.0): a resumed session re-reads its whole old context after each idle gap; once a closeout closed the
  // task, the next task starts fresh from the packet.
  // The build 16 sweep: the mark names no session, so each session that starts after the close (a fresh start or a
  // /clear) is listed beside it, and a resumed session on that list began its own task and is told nothing.
  if (['resume', 'startup', 'clear'].includes(source)) {
    let packet = '';
    try { packet = fs.readFileSync(path.join(projectDir, '.kit', 'resume-packet.md'), 'utf8'); } catch { /* none */ }
    const closed = /^closed: (\S+)$/m.exec(packet);
    const listFile = path.join(projectDir, '.kit', 'after-close.json');
    let after = { closed: '', sessions: [] };
    try { after = JSON.parse(fs.readFileSync(listFile, 'utf8')); } catch { /* none yet */ }
    const since = closed && after.closed === closed[1] ? after.sessions : [];
    const sid = String(session || '').replace(/[^\w.-]/g, '').slice(0, 64);
    if (!readOnly && closed && source !== 'resume' && sid && !since.includes(sid)) {
      try { fs.writeFileSync(listFile, `${JSON.stringify({ closed: closed[1], sessions: [...since, sid].slice(-50) })}\n`); } catch { /* the note is only a hint */ }
    }
    if (closed && source === 'resume' && !since.includes(sid)) lines.push(`The last closeout closed its task (${closed[1]}). A resumed session re-reads all of its old context: for the next task the owner types /clear (a CLI or Code session; a project thread closes when its work is done), then run node .claude/resume-packet.mjs check.`);
  }
  const ahead = readOnly ? { count: 0 } : restart ? ((cache && cache.ahead) || { count: 0 }) : remote(kit);
  if (!readOnly && !restart) writeStartCache(home, { claude: version, ahead });
  // The build 23b sweep: a plugin's kit copy has no git, so the plugin itself is updated.
  if (ahead.count > 0) lines.push(env.CLAUDE_PLUGIN_ROOT
    ? `GitHub has ${ahead.count} newer kit release(s), newest ${ahead.newest}. Update the kit plugin to ${ahead.newest}, then run ${skill} update.`
    : `GitHub has ${ahead.count} newer kit release(s), newest ${ahead.newest}. Check out its newest release tag (${releaseCheckout(kit, ahead.newest)}), then run ${skill} update.`);
  kit = resolveKit(kit);
  const kitVersion = fs.readFileSync(path.join(kit, 'VERSION'), 'utf8').trim();
  const stamp = readStamp(path.join(projectDir, STAMP_PROJECT));
  // Whatever session start reports covers the kit as it is now; the per-message check speaks only after this.
  if (stamp.version && !readOnly) writeNotice(projectDir, kitVersion);
  if (!stamp.version) {
    lines.push(`This project has no kit install record. Run ${skill} existing to adopt kit ${kitVersion}.`);
  } else if (semverAbove(kitVersion, stamp.version)) {
    const log = fs.readFileSync(path.join(kit, 'CHANGELOG.md'), 'utf8');
    const newer = [...log.matchAll(/^## (\d+\.\d+\.\d+)/gm)].filter((m) => semverAbove(m[1], stamp.version)).length;
    lines.push(`Kit ${kitVersion} has ${newer} newer change(s) than this project (${stamp.version}). Run ${skill} update.`);
  }
  // Said every session, so an install made on purpose with --unreleased is never forgotten; ~/.claude carries the
  // rules of every project, so it is named too.
  const checkout = `Check out the kit's newest release tag (${releaseCheckout(kit, newestTag(kit))})`;
  const userStamp = readStamp(path.join(home, STAMP_USER));
  // N5 (1.36.0; seen in a 1.16 project under a 1.18 user layer, whose approve.mjs needed a hook that project lacked, while
  // session start said only that an update was there): the skew is named for what it breaks.
  if (stamp.version && userStamp.version && semverAbove(userStamp.version, stamp.version)) lines.push(`~/.claude runs kit ${userStamp.version}, this project ${stamp.version}: the user layer's skills and hooks can need project files this install lacks, so a sweep or a build may stop on a missing hook. Run ${skill} update before either.`);
  if (userStamp.release === false) lines.push(`~/.claude runs an unreleased kit build (${userStamp.describe || 'no git history'}). ${checkout}, then run node "${toPosix(kit)}/scripts/kit.mjs" install user.`);
  if (stamp.release === false) lines.push(`This project runs an unreleased kit build (${stamp.describe || 'no git history'}). ${checkout}, then run ${skill} update.${keptText(stamp, `${skill} update`)}`);
  if (stamp.version && fs.existsSync(path.join(kit, 'project'))) {
    const r = foldBack({ kit, home, target: 'project', projectDir });
    // Only a file changed here and in the kit owes work; one changed only here holds the project's own values.
    const held = r.conflict.filter((k) => !k.startsWith('memory/'));
    if (held.length) lines.push(`${held.length} kit file(s) changed here and in the kit: ${held.join(', ')}. Run kit.mjs install project <folder> from the release copy: it merges each line by line, and names any it cannot (a clash), to merge by hand and record with kit.mjs install project <folder> --merged <file>,<file>.`);
  }
  const catalogPath = path.join(projectDir, '.claude', 'kit', 'skill-cases.json');
  const localPath = path.join(projectDir, '.claude', 'skill-cases.local.json');
  if (fs.existsSync(catalogPath)) {
    const { cases } = JSON.parse(fs.readFileSync(catalogPath, 'utf8'));
    const on = fs.existsSync(localPath) ? JSON.parse(fs.readFileSync(localPath, 'utf8')).on || [] : null;
    if (!on) {
      lines.push(`No skill cases chosen yet for this project. Ask the owner which apply (${cases.map((c) => c.id).join(', ')}) and record them in .claude/skill-cases.local.json.`);
      const hint = suggestCases(projectDir).filter((id) => cases.some((c) => c.id === id));
      if (hint.length) lines.push(`Suggested from this repo: ${hint.join(', ')}. On the owner's yes, write ${JSON.stringify({ on: hint })} to .claude/skill-cases.local.json.`);
    } else {
      const active = cases.filter((c) => on.includes(c.id));
      if (active.length) {
        lines.push('Skills by case for this project - load at most two per unit of work, keep design-time, motion and review-time sets apart, and read a community skill before its first use:');
        for (const c of active) lines.push(`- ${c.name} (${c.when}): ${c.skills.join(', ')}`);
      }
      // A rarely used plugin stays off globally (its skill list costs context in every session) and is
      // switched on only in the projects whose cases need it.
      for (const c of active.filter((x) => x.plugin && !pluginEnabled(projectDir, home, x.plugin))) {
        lines.push(`Standby plugin ${c.plugin} (${c.name}) is off here. To switch it on for this project only, add "enabledPlugins": { "${c.plugin}": true } to .claude/settings.local.json, then start a fresh session.`);
      }
    }
  }
  return lines.join('\n');
}

/**
 * Whether main is protected the way the merge gate needs (rule:first-push-gate, "Protect main"; I3 and A5, the
 * owner's ruling 2026-11-15): a required status check that must be up to date, no force push and no delete. Classic
 * protection and rulesets count together, as GitHub layers them; a rule that holds less does not count.
 *
 * Returns:
 *     'protected', 'unprotected', or null when it cannot tell (no GitHub remote, no gh, no access)
 */
export function mainProtection(projectDir, gh = safeGh, slug = githubSlug(projectDir)) {
  // gh runs from node's own folder and names the repo, never through the project folder (the K61 security review).
  if (!slug) return null;
  const r = gh(['api', `repos/${slug}/branches/main/protection`]);
  if (r.error) return null;
  let prot = null;
  if (r.status === 0) {
    try { prot = JSON.parse(r.stdout); } catch { return null; }
    // An answer not in the shape GitHub gives tells nothing (the K61 sweep).
    if (!prot || typeof prot !== 'object' || Array.isArray(prot)) return null;
  } else if (!/Branch not protected/i.test(`${r.stdout}${r.stderr}`)) return null;
  // A ruleset protects a branch with no classic protection: GitHub answers 404 for the one and lists the other, 30 to
  // a page unless asked for more.
  const rules = gh(['api', `repos/${slug}/rules/branches/main?per_page=100`]);
  if (rules.error || rules.status !== 0) return null;
  let list = null;
  try { list = JSON.parse(rules.stdout); } catch { return null; } // an answer that is not JSON tells nothing
  if (!Array.isArray(list)) return null;
  const sets = list.filter((x) => x && typeof x === 'object');
  const has = (type) => sets.some((x) => x.type === type);
  const rsc = sets.filter((x) => x.type === 'required_status_checks').map((x) => x.parameters || {});
  const p = prot && typeof prot === 'object' ? prot : {};
  const arr = (v) => (Array.isArray(v) ? v : []);
  const c = p.required_status_checks && typeof p.required_status_checks === 'object' ? p.required_status_checks : {};
  const classicChecks = arr(c.contexts).length + arr(c.checks).length > 0;
  const checks = classicChecks || rsc.some((x) => arr(x.required_status_checks).length);
  // Up to date counts only from a source that also requires a check (the K61 sweep).
  const strict = (classicChecks && c.strict === true) || rsc.some((x) => x.strict_required_status_checks_policy === true && arr(x.required_status_checks).length);
  const noForce = (prot && !(p.allow_force_pushes && p.allow_force_pushes.enabled)) || has('non_fast_forward');
  const noDelete = (prot && !(p.allow_deletions && p.allow_deletions.enabled)) || has('deletion');
  return checks && strict && noForce && noDelete ? 'protected' : 'unprotected';
}

/**
 * The on-demand version check: the kit folder against GitHub, and ~/.claude and the project against the
 * kit folder, file by file. A matching version number is not enough - a file the owner changed, or one
 * the kit changed since the install, also counts. It only reads.
 *
 * Args:
 *     ctx: { kit, home, projectDir, ahead } - ahead(kit) counts GitHub commits past the kit folder
 *
 * Returns:
 *     { current, text } - current is true only when every line matches
 */
export function status({ kit, home, projectDir, ahead = remoteKitAhead, protection = mainProtection, newest = newestTag, inodes = () => kitTemp.inodeUse(os.tmpdir()), claudeVersion = installedClaudeVersion }) {
  const { version, commit } = loadKit(kit);
  const lines = [`Kit folder: ${version}${commit ? ` (${commit})` : ''}.`, `Claude config folder: ${toPosix(home)}.`];
  const gaps = [];
  const old = claudeCodeTooOld(claudeVersion());
  if (old) {
    lines.push(old.line);
    gaps.push(`Claude Code is older than ${old.min}`);
  }
  const channel = stableChannelLine(home);
  if (channel) lines.push(channel);
  const a = ahead(kit);
  const n = typeof a === 'number' ? a : a.count;
  if (n > 0) {
    const tag = (a && a.newest) || newest(kit);
    lines.push(`    GitHub has ${n} newer kit release(s), newest ${tag || 'unknown'}: check out its newest release tag (${releaseCheckout(kit, tag)}), then update both below.`);
    gaps.push('the kit folder is behind GitHub');
  }
  const where = [
    { name: '~/.claude', target: 'user', stampPath: path.join(home, STAMP_USER), fix: `node "${toPosix(kit)}/scripts/kit.mjs" install user` },
    { name: 'This project', target: 'project', stampPath: path.join(projectDir, STAMP_PROJECT), fix: '/methodology-kit update' },
  ];
  for (const w of where) {
    const stamp = readStamp(w.stampPath);
    if (!stamp.version) {
      lines.push(`${w.name}: no kit install record.`);
      gaps.push(`${w.name} has no install`);
      continue;
    }
    const r = foldBack({ kit, home, target: w.target, projectDir });
    // A file changed only here carries the project's own values on the current kit copy (normal use); a file changed
    // here and in the kit owes a hand merge.
    const own = r.foldBack.filter((k) => !k.startsWith('memory/'));
    const held = r.conflict.filter((k) => !k.startsWith('memory/'));
    const waiting = r.update.length + r.missing.length;
    const unreleased = unreleasedText(stamp);
    const parts = [unreleased || (semverAbove(version, stamp.version) ? `behind kit ${version}` : 'current')];
    if (waiting) parts.push(`${waiting} file(s) waiting`);
    const ok = parts[0] === 'current' && !waiting && !held.length;
    const fix = (unreleased ? ` Check out the kit's newest release tag (${releaseCheckout(kit, newest(kit))}), then run ${w.fix}.` : ` Run ${w.fix}.`) + keptText(stamp, w.fix);
    lines.push(`${w.name}: ${stamp.version}, ${parts.join('; ')}.${ok ? '' : fix}`);
    if (held.length) lines.push(`    ${held.length} file(s) changed here and in the kit: ${held.join(', ')}. Run kit.mjs install ${w.target === 'user' ? 'user' : 'project <folder>'} from the release copy: it merges each line by line, and names any it cannot (a clash), to merge by hand and record with --merged <file>,<file>.`);
    if (w.target === 'project') for (const l of doubleRunLines(projectDir)) lines.push(`    ${l}`);
    if (own.length) lines.push(`    ${own.length} file(s) carry this project's own values on the current kit copy: ${own.join(', ')}. Not a gap; fold-back offers any that are portable.`);
    if (!ok) gaps.push(unreleased ? `${w.name} is an unreleased build` : `${w.name} differs from the kit`);
    // V3: read against the record outside the project, which a branch, a patch or a project script cannot rewrite.
    // Only a project whose install has guard files (a fixture or a docs-only kit has none).
    if (w.target === 'project' && Object.keys(stamp.files).some(isGuarded)) {
      for (const f of guardFaults(home, projectDir)) {
        lines.push(`    Guard fault: ${f}. Run node ${toPosix(kit)}/scripts/kit.mjs install project "${toPosix(path.resolve(projectDir))}"${/disableAllHooks/.test(f) ? ' after the owner takes the key out' : ''}.`);
        gaps.push(f);
      }
    }
  }
  // Improvement reports still open here are work for the kit, not a stale install, so they do not change the verdict.
  const reportDir = path.join(projectDir, '.kit', 'reports');
  const open = fs.existsSync(reportDir) ? fs.readdirSync(reportDir).filter((f) => /^IR-.*\.md$/.test(f)).sort()
    .filter((f) => !/^\| Status \| (closed|declined) \|/m.test(fs.readFileSync(path.join(reportDir, f), 'utf8'))) : [];
  if (protection(projectDir) === 'unprotected') lines.push('main is not protected on GitHub the way the merge gate needs (a required check that must be up to date, no force push, no delete): run the "Protect main" step of rule:first-push-gate (an outward act; the owner says go).');
  if (open.length) lines.push(`${open.length} improvement report(s) open: ${open.join(', ')}. Send each fault to the kit with node .claude/kit-report.mjs send --title ... --area ... --severity ...; the file stays here.`);
  // E1 (build 21): the report channel's watch. What waits in the PC inbox and for the owner's read, and each of this
  // project's reports a release has closed since it last asked (status marks them heard).
  // The inbox line shows only in the kit's workbench, where intake runs (the sweep); a fault here never stops the report.
  try {
    const box = reportWaiting(home);
    if (box.inbox && reportIntakeHere(home, projectDir)) lines.push(`Kit reports: ${box.inbox} in the PC inbox; node .claude/kit-report.mjs intake makes each a list row.`);
    if (box.held) lines.push(`Kit reports: ${box.held} wait for the owner's read before they go as issues: node .claude/kit-report.mjs held shows each one's text and its release command.`);
    const heardNow = reportUnheard(home, projectDir);
    if (heardNow.length) lines.push(`Kit reports closed: ${heardNow.join(', ')}. node .claude/kit-report.mjs status shows them and marks them heard.`);
  } catch (e) { lines.push(`Kit reports: not read (${e.message}).`); }
  // T3 (1.30.0): install skips a CLAUDE.md the project filled in, so it can keep the old start reading: the tracking
  // files inlined at start and the old rule 11. Status names the exact lines to change.
  const claudeMd = (() => { try { return fs.readFileSync(path.join(projectDir, 'CLAUDE.md'), 'utf8'); } catch { return ''; } })();
  const oldImports = claudeMd.split(/\r?\n/).filter((l) => /^@_(Start|Loop|Working|Active)\\? ?(Here|Learnings|Memory|Plan)\.md\s*$/.test(l.trim()));
  if (oldImports.length) lines.push(`CLAUDE.md still inlines the tracking files at start (they then load twice): remove ${oldImports.map((l) => `"${l.trim()}"`).join(', ')}; keep @AGENTS.md.`);
  // Both shipped wordings of the old rule 11 ("First action: fresh `Read` calls ..." and "... Fresh `Read` calls ...").
  if (/fresh `Read` calls on every file in the handoff's Reading Order/i.test(claudeMd)) lines.push('CLAUDE.md hard rule 11 is the old full reading: replace it with hard rule 11 from the kit\'s project/CLAUDE.md (the resume packet check).');
  if (/Additionally read the last entry in .*_Session Log/.test(claudeMd)) lines.push('CLAUDE.md still says "Additionally read the last entry in _Session Log.md": remove it; the resume packet check names the log when it changed.');
  const kept = (f) => { try { return fs.readFileSync(path.join(projectDir, f), 'utf8'); } catch { return ''; } };
  if (/close in this run unless large, risky, device-only or a design call/.test(kept('_Active Plan.md'))) lines.push('_Active Plan.md keeps the old carry-over label: change it to "Carry-overs from the last PR (only those the owner said yes to; close in this run):".');
  const startHere = kept('_Start Here.md');
  if (/## Reading Order/.test(startHere) && !/resume-packet\.mjs check/.test(startHere)) lines.push('_Start Here.md\'s Reading Order has no row 0 for the resume packet check: copy it from the kit\'s project/_Start Here.md.');
  // A full inode table stops every shell on the disk (the Cowork VM, 2026-11-05); disk room is not an install fault.
  const disk = inodes();
  if (disk.level === 'warn' || disk.level === 'refuse') lines.push(`Temp disk: ${disk.text}. Test runs refuse above ${kitTemp.REFUSE_PCT}%: clear old temp folders.`);
  // The real load is a budget, not an install fault, so it does not change the verdict.
  const cap = (loadKit(kit).config.caps || {}).realLoad;
  if (cap) {
    const { parts, total } = measureReal({ projectDir, home });
    const n = (x) => x.toLocaleString('en-US');
    lines.push(`Real start load: ${n(total)} B of ${n(cap)} (project ${n(parts.project)}, memory index ${n(parts.memoryIndex)}, global CLAUDE.md ${n(parts.globalClaude)}, skill listings ${n(parts.userSkills + parts.plugins)}).${total > cap ? ' Over its cap: trim per rule:kit-standards item 14.' : ''}`);
    if (parts.memoryIndex > 6000) lines.push(`Memory index is ${n(parts.memoryIndex)} B (over 6,000): turn copied rules into one-line pointers (rule:kit-standards items 3 and 14).`);
  }
  // E32: the project's test lanes; over budget is a finding, never an install fault. The kit's own copy of the script
  // runs, never the project's, so status runs no code a branch of the project could have changed.
  const lanes = path.join(kit, 'project', '.claude', 'lane-state.mjs');
  if (projectDir && fs.existsSync(path.join(projectDir, '.claude', 'lane-state.mjs')) && fs.existsSync(lanes)) {
    const r = spawnSync(process.execPath, [lanes], { cwd: projectDir, encoding: 'utf8' });
    const first = String(r.stdout || '').trim().split('\n')[0];
    if (first) lines.push(`${first}${r.status === 1 ? ' - a finding: walk the lever order (rule:test-lanes).' : ''}`);
  }
  // T14: a part not present or wired is an install fault; its first line names the part.
  const use = useCheck(kit, projectDir, home);
  if (use) {
    lines.push(use.text.split('\n')[0]);
    if (use.code !== 0) gaps.push('the use check fails (run kit.mjs install project, or opt the part out in .kit/parts.json)');
  }
  // CM6 (b): the 1.34.0 promise, state drift in status. The kit's own copy of the state check, run in the project.
  const stateScript = path.join(kit, 'project', '.claude', 'state.mjs');
  if (projectDir && fs.existsSync(path.join(projectDir, '_State.json')) && fs.existsSync(stateScript)) {
    // The Claude folder this status reads, as the use check is given it: the state check compares the installed kit too.
    const r = spawnSync(process.execPath, [stateScript, 'check'], { cwd: projectDir, encoding: 'utf8', env: { ...process.env, CLAUDE_CODE_SESSION_ID: '', ...(home ? { KIT_CLAUDE_HOME: path.resolve(home), CLAUDE_CONFIG_DIR: path.resolve(home) } : {}) } });
    if (r.status !== 0) {
      lines.push(`State: the views differ from _State.json (${String(r.stdout || r.stderr).trim().split('\n')[0].slice(0, 200)}); run node .claude/state.mjs render`);
      gaps.push('the tracking views differ from _State.json');
    }
  }
  const current = gaps.length === 0;
  lines.push(current ? `Current: everything matches kit ${version}.` : `Not current: ${gaps.join('; ')}.`);
  return { current, text: lines.join('\n') };
}

/** The use check (T14) from the kit's own copy, run in a project that has it installed; null where it does not. */
function useCheck(kit, projectDir, home) {
  const script = path.join(kit, 'project', '.claude', 'use-check.mjs');
  if (!projectDir || !fs.existsSync(path.join(projectDir, '.claude', 'use-check.mjs')) || !fs.existsSync(script)) return null;
  const r = spawnSync(process.execPath, [script], { cwd: projectDir, encoding: 'utf8', env: home ? { ...process.env, KIT_CLAUDE_HOME: path.resolve(home) } : process.env });
  return { code: r.status, text: String(r.stdout || r.stderr || '').trim() || 'Use check: no output' };
}

/** Installed plugins whose version differs from the backup copy in the backup folder (vendor.dir). */
export function vendorDrift({ kit, home }) {
  const installedPath = path.join(home, 'plugins', 'installed_plugins.json');
  if (!fs.existsSync(installedPath)) return [];
  const installed = JSON.parse(fs.readFileSync(installedPath, 'utf8')).plugins || {};
  let vendorIdx = null;
  try { vendorIdx = JSON.parse(fs.readFileSync(path.join(kit, 'vendor-index.json'), 'utf8')); } catch { /* none: the backups' own files */ }
  let vendorDir = path.join(kit, 'vendor');
  try { vendorDir = vendorRoot(kit, loadKit(kit).config); } catch { /* no config: the kit's own vendor/ */ }
  const out = [];
  for (const [key, entries] of Object.entries(installed)) {
    const name = key.split('@')[0];
    // R3: provenance comes only from owner-rooted vendor-index.json, never self-attested SOURCE.json.
    const indexed = ((vendorIdx || {}).plugins || {})[name];
    if (!indexed) continue;
    const newest = [...entries].sort((a, b) => String(b.lastUpdated).localeCompare(String(a.lastUpdated)))[0];
    const backup = indexed.version || null;
    if (newest.version && backup && newest.version !== backup) out.push({ name, backup, installed: newest.version });
  }
  return out;
}

// Never copied into a vault, whatever the include list says: a vault is private, but a secret in git history is
// a secret forever.
const VAULT_NEVER = [/(^|\/)\.env(\.|$)/, /(^|\/)\.dev\.vars$/, /\.(key|pem|p12|pfx)$/i, /(^|\/)secrets?\//i, /(^|\/)node_modules\//];

/**
 * Back up a project's private, gitignored notes (the vault) into its own git repository, as a local commit.
 * Pushing that repository to its private remote is the owner's call, never this function's.
 *
 * Args:
 *     ctx: { projectDir, date } - the project's .kit/vault.json gives { dir, include: [git pathspecs] }
 *
 * Returns:
 *     { configured, changed, committed, dir }
 */
export function vaultBackup({ projectDir, date = new Date().toISOString().slice(0, 10) }) {
  const cfgPath = path.join(projectDir, '.kit', 'vault.json');
  if (!fs.existsSync(cfgPath)) return { configured: false, changed: [], committed: false };
  const cfg = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
  const dir = path.resolve(projectDir, cfg.dir);
  const git = (cwd, ...args) => spawnSync('git', ['-C', cwd, ...args], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
  const listed = git(projectDir, 'ls-files', '--others', '--ignored', '--exclude-standard', '-z', '--', ...(cfg.include || ['*.md']));
  if (listed.status !== 0) throw new Error(`git ls-files failed in ${projectDir}: ${listed.stderr.trim()}`);
  const files = listed.stdout.split('\0').filter(Boolean).filter((f) => !VAULT_NEVER.some((re) => re.test(f)));
  const changed = [];
  for (const rel of files) {
    const src = path.join(projectDir, rel), dest = path.join(dir, rel);
    const body = fs.readFileSync(src);
    if (fs.existsSync(dest) && fs.readFileSync(dest).equals(body)) continue;
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.writeFileSync(dest, body);
    changed.push(rel);
  }
  if (!fs.existsSync(path.join(dir, '.git'))) git(dir, 'init', '-q', '-b', 'main');
  git(dir, 'add', '-A');
  const pending = git(dir, 'status', '--porcelain').stdout.trim();
  let committed = false;
  if (pending) {
    // Commit as the project's own git identity, so the vault's history matches the project's.
    const who = (k) => git(projectDir, 'config', k).stdout.trim();
    const id = [who('user.name') && `-c`, who('user.name') && `user.name=${who('user.name')}`,
      who('user.email') && `-c`, who('user.email') && `user.email=${who('user.email')}`].filter(Boolean);
    const c = spawnSync('git', [...id, '-C', dir, 'commit', '-q', '-m', `chore: vault backup ${date}`], { encoding: 'utf8' });
    committed = c.status === 0;
  }
  return { configured: true, changed, committed, dir };
}

const NOTICE = path.join('.kit', 'last-kit-notice.json');
function writeNotice(projectDir, version) {
  fs.mkdirSync(path.join(projectDir, '.kit'), { recursive: true });
  fs.writeFileSync(path.join(projectDir, NOTICE), JSON.stringify({ version }) + '\n');
}

/**
 * The kit releases on GitHub newer than the kit folder's VERSION: { count, newest }. A listing that fails or takes
 * too long counts as none: an offline machine must still start its session.
 */
// M13 (a) (build 11): the kit folder sits on a release tag, detached, so commits past an upstream branch never
// counted; what the owner needs is a newer release, named from the remote itself rather than from local tags. The
// remote is only listed, never fetched, and only at a GitHub https address, from outside the kit folder: the folder's
// own git config (an upload-pack program, hooks, a credential helper) is never read, and nothing is written to it.
export function newerReleases(tags, version) {
  const newer = tags.filter((t) => /^v\d+\.\d+\.\d+$/.test(t) && semverAbove(t.slice(1), version));
  const newest = newer.reduce((best, t) => (!best || semverAbove(t.slice(1), best.slice(1)) ? t : best), null);
  return { count: newer.length, newest };
}
// The build 11 sweep: git still reads the global and system config (a url.<x>.insteadOf sends the listing to another
// host) and the environment (GIT_DIR, GIT_CONFIG_*), so the listing runs with neither: no GIT_ variable, no global or
// system config, no prompt, https only.
export function lsRemoteCall(url, env = process.env) {
  const clean = Object.fromEntries(Object.entries(env).filter(([k]) => !/^GIT_/i.test(k)));
  return {
    args: [...NO_PROGRAMS, '-c', 'protocol.https.allow=always', '-c', 'credential.helper=', '-c', 'core.askPass=', 'ls-remote', '--tags', '--refs', url],
    opts: { encoding: 'utf8', timeout: 8000, cwd: SAFE_CWD, env: { ...clean, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: os.devNull, GIT_TERMINAL_PROMPT: '0', GIT_ASKPASS: '', SSH_ASKPASS: '' } },
  };
}
/** The release tags in git ls-remote --tags --refs output: "<sha>\trefs/tags/<tag>" per line. */
export const tagsOf = (stdout) => String(stdout).split(/\r?\n/).map((l) => /^[0-9a-f]{40,64}\trefs\/tags\/(\S+)$/.exec(l.trim())).filter(Boolean).map((m) => m[1]);
function remoteKitAhead(kit) {
  const none = { count: 0, newest: null };
  const clean = lsRemoteCall('', process.env).opts.env;
  const url = spawnSync('git', ['-C', kit, ...NO_PROGRAMS, 'config', '--get', 'remote.origin.url'], { encoding: 'utf8', cwd: SAFE_CWD, env: clean }).stdout.trim();
  if (!/^https:\/\/github\.com\/[\w.-]+\/[\w.-]+?(\.git)?\/?$/.test(url)) return none;
  let version = '';
  try { version = fs.readFileSync(path.join(kit, 'VERSION'), 'utf8').trim(); } catch { return none; }
  const { args, opts } = lsRemoteCall(url);
  const r = spawnSync('git', args, opts);
  if (r.status !== 0) return none;
  return newerReleases(tagsOf(r.stdout), version);
}

/**
 * The per-message check: when the kit gets a newer release while this session runs (another project
 * folded a rule back), say so once per new version. It reads two small files, so it costs almost nothing.
 *
 * Returns:
 *     the message, or '' when there is nothing new to say
 */
export function promptCheckReport({ kit, projectDir, env = process.env }) {
  const stamp = readStamp(path.join(projectDir, STAMP_PROJECT));
  if (!stamp.version) return '';
  kit = resolveKit(kit);
  const kitVersion = fs.readFileSync(path.join(kit, 'VERSION'), 'utf8').trim();
  if (!semverAbove(kitVersion, stamp.version)) return '';
  const noticePath = path.join(projectDir, NOTICE);
  const last = fs.existsSync(noticePath) ? JSON.parse(fs.readFileSync(noticePath, 'utf8')).version : null;
  if (last === kitVersion) return '';
  writeNotice(projectDir, kitVersion);
  const log = fs.readFileSync(path.join(kit, 'CHANGELOG.md'), 'utf8');
  const newer = [...log.matchAll(/^## (\d+\.\d+\.\d+)/gm)].filter((m) => semverAbove(m[1], stamp.version)).length;
  return `Kit ${kitVersion} was released while this session ran: ${newer} newer change(s) than this project (${stamp.version}). Run ${skillCommand(env)} update at the next stopping point.`;
}

/**
 * K191 (behaviour scenario 13 passed about 13 of 24 runs): the closeout after a merge and release rested on the
 * session noticing. The prompt hook cues it from the repo's state: HEAD is on the newest release tag, and the cue
 * is given once per release tag. The owner's own words that the PR merged are no cue (the 2026-11-21 rerun). The cue
 * is recorded in git's own folder, so no tracked file changes.
 *
 * Args:
 *     ctx: { projectDir, prompt, session }
 *
 * Returns:
 *     the cue, or '' when there is none or it was already given
 */
// The rule's own words (rules/tracking-and-handoff.md, rule:compact-ritual), quoted so the cue never says less than
// the rule (the 2026-11-21 paired run: a paraphrase, "once the check has passed, start", was echoed back as the rule).
export const CLOSEOUT_RULE = 'it also starts on its own once the thread\'s PR is merged, its Post-Merge Check has passed, its release, if one is planned, is out, and this thread has no other work open';
export function closeoutCue({ projectDir, prompt = '', session = '', env = process.env }) {
  if (env.KIT_RULE_CUES === 'off') return '';
  // The project's own config could name a program for git to run; NO_PROGRAMS turns those off, as everywhere here.
  const git = (...a) => spawnSync('git', ['-C', projectDir, ...NO_PROGRAMS, ...a], { encoding: 'utf8', cwd: SAFE_CWD, timeout: 3000 });
  const common = git('rev-parse', '--path-format=absolute', '--git-common-dir');
  if (common.status !== 0) return '';
  const releases = (...a) => (git(...a).stdout || '').split('\n').map((t) => t.trim()).filter((t) => /^v?\d+\.\d+\.\d+$/.test(t));
  const num = (t) => t.replace(/^v/, '');
  const here = releases('tag', '--points-at', 'HEAD');
  // Only the repo's own release tag (the paired rerun of 2026-11-21, the owner's pick): a cue on the owner's words sent
  // sessions to check the rule's conditions where nothing could show them, and they stopped instead of starting.
  if (!here.length) return '';
  // And only the newest one: a checkout of an old release to look at it is no release that just went out.
  const newest = releases('tag', '--list').reduce((a, b) => (semverAbove(num(b), num(a)) ? b : a));
  const tag = here.find((t) => !semverAbove(num(newest), num(t)));
  if (!tag) return '';
  const key = `tag ${tag}`;
  const file = path.join(common.stdout.trim(), 'kit-closeout-cue');
  const given = fs.existsSync(file) ? fs.readFileSync(file, 'utf8').split('\n') : [];
  if (given.includes(key)) return '';
  fs.appendFileSync(file, `${key}\n`);
  try {
    if (!env.CI && !env.GITHUB_ACTIONS && !env.NODE_TEST_CONTEXT && env.KIT_NO_DASHBOARD !== '1') {
      const ev = { at: new Date().toISOString(), kind: 'build-stage', schemaVersion: 1, stream: 'scorecard', buildKey: tag, stage: 'release', src: 'closeout-cue', detail: `release tag ${tag}` };
      fs.appendFileSync(path.join(common.stdout.trim(), 'kit-events.jsonl'), `${JSON.stringify(ev)}\n`);
    }
  } catch { /* best-effort telemetry */ }
  const why = `HEAD is the release ${tag}`;
  return `Closeout cue: ${why}. rule:compact-ritual: the Closeout "${CLOSEOUT_RULE}". When those hold, start the closeout skill now.`;
}

const CUE_TEXT_MAX = 2000;
/**
 * K192 (the owner's pick, 2026-11-20): when a message names a topic in the kit's rules/cues.json, the rule's own
 * words, quoted from its source, go in front of the session. A kit with no cues file, or a bad one, says nothing.
 *
 * Args:
 *     ctx: { kit, prompt }
 *
 * Returns:
 *     one line per matching rule, or ''
 */
/**
 * R2F-9 (v1.56.0): what is wrong with a cue list, so build stops before a cue that cannot fire or quotes nothing
 * ships. Each trigger (when) is a regex that compiles and is used by one cue only; each cue names its rule and holds
 * at least one non-empty quote.
 *
 * Args:
 *     cues: the cues array of rules/cues.json
 *
 * Returns:
 *     one line per fault, or [] for a good list
 */
export function validateCues(cues) {
  if (!Array.isArray(cues)) return ['cues: not a list'];
  const errors = [];
  const seen = new Map();
  cues.forEach((c, i) => {
    const name = `cue ${i + 1}${c && c.rule ? ` (rule:${c.rule})` : ''}`;
    if (!c || typeof c !== 'object') { errors.push(`${name}: not an object`); return; }
    if (typeof c.rule !== 'string' || !c.rule.trim()) errors.push(`${name}: no rule id`);
    if (typeof c.when !== 'string' || !c.when.trim()) errors.push(`${name}: no when trigger`);
    else {
      try { new RegExp(c.when, 'i'); } catch (e) { errors.push(`${name}: when does not compile (${e.message})`); }
      if (seen.has(c.when)) errors.push(`${name}: the same when trigger as cue ${seen.get(c.when) + 1}`);
      else seen.set(c.when, i);
    }
    if (!Array.isArray(c.quotes) || !c.quotes.length || c.quotes.some((q) => typeof q !== 'string' || !q.trim())) errors.push(`${name}: quotes must be a list of at least one non-empty quote`);
  });
  return errors;
}

export function ruleCues({ kit, prompt = '', env = process.env }) {
  // The paired run's cues-off recall arm (the owner, 2026-11-21) sets KIT_RULE_CUES=off; cues are help, never a guard.
  if (env.KIT_RULE_CUES === 'off') return '';
  kit = resolveKit(kit);
  try {
    return routeRules({ kit, prompt, env, host: 'claude' });
  } catch (e) {
    try { logShadowCrash({ env, host: 'claude', promptBytes: 0, elapsedMs: 0 }); } catch { /* ignore */ }
    process.stderr.write(`[kit-rule-router] warning: router error (${e && e.message ? e.message : e}); falling back to Stage 1 cues\n`);
  }
  let data;
  try { data = JSON.parse(fs.readFileSync(path.join(kit, 'rules', 'cues.json'), 'utf8')); } catch { return ''; }
  const text = String(prompt).slice(0, CUE_TEXT_MAX);
  return (data.cues || [])
    .filter((c) => { try { return new RegExp(c.when, 'i').test(text); } catch { return false; } })
    .map((c) => `rule:${c.rule} (${c.home}): ${c.quotes.join(' ... ')}`)
    .join('\n');
}

/**
 * What is waiting for the kit before a compact: fold-back in report mode for this project and
 * ~/.claude. It never changes a file outside the kit's reports/ folder; the owner sorts each item.
 */
export function preCompactReport({ kit, home, projectDir, env = process.env }) {
  kit = resolveKit(kit);
  const waiting = [];
  for (const target of ['project', 'user']) {
    if (target === 'user' && !fs.existsSync(path.join(home, STAMP_USER))) continue;
    if (!fs.existsSync(path.join(kit, target))) continue;
    const r = foldBack({ kit, home, target, projectDir });
    waiting.push(...r.foldBack, ...r.conflict, ...r.added);
  }
  const lines = [waiting.length
    ? `${waiting.length} rule change(s) waiting for the kit: ${waiting.join(', ')}. Sort them in the closeout's rule sort (project-only or portable), then ${skillCommand(env)} fold-back for the portable ones.`
    : 'No rule changes waiting for the kit.'];
  const vault = vaultBackup({ projectDir });
  if (!vault.configured) lines.push('No vault backup set up for this project. Set one up (NEW-PROJECT.md step 3b) so the private notes are never lost.');
  else if (vault.committed) lines.push(`Vault backup: ${vault.changed.length} file(s) changed, committed in ${vault.dir}. Push on the owner's yes.`);
  const drift = vendorDrift({ kit, home });
  if (drift.length) lines.push(`${drift.length} third-party plugin(s) changed since the backup: ${drift.map((d) => `${d.name} (${d.backup} -> ${d.installed}${d.staleIndex ? `; vendor-index.json says ${d.staleIndex}` : ''})`).join(', ')}. Review, then run snapshot.`);
  return lines.join('\n');
}

/**
 * List the rule headings (## and ###) of a standards file, with the fixed ID written after the title as
 * `{#id}`. Headings inside fenced code blocks are examples (the handoff template), not rules, and are skipped.
 *
 * Args:
 *     text: the file's text
 *
 * Returns:
 *     [{ level, title, id, line }] - id is null when the heading has none; line counts from 1
 */
export function headings(text) {
  const out = [];
  let fenced = false;
  text.split('\n').forEach((l, i) => {
    if (/^\s*```/.test(l)) { fenced = !fenced; return; }
    const m = !fenced && l.match(/^(#{2,3}) (.*?)(?: \{#([^}]+)\})?\s*$/);
    if (m) out.push({ level: m[1].length, title: m[2], id: m[3] || null, line: i + 1 });
  });
  return out;
}

/**
 * Place each rule heading of a standards file in its module, from a module map (## sections are mapped;
 * ### subsections go with their parent). The ledger is the record that every rule has one new home.
 *
 * Args:
 *     text: the standards file's text
 *     map: { modules: [{ id, sections: [## section IDs] }] }
 *
 * Returns:
 *     [{ id, title, level, module, lines }] with a `preamble` property: the line count before the first heading
 */
export function ledger(text, map) {
  const owner = new Map();
  for (const m of map.modules) for (const s of m.sections) owner.set(s, m.id);
  const hs = headings(text);
  const known = new Set(hs.filter((h) => h.level === 2).map((h) => h.id));
  for (const s of owner.keys()) if (!known.has(s)) throw new Error(`no such section: ${s}`);
  const total = text.split('\n').length;
  let parent = null;
  const rows = hs.map((h, i) => {
    if (h.level === 2) {
      if (!owner.has(h.id)) throw new Error(`not placed: ${h.id}`);
      parent = owner.get(h.id);
    }
    const end = i + 1 < hs.length ? hs[i + 1].line : total + 1;
    return { id: h.id, title: h.title, level: h.level, module: parent, lines: end - h.line };
  });
  rows.preamble = hs.length ? hs[0].line - 1 : total;
  return rows;
}

/**
 * Split a rule module into its frontmatter and its body. Frontmatter: id, load, when, a `paths` list, and a
 * `tags` block of `  <rule id>: word, word` lines - the other words people use for that rule, for search.
 */
export function parseModule(source) {
  const text = lf(source);
  const m = text.match(/^---\n([\s\S]*?)\n---\n/);
  if (!m) throw new Error('rule module has no frontmatter');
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

/**
 * Write Claude Code's files from the tool-neutral rule sources in rules/. The core becomes AGENTS.md (which
 * CLAUDE.md imports, and which other AI tools read on their own), with an index of the modules. Modules that
 * load by file pattern go to .claude/rules with a paths field; the rest go to standards/, read on demand.
 * standards/INDEX.md lists every rule ID and its file, which is how a `rule:<id>` pointer is looked up.
 *
 * Args:
 *     ctx: { kit }
 *
 * Returns:
 *     Map of kit-relative output path -> text
 */
/**
 * Turn on the kit source's own commit-message hook, once per clone: the kit source installs no kit, so nothing else
 * checks its commit messages before CI does. A hooks path the owner set is left alone.
 *
 * Returns:
 *     'set', 'present', or why it was left alone
 */
export function sourceHooks(kit) {
  if (!fs.existsSync(path.join(kit, '.githooks', 'commit-msg'))) return 'no .githooks/commit-msg';
  const now = spawnSync('git', ['-C', kit, 'config', 'core.hooksPath'], { encoding: 'utf8' }).stdout.trim();
  if (now === '.githooks') return 'present';
  if (now) return `core.hooksPath is ${now}: left alone`;
  return spawnSync('git', ['-C', kit, 'config', 'core.hooksPath', '.githooks']).status === 0 ? 'set' : 'not a git repository';
}

// K206 P4: instruction text names a kit tool, not a folder; a fixed home path sends a session on another Claude folder
// (a throwaway, a probe, a plugin) to the wrong copy. The folder alone may still be named as the default place.
const FIXED_HOME = /(?:~|\$HOME|\$\{HOME\}|\$env:USERPROFILE|%USERPROFILE%)[/\\]\.claude(?:[/\\][\w*.]|\))/;
export function fixedHomePaths({ kit }) {
  const files = [];
  const walk = (rel, keep) => {
    let names = [];
    try { names = fs.readdirSync(path.join(kit, rel), { withFileTypes: true }); } catch { return; }
    for (const d of names) {
      const r = `${rel}/${d.name}`;
      if (d.isDirectory()) walk(r, keep);
      else if (keep(d.name)) files.push(r);
    }
  };
  const md = (n) => n.endsWith('.md');
  walk('rules', md);
  walk('user/agents', md);
  walk('user/skills', md);
  walk('project/.githooks', () => true);
  if (fs.existsSync(path.join(kit, 'user/CLAUDE.md'))) files.push('user/CLAUDE.md');
  const hits = [];
  for (const file of files.sort()) {
    fs.readFileSync(path.join(kit, file), 'utf8').split(/\r?\n/).forEach((text, i) => {
      if (FIXED_HOME.test(text)) hits.push({ file, line: i + 1, text: text.trim().slice(0, 160) });
    });
  }
  return hits;
}

// E36 (proof sweep: five model lines set by hand, no check on them): one table, kit.config.json "roles", names each
// role's model and effort, and build writes the role files' two lines from it; install copies them as built. Read from
// the tree build checks, so CI's base copy holds a PR's role files to the PR's own table.
export function roleLines(source, { model, effort } = {}) {
  const text = lf(source);
  const m = /^---\n([\s\S]*?)\n---\n/.exec(text);
  if (!m) return text;
  let front = m[1];
  for (const [key, value] of [['model', model], ['effort', effort]]) {
    if (!value) continue;
    const line = `${key}: ${value}`;
    front = new RegExp(`^${key}:.*$`, 'm').test(front) ? front.replace(new RegExp(`^${key}:.*$`, 'm'), line) : `${front}\n${line}`;
  }
  return `---\n${front}\n---\n${text.slice(m[0].length)}`;
}
export function roleFiles(kit) {
  let roles = {};
  try { roles = JSON.parse(fs.readFileSync(path.join(kit, 'kit.config.json'), 'utf8')).roles || {}; } catch { /* no table */ }
  const out = new Map();
  for (const role of Object.keys(roles).sort()) {
    const rel = `user/agents/${role}.md`;
    if (fs.existsSync(path.join(kit, rel))) out.set(rel, roleLines(fs.readFileSync(path.join(kit, rel), 'utf8'), roles[role]));
  }
  return out;
}

export function build({ kit }) {
  const dir = path.join(kit, 'rules');
  const mods = fs.readdirSync(dir).filter((n) => n.endsWith('.md')).sort()
    .map((n) => ({ src: `rules/${n}`, ...parseModule(fs.readFileSync(path.join(dir, n), 'utf8')) }));
  const core = mods.find((m) => m.meta.id === 'core');
  const rest = mods.filter((m) => m !== core);
  const where = (m) => (m === core ? 'AGENTS.md' : m.meta.load === 'files' ? `.claude/rules/${m.meta.id}.md` : `standards/${m.meta.id}.md`);
  // Install never overwrites a file the project changed, so the note says what holds in each place.
  const stamp = (srcs) => `<!-- Written by kit.mjs build from ${srcs} (layout: code.claude.com/docs/en/memory). Kit: edit the source. Project: fill adapter slots here; install keeps your changes. -->\n`;
  const out = new Map();
  // R2F-9: a cue that cannot fire or quotes nothing stops the build before anything is written.
  const cueFile = path.join(dir, 'cues.json');
  if (fs.existsSync(cueFile)) {
    const faults = validateCues(JSON.parse(fs.readFileSync(cueFile, 'utf8')).cues || []);
    if (faults.length) throw new Error(`build: rules/cues.json has ${faults.length} fault(s): ${faults.join('; ')}`);
  }
  const head = lf(fs.readFileSync(path.join(dir, '_parts', 'agents-head.md'), 'utf8'));
  const moduleIndex = ['## Rule Modules', '',
    'Each module below holds the rules for one kind of work. Read it at the moment the last column names; a file module also loads by itself in Claude Code when a matching file is opened. A pointer `rule:<id>` names a rule by its fixed ID; `standards/INDEX.md` lists every ID and its file. Installed `standards/` and `.claude/rules/` may sit in `.git/info/exclude` (`Grep`/`Glob` miss them); open `standards/INDEX.md` or a path below with `Read`.', '',
    '| Module | File | Read it |', '|---|---|---|',
    ...rest.map((m) => `| ${m.meta.id} | \`${where(m)}\` | ${m.meta.when} |`), ''];
  out.set('project/AGENTS.md', stamp('rules/_parts/agents-head.md, rules/core.md and the module list') +
    head.trimEnd() + '\n\n---\n\n' + core.body.trimEnd() + '\n\n' + moduleIndex.join('\n'));
  for (const m of rest) {
    const front = m.meta.load === 'files' ? ['---', 'paths:', ...m.meta.paths.map((p) => `  - "${p}"`), '---', ''].join('\n') : '';
    out.set(`project/${where(m)}`, front + stamp(m.src) + '\n' + m.body);
  }
  const rows = mods.flatMap((m) => headings(m.body).map((h) => `| ${h.id} | ${h.title} | \`${where(m)}\` | ${(m.meta.tags[h.id] || []).join(', ')} |`));
  // The merge gate and the PR-text guard need the PR-body audits and the name check where no branch or session can edit
  // them: a kit-local project keeps .claude/ out of git, so its base holds none. An exact copy, so the two cannot drift.
  for (const f of ['pr-body-audit.mjs', 'pr-body-audit-lean.mjs', 'canary-phrase.mjs', 'version-bump-check.mjs', 'no-attribution.mjs', 'name-check.mjs', 'visuals.mjs']) {
    out.set(`user/kit-tools/audits/${f}`, fs.readFileSync(path.join(kit, 'project', '.claude', f), 'utf8'));
  }
  // W5 materializes project/.claude/pr-body-audit-core.mjs; guard the copy until it exists so build stays green pre-W5.
  const prAuditCoreSrc = path.join(kit, 'project', '.claude', 'pr-body-audit-core.mjs');
  if (fs.existsSync(prAuditCoreSrc)) out.set('user/kit-tools/audits/pr-body-audit-core.mjs', fs.readFileSync(prAuditCoreSrc, 'utf8'));
  // The merge gate makes its temp folders through the one helper; the same exact-copy rule keeps them alike.
  out.set('user/kit-tools/kit-temp.cjs', fs.readFileSync(path.join(kit, 'project', '.claude', 'kit-temp.cjs'), 'utf8'));
  // approve.mjs reads the owner's pop-up answers the way the guards do (T2): the same exact-copy rule.
  out.set('user/kit-tools/owner-yes.cjs', fs.readFileSync(path.join(kit, 'project', '.claude', 'owner-yes.cjs'), 'utf8'));
  // plan-check and count-gate read the plan graph and its spawn helper; an installed kit holds user/ only, so each gets an exact copy here.
  out.set('user/kit-tools/plan-graph.mjs', fs.readFileSync(path.join(kit, 'project', '.claude', 'plan-graph.mjs'), 'utf8'));
  // Every copy of the spawn helper is the project's, exactly (four copies: the project's and these three in user/).
  const spawnHelper = fs.readFileSync(path.join(kit, 'project', '.claude', 'safe-spawn.cjs'), 'utf8');
  for (const rel of ['user/kit-tools/safe-spawn.cjs', 'user/kit-tools/audits/safe-spawn.cjs', 'user/kit-hooks/safe-spawn.cjs']) out.set(rel, spawnHelper);
  // ci-wait.mjs and ci-fix.mjs read the CI digest the same way: one module, an exact copy in user/ (K399 U21).
  out.set('user/kit-tools/ci-digest.mjs', fs.readFileSync(path.join(kit, 'project', '.claude', 'ci-digest.mjs'), 'utf8'));
  // memory-curator.mjs scans secrets with the same patterns as project/.claude/secret-patterns.mjs (#174): exact copy.
  out.set('user/kit-tools/secret-patterns.mjs', fs.readFileSync(path.join(kit, 'project', '.claude', 'secret-patterns.mjs'), 'utf8'));
  for (const [rel, text] of roleFiles(kit)) out.set(rel, text);
  const indexText = (srcs, firstRows = []) => stamp(srcs) + ['', '# Rule Index', '',
    'Every rule by its fixed ID. A pointer `rule:<id>` anywhere in this project means: find the ID here, then read',
    'that rule in the file named. To search, look for your words in the Rule and Also called columns.', '',
    '| ID | Rule | File | Also called |', '|---|---|---|---|', ...firstRows, ...rows, ''].join('\n');
  out.set('project/standards/INDEX.md', indexText('rules/ (every module)'));
  // #199: the kit repo's own standards/INDEX.md was a hand-kept one-row file while AGENTS.md and the README say it lists
  // every rule. It is built beside the project's, with the kit's own adapter row (the file approve.mjs reads) first.
  const adapterRow = fs.existsSync(path.join(kit, 'standards', 'agent-team-adapter.md'))
    ? ['| agent-team-adapter | Agent-Team Build: Project Adapter | `standards/agent-team-adapter.md` | agent team, builders, checkers, brief rules |'] : [];
  out.set('standards/INDEX.md', indexText('rules/ (every module) and standards/agent-team-adapter.md', adapterRow));
  out.set('rules/rule-index.json', `${JSON.stringify(buildRuleIndexData(kit), null, 2)}\n`);
  // Each agent role that starts with rules gets them as a skill its role file preloads (rule:agent-role-table).
  // A rule's text runs from its heading to the next heading of the same or a higher level.
  const sectionText = (id) => {
    for (const m of mods) {
      const lines = m.body.split('\n');
      const hs = headings(m.body);
      const i = hs.findIndex((h) => h.id === id);
      if (i < 0) continue;
      const next = hs.slice(i + 1).find((h) => h.level <= hs[i].level);
      return lines.slice(hs[i].line - 1, next ? next.line - 1 : lines.length).join('\n').trimEnd();
    }
    throw new Error(`role table names an unknown rule: ${id}`);
  };
  // The roles and their rules come from kit.config.json roles (rule:agent-role-table); a role with no rules gets no skill.
  const roles = JSON.parse(fs.readFileSync(path.join(kit, 'kit.config.json'), 'utf8')).roles || {};
  // R2F-9 (v1.56.0): the builder lessons join the builder, tester and reviewer skills once the file exists; a kit
  // without it yet builds as before, so build runs clean ahead of the rules that add it.
  const lessons = fs.existsSync(path.join(dir, '_parts', 'builder-lessons.md')) ? lf(fs.readFileSync(path.join(dir, '_parts', 'builder-lessons.md'), 'utf8')).trimEnd() : '';
  const LESSON_ROLES = new Set(['builder', 'tester', 'reviewer']);
  for (const [role, r] of Object.entries(roles)) {
    const list = Array.isArray(r.rules) ? r.rules : [];
    if (!list.length) continue;
    const withLessons = lessons && LESSON_ROLES.has(role)
      ? ['## Builder Lessons', '', 'Where a lesson below and a rule above differ, the rule above wins; the project\'s brief block wins over both.', '', lessons, ''] : [];
    out.set(`user/skills/${role}-rules/SKILL.md`, ['---', `name: ${role}-rules`,
      `description: The general rules a ${role} agent works under, preloaded at its start by its role file. Not for direct use.`,
      'user-invocable: false', '---', '',
      stamp(`rules/ (rule:agent-role-table; ${list.join(', ')})`).trimEnd(), '',
      `# ${role[0].toUpperCase()}${role.slice(1)} Rules`, '',
      `These are the kit's general rules for the ${role} role. The project's own filled "Rules every brief carries" block`,
      '(rule:swarm-contract, named in your brief) adds the project\'s values and wins where it differs.', '',
      ...list.map((id) => sectionText(id) + '\n'), ...withLessons, ''].join('\n'));
  }
  // The skills other AI tools read from the project's .agents/skills: an exact copy of each user skill, never the
  // role-rules skills (those are Claude agents' preloads). The build CLI prunes a mirrored file no skill holds now.
  for (const f of agentsSkillFiles(kit)) out.set(`project/.agents/skills/${f}`, lf(fs.readFileSync(path.join(kit, 'user', 'skills', ...f.split('/')), 'utf8')));
  return out;
}

/** The user skill files the .agents/skills mirror holds, relative to user/skills, sorted; no role-rules skill, no link. */
function agentsSkillFiles(kit) {
  const root = path.join(kit, 'user', 'skills');
  return walkSafe(root, new Set(['node_modules']), root).map((f) => toPosix(path.relative(root, f)))
    .filter((f) => !/^[^/]+-rules\//.test(f)).sort();
}

// K174: the plugin build. The plugin root is the Claude-folder stand-in, laid out as install user lays one out, so the
// kit's tools find each other (approve.mjs loads ../../kit-hooks and ../../kit-tools) and the start-up line names real
// paths; the kit's own copy (no .git, no tests) sits at kit/. Same input, same bytes: lists are sorted and nothing
// records a time or a machine path.
// SPOF-10: kit.config.json pluginRepo names the plugin's GitHub repo (owner/name).
const PLUGIN_REPO = 'GoudyMT/kit-plugin';
// C10: the plugin root's README, plain ASCII and the same on every build.
const PLUGIN_README = [
  '# Methodology kit plugin',
  '',
  'Built by kit.mjs build plugin from a release of the kit. Never edit these files by hand: each call checks them against',
  'guard-manifest.json and refuses a changed file.',
  '',
  'The kit and its usage guide are in kit/README.md.',
  '',
].join('\n');
// C7: under a plugin the owner's own files stay in ~/.claude, and the kit's README sits in the plugin.
const pluginSkillPaths = (text) => text
  .replace(/\{\{CLAUDE_HOME\}\}\/(kit-install\.json|kit-owner-profile\.md)/g, '~/.claude/$1')
  .replace("Read the kit's `README.md`", 'Read `${CLAUDE_PLUGIN_ROOT}/kit/README.md`');
// The files a hook runs or loads, by extension: hashed into guard-manifest.json, which the launcher checks every call.
const MANIFEST_FILE = /\.(cjs|mjs|js|json|sh|ps1)$/;
/** The hooks: block of a role file, moved out (Claude Code ignores a plugin agent's own hooks), and the text without it. */
export function roleHooksOf(source) {
  const text = lf(source);
  const m = /^---\n([\s\S]*?)\n---\n/.exec(text);
  const own = { PreToolUse: [], Stop: [] };
  if (!m) return { text, hooks: own };
  const keep = [];
  let inHooks = false, event = null, matcher = '';
  for (const line of m[1].split('\n')) {
    if (/^hooks:\s*$/.test(line)) { inHooks = true; continue; }
    if (inHooks && /^\S/.test(line)) inHooks = false;
    if (!inHooks) { keep.push(line); continue; }
    let x;
    if ((x = /^  (\w+):\s*$/.exec(line))) { event = x[1]; matcher = ''; continue; }
    if ((x = /matcher:\s*"([^"]*)"/.exec(line))) { matcher = x[1]; continue; }
    if ((x = /kit-hooks\/([\w.-]+\.cjs)/.exec(line)) && own[event]) own[event].push(event === 'PreToolUse' ? [matcher, x[1]] : x[1]);
  }
  return { text: `---\n${keep.join('\n')}\n---\n${text.slice(m[0].length)}`, hooks: own };
}
const pluginHook = (mode, extra = {}) => ({ type: 'command', command: `NODE_OPTIONS= node "\${CLAUDE_PLUGIN_ROOT}/launch.cjs" ${mode}`, timeout: 10, ...extra });
/** The plugin's hooks.json: K205's start wrapper for every tool call, and onFailure "block" where a failure would let a change through (K216). */
export function pluginHooks() {
  // U1 (v1.56.0): the events that can stop a call or a settings change start the launcher through kit-start.cjs, which
  // holds both to the plugin's install record and denies a call no guard answered; the rest run the launcher directly.
  const start = (mode) => ({ type: 'command', command: `NODE_OPTIONS= node "\${CLAUDE_PLUGIN_ROOT}/kit-tools/kit-start.cjs" "\${CLAUDE_PLUGIN_ROOT}/launch.cjs" ${mode}`, timeout: 10, onFailure: 'block' });
  return { description: 'Methodology kit guards: one launcher for every event (built by kit.mjs build plugin).', hooks: {
    SessionStart: [{ hooks: [pluginHook('session-start', { timeout: 30 })] }],
    UserPromptSubmit: [{ hooks: [pluginHook('prompt')] }],
    UserPromptExpansion: [{ hooks: [pluginHook('prompt', { onFailure: 'block' })] }],
    PreToolUse: [{ matcher: '.*', hooks: [start('pre-tool')] }],
    PreSkillShellCommand: [{ matcher: 'Bash|PowerShell', hooks: [start('skill-shell')] }],
    SubagentStop: [{ hooks: [pluginHook('subagent-stop')] }],
    ConfigChange: [{ hooks: [start('config-change')] }],
  } };
}
/** K179: the marketplace file that pins the plugin to its tag and the plugin repo's commit (a git-subdir source). */
export function marketplaceJson({ version, tag, sha: commit, repo = PLUGIN_REPO }) {
  if (!/^[\w.-]+\/[\w.-]+$/.test(String(repo))) throw new Error('build plugin: kit.config.json pluginRepo must be a GitHub owner/name');
  if (!/^v\d+\.\d+\.\d+$/.test(String(tag)) || !/^[0-9a-f]{40}$/.test(String(commit))) throw new Error('build plugin: the marketplace needs a release tag (vX.Y.Z) and the plugin repo commit (40 hex characters, --sha)');
  return { name: 'methodology-kit', owner: { name: 'GoudyMT' }, plugins: [{ name: 'kit', description: `Bedrock ${version}`, version,
    source: { source: 'git-subdir', url: `https://github.com/${repo}.git`, path: 'plugins/kit', ref: tag, sha: commit } }] };
}
// The kit's tracked files (the release's own list), or a walk where the folder has no git.
function kitFiles(kit) {
  const r = spawnSync('git', ['-C', kit, ...NO_PROGRAMS, '-c', 'core.quotepath=false', 'ls-files', '-z'], { encoding: 'utf8', cwd: SAFE_CWD, timeout: 30000, maxBuffer: 16 * 1024 * 1024 });
  const list = r.status === 0 ? r.stdout.split('\0').filter(Boolean) : walk(kit, new Set(['.git', 'node_modules', 'reports'])).map((f) => toPosix(path.relative(kit, f)));
  // Type files and editor configs check the source here; the plugin's copy never runs them.
  return list.filter((f) => !/^(tests|\.git|types)\//.test(f) && !/(^|\/)[^/]*(tsconfig|jsconfig)[^/]*$/.test(f) && fs.existsSync(path.join(kit, f)) && fs.statSync(path.join(kit, f)).isFile()).sort();
}
/**
 * Write the plugin for the kit folder into out (emptied first; only an empty folder or an earlier plugin build).
 *
 * Args:
 *     kit: the kit folder (the checked-out release)
 *     out: the plugin folder to write
 *     release: { tag, commit } the build records in kit-build.json (K179), or null for an unreleased build
 *
 * Returns:
 *     { files: count, manifest: count }
 */
export function buildPlugin({ kit, out, release = null }) {
  const k = path.resolve(kit), o = path.resolve(out);
  const inside = (a, b) => { const r = path.relative(b, a); return r === '' || (!r.startsWith('..') && !path.isAbsolute(r)); };
  if (inside(o, k) || inside(k, o)) throw new Error('build plugin: --out must be outside the kit folder, and must not hold it');
  // The build 23b sweep: only a folder an earlier build wrote is emptied (its kit-build.json names the kit, and it holds
  // no git folder), never a plugin the owner wrote or a clone of the plugin repo.
  let earlier = false;
  try { earlier = JSON.parse(fs.readFileSync(path.join(o, 'kit-build.json'), 'utf8')).name === 'kit' && !fs.existsSync(path.join(o, '.git')); } catch { /* none */ }
  if (fs.existsSync(o) && fs.readdirSync(o).length && !earlier) throw new Error(`build plugin: ${toPosix(o)} is not empty and holds no earlier plugin build`);
  const config = JSON.parse(fs.readFileSync(path.join(k, 'kit.config.json'), 'utf8'));
  const version = fs.readFileSync(path.join(k, 'VERSION'), 'utf8').trim();
  const files = new Map();
  const list = kitFiles(k);
  for (const f of list) files.set(`kit/${f}`, fs.readFileSync(path.join(k, f)));
  // The user layer at the root, as install user writes it: instruction text rendered, code as it is (a code file
  // keeps its {{CLAUDE_HOME}} and reads the Claude folder from KIT_CLAUDE_HOME, which the launcher sets).
  const roles = {};
  for (const f of list.filter((x) => /^user\/(skills|agents|kit-hooks|kit-tools)\//.test(x))) {
    const rel = f.slice('user/'.length);
    let bytes = fs.readFileSync(path.join(k, f));
    if (rel.endsWith('.md')) {
      const source = rel === 'skills/methodology-kit/SKILL.md' ? pluginSkillPaths(bytes.toString('utf8')) : bytes.toString('utf8');
      let text = render(source, { ownerName: config.ownerName, ownerProfile: '', claudeHome: '${CLAUDE_PLUGIN_ROOT}' });
      const role = /^agents\/([\w-]+)\.md$/.exec(rel);
      if (role) {
        if (config.roles && config.roles[role[1]]) text = roleLines(text, config.roles[role[1]]);
        const moved = roleHooksOf(text);
        text = moved.text;
        roles[role[1]] = moved.hooks;
      }
      bytes = Buffer.from(text);
    }
    files.set(rel, bytes);
  }
  const json = (v) => Buffer.from(`${JSON.stringify(v, null, 2)}\n`);
  const sorted = (obj) => Object.fromEntries(Object.keys(obj).sort().map((key) => [key, obj[key]]));
  files.set('roles.json', json(sorted(roles)));
  files.set('launch.cjs', fs.readFileSync(path.join(k, 'user', 'kit-tools', 'plugin-launch.cjs')));
  files.set('hooks/hooks.json', json(pluginHooks()));
  files.set('README.md', Buffer.from(PLUGIN_README));
  files.set('.claude-plugin/plugin.json', json({ name: 'kit', version, description: `Methodology kit ${version} as a Claude Code plugin (built by kit.mjs build plugin; never edited by hand)` }));
  files.set('kit-build.json', json({ name: 'kit', version, tag: release ? release.tag : null, commit: release ? release.commit : null }));
  // The stamp the kit's guard reads the user-layer hooks against; no kitDir, so the start-up hook finds kit/ (K175).
  const stampFiles = {};
  // K511: launch.cjs, the launcher kit-start.cjs runs, is held to the record too.
  for (const [rel, b] of [...files].filter(([rel]) => /^kit-(hooks|tools)\//.test(rel) || rel === 'launch.cjs').sort(([a], [b]) => (a < b ? -1 : 1))) stampFiles[rel] = sha(b);
  files.set('kit-install.json', json({ version, release: Boolean(release), via: 'plugin', files: stampFiles }));
  const manifest = {};
  // The build 23b sweep: the role files (their tools, model and hooks lines) are hashed too; #128: every skills/ file,
  // and the root README.
  for (const rel of [...files.keys()].sort()) if ((MANIFEST_FILE.test(rel) && !/^kit\/docs\//.test(rel)) || /^agents\/[^/]+\.md$|^skills\/|^README\.md$/.test(rel)) manifest[rel] = sha(files.get(rel));
  files.set('guard-manifest.json', json({ files: manifest }));
  fs.rmSync(o, { recursive: true, force: true });
  for (const rel of [...files.keys()].sort()) {
    const dest = path.join(o, ...rel.split('/'));
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.writeFileSync(dest, files.get(rel));
  }
  return { files: files.size, manifest: Object.keys(manifest).length };
}

// Words that say nothing about which rule is meant.
const FIND_STOP = new Set(['a', 'an', 'the', 'is', 'it', 'its', 'i', 'my', 'me', 'we', 'our', 'to', 'of', 'in', 'on',
  'for', 'and', 'or', 'do', 'does', 'what', 'how', 'when', 'where', 'should', 'can', 'could', 'be', 'from', 'with',
  'this', 'that', 'ok', 'look', 'looks', 'too', 'so', 'before', 'after', 'about', 'rule', 'rules']);
const findWords = (t) => t.toLowerCase().replace(/[^a-z0-9]+/g, ' ').split(' ').filter((w) => w && !FIND_STOP.has(w));
// A query word matches a rule word that is the same, or that one starts with the other (4+ letters): "branch" finds
// "branching", "tests" finds "test".
const wordHit = (q, w) => q === w || (q.length >= 4 && w.length >= 4 && (w.startsWith(q) || q.startsWith(w)));

/**
 * Find rules by ID or by words, across the rule modules in rules/. An exact ID returns that rule alone. Otherwise
 * each rule scores 3 per query word in its ID, 2 in its title or tags, and 1 when its own text holds the word.
 *
 * Args:
 *     ctx: { kit, query, limit }
 *
 * Returns:
 *     [{ id, title, module, score }] best first, at most `limit` (default 5)
 */
export function findRules({ kit, query, limit = 5 }) {
  const dir = path.join(kit, 'rules');
  const rules = fs.readdirSync(dir).filter((n) => n.endsWith('.md')).flatMap((n) => {
    const { meta, body } = parseModule(fs.readFileSync(path.join(dir, n), 'utf8'));
    const lines = body.split('\n');
    const hs = headings(body);
    return hs.map((h, i) => ({ id: h.id, title: h.title, module: meta.id, tags: (meta.tags[h.id] || []).join(' '),
      text: lines.slice(h.line, i + 1 < hs.length ? hs[i + 1].line - 1 : lines.length).join(' ') }));
  });
  const exact = rules.find((r) => r.id === query.trim().replace(/^rule:/, ''));
  if (exact) return [{ id: exact.id, title: exact.title, module: exact.module, score: Infinity }];
  const qs = findWords(query);
  return rules.map((r) => {
    const idw = r.id.split('-'), tw = findWords(`${r.title} ${r.tags}`), bw = findWords(r.text);
    const score = qs.reduce((s, q) => s + (idw.some((w) => wordHit(q, w)) ? 3 : 0) + (tw.some((w) => wordHit(q, w)) ? 2 : 0)
      + (bw.some((w) => wordHit(q, w)) ? 1 : 0), 0);
    return { id: r.id, title: r.title, module: r.module, score };
  }).filter((r) => r.score > 0).sort((a, b) => b.score - a.score).slice(0, limit);
}

// Weekly #2: the folders whose .md files Claude Code loads as skills or commands, where a ! directive runs a shell command.
const SKILL_SHELL_DIRS = ['.claude/skills', '.claude/commands', '.agents/skills', '.agents/commands'];

/**
 * Weekly #2, #11 (v1.56.0): the @path import scan and the skill-shell scan of a Markdown file. Imports come from one
 * line-by-line CommonMark pass: front matter, fenced blocks (backtick or tilde, up to 3 spaces in, closed by a run at
 * least as long), indented code (4 spaces or a tab, not inside a paragraph), HTML comments and code spans (closed by a
 * run of the same length) import nothing. A skill-shell directive (a fence whose info string starts with !, or a !
 * right before backtick text, which may span lines) is looked for in the whole, unchanged text: it is not known which
 * of those regions Claude Code skips, so none of them hides one, and prose that only looks like one is named too.
 *
 * Args:
 *     text: the Markdown text
 *
 * Returns:
 *     { imports: [path, with any #anchor dropped], bang: whether a skill-shell directive is in it }
 */
export function scanMarkdown(text) {
  const whole = lf(text ?? '');
  const lines = whole.split('\n');
  const imports = [];
  const bang = /^[ \t]*(?:`{3,}|~{3,})[ \t]*!/m.test(whole) || /!`[^`]+`/.test(whole);
  let i = 0;
  if (lines[0] === '---') { const end = lines.indexOf('---', 1); if (end > 0) i = end + 1; }
  let fence = null;
  let comment = false;
  let para = false;
  for (; i < lines.length; i++) {
    const line = lines[i];
    if (fence) {
      const close = /^ {0,3}(`{3,}|~{3,})[ \t]*$/.exec(line);
      if (close && close[1][0] === fence.ch && close[1].length >= fence.len) fence = null;
      continue;
    }
    if (!comment) {
      if (/^[ \t]*$/.test(line)) { para = false; continue; }
      if (!para && /^(?: {4}|\t)/.test(line)) continue;
      const open = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line);
      // A backtick fence's info string holds no backtick; with one, the line is inline code, not a fence.
      if (open && !(open[1][0] === '`' && open[2].includes('`'))) {
        fence = { ch: open[1][0], len: open[1].length };
        para = false;
        continue;
      }
    }
    let j = 0;
    while (j < line.length) {
      if (comment) {
        const end = line.indexOf('-->', j);
        if (end < 0) { j = line.length; break; }
        comment = false;
        j = end + 3;
        continue;
      }
      if (line.startsWith('<!--', j)) { comment = true; j += 4; continue; }
      const c = line[j];
      if (c === '\\') { j += 2; continue; }
      if (c === '`') {
        let n = 1;
        while (line[j + n] === '`') n += 1;
        let k = j + n;
        let close = -1;
        while (k < line.length) {
          if (line[k] !== '`') { k += 1; continue; }
          let m = 1;
          while (line[k + m] === '`') m += 1;
          if (m === n) { close = k; break; }
          k += m;
        }
        if (close < 0) { j += n; continue; }
        j = close + n;
        continue;
      }
      if (c === '@' && (j === 0 || /\s/.test(line[j - 1]))) {
        const m = /^@((?:\\ |[^\s#])+)(?:#\S*)?/.exec(line.slice(j));
        if (m) { imports.push(m[1].replace(/\\ /g, ' ')); j += m[0].length; continue; }
      }
      j += 1;
    }
    para = true;
  }
  return { imports, bang };
}

/**
 * Measure what Claude Code loads for a project at session start: CLAUDE.md, its @imports, and rules with no
 * paths field. Follows the memory docs: imports nest up to four hops, a path ends at the first unescaped space,
 * and imports inside code spans or fenced blocks are skipped.
 *
 * Args:
 *     ctx: { projectDir }
 *
 * Returns:
 *     { files: [{ file, bytes }], total, unresolved: [{ from, import }] }
 */
export function measure({ projectDir }) {
  const root = path.resolve(projectDir);
  const files = [], unresolved = [], seen = new Set();
  const rel = (p) => toPosix(path.relative(root, p));
  const load = (file, depth) => {
    if (seen.has(file)) return;
    seen.add(file);
    const text = fs.readFileSync(file, 'utf8');
    files.push({ file: rel(file), bytes: Buffer.byteLength(text) });
    if (depth >= 4) return;
    for (const name of scanMarkdown(text).imports) {
      const target = name.startsWith('~/') ? path.join(os.homedir(), name.slice(2)) : path.resolve(path.dirname(file), name);
      if (fs.existsSync(target) && fs.statSync(target).isFile()) load(target, depth + 1);
      else unresolved.push({ from: rel(file), import: name });
    }
  };
  for (const start of ['CLAUDE.md', '.claude/CLAUDE.md', 'CLAUDE.local.md']) {
    const p = path.join(root, start);
    if (fs.existsSync(p)) load(p, 0);
  }
  for (const p of walkSafe(path.join(root, '.claude', 'rules'), new Set(), root).filter((f) => f.endsWith('.md'))) {
    const front = lf(fs.readFileSync(p, 'utf8')).match(/^---\n([\s\S]*?)\n---/);
    if (!(front && /^paths:/m.test(front[1]))) load(p, 0);
  }
  // Weekly #2: the skill and command files that would run a shell command when loaded, by the same scan.
  const skillShell = [];
  for (const base of SKILL_SHELL_DIRS) {
    for (const f of walkSafe(path.join(root, ...base.split('/')), new Set(), root)) {
      if (/\.md$/i.test(f) && scanMarkdown(fs.readFileSync(f, 'utf8')).bang) skillShell.push(rel(f));
    }
  }
  return { files, total: files.reduce((s, f) => s + f.bytes, 0), unresolved, skillShell: skillShell.sort() };
}

/**
 * The skill cases a repo's own files point to (rule:kit-standards item 8), so the session-start question offers a
 * list to confirm. Signals are files at the repo root only: cheap, and never a guess from reading code.
 */
function suggestCases(projectDir) {
  const read = (f) => { try { return fs.readFileSync(path.join(projectDir, f), 'utf8'); } catch { return ''; } };
  const pkg = read('package.json');
  const py = ['requirements.txt', 'pyproject.toml', 'environment.yml', 'setup.cfg'].map(read).join('\n');
  const out = [];
  if (/"(svelte|@sveltejs\/kit|react|react-dom|vue|next|astro|solid-js)"/.test(pkg)) out.push('ui-design', 'ui-review');
  if (pkg || py) out.push('feature-build', 'debugging', 'review');
  if (pkg) out.push('security');
  if (['wrangler.toml', 'wrangler.json', 'wrangler.jsonc'].some((f) => fs.existsSync(path.join(projectDir, f)))) out.push('cloudflare');
  if (/\b(torch|transformers|datasets|tensorflow|scikit-learn|sklearn|huggingface)/i.test(py)) out.push('ml-data');
  if (/\b(apache-airflow|airflow|dbt-core|dbt)\b/i.test(py)) out.push('data-pipelines');
  if (fs.existsSync(projectDir) && fs.readdirSync(projectDir).some((f) => f.endsWith('.postman_collection.json'))) out.push('api');
  return out;
}

/** Whether a plugin is on for a project: the nearest settings file that names it wins, as in Claude Code. */
function pluginEnabled(projectDir, home, plugin) {
  for (const f of [path.join(projectDir, '.claude', 'settings.local.json'), path.join(projectDir, '.claude', 'settings.json'), path.join(home, 'settings.json')]) {
    try { const v = (JSON.parse(fs.readFileSync(f, 'utf8')).enabledPlugins || {})[plugin]; if (typeof v === 'boolean') return v; } catch { /* no file */ }
  }
  return false;
}

/** A skill's listing line as Claude Code shows it: "name: description" (a folded or literal description joined by spaces). */
function skillListing(file, prefix) {
  const front = (fs.readFileSync(file, 'utf8').replace(/\r\n/g, '\n').match(/^---\n([\s\S]*?)\n---/) || [])[1] || '';
  const name = ((front.match(/^name:\s*(.+)$/m) || [])[1] || path.basename(path.dirname(file))).trim().replace(/^["']|["']$/g, '');
  const m = front.match(/^description:[ \t]*(.*)$/m);
  let desc = m ? m[1].trim() : '';
  if (/^[>|][-+]?$/.test(desc)) {
    const after = front.slice(front.indexOf(m[0]) + m[0].length).split('\n').slice(1);
    const body = [];
    for (const line of after) { if (/^\s+\S/.test(line)) body.push(line.trim()); else if (line.trim()) break; }
    desc = body.join(' ');
  }
  desc = desc.replace(/^["']|["']$/g, '');
  return Buffer.byteLength(`${prefix}${name}: ${desc}`);
}

// K232: an agent is listed as its name and description, then the tools it may use (all of them when none are named).
function agentListing(file, prefix) {
  const front = (fs.readFileSync(file, 'utf8').replace(/\r\n/g, '\n').match(/^---\n([\s\S]*?)\n---/) || [])[1] || '';
  const tools = ((front.match(/^tools:[ \t]*(.+)$/m) || [])[1] || '*').trim();
  return skillListing(file, prefix) + Buffer.byteLength(` (Tools: ${tools})`);
}

// The startup diet (#34): a byte target the start load is measured against, off unless KIT_STARTUP_DIET asks. It
// accounts only: no stage cuts or deletes a file. Stage 2 is under the Standby-B floor, so it needs a RULER result
// (k >= 3, minQDelta >= 0, 3 model families); without one it stays at stage 1.
const DIET_TARGET = { off: 43478, stage1: 7653, stage2: 1945 };
const DIET_LATCH = 'diet34-rollback.json';
const DIET_LATCH_MAX = 4096;

// Only no file, or a small plain file saying active: false, is not latched.
function dietLatched(commonDir) {
  if (typeof commonDir !== 'string' || !commonDir.trim()) return true;
  const file = path.join(commonDir, DIET_LATCH);
  try {
    const st = fs.lstatSync(file);
    if (!st.isFile() || st.size > DIET_LATCH_MAX) return true;
    const rec = JSON.parse(fs.readFileSync(file, 'utf8'));
    return !rec || rec.active !== false;
  } catch (e) {
    return e.code !== 'ENOENT';
  }
}

// The git common folder read from disk, with no git run: a worktree's .git file leads to it through commondir.
function commonDirOf(start) {
  for (let dir = path.resolve(start); ; dir = path.dirname(dir)) {
    const dot = path.join(dir, '.git');
    const st = fs.statSync(dot, { throwIfNoEntry: false });
    if (st?.isDirectory()) return dot;
    if (st?.isFile()) {
      const m = /^gitdir:\s*(.+)$/m.exec(fs.readFileSync(dot, 'utf8'));
      if (!m) return null;
      const gitDir = path.resolve(dir, m[1].trim());
      const up = path.join(gitDir, 'commondir');
      return fs.existsSync(up) ? path.resolve(gitDir, fs.readFileSync(up, 'utf8').trim()) : gitDir;
    }
    if (path.dirname(dir) === dir) return null;
  }
}

/**
 * The startup diet in force.
 *
 * Args:
 *     ctx: { env, commonDir, ruler: { k, minQDelta, families } }
 *
 * Returns:
 *     { mode: 'off' | 'stage1' | 'stage2', targetBytes, latched }
 */
export function resolveStartupDiet({ env = process.env, commonDir = null, ruler = null } = {}) {
  const asked = ['stage1', 'stage2'].includes(env.KIT_STARTUP_DIET) ? env.KIT_STARTUP_DIET : 'off';
  const latched = dietLatched(commonDir);
  const ruled = Boolean(ruler && Number.isFinite(ruler.k) && ruler.k >= 3 && Number.isFinite(ruler.minQDelta) && ruler.minQDelta >= 0 && Number.isFinite(ruler.families) && ruler.families >= 3);
  const mode = latched ? 'off' : asked === 'stage2' && !ruled ? 'stage1' : asked;
  return { mode, targetBytes: DIET_TARGET[mode], latched };
}

/**
 * Measure what really loads before a session's first message (rule:kit-standards item 14): the project's own
 * start load (measure), the memory index, the global CLAUDE.md and its imports, and the listing line of every
 * user skill and every skill of a plugin enabled for this project. Plugins the desktop app delivers from an
 * organization's catalog are not on disk here and are not counted.
 *
 * Args:
 *     ctx: { projectDir, home, hookText, commonDir }: hookText is the start-up hook's text, counted as sent (K232);
 *         commonDir is the git common folder the diet latch is read from, the project's own when not named
 *
 * Returns:
 *     { parts: { project, memoryIndex, globalClaude, userSkills, plugins, agents, startHook }, total,
 *       diet: { mode, targetBytes, latched, overBudgetBytes } }
 */
export function measureReal({ projectDir, home, hookText = '', commonDir = commonDirOf(projectDir) }) {
  const size = (p) => (fs.existsSync(p) ? fs.statSync(p).size : 0);
  const skillFiles = (root) => walk(root).filter((f) => path.basename(f) === 'SKILL.md');
  const homeLoad = fs.existsSync(path.join(home, 'CLAUDE.md')) ? measure({ projectDir: home }).files.filter((f) => !f.file.startsWith('.claude/')) : [];
  const parts = {
    project: measure({ projectDir }).total,
    memoryIndex: size(path.join(home, 'projects', projectSlug(projectDir), 'memory', 'MEMORY.md')),
    globalClaude: homeLoad.reduce((s, f) => s + f.bytes, 0),
    userSkills: skillFiles(path.join(home, 'skills')).reduce((s, f) => s + skillListing(f, ''), 0),
    plugins: 0,
    agents: [path.join(home, 'agents'), path.join(projectDir, '.claude', 'agents')]
      .flatMap((d) => (fs.existsSync(d) ? fs.readdirSync(d).filter((n) => n.endsWith('.md')).map((n) => path.join(d, n)) : []))
      .reduce((s, f) => s + agentListing(f, ''), 0),
    startHook: Buffer.byteLength(String(hookText || '')),
  };
  let installed = {};
  try { installed = JSON.parse(fs.readFileSync(path.join(home, 'plugins', 'installed_plugins.json'), 'utf8')).plugins || {}; } catch { /* none */ }
  for (const [key, entries] of Object.entries(installed)) {
    if (!pluginEnabled(projectDir, home, key)) continue;
    const entry = [...entries].sort((a, b) => String(b.lastUpdated).localeCompare(String(a.lastUpdated)))[0];
    if (!entry || !fs.existsSync(entry.installPath)) continue;
    const prefix = key.split('@')[0] + ':';
    parts.plugins += skillFiles(path.join(entry.installPath, 'skills')).reduce((s, f) => s + skillListing(f, prefix), 0);
    const agentDir = path.join(entry.installPath, 'agents');
    if (fs.existsSync(agentDir)) parts.agents += fs.readdirSync(agentDir).filter((n) => n.endsWith('.md')).reduce((s, n) => s + agentListing(path.join(agentDir, n), prefix), 0);
  }
  const total = Object.values(parts).reduce((a, b) => a + b, 0);
  const diet = resolveStartupDiet({ commonDir });
  return { parts, total, diet: { ...diet, overBudgetBytes: Math.max(0, total - diet.targetBytes) } };
}

/**
 * A thread's probe folders, kept in one ledger so its closeout removes them with no ask (the owner, 2026-11-12: "folded in
 * and a part of the cleanup process"). A session deletes what it made (AGENTS non-negotiable 7); the ledger is how it
 * knows what it made. A folder kept for later use carries its reason; one not in the ledger is a stray, listed.
 *
 * Args:
 *     root: the probe folder (KIT_PROBE_ROOT, else <home folder>/kit-probes)
 *     home: the Claude config folder, whose guard records go with their folder
 *     cmd: new | keep | clean
 *     thread, label: who makes a folder, and a short name for it (new); whose folders go (clean)
 *     path, reason: the folder kept and why (keep)
 *     trash: moves one path to the bin (the Recycle Bin on Windows, else <root>/.trash)
 *
 * Returns:
 *     { path } for new; { text } for keep and clean
 */
export function scratch({ root, home, cmd, thread, label, path: target, reason, trash = toBin }) {
  const file = path.join(root, '.ledger.json');
  let ledgerData = { entries: [] };
  try { ledgerData = JSON.parse(fs.readFileSync(file, 'utf8')); } catch { /* a first folder */ }
  if (!Array.isArray(ledgerData.entries)) ledgerData.entries = [];
  const save = () => { fs.mkdirSync(root, { recursive: true }); fs.writeFileSync(file, JSON.stringify(ledgerData, null, 2) + '\n'); };
  const real = (p) => { try { return fs.realpathSync.native(p); } catch { return path.resolve(p); } };
  // Only a folder directly in the probe folder, by its real path: a ledger line is data a tool could write.
  const inRoot = (p) => path.dirname(real(p)).toLowerCase() === real(root).toLowerCase();
  if (cmd === 'new') {
    if (!/^[A-Za-z0-9._/-]{1,80}$/.test(String(thread || '')) || !/^[a-z0-9-]{1,40}$/.test(String(label || ''))) throw new Error('scratch new: a plain thread name and a lower-case label');
    fs.mkdirSync(root, { recursive: true });
    // A probe folder is recorded in the ledger, not a run's temp folder, so it is made here, never by mkdtemp.
    const made = path.join(root, `${label}-${crypto.randomBytes(4).toString('hex')}`);
    fs.mkdirSync(made);
    ledgerData.entries.push({ path: made, thread, label, created: new Date().toISOString() });
    save();
    return { path: made };
  }
  if (cmd === 'keep') {
    const e = ledgerData.entries.find((x) => real(x.path) === real(String(target)));
    if (!e || !String(reason || '').trim()) throw new Error('scratch keep: a folder in the ledger, and why it is kept');
    e.keep = String(reason).trim();
    save();
    return { text: `kept: ${e.path} (${e.keep})` };
  }
  if (cmd !== 'clean') throw new Error('scratch: new, keep or clean');
  const lines = [];
  const left = [];
  for (const e of ledgerData.entries) {
    if (e.thread !== thread) { left.push(e); continue; }
    if (e.keep) { lines.push(`kept: ${e.label} at ${e.path} (${e.keep})`); left.push(e); continue; }
    if (!inRoot(e.path)) { lines.push(`refused: ${e.path} is outside the probe folder, so it is left as it is`); continue; }
    // A move that fails (another drive, a locked file) keeps the folder's ledger line and says so; the rest go on.
    let failed = false;
    for (const p of [e.path, guardDir(home, e.path)]) {
      if (!fs.existsSync(p)) continue;
      try { trash(p, root); lines.push(`removed: ${p}`); } catch (err) { failed = true; lines.push(`not removed: ${p} (${String(err && err.message).split('\n')[0]})`); }
    }
    if (failed) left.push(e);
  }
  ledgerData.entries = left;
  save();
  // Strays: folders in the probe folder no ledger line names, a few days old, listed for the owner's one tap.
  const named = new Set(ledgerData.entries.map((e) => real(e.path).toLowerCase()));
  for (const d of fs.readdirSync(root, { withFileTypes: true })) {
    if (!d.isDirectory() || d.name.startsWith('.')) continue;
    const p = path.join(root, d.name);
    if (!named.has(real(p).toLowerCase()) && Date.now() - fs.statSync(p).mtimeMs > 3 * 86400e3) lines.push(`stray (no ledger line, over 3 days old): ${p}`);
  }
  return { text: lines.join('\n') || 'nothing to clean' };
}

// The bin: on Windows the Recycle Bin, so the owner can take a folder back until it is emptied; elsewhere a .trash
// folder inside the probe folder.
function toBin(p, root) {
  if (process.platform === 'win32') {
    const ps = "Add-Type -AssemblyName Microsoft.VisualBasic; [Microsoft.VisualBasic.FileIO.FileSystem]::DeleteDirectory($env:KIT_BIN_PATH, 'OnlyErrorDialogs', 'SendToRecycleBin')";
    // By its full path: a bare name is looked for in the current folder first on Windows (the 1.28.0 sweep).
    const shell = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
    const r = spawnSync(shell, ['-NoProfile', '-NonInteractive', '-Command', ps], { encoding: 'utf8', env: { ...process.env, KIT_BIN_PATH: p } });
    if (r.status !== 0) throw new Error(`scratch: could not move ${p} to the Recycle Bin`);
    return;
  }
  const bin = path.join(root, '.trash', new Date().toISOString().slice(0, 10));
  fs.mkdirSync(bin, { recursive: true });
  fs.renameSync(p, path.join(bin, `${path.basename(p)}-${Date.now()}`));
}

// K315 (build 24): one line per template slot a project file still holds after install, naming the file (relative to the
// project) and the slot. The list is slotsIn's, in user/skills/pre-pr-sweep/slots.mjs, which the sweep brief writer reads too.
function unfilledSlotLines(ctx) {
  const lines = [];
  for (const e of plan(ctx).entries) {
    // The .agents/skills mirror is the kit's own skill text, slot examples and slot lists included: nothing to fill.
    if (e.key.startsWith('memory/') || e.key.startsWith('.agents/skills/')) continue;
    let text;
    try { text = fs.readFileSync(e.dest, 'utf8'); } catch { continue; }
    for (const slot of slotsIn(text)) lines.push(`    unfilled slot in ${e.key}: ${slot}`);
  }
  return lines;
}

// Intake #173: warn when --unreleased targets the global ~/.claude folder without KIT_CLAUDE_HOME/CLAUDE_CONFIG_DIR isolation.
export function unreleasedGlobalHomeWarning({ home, env = process.env, unreleased = false, userHome = os.homedir() } = {}) {
  if (!unreleased) return null;
  const isolated = Boolean(env && (env.KIT_CLAUDE_HOME || env.CLAUDE_CONFIG_DIR));
  const globalHome = path.join(userHome, '.claude');
  const targetsGlobal = !home || sameCanonicalPath(home, globalHome);
  if (isolated && !targetsGlobal) return null;
  return `Warning: --unreleased is targeting the global Claude folder (${toPosix(home || globalHome)}) without KIT_CLAUDE_HOME/CLAUDE_CONFIG_DIR isolation. Set both KIT_CLAUDE_HOME and CLAUDE_CONFIG_DIR to a scratch folder for probes so stale kit-guard records are not left in ~/.claude.`;
}

function main(argv) {
  let kit = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
  // The Claude config folder: CLAUDE_CONFIG_DIR when a second one is in use, else ~/.claude.
  const home = process.env.KIT_CLAUDE_HOME || process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), '.claude');
  // Run from the installed copy (kit-tools/kit.mjs), the kit folder is the one the install record names.
  if (!fs.existsSync(path.join(kit, 'VERSION'))) kit = readStamp(path.join(kit, STAMP_USER)).kitDir || kit;
  // repair is install user run again; with no kit folder left there is nothing to copy from.
  const repairing = argv[0] === 'repair';
  const [cmd, target, arg] = repairing ? ['install', 'user'] : argv;
  if (cmd === 'install' || repairing) {
    const problem = nodeFloorProblem();
    if (problem) {
      console.error(problem);
      process.exitCode = 1;
      return;
    }
  }
  if (cmd === 'uninstall') {
    // It takes the guards off, so it is the owner's own act, held like --accept-host below.
    // #214: the registry adds markers to the core floor; a tampered registry refuses the uninstall (fail closed).
    let agentEnv;
    try { agentEnv = releaseCopyAgentEnv(kit); } catch (e) {
      console.error(`uninstall: ${e.message}`);
      process.exitCode = 1;
      return;
    }
    if (agentEnv.some((k) => process.env[k]) || !process.stdin.isTTY || !process.stdout.isTTY) {
      console.error('uninstall is the owner\'s, typed in their own terminal: this is a tool\'s shell or has no terminal, so nothing was removed.');
      process.exitCode = 1;
      return;
    }
    const r = uninstall({ home });
    console.log(`uninstall: removed ${r.removed.length} kit file(s) from ${toPosix(home)}`);
    for (const f of r.kept) console.log(`    kept (changed since install): ${f}`);
    return;
  }
  const dryRun = argv.includes('--dry-run');
  const force = argv.includes('--force');
  const overlay = argv.includes('--overlay');
  const strict = argv.includes('--strict');
  const setModel = argv.includes('--set-model');
  const mergedAt = argv.indexOf('--merged');
  const merged = mergedAt >= 0 ? String(argv[mergedAt + 1] || '').split(',').map((s) => s.trim()).filter(Boolean) : [];
  const acceptAt = argv.indexOf('--accept-host');
  const acceptHost = acceptAt >= 0 ? String(argv[acceptAt + 1] || '').split(',').map((s) => s.trim()).filter(Boolean) : [];
  const withAt = argv.indexOf('--with-templates');
  const withTemplates = withAt >= 0 ? String(argv[withAt + 1] || '').split(',').map((s) => s.trim()).filter(Boolean) : [];
  // Accepting a changed host file or folder list lifts a hold the kit set on it, so it is the owner's own act, in
  // their own terminal: a shell an AI tool started carries its marker, and is refused here whatever the command's
  // spelling was (the review of the recorded folder list: a guard that matches the flag's text can be spelled round).
  // A marker is an environment value a program can clear before it starts this one, so a terminal is asked for too:
  // a tool's shell gives its commands a pipe, never a terminal (the review of this check).
  let acceptMarkers = ACCEPT_HOST_TOOL_FLOOR;
  if (acceptAt >= 0) {
    // #214: the registry's toolMarkers add to the two it always checked; a tampered registry refuses (fail closed).
    try { acceptMarkers = acceptHostMarkers(kit); } catch (e) {
      console.error(`install: ${e.message}`);
      process.exitCode = 1;
      return;
    }
  }
  if (acceptAt >= 0 && (acceptMarkers.some((k) => process.env[k]) || !process.stdin.isTTY)) {
    console.error('install: --accept-host is the owner\'s, typed in their own terminal: this is a tool\'s shell or has no terminal, so nothing was accepted or installed.');
    process.exitCode = 1;
    return;
  }
  const projectDir = target === 'project' ? arg : undefined;
  if (cmd === 'install') {
    // E24 C: the kit installs only from the release copy on the owner's PC; a cloud VM has neither.
    if (process.env.CLAUDE_CODE_REMOTE === 'true') {
      console.error('Install refused: installs run on the owner\'s PC, from the release copy. A cloud thread runs the worker jobs only.');
      process.exitCode = 1;
      return;
    }
    const fromSource = argv.includes('--from-source');
    const unreleasedFlag = argv.includes('--unreleased');
    const rcGuard = checkReleaseCopy({ kit, home, target, fromSource, unreleased: unreleasedFlag, repairing });
    if (rcGuard.blocked) {
      console.error(['Install refused: this kit folder failed the release-copy guard.', ...rcGuard.reasons.map((p) => '    ' + p),
        '    Fix: install from a dedicated release copy (git config kit.role release) or run with --from-source in your own terminal.'].join('\n'));
      process.exitCode = 1;
      return;
    }
    if (rcGuard.wouldBlock && rcGuard.shadow) {
      console.error(`SHADOW (release-copy guard): ${rcGuard.signals.join(', ')} - ${rcGuard.reasons.join(' ')}`);
    }
    // Installs run only from a release, or by name for a throwaway test (the owner, 2026-11-02).
    const rel = releaseState(kit);
    if (rel.problems.length && !unreleasedFlag) {
      console.error(['Install refused: this kit folder is not a release.', ...rel.problems.map((p) => '    ' + p),
        `    Fix: commit or drop any changes above, then check out the newest release tag (${releaseCheckout(kit, newestTag(kit))}), or add --unreleased for a throwaway test install.`].join('\n'));
      process.exitCode = 1;
      return;
    }
    const scratchHomeWarn = unreleasedGlobalHomeWarning({ home, env: process.env, unreleased: unreleasedFlag });
    if (scratchHomeWarn) console.error(scratchHomeWarn);
    const release = { release: !rel.problems.length, describe: rel.describe, dirty: rel.dirty, tree: rel.tree };
    const r = install({ kit, home, target, projectDir, dryRun, force, overlay, merged, release, acceptHost, withTemplates, setModel });
    console.log(`${dryRun ? '[dry run] ' : ''}Kit ${r.version} -> ${target}${projectDir ? ' ' + projectDir : ` (Claude config folder: ${toPosix(home)})`}`);
    if (!release.release) console.log(`    Unreleased build ${rel.describe || 'with no git history'} (--unreleased): for a throwaway test install only. Status shows it as unreleased.`);
    for (const f of r.hostOwned) console.log(`    host-owned: ${f} (the kit's CLAUDE.md is in CLAUDE.local.md)`);
    if (target === 'user' && !r.ownerProfile.found) console.log(`    no owner profile at ${toPosix(r.ownerProfile.path)}: the Owner Context in CLAUDE.md lists the name only. Write your lines there (owner-profile.example.md shows the shape), then install user again.`);
    console.log(`    created: ${r.created.length}, updated: ${r.updated.length}, merged: ${(r.threeWayMerged || []).length}, replaced: ${r.replaced.length}, retired: ${r.retired.length}, skipped: ${r.skipped.length}`);
    for (const f of r.merged) console.log(`    recorded as merged by hand: ${f}`);
    for (const f of r.threeWayMerged || []) console.log(`    ${dryRun ? "would merge" : "merged"} with your edits: ${f} (your lines and the kit's changes, line by line${dryRun ? "" : "; your copy is in the backup folder"})`);
    for (const f of r.replaced) console.log(`    replaced ${f}`);
    for (const f of r.kept || []) console.log(`    kept ${f} (tombstones are never rewritten by install)`);
    for (const f of r.retired) console.log(`    retired ${f} (a copy is in the backup folder)`);
    // T13: say when the app templates were left out, and name a --with-templates value install does not know.
    for (const w of withTemplates.filter((x) => x !== 'web')) console.log(`    --with-templates ${w}: not a template set install knows (only web); nothing added for it`);
    if (target === 'project' && !withTemplates.includes('web') && !showsUi(projectDir) && !APP_TEMPLATES.some((t) => fs.existsSync(path.join(projectDir, t)))) console.log('    app templates left out: no UI found; add --with-templates web to install them');
    if (r.backupDir && !dryRun) console.log(`    old copies kept in ${r.backupDir}`);
    for (const s of r.skipped) console.log(`    skipped ${s.file}: ${s.reason}`);
    // K295: with --strict, a skip the owner has not merged ends the run as a failure, named.
    try { assertZeroUnmergedSkips(r, { strict }); } catch (e) { console.error(`    ${e.message}`); process.exitCode = 1; }
    if (target === 'project') for (const l of unfilledSlotLines({ kit, home, target, projectDir, withTemplates })) console.log(l);
    if (target === 'project' && !dryRun) for (const l of doubleRunLines(projectDir)) console.log(`    ${l}`);
    // T14: install is finished only when every part is present and wired. The kit's own copy runs, never the project's.
    const use = useCheck(kit, projectDir, home);
    if (target === 'project' && !dryRun && use) {
      console.log(use.text);
      if (use.code !== 0) process.exitCode = 1;
    }
    // K61: the owner's steps to turn on merge on green, each read live and marked done or to do. Read only.
    if (!dryRun) {
      for (const l of renderMergeOnGreen(mergeOnGreen({ home, projectDir, gh: safeGh, protection: mainProtection }))) console.log(l);
    }
  } else if (cmd === 'fold-back') {
    const r = foldBack({ kit, home, target, projectDir });
    const name = target === 'user' ? 'user' : 'project-' + path.basename(path.resolve(projectDir)).replace(/[^A-Za-z0-9]+/g, '-');
    const out = path.join(kit, 'reports', `fold-back-${name}-${new Date().toISOString().slice(0, 10)}.md`);
    fs.mkdirSync(path.dirname(out), { recursive: true });
    fs.writeFileSync(out, r.report);
    console.log(`fold back: ${r.foldBack.length}, update: ${r.update.length}, conflict: ${r.conflict.length}, new: ${r.added.length}, missing: ${r.missing.length}`);
    console.log(`    report: ${out}`);
  } else if (cmd === 'bump') {
    console.log(`Kit is now ${bump({ kit, level: target, note: arg })}`);
  } else if (cmd === 'snapshot') {
    const r = snapshot({ kit, home });
    console.log(`Snapshot: ${r.plugins.length} plugin(s), ${r.skills.length} skill(s) -> ${toPosix(vendorRoot(kit, loadKit(kit).config))}; vendor-index.json written`);
    if (r.missing.length) console.log(`    not found on this machine: ${r.missing.join(', ')}`);
  } else if (cmd === 'vendor-index') {
    // T10: write the kit's index from the backup folder as it is, with no plugin cache needed.
    const vendor = vendorRoot(kit, loadKit(kit).config);
    if (!fs.existsSync(vendor)) throw new Error(`no backup folder at ${toPosix(vendor)}: clone the backups there first`);
    writeVendorIndex(kit, vendor);
    console.log(`vendor-index.json written from ${toPosix(vendor)}`);
  } else if (cmd === 'restore') {
    const r = restore({ kit, home, name: target });
    console.log(`restored: ${r.restored.join(', ') || 'none'}; kept (already there): ${r.kept.join(', ') || 'none'}`);
  } else if (cmd === 'measure' && argv.includes('--real')) {
    const dir = argv.slice(1).find((a) => a !== '--real' && a !== '--json') || process.cwd();
    // K232: the start-up hook's text is part of what loads; built here as the hook builds it for a fresh session.
    let hookText = '';
    try { hookText = startHookText({ kit, home, projectDir: dir }); } catch { /* counted as none */ }
    const r = measureReal({ projectDir: dir, home, hookText });
    if (argv.includes('--json')) { console.log(JSON.stringify({ ...r, cap: (loadKit(kit).config.caps || {}).realLoad || null })); return; }
    for (const [k, v] of Object.entries(r.parts)) console.log(`${String(v).padStart(8)}  ${k}`);
    console.log(`${String(r.total).padStart(8)}  loaded before the first message (cap ${(loadKit(kit).config.caps || {}).realLoad || 'none'}); desktop-app catalog plugins not counted`);
  } else if (cmd === 'measure') {
    const r = measure({ projectDir: target || path.join(kit, 'project') });
    for (const f of r.files) console.log(`${String(f.bytes).padStart(8)}  ${f.file}`);
    console.log(`${String(r.total).padStart(8)}  loaded at session start`);
    for (const u of r.unresolved) console.log(`    import not found: @${u.import} (in ${u.from})`);
  } else if (cmd === 'find') {
    const hits = findRules({ kit, query: argv.slice(1).join(' ') });
    for (const h of hits) console.log(`rule:${h.id}  ${h.title}  (${h.module})`);
    if (!hits.length) console.log('No rule matched. Try other words, or read project/standards/INDEX.md.');
  } else if (cmd === 'build' && target === 'plugin') {
    // K174, K179: node scripts/kit.mjs build plugin --out <dir> [--marketplace <file> --sha <plugin repo commit>] [--unreleased]
    const flag = (name) => { const i = argv.indexOf(name); return i >= 0 ? argv[i + 1] : undefined; };
    const out = flag('--out');
    if (!out) { console.error('build plugin: --out <dir> is needed'); process.exit(2); }
    const rel = releaseState(kit);
    const unreleased = argv.includes('--unreleased');
    if (rel.problems.length && !unreleased) {
      console.error(`build plugin refused: the kit folder is not a clean release, and a plugin is pinned to one:\n  ${rel.problems.join('\n  ')}\nCheck out the release tag, or pass --unreleased for a trial build.`);
      process.exit(1);
    }
    const version = fs.readFileSync(path.join(kit, 'VERSION'), 'utf8').trim();
    const head = spawnSync('git', ['-C', kit, ...NO_PROGRAMS, 'rev-parse', '-q', '--verify', 'HEAD^{commit}'], { encoding: 'utf8', cwd: SAFE_CWD }).stdout.trim();
    const release = rel.problems.length ? null : { tag: `v${version}`, commit: head };
    try {
      const market = flag('--marketplace') ? marketplaceJson({ version, tag: release && release.tag, sha: flag('--sha'), repo: loadKit(kit).config.pluginRepo }) : null;
      const r = buildPlugin({ kit, out, release });
      if (market) {
        fs.mkdirSync(path.dirname(path.resolve(flag('--marketplace'))), { recursive: true });
        fs.writeFileSync(path.resolve(flag('--marketplace')), `${JSON.stringify(market, null, 2)}\n`);
      }
      console.log(`build plugin: wrote ${r.files} file(s) to ${toPosix(path.resolve(out))} (${r.manifest} in the guard manifest)${release ? `, pinned to ${release.tag} at ${release.commit.slice(0, 12)}` : ', unreleased'}${market ? `; marketplace ${toPosix(path.resolve(flag('--marketplace')))}` : ''}`);
    } catch (e) {
      console.error(e.message);
      process.exit(1);
    }
  } else if (cmd === 'build') {
    const tree = checkRoot(kit);
    const fixed = fixedHomePaths({ kit: tree });
    if (fixed.length) {
      console.error(`build: ${fixed.length} line(s) name a file under a fixed ~/.claude path; name the tool and point to the start-up line ("Kit tools this session") instead (K206):`);
      for (const h of fixed) console.error(`  ${h.file}:${h.line}: ${h.text}`);
      process.exit(1);
    }
    const out = build({ kit: tree });
    for (const [rel, text] of out) {
      fs.mkdirSync(path.dirname(path.join(tree, rel)), { recursive: true });
      fs.writeFileSync(path.join(tree, rel), text);
    }
    // The .agents/skills mirror holds only what build wrote: a file left from a skill since removed goes.
    const mirror = path.join(tree, 'project', '.agents', 'skills');
    for (const f of walkSafe(mirror, new Set(), mirror)) {
      if (out.has(`project/.agents/skills/${toPosix(path.relative(mirror, f))}`)) continue;
      fs.rmSync(f);
      // Its folders go too, up to the mirror, once nothing is left in them.
      for (let d = path.dirname(f); d !== mirror && fs.existsSync(d) && !fs.readdirSync(d).length; d = path.dirname(d)) fs.rmdirSync(d);
    }
    console.log(`build: wrote ${out.size} file(s) from rules/; commit-msg hook: ${sourceHooks(kit)}`);
  } else if (cmd === 'forget') {
    const r = forget({ home, dir: target });
    console.log(r.removed.length ? `forget: removed ${r.removed.join(', ')}` : `forget: nothing removed: ${r.why}`);
    if (!r.removed.length) process.exitCode = 1;
  } else if (cmd === 'status') {
    const r = status({ kit, home, projectDir: target || process.cwd() });
    console.log(r.text);
    // #221-P1: advisory only; it never changes the exit code and never writes the owner's settings.
    for (const why of retentionPeriodFaults(home, { minDays: 180 })) console.log(`    note: ${why}`);
    process.exitCode = r.current ? 0 : 1;
  } else if (cmd === 'scratch') {
    // node scripts/kit.mjs scratch new <thread> <label> | keep <folder> "<why>" | clean <thread>
    const root = process.env.KIT_PROBE_ROOT || path.join(os.homedir(), 'kit-probes');
    try {
      const r = target === 'new' ? scratch({ root, home, cmd: 'new', thread: arg, label: argv[3] })
        : target === 'keep' ? scratch({ root, home, cmd: 'keep', path: arg, reason: argv[3] })
        : scratch({ root, home, cmd: target, thread: arg });
      console.log(r.path || r.text);
    } catch (e) {
      console.error(String(e.message));
      process.exitCode = 1;
    }
  } else if (cmd === 'scrub') {
    const includeIgnored = argv.includes('--include-ignored');
    const hits = scrub({ kit: checkRoot(kit), includeIgnored });
    for (const h of hits) console.log(`${h.file}:${h.line}  ${h.kind}`);
    console.log(hits.length ? `${hits.length} hit(s)` : 'Scrub clean');
    process.exitCode = hits.length ? 1 : 0;
  } else {
    console.log('Usage: node scripts/kit.mjs install user | install project <folder> [--dry-run] [--force] [--overlay] [--merged <file>,<file>] [--with-templates web] [--unreleased] [--strict] [--set-model]');
    console.log('       node scripts/kit.mjs repair | uninstall');
    console.log('       node scripts/kit.mjs fold-back user | fold-back project <folder>');
    console.log('       node scripts/kit.mjs bump major|minor|patch "<note>"');
    console.log('       node scripts/kit.mjs snapshot | restore <name>');
    console.log('       node scripts/kit.mjs build | measure [project folder] [--real [--json]] | find <words or rule ID>');
    console.log('       node scripts/kit.mjs status [project folder]');
    console.log('       node scripts/kit.mjs scrub [--include-ignored]');
    console.log('       node scripts/kit.mjs scratch new <thread> <label> | keep <folder> "<why>" | clean <thread>');
    process.exitCode = cmd ? 1 : 0;
  }
}

// Paths compared after links: run through a junction, the CLI must still run, not exit 0 having done nothing.
const realOf = (p) => { try { return fs.realpathSync(p); } catch { return path.resolve(p); } };
if (process.argv[1] && realOf(process.argv[1]) === realOf(fileURLToPath(import.meta.url))) main(process.argv.slice(2));
