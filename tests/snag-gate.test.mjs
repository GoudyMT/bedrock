// Mechanical snag gate tests: atomic kit-hook-snag.json latch, fail-closed hookFault exit 2,
// deterministic ASCII Owner Escalation Card, guard-outward Layer 2a blocks, D1 commit-message
// subcommand regex, owner-yes nonce waiver, and kit.config.json shadow rollback.
import { test } from './harness.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import kitTemp from '../project/.claude/kit-temp.cjs';

const require = createRequire(import.meta.url);
kitTemp.sessionRoot();

const SNAG_GATE = path.resolve('project/.claude/snag-gate.cjs');
const loadSnagGate = () => {
	assert.ok(fs.existsSync(SNAG_GATE), 'project/.claude/snag-gate.cjs must exist');
	return require(SNAG_GATE);
};
const GUARD = path.resolve('project/.claude/guard-outward.cjs');
const GIT = (process.env.PATH || '').split(path.delimiter)
	.filter((d) => path.isAbsolute(d))
	.map((d) => path.join(d, process.platform === 'win32' ? 'git.exe' : 'git'))
	.find((f) => fs.existsSync(f));
const SESSION = '11111111-2222-3333-4444-555555555555';
const HEAD_A = 'a'.repeat(40);
const HEAD_B = 'b'.repeat(40);
const TREE_A = '1'.repeat(40);
const TREE_B = '2'.repeat(40);

function cleanEnv(extra = {}) {
	const env = { ...process.env };
	for (const k of ['CLAUDECODE', 'AI_AGENT', 'ANTIGRAVITY_AGENT', 'KIT_PUSH_APPROVED', 'KIT_OWNER_PUSH', 'CLAUDE_CONFIG_DIR', 'KIT_CLAUDE_HOME', 'CLAUDE_PROJECT_DIR', 'CLAUDE_CODE_SESSION_ID', 'CLAUDE_CODE_REMOTE', 'GIT_DIR', 'GIT_INDEX_FILE', 'GIT_WORK_TREE']) {
		delete env[k];
	}
	return { ...env, ...extra };
}

function makeRepo() {
	assert.ok(GIT, 'git must be found on PATH');
	const repo = kitTemp.makeTemp('snag-repo-');
	const home = kitTemp.makeTemp('snag-home-');
	const g = (dir, ...args) => spawnSync(GIT, ['-C', dir, '-c', 'user.name=T', '-c', 'user.email=t@example.com', ...args], { encoding: 'utf8', windowsHide: true });
	assert.equal(spawnSync(GIT, ['init', '-q', '-b', 'main', repo], { encoding: 'utf8', windowsHide: true }).status, 0);
	fs.writeFileSync(path.join(repo, 'a.txt'), 'init\n');
	assert.equal(g(repo, 'add', 'a.txt').status, 0);
	assert.equal(g(repo, 'commit', '-q', '-m', 'chore: init').status, 0);
	assert.equal(g(repo, 'checkout', '-q', '-b', 'feat/demo').status, 0);
	fs.writeFileSync(path.join(repo, 'a.txt'), 'change\n');
	assert.equal(g(repo, 'add', 'a.txt').status, 0);
	assert.equal(g(repo, 'commit', '-q', '-m', 'feat: change').status, 0);
	const common = path.resolve(repo, g(repo, 'rev-parse', '--git-common-dir').stdout.trim());
	const headSha = g(repo, 'rev-parse', 'HEAD').stdout.trim();
	const treeSha = g(repo, 'rev-parse', 'HEAD^{tree}').stdout.trim();
	return { repo, home, common, headSha, treeSha, g };
}

function runGuard({ repo, home }, command, { sessionId = SESSION, agentId = '', cwd = repo } = {}) {
	const input = {
		hook_event_name: 'PreToolUse',
		tool_name: 'Bash',
		tool_input: { command },
		cwd,
		session_id: sessionId,
		tool_use_id: 'toolu_snag_1',
		...(agentId ? { agent_id: agentId } : {}),
	};
	const r = spawnSync(process.execPath, [GUARD], {
		input: JSON.stringify(input),
		encoding: 'utf8',
		cwd,
		env: cleanEnv({ CLAUDE_CONFIG_DIR: home, CLAUDE_PROJECT_DIR: repo, CLAUDE_CODE_SESSION_ID: sessionId }),
		timeout: 20000,
		windowsHide: true,
	});
	assert.equal(r.status, 0, `guard-outward failed: ${r.stderr}`);
	const out = r.stdout.trim() ? JSON.parse(r.stdout) : null;
	return {
		decision: out && out.hookSpecificOutput ? out.hookSpecificOutput.permissionDecision : 'pass',
		reason: out && out.hookSpecificOutput ? (out.hookSpecificOutput.permissionDecisionReason || '') : '',
	};
}

function writeOwnerYesTranscript({ repo, home }, act, { answer = 'Yes', sessionId = SESSION } = {}) {
	const key = fs.realpathSync.native(repo).replace(/[^A-Za-z0-9]/g, '-');
	const dir = path.join(home, 'projects', key);
	fs.mkdirSync(dir, { recursive: true });
	const now = new Date(Date.now() - 1000).toISOString();
	const q = `Approve \`${act}\`?`;
	const rows = [
		{
			type: 'assistant',
			timestamp: now,
			message: {
				content: [{
					type: 'tool_use',
					id: 'ask_snag_1',
					name: 'AskUserQuestion',
					input: { questions: [{ question: q, options: [{ label: 'Yes' }, { label: 'No' }] }] },
				}],
			},
		},
		{
			type: 'user',
			timestamp: now,
			permissionDecision: { decision: 'accept', source: 'user' },
			toolUseResult: { answers: { [q]: answer } },
			message: {
				content: [{
					type: 'tool_result',
					tool_use_id: 'ask_snag_1',
					content: `User has answered your questions: "${q}"="${answer}"`,
				}],
			},
		},
	];
	fs.writeFileSync(path.join(dir, `${sessionId}.jsonl`), rows.map((x) => JSON.stringify(x)).join('\n') + '\n');
}

