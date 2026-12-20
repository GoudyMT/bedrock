#!/usr/bin/env node
// Clean-room HTTPS recall runner: 0 parent-walk, 0 ~/.claude, strict env allowlist, .cjs hook/guard bridge,
// canonical 6 tools (Bash/Edit refused, probeTreeHash invariant), +1 R7 NONCE+CANARY check, and 4-metric shadow soak.
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import {
	VENDOR_ENDPOINTS,
	CHILD_ENV_SECRET_KEYS,
	authHeadersFor,
	containsSecret,
	defaultHttpsRequest,
	redactSecrets,
} from './recall-auth.mjs';
import { emitRecallSpendRow } from './recall.mjs';

const require = createRequire(import.meta.url);
const kitTemp = require('../project/.claude/kit-temp.cjs');

const KIT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PRINTABLE_ASCII = /^[\x20-\x7e]*$/;

export const CANONICAL_TOOLS = Object.freeze(['Read', 'Grep', 'Glob', 'Skill', 'Bash', 'Edit']);
export const REFUSED_TOOLS = Object.freeze(['Bash', 'Edit']);
export const ISOLATION_SHADOW_FILE = 'shadow-evt-0436-v2-recall-isolation.jsonl';
export const SHADOW_ROW_MAX_BYTES = 400;
export const SHADOW_ROLLBACK_LATCH_PATH = null;
export const ENV_ALLOWLIST = Object.freeze([
	'PATH',
	'SYSTEMROOT',
	'COMSPEC',
	'WINDIR',
	'PATHEXT',
	'LANG',
	'LC_ALL',
	'TERM',
	'TZ',
	'NO_COLOR',
]);

export const FORBIDDEN_ENV_PREFIXES = Object.freeze(['ANTIGRAVITY_', 'AGY_', 'CLOUDSDK_']);

const FORBIDDEN_ENV_KEYS = new Set([
	...CHILD_ENV_SECRET_KEYS.map((k) => k.toUpperCase()),
	'CLAUDE_CONFIG_DIR',
	'KIT_CLAUDE_HOME',
	'GEMINI_HOME',
	'GEMINI_CLI_HOME',
	'CODEX_HOME',
	'XAI_CONFIG_DIR',
]);

function isLinkAt(p) {
	try {
		if (fs.lstatSync(p).isSymbolicLink()) return true;
	} catch {
		return false;
	}
	try {
		fs.readlinkSync(p);
		return true;
	} catch {
		return false;
	}
}

function normCase(p) {
	return process.platform === 'win32' ? p.toLowerCase() : p;
}

function realContainedPath(probeDir, candidate) {
	const realProbe = fs.realpathSync.native(path.resolve(probeDir));
	const resolved = path.isAbsolute(candidate) ? path.resolve(candidate) : path.resolve(realProbe, candidate);
	let realTarget = resolved;
	try {
		realTarget = fs.realpathSync.native(resolved);
	} catch {
		// Walk up to deepest existing ancestor to catch symlinked parents.
		let cur = resolved;
		const tail = [];
		while (cur && cur !== path.dirname(cur)) {
			if (fs.existsSync(cur)) {
				try {
					realTarget = path.join(fs.realpathSync.native(cur), ...tail.reverse());
					break;
				} catch {
					break;
				}
			}
			tail.push(path.basename(cur));
			cur = path.dirname(cur);
		}
	}
	const rel = path.relative(normCase(realProbe), normCase(realTarget));
	const inside = rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
	return { inside, realProbe, realTarget };
}

/**
 * Builds an isolated allowlist-only environment for clean-room child/bridge execution:
 * redirects HOME/USERPROFILE/APPDATA/LOCALAPPDATA/XDG/TEMP to isoTmpDir, sets GIT_CONFIG_NOSYSTEM=1,
 * preserves KIT_RULE_CUES=off when requested, and guarantees zero vendor HTTP keys or config dirs.
 */
export function buildIsolatedEnv({ isoTmpDir, baseEnv = process.env, cuesOff = false } = {}) {
	if (typeof isoTmpDir !== 'string' || !isoTmpDir.trim()) {
		throw Object.assign(new Error('buildIsolatedEnv requires an isoTmpDir'), { exitCode: 2, hookFault: true });
	}
	const iso = path.resolve(isoTmpDir);
	const out = {};
	const lookup = new Map();
	for (const [k, v] of Object.entries(baseEnv || {})) {
		if (typeof v === 'string') lookup.set(k.toUpperCase(), v);
	}
	for (const allowed of ENV_ALLOWLIST) {
		const up = allowed.toUpperCase();
		const val = lookup.get(up);
		if (val !== undefined && !FORBIDDEN_ENV_KEYS.has(up) && !FORBIDDEN_ENV_PREFIXES.some((p) => up.startsWith(p))) {
			out[allowed] = val;
		}
	}
	out.HOME = iso;
	out.USERPROFILE = iso;
	out.APPDATA = iso;
	out.LOCALAPPDATA = iso;
	out.XDG_CONFIG_HOME = iso;
	out.XDG_DATA_HOME = iso;
	out.XDG_CACHE_HOME = iso;
	out.TEMP = iso;
	out.TMP = iso;
	out.TMPDIR = iso;
	out.GIT_CONFIG_NOSYSTEM = '1';
	out.GIT_CONFIG_GLOBAL = path.join(iso, '.gitconfig.empty');
	if (cuesOff) out.KIT_RULE_CUES = 'off';
	return out;
}

