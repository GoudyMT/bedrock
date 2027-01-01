// Hold modes (U9, build 24): a hold either logs or enforces. user/kit-hooks/holds.json lists every hold and its mode,
// user/kit-hooks/hold-mode.cjs reads that mode for a hook, agent-model.cjs logs through it, and
// user/kit-tools/hold-check.mjs stops a release from dropping an enforced hold to log or removing it. Each test runs
// the modules in a temp folder, with HOME and the Claude config folder pointed at temp dirs.
import { test } from './harness.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { spawnSync } from 'node:child_process';
import kitTemp from '../project/.claude/kit-temp.cjs';

kitTemp.sessionRoot();
const require = createRequire(import.meta.url);
const HOLD_MODE = path.resolve('user/kit-hooks/hold-mode.cjs');
const AGENT_MODEL = path.resolve('user/kit-hooks/agent-model.cjs');
const HOLD_CHECK = path.resolve('user/kit-tools/hold-check.mjs');
const REAL_HOLDS = path.resolve('user/kit-hooks/holds.json');

// A child process environment whose home and Claude config folders are temp dirs, so no test reads the real home.
function isolatedEnv(extra = {}) {
	const home = kitTemp.makeTemp('hold-home-');
	const config = path.join(home, '.claude');
	return { ...process.env, HOME: home, USERPROFILE: home, CLAUDE_CONFIG_DIR: config, KIT_CLAUDE_HOME: config, ...extra };
}

const GIT_ID = { GIT_AUTHOR_NAME: 'Tester', GIT_AUTHOR_EMAIL: 'tester@example.invalid', GIT_COMMITTER_NAME: 'Tester', GIT_COMMITTER_EMAIL: 'tester@example.invalid' };
function git(cwd, args) {
	const r = spawnSync('git', ['-c', 'commit.gpgsign=false', '-c', 'tag.gpgsign=false', ...args], { cwd, env: isolatedEnv(GIT_ID), encoding: 'utf8' });
	assert.equal(r.status, 0, `git ${args.join(' ')} failed: ${r.stderr}`);
	return r.stdout;
}

// Writes files under dir; a null text removes the file.
function put(dir, files) {
	for (const [rel, text] of Object.entries(files)) {
		const file = path.join(dir, rel);
		if (text === null) {
			fs.rmSync(file, { force: true });
			continue;
		}
		fs.mkdirSync(path.dirname(file), { recursive: true });
		fs.writeFileSync(file, text);
	}
}
function save(dir, message, tag) {
	git(dir, ['add', '-A']);
	git(dir, ['commit', '-q', '--allow-empty', '-m', message]);
	if (tag) git(dir, ['tag', tag]);
}
function repo() {
	const dir = kitTemp.makeTemp('hold-check-');
	git(dir, ['init', '-q', '-b', 'main']);
	return dir;
}
const holdsText = (holds) => `${JSON.stringify({ holds }, null, 2)}\n`;
const hookPath = (name) => `user/kit-hooks/${name}`;
const hookText = (name) => `// ${name}\n`;

// Runs the kit check in dir with the given arguments; out holds stdout and stderr together.
function runCheck(dir, args = [], extraEnv = {}) {
	const r = spawnSync(process.execPath, [HOLD_CHECK, ...args], { cwd: dir, env: isolatedEnv(extraEnv), encoding: 'utf8' });
	return { code: r.status, out: `${r.stdout}${r.stderr}` };
}

// A repo whose release (tag v1.0.0 by default) holds the given holds and hook files; then the working tree holds `after`.
// before undefined means the release has no holds.json at all; after undefined leaves the working tree's holds.json as the release had it.
function scenario({ before, after, hooks = [], tag = 'v1.0.0' }) {
	const dir = repo();
	const files = { 'README.md': 'kit\n' };
	if (before !== undefined) files['user/kit-hooks/holds.json'] = holdsText(before);
	for (const h of hooks) files[hookPath(h)] = hookText(h);
	put(dir, files);
	save(dir, 'release', tag);
	// after null deletes the working tree's holds.json.
	if (after !== undefined) put(dir, { 'user/kit-hooks/holds.json': after === null ? null : holdsText(after) });
	return dir;
}

// A copy of hold-mode.cjs alone in a temp folder, with the given holds.json text (or none), so it reads that file and nothing else.
function holdModeDir(holdsFile) {
	const dir = kitTemp.makeTemp('hold-mode-');
	fs.copyFileSync(HOLD_MODE, path.join(dir, 'hold-mode.cjs'));
	if (holdsFile !== undefined) fs.writeFileSync(path.join(dir, 'holds.json'), holdsFile);
	return dir;
}
const modeOf = (dir) => require(path.join(dir, 'hold-mode.cjs')).mode;

// why: guards rule:kit-standards (a build hold missing from holds.json is never checked)
// renamed from: holds.json lists the agent-model and handoff-gate holds, both in log mode
// renamed from: holds.json lists the agent-model hold in log mode and the handoff-gate hold in enforce mode
// renamed from: holds.json lists the agent-model, spend-breaker and handoff-gate holds in enforce mode
test('holds.json lists agent-model in log mode and effort-policy, spend-breaker and handoff-gate in enforce mode', () => {
	let holds;
	assert.doesNotThrow(() => { holds = JSON.parse(fs.readFileSync(REAL_HOLDS, 'utf8')).holds; }, 'user/kit-hooks/holds.json reads as JSON with a holds list');
	const byId = Object.fromEntries(holds.map((h) => [h.id, h]));
	assert.deepEqual(byId['agent-model'] && { hook: byId['agent-model'].hook, mode: byId['agent-model'].mode }, { hook: 'agent-model.cjs', mode: 'log' });
	assert.deepEqual(byId['effort-policy'] && { hook: byId['effort-policy'].hook, mode: byId['effort-policy'].mode, tier: byId['effort-policy'].tier }, { hook: 'agent-model.cjs', mode: 'enforce', tier: 'high' });
	assert.deepEqual(byId['spend-breaker'] && { hook: byId['spend-breaker'].hook, mode: byId['spend-breaker'].mode, tier: byId['spend-breaker'].tier }, { hook: 'agent-model.cjs', mode: 'enforce', tier: 'high' });
	// H5 (the owner's yes to enforce, 2026-11-23): the hand-back gate enforces, high tier
	assert.deepEqual(byId['handoff-gate'] && { hook: byId['handoff-gate'].hook, mode: byId['handoff-gate'].mode, tier: byId['handoff-gate'].tier }, { hook: 'handoff-gate.cjs', mode: 'enforce', tier: 'high' });
});

// why: guards rule:kit-standards (a listed log hold read back as enforce)
test('hold-mode returns log for a hold listed as log and enforce for one listed as enforce', () => {
	let mode;
	assert.doesNotThrow(() => { mode = modeOf(holdModeDir(holdsText([{ id: 'one-hold', hook: 'one.cjs', mode: 'log' }, { id: 'two-hold', hook: 'two.cjs', mode: 'enforce' }]))); }, 'hold-mode.cjs loads and reads the holds beside it');
	assert.equal(mode('one-hold'), 'log');
	assert.equal(mode('two-hold'), 'enforce');
});

// why: guards rule:kit-standards
test('hold-mode returns enforce for an id not in the list, so existing holds keep blocking', () => {
	let mode;
	assert.doesNotThrow(() => { mode = modeOf(holdModeDir(holdsText([{ id: 'other-hold', hook: 'other.cjs', mode: 'log' }]))); }, 'hold-mode.cjs loads');
	assert.equal(mode('unlisted-hold'), 'enforce');
});


// why: guards rule:kit-standards (a deleted holds.json read as log drops enforcement)
test('hold-mode returns enforce and does not throw when holds.json is missing', () => {
	let mode;
	assert.doesNotThrow(() => { mode = modeOf(holdModeDir(undefined)); }, 'hold-mode.cjs loads');
	assert.doesNotThrow(() => mode('any-hold'), 'a missing holds.json is read without a throw');
	assert.equal(mode('any-hold'), 'enforce');
});

// why: guards rule:kit-standards (a mode typo read as log turns an enforced hold log-only)
test('hold-mode returns enforce for a listed hold whose mode is neither log nor enforce', () => {
	let mode;
	assert.doesNotThrow(() => { mode = modeOf(holdModeDir(holdsText([{ id: 'typo-hold', hook: 'typo.cjs', mode: 'warn' }]))); }, 'hold-mode.cjs loads');
	assert.equal(mode('typo-hold'), 'enforce');
});

// why: guards rule:kit-standards (a wrong-shape holds.json throws instead of defaulting to enforce)
test('hold-mode returns enforce and does not throw for holds.json of the wrong shape', () => {
	const shapes = ['{}', '[]', 'null', '{"holds":"x"}', '{"holds":[null,3]}'];
	for (const text of shapes) {
		let mode;
		assert.doesNotThrow(() => { mode = modeOf(holdModeDir(text)); }, `hold-mode.cjs loads with ${text}`);
		assert.doesNotThrow(() => mode('x'), `mode('x') does not throw with ${text}`);
		assert.equal(mode('x'), 'enforce', `mode('x') is enforce with ${text}`);
	}
});


// Runs agent-model.cjs from hookDir once per call in calls, in dir's repo; one result per call, null when it decides nothing.
function checkCalls(hookDir, dir, calls, extraEnv = {}) {
	const coreDest = path.join(hookDir, 'hook-shadow-core.cjs');
	if (!fs.existsSync(coreDest) && fs.existsSync(path.resolve('user/kit-hooks/hook-shadow-core.cjs'))) fs.copyFileSync(path.resolve('user/kit-hooks/hook-shadow-core.cjs'), coreDest);
	const script = "const a = JSON.parse(process.env.KIT_TEST_ARGS); const m = require(path.join(a.hookDir, 'agent-model.cjs')); process.stdout.write(JSON.stringify(a.calls.map((c) => m.check({ tool_name: 'Agent', tool_input: c, cwd: a.dir }))));";
	const args = JSON.stringify({ hookDir, calls, dir });
	return spawnSync(process.execPath, ['-e', `const path = require('node:path'); ${script}`], { env: isolatedEnv({ ...extraEnv, KIT_TEST_ARGS: args }), encoding: 'utf8' });
}

// A Claude config folder holding one role file per name in roles (name -> model line), for the role lookup.
function roleConfig(roles) {
	const config = kitTemp.makeTemp('agent-model-config-');
	for (const [name, model] of Object.entries(roles)) {
		put(path.join(config, 'agents'), { [`${name}.md`]: `---\nname: ${name}\nmodel: ${model}\n---\nrole\n` });
	}
	return config;
}

// The kit-agent-model.log text in dir's repo (the git common folder), read after a check.
function agentLogText(dir) {
	const common = git(dir, ['rev-parse', '--path-format=absolute', '--git-common-dir']).trim();
	return fs.readFileSync(path.join(common, 'kit-agent-model.log'), 'utf8');
}

// why: guards rule:kit-standards (an enforce hold that refuses a call with no role file stops every new agent type)
test('agent-model never refuses a call with no role file under enforce, and logs the enforce mode', () => {
	assert.ok(fs.existsSync(AGENT_MODEL), 'agent-model.cjs is missing');
	const config = roleConfig({ 'opus-role': 'opus' });
	const hookDir = kitTemp.makeTemp('agent-model-enforce-');
	fs.copyFileSync(AGENT_MODEL, path.join(hookDir, 'agent-model.cjs'));
	fs.writeFileSync(path.join(hookDir, 'hold-mode.cjs'), `'use strict';
module.exports = { mode() { return 'enforce'; } };
`);
	const dir = repo();
	const run = checkCalls(hookDir, dir, [{ subagent_type: 'no-such-role' }, { subagent_type: 'opus-role', model: 'haiku' }], { KIT_CLAUDE_HOME: config, CLAUDE_CONFIG_DIR: config });
	assert.equal(run.status, 0, `agent-model.cjs check ran: ${run.stderr}`);
	const decisions = JSON.parse(run.stdout);
	assert.equal(decisions[0], null, 'the no-role-file call is not refused');
	assert.match(agentLogText(dir), /"mode":"enforce"/);
});


// why: catches a deleted holds.json that the check reads as no holds, so an enforce hold vanishes unnoticed
test('hold-check exits 1 and names the hold when the working tree deletes holds.json over an enforce hold', () => {
	const dir = scenario({
		before: [{ id: 'alpha-hold', hook: 'alpha.cjs', mode: 'enforce' }],
		hooks: ['alpha.cjs'],
		after: null,
	});
	const r = runCheck(dir, [dir, '--base', 'v1.0.0']);
	assert.equal(r.code, 1, r.out);
	assert.match(r.out, /alpha-hold/);
});

// why: catches an untracked hook file treated as missing, so a hold whose hook is new cannot be added
test('hold-check exits 0 when the hook file a new hold names is present but untracked', () => {
	const dir = scenario({
		before: undefined,
		after: [{ id: 'beta-hold', hook: 'beta.cjs', mode: 'log' }],
		hooks: [],
	});
	put(dir, { [hookPath('beta.cjs')]: hookText('beta.cjs') });
	const r = runCheck(dir, [dir, '--base', 'v1.0.0']);
	assert.equal(r.code, 0, r.out);
});

// why: catches a hook committed at the release then deleted from disk, which leaves its hold guarding nothing
test('hold-check exits 1 and names the hold when a hook committed at the release is deleted from disk', () => {
	const dir = scenario({
		before: [{ id: 'alpha-hold', hook: 'alpha.cjs', mode: 'enforce' }],
		hooks: ['alpha.cjs'],
	});
	put(dir, { [hookPath('alpha.cjs')]: null });
	const r = runCheck(dir, [dir, '--base', 'v1.0.0']);
	assert.equal(r.code, 1, r.out);
	assert.match(r.out, /alpha-hold/);
});

// why: catches a dropped enforce hold that the release check lets through as a plain mode change
test('hold-check exits 1 and names the hold when an enforce hold is log at the release', () => {
	const dir = scenario({
		before: [{ id: 'alpha-hold', hook: 'alpha.cjs', mode: 'enforce' }],
		hooks: ['alpha.cjs'],
		after: [{ id: 'alpha-hold', hook: 'alpha.cjs', mode: 'log' }],
	});
	const r = runCheck(dir, [dir, '--base', 'v1.0.0']);
	assert.equal(r.code, 1, r.out);
	assert.match(r.out, /alpha-hold/);
});

// why: catches an enforce hold deleted from holds.json, which hold-check must report as a drop
test('hold-check exits 1 and names the hold when an enforce hold is gone from the list', () => {
	const dir = scenario({
		before: [{ id: 'alpha-hold', hook: 'alpha.cjs', mode: 'enforce' }],
		hooks: ['alpha.cjs'],
		after: [],
	});
	const r = runCheck(dir, [dir, '--base', 'v1.0.0']);
	assert.equal(r.code, 1, r.out);
	assert.match(r.out, /alpha-hold/);
});