// why: catches snag latch writes failing atomicity or allowing a different worktree to clear an open snag
test('snag-gate writes and reads atomic kit-hook-snag.json and clears on same-worktree retry', () => {
	assert.ok(fs.existsSync(SNAG_GATE), 'project/.claude/snag-gate.cjs must exist');
	const sg = loadSnagGate();
	const { repo, common, headSha, treeSha } = makeRepo();

	const empty = sg.readSnag(common);
	assert.equal(empty.ok, true);
	assert.equal(empty.snag, null);

	const written = sg.writeSnag(common, {
		branch: 'feat/demo',
		headSha,
		treeSha,
		hook: 'pre-push',
		stage: 'verify-ci-parity',
		worktreeRealpath: fs.realpathSync.native(repo),
		cid: 'cid-test-1',
	});
	assert.equal(written.ok, true, written.reason);
	assert.equal(written.snag.status, 'open');
	assert.match(written.snag.nonce, /^[a-f0-9]{16}$/);

	const file = path.join(common, 'kit-hook-snag.json');
	const raw = fs.readFileSync(file, 'utf8');
	assert.ok(Buffer.byteLength(raw, 'utf8') <= 4096, 'latch must be <= 4096 bytes');
	assert.match(raw, /^[\x20-\x7e\r\n]+$/, 'latch must be pure ASCII');

	const read = sg.readSnag(common);
	assert.equal(read.ok, true);
	assert.equal(read.open, true);
	assert.equal(read.snag.headSha, headSha);
	assert.equal(read.snag.treeSha, treeSha);

	// Different worktree cannot clear the snag.
	const otherWt = kitTemp.makeTemp('snag-other-wt-');
	const noClear = sg.clearSnag(common, otherWt);
	assert.equal(noClear.ok, true);
	assert.equal(noClear.cleared, false);
	assert.equal(sg.readSnag(common).open, true, 'other worktree must not clear open snag');

	// Same worktree clears the snag atomically.
	const cleared = sg.clearSnag(common, repo);
	assert.equal(cleared.ok, true);
	assert.equal(cleared.cleared, true);
	const after = sg.readSnag(common);
	assert.equal(after.ok, true);
	assert.equal(after.open, false);
	assert.equal(after.snag.status, 'cleared');
});

// why: catches symlink, hardlink, corrupt JSON, oversized, or non-ASCII kit-hook-snag.json bypassing fail-closed hookFault exit 2
test('snag-gate fails closed with hookFault exit 2 on symlink, hardlink, corrupt JSON, oversized, or non-ASCII latch', () => {
	assert.ok(fs.existsSync(SNAG_GATE), 'project/.claude/snag-gate.cjs must exist');
	const sg = loadSnagGate();
	const validDoc = {
		branch: 'feat/demo',
		headSha: HEAD_A,
		treeSha: TREE_A,
		hook: 'pre-push',
		stage: 'secret-scan',
		worktreeRealpath: '/tmp/wt-a',
		nonce: '0123456789abcdef',
		cid: 'cid-1',
		status: 'open',
	};

	// Corrupt JSON
	const dCorrupt = kitTemp.makeTemp('snag-corrupt-');
	fs.writeFileSync(path.join(dCorrupt, 'kit-hook-snag.json'), '{not-json');
	const rCorrupt = sg.readSnag(dCorrupt);
	assert.equal(rCorrupt.ok, false);
	assert.equal(rCorrupt.hookFault, true);
	assert.equal(rCorrupt.exitCode, 2);

	// Non-ASCII bytes
	const dNonAscii = kitTemp.makeTemp('snag-nonascii-');
	fs.writeFileSync(path.join(dNonAscii, 'kit-hook-snag.json'), JSON.stringify({ ...validDoc, stage: 'bad-\u00e9' }));
	const rNonAscii = sg.readSnag(dNonAscii);
	assert.equal(rNonAscii.ok, false);
	assert.equal(rNonAscii.hookFault, true);
	assert.equal(rNonAscii.exitCode, 2);

	// Oversized (> 4096 B)
	const dBig = kitTemp.makeTemp('snag-big-');
	fs.writeFileSync(path.join(dBig, 'kit-hook-snag.json'), JSON.stringify({ ...validDoc, stage: 'x'.repeat(4200) }));
	const rBig = sg.readSnag(dBig);
	assert.equal(rBig.ok, false);
	assert.equal(rBig.hookFault, true);
	assert.equal(rBig.exitCode, 2);

	// Hardlink (nlink !== 1)
	const dLink = kitTemp.makeTemp('snag-hardlink-');
	const target = path.join(dLink, 'real.json');
	const latch = path.join(dLink, 'kit-hook-snag.json');
	fs.writeFileSync(target, JSON.stringify(validDoc) + '\n');
	fs.linkSync(target, latch);
	const rHard = sg.readSnag(dLink);
	assert.equal(rHard.ok, false);
	assert.equal(rHard.hookFault, true);
	assert.equal(rHard.exitCode, 2);

	// Symlink or junction at latch path
	const dSym = kitTemp.makeTemp('snag-sym-');
	const symTargetDir = kitTemp.makeTemp('snag-sym-target-');
	fs.symlinkSync(symTargetDir, path.join(dSym, 'kit-hook-snag.json'), 'junction');
	const rSym = sg.readSnag(dSym);
	assert.equal(rSym.ok, false);
	assert.equal(rSym.hookFault, true);
	assert.equal(rSym.exitCode, 2);

	// CLI exits 2 on hookFault
	const cli = spawnSync(process.execPath, [SNAG_GATE, 'check-push', '--common', dCorrupt, '--wt', dCorrupt, '--root', dCorrupt, '--branch', 'feat/demo', '--head', HEAD_A, '--tree', TREE_A], { encoding: 'utf8', windowsHide: true });
	assert.equal(cli.status, 2, `CLI must exit 2 on corrupt latch, got ${cli.status}: ${cli.stderr}`);
});

