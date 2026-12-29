// Vendor-neutral test env sandbox (V2621-PATCH U2, Intake #240 Option A / A-clean).
// Every probe runs against temp fake-home fixtures; real user home is never touched.
import { test } from './harness.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import kitTemp from '../project/.claude/kit-temp.cjs';

kitTemp.sessionRoot();
const SANDBOX_MOD = path.resolve('scripts/test-env-sandbox.mjs');
const INSTALLER = path.resolve('scripts/kit-agy-install.mjs');
const RUNNER = path.resolve('scripts/test-run.mjs');
const HARNESS_URL = pathToFileURL(path.resolve('tests/harness.mjs')).href;

const EXPECTED_SANDBOX_KEYS = [
	'HOME',
	'USERPROFILE',
	'APPDATA',
	'LOCALAPPDATA',
	'XDG_CONFIG_HOME',
	'TEMP',
	'TMP',
	'TMPDIR',
	'CLAUDE_HOME',
	'KIT_CLAUDE_HOME',
	'CLAUDE_CONFIG_DIR',
	'GEMINI_HOME',
	'CODEX_HOME',
	'GROK_HOME',
];

const loadSandbox = async () => {
	assert.equal(fs.existsSync(SANDBOX_MOD), true, 'scripts/test-env-sandbox.mjs is missing');
	const mod = await import(pathToFileURL(SANDBOX_MOD).href);
	assert.equal(typeof mod.sandboxEnv, 'function', 'sandboxEnv export missing');
	assert.equal(typeof mod.assertTestWriteSafe, 'function', 'assertTestWriteSafe export missing');
	assert.equal(typeof mod.isInside, 'function', 'isInside export missing');
	assert.ok(Array.isArray(mod.SANDBOX_ENV_KEYS), 'SANDBOX_ENV_KEYS export missing');
	return mod;
};

const makeSkillsFixture = (parentDir) => {
	const skillsDir = path.join(parentDir, 'skills');
	fs.mkdirSync(path.join(skillsDir, 'demo-skill'), { recursive: true });
	fs.writeFileSync(path.join(skillsDir, 'demo-skill', 'SKILL.md'), '# Demo Skill\n', 'utf8');
	return skillsDir;
};

// why: guards rule:security-standards (Intake #240 Layer 1 redirects all 14 OS home/temp and provider vars under real sandbox root and normalizes mixed-case Windows keys)
test('sandboxEnv redirects all 14 OS/temp/provider vars inside KIT_TEST_SANDBOX_ROOT and strips mixed-case keys', async () => {
	const { SANDBOX_ENV_KEYS, sandboxEnv, isInside } = await loadSandbox();
	assert.deepEqual([...SANDBOX_ENV_KEYS], EXPECTED_SANDBOX_KEYS);

	const parent = kitTemp.makeTemp('sb-l1-');
	const sandboxRoot = path.join(parent, 'box');
	const fakeRealHome = path.join(parent, 'fake-home');
	fs.mkdirSync(fakeRealHome, { recursive: true });

	const baseEnv = {
		PATH: process.env.PATH || process.env.Path || '',
		CUSTOM_KEEP: 'keep-value',
		Home: fakeRealHome,
		UserProfile: fakeRealHome,
		AppData: path.join(fakeRealHome, 'AppData', 'Roaming'),
		LocalAppData: path.join(fakeRealHome, 'AppData', 'Local'),
		Temp: path.join(fakeRealHome, 'AppData', 'Local', 'Temp'),
		Tmp: path.join(fakeRealHome, 'AppData', 'Local', 'Temp'),
		TmpDir: path.join(fakeRealHome, 'tmp'),
		Gemini_Home: path.join(fakeRealHome, '.gemini'),
		Kit_Test_Mode: '0',
	};

	const env = sandboxEnv(sandboxRoot, baseEnv);
	const realRoot = fs.realpathSync.native(sandboxRoot);

	assert.equal(env.KIT_TEST_MODE, '1');
	assert.equal(env.KIT_TEST_SANDBOX_ROOT, realRoot);
	assert.equal(env.CUSTOM_KEEP, 'keep-value');
	assert.equal(baseEnv.UserProfile, fakeRealHome, 'baseEnv must not be mutated');

	for (const stale of ['Home', 'UserProfile', 'AppData', 'LocalAppData', 'Temp', 'Tmp', 'TmpDir', 'Gemini_Home', 'Kit_Test_Mode']) {
		assert.equal(Object.hasOwn(env, stale), false, `mixed-case stale key ${stale} must be removed`);
	}

	const expectedTmp = path.join(realRoot, 'tmp');
	assert.equal(env.TEMP, expectedTmp);
	assert.equal(env.TMP, expectedTmp);
	assert.equal(env.TMPDIR, expectedTmp);
	assert.equal(fs.statSync(expectedTmp).isDirectory(), true, 'sandbox tmp dir must exist');

	for (const key of SANDBOX_ENV_KEYS) {
		assert.equal(typeof env[key], 'string', `${key} must be set`);
		assert.equal(fs.statSync(env[key]).isDirectory(), true, `${key} directory must exist`);
		assert.equal(isInside(realRoot, env[key]), true, `${key} must stay inside KIT_TEST_SANDBOX_ROOT`);
		assert.equal(isInside(fakeRealHome, env[key]), false, `${key} must not point into real home`);
	}
});

