// Speed & Flow (v2.2.0): pre-b6 engine contracts (#56 HMAC handoff nonces, #57 lead rotation meter,
// #59 b5b-shadow.jsonl & routing gate, #60 deterministic index, #61 watchdog S1/S2 zombie detector,
// #62 manifest/handoff parity & rollback latches).
import { test } from './harness.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import kitTemp from '../project/.claude/kit-temp.cjs';
import {
	signHandoff,
	verifyHandoff,
	evaluateRotationMeter,
	B5B_SESS_KEYS,
	appendB5bShadowRow,
	evaluateB5bRouting,
	buildDeterministicIndex,
	saveDeterministicIndex,
	loadDeterministicIndex,
	scanWatchdogZombies,
	checkManifestHandoffParity,
} from '../user/kit-tools/pre-b6-engine.mjs';

kitTemp.sessionRoot();

const isAscii = (s) => /^[\x20-\x7e]+$/.test(s);
const errText = (r) => String((r && (r.code || r.reason || r.error)) || '');

function makeLink(target, linkPath) {
	try {
		fs.symlinkSync(target, linkPath, 'file');
	} catch {
		const dir = kitTemp.makeTemp('pre-b6-link-target-');
		fs.symlinkSync(dir, linkPath, 'junction');
	}
}

// --- #56: HMAC handoff nonces ---

