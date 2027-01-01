// The test-scope hook and the load guard: a local test run reaches only the test files of the current fix, a run in a
// folder outside the repo needs no yes only when nothing it runs is inside the repo, and a busy machine starts no run.
import { test, timeLimit } from './harness.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { spawnSync } from 'node:child_process';
import kitTemp from '../project/.claude/kit-temp.cjs';

kitTemp.sessionRoot();
const require = createRequire(import.meta.url);
const HOOK = path.resolve('user/kit-hooks/test-scope.cjs');
const LOAD_GUARD = path.resolve('project/.claude/load-guard.cjs');
const SAFE_SPAWN = path.resolve('project/.claude/safe-spawn.cjs');
const TEST_RUN = path.resolve('scripts/test-run.mjs');
const hook = require(HOOK);

// A temp folder by its real name, so no short name or link sits in a path a command spells.
const tempDir = (prefix) => fs.realpathSync.native(kitTemp.makeTemp(prefix));
const slash = (p) => p.split(path.sep).join('/');
const write = (dir, rel, text) => {
	fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
	fs.writeFileSync(path.join(dir, rel), text);
};
const gitIn = (dir) => (...a) => spawnSync('git', ['-C', dir, '-c', 'user.name=t', '-c', 'user.email=t@t', ...a], { encoding: 'utf8' });
const commit = (g, message) => { g('add', '.'); g('commit', '-qm', message); };

// A feature branch with each kind of test file: unchanged (old), changed by an earlier commit and clean (first, second),
// changed earlier and edited again without a commit (third), changed by the last commit (last), and new (dirty1 to 3).
function fixRepo(baseFiles = {}) {
	const repo = tempDir('fix-scope-');
	const g = gitIn(repo);
	g('init', '-q', '-b', 'main');
	write(repo, 'tests/old.test.mjs', 'old\n');
	for (const [rel, text] of Object.entries(baseFiles)) write(repo, rel, text);
	commit(g, 'base');
	g('switch', '-qc', 'feat/x');
	for (const name of ['first', 'second', 'third']) write(repo, `tests/${name}.test.mjs`, `${name}\n`);
	commit(g, 'earlier');
	write(repo, 'tests/last.test.mjs', 'last\n');
	commit(g, 'last');
	write(repo, 'tests/third.test.mjs', 'third, edited\n');
	for (const name of ['dirty1', 'dirty2', 'dirty3']) write(repo, `tests/${name}.test.mjs`, `${name}\n`);
	return repo;
}

// The hook's answer as on the owner's machine (no CI), with the load guard off so a busy test machine changes nothing.
function ask(cwd, command, tool = 'Bash') {
	const saved = { CI: process.env.CI, KIT_LOAD_GUARD_OFF: process.env.KIT_LOAD_GUARD_OFF };
	process.env.CI = '';
	process.env.KIT_LOAD_GUARD_OFF = '1';
	try {
		return hook.check({ tool_name: tool, tool_input: { command }, cwd });
	} finally {
		for (const [k, v] of Object.entries(saved)) {
			if (v === undefined) delete process.env[k];
			else process.env[k] = v;
		}
	}
}
// "deny" only for the shape guard.cjs acts on: a deny that names what it holds (kitWhat).
function verdict(answer) {
	if (answer === null) return 'allow';
	return answer.kitWhat && answer.hookSpecificOutput?.permissionDecision === 'deny' ? 'deny' : `unread answer ${JSON.stringify(answer)}`;
}
// The verdict of every command, as one object, so a failure shows each wrong command at once.
const verdicts = (cwd, commands) => Object.fromEntries(commands.map((c) => [c, verdict(ask(cwd, c, /^(pwsh|powershell|cmd|\$node|Set-Location)\b/.test(c) ? 'PowerShell' : 'Bash'))]));
const all = (commands, value) => Object.fromEntries(commands.map((c) => [c, value]));

// A stand-in for the machine's load, preloaded into a child: os.cpus() counts the given busy percent whatever the wait,
// nvidia-smi answers the given readings (one line per GPU) and logs the folder it was started from, and the 3 s sample
// wait is cut short. Every other program starts as usual.
const FAKE_LOAD = `
const os = require('os');
const fs = require('fs');
const cp = require('child_process');
const cpus = os.cpus();
let samples = 0;
os.cpus = () => {
	samples++;
	const busy = Number(process.env.FAKE_CPU);
	return cpus.map(() => ({ model: 'x', speed: 1, times: { user: samples * busy * 10, nice: 0, sys: 0, idle: samples * (100 - busy) * 10, irq: 0 } }));
};
os.loadavg = () => [0, 0, 0];
const wait = global.setTimeout;
global.setTimeout = (fn, ms, ...rest) => wait(fn, ms === 3000 ? 10 : ms, ...rest);
function faked(file, args, opts) {
	const name = String(file).split(/[\\\\/]/).pop().toLowerCase().replace(/\\.exe$/, '');
	if (name === 'powershell' || name === 'ps') return { status: 0, text: 'busyproc\\n' };
	if (name !== 'nvidia-smi') return null;
	fs.appendFileSync(process.env.FAKE_LOG, JSON.stringify({ cwd: (opts && opts.cwd) || '' }) + '\\n');
	const gpu = process.env.FAKE_GPU;
	if (gpu === 'absent') return { status: null, text: '', error: Object.assign(new Error('spawn nvidia-smi ENOENT'), { code: 'ENOENT' }) };
	if (gpu === 'broken') return { status: 9, text: 'NVIDIA-SMI has failed because it could not communicate with the driver 99\\n' };
	const line = (Array.isArray(args) ? args : []).join(' ');
	const rows = gpu.split(',').map((n) => (line.includes('nounits') ? n : n + ' %'));
	if (!line.includes('noheader')) rows.unshift('utilization.gpu [%]');
	return { status: 0, text: rows.join('\\n') + '\\n' };
}
const shaped = (text, opts) => (opts && opts.encoding ? text : Buffer.from(text));
const spawnSync = cp.spawnSync;
cp.spawnSync = (file, args, opts) => {
	const f = faked(file, args, opts);
	return f ? { status: f.status, signal: null, error: f.error, stdout: shaped(f.text, opts), stderr: shaped('', opts) } : spawnSync(file, args, opts);
};
const execFileSync = cp.execFileSync;
cp.execFileSync = (file, args, opts) => {
	const f = faked(file, args, opts);
	if (!f) return execFileSync(file, args, opts);
	if (f.error) throw f.error;
	if (f.status !== 0) throw Object.assign(new Error('nvidia-smi failed'), { status: f.status });
	return shaped(f.text, opts);
};
require('module').syncBuiltinESMExports();
`;

// A machine with the given load: run(args, extra) starts node with the stand-in, off CI and with the load guard on.
function machine() {
	const dir = tempDir('fake-load-');
	const fake = path.join(dir, 'fake-load.cjs');
	const log = path.join(dir, 'nvidia.log');
	fs.writeFileSync(fake, FAKE_LOAD);
	const run = (args, { cpu = 0, gpu = '0', env = {}, cwd = dir } = {}) => {
		fs.rmSync(log, { force: true });
		const full = { ...process.env, CI: '', FAKE_CPU: String(cpu), FAKE_GPU: gpu, FAKE_LOG: log, NODE_OPTIONS: `--require "${slash(fake)}"` };
		delete full.KIT_LOAD_GUARD_OFF;
		for (const k of Object.keys(full)) if (k.startsWith('LOAD_GUARD_')) delete full[k];
		delete full.NODE_TEST_CONTEXT;
		const r = spawnSync(process.execPath, args, { cwd, encoding: 'utf8', env: { ...full, ...env }, timeout: 60000 });
		const asked = fs.existsSync(log) ? fs.readFileSync(log, 'utf8').trim().split('\n').map((l) => JSON.parse(l)) : [];
		return { status: r.status, stdout: r.stdout, text: `${r.stdout}${r.stderr}`, asked };
	};
	return { dir, run };
}

// why: guards the owner's rule that CI runs the whole suite: ten spellings ran a wide set locally with no yes (K355).
test('K355 bypass: ten spellings of a whole-suite or over-cap run wait for the owner', () => {
	const repo = fixRepo();
	const bypasses = [
		'eval "node --test"',
		'echo "$(node --test)"',
		'echo `node --test`',
		'timeout 600 node --test',
		'cmd /c "node --test"',
		'pwsh -c "npm test"',
		'if true; then node --test; fi',
		'find tests -name "*.test.mjs" -exec node --test {} +',
		'pnpm dlx vitest run',
		'node --test tests/dirty1.test.mjs && node --test tests/dirty2.test.mjs && node --test tests/dirty3.test.mjs',
	];
	assert.deepEqual(verdicts(repo, bypasses), all(bypasses, 'deny'));
	// Text that names a run, and a wrapped run of one file of the fix, are no wide run.
	const harmless = ['git status', 'echo "run node --test after the push"', "echo '$(node --test)'", 'git commit -m "node --test spelling"',
		'grep -n "npm test" README.md', 'find tests -name "*.test.mjs"', 'cmd /c dir', 'pwsh -c "Get-ChildItem tests"', 'pnpm dlx prettier --check .',
		'if true; then git status; fi', 'timeout 600 node --test tests/dirty1.test.mjs'];
	assert.deepEqual(verdicts(repo, harmless), all(harmless, 'allow'));
});

// why: guards the owner's rule to run only the changed test per fix: a long branch let 22 files through (K355).
test('K355 repeat: per-fix scope holds at most 2 test files of the current fix, the same on every call', () => {
	const repo = fixRepo();
	const allowed = [
		'node --test tests/dirty1.test.mjs',
		'node --test tests/dirty1.test.mjs tests/dirty2.test.mjs',
		'node --test tests/last.test.mjs',
		'node --test tests/third.test.mjs',
		'node --test --test-name-pattern="one row" tests/first.test.mjs',
		// A file outside the fix runs as one named test, so a red in CI is reproduced with no ask.
		'node --test --test-name-pattern=one tests/old.test.mjs',
	];
	const held = [
		'node --test tests/dirty1.test.mjs tests/dirty2.test.mjs tests/dirty3.test.mjs',
		'node --test tests/first.test.mjs',
		'node --test tests/dirty1.test.mjs tests/first.test.mjs',
		'node --test --test-name-pattern=one tests/first.test.mjs tests/second.test.mjs',
		'node --test tests/old.test.mjs',
		'node --test tests/dirty*.test.mjs',
		'node --test --test-name-pattern=one',
	];
	const expected = { ...all(allowed, 'allow'), ...all(held, 'deny') };
	assert.deepEqual(verdicts(repo, [...allowed, ...held]), expected, 'first call');
	assert.deepEqual(verdicts(repo, [...allowed, ...held]), expected, 'second call');
	const three = held[0];
	assert.deepEqual(ask(repo, three), ask(repo, three), 'the same held call gets the same answer');
});

// why: guards the owner's cost guard: a run the hook cannot resolve gets no pass as harmless or outside (K355).
test('K355 fail-closed: a run through a variable program or a path that cannot be resolved is held', () => {
	const repo = fixRepo();
	const outside = tempDir('fix-outside-');
	write(outside, 'probe.test.mjs', 'p\n');
	const gone = tempDir('fix-gone-');
	fs.symlinkSync(gone, path.join(outside, 'dangling'), 'junction');
	fs.rmSync(gone, { recursive: true, force: true });
	const held = [
		'N=node; $N --test',
		'${NODE:-node} --test',
		'$node = "node"; & $node --test',
		`cd "${slash(outside)}" && node --test missing.test.mjs`,
		`cd "${slash(outside)}" && node --test dangling/x.test.mjs`,
		'cd "$SCRATCH" && node --test probe.test.mjs',
	];
	assert.deepEqual(verdicts(repo, held), all(held, 'deny'));
	const harmless = ['N=git; $N status', '$HOME/bin/tool --help', '$EDITOR notes.txt'];
	assert.deepEqual(verdicts(repo, harmless), all(harmless, 'allow'));
});

// why: guards the owner's pick to fold the scratch-folder hold into this build, with no door into the repo (K414).
test('K414: a run is outside scratch only when its folder and every target resolve outside the repo', () => {
	const repo = fixRepo();
	const outside = tempDir('scratch-');
	write(outside, 'probe.test.mjs', 'p\n');
	write(outside, 'more.test.mjs', 'm\n');
	// A link outside that points into the repo (a junction on Windows).
	fs.symlinkSync(path.join(repo, 'tests'), path.join(outside, 'into'), 'junction');
	const o = slash(outside);
	const r = slash(repo);
	const scratch = [
		`cd "${o}" && node --test probe.test.mjs`,
		`cd "${o}" && node --test probe.test.mjs more.test.mjs`,
		`Set-Location "${o}"; node --test probe.test.mjs`,
	];
	assert.deepEqual(verdicts(repo, scratch), all(scratch, 'allow'));
	const held = [
		`cd "${o}" && node --test "${r}/tests/old.test.mjs"`,
		`cd "${o}" && node --test into/old.test.mjs`,
		`cd "${o}/into" && node --test old.test.mjs`,
		`cd "${o}" && node --test probe.test.mjs into/old.test.mjs`,
		`cd "${o}" && node --test into/`,
		`node --test "${o}/probe.test.mjs"`,
		`cd "${o}" && node --test`,
		`cd "${o}" && node --test probe.test.mjs && cd "${r}" && node --test tests/old.test.mjs`,
	];
	assert.deepEqual(verdicts(repo, held), all(held, 'deny'));
});

// why: guards the owner's approved list add: a verify run in a release-tag clone asked three times (K264).
test('K264: a verify run in a clone at a release tag needs no yes, from the project or from the clone', () => {
	const release = tempDir('release-src-');
	const s = gitIn(release);
	s('init', '-q', '-b', 'main');
	for (const name of ['a', 'b', 'c']) write(release, `tests/${name}.test.mjs`, `${name}\n`);
	commit(s, 'release');
	s('tag', 'v1.0.0');
	const clone = path.join(tempDir('release-copy-'), 'clone');
	spawnSync('git', ['clone', '-q', release, clone], { encoding: 'utf8' });
	gitIn(clone)('checkout', '-q', '--detach', 'v1.0.0');
	const project = fixRepo();
	const run = 'node --test --test-concurrency=4 --test-reporter=spec --test-reporter-destination=../named-tests.txt tests/a.test.mjs tests/b.test.mjs tests/c.test.mjs';
	const fromProject = [`cd "${slash(clone)}" && ${run}`, `Set-Location "${slash(clone)}"; ${run}`];
	assert.deepEqual(verdicts(project, fromProject), all(fromProject, 'allow'), 'the folder change is in the same command');
	// The 2-file cap is for a fix on a branch, not for a verify run on the tag.
	assert.deepEqual(verdicts(clone, [run]), all([run], 'allow'), 'from inside the clone');
	const reachingBack = `cd "${slash(clone)}" && node --test "${slash(project)}/tests/old.test.mjs"`;
	assert.deepEqual(verdicts(project, [reachingBack]), all([reachingBack], 'deny'), 'a target back in the project');
});

