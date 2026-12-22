import { test } from './harness.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import kitTemp from '../project/.claude/kit-temp.cjs';

const KIT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const authMod = () => import(new URL('../scripts/recall-auth.mjs', import.meta.url).href);
const armsMod = () => import(new URL('../scripts/recall-arms.mjs', import.meta.url).href);
const apiMod = () => import(new URL('../scripts/recall-api-runner.mjs', import.meta.url).href);

// why: catches agy login --status preflight failing to distinguish signed-in (0) from unauthenticated (1 -> PREFLIGHT_LOCAL exit 4, 0 strikes)
test('V235 U1 probeAgyLoginStatus returns ok on exit 0 and PREFLIGHT_LOCAL exit 4 with 0 strikes on exit 1 or ENOENT', async () => {
	const mod = await authMod();
	assert.equal(typeof mod.probeAgyLoginStatus, 'function', 'recall-auth exports probeAgyLoginStatus');

	const okCalls = [];
	const ok = mod.probeAgyLoginStatus({
		env: { USERPROFILE: 'C:\\iso', PATH: 'C:\\bin' },
		spawn: (bin, args, opts) => {
			okCalls.push({ bin, args, opts });
			return { status: 0, stdout: 'Logged in\n', stderr: '' };
		},
	});
	assert.equal(ok.ok, true);
	assert.equal(ok.authenticated, true);
	assert.equal(ok.exitCode, 0);
	assert.equal(ok.strikes, 0);
	assert.equal(typeof ok.authProbeMs, 'number');
	assert.equal(okCalls[0].bin, 'agy');
	assert.deepEqual(okCalls[0].args, ['login', '--status']);

	const fail = mod.probeAgyLoginStatus({
		spawn: () => ({ status: 1, stdout: '', stderr: 'Not logged in' }),
	});
	assert.deepEqual(
		[fail.ok, fail.authenticated, fail.exitCode, fail.code, fail.hookFault, fail.strikes],
		[false, false, 4, 'PREFLIGHT_LOCAL', false, 0],
	);

	const missing = mod.probeAgyLoginStatus({
		spawn: () => ({ status: null, error: Object.assign(new Error('ENOENT'), { code: 'ENOENT' }), stdout: '', stderr: '' }),
	});
	assert.deepEqual(
		[missing.ok, missing.authenticated, missing.exitCode, missing.code, missing.strikes],
		[false, false, 4, 'PREFLIGHT_LOCAL', 0],
	);
});

// why: catches Google recall auth accepting retired oauth_creds.json or Claude .credentials.json instead of agy login --status
test('V235 U1 Google recall-auth rejects oauth_creds.json and .credentials.json and delegates readProbeExpiry to agy login --status', async (t) => {
	const mod = await authMod();
	const probeDir = kitTemp.makeTemp('v235-google-probe-');
	t.after(() => fs.rmSync(probeDir, { recursive: true, force: true }));
	fs.writeFileSync(path.join(probeDir, 'oauth_creds.json'), JSON.stringify({ access_token: ['ya29', 'legacy-fixture'].join('.'), refresh_token: ['1', '', 'legacy-rt'].join('/') }));
	fs.writeFileSync(path.join(probeDir, '.credentials.json'), JSON.stringify({ claudeAiOauth: { accessToken: 'fixture-oat', refreshToken: 'fixture-rt' } }));

	const resolved = mod.resolveVendorAuth('google', { env: {}, probeDir, mode: 'probe-file' });
	assert.equal(resolved.ok, false, 'google probe-file must not accept oauth_creds.json or .credentials.json');

	const expFail = mod.readProbeExpiry(probeDir, 'google', {
		spawn: () => ({ status: 1, stdout: '', stderr: 'not signed in' }),
	});
	assert.deepEqual([expFail.ok, expFail.exitCode, expFail.code, expFail.strikes], [false, 4, 'PREFLIGHT_LOCAL', 0]);

	const expOk = mod.readProbeExpiry(probeDir, 'google', {
		spawn: () => ({ status: 0, stdout: 'ok', stderr: '' }),
	});
	assert.deepEqual([expOk.ok, expOk.exitCode, expOk.loginFile, expOk.needsRefresh], [true, 0, null, false]);
});

