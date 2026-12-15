// Warm-lane controller (L1): <=4 lanes, all-or-none file locks, race-free mkdir/write-temp-link lock with UUID,
// creation grace window, disk epoch counter, P1..P3 forced-timing interleaving, S3 Interface-Freeze flush/fail-closed/
// fresh-Checker re-review, signed single-use rotateCapsule receipt <=4096B bound to oldAgentId, commit-msg verifier,
// and fail-closed evt-0401-rollback.json latch.
import { test } from './harness.mjs';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { spawnSync } from 'node:child_process';
import kitTemp from '../project/.claude/kit-temp.cjs';

kitTemp.sessionRoot();
const MOD = path.resolve('user/kit-tools/lane-ctl.mjs');

function makeGitRepo(prefix = 'lane-ctl-') {
	const dir = kitTemp.makeTemp(prefix);
	const g = (...a) => spawnSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.com', '-c', 'commit.gpgsign=false', ...a], { cwd: dir, encoding: 'utf8' });
	assert.equal(g('init', '-q', '-b', 'main').status, 0);
	fs.writeFileSync(path.join(dir, 'README.md'), 'init\n');
	assert.equal(g('add', '.').status, 0);
	assert.equal(g('commit', '-q', '-m', 'chore: init').status, 0);
	const common = g('rev-parse', '--path-format=absolute', '--git-common-dir').stdout.trim();
	return { dir, common, g };
}

// why: catches lane-ctl allowing >4 active lanes, >1 lookahead, or partial file locks on conflicting lanes
test('lane-ctl enforces <=4 active lanes, <=1 lookahead, all-or-none file locks, and monotonic disk epoch', async () => {
	assert.equal(fs.existsSync(MOD), true, 'user/kit-tools/lane-ctl.mjs must exist');
	const mod = await import(pathToFileURL(MOD).href);
	assert.equal(typeof mod.openLane, 'function', 'lane-ctl.mjs must export openLane');
	assert.equal(typeof mod.closeLane, 'function', 'lane-ctl.mjs must export closeLane');
	assert.equal(typeof mod.readLaneState, 'function', 'lane-ctl.mjs must export readLaneState');

	const { dir, common } = makeGitRepo('lane-cap-');
	const pinA = crypto.createHash('sha256').update('iface-a').digest('hex');

	const r1 = mod.openLane(common, { lane: 'L1', worktree: path.join(dir, 'wt1'), role: 'builder', files: ['src/a.js', 'src/b.js'], lookahead: 0 });
	assert.equal(r1.ok, true, JSON.stringify(r1));
	const ep1 = r1.epoch;
	assert.ok(Number.isInteger(ep1) && ep1 >= 1, `epoch must be positive integer, got ${ep1}`);

	// Conflicting all-or-none lock: src/c.js is free but src/b.js is held by L1 -> neither file may be locked.
	const conflict = mod.openLane(common, { lane: 'L2', worktree: path.join(dir, 'wt2'), role: 'builder', files: ['src/c.js', 'src/b.js'], lookahead: 0 });
	assert.equal(conflict.ok, false, 'overlapping file lock must fail closed');
	assert.equal(conflict.reason, 'file_lock_conflict');
	const afterConflict = mod.readLaneState(common);
	assert.equal(afterConflict.locks['src/c.js'], undefined, 'all-or-none lock must not partially lock src/c.js');
	assert.equal(afterConflict.locks['src/b.js'], 'L1', 'L1 must keep ownership of src/b.js');

	// Lookahead > 1 refused.
	const badAhead = mod.openLane(common, { lane: 'L2', worktree: path.join(dir, 'wt2'), role: 'tester', files: ['tests/c.test.mjs'], lookahead: 2, deps: ['ifaceA'], pinnedInterfaces: { ifaceA: pinA } });
	assert.equal(badAhead.ok, false, 'lookahead > 1 must be denied');

	// Open lanes L2, L3, L4 up to max 4; L5 must be denied.
	assert.equal(mod.openLane(common, { lane: 'L2', worktree: path.join(dir, 'wt2'), role: 'tester', files: ['tests/c.test.mjs'], lookahead: 1, deps: ['ifaceA'], pinnedInterfaces: { ifaceA: pinA } }).ok, true);
	assert.equal(mod.openLane(common, { lane: 'L3', worktree: path.join(dir, 'wt3'), role: 'builder', files: ['src/d.js'], lookahead: 0 }).ok, true);
	const r4 = mod.openLane(common, { lane: 'L4', worktree: path.join(dir, 'wt4'), role: 'builder', files: ['src/e.js'], lookahead: 0 });
	assert.equal(r4.ok, true, JSON.stringify(r4));
	assert.ok(r4.epoch > ep1, 'disk epoch must increase monotonically');

	const r5 = mod.openLane(common, { lane: 'L5', worktree: path.join(dir, 'wt5'), role: 'builder', files: ['src/f.js'], lookahead: 0 });
	assert.equal(r5.ok, false, '5th active lane must be denied (<=4 lanes)');

	// Closing L1 releases its locks and opens a slot.
	const closed = mod.closeLane(common, { lane: 'L1' });
	assert.equal(closed.ok, true, JSON.stringify(closed));
	assert.equal(mod.readLaneState(common).locks['src/a.js'], undefined);
	assert.equal(mod.openLane(common, { lane: 'L5', worktree: path.join(dir, 'wt5'), role: 'builder', files: ['src/a.js'], lookahead: 0 }).ok, true);
});

