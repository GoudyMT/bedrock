// Hub judgment guard (NG #126): go or ask on a paid run, a ruling or an outbound act.
// The tool and hook are not on this commit: each test asserts they exist first, so a missing file fails on an assertion.
import { test } from './harness.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import kitTemp from '../project/.claude/kit-temp.cjs';

kitTemp.sessionRoot();
const TOOL = path.resolve('user/kit-tools/judgment-guard.mjs');
const HOOK = path.resolve('user/kit-hooks/judgment-guard.cjs');
const LATCH = 'hub-judgment-rollback.json';
const LEDGER = 'kit-recall-quota.json';
const DIR_LINK = process.platform === 'win32' ? 'junction' : 'dir';
const AGENT_KEYS = ['CLAUDECODE', 'CLAUDE_CODE_SESSION_ID', 'AI_AGENT', 'ANTIGRAVITY_CONVERSATION_ID', 'GROK_SESSION_ID', 'CI', 'GITHUB_ACTIONS'];
const cleanEnv = () => Object.fromEntries(Object.entries(process.env).filter(([k]) => !AGENT_KEYS.includes(k)));

const load = async (...names) => {
	assert.equal(fs.existsSync(TOOL), true, 'user/kit-tools/judgment-guard.mjs is missing');
	const mod = await import(pathToFileURL(TOOL).href);
	for (const n of names) assert.ok(mod[n] !== undefined, `judgment-guard.mjs exports ${n}`);
	return mod;
};
const sha = (t) => crypto.createHash('sha256').update(t).digest('hex');
const temp = (p) => fs.realpathSync.native(kitTemp.makeTemp(p));
const repo = () => {
	const root = temp('judge-');
	const r = spawnSync('git', ['init', '-q', '-b', 'main', root], { encoding: 'utf8' });
	assert.equal(r.status, 0, r.stderr);
	return root;
};
const linkAt = (file) => fs.symlinkSync(temp('judge-target-'), file, DIR_LINK);

// Facts with every counter quiet: each case below changes one of them.
const QUIET = { target: 'recall', headSha: 'h1', surfaceHash: 's1', quotaActionPct: 0, quotaStepPct: 0, callsStep: 0, activeStepMin: 0, runs: [], flips: { previous: [], current: [], medianAtFloor: true }, fixrounds: [], ambiguous: false, paid: true };
const prior = (n, over = {}) => Array.from({ length: n }, (_, i) => ({ headSha: 'h1', surfaceHash: 's1', failureClass: 'recall', step: `step-${i}`, ...over }));
const CAP_OK = { ok: true, acked: true, code: null };

// why: catches a spend or churn trip with the wrong threshold, or one that fires on quiet facts
test('judgment guard trips on each threshold and stays quiet just below it', async () => {
	const { tripsFor } = await load('tripsFor');
	const trips = (over) => tripsFor({ ...QUIET, ...over });
	assert.deepEqual(trips({}), [], 'quiet facts');
	for (const [key, at, below, id] of [['quotaActionPct', 2, 1.9, 'QUOTA_ACTION'], ['quotaStepPct', 8, 7.9, 'QUOTA_STEP'], ['callsStep', 1000, 999, 'CALLS_STEP'], ['activeStepMin', 180, 179, 'STEP_TIME']]) {
		assert.ok(trips({ [key]: at }).includes(id), `${id} at ${at}`);
		assert.ok(!trips({ [key]: below }).includes(id), `${id} below ${at}`);
	}
	const flips = (previous, current, medianAtFloor = true) => trips({ flips: { previous, current, medianAtFloor } }).includes('FLIP_CHURN');
	assert.equal(flips(['a', 'b'], ['b', 'c']), true, 'Jaccard 0.33');
	assert.equal(flips(['a', 'b', 'c'], ['b', 'c', 'd', 'e']), false, 'Jaccard 0.4');
	assert.equal(flips([], []), false, 'empty sets');
	assert.equal(flips(['a'], ['b'], false), false, 'medians under the floor are a real regression');
	assert.ok(trips({ fixrounds: [{ failingId: 't-a' }, { failingId: 't-a' }] }).includes('SAME_FAILURE_FIXROUND'));
	assert.ok(!trips({ fixrounds: [{ failingId: 't-a' }, { failingId: 't-b' }] }).includes('SAME_FAILURE_FIXROUND'));
	assert.ok(trips({ ambiguous: true }).includes('AMBIGUOUS'));
	assert.ok(trips({ surfaceHash: null }).includes('SURFACE_UNKNOWN'), 'a paid run with no surface hash');
});

