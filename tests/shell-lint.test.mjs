// Unit U1 (V233-PATCH): W12 shell-lint, C3_W12_ORDERING, C5_HOLDS_GATE_FAIL_CLOSED, and C1_TIER0_PARITY.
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
const GUARD_SRC = path.resolve('project/.claude');
const SHELL_LINT = path.join(HOOK_SRC, 'shell-lint.cjs');
const GUARD_FILES = ['guard.cjs', 'owner-proof.cjs', 'task-gate.cjs', 'guard-outward.cjs', 'guard-delete.cjs', 'guard-read.cjs', 'owner-yes.cjs'];
const HELPER_FILES = ['hold-mode.cjs', 'hook-error.cjs', 'holds.json', 'safe-spawn.cjs', 'prices.cjs', 'shell-lint.cjs'];

const isPureAscii = (s) => typeof s === 'string' && /^[\x09\x0a\x0d\x20-\x7e]*$/.test(s);

function makeRepo() {
	const dir = kitTemp.makeTemp('shell-lint-repo-');
	const r = spawnSync('git', ['init', '-q', '-b', 'main'], { cwd: dir, encoding: 'utf8' });
	assert.equal(r.status, 0, r.stderr);
	return dir;
}

function makeKitEnv({ mode = 'enforce', extraHolds = null } = {}) {
	const dir = kitTemp.makeTemp('shell-lint-guard-');
	for (const f of GUARD_FILES) fs.copyFileSync(path.join(GUARD_SRC, f), path.join(dir, f));
	const cfg = kitTemp.makeTemp('shell-lint-cfg-');
	const hooks = path.join(cfg, 'kit-hooks');
	fs.mkdirSync(hooks, { recursive: true });
	for (const f of HELPER_FILES) {
		if (fs.existsSync(path.join(HOOK_SRC, f))) fs.copyFileSync(path.join(HOOK_SRC, f), path.join(hooks, f));
	}
	const holds = JSON.parse(fs.readFileSync(path.join(hooks, 'holds.json'), 'utf8'));
	if (extraHolds) {
		holds.holds = extraHolds(holds.holds);
	} else {
		holds.holds = holds.holds.map((h) => (h.id === 'shell-lint' ? { ...h, mode } : h));
	}
	fs.writeFileSync(path.join(hooks, 'holds.json'), JSON.stringify(holds, null, 2));
	const files = {};
	for (const f of fs.readdirSync(hooks)) {
		files[`kit-hooks/${f}`] = crypto.createHash('sha256').update(fs.readFileSync(path.join(hooks, f))).digest('hex');
	}
	fs.writeFileSync(path.join(cfg, 'kit-install.json'), JSON.stringify({ files }));
	return { dir, cfg, hooks };
}

function runShellLint(tool_name, command, cwd, { mode = 'enforce' } = {}) {
	const { cfg, hooks } = makeKitEnv({ mode });
	const mod = path.join(hooks, 'shell-lint.cjs');
	const r = spawnSync(process.execPath, [mod], {
		input: JSON.stringify({ hook_event_name: 'PreToolUse', tool_name, tool_input: { command }, cwd }),
		encoding: 'utf8',
		env: { ...process.env, CLAUDE_CONFIG_DIR: cfg, KIT_CLAUDE_HOME: cfg },
	});
	assert.equal(r.status, 0, r.stderr);
	return r.stdout ? JSON.parse(r.stdout) : null;
}

function runGuardWithEnv(envSetup, payload) {
	const r = spawnSync(process.execPath, [path.join(envSetup.dir, 'guard.cjs')], {
		input: JSON.stringify(payload),
		encoding: 'utf8',
		env: { ...process.env, CLAUDE_CONFIG_DIR: envSetup.cfg, KIT_CLAUDE_HOME: envSetup.cfg },
	});
	assert.equal(r.status, 0, r.stderr);
	return r.stdout ? JSON.parse(r.stdout) : null;
}

