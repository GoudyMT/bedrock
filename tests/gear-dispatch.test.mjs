// Speed & Flow (v2.2.0): gear dispatch contracts (circuit breaker, budget latch,
// Stage-2 rollover gate, and standalone/#23-compatible DAG ready queue).
import { test } from './harness.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import kitTemp from '../project/.claude/kit-temp.cjs';
import {
	createCircuitBreaker,
	createBudgetLatch,
	canRollover,
	planReadyQueue,
} from '../user/kit-tools/gear-dispatch.mjs';

kitTemp.sessionRoot();

const isAscii = (s) => /^[\x20-\x7e]+$/.test(s);
const stateOf = (breaker) => (typeof breaker.state === 'function' ? breaker.state() : breaker.state);

function makeLink(target, linkPath) {
	try {
		fs.symlinkSync(target, linkPath, 'file');
	} catch {
		const dir = kitTemp.makeTemp('gear-link-target-');
		fs.symlinkSync(dir, linkPath, 'junction');
	}
}

// why: catches circuit breaker failing to trip OPEN at threshold, allowing traffic during cooldown, or failing HALF-OPEN recovery and re-trip transitions
test('createCircuitBreaker transitions CLOSED -> OPEN -> HALF-OPEN -> CLOSED and re-OPENs on probe failure', () => {
	const t0 = 1_700_000_000_000;
	const breaker = createCircuitBreaker({ failureThreshold: 3, cooldownMs: 5000 });
	assert.equal(stateOf(breaker), 'CLOSED');
	assert.equal(breaker.allow(t0), true);

	breaker.recordFailure(t0 + 10);
	assert.equal(stateOf(breaker), 'CLOSED', 'below threshold stays CLOSED');
	assert.equal(breaker.allow(t0 + 20), true);

	breaker.recordFailure(t0 + 30);
	assert.equal(stateOf(breaker), 'CLOSED', '2 of 3 failures stays CLOSED');

	breaker.recordFailure(t0 + 40);
	assert.equal(stateOf(breaker), 'OPEN', '3rd failure trips circuit to OPEN');
	assert.equal(breaker.allow(t0 + 40), false, 'OPEN breaker blocks immediately');
	assert.equal(breaker.allow(t0 + 40 + 4999), false, 'OPEN breaker blocks before cooldownMs elapses');

	assert.equal(breaker.allow(t0 + 40 + 5000), true, 'breaker allows probe once cooldownMs elapses');
	assert.equal(stateOf(breaker), 'HALF-OPEN', 'probe transitions breaker to HALF-OPEN');

	breaker.recordSuccess();
	assert.equal(stateOf(breaker), 'CLOSED', 'recordSuccess returns HALF-OPEN breaker to CLOSED');
	assert.equal(breaker.allow(t0 + 6000), true);

	// Control: probe failure in HALF-OPEN re-trips to OPEN immediately
	const b2 = createCircuitBreaker({ failureThreshold: 2, cooldownMs: 1000 });
	b2.recordFailure(t0);
	b2.recordFailure(t0 + 1);
	assert.equal(stateOf(b2), 'OPEN');
	assert.equal(b2.allow(t0 + 1001), true);
	assert.equal(stateOf(b2), 'HALF-OPEN');
	b2.recordFailure(t0 + 1002);
	assert.equal(stateOf(b2), 'OPEN', 'probe failure re-OPENs circuit');
	assert.equal(b2.allow(t0 + 1003), false, 're-OPENed breaker blocks during new cooldown');
});

