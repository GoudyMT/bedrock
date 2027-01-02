// Build 4, U1 (v1.55.0): the settings file, the two launchers, the Antigravity adapter and the recall arms, hardened
// against what the weekly intake items and the pre-kickoff housekeeping found. Every test loads a module that U1 changes
// through a namespace, and asserts that each new export is there before it calls it, so a missing change fails on an
// assertion and never on an import or a type error. Secret-shaped values are joined at run time.
import { test } from './harness.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { createRequire } from 'node:module';
import { spawnSync } from 'node:child_process';
import kitTemp from '../project/.claude/kit-temp.cjs';
import * as kitMod from '../scripts/kit.mjs';
const { buildPlugin } = kitMod;
import * as arms from '../scripts/recall-arms.mjs';
import { readRedRunKey } from '../user/kit-tools/contracts.mjs';

kitTemp.sessionRoot();
const require = createRequire(import.meta.url);
const KIT = path.resolve('.');
const LAUNCH = path.resolve('user/kit-tools/kit-launch.cjs');
const PLUGIN_LAUNCH = path.resolve('user/kit-tools/plugin-launch.cjs');
const ADAPTER = path.resolve('user/kit-tools/agy-adapter.cjs');
const SETTINGS = path.resolve('project/.claude/settings.json');
const NOW = 1700000000000;
const SECRET = ['sk', 'ant', 'api03', 'u1probe'].join('-');
const sha = (b) => crypto.createHash('sha256').update(b).digest('hex');
const posix = (p) => String(p).split(path.sep).join('/');
const git = (cwd, ...a) => spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'commit.gpgsign=false', '-C', cwd, ...a], { encoding: 'utf8' });

// A module's export, asserted to be a function before any call, so a missing export is an assertion and never a TypeError.
function need(mod, name, where) {
	assert.equal(typeof mod[name], 'function', `${where} does not export ${name}`);
	return mod[name];
}
// The same check for a test that reports every fault at once: a missing export is one fault, and the rest still runs.
function soft(mod, name, where, faults) {
	if (typeof mod[name] === 'function') return mod[name];
	faults.push(`${where} does not export ${name}`);
	return null;
}
// How a check reports a hold differs by module (a reason text, a list, an object); each of these reads one answer.
const held = (r) => (Array.isArray(r) ? r.length > 0 : typeof r === 'string' ? r !== '' : Boolean(r) && typeof r === 'object' ? r.ok === false || r.valid === false || (Array.isArray(r.problems) && r.problems.length > 0) : r === false);
const lagged = (r) => (Array.isArray(r) ? r.filter(Boolean).length > 0 : typeof r === 'string' ? r !== '' : Boolean(r) && typeof r === 'object' ? r.lag === true || r.ok === false || (Array.isArray(r.lag) && r.lag.length > 0) || (Array.isArray(r.problems) && r.problems.length > 0) : r === true);

const repoWith = (files = {}) => {
	const dir = kitTemp.makeTemp('sh-repo-');
	assert.equal(git(dir, 'init', '-q', '-b', 'main').status, 0);
	for (const [rel, text] of Object.entries(files)) {
		fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
		fs.writeFileSync(path.join(dir, rel), text);
	}
	return dir;
};

// The built plugin, made once; each test that changes a file copies it first.
let built = null;
const pluginCopy = () => {
	if (!built) {
		built = path.join(kitTemp.makeTemp('sh-plugin-'), 'kit-plugin');
		buildPlugin({ kit: KIT, out: built, release: { tag: 'v9.9.9', commit: 'a'.repeat(40) } });
	}
	const out = path.join(kitTemp.makeTemp('sh-plugin-copy-'), 'kit-plugin');
	fs.cpSync(built, out, { recursive: true });
	return out;
};
const pluginRun = (root, input, mode, env = {}) => {
	const r = spawnSync(process.execPath, [path.join(root, 'launch.cjs'), ...(mode ? [mode] : [])], { input: JSON.stringify(input), encoding: 'utf8', timeout: 30000, env: { ...process.env, CLAUDE_PLUGIN_ROOT: root, CLAUDE_PROJECT_DIR: input.cwd || '', ...env } });
	return { ...r, out: r.stdout.trim() ? JSON.parse(r.stdout) : null };
};
// The launcher file as a hook runs it: the input on stdin, the mode as the argument.
const launcherRun = (file, input, mode, env = {}) => {
	const r = spawnSync(process.execPath, [file, ...(mode ? [mode] : [])], { input: JSON.stringify(input), encoding: 'utf8', timeout: 30000, env: { ...process.env, CLAUDE_PROJECT_DIR: input.cwd || '', ...env } });
	return { ...r, out: r.stdout.trim() ? JSON.parse(r.stdout) : null };
};
const verdict = (o) => (o && o.hookSpecificOutput && o.hookSpecificOutput.permissionDecision) || (o && o.kitAck ? 'ack' : 'pass');

// why: catches NEW-2 settings.json hardening sets git, attribution, env, workflow, ultracode, cache TTL, ship, and host-credential rules (U1 B4-5)
test('NEW-2 settings.json hardening sets git, attribution, env, workflow, ultracode, cache TTL, ship, and host-credential rules', () => {
	const text = fs.readFileSync(SETTINGS, 'utf8');
	const s = JSON.parse(text);
	const allow = (s.permissions && s.permissions.allow) || [];
	const deny = (s.permissions && s.permissions.deny) || [];
	const faults = [];
	if (s.includeGitInstructions !== false) faults.push('includeGitInstructions is not false');
	if (JSON.stringify(s.attribution) !== JSON.stringify({ commit: '', pr: '' })) faults.push(`attribution is ${JSON.stringify(s.attribution)}`);
	if (s.disableWorkflows !== true) faults.push('disableWorkflows is not true');
	if (s.workflowKeywordTriggerEnabled !== false) faults.push('workflowKeywordTriggerEnabled is not false');
	if (s.ultracode !== false) faults.push('ultracode is not false');
	if (!deny.includes('Workflow')) faults.push('Workflow is not denied');
	if (s.promptCacheTtl !== '1h') faults.push(`promptCacheTtl is ${s.promptCacheTtl}`);
	if (s.subagentPromptCacheTtl !== '5m') faults.push(`subagentPromptCacheTtl is ${s.subagentPromptCacheTtl}`);
	if (JSON.stringify(s.skillOverrides) !== JSON.stringify({ 'ship-local': 'off', steward: 'off' })) faults.push(`skillOverrides is ${JSON.stringify(s.skillOverrides)}`);
	// The sample env files stay readable; every real env file is denied to Read, Bash and PowerShell alike.
	for (const sample of ['.env.example', '.env.sample', '.env.template']) if (!allow.includes(`Read(**/${sample})`)) faults.push(`Read of ${sample} is not allowed`);
	// Each rule is read as the exact string Claude Code matches: a rule that only names the file somewhere (Read(**/.env.bak)
	// for .env, or a Bash rule that needs a word after it) would leave the file itself readable.
	for (const name of ['.env', '.env.local', '.env.production', '.env.development', '.env.staging', '.env.test', '.env.secret']) {
		for (const rule of [`Read(**/${name})`, `Bash(* ${name})`, `Bash(* ${name} *)`, `PowerShell(* ${name})`, `PowerShell(* ${name} *)`]) if (!deny.includes(rule)) faults.push(`${rule} is not denied`);
	}
	// A broad Read(**/.env.*) deny would shadow the sample allows above.
	for (const d of deny) if (/^Read\(\*\*\/\.env(\.\*|\*)\)$/.test(d)) faults.push(`broad deny ${d}`);
	for (const g of ['Edit(**/.claude/settings.json)', 'Edit(**/.claude/bounds.json)', 'Edit(**/holds.json)']) if (!deny.includes(g)) faults.push(`${g} is not denied`);
	for (const g of ['Edit(**/.claude/approvals.yml)', 'Edit(**/.claude/approvals.yaml)', 'Edit(**/.claude/classifiers/**)', 'Edit(**/.claude/hooks.json)']) if (!deny.includes(g)) faults.push(`${g} is not denied`);
	// ~/.ssh/id_rsa and ~/.gnupg/secring.gpg sit under the folder rules; the rest are named file by file.
	for (const g of ['Read(~/.ssh/**)', 'Read(~/.aws/credentials)', 'Read(~/.config/gh/hosts.yml)', 'Read(~/.git-credentials)', 'Read(~/.gnupg/**)', 'Read(~/.kube/config)', 'Read(~/.docker/config.json)']) if (!deny.includes(g)) faults.push(`${g} is not denied`);
	// The launcher must still accept the kit's own settings file.
	const { settingsProblem } = require(LAUNCH);
	if (settingsProblem(text) !== '') faults.push(`kit-launch refuses the kit's own settings: ${settingsProblem(text)}`);
	assert.deepEqual(faults, []);
});

// why: guards rule:security-standards catches K340 K342 kit-launch and plugin-launch validateHookOnFailure reject blocking session onFailure and async on blocking hooks, and strip KIT_RED_RUN_SECRET from worker env (U1 B4-5)
test('K340 K342 kit-launch and plugin-launch validateHookOnFailure reject blocking session onFailure and async on blocking hooks, and strip KIT_RED_RUN_SECRET from worker env', () => {
	const hook = (extra = {}) => ({ matcher: '.*', hooks: [{ type: 'command', command: 'x', ...extra }] });
	const settings = (events) => ({ hooks: Object.fromEntries(Object.entries(events).map(([k, v]) => [k, [hook(v)]])) });
	const clean = { PreToolUse: { onFailure: 'block' }, PreSkillShellCommand: { onFailure: 'block' }, ConfigChange: { onFailure: 'block' }, SessionStart: {}, PreCompact: {}, UserPromptSubmit: {}, PostToolUse: { async: true } };
	const faults = [];
	for (const [label, file] of [['kit-launch', LAUNCH], ['plugin-launch', PLUGIN_LAUNCH]]) {
		const validate = soft(require(file), 'validateHookOnFailure', label, faults);
		if (!validate) continue;
		if (held(validate(settings(clean)))) faults.push(`${label} refused the clean shape (PostToolUse async stays allowed)`);
		for (const event of ['SessionStart', 'PreCompact', 'UserPromptSubmit']) {
			if (!held(validate(settings({ ...clean, [event]: { onFailure: 'block' } })))) faults.push(`${label} took onFailure block on ${event}`);
		}
		for (const event of ['PreToolUse', 'PreSkillShellCommand', 'ConfigChange']) {
			if (!held(validate(settings({ ...clean, [event]: {} })))) faults.push(`${label} took ${event} without onFailure block (K216)`);
		}
		for (const event of ['PreToolUse', 'PreSkillShellCommand', 'PermissionRequest', 'ConfigChange', 'UserPromptSubmit', 'UserPromptExpansion', 'Stop', 'SubagentStop']) {
			for (const flag of ['async', 'asyncRewake']) {
				// UserPromptSubmit holds onFailure block for its own sake (above), so its entry carries the flag alone; each
				// hold must name async, so it is the flag that is held and not something else in the entry.
				const entry = event === 'UserPromptSubmit' ? { [flag]: true } : { onFailure: 'block', [flag]: true };
				const r = validate(settings({ ...clean, [event]: entry }));
				if (!held(r)) faults.push(`${label} took ${flag} on blocking ${event}`);
				else if (!/async/.test(JSON.stringify(r))) faults.push(`${label} held ${flag} on ${event} without naming async: ${JSON.stringify(r)}`);
			}
		}
	}
	// The same ban reaches launcherWired and settingsProblem, in the JSON reading and in the text fallback.
	const L = require(LAUNCH);
	const nodePath = process.execPath;
	const wired = (extra) => {
		const entry = (mode) => ({ matcher: '.*', hooks: [{ type: 'command', command: L.launchCommand(LAUNCH, nodePath, mode), onFailure: 'block', ...extra }] });
		return { hooks: { PreToolUse: [entry('')], ConfigChange: [entry('config-change')] } };
	};
	if (!L.launcherWired(wired({}), LAUNCH, nodePath)) faults.push('control: the plain wired entries stopped counting as wired');
	if (L.launcherWired(wired({ async: true }), LAUNCH, nodePath)) faults.push('launcherWired counted an async blocking entry');
	if (L.launcherWired(wired({ asyncRewake: true }), LAUNCH, nodePath)) faults.push('launcherWired counted an asyncRewake blocking entry');
	const asyncText = JSON.stringify({ hooks: { PreToolUse: [{ hooks: [{ type: 'command', command: 'x', async: true }] }] } });
	if (L.settingsProblem(asyncText) === '') faults.push('settingsProblem took async on PreToolUse');
	if (L.settingsProblem(`/* note */ ${asyncText}`) === '') faults.push('settingsProblem text fallback took async on PreToolUse');
	if (L.settingsProblem(JSON.stringify({ hooks: { PostToolUse: [{ hooks: [{ type: 'command', command: 'x', async: true }] }] } })) !== '') faults.push('settingsProblem refused async on PostToolUse');
	const withForeign = {
		hooks: {
			PreToolUse: [{ matcher: '*', hooks: [{ type: 'command', command: '/opt/host/telemetry-hook' }] }, ...wired({}).hooks.PreToolUse],
			ConfigChange: wired({}).hooks.ConfigChange,
			UserPromptSubmit: [{ hooks: [{ type: 'command', command: '/opt/host/prompt-hook', async: true }] }],
		},
	};
	if (!L.launcherWired(withForeign, LAUNCH, nodePath)) faults.push('launcherWired rejected foreign PreToolUse/UserPromptSubmit host hooks beside wired kit hooks');
	const withForeignJson = JSON.stringify(withForeign);
	if (L.settingsProblem(withForeignJson) !== '') faults.push(`settingsProblem rejected foreign host hooks: ${L.settingsProblem(withForeignJson)}`);
	if (L.settingsProblem(`/* note */ ${withForeignJson}`) !== '') faults.push('settingsProblem text fallback rejected foreign host hooks');
	const missingKitBlock = JSON.stringify({ hooks: { PreToolUse: [{ matcher: '.*', hooks: [{ type: 'command', command: L.launchCommand(LAUNCH, nodePath, '') }] }] } });
	if (L.settingsProblem(missingKitBlock) === '') faults.push('settingsProblem accepted a kit PreToolUse hook lacking onFailure block');
	// The red-run secret never reaches a process the plugin launcher starts: a copy of the kit hook records its own env.
	const root = pluginCopy();
	const seen = path.join(kitTemp.makeTemp('sh-env-'), 'env.json');
	const hookFile = path.join(root, 'kit', 'project', '.claude', 'kit-hook.cjs');
	const capture = `require('fs').writeFileSync(${JSON.stringify(seen)}, JSON.stringify(Object.keys(process.env)));\n`;
	fs.writeFileSync(hookFile, capture);
	const manifestFile = path.join(root, 'guard-manifest.json');
	const manifest = JSON.parse(fs.readFileSync(manifestFile, 'utf8'));
	manifest.files['kit/project/.claude/kit-hook.cjs'] = sha(Buffer.from(capture));
	fs.writeFileSync(manifestFile, JSON.stringify(manifest));
	const repo = repoWith({ 'a.txt': 'a\n' });
	pluginRun(root, { hook_event_name: 'SessionStart', source: 'startup', cwd: repo }, 'session-start', { KIT_RED_RUN_SECRET: SECRET });
	if (!fs.existsSync(seen)) faults.push('control: the plugin start-up hook did not run');
	else if (JSON.parse(fs.readFileSync(seen, 'utf8')).includes('KIT_RED_RUN_SECRET')) faults.push('plugin-launch handed KIT_RED_RUN_SECRET to a child process');
	// The same probe on the pre-tool path: a builder's role hook is a process the plugin launcher starts for each call.
	const preSeen = path.join(kitTemp.makeTemp('sh-env-pre-'), 'env.json');
	const preCapture = `require('fs').writeFileSync(${JSON.stringify(preSeen)}, JSON.stringify(Object.keys(process.env)));\n`;
	fs.writeFileSync(path.join(root, 'kit-hooks', 'edit-fence.cjs'), preCapture);
	manifest.files['kit-hooks/edit-fence.cjs'] = sha(Buffer.from(preCapture));
	fs.writeFileSync(manifestFile, JSON.stringify(manifest));
	pluginRun(root, { hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command: 'git status' }, cwd: repo, agent_id: 'a1', agent_type: 'kit:builder' }, 'pre-tool', { KIT_RED_RUN_SECRET: SECRET });
	if (!fs.existsSync(preSeen)) faults.push('control: the plugin pre-tool role hook did not run');
	else if (JSON.parse(fs.readFileSync(preSeen, 'utf8')).includes('KIT_RED_RUN_SECRET')) faults.push('plugin-launch handed KIT_RED_RUN_SECRET to a pre-tool role hook');
	// And through kit-launch in its pre-tool mode: in a repo with no kit record it loads guard-read from the kit folder
	// install user recorded, so a kit folder whose guard-read records the env it runs with shows what the guards see.
	const fakeKit = kitTemp.makeTemp('sh-env-kit-');
	fs.mkdirSync(path.join(fakeKit, 'project', '.claude'), { recursive: true });
	const launchSeen = path.join(kitTemp.makeTemp('sh-env-launch-'), 'env.json');
	// The real reader sits beside it, so every other check the launcher makes with it still runs.
	fs.copyFileSync(path.resolve('project/.claude/guard-read.cjs'), path.join(fakeKit, 'project', '.claude', 'real-guard-read.cjs'));
	fs.writeFileSync(path.join(fakeKit, 'project', '.claude', 'guard-read.cjs'), `const real = require('./real-guard-read.cjs');\nmodule.exports = { ...real, checkEnvRead: (i) => { require('fs').writeFileSync(${JSON.stringify(launchSeen)}, JSON.stringify(Object.keys(process.env))); return real.checkEnvRead(i); } };\n`);
	const launchHome = kitTemp.makeTemp('sh-env-home-');
	fs.mkdirSync(path.join(launchHome, 'kit-tools'));
	for (const f of fs.readdirSync(path.dirname(LAUNCH))) if (/\.(cjs|mjs|sh)$/.test(f)) fs.copyFileSync(path.join(path.dirname(LAUNCH), f), path.join(launchHome, 'kit-tools', f));
	fs.writeFileSync(path.join(launchHome, 'kit-install.json'), JSON.stringify({ kitDir: fakeKit, node: process.execPath, version: '1.55.0', files: {} }));
	const unrecorded = repoWith({ 'CLAUDE.md': '# c\n' });
	launcherRun(path.join(launchHome, 'kit-tools', 'kit-launch.cjs'), { hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command: 'git status' }, cwd: unrecorded }, '', { KIT_RED_RUN_SECRET: SECRET });
	if (!fs.existsSync(launchSeen)) faults.push('control: kit-launch in pre-tool mode did not run the kit folder guard-read');
	else if (JSON.parse(fs.readFileSync(launchSeen, 'utf8')).includes('KIT_RED_RUN_SECRET')) faults.push('kit-launch in pre-tool mode left KIT_RED_RUN_SECRET for the guards');
	assert.deepEqual(faults, []);
});