// why: guards rule:security-standards (Intake #240 isInside handles ..foo sibling trap, trailing separators, symlinks, and Windows case/long-path normalization)
test('isInside resists ..foo sibling prefix traps, handles trailing separators, symlinks, and Windows normalization', async () => {
	const { isInside } = await loadSandbox();
	const parent = kitTemp.makeTemp('sb-inside-');
	const root = path.join(parent, 'sandbox');
	const outside = path.join(parent, 'outside');
	fs.mkdirSync(root, { recursive: true });
	fs.mkdirSync(outside, { recursive: true });

	assert.equal(isInside(root, root), true, 'root is inside itself');
	assert.equal(isInside(root, path.join(root, 'sub', 'file.txt')), true, 'nested child is inside');
	assert.equal(isInside(root, path.join(root, '..foo')), true, 'child named ..foo is inside root');
	assert.equal(isInside(root, path.join(parent, '..foo')), false, 'sibling named ..foo is outside root');
	assert.equal(isInside(root, `${root}-sibling`), false, 'prefix-matching sibling is outside root');
	assert.equal(isInside(`${root}${path.sep}`, `${path.join(root, 'nested')}${path.sep}`), true, 'trailing separators normalized');
	assert.equal(isInside(root, ''), false, 'empty child returns false');
	assert.equal(isInside('', root), false, 'empty parent returns false');
	assert.equal(isInside(root, '//evil-host/share/file'), false, 'UNC child returns false');

	const linkInside = path.join(root, 'escape-link');
	fs.symlinkSync(outside, linkInside, process.platform === 'win32' ? 'junction' : 'dir');
	assert.equal(isInside(root, linkInside), false, 'symlink pointing outside root must not read as inside');
	assert.equal(isInside(root, path.join(linkInside, 'deep', 'new.json')), false, 'non-existent child behind symlink must not read as inside');

	if (process.platform === 'win32') {
		const realRoot = fs.realpathSync.native(root);
		assert.equal(isInside(realRoot.toUpperCase(), path.join(realRoot.toLowerCase(), 'Sub', 'a.txt')), true, 'win32 comparison is case-insensitive');
		assert.equal(isInside(realRoot, `\\\\?\\${path.join(realRoot, 'long', 'child.txt')}`), true, 'win32 extended-length drive prefix normalized');
	}
});

// why: guards rule:security-standards (Intake #240 Layer 2 is 100% vendor-neutral with 0 hardcoded dotdirs, blocks ~/.future-vendor, rejects empty/UNC, and no-ops in production)
test('assertTestWriteSafe is vendor-neutral, rejects empty/UNC/real-home paths, enforces strict sandbox root, and no-ops in prod', async () => {
	const { assertTestWriteSafe } = await loadSandbox();

	// Source invariant: zero hardcoded vendor dotdirs in Layer 2 (assertTestWriteSafe).
	const src = fs.readFileSync(SANDBOX_MOD, 'utf8');
	const l2Start = src.indexOf('export function assertTestWriteSafe');
	assert.ok(l2Start >= 0, 'assertTestWriteSafe function declaration must exist in source');
	const l2Body = src.slice(l2Start);
	assert.doesNotMatch(l2Body, /\.(?:gemini|claude|codex|grok|t3)\b/i, 'Layer 2 must contain zero hardcoded vendor dotdirs');

	const fixture = kitTemp.makeTemp('sb-l2-');
	const fakeRealHome = path.join(fixture, 'fake-home');
	const fakeTmpInHome = path.join(fakeRealHome, 'AppData', 'Local', 'Temp');
	const sandboxRoot = path.join(fixture, 'sandbox');
	fs.mkdirSync(fakeTmpInHome, { recursive: true });
	fs.mkdirSync(sandboxRoot, { recursive: true });

	const futureVendorFile = path.join(fakeRealHome, '.future-vendor', 'config.json');

	// Production no-op when no test sentinel is active.
	const prodRes = assertTestWriteSafe(futureVendorFile, { env: {}, realHome: fakeRealHome });
	assert.deepEqual(prodRes, { checked: false, allowed: true, reason: 'not-test-mode' });

	// Standalone NODE_TEST_CONTEXT (no KIT_TEST_SANDBOX_ROOT) blocks ~/.future-vendor.
	assert.throws(
		() => assertTestWriteSafe(futureVendorFile, { env: { NODE_TEST_CONTEXT: 'child-v8' }, realHome: fakeRealHome, tmpRoot: fakeTmpInHome }),
		/test-mode write blocked to real user home/
	);

	// With KIT_TEST_SANDBOX_ROOT set: NO os.tmpdir() exemption outside sandboxRoot.
	const sbEnv = { KIT_TEST_MODE: '1', KIT_TEST_SANDBOX_ROOT: sandboxRoot };
	assert.throws(
		() => assertTestWriteSafe(path.join(fakeTmpInHome, 'probe.json'), { env: sbEnv, realHome: fakeRealHome, tmpRoot: fakeTmpInHome }),
		/test-mode write blocked to real user home/
	);
	assert.throws(
		() => assertTestWriteSafe(futureVendorFile, { env: sbEnv, realHome: fakeRealHome }),
		/test-mode write blocked to real user home/
	);
	assert.throws(
		() => assertTestWriteSafe(path.join(fixture, '..foo'), { env: sbEnv, realHome: fakeRealHome }),
		/escaped KIT_TEST_SANDBOX_ROOT/
	);
	assert.deepEqual(
		assertTestWriteSafe(path.join(sandboxRoot, '..foo', 'ok.json'), { env: sbEnv, realHome: fakeRealHome }),
		{ checked: true, allowed: true }
	);

	// Empty, whitespace, non-string, NUL, and UNC paths rejected in test mode.
	for (const bad of ['', '   ', null, undefined, `${sandboxRoot}\0null`, '\\\\server\\share\\file', '//server/share/file', '\\\\?\\UNC\\server\\share\\file']) {
		assert.throws(
			() => assertTestWriteSafe(bad, { env: sbEnv, realHome: fakeRealHome }),
			/empty path|UNC path|NUL byte/i,
			`must reject invalid path ${JSON.stringify(bad)}`
		);
	}
});

