#!/usr/bin/env node
// State as data (T4, 1.34.0). On 1.33.1 four tracking files stated the next action by hand, and three of them were
// two releases stale while the fourth was current: every closeout edited some and missed others. Now the next action,
// what waits on the owner, the carry-overs and the kit version live once, in _State.json, and the owner's decisions in
// _Decisions.jsonl with an id, the words and the reason. The Resume Point in _Active Plan.md and the dashboard lines in
// _Working Memory.md are generated between markers from the data; text outside the markers stays the owner's.
//
// Two lists keep apart what blocks work and what only waits (E15): "blocking" needs the owner before work goes on,
// "waiting" needs the owner's eyes sometime and work goes on.
//
// Usage (from the project folder; one command per call, never chained):
//   node .claude/state.mjs show [--json]                     the next action, what blocks, what waits
//   node .claude/state.mjs set next|then|phase|last-session|kit <text>
//   node .claude/state.mjs add blocking|waiting|carry <text>  prints the new id (B-n, W-n, C-n; never given twice)
//   node .claude/state.mjs done <id>                          removes an item
//   node .claude/state.mjs decide --from <file.json> [--unchecked]
//        the file holds { "decision", "words", "why", "supersedes"? }; it is read, recorded and removed. The words
//        must be found word for word in one of the owner's messages or pop-up answers in this session's transcript;
//        --unchecked records them marked "as the session recorded them, not checked" instead.
//   node .claude/state.mjs decisions [text]                   the decisions, or those that contain the text
//   node .claude/state.mjs render [--overwrite]               writes the generated blocks from the data; refuses a
//                                                              block edited by hand since the last render
//   node .claude/state.mjs check                              exit 1 on any fault below
//   node .claude/state.mjs init                               once, in a project from before 1.34.0: moves the
//                                                              filled-in Resume Point into the data and marks the blocks
// The improvement list and the roadmap (1.35.0, list-data.mjs holds the shape and the reasons):
//   node .claude/state.mjs list [text] [--all]                the open rows, ranked (or every row), one short line each
//   node .claude/state.mjs list --agent | --full              one JSON line a row with short fields | the whole titles
//   node .claude/state.mjs step move <step> before|after <step>   place a roadmap step (by its name or release)
//   node .claude/state.mjs list --step <step>                 one roadmap step's rows (its name, build number or release)
//   node .claude/state.mjs list shorten                       once: a short name for each row from before 1.36.0
//   node .claude/state.mjs item <id> [--json]                 the whole row
//   node .claude/state.mjs list caught | audit                the catch rate and found to shipped by origin; the rows
//                                                              still owed a label
//   node .claude/state.mjs list import <file.md>              once: a markdown list into _List.jsonl, whole or not at all
//   node .claude/state.mjs item add --from <file.json>        a new row, every label it owes included
//   node .claude/state.mjs item set <id> <field> <value>      tag ("done 1.35.0"), caught-by, escaped, measured, origin ...
//                                                             verify <file>: the result done needs (its RELEASE COMPLETE line)
//   node .claude/state.mjs park add <text> | triage <id> now|next|drop --why <reason> | list | check
//                                                             the parking lot, .kit/parking-lot.jsonl; item set also logs
//                                                             each change to .kit/list-moves.jsonl
//   node .claude/state.mjs step set <step> release|carries|state <text>
//   node .claude/state.mjs step rename <step or release> <new name>
// render also writes the roadmap, counts and rows blocks (list:begin markers) in any of the project's markdown files.
//
// What check proves: each generated block equals what the data renders; no label a session reads (NEXT, Pending the
// owner ...) sits outside its block; the kit version in the data is the one installed; every item id is well formed;
// every decision row is whole and the committed rows are unchanged (where git has a copy); each row that claims the
// owner's words has them in the owner's turn its record points to (where that transcript is on this machine); every
// D-n named in a tracking file has a row. What it cannot see: whether the next action is still true, a note relayed
// into the owner's turn by another agent, a ruling contradicted without --supersedes, whether a
// pointer means the ruling it lands on, and pointers outside the tracking files.
// Exit 0 done or passed, 1 refused or a check fault, 2 a usage error.
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import * as list from './list-data.mjs';
import { retiredHits, retiredList, hitLine } from './retired-check.mjs';

// The second source for the release check's log (doneProof): a copy of this file run beside too few files has none, and
// then reads its own .git folder only, which refuses more, never less.
let commonDirFs = () => null;
try { ({ commonDirFs } = await import('./cli.mjs')); } catch { /* the own .git folder is read alone */ }

const STATE = '_State.json';
// install project fills this in, so a caller cannot move the transcripts with CLAUDE_CONFIG_DIR (as owner-yes.cjs).
const INSTALLED_HOME = "{{CLAUDE_HOME}}";
const installed = !INSTALLED_HOME.startsWith('{' + '{');
// K78 (1.36.0): the project read is where the shell stands when that is a project; run from outside any project, an
// installed copy reads its own project (the folder above its .claude), never the kit's template folder. On 1.35.0 a
// run from another folder said "no _List.jsonl", which reads as an empty list.
const isProject = (d) => ['_State.json', '_List.jsonl'].some((f) => fs.existsSync(path.join(d, f)));
const OWN = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const ROOT = !isProject(process.cwd()) && installed && isProject(OWN) ? OWN : process.cwd();
const DECISIONS = '_Decisions.jsonl';
const PLAN = '_Active Plan.md';
const MEMORY = '_Working Memory.md';
// The tracking files a D-n pointer may sit in.
const TRACKING = ['_Start Here.md', PLAN, MEMORY, '_Loop Learnings.md', '_Session Log.md', '_Master Roadmap.md', STATE, list.LIST];
const BEGIN = '<!-- state:begin: generated by .claude/state.mjs from _State.json; change it with state.mjs, never by hand -->';
const END = '<!-- state:end -->';
const IS_BEGIN = /^<!-- state:begin\b.*-->$/;
const IS_END = /^<!-- state:end -->$/;
const KINDS = { blocking: 'B', waiting: 'W', carry: 'C' };
const LIST = { B: 'blocking', W: 'waiting', C: 'carry_overs' };
const FIELDS = { next: 'next', then: 'then', phase: 'phase', 'last-session': 'last_session', kit: 'kit' };
// The labels the resume packet and a session read (resume-packet.mjs): a generated block keeps them word for word.
const CARRY = 'Carry-overs from the last PR';
const CARRY_LABEL = `**${CARRY} (only those the owner said yes to; close in this run):**`;
const WAITING = 'Waiting for the owner\'s eyes';
const LABELS = { [PLAN]: ['Updated', 'NEXT', 'Then', CARRY, 'Pending the owner', WAITING], [MEMORY]: ['Last Session', 'Kit', 'Current Phase', 'Resume Point'] };
const claudeHome = () => (installed ? INSTALLED_HOME : process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), '.claude'));

const today = () => new Date().toISOString().slice(0, 10);
const file = (rel) => path.join(ROOT, rel);
const readText = (rel) => { try { return fs.readFileSync(file(rel), 'utf8'); } catch { return null; } };
const placeholder = (v) => /^<.*>$/.test(String(v ?? ''));
const sha = (t) => crypto.createHash('sha256').update(t).digest('hex').slice(0, 16);
// One line of plain text: no line break of any kind (C0, C1, the Unicode line and paragraph separators), and no comment
// marker that could end a block early or start a new one.
const clean = (s) => String(s ?? '').replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]+/g, ' ').replace(/<!--/g, '<! --').replace(/-->/g, '-- >').replace(/\s+/g, ' ').trim();
const esc = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
// A label as the packet reads it, with an optional note in brackets: **Name:**, **Name**: or **Name (note):**.
const labelRe = (name) => new RegExp(`^\\*\\*${esc(name)}(?: \\(([^)\\n]*)\\))?(?::\\*\\*|\\*\\*:)\\s*`);

/**
 * Write a file whole: a temporary file with a random name, made new (never through a planted name), then renamed over
 * the target. A target that is a link is refused, as install refuses it, so a linked vault copy never goes stale
 * silently. On any failure the temporary file is removed and the target is as it was.
 */
function write(rel, text) {
	const target = file(rel);
	let st = null;
	try { st = fs.lstatSync(target); } catch { /* new file */ }
	if (st && (st.isSymbolicLink() || !st.isFile() || st.nlink > 1)) throw new Error(`${rel} is a link or not a plain file, which state.mjs never writes through`);
	const tmp = `${target}.${crypto.randomBytes(6).toString('hex')}.tmp`;
	try {
		fs.writeFileSync(tmp, text, { flag: 'wx' });
		fs.renameSync(tmp, target);
	} catch (e) {
		try { fs.rmSync(tmp, { force: true }); } catch { /* gone */ }
		throw new Error(`${rel} could not be written (${clean(e.code || e.message)}); it is unchanged`);
	}
}

