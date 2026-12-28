// Build 4, U2 (B4-5.2.1): the pure-FS contracts module user/kit-tools/contracts.mjs. These tests pin its wire shapes before it
// exists, so each one loads the module by a dynamic import after proving the file is there, and checks each export with
// typeof before it calls it: a missing module or export fails on an assertion, never on a load error.
// Result shape the validators are held to: a pass is `true` or an object with ok === true; a refusal is anything else
// (false, an object with ok false, or a throw). verifyProofRow follows the same rule.
import { test } from './harness.mjs';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';
import { spawnSync } from 'node:child_process';
import kitTemp from '../project/.claude/kit-temp.cjs';

kitTemp.sessionRoot();
const require = createRequire(import.meta.url);
const MOD = path.resolve('user/kit-tools/contracts.mjs');
const AT = '2026-12-02T00:00:00.000Z';
const FAR = '2099-01-01T00:00:00.000Z';
const ZERO40 = '0'.repeat(40);
const ROLES = { checker: 'opus', tester: 'sonnet', writer: 'sonnet', builder: 'haiku', reviewer: 'sonnet', scanner: 'haiku', 'general-purpose': 'sonnet' };
const PLAN = ['# Plan', '', '## Units', '', '| Id | Title | Files | Runs |', '|---|---|---|---|', '| U1 | one | `user/kit-hooks/a.cjs` | alone |', '| U2 | two | `user/kit-hooks/b.cjs` | after U1 |', ''].join('\n');