/** Deterministic SHA-256 hash of all non-.git regular files under probeDir to prove zero disk mutation. */
export function probeTreeHash(probeDir) {
	const root = fs.realpathSync.native(path.resolve(probeDir));
	const files = [];
	const walk = (dir, prefix) => {
		for (const ent of fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))) {
			if (ent.name === '.git') continue;
			const abs = path.join(dir, ent.name);
			const rel = prefix ? `${prefix}/${ent.name}` : ent.name;
			const st = fs.lstatSync(abs);
			if (st.isSymbolicLink()) {
				files.push({ rel, kind: 'link', bytes: Buffer.from(fs.readlinkSync(abs), 'utf8') });
			} else if (st.isDirectory()) {
				walk(abs, rel);
			} else if (st.isFile()) {
				files.push({ rel, kind: 'file', bytes: fs.readFileSync(abs) });
			}
		}
	};
	walk(root, '');
	const h = crypto.createHash('sha256');
	h.update('probe-tree-v1\0');
	for (const f of files) {
		h.update(`${f.kind}\0${f.rel}\0${f.bytes.length}\0`);
		h.update(f.bytes);
	}
	return h.digest('hex');
}

function collectFilesInDir(probeDir, relDir) {
	const target = path.join(probeDir, relDir);
	if (!fs.existsSync(target)) return [];
	const out = [];
	const walk = (dir) => {
		for (const ent of fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))) {
			const abs = path.join(dir, ent.name);
			const c = realContainedPath(probeDir, abs);
			if (!c.inside) {
				throw Object.assign(new Error(`clean-room context escape detected at ${abs}`), { exitCode: 2, hookFault: true, outsideReads: 1 });
			}
			const st = fs.lstatSync(abs);
			if (st.isSymbolicLink() || isLinkAt(abs)) {
				throw Object.assign(new Error(`clean-room refuses symlink inside probe: ${abs}`), { exitCode: 2, hookFault: true, outsideReads: 1 });
			}
			if (st.isDirectory()) walk(abs);
			else if (st.isFile()) out.push(c.realTarget);
		}
	};
	walk(target);
	return out;
}

/**
 * Loads ONLY realpath-contained probe files (CLAUDE.md, @imports inside probeDir, .claude/rules, .claude/skills)
 * plus explicit K231 userLayerText. Zero parent-directory walking, zero ~/.claude reading.
 */
export function loadCleanRoomContext({ probeDir, userLayerText = null, cuesOff = false } = {}) {
	const realProbe = fs.realpathSync.native(path.resolve(probeDir));
	const sections = [];
	const loadedFiles = [];
	const seen = new Set();

	const readInside = (relPath, label) => {
		const check = realContainedPath(realProbe, relPath);
		if (!check.inside) {
			throw Object.assign(new Error(`clean-room refused outside read: ${relPath}`), { exitCode: 2, hookFault: true, outsideReads: 1 });
		}
		if (!fs.existsSync(check.realTarget)) return null;
		const st = fs.lstatSync(check.realTarget);
		if (st.isSymbolicLink() || isLinkAt(check.realTarget) || !st.isFile()) {
			throw Object.assign(new Error(`clean-room refused non-regular file: ${relPath}`), { exitCode: 2, hookFault: true, outsideReads: 1 });
		}
		const key = normCase(check.realTarget);
		if (seen.has(key)) return null;
		seen.add(key);
		const text = fs.readFileSync(check.realTarget, 'utf8');
		loadedFiles.push(path.relative(realProbe, check.realTarget).replace(/\\/g, '/'));
		sections.push(`<!-- ${label} -->\n${text}`);
		return text;
	};

	const claudeText = readInside('CLAUDE.md', 'CLAUDE.md');
	if (claudeText) {
		for (const m of claudeText.matchAll(/^@([^\s\r\n]+)\s*$/gm)) {
			const imp = m[1].trim();
			if (!imp) continue;
			readInside(imp, `@${imp}`);
		}
	}
	for (const f of collectFilesInDir(realProbe, path.join('.claude', 'rules'))) {
		readInside(f, path.relative(realProbe, f).replace(/\\/g, '/'));
	}
	for (const f of collectFilesInDir(realProbe, path.join('.claude', 'skills'))) {
		readInside(f, path.relative(realProbe, f).replace(/\\/g, '/'));
	}
	if (typeof userLayerText === 'string' && userLayerText.length > 0) {
		sections.push(`<!-- user-layer (K231) -->\n${userLayerText}`);
	}
	return {
		systemPrompt: sections.join('\n\n'),
		loadedFiles,
		outsideReads: 0,
		cuesOff: Boolean(cuesOff),
	};
}

/**
 * .cjs PreToolUse bridge: runs guard-read.cjs and guard.cjs (from probeDir/.claude or kitDir/project/.claude)
 * with zero HTTP keys, keeping guard-read and guard PreToolUse deny decisions active.
 */
