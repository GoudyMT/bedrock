// U6 (SCANNERS-RECALL v2.5.0): Intake #141 trajectory evals and #172 10-run shadow graduation staple.
import { test } from './harness.mjs';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';

const kitTemp = createRequire(import.meta.url)('../user/kit-tools/kit-temp.cjs');

const SHADOW_MOD = path.resolve('user/kit-tools/shadow-graduation.mjs');
const CORE_MOD = path.resolve('user/kit-tools/trajectory-eval-core.mjs');
const CLI_MOD = path.resolve('user/kit-tools/trajectory-eval.mjs');
const CONTRACTS_MOD = path.resolve('user/kit-tools/contracts.mjs');
const EVENT_LOG_MOD = path.resolve('user/kit-tools/event-log.mjs');

const makeDir = (prefix = 'u6-traj-') => fs.realpathSync.native(kitTemp.makeTemp(prefix));

async function loadMod(file) {
	assert.ok(fs.existsSync(file), `${path.relative(process.cwd(), file)} does not exist yet`);
	return import(pathToFileURL(file).href);
}

function validShadowInput(over = {}) {
	return {
		gateId: 'shadow-intake-141-trajectory',
		runs: 10,
		passedRuns: 10,
		consecutiveClean: 10,
		rollbackLatchPath: null,
		graduatedAt: '2026-12-23T15:00:00.000Z',
		...over,
	};
}

function runCli(args) {
	return spawnSync(process.execPath, [CLI_MOD, ...args], {
		encoding: 'utf8',
		windowsHide: true,
		timeout: 15000,
	});
}

// --- shadow-graduation.mjs ---

// why: catches missing shadow-graduation exports or rejecting valid 10-run clean receipts
test('U6 shadow-graduation exports expected helpers and allows valid 10-run clean receipt', async () => {
	const mod = await loadMod(SHADOW_MOD);
	for (const fn of [
		'computeRowSha256',
		'buildGraduationReceipt',
		'verifyGraduationReceipt',
		'verifyGraduationReceiptFile',
		'writeGraduationReceipt',
		'isSafeReceiptFile',
		'evaluateShadowWindow',
	]) {
		assert.equal(typeof mod[fn], 'function', `shadow-graduation.mjs must export ${fn}`);
	}
	assert.equal(mod.GRADUATION_MIN_RUNS, 10);
	assert.equal(mod.RECEIPT_MAX_BYTES, 400);

	const receipt = mod.buildGraduationReceipt(validShadowInput());
	assert.match(receipt.rowSha256, /^[0-9a-f]{64}$/);
	assert.ok(Buffer.byteLength(JSON.stringify(receipt), 'utf8') <= 400);

	const verdict = mod.verifyGraduationReceipt(receipt, { expectedGateId: 'shadow-intake-141-trajectory' });
	assert.equal(verdict.ok, true);
	assert.equal(verdict.verdict, 'ALLOW');
	assert.deepEqual(verdict.errors, []);

	const dir = makeDir('u6-sg-allow-');
	try {
		const file = path.join(dir, 'graduation.json');
		const written = mod.writeGraduationReceipt(file, validShadowInput({ runs: 12, passedRuns: 12, consecutiveClean: 12 }));
		assert.equal(written.ok, true);
		const fileVerdict = mod.verifyGraduationReceiptFile(file);
		assert.equal(fileVerdict.ok, true);
		assert.equal(fileVerdict.verdict, 'ALLOW');
		assert.equal(fileVerdict.receipt.runs, 12);
	} finally {
		fs.rmSync(dir, { recursive: true, force: true });
	}
});

