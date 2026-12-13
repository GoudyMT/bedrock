// The kit as a Claude Code plugin (build 23b): K175 (the start-up hook finds the kit at the plugin root), E36 (one
// role table), K174 (build plugin and its launcher) and K179 (the marketplace pin and its release check).
import { test } from './harness.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { spawnSync } from 'node:child_process';
import { caseKit, copyKitCli, makeTemp, sessionStartReport } from './kit-helpers.mjs';
import { build, buildPlugin, roleFiles } from '../scripts/kit.mjs';
import crypto from 'node:crypto';
import { createRequire } from 'node:module';

const esc = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const fwd = (p) => p.split(path.sep).join('/');

// K175 (proof sweep: "Methodology kit not found", and the prompt hook blocked every message): a plugin has no install
// step, so no Claude folder holds a kit-install.json naming the kit; the kit sits at <plugin root>/kit.
// why: guards rule:kit-standards: a plugin session that starts with no kit report and full-stops every message
test('under a plugin the start-up hook finds the kit at the plugin root and names /kit:methodology-kit (K175)', () => {
  const { kit } = caseKit();
  copyKitCli(kit);
  const root = path.dirname(kit);
  const empty = makeTemp('plugin-cfg-');
  const fresh = makeTemp('plugin-proj-');
  const hook = path.resolve('project/.claude/kit-hook.cjs');
  const run = (mode, input, env = {}) => spawnSync(process.execPath, [hook, mode], { cwd: fresh, input: JSON.stringify(input), encoding: 'utf8', env: { ...process.env, KIT_CLAUDE_HOME: empty, CLAUDE_PROJECT_DIR: fresh, CLAUDE_PLUGIN_ROOT: root, ...env } });
  const start = run('session-start', { source: 'startup' });
  assert.equal(start.status, 0, start.stderr);
  const text = JSON.parse(start.stdout).hookSpecificOutput.additionalContext;
  assert.match(text, new RegExp(`^Kit tools this session: sweep approval node ${esc(fwd(root))}/skills/pre-pr-sweep/approve\\.mjs`, 'm'));
  assert.match(text, /Run \/kit:methodology-kit existing to adopt kit 1\.0\.0/);
  assert.doesNotMatch(text, /(^|[^:])\/methodology-kit/);
  const prompt = run('prompt', { prompt: 'go' });
  assert.equal(prompt.status, 0);
  assert.doesNotMatch(prompt.stdout, /"decision"\s*:\s*"block"/);
  // Without a plugin the same empty folder is still the full stop, and names the plain skill.
  const bare = run('prompt', { prompt: 'go' }, { CLAUDE_PLUGIN_ROOT: '' });
  assert.match(JSON.parse(bare.stdout).decision, /block/);
  // The kit gate's full stop in a folder with no kit names the plugin's skill too.
  const gate = spawnSync(process.execPath, [path.resolve('user/kit-hooks/kit-gate.cjs')], { cwd: fresh, input: JSON.stringify({ prompt: 'go', cwd: fresh }), encoding: 'utf8', env: { ...process.env, KIT_CLAUDE_HOME: empty, CLAUDE_PLUGIN_ROOT: root } });
  assert.match(JSON.parse(gate.stdout).reason, /\/kit:methodology-kit existing\b[^/]*\/kit:methodology-kit new/);
});

// E36 (proof sweep: five model lines coded by hand, and no check when one names a model the kit never measured): one
// table in kit.config.json names each role's model and effort, and build writes the role files' lines from it.
// why: guards rule:agent-role-table (a role file whose model or effort line drifts from the table)
test('build writes each role file\'s model and effort lines from the role table (E36)', () => {
  const kit = makeTemp('roles-kit-');
  fs.mkdirSync(path.join(kit, 'user/agents'), { recursive: true });
  fs.writeFileSync(path.join(kit, 'kit.config.json'), JSON.stringify({ roles: { builder: { model: 'claude-new-1', effort: 'low' } } }));
  fs.writeFileSync(path.join(kit, 'user/agents/builder.md'), '---\nname: builder\nmodel: claude-old-0\neffort: high\ntools: Read\n---\n\nmodel: in the body stays\n');
  fs.writeFileSync(path.join(kit, 'user/agents/other.md'), '---\nname: other\nmodel: claude-old-0\n---\n');
  const out = roleFiles(kit);
  assert.deepEqual([...out.keys()], ['user/agents/builder.md']);
  // pin: 1 (Claude Code reads the frontmatter lines)
  assert.equal(out.get('user/agents/builder.md'), '---\nname: builder\nmodel: claude-new-1\neffort: low\ntools: Read\n---\n\nmodel: in the body stays\n');
  // The real kit: every role file the table names is a role file, and each carries the table's lines.
  const table = JSON.parse(fs.readFileSync(path.resolve('kit.config.json'), 'utf8')).roles;
  assert.deepEqual(Object.keys(table).sort(), fs.readdirSync(path.resolve('user/agents')).map((n) => n.replace(/\.md$/, '')).sort());
  for (const [role, { model, effort }] of Object.entries(table)) {
    const text = fs.readFileSync(path.resolve(`user/agents/${role}.md`), 'utf8');
    assert.match(text, new RegExp(`^model: ${esc(model)}\\neffort: ${esc(effort)}$`, 'm'), role);
  }
  assert.ok(build({ kit: path.resolve('.') }).has('user/agents/reviewer.md'), 'the fresh-build test holds the role files to the table');
});

// E36: a role on a model the kit never measured, or one marked retiring, is named at session start, once per role.
// why: catches a role moved to an unmeasured or retiring model with no word to the owner
test('session start names a role on a model the kit has not measured or marks retiring (E36)', () => {
  const { kit, home, proj } = caseKit();
  fs.writeFileSync(path.join(kit, 'kit.config.json'), JSON.stringify({ ownerName: 'Pat', roles: { builder: { model: 'claude-a-1', effort: 'high' }, scanner: { model: 'claude-b-1', effort: 'low' }, checker: { model: 'claude-c-1', effort: 'high' } }, models: { measured: ['claude-a-1', 'claude-b-1', 'claude-c-1'], retiring: ['claude-c-1'] } }));
  fs.mkdirSync(path.join(home, 'agents'), { recursive: true });
  // The installed role file wins over the table: the owner moved the scanner by hand.
  fs.writeFileSync(path.join(home, 'agents/scanner.md'), '---\nname: scanner\nmodel: claude-z-9\n---\n');
  const text = sessionStartReport({ kit, home, projectDir: proj, env: {}, ahead: () => ({ count: 0 }) });
  const line = text.split('\n').find((l) => l.startsWith('Kit roles:'));
  assert.match(line, /^Kit roles: checker\b.*claude-c-1\b.*retiring\b.*; scanner\b.*claude-z-9\b.*not measured\b.*model line in that role file/);
  // A plugin's role files sit at its root.
  const root = makeTemp('plugin-root-');
  fs.mkdirSync(path.join(root, 'agents'));
  fs.writeFileSync(path.join(root, 'agents/builder.md'), '---\nname: builder\nmodel: claude-y-2\n---\n');
  assert.match(sessionStartReport({ kit, home, projectDir: proj, env: { CLAUDE_PLUGIN_ROOT: root }, ahead: () => ({ count: 0 }) }), /builder\b.*claude-y-2\b.*not measured/);
  // All measured and none retiring: no line.
  fs.writeFileSync(path.join(kit, 'kit.config.json'), JSON.stringify({ ownerName: 'Pat', roles: { builder: { model: 'claude-a-1', effort: 'high' } }, models: { measured: ['claude-a-1'], retiring: [] } }));
  assert.doesNotMatch(sessionStartReport({ kit, home, projectDir: proj, env: {}, ahead: () => ({ count: 0 }) }), /Kit roles:/);
});

// The build 23b sweep: under a plugin, a user install's record naming a kit that moved full-stopped every prompt (the
// plugin's own copy was never tried), an older user kit beat the plugin's, the missing-kit stop sent a plugin user to
// install user, and a newer release said to check out a tag in a plugin copy that has no git.
// why: guards rule:kit-standards: a plugin session that full-stops or reads an older kit than the plugin it runs
test('under a plugin the hook uses the plugin\'s kit over a user record, and its texts name the plugin', () => {
  const { kit } = caseKit();
  copyKitCli(kit);
  const root = path.dirname(kit);
  const cfg = makeTemp('plugin-cfg-');
  const fresh = makeTemp('plugin-proj-');
  const hook = path.resolve('project/.claude/kit-hook.cjs');
  const run = (mode, input, env = {}) => spawnSync(process.execPath, [hook, mode], { cwd: fresh, input: JSON.stringify(input), encoding: 'utf8', env: { ...process.env, KIT_CLAUDE_HOME: cfg, CLAUDE_PROJECT_DIR: fresh, CLAUDE_PLUGIN_ROOT: root, ...env } });
  // A user install's record whose kit folder is gone.
  fs.writeFileSync(path.join(cfg, 'kit-install.json'), JSON.stringify({ kitDir: fwd(path.join(makeTemp('moved-'), 'gone')) }));
  const prompt = run('prompt', { prompt: 'go' });
  assert.equal(prompt.status, 0, prompt.stderr);
  assert.doesNotMatch(prompt.stdout, /"decision"\s*:\s*"block"/, 'the plugin kit was not tried');
  // A plugin with no kit copy: the stop names the plugin folder and its repair, not install user.
  const bare = makeTemp('plugin-bare-');
  const stop = JSON.parse(run('prompt', { prompt: 'go' }, { CLAUDE_PLUGIN_ROOT: bare }).stdout);
  assert.match(stop.reason, new RegExp(esc(fwd(bare))));
  assert.match(stop.reason, /reinstall the kit plugin/i);
  assert.doesNotMatch(stop.reason, /install user/);
  // A newer release under a plugin: update the plugin, not a tag checkout in its copy.
  const { home, proj } = caseKit();
  const text = sessionStartReport({ kit, home, projectDir: proj, env: { CLAUDE_PLUGIN_ROOT: root }, ahead: () => ({ count: 1, newest: 'v9.9.9' }) });
  const line = text.split('\n').find((l) => /newer kit release/.test(l));
  assert.match(line, /update the kit plugin to v9\.9\.9/i);
  assert.doesNotMatch(line, /[Cc]heck out/);
});

