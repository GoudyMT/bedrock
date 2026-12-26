// U10 (#193): user/kit-tools/task-eta.mjs, the seat-bound recall ETA estimator, its notice check and its soak row.
import { test } from './harness.mjs';
import assert from 'node:assert/strict';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import '../user/kit-tools/task-eta.mjs';

const MOD = pathToFileURL(path.resolve('user/kit-tools/task-eta.mjs')).href;
const HAIKU = 'a1b2c3d4';
const OPUS_SEAT = '0f0f0f0f';
const run = (seat8, c, minutes) => ({ seat8, c, minutes });

// why: catches the Amdahl scale going the wrong way (more slots must never be slower) or accepting a c the pool cannot run
test('U10 #193 amdahl and scaleToC: more slots are faster, c=1 is 1, and a c outside 1..16 throws', async () => {
	const { amdahl, scaleToC, SERIAL_FRACTION } = await import(MOD);
	assert.equal(amdahl(1), 1);
	assert.ok(amdahl(8) < amdahl(4) && amdahl(4) < amdahl(2) && amdahl(2) < 1);
	assert.ok(amdahl(16) > SERIAL_FRACTION, 'the serial part never goes away');
	const at4 = 60;
	const at8 = scaleToC(at4, 4, 8);
	assert.ok(at8 < at4 && at8 > at4 / 2, `C=4 -> 8 helps but less than 2x: ${at8}`);
	assert.ok(Math.abs(scaleToC(at8, 8, 4) - at4) < 1e-9, 'scaling is reversible');
	for (const bad of [0, 17, 1.5, '4', NaN]) assert.throws(() => amdahl(bad), RangeError, String(bad));
	assert.throws(() => amdahl(4, 2), RangeError);
});

// why: catches a quantile that is not interpolated, or one that leaks a NaN sample into the range
test('U10 #193 quantile: median and p95 by interpolation, NaN in, NaN out for an empty list', async () => {
	const { quantile } = await import(MOD);
	assert.equal(quantile([1, 2, 3, 4, 5], 0.5), 3);
	assert.equal(quantile([10, 20], 0.5), 15);
	assert.ok(Math.abs(quantile([1, 2, 3, 4, 5], 0.95) - 4.8) < 1e-9);
	assert.equal(quantile([5, NaN, 7], 0.5), 6, 'a non-finite sample is dropped');
	assert.ok(Number.isNaN(quantile([], 0.5)));
	assert.ok(Number.isNaN(quantile([1], 2)));
});

// why: catches the P1-2 hole: a cold non-Opus seat borrowing a calibrated range from another seat's (Opus C=4) history
test('U10 #193 estimateEta binds the seat: only its own runs count, a cold seat is UNMEASURED, never CALIBRATED from another seat', async () => {
	const { estimateEta, MIN_SAMPLES } = await import(MOD);
	const opusHistory = [run(OPUS_SEAT, 4, 54.2), run(OPUS_SEAT, 4, 50.1), run(OPUS_SEAT, 4, 58.9), run(OPUS_SEAT, 4, 49.0)];
	const cold = estimateEta({ history: opusHistory, expectedSeat: HAIKU, c: 8 });
	assert.equal(cold.status, 'UNMEASURED');
	assert.equal(cold.n, 0);
	assert.equal(cold.baseMin, null);
	assert.equal(cold.highMin, null);
	const own = [run(HAIKU, 8, 20), run(HAIKU, 8, 24), run(HAIKU, 8, 22)];
	const warm = estimateEta({ history: [...opusHistory, ...own], expectedSeat: HAIKU, c: 8 });
	assert.equal(warm.status, 'CALIBRATED');
	assert.equal(warm.n, own.length, 'the Opus runs were not counted');
	assert.equal(warm.baseMin, 22);
	assert.ok(warm.highMin > warm.baseMin);
	assert.equal(estimateEta({ history: own.slice(0, MIN_SAMPLES - 1), expectedSeat: HAIKU, c: 8 }).status, 'UNMEASURED', 'under the minimum sample');
	for (const seat of [undefined, '', '*', 'a1b2c3', 'A1B2C3D4', 'a1b2c3d4e']) {
		assert.equal(estimateEta({ history: own, expectedSeat: seat, c: 8 }).status, 'UNMEASURED', `no wildcard or malformed seat: ${String(seat)}`);
	}
});

// why: catches the Amdahl move and the worst-case multiplier: a C=4 history estimates a C=8 run shorter, and the session clock pads more than the quota meter
test('U10 #193 estimateEta scales a C=4 history to C=8, pads worst by 1.15 (quota) or 1.20 (sess), and adds no run when rem is 1', async () => {
	const { estimateEta, scaleToC, quantile, MULT_QUOTA, MULT_SESSION } = await import(MOD);
	const hist = [run(HAIKU, 4, 40), run(HAIKU, 4, 44), run(HAIKU, 4, 48), run(HAIKU, 4, 52)];
	const at4 = estimateEta({ history: hist, expectedSeat: HAIKU, c: 4 });
	const at8 = estimateEta({ history: hist, expectedSeat: HAIKU, c: 8 });
	assert.ok(at8.baseMin < at4.baseMin, 'C=8 is shorter than C=4');
	assert.equal(at4.baseMin, 46, 'at the same C the median is the median');
	const scaled = hist.map((h) => scaleToC(h.minutes, 4, 8));
	assert.ok(Math.abs(at8.highMin - Math.round(quantile(scaled, 0.95) * MULT_QUOTA * 10) / 10) < 1e-9);
	const sess = estimateEta({ history: hist, expectedSeat: HAIKU, c: 8, kind: 'sess' });
	assert.ok(sess.highMin > at8.highMin, 'the session clock pads more');
	assert.equal(MULT_QUOTA, 1.15);
	assert.equal(MULT_SESSION, 1.2);
	// rem is a share of one run: a whole run left is the whole estimate, no "rem + 1".
	const half = estimateEta({ history: hist, expectedSeat: HAIKU, c: 4, rem: 0.5 });
	assert.equal(half.baseMin, 23);
	assert.equal(estimateEta({ history: hist, expectedSeat: HAIKU, c: 4, rem: 1 }).baseMin, 46);
	for (const rem of [0, -1, 1.5, NaN]) assert.equal(estimateEta({ history: hist, expectedSeat: HAIKU, c: 4, rem }).status, 'UNMEASURED', `rem ${rem}`);
	assert.equal(estimateEta({ history: hist, expectedSeat: HAIKU, c: 4, kind: 'other' }).status, 'UNMEASURED');
	assert.equal(estimateEta({ history: hist, expectedSeat: HAIKU, c: 99 }).status, 'UNMEASURED');
});

