#!/usr/bin/env node
// The Visuals section (rule:outward-acts, rule:post-merge-check; K125, the owner 2026-11-17): a PR body or release note that
// says a number moved shows it, and leads with what it changes for a person. One command does the work a script can:
// it measures the tracked metrics on two commits (sizes from git, never a checkout), keeps what moved, derives the
// chain (tokens, then dollars and the share of the context window), draws the chart and writes the section into the
// body file. The thread writes one why line per row; nothing else. The same file checks a section, for the PR and
// release audits.
//
// Usage: node .claude/visuals.mjs <base> <head> [--config .kit/visuals.json] [--body <file>] [--level ###|##]
//        [--before "<heading line>"] [--fold] [--out docs/visuals/<branch>]
// The config (.kit/visuals.json):
//   { "threshold": 0.01, "price": { "perMTok": 4, "date": "YYYY-MM-DD" }, "window": 400000 | { "before", "after" },
//     "sessions": 1000,
//     "metrics": [{ "name", "paths": [...] (bytes at each commit) | "unit": "tokens" | "s", "before", "after",
//                   "source", "measuredAt": [<base>, <head>];
//                   "limit"; "impact": ["cost" | "time" | "room"]; "lead": true (the outcome sentence's metric);
//                   "per": "session" (default) | "request" | ...;
//                   "tokens": { "before", "after", "source", "measuredAt": [<base>, <head>] } }] }
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';
import safeSpawn from './safe-spawn.cjs';

// PR Body v4 visual uniqueness gate (from 2.3.0): code-constant shadow/observe mode until soak graduation.
export const PR_BODY_V4_GATE_MODE = 'shadow';

function semverAtLeast(ver, floor) {
	const p = String(ver || '').replace(/^v/, '').split('.').map(Number);
	if (p.length !== 3 || p.some((n) => !Number.isInteger(n) || n < 0)) return false;
	return p[0] > floor[0] || (p[0] === floor[0] && (p[1] > floor[1] || (p[1] === floor[1] && p[2] >= floor[2])));
}

const escRe = (s) => String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

export function isReadmeVisualPath(relPath) {
	const norm = String(relPath || '').replace(/\\/g, '/').replace(/^\/+/, '');
	const base = path.posix.basename(norm);
	return /^readme-.*\.(?:svg|png)$/i.test(base);
}

export function isReleaseVisualPath(relPath, version) {
	const ver = String(version || '').replace(/^v/, '');
	if (!/^\d+\.\d+\.\d+$/.test(ver)) return false;
	const norm = String(relPath || '').replace(/\\/g, '/').replace(/^\/+/, '');
	const under = norm.startsWith('docs/visuals/') ? norm.slice('docs/visuals/'.length) : norm;
	if (!under || under.includes('..') || isReadmeVisualPath(under)) return false;
	return new RegExp(`^v${escRe(ver)}(?:-|/)[^/].*\\.(?:svg|png)$`, 'i').test(under);
}

const sha256Buf = (buf) => crypto.createHash('sha256').update(buf).digest('hex');

function extractVisualRelFromUrl(url) {
	const m = /^https:\/\/github\.com\/[\w.-]+\/[\w.-]+\/raw\/[0-9a-f]{40}\/(docs\/visuals\/(?:[\w-][\w.-]*\/)*[\w-][\w.-]*\.(?:png|svg))$/i.exec(String(url || '').trim());
	return m ? m[1] : null;
}

/**
 * L1.1 release visual uniqueness checks (>= 2.3.0):
 * - ban readme-*.{svg,png}
 * - require docs/visuals/v<ver>{-,/}*.{svg,png}
 * - ban reuse of prior visuals (excluding self docs/builds/<ver>.json) by path and SHA-256
 * - require every visual to appear in base..HEAD diff (fail closed in CI when diff is unavailable)
 */