/** The state, or a reason it cannot be read. Every id is checked here, so no id can carry a line or a marker. */
function loadState() {
	const text = readText(STATE);
	if (text === null) return { why: `no ${STATE}: run node .claude/state.mjs init` };
	let s;
	try { s = JSON.parse(text); } catch { return { why: `${STATE} is not JSON` }; }
	if (!s || typeof s !== 'object' || Array.isArray(s)) return { why: `${STATE} is not an object` };
	for (const k of ['next', 'then', 'phase', 'last_session', 'updated', 'kit']) if (s[k] !== undefined && typeof s[k] !== 'string') return { why: `${STATE}: "${k}" is not text` };
	s.seq = { B: 0, W: 0, C: 0, ...(s.seq || {}) };
	const seen = new Set();
	for (const [kind, k] of Object.entries(LIST)) {
		if (s[k] === undefined) s[k] = [];
		if (!Number.isSafeInteger(s.seq[kind]) || s.seq[kind] < 0) return { why: `${STATE}: seq.${kind} is not a whole number` };
		if (!Array.isArray(s[k])) return { why: `${STATE}: "${k}" is not a list` };
		for (const i of s[k]) {
			const m = i && typeof i.what === 'string' && typeof i.id === 'string' && new RegExp(`^${kind}-(\\d{1,9})$`).exec(i.id);
			if (!m) return { why: `${STATE}: an item in "${k}" is not { id: "${kind}-<n>", what }` };
			if (seen.has(i.id) || Number(m[1]) > s.seq[kind]) return { why: `${STATE}: ${i.id} is given twice or above seq.${kind}` };
			seen.add(i.id);
		}
	}
	if (s.rendered !== undefined && (typeof s.rendered !== 'object' || Array.isArray(s.rendered) || s.rendered === null)) return { why: `${STATE}: "rendered" is not an object` };
	if (s.roadmap === undefined) s.roadmap = [];
	if (!Array.isArray(s.roadmap) || s.roadmap.some((x) => !x || ['step', 'release', 'carries', 'state'].some((k) => typeof x[k] !== 'string')) || s.roadmap.some((x) => !clean(x.step))) return { why: `${STATE}: "roadmap" is not a list of { step, release, carries, state }` };
	// A step name may repeat ("fix" for two fix releases); the step with its release is one step.
	if (new Set(s.roadmap.map((x) => `${x.step}\n${x.release}`)).size !== s.roadmap.length) return { why: `${STATE}: a roadmap step is given twice with the same release` };
	// list import's record of each row it moved: [tag, text hash] by id (list-data.mjs, importMark).
	if (s.list_import === undefined) s.list_import = {};
	if (!s.list_import || typeof s.list_import !== 'object' || Array.isArray(s.list_import) || Object.values(s.list_import).some((m) => !Array.isArray(m) || m.length !== 2 || m.some((x) => typeof x !== 'string'))) return { why: `${STATE}: "list_import" is not a record of [tag, hash] by row id` };
	return { state: s };
}
const saveState = (s, { touch = true } = {}) => { if (touch) s.updated = today(); write(STATE, `${JSON.stringify(s, null, 2)}\n`); };

const DATE = /^\d{4}-\d{2}-\d{2}$/;
/** The decisions in order, or a reason the file is not a clean record. */
function loadDecisions(text = readText(DECISIONS)) {
	if (text === null) return { rows: [], lines: [] };
	const rows = [];
	const lines = text.split(/\r?\n/).filter((l) => l.trim());
	for (let i = 0; i < lines.length; i++) {
		let d;
		try { d = JSON.parse(lines[i]); } catch { return { why: `${DECISIONS} row ${i + 1} is not JSON` }; }
		if (!d || d.id !== `D-${rows.length + 1}`) return { why: `${DECISIONS} row ${i + 1}: expected id D-${rows.length + 1}` };
		if (!DATE.test(String(d.date)) || ['decision', 'words', 'why'].some((k) => typeof d[k] !== 'string' || !clean(d[k]))) return { why: `${DECISIONS}: ${d.id} lacks its date, decision, words or why` };
		if (d.supersedes != null) {
			if (!rows.some((r) => r.id === d.supersedes)) return { why: `${DECISIONS}: ${d.id} supersedes ${clean(d.supersedes)}, which is not an earlier decision` };
			if (rows.some((r) => r.supersedes === d.supersedes)) return { why: `${DECISIONS}: ${d.id} supersedes ${clean(d.supersedes)}, which an earlier decision already supersedes (supersede the newest)` };
		}
		rows.push(d);
	}
	return { rows, lines };
}

// A repo's own config must not run a program, and git starts from Node's own folder (as resume-packet.mjs).
const NO_PROGRAMS = ['-c', 'core.fsmonitor=false', '-c', 'protocol.allow=never'];
const git = (...a) => spawnSync('git', ['--no-optional-locks', '-C', ROOT, ...NO_PROGRAMS, ...a], { encoding: 'utf8', cwd: path.dirname(process.execPath), timeout: 10000, env: { ...process.env, GIT_CEILING_DIRECTORIES: path.dirname(ROOT) } });
/** The committed copy of the decisions, or null where git keeps none (no repo, not tracked, gitignored). */
function committedDecisions() {
	const r = git('show', `HEAD:./${DECISIONS}`);
	return r.status === 0 ? r.stdout : null;
}

const items = (list) => (list.length ? list.map((i) => `- ${i.id}: ${clean(i.what)}${i.since ? ` (since ${clean(i.since)})` : ''}`) : ['- none']);
/** The two generated blocks, as lines between the markers. */
function views(s) {
	const plan = [`**Updated:** ${clean(s.updated)}`, '', `**NEXT:** ${clean(s.next)}`, ''];
	if (clean(s.then)) plan.push(`**Then:** ${clean(s.then)}`, '');
	plan.push(CARRY_LABEL, ...items(s.carry_overs), '', '**Pending the owner:**', ...items(s.blocking), '',
		`**${WAITING} (work goes on):**`, ...items(s.waiting));
	const memory = [`**Last Session:** ${clean(s.last_session)}`, '', `**Kit:** ${clean(s.kit)}`, '',
		`**Current Phase:** ${clean(s.phase)} -> [\`_Active Plan.md\`](_Active Plan.md)`, '',
		`**Resume Point:** ${clean(s.next)} -> [\`_Active Plan.md\`](_Active Plan.md) Resume Point`];
	return { [PLAN]: plan, [MEMORY]: memory };
}
// The block sits between blank lines, so the resume packet's label reading stops at its edges.
const inner = (body) => ['', ...body, ''];

/** Where a file's one generated block sits: { lines, begin, end, crlf }, or { why }. */
function locate(rel, text = readText(rel)) {
	if (text === null) return { why: `${rel} is missing` };
	const crlf = /\r\n/.test(text);
	const lines = text.split(/\r?\n/);
	const begins = lines.flatMap((l, i) => (IS_BEGIN.test(l) ? [i] : []));
	const ends = lines.flatMap((l, i) => (IS_END.test(l) ? [i] : []));
	if (begins.length !== 1 || ends.length !== 1 || ends[0] < begins[0]) return { why: `${rel} has no single generated block (run node .claude/state.mjs init)` };
	return { lines, begin: begins[0], end: ends[0], crlf };
}
const blockHash = (at) => sha(at.lines.slice(at.begin + 1, at.end).join('\n'));

/**
 * Write each block from the data. A block that differs both from the last render (by its recorded hash) and from
 * what the data renders now was edited by hand: it is refused, so a hand-written line is never wiped silently, until
 * the change is moved into the data (set, add, done) and the render is run with --overwrite.
 */
function render(s, { overwrite = false } = {}) {
	const out = [];
	s.rendered = { ...(s.rendered || {}) };
	for (const [rel, body] of Object.entries(views(s))) {
		const at = locate(rel);
		if (at.why) { out.push(at.why); continue; }
		const want = inner(body);
		const now = at.lines.slice(at.begin + 1, at.end);
		const same = now.join('\n') === want.join('\n');
		const known = s.rendered[rel] ? s.rendered[rel] === blockHash(at) : now.every((l) => !l.trim());
		if (!same && !known && !overwrite) { out.push(`${rel}: the generated block was edited by hand since the last render; move each change into the data with set, add or done, then run node .claude/state.mjs render --overwrite`); continue; }
		// The begin marker is written in its one form too: text added on the marker line is not kept.
		const lines = [...at.lines.slice(0, at.begin), BEGIN, ...want, ...at.lines.slice(at.end)];
		if (!same || at.lines[at.begin] !== BEGIN) write(rel, lines.join(at.crlf ? '\r\n' : '\n'));
		s.rendered[rel] = sha(want.join('\n'));
	}
	out.push(...listBlocks(s, { overwrite }));
	saveState(s, { touch: false });
	return out;
}

/**
 * K69 (1.36.0): after a change to the list or the roadmap, its views are written at once (a block edited by hand is
 * still refused, never wiped). With the views in the roadmap template, a session that forgot render left check failing.
 * Returns the line to print after the change.
 */
function refreshLists() {
	const { state: s, why } = loadState();
	if (why) return `; the views were not written (${why})`;
	s.rendered = { ...(s.rendered || {}) };
	const faults = listBlocks(s);
	saveState(s, { touch: false });
	return faults.length ? `; the views were not all written:\n${faults.join('\n')}` : '; the views are written';
}

/** A tracking file that is a link or has a second name: state.mjs neither writes nor reads through it. */
const linked = (rel) => { try { const st = fs.lstatSync(file(rel)); return st.isSymbolicLink() || !st.isFile() || st.nlink > 1; } catch { return false; } };
const io = { readText, linked };
// Files a session reads as instructions or by label: a list view there could pass row text off as a rule, a lesson,
// an import (@path in CLAUDE.md or AGENTS.md) or a next action, so list blocks are refused in them.
const NO_LIST = ['CLAUDE.md', 'AGENTS.md', '_Start Here.md', PLAN, MEMORY, '_Loop Learnings.md', '_Session Log.md'];
// The project's own markdown files that may hold list blocks (the roadmap, counts and rows views).
const markdownFiles = () => fs.readdirSync(ROOT, { withFileTypes: true }).filter((d) => d.isFile() && /\.md$/i.test(d.name)).map((d) => d.name).sort();
/** A path the owner named for a command's input: inside the project, a plain file, never a link or a network share. */
function inside(arg) {
	if (/^[\\/]{2}/.test(String(arg))) return null;
	const p = path.resolve(ROOT, String(arg));
	const rel = path.relative(ROOT, p);
	if (!rel || rel.startsWith('..') || path.isAbsolute(rel) || linked(rel)) return null;
	// A linked folder on the way (a junction under the project) would lead a read, and an import's rewrite, outside it.
	if (!realUnder(p)) return null;
	return p;
}
/** Whether a path, once every link on the way is followed, still sits where its spelling says, under the real ROOT. */
function realUnder(p) {
	try {
		const want = path.relative(ROOT, p);
		const got = path.relative(fs.realpathSync.native(ROOT), fs.realpathSync.native(p));
		return process.platform === 'win32' ? want.toLowerCase() === got.toLowerCase() : want === got;
	} catch { return false; }
}

/**
 * Write (or, with check, compare) every list block from _List.jsonl and the roadmap steps. A block changed by hand since
 * the last render is refused, as the state blocks are. Returns the faults.
 */
