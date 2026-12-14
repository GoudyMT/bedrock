// Speed and Flow U2 (#52): Surface-A context and turn budget core module (zero-dep, pure ASCII).
//
// Contract pinned here (user/kit-tools/context-budget-core.mjs):
//   STRICT_BOOT_MAX = 50000
//   S_MAX_PCT_AT_M0 = 10.0
//   PROFILES: { cons: {...}, strict: {...} }
//   strictBootTok(s, m) -> number   effective strict boot tokens; evaluated against <= 50000 with sMaxPctAtM0 = 10.0%
//   evaluateStrictBoot({ startupTok, mcpTok, slipPct }) -> { ok, bootTok, maxTok, slipPct, maxSlipPct, reasons }
//   maskObservation(text, opts) -> { text, masked, origBytes, maskedBytes, preservedErrors }
//   maskObservations(items, { keepLast, maxBytes }) -> items[] (keeps last k intact, masks older large items w/ error tails)
//   codTaleBudget({ baseOutTok, mode, rulerApproved }) -> { mode, outTok, cutPct, requiresRuler }
//   runwayTurns({ startTok, growthPerTurn, warnCap, rotCap }) -> { warnTurns, rotTurns }
//   contextRotState({ tokens, warnCap, rotCap }) -> { state: 'ok' | 'warn' | 'rot', tokens, warnCap, rotCap }
//   readRollbackLatch(commonDir) -> { latched, reason, path }   reads <git-common>/mask52-rollback.json; fail-closed on symlink/corrupt/oversized
import { test } from './harness.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import kitTemp from '../project/.claude/kit-temp.cjs';

kitTemp.sessionRoot();
const SRC = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const CORE = path.join(SRC, 'user', 'kit-tools', 'context-budget-core.mjs');
const load = async () => {
	assert.ok(fs.existsSync(CORE), 'user/kit-tools/context-budget-core.mjs is missing');
	return import(pathToFileURL(CORE).href);
};

