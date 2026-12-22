// Bespoke PR visuals and the Flowers First release-notes standard (from 2.4.1; 2.4.0 and earlier are grandfathered).
// L1.5 (visuals.mjs): a release shows 2 to 6 pictures, each drawn for this change: no 3-box template with new words, no
// two pictures of one layout, no layout a prior release already used. L1.6 (release-notes audit): the headline names
// what a person gets (flowers first); counters and plumbing sit below it (dirt and grass below), warn-only while it soaks.
import { test } from './harness.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import kitTemp from '../project/.claude/kit-temp.cjs';
import * as V from '../user/kit-tools/audits/visuals.mjs';

kitTemp.sessionRoot();
const read = (p) => fs.readFileSync(path.resolve(p), 'utf8');
const NOTES_AUDIT = path.resolve('user/skills/release-notes/audit.mjs');
const PIN = 'a'.repeat(40);

// ---- SVG fixtures: drawn the way the real files are, so the checks are measured on the shapes they will meet ----
const head = (w, h) => `<svg xmlns="http://www.w3.org/2000/svg" width="${w}" height="${h}" viewBox="0 0 ${w} ${h}"><title>t</title><desc>d</desc><defs><linearGradient id="g"><stop offset="0" stop-color="#000"/></linearGradient></defs><rect width="${w}" height="${h}" rx="14" fill="url(#g)"/>`;
const T = (x, y, s) => `<text x="${x}" y="${y}">${s}</text>`;
// The lazy template: three equal tiles in a row, an accent strip on each, a counter in each (v2.3.3 to v2.3.6 patch overviews).
const lazy3 = (words, dx = 0, dy = 0) => head(920, 440) + [36, 328, 620].map((x, i) => `<rect x="${x + dx}" y="${96 + dy}" width="268" height="92" rx="10"/><rect x="${x + dx}" y="${96 + dy}" width="268" height="5" rx="2"/>${T(x + 18 + dx, 128 + dy, words[i])}`).join('') + '</svg>';
// A drawn flow: boxes of different sizes joined by arrows.
const flow = (dx = 0, dy = 0) => head(920, 440)
	+ `<rect x="${40 + dx}" y="${60 + dy}" width="180" height="70" rx="8"/><rect x="${300 + dx}" y="${60 + dy}" width="260" height="110" rx="8"/><rect x="${640 + dx}" y="${100 + dy}" width="150" height="60" rx="8"/>`
	+ `<path d="M ${220 + dx} ${95 + dy} L ${300 + dx} ${115 + dy} M ${560 + dx} ${115 + dy} L ${640 + dx} ${130 + dy}" stroke="#000"/><circle cx="${430 + dx}" cy="${300 + dy}" r="40"/><line x1="${430 + dx}" y1="${170 + dy}" x2="${430 + dx}" y2="${260 + dy}"/></svg>`;
// A vertical bar chart: same widths, different heights, nothing else.
const bars = (hs) => head(920, 440) + hs.map((h, i) => `<rect x="${80 + i * 120}" y="${400 - h}" width="80" height="${h}"/>`).join('') + '</svg>';
// KPI tiles over a bar chart: three tiles as in the lazy template, plus a chart drawn under them.
const kpiOverBars = () => lazy3(['1.2 s -> 0.4 s', '98.1 %', '$3.10']).replace('</svg>', '<rect x="60" y="260" width="60" height="120"/><rect x="160" y="300" width="60" height="80"/><rect x="260" y="200" width="60" height="180"/></svg>');
const kpiOneBar = () => lazy3(['1.2 s -> 0.4 s', '98.1 %', '$3.10']).replace('</svg>', '<rect x="60" y="260" width="60" height="120"/></svg>');

