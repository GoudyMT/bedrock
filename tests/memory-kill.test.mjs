// U2 (EVT-0461 Spoke C): Carbon Kill-Switch (kit-guard/<rec>/memory-kill.json) tests.
import { test } from './harness.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import kitTemp from '../project/.claude/kit-temp.cjs';

kitTemp.sessionRoot();

const MOD = path.resolve('user/kit-tools/memory-kill.mjs');

async function loadKill() {
	assert.ok(fs.existsSync(MOD), 'user/kit-tools/memory-kill.mjs does not exist yet');
	return import(pathToFileURL(MOD).href);
}

const makeDir = () => fs.realpathSync.native(kitTemp.makeTemp('mem-kill-'));

// why: guards rule:security-standards (catches missing kill-switch API exports or banned dependencies)
test('U2 memory-kill.mjs exports Carbon kill-switch API', async () => {
	const mod = await loadKill();
	for (const fn of ['readKillState', 'writeKillState', 'isMemoryKilled', 'runKillCanaryDrill']) {
		assert.equal(typeof mod[fn], 'function', `memory-kill.mjs must export ${fn}`);
	}
	const src = fs.readFileSync(MOD, 'utf8');
	assert.ok(!new RegExp(`node:${'sql'}ite`).test(src), 'memory-kill.mjs must never import node:sqlite');
});

// why: catches broken mode transitions, --soft/--hard/--off flag handling, or epoch rollback acceptance
test('U2 writeKillState and readKillState enforce modes off/soft/hard, --soft/--hard/--off flags, and strictly monotonic epoch', async () => {
	const { readKillState, writeKillState, isMemoryKilled } = await loadKill();
	const dir = makeDir();
	const killPath = path.join(dir, 'memory-kill.json');

	// Missing file & no sentinel -> default off.
	const init = readKillState({ killPath, stopAt: dir });
	assert.equal(init.mode, 'off');
	assert.equal(init.epoch, 0);
	assert.equal(isMemoryKilled({ killPath, stopAt: dir }), false);

	// --soft transition.
	const s1 = writeKillState({ killPath, flag: '--soft', epoch: 1, reason: 'bench spike', stopAt: dir });
	assert.equal(s1.mode, 'soft');
	assert.equal(s1.epoch, 1);
	assert.equal(isMemoryKilled({ killPath, stopAt: dir }), true);

	// Raw file format contract: pure ASCII <= 4096 B with { mode, epoch, reason, at }.
	const raw = fs.readFileSync(killPath, 'utf8');
	assert.ok(/^[\x20-\x7e\r\n]*$/.test(raw), 'memory-kill.json must be pure ASCII');
	assert.ok(Buffer.byteLength(raw, 'utf8') <= 4096, 'memory-kill.json must be <= 4096 B');
	const parsed = JSON.parse(raw);
	assert.equal(parsed.mode, 'soft');
	assert.equal(parsed.epoch, 1);
	assert.equal(parsed.reason, 'bench spike');
	assert.ok(!Number.isNaN(Date.parse(parsed.at)));

	// Same epoch with different mode must fail closed exit 2.
	assert.throws(
		() => writeKillState({ killPath, flag: '--hard', epoch: 1, reason: 'bad transition', stopAt: dir }),
		(err) => err && err.exitCode === 2 && err.hookFault === true,
	);

	// --hard transition with epoch 2.
	const s2 = writeKillState({ killPath, flag: '--hard', epoch: 2, reason: 'security fault', stopAt: dir });
	assert.equal(s2.mode, 'hard');
	assert.equal(s2.epoch, 2);
	assert.equal(isMemoryKilled({ killPath, stopAt: dir }), true);

	// Epoch rollback must fail closed exit 2.
	assert.throws(
		() => writeKillState({ killPath, flag: '--off', epoch: 1, reason: 'rollback attempt', stopAt: dir }),
		(err) => err && err.exitCode === 2 && err.hookFault === true,
	);

	// Valid --off transition with epoch 3.
	const s3 = writeKillState({ killPath, flag: '--off', epoch: 3, reason: 'resolved', stopAt: dir });
	assert.equal(s3.mode, 'off');
	assert.equal(s3.epoch, 3);
	assert.equal(isMemoryKilled({ killPath, stopAt: dir }), false);
});

// why: catches fail-open on oversize, corrupt JSON, hardlink, or deletion while killed-* state
test('U2 readKillState fails closed exitCode=2 on oversize, corrupt JSON, hardlink, and deletion while killed-*', async () => {
	const { readKillState, writeKillState } = await loadKill();
	const dir = makeDir();
	const killPath = path.join(dir, 'memory-kill.json');

	// Oversize > 4096 B.
	fs.writeFileSync(killPath, JSON.stringify({ mode: 'off', epoch: 1, reason: 'x'.repeat(4200), at: new Date().toISOString() }));
	assert.throws(
		() => readKillState({ killPath, stopAt: dir }),
		(err) => err && err.exitCode === 2 && err.hookFault === true,
	);

	// Corrupt JSON.
	fs.writeFileSync(killPath, '{not valid json');
	assert.throws(
		() => readKillState({ killPath, stopAt: dir }),
		(err) => err && err.exitCode === 2 && err.hookFault === true,
	);
	fs.unlinkSync(killPath);

	// Hardlink rejected.
	writeKillState({ killPath, mode: 'soft', epoch: 1, reason: 'drill', stopAt: dir });
	const hl = path.join(dir, 'kill-hl.json');
	fs.linkSync(killPath, hl);
	assert.throws(
		() => readKillState({ killPath, stopAt: dir }),
		(err) => err && err.exitCode === 2 && err.hookFault === true,
	);
	fs.unlinkSync(hl);

	// Deletion while killed-soft MUST fail closed exitCode=2!
	fs.unlinkSync(killPath);
	assert.throws(
		() => readKillState({ killPath, stopAt: dir }),
		(err) => err && err.exitCode === 2 && err.hookFault === true,
	);
});

