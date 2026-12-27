// Hub judgment guard (NG #126): go or ask on a paid run, a ruling or an outbound act.
// The tool and hook are not on this commit: each test asserts they exist first, so a missing file fails on an assertion.
import { test } from './harness.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { createRequire } from 'node:module';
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
	const key = crypto.randomBytes(32);
	fs.writeFileSync(file, body);
	assert.equal(pinCapsule({ file, env: {}, isTTY: false, key }).ok, false, 'no terminal');
	for (const k of AGENT_KEYS) assert.equal(pinCapsule({ file, env: { [k]: '1' }, isTTY: true, key }).ok, false, k);
	assert.equal(fs.readFileSync(file, 'utf8'), body, 'a refused pin writes nothing');
	assert.match(readIntent({ file, key }).code, /^INTENT_/, 'unpinned');
	assert.equal(pinCapsule({ file, env: {}, isTTY: true, key }).ok, true, 'the owner at a terminal');
	const pinned = fs.readFileSync(file, 'utf8');
	// S1 C1: the pin is the keyed HMAC of the capsule minus its pin line, never a bare hash anyone can compute.
	const mac = crypto.createHmac('sha256', key).update(`owner-intent-pin\0${pinned.replace(/^pin:.*\n/m, '')}`, 'utf8').digest('hex');
	assert.equal(/^pin: ?([0-9a-f]{64})$/m.exec(pinned)?.[1], mac, 'pin is the HMAC of the capsule minus its pin line');
	assert.equal(readIntent({ file, key }).ok, true);
	for (const [what, text] of [['drift', `${pinned}more: added later\n`], ['non-ASCII', `goal: ${String.fromCharCode(233)}\n`], ['over 1536 bytes', `goal: ${'x'.repeat(1600)}\n`]]) {
		fs.writeFileSync(file, text);
		const got = readIntent({ file, key });
		assert.equal(got.ok, false, what);
		assert.match(got.code, /^INTENT_/, what);
	}
	assert.equal(pinCapsule({ file, env: {}, isTTY: true, key }).ok, false, 'an oversize capsule is never pinned');
});