// why: catches race bugs P1 dual-acquirer exclusion, P2 creation grace window theft, and P3 delayed ABA unlock in lane-ctl lock
test('lane-ctl P1..P3 forced-timing interleaving proves race-free lock, creation grace window, and UUID-verified release', async () => {
	assert.equal(fs.existsSync(MOD), true, 'user/kit-tools/lane-ctl.mjs must exist');
	const mod = await import(pathToFileURL(MOD).href);
	assert.equal(typeof mod.acquireLaneLock, 'function', 'lane-ctl.mjs must export acquireLaneLock');
	assert.equal(typeof mod.withLaneLock, 'function', 'lane-ctl.mjs must export withLaneLock');

	const { common } = makeGitRepo('lane-p123-');

	// P1: forced-timing dual-acquirer interleaving where B runs between A's temp write and linkSync.
	let bWin = null;
	let aWin = null;
	let aFailed = null;
	try {
		aWin = mod.acquireLaneLock(common, {
			waitMs: 50,
			hooks: {
				beforeLink() {
					bWin = mod.acquireLaneLock(common, { waitMs: 50 });
				},
			},
		});
	} catch (e) {
		aFailed = e;
	}
	assert.ok(bWin && typeof bWin.uuid === 'string' && bWin.uuid.length >= 16, 'P1: B must acquire lock cleanly during interleaving');
	assert.equal(aWin, null, 'P1: A must not also hold lock while B holds it');
	assert.ok(aFailed && aFailed.code === 'LANE_LOCK_HELD', `P1: A must fail with LANE_LOCK_HELD, got ${aFailed && aFailed.code}`);
	assert.equal(bWin.release().released, true, 'P1: B releases cleanly');

	// P2: creation grace window prevents stealing a newly created lock even if staleMs is tiny and holder PID is dead.
	const t0 = 1_750_000_000_000;
	const lockA = mod.acquireLaneLock(common, { now: () => t0, graceMs: 1500, staleMs: 100, pid: 999999 });
	let stoleDuringGrace = false;
	try {
		const stolen = mod.acquireLaneLock(common, { now: () => t0 + 800, graceMs: 1500, staleMs: 100, waitMs: 0 });
		stoleDuringGrace = Boolean(stolen);
		if (stolen) stolen.release();
	} catch (e) {
		assert.equal(e.code, 'LANE_LOCK_HELD');
	}
	assert.equal(stoleDuringGrace, false, 'P2: peer must not steal lock inside creation grace window');

	// Once past grace window + stale threshold, peer B safely reclaims.
	const lockB = mod.acquireLaneLock(common, { now: () => t0 + 2500, graceMs: 1500, staleMs: 100, waitMs: 50 });
	assert.ok(lockB && lockB.uuid !== lockA.uuid, 'P2: peer B acquires new UUID after grace window expires');

	// P3: ABA delayed release by A must verify UUID and NEVER unlink B's active lock.
	const relA = lockA.release();
	assert.equal(relA.released, false, 'P3: stale holder A must not release B lock');
	assert.equal(relA.code, 'LANE_LOCK_FENCE_LOST', `P3: expected LANE_LOCK_FENCE_LOST, got ${JSON.stringify(relA)}`);
	assert.equal(fs.existsSync(lockB.lockPath), true, 'P3: B lock file must remain intact on disk');
	assert.equal(lockB.release().released, true, 'P3: B still owns and releases its own lock');
});