// why: catches broken Day-1 kill/canary drill or leftover temp state
test('U2 runKillCanaryDrill passes all Day-1 kill-switch checks cleanly', async () => {
	const { runKillCanaryDrill } = await loadKill();
	const drill = runKillCanaryDrill();
	assert.equal(drill.ok, true);
	assert.ok(drill.passed >= 4 && drill.passed === drill.total);
});

// why: catches leaked or tampered memory-canary receipts failing to trip L1 kill switch or honoring env-var bypasses
test('U8 triggerCanaryLeakKill trips L1 kill switch fail-closed on leaked or invalid canary with zero env-var bypass', async () => {
	const cryptoMod = await import('node:crypto');
	const kill = await loadKill();
	assert.equal(typeof kill.triggerCanaryLeakKill, 'function', 'memory-kill.mjs must export triggerCanaryLeakKill');

	const canaryModPath = path.resolve('user/kit-tools/memory-canary.mjs');
	assert.ok(fs.existsSync(canaryModPath), 'user/kit-tools/memory-canary.mjs must exist');
	const canary = await import(pathToFileURL(canaryModPath).href);

	const dir = makeDir();
	const guardDir = path.join(dir, 'kit-guard');
	fs.mkdirSync(guardDir, { recursive: true });
	const keyPath = path.join(guardDir, 'memory-canary.key');
	fs.writeFileSync(keyPath, cryptoMod.randomBytes(32), { mode: 0o600 });

	const killPath = path.join(dir, 'memory-kill.json');
	const headSha = '11223344556677889900aabbccddeeff00112233';
	const injectedHash = cryptoMod.createHash('sha256').update('u8-kill-canary', 'utf8').digest('hex');

	// Clean non-leaked receipt does NOT trigger kill switch.
	const cleanPath = path.join(dir, 'canary-clean.json');
	canary.writeCanaryReceiptFile(cleanPath, {
		canaryId: 'can-kill-clean',
		headSha,
		injectedHash,
		detected: false,
		leaked: false,
		checkedAt: '2026-12-23T17:00:00.000Z',
	}, { keyPath, stopAt: dir });

	const cleanRes = kill.triggerCanaryLeakKill({
		receiptPath: cleanPath,
		expectedHeadSha: headSha,
		keyPath,
		killPath,
		stopAt: dir,
	});
	assert.equal(cleanRes.ok, true);
	assert.equal(cleanRes.triggered, false);
	assert.equal(kill.isMemoryKilled({ killPath, stopAt: dir }), false);

	// Refuses mode 'off' on canary leak trigger.
	assert.throws(
		() => kill.triggerCanaryLeakKill({
			receiptPath: cleanPath,
			expectedHeadSha: headSha,
			keyPath,
			killPath,
			mode: 'off',
			stopAt: dir,
		}),
		(err) => err && err.exitCode === 2 && err.hookFault === true,
	);

	// Leaked canary immediately trips L1 hard kill even when hostile env vars are set.
	const leakedPath = path.join(dir, 'canary-leaked.json');
	canary.writeCanaryReceiptFile(leakedPath, {
		canaryId: 'can-kill-leaked',
		headSha,
		injectedHash,
		detected: true,
		leaked: true,
		checkedAt: '2026-12-23T17:05:00.000Z',
	}, { keyPath, stopAt: dir });

	const prevOverride = process.env.KIT_MEMORY_KILL_OVERRIDE;
	const prevBypass = process.env.MEMORY_CANARY_BYPASS;
	process.env.KIT_MEMORY_KILL_OVERRIDE = '1';
	process.env.MEMORY_CANARY_BYPASS = 'true';
	try {
		const leakRes = kill.triggerCanaryLeakKill({
			receiptPath: leakedPath,
			expectedHeadSha: headSha,
			keyPath,
			killPath,
			stopAt: dir,
		});
		assert.equal(leakRes.ok, false);
		assert.equal(leakRes.triggered, true);
		assert.equal(leakRes.killed, true);
		assert.equal(leakRes.leaked, true);
		assert.equal(leakRes.reason, 'canary_leaked');
		assert.equal(leakRes.killState.mode, 'hard');
		assert.equal(kill.isMemoryKilled({ killPath, stopAt: dir }), true);
		const st = kill.readKillState({ killPath, stopAt: dir });
		assert.equal(st.mode, 'hard');
		assert.equal(st.epoch, 1);
		assert.match(st.reason, /canary-leak/i);
	} finally {
		if (prevOverride === undefined) delete process.env.KIT_MEMORY_KILL_OVERRIDE;
		else process.env.KIT_MEMORY_KILL_OVERRIDE = prevOverride;
		if (prevBypass === undefined) delete process.env.MEMORY_CANARY_BYPASS;
		else process.env.MEMORY_CANARY_BYPASS = prevBypass;
	}

	// Tampered/missing canary receipt also trips kill switch fail-closed on a fresh kill file.
	const killPath2 = path.join(dir, 'memory-kill-2.json');
	const missingRes = kill.triggerCanaryLeakKill({
		receiptPath: path.join(dir, 'absent-canary.json'),
		expectedHeadSha: headSha,
		keyPath,
		killPath: killPath2,
		stopAt: dir,
	});
	assert.equal(missingRes.ok, false);
	assert.equal(missingRes.triggered, true);
	assert.equal(missingRes.killed, true);
	assert.equal(kill.isMemoryKilled({ killPath: killPath2, stopAt: dir }), true);
});
