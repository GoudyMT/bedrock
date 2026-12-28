// Build 4, U2 (B4-5.2.1): the lock-serialized event log user/kit-tools/event-log.mjs. The module does not exist when these
// tests are written, so each one proves the file is there before it imports it by a dynamic import, and checks each export with
// typeof before calling it: a missing module or export fails on an assertion, never on a load error.
// The calls these tests pin (the plan names the behaviour; these are the shapes; each may be sync or async):
//   withEventsLock(common, fn)         runs fn while <common>/kit-events.lock is held; returns fn's value
//   writeLeases(common, obj)           writes <common>/kit-leases.json atomically (tmp file, then rename)
//   recordSpawn(common, spawn)         spend accounting and the caps; a refusal is a throw, false or an object with ok false
//        spawn = { head, usd, source, _kitSwarmCount, _kitSwarmAction }; source is one of contracts AUTH_SOURCES
//   appendEvent(common, row)           validates the row against contracts, then appends it to <common>/kit-events.jsonl under the lock
//   tailEvents(common, offset)         { rows, offset }: the rows after a byte offset and the new byte offset
import { test } from './harness.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { spawn as spawnChild, spawnSync } from 'node:child_process';
import kitTemp from '../project/.claude/kit-temp.cjs';

kitTemp.sessionRoot();
const MOD = path.resolve('user/kit-tools/event-log.mjs');
const AT = '2026-12-02T00:00:00.000Z';
// A fixed instant in epoch seconds (2026-12-02), far older than the 30 s break limit on any machine that runs this.
const OLD_SECONDS = 1796169600;

async function load() {
	assert.ok(fs.existsSync(MOD), 'user/kit-tools/event-log.mjs does not exist yet');
	return import(pathToFileURL(MOD).href);
}
function need(mod, names) {
	for (const n of names) assert.equal(typeof mod[n], 'function', `event-log.mjs must export the function ${n}`);
}
const allowed = async (fn) => {
	try {
		const r = await fn();
		return !(r === false || (r !== null && typeof r === 'object' && r.ok === false));
	} catch {
		return false;
	}
};
const commonDir = () => fs.realpathSync.native(kitTemp.makeTemp('u2-events-'));
const readJson = (file) => JSON.parse(fs.readFileSync(file, 'utf8'));
const head = (c) => c.repeat(40);