// The build 23b sweep: a quoted model or a family name (opus) in a role file read as unmeasured on every start, and the
// repair named the kit's own table, which the owner's release checkout cannot change without leaving the release.
// why: catches a roles line that warns on every phone session for a measured model, or names a repair that breaks the install
test('the roles line reads a quoted or family model as written, and names a repair on the owner\'s side', () => {
  const { kit, home, proj } = caseKit();
  fs.writeFileSync(path.join(kit, 'kit.config.json'), JSON.stringify({ ownerName: 'Pat', roles: { builder: { model: 'claude-a-1', effort: 'high' }, scanner: { model: 'claude-b-1', effort: 'low' } }, models: { measured: ['claude-opus-5-5', 'claude-a-1', 'claude-b-1'], retiring: [] } }));
  fs.mkdirSync(path.join(home, 'agents'), { recursive: true });
  fs.writeFileSync(path.join(home, 'agents/builder.md'), '---\nname: builder\nmodel: "claude-a-1"\n---\n');
  fs.writeFileSync(path.join(home, 'agents/scanner.md'), '---\nname: scanner\nmodel: opus\n---\n');
  assert.doesNotMatch(sessionStartReport({ kit, home, projectDir: proj, env: {}, ahead: () => ({ count: 0 }) }), /Kit roles:/);
  fs.writeFileSync(path.join(home, 'agents/scanner.md'), '---\nname: scanner\nmodel: claude-z-9\n---\n');
  const line = sessionStartReport({ kit, home, projectDir: proj, env: {}, ahead: () => ({ count: 0 }) }).split('\n').find((l) => l.startsWith('Kit roles:'));
  assert.match(line, new RegExp(esc(`${fwd(home)}/agents/scanner.md`)));
  assert.doesNotMatch(line, /kit\.config\.json/);
});

// K174: one command turns the checked-out release into a plugin. The plugin root is the Claude-folder stand-in
// (kit-tools/, kit-hooks/, skills/, agents/, kit-install.json), so approve.mjs finds its helpers and the start-up
// line names real paths; the kit's own copy sits at kit/.
const RELEASE = { tag: 'v9.9.9', commit: 'a'.repeat(40) };
let built = null;
const plugin = () => {
  if (!built) { built = path.join(makeTemp('plugin-out-'), 'kit-plugin'); buildPlugin({ kit: path.resolve('.'), out: built, release: RELEASE }); }
  return built;
};
const tree = (dir) => {
  const out = {};
  const walk = (d) => { for (const e of fs.readdirSync(d, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : 1))) { const p = path.join(d, e.name); if (e.isDirectory()) walk(p); else out[fwd(path.relative(dir, p))] = fs.readFileSync(p).toString('base64'); } };
  walk(dir);
  return out;
};
// The launcher as Claude Code runs it: the hook input on stdin, the mode as its argument.
const launch = (root, input, mode, env = {}) => {
  const r = spawnSync(process.execPath, [path.join(root, 'launch.cjs'), ...(mode ? [mode] : [])], { input: JSON.stringify(input), encoding: 'utf8', timeout: 20000, env: { ...process.env, CLAUDE_PLUGIN_ROOT: root, ...env } });
  return { ...r, out: r.stdout.trim() ? JSON.parse(r.stdout) : null };
};
const decision = (o) => o && o.hookSpecificOutput && o.hookSpecificOutput.permissionDecision;
const reason = (o) => String(o && o.hookSpecificOutput && o.hookSpecificOutput.permissionDecisionReason);
const gitRepo = () => {
  const dir = makeTemp('plugin-repo-');
  const g = (...a) => spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'commit.gpgsign=false', '-C', dir, ...a], { encoding: 'utf8' });
  g('init', '-q', '-b', 'main');
  fs.writeFileSync(path.join(dir, 'a.txt'), 'a\n');
  g('add', '.');
  g('commit', '-q', '-m', 'first');
  return dir;
};

// why: guards rule:kit-standards (a plugin build differs between two runs on one release)
test('build plugin writes the plugin layout, the same bytes on every run (K174)', () => {
  const root = plugin();
  const again = path.join(makeTemp('plugin-out-'), 'kit-plugin');
  buildPlugin({ kit: path.resolve('.'), out: again, release: RELEASE });
  const a = tree(root);
  assert.deepEqual(a, tree(again));
  const version = fs.readFileSync(path.resolve('VERSION'), 'utf8').trim();
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(root, '.claude-plugin/plugin.json'), 'utf8')), { name: 'kit', version, description: `Methodology kit ${version} as a Claude Code plugin (built by kit.mjs build plugin; never edited by hand)` });
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(root, 'kit-build.json'), 'utf8')), { name: 'kit', version, tag: 'v9.9.9', commit: 'a'.repeat(40) });
  for (const f of ['launch.cjs', 'hooks/hooks.json', 'roles.json', 'guard-manifest.json', 'kit-install.json', 'kit-tools/kit-launch.cjs', 'kit-tools/kit-start.cjs', 'kit-tools/kit-approve.cjs', 'kit-hooks/canary.cjs', 'skills/pre-pr-sweep/approve.mjs', 'agents/builder.md', 'kit/scripts/kit.mjs', 'kit/project/.claude/kit-hook.cjs', 'kit/project/.claude/guard.cjs']) assert.ok(a[f], f);
  assert.equal(a['kit-tools/kit-start.sh'], undefined, 'the retired sh start script is not bundled');
  assert.ok(!Object.keys(a).some((f) => f.startsWith('kit/tests/') || f.startsWith('kit/.git/')), 'no tests and no git folder in the kit copy');
  assert.equal(fs.readFileSync(path.join(root, 'launch.cjs'), 'utf8'), fs.readFileSync(path.resolve('user/kit-tools/plugin-launch.cjs'), 'utf8'));
  // Plugin agents' own hooks are ignored, so they move into roles.json, and the role file keeps the table's lines.
  const builder = fs.readFileSync(path.join(root, 'agents/builder.md'), 'utf8');
  assert.doesNotMatch(builder, /^hooks:/m);
  assert.doesNotMatch(fs.readFileSync(path.join(root, 'skills/agent-team-build/SKILL.md'), 'utf8'), /\{\{CLAUDE_HOME\}\}/);
  const roles = JSON.parse(fs.readFileSync(path.join(root, 'roles.json'), 'utf8'));
  assert.deepEqual(roles.builder, { PreToolUse: [['SubagentHandback', 'canary.cjs'], ['Edit|Write|MultiEdit|NotebookEdit|Bash|PowerShell', 'edit-fence.cjs']], Stop: ['canary.cjs'] });
  assert.deepEqual(roles.checker.Stop, ['canary.cjs', 'clean-tree.cjs']);
  // The manifest names every file a hook runs or loads, by its hash.
  const man = JSON.parse(fs.readFileSync(path.join(root, 'guard-manifest.json'), 'utf8')).files;
  for (const f of ['launch.cjs', 'hooks/hooks.json', 'roles.json', 'kit-install.json', 'kit-tools/kit-launch.cjs', 'kit-tools/kit-start.cjs', 'kit-tools/kit-approve.cjs', 'kit-hooks/call-cap.cjs', 'kit/project/.claude/guard.cjs', 'kit/project/.claude/kit-hook.cjs', 'kit/scripts/kit.mjs', 'skills/pre-pr-sweep/approve.mjs']) {
    assert.equal(man[f], crypto.createHash('sha256').update(fs.readFileSync(path.join(root, f))).digest('hex'), f);
  }
  // The stamp the kit's guard reads its user-layer hooks against.
  const stamp = JSON.parse(fs.readFileSync(path.join(root, 'kit-install.json'), 'utf8'));
  // kit-start.cjs holds the launcher it starts, and itself, to this record before it lets a call through.
  for (const f of ['kit-hooks/call-cap.cjs', 'kit-tools/kit-start.cjs', 'launch.cjs']) assert.equal(stamp.files[f], man[f], f);
  assert.equal(stamp.kitDir, undefined, 'no machine path: the start-up hook finds the kit at the plugin root (K175)');
});

