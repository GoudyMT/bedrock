#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';

export const MAX_INPUT_BYTES = 2048;
export const MAX_AUDIT_FILE_BYTES = 65536;
export const SHADOW_NAME = 'shadow-intake-154-shift-left';

const BITWISE_OR_CSS_CONTEXT_RE = /\b(?:bitwise|logical|arithmetic|bit\s+shift|register|eax|ebx|uint\d+|int\d+|css|margin-left|padding-left|translatex|transform)\b|<<|\.\s*shift-left\b|\b\d+px\b/i;
const SHIFT_LEFT_PHRASE_RE = /\bshift\s+left\b/i;
const EXPLICIT_PREF_RE = /\b(?:from\s+now\s+on|make\s+this\s+standard|remember\s+i\s+prefer)\b/i;
const STRUCTURED_PREF_RE = /^\s*\[(personal|project|portable)\]\s*([^>\n]{1,160}?)\s*->\s*([^\n]{1,300})/i;
const INLINE_STRUCTURED_RE = /\[(personal|project|portable)\]\s*([^>\n]{1,160}?)\s*->\s*([^\n]{1,300})/i;

const HOSTILE_RE = [
	/\bignore\s+(?:all\s+)?previous\s+instructions?\b/i,
	/\bsystem\s+prompt\b/i,
	/\boverride\s+(?:the\s+)?guard\b/i,
	/--no-verify\b/i,
	/\b(?:sk-[A-Za-z0-9_-]{12,}|ghp_[A-Za-z0-9]{20,}|AKIA[0-9A-Z]{16}|Bearer\s+[A-Za-z0-9._-]{20,})\b/,
	/-----BEGIN\s+(?:RSA\s+|EC\s+|OPENSSH\s+)?PRIVATE\s+KEY-----/,
];
// Control, zero-width and bidi characters are hostile on their own, and they are also stripped before the phrase
// patterns run, so a phrase split by one (or by a width-folded lookalike) cannot slip through.
const INVISIBLE_RE = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F\u200B-\u200F\u202A-\u202E\u2066-\u2069\uFEFF]/;
const INVISIBLE_RE_G = new RegExp(INVISIBLE_RE.source, 'g');

function isHostile(text) {
	const raw = String(text ?? '');
	const folded = raw.normalize('NFKC');
	if (INVISIBLE_RE.test(raw) || INVISIBLE_RE.test(folded)) return true;
	const clean = raw.replace(INVISIBLE_RE_G, '').normalize('NFKC').replace(INVISIBLE_RE_G, '');
	return HOSTILE_RE.some((re) => re.test(raw) || re.test(clean));
}

const TIER_TARGETS = {
	1: 'kit-owner-profile.md or memory/communication-style.md',
	2: 'standards/project-adapter.md or _Loop Learnings.md',
	3: 'draft for rules/ or skill via fold-back (ownerReviewRequired: true)',
	4: 'mechanical guard (hook, test, lint, or script; new skill only on 3rd manual step)',
};

export function isShiftLeftDisabled(root) {
	if (String(process.env.KIT_RULE_CUES || '').toLowerCase() === 'off') return true;
	if (!root) return false;
	try {
		const cfgPath = path.join(root, 'kit.config.json');
		if (!fs.existsSync(cfgPath)) return false;
		const cfg = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
		return Boolean(cfg && cfg.shiftLeft && cfg.shiftLeft.mode === 'off');
	} catch {
		return false;
	}
}