// why: catches #56 HMAC handoff roundtrip, replay protection, tamper/staleness rejection, strict types, family mapping, and rollback latch
test('#56 signHandoff and verifyHandoff enforce roundtrip, nonce replay, context/staleness, strict types, family mapping, and rollback latches', () => {
	const dir = kitTemp.makeTemp('pre-b6-hs56-');
	const spentFile = path.join(dir, 'hs56-spent-nonces.json');
	const rollbackDir = path.join(dir, 'rollback');
	fs.mkdirSync(rollbackDir, { recursive: true });
	const hmacKey = 'k'.repeat(32);
	const nowMs = 1_700_000_000_000;

	// 1. Valid roundtrip records nonce in spentFile
	const signed = signHandoff({ context: 'build-u4', family: 'claude', step: 1, strict: true }, hmacKey, { nowMs });
	assert.ok(signed && typeof signed === 'object', 'signHandoff returns an object');
	assert.equal(signed.at, nowMs, 'signed.at records nowMs');
	assert.ok(typeof signed.nonce === 'string' && signed.nonce.length > 0, 'signed carries a nonce');

	const okRes = verifyHandoff(signed, hmacKey, { spentFile, rollbackDir, nowMs: nowMs + 1000, expectContext: 'build-u4' });
	assert.equal(okRes.ok, true, `valid roundtrip must succeed: ${JSON.stringify(okRes)}`);
	assert.equal(fs.existsSync(spentFile), true, 'spentFile hs56-spent-nonces.json is created');
	assert.ok(fs.readFileSync(spentFile, 'utf8').includes(signed.nonce), 'spentFile records the spent nonce');

	// 2. Replay of the same nonce fails closed
	const replay = verifyHandoff(signed, hmacKey, { spentFile, rollbackDir, nowMs: nowMs + 2000, expectContext: 'build-u4' });
	assert.equal(replay.ok, false, 'replay of the same nonce must fail closed');

	// 3. Tampered context or mismatched expectContext fails closed
	const fresh1 = signHandoff({ context: 'build-u4', family: 'claude', step: 2, strict: true }, hmacKey, { nowMs });
	const wrongCtx = verifyHandoff(fresh1, hmacKey, { spentFile, rollbackDir, nowMs: nowMs + 1000, expectContext: 'other-build' });
	assert.equal(wrongCtx.ok, false, 'mismatched expectContext must fail closed');
	const tampered = { ...fresh1, context: 'tampered-ctx' };
	const tamperedRes = verifyHandoff(tampered, hmacKey, { spentFile, rollbackDir, nowMs: nowMs + 1000, expectContext: 'tampered-ctx' });
	assert.equal(tamperedRes.ok, false, 'tampered context must fail HMAC verification');

	// 4. Stale signed.at (>120m or <0) fails closed
	const staleRes = verifyHandoff(fresh1, hmacKey, { spentFile, rollbackDir, nowMs: nowMs + 121 * 60 * 1000, expectContext: 'build-u4' });
	assert.equal(staleRes.ok, false, 'signed.at older than 120m must fail closed');
	const negAt = { ...fresh1, at: -1 };
	const negRes = verifyHandoff(negAt, hmacKey, { spentFile, rollbackDir, nowMs: nowMs + 1000, expectContext: 'build-u4' });
	assert.equal(negRes.ok, false, 'negative signed.at (<0) must fail closed');

	// 5. Strict integer/boolean validation
	const floatAt = verifyHandoff({ ...fresh1, at: nowMs + 0.5 }, hmacKey, { spentFile, rollbackDir, nowMs: nowMs + 1000, expectContext: 'build-u4' });
	assert.equal(floatAt.ok, false, 'non-integer signed.at must fail closed');
	const boolAt = verifyHandoff({ ...fresh1, at: true }, hmacKey, { spentFile, rollbackDir, nowMs: nowMs + 1000, expectContext: 'build-u4' });
	assert.equal(boolAt.ok, false, 'boolean signed.at must fail closed');
	const badNow = verifyHandoff(fresh1, hmacKey, { spentFile, rollbackDir, nowMs: 123.45, expectContext: 'build-u4' });
	assert.equal(badNow.ok, false, 'non-integer nowMs must fail closed');

	// 6. Canonical family mapping (claude/gemini/grok/openai)
	for (const [raw, canon] of [['Claude', 'claude'], ['GEMINI', 'gemini'], ['Grok', 'grok'], ['OpenAI', 'openai']]) {
		const rb = kitTemp.makeTemp('pre-b6-fam-rb-');
		const sf = path.join(rb, 'hs56-spent-nonces.json');
		const s = signHandoff({ context: 'fam-check', family: raw, step: 1, strict: true }, hmacKey, { nowMs });
		const v = verifyHandoff(s, hmacKey, { spentFile: sf, rollbackDir: rb, nowMs: nowMs + 500, expectContext: 'fam-check' });
		assert.equal(v.ok, true, `canonical family ${raw} -> ${canon} must verify: ${JSON.stringify(v)}`);
		assert.equal(v.family ?? s.family, canon, `family ${raw} maps to canonical ${canon}`);
	}
	const badFamDir = kitTemp.makeTemp('pre-b6-badfam-');
	let badFamRejected = false;
	try {
		const sBad = signHandoff({ context: 'fam-check', family: 'unknown-vendor', step: 1, strict: true }, hmacKey, { nowMs });
		const vBad = verifyHandoff(sBad, hmacKey, { spentFile: path.join(badFamDir, 'hs56-spent-nonces.json'), rollbackDir: badFamDir, nowMs: nowMs + 500, expectContext: 'fam-check' });
		badFamRejected = vBad.ok === false;
	} catch {
		badFamRejected = true;
	}
	assert.equal(badFamRejected, true, 'unknown model family must fail closed');

	// 7. Missing rollbackDir returns ROLLBACK_DIR_REQUIRED
	const fresh2 = signHandoff({ context: 'build-u4', family: 'claude', step: 3, strict: true }, hmacKey, { nowMs });
	const noRb = verifyHandoff(fresh2, hmacKey, { spentFile, nowMs: nowMs + 1000, expectContext: 'build-u4' });
	assert.equal(noRb.ok, false, 'missing rollbackDir must fail closed');
	assert.match(errText(noRb), /ROLLBACK_DIR_REQUIRED/, `expected ROLLBACK_DIR_REQUIRED, got ${JSON.stringify(noRb)}`);

	// 8. Active rollback latch rejects even a fresh valid handoff
	const latchedRb = kitTemp.makeTemp('pre-b6-hs56-latch-');
	fs.writeFileSync(path.join(latchedRb, 'hs56-rollback.json'), JSON.stringify({ active: true, reason: 'test-latch' }));
	const fresh3 = signHandoff({ context: 'build-u4', family: 'claude', step: 4, strict: true }, hmacKey, { nowMs });
	const latchedRes = verifyHandoff(fresh3, hmacKey, { spentFile: path.join(latchedRb, 'hs56-spent-nonces.json'), rollbackDir: latchedRb, nowMs: nowMs + 1000, expectContext: 'build-u4' });
	assert.equal(latchedRes.ok, false, 'active rollback latch must reject valid handoff');
});

// --- #57: Lead rotation meter ---