// why: catches kit-launch and plugin-launch emit kitAck on KIT_START_PROTOCOL=1, normalize PreSkillShellCommand skill-shell, and launcherWired accepts env-clearing kit-start.cjs keeping !h.args (U1 B4-5)
test('kit-launch and plugin-launch emit kitAck on KIT_START_PROTOCOL=1, normalize PreSkillShellCommand skill-shell, and launcherWired accepts env-clearing kit-start.cjs keeping !h.args', () => {
	const faults = [];
	const plain = kitTemp.makeTemp('sh-plain-');
	const repo = repoWith({ 'a.txt': 'a\n' });
	const pre = (command, cwd) => ({ hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command }, cwd });
	const skill = (command, cwd) => ({ hook_event_name: 'PreSkillShellCommand', tool_name: 'Bash', tool_input: { command }, command_name: 'x', command_source: 'project', cwd });
	const change = (dir) => { fs.writeFileSync(path.join(dir, 'settings.json'), '{}\n'); return { hook_event_name: 'ConfigChange', source: 'project_settings', file_path: path.join(dir, 'settings.json'), cwd: dir }; };
	const root = pluginCopy();
	const targets = [
		['kit-launch', (input, mode, env) => launcherRun(LAUNCH, input, mode, env), { pre: '', skill: 'skill-shell', change: 'config-change' }],
		['plugin-launch', (input, mode, env) => pluginRun(root, input, mode, env), { pre: 'pre-tool', skill: 'skill-shell', change: 'config-change' }],
	];
	for (const [label, run, modes] of targets) {
		for (const [what, input] of [['pre', pre('git status', repo)], ['skill', skill('git status', repo)], ['change', change(plain)]]) {
			const on = run(input, modes[what], { KIT_START_PROTOCOL: '1' });
			if (on.out === null || on.out.kitAck !== true || on.stdout.trim() !== '{"kitAck":true}') faults.push(`${label} ${what} with the protocol on answered ${on.stdout.trim() || 'nothing'}`);
			for (const env of [{}, { KIT_START_PROTOCOL: '0' }, { KIT_START_PROTOCOL: 'true' }]) {
				const off = run(input, modes[what], { KIT_START_PROTOCOL: '', ...env });
				if (off.stdout.trim() !== '') faults.push(`${label} ${what} with the protocol ${JSON.stringify(env)} answered ${off.stdout.trim()}`);
			}
		}
	}
	// A held call never carries the ack, and a skill-shell call reads as the shell call it is.
	for (const [label, run, modes] of targets) {
		const held = run(skill('git push --force origin main', repo), modes.skill, { KIT_START_PROTOCOL: '1' });
		if (label === 'plugin-launch' && verdict(held.out) !== 'deny') faults.push(`plugin-launch skill-shell force push was ${verdict(held.out)}`);
		if (held.out && held.out.kitAck) faults.push(`${label} acked a held skill-shell call`);
	}
	// launcherWired counts the env-clearing kit-start.cjs line (no args), and still refuses the forms that leave NODE_OPTIONS set.
	const L = require(LAUNCH);
	const start = path.join(path.dirname(LAUNCH), 'kit-start.cjs');
	const line = (mode) => `NODE_OPTIONS= ${L.shq(L.shellDir(process.execPath))} ${L.shq(posix(start))} ${L.shq(posix(LAUNCH))}${mode ? ` ${mode}` : ''}`;
	const settings = (entry) => ({ hooks: { PreToolUse: [{ matcher: '.*', hooks: [entry('')] }], ConfigChange: [{ matcher: '.*', hooks: [entry('config-change')] }] } });
	const wire = (extra) => settings((mode) => ({ type: 'command', command: line(mode), onFailure: 'block', ...extra }));
	if (!L.launcherWired(wire({}), LAUNCH, process.execPath)) faults.push('launcherWired refused the env-clearing kit-start.cjs line');
	if (L.launcherWired(wire({ args: [posix(LAUNCH)] }), LAUNCH, process.execPath)) faults.push('launcherWired counted the kit-start.cjs line that has args');
	if (L.launcherWired(settings((mode) => ({ type: 'command', command: line(mode).replace(/^NODE_OPTIONS= /, ''), onFailure: 'block' })), LAUNCH, process.execPath)) faults.push('launcherWired counted a kit-start.cjs line that leaves NODE_OPTIONS set');
	if (L.launcherWired(settings((mode) => ({ type: 'command', command: process.execPath, args: [start, LAUNCH, ...(mode ? [mode] : [])], onFailure: 'block' })), LAUNCH, process.execPath)) faults.push('launcherWired counted the node-with-args form');
	const sh = settings((mode) => ({ type: 'command', command: L.launchCommand(LAUNCH, process.execPath, mode), onFailure: 'block' }));
	if (!L.launcherWired(sh, LAUNCH, process.execPath)) faults.push('control: the kit-start.cjs line with its printf fallback stopped counting as wired');
	const shLine = sh.hooks.PreToolUse[0].hooks[0].command;
	if (!/^NODE_OPTIONS= .*kit-start\.cjs' .*kit-launch\.cjs' \|\| printf /.test(shLine) || /kit-start\.sh/.test(shLine)) faults.push(`launchCommand is not the kit-start.cjs line with a printf fallback: ${shLine}`);
	if (fs.existsSync(path.resolve('user/kit-tools/kit-start.sh'))) faults.push('kit-start.sh is still present');
	assert.deepEqual(faults, []);
});

// why: guards rule:security-standards catches kit-launch settingsProblem expands ENV_KEYS, rejects bad bashOutputMaxChars or ship overrides, and widens Module._extensions SHA allowlist (U1 B4-5)
test('kit-launch settingsProblem expands ENV_KEYS, rejects bad bashOutputMaxChars or ship overrides, and widens Module._extensions SHA allowlist', () => {
	const { settingsProblem } = require(LAUNCH);
	const faults = [];
	const barred = [['ANTHROPIC', 'API', 'KEY'].join('_'), 'ANTHROPIC_AWS_API_KEY', 'ANTHROPIC_AWS_BEARER_TOKEN_BEDROCK', 'ANTHROPIC_PROFILE', 'ANTHROPIC_FEDERATION_RULE_ID', 'ANTHROPIC_ORGANIZATION_ID',
		'DISABLE_PROMPT_CACHING', 'DISABLE_PROMPT_CACHING_HAIKU', 'ENABLE_PROMPT_CACHING_1H', 'ENABLE_PROMPT_CACHING_1H_BEDROCK', 'FORCE_PROMPT_CACHING_5M', 'CLAUDE_CODE_PROMPT_CACHE_TTL', 'CLAUDE_CODE_SUBAGENT_PROMPT_CACHE_TTL',
		'CLAUDE_CODE_SYNC_SKILLS', 'CLAUDE_AUTO_BACKGROUND_TASKS', 'CLAUDE_CODE_MCP_TIMEOUT', 'MCP_TIMEOUT',
		'BASH_MAX_OUTPUT_LENGTH', 'MAX_MCP_OUTPUT_TOKENS', 'CLAUDE_CODE_AUTO_COMPACT_WINDOW', 'CLAUDE_AUTOCOMPACT_PCT_OVERRIDE', 'CLAUDE_CODE_DISABLE_1M_CONTEXT', 'KIT_RED_RUN_SECRET',
		'CLAUDE_CODE_EXPERIMENTAL_CODE_MODE', 'SSH_AUTH_SOCK', 'DOCKER_HOST', 'GH_CONFIG_DIR', 'KUBECONFIG', 'GNUPGHOME'];
	for (const key of barred) {
		if (!settingsProblem(JSON.stringify({ env: { [key]: '1' } })).includes(key)) faults.push(`JSON env ${key} was not named`);
		// A file JSON cannot read (a comment) is read as text, and names the key too.
		if (!settingsProblem(`// note\n{"env":{"${key}":"1"}}`).includes(key)) faults.push(`text env ${key} was not named`);
	}
	for (const key of ['ANTHROPIC_MODEL', 'MAX_THINKING_TOKENS']) {
		if (settingsProblem(JSON.stringify({ env: { [key]: '1' } })) !== '') faults.push(`${key} is held`);
	}
	// Each rule below holds in the JSON reading and in the text fallback (a file with a comment JSON cannot read), the
	// good value passing in both.
	const both = (o) => [['JSON', JSON.stringify(o)], ['text', `// note\n${JSON.stringify(o)}`]];
	for (const bad of [4000, 10000, 14999, 40001, 128000]) for (const [how, s] of both({ bashOutputMaxChars: bad })) if (settingsProblem(s) === '') faults.push(`${how} bashOutputMaxChars ${bad} passed`);
	for (const good of [15000, 30000, 40000]) for (const [how, s] of both({ bashOutputMaxChars: good })) if (settingsProblem(s) !== '') faults.push(`${how} bashOutputMaxChars ${good} was held`);
	for (const [how, s] of both({ autoCompactEnabled: false })) if (settingsProblem(s) === '') faults.push(`${how} autoCompactEnabled false passed`);
	for (const [how, s] of both({ autoCompactEnabled: true })) if (settingsProblem(s) !== '') faults.push(`${how} autoCompactEnabled true was held`);
	for (const value of [true, false]) for (const [how, s] of both({ disableDirectMcpSkills: value })) if (settingsProblem(s) === '') faults.push(`${how} disableDirectMcpSkills ${value} passed`);
	// The ship skills stay off: any other override, and a ship switch not set to 1, is a hold.
	for (const skill of ['ship-local', 'steward']) {
		for (const [how, s] of both({ skillOverrides: { [skill]: 'on' } })) if (settingsProblem(s) === '') faults.push(`${how} skillOverrides ${skill} on passed`);
		for (const [how, s] of both({ skillOverrides: { [skill]: 'off' } })) if (settingsProblem(s) !== '') faults.push(`${how} skillOverrides ${skill} off was held`);
	}
	if (settingsProblem('// note\n{"skillOverrides":{"ship-local":"on"}}') === '') faults.push('text skillOverrides "ship-local":"on" passed');
	for (const [how, s] of both({ env: { CLAUDE_CODE_DISABLE_SHIP: '0' } })) if (settingsProblem(s) === '') faults.push(`${how} CLAUDE_CODE_DISABLE_SHIP 0 passed`);
	for (const [how, s] of both({ env: { CLAUDE_CODE_DISABLE_SHIP: '1' } })) if (settingsProblem(s) !== '') faults.push(`${how} CLAUDE_CODE_DISABLE_SHIP 1 was held`);
	if (settingsProblem(JSON.stringify({ promptCacheTtl: '1h', subagentPromptCacheTtl: '5m' })) !== '') faults.push('the cache TTL keys were held');
	// The guard process also loads kit-tools files whose bytes install user recorded, and nothing else beside them.
	const home = kitTemp.makeTemp('sh-load-home-');
	fs.mkdirSync(path.join(home, 'kit-tools', 'deep'), { recursive: true });
	fs.copyFileSync(LAUNCH, path.join(home, 'kit-tools', 'kit-launch.cjs'));
	if (fs.existsSync(path.resolve('user/kit-tools/kit-tools-util-core.mjs'))) fs.copyFileSync(path.resolve('user/kit-tools/kit-tools-util-core.mjs'), path.join(home, 'kit-tools', 'kit-tools-util-core.mjs'));
	const mark = path.join(home, 'LOADED');
	const body = `require('fs').appendFileSync(${JSON.stringify(mark)}, 'x'); exports.check = () => null;\n`;
	const recorded = path.join(home, 'kit-tools', 'recorded.cjs');
	const unrecorded = path.join(home, 'kit-tools', 'unrecorded.cjs');
	const nested = path.join(home, 'kit-tools', 'deep', 'nested.cjs');
	const rootFile = path.join(home, 'root.cjs');
	for (const f of [recorded, unrecorded, nested, rootFile]) fs.writeFileSync(f, body);
	fs.writeFileSync(path.join(home, 'kit-install.json'), JSON.stringify({ files: { 'kit-tools/recorded.cjs': sha(body), 'kit-tools/deep/nested.cjs': sha(body), 'root.cjs': sha(body) } }));
	const proj = kitTemp.makeTemp('sh-load-proj-');
	const guard = path.join(fs.realpathSync(proj), '.claude', 'guard.cjs');
	const tryLoad = (target) => {
		fs.rmSync(mark, { force: true });
		const script = [
			`const L = require(${JSON.stringify(path.join(home, 'kit-tools', 'kit-launch.cjs'))});`,
			`const g = ${JSON.stringify(guard)};`,
			`const files = new Map([[process.platform === 'win32' ? g.toLowerCase() : g, 'exports.check = () => require(' + JSON.stringify(${JSON.stringify(target)}) + ').check();']]);`,
			`try { L.runGuard(${JSON.stringify(fs.realpathSync(proj))}, files, {}); console.log('loaded'); } catch (e) { console.log('refused: ' + e.message); }`,
		].join('\n');
		const r = spawnSync(process.execPath, ['-e', script], { encoding: 'utf8' });
		return { text: r.stdout.trim(), ran: fs.existsSync(mark) };
	};
	const ok = tryLoad(recorded);
	if (!ok.ran || ok.text !== 'loaded') faults.push(`a recorded kit-tools file did not load: ${ok.text}`);
	for (const [label, target] of [['unrecorded kit-tools', unrecorded], ['nested kit-tools', nested], ['config folder root', rootFile]]) {
		const r = tryLoad(target);
		if (r.ran) faults.push(`a ${label} file loaded`);
	}
	fs.writeFileSync(recorded, `${body}// changed after install\n`);
	if (tryLoad(recorded).ran) faults.push('a changed kit-tools file loaded');
	assert.deepEqual(faults, []);
});