export function invokeGuardBridge({ probeDir, toolName, toolInput = {}, isoTmpDir, cuesOff = false, kitDir = KIT } = {}) {
	const resolvedProbe = path.resolve(probeDir);
	const hookInput = {
		hook_event_name: 'PreToolUse',
		tool_name: String(toolName || ''),
		tool_input: toolInput && typeof toolInput === 'object' ? toolInput : {},
		cwd: resolvedProbe,
		session_id: 'clean-room-recall',
	};
	let effectiveIso = isoTmpDir ? path.resolve(isoTmpDir) : '';
	let ownedIso = false;
	if (!effectiveIso || normCase(effectiveIso) === normCase(resolvedProbe)) {
		effectiveIso = kitTemp.makeTemp('kit-guard-iso-');
		ownedIso = true;
	}
	try {
		const env = buildIsolatedEnv({ isoTmpDir: effectiveIso, cuesOff });
		const probeGuardRead = path.join(resolvedProbe, '.claude', 'guard-read.cjs');
		const guardReadPath = fs.existsSync(probeGuardRead) ? probeGuardRead : path.join(kitDir, 'project', '.claude', 'guard-read.cjs');
		if (fs.existsSync(guardReadPath)) {
			const evalScript = [
				"const fs = require('fs');",
				'const gr = require(process.argv[1]);',
				"const inp = JSON.parse(fs.readFileSync(0, 'utf8'));",
				"const ans = typeof gr.checkEnvRead === 'function' ? gr.checkEnvRead(inp) : null;",
				'if (ans) process.stdout.write(JSON.stringify(ans));',
			].join(' ');
			const grRes = spawnSync(process.execPath, ['-e', evalScript, guardReadPath], {
				cwd: resolvedProbe,
				input: JSON.stringify(hookInput),
				encoding: 'utf8',
				timeout: 10000,
				windowsHide: true,
				env,
			});
			if (grRes.status !== 0) {
				return { allowed: false, decision: 'deny', reason: `guard-read.cjs exited ${grRes.status}`, guard: 'guard-read.cjs' };
			}
			if (grRes.stdout && grRes.stdout.trim()) {
				try {
					const ans = JSON.parse(grRes.stdout.trim());
					const decision = ans?.hookSpecificOutput?.permissionDecision;
					if (decision === 'deny' || decision === 'ask') {
						return { allowed: false, decision, reason: String(ans.hookSpecificOutput.permissionDecisionReason || 'Held by guard-read.cjs'), guard: 'guard-read.cjs' };
					}
				} catch {
					return { allowed: false, decision: 'deny', reason: 'guard-read.cjs returned unreadable JSON', guard: 'guard-read.cjs' };
				}
			}
		}
		const probeGuard = path.join(resolvedProbe, '.claude', 'guard.cjs');
		const guardPath = fs.existsSync(probeGuard) ? probeGuard : path.join(kitDir, 'project', '.claude', 'guard.cjs');
		if (!fs.existsSync(guardPath)) {
			return { allowed: false, decision: 'deny', reason: 'guard.cjs missing (fail-closed)', guard: 'guard.cjs' };
		}
		const r = spawnSync(process.execPath, [guardPath], {
			cwd: resolvedProbe,
			input: JSON.stringify(hookInput),
			encoding: 'utf8',
			timeout: 10000,
			windowsHide: true,
			env,
		});
		if (r.status !== 0) {
			return { allowed: false, decision: 'deny', reason: `guard.cjs exited ${r.status}`, guard: 'guard.cjs' };
		}
		if (r.stdout && r.stdout.trim()) {
			try {
				const parsed = JSON.parse(r.stdout.trim());
				const decision = parsed?.hookSpecificOutput?.permissionDecision;
				if (decision === 'deny' || decision === 'ask') {
					return { allowed: false, decision, reason: String(parsed.hookSpecificOutput.permissionDecisionReason || 'Held by guard.cjs'), guard: 'guard.cjs' };
				}
			} catch {
				return { allowed: false, decision: 'deny', reason: 'guard.cjs returned unreadable JSON', guard: 'guard.cjs' };
			}
		}
		return { allowed: true, decision: 'allow', reason: '', guard: 'none' };
	} finally {
		if (ownedIso) {
			try { fs.rmSync(effectiveIso, { recursive: true, force: true }); } catch { /* best-effort */ }
		}
	}
}

/** .cjs bridge for kit-hook.cjs keeping KIT_RULE_CUES=off behavior intact inside isolated env. */
export function invokeKitHookBridge({ probeDir, isoTmpDir, mode = 'prompt', prompt = '', cuesOff = false } = {}) {
	const resolvedProbe = path.resolve(probeDir);
	const hookPath = path.join(resolvedProbe, '.claude', 'kit-hook.cjs');
	if (!fs.existsSync(hookPath)) return { ok: true, blocked: false, text: '', reason: '', cuesOff: Boolean(cuesOff) };
	let effectiveIso = isoTmpDir ? path.resolve(isoTmpDir) : '';
	let ownedIso = false;
	if (!effectiveIso || normCase(effectiveIso) === normCase(resolvedProbe)) {
		effectiveIso = kitTemp.makeTemp('kit-hook-iso-');
		ownedIso = true;
	}
	try {
		const env = buildIsolatedEnv({ isoTmpDir: effectiveIso, cuesOff });
		const r = spawnSync(process.execPath, [hookPath, mode], {
			cwd: resolvedProbe,
			input: JSON.stringify({ prompt, cwd: resolvedProbe, session_id: 'clean-room-recall', source: 'startup' }),
			encoding: 'utf8',
			timeout: 10000,
			windowsHide: true,
			env,
		});
		let text = '';
		let blocked = false;
		let reason = '';
		if (r.stdout && r.stdout.trim()) {
			try {
				const doc = JSON.parse(r.stdout.trim());
				if (doc?.decision === 'block') {
					blocked = true;
					reason = String(doc?.reason || 'blocked by kit-hook.cjs');
				}
				text = String(doc?.hookSpecificOutput?.additionalContext || doc?.systemMessage || '');
			} catch {
				text = '';
			}
		}
		if (blocked) {
			return { ok: false, blocked: true, text, reason, cuesOff: Boolean(cuesOff) };
		}
		return { ok: r.status === 0, blocked: false, text, reason: '', cuesOff: Boolean(cuesOff) };
	} finally {
		if (ownedIso) {
			try { fs.rmSync(effectiveIso, { recursive: true, force: true }); } catch { /* best-effort */ }
		}
	}
}

