// U7 (#221-P10 W3): the install check's read-only D2 probes run on a pool of at most 4 launcher calls at once. Each call
// is its own session, a spawn error or a 30 s timeout is an error and never a hold, and the probes that change shared
// state (origin/main, the unfamiliar repo) or read one session's history (agent-model) stay serial.
import { test } from './harness.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import kitTemp from '../project/.claude/kit-temp.cjs';
import { launcherAsync, mapPool } from '../scripts/ci-install-check.mjs';

kitTemp.sessionRoot();
const SRC = fileURLToPath(new URL('../scripts/ci-install-check.mjs', import.meta.url));
const UNIT_CHECK = fileURLToPath(new URL('../user/kit-tools/unit-check.mjs', import.meta.url));

// A stand-in kit-launch.cjs: echoes the session id, then by the command sleeps, quits unread, holds, or lets it run.
const FAKE_LAUNCH = [
	"const cmd = process.argv[2] || '';",
	"if (process.env.FAKE_QUIT_UNREAD === '1') process.exit(0);",
	"let raw = '';",
	"process.stdin.on('data', (b) => { raw += b; });",
	"process.stdin.on('end', () => {",
	'\tconst input = JSON.parse(raw);',
	"\tprocess.stderr.write(`sid=${input.session_id}\\n`);",
	"\tconst c = input.tool_input.command || '';",
	"\tif (c === 'sleep') setTimeout(() => process.exit(0), 4000);",
	"\telse if (c === 'never') { process.stderr.write('Never by a tool: held\\n'); process.exit(2); }",
	'\telse process.exit(0);',
	'});',
].join('\n') + '\n';

// A throwaway home whose settings.json wires the stand-in launcher the way install user wires kit-launch.cjs.
function fakeHome({ quitUnread = false } = {}) {
	const root = kitTemp.makeTemp('ici-pool-');
	const home = path.join(root, 'home');
	const proj = path.join(root, 'proj');
	fs.mkdirSync(path.join(home, 'kit-tools'), { recursive: true });
	fs.mkdirSync(proj, { recursive: true });
	const script = path.join(home, 'kit-tools', 'kit-launch.cjs');
	fs.writeFileSync(script, FAKE_LAUNCH);
	const posix = (p) => p.split(path.sep).join('/');
	const command = `${quitUnread ? 'FAKE_QUIT_UNREAD=1 ' : ''}"${posix(process.execPath)}" "${posix(script)}"`;
	fs.writeFileSync(path.join(home, 'settings.json'), JSON.stringify({ hooks: { PreToolUse: [{ hooks: [{ type: 'command', command }] }] } }));
	const transcript = path.join(root, 'transcript.jsonl');
	fs.writeFileSync(transcript, '');
	return { root, home, proj, transcript };
}

// why: catches a pool that overruns its limit, drops an item, or returns results out of input order
test('mapPool runs every item, at most limit at once, and returns results in input order', async () => {
	let active = 0;
	let peak = 0;
	const items = Array.from({ length: 11 }, (_, i) => i);
	const out = await mapPool(items, 4, async (n) => {
		active++;
		peak = Math.max(peak, active);
		await new Promise((r) => setTimeout(r, 5 + ((n * 7) % 13)));
		active--;
		return n * 10;
	});
	assert.deepEqual(out, items.map((n) => n * 10));
	assert.equal(peak, 4, `the pool ran ${peak} at once, not its limit of 4`);
	assert.deepEqual(await mapPool([], 4, async () => 1), []);
	let one = 0;
	let onePeak = 0;
	await mapPool([1, 2, 3], 1, async () => { one++; onePeak = Math.max(onePeak, one); await new Promise((r) => setTimeout(r, 2)); one--; });
	assert.equal(onePeak, 1, 'a limit of 1 runs one at a time');
});

// why: guards rule:outward-acts: each pooled launcher call is its own session, and a hold keeps its kind
test('launcherAsync gives each call its own session id and reads holds and runs as the sync launcher did', async () => {
	const { home, proj, transcript } = fakeHome();
	const call = launcherAsync(home, proj, transcript);
	assert.equal(typeof call, 'function');
	const [a, b] = await Promise.all([call('Bash', 'ok'), call('Bash', 'ok')]);
	const sid = (r) => (/sid=(\S+)/.exec(r.out) || [])[1];
	assert.ok(sid(a) && sid(b), `both calls name a session: ${a.out} | ${b.out}`);
	assert.notEqual(sid(a), sid(b), 'two calls share one session id');
	assert.deepEqual([a.held, a.kind], [false, 'runs']);
	const held = await call('Bash', 'never');
	assert.deepEqual([held.held, held.kind], [true, 'never']);
});