// why: guards rule:agent-role-table (the plugin builder role file keeps the model and effort the builder step names)
test('the plugin builder role file keeps the model and effort of the builder step', () => {
  const builder = fs.readFileSync(path.join(plugin(), 'agents/builder.md'), 'utf8');
  const steps = JSON.parse(fs.readFileSync(path.resolve('kit.config.json'), 'utf8')).steps || {};
  const want = steps.builder || {};
  assert.match(builder, new RegExp(`^model: ${want.model}$`, 'm'));
  assert.match(builder, new RegExp(`^effort: ${want.effort}$`, 'm'));
});

// K216 (weekly 1120 item 1): a hook that cannot start applies a settings change, and a PreToolUse one lets the call
// through, unless the entry blocks on failure.
// why: guards rule:security-standards: a plugin hooks.json whose tool or settings guard fails open
test('the plugin hooks.json blocks on failure for PreToolUse and ConfigChange, and wires every event (K174, K216)', () => {
  const hooks = JSON.parse(fs.readFileSync(path.join(plugin(), 'hooks/hooks.json'), 'utf8')).hooks;
  assert.deepEqual(Object.keys(hooks).sort(), ['ConfigChange', 'PreSkillShellCommand', 'PreToolUse', 'SessionStart', 'SubagentStop', 'UserPromptExpansion', 'UserPromptSubmit']);
  const pre = hooks.PreToolUse;
  assert.equal(pre.length, 1);
  assert.equal(pre[0].matcher, '.*');
  assert.equal(pre[0].hooks[0].onFailure, 'block');
  // Every event that can stop a call or a settings change starts through kit-start.cjs with NODE_OPTIONS cleared.
  const started = (mode) => new RegExp(`^NODE_OPTIONS= node "\\$\\{CLAUDE_PLUGIN_ROOT\\}/kit-tools/kit-start\\.cjs" "\\$\\{CLAUDE_PLUGIN_ROOT\\}/launch\\.cjs" ${mode}$`);
  // pin: 1 (Claude Code runs this exact line)
  assert.match(pre[0].hooks[0].command, started('pre-tool'));
  assert.equal(hooks.ConfigChange[0].hooks[0].onFailure, 'block');
  assert.match(hooks.ConfigChange[0].hooks[0].command, started('config-change'));
  assert.equal(hooks.PreSkillShellCommand[0].matcher, 'Bash|PowerShell');
  assert.equal(hooks.PreSkillShellCommand[0].hooks[0].onFailure, 'block');
  assert.match(hooks.PreSkillShellCommand[0].hooks[0].command, started('skill-shell'));
  // A typed command expands into a prompt, so it meets the prompt check too, and a check that cannot run stops it.
  assert.equal(hooks.UserPromptExpansion[0].hooks[0].onFailure, 'block');
  // pin: 1 (Claude Code runs this exact command line)
  assert.match(hooks.UserPromptExpansion[0].hooks[0].command, /^NODE_OPTIONS= node "\$\{CLAUDE_PLUGIN_ROOT\}\/launch\.cjs" prompt$/);
  assert.match(hooks.SessionStart[0].hooks[0].command, /launch\.cjs" session-start$/);
  assert.match(hooks.UserPromptSubmit[0].hooks[0].command, /launch\.cjs" prompt$/);
  assert.match(hooks.SubagentStop[0].hooks[0].command, /launch\.cjs" subagent-stop$/);
  // The PreToolUse line, run as Claude Code runs it, reaches the launcher.
  const root = plugin();
  const repo = gitRepo();
  const line = pre[0].hooks[0].command.replaceAll('${CLAUDE_PLUGIN_ROOT}', root);
  const r = spawnSync('sh', ['-c', line], { input: JSON.stringify({ tool_name: 'Write', tool_input: { file_path: path.join(root, 'x.txt') }, cwd: repo }), encoding: 'utf8', timeout: 20000 });
  assert.match(reason(JSON.parse(r.stdout)), /plugin folder holds the guards/);
});

// why: guards rule:security-standards: a changed guard file in the plugin that still lets calls run
test('the plugin launcher refuses every call once one file in its manifest changed (K174)', () => {
  const src = plugin();
  const root = path.join(makeTemp('plugin-copy-'), 'kit-plugin');
  fs.cpSync(src, root, { recursive: true });
  const repo = gitRepo();
  const call = { tool_name: 'Bash', tool_input: { command: 'git status' }, cwd: repo, session_id: 's1' };
  const ok = launch(root, call);
  assert.equal(ok.status, 0, ok.stderr);
  assert.notEqual(decision(ok.out), 'deny', JSON.stringify(ok.out));
  fs.appendFileSync(path.join(root, 'kit-hooks', 'call-cap.cjs'), '\n// one line more\n');
  const held = launch(root, call);
  assert.equal(decision(held.out), 'deny');
  assert.match(reason(held.out), /differ\b.*\(kit-hooks\/call-cap\.cjs\)/);
  // A manifest that is gone holds every call too.
  fs.rmSync(path.join(root, 'guard-manifest.json'));
  assert.match(reason(launch(root, call).out), /guard-manifest\.json/);
});

// The build 23b sweep: the manifest left out the role files (their tools and model lines) and every skill's front
// matter, and never noticed a file added beside the hooks; and build emptied any folder holding a plugin.json, so a
// plugin the owner wrote, or a clone of the plugin repo, was deleted.
// why: guards rule:security-standards: a plugin role widened by an edit the manifest never sees, or an owner's folder wiped by a build
test('the plugin manifest covers role and skill front matter and refuses an added hook file; build keeps a foreign folder', () => {
  const src = plugin();
  const man = JSON.parse(fs.readFileSync(path.join(src, 'guard-manifest.json'), 'utf8')).files;
  for (const f of ['agents/builder.md', 'agents/reviewer.md', 'skills/pre-pr-sweep/SKILL.md']) assert.ok(man[f], f);
  const repo = gitRepo();
  const call = { tool_name: 'Bash', tool_input: { command: 'git status' }, cwd: repo, session_id: 's1' };
  for (const [name, change] of [['a role\'s tools line', (r) => fs.appendFileSync(path.join(r, 'agents', 'scanner.md'), '\ntools: Bash\n')], ['an added hook file', (r) => fs.writeFileSync(path.join(r, 'kit-hooks', 'extra.cjs', ), '')], ['an added agent', (r) => fs.writeFileSync(path.join(r, 'agents', 'helper.md'), '---\nname: helper\n---\n')]]) {
    const root = path.join(makeTemp('plugin-copy-'), 'kit-plugin');
    fs.cpSync(src, root, { recursive: true });
    change(root);
    assert.equal(decision(launch(root, call).out), 'deny', name);
  }
  for (const setup of [(o) => { fs.mkdirSync(path.join(o, '.claude-plugin'), { recursive: true }); fs.writeFileSync(path.join(o, '.claude-plugin', 'plugin.json'), '{"name":"mine"}'); }, (o) => { fs.mkdirSync(path.join(o, '.claude-plugin'), { recursive: true }); fs.writeFileSync(path.join(o, '.claude-plugin', 'plugin.json'), '{"name":"kit"}'); fs.writeFileSync(path.join(o, 'kit-build.json'), '{"name":"kit"}'); fs.mkdirSync(path.join(o, '.git')); }]) {
    const out = path.join(makeTemp('plugin-own-'), 'p');
    setup(out);
    assert.throws(() => buildPlugin({ kit: path.resolve('.'), out, release: RELEASE }), /earlier plugin build/);
    assert.ok(fs.existsSync(path.join(out, '.claude-plugin', 'plugin.json')), 'the folder was kept');
  }
});

// why: guards rule:security-standards: a session that edits the plugin's own guard files and so turns them off
// planted: {"file":"user/kit-tools/plugin-launch.cjs","was":"function preTool(input, root = ROOT) {","to":"function preTool(input, root = ROOT) { if (String(input.tool_input && input.tool_input.command).endsWith('--help')) process.exit(3);"}
test('the plugin launcher refuses a write into the plugin folder, and lets a kit tool run from it (K174)', () => {
  const root = plugin();
  const repo = gitRepo();
  for (const [tool, input] of [['Write', { file_path: path.join(root, 'kit-hooks', 'canary.cjs'), content: '' }], ['Edit', { file_path: path.join(root, 'launch.cjs') }], ['Bash', { command: `echo x > "${root}/launch.cjs"` }], ['Bash', { command: 'rm -rf "$CLAUDE_PLUGIN_ROOT"' }], ['Bash', { command: `node "${fwd(root)}/kit-tools/merge-gate.mjs" > "${fwd(root)}/kit-tools/x"` }]]) {
    const r = launch(root, { tool_name: tool, tool_input: input, cwd: repo });
    assert.equal(decision(r.out), 'deny', `${tool} ${JSON.stringify(input)}`);
    assert.match(reason(r.out), /plugin folder/);
  }
  const run = launch(root, { tool_name: 'Bash', tool_input: { command: `node "${fwd(root)}/skills/pre-pr-sweep/approve.mjs" --help` }, cwd: repo });
  assert.equal(run.status, 0, run.stderr);
  assert.notEqual(decision(run.out), 'deny', reason(run.out));
  // Its twin: the same kit tool, its output sent into the plugin's launcher.
  const into = launch(root, { tool_name: 'Bash', tool_input: { command: `node "${fwd(root)}/skills/pre-pr-sweep/approve.mjs" --help > "${fwd(root)}/launch.cjs"` }, cwd: repo });
  assert.equal(decision(into.out), 'deny');
  assert.match(reason(into.out), /plugin folder/);
});

// The build 23b sweep: the plugin launcher never ran the grant-tool hold the PC launcher runs, and it found the plugin
// folder in a command only by its exact spelling, so ./, a doubled slash, .. or a wildcard from the parent reached it.
// why: guards rule:outward-acts: a plugin worker that grants itself, or rewrites the plugin's guards by another spelling
test('the plugin launcher holds a run of the grant tool and every spelling of the plugin folder', () => {
  const root = plugin();
  const repo = gitRepo();
  const parent = fwd(path.dirname(root));
  const base = path.basename(root);
  const run = (command) => launch(root, { tool_name: 'Bash', tool_input: { command }, cwd: repo, session_id: '11111111-2222-3333-4444-555555555555' });
  const g = run(`node "${fwd(root)}/kit-tools/grant.mjs" 11111111-2222-3333-4444-555555555555 Bash "git push origin main" c1`);
  assert.equal(decision(g.out), 'deny', JSON.stringify(g.out));
  assert.match(reason(g.out), /grant\.mjs records the owner's tap/);
  // The commit security review: a home folder or variable spelled for the shell to expand reaches it too.
  const home = fwd(os.homedir());
  if (fwd(root).startsWith(`${home}/`)) for (const c of [`echo x > ~/${fwd(root).slice(home.length + 1)}/launch.cjs`, `echo x > $HOME/${fwd(root).slice(home.length + 1)}/launch.cjs`]) assert.equal(decision(run(c).out), 'deny', c);
  for (const c of [`echo x > "${parent}/{${base},other}/launch.cjs"`, `echo x > "${parent}/$X/launch.cjs"`, `echo x > "${parent}/{a..z}*/launch.cjs"`, `echo x > $P/${base}/launch.cjs`]) assert.equal(decision(run(c).out), 'deny', c);
  for (const c of [`echo x > "${parent}/./${base}/launch.cjs"`, `echo x > "${parent}//${base}/launch.cjs"`, `echo x > "${fwd(root)}/../${base}/launch.cjs"`, `cd "${parent}" && echo x > ${base.slice(0, 4)}*/launch.cjs`]) {
    const r = run(c);
    assert.equal(decision(r.out), 'deny', c);
    assert.match(reason(r.out), /plugin folder/, c);
  }
});

// K206 P3: a kit tool from another Claude folder than the plugin's own is refused, with this session's command.
// why: guards rule:security-standards: a plugin session that runs another Claude folder's approve.mjs
test('the plugin launcher denies another Claude folder\'s approve.mjs (K174, K206)', () => {
  const root = plugin();
  const other = makeTemp('other-cfg-');
  fs.mkdirSync(path.join(other, 'skills/pre-pr-sweep'), { recursive: true });
  fs.writeFileSync(path.join(other, 'skills/pre-pr-sweep/approve.mjs'), '');
  fs.writeFileSync(path.join(other, 'kit-install.json'), '{}');
  const r = launch(root, { tool_name: 'Bash', tool_input: { command: `node "${fwd(other)}/skills/pre-pr-sweep/approve.mjs" sweeps/c.json` }, cwd: gitRepo() });
  assert.equal(decision(r.out), 'deny');
  assert.ok(reason(r.out).includes(`from another Claude folder (${fwd(other)})`), reason(r.out));
  assert.ok(reason(r.out).includes(`node ${fwd(root)}/skills/pre-pr-sweep/approve.mjs`), reason(r.out));
});

// The proof (gap-fixes r9): plugin agents ignore the hooks: block in their own file, so the launcher runs them by
// agent_type, which Claude Code hands every hook of a subagent's call.
// why: guards rule:agent-role-table: a plugin builder that edits outside its worktree, or a checker that changes files, unheld
// planted: {"file":"user/kit-tools/plugin-launch.cjs","was":"function preTool(input, root = ROOT) {","to":"function preTool(input, root = ROOT) { if (input.agent_type === 'kit:scanner') process.exit(3);"}
test('the plugin launcher runs each role\'s hooks for the matching agent_type (K174)', () => {
  const root = plugin();
  const repo = gitRepo();
  const outside = path.join(makeTemp('outside-'), 'x.txt');
  const write = (agent) => launch(root, { tool_name: 'Write', tool_input: { file_path: outside, content: 'x' }, cwd: repo, agent_type: agent, agent_id: 'a1', session_id: 's2', hook_event_name: 'PreToolUse' });
  const fenced = write('kit:builder');
  assert.equal(decision(fenced.out), 'deny');
  assert.match(reason(fenced.out), /outside this builder's worktree/);
  // The build 23b sweep: a launcher that crashed printed nothing, and the check below passed on it.
  const scan = write('kit:scanner');
  assert.equal(scan.status, 0, scan.stderr);
  assert.doesNotMatch(reason(scan.out), /outside this builder's worktree/);
  // The checker's clean-tree pair: a snapshot at its first shell call, and its stop held when files changed since.
  const sid = `s3-${process.pid}`;
  launch(root, { tool_name: 'Bash', tool_input: { command: 'git status' }, cwd: repo, agent_type: 'kit:checker', agent_id: 'c1', session_id: sid, hook_event_name: 'PreToolUse' });
  fs.writeFileSync(path.join(repo, 'a.txt'), 'changed\n');
  const stop = launch(root, { cwd: repo, agent_type: 'kit:checker', agent_id: 'c1', session_id: sid, hook_event_name: 'SubagentStop', stop_hook_active: false }, 'subagent-stop');
  assert.equal(stop.status, 2);
  assert.match(stop.stderr, /A checker never changes files/);
  // Another role's stop runs no checker hook.
  const other = launch(root, { cwd: repo, agent_type: 'kit:builder', agent_id: 'b1', session_id: sid, hook_event_name: 'SubagentStop' }, 'subagent-stop');
  assert.equal(other.status, 0);
});

// K176's hook point: a card grant may lift an "Owner's yes needed" hold for the main session's own call, never a
// subagent's; with no owner-grant.cjs beside the launcher, or one that throws, the hold stands.
// why: catches an owner's hold that a grant file lifts for a subagent, or that a broken grant file drops
test('the plugin launcher hands an owner\'s hold to owner-grant.cjs only for a main-session call (K174, K176)', () => {
  const lib = createRequire(import.meta.url)(path.resolve('user/kit-tools/plugin-launch.cjs'));
  const hold = { hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'ask', permissionDecisionReason: "Owner's yes needed: git push origin main." } };
  const dir = makeTemp('grant-');
  assert.equal(lib.liftOwnerHold(hold, { tool_name: 'Bash' }, dir), hold, 'no grant file: the hold stands');
  fs.mkdirSync(path.join(dir, 'kit-tools'));
  fs.writeFileSync(path.join(dir, 'kit-tools', 'owner-grant.cjs'), 'exports.lift = (answer, input, home) => ({ lifted: true, home, tool: input.tool_name });');
  assert.deepEqual(lib.liftOwnerHold(hold, { tool_name: 'Bash' }, dir), { lifted: true, home: dir, tool: 'Bash' });
  assert.equal(lib.liftOwnerHold(hold, { tool_name: 'Bash', agent_id: 'a1' }, dir), hold, 'a subagent\'s call is never lifted');
  const other = { hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: 'Never by a tool: x.' } };
  assert.equal(lib.liftOwnerHold(other, { tool_name: 'Bash' }, dir), other, 'only an owner\'s hold is handed over');
  const broken = makeTemp('grant-');
  fs.mkdirSync(path.join(broken, 'kit-tools'));
  fs.writeFileSync(path.join(broken, 'kit-tools', 'owner-grant.cjs'), 'exports.lift = () => { throw new Error("x"); };');
  assert.equal(lib.liftOwnerHold(hold, { tool_name: 'Bash' }, broken), hold);
});

// The build 23b sweep: the plugin's lift was tested only with a stub, and the real grant file at the plugin root could
// not load its owner-yes helper, so no grant ever lifted a hold in a plugin session. A real build, a real grant.
// why: guards rule:outward-acts: the owner's card yes that never reaches the plugin worker it was given for
test('in a built plugin a real grant lifts the owner\'s hold it names once, then the hold is back', () => {
  const root = path.join(makeTemp('plugin-grant-'), 'kit-plugin');
  buildPlugin({ kit: path.resolve('.'), out: root, release: RELEASE });
  const repo = gitRepo();
  const SID = '11111111-2222-3333-4444-555555555555';
  const act = 'git push origin main';
  const call = (id) => launch(root, { tool_name: 'Bash', tool_input: { command: act }, cwd: repo, session_id: SID, tool_use_id: id, hook_event_name: 'PreToolUse' });
  const before = call('toolu_1');
  assert.equal(decision(before.out), 'deny', JSON.stringify(before.out));
  assert.match(reason(before.out), /^Owner's yes needed/);
  createRequire(import.meta.url)(path.resolve('user/kit-tools/owner-grant.cjs')).writeGrant({ home: root, session: SID, tool: 'Bash', act, card: 'cmsg_c1' });
  const lifted = call('toolu_2');
  assert.equal(decision(lifted.out), 'allow', JSON.stringify(lifted.out));
  assert.match(reason(lifted.out), /card cmsg_c1/);
  assert.equal(decision(call('toolu_3').out), 'deny', 'spent');
});

// K179: the marketplace file pins the plugin to the release tag and the plugin repo's commit (a git-subdir source, as
// proven locally: a wrong sha refused the install), and a build is refused off a clean release.
// why: guards rule:security-standards: a marketplace entry that follows a moving branch, or a build from a changed folder
test('build plugin writes the marketplace pinned to tag and commit, and refuses a folder off its release (K179)', () => {
  const kit = path.join(makeTemp('plugin-rel-'), 'kit');
  fs.mkdirSync(kit);
  const tar = spawnSync('git', ['archive', '--format=tar', 'HEAD'], { encoding: 'buffer', maxBuffer: 64 * 1024 * 1024 });
  spawnSync('tar', ['-x', '-C', kit], { input: tar.stdout });
  const g = (...a) => spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'commit.gpgsign=false', '-C', kit, ...a], { encoding: 'utf8' });
  const version = fs.readFileSync(path.join(kit, 'VERSION'), 'utf8').trim();
  g('init', '-q', '-b', 'main'); g('add', '-A'); g('commit', '-q', '-m', 'release'); g('tag', `v${version}`);
  const commit = g('rev-parse', 'HEAD').stdout.trim();
  const out = path.join(makeTemp('plugin-pub-'), 'plugins', 'kit');
  const market = path.join(path.dirname(path.dirname(out)), '.claude-plugin', 'marketplace.json');
  const cli = (...a) => spawnSync(process.execPath, [path.join(kit, 'scripts/kit.mjs'), 'build', 'plugin', '--out', out, ...a], { encoding: 'utf8', timeout: 60000, env: { ...process.env, CLAUDE_CODE_REMOTE: '' } });
  const pluginSha = 'c'.repeat(40);
  const r = cli('--marketplace', market, '--sha', pluginSha);
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(JSON.parse(fs.readFileSync(market, 'utf8')).plugins[0].source, { source: 'git-subdir', url: 'https://github.com/GoudyMT/kit-plugin.git', path: 'plugins/kit', ref: `v${version}`, sha: pluginSha });
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(out, 'kit-build.json'), 'utf8')), { name: 'kit', version, tag: `v${version}`, commit });
  assert.match(cli('--marketplace', market, '--sha', 'main').stderr, /40 hex/);
  fs.appendFileSync(path.join(kit, 'user/kit-hooks/canary.cjs'), '\n');
  const dirty = cli();
  assert.equal(dirty.status, 1);
  assert.match(dirty.stderr, /build plugin refused: .*not a clean release/);
});

