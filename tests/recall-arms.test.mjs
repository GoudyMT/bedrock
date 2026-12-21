// U11 (lane F, K376): the score gate runs the candidate and release arms side by side, under the load line.
// Every test runs scripts/recall-arms.mjs as a child process: KIT_LOAD_SAMPLE stands in for sampling, the probe folder
// holds a fixture login, and KIT_RECALL_SCRIPT points at a stub that records its env and args. No model call, no login.
import { test } from './harness.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import kitTemp from '../project/.claude/kit-temp.cjs';

kitTemp.sessionRoot();
const RUNNER = fileURLToPath(new URL('../scripts/recall-arms.mjs', import.meta.url));
// The kit source is the folder that holds scripts/recall-arms.mjs; the candidate arm runs that kit.
const KIT_SOURCE = path.resolve(path.dirname(RUNNER), '..');
const LOGIN_PHRASE = 'run claude, then /login, with CLAUDE_CONFIG_DIR set to';
const HOUR = 3600 * 1000;
const RELEASE_VERSION = '0.0.1-release-fixture';
const login = (expiresAt) => JSON.stringify({ claudeAiOauth: { expiresAt, refreshToken: 'fixture-refresh' } });
const QUIET = [{ cpu: 10, gpu: 10 }, { cpu: 12, gpu: 11 }, { cpu: 9, gpu: 10 }];
const LABEL = () => `arms${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
const out = (r) => `${r.stdout ?? ''}${r.stderr ?? ''}`;

// The stub stands in for scripts/recall.mjs. It records its start (argv, config folder, the login it finds there),
// can wait for the other arm to start, can rewrite its own login copy (a token refresh), saves its run the way
// recall.mjs does (a When: line in KIT_RECALL_RUNS, on success), and exits as STUB_* says.
const STUB = `import fs from 'node:fs';
import path from 'node:path';
const dir = process.env.STUB_DIR;
const name = process.argv[2];
const peer = name.startsWith('cand-') ? 'base-' + name.slice(5) : 'cand-' + name.slice(5);
const sleep = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
const credFile = path.join(process.env.CLAUDE_CONFIG_DIR || '', '.credentials.json');
const readCreds = () => (fs.existsSync(credFile) ? fs.readFileSync(credFile, 'utf8') : null);
const put = (suffix, data) => fs.writeFileSync(path.join(dir, name + suffix), JSON.stringify(data));
const startedAt = new Date().toISOString();
put('.start.json', { argv: process.argv.slice(2), claudeConfigDir: process.env.CLAUDE_CONFIG_DIR ?? null, kitClaudeHome: process.env.KIT_CLAUDE_HOME ?? null, startedAt, credentialsAtStart: readCreds() });
const finish = (exit, extra) => {
	if (exit === 0 && process.env.KIT_RECALL_RUNS) fs.writeFileSync(path.join(process.env.KIT_RECALL_RUNS, name + '.md'), '# Recall run: ' + name + '\\n\\nWhen: ' + startedAt + '\\n');
	put('.done.json', { exit, ...extra });
	process.exit(exit);
};
if (process.env.STUB_FAIL_PREFIX && name.startsWith(process.env.STUB_FAIL_PREFIX)) finish(4, {});
if (process.env.STUB_HOLD_PREFIX && name.startsWith(process.env.STUB_HOLD_PREFIX)) sleep(30000);
let sawPeer = null;
if (process.env.STUB_BARRIER) {
	fs.writeFileSync(path.join(dir, name + '.up'), '');
	const until = Date.now() + 15000;
	while (!fs.existsSync(path.join(dir, peer + '.up')) && Date.now() < until) sleep(25);
	sawPeer = fs.existsSync(path.join(dir, peer + '.up'));
}
if (process.env.STUB_REFRESH) fs.writeFileSync(credFile, 'refreshed by ' + name);
finish(sawPeer === false ? 7 : 0, { sawPeer });
`;

function setup(label) {
	const root = kitTemp.makeTemp('recall-arms-');
	const ctx = {
		label,
		home: path.join(root, 'home'),
		probe: path.join(root, 'probe'),
		release: path.join(root, 'release-kit'),
		stubDir: path.join(root, 'stub-out'),
		runs: path.join(root, 'runs'),
		stub: path.join(root, 'stub-recall.mjs'),
	};
	for (const dir of [ctx.home, ctx.probe, ctx.release, ctx.stubDir, ctx.runs]) fs.mkdirSync(dir, { recursive: true });
	fs.writeFileSync(ctx.stub, STUB);
	// The release fixture is installable the way a real kit is: install user reads its VERSION, kit.config.json and user/.
	fs.writeFileSync(path.join(ctx.release, 'VERSION'), `${RELEASE_VERSION}\n`);
	fs.writeFileSync(path.join(ctx.release, 'kit.config.json'), '{}\n');
	fs.mkdirSync(path.join(ctx.release, 'user'), { recursive: true });
	return ctx;
}

function writeLogin(ctx, text) {
	fs.writeFileSync(path.join(ctx.probe, '.credentials.json'), text);
}

function runArms(ctx, { samples = QUIET, extra = {}, timeout = 60000 } = {}) {
	const env = {
		...process.env,
		HOME: ctx.home,
		USERPROFILE: ctx.home,
		KIT_LOAD_SAMPLE: JSON.stringify(samples),
		KIT_RECALL_SCRIPT: ctx.stub,
		KIT_RECALL_RUNS: ctx.runs,
		STUB_DIR: ctx.stubDir,
		...extra,
	};
	delete env.CLAUDE_CONFIG_DIR;
	delete env.KIT_CLAUDE_HOME;
	delete env.KIT_PROBE_ROOT;
	return spawnSync(process.execPath, [RUNNER, ctx.label, '--release', ctx.release, '--probe', ctx.probe], { encoding: 'utf8', env, timeout });
}

function recordOf(ctx, prefix, suffix) {
	const file = fs.readdirSync(ctx.stubDir).find((f) => f.startsWith(prefix) && f.endsWith(suffix));
	return file ? JSON.parse(fs.readFileSync(path.join(ctx.stubDir, file), 'utf8')) : null;
}
const startOf = (ctx, prefix) => recordOf(ctx, prefix, '.start.json');
const armsStarted = (ctx) => fs.readdirSync(ctx.stubDir).filter((f) => f.endsWith('.start.json'));

// why: catches three load samples with CPU over 40% or GPU at 50% or more hold the run, exit 3, naming the reading (K376 S1)
test('three load samples with CPU over 40% or GPU at 50% or more hold the run, exit 3, naming the reading', () => {
	const ctx = setup(LABEL());
	writeLogin(ctx, login(Date.now() + HOUR));
	const cpuHot = runArms(ctx, { samples: [QUIET[0], { cpu: 45, gpu: 10 }, QUIET[2]] });
	assert.equal(cpuHot.status, 3, `CPU 45 in one sample: exit 3 expected\n${out(cpuHot)}`);
	assert.match(out(cpuHot), /45/, 'the held run does not name the CPU reading');
	assert.match(out(cpuHot), /40/, 'the held run does not name the 40% rule');
	assert.deepEqual(armsStarted(ctx), [], 'a held run started an arm');
	assert.match(cpuHot.stderr, /run it again once the build's lanes have stopped: node .*recall-arms\.mjs/, `the held run prints no retry line\n${out(cpuHot)}`); // pin: 2 the held run says how to retry

	const gpuHot = runArms(ctx, { samples: [QUIET[0], QUIET[1], { cpu: 10, gpu: 50 }] });
	assert.equal(gpuHot.status, 3, `GPU 50 in one sample: exit 3 expected\n${out(gpuHot)}`);
	assert.match(out(gpuHot), /50/, 'the held run does not name the GPU reading');
	assert.deepEqual(armsStarted(ctx), [], 'a held run started an arm');

	const nullGpuHot = runArms(ctx, { samples: [{ cpu: 45, gpu: null }, QUIET[1], QUIET[2]] });
	assert.equal(nullGpuHot.status, 3, `CPU 45 with no GPU reading: exit 3 expected\n${out(nullGpuHot)}`);
	assert.deepEqual(armsStarted(ctx), [], 'a held run started an arm');

	const edge = runArms(ctx, { samples: [{ cpu: 40, gpu: 49 }, { cpu: 40, gpu: 49 }, { cpu: 40, gpu: 49 }] });
	assert.equal(edge.status, 0, `CPU at 40 and GPU at 49 are under the line\n${out(edge)}`);
});

// why: catches under the line, the candidate and release arms start side by side, each with its own config folder (K376 S2)
test('under the line, the candidate and release arms start side by side, each with its own config folder', () => {
	const ctx = setup(LABEL());
	writeLogin(ctx, login(Date.now() + HOUR));
	const res = runArms(ctx, { extra: { STUB_BARRIER: '1' } });
	assert.equal(res.status, 0, out(res));
	const cand = startOf(ctx, 'cand-');
	const base = startOf(ctx, 'base-');
	assert.ok(cand && base, `both arms must start; started: ${armsStarted(ctx).join(', ') || 'none'}`);
	for (const prefix of ['cand-', 'base-']) {
		const done = recordOf(ctx, prefix, '.done.json');
		assert.ok(done && done.sawPeer === true, `${prefix} arm ran without its peer alive: not side by side`);
	}
	assert.notEqual(cand.claudeConfigDir, base.claudeConfigDir, 'the two arms share one config folder');
	assert.equal(cand.kitClaudeHome, cand.claudeConfigDir, 'the candidate arm KIT_CLAUDE_HOME is not its config folder');
	assert.equal(base.kitClaudeHome, base.claudeConfigDir, 'the release arm KIT_CLAUDE_HOME is not its config folder');
	const probes = path.join(ctx.home, 'kit-probes');
	for (const arm of [cand, base]) {
		assert.ok(arm.claudeConfigDir && arm.claudeConfigDir.startsWith(probes), `config folder ${arm.claudeConfigDir} is not under kit-probes`);
	}
	assert.equal(base.argv[1], ctx.release, 'the release arm does not run the --release kit folder');
	assert.equal(cand.argv[1], KIT_SOURCE, 'the candidate arm does not run the kit source folder');
});

// why: catches each arm's folder gets a fresh copy of the probe login before it starts, and the source is never written (K376 S3)
test("each arm's folder gets a fresh copy of the probe login before it starts, and the source is never written", () => {
	const ctx = setup(LABEL());
	const text = login(Date.now() + HOUR);
	writeLogin(ctx, text);
	const src = path.join(ctx.probe, '.credentials.json');
	const mtimeBefore = fs.statSync(src).mtimeMs;
	const res = runArms(ctx, { extra: { STUB_BARRIER: '1', STUB_REFRESH: '1' } });
	assert.equal(res.status, 0, out(res));
	for (const prefix of ['cand-', 'base-']) {
		const arm = startOf(ctx, prefix);
		assert.ok(arm, `${prefix} arm did not start`);
		assert.equal(arm.credentialsAtStart, text, `${prefix} arm found no fresh copy of the probe login when it started`);
	}
	assert.equal(fs.readFileSync(src, 'utf8'), text, 'the probe login source was written (a refresh spoiled it)');
	assert.equal(fs.statSync(src).mtimeMs, mtimeBefore, 'the probe login source was touched');
});

// why: catches a missing probe login or one with no refresh token stops before any arm starts, naming the /login step (K376 S3)
// renamed from: a missing or expired probe login stops before any arm starts, naming the /login step
test('a missing probe login or one with no refresh token stops before any arm starts, naming the /login step', () => {
	const cases = [
		{ what: 'no login file', text: null, named: true },
		{ what: 'a login with no refresh token', text: JSON.stringify({ claudeAiOauth: { expiresAt: Date.now() + HOUR } }), named: true, says: /no refresh token/ },
		{ what: 'an unreadable login', text: '{not json', named: false },
		{ what: 'a login with no expiry', text: JSON.stringify({ claudeAiOauth: {} }), named: false },
	];
	for (const c of cases) {
		const ctx = setup(LABEL());
		if (c.text !== null) writeLogin(ctx, c.text);
		const res = runArms(ctx);
		assert.notEqual(res.status, 0, `${c.what}: the run went on`);
		assert.deepEqual(armsStarted(ctx), [], `${c.what}: an arm started`);
		if (c.named) {
			assert.ok(out(res).includes(LOGIN_PHRASE), `${c.what}: the /login step is not named\n${out(res)}`);
			const shown = out(res).includes(ctx.probe) || out(res).includes(ctx.probe.split(path.sep).join('/'));
			assert.ok(shown, `${c.what}: the probe folder is not named\n${out(res)}`);
		}
		if (c.says) assert.match(out(res), c.says, `${c.what}: the refusal does not say why\n${out(res)}`);
	}
});

// why: catches arm runs are named cand-* and base-* with When: times on the same day, as recall-score reads them (K376 S4)
test('arm runs are named cand-* and base-* with When: times on the same day, as recall-score reads them', () => {
	const label = LABEL();
	const ctx = setup(label);
	writeLogin(ctx, login(Date.now() + HOUR));
	const when = '2026-01-01T09:00:00.000Z';
	const saved = (name) => `# Recall run: ${name}\n\nWhen: ${when}\n`;
	// Saved runs the same label already has: the highest n is 5, so this pair is n=6. The decoy label must not count.
	fs.writeFileSync(path.join(ctx.runs, `cand-${label}-2.md`), saved(`cand-${label}-2`));
	fs.writeFileSync(path.join(ctx.runs, `base-${label}-5.md`), saved(`base-${label}-5`));
	fs.writeFileSync(path.join(ctx.runs, `cand-decoy${label}-9.md`), saved(`cand-decoy${label}-9`));
	const res = runArms(ctx, { extra: { STUB_BARRIER: '1' } });
	assert.equal(res.status, 0, out(res));
	const cand = startOf(ctx, 'cand-');
	const base = startOf(ctx, 'base-');
	assert.ok(cand && base, `both arms must start; started: ${armsStarted(ctx).join(', ') || 'none'}`);
	assert.equal(cand.argv[0], `cand-${label}-6`, 'the candidate run is not one more than the highest saved n');
	assert.equal(base.argv[0], `base-${label}-6`, 'the release run is not one more than the highest saved n');
	// The saved runs' When: lines are what recall-score reads, so the same-day check reads them, not the stub clock.
	const whenOf = (name) => {
		const file = path.join(ctx.runs, `${name}.md`);
		assert.ok(fs.existsSync(file), `${name} was not saved in the runs folder`);
		const m = fs.readFileSync(file, 'utf8').match(/^When: (\S+)$/m);
		assert.ok(m, `${name} has no When: line`);
		const at = new Date(m[1]);
		assert.ok(!Number.isNaN(at.getTime()), `${name} When: is not a time: ${m[1]}`);
		return at;
	};
	assert.equal(whenOf(`cand-${label}-6`).toDateString(), whenOf(`base-${label}-6`).toDateString(), 'the saved runs were not begun on the same day');
});

