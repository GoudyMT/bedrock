// The score gate lines of a build plan: whether the plan's units change a file the gate grades, whether the plan says so,
// and whether the gate is planned before CI goes green. This file only judges text; plan-check.mjs asks it.
//
// Why the graded list is read from the repo's scripts/recall.mjs: CI's gate reads that list, so a copy kept here could
// drift and let a plan say "none" for a file the gate grades. A repo with no such file has no score gate, so nothing is
// asked of its plans.
// Why the gate comes before CI goes green: a gate started after it waits through every CI run before it can start.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const GRADED_LINE = /^const GRADED = \/(.+)\/([a-z]*);/m;
const SCORE_LINE = /^\s*(?:-\s+)?(Score gate:.*)$/;
const CHECK_ITEM = /^\s*(?:[-*]|\d+\.)\s+\[[ xX]\]\s/;
const GATE_ITEM = /\b(?:score|recall) gate\b/i;
const CI_ITEM = /\bCI green\b/i;
const RUN_GATE_ITEM = /\b(?:run|start|launch|fire|execute)\b[^.]*\b(?:score|recall) gate\b/i;
const LATE_START = /\bafter CI green\b/i;

/**
 * The graded pattern of a repo, as its scripts/recall.mjs declares it.
 *
 * Args:
 *     repoRoot: the repo's top folder
 *
 * Returns:
 *     The RegExp, or null when the repo has no scripts/recall.mjs. Throws when the file is there and cannot be read, or
 *     holds no readable GRADED line.
 */
export function gradedFrom(repoRoot) {
	const file = path.join(repoRoot, 'scripts', 'recall.mjs');
	let text;
	try {
		text = fs.readFileSync(file, 'utf8');
	} catch (e) {
		if (e.code === 'ENOENT') return null;
		throw e;
	}
	const m = GRADED_LINE.exec(text);
	if (!m) throw new Error(`no "const GRADED = /.../;" line in ${file}`);
	return new RegExp(m[1], m[2]);
}

// One spelling per path: forward slashes, with "." and ".." steps resolved.
const spelled = (file) => path.posix.normalize(String(file).replace(/\\/g, '/'));

/** Whether the gate grades a path, however the path is spelled. */
export function isGradedFile(file, graded) {
	const one = spelled(file);
	if (graded.test(one)) return true;
	// An absolute path names a file under some repo root the plan does not give, so any tail of it may be the repo path.
	// Over-firing only turns the gate on, which is the safe side.
	if (/^(?:[A-Za-z]:)?\//.test(one)) {
		const parts = one.split('/');
		return parts.some((_, i) => i > 0 && graded.test(parts.slice(i).join('/')));
	}
	return false;
}