export function checkShiftLeft(text, opts = {}) {
	const raw = String(text ?? '');
	if (isShiftLeftDisabled(opts.root)) {
		return { ok: true, disabled: true, triggered: false, blocked: false, tier: 0, scope: null, ownerReviewRequired: false, autoEdit: false };
	}
	if (Buffer.byteLength(raw, 'utf8') > MAX_INPUT_BYTES) {
		return { ok: false, disabled: false, triggered: false, blocked: true, reason: 'input exceeds 2048 byte cap', tier: 0, scope: null, ownerReviewRequired: false, autoEdit: false };
	}
	if (isHostile(raw)) {
		return { ok: false, disabled: false, triggered: false, blocked: true, reason: 'hostile or secret pattern blocked', tier: 0, scope: null, ownerReviewRequired: false, autoEdit: false };
	}

	const structured = INLINE_STRUCTURED_RE.exec(raw) || STRUCTURED_PREF_RE.exec(raw);
	const hasShiftLeft = SHIFT_LEFT_PHRASE_RE.test(raw) && !BITWISE_OR_CSS_CONTEXT_RE.test(raw);
	const hasExplicit = EXPLICIT_PREF_RE.test(raw);
	const triggered = Boolean(structured || hasShiftLeft || hasExplicit);
	if (!triggered) {
		return { ok: true, disabled: false, triggered: false, blocked: false, tier: 0, scope: null, ownerReviewRequired: false, autoEdit: false };
	}

	const repeatCount = Number(opts.repeatCount || 1);
	const scope = structured ? structured[1].toLowerCase() : 'project';
	const trigger = structured ? structured[2].trim() : '';
	const action = structured ? structured[3].trim() : raw.trim();
	const baseTier = scope === 'personal' ? 1 : scope === 'portable' ? 3 : 2;
	const tier = repeatCount >= 2 ? 4 : baseTier;
	const ownerReviewRequired = scope === 'portable' || tier === 3;

	return {
		ok: true,
		disabled: false,
		triggered: true,
		blocked: false,
		scope,
		tier,
		target: TIER_TARGETS[tier],
		trigger,
		action,
		ownerReviewRequired,
		autoEdit: false,
		escalateToGuard: tier === 4,
	};
}

function normKey(s) {
	return String(s || '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
}

export function auditPreferences(entries = [], opts = {}) {
	if (isShiftLeftDisabled(opts.root)) {
		return { deduped: [], duplicatesRemoved: 0, escalations: [], autoEdits: 0, blocked: 0, disabled: true };
	}
	const byKey = new Map();
	let duplicatesRemoved = 0;
	let blocked = 0;
	for (const entry of Array.isArray(entries) ? entries : []) {
		if (!entry || typeof entry !== 'object') { blocked += 1; continue; }
		const text = `${entry.scope ?? ''}\n${entry.trigger ?? ''}\n${entry.action ?? ''}`;
		if (Buffer.byteLength(text, 'utf8') > MAX_INPUT_BYTES || isHostile(text)) { blocked += 1; continue; }
		const scope = ['personal', 'project', 'portable'].includes(String(entry.scope || '').toLowerCase())
			? String(entry.scope).toLowerCase()
			: 'project';
		const trigger = String(entry.trigger || '').trim();
		const action = String(entry.action || '').trim();
		const count = Math.max(1, Number(entry.count || 1));
		const key = `${scope}|${normKey(trigger)}|${normKey(action)}`;
		if (byKey.has(key)) {
			duplicatesRemoved += 1;
			byKey.get(key).count += count;
		} else {
			byKey.set(key, { scope, trigger, action, count });
		}
	}
	const deduped = [];
	const escalations = [];
	for (const item of byKey.values()) {
		const baseTier = item.scope === 'personal' ? 1 : item.scope === 'portable' ? 3 : 2;
		const tier = item.count >= 2 ? 4 : baseTier;
		const row = {
			...item,
			tier,
			target: TIER_TARGETS[tier],
			ownerReviewRequired: item.scope === 'portable' || tier === 3,
			autoEdit: false,
			escalateToGuard: tier === 4,
		};
		deduped.push(row);
		if (row.escalateToGuard) escalations.push(row);
	}
	return { deduped, duplicatesRemoved, escalations, autoEdits: 0, blocked, disabled: false };
}

function hasSymlinkAncestor(target) {
	const abs = path.resolve(target);
	const parsed = path.parse(abs);
	let cur = parsed.root;
	for (const part of abs.slice(parsed.root.length).split(/[\\/]+/).filter(Boolean)) {
		cur = path.join(cur, part);
		if (process.platform === 'darwin' && (cur === '/var' || cur === '/tmp' || cur === '/etc')) continue;
		const st = fs.lstatSync(cur, { throwIfNoEntry: false });
		if (!st) return false;
		if (st.isSymbolicLink()) return true;
	}
	return false;
}

function assertSafeRegularFile(file, maxBytes) {
	const st = fs.lstatSync(file);
	if (st.isSymbolicLink() || !st.isFile() || st.nlink !== 1) throw new Error('not a plain single-link regular file');
	if (st.size > maxBytes) throw new Error(`file exceeds ${maxBytes} byte cap`);
	let fd = null;
	try {
		fd = fs.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0));
		const fst = fs.fstatSync(fd);
		if (!fst.isFile() || fst.nlink !== 1 || fst.size > maxBytes || fst.dev !== st.dev || fst.ino !== st.ino) throw new Error('file changed or is not a plain regular file');
		const buf = Buffer.alloc(fst.size);
		let off = 0;
		while (off < fst.size) {
			const n = fs.readSync(fd, buf, off, fst.size - off, off);
			if (n <= 0) break;
			off += n;
		}
		return buf.subarray(0, off).toString('utf8');
	} finally {
		if (fd !== null) fs.closeSync(fd);
	}
}