// why: guards rule:security-standards (S1 C1: an agent that edits the capsule and writes its sha256 as the pin forged the
// owner's intent)
test('S1 C1 judgment guard refuses a sha256 or wrong-key pin and finds the pin key in the project record', async () => {
	const { readIntent, pinCapsule, readPinKey } = await load('readIntent', 'pinCapsule', 'readPinKey');
	const dir = temp('judge-forge-');
	const file = path.join(dir, 'OWNER-INTENT.md');
	const body = 'goal: run the gate once\n';
	const key = crypto.randomBytes(32);
	fs.writeFileSync(file, `${body}pin: ${sha(body)}\n`);
	assert.deepEqual([readIntent({ file, key }).ok, readIntent({ file, key }).code], [false, 'INTENT_DRIFT'], 'a sha256 pin is forged');
	assert.equal(pinCapsule({ file, env: {}, isTTY: true, key: crypto.randomBytes(32) }).ok, true);
	assert.equal(readIntent({ file, key }).ok, false, 'a pin under another key');
	const home = temp('judge-home-');
	const env = { KIT_CLAUDE_HOME: home };
	assert.equal(readPinKey({ dir, env }), null, 'no key yet');
	assert.equal(readIntent({ file, env }).code, 'INTENT_KEY_MISSING', 'no key never verifies');
	assert.equal(pinCapsule({ file, env, isTTY: true }).ok, true, 'the owner pin makes the key');
	const made = readPinKey({ dir, env });
	assert.equal(made && made.length, 32, 'a 32-byte key in the record');
	assert.equal(readIntent({ file, env }).ok, true, 'the record key verifies the owner pin');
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

// why: guards rule:loop-driver - catches the rerun limit missing from the file the loop reads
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

// why: catches a day cap, a failed head or a repeated fix round that the guard never sees because it read the wrong shape
test('S1 H1 judgment guard trips on the day cap, a failed head and a repeated fixRound from the shared ledgers', async () => {
	const { tripsFor, readQuotaLedger, readFixRounds, daySpendOf, DAY_CAP } = await load('tripsFor', 'readQuotaLedger', 'readFixRounds', 'daySpendOf', 'DAY_CAP');
	const trips = (over) => tripsFor({ ...QUIET, ...over });
	assert.ok(trips({ daySpend: DAY_CAP, planned: 1 }).includes('DAY_CAP'), 'over the cap');
	assert.ok(!trips({ daySpend: DAY_CAP - 1, planned: 1 }).includes('DAY_CAP'), 'at the cap');
	assert.ok(trips({ failedHeads: ['h1'] }).includes('FAILED_HEAD'), 'a failed head');
	assert.ok(!trips({ failedHeads: ['h2'] }).includes('FAILED_HEAD'), 'another head');
	const now = Date.now();
	const commonDir = temp('judge-q-');
	fs.writeFileSync(path.join(commonDir, LEDGER), JSON.stringify({ calls: [{ at: now - 1000, n: 700 }, { at: now - 2000, n: 600 }, { at: now - 2 * 86400000, n: 999 }], failedHeads: ['h1'] }));
	const ledger = readQuotaLedger({ commonDir });
	assert.deepEqual([ledger.ok, ledger.failedHeads, daySpendOf(ledger.calls, now)], [true, ['h1'], 1300], 'the { calls, failedHeads } shape');
	fs.writeFileSync(path.join(commonDir, LEDGER), JSON.stringify({ calls: [{ at: 'soon', n: 1 }], failedHeads: [] }));
	assert.equal(readQuotaLedger({ commonDir }).hookFault, true, 'a calls list in another shape is a fault');
	const row = (kind, logicalId, at = new Date(now).toISOString()) => JSON.stringify({ at, runId: 'r', logicalId, kind, attempt: 1, limit: 2, source: 'loop' });
	fs.writeFileSync(path.join(commonDir, 'kit-fix-rounds.jsonl'), `${[row('fixRound', 'item-a'), row('fixRound', 'item-a'), row('fixround', 'item-b'), row('fixround', 'item-b'), row('ciFix', 'item-c'), row('ciFix', 'item-c')].join('\n')}\n`);
	const rounds = readFixRounds({ commonDir, nowMs: now });
	assert.deepEqual(rounds.fixrounds, [{ failingId: 'item-a' }, { failingId: 'item-a' }], 'only kind fixRound rows, by logicalId');
	assert.ok(trips({ fixrounds: rounds.fixrounds }).includes('SAME_FAILURE_FIXROUND'));
	fs.writeFileSync(path.join(commonDir, 'kit-fix-rounds.jsonl'), '{not json\n');
	assert.equal(readFixRounds({ commonDir }).hookFault, true, 'a bad fix-round row is a fault');
});

// A repo with one commit, a pinned capsule under its own key, and an optional shared ledger, for the hook to judge.
const pinnedRepo = async ({ ledger, rounds } = {}) => {
	const { pinCapsule } = await load('pinCapsule');
	const root = repo();
	const g = spawnSync('git', ['-C', root, '-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'commit.gpgsign=false', 'commit', '-q', '--allow-empty', '-m', 'test: fixture'], { encoding: 'utf8' });
	assert.equal(g.status, 0, g.stderr);
	const head = spawnSync('git', ['-C', root, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).stdout.trim();
	const home = temp('judge-hook-home-');
	fs.writeFileSync(path.join(root, 'OWNER-INTENT.md'), 'goal: grade once\n');
	assert.equal(pinCapsule({ file: path.join(root, 'OWNER-INTENT.md'), env: { KIT_CLAUDE_HOME: home }, isTTY: true }).ok, true);
	if (ledger) fs.writeFileSync(path.join(root, '.git', LEDGER), JSON.stringify(ledger(head)));
	if (rounds) fs.writeFileSync(path.join(root, '.git', 'kit-fix-rounds.jsonl'), rounds);
	return { root, head, env: { ...cleanEnv(), KIT_CLAUDE_HOME: home } };
};

// why: catches a shell-started paid run judged without the ledger facts, so a spent day or a failed head goes unasked
test('S1 H1 judgment guard hook names the day cap, failed head and repeated fix round on a paid shell run', async () => {
	const { DAY_CAP } = await load('DAY_CAP');
	const at = new Date().toISOString();
	const fix = (id) => JSON.stringify({ at, runId: 'r', logicalId: id, kind: 'fixRound', attempt: 1, limit: 2, source: 'loop' });
	const { root, env } = await pinnedRepo({ ledger: (head) => ({ calls: [{ at: Date.now() - 1000, n: DAY_CAP + 1 }], failedHeads: [head] }), rounds: `${fix('item-a')}\n${fix('item-a')}\n` });
	const r = spawnSync(process.execPath, [HOOK], { cwd: root, encoding: 'utf8', env, input: JSON.stringify({ hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command: 'claude -p "grade it"' }, cwd: root }) });
	const out = JSON.parse(r.stdout).hookSpecificOutput;
	assert.equal(out.permissionDecision, 'ask', r.stdout);
	for (const [id, want] of [['DAY_CAP', true], ['FAILED_HEAD', true], ['SAME_FAILURE_FIXROUND', true], ['SURFACE_UNKNOWN', false]]) {
		if (want) assert.match(out.permissionDecisionReason, new RegExp(id), id);
		else assert.doesNotMatch(out.permissionDecisionReason, new RegExp(id), `B5: ${id} does not trip when surfaceHash is computed`);
	}
});

// why: catches a paid run the hook never reads: from Monitor or the terminal tool, spelled with quotes or escapes, or
// started as gemini, claude-code or the cloud worker
test('S1 C2 judgment guard hook reads every shell tool and spelling of a paid run', () => {
	const root = repo();
	fs.mkdirSync(path.join(root, '.git', LATCH));
	const hook = (tool_name, command) => spawnSync(process.execPath, [HOOK], { cwd: root, encoding: 'utf8', env: cleanEnv(), timeout: 30000, input: JSON.stringify({ hook_event_name: 'PreToolUse', tool_name, tool_input: { command }, cwd: root }) });
	const denied = (r) => /"permissionDecision"\s*:\s*"deny"/.test(r.stdout);
	const faults = [];
	for (const [tool, command] of [
		['Monitor', 'claude -p "grade it"'],
		['mcp__terminal__run_in_terminal', 'claude -p "grade it"'],
		['Bash', 'c"laude" -p "grade it"'],
		['Bash', "cl'au'de --print x"],
		['Bash', 'cl\\aude -p x'],
		['PowerShell', 'cl`aude -p x'],
		['Bash', 'gemini -p "grade it"'],
		['Bash', 'claude-code -p "grade it"'],
		['Bash', 'node user/kit-tools/worker.mjs run --job j1'],
	]) if (!denied(hook(tool, command))) faults.push(`${tool}: ${command}`);
	for (const command of ['ls', 'echo gemini', 'node user/kit-tools/worker.mjs status']) if (denied(hook('Bash', command))) faults.push(`control held: ${command}`);
	assert.deepEqual(faults, []);
});

// why: guard proof: judgment guard hook routes paid shell runs and honors its hold mode with installed kit-tools
test('S1 C2 guard.cjs runs the judgment guard hook on a paid shell run and honors its hold mode', () => {
	const { routes } = createRequire(import.meta.url)(path.resolve('project/.claude/guard.cjs'));
	assert.ok(routes('Bash', { tool_input: { command: 'c"laude" -p x' } }).includes('judgment-guard.cjs'), 'a paid Bash run routes to the hook');
	assert.ok(routes('Monitor', { tool_input: { command: 'codex exec x' } }).includes('judgment-guard.cjs'), 'a paid Monitor run routes to the hook');
	assert.ok(!routes('Bash', { tool_input: { command: 'ls' } }).includes('judgment-guard.cjs'), 'ls does not start the hook');
	const verdict = (mode) => {
		const home = temp('judge-guard-home-');
		fs.mkdirSync(path.join(home, 'kit-hooks'));
		fs.mkdirSync(path.join(home, 'kit-tools'));
		fs.copyFileSync(HOOK, path.join(home, 'kit-hooks', 'judgment-guard.cjs'));
		fs.copyFileSync(path.resolve('user/kit-hooks/hold-mode.cjs'), path.join(home, 'kit-hooks', 'hold-mode.cjs'));
		fs.writeFileSync(path.join(home, 'kit-hooks', 'holds.json'), JSON.stringify({ holds: [{ id: 'judgment-guard', hook: 'judgment-guard.cjs', mode, tier: 'high' }] }));
		fs.copyFileSync(TOOL, path.join(home, 'kit-tools', 'judgment-guard.mjs'));
		assert.equal(fs.existsSync(path.resolve('user/kit-tools/tool-helpers.cjs')), true, 'missing tool-helpers.cjs');
		fs.copyFileSync(path.resolve('user/kit-tools/tool-helpers.cjs'), path.join(home, 'kit-tools', 'tool-helpers.cjs'));
		const files = Object.fromEntries(['judgment-guard.cjs', 'hold-mode.cjs', 'holds.json'].map((f) => [`kit-hooks/${f}`, sha(fs.readFileSync(path.join(home, 'kit-hooks', f)))]));
		fs.writeFileSync(path.join(home, 'kit-install.json'), JSON.stringify({ files }));
		const root = repo();
		fs.mkdirSync(path.join(root, '.git', LATCH));
		const r = spawnSync(process.execPath, [path.resolve('project/.claude/guard.cjs')], { cwd: root, encoding: 'utf8', env: { ...cleanEnv(), KIT_CLAUDE_HOME: home }, timeout: 30000, input: JSON.stringify({ hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command: 'claude -p "grade it"' }, cwd: root, session_id: 'judge-s1' }) });
		return (r.stdout ? JSON.parse(r.stdout) : {}).hookSpecificOutput || {};
	};
	const enforce = verdict('enforce');
	assert.match(String(enforce.permissionDecisionReason), /judgment guard latch/, JSON.stringify(enforce));
	const log = verdict('log');
	assert.doesNotMatch(String(log.permissionDecisionReason), /judgment guard latch/, JSON.stringify(log));
	assert.match(String(log.additionalContext), /judgment-guard is in log mode/, JSON.stringify(log));
});

// why: guards rule:instruments-and-evals - EVT-0418 M7: B5 surfaceHash prevents false SURFACE_UNKNOWN on clean pinned paid shell runs, and T1 GUARD_PATHS / T2 HAND_BACK / T3 licensed non-Claude step-up work fail-closed
test('U4 EVT-0418 M7: B5 surfaceHash stops false SURFACE_UNKNOWN and T1/T2/T3 enforces GUARD_PATHS, HAND_BACK, and licensed non-Claude step-up', async () => {
	const { computeSurfaceHash, evaluateSeatTier, GUARD_PATHS } = await load('computeSurfaceHash', 'evaluateSeatTier', 'GUARD_PATHS');
	assert.ok(Array.isArray(GUARD_PATHS) && GUARD_PATHS.includes('kit-hooks/'), 'GUARD_PATHS exported');
	const h = computeSurfaceHash({ command: 'claude -p "grade"', headSha: 'a'.repeat(40), root: '/repo' });
	assert.match(String(h), /^[0-9a-f]{64}$/, 'computeSurfaceHash returns 64-hex hash');
	assert.equal(computeSurfaceHash({ command: '', headSha: 'a'.repeat(40), root: '/repo' }), null, 'empty command still yields null so SURFACE_UNKNOWN fails closed');

	// B5 end-to-end: clean pinned repo with NO ledger trips passes AUTO/allow (no spurious SURFACE_UNKNOWN ask!).
	const { root, env } = await pinnedRepo();
	const cleanRun = spawnSync(process.execPath, [HOOK], {
		cwd: root,
		encoding: 'utf8',
		env,
		input: JSON.stringify({ hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command: 'claude -p "grade it"' }, cwd: root }),
	});
	assert.equal(cleanRun.status, 0, cleanRun.stderr);
	assert.equal(cleanRun.stdout.trim(), '', `B5: clean pinned paid run must allow without SURFACE_UNKNOWN, got: ${cleanRun.stdout}`);

	// T1/T2/T3 seat tier policy using committed seatLicences[].
	const anchors = JSON.parse(fs.readFileSync(path.resolve('docs/evals/gate-anchors.json'), 'utf8'));
	const licences = anchors.seatLicences || [];
	// T1 (RB5): GUARD_PATHS on Rank-1 seat -> deny with step-up target.
	const t1 = evaluateSeatTier({ role: 'tester', model: 'gemini-3.8-flash', files: ['user/kit-hooks/agent-model.cjs'], seatLicences: licences });
	assert.equal(t1.ok, false, 'RB5: T1 denies Rank-1 seat on GUARD_PATHS');
	assert.equal(t1.code, 'T1_GUARD_PATH_STEP_UP');
	assert.equal(t1.stepUpTo, 'gemini-4-hydrogen');
	// T2: HAND_BACK structured escalation.
	const t2 = evaluateSeatTier({ role: 'builder', model: 'gemini-3.8-flash', handBack: true, seatLicences: licences });
	assert.equal(t2.ok, true);
	assert.equal(t2.tier, 'T2');
	assert.equal(t2.action, 'HAND_BACK');
	// T3: live red-rerun step-up extended to licensed non-Claude seats; unlicensed seat denied (RB3).
	const t3 = evaluateSeatTier({ role: 'builder', model: 'codex-mini', retries: 1, seatLicences: licences });
	assert.equal(t3.ok, true);
	assert.equal(t3.tier, 'T3');
	assert.equal(t3.stepUpTo, 'gpt-5.4-mini');
	const rb3 = evaluateSeatTier({ role: 'builder', model: 'codex-mini', retries: 1, seatLicences: [] });
	assert.equal(rb3.ok, false, 'RB3: unlicensed step-up target is denied fail-closed');
});

// why: guards rule:instruments-and-evals - Sweep Lane A R2-F5: a licence whose hash is not its own seat, a role it does
// not name, an unlicensed non-Claude seat, or a head with a live failed run or over its burn cap never passes quietly
test('R2-F5 judgment guard binds licences to their seat and role and trips on failed runs and the head burn cap', async () => {
	const { evaluateSeatTier, tripsFor, readQuotaLedger, HEAD_BURN_CAP } = await load('evaluateSeatTier', 'tripsFor', 'readQuotaLedger', 'HEAD_BURN_CAP');
	const seatHash = (p, m, e) => crypto.createHash('sha256').update(JSON.stringify([p, p, m, e])).digest('hex');
	const lic = (model, provider, roles) => ({ model, provider, reasoningOption: 'medium', k: 3, parityWording: 0.995, parityBehave: 0.99, lowerTwiceCount: 0, controlRate: 0.1, plantedCatch: 1, seatHash: seatHash(provider, model, 'medium'), ...(roles ? { roles } : {}) });
	const good = [lic('codex-mini', 'openai'), lic('gpt-5.4-mini', 'openai', ['builder'])];
	const step = (licences, role = 'builder') => evaluateSeatTier({ role, model: 'codex-mini', retries: 1, seatLicences: licences });
	assert.equal(step(good).code, 'T3_LICENSED_STEP_UP');
	const forged = [good[0], { ...good[1], seatHash: seatHash('openai', 'gpt-5.4', 'medium') }];
	assert.equal(step(forged).code, 'T3_UNLICENSED_STEP_UP', 'a 64-hex hash of another seat is no licence');
	assert.equal(step(good, 'reviewer').code, 'T3_UNLICENSED_STEP_UP', 'a licence covers only the roles it names');
	const plain = (licences, model = 'codex-mini') => evaluateSeatTier({ role: 'builder', model, seatLicences: licences });
	assert.deepEqual([plain([]).ok, plain([]).code], [false, 'T3_UNLICENSED_SEAT'], 'an unlicensed rank-1 non-Claude seat is refused');
	assert.equal(plain([], 'some-new-model').code, 'T3_UNLICENSED_SEAT', 'an unknown non-Claude seat is refused');
	assert.equal(plain(good).ok, true, 'a licensed seat runs');
	assert.equal(plain([], 'claude-haiku-5-5').ok, true, 'a Claude seat needs no licence');

	const now = Date.now();
	const trips = (over) => tripsFor({ ...QUIET, nowMs: now, ...over });
	assert.ok(trips({ failedRuns: [{ headSha: 'h1', at: now - 1000 }] }).includes('FAILED_RUN'), 'a live failed run on this head');
	assert.ok(!trips({ failedRuns: [{ headSha: 'h1', at: now - 2 * 86400000 }, { headSha: 'h2', at: now - 1000 }] }).includes('FAILED_RUN'), 'stale or another head');
	assert.ok(trips({ calls: [{ headSha: 'h1', at: now - 1000, n: HEAD_BURN_CAP + 1 }] }).includes('HEAD_BURN_CAP'), 'over the head burn cap');
	assert.ok(!trips({ calls: [{ headSha: 'h1', at: now - 1000, n: HEAD_BURN_CAP }, { headSha: 'h2', at: now - 1000, n: 999 }] }).includes('HEAD_BURN_CAP'), 'at the cap, other head apart');

	const commonDir = temp('judge-lane-a-');
	fs.writeFileSync(path.join(commonDir, LEDGER), JSON.stringify({ calls: [], failedHeads: [], failedRuns: [{ headSha: 'h1', at: now - 1000 }] }));
	assert.deepEqual(readQuotaLedger({ commonDir }).failedRuns, [{ headSha: 'h1', at: now - 1000 }]);
	fs.writeFileSync(path.join(commonDir, LEDGER), JSON.stringify({ calls: [], failedHeads: [], failedRuns: 'h1' }));
	assert.equal(readQuotaLedger({ commonDir }).hookFault, true, 'failedRuns in another shape is a fault');

	const { root, env } = await pinnedRepo({ ledger: (h) => ({ calls: [{ at: Date.now() - 1000, n: HEAD_BURN_CAP + 1, headSha: h }], failedHeads: [], failedRuns: [{ headSha: h, runnerHash: '1'.repeat(64), at: Date.now() - 1000 }] }) });
	const r = spawnSync(process.execPath, [HOOK], { cwd: root, encoding: 'utf8', env, input: JSON.stringify({ hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command: 'claude -p "grade it"' }, cwd: root }) });
	const out = JSON.parse(r.stdout).hookSpecificOutput;
	assert.equal(out.permissionDecision, 'ask', r.stdout);
	assert.match(out.permissionDecisionReason, /FAILED_RUN/);
	assert.match(out.permissionDecisionReason, /HEAD_BURN_CAP/);
});

// why: guards rule:instruments-and-evals - Intake #156 Option B-Revised: judgment-guard.mjs and judgment-guard.cjs enforce DAY_CAP [400, 12000] (fail-closed 1200), persistent Trip-Latch parity, oversize/symlink exit 2 hookFault, and unified prices.cjs USD math
test('U10 Intake #156 judgment-guard DAY_CAP parity, Trip-Latch hook blocking, oversize/symlink fault, and prices.cjs math', async () => {
	const { DAY_CAP, LEGACY_DAY_CAP, DAY_CAP_MIN, DAY_CAP_MAX, TRIP_LATCH, resolveDayCap, readTripLatch, estimateRunUsd, tripsFor } = await load(
		'DAY_CAP', 'LEGACY_DAY_CAP', 'DAY_CAP_MIN', 'DAY_CAP_MAX', 'TRIP_LATCH', 'resolveDayCap', 'readTripLatch', 'estimateRunUsd', 'tripsFor',
	);
	assert.deepEqual([DAY_CAP, LEGACY_DAY_CAP, DAY_CAP_MIN, DAY_CAP_MAX], [10000, 1200, 400, 12000]);

	// Config bounds + fail-closed 1200
	const cfgRoot = temp('judge-cfg-');
	assert.equal(resolveDayCap({ repoRoot: cfgRoot }), 10000, 'missing kit.config.json defaults to 10000');
	fs.writeFileSync(path.join(cfgRoot, 'kit.config.json'), JSON.stringify({ recall: { dayCap: 5000 } }));
	assert.equal(resolveDayCap({ repoRoot: cfgRoot }), 5000);
	fs.writeFileSync(path.join(cfgRoot, 'kit.config.json'), JSON.stringify({ recall: { dayCap: 15000 } }));
	assert.equal(resolveDayCap({ repoRoot: cfgRoot }), 1200, 'out-of-range fails closed to 1200');
	fs.writeFileSync(path.join(cfgRoot, 'kit.config.json'), '{bad json');
	assert.equal(resolveDayCap({ repoRoot: cfgRoot }), 1200, 'corrupt config fails closed to 1200');

	// Unified prices.cjs USD estimate
	const est = estimateRunUsd({ calls: 535, model: 'claude-sonnet-5-5' });
	assert.equal(est.ok, true);
	assert.ok(est.usd > 0);

	// Trip-Latch read + oversize fault + unverified lift stays tripped
	const commonDir = temp('judge-trip-');
	assert.equal(readTripLatch({ commonDir }).tripped, false);
	fs.writeFileSync(path.join(commonDir, TRIP_LATCH), JSON.stringify({ tripped: true, code: 'HEAD_BURN_CAP', reason: 'over 400' }));
	assert.equal(readTripLatch({ commonDir }).tripped, true);
	assert.ok(tripsFor({ ...QUIET, tripLatchTripped: true }).includes('TRIP_LATCH'));

	// Lifted without fixed/planned stays tripped
	fs.writeFileSync(path.join(commonDir, TRIP_LATCH), JSON.stringify({ tripped: false, resolution: 'ignored', note: 'none', liftedAt: new Date().toISOString() }));
	assert.equal(readTripLatch({ commonDir }).tripped, true);

	// Lifted with valid 'planned' proof clears
	fs.writeFileSync(path.join(commonDir, TRIP_LATCH), JSON.stringify({ tripped: false, resolution: 'planned', note: 'planned multi-build release day', liftedAt: new Date().toISOString() }));
	assert.equal(readTripLatch({ commonDir }).tripped, false);

	// Oversize (> 4096 B) -> exitCode 2, hookFault: true
	const bigDir = temp('judge-trip-big-');
	fs.writeFileSync(path.join(bigDir, TRIP_LATCH), 'a'.repeat(5000));
	const bigRes = readTripLatch({ commonDir: bigDir });
	assert.deepEqual([bigRes.tripped, bigRes.exitCode, bigRes.hookFault], [true, 2, true]);

	// Symlink (when OS allows) -> exitCode 2, hookFault: true
	const symDir = temp('judge-trip-sym-');
	const realTarget = path.join(symDir, 'real.json');
	fs.writeFileSync(realTarget, JSON.stringify({ tripped: false, resolution: 'fixed', note: 'fixed bug', liftedAt: new Date().toISOString() }));
	let linked = false;
	try { fs.symlinkSync(realTarget, path.join(symDir, TRIP_LATCH)); linked = true; } catch { /* Windows non-admin symlink skip */ }
	if (linked) {
		const symRes = readTripLatch({ commonDir: symDir });
		assert.deepEqual([symRes.tripped, symRes.exitCode, symRes.hookFault], [true, 2, true]);
	}

	// .cjs PreToolUse hook denies paid shell run when Trip-Latch is active (cannot be tapped through), and denies on oversize fault
	const { root, env } = await pinnedRepo();
	fs.writeFileSync(path.join(root, '.git', TRIP_LATCH), JSON.stringify({ tripped: true, code: 'DAY_CAP', reason: 'exceeded dayCap' }));
	const rTrip = spawnSync(process.execPath, [HOOK], { cwd: root, encoding: 'utf8', env, input: JSON.stringify({ hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command: 'claude -p "grade it"' }, cwd: root }) });
	const outTrip = JSON.parse(rTrip.stdout).hookSpecificOutput;
	assert.equal(outTrip.permissionDecision, 'deny', rTrip.stdout);
	assert.match(outTrip.permissionDecisionReason, /TRIP_LATCH/);

	// R1 P1-1: in-tree kit.config.json cannot relocate or disarm the Trip-Latch
	fs.writeFileSync(path.join(root, 'kit.config.json'), JSON.stringify({ recall: { dayCap: 10000, tripLatchPath: 'nonexistent.json' } }));
	const rReloc = spawnSync(process.execPath, [HOOK], { cwd: root, encoding: 'utf8', env, input: JSON.stringify({ hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command: 'claude -p "grade it"' }, cwd: root }) });
	const outReloc = JSON.parse(rReloc.stdout).hookSpecificOutput;
	assert.equal(outReloc.permissionDecision, 'deny', 'in-tree tripLatchPath must not disarm Trip-Latch');

	fs.writeFileSync(path.join(root, '.git', TRIP_LATCH), 'z'.repeat(5000));
	const rFault = spawnSync(process.execPath, [HOOK], { cwd: root, encoding: 'utf8', env, input: JSON.stringify({ hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command: 'claude -p "grade it"' }, cwd: root }) });
	const outFault = JSON.parse(rFault.stdout).hookSpecificOutput;
	assert.equal(outFault.permissionDecision, 'deny', rFault.stdout);
});