// why: catches event-log.mjs serializes kit-events.lock with pid+token ownership, writes atomic leases, and enforces 20/HEAD, 64/run, and $35/run caps (U2 B4-5)
test('event-log.mjs serializes kit-events.lock with pid+token ownership, writes atomic leases, and enforces 20/HEAD, 64/run, and $35/run caps', async () => {
	const mod = await load();
	need(mod, ['withEventsLock', 'writeLeases', 'recordSpawn']);
	assert.equal(mod.LEASE_TTL_MS, 15 * 60 * 1000, 'a lease lives 15 minutes');
	assert.equal(mod.LOCK_TIMEOUT_MS, 3000, 'a caller waits 3 seconds for the lock');
	assert.ok(!new RegExp(`node:${'sql'}ite`).test(fs.readFileSync(MOD, 'utf8')), 'event-log.mjs imports no sqlite module');
	// The lock: taken with wx, holding {pid, token, at}, and removed on exit only by the process whose pid and token it names.
	const c1 = commonDir();
	const lockFile = path.join(c1, 'kit-events.lock');
	let inside = null;
	const value = await mod.withEventsLock(c1, () => { inside = readJson(lockFile); return 'done'; });
	assert.equal(value, 'done', 'withEventsLock returns what its callback returns');
	assert.equal(inside.pid, process.pid, 'the lock names the holder pid');
	assert.ok(typeof inside.token === 'string' && inside.token.length >= 8, 'the lock carries a random token');
	assert.ok(typeof inside.at === 'string' && inside.at.length > 0, 'the lock carries the time it was taken');
	assert.equal(fs.existsSync(lockFile), false, 'the lock is released when the callback returns');
	const c2 = commonDir();
	await mod.withEventsLock(c2, () => fs.writeFileSync(path.join(c2, 'kit-events.lock'), JSON.stringify({ pid: process.pid, token: 'another-holder', at: AT })));
	assert.equal(fs.existsSync(path.join(c2, 'kit-events.lock')), true, 'a lock another token now owns is not removed by the first holder');
	// A holder that is gone (a dead pid) and older than 30 s is broken; a live holder is waited for and never broken.
	const dead = spawnSync(process.execPath, ['-e', 'process.stdout.write(String(process.pid))'], { encoding: 'utf8' });
	const c3 = commonDir();
	fs.writeFileSync(path.join(c3, 'kit-events.lock'), JSON.stringify({ pid: Number(dead.stdout), token: 'gone', at: AT }));
	fs.utimesSync(path.join(c3, 'kit-events.lock'), OLD_SECONDS, OLD_SECONDS);
	assert.equal(await mod.withEventsLock(c3, () => 'got it'), 'got it', 'a lock of a dead pid older than 30 s is broken');
	const c4 = commonDir();
	fs.writeFileSync(path.join(c4, 'kit-events.lock'), 'not json at all');
	fs.utimesSync(path.join(c4, 'kit-events.lock'), OLD_SECONDS, OLD_SECONDS);
	assert.equal(await mod.withEventsLock(c4, () => 'got it'), 'got it', 'a corrupt lock older than 30 s is broken');
	const c5 = commonDir();
	fs.writeFileSync(path.join(c5, 'kit-events.lock'), JSON.stringify({ pid: process.pid, token: 'live-holder', at: new Date().toISOString() }));
	await assert.rejects(async () => mod.withEventsLock(c5, () => 'got it'), 'a lock whose holder is alive and inside its lease is never broken, so the caller times out');
	assert.equal(readJson(path.join(c5, 'kit-events.lock')).token, 'live-holder', 'the live holder keeps its lock');
	// A dead or corrupt holder is reclaimed past 1.5 s inside the 3 s wait (v1 waited 30 s).
	const c9 = commonDir();
	fs.writeFileSync(path.join(c9, 'kit-events.lock'), 'not json at all');
	let got9;
	try { got9 = mod.withEventsLock(c9, () => 'got it'); } catch (e) { assert.fail(`fresh corrupt lock must reclaim inside 3 s: ${e.message}`); }
	assert.equal(got9, 'got it', 'a fresh corrupt lock is reclaimed past 1.5 s');
	assert.equal(fs.existsSync(path.join(c9, 'kit-events.lock')), false, 'the reclaimed corrupt lock is released after');
	const c10 = commonDir();
	fs.writeFileSync(path.join(c10, 'kit-events.lock'), JSON.stringify({ pid: Number(dead.stdout), token: 'gone-fresh', at: new Date().toISOString() }));
	let got10;
	try { got10 = mod.withEventsLock(c10, () => 'got it'); } catch (e) { assert.fail(`fresh dead-pid lock must reclaim inside 3 s: ${e.message}`); }
	assert.equal(got10, 'got it', 'a fresh lock of a dead pid is reclaimed past 1.5 s');
	assert.equal(fs.existsSync(path.join(c10, 'kit-events.lock')), false, 'the reclaimed dead-pid lock is released after');
	// A callback that throws, or an async one that rejects, still releases the lock, so the next caller gets it at once.
	const c11 = commonDir();
	assert.throws(() => mod.withEventsLock(c11, () => { throw new Error('boom'); }), /boom/);
	assert.equal(fs.existsSync(path.join(c11, 'kit-events.lock')), false, 'the lock is released after a throwing callback');
	await assert.rejects(mod.withEventsLock(c11, async () => { throw new Error('later'); }), /later/);
	assert.equal(fs.existsSync(path.join(c11, 'kit-events.lock')), false, 'the lock is released after a rejecting async callback');
	assert.equal(mod.withEventsLock(c11, () => 'next'), 'next', 'the next caller takes the released lock');
	// Four processes spending at once on one common folder: the lock serializes them, so no spawn count is lost.
	const c12 = commonDir();
	const child = (h) => new Promise((resolve) => {
		const p = spawnChild(process.execPath, ['--input-type=module', '-e', `const m = await import(${JSON.stringify(pathToFileURL(MOD).href)}); let ok = 0; for (let i = 0; i < 5; i++) if (m.recordSpawn(process.argv[1], { head: process.argv[2], usd: 0, source: 'sub' }).ok) ok++; process.stdout.write(String(ok));`, c12, h], { stdio: ['ignore', 'pipe', 'pipe'] });
		let out = '';
		let err = '';
		p.stdout.on('data', (d) => { out += d; });
		p.stderr.on('data', (d) => { err += d; });
		p.on('close', (code) => resolve({ code, out, err }));
	});
	const racers = await Promise.all(['1', '2', '3', '4'].map((c) => child(head(c))));
	assert.deepEqual(racers.map((r) => [r.code, r.out, r.err]), Array.from({ length: 4 }, () => [0, '5', '']), 'each of four racing processes has all 5 spawns counted');
	const raced = readJson(path.join(c12, 'kit-spend-state.json'));
	assert.equal(raced.runSpawns, 20, 'four processes of 5 spawns leave runSpawns at 20, none lost');
	assert.deepEqual(raced.heads, { [head('1')]: 5, [head('2')]: 5, [head('3')]: 5, [head('4')]: 5 }, 'each HEAD holds its 5 spawns');
	// Leases: written whole through a temp file and a rename, so no half-written file and no temp file is left.
	const c6 = commonDir();
	await mod.writeLeases(c6, { leases: [{ id: 'a', role: 'checker', expiresAtMs: 1796200900000 }] });
	await mod.writeLeases(c6, { leases: [{ id: 'b', role: 'tester', expiresAtMs: 1796200900000 }] });
	assert.deepEqual(readJson(path.join(c6, 'kit-leases.json')), { leases: [{ id: 'b', role: 'tester', expiresAtMs: 1796200900000 }] }, 'the second write replaces the first whole');
	assert.deepEqual(fs.readdirSync(c6).filter((n) => /lease/.test(n)), ['kit-leases.json'], 'no temp lease file is left behind');
	// A rename that cannot land (the target is a folder with files in it) throws, leaves the folder whole and no temp file behind.
	const c13 = commonDir();
	fs.mkdirSync(path.join(c13, 'kit-leases.json'));
	fs.writeFileSync(path.join(c13, 'kit-leases.json', 'keep.txt'), 'kept');
	assert.throws(() => mod.writeLeases(c13, { leases: [] }), 'a lease write onto a non-empty folder throws');
	assert.deepEqual(fs.readdirSync(path.join(c13, 'kit-leases.json')), ['keep.txt'], 'the folder in the way keeps its content');
	assert.equal(fs.readFileSync(path.join(c13, 'kit-leases.json', 'keep.txt'), 'utf8'), 'kept');
	assert.deepEqual(fs.readdirSync(c13).filter((n) => /\.tmp$/.test(n)), [], 'a failed lease write leaves no temp file');
	// The caps: 20 spawns per HEAD, 64 per run, $35.00 per run.
	const c7 = commonDir();
	const spawn = async (h, over = {}) => allowed(() => mod.recordSpawn(c7, { head: h, usd: 0, source: 'sub', ...over }));
	const faults = [];
	for (let i = 1; i <= 20; i++) if (!(await spawn(head('a')))) faults.push(`spawn ${i} on one HEAD was refused, the limit is 20`);
	if (await spawn(head('a'))) faults.push('the 21st spawn on one HEAD was allowed');
	if (!(await spawn(head('b')))) faults.push('a spawn on a new HEAD was refused while the run is under 64');
	for (const h of ['c', 'd']) for (let i = 0; i < 20; i++) await spawn(head(h));
	// 20 + 1 + 40 so far, and 3 more fill the run to 64.
	for (let i = 0; i < 3; i++) if (!(await spawn(head('e')))) faults.push(`spawn ${62 + i} of the run was refused, the limit is 64`);
	if (await spawn(head('f'))) faults.push('the 65th spawn of the run was allowed');
	const c8 = commonDir();
	const cost = async (h, usd) => allowed(() => mod.recordSpawn(c8, { head: h, usd, source: 'api' }));
	if (!(await cost(head('a'), 34.5))) faults.push('a spawn that brings the run to $34.50 was refused');
	if (!(await cost(head('b'), 0.4))) faults.push('a spawn that brings the run to $34.90 was refused');
	if (await cost(head('c'), 0.2)) faults.push('a spawn that brings the run to $35.10 was allowed');
	// The $35.00 cap is on API and subscription spend together, inclusive: exactly $35.00 passes, a cent more is refused.
	const c14 = commonDir();
	if (!(await allowed(() => mod.recordSpawn(c14, { head: head('a'), usd: 20, source: 'api' })))) faults.push('a $20.00 API spawn was refused');
	if (!(await allowed(() => mod.recordSpawn(c14, { head: head('b'), usd: 15, source: 'sub' })))) faults.push('a subscription spawn that brings the run to exactly $35.00 was refused');
	if (await allowed(() => mod.recordSpawn(c14, { head: head('c'), usd: 0.01, source: 'sub' }))) faults.push('a spawn that brings the run to $35.01 was allowed');
	const capped = readJson(path.join(c14, 'kit-spend-state.json'));
	if (capped.usdRun !== 35 || capped.apiUsdRun !== 20 || capped.subEqUsdRun !== 15 || capped.runSpawns !== 2) faults.push(`a refused spawn changed the state: ${JSON.stringify(capped)}`);
	// A new run id starts the counts again.
	const c15 = commonDir();
	if (!(await allowed(() => mod.recordSpawn(c15, { head: head('a'), usd: 30, source: 'api', run: 'run-1' })))) faults.push('a $30.00 spawn in run-1 was refused');
	if (!(await allowed(() => mod.recordSpawn(c15, { head: head('a'), usd: 30, source: 'api', run: 'run-2' })))) faults.push('a $30.00 spawn in a new run was refused: the run change did not reset the spend');
	const reset = readJson(path.join(c15, 'kit-spend-state.json'));
	if (reset.run !== 'run-2' || reset.runSpawns !== 1 || reset.usdRun !== 30 || reset.heads[head('a')] !== 1) faults.push(`the new run kept the old counts: ${JSON.stringify(reset)}`);
	// A delegated call's cost is priced by prices.cjs dollars and counts no spawn.
	const prices = (await import(pathToFileURL(path.resolve('user/kit-hooks/prices.cjs')).href)).default;
	const usage = { input_tokens: 120000, output_tokens: 40000, cache_read_input_tokens: 500000 };
	const priced = prices.dollars(usage, 'claude-opus-5-5');
	const c16 = commonDir();
	await mod.recordSpawn(c16, { head: head('a'), usd: 0, source: 'sub' });
	const delegated = mod.recordDelegateCost(c16, { head: head('a'), model: 'claude-opus-5-5', usage, source: 'api' });
	if (!(priced > 0) || delegated.ok !== true || Math.abs(delegated.usd - priced) > 1e-9) faults.push(`recordDelegateCost priced ${delegated.usd}, prices.cjs says ${priced}`);
	const after = readJson(path.join(c16, 'kit-spend-state.json'));
	if (after.runSpawns !== 1 || after.heads[head('a')] !== 1) faults.push(`recordDelegateCost counted a spawn: ${JSON.stringify(after)}`);
	if (Math.abs(after.apiUsdRun - priced) > 1e-9 || Math.abs(after.usdRun - priced) > 1e-9) faults.push(`recordDelegateCost's dollars are not in the API spend: ${JSON.stringify(after)}`);
	assert.deepEqual(faults, [], `the caps:\n${faults.join('\n')}`);
});

