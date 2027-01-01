// Shared utilities for user/kit-tools/*.mjs and *.cjs to avoid duplicate helper definitions.
// Compatible with both ESM import and Node 22 CJS require('./kit-tools-util-core.mjs').
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
let safeSpawnCache = null;
const getSafeSpawn = () => { if (!safeSpawnCache) safeSpawnCache = require('./safe-spawn.cjs'); return safeSpawnCache; };

export const SHADOW_SECRET_PATTERNS = [
	/sk-ant-[A-Za-z0-9_-]{20,}/g,
	/\bsk-(?:proj-|svcacct-)?[A-Za-z0-9_-]{32,}/g,
	/\b[rs]k_(?:live|test)_[A-Za-z0-9]{16,}/g,
	/\bwhsec_[A-Za-z0-9]{24,}/g,
	/\bgh[pousr]_[A-Za-z0-9]{30,}/g,
	/\bgithub_pat_[A-Za-z0-9_]{50,}/g,
	/\bxox[abposr]-[A-Za-z0-9-]{20,}/g,
	/\bAIza[A-Za-z0-9_-]{35}\b/g,
	/\bnpm_[A-Za-z0-9]{36}\b/g,
	/\bAKIA[0-9A-Z]{16}\b/g,
	/-----BEGIN [A-Z ]*PRIVATE KEY( BLOCK)?-----/g,
	/\bAccountKey=[A-Za-z0-9+/]{40,}={0,2}/g,
	/\bglpat-[A-Za-z0-9_-]{20,}/g,
	/\bhf_[A-Za-z0-9]{30,}/g,
	/\bSG\.[A-Za-z0-9_-]{20,}\.[A-Za-z0-9_-]{20,}/g,
	/\bGOCSPX-[A-Za-z0-9_-]{20,}/g,
	/\bxai-[A-Za-z0-9_-]{20,}/g,
	/\bya29\.[A-Za-z0-9_.-]{20,}/g,
	/(?<![A-Za-z0-9_/-])1\/\/[A-Za-z0-9_-]{20,}/g,
	/hooks\.slack\.com\/services\/T[A-Za-z0-9]+\/B[A-Za-z0-9]+\/[A-Za-z0-9]{20,}/g,
	/PuTTY-User-Key-File-\d+:/g,
	/\beyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/g,
	/\b[a-z][a-z0-9+.-]*:\/\/[^\s:/@]+:[^\s@/$<{]{6,}@[^\s/]+/gi,
	/\bauthorization\s*:\s*(?:bearer|basic|token)\s+[^\s"'$<{]{16,}/gi,
	/\bBearer\s+[A-Za-z0-9._~+/=-]{16,}/g,
	/(api[_-]?key|secret|token|password|bearer)["']?\s*[:=]\s*["'][^"'\s]{16,}["']/gi,
	/(api[_-]?key|secret|token|passw(?:or)?d|access[_-]?key)\w*\s*[:=]\s*(?![A-Za-z_]\w*(?:\.\w+)+\b)[A-Za-z0-9+/=_.~-]{16,}(?![^\s;,])/gi,
];

export function shadowRedact(val, max = 64, fallback = 'unknown') {
	let s = String(val == null ? '' : val);
	for (const re of SHADOW_SECRET_PATTERNS) {
		re.lastIndex = 0;
		s = s.replace(re, '[REDACTED]');
	}
	s = s.replace(/[^\x20-\x7e]/g, '?').trim().slice(0, max);
	return s || fallback;
}

export function ensurePlainShadowDir(dir) {
	const abs = path.resolve(dir);
	const parsed = path.parse(abs);
	const parts = abs.slice(parsed.root.length).split(/[\\/]+/).filter(Boolean);
	let cur = parsed.root;
	for (const part of parts) {
		cur = path.join(cur, part);
		if (process.platform === 'darwin' && (cur === '/var' || cur === '/tmp' || cur === '/etc')) continue;
		const st = fs.lstatSync(cur, { throwIfNoEntry: false });
		if (st) {
			if (st.isSymbolicLink() || !st.isDirectory()) return false;
		} else {
			try { fs.mkdirSync(cur, { mode: 0o700 }); } catch (e) { if (!e || e.code !== 'EEXIST') throw e; }
			const post = fs.lstatSync(cur);
			if (post.isSymbolicLink() || !post.isDirectory()) return false;
		}
	}
	return true;
}

export function resolveCommonDir(root) {
	if (typeof root !== 'string' || !root.trim()) return null;
	const r = getSafeSpawn().gitRead(root, ['rev-parse', '--git-common-dir'], { encoding: 'utf8' });
	if (r && r.status === 0 && typeof r.stdout === 'string' && r.stdout.trim()) {
		return path.resolve(root, r.stdout.trim());
	}
	const dotGit = path.join(root, '.git');
	try {
		return fs.statSync(dotGit).isDirectory() ? dotGit : null;
	} catch {
		return null;
	}
}

// macOS keeps /var, /tmp and /etc as the system's own links into /private.
const systemLink = (p) => process.platform === 'darwin' && ['/var', '/tmp', '/etc'].includes(p);

// Whether any existing part of a path is a link or a junction, a dangling one included. A part that cannot be read
// counts as one.
export function hasLink(p) {
	let cur = path.resolve(p);
	for (;;) {
		try {
			if (fs.lstatSync(cur).isSymbolicLink() && !systemLink(cur)) return true;
		} catch (e) {
			if (e.code !== 'ENOENT' && e.code !== 'ENOTDIR') return true;
		}
		const up = path.dirname(cur);
		if (up === cur) return false;
		cur = up;
	}
}

export function hasInversion(b) {
	if (!b || typeof b !== 'object' || !b.try1 || !b.try2) return true;
	const nums = [b.hostMs, b.totalMs, b.hostMarginMs, b.try1.outerMs, b.try1.innerMs, b.try2.outerMs, b.try2.innerMs];
	if (!nums.every((n) => typeof n === 'number' && Number.isFinite(n))) return true;
	if (b.hostMs <= 0 || b.totalMs <= 0 || b.hostMarginMs <= 0) return true;
	if (b.totalMs + b.hostMarginMs > b.hostMs) return true;
	if (b.try1.innerMs <= 0 || b.try2.innerMs <= 0) return true;
	if (b.try1.innerMs >= b.try1.outerMs || b.try2.innerMs >= b.try2.outerMs) return true;
	if (b.try2.innerMs > b.try1.innerMs || b.try2.outerMs > b.try1.outerMs) return true;
	if (b.try1.outerMs + b.try2.outerMs > b.totalMs) return true;
	return false;
}

// Plan paths normalize via POSIX rules and reject absolute or parent-escaping spellings, so one file cannot be locked twice.
export function fileKey(f) {
	if (typeof f !== 'string') throw new Error('invalid file path');
	const raw = f.trim().replace(/\\/g, '/');
	if (!raw || raw.startsWith('/') || /^[a-zA-Z]:/.test(raw)) throw new Error('invalid file path');
	const norm = path.posix.normalize(raw).replace(/\/+$/, '');
	if (!norm || norm === '.' || norm === '..' || norm.startsWith('../') || norm.startsWith('/')) {
		throw new Error('invalid file path');
	}
	return norm.toLowerCase();
}
