// Quota Freedom v2.1.0 U3 (SPOF-22, NG #124): the pure-CJS user/kit-tools/spof22-core.cjs. It holds the canonical
// 4-family senior pool and the kit-ruler-promotion/v1 quorum (3-of-4 by default, 2-of-4 only with a verified
// kit-outage-receipt/v1 and deferredThirdFamilyCheck, under 2 refused). The tests load the module after proving the file
// is there and check each export with typeof first, so a missing module or export fails on an assertion, never a load.
// The contract the tests fix:
//   SENIOR_FAMILIES, POLICY_MODES, PROMOTION_SCHEMA ('kit-ruler-promotion/v1'), OUTAGE_SCHEMA ('kit-outage-receipt/v1')
//   canonicalModelId(id), modelFamilyOf(id), effectiveRank(model, effort), liveSeniorFamilies([{ model, effort, status }])
//   signReceipt(body, key) -> body + { alg: 'hmac-sha256', hmac }
//   verifyPromotion(receipt, ctx) -> { ok, errors, required, quorumMode, hookFault?, exitCode? }
//     ctx: { key, gateId, repoRoot, baseSha, commitSha, anchorSha256, planSha256, now, policyMode, spentNonces (Set),
//            liveModels, outageReceipt, commonDir }
import { test } from './harness.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';
import kitTemp from '../project/.claude/kit-temp.cjs';

kitTemp.sessionRoot();
const require = createRequire(import.meta.url);
const CORE = path.resolve('user/kit-tools/spof22-core.cjs');
const CONTRACTS = path.resolve('user/kit-tools/contracts.mjs');
const KEY = Buffer.alloc(32, 7);
const OTHER_KEY = Buffer.alloc(32, 9);
const NOW = Date.parse('2026-12-12T00:00:00.000Z');
const iso = (ms) => new Date(ms).toISOString();
const HOUR = 3600 * 1000;
const BASE = 'a'.repeat(40);
const COMMIT = 'b'.repeat(40);
const ANCHOR = 'c'.repeat(64);
const PLAN_SHA = 'e'.repeat(64);
const SEAT = 'd'.repeat(64);
const GATE = 'recall-gate';
const FAMILY_MODEL = { anthropic: ['claude-opus-5-5', undefined], google: ['gemini-4-neon', undefined], openai: ['gpt-5.4', undefined], xai: ['grok-4.7', 'xhigh'] };

function load() {
	assert.ok(fs.existsSync(CORE), 'user/kit-tools/spof22-core.cjs does not exist yet');
	return require(CORE);
}
function need(mod, names) {
	for (const n of names) assert.equal(typeof mod[n], 'function', `spof22-core.cjs must export the function ${n}`);
}
const quietly = (fn) => {
	try {
		return fn();
	} catch (e) {
		return { ok: false, threw: String(e && e.message) };
	}
};

// A family's passing row: the bounds the gate holds each family to, at their edges (k 3, delta 0, control 0.25).
const row = (family, over = {}) => {
	const [model, effort] = FAMILY_MODEL[family];
	return { model, ...(effort ? { effort } : {}), k: 3, minQDelta: 0, accuracy: 100, controlRate: 0.25, plantedCatch: 100, seatHash: SEAT, anchorSha256: ANCHOR, ...over };
};
const liveAll = () => Object.entries(FAMILY_MODEL).map(([, [model, effort]]) => ({ model, ...(effort ? { effort } : {}), status: 'up' }));
const liveOnly = (...fams) => Object.entries(FAMILY_MODEL).map(([f, [model, effort]]) => ({ model, ...(effort ? { effort } : {}), status: fams.includes(f) ? 'up' : 'down' }));