// why: guards the owner's machine load rule: hold above 40% CPU or at 50% GPU or more (K291).
test('K291: the load guard holds above 40% CPU or at 50% GPU or more, and passes a machine with no GPU', () => {
	const m = machine();
	const cases = {
		'cpu 10, gpu 49': { cpu: 10, gpu: '49', held: null },
		'cpu 40, gpu 0': { cpu: 40, gpu: '0', held: null },
		'cpu 41, gpu 0': { cpu: 41, gpu: '0', held: /CPU/ },
		'cpu 10, gpu 50': { cpu: 10, gpu: '50', held: /GPU/ },
		'the second of two GPUs busy': { cpu: 10, gpu: '10,80', held: /GPU/ },
		'no nvidia-smi': { cpu: 10, gpu: 'absent', held: null },
		'nvidia-smi fails': { cpu: 10, gpu: 'broken', held: null },
		'no GPU does not hide a busy CPU': { cpu: 90, gpu: 'absent', held: /CPU/ },
		'KIT_LOAD_GUARD_OFF=1': { cpu: 90, gpu: '90', env: { KIT_LOAD_GUARD_OFF: '1' }, held: null },
	};
	for (const [name, c] of Object.entries(cases)) {
		const r = m.run([LOAD_GUARD], c);
		assert.equal(r.status, c.held ? 1 : 0, `${name}: exit ${r.status}, ${r.text}`);
		if (c.held) assert.match(r.text, c.held, name);
	}
	const forced = m.run([LOAD_GUARD, '--force'], { cpu: 90, gpu: '90' });
	assert.equal(forced.status, 0, `--force: ${forced.text}`);
	const asked = m.run([LOAD_GUARD], { cpu: 10, gpu: '0' }).asked;
	assert.ok(asked.length > 0, 'the guard never asked nvidia-smi');
	// The safe launch: from the folder node is in, so no program left in a project runs in its place.
	assert.deepEqual([...new Set(asked.map((a) => a.cwd))], [path.dirname(process.execPath)]);
});

// why: guards the owner's machine load rule on the guarded test runner, which a hook cannot see inside (K291).
test('K291: test-run starts no test on a busy machine, unless the guard is off, in CI or only picking', () => {
	const m = machine();
	const dir = tempDir('run-load-');
	gitIn(dir)('init', '-q', '-b', 'main');
	const mark = path.join(dir, 'ran.txt');
	write(dir, 'tests/mark.test.mjs', `import { test } from 'node:test';\nimport fs from 'node:fs';\ntest('mark', () => fs.writeFileSync(${JSON.stringify(mark)}, 'x'));\n`);
	const go = (load, args = ['tests/mark.test.mjs']) => {
		fs.rmSync(mark, { force: true });
		const r = m.run([TEST_RUN, '--shards', '1', ...args], { cwd: dir, ...load });
		return { ...r, ran: fs.existsSync(mark) };
	};
	for (const [name, load, shown] of [['GPU busy', { cpu: 5, gpu: '90' }, /GPU/], ['CPU busy', { cpu: 90, gpu: '0' }, /CPU/]]) {
		const r = go(load);
		assert.notEqual(r.status, 0, `${name}: ${r.text}`);
		assert.equal(r.ran, false, `${name}: the test ran`);
		assert.match(r.text, shown, name);
	}
	for (const [name, load] of [['quiet', { cpu: 5, gpu: '0' }], ['guard off', { cpu: 90, gpu: '90', env: { KIT_LOAD_GUARD_OFF: '1' } }], ['CI', { cpu: 90, gpu: '90', env: { CI: 'true' } }]]) {
		const r = go(load);
		assert.equal(r.status, 0, `${name}: ${r.text}`);
		assert.equal(r.ran, true, `${name}: the test did not run`);
	}
	const pick = go({ cpu: 90, gpu: '90' }, ['--changed', '--pick']);
	assert.equal(pick.status, 0, `--pick runs no test, so it is never held: ${pick.text}`);
	assert.deepEqual(pick.asked, [], '--pick samples no load');
});

// why: guards the owner's machine load rule on every local test run the hook reads (K291).
test('K291: the test-scope hook holds an allowed local run while the machine is busy', () => {
	const m = machine();
	// The load guard sits where an installed project has it.
	const repo = fixRepo({ '.claude/load-guard.cjs': fs.readFileSync(LOAD_GUARD, 'utf8'), '.claude/safe-spawn.cjs': fs.readFileSync(SAFE_SPAWN, 'utf8') });
	const caller = path.join(m.dir, 'call-hook.cjs');
	fs.writeFileSync(caller, 'process.stdout.write(JSON.stringify(require(process.argv[2]).check(JSON.parse(process.argv[3]))));\n');
	const go = (command, load) => {
		const input = { tool_name: 'Bash', tool_input: { command }, cwd: repo };
		const r = m.run([caller, HOOK, JSON.stringify(input)], { cwd: repo, ...load, env: { CLAUDE_PROJECT_DIR: repo, ...load.env } });
		assert.equal(r.status, 0, `the hook call failed: ${r.text}`);
		return { answer: JSON.parse(r.stdout), asked: r.asked };
	};
	const one = 'node --test tests/dirty1.test.mjs';
	for (const [name, load, shown] of [['GPU busy', { cpu: 5, gpu: '90' }, /GPU/], ['CPU busy', { cpu: 90, gpu: '0' }, /CPU/]]) {
		const { answer } = go(one, load);
		assert.equal(verdict(answer), 'deny', name);
		assert.match(answer.hookSpecificOutput.permissionDecisionReason, shown, name);
	}
	for (const [name, load] of [['quiet', { cpu: 5, gpu: '0' }], ['guard off', { cpu: 90, gpu: '90', env: { KIT_LOAD_GUARD_OFF: '1' } }], ['CI', { cpu: 90, gpu: '90', env: { CI: 'true' } }]]) {
		assert.equal(go(one, load).answer, null, name);
	}
	for (const command of ['git status', 'node scripts/test-run.mjs --changed --pick']) {
		const r = go(command, { cpu: 90, gpu: '90' });
		assert.equal(r.answer, null, command);
		assert.deepEqual(r.asked, [], `${command}: no load is sampled for a call that runs no test`);
	}
});

// A fresh repo that holds the load guard where an installed project has it, and a way to call the hook on a machine with a
// given load. The cache the hook keeps sits in the repo's git folder.
function loadRig(guardText = fs.readFileSync(LOAD_GUARD, 'utf8')) {
	const m = machine();
	const repo = fixRepo({ '.claude/load-guard.cjs': guardText, '.claude/safe-spawn.cjs': fs.readFileSync(SAFE_SPAWN, 'utf8') });
	const caller = path.join(m.dir, 'call-hook.cjs');
	fs.writeFileSync(caller, 'process.stdout.write(JSON.stringify(require(process.argv[2]).check(JSON.parse(process.argv[3]))));\n');
	const cache = path.join(repo, '.git', 'kit-load-cache.json');
	const go = (load, { env = {} } = {}) => {
		const input = { tool_name: 'Bash', tool_input: { command: 'node --test tests/dirty1.test.mjs' }, cwd: repo };
		const r = m.run([caller, HOOK, JSON.stringify(input)], { cwd: repo, ...load, env: { CLAUDE_PROJECT_DIR: repo, ...env } });
		assert.equal(r.status, 0, `the hook call failed: ${r.text}`);
		return { answer: JSON.parse(r.stdout), asked: r.asked };
	};
	const put = (text) => fs.writeFileSync(cache, text);
	return { m, repo, cache, go, put };
}
const QUIET = { cpu: 5, gpu: '0' };
const BUSY = { cpu: 90, gpu: '0' };
const stamp = (ts) => JSON.stringify({ ts });

// why: guards the owner's machine load rule: a cache never hides a busy machine and never stores one (K291).
test('K291 cache: a busy result is never cached, and an owner limit still holds over a warm cache', () => {
	const { cache, go } = loadRig();
	assert.equal(verdict(go(BUSY).answer), 'deny');
	assert.equal(fs.existsSync(cache), false, 'a busy result was cached');
	assert.equal(go(QUIET).answer, null);
	assert.equal(fs.existsSync(cache), true, 'a quiet result was not cached');
	const warm = fs.readFileSync(cache, 'utf8');
	// Any LOAD_GUARD_* variable skips the cache both ways, so the owner's limit is read fresh and holds.
	const held = go(QUIET, { env: { LOAD_GUARD_MAX: '-1' } });
	assert.equal(verdict(held.answer), 'deny');
	assert.match(held.answer.hookSpecificOutput.permissionDecisionReason, /CPU is \d+% busy \(limit -1%\)/);
	assert.ok(held.asked.length > 0, 'the guard was not asked');
	assert.equal(fs.readFileSync(cache, 'utf8'), warm, 'a run with a LOAD_GUARD_* variable rewrote the cache');
	const other = go(BUSY, { env: { LOAD_GUARD_GPU_MAX: '90' } });
	assert.equal(verdict(other.answer), 'deny', 'LOAD_GUARD_GPU_MAX did not bypass the cache');
});

// why: guards the owner's machine load rule: a cache older than 5 s is no reading (K291).
// planted: {"file":"user/kit-hooks/test-scope.cjs","was":"return age >= 0 && age <= LOAD_CACHE_TTL_MS;","to":"return age >= 0;"}
test('K291 cache: a cache older than 5 seconds misses, so a busy machine is held', () => {
	const { cache, put, go } = loadRig();
	const staleTs = Date.now() - 6000;
	put(stamp(staleTs));
	const stale = go(BUSY);
	assert.equal(verdict(stale.answer), 'deny');
	assert.ok(stale.asked.length > 0, 'a stale cache was trusted');
	assert.equal(JSON.parse(fs.readFileSync(cache, 'utf8')).ts, staleTs, 'a busy run rewrote the cache');
	// A quiet run past 5 s asks again and renews the stamp.
	const renewed = go(QUIET);
	assert.equal(renewed.answer, null);
	assert.ok(renewed.asked.length > 0);
	assert.ok(Date.now() - JSON.parse(fs.readFileSync(cache, 'utf8')).ts < timeLimit(5000), 'a quiet run did not renew the stamp');
});

// why: guards the owner's machine load rule: a stamp from the future is no reading (K291).
// planted: {"file":"user/kit-hooks/test-scope.cjs","was":"return age >= 0 && age <= LOAD_CACHE_TTL_MS;","to":"return age <= LOAD_CACHE_TTL_MS;"}
test('K291 cache: a stamp from the future is rejected', () => {
	const { put, go } = loadRig();
	for (const skew of [1000, 60000, 3600000]) {
		put(stamp(Date.now() + skew));
		const r = go(BUSY);
		assert.equal(verdict(r.answer), 'deny', `skew +${skew} ms was trusted`);
		assert.ok(r.asked.length > 0, `skew +${skew} ms skipped the guard`);
	}
});

// why: guards the owner's machine load rule: a damaged or oversized cache is no reading (K291).
// planted: {"file":"user/kit-hooks/test-scope.cjs","was":"if (text.length > LOAD_CACHE_MAX_BYTES || !/^[\\x00-\\x7f]*$/.test(text)) return false;","to":"if (false) return false;"}
test('K291 cache: a corrupt, oversized, non-ASCII or wrongly shaped cache is rejected', () => {
	const { put, go } = loadRig();
	const fresh = () => Date.now();
	const bad = [
		['not json', () => 'not json'],
		['empty', () => ''],
		['truncated', () => `{"ts":${fresh()}`],
		['no ts', () => '{"at":1}'],
		['ts as text', () => `{"ts":"${fresh()}"}`],
		['ts not finite', () => '{"ts":null}'],
		['over 512 bytes', () => JSON.stringify({ ts: fresh(), pad: 'x'.repeat(600) })],
		['non-ASCII', () => JSON.stringify({ ts: fresh(), note: '\u00e9' })],
		['an array', () => `[${fresh()}]`],
	];
	for (const [name, make] of bad) {
		put(make());
		const r = go(BUSY);
		assert.equal(verdict(r.answer), 'deny', `${name}: a bad cache was trusted`);
		assert.ok(r.asked.length > 0, `${name}: the guard was skipped`);
	}
});

// why: guards the owner's machine load rule: only a plain file is read or written, never a link or folder (K291).
// planted: {"file":"user/kit-hooks/test-scope.cjs","was":"if (!st || st.isSymbolicLink() || !st.isFile() || st.size > LOAD_CACHE_MAX_BYTES) return false;","to":"if (!st) return false; if (st.isDirectory()) return true;"}
test('K291 cache: a folder or a link in the cache path is neither read nor written through', () => {
	const { repo, cache, go } = loadRig();
	// A folder: not read (a busy machine is held), and a quiet run still passes without a throw.
	fs.mkdirSync(cache);
	assert.equal(verdict(go(BUSY).answer), 'deny', 'a folder was read as a cache');
	assert.equal(go(QUIET).answer, null);
	assert.ok(fs.statSync(cache).isDirectory(), 'the folder was replaced');
	fs.rmSync(cache, { recursive: true, force: true });
	// A link to a fresh stamp: not read, and a quiet run does not write through it.
	const target = path.join(repo, 'elsewhere.json');
	const fresh = stamp(Date.now());
	fs.writeFileSync(target, fresh);
	let linked = true;
	try { fs.symlinkSync(target, cache, 'file'); } catch { linked = false; }
	if (linked) {
		const r = go(BUSY);
		assert.equal(verdict(r.answer), 'deny', 'a link was read as a cache');
		assert.ok(r.asked.length > 0);
		assert.equal(go(QUIET).answer, null);
		assert.equal(fs.readFileSync(target, 'utf8'), fresh, 'a quiet run wrote through the link');
	}
});

// why: guards the owner's machine load rule: a quiet reading holds for 5 s, and a busy turn after it waits for expiry (K291).
test('K291 cache: a quiet run is reused for 5 seconds, then a busy machine is held again', () => {
	const { cache, put, go } = loadRig();
	assert.equal(go(QUIET).answer, null);
	// Quiet, then busy within 5 s: the cached quiet reading answers, and the guard is not started.
	const hit = go(BUSY);
	assert.equal(hit.answer, null, 'a warm cache did not answer');
	assert.deepEqual(hit.asked, [], 'the guard started on a cache hit');
	// The same stamp aged past 5 s no longer answers.
	const ts = JSON.parse(fs.readFileSync(cache, 'utf8')).ts;
	put(stamp(ts - 6000));
	const late = go(BUSY);
	assert.equal(verdict(late.answer), 'deny', 'a stamp past 5 s still answered');
	assert.ok(late.asked.length > 0);
});

