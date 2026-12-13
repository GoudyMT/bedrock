import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import safeSpawn from './safe-spawn.cjs';
import { carriesPhrase } from './canary-phrase.mjs';
import { versionBumpCheck, leanFitCheck } from './version-bump-check.mjs';
import { attributionFaults, entities } from './no-attribution.mjs';

const [file, title, number] = process.argv.slice(2);
// The squash subject on main is the title plus " (#n)": with no number yet, room is kept for four digits (K16).
const squash = title.length + (/^\d+$/.test(number || '') ? number.length + 4 : 8);
// Read as the page shows it: an entity (&#65;I) is the character it stands for.
// A CRLF body reads as the LF body GitHub shows.
const written = readFileSync(file, 'utf8').replace(/\r\n?/g, '\n');
const body = entities(written);
const lines = body.split('\n');
const rows = [];
const row = (name, ok, detail) => rows.push({ name, ok, detail });

// The body as the page shows it: a fenced block (0-3 spaces, backticks or tildes), an indented code block after a blank
// line and a [ref]: definition are blanked, line for line, so a line number still points at the body. This runs before
// any <!-- --> comment is stripped, so a comment marker inside a fence cannot hide the text after it. An indented line
// that follows text is a paragraph's own line and stays. A fence that never closes swallows the rest of the page, so it
// fails the audit (K470). Known CommonMark gap, accepted: a 4-space line inside a list item after a blank line is read as code, though GitHub shows it as prose.
// One raw line with its HTML comments cut out; a marker inside a code span is text, and a span runs over the soft
// breaks of its paragraph. Only a line-start `<!--` (an HTML
// block), or an inline one that closes later in the same paragraph, holds comment state over the lines after it; an
// inline one that never closes is text.
function cutComments(l, st, restOf) {
	let text = '';
	let i = 0;
	while (i < l.length) {
		if (st.comment) {
			const end = l.indexOf('-->', i);
			if (end < 0) return text;
			i = end + 3;
			st.comment = false;
			continue;
		}
		if (st.span) {
			const end = l.indexOf(st.span, i);
			if (end < 0) return text + l.slice(i);
			text += l.slice(i, end + st.span.length);
			i = end + st.span.length;
			st.span = '';
			continue;
		}
		const ticks = /^`+/.exec(l.slice(i));
		if (ticks) {
			const close = l.indexOf(ticks[0], i + ticks[0].length);
			if (close < 0 && restOf().some((r) => r.includes(ticks[0]))) {
				st.span = ticks[0];
				return text + l.slice(i);
			}
			const stop = close < 0 ? i + ticks[0].length : close + ticks[0].length;
			text += l.slice(i, stop);
			i = stop;
		} else if (l.startsWith('<!--', i)) {
			if (l.indexOf('-->', i + 4) >= 0 || /^ {0,3}$/.test(l.slice(0, i)) || restOf().some((r) => r.includes('-->'))) st.comment = true;
			else text += '<!--';
			i += 4;
		} else {
			text += l[i++];
		}
	}
	return text;
}
// The raw lines that follow in the same paragraph: up to a blank line or a fence opener.
function paragraphRest(all, i) {
	const rest = [];
	for (let j = i + 1; j < all.length && all[j].trim() !== '' && !/^ {0,3}(`{3,}|~{3,})/.test(all[j]); j++) rest.push(all[j]);
	return rest;
}
// A reference definition is a whole line: a destination (in <> or bare; a bare one does not start with < and its
// parentheses balance) and an optional title.
function isDefinition(l) {
	const m = /^ {0,3}\[(?!\^)[^\]]+\]:[ \t]*(<[^<>]*>|[^\s<]\S*)(?:[ \t]+(?:"[^"]*"|'[^']*'|\([^()]*\)))?[ \t]*$/.exec(l);
	if (!m) return false;
	if (m[1][0] === '<') return true;
	let depth = 0;
	for (const c of m[1]) {
		if (c === '(') depth++;
		else if (c === ')' && --depth < 0) return false;
	}
	return depth === 0;
}
function shownLines(all) {
	let fence = null;
	let code = false;
	let prevBlank = true;
	let prevDef = false;
	const st = { comment: false, span: '' };
	const page = [];
	const out = all.map((l, i) => {
		const blank = l.trim() === '';
		let keep = l;
		let isDef = false;
		// A line that starts inside an HTML comment is comment text: a fence marker there opens or closes nothing.
		if (st.comment) {
			code = false;
		} else if (fence) {
			if (new RegExp(`^ {0,3}${fence.ch}{${fence.len},}[ \\t]*$`).test(l)) fence = null;
			keep = '';
		} else {
			const open = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(l);
			if (open && !(open[1][0] === '`' && open[2].includes('`'))) {
				fence = { ch: open[1][0], len: open[1].length, line: i + 1 };
				code = false;
				keep = '';
			} else if (!blank && /^(    |\t)/.test(l) && (prevBlank || code)) {
				code = true;
				keep = '';
			} else if (!blank) {
				code = false;
				// A definition cannot interrupt a paragraph, and [^n]: is a footnote GitHub shows. Only a whole line (a
				// destination and an optional title) is a definition; words after the destination make a paragraph.
				if (isDefinition(l) && (prevBlank || prevDef)) { keep = ''; isDef = true; }
			}
		}
		prevBlank = blank;
		prevDef = isDef;
		if (keep === '') page.push('');
		else {
			page.push(cutComments(l, st, () => paragraphRest(all, i)));
		}
		return keep;
	});
	return { out, page, unclosed: fence ? fence.line : 0 };
}
// Fences, indents and definitions are read on the raw text, as GitHub reads them; an entity such as &#96; is no fence
// mark. Each line that stays is then decoded, as the page shows it.
const shownBody = shownLines(written.split('\n'));
const proseLines = shownBody.out.map((l) => entities(l));
// The text with comments cut on the raw line, then decoded: a decoded &lt;!-- is a word, never a comment opener.
const pageLines = shownBody.page.map((l) => entities(l));
// PR Body v4 (dual audience): detected on shown lines with comments, code fences, definitions and inline code spans
// stripped, as in pr-body-audit.mjs. When dual, delegate immediately and stop so this audit never clobbers exitCode.
const DUAL_MARK = /\*\*\s*(end human review|start agent review)\s*\*\*|<summary>\s*catch-up record\b/i;
const DUAL = pageLines.some((l) => DUAL_MARK.test(l.replace(/(`+)[^`]*?\1/g, ' ')));
if (DUAL) {
	await import('./pr-body-audit.mjs');
	process.exit(process.exitCode ?? 0);
}
const BOUNDARY_START = '**Start Agent Review**';
row('no unclosed code fence', !shownBody.unclosed, shownBody.unclosed ? `the fence opened at line ${shownBody.unclosed} never closes` : 'none');
const attribution = attributionFaults(written);
row('no attribution block', attribution.length === 0, attribution.join(', ') || 'none');