// why: catches a stalled run being filtered out: the range must stay honest, so a 180.7 m run lifts the worst case
test('U10 #193 estimateEta keeps stalled runs (no stall filter): one 180 m run lifts the worst case', async () => {
	const { estimateEta } = await import(MOD);
	const steady = [run(HAIKU, 4, 40), run(HAIKU, 4, 41), run(HAIKU, 4, 42), run(HAIKU, 4, 43)];
	const stalled = [...steady, run(HAIKU, 4, 180.7)];
	assert.ok(estimateEta({ history: stalled, expectedSeat: HAIKU, c: 4 }).highMin > estimateEta({ history: steady, expectedSeat: HAIKU, c: 4 }).highMin * 2);
});

// why: catches verifyUniversalEtaNotice passing a wildcard, a cold seat, a stale c or rem, or an Opus seat (P1-2, 0 Opus in recall*)
test('U10 #193 verifyUniversalEtaNotice binds expectedSeat, live c and rem, and refuses Opus, Carbon and Claude 5.6 seats', async () => {
	const { verifyUniversalEtaNotice } = await import(MOD);
	const live = { expectedSeat: HAIKU, c: 8, rem: 1, model: 'claude-haiku-5-5' };
	const notice = { status: 'CALIBRATED', seat8: HAIKU, c: 8, rem: 1, lowMin: 18, highMin: 31 };
	assert.deepEqual(verifyUniversalEtaNotice(notice, live), { ok: true, status: 'CALIBRATED', reason: '' });
	const wild = verifyUniversalEtaNotice({ ...notice, seat8: '*' }, live);
	assert.equal(wild.ok, false);
	assert.equal(wild.status, 'UNMEASURED', 'a wildcard is never calibrated');
	assert.equal(verifyUniversalEtaNotice({ ...notice, seat8: OPUS_SEAT }, live).status, 'UNMEASURED', 'another seat is not this seat');
	const noSeat = { ...notice };
	delete noSeat.seat8;
	assert.equal(verifyUniversalEtaNotice(noSeat, live).status, 'UNMEASURED');
	assert.equal(verifyUniversalEtaNotice({ ...notice, status: 'UNMEASURED' }, live).status, 'UNMEASURED');
	assert.equal(verifyUniversalEtaNotice({ ...notice, c: 4 }, live).status, 'REFUSED', 'a C=4 notice does not stand for a C=8 run');
	assert.equal(verifyUniversalEtaNotice({ ...notice, rem: 0.5 }, live).status, 'REFUSED');
	assert.equal(verifyUniversalEtaNotice({ ...notice, lowMin: 40, highMin: 20 }, live).status, 'REFUSED');
	assert.equal(verifyUniversalEtaNotice({ ...notice, lowMin: NaN }, live).status, 'REFUSED');
	for (const model of ['claude-opus-5-5', 'gemini-4-carbon', 'gemini-pro-orchestrator', 'claude-sonnet-5-6']) {
		assert.equal(verifyUniversalEtaNotice(notice, { ...live, model }).status, 'REFUSED', model);
	}
	assert.equal(verifyUniversalEtaNotice(null, live).status, 'REFUSED');
	assert.equal(verifyUniversalEtaNotice(notice, { c: 8, rem: 1 }).status, 'UNMEASURED', 'no expected seat, no binding');
});

// why: catches a soak row over 400 B, non-ASCII, unbound, or carrying a rollback latch path (etaGate soak: <=400 B ASCII, rowSha256, rollbackLatchPath null)
test('U10 #193 buildEtaGateRow: <=400 B pure ASCII, rowSha256-bound, rollbackLatchPath null, over-long text cut', async () => {
	const { buildEtaGateRow } = await import(MOD);
	const crypto = await import('node:crypto');
	const ok = buildEtaGateRow({ at: '2026-12-25T00:00:00.000Z', label: 'v260-r1', seat8: HAIKU, c: 8, status: 'CALIBRATED', flagged: false, labeller: 'cross-family' });
	assert.equal(ok.ok, true, ok.error);
	assert.ok(ok.bytes <= 400);
	assert.doesNotMatch(ok.line, /[^\x20-\x7e]/);
	const doc = JSON.parse(ok.line);
	assert.equal(doc.rollbackLatchPath, null);
	const { rowSha256, ...body } = doc;
	assert.equal(rowSha256, crypto.createHash('sha256').update(JSON.stringify(body), 'utf8').digest('hex'));
	const messy = buildEtaGateRow({ label: `caf\u00e9-${'x'.repeat(300)}`, labeller: 'y'.repeat(100) });
	assert.equal(messy.ok, true);
	assert.doesNotMatch(messy.line, /[^\x20-\x7e]/);
	assert.ok(JSON.parse(messy.line).label.length <= 40);
});