// why: catches Google arm leaking ANTIGRAVITY_*/AGY_*/GEMINI_*/GOOGLE_API_KEY/CLOUDSDK_* or non-Google arms losing USERPROFILE/HOME (R2-b/R2-c)
test('V235 U1 recallArmEnvForProvider enforces R2-b non-Google USERPROFILE/HOME preservation and R2-c Google env scrub + keyring toggle', async () => {
	const mod = await armsMod();
	const baseEnv = {
		PATH: 'C:\\Windows\\System32',
		USERPROFILE: 'fixture-owner-home',
		HOME: 'fixture-owner-home',
		ANTIGRAVITY_AGENT: '1',
		ANTIGRAVITY_LS_ADDRESS: '127.0.0.1:1234',
		ANTIGRAVITY_ROOT_CONVERSATION_ID: 'conv-1',
		AGY_TEST_VAR: 'fixture-agy',
		AGY_CLI_DISABLE_AUTO_UPDATE: 'false',
		AGY_CLI_FORCE_FILE_TOKEN_STORAGE: 'true',
		GEMINI_HOME: 'C:\\old-gemini-home',
		GEMINI_CLI_HOME: 'C:\\old-gemini-cli',
		['GEMINI' + '_API_KEY']: 'fixture-gemini',
		['GOOGLE' + '_API_KEY']: 'fixture-google',
		CLOUDSDK_CORE_PROJECT: 'proj-1',
		CLAUDE_CODE_OAUTH_TOKEN: 'fixture-oauth',
		CLAUDE_CONFIG_DIR: 'C:\\claude',
		KIT_CLAUDE_HOME: 'C:\\kit-claude',
	};
	const armHome = 'fixture-owner-home/kit-probes/arm-g';

	const gDefault = mod.recallArmEnvForProvider('google', baseEnv, { configDir: armHome });
	assert.equal(gDefault.loginFile, null);
	assert.equal(gDefault.configEnv, null);
	assert.equal(gDefault.env.USERPROFILE, armHome);
	assert.equal(gDefault.env.HOME, armHome);
	assert.equal(gDefault.env.AGY_CLI_DISABLE_AUTO_UPDATE, 'true');
	assert.equal(Object.hasOwn(gDefault.env, 'null'), false, 'must never write env["null"]');
	for (const banned of [
		'ANTIGRAVITY_AGENT',
		'ANTIGRAVITY_LS_ADDRESS',
		'ANTIGRAVITY_ROOT_CONVERSATION_ID',
		'AGY_TEST_VAR',
		'GEMINI_HOME',
		'GEMINI_CLI_HOME',
		'GEMINI_API_KEY',
		'GOOGLE_API_KEY',
		'CLOUDSDK_CORE_PROJECT',
		'CLAUDE_CODE_OAUTH_TOKEN',
		'CLAUDE_CONFIG_DIR',
		'KIT_CLAUDE_HOME',
	]) {
		assert.equal(Object.hasOwn(gDefault.env, banned), false, `google arm must scrub ${banned}`);
	}

	// R2-c: AGY_CLI_FORCE_FILE_TOKEN_STORAGE is preserved when explicitly opted in, scrubbed when not.
	assert.equal(gDefault.env.AGY_CLI_FORCE_FILE_TOKEN_STORAGE, 'true', 'preserves AGY_CLI_FORCE_FILE_TOKEN_STORAGE when set in env');
	const gNoFileStore = mod.recallArmEnvForProvider('google', { ...baseEnv, AGY_CLI_FORCE_FILE_TOKEN_STORAGE: undefined }, { configDir: armHome });
	assert.equal(Object.hasOwn(gNoFileStore.env, 'AGY_CLI_FORCE_FILE_TOKEN_STORAGE'), false);
	const gForced = mod.recallArmEnvForProvider('google', { PATH: 'p' }, { configDir: armHome, forceFileTokenStorage: true });
	assert.equal(gForced.env.AGY_CLI_FORCE_FILE_TOKEN_STORAGE, 'true');

	// R2-b: anthropic, openai, and xai MUST retain USERPROFILE and HOME and still scrub ANTIGRAVITY_*/AGY_*/GEMINI_*.
	for (const p of ['anthropic', 'openai', 'xai']) {
		const other = mod.recallArmEnvForProvider(p, baseEnv, { configDir: `C:\\arm-${p}` });
		assert.equal(other.env.USERPROFILE, 'fixture-owner-home', `${p} must keep USERPROFILE (R2-b)`);
		assert.equal(other.env.HOME, 'fixture-owner-home', `${p} must keep HOME (R2-b)`);
		assert.equal(Object.hasOwn(other.env, 'ANTIGRAVITY_AGENT'), false, `${p} must scrub ANTIGRAVITY_*`);
		assert.equal(Object.hasOwn(other.env, 'AGY_TEST_VAR'), false, `${p} must scrub AGY_*`);
		assert.equal(Object.hasOwn(other.env, 'GEMINI_CLI_HOME'), false, `${p} must scrub GEMINI_CLI_HOME`);
		assert.equal(Object.hasOwn(other.env, 'GEMINI_HOME'), false, `${p} must scrub GEMINI_HOME`);
	}
});