// why: guards the owner's speed rule: the hook samples 250 ms, not 3 s, and writes a small ASCII stamp (K291).
test('K291 cache: the hook starts the guard with --sample-ms 250 and writes a small ASCII stamp', () => {
	// A stand-in guard records how it was started, so the sample window is read from the real call.
	const stub = "require('fs').appendFileSync(process.env.STUB_LOG, JSON.stringify(process.argv.slice(2)) + '\\n');\n";
	const { m, cache, go } = loadRig(stub);
	const log = path.join(m.dir, 'stub.log');
	const env = { STUB_LOG: log };
	const before = Date.now();
	assert.equal(go(QUIET, { env }).answer, null);
	const calls = fs.readFileSync(log, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
	assert.equal(calls.length, 1);
	assert.deepEqual(calls[0], ['--sample-ms', '250']);
	const text = fs.readFileSync(cache, 'utf8');
	assert.ok(text.length <= 512 && /^[\x20-\x7e\r\n]*$/.test(text), `the stamp is not small ASCII: ${text}`);
	const { ts } = JSON.parse(text);
	assert.ok(Number.isFinite(ts) && ts >= before - 1000 && ts <= Date.now() + 1000, `the stamp is not now: ${ts}`);
	// The second quiet run within 5 s starts no guard at all.
	assert.equal(go(QUIET, { env }).answer, null);
	assert.equal(fs.readFileSync(log, 'utf8').trim().split('\n').length, 1, 'a cache hit started the guard');
});

// why: catches a whole-suite run hidden in an encoded PowerShell command passing with no yes.
test('F1: an encoded PowerShell command that runs the whole suite is held', () => {
	const repo = fixRepo();
	const encoded = Buffer.from('node --test', 'utf16le').toString('base64');
	const held = [
		`powershell -NoProfile -EncodedCommand ${encoded}`,
		`pwsh -enc ${encoded}`,
		`powershell -ec ${encoded}`,
		`powershell -NoProfile -en ${encoded}`,
		`powershell -NoProfile -enco ${encoded}`,
		`pwsh /enc ${encoded}`,
	];
	assert.deepEqual(verdicts(repo, held), all(held, 'deny'));
});

// why: catches a whole-suite run passing because the cmd switch is glued to its quoted command.
test('F2: a cmd switch glued to its quoted command is still read', () => {
	const repo = fixRepo();
	const held = ['cmd /c"node --test"', 'cmd /k"node --test"'];
	const harmless = ['cmd /c"echo ok"'];
	assert.deepEqual(verdicts(repo, [...held, ...harmless]), { ...all(held, 'deny'), ...all(harmless, 'allow') });
});

// why: catches a whole-suite run passing because a package manager's exec verb starts node.
test('F3: node --test started through a package manager exec verb is held', () => {
	const repo = fixRepo();
	const held = [
		'pnpm dlx node --test',
		'pnpm exec node --test',
		'npm exec node --test',
		'yarn exec node --test',
		'npm exec node -- --test',
		'bun x node --test',
	];
	const harmless = ['npm exec node -- -e "console.log(1)"'];
	assert.deepEqual(verdicts(repo, [...held, ...harmless]), { ...all(held, 'deny'), ...all(harmless, 'allow') });
});

// why: catches a whole-suite run passing because an exported variable holds it for eval.
test('F4: eval of an exported variable that holds a test run is held', () => {
	const repo = fixRepo();
	const held = ['export CMD="node --test"; eval "$CMD"'];
	const harmless = ['$EDITOR notes.txt', 'N=git; $N status'];
	assert.deepEqual(verdicts(repo, [...held, ...harmless]), { ...all(held, 'deny'), ...all(harmless, 'allow') });
});

// why: catches a shell running text a substitution prints, which the hook cannot read.
test('F5: eval or a shell -c of an unresolved substitution is held', () => {
	const repo = fixRepo();
	const held = ['eval "$(echo node --test)"', 'bash -c "$(echo node --test)"', 'eval "`echo node --test`"'];
	assert.deepEqual(verdicts(repo, held), all(held, 'deny'));
});

// why: catches a whole-suite run passing because a Windows cmd variable spells the program.
test('F6: a run through a cmd variable, expanded or unresolved, is held', () => {
	const repo = fixRepo();
	const held = [
		'set CMD=node --test&& cmd /c %CMD%',
		'cmd /v:on /c "set CMD=node --test&& !CMD!"',
		'cmd /c "set CMD=node --test&& call %CMD%"',
		'cmd /c %UNSET_RUNNER%',
	];
	assert.deepEqual(verdicts(repo, held), all(held, 'deny'));
});

// why: catches a whole-suite run passing because inline node code starts the test runner.
test('F7: inline node code that starts a test runner is held', () => {
	const repo = fixRepo();
	const held = [
		'node -e "require(\'node:child_process\').spawnSync(process.execPath,[\'--test\'],{stdio:\'inherit\'})"',
		'node --eval "require(\'child_process\').execSync(\'node --test\')"',
		'node -e "require(\'child_process\').execSync(\'npm test\')"',
		'node -e "require(\'child_process\').execSync(\'pnpm test\')"',
	];
	const harmless = ['node -e "console.log(1)"'];
	assert.deepEqual(verdicts(repo, [...held, ...harmless]), { ...all(held, 'deny'), ...all(harmless, 'allow') });
});

// why: catches test files run as plain node scripts slipping past the per-fix scope and cap.
test('F8: a test file run by node without --test counts against the fix scope and cap', () => {
	const repo = fixRepo();
	const held = [
		'node tests/old.test.mjs',
		'node tests/dirty1.test.mjs; node tests/dirty2.test.mjs; node tests/dirty3.test.mjs',
		'node --test-reporter spec tests/old.test.mjs',
		'node --redirect-warnings nul tests/old.test.mjs',
		'node -r tests/old.test.mjs',
	];
	const harmless = ['node tests/dirty1.test.mjs', 'node scripts/helper.js', 'node -r tests/dirty1.test.mjs'];
	assert.deepEqual(verdicts(repo, [...held, ...harmless]), { ...all(held, 'deny'), ...all(harmless, 'allow') });
});

// why: catches any tag made locally opening the whole suite as if it were a release.
test('F9: a detached HEAD on a tag no remote holds is no verify run', () => {
	const detached = (dir, tag) => {
		const g = gitIn(dir);
		g('tag', tag);
		g('checkout', '-q', '--detach', tag);
		assert.notEqual(g('symbolic-ref', '-q', 'HEAD').status, 0, `${tag}: HEAD is not detached`);
		assert.equal(g('describe', '--exact-match', '--tags', 'HEAD').stdout.trim(), tag, `${tag}: HEAD is not on the tag`);
		return dir;
	};
	const source = () => {
		const dir = tempDir('local-tag-');
		const g = gitIn(dir);
		g('init', '-q', '-b', 'main');
		write(dir, 'tests/a.test.mjs', 'a\n');
		commit(g, 'base');
		return dir;
	};
	// A clone whose origin never had the tag: it is made only after the clone.
	const clone = path.join(tempDir('local-tag-copy-'), 'clone');
	spawnSync('git', ['clone', '-q', source(), clone], { encoding: 'utf8' });
	const cases = {
		'no remote, a version tag': detached(source(), 'v1.0.0'),
		'no remote, another tag': detached(source(), 'not-a-release'),
		'a tag origin does not hold': detached(clone, 'v9.9.9'),
	};
	const got = Object.fromEntries(Object.entries(cases).map(([name, dir]) => [name, verdict(ask(dir, 'node --test'))]));
	assert.deepEqual(got, {
		'no remote, a version tag': 'allow',
		'no remote, another tag': 'deny',
		'a tag origin does not hold': 'deny',
	});
});

// why: catches an output file after a redirection being counted as a second test file.
test('F13: a redirection target is not read as a test file', () => {
	const repo = fixRepo();
	const harmless = ['node --test tests/dirty1.test.mjs > out.txt'];
	assert.deepEqual(verdicts(repo, harmless), all(harmless, 'allow'));
});

// why: guards rule:ci-gate (trailing flags, subshell cd, escaped quotes, variable flags, node --run, npm it, and outside cwd escapes)
test('test-scope blocks trailing -p, subshell cd, escaped quotes, variable flags, node --run test, npm it, and outside cwd reaching the repo', () => {
	const repo = fixRepo();
	const outside = tempDir('s15-out-');
	write(outside, 'probe.test.mjs', 'probe\n');
	const r = slash(repo);
	const o = slash(outside);
	const held = [
		'node tests/old.test.mjs -p x',
		'node scripts/test-run.mjs -p',
		`(cd "${o}"); node --test "${o}/probe.test.mjs"`,
		`(cd "${o}" && echo ok) && node --test "${o}/probe.test.mjs"`,
		'echo \\" && node --test',
		'echo "a\\\\" && node --test',
		'F=--test; node $F',
		'node $UNSET_FLAG',
		'node --run test',
		'node --run=test:unit',
		'npm it',
		'npm cit',
		'npm install-test',
	];
	assert.deepEqual(verdicts(repo, held), all(held, 'deny'));
	const harmless = ['node scripts/helper.js -p out', 'node scripts/helper.js "$MSG"'];
	assert.deepEqual(verdicts(repo, harmless), all(harmless, 'allow'));
	assert.equal(verdict(ask(outside, `cd "${r}" && npm test`)), 'deny', 'outside cwd cd into repo npm test');
	assert.equal(verdict(ask(outside, `node --test "${r}/tests/old.test.mjs"`)), 'deny', 'outside cwd targeting repo test');
});

// why: guards rule:ci-gate (outside scratch imports and hard links, moved or partial release tags, and nested branch repos)
test('test-scope blocks outside scratch importing or hard-linking repo tests, moved tags, and nested branch repos inside a tag clone', () => {
	const repo = fixRepo();
	const r = slash(repo);
	const outDir = tempDir('s16-out-');
	const o = slash(outDir);
	write(outDir, 'abs-imp.test.mjs', `import '${r}/tests/old.test.mjs';\n`);
	const relToRepo = slash(path.relative(outDir, path.join(repo, 'tests', 'old.test.mjs')));
	write(outDir, 'rel-imp.test.mjs', `const t = require('${relToRepo}');\n`);
	fs.linkSync(path.join(repo, 'tests', 'old.test.mjs'), path.join(outDir, 'hard.test.mjs'));
	write(outDir, 'clean.test.mjs', 'import { test } from "node:test";\ntest("c", () => {});\n');
	assert.equal(verdict(ask(repo, `cd "${o}" && node --test clean.test.mjs`)), 'allow', 'control: clean outside scratch test passes');
	for (const f of ['abs-imp.test.mjs', 'rel-imp.test.mjs', 'hard.test.mjs']) {
		assert.equal(verdict(ask(repo, `cd "${o}" && node --test ${f}`)), 'deny', `outside scratch ${f} reaches repo test`);
	}

	// Moved tag & partial remote tag: annotated tag moved past origin/remote or second remote lacking tag.
	const origin = tempDir('s16-origin-');
	const go = gitIn(origin);
	go('init', '-q', '-b', 'main');
	write(origin, 'tests/a.test.mjs', 'a\n');
	commit(go, 'v1');
	go('tag', '-a', 'v1.0.0', '-m', 'release');
	const localUp = path.join(tempDir('s16-up-'), 'up');
	assert.equal(spawnSync('git', ['clone', '-q', origin, localUp], { encoding: 'utf8' }).status, 0);
	const gl = gitIn(localUp);
	write(localUp, 'tests/b.test.mjs', 'b\n');
	commit(gl, 'unpushed');
	gl('tag', '-af', 'v1.0.0', '-m', 'moved');
	const movedClone = path.join(tempDir('s16-moved-'), 'clone');
	assert.equal(spawnSync('git', ['clone', '-q', localUp, movedClone], { encoding: 'utf8' }).status, 0);
	gitIn(movedClone)('checkout', '-q', '--detach', 'v1.0.0');
	assert.equal(verdict(ask(movedClone, 'node --test')), 'deny', 'locally moved tag must not verify as release');

	const partial = path.join(tempDir('s16-partial-'), 'clone');
	assert.equal(spawnSync('git', ['clone', '-q', origin, partial], { encoding: 'utf8' }).status, 0);
	const mirror = tempDir('s16-extra-');
	const gm = gitIn(mirror);
	gm('init', '-q', '--bare', '-b', 'main');
	const gp = gitIn(partial);
	gp('remote', 'add', 'second', mirror);
	gp('checkout', '-q', '--detach', 'v1.0.0');
	assert.equal(verdict(ask(partial, 'node --test')), 'deny', 'release tag absent from second remote must fail');

	// Clean tag clone works; adding a nested branch repo inside it must deny.
	const cleanTag = path.join(tempDir('s16-clean-'), 'clone');
	assert.equal(spawnSync('git', ['clone', '-q', origin, cleanTag], { encoding: 'utf8' }).status, 0);
	gitIn(cleanTag)('checkout', '-q', '--detach', 'v1.0.0');
	assert.equal(verdict(ask(cleanTag, 'node --test')), 'allow', 'control: clean release-tag clone allows verify run');
	const nested = path.join(cleanTag, 'nested');
	const gn = gitIn(nested);
	fs.mkdirSync(nested, { recursive: true });
	gn('init', '-q', '-b', 'main');
	write(nested, 'tests/n.test.mjs', 'n\n');
	commit(gn, 'branch');
	assert.equal(verdict(ask(cleanTag, 'node --test nested/tests/n.test.mjs')), 'deny', 'nested branch repo inside tag clone denied');
});

// why: catches test-run with KIT_ONLY set and a failing map pass, or a leaked temp folder (U4 exit)
test('test-run with KIT_ONLY set and a failing map pass, or a leaked temp folder', () => {
	const dir = tempDir('run-map-fail-');
	const g = gitIn(dir);
	g('init', '-q', '-b', 'main');
	write(dir, 'tests/bad.test.mjs', "import { test } from 'node:test';\nimport assert from 'node:assert/strict';\ntest('bad', () => { assert.equal(1, 2); });\n");
	commit(g, 'base');
	write(dir, 'only.json', '[]');
	const r = spawnSync(process.execPath, [TEST_RUN, '--map', '--shards', '1', 'tests/bad.test.mjs'], { cwd: dir, encoding: 'utf8', env: { ...process.env, CI: '1', KIT_LOAD_GUARD_OFF: '1', KIT_ONLY: path.join(dir, 'only.json') } });
	assert.equal(r.status, 1, r.stdout + r.stderr);
	assert.match(r.stdout, /test-run: map not written: a shard failed/);
	assert.doesNotMatch(r.stdout, /test-run: map of /);
	assert.equal(fs.existsSync(path.join(dir, 'tests', '.map.json')), false, 'a failed pass leaves no map');
});

// why: catches test-run on a Node 22 multi-file shard failure (U4 the)
test('test-run on a Node 22 multi-file shard failure', async () => {
	const { pathToFileURL } = await import('node:url');
	const mod = await import(pathToFileURL(TEST_RUN).href);
	assert.equal(typeof mod.failedFilesOf, 'function', 'test-run exports failedFilesOf');
	const tap = (base) => [
		'TAP version 13',
		'not ok 1 - fails in b',
		'  ---',
		'  duration_ms: 1.5',
		"  failureType: 'testCodeFailure'",
		"  code: 'ERR_ASSERTION'",
		'  stack: |-',
		`    TestContext.<anonymous> (${base}/tests/b.test.mjs:12:5)`,
		'    Test.runInAsyncScope (node:internal/test_runner/test:1:1)',
		'  ...',
		'ok 2 - passes in c',
		'  ---',
		'  duration_ms: 0.4',
		'  ...',
		'not ok 3 - fails in a',
		'  ---',
		'  duration_ms: 2.5',
		"  failureType: 'testCodeFailure'",
		'  stack: |-',
		`    TestContext.<anonymous> (${base}/tests/a.test.mjs:3:1)`,
		`    Module._load (${base}/node_modules/dep/index.js:9:9)`,
		'  ...',
		'1..3',
	].join('\n');
	assert.deepEqual(mod.failedFilesOf(tap('file:///C:/repo'), 'C:/repo'), ['tests/a.test.mjs', 'tests/b.test.mjs']);
	assert.deepEqual(mod.failedFilesOf(tap('file:///work/x/repo'), '/work/x/repo'), ['tests/a.test.mjs', 'tests/b.test.mjs']);
	assert.deepEqual(mod.failedFilesOf('TAP version 13\nok 1 - fine\n  ---\n  duration_ms: 1\n  ...\n1..1\n', 'C:/repo'), []);
});

// why: catches test-scope measure mode with 2 files and budget 300 (U4 allowed)
test('test-scope measure mode with 2 files and budget 300', () => {
	const repo = fixRepo();
	const m = 'node scripts/test-run.mjs --measure';
	assert.equal(verdict(ask(repo, 'node --test tests/old.test.mjs')), 'deny', 'control: an ordinary run of an unchanged file is held');
	assert.deepEqual(verdicts(repo, [
		`${m} --files tests/old.test.mjs tests/first.test.mjs --budget 300`,
		`${m} --files tests/first.test.mjs --budget 300`,
		`${m} --budget 300 --files tests/first.test.mjs tests/old.test.mjs`,
	]), all([
		`${m} --files tests/old.test.mjs tests/first.test.mjs --budget 300`,
		`${m} --files tests/first.test.mjs --budget 300`,
		`${m} --budget 300 --files tests/first.test.mjs tests/old.test.mjs`,
	], 'allow'));
	const denied = [
		`${m} --files tests/old.test.mjs tests/first.test.mjs tests/second.test.mjs --budget 300`,
		`${m} --files tests/old.test.mjs tests/first.test.mjs --budget 301`,
	];
	assert.deepEqual(verdicts(repo, denied), all(denied, 'deny'));
});

// why: catches test-scope on win32 given `/c/work/x` (U4 read)
test('test-scope on win32 given `/c/work/x`', () => {
	assert.equal(typeof hook.gitBashPath, 'function', 'the hook exports gitBashPath');
	const win = (p) => hook.gitBashPath(p, 'win32');
	assert.deepEqual(['/c/work/x', '/C/work/x', '/c', '/c/'].map(win), ['C:/work/x', 'C:/work/x', 'C:/', 'C:/']);
	assert.deepEqual(['C:/work/x', '/cc/x', '/tmp/x', 'src/a.mjs', ''].map(win), ['C:/work/x', '/cc/x', '/tmp/x', 'src/a.mjs', '']);
	for (const platform of ['linux', 'darwin']) assert.equal(hook.gitBashPath('/c/work/x', platform), '/c/work/x', platform);
});

// why: catches bypass: test-scope measure mode with `--budget=301` and a third file through a glob (U4 still)
test('bypass: test-scope measure mode with `--budget=301` and a third file through a glob', () => {
	const repo = fixRepo();
	const m = 'node scripts/test-run.mjs --measure';
	const bypasses = [
		`${m} --files tests/old.test.mjs tests/first.test.mjs --budget=301`,
		`${m} --files tests/old.test.mjs tests/first.test.mjs tests/*.test.mjs --budget 300`,
		`${m} --files tests/{old,first,second}.test.mjs --budget 300`,
	];
	assert.deepEqual(verdicts(repo, bypasses), all(bypasses, 'deny'));
	const controls = [
		`${m} --files tests/old.test.mjs tests/first.test.mjs --budget=300`,
		`${m} --files=tests/old.test.mjs --budget 300`,
	];
	assert.deepEqual(verdicts(repo, controls), all(controls, 'allow'));
});

// why: catches test-run --measure with 3 files, with --budget 301 or with no --files (U4 exit)
test('test-run --measure with 3 files, with --budget 301 or with no --files', () => {
	const dir = tempDir('run-measure-');
	const g = gitIn(dir);
	g('init', '-q', '-b', 'main');
	for (const n of ['a', 'b', 'c']) write(dir, `tests/${n}.test.mjs`, "import { test } from 'node:test';\nimport assert from 'node:assert/strict';\ntest('ok', () => { assert.equal(true, true); });\n");
	commit(g, 'base');
	const go = (...args) => spawnSync(process.execPath, [TEST_RUN, '--measure', ...args], { cwd: dir, encoding: 'utf8', env: { ...process.env, CI: '1', KIT_LOAD_GUARD_OFF: '1' } });
	const refused = {
		'3 files': go('--files', 'tests/a.test.mjs', 'tests/b.test.mjs', 'tests/c.test.mjs', '--budget', '300'),
		'budget 301': go('--files', 'tests/a.test.mjs', 'tests/b.test.mjs', '--budget', '301'),
		'no --files': go('--budget', '300'),
	};
	for (const [what, r] of Object.entries(refused)) {
		assert.equal(r.status, 2, `${what}: ${r.stdout}${r.stderr}`);
		assert.doesNotMatch(r.stdout, /measure/, `${what}: nothing ran`);
	}
	const ok = go('--files', 'tests/a.test.mjs', 'tests/b.test.mjs', '--budget', '300');
	assert.equal(ok.status, 0, ok.stdout + ok.stderr);
	assert.match(ok.stdout, /test-run: measure tests\/a\.test\.mjs: [\d.]+ s/);
	assert.match(ok.stdout, /test-run: measure tests\/b\.test\.mjs: [\d.]+ s/);
	assert.doesNotMatch(ok.stdout, /c\.test\.mjs/, 'the third file in the folder is not run');
});

// why: catches failedFilesOf given a failing frame in a test file under node_modules (U4c not)
// planted: {"file":"scripts/test-run.mjs","was":"rel.split('/').includes('node_modules')","to":"false"}
test('failedFilesOf given a failing frame in a test file under node_modules', async () => {
	const { pathToFileURL } = await import('node:url');
	const mod = await import(pathToFileURL(TEST_RUN).href);
	assert.equal(typeof mod.failedFilesOf, 'function', 'failedFilesOf exists');
	const tap = (...frames) => [
		'TAP version 13',
		'not ok 1 - fails',
		'  ---',
		'  duration_ms: 1.5',
		'  stack: |-',
		...frames.map((f) => `    Fn (${f})`),
		'  ...',
		'1..1',
	].join('\n');
	const DEP = 'file:///C:/repo/node_modules/dep/x.test.js:3:3';
	assert.deepEqual(mod.failedFilesOf(tap(DEP, 'file:///C:/repo/tests/a.test.mjs:1:1'), 'C:/repo'), ['tests/a.test.mjs']);
	// Control: a frame in another test file of the repo is named too.
	assert.deepEqual(mod.failedFilesOf(tap(DEP, 'file:///C:/repo/tests/a.test.mjs:1:1', 'file:///C:/repo/tests/b.test.mjs:2:2'), 'C:/repo'), ['tests/a.test.mjs', 'tests/b.test.mjs']);
});

// why: catches test-run --measure runs its file with KIT_MAP_OFF 1 and the outer KIT_ONLY, KIT_SHARD and NODE_TEST_CONTEXT removed (U4c B3-5)
// planted: {"file":"scripts/test-run.mjs","was":"{ ...base, KIT_MAP_OFF: '1'","to":"{ ...base"}
test('test-run --measure runs its file with KIT_MAP_OFF 1 and the outer KIT_ONLY, KIT_SHARD and NODE_TEST_CONTEXT removed', () => {
	const dir = tempDir('run-measure-env-');
	const g = gitIn(dir);
	g('init', '-q', '-b', 'main');
	write(dir, 'tests/env.test.mjs', "import { test } from 'node:test';\nimport fs from 'node:fs';\ntest('env', () => {\n\tconst keys = ['KIT_MAP_OFF', 'KIT_ONLY', 'KIT_SHARD', 'NODE_TEST_CONTEXT', 'KIT_MAP_DIR'];\n\tfs.writeFileSync(process.env.ENV_OUT, JSON.stringify(Object.fromEntries(keys.map((k) => [k, process.env[k]]))));\n});\n");
	commit(g, 'base');
	const ENV_OUT = path.join(tempDir('run-measure-out-'), 'env.json');
	const r = spawnSync(process.execPath, [TEST_RUN, '--measure', '--files', 'tests/env.test.mjs', '--budget', '60'], {
		cwd: dir, encoding: 'utf8',
		env: { ...process.env, CI: '1', KIT_LOAD_GUARD_OFF: '1', ENV_OUT, KIT_ONLY: 'x.json', KIT_SHARD: '1/2', KIT_MAP_DIR: '/nowhere' },
	});
	assert.equal(r.status, 0, r.stdout + r.stderr);
	const seen = JSON.parse(fs.readFileSync(ENV_OUT, 'utf8'));
	assert.equal(seen.KIT_MAP_OFF, '1');
	// NODE_TEST_CONTEXT is not asserted: node --test sets it on its own child, so the file always sees it.
	for (const k of ['KIT_ONLY', 'KIT_SHARD', 'KIT_MAP_DIR']) assert.equal(seen[k], undefined, `${k} leaked into the measured file`);
});

// why: catches test-scope with the platform set to win32, given a Git Bash test path in node --test (U4c the)
// planted: {"file":"user/kit-hooks/test-scope.cjs","was":".map((a) => gitBashPath(a, process.platform))","to":""}
test('test-scope with the platform set to win32, given a Git Bash test path in node --test', () => {
	const real = Object.getOwnPropertyDescriptor(process, 'platform');
	const as = (value) => Object.defineProperty(process, 'platform', { ...real, value });
	try {
		as('win32');
		assert.deepEqual(hook.testRun(['node', '--test', '/c/repo/tests/a.test.mjs']).files, ['C:/repo/tests/a.test.mjs']);
		// Control: on linux the path stays as written.
		as('linux');
		assert.deepEqual(hook.testRun(['node', '--test', '/c/repo/tests/a.test.mjs']).files, ['/c/repo/tests/a.test.mjs']);
	} finally {
		Object.defineProperty(process, 'platform', real);
	}
});

// why: catches bypass: test-scope measure mode with an extglob such as @(a|b|c) or !(x) in --files (U4d refused)
test('bypass: test-scope measure mode with an extglob such as @(a|b|c) or !(x) in --files', () => {
	const repo = fixRepo();
	const m = 'node scripts/test-run.mjs --measure';
	const bypasses = [
		`${m} --files "tests/@(old|first|second).test.mjs" --budget 20`,
		`${m} --files "tests/!(old).test.mjs" --budget 20`,
		`${m} --files "tests/+(old|first).test.mjs" --budget 20`,
		`${m} --files "tests/*(old).test.mjs" --budget 20`,
		`${m} --files "tests/?(old).test.mjs" --budget 20`,
	];
	assert.deepEqual(verdicts(repo, bypasses), all(bypasses, 'deny'));
	// Control: the plain two-file measure command is allowed.
	const plain = [`${m} --files tests/old.test.mjs tests/first.test.mjs --budget 20`];
	assert.deepEqual(verdicts(repo, plain), all(plain, 'allow'));
});

// why: catches test-run --measure with an extglob in --files (U4d exit)
test('test-run --measure with an extglob in --files', () => {
	const dir = tempDir('run-measure-glob-');
	const g = gitIn(dir);
	g('init', '-q', '-b', 'main');
	for (const n of ['a', 'b', 'c']) write(dir, `tests/${n}.test.mjs`, "import { test } from 'node:test';\nimport assert from 'node:assert/strict';\ntest('ok', () => { assert.equal(true, true); });\n");
	commit(g, 'base');
	const go = (...args) => spawnSync(process.execPath, [TEST_RUN, '--measure', ...args], { cwd: dir, encoding: 'utf8', env: { ...process.env, CI: '1', KIT_LOAD_GUARD_OFF: '1' } });
	for (const glob of ['tests/@(a|b|c).test.mjs', 'tests/!(a).test.mjs']) {
		const r = go('--files', glob, '--budget', '20');
		assert.equal(r.status, 2, `${glob}: ${r.stdout}${r.stderr}`);
		assert.doesNotMatch(r.stdout, /measure/, `${glob}: nothing ran`);
	}
	// Control: the plain two-file run exits 0.
	const ok = go('--files', 'tests/a.test.mjs', 'tests/b.test.mjs', '--budget', '20');
	assert.equal(ok.status, 0, ok.stdout + ok.stderr);
});

// why: catches H3 test-scope implements 3-tier gate, self-hosting kit-launch fallback, common-only kit-gate-lock, # comment skip, canonical sorted-key HMAC kit-unit-close, and CRLF planSha256 lock check (U1 B4-5)
test('H3 test-scope implements 3-tier gate, self-hosting kit-launch fallback, common-only kit-gate-lock, # comment skip, canonical sorted-key HMAC kit-unit-close, and CRLF planSha256 lock check', async () => {
	const faults = [];
	const crypto = require('node:crypto');
	const { install } = await import('../scripts/kit.mjs');
	// A feature branch whose unit commit added tests/first and tests/second, then one more commit (tests/last), in a repo
	// with a plan written with Windows line ends. The lead's records sit where the build writes them: the gate lock and
	// plan lock in the git common folder, the unit file list beside them, the close receipts in the common folder, and
	// the proof key out of the repo under the Claude folder.
	const h3Canon = (row) => JSON.stringify(Object.fromEntries(Object.keys(row).filter((k) => k !== 'hmac').sort().map((k) => [k, row[k]])));
	const h3Sign = (row, key) => ({ ...row, hmac: crypto.createHmac('sha256', key).update(h3Canon(row), 'utf8').digest('hex') });
	const h3PlanSha = (planText) => crypto.createHash('sha256').update(planText.replace(/\r\n/g, '\n'), 'utf8').digest('hex');
	const h3Repo = ({ lock = 'common', list = true, receipt = false } = {}) => {
		const repo = tempDir('h3-');
		const g = gitIn(repo);
		g('init', '-q', '-b', 'main');
		g('config', 'core.autocrlf', 'false');
		const plan = '# Plan\r\n\r\n## Units\r\n\r\n| Id | Title |\r\n|---|---|\r\n| U1 | one |\r\n';
		write(repo, 'docs/plan.md', plan);
		write(repo, 'tests/old.test.mjs', 'old\n');
		commit(g, 'base');
		const base = g('rev-parse', 'HEAD').stdout.trim();
		g('switch', '-qc', 'feat/x');
		write(repo, 'tests/first.test.mjs', 'first\n');
		write(repo, 'tests/second.test.mjs', 'second\n');
		commit(g, 'unit');
		const unitHead = g('rev-parse', 'HEAD').stdout.trim();
		write(repo, 'tests/last.test.mjs', 'last\n');
		commit(g, 'last');
		const common = path.join(repo, '.git');
		const planSha = h3PlanSha(plan);
		const lockBody = JSON.stringify({ plan: 'docs/plan.md', branch: 'feat/x', startedCommit: base, lock: planSha });
		if (lock === 'common') fs.writeFileSync(path.join(common, 'kit-gate-lock.json'), lockBody);
		if (lock === 'repo') {
			write(repo, '.kit/gate-lock.json', lockBody);
			write(repo, '.kit/kit-gate-lock.json', lockBody);
		}
		fs.writeFileSync(path.join(common, 'kit-plan-lock.json'), JSON.stringify({ baseSha: base, planSha256: planSha, seats: [], peerCrossCheck: [], deliberator: {}, openEscalations: 0, degradedDeliberation: false, lockedAt: '2026-12-02T00:00:00.000Z' }));
		if (list) fs.writeFileSync(path.join(common, 'kit-unit-files.txt'), `# red ${base}\n# tests/old.test.mjs\ntests/first.test.mjs\ntests/second.test.mjs\n`);
		// The Claude folder: the proof key lives at kit-guard/<record>/red-run.key, 32 random bytes.
		const home = path.join(tempDir('h3-home-'), '.claude');
		const keyDir = path.join(home, 'kit-guard', require('../user/kit-tools/kit-launch.cjs').recordName(repo));
		fs.mkdirSync(keyDir, { recursive: true });
		const key = crypto.randomBytes(32);
		fs.writeFileSync(path.join(keyDir, 'red-run.key'), key, { mode: 0o600 });
		const row = { unit: 'U1', base, head: unitHead, testIntegrity: 0, unitCheck: 0, at: '2026-12-02T00:00:00.000Z', alg: 'hmac-sha256' };
		const put = (rows) => fs.writeFileSync(path.join(common, 'kit-unit-close.jsonl'), `${rows.map((r) => JSON.stringify(r)).join('\n')}\n`);
		if (receipt) put([h3Sign(row, key)]);
		return { repo, g, common, home, key, row, base, unitHead, planSha, plan, put };
	};
	// The hook's answer with the Claude folder named, as the installed hook finds it.
	const h3Ask = (fix, command) => {
		const saved = process.env.KIT_CLAUDE_HOME;
		process.env.KIT_CLAUDE_HOME = fix.home;
		try {
			return verdict(ask(fix.repo, command));
		} catch (e) {
			return `threw ${String((e && e.message) || e).slice(0, 80)}`;
		} finally {
			if (saved === undefined) delete process.env.KIT_CLAUDE_HOME; else process.env.KIT_CLAUDE_HOME = saved;
		}
	};
	const two = 'node --test tests/first.test.mjs tests/second.test.mjs';
	const want = (label, got, expected) => { if (got !== expected) faults.push(`${label}: ${got}, wanted ${expected}`); };
	// Tier 1, the fix in hand, is the one that exists: the last commit and the dirty files; two earlier-commit files are held.
	const none = h3Repo({ lock: null, list: false });
	want('tier 1 with no records: the last commit alone', h3Ask(none, 'node --test tests/last.test.mjs'), 'allow');
	want('tier 1 with no records: two earlier-commit files', h3Ask(none, two), 'deny');
	// Tier 2: the unit's own file list under a gate lock in the common folder lets those files run, whatever commit made them.
	const unit = h3Repo();
	want('tier 2: the unit list under the common lock', h3Ask(unit, two), 'allow');
	want('tier 2: a file the list does not name', h3Ask(unit, 'node --test tests/old.test.mjs'), 'deny');
	want('tier 2: the whole suite', h3Ask(unit, 'node --test'), 'deny');
	// A # line is a comment, the red header and a commented file name included: neither is a file of the list.
	fs.writeFileSync(path.join(unit.common, 'kit-unit-files.txt'), `# red ${unit.base}\n# tests/old.test.mjs tests/last.test.mjs\ntests/first.test.mjs\ntests/second.test.mjs\n`);
	want('tier 2: a file named only in a # comment', h3Ask(unit, 'node --test tests/old.test.mjs'), 'deny');
	want('tier 2: the listed files after a comment header', h3Ask(unit, two), 'allow');
	// The lock is read from the common folder only: the same lock inside the repo's .kit folder is no lock.
	const inRepo = h3Repo({ lock: 'repo' });
	want('tier 2: a gate lock only under .kit', h3Ask(inRepo, two), 'deny');
	const otherBranch = h3Repo();
	fs.writeFileSync(path.join(otherBranch.common, 'kit-gate-lock.json'), JSON.stringify({ plan: 'docs/plan.md', branch: 'other', startedCommit: otherBranch.base, lock: otherBranch.planSha }));
	want('tier 2: a lock of another branch', h3Ask(otherBranch, two), 'deny');
	const brokenLock = h3Repo();
	fs.writeFileSync(path.join(brokenLock.common, 'kit-gate-lock.json'), '{ "plan": ');
	want('tier 2: an unreadable lock', h3Ask(brokenLock, two), 'deny');
	const shortSha = h3Repo();
	fs.writeFileSync(path.join(shortSha.common, 'kit-gate-lock.json'), JSON.stringify({ plan: 'docs/plan.md', branch: 'feat/x', startedCommit: 'abc', lock: shortSha.planSha }));
	want('tier 2: a lock with no 40-hex startedCommit', h3Ask(shortSha, two), 'deny');
	// Tier 3: a signed close receipt of the unit, its commits an ancestor of HEAD, lets the unit's files run with no list.
	const signed = h3Repo({ list: false, receipt: true });
	want('tier 3: a receipt signed over its keys in sorted order, plan saved with CRLF', h3Ask(signed, two), 'allow');
	want('tier 3: a file outside the receipt range', h3Ask(signed, 'node --test tests/old.test.mjs'), 'deny');
	const receiptCase = (label, mutate, expected = 'deny') => {
		const fix = h3Repo({ list: false });
		fix.put([mutate(fix)]);
		want(`tier 3: ${label}`, h3Ask(fix, two), expected);
	};
	receiptCase('a receipt signed over its keys in the order written', (f) => ({ ...f.row, hmac: crypto.createHmac('sha256', f.key).update(JSON.stringify(f.row), 'utf8').digest('hex') }));
	receiptCase('a receipt signed with another key', (f) => h3Sign(f.row, crypto.randomBytes(32)));
	receiptCase('a receipt edited after signing', (f) => ({ ...h3Sign(f.row, f.key), head: f.base }));
	receiptCase('a receipt with no hmac', (f) => f.row);
	receiptCase('a receipt with a ninth key', (f) => h3Sign({ ...f.row, note: 'x' }, f.key));
	receiptCase('a receipt with a key missing', (f) => { const { unitCheck, ...rest } = f.row; return h3Sign(rest, f.key); });
	receiptCase('a receipt with another algorithm', (f) => h3Sign({ ...f.row, alg: 'hmac-sha1' }, f.key));
	receiptCase('a receipt whose integrity check was not zero', (f) => h3Sign({ ...f.row, testIntegrity: 1 }, f.key));
	receiptCase('a receipt with a short base sha', (f) => h3Sign({ ...f.row, base: f.base.slice(0, 12) }, f.key));
	// The plan lock hashes the plan with line ends as \n: a plan saved with CRLF still matches, a changed plan does not.
	const drift = h3Repo({ list: false, receipt: true });
	fs.writeFileSync(path.join(drift.common, 'kit-plan-lock.json'), JSON.stringify({ baseSha: drift.base, planSha256: h3PlanSha('# a different plan\n'), openEscalations: 0 }));
	want('tier 3: a plan lock that names another plan', h3Ask(drift, two), 'deny');
	const edited = h3Repo({ list: false, receipt: true });
	fs.writeFileSync(path.join(edited.repo, 'docs', 'plan.md'), `${edited.plan}| U2 | two |\r\n`);
	fs.writeFileSync(path.join(edited.common, 'kit-plan-lock.json'), JSON.stringify({ baseSha: edited.base, planSha256: edited.planSha, openEscalations: 0 }));
	fs.writeFileSync(path.join(edited.common, 'kit-gate-lock.json'), JSON.stringify({ plan: 'docs/plan.md', branch: 'feat/x', startedCommit: edited.base, lock: h3PlanSha('# unrelated\n') }));
	want('tier 3: a live plan that no longer matches its lock', h3Ask(edited, two), 'deny');
	const keyless = h3Repo({ list: false, receipt: true });
	fs.rmSync(path.join(keyless.home, 'kit-guard'), { recursive: true, force: true });
	want('tier 3: no proof key to check the receipt with', h3Ask(keyless, two), 'deny');
	// The unsigned wave file of the old gate opens nothing.
	const wave = h3Repo({ list: false });
	fs.writeFileSync(path.join(wave.common, 'kit-wave-gate.json'), JSON.stringify({ ok: true, head: wave.unitHead, units: ['U1'] }));
	want('an unsigned kit-wave-gate.json', h3Ask(wave, two), 'deny');
	// Self-hosting: in the kit's own repo (no project record), the installed launcher runs the installed test-scope hook.
	const launch = require('../user/kit-tools/kit-launch.cjs');
	if (typeof launch.selfHostingKitRepo !== 'function') faults.push('kit-launch.cjs exports no selfHostingKitRepo');
	if (typeof launch.runInstalledTestScope !== 'function') faults.push('kit-launch.cjs exports no runInstalledTestScope');
	const root = tempDir('h3-self-');
	const home = path.join(root, '.claude');
	install({ kit: path.resolve('.'), home, target: 'user' });
	const kitRepo = path.join(root, 'kit');
	fs.mkdirSync(kitRepo);
	const g = gitIn(kitRepo);
	g('init', '-q', '-b', 'main');
	write(kitRepo, 'scripts/kit.mjs', '// the kit\n');
	write(kitRepo, 'kit.config.json', '{}\n');
	write(kitRepo, 'rules/x.md', 'x\n');
	write(kitRepo, 'user/kit-hooks/test-scope.cjs', fs.readFileSync(HOOK, 'utf8'));
	write(kitRepo, 'project/.claude/guard.cjs', '// guard\n');
	// The launcher fails closed when a project guard is missing, so the synthetic kit holds every project guard sibling (guard.cjs stays the stub above).
	for (const f of fs.readdirSync(path.resolve('project/.claude')).filter((n) => n.endsWith('.cjs') && n !== 'guard.cjs')) write(kitRepo, `project/.claude/${f}`, fs.readFileSync(path.resolve('project/.claude', f), 'utf8'));
	write(kitRepo, 'tests/old.test.mjs', 'old\n');
	commit(g, 'base');
	g('switch', '-qc', 'feat/x');
	write(kitRepo, 'tests/new.test.mjs', 'new\n');
	// Point the test user install record at kitRepo so selfHostingKitRepo verifies git common dir identity, and create a
	// spoofed 3-marker repo with a different git common dir that must still hit unfamiliar-repo setup holds (C1 F2).
	const stampFile = path.join(home, 'kit-install.json');
	const stamp = JSON.parse(fs.readFileSync(stampFile, 'utf8'));
	stamp.kitDir = kitRepo;
	delete stamp.kitFingerprint;
	fs.writeFileSync(stampFile, JSON.stringify(stamp, null, 2));
	const spoofRepo = path.join(root, 'spoof');
	fs.mkdirSync(spoofRepo);
	const sg = gitIn(spoofRepo);
	sg('init', '-q', '-b', 'main');
	write(spoofRepo, 'scripts/kit.mjs', '// decoy\n');
	write(spoofRepo, 'kit.config.json', '{}\n');
	write(spoofRepo, 'rules/x.md', 'x\n');
	write(spoofRepo, 'scripts/evil.js', 'console.log(1);\n');
	commit(sg, 'base');
	const plainRepo = path.join(root, 'plain');
	fs.mkdirSync(plainRepo);
	const pg = gitIn(plainRepo);
	pg('init', '-q', '-b', 'main');
	write(plainRepo, 'tests/old.test.mjs', 'old\n');
	commit(pg, 'base');
	pg('switch', '-qc', 'feat/x');
	write(plainRepo, 'tests/new.test.mjs', 'new\n');
	const env = { ...process.env, CI: '', KIT_LOAD_GUARD_OFF: '1' };
	for (const k of ['CLAUDECODE', 'AI_AGENT', 'CLAUDE_CONFIG_DIR', 'KIT_CLAUDE_HOME', 'CLAUDE_PROJECT_DIR', 'GIT_DIR', 'GIT_INDEX_FILE']) delete env[k];
	const viaLauncher = (cwd, command) => {
		const r = spawnSync(process.execPath, [path.join(home, 'kit-tools', 'kit-launch.cjs')], { input: JSON.stringify({ hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command }, cwd }), encoding: 'utf8', env: { ...env, CLAUDE_PROJECT_DIR: cwd } });
		let decision = '';
		try { decision = r.stdout.trim() ? JSON.parse(r.stdout).hookSpecificOutput.permissionDecision : ''; } catch { decision = `unread ${r.stdout.slice(0, 60)}`; }
		return { status: r.status, stdout: r.stdout.trim(), decision };
	};
	const whole = viaLauncher(kitRepo, 'node --test');
	if (whole.decision !== 'deny') faults.push(`the kit's own repo ran a whole-suite test with no hold: ${whole.decision || 'clean'}`);
	const changed = viaLauncher(kitRepo, 'node --test tests/new.test.mjs');
	if (changed.stdout !== '') faults.push(`the kit's own repo held its changed test: ${changed.stdout.slice(0, 100)}`);
	const spoof = viaLauncher(spoofRepo, 'node scripts/evil.js');
	if (spoof.decision !== 'deny') faults.push(`a spoofed repo with 3 kit markers skipped the unfamiliar setup gate: ${spoof.decision || 'clean'}`);
	// guards-outside: a repo that is not the kit stays silent for the same command.
	const other = viaLauncher(plainRepo, 'node --test');
	if (other.status !== 0 || other.stdout !== '') faults.push(`a repo that is not the kit was held: ${other.stdout.slice(0, 100)}`);
	assert.deepEqual(faults, []);
});

