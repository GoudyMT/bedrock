// Team review hardening guards (#237 UA: C5, C3, C1, C11-res) and effort-policy enforce flip.
import { test } from './harness.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { spawnSync } from 'node:child_process';
import kitTemp from '../project/.claude/kit-temp.cjs';
import { runAllChecks } from '../scripts/round-zero.mjs';

kitTemp.sessionRoot();
const require = createRequire(import.meta.url);
const EDIT_ON_MAIN = path.resolve('user/kit-hooks/edit-on-main.cjs');
const EDIT_FENCE = path.resolve('user/kit-hooks/edit-fence.cjs');
const AGENT_MODEL = path.resolve('user/kit-hooks/agent-model.cjs');
const KIT_LAUNCH = path.resolve('user/kit-tools/kit-launch.cjs');

const GIT_ID = {
	GIT_AUTHOR_NAME: 'Tester',
	GIT_AUTHOR_EMAIL: 'tester@example.invalid',
	GIT_COMMITTER_NAME: 'Tester',
	GIT_COMMITTER_EMAIL: 'tester@example.invalid',
};

function isolatedEnv(extra = {}) {
	const home = kitTemp.makeTemp('tr-home-');
	const config = path.join(home, '.claude');
	return { ...process.env, HOME: home, USERPROFILE: home, CLAUDE_CONFIG_DIR: config, KIT_CLAUDE_HOME: config, ...GIT_ID, ...extra };
}

function git(cwd, args) {
	const r = spawnSync('git', ['-c', 'commit.gpgsign=false', ...args], { cwd, env: isolatedEnv(), encoding: 'utf8' });
	assert.equal(r.status, 0, `git ${args.join(' ')} failed: ${r.stderr}`);
	return r.stdout.trim();
}

function mkRepoWithWorktree() {
	const mainDir = kitTemp.makeTemp('tr-main-');
	git(mainDir, ['init', '-q', '-b', 'main']);
	fs.mkdirSync(path.join(mainDir, 'src'), { recursive: true });
	fs.writeFileSync(path.join(mainDir, 'src', 'a.mjs'), '// a\n');
	git(mainDir, ['add', '-A']);
	git(mainDir, ['commit', '-q', '-m', 'init']);
	git(mainDir, ['switch', '-q', '-c', 'feat/main-checkout']);
	const wtDir = kitTemp.makeTemp('tr-wt-');
	fs.rmSync(wtDir, { recursive: true, force: true });
	git(mainDir, ['worktree', 'add', '-q', '-b', 'feat/linked-wt', wtDir, 'main']);
	return { mainDir, wtDir, common: git(mainDir, ['rev-parse', '--path-format=absolute', '--git-common-dir']) };
}

// why: guards rule:agent-role-table (C5: subagents must edit in a linked worktree, never the main checkout even on a feature branch)
test('C5 edit-on-main blocks a subagent write in the main checkout on a non-main branch and allows linked worktree and lead', () => {
	const { check } = require(EDIT_ON_MAIN);
	const { mainDir, wtDir } = mkRepoWithWorktree();
	const subMain = check({
		tool_name: 'Edit',
		agent_id: 'sub-1',
		agent_type: 'general-purpose',
		cwd: mainDir,
		tool_input: { file_path: path.join(mainDir, 'src', 'a.mjs') },
	});
	assert.equal(subMain && subMain.hookSpecificOutput && subMain.hookSpecificOutput.permissionDecision, 'deny', 'subagent edit in main checkout on feature branch must be denied');
	const subWt = check({
		tool_name: 'Edit',
		agent_id: 'sub-1',
		agent_type: 'general-purpose',
		cwd: wtDir,
		tool_input: { file_path: path.join(wtDir, 'src', 'a.mjs') },
	});
	assert.equal(subWt, null, 'subagent edit in linked worktree on feature branch must pass');
	const leadMain = check({
		tool_name: 'Edit',
		cwd: mainDir,
		tool_input: { file_path: path.join(mainDir, 'src', 'a.mjs') },
	});
	assert.equal(leadMain, null, 'lead edit on feature branch in main checkout is not blocked by edit-on-main');
});

// why: guards rule:agent-role-table (C5: edit-fence must block non-listed subagents editing the main checkout while passing linked worktrees)
test('C5 edit-fence blocks non-listed subagents in the main checkout and allows linked worktrees', () => {
	const { mainDir, wtDir } = mkRepoWithWorktree();
	const runFence = (payload, cwd) => spawnSync(process.execPath, [EDIT_FENCE], {
		input: JSON.stringify(payload),
		cwd,
		env: isolatedEnv(),
		encoding: 'utf8',
	});
	const blocked = runFence({
		hook_event_name: 'PreToolUse',
		tool_name: 'Edit',
		agent_id: 'resumed-sub-1',
		agent_type: 'general-purpose',
		cwd: mainDir,
		tool_input: { file_path: path.join(mainDir, 'src', 'a.mjs'), old_string: 'a', new_string: 'b' },
	}, mainDir);
	assert.equal(blocked.status, 2, `non-listed subagent in main checkout must exit 2: ${blocked.stderr}`);
	assert.match(blocked.stderr, /main checkout/i);
	const allowed = runFence({
		hook_event_name: 'PreToolUse',
		tool_name: 'Edit',
		agent_id: 'resumed-sub-1',
		agent_type: 'general-purpose',
		cwd: wtDir,
		tool_input: { file_path: path.join(wtDir, 'src', 'a.mjs'), old_string: 'a', new_string: 'b' },
	}, wtDir);
	assert.equal(allowed.status, 0, `non-listed subagent in linked worktree must exit 0: ${allowed.stderr}`);
});

