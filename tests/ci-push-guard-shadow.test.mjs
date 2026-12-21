import { test } from './harness.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import kitTemp from '../project/.claude/kit-temp.cjs';
import * as ciPushGuard from '../project/.claude/ci-push-guard.mjs';

kitTemp.sessionRoot();

const SHA_A = 'a'.repeat(40);
const SHA_B = 'b'.repeat(40);

// why: guard proof: ci-push-guard shadow mode warns without blocking while enforce mode blocks running checks
// planted: {"file": "project/.claude/ci-push-guard.mjs", "was": "if (held) return mode === 'shadow' ? out(true, true, `shadow: ${held}`) : out(false, false, held);", "to": "if (held) return out(true, false, held);"}
test('ci-push-guard shadow mode warns without blocking while enforce mode blocks running checks', () => {
	const gh = (args) => {
		if (args[0] === 'pr') {
			return { status: 0, stdout: JSON.stringify([{ number: 42, state: 'OPEN', isDraft: false, headRefName: 'feat/test' }]), stderr: '' };
		}
		return { status: 0, stdout: JSON.stringify([{ databaseId: 1, status: 'in_progress', conclusion: null }]), stderr: '' };
	};
	const refUpdates = [{ lref: 'refs/heads/feat/test', lsha: SHA_A, rref: 'refs/heads/feat/test', rsha: SHA_B }];

	const shadowRes = ciPushGuard.evaluatePushGuard({ refUpdates, gh, mode: 'shadow' });
	assert.equal(shadowRes.allow, true);
	assert.equal(shadowRes.warn, true);
	assert.match(shadowRes.reason, /^shadow:/);

	const enforceRes = ciPushGuard.evaluatePushGuard({ refUpdates, gh, mode: 'enforce' });
	assert.equal(enforceRes.allow, false);
	assert.equal(enforceRes.ghCalls, 2);
});

// why: catches regression in ci-push-guard shadow emitter writes pure-ASCII <=400B rows with rowSha256 and rejects hardlinks
test('ci-push-guard shadow emitter writes pure-ASCII <=400B rows with rowSha256 and rejects hardlinks', () => {
	assert.equal(typeof ciPushGuard.emitCiPushGuardShadow, 'function', 'ci-push-guard.mjs exports emitCiPushGuardShadow');
	assert.equal(ciPushGuard.CI_PUSH_GUARD_SHADOW_BASENAME, 'ci-full-matrix-batch-shadow.jsonl');

	const dir = kitTemp.makeTemp('u12-ci-push-shadow-');
	const logFile = path.join(dir, 'ci-full-matrix-batch-shadow.jsonl');
	const res = ciPushGuard.emitCiPushGuardShadow({
		mode: 'shadow',
		allow: true,
		wouldBlock: true,
		warn: true,
		ghCalls: 2,
		ok: true,
		canary: false,
		hookFault: false,
		evRef: 'forbidden',
		probe: 'live_gh_authoritative_ready_and_draft_overrides_stale_provisional',
	}, { filePath: logFile });
	assert.equal(res.ok, true);
	assert.equal(res.hookFault, false);

	const raw = fs.readFileSync(logFile, 'utf8').trim();
	assert.ok(Buffer.byteLength(raw, 'utf8') <= 400);
	assert.match(raw, /^[\x20-\x7e]+$/);
	const row = JSON.parse(raw);
	assert.equal(row.wouldBlock, true);
	assert.equal(row.ok, true);
	assert.match(row.rowSha256, /^[0-9a-f]{64}$/);
	assert.equal('evRef' in row, false);

	const link = path.join(dir, 'hardlink.jsonl');
	fs.linkSync(logFile, link);
	const bad = ciPushGuard.emitCiPushGuardShadow({ ok: true }, { filePath: link });
	assert.equal(bad.ok, false);
	assert.equal(bad.hookFault, true);

	const prev = process.env.KIT_CI_PUSH_SHADOW_PATH;
	delete process.env.KIT_CI_PUSH_SHADOW_PATH;
	try {
		const iso = ciPushGuard.emitCiPushGuardShadow({ ok: true });
		assert.equal(iso.skipped, true);
	} finally {
		if (prev !== undefined) process.env.KIT_CI_PUSH_SHADOW_PATH = prev;
	}
});

