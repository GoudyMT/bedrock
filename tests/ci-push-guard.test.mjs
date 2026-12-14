// U6 RED tests for project/.claude/ci-push-guard.mjs (Speed & Flow v2.2.0).
import { test } from './harness.mjs';
import assert from 'node:assert/strict';
import { evaluatePushGuard } from '../project/.claude/ci-push-guard.mjs';

const ZERO = '0'.repeat(40);
const OLD_SHA = '1'.repeat(40);
const NEW_SHA = '2'.repeat(40);

const branchUpdate = (branch = 'feat/speed-flow', lsha = NEW_SHA, rsha = OLD_SHA) => [
	{ lref: `refs/heads/${branch}`, lsha, rref: `refs/heads/${branch}`, rsha },
];

// why: catches ci-push-guard making unnecessary gh calls on new branches, deletes, non-branch refs, or non-PR branches
test('evaluatePushGuard skips new branches, deletes, non-branch refs, and non-PR branches with 0 gh calls', () => {
	const cases = [
		['new branch', [{ lref: 'refs/heads/feat/new', lsha: NEW_SHA, rref: 'refs/heads/feat/new', rsha: ZERO }], null],
		['branch delete', [{ lref: '(delete)', lsha: ZERO, rref: 'refs/heads/feat/old', rsha: OLD_SHA }], null],
		['tag ref', [{ lref: 'refs/tags/v2.2.0', lsha: NEW_SHA, rref: 'refs/tags/v2.2.0', rsha: OLD_SHA }], null],
		['non-PR branch', branchUpdate('scratch/no-pr'), { hasPr: false, pr: null }],
	];
	for (const [label, refUpdates, localState] of cases) {
		let calls = 0;
		const gh = () => {
			calls++;
			return { status: 0, stdout: '[]', stderr: '' };
		};
		const res = evaluatePushGuard({ refUpdates, gh, localState, env: {}, isTTY: false });
		assert.equal(res.allow, true, `${label}: expected allow: true, got ${JSON.stringify(res)}`);
		assert.equal(res.ghCalls, 0, `${label}: expected ghCalls === 0, got ${res.ghCalls}`);
		assert.equal(calls, 0, `${label}: gh must not be invoked`);
	}
});

// why: catches ci-push-guard trusting stale local state instead of live gh check status on ready and draft PRs
test('evaluatePushGuard uses live gh on rsha for ready and draft PRs and ignores stale local state when matrix completed', () => {
	for (const isDraft of [false, true]) {
		const ghActive = (args) => {
			if (args[0] === 'pr') return { status: 0, stdout: JSON.stringify([{ number: 42, state: 'OPEN', isDraft, headRefName: 'feat/speed-flow' }]), stderr: '' };
			return { status: 0, stdout: JSON.stringify([{ databaseId: 10, status: 'in_progress', conclusion: null }]), stderr: '' };
		};
		const blocked = evaluatePushGuard({
			refUpdates: branchUpdate(),
			gh: ghActive,
			localState: { sha: OLD_SHA, settled: true, verdict: 'green' },
			env: {},
			isTTY: false,
		});
		assert.equal(blocked.allow, false, `isDraft=${isDraft}: active checks on rsha must block`);
		assert.ok(blocked.ghCalls >= 1);

		const ghQueued = (args) => {
			if (args[0] === 'pr') return { status: 0, stdout: JSON.stringify([{ number: 42, state: 'OPEN', isDraft, headRefName: 'feat/speed-flow' }]), stderr: '' };
			return { status: 0, stdout: JSON.stringify([{ databaseId: 11, status: 'queued', conclusion: null }]), stderr: '' };
		};
		const blockedQueued = evaluatePushGuard({
			refUpdates: branchUpdate(),
			gh: ghQueued,
			localState: null,
			env: {},
			isTTY: false,
		});
		assert.equal(blockedQueued.allow, false, `isDraft=${isDraft}: queued checks on rsha must block`);

		const ghDone = (args) => {
			if (args[0] === 'pr') return { status: 0, stdout: JSON.stringify([{ number: 42, state: 'OPEN', isDraft, headRefName: 'feat/speed-flow' }]), stderr: '' };
			return { status: 0, stdout: JSON.stringify([{ databaseId: 12, status: 'completed', conclusion: 'failure' }]), stderr: '' };
		};
		const allowed = evaluatePushGuard({
			refUpdates: branchUpdate(),
			gh: ghDone,
			localState: { sha: OLD_SHA, settled: false, provisional: true },
			env: {},
			isTTY: false,
		});
		assert.equal(allowed.allow, true, `isDraft=${isDraft}: completed matrix on live gh must allow despite stale local state`);
	}
});