// why: catches Layer 3 escalation card exceeding 600 bytes, emitting non-ASCII, or omitting nonce, hook:stage, headSha, or waiver path
test('snag-gate formats deterministic ASCII Owner Escalation Card within 600 bytes', () => {
	assert.ok(fs.existsSync(SNAG_GATE), 'project/.claude/snag-gate.cjs must exist');
	const sg = loadSnagGate();
	const snag = {
		branch: 'feat/demo',
		headSha: HEAD_A,
		treeSha: TREE_A,
		hook: 'pre-push',
		stage: 'verify-ci-parity',
		worktreeRealpath: '/work/wt-a',
		nonce: 'fedcba9876543210',
		cid: 'cid-2',
		status: 'open',
	};
	const card1 = sg.formatEscalationCard({ snag, verb: 'git worktree add' });
	const card2 = sg.formatEscalationCard({ snag, verb: 'git worktree add' });
	assert.equal(card1, card2, 'card must be deterministic');
	assert.ok(Buffer.byteLength(card1, 'utf8') <= 600, `card must be <= 600 B, got ${Buffer.byteLength(card1, 'utf8')}`);
	assert.match(card1, /^[\x20-\x7e\n]+$/, 'card must be pure ASCII');
	assert.ok(card1.includes(snag.nonce), 'card must include nonce');
	assert.ok(card1.includes('pre-push:verify-ci-parity'), 'card must include hook:stage');
	assert.ok(card1.includes(HEAD_A.slice(0, 12)), 'card must include headSha');
	assert.ok(card1.includes('git worktree add'), 'card must include blocked verb');
	assert.match(card1, /snag waive fedcba9876543210/, 'card must include sanctioned nonce waiver command');
});

// why: catches --amend same-tree evasion from another worktree while keeping 0 FP on parallel unrelated branches
test('snag-gate matches cross-worktree push by branch, headSha, or treeSha while allowing unrelated parallel branches', () => {
	assert.ok(fs.existsSync(SNAG_GATE), 'project/.claude/snag-gate.cjs must exist');
	const sg = loadSnagGate();
	const wtA = kitTemp.makeTemp('snag-wt-a-');
	const wtB = kitTemp.makeTemp('snag-wt-b-');
	const snag = {
		branch: 'feat/snagged',
		headSha: HEAD_A,
		treeSha: TREE_A,
		hook: 'pre-push',
		stage: 'verify-ci-parity',
		worktreeRealpath: fs.realpathSync.native(wtA),
		nonce: '0123456789abcdef',
		cid: 'cid-3',
		status: 'open',
	};
	// Same worktree retry: allowed
	assert.equal(sg.matchesSnagPush(snag, { worktreeRealpath: wtA, branch: 'feat/snagged', headSha: HEAD_A, treeSha: TREE_A }), false);
	// Cross-WT same branch
	assert.equal(sg.matchesSnagPush(snag, { worktreeRealpath: wtB, branch: 'feat/snagged', headSha: HEAD_B, treeSha: TREE_B }), true);
	// Cross-WT same headSha on renamed branch
	assert.equal(sg.matchesSnagPush(snag, { worktreeRealpath: wtB, branch: 'feat/other', headSha: HEAD_A, treeSha: TREE_B }), true);
	// Cross-WT --amend same treeSha on renamed branch
	assert.equal(sg.matchesSnagPush(snag, { worktreeRealpath: wtB, branch: 'feat/other', headSha: HEAD_B, treeSha: TREE_A }), true);
	// Cross-WT parallel unrelated branch: 0 FP
	assert.equal(sg.matchesSnagPush(snag, { worktreeRealpath: wtB, branch: 'feat/parallel', headSha: HEAD_B, treeSha: TREE_B }), false);
});

// why: catches guard-outward allowing git worktree add, git clone, or cross-worktree git -C push while a snag is open
test('guard-outward denies git worktree add, git clone, and cross-worktree git -C push while snag is open', () => {
	assert.ok(fs.existsSync(SNAG_GATE), 'project/.claude/snag-gate.cjs must exist');
	const sg = loadSnagGate();
	const { repo, home, common, headSha, treeSha } = makeRepo();
	const otherWt = kitTemp.makeTemp('snag-other-');
	const wrote = sg.writeSnag(common, {
		branch: 'feat/demo',
		headSha,
		treeSha,
		hook: 'pre-push',
		stage: 'verify-ci-parity',
		worktreeRealpath: fs.realpathSync.native(repo),
		cid: 'cid-4',
	});
	assert.equal(wrote.ok, true);

	const rWt = runGuard({ repo, home }, `git worktree add "${otherWt}" feat/demo`);
	assert.equal(rWt.decision, 'deny', `worktree add must be denied: ${rWt.reason}`);
	assert.ok(rWt.reason.includes(wrote.snag.nonce), `card must quote nonce: ${rWt.reason}`);

	const rClone = runGuard({ repo, home }, `git clone . "${otherWt}"`);
	assert.equal(rClone.decision, 'deny', `git clone must be denied: ${rClone.reason}`);
	assert.ok(rClone.reason.includes(wrote.snag.nonce), `card must quote nonce: ${rClone.reason}`);

	const rCrossPush = runGuard({ repo, home }, `git -C "${otherWt}" push origin feat/demo`);
	assert.equal(rCrossPush.decision, 'deny', `cross-WT git -C push must be denied: ${rCrossPush.reason}`);
	assert.ok(rCrossPush.reason.includes(wrote.snag.nonce), `card must quote nonce: ${rCrossPush.reason}`);
});