// why: catches one arm failing stops the other and reports both (K376 S5)
test('one arm failing stops the other and reports both', () => {
	const label = LABEL();
	const ctx = setup(label);
	writeLogin(ctx, login(Date.now() + HOUR));
	const res = runArms(ctx, { extra: { STUB_FAIL_PREFIX: 'base-', STUB_HOLD_PREFIX: 'cand-' }, timeout: 20000 });
	assert.equal(res.signal, null, 'the runner kept waiting on the held arm after the other failed');
	assert.match(out(res), new RegExp(`arm base-${label}-1: exit 4`), 'the failed arm exit is not reported');
	assert.match(out(res), new RegExp(`arm cand-${label}-1: exit`), 'the stopped arm exit is not reported');
	assert.equal(fs.existsSync(path.join(ctx.stubDir, `cand-${label}-1.done.json`)), false, 'the held arm ran to its end');
	assert.notEqual(res.status, 0, 'one arm failed but the run exited 0');
});

// why: catches an arm starting with only the login in its folder, so recall.mjs refuses it, with no install from its own kit (S11F1)
test("each arm's config folder holds a kit-install.json from its own kit before the recall script starts", () => {
	const ctx = setup(LABEL());
	writeLogin(ctx, login(Date.now() + HOUR));
	// The release fixture is a kit folder with its own version, so an install from it reads differently from the candidate's.
	const releaseVersion = RELEASE_VERSION;
	// This stub records the folder's kit-install.json at the moment it starts, which is when recall.mjs checks the user layer.
	const probeStub = path.join(path.dirname(ctx.stub), 'stub-install-probe.mjs');
	fs.writeFileSync(probeStub, `import fs from 'node:fs';
import path from 'node:path';
const file = path.join(process.env.CLAUDE_CONFIG_DIR, 'kit-install.json');
const text = fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : null;
fs.writeFileSync(path.join(process.env.STUB_DIR, process.argv[2] + '.install.json'), JSON.stringify({ text }));
`);
	const res = runArms(ctx, { extra: { KIT_RECALL_SCRIPT: probeStub } });
	assert.equal(res.status, 0, out(res));
	const stampOf = (prefix) => {
		const rec = recordOf(ctx, prefix, '.install.json');
		assert.ok(rec, `${prefix} arm did not start`);
		assert.notEqual(rec.text, null, `${prefix} arm folder holds no kit-install.json when the recall script starts (only the login)`);
		return JSON.parse(rec.text);
	};
	const candVersion = fs.readFileSync(path.join(KIT_SOURCE, 'VERSION'), 'utf8').trim();
	assert.equal(stampOf('cand-').version, candVersion, 'the candidate arm install is not from the candidate kit');
	assert.equal(stampOf('base-').version, releaseVersion, 'the release arm install is not from the release kit');
});