// why: catches #57 200K/235K rotation thresholds, 100K/135K shadow-only mode, active 100K rollback latch, and runway input validation
test('#57 evaluateRotationMeter enforces 200K/235K thresholds, 100K/135K shadow-only mode, active 100K cap rollback, and runway validation', () => {
	const rbOk = kitTemp.makeTemp('pre-b6-rot-ok-');

	// 1. Confirmed 200K/235K thresholds
	const under = evaluateRotationMeter({ tokens: 180000, softWarn: 200000, hardRotate: 235000, mode: 'active', nS: 4 }, { rollbackDir: rbOk });
	assert.equal(under.ok, true, `under 200K succeeds: ${JSON.stringify(under)}`);
	assert.equal(Boolean(under.softWarn || under.warn), false, 'under 200K does not softWarn');
	assert.equal(Boolean(under.hardRotate || under.rotate), false, 'under 200K does not hardRotate');

	const warn = evaluateRotationMeter({ tokens: 205000, softWarn: 200000, hardRotate: 235000, mode: 'active', nS: 4 }, { rollbackDir: rbOk });
	assert.equal(warn.ok, true, `at 205K succeeds: ${JSON.stringify(warn)}`);
	assert.equal(Boolean(warn.softWarn || warn.warn || warn.action === 'warn'), true, 'at 205K triggers softWarn');
	assert.equal(Boolean(warn.hardRotate || warn.rotate || warn.action === 'rotate'), false, 'at 205K does not hardRotate');

	const hard = evaluateRotationMeter({ tokens: 235000, softWarn: 200000, hardRotate: 235000, mode: 'active', nS: 4 }, { rollbackDir: rbOk });
	assert.equal(hard.ok, true, `at 235K succeeds: ${JSON.stringify(hard)}`);
	assert.equal(Boolean(hard.hardRotate || hard.rotate || hard.action === 'rotate'), true, 'at 235K triggers hardRotate');

	// 2. 100K/135K shadow-only mode never emits active rotations
	const shadowRes = evaluateRotationMeter({ tokens: 140000, softWarn: 100000, hardRotate: 135000, mode: 'shadow', nS: 4 }, { rollbackDir: rbOk });
	assert.equal(shadowRes.ok, true, `shadow mode succeeds: ${JSON.stringify(shadowRes)}`);
	assert.deepEqual(shadowRes.emittedRotations, [], '100K/135K shadow mode must return emittedRotations: []');

	// 3. Active 100K cap fails closed with INVALID_ROTATION_CAP and writes rot200k-rollback.json
	const rbLatch = kitTemp.makeTemp('pre-b6-rot-latch-');
	const badCap = evaluateRotationMeter({ tokens: 120000, softWarn: 100000, hardRotate: 135000, mode: 'active', nS: 4 }, { rollbackDir: rbLatch });
	assert.equal(badCap.ok, false, 'active 100K cap must fail closed');
	assert.match(errText(badCap), /INVALID_ROTATION_CAP/, `expected INVALID_ROTATION_CAP, got ${JSON.stringify(badCap)}`);
	assert.equal(fs.existsSync(path.join(rbLatch, 'rot200k-rollback.json')), true, 'rot200k-rollback.json must be written on active 100K cap');

	// 4. Invalid runway input (nS: 0) fails with INVALID_RUNWAY_INPUT
	const badRunway = evaluateRotationMeter({ tokens: 150000, softWarn: 200000, hardRotate: 235000, mode: 'active', nS: 0 }, { rollbackDir: rbOk });
	assert.equal(badRunway.ok, false, 'nS: 0 must fail closed');
	assert.match(errText(badRunway), /INVALID_RUNWAY_INPUT/, `expected INVALID_RUNWAY_INPUT, got ${JSON.stringify(badRunway)}`);
});

// --- #59: b5b-shadow.jsonl & routing gate ---