// why: guards rule:security-standards (Intake #240 symlink walk-up resolves nearest existing ancestor to catch links targeting real user home)
test('assertTestWriteSafe symlink walk-up blocks nested non-existent writes through a link into real home', async () => {
	const { assertTestWriteSafe } = await loadSandbox();
	const fixture = kitTemp.makeTemp('sb-walk-');
	const fakeRealHome = path.join(fixture, 'fake-home');
	const sandboxRoot = path.join(fixture, 'sandbox');
	const targetDir = path.join(fakeRealHome, '.future-vendor');
	fs.mkdirSync(targetDir, { recursive: true });
	fs.mkdirSync(sandboxRoot, { recursive: true });

	const linkDir = path.join(sandboxRoot, 'linked-vendor');
	fs.symlinkSync(targetDir, linkDir, process.platform === 'win32' ? 'junction' : 'dir');

	const nestedNewFile = path.join(linkDir, 'deep', 'nonexistent', 'hooks.json');
	assert.throws(
		() => assertTestWriteSafe(nestedNewFile, {
			env: { KIT_TEST_MODE: '1', KIT_TEST_SANDBOX_ROOT: sandboxRoot },
			realHome: fakeRealHome,
		}),
		/test-mode write blocked to real user home/
	);
});

// why: guards rule:security-standards (Intake #240 ADV-1..5 real installAgy probes and test-run.mjs sandbox isolation with 0 real-home touches)
test('ADV-1..5 real installAgy probes and test-run.mjs isolate all writes from fake real home', async () => {
	const { SANDBOX_ENV_KEYS, sandboxEnv, assertTestWriteSafe, isInside } = await loadSandbox();
	const { installAgy } = await import(pathToFileURL(INSTALLER).href);

	const fixture = kitTemp.makeTemp('sb-adv-');
	const fakeRealHome = path.join(fixture, 'fake-real-home');
	const fakeGeminiConfig = path.join(fakeRealHome, '.gemini', 'config');
	const fakeHooksFile = path.join(fakeGeminiConfig, 'hooks.json');
	const sandboxRoot = path.join(fixture, 'sandbox');
	const skillsDir = makeSkillsFixture(sandboxRoot);
	fs.mkdirSync(fakeGeminiConfig, { recursive: true });
	fs.mkdirSync(path.join(fakeRealHome, '.claude'), { recursive: true });
	fs.mkdirSync(path.join(fakeRealHome, '.grok'), { recursive: true });
	fs.mkdirSync(path.join(fakeRealHome, '.future-vendor'), { recursive: true });

	const node = fs.realpathSync.native(process.execPath);

	// Control: legitimate sandboxed installAgy succeeds inside KIT_TEST_SANDBOX_ROOT.
	const prevSandboxRoot = process.env.KIT_TEST_SANDBOX_ROOT;
	const prevTestMode = process.env.KIT_TEST_MODE;
	process.env.KIT_TEST_MODE = '1';
	process.env.KIT_TEST_SANDBOX_ROOT = fs.realpathSync.native(sandboxRoot);
	try {
		const ctrlProj = path.join(sandboxRoot, 'ctrl-proj');
		const ctrlClaude = path.join(sandboxRoot, 'ctrl-claude');
		const ctrlGrok = path.join(sandboxRoot, 'ctrl-grok');
		const ctrlGemini = path.join(sandboxRoot, 'ctrl-gemini');
		fs.mkdirSync(ctrlProj, { recursive: true });
		await installAgy({
			projectDir: ctrlProj,
			claudeHome: ctrlClaude,
			grokHome: ctrlGrok,
			geminiHome: ctrlGemini,
			skillsDir,
			nodePath: node,
		});
		assert.equal(fs.existsSync(path.join(ctrlGemini, 'config', 'hooks.json')), true, 'control sandboxed install must succeed');
		assert.equal(fs.existsSync(fakeHooksFile), false, 'control must never touch fakeRealHome');

		// ADV-1: direct CLI run with sandboxEnv applied (as harness.mjs does) isolates GEMINI_HOME/HOME/USERPROFILE.
		const adv1Root = path.join(sandboxRoot, 'adv1');
		const adv1Proj = path.join(adv1Root, 'proj');
		fs.mkdirSync(adv1Proj, { recursive: true });
		const adv1Env = sandboxEnv(adv1Root, {
			PATH: process.env.PATH || process.env.Path || '',
			SystemRoot: process.env.SystemRoot || '',
			HOME: fakeRealHome,
			USERPROFILE: fakeRealHome,
			NODE_TEST_CONTEXT: 'child-v8',
		});
		const adv1Run = spawnSync(node, [INSTALLER], { cwd: adv1Proj, encoding: 'utf8', env: adv1Env, timeout: 60000 });
		assert.equal(adv1Run.status, 0, `ADV-1 sandboxed CLI must succeed: ${adv1Run.stdout}${adv1Run.stderr}`);
		assert.equal(fs.existsSync(path.join(adv1Env.GEMINI_HOME, 'config', 'hooks.json')), true, 'ADV-1 must write inside sandboxed GEMINI_HOME');
		assert.equal(fs.existsSync(fakeHooksFile), false, 'ADV-1 must never touch fakeRealHome');

		// ADV-2: standalone test skipping harness.mjs and test-run.mjs (NODE_TEST_CONTEXT set, no KIT_TEST_SANDBOX_ROOT).
		assert.throws(
			() => assertTestWriteSafe(path.join(fakeRealHome, '.gemini'), {
				env: { NODE_TEST_CONTEXT: 'child-v8' },
				realHome: fakeRealHome,
				tmpRoot: path.join(fakeRealHome, 'AppData', 'Local', 'Temp'),
			}),
			/test-mode write blocked to real user home/
		);

		// ADV-3: Windows USERPROFILE fallback when GEMINI_HOME and HOME are unset (including mixed-case UserProfile).
		const adv3Root = path.join(sandboxRoot, 'adv3');
		const adv3Proj = path.join(adv3Root, 'proj');
		fs.mkdirSync(adv3Proj, { recursive: true });
		const adv3Env = sandboxEnv(adv3Root, {
			PATH: process.env.PATH || process.env.Path || '',
			SystemRoot: process.env.SystemRoot || '',
			UserProfile: fakeRealHome,
		});
		const adv3Run = spawnSync(node, [INSTALLER], { cwd: adv3Proj, encoding: 'utf8', env: adv3Env, timeout: 60000 });
		assert.equal(adv3Run.status, 0, `ADV-3 sandboxed CLI must succeed: ${adv3Run.stdout}${adv3Run.stderr}`);
		assert.equal(fs.existsSync(path.join(adv3Env.GEMINI_HOME, 'config', 'hooks.json')), true, 'ADV-3 must write inside sandboxed GEMINI_HOME');
		assert.equal(fs.existsSync(fakeHooksFile), false, 'ADV-3 must never touch fakeRealHome');

		// ADV-3b: real USERPROFILE-only fallback (no GEMINI_HOME, no HOME, poisoned USERPROFILE outside sandbox) is blocked by Layer 2.
		const adv3bProj = path.join(sandboxRoot, 'adv3b-proj');
		fs.mkdirSync(adv3bProj, { recursive: true });
		const adv3bEnv = {
			PATH: process.env.PATH || process.env.Path || '',
			SystemRoot: process.env.SystemRoot || '',
			USERPROFILE: fakeRealHome,
			KIT_CLAUDE_HOME: path.join(sandboxRoot, 'adv3b-claude'),
			GROK_HOME: path.join(sandboxRoot, 'adv3b-grok'),
			KIT_TEST_MODE: '1',
			KIT_TEST_SANDBOX_ROOT: fs.realpathSync.native(sandboxRoot),
		};
		const adv3bRun = spawnSync(node, [INSTALLER], { cwd: adv3bProj, encoding: 'utf8', env: adv3bEnv, timeout: 60000 });
		assert.notEqual(adv3bRun.status, 0, 'ADV-3b unredirected USERPROFILE fallback must fail closed');
		assert.match(`${adv3bRun.stdout}${adv3bRun.stderr}`, /Held: test-mode write (?:blocked to real user home \(outside KIT_TEST_SANDBOX_ROOT\)|escaped KIT_TEST_SANDBOX_ROOT)/, 'ADV-3b must fail via Layer 2 sandbox guard');
		assert.equal(fs.existsSync(fakeHooksFile), false, 'ADV-3b must never touch fakeRealHome');

		// ADV-4a: root symlink/junction geminiHome -> fakeRealHome/.gemini blocked by assertTestWriteSafe before refuseLinks.
		const adv4aLink = path.join(sandboxRoot, 'adv4a-link');
		fs.symlinkSync(path.join(fakeRealHome, '.gemini'), adv4aLink, process.platform === 'win32' ? 'junction' : 'dir');
		const adv4aProj = path.join(sandboxRoot, 'adv4a-proj');
		fs.mkdirSync(adv4aProj, { recursive: true });
		await assert.rejects(
			() => installAgy({
				projectDir: adv4aProj,
				claudeHome: path.join(sandboxRoot, 'adv4a-claude'),
				grokHome: path.join(sandboxRoot, 'adv4a-grok'),
				geminiHome: adv4aLink,
				skillsDir,
				nodePath: node,
			}),
			/Held: test-mode write (?:blocked to real user home \(outside KIT_TEST_SANDBOX_ROOT\)|escaped KIT_TEST_SANDBOX_ROOT)/
		);
		assert.equal(fs.existsSync(fakeHooksFile), false, 'ADV-4a must never touch fakeRealHome');

		// ADV-4b: nested symlink/junction geminiHome/config -> fakeRealHome/.gemini/config blocked by refuseLinks.
		const adv4bGemini = path.join(sandboxRoot, 'adv4b-gemini');
		const adv4bProj = path.join(sandboxRoot, 'adv4b-proj');
		fs.mkdirSync(adv4bGemini, { recursive: true });
		fs.mkdirSync(adv4bProj, { recursive: true });
		fs.symlinkSync(fakeGeminiConfig, path.join(adv4bGemini, 'config'), process.platform === 'win32' ? 'junction' : 'dir');
		await assert.rejects(
			() => installAgy({
				projectDir: adv4bProj,
				claudeHome: path.join(sandboxRoot, 'adv4b-claude'),
				grokHome: path.join(sandboxRoot, 'adv4b-grok'),
				geminiHome: adv4bGemini,
				skillsDir,
				nodePath: node,
			}),
			/symlink|junction/i
		);
		assert.equal(fs.existsSync(fakeHooksFile), false, 'ADV-4b must never touch fakeRealHome');

		// ADV-5: in-process installAgy called with explicit target outside KIT_TEST_SANDBOX_ROOT (fakeRealHome/.gemini).
		const adv5Proj = path.join(sandboxRoot, 'adv5-proj');
		fs.mkdirSync(adv5Proj, { recursive: true });
		await assert.rejects(
			() => installAgy({
				projectDir: adv5Proj,
				claudeHome: path.join(sandboxRoot, 'adv5-claude'),
				grokHome: path.join(sandboxRoot, 'adv5-grok'),
				geminiHome: path.join(fakeRealHome, '.gemini'),
				skillsDir,
				nodePath: node,
			}),
			/Held: test-mode write (?:blocked to real user home \(outside KIT_TEST_SANDBOX_ROOT\)|escaped KIT_TEST_SANDBOX_ROOT)/
		);
		assert.equal(fs.existsSync(fakeHooksFile), false, 'ADV-5 must never touch fakeRealHome');
	} finally {
		if (prevSandboxRoot === undefined) delete process.env.KIT_TEST_SANDBOX_ROOT;
		else process.env.KIT_TEST_SANDBOX_ROOT = prevSandboxRoot;
		if (prevTestMode === undefined) delete process.env.KIT_TEST_MODE;
		else process.env.KIT_TEST_MODE = prevTestMode;
	}

	// Runner integration: plain node:test probe (without harness.mjs) proves scripts/test-run.mjs itself sandboxes all 14 keys.
	const runnerFixture = kitTemp.makeTemp('sb-runner-');
	const reportFile = path.join(runnerFixture, 'env-report.json');
	const probeTest = path.join(runnerFixture, 'probe.test.mjs');
	fs.writeFileSync(
		probeTest,
		[
			"import { test } from 'node:test';",
			"import fs from 'node:fs';",
			`test('records runner sandbox env', () => {`,
			`  const keys = ${JSON.stringify([...SANDBOX_ENV_KEYS, 'KIT_TEST_MODE', 'KIT_TEST_SANDBOX_ROOT'])};`,
			`  const snap = Object.fromEntries(keys.map((k) => [k, process.env[k]]));`,
			`  fs.writeFileSync(${JSON.stringify(reportFile)}, JSON.stringify(snap), 'utf8');`,
			`});`,
			'',
		].join('\n'),
		'utf8'
	);
	const runnerEnv = {
		...process.env,
		CI: 'true',
		KIT_LOAD_GUARD_OFF: '1',
		HOME: fakeRealHome,
		USERPROFILE: fakeRealHome,
		GEMINI_HOME: path.join(fakeRealHome, '.gemini'),
	};
	delete runnerEnv.KIT_TEST_SANDBOX_ROOT;
	delete runnerEnv.KIT_TEST_MODE;
	const runRes = spawnSync(node, [RUNNER, '--shards', '1', probeTest], { cwd: runnerFixture, encoding: 'utf8', env: runnerEnv, timeout: 60000 });
	assert.equal(runRes.status, 0, `test-run.mjs probe failed: ${runRes.stdout}${runRes.stderr}`);
	const snap = JSON.parse(fs.readFileSync(reportFile, 'utf8'));
	assert.equal(snap.KIT_TEST_MODE, '1', 'test-run.mjs must set KIT_TEST_MODE=1');
	assert.ok(snap.KIT_TEST_SANDBOX_ROOT, 'test-run.mjs must set KIT_TEST_SANDBOX_ROOT');
	assert.equal(snap.TEMP, snap.KIT_TEST_SANDBOX_ROOT, 'test-run.mjs must set canonical TEMP equal to KIT_TEST_SANDBOX_ROOT');
	for (const key of SANDBOX_ENV_KEYS) {
		assert.ok(snap[key], `test-run.mjs must set ${key}`);
		assert.equal(isInside(snap.KIT_TEST_SANDBOX_ROOT, snap[key]), true, `test-run.mjs ${key} must be inside KIT_TEST_SANDBOX_ROOT`);
		assert.equal(isInside(fakeRealHome, snap[key]), false, `test-run.mjs ${key} must not point into fakeRealHome`);
	}
});