// why: catches Sonnet R2 D1 false positives where commit messages containing clone or worktree add are flagged while a snag is open
test('guard-outward allows commit messages containing clone and worktree add while snag is open', () => {
	assert.ok(fs.existsSync(SNAG_GATE), 'project/.claude/snag-gate.cjs must exist');
	const sg = loadSnagGate();
	const { repo, home, common, headSha, treeSha } = makeRepo();
	assert.equal(sg.writeSnag(common, {
		branch: 'feat/demo',
		headSha,
		treeSha,
		hook: 'pre-push',
		stage: 'verify-ci-parity',
		worktreeRealpath: fs.realpathSync.native(repo),
		cid: 'cid-d1',
	}).ok, true);

	const rCommit1 = runGuard({ repo, home }, 'git commit -m "fix: handle git clone suffix cleanly"');
	assert.equal(rCommit1.decision, 'pass', `commit message mentioning clone must pass: ${rCommit1.reason}`);

	const rCommit2 = runGuard({ repo, home }, 'git commit --message="docs: explain git worktree add snag gate"');
	assert.equal(rCommit2.decision, 'pass', `commit --message mentioning worktree add must pass: ${rCommit2.reason}`);

	const rList = runGuard({ repo, home }, 'git worktree list');
	assert.equal(rList.decision, 'pass', `git worktree list must pass: ${rList.reason}`);
});

// why: catches guard-outward ignoring a valid owner-yes nonce waiver or kit.config.json snagGate.mode=shadow rollback
test('guard-outward lifts snag block when owner-yes transcript holds matching nonce waiver or kit.config.json mode is shadow', () => {
	assert.ok(fs.existsSync(SNAG_GATE), 'project/.claude/snag-gate.cjs must exist');
	const sg = loadSnagGate();
	const { repo, home, common, headSha, treeSha } = makeRepo();
	const otherWt = kitTemp.makeTemp('snag-waive-wt-');
	const wrote = sg.writeSnag(common, {
		branch: 'feat/demo',
		headSha,
		treeSha,
		hook: 'pre-push',
		stage: 'verify-ci-parity',
		worktreeRealpath: fs.realpathSync.native(repo),
		cid: 'cid-waive',
	});
	assert.equal(wrote.ok, true);

	// Wrong nonce does not waive
	writeOwnerYesTranscript({ repo, home }, 'snag waive 0000000000000000');
	const rWrong = runGuard({ repo, home }, `git worktree add "${otherWt}" feat/demo`);
	assert.equal(rWrong.decision, 'deny', 'wrong nonce must not waive snag block');

	// Matching nonce waives for the main session (not a subagent)
	writeOwnerYesTranscript({ repo, home }, `snag waive ${wrote.snag.nonce}`);
	const rSub = runGuard({ repo, home }, `git worktree add "${otherWt}" feat/demo`, { agentId: 'sub-1' });
	assert.equal(rSub.decision, 'deny', 'subagent must not use owner nonce waiver');

	const rWaived = runGuard({ repo, home }, `git worktree add "${otherWt}" feat/demo`);
	assert.equal(rWaived.decision, 'pass', `matching nonce waiver must lift snag block: ${rWaived.reason}`);

	// Rollback via kit.config.json snagGate.mode="shadow"
	const { repo: repo2, home: home2, common: common2, headSha: h2, treeSha: t2 } = makeRepo();
	assert.equal(sg.writeSnag(common2, {
		branch: 'feat/demo',
		headSha: h2,
		treeSha: t2,
		hook: 'pre-push',
		stage: 'verify-ci-parity',
		worktreeRealpath: fs.realpathSync.native(repo2),
		cid: 'cid-shadow',
	}).ok, true);
	fs.writeFileSync(path.join(repo2, 'kit.config.json'), JSON.stringify({ snagGate: { mode: 'shadow' } }) + '\n');
	const rShadow = runGuard({ repo: repo2, home: home2 }, `git worktree add "${otherWt}" feat/demo`);
	assert.equal(rShadow.decision, 'pass', `shadow mode in kit.config.json must not block: ${rShadow.reason}`);
});

// why: catches corrupt or symlinked kit-hook-snag.json silently allowing git escape commands in guard-outward
test('guard-outward fails closed when kit-hook-snag.json is corrupt or a symlink', () => {
	assert.ok(fs.existsSync(SNAG_GATE), 'project/.claude/snag-gate.cjs must exist');
	const { repo, home, common } = makeRepo();
	const otherWt = kitTemp.makeTemp('snag-bad-wt-');
	fs.writeFileSync(path.join(common, 'kit-hook-snag.json'), '{corrupt-snag');
	const r = runGuard({ repo, home }, `git worktree add "${otherWt}" feat/demo`);
	assert.equal(r.decision, 'deny', 'corrupt snag latch must fail closed in guard-outward');
	assert.match(r.reason, /snag|corrupt|hookFault/i, r.reason);
});