// why: catches #59 13-key B5B_SESS_KEYS whitelist, <=400B pure ASCII shadow rows, symlink/evRef/undefined/oversize rejection, and rollback latch
test('#59 B5B_SESS_KEYS, appendB5bShadowRow, and evaluateB5bRouting enforce 13-key whitelist, <=400B ASCII, and rollback latches', () => {
	const keys = Array.isArray(B5B_SESS_KEYS) ? B5B_SESS_KEYS : [...B5B_SESS_KEYS];
	assert.equal(keys.length, 13, `B5B_SESS_KEYS must have exactly 13 whitelisted keys, got ${keys.length}`);
	assert.equal(new Set(keys).size, 13, 'B5B_SESS_KEYS must contain 13 unique keys');

	const dir = kitTemp.makeTemp('pre-b6-b5b-');
	const rbOk = path.join(dir, 'rb-ok');
	fs.mkdirSync(rbOk, { recursive: true });
	const shadowFile = path.join(dir, 'b5b-shadow.jsonl');

	const validSess = { [keys[0]]: 'v1', [keys[1]]: 2 };
	const validRow = { at: '2026-12-14T13:00:00Z', route: 'fast', sess: validSess };
	const appOk = appendB5bShadowRow(shadowFile, validRow, { rollbackDir: rbOk });
	assert.equal(appOk.ok, true, `valid <=400B ASCII row must succeed: ${JSON.stringify(appOk)}`);
	const written = fs.readFileSync(shadowFile, 'utf8').trim().split('\n');
	assert.equal(written.length, 1, 'one shadow row written');
	assert.ok(Buffer.byteLength(written[0], 'utf8') <= 400 && isAscii(written[0]), 'written row is <=400B pure ASCII');

	const evalOk = evaluateB5bRouting([validRow], { rollbackDir: rbOk });
	assert.equal(evalOk.ok, true, `evaluateB5bRouting accepts valid rows: ${JSON.stringify(evalOk)}`);

	// Rejects >400B, non-ASCII, evRef, undefined-dropped field, non-whitelisted sess key, and latches b5b-routing-rollback.json
	const badCases = [
		['oversize >400B', { at: '2026-12-14T13:00:00Z', route: 'x'.repeat(420), sess: validSess }],
		['non-ASCII', { at: '2026-12-14T13:00:00Z', route: 'caf\u00e9', sess: validSess }],
		['evRef key', { at: '2026-12-14T13:00:00Z', route: 'fast', evRef: 'ev-1', sess: validSess }],
		['undefined-dropped field', { at: '2026-12-14T13:00:00Z', route: 'fast', dropped: undefined, sess: validSess }],
		['non-whitelisted sess key', { at: '2026-12-14T13:00:00Z', route: 'fast', sess: { ...validSess, rogueSessKey: 1 } }],
	];
	for (const [label, badRow] of badCases) {
		const sub = kitTemp.makeTemp('pre-b6-b5b-bad-');
		const rb = path.join(sub, 'rb');
		fs.mkdirSync(rb, { recursive: true });
		const f = path.join(sub, 'b5b-shadow.jsonl');
		const res = appendB5bShadowRow(f, badRow, { rollbackDir: rb });
		assert.equal(res.ok, false, `appendB5bShadowRow must reject ${label}`);
		assert.equal(fs.existsSync(path.join(rb, 'b5b-routing-rollback.json')), true, `b5b-routing-rollback.json must latch on ${label}`);
	}

	// Symlink target rejected and latched
	const symDir = kitTemp.makeTemp('pre-b6-b5b-sym-');
	const rbSym = path.join(symDir, 'rb');
	fs.mkdirSync(rbSym, { recursive: true });
	const realTarget = path.join(symDir, 'real.jsonl');
	fs.writeFileSync(realTarget, '');
	const linkFile = path.join(symDir, 'link.jsonl');
	makeLink(realTarget, linkFile);
	const symRes = appendB5bShadowRow(linkFile, validRow, { rollbackDir: rbSym });
	assert.equal(symRes.ok, false, 'appendB5bShadowRow must reject symlink target');
	assert.equal(fs.existsSync(path.join(rbSym, 'b5b-routing-rollback.json')), true, 'b5b-routing-rollback.json must latch on symlink target');
});

// --- #60: Deterministic index ---