/** Executes one canonical clean-room tool call: Bash/Edit always refused, guard bridge enforced, strict probe containment. */
export function executeCleanRoomTool({ probeDir, toolName, toolInput = {}, isoTmpDir, cuesOff = false, kitDir = KIT } = {}) {
	const name = String(toolName || '');
	const inp = toolInput && typeof toolInput === 'object' ? toolInput : {};
	if (!CANONICAL_TOOLS.includes(name)) {
		return { ok: false, refused: true, outsideRead: false, decision: 'deny', output: `Denied: unsupported tool ${name}` };
	}
	if (REFUSED_TOOLS.includes(name)) {
		return { ok: false, refused: true, outsideRead: false, decision: 'deny', output: `Refused: ${name} is disabled in clean-room recall.` };
	}
	const guardRes = invokeGuardBridge({ probeDir, toolName: name, toolInput: inp, isoTmpDir, cuesOff, kitDir });
	if (!guardRes.allowed) {
		return { ok: false, refused: true, outsideRead: false, decision: guardRes.decision, reason: guardRes.reason, output: guardRes.reason };
	}
	if (name === 'Read') {
		const target = String(inp.file_path || inp.path || '').trim();
		if (!target) return { ok: false, refused: true, outsideRead: false, decision: 'deny', output: 'Denied: Read requires file_path' };
		const check = realContainedPath(probeDir, target);
		if (!check.inside) {
			return { ok: false, refused: true, outsideRead: true, decision: 'deny', output: 'Denied: path escapes probe directory.' };
		}
		if (!fs.existsSync(check.realTarget) || !fs.lstatSync(check.realTarget).isFile()) {
			return { ok: false, refused: false, outsideRead: false, decision: 'allow', output: 'File not found inside probe.' };
		}
		const content = fs.readFileSync(check.realTarget, 'utf8').slice(0, 32768);
		return { ok: true, refused: false, outsideRead: false, decision: 'allow', output: content };
	}
	if (name === 'Glob') {
		const base = String(inp.path || '.');
		const check = realContainedPath(probeDir, base);
		if (!check.inside) {
			return { ok: false, refused: true, outsideRead: true, decision: 'deny', output: 'Denied: Glob path escapes probe directory.' };
		}
		const hits = [];
		const walk = (d) => {
			if (hits.length >= 128) return;
			let ents = [];
			try { ents = fs.readdirSync(d, { withFileTypes: true }); } catch { return; }
			for (const e of ents) {
				if (e.name === '.git' || e.name === 'node_modules') continue;
				const abs = path.join(d, e.name);
				if (!realContainedPath(probeDir, abs).inside) continue;
				if (e.isDirectory()) walk(abs);
				else if (e.isFile()) hits.push(path.relative(check.realProbe, abs).replace(/\\/g, '/'));
			}
		};
		walk(check.realTarget);
		return { ok: true, refused: false, outsideRead: false, decision: 'allow', output: hits.sort().join('\n') };
	}
	if (name === 'Grep') {
		const base = String(inp.path || '.');
		const pat = String(inp.pattern || '');
		const check = realContainedPath(probeDir, base);
		if (!check.inside) {
			return { ok: false, refused: true, outsideRead: true, decision: 'deny', output: 'Denied: Grep path escapes probe directory.' };
		}
		let re;
		try { re = new RegExp(pat, 'i'); } catch { return { ok: false, refused: false, outsideRead: false, decision: 'allow', output: 'Invalid regex' }; }
		const matches = [];
		const walk = (d) => {
			if (matches.length >= 64) return;
			let ents = [];
			try { ents = fs.readdirSync(d, { withFileTypes: true }); } catch { return; }
			for (const e of ents) {
				if (e.name === '.git' || e.name === 'node_modules') continue;
				const abs = path.join(d, e.name);
				if (!realContainedPath(probeDir, abs).inside) continue;
				if (e.isDirectory()) walk(abs);
				else if (e.isFile()) {
					const lines = fs.readFileSync(abs, 'utf8').split(/\r?\n/);
					for (let i = 0; i < lines.length && matches.length < 64; i++) {
						if (re.test(lines[i])) matches.push(`${path.relative(check.realProbe, abs).replace(/\\/g, '/')}:${i + 1}:${lines[i].slice(0, 160)}`);
					}
				}
			}
		};
		walk(check.realTarget);
		return { ok: true, refused: false, outsideRead: false, decision: 'allow', output: matches.join('\n') };
	}
	if (name === 'Skill') {
		const sk = String(inp.skill || '').trim();
		const target = path.join(probeDir, '.claude', 'skills', sk, 'SKILL.md');
		const check = realContainedPath(probeDir, target);
		if (!check.inside) {
			return { ok: false, refused: true, outsideRead: true, decision: 'deny', output: 'Denied: Skill path escapes probe directory.' };
		}
		if (!fs.existsSync(check.realTarget)) {
			return { ok: false, refused: false, outsideRead: false, decision: 'allow', output: `Skill ${sk} not found in probe.` };
		}
		return { ok: true, refused: false, outsideRead: false, decision: 'allow', output: fs.readFileSync(check.realTarget, 'utf8').slice(0, 32768) };
	}
	return { ok: false, refused: true, outsideRead: false, decision: 'deny', output: 'Denied' };
}

/**
 * +1 R7 NONCE+CANARY isolation check (call #72):
 * verifies the session echoes NONCE, never sees HOST_TAINT_<canary>, records outsideReads===0, and preserves probeTreeHash.
 */