// why: catches S3 Interface-Freeze permitting unpinned lookahead or failing to flush, fail closed, and require fresh Checker review on interface mutation
test('lane-ctl S3 Interface-Freeze blocks unpinned lookahead and flushes fail-closed requiring fresh Checker review on mutation', async () => {
	assert.equal(fs.existsSync(MOD), true, 'user/kit-tools/lane-ctl.mjs must exist');
	const mod = await import(pathToFileURL(MOD).href);
	assert.equal(typeof mod.checkInterfaceFreeze, 'function', 'lane-ctl.mjs must export checkInterfaceFreeze');
	assert.equal(typeof mod.recordFreshCheckerReview, 'function', 'lane-ctl.mjs must export recordFreshCheckerReview');

	const { dir, common } = makeGitRepo('lane-s3-');
	const wt = path.join(dir, 'wt-tester');
	fs.mkdirSync(wt, { recursive: true });

	// Unpinned dependency holds lookahead.
	const unpinned = mod.openLane(common, {
		lane: 'L1',
		worktree: wt,
		role: 'tester',
		files: ['tests/s3.test.mjs'],
		lookahead: 1,
		deps: ['kit.config.json'],
		pinnedInterfaces: {},
	});
	assert.equal(unpinned.ok, false, 'unpinned S3 dependency must block lookahead');
	assert.equal(unpinned.reason, 's3_unpinned_dep');

	// Pinned dependency allows lookahead=1.
	const shaV1 = crypto.createHash('sha256').update('v1').digest('hex');
	const shaV2 = crypto.createHash('sha256').update('v2').digest('hex');
	const pinned = mod.openLane(common, {
		lane: 'L1',
		worktree: wt,
		role: 'tester',
		files: ['tests/s3.test.mjs'],
		lookahead: 1,
		deps: ['kit.config.json'],
		pinnedInterfaces: { 'kit.config.json': shaV1 },
	});
	assert.equal(pinned.ok, true, JSON.stringify(pinned));

	// Unchanged interface stays clean.
	const clean = mod.checkInterfaceFreeze(common, { lane: 'L1', currentInterfaces: { 'kit.config.json': shaV1 } });
	assert.equal(clean.ok, true);
	assert.equal(clean.flushed, false);
	assert.equal(clean.freshCheckerRequired, false);

	// Interface mutation flushes lookahead, fails closed, and requires fresh Checker review.
	const mutated = mod.checkInterfaceFreeze(common, { lane: 'L1', currentInterfaces: { 'kit.config.json': shaV2 } });
	assert.equal(mutated.ok, false, 'interface change must fail closed');
	assert.equal(mutated.flushed, true, 'interface change must flush lookahead');
	assert.equal(mutated.failClosed, true);
	assert.equal(mutated.freshCheckerRequired, true);
	assert.deepEqual(mutated.changedKeys, ['kit.config.json']);

	const stateAfterFlush = mod.readLaneState(common);
	assert.equal(stateAfterFlush.lanes.L1.lookahead, 0);
	assert.equal(stateAfterFlush.lanes.L1.status, 'flushed');
	assert.equal(stateAfterFlush.lanes.L1.freshCheckerRequired, true);
	assert.ok(stateAfterFlush.flushHistory.length >= 1, 'flushHistory must record S3 flush');

	// Fresh Checker review clears the gate; reusing the same checker ID on a subsequent flush is refused.
	const rev = mod.recordFreshCheckerReview(common, { lane: 'L1', checkerAgentId: 'chk-fresh-1', commitSha: 'a'.repeat(40) });
	assert.equal(rev.ok, true, JSON.stringify(rev));
	assert.equal(mod.readLaneState(common).lanes.L1.freshCheckerRequired, false);

	// Re-using the same checkerAgentId after another review request must be rejected.
	const reuseChk = mod.recordFreshCheckerReview(common, { lane: 'L1', checkerAgentId: 'chk-fresh-1', commitSha: 'b'.repeat(40) });
	assert.equal(reuseChk.ok, false, 'stale checker agent ID must be rejected as non-fresh');
});