// why: catches the owner's advisory rollback of the spend gates doubling as a way past a tripped recall Trip-Latch, in the tool or the hook
test('advisory hub rollback cannot bypass or downgrade a tripped Trip-Latch', async () => {
	const { TRIP_LATCH, tripsFor, decide, readHubLatch, readTripLatch } = await load('TRIP_LATCH', 'tripsFor', 'decide', 'readHubLatch', 'readTripLatch');

	// The two latches are read on their own: an advisory hub latch says nothing about the trip.
	const commonDir = temp('judge-advisory-');
	fs.writeFileSync(path.join(commonDir, LATCH), '{"tripped":true}');
	fs.writeFileSync(path.join(commonDir, TRIP_LATCH), JSON.stringify({ tripped: true, code: 'DAY_CAP', reason: 'exceeded dayCap' }));
	assert.equal(readHubLatch({ commonDir }).mode, 'advisory');
	assert.deepEqual([readTripLatch({ commonDir }).tripped, readTripLatch({ commonDir }).code], [true, 'DAY_CAP']);
	const trips = tripsFor({ ...QUIET, tripLatchTripped: true });
	assert.ok(trips.includes('TRIP_LATCH'));
	const held = decide({ kind: 'outbound', premium: true, trips, cap: CAP_OK, target: 'recall', price: 537 });
	assert.deepEqual([held.verdict, held.exitCode], ['HOLD', 2], 'a tripped latch holds even with an acked intent');

	// The CLI: advisory turns an ask into a notice, and only while the Trip-Latch is clear.
	const root = repo();
	const gitDir = path.join(root, '.git');
	const cli = (...extra) => {
		const r = spawnSync(process.execPath, [TOOL, '--target', 'recall', '--step', 'one', '--planned', '1', '--surface', 's1', '--head', 'h1', '--intent', path.join(root, 'no-such-intent.md'), '--json', ...extra], { cwd: root, encoding: 'utf8', env: cleanEnv(), timeout: 60000 });
		return { status: r.status, report: r.stdout.trim() ? JSON.parse(r.stdout) : null, raw: `${r.stdout}${r.stderr}` };
	};
	fs.writeFileSync(path.join(gitDir, LATCH), '{"tripped":true}');
	const notice = cli('--kind', 'outbound');
	assert.equal(notice.status, 0, notice.raw);
	assert.deepEqual([notice.report.verdict, notice.report.would, notice.report.mode], ['NOTICE', 'ASK', 'advisory'], 'advisory alone downgrades an ask');

	fs.writeFileSync(path.join(gitDir, TRIP_LATCH), JSON.stringify({ tripped: true, code: 'DAY_CAP', reason: 'exceeded dayCap' }));
	for (const args of [['--kind', 'outbound'], ['--kind', 'ruling'], ['--premium']]) {
		const r = cli(...args);
		assert.equal(r.status, 2, `${args.join(' ')}: ${r.raw}`);
		assert.equal(r.report.verdict, 'HOLD', args.join(' '));
		assert.ok(r.report.trips.includes('TRIP_LATCH'), args.join(' '));
		assert.equal(r.report.mode, 'advisory', 'the latch is read as advisory and still does not lift the hold');
		assert.equal('would' in r.report, false, 'a hold is never rewritten as a notice');
	}
	assert.equal(cli().status, 0, 'cheap work is never blocked by the trip');

	// A lift with no fixed or planned proof stays tripped; a proven lift hands the decision back to the advisory rollback.
	fs.writeFileSync(path.join(gitDir, TRIP_LATCH), JSON.stringify({ tripped: false, resolution: 'ignored', note: 'none', liftedAt: new Date().toISOString() }));
	assert.equal(cli('--kind', 'outbound').status, 2, 'an unverified lift still holds');
	fs.writeFileSync(path.join(gitDir, TRIP_LATCH), JSON.stringify({ tripped: false, resolution: 'planned', note: 'planned multi-build release day', liftedAt: new Date().toISOString() }));
	const lifted = cli('--kind', 'outbound');
	assert.equal(lifted.status, 0, lifted.raw);
	assert.equal(lifted.report.verdict, 'NOTICE');

	// The hook: advisory lets a failed head pass, but never a tripped Trip-Latch.
	const { root: hookRoot, env } = await pinnedRepo({ ledger: (head) => ({ calls: [], failedHeads: [head] }) });
	const hookGit = path.join(hookRoot, '.git');
	const paid = () => spawnSync(process.execPath, [HOOK], { cwd: hookRoot, encoding: 'utf8', env, input: JSON.stringify({ hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command: 'claude -p "grade it"' }, cwd: hookRoot }) });
	assert.equal(JSON.parse(paid().stdout).hookSpecificOutput.permissionDecision, 'ask', 'control: a failed head asks with no rollback');
	fs.writeFileSync(path.join(hookGit, LATCH), '{"tripped":true}');
	const advisoryOnly = paid();
	assert.deepEqual([advisoryOnly.status, advisoryOnly.stdout.trim()], [0, ''], 'advisory alone lets the paid run pass');
	fs.writeFileSync(path.join(hookGit, TRIP_LATCH), JSON.stringify({ tripped: true, code: 'HEAD_BURN_CAP', reason: 'over 400' }));
	const stillHeld = paid();
	const out = JSON.parse(stillHeld.stdout).hookSpecificOutput;
	assert.equal(out.permissionDecision, 'deny', stillHeld.stdout);
	assert.match(out.permissionDecisionReason, /TRIP_LATCH/);
});

