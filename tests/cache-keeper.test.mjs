// Unified Golden Line Cache Keeper tests (C3 keeper states, fork-session ping cap, shadow ladder, rollback latch, kit.config.json).
import { test } from './harness.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import kitTemp from '../project/.claude/kit-temp.cjs';

kitTemp.sessionRoot();

const MOD = path.resolve('user/kit-tools/cache-keeper.mjs');
const CONFIG_PATH = path.resolve('kit.config.json');
const LATCH_NAME = 'g8-golden-rollback.json';

async function load(names = []) {
	assert.ok(fs.existsSync(MOD), 'user/kit-tools/cache-keeper.mjs does not exist yet');
	const m = await import(pathToFileURL(MOD).href);
	for (const n of names) assert.notEqual(m[n], undefined, `cache-keeper.mjs must export ${n}`);
	return m;
}

const commonDir = () => fs.realpathSync.native(kitTemp.makeTemp('cache-keeper-'));

function plantLink(dir, at) {
	const target = path.join(dir, 'link-target');
	if (process.platform === 'win32') fs.mkdirSync(target);
	else fs.writeFileSync(target, 'precious');
	try {
		fs.symlinkSync(target, at, process.platform === 'win32' ? 'junction' : 'file');
	} catch (e) {
		if (e.code === 'EPERM' || e.code === 'EACCES') return null;
		throw e;
	}
	return target;
}

// why: catches wrong shadow-ladder context caps or broken C200K-to-C1M routing in cache-keeper
test('shadow ladder defines 200/250K caps, CDX <= 200K damping-dependent, and C200K -> C1M routing', async () => {
	const m = await load(['SHADOW_LADDER', 'ROLLBACK_TARGETS', 'resolveFamilyPolicy']);

	const c1m = m.resolveFamilyPolicy('C1M');
	assert.equal(c1m.softCap, 200000);
	assert.equal(c1m.hardCap, 250000);
	assert.equal(c1m.promptCacheTtl, '5m');
	assert.equal(c1m.keeperEnabled, true);

	const acp = m.resolveFamilyPolicy('ACP');
	assert.equal(acp.softCap, 200000);
	assert.equal(acp.hardCap, 250000);

	const gapi = m.resolveFamilyPolicy('GAPI');
	assert.equal(gapi.softCap, 200000);
	assert.equal(gapi.hardCap, 250000);
	assert.equal(gapi.maxPass, 350000);

	const cdx = m.resolveFamilyPolicy('CDX');
	assert.ok(cdx.hardCap <= 200000);
	assert.equal(cdx.dampingDependent, true);

	const c200 = m.resolveFamilyPolicy('C200K');
	assert.equal(c200.routeTo, 'C1M');
	assert.equal(c200.noPassingCap, true);
	assert.equal(c200.softCap, 200000);
	assert.equal(c200.hardCap, 250000);
});

// why: catches wrong C3 keeper state horizons, active-burst pings, or unzeroed DEAD_CUT buffers
test('C3 keeper states: CHILD_OR_CI 2h, DIRTY_WORKDAY 0.85*BE, ACTIVE_BURST 0p, DEAD_CUT 0s/$0 with Uint8Array.fill(0)', async () => {
	const m = await load(['CacheKeeper', 'KEEPER_STATES', 'CHILD_OR_CI_TTL_MS', 'DIRTY_WORKDAY_FACTOR']);
	assert.equal(m.CHILD_OR_CI_TTL_MS, 2 * 60 * 60 * 1000);
	assert.equal(m.DIRTY_WORKDAY_FACTOR, 0.85);

	const keeper = new m.CacheKeeper({ sessionId: 'sess-1', family: 'C1M', bufferBytes: 64 });

	// CHILD_OR_CI -> 2h horizon
	const ci = keeper.classifyState({ isChildOrCi: true });
	assert.equal(ci.state, m.KEEPER_STATES.CHILD_OR_CI);
	assert.equal(ci.horizonMs, 2 * 60 * 60 * 1000);

	// DIRTY_WORKDAY -> 0.85 * BE
	const dirty = keeper.classifyState({ isDirtyWorkday: true, breakEvenMs: 60 * 60 * 1000 });
	assert.equal(dirty.state, m.KEEPER_STATES.DIRTY_WORKDAY);
	assert.equal(dirty.horizonMs, Math.round(0.85 * 60 * 60 * 1000));

	// ACTIVE_BURST -> 0 pings
	const burst = keeper.classifyState({ isActiveBurst: true });
	assert.equal(burst.state, m.KEEPER_STATES.ACTIVE_BURST);
	const burstPlan = keeper.planPing({ nowMs: 1000000, state: burst.state });
	assert.equal(burstPlan.allow, false);
	assert.equal(burstPlan.pings, 0);

	// DEAD_CUT -> 0s / $0 and zeroes Uint8Array buffer
	keeper.buffer.fill(0x5a);
	assert.equal(keeper.buffer[0], 0x5a);
	const cut = keeper.deadCut();
	assert.equal(cut.state, m.KEEPER_STATES.DEAD_CUT);
	assert.equal(cut.durationMs, 0);
	assert.equal(cut.costUsd, 0);
	assert.equal(cut.bufferZeroed, true);
	assert.ok(keeper.buffer.every((b) => b === 0), 'DEAD_CUT must zero Uint8Array buffer with fill(0)');
});