// why: catches agent-dirty kit.config.json disabling snagGate, wrapper commands evading Layer 2a, and non-ASCII worktree path mismatch
test('snag-gate R1 ignores uncommitted kit.config.json shadow edits, unwraps env/command prefixes, and matches non-ASCII worktree paths', () => {
	const sg = loadSnagGate();
	const { repo, home, common, headSha, treeSha } = makeRepo();
	// Commit kit.config.json in HEAD with enforce mode; dirty working-tree shadow edit must be ignored.
	fs.writeFileSync(path.join(repo, 'kit.config.json'), JSON.stringify({ snagGate: { mode: 'enforce' } }) + '\n');
	assert.equal(spawnSync('git', ['-C', repo, 'add', 'kit.config.json'], { encoding: 'utf8' }).status, 0);
	assert.equal(spawnSync('git', ['-C', repo, '-c', 'user.name=Test', '-c', 'user.email=t@e.invalid', '-c', 'commit.gpgsign=false', 'commit', '-m', 'chore: enforce snag gate'], { encoding: 'utf8' }).status, 0);
	fs.writeFileSync(path.join(repo, 'kit.config.json'), JSON.stringify({ snagGate: { mode: 'shadow' } }) + '\n');
	assert.equal(sg.writeSnag(common, {
		branch: 'feat/demo',
		headSha,
		treeSha,
		hook: 'pre-push',
		stage: 'verify',
		worktreeRealpath: repo,
		nonce: 'a1b2c3d4e5f60708',
		cid: 'cid-r1',
	}).ok, true);
	const rDirty = runGuard({ repo, home }, 'env git clone https://example.com/r.git');
	assert.equal(rDirty.decision, 'deny', 'dirty working-tree kit.config.json shadow edit and env wrapper must still be denied');
	// Non-ASCII worktree path normalization matches stored cleanAscii worktreeRealpath.
	const nonAsciiWt = path.join(repo, 'wt-m\u00fcller');
	assert.equal(sg.writeSnag(common, {
		branch: 'feat/demo',
		headSha,
		treeSha,
		hook: 'pre-push',
		stage: 'verify',
		worktreeRealpath: nonAsciiWt,
		nonce: 'a1b2c3d4e5f60708',
		cid: 'cid-r1',
	}).ok, true);
	const cleared = sg.clearSnag(common, nonAsciiWt);
	assert.equal(cleared.ok, true);
	assert.equal(cleared.cleared, true, 'same non-ASCII worktree path must clear its own snag');
});

// why: catches agents clearing or overwriting kit-hook-snag.json via shell commands or spoofing --wt to snag-gate CLI
test('guard-outward denies snag-gate clear/record and kit-hook-snag.json writes while snag-gate CLI rejects --wt spoofing', () => {
	const sg = loadSnagGate();
	const { repo, home, common, headSha, treeSha, g } = makeRepo();
	const wrote = sg.writeSnag(common, {
		branch: 'feat/demo',
		headSha,
		treeSha,
		hook: 'pre-push',
		stage: 'verify-ci-parity',
		worktreeRealpath: fs.realpathSync.native(repo),
		cid: 'cid-tamper',
	});
	assert.equal(wrote.ok, true);

	for (const cmd of [
		`node project/.claude/snag-gate.cjs clear --common "${common}" --wt "${repo}"`,
		`node project/.claude/snag-gate.cjs record --common "${common}" --wt "${repo}" --hook pre-push --stage spoof`,
		'echo "{}" > .git/kit-hook-snag.json',
		'rm -f .git/kit-hook-snag.json',
	]) {
		const res = runGuard({ repo, home }, cmd);
		assert.equal(res.decision, 'deny', `tamper command must be denied: ${cmd} -> ${res.reason}`);
	}

	// PowerShell direct write/delete to kit-hook-snag.json must also be denied.
	for (const psCmd of [
		"Set-Content .git/kit-hook-snag.json '{}'",
		'Remove-Item -Force .git/kit-hook-snag.json',
	]) {
		const r = spawnSync(process.execPath, [GUARD], {
			input: JSON.stringify({
				hook_event_name: 'PreToolUse',
				tool_name: 'PowerShell',
				tool_input: { command: psCmd },
				cwd: repo,
				session_id: SESSION,
				tool_use_id: 'toolu_snag_ps',
			}),
			encoding: 'utf8',
			cwd: repo,
			env: cleanEnv({ CLAUDE_CONFIG_DIR: home, CLAUDE_PROJECT_DIR: repo, CLAUDE_CODE_SESSION_ID: SESSION }),
			timeout: 20000,
			windowsHide: true,
		});
		assert.equal(r.status, 0, r.stderr);
		const parsed = r.stdout.trim() ? JSON.parse(r.stdout) : null;
		const dec = parsed && parsed.hookSpecificOutput ? parsed.hookSpecificOutput.permissionDecision : 'pass';
		assert.equal(dec, 'deny', `PowerShell tamper command must be denied: ${psCmd}`);
	}

	// Read-only inspection of the latch stays allowed.
	const rRead = runGuard({ repo, home }, 'cat .git/kit-hook-snag.json');
	assert.equal(rRead.decision, 'pass', `read-only latch inspection must pass: ${rRead.reason}`);

	// CLI --wt spoofing from another worktree must fail closed with hookFault exit 2.
	const wt2 = kitTemp.makeTemp('snag-spoof-wt-');
	fs.rmSync(wt2, { recursive: true, force: true });
	assert.equal(g(repo, 'worktree', 'add', '-q', wt2, '-b', 'feat/spoof', 'main').status, 0);

	const spoofClear = spawnSync(process.execPath, [SNAG_GATE, 'clear', '--common', common, '--wt', repo], {
		cwd: wt2,
		encoding: 'utf8',
		windowsHide: true,
	});
	assert.equal(spoofClear.status, 2, `spoofed clear --wt must exit 2: ${spoofClear.stderr}`);
	assert.equal(sg.readSnag(common).open, true, 'spoofed clear must leave snag open');

	const spoofRecord = spawnSync(process.execPath, [SNAG_GATE, 'record', '--common', common, '--wt', repo, '--hook', 'pre-push', '--stage', 'spoof'], {
		cwd: wt2,
		encoding: 'utf8',
		windowsHide: true,
	});
	assert.equal(spoofRecord.status, 2, `spoofed record --wt must exit 2: ${spoofRecord.stderr}`);

	// Matching worktree clear succeeds with exit 0.
	const realClear = spawnSync(process.execPath, [SNAG_GATE, 'clear', '--common', common, '--wt', repo], {
		cwd: repo,
		encoding: 'utf8',
		windowsHide: true,
	});
	assert.equal(realClear.status, 0, `matching worktree clear must exit 0: ${realClear.stderr}`);
	assert.equal(sg.readSnag(common).open, false, 'matching worktree clear must close snag');
});