export function visualUniquenessFaults({ visualPaths = [], version, root = null, base = null, env = process.env } = {}) {
	const ver = String(version || '').replace(/^v/, '');
	if (!semverAtLeast(ver, [2, 3, 0])) return [];
	const faults = [];
	const normPaths = visualPaths.map((p) => {
		const fromUrl = extractVisualRelFromUrl(p);
		const raw = fromUrl || String(p || '').replace(/\\/g, '/').replace(/^\.\//, '');
		return raw.startsWith('docs/visuals/') ? raw : `docs/visuals/${raw.replace(/^\/+/, '')}`;
	});
	const inCi = env.CI === '1' || env.CI === 'true' || env.GITHUB_ACTIONS === 'true';

	for (const rel of normPaths) {
		if (isReadmeVisualPath(rel)) faults.push(`Visuals: ${rel} is a readme-* asset; release visuals must be fresh v${ver} files`);
		else if (!isReleaseVisualPath(rel, ver)) faults.push(`Visuals: ${rel} does not match docs/visuals/v${ver}{-,/}*.{svg,png}`);
	}

	if (!root) {
		if (inCi && !base) faults.push('Visuals: PR_BASE is missing in CI, so base..HEAD visual diff cannot be verified');
		return faults;
	}

	// Collect prior visual paths from other build records (excluding self <ver>.json).
	const priorPaths = new Set();
	const buildsDir = path.join(root, 'docs', 'builds');
	try {
		for (const f of fs.readdirSync(buildsDir)) {
			if (!f.endsWith('.json') || f === `${ver}.json` || f.endsWith('.closeout.json') || f.endsWith('.cutover.json')) continue;
			try {
				const rec = JSON.parse(fs.readFileSync(path.join(buildsDir, f), 'utf8'));
				for (const v of (rec && rec.card && Array.isArray(rec.card.visuals) ? rec.card.visuals : [])) {
					const rel = extractVisualRelFromUrl(v && v.src);
					if (rel) priorPaths.add(rel.toLowerCase());
				}
				if (rec && rec.visuals && typeof rec.visuals.body === 'string') {
					for (const m of rec.visuals.body.matchAll(/docs\/visuals\/(?:[\w-][\w.-]*\/)*[\w-][\w.-]*\.(?:png|svg)/gi)) {
						priorPaths.add(m[0].toLowerCase());
					}
				}
			} catch { /* skip unreadable prior record */ }
		}
	} catch { /* no docs/builds */ }

	// Collect SHA-256 digests of prior visuals and readme-* visuals on disk or at base.
	const priorHashes = new Map();
	const addHash = (rel, buf) => {
		if (!buf) return;
		const h = sha256Buf(buf);
		if (!priorHashes.has(h)) priorHashes.set(h, rel);
	};
	const visDir = path.join(root, 'docs', 'visuals');
	const walkVis = (dir) => {
		let entries = [];
		try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
		for (const e of entries) {
			const full = path.join(dir, e.name);
			if (e.isDirectory()) { walkVis(full); continue; }
			if (!/\.(?:svg|png)$/i.test(e.name)) continue;
			const rel = path.relative(root, full).split(path.sep).join('/');
			const isOwnCurrent = normPaths.some((np) => np.toLowerCase() === rel.toLowerCase());
			if (!isOwnCurrent && (isReadmeVisualPath(rel) || priorPaths.has(rel.toLowerCase()) || !isReleaseVisualPath(rel, ver))) {
				try { addHash(rel, fs.readFileSync(full)); } catch { /* skip */ }
			}
		}
	};
	walkVis(visDir);

	// Check base..HEAD diff when base is given (or fail closed in CI if base is missing).
	let diffChanged = null;
	if (base) {
		const diff = safeSpawn.gitRead(root, ['--no-replace-objects', 'diff', '--name-only', '-z', '--diff-filter=AM', '--end-of-options', `${base}..HEAD`, '--', 'docs/visuals'], { encoding: 'utf8' });
		if (diff.status !== 0) {
			faults.push(`Visuals: git diff ${base}..HEAD failed, so fresh visual diff cannot be verified`);
		} else {
			diffChanged = new Set(diff.stdout.split('\0').filter(Boolean).map((p) => p.toLowerCase()));
		}
		// Also hash visuals present at base commit so deleted/moved prior visuals cannot be re-added verbatim.
		const lsBase = safeSpawn.gitRead(root, ['--no-replace-objects', 'ls-tree', '-r', '--name-only', '-z', base, '--', 'docs/visuals'], { encoding: 'utf8' });
		if (lsBase.status === 0) {
			for (const bf of lsBase.stdout.split('\0').filter((p) => /\.(?:svg|png)$/i.test(p))) {
				priorPaths.add(bf.toLowerCase());
				const blob = safeSpawn.gitRead(root, ['--no-replace-objects', 'show', '--end-of-options', `${base}:${bf}`], { encoding: null });
				if (blob.status === 0 && Buffer.isBuffer(blob.stdout)) addHash(bf, blob.stdout);
			}
		}
	} else if (inCi) {
		faults.push('Visuals: PR_BASE is missing in CI, so base..HEAD visual diff cannot be verified');
	}

	for (const rel of normPaths) {
		if (priorPaths.has(rel.toLowerCase())) {
			faults.push(`Visuals: ${rel} reuses a prior visual path`);
		}
		if (diffChanged !== null && !diffChanged.has(rel.toLowerCase())) {
			faults.push(`Visuals: ${rel} is not added or modified in base..HEAD diff`);
		}
		let buf = null;
		const full = path.join(root, rel);
		try { if (fs.existsSync(full)) buf = fs.readFileSync(full); } catch { /* fallback to HEAD */ }
		if (!buf) {
			const blob = safeSpawn.gitRead(root, ['--no-replace-objects', 'show', '--end-of-options', `HEAD:${rel}`], { encoding: null });
			if (blob.status === 0 && Buffer.isBuffer(blob.stdout)) buf = blob.stdout;
		}
		if (buf) {
			const h = sha256Buf(buf);
			if (priorHashes.has(h)) {
				faults.push(`Visuals: ${rel} duplicates prior visual ${priorHashes.get(h)} by SHA-256`);
			}
		}
	}
	return faults;
}

// L1.5 bespoke visuals (from 2.4.1; 2.4.0 and earlier are grandfathered): a release shows 2 to 6 pictures, each drawn for
// its change. Two pictures of one layout, a layout an earlier release used, and the lazy 3-box template (the same tiles
// with new words) are refused. Layouts compare on a canonical skeleton: text, title and desc dropped, every shape
// quantized to 8 px, and the whole drawing moved to its own origin, so re-wording or shifting a copy changes nothing.
// No environment variable or file switches this off; the owner reverts the change.
export const BESPOKE_FROM = [2, 4, 1];
export const BESPOKE_MIN = 2;
export const BESPOKE_MAX = 6;
export const SKELETON_JACCARD_MAX = 0.85;
const QUANT = 8;
const CONNECTOR_TAGS = new Set(['path', 'line', 'circle', 'ellipse', 'polyline', 'polygon']);

const attrOf = (tag, name) => {
	const m = new RegExp(`(?:^|\\s)${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)')`, 'i').exec(tag);
	return m ? (m[1] ?? m[2]) : null;
};
const numOf = (tag, name, dflt = null) => {
	const v = attrOf(tag, name);
	if (v === null) return dflt;
	return /^\s*-?\d+(?:\.\d+)?(?:px)?\s*$/.test(v) ? parseFloat(v) : NaN;
};

// The shapes of one SVG with no words: rects and connectors, each in its own numbers; the background rect is left out.
function svgShapes(svgText) {
	let src = String(svgText || '');
	for (let prev = ''; prev !== src; ) { prev = src; src = src.replace(/<!--[\s\S]*?-->/g, ''); }
	src = src.replace(/<(title|desc|text|defs|style|metadata)\b[\s\S]*?<\/\1\s*>/gi, ' ');
	const root = /<svg\b[^>]*>/i.exec(src);
	let cw = root ? numOf(root[0], 'width', NaN) : NaN;
	let ch = root ? numOf(root[0], 'height', NaN) : NaN;
	const vb = root && attrOf(root[0], 'viewBox');
	if (vb) { const p = vb.trim().split(/[\s,]+/).map(Number); if (p.length === 4 && p.every(Number.isFinite)) { cw = p[2]; ch = p[3]; } }
	const rects = [];
	const connectors = [];
	for (const m of src.matchAll(/<(rect|circle|ellipse|line|path|polyline|polygon)\b[^>]*>/gi)) {
		const tag = m[0];
		const kind = m[1].toLowerCase();
		if (kind === 'rect') {
			const [x, y, w, h] = [numOf(tag, 'x', 0), numOf(tag, 'y', 0), numOf(tag, 'width'), numOf(tag, 'height')];
			if (![x, y, w, h].every(Number.isFinite) || w <= 0 || h <= 0) continue;
			if (Number.isFinite(cw) && Number.isFinite(ch) && w >= cw * 0.9 && h >= ch * 0.9) continue;
			rects.push({ x, y, w, h });
		} else if (kind === 'circle' || kind === 'ellipse') {
			const [cx, cy] = [numOf(tag, 'cx', 0), numOf(tag, 'cy', 0)];
			const [rx, ry] = kind === 'circle' ? [numOf(tag, 'r'), numOf(tag, 'r')] : [numOf(tag, 'rx'), numOf(tag, 'ry')];
			if ([cx, cy, rx, ry].every(Number.isFinite) && rx > 0 && ry > 0) connectors.push({ kind, x: cx - rx, y: cy - ry, w: rx * 2, h: ry * 2, sig: '' });
		} else if (kind === 'line') {
			const [x1, y1, x2, y2] = ['x1', 'y1', 'x2', 'y2'].map((n) => numOf(tag, n, 0));
			const [w, h] = [Math.abs(x2 - x1), Math.abs(y2 - y1)];
			if ([x1, y1, x2, y2].every(Number.isFinite) && (w > 0 || h > 0)) connectors.push({ kind, x: Math.min(x1, x2), y: Math.min(y1, y2), w, h, sig: '' });
		} else {
			const d = attrOf(tag, kind === 'path' ? 'd' : 'points') || '';
			const nums = (d.match(/-?\d+(?:\.\d+)?/g) || []).map(Number);
			const xs = nums.filter((_, i) => i % 2 === 0);
			const ys = nums.filter((_, i) => i % 2 === 1);
			if (!xs.length || !ys.length) continue;
			const [w, h] = [Math.max(...xs) - Math.min(...xs), Math.max(...ys) - Math.min(...ys)];
			if (w <= 0 && h <= 0) continue;
			const letters = kind === 'path' ? (d.match(/[a-zA-Z]/g) || []).join('') : '';
			connectors.push({ kind, x: Math.min(...xs), y: Math.min(...ys), w, h, sig: letters });
		}
	}
	return { rects, connectors };
}

/**
 * The canonical skeleton of one SVG: a set of tokens, one per shape, in 8 px steps and relative to the drawing's own
 * top-left corner. Words, titles and descriptions are not in it, and moving the whole drawing does not change it.
 *
 * Args:
 *     svgText: the SVG source
 *
 * Returns:
 *     Set of shape tokens (empty when nothing could be read)
 */
export function svgSkeleton(svgText) {
	const { rects, connectors } = svgShapes(svgText);
	const all = [...rects.map((r) => ({ ...r, kind: 'rect', sig: '' })), ...connectors];
	const out = new Set();
	if (!all.length) return out;
	const ox = Math.min(...all.map((s) => s.x));
	const oy = Math.min(...all.map((s) => s.y));
	const q = (v) => Math.round(v / QUANT);
	for (const s of all) out.add(`${s.kind}:${s.sig}:${q(s.x - ox)}:${q(s.y - oy)}:${q(s.w)}:${q(s.h)}`);
	return out;
}

/**
 * How alike two drawings are: shared skeleton tokens over all tokens (1 is the same layout). A drawing too small to
 * have a layout (under 3 shapes) is never alike another.
 *
 * Args:
 *     a: SVG source or a skeleton Set
 *     b: SVG source or a skeleton Set
 *
 * Returns:
 *     A number from 0 to 1
 */
export function skeletonJaccard(a, b) {
	const [sa, sb] = [a, b].map((x) => (x instanceof Set ? x : svgSkeleton(x)));
	if (sa.size < 3 || sb.size < 3) return 0;
	let both = 0;
	for (const t of sa) if (sb.has(t)) both++;
	return both / (sa.size + sb.size - both);
}

/**
 * The lazy box grid: 3 or more boxes of one size and no connector, so the picture is a template with new words. A
 * bar chart (bars differ in size), a flow (boxes joined by arrows or lines) and a strip of KPI tiles over a drawn chart
 * (2 or more data bars of different sizes besides the tiles) are not.
 *
 * Args:
 *     svgText: the SVG source
 *
 * Returns:
 *     null when the picture is drawn; else the reason it is refused
 */
export function lazyBoxGridFault(svgText) {
	const { rects, connectors } = svgShapes(svgText);
	if (connectors.length) return null;
	const q = (v) => Math.round(v / QUANT);
	const boxes = rects.filter((r) => r.w >= 48 && r.h >= 32);
	const groups = new Map();
	for (const b of boxes) { const k = `${q(b.w)}x${q(b.h)}`; groups.set(k, (groups.get(k) || []).concat(b)); }
	const [key, tiles] = [...groups].sort((x, y) => y[1].length - x[1].length)[0] || [null, []];
	if (tiles.length < 3) return null;
	if (new Set(boxes.map((b) => q(b.w))).size > 2) return null;
	// Data bars: rects that are neither a tile nor a thin accent strip, in 2 or more different sizes.
	const bars = rects.filter((r) => `${q(r.w)}x${q(r.h)}` !== key && r.w > QUANT && r.h > QUANT);
	if (new Set(bars.map((r) => `${q(r.w)}x${q(r.h)}`)).size >= 2) return null;
	return `${tiles.length} equal boxes (${key.replace('x', ' by ')} steps of ${QUANT} px) and no connector: a 3-box template, not a picture drawn for this change`;
}

const SVG_MAX_BYTES = 512 * 1024;
const SVG_ACTIVE_RE = /<(?:script|foreignObject)\b|<[^>]+\s+on[a-z]+\s*=/i;
const SVG_USE_RE = /<use\b/i;
const SVG_NON_ASCII_RE = /[^\x09\x0a\x0d\x20-\x7e]/;

const visualRel = (p) => {
	const trimmed = String(p || '').trim();
	const m = /^https:\/\/github\.com\/[\w.-]+\/[\w.-]+\/raw\/[0-9a-f]{40}\/(docs\/visuals\/.+)$/i.exec(trimmed);
	const raw = (m ? m[1] : trimmed).replace(/\\/g, '/').replace(/^\.\//, '');
	const rel = raw.startsWith('docs/visuals/') ? raw : `docs/visuals/${raw.replace(/^\/+/, '')}`;
	if (!rel || rel.includes('..') || rel.includes('\0') || /^\/|[A-Za-z]:/.test(rel)) return null;
	return rel;
};

const foldPath = (p) => (process.platform === 'win32' || process.platform === 'darwin' ? p.toLowerCase() : p);
const isInsideDir = (child, parent) => {
	const c = foldPath(path.resolve(child));
	const p = foldPath(path.resolve(parent));
	const sep = p.endsWith(path.sep) ? p : p + path.sep;
	return c === p || c.startsWith(sep);
};

function readSafeSvg(root, rel) {
	const rootReal = (() => { try { return fs.realpathSync.native(root); } catch { return path.resolve(root); } })();
	const visDir = path.resolve(rootReal, 'docs', 'visuals');
	const full = path.resolve(rootReal, rel);
	if (!isInsideDir(full, visDir)) return { error: 'escapes docs/visuals' };
	const relParts = path.relative(rootReal, full).split(path.sep).filter(Boolean);
	let cur = rootReal;
	let missing = false;
	for (let i = 0; i < relParts.length; i++) {
		cur = path.join(cur, relParts[i]);
		let st;
		try { st = fs.lstatSync(cur); } catch (e) {
			if (e && e.code === 'ENOENT') { missing = true; break; }
			return { error: `cannot be stat'd (${e.code || e.message})` };
		}
		if (st.isSymbolicLink()) return { error: 'is or traverses a symlink' };
		if (i < relParts.length - 1) {
			if (!st.isDirectory()) return { error: 'parent is not a directory' };
		} else {
			if (!st.isFile()) return { error: 'is not a regular file' };
			if (st.size > SVG_MAX_BYTES) return { error: `exceeds ${SVG_MAX_BYTES} bytes` };
		}
	}
	if (!missing) {
		try {
			const visReal = fs.realpathSync.native(visDir);
			const fullReal = fs.realpathSync.native(full);
			if (!isInsideDir(fullReal, visReal)) return { error: 'realpath escapes docs/visuals' };
			const buf = fs.readFileSync(fullReal);
			if (buf.length > SVG_MAX_BYTES) return { error: `exceeds ${SVG_MAX_BYTES} bytes` };
			return { text: buf.toString('utf8') };
		} catch (e) {
			return { error: `cannot be read (${e.code || e.message})` };
		}
	}
	const blob = safeSpawn.gitRead(root, ['--no-replace-objects', 'show', '--end-of-options', `HEAD:${rel}`], { encoding: null, maxBuffer: SVG_MAX_BYTES + 4096 });
	if (blob.status === 0 && Buffer.isBuffer(blob.stdout)) {
		if (blob.stdout.length > SVG_MAX_BYTES) return { error: `at HEAD exceeds ${SVG_MAX_BYTES} bytes` };
		return { text: blob.stdout.toString('utf8') };
	}
	return { error: 'is unreadable (not found on disk or at HEAD)' };
}

/**
 * L1.5: 2 to 6 pictures, each drawn for this release (from 2.4.1). Counts every pinned picture; reads the SVG ones.
 *
 * Args:
 *     visualPaths: the pinned pictures, as paths under docs/visuals or their raw URLs
 *     version: the release version; 2.4.0 and earlier return no fault
 *     root: the repo folder the SVGs and the prior release layouts are read from (null: none read)
 *     svgs: SVG sources by path, used before root (tests, or a body whose files are not checked out)
 *     priorSvgs: prior release SVG sources by path, used besides the ones read from root
 *
 * Returns:
 *     Faults, each starting "Visuals: L1.5"
 */
export function bespokeVisualFaults({ visualPaths = [], version, root = null, svgs = {}, priorSvgs = {} } = {}) {
	const ver = String(version || '').replace(/^v/, '');
	if (!semverAtLeast(ver, BESPOKE_FROM)) return [];
	const faults = [];
	const seen = new Set();
	const rels = [];
	for (const p of visualPaths) {
		const rel = visualRel(p);
		if (!rel) {
			faults.push(`Visuals: L1.5 invalid visual path ${String(p)}`);
			continue;
		}
		const key = rel.toLowerCase();
		if (seen.has(key)) {
			faults.push(`Visuals: L1.5 duplicate visual path ${rel}`);
			continue;
		}
		seen.add(key);
		rels.push(rel);
	}
	if (rels.length < BESPOKE_MIN) faults.push(`Visuals: L1.5 at least ${BESPOKE_MIN} pictures drawn for this release (${rels.length} pinned): a walkthrough and a before and after`);
	if (rels.length > BESPOKE_MAX) faults.push(`Visuals: L1.5 ${rels.length} pictures, over ${BESPOKE_MAX}`);
	const own = [];
	for (const rel of rels) {
		if (!/\.svg$/i.test(rel)) continue;
		if (typeof svgs[rel] === 'string') {
			if (Buffer.byteLength(svgs[rel], 'utf8') > SVG_MAX_BYTES) {
				faults.push(`Visuals: L1.5 ${rel} exceeds ${SVG_MAX_BYTES} bytes`);
			} else {
				own.push({ rel, text: svgs[rel] });
			}
		} else if (root) {
			const res = readSafeSvg(root, rel);
			if (res.error) faults.push(`Visuals: L1.5 ${rel} ${res.error}`);
			else own.push({ rel, text: res.text });
		}
	}
	for (const s of own) {
		if (SVG_NON_ASCII_RE.test(s.text)) faults.push(`Visuals: L1.5 ${s.rel} contains non-ASCII or control characters`);
		if (SVG_ACTIVE_RE.test(s.text)) faults.push(`Visuals: L1.5 ${s.rel} contains active content (<script>, <foreignObject>, or on* handler)`);
		if (SVG_USE_RE.test(s.text)) faults.push(`Visuals: L1.5 ${s.rel} uses <use> element (draw shapes inline)`);
		if (svgSkeleton(s.text).size === 0) faults.push(`Visuals: L1.5 ${s.rel} has an empty shape skeleton (no drawable shapes)`);
		const lazy = lazyBoxGridFault(s.text);
		if (lazy) faults.push(`Visuals: L1.5 ${s.rel} is ${lazy}`);
	}
	for (let i = 0; i < own.length; i++) for (let j = i + 1; j < own.length; j++) {
		const j2 = skeletonJaccard(own[i].text, own[j].text);
		if (j2 >= SKELETON_JACCARD_MAX) faults.push(`Visuals: L1.5 ${own[i].rel} and ${own[j].rel} are the same layout (skeleton ${j2.toFixed(3)} >= ${SKELETON_JACCARD_MAX})`);
	}
	const prior = new Map(Object.entries(priorSvgs));
	if (root) {
		const walk = (dir) => {
			let entries = [];
			try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
			for (const e of entries) {
				if (e.isSymbolicLink()) continue;
				const full = path.join(dir, e.name);
				if (e.isDirectory()) { walk(full); continue; }
				if (!/\.svg$/i.test(e.name)) continue;
				const rel = path.relative(root, full).split(path.sep).join('/');
				if (rels.some((r) => r.toLowerCase() === rel.toLowerCase()) || prior.has(rel)) continue;
				try {
					const st = fs.lstatSync(full);
					if (st.isSymbolicLink() || !st.isFile() || st.size > SVG_MAX_BYTES) continue;
					prior.set(rel, fs.readFileSync(full, 'utf8'));
				} catch { /* skip */ }
			}
		};
		walk(path.join(root, 'docs', 'visuals'));
	}
	for (const s of own) for (const [rel, text] of prior) {
		const j2 = skeletonJaccard(s.text, text);
		if (j2 >= SKELETON_JACCARD_MAX) { faults.push(`Visuals: L1.5 ${s.rel} repeats the layout of ${rel} (skeleton ${j2.toFixed(3)} >= ${SKELETON_JACCARD_MAX})`); break; }
	}
	return faults;
}

export const IMPACTS = ['cost', 'time', 'room'];
const MAX_ROWS = 6;
const MAX_SCREENS = 6;
const BAR = 40;
const MAX_PROSE_WORDS = 400;
export const HEADER = '| Metric | Before | After | Change | Limit | Source |';
const UNIT_WORD = { B: 'bytes', '': 'tokens', $: 'dollars', s: 'seconds', '%': 'percent of the window' };
// The image line the writer makes, and the only one a section may hold (the 1.42.0 Visuals sweep): this repo's own
// raw file at a full commit, under docs/visuals/, with no "..", alt text naming the numbers.
export const CHART_LINE = /^!\[Chart: ([^\]\n]*)\]\((https:\/\/github\.com\/([\w.-]+)\/([\w.-]+)\/raw\/[0-9a-f]{40}\/docs\/visuals\/((?:[\w-][\w.-]*\/)*[\w-][\w.-]*\.(?:png|svg)))\)$/;
// A UI change shows itself as a pair of screenshots, pinned and placed the way the chart is.
export const SHOT_LINE = /^!\[(Before|After): [^\]\n]*\]\(https:\/\/github\.com\/([\w.-]+)\/([\w.-]+)\/raw\/[0-9a-f]{40}\/docs\/visuals\/(?:[\w-][\w.-]*\/)*[\w-][\w.-]*\.png\)$/;
// A UI or feature change shown on its own (EVT-0238, 1.58.0): one screenshot of this repo's pinned file under
// docs/visuals/, labelled Screenshot and led by the id of the record item it shows ("T1: ..."). It needs no paired Before
// image and no metrics table: the section is then a sentence and its pictures, and holds no number it cannot show.
export const SCREEN_LINE = /^!\[Screenshot: ([^\]\n]+)\]\(https:\/\/github\.com\/([\w.-]+)\/([\w.-]+)\/raw\/[0-9a-f]{40}\/docs\/visuals\/(?:[\w-][\w.-]*\/)*[\w-][\w.-]*\.png\)$/;
// What must never reach public text: a home folder, an email, a token.
export const PRIVATE = /[A-Za-z]:[\\/]+Users[\\/]|\/Users\/[^/\s]+|\/home\/[^/\s]+|[\w.+-]+@[\w-]+\.[\w.-]+|\b(ghp|gho|ghs|github_pat|sk|xox[abp])[-_][A-Za-z0-9_-]{10,}/;