// why: catches a hold naming a hook file that was renamed or never added, so the hold guards nothing
test('hold-check exits 1 and names the hold when its hook file is missing from user/kit-hooks', () => {
	const dir = scenario({
		before: undefined,
		after: [{ id: 'beta-hold', hook: 'beta.cjs', mode: 'log' }],
		hooks: [],
	});
	const r = runCheck(dir, [dir, '--base', 'v1.0.0']);
	assert.equal(r.code, 1, r.out);
	assert.match(r.out, /beta-hold/);
});

// why: catches a release with no holds.json, which the check must accept rather than fail on a missing base file
test('hold-check exits 0 when the release has no holds.json and the new holds have their hook files', () => {
	const dir = scenario({
		before: undefined,
		after: [{ id: 'beta-hold', hook: 'beta.cjs', mode: 'log' }],
		hooks: ['beta.cjs'],
	});
	const r = runCheck(dir, [dir, '--base', 'v1.0.0']);
	assert.equal(r.code, 0, r.out);
});

// why: catches a check that flags a hold tightened from log to enforce, which is the direction a release may go
test('hold-check exits 0 when enforce holds stay enforce and a log hold moves to enforce', () => {
	const dir = scenario({
		before: [
			{ id: 'alpha-hold', hook: 'alpha.cjs', mode: 'enforce' },
			{ id: 'beta-hold', hook: 'beta.cjs', mode: 'log' },
		],
		hooks: ['alpha.cjs', 'beta.cjs'],
		after: [
			{ id: 'alpha-hold', hook: 'alpha.cjs', mode: 'enforce' },
			{ id: 'beta-hold', hook: 'beta.cjs', mode: 'enforce' },
		],
	});
	const r = runCheck(dir, [dir, '--base', 'v1.0.0']);
	assert.equal(r.code, 0, r.out);
});

// why: catches the default base read by text or date, so the wrong tag is compared and a real drop goes unflagged
test('hold-check with no --base compares against the latest v* tag by version, not by text or by date', () => {
	const dir = repo();
	put(dir, { 'user/kit-hooks/alpha.cjs': hookText('alpha.cjs'), 'user/kit-hooks/holds.json': holdsText([{ id: 'alpha-hold', hook: 'alpha.cjs', mode: 'log' }]) });
	save(dir, 'release 1.9.0', 'v1.9.0');
	put(dir, { 'user/kit-hooks/holds.json': holdsText([{ id: 'alpha-hold', hook: 'alpha.cjs', mode: 'enforce' }]) });
	save(dir, 'release 1.10.0', 'v1.10.0');
	// A newer non-v tag holds the hold as log; only v* tags may serve as the default base.
	put(dir, { 'user/kit-hooks/holds.json': holdsText([{ id: 'alpha-hold', hook: 'alpha.cjs', mode: 'log' }]) });
	save(dir, 'old build', 'old-build');
	const r = runCheck(dir, [dir]);
	assert.equal(r.code, 1, r.out);
	assert.match(r.out, /alpha-hold/);
});

// why: catches --base ignored, so a check against an older release passes or fails for the wrong tag
test('hold-check with --base checks against the named ref, not the latest tag', () => {
	const dir = repo();
	put(dir, { 'user/kit-hooks/alpha.cjs': hookText('alpha.cjs'), 'user/kit-hooks/holds.json': holdsText([{ id: 'alpha-hold', hook: 'alpha.cjs', mode: 'enforce' }]) });
	save(dir, 'release 1.9.0', 'v1.9.0');
	put(dir, { 'user/kit-hooks/holds.json': holdsText([{ id: 'alpha-hold', hook: 'alpha.cjs', mode: 'log' }]) });
	save(dir, 'release 1.10.0', 'v1.10.0');
	const r = runCheck(dir, [dir, '--base', 'v1.9.0']);
	assert.equal(r.code, 1, r.out);
	assert.match(r.out, /alpha-hold/);
});

// why: catches a check run outside a git repo that exits 0 and passes a release it could not compare
test('hold-check exits 2 when the kit dir is not a git repo', () => {
	const dir = kitTemp.makeTemp('hold-plain-');
	put(dir, { 'user/kit-hooks/holds.json': holdsText([{ id: 'alpha-hold', hook: 'alpha.cjs', mode: 'log' }]), 'user/kit-hooks/alpha.cjs': hookText('alpha.cjs') });
	// The ceiling stops git from finding an enclosing repo above the temp folder.
	const r = runCheck(dir, [dir], { GIT_CEILING_DIRECTORIES: path.dirname(dir) });
	assert.equal(r.code, 2, r.out);
});

// why: catches the kit dir argument ignored, so a check run from another folder reads the wrong kit's holds
test('hold-check reads the kit dir it is given, not the folder it is run from', () => {
	const kit = scenario({
		before: [{ id: 'alpha-hold', hook: 'alpha.cjs', mode: 'enforce' }],
		hooks: ['alpha.cjs'],
		after: [{ id: 'alpha-hold', hook: 'alpha.cjs', mode: 'log' }],
	});
	const elsewhere = kitTemp.makeTemp('hold-elsewhere-');
	const r = runCheck(elsewhere, [kit, '--base', 'v1.0.0']);
	assert.equal(r.code, 1, r.out);
	assert.match(r.out, /alpha-hold/);
});

// why: catches a hook named by a path that climbs out of user/kit-hooks or nests in it, which passes because the file exists
test('hold-check exits 1 when a hold names its hook by a path, even when that path is a real file', () => {
	const dir = scenario({
		before: undefined,
		after: [
			{ id: 'beta-hold', hook: '../escape.cjs', mode: 'log' },
			{ id: 'gamma-hold', hook: 'sub/nested.cjs', mode: 'log' },
			{ id: 'ok-hold', hook: 'ok.cjs', mode: 'log' },
		],
		hooks: ['ok.cjs'],
	});
	put(dir, { 'user/escape.cjs': hookText('escape.cjs'), 'user/kit-hooks/sub/nested.cjs': hookText('nested.cjs') });
	const r = runCheck(dir, [dir, '--base', 'v1.0.0']);
	assert.equal(r.code, 1, r.out);
	assert.match(r.out, /beta-hold/);
	assert.match(r.out, /gamma-hold/);
	// Control: a plain file name that exists is not named.
	assert.doesNotMatch(r.out, /ok-hold/);
});

// why: catches a duplicate hold id read by its first entry, so a log entry beside an enforce one drops the enforce hold unnoticed
test('hold-check reads a duplicate hold id as enforce unless every entry for it says log', () => {
	const mixed = scenario({
		before: [{ id: 'alpha-hold', hook: 'alpha.cjs', mode: 'enforce' }],
		hooks: ['alpha.cjs'],
		after: [{ id: 'alpha-hold', hook: 'alpha.cjs', mode: 'log' }, { id: 'alpha-hold', hook: 'alpha.cjs', mode: 'enforce' }],
	});
	const kept = runCheck(mixed, [mixed, '--base', 'v1.0.0']);
	assert.equal(kept.code, 0, kept.out);
	const allLog = scenario({
		before: [{ id: 'alpha-hold', hook: 'alpha.cjs', mode: 'enforce' }],
		hooks: ['alpha.cjs'],
		after: [{ id: 'alpha-hold', hook: 'alpha.cjs', mode: 'log' }, { id: 'alpha-hold', hook: 'alpha.cjs', mode: 'log' }],
	});
	const dropped = runCheck(allLog, [allLog, '--base', 'v1.0.0']);
	assert.equal(dropped.code, 1, dropped.out);
	assert.match(dropped.out, /alpha-hold/);
});

// why: catches a bad --base, a base holds.json that is no holds list, or a bad argument passing as a clean check
test('hold-check exits 2 for a base that is no commit, a base holds.json that is no list, and a bad argument', () => {
	const dir = scenario({
		before: [{ id: 'alpha-hold', hook: 'alpha.cjs', mode: 'enforce' }],
		hooks: ['alpha.cjs'],
	});
	assert.equal(runCheck(dir, [dir, '--base', 'v9.9.9']).code, 2, 'a base that is no commit');
	assert.equal(runCheck(dir, [dir, '--base']).code, 2, '--base with no ref');
	assert.equal(runCheck(dir, [dir, '--no-such-flag']).code, 2, 'an unknown argument');
	const bad = repo();
	put(bad, { 'user/kit-hooks/holds.json': '{"holds":"x"}\n' });
	save(bad, 'release 1.0.0', 'v1.0.0');
	const r = runCheck(bad, [bad, '--base', 'v1.0.0']);
	assert.equal(r.code, 2, r.out);
	assert.match(r.out, /does not read as a holds list/);
});

// why: catches the default base picked by tag creation date, so a v1.9.0 tagged after v1.10.0 reads as the latest release
test('hold-check with no --base takes the highest v* version when a lower one was tagged later', () => {
	const dir = repo();
	put(dir, { 'user/kit-hooks/alpha.cjs': hookText('alpha.cjs'), 'user/kit-hooks/holds.json': holdsText([{ id: 'alpha-hold', hook: 'alpha.cjs', mode: 'enforce' }]) });
	save(dir, 'release 1.10.0', 'v1.10.0');
	put(dir, { 'user/kit-hooks/holds.json': holdsText([{ id: 'alpha-hold', hook: 'alpha.cjs', mode: 'log' }]) });
	save(dir, 'release 1.9.0', 'v1.9.0');
	const r = runCheck(dir, [dir]);
	assert.equal(r.code, 1, r.out);
	assert.match(r.out, /alpha-hold/);
});

// why: guards rule:agent-role-table (an enforce hold that agent-model logs and passes lets a model mismatch through)
test('agent-model refuses a model-mismatch call when its hold reads enforce, and passes and logs it under log', () => {
	assert.ok(fs.existsSync(AGENT_MODEL), 'user/kit-hooks/agent-model.cjs is missing');
	assert.ok(fs.existsSync(HOLD_MODE), 'user/kit-hooks/hold-mode.cjs is missing');
	const hookDir = kitTemp.makeTemp('agent-model-modes-');
	fs.copyFileSync(AGENT_MODEL, path.join(hookDir, 'agent-model.cjs'));
	if (fs.existsSync(path.resolve('user/kit-hooks/hook-shadow-core.cjs'))) fs.copyFileSync(path.resolve('user/kit-hooks/hook-shadow-core.cjs'), path.join(hookDir, 'hook-shadow-core.cjs'));
	fs.copyFileSync(HOLD_MODE, path.join(hookDir, 'hold-mode.cjs'));
	const config = roleConfig({ 'opus-role': 'opus' });
	const env = { KIT_CLAUDE_HOME: config, CLAUDE_CONFIG_DIR: config };
	const calls = [{ subagent_type: 'opus-role', model: 'haiku' }, { subagent_type: 'opus-role', model: 'opus' }];
	const setMode = (mode) => fs.writeFileSync(path.join(hookDir, 'holds.json'), holdsText([{ id: 'agent-model', hook: 'agent-model.cjs', mode }]));
	const dir = repo();
	setMode('enforce');
	const enforced = checkCalls(hookDir, dir, calls, env);
	assert.equal(enforced.status, 0, enforced.stderr);
	const decisions = JSON.parse(enforced.stdout);
	assert.equal(decisions[0] && decisions[0].hookSpecificOutput && decisions[0].hookSpecificOutput.permissionDecision, 'deny', `the mismatch call is refused: ${enforced.stdout}`);
	assert.equal(decisions[1], null, 'the same-family call is not refused');
	setMode('log');
	const logged = checkCalls(hookDir, dir, calls, env);
	assert.equal(logged.status, 0, logged.stderr);
	assert.deepEqual(JSON.parse(logged.stdout), [null, null], 'under log neither call is refused');
	assert.match(agentLogText(dir), /"mode":"log"/);
});

// why: guards rule:agent-role-table (a hook copied without hold-mode.cjs must log its miss, never refuse or hide it)
test('agent-model marks a log row holdModeMissing when hold-mode.cjs is absent, and not when it is present', () => {
	assert.ok(fs.existsSync(AGENT_MODEL), 'user/kit-hooks/agent-model.cjs is missing');
	assert.ok(fs.existsSync(HOLD_MODE), 'user/kit-hooks/hold-mode.cjs is missing');
	const config = roleConfig({ 'opus-role': 'opus' });
	const env = { KIT_CLAUDE_HOME: config, CLAUDE_CONFIG_DIR: config };
	const call = [{ subagent_type: 'opus-role', model: 'haiku' }];
	const bare = kitTemp.makeTemp('agent-model-nohold-');
	fs.copyFileSync(AGENT_MODEL, path.join(bare, 'agent-model.cjs'));
	const dirBare = repo();
	const missing = checkCalls(bare, dirBare, call, env);
	assert.equal(missing.status, 0, missing.stderr);
	assert.deepEqual(JSON.parse(missing.stdout), [null], 'the fallback to log does not refuse the mismatch call');
	const rowBare = JSON.parse(agentLogText(dirBare).trim().split('\n')[0]);
	assert.equal(rowBare.mode, 'log');
	assert.equal(rowBare.holdModeMissing, true, JSON.stringify(rowBare));
	const full = kitTemp.makeTemp('agent-model-withhold-');
	fs.copyFileSync(AGENT_MODEL, path.join(full, 'agent-model.cjs'));
	fs.copyFileSync(HOLD_MODE, path.join(full, 'hold-mode.cjs'));
	fs.writeFileSync(path.join(full, 'holds.json'), holdsText([{ id: 'agent-model', hook: 'agent-model.cjs', mode: 'log' }]));
	const dirFull = repo();
	assert.equal(checkCalls(full, dirFull, call, env).status, 0);
	const rowFull = JSON.parse(agentLogText(dirFull).trim().split('\n')[0]);
	assert.equal('holdModeMissing' in rowFull, false, JSON.stringify(rowFull));
});