function writeOwnerYesTranscript(cfg, cmd, toolName = 'Bash') {
	const projDir = path.join(cfg, 'projects', 'test-proj');
	fs.mkdirSync(projDir, { recursive: true });
	const tp = path.join(projDir, 'session.jsonl');
	const now = new Date().toISOString();
	const question = `Allow \`${cmd}\`?`;
	const lines = [
		JSON.stringify({ type: 'assistant', timestamp: now, message: { content: [{ type: 'tool_use', id: 'tu1', name: toolName, input: { command: cmd } }] } }),
		JSON.stringify({ type: 'assistant', timestamp: now, message: { content: [{ type: 'tool_use', id: 'ask1', name: 'AskUserQuestion', input: { questions: [{ question, options: [{ label: 'Yes' }, { label: 'No' }] }] } }] } }),
		JSON.stringify({ type: 'user', timestamp: now, permissionDecision: { decision: 'accept', source: 'user' }, toolUseResult: { answers: { [question]: 'Yes' } }, message: { content: [{ type: 'tool_result', tool_use_id: 'ask1', content: 'Yes' }] } }),
	];
	fs.writeFileSync(tp, lines.join('\n') + '\n');
	return tp;
}

function readHoldModeWith(rawHolds, id) {
	const dir = kitTemp.makeTemp('hold-mode-');
	fs.copyFileSync(path.join(HOOK_SRC, 'hold-mode.cjs'), path.join(dir, 'hold-mode.cjs'));
	if (rawHolds !== null) fs.writeFileSync(path.join(dir, 'holds.json'), rawHolds);
	const r = spawnSync(process.execPath, ['-e', `process.stdout.write(require(${JSON.stringify(path.join(dir, 'hold-mode.cjs'))}).mode(${JSON.stringify(id)}));`], { encoding: 'utf8' });
	assert.equal(r.status, 0, r.stderr);
	return r.stdout;
}

// why: catches W12 shell-lint failing to block malformed syntax or missing relative node scripts in enforce mode
test('W12 shell-lint blocks malformed syntax and missing node ./x paths with <=128 B pure ASCII hints and no updatedInput', () => {
	assert.ok(fs.existsSync(SHELL_LINT), 'user/kit-hooks/shell-lint.cjs must exist');
	const cwd = makeRepo();
	fs.mkdirSync(path.join(cwd, 'sub'), { recursive: true });
	const bad = [
		['Bash', "echo 'unclosed"],
		['Bash', 'echo "unclosed'],
		['Bash', 'echo (unclosed'],
		['Bash', 'echo {unclosed'],
		['Bash', 'node ./missing-script.mjs'],
		['Bash', 'cd sub; node ./missing.mjs'],
		['PowerShell', 'node .\\missing-ps.mjs'],
	];
	for (const [tool, cmd] of bad) {
		const out = runShellLint(tool, cmd, cwd, { mode: 'enforce' });
		assert.ok(out && out.hookSpecificOutput, `expected deny for ${tool}: ${cmd}`);
		const h = out.hookSpecificOutput;
		assert.equal(h.permissionDecision, 'deny', `expected deny for ${tool}: ${cmd}`);
		assert.equal(h.updatedInput, undefined, 'shell-lint must emit 0 updatedInput');
		const reason = h.permissionDecisionReason || '';
		assert.ok(isPureAscii(reason), `reason must be pure ASCII: ${JSON.stringify(reason)}`);
		assert.ok(Buffer.byteLength(reason, 'utf8') <= 128, `reason exceeds 128 B (${Buffer.byteLength(reason, 'utf8')}): ${reason}`);
		assert.match(reason, /\nSafe alt: /, `reason must append Safe alt hint: ${reason}`);
	}
	// Existing relative script passes.
	fs.writeFileSync(path.join(cwd, 'ok.mjs'), 'console.log(1);\n');
	assert.equal(runShellLint('Bash', 'node ./ok.mjs', cwd, { mode: 'enforce' }), null);
	// Log mode allows and logs a JSONL row with hook, cause, kind, mode, pure ASCII <= 128 B.
	const logOut = runShellLint('Bash', 'node ./missing-script.mjs', cwd, { mode: 'log' });
	assert.equal(logOut, null, 'log mode must not deny');
	const logPath = path.join(cwd, '.git', 'kit-guard-open.log');
	assert.ok(fs.existsSync(logPath), 'log mode must write <cwd>/.git/kit-guard-open.log');
	const logLines = fs.readFileSync(logPath, 'utf8').trim().split(/\r?\n/).filter(Boolean);
	assert.equal(logLines.length, 1, `expected 1 log row, got ${logLines.length}`);
	const row = JSON.parse(logLines[0]);
	assert.equal(row.hook, 'shell-lint');
	assert.equal(row.kind, 'shell-lint');
	assert.equal(row.mode, 'log');
	assert.equal(typeof row.cause, 'string');
	assert.ok(row.cause.length > 0);
	assert.ok(isPureAscii(row.cause) && Buffer.byteLength(row.cause, 'utf8') <= 128, `cause must be pure ASCII <= 128 B: ${row.cause}`);
	assert.ok(isPureAscii(row.reason) && Buffer.byteLength(row.reason, 'utf8') <= 128, `reason must be pure ASCII <= 128 B: ${row.reason}`);
});

