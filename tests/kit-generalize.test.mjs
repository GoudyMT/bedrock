// P3 S4 $0 RO L1 Domain/Lang Packs tests: caps (<=25 cards, <=64KB, <=768B/row),
// strict allowlist, secret/email/URL/path/name scrub with canary 0-leak check,
// and shadow-evt-0461-p3-domain-lang-packs 10-run graduation gate.
import { test } from './harness.mjs';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import kitTemp from '../project/.claude/kit-temp.cjs';

kitTemp.sessionRoot();

const MOD = path.resolve('user/kit-tools/kit-generalize.mjs');
const loadGen = async () => {
	assert.ok(fs.existsSync(MOD), 'user/kit-tools/kit-generalize.mjs does not exist yet');
	return import(pathToFileURL(MOD).href);
};

const makeDir = () => fs.realpathSync.native(kitTemp.makeTemp('kit-gen-'));

// why: guards rule:kit-standards (catches missing exports or banned sqlite/LLM dependencies in kit-generalize.mjs)
test('kit-generalize.mjs exports pure $0 pack builder API with zero sqlite or LLM calls', async () => {
	const mod = await loadGen();
	for (const name of ['buildDomainPack', 'scrubPackText', 'recordPackShadowRun', 'checkPackGraduation']) {
		assert.equal(typeof mod[name], 'function', `kit-generalize.mjs must export ${name}`);
	}
	assert.equal(mod.PACK_SHADOW_ID, 'shadow-evt-0461-p3-domain-lang-packs');
	assert.equal(mod.PACK_MAX_CARDS, 25);
	assert.equal(mod.PACK_MAX_BYTES, 65536);
	assert.equal(mod.PACK_ROW_MAX_BYTES, 768);
	const src = fs.readFileSync(MOD, 'utf8');
	assert.ok(!new RegExp(`node:${'sql'}ite`).test(src), 'must never import node:sqlite');
	assert.ok(!/\b(?:fetch|anthropic|openai)\b/i.test(src), 'must make zero LLM/network calls');
});

// why: catches L1 cap violations (>25 cards, >64KB, >768B/row), mutable packs, or missing ownerReviewRequired
test('buildDomainPack enforces RO L1 caps (<=25 cards, <=64KB, <=768B/row) and ownerReviewRequired', async () => {
	const { buildDomainPack } = await loadGen();
	const manyCards = Array.from({ length: 30 }, (_, i) => ({
		id: `pack-card-${i + 1}`,
		kind: 'trap',
		class: `cls-${i + 1}`,
		cue: `Normalize input boundary check number ${i + 1} before persistence`,
		note: 'Generic deterministic rule for cross-project L1 safety.',
		tags: ['validation'],
		extraSecretField: 'must-be-dropped',
	}));
	const pack = buildDomainPack(manyCards, { packName: 'node-safety', domain: 'backend', lang: 'js' });
	assert.equal(pack.ok, true);
	assert.equal(pack.readOnly, true);
	assert.equal(pack.layer, 'L1');
	assert.equal(pack.ownerReviewRequired, true);
	assert.ok(Object.isFrozen(pack), 'pack must be frozen read-only');
	assert.ok(Object.isFrozen(pack.cards), 'pack.cards must be frozen read-only');
	assert.equal(pack.cards.length, 25);
	assert.equal(pack.truncated, 5);
	assert.ok(Buffer.byteLength(pack.jsonl, 'utf8') <= 65536);

	for (const line of pack.jsonl.split('\n').filter(Boolean)) {
		assert.ok(Buffer.byteLength(line, 'utf8') <= 768, `row exceeded 768 B: ${Buffer.byteLength(line, 'utf8')}`);
		assert.ok(/^[\x20-\x7e]*$/.test(line), 'row must be pure ASCII');
		const parsed = JSON.parse(line);
		assert.equal(Object.hasOwn(parsed, 'extraSecretField'), false, 'unknown key must be dropped');
	}
});