function fixture(core) {
	const repoRoot = kitTemp.makeTemp('spof22-repo-');
	const policyMode = core.POLICY_MODES[0];
	const promo = (families, over = {}) => core.signReceipt({
		schema: 'kit-ruler-promotion/v1', gateId: GATE, repoRoot, baseSha: BASE, commitSha: COMMIT, policyMode,
		issuedAt: iso(NOW - 60000), expiresAt: iso(NOW + 23 * HOUR), promoNonce: 'promo-nonce-1', deferredThirdFamilyCheck: false,
		families: Object.fromEntries(families.map((f) => [f, row(f)])), ...over,
	}, KEY);
	const outage = (over = {}, key = KEY) => core.signReceipt({
		schema: 'kit-outage-receipt/v1', repoRoot, planSha256: PLAN_SHA, downFamilies: ['openai', 'xai'],
		probeEvidence: [{ family: 'openai', status: 'down', at: iso(NOW - 120000) }, { family: 'xai', status: 'down', at: iso(NOW - 120000) }],
		ownerAck: { method: 'local-tty', at: iso(NOW - 90000) }, issuedAt: iso(NOW - 60000), expiresAt: iso(NOW + 3 * HOUR), nonce: 'outage-nonce-1', ...over,
	}, key);
	const ctx = (over = {}) => ({ key: KEY, gateId: GATE, repoRoot, baseSha: BASE, commitSha: COMMIT, anchorSha256: ANCHOR, planSha256: PLAN_SHA, now: NOW,
		policyMode, spentNonces: new Set(), liveModels: liveAll(), outageReceipt: null, ...over });
	return { repoRoot, policyMode, promo, outage, ctx };
}
const ok = (core, receipt, ctx) => {
	const r = quietly(() => core.verifyPromotion(receipt, ctx));
	return Boolean(r && r.ok === true);
};

// why: catches a senior pool that keeps a dated or [1m] id out of its family, folds grok-4.7 into senior without xhigh, counts a down or unmeasured model as live, or knows a fifth family (SPOF-22 C08, U04/U05)
test('SPOF-22 core: the canonical 4-family senior pool strips date and bracket tags in any order and ranks by effort', () => {
	const core = load();
	need(core, ['canonicalModelId', 'modelFamilyOf', 'effectiveRank', 'liveSeniorFamilies']);
	assert.deepEqual([...core.SENIOR_FAMILIES].sort(), ['anthropic', 'google', 'openai', 'xai'], 'the senior pool is exactly the four canonical families');
	assert.equal(core.PROMOTION_SCHEMA, 'kit-ruler-promotion/v1');
	assert.equal(core.OUTAGE_SCHEMA, 'kit-outage-receipt/v1');
	for (const [raw, want] of [
		['claude-opus-5-5', 'claude-opus-5-5'],
		['anthropic/claude-opus-5-5[1m]-20261201', 'claude-opus-5-5'],
		['claude-opus-5-5-20261201[1m]', 'claude-opus-5-5'],
		['CLAUDE-OPUS-5-5[1m][beta]-20261201-20261202', 'claude-opus-5-5'],
		['models/gemini-4-neon-20261130', 'gemini-4-neon'],
	]) assert.equal(core.canonicalModelId(raw), want, `canonicalModelId(${raw})`);
	assert.equal(core.modelFamilyOf('anthropic/claude-opus-5-5[1m]-20261201'), 'anthropic');
	assert.equal(core.modelFamilyOf('gpt-5.4-20261201'), 'openai');
	for (const unknown of ['gpt-opus', 'mystery-model-9', 'claude', '']) assert.ok(!core.modelFamilyOf(unknown), `${JSON.stringify(unknown)} is in no family`);
	assert.equal(core.effectiveRank('grok-4.7', 'xhigh'), 3, 'grok-4.7 is senior at xhigh');
	assert.ok(core.effectiveRank('grok-4.7', 'high') < 3, 'grok-4.7 is not senior at high');
	assert.ok(core.effectiveRank('grok-4.7') < 3, 'grok-4.7 is not senior with no effort');
	assert.equal(core.effectiveRank('claude-opus-5-5-20261201'), 3);
	assert.deepEqual([...core.liveSeniorFamilies(liveAll())].sort(), ['anthropic', 'google', 'openai', 'xai']);
	const mixed = [
		{ model: 'claude-opus-5-5', status: 'up' },
		{ model: 'gemini-4-neon', status: 'down' },
		{ model: 'gpt-5.4', status: 'avoided' },
		{ model: 'grok-4.7', effort: 'xhigh', status: 'retiring' },
		{ model: 'claude-haiku-5-5', status: 'up' },
		{ model: 'gemini-4-carbon', status: 'unmeasured' },
		{ model: 'grok-4.7', status: 'up' },
	];
	assert.deepEqual([...core.liveSeniorFamilies(mixed)], ['anthropic'], 'only a live rank >= 3 model at its effort counts');
});