// why: catches W12 false positives on benign F2 control forms, heredocs, PS here-strings, ANSI-C quotes, param length, quoted segments, and subshells
test('W12 shell-lint allows benign F2 controls and parser edge cases (fpDelta === 0)', () => {
	const cwd = makeRepo();
	fs.mkdirSync(path.join(cwd, 'sub'), { recursive: true });
	fs.writeFileSync(path.join(cwd, 'sub', 'x.mjs'), 'export const ok = true;\n');
	fs.mkdirSync(path.join(cwd, 'scripts'), { recursive: true });
	fs.writeFileSync(path.join(cwd, 'scripts', 'recall.mjs'), 'export const ok = true;\n');
	const controls = [
		['Bash', "cat <<'EOF'\ndon't\nEOF"],
		['Bash', "cat <<'EOF'\nnode ./not-a-file.mjs\nEOF"],
		['Bash', "# don't\necho ok"],
		['Bash', "echo it\\'s ok"],
		['Bash', "echo ${#arr[@]}"],
		['Bash', "echo $'it\\'s'"],
		['Bash', 'git commit -m "a; node ./nope.mjs"'],
		['Bash', 'bash -c "cd scripts; node ./recall.mjs"'],
		['Bash', '(cd scripts && node ./recall.mjs)'],
		['PowerShell', '# {\nWrite-Output ok'],
		['PowerShell', "git commit -m @'\nfix: it's done\n'@"],
		['Bash', 'cd sub; node ./x.mjs'],
	];
	for (const [tool, cmd] of controls) {
		const out = runShellLint(tool, cmd, cwd, { mode: 'enforce' });
		assert.equal(out, null, `expected allow for F2 control ${tool}: ${cmd}, got ${JSON.stringify(out)}`);
	}
});

