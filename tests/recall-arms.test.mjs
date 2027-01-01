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

// Intake #166 (V241-PATCH U5): universal Node agy probe sign-in helper (--login), 3-point zero-token-read differential proof,
// pre-mkdir ancestor junction/home protection (7/7 spellings + dev:ino), unified 5/5 caller env contract, and no PowerShell fallback.

function makeFakeAgyBin(root, logFile, mode = 'file-ok') {
	const binDir = path.join(root, 'fake-bin');
	fs.mkdirSync(binDir, { recursive: true });
	const preload = path.join(root, 'fake-agy-preload.cjs');
	const body = `
const fs = require('node:fs');
const path = require('node:path');
const isWin = process.platform === 'win32';
const isFakeAgy = isWin
	? path.basename(process.execPath).toLowerCase() === 'agy.exe'
	: process.env.FAKE_AGY_DIRECT === '1';
if (isFakeAgy) {
	const rawArgs = isWin ? [path.basename(process.argv[1] || ''), ...process.argv.slice(2)] : process.argv.slice(2);
	const mode = process.env.FAKE_AGY_MODE || 'file-ok';
	const home = process.env.USERPROFILE || process.env.HOME || '';
	const force = process.env.AGY_CLI_FORCE_FILE_TOKEN_STORAGE || '';
	const logFile = process.env.FAKE_AGY_LOG;
	if (logFile) {
		fs.appendFileSync(logFile, JSON.stringify({
			argv: rawArgs,
			cwd: process.cwd(),
			home,
			force,
			disableAutoUpdate: process.env.AGY_CLI_DISABLE_AUTO_UPDATE || null,
			noDefaultCwd: process.env.NoDefaultCurrentDirectoryInExePath || null,
			hasApiKey: Boolean(process.env.GEMINI_API_KEY || process.env.GOOGLE_API_KEY || process.env.ANTHROPIC_API_KEY || process.env.OPENAI_API_KEY || process.env.XAI_API_KEY),
			hasAntigravity: Object.keys(process.env).some((k) => k.toUpperCase().startsWith('ANTIGRAVITY_')),
		}) + '\\n');
	}
	const isStatus = rawArgs[0] === 'login' && rawArgs[1] === '--status';
	const isLogin = rawArgs[0] === 'login' && rawArgs.length === 1;
	const geminiDir = path.join(home, '.gemini');
	const credFile = path.join(geminiDir, 'oauth_creds.json');
	const extraState = path.join(geminiDir, 'extra_state.json');
	const altFile = path.join(home, '.other-auth.json');
	if (isLogin) {
		if (mode === 'login-fail') process.exit(1);
		if (mode === 'status-fail') process.exit(0);
		if (mode === 'keychain-leak') process.exit(0);
		if (mode === 'seed-no-file') {
			fs.writeFileSync(altFile, JSON.stringify({ ok: true }));
			process.exit(0);
		}
		if (mode === 'seed-extra-state') {
			fs.mkdirSync(geminiDir, { recursive: true });
			fs.writeFileSync(credFile, JSON.stringify({ synthetic: 'cred' }));
			fs.writeFileSync(extraState, JSON.stringify({ required: true }));
			process.exit(0);
		}
		fs.mkdirSync(geminiDir, { recursive: true });
		fs.writeFileSync(credFile, JSON.stringify({ synthetic: 'cred' }));
		fs.writeFileSync(path.join(geminiDir, 'settings.json'), JSON.stringify({ theme: 'dark' }));
		process.exit(0);
	}
	if (isStatus) {
		if (mode === 'keychain-only') {
			process.exit(force ? 1 : 0);
		}
		if (mode === 'keychain-leak') {
			process.exit(0);
		}
		if (mode === 'seed-no-file') {
			process.exit(force === 'true' && fs.existsSync(altFile) ? 0 : 1);
		}
		if (mode === 'seed-extra-state') {
			process.exit(force === 'true' && fs.existsSync(credFile) && fs.existsSync(extraState) ? 0 : 1);
		}
		process.exit(force === 'true' && fs.existsSync(credFile) ? 0 : 1);
	}
	process.exit(2);
}
`;
	fs.writeFileSync(preload, body);
	const pathKey = Object.keys(process.env).find((k) => k.toUpperCase() === 'PATH') || 'PATH';
	if (process.platform === 'win32') {
		const exe = path.join(binDir, 'agy.exe');
		try { fs.linkSync(process.execPath, exe); } catch { fs.copyFileSync(process.execPath, exe); }
		return {
			binDir,
			env: {
				[pathKey]: `${binDir}${path.delimiter}${process.env[pathKey] || ''}`,
				NODE_OPTIONS: `--require=${preload}`,
				FAKE_AGY_LOG: logFile,
				FAKE_AGY_MODE: mode,
			},
		};
	}
	const sh = path.join(binDir, 'agy');
	fs.writeFileSync(sh, `#!/usr/bin/env node\nprocess.env.FAKE_AGY_DIRECT = '1';\nrequire(${JSON.stringify(preload)});\n`, { mode: 0o755 });
	fs.chmodSync(sh, 0o755);
	return {
		binDir,
		env: {
			[pathKey]: `${binDir}${path.delimiter}${process.env[pathKey] || ''}`,
			FAKE_AGY_LOG: logFile,
			FAKE_AGY_MODE: mode,
		},
	};
}