const subject = title.replace(/^[a-z]+(\([a-z0-9-]+\))?: /, '');
row('title is type: subject, at most 72 with the squash suffix (smaller PR)', /^(feat|fix|refactor|test|docs|chore|security|perf)(\([a-z0-9-]+\))?: [a-z0-9`]/.test(title) && squash <= 72, `${title} (${squash} with the suffix)`);
if (DUAL) {
	row('H1 is <Title> (v<version>)', /^## [A-Za-z][A-Za-z0-9&' -]{2,31} \(v\d+\.\d+\.\d+\)$/.test(lines[0]), lines[0]);
	const kept = lines.map((l) => l.trim()).filter(Boolean);
	const end = kept.indexOf('**End Human Review**');
	const marks = kept.filter((l) => /^\*\*\s*(end human review|start agent review)\s*\*\*$/i.test(l)).length;
	row('boundary is exactly End Human Review / --- / Start Agent Review', end > 0 && marks === 2 && kept[end + 1] === '---' && kept[end + 2] === BOUNDARY_START,
		end < 0 ? 'no **End Human Review** line' : kept.slice(end, end + 3).join(' / '));
} else {
	row('H1 is <Area>: <line>, no type prefix', /^## [A-Z][A-Za-z ]+: [a-z]/.test(lines[0]) && !/^## (feat|fix|chore|security|docs)/.test(lines[0]), lines[0]);
	row('H1 line carries the title subject', lines[0].endsWith(subject), `subject: ${subject}`);
	// A heading whose area repeats the subject's first word reads twice ("Grants: grant ..."): the area names the part, the subject what changed.
	const stem = (w) => String(w || '').toLowerCase().replace(/[^a-z0-9]/g, '').replace(/(es|s)$/, '');
	const area = (/^## ([^:]+):/.exec(lines[0]) || [])[1] || '';
	row('H1 area does not repeat the subject', !area || stem(area.split(/\s+/).pop()) !== stem(subject.split(/\s+/)[0]), `${area} / ${subject.split(/\s+/)[0] || ''}`);
}

const long = lines.map((l, i) => [i + 1, l.length]).filter(([, n]) => n > 110);
row('every line <= 110', long.length === 0, `max ${Math.max(...lines.map((l) => l.length))}; over: ${JSON.stringify(long)}`);

const nonAscii = [...body].filter((c) => c.charCodeAt(0) > 0x7e || (c.charCodeAt(0) < 0x20 && c !== '\n' && c !== '\r'));
row('0 non-ASCII characters', nonAscii.length === 0, `found ${nonAscii.length}`);

const banned = [/\bAI\b/, /\bagents?\b/i, /\bsubagents?\b/i, /\bclaude\b/i, /\banthropic\b/i, /\bswarm\b/i, /\bopus\b/i, /\bsonnet\b/i, /\bbuilders?\b/i, /\bcheckers?\b/i, /\bLLM\b/];
// K115 (1.42.0): a code span quoting a path or a command (a slash, a dot or a flag) is code; a span of bare words is
// still those words (the 1.42.0 Visuals sweep: `Claude Opus` passed).
const prose = (l) => l.replace(/`[^`]*`/g, (s) => (/[/.]|(^|\s)-/.test(s.slice(1, -1)) ? '``' : s));
// The one exempt line: the exact boundary **Start Agent Review**, alone on its line.
const bannedHits = banned.flatMap((re) => proseLines.flatMap((l, i) => (!(DUAL && l === BOUNDARY_START) && re.test(prose(l)) ? [`${re} @${i + 1}`] : [])));
row('no mechanism or AI words', bannedHits.length === 0, bannedHits.join(', ') || 'none');

const vault = /docs\/sweeps|docs\/superpowers|docs\/decisions|_Master|_Working|_Active|_Session|_Loop|\.claude\//;
const vaultHits = lines.flatMap((l, i) => (vault.test(l) ? [i + 1] : []));
row('no vault paths', vaultHits.length === 0, vaultHits.length ? `lines ${vaultHits}` : 'none');

// The Lean shape (framing, Changes / Gates / Notes, the small size) is a Lean body's; a dual body's shape is the full audit's.
const at = ['**Changes**', '**Gates**', '**Notes** - '].map((s) => body.indexOf(s));
const gates = body.slice(at[1], at[2]).split('\n').filter((l) => l.startsWith('- ['));
if (!DUAL) {
	const framing = body.slice(body.indexOf('\n') + 1, body.indexOf('**Changes**')).trim();
	row('framing summary before Changes', framing.length > 0, `${framing.split('\n').length} lines`);

	row('Changes / Gates / Notes, in order', at.every((n, i) => n > 0 && (i === 0 || n > at[i - 1])), JSON.stringify(at));
	// K125: a smaller PR that moves a number states it in its gate line; the Visuals section is the Standard body's.
	row('no Visuals section in a Lean body', !/^#{1,6}[ \t]*Visuals[ \t]*$|<summary>\s*Visuals:/im.test(body), 'a moved number goes in its gate line');

	row('every gate ticked', gates.length > 0 && gates.every((l) => l.startsWith('- [x]')), `${gates.length} gates`);

	const dims = ['privacy', 'supply chain', 'legal', 'code security', 'secrets or account information'];
	const missing = dims.filter((d) => !body.replace(/\s+/g, ' ').includes(d));
	row('review names the dimensions', missing.length === 0, missing.length ? `missing ${missing}` : dims.join(', '));
	// The third gate is the sweep tier and its result by dimension (rule:post-merge-check, rule:pre-pr-deep-sweep), or a stated exemption:
	// a named tier is one the owner can correct. It opens a gate (the build 13 sweep: a tier word inside another gate's
	// sentence, a comment, an unfilled placeholder or "Not sweep exempt" passed when read anywhere in the gates).
	const tier = gates.map((g) => /^- \[x\] ((?:feature|fix|triage|first push|launch gate)[ -]tier\b|sweep exempt\b)/i.exec(g)).find(Boolean);
	row('review names the sweep tier', Boolean(tier), tier ? tier[1] : 'open a gate with the tier (Feature, Fix, Triage, First push or Launch gate tier) or "Sweep exempt"');
}

// The template's own "**Notes** - " marker is structure, and inline code (`node --flag`) and fenced code blocks
// are code; every other spaced dash is prose.
const inFence = lines.map(((open) => (l) => { if (/^\s*```/.test(l)) { open = !open; return true; } return open; })(false));
const spacedDash = lines.flatMap((l, i) => (!inFence[i] && !(DUAL && (l === '---' || /^\|[\s|:-]+\|$/.test(l.trim()))) && / - |--/.test(l.replace(/`[^`]*`/g, '').replace(DUAL ? /^\s*- / : /^- /, '').replace('**Notes** - ', '')) ? [i + 1] : []));
row('no spaced dashes in prose', spacedDash.length === 0, spacedDash.length ? `lines ${spacedDash}` : 'none');

// Every small PR (docs, chore, test, a dependency or security bump, any minor update) gets the small body: short,
// informative, never a dump. The limits were measured from a body the owner pointed to as the model (about 150
// words, 16 lines); bodies past them had drifted into dumps. Re-measure for a new project. A bump names
// only the figures it can move (the audit, the budgets) inside the one tests-and-CI gate line.
const nonEmpty = lines.filter((l) => l.trim() !== '').length;
const words = body.split(/\s+/).filter(Boolean).length;
const changes = body.slice(at[0], at[1]).split('\n').filter((l) => l.startsWith('- ')).length;
if (!DUAL) row(
	'size: small body (<= 180 words, 18 lines, 3 changes, 3 gates)',
	words <= 180 && nonEmpty <= 18 && changes <= 3 && gates.length <= 3,
	`${words} words, ${nonEmpty} non-empty lines, ${changes} changes, ${gates.length} gates`
);

// Intake #50 stage 2: filler that sells and says nothing. A code span is code, and passes.
const FILLER = /\b(delv(?:e|es|ed|ing)|seamless(?:ly)?|robust(?:ly|ness)?|leverag(?:e|es|ed|ing)|comprehensive(?:ly)?|cutting[- ]edge|game[- ]chang\w+|supercharg\w+|unleash\w*|effortless(?:ly)?|revolutionary|it(?:'s| is) worth noting)\b/i;
const filler = proseLines.flatMap((l, i) => { const m = FILLER.exec(l.replace(/`[^`]*`/g, ' ')); return m ? [`${m[1]} @${i + 1}`] : []; });
row('no filler words', filler.length === 0, filler.join(', ') || 'none');

// K367: a retest: commit changes a test with no hold at push, so the owner sees each one here before the merge yes. In CI
// (PR_BASE set) the retest: commits of base..HEAD are read from the checkout, replace objects off, and the body names each
// by its short sha, as scripts/test-integrity.mjs lists it ("retest: <short sha> <subject>").
// Only text the page shows counts: an HTML comment (closed or left open) names nothing. The same block is in
// pr-body-audit.mjs; keep the two alike.
if (process.env.PR_BASE) {
	const top = safeSpawn.gitRead(process.cwd(), ['rev-parse', '--show-toplevel'], { encoding: 'utf8' });
	const log = safeSpawn.gitRead(top.status === 0 ? top.stdout.trim() : process.cwd(), ['--no-replace-objects', 'log', '--format=%H %s', 'HEAD', '--not', process.env.PR_BASE], { encoding: 'utf8' });
	const retests = log.status === 0 ? log.stdout.split('\n').filter((l) => /^[0-9a-f]{40} retest(\([^)]*\))?!?:/.test(l)) : [];
	const shown = pageLines.join('\n');
	const unnamed = retests.map((l) => l.slice(0, 7)).filter((s) => !shown.includes(`retest: ${s}`));
	row('every retest: commit of the PR is named in the body', log.status === 0 && unnamed.length === 0,
		log.status !== 0 ? 'the PR commits cannot be read' : unnamed.length ? `not named: ${unnamed.map((s) => `retest: ${s} <subject>`).join(', ')}` : `${retests.length} retest commit(s)`);
}

// O1: a body that says no risk is accepted, or every finding above low is fixed, is held to the build's own deferred list
// (closeout.mjs defer writes {text, at} lines to docs/builds/<ver>.next.jsonl). A row is an open above-low finding when
// its text names high, medium or critical and no later row of the form "closed|fixed|resolved: <that text>" closes it.
// A file that exists but cannot be read fails closed; a missing one or one with nothing open adds no row. The same block
// is in pr-body-audit.mjs; keep the two alike.
const pageText = pageLines.join('\n');
// Inline tags and emphasis marks are dropped and whitespace runs (soft breaks too) collapse first, so **none**, _none_,
// <b>none</b> and a claim wrapped over two lines read as the claim they are. Tags are stripped until none is left, so a
// tag split by another (<<b>b>) does not rebuild itself from the pieces.
let untagged = pageText;
for (let before = ''; before !== untagged;) { before = untagged; untagged = untagged.replace(/<\/?[a-z][^>]*>/gi, ''); }
if (/accepted risks:?\s*:?\s*(?:none|nothing)\b|every finding above low (?:is |are )?(?:fixed|resolved)/i.test(untagged.replace(/[*_~`]/g, '').replace(/\s+/g, ' '))) {
	const top = safeSpawn.gitRead(process.cwd(), ['rev-parse', '--show-toplevel'], { encoding: 'utf8' });
	const root = top.status === 0 ? top.stdout.trim() : process.cwd();
	let version = '';
	try { version = readFileSync(path.join(root, 'VERSION'), 'utf8').trim(); } catch { /* no build record */ }
	const next = path.join(root, 'docs', 'builds', `${version}.next.jsonl`);
	if (/^[\w.+-]+$/.test(version) && existsSync(next)) {
		const name = `docs/builds/${version}.next.jsonl`;
		try {
			const texts = readFileSync(next, 'utf8').split('\n').filter((l) => l.trim()).map((l) => String(JSON.parse(l).text ?? ''));
			// A closing row is never an open finding itself, and it settles one only by its text: equal after the prefix, or one
			// holds the other and the shorter is at least 12 characters, so "fixed a" or "closed:" settle nothing.
			const CLOSER = /^(?:closed|fixed|resolved)\b[: -]*(.*)$/i;
			const closes = (c, t) => {
				const rest = (CLOSER.exec(c.trim()) || [, ''])[1].trim();
				const mine = t.trim();
				const [short, long] = rest.length <= mine.length ? [rest, mine] : [mine, rest];
				return rest === mine || (short.length >= 12 && long.includes(short));
			};
			const open = texts.filter((t, i) => !CLOSER.test(t.trim()) && /\b(high|medium|critical)\b/i.test(t)
				&& !texts.slice(i + 1).some((c) => CLOSER.test(c.trim()) && closes(c, t)));
			if (open.length) row('no open above-low finding behind "no risk" claims', false, `${open.length} open in ${name}: ${open[0].slice(0, 60)}`);
		} catch {
			row(`${path.basename(name)} is readable`, false, `${name} exists but cannot be read`);
		}
	}
}

// The agents' confirmation phrase never goes out (rule:agent-canary).
row('no confirmation phrase', !carriesPhrase(body), 'rule:agent-canary');

// Shipped code needs a version bump, or the body says none is due (rule:post-merge-check).
const bump = versionBumpCheck(body);
row('version bumped, or no user-facing change', bump.ok, bump.detail);

// A dual body's verdict is the full audit's, printed above; the rows below are a small body's.
if (!DUAL) {
	// K184: what the diff touches may raise a small body to the full one, never lower it.
	const fit = leanFitCheck();
	row('small body fits the diff', fit.ok, fit.detail);

	for (const r of rows) console.log(`${r.ok ? 'PASS' : 'FAIL'}  ${r.name.padEnd(38)} ${r.detail}`);
	console.log(rows.every((r) => r.ok) ? 'AUDIT PASSED' : 'AUDIT FAILED');
	process.exitCode = rows.every((r) => r.ok) ? 0 : 1;
}
