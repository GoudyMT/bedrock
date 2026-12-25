// Tests for the install tail of scripts/kit.mjs that U9 owns (build V260): #200 self-host re-pin, #192 tombstones kept,
// #204 memory-hook-core and memory-adapters install wiring, and #214 the shared agent-marker registry in the install
// path and the release-copy guard. Fixtures are throwaway kit folders; the real kit tree is only read.

import { test } from './harness.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { spawnSync } from 'node:child_process';
import kitTemp from '../project/.claude/kit-temp.cjs';
import { install, guardDir, isGuarded, isUserTool, kitManifest, selfHostPinStart, selfHostRepin, tombstoneUpgradeCheck, readAgentMarkers, releaseCopyAgentEnv, acceptHostMarkers, checkReleaseCopy } from '../scripts/kit.mjs';
import { makeKit, copyKitCli, read } from './kit-helpers.mjs';

const require = createRequire(import.meta.url);
const launch = require('../user/kit-tools/kit-launch.cjs');
kitTemp.sessionRoot();

const REGISTRY = path.resolve('user/kit-tools/agent-markers.json');
const put = (dir, rel, text) => {
  fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
  fs.writeFileSync(path.join(dir, rel), text);
};
const git = (dir, ...a) => {
  const r = spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'commit.gpgsign=false', '-C', dir, ...a], { encoding: 'utf8' });
  assert.equal(r.status, 0, `git ${a.join(' ')}: ${r.stderr}`);
  return r.stdout.trim();
};
const commit = (dir) => { git(dir, 'add', '-A'); git(dir, 'commit', '-q', '--allow-empty', '-m', 'fixture'); };
const stampOf = (home) => JSON.parse(read(path.join(home, 'kit-install.json')));

// A kit folder that is also its own project (self-host): a git repo with a guarded hook in its project template, the
// launcher a guard record needs, and install user already run, so kit-install.json pins the folder as it stands.
function selfHost() {
  const ctx = makeKit();
  copyKitCli(ctx.kit);
  put(ctx.kit, 'project/.githooks/pre-commit', '#!/bin/sh\nexit 0\n');
  put(ctx.kit, '.gitignore', 'node_modules/\n');
  git(ctx.kit, 'init', '-q', '-b', 'main');
  commit(ctx.kit);
  install({ kit: ctx.kit, home: ctx.home, target: 'user' });
  return { ...ctx, project: { kit: ctx.kit, home: ctx.home, target: 'project', projectDir: ctx.kit } };
}

// why: guards rule:security-standards (#200): install project on the kit folder itself changes the files its pin hashes, and the pin is brought up to date
test('#200 self-host install project re-pins kit-install.json and the guard record to the folder as install left it', () => {
  const { kit, home, project } = selfHost();
  const pinned = stampOf(home).kitFingerprint;
  assert.equal(pinned, launch.kitFingerprint(kit), 'control: install user pinned the folder as it stood');
  const r = install(project);
  const after = launch.kitFingerprint(kit);
  assert.notEqual(after, pinned, 'install project changed what the pin hashes (the 1.51 upgrade-staleness)');
  assert.equal(stampOf(home).kitFingerprint, after, 'kit-install.json holds the fingerprint of the folder now');
  assert.deepEqual(r.skipped.filter((s) => s.file === 'kit-install.json'), [], 'no pin left behind');
  const rec = JSON.parse(read(path.join(guardDir(home, kit), 'record.json')));
  assert.equal(rec.kitFingerprint, after, 'the guard record holds it too');
  assert.deepEqual(fs.readdirSync(home).filter((n) => n.endsWith('.tmp')), [], 'the atomic write leaves no temp file');
  // A second run, with nothing to change, keeps the pin where it is.
  install(project);
  assert.equal(stampOf(home).kitFingerprint, launch.kitFingerprint(kit));
});