// why: catches C3_W12_ORDERING masking tier-0 denials, burning owner's yes on shell-lint rerun, or lifting owner yes for subagents
test('C3_W12_ORDERING: shell-lint is last in USER, merges after tier-0 with |, skips for owner-approved lead, and denies subagent', () => {
	const guard = req(path.join(GUARD_SRC, 'guard.cjs'));
	const bashRoutes = guard.routes('Bash');
	assert.equal(bashRoutes[bashRoutes.length - 1], 'shell-lint.cjs', `shell-lint must be at END of USER array, got ${JSON.stringify(bashRoutes)}`);

	const cwd = makeRepo();
	const env = makeKitEnv({ mode: 'enforce' });
	// Unapproved command that triggers BOTH tier-0 (guard-outward) AND shell-lint (missing node ./x).
	const dualCmd = 'git push origin main; node ./missing.mjs';
	const dualOut = runGuardWithEnv(env, { hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command: dualCmd }, cwd });
	const reason = dualOut && dualOut.hookSpecificOutput && dualOut.hookSpecificOutput.permissionDecisionReason;
	assert.equal(dualOut?.hookSpecificOutput?.permissionDecision, 'deny');
	assert.match(reason, /^Owner's yes needed: /, 'tier-0 denial must come first (w12MaskedTier0 === 0)');
	assert.match(reason, / \| Blocked \(shell-lint\): /, 'unapproved dual denial must merge with " | "');

	// Approved command: owner's yes covers the command -> shell-lint is skipped and lead is allowed.
	const approvedCmd = 'git push origin main; node ./missing.mjs';
	const tp = writeOwnerYesTranscript(env.cfg, approvedCmd, 'Bash');
	const approvedOut = runGuardWithEnv(env, {
		hook_event_name: 'PreToolUse',
		tool_name: 'Bash',
		tool_input: { command: approvedCmd },
		cwd,
		transcript_path: tp,
	});
	assert.equal(approvedOut?.hookSpecificOutput?.permissionDecision, 'allow', `owner-approved lead must be allowed, got ${JSON.stringify(approvedOut)}`);
	const approvedReason = approvedOut?.hookSpecificOutput?.permissionDecisionReason || '';
	assert.doesNotMatch(approvedReason, /Blocked \(shell-lint\):/, 'shell-lint must be skipped when owner yes covers command');

	// Subagent caller with the same transcript must still be denied.
	const subOut = runGuardWithEnv(env, {
		hook_event_name: 'PreToolUse',
		tool_name: 'Bash',
		tool_input: { command: approvedCmd },
		agent_id: 'sub-1',
		cwd,
		transcript_path: tp,
	});
	assert.equal(subOut?.hookSpecificOutput?.permissionDecision, 'deny', `subagent must remain denied, got ${JSON.stringify(subOut)}`);
});

// why: guards rule:security-standards catches holds.json flipping held log hooks, hold-mode failing open on damaged holds.json, or validateShadowRow accepting invalid rows
test('C5_HOLDS_GATE_FAIL_CLOSED: holds.json keeps agent-model/effort-policy at log, hold-mode fails closed, and validateShadowRow rejects bad rows', () => {
	const holds = JSON.parse(fs.readFileSync(path.join(HOOK_SRC, 'holds.json'), 'utf8')).holds;
	const byId = new Map(holds.map((h) => [h.id, h]));
	assert.equal(byId.get('agent-model')?.mode, 'log', 'agent-model must stay log (#113 C4)');
	assert.equal(byId.get('effort-policy')?.mode, 'enforce', 'effort-policy graduated to enforce (SHADOW-EFFORT v2.7.2)');
	assert.deepEqual(byId.get('shell-lint'), { id: 'shell-lint', hook: 'shell-lint.cjs', mode: 'log', tier: 'process' });

	// Real user/kit-hooks/hold-mode.cjs fail-closed behavior.
	assert.equal(readHoldModeWith('{not-json', 'shell-lint'), 'enforce', 'malformed holds.json must fail closed to enforce');
	assert.equal(readHoldModeWith(JSON.stringify({ holds: [] }), 'shell-lint'), 'enforce', 'missing entry must fail closed to enforce');
	assert.equal(readHoldModeWith(JSON.stringify({ holds: [{ id: 'shell-lint', hook: 'shell-lint.cjs', mode: 'warn', tier: 'process' }] }), 'shell-lint'), 'enforce', 'unknown mode must fail closed to enforce');
	assert.equal(readHoldModeWith(null, 'shell-lint'), 'enforce', 'missing holds.json must fail closed to enforce');

	// Shadow row contract check ({at, canary, hook, openDelta, fpDelta, hookFault, rowSha256}, <=400 B pure ASCII).
	const mod = req(SHELL_LINT);
	assert.equal(typeof mod.validateShadowRow, 'function', 'shell-lint.cjs must export validateShadowRow');
	const makeValid = (overrides = {}) => {
		const row = { at: '2026-12-19T00:00:00.000Z', canary: 'c1', hook: 'shell-lint', openDelta: 0, fpDelta: 0, hookFault: 0, rollbackLatchPath: null, ...overrides };
		row.rowSha256 = crypto.createHash('sha256').update(JSON.stringify(row)).digest('hex');
		return row;
	};
	const validRow = makeValid();
	assert.equal(mod.validateShadowRow(validRow), true);

	// Negative cases must all return false.
	assert.equal(mod.validateShadowRow({ ...validRow, rowSha256: '0'.repeat(64) }), false, 'bad rowSha256 must fail');
	const missingKey = { ...validRow };
	delete missingKey.canary;
	assert.equal(mod.validateShadowRow(missingKey), false, 'missing required key must fail');
	assert.equal(mod.validateShadowRow(makeValid({ canary: 'caf\u00e9' })), false, 'non-ASCII must fail');
	assert.equal(mod.validateShadowRow(makeValid({ canary: 'x'.repeat(350) })), false, '>400 B must fail');
	assert.equal(mod.validateShadowRow(makeValid({ rollbackLatchPath: '/tmp/latch' })), false, 'non-null rollbackLatchPath must fail');
});

