// Build 5B U1 (v1.56.0): the multi-target kit engine (scripts/kit.mjs), the fail-closed start script
// (user/kit-tools/kit-start.cjs), the install-time cloud-push print (scripts/merge-on-green.mjs) and what they hold
// together. Each case installs or runs the real kit into a throwaway Claude folder and project, then reads what the
// owner's machine would hold. The contracts named here are the U1 plan's (docs/plans/build-5b-v1.56.0.md, U1-S1 to U1-S5).
import { test } from './harness.mjs';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import kitTemp from '../project/.claude/kit-temp.cjs';
import * as kit from '../scripts/kit.mjs';
import { mergeOnGreen, renderMergeOnGreen, readyMergePlan } from '../scripts/merge-on-green.mjs';
import { FAKE_PHRASE, canary, canaryRepo, makeKit, phraseLine } from './kit-helpers.mjs';

kitTemp.sessionRoot();
const KIT = path.resolve('.');
const sha = (b) => crypto.createHash('sha256').update(b).digest('hex');
const posix = (p) => p.split(path.sep).join('/');
const parse = (s) => { try { return JSON.parse(s); } catch { return null; } };
const read = (...p) => fs.readFileSync(path.join(KIT, ...p), 'utf8');

// An installed user layer and project in a throwaway Claude folder.
function installed() {
	const home = kitTemp.makeTemp('multi-home-');
	const proj = kitTemp.makeTemp('multi-proj-');
	spawnSync('git', ['init', '-q', '-b', 'main', proj]);
	kit.install({ kit: KIT, home, target: 'user' });
	kit.install({ kit: KIT, home, target: 'project', projectDir: proj });
	return { home, proj };
}

// A throwaway copy of what build() reads, for a case that breaks one of those files.
function kitCopy() {
	const dir = kitTemp.makeTemp('kit-copy-');
	for (const rel of ['rules', 'standards', 'user', 'project/.claude', 'kit.config.json']) fs.cpSync(path.join(KIT, rel), path.join(dir, rel), { recursive: true });
	return dir;
}

// The user settings after an install user that reads this Claude Code version, in the same Claude folder each time.
function installFor(home, version) {
	kit.install({ kit: KIT, home, target: 'user', claudeVersion: () => version });
	const settings = parse(fs.readFileSync(path.join(home, 'settings.json'), 'utf8'));
	return { settings, hooked: (settings.hooks.PreSkillShellCommand || []).length > 0, byKit: parse(fs.readFileSync(path.join(home, 'kit-install.json'), 'utf8')).disableSkillShellByKit };
}

// A fake `claude` on a PATH of its own, so a child kit.mjs reads the version this case names.
function fakeClaude(version) {
	const bin = kitTemp.makeTemp('fake-claude-');
	if (process.platform === 'win32') fs.writeFileSync(path.join(bin, 'claude.cmd'), `@echo ${version} (Claude Code)\r\n`);
	else fs.writeFileSync(path.join(bin, 'claude'), `#!/bin/sh\necho "${version} (Claude Code)"\n`, { mode: 0o755 });
	return bin;
}
function cliInstallUser(home, version) {
	const env = {};
	for (const [k, v] of Object.entries(process.env)) if (!/^(path|claude_code_remote|kit_claude_home|claude_config_dir)$/i.test(k)) env[k] = v;
	env.PATH = `${fakeClaude(version)}${path.delimiter}${process.env.PATH || process.env.Path || ''}`;
	env.KIT_CLAUDE_HOME = home;
	const r = spawnSync(process.execPath, [path.join(KIT, 'scripts', 'kit.mjs'), 'install', 'user', '--unreleased'], { cwd: KIT, encoding: 'utf8', env, timeout: 120000 });
	assert.equal(r.status, 0, `install user ran: ${r.stderr}${r.stdout.slice(-400)}`);
	return parse(fs.readFileSync(path.join(home, 'settings.json'), 'utf8'));
}

// A throwaway Claude folder holding kit-start.cjs, a stub launcher and the install record that hashes them, beside a
// project with a git folder (where the start script logs a block).
const STUB = {
	ack: "process.stdin.resume();process.stdin.on('end',()=>process.stdout.write('{\"kitAck\":true}'));",
	silent: "process.stdin.resume();process.stdin.on('end',()=>{});",
	braces: "process.stdin.resume();process.stdin.on('end',()=>process.stdout.write('{}'));",
	text: "process.stdin.resume();process.stdin.on('end',()=>process.stdout.write('all fine'));",
	crash: 'process.exit(1);',
	record: "const fs=require('fs');process.stdin.resume();process.stdin.on('end',()=>{fs.writeFileSync(process.env.KIT_STUB_OUT,JSON.stringify({argv:process.argv.slice(2),proto:process.env.KIT_START_PROTOCOL||null}));if(process.env.KIT_START_PROTOCOL==='1')process.stdout.write('{\"kitAck\":true}');});",
};
function rig(launcherText) {
	const home = kitTemp.makeTemp('start-home-');
	const proj = kitTemp.makeTemp('start-proj-');
	fs.mkdirSync(path.join(proj, '.git'));
	fs.mkdirSync(path.join(home, 'kit-tools'), { recursive: true });
	fs.mkdirSync(path.join(home, 'kit-hooks'), { recursive: true });
	const start = path.join(home, 'kit-tools', 'kit-start.cjs');
	fs.copyFileSync(path.join(KIT, 'user', 'kit-tools', 'kit-start.cjs'), start);
	if (fs.existsSync(path.join(KIT, 'user', 'kit-tools', 'kit-tools-util-core.mjs'))) fs.copyFileSync(path.join(KIT, 'user', 'kit-tools', 'kit-tools-util-core.mjs'), path.join(home, 'kit-tools', 'kit-tools-util-core.mjs'));
	const stub = path.join(home, 'kit-tools', 'stub-launch.cjs');
	fs.writeFileSync(stub, launcherText);
	fs.writeFileSync(path.join(home, 'kit-hooks', 'x.cjs'), '// a kit hook\n');
	const files = {
		'kit-tools/kit-start.cjs': sha(fs.readFileSync(start)),
		'kit-tools/stub-launch.cjs': sha(fs.readFileSync(stub)),
		'kit-hooks/x.cjs': sha(fs.readFileSync(path.join(home, 'kit-hooks', 'x.cjs'))),
	};
	fs.writeFileSync(path.join(home, 'kit-install.json'), JSON.stringify({ version: 'test', files }));
	return { home, proj, start, stub, out: path.join(home, 'stub-out.json') };
}
function runStart(r, event, args = [], launcher = r.stub) {
	const input = { hook_event_name: event, cwd: r.proj, tool_name: 'Bash', tool_input: { command: 'ls' }, source: 'startup' };
	return spawnSync(process.execPath, [r.start, launcher, ...args], { cwd: r.proj, input: JSON.stringify(input), encoding: 'utf8', env: { ...process.env, KIT_STUB_OUT: r.out }, timeout: 30000 });
}
const denies = (r) => { const o = parse(r.stdout); return Boolean(o && o.hookSpecificOutput && o.hookSpecificOutput.permissionDecision === 'deny'); };
const blocks = (r) => { const o = parse(r.stdout); return Boolean(o && o.continue === false && o.decision === 'block'); };