// why: catches login -> arms run parity drift across preflight, pre-refresh, 3 arms (cand/base/control), and unified 5/5 caller env contract (#166)
test('U5 #166 --login signs in probe and next google arms run keeps preflight, pre-refresh, all 3 arms, and 5/5 callers signed in with no env var set', async () => {
	const ctx = setup(LABEL());
	const logFile = path.join(ctx.stubDir, 'fake-agy.jsonl');
	const fakeAgy = makeFakeAgyBin(path.dirname(ctx.stub), logFile, 'file-ok');
	const baseEnv = {
		...process.env,
		...fakeAgy.env,
		HOME: ctx.home,
		USERPROFILE: ctx.home,
		GEMINI_API_KEY: ['AIza', 'SyFixtureGoogleKey1234567890abcdef'].join(''),
		GOOGLE_API_KEY: ['AIza', 'SyFixtureGoogleKey9876543210abcdef'].join(''),
		KIT_ALLOW_API_KEY_BILLING: '1',
		ANTIGRAVITY_AGENT: '1',
		KIT_AGY_HOME: 'stale-outer-agy-home',
	};
	delete baseEnv.AGY_CLI_FORCE_FILE_TOKEN_STORAGE;

	const loginRun = spawnSync(process.execPath, [RUNNER, '--login', '--provider', 'google', '--probe', ctx.probe], {
		encoding: 'utf8',
		env: baseEnv,
	});
	assert.equal(loginRun.status, 0, `--login must succeed\n${out(loginRun)}`);
	assert.equal(fs.existsSync(path.join(ctx.probe, '.gemini', 'oauth_creds.json')), true, 'probe holds oauth_creds.json');
	const loginCalls = fs.readFileSync(logFile, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
	assert.equal(loginCalls.length, 4, 'login + 3 differential status checks must run');
	assert.deepEqual(loginCalls[0].argv, ['login']);
	for (const call of loginCalls) {
		assert.equal(path.resolve(call.cwd).toLowerCase(), path.resolve(path.dirname(process.execPath)).toLowerCase(), 'agy runs from SAFE_CWD');
		assert.equal(call.noDefaultCwd, '1', 'NoDefaultCurrentDirectoryInExePath=1 pinned');
		assert.equal(call.hasApiKey, false, 'no API key reaches agy even with KIT_ALLOW_API_KEY_BILLING=1');
		assert.equal(call.hasAntigravity, false, 'ANTIGRAVITY_* scrubbed');
		assert.equal(call.force, 'true', 'file token storage enabled during login and differential proof');
	}
	assert.equal(fs.existsSync(loginCalls[2].home), false, 'differential check folder is always removed');

	// Now run cand + base + control (--no-kit) with KIT_FORCE_PRE_REFRESH=1 and NO AGY_CLI_FORCE_FILE_TOKEN_STORAGE set.
	const agyArmStub = path.join(path.dirname(ctx.stub), 'stub-agy-arm.mjs');
	fs.writeFileSync(agyArmStub, `import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
const name = process.argv[2];
const agyHome = process.env.KIT_AGY_HOME || '';
const st = spawnSync('agy', ['login', '--status'], {
	cwd: path.dirname(process.execPath),
	shell: false,
	encoding: 'utf8',
	env: { ...process.env, USERPROFILE: agyHome, HOME: agyHome, NoDefaultCurrentDirectoryInExePath: '1' },
});
fs.writeFileSync(path.join(process.env.STUB_DIR, name + '.agy.json'), JSON.stringify({
	agyHome,
	force: process.env.AGY_CLI_FORCE_FILE_TOKEN_STORAGE || null,
	disableAutoUpdate: process.env.AGY_CLI_DISABLE_AUTO_UPDATE || null,
	hasCred: fs.existsSync(path.join(agyHome, '.gemini', 'oauth_creds.json')),
	hasSettings: fs.existsSync(path.join(agyHome, '.gemini', 'settings.json')),
	status: st.status,
}));
process.exit(st.status === 0 ? 0 : 4);
`);
	const runEnv = {
		...process.env,
		...fakeAgy.env,
		HOME: ctx.home,
		USERPROFILE: ctx.home,
		KIT_LOAD_SAMPLE: JSON.stringify(QUIET),
		KIT_RECALL_SCRIPT: agyArmStub,
		KIT_RECALL_RUNS: ctx.runs,
		STUB_DIR: ctx.stubDir,
		KIT_FORCE_PRE_REFRESH: '1',
	};
	delete runEnv.AGY_CLI_FORCE_FILE_TOKEN_STORAGE;
	delete runEnv.KIT_AGY_HOME;
	const armsRun = spawnSync(process.execPath, [RUNNER, ctx.label, '--release', ctx.release, '--probe', ctx.probe, '--provider', 'google', '--no-kit'], {
		encoding: 'utf8',
		env: runEnv,
	});
	assert.equal(armsRun.status, 0, `google arms run after --login must succeed\n${out(armsRun)}`);
	for (const prefix of ['cand-', 'base-', 'control-']) {
		const rec = recordOf(ctx, prefix, '.agy.json');
		assert.ok(rec, `${prefix} arm must run`);
		assert.equal(rec.status, 0, `${prefix} arm must be signed in`);
		assert.equal(rec.force, 'true', `${prefix} arm automatically enables file token storage`);
		assert.equal(rec.disableAutoUpdate, 'true', `${prefix} arm disables auto-update`);
		assert.equal(rec.hasCred, true, `${prefix} arm receives sign-in file`);
		assert.equal(rec.hasSettings, false, `${prefix} arm is seeded with sign-in files only (no settings.json)`);
	}

	// Verify 5/5 caller env contract: preflight, pre-refresh, recall.mjs, recall-behave sync, recall-behave async all agree.
	const armsMod = await import(new URL('../scripts/recall-arms.mjs', import.meta.url).href);
	const authMod = await import(new URL('../scripts/recall-auth.mjs', import.meta.url).href);
	const recallMod = await import(new URL('../scripts/recall.mjs', import.meta.url).href);
	const behaveMod = await import(new URL('../scripts/recall-behave.mjs', import.meta.url).href);
	const pick5 = (e) => ({
		USERPROFILE: e.USERPROFILE,
		HOME: e.HOME,
		AGY_CLI_DISABLE_AUTO_UPDATE: e.AGY_CLI_DISABLE_AUTO_UPDATE,
		AGY_CLI_FORCE_FILE_TOKEN_STORAGE: e.AGY_CLI_FORCE_FILE_TOKEN_STORAGE,
		ANTIGRAVITY_AGENT: e.ANTIGRAVITY_AGENT ?? null,
		GEMINI_HOME: e.GEMINI_HOME ?? null,
		KIT_AGY_HOME: e.KIT_AGY_HOME ?? null,
	});
	const dirtyCaller = { PATH: 'p', USERPROFILE: ctx.home, HOME: ctx.home, ANTIGRAVITY_AGENT: '1', GEMINI_HOME: 'bad', KIT_AGY_HOME: 'bad' };
	const preflightEnv = armsMod.recallArmEnvForProvider('google', dirtyCaller, { configDir: ctx.probe }).env;
	let preRefreshEnv = null;
	authMod.readProbeExpiry(ctx.probe, 'google', {
		env: preflightEnv,
		spawn: (_b, _a, o) => { preRefreshEnv = o.env; return { status: 0, stdout: 'ok', stderr: '' }; },
	});
	const armChildEnv = { ...preflightEnv, KIT_AGY_HOME: ctx.probe, USERPROFILE: ctx.home, HOME: ctx.home };
	let recallEnv = null;
	recallMod.askAll({
		qs: [{ n: 1, q: 'ping', key: 'ok' }],
		projectDir: ctx.release,
		provider: 'google',
		model: 'gemini-4-neon',
		env: armChildEnv,
		agyProbe: ({ env: e }) => { recallEnv = e; return { ok: true, exitCode: 0, strikes: 0 }; },
		run: () => ({ status: 0, stdout: 'ok', stderr: '' }),
	});
	let behaveSyncEnv = null;
	behaveMod.runScenario({
		s: { id: 'S1', prompt: 'hi', checks: [] },
		dir: ctx.release,
		home: ctx.home,
		provider: 'google',
		model: 'gemini-4-neon',
		env: armChildEnv,
		agyProbe: ({ env: e }) => { behaveSyncEnv = e; return { ok: true, exitCode: 0, strikes: 0 }; },
		run: () => ({ status: 0, stdout: '', stderr: '' }),
	});
	let behaveAsyncEnv = null;
	await behaveMod.runScenarioAsync({
		s: { id: 'S1', prompt: 'hi', checks: [] },
		dir: ctx.release,
		home: ctx.home,
		provider: 'google',
		model: 'gemini-4-neon',
		env: armChildEnv,
		agyProbe: ({ env: e }) => { behaveAsyncEnv = e; return { ok: true, exitCode: 0, strikes: 0 }; },
		runAsync: async () => ({ status: 0, stdout: '', stderr: '' }),
	});
	const expected = pick5(preflightEnv);
	assert.equal(expected.AGY_CLI_FORCE_FILE_TOKEN_STORAGE, 'true');
	assert.deepEqual(pick5(preRefreshEnv), expected, 'pre-refresh agrees with preflight');
	assert.deepEqual(pick5(recallEnv), expected, 'recall.mjs agrees with preflight');
	assert.deepEqual(pick5(behaveSyncEnv), expected, 'recall-behave sync agrees with preflight');
	assert.deepEqual(pick5(behaveAsyncEnv), expected, 'recall-behave async agrees with preflight');
});

// why: catches forcing AGY_CLI_FORCE_FILE_TOKEN_STORAGE everywhere and signing out OS keychain-backed Google probes (#166)
// planted: {"file":"scripts/recall-auth.mjs","was":"if (keepForce) probeEnv.AGY_CLI_FORCE_FILE_TOKEN_STORAGE = 'true';","to":"probeEnv.AGY_CLI_FORCE_FILE_TOKEN_STORAGE = 'true';"}
test('U5 #166 keychain-backed google probe stays signed in without forcing AGY_CLI_FORCE_FILE_TOKEN_STORAGE', () => {
	const ctx = setup(LABEL());
	const logFile = path.join(ctx.stubDir, 'fake-agy-kc.jsonl');
	const fakeAgy = makeFakeAgyBin(path.dirname(ctx.stub), logFile, 'keychain-only');
	const kcStub = path.join(path.dirname(ctx.stub), 'stub-agy-kc.mjs');
	fs.writeFileSync(kcStub, `import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
const name = process.argv[2];
const agyHome = process.env.KIT_AGY_HOME || '';
const st = spawnSync('agy', ['login', '--status'], {
	cwd: path.dirname(process.execPath),
	shell: false,
	encoding: 'utf8',
	env: { ...process.env, USERPROFILE: agyHome, HOME: agyHome, NoDefaultCurrentDirectoryInExePath: '1' },
});
fs.writeFileSync(path.join(process.env.STUB_DIR, name + '.kc.json'), JSON.stringify({
	force: process.env.AGY_CLI_FORCE_FILE_TOKEN_STORAGE ?? null,
	status: st.status,
}));
process.exit(st.status === 0 ? 0 : 4);
`);
	const env = {
		...process.env,
		...fakeAgy.env,
		HOME: ctx.home,
		USERPROFILE: ctx.home,
		KIT_LOAD_SAMPLE: JSON.stringify(QUIET),
		KIT_RECALL_SCRIPT: kcStub,
		KIT_RECALL_RUNS: ctx.runs,
		STUB_DIR: ctx.stubDir,
		KIT_FORCE_PRE_REFRESH: '1',
	};
	delete env.AGY_CLI_FORCE_FILE_TOKEN_STORAGE;
	delete env.KIT_AGY_HOME;
	const res = spawnSync(process.execPath, [RUNNER, ctx.label, '--release', ctx.release, '--probe', ctx.probe, '--provider', 'google', '--no-kit'], {
		encoding: 'utf8',
		env,
	});
	assert.equal(res.status, 0, `keychain-backed google probe must stay signed in\n${out(res)}`);
	for (const prefix of ['cand-', 'base-', 'control-']) {
		const rec = recordOf(ctx, prefix, '.kc.json');
		assert.ok(rec, `${prefix} arm ran`);
		assert.equal(rec.force, null, `${prefix} arm must not force file storage for keychain probe`);
		assert.equal(rec.status, 0, `${prefix} arm stayed signed in via keychain`);
	}
});

// why: catches missing differential proof error codes (LOGIN_FAILED, STATUS_FAILED, KEYCHAIN_LEAK, SEED_FAILED), stale-file leak masking, token reads, or linked auth state (#166)
test('U5 #166 differential proof catches LOGIN_FAILED, STATUS_FAILED, KEYCHAIN_LEAK (even with stale probe file), SEED_FAILED, and agyAuthFiles refuses links without reading tokens', async () => {
	const cases = [
		{ mode: 'login-fail', code: 'LOGIN_FAILED' },
		{ mode: 'status-fail', code: 'STATUS_FAILED' },
		{ mode: 'keychain-leak', code: 'KEYCHAIN_LEAK', staleFile: true },
		{ mode: 'seed-no-file', code: 'SEED_FAILED' },
		{ mode: 'seed-extra-state', code: 'SEED_FAILED' },
	];
	for (const c of cases) {
		const ctx = setup(LABEL());
		const logFile = path.join(ctx.stubDir, `fake-${c.mode}.jsonl`);
		const fakeAgy = makeFakeAgyBin(path.dirname(ctx.stub), logFile, c.mode);
		if (c.staleFile) {
			fs.mkdirSync(path.join(ctx.probe, '.gemini'), { recursive: true });
			fs.writeFileSync(path.join(ctx.probe, '.gemini', 'oauth_creds.json'), JSON.stringify({ old: 'stale' }));
		}
		const env = { ...process.env, ...fakeAgy.env, HOME: ctx.home, USERPROFILE: ctx.home };
		delete env.AGY_CLI_FORCE_FILE_TOKEN_STORAGE;
		const res = spawnSync(process.execPath, [RUNNER, '--login', '--provider', 'google', '--probe', ctx.probe], {
			encoding: 'utf8',
			env,
		});
		assert.equal(res.status, 1, `${c.mode} must exit 1\n${out(res)}`);
		assert.match(out(res), new RegExp(`\\b${c.code}\\b`), `${c.mode} must report ${c.code}\n${out(res)}`);
		if (fs.existsSync(logFile)) {
			const calls = fs.readFileSync(logFile, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
			const checkCalls = calls.filter((x) => x.home && x.home.includes('agy-login-check-'));
			for (const cc of checkCalls) {
				assert.equal(fs.existsSync(cc.home), false, `${c.mode}: check folder must always be removed`);
			}
		}
	}

	// agyAuthFiles refuses linked .gemini and hard-linked auth files, and never reads token content.
	const m = await import(new URL('../scripts/recall-arms.mjs', import.meta.url).href);
	assert.equal(typeof m.agyAuthFiles, 'function', 'recall-arms exports agyAuthFiles');
	const root = kitTemp.makeTemp('u5-agy-auth-files-');
	const good = path.join(root, 'good');
	fs.mkdirSync(path.join(good, '.gemini'), { recursive: true });
	const cred = path.join(good, '.gemini', 'oauth_creds.json');
	fs.writeFileSync(cred, 'unparseable{{{never-read');
	fs.writeFileSync(path.join(good, '.gemini', 'settings.json'), '{}');
	assert.deepEqual(m.agyAuthFiles(good), ['oauth_creds.json'], 'returns only sign-in filenames without reading/parsing content');
	const hardLinked = path.join(root, 'hard');
	fs.mkdirSync(path.join(hardLinked, '.gemini'), { recursive: true });
	fs.linkSync(cred, path.join(hardLinked, '.gemini', 'oauth_creds.json'));
	assert.throws(() => m.agyAuthFiles(hardLinked), /hard-link|refused/i, 'hard-linked sign-in file refused');
	const linkedDir = path.join(root, 'linked');
	fs.mkdirSync(linkedDir, { recursive: true });
	fs.symlinkSync(path.join(good, '.gemini'), path.join(linkedDir, '.gemini'), 'junction');
	assert.throws(() => m.agyAuthFiles(linkedDir), /link|refused/i, 'linked .gemini refused');
});

// why: catches pre-mkdir junction/home bypasses across 7/7 home spellings + dev:ino, folder leaks into home through a junction parent, or non-google --login provider (#166)
test('U5 #166 prepareProbeLoginDir refuses home in 7 spellings + dev:ino and real junction parent before mkdir, allows ~/kit-probes/<slot>, and refuses non-google --login', async () => {
	const m = await import(new URL('../scripts/recall-arms.mjs', import.meta.url).href);
	assert.equal(typeof m.prepareProbeLoginDir, 'function', 'recall-arms exports prepareProbeLoginDir');
	const root = kitTemp.makeTemp('u5-probe-guard-');
	const fakeHome = path.join(root, 'fake-home');
	fs.mkdirSync(fakeHome, { recursive: true });

	const spellings = [
		fakeHome,
		`${fakeHome}${path.sep}`,
		path.join(fakeHome, '.'),
		path.join(fakeHome, 'sub', '..'),
	];
	if (process.platform === 'win32') {
		const drive = fakeHome[0];
		const rest = fakeHome.slice(2);
		spellings.push(
			fakeHome.toLowerCase(),
			`\\\\?\\${fakeHome}`,
			`\\\\.\\${fakeHome}`,
			`\\\\localhost\\${drive}$${rest}`,
		);
	} else {
		const homeSym = path.join(root, 'home-sym');
		fs.symlinkSync(fakeHome, homeSym, 'dir');
		spellings.push(
			`${fakeHome}//`,
			path.join(fakeHome, '.', 'a', '..'),
			homeSym,
		);
	}
	assert.ok(spellings.length >= 7, 'at least 7 home spellings tested');
	for (const s of spellings) {
		assert.throws(
			() => m.prepareProbeLoginDir(s, { homeDir: fakeHome, env: { HOME: fakeHome, USERPROFILE: fakeHome } }),
			(e) => e && e.code === 'PROBE_REFUSED' && e.exitCode === 2,
			`home spelling must be refused with PROBE_REFUSED: ${s}`,
		);
	}

	// Real junction parent + missing child: 0 folders made inside fakeHome.
	const juncParent = path.join(root, 'junc-to-home');
	fs.symlinkSync(fakeHome, juncParent, 'junction');
	const beforeEntries = fs.readdirSync(fakeHome);
	assert.throws(
		() => m.prepareProbeLoginDir(path.join(juncParent, 'never-created', 'child'), { homeDir: fakeHome, env: { HOME: fakeHome, USERPROFILE: fakeHome } }),
		(e) => e && e.code === 'PROBE_REFUSED' && e.exitCode === 2,
		'junction ancestor must be refused before mkdir',
	);
	assert.deepEqual(fs.readdirSync(fakeHome), beforeEntries, '0 folders created in home through junction ancestor');

	// ~/kit-probes/<slot> is allowed.
	const allowedSlot = path.join(fakeHome, 'kit-probes', 'google-slot-1');
	const prepared = m.prepareProbeLoginDir(allowedSlot, { homeDir: fakeHome, env: { HOME: fakeHome, USERPROFILE: fakeHome } });
	assert.equal(fs.realpathSync.native(prepared), fs.realpathSync.native(allowedSlot), '~/kit-probes/<slot> is allowed');

	// CLI exit 2 codes: PROBE_REFUSED and PROVIDER.
	const cliHomeRefused = spawnSync(process.execPath, [RUNNER, '--login', '--provider', 'google', '--probe', fakeHome], {
		encoding: 'utf8',
		env: { ...process.env, HOME: fakeHome, USERPROFILE: fakeHome },
	});
	assert.equal(cliHomeRefused.status, 2, out(cliHomeRefused));
	assert.match(out(cliHomeRefused), /\bPROBE_REFUSED\b/);

	const cliBadProvider = spawnSync(process.execPath, [RUNNER, '--login', '--provider', 'anthropic', '--probe', allowedSlot], {
		encoding: 'utf8',
		env: { ...process.env, HOME: fakeHome, USERPROFILE: fakeHome },
	});
	assert.equal(cliBadProvider.status, 2, out(cliBadProvider));
	assert.match(out(cliBadProvider), /\bPROVIDER\b/);
});

// why: catches missing ENOENT handling on real spawn of absent agy CLI or missing shell: false in probeAgyLoginStatus (#166)
test('U5 #166 real spawn ENOENT exits 1 with ENOENT and probeAgyLoginStatus sets shell: false and returns status', async () => {
	const root = kitTemp.makeTemp('u5-enoent-');
	const emptyPathDir = path.join(root, 'empty-bin');
	const probe = path.join(root, 'probe');
	const home = path.join(root, 'home');
	for (const d of [emptyPathDir, home]) fs.mkdirSync(d, { recursive: true });
	const cleanEnv = { ...process.env, HOME: home, USERPROFILE: home };
	for (const k of Object.keys(cleanEnv)) {
		if (k.toUpperCase() === 'PATH' || k.toUpperCase() === 'NODE_OPTIONS') delete cleanEnv[k];
	}
	cleanEnv.PATH = emptyPathDir;
	const res = spawnSync(process.execPath, [RUNNER, '--login', '--provider', 'google', '--probe', probe], {
		encoding: 'utf8',
		env: cleanEnv,
	});
	assert.equal(res.status, 1, `missing agy on PATH must exit 1\n${out(res)}`);
	assert.match(out(res), /\bENOENT\b/, `stderr must name ENOENT\n${out(res)}`);

	const authMod = await import(new URL('../scripts/recall-auth.mjs', import.meta.url).href);
	let seenOpts = null;
	const stFail = authMod.probeAgyLoginStatus({
		spawn: (_bin, _args, opts) => { seenOpts = opts; return { status: 1, stdout: '', stderr: '' }; },
	});
	assert.equal(seenOpts?.shell, false, 'probeAgyLoginStatus must set shell: false');
	assert.equal(stFail.status, 1, 'probeAgyLoginStatus returns numeric status');

	const realMissing = authMod.probeAgyLoginStatus({
		agyBin: 'no-such-agy-binary-u5-166',
		env: { PATH: emptyPathDir },
	});
	assert.equal(realMissing.ok, false);
	assert.equal(realMissing.status, null);
	assert.match(realMissing.error, /\bENOENT\b/, 'real ENOENT error names ENOENT');
});

// why: catches cmd-broken PowerShell script-block fallback in formatAgyLoginHint or leaking session/slot folders as the probe path (#166)
test('U5 #166 formatAgyLoginHint drops PowerShell fallback and session/slot folders are never printed as the probe', async () => {
	const authMod = await import(new URL('../scripts/recall-auth.mjs', import.meta.url).href);
	assert.equal(typeof authMod.formatAgyLoginHint, 'function', 'recall-auth exports formatAgyLoginHint');

	const generic = authMod.formatAgyLoginHint();
	assert.equal(generic, 'node scripts/recall-arms.mjs --login --provider google --probe <probe-dir>'); // pin: 1 exact CLI login hint command
	assert.doesNotMatch(generic, /[{}]|powershell|pwsh|\$env:/i, 'no PowerShell script-block fallback');

	const withDir = authMod.formatAgyLoginHint(path.join('C:', 'Users', 'owner', 'kit-probes', 'g1'));
	assert.match(withDir, /^node scripts\/recall-arms\.mjs --login --provider google --probe /); // pin: 1 exact CLI login hint command
	assert.ok(withDir.includes('kit-probes/g1'), 'prints given probe folder');
	assert.doesNotMatch(withDir, /[{}]|powershell|pwsh|\$env:/i);

	// Session/slot folder in env.USERPROFILE/HOME must never be printed as the probe when probeDir is omitted.
	const slotPath = '/tmp/kit-probes/arms-deadbeef/cand';
	const unauthNoProbe = authMod.probeAgyLoginStatus({
		env: { USERPROFILE: slotPath, HOME: slotPath },
		spawn: () => ({ status: 1, stdout: '', stderr: '' }),
	});
	assert.equal(unauthNoProbe.ok, false);
	assert.equal(unauthNoProbe.error.includes('arms-deadbeef'), false, 'slot folder must never be printed as the probe');
	assert.ok(unauthNoProbe.error.includes('<probe-dir>'), 'omitted probeDir prints <probe-dir>');

	const explicitProbe = '/tmp/kit-probes/real-google-probe';
	const unauthWithProbe = authMod.probeAgyLoginStatus({
		env: { USERPROFILE: slotPath, HOME: slotPath },
		probeDir: explicitProbe,
		spawn: () => ({ status: 1, stdout: '', stderr: '' }),
	});
	assert.ok(unauthWithProbe.error.includes('real-google-probe'), 'explicit probeDir is printed');
	assert.equal(unauthWithProbe.error.includes('arms-deadbeef'), false, 'slot folder is not printed');
	assert.doesNotMatch(unauthWithProbe.error, /[{}]|powershell|pwsh|\$env:/i);
});

// why: catches R2-F6: isolated Google arm env leaking host XDG_*/APPDATA or HOMEDRIVE/HOMEPATH outside configDir
test('V241-PATCH R2-F6: recallArmEnvForProvider redirects XDG_*/APPDATA inside configDir and scrubs HOMEDRIVE/HOMEPATH for Google', async () => {
	const m = await import(new URL('../scripts/recall-arms.mjs', import.meta.url).href);
	const cfgDir = kitTemp.makeTemp('r2f6-google-cfg-');
	const hostHome = kitTemp.makeTemp('r2f6-host-home-');
	const hostEnv = {
		USERPROFILE: hostHome,
		HOME: hostHome,
		HOMEDRIVE: 'C:',
		homepath: path.join('host-home', 'profile'),
		XDG_CONFIG_HOME: path.join(hostHome, '.config'),
		XDG_DATA_HOME: path.join(hostHome, '.local', 'share'),
		XDG_CACHE_HOME: path.join(hostHome, '.cache'),
		APPDATA: path.join(hostHome, 'AppData', 'Roaming'),
	};
	const iso = m.recallArmEnvForProvider('google', hostEnv, { configDir: cfgDir });
	assert.equal(iso.env.USERPROFILE, cfgDir);
	assert.equal(iso.env.HOME, cfgDir);
	assert.equal(iso.env.XDG_CONFIG_HOME, path.join(cfgDir, '.config'));
	assert.equal(iso.env.XDG_DATA_HOME, path.join(cfgDir, '.local', 'share'));
	assert.equal(iso.env.XDG_CACHE_HOME, path.join(cfgDir, '.cache'));
	assert.equal(iso.env.APPDATA, path.join(cfgDir, 'AppData', 'Roaming'));
	assert.equal(iso.env.HOMEDRIVE, undefined, 'HOMEDRIVE scrubbed');
	assert.equal(iso.env.HOMEPATH, undefined, 'HOMEPATH scrubbed');
	assert.equal(iso.env.homepath, undefined, 'lowercase homepath scrubbed');

	// Non-Google arms keep HOMEDRIVE/HOMEPATH/APPDATA untouched.
	const ant = m.recallArmEnvForProvider('anthropic', hostEnv, { configDir: cfgDir });
	assert.equal(ant.env.HOMEDRIVE, 'C:');
	assert.equal(ant.env.APPDATA, hostEnv.APPDATA);
});

// why: guards rule:security-standards - catches Intake #184 NG-C and #189 (GH_CONFIG_DIR leaking into an arm child, a foreign key or an unknown provider passing silently), and pins buildArmChildEnv as one pure (provider, opts) function
test('#184/#189: buildArmChildEnv hands the gh folder on as KIT_GH_CONFIG_DIR only, never GH_CONFIG_DIR, and fails loud on an unknown provider', async () => {
	const m = await import('../scripts/recall-arms.mjs');
	assert.equal(typeof m.buildArmChildEnv, 'function', 'recall-arms.mjs must export buildArmChildEnv');
	const hostEnv = { PATH: 'p', USERPROFILE: 'X:\\u\\owner', HOME: '/u/owner', APPDATA: 'X:\\u\\owner\\AppData\\Roaming', GH_CONFIG_DIR: 'X:\\stale\\gh', OPENAI_API_KEY: 'sk-x', GEMINI_API_KEY: 'g-x' };
	const before = JSON.stringify(hostEnv);
	for (const provider of ['anthropic', 'google', 'openai', 'xai']) {
		const r = m.buildArmChildEnv(provider, { hostEnv, configDir: path.join(KIT_SOURCE, 'nope-arm'), platform: 'win32' });
		assert.equal(Object.hasOwn(r.env, 'GH_CONFIG_DIR'), false, `${provider}: no GH_CONFIG_DIR reaches the arm child`);
		assert.equal(r.env.KIT_GH_CONFIG_DIR, 'X:\\stale\\gh', `${provider}: the host's own gh choice is kept under the runner-only name`);
		assert.equal(r.env.KIT_GATE_PROVIDER, provider);
		assert.equal(Object.hasOwn(r.env, 'OPENAI_API_KEY'), false, `${provider}: no stored key`);
	}
	assert.equal(JSON.stringify(hostEnv), before, 'the host environment is never changed');
	// An isolated-home vendor hides the host's gh folder, so the platform default is handed on instead (win32 and posix).
	const noGh = { ...hostEnv };
	delete noGh.GH_CONFIG_DIR;
	assert.equal(m.buildArmChildEnv('google', { hostEnv: noGh, configDir: 'C:\\arm', platform: 'win32' }).env.KIT_GH_CONFIG_DIR, path.win32.join(noGh.APPDATA, 'GitHub CLI'));
	assert.equal(m.hostGhConfigDir({ XDG_CONFIG_HOME: '/x/cfg', HOME: '/h' }, 'linux'), '/x/cfg/gh');
	assert.equal(m.hostGhConfigDir({ HOME: '/h' }, 'linux'), '/h/.config/gh');
	assert.equal(m.hostGhConfigDir({}, 'linux'), null);
	assert.equal(Object.hasOwn(m.buildArmChildEnv('anthropic', { hostEnv: noGh, configDir: '/arm' }).env, 'KIT_GH_CONFIG_DIR'), false, 'a vendor with no hidden home gets no gh folder it did not hold');
	// The isolated-home vendor keeps the runner on the true owner home and names its arm folder in its own variable.
	const g = m.buildArmChildEnv('google', { hostEnv, configDir: 'C:\\arm', platform: 'win32' }).env;
	assert.equal(g.KIT_AGY_HOME, 'C:\\arm');
	assert.equal(g.USERPROFILE, hostEnv.USERPROFILE);
	assert.equal(g.HOME, hostEnv.HOME);
	assert.throws(() => m.buildArmChildEnv('ollama', { hostEnv, configDir: '/arm' }), /not one of anthropic, google, openai, xai/);
	// Direct agy probes (recallArmEnvForProvider) lose both names too.
	const probe = m.recallArmEnvForProvider('google', { GH_CONFIG_DIR: 'a', KIT_GH_CONFIG_DIR: 'b', PATH: 'p' }, { configDir: 'C:\\arm' });
	assert.equal(Object.hasOwn(probe.env, 'GH_CONFIG_DIR') || Object.hasOwn(probe.env, 'KIT_GH_CONFIG_DIR'), false);
});

// why: guards rule:security-standards and NG #308 - catches a --second-sweep spelling or mix that slips past parsing (=1, --login) instead of exiting 2, and a default parse that turns the flag on
test('#224-C2: parseArmsArgs accepts --second-sweep, and refuses --second-sweep=* and --login --second-sweep with exit 2', async () => {
	const m = await import('../scripts/recall-arms.mjs');
	const base = ['lbl1', '--release', '/tmp/rel', '--probe', '/tmp/prb'];
	assert.equal(m.parseArmsArgs(base).secondSweep, false, 'the flag is off unless it is named');
	assert.equal(m.parseArmsArgs([...base, '--second-sweep']).secondSweep, true, '--second-sweep is accepted');
	assert.equal(m.parseArmsArgs([...base, '--preflight-only', '--second-sweep']).secondSweep, true, 'the flag parses beside --preflight-only');
	for (const bad of ['--second-sweep=1', '--second-sweep=', '--second-sweep=true']) {
		assert.equal(m.parseArmsArgs([...base, bad]), null, `${bad} is refused`);
		assert.equal(m.parseArmsArgs([...base, '--preflight-only', bad]), null, `${bad} is refused even with --preflight-only`);
	}
	assert.equal(m.parseArmsArgs(['--login', '--provider', 'google', '--probe', '/tmp/prb', '--second-sweep']), null, '--login with --second-sweep is refused');
	assert.equal(m.parseArmsArgs(['--login', '--provider', 'google', '--probe', '/tmp/prb', '--second-sweep=1']), null, '--login with --second-sweep=1 is refused');
	const ctx = setup(LABEL());
	writeLogin(ctx, login(Date.now() + HOUR));
	const env = { ...process.env, HOME: ctx.home, USERPROFILE: ctx.home, KIT_RECALL_SCRIPT: ctx.stub, STUB_DIR: ctx.stubDir };
	for (const tail of [['--second-sweep=1'], ['--preflight-only', '--second-sweep=1']]) {
		const r = spawnSync(process.execPath, [RUNNER, ctx.label, '--release', ctx.release, '--probe', ctx.probe, ...tail], { encoding: 'utf8', env, timeout: 60000 });
		assert.equal(r.status, 2, `${tail.join(' ')}: exit 2 expected\n${out(r)}`);
		assert.match(r.stderr, /usage: node scripts\/recall-arms\.mjs/, 'the usage line is printed');
	}
	const loginRun = spawnSync(process.execPath, [RUNNER, '--login', '--provider', 'google', '--probe', ctx.probe, '--second-sweep'], { encoding: 'utf8', env, timeout: 60000 });
	assert.equal(loginRun.status, 2, `--login --second-sweep: exit 2 expected\n${out(loginRun)}`);
	assert.deepEqual(armsStarted(ctx), [], 'a refused spelling started nothing');
});

// why: guards rule:security-standards and NG #308 - catches the host owner check confounding TTY with the agent marker: only a TTY with no marker passes, and each one alone fails, a marker the arm scrub would strip included
test('#224-C2: checkSecondSweepOwner passes only a TTY with no agent marker, unconfounded, on the unscrubbed host env', async () => {
	const m = await import('../scripts/recall-arms.mjs');
	assert.equal(typeof m.checkSecondSweepOwner, 'function', 'recall-arms.mjs exports checkSecondSweepOwner');
	const clean = { PATH: 'p' };
	const markers = ['CLAUDECODE', 'CLAUDE_CODE_SESSION_ID', 'CODEX_THREAD_ID', 'ANTIGRAVITY_AGENT', 'ANTIGRAVITY_CONVERSATION_ID', 'CI', 'GITHUB_ACTIONS'];
	const pass = m.checkSecondSweepOwner({ isTTY: true, env: clean });
	assert.equal(pass.ok, true, 'TTY with no marker passes');
	assert.equal(pass.code, null);
	const noTty = m.checkSecondSweepOwner({ isTTY: false, env: clean });
	assert.equal(noTty.ok, false, 'no TTY and no marker fails');
	assert.equal(noTty.code, 'SECOND_SWEEP_LOCK');
	assert.match(noTty.detail, /terminal/, 'the TTY reason is named');
	for (const name of markers) {
		const env = { ...clean, [name]: '1' };
		for (const isTTY of [true, false]) {
			const r = m.checkSecondSweepOwner({ isTTY, env });
			assert.equal(r.ok, false, `${name} set, isTTY ${isTTY}: fails`);
			assert.equal(r.code, 'SECOND_SWEEP_LOCK');
			assert.match(r.detail, new RegExp(name), `${name}: the marker is named`);
		}
	}
	assert.equal(m.checkSecondSweepOwner({ isTTY: true, env: { ...clean, claudecode: '1' } }).ok, false, 'a lower-case marker name still fails');
	assert.equal(m.checkSecondSweepOwner({ isTTY: true, env: { ...clean, CLAUDECODE: '' } }).ok, true, 'an empty marker is not set');
	assert.equal(m.checkSecondSweepOwner({ isTTY: 'yes', env: clean }).ok, false, 'only a real true counts as a TTY');
	assert.equal(m.checkSecondSweepOwner({ isTTY: true, env: undefined }).ok, true, 'a missing env holds no marker');
	// The Antigravity scrub removes ANTIGRAVITY_* from the arm child, so the check must read the host env, not the child's.
	const host = { ...clean, ANTIGRAVITY_AGENT: '1', ANTIGRAVITY_CONVERSATION_ID: 'c' };
	const child = m.buildArmChildEnv('google', { hostEnv: host, configDir: path.join(KIT_SOURCE, 'nope-arm') }).env;
	assert.equal(Object.keys(child).some((k) => k.startsWith('ANTIGRAVITY_')), false, 'the arm scrub strips ANTIGRAVITY_*');
	assert.equal(m.checkSecondSweepOwner({ isTTY: true, env: host }).ok, false, 'the host env still locks');
	assert.equal(m.checkSecondSweepOwner({ isTTY: true, env: child }).ok, true, 'only the scrubbed child env would have passed');
});

// why: guards rule:security-standards and NG #308 - catches --second-sweep forwarded to arm.isBase without host-TTY checkSecondSweepOwner() approval, ever forwarded to control/--no-kit, or dropped from candidate, cues-off, or owner-approved frozen-release base
test('#224-C2: armChildArgs forwards --second-sweep to arm.isBase only after host-TTY checkSecondSweepOwner() passes, and never to control', async () => {
	const m = await import('../scripts/recall-arms.mjs');
	assert.equal(typeof m.armChildArgs, 'function', 'recall-arms.mjs exports armChildArgs');
	const arm = (extra) => ({ name: 'x-lbl-1', script: 's.mjs', kit: '/k', ...extra });
	const clean = { PATH: 'p' };
	const ttyPass = m.checkSecondSweepOwner({ isTTY: true, env: clean });
	const nonTtyFail = m.checkSecondSweepOwner({ isTTY: false, env: clean });
	const agentFail = m.checkSecondSweepOwner({ isTTY: true, env: { ...clean, CLAUDECODE: '1' } });
	assert.equal(ttyPass.ok, true, 'host TTY with no agent marker passes');
	assert.equal(nonTtyFail.ok, false, 'non-TTY fails owner check');
	assert.equal(agentFail.ok, false, 'agent marker fails owner check');

	assert.deepEqual(m.armChildArgs(arm({})), ['s.mjs', 'x-lbl-1', '/k'], 'no flag, no forward');
	assert.deepEqual(m.armChildArgs(arm({ secondSweep: true })), ['s.mjs', 'x-lbl-1', '/k', '--second-sweep'], 'the candidate arm gets the flag');
	assert.deepEqual(m.armChildArgs(arm({ secondSweep: true, cuesOff: true })), ['s.mjs', 'x-lbl-1', '/k', '--second-sweep'], 'the cues-off arm gets the flag');
	assert.equal(m.armChildArgs(arm({ secondSweep: true, isBase: true })).includes('--second-sweep'), false, 'arm.isBase without host-TTY owner approval never gets the flag');
	assert.equal(m.armChildArgs(arm({ secondSweep: true, isBase: true, secondSweepOwnerApproved: nonTtyFail.ok })).includes('--second-sweep'), false, 'arm.isBase with failed non-TTY owner check never gets the flag');
	assert.equal(m.armChildArgs(arm({ secondSweep: true, isBase: true, secondSweepOwnerApproved: agentFail.ok })).includes('--second-sweep'), false, 'arm.isBase with failed agent-marker owner check never gets the flag');
	assert.deepEqual(m.armChildArgs(arm({ secondSweep: true, isBase: true, secondSweepOwnerApproved: ttyPass.ok })), ['s.mjs', 'x-lbl-1', '/k', '--second-sweep'], 'arm.isBase gets --second-sweep shim only after host-TTY checkSecondSweepOwner() passes');
	const control = m.armChildArgs(arm({ secondSweep: true, secondSweepOwnerApproved: ttyPass.ok, kit: null, noKit: true }));
	assert.equal(control.includes('--second-sweep'), false, 'the control arm never gets the flag even when host-TTY check passed');
	assert.ok(control.includes('--no-kit'), 'the control arm still gets --no-kit');
	assert.deepEqual(m.armChildArgs(arm({ secondSweep: true, outDir: '/o', concurrency: 3 })), ['s.mjs', 'x-lbl-1', '/k', '--out-dir', '/o', '--concurrency', '3', '--second-sweep'], 'the flag rides after the other options');
});

// why: guards rule:security-standards and NG #308 - catches a live --second-sweep from a non-TTY or agent-marked run starting any arm, or the lock firing after the login probe, and a --preflight-only run being locked or leaking the line to stdout
test('#224-C2: live --second-sweep exits 1 SECOND_SWEEP_LOCK before the login probe and any arm; --preflight-only runs first and logs to stderr only', () => {
	const marker = ['CLAUDECODE', 'CLAUDE_CODE_SESSION_ID', 'CLAUDE_CODE_ENTRYPOINT', 'CODEX_THREAD_ID', 'CODEX_SANDBOX', 'GROK_SESSION_ID', 'AI_AGENT', 'CURSOR_AGENT', 'GEMINI_CLI', 'CI', 'GITHUB_ACTIONS', 'GITLAB_CI', 'TF_BUILD'];
	const runWith = (ctx, tail, extraEnv) => {
		const env = { ...process.env, HOME: ctx.home, USERPROFILE: ctx.home, KIT_LOAD_SAMPLE: JSON.stringify(QUIET), KIT_RECALL_SCRIPT: ctx.stub, KIT_RECALL_RUNS: ctx.runs, STUB_DIR: ctx.stubDir };
		for (const k of Object.keys(env)) if (marker.includes(k.toUpperCase()) || k.toUpperCase().startsWith('ANTIGRAVITY_')) delete env[k];
		delete env.CLAUDE_CONFIG_DIR;
		delete env.KIT_CLAUDE_HOME;
		return spawnSync(process.execPath, [RUNNER, ctx.label, '--release', ctx.release, '--probe', ctx.probe, ...tail], { encoding: 'utf8', env: { ...env, ...extraEnv }, timeout: 60000 });
	};
	// A: no marker, no TTY (a pipe): locked, and the lock comes before the login probe (the probe login is missing here).
	const a = setup(LABEL());
	const aRun = runWith(a, ['--second-sweep'], {});
	assert.equal(aRun.status, 1, `non-TTY: exit 1 expected\n${out(aRun)}`);
	assert.match(aRun.stderr, /SECOND_SWEEP_LOCK/, 'the lock is named');
	assert.match(aRun.stderr, /local terminal/, 'non-TTY reason is named');
	assert.ok(!out(aRun).includes(LOGIN_PHRASE), 'the lock fires before the login probe');
	assert.deepEqual(armsStarted(a), [], 'no arm started');
	// B: agent marker set: locked, no arm. The run is a pipe too, so this proves the marker path is wired; the matrix test proves each cause alone.
	for (const name of ['CLAUDECODE', 'ANTIGRAVITY_AGENT']) {
		const b = setup(LABEL());
		writeLogin(b, login(Date.now() + HOUR));
		const bRun = runWith(b, ['--second-sweep'], { [name]: '1' });
		assert.equal(bRun.status, 1, `${name}: exit 1 expected\n${out(bRun)}`);
		assert.match(bRun.stderr, /SECOND_SWEEP_LOCK/, `${name}: the lock is named`);
		assert.match(bRun.stderr, new RegExp(name), `${name}: the host marker name is reported before TTY`);
		assert.deepEqual(armsStarted(b), [], `${name}: no arm started`);
	}
	// C: without the flag the same run is not locked by this check (a live run starts both arms).
	const c = setup(LABEL());
	writeLogin(c, login(Date.now() + HOUR));
	const cRun = runWith(c, [], {});
	assert.equal(cRun.status, 0, `no flag: the run is not locked\n${out(cRun)}`);
	assert.ok(!out(cRun).includes('SECOND_SWEEP_LOCK'));
	// D: --preflight-only runs before the owner check: an agent-marked non-TTY run is not locked, and the line goes to stderr only.
	const d = setup(LABEL());
	writeLogin(d, login(Date.now() + HOUR));
	const dRun = runWith(d, ['--preflight-only', '--second-sweep'], { CLAUDECODE: '1', ANTIGRAVITY_AGENT: '1' });
	assert.equal(dRun.status, 0, `--preflight-only: not locked\n${out(dRun)}`);
	assert.match(dRun.stderr, /secondSweep=true \(requires Owner local TTY on live run\)/, 'the preflight logs the flag on stderr'); // pin: 2
	assert.ok(!dRun.stdout.includes('secondSweep'), 'the preflight line never reaches stdout');
	assert.ok(!out(dRun).includes('SECOND_SWEEP_LOCK'));
	// E: --preflight-only without the flag says nothing about it.
	const e = setup(LABEL());
	writeLogin(e, login(Date.now() + HOUR));
	const eRun = runWith(e, ['--preflight-only'], {});
	assert.equal(eRun.status, 0, out(eRun));
	assert.ok(!out(eRun).includes('secondSweep'));
});

// why: guards rule:security-standards - unified run-slot indexer catches .behave dirs, .ckpt.json, control-/cuesoff-, or KIT/reports/evals split-brain causing silent overwrite of paid runs
test('U11: unified slot indexer counts .md, .behave, .ckpt.json, control-, and cuesoff- across outDir and KIT/reports/evals', async () => {
	const m = await import('../scripts/recall-arms.mjs');
	assert.equal(typeof m.scanDirsForArms, 'function', 'scanDirsForArms must be exported');
	assert.equal(typeof m.nextNumber, 'function', 'nextNumber must be exported');
	const tmp = kitTemp.makeTemp('recall-arms-u11-idx-');
	const d1 = path.join(tmp, 'out');
	const d2 = path.join(tmp, 'kit', 'reports', 'evals');
	const d3 = path.join(tmp, 'rel', 'reports', 'evals');
	for (const d of [d1, d2, d3]) fs.mkdirSync(d, { recursive: true });
	const lbl = 'v273slot';

	assert.equal(m.nextNumber(lbl, [d1, d2, d3]), 1, 'empty dirs start at 1');
	fs.mkdirSync(path.join(d1, `cand-${lbl}-1.behave`));
	fs.mkdirSync(path.join(d1, `base-${lbl}-1.behave`));
	assert.equal(m.nextNumber(lbl, [d1, d2, d3]), 2, '.behave dirs increment to 2');

	fs.writeFileSync(path.join(d2, `control-${lbl}-3.md`), 'x');
	assert.equal(m.nextNumber(lbl, [d1, d2, d3]), 4, 'control-*.md in KIT/reports/evals increments to 4');

	fs.writeFileSync(path.join(d3, `cuesoff-${lbl}-5.ckpt.json`), '{}');
	assert.equal(m.nextNumber(lbl, [d1, d2, d3]), 6, 'cuesoff-*.ckpt.json in release evals increments to 6');

	fs.mkdirSync(path.join(d1, `cand-${lbl}-7`));
	assert.equal(m.nextNumber(lbl, [d1, d2, d3]), 8, 'bare directory without extension increments to 8');

	fs.mkdirSync(path.join(d1, `slot-${lbl}-99.lockdir`));
	fs.writeFileSync(path.join(d1, `cand-other${lbl}-50.md`), 'x');
	assert.equal(m.nextNumber(lbl, [d1, d2, d3]), 8, 'lockdirs and decoy labels are ignored');

	const scanned = m.scanDirsForArms({ outDir: d1, kitDir: path.join(tmp, 'kit'), releaseDir: path.join(tmp, 'rel') });
	assert.equal(scanned.includes(path.resolve(d1)), true, 'scanDirsForArms includes outDir');
	assert.equal(scanned.includes(path.resolve(d2)), true, 'scanDirsForArms always includes KIT/reports/evals');
	assert.equal(scanned.includes(path.resolve(d3)), true, 'scanDirsForArms includes release/reports/evals');

	// End-to-end: pre-existing .behave dirs in ctx.runs force the live runner to advance to n=4.
	const label = LABEL();
	const ctx = setup(label);
	writeLogin(ctx, login(Date.now() + HOUR));
	fs.mkdirSync(path.join(ctx.runs, `cand-${label}-1.behave`));
	fs.mkdirSync(path.join(ctx.runs, `base-${label}-1.behave`));
	fs.writeFileSync(path.join(ctx.runs, `control-${label}-2.md`), 'x');
	fs.writeFileSync(path.join(ctx.runs, `cuesoff-${label}-3.ckpt.json`), '{}');
	const res = runArms(ctx);
	assert.equal(res.status, 0, out(res));
	assert.equal(startOf(ctx, 'cand-')?.argv[0], `cand-${label}-4`, 'live runner advances past .behave/control/cuesoff');
	assert.equal(startOf(ctx, 'base-')?.argv[0], `base-${label}-4`, 'live base arm matches slot n=4');
});

// why: guards rule:security-standards - canonical NTFS slot lockdir and pre-spawn overwrite refusal catches concurrent TOCTOU races, per-out-dir lock drift, stale lock leaks, and silent overwrites
test('U11: canonical NTFS slot lockdir serializes runs, reclaims only stale dead locks, and checkPreSpawnOverwrite fails closed', async () => {
	const m = await import('../scripts/recall-arms.mjs');
	const tmp = kitTemp.makeTemp('recall-arms-u11-lock-');
	assert.equal(typeof m.canonicalSlotLockRoot, 'function', 'canonicalSlotLockRoot must be exported');
	const lockRoot = m.canonicalSlotLockRoot(tmp);
	assert.equal(lockRoot, path.join(path.resolve(tmp), 'docs', 'evals', '.slot-locks'), 'canonical lock root is fixed under <repoRoot>/docs/evals/.slot-locks');

	const runsDir = path.join(tmp, 'runs');
	fs.mkdirSync(runsDir, { recursive: true });
	const lbl = 'locktest';

	// Live lock held by alive PID -> second acquire bumps to n=2.
	assert.equal(typeof m.acquireSlotLock, 'function', 'acquireSlotLock must be exported');
	const l1 = m.acquireSlotLock({ label: lbl, dirs: [runsDir], lockRoot, nowMs: 1_000_000 });
	assert.equal(l1.ok, true);
	assert.equal(l1.n, 1);
	assert.equal(l1.lockDir, path.join(lockRoot, `slot-${lbl}-1.lockdir`));
	const owner1 = JSON.parse(fs.readFileSync(path.join(l1.lockDir, 'owner.json'), 'utf8'));
	assert.equal(owner1.pid, process.pid);
	assert.equal(owner1.label, lbl);
	assert.equal(owner1.n, 1);

	const l2 = m.acquireSlotLock({ label: lbl, dirs: [runsDir], lockRoot, nowMs: 1_000_500 });
	assert.equal(l2.ok, true);
	assert.equal(l2.n, 2, 'concurrent acquire bumps n when slot 1 is held by an alive PID');
	assert.equal(l2.reclaimedStale, false);

	// Token-verified release: tampering owner.json token prevents deleting another owner's lock.
	fs.writeFileSync(l2.ownerPath, JSON.stringify({ pid: process.pid, token: 'other-owner', label: lbl, n: 2, atMs: 1_000_500 }));
	l2.release();
	assert.equal(fs.existsSync(l2.lockDir), true, 'release refuses to delete a lockdir owned by another token');
	fs.rmSync(l2.lockDir, { recursive: true, force: true });
	l1.release();
	assert.equal(fs.existsSync(l1.lockDir), false, 'release removes its own lockdir');

	// Dead PID with age < 30s -> NOT reclaimed; bumps n.
	const freshDeadDir = path.join(lockRoot, `slot-${lbl}-1.lockdir`);
	fs.mkdirSync(freshDeadDir, { recursive: true });
	fs.writeFileSync(path.join(freshDeadDir, 'owner.json'), JSON.stringify({ pid: 999999, token: 'dead-1', label: lbl, n: 1, atMs: 1_000_000 }));
	const l3 = m.acquireSlotLock({ label: lbl, dirs: [runsDir], lockRoot, nowMs: 1_010_000, pidAlive: () => false });
	assert.equal(l3.ok, true);
	assert.equal(l3.n, 2, 'dead PID lock younger than 30s is not reclaimed');
	assert.equal(l3.reclaimedStale, false);
	l3.release();

	// Dead PID with age >= 30s -> reclaimed and reuses n=1.
	const l4 = m.acquireSlotLock({ label: lbl, dirs: [runsDir], lockRoot, nowMs: 1_030_000, pidAlive: () => false });
	assert.equal(l4.ok, true);
	assert.equal(l4.n, 1, 'stale dead PID lock >= 30s is reclaimed');
	assert.equal(l4.reclaimedStale, true);
	l4.release();

	// Pre-spawn overwrite refusal checks exact name and <name>.* across scanned dirs.
	assert.equal(typeof m.checkPreSpawnOverwrite, 'function', 'checkPreSpawnOverwrite must be exported');
	assert.equal(m.checkPreSpawnOverwrite([`cand-${lbl}-1`, `base-${lbl}-1`], [runsDir]).ok, true);
	fs.mkdirSync(path.join(runsDir, `base-${lbl}-1.behave`));
	const hit = m.checkPreSpawnOverwrite([`cand-${lbl}-1`, `base-${lbl}-1`], [runsDir]);
	assert.equal(hit.ok, false);
	assert.equal(hit.code, 'OVERWRITE_REFUSED');
	assert.match(hit.hit, /base-locktest-1\.behave$/);

	// Live runner honors canonical <repoRoot>/docs/evals/.slot-locks even with custom KIT_RECALL_RUNS and cleans up its lockdir.
	const liveLabel = LABEL();
	const ctx = setup(liveLabel);
	writeLogin(ctx, login(Date.now() + HOUR));
	const repoLockRoot = m.canonicalSlotLockRoot(KIT_SOURCE);
	fs.mkdirSync(repoLockRoot, { recursive: true });
	const heldSlot1 = path.join(repoLockRoot, `slot-${liveLabel}-1.lockdir`);
	fs.mkdirSync(heldSlot1, { recursive: false });
	fs.writeFileSync(path.join(heldSlot1, 'owner.json'), JSON.stringify({ pid: process.pid, token: 'live-peer', label: liveLabel, n: 1, atMs: Date.now() }));
	try {
		const res = runArms(ctx);
		assert.equal(res.status, 0, out(res));
		assert.equal(startOf(ctx, 'cand-')?.argv[0], `cand-${liveLabel}-2`, 'live runner bumped to n=2 while canonical slot-1 lockdir was held');
		assert.equal(fs.existsSync(path.join(repoLockRoot, `slot-${liveLabel}-2.lockdir`)), false, 'live runner released its slot-2 lockdir on exit');
	} finally {
		fs.rmSync(heldSlot1, { recursive: true, force: true });
	}
});

// why: guards rule:security-standards - multi-arm spend-cap preflight and EXIT_PREFLIGHT=4 catches half-burned pairs tripping PROVIDER_DAILY_SPEND_CAP mid-flight and undeclared EXIT_PREFLIGHT crashes
test('U11: multi-arm spend-cap guard blocks over-cap runs at $0 with EXIT_PREFLIGHT=4 and --preflight-only missing login exits 4', async () => {
	const m = await import('../scripts/recall-arms.mjs');
	assert.equal(m.EXIT_PREFLIGHT, 4, 'EXIT_PREFLIGHT must equal 4');
	assert.equal(m.estimateMultiArmSpendUsd(1, 17), 1.87, '1 arm * 17 * 0.11 = $1.87');
	assert.equal(m.estimateMultiArmSpendUsd(2, 17), 3.74, '2 arms * 17 * 0.11 = $3.74 >= $3.50 observed');
	assert.equal(m.estimateMultiArmSpendUsd(4, 17), 7.48, '4 arms * 17 * 0.11 = $7.48');

	const under = m.checkMultiArmSpendCap({ provider: 'anthropic', armCount: 2, dailySpentUsd: 10, kitDir: KIT_SOURCE });
	assert.equal(under.ok, true, '2 arms ($3.74) with $10 spent passes $25 daily / $10 run cap');

	const overDaily = m.checkMultiArmSpendCap({ provider: 'anthropic', armCount: 2, dailySpentUsd: 22, kitDir: KIT_SOURCE });
	assert.equal(overDaily.ok, false);
	assert.equal(overDaily.code, 'PROVIDER_DAILY_SPEND_CAP');

	const overRun = m.checkMultiArmSpendCap({ provider: 'anthropic', armCount: 6, dailySpentUsd: 0, kitDir: KIT_SOURCE });
	assert.equal(overRun.ok, false);
	assert.equal(overRun.code, 'PROVIDER_RUN_SPEND_CAP');

	// End-to-end: seeded ~/.kit-telemetry/recall-spend.jsonl at $22.00 blocks 2-arm run ($3.74 -> $25.74 > $25) with exit 4 and 0 arms spawned.
	const ctx = setup(LABEL());
	writeLogin(ctx, login(Date.now() + HOUR));
	const telemDir = path.join(ctx.home, '.kit-telemetry');
	fs.mkdirSync(telemDir, { recursive: true });
	fs.writeFileSync(path.join(telemDir, 'recall-spend.jsonl'), `${JSON.stringify({ at: new Date().toISOString(), provider: 'anthropic', usd: 22.0 })}\n`);
	const blocked = runArms(ctx);
	assert.equal(blocked.status, m.EXIT_PREFLIGHT, `over daily spend cap must exit 4\n${out(blocked)}`);
	assert.match(blocked.stderr, /PROVIDER_DAILY_SPEND_CAP/, 'stderr reports PROVIDER_DAILY_SPEND_CAP');
	assert.deepEqual(armsStarted(ctx), [], '0 arms started when spend cap blocks preflight');

	// End-to-end: --preflight-only with missing probe login exits 4 (EXIT_PREFLIGHT) cleanly without ReferenceError.
	const preCtx = setup(LABEL());
	const preEnv = { ...process.env, HOME: preCtx.home, USERPROFILE: preCtx.home, KIT_RECALL_SCRIPT: preCtx.stub, STUB_DIR: preCtx.stubDir };
	delete preEnv.CLAUDE_CONFIG_DIR;
	delete preEnv.KIT_CLAUDE_HOME;
	const preRes = spawnSync(process.execPath, [RUNNER, preCtx.label, '--release', preCtx.release, '--probe', preCtx.probe, '--preflight-only'], { encoding: 'utf8', env: preEnv, timeout: 60000 });
	assert.equal(preRes.status, m.EXIT_PREFLIGHT, `--preflight-only with missing probe login must exit 4\n${out(preRes)}`);
	assert.match(preRes.stderr, /no probe login file/, 'stderr reports missing probe login');
	assert.deepEqual(armsStarted(preCtx), [], '0 arms started on preflight failure');
});