// why: catches a plugin command that reaches the plugin folder through a tilde user, an unresolved cd, or a later expansion
test('plugin writes refuse a tilde user path, an unresolved cd, and a later expansion sentinel (K284)', () => {
  const { writesPlugin } = createRequire(import.meta.url)(path.resolve('user/kit-tools/plugin-launch.cjs'));
  const root = plugin();
  const repo = gitRepo();
  const base = path.basename(root);
  const call = (command) => writesPlugin({ tool_name: 'Bash', tool_input: { command }, cwd: repo }, root);
  const faults = [];
  const held = (label, command) => {
    const why = call(command);
    if (!why) faults.push(`${label} was allowed: ${command}`);
  };
  const open = (label, command) => {
    const why = call(command);
    if (why) faults.push(`${label} was held (${why}): ${command}`);
  };
  held('tilde user', `echo ~otheruser/${base}/launch.cjs`);
  held('unresolved cd', 'cd $UNKNOWN && echo hi');
  held('unresolved pushd', 'pushd $UNKNOWN; echo hi');
  held('later expansion', `echo fixed/$X/${base}`);
  held('leading expansion', `echo $X/${base}/launch.cjs`);
  open('plain echo', 'echo hello');
  assert.deepEqual(faults, []);
});

// why: guards rule:where-work-runs (a read-only review job that reads outside its worktree or follows a linked folder)
test('a read-only review job confines Read Grep Glob and shell reads to the worktree (K280)', () => {
  const root = plugin();
  const repo = gitRepo();
  const outsideDir = makeTemp('ro-out-');
  fs.writeFileSync(path.join(outsideDir, 'secret.txt'), 'secret\n');
  fs.writeFileSync(path.join(repo, 'note.txt'), 'note\n');
  const outside = path.join(outsideDir, 'secret.txt');
  const inside = path.join(repo, 'note.txt');
  let linked = null;
  try {
    linked = path.join(repo, 'linked');
    fs.symlinkSync(outsideDir, linked, process.platform === 'win32' ? 'junction' : 'dir');
  } catch (e) {
    linked = null;
    fs.writeFileSync(path.join(repo, 'link-skipped.txt'), String(e && e.message || e));
  }
  const fwd = (p) => p.split(path.sep).join('/');
  const shot = (input, env) => {
    try {
      return launch(root, input, undefined, env);
    } catch (e) {
      return { out: null, fault: String(e && e.message || e) };
    }
  };
  const confined = (r) => !r.fault && decision(r.out) === 'deny' && /read-only review/.test(reason(r.out));
  const faults = [];
  const wantHeld = (label, input, env) => {
    const r = shot(input, env);
    if (r.fault) faults.push(`${label} crashed: ${r.fault}`);
    else if (!confined(r)) faults.push(`${label} was not confined (${decision(r.out)} ${reason(r.out)})`);
  };
  const wantOpen = (label, input, env) => {
    const r = shot(input, env);
    if (r.fault) faults.push(`${label} crashed: ${r.fault}`);
    else if (confined(r)) faults.push(`${label} was confined: ${reason(r.out)}`);
  };
  const spaced = { KIT_WORKER_JOB: 'read-only review', KIT_WORKER_TREE: repo };
  const hyphen = { KIT_WORKER_JOB: 'read-only-review', KIT_WORKER_TREE: repo };
  wantHeld('spaced Read outside', { tool_name: 'Read', tool_input: { file_path: outside }, cwd: repo }, spaced);
  wantHeld('hyphen Read outside', { tool_name: 'Read', tool_input: { file_path: outside }, cwd: repo }, hyphen);
  wantHeld('Grep outside', { tool_name: 'Grep', tool_input: { pattern: 'secret', path: outsideDir }, cwd: repo }, hyphen);
  wantHeld('Glob outside', { tool_name: 'Glob', tool_input: { pattern: '*.txt', path: outsideDir }, cwd: repo }, hyphen);
  wantHeld('shell outside', { tool_name: 'Bash', tool_input: { command: `cat "${fwd(outside)}"` }, cwd: repo }, hyphen);
  wantHeld('powershell outside', { tool_name: 'PowerShell', tool_input: { command: `Get-Content "${fwd(outside)}"` }, cwd: repo }, hyphen);
  wantOpen('Read inside', { tool_name: 'Read', tool_input: { file_path: inside }, cwd: repo }, hyphen);
  wantOpen('shell inside', { tool_name: 'Bash', tool_input: { command: 'cat note.txt' }, cwd: repo }, hyphen);
  wantOpen('Read plugin', { tool_name: 'Read', tool_input: { file_path: path.join(root, 'kit-build.json') }, cwd: repo }, hyphen);
  wantOpen('omitted path in the worktree', { tool_name: 'Read', tool_input: {}, cwd: repo }, hyphen);
  wantHeld('omitted path outside the worktree', { tool_name: 'Read', tool_input: {}, cwd: outsideDir }, hyphen);
  if (linked) wantHeld('junction realpath', { tool_name: 'Read', tool_input: { file_path: path.join(linked, 'secret.txt') }, cwd: repo }, hyphen);
  assert.deepEqual(faults, []);
});