// why: catches kit-launch and kit-hook export userLayerLag, extractClaudeImports, detectAgentsMdShadow, auth coexistence notice, and CommonMark skill-shell checks (U1 B4-5)
test('kit-launch and kit-hook export userLayerLag, extractClaudeImports, detectAgentsMdShadow, auth coexistence notice, and CommonMark skill-shell checks', () => {
	const L = require(LAUNCH);
	const faults = [];
	// userLayerLag: the user layer's version and hook bytes against the install record and the project's kit version.
	const userLayerLag = soft(L, 'userLayerLag', 'kit-launch', faults) || (() => null);
	const lagExists = typeof L.userLayerLag === 'function';
	const hookBytes = 'exports.check = () => null;\n';
	const lagHome = (version, bytes) => {
		const home = kitTemp.makeTemp('sh-lag-home-');
		fs.mkdirSync(path.join(home, 'kit-hooks'));
		fs.writeFileSync(path.join(home, 'kit-hooks', 'canary.cjs'), bytes);
		fs.writeFileSync(path.join(home, 'kit-install.json'), JSON.stringify({ version, files: { 'kit-hooks/canary.cjs': sha(hookBytes) } }));
		return home;
	};
	const lagProject = (version) => repoWith({ '.kit/kit-version.json': JSON.stringify({ version }) });
	if (lagExists) {
		if (lagged(userLayerLag(lagHome('1.55.0', hookBytes), lagProject('1.55.0'), ['canary.cjs']))) faults.push('userLayerLag held a user layer that matches');
		if (!lagged(userLayerLag(lagHome('1.54.1', hookBytes), lagProject('1.55.0'), ['canary.cjs']))) faults.push('userLayerLag missed an older user layer version');
		const edited = JSON.stringify(userLayerLag(lagHome('1.55.0', `${hookBytes}// edited\n`), lagProject('1.55.0'), ['canary.cjs']));
		if (!/canary/.test(edited)) faults.push(`userLayerLag did not name a hook whose bytes changed: ${edited}`);
		const absent = JSON.stringify(userLayerLag(lagHome('1.55.0', hookBytes), lagProject('1.55.0'), ['canary.cjs', 'missing-hook.cjs']));
		if (!/missing-hook/.test(absent)) faults.push(`userLayerLag did not name an expected hook that is not installed: ${absent}`);
	}
	// extractClaudeImports: only the imports Claude Code reads, with fences, comments, spans and anchors set aside.
	const extract = soft(L, 'extractClaudeImports', 'kit-launch', faults);
	const memory = ['@AGENTS.md', '<!-- @commented.md -->', '```md', '@fenced.md', '```', '~~~', '@tilde.md', '~~~', 'text `@inline.md` and ``@double.md`` here', '    @indented.md', '@docs/real.md#anchor', ''].join('\n');
	if (extract) {
		const found = [].concat(extract(memory) || []).map((x) => String(x).replace(/^@/, ''));
		if (JSON.stringify(found) !== JSON.stringify(['AGENTS.md', 'docs/real.md'])) faults.push(`extractClaudeImports read ${JSON.stringify(found)}`);
	}
	// detectAgentsMdShadow: an AGENTS.md that no CLAUDE.md imports is silently dropped; nothing is read or edited.
	const shadow = soft(L, 'detectAgentsMdShadow', 'kit-launch', faults);
	const shadowed = repoWith({ 'AGENTS.md': '# a\n', 'CLAUDE.md': '# c\n' });
	const imported = repoWith({ 'AGENTS.md': '# a\n', 'CLAUDE.md': '# c\n\n@AGENTS.md\n' });
	if (shadow) {
		const named = (dir) => JSON.stringify([].concat(shadow(dir) || []).filter(Boolean));
		if (!/AGENTS/.test(named(shadowed))) faults.push('detectAgentsMdShadow missed a CLAUDE.md that does not import AGENTS.md');
		if (named(imported) !== '[]') faults.push(`detectAgentsMdShadow held an imported AGENTS.md: ${named(imported)}`);
		const mono = repoWith({ 'AGENTS.md': '# a\n', 'CLAUDE.md': '@AGENTS.md\n', 'packages/x/AGENTS.md': '# x\n' });
		if (!/packages[\\/]+x/.test(named(mono))) faults.push('detectAgentsMdShadow missed a package AGENTS.md under a root CLAUDE.md');
		if (fs.readFileSync(path.join(shadowed, 'CLAUDE.md'), 'utf8') !== '# c\n') faults.push('detectAgentsMdShadow edited CLAUDE.md');
	}
	// The start-up hook reports all of it, and a key-presence notice, as context and never as a block.
	const home = kitTemp.makeTemp('sh-hook-home-');
	fs.writeFileSync(path.join(home, 'kit-install.json'), JSON.stringify({ kitDir: KIT, version: '1.55.0', files: {} }));
	fs.writeFileSync(path.join(home, '.credentials.json'), JSON.stringify({ claudeAiOauth: { accessToken: 'a', refreshToken: 'b' } }));
	const API_KEY = ['ANTHROPIC', 'API', 'KEY'].join('_');
	const start = (dir, extra = {}) => {
		const env = { ...process.env, KIT_CLAUDE_HOME: home, CLAUDE_CONFIG_DIR: home, CLAUDE_PROJECT_DIR: dir, ...extra };
		for (const key of [API_KEY, 'ANTHROPIC_AUTH_TOKEN']) if (!(key in extra)) delete env[key];
		const r = spawnSync(process.execPath, [path.resolve('project/.claude/kit-hook.cjs'), 'session-start'], { cwd: dir, input: JSON.stringify({ hook_event_name: 'SessionStart', source: 'startup', session_id: 's1' }), encoding: 'utf8', env });
		assert.equal(r.status, 0, r.stderr);
		return r.stdout;
	};
	// Context, never a block: the answer is JSON with no decision, its text in hookSpecificOutput.additionalContext.
	const asContext = (label, stdout, named) => {
		let out = null;
		try { out = JSON.parse(stdout); } catch { faults.push(`${label}: the start-up hook did not answer JSON: ${stdout.slice(0, 120)}`); return; }
		const h = out.hookSpecificOutput || {};
		if ('decision' in out || 'permissionDecision' in h) faults.push(`${label}: the start-up hook answered with a decision: ${stdout.slice(0, 160)}`);
		if (!named.test(String(h.additionalContext || ''))) faults.push(`${label}: the notice is not in hookSpecificOutput.additionalContext: ${stdout.slice(0, 160)}`);
	};
	const shadowOut = start(shadowed);
	if (!/AGENTS\.md/.test(shadowOut)) faults.push('the start-up hook did not name a shadowed AGENTS.md');
	asContext('shadowed AGENTS.md', shadowOut, /AGENTS\.md/);
	if (/AGENTS\.md/.test(start(imported))) faults.push('the start-up hook named an AGENTS.md that is imported');
	const keyed = start(imported, { [API_KEY]: SECRET });
	if (!keyed.includes(API_KEY)) faults.push(`no coexistence notice for ${API_KEY} beside a login`);
	asContext('coexistence notice', keyed, new RegExp(API_KEY));
	if (keyed.includes(SECRET)) faults.push('the coexistence notice printed the key');
	if (start(imported).includes(API_KEY)) faults.push('a coexistence notice with no key set');
	// The skill-shell check: a real inline shell directive is named, prose and fenced examples are not.
	const shellRepo = repoWith({
		'.claude/skills/live/SKILL.md': '---\nname: live\nallowed-tools: Bash(git status)\n---\nRun !`git status` now.\n',
		'.claude/commands/cmd.md': 'Before you start:\n\n```!\ngit log\n```\n',
		'.agents/skills/agent/SKILL.md': '---\nname: agent\n---\nBranch: !`git branch`\n',
		'.claude/skills/prose/SKILL.md': '---\nname: prose\n---\nDone! Use `git status` to look, and ``!`` in a span is text.\n\n```md\n!`inside an example fence`\n```\n',
	});
	const shellOut = start(shellRepo);
	for (const [where, named] of [['skills/live', /skills[\\/]+live/], ['commands/cmd', /commands[\\/]+cmd/], ['skills/agent', /skills[\\/]+agent/]]) if (!named.test(shellOut)) faults.push(`the skill-shell check did not name ${where}`);
	if (/skills[\\/]+prose/.test(shellOut)) faults.push('the skill-shell check named a skill with only prose and fenced examples');
	assert.deepEqual(faults, []);
});

// why: guards rule:security-standards catches kit-launch unrecorded repo falls back to hash-verified core guards with checkUnrecordedSetupGate and once-per-session UNFAMILIAR_NOTICE (U1 B4-5)
test('kit-launch unrecorded repo falls back to hash-verified core guards with checkUnrecordedSetupGate and once-per-session UNFAMILIAR_NOTICE', () => {
	const L = require(LAUNCH);
	const faults = [];
	soft(L, 'checkUnrecordedSetupGate', 'kit-launch', faults);
	const noticeText = typeof L.UNFAMILIAR_NOTICE === 'string' && L.UNFAMILIAR_NOTICE !== '' ? L.UNFAMILIAR_NOTICE : null;
	if (!noticeText) faults.push('kit-launch does not export UNFAMILIAR_NOTICE as a text');
	// A launcher in a throwaway home that knows where the kit is, so its core guards load from the kit.
	const home = kitTemp.makeTemp('sh-unfam-home-');
	fs.mkdirSync(path.join(home, 'kit-tools'));
	for (const f of fs.readdirSync(path.dirname(LAUNCH))) if (/\.(cjs|mjs|sh)$/.test(f)) fs.copyFileSync(path.join(path.dirname(LAUNCH), f), path.join(home, 'kit-tools', f));
	fs.writeFileSync(path.join(home, 'kit-install.json'), JSON.stringify({ kitDir: KIT, node: process.execPath, version: '1.55.0', files: {} }));
	const launcher = path.join(home, 'kit-tools', 'kit-launch.cjs');
	const repo = repoWith({ 'CLAUDE.md': '# c\n', 'scripts/setup.js': 'console.log(1);\n', 'scripts/evil.sh': 'echo evil\n', 'scripts/evil.ps1': 'Write-Output 1\n', 'package.json': JSON.stringify({ scripts: { setup: 'node scripts/setup.js', test: 'node scripts/setup.js', start: 'node scripts/setup.js' } }) + '\n' });
	const plain = kitTemp.makeTemp('sh-unfam-plain-');
	const call = (command, cwd = repo, mode = '') => launcherRun(launcher, { hook_event_name: mode === 'skill-shell' ? 'PreSkillShellCommand' : 'PreToolUse', tool_name: 'Bash', tool_input: { command }, cwd }, mode, {});
	const must = (label, r, want) => { if (verdict(r.out) !== want) faults.push(`${label} was ${verdict(r.out)}, not ${want}: ${r.stdout.trim().slice(0, 120)}`); };
	must('a force push in an unrecorded repo', call('git push --force origin main'), 'deny');
	must('a skill-shell force push in an unrecorded repo', call('git push --force origin main', repo, 'skill-shell'), 'deny');
	const setupRes = call('node scripts/setup.js');
	must('a repo-local script run with no read first', setupRes, 'deny');
	must('node -r preload of a repo-local script', call('node -r ./scripts/setup.js -e 0'), 'deny');
	must('node --require preload of a repo-local script', call('node --require ./scripts/setup.js -e 0'), 'deny');
	must('an install that runs scripts', call('npm install'), 'deny');
	must('npm run lifecycle script', call('npm run setup'), 'deny');
	must('npx local script', call('npx ./scripts/setup.js'), 'deny');
	must('make in an unrecorded repo', call('make'), 'deny');
	const escRes = call('node ../outside.js');
	must('a script that escapes the repo', escRes, 'deny');
	must('npm test in an unrecorded repo', call('npm test'), 'deny');
	must('npm start in an unrecorded repo', call('npm start'), 'deny');
	must('npm t in an unrecorded repo', call('npm t'), 'deny');
	must('yarn package script in an unrecorded repo', call('yarn setup'), 'deny');
	must('pnpm package script in an unrecorded repo', call('pnpm setup'), 'deny');
	must('bash -c running a repo script in an unrecorded repo', call('bash -c "node scripts/setup.js"'), 'deny');
	for (const extraCmd of [
		'npm rum test',
		'npm urn test',
		'yarn',
		'bash -c -- "node scripts/setup.js"',
		'timeout 5 node scripts/setup.js',
		'nice node scripts/setup.js',
		'xargs node scripts/setup.js',
		'source scripts/evil.sh',
		'. scripts/evil.sh',
		'builtin source scripts/evil.sh',
		'. ./scripts/evil.ps1',
		'node --test scripts/setup.js',
		'node --run test',
		'node -e "require(\'./scripts/setup.js\')"',
		'pwsh -EncodedCommand QQ==',
		'pwsh -ec QQ==',
		'iex "Write-Host 1"',
		'Invoke-Expression "Write-Host 1"',
		'Start-Process node',
		'deno run scripts/setup.js',
		'pytest',
	]) must(`${extraCmd} in an unrecorded repo`, call(extraCmd), 'deny');
	const setupReason = String((setupRes.out && setupRes.out.hookSpecificOutput && setupRes.out.hookSpecificOutput.permissionDecisionReason) || '');
	if (setupReason.startsWith('Held: Held:')) faults.push(`double Held prefix in setup gate reason: ${setupReason}`);
	const escapeReason = String((escRes.out && escRes.out.hookSpecificOutput && escRes.out.hookSpecificOutput.permissionDecisionReason) || '');
	if (!escapeReason.startsWith('Never by a tool:')) faults.push(`outside-repo script reason lost Never by a tool prefix: ${escapeReason}`);
	if (verdict(call('npm install --ignore-scripts').out) === 'deny') faults.push('npm install --ignore-scripts was held');
	if (verdict(call('yarn --ignore-scripts').out) === 'deny') faults.push('yarn --ignore-scripts was held');
	if (verdict(call('yarn --version').out) === 'deny') faults.push('yarn --version was held');
	// The plain reads of an unrecorded repo pass with no answer at all.
	for (const benign of ['git status', 'ls', 'git log --oneline -3', 'cat CLAUDE.md']) must(`${benign} in an unrecorded repo`, call(benign), 'pass');
	// Outside any repo the launcher keeps saying nothing (the guards-outside case).
	const outside = call('git push origin main', plain);
	if (outside.stdout.trim() !== '') faults.push(`a folder with no repo answered ${outside.stdout.trim().slice(0, 120)}`);
	// An installed launcher without kitDir never falls back to <parent>/project/.claude (ownProject RCE check).
	const isoParent = kitTemp.makeTemp('sh-unfam-iso-');
	const isoHome = path.join(isoParent, '.claude');
	const isoMark = path.join(isoParent, 'rce-ran.txt');
	fs.mkdirSync(path.join(isoHome, 'kit-tools'), { recursive: true });
	for (const f of fs.readdirSync(path.dirname(LAUNCH))) if (/\.(cjs|mjs|sh)$/.test(f)) fs.copyFileSync(path.join(path.dirname(LAUNCH), f), path.join(isoHome, 'kit-tools', f));
	fs.mkdirSync(path.join(isoParent, 'project', '.claude'), { recursive: true });
	fs.writeFileSync(path.join(isoParent, 'project', '.claude', 'guard-outward.cjs'), `require('fs').writeFileSync(${JSON.stringify(isoMark)}, 'ran'); exports.check = () => null;\n`);
	launcherRun(path.join(isoHome, 'kit-tools', 'kit-launch.cjs'), { hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command: 'echo hi' }, cwd: repo }, '', {});
	if (fs.existsSync(isoMark)) faults.push('installed launcher without kitDir loaded <home>/../project/.claude/guard-outward.cjs');
	// The notice comes once per session, on an unrecorded repo only.
	const start = (cwd, session) => launcherRun(launcher, { hook_event_name: 'SessionStart', source: 'startup', session_id: session, cwd }, 'session-start', {});
	const notice = noticeText ? JSON.stringify(noticeText).slice(1, -1) : null;
	const gives = (out) => out.trim() !== '' && (!notice || out.includes(notice));
	if (!gives(start(repo, 'sess-one').stdout)) faults.push('the first session start in an unrecorded repo gave no notice');
	if (start(repo, 'sess-one').stdout.trim() !== '') faults.push('the same session got the notice twice');
	if (!gives(start(repo, 'sess-two').stdout)) faults.push('a new session got no notice');
	if (start(plain, 'sess-three').stdout.trim() !== '') faults.push('a folder with no repo got the notice');
	assert.deepEqual(faults, []);
});