// why: catches event-log.mjs adds _kitSwarmCount to spend state, skips status/models/title/kill, splits apiUsdRun/subEqUsdRun, and tails by byte offset (U2 B4-5)
test('event-log.mjs adds _kitSwarmCount to spend state, skips status/models/title/kill, splits apiUsdRun/subEqUsdRun, and tails by byte offset', async () => {
	const mod = await load();
	need(mod, ['recordSpawn', 'appendEvent', 'tailEvents']);
	// A swarm call that starts n agents counts n, so three calls of 8 (24) pass the 20 per HEAD limit only if they are counted whole.
	const c1 = commonDir();
	const swarm = async (n) => allowed(() => mod.recordSpawn(c1, { head: head('a'), usd: 0, source: 'sub', _kitSwarmCount: n }));
	const counted = [await swarm(8), await swarm(8), await swarm(8)];
	assert.deepEqual(counted, [true, true, false], 'a swarm of 8 counts 8: the third call (24 on one HEAD) is refused');
	assert.equal(await allowed(() => mod.recordSpawn(c1, { head: head('a'), usd: 0, source: 'sub' })), true, 'a call with no _kitSwarmCount counts 1 (17 of 20)');
	// A swarm status, models, title or kill call starts no agent: it writes no spend and no event, however often it is made.
	const c2 = commonDir();
	for (const action of ['status', 'models', 'title', 'kill']) {
		for (let i = 0; i < 30; i++) assert.deepEqual(await mod.recordSpawn(c2, { head: head('b'), usd: 5, source: 'api', _kitSwarmAction: action, _kitSwarmCount: 8 }), { ok: true, skipped: true }, `a ${action} call answers skipped`);
	}
	assert.equal(fs.existsSync(path.join(c2, 'kit-events.jsonl')), false, 'a skipped call logs no event');
	assert.equal(fs.existsSync(path.join(c2, 'kit-spend-state.json')), false, 'a skipped call writes no spend state');
	assert.deepEqual(fs.readdirSync(c2), [], 'a skipped call leaves the common folder empty');
	let after = 0;
	for (let i = 0; i < 20; i++) if (await allowed(() => mod.recordSpawn(c2, { head: head('b'), usd: 0, source: 'sub' }))) after++;
	assert.equal(after, 20, 'after 120 skipped calls the full 20 spawns per HEAD are still free');
	// Spend is split by who pays: an API-billed call counts to apiUsdRun, a subscription call to subEqUsdRun, both to usdRun.
	const c3 = commonDir();
	await mod.recordSpawn(c3, { head: head('c'), usd: 1.25, source: 'api' });
	await mod.recordSpawn(c3, { head: head('c'), usd: 2.5, source: 'sub' });
	await mod.recordSpawn(c3, { head: head('c'), usd: 0.5, source: 'oauth-tok' });
	const spend = readJson(path.join(c3, 'kit-spend-state.json'));
	const near = (a, b) => Math.abs(a - b) < 1e-9;
	assert.ok(near(spend.usdRun, 4.25), `usdRun is the sum, got ${spend.usdRun}`);
	assert.ok(near(spend.apiUsdRun, 1.25), `apiUsdRun holds the API-billed spend, got ${spend.apiUsdRun}`);
	assert.ok(near(spend.subEqUsdRun, 3), `subEqUsdRun holds the subscription spend, got ${spend.subEqUsdRun}`);
	// The event log: a row over 512 bytes is refused, and tailEvents reads by byte offset, so a second read returns only new rows.
	const c4 = commonDir();
	const row = (n) => ({ kind: 'phase-ack', unit: 'U1', at: AT, msg: `row ${n}` });
	await assert.rejects(async () => mod.appendEvent(c4, { ...row(0), kind: 'fence-expand', reason: 'z'.repeat(600) }), 'a row over 512 bytes is refused');
	for (const n of [1, 2, 3]) await mod.appendEvent(c4, row(n));
	const first = await mod.tailEvents(c4, 0);
	assert.deepEqual(first.rows.map((r) => r.msg), ['row 1', 'row 2', 'row 3']);
	assert.equal(first.offset, fs.statSync(path.join(c4, 'kit-events.jsonl')).size, 'the offset is the file size in bytes');
	for (const n of [4, 5]) await mod.appendEvent(c4, row(n));
	const second = await mod.tailEvents(c4, first.offset);
	assert.deepEqual(second.rows.map((r) => r.msg), ['row 4', 'row 5'], 'a read from the saved offset returns only the new rows');
	assert.deepEqual((await mod.tailEvents(c4, second.offset)).rows, [], 'a read at the end returns no rows');
	assert.ok(fs.readFileSync(path.join(c4, 'kit-events.jsonl'), 'utf8').split('\n').filter(Boolean).every((l) => Buffer.byteLength(l) <= 512), 'every logged line is at most 512 bytes');
	// A torn last line waits for the next read, a damaged line is skipped, and an offset past the end (a truncated log) reads from 0.
	const c5 = commonDir();
	const log = path.join(c5, 'kit-events.jsonl');
	const line = (n) => JSON.stringify(row(n));
	fs.writeFileSync(log, `${line(1)}\nnot json {\n${line(2)}\n${line(3).slice(0, 20)}`);
	const torn = await mod.tailEvents(c5, 0);
	assert.deepEqual(torn.rows.map((r) => r.msg), ['row 1', 'row 2'], 'the damaged line is skipped and the torn line is not read');
	assert.equal(torn.offset, Buffer.byteLength(`${line(1)}\nnot json {\n${line(2)}\n`), 'the offset stops at the last whole line');
	fs.appendFileSync(log, `${line(3).slice(20)}\n`);
	const mended = await mod.tailEvents(c5, torn.offset);
	assert.deepEqual(mended.rows.map((r) => r.msg), ['row 3'], 'the finished line is read on the next call');
	assert.equal(mended.offset, fs.statSync(log).size);
	const past = await mod.tailEvents(c5, mended.offset + 1000);
	assert.deepEqual(past.rows.map((r) => r.msg), ['row 1', 'row 2', 'row 3'], 'an offset past the end reads the log again from 0');
	assert.equal(past.offset, fs.statSync(log).size);
});


