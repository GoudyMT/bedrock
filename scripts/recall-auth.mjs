#!/usr/bin/env node
// Clean-room 4-vendor recall auth, DPAPI/0600 vault, pre-reserve ping failover, 15m 429 cooldowns, and fail-closed parking.
// Never passes API keys in child environments, never uses *_BASE_URL overrides, and uses zero agent-writable rollback latches.
import crypto from 'node:crypto';
import fs from 'node:fs';
import https from 'node:https';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { SECRET_VALUE } from '../project/.claude/secret-patterns.mjs';
import { agyAuthFiles } from './recall.mjs';

const KIT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SAFE_CWD = path.dirname(process.execPath);
const PRINTABLE_ASCII = /^[\x09\x0a\x0d\x20-\x7e]*$/;

export const VENDORS = Object.freeze(['google', 'openai', 'xai', 'anthropic']);
export const AUTH_CHAIN = Object.freeze(['oidc-env', 'vault-api-key', 'vault-setup-token', 'probe-file']);
export const VAULT_MAX_BYTES = 4096;
export const PARKED_MAX_BYTES = 4096;
export const PARKED_FILE = 'recall-parked.json';
export const MAX_PREFLIGHT_CALLS = 5;
export const VAULT_WARN_AGE_DAYS = 30;
export const COOLDOWN_MS = 15 * 60 * 1000;
export const CREDENTIALS_LOCK_FILE = '.credentials.lock';
export const PRE_REFRESH_WINDOW_MS = 60 * 60 * 1000;
export const CREDENTIALS_LOCK_STALE_MS = 2 * 60 * 1000;
export const AGY_CUTOVER_SHADOW_FILE = 'shadow-intake-151-agy-cutover.jsonl';
export const AGY_CUTOVER_ROW_MAX_BYTES = 400;
export const AGY_CUTOVER_ROLLBACK_LATCH_PATH = null;

// Pinned canonical HTTPS endpoints per vendor: no Docker, no local proxy, no 4-vendor *_BASE_URL env overrides.
export const VENDOR_ENDPOINTS = Object.freeze({
	google: Object.freeze({
		origin: 'https://generativelanguage.googleapis.com',
		pingPath: '/v1beta/models',
		chatPath: '/v1beta/models/{model}:generateContent',
	}),
	openai: Object.freeze({
		origin: 'https://api.openai.com',
		pingPath: '/v1/models',
		chatPath: '/v1/chat/completions',
	}),
	xai: Object.freeze({
		origin: 'https://api.x.ai',
		pingPath: '/v1/models',
		chatPath: '/v1/chat/completions',
	}),
	anthropic: Object.freeze({
		origin: 'https://api.anthropic.com',
		pingPath: '/v1/models',
		chatPath: '/v1/messages',
	}),
});

export const CHILD_ENV_SECRET_KEYS = Object.freeze([
	'ANTHROPIC_API_KEY',
	'ANTHROPIC_AUTH_TOKEN',
	'ANTHROPIC_BASE_URL',
	'ANTHROPIC_BEDROCK_BASE_URL',
	'ANTHROPIC_VERTEX_BASE_URL',
	'ANTHROPIC_FOUNDRY_BASE_URL',
	'ANTHROPIC_IDENTITY_TOKEN',
	'ANTHROPIC_IDENTITY_TOKEN_FILE',
	'ANTHROPIC_API_KEY_HELPER',
	'CLAUDE_CODE_OAUTH_TOKEN',
	'OPENAI_API_KEY',
	'OPENAI_BASE_URL',
	'OPENAI_API_BASE',
	'OPENAI_OIDC_EXCHANGE_URL',
	'OPENAI_OIDC_TOKEN',
	'GEMINI_API_KEY',
	'GOOGLE_API_KEY',
	'GEMINI_BASE_URL',
	'GOOGLE_GEMINI_BASE_URL',
	'GOOGLE_APPLICATION_CREDENTIALS',
	'GOOGLE_OAUTH_ACCESS_TOKEN',
	'XAI_API_KEY',
	'XAI_BASE_URL',
	'XAI_OIDC_EXCHANGE_URL',
	'XAI_OIDC_TOKEN',
	'GROK_API_KEY',
	'GROK_BASE_URL',
	'KIT_RECALL_OIDC_TOKEN_GOOGLE',
	'KIT_RECALL_OIDC_TOKEN_OPENAI',
	'KIT_RECALL_OIDC_TOKEN_XAI',
	'KIT_RECALL_OIDC_TOKEN_ANTHROPIC',
]);

const OIDC_ENV_BY_VENDOR = Object.freeze({
	google: Object.freeze(['KIT_RECALL_OIDC_TOKEN_GOOGLE', 'GOOGLE_OAUTH_ACCESS_TOKEN']),
	openai: Object.freeze(['KIT_RECALL_OIDC_TOKEN_OPENAI', 'OPENAI_OIDC_TOKEN']),
	xai: Object.freeze(['KIT_RECALL_OIDC_TOKEN_XAI', 'XAI_OIDC_TOKEN']),
	anthropic: Object.freeze(['KIT_RECALL_OIDC_TOKEN_ANTHROPIC', 'ANTHROPIC_IDENTITY_TOKEN']),
});

const PROBE_FILE_BY_VENDOR = Object.freeze({
	anthropic: Object.freeze({ file: '.credentials.json', read: (j) => j?.claudeAiOauth?.accessToken || j?.claudeAiOauth?.refreshToken || '' }),
	google: Object.freeze({ file: null, read: () => '' }),
	openai: Object.freeze({ file: 'auth.json', read: (j) => j?.tokens?.access_token || j?.tokens?.refresh_token || j?.OPENAI_API_KEY || '' }),
	xai: Object.freeze({ file: 'auth.json', read: (j) => j?.access_token || j?.refresh_token || j?.refreshToken || j?.api_key || '' }),
});

/** Returns the universal Node command for signing into an isolated agy probe folder (no PowerShell script-block fallback). */
export function formatAgyLoginHint(probeDir = null) {
	const raw = typeof probeDir === 'string' ? probeDir.trim() : '';
	const target = raw
		? (/\s/.test(raw) ? `"${raw.split(path.sep).join('/')}"` : raw.split(path.sep).join('/'))
		: '<probe-dir>';
	return `node scripts/recall-arms.mjs --login --provider google --probe ${target}`;
}

/**
 * Preflights agy.exe login status (~50ms, exit 0/1) before spawning any print/stream-json run (NG #310).
 * Exit 0 -> ok; exit 1 / ENOENT / error -> PREFLIGHT_LOCAL exit 4, 0 burn/strikes.
 */