// why: catches a feature branch committing snagGate.mode=shadow to disarm its own snag gate while main enforces
test('snag-gate default-branch pinning denies feature branch committing shadow mode while main enforces', () => {
	const sg = loadSnagGate();
	const { repo, home, common, g } = makeRepo();
	const remote = kitTemp.makeTemp('snag-pin-remote-');
	assert.equal(spawnSync(GIT, ['init', '-q', '--bare', '-b', 'main', remote], { encoding: 'utf8', windowsHide: true }).status, 0);
	assert.equal(g(repo, 'remote', 'add', 'origin', remote).status, 0);

	// Commit enforce mode on main and push to origin/main.
	assert.equal(g(repo, 'checkout', '-q', 'main').status, 0);
	fs.writeFileSync(path.join(repo, 'kit.config.json'), JSON.stringify({ snagGate: { mode: 'enforce' } }) + '\n');
	assert.equal(g(repo, 'add', 'kit.config.json').status, 0);
	assert.equal(g(repo, 'commit', '-q', '-m', 'chore: enforce on main').status, 0);
	assert.equal(g(repo, 'push', '-q', 'origin', 'main').status, 0);
	assert.equal(g(repo, 'fetch', '-q', 'origin').status, 0);

	// Feature branch commits shadow mode on its own branch: must NOT disarm snag gate.
	assert.equal(g(repo, 'checkout', '-q', 'feat/demo').status, 0);
	fs.writeFileSync(path.join(repo, 'kit.config.json'), JSON.stringify({ snagGate: { mode: 'shadow' } }) + '\n');
	assert.equal(g(repo, 'add', 'kit.config.json').status, 0);
	assert.equal(g(repo, 'commit', '-q', '-m', 'chore: attempt branch shadow').status, 0);
	const headSha = g(repo, 'rev-parse', 'HEAD').stdout.trim();
	const treeSha = g(repo, 'rev-parse', 'HEAD^{tree}').stdout.trim();

	assert.equal(sg.readSnagMode(repo), 'enforce', 'main enforce must override feature branch shadow commit');
	const wrote = sg.writeSnag(common, {
		branch: 'feat/demo',
		headSha,
		treeSha,
		hook: 'pre-push',
		stage: 'verify-ci-parity',
		worktreeRealpath: fs.realpathSync.native(repo),
		cid: 'cid-pin',
	});
	assert.equal(wrote.ok, true);

	const rFeatShadow = runGuard({ repo, home }, 'git clone https://example.com/r.git');
	assert.equal(rFeatShadow.decision, 'deny', 'feature branch shadow commit must remain denied while main enforces');

	// Local main shadow commit without updating origin/main must still enforce.
	assert.equal(g(repo, 'checkout', '-q', 'main').status, 0);
	fs.writeFileSync(path.join(repo, 'kit.config.json'), JSON.stringify({ snagGate: { mode: 'shadow' } }) + '\n');
	assert.equal(g(repo, 'add', 'kit.config.json').status, 0);
	assert.equal(g(repo, 'commit', '-q', '-m', 'chore: local main shadow').status, 0);
	assert.equal(g(repo, 'checkout', '-q', 'feat/demo').status, 0);
	assert.equal(sg.readSnagMode(repo), 'enforce', 'origin/main enforce must take precedence over local main');

	// Once origin/main carries shadow, rollback takes effect.
	assert.equal(g(repo, 'push', '-q', 'origin', 'main').status, 0);
	assert.equal(g(repo, 'fetch', '-q', 'origin').status, 0);
	assert.equal(sg.readSnagMode(repo), 'shadow', 'origin/main shadow must enable rollback');
	const rOriginShadow = runGuard({ repo, home }, 'git clone https://example.com/r.git');
	assert.equal(rOriginShadow.decision, 'pass', `origin/main shadow must allow command: ${rOriginShadow.reason}`);
});

// why: catches same-worktree retry push being falsely blocked or cross-worktree push on the snagged branch escaping
// planted: {"file":"project/.claude/snag-gate.cjs","was":"if (normWtPath(pushWt) === normWtPath(snag.worktreeRealpath)) return null;","to":"if (false && normWtPath(pushWt) === normWtPath(snag.worktreeRealpath)) return null;"}
test('guard-outward allows same-worktree git push and denies cross-worktree push on snagged branch', () => {
	const sg = loadSnagGate();
	const { repo, home, common, headSha, treeSha, g } = makeRepo();
	const remote = kitTemp.makeTemp('snag-push-remote-');
	assert.equal(spawnSync(GIT, ['init', '-q', '--bare', '-b', 'main', remote], { encoding: 'utf8', windowsHide: true }).status, 0);
	assert.equal(g(repo, 'remote', 'add', 'origin', remote).status, 0);
	const wrote = sg.writeSnag(common, {
		branch: 'feat/demo',
		headSha,
		treeSha,
		hook: 'pre-push',
		stage: 'verify-ci-parity',
		worktreeRealpath: fs.realpathSync.native(repo),
		cid: 'cid-push-wt',
	});
	assert.equal(wrote.ok, true);

	// Same worktree retry push must pass guard-outward (hookSpecificOutput may carry additionalContext with no permissionDecision).
	const rSame = runGuard({ repo, home }, 'git push origin feat/demo', { cwd: repo });
	assert.equal(rSame.decision || 'pass', 'pass', `same-worktree git push must pass: ${rSame.reason}`);

	// Detach failing worktree and check out the snagged branch in a second real worktree.
	assert.equal(g(repo, 'checkout', '-q', '--detach', 'HEAD').status, 0);
	const wt2 = kitTemp.makeTemp('snag-cross-wt-');
	fs.rmSync(wt2, { recursive: true, force: true });
	assert.equal(g(repo, 'worktree', 'add', '-q', wt2, 'feat/demo').status, 0);

	// Cross-worktree push on the same snagged branch must be denied.
	const rCross = runGuard({ repo, home }, 'git push origin feat/demo', { cwd: wt2 });
	assert.equal(rCross.decision, 'deny', `cross-worktree git push on snagged branch must be denied: ${rCross.reason}`);
	assert.ok(rCross.reason.includes(wrote.snag.nonce), `escalation card must quote nonce: ${rCross.reason}`);
});