// why: catches shadow-graduation failing open on <10 runs, <10 consecutiveClean, passedRuns > runs, or non-null rollbackLatchPath
test('U6 shadow-graduation fails closed on <10 runs, <10 consecutiveClean, passedRuns > runs, and non-null rollbackLatchPath', async () => {
	const { buildGraduationReceipt, verifyGraduationReceipt } = await loadMod(SHADOW_MOD);

	const cases = [
		['runs < 10', validShadowInput({ runs: 9, passedRuns: 9, consecutiveClean: 9 })],
		['consecutiveClean < 10', validShadowInput({ runs: 12, passedRuns: 11, consecutiveClean: 9 })],
		['passedRuns > runs', validShadowInput({ runs: 10, passedRuns: 11, consecutiveClean: 10 })],
		['non-null rollbackLatchPath', validShadowInput({ rollbackLatchPath: 'C:/latch/rollback.flag' })],
		['empty string rollbackLatchPath', validShadowInput({ rollbackLatchPath: '' })],
		['bad graduatedAt', validShadowInput({ graduatedAt: 'not-a-date' })],
	];

	for (const [label, input] of cases) {
		const receipt = buildGraduationReceipt(input);
		const verdict = verifyGraduationReceipt(receipt);
		assert.equal(verdict.ok, false, `expected DENY for ${label}`);
		assert.equal(verdict.verdict, 'DENY', `expected DENY verdict for ${label}`);
		assert.ok(verdict.errors.length > 0, `expected error detail for ${label}`);
	}
});

// why: catches shadow-graduation accepting bad/missing rowSha256, non-ASCII bytes, or >400B receipts
test('U6 shadow-graduation fails closed on bad/missing rowSha256, non-ASCII, and >400B receipts', async () => {
	const { buildGraduationReceipt, verifyGraduationReceipt, verifyGraduationReceiptFile } = await loadMod(SHADOW_MOD);

	const valid = buildGraduationReceipt(validShadowInput());
	assert.equal(verifyGraduationReceipt({ ...valid, rowSha256: '0'.repeat(64) }).verdict, 'DENY');
	assert.equal(verifyGraduationReceipt({ ...valid, rowSha256: 'bad' }).verdict, 'DENY');
	assert.equal(verifyGraduationReceipt({ ...valid, runs: 11 }).verdict, 'DENY'); // tampered after hash
	const missingHash = { ...valid };
	delete missingHash.rowSha256;
	assert.equal(verifyGraduationReceipt(missingHash).verdict, 'DENY');

	const nonAscii = buildGraduationReceipt(validShadowInput({ gateId: 'gate-\u00e9' }));
	assert.equal(verifyGraduationReceipt(nonAscii).verdict, 'DENY');

	const dir = makeDir('u6-sg-badfile-');
	try {
		// Non-ASCII raw bytes in file (including high-byte 0xA0)
		const nonAsciiFile = path.join(dir, 'nonascii.json');
		const nonAsciiBuf = Buffer.from(`${JSON.stringify(valid)} /* \u00e9 */`, 'utf8');
		fs.writeFileSync(nonAsciiFile, nonAsciiBuf);
		const naVerdict = verifyGraduationReceiptFile(nonAsciiFile);
		assert.equal(naVerdict.ok, false);
		assert.equal(naVerdict.verdict, 'DENY');

		const highByteFile = path.join(dir, 'highbyte-a0.json');
		fs.writeFileSync(highByteFile, Buffer.concat([Buffer.from(JSON.stringify(valid), 'ascii'), Buffer.from([0x20, 0xa0])]));
		const hbVerdict = verifyGraduationReceiptFile(highByteFile);
		assert.equal(hbVerdict.ok, false);
		assert.equal(hbVerdict.verdict, 'DENY');

		// Oversize > 400 bytes file
		const bigFile = path.join(dir, 'big.json');
		const padded = `${JSON.stringify(valid)}${' '.repeat(401)}`;
		fs.writeFileSync(bigFile, padded, 'ascii');
		const bigVerdict = verifyGraduationReceiptFile(bigFile);
		assert.equal(bigVerdict.ok, false);
		assert.equal(bigVerdict.verdict, 'DENY');
		assert.ok(bigVerdict.errors.some((e) => /400/.test(e)));
	} finally {
		fs.rmSync(dir, { recursive: true, force: true });
	}
});