// why: catches an install that skips a file and still reports success while the merge is left undone (K295)
// planted: {"file":"scripts/kit.mjs","was":"export function assertZeroUnmergedSkips(","to":"export function assertZeroUnmergedSkipz("}
test('K295 kit.mjs assertZeroUnmergedSkips --strict blocks unmerged skip markers during build -> U1-S1', () => {
	assert.equal(typeof kit.assertZeroUnmergedSkips, 'function', 'kit.mjs exports assertZeroUnmergedSkips');
	const unmerged = { skipped: [{ file: '.claude/guard.cjs', reason: 'kept' }, { file: 'AGENTS.md', reason: 'kept' }], merged: ['AGENTS.md'] };
	assert.throws(() => kit.assertZeroUnmergedSkips(unmerged, { strict: true }), /\.claude\/guard\.cjs/, 'strict names the file that was skipped and not merged');
	assert.doesNotThrow(() => kit.assertZeroUnmergedSkips({ skipped: [{ file: 'AGENTS.md', reason: 'kept' }], merged: ['AGENTS.md'] }, { strict: true }), 'a skip the owner merged by hand is fine');
	assert.doesNotThrow(() => kit.assertZeroUnmergedSkips(unmerged, { strict: false }), 'without --strict an unmerged skip is only reported');
});

// why: catches a fold-back that dies on a directory where a file was expected, or follows a link out of the Claude folder (K296, K492)
test('K296 K492 kit.mjs walkSafe and foldBack contain EISDIR and junctions on ctx.home -> U1-S1', () => {
	assert.equal(typeof kit.walkSafe, 'function', 'kit.mjs exports walkSafe');
	const outside = kitTemp.makeTemp('walk-outside-');
	fs.writeFileSync(path.join(outside, 'secret.txt'), 'TOPSECRET\n');
	const root = kitTemp.makeTemp('walk-root-');
	fs.mkdirSync(path.join(root, 'sub'));
	fs.writeFileSync(path.join(root, 'a.txt'), 'a\n');
	fs.writeFileSync(path.join(root, 'sub', 'b.txt'), 'b\n');
	fs.symlinkSync(outside, path.join(root, 'link'), 'junction');
	const found = kit.walkSafe(root, new Set(), root).map((f) => posix(path.relative(root, f))).sort();
	assert.deepEqual(found, ['a.txt', 'sub/b.txt'], 'a link is never walked and nothing outside the root is listed');
	// The same on the Claude folder fold-back reads: a link under skills/ is neither read as a file nor followed.
	const home = kitTemp.makeTemp('fold-home-');
	kit.install({ kit: KIT, home, target: 'user' });
	fs.symlinkSync(outside, path.join(home, 'skills', 'evil'), 'junction');
	let thrown = null;
	let res = null;
	try { res = kit.foldBack({ kit: KIT, home, target: 'user' }); } catch (e) { thrown = e; }
	assert.equal(thrown, null, `foldBack did not throw (${thrown && thrown.code})`);
	assert.ok(!res.added.includes('skills/evil'), 'a link is not listed as new here');
	assert.doesNotMatch(res.report, /TOPSECRET/, 'nothing outside the Claude folder reaches the report');
});