function listBlocks(s, { overwrite = false, check = false } = {}) {
	const out = [];
	const files = markdownFiles().map((rel) => [rel, readText(rel)]).filter(([, t]) => t !== null && /<!--\s*list:/.test(t));
	for (const [rel] of files.filter(([rel]) => NO_LIST.some((n) => n.toLowerCase() === rel.toLowerCase()))) out.push(`${rel}: list blocks may not sit in a file a session reads as instructions or by label; put them in _Master Roadmap.md or a file of their own`);
	if (out.length) return out;
	if (!files.length) return out;
	const l = list.loadList(io);
	if (l.why) return [l.why];
	const v = list.views(l.rows, s.roadmap || []);
	const empty = list.views([], []);
	// The build 20 sweep: the rows view now shows open rows only, so a project that upgrades with a rows block and no
	// archive block would lose sight of its done rows. Render adds an empty archive block after the rows block, once.
	const has = (name) => files.some(([, t]) => { const at = list.blocksIn(t); return !at.why && at.blocks.some((b) => b.name === name); });
	if (!check && has('rows') && !has('archive')) {
		const k = files.findIndex(([, t]) => { const at = list.blocksIn(t); return !at.why && at.blocks.some((b) => b.name === 'rows'); });
		const at = list.blocksIn(files[k][1]);
		const end = at.blocks.find((b) => b.name === 'rows').end;
		files[k] = [files[k][0], [...at.lines.slice(0, end + 1), '', list.listBegin('archive'), at.lines[end], ...at.lines.slice(end + 1)].join(at.crlf ? '\r\n' : '\n')];
		write(files[k][0], files[k][1]);
	}
	for (const [rel, text] of files) {
		const at = list.blocksIn(text);
		if (at.why) { out.push(`${rel}: ${at.why}`); continue; }
		let lines = at.lines;
		let changed = false;
		// From the last block up, so the line numbers of the earlier ones hold.
		for (const b of [...at.blocks].reverse()) {
			const key = `${rel}#${b.name}`;
			const want = inner(v[b.name]);
			const now = lines.slice(b.begin + 1, b.end);
			const same = now.join('\n') === want.join('\n');
			if (check) { if (!same) out.push(`${rel}: the ${b.name} list block differs from ${list.LIST} and ${STATE}: run node .claude/state.mjs render (a block edited by hand is refused there; move the change into the data first)`); continue; }
			// An empty block holds no hand-written text, so it is always filled (a block put back empty after a render).
			// So is one that still holds the view of no data at all, as the template ships it: the template's state holds no
			// hash for it, since a hash there is a change install three-way merges into each project's state (1.36.1).
			const known = now.every((x) => !x.trim()) || now.join('\n') === inner(empty[b.name]).join('\n') || s.rendered[key] === sha(now.join('\n'));
			if (!same && !known && !overwrite) { out.push(`${rel}: the ${b.name} list block was edited by hand since the last render; move each change into the data with item set or step set, then run node .claude/state.mjs render --overwrite`); continue; }
			if (!same) { lines = [...lines.slice(0, b.begin), list.listBegin(b.name), ...want, ...lines.slice(b.end)]; changed = true; }
			s.rendered[key] = sha(want.join('\n'));
		}
		if (changed) write(rel, lines.join(at.crlf ? '\r\n' : '\n'));
	}
	return out;
}

/** The installed kit version from install's stamp, or null outside an installed project. */
function installedKit() {
	try { return JSON.parse(fs.readFileSync(path.join(ROOT, '.kit', 'kit-version.json'), 'utf8')).version || null; } catch { return null; }
}

/** Every fault: a view that differs from the data, a label outside its block, a stale kit, a broken record, a lost pointer. */
function check() {
	const faults = [];
	const notes = [];
	const { state, why } = loadState();
	if (why) faults.push(why);
	const dec = loadDecisions();
	if (dec.why) faults.push(dec.why);
	if (state) {
		for (const [rel, body] of Object.entries(views(state))) {
			const at = locate(rel);
			if (at.why) { faults.push(at.why); continue; }
			if (at.lines[at.begin] !== BEGIN) faults.push(`${rel}: the begin marker line was changed by hand; run node .claude/state.mjs render --overwrite to write it back`);
			if (at.lines.slice(at.begin + 1, at.end).join('\n') !== inner(body).join('\n')) faults.push(`${rel}: the generated block differs from ${STATE}: run node .claude/state.mjs render (a block edited by hand is refused there; move the change into the data first)`);
			// The packet reads the first label anywhere in the file, so one outside the block would be read in its place.
			at.lines.forEach((l, i) => { if ((i < at.begin || i > at.end) && LABELS[rel].some((n) => labelRe(n).test(l))) faults.push(`${rel} line ${i + 1}: "${clean(l).slice(0, 40)}" is a generated label outside the block; move it into the data and delete the line`); });
		}
		faults.push(...listBlocks(state, { check: true }));
		const kit = installedKit();
		if (kit && !placeholder(state.updated) && state.kit !== kit) faults.push(`${STATE} says kit ${clean(state.kit) || '(none)'} but ${kit} is installed: check the next action and the phase, then run node .claude/state.mjs set kit ${kit}`);
	}
	const committed = dec.why ? null : committedDecisions();
	if (committed !== null) {
		const old = loadDecisions(committed);
		if (old.why || old.lines.some((l, i) => dec.lines[i] !== l)) faults.push(`${DECISIONS}: a committed decision was changed, moved or removed; rows are only ever added (git diff ${DECISIONS})`);
	} else if ((dec.rows || []).length) notes.push(`${DECISIONS} has no committed copy here, so earlier rows were not compared`);
	// Every row, committed or not: a commit does not make a forged claim true.
	for (const d of dec.rows || []) {
		if (!d.words_from) continue;
		const p = proven(d);
		if (p === 'no') faults.push(`${d.id} claims the owner's words, but they are not in the turn its record points to`);
		if (p === 'away') notes.push(`${d.id}'s words were checked when recorded; that transcript is not on this machine`);
	}
	const l = list.loadList(io);
	if (l.why) faults.push(l.why);
	else { const lf = list.faultsOf(l.rows, state ? state.list_import : {}); faults.push(...lf.faults); notes.push(...lf.notes); }
	const rows = new Map((dec.rows || []).map((d) => [d.id, d]));
	for (const rel of TRACKING) {
		const text = readText(rel);
		if (text === null) continue;
		for (const id of new Set(text.match(/\bD-\d+\b/g) || [])) {
			if (!rows.has(id)) faults.push(`${id} is named in ${rel} but has no record in ${DECISIONS}`);
			else if ((dec.rows || []).some((d) => d.supersedes === id)) notes.push(`${id} in ${rel} is superseded`);
		}
	}
	// K153 (build 20): a working-memory line that keeps wording the kit has retired fails here, so the closeout catches it.
	let retired = null;
	try { retired = retiredList(); } catch (e) { faults.push(`.claude/retired-wording.json cannot be read (${clean(e.message).slice(0, 80)}): run install project`); }
	if (retired) for (const h of retiredHits(ROOT, retired)) faults.push(hitLine(h));
	return { faults, notes, decisions: rows.size };
}