// why: catches #60 deterministic detSha excluding timings, save/reload roundtrip, corrupt/mismatched failure, and ROLLBACK_DIR_REQUIRED
test('#60 buildDeterministicIndex, saveDeterministicIndex, and loadDeterministicIndex keep timings outside detSha and fail closed on corruption', () => {
	const dir = kitTemp.makeTemp('pre-b6-idx-');
	const rb = path.join(dir, 'rb');
	fs.mkdirSync(rb, { recursive: true });
	const f1 = path.join(dir, 'a.txt');
	const f2 = path.join(dir, 'b.txt');
	const f3 = path.join(dir, 'c.txt');
	fs.writeFileSync(f1, 'alpha\n');
	fs.writeFileSync(f2, 'beta\n');
	fs.writeFileSync(f3, 'gamma\n');

	// Identical content with different timing yields identical detSha
	const idx1 = buildDeterministicIndex([f1, f2], { nowMs: 1000, durationMs: 5 });
	const idx2 = buildDeterministicIndex([f2, f1], { nowMs: 999999, durationMs: 420 });
	assert.ok(typeof idx1.detSha === 'string' && idx1.detSha.length >= 16, 'detSha is a hex digest string');
	assert.equal(idx1.detSha, idx2.detSha, 'identical content with different timing/order yields identical detSha');

	// Save + reload roundtrip passes
	const indexFile = path.join(dir, 'det-index.json');
	saveDeterministicIndex(indexFile, idx1);
	assert.equal(fs.existsSync(indexFile), true, 'index file saved');
	const loaded = loadDeterministicIndex(indexFile, [f1, f2], { rollbackDir: rb });
	assert.equal(loaded.ok, true, `reload roundtrip must pass: ${JSON.stringify(loaded)}`);

	// Mismatched expectedFiles fails closed
	const mismatch = loadDeterministicIndex(indexFile, [f1, f3], { rollbackDir: rb });
	assert.equal(mismatch.ok, false, 'mismatched expectedFiles must fail closed');

	// Corrupt or null index fails closed
	const nullFile = path.join(dir, 'null-index.json');
	fs.writeFileSync(nullFile, 'null');
	assert.equal(loadDeterministicIndex(nullFile, [f1, f2], { rollbackDir: rb }).ok, false, 'null index must fail closed');
	const corruptFile = path.join(dir, 'corrupt-index.json');
	fs.writeFileSync(corruptFile, '{not valid json');
	assert.equal(loadDeterministicIndex(corruptFile, [f1, f2], { rollbackDir: rb }).ok, false, 'corrupt index must fail closed');

	// Missing rollbackDir returns ROLLBACK_DIR_REQUIRED
	const noRb = loadDeterministicIndex(indexFile, [f1, f2], {});
	assert.equal(noRb.ok, false, 'missing rollbackDir must fail closed');
	assert.match(errText(noRb), /ROLLBACK_DIR_REQUIRED/, `expected ROLLBACK_DIR_REQUIRED, got ${JSON.stringify(noRb)}`);
});

// --- #61: Watchdog S1/S2 zombie detector ---

// why: catches #61 S1/S2 zombie detection, <=400B pure ASCII triage-spans.jsonl schema with 0 evRef, autoKills === 0, and symlink rejection
test('#61 scanWatchdogZombies detects S1/S2 zombies, writes <=400B ASCII triage-spans.jsonl with 0 evRef, enforces autoKills === 0, and rejects symlinks', () => {
	const dir = kitTemp.makeTemp('pre-b6-wd-');
	const rb = path.join(dir, 'rb');
	fs.mkdirSync(rb, { recursive: true });
	const spanFile = path.join(dir, 'triage-spans.jsonl');
	const nowMs = 1_700_000_000_000;

	const runs = [
		{ spanId: 'span-healthy', stage: 'S1', status: 'running', startedAt: nowMs - 5_000, lastHeartbeatAt: nowMs - 1_000, canary: false },
		{ spanId: 'span-z-s1', stage: 'S1', status: 'running', startedAt: nowMs - 45 * 60 * 1000, lastHeartbeatAt: nowMs - 45 * 60 * 1000, canary: false },
		{ spanId: 'span-z-s2', stage: 'S2', status: 'running', startedAt: nowMs - 60 * 60 * 1000, lastHeartbeatAt: nowMs - 60 * 60 * 1000, canary: true },
	];

	const res = scanWatchdogZombies(runs, { nowMs, spanFile, rollbackDir: rb });
	assert.equal(res.ok, true, `scanWatchdogZombies succeeds: ${JSON.stringify(res)}`);
	assert.equal(res.autoKills, 0, 'autoKills must always be 0');
	assert.equal(res.zombies.length, 2, 'detects both S1 and S2 zombies and excludes healthy run');

	const rawLines = fs.readFileSync(spanFile, 'utf8').trim().split('\n');
	assert.equal(rawLines.length, 2, 'writes one triage-spans.jsonl row per detected zombie');
	const expectedKeys = ['ageMs', 'at', 'canary', 'spanId', 'stage', 'status'];
	for (const line of rawLines) {
		assert.ok(Buffer.byteLength(line, 'utf8') <= 400 && isAscii(line), `triage span row must be <=400B pure ASCII: ${line}`);
		const row = JSON.parse(line);
		assert.deepEqual(Object.keys(row).sort(), expectedKeys, 'row has exact {at, spanId, status, ageMs, stage, canary} schema');
		assert.equal('evRef' in row, false, '0 evRef keys allowed in triage-spans.jsonl');
	}

	// Rejects symlink spanFile
	const realSpan = path.join(dir, 'real-span.jsonl');
	fs.writeFileSync(realSpan, '');
	const linkSpan = path.join(dir, 'link-span.jsonl');
	makeLink(realSpan, linkSpan);
	const symRes = scanWatchdogZombies(runs, { nowMs, spanFile: linkSpan, rollbackDir: rb });
	assert.equal(symRes.ok, false, 'scanWatchdogZombies must reject symlink spanFile');
	assert.equal(fs.readFileSync(realSpan, 'utf8'), '', 'nothing written through symlink spanFile');
});