// why: catches budget latch allowing overspend, writing non-ASCII ledger rows, ignoring estop trips, or following symlinked ledger and estop files
test('createBudgetLatch enforces escrowCheck, ASCII JSONL spend ledger, fail-closed estop, and rejects symlink paths', () => {
	const dir = kitTemp.makeTemp('gear-budget-');
	const ledgerFile = path.join(dir, 'spend.jsonl');
	const estopFile = path.join(dir, 'estop.json');

	const budget = createBudgetLatch({ ledgerFile, maxUsd: 10, estopFile });
	assert.equal(budget.estopTripped(), false);
	assert.equal(budget.escrowCheck(4.5), true, 'spend within maxUsd is allowed');
	assert.equal(budget.escrowCheck(10.01), false, 'spend exceeding maxUsd is denied');
	assert.equal(budget.escrowCheck(-1), false, 'negative spend fails closed');
	assert.equal(budget.escrowCheck(Number.NaN), false, 'NaN spend fails closed');

	budget.recordSpend({ usd: 6.0, unit: 'U1', note: 'first' });
	budget.recordSpend({ usd: 3.5, unit: 'U2', note: 'second' });
	assert.equal(budget.escrowCheck(0.5), true, 'remaining 0.50 within 10.00 cap is allowed');
	assert.equal(budget.escrowCheck(0.51), false, 'cumulative spend over 10.00 cap is denied');

	const rawLines = fs.readFileSync(ledgerFile, 'utf8').trim().split('\n');
	assert.equal(rawLines.length, 2, 'recordSpend appends one JSONL line per spend');
	for (const line of rawLines) {
		assert.ok(isAscii(line), `ledger JSONL line must be pure ASCII: ${line}`);
		const parsed = JSON.parse(line);
		assert.equal(typeof parsed.usd, 'number');
	}

	budget.tripEstop('budget anomaly detected');
	assert.equal(budget.estopTripped(), true, 'tripEstop latches estopTripped to true');
	assert.equal(fs.existsSync(estopFile), true, 'tripEstop persists estopFile');
	assert.equal(budget.escrowCheck(0.01), false, 'escrowCheck fails closed once estop is tripped');

	// Symlink rejection for ledgerFile and estopFile
	const symDir = kitTemp.makeTemp('gear-budget-sym-');
	const target = path.join(symDir, 'real.txt');
	fs.writeFileSync(target, 'x\n', 'utf8');
	const symLedger = path.join(symDir, 'ledger-link.jsonl');
	const symEstop = path.join(symDir, 'estop-link.json');
	makeLink(target, symLedger);
	makeLink(target, symEstop);

	assert.throws(
		() => createBudgetLatch({ ledgerFile: symLedger, maxUsd: 10, estopFile: path.join(symDir, 'ok-estop.json') }),
		/symlink|link/i,
		'symlink ledgerFile must be rejected'
	);
	assert.throws(
		() => createBudgetLatch({ ledgerFile: path.join(symDir, 'ok-ledger.jsonl'), maxUsd: 10, estopFile: symEstop }),
		/symlink|link/i,
		'symlink estopFile must be rejected'
	);
});

// why: catches Stage-2 rollover allowing over-budget, compacted, retried, already-rolled-over, mismatched-lane/role, or cold-role workers
test('canRollover allows clean Stage-2 builder/tester workers and blocks threshold, mismatch, and cold-role violations', () => {
	const base = {
		tokens: 74999,
		compactions: 0,
		retries: 0,
		rolloverCount: 0,
		role: 'builder',
		nextRole: 'builder',
		lane: 'A',
		nextLane: 'A',
	};
	assert.equal(canRollover(base).ok, true, 'clean builder under 75000 tokens is allowed');
	assert.equal(canRollover({ ...base, role: 'tester', nextRole: 'tester' }).ok, true, 'clean tester under 75000 tokens is allowed');

	const blockedCases = [
		['tokens at 75000 cap', { ...base, tokens: 75000 }],
		['tokens above 75000 cap', { ...base, tokens: 90000 }],
		['compactions > 0', { ...base, compactions: 1 }],
		['retries > 0', { ...base, retries: 1 }],
		['rolloverCount >= 1', { ...base, rolloverCount: 1 }],
		['role mismatch', { ...base, nextRole: 'tester' }],
		['lane mismatch', { ...base, nextLane: 'B' }],
		['cold role test-reviewer', { ...base, role: 'test-reviewer', nextRole: 'test-reviewer' }],
		['cold role checker', { ...base, role: 'checker', nextRole: 'checker' }],
		['null worker state', null],
	];
	for (const [label, state] of blockedCases) {
		const res = canRollover(state);
		assert.equal(res.ok, false, `must block: ${label}`);
		assert.ok(typeof res.reason === 'string' && res.reason.length > 0, `blocked result carries reason for: ${label}`);
	}
});