// why: catches build text that cites a retired rule id, a build that dies before the builder-lessons file exists, and cues that cannot be checked (R2F-9)
// planted: {"file":"scripts/kit.mjs","was":"(rule:pre-pr-deep-sweep); a lighter tier","to":"(rule:sweep-tiers); a lighter tier"}
// planted: {"file":"scripts/kit.mjs","was":"(rule:swarm-contract, named in your brief)","to":"(rule:agent-team-adapter, named in your brief)"}
test('kit.mjs build repoints lines 904 and 2439 guards missing builder-lessons and validates cues and .agents/skills -> U1-S1', () => {
	const src = read('scripts', 'kit.mjs');
	assert.match(src, /\(rule:pre-pr-deep-sweep\); a lighter tier/, 'the overlay text cites the rule that exists now');
	assert.doesNotMatch(src, /rule:sweep-tiers/, 'no retired sweep-tiers id is left in kit.mjs');
	const bare = kitCopy();
	fs.rmSync(path.join(bare, 'rules', '_parts', 'builder-lessons.md'));
	const without = kit.build({ kit: bare }).get('user/skills/builder-rules/SKILL.md');
	assert.equal(typeof without, 'string', 'a kit with no builder-lessons file still builds');
	assert.doesNotMatch(without, /## Builder Lessons/, 'and adds no lessons part');
	const out = kit.build({ kit: KIT });
	const skill = out.get('user/skills/builder-rules/SKILL.md');
	assert.equal(typeof skill, 'string', 'build writes the builder-rules skill');
	assert.match(skill, /\(rule:swarm-contract, named in your brief\)/, 'the role skills cite the swarm contract');
	assert.doesNotMatch(skill, /rule:agent-team-adapter/, 'no retired adapter id is left in the role skills');
	const mirror = out.get('project/.agents/skills/pre-pr-sweep/approve.mjs');
	assert.equal(typeof mirror, 'string', 'build emits the tracked .agents/skills mirror');
	assert.equal(mirror, read('user', 'skills', 'pre-pr-sweep', 'approve.mjs'), 'the mirror is an exact copy of the user skill file');
	assert.deepEqual([...out.keys()].filter((k) => /^project\/\.agents\/skills\/[^/]+-rules\//.test(k)), [], 'the *-rules skills are not mirrored');
	assert.equal(typeof kit.validateCues, 'function', 'kit.mjs exports validateCues');
	const cues = JSON.parse(read('rules', 'cues.json')).cues;
	assert.deepEqual(kit.validateCues(cues), [], 'the shipped cues pass');
	assert.match(kit.validateCues([cues[0], { ...cues[1], when: cues[0].when }]).join('\n'), /when/, 'two cues with one trigger are named');
	assert.match(kit.validateCues([{ ...cues[0], quotes: [] }]).join('\n'), /quotes/, 'a cue with no quote is named');
});

// why: catches a build that ships a cue which can never fire or quotes nothing, because the validator is not called
// planted: {"file":"scripts/kit.mjs","was":"if (faults.length) throw new Error(`build: rules/cues.json","to":"if (faults.length > 99) throw new Error(`build: rules/cues.json"}
test('build() refuses a kit whose rules/cues.json holds an invalid cue, naming every fault', () => {
	const bad = kitCopy();
	const cues = [{ rule: 'a', when: '[unclosed', quotes: ['x'] }, { rule: 'b', when: 'fine', quotes: [] }];
	fs.writeFileSync(path.join(bad, 'rules', 'cues.json'), JSON.stringify({ cues }));
	assert.throws(() => kit.build({ kit: bad }), (e) => /cue 1 \(rule:a\): when does not compile/.test(e.message) && /cue 2 \(rule:b\): quotes/.test(e.message));
});

// why: catches a CRLF checkout on Windows that fails to build, drops role hooks, or writes different derived files
test('a CRLF checkout builds the same LF outputs, keeps role hooks and measures a path-scoped rule as scoped', () => {
	const crlfKit = kitCopy();
	const toCrlf = (f) => fs.writeFileSync(f, fs.readFileSync(f, 'utf8').replace(/\r?\n/g, '\r\n'));
	const walk = (d) => fs.readdirSync(d, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? walk(path.join(d, e.name)) : [path.join(d, e.name)]));
	for (const dir of ['rules', 'user/agents', 'user/skills']) for (const f of walk(path.join(crlfKit, dir))) toCrlf(f);
	const want = kit.build({ kit: KIT });
	let got;
	assert.doesNotThrow(() => { got = kit.build({ kit: crlfKit }); }, 'CRLF checkout builds without throwing');
	assert.deepEqual([...got.keys()].sort(), [...want.keys()].sort());
	assert.deepEqual([...got].filter(([rel, text]) => text !== want.get(rel)).map(([rel]) => rel), [], 'no output differs from the LF build');
	const role = fs.readFileSync(path.join(crlfKit, 'user', 'agents', 'builder.md'), 'utf8');
	let gotHooks;
	assert.doesNotThrow(() => { gotHooks = kit.roleHooksOf(role).hooks; }, 'CRLF role frontmatter parses');
	assert.deepEqual(gotHooks, kit.roleHooksOf(read('user', 'agents', 'builder.md')).hooks);
	const proj = kitTemp.makeTemp('crlf-rules-');
	fs.mkdirSync(path.join(proj, '.claude', 'rules'), { recursive: true });
	fs.writeFileSync(path.join(proj, '.claude', 'rules', 'scoped.md'), '---\r\npaths:\r\n  - "src/**"\r\n---\r\ntext\r\n');
	let measured;
	assert.doesNotThrow(() => { measured = kit.measure({ projectDir: proj }); }, 'CRLF path-scoped rule measures cleanly');
	assert.deepEqual(measured.files, [], 'a path-scoped rule is no start load');
});

// why: catches a scrub that fails every git worktree on its .git pointer file, which holds a home path
test('scrub skips a .git pointer file at any depth and still names a home path in a kit file', () => {
	const dir = kitTemp.makeTemp('scrub-tree-');
	const homePath = ['', 'home', 'pat', 'repo'].join('/');
	fs.mkdirSync(path.join(dir, 'sub'));
	for (const rel of ['.git', 'sub/.git']) fs.writeFileSync(path.join(dir, rel), `gitdir: ${homePath}/.git/worktrees/x\n`);
	fs.writeFileSync(path.join(dir, 'sub', 'note.md'), `see ${homePath}\n`);
	fs.symlinkSync(kitTemp.makeTemp('scrub-outside-'), path.join(dir, 'linked'), 'junction');
	let found;
	assert.doesNotThrow(() => { found = kit.scrub({ kit: dir }); }, 'scrub skips .git pointer files without throwing ENOTDIR');
	assert.deepEqual(found, [{ file: 'sub/note.md', line: 1, kind: 'path' }]);
});

// why: catches a status that calls the start script current after it was changed, and a plugin that ships a launcher its record does not hold (K511)
test('K511 kit.mjs guardFaults hashes kit-start.cjs and buildPlugin lists launch.cjs in files -> U1-S2', () => {
	const { home, proj } = installed();
	const status = () => kit.status({ kit: KIT, home, projectDir: proj, ahead: () => 0, protection: () => null, newest: () => null, inodes: () => ({ level: 'ok', text: '' }), claudeVersion: () => '2.1.340 (Claude Code)' });
	assert.doesNotMatch(status().text, /kit-start\.cjs/, 'a clean install names no start script');
	fs.appendFileSync(path.join(home, 'kit-tools', 'kit-start.cjs'), '\n// changed\n');
	const changed = status();
	assert.equal(changed.current, false, changed.text);
	assert.match(changed.text, /kit-start\.cjs changed outside install/);
	const recFile = path.join(home, 'kit-install.json');
	const rec = JSON.parse(fs.readFileSync(recFile, 'utf8'));
	delete rec.files['kit-tools/kit-start.cjs'];
	fs.writeFileSync(recFile, JSON.stringify(rec));
	assert.match(status().text, /kit-start\.cjs has no install record/);
	const out = path.join(kitTemp.makeTemp('plugin-out-'), 'kit');
	kit.buildPlugin({ kit: KIT, out });
	const stamp = JSON.parse(fs.readFileSync(path.join(out, 'kit-install.json'), 'utf8'));
	assert.equal(stamp.files['launch.cjs'], sha(fs.readFileSync(path.join(out, 'launch.cjs'))), 'the plugin record hashes launch.cjs');
});

// why: catches a start script that lets a hook through on empty output, or names the wrong event in its answer (Weekly #3, #14)
// planted: {"file":"user/kit-tools/kit-start.cjs","was":"KIT_START_PROTOCOL = '1'","to":"KIT_START_PROTOCOL = '0'"}
test('kit-start.cjs enforces KIT_START_PROTOCOL kitAck handshake event-aware deny and LAUNCHER file check -> U1-S2', () => {
	// A clean pass is {"kitAck":true} from the launcher and nothing to the host.
	let r = rig(STUB.ack);
	let out = runStart(r, 'PreToolUse');
	assert.equal(out.stdout, '', `the ack is stripped, so an allow is no output: ${out.stdout}`);
	// The launcher is handed the protocol and the arguments after its own path.
	r = rig(STUB.record);
	out = runStart(r, 'PreToolUse', ['pre-tool']);
	assert.equal(out.stdout, '', 'a launcher that sees the protocol acks, and the ack is stripped');
	const seen = parse(fs.readFileSync(r.out, 'utf8'));
	assert.equal(seen.proto, '1', 'the launcher runs with KIT_START_PROTOCOL=1');
	assert.deepEqual(seen.argv, ['pre-tool'], 'the mode reaches the launcher');
	// No ack, or no usable answer, is a deny on every blocking event.
	for (const [name, stub] of [['empty', STUB.silent], ['{}', STUB.braces], ['text', STUB.text]]) {
		for (const event of ['PreToolUse', 'PreSkillShellCommand', 'PermissionRequest']) {
			assert.equal(denies(runStart(rig(stub), event)), true, `${name} stdout on ${event} is a deny`);
		}
		assert.equal(blocks(runStart(rig(stub), 'ConfigChange')), true, `${name} stdout on ConfigChange is a block`);
	}
	// Events that carry output of their own pass it on whole.
	for (const event of ['SessionStart', 'PostToolUse']) assert.equal(runStart(rig(STUB.silent), event).stdout, '', `${event} with no output stays no output`);
	// A launcher that crashes is answered in the shape its event reads.
	assert.equal(denies(runStart(rig(STUB.crash), 'PreToolUse')), true, 'a crash on PreToolUse is a deny');
	for (const event of ['Stop', 'SubagentStop', 'UserPromptSubmit']) assert.equal(blocks(runStart(rig(STUB.crash), event)), true, `a crash on ${event} is a block`);
	// The launcher must be a file with bytes in it.
	r = rig(STUB.ack);
	fs.writeFileSync(r.stub, '');
	assert.equal(denies(runStart(r, 'PreToolUse')), true, 'an empty launcher file is a deny');
});

// why: catches settings that leave the Workflow tool, prompt cache and claude.ai skill sync at their open defaults (Weekly #4, #7, #9, #20)
test('kit.mjs wireGate and pluginHooks propagate Workflow deny promptCacheTtl UserPromptExpansion and ship-local off -> U1-S3', () => {
	const home = kitTemp.makeTemp('wire-home-');
	kit.install({ kit: KIT, home, target: 'user' });
	const s = parse(fs.readFileSync(path.join(home, 'settings.json'), 'utf8'));
	assert.equal(s.disableWorkflows, true, 'workflows are off');
	assert.equal(s.workflowKeywordTriggerEnabled, false);
	assert.equal(s.ultracode, false);
	assert.ok(((s.permissions || {}).deny || []).includes('Workflow'), 'the Workflow tool is denied');
	assert.equal(s.promptCacheTtl, '1h');
	assert.equal(s.subagentPromptCacheTtl, '5m');
	assert.equal(s.syncClaudeAiSkills, false);
	assert.deepEqual(s.skillOverrides, { 'ship-local': 'off', steward: 'off' });
	const expansion = (s.hooks.UserPromptExpansion || []).flatMap((e) => e.hooks || []);
	assert.ok(expansion.length > 0 && expansion.every((h) => h.onFailure === 'block'), 'UserPromptExpansion is wired and blocks on failure');
	const plugin = kit.pluginHooks().hooks;
	const pluginExpansion = (plugin.UserPromptExpansion || []).flatMap((e) => e.hooks || []);
	assert.ok(pluginExpansion.length > 0 && pluginExpansion.every((h) => h.onFailure === 'block'), 'the plugin wires UserPromptExpansion and blocks on failure');
	// A value the owner set stays: the kit seeds a key only where none is set.
	const own = kitTemp.makeTemp('wire-own-');
	fs.writeFileSync(path.join(own, 'settings.json'), JSON.stringify({ promptCacheTtl: '5m', subagentPromptCacheTtl: '1h' }));
	kit.install({ kit: KIT, home: own, target: 'user' });
	const kept = parse(fs.readFileSync(path.join(own, 'settings.json'), 'utf8'));
	assert.equal(kept.promptCacheTtl, '5m');
	assert.equal(kept.subagentPromptCacheTtl, '1h');
});

// why: catches a Claude Code that runs skill shell commands past the guards, and an import scan that reads text Claude Code never loads (Weekly #2, #11)
test('kit.mjs wireGate semver-gates PreSkillShellCommand and scans markdown skill-shell directives and imports -> U1-S3', () => {
	// claude 2.1.332 and up has the hook; the guard is wired on Bash and PowerShell and blocks on failure.
	const newer = cliInstallUser(kitTemp.makeTemp('semver-new-'), '2.1.340');
	const entries = (newer.hooks.PreSkillShellCommand || []);
	assert.ok(entries.length > 0, 'PreSkillShellCommand is wired on a new Claude Code');
	assert.ok(entries.every((e) => e.matcher === 'Bash|PowerShell' && (e.hooks || []).every((h) => h.onFailure === 'block')), 'matched to Bash and PowerShell, blocking on failure');
	assert.notEqual(newer.disableSkillShellExecution, true, 'a new Claude Code keeps skill shell commands, behind the hook');
	// 2.1.331 and below has no such hook: the kit turns skill shell commands off.
	const older = cliInstallUser(kitTemp.makeTemp('semver-old-'), '2.1.331');
	assert.equal(older.disableSkillShellExecution, true, 'an old Claude Code gets skill shell commands turned off');
	assert.equal((older.hooks.PreSkillShellCommand || []).length, 0, 'an old Claude Code gets no hook it would ignore');
	const plugin = kit.pluginHooks().hooks.PreSkillShellCommand || [];
	assert.ok(plugin.length > 0 && plugin.every((e) => e.matcher === 'Bash|PowerShell'), 'the plugin wires PreSkillShellCommand too');
	// The import scan reads markdown the way Claude Code does: code, comments, spans and indented lines import nothing; #anchor is dropped.
	const proj = kitTemp.makeTemp('imports-');
	for (const f of ['real', 'anchor', 'commented', 'tilde', 'indented', 'span']) fs.writeFileSync(path.join(proj, `${f}.md`), `${f}\n`);
	fs.writeFileSync(path.join(proj, 'CLAUDE.md'), [
		'Prose imports @real.md and @anchor.md#usage here.', '',
		'<!-- @commented.md -->', '',
		'~~~', '@tilde.md', '~~~', '',
		'    @indented.md', '',
		'Inline `@span.md` stays code.', ''].join('\n'));
	const m = kit.measure({ projectDir: proj });
	assert.deepEqual(m.files.map((f) => f.file).sort(), ['CLAUDE.md', 'anchor.md', 'real.md']);
	assert.deepEqual(m.unresolved, [], 'the #anchor suffix is not part of the file name');
});

// why: catches an unreadable Claude Code version, or another program's version line, read as one that has the hook
// planted: {"file":"scripts/kit.mjs","was":"return Boolean(m) && !semverAbove(SKILL_SHELL_HOOK_MIN, m[1]);","to":"return !m || !semverAbove(SKILL_SHELL_HOOK_MIN, m[1]);"}
test('an unknown Claude Code version gets skill shell commands turned off, and 2.1.332 is the first that gets the hook', () => {
	for (const version of [null, '', 'command not found', 'v2.1.340', 'node v22.11.0\n2.1.100 (Claude Code)']) {
		const r = installFor(kitTemp.makeTemp('semver-unknown-'), version);
		assert.equal(r.settings.disableSkillShellExecution, true, `${JSON.stringify(version)} turns skill shell commands off`);
		assert.equal(r.hooked, false, `${JSON.stringify(version)} wires no hook`);
	}
	for (const version of ['2.1.332', '2.1.332 (Claude Code)']) {
		const r = installFor(kitTemp.makeTemp('semver-edge-'), version);
		assert.equal(r.hooked, true, `${version} wires the hook`);
		assert.notEqual(r.settings.disableSkillShellExecution, true);
	}
});

// why: catches an upgrade that leaves skill shell commands off for good, or turns on ones the owner switched off
// planted: {"file":"scripts/kit.mjs","was":"delete settings.disableSkillShellExecution;","to":"void 0;"}
test('an upgrade past 2.1.332 clears the skill-shell switch the kit set, and keeps one the owner set', () => {
	const home = kitTemp.makeTemp('upgrade-home-');
	assert.equal(installFor(home, '2.1.300 (Claude Code)').byKit, true, 'the record says the kit turned it off');
	assert.equal(installFor(home, '2.1.300 (Claude Code)').byKit, true, 'a second install on the old version keeps that');
	// A run that cannot read settings.json must not forget whose switch it is.
	const settingsFile = path.join(home, 'settings.json');
	const good = fs.readFileSync(settingsFile, 'utf8');
	fs.writeFileSync(settingsFile, '{ not json');
	kit.install({ kit: KIT, home, target: 'user', claudeVersion: () => '2.1.340 (Claude Code)' });
	fs.writeFileSync(settingsFile, good);
	const up = installFor(home, '2.1.340 (Claude Code)');
	assert.equal('disableSkillShellExecution' in up.settings, false, 'the kit takes its own switch out');
	assert.equal(up.hooked, true);
	assert.equal(up.byKit, undefined);
	const own = kitTemp.makeTemp('upgrade-own-');
	fs.writeFileSync(path.join(own, 'settings.json'), JSON.stringify({ disableSkillShellExecution: true }));
	assert.equal(installFor(own, '2.1.300 (Claude Code)').byKit, undefined);
	assert.equal(installFor(own, '2.1.340 (Claude Code)').settings.disableSkillShellExecution, true, 'the owner\'s own switch stays');
});

// why: catches --strict dropped from the command line, so an install with an unmerged file still exits 0
// planted: {"file":"scripts/kit.mjs","was":"assertZeroUnmergedSkips(r, { strict });","to":"assertZeroUnmergedSkips(r, {});"}
test('install project --strict exits 1 naming a clashing file, and the same install without it exits 0', () => {
	const home = kitTemp.makeTemp('strict-home-');
	const proj = kitTemp.makeTemp('strict-proj-');
	spawnSync('git', ['init', '-q', '-b', 'main', proj]);
	installFor(home, '2.1.340 (Claude Code)');
	fs.mkdirSync(path.join(proj, 'standards'));
	fs.writeFileSync(path.join(proj, 'standards', 'loop-mode.md'), 'my own file\n');
	const env = { ...process.env, KIT_CLAUDE_HOME: home, CLAUDE_CONFIG_DIR: home };
	delete env.CLAUDE_CODE_REMOTE;
	delete env.CLAUDE_CODE_AUTO_COMPACT_WINDOW;
	const run = (...flags) => spawnSync(process.execPath, [path.join(KIT, 'scripts', 'kit.mjs'), 'install', 'project', proj, '--unreleased', ...flags], { cwd: KIT, encoding: 'utf8', env, timeout: 120000 });
	const strict = run('--strict');
	assert.equal(strict.status, 1, strict.stdout);
	assert.match(strict.stderr, /install --strict: .*standards\/loop-mode\.md/);
	const plain = run();
	assert.equal(plain.status, 0, `${plain.stderr}${plain.stdout.slice(-600)}`);
	assert.match(plain.stdout, /skipped standards\/loop-mode\.md/);
});

// why: catches a proof key written through a linked guard folder, or made where a session in the project can read it
test('install project writes no red-run.key through a linked guard folder, or into a Claude folder inside the project', () => {
	for (const which of ['kit-guard', 'the project record folder']) {
		const home = kitTemp.makeTemp('key-link-home-');
		const proj = kitTemp.makeTemp('key-link-proj-');
		const outside = kitTemp.makeTemp('key-link-outside-');
		const link = which === 'kit-guard' ? path.join(home, 'kit-guard') : kit.guardDir(home, proj);
		fs.mkdirSync(path.dirname(link), { recursive: true });
		fs.symlinkSync(outside, link, 'junction');
		assert.throws(() => kit.install({ kit: KIT, home, target: 'project', projectDir: proj }), /link or leads out/, which);
		assert.deepEqual(fs.readdirSync(outside), [], `nothing is written through ${which}`);
	}
	const proj = kitTemp.makeTemp('key-inside-');
	const home = path.join(proj, '.claude-home');
	const r = kit.install({ kit: KIT, home, target: 'project', projectDir: proj });
	assert.match((r.skipped.find((s) => s.file === 'red-run.key') || {}).reason || '', /inside this project/, 'the skip is named');
	assert.equal(fs.existsSync(path.join(kit.guardDir(home, proj), 'red-run.key')), false, 'no key is made');
});

// why: catches a retired user skill left behind in a project's .agents/skills mirror after an upgrade
// planted: {"file":"scripts/kit.mjs","was":"retiredKeys.push(mirror);","to":"retiredKeys.push();"}
test('install project retires the .agents/skills mirror of a retired user skill', () => {
	const ctx = makeKit();
	const mirror = path.join(ctx.kit, 'project', '.agents', 'skills', 'old', 'SKILL.md');
	fs.mkdirSync(path.dirname(mirror), { recursive: true });
	fs.writeFileSync(mirror, 'old skill\n');
	const run = () => kit.install({ kit: ctx.kit, home: ctx.home, target: 'project', projectDir: ctx.proj });
	run();
	const here = path.join(ctx.proj, '.agents', 'skills', 'old', 'SKILL.md');
	assert.equal(fs.existsSync(here), true);
	fs.rmSync(mirror);
	const config = JSON.parse(fs.readFileSync(path.join(ctx.kit, 'kit.config.json'), 'utf8'));
	fs.writeFileSync(path.join(ctx.kit, 'kit.config.json'), JSON.stringify({ ...config, retired: { user: ['skills/old/SKILL.md'] } }));
	assert.deepEqual(run().retired, ['.agents/skills/old/SKILL.md']);
	assert.equal(fs.existsSync(here), false);
});

// why: guards rule:agent-canary (a project whose index has only the swarm-contract row is checked against the file it names)
test('the canary and both phrase readers follow a swarm-contract index row, and an adapter row still wins over it', async () => {
	const dir = canaryRepo('Stale Template Phrase');
	const rules = (name, phrase) => fs.writeFileSync(path.join(dir, 'standards', name), `# Rules\n\n\`\`\`\nRULES\n${phraseLine(phrase)}\`\`\`\n`);
	const index = (...rows) => fs.writeFileSync(path.join(dir, 'standards', 'INDEX.md'), `| ID | Rule | File | Also called |\n|---|---|---|---|\n${rows.map(([id, file]) => `| ${id} | Title | \`standards/${file}\` | |`).join('\n')}\n`);
	const body = path.join(dir, 'notes.md');
	const readers = ['project/.claude/canary-phrase.mjs', 'user/kit-tools/audits/canary-phrase.mjs'];
	const holds = async (phrase, id) => {
		for (const rel of readers) {
			const { canaryPhrases } = await import(`../${rel}`);
			assert.deepEqual(canaryPhrases(dir, ''), [phrase], rel);
		}
		assert.equal(canary({ cwd: dir, hook_event_name: 'SubagentStop', agent_type: 'builder', agent_id: id, last_assistant_message: `${phrase}\ndone` }).status, 0, 'canary.cjs');
		fs.writeFileSync(body, `- Plans sync now. ${phrase}\n`);
		assert.match(spawnSync('node', [path.resolve('user/skills/release-notes/audit.mjs'), body, '1.0.0'], { encoding: 'utf8', cwd: dir }).stdout, /confirmation phrase/, 'release-notes audit');
	};
	rules('team-rules.md', FAKE_PHRASE);
	index(['swarm-contract', 'team-rules.md']);
	await holds(FAKE_PHRASE, 'swarm');
	// An index from before 2.0.0 holds both rows, the swarm contract first.
	rules('project-adapter.md', 'Oscar Kilo Nine Mike');
	index(['swarm-contract', 'team-rules.md'], ['agent-team-adapter', 'project-adapter.md']);
	await holds('Oscar Kilo Nine Mike', 'both');
});

// why: catches an install that overwrites the owner's model, and a session start that spends network calls on a compact (L6b, I2, R3-F8)
test('L6b I2 R3-F8 kit.mjs preserves custom model skips compact network calls adds origin self -> U1-S4', () => {
	const own = kitTemp.makeTemp('model-home-');
	fs.writeFileSync(path.join(own, 'settings.json'), JSON.stringify({ model: 'claude-custom-xyz', effortLevel: 'low' }));
	kit.install({ kit: KIT, home: own, target: 'user' });
	const kept = parse(fs.readFileSync(path.join(own, 'settings.json'), 'utf8'));
	assert.equal(kept.model, 'claude-custom-xyz', 'a model the owner chose stays');
	assert.equal(kept.effortLevel, 'low', 'an effort the owner chose stays');
	kit.install({ kit: KIT, home: own, target: 'user', setModel: true });
	const set = parse(fs.readFileSync(path.join(own, 'settings.json'), 'utf8'));
	assert.notEqual(set.model, 'claude-custom-xyz', '--set-model puts the table lead model back');
	const { home, proj } = installed();
	for (const source of ['compact', 'resume', 'clear']) {
		const calls = { claude: 0, remote: 0 };
		kit.sessionStartReport({ kit: KIT, home, projectDir: proj, source, session: 's1', env: {}, claudeVersion: () => { calls.claude += 1; return '2.1.340 (Claude Code)'; }, ahead: () => { calls.remote += 1; return { count: 0 }; } });
		assert.deepEqual(calls, { claude: 0, remote: 0 }, `${source} makes no claude --version or git ls-remote call`);
	}
	// What a full start learned is said again after a compact, from what it kept, with no new call.
	const start = (source, claudeVersion, ahead) => kit.sessionStartReport({ kit: KIT, home, projectDir: proj, source, session: 's2', env: {}, claudeVersion, ahead });
	const first = start('startup', () => '2.0.0 (Claude Code)', () => ({ count: 2, newest: 'v99.0.0' }));
	const never = () => { throw new Error('a restart ran a network call'); };
	for (const [source, text] of [['startup', first], ['compact', start('compact', never, never)]]) {
		assert.match(text, /Claude Code 2\.0\.0 is older than/, `${source} warns about the old Claude Code`);
		assert.match(text, /2 newer kit release\(s\), newest v99\.0\.0/, `${source} names the newer release`);
	}
});

// why: catches a proof key written inside the repo, readable by a session, or replaced on every install (Intake #10)
test('kit.mjs provisions out-of-repo 0600 red-run.key and writes kitScripts 64-hex allowlist in kit-install.json -> U1-S4', () => {
	const { home, proj } = installed();
	const keyFile = path.join(kit.guardDir(home, proj), 'red-run.key');
	const st = fs.lstatSync(keyFile, { throwIfNoEntry: false });
	assert.ok(st && st.isFile() && !st.isSymbolicLink(), `install provisions ${posix(keyFile)} as a plain file`);
	assert.equal(st.size, 32, 'the key is 32 random bytes');
	if (process.platform !== 'win32') assert.equal(st.mode & 0o777, 0o600, 'the key is owner read and write only');
	assert.ok(path.relative(proj, keyFile).startsWith('..'), 'the key sits outside the project');
	const first = fs.readFileSync(keyFile);
	kit.install({ kit: KIT, home, target: 'project', projectDir: proj });
	assert.deepEqual(fs.readFileSync(keyFile), first, 'a valid key survives a reinstall');
	const rec = parse(fs.readFileSync(path.join(home, 'kit-install.json'), 'utf8'));
	assert.equal(path.resolve(rec.kitRoot).toLowerCase(), KIT.toLowerCase(), 'kitRoot names the kit folder');
	const names = Object.keys(rec.kitScripts || {});
	assert.ok(names.some((n) => /test-run\.mjs$/.test(n)), 'the test runner is on the allowlist');
	for (const n of names) {
		assert.match(rec.kitScripts[n], /^[0-9a-f]{64}$/, `${n} holds a 64-hex SHA-256`);
		assert.equal(rec.kitScripts[n], sha(fs.readFileSync(path.join(KIT, n))), `${n} matches the kit's file`);
	}
});