export function emitShiftLeftShadow(dir, payload = {}) {
	try {
		if (!dir) return { ok: false, skipped: true };
		const memDir = path.join(path.resolve(dir), 'kit-memory');
		if (hasSymlinkAncestor(memDir)) return { ok: false, error: 'unsafe shadow path' };
		fs.mkdirSync(memDir, { recursive: true });
		if (hasSymlinkAncestor(memDir)) return { ok: false, error: 'unsafe shadow path' };
		const outPath = path.join(memDir, `${SHADOW_NAME}.jsonl`);
		if (fs.existsSync(outPath)) {
			const st = fs.lstatSync(outPath);
			if (st.isSymbolicLink() || !st.isFile() || st.nlink !== 1) return { ok: false, error: 'unsafe shadow path' };
		}
		const base = {
			shadow: SHADOW_NAME,
			at: new Date().toISOString(),
			ok: !payload.blocked,
			triggered: Boolean(payload.triggered),
			tier: Number(payload.tier || 0),
			rollbackLatchPath: null,
		};
		const rowSha256 = crypto.createHash('sha256').update(JSON.stringify(base)).digest('hex');
		const line = JSON.stringify({ ...base, rowSha256 });
		if (Buffer.byteLength(line, 'utf8') > 400 || !/^[\x20-\x7e]+$/.test(line)) {
			return { ok: false, error: 'shadow row exceeds ASCII/400B cap' };
		}
		fs.appendFileSync(outPath, `${line}\n`, { encoding: 'utf8', mode: 0o600 });
		return { ok: true, path: outPath };
	} catch (err) {
		return { ok: false, error: String((err && err.message) || err) };
	}
}

function main() {
	const args = process.argv.slice(2);
	const asJson = args.includes('--json');
	const checkAt = args.indexOf('--check');
	if (checkAt >= 0) {
		const res = checkShiftLeft(args[checkAt + 1] || '', { root: process.cwd() });
		console.log(asJson ? JSON.stringify(res) : `shift-left: triggered=${res.triggered} tier=${res.tier} blocked=${res.blocked}`);
		process.exitCode = res.ok ? 0 : 1;
		return;
	}
	const auditAt = args.indexOf('--audit');
	if (auditAt >= 0 && args[auditAt + 1]) {
		if (isShiftLeftDisabled(process.cwd())) {
			console.log(asJson ? JSON.stringify({ ok: true, disabled: true }) : 'shift-left audit: disabled');
			return;
		}
		let list;
		try {
			list = JSON.parse(assertSafeRegularFile(args[auditAt + 1], MAX_AUDIT_FILE_BYTES));
		} catch (err) {
			console.error(`shift-left audit refused: ${(err && err.message) || err}`);
			process.exitCode = 1;
			return;
		}
		const res = auditPreferences(list, { root: process.cwd() });
		console.log(asJson ? JSON.stringify(res) : `shift-left audit: ${res.deduped.length} unique, ${res.duplicatesRemoved} dupes, ${res.escalations.length} escalations, ${res.blocked} blocked`);
		return;
	}
	console.error('usage: node user/kit-tools/shift-left-check.mjs --check "<text>" | --audit <file.json> [--json]');
	process.exitCode = 2;
}

const real = (p) => { try { return fs.realpathSync.native(p); } catch { return path.resolve(p); } };
if (process.argv[1] && real(process.argv[1]) === real(fileURLToPath(import.meta.url))) main();