// why: guards rule:security-standards (R1 P0-1: sandboxEnv refuses symlink/junction at sandbox subdirs, intermediate appdata, and .gitconfig with 0 writes outside sandbox)
test('sandboxEnv refuses symlink or junction at sandbox subdirs and .gitconfig without writing outside sandbox', async () => {
	const { sandboxEnv } = await loadSandbox();
	const fixture = kitTemp.makeTemp('sb-p0-1-');
	const outsideDir = path.join(fixture, 'outside-target');
	const outsideGitconfig = path.join(outsideDir, 'escaped.gitconfig');
	fs.mkdirSync(outsideDir, { recursive: true });

	// 1) Junction/symlink planted at <sandbox>/home must throw and write 0 bytes to outsideDir/.gitconfig.
	const boxHomeLink = path.join(fixture, 'box-home-link');
	fs.mkdirSync(boxHomeLink, { recursive: true });
	fs.symlinkSync(outsideDir, path.join(boxHomeLink, 'home'), process.platform === 'win32' ? 'junction' : 'dir');
	assert.throws(
		() => sandboxEnv(boxHomeLink, { PATH: process.env.PATH || process.env.Path || '' }),
		/Held: sandboxEnv refused (?:path outside sandbox root|symlink or junction in sandbox path)/,
		'sandboxEnv must reject linked home subdir'
	);
	assert.equal(fs.existsSync(path.join(outsideDir, '.gitconfig')), false, 'linked home must not write .gitconfig outside sandbox');

	// 2) Junction/symlink planted at intermediate <sandbox>/appdata must throw before creating roaming/local.
	const boxAppdataLink = path.join(fixture, 'box-appdata-link');
	fs.mkdirSync(boxAppdataLink, { recursive: true });
	fs.symlinkSync(outsideDir, path.join(boxAppdataLink, 'appdata'), process.platform === 'win32' ? 'junction' : 'dir');
	assert.throws(
		() => sandboxEnv(boxAppdataLink, { PATH: process.env.PATH || process.env.Path || '' }),
		/Held: sandboxEnv refused (?:path outside sandbox root|symlink or junction in sandbox path)/,
		'sandboxEnv must reject linked intermediate appdata dir'
	);
	assert.equal(fs.existsSync(path.join(outsideDir, 'roaming')), false, 'linked appdata must not create roaming outside sandbox');

	// 3) Dangling symlink (or junction fallback on win32 without SeCreateSymbolicLinkPrivilege) at <sandbox>/home/.gitconfig must throw and write nothing outside.
	const boxGitLink = path.join(fixture, 'box-git-link');
	const homeDir = path.join(boxGitLink, 'home');
	fs.mkdirSync(homeDir, { recursive: true });
	const gitLinkPath = path.join(homeDir, '.gitconfig');
	let linkCreated = false;
	try {
		fs.symlinkSync(outsideGitconfig, gitLinkPath, 'file');
		linkCreated = true;
	} catch (e) {
		if (process.platform !== 'win32' || (e?.code !== 'EPERM' && e?.code !== 'EACCES')) throw e;
	}
	if (!linkCreated) {
		fs.symlinkSync(outsideDir, gitLinkPath, 'junction');
	}
	assert.throws(
		() => sandboxEnv(boxGitLink, { PATH: process.env.PATH || process.env.Path || '' }),
		/refused unsafe .*\.gitconfig/,
		'sandboxEnv must reject symlinked .gitconfig'
	);
	assert.equal(fs.existsSync(outsideGitconfig), false, 'symlinked .gitconfig must write 0 bytes outside sandbox');
});