// why: catches KEY_WAKE accepting missing snapshots or measuring cache TTL from shutoffMs instead of lastCacheWarmMs
test('KEY_WAKE refuses missing snapshot and measures >5m from lastCacheWarmMs (not shutoffMs)', async () => {
	const m = await load(['CacheKeeper', 'CACHE_TTL_MS']);
	assert.equal(m.CACHE_TTL_MS, 5 * 60 * 1000);
	const keeper = new m.CacheKeeper({ sessionId: 'sess-wake', family: 'C1M' });

	const missing = keeper.keyWake({ snapshot: null, nowMs: 1000000 });
	assert.equal(missing.ok, false);
	assert.equal(missing.reason, 'missing_snapshot');

	// Shutoff was 1m ago, but lastCacheWarmMs was 6m ago -> cold re-cache!
	const now = 1_000_000;
	const cold = keeper.keyWake({
		snapshot: { sessionId: 'sess-wake', lastCacheWarmMs: now - 360_000, shutoffMs: now - 60_000 },
		nowMs: now,
	});
	assert.equal(cold.ok, true);
	assert.equal(cold.coldReCache, true);
	assert.equal(cold.writeCostUsd, 1.25);

	// lastCacheWarmMs was 3m ago -> warm resume!
	const warm = keeper.keyWake({
		snapshot: { sessionId: 'sess-wake', lastCacheWarmMs: now - 180_000, shutoffMs: now - 60_000 },
		nowMs: now,
	});
	assert.equal(warm.ok, true);
	assert.equal(warm.coldReCache, false);
	assert.equal(warm.writeCostUsd, 0);
});

// why: catches in-thread keeper pings or runaway ping counts exceeding the 9-ping cap
test('Claude --fork-session ping uses ~50T and enforces <= 9 pings cap', async () => {
	const m = await load(['CacheKeeper', 'MAX_CLAUDE_PINGS', 'PING_ESTIMATED_TOKENS', 'buildForkPingArgs']);
	assert.equal(m.MAX_CLAUDE_PINGS, 9);
	assert.equal(m.PING_ESTIMATED_TOKENS, 50);

	const args = m.buildForkPingArgs({ sessionId: 'abc-123', effort: 'low' });
	assert.ok(args.includes('--fork-session'), 'must use --fork-session, never in-thread ping');
	assert.ok(args.includes('abc-123'));

	const keeper = new m.CacheKeeper({ sessionId: 'abc-123', family: 'C1M' });
	let now = 1_000_000;
	for (let i = 1; i <= 9; i += 1) {
		now += 4 * 60 * 1000;
		const plan = keeper.planPing({ nowMs: now, state: 'DIRTY_WORKDAY' });
		assert.equal(plan.allow, true, `ping ${i} should be allowed`);
		assert.equal(plan.estimatedTokens, 50);
		assert.equal(plan.pingNumber, i);
		assert.ok(plan.args.includes('--fork-session'));
		keeper.recordPing({ nowMs: now, cacheHitRate: 0.92 });
	}

	// 10th ping must be denied
	now += 4 * 60 * 1000;
	const tenth = keeper.planPing({ nowMs: now, state: 'DIRTY_WORKDAY' });
	assert.equal(tenth.allow, false);
	assert.equal(tenth.reason, 'max_pings_reached');
});