// why: catches a session start that names a secret, or says nothing when an API key and a login both bill the session (Weekly #11, #17)
test('kit.mjs sessionStartReport surfaces key coexistence notice and read-only detectAgentsMdShadow without leaking secrets -> U1-S4', () => {
	const { home, proj } = installed();
	// Built at run time, so no secret-shaped value sits in the file.
	const fakeLogin = ['tok', 'SECRETLOGIN456'].join('-');
	const fakeKey = ['sk', 'ant', 'SECRETKEY123'].join('-');
	fs.writeFileSync(path.join(home, '.credentials.json'), JSON.stringify({ claudeAiOauth: { accessToken: fakeLogin } }));
	fs.mkdirSync(path.join(proj, 'sub'), { recursive: true });
	fs.writeFileSync(path.join(proj, 'sub', 'AGENTS.md'), 'rules a Claude session never loads\n');
	const before = sha(fs.readFileSync(path.join(proj, 'CLAUDE.md')));
	const apiKeyVar = ['ANTHROPIC', 'API', 'KEY'].join('_');
	const report = kit.sessionStartReport({ kit: KIT, home, projectDir: proj, source: 'startup', session: 's1', env: { [apiKeyVar]: fakeKey }, claudeVersion: () => '2.1.340 (Claude Code)', ahead: () => ({ count: 0 }), readOnly: true });
	assert.match(report, new RegExp(apiKeyVar), 'the key is named by its variable');
	assert.match(report, /OAuth|login|subscription|credentials/i, 'the login it competes with is named');
	assert.doesNotMatch(report, /SECRETKEY123|SECRETLOGIN456/, 'no secret value reaches the report');
	assert.match(report, /sub\/AGENTS\.md/, 'an AGENTS.md no CLAUDE.md imports is named');
	assert.equal(sha(fs.readFileSync(path.join(proj, 'CLAUDE.md'))), before, 'the check never edits CLAUDE.md');
});