// why: catches ci-push-guard blocking pushes offline or on provisional local state when gh is unreachable
test('evaluatePushGuard fails open with warning when gh fails offline and never blocks on provisional local state', () => {
	const ghOffline = () => ({ status: 1, stdout: '', stderr: 'error connecting to api.github.com' });
	const res = evaluatePushGuard({
		refUpdates: branchUpdate(),
		gh: ghOffline,
		localState: { sha: OLD_SHA, settled: false, provisional: true },
		env: {},
		isTTY: false,
	});
	assert.equal(res.allow, true, `offline gh must fail open: ${JSON.stringify(res)}`);
	assert.equal(res.warn, true, `offline gh must warn: ${JSON.stringify(res)}`);
});

// why: catches AI shell bypass via KIT_OWNER_PUSH or legacy KIT_CI_EARLY_PUSH while preserving interactive owner override
test('evaluatePushGuard allows interactive KIT_OWNER_PUSH, rejects AI shell bypass, and ignores legacy KIT_CI_EARLY_PUSH', () => {
	const ghActive = (args) => {
		if (args[0] === 'pr') return { status: 0, stdout: JSON.stringify([{ number: 42, state: 'OPEN', isDraft: false, headRefName: 'feat/speed-flow' }]), stderr: '' };
		return { status: 0, stdout: JSON.stringify([{ databaseId: 10, status: 'in_progress', conclusion: null }]), stderr: '' };
	};

	const ownerAllowed = evaluatePushGuard({
		refUpdates: branchUpdate(),
		gh: ghActive,
		localState: null,
		env: { KIT_OWNER_PUSH: '1' },
		isTTY: true,
	});
	assert.equal(ownerAllowed.allow, true, `interactive owner override must allow: ${JSON.stringify(ownerAllowed)}`);

	for (const aiEnv of [{ CLAUDECODE: '1', KIT_OWNER_PUSH: '1' }, { ANTIGRAVITY_AGENT: '1', KIT_OWNER_PUSH: '1' }]) {
		const aiBlocked = evaluatePushGuard({
			refUpdates: branchUpdate(),
			gh: ghActive,
			localState: null,
			env: aiEnv,
			isTTY: true,
		});
		assert.equal(aiBlocked.allow, false, `AI shell with ${JSON.stringify(aiEnv)} must be blocked`);
		assert.equal(aiBlocked.agentBypassBlocked, true, `AI shell with ${JSON.stringify(aiEnv)} must flag agentBypassBlocked`);
	}

	const legacyIgnored = evaluatePushGuard({
		refUpdates: branchUpdate(),
		gh: ghActive,
		localState: null,
		env: { KIT_CI_EARLY_PUSH: '1' },
		isTTY: true,
	});
	assert.equal(legacyIgnored.allow, false, `legacy KIT_CI_EARLY_PUSH=1 must be ignored and stay blocked: ${JSON.stringify(legacyIgnored)}`);
});

// why: catches shadow mode blocking pushes instead of warning when active checks are running
test('evaluatePushGuard in shadow mode warns without blocking active PR checks', () => {
	const ghActive = (args) => {
		if (args[0] === 'pr') return { status: 0, stdout: JSON.stringify([{ number: 42, state: 'OPEN', isDraft: false, headRefName: 'feat/speed-flow' }]), stderr: '' };
		return { status: 0, stdout: JSON.stringify([{ databaseId: 10, status: 'in_progress', conclusion: null }]), stderr: '' };
	};
	const shadow = evaluatePushGuard({
		refUpdates: branchUpdate(),
		gh: ghActive,
		localState: null,
		env: {},
		isTTY: false,
		mode: 'shadow',
	});
	assert.equal(shadow.allow, true, `shadow mode must allow: ${JSON.stringify(shadow)}`);
	assert.equal(shadow.warn, true, `shadow mode must warn: ${JSON.stringify(shadow)}`);
});