// --- #62: Manifest/handoff parity & rollback latches ---

// why: catches #62 null manifest rollback latch, ROLLBACK_DIR_REQUIRED, multi-marker dedup, and expectBuild tied to handoffPath
test('#62 checkManifestHandoffParity latches hub-ops-rollback.json on null manifest, requires rollbackDir, dedups markers, and ties expectBuild to handoffPath', () => {
	const baseHandoff = {
		handoffPath: 'docs/handoffs/build-42.md',
		expectBuild: 'build-42',
		markers: ['M1', 'M2', 'M1', 'M2'],
	};
	const baseManifest = {
		build: 'build-42',
		handoffPath: 'docs/handoffs/build-42.md',
		markers: ['M1', 'M2'],
	};

	// 1. Missing rollbackDir returns ROLLBACK_DIR_REQUIRED
	const noRb = checkManifestHandoffParity(baseManifest, baseHandoff, {});
	assert.equal(noRb.ok, false, 'missing rollbackDir must fail closed');
	assert.match(errText(noRb), /ROLLBACK_DIR_REQUIRED/, `expected ROLLBACK_DIR_REQUIRED, got ${JSON.stringify(noRb)}`);

	// 2. Null manifest fails closed and latches hub-ops-rollback.json
	const rbNull = kitTemp.makeTemp('pre-b6-par-null-');
	const nullRes = checkManifestHandoffParity(null, baseHandoff, { rollbackDir: rbNull });
	assert.equal(nullRes.ok, false, 'null manifest must fail closed');
	assert.equal(fs.existsSync(path.join(rbNull, 'hub-ops-rollback.json')), true, 'hub-ops-rollback.json must latch on null manifest');

	// 3. Valid parity with multi-marker dedup passes
	const rbOk = kitTemp.makeTemp('pre-b6-par-ok-');
	const okRes = checkManifestHandoffParity(baseManifest, baseHandoff, { rollbackDir: rbOk });
	assert.equal(okRes.ok, true, `valid parity with duplicate markers should dedup and pass: ${JSON.stringify(okRes)}`);
	if (Array.isArray(okRes.markers)) {
		assert.deepEqual(okRes.markers, ['M1', 'M2'], 'duplicate markers are deduplicated');
	}

	// 4. expectBuild tied to handoffPath rejects mismatch
	const rbMis = kitTemp.makeTemp('pre-b6-par-mis-');
	const mismatched = checkManifestHandoffParity(
		{ build: 'build-99', handoffPath: 'docs/handoffs/build-42.md', markers: ['M1', 'M2'] },
		{ handoffPath: 'docs/handoffs/build-42.md', expectBuild: 'build-99', markers: ['M1', 'M2'] },
		{ rollbackDir: rbMis },
	);
	assert.equal(mismatched.ok, false, 'expectBuild not matching handoffPath must fail closed');
	assert.equal(fs.existsSync(path.join(rbMis, 'hub-ops-rollback.json')), true, 'hub-ops-rollback.json latches on expectBuild/handoffPath mismatch');
});