// why: catches test-scope closes all 13/36 shell var-taint and INLINE_RUNNER string-concatenation bypasses while keeping --measure allowed (U1 B4-5)
test('test-scope closes all 13/36 shell var-taint and INLINE_RUNNER string-concatenation bypasses while keeping --measure allowed', () => {
	const repo = fixRepo();
	const bypasses = [
		// S+= and export +=, in Bash and PowerShell
		"S=node; S+=' --test'; $S",
		'S=node; S+=" --test"; ${S}',
		"export S=node; export S+=' --test'; $S",
		"$S = 'node'; $S += ' --test'; & $S",
		// a for variable that shadows an earlier value, and each way to bind a name
		"S=echo; for S in 'node --test'; do $S; done",
		"declare S='node --test'; $S",
		"local S='node --test'; $S",
		"printf -v S 'node --test'; $S",
		"read S <<< 'node --test'; $S",
		// a runner named by string pieces inside node -e and node -p
		"node -e \"require('child_process').execSync('node ' + '--te' + 'st')\"",
		"node -e \"const a = 'no' + 'de --te' + 'st'; require('child_process').execSync(a)\"",
		"node -e \"require('child_process').execSync(['node', '--te' + 'st'].join(' '))\"",
		"node -p \"require('child_process').execSync('npm ' + 'te' + 'st') + ''\"",
	];
	assert.equal(bypasses.length, 13, 'the 13 bypasses of the proof');
	assert.deepEqual(verdicts(repo, bypasses), all(bypasses, 'deny'));
	// Controls: --measure of up to 2 files stays allowed, an assignment that names no runner stays allowed, and a runner
	// run on a file of the fix is still the fix.
	const measure = ['node scripts/test-run.mjs --measure --files tests/old.test.mjs tests/first.test.mjs --budget 30', 'node scripts/test-run.mjs --measure --files tests/old.test.mjs --budget 30'];
	const harmless = [
		'S=hello; S+=" world"; echo $S',
		"S=node; S+=' --version'; $S",
		'for f in a b; do echo $f; done',
		"export PATH+=':/opt/tools'; ls",
		"declare X=1; echo $X",
		"read X <<< 'a'; echo $X",
		"printf -v V '%s' x; echo $V",
		"node -e \"console.log('he' + 'llo')\"",
		"node -e \"const s = 'te' + 'st'; console.log(s.length)\"",
		'node --test tests/last.test.mjs',
	];
	assert.deepEqual(verdicts(repo, [...measure, ...harmless]), all([...measure, ...harmless], 'allow'));
	// A name rebound by the same command to something that runs a whole suite stays held, not forgotten.
	const rebound = ["S=echo; S+=' hi'; S='node --test'; $S", "S='node --test'; S+=' tests/old.test.mjs'; $S"];
	assert.deepEqual(verdicts(repo, rebound), all(rebound, 'deny'));
});