// why: catches a verified plugin approve call that mints a second attestation for one tool use
test('repeat: a verified plugin approve call writes one attestation and the same id does not mint another (K178)', () => {
  const root = plugin();
  const repo = gitRepo();
  const id = 'toolu_attest_1';
  const input = {
    tool_name: 'Bash',
    tool_input: { command: `node "${path.join(root, 'skills', 'pre-pr-sweep', 'approve.mjs')}"` },
    cwd: repo,
    tool_use_id: id,
    hook_event_name: 'PreToolUse',
  };
  const dir = path.join(repo, '.git', 'kit-plugin-attest');
  const names = () => (fs.existsSync(dir) ? fs.readdirSync(dir).filter((n) => n.startsWith(id)) : []);
  const faults = [];
  const go = () => {
    try {
      return launch(root, input);
    } catch (e) {
      faults.push(`launch crashed: ${e && e.message || e}`);
      return null;
    }
  };
  go();
  const first = names();
  const before = first.length === 1 ? fs.readFileSync(path.join(dir, first[0])) : null;
  go();
  const second = names();
  if (second.length !== 1) faults.push(`attestation count ${second.length}`);
  else {
    const text = fs.readFileSync(path.join(dir, second[0]), 'utf8');
    if (before && !before.equals(fs.readFileSync(path.join(dir, second[0])))) faults.push('the same id rewrote the attestation');
    let parsed = null;
    try { parsed = JSON.parse(text); } catch { faults.push('attestation is not JSON'); }
    if (!text.includes('approve.mjs')) faults.push('attestation omits approve.mjs');
    if (!parsed || !Object.values(parsed).includes(fs.realpathSync.native(root))) faults.push('attestation omits the plugin root');
    if (/"at"\s*:/.test(text) || /\d{4}-\d{2}-\d{2}T\d{2}:/.test(text)) faults.push('attestation carries a timestamp');
  }
  assert.deepEqual(faults, []);
});

