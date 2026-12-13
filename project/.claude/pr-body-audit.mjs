import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import safeSpawn from './safe-spawn.cjs';
import { carriesPhrase } from './canary-phrase.mjs';
import { versionBumpCheck } from './version-bump-check.mjs';
import { attributionFaults, entities } from './no-attribution.mjs';
import { checkSection, locateAll, claimedMoves, CHART_LINE, SHOT_LINE, SCREEN_LINE, PRIVATE, repoOf } from './visuals.mjs';

// The large-PR body audit: a feature or large PR body that is detailed but not a text wall. The
// changes read as a before / after table; decisions and the review stay on screen. T13 (the owner, 2026-11-10): what
// GitHub already shows (the file list on the Files tab, every gate on the Checks tab) is not repeated, and the review
// rows are the project's own (.kit/pr-body.json), so no row says "not touched".
// Small PRs (docs, chore, test, bump, a quality-of-life fix) keep their own short form: pr-body-audit-lean.mjs.
// // Usage: node .claude/pr-body-audit.mjs <body.md> "<title>"

const [file, title, number] = process.argv.slice(2);
// The squash subject on main is the title plus " (#n)": with no number yet, room is kept for four digits (K16).
const squash = title.length + (/^\d+$/.test(number || '') ? number.length + 4 : 8);

// The checks that are project facts - the review dimensions that apply to it, the wording its dependency audit must
// keep, the extra lines the review must name - come from .kit/pr-body.json (rule:post-merge-check; adapter A16):
//   { "dimensions": ["Code security", ...], "auditLine": "0 high", "verifiedClean": ["..."] }
// Without it, code security is the one dimension required; the secrets line is required always.
// No program the repo's git config names runs here (the K61 sweep), and git starts from node's own folder (build 23).
const top = safeSpawn.gitRead(process.cwd(), ['rev-parse', '--show-toplevel'], { encoding: 'utf8' });
const root = top.status === 0 ? top.stdout.trim() : process.cwd();
// The build 17 sweep: judging a PR (PR_BASE set, in CI), the file is read from the base, so a PR cannot set the rows
// its own body is held to.
const base = process.env.PR_BASE;
let project = {};
try {
	const raw = base
		? safeSpawn.gitRead(root, ['show', `${base}:.kit/pr-body.json`], { encoding: 'utf8' })
		: { status: 0, stdout: readFileSync(path.join(root, '.kit', 'pr-body.json'), 'utf8') };
	if (raw.status === 0) project = JSON.parse(raw.stdout) || {};
} catch { /* the defaults */ }
const DIMENSIONS = Array.isArray(project.dimensions) && project.dimensions.length ? project.dimensions : ['Code security'];
const AUDIT_LINE = typeof project.auditLine === 'string' && project.auditLine ? project.auditLine : null;
const CLEAN = ['secrets or account information in the diff', ...(Array.isArray(project.verifiedClean) ? project.verifiedClean : [])];
// Read as the page shows it: an entity (&#65;I) is the character it stands for.
// A CRLF body reads as the LF body GitHub shows.
const written = readFileSync(file, 'utf8').replace(/\r\n?/g, '\n');
const body = entities(written);
const lines = body.split('\n');
const BOUNDARY_START = '**Start Agent Review**';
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
// PR Body v4 (dual audience, from 2.1.0): detected on shown lines with comments, code fences, definitions and inline code
// spans stripped, so quoting a marker in code or a comment never flips a Standard or Lean body into dual mode.
const DUAL_MARK = /\*\*\s*(end human review|start agent review)\s*\*\*|<summary>\s*catch-up record\b/i;
const DUAL = pageLines.some((l) => DUAL_MARK.test(l.replace(/(`+)[^`]*?\1/g, ' ')));
let repoVersion = '';
try { repoVersion = readFileSync(path.join(root, 'VERSION'), 'utf8').trim(); } catch { /* no VERSION */ }
let record = null;
if (/^[\w.+-]+$/.test(repoVersion)) {
	try { record = JSON.parse(readFileSync(path.join(root, 'docs', 'builds', `${repoVersion}.json`), 'utf8')); } catch { /* no record */ }
}
row('no unclosed code fence', !shownBody.unclosed, shownBody.unclosed ? `the fence opened at line ${shownBody.unclosed} never closes` : 'none');
// 1.25.0 renamed the key; an old file would otherwise drop its rows to the default without a word.
if (project.gates !== undefined) row('.kit/pr-body.json: "gates" is now "dimensions"', false, 'rename the key');
const attribution = attributionFaults(written);
row('no attribution block', attribution.length === 0, attribution.join(', ') || 'none');
const norm = (s) => s.replace(/\s+/g, ' ');
const isTable = (l) => l.startsWith('|');
const isFoldTag = (l) => /^<\/?(details|summary)>/.test(l.trim());

