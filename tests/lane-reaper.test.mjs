// Warm-lane reaper (L5): DEAD_CUT when 0 remaining units, <=9 pings / 40.5m Claude / 5m AGY idle caps,
// >30% 5-unit flush breaker disabling lookahead, Checker zero-rollover cut, and fail-closed evt-0401-rollback.json latch.
import { test } from './harness.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import kitTemp from '../project/.claude/kit-temp.cjs';

kitTemp.sessionRoot();
const MOD = path.resolve('user/kit-tools/lane-reaper.mjs');

// why: catches lane-reaper keeping idle Claude (>40.5m or >9 pings), idle AGY (>5m or >0 pings), zero-remaining workers, or Checkers alive
test('lane-reaper enforces DEAD_CUT, <=9 pings / 40.5m Claude / 5m AGY bounds, and Checker zero-rollover ban', async () => {
	assert.equal(fs.existsSync(MOD), true, 'user/kit-tools/lane-reaper.mjs must exist');
	const mod = await import(pathToFileURL(MOD).href);
	assert.equal(typeof mod.evaluateWorkerReap, 'function', 'lane-reaper.mjs must export evaluateWorkerReap');
	assert.equal(mod.MAX_CLAUDE_PINGS, 9);
	assert.equal(mod.CLAUDE_MAX_IDLE_MS, 40.5 * 60 * 1000);
	assert.equal(mod.AGY_MAX_IDLE_MS, 5 * 60 * 1000);

	// 0 remaining units -> DEAD_CUT (0s/$0).
	const done = mod.evaluateWorkerReap({ provider: 'claude', role: 'builder', remainingInLaneRoleUnits: 0, idleMs: 1000, pingsSent: 0 });
	assert.equal(done.action, 'DEAD_CUT');
	assert.equal(done.durationMs, 0);
	assert.equal(done.costUsd, 0);

	// Checker -> DEAD_CUT regardless of remaining units.
	const chk = mod.evaluateWorkerReap({ provider: 'claude', role: 'checker', remainingInLaneRoleUnits: 3, idleMs: 0, pingsSent: 0 });
	assert.equal(chk.action, 'DEAD_CUT');

	// Claude within <=9 pings and <=40.5m stays alive; >9 pings or >40.5m cuts.
	const cOk = mod.evaluateWorkerReap({ provider: 'claude', role: 'builder', remainingInLaneRoleUnits: 2, idleMs: 40.5 * 60 * 1000, pingsSent: 9 });
	assert.equal(cOk.action, 'KEEP_ALIVE');
	assert.equal(cOk.canPing, false, 'at 9 pings sent, no 10th ping allowed');

	const cCanPing = mod.evaluateWorkerReap({ provider: 'claude', role: 'builder', remainingInLaneRoleUnits: 2, idleMs: 10 * 60 * 1000, pingsSent: 8 });
	assert.equal(cCanPing.action, 'KEEP_ALIVE');
	assert.equal(cCanPing.canPing, true);

	const cOverPing = mod.evaluateWorkerReap({ provider: 'claude', role: 'builder', remainingInLaneRoleUnits: 2, idleMs: 10 * 60 * 1000, pingsSent: 10 });
	assert.equal(cOverPing.action, 'DEAD_CUT');

	const cOverIdle = mod.evaluateWorkerReap({ provider: 'claude', role: 'builder', remainingInLaneRoleUnits: 2, idleMs: 40.5 * 60 * 1000 + 1, pingsSent: 2 });
	assert.equal(cOverIdle.action, 'DEAD_CUT');

	// AGY: <=5m with 0 pings alive; >5m or any ping -> DEAD_CUT.
	const aOk = mod.evaluateWorkerReap({ provider: 'agy', role: 'tester', remainingInLaneRoleUnits: 1, idleMs: 5 * 60 * 1000, pingsSent: 0 });
	assert.equal(aOk.action, 'KEEP_ALIVE');
	assert.equal(aOk.canPing, false);

	const aOverIdle = mod.evaluateWorkerReap({ provider: 'agy', role: 'tester', remainingInLaneRoleUnits: 1, idleMs: 5 * 60 * 1000 + 1, pingsSent: 0 });
	assert.equal(aOverIdle.action, 'DEAD_CUT');

	const aPinged = mod.evaluateWorkerReap({ provider: 'agy', role: 'tester', remainingInLaneRoleUnits: 1, idleMs: 60 * 1000, pingsSent: 1 });
	assert.equal(aPinged.action, 'DEAD_CUT');
});