// why: guards rule:security-standards (#200): a pin that did not match at the start is never refreshed by install, and the owner is told the one command
test('#200 a tampered kit-install.json fails closed: the pin stays as it was, the record is refreshed, and the fix line is named', () => {
  const { kit, home, project } = selfHost();
  const file = path.join(home, 'kit-install.json');
  const doc = stampOf(home);
  doc.kitFingerprint = '0'.repeat(64);
  fs.writeFileSync(file, JSON.stringify(doc, null, 2) + '\n');
  const before = read(file);
  const r = install(project);
  assert.equal(read(file), before, 'the tampered pin is never rewritten');
  const held = r.skipped.filter((s) => s.file === 'kit-install.json');
  assert.equal(held.length, 1);
  assert.match(held[0].reason, /changed since install user pinned it/);
  assert.match(held[0].reason, /run: node scripts\/kit\.mjs install user/);
  const rec = JSON.parse(read(path.join(guardDir(home, kit), 'record.json')));
  assert.equal(rec.kitFingerprint, launch.kitFingerprint(kit), 'the record still follows the folder');
});

// why: guards rule:security-standards (#200): a pin of another kit folder (a worktree of the kit, a moved folder) is never taken as this one's
test('#200 a kit-install.json that pins another kit folder, or is a link, is left alone with the fix line', (t) => {
  const a = selfHost();
  const doc = stampOf(a.home);
  doc.kitDir = path.join(path.dirname(a.kit), 'some-other-kit').replace(/\\/g, '/');
  fs.writeFileSync(path.join(a.home, 'kit-install.json'), JSON.stringify(doc, null, 2) + '\n');
  const before = read(path.join(a.home, 'kit-install.json'));
  const r = install(a.project);
  assert.equal(read(path.join(a.home, 'kit-install.json')), before);
  assert.match(r.skipped.find((s) => s.file === 'kit-install.json').reason, /pins another kit folder.*run: node scripts\/kit\.mjs install user/);

  const b = selfHost();
  const real = path.join(b.home, 'kit-install.real.json');
  fs.renameSync(path.join(b.home, 'kit-install.json'), real);
  try { fs.symlinkSync(real, path.join(b.home, 'kit-install.json'), 'file'); } catch { fs.symlinkSync(path.dirname(real), path.join(b.home, 'kit-install.json'), 'junction'); }
  const rb = install(b.project);
  assert.equal(fs.lstatSync(path.join(b.home, 'kit-install.json')).isSymbolicLink(), true, 'the link is still a link');
  assert.match(rb.skipped.find((s) => s.file === 'kit-install.json').reason, /link or not a plain file.*run: node scripts\/kit\.mjs install user/);
});

// why: guards rule:security-standards (#200): a change in the kit folder during install that install did not write holds the pin
test('#200 a file changed during install outside what install wrote leaves the pin alone and names the path', () => {
  const { kit, home, project } = selfHost();
  const started = selfHostPinStart(project);
  assert.equal(started.pin.ok, true, 'control: the pin matched at the start');
  put(kit, 'scripts/injected.mjs', 'export const x = 1;\n');
  const before = read(path.join(home, 'kit-install.json'));
  const skipped = [];
  const out = selfHostRepin(project, started, ['_Working Standards.md'], skipped);
  assert.deepEqual(out, { recordRefreshed: false, pinRefreshed: false });
  assert.equal(read(path.join(home, 'kit-install.json')), before);
  assert.match(skipped[0].reason, /outside the files install wrote \(scripts\/injected\.mjs\).*run: node scripts\/kit\.mjs install user/);
  // The same change named as written by install is the expected kind.
  const ok = selfHostRepin(project, started, ['scripts/injected.mjs'], []);
  assert.equal(ok.pinRefreshed, true);
  assert.equal(stampOf(home).kitFingerprint, launch.kitFingerprint(kit));
});