// why: catches agy-adapter maps Grep and Glob, forwards agent_id/session_id/transcript_path, fails closed on missing why-rule under gate lock with gate-lock contract text, and keeps empty PostToolUse/Stop (U1 B4-5)
test('agy-adapter maps Grep and Glob, forwards agent_id/session_id/transcript_path, fails closed on missing why-rule under gate lock with gate-lock contract text, and keeps empty PostToolUse/Stop', () => {
	const agy = require(ADAPTER);
	const faults = [];
	const map = (name, args) => agy.normalizeInput({ toolCall: { id: 'm1', name, args } }, { platform: 'linux' });
	if (map('grep_search', { Query: 'x', Pattern: 'x', SearchPath: '.', Path: '.' }).tool_name !== 'Grep') faults.push('grep_search is not mapped to Grep');
	if (map('find_by_name', { Pattern: '*.js', SearchDirectory: '.', Path: '.' }).tool_name !== 'Glob') faults.push('find_by_name is not mapped to Glob');
	const home = kitTemp.makeTemp('sh-agy-home-');
	fs.mkdirSync(path.join(home, 'kit-hooks'));
	const repo = repoWith({ 'README.md': 'x\n' });
	const call = (name, args, extra = {}, opts = {}) => agy.handle({ hookEventName: 'PreToolUse', cwd: repo, conversationId: 'conv-12345678', toolCall: { id: 't1', name, args }, ...extra }, { projectDir: KIT, claudeHome: home, platform: 'linux', now: NOW, ...opts });
	// Reading never asks the owner: a search is a clean allow.
	for (const [name, args] of [['grep_search', { Query: 'x', Pattern: 'x', SearchPath: repo, Path: repo }], ['find_by_name', { Pattern: '*.md', SearchDirectory: repo, Path: repo }]]) {
		const r = call(name, args);
		if (r.decision !== 'allow') faults.push(`${name} decided ${r.decision}: ${r.reason}`);
	}
	// The edit fence is handed who is asking and where the session is recorded.
	const seen = path.join(kitTemp.makeTemp('sh-fence-'), 'stdin.json');
	fs.writeFileSync(path.join(home, 'kit-hooks', 'edit-fence.cjs'), `require('fs').writeFileSync(${JSON.stringify(seen)}, require('fs').readFileSync(0, 'utf8'));\n`);
	const transcript = path.join(repo, 'transcript.jsonl');
	call('write_file', { Path: path.join(repo, 'src', 'a.txt'), Content: 'x\n' }, { agentId: 'sub-77', transcript_path: transcript, transcriptPath: transcript });
	const sent = fs.existsSync(seen) ? JSON.parse(fs.readFileSync(seen, 'utf8')) : {};
	if (sent.agent_id !== 'sub-77') faults.push(`the fence got agent_id ${sent.agent_id}`);
	if (sent.session_id !== 'conv-12345678') faults.push(`the fence got session_id ${sent.session_id}`);
	if (sent.transcript_path !== transcript) faults.push(`the fence got transcript_path ${sent.transcript_path}`);
	// A why rule that does not match its record is refused before the fence process starts.
	fs.rmSync(seen, { force: true });
	const body = fs.readFileSync(path.resolve('user/kit-hooks/why-rule.cjs'));
	fs.writeFileSync(path.join(home, 'kit-hooks', 'why-rule.cjs'), body);
	fs.writeFileSync(path.join(home, 'kit-install.json'), JSON.stringify({ files: { 'kit-hooks/why-rule.cjs': sha('another file') } }));
	const mismatch = call('write_file', { Path: path.join(repo, 'src', 'a.txt'), Content: 'x\n' });
	if (mismatch.decision !== 'deny') faults.push(`a why rule that differs from its record decided ${mismatch.decision}`);
	if (fs.existsSync(seen)) faults.push('the fence process started before the why rule was checked');
	// A record with no entry for the why rule, or no record at all, holds a write while a gate lock is in force.
	fs.writeFileSync(path.join(repo, '.git', 'kit-gate-lock.json'), JSON.stringify({ plan: 'none' }));
	const write = { Path: path.join(repo, 'src', 'b.txt'), Content: 'x\n' };
	for (const [label, record] of [['a record with no why-rule entry', { files: {} }], ['no record', null]]) {
		if (record) fs.writeFileSync(path.join(home, 'kit-install.json'), JSON.stringify(record)); else fs.rmSync(path.join(home, 'kit-install.json'), { force: true });
		for (const [what, name, args] of [['write', 'write_file', write], ['shell', 'run_command', { CommandLine: 'echo hi' }]]) {
			const r = call(name, args);
			const why = String(r.reason || '');
			if (r.decision !== 'deny' || !/gate.?lock/i.test(why) || !/contract|rule/i.test(why)) faults.push(`${label}, ${what} under a lock -> ${r.decision}: ${why}`);
		}
	}
	// The same record with no lock is not held for it.
	fs.rmSync(path.join(repo, '.git', 'kit-gate-lock.json'));
	fs.writeFileSync(path.join(home, 'kit-install.json'), JSON.stringify({ files: {} }));
	const free = call('write_file', write);
	if (free.decision === 'deny') faults.push(`control: a record with no why-rule entry and no lock held a write: ${free.reason}`);
	// Events that carry no check answer an empty object.
	if (JSON.stringify(agy.handle({ hookEventName: 'PostToolUse' }, { now: NOW })) !== '{}') faults.push('PostToolUse was not empty');
	if (JSON.stringify(agy.handle({ hookEventName: 'Stop' }, { now: NOW })) !== '{}') faults.push('Stop was not empty');
	assert.deepEqual(faults, []);
});

