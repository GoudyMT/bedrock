import crypto from 'node:crypto';
import { chmodSync, closeSync, constants as fsConstants, existsSync, fstatSync, lstatSync, mkdirSync, openSync, readFileSync, writeSync } from 'node:fs';
import path from 'node:path';
import safeSpawn from './safe-spawn.cjs';
import { carriesPhrase } from './canary-phrase.mjs';
import { versionBumpCheck, leanFitCheck } from './version-bump-check.mjs';
import { attributionFaults, entities } from './no-attribution.mjs';

const SECRET_VALUE_RE = String.raw`[^\s"'$<{]`;
const SECRET_VALUE = [
	['anthropic key', /sk-ant-[A-Za-z0-9_-]{20,}/],
	['openai-style key', /\bsk-(?:proj-|svcacct-)?[A-Za-z0-9_-]{32,}/],
	['stripe-style key', /\b[rs]k_(?:live|test)_[A-Za-z0-9]{16,}/],
	['stripe webhook secret', /\bwhsec_[A-Za-z0-9]{24,}/],
	['github token', /\bgh[pousr]_[A-Za-z0-9]{30,}/],
	['github fine-grained token', /\bgithub_pat_[A-Za-z0-9_]{50,}/],
	['slack token', /\bxox[abposr]-[A-Za-z0-9-]{20,}/],
	['google api key', /\bAIza[A-Za-z0-9_-]{35}\b/],
	['npm token', /\bnpm_[A-Za-z0-9]{36}\b/],
	['aws access key', /\bAKIA[0-9A-Z]{16}\b/],
	['private key block', /-----BEGIN [A-Z ]*PRIVATE KEY( BLOCK)?-----/],
	['azure storage key', /\bAccountKey=[A-Za-z0-9+/]{40,}={0,2}/],
	['gitlab token', /\bglpat-[A-Za-z0-9_-]{20,}/],
	['hugging face token', /\bhf_[A-Za-z0-9]{30,}/],
	['sendgrid key', /\bSG\.[A-Za-z0-9_-]{20,}\.[A-Za-z0-9_-]{20,}/],
	['google oauth secret', /\bGOCSPX-[A-Za-z0-9_-]{20,}/],
	['xai api key', /\bxai-[A-Za-z0-9_-]{20,}/],
	['google oauth access token', /\bya29\.[A-Za-z0-9_.-]{20,}/],
	['google oauth refresh token', /(?<![A-Za-z0-9_/-])1\/\/[A-Za-z0-9_-]{20,}/],
	['slack webhook', /hooks\.slack\.com\/services\/T[A-Za-z0-9]+\/B[A-Za-z0-9]+\/[A-Za-z0-9]{20,}/],
	['putty private key', /PuTTY-User-Key-File-\d+:/],
	['jwt', /\beyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/],
	['url with a password', /\b[a-z][a-z0-9+.-]*:\/\/[^\s:/@]+:[^\s@/$<{]{6,}@[^\s/]+/i],
	['bearer header', new RegExp(String.raw`\bauthorization\s*:\s*(bearer|basic|token)\s+${SECRET_VALUE_RE}{16,}`, 'i')],
	['assigned secret', /(api[_-]?key|secret|token|password|bearer)["']?\s*[:=]\s*["'][^"'\s]{16,}["']/i],
	['assigned secret', /(api[_-]?key|secret|token|passw(or)?d|access[_-]?key)\w*\s*[:=]\s*(?![A-Za-z_]\w*(\.\w+)+\b)(?=[A-Za-z0-9+/=_.~-]*\d)[A-Za-z0-9+/=_.~-]{16,}(?![^\s;,])/i],
];

const LEAN_MARKER = '<!-- pr-body:lean-v4 -->';
function semverParts(ver) {
	const m = /^v?(\d+)\.(\d+)\.(\d+)$/.exec(String(ver ?? ''));
	return m ? [Number(m[1]), Number(m[2]), Number(m[3])] : null;
}
function semverAtLeast(ver, floor) {
	const p = semverParts(ver);
	if (!p) return false;
	return p[0] > floor[0] || (p[0] === floor[0] && (p[1] > floor[1] || (p[1] === floor[1] && p[2] >= floor[2])));
}
function ensurePlainShadowDir(dir) {
	const abs = path.resolve(dir);
	const parsed = path.parse(abs);
	const parts = abs.slice(parsed.root.length).split(/[\\/]+/).filter(Boolean);
	let cur = parsed.root;
	for (const part of parts) {
		cur = path.join(cur, part);
		if (process.platform === 'darwin' && (cur === '/var' || cur === '/tmp' || cur === '/etc')) continue;
		const st = lstatSync(cur, { throwIfNoEntry: false });
		if (st) {
			if (st.isSymbolicLink() || !st.isDirectory()) return false;
		} else {
			try { mkdirSync(cur, { mode: 0o700 }); } catch (e) { if (!e || e.code !== 'EEXIST') throw e; }
			const post = lstatSync(cur);
			if (post.isSymbolicLink() || !post.isDirectory()) return false;
		}
	}
	return true;
}
function writeShadowFile(file, fields) {
	let fd = null;
	try {
		if (!ensurePlainShadowDir(path.dirname(file))) { process.stderr.write('hookFault\n'); return; }
		const pre = lstatSync(file, { throwIfNoEntry: false, bigint: true });
		if (pre && (pre.isSymbolicLink() || !pre.isFile() || pre.nlink !== 1n)) { process.stderr.write('hookFault\n'); return; }
		const clean = {};
		for (const k of Object.keys(fields).sort()) clean[k] = fields[k];
		const rowSha256 = crypto.createHash('sha256').update(JSON.stringify(clean)).digest('hex');
		const line = JSON.stringify({ ...fields, rowSha256 });
		if (Buffer.byteLength(line) > 400 || /[^\x20-\x7e]/.test(line)) { process.stderr.write('hookFault\n'); return; }
		const nof = fsConstants.O_NOFOLLOW || 0;
		const flags = pre
			? (fsConstants.O_APPEND | fsConstants.O_WRONLY | nof)
			: (fsConstants.O_CREAT | fsConstants.O_EXCL | fsConstants.O_APPEND | fsConstants.O_WRONLY | nof);
		fd = openSync(file, flags, 0o600);
		const fst = fstatSync(fd, { bigint: true });
		if (!fst.isFile() || fst.nlink !== 1n) { process.stderr.write('hookFault\n'); return; }
		if (pre && (fst.dev !== pre.dev || fst.ino !== pre.ino)) { process.stderr.write('hookFault\n'); return; }
		if (!pre) {
			const post = lstatSync(file, { bigint: true });
			if (post.isSymbolicLink() || post.dev !== fst.dev || post.ino !== fst.ino) { process.stderr.write('hookFault\n'); return; }
		}
		writeSync(fd, `${line}\n`, undefined, 'utf8');
		if (process.platform !== 'win32') { try { chmodSync(file, 0o600); } catch { /* Windows keeps the mode it can */ } }
	} catch { process.stderr.write('hookFault\n'); } finally {
		if (fd !== null) { try { closeSync(fd); } catch { /* ignore */ } }
	}
}
// Fail-open shadow row. A link, junction, or hard link is a hookFault and is not written through.
function emitShadow(env, fileName, envKey, fields) {
	try {
		const override = env[envKey] || '';
		if (env.NODE_TEST_CONTEXT && !override) return;
		if (!override && env.KIT_SHADOW_OPT_IN !== '1' && (env.CI || env.GITHUB_ACTIONS)) return;
		let file = override;
		if (!file) {
			const common = safeSpawn.gitRead(process.cwd(), ['rev-parse', '--git-common-dir'], { encoding: 'utf8' });
			if (!common || common.status !== 0 || common.error || !String(common.stdout || '').trim()) { process.stderr.write('hookFault\n'); return; }
			file = path.join(path.resolve(process.cwd(), common.stdout.trim()), 'shadow', fileName);
		}
		writeShadowFile(file, fields);
	} catch { process.stderr.write('hookFault\n'); }
}

const [file, title, number] = process.argv.slice(2);
// The squash subject on main is the title plus " (#n)": with no number yet, room is kept for four digits (K16).
const squash = title.length + (/^\d+$/.test(number || '') ? number.length + 4 : 8);
// Read as the page shows it: an entity (&#65;I) is the character it stands for.
// A CRLF body reads as the LF body GitHub shows; trailing ASCII spaces and blank lines are trimmed in O(n) without touching tabs, NBSP or BOM.
const trimTail = (s) => { let e = s.length; while (e > 0 && (s[e - 1] === ' ' || s[e - 1] === '\n')) e--; return s.slice(0, e); };
const written = trimTail(readFileSync(file, 'utf8').replace(/\r\n?/g, '\n'));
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
// A Standard body (### Summary or ### Visuals) delegates to the full audit. Lean v4 keeps End/Start and the
// catch-up record, so those marks no longer delegate. The marker is read on the raw line 2, before comments are cut.
const markerOnLine2 = written.split('\n')[1] === LEAN_MARKER;
let cwdVersion = '';
const versionRoot = safeSpawn.gitRead(process.cwd(), ['rev-parse', '--show-toplevel'], { encoding: 'utf8' });
const versionDir = versionRoot.status === 0 && versionRoot.stdout.trim() ? versionRoot.stdout.trim() : process.cwd();
try { cwdVersion = readFileSync(path.join(versionDir, 'VERSION'), 'utf8').trim(); } catch (e) {
	// A missing VERSION grandfathers pre-2.3.2 bodies. Any other read error fails closed.
	if (!e || e.code !== 'ENOENT') {
		process.stderr.write('hookFault\n');
		console.log('AUDIT FAILED');
		process.exitCode = 1;
		process.exit(1);
	}
}
const LEAN_V4 = markerOnLine2 || semverAtLeast(cwdVersion, [2, 3, 2]);
const DUAL = !markerOnLine2 && pageLines.some((l) => /^### (Summary|Visuals)$/.test(l.replace(/(`+)[^`]*?\1/g, ' ')));
if (DUAL) {
	await import('./pr-body-audit.mjs');
	process.exit(process.exitCode ?? 0);
}
const BOUNDARY_START = '**Start Agent Review**';
row('no unclosed code fence', !shownBody.unclosed, shownBody.unclosed ? `the fence opened at line ${shownBody.unclosed} never closes` : 'none');
const attribution = attributionFaults(written);
row('no attribution block', attribution.length === 0, attribution.join(', ') || 'none');

const subject = title.replace(/^[a-z]+(\([a-z0-9-]+\))?: /, '');
row('title is type: subject, at most 72 with the squash suffix (smaller PR)', /^(feat|fix|refactor|test|docs|chore|security|perf)(\([a-z0-9-]+\))?: [a-z0-9`]/.test(title) && /^[\x20-\x7e]+$/.test(title) && squash <= 72, `${title} (${squash} with the suffix)`);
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

const isNonAscii = (c) => { const n = c.charCodeAt(0); return n > 0x7e || (n < 0x20 && c !== '\n'); };
const nonAscii = [...written].filter(isNonAscii).length + [...body].filter(isNonAscii).length;
const badEntities = [...written.matchAll(/&([a-z]+);|&(nbsp)(?![a-z0-9])/gi)]
	.map((m) => m[0])
	.filter((e) => !/^&(lt|gt|amp|quot);$/i.test(e));
row('0 non-ASCII characters', nonAscii === 0 && badEntities.length === 0,
	badEntities.length ? `found ${nonAscii} non-ASCII, disallowed entities: ${badEntities.slice(0, 5).join(', ')}` : `found ${nonAscii}`);

const banned = [/\bAI\b/, /\bagents?\b/i, /\bsubagents?\b/i, /\bclaude\b/i, /\banthropic\b/i, /\bswarm\b/i, /\bopus\b/i, /\bsonnet\b/i, /\bbuilders?\b/i, /\bcheckers?\b/i, /\bLLM\b/];
// K115 (1.42.0): a code span quoting a path or a command (a slash, a dot or a flag) is code; a span of bare words is
// still those words (the 1.42.0 Visuals sweep: `Claude Opus` passed).
const prose = (l) => l.replace(/`[^`]*`/g, (s) => (/[/.]|(^|\s)-/.test(s.slice(1, -1)) ? '``' : s));
// The one exempt line: the exact boundary **Start Agent Review**, alone on its line.
const bannedHits = banned.flatMap((re) => proseLines.flatMap((l, i) => (!((DUAL || LEAN_V4) && l === BOUNDARY_START) && re.test(prose(l)) ? [`${re} @${i + 1}`] : [])));
row('no mechanism or AI words', bannedHits.length === 0, bannedHits.join(', ') || 'none');

const vault = /docs\/sweeps|docs\/superpowers|docs\/decisions|_Master|_Working|_Active|_Session|_Loop|\.claude\//;
const vaultHits = lines.flatMap((l, i) => (vault.test(l) ? [i + 1] : []));
row('no vault paths', vaultHits.length === 0, vaultHits.length ? `lines ${vaultHits}` : 'none');

// Lean v4 (from 2.3.2, or any body whose raw line 2 is the marker). Older bodies with no marker keep Changes / Gates / Notes.
const at = ['**Changes**', '**Gates**', '**Notes** - '].map((s) => body.indexOf(s));
const gates = at[1] < 0 ? [] : body.slice(at[1], at[2] < 0 ? undefined : at[2]).split('\n').filter((l) => l.startsWith('- ['));
if (LEAN_V4) {
	const page = pageLines;
	const pageText = page.join('\n');
	const lineAt = (re) => page.findIndex((l) => re.test(l));
	row('lean v4 marker on line 2', markerOnLine2, markerOnLine2 ? 'line 2' : 'missing on line 2');
	const firstHead = lineAt(/^### /);
	const briefLines = (firstHead < 0 ? page.slice(1) : page.slice(1, firstHead)).map((l) => l.trim()).filter((l) => l && l !== LEAN_MARKER);
	const briefAt = briefLines.length ? page.findIndex((l, i) => i > 0 && (firstHead < 0 || i < firstHead) && l.trim() && l.trim() !== LEAN_MARKER) : -1;
	row('brief before numbered sections', briefLines.length > 0, briefLines.length ? `${briefLines.length} lines` : 'none');
	const heads = [];
	page.forEach((l, i) => { const m = /^### (\d+)\. .+$/.exec(l); if (m) heads.push({ n: Number(m[1]), i, line: l }); });
	let numbered = heads.length > 0 && heads.every((h, i) => h.n === i + 1);
	for (let i = 1; i < heads.length; i++) if (heads[i].i <= heads[i - 1].i) numbered = false;
	for (let i = 0; i < heads.length; i++) {
		const start = heads[i].i + 1;
		const nextHead = page.findIndex((l, j) => j > heads[i].i && /^### /.test(l));
		const part = page.slice(start, nextHead < 0 ? page.length : nextHead);
		for (const label of ['What:', 'Why:', 'Before:', 'After:']) {
			const re = new RegExp(`^${label.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\s+\\S`);
			if (!part.some((l) => re.test(l.trim()))) numbered = false;
		}
	}
	row('numbered sections name What, Why, Before and After', numbered, heads.length ? heads.map((h) => h.line).join('; ') : 'none');
	const safetyAt = lineAt(/^### Safety checks and rollback$/);
	const boundaryAt = lineAt(/^\*\*End Human Review\*\*$/);
	const safetyStop = boundaryAt > safetyAt ? boundaryAt : page.length;
	const safetyText = safetyAt < 0 ? '' : page.slice(safetyAt + 1, safetyStop).join('\n').trim();
	row('safety checks and rollback', safetyAt >= 0 && safetyText.length > 0, safetyAt < 0 ? 'missing' : safetyText.slice(0, 80) || 'empty');
	const kept = page.map((l) => l.trim()).filter(Boolean);
	const end = kept.indexOf('**End Human Review**');
	const marks = kept.filter((l) => /^\*\*\s*(end human review|start agent review)\s*\*\*$/i.test(l)).length;
	row('boundary is exactly End Human Review / --- / Start Agent Review', end > 0 && marks === 2 && kept[end + 1] === '---' && kept[end + 2] === BOUNDARY_START,
		end < 0 ? 'no **End Human Review** line' : kept.slice(end, end + 3).join(' / '));
	const startAt = lineAt(/^\*\*Start Agent Review\*\*$/);
	const catchAt = page.findIndex((l) => /^<summary>\s*Catch-up record/i.test(l.trim()));
	const catchEnd = catchAt < 0 ? -1 : page.findIndex((l, i) => i > catchAt && /<\/details>/i.test(l));
	const catchText = catchAt < 0 ? '' : page.slice(catchAt, catchEnd < 0 ? undefined : catchEnd).join('\n');
	const dims = ['privacy', 'supply chain', 'legal', 'code security', 'secrets or account information'];
	const catchFlat = catchText.replace(/\s+/g, ' ');
	const missingDims = dims.filter((d) => !catchFlat.includes(d));
	const tierOk = /(?:feature|fix|triage|first push|launch gate)[ -]tier\b|sweep exempt\b/i.test(catchText) && !/not sweep exempt/i.test(catchText);
	row('catch-up record names the tier and five review dimensions', catchAt >= 0 && tierOk && missingDims.length === 0,
		missingDims.length ? `missing ${missingDims.join(', ')}` : tierOk ? 'named' : 'no tier');
	const pieces = briefAt >= 0 && heads.length > 0 && safetyAt >= 0 && boundaryAt >= 0 && startAt >= 0 && catchAt >= 0;
	const ordered = !pieces || (briefAt < heads[0].i && heads[heads.length - 1].i < safetyAt && safetyAt < boundaryAt && boundaryAt < startAt && startAt < catchAt);
	row('sections stay in order', ordered, 'brief, numbered sections, safety, boundary, catch-up');
	row('no legacy lean headings', !(pageText.includes('**Changes**') || pageText.includes('**Gates**') || pageText.includes('**Notes** - ')), 'Changes, Gates and Notes belong to the old Lean body');
	row('no Visuals section in a Lean body', !/^[ \t]*>?[ \t]{0,3}#{1,6}[ \t]+(?:Visuals|Summary)(?:[ \t]+#+)?[ \t]*$/im.test(pageText) && !/<h[1-6]\b[^>]*>\s*(?:Visuals|Summary)\s*<\/h[1-6]>/i.test(pageText) && !/<summary>\s*Visuals:/i.test(pageText), 'a Lean v4 body has no Summary or Visuals heading');
} else if (!DUAL) {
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
const spacedDash = lines.flatMap((l, i) => {
	if (inFence[i] || l === LEAN_MARKER) return [];
	if ((DUAL || LEAN_V4) && (l === '---' || /^\|[\s|:-]+\|$/.test(l.trim()))) return [];
	const bare = l.replace(/`[^`]*`/g, '').replace((DUAL || LEAN_V4) ? /^\s*- / : /^- /, '');
	return / - |--/.test(LEAN_V4 ? bare : bare.replace('**Notes** - ', '')) ? [i + 1] : [];
});
row('no spaced dashes in prose', spacedDash.length === 0, spacedDash.length ? `lines ${spacedDash}` : 'none');

// Every small PR (docs, chore, test, a dependency or security bump, any minor update) gets the small body: short,
// informative, never a dump. The limits were measured from a body the owner pointed to as the model (about 150
// words, 16 lines); bodies past them had drifted into dumps. Re-measure for a new project. A bump names
// only the figures it can move (the audit, the budgets) inside the one tests-and-CI gate line.
const nonEmpty = lines.filter((l) => l.trim() !== '').length;
const words = body.split(/\s+/).filter(Boolean).length;
const changes = body.slice(at[0], at[1]).split('\n').filter((l) => l.startsWith('- ')).length;
if (LEAN_V4) row('size: small body (<= 350 words)', words <= 350, `${words} words`);
else if (!DUAL) row(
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

	const secret = SECRET_VALUE.some(([, re]) => re.test(body));
	if (secret) row('no secret value in the body', false, 'a secret value is on the page');
	for (const r of rows) console.log(`${r.ok ? 'PASS' : 'FAIL'}  ${r.name.padEnd(38)} ${r.detail}`);
	const ok = rows.every((r) => r.ok) && !secret;
	console.log(ok ? 'AUDIT PASSED' : 'AUDIT FAILED');
	process.exitCode = ok ? 0 : 1;
	const verdict = SECRET_VALUE.some(([, re]) => re.test(body)) ? 'fail:[redacted]' : (ok ? 'pass' : 'fail');
	emitShadow(process.env, 'shadow-evt-0473-lean-v4.jsonl', 'SHADOW_EVT_0473_LEAN_V4', {
		at: new Date().toISOString(), canary: process.env.KIT_SHADOW_CANARY === '1', verdict, hookFault: false,
	});
}