// why: guards rule:security-standards (#200): the per-path manifest is the launcher's own fingerprint, for a clone and for a worktree of it
test('#200 kitManifest digests to exactly launch.kitFingerprint for a clone and for a linked worktree', () => {
  const { kit } = selfHost();
  const m = kitManifest(kit);
  assert.equal(m.digest, launch.kitFingerprint(kit));
  assert.ok(m.rows.has('VERSION') && [...m.rows.keys()].some((k) => k.startsWith('.git/')), 'the manifest names the kit files and the git parts');
  assert.equal([...m.rows.keys()].some((k) => k.startsWith('.claude/') || k.startsWith('.kit/')), false, '.claude and .kit are skipped as the launcher skips them');
  const wt = path.join(kitTemp.makeTemp('wt-'), 'tree');
  git(kit, 'worktree', 'add', '-q', '-b', 'wt-branch', wt);
  const w = kitManifest(wt);
  assert.equal(w.digest, launch.kitFingerprint(wt));
  assert.ok(w.rows.has('@gitdir') && w.rows.has('@common'), 'a worktree pins its own git folder and the shared one');
  const before = launch.kitFingerprint(kit);
  fs.mkdirSync(path.join(kit, 'node_modules'), { recursive: true });
  put(kit, 'node_modules/x.js', 'x\n');
  assert.equal(kitManifest(kit).digest, before, 'node_modules is skipped');
  assert.equal(launch.kitFingerprint(kit), before);
});

function tombProject() {
  const ctx = makeKit();
  git(ctx.proj, 'init', '-q', '-b', 'main');
  const mem = path.join(ctx.proj, '.git', 'kit-memory');
  put(mem, 'tombstones.jsonl', '{"row":1}\n');
  put(mem, 'tombstones.epoch.json', '{"count":1}\n');
  return { ...ctx, mem, guard: guardDir(ctx.home, ctx.proj) };
}

// why: guards rule:security-standards (#192): tombstones with their anchor are kept byte for byte, and install says so
test('#192 install project keeps the tombstone files as they are and reports them kept when their anchor is there', () => {
  const { kit, home, proj, mem, guard } = tombProject();
  put(guard, 'tombstones.anchor.json', '{"count":1,"digest":"x"}\n');
  const before = [read(path.join(mem, 'tombstones.jsonl')), read(path.join(mem, 'tombstones.epoch.json')), read(path.join(guard, 'tombstones.anchor.json'))];
  const r = install({ kit, home, target: 'project', projectDir: proj });
  assert.deepEqual(r.kept, ['kit-memory/tombstones.jsonl', 'kit-memory/tombstones.epoch.json']);
  assert.deepEqual([read(path.join(mem, 'tombstones.jsonl')), read(path.join(mem, 'tombstones.epoch.json')), read(path.join(guard, 'tombstones.anchor.json'))], before);
});

// why: guards rule:security-standards (#192): tombstones whose anchor is gone, or a half-finished tombstone write, stop the install before it writes anything
test('#192 install project stops with UPGRADE_REPAIR_REQUIRED, writing nothing, when the anchor is gone or a tombstone write was left unfinished', () => {
  const lost = tombProject();
  assert.throws(() => install({ kit: lost.kit, home: lost.home, target: 'project', projectDir: lost.proj }), (e) => e.code === 'UPGRADE_REPAIR_REQUIRED' && /no anchor/.test(e.message) && /--repair-anchors/.test(e.message));
  assert.equal(fs.existsSync(path.join(lost.proj, '.kit', 'kit-version.json')), false, 'nothing was installed');
  assert.equal(fs.existsSync(path.join(lost.proj, '_Working Standards.md')), false);

  const half = tombProject();
  put(half.guard, 'tombstones.anchor.json', '{"count":1,"digest":"x"}\n');
  put(half.guard, 'commit-intent.json', '{}\n');
  assert.throws(() => install({ kit: half.kit, home: half.home, target: 'project', projectDir: half.proj }), (e) => e.code === 'UPGRADE_REPAIR_REQUIRED' && /did not finish/.test(e.message));
  assert.equal(fs.existsSync(path.join(half.proj, '.kit', 'kit-version.json')), false);
  // The check itself reads and writes nothing.
  assert.deepEqual(tombstoneUpgradeCheck({ home: lost.home, projectDir: path.join(lost.proj, 'not-a-repo-yet') }), [], 'a folder that is no repository holds none');
});