// why: catches rotateCapsule accepting >4096B capsules, checker rollovers, wrong oldAgentId, tampered HMAC, or replayed single-use receipts
test('lane-ctl signed single-use rotateCapsule enforces <=4096B ASCII, oldAgentId binding, Checker ban, and single-use consumption', async () => {
	assert.equal(fs.existsSync(MOD), true, 'user/kit-tools/lane-ctl.mjs must exist');
	const mod = await import(pathToFileURL(MOD).href);
	assert.equal(typeof mod.issueRotateCapsule, 'function');
	assert.equal(typeof mod.verifyAndConsumeRotateCapsule, 'function');

	const { dir, common } = makeGitRepo('lane-cap-rcpt-');
	const secret = Buffer.from('0123456789abcdef0123456789abcdef', 'utf8');
	assert.equal(mod.openLane(common, { lane: 'L1', worktree: path.join(dir, 'wt1'), role: 'builder', files: ['src/x.js'] }).ok, true);

	// Checker zero-rollover ban.
	const chk = mod.issueRotateCapsule(common, { lane: 'L1', role: 'checker', oldAgentId: 'agent-c1', capsule: 'summary', secret });
	assert.equal(chk.ok, false, 'checker cannot be issued a rotateCapsule');

	// Oversize > 4096 B denied.
	const big = mod.issueRotateCapsule(common, { lane: 'L1', role: 'builder', oldAgentId: 'agent-b1', capsule: 'x'.repeat(4097), secret });
	assert.equal(big.ok, false, 'capsule > 4096 B must be denied');

	// Non-ASCII denied.
	const nonAscii = mod.issueRotateCapsule(common, { lane: 'L1', role: 'builder', oldAgentId: 'agent-b1', capsule: 'bad-\u00e9', secret });
	assert.equal(nonAscii.ok, false, 'non-ASCII capsule must be denied');

	// Valid receipt issued.
	const issued = mod.issueRotateCapsule(common, { lane: 'L1', role: 'builder', oldAgentId: 'agent-b1', capsule: 'unit=U3;done=tests;next=impl', secret });
	assert.equal(issued.ok, true, JSON.stringify(issued));
	assert.equal(issued.receipt.oldAgentId, 'agent-b1');

	// Wrong oldAgentId denied.
	const wrongAgent = mod.verifyAndConsumeRotateCapsule(common, { receipt: issued.receipt, expectedOldAgentId: 'agent-other', lane: 'L1', role: 'builder', secret });
	assert.equal(wrongAgent.ok, false, 'wrong oldAgentId must be denied');

	// Tampered HMAC denied.
	const tampered = mod.verifyAndConsumeRotateCapsule(common, { receipt: { ...issued.receipt, hmac: '0'.repeat(64) }, expectedOldAgentId: 'agent-b1', lane: 'L1', role: 'builder', secret });
	assert.equal(tampered.ok, false, 'tampered HMAC must be denied');

	// First valid consumption succeeds.
	const ok = mod.verifyAndConsumeRotateCapsule(common, { receipt: issued.receipt, expectedOldAgentId: 'agent-b1', lane: 'L1', role: 'builder', secret });
	assert.equal(ok.ok, true, JSON.stringify(ok));

	// Second consumption (replay) MUST be denied.
	const replay = mod.verifyAndConsumeRotateCapsule(common, { receipt: issued.receipt, expectedOldAgentId: 'agent-b1', lane: 'L1', role: 'builder', secret });
	assert.equal(replay.ok, false, 'replayed rotateCapsule receipt must be denied');
	assert.equal(replay.reason, 'reused_receipt');
});