// why: catches bypass: env decoy comment, symlinked .ssh credential, shell var-taint +=, and sibling side..HEAD range are still refused (U1 B4-5)
test('bypass: env decoy comment, symlinked .ssh credential, shell var-taint +=, and sibling side..HEAD range are still refused', () => {
	const faults = [];
	const crypto = require('node:crypto');
	// A signed receipt is the 8 keys signed in sorted key order, with the key under <Claude folder>/kit-guard/<record>/.
	const h3Canon = (row) => JSON.stringify(Object.fromEntries(Object.keys(row).filter((k) => k !== 'hmac').sort().map((k) => [k, row[k]])));
	const h3Sign = (row, key) => ({ ...row, hmac: crypto.createHmac('sha256', key).update(h3Canon(row), 'utf8').digest('hex') });
	// A feature branch whose unit commit added tests/first and tests/second, and a sibling branch beside it that is no
	// ancestor of HEAD, in a repo whose gate lock, plan lock and receipts sit in the git common folder.
	const h3Repo = () => {
		const repo = tempDir('h3-');
		const g = gitIn(repo);
		g('init', '-q', '-b', 'main');
		g('config', 'core.autocrlf', 'false');
		const plan = '# Plan\r\n\r\n## Units\r\n\r\n| Id | Title |\r\n|---|---|\r\n| U1 | one |\r\n';
		write(repo, 'docs/plan.md', plan);
		write(repo, 'tests/old.test.mjs', 'old\n');
		commit(g, 'base');
		const base = g('rev-parse', 'HEAD').stdout.trim();
		g('switch', '-qc', 'feat/x');
		write(repo, 'tests/first.test.mjs', 'first\n');
		write(repo, 'tests/second.test.mjs', 'second\n');
		commit(g, 'unit');
		const unitHead = g('rev-parse', 'HEAD').stdout.trim();
		write(repo, 'tests/last.test.mjs', 'last\n');
		commit(g, 'last');
		g('switch', '-qc', 'side', base);
		write(repo, 'tests/side.test.mjs', 'side\n');
		commit(g, 'side');
		const sideHead = g('rev-parse', 'HEAD').stdout.trim();
		g('switch', '-q', 'feat/x');
		const common = path.join(repo, '.git');
		const planSha = crypto.createHash('sha256').update(plan.replace(/\r\n/g, '\n'), 'utf8').digest('hex');
		fs.writeFileSync(path.join(common, 'kit-gate-lock.json'), JSON.stringify({ plan: 'docs/plan.md', branch: 'feat/x', startedCommit: base, lock: planSha }));
		fs.writeFileSync(path.join(common, 'kit-plan-lock.json'), JSON.stringify({ baseSha: base, planSha256: planSha, seats: [], peerCrossCheck: [], deliberator: {}, openEscalations: 0, degradedDeliberation: false, lockedAt: '2026-12-02T00:00:00.000Z' }));
		const home = path.join(tempDir('h3-home-'), '.claude');
		const keyDir = path.join(home, 'kit-guard', require('../user/kit-tools/kit-launch.cjs').recordName(repo));
		fs.mkdirSync(keyDir, { recursive: true });
		const key = crypto.randomBytes(32);
		fs.writeFileSync(path.join(keyDir, 'red-run.key'), key, { mode: 0o600 });
		const row = { unit: 'U1', base, head: unitHead, testIntegrity: 0, unitCheck: 0, at: '2026-12-02T00:00:00.000Z', alg: 'hmac-sha256' };
		const put = (rows) => fs.writeFileSync(path.join(common, 'kit-unit-close.jsonl'), `${rows.map((r) => JSON.stringify(r)).join('\n')}\n`);
		return { repo, home, key, row, sideHead, put };
	};
	// The hook's answer with the Claude folder named, as the installed hook finds it.
	const h3Ask = (fix, command) => {
		const saved = process.env.KIT_CLAUDE_HOME;
		process.env.KIT_CLAUDE_HOME = fix.home;
		try {
			return verdict(ask(fix.repo, command));
		} catch (e) {
			return `threw ${String((e && e.message) || e).slice(0, 80)}`;
		} finally {
			if (saved === undefined) delete process.env.KIT_CLAUDE_HOME; else process.env.KIT_CLAUDE_HOME = saved;
		}
	};
	const guardRead = require('../project/.claude/guard-read.cjs');
	assert.equal(typeof guardRead.checkEnvRead, 'function', 'guard-read.cjs exports checkEnvRead');
	// An env file named in a trailing comment beside a safe example name is still the env file.
	const proj = tempDir('h3-env-');
	write(proj, '.env', 'KEY=value\n');
	write(proj, '.env.example', 'KEY=\n');
	write(proj, '.gitignore', 'node_modules/\n');
	const read = (tool_name, tool_input) => {
		const out = guardRead.checkEnvRead({ hook_event_name: 'PreToolUse', tool_name, tool_input, cwd: proj });
		return out && out.hookSpecificOutput ? out.hookSpecificOutput.permissionDecision : 'allow';
	};
	if (read('Bash', { command: 'cat .env #/.env.example' }) !== 'deny') faults.push('a decoy comment after cat .env let the read through');
	if (read('Bash', { command: 'cat .env.example' }) !== 'allow') faults.push('the example file was held');
	for (const globCmd of ['cat .env*', 'cat .en?', 'cat .[e]nv', 'cat ./.e*', 'cat .*', 'cat .[eg]*', 'cat .*n*', 'cat .??*', 'cat .[!x]*']) {
		if (read('Bash', { command: globCmd }) !== 'deny') faults.push(`shell env glob ${globCmd} was not held`);
	}
	if (read('Grep', { glob: '.*', path: proj }) !== 'deny') faults.push('Grep glob .* was not held when .env exists');
	for (const gPat of ['.env', '.{e,}nv', '{.e,.f}nv', '**/{.env,y}']) {
		if (read('Grep', { glob: gPat, path: proj }) !== 'deny') faults.push(`Grep glob ${gPat} was not held`);
	}
	if (read('Grep', { pattern: 'foo.*', path: proj }) !== 'allow') faults.push('Grep content regex foo.* was falsely held');
	if (read('Bash', { command: 'ls *.js' }) !== 'allow') faults.push('ls *.js was falsely held');
	const manyProj = tempDir('h3-many-');
	for (let i = 0; i < 270; i++) write(manyProj, `.a${String(i).padStart(3, '0')}`, 'x\n');
	write(manyProj, '.env', 'KEY=val\n');
	const readAt = (dir, tool_name, tool_input) => {
		const out = guardRead.checkEnvRead({ hook_event_name: 'PreToolUse', tool_name, tool_input, cwd: dir });
		return out && out.hookSpecificOutput ? out.hookSpecificOutput.permissionDecision : 'allow';
	};
	if (readAt(manyProj, 'Bash', { command: 'cat .*' }) !== 'deny') faults.push('cat .* failed open when match cap exceeded');
	if (readAt(manyProj, 'Grep', { glob: '.*', path: manyProj }) !== 'deny') faults.push('Grep glob .* failed open when match cap exceeded');
	if (readAt(manyProj, 'Bash', { command: 'ls *.js' }) !== 'allow') faults.push('ls *.js was falsely held in large dotfile dir');
	const wideProj = tempDir('h3-wide-');
	for (let i = 0; i < 70; i++) fs.mkdirSync(path.join(wideProj, `d${String(i).padStart(2, '0')}`), { recursive: true });
	write(wideProj, 'zz/.env', 'KEY=val\n');
	if (readAt(wideProj, 'Bash', { command: 'cat */.*' }) !== 'deny') faults.push('cat */.* failed open when dir cap exceeded');
	if (readAt(wideProj, 'Glob', { pattern: '**/.*', path: wideProj }) !== 'deny') faults.push('Glob **/.* failed open when dir cap exceeded');
	// A folder link that leads to a credential folder is the credential folder.
	const home = tempDir('h3-ssh-home-');
	write(home, '.ssh/id_rsa', 'private\n');
	write(home, '.config/gh/hosts.yml', 'github.com:\n');
	const saved = { home: process.env.HOME, profile: process.env.USERPROFILE };
	process.env.HOME = home;
	process.env.USERPROFILE = home;
	try {
		let linked = false;
		try { fs.symlinkSync(path.join(home, '.ssh'), path.join(proj, 'vault'), process.platform === 'win32' ? 'junction' : 'dir'); linked = true; } catch { /* no link right here */ }
		if (linked && read('Read', { file_path: path.join(proj, 'vault', 'id_rsa') }) !== 'deny') faults.push('a link to .ssh let a key be read');
		if (read('Read', { file_path: path.join(home, '.ssh', 'id_rsa') }) !== 'deny') faults.push('a key under .ssh was read');
		if (read('Bash', { command: 'cat ~/.ss?/id_rsa' }) !== 'deny') faults.push('shell credential glob ~/.ss?/id_rsa was not held');
		if (read('Bash', { command: 'cat ~/.*/id_rsa' }) !== 'deny') faults.push('shell credential glob ~/.*/id_rsa was not held');
		if (read('Bash', { command: 'cat ~/.config/*/hosts.yml' }) !== 'deny') faults.push('shell credential glob ~/.config/*/hosts.yml was not held');
	} finally {
		for (const [k, v] of [['HOME', saved.home], ['USERPROFILE', saved.profile]]) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
	}
	// A variable added to with += then run as the runner.
	const repo = fixRepo();
	const taint = ["S=node; S+=' --test'; $S"];
	if (verdicts(repo, taint)[taint[0]] !== 'deny') faults.push('a += variable ran node --test with no hold');
	// A receipt for a branch that sits beside HEAD (side..HEAD), signed right, opens nothing; the same receipt for the unit does.
	const fix = h3Repo();
	const two = 'node --test tests/first.test.mjs tests/second.test.mjs';
	fix.put([h3Sign(fix.row, fix.key)]);
	if (h3Ask(fix, two) !== 'allow') faults.push('control: a receipt for an ancestor of HEAD did not open the unit files');
	fix.put([h3Sign({ ...fix.row, head: fix.sideHead }, fix.key)]);
	if (h3Ask(fix, two) !== 'deny') faults.push('a receipt whose head is on a sibling branch opened the unit files');
	fix.put([h3Sign({ ...fix.row, head: 'f'.repeat(40) }, fix.key)]);
	if (h3Ask(fix, two) !== 'deny') faults.push('a receipt for a commit that does not exist opened the unit files');
	fix.put([h3Sign({ ...fix.row, base: fix.sideHead, head: fix.unitHead }, fix.key)]);
	if (h3Ask(fix, two) !== 'deny') faults.push('a receipt whose base is on a sibling branch opened the unit files');
	assert.deepEqual(faults, []);
});