// why: catches a broken RECORD that handoff-gate only logs under enforce, so the hand-back reaches the lead with no refusal
test('handoff-gate refuses a broken RECORD block under enforce, and stays silent for a valid one or under log', () => {
	assert.ok(fs.existsSync(path.resolve('user/kit-hooks/handoff-gate.cjs')), 'user/kit-hooks/handoff-gate.cjs is missing');
	assert.ok(fs.existsSync(path.resolve('user/kit-tools/handoff.mjs')), 'user/kit-tools/handoff.mjs is missing');
	const kit = kitTemp.makeTemp('handoff-gate-kit-');
	fs.cpSync(path.resolve('user/kit-hooks'), path.join(kit, 'kit-hooks'), { recursive: true });
	fs.mkdirSync(path.join(kit, 'kit-tools'), { recursive: true });
	fs.copyFileSync(path.resolve('user/kit-tools/handoff.mjs'), path.join(kit, 'kit-tools', 'handoff.mjs'));
	const gate = path.join(kit, 'kit-hooks', 'handoff-gate.cjs');
	const setMode = (mode) => fs.writeFileSync(path.join(kit, 'kit-hooks', 'holds.json'), holdsText([{ id: 'handoff-gate', hook: 'handoff-gate.cjs', mode }]));
	const cwd = kitTemp.makeTemp('handoff-gate-repo-');
	spawnSync('git', ['-C', cwd, 'init', '-q', '-b', 'main'], { encoding: 'utf8' });
	const ROLE = '{"role": "builder", "commit": "abc1234"}';
	const FIELDS = { id: 'F1', severity: 'low', status: 'red', where: 'tests/a.test.mjs:1', claim: 'c', proof: 'p', fix: '-' };
	const broken = ['Prose.', 'RECORD:', ROLE, JSON.stringify({ ...FIELDS, proof: '' })].join('\n');
	const valid = ['Prose.', 'RECORD:', ROLE, JSON.stringify(FIELDS)].join('\n');
	const send = (message) => spawnSync(process.execPath, [gate], { encoding: 'utf8', input: JSON.stringify({ hook_event_name: 'PreToolUse', tool_name: 'SubagentHandback', tool_input: { message }, cwd }) });
	setMode('enforce');
	const refused = send(broken);
	assert.equal(refused.status, 0, refused.stderr);
	let out = null;
	assert.doesNotThrow(() => { out = JSON.parse(refused.stdout); }, `enforce prints a decision: ${refused.stdout}`);
	assert.equal(out && out.hookSpecificOutput && out.hookSpecificOutput.permissionDecision, 'deny', `the broken record is refused: ${refused.stdout}`);
	assert.equal(send(valid).stdout.trim(), '', 'a valid record is not refused');
	setMode('log');
	assert.equal(send(broken).stdout.trim(), '', 'under log the gate prints nothing');
});

// why: catches handoff.mjs warning about a missing clarity that the gate never logs, so the warning reaches no log
test('handoff-gate logs the missing-clarity warning for a valid tester record, and not once clarity is given', () => {
	const cwd = kitTemp.makeTemp('handoff-warn-repo-');
	spawnSync('git', ['-C', cwd, 'init', '-q', '-b', 'main'], { encoding: 'utf8' });
	const FIELDS = { id: 'F1', severity: 'low', status: 'red', where: 'tests/a.test.mjs:1', claim: 'c', proof: 'p', fix: '-' };
	const noClarity = ['Prose.', 'RECORD:', '{"role": "tester", "commit": "abc1234"}', JSON.stringify(FIELDS)].join('\n');
	const clear = ['Prose.', 'RECORD:', '{"role": "tester", "commit": "abc1234", "clarity": "clear"}', JSON.stringify(FIELDS)].join('\n');
	const send = (message) => spawnSync(process.execPath, [path.resolve('user/kit-hooks/handoff-gate.cjs')], { encoding: 'utf8', input: JSON.stringify({ hook_event_name: 'PreToolUse', tool_name: 'SubagentHandback', tool_input: { message }, cwd }) });
	const logFile = path.join(cwd, '.git', 'kit-guard-open.log');
	const rows = () => (fs.existsSync(logFile) ? fs.readFileSync(logFile, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)) : []);
	const warned = send(noClarity);
	assert.equal(warned.status, 0, warned.stderr);
	assert.equal(warned.stdout.trim(), '', 'a warning is logged, never printed as a decision');
	assert.equal(rows().length, 1, 'one row for the missing clarity');
	assert.match(JSON.stringify(rows()[0].warnings), /missing clarity/);
	assert.equal(send(clear).status, 0);
	assert.equal(rows().length, 1, 'a record with clarity adds no row');
});

// why: catches H5 a why-less new test in a hand-back RECORD reaching the lead because the shipped handoff-gate hold only logs
test('H5: with holds.json as shipped, a hand-back whose RECORD lists a why-less new test is refused, even when the log write fails', () => {
	const cwd = kitTemp.makeTemp('handoff-h5-repo-');
	git(cwd, ['init', '-q', '-b', 'main']);
	fs.mkdirSync(path.join(cwd, 'tests'));
	fs.writeFileSync(path.join(cwd, 'tests', 'a.test.mjs'), "// why: catches an old one that the repo already had in it\ntest('old one', () => {});\n");
	git(cwd, ['add', '-A']);
	git(cwd, ['commit', '-q', '-m', 'test: first']);
	fs.appendFileSync(path.join(cwd, 'tests', 'a.test.mjs'), "test('new one', () => {});\n");
	git(cwd, ['add', '-A']);
	git(cwd, ['commit', '-q', '-m', 'test: add a why-less one']);
	const sha = git(cwd, ['rev-parse', 'HEAD']);
	const FIELDS = { id: 'F1', severity: 'low', status: 'red', where: 'tests/a.test.mjs:2', claim: 'c', proof: 'p', fix: '-' };
	const role = { role: 'tester', commit: sha, clarity: 'clear', tests: [{ name: 'new one', why: '// why: catches a new one that the record lists with a why' }] };
	const message = ['Prose.', 'RECORD:', JSON.stringify(role), JSON.stringify(FIELDS)].join('\n');
	const send = () => spawnSync(process.execPath, [path.resolve('user/kit-hooks/handoff-gate.cjs')], { encoding: 'utf8', input: JSON.stringify({ hook_event_name: 'PreToolUse', tool_name: 'SubagentHandback', tool_input: { message }, cwd }) });
	const refused = send();
	assert.equal(refused.status, 0, refused.stderr);
	let out = null;
	assert.doesNotThrow(() => { out = JSON.parse(refused.stdout); }, `a decision is printed: ${refused.stdout}`);
	assert.equal(out && out.hookSpecificOutput && out.hookSpecificOutput.permissionDecision, 'deny', `the why-less new test is refused: ${refused.stdout}`);
	assert.ok(out.hookSpecificOutput.permissionDecisionReason.includes('tests/a.test.mjs::new one'), out.hookSpecificOutput.permissionDecisionReason);
	// the deny holds when the log cannot be written: the log path is a directory
	const common = path.join(cwd, '.git');
	fs.rmSync(path.join(common, 'kit-guard-open.log'), { force: true });
	fs.mkdirSync(path.join(common, 'kit-guard-open.log'));
	const unlogged = send();
	assert.match(unlogged.stdout, /"permissionDecision":"deny"/, `no deny when the log write fails: ${unlogged.stdout}`);
});

// why: guards rule:agent-role-table (a model named in full or in capitals must not pass the family check under enforce)
test('agent-model denies a full or capitalised model name of another family, passes its own full id, and repeats its verdict', () => {
	assert.ok(fs.existsSync(AGENT_MODEL), 'user/kit-hooks/agent-model.cjs is missing');
	assert.ok(fs.existsSync(HOLD_MODE), 'user/kit-hooks/hold-mode.cjs is missing');
	const hookDir = kitTemp.makeTemp('agent-model-bypass-');
	fs.copyFileSync(AGENT_MODEL, path.join(hookDir, 'agent-model.cjs'));
	if (fs.existsSync(path.resolve('user/kit-hooks/hook-shadow-core.cjs'))) fs.copyFileSync(path.resolve('user/kit-hooks/hook-shadow-core.cjs'), path.join(hookDir, 'hook-shadow-core.cjs'));
	fs.copyFileSync(HOLD_MODE, path.join(hookDir, 'hold-mode.cjs'));
	fs.writeFileSync(path.join(hookDir, 'holds.json'), holdsText([{ id: 'agent-model', hook: 'agent-model.cjs', mode: 'enforce' }]));
	const config = roleConfig({ 'opus-role': 'opus' });
	const env = { KIT_CLAUDE_HOME: config, CLAUDE_CONFIG_DIR: config };
	const calls = [{ subagent_type: 'opus-role', model: 'claude-haiku-4-5' }, { subagent_type: 'opus-role', model: 'HAIKU' }, { subagent_type: 'opus-role', model: 'claude-opus-4-5' }];
	const verdicts = () => {
		const r = checkCalls(hookDir, repo(), calls, env);
		assert.equal(r.status, 0, r.stderr);
		return JSON.parse(r.stdout).map((o) => (o && o.hookSpecificOutput ? o.hookSpecificOutput.permissionDecision : null));
	};
	const first = verdicts();
	assert.deepEqual(first, ['deny', 'deny', null], `a full id and a capitalised name of haiku are refused against opus: ${first}`);
	assert.deepEqual(verdicts(), first, 'a repeat run gives the same verdict');
});

// why: guards rule:agent-role-table (a damaged holds list or an unknown mode must read as enforce, and the row must show it)
test('agent-model reads a corrupt holds.json or an unknown mode as enforce, and logs the mode it read', () => {
	const config = roleConfig({ 'opus-role': 'opus' });
	const env = { KIT_CLAUDE_HOME: config, CLAUDE_CONFIG_DIR: config };
	assert.ok(fs.existsSync(AGENT_MODEL), 'agent-model.cjs is missing');
	assert.ok(fs.existsSync(HOLD_MODE), 'hold-mode.cjs is missing');
	const damaged = ['{oops', holdsText([{ id: 'agent-model', hook: 'agent-model.cjs', mode: 'warn' }])];
	for (const text of damaged) {
		const hookDir = kitTemp.makeTemp('agent-model-failclosed-');
		fs.copyFileSync(AGENT_MODEL, path.join(hookDir, 'agent-model.cjs'));
		fs.copyFileSync(HOLD_MODE, path.join(hookDir, 'hold-mode.cjs'));
		fs.writeFileSync(path.join(hookDir, 'holds.json'), text);
		const dir = repo();
		const r = checkCalls(hookDir, dir, [{ subagent_type: 'opus-role', model: 'haiku' }], env);
		assert.equal(r.status, 0, r.stderr);
		const d = JSON.parse(r.stdout)[0];
		assert.equal(d && d.hookSpecificOutput && d.hookSpecificOutput.permissionDecision, 'deny', `a damaged list stops the mismatch: ${text}`);
		assert.equal(JSON.parse(agentLogText(dir).trim().split('\n')[0]).mode, 'enforce', `the row logs enforce: ${text}`);
	}
});

// why: catches a damaged hand-back record that handoff-gate logs but never refuses under enforce, and a repeat changing its verdict
test('handoff-gate refuses a non-JSON line, a missing role line, a missing field, and a CRLF broken record under enforce', () => {
	assert.ok(fs.existsSync(path.resolve('user/kit-hooks/handoff-gate.cjs')), 'user/kit-hooks/handoff-gate.cjs is missing');
	assert.ok(fs.existsSync(path.resolve('user/kit-tools/handoff.mjs')), 'user/kit-tools/handoff.mjs is missing');
	const kit = kitTemp.makeTemp('handoff-gate-bypass-');
	fs.cpSync(path.resolve('user/kit-hooks'), path.join(kit, 'kit-hooks'), { recursive: true });
	fs.mkdirSync(path.join(kit, 'kit-tools'), { recursive: true });
	fs.copyFileSync(path.resolve('user/kit-tools/handoff.mjs'), path.join(kit, 'kit-tools', 'handoff.mjs'));
	fs.writeFileSync(path.join(kit, 'kit-hooks', 'holds.json'), holdsText([{ id: 'handoff-gate', hook: 'handoff-gate.cjs', mode: 'enforce' }]));
	const gate = path.join(kit, 'kit-hooks', 'handoff-gate.cjs');
	const cwd = kitTemp.makeTemp('handoff-gate-bypass-repo-');
	spawnSync('git', ['-C', cwd, 'init', '-q', '-b', 'main'], { encoding: 'utf8' });
	const ROLE = '{"role": "builder", "commit": "abc1234"}';
	const FIELDS = { id: 'F1', severity: 'low', status: 'red', where: 'tests/a.test.mjs:1', claim: 'c', proof: 'p', fix: '-' };
	const send = (message) => spawnSync(process.execPath, [gate], { encoding: 'utf8', input: JSON.stringify({ hook_event_name: 'PreToolUse', tool_name: 'SubagentHandback', tool_input: { message }, cwd }) });
	const verdict = (message) => {
		const r = send(message);
		assert.equal(r.status, 0, r.stderr);
		const d = r.stdout.trim() ? JSON.parse(r.stdout) : null;
		return d && d.hookSpecificOutput ? d.hookSpecificOutput.permissionDecision : null;
	};
	const cases = {
		'a non-JSON line': ['Prose.', 'RECORD:', ROLE, 'not json'].join('\n'),
		'a missing role line': ['Prose.', 'RECORD:', JSON.stringify(FIELDS)].join('\n'),
		'a missing field': ['Prose.', 'RECORD:', ROLE, JSON.stringify({ ...FIELDS, proof: undefined })].join('\n'),
		'a CRLF broken record': ['Prose.', 'RECORD:', ROLE, JSON.stringify({ ...FIELDS, proof: '' })].join('\r\n'),
	};
	for (const [name, message] of Object.entries(cases)) {
		const first = verdict(message);
		assert.equal(first, 'deny', `${name} is refused under enforce`);
		assert.equal(verdict(message), first, `${name} gives the same verdict on a repeat`);
	}
	// Folded control (was its own test): a valid record is not refused.
	assert.equal(verdict(['Prose.', 'RECORD:', ROLE, JSON.stringify(FIELDS)].join('\n')), null, 'a valid record is not refused');
});

// why: guards rule:agent-role-table (a plugin-named role call, kit:checker, must read as its bare role file under enforce)
test('agent-model reads a plugin role name as its bare role file, refusing a mismatch under enforce', () => {
	assert.ok(fs.existsSync(AGENT_MODEL), 'user/kit-hooks/agent-model.cjs is missing');
	assert.ok(fs.existsSync(HOLD_MODE), 'user/kit-hooks/hold-mode.cjs is missing');
	const hookDir = kitTemp.makeTemp('agent-model-plugin-');
	fs.copyFileSync(AGENT_MODEL, path.join(hookDir, 'agent-model.cjs'));
	if (fs.existsSync(path.resolve('user/kit-hooks/hook-shadow-core.cjs'))) fs.copyFileSync(path.resolve('user/kit-hooks/hook-shadow-core.cjs'), path.join(hookDir, 'hook-shadow-core.cjs'));
	fs.copyFileSync(HOLD_MODE, path.join(hookDir, 'hold-mode.cjs'));
	fs.writeFileSync(path.join(hookDir, 'holds.json'), holdsText([{ id: 'agent-model', hook: 'agent-model.cjs', mode: 'enforce' }]));
	const config = roleConfig({ checker: 'opus' });
	const env = { KIT_CLAUDE_HOME: config, CLAUDE_CONFIG_DIR: config };
	const dir = repo();
	const planDir = kitTemp.makeTemp('agent-model-plan-');
	const plan = path.join(planDir, 'plan.md');
	fs.writeFileSync(plan, '# plan\n\n## Units\n\n| Id | Files | Risk | Runs |\n|---|---|---|---|\n| U1 | `user/kit-hooks/agent-model.cjs` | high | parallel |\n');
	const prompt = `Unit: U1\nPlan: ${plan}\n`;
	const calls = [{ subagent_type: 'kit:checker', model: 'haiku', prompt }, { subagent_type: 'checker', model: 'haiku', prompt }, { subagent_type: 'kit:checker', model: 'opus', prompt }];
	const run = checkCalls(hookDir, dir, calls, env);
	assert.equal(run.status, 0, run.stderr);
	const [plugin, bare, same] = JSON.parse(run.stdout);
	assert.equal(plugin && plugin.hookSpecificOutput && plugin.hookSpecificOutput.permissionDecision, 'deny', `kit:checker on haiku is refused: ${run.stdout}`);
	// Folded control: the bare name is refused the same way, and kit:checker on its own family is not refused.
	assert.equal(bare && bare.hookSpecificOutput && bare.hookSpecificOutput.permissionDecision, 'deny', `checker on haiku is refused: ${run.stdout}`);
	assert.equal(same, null, 'kit:checker on opus is not refused');
});