// why: guards rule:security-standards (R1 P1-1: harness.mjs loads sandbox synchronously so sibling static imports observe sandboxed os.homedir())
test('harness.mjs applies sandbox synchronously before a sibling static import captures os.homedir()', async () => {
	const { isInside } = await loadSandbox();
	const fixture = kitTemp.makeTemp('sb-p1-1-');
	const fakeHome = path.join(fixture, 'fake-home');
	const reportFile = path.join(fixture, 'captured.json');
	fs.mkdirSync(fakeHome, { recursive: true });

	const siblingPath = path.join(fixture, 'sibling.mjs');
	fs.writeFileSync(
		siblingPath,
		[
			"import os from 'node:os';",
			'export const capturedHome = os.homedir();',
			'export const capturedSandboxRoot = process.env.KIT_TEST_SANDBOX_ROOT || "";',
			'export const capturedGeminiHome = process.env.GEMINI_HOME || "";',
			'',
		].join('\n'),
		'utf8'
	);

	const entryTest = path.join(fixture, 'sync-order.test.mjs');
	fs.writeFileSync(
		entryTest,
		[
			`import { test } from ${JSON.stringify(HARNESS_URL)};`,
			"import fs from 'node:fs';",
			"import { capturedHome, capturedSandboxRoot, capturedGeminiHome } from './sibling.mjs';",
			"test('records sibling capture', () => {",
			`  fs.writeFileSync(${JSON.stringify(reportFile)}, JSON.stringify({ capturedHome, capturedSandboxRoot, capturedGeminiHome }), 'utf8');`,
			'});',
			'',
		].join('\n'),
		'utf8'
	);

	const env = {
		PATH: process.env.PATH || process.env.Path || '',
		SystemRoot: process.env.SystemRoot || '',
		HOME: fakeHome,
		USERPROFILE: fakeHome,
		TEMP: fixture,
		TMP: fixture,
		TMPDIR: fixture,
	};
	const run = spawnSync(fs.realpathSync.native(process.execPath), ['--test', entryTest], {
		cwd: fixture,
		encoding: 'utf8',
		env,
		timeout: 30000,
	});
	assert.equal(run.status, 0, `sync-order subprocess failed: ${run.stdout}${run.stderr}`);
	const data = JSON.parse(fs.readFileSync(reportFile, 'utf8'));
	assert.ok(data.capturedSandboxRoot, 'sibling import must see KIT_TEST_SANDBOX_ROOT set synchronously');
	assert.equal(isInside(data.capturedSandboxRoot, data.capturedHome), true, 'sibling os.homedir() must land inside KIT_TEST_SANDBOX_ROOT');
	assert.equal(isInside(fakeHome, data.capturedHome), false, 'sibling os.homedir() must not leak fakeHome');
	assert.equal(isInside(data.capturedSandboxRoot, data.capturedGeminiHome), true, 'sibling GEMINI_HOME must land inside KIT_TEST_SANDBOX_ROOT');
});

