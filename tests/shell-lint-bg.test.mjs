// Unit U7 (#237 C19): shell-lint.cjs shadow-mode detection for sleep/poll loops and unmanaged nohup/& jobs.
import { test } from './harness.mjs';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import kitTemp from '../project/.claude/kit-temp.cjs';

kitTemp.sessionRoot();
const req = createRequire(import.meta.url);
const HOOK_SRC = path.resolve('user/kit-hooks');
const SHELL_LINT = path.join(HOOK_SRC, 'shell-lint.cjs');
const HELPER_FILES = ['hold-mode.cjs', 'hook-error.cjs', 'holds.json', 'safe-spawn.cjs', 'prices.cjs', 'shell-lint.cjs'];

const isPureAscii = (s) => typeof s === 'string' && /^[\x09\x0a\x0d\x20-\x7e]*$/.test(s);

function makeRepo() {
	const dir = kitTemp.makeTemp('shell-lint-bg-repo-');
	const r = spawnSync('git', ['init', '-q', '-b', 'main'], { cwd: dir, encoding: 'utf8' });
	assert.equal(r.status, 0, r.stderr);
	return dir;
}

function makeKitEnv(mode = 'enforce') {
	const cfg = kitTemp.makeTemp('shell-lint-bg-cfg-');
	const hooks = path.join(cfg, 'kit-hooks');
	fs.mkdirSync(hooks, { recursive: true });
	for (const f of HELPER_FILES) {
		if (fs.existsSync(path.join(HOOK_SRC, f))) fs.copyFileSync(path.join(HOOK_SRC, f), path.join(hooks, f));
	}
	const holds = JSON.parse(fs.readFileSync(path.join(hooks, 'holds.json'), 'utf8'));
	holds.holds = holds.holds.map((h) => (h.id === 'shell-lint' ? { ...h, mode } : h));
	fs.writeFileSync(path.join(hooks, 'holds.json'), JSON.stringify(holds, null, 2));
	const files = {};
	for (const f of fs.readdirSync(hooks)) {
		files[`kit-hooks/${f}`] = crypto.createHash('sha256').update(fs.readFileSync(path.join(hooks, f))).digest('hex');
	}
	fs.writeFileSync(path.join(cfg, 'kit-install.json'), JSON.stringify({ files }));
	return { cfg, hooks };
}

function runShellLint(tool_name, command, cwd, mode = 'enforce') {
	const { cfg, hooks } = makeKitEnv(mode);
	const mod = path.join(hooks, 'shell-lint.cjs');
	const r = spawnSync(process.execPath, [mod], {
		input: JSON.stringify({ hook_event_name: 'PreToolUse', tool_name, tool_input: { command }, cwd }),
		encoding: 'utf8',
		env: { ...process.env, CLAUDE_CONFIG_DIR: cfg, KIT_CLAUDE_HOME: cfg },
	});
	assert.equal(r.status, 0, r.stderr);
	return r.stdout ? JSON.parse(r.stdout) : null;
}

// why: guards rule:code-standards catches shell-lint.cjs missing sleep/poll loops and unmanaged nohup/& background jobs in shadow mode
test('C19 findBgOrPollIssue flags sleep/poll loops and unmanaged nohup/& background jobs', () => {
	const mod = req(SHELL_LINT);
	assert.equal(typeof mod.findBgOrPollIssue, 'function', 'shell-lint.cjs must export findBgOrPollIssue');
	const flagged = [
		['while true; do curl -sf http://localhost:3000; sleep 5; done', false],
		['for i in 1 2 3; do sleep 1; done', false],
		['until test -f ready; do sleep 2; done', false],
		['while ($true) { Start-Sleep -Seconds 5 }', true],
		['nohup node server.js >out.log 2>&1 &', false],
		['nohup python3 app.py', false],
		['node server.js &', false],
	];
	for (const [cmd, isPS] of flagged) {
		const finding = mod.findBgOrPollIssue(cmd, isPS);
		assert.ok(finding && typeof finding.issue === 'string' && finding.issue.length > 0, `expected finding for: ${cmd}`);
		assert.ok(isPureAscii(finding.issue), `issue must be pure ASCII: ${finding.issue}`);
	}
});

// why: guards rule:code-standards catches false positives on &&, ||, 2>&1, quoted &, URLs, and PowerShell call operator
test('C19 findBgOrPollIssue has zero false positives on normal shell commands and quoted strings', () => {
	const mod = req(SHELL_LINT);
	assert.equal(typeof mod.findBgOrPollIssue, 'function', 'shell-lint.cjs must export findBgOrPollIssue');
	const clean = [
		['git status && git diff --stat', false],
		['npm test || echo failed', false],
		['node scripts/check.mjs 2>&1', false],
		['node scripts/check.mjs &>/dev/null', false],
		['curl "https://example.com/api?a=1&b=2"', false],
		["echo 'while true; do sleep 5; done'", false],
		['git commit -m "fix: nohup server.js & cleanup"', false],
		['sleep 2', false],
		['& $exe --version', true],
		['Get-ChildItem | Select-Object Name', true],
	];
	for (const [cmd, isPS] of clean) {
		const finding = mod.findBgOrPollIssue(cmd, isPS);
		assert.equal(finding, null, `expected null for benign command: ${cmd}, got ${JSON.stringify(finding)}`);
	}
});

// why: guards rule:code-standards catches C19 blocking commands instead of logging in shadow mode even when shell-lint is enforce
test('C19 shell-lint logs sleep/poll and unmanaged bg findings in shadow mode without blocking', () => {
	const cwd = makeRepo();
	const cases = [
		['Bash', 'while true; do sleep 5; done'],
		['Bash', 'nohup node server.js &'],
		['Bash', 'node worker.js &'],
	];
	for (const [tool, cmd] of cases) {
		const out = runShellLint(tool, cmd, cwd, 'enforce');
		assert.equal(out, null, `shadow mode must not block: ${cmd}`);
	}
	const logPath = path.join(cwd, '.git', 'kit-guard-open.log');
	assert.ok(fs.existsSync(logPath), 'shadow mode must write <cwd>/.git/kit-guard-open.log');
	const rows = fs.readFileSync(logPath, 'utf8').trim().split(/\r?\n/).filter(Boolean).map((l) => JSON.parse(l));
	assert.equal(rows.length, cases.length, `expected ${cases.length} shadow log rows, got ${rows.length}`);
	for (const row of rows) {
		assert.equal(row.hook, 'shell-lint');
		assert.equal(row.kind, 'shell-lint');
		assert.equal(row.mode, 'log');
		assert.ok(isPureAscii(row.cause) && Buffer.byteLength(row.cause, 'utf8') <= 128, `cause must be pure ASCII <= 128 B: ${row.cause}`);
	}
});