// why: catches a checker that exits other than 0 or 1 leaving no row, so a broken hand-back check fails with nothing logged
test('handoff-gate logs a row with checkerExit when handoff.mjs exits with a code other than 0 or 1, and prints nothing', () => {
	const kit = kitTemp.makeTemp('handoff-gate-exit-');
	fs.cpSync(path.resolve('user/kit-hooks'), path.join(kit, 'kit-hooks'), { recursive: true });
	fs.mkdirSync(path.join(kit, 'kit-tools'), { recursive: true });
	fs.writeFileSync(path.join(kit, 'kit-tools', 'handoff.mjs'), 'process.exit(3);\n');
	fs.writeFileSync(path.join(kit, 'kit-hooks', 'holds.json'), holdsText([{ id: 'handoff-gate', hook: 'handoff-gate.cjs', mode: 'enforce' }]));
	const cwd = kitTemp.makeTemp('handoff-gate-exit-repo-');
	spawnSync('git', ['-C', cwd, 'init', '-q', '-b', 'main'], { encoding: 'utf8' });
	const message = ['Prose.', 'RECORD:', '{"role": "builder", "commit": "abc1234"}', '{"id": "F1"}'].join('\n');
	const r = spawnSync(process.execPath, [path.join(kit, 'kit-hooks', 'handoff-gate.cjs')], { encoding: 'utf8', input: JSON.stringify({ hook_event_name: 'PreToolUse', tool_name: 'SubagentHandback', tool_input: { message }, cwd }) });
	assert.equal(r.status, 0, r.stderr);
	assert.equal(r.stdout.trim(), '', `a checker exit 3 refuses nothing: ${r.stdout}`);
	const logFile = path.join(cwd, '.git', 'kit-guard-open.log');
	const rows = fs.existsSync(logFile) ? fs.readFileSync(logFile, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)) : [];
	assert.equal(rows.length, 1, `one row for the checker exit: ${JSON.stringify(rows)}`);
	assert.equal(rows[0].checkerExit, 3, JSON.stringify(rows[0]));
});

// why: catches a share-path stageIsolatedUnitLock that touches the disk or runs git before it returns, a 65-character unit id or Unit: ../evil that writes a lock or removes its re-seeded staged list, or an isolated builder spawn that leaves no signed unit lock JSON in the git common folder (T3 foreground fence part 2 U2-S7)
test('agent-model stageIsolatedUnitLock skips share immediately and signs valid worktree lock JSON', async () => {
	const contracts = await import('../user/kit-tools/contracts.mjs');
	const { createHash, randomBytes } = await import('node:crypto');
	const sha256 = (s) => createHash('sha256').update(s).digest('hex');
	// The share skip is this function, called on its own: isShare(prompt) returns before any fs or spawnSync call.
	const mod = require(AGENT_MODEL);
	assert.equal(typeof mod.stageIsolatedUnitLock, 'function', 'agent-model.cjs exports stageIsolatedUnitLock');
	const config = kitTemp.makeTemp('stage-config-');
	const spawnCheck = (dir, prompt) => {
		const script = "const m = require(process.env.KIT_STAGE_MODEL); const t0 = Date.now(); let out = null; let err = null; try { out = m.check({ tool_name: 'Agent', session_id: 'sess-1', cwd: process.env.KIT_STAGE_DIR, tool_input: { subagent_type: 'builder', isolation: 'worktree', description: 'unit U1', prompt: process.env.KIT_STAGE_PROMPT } }); } catch (e) { err = String((e && e.message) || e); } process.stdout.write(JSON.stringify({ out, err, ms: Date.now() - t0, now: Date.now(), exports: Object.keys(m) }));";
		const r = spawnSync(process.execPath, ['-e', script], { env: isolatedEnv({ KIT_CLAUDE_HOME: config, CLAUDE_CONFIG_DIR: config, KIT_STAGE_MODEL: AGENT_MODEL, KIT_STAGE_DIR: dir, KIT_STAGE_PROMPT: prompt }), encoding: 'utf8' });
		assert.equal(r.status, 0, r.stderr);
		return JSON.parse(r.stdout);
	};
	const dir = repo();
	const real = fs.realpathSync.native(dir);
	const common = path.join(real, '.git');
	const locks = path.join(common, 'kit-unit-locks');
	fs.mkdirSync(locks, { recursive: true });
	const key = randomBytes(32);
	const keyDir = path.join(config, 'kit-guard', contracts.recordNameOf(real));
	fs.mkdirSync(keyDir, { recursive: true });
	fs.writeFileSync(path.join(keyDir, 'red-run.key'), key);
	const LIST = 'src/a.mjs\nsrc/b.mjs\n';
	// Each case re-seeds staged-builder-<id>.txt, so a refusal cannot hide behind a list an earlier case already unlinked.
	const seedList = (id) => {
		const staged = path.join(locks, `staged-builder-${id}.txt`);
		fs.mkdirSync(path.dirname(staged), { recursive: true });
		fs.writeFileSync(staged, LIST);
		return staged;
	};
	seedList('U1');
	// A placeholder Worktree: line falls back to the call's own folder, so the staged list is found there.
	const prompt = 'Role: builder\nUnit: U1\nWorktree: <absolute path of your own worktree>\nLane: A\nBuild the unit.';
	const res = spawnCheck(real, prompt);
	assert.equal(res.err, null, res.err);
	const lockFile = path.join(locks, `${sha256(prompt)}.json`);
	assert.equal(fs.existsSync(lockFile), true, `the lock is <common>/kit-unit-locks/<promptSha256>.json: ${fs.readdirSync(locks)}`);
	assert.equal(fs.existsSync(path.join(locks, 'staged-builder-U1.txt')), false, 'the staged list is unlinked once the lock is written');
	const row = JSON.parse(fs.readFileSync(lockFile, 'utf8'));
	assert.deepEqual(Object.keys(row).sort(), ['alg', 'createdAtMs', 'crossSession', 'hmac', 'listText', 'promptSha256', 'role', 'session', 'unit'].sort());
	assert.equal(row.session, 'sess-1');
	assert.equal(row.crossSession, false, 'a same-session Agent spawn is not a cross-session spawn');
	assert.equal(row.role, 'builder');
	assert.equal(row.unit, 'U1');
	assert.equal(row.promptSha256, sha256(prompt));
	assert.equal(row.listText, LIST);
	assert.ok(Number.isInteger(row.createdAtMs) && res.now - row.createdAtMs >= -60000 && res.now - row.createdAtMs <= 86400000, `createdAtMs ${row.createdAtMs}`);
	assert.equal(row.alg, 'hmac-sha256');
	assert.equal(contracts.verifyProofRow(row, key), true, 'the lock is signed with the red-run key');
	assert.equal(contracts.verifyProofRow({ ...row, unit: 'U2' }, key), false, 'control: an edited lock no longer verifies');
	// Unit: must match /^[A-Za-z0-9._-]{1,64}$/ before any lock is written. Each id is seeded again on its own.
	const promptFor = (id) => `Role: builder\nUnit: ${id}\nWorktree: <absolute path of your own worktree>\nBuild the unit.`;
	const lockOf = (text) => path.join(locks, `${sha256(text)}.json`);
	const id64 = 'u'.repeat(64);
	const p64 = promptFor(id64);
	const staged64 = seedList(id64);
	const ok64 = spawnCheck(real, p64);
	assert.equal(ok64.err, null, ok64.err);
	assert.equal(fs.existsSync(lockOf(p64)), true, 'a 64-character unit id is in range and stages its lock');
	assert.equal(fs.existsSync(staged64), false, 'a 64-character unit id unlinks its staged list once the lock is written');
	const id65 = 'u'.repeat(65);
	const p65 = promptFor(id65);
	const staged65 = seedList(id65);
	const bad65 = spawnCheck(real, p65);
	assert.equal(bad65.err, null, bad65.err);
	assert.equal(bad65.out && bad65.out.hookSpecificOutput && bad65.out.hookSpecificOutput.permissionDecision, 'deny', 'a 65-character unit id is refused');
	assert.match(bad65.out.hookSpecificOutput.permissionDecisionReason, /invalid Unit/);
	assert.equal(fs.existsSync(lockOf(p65)), false, 'a 65-character unit id writes no lock');
	assert.equal(fs.readFileSync(staged65, 'utf8'), LIST, 'a 65-character unit id leaves its staged list in place');
	const pEvil = promptFor('../evil');
	const stagedEvil = seedList('../evil');
	const badEvil = spawnCheck(real, pEvil);
	assert.equal(badEvil.err, null, badEvil.err);
	assert.equal(badEvil.out && badEvil.out.hookSpecificOutput && badEvil.out.hookSpecificOutput.permissionDecision, 'deny', 'Unit: ../evil is refused');
	assert.match(badEvil.out.hookSpecificOutput.permissionDecisionReason, /invalid Unit/);
	assert.equal(fs.existsSync(lockOf(pEvil)), false, 'Unit: ../evil writes no lock');
	assert.equal(fs.readFileSync(stagedEvil, 'utf8'), LIST, 'Unit: ../evil leaves its staged list in place');
	// A network share: stageIsolatedUnitLock(input) returns { skipped: 'share' } and the call itself makes no fs, fs.promises,
	// or child_process sync call. The counters start after module load, and a non-share control proves the spies fire.
	const shareDir = repo();
	const shareReal = fs.realpathSync.native(shareDir);
	const shareLocks = path.join(shareReal, '.git', 'kit-unit-locks');
	fs.mkdirSync(shareLocks, { recursive: true });
	const shareStaged = path.join(shareLocks, 'staged-builder-U1.txt');
	fs.writeFileSync(shareStaged, LIST);
	const sharePrompt = 'Role: builder\nUnit: U1\nWorktree: \\\\server\\share\\wt\nBuild the unit.';
	const shareScript = [
		"const fs = require('fs');",
		"const cp = require('child_process');",
		'let fsCalls = 0;',
		'let spawnCalls = 0;',
		'const wrap = (obj, bump) => {',
		'  if (!obj) return;',
		'  for (const key of Object.keys(obj)) {',
		'    let val; try { val = obj[key]; } catch { continue; }',
		"    if (typeof val !== 'function') continue;",
		'    const orig = val;',
		'    const wrapped = function (...args) { bump(); return orig.apply(this, args); };',
		"    if (typeof orig.native === 'function') wrapped.native = function (...args) { bump(); return orig.native.apply(this, args); };",
		'    try { obj[key] = wrapped; } catch { /* a read-only export stays as it is */ }',
		'  }',
		'};',
		'wrap(fs, () => { fsCalls++; });',
		'wrap(fs.promises, () => { fsCalls++; });',
		"for (const k of ['spawnSync', 'execSync', 'execFileSync']) {",
		'  const orig = cp[k];',
		"  if (typeof orig === 'function') cp[k] = function (...args) { spawnCalls++; return orig.apply(this, args); };",
		'}',
		'const m = require(process.env.KIT_STAGE_MODEL);',
		'fsCalls = 0;',
		'spawnCalls = 0;',
		'let out = null; let err = null;',
		"try { out = m.stageIsolatedUnitLock({ tool_name: 'Agent', session_id: 'sess-share', cwd: process.env.KIT_STAGE_DIR, tool_input: { subagent_type: 'builder', isolation: 'worktree', description: 'unit U1', prompt: process.env.KIT_STAGE_PROMPT } }); } catch (e) { err = String((e && e.message) || e); }",
		'const shareCounts = { fsCalls, spawnCalls };',
		'fsCalls = 0; spawnCalls = 0;',
		"const ctrlOut = m.stageIsolatedUnitLock({ tool_name: 'Agent', session_id: 'sess-ctrl', cwd: process.env.KIT_STAGE_DIR, tool_input: { subagent_type: 'builder', isolation: 'worktree', description: 'unit U9', prompt: 'Role: builder\\nUnit: U9\\nWorktree: <absolute path of your own worktree>\\nBuild.' } });",
		'process.stdout.write(JSON.stringify({ out, err, ...shareCounts, ctrlOut, ctrlFsCalls: fsCalls, ctrlSpawnCalls: spawnCalls }));',
	].join('\n');
	const shareRun = spawnSync(process.execPath, ['-e', shareScript], { env: isolatedEnv({ KIT_CLAUDE_HOME: config, CLAUDE_CONFIG_DIR: config, KIT_STAGE_MODEL: AGENT_MODEL, KIT_STAGE_DIR: shareReal, KIT_STAGE_PROMPT: sharePrompt }), encoding: 'utf8' });
	assert.equal(shareRun.status, 0, shareRun.stderr);
	let share = null;
	try { share = JSON.parse(shareRun.stdout || 'null'); } catch { share = null; }
	assert.ok(share && typeof share === 'object', `the share probe printed JSON: ${shareRun.stdout}`);
	assert.equal(share.err, null, share.err);
	assert.deepEqual(share.out, { skipped: 'share' }, 'a network-share Worktree returns before any staging');
	assert.equal(share.fsCalls, 0, `a share skip makes no fs call, saw ${share.fsCalls}`);
	assert.equal(share.spawnCalls, 0, `a share skip makes no child_process sync call, saw ${share.spawnCalls}`);
	assert.ok(share.ctrlFsCalls > 0 || share.ctrlSpawnCalls > 0, `positive control: non-share probe triggers spies (fs=${share.ctrlFsCalls}, spawn=${share.ctrlSpawnCalls})`);
	assert.deepEqual(share.ctrlOut, { skipped: 'nolist' }, 'positive control reaches nolist check');
	assert.equal(fs.readFileSync(shareStaged, 'utf8'), LIST, 'a share skip leaves the staged list in place');
	const shared = spawnCheck(shareReal, sharePrompt);
	assert.equal(shared.err, null, shared.err);
	const log = path.join(shareReal, '.git', 'kit-guard-open.log');
	assert.match(fs.existsSync(log) ? fs.readFileSync(log, 'utf8') : '', /network share/, 'the skip is logged');
});