// The text a reader sees before opening any fold: each <details> block shrinks to its <summary> line.
function visibleText(s) {
	let out = s;
	while (out.includes('<details>')) {
		const a = out.indexOf('<details>');
		const b = out.indexOf('</details>', a);
		if (b < 0) break;
		const summary = out.slice(a, b).match(/<summary>.*<\/summary>/)?.[0] ?? '';
		out = out.slice(0, a) + summary + out.slice(b + '</details>'.length);
	}
	return out;
}
const section = (name) => {
	const start = shape.indexOf(`### ${name}`);
	if (start < 0) return '';
	const next = shape.indexOf('\n### ', start + 4);
	return shape.slice(start, next < 0 ? shape.length : next);
};
const wordCount = (s) => s.split(/\s+/).filter(Boolean).length;

// The title is the squash commit's subject on main (T13, the owner: "type: subject"); the H1 leads with the area.
const subject = title.replace(/^[a-z]+(\([a-z0-9-]+\))?: /, '');
row('title is type: subject, at most 72 with the squash suffix', /^(feat|fix|refactor|test|docs|chore|security|perf)(\([a-z0-9-]+\))?: [a-z0-9`]/.test(title) && squash <= 72, `${title} (${squash} with the suffix)`);
if (DUAL) {
	// EVT-0335: a dual body leads with the build's own title (2-4 ASCII words, <=32 chars, no build number) and version.
	const h1 = /^## ([^\n]+) \(v(\d+\.\d+\.\d+)\)$/.exec(lines[0]);
	const h1Title = h1 ? h1[1] : '';
	const h1Ver = h1 ? h1[2] : '';
	const h1Words = h1Title.split(' ').filter(Boolean);
	const h1Slug = h1Title.toLowerCase().replace(/&/g, ' and ').replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');
	const titleShapeOk = Boolean(h1) && h1Title === h1Title.trim() && !/\s{2,}/.test(h1Title) && /^[\x20-\x7e]{1,32}$/.test(h1Title)
		&& h1Words.length >= 2 && h1Words.length <= 4 && !/(^|[\s-])(?:B\d+|Build[\s-]*\d+)\b/i.test(h1Title)
		&& /^[a-z][a-z0-9-]{1,31}$/.test(h1Slug);
	const verMatch = !/^\d+\.\d+\.\d+$/.test(repoVersion) || h1Ver === repoVersion;
	const recTitle = record && typeof record.buildTitle === 'string' && record.buildTitle.trim() ? record.buildTitle.trim() : '';
	const titleMatch = !recTitle || h1Title === recTitle;
	row('H1 is <Title> (v<version>)', titleShapeOk && verMatch && titleMatch, lines[0]);
} else {
	row('H1 is <Area>: <line>, no type prefix', /^## [A-Z][A-Za-z ]+: [a-z]/.test(lines[0]) && !/^## (feat|fix|chore|security|docs)/.test(lines[0]), lines[0]);
	row('H1 line carries the title subject', lines[0].endsWith(subject), `subject: ${subject}`);
	// A heading whose area repeats the subject's first word reads twice ("Grants: grant ..."): the area names the part, the subject what changed.
	const stem = (w) => String(w || '').toLowerCase().replace(/[^a-z0-9]/g, '').replace(/(es|s)$/, '');
	const area = (/^## ([^:]+):/.exec(lines[0]) || [])[1] || '';
	row('H1 area does not repeat the subject', !area || stem(area.split(/\s+/).pop()) !== stem(subject.split(/\s+/)[0]), `${area} / ${subject.split(/\s+/)[0] || ''}`);
}

// The Visuals chart image line is a link, not prose (K125); any other line, an image or not, keeps the limit.
const long = lines.map((l, i) => [i + 1, l]).filter(([, l]) => !isTable(l) && !CHART_LINE.test(l.trim()) && !SHOT_LINE.test(l.trim()) && !SCREEN_LINE.test(l.trim()) && l.length > 110).map(([n, l]) => [n, l.length]);
row('every prose line <= 110 (tables exempt)', long.length === 0, long.length ? `over: ${JSON.stringify(long)}` : 'none over');

const nonAscii = [...body].filter((c) => c.charCodeAt(0) > 0x7e || (c.charCodeAt(0) < 0x20 && c !== '\n' && c !== '\r'));
row('0 non-ASCII characters', nonAscii.length === 0, `found ${nonAscii.length}`);

const banned = [/\bAI\b/, /\bagents?\b/i, /\bsubagents?\b/i, /\bclaude\b/i, /\banthropic\b/i, /\bswarm\b/i, /\bopus\b/i, /\bsonnet\b/i, /\bbuilders?\b/i, /\bcheckers?\b/i, /\bLLM\b/];
// K115 (1.42.0): a code span that quotes a path or a command (it holds a slash, a dot or a flag) is code, so its words
// pass; a span of bare words (`Claude Opus`) is still those words on the page (the 1.42.0 Visuals sweep).
// K125 (1.42.0): a file named in prose (AGENTS.md, .claude/x.mjs) is a name, not a word. Only a name with a file
// extension, or a path under a dot folder, is: "Claude/Opus" is two words (the Visuals sweep).
const codeSpan = (s) => /[/.]|(^|\s)-/.test(s.slice(1, -1));
const prose = (l) => l.replace(/`[^`]*`/g, (s) => (codeSpan(s) ? '``' : s))
	.replace(/(?:[\w~.-]*\/)*[\w-]+\.(md|mjs|cjs|js|json|ya?ml|txt|sh|ps1|py|ts|png|svg)\b|(?<![\w.])\.[a-z][\w-]*\/[\w./-]*/gi, ' ');
// The one exempt line: the exact boundary **Start Agent Review**, alone on its line. Any other spelling keeps the rule.
const bannedHits = banned.flatMap((re) => proseLines.flatMap((l, i) => (!(DUAL && l === BOUNDARY_START) && re.test(prose(l)) ? [`${re} @${i + 1}`] : [])));
row('no mechanism or AI words', bannedHits.length === 0, bannedHits.join(', ') || 'none');

const vault = /docs\/sweeps|docs\/superpowers|docs\/decisions|_Master|_Working|_Active|_Session|_Loop|\.claude\//;
const vaultHits = lines.flatMap((l, i) => (vault.test(l) ? [i + 1] : []));
row('no vault paths', vaultHits.length === 0, vaultHits.length ? `lines ${vaultHits}` : 'none');

// 1.58.0 (BASE_COMPAT): a Value Card body tucks Design decisions, Verification and Review into folds whose summary
// is the section's name; the body is read as the same four sections, so the unfolded Standard body and the folded one
// both pass, and every check below (fix span, Secrets line, review receipt, tier, dimensions) reads the same text.
const FOLDED = /(^|\n)<details>\n<summary>(Design decisions|Verification|Review)<\/summary>\n\n([\s\S]*?)\n<\/details>(?=\n|$)/g;
// A dual body's four sections are the ones inside its Catch-up record fold, immediately after **Start Agent Review**,
// balanced to the closing </details> at the end of the body with nothing trailing.
function extractCatchUp(text) {
	const mark = `\n${BOUNDARY_START}\n`;
	const at = text.indexOf(mark);
	if (at < 0) return null;
	const rest = text.slice(at + mark.length);
	const open = /^\n?<details>\n<summary>Catch-up record<\/summary>\n\n([\s\S]*)$/.exec(rest);
	if (!open) return null;
	const tail = open[1].replace(/\n$/, '');
	const tailLines = tail.split('\n');
	if (!tailLines.length || tailLines[tailLines.length - 1] !== '</details>') return null;
	let depth = 1;
	for (let i = 0; i < tailLines.length; i++) {
		const t = tailLines[i].trim();
		if (/^<details(?:\s|>|$)/i.test(t)) depth++;
		if (/^<\/details>$/i.test(t)) depth--;
		if (depth <= 0 && i < tailLines.length - 1) return null;
	}
	return depth === 0 ? tailLines.slice(0, -1).join('\n') : null;
}
const CATCH_UP = DUAL ? extractCatchUp(body) : null;
const humanEnd = body.indexOf('\n**End Human Review**');
const human = DUAL ? body.slice(0, humanEnd < 0 ? body.length : humanEnd) : '';
const shape = (DUAL ? (CATCH_UP ?? '') : body).replace(FOLDED, (m, lead, name, inner) => `${lead}### ${name}\n\n${inner}`);
const shapeLines = shape.split('\n');
const sections = shapeLines.filter((l) => l.startsWith('### ')).map((l) => l.slice(4));
const wanted = ['Summary', 'Design decisions', 'Verification', 'Review'];
// K125: Visuals is the one optional fifth section, after Review, and its numbers are checked by the script that writes
// it (rule:post-merge-check). 1.58.0: a Value Card body shows its lead Visuals right under Summary instead.
if (DUAL) row('the four ### sections, in order, in the Catch-up record', JSON.stringify(sections) === JSON.stringify(wanted), sections.join(' / ') || 'no Catch-up record fold closing the body');
else row('the four ### sections, in order', [wanted, [...wanted, 'Visuals'], ['Summary', 'Visuals', ...wanted.slice(1)]].some((w) => JSON.stringify(sections) === JSON.stringify(w)), sections.join(' / '));
// The chart image must come from this repo: origin's owner and name.
const origin = safeSpawn.gitRead(root, ['remote', 'get-url', 'origin'], { encoding: 'utf8' });
// A repo is judged only when origin was read: null (origin is not on GitHub) refuses every image, while an unreadable
// origin (no remote at all) leaves the repo unset, as before.
const originRepo = origin.status === 0 ? repoOf(origin.stdout) : undefined;
const visualsSections = locateAll(body.replace(/\r\n/g, '\n'));
if (DUAL) {
	// A dual Visuals section is pictures with a What to look at line each, and the card's metric lines. It runs through the
	// same section check as any other (leaks, HTML images, links, repo, record), in its pictures shape: every image pinned
	// to a full commit under docs/visuals/, one "What to look at:" line per picture, and no table or chart block.
	const faults = checkSection(body.replace(/\r\n/g, '\n'), '###', { require: true, repo: originRepo, record, pictures: true, look: true });
	if (visualsSections.some((s) => s.fold)) faults.push('Visuals: a dual body shows its Visuals open, never folded');
	row('Visuals: pinned pictures, each with What to look at', faults.length === 0, faults.join('; ') || `${visualsSections.length} section`);
} else {
	const visualsFaults = checkSection(body.replace(/\r\n/g, '\n'), '###', { repo: originRepo, record });
	row('Visuals: numbers, chart and why lines check out', visualsFaults.length === 0, visualsFaults.join('; ') || (visualsSections.length ? 'checked' : 'no section'));
}
// R1-F2: a Visuals section ends at a fold (Design decisions, Verification or Review) only in the Value Card order, and
// the text outside it is read whole for private data and images, so nothing hides in a fold the section check never reaches.
const flatBody = body.replace(/\r\n/g, '\n');
const endsAtFold = Boolean(visualsSections[0] && !visualsSections[0].fold
	&& /^\n<details>\n<summary>(?:Design decisions|Verification|Review)<\/summary>\n\n/.test(flatBody.slice(visualsSections[0].end)));
row('a Visuals section ends at a fold only in the Value Card order', !endsAtFold || JSON.stringify(sections) === JSON.stringify(['Summary', 'Visuals', ...wanted.slice(1)]), endsAtFold ? sections.join(' / ') : 'no fold ends it');
const outside = [...visualsSections].reverse().reduce((t, s) => t.slice(0, s.start) + t.slice(s.end), flatBody);
const hiding = [];
if (PRIVATE.test(outside)) hiding.push('a home folder, an email or a token');
if (shownLines(outside.split('\n')).page.map((l) => entities(l)).some((l) => /<img\b|!\[[^\]\n]*\](?:\(|\[)/i.test(l))) hiding.push('an image outside the Visuals section');
row('no private data or image outside the Visuals section', hiding.length === 0, hiding.join('; ') || 'none');
// K149: a measured move claimed in the body needs the section (PR 55 claimed 13 MB with none).
const moves = claimedMoves(body);
row('a claimed measured move carries Visuals', !moves.length || visualsSections.length > 0, moves.length ? `${moves.length} claimed: ${moves[0]}` : 'none claimed');

if (DUAL) {
	// The brief: two plain sentences under the H1, with no label ("Why it matters:" sells; the sentences say it).
	const brief = body.slice(body.indexOf('\n') + 1, body.indexOf('\n### ')).trim();
	const ends = (brief.match(/[.!?](\s|$)/g) || []).length;
	row('brief of two plain sentences before the first section', brief.length > 0 && !/^[#<!|-]/.test(brief) && brief.split('\n').length <= 3 && ends === 2, `${brief.split('\n').length} line(s), ${ends} sentence(s)`);
} else {
	const framing = body.slice(body.indexOf('\n') + 1, body.indexOf('### Summary')).trim();
	row('framing of 1-3 lines before Summary', framing.length > 0 && !framing.startsWith('#') && framing.split('\n').length <= 3, `${framing.split('\n').length} lines`);
}

// K139 (PR 53): a header with no rows passed; the table needs at least one row under its separator.
// CRLF line ends and a space after a row's last bar are a table still (the build 18 sweep).
const summaryRows = (/\n\| *Where *\| *Before *\| *After *\| *\n\|[-| :]+\|[ \t]*\n((?:\|.*\|[ \t]*\n?)+)/.exec(section('Summary').replace(/\r\n?/g, '\n') + '\n') || [])[1];
row('Summary is a before / after table', Boolean(summaryRows && summaryRows.trim()), summaryRows ? `${summaryRows.trim().split('\n').length} row(s)` : 'header | Where | Before | After | and at least one row');

const verification = section('Verification');
const verificationBullets = visibleText(verification).split('\n').filter((l) => l.startsWith('- ')).length;
row('Verification: at most 4 bullets on screen', verificationBullets > 0 && verificationBullets <= 4, `${verificationBullets} bullets`);
if (AUDIT_LINE) row('Verification: the audit line keeps its ignores', verification.includes(AUDIT_LINE), `dependency audit: ${AUDIT_LINE}`);

const review = section('Review');
const order = ['review of `', '| Dimension | Result |', '**High and critical findings:**', '**Deferred:**', '**Accepted risks:**', 'Version alignment: YES.'];
const at = order.map((s) => review.indexOf(s));
row('Review parts in order', at.every((n, i) => n > 0 && (i === 0 || n > at[i - 1])), JSON.stringify(at));
// The template's line is "<Tier> review of `<commit>`" (rule:pre-pr-deep-sweep): a named tier is one the owner can correct.
// Only a parenthesis of modifiers may sit between the tier and "review of" (the build 13 sweep: "Feature flags stay off;
// a light review of" passed with no tier named).
const tierLine = /^(Feature|Fix|Triage|First push|Launch gate)(?: \([^)\n]*\))? review of `/m.exec(review);
row('Review names the sweep tier', Boolean(tierLine), tierLine ? tierLine[1] : 'start the review line with the tier: Feature, Fix, Triage, First push or Launch gate');
const dimRows = review.split('\n').filter((l) => l.startsWith('| ') && !/^\| *(Dimension|-+) *\|/.test(l)).map((l) => l.toLowerCase());
const missingDims = DIMENSIONS.filter((d) => !dimRows.some((l) => l.startsWith(`| ${d.toLowerCase()}`)));
row('Review has a row for each project dimension', missingDims.length === 0, missingDims.length ? `missing ${missingDims.join(', ')}` : `all ${DIMENSIONS.length}`);
// Build 20 (PR 58 lost its Supply chain and Legal rows and passed): a Feature, First push or Launch gate review covers
// all six dimensions (rule:pre-pr-deep-sweep); alignment is the Version alignment line, checked above. A Fix or Triage
// names what it touched.
// The build 20 sweep: a project that names its own dimensions (.kit/pr-body.json) is held to those, checked above, and
// a row counts only with a result in its second cell.
const SIX = [['privacy'], ['supply chain'], ['legal'], ['code security'], ['gaps', 'test value']];
const filled = (l) => { const cell = (l.split('|')[2] || '').trim(); return cell !== '' && !/^[-\u2013]+$/.test(cell); };
if (tierLine && /^(Feature|First push|Launch gate)$/.test(tierLine[1]) && !(Array.isArray(project.dimensions) && project.dimensions.length)) {
	const lack = SIX.filter((alts) => !dimRows.some((l) => filled(l) && alts.some((a) => l.startsWith(`| ${a}`)))).map((alts) => alts.join(' or '));
	row(`Review covers the six dimensions a ${tierLine[1]} review must`, lack.length === 0, lack.length ? `missing ${lack.join(', ')}` : 'all six');
} else row('Review covers the dimensions its tier needs', true, tierLine && /^(Feature|First push|Launch gate)$/.test(tierLine[1]) ? 'the project\'s own dimensions, checked above' : 'a Fix or Triage names what it touched');
const missingClean = CLEAN.filter((p) => !norm(review).toLowerCase().includes(p.toLowerCase()));
row('Review names secrets and the project lines', missingClean.length === 0, missingClean.length ? `missing: ${missingClean.join(' | ')}` : `all ${CLEAN.length}`);

const opens = (body.match(/<details>/g) ?? []).length;
const closes = (body.match(/<\/details>/g) ?? []).length;
const summaries = (body.match(/<summary>.+<\/summary>/g) ?? []).length;
// GitHub renders markdown inside a fold only after a blank line below its summary.
const blankAfter = lines.every((l, i) => !/<\/summary>$/.test(l.trim()) || lines[i + 1] === '');
row('every fold closes, has a summary and a blank line', opens === closes && opens === summaries && blankAfter, `${opens} open, ${closes} close, ${summaries} summaries`);

// Inline code (`node --flag`) and fenced code blocks are code, not a prose dash.
const inFence = lines.map(((open) => (l) => { if (/^\s*```/.test(l)) { open = !open; return true; } return open; })(false));
const dashed = lines.flatMap((l, i) => {
	// The dual boundary's rule line (exactly ---) is a page break, not a dash in prose.
	if (isFoldTag(l) || inFence[i] || (DUAL && l === '---')) return [];
	const prose = l.replace(/`[^`]*`/g, '');
	if (isTable(l)) return /^\|[\s|:-]+\|$/.test(l.trim()) ? [] : / - /.test(prose) ? [i + 1] : [];
	return / - |--/.test(prose.replace(/^\s*- /, '')) ? [i + 1] : [];
});
row('no spaced dashes in prose', dashed.length === 0, dashed.length ? `lines ${dashed}` : 'none');

// A bullet with its wrapped continuation lines is one block; a long block is the start of a wall.
const blocks = [];
for (const l of lines) {
	if (/^ *- /.test(l)) blocks.push(l.trim());
	else if (/^  +[^ -]/.test(l) && blocks.length) blocks[blocks.length - 1] += ' ' + l.trim();
}
const BULLET_MAX = 240;
const longBullets = blocks.filter((b) => b.length > BULLET_MAX).map((b) => b.length);
row(`every bullet <= ${BULLET_MAX} chars`, longBullets.length === 0, longBullets.length ? `over: ${longBullets}` : `max ${Math.max(...blocks.map((b) => b.length))}`);

// Ceilings from measurement: the total came from three large bodies the owner accepted (about 1,450-1,500 words);
// the on-screen ceiling from the first body in this shape (about 800 words on screen). Re-set them after two
// large PRs in a new project have measured.
const TOTAL_MAX = 1550;
const VISIBLE_MAX = 850;
// The Visuals section has its own caps (6 rows, 3 bars, a why line per row), so it is left out of both ceilings.
// Only the one section the check reads comes off; its own prose cap holds it (the 1.42.0 Visuals sweep).
const one = visualsSections[0];
const flat = body.replace(/\r\n/g, '\n');
const counted = one ? flat.slice(0, one.start) + flat.slice(one.end) : flat;
const total = wordCount(counted);
const visible = wordCount(visibleText(counted));
row(`size: at most ${TOTAL_MAX} words in all`, total <= TOTAL_MAX, `${total} words`);
row(`size: at most ${VISIBLE_MAX} words on screen`, visible <= VISIBLE_MAX, `${visible} words`);
// Intake #50 stage 2: the prose a reader meets before opening a fold. Tables, headings, code and retest: receipts are
// not prose.
const PROSE_MAX = DUAL ? 600 : 300;
const onScreen = wordCount(visibleText(counted.replace(/^ {0,3}(```|~~~)[^\n]*\n[\s\S]*?^ {0,3}\1[^\n]*$/gm, ''))
	.split('\n').filter((l) => !/^\s*(?:\||#{1,6} |<\/?(?:details|summary)\b|retest: |\*\*(?:End Human|Start Agent) Review\*\*\s*$|---\s*$)/.test(l)).map((l) => l.replace(/^\s*(?:[-*+]|\d+[.)])\s+/, '')).join('\n'));
row(`size: at most ${PROSE_MAX} words of prose above the folds`, onScreen <= PROSE_MAX, `${onScreen} words`);
// Intake #50 stage 2: filler that sells and says nothing. A code span is code, and passes.
const FILLER = /\b(delv(?:e|es|ed|ing)|seamless(?:ly)?|robust(?:ly|ness)?|leverag(?:e|es|ed|ing)|comprehensive(?:ly)?|cutting[- ]edge|game[- ]chang\w+|supercharg\w+|unleash\w*|effortless(?:ly)?|revolutionary|it(?:'s| is) worth noting)\b/i;
const filler = proseLines.flatMap((l, i) => { const m = FILLER.exec(l.replace(/`[^`]*`/g, ' ')); return m ? [`${m[1]} @${i + 1}`] : []; });
row('no filler words', filler.length === 0, filler.join(', ') || 'none');

// K367: a retest: commit changes a test with no hold at push, so the owner sees each one here before the merge yes. In CI
// (PR_BASE set) the retest: commits of base..HEAD are read from the checkout, replace objects off, and the body names each
// by its short sha, as scripts/test-integrity.mjs lists it ("retest: <short sha> <subject>").
// Only text the page shows counts: an HTML comment (closed or left open) names nothing. The same block is in
// pr-body-audit-lean.mjs; keep the two alike.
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
// is in pr-body-audit-lean.mjs; keep the two alike.
const pageText = pageLines.join('\n');
// Inline tags and emphasis marks are dropped and whitespace runs (soft breaks too) collapse first, so **none**, _none_,
// <b>none</b> and a claim wrapped over two lines read as the claim they are. Tags are stripped until none is left, so a
// tag split by another (<<b>b>) does not rebuild itself from the pieces.
let untagged = pageText;
for (let before = ''; before !== untagged;) { before = untagged; untagged = untagged.replace(/<\/?[a-z][^>]*>/gi, ''); }
if (/accepted risks:?\s*:?\s*(?:none|nothing)\b|every finding above low (?:is |are )?(?:fixed|resolved)/i.test(untagged.replace(/[*_~`]/g, '').replace(/\s+/g, ' '))) {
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

// PR Body v4 (H5-H10): the human half's shape, the exact boundary, and numbers drawn as bars only where they were measured.
if (DUAL) {
	const kept = lines.map((l) => l.trim()).filter(Boolean);
	const end = kept.indexOf('**End Human Review**');
	const marks = kept.filter((l) => /^\*\*\s*(end human review|start agent review)\s*\*\*$/i.test(l)).length;
	row('boundary is exactly End Human Review / --- / Start Agent Review', end > 0 && marks === 2 && kept[end + 1] === '---' && kept[end + 2] === BOUNDARY_START,
		end < 0 ? 'no **End Human Review** line' : kept.slice(end, end + 3).join(' / '));
	row('Catch-up record fold follows the boundary and closes the body', CATCH_UP !== null, CATCH_UP !== null ? 'found' : 'no immediate balanced fold closing the body');
	row('no "Why it matters:" label', !/why it matters:/i.test(body), 'the brief says it in two sentences');
	row('no Mermaid block', !/^ {0,3}(```|~~~)\s*mermaid/im.test(body), 'pictures are pinned images');
	// The human half: Visuals, then ### 1. to ### N. (What, Why, Before, After), then non-empty Safety checks and rollback.
	const heads = human.split('\n').filter((l) => l.startsWith('### ')).map((l) => l.slice(4));
	const numbered = heads.slice(1, -1);
	const shapeOk = heads[0] === 'Visuals' && heads[heads.length - 1] === 'Safety checks and rollback' && numbered.length >= 1
		&& numbered.every((h, i) => h.startsWith(`${i + 1}. `) && h.length > `${i + 1}. `.length);
	const parts = human.split(/\n(?=### )/).filter((p) => /^### \d+\. /.test(p));
	const unlabelled = parts.filter((p) => !['What:', 'Why:', 'Before:', 'After:'].every((k) => new RegExp(`^- ${k} \\S`, 'm').test(p))).map((p) => p.split('\n')[0]);
	const endLineIdx = pageLines.findIndex((l) => l.trim() === '**End Human Review**');
	const humanShown = pageLines.slice(0, endLineIdx < 0 ? pageLines.length : endLineIdx).join('\n');
	const safetySection = humanShown.split(/\n(?=### )/).find((p) => /^### Safety checks and rollback[ \t]*$/.test(p.split('\n')[0])) || '';
	const safetyOk = /^- \S/m.test(safetySection.slice(safetySection.indexOf('\n') + 1));
	row('human half: Visuals, numbered sections, Safety checks and rollback', shapeOk && unlabelled.length === 0 && safetyOk,
		unlabelled.length ? `no What/Why/Before/After in ${unlabelled.join(', ')}` : !safetyOk ? 'empty Safety checks and rollback' : heads.join(' / '));
	// A bar ([##########], 10 cells of # or .) only on a metric the build record marks measured, with finite numbers and a
	// source, drawn to scale and naming its exact before-to-after values and receipt ("measured: <source>"). Non-path/non-flag
	// code spans stay visible so a bar cannot hide in backticks, widened bar glyphs fail, and each bullet block is read whole.
	const metrics = record && record.card && Array.isArray(record.card.metrics) ? record.card.metrics : [];
	const barOf = (m) => { const top = Math.max(Math.abs(m.before), Math.abs(m.after)); const n = top === 0 ? 0 : Math.round((10 * Math.abs(m.after)) / top); return `[${'#'.repeat(n)}${'.'.repeat(10 - n)}]`; };
	const finite = (m) => m && m.basis === 'measured' && [m.before, m.after].every((v) => typeof v === 'number' && Number.isFinite(v))
		&& typeof m.source === 'string' && m.source.trim() !== '';
	const pathOrFlagSpan = (s) => {
		const inner = s.slice(1, -1);
		return /\/|(?:^|[^\w.])\.[A-Za-z]|[\w-]+\.[A-Za-z]|(?:^|[\s[])-[A-Za-z0-9-]/.test(inner);
	};
	const keepBarSpans = (s) => s.replace(/`[^`]*`/g, (m) => (pathOrFlagSpan(m) ? ' ' : m));
	const BAR_LIKE = /\[(?=[#.=\-|*+:~/_\\ ]*[#.=\-|*+:~/_\\])[#.=\-|*+:~/_\\ ]{3,}\]|\[[#.=\-|*+:~/_\\ ]*[#=|][#.=\-|*+:~/_\\ ]*\]/g;
	const escRe = (s) => String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
	const barBlocks = [];
	for (let i = 0; i < proseLines.length; i++) {
		if (/^ *- /.test(proseLines[i])) {
			let text = proseLines[i];
			let j = i + 1;
			while (j < proseLines.length && /^ {2,}\S/.test(proseLines[j]) && !/^ *- /.test(proseLines[j])) {
				text += ` ${proseLines[j].trim()}`;
				j++;
			}
			barBlocks.push({ line: i + 1, text, bullet: true });
			i = j - 1;
		} else {
			barBlocks.push({ line: i + 1, text: proseLines[i], bullet: false });
		}
	}
	const badBars = barBlocks.flatMap((blk) => {
		const cleaned = keepBarSpans(blk.text);
		const drawn = cleaned.match(BAR_LIKE) || [];
		if (!drawn.length) return [];
		const ok = blk.bullet && drawn.length === 1 && /^\[[#.]{10}\]$/.test(drawn[0])
			&& metrics.some((m) => {
				if (!finite(m)) return false;
				const unit = typeof m.unit === 'string' && m.unit.trim() ? ` ${m.unit.trim()}` : '';
				const moveRe = new RegExp(`${escRe(barOf(m))} ${escRe(`${m.before} to ${m.after}${unit}`)}(?=$|[\\s,;.)])`);
				return cleaned.includes(`**${m.name.trim()}:**`) && moveRe.test(cleaned) && cleaned.includes(`measured: ${m.source.trim()}`);
			});
		return ok ? [] : [blk.line];
	});
	row('bars only on measured metrics, to scale, with a receipt', badBars.length === 0, badBars.length ? `lines ${badBars}` : 'none unmeasured');
}

// The agents' confirmation phrase never goes out (rule:agent-canary).
row('no confirmation phrase', !carriesPhrase(body), 'rule:agent-canary');

// Shipped code needs a version bump, or the body says none is due (rule:post-merge-check).
const bump = versionBumpCheck(body);
row('version bumped, or no user-facing change', bump.ok, bump.detail);

for (const r of rows) console.log(`${r.ok ? 'PASS' : 'FAIL'}  ${r.name.padEnd(46)} ${r.detail}`);
const passed = rows.every((r) => r.ok);
console.log(passed ? 'AUDIT PASSED' : 'AUDIT FAILED');
process.exitCode = passed ? 0 : 1;
