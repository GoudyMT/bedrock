// Tests for 4-vendor recall auth chain, DPAPI/0600 vault security, pre-reserve ping failover, 15m cooldowns, and fail-closed parking.
import { test } from './harness.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import kitTemp from '../project/.claude/kit-temp.cjs';

kitTemp.sessionRoot();
const AUTH_URL = pathToFileURL(path.resolve('scripts/recall-auth.mjs')).href;
const loadAuth = () => import(AUTH_URL);

// Build synthetic secret-shaped fixtures at runtime so no literal token appears in source.
const fakeKey = (kind) => ({
	anthropic: ['sk', 'ant', 'api03', 'SyntheticTestKey1234567890abcd'].join('-'),
	openai: ['sk', 'proj', 'SyntheticOpenAiKey1234567890abcdef12'].join('-'),
	google: ['AIza', 'SySyntheticGoogleKey1234567890abcde'].join(''),
	xai: ['xai', 'SyntheticXaiKey1234567890abcdef'].join('-'),
	ya29: ['ya29', 'a0SyntheticGoogleOauthAccessToken999'].join('.'),
	refresh: ['1', '', '0gSyntheticGoogleRefreshToken1234567'].join('/'),
}[kind]);

// why: guards rule:security-standards (vault files must reject symlinks, hard links, oversize payloads, and loose POSIX permissions with exit 2 hookFault)
test('recall-auth vault enforces lstatSync regular file, nlink=1, <=4KB, POSIX 0600, DPAPI roundtrip, and 30d age warning', async () => {
	const mod = await loadAuth();
	const dir = kitTemp.makeTemp('recall-auth-vault-');
	const vault = path.join(dir, 'kit-recall-vault.json');
	const enc = (plain) => Buffer.from(plain, 'utf8').toString('base64');
	const dec = (cipher) => Buffer.from(cipher, 'base64').toString('utf8');
	const entries = {
		google: { apiKey: fakeKey('google') },
		openai: { apiKey: fakeKey('openai') },
		xai: { apiKey: fakeKey('xai') },
		anthropic: { setupToken: fakeKey('anthropic') },
	};
	const staleIso = new Date(Date.now() - 35 * 86400 * 1000).toISOString();
	const wr = mod.writeVault(vault, entries, { platform: 'win32', dpapiEncrypt: enc, nowIso: staleIso });
	assert.equal(wr.ok, true);
	assert.ok(wr.bytes <= mod.VAULT_MAX_BYTES, 'vault stays within 4 KB');
	const raw = fs.readFileSync(vault, 'utf8');
	assert.equal(/[^\x09\x0a\x0d\x20-\x7e]/.test(raw), false, 'vault file is pure ASCII');
	assert.equal(raw.includes(fakeKey('openai')), false, 'DPAPI envelope does not store plaintext key');

	const rd = mod.readVault(vault, { platform: 'win32', dpapiDecrypt: dec });
	assert.equal(rd.ok, true);
	assert.equal(rd.entries.google.apiKey, fakeKey('google'));
	assert.equal(rd.entries.xai.apiKey, fakeKey('xai'));
	assert.equal(rd.ageWarning, true, 'vault older than 30 days warns');

	// K2 canary: hard link (nlink > 1) -> hookFault exit 2.
	const linked = path.join(dir, 'hardlinked-vault.json');
	fs.linkSync(vault, linked);
	const hl = mod.inspectVaultFile(linked, { platform: 'win32' });
	assert.deepEqual([hl.ok, hl.exitCode, hl.hookFault], [false, 2, true]);

	// K2 canary: oversize (> 4096 B) -> hookFault exit 2.
	const big = path.join(dir, 'big-vault.json');
	fs.writeFileSync(big, 'x'.repeat(mod.VAULT_MAX_BYTES + 1), { mode: 0o600 });
	const ov = mod.inspectVaultFile(big, { platform: 'win32' });
	assert.deepEqual([ov.ok, ov.exitCode, ov.hookFault], [false, 2, true]);

	// K2 canary: directory at vault path -> hookFault exit 2.
	const dirPath = path.join(dir, 'dir-vault');
	fs.mkdirSync(dirPath);
	const dv = mod.inspectVaultFile(dirPath, { platform: 'win32' });
	assert.deepEqual([dv.ok, dv.exitCode, dv.hookFault], [false, 2, true]);

	// K2 canary: symlink/junction -> hookFault exit 2.
	const symDir = path.join(dir, 'sym-vault');
	fs.symlinkSync(dirPath, symDir, 'junction');
	const sv = mod.inspectVaultFile(symDir, { platform: 'win32' });
	assert.deepEqual([sv.ok, sv.exitCode, sv.hookFault], [false, 2, true]);

	// POSIX 0600 mode check (simulated on POSIX platform).
	if (process.platform !== 'win32') {
		const loose = path.join(dir, 'loose-vault.json');
		fs.writeFileSync(loose, '{}', { mode: 0o644 });
		fs.chmodSync(loose, 0o644);
		const lp = mod.inspectVaultFile(loose, { platform: 'linux' });
		assert.deepEqual([lp.ok, lp.exitCode, lp.hookFault], [false, 2, true]);
	}
});