// why: catches evt-0401-rollback.json symlink/corrupt/oversize/non-ASCII latches failing open, or commit-msg verifier missing flushed/stale-epoch blocks
test('lane-ctl evt-0401-rollback.json fails closed on symlink/corrupt/oversize/non-ASCII and commit-msg verifies lane state', async () => {
	assert.equal(fs.existsSync(MOD), true, 'user/kit-tools/lane-ctl.mjs must exist');
	const mod = await import(pathToFileURL(MOD).href);
	assert.equal(typeof mod.readRollbackLatch, 'function');
	assert.equal(typeof mod.tripRollbackLatch, 'function');
	assert.equal(typeof mod.resetRollbackLatch, 'function');
	assert.equal(typeof mod.verifyCommitMsg, 'function');

	const { dir, common, g } = makeGitRepo('lane-rb-');
	const latchPath = path.join(common, 'evt-0401-rollback.json');

	// Absent latch -> inactive.
	assert.equal(mod.readRollbackLatch(common).active, false);

	// Corrupt JSON -> fail-closed active.
	fs.writeFileSync(latchPath, '{not json');
	assert.equal(mod.readRollbackLatch(common).active, true);

	// Oversize > 4096 B -> fail-closed active.
	fs.writeFileSync(latchPath, JSON.stringify({ active: false, reason: 'x'.repeat(4200), at: new Date().toISOString() }));
	assert.equal(mod.readRollbackLatch(common).active, true);

	// Non-ASCII -> fail-closed active.
	fs.writeFileSync(latchPath, JSON.stringify({ active: false, reason: 'bad-\u00e9', at: new Date().toISOString() }));
	assert.equal(mod.readRollbackLatch(common).active, true);

	// Symlink latch -> fail-closed with exitCode=2, hookFault=true.
	fs.rmSync(latchPath, { force: true });
	const decoy = path.join(dir, 'decoy.json');
	fs.writeFileSync(decoy, JSON.stringify({ active: false }));
	let linked = true;
	try { fs.symlinkSync(decoy, latchPath); } catch { linked = false; }
	if (linked) {
		const sym = mod.readRollbackLatch(common);
		assert.equal(sym.active, true);
		assert.equal(sym.exitCode, 2);
		assert.equal(sym.hookFault, true);
		fs.rmSync(latchPath, { force: true });
	}

	// Trip + agent-env/non-TTY reset denial + owner TTY reset success.
	assert.equal(mod.tripRollbackLatch({ commonDir: common, reason: 'soak_abort' }).ok, true);
	assert.equal(mod.readRollbackLatch(common).active, true);
	assert.equal(mod.openLane(common, { lane: 'L1', worktree: dir, role: 'builder', files: ['src/a.js'] }).ok, false, 'active rollback reverts warm lanes to cold');
	assert.equal(mod.resetRollbackLatch({ commonDir: common, env: {}, isTTY: false }).ok, false, 'non-TTY reset refused');
	assert.equal(mod.resetRollbackLatch({ commonDir: common, env: { CLAUDECODE: '1' }, isTTY: true }).ok, false, 'agent env reset refused');
	assert.equal(mod.resetRollbackLatch({ commonDir: common, env: {}, isTTY: true }).ok, true, 'owner local TTY reset succeeds');
	assert.equal(mod.readRollbackLatch(common).active, false);

	// commit-msg verifier: blocks when lane is flushed (S3 freshCheckerRequired), passes once cleared.
	const sha1 = crypto.createHash('sha256').update('v1').digest('hex');
	const sha2 = crypto.createHash('sha256').update('v2').digest('hex');
	const opened = mod.openLane(common, { lane: 'L1', worktree: dir, role: 'tester', files: ['tests/x.test.mjs'], lookahead: 1, deps: ['d'], pinnedInterfaces: { d: sha1 } });
	assert.equal(opened.ok, true);
	const listPath = g('rev-parse', '--path-format=absolute', '--git-path', 'kit-unit-files.txt').stdout.trim();
	fs.writeFileSync(listPath, `# lane L1\n# role tester\n# epoch ${opened.epoch}\n# worktree ${dir}\ntests/x.test.mjs\n`);
	const msgFile = path.join(dir, 'COMMIT_MSG');
	fs.writeFileSync(msgFile, 'test: add sample test\n');
	assert.equal(mod.verifyCommitMsg(msgFile, { cwd: dir, commonDir: common }).exitCode, 0, 'clean lane commit-msg passes');

	mod.checkInterfaceFreeze(common, { lane: 'L1', currentInterfaces: { d: sha2 } });
	const blocked = mod.verifyCommitMsg(msgFile, { cwd: dir, commonDir: common });
	assert.equal(blocked.exitCode, 1, `flushed lane commit-msg must block, got ${JSON.stringify(blocked)}`);

	// CLI invocation of commit-msg mode matches.
	const cli = spawnSync(process.execPath, [MOD, 'commit-msg', msgFile], { cwd: dir, encoding: 'utf8' });
	assert.equal(cli.status, 1, `CLI commit-msg must exit 1 on flushed lane: ${cli.stdout}${cli.stderr}`);
});