// why: catches ready queue ignoring DAG dependencies, scheduling overlapping file locks, failing to adapt #23 input, or dispatching when breaker or budget halts
test('planReadyQueue handles U1 preflight/plan-graph and #23 adapter inputs, disjoint locks, and fail-closed breaker/budget halts', () => {
	const dir = kitTemp.makeTemp('gear-queue-');
	const breaker = createCircuitBreaker({ failureThreshold: 1, cooldownMs: 5000 });
	const budget = createBudgetLatch({
		ledgerFile: path.join(dir, 'ledger.jsonl'),
		maxUsd: 20,
		estopFile: path.join(dir, 'estop.json'),
	});

	// 1. Standalone U1 kit-preflight-lock / plan-graph shape
	const u1Source = {
		units: [
			{ id: 'U1', files: ['src/a.mjs'], runs: 'parallel', after: [], estimatedUsd: 2 },
			{ id: 'U2', files: ['src/b.mjs'], runs: 'parallel', after: [], estimatedUsd: 2 },
			{ id: 'U3', files: ['src/a.mjs'], runs: 'parallel', after: [], estimatedUsd: 2 },
			{ id: 'U4', files: ['src/c.mjs'], runs: 'after', after: ['U1'], estimatedUsd: 2 },
		],
	};
	const wave0 = planReadyQueue(u1Source, { completed: [], inFlight: [], breaker, budget });
	assert.equal(wave0.ok, true);
	assert.deepEqual(wave0.ready.map((u) => u.id), ['U1', 'U2'], 'disjoint root units are ready; overlapping U3 and dependent U4 wait');

	const wave1 = planReadyQueue(u1Source, {
		completed: ['U1'],
		inFlight: [{ id: 'U2', files: ['src/b.mjs'] }],
		breaker,
		budget,
	});
	assert.equal(wave1.ok, true);
	assert.deepEqual(wave1.ready.map((u) => u.id), ['U3', 'U4'], 'after U1 completes, U3 and U4 are ready and disjoint from inFlight U2');

	// 2. #23-compatible { planSha256, units, deps } adapter shape
	const adapterSource = {
		planSha256: 'a'.repeat(64),
		units: [
			{ id: 'A1', files: ['lib/x.mjs'], estimatedUsd: 1 },
			{ id: 'A2', files: ['lib/y.mjs'], estimatedUsd: 1 },
			{ id: 'A3', files: ['lib/z.mjs'], estimatedUsd: 1 },
		],
		deps: { A2: ['A1'], A3: ['A1'] },
	};
	const aWave0 = planReadyQueue(adapterSource, { completed: [], inFlight: [], breaker, budget });
	assert.equal(aWave0.ok, true);
	assert.deepEqual(aWave0.ready.map((u) => u.id), ['A1']);
	const aWave1 = planReadyQueue(adapterSource, { completed: ['A1'], inFlight: [], breaker, budget });
	assert.equal(aWave1.ok, true);
	assert.deepEqual(aWave1.ready.map((u) => u.id), ['A2', 'A3']);

	// 3. Fail-closed when budget escrow denies cost
	const tightBudget = createBudgetLatch({
		ledgerFile: path.join(dir, 'tight-ledger.jsonl'),
		maxUsd: 1,
		estopFile: path.join(dir, 'tight-estop.json'),
	});
	const overBudget = planReadyQueue(u1Source, { completed: [], inFlight: [], breaker, budget: tightBudget });
	assert.equal(overBudget.ok, false, 'escrow denial halts dispatch fail-closed');
	assert.deepEqual(overBudget.ready, []);

	// 4. Fail-closed when breaker is OPEN
	breaker.recordFailure(1_700_000_000_000);
	const breakerHalted = planReadyQueue(u1Source, { completed: [], inFlight: [], breaker, budget, nowMs: 1_700_000_000_100 });
	assert.equal(breakerHalted.ok, false, 'OPEN breaker halts dispatch fail-closed');
	assert.deepEqual(breakerHalted.ready, []);

	// 5. Fail-closed when budget estop is tripped
	const freshBreaker = createCircuitBreaker({ failureThreshold: 2, cooldownMs: 5000 });
	budget.tripEstop('manual halt');
	const estopHalted = planReadyQueue(u1Source, { completed: [], inFlight: [], breaker: freshBreaker, budget });
	assert.equal(estopHalted.ok, false, 'tripped estop halts dispatch fail-closed');
	assert.deepEqual(estopHalted.ready, []);
});

