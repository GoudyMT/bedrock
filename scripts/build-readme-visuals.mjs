#!/usr/bin/env node
// Writes the README's four landing visuals as static SVGs, one light and one dark copy each, and a manifest of their
// SHA-256 hashes (EVT-0332).
//
// Why static SVG and no Mermaid: GitHub renders a Mermaid block late, in one theme, and not at all in some readers;
// a <picture> with a dark and a light source shows the right copy at once on desktop and mobile.
// Why a generator and a manifest: the SVGs are text no one should hand-edit. coherence-audit.mjs renders them again
// in memory and faults any copy or manifest hash that no longer matches, so a visual never rots unseen.
// Why no clock, no random and no host path: two runs must write the same bytes on any machine.
//
// Usage: node scripts/build-readme-visuals.mjs [--out <dir>]
// The folder defaults to docs/visuals in this kit. Exit: 0 written, 2 bad arguments.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { isMain } from '../project/.claude/cli.mjs';

const SELF_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const OUT_DIR = path.join(SELF_ROOT, 'docs', 'visuals');
const REPO_DIR = 'docs/visuals';
const MANIFEST_NAME = 'readme-visuals-manifest.json';
const WIDTH = 704;
const FONT = "-apple-system, BlinkMacSystemFont, 'Segoe UI', Helvetica, Arial, sans-serif";
// GitHub's own light and dark page colors, so each copy sits on the page it is shown on.
const THEMES = {
	light: { bg: '#ffffff', fg: '#1f2328', muted: '#59636e', box: '#f6f8fa', stroke: '#d1d9e0', accent: '#0969da', good: '#1a7f37', warn: '#9a6700', onAccent: '#ffffff' },
	dark: { bg: '#0d1117', fg: '#e6edf3', muted: '#9198a1', box: '#151b23', stroke: '#3d444d', accent: '#4493f8', good: '#3fb950', warn: '#d29922', onAccent: '#0d1117' },
};

const esc = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

function text(x, y, words, { c, size = 13, weight = 400, fill = c.fg, anchor = 'middle' }) {
	return `  <text x="${x}" y="${y}" font-size="${size}" font-weight="${weight}" fill="${fill}" text-anchor="${anchor}">${esc(words)}</text>`;
}

// A rounded box with a bold title and one or more short muted lines under it, centered.
function box(x, y, w, h, title, sub, c, { stroke = c.stroke } = {}) {
	const lines = Array.isArray(sub) ? sub : [sub];
	const top = y + h / 2 - ((lines.length) * 16) / 2 + 4;
	const out = [`  <rect x="${x}" y="${y}" width="${w}" height="${h}" rx="10" fill="${c.box}" stroke="${stroke}" stroke-width="1.5"/>`];
	out.push(text(x + w / 2, top, title, { c, size: 15, weight: 600 }));
	lines.forEach((line, i) => out.push(text(x + w / 2, top + 18 + i * 16, line, { c, size: 12, fill: c.muted })));
	return out.join('\n');
}

// A line through the points with an arrow head at its end.
function arrow(points, c, { color = c.muted, dash = false } = {}) {
	const d = points.map(([x, y], i) => `${i ? 'L' : 'M'} ${x} ${y}`).join(' ');
	const marker = color === c.warn ? 'w' : 'a';
	return `  <path d="${d}" fill="none" stroke="${color}" stroke-width="2"${dash ? ' stroke-dasharray="6 4"' : ''} marker-end="url(#${marker})"/>`;
}

function svgDoc(c, height, title, desc, body) {
	const head = [
		`<svg xmlns="http://www.w3.org/2000/svg" width="${WIDTH}" height="${height}" viewBox="0 0 ${WIDTH} ${height}" role="img" aria-labelledby="t d" font-family="${FONT}">`,
		`  <title id="t">${esc(title)}</title>`,
		`  <desc id="d">${esc(desc)}</desc>`,
		'  <defs>',
		`    <marker id="a" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="9" markerHeight="9" markerUnits="userSpaceOnUse" orient="auto"><path d="M 0 0 L 10 5 L 0 10 z" fill="${c.muted}"/></marker>`,
		`    <marker id="w" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="9" markerHeight="9" markerUnits="userSpaceOnUse" orient="auto"><path d="M 0 0 L 10 5 L 0 10 z" fill="${c.warn}"/></marker>`,
		'  </defs>',
		`  <rect x="0.5" y="0.5" width="${WIDTH - 1}" height="${height - 1}" rx="12" fill="${c.bg}" stroke="${c.stroke}"/>`,
		text(24, 36, title, { c, size: 17, weight: 600, anchor: 'start' }),
	];
	return `${[...head, ...body].join('\n')}\n</svg>\n`;
}