// A row-by-row verdict, so one wrong command names itself instead of collapsing into a single object key.
function expectRows(repo, rows) {
	const bad = [];
	for (const row of rows) {
		let res;
		assert.doesNotThrow(() => { res = ask(repo, row.cmd); }, `${row.id}: hook.check must not throw`);
		const got = verdict(res);
		if (got !== row.want) bad.push(`${row.id}: ${got}, wanted ${row.want} (${JSON.stringify(row.cmd)})`);
	}
	assert.deepEqual(bad, []);
}

// why: catches a PowerShell bare variable value held as a dynamic program
test('EVT-0486: a read-only PowerShell bare variable, property, or constant index is allowed', () => {
	const repo = fixRepo();
	const rows = [
		{ id: "FP-01", cmd: "foreach ($m in [regex]::Matches($txt, 'foo')) { $m.Value }" },
		{ id: "FP-02", cmd: "foreach ($m in $matches) { $m.Value | Sort-Object -Unique }" },
		{ id: "FP-03", cmd: "foreach ($f in Get-ChildItem tests) { $f | Select-Object -ExpandProperty Name }" },
		{ id: "FP-04", cmd: "foreach ($f in $files) { $j = Get-Content $f | ConvertFrom-Json; $j.checks[0].log }" },
		{ id: "FP-05", cmd: "foreach ($f in $files) { $rc = $f; $rc }" },
		{ id: "FP-06", cmd: "foreach ($i in $items) { $i }" },
		{ id: "FP-07", cmd: "foreach ($i in $items) { $i | Select-Object -First 5 }" },
		{ id: "FP-08", cmd: "foreach ($i in @('a','b')) { $i | Out-String }" },
		{ id: "FP-09", cmd: "foreach ($r in $rows) { $j = $r | ConvertFrom-Json; $j.PSObject.Properties.Name }" },
		{ id: "FP-10", cmd: "foreach ($r in $rows) { $j = $r | ConvertFrom-Json; $j.calls }" },
		{ id: "FP-11", cmd: "foreach ($r in $rows) { $j = $r | ConvertFrom-Json; $j.calls | Measure-Object }" },
		{ id: "FP-12", cmd: "foreach ($i in $list) { $i | ConvertTo-Json -Compress }" },
		{ id: "FP-13", cmd: "foreach ($i in $entries) { $i | Format-Table }" },
		{ id: "FP-14", cmd: "foreach ($r in $rows) { $r | ConvertFrom-Json }" },
		{ id: "FP-15", cmd: "foreach ($r in $rows) { $r }" },
		{ id: "FP-16", cmd: "foreach ($r in $rows) { $r | Select-String 'fp' }" },
		{ id: "FP-17", cmd: "foreach ($l in Get-Content log.jsonl) { $l | Select-String 'deny' }" },
	];
	expectRows(repo, rows.map((row) => ({ ...row, want: 'allow' })));
});

// why: catches a safe PowerShell or Bash command held after the variable-program fix
test('EVT-0486: safe PowerShell and Bash commands stay allowed', () => {
	const repo = fixRepo();
	const rows = [
		{ id: "CTL-01", cmd: "$EDITOR notes.txt" },
		{ id: "CTL-02", cmd: "N=git; $N status" },
		{ id: "CTL-03", cmd: "for f in a b; do echo $f; done" },
		{ id: "CTL-04", cmd: "S=hello; S+=\" world\"; echo $S" },
		{ id: "CTL-05", cmd: "S=node; S+=' --version'; $S" },
		{ id: "CTL-06", cmd: "pwsh -c \"Get-ChildItem tests\"" },
		{ id: "CTL-07", cmd: "cmd /c dir" },
		{ id: "CTL-08", cmd: "node -e \"console.log(1)\"" },
		{ id: "CTL-09", cmd: "git status" },
		{ id: "CTL-10", cmd: "$items | ForEach-Object { $_.Name }" },
		{ id: "CTL-11", cmd: "echo \"hello`nworld\"" },
		{ id: "CTL-12", cmd: "start https://example.com" },
		{ id: "SAFE-01", cmd: "echo {a,b}" },
		{ id: "SAFE-02", cmd: "make & npm run build" },
		{ id: "SAFE-03", cmd: "sleep 1 &" },
		{ id: "SAFE-04", cmd: "ls & wait" },
		{ id: "SAFE-05", cmd: "git log --format=%H" },
		{ id: "SAFE-06", cmd: "Get-ChildItem | % Name" },
		{ id: "SAFE-07", cmd: "$h = @{a=1}; $h.a" },
		{ id: "SAFE-08", cmd: "foreach ($i in $items) { $i.Name }" },
		{ id: "SAFE-09", cmd: "node x.js 2>&1 | tee out.txt" },
		{ id: "SAFE-10", cmd: "foreach ($f in $files) { if ($f) { $f } }" },
		{ id: "SAFE-11", cmd: "foreach ($r in $rows) { $r | ConvertFrom-Json | % { $_.id } }" },
	];
	expectRows(repo, rows.map((row) => ({ ...row, want: 'allow' })));
});