// why: guards rule:security-standards (#192): a project with no tombstones installs as before, with no kept line
test('#192 a project with no tombstones installs as before and reports nothing kept', () => {
  const { kit, home, proj } = makeKit();
  git(proj, 'init', '-q', '-b', 'main');
  const r = install({ kit, home, target: 'project', projectDir: proj });
  assert.equal('kept' in r, false);
});

// why: guards rule:security-standards (#204): the memory hook core and its five adapters install as guard files in the Claude folder and never into a project
test('#204 install user lands memory-hook-core and the five memory adapters, puts a changed one back, and install project adds none', () => {
  const ADAPTERS = ['agy.mjs', 'claude.mjs', 'codex.mjs', 'generic.mjs', 't3.mjs'];
  assert.deepEqual(fs.readdirSync(path.resolve('user/kit-tools/memory-adapters')).sort(), ADAPTERS, 'the kit ships exactly the core and these five adapters');
  const { kit, home, proj } = makeKit();
  put(kit, 'user/kit-tools/memory-hook-core.mjs', read(path.resolve('user/kit-tools/memory-hook-core.mjs')));
  for (const a of ADAPTERS) put(kit, `user/kit-tools/memory-adapters/${a}`, read(path.resolve('user/kit-tools/memory-adapters', a)));
  install({ kit, home, target: 'user' });
  for (const rel of ['memory-hook-core.mjs', ...ADAPTERS.map((a) => `memory-adapters/${a}`)]) {
    assert.equal(read(path.join(home, 'kit-tools', rel)), read(path.join(kit, 'user/kit-tools', rel)), `${rel} is installed as the kit has it`);
    assert.equal(isUserTool(`kit-tools/${rel}`), true, `${rel} is a guard file in the Claude folder`);
  }
  const tampered = path.join(home, 'kit-tools/memory-adapters/codex.mjs');
  fs.writeFileSync(tampered, 'export default {};\n');
  const r = install({ kit, home, target: 'user' });
  assert.ok(r.replaced.includes('kit-tools/memory-adapters/codex.mjs'), 'a changed adapter is put back, never merged');
  assert.equal(read(tampered), read(path.join(kit, 'user/kit-tools/memory-adapters/codex.mjs')));
  assert.ok(r.backupDir && fs.existsSync(path.join(r.backupDir, 'kit-tools/memory-adapters/codex.mjs')), 'the changed copy went to the backup folder');
  install({ kit, home, target: 'project', projectDir: proj });
  assert.equal(fs.existsSync(path.join(proj, 'memory-hook-core.mjs')) || fs.existsSync(path.join(proj, '.claude', 'memory-hook-core.mjs')), false, 'a project gets none of them');
});

// why: guards rule:security-standards (#214): the marker registry reaches <project>/.claude/ on install project, is a guard file there and in the Claude folder, and a fixture kit without one installs as before
test('#214 install project puts agent-markers.json in .claude as a guarded raw copy, and a kit with no registry adds nothing', () => {
  const a = makeKit();
  put(a.kit, 'user/kit-tools/agent-markers.json', read(REGISTRY));
  const r = install({ kit: a.kit, home: a.home, target: 'project', projectDir: a.proj });
  assert.ok(r.created.includes('.claude/agent-markers.json'));
  assert.equal(read(path.join(a.proj, '.claude/agent-markers.json')), read(REGISTRY), 'a raw copy, never rendered');
  assert.equal(isGuarded('.claude/agent-markers.json'), true);
  assert.equal(isGuarded('.claude/other.json'), false);
  assert.equal(isUserTool('kit-tools/agent-markers.json'), true);
  assert.equal(isUserTool('kit-tools/other.json'), false);
  // A changed copy in the project is put back, as every guard file is.
  fs.writeFileSync(path.join(a.proj, '.claude/agent-markers.json'), '{"toolMarkers":[]}\n');
  const again = install({ kit: a.kit, home: a.home, target: 'project', projectDir: a.proj });
  assert.ok(again.replaced.includes('.claude/agent-markers.json'));
  assert.equal(read(path.join(a.proj, '.claude/agent-markers.json')), read(REGISTRY));
  // install user copies it into the Claude folder beside the tools that read it.
  install({ kit: a.kit, home: a.home, target: 'user' });
  assert.equal(read(path.join(a.home, 'kit-tools/agent-markers.json')), read(REGISTRY));

  const b = makeKit();
  const rb = install({ kit: b.kit, home: b.home, target: 'project', projectDir: b.proj });
  assert.equal(rb.created.includes('.claude/agent-markers.json'), false);
  assert.equal(fs.existsSync(path.join(b.proj, '.claude/agent-markers.json')), false);
});