// why: catches null loginFile crashes in probeLoginFault and createKitProbeSlot when google has loginFile:null (R2-b)
test('V235 U1 probeLoginFault and createKitProbeSlot handle google loginFile:null cleanly without path.join(probe, null)', async (t) => {
	const mod = await armsMod();
	const probe = kitTemp.makeTemp('v235-slot-probe-');
	const baseRoot = kitTemp.makeTemp('v235-slot-root-');
	t.after(() => {
		fs.rmSync(probe, { recursive: true, force: true });
		fs.rmSync(baseRoot, { recursive: true, force: true });
	});

	const faultFail = mod.probeLoginFault(probe, 'google', {
		spawn: () => ({ status: 1, stdout: '', stderr: 'not logged in' }),
	});
	assert.equal(typeof faultFail, 'string');
	assert.match(faultFail, /agy/i);

	const faultOk = mod.probeLoginFault(probe, 'google', {
		spawn: () => ({ status: 0, stdout: 'logged in', stderr: '' }),
	});
	assert.equal(faultOk, null);

	const slot = mod.createKitProbeSlot({
		probeDir: probe,
		baseRoot,
		provider: 'google',
		prefix: 'agy-slot',
		noKit: true,
	});
	try {
		assert.equal(slot.loginPath, null, 'google slot has loginPath: null');
		assert.equal(fs.existsSync(slot.slotDir), true);
		assert.equal(fs.existsSync(path.join(slot.slotDir, '.credentials.json')), false);
		assert.equal(fs.existsSync(path.join(slot.slotDir, 'oauth_creds.json')), false);
	} finally {
		slot.cleanup();
	}
});

// why: guards rule:security-standards - recall-api-runner buildIsolatedEnv and FORBIDDEN_ENV_PREFIXES scrub ANTIGRAVITY_*, AGY_*, GEMINI_HOME, and GEMINI_CLI_HOME
test('V235 U1 recall-api-runner scrubs ANTIGRAVITY_*, AGY_*, GEMINI_HOME, and GEMINI_CLI_HOME', async (t) => {
	const mod = await apiMod();
	assert.ok(Array.isArray(mod.FORBIDDEN_ENV_PREFIXES), 'recall-api-runner exports FORBIDDEN_ENV_PREFIXES');
	assert.ok(mod.FORBIDDEN_ENV_PREFIXES.includes('ANTIGRAVITY_'), 'FORBIDDEN_ENV_PREFIXES includes ANTIGRAVITY_');
	assert.ok(mod.FORBIDDEN_ENV_PREFIXES.includes('AGY_'), 'FORBIDDEN_ENV_PREFIXES includes AGY_');
	const iso = kitTemp.makeTemp('v235-api-iso-');
	t.after(() => fs.rmSync(iso, { recursive: true, force: true }));
	const env = mod.buildIsolatedEnv({
		isoTmpDir: iso,
		baseEnv: {
			PATH: 'C:\\bin',
			ANTIGRAVITY_AGENT: '1',
			AGY_TEST_VAR: 'fixture-agy',
			GEMINI_HOME: 'C:\\g',
			GEMINI_CLI_HOME: 'C:\\gcli',
		},
	});
	for (const k of ['ANTIGRAVITY_AGENT', 'AGY_TEST_VAR', 'GEMINI_HOME', 'GEMINI_CLI_HOME']) {
		assert.equal(Object.hasOwn(env, k), false, `buildIsolatedEnv must scrub ${k}`);
	}
});