// why: guards rule:kit-standards (C3: kit-launch settingsProblem must reject fail-open or >10s mcp_tool hook entries and allow block + <=10s)
test('C3 kit-launch settingsProblem catches fail-open and slow mcp_tool hooks and allows onFailure block with timeout <= 10', () => {
	const { settingsProblem } = require(KIT_LAUNCH);
	assert.equal(typeof settingsProblem, 'function', 'kit-launch exports settingsProblem');
	const failOpen = JSON.stringify({
		hooks: {
			PreToolUse: [{ hooks: [{ type: 'mcp_tool', tool: 'my_check', timeout: 5 }] }],
		},
	});
	assert.match(settingsProblem(failOpen), /mcp_tool|onFailure/i, 'mcp_tool without onFailure block must be flagged');
	const tooSlow = JSON.stringify({
		hooks: {
			PreToolUse: [{ hooks: [{ type: 'mcp_tool', tool: 'my_check', onFailure: 'block', timeout: 600 }] }],
		},
	});
	assert.match(settingsProblem(tooSlow), /timeout|10/i, 'mcp_tool with timeout > 10 must be flagged');
	const ok = JSON.stringify({
		hooks: {
			PreToolUse: [{ hooks: [{ type: 'mcp_tool', tool: 'my_check', onFailure: 'block', timeout: 10 }] }],
		},
	});
	assert.equal(settingsProblem(ok), '', 'mcp_tool with onFailure block and timeout 10 must pass');
});

// why: guards rule:kit-standards (C3 & C11-res: round-zero must inspect settings.local.json mcp_tool hooks and flag exit-1 Stop scripts)
test('C3 and C11-res round-zero catches settings.local mcp_tool faults and exit-1 Stop scripts while passing exit-2 and block+10s', () => {
	const root = kitTemp.makeTemp('tr-rz-');
	fs.mkdirSync(path.join(root, '.claude'), { recursive: true });
	fs.writeFileSync(path.join(root, '.claude', 'settings.local.json'), JSON.stringify({
		hooks: {
			PreToolUse: [{ hooks: [{ type: 'mcp_tool', tool: 'guard_check', timeout: 600 }] }],
		},
	}, null, 2));
	const c3Findings = runAllChecks(root);
	assert.ok(c3Findings.some((f) => /settings\.local\.json/.test(f) && /mcp_tool/i.test(f) && /onFailure/i.test(f)), `expected settings.local mcp_tool onFailure finding: ${c3Findings.join('; ')}`);
	assert.ok(c3Findings.some((f) => /settings\.local\.json/.test(f) && /timeout/i.test(f)), `expected settings.local mcp_tool timeout finding: ${c3Findings.join('; ')}`);

	const stopRoot = kitTemp.makeTemp('tr-rz-stop-');
	fs.mkdirSync(path.join(stopRoot, '.claude'), { recursive: true });
	fs.writeFileSync(path.join(stopRoot, '.claude', 'stop-bad.cjs'), 'process.exit(1);\n');
	fs.writeFileSync(path.join(stopRoot, '.claude', 'stop-good.cjs'), 'process.exit(2);\n');
	fs.writeFileSync(path.join(stopRoot, '.claude', 'settings.json'), JSON.stringify({
		hooks: {
			PreToolUse: [{ hooks: [{ type: 'mcp_tool', tool: 'guard_check', onFailure: 'block', timeout: 10 }] }],
			Stop: [
				{ hooks: [{ type: 'command', command: 'node .claude/stop-bad.cjs' }] },
				{ hooks: [{ type: 'command', command: 'node .claude/stop-good.cjs' }] },
			],
		},
	}, null, 2));
	const stopFindings = runAllChecks(stopRoot);
	assert.ok(stopFindings.some((f) => /stop-bad\.cjs/.test(f) && /exit 1/i.test(f)), `expected exit-1 Stop lint finding: ${stopFindings.join('; ')}`);
	assert.equal(stopFindings.some((f) => /stop-good\.cjs/.test(f)), false, `exit-2 Stop script must pass: ${stopFindings.join('; ')}`);
});

// why: guards rule:agent-role-table (C1: agent-model flags broad unscoped prompts in shadow mode without blocking)
test('C1 agent-model broadPromptFlag flags unscoped prompts non-blocking and passes File/Symptom/Expected scoped prompts', () => {
	const am = require(AGENT_MODEL);
	assert.equal(typeof am.broadPromptFlag, 'function', 'agent-model exports broadPromptFlag');
	assert.match(String(am.broadPromptFlag('make all tests pass')), /broad/i);
	assert.match(String(am.broadPromptFlag('please resolve #123')), /broad/i);
	assert.equal(am.broadPromptFlag('File: src/a.mjs\nSymptom: throws on empty\nExpected: returns null\nmake all tests pass'), null);
	assert.equal(am.broadPromptFlag('Inspect src/a.mjs line 12 and report findings.'), null);

	const { wtDir, common } = mkRepoWithWorktree();
	fs.writeFileSync(path.join(wtDir, '.git').endsWith('.git') ? path.join(git(wtDir, ['rev-parse', '--path-format=absolute', '--git-dir']), 'kit-unit-files.txt') : path.join(wtDir, 'kit-unit-files.txt'), 'src/a.mjs\n');
	const res = am.check({
		tool_name: 'Agent',
		cwd: wtDir,
		tool_input: { subagent_type: 'general-purpose', prompt: 'make all tests pass' },
	});
	assert.equal(res, null, 'broad-prompt shadow check must be non-blocking');
	const logPath = path.join(common, 'kit-agent-model.log');
	assert.ok(fs.existsSync(logPath), 'broad-prompt shadow row must be logged');
	assert.match(fs.readFileSync(logPath, 'utf8'), /BROAD_PROMPT_SHADOW/);
});