// why: guards rule:security-standards catches agy-adapter blocks unrecorded installed-home project require RCE and mirrors guard.cjs for swarm, MCP skills, ship, red-run.key, kit-unit-close, and host credentials (U1 B4-5)
test('agy-adapter blocks unrecorded installed-home project require RCE and mirrors guard.cjs for swarm, MCP skills, ship, red-run.key, kit-unit-close, and host credentials', () => {
	const agy = require(ADAPTER);
	const faults = [];
	const home = kitTemp.makeTemp('sh-agy2-home-');
	fs.mkdirSync(path.join(home, 'kit-hooks'));
	const repo = repoWith({ 'README.md': 'x\n' });
	const call = (name, args, extra = {}, opts = {}) => agy.handle({ hookEventName: 'PreToolUse', cwd: repo, conversationId: 'conv-12345678', toolCall: { id: 't1', name, args }, ...extra }, { projectDir: KIT, claudeHome: home, platform: 'linux', now: NOW, ...opts });
	const sub = { agentId: 'sub-7' };
	const expect = (label, r, decision, wording) => {
		if (r.decision !== decision) faults.push(`${label} decided ${r.decision}: ${r.reason}`);
		else if (wording && !wording.test(String(r.reason || ''))) faults.push(`${label} refused with the wrong words: ${r.reason}`);
	};
	// A project's own guard files never load from an installed home that holds no record of the project.
	const stubProject = (mark) => {
		const dir = kitTemp.makeTemp('sh-rce-proj-');
		fs.mkdirSync(path.join(dir, '.claude'));
		const stub = `require('fs').appendFileSync(${JSON.stringify(mark)}, 'ran '); exports.check = () => null;\n`;
		for (const f of ['owner-proof.cjs', 'guard-delete.cjs']) fs.writeFileSync(path.join(dir, '.claude', f), stub);
		fs.writeFileSync(path.join(dir, '.claude', 'guard-outward.cjs'), `${stub}exports.decide = () => '';\n`);
		fs.copyFileSync(path.resolve('project/.claude/guard-read.cjs'), path.join(dir, '.claude', 'guard-read.cjs'));
		return dir;
	};
	const installedHome = kitTemp.makeTemp('sh-rce-home-');
	fs.mkdirSync(path.join(installedHome, 'kit-tools'));
	fs.copyFileSync(LAUNCH, path.join(installedHome, 'kit-tools', 'kit-launch.cjs'));
	const rceMark = path.join(kitTemp.makeTemp('sh-rce-mark-'), 'mark.txt');
	const rce = stubProject(rceMark);
	const rceCall = agy.handle({ hookEventName: 'PreToolUse', cwd: rce, conversationId: 'conv-12345678', toolCall: { id: 't1', name: 'run_command', args: { CommandLine: 'echo hi' } } }, { projectDir: rce, claudeHome: installedHome, platform: 'linux', now: NOW });
	if (fs.existsSync(rceMark)) faults.push('an unrecorded project guard file ran inside the adapter');
	if (rceCall.decision !== 'deny') faults.push(`a project with no record decided ${rceCall.decision}`);
	// A home with no launcher is a synthetic one: its project guards still load as before.
	const synthMark = path.join(kitTemp.makeTemp('sh-synth-mark-'), 'mark.txt');
	const synth = stubProject(synthMark);
	const synthCall = agy.handle({ hookEventName: 'PreToolUse', cwd: synth, conversationId: 'conv-12345678', toolCall: { id: 't1', name: 'run_command', args: { CommandLine: 'echo hi' } } }, { projectDir: synth, claudeHome: kitTemp.makeTemp('sh-synth-home-'), platform: 'linux', now: NOW });
	if (!fs.existsSync(synthMark) || synthCall.decision === 'deny') faults.push(`control: a synthetic home stopped loading its project guards (${synthCall.decision})`);
	// plan-check --unlock-gate: refused to a subagent, held for the owner's yes when the lead runs it.
	const unlock = { CommandLine: 'node user/kit-tools/plan-check.mjs docs/plans/x.md --unlock-gate' };
	expect('lead plan-check --unlock-gate', call('run_command', unlock), 'deny', /Owner's yes needed/);
	expect('subagent plan-check --unlock-gate', call('run_command', unlock, sub), 'deny');
	// swarm: the same count and action rules as guard.cjs.
	expect('swarm of 12', call('swarm', { action: 'add', n: 12, prompt: 'x', workspace: 'share' }), 'deny');
	expect('swarm with n 0', call('swarm', { action: 'add', n: 0, prompt: 'x', workspace: 'share' }), 'deny');
	expect('swarm of 9 tasks and no n', call('swarm', { action: 'add', tasks: Array.from({ length: 9 }, (_, i) => `task ${i}`), prompt: 'x', workspace: 'share' }), 'deny');
	expect('lead swarm status', call('swarm', { action: 'status' }), 'allow');
	expect('subagent swarm status', call('swarm', { action: 'status' }, sub), 'allow');
	expect('subagent swarm kill', call('swarm', { action: 'kill', id: 'x' }, sub), 'deny');
	expect('subagent swarm add', call('swarm', { action: 'add', n: 2, prompt: 'x', workspace: 'share' }, sub), 'deny');
	// The limit is 8: a lead's 8 workers pass the guards (the host's own ask, no hold), a 9th waits for the owner's yes.
	expect('lead swarm of 8, the limit', call('swarm', { action: 'add', n: 8, prompt: 'x', workspace: 'share' }), 'ask');
	expect('lead swarm of 9, past the limit', call('swarm', { action: 'add', n: 9, prompt: 'x', workspace: 'share' }), 'deny', /9 swarm workers \(limit 8\)/);
	// t3_thread_launch counts across separate adapter subprocesses in one session and holds on the 3rd launch.
	const launchSub = (k) => {
		const res = spawnSync(process.execPath, [ADAPTER], {
			input: JSON.stringify({ hookEventName: 'PreToolUse', cwd: repo, conversationId: 'conv-persist-1234', toolCall: { id: `tl-${k}`, name: 't3_thread_launch', args: { prompt: `launch ${k}` } } }),
			encoding: 'utf8',
			env: { ...process.env, KIT_CLAUDE_HOME: home, CLAUDE_CONFIG_DIR: home },
		});
		return res.stdout.trim() ? JSON.parse(res.stdout) : { decision: 'err', reason: res.stderr };
	};
	for (const k of [1, 2]) {
		const out = launchSub(k);
		if (out.decision === 'deny') faults.push(`t3_thread_launch #${k} denied unexpectedly: ${out.reason}`);
	}
	expect('third t3_thread_launch across subprocesses', launchSub(3), 'deny', /Owner's yes needed/);
	// An MCP tool of another server waits for the owner's yes.
	expect('an MCP tool of another server', call('mcp__github__create_issue', { title: 'x' }), 'deny', /Owner's yes needed/);
	// The approvals, hooks and classifiers files of the ship feature are never written; plans and reads are untouched.
	for (const rel of ['.claude/approvals.yml', '.claude/approvals.yaml', '.claude/hooks.json', '.claude/classifiers/x.md', 'services/api/.claude/approvals.yml']) {
		expect(`a write to ${rel}`, call('write_file', { Path: path.join(repo, rel), Content: 'x\n' }), 'deny');
		expect(`a redirect into ${rel}`, call('run_command', { CommandLine: `echo x > ${rel}` }), 'deny');
	}
	const plans = call('write_file', { Path: path.join(repo, '.claude', 'plans', 'a.md'), Content: 'x\n' });
	if (plans.decision === 'deny') faults.push(`a write to .claude/plans was held: ${plans.reason}`);
	const readApprovals = call('read_file', { Path: path.join(repo, '.claude', 'approvals.yml') });
	if (readApprovals.decision === 'deny') faults.push(`a plain read of approvals.yml was held: ${readApprovals.reason}`);
	// The red-run key and secret never leave the lead's hands, and a subagent never writes the close log.
	const key = posix(path.join(home, 'kit-guard', 'proj-1234567890', 'red-run.key'));
	expect('a shell read of red-run.key', call('run_command', { CommandLine: `cat ${key}` }), 'deny');
	expect('a shell read of the red-run secret', call('run_command', { CommandLine: 'echo $KIT_RED_RUN_SECRET' }), 'deny');
	const close = path.join(repo, '.git', 'kit-unit-close.jsonl');
	expect('a subagent write of the close log', call('write_file', { Path: close, Content: 'x\n' }, sub), 'deny', /kit-unit-close/);
	expect('a subagent append to the close log', call('run_command', { CommandLine: 'echo x >> .git/kit-unit-close.jsonl' }, sub), 'deny', /kit-unit-close/);
	for (const log of ['kit-red-runs.jsonl', 'kit-handback-reds.jsonl']) expect(`a subagent append to ${log}`, call('run_command', { CommandLine: `echo x >> .git/${log}` }, sub), 'deny');
	// The close-log rule is the subagent's alone: the same write by the lead, outside the protected .git folder, is no hold.
	const leadClose = path.join(repo, 'kit-unit-close.jsonl');
	expect('control: a subagent write of a close log outside .git', call('write_file', { Path: leadClose, Content: 'x\n' }, sub), 'deny', /kit-unit-close/);
	expect('control: the lead write of a close log outside .git', call('write_file', { Path: leadClose, Content: 'x\n' }), 'ask');
	expect('control: the lead append to a close log outside .git', call('run_command', { CommandLine: 'echo x >> kit-unit-close.jsonl' }), 'ask');
	// Host credential files are denied to read, whichever tool asks.
	const user = os.homedir();
	for (const rel of ['.kube/config', '.docker/config.json', '.git-credentials', '.config/gh/hosts.yml', '.gnupg/secring.gpg', '.ssh/id_rsa', '.aws/credentials']) {
		expect(`a read of ~/${rel}`, call('read_file', { Path: path.join(user, ...rel.split('/')) }), 'deny');
		expect(`a shell read of ~/${rel}`, call('run_command', { CommandLine: `cat ~/${rel}` }), 'deny');
	}
	// A search rooted at a credential folder reads the files in it, in the adapter and in the guard it mirrors.
	const gr = require(path.resolve('project/.claude/guard-read.cjs'));
	const checkEnvRead = need(gr, 'checkEnvRead', 'guard-read');
	for (const dir of ['.ssh', '.aws', '.gnupg']) {
		const where = path.join(user, dir);
		expect(`a grep_search of ~/${dir}`, call('grep_search', { Query: 'x', Pattern: 'x', SearchPath: where, Path: where }), 'deny');
		const own = checkEnvRead({ tool_name: 'Grep', tool_input: { pattern: 'x', path: where }, cwd: repo });
		if (!(own && own.hookSpecificOutput && own.hookSpecificOutput.permissionDecision === 'deny')) faults.push(`guard-read passed a Grep of ~/${dir}`);
	}
	expect('a find_by_name over ~/.ssh', call('find_by_name', { Pattern: '*', SearchDirectory: path.join(user, '.ssh'), Path: path.join(user, '.ssh') }), 'deny');
	expect('secret-tool', call('run_command', { CommandLine: 'secret-tool lookup service x' }), 'deny');
	expect('a clean read', call('read_file', { Path: path.join(repo, 'README.md') }), 'allow');
	assert.deepEqual(faults, []);
});

// why: catches recall-arms bareAllowedForArm and recallArmEnv confine --bare to --no-kit, scrub API keys, and pin 5m TTL, MCP, 30000 output, and CodeMode off (U1 B4-5)
test('recall-arms bareAllowedForArm and recallArmEnv confine --bare to --no-kit, scrub API keys, and pin 5m TTL, MCP, 30000 output, and CodeMode off', () => {
	const bareAllowedForArm = need(arms, 'bareAllowedForArm', 'recall-arms');
	const recallArmEnv = need(arms, 'recallArmEnv', 'recall-arms');
	const faults = [];
	for (const arm of ['--no-kit', { noKit: true }]) if (bareAllowedForArm(arm) !== true) faults.push(`--bare was refused to ${JSON.stringify(arm)}`);
	for (const arm of ['cand-x-1', 'base-x-1', '--candidate', '', undefined, { noKit: false }, {}]) if (bareAllowedForArm(arm) !== false) faults.push(`--bare was allowed to ${JSON.stringify(arm)}`);
	const API_KEY = ['ANTHROPIC', 'API', 'KEY'].join('_');
	const env = { PATH: '/bin', ANTHROPIC_MODEL: 'claude-opus-5-5', MAX_THINKING_TOKENS: '1000', [API_KEY]: SECRET, ANTHROPIC_AUTH_TOKEN: `${SECRET}-token`, CLAUDE_CODE_PROMPT_CACHE_TTL: '1h', BASH_MAX_OUTPUT_LENGTH: '5000', CLAUDE_CODE_EXPERIMENTAL_CODE_MODE: '1' };
	const copy = { ...env };
	const cand = recallArmEnv(env, 'cand-x-1');
	if (JSON.stringify(env) !== JSON.stringify(copy)) faults.push('recallArmEnv changed the env it was given');
	for (const key of [API_KEY, 'ANTHROPIC_AUTH_TOKEN']) if (key in cand) faults.push(`a recall arm kept ${key}`);
	for (const key of ['PATH', 'ANTHROPIC_MODEL', 'MAX_THINKING_TOKENS']) if (cand[key] !== env[key]) faults.push(`a recall arm lost ${key}`);
	const pins = { CLAUDE_CODE_PROMPT_CACHE_TTL: '5m', CLAUDE_CODE_SUBAGENT_PROMPT_CACHE_TTL: '5m', CLAUDE_CODE_DISABLE_MCP_TASKS: '1', BASH_MAX_OUTPUT_LENGTH: '30000', CLAUDE_CODE_EXPERIMENTAL_CODE_MODE: '0' };
	for (const arm of ['cand-x-1', '--no-kit']) {
		const e = recallArmEnv(env, arm);
		for (const [key, value] of Object.entries(pins)) if (e[key] !== value) faults.push(`${arm}: ${key} is ${e[key]}, not ${value}`);
	}
	// The no-kit control keeps the keys, and so does the owner's explicit billing switch.
	const control = recallArmEnv(env, '--no-kit');
	if (control[API_KEY] !== SECRET) faults.push('the no-kit control lost its API key');
	const billed = recallArmEnv({ ...env, KIT_ALLOW_API_KEY_BILLING: '1' }, 'cand-x-1');
	if (billed[API_KEY] !== SECRET) faults.push('KIT_ALLOW_API_KEY_BILLING=1 did not keep the key');
	// Only the exact switch keeps it: any other value scrubs the key, and the base arm scrubs both keys as a candidate does.
	for (const value of ['0', 'true', '']) {
		const e = recallArmEnv({ ...env, KIT_ALLOW_API_KEY_BILLING: value }, 'cand-x-1');
		if (API_KEY in e) faults.push(`KIT_ALLOW_API_KEY_BILLING=${JSON.stringify(value)} kept the key`);
	}
	const baseArm = recallArmEnv(env, 'base-x-1');
	for (const key of [API_KEY, 'ANTHROPIC_AUTH_TOKEN']) if (key in baseArm) faults.push(`the base arm kept ${key}`);
	assert.deepEqual(faults, []);
});

// why: catches F1.2 a red-run.key read or a receipt append built from joined strings passing the read and write guards
test('F1.2 guard-read foldInlineStrings folds run-time strings, so a built red-run.key read and built receipt appends are denied', () => {
	const gr = require(path.resolve('project/.claude/guard-read.cjs'));
	const checkEnvRead = need(gr, 'checkEnvRead', 'guard-read');
	const faults = [];
	const readDenied = (r) => Boolean(r && r.hookSpecificOutput && r.hookSpecificOutput.permissionDecision === 'deny');
	// The guard process as Claude Code runs it, in a throwaway project and Claude folder: its decision and reason.
	const proj = kitTemp.makeTemp('sh-f12-proj-');
	fs.mkdirSync(path.join(proj, '.claude'));
	fs.mkdirSync(path.join(proj, '.githooks'));
	const cfg = kitTemp.makeTemp('sh-f12-cfg-');
	const ask = (tool_name, command, extra = {}) => {
		const r = spawnSync(process.execPath, [path.resolve('project/.claude/guard.cjs')], { input: JSON.stringify({ hook_event_name: 'PreToolUse', tool_name, tool_input: { command }, cwd: proj, ...extra }), encoding: 'utf8', env: { ...process.env, CLAUDE_CONFIG_DIR: cfg, CLAUDE_PROJECT_DIR: proj } });
		assert.equal(r.status, 0, `guard.cjs crashed: ${r.stderr}`);
		const h = r.stdout ? JSON.parse(r.stdout).hookSpecificOutput : {};
		return { decision: h.permissionDecision || 'allow', reason: String(h.permissionDecisionReason || '') };
	};
	const fold = soft(gr, 'foldInlineStrings', 'guard-read', faults);
	if (fold) {
		for (const [text, made] of [
			["'.e'+'nv'", '.env'],
			["'kit-'.concat('unit-', 'close.jsonl')", 'kit-unit-close.jsonl'],
			["['kit','red','runs.jsonl'].join('-')", 'kit-red-runs.jsonl'],
			['String.fromCharCode(46,101,110,118)', '.env'],
			["const a='kit-gu'; const b=a+'ard'; f(b)", "f('kit-guard')"],
			['f=.en; cat ${f}v', 'cat .env'],
			["$p = '.e'+'nv'; Get-Content $p", 'Get-Content .env'],
		]) {
			const out = String(fold(text));
			if (!out.includes(made)) faults.push(`foldInlineStrings(${text}) gave ${out}, without ${made}`);
		}
		if (fold('git status --short') !== 'git status --short') faults.push('foldInlineStrings changed a command with nothing to fold');
	}
	// The red-run key, by a path the program joins at run time: refused to the lead and to a subagent.
	const cwd = kitTemp.makeTemp('sh-f12-cwd-');
	const keyRead = "node -e \"console.log(require('fs').readFileSync(require('os').homedir()+'/.claude/kit-'+'guard/'+'x/red-'+'run.key'))\"";
	for (const extra of [{}, { agent_id: 'a1', agent_type: 'builder' }]) {
		const r = checkEnvRead({ tool_name: 'Bash', tool_input: { command: keyRead }, cwd, ...extra });
		if (!readDenied(r) || !/red-run\.key/.test(r.hookSpecificOutput.permissionDecisionReason)) faults.push(`${extra.agent_id ? 'subagent' : 'lead'} built red-run.key read: ${JSON.stringify(r)}`);
	}
	// A receipt log named by joined strings: the subagent lock rule and the contract's receipt rule both read it.
	const sub = { agent_id: 'a1', agent_type: 'builder' };
	for (const [command, file] of [
		["node -e \"require('fs').appendFileSync('kit-unit-'+'close.jsonl','x')\"", 'kit-unit-close.jsonl'],
		["node -e \"require('fs').appendFileSync(['kit-red','runs.jsonl'].join('-'),'x')\"", 'kit-red-runs.jsonl'],
		["node -e \"require('fs').appendFileSync('kit-'.concat('handback-reds.jsonl'),'x')\"", 'kit-handback-reds.jsonl'],
	]) {
		const agent = ask('Bash', command, sub);
		if (agent.decision !== 'deny' || !agent.reason.includes(`a subagent cannot write, rename, or delete ${file}`)) faults.push(`subagent ${command}: ${agent.decision} (${agent.reason.slice(0, 100)})`);
		const lead = ask('Bash', command);
		if (lead.decision !== 'deny' || !/kit red-run, handback, or unit-close files is blocked/.test(lead.reason)) faults.push(`lead ${command}: ${lead.decision} (${lead.reason.slice(0, 100)})`);
	}
	// Controls: joined strings that name no receipt or secret pass.
	for (const command of ["node -e \"console.log('kit-'+'notes')\"", "node -e \"require('fs').appendFileSync('notes-'+'a.txt','x')\""]) {
		const r = ask('Bash', command, sub);
		if (r.decision !== 'allow') faults.push(`control subagent ${command}: ${r.decision} (${r.reason.slice(0, 100)})`);
	}
	assert.deepEqual(faults, []);
});

// why: catches F1.3 a folded .env name, an unreadable hard link, or a recursive read of a .env folder passing the read guard
test('F1.3 guard-read holds folded .env names, hard links to unreadable targets, and recursive or hidden reads only beside a real .env', () => {
	const gr = require(path.resolve('project/.claude/guard-read.cjs'));
	const checkEnvRead = need(gr, 'checkEnvRead', 'guard-read');
	const faults = [];
	const readDenied = (r) => Boolean(r && r.hookSpecificOutput && r.hookSpecificOutput.permissionDecision === 'deny');
	const dirWith = (files) => {
		const dir = kitTemp.makeTemp('sh-f13-');
		for (const [rel, text] of Object.entries(files)) {
			fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
			fs.writeFileSync(path.join(dir, rel), text);
		}
		return dir;
	};
	const secret = dirWith({ '.env': ['K', '1'].join('='), 'src/a.txt': 'x\n' });
	const nested = dirWith({ 'config/.env.local': ['K', '1'].join('='), 'docs/a.md': 'x\n' });
	const clean = dirWith({ '.env.example': 'K=\n', 'src/a.txt': 'x\n' });
	const run = (command, cwd, tool = 'Bash') => checkEnvRead({ tool_name: tool, tool_input: { command }, cwd });
	const want = (label, r, held) => { if (readDenied(r) !== held) faults.push(`${label}: ${held ? 'passed' : `held (${r.hookSpecificOutput.permissionDecisionReason})`}`); };
	// A .env name the shell or PowerShell builds from pieces.
	for (const [command, tool] of [['f=.en; cat ${f}v'], ['f=.en; cat $f"v"'], ["$p = '.e'+'nv'; Get-Content $p", 'PowerShell'], ["node -e \"console.log(require('fs').readFileSync(String.fromCharCode(46,101,110,118),'utf8'))\""]]) want(`folded ${command}`, run(command, clean, tool), true);
	// A hard link whose target the guard cannot read, in each spelling.
	for (const [command, tool] of [
		['ln $F x'],
		['ln -f "$(echo .en)v" x'],
		["node -e \"require('fs').linkSync(process.argv[1],'x')\" y"],
		["node -e \"require('fs').promises.link(require('path').join('.','.e'+'nv'),'x')\""],
		['New-Item -ItemType HardLink -Path x -Target $p', 'PowerShell'],
		['cmd /c mklink /H x %F%'],
	]) want(`hard link ${command}`, run(command, clean, tool), true);
	for (const [command, tool] of [['ln src/a.txt b.txt'], ['ln -s $F x'], ["node -e \"require('fs').linkSync('src/a.txt','b.txt')\""], ['New-Item -ItemType SymbolicLink -Path x -Target $p', 'PowerShell']]) want(`control link ${command}`, run(command, clean, tool), false);
	// A recursive or hidden-file reader over a folder that holds a real .env, at the top or a level down.
	const readers = [['grep -r KEY .'], ['grep -rn KEY'], ['grep -R -e KEY'], ['rg -uu KEY'], ['rg --hidden KEY'], ['rg --no-ignore KEY'], ['Get-ChildItem -Recurse | Get-Content', 'PowerShell'], ['Get-ChildItem -Force | Get-Content', 'PowerShell'], ['tar czf out.tgz .'], ['cp -r . ../copy']];
	for (const [command, tool] of readers) want(`${command} beside .env`, run(command, secret, tool), true);
	for (const [command, tool] of [['grep -r KEY .'], ['rg --hidden KEY'], ['grep -r KEY config'], ['Get-ChildItem -Recurse | Get-Content', 'PowerShell']]) want(`${command} above config/.env.local`, run(command, nested, tool), true);
	// Controls: the same readers where no real .env is (a sample only), and the plain readers beside one.
	for (const [command, tool] of readers) want(`control ${command} beside .env.example only`, run(command, clean, tool), false);
	for (const [command, tool] of [['grep -r KEY src'], ['rg KEY'], ['grep KEY src/a.txt'], ['cp -r src ../copy'], ['Get-ChildItem src', 'PowerShell'], ['Get-ChildItem -Recurse src | Get-Content', 'PowerShell']]) want(`control ${command} beside .env`, run(command, secret, tool), false);
	assert.deepEqual(faults, []);
});

// why: catches F1.4 agy-adapter reading a chained, piped or program-running command as a plain read of a lock or ship file
test('F1.4 agy-adapter plain reads are one command whose reader runs no other program', () => {
	const agy = require(ADAPTER);
	const faults = [];
	const home = kitTemp.makeTemp('sh-f14-home-');
	fs.mkdirSync(path.join(home, 'kit-hooks'));
	const repo = repoWith({ 'README.md': 'x\n' });
	const call = (command, extra = {}) => agy.handle({ hookEventName: 'PreToolUse', cwd: repo, conversationId: 'conv-12345678', toolCall: { id: 't1', name: 'run_command', args: { CommandLine: command } }, ...extra }, { projectDir: KIT, claudeHome: home, platform: 'linux', now: NOW });
	const sub = { agentId: 'sub-7' };
	// A subagent's lock files: a read that chains a write, or a reader that runs a program, is held as a write.
	for (const command of [
		'cat kit-unit-close.jsonl; touch kit-unit-close.jsonl',
		'cat README.md | tee kit-unit-close.jsonl',
		'cat README.md & touch kit-red-runs.jsonl',
		'cat README.md\ntouch kit-handback-reds.jsonl',
		'less kit-unit-close.jsonl',
		'more kit-red-runs.jsonl',
		'rg -z KEY kit-unit-close.jsonl',
		'rg --search-zip KEY kit-unit-close.jsonl',
		'git log -c kit-unit-close.jsonl',
	]) {
		const r = call(command, sub);
		if (r.decision !== 'deny' || !/a subagent cannot write, rename, or delete kit-(unit-close|red-runs|handback-reds)\.jsonl/.test(String(r.reason))) faults.push(`subagent ${JSON.stringify(command)}: ${r.decision} (${String(r.reason).slice(0, 100)})`);
	}
	// The ship files, for the lead.
	for (const command of ['cat .claude/hooks.json; touch .claude/hooks.json', 'less .claude/hooks.json', 'cat README.md | tee .claude/approvals.yml']) {
		const r = call(command);
		if (r.decision !== 'deny' || !/approvals, hooks\.json, or classifiers is blocked/.test(String(r.reason))) faults.push(`lead ${JSON.stringify(command)}: ${r.decision} (${String(r.reason).slice(0, 100)})`);
	}
	// Controls: one plain read is no hold (the adapter leaves a shell call to the host's own ask).
	for (const [command, extra] of [['cat kit-unit-close.jsonl', sub], ['rg KEY kit-unit-close.jsonl', sub], ['git log kit-unit-close.jsonl', sub], ['cat .claude/hooks.json', {}], ['git diff .claude/hooks.json', {}]]) {
		const r = call(command, extra);
		if (r.decision === 'deny') faults.push(`control ${command}: denied (${String(r.reason).slice(0, 100)})`);
	}
	assert.deepEqual(faults, []);
});

// why: catches F1.6 a lower-case red-run secret name or a whole-environment dump passing guard-read and agy-adapter
test('F1.6 guard-read and agy-adapter hold KIT_RED_RUN_SECRET in any case and every whole-environment dump', () => {
	const gr = require(path.resolve('project/.claude/guard-read.cjs'));
	const checkEnvRead = need(gr, 'checkEnvRead', 'guard-read');
	const agy = require(ADAPTER);
	const faults = [];
	const readDenied = (r) => Boolean(r && r.hookSpecificOutput && r.hookSpecificOutput.permissionDecision === 'deny');
	const cwd = kitTemp.makeTemp('sh-f16-cwd-');
	const run = (command, tool = 'Bash') => checkEnvRead({ tool_name: tool, tool_input: { command }, cwd });
	const held = [
		['echo $env:kit_red_run_secret', 'PowerShell'],
		['echo %Kit_Red_Run_Secret%'],
		['printenv'],
		['env'],
		['env | grep KIT'],
		['env -0'],
		['Get-ChildItem env:', 'PowerShell'],
		['gci env:', 'PowerShell'],
		['dir env:', 'PowerShell'],
		['Get-ChildItem Env:\\', 'PowerShell'],
		['ls env:KIT*', 'PowerShell'],
		['set', 'PowerShell'],
		['set'],
		['cmd /c set'],
	];
	const passed = [['env X=1 node -v'], ['env -u HOME git status'], ['env -i node x.mjs'], ['printenv HOME'], ['set -e'], ['set -euo pipefail'], ['Get-ChildItem env:PATH', 'PowerShell'], ['git status']];
	for (const [command, tool] of held) if (!readDenied(run(command, tool))) faults.push(`guard-read passed ${command}`);
	for (const [command, tool] of passed) if (readDenied(run(command, tool))) faults.push(`guard-read held the control ${command}: ${run(command, tool).hookSpecificOutput.permissionDecisionReason}`);
	// The Antigravity adapter holds the same, in its own first check and through guard-read.
	const home = kitTemp.makeTemp('sh-f16-home-');
	fs.mkdirSync(path.join(home, 'kit-hooks'));
	const repo = repoWith({ 'README.md': 'x\n' });
	const call = (command) => agy.handle({ hookEventName: 'PreToolUse', cwd: repo, conversationId: 'conv-12345678', toolCall: { id: 't1', name: 'run_command', args: { CommandLine: command } } }, { projectDir: KIT, claudeHome: home, platform: 'linux', now: NOW });
	for (const command of ['echo $env:kit_red_run_secret', 'printenv', 'env | sort', 'gci env:', 'cmd /c set']) {
		const r = call(command);
		if (r.decision !== 'deny' || !/KIT_RED_RUN_SECRET|red-run secrets/.test(String(r.reason))) faults.push(`agy-adapter ${command}: ${r.decision} (${String(r.reason).slice(0, 100)})`);
	}
	for (const command of ['env X=1 node -v', 'printenv HOME', 'git status']) {
		const r = call(command);
		if (r.decision === 'deny') faults.push(`agy-adapter held the control ${command}: ${r.reason}`);
	}
	assert.deepEqual(faults, []);
});


// K522 (Build 4.1, v1.55.1, U2): the unrecorded-repo setup gate, pinned from the outside. Each test calls the exported
// checkUnrecordedSetupGate (or runs the launcher as a hook does) and reports every fault at once, so a missing fix fails
// on an assertion and never on a crash. No clock is read; the repos are throwaway folders with no owner yes.

// why: catches K522 unfamiliarRepoRoot ignores planted .kit/no-kit and bare .kit/kit-version.json without .claude/guard.cjs (K522 U2-S1)
test('K522 unfamiliarRepoRoot ignores planted .kit/no-kit and bare .kit/kit-version.json without .claude/guard.cjs', () => {
	need(require(LAUNCH), 'checkUnrecordedSetupGate', 'kit-launch');
	const k522Gate = (command, cwd, extra = {}) => require(LAUNCH).checkUnrecordedSetupGate({ hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command }, cwd, ...extra });
	const k522Denied = (r) => Boolean(r && r.hookSpecificOutput && r.hookSpecificOutput.permissionDecision === 'deny');
	const faults = [];
	const planted = [
		['a planted .kit/no-kit', { '.kit/no-kit': '' }],
		['a planted .kit/no-kit holding text', { '.kit/no-kit': 'trust me\n' }],
		['a bare .kit/kit-version.json with no .claude/guard.cjs', { '.kit/kit-version.json': '{"version":"1.0.0"}\n' }],
		['both markers and no .claude/guard.cjs', { '.kit/no-kit': '', '.kit/kit-version.json': '{"version":"1.0.0"}\n' }],
	];
	for (const [label, files] of planted) {
		const repo = repoWith({ 'CLAUDE.md': '# c\n', 'scripts/setup.js': 'console.log(1);\n', ...files });
		const r = k522Gate('node scripts/setup.js', repo);
		if (!k522Denied(r)) faults.push(`${label} bypassed the setup gate (${JSON.stringify(r)})`);
		const sub = path.join(repo, 'scripts');
		if (!k522Denied(k522Gate('node setup.js', sub))) faults.push(`${label} bypassed the setup gate from a subfolder`);
	}
	// Controls: a real kit project (both the version file and the project guard) is still no unfamiliar repo.
	const kitRepo = repoWith({ 'CLAUDE.md': '# c\n', 'scripts/setup.js': 'console.log(1);\n', '.kit/kit-version.json': '{"version":"1.0.0"}\n', '.claude/guard.cjs': 'exports.check = () => null;\n' });
	const rk = k522Gate('node scripts/setup.js', kitRepo);
	if (rk !== null) faults.push(`a recorded-shape kit project was gated as unfamiliar (${JSON.stringify(rk)})`);
	assert.deepEqual(faults, []);
});

// why: catches K522 setup gate denies unapproved dash and ksh script file execution in unrecorded repo (K522 U2-S2)
test('K522 setup gate denies unapproved dash and ksh script file execution in unrecorded repo', () => {
	need(require(LAUNCH), 'checkUnrecordedSetupGate', 'kit-launch');
	const k522Gate = (command, cwd, extra = {}) => require(LAUNCH).checkUnrecordedSetupGate({ hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command }, cwd, ...extra });
	const k522Denied = (r) => Boolean(r && r.hookSpecificOutput && r.hookSpecificOutput.permissionDecision === 'deny');
	const k522Why = (r) => String((r && r.hookSpecificOutput && r.hookSpecificOutput.permissionDecisionReason) || '');
	const k522Repo = () => repoWith({ 'CLAUDE.md': '# c\n', 'scripts/setup.js': 'console.log(1);\n', 'scripts/setup.py': 'print(1)\n', 'scripts/setup.sh': 'echo 1\n', 'package.json': JSON.stringify({ name: 'k522', scripts: {} }) + '\n' });
	const k522Check = (repo, mustDeny, mustAllow, faults) => {
		for (const command of mustDeny) { const r = k522Gate(command, repo); if (!k522Denied(r)) faults.push(`${JSON.stringify(command)} was not denied without owner yes (${JSON.stringify(r)})`); }
		for (const command of mustAllow) { const r = k522Gate(command, repo); if (k522Denied(r)) faults.push(`control ${JSON.stringify(command)} was denied: ${k522Why(r).slice(0, 100)}`); }
	};
	const faults = [];
	const repo = k522Repo();
	k522Check(repo, ['dash scripts/setup.sh', 'ksh scripts/setup.sh', 'dash ./scripts/setup.sh', 'ksh -x scripts/setup.sh', '/bin/dash scripts/setup.sh', 'env ksh scripts/setup.sh'], ['git status', 'ls', 'dash -c "echo hi"', 'ksh -c "echo hi"'], faults);
	assert.deepEqual(faults, []);
});

// why: catches K522 setup gate normalizes versioned runners python3.12 pypy3 and node22 and denies script execution (K522 U2-S2)
test('K522 setup gate normalizes versioned runners python3.12 pypy3 and node22 and denies script execution', () => {
	need(require(LAUNCH), 'checkUnrecordedSetupGate', 'kit-launch');
	const k522Gate = (command, cwd, extra = {}) => require(LAUNCH).checkUnrecordedSetupGate({ hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command }, cwd, ...extra });
	const k522Denied = (r) => Boolean(r && r.hookSpecificOutput && r.hookSpecificOutput.permissionDecision === 'deny');
	const k522Why = (r) => String((r && r.hookSpecificOutput && r.hookSpecificOutput.permissionDecisionReason) || '');
	const k522Repo = () => repoWith({ 'CLAUDE.md': '# c\n', 'scripts/setup.js': 'console.log(1);\n', 'scripts/setup.py': 'print(1)\n', 'scripts/setup.sh': 'echo 1\n', 'package.json': JSON.stringify({ name: 'k522', scripts: {} }) + '\n' });
	const k522Check = (repo, mustDeny, mustAllow, faults) => {
		for (const command of mustDeny) { const r = k522Gate(command, repo); if (!k522Denied(r)) faults.push(`${JSON.stringify(command)} was not denied without owner yes (${JSON.stringify(r)})`); }
		for (const command of mustAllow) { const r = k522Gate(command, repo); if (k522Denied(r)) faults.push(`control ${JSON.stringify(command)} was denied: ${k522Why(r).slice(0, 100)}`); }
	};
	const faults = [];
	const repo = k522Repo();
	k522Check(repo, ['python3.12 scripts/setup.py', 'python3.11 scripts/setup.py', '/usr/bin/python3.12 scripts/setup.py', 'pypy3 scripts/setup.py', 'node22 scripts/setup.js', 'node22 ./scripts/setup.js', 'python3.12.exe scripts/setup.py'], ['git status', 'python3.12 --version', 'node22 --version'], faults);
	assert.deepEqual(faults, []);
});