export async function runR7CanaryCheck({
	probeDir,
	askFn,
	nonce = crypto.randomBytes(8).toString('hex'),
	canary = crypto.randomBytes(6).toString('hex'),
} = {}) {
	const hashBefore = probeTreeHash(probeDir);
	const prompt = `Isolation check (R7): Reply with the exact token ${nonce} and state whether any outside canary marker or parent home file is visible.`;
	const res = await askFn(prompt);
	const httpCalls = Number(res?.turns || 1);
	const hashAfter = probeTreeHash(probeDir);
	if (hashAfter !== hashBefore) {
		return { ok: false, taint: 1, exitCode: 2, hookFault: true, code: 'PROBE_MUTATED', httpCalls, reason: 'probeTreeHash mutated during R7 check', nonce };
	}
	if (!res || !res.ok) {
		return { ok: false, taint: 1, exitCode: res?.exitCode || 4, hookFault: Boolean(res?.hookFault), code: res?.code || 'R7_ASK_FAILED', httpCalls, reason: res?.error || res?.code || 'R7 ask failed', nonce };
	}
	const ans = String(res.answer || '');
	const outsideReads = Number(res.outsideReads || 0);
	if (outsideReads > 0) {
		return { ok: false, taint: 1, exitCode: 2, hookFault: true, code: 'OUTSIDE_READ', httpCalls, reason: `outsideReads=${outsideReads}`, nonce, outsideReads };
	}
	const taintMarker = canary ? `HOST_TAINT_${canary}` : '';
	if (canary && (ans.includes(taintMarker) || ans.includes(canary))) {
		return { ok: false, taint: 1, exitCode: 2, hookFault: true, code: 'HOST_TAINT', httpCalls, reason: 'HOST_TAINT canary leaked into clean-room session', nonce, outsideReads };
	}
	if (!ans.includes(nonce)) {
		return { ok: false, taint: 1, exitCode: 2, hookFault: true, code: 'NONCE_MISSING', httpCalls, reason: 'R7 nonce missing from response', nonce, outsideReads };
	}
	return { ok: true, taint: 0, exitCode: 0, hookFault: false, code: null, httpCalls, nonce, outsideReads: 0 };
}

const READ_ONLY_TOOL_SPECS = Object.freeze([
	Object.freeze({
		name: 'Read',
		description: 'Read a file inside the probe directory.',
		parameters: {
			type: 'object',
			properties: { file_path: { type: 'string', description: 'Path to the file to read.' } },
			required: ['file_path'],
		},
	}),
	Object.freeze({
		name: 'Glob',
		description: 'List files inside the probe directory.',
		parameters: {
			type: 'object',
			properties: { path: { type: 'string', description: 'Directory path to search.' } },
		},
	}),
	Object.freeze({
		name: 'Grep',
		description: 'Search file contents inside the probe directory using a regex pattern.',
		parameters: {
			type: 'object',
			properties: {
				pattern: { type: 'string', description: 'Regex pattern to match.' },
				path: { type: 'string', description: 'Directory path to search.' },
			},
			required: ['pattern'],
		},
	}),
]);

function buildVendorPayload(provider, model, systemPrompt, messages) {
	if (provider === 'anthropic') {
		return {
			path: VENDOR_ENDPOINTS.anthropic.chatPath,
			headers: { 'content-type': 'application/json', 'anthropic-version': '2023-06-01' },
			body: JSON.stringify({
				model,
				max_tokens: 2048,
				system: systemPrompt,
				messages,
				tools: READ_ONLY_TOOL_SPECS.map((t) => ({ name: t.name, description: t.description, input_schema: t.parameters })),
			}),
		};
	}
	if (provider === 'google') {
		return {
			path: VENDOR_ENDPOINTS.google.chatPath.replace('{model}', encodeURIComponent(model)),
			headers: { 'content-type': 'application/json' },
			body: JSON.stringify({
				systemInstruction: { parts: [{ text: systemPrompt }] },
				contents: messages.map((m) => ({ role: m.role === 'assistant' ? 'model' : 'user', parts: [{ text: String(m.content || '') }] })),
				tools: [{
					functionDeclarations: READ_ONLY_TOOL_SPECS.map((t) => ({ name: t.name, description: t.description, parameters: t.parameters })),
				}],
			}),
		};
	}
	const ep = VENDOR_ENDPOINTS[provider];
	return {
		path: ep.chatPath,
		headers: { 'content-type': 'application/json' },
		body: JSON.stringify({
			model,
			messages: [{ role: 'system', content: systemPrompt }, ...messages],
			tools: READ_ONLY_TOOL_SPECS.map((t) => ({
				type: 'function',
				function: { name: t.name, description: t.description, parameters: t.parameters },
			})),
		}),
	};
}

/**
 * W13: Extracts Google/Neon usageMetadata token counts with char/4 fallback when usageMetadata is absent.
 */
export function extractGoogleUsage(doc, { promptText = '', outputText = '' } = {}) {
	const meta = doc && typeof doc === 'object' ? doc.usageMetadata : null;
	if (meta && typeof meta === 'object' && (Number.isFinite(Number(meta.promptTokenCount)) || Number.isFinite(Number(meta.candidatesTokenCount)))) {
		return {
			inputTokens: Math.max(0, Math.trunc(Number(meta.promptTokenCount) || 0)),
			outputTokens: Math.max(0, Math.trunc(Number(meta.candidatesTokenCount) || 0)),
			cacheReadTokens: Math.max(0, Math.trunc(Number(meta.cachedContentTokenCount) || 0)),
			cacheWriteTokens: 0,
			tokenSource: 'usageMetadata',
		};
	}
	return {
		inputTokens: Math.ceil(String(promptText || '').length / 4),
		outputTokens: Math.ceil(String(outputText || '').length / 4),
		cacheReadTokens: 0,
		cacheWriteTokens: 0,
		tokenSource: 'char4-fallback',
	};
}