const plural = (per) => (per === 'session' ? 'sessions' : `${per}s`);
// The owner's outcome rule (DESIGN 0a): every metric names the outcome it drives, so a size never appears alone. A
// token count is measured (a session's context report, the free counting call); bytes divided by a ratio were 30%
// low. A typed number names the two commits it was measured at, so a later PR cannot repeat this one's saving.
export function configFaults(cfg) {
	const out = [];
	const metrics = Array.isArray(cfg && cfg.metrics) ? cfg.metrics : [];
	if (!metrics.length) out.push('no metrics: list what the project tracks');
	const strings = [];
	JSON.stringify(cfg || {}, (k, v) => { if (typeof v === 'string') strings.push(v); return v; });
	const leak = strings.find((s) => PRIVATE.test(s));
	if (leak) out.push(`a config value holds a home folder, an email or a token, which would go into public text: "${leak.slice(0, 40)}"`);
	if (cfg && cfg.sessions !== undefined && !(Number.isInteger(cfg.sessions) && cfg.sessions > 0)) out.push('sessions is not a whole number above 0');
	const win = cfg && cfg.window;
	const winOk = win > 0 || (win && win.before > 0 && win.after > 0);
	if (metrics.filter((m) => m.lead).length > 1) out.push('more than one metric is marked lead');
	const typed = (x, n, what) => {
		if (typeof x.before !== 'number' || typeof x.after !== 'number' || !x.source) out.push(`${n}: ${what} needs a measured before, after and source`);
		if (!Array.isArray(x.measuredAt) || x.measuredAt.length !== 2 || !x.measuredAt.every((s) => typeof s === 'string' && /^[0-9a-f]{7,40}$/.test(s))) out.push(`${n}: ${what} names no measuredAt: [<base commit>, <head commit>] it was measured at`);
	};
	for (const m of metrics) {
		const n = m.name || '(unnamed)';
		if (!m.name) out.push('a metric has no name');
		if (m.paths && m.unit !== undefined) out.push(`${n}: a paths metric is bytes; set no unit`);
		if (!m.paths) {
			if (!['tokens', 's'].includes(m.unit)) out.push(`${n}: a typed metric is "tokens" or "s" (seconds)`);
			typed(m, n, 'a typed metric');
		}
		if (m.limit !== undefined && !(typeof m.limit === 'number' && m.limit > 0)) out.push(`${n}: limit is not a number above 0`);
		const impact = Array.isArray(m.impact) ? m.impact : [];
		if (!impact.length) { out.push(`${n}: names no impact (cost, time or room): a size never appears alone`); continue; }
		for (const i of impact) if (!IMPACTS.includes(i)) out.push(`${n}: impact "${i}" is not cost, time or room`);
		const hasTokens = m.unit === 'tokens' || (m.paths && m.tokens);
		if (m.paths && m.tokens) typed(m.tokens, n, 'tokens');
		for (const i of ['cost', 'room']) if (impact.includes(i) && !hasTokens) out.push(`${n}: ${i} needs measured tokens (tokens: { before, after, source, measuredAt }); bytes are never divided into tokens`);
		if (impact.includes('cost') && !(cfg.price && cfg.price.perMTok > 0 && cfg.price.date)) out.push(`${n}: cost needs a price ({ perMTok, date })`);
		if (impact.includes('room') && !winOk) out.push(`${n}: room needs the context window in tokens (a number, or { before, after } when it changed)`);
		if (impact.includes('room') && (m.per ?? 'session') !== 'session') out.push(`${n}: room is the share of the window used at a session's start; a metric per ${m.per} has none`);
		if (impact.includes('time') && m.unit !== 's') out.push(`${n}: time needs a measured wait in seconds (unit "s")`);
	}
	return out;
}