// why: guards rule:swarm-contract (a subagent's spend is booked once per transcript, keyed by a hash of the transcript, never by its role, and it never moves the lead's run)
test('recordSubagentSpend keys agentUsd by tx:<sha256[:24]>, books only the new dollars, keeps the run, and takes no role key', async () => {
	const mod = await load();
	need(mod, ['recordSubagentSpend', 'recordSpawn']);
	const c = commonDir();
	const { createHash } = await import('node:crypto');
	const txKey = (t) => `tx:${createHash('sha256').update(t).digest('hex').slice(0, 24)}`;
	const tx = path.join(c, 'subagents', 'agent-a1.jsonl');
	await mod.recordSpawn(c, { head: head('a'), usd: 0, source: 'sub', run: 'run-lead' });
	assert.equal((await mod.recordSubagentSpend(c, { tx, usd: 1.5, source: 'sub', head: head('a') })).ok, true);
	await mod.recordSubagentSpend(c, { tx, usd: 2, source: 'sub', head: head('a') });
	await mod.recordSubagentSpend(c, { tx, usd: 2, source: 'sub', head: head('a') });
	const s = readJson(path.join(c, 'kit-spend-state.json'));
	assert.deepEqual(Object.keys(s.agentUsd), [txKey(tx)], 'one key, tx: and 24 hex of the transcript path hash');
	assert.match(Object.keys(s.agentUsd)[0], /^tx:[0-9a-f]{24}$/);
	assert.equal(s.agentUsd[txKey(tx)], 2, 'the key holds the transcript total');
	assert.equal(s.usdRun, 2, 'the run books 1.5, then 0.5, then nothing for a repeat');
	assert.equal(s.run, 'run-lead', 'a subagent flush leaves the lead run as it was');
	assert.equal(s.runSpawns, 1, 'a flush counts no spawn');
	// A later spawn keeps what was booked.
	await mod.recordSpawn(c, { head: head('a'), usd: 0, source: 'sub', run: 'run-lead' });
	assert.equal(readJson(path.join(c, 'kit-spend-state.json')).agentUsd[txKey(tx)], 2, 'recordSpawn keeps agentUsd');
	// A new lead run starts the books again.
	await mod.recordSpawn(c, { head: head('a'), usd: 0, source: 'sub', run: 'run-2' });
	assert.deepEqual(readJson(path.join(c, 'kit-spend-state.json')).agentUsd || {}, {}, 'a new run drops the old transcripts');
	// No transcript, no booking: a role name is never a key.
	const c2 = commonDir();
	const bad = await mod.recordSubagentSpend(c2, { role: 'writer', usd: 1, source: 'sub', head: head('b') });
	assert.equal(bad.ok, false, 'a call with no transcript is refused');
	assert.equal(fs.existsSync(path.join(c2, 'kit-spend-state.json')), false, 'and writes nothing');
	assert.ok(!JSON.stringify(readJson(path.join(c, 'kit-spend-state.json'))).includes('role:'), 'no role: key anywhere');
});

// why: guards rule:swarm-contract (a flush under 5 cents waits for the next one unless it is the last, so a busy subagent does not rewrite the state file on every call)
test('recordSubagentSpend skips a delta under $0.05 unless the call is a flush, and a flush books it', async () => {
	const mod = await load();
	need(mod, ['recordSubagentSpend']);
	const c = commonDir();
	const tx = path.join(c, 'subagents', 'agent-t1.jsonl');
	const small = await mod.recordSubagentSpend(c, { tx, usd: 0.04, source: 'sub', head: head('a') });
	assert.equal(small.ok, true);
	assert.equal(small.skipped, 'throttled', 'under 5 cents is not booked');
	assert.equal(fs.existsSync(path.join(c, 'kit-spend-state.json')), false, 'and writes no state');
	const flushed = await mod.recordSubagentSpend(c, { tx, usd: 0.04, source: 'sub', head: head('a'), flush: true });
	assert.equal(flushed.ok, true);
	assert.ok(Math.abs(readJson(path.join(c, 'kit-spend-state.json')).usdRun - 0.04) < 1e-9, 'a flush books the tail');
	const more = await mod.recordSubagentSpend(c, { tx, usd: 0.09, source: 'sub', head: head('a') });
	assert.equal(more.skipped, 'throttled', '5 cents is measured from what is booked');
	const enough = await mod.recordSubagentSpend(c, { tx, usd: 0.1, source: 'sub', head: head('a') });
	assert.equal(enough.skipped, undefined);
	assert.ok(Math.abs(readJson(path.join(c, 'kit-spend-state.json')).usdRun - 0.1) < 1e-9);
});