export function probeAgyLoginStatus({ env = process.env, spawn = spawnSync, agyBin = 'agy', timeoutMs = 10000, probeDir = null } = {}) {
	const started = Date.now();
	const runEnv = { ...(env || {}), NoDefaultCurrentDirectoryInExePath: '1' };
	const res = spawn(agyBin, ['login', '--status'], {
		cwd: SAFE_CWD,
		env: runEnv,
		encoding: 'utf8',
		timeout: timeoutMs,
		windowsHide: true,
		shell: false,
	});
	const authProbeMs = Math.max(0, Date.now() - started);
	const stdout = String(res?.stdout || '');
	const stderr = String(res?.stderr || '');
	const status = typeof res?.status === 'number' ? res.status : null;
	if (!res?.error && status === 0) {
		return {
			ok: true,
			authenticated: true,
			status: 0,
			exitCode: 0,
			hookFault: false,
			strikes: 0,
			authProbeMs,
			stdout,
			stderr,
		};
	}
	const isEnoent = res?.error?.code === 'ENOENT';
	const detail = res?.error ? `${res.error.code || res.error.message}` : `exit ${status ?? 'null'}`;
	const hint = isEnoent
		? 'agy CLI not found on PATH (ENOENT)'
		: `run: ${formatAgyLoginHint(probeDir)}`;
	return {
		ok: false,
		authenticated: false,
		status,
		exitCode: 4,
		hookFault: false,
		strikes: 0,
		code: 'PREFLIGHT_LOCAL',
		errorCode: res?.error?.code || null,
		authProbeMs,
		stdout,
		stderr,
		error: `agy login --status failed (${detail}); ${hint}`,
	};
}

function isLinkAt(filePath) {
	try {
		const st = fs.lstatSync(filePath);
		if (st.isSymbolicLink()) return true;
	} catch {
		return false;
	}
	try {
		fs.readlinkSync(filePath);
		return true;
	} catch {
		return false;
	}
}

/** Redacts all known secret literals and SECRET_VALUE matches from text. */
export function redactSecrets(text, extraSecrets = []) {
	let out = String(text ?? '');
	for (const s of Array.isArray(extraSecrets) ? extraSecrets : []) {
		if (typeof s === 'string' && s.length >= 6) {
			out = out.split(s).join('[REDACTED]');
		}
	}
	for (const [, re] of SECRET_VALUE) {
		const flags = re.flags.includes('g') ? re.flags : `${re.flags}g`;
		out = out.replace(new RegExp(re.source, flags), '[REDACTED]');
	}
	return out;
}

/** Returns true if text contains any explicit secret literal or any SECRET_VALUE pattern. */
export function containsSecret(text, extraSecrets = []) {
	const s = String(text ?? '');
	for (const secret of Array.isArray(extraSecrets) ? extraSecrets : []) {
		if (typeof secret === 'string' && secret.length >= 6 && s.includes(secret)) return true;
	}
	for (const [, re] of SECRET_VALUE) {
		if (re.test(s)) return true;
	}
	return false;
}

/** Strips all 4-vendor HTTP API keys, OAuth tokens, and *_BASE_URL keys so child processes never inherit them. */
export function scrubChildEnv(env = process.env) {
	const out = { ...(env || {}) };
	const drop = new Set(CHILD_ENV_SECRET_KEYS.map((k) => k.toUpperCase()));
	const stripped = [];
	for (const k of Object.keys(out)) {
		const up = k.toUpperCase();
		if (
			drop.has(up)
			|| /^KIT_RECALL_OIDC_TOKEN_/.test(up)
			|| /_(?:API_KEY|BASE_URL|API_BASE|AUTH_TOKEN|OIDC_TOKEN|OAUTH_TOKEN|IDENTITY_TOKEN(?:_FILE)?)$/.test(up)
		) {
			delete out[k];
			stripped.push(k);
		}
	}
	out.KIT_MAP_OFF = '1';
	return { env: out, stripped };
}

/** Inspects a vault file strictly with lstatSync: regular file, no symlink/junction, nlink===1, <=4KB, POSIX 0600. */
export function inspectVaultFile(vaultPath, { platform = process.platform } = {}) {
	if (typeof vaultPath !== 'string' || !vaultPath.trim()) {
		return { ok: false, absent: false, fault: 'vault path is empty', exitCode: 2, hookFault: true };
	}
	let st;
	try {
		st = fs.lstatSync(vaultPath);
	} catch (e) {
		if (e && e.code === 'ENOENT') return { ok: true, absent: true, fault: null, exitCode: 0, hookFault: false };
		return { ok: false, absent: false, fault: `vault cannot be stat'd (${e?.code || 'error'})`, exitCode: 2, hookFault: true };
	}
	if (st.isSymbolicLink() || isLinkAt(vaultPath)) {
		return { ok: false, absent: false, fault: 'vault is a symlink or junction', exitCode: 2, hookFault: true };
	}
	if (!st.isFile()) {
		return { ok: false, absent: false, fault: 'vault is not a regular file', exitCode: 2, hookFault: true };
	}
	if (st.nlink !== 1) {
		return { ok: false, absent: false, fault: `vault has nlink=${st.nlink}, expected 1`, exitCode: 2, hookFault: true };
	}
	if (st.size > VAULT_MAX_BYTES) {
		return { ok: false, absent: false, fault: `vault exceeds ${VAULT_MAX_BYTES} bytes`, exitCode: 2, hookFault: true };
	}
	if (platform !== 'win32' && (st.mode & 0o077) !== 0) {
		return { ok: false, absent: false, fault: `vault permissions ${(st.mode & 0o777).toString(8)} are looser than 0600`, exitCode: 2, hookFault: true };
	}
	return { ok: true, absent: false, fault: null, exitCode: 0, hookFault: false, st };
}

function defaultDpapiProtect(plainText) {
	const script = [
		'Add-Type -AssemblyName System.Security',
		'$raw = [Console]::In.ReadToEnd()',
		'$bytes = [Text.Encoding]::UTF8.GetBytes($raw)',
		'$enc = [Security.Cryptography.ProtectedData]::Protect($bytes, $null, [Security.Cryptography.DataProtectionScope]::CurrentUser)',
		'[Console]::Out.Write([Convert]::ToBase64String($enc))',
	].join('; ');
	const encoded = Buffer.from(script, 'utf16le').toString('base64');
	const r = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-WindowStyle', 'Hidden', '-EncodedCommand', encoded], {
		input: plainText,
		encoding: 'utf8',
		cwd: SAFE_CWD,
		env: scrubChildEnv(process.env).env,
		windowsHide: true,
		timeout: 15000,
	});
	if (r.status !== 0 || !r.stdout) {
		throw Object.assign(new Error(`DPAPI protect failed: ${(r.stderr || '').trim().slice(0, 120)}`), { exitCode: 2, hookFault: true });
	}
	return r.stdout.trim();
}

function defaultDpapiUnprotect(cipherText) {
	const script = [
		'Add-Type -AssemblyName System.Security',
		'$b64 = [Console]::In.ReadToEnd().Trim()',
		'$bytes = [Convert]::FromBase64String($b64)',
		'$dec = [Security.Cryptography.ProtectedData]::Unprotect($bytes, $null, [Security.Cryptography.DataProtectionScope]::CurrentUser)',
		'[Console]::Out.Write([Text.Encoding]::UTF8.GetString($dec))',
	].join('; ');
	const encoded = Buffer.from(script, 'utf16le').toString('base64');
	const r = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-WindowStyle', 'Hidden', '-EncodedCommand', encoded], {
		input: cipherText,
		encoding: 'utf8',
		cwd: SAFE_CWD,
		env: scrubChildEnv(process.env).env,
		windowsHide: true,
		timeout: 15000,
	});
	if (r.status !== 0) {
		throw Object.assign(new Error(`DPAPI unprotect failed: ${(r.stderr || '').trim().slice(0, 120)}`), { exitCode: 2, hookFault: true });
	}
	return r.stdout;
}