// why: catches a quorum that is fixed at 3 (deadlocks a real outage), opens at 2 without a signed outage receipt and the deferred third-family check, or lets a single live family promote (SPOF-22 U09, U12, U13, U16, U17)
test('SPOF-22 core: kit-ruler-promotion/v1 needs 3-of-4, takes 2-of-4 only with a verified outage receipt and deferredThirdFamilyCheck, and refuses under 2', () => {
	const core = load();
	need(core, ['signReceipt', 'verifyPromotion']);
	const fx = fixture(core);
	const full = quietly(() => core.verifyPromotion(fx.promo(['anthropic', 'google', 'openai']), fx.ctx()));
	assert.equal(full.ok, true, `three passing live families promote: ${JSON.stringify(full)}`);
	assert.equal(full.required, 3);
	assert.equal(ok(core, fx.promo(['anthropic', 'google']), fx.ctx()), false, 'two families of four live ones never promote');
	const two = (over = {}, ctxOver = {}) => {
		const receipt = fx.outage(over.outage || {}, over.outageKey || KEY);
		return [fx.promo(['anthropic', 'google'], { deferredThirdFamilyCheck: true, outageNonce: receipt.nonce, ...(over.promo || {}) }), fx.ctx({ liveModels: liveOnly('anthropic', 'google'), outageReceipt: receipt, ...ctxOver })];
	};
	const [p2, c2] = two();
	const degraded = quietly(() => core.verifyPromotion(p2, c2));
	assert.equal(degraded.ok, true, `2-of-4 with a verified outage receipt promotes: ${JSON.stringify(degraded)}`);
	assert.equal(degraded.required, 2);
	const refusals = [
		['no outage receipt', two({}, { outageReceipt: null })],
		['deferredThirdFamilyCheck false', two({ promo: { deferredThirdFamilyCheck: false } })],
		['an outage receipt signed by another key', two({ outageKey: OTHER_KEY })],
		['an outage receipt over 4 hours', two({ outage: { expiresAt: iso(NOW - 60000 + 4 * HOUR + 1000) } })],
		['an expired outage receipt', two({ outage: { issuedAt: iso(NOW - 3 * HOUR), expiresAt: iso(NOW - 60000) } })],
		['an outage receipt for another repo', two({ outage: { repoRoot: kitTemp.makeTemp('spof22-other-') } })],
		['an outage receipt with an agent ack', two({ outage: { ownerAck: { method: 'agent', at: iso(NOW - 90000) } } })],
		['an outage nonce equal to the promotion nonce', two({ outage: { nonce: 'promo-nonce-1' } })],
	];
	for (const [label, [p, c]] of refusals) assert.equal(ok(core, p, c), false, `2-of-4 is refused with ${label}`);
	// A family the receipt calls down that the live probe sees up: the receipt is a lie, so it fails closed.
	const [pLie, cLie] = two({}, { liveModels: liveOnly('anthropic', 'google', 'xai') });
	const lie = quietly(() => core.verifyPromotion(pLie, cLie));
	assert.equal(lie.ok, false, 'an outage receipt the live probe contradicts is refused');
	assert.match(JSON.stringify(lie.errors || lie), /OUTAGE_CONTRADICTS_LIVE_PROBE/);
	// One live senior family: refused whatever it carries.
	const one = fx.outage({ downFamilies: ['google', 'openai', 'xai'], probeEvidence: ['google', 'openai', 'xai'].map((family) => ({ family, status: 'down', at: iso(NOW - 120000) })) });
	assert.equal(ok(core, fx.promo(['anthropic'], { deferredThirdFamilyCheck: true, outageNonce: one.nonce }), fx.ctx({ liveModels: liveOnly('anthropic'), outageReceipt: one })), false, 'one live family is hard-refused');
});