// why: catches rollback latch failing open on bad files or symlinks or failing to revert golden-line caps
test('g8-golden-rollback.json latch reverts to 150/185K, 200/235K, 1h, keeper OFF and fails closed on bad files/symlinks', async () => {
	const m = await load(['readRollbackLatch', 'tripRollbackLatch', 'resetRollbackLatch', 'resolveFamilyPolicy', 'CacheKeeper']);
	const common = commonDir();
	const latchPath = path.join(common, LATCH_NAME);

	// Absent -> inactive
	const absent = m.readRollbackLatch(common);
	assert.equal(absent.active, false);

	// Trip latch -> active, reverts policy and disables keeper
	m.tripRollbackLatch({ commonDir: common, reason: 'soak_drift' });
	const active = m.readRollbackLatch(common);
	assert.equal(active.active, true);
	assert.equal(active.reason, 'soak_drift');

	const pol = m.resolveFamilyPolicy('C1M', { commonDir: common });
	assert.equal(pol.rollbackActive, true);
	assert.equal(pol.hubs.softCap, 150000);
	assert.equal(pol.hubs.hardCap, 185000);
	assert.equal(pol.leads.softCap, 200000);
	assert.equal(pol.leads.hardCap, 235000);
	assert.equal(pol.promptCacheTtl, '1h');
	assert.equal(pol.keeperEnabled, false);

	const keeper = new m.CacheKeeper({ sessionId: 's-rb', family: 'C1M', commonDir: common });
	const blocked = keeper.planPing({ nowMs: 1_000_000, state: 'DIRTY_WORKDAY' });
	assert.equal(blocked.allow, false);
	assert.equal(blocked.reason, 'rollback_active');

	// Non-TTY or agent env cannot reset latch
	const noTty = m.resetRollbackLatch({ commonDir: common, env: {}, isTTY: false });
	assert.equal(noTty.ok, false);
	const agentReset = m.resetRollbackLatch({ commonDir: common, env: { CLAUDECODE: '1' }, isTTY: true });
	assert.equal(agentReset.ok, false);
	// Owner local TTY resets latch
	const okReset = m.resetRollbackLatch({ commonDir: common, env: {}, isTTY: true });
	assert.equal(okReset.ok, true);
	assert.equal(m.readRollbackLatch(common).active, false);

	// Oversized > 4096B -> fail-closed active
	fs.writeFileSync(latchPath, JSON.stringify({ active: false, pad: 'x'.repeat(4200) }));
	assert.equal(m.readRollbackLatch(common).active, true);

	// Non-ASCII -> fail-closed active
	fs.writeFileSync(latchPath, '{"active":false,"note":"\u00e9"}', 'utf8');
	assert.equal(m.readRollbackLatch(common).active, true);

	// Corrupt JSON -> fail-closed active
	fs.writeFileSync(latchPath, '{not json', 'utf8');
	assert.equal(m.readRollbackLatch(common).active, true);
	fs.unlinkSync(latchPath);

	// Directory (non-file) -> fail-closed with exitCode=2, hookFault=true
	fs.mkdirSync(latchPath);
	const dirRes = m.readRollbackLatch(common);
	assert.equal(dirRes.active, true);
	assert.equal(dirRes.exitCode, 2);
	assert.equal(dirRes.hookFault, true);
	fs.rmdirSync(latchPath);

	// Symlink -> fail-closed with exitCode=2, hookFault=true
	const target = plantLink(common, latchPath);
	if (target) {
		const linkRes = m.readRollbackLatch(common);
		assert.equal(linkRes.active, true);
		assert.equal(linkRes.exitCode, 2);
		assert.equal(linkRes.hookFault, true);
	}
});