// Numbers as the table writes them, and read back the same way.
const num = (v, unit) => (unit === '$' ? '$' + v.toFixed(2) : unit === '%' ? v.toFixed(2) + '%' : v.toLocaleString('en-US'));
export const fmt = (v, unit) => num(v, unit) + (unit === 'B' || unit === 's' ? ' ' + unit : '');
export function parseValue(s) {
	const t = String(s).trim();
	const m = /^(\$)?(-?[\d,]+(?:\.\d+)?)(%| B| s)?$/.exec(t);
	if (!m) return null;
	return { v: Number(m[2].replace(/,/g, '')), unit: m[1] ? '$' : (m[3] || '').trim() };
}
// Half away from zero, on the decimal the table shows (0.325 points is 0.33, as a reader rounds it).
const round = (x, places) => Math.sign(x) * Math.round(Math.abs(x) * 10 ** places + 1e-9) / 10 ** places;
export function changeText(before, after, unit) {
	const d = after - before;
	const sign = d > 0 ? '+' : d < 0 ? '-' : '';
	if (unit === '%') return `${sign}${Math.abs(round(d, 2)).toFixed(2)} points`;
	const v = unit === '$' ? `${sign}$${Math.abs(round(d, 2)).toFixed(2)}` : `${sign}${Math.abs(d).toLocaleString('en-US')}${unit === 'B' || unit === 's' ? ' ' + unit : ''}`;
	return before ? `${v} (${d > 0 ? '+' : ''}${round(d / before * 100, 1).toFixed(1)}%)` : v;
}

// The headline row as text bars: the same everywhere the text goes (web, gh, email, terminal); | marks the limit.
export function textChart(r) {
	const max = Math.max(r.before, r.after, r.limit || 0);
	const at = r.limit ? Math.min(BAR - 1, Math.round(r.limit / max * BAR)) : -1;
	const bar = (v) => { const n = Math.round(v / max * BAR); let s = ''; for (let i = 0; i < BAR; i++) s += i === at ? '|' : i < n ? '#' : ' '; return s; };
	const title = `${r.metric}, ${UNIT_WORD[r.unit] ?? r.unit}${r.limit ? ` (| = limit ${r.limit.toLocaleString('en-US')})` : ''}`;
	return [title, `before  ${bar(r.before)}  ${num(r.before, r.unit)}`, `after   ${bar(r.after)}  ${num(r.after, r.unit)}`].join('\n');
}

// The rows: each moved metric, then its chain. A derived row names only the rows above it.
export function buildRows(cfg, sizes, revs) {
	const inside = (p, q) => p === q || p.startsWith(q.endsWith('/') ? q : q + '/');
	const sum = (map, paths) => [...map].filter(([p]) => paths.some((q) => inside(p, q))).reduce((a, [, n]) => a + n, 0);
	const threshold = cfg.threshold ?? 0.01;
	const sessions = cfg.sessions ?? 1000;
	const all = cfg.metrics.map((m) => (m.paths
		? { ...m, before: sum(sizes[0], m.paths), after: sum(sizes[1], m.paths), unit: 'B', source: `measured: bytes at ${revs[0]} and ${revs[1]}` }
		: { ...m, unit: m.unit === 'tokens' ? '' : m.unit, source: `measured: ${m.source}` }));
	// A move under the threshold is left out, but never a new file or a limit crossed (the 1.42.0 Visuals sweep).
	const crossed = (m) => m.limit && (m.before > m.limit) !== (m.after > m.limit);
	const moved = all.filter((m) => (m.before === 0 ? m.after > 0 : Math.abs(m.after - m.before) / m.before >= threshold) || crossed(m));
	const win = typeof cfg.window === 'object' && cfg.window ? cfg.window : { before: cfg.window, after: cfg.window };
	const rows = [];
	const outcomes = [];
	for (const m of moved) {
		const per = m.per ?? 'session';
		rows.push({ metric: m.name, before: m.before, after: m.after, unit: m.unit, limit: m.limit ?? null, source: m.source, why: null });
		const t = m.unit === '' ? { before: m.before, after: m.after } : m.tokens;
		const parts = [];
		const dir = Math.sign((t || m).after - (t || m).before);
		if (t && m.paths) {
			rows.push({ metric: `${m.name}: tokens ${per === 'session' ? 'read at each session start' : `per ${per}`}`, before: t.before, after: t.after, unit: '', limit: null, source: `measured: ${t.source}`, why: `follows from the ${m.name} size.` });
		}
		// A file's tokens are its share of the start, named as such: the whole start-up load can move less than one file.
		if (t) {
			const d = t.after - t.before;
			const n = `${Math.abs(d).toLocaleString('en-US')} ${d < 0 ? 'fewer' : 'more'} tokens`;
			parts.push(m.paths ? (per === 'session' ? `${m.name} loads ${n} at each session start` : `${m.name} uses ${n} per ${per}`)
				: per === 'session' ? `Every session starts with ${n}` : `Each ${per} uses ${n}`);
		}
		if (m.unit === 's') { const d = m.after - m.before; parts.push(`${m.name} takes ${Math.abs(d).toLocaleString('en-US')} s ${d < 0 ? 'less' : 'more'}`); }
		if (m.impact.includes('cost')) {
			const usd = (n) => round(n * sessions * cfg.price.perMTok / 1e6, 2);
			const r = { metric: `${m.name}: cost per ${sessions.toLocaleString('en-US')} ${plural(per)}`, before: usd(t.before), after: usd(t.after), unit: '$', limit: null,
				source: `derived: tokens x $${cfg.price.perMTok} per million input tokens, uncached (${cfg.price.date})`, why: 'follows from tokens at the uncached input price; cached reads cost less.' };
			rows.push(r);
			const d = round(r.after - r.before, 2);
			parts.push(`about $${Math.abs(d).toFixed(2)} ${d < 0 ? 'less' : 'more'} per ${sessions.toLocaleString('en-US')} ${plural(per)} at the uncached input price`);
		}
		if (m.impact.includes('room')) {
			// Each run against its own window: a window that changed between the two moves the share too.
			const share = (n, w) => round(n / w * 100, 2);
			const [sb, sa] = [share(t.before, win.before), share(t.after, win.after)];
			const changed = win.before !== win.after;
			const why = sa < sb ? 'less of the window goes to the start, so more is left for the work before the session compacts'
				: 'more of the window goes to the start, so less is left for the work before the session compacts';
			rows.push({ metric: `${m.name}: share of the window used at start`, before: sb, after: sa, unit: '%', limit: null,
				source: changed ? `derived: tokens / the window at each commit (${win.before.toLocaleString('en-US')}, then ${win.after.toLocaleString('en-US')})` : `derived: tokens / ${win.after.toLocaleString('en-US')}-token window`,
				why: `${why}${changed ? `; the window itself went from ${win.before.toLocaleString('en-US')} to ${win.after.toLocaleString('en-US')} tokens` : ''}.` });
			const pt = Math.abs(round(sa - sb, 2));
			parts.push(`${pt.toFixed(2)} points ${sa < sb ? 'less' : 'more'} of the window used at start${changed ? ` (the window went from ${win.before.toLocaleString('en-US')} to ${win.after.toLocaleString('en-US')} tokens)` : ''}`);
		}
		if (parts.length) outcomes.push({ parts, dir, lead: Boolean(m.lead) });
	}
	// The outcome sentence: the lead metric's chain (the one marked lead, else the first), then any other metric that
	// moved the other way, so a regression is never left out of the lead (the 1.42.0 Visuals sweep).
	const lead = outcomes.find((o) => o.lead) || outcomes[0];
	const join = (p) => (p.length > 1 ? `${p[0]}: ${p.length > 2 ? p.slice(1, -1).join(', ') + ', and ' + p[p.length - 1] : p[1]}` : p[0]);
	const against = outcomes.filter((o) => o !== lead && o.dir && lead && o.dir !== lead.dir);
	const sentence = !lead ? '' : `${join(lead.parts)}${against.map((o) => `. But ${o.parts[0][0].toLowerCase()}${o.parts[0].slice(1)}`).join('')}.`;
	return { rows, moved, all, sentence };
}