// 1. rules/ -> build -> local install -> guarded run -> fold-back -> rules/.
function systemLoop(c) {
	const [x1, x2, x3, w, h, y1, y2] = [24, 252, 480, 200, 76, 64, 208];
	return svgDoc(c, 316, 'The Bedrock system loop', 'Rules are built into every harness, installed locally, run under guards, and what a run teaches folds back into the rules.', [
		box(x1, y1, w, h, 'rules/', 'the one source of truth', c, { stroke: c.accent }),
		box(x2, y1, w, h, 'kit.mjs build', 'renders every harness', c),
		box(x3, y1, w, h, 'Local install', 'user + project, no cloud', c),
		box(x3, y2, w, h, 'Guarded run', "hooks, gates, the owner's yes", c),
		box(x1, y2, w, h, 'Fold-back', 'a slip becomes a rule', c, { stroke: c.good }),
		arrow([[x1 + w + 2, y1 + h / 2], [x2 - 3, y1 + h / 2]], c),
		arrow([[x2 + w + 2, y1 + h / 2], [x3 - 3, y1 + h / 2]], c),
		arrow([[x3 + w / 2, y1 + h + 2], [x3 + w / 2, y2 - 3]], c),
		arrow([[x3 - 2, y2 + h / 2], [x1 + w + 3, y2 + h / 2]], c, { color: c.good }),
		text(WIDTH / 2, y2 + h / 2 - 10, 'slips + lessons', { c, size: 12, fill: c.good }),
		arrow([[x1 + w / 2, y2 - 2], [x1 + w / 2, y1 + h + 3]], c, { color: c.good }),
		text(WIDTH / 2, 178, 'every improvement returns to one place', { c, size: 12, fill: c.muted }),
		text(WIDTH / 2, 300, 'One loop: edit a rule once in rules/, and every project gets it on its next install.', { c, size: 12, fill: c.muted }),
	]);
}

// 2. Four layers, from words an agent reads to a decision only the owner makes.
function enforcement(c) {
	const layers = [
		['L1', 'AGENTS.md', 'the rules every agent reads on turn 0', 'read'],
		['L2', 'PreToolUse hooks', 'run outside the repo, so no branch can edit them away', 'blocks the call'],
		['L3', 'Git hooks + audits', 'pre-commit, commit-msg, pre-push (secrets + audits)', 'blocks the commit'],
		['L4', "The owner's yes + CI", 'a pop-up or passkey tap for outward acts; CI holds the merge', 'owner decides'],
	];
	const body = [];
	layers.forEach(([tag, title, sub, effect], i) => {
		const y = 64 + i * 84;
		body.push(`  <rect x="24" y="${y}" width="656" height="60" rx="10" fill="${c.box}" stroke="${i === 3 ? c.accent : c.stroke}" stroke-width="1.5"/>`);
		body.push(`  <circle cx="58" cy="${y + 30}" r="18" fill="${c.accent}"/>`);
		body.push(text(58, y + 35, tag, { c, size: 13, weight: 700, fill: c.onAccent }));
		body.push(text(92, y + 26, title, { c, size: 15, weight: 600, anchor: 'start' }));
		body.push(text(92, y + 46, sub, { c, size: 12, fill: c.muted, anchor: 'start' }));
		body.push(text(664, y + 35, effect, { c, size: 12.5, weight: 600, fill: c.accent, anchor: 'end' }));
		if (i < 3) body.push(arrow([[352, y + 62], [352, y + 81]], c));
	});
	return svgDoc(c, 400, 'Four layers of enforcement', 'L1 AGENTS.md is read; L2 PreToolUse hooks outside the repo block the call; L3 git hooks (pre-commit, commit-msg, pre-push) and audits block the commit or push; L4 the owner\'s yes and CI decide outward acts and merges.', body);
}