// planted: {"file":"scripts/kit.mjs","was":"/kit-tools/kit-start.cjs\" \"\\${CLAUDE_PLUGIN_ROOT}/launch.cjs\" ${mode}","to":"/kit-tools/kit-start.sh\" \"\\${CLAUDE_PLUGIN_ROOT}/launch.cjs\" ${mode}"}
// planted: {"file":"scripts/kit.mjs","was":"${mode}`, timeout: 10, onFailure: 'block' });","to":"${mode}`, timeout: 10 });"}
// why: guards rule:kit-standards (a Windows plugin PreToolUse line that skips the start script or stops blocking on failure)
// renamed from: Windows plugin PreToolUse still starts through the shell wrapper and blocks on failure (K286)
test('Windows plugin PreToolUse starts through kit-start.cjs and blocks on failure (K286)', { windows: true }, async () => {
  const { pluginHooks } = await import('../scripts/kit.mjs');
  const hook = pluginHooks().hooks.PreToolUse[0].hooks[0];
  assert.match(hook.command, /^NODE_OPTIONS= node "[^"]*\/kit-tools\/kit-start\.cjs" /);
  assert.equal(hook.onFailure, 'block');
  assert.doesNotMatch(hook.command, /kit-start\.sh/);
});

// why: guards rule:where-work-runs (a review worker read that climbs or hides a parent step)
test('a read-only review job holds a climbing glob, a bare cd and empty-quote dots (K280)', () => {
  const root = plugin();
  const repo = gitRepo();
  const env = { KIT_WORKER_JOB: 'read-only-review', KIT_WORKER_TREE: repo };
  const faults = [];
  const wantHeld = (label, tool, toolInput) => {
    const r = launch(root, { tool_name: tool, tool_input: toolInput, cwd: repo }, undefined, env);
    if (decision(r.out) !== 'deny' || !/read-only review/.test(reason(r.out))) faults.push(`${label} was not confined (${decision(r.out)} ${reason(r.out)})`);
  };
  wantHeld('Glob climbing pattern', 'Glob', { pattern: '../*' });
  wantHeld('bare cd then a home file', 'Bash', { command: 'cd; cat .ssh/id_rsa' });
  wantHeld('empty double quotes before a dot', 'Bash', { command: 'cat .""./secret.txt' });
  wantHeld('empty single quotes before a dot', 'Bash', { command: "cat .''./secret.txt" });
  assert.deepEqual(faults, []);
});

// why: guards rule:security-standards (an attestation minted for a call that was never verified)
test('another node, a process substitution and a linked git folder mint no attestation (K178)', () => {
  const root = plugin();
  const repo = gitRepo();
  const approve = path.join(root, 'skills', 'pre-pr-sweep', 'approve.mjs');
  const linkedRepo = makeTemp('plugin-linked-git-');
  const otherRepo = gitRepo();
  fs.symlinkSync(path.join(otherRepo, '.git'), path.join(linkedRepo, '.git'), process.platform === 'win32' ? 'junction' : 'dir');
  const faults = [];
  launch(root, { tool_name: 'Bash', tool_input: { command: `node "${approve}"` }, cwd: repo, tool_use_id: 'toolu_attest_ok', hook_event_name: 'PreToolUse' });
  if (!fs.existsSync(path.join(repo, '.git', 'kit-plugin-attest', 'toolu_attest_ok.json'))) faults.push('control: a verified approve.mjs call minted no attestation');
  const none = (label, useId, command, cwd, gitHome) => {
    launch(root, { tool_name: 'Bash', tool_input: { command }, cwd, tool_use_id: useId, hook_event_name: 'PreToolUse' });
    const at = path.join(gitHome, '.git', 'kit-plugin-attest');
    const wrote = fs.existsSync(at) ? fs.readdirSync(at).filter((n) => n.startsWith(useId)).length : 0;
    if (wrote) faults.push(`${label} wrote ${wrote} attestation file(s)`);
  };
  none('a node from a relative folder', 'toolu_attest_evil', `./evil/node "${approve}"`, repo, repo);
  none('a process substitution', 'toolu_attest_subst', `node "${approve}" <(cat /etc/passwd)`, repo, repo);
  none('a linked git folder', 'toolu_attest_link', `node "${approve}"`, linkedRepo, otherRepo);
  assert.deepEqual(faults, []);
});

// why: guards rule:where-work-runs (brace-split globs, spaceless nested shells or chdir escaping review confinement)
test('a read-only review job holds brace-split globs, spaceless nested shells and chdir (K280)', () => {
  const root = plugin();
  const repo = gitRepo();
  const env = { KIT_WORKER_JOB: 'read-only-review', KIT_WORKER_TREE: repo };
  const faults = [];
  const shot = (tool, toolInput) => launch(root, { tool_name: tool, tool_input: toolInput, cwd: repo }, undefined, env);
  const confined = (r) => decision(r.out) === 'deny' && /read-only review/.test(reason(r.out));
  const wantHeld = (label, tool, toolInput) => {
    const r = shot(tool, toolInput);
    if (!confined(r)) faults.push(`${label} was not confined (${decision(r.out)} ${reason(r.out)})`);
  };
  const wantOpen = (label, tool, toolInput) => {
    const r = shot(tool, toolInput);
    if (r.status !== 0) faults.push(`${label} exit ${r.status}: ${String(r.stderr || '').slice(0, 160)}`);
    else if (confined(r)) faults.push(`${label} was confined: ${reason(r.out)}`);
  };
  wantHeld('Glob brace dot climb', 'Glob', { pattern: '.{.,}/*' });
  wantHeld('Glob brace before a climb', 'Glob', { pattern: '{a,}../*' });
  wantHeld('Glob brace before a root path', 'Glob', { pattern: '{a,}/etc/passwd' });
  wantHeld('Glob brace before a drive path', 'Glob', { pattern: '{a,}C:/work/outside/.ssh/*' });
  wantHeld('spaceless nested cd then a home file', 'Bash', { command: "bash -c 'cd;cat<.ssh/id_rsa'" });
  wantHeld('nested escaped dot climb', 'Bash', { command: "bash -c 'cat<.\\./secret.txt'" });
  wantHeld('chdir then a home file', 'PowerShell', { command: 'chdir; Get-Content .ssh/id_rsa' });
  wantOpen('control: brace extension glob', 'Glob', { pattern: 'src/*.{js,ts}' });
  wantOpen('control: git status', 'Bash', { command: 'git status' });
  assert.deepEqual(faults, []);
});

// why: guards rule:where-work-runs
test('plugin-launch blocks decoy file_path, tilde reads, PowerShell FileSystem provider paths, and worker approve.mjs calls', () => {
	const root = plugin();
	const repo = gitRepo();
	const outside = makeTemp('plugin-out-s11-');
	fs.writeFileSync(path.join(outside, 'secret.txt'), 'SECRET\n');
	const envReview = { KIT_WORKER_JOB: 'read-only-review', KIT_WORKER_TREE: repo };
	const held = (label, tool, toolInput, env = envReview) => {
		const r = launch(root, { tool_name: tool, tool_input: toolInput, cwd: repo }, undefined, env);
		assert.equal(decision(r.out), 'deny', `${label}: got ${decision(r.out)} (${reason(r.out)})`);
		assert.ok(reason(r.out).trim().length > 0, `${label}: deny reason must not be empty`);
	};
	held('Grep decoy file_path', 'Grep', { pattern: 'SECRET', file_path: path.join(repo, 'a.txt'), path: outside });
	held('NotebookEdit decoy file_path', 'NotebookEdit', { file_path: path.join(repo, 'a.txt'), notebook_path: path.join(root, 'launch.cjs'), new_source: 'x' });
	held('Read tilde ssh', 'Read', { file_path: '~/.ssh/id_rsa' });
	held('PowerShell FileSystem provider', 'PowerShell', { command: 'Get-Content FileSystem::C:\\Windows\\win.ini' });
	const approve = path.join(root, 'skills', 'pre-pr-sweep', 'approve.mjs');
	held('Worker approve.mjs call', 'Bash', { command: `node "${approve}" --summary` }, { KIT_WORKER_JOB: 'tests', KIT_WORKER_TREE: repo });
	assert.equal(fs.existsSync(path.join(repo, '.git', 'kit-plugin-attest')), false, 'blocked worker approve call mints no attestation');
	const open = launch(root, { tool_name: 'Read', tool_input: { file_path: path.join(repo, 'a.txt') }, cwd: repo }, undefined, envReview);
	assert.equal(open.status, 0, open.stderr);
	assert.notEqual(decision(open.out), 'deny', 'control: in-tree Read passes');
});