// why: catches API key, token, email, URL, POSIX/Windows user path, or personal name canary leaks in generalized packs
test('buildDomainPack scrubs secrets, emails, URLs, local paths, and personal names with zero canary leaks', async () => {
	const { buildDomainPack } = await loadGen();
	const canaries = [
		'sk-CANARY1234567890abcdef',
		'ghp_CANARY1234567890abcdef1234',
		'alice.canary@example.org',
		'https://internal.example.org/secret/path?tok=1',
		'/Use' + 'rs/alicecanary/src/private-app/index.js',
		'C:' + '\\Users\\' + 'BobCanary\\Documents\\secret.env',
		'Alice Canary',
	];
	const cards = [{
		id: 'scrub-1',
		kind: 'recipe',
		class: 'auth-config',
		cue: `Rotate key ${canaries[0]} and token ${canaries[1]} owned by ${canaries[6]}`,
		note: `Contact ${canaries[2]} at ${canaries[3]} from ${canaries[4]} or ${canaries[5]}`,
		files: ['/Use' + 'rs/alicecanary/secret.js'],
		author: canaries[6],
		apiKey: canaries[0],
		tags: ['auth'],
	}];
	const pack = buildDomainPack(cards, {
		packName: 'scrub-test',
		domain: 'security-hygiene',
		knownNames: [canaries[6]],
	});
	assert.equal(pack.ok, true);
	for (const canary of canaries) {
		assert.equal(pack.jsonl.includes(canary), false, `canary leaked into pack jsonl: ${canary}`);
	}
	assert.equal(pack.jsonl.includes('files'), false, 'project-specific files array must not leak into L1 pack');
	assert.equal(pack.jsonl.includes('author'), false, 'author field must not leak into L1 pack');
	assert.equal(pack.jsonl.includes('apiKey'), false, 'apiKey field must not leak into L1 pack');
});

// why: catches wrong shadow id, seq gap, rollbackLatchPath, or HMAC tamper in pack graduation gate
test('recordPackShadowRun and checkPackGraduation enforce shadow-evt-0461-p3-domain-lang-packs 10-run gate', async () => {
	const { recordPackShadowRun, checkPackGraduation, PACK_SHADOW_ID, SHADOW_ROW_MAX_BYTES } = await loadGen();
	const dir = makeDir();
	const logPath = path.join(dir, 'pack-shadow.jsonl');
	const key = crypto.randomBytes(32);

	assert.throws(
		() => recordPackShadowRun({ logPath, key, seq: 3 }),
		(err) => err.name === 'MemorySecurityError' && err.exitCode === 2 && err.hookFault === true,
	);

	for (let i = 1; i <= 10; i += 1) {
		const res = recordPackShadowRun({ logPath, key, seq: i, clean: true, nonEmpty: true, runId: `p-${i}` });
		assert.equal(res.ok, true);
		assert.equal(res.row.shadow, PACK_SHADOW_ID);
		assert.equal(res.row.rollbackLatchPath, null);
		const line = JSON.stringify(res.row);
		assert.ok(Buffer.byteLength(line, 'utf8') <= SHADOW_ROW_MAX_BYTES);
		assert.ok(/^[\x20-\x7e]*$/.test(line));
	}

	const grad = checkPackGraduation({ logPath, key });
	assert.equal(grad.graduated, true);
	assert.equal(grad.shadow, PACK_SHADOW_ID);
	assert.equal(grad.cleanRuns, 10);
	assert.equal(grad.rollbackLatchPath, null);

	// Tampered line fails closed.
	const lines = fs.readFileSync(logPath, 'utf8').trim().split('\n');
	const tampered = JSON.parse(lines[0]);
	tampered.runId = 'tampered';
	lines[0] = JSON.stringify(tampered);
	fs.writeFileSync(logPath, `${lines.join('\n')}\n`, 'utf8');
	assert.throws(
		() => checkPackGraduation({ logPath, key }),
		(err) => err.name === 'MemorySecurityError' && err.exitCode === 2,
	);
});