// why: guards rule:security-standards (R1 P1-2: sandboxEnv and assertTestWriteSafe reject any sandbox root or allowedRoot enclosing real user home)
test('sandboxEnv and assertTestWriteSafe reject sandbox roots containing real user home', async () => {
	const { sandboxEnv, assertTestWriteSafe } = await loadSandbox();
	const fixture = kitTemp.makeTemp('sb-p1-2-');
	const fakeRealHome = path.join(fixture, 'users', 'alice');
	const parentOfHome = path.join(fixture, 'users');
	const validSandbox = path.join(fixture, 'sandbox');
	fs.mkdirSync(fakeRealHome, { recursive: true });
	fs.mkdirSync(validSandbox, { recursive: true });

	assert.throws(
		() => sandboxEnv(fakeRealHome, {}, { realHome: fakeRealHome }),
		/real user home/i,
		'sandboxEnv must reject sandboxRoot === realHome'
	);
	assert.throws(
		() => sandboxEnv(parentOfHome, {}, { realHome: fakeRealHome }),
		/real user home/i,
		'sandboxEnv must reject sandboxRoot enclosing realHome'
	);
	assert.throws(
		() => sandboxEnv(validSandbox, {}, { sandboxRoot: parentOfHome, realHome: fakeRealHome }),
		/real user home/i,
		'sandboxEnv must reject opts.sandboxRoot enclosing realHome'
	);

	const targetInHome = path.join(fakeRealHome, '.future-vendor', 'config.json');
	assert.throws(
		() => assertTestWriteSafe(targetInHome, {
			env: { KIT_TEST_MODE: '1', KIT_TEST_SANDBOX_ROOT: fakeRealHome },
			realHome: fakeRealHome,
		}),
		/real user home/i,
		'assertTestWriteSafe must reject KIT_TEST_SANDBOX_ROOT === realHome'
	);
	assert.throws(
		() => assertTestWriteSafe(targetInHome, {
			env: { KIT_TEST_MODE: '1', KIT_TEST_SANDBOX_ROOT: parentOfHome },
			realHome: fakeRealHome,
		}),
		/real user home/i,
		'assertTestWriteSafe must reject KIT_TEST_SANDBOX_ROOT enclosing realHome'
	);
	assert.throws(
		() => assertTestWriteSafe(path.join(validSandbox, 'ok.json'), {
			env: { KIT_TEST_MODE: '1', KIT_TEST_SANDBOX_ROOT: validSandbox },
			realHome: fakeRealHome,
			allowedRoots: [parentOfHome],
		}),
		/real user home/i,
		'assertTestWriteSafe must reject allowedRoots entry enclosing realHome'
	);
});