/** One labelled block in a file written by hand: the label line, its note, its text and the lines under it. */
function labelled(lines, name) {
	const re = labelRe(name);
	const all = lines.flatMap((l, i) => (re.test(l) ? [i] : []));
	if (all.length > 1) return { twice: `"**${name}**" appears ${all.length} times` };
	if (!all.length) return null;
	const at = all[0];
	const m = re.exec(lines[at]);
	const out = { at, last: at, note: m[1] || '', first: lines[at].slice(m[0].length).trim(), list: [] };
	for (let i = at + 1; i < lines.length && lines[i].trim() && !/^(\*\*[^*]+(?::\*\*|\*\*:)|#{1,6} |-{3,}\s*$|<!--)/.test(lines[i]); i++) { out.last = i; out.list.push(lines[i]); }
	return out;
}
// The notes the kit's own labels carry are the kit's words, not the owner's: never copied onto an item.
const KIT_NOTES = ['work goes on', 'only those the owner said yes to; close in this run'];
const ownNote = (b) => (b.note && !KIT_NOTES.includes(b.note.trim()) ? clean(b.note) : '');
const value = (b) => clean([ownNote(b) ? `(${ownNote(b)})` : '', b.first, ...b.list].join(' '));
// A template placeholder or an empty "none" is not an item; "none (reason)" is kept as a note, never as an open item.
const bare = (t) => /^none\.?$/i.test(t) || placeholder(t);
function asItems(b, kind, s, notes) {
	if (!b) return [];
	const lines = [b.first, ...b.list.map((l) => l.replace(/^\s*[-*+]\s+/, ''))].map(clean).filter(Boolean);
	const out = [];
	for (const t of lines) {
		if (bare(t)) continue;
		if (/^none\b/i.test(t)) { notes.push(`${LIST[kind].replace('_', '-')}: ${t}`); continue; }
		out.push({ id: `${kind}-${++s.seq[kind]}`, what: ownNote(b) ? `(${ownNote(b)}) ${t}` : t });
	}
	return out;
}

/**
 * The text of a file with its labelled lines replaced by the empty marker pair, or { why }. Plain paragraphs between
 * the labels are returned as `loose` when allowed; a heading, a table, a rule or a list between them is never folded
 * into one line: the block is refused instead.
 */
function wrapped(rel, labels, { keepLoose = false } = {}) {
	const text = readText(rel);
	if (text === null) return { why: `${rel} is missing` };
	if (!locate(rel, text).why) return { text, loose: [] };
	const lines = text.split(/\r?\n/);
	const found = [];
	for (const l of labels) { const b = labelled(lines, l); if (b?.twice) return { why: `${rel}: ${b.twice}, so init cannot tell which is the live one; keep one and run init again` }; if (b) found.push(b); }
	if (!found.length) return { why: `${rel}: none of ${labels.join(', ')} found, so the block could not be placed; add the two marker lines by hand` };
	const from = Math.min(...found.map((b) => b.at));
	const to = Math.max(...found.map((b) => b.last));
	const owned = new Set(found.flatMap((b) => Array.from({ length: b.last - b.at + 1 }, (_, i) => b.at + i)));
	const loose = [];
	for (let i = from; i <= to; i++) {
		if (!lines[i].trim() || owned.has(i)) continue;
		if (!keepLoose || /^\s*(#|\||-{3,}|[-*+] |\d+[.)] |```|<)/.test(lines[i])) return { why: `${rel}: line ${i + 1} ("${clean(lines[i]).slice(0, 40)}") sits between the labels and is not one of them, so the block was not placed; move it out, or add the two marker lines by hand` };
		loose.push(lines[i].trim());
	}
	lines.splice(from, to - from + 1, BEGIN, END);
	return { text: lines.join(/\r\n/.test(text) ? '\r\n' : '\n'), loose };
}

/**
 * Move a filled-in Resume Point into the data. Everything is read and checked first; then the data is saved, then
 * each view is written whole. A view that fails to write is left exactly as it was, so init can be run again.
 */
function init() {
	const old = loadState();
	if (old.why && readText(STATE) !== null) return { faults: [old.why] };
	const inUse = old.state && !placeholder(old.state.updated);
	if (inUse && !locate(PLAN).why && !locate(MEMORY).why) return { faults: [`${STATE} is already in use (updated ${clean(old.state.updated)}) and both views carry their blocks; init has nothing to do`] };
	const planText = readText(PLAN);
	const memText = readText(MEMORY);
	if (planText === null || memText === null) return { faults: [`${planText === null ? PLAN : MEMORY} is missing`] };
	const plan = planText.split(/\r?\n/);
	const memory = memText.split(/\r?\n/);
	const s = { updated: today(), kit: installedKit() || '', phase: '', next: '', then: '', blocking: [], waiting: inUse ? old.state.waiting : [], carry_overs: [], last_session: '', seq: { B: 0, W: 0, C: 0, ...(inUse ? old.state.seq : {}) } };
	const read = (lines, name) => { const b = labelled(lines, name); if (b?.twice) throw new Error(`${lines === plan ? PLAN : MEMORY}: ${b.twice}, so init cannot tell which is the live one; keep one and run init again`); return b; };
	const notes = [];
	try {
		const next = read(plan, 'NEXT') || read(memory, 'Resume Point');
		if (next) s.next = value(next).replace(/\s*->\s*\[`_Active Plan\.md`\].*$/, '');
		const then = read(plan, 'Then');
		if (then) s.then = value(then);
		s.carry_overs = asItems(read(plan, CARRY), 'C', s, notes);
		s.blocking = asItems(read(plan, 'Pending the owner'), 'B', s, notes);
		if (!inUse) s.waiting = asItems(read(plan, WAITING), 'W', s, notes);
		const last = read(memory, 'Last Session');
		if (last) s.last_session = value(last);
		const phase = read(memory, 'Current Phase');
		if (phase) s.phase = value(phase).replace(/\s*->\s*\[`_Active Plan\.md`\]\(_Active Plan\.md\)$/, '');
	} catch (e) { return { faults: [e.message] }; }
	const p = wrapped(PLAN, ['NEXT', 'Then', CARRY, 'Pending the owner', WAITING, 'Updated'], { keepLoose: true });
	const m = wrapped(MEMORY, ['Last Session', 'Kit', 'Current Phase', 'Resume Point']);
	if (p.why || m.why) return { faults: [p.why, m.why].filter(Boolean) };
	if (p.loose.length || notes.length) s.then = clean([s.then, ...p.loose, ...notes].join(' '));
	// The hand-kept date line goes stale first (1.33.1: three releases old); the generated block carries the date now.
	const dated = /^\*\*Last Updated:\*\*.*$/m.exec(p.text);
	const planOut = dated ? p.text.replace(/^\*\*Last Updated:\*\*.*\r?\n(\r?\n)?/m, '') : p.text;
	const fill = (text, rel) => { const at = locate(rel, text); return [...at.lines.slice(0, at.begin + 1), ...inner(views(s)[rel]), ...at.lines.slice(at.end)].join(at.crlf ? '\r\n' : '\n'); };
	const outs = { [PLAN]: fill(planOut, PLAN), [MEMORY]: fill(m.text, MEMORY) };
	s.rendered = Object.fromEntries(Object.entries(views(s)).map(([rel, body]) => [rel, sha(inner(body).join('\n'))]));
	saveState(s);
	if (readText(DECISIONS) === null) write(DECISIONS, '');
	for (const [rel, text] of Object.entries(outs)) write(rel, text);
	const said = [];
	if (dated) said.push(`removed from ${PLAN}: "${clean(dated[0])}" (the block shows the date now)`);
	if (/^## Current Phase\s*$/m.test(planOut)) said.push(`${PLAN} still has its own "## Current Phase" section: fold it into node .claude/state.mjs set phase, then delete the section`);
	return { faults: [], said };
}

/** A session's transcript files: by its id, in the Claude folder's transcripts of this project folder and its parents. */
function transcripts(id) {
	if (!/^[0-9a-f-]{36}$/i.test(String(id || ''))) return [];
	const root = path.join(claudeHome(), 'projects');
	const keys = [];
	let real = ROOT;
	try { real = fs.realpathSync.native(ROOT); } catch { /* as given */ }
	for (let d = path.resolve(real); ; d = path.dirname(d)) { keys.push(d.replace(/[^A-Za-z0-9]/g, '-').toLowerCase()); if (path.dirname(d) === d) break; }
	let dirs = [];
	try { dirs = fs.readdirSync(root).filter((d) => keys.includes(d.toLowerCase())); } catch { return []; }
	return dirs.map((d) => path.join(root, d, `${id}.jsonl`)).filter((p) => fs.existsSync(p));
}
// Words as a run of whole words: case, punctuation and spacing do not matter; a part of a word never matches.
const words = (t) => ` ${String(t).toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim()} `;
const MIN_WORDS = 3;
/** What a person's turn in a transcript says: their own text, and the answers they tapped in a pop-up. */
function ownerTurn(e) {
	if (e.type !== 'user' || e.isSidechain || e.isMeta || typeof e.uuid !== 'string') return [];
	const c = e.message?.content;
	const said = typeof c === 'string' ? [c] : Array.isArray(c) ? c.filter((b) => b?.type === 'text').map((b) => b.text) : [];
	const d = e.permissionDecision || {};
	if (e.toolUseResult?.answers && d.decision === 'accept' && /^user/.test(String(d.source || ''))) said.push(...Object.values(e.toolUseResult.answers).map(String));
	return said;
}
/**
 * Where the words appear word for word (at least three whole words) in one of the owner's own turns or pop-up answers
 * in a session's transcript: "<session id>:<turn id>", or null. Never a subagent's turn, a tool result or a meta line.
 * Limit: a note relayed into the owner's turn by another agent is read as part of that turn.
 */
function ownerSaid(said, session, turn = null) {
	const want = words(said);
	if (want.trim().split(' ').length < MIN_WORDS) return null;
	for (const f of transcripts(session)) {
		let text;
		try { text = fs.readFileSync(f, 'utf8'); } catch { continue; }
		for (const line of text.split('\n')) {
			let e;
			try { e = JSON.parse(line); } catch { continue; }
			if (turn && e.uuid !== turn) continue;
			if (ownerTurn(e).some((t) => words(t).includes(want))) return `${session}:${e.uuid}`;
		}
	}
	return null;
}
/** A recorded row's words, checked again where the record points: 'yes', 'no', or 'away' (that transcript is not here). */
function proven(d) {
	const m = /^([0-9a-f-]{36}):(.+)$/i.exec(String(d.words_from || ''));
	if (!m) return 'no';
	if (!transcripts(m[1]).length) return 'away';
	return ownerSaid(d.words, m[1], m[2]) ? 'yes' : 'no';
}

/** Record one decision, under a lock so two sessions never take the same id; the row is appended, never rewritten. */
function decide(fromFile, unchecked) {
	// K211 (build 23a): the input is resolved once, through inside(), and that one path is read and later removed: a ../
	// path, an absolute path or a link on the way would otherwise read and delete a file outside the project.
	const src = inside(fromFile);
	if (!src) return `${clean(fromFile)} is not a plain file inside this project; put the decision file in the project and name it from there`;
	// D1 (the build 23a sweep): the file is removed once recorded, so it must be a .json file of its own, never the
	// decisions file, its lock or a tracking file (decide --from _Decisions.jsonl deleted every decision).
	const rel = path.relative(ROOT, src);
	const kept = [...TRACKING, DECISIONS, `${DECISIONS}.lock`].map((f) => f.toLowerCase());
	if (!/\.json$/i.test(src) || kept.includes(rel.toLowerCase())) return `${clean(fromFile)} is not a decision file: name a .json file of its own (it is removed once recorded), never a tracking file or ${DECISIONS}`;
	// S3 (the build 23a sweep): the file is opened once and read through that handle, and it must still be the plain
	// file inside() checked, so a swap to a link between the check and the read reads nothing outside.
	let input;
	let opened;
	try {
		const fdIn = fs.openSync(src, 'r');
		try {
			opened = fs.fstatSync(fdIn);
			const named = fs.lstatSync(src);
			if (!opened.isFile() || opened.nlink !== 1 || named.ino !== opened.ino || named.dev !== opened.dev || !realUnder(src)) return `${clean(fromFile)} is not a plain file inside this project; put the decision file in the project and name it from there`;
			input = JSON.parse(fs.readFileSync(fdIn, 'utf8'));
		} finally { fs.closeSync(fdIn); }
	} catch { return `${clean(fromFile)} could not be read as JSON { "decision", "words", "why", "supersedes"? }`; }
	const { decision, words, why, supersedes = null } = input || {};
	if (![decision, words, why].every((v) => typeof v === 'string' && clean(v))) return 'A decision needs "decision", "words" (the owner\'s own words) and "why" (the reason).';
	const from = ownerSaid(words, process.env.CLAUDE_CODE_SESSION_ID);
	if (!from && !unchecked) return 'The words (at least three whole words) were not found word for word in the owner\'s messages or pop-up answers in this session\'s transcript. Quote the owner exactly, or record them with --unchecked, marked as the session recorded them.';
	const lock = file(`${DECISIONS}.lock`);
	// D4 (the build 23a sweep): a lock older than ten minutes is left by a run that stopped, and is taken over.
	const takeLock = () => fs.openSync(lock, 'wx');
	let fd;
	try { fd = takeLock(); } catch {
		let stale = false;
		try { stale = Date.now() - fs.statSync(lock).mtimeMs > 10 * 60 * 1000; } catch { /* gone: try again */ stale = true; }
		try { if (stale) { fs.rmSync(lock, { force: true }); fd = takeLock(); } } catch { /* another session took it */ }
		if (fd === undefined) return `${DECISIONS} is being written by another session (${DECISIONS}.lock); try again, or remove the lock if no session is running (a lock older than ten minutes is taken over)`;
	}
	try {
		const dec = loadDecisions();
		if (dec.why) return dec.why;
		// D4: a run that stopped between the row and the file's removal leaves the file; the same decision again is
		// that one, not a new row.
		const last = dec.rows[dec.rows.length - 1];
		if (last && last.decision === clean(decision) && last.words === clean(words) && last.why === clean(why) && (last.supersedes ?? null) === supersedes) return `This decision is already recorded as ${last.id}; remove ${clean(fromFile)} by hand.`;
		if (supersedes !== null && !dec.rows.some((d) => d.id === supersedes)) return `${clean(supersedes)} is not a decision on record, so it cannot be superseded.`;
		if (supersedes !== null && dec.rows.some((d) => d.supersedes === supersedes)) return `${clean(supersedes)} is already superseded; supersede the newest decision in its line.`;
		const d = { id: `D-${dec.rows.length + 1}`, date: today(), decision: clean(decision), words: clean(words), words_from: from, why: clean(why), supersedes };
		const text = readText(DECISIONS) || '';
		const row = `${text && !text.endsWith('\n') ? '\n' : ''}${JSON.stringify(d)}\n`;
		let st = null;
		try { st = fs.lstatSync(file(DECISIONS)); } catch { /* new */ }
		if (st && (st.isSymbolicLink() || !st.isFile() || st.nlink > 1)) return `${DECISIONS} is a link or not a plain file, which state.mjs never writes through`;
		fs.appendFileSync(file(DECISIONS), row);
		// Checked again right before the delete: still a plain file with one name, and still under the real project.
		try {
			const now = fs.lstatSync(src);
			if (now.isFile() && now.nlink === 1 && now.ino === opened.ino && now.dev === opened.dev && realUnder(src)) fs.rmSync(src);
		} catch { /* the owner's file to remove */ }
		console.log(`${d.id} recorded${from ? '' : ' (words not checked)'}`);
		return null;
	} finally {
		fs.closeSync(fd);
		fs.rmSync(lock, { force: true });
	}
}

function main(argv) {
	const [cmd, ...rest] = argv;
	const fail = (m) => { console.log(m); process.exitCode = 1; };
	const usage = () => { console.log('Usage: node .claude/state.mjs show [--json] | set next|then|phase|last-session|kit <text> | add blocking|waiting|carry <text> | done <id> | decide --from <file.json> [--unchecked] | decisions [text] | render [--overwrite] | check | init | list [text|--all|--agent|--full|--step <step>|caught|audit|shorten|import <file.md>] | item <id> [--json] | item add --from <file.json> | item set <id> <field> <value> | park add <text> | park triage <id> now|next|drop --why <reason> | park list | park check | step set <step> release|carries|state <text> | step rename <step> <new name> | step move <step> before|after <step>'); process.exitCode = 2; };
	if (cmd === 'init') {
		const { faults, said = [] } = init();
		for (const f of [...faults, ...said]) console.log(f);
		if (faults.length) process.exitCode = 1; else console.log(`PASS ${STATE} written from the Resume Point; read it with node .claude/state.mjs show`);
		return;
	}
	if (cmd === 'check') {
		const { faults, notes, decisions } = check();
		for (const f of faults) console.log(f);
		for (const n of notes) console.log(`note: ${n}`);
		if (faults.length) process.exitCode = 1;
		else console.log(`PASS state: the blocks match ${STATE} and the installed kit; ${decisions} decision(s), each D-n in the tracking files has a row. Not checked: whether the next action is still true.`);
		return;
	}
	if (cmd === 'decide') {
		const i = rest.indexOf('--from');
		if (i < 0 || !rest[i + 1]) return usage();
		const why = decide(rest[i + 1], rest.includes('--unchecked'));
		return why ? fail(why) : undefined;
	}
	if (cmd === 'decisions') {
		const dec = loadDecisions();
		if (dec.why) return fail(dec.why);
		const q = rest.join(' ').toLowerCase();
		for (const d of dec.rows) {
			const later = dec.rows.find((x) => x.supersedes === d.id);
			const line = `${d.id} ${later ? `[superseded by ${later.id}] ` : ''}${clean(d.date)}: ${clean(d.decision)} | ${{ yes: 'owner\'s words', away: 'owner\'s words (checked when recorded; that transcript is not on this machine)', no: d.words_from ? 'words NOT found where the record points' : 'words as the session recorded them (not checked)' }[proven(d)]}: ${clean(d.words)} | why: ${clean(d.why)}`;
			if (!q || line.toLowerCase().includes(q)) console.log(line);
		}
		return;
	}
	if (cmd === 'list' || cmd === 'item') return listCommand(cmd, rest, { fail, usage });
	if (cmd === 'park') return parkCommand(rest, { fail });
	// TC2 (build 20): the status board, one page written from the list data; a page in the project's own folder only.
	if (cmd === 'board') {
		const out = String(rest[0] || '');
		const rel = path.relative(ROOT, path.resolve(ROOT, out));
		if (!/\.html$/i.test(out) || /^[\\/]{2}/.test(out) || !rel || rel.startsWith('..') || path.isAbsolute(rel) || !realUnder(path.dirname(path.resolve(ROOT, out)))) return fail('board takes a page name ending .html inside this project: node .claude/state.mjs board <page.html>');
		const l = list.loadList(io);
		if (l.why) return fail(l.why);
		write(rel, list.boardHtml(l.rows));
		return console.log(`board written: ${rel.split(path.sep).join('/')}, ${l.rows.length} rows`);
	}
	const { state: s, why } = loadState();
	if (cmd === 'step') {
		const [verb, step, field, ...text] = rest;
		if (why) return fail(why);
		if (verb === 'rename') {
			// K79 (1.36.0): build 10's step was split by a hand edit of _State.json, for want of this command.
			const to = clean([field, ...text].join(' '));
			if (!clean(step) || !to) return usage();
			const named = s.roadmap.filter((x) => x.step === clean(step) || (x.release && x.release === clean(step)));
			if (named.length > 1) return fail(`${clean(step)} names ${named.length} steps; name one by its release (${named.map((x) => x.release || '(none)').join(', ')})`);
			if (!named.length) return fail(`${clean(step)} is not a roadmap step`);
			const at = named[0];
			if (s.roadmap.some((x) => x !== at && x.step === to && x.release === at.release)) return fail(`step ${to} with release ${at.release || '(none)'} is already on the roadmap; nothing written`);
			const was = at.step;
			at.step = to;
			saveState(s, { touch: false });
			return console.log(`step ${was} renamed ${to}; rows placed "at" ${was} keep that text: move them with item set <id> at ${to}${refreshLists()}`);
		}
		if (verb === 'move') {
			// 1.36.1: step set adds a new step at the end, and only a hand edit of _State.json moved it.
			const where = field;
			const other = clean(text.join(' '));
			if (!clean(step) || !['before', 'after'].includes(where) || !other) return usage();
			const one = (name) => {
				const named = s.roadmap.filter((x) => x.step === name || (x.release && x.release === name));
				return named.length === 1 ? { at: named[0] } : { why: named.length ? `${name} names ${named.length} steps; name one by its release (${named.map((x) => x.release || '(none)').join(', ')})` : `${name} is not a roadmap step` };
			};
			const a = one(clean(step));
			const b = one(other);
			if (a.why || b.why) return fail(a.why || b.why);
			if (a.at === b.at) return fail('a step cannot move beside itself');
			s.roadmap.splice(s.roadmap.indexOf(a.at), 1);
			s.roadmap.splice(s.roadmap.indexOf(b.at) + (where === 'after' ? 1 : 0), 0, a.at);
			saveState(s, { touch: false });
			return console.log(`step ${a.at.step} moved ${where} ${b.at.step}${refreshLists()}`);
		}
		if (verb !== 'set' || !clean(step) || !['release', 'carries', 'state'].includes(field)) return usage();
		// A step is named by its name, or by its release where two steps share a name.
		const named = s.roadmap.filter((x) => x.step === clean(step) || (x.release && x.release === clean(step)));
		if (named.length > 1) return fail(`${clean(step)} names ${named.length} steps; name one by its release (${named.map((x) => x.release || '(none)').join(', ')})`);
		let at = named[0];
		if (!at) { at = { step: clean(step), release: '', carries: '', state: '' }; s.roadmap.push(at); }
		at[field] = clean(text.join(' '));
		// Checked before it is written: a step and release given twice would lock every state command out.
		if (s.roadmap.some((x) => x !== at && x.step === at.step && x.release === at.release)) return fail(`step ${at.step} with release ${at.release || '(none)'} is already on the roadmap; nothing written`);
		saveState(s, { touch: false });
		return console.log(`step ${at.step} ${field} set${refreshLists()}`);
	}
	if (!['show', 'set', 'add', 'done', 'render'].includes(cmd)) return usage();
	if (why) return fail(why);
	if (cmd === 'show') {
		if (rest[0] === '--json') return console.log(JSON.stringify(s, null, 2));
		const list = (head, l) => console.log([head, ...items(l).map((x) => `  ${x}`)].join('\n'));
		console.log(`NEXT: ${clean(s.next)}`);
		if (clean(s.then)) console.log(`Then: ${clean(s.then)}`);
		list('Blocking (needs the owner before work goes on):', s.blocking);
		list('Waiting (needs the owner\'s eyes; work goes on):', s.waiting);
		list('Carry-overs:', s.carry_overs);
		console.log(`Kit: ${clean(s.kit)} | last session: ${clean(s.last_session)} | updated ${clean(s.updated)}`);
		return;
	}
	if (cmd === 'render') {
		const faults = render(s, { overwrite: rest.includes('--overwrite') });
		for (const f of faults) console.log(f);
		if (faults.length) process.exitCode = 1;
		return;
	}
	if (cmd === 'set') {
		const field = FIELDS[rest[0]];
		if (!field) return usage();
		s[field] = clean(rest.slice(1).join(' '));
	} else if (cmd === 'add') {
		const kind = KINDS[rest[0]];
		let words = rest.slice(1);
		// #184: a carry-over names its severity, and a high or critical finding never carries on a tool's word alone.
		// Fail closed: no --severity, an unknown one, or HIGH|CRITICAL without --owner-accepted writes nothing.
		let severity = null;
		if (kind === 'C') {
			// A repeated --severity is refused: the first one would be read and the second left in the item text.
			if (words.filter((w) => w === '--severity' || String(w).startsWith('--severity=')).length > 1) return fail('add carry refused: --severity is given more than once; nothing written');
			const at = words.findIndex((w) => w === '--severity' || String(w).startsWith('--severity='));
			if (at < 0) return fail('add carry refused: name its severity with --severity low|medium|high|critical; nothing written');
			const eq = String(words[at]).startsWith('--severity=');
			const level = clean(eq ? String(words[at]).slice(11) : words[at + 1]).toLowerCase();
			words = words.filter((_, i) => i !== at && !(!eq && i === at + 1));
			// --owner-accepted is honour-based by spec: it records that the owner said yes by pop-up; no tool can prove it.
			const accepted = words.includes('--owner-accepted');
			words = words.filter((w) => w !== '--owner-accepted');
			if (!['low', 'medium', 'high', 'critical'].includes(level)) return fail(`add carry refused: severity ${level ? `"${level}"` : '(none)'} is not low, medium, high or critical; nothing written`);
			if ((level === 'high' || level === 'critical') && !accepted) return fail(`add carry refused: a ${level} finding never carries. Fix it in this PR, or ask the owner by pop-up and add --owner-accepted after their yes; nothing written`);
			severity = level;
		}
		const what = clean(words.join(' '));
		if (!kind || !what) return usage();
		const item = { id: `${kind}-${++s.seq[kind]}`, what, since: today(), ...(severity ? { severity } : {}) };
		s[LIST[kind]].push(item);
		console.log(`${item.id} added`);
	} else if (cmd === 'done') {
		const list = /^[BWC]-\d+$/.test(rest[0] || '') ? LIST[rest[0][0]] : null;
		const at = list ? s[list].findIndex((i) => i.id === rest[0]) : -1;
		if (at < 0) return fail(`${clean(rest[0])} is not an open item.`);
		s[list].splice(at, 1);
		console.log(`${rest[0]} done`);
	}
	saveState(s);
}

/**
 * TC1 (build 20): done needs proof, on every path that writes a row (item set and item add; the review of this fix).
 * The row names its verify result, a file in the project, which holds the release check's RELEASE COMPLETE line for
 * the release the row ships in; a tag set alone is refused. Closed (shown not real) needs none, except on a self-found
 * row (K209): it is done or closed only with a verify file that is not empty and measured throwaway, ci or real-use.
 *
 * Args:
 *     row: the row as it would be written
 *     was: the row before, or null for a new one
 *     named: true when the verify field itself is being set
 *
 * Returns:
 *     the reason it is refused, or null
 */
function doneProof(row, was, named) {
	const id = clean(row.id);
	// The build 20 sweep: a link or a junction on the way leads outside the project, so the file is read only through
	// inside(), as an import is.
	if ((named || (row.tag === 'done' && row.verify)) && !inside(String(row.verify))) return `${id}: the verify result must be a plain file in this project`;
	// K209 (build 23a): a row the kit found on itself is suspect until it is reproduced, so closing it (shown not real,
	// or fixed) needs its proof too, and its measured label must name a real measurement, not an estimate or a report.
	const self = row.origin === 'self';
	const closing = self && row.tag === 'closed' && !(was && was.tag === 'closed');
	if (!closing && (row.tag !== 'done' || (was && was.tag === 'done'))) return null;
	if (!row.verify) return closing ? `${id}: a self-found row closes only with its proof: item set ${id} verify <file showing it is not real, or fixed>` : `${id}: done needs its verify result: item set ${id} verify <result file>, a file holding the release check's RELEASE COMPLETE line`;
	if (self && !list.PROVEN.includes(row.measured)) return `${id}: a self-found row needs measured ${list.PROVEN.join(', ')} before it is ${row.tag} (now ${clean(String(row.measured ?? 'none'))}): item set ${id} measured <label>`;
	let text = '';
	try { text = fs.readFileSync(inside(String(row.verify)), 'utf8'); } catch { return `${id}: its verify result ${clean(row.verify)} cannot be read`; }
	if (!text.trim()) return `${id}: its verify result ${clean(row.verify)} is empty`;
	if (closing) return null;
	// The release the row ships in: a version anywhere in its at (1.46.0, v1.46.0, "build 20 (1.46.0)"). A row with no
	// version (a project that ships no releases) needs only its verify file, not empty.
	const m = String(row.at || '').match(/\bv?(\d+\.\d+\.\d+)\b/);
	if (!m) return null;
	const line = new RegExp(`RELEASE COMPLETE: every step of v?${m[1].replace(/\./g, '\\.')} `);
	if (!line.test(text)) return `${id}: its verify result ${clean(row.verify)} has no "RELEASE COMPLETE: every step of v${m[1]}" line: run the release check and keep its output there`;
	// The release check also logs each complete run in the git folder, which no tool writes: a typed line is not one.
	// Read at the project's own .git folder, never where git says (GIT_DIR, a .git file or commondir could point it at a
	// folder a tool wrote: the commit security reviews of this fix). A worktree checkout has no .git folder: its common
	// folder is read second, and only as commonDirFs proves it (a link, a missing back pointer or a stray commondir
	// reads nothing).
	let logged = '';
	let home = null;
	let linked = false;
	try {
		const own = path.join(ROOT, '.git');
		home = fs.lstatSync(own).isDirectory() ? own : commonDirFs(ROOT, ROOT);
		if (home) {
			// R2 P1: the log is a plain file with one name; a link, or a second name for it, is a fault.
			const st = fs.lstatSync(path.join(home, 'kit-release-checks.jsonl'), { throwIfNoEntry: false });
			if (st && (st.isSymbolicLink() || !st.isFile() || st.nlink !== 1)) linked = true;
			else if (st) logged = fs.readFileSync(path.join(home, 'kit-release-checks.jsonl'), 'utf8');
		}
	} catch { /* named below */ }
	const badLog = `${id}: kit-release-checks.jsonl in this project's .git folder has a line that is not a release check row, so no complete release check of ${m[1]} can be trusted: remove the line, then run the release check here`;
	if (linked) return badLog;
	// K523: a row counts for its version when it is full true or an older row with no full key; full false (a kit check that
	// left a step out) never counts. Blank lines are skipped; a line that is not JSON of a row fails closed.
	// R2 P1 (v2.4.2): a row of a release from 2.4.2 on is signed (HMAC-SHA256, the key in the guard-held folder) and bound to
	// a release-tag-install.yml run (plan-check reads that bind); an unsigned row never counts for one. A line over 400 bytes
	// or not plain ASCII, or a signed row with a bad signature, fails closed whatever version it names.
	const atFloor = (v) => { const p = String(v).split('.').map(Number); return p.length === 3 && p.every(Number.isInteger) && (p[0] > 2 || (p[0] === 2 && (p[1] > 4 || (p[1] === 4 && p[2] >= 2)))); };
	let key;
	let ran = false;
	for (const l of logged.split('\n')) {
		if (!l.trim()) continue;
		const line = l.endsWith('\r') ? l.slice(0, -1) : l;
		if (Buffer.byteLength(line) > 400 || /[^\x20-\x7e]/.test(line)) return badLog;
		let r = null;
		try { r = JSON.parse(line); } catch { /* corrupt, refused below */ }
		if (!r || typeof r !== 'object' || Array.isArray(r)) return badLog;
		if (Object.hasOwn(r, 'hmac')) {
			if (key === undefined) key = home ? releaseKey(home) : null;
			if (!key) return `${id}: kit-release-checks.jsonl holds a signed row, but the HMAC key in the guard folder is missing or not a plain 0600 file: no complete release check of ${m[1]} can be trusted`;
			if (!signedRowOk(r, key)) return badLog;
			if (r.tag === `v${m[1]}` && r.full === true && r.carvedOut === null && r.wouldBlock === false) ran = true;
			continue;
		}
		if (r.version === m[1] && !atFloor(m[1]) && (!('full' in r) || r.full === true)) ran = true;
	}
	return ran ? null : `${id}: no complete release check of ${m[1]} is logged in this project's .git folder: run the release check here, from the main checkout or a proven linked worktree`;
}

/** R2 P1: the HMAC key under the guard folder of the git folder `home`, or null (fail closed): a plain file, one name, 0600 off Windows. */
function releaseKey(home) {
	try {
		const folder = fs.lstatSync(path.join(home, 'kit-guard'));
		if (folder.isSymbolicLink() || !folder.isDirectory()) return null;
		const keyFile = path.join(home, 'kit-guard', 'hmac.key');
		const pre = fs.lstatSync(keyFile, { bigint: true });
		if (pre.isSymbolicLink() || !pre.isFile() || pre.nlink !== 1n) return null;
		if (process.platform !== 'win32' && (Number(pre.mode) & 0o077) !== 0) return null;
		const fd = fs.openSync(keyFile, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0));
		try {
			const fst = fs.fstatSync(fd, { bigint: true });
			if (!fst.isFile() || fst.nlink !== 1n || fst.dev !== pre.dev || fst.ino !== pre.ino || fst.size < 32n || fst.size > 4096n) return null;
			const buf = Buffer.alloc(Number(fst.size));
			fs.readSync(fd, buf, 0, buf.length, 0);
			return buf;
		} finally { fs.closeSync(fd); }
	} catch { return null; }
}

/** R2 P1: a signed release row is exactly { at, tag, sha, ciRunId, carvedOut, wouldBlock, full, hmac } and its HMAC matches. */
function signedRowOk(r, key) {
	const fields = ['at', 'tag', 'sha', 'ciRunId', 'carvedOut', 'wouldBlock', 'full'];
	const keys = Object.keys(r);
	if (keys.length !== fields.length + 1 || !fields.every((k) => Object.hasOwn(r, k)) || typeof r.hmac !== 'string' || !/^[0-9a-f]{64}$/.test(r.hmac)) return false;
	if (typeof r.at !== 'string' || !/^v\d+\.\d+\.\d+$/.test(String(r.tag)) || !/^[0-9a-f]{40}$/.test(String(r.sha)) || !/^\d{1,15}$/.test(String(r.ciRunId))) return false;
	if (r.carvedOut !== null && typeof r.carvedOut !== 'string') return false;
	if (typeof r.wouldBlock !== 'boolean' || typeof r.full !== 'boolean') return false;
	const body = {};
	for (const k of fields) body[k] = r[k];
	const want = crypto.createHmac('sha256', key).update(JSON.stringify(body)).digest();
	return crypto.timingSafeEqual(want, Buffer.from(r.hmac, 'hex'));
}

// K395: every change item set makes to a row is one line in .kit/list-moves.jsonl, so a later reader sees what moved, from
// what, to what, and where the row said it came from. A line stays within MOVE_MAX bytes: long old or new text is clipped.
const MOVES = '.kit/list-moves.jsonl';
const MOVE_MAX = 512;
const SOURCE_MAX = 64;

/** The reason the moves log cannot be written (.kit or the log is a link, or .kit is not a folder), or null. */
function movesFault() {
	try {
		const kit = fs.lstatSync(file('.kit'));
		if (kit.isSymbolicLink() || !kit.isDirectory()) return '.kit is a link or not a folder, so the change cannot be logged; nothing written';
	} catch { /* no .kit yet: logMove makes it */ }
	try {
		const st = fs.lstatSync(file(MOVES));
		if (st.isSymbolicLink() || !st.isFile()) return `${MOVES} is a link or not a plain file, which state.mjs never writes through; nothing written`;
	} catch { /* no log yet */ }
	return null;
}

// At most n characters, the "..." included, so a clipped value never runs past the width its caller budgeted.
const clip = (v, n) => { const a = Array.from(String(v ?? '')); return a.length > n ? `${a.slice(0, Math.max(0, n - 3)).join('')}...` : a.join(''); };

/** One line of the moves log for a changed field, in at most MOVE_MAX bytes. */
function logMove(was, now, field) {
	const key = field.replace(/-/g, '_');
	const source = clip(clean(now.source || 'state.mjs item set') || 'state.mjs item set', SOURCE_MAX);
	const entry = (n) => ({ row: now.id, field: key, old: clip(clean(was[key]), n), new: clip(clean(now[key]), n), origin: clip(clean(now.origin || 'none'), 16), source, time: new Date().toISOString() });
	let n = 200;
	let line = JSON.stringify(entry(n));
	while (Buffer.byteLength(line) > MOVE_MAX && n > 0) { n = Math.floor(n / 2); line = JSON.stringify(entry(n)); }
	fs.mkdirSync(file('.kit'), { recursive: true });
	fs.appendFileSync(file(MOVES), `${line}\n`);
}

// NEW-9: ideas parked mid-build are rows of .kit/parking-lot.jsonl, { id: "P-<n>", text, status: "open" | "triaged", at,
// disp?: "now" | "next" | "drop", why?, triagedAt? }, so the sweep reads them by script instead of by eye. The file is
// written whole through a temporary file and a rename; a line that cannot be read stops every command, and nothing is
// written past it.
const LOT = '.kit/parking-lot.jsonl';
const DISPOSITIONS = ['now', 'next', 'drop'];

/** The parked rows, or a reason the lot cannot be read. */
function loadLot() {
	// Only a missing .kit folder or lot file is an empty lot. A link or a non-folder .kit, or a lot that is a link, a folder
	// or unreadable, stops every park command, since reading through it could show a lot that is not this project's.
	let text;
	try {
		const kit = fs.lstatSync(file('.kit'));
		if (kit.isSymbolicLink() || !kit.isDirectory()) return { why: '.kit is a link or not a folder: state.mjs never reads the parking lot through it' };
	} catch (e) {
		if (e.code === 'ENOENT') return { rows: [] };
		return { why: `.kit cannot be read (${e.code || 'error'}), so the parking lot cannot be read` };
	}
	try {
		const st = fs.lstatSync(file(LOT));
		if (st.isSymbolicLink() || !st.isFile()) return { why: `${LOT} is a link or not a plain file: state.mjs never reads the parking lot through it` };
		text = fs.readFileSync(file(LOT), 'utf8');
	} catch (e) {
		if (e.code === 'ENOENT') return { rows: [] };
		return { why: `${LOT} cannot be read (${e.code || 'error'})` };
	}
	const rows = [];
	const lines = text.split(/\r?\n/);
	for (let i = 0; i < lines.length; i++) {
		if (!lines[i].trim()) continue;
		const bad = (why) => ({ why: `${LOT} line ${i + 1} ${why}: fix or remove it` });
		let r;
		try { r = JSON.parse(lines[i]); } catch { return bad('is not JSON'); }
		if (!r || typeof r !== 'object' || Array.isArray(r)) return bad('is not an object');
		if (!/^P-[1-9]\d{0,8}$/.test(String(r.id)) || rows.some((x) => x.id === r.id)) return bad('has an id that is not P-<n> or is given twice');
		if (typeof r.text !== 'string' || !r.text.trim()) return bad('has no text');
		if (typeof r.at !== 'string' || !r.at) return bad('has no time');
		if (!['open', 'triaged'].includes(r.status)) return bad('has a status that is not open or triaged');
		if (r.status === 'triaged' && (!DISPOSITIONS.includes(r.disp) || typeof r.why !== 'string' || !r.why.trim() || typeof r.triagedAt !== 'string')) return bad('is triaged without a disposition (now, next or drop), a reason and a time');
		rows.push(r);
	}
	return { rows };
}

/** Writes the lot whole, atomically; a .kit that is a link or not a folder is refused. */
function saveLot(rows) {
	try {
		const kit = fs.lstatSync(file('.kit'));
		if (kit.isSymbolicLink() || !kit.isDirectory()) throw new Error('.kit is a link or not a folder');
	} catch (e) {
		if (e.code !== 'ENOENT') throw e;
		fs.mkdirSync(file('.kit'));
	}
	write(LOT, rows.map((r) => JSON.stringify(r)).join('\n') + (rows.length ? '\n' : ''));
}

/** park add <text> | park triage <id> now|next|drop --why <reason> | park list | park check */
function parkCommand(rest, { fail }) {
	const lot = loadLot();
	if (lot.why) return fail(lot.why);
	const rows = lot.rows;
	const [verb, ...args] = rest;
	try {
		if (verb === 'add') {
			const text = clean(args.join(' '));
			if (!text) return fail('park add needs the idea in words: node .claude/state.mjs park add <text>');
			const id = `P-${rows.reduce((m, r) => Math.max(m, Number(r.id.slice(2))), 0) + 1}`;
			saveLot([...rows, { id, text, status: 'open', at: new Date().toISOString() }]);
			return console.log(`${id} parked`);
		}
		if (verb === 'triage') {
			const [id, disp] = args;
			const w = args.indexOf('--why');
			const why = w >= 0 ? clean(args.slice(w + 1).join(' ')) : '';
			const at = rows.findIndex((r) => r.id === id);
			if (at < 0) return fail(`${clean(id)} is not a parked idea (park list)`);
			if (!DISPOSITIONS.includes(disp)) return fail(`triage takes now, next or drop, not ${clean(disp)}`);
			if (!why) return fail('a triage needs its reason: --why <reason>');
			const next = [...rows];
			next[at] = { ...rows[at], status: 'triaged', disp, why, triagedAt: new Date().toISOString() };
			saveLot(next);
			return console.log(`${id} triaged ${disp}`);
		}
		if (verb === 'list') {
			for (const r of rows) console.log(`${r.id} [${r.status}${r.disp ? ` ${r.disp}` : ''}] ${clean(r.text)}${r.why ? ` (${clean(r.why)})` : ''}`);
			return console.log(`${rows.length} idea(s), ${rows.filter((r) => r.status === 'open').length} open`);
		}
		if (verb === 'check') {
			const open = rows.filter((r) => r.status === 'open');
			for (const r of open) console.log(`${r.id} is still open: triage it now, next or drop before the sweep`);
			if (open.length) { process.exitCode = 1; return undefined; }
			return console.log(`PASS parking lot: ${rows.length} idea(s), each triaged`);
		}
	} catch (e) {
		return fail(clean(e.message));
	}
	return fail('Usage: node .claude/state.mjs park add <text> | park triage <id> now|next|drop --why <reason> | park list | park check');
}

/** list [text] [--all] | list caught | list audit | list import <file.md> | item add --from <file.json> | item set <id> <field> <value> */
function listCommand(cmd, rest, { fail, usage }) {
	const l = list.loadList(io);
	if (cmd === 'list' && rest[0] === 'import') {
		if (!rest[1]) return usage();
		if (l.why) return fail(l.why);
		const held = l.exists ? l.rows : [];
		const { state: s, why } = loadState();
		if (why) return fail(why);
		const src = inside(rest[1]);
		if (!src) return fail(`${clean(rest[1])} is not a plain file inside this project`);
		let text;
		try { text = fs.readFileSync(src, 'utf8'); } catch { return fail(`${clean(rest[1])} could not be read`); }
		// An id the list holds, or one an import mark still names (a row taken out by hand), is never given again.
		const p = list.parseMarkdown(text, { taken: [...held.map((r) => r.id), ...Object.keys(s.list_import || {})] });
		if (p.faults.length) return fail([`Nothing written: ${p.faults.length} row(s) or table(s) cannot be moved whole.`, ...p.faults.map(clean)].join('\n'));
		// A list's tables move once, into an empty list (the template's, 1.36.0): their rows would stand for rows the data
		// holds. Checkbox rows only add (1.36.1: a project that moved its list in 1.35.0 keeps its roadmap as boxes), so
		// beside a list with rows the tables stay in the file as they are and only its boxes move.
		let leftTables = 0;
		if (held.length && p.tableRows) {
			if (p.rows.length === p.tableRows) return fail(`${list.LIST} already holds rows; an import would drop what was changed in the data since. Change rows with item set.`);
			leftTables = p.tableRows;
			p.rows = p.rows.slice(p.tableRows);
			p.steps = p.steps.filter((x) => !x.table);
			p.tableRows = 0;
		}
		// A box the list already holds (the same title in the same section) is a second import of the same lines, from the
		// kept copy or a retry: refused, so no row comes in twice (the 1.36.1 sweep).
		const twice = p.rows.filter((r) => held.some((h) => h.title === r.title && (h.section || '') === (r.section || '')));
		if (twice.length) return fail(`Nothing written: ${twice.length} box(es) are already rows of ${list.LIST} (${clean(twice[0].title).slice(0, 40)}); this file, or a copy of it, was imported before.`);
		if (p.tableRows && p.steps.length && s.roadmap.length) return fail(`Nothing written: ${STATE} already holds roadmap steps; the import would replace them.`);
		// A heading step the state already holds, by its name or its release, is kept as it is; the boxes under it are
		// placed at it (a second step answering to the same name could never be named again: the 1.36.1 sweep).
		const holds = (name) => s.roadmap.some((y) => y.step === clean(name) || (y.release && y.release === clean(name)));
		const newSteps = held.length || !p.tableRows ? p.steps.filter((x) => !holds(x.step)) : p.steps;
		const names = (p.tableRows ? p.steps : newSteps).map((x) => `${clean(x.step)}\n${clean(x.release)}`);
		if (new Set(names).size !== names.length) return fail('Nothing written: two roadmap steps in the file are the same step once their spacing is read as one space.');
		// The backup goes under .kit; a linked .kit or backup folder would put the owner's file somewhere else.
		const keepDir = ['.kit', '.kit/kit-backups'].find((d) => { try { return !fs.lstatSync(file(d)).isDirectory(); } catch { return false; } });
		if (p.boxLines.length && keepDir) return fail(`Nothing written: ${keepDir} is a link or not a folder, so the file as it was cannot be kept.`);
		// The file as it was is kept, and the boxes leave it, before any data is written; then the state, then the list. A
		// failure at any step puts back what was written before it, so a retry never adds a row twice (the 1.36.1 sweep).
		const rel = path.relative(ROOT, src).split(path.sep).join('/');
		let moved = '';
		if (p.boxLines.length) {
			const keep = `.kit/kit-backups/list-import-${new Date().toISOString().replace(/[:.]/g, '-')}/${rel}`;
			fs.mkdirSync(path.dirname(file(keep)), { recursive: true });
			if (!realUnder(path.dirname(file(keep)))) return fail(`Nothing written: ${path.dirname(keep)} leads outside the project.`);
			fs.writeFileSync(file(keep), text, { flag: 'wx' });
			const drop = new Set(p.boxLines);
			// Split on LF alone: each kept line keeps its own ending, in a file whose endings are mixed as well.
			try { write(rel, text.split('\n').filter((_, i) => !drop.has(i)).join('\n')); } catch (e) { return fail(`Nothing written: ${clean(e.message)}`); }
			moved = ` ${p.rows.length} box(es) and their own lines (${p.boxLines.length} line(s)) moved out of ${rel}; the file as it was: ${keep}.`;
		}
		const before = readText(STATE);
		const undo = () => { if (p.boxLines.length) write(rel, text); write(STATE, before); };
		s.list_import = { ...(held.length ? s.list_import : {}), ...Object.fromEntries(p.rows.map((r) => [r.id, list.importMark(r)])) };
		const step = (x) => ({ step: clean(x.step), release: clean(x.release), carries: clean(x.carries), state: clean(x.state) });
		if (p.tableRows) { if (p.steps.length) s.roadmap = p.steps.map(step); } else s.roadmap = [...s.roadmap, ...newSteps.map(step)];
		const all = [...held, ...p.rows];
		const made = p.tableRows ? p.steps : newSteps;
		try { saveState(s, { touch: false }); write(list.LIST, list.serialize(all)); } catch (e) { undo(); return fail(`Nothing written: ${clean(e.message)}`); }
		const lf = list.faultsOf(all, s.list_import);
		console.log(`PASS ${p.rows.length} row(s) and ${made.length} roadmap step(s) moved into ${list.LIST} and ${STATE};${moved || ' the markdown is unchanged.'}${leftTables ? ` ${leftTables} table row(s) stay in ${rel} as they were: ${list.LIST} already holds its rows.` : ''}`);
		// What the import decided for the owner to look over: the steps it made and the short names it clipped.
		if (made.length) console.log(`roadmap step(s) made: ${made.map((x) => clean(x.step)).join(', ')} (rename one with step rename <step> <new>)`);
		const clipped = p.rows.filter((r) => r.short?.endsWith('...'));
		if (clipped.length) console.log(`short name(s) clipped: ${clipped.map((r) => r.id).join(', ')} (set one with item set <id> short <text>)`);
		console.log(`Views${refreshLists().replace(/^; /, ': ')}.`);
		for (const n of lf.notes) console.log(`note: ${n}`);
		return console.log(`Next: put the list:begin ${p.boxLines.length ? 'boxes and roadmap' : 'roadmap, counts and rows'} markers where the views go (the kit's roadmap template has them since 1.36.0; if install named this file to merge, merge it, then run node <kit>/scripts/kit.mjs install project <folder> --merged "${rel}"), then run node .claude/state.mjs render.`);
	}
	if (l.why) return fail(l.why);
	if (cmd === 'list') {
		if (!l.exists) return console.log(`no ${list.LIST} in ${path.basename(ROOT)} (${ROOT}): add a row with node .claude/state.mjs item add --from <file.json>, or import a markdown list once`);
		if (rest[0] === 'caught') return console.log(list.caught(l.rows).join('\n'));
		if (rest[0] === 'audit') { const a = list.audit(l.rows); return console.log(a.length ? a.join('\n') : 'every row carries its labels'); }
		if (rest[0] === 'shorten') {
			// Once, for rows from before 1.36.0: each row with no short name is given one, its bold lead whole or its title
			// clipped; the clipped ones are named, since a clipped title can read badly.
			const bold = [];
			const clipped = [];
			const rows = l.rows.map((r) => {
				if (r.short != null) return r;
				const d = list.derive(r.title);
				(d.bold ? bold : clipped).push(r.id);
				return { ...r, short: d.short };
			});
			if (bold.length + clipped.length) write(list.LIST, list.serialize(rows));
			return console.log(`${bold.length + clipped.length} row(s) given a short name; from the bold lead: ${bold.length}; clipped from the title, worth a look: ${clipped.length}${clipped.length ? ` (${clipped.join(', ')})` : ''}. Change one with node .claude/state.mjs item set <id> short <text>${bold.length + clipped.length ? refreshLists() : ''}`);
		}
		const flags = ['--all', '--agent', '--full'];
		const all = rest.includes('--all');
		// --step <s>: one roadmap step's rows, by its name, its build number or its release.
		const at = rest.indexOf('--step');
		const stepName = at >= 0 ? rest[at + 1] : null;
		if (at >= 0 && !stepName) return usage();
		const step = stepName ? (loadState().state?.roadmap || []).find((x) => x.step === stepName || x.release === stepName) || { step: stepName, release: '' } : null;
		const q = rest.filter((x, i) => !flags.includes(x) && (at < 0 || (i !== at && i !== at + 1))).join(' ').toLowerCase();
		const shown = (all ? l.rows : list.ranked(l.rows)).filter((r) => (!q || list.line(r).toLowerCase().includes(q)) && (!step || list.inStep(r, step)));
		// K68: the short view by default; one JSON line a row for an agent; the 1.35.0 full lines on --full.
		if (rest.includes('--agent')) { for (const r of shown) console.log(JSON.stringify(list.agent(r))); return undefined; }
		if (!rest.includes('--full')) return console.log(list.table(shown, { all }).join('\n'));
		for (const r of shown) console.log(list.line(r));
		return console.log(`${shown.length} row(s)${all ? '' : ' open, in work order (now, next, later, then the rest), then by severity (an unrated row after high), then real use, the owner, outside, the kit\'s own finds, then no origin set'}`);
	}
	if (rest[0] && !['add', 'set'].includes(rest[0])) {
		// item <id> [--json]: the whole row, one field to a line, or as one JSON line.
		const r = l.rows.find((x) => x.id === rest[0]);
		if (!r) return fail(`${clean(rest[0])} is not a row`);
		if (rest.includes('--json')) return console.log(JSON.stringify(r));
		for (const [k, v] of Object.entries(r)) console.log(`${k}: ${clean(typeof v === 'object' ? JSON.stringify(v) : String(v))}`);
		return undefined;
	}
	if (rest[0] === 'add') {
		const i = rest.indexOf('--from');
		if (i < 0 || !rest[i + 1]) return usage();
		const src = inside(rest[i + 1]);
		if (!src) return fail(`${clean(rest[i + 1])} is not a plain file inside this project`);
		let r;
		try { r = JSON.parse(fs.readFileSync(src, 'utf8')); } catch { return fail(`${clean(rest[i + 1])} is not a JSON file`); }
		if (r && typeof r === 'object' && !Array.isArray(r)) {
			if (r.severity === undefined) r.severity = 'to set';
			// Bridge until Build 5 updates GRADED scripts/kit.mjs addModelRows() to pass origin: 'self'.
			const relSrc = path.relative(ROOT, src).replace(/\\/g, '/');
			if (r.origin === undefined && r.tag === 'owner' && typeof r.id === 'string' && /^model-[A-Za-z0-9-]{1,20}-[0-9a-f]{8}$/.test(r.id) && /^\.kit\/model-row-[0-9a-f]{12}\.json$/.test(relSrc)) r.origin = 'self';
		}
		const { state: s, why } = loadState();
		if (why) return fail(why);
		// A new row owes its labels now, even where an imported row of the same id once did not.
		if (r && typeof r.id === 'string' && Object.hasOwn(s.list_import, r.id)) return fail(`${clean(r.id)} was moved in by the import; change it with item set`);
		const bad = list.refuse(r, l.rows, s.list_import, { added: true });
		if (bad) return fail(clean(bad));
		const proof = doneProof(r, null, Boolean(r.verify));
		if (proof) return fail(proof);
		write(list.LIST, list.serialize([...l.rows, r]));
		return console.log(`${r.id} added${refreshLists()}`);
	}
	if (rest[0] === 'set') {
		const [, id, field, ...value] = rest;
		const at = l.rows.findIndex((r) => r.id === id);
		if (at < 0) return fail(`${clean(id)} is not a row`);
		if (!field || !value.length) return usage();
		const ch = list.setField(l.rows[at], field, value.join(' '));
		if (ch.why) return fail(ch.why);
		const { state: s, why } = loadState();
		if (why) return fail(why);
		const bad = list.refuse(ch.row, l.rows.filter((_, k) => k !== at), s.list_import);
		if (bad) return fail(clean(bad));
		const proof = doneProof(ch.row, l.rows[at], field === 'verify');
		if (proof) return fail(proof);
		// K395: what moved is logged beside the list; a log that cannot be written safely stops the change first.
		const held = movesFault();
		if (held) return fail(held);
		const rows = [...l.rows];
		rows[at] = ch.row;
		write(list.LIST, list.serialize(rows));
		logMove(l.rows[at], ch.row, field);
		return console.log(`${id} ${field} set${refreshLists()}`);
	}
	return usage();
}

try { main(process.argv.slice(2)); } catch (e) { console.log(clean(e.message)); process.exitCode = 1; }