/** Writes the recall vault atomically (DPAPI envelope on Windows, 0600 JSON on POSIX, <=4KB pure ASCII, nlink=1). */
export function writeVault(vaultPath, entries, { platform = process.platform, dpapiEncrypt = null, nowIso = new Date().toISOString() } = {}) {
	const check = inspectVaultFile(vaultPath, { platform });
	if (!check.ok) throw Object.assign(new Error(check.fault), { exitCode: check.exitCode, hookFault: check.hookFault });
	fs.mkdirSync(path.dirname(vaultPath), { recursive: true, mode: 0o700 });
	const useDpapi = platform === 'win32' || typeof dpapiEncrypt === 'function';
	let doc;
	if (useDpapi) {
		const encrypt = typeof dpapiEncrypt === 'function' ? dpapiEncrypt : defaultDpapiProtect;
		const cipherText = encrypt(JSON.stringify(entries || {}));
		doc = { v: 1, alg: 'dpapi', updatedAt: nowIso, cipherText };
	} else {
		doc = { v: 1, alg: 'posix-0600', updatedAt: nowIso, entries: entries || {} };
	}
	const payload = `${JSON.stringify(doc)}\n`;
	const bytes = Buffer.byteLength(payload, 'utf8');
	if (!PRINTABLE_ASCII.test(payload)) {
		throw Object.assign(new Error('vault payload must be pure ASCII'), { exitCode: 2, hookFault: true });
	}
	if (bytes > VAULT_MAX_BYTES) {
		throw Object.assign(new Error(`vault payload ${bytes} B exceeds ${VAULT_MAX_BYTES} B`), { exitCode: 2, hookFault: true });
	}
	const tmp = `${vaultPath}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
	try {
		fs.writeFileSync(tmp, payload, { flag: 'wx', mode: 0o600 });
		if (platform !== 'win32') {
			try { fs.chmodSync(tmp, 0o600); } catch { /* ignore */ }
		}
		fs.renameSync(tmp, vaultPath);
	} catch (e) {
		try { fs.unlinkSync(tmp); } catch { /* ignore */ }
		throw e;
	}
	return { ok: true, path: vaultPath, bytes };
}

/** Reads and validates the recall vault (DPAPI or POSIX 0600) with 30-day rotation age warning. */
export function readVault(vaultPath, { platform = process.platform, dpapiDecrypt = null, nowMs = Date.now() } = {}) {
	const check = inspectVaultFile(vaultPath, { platform });
	if (!check.ok) return { ok: false, absent: false, entries: {}, meta: null, ageDays: 0, ageWarning: false, exitCode: check.exitCode, hookFault: check.hookFault, error: check.fault };
	if (check.absent) return { ok: true, absent: true, entries: {}, meta: null, ageDays: 0, ageWarning: false, exitCode: 0, hookFault: false };
	const raw = fs.readFileSync(vaultPath, 'utf8');
	if (!PRINTABLE_ASCII.test(raw)) {
		return { ok: false, absent: false, entries: {}, meta: null, ageDays: 0, ageWarning: false, exitCode: 2, hookFault: true, error: 'vault contains non-ASCII bytes' };
	}
	let doc;
	try {
		doc = JSON.parse(raw);
	} catch {
		return { ok: false, absent: false, entries: {}, meta: null, ageDays: 0, ageWarning: false, exitCode: 2, hookFault: true, error: 'vault JSON is corrupt' };
	}
	let entries = {};
	if (doc && doc.alg === 'dpapi') {
		if (typeof doc.cipherText !== 'string' || !doc.cipherText) {
			return { ok: false, absent: false, entries: {}, meta: null, ageDays: 0, ageWarning: false, exitCode: 2, hookFault: true, error: 'vault DPAPI cipherText missing' };
		}
		try {
			const decrypt = typeof dpapiDecrypt === 'function' ? dpapiDecrypt : defaultDpapiUnprotect;
			entries = JSON.parse(decrypt(doc.cipherText));
		} catch (e) {
			return { ok: false, absent: false, entries: {}, meta: null, ageDays: 0, ageWarning: false, exitCode: 2, hookFault: true, error: `vault DPAPI decrypt failed: ${String(e?.message || e).slice(0, 120)}` };
		}
	} else if (doc && typeof doc.entries === 'object' && !Array.isArray(doc.entries)) {
		if (platform === 'win32') {
			return { ok: false, absent: false, entries: {}, meta: null, ageDays: 0, ageWarning: false, exitCode: 2, hookFault: true, error: 'plaintext vault refused on win32 (DPAPI required)' };
		}
		entries = doc.entries;
	} else {
		return { ok: false, absent: false, entries: {}, meta: null, ageDays: 0, ageWarning: false, exitCode: 2, hookFault: true, error: 'vault schema invalid' };
	}
	const updatedMs = typeof doc.updatedAt === 'string' ? Date.parse(doc.updatedAt) : Number.NaN;
	const ageDays = Number.isFinite(updatedMs) ? Math.max(0, Math.floor((nowMs - updatedMs) / (24 * 60 * 60 * 1000))) : 0;
	const ageWarning = ageDays > VAULT_WARN_AGE_DAYS;
	return { ok: true, absent: false, entries, meta: { updatedAt: doc.updatedAt || null, alg: doc.alg || 'posix-0600' }, ageDays, ageWarning, exitCode: 0, hookFault: false };
}

function readProbeFileSecret(provider, probeDir) {
	if (typeof probeDir !== 'string' || !probeDir.trim()) return { ok: false, absent: true };
	const spec = PROBE_FILE_BY_VENDOR[provider];
	if (!spec || !spec.file) {
		return { ok: false, absent: true, code: 'PREFLIGHT_LOCAL', error: `${provider} uses CLI login probe instead of a probe login file` };
	}
	const file = path.join(probeDir, spec.file);
	let st;
	try {
		st = fs.lstatSync(file);
	} catch (e) {
		if (e && e.code === 'ENOENT') return { ok: false, absent: true };
		return { ok: false, exitCode: 2, hookFault: true, error: `probe login cannot be read (${e?.code || 'error'})` };
	}
	if (st.isSymbolicLink() || isLinkAt(file) || !st.isFile() || st.nlink !== 1) {
		return { ok: false, exitCode: 2, hookFault: true, error: `probe login ${spec.file} is a link, non-file, or hard-linked` };
	}
	try {
		const doc = JSON.parse(fs.readFileSync(file, 'utf8'));
		const secret = String(spec.read(doc) || '').trim();
		if (!secret) return { ok: false, absent: false, error: `probe login ${spec.file} holds no token` };
		return { ok: true, secret };
	} catch {
		return { ok: false, absent: false, error: `probe login ${spec.file} is unreadable JSON` };
	}
}

/**
 * Resolves credentials for one vendor along AUTH_CHAIN: oidc-env -> vault-api-key -> vault-setup-token -> probe-file.
 * Rollback mode="probe-file" skips OIDC and vault and uses probe-file only.
 */
export function resolveVendorAuth(provider, { env = process.env, vaultPath = null, probeDir = null, mode = 'shadow', platform = process.platform, dpapiDecrypt = null, nowMs = Date.now() } = {}) {
	if (!VENDORS.includes(provider)) {
		return { ok: false, provider, exitCode: 2, hookFault: true, code: 'UNKNOWN_VENDOR', error: `unknown recall vendor "${String(provider).slice(0, 32)}"` };
	}
	if (mode !== 'probe-file') {
		// 1. oidc-env
		const oidcVars = OIDC_ENV_BY_VENDOR[provider] || [];
		for (const k of oidcVars) {
			const val = env && typeof env[k] === 'string' ? env[k].trim() : '';
			if (val) {
				return { ok: true, provider, authSource: 'oidc-env', authClass: 'oidc', secret: val, ageWarning: false, exitCode: 0, hookFault: false };
			}
		}
		// 2 & 3. vault-api-key -> vault-setup-token
		if (vaultPath) {
			const v = readVault(vaultPath, { platform, dpapiDecrypt, nowMs });
			if (!v.ok) {
				return { ok: false, provider, exitCode: v.exitCode, hookFault: v.hookFault, code: 'VAULT_FAULT', error: v.error };
			}
			const rec = v.entries && typeof v.entries[provider] === 'object' ? v.entries[provider] : null;
			if (rec && typeof rec.apiKey === 'string' && rec.apiKey.trim()) {
				return { ok: true, provider, authSource: 'vault-api-key', authClass: 'api-key', secret: rec.apiKey.trim(), ageWarning: v.ageWarning, ageDays: v.ageDays, exitCode: 0, hookFault: false };
			}
			if (rec && typeof rec.setupToken === 'string' && rec.setupToken.trim()) {
				return { ok: true, provider, authSource: 'vault-setup-token', authClass: 'setup-token', secret: rec.setupToken.trim(), ageWarning: v.ageWarning, ageDays: v.ageDays, exitCode: 0, hookFault: false };
			}
		}
	}
	// 4. probe-file
	const pf = readProbeFileSecret(provider, probeDir);
	if (pf.hookFault) {
		return { ok: false, provider, exitCode: 2, hookFault: true, code: 'PROBE_FAULT', error: pf.error };
	}
	if (pf.ok) {
		return { ok: true, provider, authSource: 'probe-file', authClass: 'oauth', secret: pf.secret, ageWarning: false, exitCode: 0, hookFault: false };
	}
	return { ok: false, provider, exitCode: 4, hookFault: false, code: 'NO_AUTH', error: `no auth available for ${provider}` };
}

/** Default built-in HTTPS request helper (zero external deps, pinned URL only). */
export function defaultHttpsRequest({ method = 'GET', url, headers = {}, body = null, timeoutMs = 15000 } = {}) {
	return new Promise((resolve) => {
		let parsed;
		try {
			parsed = new URL(url);
		} catch {
			resolve({ statusCode: 0, body: '', error: 'invalid URL' });
			return;
		}
		if (parsed.protocol !== 'https:') {
			resolve({ statusCode: 0, body: '', error: 'non-HTTPS URL refused' });
			return;
		}
		const req = https.request(parsed, { method, headers, timeout: timeoutMs }, (res) => {
			let data = '';
			res.setEncoding('utf8');
			res.on('data', (chunk) => { data += chunk; });
			res.on('end', () => resolve({ statusCode: res.statusCode || 0, body: data }));
		});
		req.on('timeout', () => { req.destroy(); resolve({ statusCode: 0, body: '', error: 'ETIMEDOUT' }); });
		req.on('error', (err) => resolve({ statusCode: 0, body: '', error: String(err?.code || err?.message || 'network error') }));
		if (body !== null && body !== undefined) req.write(body);
		req.end();
	});
}

export function authHeadersFor(provider, auth) {
	const secret = String(auth?.secret || '');
	const authClass = String(auth?.authClass || '');
	if (provider === 'anthropic') {
		if (authClass === 'oidc' || authClass === 'oauth' || authClass === 'setup-token') {
			return { authorization: `Bearer ${secret}`, 'anthropic-version': '2023-06-01' };
		}
		return { 'x-api-key': secret, 'anthropic-version': '2023-06-01' };
	}
	if (provider === 'google') {
		if (authClass === 'oidc' || authClass === 'oauth') {
			return { authorization: `Bearer ${secret}` };
		}
		return { 'x-goog-api-key': secret };
	}
	return { authorization: `Bearer ${secret}` };
}

/** Pre-reserve lightweight HTTPS statusCode ping against pinned vendor endpoint (never honors *_BASE_URL). */
export async function pingVendor(provider, auth, { httpRequest = null, timeoutMs = 5000 } = {}) {
	const ep = VENDOR_ENDPOINTS[provider];
	if (!ep) return { ok: false, statusCode: 0, code: 'UNKNOWN_VENDOR', cooldown: false };
	const reqFn = typeof httpRequest === 'function' ? httpRequest : defaultHttpsRequest;
	const url = `${ep.origin}${ep.pingPath}`;
	const headers = authHeadersFor(provider, auth);
	let res;
	try {
		res = await reqFn({ method: 'GET', url, headers, timeoutMs });
	} catch (e) {
		return { ok: false, statusCode: 0, code: 'UPSTREAM_DOWN', cooldown: false, error: redactSecrets(String(e?.message || e), [auth?.secret]) };
	}
	const code = Number(res?.statusCode || 0);
	if (code >= 200 && code < 300) return { ok: true, statusCode: code, code: 'OK', cooldown: false };
	if (code === 401 || code === 403) return { ok: false, statusCode: code, code: 'AUTH_FAIL', cooldown: false };
	if (code === 429) return { ok: false, statusCode: 429, code: 'RATE_LIMIT', cooldown: true };
	return { ok: false, statusCode: code, code: 'UPSTREAM_DOWN', cooldown: false };
}

/** Writes recall-parked.json atomically (lstatSync regular file nlink===1, <=4096 B pure ASCII, zero leaked API keys). */
export function writeParkedFile(targetPath, { reason = 'all vendors unavailable', headSha = '', vendorsTried = [], at = new Date().toISOString(), secrets = [] } = {}) {
	let st = null;
	try { st = fs.lstatSync(targetPath); } catch (e) {
		if (!e || e.code !== 'ENOENT') throw Object.assign(new Error(`parked file cannot be stat'd (${e?.code || 'error'})`), { exitCode: 2, hookFault: true });
	}
	if (st && (st.isSymbolicLink() || isLinkAt(targetPath) || !st.isFile() || st.nlink !== 1)) {
		throw Object.assign(new Error('recall-parked.json is a link, non-file, or hard-linked'), { exitCode: 2, hookFault: true });
	}
	const cleanAscii = (v, max) => redactSecrets(String(v ?? ''), secrets).replace(/[^\x20-\x7e]/g, '?').slice(0, max);
	const safeTried = (Array.isArray(vendorsTried) ? vendorsTried : []).slice(0, 16).map((v) => ({
		provider: cleanAscii(v?.provider || '', 24),
		outcome: cleanAscii(v?.outcome || '', 32),
		...(Number.isInteger(v?.statusCode) ? { statusCode: v.statusCode } : {}),
	}));
	const doc = {
		at: cleanAscii(at, 64),
		reason: cleanAscii(reason, 256),
		headSha: cleanAscii(headSha, 64),
		vendorsTried: safeTried,
		exitCode: 4,
	};
	const payload = `${JSON.stringify(doc)}\n`;
	if (!PRINTABLE_ASCII.test(payload) || Buffer.byteLength(payload, 'utf8') > PARKED_MAX_BYTES) {
		throw Object.assign(new Error('recall-parked.json exceeds 4096 B or contains non-ASCII'), { exitCode: 2, hookFault: true });
	}
	if (containsSecret(payload, secrets)) {
		throw Object.assign(new Error('recall-parked.json refused: secret pattern detected'), { exitCode: 2, hookFault: true });
	}
	fs.mkdirSync(path.dirname(targetPath), { recursive: true });
	const tmp = `${targetPath}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
	try {
		fs.writeFileSync(tmp, payload, { flag: 'wx', mode: 0o600 });
		fs.renameSync(tmp, targetPath);
	} catch (e) {
		try { fs.unlinkSync(tmp); } catch { /* ignore */ }
		throw e;
	}
	return { ok: true, file: targetPath, doc };
}

/** Reads and validates recall-parked.json with lstatSync nlink===1 and <=4096 B pure ASCII checks. */
export function readParkedFile(targetPath) {
	let st;
	try { st = fs.lstatSync(targetPath); } catch (e) {
		if (e && e.code === 'ENOENT') return { ok: false, absent: true, exitCode: 0, hookFault: false };
		return { ok: false, absent: false, exitCode: 2, hookFault: true, error: `recall-parked.json cannot be read (${e?.code || 'error'})` };
	}
	if (st.isSymbolicLink() || isLinkAt(targetPath) || !st.isFile() || st.nlink !== 1 || st.size > PARKED_MAX_BYTES) {
		return { ok: false, absent: false, exitCode: 2, hookFault: true, error: 'recall-parked.json failed regular file, nlink=1, or 4096 B check' };
	}
	const raw = fs.readFileSync(targetPath, 'utf8');
	if (!PRINTABLE_ASCII.test(raw)) return { ok: false, absent: false, exitCode: 2, hookFault: true, error: 'recall-parked.json is not pure ASCII' };
	let doc;
	try { doc = JSON.parse(raw); } catch { return { ok: false, absent: false, exitCode: 2, hookFault: true, error: 'recall-parked.json is corrupt JSON' }; }
	if (!doc || typeof doc !== 'object' || typeof doc.at !== 'string' || typeof doc.reason !== 'string' || !Array.isArray(doc.vendorsTried) || doc.exitCode !== 4) {
		return { ok: false, absent: false, exitCode: 2, hookFault: true, error: 'recall-parked.json schema invalid' };
	}
	return { ok: true, absent: false, doc, exitCode: 0, hookFault: false };
}

/**
 * Selects a healthy vendor via pre-reserve HTTP ping failover (<=5 preflight pings, 15m 429 cooldowns, 0 strikes).
 * When all vendors fail or are cooled down, writes recall-parked.json (if parkedPath is given) and returns exitCode 4.
 */
export async function selectVendorWithFailover({
	order = VENDORS,
	env = process.env,
	vaultPath = null,
	probeDir = null,
	mode = 'shadow',
	cooldowns = {},
	nowMs = Date.now(),
	httpRequest = null,
	maxPreflightCalls = MAX_PREFLIGHT_CALLS,
	headSha = '',
	parkedPath = null,
	platform = process.platform,
	dpapiDecrypt = null,
} = {}) {
	const started = Date.now();
	const cap = Math.max(1, Math.min(MAX_PREFLIGHT_CALLS, Number(maxPreflightCalls) || MAX_PREFLIGHT_CALLS));
	const nextCooldowns = {};
	for (const [k, v] of Object.entries(cooldowns || {})) {
		if (Number.isFinite(v) && v > nowMs) nextCooldowns[k] = v;
	}
	const vendorsTried = [];
	const seenSecrets = [];
	let preflightCalls = 0;
	let hops = 0;

	for (const provider of Array.isArray(order) ? order : VENDORS) {
		if (!VENDORS.includes(provider)) continue;
		if (Number(nextCooldowns[provider] || 0) > nowMs) {
			vendorsTried.push({ provider, outcome: 'cooldown' });
			hops += 1;
			continue;
		}
		const auth = resolveVendorAuth(provider, { env, vaultPath, probeDir, mode, platform, dpapiDecrypt, nowMs });
		if (auth.hookFault) {
			return {
				ok: false,
				parked: false,
				exitCode: 2,
				hookFault: true,
				strikes: 0,
				hops,
				preflightCalls,
				preflightMs: Date.now() - started,
				vendorsTried,
				cooldowns: nextCooldowns,
				error: auth.error,
			};
		}
		if (!auth.ok) {
			vendorsTried.push({ provider, outcome: 'no-auth' });
			hops += 1;
			continue;
		}
		if (auth.secret) seenSecrets.push(auth.secret);
		if (preflightCalls >= cap) {
			vendorsTried.push({ provider, outcome: 'preflight-cap' });
			break;
		}
		preflightCalls += 1;
		const ping = await pingVendor(provider, auth, { httpRequest });
		if (ping.ok) {
			vendorsTried.push({ provider, outcome: 'ok', statusCode: ping.statusCode });
			return {
				ok: true,
				parked: false,
				exitCode: 0,
				hookFault: false,
				strikes: 0,
				provider,
				auth,
				hops,
				preflightCalls,
				preflightMs: Date.now() - started,
				vendorsTried,
				cooldowns: nextCooldowns,
			};
		}
		if (ping.cooldown) {
			nextCooldowns[provider] = nowMs + COOLDOWN_MS;
			vendorsTried.push({ provider, outcome: 'rate-limit', statusCode: 429 });
		} else {
			vendorsTried.push({ provider, outcome: String(ping.code || 'down').toLowerCase(), statusCode: ping.statusCode });
		}
		hops += 1;
	}

	if (parkedPath) {
		writeParkedFile(parkedPath, {
			reason: 'all recall vendors unavailable during pre-reserve preflight',
			headSha,
			vendorsTried,
			secrets: seenSecrets,
		});
	}
	return {
		ok: false,
		parked: true,
		exitCode: 4,
		hookFault: false,
		strikes: 0,
		hops,
		preflightCalls,
		preflightMs: Date.now() - started,
		vendorsTried,
		cooldowns: nextCooldowns,
		parkedPath: parkedPath || null,
	};
}

export function defaultVaultPath(homeDir = os.homedir()) {
	return path.join(homeDir, '.kit-vault', 'kit-recall-vault.json');
}

const PROBE_EXPIRY_BY_VENDOR = Object.freeze({
	anthropic: Object.freeze({
		file: '.credentials.json',
		expiresAtOf: (j) => j?.claudeAiOauth?.expiresAt,
		refreshOf: (j) => j?.claudeAiOauth?.refreshToken,
	}),
	google: Object.freeze({
		file: null,
		expiresAtOf: () => null,
		refreshOf: () => null,
	}),
	openai: Object.freeze({
		file: 'auth.json',
		expiresAtOf: (j) => j?.tokens?.expires_at ?? j?.expires_at,
		refreshOf: (j) => j?.tokens?.refresh_token,
	}),
	xai: Object.freeze({
		file: 'auth.json',
		expiresAtOf: (j) => j?.expires_at ?? j?.expiresAt,
		refreshOf: (j) => j?.refresh_token ?? j?.refreshToken,
	}),
});

function normalizeExpiryMs(raw) {
	if (typeof raw === 'number' && Number.isFinite(raw) && raw > 0) {
		return raw < 1e12 ? raw * 1000 : raw;
	}
	if (typeof raw === 'string' && raw.trim()) {
		const n = Number(raw);
		if (Number.isFinite(n) && n > 0) return n < 1e12 ? n * 1000 : n;
		const parsed = Date.parse(raw);
		if (Number.isFinite(parsed) && parsed > 0) return parsed;
	}
	return null;
}

function inspectRegularSingleLink(filePath, label) {
	let st;
	try {
		st = fs.lstatSync(filePath);
	} catch (e) {
		if (e && e.code === 'ENOENT') return { ok: true, absent: true, hookFault: false, exitCode: 0 };
		return { ok: false, absent: false, hookFault: true, exitCode: 2, error: `${label} cannot be stat'd (${e?.code || 'error'})` };
	}
	if (st.isSymbolicLink() || isLinkAt(filePath) || !st.isFile() || st.nlink !== 1) {
		return { ok: false, absent: false, hookFault: true, exitCode: 2, error: `${label} is a symlink, junction, non-file, or hard-linked` };
	}
	return { ok: true, absent: false, hookFault: false, exitCode: 0, st };
}