// why: guards rule:security-standards (R1 P1-3: seeded sandbox .gitconfig preserves CI core.longpaths and init.defaultBranch settings)
test('sandboxEnv seeded .gitconfig preserves core.longpaths = true and init.defaultBranch = main', async () => {
	const { sandboxEnv } = await loadSandbox();
	const box = path.join(kitTemp.makeTemp('sb-p1-3-'), 'box');
	const env = sandboxEnv(box, {});
	const gitconfigPath = path.join(env.HOME, '.gitconfig');
	assert.equal(fs.existsSync(gitconfigPath), true, 'seeded .gitconfig must exist in sandbox HOME');
	const body = fs.readFileSync(gitconfigPath, 'utf8');
	assert.match(body, /\[core\][\s\S]*longpaths\s*=\s*true/, 'seeded .gitconfig must set core.longpaths = true');
	assert.match(body, /\[init\][\s\S]*defaultBranch\s*=\s*main/, 'seeded .gitconfig must set init.defaultBranch = main');
	assert.match(body, /\[commit\][\s\S]*gpgsign\s*=\s*false/, 'seeded .gitconfig must keep commit.gpgsign = false');
});

// why: guards rule:security-standards (R1 P2-1: unset KIT_TEST_SANDBOX_ROOT on win32 ignores poisoned TEMP/TMP and pins exemption strictly to realHome/AppData/Local/Temp)
test('assertTestWriteSafe ignores poisoned TEMP/TMP when KIT_TEST_SANDBOX_ROOT is unset on win32', async () => {
	const { assertTestWriteSafe } = await loadSandbox();
	const fixture = kitTemp.makeTemp('sb-p2-1-');
	const fakeRealHome = path.join(fixture, 'fake-home');
	const poisonedVendorDir = path.join(fakeRealHome, '.v');
	const winAppDataTemp = path.join(fakeRealHome, 'AppData', 'Local', 'Temp');
	fs.mkdirSync(poisonedVendorDir, { recursive: true });
	fs.mkdirSync(winAppDataTemp, { recursive: true });

	assert.throws(
		() => assertTestWriteSafe(path.join(poisonedVendorDir, 'payload.json'), {
			env: { NODE_TEST_CONTEXT: 'child-v8', TEMP: poisonedVendorDir, TMP: poisonedVendorDir },
			realHome: fakeRealHome,
			platform: 'win32',
		}),
		/test-mode write blocked to real user home/,
		'poisoning TEMP/TMP to fakeHome/.v must NOT bypass unset-sandbox guard'
	);
	assert.deepEqual(
		assertTestWriteSafe(path.join(winAppDataTemp, 'legit.tmp'), {
			env: { NODE_TEST_CONTEXT: 'child-v8', TEMP: poisonedVendorDir, TMP: poisonedVendorDir },
			realHome: fakeRealHome,
			platform: 'win32',
		}),
		{ checked: true, allowed: true },
		'canonical realHome/AppData/Local/Temp stays allowed when KIT_TEST_SANDBOX_ROOT is unset on win32'
	);
});

// why: guards rule:security-standards (Sweep R4-F1 + R3-F5 + R1-F3: non-canonical alias runRoot works for opts.tmpDir and secondary git/XDG/npm vars are isolated)
test('sandboxEnv canonicalizes aliased opts.tmpDir and isolates GIT_CONFIG_GLOBAL, XDG dirs, and npm cache', async () => {
	const { sandboxEnv, isInside } = await loadSandbox();
	const fixture = kitTemp.makeTemp('sb-alias-');
	const realRunRoot = path.join(fixture, 'real-run-root');
	const aliasRunRoot = path.join(fixture, 'alias-run-root');
	const workDir = path.join(realRunRoot, 'work');
	fs.mkdirSync(workDir, { recursive: true });
	fs.symlinkSync(realRunRoot, aliasRunRoot, process.platform === 'win32' ? 'junction' : 'dir');

	const fakeRealHome = path.join(fixture, 'fake-home');
	fs.mkdirSync(fakeRealHome, { recursive: true });

	const env = sandboxEnv(workDir, {
		PATH: process.env.PATH || process.env.Path || '',
		GIT_CONFIG_GLOBAL: path.join(fakeRealHome, '.gitconfig'),
		XDG_DATA_HOME: path.join(fakeRealHome, '.local', 'share'),
		XDG_CACHE_HOME: path.join(fakeRealHome, '.cache'),
		XDG_STATE_HOME: path.join(fakeRealHome, '.local', 'state'),
		npm_config_cache: path.join(fakeRealHome, '.npm'),
		npm_config_userconfig: path.join(fakeRealHome, '.npmrc'),
	}, {
		sandboxRoot: aliasRunRoot,
		tmpDir: aliasRunRoot,
		realHome: fakeRealHome,
	});

	assert.equal(env.TEMP, env.KIT_TEST_SANDBOX_ROOT, 'canonical TEMP must equal canonical KIT_TEST_SANDBOX_ROOT even for aliased runRoot');
	assert.equal(env.TMP, env.KIT_TEST_SANDBOX_ROOT);
	assert.equal(env.TMPDIR, env.KIT_TEST_SANDBOX_ROOT);
	assert.equal(env.GIT_CONFIG_GLOBAL, path.join(env.HOME, '.gitconfig'), 'GIT_CONFIG_GLOBAL must point to sandbox .gitconfig');
	assert.equal(isInside(env.KIT_TEST_SANDBOX_ROOT, env.XDG_DATA_HOME), true, 'XDG_DATA_HOME must sit inside sandbox');
	assert.equal(isInside(env.KIT_TEST_SANDBOX_ROOT, env.XDG_CACHE_HOME), true, 'XDG_CACHE_HOME must sit inside sandbox');
	assert.equal(isInside(env.KIT_TEST_SANDBOX_ROOT, env.XDG_STATE_HOME), true, 'XDG_STATE_HOME must sit inside sandbox');
	assert.equal(env.npm_config_cache, undefined, 'npm_config_cache must be stripped');
	assert.equal(env.npm_config_userconfig, undefined, 'npm_config_userconfig must be stripped');
	if (process.platform === 'win32') {
		assert.equal(`${env.HOMEDRIVE}${env.HOMEPATH}`.toLowerCase(), env.HOME.toLowerCase(), 'HOMEDRIVE+HOMEPATH must match sandbox HOME on win32');
	}

	// Symlinked subdir inside aliased runRoot passed as tmpDir must STILL be refused.
	const outsideDir = path.join(fixture, 'outside-tmp');
	fs.mkdirSync(outsideDir, { recursive: true });
	const badSub = path.join(realRunRoot, 'linked-tmp');
	fs.symlinkSync(outsideDir, badSub, process.platform === 'win32' ? 'junction' : 'dir');
	assert.throws(
		() => sandboxEnv(workDir, {}, { sandboxRoot: aliasRunRoot, tmpDir: path.join(aliasRunRoot, 'linked-tmp'), realHome: fakeRealHome }),
		/refused symlink or junction in sandbox path|tmpDir must sit inside/
	);
});

