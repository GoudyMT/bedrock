// Antigravity installer (Build 2, U2). The script is not on this commit. Every test asserts it
// exists before it loads the script, so a missing file fails on an assertion.
import { test } from './harness.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { pathToFileURL } from 'node:url';
import kitTemp from '../project/.claude/kit-temp.cjs';

kitTemp.sessionRoot();
const INSTALLER = path.resolve('scripts/kit-agy-install.mjs');
const SANDBOX_MOD = path.resolve('scripts/test-env-sandbox.mjs');

const loadSandboxEnv = async () => {
	assert.equal(fs.existsSync(SANDBOX_MOD), true, 'scripts/test-env-sandbox.mjs is missing');
	const mod = await import(pathToFileURL(SANDBOX_MOD).href);
	assert.equal(typeof mod.sandboxEnv, 'function', 'test-env-sandbox.mjs exports sandboxEnv');
	return mod.sandboxEnv;
};

const load = async () => {
	const mod = await import(pathToFileURL(INSTALLER).href);
	assert.equal(typeof mod.installAgy, 'function', 'kit-agy-install.mjs exports installAgy');
	return mod.installAgy;
};

const skillTree = () => {
	const dir = kitTemp.makeTemp('agy-skills-');
	const write = (name, body) => {
		fs.mkdirSync(path.join(dir, name), { recursive: true });
		fs.writeFileSync(path.join(dir, name, 'SKILL.md'), body);
	};
	write('tdd', 'hello tdd\n');
	write('agent-team-rules', 'rules stay home\n');
	write('Bad_Name', 'no\n');
	write(`x${'a'.repeat(64)}`, 'too long\n');
	return dir;
};