async function load() {
	assert.ok(fs.existsSync(MOD), 'user/kit-tools/contracts.mjs does not exist yet');
	return import(pathToFileURL(MOD).href);
}
function need(mod, names) {
	for (const n of names) assert.equal(typeof mod[n], 'function', `contracts.mjs must export the function ${n}`);
}
const allowed = (fn) => {
	try {
		const r = fn();
		return r === true || (r !== null && typeof r === 'object' && r.ok === true);
	} catch {
		return false;
	}
};
const canon = (row) => JSON.stringify(Object.fromEntries(Object.keys(row).filter((k) => k !== 'hmac').sort().map((k) => [k, row[k]])));
const hmacOf = (row, key) => crypto.createHmac('sha256', key).update(canon(row), 'utf8').digest('hex');
const sha256 = (text) => crypto.createHash('sha256').update(text, 'utf8').digest('hex');
const git = (cwd, ...a) => {
	const r = spawnSync('git', ['-C', cwd, '-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'core.autocrlf=false', ...a], { encoding: 'utf8' });
	assert.equal(r.status, 0, `git ${a.join(' ')}: ${r.stderr}`);
	return r.stdout.trim();
};

// A repo with a plan, a base commit and one later commit, a Claude folder laid out as install leaves it (kit-hooks and
// kit-tools side by side, role files, no holds.json so every hold reads enforce), and the lock files Door 1 reads.
function amFixture({ locks = true } = {}) {
	const home = fs.realpathSync.native(kitTemp.makeTemp('u2-home-'));
	for (const d of ['kit-hooks', 'kit-tools']) fs.cpSync(path.resolve('user', d), path.join(home, d), { recursive: true });
	fs.rmSync(path.join(home, 'kit-hooks', 'holds.json'), { force: true });
	fs.mkdirSync(path.join(home, 'agents'), { recursive: true });
	for (const [name, model] of Object.entries(ROLES)) fs.writeFileSync(path.join(home, 'agents', `${name}.md`), `---\nname: ${name}\nmodel: ${model}\n---\nrole\n`);
	const repo = fs.realpathSync.native(kitTemp.makeTemp('u2-repo-'));
	git(repo, 'init', '-q', '-b', 'main');
	fs.mkdirSync(path.join(repo, 'docs'));
	fs.writeFileSync(path.join(repo, 'docs', 'plan.md'), PLAN);
	git(repo, 'add', '-A');
	git(repo, 'commit', '-qm', 'base');
	const base = git(repo, 'rev-parse', 'HEAD');
	fs.writeFileSync(path.join(repo, 'a.txt'), 'a\n');
	git(repo, 'add', '-A');
	git(repo, 'commit', '-qm', 'work');
	const common = path.join(repo, '.git');
	fs.writeFileSync(git(repo, 'rev-parse', '--path-format=absolute', '--git-path', 'kit-unit-files.txt'), 'tests/x.test.mjs\n');
	const planSha = sha256(PLAN);
	const put = (name, doc) => fs.writeFileSync(path.join(common, name), JSON.stringify(doc));
	if (locks) {
		put('kit-gate-lock.json', { plan: 'docs/plan.md', branch: 'main', startedCommit: base, lock: planSha });
		put('kit-plan-lock.json', { baseSha: base, planSha256: planSha, seats: [{ tier: 4, model: 'claude-fable-5-2' }, { tier: 4, model: 'gemini-pro-orchestrator' }], peerCrossCheck: [{ from: 'A', to: 'B', verdict: 'agree' }, { from: 'B', to: 'A', verdict: 'agree' }], deliberator: { tier: 3, model: 'grok-4.7' }, openEscalations: 0, degradedDeliberation: false, lockedAt: AT });
		put('kit-preflight-lock.json', { ok: true, baseSha: base, planSha256: planSha, baselineHeadSha: base, checkedAt: AT });
	}
	const run = (calls, extraEnv = {}) => {
		const script = "const path = require('node:path'); const a = JSON.parse(process.env.KIT_TEST_ARGS); const m = require(path.join(a.home, 'kit-hooks', 'agent-model.cjs')); process.stdout.write(JSON.stringify(a.calls.map((c) => m.check({ tool_name: c.tool || 'Agent', cwd: a.repo, session_id: c.session || 's1', tool_input: c.input }))));";
		const r = spawnSync(process.execPath, ['-e', script], { env: { ...process.env, KIT_CLAUDE_HOME: home, CLAUDE_CONFIG_DIR: home, KIT_TEST_ARGS: JSON.stringify({ home, repo, calls }), ...extraEnv }, encoding: 'utf8' });
		assert.equal(r.status, 0, `agent-model.cjs check ran: ${r.stderr}`);
		return JSON.parse(r.stdout);
	};
	return { home, repo, common, base, planSha, put, run };
}
const spawnOf = (role, unit = 'U1') => ({ input: { subagent_type: role, prompt: `Role: ${role}\nPlan: docs/plan.md\nUnit: ${unit}\nBuild it.` } });
const denied = (d) => !!d && !!d.hookSpecificOutput && d.hookSpecificOutput.permissionDecision === 'deny';

// why: catches NEW-13 K390a contracts.mjs validates 19-kind EVENT_KINDS at 512 B max, lease expiry and 3/2/1 caps, catalog, fix-round, and seat tuples (U2 B4-5)
test('NEW-13 K390a contracts.mjs validates 19-kind EVENT_KINDS at 512 B max, lease expiry and 3/2/1 caps, catalog, fix-round, and seat tuples', async () => {
	const mod = await load();
	need(mod, ['validateEvent', 'validateLeases', 'validateCatalog', 'validateFixRoundRow', 'validateSeatTuple']);
	assert.equal(mod.EVENT_MAX_BYTES, 512);
	const kinds = [...mod.EVENT_KINDS];
	assert.equal(kinds.length, 21, 'EVENT_KINDS is a closed list of 21 kinds');
	assert.equal(new Set(kinds).size, 21, 'no kind is listed twice');
	for (const k of ['phase-handoff', 'phase-ack', 'auto-compact-airbag', 'plan-lock', 'fence-expand', 'unit-close']) assert.ok(kinds.includes(k), `EVENT_KINDS names ${k}`);
	assert.ok(kinds.every((k) => /^[a-z][a-z0-9-]*$/.test(k)), 'every kind is a lower-case word with hyphens');
	assert.ok(!new RegExp(`node:${'sql'}ite`).test(fs.readFileSync(MOD, 'utf8')), 'contracts.mjs imports no sqlite module');
	// Events: the closed kinds, a row of at most 512 bytes, no newline inside, a msg of at most 160 characters.
	const fence = { kind: 'fence-expand', unit: 'U2', role: 'tester', file: 'tests/a.test.mjs', reason: 'needs a second file', round: 1, at: AT };
	const close = { kind: 'unit-close', unit: 'U1', base: 'a'.repeat(40), head: 'b'.repeat(40), testIntegrity: 0, unitCheck: 0, at: AT };
	const ack = { kind: 'phase-ack', unit: 'U1', at: AT, msg: 'ok' };
	const faults = [];
	const want = (label, got, expected) => { if (got !== expected) faults.push(`${label}: ${got}, wanted ${expected}`); };
	want('a fence-expand row', allowed(() => mod.validateEvent(fence)), true);
	want('a unit-close row', allowed(() => mod.validateEvent(close)), true);
	want('a phase-ack row', allowed(() => mod.validateEvent(ack)), true);
	want('a msg of 160 characters', allowed(() => mod.validateEvent({ ...ack, msg: 'x'.repeat(160) })), true);
	want('a msg of 161 characters', allowed(() => mod.validateEvent({ ...ack, msg: 'x'.repeat(161) })), false);
	want('an unknown kind', allowed(() => mod.validateEvent({ ...ack, kind: 'not-a-kind' })), false);
	want('a newline inside a field', allowed(() => mod.validateEvent({ ...fence, reason: 'two\nlines' })), false);
	want('a carriage return inside a field', allowed(() => mod.validateEvent({ ...fence, reason: 'two\rlines' })), false);
	want('a row over 512 bytes', allowed(() => mod.validateEvent({ ...fence, reason: 'y'.repeat(600) })), false);
	want('a row that is no object', allowed(() => mod.validateEvent('fence-expand')), false);
	// Leases: an expired lease is dropped before the caps count; test-reviewer 3, checker 2 (3 with a queuedStart), e40 1.
	const NOW = 1796200000000;
	const lease = (role, over = {}) => ({ id: `${role}-${Object.keys(over).length}-${Math.abs(role.length)}`, role, expiresAtMs: NOW + 60000, ...over });
	const many = (role, n, over = {}) => Array.from({ length: n }, (_, i) => ({ ...lease(role, over), id: `${role}-${i}` }));
	const leases = (list) => allowed(() => mod.validateLeases({ leases: list }, { nowMs: NOW }));
	want('3 test-reviewer leases', leases(many('test-reviewer', 3)), true);
	want('4 test-reviewer leases', leases(many('test-reviewer', 4)), false);
	want('2 checker leases', leases(many('checker', 2)), true);
	want('3 checker leases and no queuedStart', leases(many('checker', 3)), false);
	want('3 checker leases, one with queuedStart', leases([...many('checker', 2), { ...lease('checker'), id: 'checker-q', queuedStart: true }]), true);
	want('4 checker leases, even with queuedStart', leases([...many('checker', 3), { ...lease('checker'), id: 'checker-q', queuedStart: true }]), false);
	want('1 e40 lease', leases(many('e40', 1)), true);
	want('2 e40 leases', leases(many('e40', 2)), false);
	want('4 test-reviewer leases, 2 of them expired (expiresAtMs)', leases([...many('test-reviewer', 2), ...many('test-reviewer', 2).map((l) => ({ ...l, id: `${l.id}-old`, expiresAtMs: NOW }))]), true);
	want('4 test-reviewer leases, 2 expired (expiresAt text)', leases([...many('test-reviewer', 2), ...many('test-reviewer', 2).map((l) => ({ id: `${l.id}-old`, role: l.role, expiresAt: AT }))]), true);
	want('a lease list that is no object', allowed(() => mod.validateLeases(null, { nowMs: NOW })), false);
	// Fix rounds: the limit is 1 for a bakeoff and 2 for every other kind.
	const round = (kind, limit, over = {}) => allowed(() => mod.validateFixRoundRow({ kind, unit: 'U1', round: 1, limit, reset: false, at: AT, ...over }));
	want('a bakeoff row with limit 1', round('bakeoff', 1), true);
	want('a fixRound row with limit 2', round('fixRound', 2), true);
	want('a bakeoff row with limit 2', round('bakeoff', 2), false);
	want('a fixRound row with limit 1', round('fixRound', 1), false);
	want('a fixRound row with limit 3', round('fixRound', 3), false);
	want('a reset that is no boolean', round('fixRound', 2, { reset: 'yes' }), false);
	// A catalog or a seat tuple that is no object is refused (the catalog and seat shapes are U3's and the plan lock's).
	want('a null catalog', allowed(() => mod.validateCatalog(null)), false);
	want('an empty catalog', allowed(() => mod.validateCatalog({})), false);
	want('a null seat tuple', allowed(() => mod.validateSeatTuple(null)), false);
	want('an empty seat tuple', allowed(() => mod.validateSeatTuple([])), false);
	// The caps are per role: a full set of checkers beside a full set of test-reviewers passes, and a role with no cap of its own
	// is held to LEASE_HARD_CAP (3). A lease with no expiry is refused, never counted as live for ever.
	want('2 checker and 3 test-reviewer leases together', leases([...many('checker', 2), ...many('test-reviewer', 3)]), true);
	assert.equal(mod.LEASE_HARD_CAP, 3, 'a role with no cap of its own is held to 3');
	want('3 tester leases', leases(many('tester', 3)), true);
	want('4 tester leases', leases(many('tester', 4)), false);
	want('a lease with no expiresAt or expiresAtMs', leases([{ id: 'no-end', role: 'tester' }]), false);
	want('a lease with no role', leases([{ id: 'no-role', expiresAtMs: NOW + 60000 }]), false);
	want('an event with no at', allowed(() => mod.validateEvent({ kind: 'phase-ack', unit: 'U1', msg: 'ok' })), false);
	want('an event whose at is no ISO time', allowed(() => mod.validateEvent({ ...ack, at: 'yesterday' })), false);
	// A catalog of tier 1 to 4 entries passes; an entry of a tier outside 1 to 4, or no object, is refused.
	want('a catalog of tier 1 to 4 entries', allowed(() => mod.validateCatalog({ a: { tier: 4 }, b: { tier: 3 }, c: { tier: 1 } })), true);
	want('a catalog list of entries', allowed(() => mod.validateCatalog([{ tier: 2 }, { tier: 4 }])), true);
	want('a catalog entry of tier 7', allowed(() => mod.validateCatalog({ a: { tier: 4 }, b: { tier: 7 } })), false);
	want('a catalog entry of tier 0', allowed(() => mod.validateCatalog({ a: { tier: 0 } })), false);
	want('a catalog entry of tier 3.5', allowed(() => mod.validateCatalog({ a: { tier: 3.5 } })), false);
	want('a catalog entry that is no object', allowed(() => mod.validateCatalog({ a: { tier: 4 }, b: 'x' })), false);
	assert.deepEqual(faults, [], `contracts.mjs validators:\n${faults.join('\n')}`);
});

// why: catches K419a contracts.mjs validatePlanLockReceipt enforces 2 distinct-family tier-4 seats, 2 peerCrossChecks, 3rd-family tier-3 deliberator, and 0 escalations (U2 B4-5)
test('K419a contracts.mjs validatePlanLockReceipt enforces 2 distinct-family tier-4 seats, 2 peerCrossChecks, 3rd-family tier-3 deliberator, and 0 escalations', async () => {
	const mod = await load();
	need(mod, ['validatePlanLockReceipt']);
	const good = () => ({
		baseSha: 'a'.repeat(40),
		planSha256: 'b'.repeat(64),
		seats: [{ tier: 4, model: 'claude-fable-5-2' }, { tier: 4, model: 'gemini-pro-orchestrator' }],
		peerCrossCheck: [{ from: 'A', to: 'B', verdict: 'agree' }, { from: 'B', to: 'A', verdict: 'agree' }],
		deliberator: { tier: 3, model: 'grok-4.7' },
		openEscalations: 0,
		degradedDeliberation: false,
		lockedAt: AT,
	});
	const faults = [];
	const check = (label, doc, expected) => {
		const got = allowed(() => mod.validatePlanLockReceipt(doc));
		if (got !== expected) faults.push(`${label}: ${got}, wanted ${expected}`);
	};
	check('a whole receipt', good(), true);
	check('two tier-4 seats of one family', { ...good(), seats: [{ tier: 4, model: 'claude-fable-5-2' }, { tier: 4, model: 'claude-opus-5-5' }] }, false);
	check('a hosted claude seat paired with a claude seat (hosted claude is not Google)', { ...good(), seats: [{ tier: 4, model: 'claude-fable-5-2' }, { tier: 4, model: 'antigravity/claude-opus-5-5' }] }, false);
	check('one seat only', { ...good(), seats: [{ tier: 4, model: 'claude-fable-5-2' }] }, false);
	check('three seats', { ...good(), seats: [...good().seats, { tier: 4, model: 'grok-4.7' }] }, false);
	check('a seat that is not tier 4', { ...good(), seats: [{ tier: 4, model: 'claude-fable-5-2' }, { tier: 3, model: 'gemini-pro-orchestrator' }] }, false);
	check('one peerCrossCheck record', { ...good(), peerCrossCheck: [{ from: 'A', to: 'B', verdict: 'agree' }] }, false);
	check('two peerCrossCheck records, one empty', { ...good(), peerCrossCheck: [{ from: 'A', to: 'B', verdict: 'agree' }, {}] }, false);
	check('a deliberator of a seat family', { ...good(), deliberator: { tier: 3, model: 'claude-opus-5-5' } }, false);
	check('a deliberator that is tier 2', { ...good(), deliberator: { tier: 2, model: 'grok-4.7' } }, false);
	check('no deliberator and no degraded flag', { ...good(), deliberator: undefined }, false);
	check('an open escalation', { ...good(), openEscalations: 1 }, false);
	check('a degraded deliberation with its notice', { ...good(), deliberator: { tier: 3, model: 'claude-opus-5-5' }, degradedDeliberation: true, singleFamilyNotice: 'only two model families are enabled' }, true);
	check('a degraded deliberation with no notice', { ...good(), deliberator: { tier: 3, model: 'claude-opus-5-5' }, degradedDeliberation: true }, false);
	check('a base sha that is not 40 hex', { ...good(), baseSha: 'abc' }, false);
	check('a plan sha that is not 64 hex', { ...good(), planSha256: 'abc' }, false);
	check('a receipt that is no object', null, false);
	assert.deepEqual(faults, [], `validatePlanLockReceipt:\n${faults.join('\n')}`);
});

// why: catches contracts.mjs validatePreflightReceipt validates ancestor baseSha and planSha256 and AUTH_SOURCES classifyClaudeAuth checks key presence only (U2 B4-5)
test('contracts.mjs validatePreflightReceipt validates ancestor baseSha and planSha256 and AUTH_SOURCES classifyClaudeAuth checks key presence only', async () => {
	const mod = await load();
	need(mod, ['validatePreflightReceipt', 'classifyClaudeAuth']);
	const fx = amFixture({ locks: false });
	const orphan = git(fx.repo, 'commit-tree', 'HEAD^{tree}', '-m', 'elsewhere');
	const doc = (over = {}) => ({ ok: true, baseSha: fx.base, planSha256: fx.planSha, baselineHeadSha: fx.base, checkedAt: AT, ...over });
	const opts = { cwd: fx.repo, planSha256: fx.planSha };
	const faults = [];
	const check = (label, d, expected, o = opts) => {
		const got = allowed(() => mod.validatePreflightReceipt(d, o));
		if (got !== expected) faults.push(`${label}: ${got}, wanted ${expected}`);
	};
	check('a receipt whose baseSha is an ancestor of the advanced HEAD', doc(), true);
	check('a receipt with a plan sha that is not the live one', doc({ planSha256: '0'.repeat(64) }), false);
	check('a receipt whose baseSha is no ancestor of HEAD', doc({ baseSha: orphan }), false);
	check('a baseSha that is not 40 hex', doc({ baseSha: 'abc' }), false);
	check('a baseSha git does not know', doc({ baseSha: '1'.repeat(40) }), false);
	check('ok false', doc({ ok: false }), false);
	check('no baselineHeadSha', doc({ baselineHeadSha: undefined }), false);
	check('a checkedAt that is no ISO time', doc({ checkedAt: 'yesterday' }), false);
	check('a receipt that is no object', 'ok', false);
	assert.deepEqual(faults, [], `validatePreflightReceipt:\n${faults.join('\n')}`);
	// The auth sources, and a classification made from which keys are present, never from their values.
	assert.deepEqual([...mod.AUTH_SOURCES], ['sub', 'oauth-tok', 'api', 'auth-tok', 'helper', 'wif', 'cloud', 'mixed']);
	const src = (r) => (r !== null && typeof r === 'object' ? r.source : r);
	const PROBE = 'not-a-real-value-for-the-presence-test';
	const reads = [];
	const watched = (obj) => new Proxy(obj, { get(t, k) { reads.push(String(k)); return t[k]; } });
	const auth = (env) => src(mod.classifyClaudeAuth(env));
	const authFaults = [];
	const kind = (label, env, expected) => { const got = auth(env); if (got !== expected) authFaults.push(`${label}: ${got}, wanted ${expected}`); };
	const API_KEY = ['ANTHROPIC', 'API', 'KEY'].join('_');
	kind('no key at all (a subscription login)', {}, 'sub');
	kind('an API key', { [API_KEY]: PROBE }, 'api');
	kind('an OAuth token', { CLAUDE_CODE_OAUTH_TOKEN: PROBE }, 'oauth-tok');
	kind('an auth token', { ANTHROPIC_AUTH_TOKEN: PROBE }, 'auth-tok');
	kind('a cloud provider switch', { CLAUDE_CODE_USE_BEDROCK: '1' }, 'cloud');
	kind('an API key and an OAuth token', { [API_KEY]: PROBE, CLAUDE_CODE_OAUTH_TOKEN: PROBE }, 'mixed');
	kind('an API key helper', { [`${API_KEY}_HELPER`]: PROBE }, 'helper');
	kind('a workload identity token', { ANTHROPIC_IDENTITY_TOKEN: PROBE }, 'wif');
	kind('a helper and a workload identity token', { [`${API_KEY}_HELPER`]: PROBE, ANTHROPIC_IDENTITY_TOKEN: PROBE }, 'mixed');
	assert.deepEqual(authFaults, [], `classifyClaudeAuth:\n${authFaults.join('\n')}`);
	const result = mod.classifyClaudeAuth(watched({ [API_KEY]: PROBE, CLAUDE_CODE_OAUTH_TOKEN: PROBE, ANTHROPIC_AUTH_TOKEN: PROBE }));
	assert.deepEqual(reads.filter((k) => /KEY|TOKEN/.test(k)), [], 'classifyClaudeAuth reads no secret value, only which keys are present');
	assert.ok(!JSON.stringify(result).includes(PROBE), 'the classification carries no secret value');
	// A lock made before a rebase holds: a commit whose patch HEAD carries (cherry-picked) counts as an ancestor, while a commit
	// of another patch that HEAD does not hold is refused, by shaIsAncestor and by the preflight receipt that reads it.
	git(fx.repo, 'switch', '-qc', 'side', fx.base);
	fs.writeFileSync(path.join(fx.repo, 'side.txt'), 'side\n');
	git(fx.repo, 'add', '-A');
	git(fx.repo, 'commit', '-qm', 'side');
	const side = git(fx.repo, 'rev-parse', 'HEAD');
	git(fx.repo, 'switch', '-qc', 'other', fx.base);
	fs.writeFileSync(path.join(fx.repo, 'other.txt'), 'other\n');
	git(fx.repo, 'add', '-A');
	git(fx.repo, 'commit', '-qm', 'other');
	const other = git(fx.repo, 'rev-parse', 'HEAD');
	git(fx.repo, 'switch', '-q', 'main');
	git(fx.repo, 'cherry-pick', side);
	assert.notEqual(git(fx.repo, 'rev-parse', 'HEAD'), side, 'the cherry-pick made a new commit');
	assert.equal(mod.shaIsAncestor(fx.repo, side), true, 'a commit whose patch HEAD carries counts as an ancestor');
	assert.equal(mod.shaIsAncestor(fx.repo, other), false, 'a commit of a patch HEAD does not carry is no ancestor');
	assert.equal(allowed(() => mod.validatePreflightReceipt(doc({ baseSha: side }), opts)), true, 'a preflight lock on a rebased base holds');
	assert.equal(allowed(() => mod.validatePreflightReceipt(doc({ baseSha: other }), opts)), false, 'a preflight lock on another patch is refused');
});

// why: catches contracts.mjs signProofRow and verifyProofRow use canonical sorted-key HMAC-SHA256 with timingSafeEqual and round-trip against U1 test-scope.cjs (U2 B4-5)
test('contracts.mjs signProofRow and verifyProofRow use canonical sorted-key HMAC-SHA256 with timingSafeEqual and round-trip against U1 test-scope.cjs', async () => {
	const mod = await load();
	need(mod, ['signProofRow', 'verifyProofRow']);
	assert.ok(/timingSafeEqual/.test(fs.readFileSync(MOD, 'utf8')), 'verifyProofRow compares in constant time');
	const key = crypto.randomBytes(32);
	const row = { unit: 'U1', base: 'a'.repeat(40), head: 'b'.repeat(40), testIntegrity: 0, unitCheck: 0, at: AT, alg: 'hmac-sha256' };
	const signed = mod.signProofRow(row, key);
	assert.equal(signed.hmac, hmacOf(row, key), 'the hmac is HMAC-SHA256 over the sorted-key JSON of every key but hmac');
	assert.match(signed.hmac, /^[0-9a-f]{64}$/);
	assert.deepEqual(Object.keys(signed).sort(), [...Object.keys(row), 'hmac'].sort(), 'signing adds the hmac and no other key');
	const { alg, ...unlabelled } = row;
	assert.equal(mod.signProofRow(unlabelled, key).alg, 'hmac-sha256', 'a row signed with no alg is stamped hmac-sha256');
	const faults = [];
	const verdict = (label, r, k, expected) => { const got = allowed(() => mod.verifyProofRow(r, k)); if (got !== expected) faults.push(`${label}: ${got}, wanted ${expected}`); };
	verdict('a row signed here', signed, key, true);
	verdict('the same row written with its keys in another order', Object.fromEntries(Object.entries(signed).reverse()), key, true);
	verdict('an unsigned row', row, key, false);
	verdict('a row edited after signing', { ...signed, head: 'c'.repeat(40) }, key, false);
	verdict('a row with an added key', { ...signed, note: 'x' }, key, false);
	verdict('a row signed with another key', mod.signProofRow(row, crypto.randomBytes(32)), key, false);
	verdict('an upper-case hmac', { ...signed, hmac: signed.hmac.toUpperCase() }, key, false);
	verdict('a short hmac', { ...signed, hmac: signed.hmac.slice(0, 63) }, key, false);
	verdict('an hmac that is no string', { ...signed, hmac: 7 }, key, false);
	verdict('another alg', { ...signed, alg: 'hmac-sha1' }, key, false);
	verdict('a row that is no object', 'row', key, false);
	assert.deepEqual(faults, [], `verifyProofRow:\n${faults.join('\n')}`);
	// The wire contract with U1: test-scope.cjs reads a close receipt signed by signProofRow and refuses an edited one.
	const hook = require(path.resolve('user/kit-hooks/test-scope.cjs'));
	const repo = fs.realpathSync.native(kitTemp.makeTemp('u2-roundtrip-'));
	git(repo, 'init', '-q', '-b', 'main');
	const plan = '# Plan\r\n\r\n## Units\r\n\r\n| Id | Title |\r\n|---|---|\r\n| U1 | one |\r\n';
	const put = (rel, text) => { fs.mkdirSync(path.dirname(path.join(repo, rel)), { recursive: true }); fs.writeFileSync(path.join(repo, rel), text); };
	put('docs/plan.md', plan);
	put('tests/old.test.mjs', 'old\n');
	git(repo, 'add', '-A');
	git(repo, 'commit', '-qm', 'base');
	const base = git(repo, 'rev-parse', 'HEAD');
	git(repo, 'switch', '-qc', 'feat/x');
	put('tests/first.test.mjs', 'first\n');
	git(repo, 'add', '-A');
	git(repo, 'commit', '-qm', 'unit');
	const unitHead = git(repo, 'rev-parse', 'HEAD');
	put('tests/last.test.mjs', 'last\n');
	git(repo, 'add', '-A');
	git(repo, 'commit', '-qm', 'last');
	const common = path.join(repo, '.git');
	const planSha = sha256(plan.replace(/\r\n/g, '\n'));
	fs.writeFileSync(path.join(common, 'kit-gate-lock.json'), JSON.stringify({ plan: 'docs/plan.md', branch: 'feat/x', startedCommit: base, lock: planSha }));
	fs.writeFileSync(path.join(common, 'kit-plan-lock.json'), JSON.stringify({ baseSha: base, planSha256: planSha, seats: [], peerCrossCheck: [], deliberator: {}, openEscalations: 0, degradedDeliberation: false, lockedAt: AT }));
	const home = path.join(fs.realpathSync.native(kitTemp.makeTemp('u2-roundtrip-home-')), '.claude');
	const keyDir = path.join(home, 'kit-guard', require('../user/kit-tools/kit-launch.cjs').recordName(repo));
	fs.mkdirSync(keyDir, { recursive: true });
	fs.writeFileSync(path.join(keyDir, 'red-run.key'), key, { mode: 0o600 });
	const receipt = { unit: 'U1', base, head: unitHead, testIntegrity: 0, unitCheck: 0, at: AT, alg: 'hmac-sha256' };
	const ask = (rows, command = 'node --test tests/first.test.mjs') => {
		fs.writeFileSync(path.join(common, 'kit-unit-close.jsonl'), `${rows.map((r) => JSON.stringify(r)).join('\n')}\n`);
		const saved = { CI: process.env.CI, KIT_LOAD_GUARD_OFF: process.env.KIT_LOAD_GUARD_OFF, KIT_CLAUDE_HOME: process.env.KIT_CLAUDE_HOME };
		process.env.CI = '';
		process.env.KIT_LOAD_GUARD_OFF = '1';
		process.env.KIT_CLAUDE_HOME = home;
		try {
			return hook.check({ tool_name: 'Bash', tool_input: { command }, cwd: repo });
		} finally {
			for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
		}
	};
	assert.equal(ask([mod.signProofRow(receipt, key)]), null, 'U1 test-scope.cjs accepts a close receipt signed by contracts.signProofRow');
	const edited = ask([{ ...mod.signProofRow(receipt, key), head: base }]);
	assert.ok(edited !== null && edited.hookSpecificOutput && edited.hookSpecificOutput.permissionDecision === 'deny', 'U1 test-scope.cjs refuses a receipt edited after contracts.signProofRow signed it');
	// An edit that leaves the base..head diff whole (the at or unit field) is refused on the hmac alone, not on an empty diff.
	const isDeny = (d) => d !== null && !!d.hookSpecificOutput && d.hookSpecificOutput.permissionDecision === 'deny';
	assert.ok(isDeny(ask([{ ...mod.signProofRow(receipt, key), at: '2026-12-03T00:00:00.000Z' }])), 'a receipt whose at was edited after signing is refused');
	assert.ok(isDeny(ask([{ ...mod.signProofRow(receipt, key), unit: 'U2' }])), 'a receipt whose unit was edited after signing is refused');
	// A head widened to the tip without signing again would cover tests/last.test.mjs: it is refused, and the same receipt signed is
	// allowed. One more commit takes tests/last.test.mjs out of the last commit, so only a receipt can cover it.
	const tip = git(repo, 'rev-parse', 'HEAD');
	put('notes.txt', 'notes\n');
	git(repo, 'add', '-A');
	git(repo, 'commit', '-qm', 'notes');
	assert.ok(isDeny(ask([mod.signProofRow(receipt, key)], 'node --test tests/last.test.mjs')), 'the unit receipt does not cover a test committed after its head');
	assert.ok(isDeny(ask([{ ...mod.signProofRow(receipt, key), head: tip }], 'node --test tests/last.test.mjs')), 'a head widened after signing does not cover tests/last.test.mjs');
	assert.equal(ask([mod.signProofRow({ ...receipt, head: tip }, key)], 'node --test tests/last.test.mjs'), null, 'the same widened receipt, signed, covers tests/last.test.mjs');
});

// why: catches repeat: contracts.verifyProofRow and agent-model Door 1 check run twice on one receipt return identical verdicts (U2 B4-5)
test('repeat: contracts.verifyProofRow and agent-model Door 1 check run twice on one receipt return identical verdicts', async () => {
	const mod = await load();
	need(mod, ['signProofRow', 'verifyProofRow']);
	const key = crypto.randomBytes(32);
	const signed = mod.signProofRow({ unit: 'U1', base: 'a'.repeat(40), head: 'b'.repeat(40), testIntegrity: 0, unitCheck: 0, at: AT, alg: 'hmac-sha256' }, key);
	const tampered = { ...signed, unit: 'U9' };
	const verdicts = [signed, tampered, signed, tampered].map((r) => allowed(() => mod.verifyProofRow(r, key)));
	assert.deepEqual(verdicts, [true, false, true, false], 'verifyProofRow gives the same verdict on the same receipt every time');
	// Door 1: a builder spawn under valid locks passes, and under a preflight lock that names another plan it is refused,
	// the same way on a second run in a fresh process as on the first.
	const good = amFixture();
	const bad = amFixture();
	bad.put('kit-preflight-lock.json', { ok: true, baseSha: bad.base, planSha256: '0'.repeat(64), baselineHeadSha: bad.base, checkedAt: AT });
	const goodRuns = [good.run([spawnOf('builder')]), good.run([spawnOf('builder')])].map((r) => JSON.stringify(r));
	const badRuns = [bad.run([spawnOf('builder')]), bad.run([spawnOf('builder')])].map((r) => JSON.stringify(r));
	assert.equal(goodRuns[0], goodRuns[1], 'Door 1 gives the same answer twice under valid locks');
	assert.equal(badRuns[0], badRuns[1], 'Door 1 gives the same answer twice under a bad lock');
	assert.deepEqual(JSON.parse(goodRuns[0]), [null], 'Door 1 lets a builder spawn through under valid locks');
	assert.ok(denied(JSON.parse(badRuns[0])[0]), `Door 1 refuses a builder spawn when the preflight lock names another plan, got ${badRuns[0]}`);
	// Each other way Door 1 refuses gives the same answer twice too: no plan lock, a preflight base off HEAD, a preflight not ok.
	const noPlanLock = amFixture();
	fs.rmSync(path.join(noPlanLock.common, 'kit-plan-lock.json'));
	const offBase = amFixture();
	const orphan = git(offBase.repo, 'commit-tree', 'HEAD^{tree}', '-m', 'elsewhere');
	offBase.put('kit-preflight-lock.json', { ok: true, baseSha: orphan, planSha256: offBase.planSha, baselineHeadSha: offBase.base, checkedAt: AT });
	const notOk = amFixture();
	notOk.put('kit-preflight-lock.json', { ok: false, baseSha: notOk.base, planSha256: notOk.planSha, baselineHeadSha: notOk.base, checkedAt: AT });
	for (const [label, fx, why] of [['no kit-plan-lock.json', noPlanLock, /no kit-plan-lock\.json/], ['a preflight baseSha that is no ancestor of HEAD', offBase, /baseSha is no ancestor of HEAD/], ['a preflight lock with ok false', notOk, /ok is not true/]]) {
		const runs = [fx.run([spawnOf('builder')]), fx.run([spawnOf('builder')])].map((r) => JSON.stringify(r));
		assert.equal(runs[0], runs[1], `Door 1 gives the same answer twice with ${label}`);
		assert.ok(denied(JSON.parse(runs[0])[0]), `Door 1 refuses a builder spawn with ${label}, got ${runs[0]}`);
		assert.match(JSON.parse(runs[0])[0].hookSpecificOutput.permissionDecisionReason, why, `Door 1 names the reason for ${label}`);
	}
});

// why: catches F3.2 an unknown model given a family by its first word, a tier-3 model claiming a tier-4 seat, an unranked or low deliberator, a made-up baselineHeadSha, or a deleted kit.config.json taking the degraded flag
test('F3.2 contracts.mjs reads families and ranks from the model catalog, refuses unknown or under-rank seats and deliberators and a baselineHeadSha off HEAD, and plan-check reads kit.config.json from HEAD', async () => {
	const mod = await load();
	need(mod, ['modelFamilyOf', 'validateSeatTuple', 'validatePlanLockReceipt', 'validatePreflightReceipt']);
	const faults = [];
	const want = (label, got, expected) => { if (got !== expected) faults.push(`${label}: ${got}, wanted ${expected}`); };
	// Families come from the catalog: an id it does not know is in no family, whatever its first word.
	want('claude-opus-5-5', mod.modelFamilyOf('claude-opus-5-5'), 'anthropic');
	want('a hosted claude model', mod.modelFamilyOf('antigravity/claude-opus-5-5'), 'anthropic');
	want('grok-4.7', mod.modelFamilyOf('grok-4.7'), 'xai');
	for (const m of ['gpt-opus', 'mystery-model-9', 'gemini-nonsense', 'claude-opus-cheap']) want(m, mod.modelFamilyOf(m), '');
	// Seats: two catalog tier-4 models of two families; an unknown model, or a tier-3 model that says tier 4, holds no seat.
	const seat = (model) => ({ tier: 4, model });
	want('fable and gemini-pro-orchestrator seats', allowed(() => mod.validateSeatTuple([seat('claude-fable-5-2'), seat('gemini-pro-orchestrator')])), true);
	want('an unknown seat model', allowed(() => mod.validateSeatTuple([seat('claude-fable-5-2'), seat('gpt-nonsense')])), false);
	want('a tier-3 model claiming tier 4', allowed(() => mod.validateSeatTuple([seat('claude-fable-5-2'), seat('gemini-4-neon')])), false);
	want('two unknown models of made-up families', allowed(() => mod.validateSeatTuple([seat('alpha-1'), seat('beta-1')])), false);
	// Deliberator: a catalog model of rank 3 or higher, at the effort it names; with no effort, its catalog seat.
	const lock = (deliberator, over = {}) => ({ baseSha: 'a'.repeat(40), planSha256: 'b'.repeat(64), seats: [seat('claude-fable-5-2'), seat('gemini-pro-orchestrator')], peerCrossCheck: [{ from: 'A', to: 'B', verdict: 'agree' }, { from: 'B', to: 'A', verdict: 'agree' }], deliberator, openEscalations: 0, degradedDeliberation: false, lockedAt: AT, ...over });
	const plan = (label, doc, expected) => want(label, allowed(() => mod.validatePlanLockReceipt(doc)), expected);
	plan('grok-4.7 with no effort (its catalog seat)', lock({ tier: 3, model: 'grok-4.7' }), true);
	plan('grok-4.7 at xhigh', lock({ tier: 3, model: 'grok-4.7', effort: 'xhigh' }), true);
	plan('grok-4.7 at high (rank 2)', lock({ tier: 3, model: 'grok-4.7', effort: 'high' }), false);
	plan('gpt-5.4', lock({ tier: 3, model: 'gpt-5.4' }), true);
	plan('an unknown deliberator', lock({ tier: 3, model: 'gpt-nonsense' }), false);
	plan('a rank-2 deliberator', lock({ tier: 3, model: 'gpt-5.4-mini' }), false);
	plan('a rank-1 deliberator', lock({ tier: 3, model: 'codex-mini' }), false);
	const degraded = (d) => lock(d, { degradedDeliberation: true, singleFamilyNotice: 'only one family is active' });
	plan('a degraded run with a rank-3 deliberator', degraded({ tier: 3, model: 'claude-opus-5-5' }), true);
	plan('a degraded run with an unknown deliberator', degraded({ tier: 3, model: 'mystery-model-9' }), false);
	plan('a degraded run with a rank-1 deliberator', degraded({ tier: 3, model: 'claude-haiku-5-5' }), false);
	// Preflight receipt: the baseline sha is a commit of HEAD's history, never zeros or a sha git does not know.
	const fx = amFixture({ locks: false });
	const receipt = (over = {}) => ({ ok: true, baseSha: fx.base, planSha256: fx.planSha, baselineHeadSha: fx.base, checkedAt: AT, ...over });
	const pre = (label, doc, expected) => want(label, allowed(() => mod.validatePreflightReceipt(doc, { cwd: fx.repo, planSha256: fx.planSha })), expected);
	pre('a baselineHeadSha at the base', receipt(), true);
	pre('a baselineHeadSha at HEAD', receipt({ baselineHeadSha: git(fx.repo, 'rev-parse', 'HEAD') }), true);
	pre('an all-zero baselineHeadSha', receipt({ baselineHeadSha: ZERO40 }), false);
	pre('a baselineHeadSha git does not know', receipt({ baselineHeadSha: 'f'.repeat(40) }), false);
	pre('a baselineHeadSha off HEAD', receipt({ baselineHeadSha: git(fx.repo, 'commit-tree', 'HEAD^{tree}', '-m', 'elsewhere') }), false);
	assert.deepEqual(faults, [], `F3.2 contracts.mjs:\n${faults.join('\n')}`);
	// plan-check --preflight reads the baseline cache through the same contract: an all-zero baselineHeadSha is a fault.
	const CHECK = path.resolve('user/kit-tools/plan-check.mjs');
	const heads = ['Id', 'Title', 'Files', 'Runs', 'Risk', 'Category', 'Tests', 'Tester'];
	const onePlan = ['# Plan', '', '## Units', '', `| ${heads.join(' | ')} |`, `|${heads.map(() => '---').join('|')}|`, '| U1 | one | `a.txt` | parallel | low | logic | x -> spec-1 | |', '', '- **Rows: R1**', ''].join('\n');
	fs.writeFileSync(path.join(fx.repo, 'docs', 'plan.md'), onePlan);
	const cache = (baselineHeadSha) => fs.writeFileSync(path.join(fx.common, 'kit-baseline-head.json'), JSON.stringify({ ok: true, baseSha: git(fx.repo, 'rev-parse', 'HEAD'), baselineHeadSha, checkedAt: AT }));
	const preflight = () => spawnSync(process.execPath, [CHECK, path.join(fx.repo, 'docs', 'plan.md'), '--preflight'], { cwd: fx.repo, encoding: 'utf8' });
	cache(git(fx.repo, 'rev-parse', 'HEAD'));
	const clean = preflight();
	assert.equal(clean.status, 0, `control: a baseline at HEAD: ${clean.stdout}${clean.stderr}`);
	cache(ZERO40);
	const zero = preflight();
	assert.equal(zero.status, 1, `an all-zero baselineHeadSha passed the preflight: ${zero.stdout}${zero.stderr}`);
	assert.match(zero.stdout, /baselineHeadSha/);
	// --degraded-deliberation reads kit.config.json from HEAD when the checkout has deleted it, and refuses one with no list.
	const measured = (...models) => JSON.stringify({ models: { measured: models } });
	const degradedRun = (setup) => {
		const repo = fs.realpathSync.native(kitTemp.makeTemp('u2-degraded-'));
		git(repo, 'init', '-q', '-b', 'main');
		setup(repo);
		fs.writeFileSync(path.join(repo, 'plan.md'), onePlan);
		return spawnSync(process.execPath, [CHECK, path.join(repo, 'plan.md'), '--lock-rows', '--degraded-deliberation'], { cwd: repo, encoding: 'utf8' });
	};
	const committed = (config, keep) => (repo) => {
		fs.writeFileSync(path.join(repo, 'kit.config.json'), config);
		git(repo, 'add', 'kit.config.json');
		git(repo, 'commit', '-qm', 'config');
		if (!keep) fs.rmSync(path.join(repo, 'kit.config.json'));
	};
	const wide = degradedRun(committed(measured('claude-opus-5-5', 'gemini-4-neon', 'grok-4.7'), false));
	assert.equal(wide.status, 1, `a deleted kit.config.json naming three families let the flag through: ${wide.stdout}${wide.stderr}`);
	assert.match(wide.stdout, /--degraded-deliberation is refused/);
	const narrow = degradedRun(committed(measured('claude-opus-5-5', 'claude-sonnet-5-5'), false));
	assert.equal(narrow.status, 0, `control: a deleted kit.config.json naming one family: ${narrow.stdout}${narrow.stderr}`);
	const noList = degradedRun(committed(JSON.stringify({ models: {} }), true));
	assert.equal(noList.status, 1, `a kit.config.json with no models.measured let the flag through: ${noList.stdout}${noList.stderr}`);
	assert.match(noList.stdout, /--degraded-deliberation is refused/);
	const none = degradedRun(() => {});
	assert.equal(none.status, 0, `control: a repo with no kit.config.json anywhere has no active family: ${none.stdout}${none.stderr}`);
});

// why: guards rule:kit-standards (SPOF-05 outage receipts, live senior models, retry digest, and Door 1)
test('U3 contracts.mjs: SPOF-05 outage receipts, live senior ladder, retry digest, and Door 1', async (t) => {
	assert.match(fs.readFileSync(path.resolve('user/kit-tools/contracts.mjs'), 'utf8'), /export function verifyOutageReceipt/);
const U3_KEY = Buffer.alloc(32, 5);
const U3_NOW = Date.parse('2026-12-12T00:00:00.000Z');
const u3Iso = (ms) => new Date(ms).toISOString();
const U3_HOUR = 3600 * 1000;
const u3Pool = (t4 = {}, t3 = {}) => ({ tier4ModelsByFamily: t4, tier3ModelsByFamily: t3 });
const u3Outage = (mod, repoRoot, planSha256, over = {}, key = U3_KEY) => mod.signOutageReceipt({
	schema: 'kit-outage-receipt/v1', repoRoot, planSha256, downFamilies: ['google'],
	probeEvidence: [{ family: 'google', status: 'down', at: u3Iso(U3_NOW - 120000) }],
	ownerAck: { method: 'm7-passkey', at: u3Iso(U3_NOW - 90000) }, issuedAt: u3Iso(U3_NOW - 60000), expiresAt: u3Iso(U3_NOW + 3 * U3_HOUR), nonce: 'outage-1', ...over,
}, key);

// why: catches an outage receipt taken unsigned, from another repo or plan, past 4 hours or 30 s of clock skew, with an agent's own ack, with no probe evidence, or naming a family the live probe sees up (SPOF-05 A20, A21, U12, U13, U16)
await t.test('SPOF-05 contracts.mjs verifies kit-outage-receipt/v1: HMAC-SHA256, TTL <= 4h, +-30s skew, repoRoot, exact planSha256, known downFamilies, probeEvidence, a non-agent ownerAck, and fails closed on a contradicting live probe', async () => {
	const mod = await load();
	need(mod, ['signOutageReceipt', 'verifyOutageReceipt']);
	assert.equal(mod.OUTAGE_RECEIPT_SCHEMA, 'kit-outage-receipt/v1');
	assert.equal(mod.PROMOTION_RECEIPT_SCHEMA, 'kit-ruler-promotion/v1');
	const repoRoot = kitTemp.makeTemp('u3-outage-repo-');
	const planSha = 'b'.repeat(64);
	const live = u3Pool({ anthropic: ['claude-fable-5-2'], openai: ['gpt-5.4'] }, { anthropic: ['claude-opus-5-5'], xai: ['grok-4.7'] });
	const opts = (over = {}) => ({ key: U3_KEY, repoRoot, planSha256: planSha, now: U3_NOW, livePool: live, ...over });
	const r = (over = {}, key) => u3Outage(mod, repoRoot, planSha, over, key);
	const faults = [];
	const want = (label, got, expected) => { if (got !== expected) faults.push(`${label}: ${got}, wanted ${expected}`); };
	const check = (label, receipt, expected, o = opts()) => want(label, allowed(() => mod.verifyOutageReceipt(receipt, o)), expected);
	const good = r();
	assert.equal(good.alg, 'hmac-sha256');
	assert.match(String(good.hmac), /^[0-9a-f]{64}$/);
	check('a signed receipt', good, true);
	check('a local-tty ack', r({ ownerAck: { method: 'local-tty', at: u3Iso(U3_NOW - 90000) } }), true);
	check('a TTL of exactly 4 hours', r({ issuedAt: u3Iso(U3_NOW - 60000), expiresAt: u3Iso(U3_NOW - 60000 + 4 * U3_HOUR) }), true);
	check('issued 29 s ahead of the clock', r({ issuedAt: u3Iso(U3_NOW + 29000) }), true);
	check('another key', r({}, Buffer.alloc(32, 6)), false);
	check('an edited downFamilies', { ...good, downFamilies: ['google', 'openai'] }, false);
	check('no hmac', { ...good, hmac: undefined }, false);
	check('a wrong schema', r({ schema: 'kit-outage-receipt/v0' }), false);
	check('a TTL of 4 hours and 1 s', r({ issuedAt: u3Iso(U3_NOW - 60000), expiresAt: u3Iso(U3_NOW - 60000 + 4 * U3_HOUR + 1000) }), false);
	check('issued 31 s ahead of the clock', r({ issuedAt: u3Iso(U3_NOW + 31000) }), false);
	check('expired 31 s ago', r({ issuedAt: u3Iso(U3_NOW - 2 * U3_HOUR), expiresAt: u3Iso(U3_NOW - 31000) }), false);
	check('another repoRoot', good, false, opts({ repoRoot: kitTemp.makeTemp('u3-outage-other-') }));
	check('another plan', good, false, opts({ planSha256: 'c'.repeat(64) }));
	check('a null planSha256 replayed on a plan', r({ planSha256: null }), false);
	check('an unknown down family', r({ downFamilies: ['acme'], probeEvidence: [{ family: 'acme', status: 'down', at: u3Iso(U3_NOW - 120000) }] }), false);
	check('no down family', r({ downFamilies: [], probeEvidence: [] }), false);
	check('no probe evidence', r({ probeEvidence: undefined }), false);
	check('probe evidence for another family only', r({ probeEvidence: [{ family: 'openai', status: 'down', at: u3Iso(U3_NOW - 120000) }] }), false);
	check('an agent ack', r({ ownerAck: { method: 'agent', at: u3Iso(U3_NOW - 90000) } }), false);
	check('a prompt ack', r({ ownerAck: { method: 'prompt', at: u3Iso(U3_NOW - 90000) } }), false);
	check('no ack', r({ ownerAck: undefined }), false);
	check('no live pool', good, false, opts({ livePool: undefined }));
	check('a malformed live pool', good, false, opts({ livePool: { tier4ModelsByFamily: 'google' } }));
	assert.deepEqual(faults, [], `kit-outage-receipt/v1 faults:\n${faults.join('\n')}`);
	const contradicted = mod.verifyOutageReceipt(good, opts({ livePool: u3Pool({ google: ['gemini-4-carbon'] }, { anthropic: ['claude-opus-5-5'] }) }));
	assert.equal(contradicted && contradicted.ok, false, 'a receipt naming a family the live probe sees up is refused');
	assert.match(JSON.stringify(contradicted), /OUTAGE_CONTRADICTS_LIVE_PROBE/);
});

// why: catches a seat or deliberator that is senior in the catalog but not live, grok-4.7 seated without xhigh, a ladder step taken while a stricter one is open, or fewer than two live senior models still seating a plan lock (SPOF-05 A22, A23, L0..L3)
await t.test('SPOF-05 contracts.mjs isLiveSeniorModel needs a live rank >= 3 model at its effort, and validateSeatTuple with a live pool walks Ladder L0..L3 and refuses under 2 live senior models', async () => {
	const mod = await load();
	need(mod, ['isLiveSeniorModel', 'validateSeatTuple', 'validatePlanLockReceipt']);
	const faults = [];
	const want = (label, got, expected) => { if (got !== expected) faults.push(`${label}: ${got}, wanted ${expected}`); };
	const grokLive = u3Pool({ google: ['gemini-4-carbon'] }, { xai: ['grok-4.7'] });
	want('grok-4.7 at xhigh, live', mod.isLiveSeniorModel('grok-4.7', 'xhigh', grokLive), true);
	want('grok-4.7 at high, live', mod.isLiveSeniorModel('grok-4.7', 'high', grokLive), false);
	want('grok-4.7 with no effort, live', mod.isLiveSeniorModel('grok-4.7', undefined, grokLive), false);
	want('a dated tier-4 id, live', mod.isLiveSeniorModel('gemini-4-carbon-20261201', undefined, grokLive), true);
	want('claude-opus-5-5, not live', mod.isLiveSeniorModel('claude-opus-5-5', undefined, grokLive), false);
	want('claude-haiku-5-5 listed live', mod.isLiveSeniorModel('claude-haiku-5-5', undefined, u3Pool({}, { anthropic: ['claude-haiku-5-5'] })), false);
	want('no live pool', mod.isLiveSeniorModel('claude-opus-5-5', undefined, undefined), false);
	const seats = (label, list, pool, expected) => want(label, allowed(() => mod.validateSeatTuple(list, { livePool: pool })), expected);
	const t4 = (model) => ({ tier: 4, model });
	const t3 = (model, effort) => ({ tier: 3, model, ...(effort ? { effort } : {}) });
	const bothT4 = u3Pool({ anthropic: ['claude-fable-5-2'], google: ['gemini-4-carbon'] }, { openai: ['gpt-5.4'] });
	seats('L0 two live tier-4 families', [t4('claude-fable-5-2'), t4('gemini-4-carbon')], bothT4, true);
	seats('L0 open but a tier-3 seat taken', [t4('claude-fable-5-2'), t3('gpt-5.4')], bothT4, false);
	seats('L1 one tier-4 and a cross-family grok-4.7 at xhigh', [t4('gemini-4-carbon'), t3('grok-4.7', 'xhigh')], grokLive, true);
	seats('L1 with grok-4.7 at high', [t4('gemini-4-carbon'), t3('grok-4.7', 'high')], grokLive, false);
	seats('L1 with a tier-3 seat that is not live', [t4('gemini-4-carbon'), t3('gpt-5.4')], grokLive, false);
	const noT4 = u3Pool({}, { anthropic: ['claude-opus-5-5'], openai: ['gpt-5.4'] });
	seats('L3 two live tier-3 seats of two families', [t3('claude-opus-5-5'), t3('gpt-5.4')], noT4, true);
	seats('L3 two tier-3 seats of one family', [t3('claude-opus-5-5'), t3('claude-opus-5-5')], u3Pool({}, { anthropic: ['claude-opus-5-5'], openai: ['gpt-5.4'] }), false);
	seats('one live senior model', [t3('claude-opus-5-5'), t3('gpt-5.4')], u3Pool({}, { anthropic: ['claude-opus-5-5'] }), false);
	seats('a malformed live pool', [t4('claude-fable-5-2'), t4('gemini-4-carbon')], { tier4ModelsByFamily: [] }, false);
	want('control: no live pool keeps the strict 2xT4 rule', allowed(() => mod.validateSeatTuple([t4('gemini-4-carbon'), t3('grok-4.7', 'xhigh')])), false);
	const lock = (deliberator) => ({ baseSha: 'a'.repeat(40), planSha256: 'b'.repeat(64), seats: [t4('claude-fable-5-2'), t4('gemini-4-carbon')], peerCrossCheck: [{ from: 'A', to: 'B', verdict: 'agree' }, { from: 'B', to: 'A', verdict: 'agree' }], deliberator, openEscalations: 0, degradedDeliberation: false, lockedAt: AT });
	want('a live third-family deliberator', allowed(() => mod.validatePlanLockReceipt(lock({ tier: 3, model: 'gpt-5.4' }), { livePool: bothT4 })), true);
	want('a deliberator senior in the catalog but not live', allowed(() => mod.validatePlanLockReceipt(lock({ tier: 3, model: 'grok-4.7', effort: 'xhigh' }), { livePool: bothT4 })), false);
	assert.deepEqual(faults, [], `live senior faults:\n${faults.join('\n')}`);
});

// why: catches a retry digest that grows past 200 B, carries a newline or non-ASCII text into a brief, or drops the file:line a second try needs, so retries repeat the failed fix (Intake #1 Row 4)
await t.test('Intake #1 contracts.mjs validates the folded retry digest {attempt, diffSha, hyp, fail, loc, ref} at <= 200 B single-line ASCII, alone and inside a fix-round row', async () => {
	const mod = await load();
	need(mod, ['validateRetryDigest', 'validateFixRoundRow']);
	assert.equal(mod.RETRY_DIGEST_MAX_BYTES, 200);
	const digest = { attempt: 1, diffSha: 'abc1234', hyp: 'off-by-one in the window', fail: 'expected 3 got 4', loc: 'src/win.mjs:42', ref: 'tests/win.test.mjs:7' };
	assert.ok(Buffer.byteLength(JSON.stringify(digest)) <= 200, 'the fixture digest fits');
	const faults = [];
	const want = (label, got, expected) => { if (got !== expected) faults.push(`${label}: ${got}, wanted ${expected}`); };
	const d = (label, value, expected) => want(label, allowed(() => mod.validateRetryDigest(value)), expected);
	d('a full digest', digest, true);
	d('a 200 B digest', { ...digest, hyp: digest.hyp + 'x'.repeat(200 - Buffer.byteLength(JSON.stringify(digest))) }, true);
	d('a 201 B digest', { ...digest, hyp: digest.hyp + 'x'.repeat(201 - Buffer.byteLength(JSON.stringify(digest))) }, false);
	d('a newline in hyp', { ...digest, hyp: 'two\nlines' }, false);
	d('non-ASCII in fail', { ...digest, fail: `bad ${String.fromCharCode(0xe9)}` }, false);
	d('a control character in ref', { ...digest, ref: `a${String.fromCharCode(7)}b` }, false);
	d('attempt 0', { ...digest, attempt: 0 }, false);
	d('attempt 1.5', { ...digest, attempt: 1.5 }, false);
	d('a diffSha that is not hex', { ...digest, diffSha: 'not-a-sha' }, false);
	d('no loc', { ...digest, loc: undefined }, false);
	d('a loc with no line', { ...digest, loc: 'src/win.mjs' }, false);
	d('no hyp', { ...digest, hyp: undefined }, false);
	d('a digest that is no object', 'attempt 1', false);
	const round = { kind: 'fix', limit: 2, reset: false, round: 1 };
	want('a fix-round row with no digest', allowed(() => mod.validateFixRoundRow(round)), true);
	want('a fix-round row with a digest', allowed(() => mod.validateFixRoundRow({ ...round, digest })), true);
	want('a fix-round row with a 201 B digest', allowed(() => mod.validateFixRoundRow({ ...round, digest: { ...digest, hyp: 'y'.repeat(200) } })), false);
	assert.deepEqual(faults, [], `retry digest faults:\n${faults.join('\n')}`);
});

// why: catches Door 1 letting a builder spawn through on a plan lock that only says degradedDeliberation: true, with no signed outage receipt for the live plan (SPOF-05 A20)
await t.test('SPOF-05 Door 1 in agent-model.cjs refuses an unsigned degradedDeliberation plan lock and needs a verified kit-outage-receipt/v1 for the live plan', async () => {
	const mod = await load();
	need(mod, ['signOutageReceipt', 'recordNameOf']);
	const degradedLock = (fx) => ({ baseSha: fx.base, planSha256: fx.planSha, seats: [{ tier: 4, model: 'claude-fable-5-2' }, { tier: 4, model: 'gemini-pro-orchestrator' }], peerCrossCheck: [{ from: 'A', to: 'B', verdict: 'agree' }, { from: 'B', to: 'A', verdict: 'agree' }], deliberator: { tier: 3, model: 'claude-opus-5-5' }, openEscalations: 0, degradedDeliberation: true, singleFamilyNotice: 'only two model families are live', lockedAt: AT });
	const withKey = (fx) => {
		const dir = path.join(fx.home, 'kit-guard', mod.recordNameOf(fx.repo));
		fs.mkdirSync(dir, { recursive: true });
		fs.writeFileSync(path.join(dir, 'red-run.key'), U3_KEY);
	};
	const healthy = amFixture();
	assert.deepEqual(healthy.run([spawnOf('builder')]), [null], 'control: a full-deliberation lock lets the builder through');
	const unsigned = amFixture();
	unsigned.put('kit-plan-lock.json', degradedLock(unsigned));
	withKey(unsigned);
	const wrongKey = amFixture();
	wrongKey.put('kit-plan-lock.json', degradedLock(wrongKey));
	withKey(wrongKey);
	wrongKey.put('kit-outage-receipt.json', u3Outage(mod, wrongKey.repo, wrongKey.planSha, { issuedAt: new Date(Date.now() - 60000).toISOString(), expiresAt: new Date(Date.now() + U3_HOUR).toISOString() }, Buffer.alloc(32, 6)));
	const otherPlan = amFixture();
	otherPlan.put('kit-plan-lock.json', degradedLock(otherPlan));
	withKey(otherPlan);
	otherPlan.put('kit-outage-receipt.json', u3Outage(mod, otherPlan.repo, 'c'.repeat(64), { issuedAt: new Date(Date.now() - 60000).toISOString(), expiresAt: new Date(Date.now() + U3_HOUR).toISOString() }));
	for (const [label, fx] of [['no outage receipt', unsigned], ['a receipt signed by another key', wrongKey], ['a receipt for another plan', otherPlan]]) {
		const got = fx.run([spawnOf('builder')])[0];
		assert.ok(denied(got), `Door 1 refuses a degraded lock with ${label}, got ${JSON.stringify(got)}`);
		const reason = got.hookSpecificOutput.permissionDecisionReason;
		assert.match(reason, /outage/i, `Door 1 names the outage receipt for ${label}`);
		assert.match(reason, /^[\x20-\x7e]+$/, 'the refusal is ASCII');
	}
});
});

// why: catches #38 runs.jsonl d2r (denies_to_recovery_turns) schema accepting >512 B, non-ASCII, or negative d2r while preserving G3-1 contracts
test('#38 contracts.mjs validates runs.jsonl <=512 B pure ASCII with additive non-negative d2r and preserves G3-1 contracts', async () => {
	const mod = await load();
	assert.equal(mod.RUN_ROW_MAX_BYTES, 512, 'contracts.mjs must export RUN_ROW_MAX_BYTES = 512');
	need(mod, ['validateRunRow', 'validateEvent', 'validateFixRoundRow', 'signProofRow', 'verifyProofRow']);

	const valid = {
		at: AT,
		runId: 'run-220-1',
		d2r: 1.5,
		tokTurn: 4200,
		callTurn: 3,
		shChars: 180,
	};
	assert.equal(mod.validateRunRow(valid).ok, true, 'valid runs.jsonl row with d2r passes');
	assert.equal(mod.validateRunRow({ ...valid, d2r: 0 }).ok, true, 'zero d2r is non-negative and allowed');

	const withoutD2r = { at: AT, runId: 'run-legacy-1', tokTurn: 1000, callTurn: 2, shChars: 80 };
	assert.equal(mod.validateRunRow(withoutD2r).ok, true, 'additive d2r: legacy runs.jsonl row without d2r still passes');

	const negD2r = mod.validateRunRow({ ...valid, d2r: -0.5 });
	assert.equal(negD2r.ok, false, 'negative d2r must be denied');

	const nanD2r = mod.validateRunRow({ ...valid, d2r: Number.NaN });
	assert.equal(nanD2r.ok, false, 'NaN d2r must be denied');

	const strD2r = mod.validateRunRow({ ...valid, d2r: '1' });
	assert.equal(strD2r.ok, false, 'string d2r must be denied');

	const over512 = mod.validateRunRow({ ...valid, runId: 'r'.repeat(500) });
	assert.equal(over512.ok, false, 'runs.jsonl row > 512 B must be denied');

	const nonAscii = mod.validateRunRow({ ...valid, runId: `run-${String.fromCharCode(0x2014)}` });
	assert.equal(nonAscii.ok, false, 'non-ASCII runs.jsonl row must be denied');

	const withNewline = mod.validateRunRow({ ...valid, runId: 'run\n1' });
	assert.equal(withNewline.ok, false, 'newline in runs.jsonl row must be denied');

	// G3-1 control: existing validateEvent and signProofRow/verifyProofRow remain intact.
	assert.equal(mod.validateEvent({ kind: 'gate', at: AT, msg: 'ok' }).ok, true);
	const key = Buffer.alloc(32, 9);
	const signed = mod.signProofRow({ kind: 'unit-close', unit: 'u3' }, key);
	assert.equal(mod.verifyProofRow(signed, key), true);
});

// why: catches build-stage missing from 20-kind EVENT_KINDS, exceeding 400 B, holding non-ASCII, or breaking build-totals
test('EVT-0434 contracts.mjs adds 20th build-stage kind at <=400 B pure ASCII without affecting build-totals', async () => {
	const mod = await load();
	assert.equal(mod.EVENT_KINDS.length, 21, 'EVENT_KINDS has 21 closed kinds');
	assert.ok(mod.EVENT_KINDS.includes('stage-grade'), 'EVENT_KINDS includes stage-grade');
	assert.ok(mod.EVENT_KINDS.includes('build-stage'), 'EVENT_KINDS includes build-stage');
	assert.equal(mod.BUILD_STAGE_MAX_BYTES, 400, 'contracts.mjs exports BUILD_STAGE_MAX_BYTES = 400');

	const stageRow = { at: AT, kind: 'build-stage', buildKey: 'v231-patch', stage: 'S0', detail: 'armed' };
	assert.equal(mod.validateEvent(stageRow).ok, true, 'valid build-stage row with {at, kind, buildKey, stage, detail} passes');

	const specRow = { at: AT, kind: 'build-stage', build: 'v231-patch', stage: 'S0', src: 'wave0', head: '098dac3', msg: 'started' };
	assert.equal(mod.validateEvent(specRow).ok, true, 'valid build-stage row with {at, kind, build, stage, src, head, msg} passes');

	const baseLen = Buffer.byteLength(JSON.stringify({ at: AT, kind: 'build-stage', buildKey: 'v231', stage: 'S0', detail: '' }));
	const exact400 = { at: AT, kind: 'build-stage', buildKey: 'v231', stage: 'S0', detail: 'x'.repeat(400 - baseLen) };
	assert.equal(Buffer.byteLength(JSON.stringify(exact400)), 400);
	assert.equal(mod.validateEvent(exact400).ok, true, 'exactly 400 B build-stage row passes');

	const over400 = { at: AT, kind: 'build-stage', buildKey: 'v231', stage: 'S0', detail: 'x'.repeat(401 - baseLen) };
	assert.equal(Buffer.byteLength(JSON.stringify(over400)), 401);
	assert.equal(mod.validateEvent(over400).ok, false, '401 B build-stage row is denied');

	assert.equal(mod.validateEvent({ ...stageRow, detail: `bad ${String.fromCharCode(0xe9)}` }).ok, false, 'non-ASCII build-stage row is denied');
	assert.equal(mod.validateEvent({ ...stageRow, detail: 'line1\nline2' }).ok, false, 'newline in build-stage detail is denied');
	assert.equal(mod.validateEvent({ at: AT, kind: 'build-stage', buildKey: 'v231' }).ok, false, 'missing stage is denied');
	assert.equal(mod.validateEvent({ at: AT, kind: 'build-stage', stage: 'S0' }).ok, false, 'missing buildKey and build is denied');
	assert.equal(mod.validateEvent({ ...stageRow, extraKey: 'nope' }).ok, false, 'unknown key on build-stage row is denied');
	assert.equal(mod.validateEvent({ ...stageRow, kind: 'stage' }).ok, false, 'unknown kind stage is denied');

	const totals = await import(pathToFileURL(path.resolve('user/kit-tools/build-totals.mjs')).href);
	const baseEvents = [{ kind: 'unit-close', unit: 'U1', at: AT }];
	const withStage = [...baseEvents, stageRow, specRow];
	const opts = { build: 'v231', ver: '2.3.1', evRef: 'EVT-0434', ts: AT, priorStreak: 0 };
	assert.deepEqual(
		totals.computeTotals({ events: withStage, ...opts }),
		totals.computeTotals({ events: baseEvents, ...opts }),
		'build-totals.mjs output is unchanged by build-stage rows',
	);
});

// why: catches U1 contracts.mjs readRedRunKey pinned claudeHome + ancestor-junction check, #21 HMAC+kid shim, MemoryOutcomeRow, and buildSeatTuple rank/from
test('U1 contracts.mjs hardens readRedRunKey, exports #21 HMAC+kid shim, MemoryOutcomeRow, and buildSeatTuple rank/from', async () => {
	const mod = await load();
	need(mod, ['readRedRunKey', 'signMemoryRow', 'verifyMemoryRow', 'validateMemoryOutcomeRow', 'verifyMemoryOutcomeRow', 'buildSeatTuple']);

	// 1. readRedRunKey: pinned claudeHome ignores env hijack + rejects symlink/junction ancestors and hardlinks.
	const homeReal = fs.realpathSync.native(kitTemp.makeTemp('u1-khome-real-'));
	const homeFake = fs.realpathSync.native(kitTemp.makeTemp('u1-khome-fake-'));
	const repoDir = fs.realpathSync.native(kitTemp.makeTemp('u1-krepo-'));
	const recName = mod.recordNameOf(repoDir);
	const keyReal = crypto.randomBytes(32);
	const keyFake = crypto.randomBytes(32);
	fs.mkdirSync(path.join(homeReal, 'kit-guard', recName), { recursive: true });
	fs.mkdirSync(path.join(homeFake, 'kit-guard', recName), { recursive: true });
	fs.writeFileSync(path.join(homeReal, 'kit-guard', recName, 'red-run.key'), keyReal);
	fs.writeFileSync(path.join(homeFake, 'kit-guard', recName, 'red-run.key'), keyFake);

	const prevKitHome = process.env.KIT_CLAUDE_HOME;
	try {
		process.env.KIT_CLAUDE_HOME = homeFake;
		const pinned = mod.readRedRunKey([repoDir], { claudeHome: homeReal });
		assert.ok(Buffer.isBuffer(pinned) && pinned.equals(keyReal), 'pinned claudeHome must ignore KIT_CLAUDE_HOME hijack');
	} finally {
		if (prevKitHome === undefined) delete process.env.KIT_CLAUDE_HOME;
		else process.env.KIT_CLAUDE_HOME = prevKitHome;
	}

	// Hardlink to red-run.key must be rejected (nlink !== 1).
	const hlHome = fs.realpathSync.native(kitTemp.makeTemp('u1-khome-hl-'));
	const hlRecDir = path.join(hlHome, 'kit-guard', recName);
	fs.mkdirSync(hlRecDir, { recursive: true });
	const hlKeyPath = path.join(hlRecDir, 'red-run.key');
	fs.linkSync(path.join(homeReal, 'kit-guard', recName, 'red-run.key'), hlKeyPath);
	assert.equal(mod.readRedRunKey([repoDir], { claudeHome: hlHome }), null, 'hardlinked red-run.key must return null');

	// Ancestor junction/symlink on kit-guard must be rejected.
	const jHome = fs.realpathSync.native(kitTemp.makeTemp('u1-khome-junc-'));
	try {
		fs.symlinkSync(path.join(homeReal, 'kit-guard'), path.join(jHome, 'kit-guard'), process.platform === 'win32' ? 'junction' : 'dir');
		assert.equal(mod.readRedRunKey([repoDir], { claudeHome: jHome }), null, 'ancestor junction on kit-guard must return null');
	} catch (e) {
		if (e.code !== 'EPERM' && e.code !== 'EACCES') throw e;
	}

	// 2. #21 HMAC+kid shim: signMemoryRow / verifyMemoryRow with single key and keyring + null-key fail-closed.
	const signed = mod.signMemoryRow({ id: 'c1', cue: 'test' }, keyReal, 'k1');
	assert.equal(signed.alg, 'hmac-sha256');
	assert.equal(signed.kid, 'k1');
	assert.equal(mod.verifyMemoryRow(signed, keyReal), true);
	assert.equal(mod.verifyMemoryRow(signed, { k1: keyReal, k2: keyFake }), true);
	assert.equal(mod.verifyMemoryRow(signed, { k2: keyFake }), false, 'unknown kid must fail');
	assert.equal(mod.verifyMemoryRow(signed, null), false, 'null key must fail closed');
	assert.equal(mod.verifyMemoryRow({ ...signed, cue: 'tampered' }, keyReal), false);

	// 3. MemoryOutcomeRow validator + verifier.
	const outcomeRow = mod.signMemoryRow({
		at: AT,
		kind: 'mem:hit',
		sessionId: 'sess-1',
		cardId: 'card-001',
		stage: 'cli',
		bytes: 180,
	}, keyReal, 'k1');
	assert.equal(mod.validateMemoryOutcomeRow(outcomeRow).ok, true);
	assert.equal(mod.verifyMemoryOutcomeRow(outcomeRow, keyReal).ok, true);
	assert.equal(mod.validateMemoryOutcomeRow({ ...outcomeRow, kind: 'mem:bogus' }).ok, false);
	assert.equal(mod.verifyMemoryOutcomeRow(outcomeRow, null).ok, false);

	// 4. buildSeatTuple: adds rank + from ('hook'|'launcher'), rejects/drops 'self'.
	const tHook = mod.buildSeatTuple({ provider: 'antigravity', model: 'gemini-4-neon', reasoningOption: 'medium', commitSha: 'a'.repeat(40), from: 'hook' });
	assert.equal(typeof tHook.rank, 'number');
	assert.equal(tHook.from, 'hook');
	const tLauncher = mod.buildSeatTuple({ provider: 'claude', model: 'claude-sonnet-5-5', reasoningOption: 'medium', commitSha: 'a'.repeat(40), from: 'launcher' });
	assert.equal(tLauncher.from, 'launcher');
	const tSelf = mod.buildSeatTuple({ provider: 'claude', model: 'claude-sonnet-5-5', reasoningOption: 'medium', commitSha: 'a'.repeat(40), from: 'self' });
	assert.notEqual(tSelf.from, 'self', 'buildSeatTuple must drop from:self');
});

// why: catches #228 stage-grade contract drift (21st EVENT_KINDS, 16-key allowlist, <=400 B ASCII, forward-compat schemaVersion/stream, FORBIDDEN_BUILD_KEYS)
test('#228 contracts.mjs exports 21st stage-grade kind, STAGE_GRADE_KEYS 16-key allowlist, and fail-closed validateStageGradeEvent', async () => {
	const mod = await load();
	assert.equal(mod.EVENT_KINDS.length, 21);
	assert.ok(mod.EVENT_KINDS.includes('stage-grade'));
	assert.equal(mod.STAGE_GRADE_MAX_BYTES, 400);
	assert.equal(mod.STAGE_GRADE_KEYS.length, 16);
	assert.deepEqual([...mod.STAGE_GRADE_KEYS], ['v', 'schemaVersion', 'kind', 'stream', 'at', 'buildKey', 'stage', 'state', 'grade', 'score', 'durMin', 'files', 'units', 'pushes', 'splitTarget', 'head']);

	const valid = {
		v: 1,
		schemaVersion: 1,
		kind: 'stage-grade',
		stream: 'scorecard',
		at: AT,
		buildKey: 'feat-v262-trust-rails',
		stage: 'CI',
		state: 'complete',
		grade: 'A+',
		score: 100,
		durMin: 12.5,
		files: 8,
		units: 2,
		pushes: 1,
		splitTarget: '80/20',
		head: '59cbcdb1',
	};
	assert.equal(mod.validateStageGradeEvent(valid).ok, true);
	assert.equal(mod.validateEvent(valid).ok, true);

	// Forward-compat: v:1 alone, schemaVersion:1 alone, and omitted stream all pass.
	const onlyV = { ...valid };
	delete onlyV.schemaVersion;
	delete onlyV.stream;
	assert.equal(mod.validateStageGradeEvent(onlyV).ok, true);

	const onlySchema = { ...valid };
	delete onlySchema.v;
	assert.equal(mod.validateStageGradeEvent(onlySchema).ok, true);

	const neitherVersion = { ...valid };
	delete neitherVersion.v;
	delete neitherVersion.schemaVersion;
	assert.equal(mod.validateStageGradeEvent(neitherVersion).ok, false);

	// Fail closed on free-text/secret fields, FORBIDDEN_BUILD_KEYS, traversal, non-ASCII, and >400 B.
	for (const bad of [
		{ ...valid, msg: 'free text' },
		{ ...valid, secret: 'sk-live-abc' },
		{ ...valid, buildKey: '.' },
		{ ...valid, buildKey: '..' },
		{ ...valid, buildKey: '__proto__' },
		{ ...valid, buildKey: 'constructor' },
		{ ...valid, buildKey: 'prototype' },
		{ ...valid, buildKey: 'a..b' },
		{ ...valid, buildKey: '-flag' },
		{ ...valid, buildKey: `bad-${String.fromCharCode(0x2014)}` },
		{ ...valid, stream: 'memory' },
		{ ...valid, stage: 'Deploy' },
		{ ...valid, splitTarget: '75/25' },
		{ ...valid, score: 101 },
	]) {
		assert.equal(mod.validateStageGradeEvent(bad).ok, false, `must reject ${JSON.stringify(bad)}`);
		assert.equal(mod.validateEvent(bad).ok, false, `validateEvent must reject ${JSON.stringify(bad)}`);
	}
});

// why: catches #207-P1/#208/#230 contract drift: EVENT_SCHEMA_VERSION, optional schemaVersion/stream validation, 8 MEMORY_EVENT_VERBS + 12 MEMORY_OUTCOME_KINDS, additive MemoryOutcomeRow fields, canonical normalizeProvider/deriveCanonicalSessionKey, and kit.config board flags
test('U5 contracts.mjs enforces EVENT_SCHEMA_VERSION, stream slug, 12 MEMORY_OUTCOME_KINDS, additive MemoryOutcomeRow fields, canonical session keys, and kit.config board flags', async () => {
	const mod = await load();
	need(mod, ['validateEvent', 'validateMemoryOutcomeRow', 'verifyMemoryOutcomeRow', 'signMemoryRow', 'normalizeProvider', 'deriveCanonicalSessionKey']);

	// 1. EVENT_SCHEMA_VERSION and optional schemaVersion/stream validation in validateEvent().
	assert.equal(mod.EVENT_SCHEMA_VERSION, 1);
	assert.equal(mod.validateEvent({ kind: 'hook', at: AT, schemaVersion: 1, stream: 'build_main', msg: 'ok' }).ok, true);
	assert.equal(mod.validateEvent({ kind: 'hook', at: AT, schemaVersion: 1, stream: 'a', msg: 'ok' }).ok, true);
	assert.equal(mod.validateEvent({ kind: 'hook', at: AT, stream: 'a'.repeat(32), msg: 'ok' }).ok, true);
	assert.equal(mod.validateEvent({ kind: 'build-stage', at: AT, schemaVersion: 1, stream: 'build-stage', buildKey: 'v2.6.2', stage: 'S0' }).ok, true);
	for (const badVer of [0, 2, '1', null, true, 1.5, Number.NaN]) {
		assert.equal(mod.validateEvent({ kind: 'hook', at: AT, schemaVersion: badVer, msg: 'bad' }).ok, false, `must reject schemaVersion=${String(badVer)}`);
	}
	for (const badStream of ['', 'BAD STREAM!', 'UPPER', '1start', '_lead', '-lead', 'a.b', 'a/b', 'a'.repeat(33), 123, null]) {
		assert.equal(mod.validateEvent({ kind: 'hook', at: AT, stream: badStream, msg: 'bad' }).ok, false, `must reject stream=${JSON.stringify(badStream)}`);
	}

	// 2. MEMORY_EVENT_VERBS (8) and MEMORY_OUTCOME_KINDS (12 total = 4 non-miss legacy + 8 verbs sharing mem:miss).
	const expectedVerbs = ['mem:check', 'mem:pull', 'mem:use', 'mem:update', 'mem:dream_start', 'mem:dream_done', 'mem:miss', 'mem:abstain'];
	const expectedLegacy = ['mem:hit', 'mem:inject', 'mem:ack', 'mem:outcome'];
	assert.equal(Object.isFrozen(mod.MEMORY_EVENT_VERBS), true);
	assert.equal(Object.isFrozen(mod.MEMORY_OUTCOME_KINDS), true);
	assert.deepEqual([...mod.MEMORY_EVENT_VERBS], expectedVerbs);
	assert.equal(mod.MEMORY_OUTCOME_KINDS.length, 12);
	assert.equal(new Set(mod.MEMORY_OUTCOME_KINDS).size, 12);
	for (const kind of [...expectedVerbs, ...expectedLegacy]) {
		assert.ok(mod.MEMORY_OUTCOME_KINDS.includes(kind), `MEMORY_OUTCOME_KINDS must include ${kind}`);
	}

	// 3. validateMemoryOutcomeRow() additive fields and verifyMemoryOutcomeRow().
	const key = crypto.randomBytes(32);
	const baseMem = {
		at: AT,
		kind: 'mem:use',
		sk: '0123456789abcdef',
		verified: true,
		adapter: 'claude',
		mode: 'enforce',
		score: 0.95,
		reason: 'delivered',
		turnId: 'turn-1',
		role: 'lead',
		layer: 'L3',
	};
	const signedMem = mod.signMemoryRow(baseMem, key, 'k2');
	assert.equal(mod.validateMemoryOutcomeRow(signedMem).ok, true);
	assert.equal(mod.verifyMemoryOutcomeRow(signedMem, { k2: key }).ok, true);

	for (const kind of mod.MEMORY_OUTCOME_KINDS) {
		assert.equal(mod.validateMemoryOutcomeRow({ at: AT, kind, sk: '0123456789abcdef' }).ok, true, `kind=${kind} with sk passes`);
	}
	assert.equal(mod.validateMemoryOutcomeRow({ at: AT, kind: 'mem:hit', sessionId: 'legacy-session-1' }).ok, true, 'legacy row without sk passes');
	assert.equal(mod.validateMemoryOutcomeRow({ ...baseMem, sessionId: '0123456789abcdef', score: 0, verified: false, mode: 'off', adapter: 't3', kid: 'k10' }).ok, true);
	assert.equal(mod.validateMemoryOutcomeRow({ ...baseMem, mode: 'shadow', reason: 'r'.repeat(64), turnId: 't'.repeat(64), role: 'a'.repeat(32), layer: 'l'.repeat(32) }).ok, true);

	for (const bad of [
		{ at: AT, kind: 'mem:use' },
		{ ...baseMem, sk: 'not-16-hex' },
		{ ...baseMem, sk: '0123456789ABCDEF' },
		{ ...baseMem, sk: '0123456789abcde' },
		{ ...baseMem, sk: '0123456789abcdef0' },
		{ ...baseMem, sk: null },
		{ ...baseMem, sessionId: '   ' },
		{ ...baseMem, sessionId: 42 },
		{ ...baseMem, verified: 'yes' },
		{ ...baseMem, verified: 1 },
		{ ...baseMem, adapter: 'BAD!' },
		{ ...baseMem, adapter: 'a' },
		{ ...baseMem, adapter: 'a'.repeat(25) },
		{ ...baseMem, adapter: '__proto__' },
		{ ...baseMem, adapter: 'constructor' },
		{ ...baseMem, adapter: 'prototype' },
		{ ...baseMem, mode: 'on' },
		{ ...baseMem, mode: '' },
		{ ...baseMem, score: -0.01 },
		{ ...baseMem, score: Number.NaN },
		{ ...baseMem, score: Number.POSITIVE_INFINITY },
		{ ...baseMem, score: '0.5' },
		{ ...baseMem, reason: 'r'.repeat(65) },
		{ ...baseMem, reason: 7 },
		{ ...baseMem, turnId: 't'.repeat(65) },
		{ ...baseMem, turnId: 7 },
		{ ...baseMem, role: 'a'.repeat(33) },
		{ ...baseMem, role: 7 },
		{ ...baseMem, layer: 'l'.repeat(33) },
		{ ...baseMem, layer: 7 },
		{ ...baseMem, kid: 'badkid' },
		{ ...baseMem, kid: 'k' },
		{ ...baseMem, kid: 'K1' },
		{ ...baseMem, kid: 'k1a' },
		{ ...baseMem, kid: 1 },
	]) {
		assert.equal(mod.validateMemoryOutcomeRow(bad).ok, false, `validateMemoryOutcomeRow must reject ${JSON.stringify(bad)}`);
	}
	// R14 F1: verifyMemoryOutcomeRow negative cases (tampered payload, wrong key, unknown kid, stripped hmac/kid).
	const signedMemCheck = mod.signMemoryRow(baseMem, key, 'k2');
	assert.equal(mod.verifyMemoryOutcomeRow(signedMemCheck, { k2: key }).ok, true);
	assert.equal(mod.verifyMemoryOutcomeRow({ ...signedMemCheck, score: 0.1 }, { k2: key }).ok, false, 'tampered score must fail verify');
	assert.equal(mod.verifyMemoryOutcomeRow({ ...signedMemCheck, kind: 'mem:pull' }, { k2: key }).ok, false, 'tampered kind must fail verify');
	assert.equal(mod.verifyMemoryOutcomeRow({ ...signedMemCheck, sk: 'fedcba9876543210' }, { k2: key }).ok, false, 'tampered sk must fail verify');
	assert.equal(mod.verifyMemoryOutcomeRow(signedMemCheck, { k2: crypto.randomBytes(32) }).ok, false, 'wrong key must fail verify');
	assert.equal(mod.verifyMemoryOutcomeRow(signedMemCheck, { k9: key }).ok, false, 'unknown kid must fail verify');
	const { hmac: _dropHmac, ...noHmacMem } = signedMemCheck;
	assert.equal(mod.verifyMemoryOutcomeRow(noHmacMem, { k2: key }).ok, false, 'stripped hmac must fail verify');
	const { kid: _dropKid, ...noKidMem } = signedMemCheck;
	assert.equal(mod.verifyMemoryOutcomeRow(noKidMem, { k2: key }).ok, false, 'stripped kid must fail verify');

	// 4. Canonical normalizeProvider() and deriveCanonicalSessionKey() parity (#230).
	assert.equal(mod.normalizeProvider('agy'), 'antigravity');
	assert.equal(mod.normalizeProvider('  AGY  '), 'antigravity');
	assert.equal(mod.normalizeProvider('ANTIGRAVITY'), 'antigravity');
	assert.equal(mod.normalizeProvider('claude'), 'claude');
	assert.equal(mod.normalizeProvider('codex'), 'codex');
	assert.equal(mod.normalizeProvider('t3'), 't3');
	assert.equal(mod.normalizeProvider('generic'), 'generic');
	assert.equal(mod.normalizeProvider('a'.repeat(24)), 'a'.repeat(24));
	for (const badProv of ['', '   ', null, undefined, 123, 'a', 'a'.repeat(25), 'INVALID!', '1bad', '__proto__', 'constructor', 'prototype']) {
		assert.equal(mod.normalizeProvider(badProv), null, `normalizeProvider must reject ${JSON.stringify(badProv)}`);
	}

	const agySk = mod.deriveCanonicalSessionKey('agy', 'session-abc-123');
	const fullSk = mod.deriveCanonicalSessionKey('antigravity', 'session-abc-123');
	const trimSk = mod.deriveCanonicalSessionKey('  AGY ', '  session-abc-123  ');
	const expectedSk = sha256('antigravity|session-abc-123').slice(0, 16);
	assert.match(agySk, /^[0-9a-f]{16}$/);
	assert.equal(agySk, fullSk);
	assert.equal(trimSk, fullSk);
	assert.equal(agySk, expectedSk);
	assert.notEqual(mod.deriveCanonicalSessionKey('claude', 'session-abc-123'), fullSk);
	for (const [prov, sess] of [
		['claude', ''],
		['claude', '   '],
		['claude', null],
		['claude', undefined],
		['claude', 123],
		['', 'session-abc-123'],
		[null, 'session-abc-123'],
		['INVALID!', 'session-abc-123'],
		['__proto__', 'session-abc-123'],
		['constructor', 'session-abc-123'],
		['prototype', 'session-abc-123'],
	]) {
		assert.equal(mod.deriveCanonicalSessionKey(prov, sess), null, `deriveCanonicalSessionKey(${JSON.stringify(prov)}, ${JSON.stringify(sess)}) must return null`);
	}

	// 5. kit.config.json board flags + pinned keys preserved.
	const cfg = JSON.parse(fs.readFileSync(path.resolve('kit.config.json'), 'utf8'));
	assert.equal(cfg.board.stream, 'on');
	assert.equal(cfg.board.memoryTab, 'on');
	assert.equal(cfg.board.visualLockApproved, true);
	assert.equal(cfg.board.cleanRunStreakTarget, 10);
});