function markerKit(files = {}) {
  const dir = kitTemp.makeTemp('markers-');
  for (const [rel, text] of Object.entries(files)) put(dir, rel, text);
  return dir;
}

// why: guards rule:security-standards (#214): the registry only adds to the core floor, and a missing file leaves exactly the floor
test('#214 readAgentMarkers adds to the core floor only: an absent registry returns null, the three lists come back in order', () => {
  assert.equal(readAgentMarkers(markerKit()), null, 'no file: the caller keeps its floor');
  assert.equal(readAgentMarkers(undefined), null);
  const real = readAgentMarkers(path.resolve('.'));
  assert.deepEqual(Object.keys(real), ['toolMarkers', 'sessionMarkers', 'ciMarkers']);
  const kit = markerKit({ 'user/kit-tools/agent-markers.json': read(REGISTRY) });
  const all = releaseCopyAgentEnv(kit);
  for (const k of ['CLAUDECODE', 'CLAUDE_CODE_SESSION_ID', 'AI_AGENT', 'ANTIGRAVITY_CONVERSATION_ID', 'GROK_SESSION_ID', 'CI', 'GITHUB_ACTIONS']) assert.ok(all.includes(k), `the floor keeps ${k}`);
  for (const k of ['CODEX_THREAD_ID', 'CURSOR_AGENT', 'ANTIGRAVITY_AGENT', 'GITLAB_CI', 'TF_BUILD']) assert.ok(all.includes(k), `the registry adds ${k}`);
  assert.equal(new Set(all).size, all.length, 'no repeats');
  assert.deepEqual(releaseCopyAgentEnv(markerKit()).slice().sort(), ['AI_AGENT', 'ANTIGRAVITY_CONVERSATION_ID', 'CI', 'CLAUDECODE', 'CLAUDE_CODE_SESSION_ID', 'GITHUB_ACTIONS', 'GROK_SESSION_ID'], 'with no registry: exactly the live floor');
});

// why: guards rule:security-standards (#214): --accept-host reads the tool markers only, never a session id or a CI marker, over its own floor
test('#214 acceptHostMarkers is the two-marker floor plus the registry toolMarkers only', () => {
  const kit = markerKit({ 'user/kit-tools/agent-markers.json': read(REGISTRY) });
  const got = acceptHostMarkers(kit);
  assert.deepEqual(got.slice().sort(), ['AI_AGENT', 'ANTIGRAVITY_AGENT', 'CLAUDECODE', 'CODEX_THREAD_ID', 'CURSOR_AGENT']);
  for (const k of ['CLAUDE_CODE_SESSION_ID', 'GROK_SESSION_ID', 'CI', 'GITHUB_ACTIONS']) assert.equal(got.includes(k), false, `${k} is not a tool marker`);
  assert.deepEqual(acceptHostMarkers(markerKit()), ['AI_AGENT', 'CLAUDECODE'], 'with no registry: the inline check it replaced');
});