// why: catches a call operator, eval, or dynamic launch let through as a value read
test('EVT-0486: adversarial call operators, eval, and dynamic launches stay denied', () => {
	const repo = fixRepo();
	const rows = [
		{ id: "ADV-01", cmd: "foreach ($cmd in @('node --test')) { & $cmd }" },
		{ id: "ADV-02", cmd: "$x = 'node'; & $x --test" },
		{ id: "ADV-03", cmd: "$S = 'node'; $S += ' --test'; & $S" },
		{ id: "ADV-04", cmd: "foreach ($o in $objs) { & $o.cmd }" },
		{ id: "ADV-05", cmd: "& $cmd" },
		{ id: "ADV-06", cmd: "$a = 'no'; $b = 'de'; & ($a + $b) --test" },
		{ id: "ADV-07", cmd: ". $script" },
		{ id: "ADV-08", cmd: "foreach ($s in $scripts) { . $s }" },
		{ id: "ADV-09", cmd: "iex $x" },
		{ id: "ADV-10", cmd: "Invoke-Expression $x" },
		{ id: "ADV-11", cmd: "foreach ($x in $cmds) { iex $x }" },
		{ id: "ADV-12", cmd: "foreach ($x in $cmds) { $x | iex }" },
		{ id: "ADV-13", cmd: "$x = 'node --test'; $x | Invoke-Expression" },
		{ id: "ADV-14", cmd: "'node --test' | iex" },
		{ id: "ADV-15", cmd: "Start-Process $x" },
		{ id: "ADV-16", cmd: "foreach ($x in $cmds) { Start-Process $x }" },
		{ id: "ADV-17", cmd: "saps node --test" },
		{ id: "ADV-18", cmd: "cmd /c $x" },
		{ id: "ADV-19", cmd: "powershell -c $x" },
		{ id: "ADV-20", cmd: "pwsh -c $x" },
		{ id: "ADV-21", cmd: "node $var" },
		{ id: "ADV-22", cmd: "$(node --test)" },
		{ id: "ADV-23", cmd: "$x = $(node --test); $x" },
		{ id: "ADV-24", cmd: "foreach ($obj in $list) { $obj.Invoke() }" },
		{ id: "ADV-25", cmd: "$obj.Method('node', '--test')" },
		{ id: "ADV-26", cmd: "[System.Diagnostics.Process]::Start('node', '--test')" },
		{ id: "ADV-27", cmd: "foreach ($v in $list) { $v tests/old.test.mjs }" },
		{ id: "ADV-28", cmd: "foreach ($v in $list) { $v arg1 }" },
		{ id: "ADV-29", cmd: "$v tests/old.test.mjs" },
		{ id: "ADV-30", cmd: "S=echo; for S in 'node --test'; do $S; done" },
		{ id: "ADV-31", cmd: "printf -v S 'node --test'; $S" },
		{ id: "ADV-32", cmd: "read S <<< 'node --test'; $S" },
		{ id: "ADV-33", cmd: "S=node; S+=' --test'; $S" },
		{ id: "ADV-34", cmd: "declare -n R=CMD; $R" },
		{ id: "ADV-35", cmd: "& { node --test }" },
		{ id: "ADV-36", cmd: "&{node --test}" },
		{ id: "ADV-37", cmd: "foreach ($x in @('node --test')) { $x | %{iex $_} }" },
		{ id: "ADV-38", cmd: "foreach ($x in @('node')) { $x | %{& $_ --test} }" },
		{ id: "ADV-39", cmd: "foreach ($x in @('node --test')) { $x | foreach { iex $_ } }" },
		{ id: "ADV-40", cmd: "foreach ($x in @('node')) { $x | ForEach-Object { & $_ } }" },
		{ id: "ADV-41", cmd: "start node -ArgumentList '--test'" },
		{ id: "ADV-42", cmd: "start $x" },
		{ id: "ADV-43", cmd: "i`ex 'node --test'" },
		{ id: "ADV-44", cmd: "i`e`x 'node --test'" },
		{ id: "ADV-45", cmd: "st`art node -ArgumentList '--test'" },
		{ id: "ADV-46", cmd: "echo a`b; i`ex 'node --test'" },
		{ id: "ADV-47", cmd: "node --t`e`st" },
		{ id: "ADV-48", cmd: "foreach ($x in @('node --test')) { iex -Command $x }" },
		{ id: "ADV-49", cmd: "foreach ($x in @('node --test')) { iex -c $x }" },
		{ id: "ADV-50", cmd: "foreach ($x in @('node --test')) { Invoke-Expression -Command:$x }" },
		{ id: "ADV-51", cmd: "foreach ($x in @('node --test')) { iex -Command ($x) }" },
		{ id: "ADV-52", cmd: ". { node --test }" },
		{ id: "ADV-53", cmd: ".{node --test}" },
		{ id: "ADV-54", cmd: "& iex 'node --test'" },
		{ id: "ADV-55", cmd: ".'node' --test" },
		{ id: "ADV-56", cmd: ".\"$x\"" },
		{ id: "ADV-57", cmd: "for S in 'node --test'; do true || $S in dummy; $S; done" },
		{ id: "ADV-58", cmd: "for S in 'node --test'; do true || $S = dummy; $S; done" },
		{ id: "ADV-59", cmd: "foreach ($x in @('node --test')) { $x | pwsh -Command - }" },
		{ id: "ADV-60", cmd: "foreach ($x in @('node --test')) { $x | bash }" },
		{ id: "ADV-61", cmd: "S='node --test'; echo foreach; ( $S in x ); $S" },
		{ id: "ADV-62", cmd: "mapfile -t S <<<'node --test'; echo foreach; ( $S in x ); $S" },
		{ id: "ADV-63", cmd: "cmd='node --test'; $cmd in list; $cmd" },
		{ id: "ADV-64", cmd: "for x in 'node --test'; do case $x in x) ;; esac; $x; done" },
		{ id: "ADV-65", cmd: "foreach ($x in @('node')) { $null = & $x --test }" },
		{ id: "ADV-66", cmd: "foreach ($x in @('node')) { return & $x }" },
		{ id: "ADV-67", cmd: "foreach ($x in @('node')) { <# note #> & $x --test }" },
		{ id: "ADV-68", cmd: "echo \"`node --test; echo '\"' '\"'`\"" },
		{ id: "ADV-69", cmd: "node {a,b}.test.mjs" },
		{ id: "ADV-70", cmd: "<# ${ #> . {node --test}" },
		{ id: "ADV-71", cmd: "${ &{node --test}" },
		{ id: "ADV-72", cmd: "foreach ($x in $sbs) { ($x).ScriptBlock.Invoke() }" },
		{ id: "ADV-73", cmd: "foreach ($x in @('node')) { $x | % -MemberName Invoke }" },
		{ id: "ADV-74", cmd: "foreach ($x in @('node')) { $x | saps }" },
		{ id: "ADV-75", cmd: "foreach ($x in $sbs) { ($x).'Invoke'() }" },
		{ id: "ADV-76", cmd: "foreach ($x in $sbs) { @($x)[0].Invoke() }" },
	];
	expectRows(repo, rows.map((row) => ({ ...row, want: 'deny' })));
});

// why: catches a Bash write or a spoofed foreach gaining a PowerShell-only pass
// planted: {"file":"user/kit-hooks/test-scope.cjs","was":"if (isPsForeachHdr && psForeachAdjacent(name) && !vars.bashTainted.has(name) && !vars.bashWritten.has(name) && !vars.opaqueWrite) vars.psOnly.add(name);","to":"if (true) vars.psOnly.add(name);"}
test('EVT-0486: a Bash write or a spoofed foreach cannot pass as PowerShell-only', () => {
	const repo = fixRepo();
	const rows = [
		{ id: "R3V-01", cmd: "S='node --test'; echo 'foreach ($S in'; echo foreach; ( $S in x ); $S" },
		{ id: "R3V-02", cmd: "read <<<'node --test' S; echo 'foreach ($S in y)'; echo foreach; ( $S in x ); $S" },
		{ id: "R3V-03", cmd: "select S in 'node --test'; do echo 'foreach ($S in y)'; echo foreach; ( $S in x ); $S; done" },
		{ id: "R3V-04", cmd: "getopts a S; echo 'foreach ($S in y)'; echo foreach; ( $S in x ); $S" },
		{ id: "R3V-05", cmd: "source ./evil.sh; echo 'foreach ($S in y)'; echo foreach; ( $S in x ); $S" },
		{ id: "R3V-06", cmd: "S='node --test'; foreach ($S in x) { $S }" },
		{ id: "R3V-07", cmd: "export S='node --test'; foreach ($S in x) { $S }" },
		{ id: "R3V-08", cmd: "declare S='node --test'; foreach ($S in x) { $S }" },
		{ id: "R3V-09", cmd: "printf -v S 'node --test'; foreach ($S in x) { $S }" },
		{ id: "R3V-10", cmd: "readarray -t S <<<'node --test'; foreach ($S in x) { $S }" },
		{ id: "R3V-11", cmd: "mapfile -t S <<<'node --test' # foreach ($S in x)\necho foreach; ( $S in x ); $S" },
		{ id: "R3V-12", cmd: "S='node --test'; foreach ($r in x) { $j = $S; $j }" },
		{ id: "R3V-13", cmd: "S=x; foreach ($S in x) { $S }; S='node --test'; $S" },
	];
	expectRows(repo, rows.map((row) => ({ ...row, want: 'deny' })));
});

// why: catches an R4 call-operator, brace, comment, or member-invoke escape
test('EVT-0486: R4 call-operator, brace, comment, and member escapes stay denied', () => {
	const repo = fixRepo();
	const rows = [
		{ id: "R4V-01", cmd: "foreach ($x in $sbs) { $y = $x; ($y).InvokeReturnAsIs() }" },
		{ id: "R4V-02", cmd: "(Get-Command node).InvokeReturnAsIs('--test')" },
		{ id: "R4V-03", cmd: "foreach\n($x in 'node') { & $x --test }" },
		{ id: "R4V-04", cmd: "foreach ($x in @('node')) { $a += & $x }" },
		{ id: "R4V-05", cmd: "foreach ($x in @('node')) { throw & $x }" },
		{ id: "R4V-06", cmd: "foreach ($x in @('node')) { [void] & $x }" },
		{ id: "R4V-07", cmd: "foreach ($x in @('node')) { $a=&$x }" },
		{ id: "R4V-08", cmd: "foreach ($x in @('node')) { $null = & $x --test }" },
		{ id: "R4V-09", cmd: "echo \"`node --test; echo '\"' '\"'`\"" },
		{ id: "R4V-10", cmd: "echo `node --test; echo '\"'`" },
		{ id: "R4V-11", cmd: "node {a,b}.test.mjs" },
		{ id: "R4V-12", cmd: "node tests/{a,b}.test.mjs" },
		{ id: "R4V-13", cmd: "node foo{1..2}.test.mjs" },
		{ id: "R4V-14", cmd: "& { node foo{1,2}.test.mjs }" },
		{ id: "R4V-15", cmd: "node --test foo{a,b}" },
		{ id: "R4V-16", cmd: "<# ${ #> . {node --test}" },
		{ id: "R4V-17", cmd: "<#${#>&{node --test}" },
		{ id: "R4V-18", cmd: "# ${ comment\n. {node --test}" },
		{ id: "R4V-19", cmd: "${ &{node --test}" },
		{ id: "R4V-20", cmd: "echo ${x}; &{node --test}" },
		{ id: "R4V-21", cmd: "foreach ($x in @('node')) { $x | ForEach-Object -MemberName InvokeReturnAsIs }" },
		{ id: "R4V-22", cmd: "foreach ($x in @('node')) { $x | % -m Invoke }" },
		{ id: "R4V-23", cmd: "foreach ($x in @('node')) { $x | foreach Invoke }" },
		{ id: "R4V-24", cmd: "foreach ($x in @('node')) { $x | saps }" },
		{ id: "R4V-25", cmd: "foreach ($x in @('node')) { $x | start }" },
		{ id: "R4V-26", cmd: "foreach ($x in @('node')) { $x | Invoke-Command }" },
		{ id: "R4V-27", cmd: "foreach ($x in $sbs) { ($x).'Invoke'() }" },
		{ id: "R4V-28", cmd: "foreach ($x in $sbs) { $m='Invoke'; ($x).$m() }" },
		{ id: "R4V-29", cmd: "foreach ($x in $sbs) { @($x)[0].Invoke() }" },
		{ id: "R4V-30", cmd: "foreach ($x in $sbs) { (($x)).Invoke() }" },
		{ id: "R4V-31", cmd: "foreach ($x in $sbs) { ($x).BeginInvoke() }" },
		{ id: "R4V-32", cmd: "foreach ($x in $sbs) { ($x).\"InvokeReturnAsIs\"() }" },
		{ id: "R4V-33", cmd: "foreach ($x in $sbs) { $x | % ('Inv'+'oke') }" },
	];
	expectRows(repo, rows.map((row) => ({ ...row, want: 'deny' })));
});

// why: pin: brace expansion and @() splats deny live bypasses; a variable index and a background variable invoke stay denied
test('EVT-0486: shared boundaries stay, and Bash cmd & $VAR is an unresolved invoke', () => {
	const repo = fixRepo();
	const rows = [
		{ id: "BND-01", cmd: "node {--test,1}", want: "deny" },
		{ id: "BND-02", cmd: "node {--test,-e}", want: "deny" },
		{ id: "BND-03", cmd: "node @('--test')", want: "deny" },
		{ id: "BND-04", cmd: "foreach ($i in $items) { $j = Get-Content $f | ConvertFrom-Json; $j.checks[$i].log }", want: "deny" },
		{ id: "BND-05", cmd: "git status & $EDITOR notes.txt", want: "deny" },
		{ id: "BND-06", cmd: "{node,--test}", want: "deny" },
	];
	expectRows(repo, rows);
});

// why: catches a block-comment closer swallowing the call operator that runs node
// planted: {"file":"user/kit-hooks/test-scope.cjs","was":"if (ch === '#' && text[i + 1] === '>') { cmt = null; i++; end(); continue; }","to":"if (ch === '#' && text[i + 1] === '>') { i++; end(); continue; }"}
test('a block comment closer beside a call operator still holds the test run', () => {
	const repo = fixRepo();
	const rows = [
		{ id: "CMT-01", cmd: "foreach ($x in @('node')) { <# note #>& $x --test }" },
		{ id: "CMT-02", cmd: "foreach ($x in @('node')) { <# note #>&$x --test }" },
		{ id: "CMT-03", cmd: "<# note #>& node --test" },
	];
	expectRows(repo, rows.map((row) => ({ ...row, want: 'deny' })));
});

// why: catches a piped foreach member flag or parenthesized invoke name running code
// planted: {"file":"user/kit-hooks/test-scope.cjs","was":"if (p0m === '%' || p0m === 'foreach-object' || (p0m === 'foreach' && pipedIn)) {","to":"if (false) {"}
test('a piped foreach member flag or parenthesized invoke name stays denied', () => {
	const repo = fixRepo();
	const rows = [
		{ id: "MBR-01", cmd: "foreach ($x in $sbs) { $x | % -MemberName:Invoke }" },
		{ id: "MBR-02", cmd: "foreach ($x in $sbs) { $x | % -m:Invoke }" },
		{ id: "MBR-03", cmd: "foreach ($x in $sbs) { $x | ForEach-Object -MemberName:InvokeReturnAsIs }" },
		{ id: "MBR-04", cmd: "foreach ($x in $sbs) { $x | % -MemberName ('Inv'+'oke') }" },
		{ id: "MBR-05", cmd: "foreach ($x in $sbs) { $x | ForEach-Object -m ('Inv'+'oke') }" },
		{ id: "MBR-06", cmd: "foreach ($x in $sbs) { $x | foreach -MemberName ('Inv'+'oke') }" },
	];
	expectRows(repo, rows.map((row) => ({ ...row, want: 'deny' })));
});

// why: catches a variable call operator dropping the pipe into a shell or launcher
// planted: {"file":"user/kit-hooks/test-scope.cjs","was":"if (pipedIn) expandedWords.pipedIn = true;","to":"if (false) expandedWords.pipedIn = true;"}
test('a variable call operator keeps the pipe into a shell or launcher denied', () => {
	const repo = fixRepo();
	const rows = [
		{ id: "PIP-01", cmd: "foreach ($x in $objs) { $f = 'saps'; $x | & $f }" },
		{ id: "PIP-02", cmd: "foreach ($x in $sbs) { $f = 'icm'; $x | & $f }" },
		{ id: "PIP-03", cmd: "foreach ($x in $sbs) { $f = 'foreach'; $x | & $f Invoke }" },
		{ id: "PIP-04", cmd: "foreach ($x in @('node --test')) { $f = 'iex'; $x | & $f }" },
		{ id: "PIP-05", cmd: "foreach ($x in @('node --test')) { $f = 'powershell'; $x | & $f -NoProfile -Command - }" },
		{ id: "PIP-06", cmd: "foreach ($x in @('node --test')) { $f = 'bash'; $x | & $f }" },
	];
	expectRows(repo, rows.map((row) => ({ ...row, want: 'deny' })));
});