// why: catches R4-F3 ci-push-guard passing wrong commit to gh, allowing non-TTY KIT_OWNER_PUSH, missing AI markers, or failing open on AI auth/config errors
test('evaluatePushGuard passes --commit OLD_SHA, blocks non-TTY KIT_OWNER_PUSH, rejects all 6 AI markers, and fails closed on AI auth/config errors', () => {
	const seen = [];
	const ghActive = (args) => {
		seen.push(args);
		if (args[0] === 'pr') return { status: 0, stdout: JSON.stringify([{ number: 42, state: 'OPEN', isDraft: false, headRefName: 'feat/speed-flow' }]), stderr: '' };
		return { status: 0, stdout: JSON.stringify([{ databaseId: 10, status: 'in_progress', conclusion: null }]), stderr: '' };
	};
	const blocked = evaluatePushGuard({ refUpdates: branchUpdate(), gh: ghActive, env: {}, isTTY: false });
	assert.equal(blocked.allow, false);
	const runCall = seen.find((a) => a[0] === 'run');
	assert.ok(runCall, 'must query gh run list');
	assert.equal(runCall[runCall.indexOf('--commit') + 1], OLD_SHA, `must pass --commit ${OLD_SHA}, got ${JSON.stringify(runCall)}`);

	const nonTtyOwner = evaluatePushGuard({
		refUpdates: branchUpdate(),
		gh: ghActive,
		env: { KIT_OWNER_PUSH: '1' },
		isTTY: false,
	});
	assert.equal(nonTtyOwner.allow, false, `non-TTY KIT_OWNER_PUSH=1 must not bypass: ${JSON.stringify(nonTtyOwner)}`);

	for (const marker of ['AI_AGENT', 'CLAUDECODE', 'ANTIGRAVITY_AGENT', 'CLAUDE_CODE_SESSION_ID', 'ANTIGRAVITY_CONVERSATION_ID', 'GROK_SESSION_ID']) {
		const res = evaluatePushGuard({
			refUpdates: branchUpdate(),
			gh: ghActive,
			env: { [marker]: '1', KIT_OWNER_PUSH: '1' },
			isTTY: true,
		});
		assert.equal(res.allow, false, `${marker} must block KIT_OWNER_PUSH`);
		assert.equal(res.agentBypassBlocked, true, `${marker} must flag agentBypassBlocked`);
	}

	const ghAuthErr = () => ({ status: 1, stdout: '', stderr: 'To get started with GitHub CLI, please run: gh auth login' });
	const authClosed = evaluatePushGuard({
		refUpdates: branchUpdate(),
		gh: ghAuthErr,
		env: { CLAUDECODE: '1' },
		isTTY: false,
	});
	assert.equal(authClosed.allow, false, `AI shell auth error must fail closed: ${JSON.stringify(authClosed)}`);

	const ghGenericErr = () => ({ status: 1, stdout: '', stderr: 'connection reset' });
	for (const k of ['GH_TOKEN', 'GH_HOST', 'GH_CONFIG_DIR']) {
		const overrideClosed = evaluatePushGuard({
			refUpdates: branchUpdate(),
			gh: ghGenericErr,
			env: { ANTIGRAVITY_AGENT: '1', [k]: 'override' },
			isTTY: false,
		});
		assert.equal(overrideClosed.allow, false, `AI shell with ${k} must fail closed on gh error: ${JSON.stringify(overrideClosed)}`);
	}
});

// why: catches R2-F4 and R4-F3 githubRepoOf rejecting uppercase/userinfo/port/ssh.github.com URLs and verifies CLI entry
test('ci-push-guard normalizes GitHub URLs with uppercase, userinfo, ports, and ssh.github.com and enforces via CLI entry', async () => {
	const { spawnSync } = await import('node:child_process');
	const path = await import('node:path');
	const { githubRepoOf } = await import('../project/.claude/ci-push-guard.mjs');

	for (const [url, want] of [
		['https://github.com/Owner/Repo.git', 'Owner/Repo'],
		['https://GITHUB.COM/Owner/Repo.git', 'Owner/Repo'],
		['https://user:pass@github.com:443/Owner/Repo', 'Owner/Repo'],
		['ssh://git@github.com:22/Owner/Repo.git', 'Owner/Repo'],
		['ssh://git@ssh.github.com:443/Owner/Repo.git', 'Owner/Repo'],
		['git@GITHUB.COM:Owner/Repo.git', 'Owner/Repo'],
		['git@ssh.github.com:Owner/Repo.git', 'Owner/Repo'],
	]) {
		assert.equal(githubRepoOf(url), want, `expected ${want} for ${url}`);
	}
	for (const bad of ['https://gitlab.com/Owner/Repo.git', 'https://github.com.evil.com/Owner/Repo.git', 'https://github.com:8443/Owner/Repo.git', '']) {
		assert.equal(githubRepoOf(bad), null, `expected null for ${bad}`);
	}

	const script = path.resolve('project/.claude/ci-push-guard.mjs');
	const stdin = `refs/heads/feat/x ${NEW_SHA} refs/heads/feat/x ${OLD_SHA}\n`;
	const env = { ...process.env, KIT_OWNER_PUSH: '1', ANTIGRAVITY_AGENT: '1' };
	for (const url of ['https://user@GITHUB.COM:443/Owner/Repo.git', 'ssh://git@ssh.github.com:443/Owner/Repo.git', 'git@GITHUB.COM:Owner/Repo.git']) {
		const r = spawnSync(process.execPath, [script, 'origin', url], { input: stdin, env, encoding: 'utf8' });
		assert.equal(r.status, 1, `CLI must recognize ${url} and block AI KIT_OWNER_PUSH: ${r.stdout}${r.stderr}`);
		assert.match(r.stderr, /Push blocked:/, `${url}: stderr must report Push blocked`);
	}
	const nonGh = spawnSync(process.execPath, [script, 'origin', 'https://gitlab.com/Owner/Repo.git'], { input: stdin, env, encoding: 'utf8' });
	assert.equal(nonGh.status, 0, `non-GitHub URL must exit 0: ${nonGh.stderr}`);
});