// Prose lines wrap at 110 characters, as every PR body line does; a bullet's wrapped lines indent two spaces.
const WIDTH = 110;
function wrap(text, indent = '') {
	const out = [];
	let line = '';
	for (const w of text.split(' ')) {
		if (line && (line + ' ' + w).length > WIDTH) { out.push(line); line = indent + w; } else line = line ? line + ' ' + w : w;
	}
	return [...out, line].join('\n');
}

export function section(built, { level = '###', fold = false, image = null } = {}) {
	const { rows, sentence } = built;
	const h = rows[0];
	const body = [wrap(sentence), '', ...(image ? [image, ''] : []), '```text', textChart(h), '```', '', HEADER, '|---|---|---|---|---|---|',
		...rows.map((r) => `| ${r.metric} | ${fmt(r.before, r.unit)} | ${fmt(r.after, r.unit)} | ${changeText(r.before, r.after, r.unit)} | ${r.limit == null ? 'none' : fmt(r.limit, r.unit)} | ${r.source} |`),
		'', '**Why each number moved**', '', ...rows.map((r) => wrap(`- **${r.metric}:** ${r.why || '<why>'}`, '  '))].join('\n');
	if (fold) return `<details>\n<summary>Visuals: ${h.metric} ${fmt(h.before, h.unit)} to ${fmt(h.after, h.unit)}${h.limit ? ` (cap ${fmt(h.limit, h.unit)})` : ''}</summary>\n\n${body}\n</details>\n`;
	return `${level} Visuals\n\n${body}\n`;
}