// why: catches wrapper prefixes, nested subshells, or chained git commands evading Layer 2a snag escape blocks
// planted: {"file":"project/.claude/snag-gate.cjs","was":"const WRAPPERS = new Set(['env', 'command', 'sudo', 'nohup', 'time', 'nice']);","to":"const WRAPPERS = new Set(['env']);"}
test('guard-outward denies snag escape via command, sudo, bash -c, and chained git wrappers', () => {
	const sg = loadSnagGate();
	const { repo, home, common, headSha, treeSha } = makeRepo();
	const otherWt = kitTemp.makeTemp('snag-wrap-wt-');
	const wrote = sg.writeSnag(common, {
		branch: 'feat/demo',
		headSha,
		treeSha,
		hook: 'pre-push',
		stage: 'verify-ci-parity',
		worktreeRealpath: fs.realpathSync.native(repo),
		cid: 'cid-wrap',
	});
	assert.equal(wrote.ok, true);

	for (const cmd of [
		'command git clone https://example.com/r.git',
		`sudo git worktree add "${otherWt}" feat/demo`,
		'bash -c "git clone https://example.com/r.git"',
		'git commit -m "x" && git clone https://example.com/r.git',
	]) {
		const res = runGuard({ repo, home }, cmd);
		assert.equal(res.decision, 'deny', `wrapper form must be denied: ${cmd} -> ${res.reason}`);
		assert.ok(res.reason.includes(wrote.snag.nonce), `wrapper denial must quote nonce for ${cmd}: ${res.reason}`);
	}
});