// why: guards rule:post-merge-check (the canonical skeleton is what two pictures are compared on: words, titles and a shift do not change it)
test('the canonical skeleton ignores text, title, desc and a whole-picture shift, so a re-worded or moved clone compares as 1.000', () => {
	assert.equal(typeof V.svgSkeleton, 'function', 'visuals.mjs exports svgSkeleton');
	assert.equal(typeof V.skeletonJaccard, 'function', 'visuals.mjs exports skeletonJaccard');
	const a = lazy3(['3833 -> 3850', 'Shadow allowlist 4', 'Day cap 12']);
	const b = lazy3(['Faster resume', 'Fewer retries', 'Safer writes']);
	assert.equal(V.skeletonJaccard(a, b), 1, 'text edits alone leave the skeleton unchanged');
	assert.equal(V.skeletonJaccard(a, lazy3(['x', 'y', 'z'], 37, 21)), 1, 'a shift of the whole drawing is the same skeleton');
	assert.ok(V.svgSkeleton(a).size >= 6, 'the tiles and strips are in the skeleton');
	assert.ok(V.skeletonJaccard(a, flow()) < 0.85, 'a drawn flow is not the 3-box layout');
	assert.ok(V.skeletonJaccard(flow(), flow(37, 21)) === 1, 'a drawn flow shifted is still itself');
	assert.ok(V.skeletonJaccard(flow(), bars([100, 200, 150])) < 0.85, 'a flow and a bar chart differ');
});

// why: guards rule:post-merge-check (the lazy 3-box template is refused; a bar chart, a drawn flow and a KPI strip over a chart are not)
test('lazyBoxGridFault refuses 3 equal boxes with no connector, and passes bar charts, flows and KPI tiles over a chart', () => {
	assert.equal(typeof V.lazyBoxGridFault, 'function', 'visuals.mjs exports lazyBoxGridFault');
	assert.match(String(V.lazyBoxGridFault(lazy3(['a', 'b', 'c']))), /3|box/i, 'the 3-box template is refused with a reason');
	assert.equal(V.lazyBoxGridFault(flow()), null, 'a drawn flow with arrows is bespoke');
	for (const hs of [[100, 200, 150], [120, 120, 240], [60, 90, 120, 150, 180]]) assert.equal(V.lazyBoxGridFault(bars(hs)), null, `a bar chart of ${hs.join(',')} is not a box grid`);
	assert.equal(V.lazyBoxGridFault(kpiOverBars()), null, 'KPI tiles over a drawn chart are exempt');
	assert.match(String(V.lazyBoxGridFault(kpiOneBar())), /3|box/i, 'one stray bar does not make a chart: the tiles stay a lazy grid');
	assert.match(String(V.lazyBoxGridFault(lazy3(['a', 'b', 'c']).replace('</svg>', '<rect x="1" y="1" width="268" height="92"/></svg>'))), /box/i, 'four equal boxes are refused too');
});

// why: guards rule:post-merge-check (L1.5: from 2.4.1 a release shows 2 to 6 pictures; 2.4.0 and earlier keep their old rule)
test('bespokeVisualFaults needs 2 to 6 pictures from 2.4.1 and leaves 2.4.0 and earlier alone', () => {
	assert.equal(typeof V.bespokeVisualFaults, 'function', 'visuals.mjs exports bespokeVisualFaults');
	const p = (n) => Array.from({ length: n }, (_, i) => `docs/visuals/v2.4.1-p${i}.svg`);
	const svgs = Object.fromEntries(p(7).map((r, i) => [r, flow(i * 16, 0).replace('<circle', `<circle data-n="${i}"`).replace('r="40"', `r="${40 + i * 16}"`)]));
	assert.match(V.bespokeVisualFaults({ visualPaths: p(1), version: '2.4.1', svgs }).join('; '), /L1\.5.*at least 2/);
	assert.match(V.bespokeVisualFaults({ visualPaths: [], version: '2.4.1', svgs }).join('; '), /L1\.5.*at least 2/);
	assert.match(V.bespokeVisualFaults({ visualPaths: p(7), version: '2.4.1', svgs }).join('; '), /L1\.5.*over 6/);
	assert.deepEqual(V.bespokeVisualFaults({ visualPaths: [p(1)[0]], version: '2.4.0', svgs }), [], '2.4.0 is grandfathered');
	assert.deepEqual(V.bespokeVisualFaults({ visualPaths: [p(1)[0]], version: 'v2.3.6', svgs }), [], '2.3.6 is grandfathered');
	assert.deepEqual(V.bespokeVisualFaults({ visualPaths: [], version: '1.58.0', svgs }), [], 'a 1.x release is untouched');
	assert.deepEqual(V.bespokeVisualFaults({ visualPaths: p(2).concat(p(4).slice(2)), version: 'v2.5.0', svgs: Object.fromEntries(p(4).map((r, i) => [r, bars([60 + i * 40, 90, 150 - i * 20, 200])])) }), [], 'four distinct bar charts pass');
});