// why: catches a symlinked or junctioned staged unit list being read and turned into a signed lock, or a refusal that leaves no row in the open log (fail-closed U2-S7)
test('fail-closed: agent-model given symlinked staged unit list refuses staging and outcome is logged', async () => {
	const contracts = await import('../user/kit-tools/contracts.mjs');
	const { createHash, randomBytes } = await import('node:crypto');
	const sha256 = (s) => createHash('sha256').update(s).digest('hex');
	const config = kitTemp.makeTemp('stage-link-config-');
	const dir = repo();
	const real = fs.realpathSync.native(dir);
	const common = path.join(real, '.git');
	const locks = path.join(common, 'kit-unit-locks');
	const key = randomBytes(32);
	const keyDir = path.join(config, 'kit-guard', contracts.recordNameOf(real));
	fs.mkdirSync(keyDir, { recursive: true });
	fs.writeFileSync(path.join(keyDir, 'red-run.key'), key);
	// The list is real, but it sits outside the kit-unit-locks folder and is reached through a link.
	const elsewhere = kitTemp.makeTemp('stage-elsewhere-');
	fs.writeFileSync(path.join(elsewhere, 'staged-builder-U1.txt'), 'src/a.mjs\n');
	let how = 'file symlink';
	fs.mkdirSync(locks, { recursive: true });
	try {
		fs.symlinkSync(path.join(elsewhere, 'staged-builder-U1.txt'), path.join(locks, 'staged-builder-U1.txt'));
	} catch {
		// A file link needs a privilege on Windows; a folder junction does not, and is refused the same way.
		how = 'junction';
		fs.rmSync(locks, { recursive: true, force: true });
		fs.symlinkSync(elsewhere, locks, 'junction');
	}
	const prompt = 'Role: builder\nUnit: U1\nWorktree: <absolute path of your own worktree>\nBuild the unit.';
	const script = "const m = require(process.env.KIT_STAGE_MODEL); let out = null; let err = null; try { out = m.check({ tool_name: 'Agent', session_id: 'sess-1', cwd: process.env.KIT_STAGE_DIR, tool_input: { subagent_type: 'builder', isolation: 'worktree', description: 'unit U1', prompt: process.env.KIT_STAGE_PROMPT } }); } catch (e) { err = String((e && e.message) || e); } process.stdout.write(JSON.stringify({ out, err }));";
	const r = spawnSync(process.execPath, ['-e', script], { env: isolatedEnv({ KIT_CLAUDE_HOME: config, CLAUDE_CONFIG_DIR: config, KIT_STAGE_MODEL: AGENT_MODEL, KIT_STAGE_DIR: real, KIT_STAGE_PROMPT: prompt }), encoding: 'utf8' });
	assert.equal(r.status, 0, r.stderr);
	const parsed = JSON.parse(r.stdout);
	assert.equal(parsed.err, null, 'a refused staging is no crash');
	assert.equal(parsed.out && parsed.out.hookSpecificOutput && parsed.out.hookSpecificOutput.permissionDecision, 'deny', `symlinked staged list must deny in check(): ${r.stdout}`);
	assert.match(parsed.out.hookSpecificOutput.permissionDecisionReason, /symlink|junction/i);
	const log = path.join(common, 'kit-guard-open.log');
	const text = fs.existsSync(log) ? fs.readFileSync(log, 'utf8') : '';
	const CAUSE = 'the staged unit list is a symlink or junction, so staging is refused';
	const rows = [];
	for (const line of text.split('\n')) {
		if (!line.trim()) continue;
		try { rows.push(JSON.parse(line)); } catch { rows.push(null); }
	}
	const hit = rows.find((row) => row && row.hook === 'agent-model' && row.cause === CAUSE);
	assert.ok(hit, `the refusal is logged with cause "${CAUSE}" (${how}): ${text || 'no log'}`);
	assert.equal(fs.existsSync(path.join(elsewhere, `${sha256(prompt)}.json`)), false, 'no lock is written through the link');
	assert.equal(fs.existsSync(path.join(locks, `${sha256(prompt)}.json`)), false, 'no lock is written in the folder');
	assert.equal(fs.existsSync(path.join(elsewhere, 'staged-builder-U1.txt')), true, 'the linked list is left where it was, not unlinked');
});

// why: catches the guard holding a read-only sha256sum of guard.cjs or a safe kit-install.json node read, or letting a compound or writing form through (K515 OD6 U2-S9)
test('K515 guard allows read-only sha256sum .claude/guard.cjs and safe kit-install.json node read', () => {
	const GUARD = path.resolve('project/.claude/guard.cjs');
	const proj = kitTemp.makeTemp('k515-proj-');
	git(proj, ['init', '-q', '-b', 'main']);
	const cfg = kitTemp.makeTemp('k515-cfg-');
	const ask = (command, extra = {}) => {
		const r = spawnSync(process.execPath, [GUARD], { input: JSON.stringify({ hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command }, cwd: proj, ...extra }), encoding: 'utf8', env: { ...process.env, CLAUDE_CONFIG_DIR: cfg, KIT_CLAUDE_HOME: cfg, CLAUDE_PROJECT_DIR: proj } });
		assert.equal(r.status, 0, `guard.cjs crashed: ${r.stderr}`);
		const h = r.stdout ? JSON.parse(r.stdout).hookSpecificOutput : {};
		return { decision: h.permissionDecision || 'allow', reason: String(h.permissionDecisionReason || '') };
	};
	const read = (file) => `node -e "console.log(require('fs').readFileSync('${file}','utf8'))"`;
	const faults = [];
	// Allowed: the exact one-argument sha256sum, and a one-read node -e of the literal kit-install.json.
	for (const command of ['sha256sum .claude/guard.cjs', read('.claude/kit-install.json'), read('kit-install.json')]) {
		const r = ask(command);
		if (r.decision !== 'allow') faults.push(`allow ${command}: ${r.decision} (${r.reason.slice(0, 70)})`);
	}
	// Held, as before: a pipe, a redirect, a chain, an extra word, another file, a flag, a write, a spawn.
	for (const command of [
		'sha256sum .claude/guard.cjs | head',
		'sha256sum .claude/guard.cjs > .claude/guard.cjs',
		'sha256sum .claude/guard.cjs; rm .claude/guard.cjs',
		'sha256sum .claude/guard.cjs && echo x',
		'sha256sum .claude/guard.cjs extra.txt',
		'sha256sum -c .claude/guard.cjs',
		'sha256sum ../.claude/guard.cjs',
		'sha256sum .claude/guard.cjs $(rm x)',
		'node -e "require(\'fs\').writeFileSync(\'.claude/guard.cjs\',\'x\')"',
		'node -e "require(\'fs\').writeFileSync(\'.claude/kit-install.json\',\'{}\')"',
		`${read('.claude/kit-install.json')} > .claude/kit-install.json`,
		read('.claude/guard.cjs'),
		read('../.claude/kit-install.json'),
		`${read('.claude/kit-install.json')} extra`,
		"node -e \"console.log(require('fs').readFileSync('.claude/kit-install.json','utf8'));require('child_process').execSync('x')\"",
		"node -c .claude/kit-install.json",
	]) {
		const r = ask(command);
		if (r.decision !== 'deny') faults.push(`still held ${command}: ${r.decision}`);
	}
	assert.deepEqual(faults, []);
	// Repeat: the same command gets the same answer, and a subagent's write to the file is still held.
	assert.equal(ask('sha256sum .claude/guard.cjs').decision, 'allow');
	assert.equal(ask('sha256sum .claude/guard.cjs > .claude/guard.cjs', { agent_id: 'a1b2c3', agent_type: 'builder' }).decision, 'deny');
});

// why: catches stageIsolatedUnitLock allowing non-staging roles like checker or path-traversing role strings to read or unlink files outside kit-unit-locks
test('agent-model stageIsolatedUnitLock rejects non-staging roles and traversal paths', async () => {
	const contracts = await import('../user/kit-tools/contracts.mjs');
	const { createHash, randomBytes } = await import('node:crypto');
	const sha256 = (s) => createHash('sha256').update(s).digest('hex');
	const config = kitTemp.makeTemp('stage-role-config-');
	const dir = repo();
	const real = fs.realpathSync.native(dir);
	const common = path.join(real, '.git');
	const locks = path.join(common, 'kit-unit-locks');
	fs.mkdirSync(locks, { recursive: true });
	const key = randomBytes(32);
	const keyDir = path.join(config, 'kit-guard', contracts.recordNameOf(real));
	fs.mkdirSync(keyDir, { recursive: true });
	fs.writeFileSync(path.join(keyDir, 'red-run.key'), key);
	const runStage = (toolInput) => {
		const script = 'const m = require(process.env.KIT_STAGE_MODEL); process.stdout.write(JSON.stringify(m.stageIsolatedUnitLock({ tool_name: "Agent", session_id: "sess-r", cwd: process.env.KIT_STAGE_DIR, tool_input: JSON.parse(process.env.KIT_STAGE_IN) })));';
		const r = spawnSync(process.execPath, ['-e', script], { env: isolatedEnv({ KIT_CLAUDE_HOME: config, CLAUDE_CONFIG_DIR: config, KIT_STAGE_MODEL: AGENT_MODEL, KIT_STAGE_DIR: real, KIT_STAGE_IN: JSON.stringify(toolInput) }), encoding: 'utf8' });
		assert.equal(r.status, 0, r.stderr);
		return JSON.parse(r.stdout);
	};
	// Checker is not a staging role: staged-checker-U1.txt must not be consumed or turned into a lock.
	const checkerStaged = path.join(locks, 'staged-checker-U1.txt');
	fs.writeFileSync(checkerStaged, 'src/a.mjs\n');
	const checkerPrompt = 'Role: checker\nUnit: U1\nWorktree: <absolute path of your own worktree>\nCheck.';
	const checkerOut = runStage({ subagent_type: 'checker', isolation: 'worktree', prompt: checkerPrompt });
	assert.deepEqual(checkerOut, { skipped: 'role' }, 'checker must not stage an isolated unit lock');
	assert.equal(fs.existsSync(checkerStaged), true, 'checker staged file stays untouched');
	assert.equal(fs.existsSync(path.join(locks, `${sha256(checkerPrompt)}.json`)), false, 'checker writes no lock');
	// Path-traversal subagent_type and nested x/../../outside traversal must never escape kit-unit-locks or delete external files.
	const outside = path.join(common, 'outside-U1.txt');
	const repoOutside = path.join(real, 'outside-U1.txt');
	fs.writeFileSync(outside, 'keep me\n');
	fs.writeFileSync(repoOutside, 'keep me too\n');
	const travPrompt = 'Unit: U1\nWorktree: <absolute path of your own worktree>\nBuild.';
	for (const badType of ['../outside', 'x/../../outside']) {
		const travOut = runStage({ subagent_type: badType, isolation: 'worktree', prompt: travPrompt });
		assert.deepEqual(travOut, { skipped: 'role' }, `traversal subagent_type ${badType} must be skipped as role: ${JSON.stringify(travOut)}`);
	}
	const travRoleOut = runStage({ subagent_type: '', isolation: 'worktree', prompt: `Role: x/../../outside\n${travPrompt}` });
	assert.deepEqual(travRoleOut, { skipped: 'role' }, `traversal Role: line must be skipped as role: ${JSON.stringify(travRoleOut)}`);
	assert.equal(fs.existsSync(outside), true, 'external file outside kit-unit-locks must not be unlinked');
	assert.equal(fs.existsSync(repoOutside), true, 'nested traversal target outside .git must not be unlinked');
	assert.equal(fs.existsSync(path.join(locks, `${sha256(travPrompt)}.json`)), false, 'traversal writes no lock');
});

// why: catches an invalid Unit: value on an isolated worktree spawn taking a lease or spend slot instead of being refused upfront
test('agent-model refuses invalid Unit: before leaseAndEvent and spendGate', () => {
	const config = kitTemp.makeTemp('stage-unit-config-');
	const dir = repo();
	const real = fs.realpathSync.native(dir);
	const common = path.join(real, '.git');
	const runCheck = (prompt) => {
		const script = "const m = require(process.env.KIT_STAGE_MODEL); process.stdout.write(JSON.stringify(m.check({ tool_name: 'Agent', session_id: 'sess-bad-unit', cwd: process.env.KIT_STAGE_DIR, tool_input: { subagent_type: 'builder', isolation: 'worktree', run_in_background: true, description: 'unit check', prompt: process.env.KIT_STAGE_PROMPT } })));";
		const r = spawnSync(process.execPath, ['-e', script], { env: isolatedEnv({ KIT_CLAUDE_HOME: config, CLAUDE_CONFIG_DIR: config, KIT_STAGE_MODEL: AGENT_MODEL, KIT_STAGE_DIR: real, KIT_STAGE_PROMPT: prompt }), encoding: 'utf8' });
		assert.equal(r.status, 0, r.stderr);
		return JSON.parse(r.stdout);
	};
	const out = runCheck('Role: builder\nUnit: ../evil\nWorktree: <absolute path of your own worktree>\nBuild.');
	assert.ok(out && out.hookSpecificOutput && out.hookSpecificOutput.permissionDecision === 'deny', `invalid Unit: must be refused, got ${JSON.stringify(out)}`);
	assert.match(out.hookSpecificOutput.permissionDecisionReason, /invalid Unit/);
	const eventsFile = path.join(common, 'kit-events.jsonl');
	assert.equal(fs.existsSync(eventsFile), false, 'refused invalid Unit: must not write a lease or spend event');
	// Positive control: a valid Unit: passes and records its concurrent spawn event.
	const okOut = runCheck('Role: builder\nUnit: U1\nWorktree: <absolute path of your own worktree>\nBuild.');
	assert.equal(okOut, null, `valid Unit: control must pass, got ${JSON.stringify(okOut)}`);
	assert.equal(fs.existsSync(eventsFile), true, 'valid Unit: control writes its concurrent spawn event');
});

