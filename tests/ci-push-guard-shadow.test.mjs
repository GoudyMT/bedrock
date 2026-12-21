import { test } from './harness.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import kitTemp from '../project/.claude/kit-temp.cjs';
import * as ciPushGuard from '../project/.claude/ci-push-guard.mjs';

kitTemp.sessionRoot();

const SHA_A = 'a'.repeat(40);
const SHA_B = 'b'.repeat(40);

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

test('ci-push-guard shadow emitter writes pure-ASCII <=400B rows with rowSha256 and rejects hardlinks', () => {
	if (typeof ciPushGuard.emitCiPushGuardShadow !== 'function') {
		assert.equal(Boolean(process.env.CI), false, 'CI requires Owner-terminal u12 patch applied to project/.claude/ci-push-guard.mjs');
		return;
	}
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