// why: guards rule:swarm-contract (money already spent is booked even past $35, so the next spawn is refused: a spend breaker that cannot book the overrun lets a run go on unseen)
test('recordSubagentSpend books spend over the $35 run cap with recordOverCap, and the next spawn is refused', async () => {
	const mod = await load();
	need(mod, ['recordSubagentSpend', 'recordSpawn']);
	const c = commonDir();
	await mod.recordSpawn(c, { head: head('a'), usd: 34.5, source: 'api', run: 'run-lead' });
	const tx = path.join(c, 'subagents', 'agent-o1.jsonl');
	const over = await mod.recordSubagentSpend(c, { tx, usd: 1.5, source: 'api', head: head('a') });
	assert.equal(over.ok, true, 'the spend is booked');
	assert.equal(over.overCap, true, 'and flagged over the cap');
	const s = readJson(path.join(c, 'kit-spend-state.json'));
	assert.ok(Math.abs(s.usdRun - 36) < 1e-9, `usdRun is 36, got ${s.usdRun}`);
	assert.ok(Math.abs(s.apiUsdRun - 36) < 1e-9);
	const next = await mod.recordSpawn(c, { head: head('a'), usd: 0, source: 'sub', run: 'run-lead' });
	assert.equal(next.ok, false, 'a spawn after the overrun is refused');
	assert.match(next.reason, /\$36\.00.*\$35\.00/);
	// A plain spawn still cannot cross the cap: only the books of spend already made may.
	const c2 = commonDir();
	await mod.recordSpawn(c2, { head: head('a'), usd: 34.5, source: 'api', run: 'run-lead' });
	assert.equal((await mod.recordSpawn(c2, { head: head('a'), usd: 1.5, source: 'api', run: 'run-lead' })).ok, false);
});

// why: catches SPOF-12 (event-log.mjs takes kit-events.lock through lock-core.cjs: a v2 lock of kind events while the callback runs)
test('withEventsLock holds a v2 lock of kind events from lock-core.cjs for the callback and leaves nothing behind', async () => {
	const mod = await load();
	need(mod, ['withEventsLock']);
	assert.match(fs.readFileSync(MOD, 'utf8'), /lock-core\.cjs/, 'event-log.mjs loads user/kit-tools/lock-core.cjs');
	const c = commonDir();
	let inside = null;
	let raw = null;
	await mod.withEventsLock(c, () => { raw = fs.readFileSync(path.join(c, 'kit-events.lock')); inside = JSON.parse(raw.toString('utf8')); });
	assert.deepEqual(Object.keys(inside).sort(), ['at', 'atMs', 'bootEpochMs', 'bootId', 'host', 'kind', 'leaseMs', 'pid', 'startTimeMs', 'token', 'v']);
	assert.equal(inside.v, 2);
	assert.equal(inside.kind, 'events');
	assert.equal(inside.pid, process.pid);
	assert.equal(inside.leaseMs, 60000);
	assert.ok(raw.length <= 512 && /^[\x20-\x7e\r\n]*$/.test(raw.toString('latin1')), 'at most 512 bytes of printable ASCII');
	assert.deepEqual(fs.readdirSync(c), [], 'released, with no temp, break or release file left');
});

// why: catches SPOF-12 (a dead holder is taken over past 1.5 s, not 30 s; a live holder past its 60 s lease is fenced; one inside its lease is waited for)
test('withEventsLock takes over a dead holder 5 s old and a live one hung past 60 s, and keeps waiting for a live one inside its lease', async () => {
	const { createRequire } = await import('node:module');
	const CORE = path.resolve('user/kit-tools/lock-core.cjs');
	const plantLock = (common, over, ageMs) => {
		assert.ok(fs.existsSync(CORE), 'user/kit-tools/lock-core.cjs does not exist yet');
		const file = path.join(common, 'kit-events.lock');
		const at = Date.now() - ageMs;
		fs.writeFileSync(file, JSON.stringify({ ...createRequire(import.meta.url)(CORE).buildLock({ kind: 'events' }), atMs: at, at: new Date(at).toISOString(), ...over }));
		fs.utimesSync(file, at / 1000, at / 1000);
		return file;
	};
	const deadPid = () => Number(spawnSync(process.execPath, ['-p', 'process.pid'], { encoding: 'utf8' }).stdout);
	const mod = await load();
	need(mod, ['withEventsLock']);
	const dead = deadPid();
	const c1 = commonDir();
	plantLock(c1, { pid: dead, token: 'gone' }, 5000);
	assert.equal(mod.withEventsLock(c1, () => 'got it'), 'got it', 'a v2 lock of a dead pid 5 s old is taken over');
	const c2 = commonDir();
	plantLock(c2, { token: 'hung' }, 70000);
	assert.equal(mod.withEventsLock(c2, () => 'got it'), 'got it', 'a live holder 70 s into a 60 s lease is fenced and its lock taken over');
	const c3 = commonDir();
	plantLock(c3, { pid: dead, token: 'v1', atMs: undefined, v: undefined, startTimeMs: undefined, bootId: undefined, bootEpochMs: undefined, host: undefined, leaseMs: undefined, kind: undefined }, 5000);
	assert.equal(mod.withEventsLock(c3, () => 'got it'), 'got it', 'a v1 lock (pid, token, at) of a dead pid 5 s old is taken over');
	const c4 = commonDir();
	plantLock(c4, { token: 'live-in-lease' }, 30000);
	assert.throws(() => mod.withEventsLock(c4, () => 'got it'), /is held by another process/, 'a live holder 30 s into its lease is not broken');
	assert.equal(readJson(path.join(c4, 'kit-events.lock')).token, 'live-in-lease');
});