// why: catches stageIsolatedUnitLock allowing closed-unit staging, replay overwrites, wrong crossSession flags, or cwd-before-toplevel key resolution
test('agent-model enforces closed-unit, replay, crossSession, and toplevel-first key order', async () => {
	const contracts = await import('../user/kit-tools/contracts.mjs');
	const { createHash, randomBytes } = await import('node:crypto');
	const sha256 = (s) => createHash('sha256').update(s).digest('hex');
	const config = kitTemp.makeTemp('stage-sec-config-');
	const dir = repo();
	const real = fs.realpathSync.native(dir);
	const common = path.join(real, '.git');
	const locks = path.join(common, 'kit-unit-locks');
	fs.mkdirSync(locks, { recursive: true });
	const keyTop = randomBytes(32);
	const keySub = randomBytes(32);
	const putKey = (folder, key) => {
		const kd = path.join(config, 'kit-guard', contracts.recordNameOf(folder));
		fs.mkdirSync(kd, { recursive: true });
		fs.writeFileSync(path.join(kd, 'red-run.key'), key);
	};
	putKey(real, keyTop);
	const subDir = path.join(real, 'nested');
	fs.mkdirSync(subDir, { recursive: true });
	putKey(subDir, keySub);
	const openRows = (gitCommon = common) => {
		const f = path.join(gitCommon, 'kit-guard-open.log');
		return fs.existsSync(f) ? fs.readFileSync(f, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)) : [];
	};
	const runStage = (toolName, cwd, toolInput, cfg = config) => {
		const script = 'const m = require(process.env.KIT_STAGE_MODEL); process.stdout.write(JSON.stringify(m.stageIsolatedUnitLock({ tool_name: process.env.KIT_STAGE_TOOL, session_id: "sess-sec", cwd: process.env.KIT_STAGE_DIR, tool_input: JSON.parse(process.env.KIT_STAGE_IN) })));';
		const r = spawnSync(process.execPath, ['-e', script], { env: isolatedEnv({ KIT_CLAUDE_HOME: cfg, CLAUDE_CONFIG_DIR: cfg, KIT_STAGE_MODEL: AGENT_MODEL, KIT_STAGE_TOOL: toolName, KIT_STAGE_DIR: cwd, KIT_STAGE_IN: JSON.stringify(toolInput) }), encoding: 'utf8' });
		assert.equal(r.status, 0, r.stderr);
		return JSON.parse(r.stdout);
	};
	// 1. Closed unit in kit-unit-close.jsonl must refuse staging and log an open-log row.
	const headSha = 'a'.repeat(40);
	const closedRow = contracts.signProofRow({ unit: 'U1', base: headSha, head: headSha, testIntegrity: 0, unitCheck: 0, at: '2026-12-05T12:00:00.000Z', alg: 'hmac-sha256' }, keyTop);
	fs.writeFileSync(path.join(common, 'kit-unit-close.jsonl'), `${JSON.stringify(closedRow)}\n`);
	const stagedU1 = path.join(locks, 'staged-builder-U1.txt');
	fs.writeFileSync(stagedU1, 'src/a.mjs\n');
	const pU1 = 'Role: builder\nUnit: U1\nWorktree: <absolute path of your own worktree>\nBuild U1.';
	const closedOut = runStage('Agent', real, { subagent_type: 'builder', isolation: 'worktree', prompt: pU1 });
	assert.deepEqual(closedOut, { skipped: 'closed' }, 'closed unit must refuse staging');
	assert.equal(fs.existsSync(path.join(locks, `${sha256(pU1)}.json`)), false, 'closed unit writes no lock');
	assert.equal(fs.existsSync(stagedU1), true, 'closed unit leaves staged list intact');
	assert.ok(openRows().some((r) => r.hook === 'agent-model' && /already closed/.test(String(r.cause))), 'closed refusal logged to kit-guard-open.log');
	// 2. Replay: existing <promptSha256>.json must not be overwritten and logs an open-log row.
	const stagedU2 = path.join(locks, 'staged-builder-U2.txt');
	fs.writeFileSync(stagedU2, 'src/first.mjs\n');
	const pU2 = 'Role: builder\nUnit: U2\nWorktree: <absolute path of your own worktree>\nBuild U2.';
	const firstOut = runStage('Agent', real, { subagent_type: 'builder', isolation: 'worktree', prompt: pU2 });
	assert.equal(firstOut.ok, true, JSON.stringify(firstOut));
	const lockU2 = path.join(locks, `${sha256(pU2)}.json`);
	const beforeReplay = fs.readFileSync(lockU2, 'utf8');
	fs.writeFileSync(stagedU2, 'src/replayed.mjs\n');
	const replayOut = runStage('Agent', real, { subagent_type: 'builder', isolation: 'worktree', prompt: pU2 });
	assert.deepEqual(replayOut, { skipped: 'replay' }, 'replayed promptSha256 must be refused');
	assert.equal(fs.readFileSync(lockU2, 'utf8'), beforeReplay, 'existing lock must not be overwritten');
	assert.equal(fs.existsSync(stagedU2), true, 'replayed staged list must not be unlinked');
	assert.ok(openRows().some((r) => r.hook === 'agent-model' && /replay/.test(String(r.cause))), 'replay refusal logged to kit-guard-open.log');
	// 2b. No key: missing red-run.key refuses staging, leaves staged list intact, and logs an open-log row.
	const noKeyCfg = kitTemp.makeTemp('stage-nokey-cfg-');
	const stagedU6 = path.join(locks, 'staged-builder-U6.txt');
	fs.writeFileSync(stagedU6, 'src/nokey.mjs\n');
	const pU6 = 'Role: builder\nUnit: U6\nWorktree: <absolute path of your own worktree>\nBuild U6.';
	const noKeyOut = runStage('Agent', real, { subagent_type: 'builder', isolation: 'worktree', prompt: pU6 }, noKeyCfg);
	assert.deepEqual(noKeyOut, { skipped: 'nokey' }, 'missing red-run.key must refuse staging');
	assert.equal(fs.existsSync(path.join(locks, `${sha256(pU6)}.json`)), false, 'nokey writes no lock');
	assert.equal(fs.existsSync(stagedU6), true, 'nokey leaves staged list intact');
	assert.ok(openRows().some((r) => r.hook === 'agent-model' && /no red-run key/.test(String(r.cause))), 'nokey refusal logged to kit-guard-open.log');
	// 3. crossSession is true on cross-session spawns and false on same-session delegate_task.
	const stagedU3 = path.join(locks, 'staged-builder-U3.txt');
	fs.writeFileSync(stagedU3, 'src/c.mjs\n');
	const pU3 = 'Role: builder\nUnit: U3\nWorktree: <absolute path of your own worktree>\nBuild U3.';
	const crossOut = runStage('mcp_t3-code_t3_thread_launch', real, { subagent_type: 'builder', isolation: 'worktree', prompt: pU3 });
	assert.equal(crossOut.ok, true, JSON.stringify(crossOut));
	const rowU3 = JSON.parse(fs.readFileSync(path.join(locks, `${sha256(pU3)}.json`), 'utf8'));
	assert.equal(rowU3.crossSession, true, 't3_thread_launch must set crossSession: true');
	const stagedU4 = path.join(locks, 'staged-builder-U4.txt');
	fs.writeFileSync(stagedU4, 'src/d.mjs\n');
	const pU4 = 'Role: builder\nUnit: U4\nWorktree: <absolute path of your own worktree>\nBuild U4.';
	const sameOut = runStage('delegate_task', real, { role: 'implementation', isolation: 'worktree', task: pU4 });
	assert.equal(sameOut.ok, true, JSON.stringify(sameOut));
	const rowU4 = JSON.parse(fs.readFileSync(path.join(locks, `${sha256(pU4)}.json`), 'utf8'));
	assert.equal(rowU4.crossSession, false, 'delegate_task must keep crossSession: false');
	// 4. Signing resolves keys in [toplevel, cwd] order (matching flow-check.mjs), preferring toplevel over nested cwd.
	const stagedU5 = path.join(locks, 'staged-builder-U5.txt');
	fs.writeFileSync(stagedU5, 'src/e.mjs\n');
	const pU5 = 'Role: builder\nUnit: U5\nWorktree: <absolute path of your own worktree>\nBuild U5.';
	const subOut = runStage('Agent', subDir, { subagent_type: 'builder', isolation: 'worktree', prompt: pU5 });
	assert.equal(subOut.ok, true, JSON.stringify(subOut));
	const rowU5 = JSON.parse(fs.readFileSync(path.join(locks, `${sha256(pU5)}.json`), 'utf8'));
	assert.equal(contracts.verifyProofRow(rowU5, keyTop), true, 'lock must sign with toplevel key before cwd key');
	assert.equal(contracts.verifyProofRow(rowU5, keySub), false, 'lock must not pick nested cwd key ahead of toplevel key');
});

// why: catches cross-session worktree launches carrying an invalid Unit: in tool_input.message bypassing the upfront refusal and writing spend state
test('agent-model refuses invalid Unit: in cross-session message before spendGate', () => {
	const config = kitTemp.makeTemp('stage-xmsg-config-');
	const dir = repo();
	const real = fs.realpathSync.native(dir);
	const common = path.join(real, '.git');
	const runCheck = (msg) => {
		const script = "const m = require(process.env.KIT_STAGE_MODEL); process.stdout.write(JSON.stringify(m.check({ tool_name: 'mcp_t3-code_t3_thread_launch', session_id: 'sess-xmsg', cwd: process.env.KIT_STAGE_DIR, tool_input: { workspaceStrategy: { type: 'worktree' }, title: 'unit launch', message: process.env.KIT_STAGE_MSG } })));";
		const r = spawnSync(process.execPath, ['-e', script], { env: isolatedEnv({ KIT_CLAUDE_HOME: config, CLAUDE_CONFIG_DIR: config, KIT_STAGE_MODEL: AGENT_MODEL, KIT_STAGE_DIR: real, KIT_STAGE_MSG: msg }), encoding: 'utf8' });
		assert.equal(r.status, 0, r.stderr);
		return JSON.parse(r.stdout);
	};
	const out = runCheck('Role: builder\nUnit: ../evil\nWorktree: <absolute path of your own worktree>\nBuild.');
	assert.ok(out && out.hookSpecificOutput && out.hookSpecificOutput.permissionDecision === 'deny', `invalid Unit: in cross-session message must be refused, got ${JSON.stringify(out)}`);
	assert.match(out.hookSpecificOutput.permissionDecisionReason, /invalid Unit/);
	assert.equal(fs.existsSync(path.join(common, 'kit-spend-state.json')), false, 'refused cross-session spawn must not write spend state');
	assert.equal(fs.existsSync(path.join(common, 'kit-events.jsonl')), false, 'refused cross-session spawn must not write lease event');
	// Positive control: a valid Unit: passes and records spend state.
	const okOut = runCheck('Role: builder\nUnit: U1\nWorktree: <absolute path of your own worktree>\nBuild.');
	assert.equal(okOut, null, `valid Unit: cross-session control must pass, got ${JSON.stringify(okOut)}`);
	assert.equal(fs.existsSync(path.join(common, 'kit-spend-state.json')), true, 'valid cross-session spawn records spend state');
});

// why: catches agent-model check() allowing closed, replay, or nokey staged spawns or consuming a staged list when lockGate or spendGate refuses
test('agent-model check() denies closed, replay, and nokey staging refusals and preserves staged list on gate denial', async () => {
	const contracts = await import('../user/kit-tools/contracts.mjs');
	const { createHash, randomBytes } = await import('node:crypto');
	const sha256 = (s) => createHash('sha256').update(s).digest('hex');
	const config = kitTemp.makeTemp('stage-deny-cfg-');
	const noKeyCfg = kitTemp.makeTemp('stage-deny-nokey-');
	const dir = repo();
	const real = fs.realpathSync.native(dir);
	const common = path.join(real, '.git');
	const locks = path.join(common, 'kit-unit-locks');
	fs.mkdirSync(locks, { recursive: true });
	const key = randomBytes(32);
	const kd = path.join(config, 'kit-guard', contracts.recordNameOf(real));
	fs.mkdirSync(kd, { recursive: true });
	fs.writeFileSync(path.join(kd, 'red-run.key'), key);
	const runCheck = (prompt, cfg = config, sessionId = 'sess-stage-deny') => {
		const script = "const m = require(process.env.KIT_STAGE_MODEL); process.stdout.write(JSON.stringify(m.check({ tool_name: 'Agent', session_id: process.env.KIT_STAGE_SID, cwd: process.env.KIT_STAGE_DIR, tool_input: { subagent_type: 'builder', isolation: 'worktree', description: 'stage check', prompt: process.env.KIT_STAGE_PROMPT } })));";
		const r = spawnSync(process.execPath, ['-e', script], { env: isolatedEnv({ KIT_CLAUDE_HOME: cfg, CLAUDE_CONFIG_DIR: cfg, KIT_STAGE_MODEL: AGENT_MODEL, KIT_STAGE_DIR: real, KIT_STAGE_PROMPT: prompt, KIT_STAGE_SID: sessionId }), encoding: 'utf8' });
		assert.equal(r.status, 0, r.stderr);
		return JSON.parse(r.stdout);
	};
	// 1. closed -> explicit check() deny
	const headSha = 'b'.repeat(40);
	const closedRow = contracts.signProofRow({ unit: 'C1', base: headSha, head: headSha, testIntegrity: 0, unitCheck: 0, at: '2026-12-05T12:00:00.000Z', alg: 'hmac-sha256' }, key);
	fs.writeFileSync(path.join(common, 'kit-unit-close.jsonl'), `${JSON.stringify(closedRow)}\n`);
	const stagedC1 = path.join(locks, 'staged-builder-C1.txt');
	fs.writeFileSync(stagedC1, 'src/c1.mjs\n');
	const pC1 = 'Role: builder\nUnit: C1\nWorktree: <absolute path of your own worktree>\nBuild C1.';
	const closedDeny = runCheck(pC1);
	assert.equal(closedDeny && closedDeny.hookSpecificOutput && closedDeny.hookSpecificOutput.permissionDecision, 'deny', `closed unit must deny in check(): ${JSON.stringify(closedDeny)}`);
	assert.match(closedDeny.hookSpecificOutput.permissionDecisionReason, /closed/i);
	assert.equal(fs.existsSync(stagedC1), true, 'closed denial leaves staged list intact');
	// 2. replay -> explicit check() deny
	const stagedR1 = path.join(locks, 'staged-builder-R1.txt');
	fs.writeFileSync(stagedR1, 'src/r1.mjs\n');
	const pR1 = 'Role: builder\nUnit: R1\nWorktree: <absolute path of your own worktree>\nBuild R1.';
	assert.equal(runCheck(pR1), null, 'first staging of R1 passes');
	fs.writeFileSync(stagedR1, 'src/r1-again.mjs\n');
	const replayDeny = runCheck(pR1);
	assert.equal(replayDeny && replayDeny.hookSpecificOutput && replayDeny.hookSpecificOutput.permissionDecision, 'deny', `replayed prompt must deny in check(): ${JSON.stringify(replayDeny)}`);
	assert.match(replayDeny.hookSpecificOutput.permissionDecisionReason, /replay/i);
	assert.equal(fs.existsSync(stagedR1), true, 'replay denial leaves staged list intact');
	// 3. nokey -> explicit check() deny when a staged file exists
	const stagedK1 = path.join(locks, 'staged-builder-K1.txt');
	fs.writeFileSync(stagedK1, 'src/k1.mjs\n');
	const pK1 = 'Role: builder\nUnit: K1\nWorktree: <absolute path of your own worktree>\nBuild K1.';
	const nokeyDeny = runCheck(pK1, noKeyCfg);
	assert.equal(nokeyDeny && nokeyDeny.hookSpecificOutput && nokeyDeny.hookSpecificOutput.permissionDecision, 'deny', `nokey with staged list must deny in check(): ${JSON.stringify(nokeyDeny)}`);
	assert.match(nokeyDeny.hookSpecificOutput.permissionDecisionReason, /red-run key/i);
	assert.equal(fs.existsSync(stagedK1), true, 'nokey denial leaves staged list intact');
	// 4. When lockGate refuses (active batch plan lock with missing kit-plan-lock.json), staged file is NOT unlinked and no lock JSON is written.
	put(real, { 'docs/plans/p.md': '# Plan\n\n## Units\n\n| Id | Files | Runs |\n|---|---|---|\n| G1 | `src/g1.mjs` | parallel |\n' });
	save(real, 'chore: add plan');
	const planHead = git(real, ['rev-parse', 'HEAD']).trim();
	fs.writeFileSync(path.join(common, 'kit-gate-lock.json'), JSON.stringify({ plan: 'docs/plans/p.md', branch: 'main', startedCommit: planHead, lock: true }));
	const stagedG1 = path.join(locks, 'staged-builder-G1.txt');
	fs.writeFileSync(stagedG1, 'src/g1.mjs\n');
	const pG1 = 'Role: builder\nUnit: G1\nWorktree: <absolute path of your own worktree>\nBuild G1.';
	const gateDeny = runCheck(pG1);
	assert.equal(gateDeny && gateDeny.hookSpecificOutput && gateDeny.hookSpecificOutput.permissionDecision, 'deny', `lockGate must refuse without plan lock: ${JSON.stringify(gateDeny)}`);
	assert.equal(fs.existsSync(stagedG1), true, 'lockGate denial must not unlink staged list');
	assert.equal(fs.existsSync(path.join(locks, `${sha256(pG1)}.json`)), false, 'lockGate denial must not write lock JSON');
	fs.rmSync(path.join(common, 'kit-gate-lock.json'), { force: true });
	// 5. When spendGate refuses (20 spawns already recorded on this HEAD), staged file is NOT unlinked and no lock JSON is written.
	const spendPath = path.join(common, 'kit-spend-state.json');
	fs.writeFileSync(spendPath, JSON.stringify({ run: 'sess-spent', runSpawns: 20, usdRun: 0, heads: { [planHead]: 20 } }));
	const stagedS1 = path.join(locks, 'staged-builder-S1.txt');
	fs.writeFileSync(stagedS1, 'src/s1.mjs\n');
	const pS1 = 'Role: builder\nUnit: S1\nWorktree: <absolute path of your own worktree>\nBuild S1.';
	const spendDeny = runCheck(pS1, config, 'sess-spent');
	assert.equal(spendDeny && spendDeny.hookSpecificOutput && spendDeny.hookSpecificOutput.permissionDecision, 'deny', `spendGate must refuse at cap: ${JSON.stringify(spendDeny)}`);
	assert.equal(fs.existsSync(stagedS1), true, 'spendGate denial must not unlink staged list');
	assert.equal(fs.existsSync(path.join(locks, `${sha256(pS1)}.json`)), false, 'spendGate denial must not write lock JSON');
});