// why: catches the guard's verdict seam drifting: shadow must warn and allow, enforce must hold, and the row the hook emits from that verdict must say so
test('evaluatePushGuard verdicts feed the shadow row: shadow warns and allows, enforce holds, idle and failed gh never hold', () => {
	const refUpdates = [{ lref: 'refs/heads/feat/test', lsha: SHA_A, rref: 'refs/heads/feat/test', rsha: SHA_B }];
	const prList = JSON.stringify([{ number: 42, state: 'OPEN', isDraft: false, headRefName: 'feat/test' }]);
	const ghWith = (runs) => (args) => (args[0] === 'pr' ? { status: 0, stdout: prList, stderr: '' } : { status: 0, stdout: JSON.stringify(runs), stderr: '' });
	const running = ghWith([{ databaseId: 1, status: 'in_progress', conclusion: null }, { databaseId: 2, status: 'completed', conclusion: 'success' }]);

	const shadow = ciPushGuard.evaluatePushGuard({ refUpdates, gh: running, mode: 'shadow' });
	assert.deepEqual([shadow.allow, shadow.warn, shadow.ghCalls, shadow.agentBypassBlocked], [true, true, 2, false]);
	assert.match(shadow.reason, /^shadow: PR 42: 1 CI run\(s\) still running on b{12}/);

	const enforce = ciPushGuard.evaluatePushGuard({ refUpdates, gh: running, mode: 'enforce' });
	assert.deepEqual([enforce.allow, enforce.warn], [false, false]);
	assert.doesNotMatch(enforce.reason, /^shadow:/);
	const unset = ciPushGuard.evaluatePushGuard({ refUpdates, gh: running });
	assert.equal(unset.allow, false, 'no mode means enforce');

	const idle = ciPushGuard.evaluatePushGuard({ refUpdates, gh: ghWith([{ databaseId: 1, status: 'completed', conclusion: 'success' }]), mode: 'shadow' });
	assert.deepEqual([idle.allow, idle.warn, idle.reason], [true, false, '']);

	const ghDown = ciPushGuard.evaluatePushGuard({ refUpdates, gh: () => ({ status: 1, stdout: '', stderr: 'offline' }), mode: 'enforce' });
	assert.deepEqual([ghDown.allow, ghDown.warn], [true, true], 'gh unreachable: the push goes with a warning');

	const ownerKey = ['KIT', 'OWNER', 'PUSH'].join('_');
	const aiOwnerPush = ciPushGuard.evaluatePushGuard({ refUpdates, gh: running, env: { [ownerKey]: '1', CLAUDECODE: '1' }, isTTY: true, mode: 'shadow' });
	assert.deepEqual([aiOwnerPush.allow, aiOwnerPush.agentBypassBlocked], [false, true], 'an AI shell never uses the owner bypass, even in shadow');

	// The emitted row mirrors the verdict, as the hook maps it.
	assert.equal(typeof ciPushGuard.CI_PUSH_GUARD_SHADOW_BASENAME, 'string');
	assert.equal(typeof ciPushGuard.emitCiPushGuardShadow, 'function');
	const dir = kitTemp.makeTemp('ci-push-seam-');
	const logFile = path.join(dir, ciPushGuard.CI_PUSH_GUARD_SHADOW_BASENAME);
	const emitted = ciPushGuard.emitCiPushGuardShadow({
		mode: 'shadow',
		allow: shadow.allow,
		wouldBlock: !shadow.allow || (shadow.warn && shadow.reason.startsWith('shadow:')),
		warn: shadow.warn,
		ghCalls: shadow.ghCalls,
		agentBypassBlocked: shadow.agentBypassBlocked,
		ok: true,
		canary: false,
		hookFault: false,
	}, { filePath: logFile });
	assert.equal(emitted.ok, true);
	const row = JSON.parse(fs.readFileSync(logFile, 'utf8').trim());
	assert.deepEqual([row.mode, row.allow, row.wouldBlock, row.warn, row.ghCalls], ['shadow', true, true, true, 2]);
	assert.equal('agentBypassBlocked' in row, false, 'only a blocked bypass is recorded');
});