// why: guards rule:security-standards - catches kit.config.json recallAgy schema drift or shadow-intake-151-agy-cutover.jsonl accepting oversized, non-ASCII, secret, or hard-linked rows
test('V235 U1 kit.config.json recallAgy config and appendAgyCutoverShadowRow enforce format and fail-closed security contracts', async (t) => {
	const cfg = JSON.parse(fs.readFileSync(path.join(KIT, 'kit.config.json'), 'utf8'));
	assert.ok(cfg.recallAgy && typeof cfg.recallAgy === 'object', 'kit.config.json must define recallAgy');
	assert.equal(cfg.recallAgy.cliBin, 'agy');
	assert.deepEqual(cfg.recallAgy.roFlags, ['--sandbox', '--settings', 'scripts/agy-ro-settings.json']);
	assert.equal(cfg.recallAgy.soakGate, 'shadow-intake-151-agy-cutover');
	assert.equal(cfg.recallAgy.rollbackLatchPath, null);

	const mod = await authMod();
	assert.equal(mod.AGY_CUTOVER_SHADOW_FILE, 'shadow-intake-151-agy-cutover.jsonl');
	assert.equal(mod.AGY_CUTOVER_ROLLBACK_LATCH_PATH, null);
	assert.equal(typeof mod.appendAgyCutoverShadowRow, 'function');

	const dir = kitTemp.makeTemp('v235-soak-');
	t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
	const file = path.join(dir, mod.AGY_CUTOVER_SHADOW_FILE);
	const written = mod.appendAgyCutoverShadowRow(file, {
		runId: 'neon-01',
		cliVersion: '1.6.1',
		authProbeMs: 48,
		keyringIsolated: true,
		toolInfoObserved: true,
		races: 0,
		leaks: 0,
		w13Coverage: 1,
	});
	assert.equal(written.ok, true);
	assert.ok(written.bytes <= 400, `row must be <= 400B, got ${written.bytes}`);
	const st = fs.lstatSync(file);
	assert.equal(st.nlink, 1);
	const raw = fs.readFileSync(file, 'utf8').trim();
	assert.match(raw, /^[\x20-\x7e]+$/, 'row must be pure ASCII');
	const parsed = JSON.parse(raw);
	assert.match(parsed.rowSha256, /^[0-9a-f]{64}$/);
	assert.deepEqual([parsed.races, parsed.leaks, parsed.w13Coverage], [0, 0, 1]);

	// Deny secret value
	const secretLeak = mod.appendAgyCutoverShadowRow(file, {
		runId: ['AIza', 'SySyntheticGoogleKey1234567890abcde'].join(''),
		cliVersion: '1.6.1',
		authProbeMs: 40,
		keyringIsolated: true,
		toolInfoObserved: true,
		races: 0,
		leaks: 0,
		w13Coverage: 1,
	});
	assert.equal(secretLeak.ok, false);

	// Deny non-ASCII
	const nonAscii = mod.appendAgyCutoverShadowRow(file, {
		runId: 'neon-\u00e9',
		cliVersion: '1.6.1',
		authProbeMs: 40,
		keyringIsolated: true,
		toolInfoObserved: true,
		races: 0,
		leaks: 0,
		w13Coverage: 1,
	});
	assert.equal(nonAscii.ok, false);

	// Deny > 400 B
	const tooBig = mod.appendAgyCutoverShadowRow(file, {
		runId: 'x'.repeat(350),
		cliVersion: '1.6.1',
		authProbeMs: 40,
		keyringIsolated: true,
		toolInfoObserved: true,
		races: 0,
		leaks: 0,
		w13Coverage: 1,
	});
	assert.equal(tooBig.ok, false);

	// Deny hard-linked file (nlink !== 1)
	const hlFile = path.join(dir, 'hl-soak.jsonl');
	fs.linkSync(file, hlFile);
	const hlRes = mod.appendAgyCutoverShadowRow(hlFile, {
		runId: 'neon-02',
		cliVersion: '1.6.1',
		authProbeMs: 40,
		keyringIsolated: true,
		toolInfoObserved: true,
		races: 0,
		leaks: 0,
		w13Coverage: 1,
	});
	assert.equal(hlRes.ok, false);
});