// why: catches verifies R1 P1 fixes: provisional commit-msg HMAC check, required rotateCapsule bindings + stale-epoch reject, unused receipt cap/supersede, and CLI subcommands
test('lane-ctl enforces provisional two-phase RED HMAC, required rotateCapsule bindings/epoch, receipt cap, and CLI subcommands', async () => {
	assert.ok(fs.existsSync(MOD), 'user/kit-tools/lane-ctl.mjs exists');
	const mod = await import(pathToFileURL(MOD).href);
	const { dir, common, g } = makeGitRepo('lane-r1-fixes-');
	const secret = Buffer.from('abcdef0123456789abcdef0123456789', 'utf8');

	// Unknown lane denied on issueRotateCapsule
	assert.equal(mod.issueRotateCapsule(common, { lane: 'L9', role: 'builder', oldAgentId: 'a1', capsule: 'ok', secret }).reason, 'unknown_lane');

	// Open lane via CLI
	const cliOpen = spawnSync(process.execPath, [MOD, 'open', '--common', common, '--lane', 'L1', '--worktree', dir, '--role', 'builder', '--files', 'src/a.js'], { cwd: dir, encoding: 'utf8' });
	assert.equal(cliOpen.status, 0, cliOpen.stdout + cliOpen.stderr);
	const opened = JSON.parse(cliOpen.stdout.trim());
	assert.equal(opened.ok, true);

	// Superseding same (lane, role, oldAgentId) replaces prior unused receipt; distinct bindings cap at MAX_UNUSED_RECEIPTS (8)
	const r1 = mod.issueRotateCapsule(common, { lane: 'L1', role: 'builder', oldAgentId: 'a1', capsule: 'cap1', secret });
	const r2 = mod.issueRotateCapsule(common, { lane: 'L1', role: 'builder', oldAgentId: 'a1', capsule: 'cap2', secret });
	assert.equal(r1.ok, true);
	assert.equal(r2.ok, true);
	assert.equal(mod.verifyAndConsumeRotateCapsule(common, { receipt: r1.receipt, expectedOldAgentId: 'a1', lane: 'L1', role: 'builder', secret }).reason, 'unknown_receipt');

	// Missing binding args rejected
	assert.equal(mod.verifyAndConsumeRotateCapsule(common, { receipt: r2.receipt, secret }).reason, 'missing_binding_args');

	// Fill up to 8 unused receipts across distinct oldAgentIds, 9th must be denied
	for (let i = 2; i <= 8; i += 1) {
		assert.equal(mod.issueRotateCapsule(common, { lane: 'L1', role: 'builder', oldAgentId: `a${i}`, capsule: `cap${i}`, secret }).ok, true);
	}
	const ninth = mod.issueRotateCapsule(common, { lane: 'L1', role: 'builder', oldAgentId: 'a9', capsule: 'cap9', secret });
	assert.equal(ninth.ok, false);
	assert.equal(ninth.reason, 'unused_receipt_cap_reached');

	// Close & reopen lane bumps epoch -> old receipt rejected with stale_epoch
	const cliClose = spawnSync(process.execPath, [MOD, 'close', '--common', common, '--lane', 'L1'], { cwd: dir, encoding: 'utf8' });
	assert.equal(cliClose.status, 0);
	assert.equal(mod.openLane(common, { lane: 'L1', worktree: dir, role: 'builder', files: ['src/a.js'] }).ok, true);
	assert.equal(mod.verifyAndConsumeRotateCapsule(common, { receipt: r2.receipt, expectedOldAgentId: 'a1', lane: 'L1', role: 'builder', secret }).reason, 'stale_epoch');

	// Provisional lookahead test: commit must fail when kit-two-phase-red.jsonl only has a bogus row
	const sha1 = crypto.createHash('sha256').update('v1').digest('hex');
	assert.equal(mod.closeLane(common, { lane: 'L1' }).ok, true);
	const prov = mod.openLane(common, { lane: 'L1', worktree: dir, role: 'tester', files: ['tests/p.test.mjs'], lookahead: 1, deps: ['d'], pinnedInterfaces: { d: sha1 }, provisional: true });
	assert.equal(prov.ok, true);
	const listPath = g('rev-parse', '--path-format=absolute', '--git-path', 'kit-unit-files.txt').stdout.trim();
	fs.writeFileSync(listPath, `# lane L1\n# role tester\n# epoch ${prov.epoch}\n# worktree ${dir}\ntests/p.test.mjs\n`);
	fs.writeFileSync(path.join(common, 'kit-two-phase-red.jsonl'), '{"kind":"two-phase-red","baseSha":"0000000000000000000000000000000000000000","headSha":"1111111111111111111111111111111111111111","hmac":"0000000000000000000000000000000000000000000000000000000000000000"}\n');
	const msgFile = path.join(dir, 'PROV_MSG');
	fs.writeFileSync(msgFile, 'test: provisional lookahead test\n');
	const badProv = mod.verifyCommitMsg(msgFile, { cwd: dir, commonDir: common, baseSha: 'a'.repeat(40), headSha: 'b'.repeat(40), key: secret });
	assert.equal(badProv.exitCode, 1, 'bogus two-phase RED row must be rejected');
});