// why: catches agent-model C2 shadow emitters missing schema fields, wrong rowSha256, mode conflation, or polluting logs in NODE_TEST_CONTEXT
test('EVT-0485 C2 agent-model emits fail-open c4-portability-shadow.jsonl and effort-default-medium-shadow.jsonl rows with rowSha256 and mode distinction', async () => {
	const { createHash } = await import('node:crypto');
	const canon = (v) => {
		if (v === null || typeof v === 'boolean' || typeof v === 'string') return JSON.stringify(v);
		if (typeof v === 'number') return Number.isFinite(v) ? JSON.stringify(v) : 'null';
		if (Array.isArray(v)) return `[${v.map(canon).join(',')}]`;
		return `{${Object.keys(v).sort().filter((k) => v[k] !== undefined).map((k) => `${JSON.stringify(k)}:${canon(v[k])}`).join(',')}}`;
	};
	const sha = (obj) => {
		const copy = { ...obj };
		delete copy.rowSha256;
		return createHash('sha256').update(canon(copy)).digest('hex');
	};
	const src = fs.readFileSync(AGENT_MODEL, 'utf8');
	assert.equal(src.includes('c4-portability-shadow.jsonl'), true, 'agent-model.cjs must reference c4-portability-shadow.jsonl');
	assert.equal(src.includes('effort-default-medium-shadow.jsonl'), true, 'agent-model.cjs must reference effort-default-medium-shadow.jsonl');
	const mod = require(AGENT_MODEL);
	assert.equal(typeof mod.emitC4PortabilityShadow, 'function', 'agent-model.cjs exports emitC4PortabilityShadow');
	assert.equal(typeof mod.emitEffortPolicyShadow, 'function', 'agent-model.cjs exports emitEffortPolicyShadow');
	assert.equal(mod.SHADOW_CONFIG && mod.SHADOW_CONFIG.rollbackLatchPath, null, 'rollbackLatchPath must be null');

	const dir = repo();
	const real = fs.realpathSync.native(dir);
	fs.writeFileSync(path.join(real, '.git', 'kit-unit-files.txt'), 'src/a.mjs\n');
	const scratch = kitTemp.makeTemp('c2-shadow-');
	const c4Path = path.join(scratch, 'c4-portability-shadow.jsonl');
	const effPath = path.join(scratch, 'effort-default-medium-shadow.jsonl');
	const runSpawn = (extraEnv = {}) => {
		const script = "const m = require(process.env.KIT_M); process.stdout.write(JSON.stringify(m.check({ tool_name: 'Agent', cwd: process.env.KIT_D, tool_input: { subagent_type: 'builder', model: 'claude-sonnet-5-5', effort: 'medium', prompt: 'Role: builder\\nUnit: U3\\nBuild.' } })));";
		const r = spawnSync(process.execPath, ['-e', script], { env: isolatedEnv({ KIT_M: AGENT_MODEL, KIT_D: real, NODE_TEST_CONTEXT: '1', ...extraEnv }), encoding: 'utf8' });
		assert.equal(r.status, 0, r.stderr);
		return JSON.parse(r.stdout);
	};

	// Default no-op under NODE_TEST_CONTEXT without explicit override: does not pollute HOME/.t3/scratch.
	const fakeHome = kitTemp.makeTemp('c2-noop-home-');
	assert.equal(runSpawn({ HOME: fakeHome, USERPROFILE: fakeHome }), null);
	assert.equal(fs.existsSync(path.join(fakeHome, '.t3', 'scratch', 'c4-portability-shadow.jsonl')), false, 'no-op under NODE_TEST_CONTEXT');
	assert.equal(fs.existsSync(path.join(fakeHome, '.t3', 'scratch', 'effort-default-medium-shadow.jsonl')), false, 'no-op under NODE_TEST_CONTEXT');

	// KIT_SHADOW_LOG_PATH is not a fallback: C4 and effort rows stay on their own env vars.
	const sharedShadow = path.join(scratch, 'shared-shadow.jsonl');
	assert.equal(runSpawn({ KIT_SHADOW_LOG_PATH: sharedShadow, KIT_C4_SHADOW_PATH: '', KIT_EFFORT_SHADOW_PATH: '' }), null);
	assert.equal(fs.existsSync(sharedShadow), false, 'KIT_SHADOW_LOG_PATH does not receive C4 or effort rows');

	// Explicit override writes live-build-soak rows to both C2 shadow logs.
	assert.equal(runSpawn({ KIT_C4_SHADOW_PATH: c4Path, KIT_EFFORT_SHADOW_PATH: effPath }), null);
	for (const [label, file, extraKey] of [['c4', c4Path, 'model'], ['effort', effPath, 'effort']]) {
		const lines = fs.readFileSync(file, 'latin1').split('\n').filter(Boolean);
		assert.equal(lines.length, 1, `${label}: expected 1 shadow row`);
		assert.ok(lines[0].length <= 400, `${label}: row <= 400 bytes`);
		assert.match(lines[0], /^[\x20-\x7e]+$/, `${label}: pure ASCII`);
		const row = JSON.parse(lines[0]);
		assert.equal(typeof row.at, 'string', `${label}: at`);
		assert.equal(row.canary, false, `${label}: canary`);
		assert.equal(typeof row.role, 'string', `${label}: role`);
		assert.equal(typeof row[extraKey], 'string', `${label}: ${extraKey}`);
		assert.equal(row.mode, 'live-build-soak', `${label}: default mode is live-build-soak`);
		assert.equal(row.hookFault, false, `${label}: hookFault`);
		assert.equal(row.rowSha256, sha(row), `${label}: rowSha256 matches canonical payload`);
		assert.equal(Object.hasOwn(row, 'evRef'), false, `${label}: no evRef`);
		if (process.platform !== 'win32') assert.equal(fs.statSync(file).mode & 0o777, 0o600, `${label}: 0o600 mode`);
	}

	// batch-soak mode stays distinct and is never emitted as live-build-soak.
	assert.equal(runSpawn({ KIT_C4_SHADOW_PATH: c4Path, KIT_EFFORT_SHADOW_PATH: effPath, KIT_SHADOW_MODE: 'batch-soak' }), null);
	const c4Second = JSON.parse(fs.readFileSync(c4Path, 'utf8').trim().split('\n')[1]);
	const effSecond = JSON.parse(fs.readFileSync(effPath, 'utf8').trim().split('\n')[1]);
	assert.equal(c4Second.mode, 'batch-soak', 'c4 batch-soak mode preserved');
	assert.equal(effSecond.mode, 'batch-soak', 'effort batch-soak mode preserved');
});

// why: catches C2 shadow emitters following symlinks or hardlinks, throwing instead of failing open, or leaking secrets and non-ASCII past 400 bytes
test('EVT-0485 C2 agent-model shadow emitters refuse symlink, junction, and hardlink nlink!==1 fail-open and redact secrets within 400B ASCII', async () => {
	const { createHash } = await import('node:crypto');
	const canon = (v) => {
		if (v === null || typeof v === 'boolean' || typeof v === 'string') return JSON.stringify(v);
		if (typeof v === 'number') return Number.isFinite(v) ? JSON.stringify(v) : 'null';
		if (Array.isArray(v)) return `[${v.map(canon).join(',')}]`;
		return `{${Object.keys(v).sort().filter((k) => v[k] !== undefined).map((k) => `${JSON.stringify(k)}:${canon(v[k])}`).join(',')}}`;
	};
	const sha = (obj) => { const c = { ...obj }; delete c.rowSha256; return createHash('sha256').update(canon(c)).digest('hex'); };
	const mod = require(AGENT_MODEL);
	assert.equal(typeof mod.emitC4PortabilityShadow, 'function', 'agent-model.cjs exports emitC4PortabilityShadow');
	assert.equal(typeof mod.emitEffortPolicyShadow, 'function', 'agent-model.cjs exports emitEffortPolicyShadow');

	// Junction refusal + fail-open in check().
	const dir = repo();
	const real = fs.realpathSync.native(dir);
	fs.writeFileSync(path.join(real, '.git', 'kit-unit-files.txt'), 'src/a.mjs\n');
	const linkDir = kitTemp.makeTemp('c2-link-');
	const outside = kitTemp.makeTemp('c2-out-');
	const jC4 = path.join(linkDir, 'c4-portability-shadow.jsonl');
	const jEff = path.join(linkDir, 'effort-default-medium-shadow.jsonl');
	fs.symlinkSync(outside, jC4, 'junction');
	fs.symlinkSync(outside, jEff, 'junction');
	assert.equal(mod.emitC4PortabilityShadow({ role: 'builder', model: 'claude-sonnet-5-5' }, { filePath: jC4 }).hookFault, true, 'c4 refuses junction');
	assert.equal(mod.emitEffortPolicyShadow({ role: 'builder', effort: 'medium' }, { filePath: jEff }).hookFault, true, 'effort refuses junction');
	assert.deepEqual(fs.readdirSync(outside), [], 'junction target stays untouched');

	// Ancestor junction refusal (both existing subdir and missing subdir through junction).
	const ancReal = kitTemp.makeTemp('c2-anc-real-');
	fs.mkdirSync(path.join(ancReal, 'scratch'));
	const ancLink = path.join(linkDir, 'anc-link');
	fs.symlinkSync(ancReal, ancLink, 'junction');
	assert.equal(mod.emitC4PortabilityShadow({ role: 'builder', model: 'claude-sonnet-5-5' }, { filePath: path.join(ancLink, 'scratch', 'c4.jsonl') }).hookFault, true, 'c4 refuses ancestor junction');
	assert.equal(mod.emitEffortPolicyShadow({ role: 'builder', effort: 'medium' }, { filePath: path.join(ancLink, 'brand-new', 'eff.jsonl') }).hookFault, true, 'effort refuses missing leaf under ancestor junction');
	assert.deepEqual(fs.readdirSync(path.join(ancReal, 'scratch')), [], 'ancestor junction existing subdir untouched');
	assert.equal(fs.existsSync(path.join(ancReal, 'brand-new')), false, 'ancestor junction missing subdir not created');

	const script = "const m = require(process.env.KIT_M); process.stdout.write(JSON.stringify(m.check({ tool_name: 'Agent', cwd: process.env.KIT_D, tool_input: { subagent_type: 'builder', model: 'claude-sonnet-5-5', effort: 'medium', prompt: 'Role: builder\\nUnit: U3\\nBuild.' } })));";
	const r = spawnSync(process.execPath, ['-e', script], { env: isolatedEnv({ KIT_M: AGENT_MODEL, KIT_D: real, KIT_C4_SHADOW_PATH: jC4, KIT_EFFORT_SHADOW_PATH: jEff }), encoding: 'utf8' });
	assert.equal(r.status, 0, `fail-open check() must not crash on junction: ${r.stderr}`);
	assert.equal(JSON.parse(r.stdout), null, 'primary verdict preserved fail-open');

	// Hardlink (nlink !== 1) refusal.
	const hlDir = kitTemp.makeTemp('c2-hl-');
	const hlBase = path.join(hlDir, 'base.jsonl');
	const hlAlias = path.join(hlDir, 'alias.jsonl');
	fs.writeFileSync(hlBase, '');
	fs.linkSync(hlBase, hlAlias);
	assert.equal(fs.lstatSync(hlBase).nlink, 2);
	const hlRes = mod.emitC4PortabilityShadow({ role: 'builder', model: 'claude-sonnet-5-5' }, { filePath: hlBase });
	assert.equal(hlRes.ok, false, 'hardlink refused');
	assert.equal(hlRes.hookFault, true, 'hardlink sets hookFault');
	assert.equal(fs.readFileSync(hlBase, 'utf8'), '', 'hardlink file untouched');

	// Secret redaction + non-ASCII + >400B cap.
	const redPath = path.join(hlDir, 'redacted.jsonl');
	const secrets = [
		['sk', 'ant', 'A'.repeat(24)].join('-'),
		['ghp', 'B'.repeat(36)].join('_'),
		['AK', 'IA', '1234567890ABCDEF'].join(''),
		['AI', 'za', 'C'.repeat(35)].join(''),
		['xoxb', '1234567890', 'abcdefghijklmno'].join('-'),
		['-----BEGIN ', 'PRIVATE KEY-----'].join(''),
		['postgres://user', 'supersecret99@db.local/app'].join(':'),
		['eyJ', 'a'.repeat(12), '.eyJ', 'b'.repeat(12), '.', 'c'.repeat(12)].join(''),
	];
	for (const sec of secrets) {
		const res = mod.emitC4PortabilityShadow({ role: `builder-${String.fromCharCode(0xe9)}-${'z'.repeat(260)}`, model: `${sec}-${'m'.repeat(260)}` }, { filePath: redPath });
		assert.equal(res.ok, true, `redacted write ok for ${sec.slice(0, 6)}`);
	}
	const rawLines = fs.readFileSync(redPath, 'latin1').split('\n').filter(Boolean);
	assert.equal(rawLines.length, secrets.length);
	for (let i = 0; i < rawLines.length; i++) {
		assert.ok(rawLines[i].length <= 400, `row ${i} <= 400 bytes`);
		assert.match(rawLines[i], /^[\x20-\x7e]+$/, `row ${i} pure ASCII`);
		assert.equal(rawLines[i].includes(secrets[i]), false, `row ${i} must redact secret`);
		const row = JSON.parse(rawLines[i]);
		assert.equal(row.rowSha256, sha(row), `row ${i} rowSha256 valid after redaction and truncation`);
	}
});