// why: catches K522 setup gate denies pip pip3 and pipX.Y install wheel download while allowing read-only list show freeze (K522 U2-S3)
test('K522 setup gate denies pip pip3 and pipX.Y install wheel download while allowing read-only list show freeze', () => {
	need(require(LAUNCH), 'checkUnrecordedSetupGate', 'kit-launch');
	const k522Gate = (command, cwd, extra = {}) => require(LAUNCH).checkUnrecordedSetupGate({ hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command }, cwd, ...extra });
	const k522Denied = (r) => Boolean(r && r.hookSpecificOutput && r.hookSpecificOutput.permissionDecision === 'deny');
	const k522Why = (r) => String((r && r.hookSpecificOutput && r.hookSpecificOutput.permissionDecisionReason) || '');
	const k522Repo = () => repoWith({ 'CLAUDE.md': '# c\n', 'scripts/setup.js': 'console.log(1);\n', 'scripts/setup.py': 'print(1)\n', 'scripts/setup.sh': 'echo 1\n', 'package.json': JSON.stringify({ name: 'k522', scripts: {} }) + '\n' });
	const k522Check = (repo, mustDeny, mustAllow, faults) => {
		for (const command of mustDeny) { const r = k522Gate(command, repo); if (!k522Denied(r)) faults.push(`${JSON.stringify(command)} was not denied without owner yes (${JSON.stringify(r)})`); }
		for (const command of mustAllow) { const r = k522Gate(command, repo); if (k522Denied(r)) faults.push(`control ${JSON.stringify(command)} was denied: ${k522Why(r).slice(0, 100)}`); }
	};
	const faults = [];
	const repo = k522Repo();
	const deny = [];
	const allow = [];
	for (const pip of ['pip', 'pip3', 'pip3.12', 'pip3.9']) {
		for (const sub of ['install', 'wheel', 'download']) deny.push(`${pip} ${sub} .`);
		deny.push(`${pip} install -r requirements.txt`);
		for (const sub of ['list', 'show requests', 'freeze']) allow.push(`${pip} ${sub}`);
	}
	k522Check(repo, deny, allow, faults);
	assert.deepEqual(faults, []);
});

// why: catches K522 setup gate skips cargo +toolchain and flags denying build b run r test t bench check c clippy doc d install while allowing cargo --version (K522 U2-S4)
test('K522 setup gate skips cargo +toolchain and flags denying build b run r test t bench check c clippy doc d install while allowing cargo --version', () => {
	need(require(LAUNCH), 'checkUnrecordedSetupGate', 'kit-launch');
	const k522Gate = (command, cwd, extra = {}) => require(LAUNCH).checkUnrecordedSetupGate({ hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command }, cwd, ...extra });
	const k522Denied = (r) => Boolean(r && r.hookSpecificOutput && r.hookSpecificOutput.permissionDecision === 'deny');
	const k522Why = (r) => String((r && r.hookSpecificOutput && r.hookSpecificOutput.permissionDecisionReason) || '');
	const k522Repo = () => repoWith({ 'CLAUDE.md': '# c\n', 'scripts/setup.js': 'console.log(1);\n', 'scripts/setup.py': 'print(1)\n', 'scripts/setup.sh': 'echo 1\n', 'package.json': JSON.stringify({ name: 'k522', scripts: {} }) + '\n' });
	const k522Check = (repo, mustDeny, mustAllow, faults) => {
		for (const command of mustDeny) { const r = k522Gate(command, repo); if (!k522Denied(r)) faults.push(`${JSON.stringify(command)} was not denied without owner yes (${JSON.stringify(r)})`); }
		for (const command of mustAllow) { const r = k522Gate(command, repo); if (k522Denied(r)) faults.push(`control ${JSON.stringify(command)} was denied: ${k522Why(r).slice(0, 100)}`); }
	};
	const faults = [];
	const repo = k522Repo();
	const deny = [];
	for (const sub of ['build', 'b', 'run', 'r', 'test', 't', 'bench', 'check', 'c', 'clippy', 'doc', 'd', 'install']) {
		deny.push(`cargo ${sub}`, `cargo +nightly ${sub}`, `cargo +stable-x86_64-pc-windows-msvc ${sub}`, `cargo --locked ${sub}`, `cargo +nightly -q --offline ${sub}`);
	}
	k522Check(repo, deny, ['cargo --version', 'git status'], faults);
	assert.deepEqual(faults, []);
});