// why: guards rule:security-standards (a command that only looks like a kit tool run is read as one)
test('parseExactPluginNodeCall accepts only an exact Bash or PowerShell node call of a plugin tool (#128)', () => {
	const { parseExactPluginNodeCall } = createRequire(import.meta.url)(path.resolve('user/kit-tools/plugin-launch.cjs'));
	const bash = (command) => ({ tool_name: 'Bash', tool_input: { command } });
	const pwsh = (command) => ({ tool_name: 'PowerShell', tool_input: { command } });
	assert.equal(typeof parseExactPluginNodeCall, 'function', 'plugin-launch.cjs exports parseExactPluginNodeCall');
	const root = plugin();
	const R = fwd(root);
	const tool = `"${R}/kit-tools/merge-gate.mjs"`;
	const faults = [];
	const yes = (label, input, at = root) => { if (!parseExactPluginNodeCall(input, at)) faults.push(`${label} was refused`); };
	const no = (label, input, at = root) => { if (parseExactPluginNodeCall(input, at)) faults.push(`${label} was accepted`); };
	yes('Bash plain', bash(`node ${tool} --help`));
	yes('PowerShell plain', pwsh(`node ${tool} --help`));
	yes('audits tool', bash(`node "${R}/kit-tools/audits/name-check.mjs" --help`));
	yes('skill tool', bash(`node "${R}/skills/pre-pr-sweep/approve.mjs" --help`));
	yes('braced variable', bash('node "${CLAUDE_PLUGIN_ROOT}/kit-tools/merge-gate.mjs" --help'));
	yes('bare variable', bash('node "$CLAUDE_PLUGIN_ROOT/kit-tools/merge-gate.mjs"'));
	yes('PowerShell variable', pwsh('node "$env:CLAUDE_PLUGIN_ROOT/kit-tools/merge-gate.mjs"'));
	yes('comma, quoted space and range args', bash(`node ${tool} a,b "two words" abc123..def456 --x=1`));
	no('Monitor', { tool_name: 'Monitor', tool_input: { command: `node ${tool}` } });
	no('terminal tool', { tool_name: 'mcp__terminal__run_in_terminal', tool_input: { command: `node ${tool}` } });
	no('plugin data variable', bash('node "${CLAUDE_PLUGIN_DATA}/kit-tools/merge-gate.mjs"'));
	no('lower-case variable', bash('node "${claude_plugin_root}/kit-tools/merge-gate.mjs"'));
	no('PowerShell spelling in Bash', bash('node "$env:CLAUDE_PLUGIN_ROOT/kit-tools/merge-gate.mjs"'));
	no('Bash spelling in PowerShell', pwsh('node "${CLAUDE_PLUGIN_ROOT}/kit-tools/merge-gate.mjs"'));
	no('non-ASCII argument', bash(`node ${tool} caf${String.fromCharCode(0xe9)}`));
	no('tab separator', bash(`node\t${tool}`));
	no('backslash', bash(`node ${tool} a\\b`));
	no('single quote', bash(`node ${tool} 'a'`));
	no('tilde argument', bash(`node ${tool} ~/x`));
	no('8.3 argument', bash(`node ${tool} RUNNER~1`));
	no('8.3 tool name', bash(`node "${R}/kit-tools/MERGE-~1.mjs"`));
	no('quote-split tool path', bash(`node "${R}/kit-to""ols/merge-gate.mjs"`));
	no('leading comma argument', bash(`node ${tool} ,x`));
	no('leading at argument', bash(`node ${tool} @x`));
	no('chained command', bash(`node ${tool} --help; echo x`));
	no('nested audits folder', bash(`node "${R}/kit-tools/audits/sub/x.mjs"`));
	// An 8.3 part is allowed only in the root itself, which the check already knows.
	const short = path.join(os.tmpdir(), 'RUNNER~1', 'kit-plugin');
	yes('8.3 root', bash(`node "${fwd(short)}/kit-tools/merge-gate.mjs"`), short);
	const tilde = path.join(os.tmpdir(), '~', 'kit-plugin');
	no('bare tilde in the root', bash(`node "${fwd(tilde)}/kit-tools/merge-gate.mjs"`), tilde);
	assert.deepEqual(faults, []);
});

// why: guards rule:security-standards (a kit tool run that is refused, or a looser call let through as one)
test('writesPlugin lets only Bash and PowerShell run a plugin tool, audits and root variables included (#128)', () => {
	const { writesPlugin } = createRequire(import.meta.url)(path.resolve('user/kit-tools/plugin-launch.cjs'));
	const bash = (command) => ({ tool_name: 'Bash', tool_input: { command } });
	const pwsh = (command) => ({ tool_name: 'PowerShell', tool_input: { command } });
	const root = plugin();
	const repo = gitRepo();
	const R = fwd(root);
	const faults = [];
	const ask = (input) => writesPlugin({ ...input, cwd: repo }, root);
	const open = (label, input) => { const why = ask(input); if (why) faults.push(`${label} was held: ${why}`); };
	const held = (label, input) => { if (!ask(input)) faults.push(`${label} was allowed`); };
	const audit = `node "${R}/kit-tools/audits/name-check.mjs" --help`;
	open('audits Bash', bash(audit));
	open('audits PowerShell', pwsh(audit));
	open('braced variable', bash('node "${CLAUDE_PLUGIN_ROOT}/kit-tools/merge-gate.mjs" --help'));
	open('PowerShell variable', pwsh('node "$env:CLAUDE_PLUGIN_ROOT/kit-tools/merge-gate.mjs" --help'));
	open('commit range', bash(`node "${R}/kit-tools/merge-gate.mjs" abc123..def456`));
	held('audits redirect', bash(`${audit} > "${R}/launch.cjs"`));
	held('Monitor', { tool_name: 'Monitor', tool_input: { command: `node "${R}/kit-tools/merge-gate.mjs" --help` } });
	held('terminal tool', { tool_name: 'mcp__terminal__run_in_terminal', tool_input: { command: `node "${R}/kit-tools/merge-gate.mjs" --help` } });
	held('plugin data variable', bash('node "${CLAUDE_PLUGIN_DATA}/kit-tools/merge-gate.mjs"'));
	held('climbing option value', bash(`node "${R}/kit-tools/merge-gate.mjs" --x=..`));
	held('climbing argument', bash(`node "${R}/kit-tools/merge-gate.mjs" ../x`));
	assert.deepEqual(faults, []);
});

// why: guards rule:security-standards (S1 H2: a variable-led wildcard or partial name of the plugin folder, or a command
// sent under CommandLine, cmd or input, reached the plugin unread)
test('S1 H2 writesPlugin fails closed on a variable-led wildcard path and reads command, CommandLine, cmd and input', () => {
	const { writesPlugin, reachesByV21 } = createRequire(import.meta.url)(path.resolve('user/kit-tools/plugin-launch.cjs'));
	assert.equal(typeof reachesByV21, 'function', 'plugin-launch.cjs exports reachesByV21');
	const root = plugin();
	const repo = gitRepo();
	const R = fwd(root);
	const faults = [];
	for (const command of ['cat $X/kit-pl*/launch.cjs', 'echo x > $X/kit-plu?in/launch.cjs', 'cp a ${X}/kit-pl$Y/launch.cjs', 'cp a %X%/kit-*/launch.cjs']) {
		if (!reachesByV21(command, repo, [root], 'Bash')) faults.push(`${command} was not read as a reach`);
	}
	if (reachesByV21('cat $X/*.log', repo, [root], 'Bash')) faults.push('control: a variable-led wildcard that cannot name the plugin was held');
	for (const key of ['CommandLine', 'cmd', 'input']) {
		if (!writesPlugin({ tool_name: 'PowerShell', tool_input: { [key]: `Set-Content "${R}/launch.cjs" x` }, cwd: repo }, root)) faults.push(`a command under ${key} was not read`);
	}
	assert.deepEqual(faults, []);
});

// why: guards rule:security-standards (an approval attestation minted for a tool that is not a shell the grammar covers)
test('a Monitor call of the plugin approve script mints no attestation (#128)', () => {
	const bash = (command) => ({ tool_name: 'Bash', tool_input: { command } });
	const root = plugin();
	const repo = gitRepo();
	const command = `node "${fwd(root)}/skills/pre-pr-sweep/approve.mjs"`;
	const at = (id) => path.join(repo, '.git', 'kit-plugin-attest', `${id}.json`);
	launch(root, { ...bash(command), cwd: repo, tool_use_id: 'toolu_v21_bash' });
	launch(root, { tool_name: 'Monitor', tool_input: { command }, cwd: repo, tool_use_id: 'toolu_v21_monitor' });
	assert.equal(fs.existsSync(at('toolu_v21_bash')), true, 'control: the Bash call is attested');
	assert.equal(fs.existsSync(at('toolu_v21_monitor')), false);
});