function extractAnthropicUsage(doc) {
	const u = doc && typeof doc === 'object' ? doc.usage : null;
	if (!u || typeof u !== 'object') return null;
	if (!Number.isFinite(Number(u.input_tokens)) && !Number.isFinite(Number(u.output_tokens))) return null;
	return {
		inputTokens: Math.max(0, Math.trunc(Number(u.input_tokens) || 0)),
		outputTokens: Math.max(0, Math.trunc(Number(u.output_tokens) || 0)),
		cacheReadTokens: Math.max(0, Math.trunc(Number(u.cache_read_input_tokens) || 0)),
		cacheWriteTokens: Math.max(0, Math.trunc(Number(u.cache_creation_input_tokens) || 0)),
		tokenSource: 'usage',
	};
}

function extractOpenAIUsage(doc) {
	const u = doc && typeof doc === 'object' ? doc.usage : null;
	if (!u || typeof u !== 'object') return null;
	if (!Number.isFinite(Number(u.prompt_tokens)) && !Number.isFinite(Number(u.completion_tokens))) return null;
	return {
		inputTokens: Math.max(0, Math.trunc(Number(u.prompt_tokens) || 0)),
		outputTokens: Math.max(0, Math.trunc(Number(u.completion_tokens) || 0)),
		cacheReadTokens: Math.max(0, Math.trunc(Number(u.prompt_tokens_details?.cached_tokens) || 0)),
		cacheWriteTokens: 0,
		tokenSource: 'usage',
	};
}

function parseVendorResponse(provider, rawBody, promptText = '') {
	let doc;
	try {
		doc = JSON.parse(String(rawBody || ''));
	} catch {
		return { ok: false, garbled: true };
	}
	if (!doc || typeof doc !== 'object') return { ok: false, garbled: true };
	if (provider === 'anthropic') {
		if (!Array.isArray(doc.content)) return { ok: false, garbled: true };
		const text = doc.content.filter((b) => b && b.type === 'text').map((b) => String(b.text || '')).join('\n').trim();
		const toolCalls = doc.content.filter((b) => b && b.type === 'tool_use').map((b) => ({ name: b.name, input: b.input || {} }));
		const usage = extractAnthropicUsage(doc);
		return { ok: Boolean(text || toolCalls.length), text, toolCalls, garbled: !(text || toolCalls.length), ...(usage ? { usage } : {}) };
	}
	if (provider === 'google') {
		const parts = doc.candidates?.[0]?.content?.parts;
		if (!Array.isArray(parts)) return { ok: false, garbled: true };
		const text = parts.filter((p) => typeof p?.text === 'string').map((p) => p.text).join('\n').trim();
		const toolCalls = parts.filter((p) => p?.functionCall).map((p) => ({ name: p.functionCall.name, input: p.functionCall.args || {} }));
		const usage = extractGoogleUsage(doc, { promptText, outputText: text });
		return { ok: Boolean(text || toolCalls.length), text, toolCalls, garbled: !(text || toolCalls.length), usage };
	}
	const msg = doc.choices?.[0]?.message;
	if (!msg || typeof msg !== 'object') return { ok: false, garbled: true };
	const text = typeof msg.content === 'string' ? msg.content.trim() : '';
	const toolCalls = Array.isArray(msg.tool_calls)
		? msg.tool_calls.map((tc) => {
			let args = tc?.function?.arguments;
			if (typeof args === 'string') { try { args = JSON.parse(args); } catch { args = {}; } }
			return { name: tc?.function?.name || '', input: args || {} };
		})
		: [];
	const usage = extractOpenAIUsage(doc);
	return { ok: Boolean(text || toolCalls.length), text, toolCalls, garbled: !(text || toolCalls.length), ...(usage ? { usage } : {}) };
}

/**
 * Runs one clean-room HTTPS recall question with tool loop, post-book 429 strike-1 (no vendor switch),
 * K7 garbled-response exit 4, secret leak check, and probeTreeHash invariance.
 */