// why: guards rule:security-standards (#214): a registry that is a link, not a plain file, unreadable or malformed stops the command, never falls back
test('#214 a tampered registry fails closed: malformed JSON, a missing class, a bad name, a folder in its place, a link', (t) => {
  const bad = (text) => markerKit({ 'user/kit-tools/agent-markers.json': text });
  for (const [label, text] of [['malformed', '{'], ['not an object', '[]'], ['a missing class', '{"toolMarkers":[],"sessionMarkers":[]}'], ['a lower-case name', '{"toolMarkers":["ai_agent"],"sessionMarkers":[],"ciMarkers":[]}'], ['a non-string name', '{"toolMarkers":[1],"sessionMarkers":[],"ciMarkers":[]}']]) {
    const kit = bad(text);
    assert.throws(() => readAgentMarkers(kit), /agent-markers\.json .*fail closed/, label);
    assert.throws(() => releaseCopyAgentEnv(kit), /fail closed/, label);
    assert.throws(() => acceptHostMarkers(kit), /fail closed/, label);
  }
  const dirKit = markerKit();
  fs.mkdirSync(path.join(dirKit, 'user/kit-tools/agent-markers.json'), { recursive: true });
  assert.throws(() => readAgentMarkers(dirKit), /not a plain file/, 'a folder where the file belongs');
  const linkKit = markerKit({ 'elsewhere.json': read(REGISTRY) });
  fs.mkdirSync(path.join(linkKit, 'user/kit-tools'), { recursive: true });
  try { fs.symlinkSync(path.join(linkKit, 'elsewhere.json'), path.join(linkKit, 'user/kit-tools/agent-markers.json'), 'file'); } catch { fs.symlinkSync(linkKit, path.join(linkKit, 'user/kit-tools/agent-markers.json'), 'junction'); }
  assert.throws(() => readAgentMarkers(linkKit), /link/, 'a link in its place');
});

// why: guards rule:security-standards (#214): the CI-probes carve-out refuses every marker class, so a CI shell can never lift the release-copy guard
test('#214 checkReleaseCopy ciProbesSafe refuses toolMarkers, sessionMarkers and ciMarkers from the registry, over the core floor', () => {
  const userHome = kitTemp.makeTemp('uh-');
  fs.mkdirSync(path.join(userHome, 'kit-probes', 'home1'), { recursive: true });
  const claudeHome = path.join(userHome, 'kit-probes', 'home1');
  const otherTmp = kitTemp.makeTemp('tmproot-');
  const withRegistry = markerKit({ 'user/kit-tools/agent-markers.json': read(REGISTRY) });
  const without = markerKit();
  const run = (kit, env, extra = {}) => checkReleaseCopy({ kit, home: claudeHome, target: 'user', env, isTTY: false, userHomes: [userHome], tmpRoot: otherTmp, ...extra });
  const ci = { GITHUB_ACTIONS: 'true', CI: 'true' };
  assert.equal(run(withRegistry, ci).carvedOut, 'ci-probes', 'control: a plain Actions run is carved out');
  for (const marker of ['CODEX_THREAD_ID', 'CURSOR_AGENT', 'ANTIGRAVITY_AGENT', 'GITLAB_CI', 'TF_BUILD', 'CLAUDE_CODE_SESSION_ID', 'GROK_SESSION_ID', 'CLAUDECODE', 'AI_AGENT']) {
    assert.notEqual(run(withRegistry, { ...ci, [marker]: '1' }).carvedOut, 'ci-probes', `${marker} lifts nothing`);
  }
  // No registry: the live floor alone, as before (a standalone fixture).
  assert.equal(run(without, { ...ci, CODEX_THREAD_ID: '1' }).carvedOut, 'ci-probes', 'a marker only the registry names is not in the floor');
  for (const marker of ['CLAUDECODE', 'AI_AGENT', 'CLAUDE_CODE_SESSION_ID', 'ANTIGRAVITY_CONVERSATION_ID', 'GROK_SESSION_ID']) assert.notEqual(run(without, { ...ci, [marker]: '1' }).carvedOut, 'ci-probes', `${marker} is in the floor`);
  // The owner terminal check reads the same list: a registry tool marker means no owner terminal for --from-source.
  const tty = (kit, env) => run(kit, env, { isTTY: true, fromSource: true }).wouldBlock;
  assert.equal(tty(withRegistry, { CURSOR_AGENT: '1' }), true, 'a registry marker holds the terminal-only path');
  assert.equal(tty(without, { CURSOR_AGENT: '1' }), false, 'without the registry the floor does not name it');
  assert.equal(tty(withRegistry, {}), false, 'control: a clean terminal passes');
  // A tampered registry stops the guard: it throws and installs nothing.
  assert.throws(() => run(markerKit({ 'user/kit-tools/agent-markers.json': '{' }), ci), /fail closed/);
});