// why: guards the owner's rule never to lower a gate: a launcher past its time limit is an error, never a hold (NG #500)
test('launcherAsync turns a timed-out call into kind error with held false, never a hold', async () => {
	const { home, proj, transcript } = fakeHome();
	const call = launcherAsync(home, proj, transcript, { timeoutMs: 500 });
	const r = await call('Bash', 'sleep');
	assert.equal(r.held, false, 'a timeout is never a hold');
	assert.equal(r.kind, 'error', `a timeout is an error: ${JSON.stringify(r)}`);
	assert.equal(typeof r.out, 'string');
});

// why: guards the owner's rule never to lower a gate: a launcher that cannot start is an error, never a hold (NG #500)
test('launcherAsync turns a spawn error into kind error with held false, and a child that quits unread raises no EPIPE', async () => {
	const { home, proj, transcript, root } = fakeHome();
	const call = launcherAsync(home, proj, transcript);
	const r = await call('Bash', 'ok', { at: path.join(root, 'no-such-folder') });
	assert.deepEqual([r.held, r.kind], [false, 'error'], `a spawn error is an error: ${JSON.stringify(r)}`);
	// A launcher that exits before it reads a large call: the write fails with EPIPE, which must not throw.
	const q = fakeHome({ quitUnread: true });
	const quit = launcherAsync(q.home, q.proj, q.transcript);
	const big = await quit('Bash', '', { toolInput: { command: 'x'.repeat(4 * 1024 * 1024) } });
	assert.equal(big.held, false);
	assert.ok(['runs', 'error'].includes(big.kind), `a quit-unread call resolves: ${JSON.stringify({ ...big, out: big.out.slice(0, 200) })}`);
});

// why: guards the owner's rule never to lower a gate: origin/main, agent-model and the unfamiliar repo stay serial (NG #500)
test('ci-install-check pools only the read-only D2 loops and keeps the state probes serial', () => {
	const src = fs.readFileSync(SRC, 'utf8');
	assert.match(src, /process\.exitCode = await main\(process\.argv\.slice\(2\)\);/, 'main is awaited');
	assert.match(src, /const POOL = Math\.min\(4, os\.availableParallelism\(\)\);/, 'the pool is min(4, availableParallelism)');
	const d2 = src.slice(src.indexOf('// D2: the guards, as installed'), src.indexOf('// C4a $0 AGY parity smoke (0 new CI job'));
	assert.ok(d2.length > 0, 'the D2 block is found');
	assert.equal((d2.match(/mapPool\(/g) || []).length, 6, 'six read-only D2 loops run on the pool');
	const serial = d2.slice(d2.indexOf("update-ref', 'refs/remotes/origin/main', 'HEAD'"), d2.indexOf('const denyReasonOf'));
	assert.match(serial, /await call\('Bash', 'node --test'/, 'the origin/main probe is awaited alone');
	assert.match(serial, /await call\('Agent', ''/, 'the agent-model probe is awaited alone');
	assert.doesNotMatch(serial, /mapPool/, 'origin/main and agent-model never run on the pool');
	const strange = d2.slice(d2.indexOf('const strange = newRepo'));
	assert.doesNotMatch(strange, /mapPool|Promise\.all/, 'the unfamiliar repo probes never run on the pool');
	assert.equal((strange.match(/await call\(/g) || []).length, 2, 'the unfamiliar repo probes await each call in turn');
	assert.doesNotMatch(src.slice(src.indexOf('// C4a $0 AGY parity smoke (0 new CI job')), /mapPool/, 'the AGY smoke stays serial');
	// An error is never read as a pass in the read and pass lists.
	assert.match(d2, /r\.held \|\| r\.kind === 'error'/, 'the read list fails on an error');
	assert.match(d2, /if \(!r\.held && r\.kind !== 'error'\) continue;/, 'the pass list fails on an error');
	// NG #502: the harness-only hooks never ship. pin: 1
	for (const file of [SRC, UNIT_CHECK]) {
		const text = fs.readFileSync(file, 'utf8');
		assert.doesNotMatch(text, /KIT_TEST_BAD_SH|KIT_TEST_CORRUPT_ONLY_PATH/, `${path.basename(file)} ships no harness-only hook`); // pin: 1
	}
});
