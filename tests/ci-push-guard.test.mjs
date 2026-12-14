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