// why: catches SPOF-12 (a link at kit-events.lock is a hook fault, exit 2: no event, lease or spend is written through it)
test('a symlink at kit-events.lock stops withEventsLock, appendEvent and recordSpawn with exitCode 2 and hookFault, and writes nothing through it', async () => {
	const plantLink = (common, at) => {
		const target = path.join(common, 'link-target');
		if (process.platform === 'win32') fs.mkdirSync(target); else fs.writeFileSync(target, 'precious');
		try {
			fs.symlinkSync(target, at, process.platform === 'win32' ? 'junction' : 'file');
		} catch (e) {
			if (e.code === 'EPERM' || e.code === 'EACCES') return null;
			throw e;
		}
		return () => (process.platform === 'win32' ? fs.readdirSync(target).length === 0 : fs.readFileSync(target, 'utf8') === 'precious');
	};
	const mod = await load();
	need(mod, ['withEventsLock', 'appendEvent', 'recordSpawn']);
	const c = commonDir();
	const intact = plantLink(c, path.join(c, 'kit-events.lock'));
	if (intact === null) return;
	const calls = [
		['withEventsLock', () => mod.withEventsLock(c, () => 'got it')],
		['appendEvent', () => mod.appendEvent(c, { kind: 'phase-ack', unit: 'U1', at: AT, msg: 'row' })],
		['recordSpawn', () => mod.recordSpawn(c, { head: head('a'), usd: 0, source: 'sub' })],
	];
	for (const [name, call] of calls) {
		let err = null;
		try { await call(); } catch (e) { err = e; }
		assert.ok(err && err.exitCode === 2 && err.hookFault === true, `${name}: a link at the lock is a fault with exitCode 2 and hookFault, got ${err && err.message}`);
	}
	assert.ok(intact(), 'the link target is untouched');
	assert.equal(fs.lstatSync(path.join(c, 'kit-events.lock')).isSymbolicLink(), true, 'and the link is still there');
	assert.equal(fs.existsSync(path.join(c, 'kit-events.jsonl')), false, 'no event row was written');
	assert.equal(fs.existsSync(path.join(c, 'kit-spend-state.json')), false, 'no spend was written');
});

// why: catches SPOF-12 (the rollback latch puts event-log back on v1: 30 s for a dead holder, never a live one)
test('with spof12-lock-resilience-rollback.json active withEventsLock keeps the v1 30 s rule, and a folder in the latch place is a fault', async () => {
	const { createRequire } = await import('node:module');
	const CORE = path.resolve('user/kit-tools/lock-core.cjs');
	const plantLock = (common, over, ageMs) => {
		assert.ok(fs.existsSync(CORE), 'user/kit-tools/lock-core.cjs does not exist yet');
		const file = path.join(common, 'kit-events.lock');
		const at = Date.now() - ageMs;
		fs.writeFileSync(file, JSON.stringify({ ...createRequire(import.meta.url)(CORE).buildLock({ kind: 'events' }), atMs: at, at: new Date(at).toISOString(), ...over }));
		fs.utimesSync(file, at / 1000, at / 1000);
		return file;
	};
	const deadPid = () => Number(spawnSync(process.execPath, ['-p', 'process.pid'], { encoding: 'utf8' }).stdout);
	const mod = await load();
	need(mod, ['withEventsLock']);
	const latch = (c) => fs.writeFileSync(path.join(c, 'spof12-lock-resilience-rollback.json'), JSON.stringify({ active: true, reason: 'test', at: AT }));
	const dead = deadPid();
	const c1 = commonDir();
	latch(c1);
	plantLock(c1, { pid: dead, token: 'gone' }, 5000);
	assert.throws(() => mod.withEventsLock(c1, () => 'got it'), /is held by another process/, 'latch on: a dead holder 5 s old is not taken over');
	const c2 = commonDir();
	latch(c2);
	plantLock(c2, { pid: dead, token: 'gone' }, 40000);
	assert.equal(mod.withEventsLock(c2, () => 'got it'), 'got it', 'latch on: a dead holder 40 s old is taken over');
	const c3 = commonDir();
	fs.mkdirSync(path.join(c3, 'spof12-lock-resilience-rollback.json'));
	let err = null;
	try { mod.withEventsLock(c3, () => 'got it'); } catch (e) { err = e; }
	assert.ok(err && err.exitCode === 2 && err.hookFault === true, `a folder at the latch is a fault with exitCode 2 and hookFault, got ${err && err.message}`);
});