// why: catches 5-unit flush breaker failing to trip above 30% flush rate or tripping falsely at <=30%, or ignoring evt-0401-rollback.json
test('lane-reaper trips >30% 5-unit flush breaker, trips cold on capsuleDrop, and honors fail-closed evt-0401-rollback.json', async () => {
	assert.equal(fs.existsSync(MOD), true, 'user/kit-tools/lane-reaper.mjs must exist');
	const mod = await import(pathToFileURL(MOD).href);
	assert.equal(typeof mod.evaluateFlushBreaker, 'function', 'lane-reaper.mjs must export evaluateFlushBreaker');
	assert.equal(typeof mod.reapSession, 'function', 'lane-reaper.mjs must export reapSession');

	// 1 of 5 flushed = 20% <= 30% -> does NOT trip.
	const ok5 = mod.evaluateFlushBreaker([
		{ unit: 'U1', flushed: false },
		{ unit: 'U2', flushed: true },
		{ unit: 'U3', flushed: false },
		{ unit: 'U4', flushed: false },
		{ unit: 'U5', flushed: false },
	]);
	assert.equal(ok5.tripped, false);
	assert.equal(ok5.lookaheadEnabled, true);
	assert.ok(Math.abs(ok5.flushRate - 0.2) < 1e-9);

	// 2 of 5 flushed = 40% > 30% -> trips and disables lookahead.
	const trip5 = mod.evaluateFlushBreaker([
		{ unit: 'U1', flushed: false },
		{ unit: 'U2', flushed: true },
		{ unit: 'U3', flushed: false },
		{ unit: 'U4', flushed: true },
		{ unit: 'U5', flushed: false },
	]);
	assert.equal(trip5.tripped, true);
	assert.equal(trip5.lookaheadEnabled, false);
	assert.ok(Math.abs(trip5.flushRate - 0.4) < 1e-9);

	// capsuleDrop > 0 forces cold mode.
	const dropped = mod.evaluateFlushBreaker([{ unit: 'U1', flushed: false }], { capsuleDrop: 1 });
	assert.equal(dropped.tripped, true);
	assert.equal(dropped.coldMode, true);
	assert.equal(dropped.lookaheadEnabled, false);

	// Rollback latch <common>/evt-0401-rollback.json forces DEAD_CUT across session.
	const common = kitTemp.makeTemp('reaper-common-');
	fs.writeFileSync(path.join(common, 'evt-0401-rollback.json'), JSON.stringify({ active: true, reason: 'manual', at: new Date().toISOString() }) + '\n');
	const sess = mod.reapSession({
		commonDir: common,
		workers: [{ id: 'w1', provider: 'claude', role: 'builder', remainingInLaneRoleUnits: 2, idleMs: 1000, pingsSent: 0 }],
		history: [{ unit: 'U1', flushed: false }],
	});
	assert.equal(sess.rollbackActive, true);
	assert.equal(sess.decisions[0].action, 'DEAD_CUT');
	assert.equal(sess.decisions[0].coldMode, true);

	// Symlink latch fails closed with exitCode=2, hookFault=true.
	const symDir = kitTemp.makeTemp('reaper-sym-');
	const decoy = path.join(symDir, 'decoy.json');
	fs.writeFileSync(decoy, JSON.stringify({ active: false }));
	const symLatch = path.join(symDir, 'evt-0401-rollback.json');
	let linked = true;
	try { fs.symlinkSync(decoy, symLatch); } catch { linked = false; }
	if (linked) {
		const res = mod.evaluateWorkerReap({ provider: 'claude', role: 'builder', remainingInLaneRoleUnits: 2, idleMs: 1000, pingsSent: 0, commonDir: symDir });
		assert.equal(res.action, 'DEAD_CUT');
		assert.equal(res.exitCode, 2);
		assert.equal(res.hookFault, true);
	}
});