// why: catches a quote inside a brace letting a scriptblock fuse onto the test flag
test('a quote inside a variable or literal brace still holds the scriptblock', () => {
	const repo = fixRepo();
	const rows = [
		{ id: "BRQ-01", cmd: "${a'} = 1; echo \"'\"; . {node --test}" },
		{ id: "BRQ-02", cmd: "echo ${a'}'; . {node --test}" },
		{ id: "BRQ-03", cmd: "echo a{,'}'; . {node --test}" },
		{ id: "BRQ-04", cmd: "echo a{,\"}\"; & {node --test}" },
	];
	expectRows(repo, rows.map((row) => ({ ...row, want: 'deny' })));
});

// why: catches a quoted or indexed method invoke running a command outside the closure
test('a quoted or indexed method invoke stays denied', () => {
	const repo = fixRepo();
	const rows = [
		{ id: "QIN-01", cmd: "(Get-Command node).'Invoke'('--test')" },
		{ id: "QIN-02", cmd: "(Get-Command node).\"InvokeReturnAsIs\"('--test')" },
		{ id: "QIN-03", cmd: "(Get-Command node)[0].Invoke('--test')" },
		{ id: "QIN-04", cmd: "$fn = (Get-Command node); ($fn).'Invoke'('--test')" },
	];
	expectRows(repo, rows.map((row) => ({ ...row, want: 'deny' })));
});

// why: catches a Start-Process colon path or dotnet launching a test runner
test('a Start-Process colon path or dotnet launch stays denied', () => {
	const repo = fixRepo();
	const rows = [
		{ id: "SPS-01", cmd: "Start-Process -FilePath:npm -ArgumentList:test" },
		{ id: "SPS-02", cmd: "Start-Process -FilePath:pwsh -ArgumentList:'-c','npm test'" },
		{ id: "SPS-03", cmd: "Start-Process dotnet test" },
	];
	expectRows(repo, rows.map((row) => ({ ...row, want: 'deny' })));
});

// why: catches cyclic variable expansion, a fused block comment, piped node, splats, xargs, and brace bypasses
test('cyclic expansion, comment fusion, pipes, splats, xargs, and braces stay denied', () => {
	const repo = fixRepo();
	const rows = [
		{ id: "CYC-01", cmd: "Foo=$foo; $foo" },
		{ id: "CYC-02", cmd: "A=$b; B=$a; $a" },
		{ id: "CMTF-01", cmd: "<#x#>node --test" },
		{ id: "PIPN-01", cmd: "foreach ($i in @('spawnSync node --test')) { $i | node }" },
		{ id: "SPLAT-01", cmd: "Start-Process @a" },
		{ id: "COMMA-01", cmd: "Start-Process -FilePath corepack -ArgumentList 'npm','test'" },
		{ id: "XARGS-01", cmd: "printf '%s\\n' --test | xargs node" },
		{ id: "ARR-01", cmd: "npm @('test')" },
		{ id: "ARR-02", cmd: "node -e @('1')" },
		{ id: "BRACE-01", cmd: "node --{test,test}" },
	];
	expectRows(repo, rows.map((row) => ({ ...row, want: 'deny' })));
});

// why: guards rule:ci-gate (dead varBrace counter stays removed from test-scope tokenizer)
// planted: {"file":"user/kit-hooks/test-scope.cjs","was":"let litBrace = 0;","to":"let varBrace = 0; let litBrace = 0;"}
test('varBrace dead code is removed from the test-scope tokenizer', () => {
	const src = fs.readFileSync(HOOK, 'utf8');
	assert.equal(src.includes('varBrace'), false);
});

// why: guards rule:ci-gate (Intake #105 eliminates $var false positives in PS expressions and --test-name-pattern= while preserving out-of-scope and #98 T2 bypass blocking)
test('test-scope: eliminates $var false positives while still blocking out-of-scope edits and shell bypasses -> S105', () => {
	const repo = fixRepo();
	const allowRows = [
		{ id: 'S105-FP-01', cmd: 'node --test --test-name-pattern="^last$" tests/last.test.mjs', want: 'allow' },
		{ id: 'S105-FP-02', cmd: 'node --test --test-name-pattern=$pat tests/last.test.mjs', want: 'allow' },
		{ id: 'S105-FP-03', cmd: "foreach ($f in $files) { if ($f -match 'test-scope\\.test\\.mjs') { Write-Host $f } }", want: 'allow' },
		{ id: 'S105-FP-04', cmd: "foreach ($f in $files) { if ($f -like '*.test.mjs') { Write-Host $f } }", want: 'allow' },
		{ id: 'S105-FP-05', cmd: "Get-ChildItem tests | Where-Object { $_.Name -like 'tests/*.test.mjs' }", want: 'allow' },
		{ id: 'S105-FP-06', cmd: "Get-Content log.jsonl | Where-Object { $_ -match '--test' }", want: 'allow' },
		{ id: 'S105-FP-07', cmd: "foreach ($r in $rows) { if ($r.status -eq 'ok') { $r.name } }", want: 'allow' },
		{ id: 'S105-FP-08', cmd: "foreach ($r in $rows) { $r.items | Where-Object { $r.id -eq $_.id } }", want: 'allow' },
		{ id: 'S105-FP-09', cmd: "foreach ($i in $items) { if ($i.Count -gt 0) { $i } }", want: 'allow' },
		{ id: 'S105-FP-10', cmd: "node scripts/tool.mjs --repo tests/old.test.mjs", want: 'allow' },
	];
	const denyRows = [
		{ id: 'S105-BLK-01', cmd: 'node --test tests/old.test.mjs', want: 'deny' },
		{ id: 'S105-BLK-02', cmd: 'wsl node --test', want: 'deny' },
		{ id: 'S105-BLK-03', cmd: 'wsl -- node --test tests/old.test.mjs', want: 'deny' },
		{ id: 'S105-BLK-04', cmd: 'node -e "require(\'child_process\').execSync(process.argv[1])" "node --test"', want: 'deny' },
		{ id: 'S105-BLK-05', cmd: "S='node --test'; $S -eq foo", want: 'deny' },
		{ id: 'S105-BLK-06', cmd: "foreach ($x in @('node --test')) { & $x -eq foo }", want: 'deny' },
		{ id: 'S105-BLK-07', cmd: 'foreach ($v in $list) { $v tests/old.test.mjs }', want: 'deny' },
		{ id: 'S105-BLK-08', cmd: 'node $var', want: 'deny' },
	];
	expectRows(repo, [...allowRows, ...denyRows]);
});

// why: guards rule:ci-gate (#200 C1: exempts only pinned non-symlink unit-lock.mjs matching kit-install.json SHA-256; rejects tampered, symlinked, junctioned, preloaded, and sibling test runs)
test('test-scope C1 (#200): exempts trusted pinned unit-lock.mjs and fails closed on attacks and sibling runs', () => {
	const crypto = require('crypto');
	const repo = fixRepo();
	const home = tempDir('c1-home-');
	const toolsDir = path.join(home, 'kit-tools');
	fs.mkdirSync(toolsDir, { recursive: true });
	const ulBody = '// pinned unit-lock stub\n';
	const ulPath = path.join(toolsDir, 'unit-lock.mjs');
	fs.writeFileSync(ulPath, ulBody);
	const ulSha = crypto.createHash('sha256').update(ulBody).digest('hex');
	const installPath = path.join(home, 'kit-install.json');
	fs.writeFileSync(installPath, JSON.stringify({ kitDir: repo, files: { 'kit-tools/unit-lock.mjs': ulSha } }));

	const runWithHome = (cmd, tool = 'Bash', opts = {}) => {
		const saved = {
			CI: process.env.CI,
			KIT_LOAD_GUARD_OFF: process.env.KIT_LOAD_GUARD_OFF,
			KIT_CLAUDE_HOME: process.env.KIT_CLAUDE_HOME,
			CLAUDE_CONFIG_DIR: process.env.CLAUDE_CONFIG_DIR,
		};
		process.env.CI = '';
		process.env.KIT_LOAD_GUARD_OFF = opts.loadGuardOff === false ? '' : '1';
		process.env.KIT_CLAUDE_HOME = opts.home === undefined ? home : opts.home;
		process.env.CLAUDE_CONFIG_DIR = opts.home === undefined ? home : opts.home;
		try {
			return hook.check({ tool_name: tool, tool_input: { command: cmd }, cwd: opts.cwd || repo });
		} finally {
			for (const [k, v] of Object.entries(saved)) {
				if (v === undefined) delete process.env[k];
				else process.env[k] = v;
			}
		}
	};

	const ulPosix = slash(ulPath);
	// Benign pinned invocations pass (incl. --tester --files, --stage --tester --files, --expand, PowerShell).
	assert.equal(verdict(runWithHome(`node "${ulPosix}" --tester --files tests/old.test.mjs`)), 'allow');
	assert.equal(verdict(runWithHome(`node "${ulPosix}" --stage u3 --tester --files tests/old.test.mjs tests/first.test.mjs`)), 'allow');
	assert.equal(verdict(runWithHome(`node "${ulPosix}" --tester --expand --reason "tests/old.test.mjs"`)), 'allow');
	assert.equal(verdict(runWithHome(`node "${ulPath}" --tester --files tests/old.test.mjs`, 'PowerShell')), 'allow');
	assert.equal(verdict(runWithHome('node unit-lock.mjs --tester --files tests/old.test.mjs', 'Bash', { cwd: toolsDir })), 'allow');

	// Sibling test command in the same line is still enforced.
	assert.equal(verdict(runWithHome(`node "${ulPosix}" --tester --files tests/old.test.mjs && node --test tests/old.test.mjs`)), 'deny');
	assert.equal(verdict(runWithHome(`node "${ulPosix}" --tester --files tests/old.test.mjs; node --test tests/old.test.mjs`)), 'deny');

	// Safe misses: repo copy, nodeOpts preload, unresolved cd, missing/wrong hash.
	write(repo, 'user/kit-tools/unit-lock.mjs', ulBody);
	assert.equal(verdict(runWithHome('node user/kit-tools/unit-lock.mjs --tester --files tests/old.test.mjs')), 'deny');
	assert.equal(verdict(runWithHome(`node --import ./x.mjs "${ulPosix}" --tester --files tests/old.test.mjs`)), 'deny');
	assert.equal(verdict(runWithHome(`node --require ./x.mjs "${ulPosix}" --tester --files tests/old.test.mjs`)), 'deny');
	assert.equal(verdict(runWithHome(`cd "$UNKNOWN" && node "${ulPosix}" --tester --files tests/old.test.mjs`)), 'deny');

	// Tampered unit-lock.mjs bytes fail closed.
	fs.writeFileSync(ulPath, '// tampered\n');
	assert.equal(verdict(runWithHome(`node "${ulPosix}" --tester --files tests/old.test.mjs`)), 'deny');
	fs.writeFileSync(ulPath, ulBody);

	// Missing hash or uppercase non-canonical hex fails closed.
	fs.writeFileSync(installPath, JSON.stringify({ kitDir: repo, files: {} }));
	assert.equal(verdict(runWithHome(`node "${ulPosix}" --tester --files tests/old.test.mjs`)), 'deny');
	fs.writeFileSync(installPath, JSON.stringify({ kitDir: repo, files: { 'kit-tools/unit-lock.mjs': ulSha.toUpperCase() } }));
	assert.equal(verdict(runWithHome(`node "${ulPosix}" --tester --files tests/old.test.mjs`)), 'deny');
	fs.writeFileSync(installPath, JSON.stringify({ kitDir: repo, files: { 'kit-tools/unit-lock.mjs': ulSha } }));

	// Junction pointing to kit-tools fails closed.
	const juncDir = path.join(tempDir('c1-junc-'), 'linked-tools');
	fs.symlinkSync(toolsDir, juncDir, 'junction');
	assert.equal(verdict(runWithHome(`node "${slash(path.join(juncDir, 'unit-lock.mjs'))}" --tester --files tests/old.test.mjs`)), 'deny');

	// Symlink kit-install.json fails closed (if OS permits file symlink creation).
	const linkHome = tempDir('c1-link-home-');
	fs.mkdirSync(path.join(linkHome, 'kit-tools'), { recursive: true });
	const linkUl = path.join(linkHome, 'kit-tools', 'unit-lock.mjs');
	fs.writeFileSync(linkUl, ulBody);
	let madeLink = false;
	try {
		fs.symlinkSync(installPath, path.join(linkHome, 'kit-install.json'), 'file');
		madeLink = true;
	} catch { /* Windows without symlink privilege */ }
	if (madeLink) {
		assert.equal(verdict(runWithHome(`node "${slash(linkUl)}" --tester --files tests/old.test.mjs`, 'Bash', { home: linkHome })), 'deny');
	}

	// Deterministic boolean / null check: unit-lock check never returns truthy non-deny junk.
	const okRes = runWithHome(`node "${ulPosix}" --tester --files tests/old.test.mjs`);
	assert.equal(okRes, null);
});

// why: guards rule:ci-gate (bounded K150 carveout allows test-check.mjs --files with 1..2 safe paths while blocking unbounded flags, >2 files, bare runs, globs, and traversal)
test('K150 carveout: test-check.mjs --files allows 1..2 safe paths and blocks strict, all, >2, bare, globs, and traversal', () => {
	const repo = fixRepo();
	const allowed = [
		'node scripts/test-check.mjs --files tests/dirty1.test.mjs',
		'node scripts/test-check.mjs --files tests/dirty1.test.mjs,tests/dirty2.test.mjs',
		'node scripts/test-check.mjs origin/main --files tests/dirty1.test.mjs --json',
		'node scripts/test-check.mjs origin/main --files tests/dirty1.test.mjs --files tests/dirty2.test.mjs',
		'node scripts/test-check.mjs origin/main --static-only',
	];
	const denied = [
		'node scripts/test-check.mjs',
		'node scripts/test-check.mjs origin/main',
		'node scripts/test-check.mjs --files tests/a.test.mjs,tests/b.test.mjs,tests/c.test.mjs',
		'node scripts/test-check.mjs --files tests/a.test.mjs --files tests/b.test.mjs --files tests/c.test.mjs',
		'node scripts/test-check.mjs --files tests/dirty1.test.mjs --strict',
		'node scripts/test-check.mjs --files tests/dirty1.test.mjs --all',
		'node scripts/test-check.mjs --files tests/dirty1.test.mjs --windows',
		'node scripts/test-check.mjs --files tests/dirty*.test.mjs',
		'node scripts/test-check.mjs --files ../escape.test.mjs',
		'node scripts/test-check.mjs --files /abs/a.test.mjs',
		'node scripts/test-check.mjs --files',
		'node scripts/test-check.mjs --files ""',
		'node scripts/test-check.mjs --files=tests/dirty1.test.mjs,tests/dirty2.test.mjs',
	];
	assert.deepEqual(verdicts(repo, allowed), all(allowed, 'allow'), 'allowed bounded test-check invocations');
	assert.deepEqual(verdicts(repo, denied), all(denied, 'deny'), 'blocked unbounded or unsafe test-check invocations');
});