// why: guards rule:post-merge-check (L1.5: a re-worded copy of the 3-box template, or two pictures of one layout, is refused)
test('bespokeVisualFaults refuses the lazy 3-box template, two pictures of one layout, and a layout a prior release used', () => {
	assert.equal(typeof V.bespokeVisualFaults, 'function', 'visuals.mjs exports bespokeVisualFaults');
	const A = 'docs/visuals/v2.4.1-a.svg';
	const B = 'docs/visuals/v2.4.1-b.svg';
	const lazyOne = V.bespokeVisualFaults({ visualPaths: [A, B], version: '2.4.1', svgs: { [A]: lazy3(['a', 'b', 'c']), [B]: flow() } });
	assert.match(lazyOne.join('; '), new RegExp(`${A}.*box`), 'the lazy picture is named');
	assert.ok(!lazyOne.join('; ').includes(B), 'the drawn flow is not named');
	const clone = V.bespokeVisualFaults({ visualPaths: [A, B], version: '2.4.1', svgs: { [A]: flow(), [B]: flow(40, 24).replace('r="40"', 'r="41"') } });
	assert.match(clone.join('; '), /L1\.5.*same layout|L1\.5.*skeleton/i, 'two pictures of one layout in one release');
	const prior = V.bespokeVisualFaults({ visualPaths: [A, B], version: '2.4.1', svgs: { [A]: flow(), [B]: bars([80, 200, 120]) }, priorSvgs: { 'docs/visuals/v2.3.9-x.svg': flow(8, 8) } });
	assert.match(prior.join('; '), new RegExp(`${A}.*v2\\.3\\.9-x\\.svg`), 'a prior release layout is named');
	assert.deepEqual(V.bespokeVisualFaults({ visualPaths: [A, B], version: '2.4.1', svgs: { [A]: flow(), [B]: bars([80, 200, 120]) }, priorSvgs: { 'docs/visuals/v2.3.9-x.svg': bars([80, 200, 120, 40, 90]) } }), [], 'a different layout from the prior one passes');
	const kpi = V.bespokeVisualFaults({ visualPaths: [A, B], version: '2.4.1', svgs: { [A]: kpiOverBars(), [B]: flow() } });
	assert.deepEqual(kpi, [], 'a KPI strip over a chart is exempt from the box check');
	const twoKpi = V.bespokeVisualFaults({ visualPaths: [A, B], version: '2.4.1', svgs: { [A]: kpiOverBars(), [B]: kpiOverBars() } });
	assert.match(twoKpi.join('; '), /L1\.5/, 'but two KPI strips of one layout are still one layout');
});

// why: guards rule:post-merge-check (measured on the repo's own files: no false alarm on a drawn picture, every lazy overview caught)
test('the checks hold on the repo files: 0 false alarms on drawn visuals, the 4 lazy patch overviews refused', () => {
	assert.equal(typeof V.bespokeVisualFaults, 'function', 'visuals.mjs exports bespokeVisualFaults');
	const dir = path.resolve('docs/visuals');
	const drawn = fs.readdirSync(dir).filter((f) => /^readme-.*\.svg$/.test(f)).map((f) => path.join(dir, f))
		.concat(fs.existsSync(path.join(dir, 'feat')) ? fs.readdirSync(path.join(dir, 'feat'), { recursive: true }).filter((f) => /\.svg$/.test(f)).map((f) => path.join(dir, 'feat', f)) : []);
	assert.ok(drawn.length >= 8, `found ${drawn.length} drawn visuals`);
	for (const f of drawn) assert.equal(V.lazyBoxGridFault(fs.readFileSync(f, 'utf8')), null, `${path.relative(dir, f)} is a drawn picture`);
	const lazy = ['v2.3.3', 'v2.3.4', 'v2.3.5', 'v2.3.6'].map((v) => fs.readFileSync(path.join(dir, `${v}-patch-overview.svg`), 'utf8'));
	for (const s of lazy) assert.ok(V.lazyBoxGridFault(s), 'a lazy patch overview is refused');
	for (const s of lazy.slice(1)) assert.ok(V.skeletonJaccard(lazy[0], s) >= 0.85, 'the lazy overviews share one skeleton');
});