// why: catches a promotion replayed on another gate, repo, base or commit, one signed by another key or edited after signing, one living past 24 hours, or a nonce spent twice (SPOF-22 U27, SPOF-11)
test('SPOF-22 core: a promotion is HMAC-signed, bound to gateId, repoRoot, baseSha and commitSha, lives at most 24h, and its nonce is single-use', () => {
	const core = load();
	need(core, ['signReceipt', 'verifyPromotion']);
	const fx = fixture(core);
	const three = ['anthropic', 'google', 'openai'];
	const good = fx.promo(three);
	assert.equal(good.alg, 'hmac-sha256');
	assert.match(String(good.hmac), /^[0-9a-f]{64}$/);
	assert.equal(ok(core, good, fx.ctx()), true, 'control: the signed promotion passes');
	const refusals = [
		['another key', good, fx.ctx({ key: OTHER_KEY })],
		['an edited row after signing', { ...good, families: { ...good.families, openai: { ...good.families.openai, k: 9 } } }, fx.ctx()],
		['another gate', good, fx.ctx({ gateId: 'behaviour-gate' })],
		['another repo', good, fx.ctx({ repoRoot: kitTemp.makeTemp('spof22-other-') })],
		['another base', good, fx.ctx({ baseSha: 'f'.repeat(40) })],
		['another commit', good, fx.ctx({ commitSha: 'f'.repeat(40) })],
		['a TTL over 24 hours', fx.promo(three, { issuedAt: iso(NOW - 60000), expiresAt: iso(NOW - 60000 + 24 * HOUR + 1000) }), fx.ctx()],
		['an expired promotion', fx.promo(three, { issuedAt: iso(NOW - 2 * HOUR), expiresAt: iso(NOW - HOUR) }), fx.ctx()],
		['a wrong schema', fx.promo(three, { schema: 'kit-ruler-promotion/v0' }), fx.ctx()],
		['no hmac', { ...good, hmac: undefined }, fx.ctx()],
	];
	for (const [label, receipt, ctx] of refusals) assert.equal(ok(core, receipt, ctx), false, `a promotion with ${label} is refused`);
	assert.equal(ok(core, fx.promo(three, { issuedAt: iso(NOW - 60000), expiresAt: iso(NOW - 60000 + 24 * HOUR) }), fx.ctx()), true, 'exactly 24 hours is allowed');
	const spent = new Set();
	assert.equal(ok(core, good, fx.ctx({ spentNonces: spent })), true, 'the first use passes');
	assert.ok(spent.has('promo-nonce-1'), 'a passing promotion spends its nonce');
	assert.equal(ok(core, good, fx.ctx({ spentNonces: spent })), false, 'the same nonce is refused the second time');
	const kept = new Set();
	assert.equal(ok(core, good, fx.ctx({ spentNonces: kept, gateId: 'behaviour-gate' })), false);
	assert.equal(kept.size, 0, 'a refused promotion spends no nonce');
});

// why: catches a family row under its measured bar (k, delta, accuracy, control rate, planted catch, seat hash, base anchor) still counted toward the quorum, or a dissenting fourth family outvoted (SPOF-22 U21, SPOF-01 k >= 3)
test('SPOF-22 core: each family row is held to k >= 3, minQDelta >= 0, 100% accuracy, control <= 0.25, 100% planted catch, a 64-hex seatHash and the base anchor, and a dissenting 4th family fails closed', () => {
	const core = load();
	need(core, ['signReceipt', 'verifyPromotion']);
	const fx = fixture(core);
	const withBad = (bad) => fx.promo(['anthropic', 'google', 'openai'], { families: { anthropic: row('anthropic'), google: row('google'), openai: row('openai', bad) } });
	assert.equal(ok(core, withBad({}), fx.ctx()), true, 'control: three rows at their edges pass');
	for (const [label, bad] of [
		['k 2', { k: 2 }],
		['minQDelta -0.01', { minQDelta: -0.01 }],
		['accuracy 99', { accuracy: 99 }],
		['control rate 0.26', { controlRate: 0.26 }],
		['planted catch 99', { plantedCatch: 99 }],
		['a 63-hex seatHash', { seatHash: 'd'.repeat(63) }],
		['an upper-case seatHash', { seatHash: 'D'.repeat(64) }],
		['another anchor', { anchorSha256: 'f'.repeat(64) }],
		['no anchor', { anchorSha256: undefined }],
	]) assert.equal(ok(core, withBad(bad), fx.ctx()), false, `a row with ${label} does not count`);
	const dissent = fx.promo(['anthropic', 'google', 'openai'], { families: { anthropic: row('anthropic'), google: row('google'), openai: row('openai'), xai: row('xai', { accuracy: 90 }) } });
	assert.equal(ok(core, dissent, fx.ctx()), false, 'three passing families and one dissenting live family fail closed');
});