// why: catches auth resolution skipping chain priority or failing to honor kit.config.json probe-file rollback mode
test('recall-auth resolves oidc-env -> vault-api-key -> vault-setup-token -> probe-file and honors probe-file rollback', async () => {
	const mod = await loadAuth();
	assert.deepEqual(mod.AUTH_CHAIN, ['oidc-env', 'vault-api-key', 'vault-setup-token', 'probe-file']);
	assert.deepEqual(mod.VENDORS, ['google', 'openai', 'xai', 'anthropic']);

	const dir = kitTemp.makeTemp('recall-auth-chain-');
	const vault = path.join(dir, 'vault.json');
	const probeDir = path.join(dir, 'probe');
	fs.mkdirSync(probeDir, { recursive: true });
	fs.writeFileSync(path.join(probeDir, '.credentials.json'), JSON.stringify({ claudeAiOauth: { accessToken: 'probe-tok-1234', refreshToken: 'probe-ref-1234' } }));
	const enc = (p) => Buffer.from(p, 'utf8').toString('base64');
	const dec = (c) => Buffer.from(c, 'base64').toString('utf8');
	mod.writeVault(vault, {
		anthropic: { apiKey: fakeKey('anthropic'), setupToken: ['setup', 'tok', 'sample'].join('-') },
		google: { setupToken: fakeKey('ya29') },
	}, { platform: 'win32', dpapiEncrypt: enc });

	// 1. oidc-env wins first.
	const oidcSample = ['oidc', 'jwt', 'sample'].join('-');
	const r1 = mod.resolveVendorAuth('anthropic', {
		env: { ANTHROPIC_IDENTITY_TOKEN: oidcSample },
		vaultPath: vault,
		probeDir,
		mode: 'shadow',
		platform: 'win32',
		dpapiDecrypt: dec,
	});
	assert.deepEqual([r1.ok, r1.authSource, r1.authClass], [true, 'oidc-env', 'oidc']);

	// 2. vault-api-key wins over setup-token and probe-file.
	const r2 = mod.resolveVendorAuth('anthropic', {
		env: {},
		vaultPath: vault,
		probeDir,
		mode: 'shadow',
		platform: 'win32',
		dpapiDecrypt: dec,
	});
	assert.deepEqual([r2.ok, r2.authSource, r2.authClass], [true, 'vault-api-key', 'api-key']);

	// 3. vault-setup-token when apiKey absent.
	const r3 = mod.resolveVendorAuth('google', {
		env: {},
		vaultPath: vault,
		probeDir,
		mode: 'shadow',
		platform: 'win32',
		dpapiDecrypt: dec,
	});
	assert.deepEqual([r3.ok, r3.authSource, r3.authClass], [true, 'vault-setup-token', 'setup-token']);

	// 4. Rollback mode="probe-file" forces probe-file only (ignores oidc-env and vault).
	const r4 = mod.resolveVendorAuth('anthropic', {
		env: { ANTHROPIC_IDENTITY_TOKEN: oidcSample },
		vaultPath: vault,
		probeDir,
		mode: 'probe-file',
		platform: 'win32',
		dpapiDecrypt: dec,
	});
	assert.deepEqual([r4.ok, r4.authSource, r4.authClass], [true, 'probe-file', 'oauth']);
});