// why: catches context-budget-core gaining third-party dependencies or non-ASCII characters
test('context-budget-core is zero-dep (node built-ins only) and pure ASCII', async () => {
	await load();
	const src = fs.readFileSync(CORE, 'utf8');
	const specs = [...src.matchAll(/(?:\bfrom\s+|\bimport\s*\(\s*|\brequire\s*\(\s*|^\s*import\s+)['"]([^'"]+)['"]/gm)].map((m) => m[1]);
	assert.deepEqual(specs.filter((s) => !s.startsWith('node:')), [], 'a non built-in import');
	assert.ok([...src].every((c) => c.charCodeAt(0) < 128), 'the module is pure ASCII');
});

// why: catches drift in #52cons / #52strict boot token ceiling (50000) or sMaxPctAtM0 (10.0%)
test('context-budget-core exposes #52cons and #52strict profiles and enforces strictBootTok(s, m) <= 50000 with sMaxPctAtM0 = 10.0%', async () => {
	const mod = await load();
	assert.equal(mod.STRICT_BOOT_MAX, 50000);
	assert.equal(mod.S_MAX_PCT_AT_M0, 10.0);
	assert.ok(mod.PROFILES && mod.PROFILES.cons && mod.PROFILES.strict, 'cons and strict profiles exported');
	assert.equal(typeof mod.strictBootTok, 'function');
	assert.equal(typeof mod.evaluateStrictBoot, 'function');

	// At m = 0, s = 4500 is well under 50000; combined s + m = 50000 passes, 50001 fails.
	assert.ok(mod.strictBootTok(4500, 0) <= 50000);
	assert.equal(mod.strictBootTok(35000, 15000), 50000);
	assert.equal(mod.strictBootTok(35000, 15001), 50001);

	const ok = mod.evaluateStrictBoot({ startupTok: 35000, mcpTok: 15000, slipPct: 10.0 });
	assert.equal(ok.ok, true, JSON.stringify(ok));
	assert.equal(ok.bootTok, 50000);
	assert.equal(ok.maxSlipPct, 10.0);

	const overTok = mod.evaluateStrictBoot({ startupTok: 35001, mcpTok: 15000, slipPct: 5.0 });
	assert.equal(overTok.ok, false, 'bootTok > 50000 must fail');
	assert.ok(overTok.reasons.some((r) => /50000|boot/i.test(r)), JSON.stringify(overTok.reasons));

	const overSlip = mod.evaluateStrictBoot({ startupTok: 4000, mcpTok: 0, slipPct: 10.1 });
	assert.equal(overSlip.ok, false, 'slipPct > 10.0% must fail');
	assert.ok(overSlip.reasons.some((r) => /10\.0|slip/i.test(r)), JSON.stringify(overSlip.reasons));
});

// why: catches observation masking dropping error tails or masking the most recent k=2 observations
test('maskObservation shrinks large tool output while preserving error tails, and maskObservations keeps the last k=2 intact', async () => {
	const mod = await load();
	assert.equal(typeof mod.maskObservation, 'function');
	assert.equal(typeof mod.maskObservations, 'function');

	const filler = Array.from({ length: 120 }, (_, i) => `ok line ${i}: ${'a'.repeat(60)}`).join('\n');
	const errTail = [
		'AssertionError [ERR_ASSERTION]: expected 200 to equal 500',
		'    at testCase (tests/api.test.mjs:42:10)',
		'FAIL tests/api.test.mjs (exit code 1)',
	].join('\n');
	const bigWithErr = `${filler}\n${errTail}\n`;

	const res = mod.maskObservation(bigWithErr, { maxBytes: 1500 });
	assert.equal(res.masked, true);
	assert.ok(res.origBytes > 7000);
	assert.ok(res.maskedBytes <= 1500, `masked output ${res.maskedBytes} B exceeded 1500 B`);
	assert.equal(res.preservedErrors, true);
	assert.match(res.text, /AssertionError/, 'error line must be preserved');
	assert.match(res.text, /tests\/api\.test\.mjs:42:10/, 'stack frame must be preserved');
	assert.match(res.text, /exit code 1/, 'exit code tail must be preserved');

	const small = 'short clean output\n';
	const untouched = mod.maskObservation(small, { maxBytes: 1500 });
	assert.equal(untouched.masked, false);
	assert.equal(untouched.text, small);

	const items = [
		{ id: 't1', text: bigWithErr },
		{ id: 't2', text: filler },
		{ id: 't3', text: `${filler}\nrecent-1` },
		{ id: 't4', text: `${filler}\nrecent-2` },
	];
	const masked = mod.maskObservations(items, { keepLast: 2, maxBytes: 1500 });
	assert.equal(masked.length, 4);
	assert.equal(masked[0].masked, true);
	assert.match(masked[0].text, /AssertionError/);
	assert.equal(masked[1].masked, true);
	assert.ok(Buffer.byteLength(masked[1].text, 'utf8') <= 1500);
	assert.equal(masked[2].masked, false, 'keepLast=2 preserves second-to-last observation');
	assert.equal(masked[2].text, items[2].text);
	assert.equal(masked[3].masked, false, 'keepLast=2 preserves last observation');
	assert.equal(masked[3].text, items[3].text);
});

// why: catches wrong CoD/TALE output budget or 100K/135K runway math regression
test('codTaleBudget and runwayTurns match #52 Surface-A math and contextRotState thresholds', async () => {
	const mod = await load();
	assert.equal(typeof mod.codTaleBudget, 'function');
	assert.equal(typeof mod.runwayTurns, 'function');
	assert.equal(typeof mod.contextRotState, 'function');

	// Baseline: 44,734 start, 13,356/turn -> 4 turns to 100K, 6 turns to 135K.
	const base = mod.runwayTurns({ startTok: 44734, growthPerTurn: 13356 });
	assert.equal(base.warnTurns, 4);
	assert.equal(base.rotTurns, 6);

	// Surface-A: 36,643 start, 2,913/turn -> 21 turns to 100K, 33 turns to 135K.
	const surfA = mod.runwayTurns({ startTok: 36643, growthPerTurn: 2913 });
	assert.equal(surfA.warnTurns, 21);
	assert.equal(surfA.rotTurns, 33);

	// Context rot thresholds: <100K ok, >=100K warn, >=135K rot.
	assert.equal(mod.contextRotState({ tokens: 99999 }).state, 'ok');
	assert.equal(mod.contextRotState({ tokens: 100000 }).state, 'warn');
	assert.equal(mod.contextRotState({ tokens: 135000 }).state, 'rot');

	// CoD/TALE output budgets: strict requires RULER approval and cuts further than cons.
	const cons = mod.codTaleBudget({ baseOutTok: 3900, mode: 'cons' });
	const strictDenied = mod.codTaleBudget({ baseOutTok: 3900, mode: 'strict', rulerApproved: false });
	const strictOk = mod.codTaleBudget({ baseOutTok: 3900, mode: 'strict', rulerApproved: true });
	assert.ok(cons.outTok > 0 && cons.outTok <= 3900);
	assert.equal(strictDenied.requiresRuler, true);
	assert.equal(strictDenied.mode, 'cons', 'unapproved strict must stay in cons');
	assert.equal(strictOk.mode, 'strict');
	assert.ok(strictOk.outTok < cons.outTok && strictOk.outTok <= 1200, `strict outTok=${strictOk.outTok}`);
});

// why: catches mask52-rollback.json latch being ignored or following a symlink/corrupt file instead of failing closed
test('readRollbackLatch reads <git-common>/mask52-rollback.json and fails closed on symlink, directory, oversized, or corrupt latch', async () => {
	const mod = await load();
	assert.equal(typeof mod.readRollbackLatch, 'function');

	const common = kitTemp.makeTemp('mask52-latch-');
	const latchPath = path.join(common, 'mask52-rollback.json');

	// Absent: not latched.
	const absent = mod.readRollbackLatch(common);
	assert.equal(absent.latched, false);

	// Explicit active rollback: latched.
	fs.writeFileSync(latchPath, JSON.stringify({ active: true, reason: 'owner rollback' }) + '\n');
	const active = mod.readRollbackLatch(common);
	assert.equal(active.latched, true);
	assert.match(active.reason, /owner rollback/i);

	// Explicit inactive rollback: not latched.
	fs.writeFileSync(latchPath, JSON.stringify({ active: false }) + '\n');
	assert.equal(mod.readRollbackLatch(common).latched, false);

	// Corrupt JSON: fail-closed (latched).
	fs.writeFileSync(latchPath, '{not-json');
	const corrupt = mod.readRollbackLatch(common);
	assert.equal(corrupt.latched, true, 'corrupt latch must fail closed');

	// Oversized (>4096 B): fail-closed (latched).
	fs.writeFileSync(latchPath, JSON.stringify({ active: false, pad: 'x'.repeat(5000) }));
	const oversized = mod.readRollbackLatch(common);
	assert.equal(oversized.latched, true, 'oversized latch must fail closed');

	// Directory at latch path: fail-closed (latched).
	fs.rmSync(latchPath, { force: true });
	fs.mkdirSync(latchPath);
	const dirLatch = mod.readRollbackLatch(common);
	assert.equal(dirLatch.latched, true, 'directory at latch path must fail closed');
	fs.rmSync(latchPath, { recursive: true, force: true });

	// Symlink at latch path: fail-closed (latched), never followed.
	const outside = path.join(kitTemp.makeTemp('mask52-out-'), 'target.json');
	fs.writeFileSync(outside, JSON.stringify({ active: false }));
	let linked = true;
	try { fs.symlinkSync(outside, latchPath); } catch { linked = false; }
	if (linked) {
		const sym = mod.readRollbackLatch(common);
		assert.equal(sym.latched, true, 'symlinked latch must fail closed');
		assert.match(sym.reason, /symlink|link/i);
	}
});