// why: guards rule:agent-role-table catches c4-portability-shadow telemetry so Tier-0 denials in log mode stay ok:true and child test runs never pollute live scratch
test('c4-portability-shadow keeps ok:true on TIER2_OFFLOAD_EXEMPT deny and isolates child test runs', () => {
	const dir = repo();
	const cfg = kitTemp.makeTemp('c4-iso-cfg-');
	const hookDir = path.join(cfg, 'kit-hooks');
	fs.mkdirSync(hookDir, { recursive: true });
	fs.copyFileSync(AGENT_MODEL, path.join(hookDir, 'agent-model.cjs'));
	if (fs.existsSync(path.resolve('user/kit-hooks/hook-shadow-core.cjs'))) fs.copyFileSync(path.resolve('user/kit-hooks/hook-shadow-core.cjs'), path.join(hookDir, 'hook-shadow-core.cjs'));
	fs.copyFileSync(HOLD_MODE, path.join(hookDir, 'hold-mode.cjs'));
	fs.copyFileSync(REAL_HOLDS, path.join(hookDir, 'holds.json'));
	fs.mkdirSync(path.join(cfg, 'kit-tools'), { recursive: true });
	fs.copyFileSync(path.resolve('user/kit-tools/model-table.mjs'), path.join(cfg, 'kit-tools', 'model-table.mjs'));
	const shadowFile = path.join(cfg, 'c4-shadow.jsonl');

	// Case 1: explicit override path captures TIER2_OFFLOAD_EXEMPT deny in log mode with ok:true, hookFault:false, wouldDeny:true.
	const r1 = spawnSync(process.execPath, ['-e', `
		const m = require(${JSON.stringify(path.join(hookDir, 'agent-model.cjs'))});
		const out = m.check({ tool_name: 'Agent', cwd: ${JSON.stringify(dir)}, tool_input: { subagent_type: 'general-purpose', model: 'antigravity/gemini-helium', effort: 'high', prompt: 'Role: security\\nAudit.' } });
		process.stdout.write(JSON.stringify(out));
	`], { encoding: 'utf8', env: { ...isolatedEnv({ KIT_CLAUDE_HOME: cfg, CLAUDE_CONFIG_DIR: cfg, KIT_C4_SHADOW_PATH: shadowFile }), NODE_TEST_CONTEXT: '' } });
	assert.equal(r1.status, 0, r1.stderr);
	const ans = JSON.parse(r1.stdout);
	assert.equal(ans && ans.hookSpecificOutput && ans.hookSpecificOutput.permissionDecision, 'deny');
	const rows = fs.readFileSync(shadowFile, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
	assert.equal(rows.length, 1);
	assert.equal(rows[0].ok, true, 'legitimate Tier-0 deny must emit ok:true');
	assert.equal(rows[0].hookFault, false, 'legitimate Tier-0 deny must emit hookFault:false');
	assert.equal(rows[0].wouldDeny, true);

	// Case 2: child process without NODE_TEST_CONTEXT and without override does not write to HOME/.t3/scratch when running from temp config.
	const fakeHome = kitTemp.makeTemp('c4-fake-home-');
	const env2 = { ...process.env, HOME: fakeHome, USERPROFILE: fakeHome, KIT_CLAUDE_HOME: cfg, CLAUDE_CONFIG_DIR: cfg };
	delete env2.NODE_TEST_CONTEXT;
	delete env2.KIT_C4_SHADOW_PATH;
	const r2 = spawnSync(process.execPath, ['-e', `
		const m = require(${JSON.stringify(path.join(hookDir, 'agent-model.cjs'))});
		m.check({ tool_name: 'Agent', cwd: ${JSON.stringify(dir)}, tool_input: { subagent_type: 'general-purpose', model: 'antigravity/gemini-helium', effort: 'high', prompt: 'Role: security\\nAudit.' } });
	`], { encoding: 'utf8', env: env2 });
	assert.equal(r2.status, 0, r2.stderr);
	assert.equal(fs.existsSync(path.join(fakeHome, '.t3', 'scratch', 'c4-portability-shadow.jsonl')), false, 'child test run must not pollute ~/.t3/scratch');
});

// why: pin: catches the two U6 holds shipping as enforce (they must start at log) or going missing from the shipped holds.json (#202 B2)
test('holds.json ships tier-ceiling and lead-search-budget at mode log, owned by agent-model.cjs', () => {
	const holds = JSON.parse(fs.readFileSync(REAL_HOLDS, 'utf8')).holds;
	for (const id of ['tier-ceiling', 'lead-search-budget']) {
		const hold = holds.find((h) => h.id === id);
		assert.ok(hold, `${id} is listed`);
		assert.equal(hold.hook, 'agent-model.cjs');
		assert.equal(hold.mode, 'log', `${id} starts at log`);
	}
});

// why: catches a ceiling check that lets a model past its tier, allows the banned model line, or reads an unknown id as inside the ceiling (#202 B2)
test('agent-model tier ceiling: the 4-tier catalog, the +1 fallback needs both flags, the banned line and unknown models are refused', () => {
	const am = require(AGENT_MODEL);
	assert.equal(typeof am.effectiveTierOf, 'function', 'effectiveTierOf is exported');
	// The banned ids are built from parts so no file names the banned line as a literal.
	const BANNED_OPUS = ['claude-opus-5', '6'].join('-');
	const BANNED_SONNET = ['sonnet-5', '6'].join('-');
	assert.equal(am.effectiveTierOf('claude-haiku-5-5', 'low'), 1);
	assert.equal(am.effectiveTierOf('sonnet-5-5', 'high'), 2, 'an alias reads as its model');
	assert.equal(am.effectiveTierOf('claude-opus-5-5', 'medium'), 3);
	assert.equal(am.effectiveTierOf('claude-fable-5-2', 'xhigh'), 4);
	assert.equal(am.effectiveTierOf('grok-4.7', 'high'), null, 'grok-4.7 is a seat only at xhigh');
	assert.equal(am.effectiveTierOf('grok-4.7', 'xhigh'), 3);
	assert.equal(am.effectiveTierOf('gemini-4-hydrogen', 'low'), null, 'hydrogen is a seat only from medium');
	assert.equal(am.effectiveTierOf('gemini-4-hydrogen', 'medium'), 2);
	assert.equal(am.effectiveTierOf('', 'high'), null);
	assert.equal(am.effectiveTierOf(BANNED_OPUS, 'high'), null, 'the banned line has no tier');

	const v = (o) => am.tierCeilingVerdict(o);
	assert.equal(v({ model: 'claude-sonnet-5-5', effort: 'high', ceiling: 2 }), null);
	assert.equal(v({ model: 'claude-sonnet-5-5', effort: 'high', ceiling: 'T3' }), null, 'inside the ceiling');
	assert.equal(v({ model: 'claude-sonnet-5-5', effort: 'high' }), null, 'no ceiling named, nothing to judge');
	assert.equal(v({ model: 'claude-opus-5-5', effort: 'high', ceiling: 2 }).code, 'TIER_CEILING');
	assert.equal(v({ model: 'claude-opus-5-5', effort: 'high', ceiling: 2, fallback: true }).code, 'TIER_CEILING', 'a fallback alone is not enough');
	assert.equal(v({ model: 'claude-opus-5-5', effort: 'high', ceiling: 2, sameTierTried: true }).code, 'TIER_CEILING', 'a same-tier try alone is not enough');
	assert.equal(v({ model: 'claude-opus-5-5', effort: 'high', ceiling: 2, fallback: true, sameTierTried: true }), null, '+1 with both flags passes');
	assert.equal(v({ model: 'claude-fable-5-2', effort: 'high', ceiling: 2, fallback: true, sameTierTried: true }).code, 'TIER_CEILING', 'only +1, never +2');
	assert.equal(v({ model: BANNED_OPUS, effort: 'high', ceiling: 4 }).code, 'CLAUDE_56_BANNED');
	assert.equal(v({ model: BANNED_SONNET, effort: 'high', ceiling: 4 }).code, 'CLAUDE_56_BANNED');
	assert.equal(v({ model: 'mystery-model', effort: 'high', ceiling: 4 }).code, 'UNKNOWN_MODEL');
	assert.equal(v({ model: 'claude-sonnet-5-5', effort: 'high', ceiling: 9 }).code, 'INVALID_TIER');
	assert.equal(v({ model: 'claude-sonnet-5-5', effort: 'high', ceiling: 0 }).code, 'INVALID_TIER');
	const long = v({ model: 'x'.repeat(500), effort: 'high', ceiling: 2 });
	assert.ok(long.why.length <= 200 && /^[\x20-\x7e]*$/.test(long.why), 'a reason is at most 200 bytes of ASCII');
});

// why: catches a sweep cap that lets a third sweep through, or reads a bad count as zero (#202 B2)
test('agent-model sweep cap is 2 per build and a count that is not a whole number is over the cap', () => {
	const am = require(AGENT_MODEL);
	assert.equal(am.SWEEP_CAP, 2);
	assert.equal(am.sweepCapVerdict(0), null);
	assert.equal(am.sweepCapVerdict(1), null);
	assert.equal(am.sweepCapVerdict(2).code, 'SWEEP_CAP');
	assert.equal(am.sweepCapVerdict(7).code, 'SWEEP_CAP');
	for (const bad of [-1, 1.5, NaN, '1', undefined, null]) assert.equal(am.sweepCapVerdict(bad).code, 'SWEEP_COUNT_INVALID', `${String(bad)} is not under the cap`);
});

// why: catches the Lead search budget failing open on a trailing search word, a PowerShell spelling or a budget of 0 (#202 B2)
test('agent-model lead search budget counts grep/rg/find/Select-String/gci -Recurse and closes the fail-open edges', () => {
	const am = require(AGENT_MODEL);
	assert.equal(am.LEAD_SEARCH_BUDGET, 8);
	assert.equal(am.leadSearchCount('git status'), 0);
	assert.equal(am.leadSearchCount('grep -rn foo src'), 1);
	assert.equal(am.leadSearchCount('rg foo | rg bar'), 2);
	assert.equal(am.leadSearchCount('git grep foo'), 1, 'git grep is one search, not two');
	assert.equal(am.leadSearchCount('echo hi; grep'), 1, 'a search word as the last token still counts');
	assert.equal(am.leadSearchCount('Get-ChildItem -Recurse src | Select-String foo'), 2, 'PowerShell spellings count');
	assert.equal(am.leadSearchCount('sls foo'), 1);
	assert.equal(am.leadSearchCount('gci src -Recurse'), 1);
	assert.equal(am.leadSearchCount(undefined), 0);
	assert.equal(am.leadSearchCount('echo regrep'), 0, 'a word that only contains a search name is not a search');

	assert.equal(am.leadSearchVerdict({ used: 0, command: 'rg foo' }), null);
	assert.equal(am.leadSearchVerdict({ used: 7, command: 'rg foo' }), null, 'the 8th search is the last allowed');
	assert.equal(am.leadSearchVerdict({ used: 8, command: 'rg foo' }).code, 'LEAD_SEARCH_BUDGET');
	assert.equal(am.leadSearchVerdict({ used: 8, command: 'git status' }), null, 'a command that is not a search is never judged');
	assert.equal(am.leadSearchVerdict({ used: 0, command: 'rg foo', budget: 0 }).code, 'LEAD_SEARCH_BUDGET', 'a budget of 0 refuses every search');
	assert.equal(am.leadSearchVerdict({ used: -1, command: 'rg foo' }).code, 'LEAD_SEARCH_BUDGET', 'a bad used count reads as over');
	assert.equal(am.leadSearchVerdict({ used: 0, command: 'rg foo', budget: -3 }), null, 'a bad budget falls back to the default 8');
});

// why: catches EVT-0732 coming back: unknown-role + default-model probe rows blocked shadow graduation as false positives
test('EVT-0732: C4 and effort shadow emitters skip role unknown + default values but still write a real row', () => {
	const am = require(AGENT_MODEL);
	const dir = kitTemp.makeTemp('evt0732-');
	const c4 = path.join(dir, 'c4.jsonl');
	const eff = path.join(dir, 'effort.jsonl');

	const skipped = am.emitC4PortabilityShadow({ role: 'unknown', model: 'default' }, { filePath: c4 });
	assert.equal(skipped.ok, true);
	assert.equal(skipped.skipped, true);
	assert.equal(skipped.reason, 'unknown_default_fp');
	assert.equal(am.emitC4PortabilityShadow({}, { filePath: c4 }).reason, 'unknown_default_fp', 'an empty record is the same probe');
	assert.equal(fs.existsSync(c4), false, 'nothing was written');
	assert.equal(am.emitEffortPolicyShadow({ role: 'unknown', effort: 'medium' }, { filePath: eff }).reason, 'unknown_default_fp');
	assert.equal(fs.existsSync(eff), false);

	assert.equal(am.emitC4PortabilityShadow({ role: 'builder', model: 'default' }, { filePath: c4 }).skipped, undefined, 'a real role is judged');
	assert.equal(am.emitC4PortabilityShadow({ role: 'unknown', model: 'claude-sonnet-5-5' }, { filePath: c4 }).skipped, undefined, 'a real model is judged');
	assert.equal(am.emitEffortPolicyShadow({ role: 'unknown', effort: 'high' }, { filePath: eff }).skipped, undefined, 'a real effort is judged');
	assert.equal(fs.readFileSync(c4, 'utf8').trim().split('\n').length, 2);
	assert.equal(fs.readFileSync(eff, 'utf8').trim().split('\n').length, 1);
});
