// Tests for the live release visuals gate (REL-SVG): the twin releaseVisualsFaults() / listReleaseVisualsAtTag() in
// project/.claude/release-check.mjs and user/kit-tools/merge-gate.mjs, and how each is wired into its release check.
// The release notes go live after the merge, so their pictures must be pinned to the tag's own commit and cover every
// v<ver> picture that commit holds; docs/builds/<ver>.json is written before the merge and holds the PR's sha.
import { test } from './harness.mjs';
import { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import kitTemp from '../project/.claude/kit-temp.cjs';
import * as mg from '../user/kit-tools/merge-gate.mjs';
import * as rc from '../project/.claude/release-check.mjs';

const KIT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const MG_FILE = path.join(KIT, 'user/kit-tools/merge-gate.mjs');
const RC_FILE = path.join(KIT, 'project/.claude/release-check.mjs');
const AUDIT = path.join(KIT, 'user/skills/release-notes/audit.mjs');
const TEMPS = [];
const makeTemp = (prefix) => { const d = kitTemp.makeTemp(prefix); TEMPS.push(d); return d; };
after(() => { for (const d of TEMPS) kitTemp.removeTemp(d); });

const SLUG = 'o/r';
const TAG_SHA = '1234567890abcdef1234567890abcdef12345678';
const PR_SHA = '740e84370000000000000000000000000000beef';
const VER = '2.6.1';
const P1 = 'docs/visuals/v2.6.1-first.svg';
const P2 = 'docs/visuals/v2.6.1/second.png';
const PATHS = [P1, P2];
const pin = (p, sha = TAG_SHA, slug = SLUG) => `https://github.com/${slug}/raw/${sha}/${p}`;
const embed = (p, alt = 'Chart: a picture', sha = TAG_SHA) => `![${alt}](${pin(p, sha)})`;

// A v2 notes body that passes the gate; a test changes one thing.
const notes = ({ pre = '', section = `One caption line for the pictures.\n\n${embed(P1)}\n\n${embed(P2)}\n`, post = '## Upgrading & safety\n\nNothing to do.\n' } = {}) =>
	`# Methodology Kit: Visual Gate (v${VER})\n\n${pre}## What's new\n\n- A thing.\n\n## Visuals\n\n${section}\n${post}`;
const faultsOf = (body, extra = {}, mod = mg) => {
	assert.equal(typeof mod.releaseVisualsFaults, 'function', 'releaseVisualsFaults is exported');
	return mod.releaseVisualsFaults({ body, version: VER, slug: SLUG, sha: TAG_SHA, paths: PATHS, ...extra });
};

// ---- the twin: one text in two standalone scripts --------------------------------------------------------------------

const blockOf = (file) => {
	const s = fs.readFileSync(file, 'utf8').replace(/\r\n/g, '\n');
	const a = s.indexOf('// REL-SVG twin begin');
	const b = s.indexOf('// REL-SVG twin end');
	assert.ok(a >= 0 && b > a, `${path.relative(KIT, file)} holds the REL-SVG twin block`);
	assert.equal(s.indexOf('// REL-SVG twin begin', a + 1), -1, 'one twin block per file');
	return s.slice(a, b + '// REL-SVG twin end'.length);
};

// why: guards rule:post-merge-check (the two gates must judge the notes the same way)
test('REL-SVG twin: release-check.mjs and merge-gate.mjs hold the same text, byte for byte', () => {
	const a = blockOf(MG_FILE);
	const b = blockOf(RC_FILE);
	assert.equal(a, b, 'the twin block differs between merge-gate.mjs and release-check.mjs');
	assert.ok(/^[\x09\x0a\x20-\x7e]*$/.test(a), 'the twin block is plain ASCII');
});

// why: guards rule:post-merge-check (a twin that only matches as text could still diverge in what it does)
test('REL-SVG twin: both modules export the same functions and give the same answers', () => {
	for (const m of [mg, rc]) {
		for (const name of ['releaseVisualsFaults', 'listReleaseVisualsAtTag', 'releaseVisualsApplies']) assert.equal(typeof m[name], 'function', `${name} is exported`);
		assert.deepEqual(m.REL_VIS_FLOOR, [2, 6, 1]);
	}
	const bodies = [notes(), notes({ pre: '<!--\n' }), notes({ section: 'x\n' }), '', 'no sections here', notes({ section: `${embed(P1, 'Chart: a', PR_SHA)}\n` })];
	for (const body of bodies) assert.deepEqual(faultsOf(body, {}, rc), faultsOf(body, {}, mg));
	for (const v of ['2.6.0', '2.6.1', 'v2.6.2', '2.7.0', '3.0.0', '1.9.9', 'x', '']) assert.equal(rc.releaseVisualsApplies(v), mg.releaseVisualsApplies(v), v);
	const read = fakeTrees(['v2.6.1-a.svg', 'v2.6.1/b.png', 'readme-x.svg']).readTree;
	assert.deepEqual(rc.listReleaseVisualsAtTag(read, ROOT, VER), mg.listReleaseVisualsAtTag(read, ROOT, VER));
});

// why: guards rule:post-merge-check (releases shipped before the gate were pinned to a PR sha and are not re-judged)
test('the gate applies from 2.6.1 only, as a code constant', () => {
	for (const m of [mg, rc]) {
		assert.equal(typeof m.releaseVisualsApplies, 'function', 'releaseVisualsApplies is exported');
		assert.equal(m.releaseVisualsApplies('2.6.0'), false);
		assert.equal(m.releaseVisualsApplies('v2.6.0'), false);
		assert.equal(m.releaseVisualsApplies('2.6.1'), true);
		assert.equal(m.releaseVisualsApplies('v2.6.1'), true);
		assert.equal(m.releaseVisualsApplies('2.10.0'), true);
		assert.equal(m.releaseVisualsApplies('3.0.0'), true);
		assert.equal(m.releaseVisualsApplies('1.34.0'), false);
		assert.equal(m.releaseVisualsApplies('not-a-version'), false);
	}
	const src = fs.readFileSync(MG_FILE, 'utf8') + fs.readFileSync(RC_FILE, 'utf8');
	assert.doesNotMatch(src, /process\.env\.[A-Z_]*VIS/i, 'no environment switch for the visuals gate');
});

// ---- listReleaseVisualsAtTag ------------------------------------------------------------------------------------------

const ROOT = 'a'.repeat(40);
const DOCS = 'b'.repeat(40);
const VIS = 'c'.repeat(40);
const blob = (p) => ({ path: p, type: 'blob', sha: 'd'.repeat(40) });
// GitHub's tree API for root -> docs -> visuals; `names` are paths inside docs/visuals (deep read lists them whole).
function fakeTrees(names, { docs = true, visuals = true, truncatedDeep = false, fail = null } = {}) {
	const calls = [];
	const readTree = (sha, deep) => {
		calls.push([sha, deep]);
		if (fail === sha) return null;
		if (sha === ROOT) return { tree: docs ? [{ path: 'docs', type: 'tree', sha: DOCS }, blob('README.md')] : [blob('README.md')] };
		if (sha === DOCS) return { tree: visuals ? [{ path: 'visuals', type: 'tree', sha: VIS }, blob('notes.md')] : [blob('notes.md')] };
		if (sha === VIS) return { tree: names.map(blob), truncated: truncatedDeep };
		return null;
	};
	return { readTree, calls };
}

// why: guards rule:post-merge-check (the gate asks the tag's own tree, not a branch or the working copy)
test('listReleaseVisualsAtTag: .svg and .png under v<ver>- or v<ver>/, never readme-*, other versions or other types', () => {
	const names = ['v2.6.1-first.svg', 'v2.6.1/second.png', 'v2.6.1/deep/third.PNG', 'v2.6.1-chart.png', 'v2.6.1-notes.txt', 'v2.6.1.svg', 'v2.6.10-x.svg', 'v2.6.0-old.svg', 'readme-hero.svg', 'v2.6.1/readme-x.png', 'other.svg'];
	for (const m of [mg, rc]) {
		assert.equal(typeof m.listReleaseVisualsAtTag, 'function', 'listReleaseVisualsAtTag is exported');
		const { readTree } = fakeTrees(names);
		const r = m.listReleaseVisualsAtTag(readTree, ROOT, `v${VER}`);
		assert.equal(r.ok, true);
		assert.deepEqual(r.paths, ['docs/visuals/v2.6.1-chart.png', 'docs/visuals/v2.6.1-first.svg', 'docs/visuals/v2.6.1/deep/third.PNG', 'docs/visuals/v2.6.1/second.png']);
	}
});

// why: guards rule:post-merge-check (a tag with no picture asks for none; an unreadable tree never reads as "none")
test('listReleaseVisualsAtTag: no docs or no visuals folder is an empty list; an unreadable or truncated tree is a fault', () => {
	for (const m of [mg, rc]) {
		assert.equal(typeof m.listReleaseVisualsAtTag, 'function', 'listReleaseVisualsAtTag is exported');
		assert.deepEqual(m.listReleaseVisualsAtTag(fakeTrees([], { docs: false }).readTree, ROOT, VER), { ok: true, paths: [] });
		assert.deepEqual(m.listReleaseVisualsAtTag(fakeTrees([], { visuals: false }).readTree, ROOT, VER), { ok: true, paths: [] });
		assert.equal(m.listReleaseVisualsAtTag(fakeTrees(['v2.6.1-a.svg'], { truncatedDeep: true }).readTree, ROOT, VER).ok, false);
		for (const fail of [ROOT, DOCS, VIS]) {
			const r = m.listReleaseVisualsAtTag(fakeTrees(['v2.6.1-a.svg'], { fail }).readTree, ROOT, VER);
			assert.equal(r.ok, false, `an unreadable ${fail[0]} tree is a fault`);
			assert.match(r.why, /cannot be listed/);
		}
		assert.equal(m.listReleaseVisualsAtTag(fakeTrees([]).readTree, 'nope', VER).ok, false, 'no tree sha');
		assert.equal(m.listReleaseVisualsAtTag(fakeTrees([]).readTree, ROOT, 'main').ok, false, 'a version that is not X.Y.Z');
		// docs that is a file, not a folder
		const odd = (sha) => (sha === ROOT ? { tree: [blob('docs')] } : null);
		assert.equal(m.listReleaseVisualsAtTag(odd, ROOT, VER).ok, false);
		assert.equal(m.listReleaseVisualsAtTag(() => ({ tree: 'not a list' }), ROOT, VER).ok, false);
	}
});

// why: guards rule:post-merge-check (the deep read is the visuals folder only, so a big repo cannot truncate it)
test('listReleaseVisualsAtTag: reads root, docs and visuals one level each, and only visuals deep', () => {
	assert.equal(typeof mg.listReleaseVisualsAtTag, 'function', 'listReleaseVisualsAtTag is exported');
	const { readTree, calls } = fakeTrees(['v2.6.1-a.svg']);
	mg.listReleaseVisualsAtTag(readTree, ROOT, VER);
	assert.deepEqual(calls, [[ROOT, false], [DOCS, false], [VIS, true]]);
});

// ---- releaseVisualsFaults: the pass cases -----------------------------------------------------------------------------

// why: guards rule:post-merge-check
test('notes pinned to the tag commit, one picture each, alone in their paragraph, pass in both twins', () => {
	for (const m of [mg, rc]) {
		assert.deepEqual(faultsOf(notes(), {}, m), []);
		assert.deepEqual(faultsOf(notes().replace(/\n/g, '\r\n'), {}, m), [], 'CRLF notes read the same');
		assert.deepEqual(faultsOf(notes().replace(/\n/g, '\r'), {}, m), [], 'CR-only notes read the same');
		// GitHub names a repo without regard to case: the link may say it either way, the sha and path may not vary.
		assert.deepEqual(faultsOf(notes({ section: `cap\n\n![Chart: a](${pin(P1, TAG_SHA, 'O/R')})\n\n${embed(P2)}\n` }), {}, m), []);
		// A trailing caption, a heading below H2 and extra blank lines are not faults.
		assert.deepEqual(faultsOf(notes({ section: `Caption.\n\n\n${embed(P1)}\n\n### Detail\n\n${embed(P2)}\n\nMore words after.\n` }), {}, m), []);
	}
});

// why: guards rule:post-merge-check (a release that holds no v<ver> picture is not asked for any)
test('a tag with no v<ver> picture asks for nothing, whatever the notes say', () => {
	for (const m of [mg, rc]) {
		assert.equal(typeof m.releaseVisualsFaults, 'function', 'releaseVisualsFaults is exported');
		assert.deepEqual(m.releaseVisualsFaults({ body: '<!-- x -->\n```\n![x](y)', version: VER, slug: '', sha: 'nope', paths: [] }), []);
		assert.deepEqual(m.releaseVisualsFaults({ body: 'x', version: VER, slug: SLUG, sha: TAG_SHA, paths: undefined }), []);
	}
});

// ---- the root cause: a picture pinned to the wrong commit or host ---------------------------------------------------------

// why: guards rule:post-merge-check (docs/builds/<ver>.json holds the PR sha; the live notes must hold the tag's)
test('R2: a picture pinned to the PR sha, a branch, a short sha or an upper-case sha is refused, with the pin that fixes it', () => {
	for (const m of [mg, rc]) {
		const f = faultsOf(notes({ section: `cap\n\n${embed(P1, 'Chart: a', PR_SHA)}\n\n${embed(P2)}\n` }), {}, m);
		assert.equal(f.length, 2, f.join('\n'));
		assert.match(f[0], /pinned to 740e84370000, not v2\.6\.1's commit 1234567890ab: pin it to 1234567890abcdef1234567890abcdef12345678/); // pin: 2
		assert.match(f[1], /docs\/visuals\/v2\.6\.1-first\.svg is at v2\.6\.1 and not embedded: add /, 'the wrongly pinned picture does not count as embedded'); // pin: 2
		for (const bad of ['main', TAG_SHA.slice(0, 7), TAG_SHA.toUpperCase(), TAG_SHA.slice(0, 39), `${TAG_SHA}0`]) {
			const g = faultsOf(notes({ section: `cap\n\n${embed(P1, 'Chart: a', bad)}\n\n${embed(P2)}\n` }), {}, m);
			assert.ok(g.some((x) => /pinned to|not embedded/.test(x)), `${bad}: ${g.join('\n')}`);
		}
	}
});

// why: guards rule:post-merge-check (the audit's own link shape: github.com/<repo>/raw/<sha>/docs/visuals)
test('a raw.githubusercontent.com link, another repo, another host or another path is refused', () => {
	for (const m of [mg, rc]) {
		const cases = [
			[`![Chart: a](https://raw.githubusercontent.com/${SLUG}/${TAG_SHA}/${P1})`, /raw\.githubusercontent\.com is refused/],
			[`![Chart: a](http://github.com/${SLUG}/raw/${TAG_SHA}/${P1})`, /raw\.githubusercontent\.com is refused|a picture is a https/],
			[`![Chart: a](https://github.com/other/repo/raw/${TAG_SHA}/${P1})`, /a picture from other\/repo, not o\/r/],
			[`![Chart: a](https://github.com/${SLUG}/blob/${TAG_SHA}/${P1})`, /a picture is a https:\/\/github\.com/],
			[`![Chart: a](https://github.com/${SLUG}/raw/${TAG_SHA}/docs/visuals/v2.6.1-other.svg)`, /is not a v2\.6\.1 picture the tag holds/],
			[`![Chart: a](https://github.com/${SLUG}/raw/${TAG_SHA}/docs/visuals/v2.6.0-old.svg)`, /is not a v2\.6\.1 picture the tag holds/],
			[`![Chart: a](https://github.com/${SLUG}/raw/${TAG_SHA}/${P1.toUpperCase()})`, /is not a v2\.6\.1 picture the tag holds/],
			[`![Chart: a](https://github.com/${SLUG}/raw/${TAG_SHA}/../${P1})`, /is not a v2\.6\.1 picture the tag holds/],
		];
		for (const [line, why] of cases) {
			const f = faultsOf(notes({ section: `cap\n\n${line}\n\n${embed(P2)}\n` }), {}, m);
			assert.ok(f.some((x) => why.test(x)), `${line}\n${f.join('\n')}`);
			assert.ok(f.some((x) => /not embedded/.test(x)), 'the picture the tag holds is still not embedded');
		}
	}
});

// why: guards rule:post-merge-check (full coverage: every v<ver> picture the tag holds is in the notes)
test('a picture the tag holds that the notes leave out is named, with the link to add', () => {
	for (const m of [mg, rc]) {
		const f = faultsOf(notes({ section: `cap\n\n${embed(P1)}\n` }), {}, m);
		assert.equal(f.length, 1, f.join('\n'));
		assert.match(f[0], new RegExp(`${P2.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')} is at v2\\.6\\.1 and not embedded: add !\\[Chart: <what it shows>\\]\\(${pin(P2).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\)`));
	}
});

// why: guards rule:post-merge-check (release #1: a release with no Visuals section at all)
test('R1: notes with no "## Visuals" section, or two, are refused when the tag holds pictures', () => {
	for (const m of [mg, rc]) {
		const none = faultsOf('# Methodology Kit: Visual Gate (v2.6.1)\n\n## What\'s new\n\n- A thing.\n', {}, m);
		assert.equal(none.length, 1);
		assert.match(none[0], /0 "## Visuals" sections/);
		assert.match(none[0], new RegExp(pin(P1).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
		const two = faultsOf(`${notes()}\n## Visuals\n\n${embed(P1)}\n`, {}, m);
		assert.match(two.join('\n'), /2 "## Visuals" sections/);
		for (const lookalike of ['### Visuals', '# Visuals', '#Visuals', '   ## Visuals']) {
			const f = faultsOf(notes().replace('## Upgrading & safety', `${lookalike}\n\n## Upgrading & safety`), {}, m);
			assert.match(f.join('\n'), /only a plain "## Visuals" line starts the section/, lookalike);
		}
	}
});

// why: guards rule:post-merge-check (no repo name, no pin)
test('an empty or invalid repo name, or a tag sha that is not 40 lower-case hex, fails closed', () => {
	for (const m of [mg, rc]) {
		for (const slug of ['', undefined, null, 'o', 'o/', '/r', 'o/r/x', 'o r/x', 'o/r\n', '../r']) {
			const f = faultsOf(notes(), { slug }, m);
			assert.equal(f.length, 1, `${JSON.stringify(slug)}: ${f.join('\n')}`);
			assert.match(f[0], /repo is empty or not owner\/name/);
		}
		for (const sha of ['', undefined, 'abc', TAG_SHA.toUpperCase(), `${TAG_SHA}0`, 'g'.repeat(40)]) {
			const f = faultsOf(notes(), { sha }, m);
			assert.equal(f.length, 1, `${JSON.stringify(sha)}: ${f.join('\n')}`);
			assert.match(f[0], /not a full lowercase sha/);
		}
	}
});

// ---- the bypass matrix: a way to make the live notes look right while the page shows something else --------------------

const MATRIX = [
	// R2: the prefix and the section are held to "no <, no fence"
	['an HTML comment before the section', () => notes({ pre: '<!--\n' }), /a "<" at or before the end/],
	['an HTML comment that opens before and closes inside the section', () => notes({ pre: '<!--\n', section: `-->\n\n${embed(P1)}\n\n${embed(P2)}\n` }), /a "<"/],
	['a tag in the prefix', () => notes({ pre: '<div>\n\n' }), /a "<"/],
	['an autolink in the section', () => notes({ section: `<https://example.com>\n\n${embed(P1)}\n\n${embed(P2)}\n` }), /a "<"/],
	['an HTML image in the section', () => notes({ section: `<img src="x">\n\n${embed(P1)}\n\n${embed(P2)}\n` }), /a "<"/],
	['a backtick fence before the section', () => notes({ pre: '```\n' }), /a code fence/],
	['a tilde fence before the section', () => notes({ pre: '~~~\n' }), /a code fence/],
	['a long backtick fence, indented 3', () => notes({ pre: '   ````js\n' }), /a code fence/],
	['a fence opener that follows U+2028 on one line', () => notes({ pre: 'text\u2028```\n\n' }), /a code fence/],
	['a fence opener that follows U+2029 on one line', () => notes({ pre: 'text\u2029~~~\n\n' }), /a code fence/],
	['a fence inside the section', () => notes({ section: `cap\n\n\`\`\`\n${embed(P1)}\n\`\`\`\n\n${embed(P2)}\n` }), /a backtick inside|a code fence/],
	// R3: a narrow alt and a picture that is more than a picture
	['a "[" in the alt', () => notes({ section: `cap\n\n![Chart: a[b](${pin(P1)})\n\n${embed(P2)}\n` }), /sits alone in its own paragraph/],
	['a "]" in the alt', () => notes({ section: `cap\n\n![Chart: a]b](${pin(P1)})\n\n${embed(P2)}\n` }), /sits alone/],
	['a backslash in the alt', () => notes({ section: `cap\n\n![Chart: a\\](${pin(P1)})\n\n${embed(P2)}\n` }), /sits alone/],
	['a U+2028 in the alt', () => notes({ section: `cap\n\n![Chart: a\u2028b](${pin(P1)})\n\n${embed(P2)}\n` }), /sits alone|line separator/],
	['a U+2029 in the alt', () => notes({ section: `cap\n\n![Chart: a\u2029b](${pin(P1)})\n\n${embed(P2)}\n` }), /sits alone|line separator/],
	['a title after the link', () => notes({ section: `cap\n\n![Chart: a](${pin(P1)} "t")\n\n${embed(P2)}\n` }), /sits alone/],
	['a link around the picture', () => notes({ section: `cap\n\n[${embed(P1)}](https://example.com)\n\n${embed(P2)}\n` }), /sits alone/],
	['a reference-style picture', () => notes({ section: `cap\n\n![Chart: a][r]\n\n${embed(P2)}\n` }), /sits alone/],
	['text after the picture on its line', () => notes({ section: `cap\n\n${embed(P1)} and more\n\n${embed(P2)}\n` }), /sits alone/],
	['a picture inside a caption paragraph', () => notes({ section: `cap\n${embed(P1)}\n\n${embed(P2)}\n` }), /sits alone/],
	['two pictures in one paragraph', () => notes({ section: `cap\n\n${embed(P1)}\n${embed(P2)}\n` }), /sits alone/],
	['a picture indented one space', () => notes({ section: `cap\n\n ${embed(P1)}\n\n${embed(P2)}\n` }), /sits alone/],
	['a picture indented four spaces', () => notes({ section: `cap\n\n    ${embed(P1)}\n\n${embed(P2)}\n` }), /sits alone|indented line/],
	['a picture after a tab', () => notes({ section: `cap\n\n\t${embed(P1)}\n\n${embed(P2)}\n` }), /sits alone|indented line/],
	['a picture in a quote', () => notes({ section: `cap\n\n> ${embed(P1)}\n\n${embed(P2)}\n` }), /a quote inside/],
	['a picture in a list', () => notes({ section: `cap\n\n- ${embed(P1)}\n\n${embed(P2)}\n` }), /a list inside/],
	['a picture in a numbered list', () => notes({ section: `cap\n\n1. ${embed(P1)}\n\n${embed(P2)}\n` }), /a list inside/],
	['a link reference definition', () => notes({ section: `cap\n\n[r]: https://example.com\n\n${embed(P1)}\n\n${embed(P2)}\n` }), /a link reference definition/],
	['a tilde fence in the section', () => notes({ section: `cap\n\n~~~\n\n${embed(P1)}\n\n${embed(P2)}\n` }), /a ~~~ inside/],
	['a backtick in the caption', () => notes({ section: `a \`code\` caption\n\n${embed(P1)}\n\n${embed(P2)}\n` }), /a backtick inside/],
	// R5 / R6: where the section stops is judged on raw lines
	['a bare ## right after the first picture hides the second from the section', () => notes({ section: `cap\n\n${embed(P1)}\n\n##\n\n${embed(P2)}\n` }), /not embedded/],
	['a bare ## with no blank line before it', () => notes({ section: `cap\n\n${embed(P1)}\n${'##'}\n\n${embed(P2)}\n` }), /sits alone|no blank line before the heading/],
	['a heading with no blank line before it', () => notes({ section: `cap\n\n${embed(P1)}\n\n${embed(P2)}\n`, post: '## Upgrading & safety\n' }).replace(`${embed(P2)}\n\n## Up`, `${embed(P2)}\n## Up`), /sits alone|no blank line before the heading/],
	['a "# " H1 inside ends the section', () => notes({ section: `cap\n\n${embed(P1)}\n\n# Next\n\n${embed(P2)}\n` }), /not embedded/],
	['a setext heading ("-*-" then "---") ends the section', () => notes({ section: `cap\n\n${embed(P1)}\n\n-*-\n---\n\n${embed(P2)}\n` }), /no blank line before the heading underline|not embedded/],
	['a setext heading made of the second picture', () => notes({ section: `cap\n\n${embed(P1)}\n\n${embed(P2)}\n---\n` }), /no blank line before the heading underline|sits alone/],
	['a setext "===" underline', () => notes({ section: `cap\n\n${embed(P1)}\n\ntitle\n===\n\n${embed(P2)}\n` }), /no blank line before the heading underline|not embedded/],
	['a thematic break "---" after a blank line ends the section', () => notes({ section: `cap\n\n${embed(P1)}\n\n---\n\n${embed(P2)}\n` }), /not embedded/],
	['a picture only in the prefix', () => notes({ pre: `${embed(P1)}\n\n${embed(P2)}\n\n`, section: 'caption only\n' }), /not embedded/],
];

// why: guards rule:post-merge-check (each way to hide or reshape the Visuals section is refused, in both twins)
test('R2..R6 bypass matrix: every way to make the section look right while the page does not is refused', () => {
	assert.deepEqual(faultsOf(notes()), [], 'the base notes pass');
	for (const [name, make, why] of MATRIX) {
		for (const [label, m] of [['merge-gate', mg], ['release-check', rc]]) {
			const f = faultsOf(make(), {}, m);
			assert.ok(f.length > 0, `${label} let this through: ${name}`);
			assert.ok(f.some((x) => why.test(x)), `${label}: ${name}\nwanted ${why}\ngot:\n${f.join('\n')}`);
		}
	}
});

// why: guards rule:post-merge-check (only the section is a place for pictures; prose around it is not policed here)
test('prose, bullets, links, tables and a footer outside the section never fault; tags and fences outside it only count before its end', () => {
	for (const m of [mg, rc]) {
		const post = '## Upgrading & safety\n\nSee `node x` and <https://example.com> and a table:\n\n| a | b |\n|---|---|\n| 1 | 2 |\n\n```\ncode\n```\n\n[Full notes](https://example.com)\n';
		assert.deepEqual(faultsOf(notes({ post }), {}, m), []);
	}
});

// ---- a hostile body is judged in linear time -------------------------------------------------------------------------

// why: guards rule:security-standards (a notes body is public text; the gate must not hang on a crafted one)
test('linear time: long runs of backticks, brackets, tildes, spaces and lines are judged without backtracking', () => {
	const n = 200000;
	const hostile = [
		['backticks', `${'`'.repeat(n)}\n`],
		['open brackets', `![${'['.repeat(n)}\n`],
		['alt of bracket-free text', `![${'a'.repeat(n)}](${pin(P1)})\n`],
		['a reference definition opener', `[${'a'.repeat(n)}\n`],
		['tildes', `${'~'.repeat(n)}\n`],
		['spaces', `${' '.repeat(n)}x\n`],
		['url with no end', `![a](${'x'.repeat(n)}\n`],
		['dashes', `${'-'.repeat(n)}\n`],
		['hashes', `${'#'.repeat(n)}\n`],
		['many lines', 'a\n'.repeat(n)],
		['many sections', '## Visuals\n\n'.repeat(n / 10)],
		['many pictures', `${embed(P1)}\n\n`.repeat(n / 20)],
	];
	for (const [name, section] of hostile) {
		const body = notes({ section });
		const t0 = process.hrtime.bigint();
		faultsOf(body, {}, mg);
		faultsOf(body, {}, rc);
		const ms = Number(process.hrtime.bigint() - t0) / 1e6;
		assert.ok(ms < 10000, `${name}: ${ms.toFixed(0)} ms for ${body.length} bytes`);
	}
});

// ---- the live gate in merge-gate.mjs ---------------------------------------------------------------------------------

// A fake gh answering from a state, plus real child programs (the audit stub). It records every gh call.
function liveSetup({ tag = `v${VER}`, body = notes(), visuals = ['v2.6.1-first.svg', 'v2.6.1/second.png'], commit = 'ok', auditExit = 0 } = {}) {
	const root = makeTemp('rvg-live-');
	const cwd = path.join(root, 'work');
	const config = path.join(root, 'config');
	fs.mkdirSync(cwd);
	fs.mkdirSync(path.join(config, 'skills', 'release-notes'), { recursive: true });
	// A no-op audit, so what is judged is the visuals gate; one variant fails, to show both are reported.
	fs.writeFileSync(path.join(config, 'skills', 'release-notes', 'audit.mjs'), auditExit ? 'console.log("line 1: the audit says no");\nprocess.exit(1);\n' : 'process.exit(0);\n');
	const state = { release: { tagName: tag, body }, calls: [], visuals, commit };
	const run = (cmd, args, dir) => {
		if (cmd !== 'gh') {
			const r = spawnSync(cmd, args, { cwd: dir, encoding: 'utf8' });
			return { status: r.status ?? 1, stdout: r.stdout || '', stderr: r.stderr || '' };
		}
		state.calls.push(args.join(' '));
		const ok = (o) => ({ status: 0, stdout: JSON.stringify(o), stderr: '' });
		const no = { status: 1, stdout: '', stderr: 'HTTP 404' };
		if (args[0] === 'release' && args[1] === 'view') return ok(state.release);
		if (args[0] === 'api' && args[1] === 'repos/{owner}/{repo}') return state.commit === 'norepo' ? no : ok({ full_name: SLUG });
		if (args[0] === 'api' && args[1] === `repos/${SLUG}/commits/refs/tags/${tag}`) return state.commit === 'ok' || state.commit === 'norepo' ? ok({ sha: TAG_SHA, commit: { tree: { sha: ROOT } } }) : no;
		const t = args[0] === 'api' && /^repos\/o\/r\/git\/trees\/([0-9a-f]{40})(\?recursive=1)?$/.exec(args[1] || '');
		if (t) {
			const { readTree } = fakeTrees(state.visuals);
			const got = readTree(t[1], Boolean(t[2]));
			return got ? ok(got) : no;
		}
		return no;
	};
	return { cwd, config, run, state };
}
const liveOf = (s, id = `v${VER}`) => mg.live({ kind: 'release', id, cwd: s.cwd, config: s.config, run: s.run });

// why: guards rule:post-merge-check (merge-gate live release reads the tag, then the notes against it)
test('merge-gate live release: notes pinned to the tag commit pass; the PR sha, a missing picture or no section fail', () => {
	const good = liveSetup();
	const r = liveOf(good);
	assert.equal(r.ok, true, r.faults.join('\n'));
	assert.ok(good.state.calls.some((c) => c === `api repos/${SLUG}/commits/refs/tags/v${VER}`), 'the tag commit is read from GitHub');
	assert.ok(good.state.calls.some((c) => c === `api repos/${SLUG}/git/trees/${VIS}?recursive=1`), 'visuals is read deep');

	const pr = liveSetup({ body: notes({ section: `cap\n\n${embed(P1, 'Chart: a', PR_SHA)}\n\n${embed(P2, 'Chart: b', PR_SHA)}\n` }) });
	const f = liveOf(pr);
	assert.equal(f.ok, false);
	assert.match(f.faults.join('\n'), /pinned to 740e84370000, not v2\.6\.1's commit 1234567890ab/);

	const short = liveSetup({ body: notes({ section: `cap\n\n${embed(P1)}\n` }) });
	assert.match(liveOf(short).faults.join('\n'), /is at v2\.6\.1 and not embedded/);

	const none = liveSetup({ body: '# Methodology Kit: Visual Gate (v2.6.1)\n\n## What\'s new\n\n- A thing.\n' });
	const n = liveOf(none);
	assert.equal(n.ok, false);
	assert.match(n.faults.join('\n'), /0 "## Visuals" sections/);
});

// why: guards rule:post-merge-check (a tag that holds no v<ver> picture is not asked for any)
// planted: {"file":"user/kit-tools/merge-gate.mjs","was":"if (!releaseVisualsApplies(ver)) return [];","to":"if (false) return [];"}
test('merge-gate live release: a tag with no v<ver> picture, or an older release, adds no visuals fault', () => {
	const bare = liveSetup({ visuals: ['readme-hero.svg', 'v2.6.0-old.svg'], body: 'Plans now sync between devices.\n' });
	assert.equal(liveOf(bare).ok, true);
	const older = liveSetup({ tag: 'v2.6.0', body: 'Plans now sync between devices.\n' });
	assert.equal(liveOf(older, 'v2.6.0').ok, true);
	assert.deepEqual(older.state.calls, ['release view v2.6.0 --json body,tagName'], 'a release below the floor reads nothing else from GitHub');
	const old = liveSetup({ tag: 'v1.2.0', body: 'Plans now sync between devices.\n' });
	assert.equal(liveOf(old, 'v1.2.0').ok, true);
	assert.equal(old.state.calls.length, 1);
});

// why: guards rule:post-merge-check (a read the gate cannot make is a fault, never a pass)
test('merge-gate live release: a repo, tag commit or tree it cannot read is a fault', () => {
	for (const [commit, want] of [['norepo', /repo of release v2\.6\.1 could not be read/], ['nocommit', /commit of tag v2\.6\.1 could not be read/]]) {
		const s = liveSetup({ commit });
		const r = liveOf(s);
		assert.equal(r.ok, false, commit);
		assert.match(r.faults.join('\n'), want);
	}
	// the tree API answers nothing for visuals
	const s = liveSetup();
	const real = s.run;
	s.run = (cmd, args, dir) => (cmd === 'gh' && /git\/trees\/c{40}\?recursive=1/.test(args[1] || '') ? { status: 1, stdout: '', stderr: 'HTTP 500' } : real(cmd, args, dir));
	const r = liveOf(s);
	assert.equal(r.ok, false);
	assert.match(r.faults.join('\n'), /docs\/visuals of v2\.6\.1 could not be read in full/); // pin: 2
});

// why: guards rule:post-merge-check (the visuals gate and the audit both speak; neither hides the other)
test('merge-gate live release: visuals faults and audit faults are reported together', () => {
	const s = liveSetup({ auditExit: 1, body: notes({ section: `cap\n\n${embed(P1, 'Chart: a', PR_SHA)}\n\n${embed(P2)}\n` }) });
	const r = liveOf(s);
	assert.equal(r.ok, false);
	assert.ok(r.faults.some((x) => /pinned to 740e84370000/.test(x)));
	assert.ok(r.faults.includes('line 1: the audit says no'));
	const missing = liveSetup();
	fs.rmSync(path.join(missing.config, 'skills', 'release-notes', 'audit.mjs'));
	const m = liveOf(missing);
	assert.equal(m.ok, false);
	assert.match(m.faults[0], /no release-notes audit at/);
});

// ---- the audit's own link check agrees where they overlap ---------------------------------------------------------------

// Runs the real audit on notes; the audit reads the project it runs in, so it runs in a clean folder.
function auditOf(body) {
	const dir = makeTemp('rvg-audit-');
	const file = path.join(dir, 'notes.md');
	fs.writeFileSync(file, body);
	const r = spawnSync(process.execPath, [AUDIT, file, VER], { cwd: dir, encoding: 'utf8', timeout: 60000 });
	return { status: r.status, out: `${r.stdout || ''}\n${r.stderr || ''}` };
}

// why: guards rule:post-merge-check (the new gate refuses what the audit refuses, and more; it never passes what the audit refuses)
test('audit.mjs parity: a raw-host or upper-case-sha link is refused by the audit and by the gate', () => {
	const NOT_PINNED = /not pinned to a full commit/;
	const cases = [
		['raw host', `![Chart: a](https://raw.githubusercontent.com/${SLUG}/${TAG_SHA}/${P1})`],
		['upper-case sha', `![Chart: a](https://github.com/${SLUG}/raw/${TAG_SHA.toUpperCase()}/${P1})`],
		['short sha', `![Chart: a](https://github.com/${SLUG}/raw/${TAG_SHA.slice(0, 12)}/${P1})`],
	];
	for (const [name, line] of cases) {
		const body = notes({ section: `cap\n\n${line}\n\n${embed(P2)}\n` });
		const a = auditOf(body);
		assert.notEqual(a.status, 0, `${name}: the audit refuses it`);
		assert.match(a.out, NOT_PINNED, `${name}: ${a.out}`);
		assert.ok(faultsOf(body).length > 0, `${name}: the gate refuses it too`);
	}
	// A well-formed pin is not "not pinned" to the audit, and passes the gate.
	const good = notes();
	assert.doesNotMatch(auditOf(good).out, NOT_PINNED);
	assert.deepEqual(faultsOf(good), []);
});