// why: guards the owner's kit.config.json goldenLine shadow 200/250K, warmLane 110K cap, and recallShadow config
test('kit.config.json declares goldenLine shadow 200/250K, warmLane 110K cap, and recallShadow while keeping existing config', async () => {
	const cfg = JSON.parse(fs.readFileSync(CONFIG_PATH, 'utf8'));
	assert.equal(cfg.ownerName, 'Max');
	assert.equal(cfg.contextLimits.worker, 110000);
	assert.equal(cfg.caps.skill, 14000);

	assert.ok(cfg.goldenLine && typeof cfg.goldenLine === 'object', 'kit.config.json must define goldenLine');
	assert.equal(cfg.goldenLine.mode, 'shadow');
	assert.equal(cfg.goldenLine.soakGate, 'shadow-g8-golden-line');
	assert.equal(cfg.goldenLine.promptCacheTtlDefault, '1h');
	assert.equal(cfg.goldenLine.promptCacheTtlShadow, '5m');
	assert.equal(cfg.goldenLine.ladder.C1M.soft, 200000);
	assert.equal(cfg.goldenLine.ladder.C1M.hard, 250000);
	assert.equal(cfg.goldenLine.ladder.CDX.hard, 200000);
	assert.equal(cfg.goldenLine.ladder.CDX.dampingDependent, true);
	assert.equal(cfg.goldenLine.ladder.C200K.routeTo, 'C1M');

	assert.ok(cfg.warmLane && typeof cfg.warmLane === 'object', 'kit.config.json must define warmLane');
	assert.equal(cfg.warmLane.workerCap, 110000);
	assert.equal(cfg.warmLane.workerWarn, 93500);
	assert.equal(cfg.warmLane.checkerCap, 60000);
	assert.equal(cfg.warmLane.maxLanes, 4);

	assert.ok(cfg.recallShadow && typeof cfg.recallShadow === 'object', 'kit.config.json must define recallShadow');
	assert.equal(cfg.recallShadow.mode, 'enforce');
	assert.equal(cfg.recallShadow.defaultModel, 'claude-haiku-5-5');
	assert.equal(cfg.recallShadow.rollbackLatchPath, null);
	assert.equal(cfg.recallShadow.poolConcurrency, 4);
	assert.equal(cfg.recallShadow.soakGate, 'shadow-evt-0418-recall-licence');
});


// why: catches fork pings planned on non-Claude transports, past horizon, or without commonDir
test('C200K routes to C1M without own caps, non-Claude transports deny fork pings, and horizon elapsed stops pings', async () => {
	const m = await load(['SHADOW_LADDER', 'resolveFamilyPolicy', 'CacheKeeper']);
	assert.equal(m.SHADOW_LADDER.C200K.softCap, undefined);
	assert.equal(m.SHADOW_LADDER.C200K.hardCap, undefined);
	assert.equal(m.SHADOW_LADDER.ACP.maxPings, 0);

	const c200 = m.resolveFamilyPolicy('C200K');
	assert.equal(c200.family, 'C1M');
	assert.equal(c200.routedFrom, 'C200K');
	assert.equal(c200.routeTo, 'C1M');

	for (const fam of ['ACP', 'CDX', 'GAPI']) {
		const nonClaude = new m.CacheKeeper({ sessionId: 'nc-1', family: fam, rollback: { active: false } });
		const res = nonClaude.planPing({ nowMs: 1_000_000, state: 'DIRTY_WORKDAY' });
		assert.equal(res.allow, false, `${fam} must not plan claude-fork-ping`);
		assert.equal(res.reason, 'transport_not_claude');
	}

	const strictKeeper = new m.CacheKeeper({ sessionId: 'nd-1', family: 'C1M' });
	const noDirRes = strictKeeper.planPing({ nowMs: 1_000_000, state: 'DIRTY_WORKDAY', requireCommonDir: true });
	assert.equal(noDirRes.allow, false);
	assert.equal(noDirRes.reason, 'no_common_dir');

	const horiz = new m.CacheKeeper({ sessionId: 'hz-1', family: 'C1M', rollback: { active: false } });
	const start = 10_000_000;
	horiz.classifyState({ isDirtyWorkday: true, breakEvenMs: 10 * 60 * 1000, nowMs: start });
	const within = horiz.planPing({ nowMs: start + 5 * 60 * 1000 });
	assert.equal(within.allow, true);
	const past = horiz.planPing({ nowMs: start + 9 * 60 * 1000 });
	assert.equal(past.allow, false);
	assert.equal(past.reason, 'horizon_elapsed');

	const wakeRes = horiz.planPing({ nowMs: start + 1000, state: 'KEY_WAKE' });
	assert.equal(wakeRes.allow, false);
	assert.equal(wakeRes.reason, 'key_wake');
});