// why: catches the dollar estimate drifting from the one price table: a wrong rate, a cache column leaking in, or an unknown model priced cheap
test('judgment guard estimates run dollars exactly from the shared price table', async () => {
	const { estimateRunUsd, GATE_COST } = await load('estimateRunUsd', 'GATE_COST');
	const usd = (over) => estimateRunUsd(over).usd;

	// 4000 input and 600 output tokens a call: 1000 calls is 4M in and 0.6M out.
	assert.equal(usd({ calls: 1000, model: 'claude-sonnet-5-5' }), 14, '4M x $2 + 0.6M x $10');
	assert.equal(usd({ calls: 1000, model: 'claude-opus-5-5' }), 28, '4M x $4 + 0.6M x $20');
	assert.equal(usd({ calls: 1000, model: 'claude-haiku-5-5' }), 0.7, '4M x $0.1 + 0.6M x $0.5');
	assert.equal(usd({ calls: 1000, model: 'claude-fable-5-2' }), 56, '4M x $8 + 0.6M x $40');
	assert.equal(usd({ calls: 535 }), 7.49, 'the default model is sonnet-5-5');
	assert.equal(usd({ calls: GATE_COST.recall.hi }), 7.518, 'a whole recall gate at its table price');
	assert.equal(usd({ calls: 2000, inputTokensPerCall: 1000, outputTokensPerCall: 0 }), 4, 'custom token counts');

	// The model id is read whole: an alias and a run suffix are the same model; an unknown id is priced at the dearest column.
	assert.equal(usd({ calls: 1000, model: 'sonnet' }), 14);
	assert.equal(usd({ calls: 1000, model: 'claude-sonnet-5-5-medium' }), 14);
	assert.equal(usd({ calls: 1000, model: 'mystery-model-9' }), 56, 'unknown: $8 in and $40 out, never cheaper than the dearest');
	assert.ok(usd({ calls: 1000, model: 'mystery-model-9' }) >= usd({ calls: 1000, model: 'claude-opus-5-5' }));

	// No calls, a negative count or junk is zero dollars, never negative or NaN.
	for (const calls of [0, -5, 'x', undefined]) assert.equal(usd({ calls }), 0, `calls ${calls}`);
	assert.deepEqual(estimateRunUsd({ calls: 10, model: 'claude-sonnet-5-5' }), { ok: true, usd: 0.14, model: 'claude-sonnet-5-5' }, '40k in x $2 + 6k out x $10');
});