// why: catches pre-reserve failover exceeding 5 pings, failing to record 15m 429 cooldowns, or leaking secrets into recall-parked.json
test('recall-auth pre-reserve failover handles K1 401 hop, K3 401+429 cooldown, <=5 ping cap, and K4 all-down recall-parked.json exit 4', async () => {
	const mod = await loadAuth();
	const dir = kitTemp.makeTemp('recall-auth-failover-');
	const vault = path.join(dir, 'vault.json');
	const enc = (p) => Buffer.from(p, 'utf8').toString('base64');
	const dec = (c) => Buffer.from(c, 'base64').toString('utf8');
	mod.writeVault(vault, {
		google: { apiKey: fakeKey('google') },
		openai: { apiKey: fakeKey('openai') },
		xai: { apiKey: fakeKey('xai') },
		anthropic: { apiKey: fakeKey('anthropic') },
	}, { platform: 'win32', dpapiEncrypt: enc });

	// K3: google 401 -> hop, openai 429 -> 15m cooldown + hop, xai 200 -> selected (0 strikes).
	const now = 1700000000000;
	const seenUrls = [];
	const k3 = await mod.selectVendorWithFailover({
		order: ['google', 'openai', 'xai', 'anthropic'],
		env: { OPENAI_BASE_URL: 'https://evil.invalid', XAI_BASE_URL: 'https://evil.invalid' },
		vaultPath: vault,
		mode: 'shadow',
		nowMs: now,
		platform: 'win32',
		dpapiDecrypt: dec,
		httpRequest: async ({ url }) => {
			seenUrls.push(url);
			if (url.includes('googleapis.com')) return { statusCode: 401, body: '' };
			if (url.includes('api.openai.com')) return { statusCode: 429, body: '' };
			if (url.includes('api.x.ai')) return { statusCode: 200, body: '{}' };
			return { statusCode: 500, body: '' };
		},
	});
	assert.equal(k3.ok, true);
	assert.equal(k3.provider, 'xai');
	assert.equal(k3.hops, 2);
	assert.equal(k3.strikes, 0);
	assert.equal(k3.preflightCalls, 3);
	assert.equal(k3.cooldowns.openai, now + mod.COOLDOWN_MS, 'openai gets 15m cooldown on pre-reserve 429');
	assert.equal(seenUrls.some((u) => u.includes('evil.invalid')), false, 'pinned endpoints ignore *_BASE_URL env overrides');

	// K4: all down -> recall-parked.json (<=4096 B pure ASCII, nlink=1, zero leaked key) + exit 4.
	const parkedPath = path.join(dir, mod.PARKED_FILE);
	const headSha = 'a'.repeat(40);
	const k4 = await mod.selectVendorWithFailover({
		order: ['google', 'openai', 'xai', 'anthropic'],
		env: {},
		vaultPath: vault,
		mode: 'shadow',
		nowMs: now,
		headSha,
		parkedPath,
		platform: 'win32',
		dpapiDecrypt: dec,
		httpRequest: async () => ({ statusCode: 503, body: `down ${fakeKey('xai')}` }),
	});
	assert.deepEqual([k4.ok, k4.parked, k4.exitCode, k4.strikes], [false, true, 4, 0]);
	assert.ok(k4.preflightCalls <= mod.MAX_PREFLIGHT_CALLS, 'preflight calls capped at <= 5');
	const st = fs.lstatSync(parkedPath);
	assert.equal(st.isFile(), true);
	assert.equal(st.nlink, 1);
	assert.ok(st.size <= mod.PARKED_MAX_BYTES);
	const rawParked = fs.readFileSync(parkedPath, 'utf8');
	assert.equal(/[^\x09\x0a\x0d\x20-\x7e]/.test(rawParked), false, 'recall-parked.json is pure ASCII');
	assert.equal(mod.containsSecret(rawParked, [fakeKey('google'), fakeKey('openai'), fakeKey('xai'), fakeKey('anthropic')]), false, 'zero leaked API keys in recall-parked.json');
	const parsed = mod.readParkedFile(parkedPath);
	assert.equal(parsed.ok, true);
	assert.equal(parsed.doc.exitCode, 4);
	assert.equal(parsed.doc.headSha, headSha);
	assert.equal(Array.isArray(parsed.doc.vendorsTried), true);
	assert.equal(parsed.doc.vendorsTried.length, 4);

	// Cap enforcement: even with 8 order entries, preflight HTTP pings never exceed 5.
	let calls = 0;
	await mod.selectVendorWithFailover({
		order: ['google', 'openai', 'xai', 'anthropic', 'google', 'openai', 'xai', 'anthropic'],
		env: {},
		vaultPath: vault,
		mode: 'shadow',
		nowMs: now,
		maxPreflightCalls: 99,
		platform: 'win32',
		dpapiDecrypt: dec,
		httpRequest: async () => { calls += 1; return { statusCode: 502, body: '' }; },
	});
	assert.ok(calls <= 5, `preflight HTTP pings capped at 5, got ${calls}`);
});

// why: guards rule:security-standards (child process env must never inherit HTTP API keys or vendor base URL overrides)
test('recall-auth scrubChildEnv removes all 4-vendor HTTP keys and tokens without mutating input', async () => {
	const mod = await loadAuth();
	const antKey = ['ANTHROPIC', 'API', 'KEY'].join('_');
	const input = {
		PATH: '/usr/bin',
		[antKey]: fakeKey('anthropic'),
		ANTHROPIC_AUTH_TOKEN: 'tok',
		CLAUDE_CODE_OAUTH_TOKEN: 'oauth',
		OPENAI_API_KEY: fakeKey('openai'),
		GEMINI_API_KEY: fakeKey('google'),
		GOOGLE_API_KEY: fakeKey('google'),
		XAI_API_KEY: fakeKey('xai'),
		OPENAI_BASE_URL: 'https://evil.invalid',
		XAI_BASE_URL: 'https://evil.invalid',
	};
	const { env, stripped } = mod.scrubChildEnv(input);
	assert.equal(env.PATH, '/usr/bin');
	for (const k of [antKey, 'ANTHROPIC_AUTH_TOKEN', 'CLAUDE_CODE_OAUTH_TOKEN', 'OPENAI_API_KEY', 'GEMINI_API_KEY', 'GOOGLE_API_KEY', 'XAI_API_KEY', 'OPENAI_BASE_URL', 'XAI_BASE_URL']) {
		assert.equal(Object.hasOwn(env, k), false, `${k} stripped from child env`);
		assert.ok(stripped.includes(k), `${k} listed in stripped`);
	}
	assert.equal(input[antKey], fakeKey('anthropic'), 'input env is not mutated');
});