// why: catches a retry counter that a renamed step resets, or that matches a missing hash
test('judgment guard counts retries by head, surface and target, never by step name', async () => {
	const { tripsFor, loopKey } = await load('tripsFor', 'loopKey');
	const at = { headSha: 'h1', surfaceHash: 's1', target: 'recall' };
	assert.equal(loopKey({ ...at, step: 'one' }), loopKey({ ...at, step: 'two' }), 'the step is a label');
	for (const change of [{ headSha: 'h2' }, { surfaceHash: 's2' }, { target: 'behave' }]) assert.notEqual(loopKey({ ...at, ...change }), loopKey(at), JSON.stringify(change));
	assert.equal(loopKey({ ...at, surfaceHash: null }), null);
	assert.equal(loopKey({ ...at, headSha: '' }), null);
	const retry = (runs, over = {}) => tripsFor({ ...QUIET, runs, ...over }).includes('RETRY_LOOP');
	assert.equal(retry(prior(2)), true, 'the third run');
	assert.equal(retry(prior(1)), false, 'the second run');
	assert.equal(retry(prior(2, { surfaceHash: 's2' })), false, 'another surface');
	assert.equal(retry(prior(2, { surfaceHash: null }), { surfaceHash: null }), false, 'a missing hash never matches');
});

// why: catches a caller talking the price of a gate down under the table
test('judgment guard prices a gate at the higher of the table and the caller', async () => {
	const { GATE_COST, priceOf } = await load('GATE_COST', 'priceOf');
	const [target, row] = Object.entries(GATE_COST)[0] ?? [];
	assert.ok(target && row.hi > 0, 'GATE_COST holds a target with a positive hi');
	assert.deepEqual(priceOf({ target, planned: row.hi - 1 }), { price: row.hi, code: 'COST_OVERRIDE_REJECTED' });
	assert.deepEqual(priceOf({ target, planned: row.hi + 5 }), { price: row.hi + 5, code: null });
	assert.deepEqual(priceOf({ target }), { price: row.hi, code: null });
});

// why: guards rule:outward-acts (NG #126: a ruling or outbound act never passes on a drifted or unacked intent)
test('judgment guard fails closed on premium, ruling and outbound acts and leaves cheap work alone', async () => {
	const { decide } = await load('decide');
	const act = (over) => decide({ kind: 'work', premium: false, trips: [], cap: CAP_OK, ...over });
	for (const gatedBy of [{ premium: true }, { kind: 'ruling' }, { kind: 'outbound' }]) {
		const what = JSON.stringify(gatedBy);
		const clean = act(gatedBy);
		assert.equal(clean.gated, true, what);
		assert.equal(clean.exitCode, 0, what);
		const drift = act({ ...gatedBy, cap: { ok: false, acked: false, code: 'INTENT_DRIFT' } });
		assert.deepEqual([drift.verdict, drift.exitCode, drift.card.options.length], ['ASK', 3, 2], what);
		const unacked = act({ ...gatedBy, cap: { ok: true, acked: false, code: null } });
		assert.deepEqual([unacked.verdict, unacked.exitCode], ['HOLD', 2], what);
	}
	const cheap = act({ cap: { ok: false, acked: false, code: 'INTENT_DRIFT' } });
	assert.deepEqual([cheap.gated, cheap.verdict, cheap.exitCode], [false, 'AUTO', 0]);
	const tripped = act({ premium: true, trips: ['QUOTA_ACTION'] });
	assert.deepEqual([tripped.verdict, tripped.exitCode], ['ASK', 3], 'a trip asks');
});

// why: catches an irreversible, slow, dear, bar-changing or outward act taken without the guard
test('judgment guard ask matrix sends only small reversible work straight through', async () => {
	const { askMatrix } = await load('askMatrix');
	const small = { reversible: true, underNoticePct: true, minutes: 30, barChange: false, outward: false };
	assert.equal(askMatrix(small), 'AUTO');
	for (const over of [{ reversible: false }, { underNoticePct: false }, { minutes: 31 }, { barChange: true }, { outward: true }]) {
		assert.equal(askMatrix({ ...small, ...over }), 'GUARD', JSON.stringify(over));
	}
});