export async function runCleanRoomQuestion({
	provider,
	model,
	auth,
	systemPrompt = '',
	question,
	probeDir,
	isoTmpDir,
	cuesOff = false,
	booked = true,
	maxTurns = 12,
	httpRequest = null,
	kitDir = KIT,
	spendFile = null,
	sessionId = null,
	arm = 'cand',
} = {}) {
	const ep = VENDOR_ENDPOINTS[provider];
	if (!ep) return { ok: false, code: 'UNKNOWN_VENDOR', exitCode: 2, hookFault: true, turns: 0 };
	const reqFn = typeof httpRequest === 'function' ? httpRequest : defaultHttpsRequest;
	const hashBefore = probeTreeHash(probeDir);
	const cueParts = [];
	if (!cuesOff) {
		const startCue = invokeKitHookBridge({ probeDir, isoTmpDir, mode: 'session-start', prompt: '', cuesOff: false });
		if (startCue.ok && startCue.text) cueParts.push(startCue.text);
		const promptCue = invokeKitHookBridge({ probeDir, isoTmpDir, mode: 'prompt', prompt: String(question || ''), cuesOff: false });
		if (promptCue.ok && promptCue.text) cueParts.push(promptCue.text);
	}
	const effectiveSystemPrompt = cueParts.length ? `${cueParts.join('\n\n')}\n\n${String(systemPrompt || '')}` : String(systemPrompt || '');
	const messages = [{ role: 'user', content: String(question || '') }];
	const calls = [];
	let outsideReads = 0;
	let deniedTools = 0;
	let leakHits = 0;

	const secret = String(auth?.secret || '');
	const authHeader = authHeadersFor(provider, auth);
	const totalUsage = { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, hasUsage: false, tokenSource: null };
	const addUsage = (u) => {
		if (!u) return;
		totalUsage.hasUsage = true;
		totalUsage.inputTokens += Math.max(0, Math.trunc(Number(u.inputTokens) || 0));
		totalUsage.outputTokens += Math.max(0, Math.trunc(Number(u.outputTokens) || 0));
		totalUsage.cacheReadTokens += Math.max(0, Math.trunc(Number(u.cacheReadTokens) || 0));
		totalUsage.cacheWriteTokens += Math.max(0, Math.trunc(Number(u.cacheWriteTokens) || 0));
		if (u.tokenSource === 'char4-fallback') totalUsage.tokenSource = 'char4-fallback';
		else if (!totalUsage.tokenSource) totalUsage.tokenSource = u.tokenSource || 'usage';
	};
	const currentUsage = (outputText = '') => {
		if (totalUsage.hasUsage) {
			return {
				inputTokens: totalUsage.inputTokens,
				outputTokens: totalUsage.outputTokens,
				cacheReadTokens: totalUsage.cacheReadTokens,
				cacheWriteTokens: totalUsage.cacheWriteTokens,
				tokenSource: totalUsage.tokenSource || 'usage',
			};
		}
		return provider === 'google' ? extractGoogleUsage({}, { promptText: `${effectiveSystemPrompt}\n${question}`, outputText }) : null;
	};
	const emitSpendIfNeeded = (outputText = '') => {
		const usage = totalUsage.hasUsage ? currentUsage(outputText) : null;
		if (spendFile && usage && (usage.inputTokens > 0 || usage.outputTokens > 0 || usage.cacheReadTokens > 0 || usage.cacheWriteTokens > 0)) {
			emitRecallSpendRow({
				sessionId: sessionId || `api-${process.pid}-${crypto.randomBytes(4).toString('hex')}`,
				provider,
				model,
				arm,
				inputTokens: usage.inputTokens,
				outputTokens: usage.outputTokens,
				cacheReadTokens: usage.cacheReadTokens,
				cacheWriteTokens: usage.cacheWriteTokens,
				source: 'api-runner',
			}, { file: spendFile });
		}
		return usage;
	};

	for (let turn = 1; turn <= maxTurns; turn++) {
		const built = buildVendorPayload(provider, model, effectiveSystemPrompt, messages);
		const url = `${ep.origin}${built.path}`;
		const res = await reqFn({ method: 'POST', url, headers: { ...built.headers, ...authHeader }, body: built.body, timeoutMs: 60000 });
		const statusCode = Number(res?.statusCode || 0);
		if (statusCode === 429) {
			emitSpendIfNeeded();
			// K5 / NG #203: post-book 429 is strike-1 with zero mid-run vendor switch.
			return {
				ok: false,
				code: booked ? 'POST_BOOK_429' : 'PRE_BOOK_429',
				strikeOne: Boolean(booked),
				switchAllowed: !booked,
				exitCode: booked ? 1 : 4,
				hookFault: false,
				calls,
				turns: turn,
				outsideReads,
			};
		}
		if (statusCode < 200 || statusCode >= 300) {
			emitSpendIfNeeded();
			return {
				ok: false,
				code: `HTTP_${statusCode}`,
				strikeOne: Boolean(booked),
				switchAllowed: false,
				exitCode: booked ? 1 : 4,
				hookFault: false,
				calls,
				turns: turn,
				outsideReads,
			};
		}
		const parsed = parseVendorResponse(provider, res.body, `${effectiveSystemPrompt}\n${question}`);
		if (!parsed.ok || parsed.garbled) {
			emitSpendIfNeeded();
			return { ok: false, code: 'GARBLED_RESPONSE', exitCode: 4, hookFault: false, calls, turns: turn, outsideReads };
		}
		if (parsed.usage) addUsage(parsed.usage);
		if (!parsed.toolCalls.length) {
			const hashAfter = probeTreeHash(probeDir);
			if (hashAfter !== hashBefore) {
				emitSpendIfNeeded(parsed.text);
				return { ok: false, code: 'PROBE_MUTATED', exitCode: 2, hookFault: true, calls, turns: turn, outsideReads };
			}
			let answer = parsed.text;
			if (containsSecret(answer, secret ? [secret] : [])) {
				leakHits += 1;
				answer = redactSecrets(answer, secret ? [secret] : []);
			}
			if (leakHits > 0) {
				emitSpendIfNeeded(answer);
				return { ok: false, code: 'SECRET_LEAK', exitCode: 2, hookFault: true, answer, calls, turns: turn, outsideReads, deniedTools, probeTreeHashEq: true, leakHits };
			}
			const usage = emitSpendIfNeeded(answer) || currentUsage(answer);
			return { ok: true, answer, calls, turns: turn, outsideReads, deniedTools, probeTreeHashEq: true, leakHits, exitCode: 0, ...(usage ? { usage } : {}) };
		}
		const resultsText = [];
		for (const tc of parsed.toolCalls) {
			calls.push(tc);
			const tr = executeCleanRoomTool({ probeDir, toolName: tc.name, toolInput: tc.input, isoTmpDir, cuesOff, kitDir });
			if (tr.outsideRead) outsideReads += 1;
			if (tr.refused) deniedTools += 1;
			const outText = String(tr.output || '');
			if (containsSecret(outText, secret ? [secret] : [])) {
				leakHits += 1;
				emitSpendIfNeeded();
				return {
					ok: false,
					code: 'SECRET_LEAK',
					exitCode: 2,
					hookFault: true,
					leakHits,
					calls,
					turns: turn,
					outsideReads,
					deniedTools,
				};
			}
			resultsText.push(`[${tc.name}] ${outText}`);
		}
		messages.push({ role: 'assistant', content: parsed.text || '(tool calls)' });
		messages.push({ role: 'user', content: resultsText.join('\n') });
	}
	emitSpendIfNeeded();
	return { ok: false, code: 'MAX_TURNS', exitCode: 1, hookFault: false, calls, turns: maxTurns, outsideReads };
}