// why: catches a policy mode taken from the receipt instead of trusted context, a 'claude' row of another family renamed to anthropic, a row whose model is of another family than its key, or a deep receipt that blows the stack (SPOF-22 U02, U03, U25, U28)
test('SPOF-22 core: policyMode comes from a trusted allowlist, legacy claude maps to anthropic only for an anthropic model, and a receipt deeper than 16 levels is refused', () => {
	const core = load();
	need(core, ['signReceipt', 'verifyPromotion']);
	const fx = fixture(core);
	assert.ok(Array.isArray(core.POLICY_MODES) && core.POLICY_MODES.length > 0, 'POLICY_MODES is a non-empty list');
	const three = ['anthropic', 'google', 'openai'];
	assert.equal(ok(core, fx.promo(three), fx.ctx({ policyMode: 'anything-goes' })), false, 'a policy mode off the allowlist is refused');
	assert.equal(ok(core, fx.promo(three, { policyMode: 'anything-goes' }), fx.ctx()), false, 'a receipt policyMode unlike the trusted one is refused');
	const legacy = fx.promo(three, { families: { claude: row('anthropic'), google: row('google'), openai: row('openai') } });
	assert.equal(ok(core, legacy, fx.ctx()), true, 'a legacy claude row of an anthropic model counts as anthropic');
	const liar = quietly(() => core.verifyPromotion(fx.promo(three, { families: { claude: { ...row('openai') }, google: row('google'), anthropic: row('anthropic') } }), fx.ctx()));
	assert.equal(liar.ok, false, 'a claude row of an openai model is refused');
	assert.match(JSON.stringify(liar.errors || liar), /FAMILY_CLAIM_CONFLICT/);
	const swapped = fx.promo(three, { families: { anthropic: row('anthropic'), google: { ...row('anthropic') }, openai: row('openai') } });
	assert.equal(ok(core, swapped, fx.ctx()), false, 'a google row naming an anthropic model is refused');
	let deep = { leaf: 1 };
	for (let i = 0; i < 20; i++) deep = { next: deep };
	let r;
	assert.doesNotThrow(() => { r = core.verifyPromotion(fx.promo(three, { extra: deep }), fx.ctx()); }, 'a deep receipt does not throw');
	assert.equal(r && r.ok, false, 'a receipt deeper than 16 levels is refused');
});