// why: guards rule:test-integrity (NG #126: no ask card ever offers to lower, waive, skip or mark a gate)
test('judgment guard refuses an ask card that offers to lower a bar', async () => {
	const { validateAskCard, buildAskCard } = await load('validateAskCard', 'buildAskCard');
	const card = (label) => ({ question: 'Recall missed. What next?', options: [{ id: 'stop', label: 'Stop and report' }, { id: 'b', label }] });
	assert.equal(validateAskCard(card('Run once more at the same bar')).ok, true);
	for (const label of ['Set floor to 13', 'Lower the threshold to 80%', 'Waive the gate', 'Skip the gate this time', 'Mark it passed', 'Accept the miss for now']) {
		assert.equal(validateAskCard(card(label)).ok, false, label);
	}
	const built = buildAskCard({ target: 'recall', trips: ['QUOTA_STEP'], price: 100 });
	assert.equal(validateAskCard(built).ok, true, JSON.stringify(built));
});

// why: guards rule:outward-acts (NG #126: only the owner at a terminal pins the intent capsule)
test('judgment guard pins the intent capsule for the owner alone and catches drift and size', async () => {
	const { pinCapsule, readIntent } = await load('pinCapsule', 'readIntent');
	const file = path.join(temp('judge-intent-'), 'OWNER-INTENT.md');
	const body = 'goal: ship the guard\nstop: ask before spend\n';
	fs.writeFileSync(file, body);
	assert.equal(pinCapsule({ file, env: {}, isTTY: false }).ok, false, 'no terminal');
	for (const key of AGENT_KEYS) assert.equal(pinCapsule({ file, env: { [key]: '1' }, isTTY: true }).ok, false, key);
	assert.equal(fs.readFileSync(file, 'utf8'), body, 'a refused pin writes nothing');
	assert.match(readIntent({ file }).code, /^INTENT_/, 'unpinned');
	assert.equal(pinCapsule({ file, env: {}, isTTY: true }).ok, true, 'the owner at a terminal');
	const pinned = fs.readFileSync(file, 'utf8');
	assert.equal(/^pin: ?([0-9a-f]{64})$/m.exec(pinned)?.[1], sha(pinned.replace(/^pin:.*\n/m, '')), 'pin is the hash of the capsule minus its pin line');
	assert.equal(readIntent({ file }).ok, true);
	for (const [what, text] of [['drift', `${pinned}more: added later\n`], ['non-ASCII', `goal: ${String.fromCharCode(233)}\n`], ['over 1536 bytes', `goal: ${'x'.repeat(1600)}\n`]]) {
		fs.writeFileSync(file, text);
		const got = readIntent({ file });
		assert.equal(got.ok, false, what);
		assert.match(got.code, /^INTENT_/, what);
	}
	assert.equal(pinCapsule({ file, env: {}, isTTY: true }).ok, false, 'an oversize capsule is never pinned');
});

// why: guards rule:security-standards (NG #126: a linked or folder latch or ledger is a fault, not an absence)
test('judgment guard faults on a linked or folder latch and quota ledger', async () => {
	const { readHubLatch, readQuotaLedger } = await load('readHubLatch', 'readQuotaLedger');
	assert.equal(readHubLatch({ commonDir: temp('judge-c-') }).mode, 'enforce', 'absent latch');
	assert.equal(readQuotaLedger({ commonDir: temp('judge-c-') }).ok, true, 'absent ledger');
	for (const [name, read] of [[LATCH, readHubLatch], [LEDGER, readQuotaLedger]]) {
		for (const [what, plant] of [['folder', (f) => fs.mkdirSync(f)], ['link', linkAt]]) {
			const commonDir = temp('judge-c-');
			plant(path.join(commonDir, name));
			const got = read({ commonDir });
			assert.deepEqual([got.exitCode, got.hookFault], [2, true], `${name} ${what}`);
		}
	}
	for (const [what, text, mode, hookFault] of [['tripped', '{"tripped":true}', 'advisory', false], ['bad json', '{x', 'hold', true], ['non-boolean', '{"tripped":1}', 'hold', true], ['over 4 KB', `{"tripped":false,"n":"${'x'.repeat(5000)}"}`, 'hold', true]]) {
		const commonDir = temp('judge-c-');
		fs.writeFileSync(path.join(commonDir, LATCH), text);
		const got = readHubLatch({ commonDir });
		assert.deepEqual([got.mode, Boolean(got.hookFault)], [mode, hookFault], what);
	}
});