// why: catches recall-arms cleanControlConfig on a symlink (U3 refused)
test('recall-arms cleanControlConfig on a symlink', { windows: 'also' }, () => {
	const root = kitTemp.makeTemp('recall-arms-control-');
	const at = (...parts) => path.join(root, ...parts);
	const folder = (...parts) => {
		fs.mkdirSync(at(...parts), { recursive: true });
		return at(...parts);
	};
	const kept = new Map();
	const file = (text, ...parts) => {
		fs.writeFileSync(at(...parts), text);
		kept.set(at(...parts), text);
		return at(...parts);
	};
	const links = [];
	const link = (target, ...parts) => {
		fs.symlinkSync(target, at(...parts), 'junction');
		links.push(at(...parts));
		return at(...parts);
	};
	// The linked target holds only the login, so being a link is the one thing wrong with the link to it.
	const target = folder('target');
	file('target login', 'target', '.credentials.json');
	const full = folder('target-full');
	file('keep me', 'target-full', 'keep.txt');
	const accepted = { empty: folder('empty'), loginOnly: folder('login-only'), missing: at('missing') };
	file('own login', 'login-only', '.credentials.json');
	// A folder reached through a linked parent is no link itself; the answer is its real path.
	folder('real-parent', 'ctl');
	accepted.linkedParent = path.join(link(folder('real-parent'), 'linked-parent'), 'ctl');
	const refused = {
		linkToLoginOnly: link(target, 'link'),
		linkToFull: link(full, 'link-full'),
		danglingLink: link(at('gone'), 'dangling'),
		notAFolder: file('plain', 'a-file'),
		holdsLink: folder('holds-link'),
		loginIsLink: folder('login-is-link'),
		extraFile: folder('extra-file'),
		otherFileOnly: folder('other-file'),
		subFolder: folder('sub-folder'),
		loginIsFolder: folder('login-is-folder'),
		loginIsHardLink: folder('login-is-hard-link'),
	};
	// A hard link is a plain file by every type check, yet a write to it changes the file outside the folder.
	const outside = file('outside login', 'outside-login.json');
	const hardLogin = at('login-is-hard-link', '.credentials.json');
	fs.linkSync(outside, hardLogin);
	assert.equal(fs.statSync(hardLogin).nlink, 2, 'fixture: the login is not a hard link');
	link(full, 'holds-link', 'sub');
	link(target, 'login-is-link', '.credentials.json');
	file('login', 'extra-file', '.credentials.json');
	file('{}', 'extra-file', 'settings.json');
	file('{}', 'other-file', 'settings.json');
	folder('sub-folder', 'projects');
	folder('login-is-folder', '.credentials.json');

	// The call runs in a child, so importing the script can never run its command inside the test process.
	const child = [
		'const m = await import(process.env.ARMS_URL);',
		"const out = { exported: typeof m.cleanControlConfig === 'function', results: {} };",
		'for (const [key, dir] of out.exported ? Object.entries(JSON.parse(process.env.ARMS_CASES)) : []) {',
		'  try { out.results[key] = { path: m.cleanControlConfig(dir) }; }',
		'  catch (e) { out.results[key] = { isError: e instanceof Error, message: String(e && e.message) }; }',
		'}',
		'console.log(JSON.stringify(out));',
	].join('\n');
	const home = folder('home');
	const res = spawnSync(process.execPath, ['--input-type=module', '-e', child], {
		encoding: 'utf8',
		timeout: 60000,
		env: { ...process.env, HOME: home, USERPROFILE: home, ARMS_URL: new URL('../scripts/recall-arms.mjs', import.meta.url).href, ARMS_CASES: JSON.stringify({ ...accepted, ...refused }) },
	});
	const printed = (res.stdout ?? '').split('\n').find((l) => l.startsWith('{"exported"'));
	assert.ok(printed, `the child printed no result\n${out(res)}`);
	const got = JSON.parse(printed);
	assert.equal(got.exported, true, 'cleanControlConfig is not exported');
	assert.doesNotMatch(res.stderr, /usage:/, 'import ran the command');
	assert.equal(res.status, 0, `import changed the exit code\n${out(res)}`);

	for (const key of Object.keys(refused)) {
		const result = got.results[key];
		assert.equal(result.isError, true, `${key}: not refused: ${JSON.stringify(result)}`);
		assert.match(result.message, /refused/, `${key}: wrong error text`);
	}
	assert.match(got.results.loginIsHardLink.message, /control config refused/, 'hard-linked login: wrong refusal text');
	for (const [key, dir] of Object.entries(accepted)) {
		const result = got.results[key];
		assert.equal(typeof result.path, 'string', `${key}: expected a path: ${JSON.stringify(result)}`);
		assert.ok(fs.existsSync(dir) && fs.statSync(dir).isDirectory(), `${key}: no folder there`);
		assert.equal(fs.realpathSync.native(result.path), fs.realpathSync.native(dir), `${key}: wrong folder returned`);
	}
	assert.ok(!got.results.linkedParent.path.includes('linked-parent'), `linked parent: not the real path: ${got.results.linkedParent.path}`);
	// Nothing is deleted, nothing behind a link is touched, and a dangling link gets no target made for it.
	for (const [name, text] of kept) {
		assert.ok(fs.existsSync(name), `deleted: ${name}`);
		assert.equal(fs.readFileSync(name, 'utf8'), text, `changed: ${name}`);
	}
	for (const name of links) {
		assert.ok(fs.lstatSync(name, { throwIfNoEntry: false })?.isSymbolicLink(), `link gone: ${name}`);
	}
	assert.deepEqual(fs.readdirSync(target), ['.credentials.json'], 'the linked target gained an entry');
	assert.deepEqual(fs.readdirSync(full), ['keep.txt'], 'the full target gained an entry');
	assert.equal(fs.existsSync(at('gone')), false, 'a dangling link target was made');
});