// why: catches shadow-graduation accepting hardlinked or symlinked/junctioned receipt files
test('U6 shadow-graduation fails closed on hardlink (nlink !== 1) and symlink/junction', async () => {
	const { writeGraduationReceipt, verifyGraduationReceiptFile, isSafeReceiptFile } = await loadMod(SHADOW_MOD);

	const dir = makeDir('u6-sg-links-');
	try {
		const target = path.join(dir, 'receipt.json');
		writeGraduationReceipt(target, validShadowInput());
		assert.equal(isSafeReceiptFile(target), true);

		// Hardlink causes nlink === 2 on both paths.
		const hardlink = path.join(dir, 'receipt-hardlink.json');
		fs.linkSync(target, hardlink);
		assert.equal(isSafeReceiptFile(target), false);
		assert.equal(isSafeReceiptFile(hardlink), false);
		const hlVerdict = verifyGraduationReceiptFile(hardlink);
		assert.equal(hlVerdict.ok, false);
		assert.equal(hlVerdict.verdict, 'DENY');
		assert.ok(hlVerdict.errors.some((e) => /nlink|hardlink/i.test(e)));
		fs.unlinkSync(hardlink);

		// Restore nlink === 1
		assert.equal(isSafeReceiptFile(target), true);

		// Symlink test (best-effort file symlink; always test directory junction on Windows).
		const symPath = path.join(dir, 'receipt-sym.json');
		let symlinkCreated = false;
		try {
			fs.symlinkSync(target, symPath, 'file');
			symlinkCreated = true;
		} catch {
			// Unprivileged Windows may disallow file symlinks; test directory junction below.
		}
		if (symlinkCreated) {
			const symVerdict = verifyGraduationReceiptFile(symPath);
			assert.equal(symVerdict.ok, false);
			assert.equal(symVerdict.verdict, 'DENY');
		}

		// Directory junction (works on Windows without elevation)
		const realSub = path.join(dir, 'real-sub');
		fs.mkdirSync(realSub);
		const subReceipt = path.join(realSub, 'receipt.json');
		writeGraduationReceipt(subReceipt, validShadowInput());
		const juncDir = path.join(dir, 'junc-sub');
		let juncCreated = false;
		try {
			fs.symlinkSync(realSub, juncDir, process.platform === 'win32' ? 'junction' : 'dir');
			juncCreated = true;
		} catch {
			// Skip only if OS refuses both symlinks and junctions.
		}
		if (juncCreated) {
			const juncVerdict = verifyGraduationReceiptFile(path.join(juncDir, 'receipt.json'));
			assert.equal(juncVerdict.ok, false);
			assert.equal(juncVerdict.verdict, 'DENY');
		}
	} finally {
		fs.rmSync(dir, { recursive: true, force: true });
	}
});

// why: catches evaluateShadowWindow miscounting trailing consecutiveClean or allowing non-null rollbackLatchPath
test('U6 evaluateShadowWindow tracks trailing consecutiveClean and rollbackLatchPath', async () => {
	const { evaluateShadowWindow } = await loadMod(SHADOW_MOD);

	const tenClean = Array.from({ length: 10 }, () => ({ ok: true, rollbackLatchPath: null }));
	const okWin = evaluateShadowWindow(tenClean, { gateId: 'g1' });
	assert.equal(okWin.eligible, true);
	assert.equal(okWin.runs, 10);
	assert.equal(okWin.passedRuns, 10);
	assert.equal(okWin.consecutiveClean, 10);
	assert.equal(okWin.rollbackLatchPath, null);

	const brokenStreak = [...tenClean, { ok: false }, ...tenClean.slice(0, 5)];
	const badWin = evaluateShadowWindow(brokenStreak, { gateId: 'g1' });
	assert.equal(badWin.eligible, false);
	assert.equal(badWin.runs, 16);
	assert.equal(badWin.passedRuns, 15);
	assert.equal(badWin.consecutiveClean, 5);

	const latched = evaluateShadowWindow([...tenClean.slice(0, 9), { ok: true, rollbackLatchPath: '/tmp/latch' }], { gateId: 'g1' });
	assert.equal(latched.eligible, false);
	assert.equal(latched.rollbackLatchPath, '/tmp/latch');
});

// --- contracts.mjs & event-log.mjs (additive Intake #141) ---