/**
 * Reads probe credentials expiry and refresh token status for one vendor.
 * Fails closed (exitCode 2, hookFault true) on symlinks, junctions, non-files, or hard links.
 */
export function readProbeExpiry(probeDir, provider = 'anthropic', { nowMs = Date.now(), refreshWindowMs = PRE_REFRESH_WINDOW_MS, env = process.env, spawn = spawnSync, agyBin = 'agy' } = {}) {
	if (!VENDORS.includes(provider)) {
		return { ok: false, exitCode: 2, hookFault: true, strikes: 0, error: `unknown recall vendor "${String(provider).slice(0, 32)}"` };
	}
	const spec = PROBE_EXPIRY_BY_VENDOR[provider];
	if (!spec || !spec.file) {
		const probeEnv = { ...(env || {}) };
		const rawForce = Object.entries(probeEnv).find(([k]) => k.toUpperCase() === 'AGY_CLI_FORCE_FILE_TOKEN_STORAGE')?.[1];
		let hasAgyFileAuth = false;
		if (provider === 'google' && typeof probeDir === 'string' && probeDir.trim()) {
			try {
				hasAgyFileAuth = agyAuthFiles(probeDir).length > 0;
			} catch (e) {
				return { ok: false, exitCode: 2, hookFault: true, strikes: 0, error: e?.message || 'linked or invalid agy auth state' };
			}
		}
		const keepForce = hasAgyFileAuth || ['1', 'true'].includes(String(rawForce || '').trim().toLowerCase());
		for (const k of Object.keys(probeEnv)) {
			const up = k.toUpperCase();
			if (up.startsWith('ANTIGRAVITY_') || up.startsWith('AGY_') || up === 'GEMINI_HOME' || up === 'GEMINI_CLI_HOME' || up === 'KIT_AGY_HOME' || up.startsWith('CLOUDSDK_')) {
				delete probeEnv[k];
			}
		}
		probeEnv.AGY_CLI_DISABLE_AUTO_UPDATE = 'true';
		if (keepForce) probeEnv.AGY_CLI_FORCE_FILE_TOKEN_STORAGE = 'true';
		if (typeof probeDir === 'string' && probeDir.trim()) {
			for (const k of Object.keys(probeEnv)) {
				const up = k.toUpperCase();
				if (up === 'USERPROFILE' || up === 'HOME') delete probeEnv[k];
			}
			probeEnv.USERPROFILE = probeDir;
			probeEnv.HOME = probeDir;
		}
		const probe = probeAgyLoginStatus({ env: probeEnv, spawn, agyBin, probeDir });
		if (!probe.ok) {
			return {
				ok: false,
				absent: true,
				exitCode: 4,
				hookFault: false,
				strikes: 0,
				code: 'PREFLIGHT_LOCAL',
				authProbeMs: probe.authProbeMs,
				error: probe.error,
			};
		}
		return {
			ok: true,
			provider,
			credPath: null,
			loginFile: null,
			expiresAt: null,
			remainingMs: null,
			needsRefresh: false,
			hasRefreshToken: false,
			authProbeMs: probe.authProbeMs,
			exitCode: 0,
			hookFault: false,
			strikes: 0,
		};
	}
	if (typeof probeDir !== 'string' || !probeDir.trim()) {
		return { ok: false, exitCode: 4, hookFault: false, strikes: 0, code: 'PREFLIGHT_LOCAL', error: 'probe directory is empty' };
	}
	const credPath = path.join(probeDir, spec.file);
	const check = inspectRegularSingleLink(credPath, spec.file);
	if (!check.ok) return { ok: false, exitCode: check.exitCode, hookFault: check.hookFault, strikes: 0, error: check.error };
	if (check.absent) {
		return { ok: false, absent: true, exitCode: 4, hookFault: false, strikes: 0, code: 'PREFLIGHT_LOCAL', error: `probe login ${spec.file} missing` };
	}
	let doc;
	try {
		doc = JSON.parse(fs.readFileSync(credPath, 'utf8'));
	} catch {
		return { ok: false, exitCode: 4, hookFault: false, strikes: 0, code: 'PREFLIGHT_LOCAL', error: `probe login ${spec.file} is unreadable JSON` };
	}
	const expiresAt = normalizeExpiryMs(spec.expiresAtOf(doc));
	const refreshToken = spec.refreshOf(doc);
	const hasRefreshToken = typeof refreshToken === 'string' && refreshToken.trim() !== '';
	const remainingMs = expiresAt !== null ? expiresAt - nowMs : null;
	const needsRefresh = remainingMs === null || remainingMs < refreshWindowMs;
	return {
		ok: true,
		provider,
		credPath,
		loginFile: spec.file,
		expiresAt,
		remainingMs,
		needsRefresh,
		hasRefreshToken,
		doc,
		exitCode: 0,
		hookFault: false,
		strikes: 0,
	};
}