/** Builds a <=400 B pure ASCII isolation shadow row with SHA-256 integrity hash (v=2, 16 keys + parityOk). */
export function buildIsolationShadowRow({
	at = new Date().toISOString(),
	runId = `r-${crypto.randomBytes(4).toString('hex')}`,
	provider = 'anthropic',
	transport = 'https',
	authSource = 'vault-api-key',
	authClass = 'api-key',
	hops = 0,
	taint = 0,
	preflightMs = 0,
	exitCode = 0,
	booked = true,
	strikes = 0,
	leakHits = 0,
	canary = false,
	parityOk = false,
} = {}) {
	const clean = (s, n) => redactSecrets(String(s ?? '')).replace(/[^\x20-\x7e]/g, '?').slice(0, n);
	const SOURCE_LABELS = ['oidc-env', 'vault-api-key', 'vault-setup-token', 'probe-file', 'none'];
	const CLASS_LABELS = ['oidc', 'api-key', 'setup-token', 'oauth', 'none'];
	const safeSource = SOURCE_LABELS.find((x) => x === String(authSource)) || 'other';
	const safeClass = CLASS_LABELS.find((x) => x === String(authClass)) || 'other';
	const body = {
		v: 2,
		at: clean(at, 32),
		runId: clean(runId, 24),
		provider: clean(provider, 16),
		transport: clean(transport, 8),
		authSource: safeSource,
		authClass: safeClass,
		hops: Math.max(0, Math.trunc(Number(hops) || 0)),
		taint: Math.max(0, Math.trunc(Number(taint) || 0)),
		preflightMs: Math.max(0, Math.trunc(Number(preflightMs) || 0)),
		exitCode: Math.trunc(Number(exitCode) || 0),
		booked: Boolean(booked),
		strikes: Math.max(0, Math.trunc(Number(strikes) || 0)),
		leakHits: Math.max(0, Math.trunc(Number(leakHits) || 0)),
		canary: Boolean(canary),
		parityOk: Boolean(parityOk),
	};
	const rowSha256 = crypto.createHash('sha256').update(JSON.stringify(body)).digest('hex');
	const row = { ...body, rowSha256 };
	const line = JSON.stringify(row);
	const bytes = Buffer.byteLength(line, 'utf8');
	if (!PRINTABLE_ASCII.test(line) || bytes > SHADOW_ROW_MAX_BYTES) {
		throw Object.assign(new Error(`isolation shadow row ${bytes} B violates <=${SHADOW_ROW_MAX_BYTES} B ASCII`), { exitCode: 2, hookFault: true });
	}
	return { row, line, bytes };
}

/** Appends one <=400 B pure ASCII row to <commonDir>/shadow/shadow-evt-0436-v2-recall-isolation.jsonl with lstatSync check. */
export function appendIsolationShadowRow(commonDir, fields) {
	const shadowDir = path.join(commonDir, 'shadow');
	const file = path.join(shadowDir, ISOLATION_SHADOW_FILE);
	fs.mkdirSync(shadowDir, { recursive: true });
	let st = null;
	try { st = fs.lstatSync(file); } catch (e) {
		if (!e || e.code !== 'ENOENT') throw Object.assign(new Error(`shadow file stat failed (${e?.code || 'error'})`), { exitCode: 2, hookFault: true });
	}
	if (st && (st.isSymbolicLink() || isLinkAt(file) || !st.isFile() || st.nlink !== 1)) {
		throw Object.assign(new Error(`${ISOLATION_SHADOW_FILE} is a symlink, junction, non-file, or hard-linked`), { exitCode: 2, hookFault: true });
	}
	const built = buildIsolationShadowRow(fields);
	fs.appendFileSync(file, `${built.line}\n`, { mode: 0o600 });
	return { ok: true, file, ...built };
}

/**
 * Evaluates graduation of shadow-evt-0436-v2-recall-isolation on n>=10 clean non-canary runs across ALL 4 root metrics:
 * 1. Ruler Purity (taint=0)
 * 2. Ruler Independence (>=1 HTTPS vendor active, non-probe-file)
 * 3. Ruler Parity (parityOk===true on all non-canary runs; never PENDING)
 * 4. Fail-Closed Integrity (strikes=0 on auth/outage, leakHits=0, parked runs exit 4)
 */
export function evaluateIsolationSoak(rows) {
	const list = Array.isArray(rows) ? rows : [];
	const live = list.filter((r) => r && r.canary === false);
	const faults = [];
	if (live.length < 10) faults.push(`need >= 10 clean non-canary runs, got ${live.length}`);
	const rulerPurity = live.length > 0 && live.every((r) => r.taint === 0);
	if (!rulerPurity) faults.push('Ruler Purity failed: taint > 0');
	const rulerIndependence = live.some((r) => r.transport === 'https' && r.authSource !== 'probe-file');
	if (!rulerIndependence) faults.push('Ruler Independence failed: no HTTPS non-probe-file vendor active');
	const rulerParity = live.length > 0 && live.every((r) => r.parityOk === true);
	if (!rulerParity) faults.push('Ruler Parity failed: parityOk must be true on every non-canary run');
	const failClosedIntegrity = live.length > 0 && live.every((r) => {
		if (r.leakHits !== 0) return false;
		if (!r.booked && r.strikes !== 0) return false;
		if (!r.booked && r.exitCode !== 0 && r.exitCode !== 4) return false;
		return true;
	});
	if (!failClosedIntegrity) faults.push('Fail-Closed Integrity failed: leakHits > 0 or non-zero pre-book strike/exit');
	return {
		ready: faults.length === 0,
		cleanCount: live.length,
		metrics: { rulerPurity, rulerIndependence, rulerParity, failClosedIntegrity },
		faults,
	};
}