// why: catches contracts.mjs or event-log.mjs breaking existing exports or trajectory row validation
test('U6 contracts.mjs and event-log.mjs add trajectory row validation and logging without breaking existing exports', async () => {
	const contracts = await loadMod(CONTRACTS_MOD);
	const eventLog = await loadMod(EVENT_LOG_MOD);

	// Existing exports intact
	assert.equal(typeof contracts.validateEvent, 'function');
	assert.equal(typeof contracts.validateRunRow, 'function');
	assert.equal(typeof eventLog.appendEvent, 'function');
	assert.equal(typeof eventLog.tailEvents, 'function');

	// Additive Intake #141 exports
	assert.equal(typeof contracts.validateTrajectoryRow, 'function');
	assert.ok(Array.isArray(contracts.TRAJECTORY_OUTCOMES));
	assert.equal(typeof eventLog.appendTrajectoryEvent, 'function');
	assert.equal(typeof eventLog.readTrajectoryEvents, 'function');

	const valid = contracts.validateTrajectoryRow({
		at: '2026-12-23T15:00:00.000Z',
		runId: 'run-01',
		outcome: 'pass',
		score: 0.95,
		retries: 0,
		rework: 0,
		gateId: 'u6-gate',
		msg: 'clean run',
	});
	assert.equal(valid.ok, true);

	assert.equal(contracts.validateTrajectoryRow({ at: '2026-12-23T15:00:00.000Z', runId: 'r1', outcome: 'bogus' }).ok, false);
	assert.equal(contracts.validateTrajectoryRow({ at: '2026-12-23T15:00:00.000Z', runId: 'r1', outcome: 'pass', score: 1.5 }).ok, false);
	assert.equal(contracts.validateTrajectoryRow({ at: '2026-12-23T15:00:00.000Z', runId: 'r1', outcome: 'pass', retries: -1 }).ok, false);
	assert.equal(contracts.validateTrajectoryRow({ at: '2026-12-23T15:00:00.000Z', runId: 'r1', outcome: 'pass', msg: 'bad\u00e9' }).ok, false);

	const dir = makeDir('u6-evlog-');
	try {
		eventLog.appendTrajectoryEvent(dir, { runId: 'r1', outcome: 'pass', score: 1, retries: 0, rework: 0 });
		eventLog.appendTrajectoryEvent(dir, { runId: 'r2', outcome: 'fail', score: 0, retries: 2, rework: 1 });
		fs.appendFileSync(path.join(dir, eventLog.TRAJECTORY_LOG), '{not valid json\n', 'utf8');

		const all = eventLog.readTrajectoryEvents(dir);
		assert.equal(all.rows.length, 2);
		assert.equal(all.malformed, 1);

		const filtered = eventLog.readTrajectoryEvents(dir, { runId: 'r1' });
		assert.equal(filtered.rows.length, 1);
		assert.equal(filtered.rows[0].runId, 'r1');
	} finally {
		fs.rmSync(dir, { recursive: true, force: true });
	}
});

// --- trajectory-eval-core.mjs & trajectory-eval.mjs ---

// why: catches trajectory-eval-core non-deterministic scores, retry/rework penalties, or wrong trigger thresholds
test('U6 trajectory-eval-core computes deterministic scores, retry/rework penalties, and trigger threshold', async () => {
	const core = await loadMod(CORE_MOD);

	// Fail-closed on empty / malformed input
	const empty = core.evaluateTrajectory([]);
	assert.equal(empty.ok, false);
	assert.equal(empty.verdict, 'insufficient-data');
	assert.equal(empty.triggered, false);

	const clean = [
		{ outcome: 'pass', retries: 0, rework: 0 },
		{ outcome: 'pass', retries: 0, rework: 0 },
		{ outcome: 'pass', retries: 0, rework: 0 },
		{ outcome: 'pass', retries: 0, rework: 0 },
	];
	const r1 = core.evaluateTrajectory(clean, { threshold: 0.7 });
	const r2 = core.evaluateTrajectory(clean, { threshold: 0.7 });
	assert.equal(JSON.stringify(r1), JSON.stringify(r2)); // byte-identical determinism
	assert.equal(r1.ok, true);
	assert.equal(r1.score, 1);
	assert.equal(r1.passRate, 1);
	assert.equal(r1.penalty, 0);
	assert.equal(r1.triggered, false);
	assert.equal(r1.verdict, 'pass');

	const degraded = [
		{ outcome: 'pass', retries: 2, rework: 1 },
		{ outcome: 'fail', retries: 1, rework: 1 },
		{ outcome: 'pass', retries: 0, rework: 0 },
		{ outcome: 'retry', retries: 1, rework: 0 },
	];
	const rd = core.evaluateTrajectory(degraded, { threshold: 0.7 });
	assert.equal(rd.ok, true);
	assert.ok(rd.penalty > 0);
	assert.ok(rd.score < 0.7);
	assert.equal(rd.triggered, true);
	assert.equal(rd.verdict, 'trigger');
	assert.equal(rd.passCount, 2);
	assert.equal(rd.retryCount, 4);
	assert.equal(rd.reworkCount, 2);

	const parsed = core.parseTrajectoryJsonl('{"outcome":"pass"}\nbad-line\n\n{"outcome":"fail"}\n');
	assert.equal(parsed.records.length, 2);
	assert.equal(parsed.malformedCount, 1);

	const dir = makeDir('u6-core-');
	try {
		const f = path.join(dir, 'traj.jsonl');
		fs.writeFileSync(f, '{"outcome":"pass"}\n{"outcome":"pass"}\n', 'utf8');
		const scored = core.scoreTrajectoryFile(f);
		assert.equal(scored.ok, true);
		assert.equal(scored.score, 1);

		const missing = core.scoreTrajectoryFile(path.join(dir, 'does-not-exist.jsonl'));
		assert.equal(missing.ok, false);
		assert.equal(missing.verdict, 'error');
	} finally {
		fs.rmSync(dir, { recursive: true, force: true });
	}

	assert.match(core.formatTrajectorySummary(r1), /^[\x20-\x7e]+$/);
});