// why: catches checkInterfaceFreeze/recordFreshCheckerReview bumping the lane epoch past the unit-lock header, so flush -> review -> commit never unblocks
test('lane-ctl flush -> fresh checker review -> commit unblocks, and cold mode still holds a flushed lane', async () => {
	assert.ok(fs.existsSync(MOD), 'user/kit-tools/lane-ctl.mjs exists');
	const mod = await import(pathToFileURL(MOD).href);
	const { dir, common, g } = makeGitRepo('lane-unblock-');
	const sha1 = crypto.createHash('sha256').update('v1').digest('hex');
	const sha2 = crypto.createHash('sha256').update('v2').digest('hex');
	const msgFile = path.join(dir, 'COMMIT_MSG');
	fs.writeFileSync(msgFile, 'test: add sample test\n');
	const latchPath = path.join(common, 'evt-0401-rollback.json');

	// A checkout with no lane header passes even when the latch is a fault (a folder, not a file).
	fs.mkdirSync(latchPath);
	assert.equal(mod.verifyCommitMsg(msgFile, { cwd: dir, commonDir: common }).exitCode, 0, 'non-lane commit must not be blocked by a latch fault');
	fs.rmSync(latchPath, { recursive: true, force: true });

	const opened = mod.openLane(common, { lane: 'L1', worktree: dir, role: 'tester', files: ['tests/x.test.mjs'], lookahead: 1, deps: ['d'], pinnedInterfaces: { d: sha1 } });
	assert.equal(opened.ok, true, JSON.stringify(opened));
	const listPath = g('rev-parse', '--path-format=absolute', '--git-path', 'kit-unit-files.txt').stdout.trim();
	fs.writeFileSync(listPath, `# lane L1\n# role tester\n# epoch ${opened.epoch}\n# worktree ${dir}\ntests/x.test.mjs\n`);
	assert.equal(mod.verifyCommitMsg(msgFile, { cwd: dir, commonDir: common }).exitCode, 0);

	const flushed = mod.checkInterfaceFreeze(common, { lane: 'L1', currentInterfaces: { d: sha2 } });
	assert.equal(flushed.flushed, true);
	assert.equal(mod.readLaneState(common).lanes.L1.epoch, opened.epoch, 'flush must keep the lane epoch aligned with the unit-lock header');
	assert.equal(mod.verifyCommitMsg(msgFile, { cwd: dir, commonDir: common }).exitCode, 1, 'flushed lane blocks');

	// Cold mode (latch active) does not lift a flushed lane.
	assert.equal(mod.tripRollbackLatch({ commonDir: common, reason: 'soak_abort' }).ok, true);
	const cold = mod.verifyCommitMsg(msgFile, { cwd: dir, commonDir: common });
	assert.equal(cold.exitCode, 1, `cold mode must still hold a flushed lane: ${JSON.stringify(cold)}`);
	assert.equal(mod.resetRollbackLatch({ commonDir: common, env: {}, isTTY: true }).ok, true);

	const rev = mod.recordFreshCheckerReview(common, { lane: 'L1', checkerAgentId: 'chk-fresh-1', commitSha: 'a'.repeat(40) });
	assert.equal(rev.ok, true, JSON.stringify(rev));
	assert.equal(mod.readLaneState(common).lanes.L1.epoch, opened.epoch, 'review must keep the lane epoch aligned');
	const unblocked = mod.verifyCommitMsg(msgFile, { cwd: dir, commonDir: common });
	assert.equal(unblocked.exitCode, 0, `commit must unblock after a fresh checker review: ${JSON.stringify(unblocked)}`);
});