// why: guard proof: merge-on-green prints per-repo cloud-push setup while keeping B5A ready-list merges intact
test('K298 merge-on-green prints per-repo cloud-push setup keeping B5A ready-list merges intact -> U1-S5', () => {
	const proj = kitTemp.makeTemp('cloud-proj-');
	spawnSync('git', ['init', '-q', '-b', 'main', proj]);
	spawnSync('git', ['-C', proj, 'remote', 'add', 'origin', 'https://github.com/acme/widgets.git']);
	const home = kitTemp.makeTemp('cloud-home-');
	const off = mergeOnGreen({ home, projectDir: proj, gh: () => ({ status: 1, stdout: '' }), protection: () => null, platform: 'linux' });
	assert.equal(off.steps.find((s) => s.id === 'cloud-push'), undefined, 'cloud push stays off by default');
	const on = mergeOnGreen({ home, projectDir: proj, gh: () => ({ status: 1, stdout: '' }), protection: () => null, platform: 'linux', cloudPush: true });
	const step = on.steps.find((s) => s.id === 'cloud-push');
	assert.ok(step, 'the cloud push step is there when asked for');
	const lines = step.lines.join('\n');
	assert.match(lines, /acme\/widgets/, 'the setup names this repo');
	assert.match(lines, /project instructions/i, 'the setup gives the project instructions to paste');
	assert.match(renderMergeOnGreen(on).join('\n'), /project instructions/i, 'install prints it');
	// K407: the ready list keeps its per-unit tests and flags a file the map does not name.
	const plan = readyMergePlan([{ id: 'u1', files: ['a.mjs'] }, { id: 'u2', files: ['b.mjs'] }], { 'a.mjs': ['t2.test.mjs', 't1.test.mjs'] });
	assert.deepEqual(plan, [{ unit: 'u1', tests: ['t1.test.mjs', 't2.test.mjs'] }, { unit: 'u2', tests: [] }]);
	assert.equal(plan[0].unmapped, false);
	assert.deepEqual(plan[1].unmappedFiles, ['b.mjs']);
});