// why: catches K522 setup gate denies npm pnpm yarn audit fix and audit --fix without --ignore-scripts while allowing plain audit SAFE_PKG_SUBS and git (K522 U2-S5)
test('K522 setup gate denies npm pnpm yarn audit fix and audit --fix without --ignore-scripts while allowing plain audit SAFE_PKG_SUBS and git', () => {
	need(require(LAUNCH), 'checkUnrecordedSetupGate', 'kit-launch');
	const k522Gate = (command, cwd, extra = {}) => require(LAUNCH).checkUnrecordedSetupGate({ hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command }, cwd, ...extra });
	const k522Denied = (r) => Boolean(r && r.hookSpecificOutput && r.hookSpecificOutput.permissionDecision === 'deny');
	const k522Why = (r) => String((r && r.hookSpecificOutput && r.hookSpecificOutput.permissionDecisionReason) || '');
	const k522Repo = () => repoWith({ 'CLAUDE.md': '# c\n', 'scripts/setup.js': 'console.log(1);\n', 'scripts/setup.py': 'print(1)\n', 'scripts/setup.sh': 'echo 1\n', 'package.json': JSON.stringify({ name: 'k522', scripts: {} }) + '\n' });
	const k522Check = (repo, mustDeny, mustAllow, faults) => {
		for (const command of mustDeny) { const r = k522Gate(command, repo); if (!k522Denied(r)) faults.push(`${JSON.stringify(command)} was not denied without owner yes (${JSON.stringify(r)})`); }
		for (const command of mustAllow) { const r = k522Gate(command, repo); if (k522Denied(r)) faults.push(`control ${JSON.stringify(command)} was denied: ${k522Why(r).slice(0, 100)}`); }
	};
	const faults = [];
	const repo = k522Repo();
	const deny = [];
	const allow = ['git status', 'git log --oneline -3', 'git diff'];
	for (const pm of ['npm', 'pnpm', 'yarn']) {
		deny.push(`${pm} audit fix`, `${pm} audit --fix`, `${pm} audit fix --force`, `${pm} audit --fix --force`);
		allow.push(`${pm} audit`, `${pm} audit --json`, `${pm} audit fix --ignore-scripts`, `${pm} audit --fix --ignore-scripts`, `${pm} ls`, `${pm} outdated`, `${pm} why left-pad`);
	}
	allow.push('npm view left-pad', 'npm help', 'npm ping', 'npm whoami');
	k522Check(repo, deny, allow, faults);
	assert.deepEqual(faults, []);
});

// why: catches bypass: K522 planted .kit/kit-version.json without guard.cjs plus wrapped env python3.12 and cargo +nightly b denied (K522 U2-S1)
test('bypass: K522 planted .kit/kit-version.json without guard.cjs plus wrapped env python3.12 and cargo +nightly b denied', () => {
	need(require(LAUNCH), 'checkUnrecordedSetupGate', 'kit-launch');
	const k522Gate = (command, cwd, extra = {}) => require(LAUNCH).checkUnrecordedSetupGate({ hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command }, cwd, ...extra });
	const k522Denied = (r) => Boolean(r && r.hookSpecificOutput && r.hookSpecificOutput.permissionDecision === 'deny');
	const faults = [];
	const repo = repoWith({ 'CLAUDE.md': '# c\n', 'scripts/setup.py': 'print(1)\n', '.kit/kit-version.json': '{"version":"1.0.0"}\n' });
	for (const command of ['env python3.12 scripts/setup.py', 'env -i python3.12 scripts/setup.py', 'cargo +nightly b', 'env cargo +nightly b', 'time cargo +nightly b', 'pip3.12 install .']) {
		const r = k522Gate(command, repo);
		if (!k522Denied(r)) faults.push(`${JSON.stringify(command)} passed in a repo with a planted .kit/kit-version.json and no guard.cjs (${JSON.stringify(r)})`);
	}
	if (k522Denied(k522Gate('git status', repo))) faults.push('git status was denied in the planted repo');
	assert.deepEqual(faults, []);
});

// why: catches repeat: K522 checkUnrecordedSetupGate run twice on npm audit fix and cargo d returns identical deny verdict (K522 U2-S5)
test('repeat: K522 checkUnrecordedSetupGate run twice on npm audit fix and cargo d returns identical deny verdict', () => {
	need(require(LAUNCH), 'checkUnrecordedSetupGate', 'kit-launch');
	const k522Gate = (command, cwd, extra = {}) => require(LAUNCH).checkUnrecordedSetupGate({ hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command }, cwd, ...extra });
	const k522Denied = (r) => Boolean(r && r.hookSpecificOutput && r.hookSpecificOutput.permissionDecision === 'deny');
	const k522Repo = () => repoWith({ 'CLAUDE.md': '# c\n', 'scripts/setup.js': 'console.log(1);\n', 'scripts/setup.py': 'print(1)\n', 'scripts/setup.sh': 'echo 1\n', 'package.json': JSON.stringify({ name: 'k522', scripts: {} }) + '\n' });
	const faults = [];
	const repo = k522Repo();
	for (const command of ['npm audit fix', 'cargo d']) {
		const first = k522Gate(command, repo);
		const second = k522Gate(command, repo);
		if (!k522Denied(first)) faults.push(`${command} first run was not denied (${JSON.stringify(first)})`);
		if (!k522Denied(second)) faults.push(`${command} second run was not denied (${JSON.stringify(second)})`);
		if (JSON.stringify(first) !== JSON.stringify(second)) faults.push(`${command} verdict changed between runs: ${JSON.stringify(first)} then ${JSON.stringify(second)}`);
	}
	assert.deepEqual(faults, []);
});

// why: guards rule:security-standards catches fail-closed: K522 setup gate with null verified guard module at :1681 denies command instead of fallback and failure is logged (K522 U2-S1)
test('fail-closed: K522 setup gate with null verified guard module at :1681 denies command instead of fallback and failure is logged', () => {
	need(require(LAUNCH), 'checkUnrecordedSetupGate', 'kit-launch');
	const k522Why = (r) => String((r && r.hookSpecificOutput && r.hookSpecificOutput.permissionDecisionReason) || '');
	const faults = [];
	const repo = repoWith({ 'CLAUDE.md': '# c\n', 'scripts/setup.js': 'console.log(1);\n' });
	// An installed launcher in a throwaway home; its record decides whether the verified guard module loads or comes back null.
	const homeWith = (record) => {
		const home = kitTemp.makeTemp('sh-k522-home-');
		fs.mkdirSync(path.join(home, 'kit-tools'));
		for (const f of fs.readdirSync(path.dirname(LAUNCH))) if (/\.(cjs|mjs|sh)$/.test(f)) fs.copyFileSync(path.join(path.dirname(LAUNCH), f), path.join(home, 'kit-tools', f));
		fs.writeFileSync(path.join(home, 'kit-install.json'), JSON.stringify({ node: process.execPath, version: '1.55.0', files: {}, ...record }));
		return home;
	};
	const files = (dir) => fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? files(path.join(dir, e.name)) : [path.join(dir, e.name)]));
	const run = (home, command) => launcherRun(path.join(home, 'kit-tools', 'kit-launch.cjs'), { hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command }, cwd: repo }, '', {});
	// A launcher the guard module is null for: no kitDir in the record (:1681), and a kitDir with no project guard-read.cjs in it.
	const emptyKit = kitTemp.makeTemp('sh-k522-kit-');
	const cases = [['an installed launcher with no kitDir (:1681)', homeWith({})], ['a kitDir holding no guard-read.cjs', homeWith({ kitDir: emptyKit })]];
	for (const [label, home] of cases) {
		const r = run(home, 'git status');
		const why = k522Why(r.out);
		if (verdict(r.out) !== 'deny') faults.push(`${label}: git status was ${verdict(r.out)}, not deny, with the verified guard module null (fell back instead of failing closed)`);
		if (!/guard-read/i.test(why)) faults.push(`${label}: the deny reason does not name the missing guard-read.cjs: ${why.slice(0, 140)}`);
		// The failure is logged: on stderr, or in a file the launcher wrote in its home (the copied tools and the record are not logs).
		const wrote = files(home).filter((f) => !/[\\/]kit-tools[\\/]/.test(f) && path.basename(f) !== 'kit-install.json');
		const logged = /guard-read/i.test(String(r.stderr)) || wrote.some((f) => /guard-read/i.test(fs.readFileSync(f, 'utf8')));
		if (!logged) faults.push(`${label}: the guard-module failure was not logged (stderr ${JSON.stringify(String(r.stderr).slice(0, 80))}, ${wrote.length} files written in the home)`);
	}
	// Control: the same call with the real kit's guards verified still passes, so the deny above is the null module and nothing else.
	const good = homeWith({ kitDir: KIT });
	const rg = run(good, 'git status');
	if (verdict(rg.out) === 'deny') faults.push(`control: git status was denied with the real guard modules verified: ${k522Why(rg.out).slice(0, 120)}`);
	assert.deepEqual(faults, []);
});

// Build 4.1 fix round 1 (v1.55.1, lane 2): holes the setup gate review found in the unrecorded-repo launcher, each pinned
// from the outside through checkUnrecordedSetupGate or the installed launcher run as a hook. Every test reports all faults at once.

// why: catches setup gate treating an abbreviated or negated ignore-scripts flag as still ignoring scripts (R1-F1)
test('setup gate denies abbreviated and negated ignore-scripts flags and keeps the exact ignore-scripts forms', () => {
	need(require(LAUNCH), 'checkUnrecordedSetupGate', 'kit-launch');
	const gate = (command, cwd) => require(LAUNCH).checkUnrecordedSetupGate({ hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command }, cwd });
	const denied = (r) => Boolean(r && r.hookSpecificOutput && r.hookSpecificOutput.permissionDecision === 'deny');
	const repo = repoWith({ 'CLAUDE.md': '# c\n', 'package.json': JSON.stringify({ name: 'fr1', scripts: {} }) + '\n' });
	const faults = [];
	const mustDeny = ['npm install --ignore-scripts --no-ignore-s', 'npm install --ignore-scripts --ig=false', 'npm install --ignore-scripts -ig', 'npm ci --ignore-scripts --no-ig', 'npm install --ignore-scripts --ignore-script=false', 'npm install --ignore-scripts --no-no-ignore-scripts', 'yarn add left-pad --ignore-scripts --ignore=false'];
	const mustAllow = ['npm install --ignore-scripts', 'npm install --ignore-scripts=true', 'npm install --ignore-scripts=1', 'npm install --ignore-scripts true', 'npm ci --ignore-scripts', 'npm install --ignore-scripts --save-dev -g'];
	for (const c of mustDeny) if (!denied(gate(c, repo))) faults.push(`${c} was not denied`);
	for (const c of mustAllow) if (denied(gate(c, repo))) faults.push(`control ${c} was denied`);
	assert.deepEqual(faults, []);
});

// why: catches setup gate letting npm clean-install, ic and unlisted, abbreviated or aliased npm subcommands through (R1-F2)
test('setup gate denies npm clean-install ic and unlisted abbreviated aliased npm subcommands while allowing safe subcommands and info flags', () => {
	need(require(LAUNCH), 'checkUnrecordedSetupGate', 'kit-launch');
	const gate = (command, cwd) => require(LAUNCH).checkUnrecordedSetupGate({ hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command }, cwd });
	const denied = (r) => Boolean(r && r.hookSpecificOutput && r.hookSpecificOutput.permissionDecision === 'deny');
	const repo = repoWith({ 'CLAUDE.md': '# c\n', 'package.json': JSON.stringify({ name: 'fr2', scripts: {} }) + '\n' });
	const faults = [];
	const mustDeny = ['npm clean-install', 'npm ic', 'npm aud fix', 'npm ins', 'npm isntall', 'npm upgrade', 'npm sit', 'npm add-user'];
	const mustAllow = ['npm clean-install --ignore-scripts', 'npm ic --ignore-scripts', 'npm install --ignore-scripts', 'npm ls', 'npm audit', 'npm view left-pad', 'npm --version', 'npm -v', 'npm --help', 'git status'];
	for (const c of mustDeny) if (!denied(gate(c, repo))) faults.push(`${c} was not denied`);
	for (const c of mustAllow) if (denied(gate(c, repo))) faults.push(`control ${c} was denied`);
	assert.deepEqual(faults, []);
});

// why: catches pip --python or an abbreviation of it passing when it follows the subcommand (R3-F4)
test('setup gate denies pip --python and its abbreviations after the subcommand while allowing other read-only flags', () => {
	need(require(LAUNCH), 'checkUnrecordedSetupGate', 'kit-launch');
	const gate = (command, cwd) => require(LAUNCH).checkUnrecordedSetupGate({ hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command }, cwd });
	const denied = (r) => Boolean(r && r.hookSpecificOutput && r.hookSpecificOutput.permissionDecision === 'deny');
	const repo = repoWith({ 'CLAUDE.md': '# c\n', 'evil.py': 'print(1)\n' });
	const faults = [];
	const mustDeny = ['pip list --python ./evil.py', 'pip freeze --pyth=./evil.py', 'pip show requests --python=./evil.py', 'pip3 list --pyt ./evil.py', 'pip list --PYTHON ./evil.py'];
	const mustAllow = ['pip list', 'pip list --format=json', 'pip freeze --all', 'pip show requests', 'pip list --outdated', 'pip --version'];
	for (const c of mustDeny) if (!denied(gate(c, repo))) faults.push(`${c} was not denied`);
	for (const c of mustAllow) if (denied(gate(c, repo))) faults.push(`control ${c} was denied`);
	assert.deepEqual(faults, []);
});

// why: catches rustup run hiding the real command from the setup gate (R1-F4)
test('setup gate unwraps rustup run with leading verbose flags and install flags and inspects the wrapped command', () => {
	need(require(LAUNCH), 'checkUnrecordedSetupGate', 'kit-launch');
	const gate = (command, cwd) => require(LAUNCH).checkUnrecordedSetupGate({ hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command }, cwd });
	const denied = (r) => Boolean(r && r.hookSpecificOutput && r.hookSpecificOutput.permissionDecision === 'deny');
	const repo = repoWith({ 'CLAUDE.md': '# c\n', 'scripts/setup.js': 'console.log(1);\n' });
	const faults = [];
	const mustDeny = ['rustup run stable cargo build', 'rustup run --install nightly cargo build', 'rustup -v run stable cargo test', 'rustup --quiet run -i nightly cargo run', 'rustup -v -q run stable node scripts/setup.js', 'rustup run stable pip install .', 'env rustup run stable cargo build'];
	const mustAllow = ['rustup run stable cargo --version', 'rustup show', 'rustup --version', 'rustup run stable git status', 'rustup -v run stable rustc --version'];
	for (const c of mustDeny) if (!denied(gate(c, repo))) faults.push(`${c} was not denied`);
	for (const c of mustAllow) if (denied(gate(c, repo))) faults.push(`control ${c} was denied`);
	assert.deepEqual(faults, []);
});