// why: catches an install that links a skill, copies a rule pack, or writes a gemini file
test('antigravity install copies real skills, skips rule packs, and rejects a linked or metacharacter path (K298)', async () => {
	assert.equal(fs.existsSync(INSTALLER), true, 'scripts/kit-agy-install.mjs is missing');
	const installAgy = await load();
	const projectDir = kitTemp.makeTemp('agy-proj-');
	const claudeHome = kitTemp.makeTemp('agy-claude-');
	const grokHome = kitTemp.makeTemp('agy-grok-');
	const skillsDir = skillTree();
	const keep = path.join(projectDir, '.agents', 'skills', 'keep-me.txt');
	fs.mkdirSync(path.dirname(keep), { recursive: true });
	fs.writeFileSync(keep, 'leave this\n');
	const result = await installAgy({ projectDir, claudeHome, grokHome, skillsDir, nodePath: process.execPath });
	const faults = [];
	const dest = path.join(projectDir, '.agents', 'skills', 'tdd', 'SKILL.md');
	if (!fs.existsSync(dest)) faults.push('tdd skill was not copied');
	else {
		const st = fs.lstatSync(dest);
		if (!st.isFile() || st.isSymbolicLink()) faults.push('tdd skill is not a real file');
		if (fs.readFileSync(dest, 'utf8') !== 'hello tdd\n') faults.push('tdd skill bytes differ');
	}
	if (fs.existsSync(path.join(projectDir, '.agents', 'skills', 'agent-team-rules'))) faults.push('a *-rules pack was copied');
	if (fs.existsSync(path.join(projectDir, '.agents', 'skills', 'Bad_Name'))) faults.push('a name outside the skill pattern was copied');
	if (fs.existsSync(path.join(projectDir, '.gemini', 'GEMINI.md'))) faults.push('GEMINI.md was written');
	if (fs.readFileSync(keep, 'utf8') !== 'leave this\n') faults.push('an existing skill file was deleted');
	const names = fs.existsSync(path.join(projectDir, '.agents', 'skills')) ? fs.readdirSync(path.join(projectDir, '.agents', 'skills')) : [];
	if (names.some((n) => !/^[a-z0-9-]{1,64}$/.test(n) && n !== 'keep-me.txt')) faults.push(`skill name ${names.join(',')} is outside the pattern`);
	const hooksPath = path.join(projectDir, '.agents', 'hooks.json');
	if (!fs.existsSync(hooksPath)) faults.push('hooks.json was not written');
	else {
		const hooks = fs.readFileSync(hooksPath, 'utf8');
		const adapter = path.join(claudeHome, 'kit-tools', 'agy-adapter.cjs');
		if (!hooks.split('\\').join('/').includes(adapter.split('\\').join('/'))) faults.push('hooks do not point at the installed adapter');
		const parsedHooks = JSON.parse(hooks);
		const hookCmds = [];
		const collectCmds = (v) => {
			if (Array.isArray(v)) for (const x of v) collectCmds(x);
			else if (v && typeof v === 'object') for (const [k, x] of Object.entries(v)) {
				if (k === 'command' && typeof x === 'string') hookCmds.push(x);
				else collectCmds(x);
			}
		};
		collectCmds(parsedHooks);
		if (!hookCmds.length) faults.push('hooks.json holds no command');
		for (const cmd of hookCmds) {
			const head = cmd.split('||')[0].trim();
			const tokens = [...head.matchAll(/"([^"]*)"|(\S+)/g)].map((m) => m[1] ?? m[2]);
			if (tokens.length < 2 || tokens.some((t) => /[&|^<>"%\r\n\0$;`\\'\t!()]/.test(t))) faults.push(`hook command path holds a metacharacter: ${cmd}`);
		}
		const want = crypto.createHash('sha256').update(hooks).digest('hex');
		const recorded = path.join(claudeHome, 'kit-agy', 'hooks.sha');
		if (!fs.existsSync(recorded) || fs.readFileSync(recorded, 'utf8').trim() !== want) faults.push('hooks sha was not recorded outside the repo');
	}
	const copied = path.join(claudeHome, 'kit-tools', 'agy-adapter.cjs');
	if (!fs.existsSync(copied) || fs.lstatSync(copied).isSymbolicLink()) faults.push('adapter was not copied as a real file');
	else {
		const want = crypto.createHash('sha256').update(fs.readFileSync(copied)).digest('hex');
		const recorded = path.join(claudeHome, 'kit-agy', 'adapter.sha');
		if (!fs.existsSync(recorded) || fs.readFileSync(recorded, 'utf8').trim() !== want) faults.push('adapter sha was not recorded outside the repo');
	}
	if (!result || !/K298/.test(String(result.guide)) || !/push/i.test(String(result.guide))) faults.push('the K298 push-setup guide was not returned');
	const real = kitTemp.makeTemp('agy-real-');
	const linkHome = path.join(kitTemp.makeTemp('agy-link-'), 'home');
	fs.symlinkSync(real, linkHome, process.platform === 'win32' ? 'junction' : 'dir');
	await assert.rejects(() => installAgy({ projectDir: kitTemp.makeTemp('agy-proj2-'), claudeHome: linkHome, grokHome: kitTemp.makeTemp('agy-grok2-'), skillsDir, nodePath: process.execPath }), /symlink|junction|link/i);
	const meta = path.join(kitTemp.makeTemp('agy-meta-'), 'kit & calc');
	fs.mkdirSync(meta);
	await assert.rejects(() => installAgy({ projectDir: kitTemp.makeTemp('agy-proj3-'), claudeHome: meta, grokHome: kitTemp.makeTemp('agy-grok3-'), skillsDir, nodePath: process.execPath }), /Held: hook launch failure/);
	assert.deepEqual(faults, []);
});

// why: catches a grok config merge that clobbers an existing key or shells the kit hook
test('antigravity install merges the grok config once and writes a shell-free kit hook (K298)', async () => {
	assert.equal(fs.existsSync(INSTALLER), true, 'scripts/kit-agy-install.mjs is missing');
	const installAgy = await load();
	const projectDir = kitTemp.makeTemp('agy-proj-');
	const claudeHome = kitTemp.makeTemp('agy-claude-');
	const grokHome = kitTemp.makeTemp('agy-grok-');
	const skillsDir = skillTree();
	fs.mkdirSync(grokHome, { recursive: true });
	fs.writeFileSync(path.join(grokHome, 'config.toml'), 'model = "grok-4.7"\n');
	const opts = { projectDir, claudeHome, grokHome, skillsDir, nodePath: process.execPath };
	await installAgy(opts);
	await installAgy(opts);
	const toml = fs.readFileSync(path.join(grokHome, 'config.toml'), 'utf8');
	const faults = [];
	if (!/model\s*=\s*"grok-4\.7"/.test(toml)) faults.push('the existing model line was dropped');
	if (toml.split('model').length - 1 !== 1) faults.push('the model line was duplicated');
	if (!/\[compat\.claude\][\s\S]*hooks\s*=\s*false/.test(toml)) faults.push('compat.claude hooks = false is missing');
	if (toml.split('hooks = false').length - 1 !== 1) faults.push('hooks = false was not idempotent');
	if (!/\[skills\][\s\S]*ignore\s*=\s*\[[^\]]*~\s*\/\.claude\/skills\/\*-rules/.test(toml)) faults.push('skills ignore does not name the rule packs');
	const kitPath = path.join(grokHome, 'hooks', 'kit.json');
	if (!fs.existsSync(kitPath)) faults.push('kit.json was not written');
	else {
		const kit = JSON.parse(fs.readFileSync(kitPath, 'utf8'));
		const arrays = [];
		const walk = (v) => {
			if (Array.isArray(v)) arrays.push(v);
			else if (v && typeof v === 'object') for (const x of Object.values(v)) walk(x);
		};
		walk(kit);
		const args = arrays.find((a) => a.some((x) => /node\.exe$/i.test(String(x)) || String(x).toLowerCase() === 'node.exe'));
		if (!args) faults.push('kit.json has no node.exe args array');
		else {
			const flat = args.map(String);
			if (!flat.some((x) => x.includes('kit-start.cjs'))) faults.push('args miss kit-start.cjs');
			if (!flat.some((x) => x.includes('kit-launch.cjs'))) faults.push('args miss kit-launch.cjs');
			if (!flat.some((x) => x.includes('kit-gate.cjs'))) faults.push('args miss kit-gate.cjs');
			if (flat.some((x) => /[&|;`$]/.test(x))) faults.push('an arg holds a shell metacharacter');
		}
	}
	assert.deepEqual(faults, []);
});

// why: catches an install that copies through a linked skill folder
test('antigravity install never copies a skill from a linked skill folder (K298)', async () => {
	const installAgy = await load();
	const projectDir = kitTemp.makeTemp('agy-proj-');
	const skillsDir = skillTree();
	const outsideSkillDir = kitTemp.makeTemp('agy-outside-skill-');
	fs.writeFileSync(path.join(outsideSkillDir, 'SKILL.md'), 'from outside\n');
	fs.symlinkSync(outsideSkillDir, path.join(skillsDir, 'linked-skill'), process.platform === 'win32' ? 'junction' : 'dir');
	await installAgy({ projectDir, claudeHome: kitTemp.makeTemp('agy-claude-'), grokHome: kitTemp.makeTemp('agy-grok-'), skillsDir, nodePath: process.execPath });
	assert.equal(fs.existsSync(path.join(projectDir, '.agents', 'skills', 'tdd', 'SKILL.md')), true, 'control: a real skill is copied');
	assert.equal(fs.existsSync(path.join(projectDir, '.agents', 'skills', 'linked-skill', 'SKILL.md')), false, 'a linked skill folder was copied');
});

// why: catches a launch fallback that prints an answer no host can read
test('the antigravity PreToolUse fallback prints a readable deny from a real shell (K298)', async () => {
	const installAgy = await load();
	const { spawnSync } = await import('node:child_process');
	const projectDir = kitTemp.makeTemp('agy-proj-');
	await installAgy({ projectDir, claudeHome: kitTemp.makeTemp('agy-claude-'), grokHome: kitTemp.makeTemp('agy-grok-'), skillsDir: skillTree(), nodePath: process.execPath });
	const hooks = JSON.parse(fs.readFileSync(path.join(projectDir, '.agents', 'hooks.json'), 'utf8'));
	const guarded = String(hooks.hooks?.PreToolUse?.[0]?.command ?? '');
	const at = guarded.indexOf('||');
	assert.ok(at > 0, `the PreToolUse command has no fallback: ${guarded}`);
	const ran = spawnSync('sh', ['-c', `false || ${guarded.slice(at + 2).trim()}`], { encoding: 'utf8', timeout: 20000 });
	assert.equal(ran.status, 0, String(ran.stderr || ran.error || ''));
	let answer = null;
	try { answer = JSON.parse(ran.stdout); } catch { /* the assertion below shows what it printed */ }
	assert.equal(answer && answer.decision, 'deny', `the fallback printed ${String(ran.stdout).trim()}`);
	if (process.platform === 'win32') {
		const missingNode = path.join(kitTemp.makeTemp('agy-miss-'), 'node.exe').split('\\').join('/');
		const cmdLine = `"${missingNode}" "${path.join(projectDir, 'missing.cjs').split('\\').join('/')}" || ${guarded.slice(at + 2).trim()}`;
		const winRan = spawnSync('cmd.exe', ['/d', '/s', '/c', `"${cmdLine}"`], { encoding: 'utf8', windowsVerbatimArguments: true, timeout: 20000 });
		assert.equal(winRan.status, 0, String(winRan.stderr || winRan.error || ''));
		let winAnswer = null;
		try { winAnswer = JSON.parse(winRan.stdout); } catch { /* the assertion below shows what it printed */ }
		assert.equal(winAnswer && winAnswer.decision, 'deny', `the win32 fallback printed ${String(winRan.stdout).trim()}`);
	}
});

// why: catches a grok merge that edits the wrong table or doubles keys
test('antigravity install merges keys inside their own grok tables without a duplicate (K298)', async () => {
	const installAgy = await load();
	const opts = { projectDir: kitTemp.makeTemp('agy-proj-'), claudeHome: kitTemp.makeTemp('agy-claude-'), skillsDir: skillTree(), nodePath: process.execPath };
	const faults = [];
	// A config that already has these tables: the keys change inside their own table, and no key is written twice.
	const usedHome = kitTemp.makeTemp('agy-grok-used-');
	fs.writeFileSync(path.join(usedHome, 'config.toml'), '[other]\nhooks = false\n\n[compat.claude]\nhooks = true\n\n[skills]\nignore = ["custom"]\n');
	await installAgy({ ...opts, grokHome: usedHome });
	await installAgy({ ...opts, grokHome: usedHome });
	const used = fs.readFileSync(path.join(usedHome, 'config.toml'), 'utf8');
	const table = (name) => {
		const lines = used.split(/\r?\n/);
		const from = lines.findIndex((l) => l.trim() === `[${name}]`);
		if (from < 0) return '';
		const end = lines.findIndex((l, i) => i > from && /^\s*\[[\w.-]+\]\s*$/.test(l));
		return lines.slice(from + 1, end < 0 ? lines.length : end).join('\n');
	};
	const compat = table('compat.claude');
	if (!/^\s*hooks\s*=\s*false\s*$/m.test(compat)) faults.push(`compat.claude does not set hooks = false: ${JSON.stringify(compat)}`);
	if (/^\s*hooks\s*=\s*true/m.test(compat)) faults.push('compat.claude still holds hooks = true');
	if (!/^\s*hooks\s*=\s*false\s*$/m.test(table('other'))) faults.push('the other table lost its hooks line');
	const skills = table('skills');
	const keys = (skills.match(/^\s*ignore\s*=/gm) || []).length;
	if (keys !== 1) faults.push(`skills holds ${keys} ignore keys`);
	const ignored = (/ignore\s*=\s*\[([^\]]*)\]/.exec(skills) || [])[1] || '';
	if (!ignored.includes('"custom"') || !ignored.includes('~/.claude/skills/*-rules')) faults.push(`skills ignore does not merge both entries: ${ignored}`);
	assert.deepEqual(faults, []);
});

// why: guards the owner's junction nodePath fix so fnm and Volta links install their real path while linked claudeHome stays refused
test('antigravity install accepts a nodePath behind a junction and records the real node path in the hook command (K517)', async () => {
	const installAgy = await load();
	const realNode = fs.realpathSync(process.execPath);
	const linkDir = path.join(kitTemp.makeTemp('k517-link-'), 'node-bin');
	fs.symlinkSync(path.dirname(realNode), linkDir, process.platform === 'win32' ? 'junction' : 'dir');
	const linkedNode = path.join(linkDir, path.basename(realNode));
	const claudeHome = kitTemp.makeTemp('k517-claude-');
	const projectDir = kitTemp.makeTemp('k517-proj-');
	let failed;
	try {
		await installAgy({ projectDir, claudeHome, grokHome: kitTemp.makeTemp('k517-grok-'), skillsDir: skillTree(), nodePath: linkedNode });
	} catch (e) { failed = e; }
	assert.equal(failed, undefined, `a junction nodePath was refused: ${failed && failed.message}`);
	const hooks = fs.readFileSync(path.join(projectDir, '.agents', 'hooks.json'), 'utf8');
	assert.equal(hooks.includes(realNode.split('\\').join('/')), true, 'the hook command does not hold the real node path');
	assert.equal(hooks.includes(linkDir.split('\\').join('/')), false, 'the hook command holds the link path');
	// control: a linked claudeHome is still refused with the same node
	const realHome = kitTemp.makeTemp('k517-real-');
	const linkHome = path.join(kitTemp.makeTemp('k517-linkhome-'), 'home');
	fs.symlinkSync(realHome, linkHome, process.platform === 'win32' ? 'junction' : 'dir');
	await assert.rejects(() => installAgy({ projectDir: kitTemp.makeTemp('k517-proj2-'), claudeHome: linkHome, grokHome: kitTemp.makeTemp('k517-grok2-'), skillsDir: skillTree(), nodePath: linkedNode }), /symlink|junction|link/i);
});

// Build 3 U1 (K514): the installer is run by hand from a project folder, so nothing may depend on the folder it starts in.

// why: catches kit-agy-install run from a consumer project with no skillsDir (U1 uses)
test('kit-agy-install run from a consumer project with no skillsDir -> uses the kit\'s user/skills and exits 0', async () => {
	const { spawnSync } = await import('node:child_process');
	// process.execPath can sit behind an fnm junction, which the installer refuses as a link in the hook path.
	const node = fs.realpathSync.native(process.execPath);
	const sandboxEnv = await loadSandboxEnv();
	const sbDir = kitTemp.makeTemp('k514-sb-');
	const sandboxRoot = process.env.KIT_TEST_SANDBOX_ROOT || sbDir;
	const project = kitTemp.makeTemp('k514-proj-');
	const claudeHome = kitTemp.makeTemp('k514-claude-');
	const sbEnv = sandboxEnv(sbDir, process.env, { sandboxRoot });
	const prevEnv = { ...process.env };
	let result;
	try {
		for (const k of Object.keys(process.env)) if (!(k in sbEnv)) delete process.env[k];
		Object.assign(process.env, sbEnv);
		const r = spawnSync(node, [INSTALLER], { cwd: project, encoding: 'utf8', env: { ...process.env, KIT_CLAUDE_HOME: claudeHome, GROK_HOME: kitTemp.makeTemp('k514-grok-') }, timeout: 60000 });
		result = r;
	} finally {
		for (const k of Object.keys(process.env)) if (!(k in prevEnv)) delete process.env[k];
		Object.assign(process.env, prevEnv);
	}
	assert.equal(result.status, 0, `${result.stdout}${result.stderr}`);
	const copied = path.join(project, '.agents', 'skills', 'tdd', 'SKILL.md');
	assert.equal(fs.existsSync(copied), true, 'the kit skills were not copied into the project');
	assert.equal(fs.readFileSync(copied, 'utf8'), fs.readFileSync(path.resolve('user/skills/tdd/SKILL.md'), 'utf8'));
	assert.equal(fs.existsSync(path.join(project, '.agents', 'skills', 'builder-rules')), false, 'control: a rule pack was copied');
	assert.equal(fs.existsSync(path.join(claudeHome, 'kit-tools', 'agy-adapter.cjs')), true);
	assert.equal(fs.existsSync(path.join(sbEnv.GEMINI_HOME, 'config', 'hooks.json')), true, 'global hooks must land inside sandboxed GEMINI_HOME');
	for (const dot of ['.claude', '.gemini', '.codex']) {
		assert.equal(fs.existsSync(path.join(sbEnv.HOME, dot)), false, `installer must not leak writes into default HOME/${dot}`);
	}
});

// why: guards the owner's junction nodePath check so a link to a metacharacter target or missing node fails closed with Held:
test('antigravity install refuses a clean junction whose target holds a metacharacter and refuses a missing nodePath with Held: (F3)', async () => {
	const installAgy = await load();
	const metaDir = path.join(kitTemp.makeTemp('f3-meta-'), 'node & bin');
	fs.mkdirSync(metaDir, { recursive: true });
	const fakeNode = path.join(metaDir, process.platform === 'win32' ? 'node.exe' : 'node');
	fs.writeFileSync(fakeNode, '');
	const cleanLink = path.join(kitTemp.makeTemp('f3-link-'), 'bin');
	fs.symlinkSync(metaDir, cleanLink, process.platform === 'win32' ? 'junction' : 'dir');
	const linkedNode = path.join(cleanLink, path.basename(fakeNode));
	const proj1 = kitTemp.makeTemp('f3-proj1-');
	const home1 = kitTemp.makeTemp('f3-home1-');
	await assert.rejects(
		() => installAgy({ projectDir: proj1, claudeHome: home1, grokHome: kitTemp.makeTemp('f3-grok1-'), skillsDir: skillTree(), nodePath: linkedNode }),
		/Held: hook launch failure: metacharacter in path/
	);
	assert.equal(fs.existsSync(path.join(proj1, '.agents')), false, 'metacharacter target wrote .agents');
	assert.equal(fs.existsSync(path.join(home1, 'kit-agy', 'adapter.sha')), false, 'metacharacter target wrote adapter.sha');
	const missingNode = path.join(kitTemp.makeTemp('f3-miss-'), 'no-such-node');
	const proj2 = kitTemp.makeTemp('f3-proj2-');
	const home2 = kitTemp.makeTemp('f3-home2-');
	await assert.rejects(
		() => installAgy({ projectDir: proj2, claudeHome: home2, grokHome: kitTemp.makeTemp('f3-grok2-'), skillsDir: skillTree(), nodePath: missingNode }),
		/Held:.*node path.*cannot be read/i
	);
	assert.equal(fs.existsSync(path.join(proj2, '.agents')), false, 'missing nodePath wrote .agents');
	assert.equal(fs.existsSync(path.join(home2, 'kit-agy', 'adapter.sha')), false, 'missing nodePath wrote adapter.sha');
});

// why: guards rule:security-standards (NG #126 and SPOF-03: the judgment guard is wired for AGY, and a fallback node is verified before use)
test('antigravity install wires the judgment guard hook and falls back only to a verified node (SPOF-03)', async () => {
	const installAgy = await load();
	const { spawnSync } = await import('node:child_process');
	const node = fs.realpathSync.native(process.execPath);
	const projectDir = kitTemp.makeTemp('agy-judge-proj-');
	const claudeHome = kitTemp.makeTemp('agy-judge-claude-');
	await installAgy({ projectDir, claudeHome, grokHome: kitTemp.makeTemp('agy-judge-grok-'), skillsDir: skillTree(), nodePath: node });
	const hooks = JSON.parse(fs.readFileSync(path.join(projectDir, '.agents', 'hooks.json'), 'utf8'));
	const commands = (hooks.hooks?.PreToolUse ?? []).map((e) => String(e.command));
	const installed = path.join(claudeHome, 'kit-hooks', 'judgment-guard.cjs');
	const wired = commands.find((c) => c.split('\\').join('/').includes(installed.split('\\').join('/')));
	assert.ok(wired, `PreToolUse does not run the judgment guard: ${commands.join(' ; ')}`);
	assert.match(wired, /\|\|.*deny/, 'the judgment guard command has no fail-closed fallback');
	assert.match(commands[0], /agy-adapter\.cjs/, 'the adapter stays first');
	assert.equal(fs.readFileSync(installed, 'utf8'), fs.readFileSync(path.resolve('user/kit-hooks/judgment-guard.cjs'), 'utf8'));
	const ran = spawnSync(node, [installed], { cwd: projectDir, encoding: 'utf8', timeout: 30000, input: JSON.stringify({ hook_event_name: 'PreToolUse', tool_name: 'Read', tool_input: { file_path: 'x' }, cwd: projectDir }) });
	assert.equal(ran.status, 0, `the installed hook cannot run, a dependency is missing: ${ran.stderr}`);
	const { resolveNode } = await import(pathToFileURL(INSTALLER).href);
	assert.equal(typeof resolveNode, 'function', 'kit-agy-install.mjs exports resolveNode');
	const exe = process.platform === 'win32' ? 'node.exe' : 'node';
	const gone = path.join(kitTemp.makeTemp('agy-gone-'), exe);
	const fake = kitTemp.makeTemp('agy-fake-');
	fs.writeFileSync(path.join(fake, exe), 'not a program', { mode: 0o755 });
	const env = (...dirs) => ({ PATH: dirs.join(path.delimiter) });
	assert.equal(resolveNode({ pinned: node, env: env(fake) }), node, 'a live pinned node wins');
	assert.equal(resolveNode({ pinned: gone, env: env(fake, path.dirname(node)) }), node, 'a node that does not run was taken, or the real one was missed');
	assert.equal(resolveNode({ pinned: gone, env: env(fake) }), null, 'no verified node');
	assert.equal(resolveNode({ pinned: gone, env: env('.') }), null, 'a relative PATH entry is never trusted');
});

// why: catches kit-agy-install with a missing skills folder (U1 exit)
test('kit-agy-install with a missing skills folder -> exit 1, no adapter or adapter.sha written', async () => {
	const { spawnSync } = await import('node:child_process');
	const node = fs.realpathSync.native(process.execPath);
	const sandboxEnv = await loadSandboxEnv();
	const sbDir = kitTemp.makeTemp('k514-miss-sb-');
	const sandboxRoot = process.env.KIT_TEST_SANDBOX_ROOT || sbDir;
	const kit = kitTemp.makeTemp('k514-kit-');
	fs.mkdirSync(path.join(kit, 'scripts'), { recursive: true });
	fs.mkdirSync(path.join(kit, 'user', 'kit-tools'), { recursive: true });
	fs.copyFileSync(INSTALLER, path.join(kit, 'scripts', 'kit-agy-install.mjs'));
	fs.copyFileSync(SANDBOX_MOD, path.join(kit, 'scripts', 'test-env-sandbox.mjs'));
	for (const f of ['agy-adapter.cjs', 'owner-yes.cjs']) fs.copyFileSync(path.resolve('user/kit-tools', f), path.join(kit, 'user', 'kit-tools', f));
	const claudeHome = kitTemp.makeTemp('k514-claude-');
	const project = kitTemp.makeTemp('k514-proj-');
	const sbEnv = sandboxEnv(sbDir, process.env, { sandboxRoot });
	const prevEnv = { ...process.env };
	let result;
	try {
		for (const k of Object.keys(process.env)) if (!(k in sbEnv)) delete process.env[k];
		Object.assign(process.env, sbEnv);
		const r = spawnSync(node, [path.join(kit, 'scripts', 'kit-agy-install.mjs')], { cwd: project, encoding: 'utf8', env: { ...process.env, KIT_CLAUDE_HOME: claudeHome, GROK_HOME: kitTemp.makeTemp('k514-grok-') }, timeout: 60000 });
		result = r;
	} finally {
		for (const k of Object.keys(process.env)) if (!(k in prevEnv)) delete process.env[k];
		Object.assign(process.env, prevEnv);
	}
	assert.equal(result.status, 1, `${result.stdout}${result.stderr}`);
	assert.equal(fs.existsSync(path.join(claudeHome, 'kit-tools', 'agy-adapter.cjs')), false, 'a half-install adapter was written');
	assert.equal(fs.existsSync(path.join(claudeHome, 'kit-agy', 'adapter.sha')), false, 'a half-install sha was written');
	assert.equal(fs.existsSync(path.join(project, '.agents')), false, 'a half-install project folder was written');
	// A skills folder that is there but empty is refused for that reason, with the real node path so no link refusal answers first.
	const installAgy = await load();
	const emptyCh = kitTemp.makeTemp('k514-empty-ch-');
	await assert.rejects(() => installAgy({ projectDir: kitTemp.makeTemp('k514-empty-p-'), claudeHome: emptyCh, grokHome: kitTemp.makeTemp('k514-empty-gh-'), skillsDir: kitTemp.makeTemp('k514-empty-skills-'), nodePath: node }), /holds no skill/);
	assert.equal(fs.existsSync(path.join(emptyCh, 'kit-tools', 'agy-adapter.cjs')), false, 'empty skills wrote the adapter');
});

// why: guards rule:security-standards (Intake #204 NG #443: flat AGY entries, matcher "*" on every event incl. PostToolUse, and global ~/.gemini/config/hooks.json)
test('antigravity install writes flat entries with matcher "*" on every event and installs global gemini hooks.json', async () => {
	const installAgy = await load();
	const projectDir = kitTemp.makeTemp('agy-flat-proj-');
	const claudeHome = kitTemp.makeTemp('agy-flat-claude-');
	const grokHome = kitTemp.makeTemp('agy-flat-grok-');
	const geminiHome = kitTemp.makeTemp('agy-flat-gemini-');
	await installAgy({ projectDir, claudeHome, grokHome, geminiHome, skillsDir: skillTree(), nodePath: process.execPath });

	const hooksPath = path.join(projectDir, '.agents', 'hooks.json');
	const globalHooksPath = path.join(geminiHome, 'config', 'hooks.json');
	assert.equal(fs.existsSync(globalHooksPath), true, 'global gemini config/hooks.json must be written');
	const hooksText = fs.readFileSync(hooksPath, 'utf8');
	assert.equal(fs.readFileSync(globalHooksPath, 'utf8'), hooksText, 'global and workspace hooks.json match');
	const globalSha = crypto.createHash('sha256').update(hooksText).digest('hex');
	assert.equal(fs.readFileSync(path.join(claudeHome, 'kit-agy', 'global-hooks.sha'), 'utf8').trim(), globalSha);

	const doc = JSON.parse(hooksText);
	assert.deepEqual(Object.keys(doc), ['hooks'], 'exactly one top-level key "hooks"');
	for (const ev of ['SessionStart', 'PreInvocation', 'PreToolUse', 'PostToolUse', 'Stop']) {
		const entries = doc.hooks[ev];
		assert.ok(Array.isArray(entries) && entries.length >= 1, `${ev} must have entries`);
		for (const entry of entries) {
			assert.equal(Object.hasOwn(entry, 'hooks'), false, `${ev} must not use nested { hooks: [...] }`);
			assert.equal(entry.matcher, '*', `${ev} must carry matcher "*"`);
			assert.equal(entry.type, 'command', `${ev} must have type command`);
			assert.equal(typeof entry.command, 'string');
		}
	}

	const realGem = kitTemp.makeTemp('agy-flat-realgem-');
	const linkGem = path.join(kitTemp.makeTemp('agy-flat-linkgem-'), 'gem');
	fs.symlinkSync(realGem, linkGem, process.platform === 'win32' ? 'junction' : 'dir');
	await assert.rejects(
		() => installAgy({ projectDir: kitTemp.makeTemp('agy-flat-p2-'), claudeHome: kitTemp.makeTemp('agy-flat-c2-'), grokHome: kitTemp.makeTemp('agy-flat-g2-'), geminiHome: linkGem, skillsDir: skillTree(), nodePath: process.execPath }),
		/symlink|junction|link/i,
	);
});