// The paths a Files cell names. A cell is read the way a person writes it: ticked paths, or plain words, split at commas,
// semicolons, <br> and spaces; a "(note)" and a ":12" or ":12-30" line suffix are not part of a path. A plain word that is
// no path (such as "and") only adds a name no graded pattern matches.
function gateFilesOf(cell) {
	const text = String(cell).replace(/<br\s*\/?>/gi, ',').replace(/;/g, ',');
	const names = [];
	for (const seg of text.match(/(?:`[^`]*`|[^,`])+/g) || []) {
		const ticked = [...seg.matchAll(/`([^`]+)`/g)].map((m) => m[1].trim());
		if (ticked.length) names.push(...ticked);
		else names.push(...seg.replace(/\([^)]*\)/g, ' ').split(/\s+/));
	}
	return names.map((n) => n.trim().replace(/(?::\d+(?:-\d+)?|#L\d+.*)$/, '')).filter(Boolean);
}

/**
 * The units of a plan with the files each one names.
 *
 * Args:
 *     planText: the plan's markdown
 *
 * Returns:
 *     [{ id, files }] in table order, from the "## Units" table's Id and Files cells only: a path named in prose or in
 *     another column is only talked about. Empty when the plan has no such table or column.
 */
export function extractUnitRows(planText) {
	const lines = String(planText).split(/\r?\n/);
	const at = lines.findIndex((l) => /^## Units\b/.test(l));
	if (at < 0) return [];
	let head = null;
	const rows = [];
	for (const line of lines.slice(at + 1)) {
		if (/^#{1,6} /.test(line)) break;
		if (!/^\s*\|/.test(line)) {
			if (head) break;
			continue;
		}
		const cells = line.trim().split(/(?<!\\)\|/).slice(1, -1).map((c) => c.trim());
		if (!head) {
			head = cells.map((c) => c.toLowerCase());
			continue;
		}
		if (cells.every((c) => /^:?-+:?$/.test(c))) continue;
		rows.push(cells);
	}
	const column = (name) => (head ? head.findIndex((h) => h.startsWith(name)) : -1);
	const [id, files] = [column('id'), column('files')];
	if (id < 0 || files < 0) return [];
	return rows.map((cells) => ({ id: cells[id] || '', files: gateFilesOf(cells[files] || '').map(spelled) }));
}

/** The "Score gate:" line a plan must carry: "none", or the units whose files the gate grades, in table order. */
export function scoreGateLine(planText, graded) {
	const firing = extractUnitRows(planText).filter((u) => u.files.some((f) => isGradedFile(f, graded))).map((u) => u.id);
	return `Score gate: ${firing.length ? `fires for ${firing.join(', ')}` : 'none'}`;
}

/**
 * The faults of a plan's score gate lines.
 *
 * Args:
 *     planText: the plan's markdown
 *     graded: gradedFrom's answer; null asks nothing
 *
 * Returns:
 *     The fault lines: no "Score gate:" line, one that disagrees with the units, one that starts the gate after CI is
 *     green, or a checklist that puts the gate item after the CI green item. A "Score gate:" line may carry a start
 *     clause after ";". A checklist item that opens with a unit id records that unit and is neither of the two items.
 */
export function gatePlanFaults(planText, graded) {
	if (graded === null) return [];
	const expected = scoreGateLine(planText, graded);
	// A table row starts with "|", so neither a score line nor a checklist item is ever read out of a table.
	const lines = String(planText).split(/\r?\n/);
	const said = lines.map((l) => SCORE_LINE.exec(l)).filter(Boolean).map((m) => m[1].trim());
	const faults = said.length ? [] : [`the plan has no score gate line: add "${expected}"`];
	for (const line of said) {
		if (line.split(';')[0].trim() !== expected) faults.push(`the line "${line}" disagrees with the units: it must read "${expected}"`);
		if (LATE_START.test(line)) faults.push(`the line "${line}" starts the gate after CI green: it starts before the first push`);
	}
	// A finished unit's line may name the gate or CI in its note, which would hide the real step behind it.
	const ids = extractUnitRows(planText).map((u) => u.id.replace(/[*_`]/g, '')).filter(Boolean);
	const isUnitLine = (line) => {
		const text = line.replace(CHECK_ITEM, '').replace(/^[*_`]+/, '');
		return ids.some((id) => text.startsWith(id) && !/^\w/.test(text.slice(id.length)));
	};
	const items = lines.filter((l) => CHECK_ITEM.test(l) && !isUnitLine(l));
	// The item that runs the gate ("run the score gate") is the one that must come first; a passing mention before it, such as
	// "rehearse the score gate dry run", is no run, and one after CI green ("read the score gate result") is only a note. With no
	// item that runs the gate, the first mention stands for it.
	const runAt = items.findIndex((l) => RUN_GATE_ITEM.test(l));
	const gate = runAt >= 0 ? runAt : items.findIndex((l) => GATE_ITEM.test(l));
	const ci = items.findIndex((l) => CI_ITEM.test(l));
	if (ci >= 0 && gate > ci) faults.push('the checklist puts the score gate item after the CI green item: the gate comes first');
	return faults;
}

// The rejection ledger, docs/evals/rejected-ideas.jsonl: ideas the kit turned down, one JSON row a line. A proposed row
// repeats a closed one when its title equals a ledger title, with case, spacing, "*" and backticks set aside. Only an
// equal title is caught: a reworded idea, or one that merely shares words with a closed one, passes. This is a script
// check with no rule text, so the reader still judges what it finds.
const DEFAULT_LEDGER = new URL('../../docs/evals/rejected-ideas.jsonl', import.meta.url);
const normTitle = (title) => String(title).replace(/[*`]/g, '').replace(/\s+/g, ' ').trim().toLowerCase();

// Each row as a JSON object, with its line number. A line that is not one, or a row with no title, throws naming the
// line: a ledger that cannot be read in full must not look like an empty one.
function jsonRows(text, what, needTitle) {
	const rows = [];
	String(text).split(/\r?\n/).forEach((line, i) => {
		if (line.trim() === '') return;
		let row = null;
		try {
			row = JSON.parse(line);
		} catch {
			row = null;
		}
		if (row === null || typeof row !== 'object' || Array.isArray(row)) throw new Error(`${what} line ${i + 1}: not a JSON object`);
		if (needTitle && (typeof row.title !== 'string' || normTitle(row.title) === '')) throw new Error(`${what} line ${i + 1}: no title`);
		rows.push(row);
	});
	return rows;
}

// Normalised ledger title -> the id of the first row that holds it.
const ledgerIds = (ledgerText) => {
	const ids = new Map();
	for (const row of jsonRows(ledgerText, 'ledger', true)) if (!ids.has(normTitle(row.title))) ids.set(normTitle(row.title), row.id);
	return ids;
};

/**
 * The proposed titles that repeat a closed idea.
 *
 * Args:
 *     proposedTitles: titles of the rows a build proposes
 *     ledgerText: the ledger's JSON-lines text
 *
 * Returns:
 *     [{ title, id }] for each proposed title equal to a ledger title, id being the ledger row's. Throws when a ledger
 *     line is not a JSON object or has no title.
 */
export function checkRejectedIdeas(proposedTitles, ledgerText) {
	const ids = ledgerIds(ledgerText);
	return proposedTitles.flatMap((title) => (ids.has(normTitle(title)) ? [{ title, id: ids.get(normTitle(title)) }] : []));
}

/**
 * How many rows of a tracking list repeat a closed idea.
 *
 * Args:
 *     listText: the list's JSON-lines text, each row with an id and a title
 *     ledgerText: the ledger's JSON-lines text
 *
 * Returns:
 *     { count, ids }: the list rows whose title equals a ledger title under another id. The ledger's own source row,
 *     which has the ledger row's id, never counts. A list row with no title is passed over.
 */
export function countRepeatedRows(listText, ledgerText) {
	const closed = ledgerIds(ledgerText);
	const ids = jsonRows(listText, 'list', false)
		.filter((row) => typeof row.title === 'string' && closed.has(normTitle(row.title)) && closed.get(normTitle(row.title)) !== row.id)
		.map((row) => row.id);
	return { count: ids.length, ids };
}

// node gate-plan.mjs --check-list <list file> [--ledger <file>]: exit 0 none repeat, 1 some repeat, 2 bad arguments or
// an unreadable file.
function main(argv) {
	const list = argv[0] === '--check-list' ? argv[1] : undefined;
	const ledgerFlag = argv[2] === '--ledger';
	if (!list || argv.length !== (ledgerFlag ? 4 : 2) || (argv.length === 4 && !argv[3])) {
		process.stderr.write('usage: node gate-plan.mjs --check-list <list file> [--ledger <ledger file>]\n');
		return 2;
	}
	let found;
	try {
		found = countRepeatedRows(fs.readFileSync(list, 'utf8'), fs.readFileSync(ledgerFlag ? argv[3] : DEFAULT_LEDGER, 'utf8'));
	} catch (e) {
		process.stderr.write(`gate-plan: ${String(e.code || e.message).replace(/[\x00-\x1f\x7f]+/g, ' ')}\n`);
		return 2;
	}
	console.log(`${found.count} row(s) repeat a closed row`);
	if (found.count > 0) console.log(found.ids.join(' '));
	return found.count > 0 ? 1 : 0;
}

if (process.argv[1] && path.resolve(process.argv[1]).toLowerCase() === fileURLToPath(import.meta.url).toLowerCase()) {
	process.exitCode = main(process.argv.slice(2));
}