// why: catches Windows delete-pending EPERM/EACCES/EBUSY lock errors dropping kit-events rows under concurrent writers
test('EVT-0434 withEventsLock retries transient EPERM/EACCES/EBUSY inside 3 s deadline without retrying hookFault and preserves concurrent writes', async () => {
	const mod = await load();
	need(mod, ['withEventsLock', 'appendEvent', 'tailEvents']);
	const c1 = commonDir();
	const transient = ['EPERM', 'EACCES', 'EBUSY'];
	let calls = 0;
	let fnRuns = 0;
	const res = mod.withEventsLock(c1, () => { fnRuns++; return 'recovered'; }, {
		waitMs: 1000,
		_withLock: (_opts, fn) => {
			if (calls < transient.length) {
				const err = new Error(`transient ${transient[calls]}`);
				err.code = transient[calls++];
				throw err;
			}
			calls++;
			return fn({});
		},
	});
	assert.equal(res, 'recovered', 'withEventsLock recovers after EPERM, EACCES, and EBUSY');
	assert.equal(calls, 4, 'retried all 3 transient Windows codes before succeeding');
	assert.equal(fnRuns, 1, 'callback ran exactly once');

	let faultCalls = 0;
	assert.throws(() => mod.withEventsLock(c1, () => 'never', {
		waitMs: 500,
		_withLock: () => {
			faultCalls++;
			const err = new Error('symlink fault');
			err.code = 'EPERM';
			err.hookFault = true;
			err.exitCode = 2;
			throw err;
		},
	}), /symlink fault/);
	assert.equal(faultCalls, 1, 'hookFault is never retried');

	assert.throws(() => mod.withEventsLock(c1, () => 'never', {
		waitMs: 120,
		_withLock: () => {
			const err = new Error('stuck EPERM');
			err.code = 'EPERM';
			throw err;
		},
	}), /stuck EPERM/, 'persistent EPERM throws once the deadline expires');

	// Concurrent multi-process event writes: 8 writers x 20 rows = 160 rows, 0 lost, 0 corrupt.
	const c2 = commonDir();
	const writer = (w) => new Promise((resolve) => {
		const code = `const m = await import(${JSON.stringify(pathToFileURL(MOD).href)}); for (let i = 0; i < 20; i++) m.appendEvent(process.argv[1], { kind: 'build-stage', buildKey: 'stress', stage: 'S0', detail: 'w' + process.argv[2] + '-' + i });`;
		const p = spawnChild(process.execPath, ['--input-type=module', '-e', code, c2, String(w)], { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
		let err = '';
		p.stderr.on('data', (d) => { err += d; });
		p.on('close', (codeExit) => resolve({ code: codeExit, err }));
	});
	const results = await Promise.all(Array.from({ length: 8 }, (_, w) => writer(w)));
	assert.deepEqual(results, Array.from({ length: 8 }, () => ({ code: 0, err: '' })), 'all 8 concurrent writers exited cleanly');
	const lines = fs.readFileSync(path.join(c2, 'kit-events.jsonl'), 'utf8').split('\n').filter(Boolean);
	assert.equal(lines.length, 160, '0 of 160 concurrent build-stage rows lost');
	assert.equal(mod.tailEvents(c2, 0).rows.length, 160, '0 corrupt rows in kit-events.jsonl');
});

// why: catches appendEventBestEffort throwing, writing in CI/test/KIT_NO_DASHBOARD, or accepting >400 B or non-ASCII rows
test('EVT-0434 appendEventBestEffort never throws, skips CI/test/KIT_NO_DASHBOARD, retries lock errors, and enforces <=400 B pure ASCII', async () => {
	const mod = await load();
	need(mod, ['appendEventBestEffort', 'tailEvents']);
	const c = commonDir();
	const row = { kind: 'build-stage', buildKey: 'v231-patch', stage: 'S0', detail: 'armed' };

	// Under node --test, default process.env has NODE_TEST_CONTEXT set, so it skips without writing.
	const defRes = mod.appendEventBestEffort(c, row);
	assert.equal(defRes.skipped, true, 'skips by default inside NODE_TEST_CONTEXT');
	for (const env of [{ CI: 'true' }, { GITHUB_ACTIONS: 'true' }, { NODE_TEST_CONTEXT: '1' }, { KIT_NO_DASHBOARD: '1' }]) {
		const skipped = mod.appendEventBestEffort(c, row, { env });
		assert.equal(skipped.skipped, true, `skips for ${JSON.stringify(env)}`);
	}
	assert.equal(fs.existsSync(path.join(c, 'kit-events.jsonl')), false, 'skipped calls create no event log');

	// Clean env writes a valid <= 400 B pure ASCII row.
	const ok = mod.appendEventBestEffort(c, row, { env: {} });
	assert.equal(ok.ok, true, 'writes valid build-stage row under clean env');
	const tailed = mod.tailEvents(c, 0).rows;
	assert.equal(tailed.length, 1);
	assert.equal(tailed[0].kind, 'build-stage');
	assert.equal(tailed[0].buildKey, 'v231-patch');

	// Never throws on invalid rows (>400 B, non-ASCII, unknown kind) or missing common dir.
	for (const bad of [
		{ kind: 'build-stage', buildKey: 'v231', stage: 'S0', detail: 'x'.repeat(400) },
		{ kind: 'build-stage', buildKey: 'v231', stage: 'S0', detail: `bad ${String.fromCharCode(0x2014)}` },
		{ kind: 'not-a-kind', buildKey: 'v231', stage: 'S0', detail: 'x' },
		null,
	]) {
		const r = mod.appendEventBestEffort(c, bad, { env: {} });
		assert.equal(r.ok, false, `refuses invalid row without throwing: ${JSON.stringify(bad)}`);
	}
	assert.equal(mod.appendEventBestEffort(path.join(c, 'missing', 'nested'), row, { env: {}, tries: 1 }).ok, false, 'missing dir returns ok false without throwing');
	assert.equal(mod.tailEvents(c, 0).rows.length, 1, 'refused rows were not appended');

	// Retries transient EPERM and LOCK_HELD errors up to 5 tries without throwing.
	let tries = 0;
	const retried = mod.appendEventBestEffort(c, row, {
		env: {},
		_append: (_common, full) => {
			tries++;
			if (tries === 1) { const e = new Error('busy'); e.code = 'EPERM'; throw e; }
			if (tries === 2) { const e = new Error('held'); e.code = 'LOCK_HELD'; throw e; }
			return full;
		},
	});
	assert.equal(retried.ok, true, 'succeeds after transient EPERM and LOCK_HELD retries');
	assert.equal(tries, 3);

	const exhausted = mod.appendEventBestEffort(c, row, {
		env: {},
		tries: 2,
		_append: () => { const e = new Error('still busy'); e.code = 'EBUSY'; throw e; },
	});
	assert.equal(exhausted.ok, false, 'returns ok false when retries exhaust without throwing');
});

// why: guards rule:security-standards (U9 #207-P1/#208 Seam 3: lock-free tailEvents filter/drainRotated/512 KiB cap and rotateEventsIfNeeded under withEventsLock)
test('U9 tailEvents supports options/filter/drainRotated, caps reads at 512 KiB, and rotateEventsIfNeeded rotates under withEventsLock', async () => {
	const mod = await load();
	need(mod, ['appendEvent', 'tailEvents', 'rotateEventsIfNeeded']);
	const c = commonDir();

	// No-op when file does not exist
	assert.deepEqual(mod.rotateEventsIfNeeded(c, 100), { rotated: false });
	assert.deepEqual(mod.tailEvents(c, { offset: 0, drainRotated: true }), { rows: [], offset: 0 });

	mod.appendEvent(c, { kind: 'hook', schemaVersion: 1, stream: 'alpha', msg: 'row-1' });
	mod.appendEvent(c, { kind: 'hook', schemaVersion: 1, stream: 'beta', msg: 'row-2' });
	mod.appendEvent(c, { kind: 'build-stage', schemaVersion: 1, stream: 'pipeline', buildKey: 'v2.6.2', stage: 'Build', detail: 'start' });

	// Size <= maxBytes does not rotate
	assert.deepEqual(mod.rotateEventsIfNeeded(c, 1024 * 1024), { rotated: false });

	// Filter by stream, kind, buildKey, and function predicate
	const byStream = mod.tailEvents(c, 0, { filter: { stream: 'alpha' } });
	assert.deepEqual(byStream.rows.map((r) => r.msg), ['row-1']);
	const byKind = mod.tailEvents(c, { offset: 0, filter: { kind: 'build-stage' } });
	assert.equal(byKind.rows.length, 1);
	assert.equal(byKind.rows[0].buildKey, 'v2.6.2');
	const byBuildKey = mod.tailEvents(c, { offset: 0, filter: { buildKey: 'v2.6.2' } });
	assert.equal(byBuildKey.rows.length, 1);
	const byFn = mod.tailEvents(c, 0, { filter: (r) => r.stream === 'beta' });
	assert.deepEqual(byFn.rows.map((r) => r.msg), ['row-2']);

	// Incremental offset with filter
	mod.appendEvent(c, { kind: 'hook', schemaVersion: 1, stream: 'alpha', msg: 'row-4' });
	const inc = mod.tailEvents(c, byStream.offset, { filter: { stream: 'alpha' } });
	assert.deepEqual(inc.rows.map((r) => r.msg), ['row-4']);

	// Rotate under withEventsLock and drain .1.jsonl + active
	const activePath = path.join(c, 'kit-events.jsonl');
	const beforeSt = fs.lstatSync(activePath, { bigint: true });
	const rot = mod.rotateEventsIfNeeded(c, 1);
	assert.equal(rot.rotated, true);
	assert.equal(rot.swappedOk, true);
	assert.ok(rot.bytes > 0);
	const rotSt = fs.lstatSync(path.join(c, 'kit-events.1.jsonl'), { bigint: true });
	assert.equal(rotSt.dev, beforeSt.dev);
	assert.equal(rotSt.ino, beforeSt.ino);

	mod.appendEvent(c, { kind: 'hook', schemaVersion: 1, stream: 'alpha', msg: 'row-5' });
	const drainedAll = mod.tailEvents(c, { offset: 0, drainRotated: true });
	assert.equal(drainedAll.rows.length, 5);
	assert.equal(drainedAll.rows[4].msg, 'row-5');
	const drainedAlpha = mod.tailEvents(c, { offset: 0, drainRotated: true, filter: { stream: 'alpha' } });
	assert.deepEqual(drainedAlpha.rows.map((r) => r.msg), ['row-1', 'row-4', 'row-5']);
	// drainRotated only drains at offset 0 (incremental reads read active only)
	const afterDrain = mod.tailEvents(c, { offset: drainedAll.offset, drainRotated: true });
	assert.equal(afterDrain.rows.length, 0);

	// 512 KiB hard read cap: write > 600 KiB of rows, verify first read <= 512 KiB and second read finishes cleanly
	const cCap = commonDir();
	const bigFile = path.join(cCap, 'kit-events.jsonl');
	const oneLine = `${JSON.stringify({ kind: 'hook', at: AT, schemaVersion: 1, stream: 'cap', msg: 'm'.repeat(120) })}\n`;
	const lineBytes = Buffer.byteLength(oneLine, 'utf8');
	const count = Math.ceil((600 * 1024) / lineBytes);
	fs.writeFileSync(bigFile, oneLine.repeat(count), 'utf8');
	const chunk1 = mod.tailEvents(cCap, 0, { maxBytes: 1024 * 1024 });
	assert.ok(chunk1.offset > 0 && chunk1.offset <= 512 * 1024, `512 KiB cap must bound read, got offset=${chunk1.offset}`);
	assert.ok(chunk1.rows.length < count, 'first read must stop at <= 512 KiB');
	const chunk2 = mod.tailEvents(cCap, chunk1.offset);
	assert.equal(chunk1.rows.length + chunk2.rows.length, count, 'incremental reads drain all rows without loss');
	assert.equal(chunk2.offset, fs.statSync(bigFile).size);
});

// why: guards rule:security-standards (U9 fail-closed exitCode=2 on symlink/junction ancestors, hardlinks, and non-regular files in tailEvents and rotateEventsIfNeeded)
test('U9 tailEvents and rotateEventsIfNeeded fail closed with exitCode 2 and hookFault on symlink, junction, hardlink, and directory', async () => {
	const mod = await load();
	need(mod, ['appendEvent', 'tailEvents', 'rotateEventsIfNeeded']);

	const assertFault = (fn, label) => {
		let err = null;
		try { fn(); } catch (e) { err = e; }
		assert.ok(err && err.exitCode === 2 && err.hookFault === true, `${label}: expected exitCode=2 and hookFault=true, got ${err && err.message}`);
	};

	// 1. Hardlink (nlink > 1) at kit-events.jsonl -> tailEvents and rotateEventsIfNeeded both fail closed
	const cHard = commonDir();
	mod.appendEvent(cHard, { kind: 'hook', at: AT, msg: 'hard-1' });
	const hardTwin = path.join(cHard, 'twin-events.jsonl');
	fs.linkSync(path.join(cHard, 'kit-events.jsonl'), hardTwin);
	assertFault(() => mod.tailEvents(cHard, 0), 'tailEvents hardlinked active');
	assertFault(() => mod.rotateEventsIfNeeded(cHard, 1), 'rotateEventsIfNeeded hardlinked active');
	fs.rmSync(hardTwin, { force: true });

	// 2. Hardlink at kit-events.1.jsonl -> drainRotated and rotateEventsIfNeeded both fail closed
	mod.rotateEventsIfNeeded(cHard, 1);
	mod.appendEvent(cHard, { kind: 'hook', at: AT, msg: 'hard-2' });
	const rotTwin = path.join(cHard, 'twin-rot.jsonl');
	fs.linkSync(path.join(cHard, 'kit-events.1.jsonl'), rotTwin);
	assertFault(() => mod.tailEvents(cHard, { offset: 0, drainRotated: true }), 'tailEvents hardlinked rotated');
	assertFault(() => mod.rotateEventsIfNeeded(cHard, 1), 'rotateEventsIfNeeded hardlinked rotated');
	fs.rmSync(rotTwin, { force: true });

	// 3. Directory in place of kit-events.jsonl -> fail closed
	const cDir = commonDir();
	fs.mkdirSync(path.join(cDir, 'kit-events.jsonl'));
	assertFault(() => mod.tailEvents(cDir, 0), 'tailEvents directory');
	assertFault(() => mod.rotateEventsIfNeeded(cDir, 1), 'rotateEventsIfNeeded directory');

	// 4. Junction/symlink at common folder -> hasSymlinkAncestor fails closed
	const cBase = commonDir();
	const realTarget = path.join(cBase, 'real-common');
	fs.mkdirSync(realTarget);
	mod.appendEvent(realTarget, { kind: 'hook', at: AT, msg: 'through-link' });
	const linkCommon = path.join(cBase, 'linked-common');
	fs.symlinkSync(realTarget, linkCommon, process.platform === 'win32' ? 'junction' : 'dir');
	assertFault(() => mod.tailEvents(linkCommon, 0), 'tailEvents linked common');
	assertFault(() => mod.rotateEventsIfNeeded(linkCommon, 1), 'rotateEventsIfNeeded linked common');
});