// why: catches C1_TIER0_PARITY regressions when appending W6 Safe alt hints, subagent guidance, and 128 B non-ASCII clamping
test('C1_TIER0_PARITY: shipped built hooks preserve denial prefixes, Safe alt hints, subagent guidance, and 128 B non-ASCII clamping', () => {
	const cwd = makeRepo();
	assert.ok(fs.existsSync(SHELL_LINT), 'user/kit-hooks/shell-lint.cjs must exist');
	const ownerProof = req(path.join(GUARD_SRC, 'owner-proof.cjs'));
	const guardDelete = req(path.join(GUARD_SRC, 'guard-delete.cjs'));
	const guardOutward = req(path.join(GUARD_SRC, 'guard-outward.cjs'));
	const shellLint = req(SHELL_LINT);

	const op = ownerProof.check({ hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command: 'echo x > .claude/guard.cjs' }, cwd });
	assert.equal(op?.hookSpecificOutput?.permissionDecision, 'deny');
	assert.equal(op.hookSpecificOutput.updatedInput, undefined);
	assert.match(op.hookSpecificOutput.permissionDecisionReason, /^Never by a tool: /);
	assert.match(op.hookSpecificOutput.permissionDecisionReason, /\nSafe alt: /);

	const gd = guardDelete.check({ hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command: 'rm -rf ../outside' }, cwd });
	assert.equal(gd?.hookSpecificOutput?.permissionDecision, 'deny');
	assert.equal(gd.hookSpecificOutput.updatedInput, undefined);
	assert.match(gd.hookSpecificOutput.permissionDecisionReason, /^Owner's yes needed: /);
	assert.match(gd.hookSpecificOutput.permissionDecisionReason, /\nSafe alt: /);

	const go = guardOutward.check({ hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command: 'git push origin main' }, cwd });
	assert.equal(go?.hookSpecificOutput?.permissionDecision, 'deny');
	assert.equal(go.hookSpecificOutput.updatedInput, undefined);
	assert.match(go.hookSpecificOutput.permissionDecisionReason, /^Owner's yes needed: /);
	assert.match(go.hookSpecificOutput.permissionDecisionReason, /\nSafe alt: /);

	const goBypass = guardOutward.check({ hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command: 'git commit --no-verify -m x' }, cwd });
	assert.equal(goBypass?.hookSpecificOutput?.permissionDecision, 'deny');
	assert.equal(goBypass.hookSpecificOutput.updatedInput, undefined);
	assert.match(goBypass.hookSpecificOutput.permissionDecisionReason, /^Never by a tool: /);
	assert.match(goBypass.hookSpecificOutput.permissionDecisionReason, /\nSafe alt: /);

	// Subagent callers must be told to report to the lead instead of AskUserQuestion.
	const goSub = guardOutward.check({ hook_event_name: 'PreToolUse', tool_name: 'Bash', agent_id: 'sub-1', tool_input: { command: 'git push origin main' }, cwd });
	assert.equal(goSub?.hookSpecificOutput?.permissionDecision, 'deny');
	// pin: 3 (frozen subagent safe-alt hint text)
	assert.match(goSub.hookSpecificOutput.permissionDecisionReason, /\nSafe alt: name it in your report to the lead\.$/);
	assert.doesNotMatch(goSub.hookSpecificOutput.permissionDecisionReason, /AskUserQuestion/);

	const opSub = ownerProof.check({ hook_event_name: 'PreToolUse', tool_name: 'Write', agent_id: 'sub-1', tool_input: { file_path: path.join(cwd, '.claude', 'settings.json'), content: '{}' }, cwd });
	assert.equal(opSub?.hookSpecificOutput?.permissionDecision, 'deny');
	// pin: 3 (frozen subagent safe-alt hint text)
	assert.match(opSub.hookSpecificOutput.permissionDecisionReason, /\nSafe alt: name it in your report to the lead\.$/);
	assert.doesNotMatch(opSub.hookSpecificOutput.permissionDecisionReason, /AskUserQuestion/);

	// edit-fence.cjs shipped hook: MAX_DENY 128 B pure ASCII with Safe alt: report to lead and stop.
	const ef = spawnSync(process.execPath, [path.join(HOOK_SRC, 'edit-fence.cjs')], {
		input: JSON.stringify({ hook_event_name: 'PreToolUse', tool_name: 'Edit', agent_type: 'builder', tool_input: { file_path: path.join(cwd, 'a.js'), old_string: 'a', new_string: 'b' }, cwd }),
		encoding: 'utf8',
	});
	assert.equal(ef.status, 2, ef.stderr);
	assert.match(ef.stderr, /^Blocked: /);
	assert.match(ef.stderr, /\nSafe alt: report to lead and stop\.\n?$/);
	assert.ok(isPureAscii(ef.stderr), `edit-fence stderr must be pure ASCII: ${JSON.stringify(ef.stderr)}`);
	assert.ok(Buffer.byteLength(ef.stderr, 'utf8') <= 128, `edit-fence stderr exceeds 128 B (${Buffer.byteLength(ef.stderr, 'utf8')}): ${ef.stderr}`);

	// >128 B non-ASCII clamping for shell-lint and edit-fence.
	const longNonAscii = 'caf\u00e9-\u2603-'.repeat(30);
	const clampedSl = shellLint.denyMessage(`missing ${longNonAscii}`, 'check path');
	assert.ok(isPureAscii(clampedSl), `clamped shell-lint message must be pure ASCII: ${JSON.stringify(clampedSl)}`);
	assert.ok(Buffer.byteLength(clampedSl, 'utf8') <= 128, `clamped shell-lint exceeds 128 B (${Buffer.byteLength(clampedSl, 'utf8')})`);

	const efRepo = makeRepo();
	const efList = spawnSync('git', ['rev-parse', '--path-format=absolute', '--git-path', 'kit-unit-files.txt'], { cwd: efRepo, encoding: 'utf8' });
	assert.equal(efList.status, 0, efList.stderr);
	fs.writeFileSync(efList.stdout.trim(), 'allowed.js\n');
	const efLong = spawnSync(process.execPath, [path.join(HOOK_SRC, 'edit-fence.cjs')], {
		input: JSON.stringify({ hook_event_name: 'PreToolUse', tool_name: 'Edit', agent_type: 'builder', tool_input: { file_path: path.join(efRepo, `${longNonAscii}.js`), old_string: 'a', new_string: 'b' }, cwd: efRepo }),
		encoding: 'utf8',
	});
	assert.equal(efLong.status, 2, efLong.stderr);
	assert.ok(isPureAscii(efLong.stderr), `clamped edit-fence stderr must be pure ASCII: ${JSON.stringify(efLong.stderr)}`);
	assert.ok(Buffer.byteLength(efLong.stderr, 'utf8') <= 128, `clamped edit-fence stderr exceeds 128 B (${Buffer.byteLength(efLong.stderr, 'utf8')})`);

	// Parity checks above must write 0 rows to kit-guard-open.log.
	const logPath = path.join(cwd, '.git', 'kit-guard-open.log');
	const logRows = fs.existsSync(logPath) ? fs.readFileSync(logPath, 'utf8').trim().split(/\r?\n/).filter(Boolean) : [];
	assert.equal(logRows.length, 0, `kit-guard-open.log must have 0 rows, got ${logRows.length}`);
});