// why: guards rule:post-merge-check (L1.5 reads the pictures a dual PR body or release notes pin, only from 2.4.1, and a fold never doubles the fault)
test('checkSection in pictures shape applies L1.5 from 2.4.1 and a folded section gets its one fold fault, not a second', () => {
	const pic = (n) => `![Chart: picture ${n}](https://github.com/o/r/raw/${PIN}/docs/visuals/v2.4.1-p${n}.svg)`;
	const open = (...n) => `### Visuals\n\nA person now waits less.\n\n${n.map(pic).join('\n\n')}\n`;
	const opts = (version) => ({ require: true, pictures: true, repo: 'o/r', version });
	const one = V.checkSection(open(1), '###', opts('2.4.1'));
	assert.ok(one.some((f) => /L1\.5.*at least 2/.test(f)), `one picture is refused at 2.4.1: ${one.join('; ')}`);
	assert.ok(!V.checkSection(open(1), '###', opts('2.4.0')).some((f) => /L1\.5/.test(f)), '2.4.0 is grandfathered');
	assert.ok(!V.checkSection(open(1), '###', { require: true, pictures: true, repo: 'o/r' }).some((f) => /L1\.5/.test(f)), 'no version, no L1.5');
	assert.ok(!V.checkSection(open(1, 2), '###', opts('2.4.1')).some((f) => /L1\.5.*at least 2/.test(f)), 'two pictures meet the floor');
	const folded = `<details>\n<summary>Visuals: a person waits less</summary>\n\nA person now waits less.\n\n${pic(1)}\n\n${pic(2)}\n</details>\n`;
	const faults = V.checkSection(folded, '###', opts('2.4.1'));
	assert.equal(faults.filter((f) => /open, never folded/.test(f)).length, 1, 'one fold fault');
	assert.ok(!faults.some((f) => /L1\.5.*at least 2/.test(f)), 'the folded pair still counts as 2 pictures');
});

// ---- release notes: Flowers First ----
const FILLER = 'Existing settings, saved sessions and project files keep working as they did, so you can update at any time without a migration step or any change to how you work today. Nothing needs to be re-run, re-saved or re-approved after the update, and each change can be switched off again by going back to the previous version if you prefer to wait.';
function notes({ title = 'Faster Cold Starts', lead = 'Sessions start in under half a second, down from two seconds, on a cold machine', caption = 'A cold session opens in a fraction of the time it took before.', supporting = ['Shadow allowlist checks and day cap limits are documented for operators'], plumbingFirst = false } = {}) {
	const items = plumbingFirst ? ['Shadow allowlist rows and day cap limits are now documented for operators', lead] : [lead, 'Large projects resume without reading every file again on each launch'];
	const sup = supporting.length ? `\n### Supporting changes\n\n${supporting.map((s) => `- ${s}`).join('\n')}\n` : '';
	return `# Bedrock: ${title} (v2.4.1)\n\n## Visuals\n\n${caption}\n\n![Chart: before and after](https://github.com/o/r/raw/${PIN}/docs/visuals/v2.4.1-a.svg)\n\n![Chart: how it works](https://github.com/o/r/raw/${PIN}/docs/visuals/v2.4.1-b.svg)\n\n## What's new\n\n${items.map((s) => `- ${s}`).join('\n')}\n${sup}\n## Upgrading & safety\n\n${FILLER}\n\n[Full changelog](https://github.com/o/r/blob/main/CHANGELOG.md)\n`;
}
function audit(text, version = '2.4.1', extra = [], opts = {}) {
	const dir = opts.dir || kitTemp.makeTemp('pvb-');
	if (opts.writeSvgs !== false) {
		const vis = path.join(dir, 'docs', 'visuals');
		fs.mkdirSync(vis, { recursive: true });
		fs.writeFileSync(path.join(vis, 'v2.4.1-a.svg'), flow());
		fs.writeFileSync(path.join(vis, 'v2.4.1-b.svg'), bars([80, 200, 120]));
	}
	const notePath = path.join(opts.cwd || dir, 'notes.md');
	fs.writeFileSync(notePath, text);
	return spawnSync(process.execPath, [NOTES_AUDIT, notePath, version, ...extra], { encoding: 'utf8', cwd: opts.cwd || dir });
}