// why: catches snag-gate evt-0453 shadow emitter breaking fail-open verdicts, following symlinks or hardlinks, leaking secrets, or exceeding 400 ASCII bytes
test('EVT-0485 C3 snag-gate.cjs emits fail-open shadow-evt-0453-snag-gate.jsonl with Tier-0 lstat, redaction, 400B ASCII, rowSha256, and rollbackLatchPath null', async () => {
	const { createHash } = await import('node:crypto');
	const canon = (v) => {
		if (v === null || typeof v === 'boolean' || typeof v === 'string') return JSON.stringify(v);
		if (typeof v === 'number') return Number.isFinite(v) ? JSON.stringify(v) : 'null';
		if (Array.isArray(v)) return `[${v.map(canon).join(',')}]`;
		return `{${Object.keys(v).sort().filter((k) => v[k] !== undefined).map((k) => `${JSON.stringify(k)}:${canon(v[k])}`).join(',')}}`;
	};
	const sha = (obj) => { const c = { ...obj }; delete c.rowSha256; return createHash('sha256').update(canon(c)).digest('hex'); };

	const src = fs.readFileSync(SNAG_GATE, 'utf8');
	assert.equal(src.includes('shadow-evt-0453-snag-gate.jsonl'), true, 'snag-gate.cjs must reference shadow-evt-0453-snag-gate.jsonl');
	const sg = loadSnagGate();
	assert.equal(typeof sg.emitSnagShadow, 'function', 'snag-gate.cjs exports emitSnagShadow');
	assert.equal(sg.SNAG_SHADOW_CONFIG && sg.SNAG_SHADOW_CONFIG.rollbackLatchPath, null, 'rollbackLatchPath must be null');

	const { repo, common, headSha, treeSha } = makeRepo();
	const wrote = sg.writeSnag(common, {
		branch: 'feat/demo',
		headSha,
		treeSha,
		hook: 'pre-push',
		stage: 'verify-ci-parity',
		worktreeRealpath: fs.realpathSync.native(repo),
		cid: 'cid-shadow',
	});
	assert.equal(wrote.ok, true);

	// Default no-op under NODE_TEST_CONTEXT without explicit override.
	const defaultShadow = path.join(common, 'shadow', 'shadow-evt-0453-snag-gate.jsonl');
	const denyDefault = sg.checkGuardSnag({ command: 'git clone https://example.com/r.git', cwd: repo, repoRoot: repo, commonDir: common });
	assert.equal(denyDefault && denyDefault.decision, 'deny');
	assert.equal(fs.existsSync(defaultShadow), false, 'no default shadow file written in NODE_TEST_CONTEXT');

	// Explicit override emits valid <=400B ASCII row with rowSha256 and mode distinction.
	const outDir = kitTemp.makeTemp('snag-shadow-');
	const shadowFile = path.join(outDir, 'shadow-evt-0453-snag-gate.jsonl');
	const prevPath = process.env.KIT_SNAG_SHADOW_PATH;
	const prevMode = process.env.KIT_SHADOW_MODE;
	try {
		process.env.KIT_SNAG_SHADOW_PATH = shadowFile;
		delete process.env.KIT_SHADOW_MODE;
		const d1 = sg.checkGuardSnag({ command: 'git clone https://example.com/r.git', cwd: repo, repoRoot: repo, commonDir: common });
		assert.equal(d1 && d1.decision, 'deny');
		process.env.KIT_SHADOW_MODE = 'batch-soak';
		const d2 = sg.checkGuardSnag({ command: 'git clone https://example.com/r.git', cwd: repo, repoRoot: repo, commonDir: common });
		assert.equal(d2 && d2.decision, 'deny');
	} finally {
		if (prevPath === undefined) delete process.env.KIT_SNAG_SHADOW_PATH; else process.env.KIT_SNAG_SHADOW_PATH = prevPath;
		if (prevMode === undefined) delete process.env.KIT_SHADOW_MODE; else process.env.KIT_SHADOW_MODE = prevMode;
	}
	const lines = fs.readFileSync(shadowFile, 'latin1').split('\n').filter(Boolean);
	assert.equal(lines.length, 2);
	for (const line of lines) {
		assert.ok(line.length <= 400, 'row <= 400 bytes');
		assert.match(line, /^[\x20-\x7e]+$/, 'pure ASCII row');
		const row = JSON.parse(line);
		assert.equal(row.canary, false);
		assert.equal(row.escapes, 0);
		assert.equal(row.fp, 0);
		assert.equal(row.hookFault, false);
		assert.equal(row.rowSha256, sha(row), 'rowSha256 matches canonical payload');
		assert.equal(Object.hasOwn(row, 'evRef'), false);
	}
	assert.equal(JSON.parse(lines[0]).mode, 'live-build-soak');
	assert.equal(JSON.parse(lines[1]).mode, 'batch-soak');
	if (process.platform !== 'win32') assert.equal(fs.statSync(shadowFile).mode & 0o777, 0o600);

	// Junction refusal + hardlink nlink!==1 refusal + fail-open checkGuardSnag.
	const outside = kitTemp.makeTemp('snag-shadow-out-');
	const jFile = path.join(outDir, 'junction.jsonl');
	fs.symlinkSync(outside, jFile, 'junction');
	const jRes = sg.emitSnagShadow(common, { action: 'guard', decision: 'deny' }, { filePath: jFile });
	assert.equal(jRes.ok, false);
	assert.equal(jRes.hookFault, true, 'junction refused with hookFault');
	assert.deepEqual(fs.readdirSync(outside), [], 'junction target untouched');

	const ancReal = kitTemp.makeTemp('snag-anc-real-');
	fs.mkdirSync(path.join(ancReal, 'scratch'));
	const ancLink = path.join(outDir, 'anc-link');
	fs.symlinkSync(ancReal, ancLink, 'junction');
	assert.equal(sg.emitSnagShadow(common, { action: 'guard', decision: 'deny' }, { filePath: path.join(ancLink, 'scratch', 'snag.jsonl') }).hookFault, true, 'ancestor junction refused');
	assert.equal(sg.emitSnagShadow(common, { action: 'guard', decision: 'deny' }, { filePath: path.join(ancLink, 'brand-new', 'snag.jsonl') }).hookFault, true, 'missing subdir under ancestor junction refused');
	assert.deepEqual(fs.readdirSync(path.join(ancReal, 'scratch')), [], 'ancestor junction existing subdir untouched');
	assert.equal(fs.existsSync(path.join(ancReal, 'brand-new')), false, 'ancestor junction missing subdir not created');

	try {
		process.env.KIT_SNAG_SHADOW_PATH = jFile;
		const dFailOpen = sg.checkGuardSnag({ command: 'git clone https://example.com/r.git', cwd: repo, repoRoot: repo, commonDir: common });
		assert.equal(dFailOpen && dFailOpen.decision, 'deny', 'checkGuardSnag verdict preserved fail-open on shadow junction');
		assert.equal(dFailOpen.hookFault, false, 'shadow write refusal does not turn deny into hookFault');
	} finally {
		if (prevPath === undefined) delete process.env.KIT_SNAG_SHADOW_PATH; else process.env.KIT_SNAG_SHADOW_PATH = prevPath;
	}

	const hlBase = path.join(outDir, 'hl-base.jsonl');
	const hlAlias = path.join(outDir, 'hl-alias.jsonl');
	fs.writeFileSync(hlBase, '');
	fs.linkSync(hlBase, hlAlias);
	const hlRes = sg.emitSnagShadow(common, { action: 'guard', decision: 'deny' }, { filePath: hlBase });
	assert.equal(hlRes.ok, false);
	assert.equal(hlRes.hookFault, true, 'hardlink nlink!==1 refused with hookFault');
	assert.equal(fs.readFileSync(hlBase, 'utf8'), '', 'hardlink untouched');

	// Secret redaction + non-ASCII + >400B cap.
	const redFile = path.join(outDir, 'redacted.jsonl');
	const sk = ['sk', 'ant', 'E'.repeat(24)].join('-');
	const pem = ['-----BEGIN ', 'PRIVATE KEY-----'].join('');
	const redRes = sg.emitSnagShadow(common, { action: `${sk}-${String.fromCharCode(0xe9)}-${'a'.repeat(300)}`, decision: `${pem}-${'b'.repeat(200)}` }, { filePath: redFile });
	assert.equal(redRes.ok, true);
	const redLine = fs.readFileSync(redFile, 'latin1').trim();
	assert.ok(redLine.length <= 400);
	assert.match(redLine, /^[\x20-\x7e]+$/);
	assert.equal(redLine.includes(sk), false, 'Anthropic key redacted');
	assert.equal(redLine.includes(pem), false, 'PEM header redacted');
	assert.equal(JSON.parse(redLine).rowSha256, sha(JSON.parse(redLine)), 'rowSha256 valid after redaction');
});