// 3. What the human holds, what the agent runs, and the guards on the seam between them.
function boundary(c) {
	const human = ['Locks intent + ADRs', 'Owns UX + copy calls', 'Says yes to outward acts', 'Merges, tags, releases'];
	const agent = ['Codes on a branch', 'Writes red tests first', 'Runs sweeps + CI', 'Opens the pull request'];
	const column = (x, title, items, stroke) => [
		`  <rect x="${x}" y="64" width="236" height="232" rx="10" fill="${c.box}" stroke="${stroke}" stroke-width="1.5"/>`,
		text(x + 118, 92, title, { c, size: 16, weight: 600 }),
		...items.flatMap((item, i) => [
			`  <circle cx="${x + 22}" cy="${128 + i * 40}" r="4" fill="${stroke}"/>`,
			text(x + 36, 132 + i * 40, item, { c, size: 13, anchor: 'start' }),
		]),
	];
	const seam = ['holds.json', 'PreToolUse', 'kit-approve.cjs'].flatMap((name, i) => [
		`  <rect x="284" y="${108 + i * 60}" width="136" height="40" rx="20" fill="${c.bg}" stroke="${c.warn}" stroke-width="1.5"/>`,
		text(352, 133 + i * 60, name, { c, size: 13, weight: 600, fill: c.warn }),
	]);
	return svgDoc(c, 344, 'Human and agent boundary', 'The human locks intent, ADRs, UX and every outward act; the agent codes on a branch, test-first, and opens the pull request; holds.json, PreToolUse and kit-approve.cjs guard the seam.', [
		...column(24, 'Human', human, c.accent),
		text(352, 92, 'the seam', { c, size: 13, weight: 600, fill: c.warn }),
		...seam,
		...column(444, 'Agent', agent, c.good),
		text(WIDTH / 2, 324, "An agent never crosses the seam alone: a held act waits for the owner's yes.", { c, size: 12.5, fill: c.muted }),
	]);
}

// 4. A slip that repeats graduates to an automatic guard only after ten clean runs; any fault sends it back.
function graduation(c) {
	const steps = [
		['Slip repeats', ['seen twice,', 'written down']],
		['Shadow trial', ['runs beside you,', 'logs only']],
		['10 clean runs', ['no fault', 'in a row']],
		['Watched auto', ['acts alone,', 'still watched']],
	];
	const [w, h, y, gap] = [146, 84, 64, 24];
	const xs = steps.map((_, i) => 24 + i * (w + gap));
	const body = steps.map(([title, sub], i) => box(xs[i], y, w, h, title, sub, c, { stroke: i === 3 ? c.good : c.stroke }));
	for (let i = 0; i < 3; i++) body.push(arrow([[xs[i] + w + 2, y + h / 2], [xs[i + 1] - 3, y + h / 2]], c));
	const back = 196;
	body.push(arrow([[xs[3] + w / 2, y + h + 2], [xs[3] + w / 2, back], [xs[1] + w / 2, back], [xs[1] + w / 2, y + h + 3]], c, { color: c.warn, dash: true }));
	body.push(`  <path d="M ${xs[2] + w / 2} ${y + h + 2} L ${xs[2] + w / 2} ${back}" fill="none" stroke="${c.warn}" stroke-width="2" stroke-dasharray="6 4"/>`);
	body.push(text((xs[1] + xs[3] + w) / 2, back + 22, 'any fault: back to the shadow trial, and the count starts again', { c, size: 12, fill: c.warn }));
	return svgDoc(c, 244, 'The 10-run graduation loop', 'A slip that repeats becomes a shadow trial that only logs; after 10 clean runs in a row it acts on its own, still watched; any fault sends it back to the shadow trial.', body);
}

const VISUALS = { 'system-loop': systemLoop, enforcement, boundary, graduation };

/**
 * Render every README visual in both themes.
 *
 * Returns:
 *     a Map of file name (readme-<name>-<theme>.svg) to its SVG text, in a fixed order
 */
export function renderVisuals() {
	const out = new Map();
	for (const [name, draw] of Object.entries(VISUALS)) {
		for (const theme of ['light', 'dark']) out.set(`readme-${name}-${theme}.svg`, draw(THEMES[theme]));
	}
	return out;
}

/**
 * The manifest text for rendered visuals: each repo path and the SHA-256 of its bytes.
 *
 * Args:
 *     svgs: the Map renderVisuals returns
 *
 * Returns:
 *     the manifest as JSON text, ending in a newline
 */
export function visualsManifest(svgs) {
	const files = {};
	for (const [name, svg] of svgs) files[`${REPO_DIR}/${name}`] = crypto.createHash('sha256').update(svg, 'utf8').digest('hex');
	return `${JSON.stringify({ files }, null, 2)}\n`;
}

function main(argv) {
	let out = OUT_DIR;
	for (let i = 0; i < argv.length; i++) {
		if (argv[i] === '--out' && argv[i + 1] && !argv[i + 1].startsWith('--')) out = path.resolve(argv[++i]);
		else {
			process.stderr.write('usage: node scripts/build-readme-visuals.mjs [--out <dir>]\n');
			return 2;
		}
	}
	const svgs = renderVisuals();
	fs.mkdirSync(out, { recursive: true });
	for (const [name, svg] of svgs) fs.writeFileSync(path.join(out, name), svg);
	fs.writeFileSync(path.join(out, MANIFEST_NAME), visualsManifest(svgs));
	console.log(`build-readme-visuals: wrote ${svgs.size} SVGs and ${MANIFEST_NAME}`);
	return 0;
}

if (isMain(import.meta.url, process.argv[1])) process.exitCode = main(process.argv.slice(2));