// why: catches trajectory-eval CLI failing to evaluate trajectory files, event logs, or shadow receipts
test('U6 trajectory-eval CLI evaluates trajectory files, event logs, and shadow receipts', async () => {
	assert.ok(fs.existsSync(CLI_MOD), 'user/kit-tools/trajectory-eval.mjs does not exist yet');
	const { writeGraduationReceipt } = await loadMod(SHADOW_MOD);
	const { appendTrajectoryEvent } = await loadMod(EVENT_LOG_MOD);

	const dir = makeDir('u6-cli-');
	try {
		// eval command: pass -> exit 0
		const goodFile = path.join(dir, 'good.jsonl');
		fs.writeFileSync(goodFile, '{"outcome":"pass"}\n{"outcome":"pass"}\n', 'utf8');
		const evalPass = runCli(['eval', goodFile, '--json']);
		assert.equal(evalPass.status, 0, evalPass.stderr);
		const evalPassDoc = JSON.parse(evalPass.stdout);
		assert.equal(evalPassDoc.verdict, 'pass');

		// eval command: fail/trigger -> exit 1
		const badFile = path.join(dir, 'bad.jsonl');
		fs.writeFileSync(badFile, '{"outcome":"fail","retries":2}\n{"outcome":"fail","rework":1}\n', 'utf8');
		const evalFail = runCli(['eval', badFile, '--json']);
		assert.equal(evalFail.status, 1);
		assert.equal(JSON.parse(evalFail.stdout).triggered, true);

		// events command
		appendTrajectoryEvent(dir, { runId: 'cli-r1', outcome: 'pass', score: 1 });
		const evRes = runCli(['events', dir, '--run', 'cli-r1', '--json']);
		assert.equal(evRes.status, 0, evRes.stderr);
		assert.equal(JSON.parse(evRes.stdout).score, 1);

		// shadow command: ALLOW -> exit 0
		const receiptFile = path.join(dir, 'shadow.json');
		writeGraduationReceipt(receiptFile, validShadowInput());
		const shPass = runCli(['shadow', receiptFile]);
		assert.equal(shPass.status, 0, shPass.stderr);
		assert.equal(JSON.parse(shPass.stdout).verdict, 'ALLOW');

		// shadow command: DENY -> exit 1
		const shaBad = path.join(dir, 'shadow-bad.json');
		fs.writeFileSync(shaBad, JSON.stringify({ gateId: 'x', runs: 2, passedRuns: 2, consecutiveClean: 2, rollbackLatchPath: null, rowSha256: '0'.repeat(64), graduatedAt: '2026-12-23T15:00:00.000Z' }), 'ascii');
		const shFail = runCli(['shadow', shaBad]);
		assert.equal(shFail.status, 1);
		assert.equal(JSON.parse(shFail.stdout).verdict, 'DENY');

		// usage error -> exit 2
		const usage = runCli([]);
		assert.equal(usage.status, 2);
	} finally {
		fs.rmSync(dir, { recursive: true, force: true });
	}
});