function atomicWriteCredentials(credPath, doc) {
	const check = inspectRegularSingleLink(credPath, path.basename(credPath));
	if (!check.ok) {
		throw Object.assign(new Error(check.error), { exitCode: check.exitCode, hookFault: check.hookFault });
	}
	const payload = `${JSON.stringify(doc, null, 2)}\n`;
	const tmp = `${credPath}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
	try {
		fs.writeFileSync(tmp, payload, { flag: 'wx', mode: 0o600 });
		if (process.platform !== 'win32') {
			try { fs.chmodSync(tmp, 0o600); } catch { /* ignore */ }
		}
		fs.renameSync(tmp, credPath);
	} catch (e) {
		try { fs.unlinkSync(tmp); } catch { /* ignore */ }
		throw e;
	}
}

function defaultCliRefresh(probeDir, provider) {
	if (provider !== 'anthropic') {
		return { ok: false, error: `no default C=1 pre-refresh runner for ${provider}` };
	}
	const { env } = scrubChildEnv(process.env);
	env.CLAUDE_CONFIG_DIR = probeDir;
	env.KIT_CLAUDE_HOME = probeDir;
	const r = spawnSync('claude', ['-p', 'Reply with OK only.', '--max-turns', '1'], {
		cwd: SAFE_CWD,
		env,
		encoding: 'utf8',
		windowsHide: true,
		timeout: 30000,
	});
	if (r.error || r.status !== 0) {
		return { ok: false, error: redactSecrets(String(r.stderr || r.error?.message || `exit ${r.status}`).slice(0, 160)) };
	}
	try {
		const updated = JSON.parse(fs.readFileSync(path.join(probeDir, '.credentials.json'), 'utf8'));
		return { ok: true, credentials: updated };
	} catch {
		return { ok: false, error: 'post-refresh .credentials.json unreadable' };
	}
}

const waitAsync = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Single-flight `.credentials.lock` pre-fan-out refresh (Intake #150 P1, NG #238/#306).
 * When credentials expire in < 60m, acquires an exclusive `.credentials.lock`, performs a C=1 refresh,
 * and atomically writes the refreshed credentials back to probe `.credentials.json` so parallel arms/slots
 * never race on a single-use refreshToken. On refresh failure, returns PREFLIGHT_LOCAL (exitCode 4, 0 strikes).
 * Refuses symlinked/hard-linked lock or credentials files with exitCode 2 hookFault.
 */
export async function singleFlightRefreshCredentials(probeDir, {
	provider = 'anthropic',
	nowMs = Date.now(),
	refreshWindowMs = PRE_REFRESH_WINDOW_MS,
	staleLockMs = CREDENTIALS_LOCK_STALE_MS,
	refreshFn = null,
	waitMs = 25,
	maxWaitMs = 15000,
	env = process.env,
	spawn = spawnSync,
	agyBin = 'agy',
} = {}) {
	const initial = readProbeExpiry(probeDir, provider, { nowMs, refreshWindowMs, env, spawn, agyBin });
	if (!initial.ok) return initial;

	if (initial.loginFile === null && !initial.needsRefresh) {
		return {
			ok: true,
			refreshed: false,
			waited: false,
			exitCode: 0,
			hookFault: false,
			strikes: 0,
			expiresAt: initial.expiresAt,
			remainingMs: initial.remainingMs,
			authProbeMs: initial.authProbeMs,
		};
	}

	const lockPath = path.join(probeDir, CREDENTIALS_LOCK_FILE);
	const lockCheck = inspectRegularSingleLink(lockPath, CREDENTIALS_LOCK_FILE);
	if (!lockCheck.ok) {
		return { ok: false, refreshed: false, exitCode: 2, hookFault: true, strikes: 0, error: lockCheck.error };
	}

	if (!initial.needsRefresh) {
		return {
			ok: true,
			refreshed: false,
			waited: false,
			exitCode: 0,
			hookFault: false,
			strikes: 0,
			expiresAt: initial.expiresAt,
			remainingMs: initial.remainingMs,
		};
	}

	let lockFd = null;
	let waited = false;
	const lockNonce = crypto.randomBytes(12).toString('hex');
	const deadline = Date.now() + Math.max(100, Number(maxWaitMs) || 15000);
	while (lockFd === null) {
		const recheckLock = inspectRegularSingleLink(lockPath, CREDENTIALS_LOCK_FILE);
		if (!recheckLock.ok) {
			return { ok: false, refreshed: false, exitCode: 2, hookFault: true, strikes: 0, error: recheckLock.error };
		}
		try {
			const fd = fs.openSync(lockPath, 'wx', 0o600);
			try {
				const meta = `${JSON.stringify({ pid: process.pid, nonce: lockNonce, provider, at: new Date().toISOString() })}\n`;
				fs.writeSync(fd, meta);
				lockFd = fd;
			} catch (writeErr) {
				try { fs.closeSync(fd); } catch { /* ignore */ }
				try { fs.unlinkSync(lockPath); } catch { /* ignore */ }
				throw writeErr;
			}
		} catch (e) {
			if (!e || e.code !== 'EEXIST') {
				return { ok: false, refreshed: false, exitCode: 2, hookFault: true, strikes: 0, error: `cannot acquire ${CREDENTIALS_LOCK_FILE}: ${e?.code || 'error'}` };
			}
			// Check for stale lock from a crashed process; use atomic tombstone rename to prevent TOCTOU unlink race.
			try {
				const st = fs.lstatSync(lockPath);
				if (st.isSymbolicLink() || isLinkAt(lockPath) || !st.isFile() || st.nlink !== 1) {
					return { ok: false, refreshed: false, exitCode: 2, hookFault: true, strikes: 0, error: `${CREDENTIALS_LOCK_FILE} is a symlink, junction, non-file, or hard-linked` };
				}
				if (Date.now() - st.mtimeMs > staleLockMs) {
					const tombstone = `${lockPath}.stale.${crypto.randomBytes(4).toString('hex')}`;
					try {
						fs.renameSync(lockPath, tombstone);
						try { fs.unlinkSync(tombstone); } catch { /* ignore */ }
					} catch { /* another waiter raced rename or lock was refreshed */ }
					continue;
				}
			} catch { /* lock disappeared */ }
			if (Date.now() >= deadline) {
				return { ok: false, refreshed: false, code: 'PREFLIGHT_LOCAL', exitCode: 4, hookFault: false, strikes: 0, error: `timed out waiting for ${CREDENTIALS_LOCK_FILE}` };
			}
			waited = true;
			await waitAsync(waitMs);
		}
	}

	try {
		// Re-read after acquiring the lock: another flight may have already refreshed the token.
		const afterAcquire = readProbeExpiry(probeDir, provider, { nowMs, refreshWindowMs });
		if (!afterAcquire.ok) return afterAcquire;
		if (!afterAcquire.needsRefresh) {
			return {
				ok: true,
				refreshed: false,
				waited,
				exitCode: 0,
				hookFault: false,
				strikes: 0,
				expiresAt: afterAcquire.expiresAt,
				remainingMs: afterAcquire.remainingMs,
			};
		}
		if (!afterAcquire.hasRefreshToken) {
			return {
				ok: false,
				refreshed: false,
				waited,
				code: 'PREFLIGHT_LOCAL',
				exitCode: 4,
				hookFault: false,
				strikes: 0,
				error: `probe login ${afterAcquire.loginFile} has no refresh token`,
			};
		}

		const runner = typeof refreshFn === 'function' ? refreshFn : () => defaultCliRefresh(probeDir, provider);
		let res;
		try {
			res = await runner({ probeDir, provider, credentials: afterAcquire.doc });
		} catch (e) {
			return {
				ok: false,
				refreshed: false,
				waited,
				code: 'PREFLIGHT_LOCAL',
				exitCode: 4,
				hookFault: false,
				strikes: 0,
				error: redactSecrets(String(e?.message || e).slice(0, 160)),
			};
		}
		if (!res || res.ok !== true || !res.credentials || typeof res.credentials !== 'object') {
			return {
				ok: false,
				refreshed: false,
				waited,
				code: 'PREFLIGHT_LOCAL',
				exitCode: 4,
				hookFault: false,
				strikes: 0,
				error: redactSecrets(String(res?.error || 'single-flight credential refresh failed').slice(0, 160)),
			};
		}
		atomicWriteCredentials(afterAcquire.credPath, res.credentials);
		const verified = readProbeExpiry(probeDir, provider, { nowMs, refreshWindowMs });
		if (!verified.ok) return verified;
		if (verified.needsRefresh) {
			return {
				ok: false,
				refreshed: false,
				waited,
				code: 'PREFLIGHT_LOCAL',
				exitCode: 4,
				hookFault: false,
				strikes: 0,
				error: 'single-flight refresh did not extend token expiry past the 60m window',
			};
		}
		return {
			ok: true,
			refreshed: true,
			waited,
			exitCode: 0,
			hookFault: false,
			strikes: 0,
			expiresAt: verified.expiresAt,
			remainingMs: verified.remainingMs,
		};
	} finally {
		try { fs.closeSync(lockFd); } catch { /* ignore */ }
		// Only unlink if the lock file still carries our nonce (never unlink another waiter's live lock).
		try {
			const cur = JSON.parse(fs.readFileSync(lockPath, 'utf8'));
			if (cur && cur.nonce === lockNonce) fs.unlinkSync(lockPath);
		} catch { /* gone or not ours */ }
	}
}

function ensurePlainAgyShadowDir(dir) {
	const abs = path.resolve(dir);
	const parsed = path.parse(abs);
	const parts = abs.slice(parsed.root.length).split(/[\\/]+/).filter(Boolean);
	let cur = parsed.root;
	for (const part of parts) {
		cur = path.join(cur, part);
		if (process.platform === 'darwin' && (cur === '/var' || cur === '/tmp' || cur === '/etc')) continue;
		const st = fs.lstatSync(cur, { throwIfNoEntry: false });
		if (st) {
			if (st.isSymbolicLink() || !st.isDirectory()) return { ok: false, error: `shadow ancestor is not a regular directory: ${cur}` };
		} else {
			try { fs.mkdirSync(cur, { mode: 0o700 }); } catch (e) { if (!e || e.code !== 'EEXIST') return { ok: false, error: e?.message || 'mkdir failed' }; }
			const post = fs.lstatSync(cur, { throwIfNoEntry: false });
			if (!post || post.isSymbolicLink() || !post.isDirectory()) return { ok: false, error: `shadow ancestor is not a regular directory: ${cur}` };
		}
	}
	return { ok: true };
}

/**
 * Appends one pure-ASCII, <=400B row to shadow-intake-151-agy-cutover.jsonl with rowSha256.
 * Fails closed on symlinks/junctions/hard-links (nlink !== 1), non-ASCII, secrets, or >400B.
 */
export function appendAgyCutoverShadowRow(shadowPath, row = {}) {
	if (typeof shadowPath !== 'string' || !shadowPath.trim()) {
		return { ok: false, exitCode: 2, hookFault: true, error: 'shadowPath is required' };
	}
	if (row && Object.hasOwn(row, 'rollbackLatchPath') && row.rollbackLatchPath !== null) {
		return { ok: false, exitCode: 2, hookFault: true, error: 'rollbackLatchPath must be null' };
	}
	if (row && Object.hasOwn(row, 'w13Coverage')) {
		if (typeof row.w13Coverage !== 'number' || !Number.isFinite(row.w13Coverage) || row.w13Coverage < 0 || row.w13Coverage > 1) {
			return { ok: false, exitCode: 2, hookFault: true, error: 'w13Coverage must be a finite number in [0, 1]' };
		}
	}
	const target = path.resolve(shadowPath);
	const body = {
		at: typeof row.at === 'string' && row.at ? row.at : new Date().toISOString(),
		runId: String(row.runId ?? ''),
		cliVersion: String(row.cliVersion ?? '1.6.1'),
		authProbeMs: Math.max(0, Math.round(Number(row.authProbeMs) || 0)),
		keyringIsolated: Boolean(row.keyringIsolated),
		toolInfoObserved: Boolean(row.toolInfoObserved),
		races: Math.max(0, Math.round(Number(row.races) || 0)),
		leaks: Math.max(0, Math.round(Number(row.leaks) || 0)),
		w13Coverage: typeof row.w13Coverage === 'number' ? row.w13Coverage : 0,
	};
	const rowSha256 = crypto.createHash('sha256').update(JSON.stringify(body), 'utf8').digest('hex');
	const full = { ...body, rowSha256 };
	const line = JSON.stringify(full);
	if (!/^[\x20-\x7e]+$/.test(line)) {
		return { ok: false, exitCode: 2, hookFault: true, error: 'soak row contains non-ASCII characters' };
	}
	const bytes = Buffer.byteLength(line, 'utf8');
	if (bytes > AGY_CUTOVER_ROW_MAX_BYTES) {
		return { ok: false, exitCode: 2, hookFault: true, error: `soak row exceeds ${AGY_CUTOVER_ROW_MAX_BYTES} bytes (${bytes})` };
	}
	if (containsSecret(line)) {
		return { ok: false, exitCode: 2, hookFault: true, error: 'soak row contains secret-shaped value' };
	}
	const dirCheck = ensurePlainAgyShadowDir(path.dirname(target));
	if (!dirCheck.ok) {
		return { ok: false, exitCode: 2, hookFault: true, error: dirCheck.error };
	}
	const nof = process.platform === 'win32' ? 0 : (fs.constants.O_NOFOLLOW || 0);
	let fd = null;
	try {
		for (let attempt = 0; attempt < 3; attempt += 1) {
			const pre = fs.lstatSync(target, { throwIfNoEntry: false, bigint: true });
			if (pre && (pre.isSymbolicLink() || !pre.isFile() || pre.nlink !== 1n)) {
				return { ok: false, exitCode: 2, hookFault: true, error: 'soak log must be a single-link regular file' };
			}
			const flags = pre
				? (fs.constants.O_APPEND | fs.constants.O_WRONLY | nof)
				: (fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_APPEND | fs.constants.O_WRONLY | nof);
			try {
				fd = fs.openSync(target, flags, 0o600);
			} catch (e) {
				if (!pre && e && e.code === 'EEXIST' && attempt < 2) continue;
				throw e;
			}
			const fst = fs.fstatSync(fd, { bigint: true });
			if (!fst.isFile() || fst.nlink !== 1n) {
				return { ok: false, exitCode: 2, hookFault: true, error: 'soak log fd is not a single-link regular file' };
			}
			if (pre && (fst.dev !== pre.dev || fst.ino !== pre.ino)) {
				return { ok: false, exitCode: 2, hookFault: true, error: 'soak log changed during open' };
			}
			if (!pre) {
				const post = fs.lstatSync(target, { bigint: true });
				if (post.isSymbolicLink() || post.dev !== fst.dev || post.ino !== fst.ino) {
					return { ok: false, exitCode: 2, hookFault: true, error: 'soak log swapped during create' };
				}
			}
			if (process.platform !== 'win32') {
				try { fs.fchmodSync(fd, 0o600); } catch { /* ignore */ }
			}
			fs.writeSync(fd, `${line}\n`, undefined, 'utf8');
			return { ok: true, bytes, rowSha256, path: target };
		}
		return { ok: false, exitCode: 2, hookFault: true, error: 'soak log open contention' };
	} catch (e) {
		return { ok: false, exitCode: 2, hookFault: true, error: e?.message || 'soak log write failed' };
	} finally {
		if (fd !== null) { try { fs.closeSync(fd); } catch { /* ignore */ } }
	}
}
