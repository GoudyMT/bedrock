// U8 (SCANNERS-RECALL v2.5.0, #181): Memory Canary Receipt contract & fail-closed verifier tests.
import { test } from './harness.mjs';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { spawnSync } from 'node:child_process';
import kitTemp from '../project/.claude/kit-temp.cjs';

kitTemp.sessionRoot();

const MOD = path.resolve('user/kit-tools/memory-canary.mjs');

async function loadCanary() {
	assert.ok(fs.existsSync(MOD), 'user/kit-tools/memory-canary.mjs does not exist yet');
	return import(pathToFileURL(MOD).href);
}

const makeDir = () => fs.realpathSync.native(kitTemp.makeTemp('mem-canary-'));
const git = (cwd, ...a) => {
	const r = spawnSync('git', ['-C', cwd, '-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'core.autocrlf=false', ...a], { encoding: 'utf8' });
	assert.equal(r.status, 0, `git ${a.join(' ')}: ${r.stderr}`);
	return r.stdout.trim();
};

function makeGuardKey(rootDir, name = 'memory-canary.key') {
	const guardDir = path.join(rootDir, 'kit-guard');
	fs.mkdirSync(guardDir, { recursive: true });
	const keyPath = path.join(guardDir, name);
	fs.writeFileSync(keyPath, crypto.randomBytes(32), { mode: 0o600 });
	return keyPath;
}

const HEAD_SHA = 'a1b2c3d4e5f60718293a4b5c6d7e8f9012345678';
const OTHER_SHA = '9876543210fedcba0987654321fedcba09876543';
const INJECTED_HASH = crypto.createHash('sha256').update('canary-payload-v1', 'utf8').digest('hex');

// why: guard proof: memory-canary.mjs exports exact 7-field 400B receipt API with zero sqlite or env bypasses
test('U8 memory-canary.mjs exports exact 7-field 400B receipt API with zero sqlite or env bypasses', async () => {
	const mod = await loadCanary();
	assert.equal(mod.CANARY_RECEIPT_MAX_BYTES, 400);
	assert.deepEqual(
		[...mod.CANARY_RECEIPT_FIELDS],
		['canaryId', 'headSha', 'injectedHash', 'detected', 'leaked', 'checkedAt', 'hmac'],
	);
	for (const fn of [
		'resolveCanaryKeyPath',
		'readCanaryKey',
		'signCanaryReceipt',
		'writeCanaryReceiptFile',
		'validateCanaryReceiptShape',
		'verifyCanaryReceipt',
		'verifyCanaryReceiptFile',
	]) {
		assert.equal(typeof mod[fn], 'function', `memory-canary.mjs must export ${fn}`);
	}
	const src = fs.readFileSync(MOD, 'utf8');
	assert.ok(!new RegExp(`node:${'sql'}ite`).test(src), 'memory-canary.mjs must never import node:sqlite');
	assert.doesNotMatch(src, /process\.env/, 'memory-canary.mjs must have zero env-var bypasses');
	assert.ok(!/\bfetch\s*\(/.test(src), 'memory-canary.mjs must not perform network calls');
});

// why: catches broken sign/verify roundtrip, exact-7-field drift, leaked===true fail-open, or headSha mismatch acceptance
test('U8 memory-canary.mjs allows valid exact-7-field receipt and denies leaked, mismatched headSha, missing/extra fields, and forged HMAC', async () => {
	const mod = await loadCanary();
	const dir = makeDir();
	const keyPath = makeGuardKey(dir);
	const receiptPath = path.join(dir, 'canary-receipt.json');
	const logs = [];
	const logger = (entry) => logs.push(entry);

	const fields = {
		canaryId: 'can-u8-001',
		headSha: HEAD_SHA,
		injectedHash: INJECTED_HASH,
		detected: false,
		leaked: false,
		checkedAt: '2026-12-23T17:00:00.000Z',
	};

	const signed = mod.writeCanaryReceiptFile(receiptPath, fields, { keyPath, stopAt: dir });
	assert.deepEqual(Object.keys(signed).sort(), [...mod.CANARY_RECEIPT_FIELDS].sort());
	assert.match(signed.hmac, /^[0-9a-f]{64}$/);

	const raw = fs.readFileSync(receiptPath, 'utf8');
	assert.ok(Buffer.byteLength(raw, 'utf8') <= 400, 'receipt file must be <= 400 B');
	assert.ok(/^[\x20-\x7e\r\n]*$/.test(raw), 'receipt file must be pure ASCII');

	// ALLOW: valid HMAC, leaked===false, matching 40-hex headSha, <=400B pure ASCII, regular file nlink===1.
	const okRes = mod.verifyCanaryReceiptFile(receiptPath, { expectedHeadSha: HEAD_SHA, keyPath, stopAt: dir, logger });
	assert.equal(okRes.ok, true);
	assert.equal(okRes.allowed, true);
	assert.equal(okRes.leaked, false);
	assert.equal(okRes.reason, null);

	// ALLOW when detected===true as long as leaked===false.
	const detPath = path.join(dir, 'canary-detected.json');
	mod.writeCanaryReceiptFile(detPath, { ...fields, detected: true, leaked: false }, { keyPath, stopAt: dir });
	const detRes = mod.verifyCanaryReceiptFile(detPath, { expectedHeadSha: HEAD_SHA, keyPath, stopAt: dir });
	assert.equal(detRes.ok, true);
	assert.equal(detRes.allowed, true);

	// DENY when leaked === true (even with valid HMAC and matching headSha).
	const leakedPath = path.join(dir, 'canary-leaked.json');
	mod.writeCanaryReceiptFile(leakedPath, { ...fields, detected: true, leaked: true }, { keyPath, stopAt: dir });
	const leakRes = mod.verifyCanaryReceiptFile(leakedPath, { expectedHeadSha: HEAD_SHA, keyPath, stopAt: dir, logger });
	assert.equal(leakRes.ok, false);
	assert.equal(leakRes.allowed, false);
	assert.equal(leakRes.leaked, true);
	assert.equal(leakRes.reason, 'canary_leaked');

	// DENY when headSha mismatches expectedHeadSha or expectedHeadSha is missing/invalid.
	const badHead = mod.verifyCanaryReceiptFile(receiptPath, { expectedHeadSha: OTHER_SHA, keyPath, stopAt: dir });
	assert.equal(badHead.ok, false);
	assert.equal(badHead.allowed, false);
	assert.equal(badHead.reason, 'head_sha_mismatch');

	const missingHead = mod.verifyCanaryReceiptFile(receiptPath, { keyPath, stopAt: dir });
	assert.equal(missingHead.ok, false);
	assert.equal(missingHead.allowed, false);

	// DENY extra field or missing field (exact 7 fields only).
	const extraPath = path.join(dir, 'canary-extra.json');
	fs.writeFileSync(extraPath, JSON.stringify({ ...signed, extra: 1 }));
	const extraRes = mod.verifyCanaryReceiptFile(extraPath, { expectedHeadSha: HEAD_SHA, keyPath, stopAt: dir });
	assert.equal(extraRes.ok, false);
	assert.equal(extraRes.allowed, false);

	const missingField = { ...signed };
	delete missingField.detected;
	const missingFieldPath = path.join(dir, 'canary-missing-field.json');
	fs.writeFileSync(missingFieldPath, JSON.stringify(missingField));
	const mfRes = mod.verifyCanaryReceiptFile(missingFieldPath, { expectedHeadSha: HEAD_SHA, keyPath, stopAt: dir });
	assert.equal(mfRes.ok, false);
	assert.equal(mfRes.allowed, false);

	// Strict 64-hex HMAC check BEFORE timingSafeEqual: non-hex, short, uppercase, and forged 64-hex must all DENY cleanly.
	const badHmacs = [
		'z'.repeat(64),
		'abcd',
		signed.hmac.toUpperCase(),
		'0'.repeat(64),
		`${signed.hmac.slice(0, 63)}${signed.hmac.endsWith('0') ? '1' : '0'}`,
	];
	for (const badHmac of badHmacs) {
		const forgedPath = path.join(dir, 'canary-forged.json');
		fs.writeFileSync(forgedPath, JSON.stringify({ ...signed, hmac: badHmac }));
		const res = mod.verifyCanaryReceiptFile(forgedPath, { expectedHeadSha: HEAD_SHA, keyPath, stopAt: dir });
		assert.equal(res.ok, false, `bad hmac ${badHmac.slice(0, 8)} must deny`);
		assert.equal(res.allowed, false);
		assert.equal(res.reason, 'invalid_hmac');
	}

	// Tampered payload field with original HMAC must DENY.
	const tamperedPath = path.join(dir, 'canary-tampered.json');
	fs.writeFileSync(tamperedPath, JSON.stringify({ ...signed, canaryId: 'can-tampered' }));
	const tampRes = mod.verifyCanaryReceiptFile(tamperedPath, { expectedHeadSha: HEAD_SHA, keyPath, stopAt: dir });
	assert.equal(tampRes.ok, false);
	assert.equal(tampRes.reason, 'invalid_hmac');
	assert.ok(logs.length >= 2, 'logger receives clean audit log entries');
});

// why: catches fail-open on >400B, non-ASCII, hardlinks, symlinks/junctions, missing files, or agent-writable key paths
test('U8 memory-canary.mjs fails closed on >400B, non-ASCII, hardlink, symlink/junction, missing file/key, and working-tree key paths', async () => {
	const mod = await loadCanary();
	const dir = makeDir();
	const keyPath = makeGuardKey(dir);
	const receiptPath = path.join(dir, 'receipt.json');

	const signed = mod.writeCanaryReceiptFile(receiptPath, {
		canaryId: 'can-fs-001',
		headSha: HEAD_SHA,
		injectedHash: INJECTED_HASH,
		detected: false,
		leaked: false,
		checkedAt: '2026-12-23T17:00:00.000Z',
	}, { keyPath, stopAt: dir });

	// > 400 B rejected.
	const bigPath = path.join(dir, 'big.json');
	const rawSigned = JSON.stringify(signed);
	fs.writeFileSync(bigPath, `${' '.repeat(401 - rawSigned.length)}${rawSigned}`);
	assert.ok(fs.statSync(bigPath).size > 400);
	const bigRes = mod.verifyCanaryReceiptFile(bigPath, { expectedHeadSha: HEAD_SHA, keyPath, stopAt: dir });
	assert.equal(bigRes.ok, false);
	assert.equal(bigRes.reason, 'file_oversize');

	// Non-ASCII rejected.
	const nonAsciiPath = path.join(dir, 'nonascii.json');
	fs.writeFileSync(nonAsciiPath, JSON.stringify({ ...signed, canaryId: 'can-\u00e9' }), 'utf8');
	const nonAsciiRes = mod.verifyCanaryReceiptFile(nonAsciiPath, { expectedHeadSha: HEAD_SHA, keyPath, stopAt: dir });
	assert.equal(nonAsciiRes.ok, false);
	assert.equal(nonAsciiRes.reason, 'non_ascii');

	// Hardlink (nlink !== 1) on receipt rejected.
	const hlPath = path.join(dir, 'receipt-hl.json');
	fs.linkSync(receiptPath, hlPath);
	const hlRes = mod.verifyCanaryReceiptFile(receiptPath, { expectedHeadSha: HEAD_SHA, keyPath, stopAt: dir });
	assert.equal(hlRes.ok, false);
	assert.equal(hlRes.reason, 'hardlink_rejected');
	fs.unlinkSync(hlPath);

	// Symlink / junction ancestor on receipt rejected.
	const realSub = path.join(dir, 'real-sub');
	fs.mkdirSync(realSub, { recursive: true });
	const realRec = path.join(realSub, 'r.json');
	mod.writeCanaryReceiptFile(realRec, {
		canaryId: 'can-sym-001',
		headSha: HEAD_SHA,
		injectedHash: INJECTED_HASH,
		detected: false,
		leaked: false,
		checkedAt: '2026-12-23T17:00:00.000Z',
	}, { keyPath, stopAt: dir });
	const linkSub = path.join(dir, 'link-sub');
	fs.symlinkSync(realSub, linkSub, process.platform === 'win32' ? 'junction' : 'dir');
	const symRes = mod.verifyCanaryReceiptFile(path.join(linkSub, 'r.json'), { expectedHeadSha: HEAD_SHA, keyPath, stopAt: dir });
	assert.equal(symRes.ok, false);
	assert.equal(symRes.reason, 'symlink_rejected');

	// Symlink / junction under kit-guard for keyPath rejected.
	const realGuardSub = path.join(dir, 'real-guard-key');
	fs.mkdirSync(realGuardSub, { recursive: true });
	fs.writeFileSync(path.join(realGuardSub, 'canary.key'), crypto.randomBytes(32));
	const linkGuardSub = path.join(dir, 'kit-guard', 'linked');
	fs.symlinkSync(realGuardSub, linkGuardSub, process.platform === 'win32' ? 'junction' : 'dir');
	const symGuardKeyRes = mod.verifyCanaryReceiptFile(receiptPath, { expectedHeadSha: HEAD_SHA, keyPath: path.join(linkGuardSub, 'canary.key'), stopAt: dir });
	assert.equal(symGuardKeyRes.ok, false);
	assert.equal(symGuardKeyRes.reason, 'symlink_rejected');

	// Missing receipt and missing key fail closed cleanly.
	const logs = [];
	const missRec = mod.verifyCanaryReceiptFile(path.join(dir, 'does-not-exist.json'), {
		expectedHeadSha: HEAD_SHA,
		keyPath,
		stopAt: dir,
		logger: (e) => logs.push(e),
	});
	assert.equal(missRec.ok, false);
	assert.equal(missRec.reason, 'missing_receipt');
	assert.equal(logs.at(-1).decision, 'deny');

	const missKey = mod.verifyCanaryReceiptFile(receiptPath, {
		expectedHeadSha: HEAD_SHA,
		keyPath: path.join(dir, 'kit-guard', 'absent.key'),
		stopAt: dir,
	});
	assert.equal(missKey.ok, false);
	assert.equal(missKey.reason, 'missing_key');

	// Key outside kit-guard/ rejected.
	const outsideKey = path.join(dir, 'secret.key');
	fs.writeFileSync(outsideKey, crypto.randomBytes(32));
	const outRes = mod.verifyCanaryReceiptFile(receiptPath, { expectedHeadSha: HEAD_SHA, keyPath: outsideKey, stopAt: dir });
	assert.equal(outRes.ok, false);
	assert.equal(outRes.reason, 'key_path_outside_kit_guard');

	// Symlinked/junctioned key path rejected.
	const linkGuard = path.join(dir, 'link-guard');
	fs.symlinkSync(path.join(dir, 'kit-guard'), linkGuard, process.platform === 'win32' ? 'junction' : 'dir');
	const symKeyRes = mod.verifyCanaryReceiptFile(receiptPath, {
		expectedHeadSha: HEAD_SHA,
		keyPath: path.join(linkGuard, 'memory-canary.key'),
		stopAt: dir,
	});
	assert.equal(symKeyRes.ok, false);

	// Agent-writable git working-tree key path rejected; <common>/.git/kit-guard/hmac.key allowed.
	const repo = makeDir();
	git(repo, 'init', '-q', '-b', 'main');
	const wtKey = makeGuardKey(repo, 'memory-canary.key');
	const wtRes = mod.verifyCanaryReceiptFile(receiptPath, { expectedHeadSha: HEAD_SHA, keyPath: wtKey, repoRoot: repo, stopAt: repo });
	assert.equal(wtRes.ok, false);
	assert.equal(wtRes.reason, 'working_tree_key_rejected');

	const commonKey = makeGuardKey(path.join(repo, '.git'), 'hmac.key');
	const commonRec = path.join(dir, 'common-rec.json');
	mod.writeCanaryReceiptFile(commonRec, {
		canaryId: 'can-common-001',
		headSha: HEAD_SHA,
		injectedHash: INJECTED_HASH,
		detected: false,
		leaked: false,
		checkedAt: '2026-12-23T17:00:00.000Z',
	}, { keyPath: commonKey, repoRoot: repo, stopAt: dir });
	const commonOk = mod.verifyCanaryReceiptFile(commonRec, {
		expectedHeadSha: HEAD_SHA,
		keyPath: commonKey,
		repoRoot: repo,
		stopAt: dir,
	});
	assert.equal(commonOk.ok, true);
	assert.equal(commonOk.allowed, true);
});