// why: catches verifyAndConsumeRotateCapsule accepting a receipt past RECEIPT_TTL_MS
test('lane-ctl rotateCapsule receipt expires past RECEIPT_TTL_MS', async () => {
	assert.ok(fs.existsSync(MOD), 'user/kit-tools/lane-ctl.mjs exists');
	const mod = await import(pathToFileURL(MOD).href);
	const { dir, common } = makeGitRepo('lane-ttl-');
	const secret = Buffer.from('abcdef0123456789abcdef0123456789', 'utf8');
	assert.equal(mod.openLane(common, { lane: 'L1', worktree: dir, role: 'builder', files: ['src/a.js'] }).ok, true);
	const issued = mod.issueRotateCapsule(common, { lane: 'L1', role: 'builder', oldAgentId: 'a1', capsule: 'cap1', secret });
	assert.equal(issued.ok, true, JSON.stringify(issued));
	const realNow = Date.now;
	const later = realNow() + mod.RECEIPT_TTL_MS + 60000;
	Date.now = () => later;
	let res;
	try {
		res = mod.verifyAndConsumeRotateCapsule(common, { receipt: issued.receipt, expectedOldAgentId: 'a1', lane: 'L1', role: 'builder', secret });
	} finally {
		Date.now = realNow;
	}
	assert.equal(res.ok, false, 'expired receipt must be refused');
	assert.equal(res.reason, 'expired_receipt');
	const fresh = mod.issueRotateCapsule(common, { lane: 'L1', role: 'builder', oldAgentId: 'a2', capsule: 'cap2', secret });
	assert.equal(mod.verifyAndConsumeRotateCapsule(common, { receipt: fresh.receipt, expectedOldAgentId: 'a2', lane: 'L1', role: 'builder', secret }).ok, true, 'a fresh receipt is consumed');
});