// why: catches estop failing to persist across a fresh budget latch instance, corrupt ledger rows being treated as zero spend, or non-ASCII ledger writes
test('createBudgetLatch persists estop across new instances, fails closed on corrupt ledger rows, and escapes non-ASCII notes', () => {
	const dir = kitTemp.makeTemp('gear-budget-persist-');
	const ledgerFile = path.join(dir, 'spend.jsonl');
	const estopFile = path.join(dir, 'estop.json');

	const b1 = createBudgetLatch({ ledgerFile, maxUsd: 10, estopFile });
	b1.recordSpend({ usd: 1.5, unit: 'U1', note: `caf\u00e9 \u2603` });
	const ledgerText = fs.readFileSync(ledgerFile, 'utf8').trim();
	assert.ok(isAscii(ledgerText), 'non-ASCII note must be escaped to pure ASCII in ledger');

	b1.tripEstop('cross-process halt');
	const b2 = createBudgetLatch({ ledgerFile, maxUsd: 10, estopFile });
	assert.equal(b2.estopTripped(), true, 'new latch instance reads persisted estopFile');
	assert.equal(b2.escrowCheck(0.01), false, 'new latch instance fails closed on escrowCheck when estopFile exists');

	// Corrupt JSONL ledger fails closed (never treated as zero spend).
	const corruptDir = kitTemp.makeTemp('gear-budget-corrupt-');
	const corruptLedger = path.join(corruptDir, 'corrupt.jsonl');
	const cleanEstop = path.join(corruptDir, 'estop.json');
	fs.writeFileSync(corruptLedger, '{"usd":1}\n{not-valid-json\n', 'utf8');
	const bCorrupt = createBudgetLatch({ ledgerFile: corruptLedger, maxUsd: 100, estopFile: cleanEstop });
	assert.equal(bCorrupt.escrowCheck(0.01), false, 'corrupt JSONL line fails closed');

	// Negative usd row in ledger fails closed.
	const negLedger = path.join(corruptDir, 'neg.jsonl');
	fs.writeFileSync(negLedger, '{"usd":-5}\n', 'utf8');
	const bNeg = createBudgetLatch({ ledgerFile: negLedger, maxUsd: 100, estopFile: cleanEstop });
	assert.equal(bNeg.escrowCheck(0.01), false, 'negative usd ledger row fails closed');
});