// why: guards rule:security-standards (Sweep R1-F2: dangling junction/symlink inside sandbox pointing to non-existent real-home target is refused)
test('assertTestWriteSafe refuses a dangling junction or symlink inside sandbox targeting non-existent real home', async () => {
	const { assertTestWriteSafe } = await loadSandbox();
	const fixture = kitTemp.makeTemp('sb-dangling-');
	const fakeRealHome = path.join(fixture, 'fake-home');
	const sandboxRoot = path.join(fixture, 'sandbox');
	fs.mkdirSync(fakeRealHome, { recursive: true });
	fs.mkdirSync(sandboxRoot, { recursive: true });

	const nonexistentHomeTarget = path.join(fakeRealHome, '.future-not-yet-created');
	const danglingLink = path.join(sandboxRoot, 'dangling-link');
	fs.symlinkSync(nonexistentHomeTarget, danglingLink, process.platform === 'win32' ? 'junction' : 'dir');

	assert.throws(
		() => assertTestWriteSafe(path.join(danglingLink, 'hooks.json'), {
			env: { KIT_TEST_MODE: '1', KIT_TEST_SANDBOX_ROOT: sandboxRoot },
			realHome: fakeRealHome,
		}),
		/dangling symlink or junction/i,
		'dangling link inside sandbox must never pass assertTestWriteSafe'
	);
});

// why: guards rule:security-standards (Sweep R1-F1 + R5-F1: harness.mjs rejects incomplete inherited KIT_TEST_SANDBOX_ROOT and rebuilds full Layer 1 sandbox)
test('harness.mjs ignores an incomplete inherited KIT_TEST_SANDBOX_ROOT and applies full Layer 1 sandbox', async () => {
	const { SANDBOX_ENV_KEYS, isInside } = await loadSandbox();
	const fixture = kitTemp.makeTemp('sb-partial-root-');
	const fakeHome = path.join(fixture, 'fake-home');
	const bogusRoot = path.join(fixture, 'bogus-root');
	const reportFile = path.join(fixture, 'harness-snap.json');
	fs.mkdirSync(fakeHome, { recursive: true });
	fs.mkdirSync(bogusRoot, { recursive: true });

	const probe = path.join(fixture, 'partial-root.test.mjs');
	fs.writeFileSync(
		probe,
		[
			`import { test } from ${JSON.stringify(HARNESS_URL)};`,
			"import fs from 'node:fs';",
			`test('checks complete harness sandbox', () => {`,
			`  const keys = ${JSON.stringify([...SANDBOX_ENV_KEYS, 'KIT_TEST_MODE', 'KIT_TEST_SANDBOX_ROOT'])};`,
			`  const snap = Object.fromEntries(keys.map((k) => [k, process.env[k]]));`,
			`  fs.writeFileSync(${JSON.stringify(reportFile)}, JSON.stringify(snap), 'utf8');`,
			`});`,
			'',
		].join('\n'),
		'utf8'
	);

	const env = {
		PATH: process.env.PATH || process.env.Path || '',
		SystemRoot: process.env.SystemRoot || '',
		HOME: fakeHome,
		USERPROFILE: fakeHome,
		APPDATA: path.join(fakeHome, 'AppData', 'Roaming'),
		LOCALAPPDATA: path.join(fakeHome, 'AppData', 'Local'),
		KIT_TEST_SANDBOX_ROOT: bogusRoot,
	};
	const res = spawnSync(fs.realpathSync.native(process.execPath), ['--test', probe], { cwd: fixture, encoding: 'utf8', env, timeout: 60000 });
	assert.equal(res.status, 0, `partial-root harness probe failed: ${res.stdout}${res.stderr}`);
	const snap = JSON.parse(fs.readFileSync(reportFile, 'utf8'));
	assert.equal(snap.KIT_TEST_MODE, '1', 'harness must set KIT_TEST_MODE=1 when inherited root is incomplete');
	assert.ok(snap.KIT_TEST_SANDBOX_ROOT, 'harness must set KIT_TEST_SANDBOX_ROOT');
	for (const key of SANDBOX_ENV_KEYS) {
		assert.ok(snap[key], `harness must populate ${key}`);
		assert.equal(isInside(snap.KIT_TEST_SANDBOX_ROOT, snap[key]), true, `harness ${key} must sit inside KIT_TEST_SANDBOX_ROOT`);
		assert.equal(isInside(fakeHome, snap[key]), false, `harness ${key} must not remain in fakeHome`);
	}
});