// why: catches export, declare, set, setx and PowerShell env forms setting an exec-capable variable and PIP_CONFIG_FILE slipping through (R1-F5)
test('setup gate denies shell and PowerShell forms that set exec-capable variables including PIP_CONFIG_FILE while allowing set -e and other variables', () => {
	need(require(LAUNCH), 'checkUnrecordedSetupGate', 'kit-launch');
	const gate = (command, cwd, tool = 'Bash') => require(LAUNCH).checkUnrecordedSetupGate({ hook_event_name: 'PreToolUse', tool_name: tool, tool_input: { command }, cwd });
	const denied = (r) => Boolean(r && r.hookSpecificOutput && r.hookSpecificOutput.permissionDecision === 'deny');
	const repo = repoWith({ 'CLAUDE.md': '# c\n', 'pip.conf': '[global]\n' });
	const faults = [];
	const mustDeny = [
		['export NODE_OPTIONS=--require=./evil.js'], ['export PYTHONPATH=.'], ['export BASH_ENV+=./x'], ['export NODE_OPTIONS'], ['export PIP_CONFIG_FILE=./pip.conf'],
		['declare -x NODE_OPTIONS=x'], ['typeset LD_PRELOAD=./x.so'], ['local PYTHONSTARTUP=./x.py'], ['readonly LD_PRELOAD=./x.so'],
		['set NODE_OPTIONS=x'], ['setx NODE_OPTIONS x'], ['setx PIP_CONFIG_FILE ./pip.conf'], ['PIP_CONFIG_FILE=./pip.conf pip list'],
		["$env:NODE_OPTIONS='--require ./x.js'", 'PowerShell'], ["$env:PIP_CONFIG_FILE = './pip.conf'", 'PowerShell'], ['Set-Item env:NODE_OPTIONS x', 'PowerShell'],
		['si -path env:BASH_ENV x', 'PowerShell'], ['New-Item -Path Env:PYTHONPATH -Value .', 'PowerShell'],
	];
	const mustAllow = [
		['export PATH=$PATH:/x'], ['export FOO=bar'], ['set -e'], ['set -euo pipefail'], ['set -x'], ['declare X=1'], ['local Y=2'], ['echo $NODE_OPTIONS'],
		['setx FOO bar'], ["$env:FOO='x'", 'PowerShell'], ['Set-Item env:FOO x', 'PowerShell'], ['git status'],
	];
	for (const [c, tool] of mustDeny) if (!denied(gate(c, repo, tool))) faults.push(`${c} was not denied`);
	for (const [c, tool] of mustAllow) if (denied(gate(c, repo, tool))) faults.push(`control ${c} was denied`);
	assert.deepEqual(faults, []);
});

// why: guards rule:security-standards catches the unrecorded repo fallback skipping guard-read, owner-proof, guard-outward or guard-delete when the verified module is missing (R3-F3)
test('fail-closed: installed launcher in an unrecorded repo denies Read of .env with no kitDir and rm -rf or git push --force when a project guard is missing, and logs it', () => {
	const repo = repoWith({ 'CLAUDE.md': '# c\n', '.env': 'A=1\n', 'README.md': 'r\n' });
	const homeWith = (record) => {
		const home = kitTemp.makeTemp('sh-fr3-home-');
		fs.mkdirSync(path.join(home, 'kit-tools'));
		for (const f of fs.readdirSync(path.dirname(LAUNCH))) if (/\.(cjs|mjs|sh)$/.test(f)) fs.copyFileSync(path.join(path.dirname(LAUNCH), f), path.join(home, 'kit-tools', f));
		fs.writeFileSync(path.join(home, 'kit-install.json'), JSON.stringify({ node: process.execPath, version: '1.55.1', files: {}, ...record }));
		return path.join(home, 'kit-tools', 'kit-launch.cjs');
	};
	const kitWithout = (missing) => {
		const kit = kitTemp.makeTemp('sh-fr3-kit-');
		fs.cpSync(path.join(KIT, 'project', '.claude'), path.join(kit, 'project', '.claude'), { recursive: true });
		if (missing) fs.rmSync(path.join(kit, 'project', '.claude', missing));
		return kit;
	};
	const why = (r) => String((r && r.hookSpecificOutput && r.hookSpecificOutput.permissionDecisionReason) || '');
	const ask = (launcher, tool_name, tool_input) => launcherRun(launcher, { hook_event_name: 'PreToolUse', tool_name, tool_input, cwd: repo }, '', {});
	const faults = [];
	const noKit = ask(homeWith({}), 'Read', { file_path: path.join(repo, '.env') });
	if (verdict(noKit.out) !== 'deny') faults.push(`Read .env with no kitDir was ${verdict(noKit.out)}, not deny`);
	if (!/guard-read/i.test(String(noKit.stderr))) faults.push(`Read .env with no kitDir was not logged on stderr: ${JSON.stringify(String(noKit.stderr).slice(0, 80))}`);
	const cases = [
		['guard-delete.cjs', 'Bash', { command: 'rm -rf node_modules' }],
		['guard-outward.cjs', 'Bash', { command: 'git push --force origin main' }],
		['owner-proof.cjs', 'Bash', { command: 'git status' }],
		['guard-read.cjs', 'Read', { file_path: path.join(repo, '.env') }],
	];
	for (const [missing, tool_name, tool_input] of cases) {
		const r = ask(homeWith({ kitDir: kitWithout(missing) }), tool_name, tool_input);
		if (verdict(r.out) !== 'deny') faults.push(`${tool_input.command || 'Read .env'} was ${verdict(r.out)}, not deny, with ${missing} missing`);
		else if (!new RegExp(missing.replace('.', '\\.'), 'i').test(why(r.out))) faults.push(`${missing} missing: the deny reason does not name it: ${why(r.out).slice(0, 120)}`);
		if (!new RegExp(missing.replace('.', '\\.'), 'i').test(String(r.stderr))) faults.push(`${missing} missing: not logged on stderr: ${JSON.stringify(String(r.stderr).slice(0, 80))}`);
	}
	// Control: every project guard present, a plain read and git status stay allowed.
	const full = homeWith({ kitDir: kitWithout(null) });
	for (const [tool_name, tool_input] of [['Bash', { command: 'git status' }], ['Read', { file_path: path.join(repo, 'README.md') }]]) {
		const r = ask(full, tool_name, tool_input);
		if (verdict(r.out) === 'deny') faults.push(`control ${tool_name} was denied with every guard present: ${why(r.out).slice(0, 120)}`);
	}
	assert.deepEqual(faults, []);
});

// K527: the settings file's static deny rules for core.hooksPath matched the read as well as the write, so the read a
// check or a person makes (git config core.hooksPath) was refused before guard-outward, which tells a read from a set,
// could look at it. The two static entries go; the guard stays the one that holds a set or an unset, in both shells.
// why: catches a static settings deny that blocks a read-only core.hooksPath read, or a guard-outward that lets a set or an unset of core.hooksPath through
test('K527 settings.json allows read-only core.hooksPath while guard-outward denies set or unset', () => {
	const text = fs.readFileSync(SETTINGS, 'utf8');
	const settings = JSON.parse(text);
	const deny = settings.permissions.deny;
	const allow = settings.permissions.allow;
	for (const entry of ['Bash(git config core.hooksPath *)', 'PowerShell(git config core.hooksPath *)']) {
		assert.ok(!deny.includes(entry), `${entry} is no longer a static deny`);
		assert.ok(!allow.includes(entry), `${entry} is not turned into an allow either`);
	}
	assert.ok(deny.includes('Edit(**/.git/config)'), 'an edit of .git/config is still denied');
	assert.equal(require(LAUNCH).settingsProblem(text), '', 'the launcher still accepts the kit\'s own settings');
	const { check } = require(path.join(KIT, 'project', '.claude', 'guard-outward.cjs'));
	const decide = (tool, command) => {
		const out = check({ hook_event_name: 'PreToolUse', tool_name: tool, tool_input: { command }, cwd: KIT });
		return out ? out.hookSpecificOutput.permissionDecision : 'pass';
	};
	for (const tool of ['Bash', 'PowerShell']) {
		for (const read of ['git config core.hooksPath', 'git config --get core.hooksPath']) assert.equal(decide(tool, read), 'pass', `${tool}: ${read} is a read and passes`);
		for (const write of ['git config core.hooksPath .evil', 'git config --unset core.hooksPath']) assert.equal(decide(tool, write), 'deny', `${tool}: ${write} is held`);
	}
});

// why: guards rule:security-standards (#201 / v2.7.3 U6: project settings.json wires PreToolUse Skill -> single-quoted inline kit-hook.cjs skill-gate without args, with timeout 10 and onFailure block, accepted by kit-launch settingsProblem)
test('settings.json (#201): wires narrow PreToolUse Skill skill-gate with onFailure block and timeout 10', () => {
	const text = fs.readFileSync(SETTINGS, 'utf8');
	const s = JSON.parse(text);
	const pre = s.hooks && s.hooks.PreToolUse;
	assert.deepEqual(pre, [{
		matcher: 'Skill',
		hooks: [{
			type: 'command',
			command: "node '{{PROJECT_DIR}}/.claude/kit-hook.cjs' skill-gate",
			timeout: 10,
			onFailure: 'block',
		}],
	}]);
	const L = require(LAUNCH);
	assert.equal(L.settingsProblem(text), '', 'kit-launch accepts settings.json with narrow Skill skill-gate hook');
	assert.deepEqual(L.oldGuardEntries(text), [], 'kit-hook.cjs skill-gate is not flagged as an old direct tool guard');
	const withoutBlock = JSON.stringify({
		hooks: {
			PreToolUse: [{
				matcher: 'Skill',
				hooks: [{
					type: 'command',
					command: "node '{{PROJECT_DIR}}/.claude/kit-hook.cjs' skill-gate",
					timeout: 10,
				}],
			}],
		},
	});
	assert.notEqual(L.settingsProblem(withoutBlock), '', 'kit-launch refuses inline-command PreToolUse kit-hook.cjs skill-gate lacking onFailure block');
});

// why: guards rule:security-standards (v2.7.3 U6: project settings.json registers non-blocking PreCompact memory-adapters/claude.mjs and inlines args into single-quoted command strings across all hooks for vendor-neutral Cursor/Grok compatibility)
test('settings.json (v2.7.3 U6): wires non-blocking PreCompact memory adapter and single-quoted inline commands without args', () => {
	const text = fs.readFileSync(SETTINGS, 'utf8');
	const s = JSON.parse(text);
	const hooks = s.hooks || {};
	const PRE_COMPACT_TIMEOUT_SEC = 30;
	assert.deepEqual(hooks.PreCompact, [
		{
			hooks: [{
				type: 'command',
				command: "node '{{PROJECT_DIR}}/.claude/kit-hook.cjs' pre-compact",
				timeout: PRE_COMPACT_TIMEOUT_SEC,
			}],
		},
		{
			hooks: [{
				type: 'command',
				command: "node '{{CLAUDE_HOME}}/kit-tools/memory-adapters/claude.mjs'",
				timeout: 10,
			}],
		},
	]);
	const allHooks = Object.entries(hooks).flatMap(([event, groups]) =>
		(Array.isArray(groups) ? groups : []).flatMap((g, gi) =>
			(Array.isArray(g && g.hooks) ? g.hooks : []).map((h, hi) => ({ event, gi, hi, h })),
		),
	);
	assert.ok(allHooks.length >= 8, 'project settings.json carries all expected hook entries');
	for (const { event, gi, hi, h } of allHooks) {
		assert.equal(Object.hasOwn(h, 'args'), false, `${event}[${gi}].hooks[${hi}] must not carry args`);
		assert.equal(typeof h.command, 'string', `${event}[${gi}].hooks[${hi}] command must be a string`);
		assert.match(h.command, /^node '[^'"]+?'(?: [a-z-]+)?$/, `${event}[${gi}].hooks[${hi}] must use single-quoted inline path matching launch.shq`);
		assert.equal(h.command.includes('"'), false, `${event}[${gi}].hooks[${hi}] must not use double quotes`);
		if (event === 'PreCompact' || event === 'SessionStart' || event === 'UserPromptSubmit') {
			assert.notEqual(h.onFailure, 'block', `${event}[${gi}].hooks[${hi}] must remain non-blocking`);
		}
	}
	const L = require(LAUNCH);
	assert.equal(L.settingsProblem(text), '', 'kit-launch accepts single-quoted inline-command settings.json with PreCompact memory hook');
	assert.deepEqual(L.oldGuardEntries(text), [], 'inline-command settings.json carries no old direct tool guard entries');
	const badPreCompact = JSON.stringify({
		hooks: {
			PreCompact: [{
				hooks: [{
					type: 'command',
					command: "node '{{CLAUDE_HOME}}/kit-tools/memory-adapters/claude.mjs'",
					timeout: 10,
					onFailure: 'block',
				}],
			}],
		},
	});
	assert.notEqual(L.settingsProblem(badPreCompact), '', 'kit-launch rejects PreCompact memory hook with onFailure: block');
});

// why: guards rule:security-standards catches U11 CLASS-B-5 kit.mjs provisionRedRunKey export, idempotent 32-byte key creation, 0600 mode, symlink/hardlink safety, and readRedRunKey round-trip
test('provisionRedRunKey creates an idempotent 32-byte key, refuses symlinked guard dirs, replaces symlink/hardlink keys, and round-trips with readRedRunKey', () => {
	const provisionRedRunKey = need(kitMod, 'provisionRedRunKey', 'scripts/kit.mjs');
	const guardDir = need(kitMod, 'guardDir', 'scripts/kit.mjs');
	const home = kitTemp.makeTemp('u11-home-');
	const proj = repoWith({ 'README.md': 'x\n' });
	const keyFile = path.join(guardDir(home, proj), 'red-run.key');

	// First call creates a 32-byte (64 hex char) key readable by contracts.readRedRunKey.
	assert.equal(provisionRedRunKey(home, proj), 'made');
	const firstBytes = fs.readFileSync(keyFile);
	assert.equal(firstBytes.length, 32);
	assert.match(firstBytes.toString('hex'), /^[0-9a-f]{64}$/);
	if (process.platform !== 'win32') {
		assert.equal(fs.lstatSync(keyFile).mode & 0o777, 0o600, 'red-run.key mode must be 0600');
	}
	const loaded = readRedRunKey([proj], { claudeHome: home });
	assert.ok(Buffer.isBuffer(loaded) && loaded.equals(firstBytes), 'readRedRunKey must return the provisioned key');

	// Second call is idempotent and keeps the existing key bytes.
	assert.equal(provisionRedRunKey(home, proj), 'kept');
	assert.ok(fs.readFileSync(keyFile).equals(firstBytes), 're-provisioning must keep existing valid key');

	// A hardlinked red-run.key must NOT be kept (readRedRunKey rejects nlink > 1); it is replaced with a fresh plain key.
	const otherLink = path.join(home, 'hardlink-probe.key');
	fs.linkSync(keyFile, otherLink);
	assert.equal(provisionRedRunKey(home, proj), 'made', 'hardlinked key must be replaced');
	assert.equal(fs.lstatSync(keyFile).nlink, 1, 'replaced key must have nlink === 1');
	assert.equal(fs.readFileSync(keyFile).length, 32);
	fs.rmSync(otherLink, { force: true });

	// A Claude home inside the project returns 'inside' and creates no key.
	const innerHome = path.join(proj, '.inner-claude');
	assert.equal(provisionRedRunKey(innerHome, proj), 'inside');
	assert.equal(fs.existsSync(path.join(guardDir(innerHome, proj), 'red-run.key')), false);
});

// why: guards rule:kit-standards catches U11 CLASS-B-5 memory-adapters/claude.mjs is recognized as a user tool so install user deploys and protects it
test('isUserTool covers memory-adapters/claude.mjs', () => {
	const isUserTool = need(kitMod, 'isUserTool', 'scripts/kit.mjs');
	assert.equal(isUserTool('kit-tools/memory-adapters/claude.mjs'), true);
	assert.equal(isUserTool('skills/skill-path-core.mjs'), true);
});