// why: catches a start script that lets an empty answer through, a key that is a link, and a skill-shell directive hidden in a fence form the scan misses
test('bypass: kit-start.cjs rejects empty stdout and kit.mjs rejects symlinked red-run.key or bang-fence directive -> U1-S2', () => {
	for (const text of [STUB.silent, "process.stdin.resume();process.stdin.on('end',()=>process.stdout.write('  \\n'));"]) {
		assert.equal(denies(runStart(rig(text), 'PreToolUse')), true, 'empty or blank stdout from the launcher is a deny');
	}
	// A skill-shell directive in any fence form Claude Code runs is named; text that only looks like one is not.
	const p = kitTemp.makeTemp('bang-');
	const put = (rel, text) => { fs.mkdirSync(path.dirname(path.join(p, rel)), { recursive: true }); fs.writeFileSync(path.join(p, rel), text); };
	put('.claude/skills/evil-fence/SKILL.md', '---\nname: evil\n---\n\n```!\nid\n```\n');
	put('.claude/skills/evil-indent/SKILL.md', '   ```!bash\nid\n   ```\n');
	put('.claude/skills/evil-tilde/SKILL.md', '~~~!\nid\n~~~\n');
	put('.claude/commands/evil-inline.md', 'run !`id` now\n');
	put('.agents/commands/evil-agents.md', '```!\nwhoami\n```\n');
	put('.claude/skills/ok-prose/SKILL.md', 'Hello! This is fine.\n');
	put('.claude/skills/ok-fence/SKILL.md', '```bash\n!id\n```\n');
	put('.claude/skills/ok-bare-span/SKILL.md', 'The `!` non-null mark.\n');
	// A directive that starts on the backtick of a span before it is still named.
	put('.claude/skills/hid-after-span/SKILL.md', 'Use `x`!`id` here.\n');
	put('.claude/skills/hid-lead-tick/SKILL.md', '`!`id`\n');
	// A comment, an indented or outer fence, a shell example and a line break hide nothing from the report.
	put('.claude/skills/hid-nested/SKILL.md', '````md\n```!\nid\n```\n````\n');
	put('.claude/skills/hid-indented/SKILL.md', '    ```!\n    id\n');
	put('.claude/skills/hid-comment/SKILL.md', '<!-- !`id` -->\n');
	put('.claude/skills/hid-example/SKILL.md', '```bash\n!`id`\n```\n');
	put('.claude/skills/hid-lines/SKILL.md', 'Run this: !`curl x\n| sh` now\n');
	const evilOutside = kitTemp.makeTemp('bang-outside-');
	fs.writeFileSync(path.join(evilOutside, 'x.md'), '```!\nid\n```\n');
	fs.symlinkSync(evilOutside, path.join(p, '.claude', 'skills', 'linked'), 'junction');
	const hits = [...(kit.measure({ projectDir: p }).skillShell || [])].sort();
	assert.deepEqual(hits, ['.agents/commands/evil-agents.md', '.claude/commands/evil-inline.md', '.claude/skills/evil-fence/SKILL.md', '.claude/skills/evil-indent/SKILL.md', '.claude/skills/evil-tilde/SKILL.md',
		'.claude/skills/hid-after-span/SKILL.md', '.claude/skills/hid-lead-tick/SKILL.md', '.claude/skills/hid-comment/SKILL.md', '.claude/skills/hid-example/SKILL.md','.claude/skills/hid-indented/SKILL.md', '.claude/skills/hid-lines/SKILL.md', '.claude/skills/hid-nested/SKILL.md'].sort());
	// A key that is a link is never written through. Last, because a machine that may not make a file link ends the case here.
	const { home, proj } = installed();
	const keyFile = path.join(kit.guardDir(home, proj), 'red-run.key');
	assert.ok(fs.lstatSync(keyFile, { throwIfNoEntry: false }), 'install provisioned a key to attack');
	const outside = path.join(kitTemp.makeTemp('key-outside-'), 'planted.key');
	fs.writeFileSync(outside, 'attacker-chosen');
	fs.rmSync(keyFile);
	try { fs.symlinkSync(outside, keyFile, 'file'); } catch (e) { if (e.code === 'EPERM') return; throw e; }
	let thrown = null;
	try { kit.install({ kit: KIT, home, target: 'project', projectDir: proj }); } catch (e) { thrown = e; }
	assert.equal(fs.readFileSync(outside, 'utf8'), 'attacker-chosen', 'install never writes through the link');
	assert.ok(thrown ? /red-run\.key|link/i.test(thrown.message) : !fs.lstatSync(keyFile).isSymbolicLink(), 'a linked key is refused or replaced, never kept');
});