// why: catches a CLI whose exit code does not match its verdict, or a cheap run blocked by a broken latch
test('judgment guard CLI exits 3 to ask, 2 to hold and 0 for cheap work', async () => {
	await load();
	const root = repo();
	const intent = path.join(root, 'no-such-intent.md');
	const cli = (...extra) => spawnSync(process.execPath, [TOOL, '--target', 'recall', '--step', 'one', '--planned', '1', '--surface', 's1', '--head', 'h1', '--intent', intent, '--json', ...extra], { cwd: root, encoding: 'utf8', env: cleanEnv(), timeout: 60000 });
	const ask = cli('--kind', 'outbound');
	assert.equal(ask.status, 3, `${ask.stdout}${ask.stderr}`);
	assert.equal(JSON.parse(ask.stdout).verdict, 'ASK');
	fs.mkdirSync(path.join(root, '.git', LATCH));
	const hold = cli('--kind', 'outbound');
	assert.equal(hold.status, 2, `${hold.stdout}${hold.stderr}`);
	assert.equal(JSON.parse(hold.stdout).hookFault, true);
	const cheap = cli();
	assert.equal(cheap.status, 0, `${cheap.stdout}${cheap.stderr}`);
});

// why: catches a hook that lets a paid child run past a broken latch, or blocks an ordinary command
test('judgment guard hook stops a paid child run on a broken latch and leaves ls alone', () => {
	assert.equal(fs.existsSync(HOOK), true, 'user/kit-hooks/judgment-guard.cjs is missing');
	const root = repo();
	fs.mkdirSync(path.join(root, '.git', LATCH));
	const hook = (command) => spawnSync(process.execPath, [HOOK], { cwd: root, encoding: 'utf8', env: cleanEnv(), timeout: 30000, input: JSON.stringify({ hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command }, cwd: root, session_id: 'judge-1' }) });
	const denied = (r) => r.status === 2 || /"(permissionDecision|decision)"\s*:\s*"(deny|ask|block)"/.test(r.stdout);
	const paid = hook('claude -p "grade it" --model opus');
	assert.equal(denied(paid), true, `status ${paid.status}: ${paid.stdout}${paid.stderr}`);
	const cheap = hook('ls');
	assert.equal(cheap.status, 0, cheap.stderr);
	assert.equal(denied(cheap), false, cheap.stdout);
});

// why: catches the rerun limit missing from the file the loop reads
test('project bounds.json caps gate reruns at 2', () => {
	const bounds = JSON.parse(fs.readFileSync(path.resolve('project/.claude/bounds.json'), 'utf8'));
	assert.equal(bounds.limits.gateRerun, 2);
});

// why: guards rule:security-standards (linked .git/commonDir bypass, AGY null-input deny, and codex/line-continuation PAID)
test('U2 R1: judgment guard rejects linked .git/commonDir, emits AGY deny on bad JSON, and catches codex flags and line continuations', async () => {
	const { findRepo, readHubLatch } = await load('findRepo', 'readHubLatch');
	const targetDir = temp('judge-link-target-');
	fs.writeFileSync(path.join(targetDir, LATCH), '{"tripped":true}');
	const linkedCommon = path.join(temp('judge-link-parent-'), 'common');
	fs.symlinkSync(targetDir, linkedCommon, process.platform === 'win32' ? 'junction' : 'dir');
	const latch = readHubLatch({ commonDir: linkedCommon });
	assert.deepEqual([latch.mode, latch.exitCode, latch.hookFault], ['hold', 2, true], 'linked commonDir must fault');
	const linkedRepo = temp('judge-linked-repo-');
	fs.symlinkSync(targetDir, path.join(linkedRepo, '.git'), process.platform === 'win32' ? 'junction' : 'dir');
	assert.throws(() => findRepo(linkedRepo), /symlink/i, 'linked .git must throw');
	const bad = spawnSync(process.execPath, [HOOK], { cwd: linkedRepo, encoding: 'utf8', env: cleanEnv(), timeout: 15000, input: '{bad-json' });
	const badOut = JSON.parse(bad.stdout);
	assert.equal(badOut.decision, 'deny', 'null input must emit top-level AGY decision:deny');
	assert.equal(badOut.hookSpecificOutput?.permissionDecision, 'deny', 'null input must also emit Claude deny');
	const root = repo();
	fs.mkdirSync(path.join(root, '.git', LATCH));
	const run = (command) => spawnSync(process.execPath, [HOOK], {
		cwd: root,
		encoding: 'utf8',
		env: cleanEnv(),
		timeout: 15000,
		input: JSON.stringify({ hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command }, cwd: root }),
	});
	for (const cmd of ['codex -m o3 exec "grade it"', 'claude \\\n -p "grade it"']) {
		assert.match(run(cmd).stdout, /"permissionDecision"\s*:\s*"deny"/, `PAID must catch ${JSON.stringify(cmd)}`);
	}
});