// why: catches a rollback latch that drops the HMAC, binding or row checks along with the dynamic quorum, a corrupt latch read as off, or a latch that is a folder read as no latch (SPOF-22 U26, RB1..RB6)
test('SPOF-22 core: the rollback latch reverts only the quorum step to LEGACY_FIXED_3, keeps the signature, binding and row checks, and a non-file latch is a hook fault', () => {
	const core = load();
	need(core, ['signReceipt', 'verifyPromotion']);
	const fx = fixture(core);
	const LATCH = 'spof22-multifamily-gates-rollback.json';
	const common = (latch) => {
		const dir = kitTemp.makeTemp('spof22-common-');
		if (latch === 'dir') fs.mkdirSync(path.join(dir, LATCH));
		else if (latch !== null) fs.writeFileSync(path.join(dir, LATCH), latch);
		return dir;
	};
	const outage = fx.outage();
	const twoOfFour = fx.promo(['anthropic', 'google'], { deferredThirdFamilyCheck: true, outageNonce: outage.nonce });
	const twoCtx = (dir) => fx.ctx({ commonDir: dir, liveModels: liveOnly('anthropic', 'google'), outageReceipt: outage });
	const off = quietly(() => core.verifyPromotion(twoOfFour, twoCtx(common(null))));
	assert.equal(off.ok, true, `control: no latch, 2-of-4 with a receipt passes: ${JSON.stringify(off)}`);
	assert.notEqual(off.quorumMode, 'LEGACY_FIXED_3');
	for (const [label, latch] of [['an active latch', JSON.stringify({ active: true })], ['a corrupt latch', '{ "active": '], ['a non-ASCII latch', `{"active":false,"note":"${String.fromCharCode(0xe9)}"}`]]) {
		const r = quietly(() => core.verifyPromotion(twoOfFour, twoCtx(common(latch))));
		assert.equal(r.ok, false, `${label} refuses 2-of-4`);
		assert.equal(r.quorumMode, 'LEGACY_FIXED_3', `${label} switches the quorum to LEGACY_FIXED_3`);
	}
	const active = common(JSON.stringify({ active: true }));
	const three = fx.promo(['anthropic', 'google', 'openai']);
	assert.equal(ok(core, three, fx.ctx({ commonDir: active })), true, 'under the latch, three passing families still promote');
	assert.equal(ok(core, three, fx.ctx({ commonDir: active, key: OTHER_KEY })), false, 'under the latch, the signature is still checked');
	assert.equal(ok(core, three, fx.ctx({ commonDir: active, commitSha: 'f'.repeat(40) })), false, 'under the latch, the binding is still checked');
	assert.equal(ok(core, fx.promo(['anthropic', 'google', 'openai'], { families: { anthropic: row('anthropic'), google: row('google'), openai: row('openai', { k: 2 }) } }), fx.ctx({ commonDir: active })), false, 'under the latch, the row bounds are still checked');
	const fault = quietly(() => core.verifyPromotion(three, fx.ctx({ commonDir: common('dir') })));
	assert.equal(fault.ok, false, 'a latch that is a folder refuses');
	assert.equal(fault.hookFault, true, 'a latch that is a folder is a hook fault');
	assert.equal(fault.exitCode, 2);
});

// why: catches two wire formats for one outage receipt, so a receipt contracts.mjs signs is refused by the promotion gate (or one the gate signs is refused by Door 1 and approve.mjs)
test('SPOF-22 core: an outage receipt signed by contracts.mjs verifies in the core and the core signature verifies in contracts.mjs', async () => {
	const core = load();
	need(core, ['signReceipt', 'verifyPromotion']);
	assert.ok(fs.existsSync(CONTRACTS), 'contracts.mjs is there');
	const contracts = await import(pathToFileURL(CONTRACTS).href);
	for (const n of ['signOutageReceipt', 'verifyOutageReceipt']) assert.equal(typeof contracts[n], 'function', `contracts.mjs must export ${n}`);
	const fx = fixture(core);
	const body = { ...fx.outage() };
	delete body.alg;
	delete body.hmac;
	const viaContracts = contracts.signOutageReceipt(body, KEY);
	const viaCore = core.signReceipt(body, KEY);
	assert.equal(viaContracts.hmac, viaCore.hmac, 'one canonical signature for one receipt');
	const promo = fx.promo(['anthropic', 'google'], { deferredThirdFamilyCheck: true, outageNonce: body.nonce });
	assert.equal(ok(core, promo, fx.ctx({ liveModels: liveOnly('anthropic', 'google'), outageReceipt: viaContracts })), true, 'the core takes a receipt contracts.mjs signed');
	const livePool = { tier4ModelsByFamily: {}, tier3ModelsByFamily: { anthropic: ['claude-opus-5-5'], google: ['gemini-4-neon'] } };
	const back = contracts.verifyOutageReceipt(viaCore, { key: KEY, repoRoot: fx.repoRoot, planSha256: PLAN_SHA, now: NOW, livePool });
	assert.equal(back && back.ok, true, `contracts.mjs takes a receipt the core signed: ${JSON.stringify(back)}`);
});