// why: guards rule:post-merge-check (the fixture itself is a clean v2 release note, so every later result is about L1.6 and nothing else)
test('a flowers-first release note with its plumbing under Supporting changes passes with no warning', () => {
	const r = audit(notes());
	assert.equal(r.status, 0, r.stdout + r.stderr);
	assert.doesNotMatch(r.stderr, /L1\.6/, 'no shadow row');
});

// why: guards rule:post-merge-check (L1.6: a plumbing lead is named, warn-only while the gate soaks, and fails only when enforce is asked for)
test('a plumbing headline warns in shadow, stays exit 0, and fails with --flowers-enforce', () => {
	const bad = notes({ plumbingFirst: true });
	const shadow = audit(bad);
	assert.equal(shadow.status, 0, 'warn-only: no exit change while it soaks');
	assert.match(shadow.stderr, /SHADOW .*L1\.6.*Flowers First/, shadow.stderr);
	const hard = audit(bad, '2.4.1', ['--flowers-enforce']);
	assert.equal(hard.status, 1);
	assert.match(hard.stdout, /L1\.6.*Flowers First/);
	const cap = audit(notes({ caption: 'Shadow allowlist rows and day cap limits are now listed.' }));
	assert.match(cap.stderr, /L1\.6.*caption/i, 'a plumbing Visuals caption warns too');
});

// why: guards rule:post-merge-check (L1.6: dirt and grass stay in the notes, below, and a plumbing bullet among the headline bullets is named)
test('plumbing belongs under Supporting changes: a plumbing bullet above the flowers is named, one below is not', () => {
	const mixed = audit(notes({ lead: 'Sessions start in under half a second on a cold machine', supporting: [] }).replace('- Large projects resume', '- Files changed counts now appear in every summary\n- Large projects resume'));
	assert.match(mixed.stderr, /L1\.6.*Supporting changes/, mixed.stderr);
	const below = audit(notes({ supporting: ['Files changed counts now appear in every summary', 'Shadow allowlist rows are documented'] }));
	assert.doesNotMatch(below.stderr, /L1\.6/);
	assert.equal(below.status, 0, below.stdout);
});

// why: guards rule:post-merge-check (L1.6: a build whose title names the plumbing leads with it; 2.4.0 and earlier are grandfathered)
// planted: {"file":"user/skills/release-notes/audit.mjs","was":"const semverFrom = (ver, floor) => {","to":"const semverFrom = () => true; const _unusedSemver = (ver, floor) => {"}
test('a title that names the plumbing exempts its lead, and 2.4.0 notes are not read by L1.6', () => {
	const own = audit(notes({ title: 'Shadow Allowlist Controls', plumbingFirst: true }));
	assert.doesNotMatch(own.stderr, /L1\.6/, own.stderr);
	const old = audit(notes({ plumbingFirst: true }).replace('(v2.4.1)', '(v2.4.0)'), '2.4.0');
	assert.doesNotMatch(old.stderr, /L1\.6/, 'grandfathered');
});

// why: guards rule:outward-acts (shadow soak stays owner-controlled: n >= 10 runs, no latch file an agent can write, no env bypass)
test('the L1.6 soak is warn-only for 10 runs with no rollback latch file and no environment bypass', () => {
	const src = read('user/skills/release-notes/audit.mjs');
	assert.match(src, /FLOWERS_FIRST_GATE_MODE = 'shadow'/);
	assert.match(src, /minRuns: 10/);
	assert.match(src, /rollbackLatchPath: null/);
	assert.match(src, /shadow-intake-168-pr-visuals-bespoke/);
	assert.doesNotMatch(src, /process\.env\.\w*(FLOWERS|L16)/i, 'no env bypass');
	const vis = read('user/kit-tools/audits/visuals.mjs');
	assert.doesNotMatch(vis, /process\.env\.\w*(BESPOKE|L15)/i, 'no env bypass in L1.5');
});

