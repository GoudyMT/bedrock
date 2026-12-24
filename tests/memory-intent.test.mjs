// U8 (SCANNERS-RECALL v2.5.0, #176 C2): Owner Intent HMAC Card contract & fail-closed verifier tests.
import { test } from './harness.mjs';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { spawnSync } from 'node:child_process';
import kitTemp from '../project/.claude/kit-temp.cjs';

kitTemp.sessionRoot();

const MOD = path.resolve('user/kit-tools/memory-intent.mjs');

async function loadIntent() {
	assert.ok(fs.existsSync(MOD), 'user/kit-tools/memory-intent.mjs does not exist yet');
	return import(pathToFileURL(MOD).href);
}

const makeDir = () => fs.realpathSync.native(kitTemp.makeTemp('mem-intent-'));
const git = (cwd, ...a) => {
	const r = spawnSync('git', ['-C', cwd, '-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'core.autocrlf=false', ...a], { encoding: 'utf8' });
	assert.equal(r.status, 0, `git ${a.join(' ')}: ${r.stderr}`);
	return r.stdout.trim();
};

function makeGuardKey(rootDir, name = 'memory-intent.key') {
	const guardDir = path.join(rootDir, 'kit-guard');
	fs.mkdirSync(guardDir, { recursive: true });
	const keyPath = path.join(guardDir, name);
	fs.writeFileSync(keyPath, crypto.randomBytes(32), { mode: 0o600 });
	return keyPath;
}

const ISSUED_AT = '2026-12-23T17:00:00.000Z';
const EXPIRES_AT = '2026-12-23T18:00:00.000Z';
const MID_NOW = Date.parse('2026-12-23T17:30:00.000Z');

// why: guard proof: memory-intent.mjs exports exact 6-field 512B owner intent card API with zero sqlite or env bypasses
test('U8 memory-intent.mjs exports exact 6-field 512B owner intent card API with zero sqlite or env bypasses', async () => {
	const mod = await loadIntent();
	assert.equal(mod.INTENT_CARD_MAX_BYTES, 512);
	assert.deepEqual(
		[...mod.INTENT_CARD_FIELDS],
		['intentId', 'scope', 'ownerSig', 'issuedAt', 'expiresAt', 'hmac'],
	);
	for (const fn of [
		'resolveIntentKeyPath',
		'deriveIntentKey',
		'validateIntentCardShape',
		'signIntentCard',
		'writeIntentCardFile',
		'verifyIntentCard',
		'verifyIntentCardFile',
	]) {
		assert.equal(typeof mod[fn], 'function', `memory-intent.mjs must export ${fn}`);
	}
	const src = fs.readFileSync(MOD, 'utf8');
	assert.ok(!new RegExp(`node:${'sql'}ite`).test(src), 'memory-intent.mjs must never import node:sqlite');
	assert.doesNotMatch(src, /process\.env/, 'memory-intent.mjs must have zero env-var bypasses');
	assert.ok(!/\bfetch\s*\(/.test(src), 'memory-intent.mjs must not perform network calls');
});

// why: catches broken TTL boundaries, wildcard * scope bypass, missing/extra fields, or forged HMAC acceptance
test('U8 memory-intent.mjs enforces exact 6 fields, strict TTL, explicit non-wildcard scope, and 64-hex owner-derived HMAC', async () => {
	const mod = await loadIntent();
	const dir = makeDir();
	const keyPath = makeGuardKey(dir);
	const cardPath = path.join(dir, 'intent-card.json');
	const logs = [];
	const logger = (entry) => logs.push(entry);

	const fields = {
		intentId: 'int-u8-001',
		scope: 'memory:lifecycle:revive',
		ownerSig: 'owner-tty-sig-9f8e7d6c5b4a',
		issuedAt: ISSUED_AT,
		expiresAt: EXPIRES_AT,
	};

	const signed = mod.writeIntentCardFile(cardPath, fields, { keyPath, stopAt: dir });
	assert.deepEqual(Object.keys(signed).sort(), [...mod.INTENT_CARD_FIELDS].sort());
	assert.match(signed.hmac, /^[0-9a-f]{64}$/);

	const raw = fs.readFileSync(cardPath, 'utf8');
	assert.ok(Buffer.byteLength(raw, 'utf8') <= 512, 'intent card must be <= 512 B');
	assert.ok(/^[\x20-\x7e\r\n]*$/.test(raw), 'intent card must be pure ASCII');

	// ALLOW inside TTL [issuedAt, expiresAt).
	const okMid = mod.verifyIntentCardFile(cardPath, { keyPath, now: MID_NOW, stopAt: dir, logger });
	assert.equal(okMid.ok, true);
	assert.equal(okMid.allowed, true);
	assert.equal(okMid.reason, null);

	// ALLOW at exact issuedAt boundary (issuedAt <= now < expiresAt).
	const okStart = mod.verifyIntentCardFile(cardPath, { keyPath, now: Date.parse(ISSUED_AT), stopAt: dir });
	assert.equal(okStart.ok, true);

	// Explicit requiredScope matches and mismatches.
	assert.equal(mod.verifyIntentCardFile(cardPath, { keyPath, now: MID_NOW, requiredScope: 'memory:lifecycle:revive', stopAt: dir }).ok, true);
	const wrongScope = mod.verifyIntentCardFile(cardPath, { keyPath, now: MID_NOW, requiredScope: 'memory:other', stopAt: dir });
	assert.equal(wrongScope.ok, false);
	assert.equal(wrongScope.reason, 'scope_mismatch');

	// DENY expired TTL: now === expiresAt AND now > expiresAt.
	const atExp = mod.verifyIntentCardFile(cardPath, { keyPath, now: Date.parse(EXPIRES_AT), stopAt: dir, logger });
	assert.equal(atExp.ok, false);
	assert.equal(atExp.allowed, false);
	assert.equal(atExp.reason, 'intent_expired');

	const pastExp = mod.verifyIntentCardFile(cardPath, { keyPath, now: Date.parse(EXPIRES_AT) + 1000, stopAt: dir });
	assert.equal(pastExp.ok, false);
	assert.equal(pastExp.reason, 'intent_expired');

	// DENY before issuedAt (issuedAt > now).
	const beforeIss = mod.verifyIntentCardFile(cardPath, { keyPath, now: Date.parse(ISSUED_AT) - 1, stopAt: dir });
	assert.equal(beforeIss.ok, false);
	assert.equal(beforeIss.reason, 'intent_not_yet_valid');

	// DENY wildcard * anywhere in scope (*, /*, foo*, memory:*, a*b) both when signing and when verifying.
	for (const badScope of ['*', '/*', 'foo*', '*bar', 'memory:*', 'a*b', '', '   ']) {
		assert.throws(
			() => mod.signIntentCard({ ...fields, scope: badScope }, { keyPath, stopAt: dir }),
			(err) => err && err.exitCode === 2 && err.hookFault === true,
			`signIntentCard must reject invalid/wildcard scope ${JSON.stringify(badScope)}`,
		);
		const wcPath = path.join(dir, 'wildcard-card.json');
		fs.writeFileSync(wcPath, JSON.stringify({ ...signed, scope: badScope }));
		const wcRes = mod.verifyIntentCardFile(wcPath, { keyPath, now: MID_NOW, stopAt: dir });
		assert.equal(wcRes.ok, false, `verifyIntentCardFile must reject scope ${JSON.stringify(badScope)}`);
		assert.equal(wcRes.allowed, false);
		if (badScope.includes('*')) {
			assert.equal(wcRes.reason, 'wildcard_scope_rejected');
		}
	}

	// DENY extra or missing fields (exact 6 fields only).
	const extraPath = path.join(dir, 'extra-card.json');
	fs.writeFileSync(extraPath, JSON.stringify({ ...signed, extra: true }));
	assert.equal(mod.verifyIntentCardFile(extraPath, { keyPath, now: MID_NOW, stopAt: dir }).ok, false);

	const missingObj = { ...signed };
	delete missingObj.ownerSig;
	const missingPath = path.join(dir, 'missing-field.json');
	fs.writeFileSync(missingPath, JSON.stringify(missingObj));
	assert.equal(mod.verifyIntentCardFile(missingPath, { keyPath, now: MID_NOW, stopAt: dir }).ok, false);

	// Strict 64-hex HMAC check BEFORE timingSafeEqual: non-hex, short, uppercase, and forged 64-hex all DENY cleanly.
	for (const badHmac of ['g'.repeat(64), '1234', signed.hmac.toUpperCase(), 'f'.repeat(64)]) {
		const fPath = path.join(dir, 'forged-card.json');
		fs.writeFileSync(fPath, JSON.stringify({ ...signed, hmac: badHmac }));
		const res = mod.verifyIntentCardFile(fPath, { keyPath, now: MID_NOW, stopAt: dir });
		assert.equal(res.ok, false);
		assert.equal(res.reason, 'invalid_hmac');
	}

	// Field-tamper with valid original HMAC and verification with a wrong key both DENY with invalid_hmac.
	const tamperedFieldPath = path.join(dir, 'tampered-field-card.json');
	fs.writeFileSync(tamperedFieldPath, JSON.stringify({ ...signed, scope: 'memory:tampered' }));
	const tamperRes = mod.verifyIntentCardFile(tamperedFieldPath, { keyPath, now: MID_NOW, stopAt: dir });
	assert.equal(tamperRes.ok, false);
	assert.equal(tamperRes.reason, 'invalid_hmac');

	const wrongKeyPath = path.join(dir, 'kit-guard', 'wrong-intent.key');
	fs.writeFileSync(wrongKeyPath, crypto.randomBytes(32));
	const wrongKeyRes = mod.verifyIntentCardFile(cardPath, { keyPath: wrongKeyPath, now: MID_NOW, stopAt: dir });
	assert.equal(wrongKeyRes.ok, false);
	assert.equal(wrongKeyRes.reason, 'invalid_hmac');

	// Owner-keyed derivation must differ from raw master key bytes.
	const rawMaster = fs.readFileSync(keyPath);
	const derived = mod.deriveIntentKey({ keyPath, stopAt: dir });
	assert.equal(derived.ok, true);
	assert.equal(Buffer.isBuffer(derived.key), true);
	assert.equal(derived.key.length, 32);
	assert.notEqual(derived.key.toString('hex'), rawMaster.toString('hex'));
	assert.ok(logs.length >= 2);
});

// why: catches fail-open on >512B, non-ASCII, hardlinks, symlinks/junctions, missing file/key, or keys outside kit-guard/
test('U8 memory-intent.mjs fails closed on >512B, non-ASCII, hardlink, symlink/junction, missing file/key, and non-kit-guard keys', async () => {
	const mod = await loadIntent();
	const dir = makeDir();
	const keyPath = makeGuardKey(dir);
	const cardPath = path.join(dir, 'intent.json');

	const signed = mod.writeIntentCardFile(cardPath, {
		intentId: 'int-fs-001',
		scope: 'memory:lifecycle',
		ownerSig: 'owner-sig-abc12345',
		issuedAt: ISSUED_AT,
		expiresAt: EXPIRES_AT,
	}, { keyPath, stopAt: dir });

	// > 512 B rejected.
	const bigPath = path.join(dir, 'big-intent.json');
	const rawSigned = JSON.stringify(signed);
	fs.writeFileSync(bigPath, `${' '.repeat(513 - rawSigned.length)}${rawSigned}`);
	assert.ok(fs.statSync(bigPath).size > 512);
	const bigRes = mod.verifyIntentCardFile(bigPath, { keyPath, now: MID_NOW, stopAt: dir });
	assert.equal(bigRes.ok, false);
	assert.equal(bigRes.reason, 'file_oversize');

	// Non-ASCII rejected.
	const nonAsciiPath = path.join(dir, 'nonascii-intent.json');
	fs.writeFileSync(nonAsciiPath, JSON.stringify({ ...signed, scope: 'memory:caf\u00e9' }), 'utf8');
	const naRes = mod.verifyIntentCardFile(nonAsciiPath, { keyPath, now: MID_NOW, stopAt: dir });
	assert.equal(naRes.ok, false);
	assert.equal(naRes.reason, 'non_ascii');

	// Hardlink (nlink !== 1) on intent card rejected.
	const hlPath = path.join(dir, 'intent-hl.json');
	fs.linkSync(cardPath, hlPath);
	const hlRes = mod.verifyIntentCardFile(cardPath, { keyPath, now: MID_NOW, stopAt: dir });
	assert.equal(hlRes.ok, false);
	assert.equal(hlRes.reason, 'hardlink_rejected');
	fs.unlinkSync(hlPath);

	// Symlink / junction ancestor on intent card rejected.
	const realSub = path.join(dir, 'real-cards');
	fs.mkdirSync(realSub, { recursive: true });
	const realCard = path.join(realSub, 'c.json');
	mod.writeIntentCardFile(realCard, {
		intentId: 'int-sym-001',
		scope: 'memory:lifecycle',
		ownerSig: 'owner-sig-abc12345',
		issuedAt: ISSUED_AT,
		expiresAt: EXPIRES_AT,
	}, { keyPath, stopAt: dir });
	const linkSub = path.join(dir, 'link-cards');
	fs.symlinkSync(realSub, linkSub, process.platform === 'win32' ? 'junction' : 'dir');
	const symRes = mod.verifyIntentCardFile(path.join(linkSub, 'c.json'), { keyPath, now: MID_NOW, stopAt: dir });
	assert.equal(symRes.ok, false);
	assert.equal(symRes.reason, 'symlink_rejected');

	// Missing file and missing key fail closed cleanly.
	const missFile = mod.verifyIntentCardFile(path.join(dir, 'absent-card.json'), { keyPath, now: MID_NOW, stopAt: dir });
	assert.equal(missFile.ok, false);
	assert.equal(missFile.reason, 'missing_intent');

	const missKey = mod.verifyIntentCardFile(cardPath, {
		keyPath: path.join(dir, 'kit-guard', 'absent.key'),
		now: MID_NOW,
		stopAt: dir,
	});
	assert.equal(missKey.ok, false);
	assert.equal(missKey.reason, 'missing_key');

	// Caller-supplied key path outside kit-guard/ rejected.
	const outsideKey = path.join(dir, 'agent-secret.key');
	fs.writeFileSync(outsideKey, crypto.randomBytes(32));
	const outRes = mod.verifyIntentCardFile(cardPath, { keyPath: outsideKey, now: MID_NOW, stopAt: dir });
	assert.equal(outRes.ok, false);
	assert.equal(outRes.reason, 'key_path_outside_kit_guard');

	// Symlinked/junctioned key path rejected.
	const linkGuard = path.join(dir, 'link-guard-intent');
	fs.symlinkSync(path.join(dir, 'kit-guard'), linkGuard, process.platform === 'win32' ? 'junction' : 'dir');
	const symKeyRes = mod.verifyIntentCardFile(cardPath, {
		keyPath: path.join(linkGuard, 'memory-intent.key'),
		now: MID_NOW,
		stopAt: dir,
	});
	assert.equal(symKeyRes.ok, false);

	// Hardlinked key file rejected.
	const hlKey = path.join(dir, 'kit-guard', 'memory-intent-hl.key');
	fs.linkSync(keyPath, hlKey);
	const hlKeyRes = mod.verifyIntentCardFile(cardPath, { keyPath, now: MID_NOW, stopAt: dir });
	assert.equal(hlKeyRes.ok, false);
	assert.equal(hlKeyRes.reason, 'hardlink_rejected');
	fs.unlinkSync(hlKey);

	// Agent-writable git working-tree key path rejected; <common>/.git/kit-guard/hmac.key allowed.
	const repo = makeDir();
	git(repo, 'init', '-q', '-b', 'main');
	const wtKey = makeGuardKey(repo, 'memory-intent.key');
	const wtRes = mod.verifyIntentCardFile(cardPath, { keyPath: wtKey, repoRoot: repo, now: MID_NOW, stopAt: repo });
	assert.equal(wtRes.ok, false);
	assert.equal(wtRes.reason, 'working_tree_key_rejected');

	const commonKey = makeGuardKey(path.join(repo, '.git'), 'hmac.key');
	const commonCard = path.join(dir, 'common-intent.json');
	mod.writeIntentCardFile(commonCard, {
		intentId: 'int-common-001',
		scope: 'memory:lifecycle',
		ownerSig: 'owner-sig-common01',
		issuedAt: ISSUED_AT,
		expiresAt: EXPIRES_AT,
	}, { keyPath: commonKey, repoRoot: repo, stopAt: dir });
	const commonOk = mod.verifyIntentCardFile(commonCard, {
		keyPath: commonKey,
		repoRoot: repo,
		now: MID_NOW,
		stopAt: dir,
	});
	assert.equal(commonOk.ok, true);
	assert.equal(commonOk.allowed, true);
});