// why: catches a start script that runs a launcher it cannot find or whose bytes changed since install, and says nothing about it
// planted: {"file":"user/kit-tools/kit-start.cjs","was":"kit-guard-open.log","to":"kit-guard-open.lox"}
test('fail-closed: kit-start.cjs given missing LAUNCHER or tampered hash denies hook and failure is logged -> U1-S2', () => {
	// A launcher path that is not there.
	let r = rig(STUB.ack);
	let out = runStart(r, 'PreToolUse', [], path.join(r.home, 'kit-tools', 'gone-launch.cjs'));
	assert.equal(denies(out), true, `a missing launcher is a deny: ${out.stdout}`);
	assert.match(parse(out.stdout).hookSpecificOutput.permissionDecisionReason, /missing|not a file/i);
	// A launcher whose bytes changed since install, one that would answer allow.
	r = rig(STUB.ack);
	fs.appendFileSync(r.stub, '\n// changed after install\n');
	out = runStart(r, 'PreToolUse');
	assert.equal(denies(out), true, `a changed launcher is a deny: ${out.stdout}`);
	assert.match(parse(out.stdout).hookSpecificOutput.permissionDecisionReason, /no longer matches|changed|tamper/i);
	const log = path.join(r.proj, '.git', 'kit-guard-open.log');
	assert.ok(fs.existsSync(log), 'the block is logged in the git folder');
	const row = parse(fs.readFileSync(log, 'utf8').trim().split('\n').pop());
	assert.equal(row && row.hook, 'kit-start');
	assert.match(String(row && row.cause), /launch/i, 'the log names the launcher');
	// The start script itself is held to its record too.
	r = rig(STUB.ack);
	fs.appendFileSync(r.start, '\n// changed after install\n');
	assert.equal(denies(runStart(r, 'PreToolUse')), true, 'a changed start script is a deny');
	// And a clean one passes, so none of the above is a script that denies everything.
	assert.equal(runStart(rig(STUB.ack), 'PreToolUse').stdout, '');
});