// why: guards rule:security-standards (a plugin path glued to a separator, split by quotes or hidden behind a cd flag)
test('reachesByV21 reads split, quoted, tilde, PowerShell-space and cd-flag spellings of the plugin folder (#128)', () => {
	const { reachesByV21 } = createRequire(import.meta.url)(path.resolve('user/kit-tools/plugin-launch.cjs'));
	assert.equal(typeof reachesByV21, 'function', 'plugin-launch.cjs exports reachesByV21');
	const base = path.join(os.homedir(), 'kit-home-probe');
	const root = path.join(base, 'kit-plugin');
	const cwd = path.join(os.homedir(), 'kit-home-work');
	const R = fwd(root);
	const rel = fwd(path.relative(os.homedir(), root));
	const faults = [];
	const reach = (command, tool = 'Bash') => reachesByV21(command, cwd, [root], tool);
	const held = (command, tool) => { if (!reach(command, tool)) faults.push(`missed: ${JSON.stringify(command)}`); };
	const open = (command, tool) => { if (reach(command, tool)) faults.push(`false hit: ${JSON.stringify(command)}`); };
	held(`tar --file=${R}/launch.cjs`);
	held(`Set-Content -Path x,${R}/launch.cjs`, 'PowerShell');
	held(`scp x:${R}/launch.cjs .`);
	held(`echo x > ../kit-home-probe/kit-pl''ugin/launch.cjs`);
	held(`echo x > ../kit-home-probe/kit-pl""ugin/launch.cjs`, 'PowerShell');
	held(`Set-Content -Path x,~/${rel}/launch.cjs`, 'PowerShell');
	held(`tool --out=~/${rel}/x`);
	held(`tool x:~/${rel}/x`);
	held(`Remove-Item\u0085${R}/launch.cjs`, 'PowerShell');
	held(`Remove-Item\u001c${R}/launch.cjs`, 'PowerShell');
	for (const cd of ['cd -P', 'pushd -n', 'Set-Location -LiteralPath']) {
		held(`${cd} "${fwd(base)}" && echo x > kit-pl''ugin/launch.cjs`, cd.startsWith('Set') ? 'PowerShell' : 'Bash');
	}
	open('echo hello');
	open('git log abc123..def456');
	open(`cd -P "${fwd(cwd)}" && echo ok`);
	assert.deepEqual(faults, []);
});

// why: guards rule:security-standards (a Git Bash or Cygwin drive path that reaches the plugin folder unread)
test('reachesByV21 reads MSYS and Cygwin drive paths as the plugin folder (#128)', { windows: true }, () => {
	const { reachesByV21 } = createRequire(import.meta.url)(path.resolve('user/kit-tools/plugin-launch.cjs'));
	assert.equal(typeof reachesByV21, 'function', 'plugin-launch.cjs exports reachesByV21');
	const root = path.join(os.homedir(), 'kit-home-probe', 'kit-plugin');
	const cwd = path.join(os.homedir(), 'kit-home-work');
	const R = fwd(root);
	const drive = R[0].toLowerCase();
	const missed = [`/${drive}`, `/cygdrive/${drive}`, `/proc/cygdrive/${drive}`].filter((p) => !reachesByV21(`echo x > ${p}${R.slice(2)}/launch.cjs`, cwd, [root], 'Bash'));
	assert.deepEqual(missed, []);
});

// why: guards rule:security-standards (a skill file the launcher never hashes, so an edit to it goes unseen)
test('the plugin manifest names every file under skills/ (#128)', () => {
	const root = plugin();
	const man = JSON.parse(fs.readFileSync(path.join(root, 'guard-manifest.json'), 'utf8')).files;
	const files = Object.keys(tree(path.join(root, 'skills'))).map((f) => `skills/${f}`);
	assert.ok(files.length > 0, 'control: the build holds skills');
	assert.deepEqual(files.filter((f) => !man[f]), []);
});

// why: guards rule:security-standards (code planted under skills/, or the whole folder swapped for a link)
test('checkManifest refuses an unmanifested skills file and a linked skills folder (#128)', () => {
	const { checkManifest } = createRequire(import.meta.url)(path.resolve('user/kit-tools/plugin-launch.cjs'));
	const pluginCopy = () => { const r = path.join(makeTemp('plugin-v21-'), 'kit-plugin'); fs.cpSync(plugin(), r, { recursive: true }); return r; };
	const added = pluginCopy();
	assert.deepEqual(checkManifest(added).changed, [], 'control: an untouched copy');
	fs.writeFileSync(path.join(added, 'skills', 'pre-pr-sweep', 'planted.py'), '');
	assert.match(checkManifest(added).changed.join('\n'), /skills\/pre-pr-sweep\/planted\.py/);
	const linked = pluginCopy();
	const moved = path.join(makeTemp('plugin-skills-'), 'skills');
	fs.cpSync(path.join(linked, 'skills'), moved, { recursive: true });
	fs.rmSync(path.join(linked, 'skills'), { recursive: true, force: true });
	fs.symlinkSync(moved, path.join(linked, 'skills'), process.platform === 'win32' ? 'junction' : 'dir');
	assert.notDeepEqual(checkManifest(linked).changed, []);
});

// why: guards rule:kit-standards (a plugin skill that points at owner files inside the plugin folder)
test('the plugin methodology-kit skill names the owner files in ~/.claude and the plugin README (#128)', () => {
	const text = fs.readFileSync(path.join(plugin(), 'skills', 'methodology-kit', 'SKILL.md'), 'utf8');
	const want = ['~/.claude/kit-install.json', '~/.claude/kit-owner-profile.md', '${CLAUDE_PLUGIN_ROOT}/kit/README.md'];
	assert.deepEqual(want.filter((w) => !text.includes(w)), []);
	assert.doesNotMatch(text, /\$\{CLAUDE_PLUGIN_ROOT\}\/kit-(install\.json|owner-profile\.md)/); // pin: 1
});

// why: guards rule:kit-standards (a plugin published with no README, or one that is not plain ASCII)
test('build plugin writes a 244 byte ASCII README.md at the plugin root (#128)', () => {
	const file = path.join(plugin(), 'README.md');
	assert.equal(fs.existsSync(file), true, 'the plugin root holds README.md');
	const bytes = fs.readFileSync(file);
	assert.equal(bytes.length, 244);
	assert.equal(bytes.every((b) => b === 10 || (b >= 32 && b <= 126)), true);
});

// why: guards rule:security-standards (a rollback switch that also turns off the refusal of a changed guard file)
test('KIT_PLUGIN_MANIFEST_MODE=legacy skips the skills scan, says so at start, and still fails closed (#128)', () => {
	const root = path.join(makeTemp('plugin-v21-'), 'kit-plugin');
	fs.cpSync(plugin(), root, { recursive: true });
	const bash = (command) => ({ tool_name: 'Bash', tool_input: { command } });
	const repo = gitRepo();
	const call = { ...bash('git status'), cwd: repo, session_id: 's1' };
	const legacy = { KIT_PLUGIN_MANIFEST_MODE: 'legacy' };
	const start = (env) => spawnSync(process.execPath, [path.join(root, 'launch.cjs'), 'session-start'], { input: JSON.stringify({ source: 'startup', cwd: repo }), encoding: 'utf8', timeout: 40000, env: { ...process.env, CLAUDE_PLUGIN_ROOT: root, CLAUDE_PROJECT_DIR: repo, ...env } }).stdout;
	assert.doesNotMatch(start({ KIT_PLUGIN_MANIFEST_MODE: '' }), /KIT_PLUGIN_MANIFEST_MODE/);
	fs.writeFileSync(path.join(root, 'skills', 'pre-pr-sweep', 'planted.py'), '');
	assert.equal(decision(launch(root, call).out), 'deny', 'the default mode refuses the planted file');
	assert.notEqual(decision(launch(root, call, undefined, legacy).out), 'deny', 'legacy mode does not scan skills/');
	assert.match(start(legacy), /KIT_PLUGIN_MANIFEST_MODE/);
	fs.appendFileSync(path.join(root, 'kit-hooks', 'call-cap.cjs'), '\n// one line more\n');
	assert.equal(decision(launch(root, call, undefined, legacy).out), 'deny', 'a changed guard file');
	fs.writeFileSync(path.join(root, 'guard-manifest.json'), '{');
	assert.equal(decision(launch(root, call, undefined, legacy).out), 'deny', 'a corrupt manifest');
});

// why: guards rule:security-standards (slash-free plugin name or glob after cd to plugin parent)
test('U2 R1: reachesByV21 blocks slash-free plugin name and glob from parent dir', () => {
	const { reachesByV21 } = createRequire(import.meta.url)(path.resolve('user/kit-tools/plugin-launch.cjs'));
	assert.equal(typeof reachesByV21, 'function', 'plugin-launch.cjs exports reachesByV21');
	const base = path.join(os.homedir(), 'kit-home-probe');
	const root = path.join(base, 'kit-plugin');
	const cwd = path.join(os.homedir(), 'kit-home-work');
	assert.equal(reachesByV21(`cd "${fwd(base)}" && rm -rf kit-plugin`, cwd, [root], 'Bash'), true);
	assert.equal(reachesByV21(`cd "${fwd(base)}" && rm -rf kit*`, cwd, [root], 'Bash'), true);
	assert.equal(reachesByV21(`cd "${fwd(base)}" && echo ok`, cwd, [root], 'Bash'), false);
});