// why: catches planReadyQueue omitting inFlight estimatedUsd from escrow, spending a HALF-OPEN probe on budget denial or empty wave, or allowing path traversal/unnormalized lock bypasses
test('planReadyQueue includes inFlight cost in escrow, preserves HALF-OPEN probe on empty or over-budget waves, and normalizes/validates file paths', () => {
	const dir = kitTemp.makeTemp('gear-queue-hardening-');
	const t0 = 1_700_000_000_000;
	const budget = createBudgetLatch({
		ledgerFile: path.join(dir, 'ledger.jsonl'),
		maxUsd: 10,
		estopFile: path.join(dir, 'estop.json'),
	});
	const source = {
		units: [
			{ id: 'U1', files: ['src/a.mjs'], estimatedUsd: 7 },
			{ id: 'U2', files: ['src/b.mjs'], estimatedUsd: 4 },
			{ id: 'U3', files: ['src/c.mjs'], estimatedUsd: 3 },
		],
	};

	// 1. inFlight estimatedUsd counts toward escrowCheck.
	const bClosed = createCircuitBreaker({ failureThreshold: 2, cooldownMs: 5000 });
	const overWithInFlight = planReadyQueue(
		{ units: [source.units[0], source.units[1]] },
		{ completed: [], inFlight: [{ id: 'U1', files: ['src/a.mjs'], estimatedUsd: 7 }], breaker: bClosed, budget }
	);
	assert.equal(overWithInFlight.ok, false, 'inFlight 7 + ready 4 exceeds maxUsd 10');
	assert.deepEqual(overWithInFlight.ready, []);

	const withinWithInFlight = planReadyQueue(
		{ units: [source.units[0], source.units[2]] },
		{ completed: [], inFlight: [{ id: 'U1', files: ['src/a.mjs'], estimatedUsd: 7 }], breaker: bClosed, budget }
	);
	assert.equal(withinWithInFlight.ok, true, 'inFlight 7 + ready 3 fits within maxUsd 10');
	assert.deepEqual(withinWithInFlight.ready.map((u) => u.id), ['U3']);

	// 2. Empty wave after cooldown peeks without spending HALF-OPEN probe; over-budget wave checks escrow before breaker.allow().
	const bProbe = createCircuitBreaker({ failureThreshold: 1, cooldownMs: 5000 });
	bProbe.recordFailure(t0);
	assert.equal(stateOf(bProbe), 'OPEN');

	const emptyBeforeCooldown = planReadyQueue(
		{ units: [{ id: 'U1', files: ['src/a.mjs'], estimatedUsd: 1 }] },
		{ completed: ['U1'], inFlight: [], breaker: bProbe, budget, nowMs: t0 + 1000 }
	);
	assert.equal(emptyBeforeCooldown.ok, false, 'empty wave during cooldown still reports breaker open');
	assert.equal(stateOf(bProbe), 'OPEN');

	const emptyAfterCooldown = planReadyQueue(
		{ units: [{ id: 'U1', files: ['src/a.mjs'], estimatedUsd: 1 }] },
		{ completed: ['U1'], inFlight: [], breaker: bProbe, budget, nowMs: t0 + 6000 }
	);
	assert.equal(emptyAfterCooldown.ok, true, 'empty wave after cooldown succeeds without dispatching');
	assert.deepEqual(emptyAfterCooldown.ready, []);
	assert.equal(stateOf(bProbe), 'OPEN', 'empty wave must not spend HALF-OPEN probe');

	const deniedBeforeProbe = planReadyQueue(
		{ units: [{ id: 'U1', files: ['src/a.mjs'], estimatedUsd: 25 }] },
		{ completed: [], inFlight: [], breaker: bProbe, budget, nowMs: t0 + 6000 }
	);
	assert.equal(deniedBeforeProbe.ok, false, 'over-budget wave halts on escrow');
	assert.equal(stateOf(bProbe), 'OPEN', 'escrow denial must happen before breaker.allow() so HALF-OPEN probe is not spent');

	const probeWave = planReadyQueue(
		{
			units: [
				{ id: 'U1', files: ['src/a.mjs'], estimatedUsd: 2 },
				{ id: 'U2', files: ['src/b.mjs'], estimatedUsd: 2 },
			],
		},
		{ completed: [], inFlight: [], breaker: bProbe, budget, nowMs: t0 + 6000 }
	);
	assert.equal(probeWave.ok, true, 'affordable wave consumes the HALF-OPEN probe');
	assert.equal(stateOf(bProbe), 'HALF-OPEN');
	assert.deepEqual(probeWave.ready.map((u) => u.id), ['U1'], 'HALF-OPEN dispatches only one probe unit');

	// 3. Normalized path collision and traversal/absolute path rejection.
	const normWave = planReadyQueue(
		{
			units: [
				{ id: 'N1', files: ['src/a.mjs'], estimatedUsd: 1 },
				{ id: 'N2', files: ['src/sub/../a.mjs'], estimatedUsd: 1 },
				{ id: 'N3', files: ['./SRC\\A.MJS'], estimatedUsd: 1 },
			],
		},
		{ completed: [], inFlight: [], breaker: bClosed, budget }
	);
	assert.equal(normWave.ok, true);
	assert.deepEqual(normWave.ready.map((u) => u.id), ['N1'], 'normalized spellings of src/a.mjs collide and cannot run together');

	for (const badPath of ['../outside.mjs', 'a/../../outside.mjs', '/etc/passwd', 'C:/abs/file.mjs', '.', '..']) {
		const res = planReadyQueue(
			{ units: [{ id: 'BAD', files: [badPath], estimatedUsd: 1 }] },
			{ completed: [], inFlight: [], breaker: bClosed, budget }
		);
		assert.equal(res.ok, false, `must reject unsafe path: ${badPath}`);
		assert.deepEqual(res.ready, []);
	}
});