// why: catches Sweep R1 regressions: cpSync copying .credentials.json into Google slots, mixed-case Windows env duplicates, out-of-range w13Coverage, and unscrubbed readProbeExpiry
test('V235 Sweep R1 fixes: Google cpSync excludes credentials, mixed-case env dedup, readProbeExpiry isolation, and shadow row bounds', async (t) => {
	const auth = await authMod();
	const arms = await armsMod();
	assert.equal(typeof auth.appendAgyCutoverShadowRow, 'function', 'recall-auth exports appendAgyCutoverShadowRow');

	// H2: reject rollbackLatchPath !== null, out-of-range w13Coverage, and empty shadowPath
	const sDir = kitTemp.makeTemp('v235-r1-soak-');
	t.after(() => fs.rmSync(sDir, { recursive: true, force: true }));
	const sFile = path.join(sDir, auth.AGY_CUTOVER_SHADOW_FILE);
	assert.equal(auth.appendAgyCutoverShadowRow('', { runId: 'r0' }).ok, false);
	assert.equal(auth.appendAgyCutoverShadowRow(sFile, { runId: 'r1', rollbackLatchPath: '/tmp/latch' }).ok, false);
	assert.equal(auth.appendAgyCutoverShadowRow(sFile, { runId: 'r2', w13Coverage: 1.5 }).ok, false);
	assert.equal(auth.appendAgyCutoverShadowRow(sFile, { runId: 'r3', w13Coverage: -0.1 }).ok, false);

	// H3 / R2-a: createKitProbeSlot with installedSourceDir (noKit: false) excludes .credentials.json and oauth_creds.json for google
	const instSrc = kitTemp.makeTemp('v235-r1-inst-');
	const slotRoot = kitTemp.makeTemp('v235-r1-root-');
	t.after(() => {
		fs.rmSync(instSrc, { recursive: true, force: true });
		fs.rmSync(slotRoot, { recursive: true, force: true });
	});
	fs.writeFileSync(path.join(instSrc, 'kit-install.json'), JSON.stringify({ kit: '2.3.5' }));
	fs.writeFileSync(path.join(instSrc, '.credentials.json'), JSON.stringify({ claudeAiOauth: { refreshToken: 'fixture-rt' } }));
	fs.writeFileSync(path.join(instSrc, 'oauth_creds.json'), JSON.stringify({ access_token: 'fixture-tok' }));
	const slot = arms.createKitProbeSlot({
		probeDir: instSrc,
		baseRoot: slotRoot,
		provider: 'google',
		prefix: 'r1-agy',
		noKit: false,
		installedSourceDir: instSrc,
	});
	try {
		assert.equal(fs.existsSync(path.join(slot.slotDir, 'kit-install.json')), true);
		assert.equal(fs.existsSync(path.join(slot.slotDir, '.credentials.json')), false, 'R2-a: cpSync must exclude .credentials.json for google');
		assert.equal(fs.existsSync(path.join(slot.slotDir, 'oauth_creds.json')), false, 'R2-a: cpSync must exclude oauth_creds.json for google');
	} finally {
		slot.cleanup();
	}

	// M1: mixed-case Windows keys deduplicated on google arm
	const mixed = arms.recallArmEnvForProvider('google', {
		PATH: 'p',
		userprofile: 'old-lower-up',
		home: 'old-lower-home',
		agy_cli_disable_auto_update: 'false',
	}, { configDir: 'fixture-arm-dir' });
	assert.equal(Object.hasOwn(mixed.env, 'userprofile'), false);
	assert.equal(Object.hasOwn(mixed.env, 'home'), false);
	assert.equal(Object.hasOwn(mixed.env, 'agy_cli_disable_auto_update'), false);
	assert.equal(mixed.env.USERPROFILE, 'fixture-arm-dir');
	assert.equal(mixed.env.HOME, 'fixture-arm-dir');
	assert.equal(mixed.env.AGY_CLI_DISABLE_AUTO_UPDATE, 'true');

	// H4: readProbeExpiry isolates probeDir and scrubs ANTIGRAVITY_* before spawning agy
	let capturedProbeEnv = null;
	const exp = auth.readProbeExpiry(instSrc, 'google', {
		env: { PATH: 'p', ANTIGRAVITY_LS_ADDRESS: '127.0.0.1:9999', USERPROFILE: 'fixture-host-home' },
		spawn: (_bin, _args, opts) => {
			capturedProbeEnv = opts.env;
			return { status: 0, stdout: 'ok', stderr: '' };
		},
	});
	assert.equal(exp.ok, true);
	assert.equal(capturedProbeEnv.USERPROFILE, instSrc);
	assert.equal(Object.hasOwn(capturedProbeEnv, 'ANTIGRAVITY_LS_ADDRESS'), false);
});