// why: guards rule:post-merge-check (the skill teaches the standard in words any project can use, not this kit's own names)
test('the release-notes skill states Flowers First, Dirt and Grass Below and 2 bespoke visuals in portable words', () => {
	const md = read('user/skills/release-notes/SKILL.md');
	const line = md.split('\n').find((l) => /Flowers First/.test(l));
	assert.ok(line, 'a Flowers First rule line');
	assert.match(line, /Dirt & Grass Below/);
	assert.match(line, /2\.4\.1/);
	assert.match(line, /Supporting changes/);
	assert.doesNotMatch(line, /Bedrock|Method-Kit|kit\.config|\.kit\//, 'portable vocabulary');
	const vis = md.split('\n').find((l) => /bespoke/i.test(l));
	assert.ok(vis, 'a bespoke visuals rule line');
	assert.match(vis, /2 to 6|at least 2/);
	assert.doesNotMatch(vis, /Bedrock|Method-Kit|kit\.config/);
	assert.doesNotMatch(md, /\u2192|\u2190|\u2194/, 'ASCII arrows only');
	// R9-F3 / R4-F6: Visuals rule aligns with pr-body/SKILL.md (Dual Card open, legacy Value Card folded, .png/.svg charts).
	const visualsRule = md.split('\n').find((l) => /^- \*\*Visuals:\*\*/.test(l));
	assert.ok(visualsRule, 'Visuals rule line present');
	assert.match(visualsRule, /Dual Card.*always stays open/i);
	assert.match(visualsRule, /Value Card.*fold/i);
	assert.match(visualsRule, /\.png.*or.*\.svg.*chart/i);
});

// why: catches regression in R4-F5/R5-F2/R9-F4 (HEAD fallback + unreadable-SVG fault), R5-F4 (case-insensitive dedup), and R3-F8 (SVG security & 0-size connectors)
test('L1.5 bespoke visuals enforce HEAD fallback, unreadable fault, case-insensitive dedup, and SVG hardening', () => {
	assert.equal(typeof V.bespokeVisualFaults, 'function', 'visuals.mjs exports bespokeVisualFaults');
	const A = 'docs/visuals/v2.4.1-a.svg';
	const B = 'docs/visuals/v2.4.1-b.svg';

	// R5-F4: case-insensitive deduplication before BESPOKE_MIN and duplicate fault.
	const dup = V.bespokeVisualFaults({ visualPaths: [A, 'docs/visuals/V2.4.1-A.SVG'], version: '2.4.1', svgs: { [A]: flow() } });
	assert.ok(dup.some((f) => /duplicate visual path/i.test(f)), `expected duplicate fault: ${dup.join('; ')}`);
	assert.ok(dup.some((f) => /at least 2/i.test(f)), `expected count floor after dedup: ${dup.join('; ')}`);

	// R3-F8: reject '..' traversal in visualRel.
	const trav = V.bespokeVisualFaults({ visualPaths: ['docs/visuals/../secret.svg', B], version: '2.4.1', svgs: { [B]: flow() } });
	assert.ok(trav.some((f) => /invalid visual path/i.test(f)), `expected traversal rejection: ${trav.join('; ')}`);

	// R3-F8: 0-size connectors do not defeat lazyBoxGridFault.
	const fakeCircle = lazy3(['a', 'b', 'c']).replace('</svg>', '<circle cx="10" cy="10" r="0"/></svg>');
	const fakeLine = lazy3(['a', 'b', 'c']).replace('</svg>', '<line x1="10" y1="10" x2="10" y2="10"/></svg>');
	const fakePath = lazy3(['a', 'b', 'c']).replace('</svg>', '<path d="M 10 10 L 10 10"/></svg>');
	assert.ok(V.lazyBoxGridFault(fakeCircle), '0-radius circle must not bypass lazyBoxGridFault');
	assert.ok(V.lazyBoxGridFault(fakeLine), '0-length line must not bypass lazyBoxGridFault');
	assert.ok(V.lazyBoxGridFault(fakePath), '0-size path must not bypass lazyBoxGridFault');

	// R3-F8: reject non-ASCII, active content (<script>, <foreignObject>, on*=), <use>, and empty skeleton.
	const badCases = [
		['non-ASCII', flow().replace('</svg>', '<text>hi \u2014 there</text></svg>'), /non-ASCII/i],
		['script tag', flow().replace('</svg>', '<script>alert(1)</script></svg>'), /active content/i],
		['foreignObject', flow().replace('</svg>', '<foreignObject width="10" height="10"></foreignObject></svg>'), /active content/i],
		['on* handler', flow().replace('<svg ', '<svg onload="alert(1)" '), /active content/i],
		['use element', flow().replace('</svg>', '<use href="#x"/></svg>'), /<use>/i],
		['empty skeleton', '<svg xmlns="http://www.w3.org/2000/svg" width="100" height="100"><text x="5" y="20">words only</text></svg>', /empty shape skeleton/i],
	];
	for (const [label, badSvg, pat] of badCases) {
		const res = V.bespokeVisualFaults({ visualPaths: [A, B], version: '2.4.1', svgs: { [A]: badSvg, [B]: bars([80, 200, 120]) } });
		assert.ok(res.some((f) => pat.test(f)), `${label} should fail L1.5: ${res.join('; ')}`);
	}

	// R4-F5 / R5-F2 / R9-F4: missing SVG fails closed; committed SVG deleted from working tree falls back to HEAD.
	const dir = kitTemp.makeTemp('pvb-git-');
	assert.equal(spawnSync('git', ['init', '-q', '-b', 'main'], { cwd: dir }).status, 0);
	assert.equal(spawnSync('git', ['config', 'user.email', 'test@example.com'], { cwd: dir }).status, 0);
	assert.equal(spawnSync('git', ['config', 'user.name', 'Test'], { cwd: dir }).status, 0);
	const visDir = path.join(dir, 'docs', 'visuals');
	fs.mkdirSync(visDir, { recursive: true });
	fs.writeFileSync(path.join(visDir, 'v2.4.1-a.svg'), flow());
	fs.writeFileSync(path.join(visDir, 'v2.4.1-b.svg'), bars([80, 200, 120]));
	assert.equal(spawnSync('git', ['add', 'docs/visuals'], { cwd: dir }).status, 0);
	assert.equal(spawnSync('git', ['commit', '-q', '-m', 'add visuals'], { cwd: dir }).status, 0);
	// Delete working-tree copy of A: git show HEAD:docs/visuals/v2.4.1-a.svg fallback must succeed.
	fs.unlinkSync(path.join(visDir, 'v2.4.1-a.svg'));
	assert.deepEqual(V.bespokeVisualFaults({ visualPaths: [A, B], version: '2.4.1', root: dir }), [], 'HEAD fallback reads deleted working-tree SVG');
	// Uncommitted missing SVG C must emit L1.5 unreadable fault.
	const missing = V.bespokeVisualFaults({ visualPaths: ['docs/visuals/v2.4.1-missing.svg', B], version: '2.4.1', root: dir });
	assert.ok(missing.some((f) => /L1\.5.*unreadable/i.test(f)), `missing SVG must emit unreadable fault: ${missing.join('; ')}`);
});

// why: catches regression in R9-F1 (omitted Visuals on >=2.4.1), R3-F6 (control chars + \x7F in plain), and R4-F4/R5-F5/R5-F6/R9-F2/R9-F5
test('release-notes audit enforces required Visuals >=2.4.1, control-char ASCII, cardFormat value opt-out, plumbingIsHeadline, git root, and exact caption line', () => {
	// R9-F1: >= 2.4.1 Release Notes v2 with ## Visuals omitted must fail closed.
	const noVis = notes().replace(/## Visuals[\s\S]*?(?=## What's new)/, '');
	const rNoVis = audit(noVis);
	assert.equal(rNoVis.status, 1, `omitted Visuals must fail: ${rNoVis.stdout}`);
	assert.match(rNoVis.stdout, /Visuals: no section found/);

	// R3-F6: control chars (\t, \x7F) rejected and \x7F stripped in plain() attribution detection.
	const withTab = audit(notes().replace('cold machine', 'cold\tmachine'));
	assert.equal(withTab.status, 1, 'tab must be rejected');
	assert.match(withTab.stdout, /non-ASCII/);
	const withDelAttr = audit(notes().replace('cold machine', 'cold machine\nRe\x7Fquested by Pat'));
	assert.equal(withDelAttr.status, 1, 'DEL + attribution must fail');
	assert.match(withDelAttr.stdout, /attribution block/);

	// R4-F4: kit.config.json cardFormat "value" skips L1.5 and L1.6.
	const valDir = kitTemp.makeTemp('pvb-val-');
	fs.writeFileSync(path.join(valDir, 'kit.config.json'), JSON.stringify({ cardFormat: 'value' }));
	const rVal = audit(noVis.replace('Sessions start in under half a second, down from two seconds, on a cold machine', 'Shadow allowlist rows and day cap limits are now documented for operators'), '2.4.1', ['--flowers-enforce'], { dir: valDir, writeSvgs: false });
	assert.doesNotMatch(rVal.stdout, /Visuals: no section found|L1\.5|L1\.6/, `cardFormat value must skip L1.5/L1.6: ${rVal.stdout}`);

	// R5-F5: hoisted record honors plumbingIsHeadline: true, and 3-char PLUMBING prefix (CI) exempts.
	const recDir = kitTemp.makeTemp('pvb-rec-');
	fs.mkdirSync(path.join(recDir, 'docs', 'builds'), { recursive: true });
	fs.writeFileSync(path.join(recDir, 'docs', 'builds', '2.4.1.json'), JSON.stringify({ plumbingIsHeadline: true }));
	const rPlumbFlag = audit(notes({ plumbingFirst: true }), '2.4.1', ['--flowers-enforce'], { dir: recDir });
	assert.equal(rPlumbFlag.status, 0, `plumbingIsHeadline record must exempt L1.6: ${rPlumbFlag.stdout}${rPlumbFlag.stderr}`);
	const rCiPrefix = audit(notes({ title: 'CI Speedup', lead: 'CI checks now finish twice as fast for every branch' }), '2.4.1', ['--flowers-enforce']);
	assert.equal(rCiPrefix.status, 0, `short CI prefix in title must exempt L1.6: ${rCiPrefix.stdout}${rCiPrefix.stderr}`);

	// R5-F6 / R9-F2 / R9-F5: git toplevel root resolution from subdir, trailing heading spaces, CR line endings, exact caption line number.
	const subRepo = kitTemp.makeTemp('pvb-sub-');
	assert.equal(spawnSync('git', ['init', '-q', '-b', 'main'], { cwd: subRepo }).status, 0);
	const subDir = path.join(subRepo, 'nested', 'dir');
	fs.mkdirSync(subDir, { recursive: true });
	const crAndTrail = notes({ caption: 'Shadow allowlist rows and day cap limits are listed.' })
		.replace("## Visuals\n", "## Visuals   \n")
		.replace("## What's new\n", "## What's new  \n")
		.replace("## Upgrading & safety\n", "## Upgrading & safety  \n")
		.replace(/\n/g, '\r');
	const rSub = audit(crAndTrail, '2.4.1', ['--flowers-enforce'], { dir: subRepo, cwd: subDir });
	assert.equal(rSub.status, 1, rSub.stdout);
	// Caption is on line 5 (1: H1, 2: blank, 3: ## Visuals, 4: blank, 5: caption).
	assert.match(rSub.stdout, /^line 5: L1\.6 Flowers First: the Visuals caption/m, `expected exact line 5:\n${rSub.stdout}`);
});

// ---- twin parity (hard fail if marker missing or twins drift) ----
const TWINS = [
	['user/kit-tools/audits/visuals.mjs', 'project/.claude/visuals.mjs', 'skeletonJaccard'],
	['user/skills/release-notes/SKILL.md', 'project/.agents/skills/release-notes/SKILL.md', 'Flowers First'],
	['user/skills/release-notes/audit.mjs', 'project/.agents/skills/release-notes/audit.mjs', 'FLOWERS_FIRST_GATE_MODE'],
];
// why: guards rule:post-merge-check (each Owner-terminal twin stays byte-identical with its user copy)
for (const [user, proj, marker] of TWINS) {
	test(`twin parity: ${proj} matches ${user}`, () => {
		const projText = read(proj);
		const userText = read(user);
		assert.ok(projText.includes(marker), `${proj} is missing expected marker ${marker}`);
		assert.equal(projText, userText, 'twins are byte-identical');
	});
}