// Every Visuals section in a body: a heading named Visuals at any level, to the next heading of the same or a higher
// level, or a fold whose summary starts "Visuals:". No comment markers: the release audit reads "<!--" as a double
// hyphen.
export function locateAll(text) {
	const found = [];
	for (const m of text.matchAll(/(^|\n)<details>\s*\n\s*<summary>\s*Visuals:[^\n]*<\/summary>\n([\s\S]*?)\n<\/details>\n?/gi)) {
		found.push({ start: m.index + m[1].length, end: m.index + m[0].length, body: m[2], fold: true });
	}
	for (const m of text.matchAll(/(^|\n)(#{1,6})[ \t]*Visuals[ \t]*\n/gi)) {
		const at = m.index + m[1].length;
		if (found.some((f) => at >= f.start && at < f.end)) continue;
		const from = m.index + m[0].length;
		// A Value Card PR body (1.58.0) puts the lead Visuals under Summary and tucks Design decisions, Verification and
		// Review into folds: a ### section ends where the first of those COMPLETE folds opens (the shape the PR audit reads,
		// closed by an exact </details>), never at a fold of its own. A ## release section ends at a heading only.
		const HEADING_ENDS = [null, /\n# /, /\n#{1,2} /, /\n#{1,3} |\n<details>\n<summary>(?:Design decisions|Verification|Review)<\/summary>\n\n[\s\S]*?\n<\/details>(?=\n|$)/, /\n#{1,4} /, /\n#{1,5} /, /\n#{1,6} /];
		const next = HEADING_ENDS[m[2].length].exec(text.slice(from));
		const end = next ? from + next.index : text.length;
		found.push({ start: at, end, body: text.slice(from, end), level: m[2] });
	}
	return found.sort((a, b) => a.start - b.start);
}

// K149 (build 19): a measured figure is a number with a unit a reader pays in: bytes, tokens, time or dollars. A count
// of tests or findings has no such unit, so a tally is never one (DESIGN 5).
// The build 19 sweep: the unit spellings people write (MiB, a million tokens, 1 second, 12 mins, 2 hrs, megabytes,
// dollars), each read as one unit, and a number in groups of three so a long run of digits and commas stays linear.
const NUM = String.raw`\d+(?:,\d{3})*(?:\.\d+)?`;
const UNIT = String.raw`(?:[KMGT]i?B|B|bytes?|kilobytes?|megabytes?|gigabytes?|[kM]?\s?tokens?|ms|s|secs?|seconds?|mins?|minutes?|h|hrs?|hours?|dollars?)`;
const MS = String.raw`\$\s?${NUM}[kKM]?|\b${NUM}[kKM]?\s?${UNIT}\b`;
const MEASURED = new RegExp(MS, 'gi');
// An arrow claims a move when a figure ends the text before it and another starts the text after it ("5 s -> then kill
// after 30 s" shows a sequence, not a move).
const ENDS = new RegExp(`(${MS})[^\\d$]{0,20}$`, 'i');
const STARTS = new RegExp(`^[^\\d$]{0,12}(${MS})`, 'i');
const SAME_UNIT = [[/^(s|secs?|seconds?)$/, 's'], [/^(mins?|minutes?)$/, 'min'], [/^(h|hrs?|hours?)$/, 'h'], [/^(bytes?|b)$/, 'b'], [/^(kilobytes?|kb|kib)$/, 'kb'],
	[/^(megabytes?|mb|mib)$/, 'mb'], [/^(gigabytes?|gb|gib)$/, 'gb'], [/^tokens?$/, 'tokens'], [/^dollars?$/, '$']];
// One spelling per figure, so "720 s" and "720 seconds" read the same, and an unchanged figure is no move.
const canon = (f) => {
	const m = /^\$\s?(.+)$/.exec(f);
	if (m) return `$${m[1].toLowerCase()}`;
	const n = /^([\d,.]+)\s?(.*)$/.exec(f);
	const unit = n[2].toLowerCase().replace(/\s+/g, ' ');
	const k = /^([km]) ?tokens?$/.exec(unit);
	if (k) return `${n[1]}${k[1]} tokens`;
	return `${n[1].toLowerCase()} ${(SAME_UNIT.find(([re]) => re.test(unit)) || [null, unit])[1]}`;
};
const figures = (s) => (String(s).match(MEASURED) || []).map(canon);
const SAME_WORDS = /\b(same|unchanged|no change|as before)\b/i;

/**
 * The measured moves a body claims outside its Visuals section (DESIGN 6, row 1): a measured figure on both sides of an
 * arrow or of "<figure> to <figure>" in one sentence (lines wrapped in a paragraph read as one), or a row of a table
 * headed Before and After whose two cells differ in a measured figure. Code, fences and the Visuals section are left
 * out; a figure that stays the same is no move.
 *
 * Args:
 *     text: the body or notes, as written
 *
 * Returns:
 *     Each claim as a short quote; empty when the body claims no measured move
 */
export function claimedMoves(text) {
	let t = String(text).replace(/\r\n/g, '\n');
	for (const s of locateAll(t).reverse()) t = t.slice(0, s.start) + t.slice(s.end);
	t = t.replace(/^(```|~~~)[^\n]*\n[\s\S]*?^\1[^\n]*$/gm, '').replace(/`[^`\n]*`/g, ' ');
	const out = [];
	const differ = (a, b) => (a.length || b.length) && a.join() !== b.join();
	let cols = null;
	const para = [];
	const flush = () => {
		for (const sentence of para.join(' ').split(/(?<=[.!?;])\s+/)) {
			const parts = sentence.split('->');
			let moved = parts.slice(1).some((right, i) => {
				const [a, b] = [ENDS.exec(parts[i]), STARTS.exec(right)];
				return a && b && canon(a[1]) !== canon(b[1]);
			});
			for (const m of sentence.matchAll(new RegExp(`(${MS})\\s+to\\s+(?:about\\s+|around\\s+)?(${MS})`, 'gi'))) {
				if (canon(m[1]) !== canon(m[2])) moved = true;
			}
			if (moved) out.push(sentence.trim().slice(0, 90));
		}
		para.length = 0;
	};
	for (const raw of t.split('\n')) {
		const line = raw.replace(/^\s*>\s?/, '').trim();
		const isRow = (line.match(/\|/g) || []).length >= 2;
		if (isRow) {
			flush();
			const cells = line.replace(/^\||\|$/g, '').split('|').map((c) => c.trim());
			if (cells.every((c) => /^:?-+:?$/.test(c))) continue;
			const b = cells.findIndex((c) => /^before$/i.test(c));
			const a = cells.findIndex((c) => /^after$/i.test(c));
			if (b >= 0 && a >= 0) { cols = [b, a]; continue; }
			if (!cols) continue;
			const [before, after] = [figures(cells[cols[0]] || ''), figures(cells[cols[1]] || '')];
			const still = (!before.length && SAME_WORDS.test(cells[cols[0]] || '')) || (!after.length && SAME_WORDS.test(cells[cols[1]] || ''));
			if (differ(before, after) && !still) out.push(line.slice(0, 90));
			continue;
		}
		cols = null;
		if (!line || /^#/.test(line) || /^([-*+]|\d+[.)])\s/.test(line)) flush();
		if (line) para.push(line);
	}
	flush();
	return out;
}

// The checks the audits run (DESIGN 6), and the writer runs on its own output: one section, at the right level; the
// outcome sentence's numbers in the rows; every change and derived row recomputed; the chart bounded; every row given
// its why; an image only as this repo's pinned chart; no link, no private data, the prose capped.
// opts: { require: a section must be there; repo: "owner/name" the image must come from; record: the build record,
// whose visuals.itemIds each name one of its items[].id, and each Screenshot's alt text starts with one of those ids;
// pictures: the v4 / v2 section of pinned pictures (pictureFaults); look: each picture has a "What to look at:" line }
export function checkSection(text, level = '###', opts = {}) {
	const all = locateAll(String(text).replace(/\r\n/g, '\n'));
	const ids = opts.record?.visuals?.itemIds;
	const have = new Set((opts.record?.items || []).map((i) => i && i.id));
	const faults = (Array.isArray(ids) ? ids : []).filter((id) => !have.has(id)).map((id) => `Visuals: the record's visuals.itemIds names ${id}, which no record item has`);
	if (!all.length) return opts.require ? [...faults, 'Visuals: no section found (a fold whose summary starts "Visuals:", or a Visuals heading)'] : faults;
	if (all.length > 1) faults.push(`Visuals: ${all.length} Visuals sections; a body carries one`);
	const found = all[0];
	if (found.level && found.level !== level) faults.push(`Visuals: the heading is ${found.level} Visuals where ${level} Visuals belongs`);
	const lines = found.body.split('\n');
	if (opts.pictures) return [...faults, ...pictureFaults(found, lines, opts)];
	const firstAt = lines.findIndex((l) => l.trim());
	const first = lines[firstAt];
	const lead = [];
	if (!first || /^\s*(\||!\[|```|- |\*\*|#|<)/.test(first)) faults.push('Visuals: opens with no outcome sentence (what the change saves: dollars, time, or window room)');
	else for (let i = firstAt; i < lines.length && lines[i].trim(); i++) lead.push(lines[i]);
	if (found.body.includes('<why>')) faults.push('Visuals: a <why> line is still open');
	if (PRIVATE.test(found.body)) faults.push('Visuals: holds a home folder, an email or a token');
	// A section of screenshots alone (EVT-0238): at least one Screenshot image and neither the metrics header nor a chart. It
	// is a sentence and its pictures; a table, a code block, a measured figure or a measured move in it is refused, so no
	// number goes unchecked.
	const screens = lines.filter((l) => SCREEN_LINE.test(l.trim())).length;
	const standalone = screens > 0 && !lines.some((l) => l.trim() === HEADER) && !lines.includes('```text');
	if (standalone) {
		if (lines.some((l) => /^\s*\|/.test(l))) faults.push('Visuals: a screenshot section holds no table (numbers go in the metrics table, with its chart)');
		if (lines.some((l) => /^\s*(```|~~~)/.test(l))) faults.push('Visuals: a screenshot section holds no code block');
		// Every prose line is read, not only the opening paragraph: a figure in a later paragraph is as unchecked as the first.
		const proseAll = lines.filter((l) => l.trim() && !SCREEN_LINE.test(l.trim()));
		if (figures(proseAll.join(' ')).length) faults.push('Visuals: a screenshot section names no measured figure (a size, tokens, time or money belongs in the metrics table)');
		const claimed = claimedMoves(found.body);
		if (claimed.length) faults.push(`Visuals: a screenshot section claims a measured move ("${claimed[0]}"); numbers go in the metrics table`);
		if (screens > MAX_SCREENS) faults.push(`Visuals: ${screens} screenshots, over ${MAX_SCREENS}`);
		if (screens > 1 && level === '###' && !found.fold) faults.push(`Visuals: ${screens} screenshots are a gallery, folded (a fold whose summary starts "Visuals:")`);
	}
	// Every table line is read, indented or not, and only one table may sit in the section.
	const headers = lines.filter((l) => l.trim() === HEADER).length;
	if (!headers && !standalone) faults.push(`Visuals: no table with the header ${HEADER}`);
	if (headers > 1) faults.push('Visuals: more than one table');
	const rows = lines.filter((l) => /^\s*\|/.test(l) && l.trim() !== HEADER && !/^\s*\|[\s|:-]+\|\s*$/.test(l)).map((l) => l.trim().split('|').slice(1, -1).map((c) => c.trim()));
	if (!standalone && rows.length > MAX_ROWS) faults.push(`Visuals: ${rows.length} rows, over ${MAX_ROWS}`);
	const shown = new Set();
	// A number ends at its last digit: "(650,000, then" names 650,000.
	const NUM = /\$?\d(?:[\d,]*\d)?(?:\.\d+)?%?/g;
	const add = (s) => { for (const n of String(s).match(NUM) || []) shown.add(n.replace(/^\$|%$/g, '')); };
	if (!standalone) rows.forEach(([metric, before, after, change, limit, source], i) => {
		const b = parseValue(before);
		const a = parseValue(after);
		[metric, before, after, change, limit, source].forEach(add);
		if (change) add(change.replace(/^[+-]/, ''));
		if (!b || !a || b.unit !== a.unit) { faults.push(`Visuals: row ${i + 1} (${metric}): before and after are not one unit`); return; }
		const want = changeText(b.v, a.v, b.unit);
		if (change !== want) faults.push(`Visuals: row ${i + 1} (${metric}): change is ${want}, not ${change}`);
		if (!/^(measured|derived): \S/.test(source || '')) faults.push(`Visuals: row ${i + 1} (${metric}): source starts measured: or derived:`);
		if (!lines.some((l) => l.startsWith(`- **${metric}:** `))) faults.push(`Visuals: no why line for ${metric}`);
		// A derived row is recomputed from the tokens row above it that shares its metric's name.
		const tokensRow = rows.slice(0, i).reverse().find((r) => r[0].split(':')[0] === metric.split(':')[0] && parseValue(r[1])?.unit === '');
		const t = tokensRow && [parseValue(tokensRow[1]).v, parseValue(tokensRow[2]).v];
		const cost = /^derived: tokens x \$([\d.]+) per million input tokens/.exec(source || '');
		const n = /cost per ([\d,]+) /.exec(metric);
		if (cost && n && t) {
			const usd = (x) => round(x * Number(n[1].replace(/,/g, '')) * Number(cost[1]) / 1e6, 2);
			if (usd(t[0]) !== b.v || usd(t[1]) !== a.v) faults.push(`Visuals: row ${i + 1} (${metric}): tokens x price gives ${fmt(usd(t[0]), '$')} to ${fmt(usd(t[1]), '$')}`);
		}
		const w = /^derived: tokens \/ (?:([\d,]+)-token window|the window at each commit \(([\d,]+), then ([\d,]+)\))/.exec(source || '');
		if (w && t) {
			const [wb, wa] = (w[1] ? [w[1], w[1]] : [w[2], w[3]]).map((x) => Number(x.replace(/,/g, '')));
			const sb = round(t[0] / wb * 100, 2);
			const sa = round(t[1] / wa * 100, 2);
			if (sb !== b.v || sa !== a.v) faults.push(`Visuals: row ${i + 1} (${metric}): tokens / window gives ${fmt(sb, '%')} to ${fmt(sa, '%')}`);
		}
		if ((cost || w) && !t) faults.push(`Visuals: row ${i + 1} (${metric}): a derived row with no tokens row above it`);
	});
	// The outcome sentence says only numbers the rows show (a value, a change, a limit, a price or a window).
	const said = lead.join(' ').match(NUM) || [];
	if (!standalone) for (const s of said) if (!shown.has(s.replace(/^\$|%$/g, ''))) faults.push(`Visuals: the outcome sentence names ${s}, which no row shows`);
	const fenceAt = lines.indexOf('```text');
	if (standalone) { /* no chart: the pictures are the evidence */ }
	else if (fenceAt < 0) faults.push('Visuals: no chart (a ```text block of bars)');
	else {
		const chart = lines.slice(fenceAt + 1, lines.indexOf('```', fenceAt + 1));
		if (chart.some((l) => (l.match(/#/g) || []).length > BAR)) faults.push(`Visuals: a chart bar runs past ${BAR} columns`);
		if (chart.filter((l) => l.includes('#')).length > 3) faults.push('Visuals: more than 3 chart bars');
	}
	// No image but the pinned chart, no HTML image, no link (a tracking pixel or an outside host).
	let images = 0;
	let linked = false;
	const shots = { Before: 0, After: 0 };
	for (const l of lines) {
		if (/<img\b/i.test(l)) faults.push('Visuals: an HTML image; the chart is a markdown image of this repo\'s pinned file');
		if (!/!\[|\]\(|\]\[|https?:\/\//i.test(l)) continue;
		const screen = SCREEN_LINE.exec(l.trim());
		if (screen) {
			linked = true;
			if (opts.repo && `${screen[2]}/${screen[3]}`.toLowerCase() !== opts.repo.toLowerCase()) faults.push(`Visuals: a screenshot comes from ${screen[2]}/${screen[3]}, not this repo (${opts.repo})`);
			// Bound to the record: each picture's alt text starts with the id of an item the record's visuals.itemIds names.
			if (opts.record && typeof opts.record === 'object') {
				const named = Array.isArray(opts.record.visuals?.itemIds) ? opts.record.visuals.itemIds : [];
				const first = /^([\w.-]+): \S/.exec(screen[1]);
				if (!first || !named.includes(first[1])) faults.push(`Visuals: a screenshot's alt text starts with the id of an item the record's visuals.itemIds names (${named.join(', ') || 'none named'}), then ": "`);
			}
			continue;
		}
		const shot = SHOT_LINE.exec(l.trim());
		if (shot) {
			linked = true;
			shots[shot[1]]++;
			if (opts.repo && `${shot[2]}/${shot[3]}`.toLowerCase() !== opts.repo.toLowerCase()) faults.push(`Visuals: a screenshot comes from ${shot[2]}/${shot[3]}, not this repo (${opts.repo})`);
			continue;
		}
		const img = CHART_LINE.exec(l.trim());
		if (!img) { faults.push('Visuals: a link or image other than the chart image pinned to a full commit under docs/visuals/'); continue; }
		images++;
		linked = true;
		if (standalone) faults.push('Visuals: a chart image with no metrics table behind it');
		if (opts.repo && `${img[3]}/${img[4]}`.toLowerCase() !== opts.repo.toLowerCase()) faults.push(`Visuals: the chart image comes from ${img[3]}/${img[4]}, not this repo (${opts.repo})`);
		rows.forEach(([, before, after], i) => { if (!img[1].includes(before) || !img[1].includes(after)) faults.push(`Visuals: the chart's alt text names no number of row ${i + 1}`); });
	}
	// An origin that is read and is not a GitHub repo (repoOf gave null) has no repo to pin an image to; an unset repo is no check.
	if (linked && opts.repo === null) faults.push('Visuals: origin is not a GitHub repo; no image may be linked');
	if (images > 1) faults.push('Visuals: more than one chart image');
	if (shots.Before !== shots.After || shots.Before > 1) faults.push('Visuals: screenshots come as one Before and one After');
	// The section is off the body's word ceilings, so its own prose is capped: the sentence and the why lines.
	const prose = lines.filter((l, i) => !/^\s*\|/.test(l) && !CHART_LINE.test(l.trim()) && !SHOT_LINE.test(l.trim()) && !SCREEN_LINE.test(l.trim()) && !(fenceAt >= 0 && i >= fenceAt && i <= lines.indexOf('```', fenceAt + 1)));
	const words = prose.join(' ').split(/\s+/).filter(Boolean).length;
	if (words > MAX_PROSE_WORDS) faults.push(`Visuals: ${words} words of prose, over ${MAX_PROSE_WORDS}`);
	return faults;
}

// PR Body v4 and Release Notes v2 (EVT-0335): the section is pinned pictures and plain lines, with no metrics table and
// no chart block of its own (checkSection with opts.pictures). The same leak, HTML image, link, repo and record checks
// hold as for the older section; with opts.look each picture has its own "What to look at:" line.
function pictureFaults(found, lines, opts) {
	const faults = [];
	if (found.fold) faults.push('Visuals: a picture section is open, never folded');
	if (found.body.includes('<why>')) faults.push('Visuals: a <why> line is still open');
	if (PRIVATE.test(found.body)) faults.push('Visuals: holds a home folder, an email or a token');
	if (lines.some((l) => /^\s*\|/.test(l))) faults.push('Visuals: a picture section holds no table');
	if (lines.some((l) => /^\s*(```|~~~)/.test(l))) faults.push('Visuals: a picture section holds no code block');
	const named = Array.isArray(opts.record?.visuals?.itemIds) ? opts.record.visuals.itemIds : null;
	const shots = { Before: 0, After: 0 };
	const picUrls = [];
	let pictures = 0;
	for (const l of lines) {
		if (/<img\b/i.test(l)) faults.push('Visuals: an HTML image; a picture is a markdown image of this repo\'s pinned file');
		if (!/!\[|\]\(|\]\[|https?:\/\//i.test(l)) continue;
		const t = l.trim();
		const chart = CHART_LINE.exec(t);
		const screen = SCREEN_LINE.exec(t);
		const shot = SHOT_LINE.exec(t);
		if (!chart && !screen && !shot) { faults.push('Visuals: a link or image other than a picture pinned to a full commit under docs/visuals/, alone on its line'); continue; }
		pictures++;
		const urlMatch = /\((https:\/\/[^)\s]+)\)$/.exec(t);
		if (urlMatch) picUrls.push(urlMatch[1]);
		const from = chart ? `${chart[3]}/${chart[4]}` : screen ? `${screen[2]}/${screen[3]}` : `${shot[2]}/${shot[3]}`;
		if (opts.repo && from.toLowerCase() !== opts.repo.toLowerCase()) faults.push(`Visuals: a picture comes from ${from}, not this repo (${opts.repo})`);
		if (shot) shots[shot[1]]++;
		if (screen && named) {
			const first = /^([\w.-]+): \S/.exec(screen[1]);
			if (!first || !named.includes(first[1])) faults.push(`Visuals: a screenshot's alt text starts with the id of an item the record's visuals.itemIds names (${named.join(', ') || 'none named'}), then ": "`);
		}
	}
	if (pictures && opts.repo === null) faults.push('Visuals: origin is not a GitHub repo; no image may be linked');
	if (!pictures) faults.push('Visuals: no picture');
	if (pictures > MAX_SCREENS) faults.push(`Visuals: ${pictures} pictures, over ${MAX_SCREENS}`);
	if (shots.Before !== shots.After || shots.Before > 1) faults.push('Visuals: screenshots come as one Before and one After');
	if (opts.look) {
		const looks = lines.filter((l) => /^What to look at: \S/.test(l.trim())).length;
		if (looks < pictures) faults.push(`Visuals: ${pictures} picture(s) but ${looks} "What to look at:" line(s); each picture has its own`);
	}
	const words = lines.filter((l) => !CHART_LINE.test(l.trim()) && !SHOT_LINE.test(l.trim()) && !SCREEN_LINE.test(l.trim())).join(' ').split(/\s+/).filter(Boolean).length;
	if (words > MAX_PROSE_WORDS) faults.push(`Visuals: ${words} words of prose, over ${MAX_PROSE_WORDS}`);
	if (picUrls.length && opts.version && semverAtLeast(opts.version, [2, 3, 0])) {
		const v4Mode = opts.v4Mode || PR_BODY_V4_GATE_MODE;
		const uniq = visualUniquenessFaults({ visualPaths: picUrls, version: opts.version, root: opts.root || null, base: opts.base || null, env: opts.env || process.env });
		if (uniq.length) {
			if (v4Mode === 'enforce') faults.push(...uniq);
			else if (typeof opts.onShadow === 'function') opts.onShadow(uniq);
		}
	}
	// L1.5 (from 2.4.1): this is the one place a picture section is counted, folded or open, so the PR audit's "open,
	// never folded" fault is the only one a folded pair gets (the gallery-fold rule above belongs to the older table shape).
	if (pictures && opts.version && semverAtLeast(opts.version, BESPOKE_FROM)) {
		faults.push(...bespokeVisualFaults({ visualPaths: picUrls, version: opts.version, root: opts.root || null }));
	}
	return faults;
}

// The repo the chart image must come from: origin's owner and name, on GitHub.
export function repoOf(url) {
	const m = /github\.com[/:]([\w.-]+)\/([\w.-]+?)(?:\.git)?\/?$/.exec(String(url || '').trim());
	return m ? `${m[1]}/${m[2]}` : null;
}

// The chart as an image: one panel per row, drawn as SVG and rendered to PNG by the machine's own Edge or Chrome
// (no new dependency). The thread never opens the image; the owner sees it on the PR.
function svg(title, rows) {
	const W = 760, PH = 92, padL = 16, barX = 92, barW = 520;
	const esc = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;');
	const titleLines = wrap(title).replace(/\n/g, ' ').match(/.{1,86}(\s|$)/g) || [title];
	const top = 30 + titleLines.length * 20;
	const H = top + rows.length * PH + 14;
	const c = { bg: '#ffffff', fg: '#1c211e', muted: '#5b655f', before: '#b8c4bc', after: '#2f5d46', limit: '#b4442f', good: '#1f7a4a' };
	let s = `<svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="${H}" viewBox="0 0 ${W} ${H}" font-family="Segoe UI, Arial, sans-serif"><rect width="${W}" height="${H}" fill="${c.bg}"/>`;
	titleLines.forEach((t, i) => { s += `<text x="${padL}" y="${30 + i * 20}" font-size="16" font-weight="600" fill="${c.fg}">${esc(t.trim())}</text>`; });
	rows.forEach((m, i) => {
		const y = top + i * PH;
		const max = Math.max(m.before, m.after, m.limit || 0) * 1.05;
		const x = (v) => barX + (v / max) * barW;
		const d = m.after - m.before;
		s += `<text x="${padL}" y="${y + 16}" font-size="14" font-weight="600" fill="${c.fg}">${esc(m.metric)}</text>`;
		s += `<text x="${W - padL}" y="${y + 16}" font-size="14" font-weight="600" text-anchor="end" fill="${d < 0 ? c.good : c.limit}">${esc(changeText(m.before, m.after, m.unit))}</text>`;
		if (m.limit) {
			const lx = x(m.limit).toFixed(1);
			s += `<line x1="${lx}" y1="${y + 22}" x2="${lx}" y2="${y + 76}" stroke="${c.limit}" stroke-width="2" stroke-dasharray="4 3"/>`;
			s += `<text x="${lx}" y="${y + 88}" font-size="11" text-anchor="middle" fill="${c.limit}">limit ${esc(fmt(m.limit, m.unit))}</text>`;
		}
		[['Before', m.before, c.before, 26], ['After', m.after, c.after, 52]].forEach(([lab, v, col, off]) => {
			s += `<text x="${padL}" y="${y + off + 14}" font-size="12" fill="${c.muted}">${lab}</text><rect x="${barX}" y="${y + off}" width="${(x(v) - barX).toFixed(1)}" height="20" rx="3" fill="${col}"/>`;
			// The value sits on a white band, so a limit line behind it never strikes through the number.
			s += `<rect x="${(x(v) + 4).toFixed(1)}" y="${y + off}" width="${fmt(v, m.unit).length * 8 + 8}" height="20" fill="${c.bg}"/>`;
			s += `<text x="${(x(v) + 8).toFixed(1)}" y="${y + off + 15}" font-size="13" fill="${c.fg}">${esc(fmt(v, m.unit))}</text>`;
		});
	});
	return { text: s + '</svg>', height: H };
}
// SPOF-20: the one browser lookup (spof20-core.cjs, findBrowser). It is loaded only from where the kit puts it, never
// from the project this runs in: above the audits folder, in the kit source, then in the Claude folder.
function lookupCore() {
	const here = path.dirname(fileURLToPath(import.meta.url));
	const up = path.dirname(here);
	const places = [];
	if (path.basename(here) === 'audits' && path.basename(up) === 'kit-tools') places.push(path.join(up, 'spof20-core.cjs'));
	if (path.basename(up) === 'project' && fs.existsSync(path.join(up, '..', 'scripts', 'kit.mjs'))) places.push(path.join(up, '..', 'user', 'kit-tools', 'spof20-core.cjs'));
	const home = process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), '.claude');
	if (path.isAbsolute(home)) places.push(path.join(home, 'kit-tools', 'spof20-core.cjs'));
	const load = createRequire(import.meta.url);
	for (const p of places) { try { return load(p); } catch { /* the next place */ } }
	return null;
}
// The browser to draw the PNG with, or why there is none. With no lookup, nothing is started.
function browser(repoRoot) {
	const core = lookupCore();
	if (!core) return { exe: null, why: 'no browser lookup: spof20-core.cjs is missing, run kit.mjs install user' };
	const exe = core.findBrowser({ env: process.env, repoRoot });
	const set = ['VISUALS_BROWSER', 'KIT_BROWSER_BIN', 'CHROME_PATH'].find((k) => process.env[k]);
	const why = !set ? 'no browser found' : process.env[set] === 'none' ? `no browser: ${set} is none` : `browser refused: ${set} names no usable browser`;
	return { exe, why };
}

function main(args) {
	const opt = (n, d) => { const i = args.indexOf(n); return i >= 0 ? args[i + 1] : d; };
	const [base, head] = args;
	if (!base || !head || /^-/.test(base) || /^-/.test(head)) { console.log('usage: node .claude/visuals.mjs <base> <head> [--config <file>] [--body <file>] [--level ###|##] [--before "<line>"] [--fold] [--out <dir>]'); return 2; }
	// git reads the repo this runs in with -C, from node's own folder: started there, a git.exe in it would run (K214).
	const git = (...a) => safeSpawn.gitRead(process.cwd(), a, { encoding: 'utf8', maxBuffer: 64 << 20 });
	const cfgFile = opt('--config', '.kit/visuals.json');
	let cfg;
	try { cfg = JSON.parse(fs.readFileSync(cfgFile, 'utf8')); } catch (e) { console.log(`visuals: cannot read ${cfgFile}: ${e.message}`); return 1; }
	const bad = configFaults(cfg);
	if (bad.length) { console.log(['visuals: the config is refused, nothing measured:', ...bad.map((f) => `  ${f}`)].join('\n')); return 1; }
	const full = (rev) => git('rev-parse', '--verify', '--end-of-options', `${rev}^{commit}`).stdout.trim();
	const [baseSha, headSha] = [full(base), full(head)];
	if (!baseSha || !headSha) { console.log(`visuals: ${!baseSha ? base : head} is not a commit here`); return 1; }
	// A typed number counts only for the two commits it was measured at.
	const stale = [];
	for (const m of cfg.metrics) for (const x of [m.paths ? null : m, m.tokens].filter(Boolean)) {
		const [b, h] = x.measuredAt.map(full);
		if (b !== baseSha || h !== headSha) stale.push(`  ${m.name}: measured at ${x.measuredAt.join(' and ')}, not at ${base} and ${head}: measure it again on these two commits`);
	}
	if (stale.length) { console.log(['visuals: a typed number belongs to other commits, nothing written:', ...stale].join('\n')); return 1; }
	// Sizes from the object store: no checkout, no file read, one call per commit.
	const sizes = (sha) => {
		const r = git('ls-tree', '-r', '-l', sha);
		const out = new Map();
		for (const l of r.stdout.split('\n')) { const m = /^\d+ blob \w+\s+(\d+)\t(.+)$/.exec(l); if (m) out.set(m[2], Number(m[1])); }
		return out;
	};
	const built = buildRows(cfg, [sizes(baseSha), sizes(headSha)], [baseSha.slice(0, 7), headSha.slice(0, 7)]);
	const level = opt('--level', '###');
	const fold = args.includes('--fold');
	const bodyFile = opt('--body');
	const report = [`visuals: ${built.moved.length} of ${built.all.length} tracked metrics moved (${built.all.length - built.moved.length} under ${(cfg.threshold ?? 0.01) * 100}%: left out)`];
	const without = (body) => { for (const f of locateAll(body).reverse()) body = body.slice(0, f.start).trimEnd() + '\n' + body.slice(f.end); return body; };
	if (!built.moved.length) {
		// A section from an earlier run goes, so the body never shows numbers that no longer moved.
		if (bodyFile) { const b = fs.readFileSync(bodyFile, 'utf8').replace(/\r\n/g, '\n'); if (locateAll(b).length) fs.writeFileSync(bodyFile, without(b).trimEnd() + '\n'); }
		console.log([...report, 'no Visuals section: nothing moved'].join('\n'));
		return 0;
	}
	if (built.rows.length > MAX_ROWS) { console.log([...report, `visuals: ${built.rows.length} rows, over ${MAX_ROWS}: track fewer metrics, or fewer impacts per metric`].join('\n')); return 1; }
	// The section checks itself before any file is written.
	const own = checkSection(section(built, { level, fold }), level).filter((f) => !f.includes('<why>'));
	if (own.length) { console.log(['visuals: the section failed its own check, nothing written:', ...own].join('\n')); return 1; }
	// The chart files go to a folder per branch (its name's parts as folders), so two PRs never write one path.
	// With --release <ver>, default to docs/visuals/v<ver> and verify v<ver>{-,/}*.{svg,png} naming.
	const releaseVer = opt('--release');
	const v4Enforce = args.includes('--v4-enforce') || PR_BODY_V4_GATE_MODE === 'enforce';
	const branch = git('rev-parse', '--abbrev-ref', 'HEAD').stdout.trim().split('/').map((p) => p.replace(/[^\w.-]+/g, '-').replace(/^\.+/, '_')).join('/') || 'detached';
	const defaultOut = releaseVer ? `docs/visuals/v${String(releaseVer).replace(/^v/, '')}` : `docs/visuals/${branch}`;
	const out = opt('--out', defaultOut);
	const svgFile = path.join(out, 'chart.svg');
	const pngFile = path.join(out, 'chart.png');
	if (releaseVer) {
		const cleanVer = String(releaseVer).replace(/^v/, '');
		const relSvg = svgFile.split(path.sep).join('/');
		const relOk = isReleaseVisualPath(relSvg, cleanVer);
		if (!relOk) {
			const msg = `visuals: --release ${cleanVer} requires output under docs/visuals/v${cleanVer}{-,/}*.{svg,png}, got ${relSvg}`;
			if (v4Enforce) { console.log(msg); return 1; }
			console.error(`SHADOW ${msg}`);
		}
	}
	fs.mkdirSync(out, { recursive: true });
	const drawn = svg(built.sentence, built.rows);
	fs.writeFileSync(svgFile, drawn.text);
	const { exe, why } = browser(git('rev-parse', '--show-toplevel').stdout.trim() || process.cwd());
	if (exe) spawnSync(exe, ['--headless', '--disable-gpu', '--hide-scrollbars', `--screenshot=${path.resolve(pngFile)}`, `--window-size=760,${drawn.height}`, pathToFileURL(path.resolve(svgFile)).href], { timeout: 60000 });
	// The image is linked at the last commit that holds it, a full commit id, and only while that commit holds this very
	// file: a chart drawn since then is committed first. The repo is origin's, never a typed one.
	let image = null;
	let note = '';
	const rel = path.relative(git('rev-parse', '--show-toplevel').stdout.trim() || '.', path.resolve(pngFile)).split(path.sep).join('/');
	const repo = repoOf(git('remote', 'get-url', 'origin').stdout);
	if (fs.existsSync(pngFile)) {
		const at = git('log', '-1', '--format=%H', '--', pngFile).stdout.trim();
		const same = at && git('rev-parse', `${at}:${rel}`).stdout.trim() === git('hash-object', '--', pngFile).stdout.trim();
		if (!repo) note = '; origin is not a GitHub repo, so no image is linked';
		else if (!same) note = `; commit ${rel}, then run again to link it`;
		else {
			const alt = built.rows.map((r) => `${r.metric} ${fmt(r.before, r.unit)} to ${fmt(r.after, r.unit)}`).join('; ');
			image = `![Chart: ${alt}](https://github.com/${repo}/raw/${at}/${rel})`;
		}
	}
	const text = section(built, { level, fold, image });
	if (bodyFile) {
		const body = without(fs.readFileSync(bodyFile, 'utf8').replace(/\r\n/g, '\n'));
		const anchor = opt('--before');
		const i = anchor ? body.indexOf(`\n${anchor}\n`) : -1;
		fs.writeFileSync(bodyFile, i >= 0 ? `${body.slice(0, i).trimEnd()}\n\n${text}${body.slice(i)}` : `${body.trimEnd()}\n\n${text}`);
	} else console.log(text);
	for (const r of built.rows) report.push(`  ${r.metric.padEnd(48)} ${fmt(r.before, r.unit).padStart(10)} to ${fmt(r.after, r.unit).padStart(10)}`);
	report.push(`chart: ${svgFile.split(path.sep).join('/')}; png ${exe ? (fs.existsSync(pngFile) ? 'rendered' : 'not rendered') : `not rendered (${why}; skipped PNG)`}${image ? '; image linked' : note}`);
	const open = built.rows.filter((r) => !r.why).length;
	report.push(`${bodyFile ? `section written to ${path.basename(bodyFile)}; ` : ''}fill ${open} <why> line${open === 1 ? '' : 's'}`);
	console.log(report.join('\n'));
	return 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) process.exitCode = main(process.argv.slice(2));