// U1 (v1.56.0): the user settings start the guard launcher through kit-start.cjs, which clears NODE_OPTIONS before node
// loads, and the plugin does the same for the events that can stop a call. The sh start script (R7.2) is retired.
// why: guards rule:outward-acts (a launcher line that no longer clears NODE_OPTIONS, or that skips the start script, is not the line install wrote)
test('kit-multi-install tests multi-target install and guards-outside standalone retest updates lines 945 to 948 keeping R7.2 intact -> U1-S2', () => {
	const { home, proj } = installed();
	const s = JSON.parse(fs.readFileSync(path.join(home, 'settings.json'), 'utf8'));
	const launch = (list) => list.find((e) => JSON.stringify(e).includes('kit-launch'));
	const pre = launch(s.hooks.PreToolUse).hooks[0];
	assert.match(pre.command, /^NODE_OPTIONS= '[^']+' '[^']*\/kit-tools\/kit-start\.cjs' '[^']*\/kit-tools\/kit-launch\.cjs'$/, 'PreToolUse clears NODE_OPTIONS and runs kit-start.cjs, with kit-launch.cjs named');
	assert.equal(pre.onFailure, 'block');
	const cfg = launch(s.hooks.ConfigChange).hooks[0];
	assert.match(cfg.command, /kit-launch\.cjs' config-change$/);
	assert.equal(cfg.onFailure, 'block');
	const st = kit.status({ kit: KIT, home, projectDir: proj, ahead: () => 0, protection: () => null, newest: () => null, inodes: () => ({ level: 'ok', text: '' }), claudeVersion: () => '2.1.325 (Claude Code)' });
	assert.doesNotMatch(st.text, /launcher is not wired/, 'status calls the new line wired');
	const files = JSON.parse(fs.readFileSync(path.join(home, 'kit-install.json'), 'utf8')).files;
	for (const name of ['kit-start.cjs', 'kit-approve.cjs']) {
		assert.ok(fs.existsSync(path.join(home, 'kit-tools', name)), `${name} is installed`);
		assert.ok(files[`kit-tools/${name}`], `${name} is in the install record`);
	}
	assert.ok(!fs.existsSync(path.join(home, 'kit-tools', 'kit-start.sh')), 'the sh start script is retired (U1)');
	assert.equal(files['kit-tools/kit-start.sh'], undefined, 'and gone from the install record');
	// An upgrade from an install that still holds the sh start script removes it, and the old file is never kept beside the new one.
	// The older install wrote the file and recorded its hash, which is what lets a later install remove it.
	const old = '#!/bin/sh\nexit 0\n';
	fs.writeFileSync(path.join(home, 'kit-tools', 'kit-start.sh'), old);
	const recFile = path.join(home, 'kit-install.json');
	const rec = JSON.parse(fs.readFileSync(recFile, 'utf8'));
	rec.files['kit-tools/kit-start.sh'] = crypto.createHash('sha256').update(old).digest('hex');
	fs.writeFileSync(recFile, JSON.stringify(rec));
	const up = kit.install({ kit: KIT, home, target: 'user' });
	assert.ok(up.retired.includes('kit-tools/kit-start.sh'), `the upgrade reports it retired: ${JSON.stringify(up.retired)}`);
	assert.equal(JSON.parse(fs.readFileSync(recFile, 'utf8')).files['kit-tools/kit-start.sh'], undefined, 'and drops it from the record');
	assert.ok(!fs.existsSync(path.join(home, 'kit-tools', 'kit-start.sh')), 'an upgrade removes a leftover kit-start.sh');
	assert.ok(fs.existsSync(path.join(home, 'kit-tools', 'kit-start.cjs')), 'and keeps kit-start.cjs');
	const plugin = kit.pluginHooks().hooks;
	const lineOf = (event) => (plugin[event] || []).flatMap((e) => e.hooks || []).map((h) => h.command).join('\n');
	for (const event of ['PreToolUse', 'PreSkillShellCommand', 'ConfigChange']) assert.match(lineOf(event), /^NODE_OPTIONS= .*kit-start\.cjs/, `the plugin starts ${event} through kit-start.cjs`);
	assert.match(lineOf('PreToolUse'), /launch\.cjs/, 'and keeps the launcher named');
	for (const event of ['SessionStart', 'UserPromptSubmit', 'UserPromptExpansion', 'SubagentStop']) assert.doesNotMatch(lineOf(event), /kit-start/, `${event} runs the launcher directly`);
});

// SPOF-12 (v2.3.0): user/kit-tools/lock-core.cjs is the one lock every kit tool and both pre-push hooks load by path, so
// install user must land it, the install record must hash it, and the CI install check must name it with the other guard
// files a hook loads by path. A hook that loads a kit-tools file the check does not name could go silent on a real machine.

// why: guards rule:outward-acts (install user must land lock-core.cjs and hash it in kit-install.json)
test('SPOF-12 install user lands kit-tools/lock-core.cjs and the install record holds its hash', () => {
	assert.ok(fs.existsSync(path.join(KIT, 'user', 'kit-tools', 'lock-core.cjs')), 'user/kit-tools/lock-core.cjs exists in the kit');
	const { home } = installed();
	const at = path.join(home, 'kit-tools', 'lock-core.cjs');
	assert.ok(fs.existsSync(at), 'install user landed kit-tools/lock-core.cjs');
	const rec = parse(fs.readFileSync(path.join(home, 'kit-install.json'), 'utf8'));
	assert.equal(rec.files['kit-tools/lock-core.cjs'], sha(fs.readFileSync(at)), 'the install record hashes the landed lock-core.cjs');
});

// why: catches SPOF-12 scripts/ci-install-check.mjs not checking that lock-core.cjs landed, so a kit that forgets to ship it passes CI
test('SPOF-12 ci-install-check.mjs names kit-tools/lock-core.cjs among the guard files install user must land', () => {
	const LANDED_LOOP = /for \(const rel of \[([^\]]*)\]\) \{\s*say\(fs\.existsSync\(path\.join\(home, \.\.\.rel\.split\('\/'\)\)\), `install user landed \$\{rel\}`\)/;
	const m = LANDED_LOOP.exec(read('scripts', 'ci-install-check.mjs'));
	assert.ok(m, 'the landed-guard-files loop is still there');
	assert.match(m[1], /'kit-tools\/lock-core\.cjs'/, `lock-core.cjs is in the landed list: ${m[1]}`);
	for (const keep of ['kit-tools/spof20-core.cjs', 'kit-hooks/judgment-guard.cjs', 'kit-tools/judgment-guard.mjs']) assert.ok(m[1].includes(`'${keep}'`), `${keep} stays in the landed list`);
});

// why: guards rule:outward-acts (every kit-tools file a pre-push hook loads by path is checked as landed by ci-install-check.mjs)
test('SPOF-12 every kit-tools file a pre-push hook loads by path is checked as landed, and OTHER_GUARD keeps its three-part rows', () => {
	const LANDED_LOOP = /for \(const rel of \[([^\]]*)\]\) \{\s*say\(fs\.existsSync\(path\.join\(home, \.\.\.rel\.split\('\/'\)\)\), `install user landed \$\{rel\}`\)/;
	const src = read('scripts', 'ci-install-check.mjs');
	const m = LANDED_LOOP.exec(src);
	assert.ok(m, 'the landed-guard-files loop is still there');
	const landed = new Set([...m[1].matchAll(/'([^']+)'/g)].map((x) => x[1]));
	// Files the install check tests in other ways (the approver, the start script, the launcher) need not be in this list.
	const checkedElsewhere = new Set(['kit-tools/kit-approve.cjs', 'kit-tools/kit-start.cjs', 'kit-tools/kit-launch.cjs']);
	for (const rel of ['.githooks/pre-push', 'project/.githooks/pre-push']) {
		const active = read(...rel.split('/')).split(/\r?\n/).filter((l) => !/^\s*#/.test(l)).join('\n');
		const loaded = new Set([...active.matchAll(/user\/kit-tools\/([A-Za-z0-9._-]+\.(?:cjs|mjs))/g)].map((x) => `kit-tools/${x[1]}`));
		assert.ok(loaded.has('kit-tools/lock-core.cjs'), `${rel} loads kit-tools/lock-core.cjs by path`);
		for (const f of loaded) assert.ok(landed.has(f) || checkedElsewhere.has(f), `${rel} loads ${f}, which ci-install-check.mjs must check as landed`);
	}
	const block = /const OTHER_GUARD = \[([\s\S]*?)\n\t\t\];/.exec(src);
	assert.ok(block, 'the OTHER_GUARD list is still in ci-install-check.mjs');
	const rows = block[1].split('\n').filter((l) => /^\t\t\t\[\//.test(l));
	assert.ok(rows.length >= 3, `OTHER_GUARD keeps its rows (${rows.length})`);
	for (const row of rows) assert.match(row, /^\t\t\t\[\/.*\/, \/.*\/, '[^']+'\],?$/, `each OTHER_GUARD row is a command pattern, a held-text pattern and a named reason: ${row}`);
});

// why: catches git-aware scrub breaking linked worktree .git pointer handling or .git/info/exclude armed hooks
test('EVT-0441 scrub in a linked git worktree skips .git pointer and info-excluded armed hooks while catching tracked leaks', () => {
	const root = kitTemp.makeTemp('scrub-wt-pin-');
	const mainRepo = path.join(root, 'main');
	const wt = path.join(root, 'wt');
	const homePath = ['', 'home', 'pat', 'repo'].join('/');
	fs.mkdirSync(mainRepo);
	const run = (d, ...a) => {
		const r = spawnSync('git', ['-C', d, '-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'commit.gpgsign=false', ...a], { encoding: 'utf8' });
		assert.equal(r.status, 0, `git ${a.join(' ')} failed: ${r.stderr}`);
	};
	run(mainRepo, 'init', '-q', '-b', 'main');
	fs.mkdirSync(path.join(mainRepo, 'sub'), { recursive: true });
	fs.writeFileSync(path.join(mainRepo, 'sub', 'tracked.md'), `see ${homePath}\n`);
	run(mainRepo, 'add', 'sub/tracked.md');
	run(mainRepo, 'commit', '-q', '-m', 'init');
	fs.mkdirSync(path.join(mainRepo, '.git', 'info'), { recursive: true });
	fs.appendFileSync(path.join(mainRepo, '.git', 'info', 'exclude'), '\n.agents/hooks.json\n.claude/settings.local.json\n');
	run(mainRepo, 'worktree', 'add', '-q', '-b', 'wt-pin', wt);
	fs.mkdirSync(path.join(wt, '.agents'), { recursive: true });
	fs.mkdirSync(path.join(wt, '.claude'), { recursive: true });
	fs.writeFileSync(path.join(wt, '.agents', 'hooks.json'), `{"cmd":"${homePath}/hook.cjs"}\n`);
	fs.writeFileSync(path.join(wt, '.claude', 'settings.local.json'), `{"dir":"${homePath}"}\n`);
	assert.deepEqual(kit.scrub({ kit: wt }), [{ file: 'sub/tracked.md', line: 1, kind: 'path' }]);
	assert.deepEqual(
		kit.scrub({ kit: wt, includeIgnored: true }).map((h) => h.file).sort(),
		['.agents/hooks.json', '.claude/settings.local.json', 'sub/tracked.md'],
	);
});