// why: catches recall-arms path compare on two letter cases (U3 case-folded)
test('recall-arms path compare on two letter cases', () => {
	const root = kitTemp.makeTemp('recall-arms-case-');
	// Neither spelling exists, so no file system can answer the case question for the code.
	const upper = path.join(root, 'no-such', 'Folder');
	const lower = path.join(root, 'no-such', 'folder');
	// A path that exists is compared by its real name, so a link and its target are one place.
	const real = path.join(root, 'real');
	const linked = path.join(root, 'linked');
	fs.mkdirSync(real);
	fs.symlinkSync(real, linked, 'junction');
	const cases = {
		win32: [upper, lower, 'win32'],
		linux: [upper, lower, 'linux'],
		darwin: [upper, lower, 'darwin'],
		same: [upper, upper, 'linux'],
		resolved: [`${upper}${path.sep}x${path.sep}..`, upper, 'linux'],
		different: [upper, path.join(root, 'no-such', 'Other'), 'win32'],
		linkedReal: [linked, real, 'linux'],
		byDefault: [upper, lower],
	};
	const child = [
		'const m = await import(process.env.ARMS_URL);',
		"const out = { exported: typeof m.samePath === 'function', results: {} };",
		'for (const [key, args] of out.exported ? Object.entries(JSON.parse(process.env.ARMS_CASES)) : []) out.results[key] = m.samePath(...args);',
		'console.log(JSON.stringify(out));',
	].join('\n');
	const res = spawnSync(process.execPath, ['--input-type=module', '-e', child], {
		encoding: 'utf8',
		timeout: 60000,
		env: { ...process.env, HOME: root, USERPROFILE: root, ARMS_URL: new URL('../scripts/recall-arms.mjs', import.meta.url).href, ARMS_CASES: JSON.stringify(cases) },
	});
	const printed = (res.stdout ?? '').split('\n').find((l) => l.startsWith('{"exported"'));
	assert.ok(printed, `the child printed no result\n${out(res)}`);
	const got = JSON.parse(printed);
	assert.equal(got.exported, true, 'samePath is not exported');
	assert.doesNotMatch(res.stderr, /usage:/, 'import ran the command');
	assert.equal(res.status, 0, `import changed the exit code\n${out(res)}`);
	assert.deepEqual(got.results, {
		win32: true,
		linux: false,
		darwin: false,
		same: true,
		resolved: true,
		different: false,
		linkedReal: true,
		byDefault: process.platform === 'win32',
	}, 'case folds on win32 only');
});

// why: guards rule:security-standards - EVT-0288 + SPOF-01 v2 Arm 3a (U5): recall-arms.mjs runs each of the four vendors off its own sign-in, never the Claude .credentials.json OAuth file, and no vendor's arm carries another vendor's token or any stored API key
test('U5 recall-arms.mjs: all four vendors off .credentials.json OAuth, with no OAuth token or API key leaking across vendors', async (t) => {
const U5_ARMS_URL = new URL('../scripts/recall-arms.mjs', import.meta.url).href;
assert.equal(typeof (await import(U5_ARMS_URL)).recallArmEnvForProvider, 'function', 'recall-arms.mjs exports recallArmEnvForProvider');
const U5_PROVIDERS = ['anthropic', 'google', 'openai', 'xai'];
const U5_KEYS = ['ANTHROPIC' + '_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'GEMINI_API_KEY', 'GOOGLE_API_KEY', 'OPENAI_API_KEY', 'XAI_API_KEY'];
const u5Env = () => ({ PATH: 'p', ...Object.fromEntries(U5_KEYS.map((k) => [k, `fixture-${k.toLowerCase()}`])), CLAUDE_CODE_OAUTH_TOKEN: 'fixture-oauth', CLAUDE_CONFIG_DIR: 'fixture-claude-dir', KIT_CLAUDE_HOME: 'fixture-claude-dir' });
assert.equal((await import(U5_ARMS_URL)).recallArmEnvForProvider('google', u5Env(), { configDir: 'fixture-arm-config' }).configEnv, null, 'google (agy.exe) uses configEnv: null');

// why: catches an arm env builder that knows only Claude, leaves a stored API key of any vendor in an arm, or hands the Claude OAuth token or config folder to another vendor's CLI
await t.test('U5 recallArmEnvForProvider builds each vendor\'s arm env with its own config folder, strips every API key, and keeps the Claude OAuth token and folder from other vendors', async () => {
	const m = await import(U5_ARMS_URL);
	assert.equal(typeof m.recallArmEnvForProvider, 'function', 'recall-arms.mjs exports recallArmEnvForProvider');
	const dir = 'fixture-arm-config';
	const claude = m.recallArmEnvForProvider('anthropic', u5Env(), { configDir: dir });
	assert.equal(claude.loginFile, '.credentials.json', 'anthropic keeps its own login file');
	assert.equal(claude.configEnv, 'CLAUDE_CONFIG_DIR');
	assert.equal(claude.env.CLAUDE_CONFIG_DIR, dir);
	assert.equal(claude.env.KIT_CLAUDE_HOME, dir);
	const legacy = m.recallArmEnv({}, 'cand');
	for (const k of ['CLAUDE_CODE_PROMPT_CACHE_TTL', 'CLAUDE_CODE_SUBAGENT_PROMPT_CACHE_TTL', 'CLAUDE_CODE_DISABLE_MCP_TASKS', 'BASH_MAX_OUTPUT_LENGTH', 'CLAUDE_CODE_EXPERIMENTAL_CODE_MODE']) assert.equal(claude.env[k], legacy[k], `anthropic keeps ${k} as recallArmEnv sets it`);
	for (const p of U5_PROVIDERS) {
		const got = m.recallArmEnvForProvider(p, { ...u5Env(), USERPROFILE: 'fixture-owner-home', HOME: 'fixture-owner-home' }, { configDir: dir });
		for (const k of U5_KEYS) assert.equal(Object.hasOwn(got.env, k), false, `${p}: ${k} is stripped from the arm`);
		if (p === 'google') {
			assert.equal(got.loginFile, null, 'google (agy.exe) has loginFile: null');
			assert.equal(got.configEnv, null, 'google (agy.exe) has configEnv: null so otherHomes never strips USERPROFILE/HOME');
			assert.equal(got.env.USERPROFILE, dir, 'google isolates USERPROFILE to armHome');
			assert.equal(got.env.HOME, dir, 'google isolates HOME to armHome');
			assert.equal(got.env.AGY_CLI_DISABLE_AUTO_UPDATE, 'true', 'google keeps AGY_CLI_DISABLE_AUTO_UPDATE=true');
		} else {
			assert.equal(got.env[got.configEnv], dir, `${p}: its own config folder is set`);
			assert.equal(got.env.USERPROFILE, 'fixture-owner-home', `${p}: preserves USERPROFILE (R2-b)`);
			assert.equal(got.env.HOME, 'fixture-owner-home', `${p}: preserves HOME (R2-b)`);
		}
		if (p === 'anthropic') continue;
		assert.notEqual(got.loginFile, '.credentials.json', `${p}: never signs in from the Claude .credentials.json`);
		assert.notEqual(got.configEnv, 'CLAUDE_CONFIG_DIR', `${p}: its own config variable`);
		for (const k of ['CLAUDE_CODE_OAUTH_TOKEN', 'CLAUDE_CONFIG_DIR', 'KIT_CLAUDE_HOME']) assert.equal(Object.hasOwn(got.env, k), false, `${p}: the Claude ${k} does not leak into its arm`);
		assert.ok(got.stripped.includes('CLAUDE_CODE_OAUTH_TOKEN'), `${p}: the stripped list names the Claude OAuth token`);
	}
	assert.throws(() => m.recallArmEnvForProvider('mistral', u5Env(), { configDir: dir }), /provider/i, 'an unknown provider is refused');
});

// why: catches a probe login check that reads .credentials.json for every vendor, so a Claude login passes as a Gemini, Codex or Grok sign-in, or one vendor's arms start on another's account
await t.test('U5 probeLoginFault reads each vendor\'s own login file and never takes a Claude .credentials.json for another vendor', async () => {
	const m = await import(U5_ARMS_URL);
	assert.equal(typeof m.probeLoginFault, 'function', 'recall-arms.mjs exports probeLoginFault');
	const probe = kitTemp.makeTemp('u5-arms-probe-');
	fs.writeFileSync(path.join(probe, '.credentials.json'), login(Date.now() + HOUR));
	assert.equal(m.probeLoginFault(probe, 'anthropic'), null, 'a Claude login with a refresh token passes for anthropic');
	assert.equal(m.probeLoginFault(probe), null, 'anthropic stays the default provider');
	const stubUnauth = { spawn: () => ({ status: 1, stdout: '', stderr: 'not logged in' }), agyBin: 'agy' };
	for (const p of ['google', 'openai', 'xai']) {
		const fault = m.probeLoginFault(probe, p, stubUnauth);
		assert.equal(typeof fault, 'string', `${p}: a Claude .credentials.json alone is not its login`);
	}
	const bare = kitTemp.makeTemp('u5-arms-bare-');
	assert.match(String(m.probeLoginFault(bare, 'anthropic')), /no probe login/i, 'no login file is still a fault');
	assert.throws(() => m.probeLoginFault(probe, 'mistral'), /provider/i, 'an unknown provider is refused');
});
});

// why: guards rule:instruments-and-evals - EVT-0405 D2 USAGE --provider parity, Intake #133 M4 native --no-kit and --cues-off multi-arm support, --out-dir/--concurrency bounds, and EVT-0416 --auto-default
test('U4 recall-arms.mjs: EVT-0405 D2 USAGE --provider, Intake #133 M4 native --no-kit/--cues-off/--out-dir, and EVT-0416 --auto-default', async () => {
	const m = await import(new URL('../scripts/recall-arms.mjs', import.meta.url).href);
	assert.equal(typeof m.parseArmsArgs, 'function', 'recall-arms.mjs exports parseArmsArgs');
	assert.equal(typeof m.USAGE, 'string', 'recall-arms.mjs exports USAGE');
	assert.match(m.USAGE, /--provider\b/, 'EVT-0405 D2: USAGE must document --provider');
	assert.match(m.USAGE, /--no-kit\b/, 'M4: USAGE documents --no-kit');
	assert.match(m.USAGE, /--cues-off\b/, 'M4: USAGE documents --cues-off');

	const bad = spawnSync(process.execPath, [RUNNER], { encoding: 'utf8' });
	assert.equal(bad.status, 2);
	assert.match(bad.stderr, /--provider\b/, 'CLI usage error names --provider');

	const outDir = kitTemp.makeTemp('u4-arms-out-');
	const parsed = m.parseArmsArgs(['lbl1', '--release', '/tmp/rel', '--probe', '/tmp/prb', '--provider', 'google', '--no-kit', '--cues-off', '--out-dir', outDir, '--concurrency', '4']);
	assert.ok(parsed, 'parseArmsArgs accepts M4 and EVT-0416 flags');
	assert.equal(parsed.provider, 'google');
	assert.equal(parsed.noKit, true);
	assert.equal(parsed.cuesOff, true);
	assert.equal(parsed.concurrency, 4);
	assert.equal(path.resolve(parsed.outDir), path.resolve(outDir));
	assert.equal(m.parseArmsArgs(['lbl1', '--release', '/tmp/rel', '--probe', '/tmp/prb', '--concurrency', '9']), null, 'Intake #150: C > POOL_CONCURRENCY_MAX refused');
	const autoParsed = m.parseArmsArgs(['lbl1', '--release', '/tmp/rel', '--probe', '/tmp/prb', '--auto-default']);
	assert.ok(autoParsed && autoParsed.autoDefault === true, 'EVT-0416 --auto-default flag accepted');

	// Live stub run with native --no-kit and --cues-off arms: control arm gets --no-kit, cues-off arm gets KIT_RULE_CUES=off.
	const ctx = setup(LABEL());
	writeLogin(ctx, login(Date.now() + HOUR));
	const multiStub = path.join(path.dirname(ctx.stub), 'stub-m4.mjs');
	fs.writeFileSync(multiStub, `import fs from 'node:fs';
import path from 'node:path';
const name = process.argv[2];
fs.writeFileSync(path.join(process.env.STUB_DIR, name + '.m4.json'), JSON.stringify({
	argv: process.argv.slice(2),
	cues: process.env.KIT_RULE_CUES || null,
	hasInstall: fs.existsSync(path.join(process.env.CLAUDE_CONFIG_DIR || '', 'kit-install.json')),
}));
`);
	const res = spawnSync(process.execPath, [RUNNER, ctx.label, '--release', ctx.release, '--probe', ctx.probe, '--no-kit', '--cues-off', '--out-dir', outDir], {
		encoding: 'utf8',
		env: {
			...process.env,
			HOME: ctx.home,
			USERPROFILE: ctx.home,
			KIT_LOAD_SAMPLE: JSON.stringify(QUIET),
			KIT_RECALL_SCRIPT: multiStub,
			KIT_RECALL_RUNS: ctx.runs,
			STUB_DIR: ctx.stubDir,
		},
	});
	assert.equal(res.status, 0, out(res));
	const ctrl = recordOf(ctx, 'control-', '.m4.json');
	const cuesOff = recordOf(ctx, 'cuesoff-', '.m4.json');
	assert.ok(ctrl, 'native --no-kit control arm ran');
	assert.ok(ctrl.argv.includes('--no-kit'), 'control arm passes --no-kit to recall.mjs');
	assert.equal(ctrl.hasInstall, false, 'control arm does not install user kit layer');
	assert.ok(cuesOff, 'native --cues-off arm ran');
	assert.equal(cuesOff.cues, 'off', 'cues-off arm sets KIT_RULE_CUES=off');
	assert.ok(cuesOff.argv.includes('--out-dir'), 'arms forward --out-dir to persist outside temp');
});

// why: guards rule:security-standards (Intake #150 P1 createKitProbeSlot must clone kit-install.json + login under ~/kit-probes/, refuse bare os.tmpdir(), and refuse slots missing kit-install.json)
test('U1 recall-arms createKitProbeSlot clones user-kit slot under kit-probes and refuses bare tmpdir or missing kit-install.json', async () => {
	const m = await import(new URL('../scripts/recall-arms.mjs', import.meta.url).href);
	assert.equal(typeof m.createKitProbeSlot, 'function', 'recall-arms exports createKitProbeSlot');
	const root = kitTemp.makeTemp('u1-slot-');
	const probe = path.join(root, 'probe');
	const template = path.join(root, 'installed-template');
	const probesBase = path.join(root, 'kit-probes');
	fs.mkdirSync(probe, { recursive: true });
	fs.mkdirSync(template, { recursive: true });
	fs.writeFileSync(path.join(probe, '.credentials.json'), login(Date.now() + 2 * HOUR));
	fs.writeFileSync(path.join(template, 'kit-install.json'), JSON.stringify({ version: '2.3.4' }));

	const slot = m.createKitProbeSlot({
		probeDir: probe,
		baseRoot: probesBase,
		installedSourceDir: template,
		prefix: 'wording',
	});
	assert.ok(fs.existsSync(slot.kitInstallPath), 'slot carries kit-install.json');
	assert.ok(fs.existsSync(slot.loginPath), 'slot carries copied .credentials.json');
	slot.cleanup();
	assert.equal(fs.existsSync(slot.slotDir), false, 'cleanup removes slot dir');
	assert.equal(fs.existsSync(path.join(probe, '.credentials.json')), true, 'probe login untouched');

	// Refuse bare os.tmpdir().
	const os = await import('node:os');
	assert.throws(() => m.createKitProbeSlot({
		probeDir: probe,
		baseRoot: os.tmpdir(),
		installedSourceDir: template,
	}), /bare os\.tmpdir/i);

	// Refuse installedSourceDir missing kit-install.json.
	const emptyTemplate = path.join(root, 'empty-template');
	fs.mkdirSync(emptyTemplate, { recursive: true });
	assert.throws(() => m.createKitProbeSlot({
		probeDir: probe,
		baseRoot: probesBase,
		installedSourceDir: emptyTemplate,
	}), /kit-install\.json/i);
});
