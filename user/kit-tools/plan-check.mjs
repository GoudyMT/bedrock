#!/usr/bin/env node
// Checks a batch plan before any unit runs, and the saved hand-back records against it.
// The Units table needs the columns Id, Files, Runs, Risk, Category, Tests and Tester; a unit's Files, Runs, Category and
// Tests cells are not empty; the plan graph (project/.claude/plan-graph.mjs) names no fault; the test budget
// (test-budget.mjs) holds; each spec rule has a test line "-> <id>"; guard rows hold (guard-rows.mjs).
// --lock <unit> writes the row's sha256 to <plan>.locks.json when the plan checks clean; a later check refuses a changed row.
// --lock-rows writes the sha256 of the plan's Rows line under "rows" in the same file, when the plan checks clean; a later
// check refuses a Rows line that changed (a row added, taken out or reworded), since the build's row list is locked.
// --records <folder> checks each .jsonl hand-back (handoff.mjs) against the plan by its role line's unit.
// --whys prints each unit's test names and their why lines, derived from its Tests cell (K368); a why under six words is a
// fault in the check. --brief <unit> --role tester|builder prints that unit's brief as markdown: its files, test names,
// why lines and the lock commands, written from the row so they are never typed by hand.
// --list <tracking list> reads the list's JSON-lines rows (id, title): a row the plan's Rows line names whose title equals a
// closed idea in docs/evals/rejected-ideas.jsonl, under another id, is a fault that names the row and the ledger id.
// The plan must also carry the "Score gate:" line its units earn (gate-plan.mjs reads the repo's graded pattern).
// U5 (build 4): each wave has at most 2 "tier: security" units (computed over the whole-build graph), each with a "<id> Threat-Bar" line (K419b); a plan that adds a new
// source module, or meets another horizon trigger, carries a "## Dual-Horizon" section (evaluateHorizon). --lock-rows on a plan of
// two or more units needs a valid <git common>/kit-plan-lock.json for this plan, and --degraded-deliberation is taken only
// where fewer than three model families are active. --preflight [--base <sha>] checks the units are disjoint, each new file is
// absent and each edited file present at the base, no test of one unit imports a file another concurrent unit edits, and the
// baseline cache names the base; it writes <git common>/kit-preflight-lock.json when it is clean. The default check prints one
// DISPATCH_MODE line after "plan check:", built from the Units table alone. --check-coverage needs each Must-cover id in a test title.
// --preflight also needs a base in HEAD's history, a whole "## Contracts" section where the plan has one, at most 15 units
// (--p0-receipt <json> lifts the cap for the units it names), and, where scripts/round-zero.mjs is in the repo, a clean run
// of it (--skip-local-gate leaves that run out). --check-live-base enforces the #190 S2 live-base check (auto-enabled only
// inside Bedrock scripts/kit.mjs + docs/evals/gate-anchors.json with VERSION >= 2.5.1, so adopter repos stay green). With --prior-version <x.y.z> the last release must be whole: its tag, its
// kit-release-checks.jsonl row, a published GitHub release whose merge commit holds the tag's tree, and every deferred
// sweep row of docs/builds/<x.y.z>.json decided in the plan. --gh-mock <json> reads the GitHub answers from a file.
// --lock-rows on two or more units also starts the Build Dashboard (board.mjs ensure --wave0); a failure there is ignored.
//   node plan-check.mjs <plan.md> [--records <folder>] [--list <tracking list>] [--lock <unit> | --lock-rows [--degraded-deliberation]]
//   node plan-check.mjs <plan.md> --whys
//   node plan-check.mjs <plan.md> --brief <unit> --role tester|builder
//   node plan-check.mjs <plan.md> --preflight [--base <sha>] [--prior-version <x.y.z> [--gh-mock <json>]] [--p0-receipt <json>] [--skip-local-gate] [--check-live-base]
//   node plan-check.mjs <plan.md> --check-coverage
// Exit 0 clean, 1 faults on stdout (or an unknown unit or role, or a unit with no lane, on stderr), 2 unreadable input or bad
// usage (stderr).
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { units, faults } from './plan-graph.mjs';
import { contractFaults, rolloverAccounting, p0Faults, releaseRow, compareSemver, selfHostSkewFiles, formatUntrustedVerifyDetail, gateApprovalPlanFaults } from './plan-preflight-core.mjs';
import { gateLine } from './ci-digest.mjs';
import { resolveTrustedVerify, installRecord, hasVerifyRecord, defaultClaudeHome } from './trusted-verify.mjs';
import { checkLiveBase } from './live-base-check.mjs';
import { SECURITY_WAVE_MAX } from './tier-budget.mjs';
import safeSpawn from './safe-spawn.cjs';
import { check } from './handoff.mjs';
import { budget, filesOf, readMap, InputError, CEILING, ORDER } from './test-budget.mjs';
import { guardRowFaults } from './guard-rows.mjs';
import { hasRetestLine } from './checklist.mjs';
import { KINDS } from './test-contract.mjs';
import { gatePlanFaults, gradedFrom, checkRejectedIdeas, extractUnitRows, isGradedFile } from './gate-plan.mjs';
import { resolvePool } from './model-table.mjs';
import { validatePlanLockReceipt, validatePreflightReceipt, shaIsAncestor, verifyOutageReceipt, readRedRunKey, seniorLadderOf } from './contracts.mjs';
import { appendEventBestEffort } from './event-log.mjs';
import { resolveBuildKey } from './build-key.mjs';
import { triggersOf } from './horizon-trigger.mjs';

const COLUMNS = ['Id', 'Files', 'Runs', 'Risk', 'Category', 'Tests', 'Tester'];
const TEST_FOLDER = /^tests\//;
const CI_SOURCE = /\bCI\b|\bci-measure(?:\.mjs)?\b/;
// A CI source counts only when no negation sits in front of it ("not CI", "CI is not the source").
const NEGATED_CI = /\b(?:not|no|without|never)\b[^.;\n]*\b(?:CI|ci-measure(?:\.mjs)?)\b|\b(?:CI|ci-measure(?:\.mjs)?)\s+is\s+not\b/i;
const validCiSource = (s) => CI_SOURCE.test(s) && !NEGATED_CI.test(s);
// A local whole-branch map run (test-run --map), in any cell, even one that also names CI: it always faults.
const LOCAL_MAP_CMD = /\btest-run(?:\.mjs)?\b[^\n;]*--map\b|--map\b[^\n;]*\btest-run(?:\.mjs)?\b/i;
// A whole-branch measure phrase within one line of a cell, and one split across a line break (its words on two lines).
const WHOLE_MEASURE_LINE = /\bwhole[- ]branch\b[^.,;\n]*\b(?:measur\w*|timings?|times?|map)\b|\b(?:measur\w*|timings?|times?|map)\s+(?:(?:of|for|on|across)\s+)?(?:the\s+)?whole[- ]branch\b/i;
const SPLIT_MEASURE = /\bwhole[- ]branch\s*<br\s*\/?>\s*(?:test\s+)?(?:measur\w*|timings?|times?|map)\b|\b(?:measur\w*|timings?|times?|map)\s*<br\s*\/?>\s*(?:(?:of|for|on|across)\s+)?(?:the\s+)?whole[- ]branch\b/i;

// A problem with an input the check cannot read. main() turns it into exit 2.
class Unreadable extends Error {}

// The table under a heading of a plan text: its header cells, its row cells and each row's text, or null when the plan has no
// such heading. It ends at its first line that is not a row, as project/.claude/plan-graph.mjs reads it.
function tableUnder(text, heading) {
	const lines = text.replace(/\r\n/g, '\n').split('\n');
	const at = lines.findIndex((l) => heading.test(l));
	if (at < 0) return null;
	let head = null;
	const rows = [];
	const raws = [];
	for (const l of lines.slice(at + 1)) {
		if (/^#{1,6} /.test(l)) break;
		if (!/^\s*\|/.test(l)) {
			if (head) break;
			continue;
		}
		const cells = l.trim().split(/(?<!\\)\|/).slice(1, -1).map((c) => c.trim().replace(/\\\|/g, '|'));
		if (!head) {
			head = cells.map((c) => c.toLowerCase());
			continue;
		}
		if (cells.every((c) => /^:?-+:?$/.test(c))) continue;
		rows.push(cells);
		raws.push(l);
	}
	return head ? { head, rows, raws } : null;
}

const unitsTable = (text) => tableUnder(text, /^## Units\b/);

// The lane a unit runs in: the first word of the Lane cell of the Lanes row whose "Units, in order" cell names the unit
// ("B (row lock)" gives B; "U1, then U2" names both). Null when no Lanes row names the unit, or the plan has no Lanes table.
function laneOf(text, id) {
	const table = tableUnder(text, /^## Lanes\b/);
	if (table === null) return null;
	const lane = table.head.findIndex((h) => h.startsWith('lane'));
	const units = table.head.findIndex((h) => h.startsWith('units'));
	if (lane < 0 || units < 0) return null;
	const row = table.rows.find((r) => (r[units] || '').replace(/[*_`]/g, '').split(',').flatMap((p) => p.split(/\bthen\b/i)).map((s) => s.trim()).includes(id));
	if (!row) return null;
	return (row[lane] || '').replace(/[*_`]/g, '').trim().split(/\s+/)[0] || null;
}

const sha = (text) => crypto.createHash('sha256').update(text).digest('hex');

// The plan's Rows line as its text without the line ending (CRLF safe), or null when the plan has none.
function rowsLineOf(text) {
	return text.split(/\r?\n/).find((l) => l.startsWith('- **Rows')) ?? null;
}

// The row ids a Rows line lists: the text after its colon, split at commas, with the markup taken out. Only plain ids
// (letters and digits, then "." "_" or "-") count, so a defer command never carries anything a shell could read.
function rowIdsOf(rowsLine) {
	if (!rowsLine) return [];
	const after = rowsLine.slice(rowsLine.indexOf(':') + 1);
	return after.replace(/[*_`]/g, '').split(',').map((s) => s.trim()).filter((s) => /^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(s));
}

// The locked Rows line text beside the locks file (<plan>.rows.txt), or null when it is missing or does not hash to the
// locked sha. The locks file keeps only the sha, so the text lives in its own sidecar.
function lockedRowsOf(plan, locks) {
	if (!Object.prototype.hasOwnProperty.call(locks, 'rows')) return null;
	let text;
	try {
		text = fs.readFileSync(`${plan}.rows.txt`, 'utf8');
	} catch {
		return null;
	}
	return sha(text) === locks.rows ? text : null;
}

// A Tests cell's lines, each one test: split at <br>, trimmed, no empty line.
export const testLines = (cell) => String(cell || '').split(/<br\s*\/?>/i).map((l) => l.trim()).filter(Boolean);

// A Tests line may start with an explicit "[kind:<k>] " tag and end with a plant "[planted: <file> | <was> | <to>]" (the
// plan's table cell writes each pipe as \|, which the cell reader takes out).
const KIND_TAG = /^\[kind:([A-Za-z]+)\]\s*/;
const PLANT_TAG = /\s*\[planted:\s*([^|\]]*?)\s*\|\s*([^|\]]*?)\s*\|\s*([^\]]*?)\s*\]\s*$/;

// The kind a line reads as from its first words: pin: is a pin, a guard row word is a guard, doc claim: is a wiring
// claim, anything else a behavioral test.
function kindOfLine(name) {
	const n = name.trim().toLowerCase();
	if (n.startsWith('pin:')) return 'pin';
	if (/^(?:guard proof:|bypass(?:\+repeat)?:|repeat:|fail-closed:|fail-open:)/.test(n)) return 'guard';
	if (n.startsWith('doc claim:')) return 'wiring';
	return 'behavioral';
}

// A Tests line's test name (the text before "->", without a leading kind tag), its spec id (the first "-> <id>" after
// it, null when there is none), the kind it reads as, its explicit kind tag (null when none) and its plant (null when none).
export function testOf(line) {
	const raw = String(line).trim();
	const tagged = KIND_TAG.exec(raw);
	const body = tagged ? raw.slice(tagged[0].length) : raw;
	const plant = PLANT_TAG.exec(body);
	const planted = plant ? { file: plant[1], was: plant[2], to: plant[3] } : null;
	const i = body.indexOf('->');
	const name = (i < 0 ? (plant ? body.slice(0, plant.index) : body) : body.slice(0, i)).trim();
	const m = i < 0 ? null : /->\s*([A-Za-z][\w-]*)/.exec(body.slice(i));
	return { name, rule: m ? m[1] : null, kind: kindOfLine(name), tag: tagged ? tagged[1].toLowerCase() : null, planted };
}

// The why a test line derives: "catches" and the test name. The check counts these words (six at least).
const whyOf = (name) => `catches ${name}`;

// The why line written above a test: its row id is the Title's leading K code, or the unit id (an R row).
const whyLine = (t, rowId) => `// why: ${whyOf(t.name)}${t.rule ? ` (${rowId} ${t.rule})` : ''}`;

// A test line whose derived why has fewer than six words is a plan fault, named by its unit and its line. Only --whys and
// --brief raise it: a plan with one-word test names checks clean in the default run.
const WHY_MIN_WORDS = 6;
function shortWhys(u) {
	return testLines(u.tests).map(testOf).flatMap((t) => {
		const words = whyOf(t.name).split(/\s+/).length;
		return words < WHY_MIN_WORDS ? [`${u.id}: "${t.name}" has a why of ${words} words, under ${WHY_MIN_WORDS}`] : [];
	});
}

// The Units table's rows: each unit's id, Title, Files and Tests cells, and its row id (the leading K code of its Title,
// else its unit id). A plan with no Units table or without these columns cannot be read.
export function planUnits(text) {
	const table = unitsTable(text);
	if (table === null) throw new Unreadable('the plan has no ## Units table');
	const at = {};
	for (const key of ['Id', 'Title', 'Files', 'Tests']) {
		const i = table.head.findIndex((h) => h.startsWith(key.toLowerCase()));
		if (i < 0) throw new Unreadable(`the Units table has no ${key} column`);
		at[key] = i;
	}
	return table.rows.map((row) => {
		const id = (row[at.Id] || '').replace(/[*_`]/g, '').trim();
		const title = row[at.Title] || '';
		const k = /^\s*(K\d+)\b/.exec(title);
		return { id, title, files: row[at.Files] || '', tests: row[at.Tests] || '', rowId: k ? k[1] : id };
	}).filter((u) => u.id);
}

// --whys: each unit's test names and their why lines.
function whysText(units) {
	return units.map((u) => [u.id, ...testLines(u.tests).flatMap((l) => {
		const t = testOf(l);
		return [`  ${t.name}`, `  ${whyLine(t, u.rowId)}`];
	})].join('\n')).join('\n') + '\n';
}

// --brief: one unit's brief for its tester or its builder, from its row. The test files are the Files cell's tests/ paths.
function briefText(u, role, planPath, lane) {
	const lockTool = path.join(import.meta.dirname, 'unit-lock.mjs').replace(/\\/g, '/');
	const lock = /\s/.test(lockTool) ? `"${lockTool}"` : lockTool;
	const lines = [`Plan: ${planPath}`, `Unit: ${u.id}`, `Role: ${role}`, 'Worktree: <absolute path of your own worktree>', `Lane: ${lane}`, ''];
	const files = filesOf(u.files);
	const tests = files.filter((f) => TEST_FOLDER.test(f.replace(/\\/g, '/')));
	const src = files.filter((f) => !TEST_FOLDER.test(f.replace(/\\/g, '/')));
	if (role === 'tester') {
		return [`# Tester brief: ${u.id}`, '', ...lines, `Title: ${u.title.trim()}`, `Files: ${u.files.trim()}`, '',
			'Write each test first, with its name and its why line as given:', '',
			...testLines(u.tests).flatMap((l) => {
				const t = testOf(l);
				return [`- ${t.name}`, `  ${whyLine(t, u.rowId)}`];
			}), '',
			'Lock before the unit runs, from the repo root:', '', '```', `node ${lock} --tester --files ${tests.join(',')}`, '```', ''].join('\n');
	}
	return [`# Builder brief: ${u.id}`, '', ...lines, `Title: ${u.title.trim()}`, '',
		`Source files (edit these): ${src.join(', ')}`, `Tests (locked, never edit): ${tests.join(', ')}`, '',
		'Run only these tests:', '', '```', `node --test ${tests.join(' ')}`, '```', '',
		'Lock after the red commit, with its sha:', '', '```', `node ${lock} <red sha> --files ${src.join(',')}`, '```', ''].join('\n');
}

// The rule ids ("- S1: ...") under a unit's "### <id> spec" section, in order. None when the plan has no such section.
function specRules(text, id) {
	const lines = text.replace(/\r\n/g, '\n').split('\n');
	const at = lines.findIndex((l) => l.trim() === `### ${id} spec`);
	if (at < 0) return [];
	const rules = [];
	for (const l of lines.slice(at + 1)) {
		if (/^#{1,6} /.test(l)) break;
		const m = /^- ([A-Za-z][\w-]*):/.exec(l);
		if (m) rules.push(m[1]);
	}
	return rules;
}

// The kind-tag and plant faults of a unit's Tests lines. A plant's file is read from the plan's repo root, whatever the
// folder the check runs from; a file that is missing, outside the repo or holds the text other than once is a fault.
function tagFaults(id, lines, repoRoot) {
	const found = [];
	for (const l of lines) {
		const t = testOf(l);
		if (t.tag !== null && !KINDS.includes(t.tag)) found.push(`unit ${id} test line "${t.name}" is tagged [kind:${t.tag}], which names no kind (${KINDS.join(', ')})`);
		else if (t.tag !== null && t.tag !== t.kind) found.push(`unit ${id} test line "${t.name}" is tagged [kind:${t.tag}] but reads as ${t.kind}`);
		if (!t.planted) continue;
		const { file, was } = t.planted;
		const abs = path.resolve(repoRoot, file);
		const rel = path.relative(repoRoot, abs);
		if (file === '' || rel.startsWith('..') || path.isAbsolute(rel)) {
			found.push(`unit ${id} planted file ${file} is outside the repo`);
			continue;
		}
		let text;
		try {
			text = fs.readFileSync(abs, 'utf8').replace(/\r\n/g, '\n');
		} catch (e) {
			found.push(`unit ${id} planted file ${file} ${e.code === 'ENOENT' ? 'does not exist' : `cannot be read (${e.code || e.message})`}`);
			continue;
		}
		const n = was === '' ? 0 : text.split(was).length - 1;
		if (n !== 1) found.push(`unit ${id} planted text in ${file} occurs ${n} times, not once`);
	}
	return found;
}

// The test budget checks of one unit row: a Category cell that names no category or is lower than the computed one, a
// Tests count over the category's ceiling, a test line with no "->", and a spec rule no test line names.
function budgetFaults(id, cells, at, map, rules, repoRoot) {
	const found = [];
	const given = (cells[at.Category] || '').trim().toLowerCase();
	if (given === '') found.push(`unit ${id} has an empty Category cell`);
	else if (!ORDER.includes(given)) found.push(`unit ${id} has a Category cell that names no category (${ORDER.join(', ')})`);
	const b = budget(filesOf(cells[at.Files] || ''), { risk: cells[at.Risk] || '', map, given: ORDER.includes(given) ? given : null });
	if (b.lower) found.push(`unit ${id} has Category ${given}, below the ${b.computed} its files earn (${b.reason}): a Category may raise a unit, never lower it`);
	const lines = (cells[at.Tests] || '').split(/<br\s*\/?>/i).map((l) => l.trim()).filter(Boolean);
	if (lines.length === 0) found.push(`unit ${id} has an empty Tests cell`);
	if (lines.length > CEILING[b.category]) found.push(`unit ${id} has ${lines.length} test lines, over its ${b.category} ceiling of ${CEILING[b.category]}: split the unit`);
for (const l of lines) if (!l.includes('->')) found.push(`unit ${id} has a test line with no "->": ${l}`);
	found.push(...tagFaults(id, lines, repoRoot));
	if (b.category === 'guard') found.push(...guardRowFaults(id, lines));
	const named = new Set(lines.flatMap((l) => [...l.matchAll(/->\s*([A-Za-z][\w-]*)/g)].map((m) => m[1])));
	for (const rule of rules) if (!named.has(rule)) found.push(`unit ${id} spec rule ${rule} has no test line with -> ${rule}`);
	return found;
}

// A Files cell's paths, each with whether the cell marks it new: "(new)" or "[CREATE]" right after its path. F3.4: every
// comma-separated part of the cell is read, a path outside backticks too, so a path a reader sees is never one the checks
// skip. A part that is no path (prose, a note in brackets) names no file.
const NEW_MARK = /^\s*(?:\(new\)|\[CREATE\])/i;
const TRAILING_MARK = /\s*(?:\(new\)|\[CREATE\])\s*$/i;
const FILE_PART = /(?:`[^`]*`|\([^)]*\)|\[[^\]]*\]|[^,`([])+/g;
const PATH_TOKEN = /^(?:\.\/)?[A-Za-z0-9_@.-]+(?:[\\/][A-Za-z0-9_@.-]*)*$/;
const isPathToken = (s) => PATH_TOKEN.test(s) && (/[\\/]/.test(s) || /\.[A-Za-z0-9]+$/.test(s));
const cleanPath = (p) => p.trim().replace(/\\/g, '/').replace(/^(\.\/)+/, '');
function parseFiles(cell) {
	const marks = [];
	const bare = [];
	let ticked = 0;
	for (const part of String(cell || '').match(FILE_PART) || []) {
		const ticks = [...part.matchAll(/`([^`]+)`([^`]*)/g)];
		if (ticks.length) {
			for (const m of ticks) marks.push({ file: cleanPath(m[1]), isNew: NEW_MARK.test(m[2]) });
			ticked += ticks.length;
			continue;
		}
		const plain = part.trim();
		const token = plain.replace(TRAILING_MARK, '').trim();
		if (!isPathToken(token)) continue;
		marks.push({ file: cleanPath(token), isNew: TRAILING_MARK.test(plain) });
		bare.push(token);
	}
	return { marks, bare, ticked };
}
export function fileMarks(cell) {
	return parseFiles(cell).marks;
}

// A plan's text as a reader of its prose sees it: fenced code blocks and HTML comments taken out, so a heading or a line
// inside either is an example, never the plan's own.
function proseOf(text) {
	const kept = [];
	let fence = null;
	for (const line of String(text).replace(/\r\n/g, '\n').split('\n')) {
		const m = /^\s*(`{3,}|~{3,})/.exec(line);
		if (fence === null) {
			if (m) fence = m[1];
			else kept.push(line);
		} else if (m && m[1][0] === fence[0] && m[1].length >= fence.length && line.trim() === m[1]) {
			fence = null;
		}
	}
	return kept.join('\n').replace(/<!--[\s\S]*?-->/g, '');
}

// K419b + #202 B1: a security unit is a row that says "tier: security". Each wave (computed over the whole-build graph)
// holds at most SECURITY_MAX of them, and each one has its own "<id> Threat-Bar" line, so the scope of a hardening unit
// is written before it is built. F3.9: the row is read with its markdown taken out (**tier:** security counts), and the
// bar must carry its scope in the prose: one in a code block or a comment, or a bare heading with nothing under it, is no bar.
const SECURITY_UNIT = /\btier:\s*security\b/i;
const SECURITY_MAX = SECURITY_WAVE_MAX;
function threatBarBody(prose, id) {
	const lines = prose.split('\n');
	const bar = new RegExp(`(?:^|[^A-Za-z0-9_])${id.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\s+Threat-Bar\\b(.*)$`);
	for (let i = 0; i < lines.length; i++) {
		const m = bar.exec(lines[i].replace(/[*_`]/g, ''));
		if (!m) continue;
		let body = m[1].replace(/^\s*(?:\([^)]*\))?\s*[:\-]?\s*/, '').trim();
		for (let j = i + 1; !body && j < lines.length && !/^#{1,6} /.test(lines[j]) && !/Threat-Bar\b/.test(lines[j]); j++) body = lines[j].replace(/[*_`#>-]/g, '').trim();
		if (body) return body;
	}
	return '';
}
function securityFaults(text, raw, graph = []) {
	const found = [];
	const byId = new Map(graph.map((u) => [u.id.toUpperCase(), u]));
	const memo = new Map();
	const visiting = new Set();
	const depthOfId = (idKey) => {
		if (memo.has(idKey)) return memo.get(idKey);
		if (visiting.has(idKey)) return 0;
		const node = byId.get(idKey);
		if (!node) return 0;
		visiting.add(idKey);
		const before = (node.after || []).map((a) => String(a).toUpperCase()).filter((a) => byId.has(a));
		const d = before.length ? 1 + Math.max(...before.map(depthOfId)) : 0;
		visiting.delete(idKey);
		memo.set(idKey, d);
		return d;
	};
	const waveOfRow = (node) => {
		if (!node) return 0;
		const before = (node.after || []).map((a) => String(a).toUpperCase()).filter((a) => byId.has(a));
		return before.length ? 1 + Math.max(...before.map(depthOfId)) : 0;
	};
	const secure = [];
	const byWave = new Map();
	raw.forEach(([id, row], idx) => {
		if (!SECURITY_UNIT.test(row.replace(/[*_`]/g, ''))) return;
		secure.push(id);
		const wave = waveOfRow(graph[idx]);
		if (!byWave.has(wave)) byWave.set(wave, []);
		byWave.get(wave).push(id);
	});
	for (const wave of [...byWave.keys()].sort((a, b) => a - b)) {
		const ids = byWave.get(wave);
		if (ids.length > SECURITY_MAX) {
			found.push(`the plan has ${ids.length} security units in wave ${wave} (${ids.join(', ')}); at most ${SECURITY_MAX} may be "tier: security" per wave: order them (after) or split the work across plans`);
		}
	}
	const prose = proseOf(text);
	for (const id of secure) {
		if (!threatBarBody(prose, id)) found.push(`security unit ${id} has no "${id} Threat-Bar" line with its scope written out`);
	}
	return found;
}

// F3.9: a Runs cell, its markdown taken out, is "parallel", "alone" or "after <ids>", each with an optional note in brackets.
// Any other word (serial, later) is no way to run, never read as parallel.
const RUNS_CELL = /^(?:parallel|alone|after\s+[A-Za-z][\w.-]*(?:\s*(?:,|\band\b)?\s*[A-Za-z][\w.-]*)*)(?:\s*\([^)]*\))?$/i;
const runsText = (cell) => String(cell || '').replace(/[*_`]/g, '').trim();

// The plan graph as plan-check reads it: plan-graph.mjs's units, with each unit's files the full parsed Files cell (F3.4),
// and its Runs read with markdown taken out (F3.9). Null when the plan has no Units table.
function planGraph(text) {
	const list = units(text);
	if (list === null) return null;
	const rows = unitFileRows(text);
	const ids = new Map(list.map((u) => [u.id.toUpperCase(), u.id]));
	list.forEach((u, i) => {
		const row = rows[i];
		if (row && row.id === u.id) u.files = new Set(fileMarks(row.files).map((f) => f.file.toLowerCase()));
		const runs = runsText(u.runsCell);
		u.runsOk = runs === '' || RUNS_CELL.test(runs);
		const word = runs.toLowerCase();
		u.runs = /^alone\b/.test(word) ? 'alone' : /^after\b/.test(word) ? 'after' : 'parallel';
		u.after = u.runs === 'after' ? [...new Set([...runs.replace(/\([^)]*\)/g, '').matchAll(/[A-Za-z][\w.-]*/g)].map((m) => m[0].toUpperCase()).filter((w) => ids.has(w) && w !== u.id.toUpperCase()))] : [];
		u.unknownAfter = u.runs === 'after' && !u.after.length;
	});
	return list;
}

// Normalize one path for ready-queue lock disjointness: backslash to slash, collapse ./ and ../, case folded.
const normQueuePath = (f) => {
	const t = String(f || '').trim().replace(/\\/g, '/');
	if (!t) return '';
	const n = path.posix.normalize(t).replace(/^(\.\/)+/, '').toLowerCase();
	return n && n !== '.' ? n : '';
};
const pathsTouch = (a, b) => a === b || (a.endsWith('/') && b.startsWith(a)) || (b.endsWith('/') && a.startsWith(b));

// Units that may start now: no unmerged after-unit, longest remaining chain first, plan order among equals, at most 5.
// Two ready units that share a file: the one first in that order takes the file and the other waits, and takes no slot.
// A unit with Runs: alone never runs concurrently with another unit; an unknownAfter or invalid Runs unit never starts.
export function readyQueue(text, { merged = [] } = {}) {
	const graph = planGraph(text);
	if (!graph) return [];
	const mergedSet = new Set([...merged].map((id) => String(id || '').trim().toUpperCase()).filter(Boolean));
	const active = graph.filter((u) => !mergedSet.has(u.id.toUpperCase()));
	const index = new Map(active.map((u, i) => [u.id.toUpperCase(), i]));
	const chain = new Map();
	const visiting = new Set();
	const chainOf = (id) => {
		const key = String(id).toUpperCase();
		if (chain.has(key)) return chain.get(key);
		if (visiting.has(key)) return 1;
		visiting.add(key);
		let best = 1;
		for (const v of active) {
			if ((v.after || []).some((a) => String(a).toUpperCase() === key)) best = Math.max(best, 1 + chainOf(v.id));
		}
		visiting.delete(key);
		chain.set(key, best);
		return best;
	};
	for (const u of active) chainOf(u.id);
	const startable = active.filter((u) => {
		if (u.unknownAfter || !u.runsOk) return false;
		const remaining = (u.after || []).filter((a) => !mergedSet.has(String(a).toUpperCase()));
		return remaining.length === 0;
	});
	startable.sort((a, b) => chain.get(b.id.toUpperCase()) - chain.get(a.id.toUpperCase()) || index.get(a.id.toUpperCase()) - index.get(b.id.toUpperCase()));
	const taken = [];
	const out = [];
	for (const u of startable) {
		if (u.runs === 'alone') {
			if (out.length === 0) {
				out.push(u.id);
				break;
			}
			continue;
		}
		const files = [...new Set([...(u.files || [])].map(normQueuePath).filter(Boolean))];
		if (files.some((f) => taken.some((t) => pathsTouch(f, t)))) continue;
		if (out.length >= 5) break;
		for (const f of files) taken.push(f);
		out.push(u.id);
	}
	return out;
}

// The faults of the plan graph: plan-graph.mjs's own over the full file sets, a unit id on two rows (F3.3: ids are one case),
// a Runs cell that is no way to run (F3.9), and a Files cell that mixes paths in and outside backticks (F3.4).
function graphFaults(text, graph) {
	const found = [...faults(graph)];
	const count = new Map();
	for (const u of graph) count.set(u.id.toUpperCase(), (count.get(u.id.toUpperCase()) || 0) + 1);
	for (const [id, n] of count) if (n > 1) found.push(`unit id ${id} is on ${n} rows of the Units table (ids are read in any case): give each unit one row`);
	for (const u of graph) if (!u.runsOk) found.push(`unit ${u.id} has the Runs cell "${runsText(u.runsCell)}", which is not parallel, alone or after <ids>`);
	for (const r of unitFileRows(text)) {
		const { bare, ticked } = parseFiles(r.files);
		if (ticked && bare.length) found.push(`unit ${r.id} names ${bare.join(', ')} outside backticks beside backticked paths: put every path in backticks`);
	}
	return found;
}

// The Units table's Id and Files cells, without requiring a Title column (checkPlan does not require Title).
function unitFileRows(text) {
	const table = unitsTable(text);
	if (table === null) return [];
	const idAt = table.head.findIndex((h) => h.startsWith('id'));
	const filesAt = table.head.findIndex((h) => h.startsWith('files'));
	if (idAt < 0 || filesAt < 0) return [];
	return table.rows.map((row) => ({
		id: (row[idAt] || '').replace(/[*_`]/g, '').trim(),
		files: row[filesAt] || '',
	})).filter((u) => u.id);
}

function gateRowsOfPlan(text) {
	return unitFileRows(text).map((u) => ({ id: u.id, files: fileMarks(u.files).map((f) => f.file) }));
}

// The Dual-Horizon block a plan carries when its files meet a horizon trigger (horizon-trigger.mjs reads the same seven on a
// diff). The plan only knows paths and "(new)" marks, so a new file counts as added and the rest as changed; the trigger that
// reads added lines (a public export) cannot fire from a plan.
const DUAL_HORIZON = /^#{2,3} Dual-Horizon\b/m;
const DIFF_SHADOW = /^#{2,3} Differential Shadow\b/m;
export function evaluateHorizon(text) {
	const list = unitFileRows(text);
	const seen = new Map();
	for (const u of list) for (const f of fileMarks(u.files)) seen.set(f.file, seen.get(f.file) || f.isNew);
	const files = [...seen].map(([file, isNew]) => ({ status: isNew ? 'A' : 'M', file, added: [] }));
	const triggers = triggersOf(files);
	const found = [];
	if (triggers.length > 0 && !sectionBody(text, DUAL_HORIZON)) found.push(`the plan meets the horizon trigger ${triggers.join(', ')} and has no "## Dual-Horizon" section with its impact written out`);
	// Weekly #1 O-0: a rewrite, a port or a *-core split owes the corpus its old and new code are compared on.
	if (triggers.includes('rewrite-or-port') && !sectionBody(text, DIFF_SHADOW)) found.push('the plan meets the rewrite-or-port trigger and has no "## Differential Shadow" section naming the corpus scripts/diff-shadow.mjs proves parity on');
	return { triggers, faults: found };
}

// F3.9: a section's text (Dual-Horizon, Differential Shadow), up to the next heading of its level or higher, read from the
// prose (a heading in a code block or a comment is no section); '' when the plan has none or the heading has nothing under it.
function sectionBody(text, heading) {
	const lines = proseOf(text).split('\n');
	const at = lines.findIndex((l) => heading.test(l));
	if (at < 0) return '';
	const level = /^#+/.exec(lines[at])[0].length;
	const body = [];
	for (const l of lines.slice(at + 1)) {
		if (new RegExp(`^#{1,${level}} `).test(l)) break;
		body.push(l);
	}
	return body.join('\n').trim();
}

// The plan's faults, its unit ids and each row's text by id. A missing column, or an empty Files, Runs, Category or
// Tests cell, is named by unit and column; the budget checks name the unit too.
function checkPlan(text, map, repoRoot = process.cwd()) {
	const table = unitsTable(text);
	if (table === null) return { faults: ['the plan has no ## Units table'], ids: new Set(), raw: new Map() };
	const at = {};
	const missing = [];
	for (const key of COLUMNS) {
		const i = table.head.findIndex((h) => h.startsWith(key.toLowerCase()));
		if (i < 0) missing.push(`the Units table has no ${key} column`);
		else at[key] = i;
	}
	if (missing.length) return { faults: missing, ids: new Set(), raw: new Map(), rowCount: 0 };
	const doneAt = table.head.findIndex((h) => h.startsWith('done'));
	const found = [];
	const ids = new Set();
	const raw = new Map();
	// F3.3: every row is kept, a repeated id too, so a check that counts or scans units never sees one row for two.
	const rawRows = [];
	table.rows.forEach((row, n) => {
		const id = (row[at.Id] || '').replace(/[*_`]/g, '').trim();
		if (!id) return;
		ids.add(id);
		raw.set(id, table.raws[n]);
		rawRows.push([id, table.raws[n]]);
		if ((row[at.Files] || '').trim() === '') found.push(`unit ${id} has an empty Files cell`);
		if ((row[at.Runs] || '').trim() === '') found.push(`unit ${id} has an empty Runs cell`);
		if (hasRetestLine(row[at.Tests] || '')) {
			for (const f of filesOf(row[at.Files] || '')) {
				if (!TEST_FOLDER.test(f.replace(/\\/g, '/'))) found.push(`unit ${id} is a retest unit (a Tests line starts "retest:") and its Files hold ${f}: a retest changes tests only, so list test files alone`);
			}
		}
		const prodFiles = filesOf(row[at.Files] || '').filter((f) => !TEST_FOLDER.test(String(f).replace(/\\/g, '/')));
		const stepRow = `${table.raws[n] || ''} ${doneAt >= 0 ? row[doneAt] || '' : ''}`;
		if (prodFiles.length > 8 && !/\bstepUp:\s*true\b/i.test(stepRow)) {
			found.push(`unit ${id} has ${prodFiles.length} prod files: set stepUp: true or split the unit, then run plan-check.mjs`);
		}
		// Raw cells are read whole, since a local map run and a split measure span a line break (F10, F11); each clause is read alone.
		const rawCells = [row[at.Tests] || '', doneAt >= 0 ? row[doneAt] || '' : ''];
		const measured = rawCells.flatMap(testLines).some((l) => LOCAL_MAP_CMD.test(l) || (WHOLE_MEASURE_LINE.test(l) && !validCiSource(l)))
			|| rawCells.some((c) => LOCAL_MAP_CMD.test(c) || (SPLIT_MEASURE.test(c) && !validCiSource(c.replace(/<br\s*\/?>/gi, ' '))));
		if (measured) {
			found.push(`unit ${id} measures the whole branch without naming CI or ci-measure.mjs as its source`);
		}
		found.push(...budgetFaults(id, row, at, map, specRules(text, id), repoRoot));
	});
	if (ids.size === 0) found.push('the Units table has no units');
	else {
		const graph = planGraph(text) || [];
		found.push(...graphFaults(text, graph), ...securityFaults(text, rawRows, graph), ...evaluateHorizon(text).faults);
	}
	// The plan must say whether the score gate fires, read from the repo's own graded pattern (null: the repo has none).
	// A graded pattern that cannot be read is a fault, not a pass, so the gate is never skipped in silence.
	try {
		found.push(...gatePlanFaults(text, gradedFrom(repoRoot)));
	} catch (e) {
		found.push(`the score gate lines cannot be checked: ${e.message}`);
	}
	found.push(...gateApprovalPlanFaults(text, gateRowsOfPlan(text)).faults);
	return { faults: found, ids, raw, rowCount: rawRows.length };
}

// The plan's repo root (its git top folder), or the plan's own folder outside a repo: never the folder the check runs from.
function repoRootOf(plan) {
	const dir = path.dirname(path.resolve(plan));
	const r = safeSpawn.gitRead(dir, ['rev-parse', '--show-toplevel'], { encoding: 'utf8' });
	return r.status === 0 ? r.stdout.trim() : dir;
}

// The gate lock files that hold graded writes (user/kit-hooks/why-rule.cjs reads the same three), or [] outside a repo.
function gateLockFiles(plan) {
	const dir = path.dirname(path.resolve(plan));
	const top = safeSpawn.gitRead(dir, ['rev-parse', '--show-toplevel'], { encoding: 'utf8' });
	const common = safeSpawn.gitRead(dir, ['rev-parse', '--git-common-dir'], { encoding: 'utf8' });
	if (top.status !== 0 || common.status !== 0) return { files: [], common: null };
	const commonDir = path.resolve(dir, common.stdout.trim());
	const root = top.stdout.trim();
	return { files: [path.join(root, '.kit', 'gate-lock.json'), path.join(root, '.kit', 'kit-gate-lock.json'), path.join(commonDir, 'kit-gate-lock.json')], common: commonDir };
}

// The lock this tool writes: {plan:'none'} with at most the branch. Another plan's lock, a started gate's (it carries a
// startedCommit) or a lock that cannot be read is a guard the tool does not own: it is never replaced or removed here.
function isPlainGateLock(held) {
	return held !== null && typeof held === 'object' && !Array.isArray(held) && held.plan === 'none' && Object.keys(held).every((k) => k === 'plan' || k === 'branch');
}

// The branch HEAD is on beside the plan, or null on a detached HEAD or outside a repo.
function branchOf(plan) {
	const head = safeSpawn.gitRead(path.dirname(path.resolve(plan)), ['symbolic-ref', '--quiet', '--short', 'HEAD'], { encoding: 'utf8' });
	return head.status === 0 && head.stdout.trim() ? head.stdout.trim() : null;
}

// A plain lock this build owns: one with no branch, or one for the branch HEAD is on. A plain lock another branch wrote in the
// shared git folder is that branch's guard, so it is neither removed nor overwritten here.
function isOwnGateLock(held, branch) {
	return isPlainGateLock(held) && (!Object.hasOwn(held, 'branch') || held.branch === branch);
}

// A gate lock that exists must read as a JSON object; anything else (bad JSON, an array, a folder, a read error) is a fault,
// so a plan is never checked clean beside a lock that cannot be read.
function gateLockFaults(plan) {
	const found = [];
	for (const file of gateLockFiles(plan).files) {
		let lock = null;
		try {
			if (!fs.lstatSync(file, { throwIfNoEntry: false })) continue;
			lock = JSON.parse(fs.readFileSync(file, 'utf8'));
		} catch {
			/* named below */
		}
		if (lock === null || typeof lock !== 'object' || Array.isArray(lock)) found.push(`the gate lock ${file} is corrupt or unreadable`);
	}
	return found;
}

// Writes {"plan":"none"} (and the branch, when HEAD is on one) as the common git folder's kit-gate-lock.json: the plan says
// no score gate runs, so graded files are held until the PR. An existing lock that is not a plan-none lock is left alone
// (another build's gate may have started), and said so. Returns the line to print; nothing is written outside a repo.
function writeGateLock(plan) {
	const { common } = gateLockFiles(plan);
	if (common === null) return 'no gate lock written: the plan is not in a git repo\n';
	const file = path.join(common, 'kit-gate-lock.json');
	const branch = branchOf(plan);
	const lock = { plan: 'none', ...(branch ? { branch } : {}) };
	if (fs.lstatSync(file, { throwIfNoEntry: false })) {
		let held = null;
		try {
			held = JSON.parse(fs.readFileSync(file, 'utf8'));
		} catch {
			/* a lock that cannot be read was a fault before this point */
		}
		if (!isPlainGateLock(held)) return `not locked: gate, ${file} is another lock\n`;
		if (!isOwnGateLock(held, branch)) return `not locked: gate, ${file} is the lock of branch ${held.branch}\n`;
	}
	fs.writeFileSync(file, `${JSON.stringify(lock, null, 2)}\n`);
	return `locked: gate in ${file}\n`;
}

// The testCategories map of the repo's kit.config.json: the plan's git top folder, or the plan's own folder outside a repo.
// No kit.config.json means no map, so every file counts as logic.
function mapOf(plan) {
	const file = path.join(repoRootOf(plan), 'kit.config.json');
	if (!fs.existsSync(file)) return {};
	try {
		return readMap(file);
	} catch (e) {
		if (e instanceof InputError) throw new Unreadable(e.message);
		throw e;
	}
}

// The lock file's locks (unit -> sha256). No file means none; a file that is not a JSON object is an error.
function readLocks(file) {
	let text;
	try {
		text = fs.readFileSync(file, 'utf8');
	} catch (e) {
		if (e.code === 'ENOENT') return {};
		throw new Unreadable(`cannot read ${file}: ${e.code || e.message}`);
	}
	let o = null;
	try {
		o = JSON.parse(text);
	} catch {
		/* named below */
	}
	if (o === null || typeof o !== 'object' || Array.isArray(o)) throw new Unreadable(`${file} is not a lock file (a JSON object of unit -> sha256)`);
	return o;
}

// The locks file's key for the plan's Rows line (K372): the sha256 of that line, written by --lock-rows.
const ROWS_KEY = 'rows';
const CLOSEOUT_TOOL = path.join(import.meta.dirname, 'closeout.mjs').replace(/\\/g, '/');

// A locked unit whose row text no longer hashes to its lock is a fault; a locked unit with no row is one too. A locked
// Rows line that no longer hashes to its lock is a fault too: a new find goes to the next patch, not into this build.
function lockFaults(locks, raw, rowsLine, lockedRows) {
	const units = Object.entries(locks).filter(([id]) => id !== ROWS_KEY).flatMap(([id, hex]) => {
		if (!raw.has(id)) return [`locked unit ${id} has no row in the Units table`];
		return sha(raw.get(id)) === hex ? [] : [`unit ${id}: the locked row changed since --lock`];
	});
	if (!Object.prototype.hasOwnProperty.call(locks, ROWS_KEY) || (rowsLine !== null && sha(rowsLine) === locks[ROWS_KEY])) return units;
	const restore = lockedRows === null
		? 'restore the locked Rows line from git (its <plan>.rows.txt is missing or does not match the lock)'
		: `restore this Rows line after deferring the new row: ${lockedRows}`;
	const locked = rowIdsOf(lockedRows);
	const added = lockedRows === null ? [] : rowIdsOf(rowsLine).filter((id) => !locked.includes(id));
	return [
		...units,
		`the Rows line changed after the build started: a new find goes to the next patch; ${restore}`,
		...added.map((id) => `the added row ${id} goes to the next patch: node ${CLOSEOUT_TOOL} defer "${id}"`),
	];
}

// For unit-check's count gate: one unit's row of a plan. Its Files paths, its Tests line count, and whether its row
// changed since its --lock. Throws an Error when the plan, its Units table or the unit's row cannot be read.
export function unitGate(plan, id) {
	const table = unitsTable(fs.readFileSync(plan, 'utf8'));
	if (table === null) throw new Error(`${plan} has no ## Units table`);
	const col = (key) => table.head.findIndex((h) => h.startsWith(key.toLowerCase()));
	if (col('Files') < 0 || col('Tests') < 0) throw new Error(`${plan}: the Units table has no Files or Tests column`);
	const i = table.rows.findIndex((r) => (r[col('Id')] || '').replace(/[*_`]/g, '').trim() === id);
	if (i < 0) throw new Error(`the Units table has no row for unit ${id}`);
	const cells = table.rows[i];
	const lines = (cells[col('Tests')] || '').split(/<br\s*\/?>/i).filter((l) => l.trim()).length;
	const locks = readLocks(`${plan}.locks.json`);
	const locked = Object.prototype.hasOwnProperty.call(locks, id);
	return { files: filesOf(cells[col('Files')] || ''), lines, locked, changed: locked && locks[id] !== sha(table.raws[i]) };
}

// For flow-check's start: the plan's faults and its lock faults, as the check prints them. An unreadable plan or lock
// file throws (a plain Error, or Unreadable's message) for the caller to name.
export function planFaults(plan) {
	const text = fs.readFileSync(plan, 'utf8');
	const p = checkPlan(text, mapOf(plan), repoRootOf(plan));
	const locks = readLocks(`${plan}.locks.json`);
	return [...p.faults, ...lockFaults(locks, p.raw, rowsLineOf(text), lockedRowsOf(plan, locks))];
}

// The role line of a hand-back: the first non-blank line after the last RECORD: line, as handoff.mjs reads it.
function roleLineOf(text) {
	const lines = text.split(/\r?\n/);
	let at = -1;
	lines.forEach((l, i) => {
		if (l.trim() === 'RECORD:') at = i;
	});
	if (at < 0) return null;
	const first = lines.slice(at + 1).find((l) => l.trim() !== '');
	try {
		const o = JSON.parse(first);
		return o !== null && typeof o === 'object' && !Array.isArray(o) ? o : null;
	} catch {
		return null;
	}
}

// Every .jsonl record in the folder: its faults, its warnings and how many it read. An unreadable folder or file throws.
function checkRecords(dir, ids) {
	let names;
	try {
		names = fs.readdirSync(dir, { withFileTypes: true }).filter((e) => e.isFile() && e.name.endsWith('.jsonl')).map((e) => e.name).sort();
	} catch (e) {
		throw new Unreadable(`cannot read --records folder ${dir}: ${e.code || e.message}`);
	}
	const found = [];
	const warnings = [];
	const builders = [];
	const testers = new Set();
	for (const name of names) {
		let text;
		try {
			text = fs.readFileSync(path.join(dir, name), 'utf8');
		} catch (e) {
			throw new Unreadable(`cannot read record ${name}: ${e.code || e.message}`);
		}
		const r = check(text);
		if (!r.ok) {
			found.push(`record ${name} is not a valid hand-back: ${r.errors.join('; ')}`);
			continue;
		}
		const role = roleLineOf(text);
		if (role && Object.hasOwn(role, 'escapedFindings') && role.escapedFindings !== undefined) {
			const ef = role.escapedFindings;
			const validZero = typeof ef === 'number' && Number.isInteger(ef) && ef === 0;
			if (!validZero) {
				const badVal = typeof ef !== 'number' || !Number.isInteger(ef) || ef < 0;
				found.push(badVal
					? `HOLD V2.1: record ${name} has invalid escapedFindings (${JSON.stringify(ef)}): run plan-check.mjs --records`
					: `HOLD V2.1: record ${name} has escaped findings: run plan-check.mjs --records`);
			}
		}
		const raw = role.unit;
		if (raw === undefined || raw === null) {
			warnings.push(`record without unit: ${name}`);
			continue;
		}
		if (typeof raw !== 'string') {
			found.push(`record ${name} has a unit that is not text`);
			continue;
		}
		const unit = raw.trim();
		if (unit === '') {
			warnings.push(`record without unit: ${name}`);
			continue;
		}
		if (!ids.has(unit)) found.push(`record ${name} names unit ${unit}, which the plan does not hold`);
		else if (role.role === 'builder') builders.push({ name, unit });
		else if (role.role === 'tester') testers.add(unit);
	}
	for (const b of builders) {
		if (!testers.has(b.unit)) found.push(`unit ${b.unit} has a builder record (${b.name}) but no tester record`);
	}
	return { found, warnings, read: names.length };
}

// --list <tracking list>: the faults of the list rows the plan's Rows line names. A row repeats a closed idea when its
// title equals a title in the repo's docs/evals/rejected-ideas.jsonl under another id. An unreadable list or ledger, or
// a line that is no JSON object, throws Unreadable: a list that cannot be read in full must not look clean.
function listFaults(plan, listFile, rowsLine) {
	const read = (file, what) => {
		try {
			return fs.readFileSync(file, 'utf8');
		} catch (e) {
			throw new Unreadable(`cannot read ${what} ${file}: ${e.code || e.message}`);
		}
	};
	const ledgerFile = path.join(repoRootOf(plan), 'docs', 'evals', 'rejected-ideas.jsonl');
	const listText = read(listFile, '--list file');
	const ledgerText = read(ledgerFile, 'the rejection ledger');
	const rowIds = new Set(rowIdsOf(rowsLine));
	const found = [];
	try {
		listText.split(/\r?\n/).forEach((line, i) => {
			if (line.trim() === '') return;
			let row = null;
			try {
				row = JSON.parse(line);
			} catch { /* named below */ }
			if (row === null || typeof row !== 'object' || Array.isArray(row)) throw new Error(`${listFile} line ${i + 1}: not a JSON object`);
			if (!rowIds.has(String(row.id)) || typeof row.title !== 'string') return;
			const hit = checkRejectedIdeas([row.title], ledgerText)[0];
			// The ledger's own source row has the ledger row's id, so it never counts against itself.
			if (hit && hit.id !== row.id) found.push(`row ${row.id} repeats a closed idea: the ledger row ${hit.id} has the same title`);
		});
	} catch (e) {
		throw new Unreadable(e.message);
	}
	return found;
}

// K403, report-only: the last commit the recall scores name, and the planned files in the skills, hooks and tools that the
// graded set does not cover, so the owner sees what no scored run has measured. Never a fault. null when the repo has no
// graded pattern or no score file, or the file names no commit. Reads the score file only.
function scoredNotice(plan, text) {
	const root = repoRootOf(plan);
	let graded = null;
	let scores = '';
	try {
		graded = gradedFrom(root);
		scores = fs.readFileSync(path.join(root, 'docs', 'evals', 'results', 'recall-scores.md'), 'utf8');
	} catch {
		return null;
	}
	const shas = [...scores.matchAll(/^Candidate: .*?\b((?=[0-9a-f]*\d)[0-9a-f]{7,40})\b/gm)].map((m) => m[1]);
	if (graded === null || shas.length === 0) return null;
	const outside = [...new Set(extractUnitRows(text).flatMap((u) => u.files))]
		.filter((f) => /^(user\/skills|user\/kit-hooks|user\/kit-tools|project\/\.claude)\//.test(f) && !isGradedFile(f, graded));
	return `notice: last scored commit ${shas[shas.length - 1]}; ${outside.length} planned file(s) in user/skills, user/kit-hooks, user/kit-tools or project/.claude lie outside the graded set${outside.length ? `: ${outside.join(', ')}` : ''}`;
}

// L1: how the lead dispatches the plan's units, read from the Units table alone (never from the plan's prose). A unit that
// runs alone or names no file is no worker. The rest sit in waves by their "after" chains; the swarm is as wide as the widest
// wave, capped at SWARM_WORKERS, and a plan with a graph fault or no unit pair that can run at once is serial.
const SWARM_WORKERS = 4;
const HARD_CAP = 8;
export function dispatchSummary(text) {
	const serial = (maxWaveWidth = 0, readyWaveWidth = 0) => ({ mode: 'DIRECT_SERIAL', workers: 1, hardCap: HARD_CAP, isolation: 'none', maxWaveWidth, readyWaveWidth, line: 'DISPATCH_MODE: DIRECT_SERIAL' });
	// A repeated id, a Runs cell that is no way to run or a mixed Files cell is a graph fault too: the plan runs serial.
	const all = planGraph(text);
	if (!all || all.length === 0 || graphFaults(text, all).length > 0) return serial();
	const kept = all.filter((u) => u.runs !== 'alone' && u.files.size > 0);
	// A wave is the depth of a unit's "after" chain over the whole graph (F3.9: a unit that runs alone is a step of the chain,
	// so a unit after it waits a wave), counted over the kept units only; a cycle is a graph fault, so the walk ends.
	const byId = new Map(all.map((u) => [u.id.toUpperCase(), u]));
	const memo = new Map();
	const depth = (u) => {
		const key = u.id.toUpperCase();
		if (memo.has(key)) return memo.get(key);
		const before = u.after.map((a) => byId.get(a)).filter(Boolean);
		const d = before.length ? 1 + Math.max(...before.map(depth)) : 0;
		memo.set(key, d);
		return d;
	};
	const widths = [];
	for (const u of kept) widths[depth(u)] = (widths[depth(u)] || 0) + 1;
	// A wave can hold only units that are no workers (alone units), so it is a hole in widths: read as 0.
	const maxWaveWidth = widths.length ? Math.max(...Array.from(widths, (w) => w || 0)) : 0;
	const readyWaveWidth = widths[0] || 0;
	if (maxWaveWidth < 2) return serial(maxWaveWidth, readyWaveWidth);
	const workers = Math.min(SWARM_WORKERS, maxWaveWidth);
	return { mode: 'PARALLEL_SWARM', workers, hardCap: HARD_CAP, isolation: 'worktree', maxWaveWidth, readyWaveWidth, line: `DISPATCH_MODE: PARALLEL_SWARM (workers=${workers}, hardCap=${HARD_CAP}, isolation=worktree)` };
}

// The models the repo's kit.config.json says are active: models.measured, a list of model ids. A file that cannot be read, or
// one with no models.measured list, returns null, so the caller can refuse the flag that depends on it. F3.2: a checkout with
// the file deleted is read from HEAD, so deleting it is no way round the family count; only a repo with no file in its working
// tree or at HEAD has no active models.
function activeModels(root) {
	const file = path.join(root, 'kit.config.json');
	let text = null;
	try {
		const st = fs.lstatSync(file);
		if (st.isSymbolicLink() || !st.isFile()) return null;
		text = fs.readFileSync(file, 'utf8');
	} catch (e) {
		if (e.code !== 'ENOENT') return null;
		const shown = safeSpawn.gitRead(root, ['show', 'HEAD:kit.config.json'], { encoding: 'utf8' });
		if (shown.status !== 0) return [];
		text = shown.stdout;
	}
	try {
		const measured = JSON.parse(text)?.models?.measured;
		return Array.isArray(measured) ? measured.filter((m) => typeof m === 'string') : null;
	} catch {
		return null;
	}
}

const PLAN_LOCK = 'kit-plan-lock.json';
const PREFLIGHT_LOCK = 'kit-preflight-lock.json';
const BASELINE_CACHE = 'kit-baseline-head.json';
const FAMILIES_FULL = 3;
// The plan text's sha256 with line endings folded to LF, so a plan checked out with CRLF hashes as it did when it was locked.
const planSha = (text) => sha(text.replace(/\r\n/g, '\n'));

// A JSON file as an object, or the reason it cannot be read ("missing" for no file).
function readJsonObject(file) {
	let text;
	try {
		// A receipt that is a link or a folder is never read through: the check trusts only a plain file in the git folder.
		const st = fs.lstatSync(file);
		if (st.isSymbolicLink() || !st.isFile()) return { why: 'a link or not a plain file' };
		text = fs.readFileSync(file, 'utf8');
	} catch (e) {
		return { why: e.code === 'ENOENT' ? 'missing' : `unreadable (${e.code || e.message})` };
	}
	try {
		const o = JSON.parse(text);
		return o !== null && typeof o === 'object' && !Array.isArray(o) ? { doc: o } : { why: 'not a JSON object' };
	} catch {
		return { why: 'not valid JSON' };
	}
}

// SPOF-05: on a repo that measures FAMILIES_FULL or more families, a real outage of senior families would deadlock every
// degraded lock. It is lifted only while the rollback latch <common>/spof05-degraded-seats-rollback.json is off (absent or
// { active: false }; a link or a folder fails closed), by a kit-outage-receipt/v1 in <common>/kit-outage-receipt.json that
// verifies under the red-run key for this repo and this plan, against the live pool in <common>/kit-live-pool.json, with at
// least two live senior models on the Ladder and fewer than FAMILIES_FULL senior families live. Returns null when it stands,
// else why not (approve.mjs outageFaults reads the same files).
function outageFaults(plan, text, root) {
	const { common } = gateLockFiles(plan);
	if (common === null) return { why: 'the plan is not in a git repo', livePool: null };
	const latchFile = path.join(common, 'spof05-degraded-seats-rollback.json');
	const held = fs.lstatSync(latchFile, { throwIfNoEntry: false });
	if (held) {
		if (held.isSymbolicLink() || !held.isFile()) return { why: `${latchFile} is a link or not a plain file`, livePool: null };
		if (held.size > 4096) return { why: 'the spof05 degraded-seats rollback latch is active', livePool: null };
		let latch = null;
		try {
			const buf = fs.readFileSync(latchFile);
			if (buf.every((b) => (b >= 0x20 && b <= 0x7e) || b === 0x09 || b === 0x0a || b === 0x0d)) {
				const doc = JSON.parse(buf.toString('ascii'));
				if (doc && typeof doc === 'object' && !Array.isArray(doc)) latch = doc;
			}
		} catch { latch = null; }
		if (!latch || latch.active !== false) return { why: 'the spof05 degraded-seats rollback latch is active', livePool: null };
	}
	const receipt = readJsonObject(path.join(common, 'kit-outage-receipt.json'));
	if (receipt.why) return { why: `kit-outage-receipt.json is ${receipt.why}`, livePool: null };
	const poolDoc = readJsonObject(path.join(common, 'kit-live-pool.json'));
	if (poolDoc.why) return { why: `kit-live-pool.json is ${poolDoc.why}`, livePool: null };
	const livePool = Array.isArray(poolDoc.doc.providers) ? resolvePool(poolDoc.doc) : poolDoc.doc;
	const key = readRedRunKey([root, path.dirname(path.resolve(plan))]);
	if (key === null) return { why: 'no red-run key is installed for this repo', livePool: null };
	const v = verifyOutageReceipt(receipt.doc, { key, repoRoot: root, planSha256: planSha(text), livePool });
	if (!v.ok) return { why: `the receipt does not verify (${v.errors.join('; ')})`, livePool: null };
	const ladder = seniorLadderOf(livePool);
	if (ladder.level === 'refuse') return { why: `under two live senior models (${ladder.seniorCount} live), so no Ladder step seats a plan`, livePool: null };
	if (ladder.seniorFamilies.length >= FAMILIES_FULL) return { why: `${ladder.seniorFamilies.length} senior families are live, so full deliberation is available`, livePool: null };
	return { why: null, livePool };
}

// --lock-rows beside a plan of two or more units needs the plan lock of this very plan (two families, a deliberator of a
// third, no open escalation), whose base is still in HEAD's history. A one-unit plan is a Quick or Small fixture and needs
// none. --degraded-deliberation is allowed only while fewer than three model families are active, and a degraded plan lock
// is taken only with it. Returns the faults and the notice to print once the rows are locked.
function planLockFaults(plan, text, unitCount, degradedFlag) {
	const found = [];
	let notice = null;
	let livePool = null;
	const root = repoRootOf(plan);
	const models = activeModels(root);
	const pool = models === null ? null : resolvePool({ providers: [{ models }] });
	if (degradedFlag) {
		if (pool === null) found.push(`--degraded-deliberation is refused: ${path.join(root, 'kit.config.json')} cannot be read, so the active model families are unknown`);
		else if (pool.activeFamilies.length >= FAMILIES_FULL) {
			const out = outageFaults(plan, text, root);
			if (out.why !== null) found.push(`--degraded-deliberation is refused: ${pool.activeFamilies.length} model families are active (${pool.activeFamilies.join(', ')}), so full deliberation is available unless a verified kit-outage-receipt/v1 says otherwise: ${out.why}`);
			else livePool = out.livePool;
		} else notice = pool.singleFamilyNotice;
	}
	// Intake #196 Inc 0: zero size exemptions from <5s forward-walk (runs even when unitCount < 2).
	found.push(...forwardWalkFaults(root, null));
	if (unitCount < 2) return { found, notice };
	const { common } = gateLockFiles(plan);
	if (common === null) return { found: [...found, `the plan has ${unitCount} units and needs ${PLAN_LOCK}, but it is not in a git repo`], notice };
	const file = path.join(common, PLAN_LOCK);
	const got = readJsonObject(file);
	if (got.why) return { found: [...found, `the plan has ${unitCount} units and needs a valid ${PLAN_LOCK} (${got.why}): run plan-check.mjs --preflight`], notice };
	const verdict = validatePlanLockReceipt(got.doc, livePool ? { livePool } : undefined);
	for (const e of verdict.errors) found.push(`${PLAN_LOCK}: ${e}`);
	if (verdict.ok) {
		if (got.doc.planSha256 !== planSha(text)) found.push(`${PLAN_LOCK} is the lock of another plan: its planSha256 is not this plan's`);
		if (!shaIsAncestor(root, got.doc.baseSha)) found.push(`${PLAN_LOCK}: baseSha is no ancestor of HEAD`);
		if (got.doc.degradedDeliberation === true && !degradedFlag) found.push(`${PLAN_LOCK} is a degraded deliberation: run --lock-rows with --degraded-deliberation, which is allowed only below ${FAMILIES_FULL} active model families`);
		if (got.doc.degradedDeliberation === true && degradedFlag && notice === null) notice = got.doc.singleFamilyNotice;
	}
	return { found, notice };
}

// A path read at a commit, or null when the commit has no such file.
function showAt(root, base, file) {
	const r = safeSpawn.gitRead(root, ['show', `${base}:${file}`], { encoding: 'utf8', maxBuffer: 1 << 26 });
	return r.status === 0 ? r.stdout : null;
}

// The files a test source names in import, dynamic import and require, resolved against the test's folder, lower case.
function importedFiles(testFile, source) {
	const dir = path.posix.dirname(testFile);
	const specs = [...source.matchAll(/(?:\bfrom\s+|\bimport\s*\(\s*|\brequire\s*\(\s*|\bimport\s+)(['"])(\.{1,2}\/[^'"]+)\1/g)].map((m) => m[2]);
	return specs.map((s) => path.posix.normalize(path.posix.join(dir, s)).toLowerCase());
}

// A test pins a file when it is the file's own test: the stems match, or one is the other plus a "-" suffix ("plan-check" and
// "plan-check-lock"). A shared helper a dozen tests import is no pin, or every plan that edits it would clash with them all.
function pinnedBy(testFile, file) {
	const tStem = path.posix.basename(testFile).replace(/\.test\.mjs$/, '').toLowerCase();
	const fStem = path.posix.basename(file).replace(/\.(mjs|cjs|js|json|sh|yml|yaml)$/, '').toLowerCase();
	return tStem === fStem || (fStem.length >= 4 && tStem.startsWith(`${fStem}-`)) || (tStem.length >= 4 && fStem.startsWith(`${tStem}-`));
}

// The pairs of units that may run at once: neither runs alone and neither comes after the other, directly or through others.
function concurrentPairs(list) {
	const byId = new Map(list.map((u) => [u.id.toUpperCase(), u]));
	const reach = (id, seen = new Set()) => {
		for (const a of (byId.get(id) || { after: [] }).after) if (!seen.has(a)) { seen.add(a); reach(a, seen); }
		return seen;
	};
	const pairs = [];
	for (let i = 0; i < list.length; i++) {
		for (let j = i + 1; j < list.length; j++) {
			const [a, b] = [list[i], list[j]];
			if (a.runs === 'alone' || b.runs === 'alone') continue;
			if (reach(a.id.toUpperCase()).has(b.id.toUpperCase()) || reach(b.id.toUpperCase()).has(a.id.toUpperCase())) continue;
			pairs.push([a, b]);
		}
	}
	return pairs;
}

// --preflight: the checks a batch makes before any unit starts, against the commit it will build on. Returns the faults and
// the baseline cache it read (for the lock).
function preflightFaults(plan, text, base) {
	const root = repoRootOf(plan);
	const found = [];
	const graph = planGraph(text);
	if (graph === null || graph.length === 0) return { found: ['the plan has no units to check'], baseline: null };
	found.push(...graphFaults(text, graph));
	// F3.3: every row's files are checked, a repeated id's too; the lookup by id holds the files of all its rows.
	const rowMarks = unitFileRows(text).map((u) => [u.id, fileMarks(u.files)]);
	const marks = new Map();
	for (const [id, files] of rowMarks) marks.set(id, [...(marks.get(id) || []), ...files]);
	for (const [id, files] of rowMarks) {
		for (const f of files) {
			if (f.file.endsWith('/')) continue;
			const there = safeSpawn.gitRead(root, ['cat-file', '-e', `${base}:${f.file}`], { encoding: 'utf8' }).status === 0;
			if (f.isNew && there) found.push(`unit ${id} creates ${f.file}, which already exists at ${base.slice(0, 12)}`);
			if (!f.isNew && !there) found.push(`unit ${id} edits ${f.file}, which is not at ${base.slice(0, 12)}: mark it (new) or fix the path`);
		}
	}
	// A test one unit edits that imports a file another unit edits, when the two may run at once, meets that unit's work.
	const norm = (p) => p.toLowerCase();
	for (const [a, b] of concurrentPairs(graph)) {
		for (const [tester, other] of [[a, b], [b, a]]) {
			for (const t of marks.get(tester.id) || []) {
				if (t.isNew || !TEST_FOLDER.test(t.file)) continue;
				const source = showAt(root, base, t.file);
				if (source === null) continue;
				const edited = (marks.get(other.id) || []).map((f) => f.file);
				const hit = importedFiles(t.file, source).map((i) => edited.find((e) => (e.endsWith('/') ? i.startsWith(norm(e)) : norm(e) === i && pinnedBy(t.file, e)))).find(Boolean);
				if (hit) found.push(`${tester.id} edits ${t.file}, which imports ${hit} that ${other.id} edits, and the two may run at once: order them (after) or run one alone`);
			}
		}
	}
	const { common } = gateLockFiles(plan);
	let baseline = null;
	if (common === null) found.push('the baseline cache cannot be found: the plan is not in a git repo');
	else {
		const got = readJsonObject(path.join(common, BASELINE_CACHE));
		if (got.why) found.push(`the baseline cache ${BASELINE_CACHE} is ${got.why}: run the baseline at ${base.slice(0, 12)} first`);
		else {
			// The cache has no plan: it is read through the receipt contract with a stand-in plan sha, which is never compared.
			const verdict = validatePreflightReceipt({ planSha256: '0'.repeat(64), ...got.doc }, { cwd: root });
			for (const e of verdict.errors) found.push(`the baseline cache ${BASELINE_CACHE}: ${e}`);
			if (verdict.ok && got.doc.baseSha !== base) found.push(`the baseline cache ${BASELINE_CACHE} is for ${String(got.doc.baseSha).slice(0, 12)}, not ${base.slice(0, 12)}`);
			if (verdict.ok && got.doc.baseSha === base) baseline = got.doc;
		}
	}
	return { found, baseline, common };
}

const RELEASE_CHECKS = 'kit-release-checks.jsonl';
const HOTFIX_MAX_FILES = 5;
const ROUND_ZERO = ['scripts', 'round-zero.mjs'];
const FORWARD_WALK = ['scripts', 'forward-walk.mjs'];
const FORWARD_WALK_MS = 5000;
const ROUND_ZERO_MS = 120000;
const BOARD_MS = 20000;

// Intake #196 Inc 0: <5s all-size forward-walk (zero size exemptions; runs on hotfix escapes too, shadow-mode during 10-run soak).
function forwardWalkFaults(root, base) {
	if (!root) return [];
	const script = path.join(root, ...FORWARD_WALK);
	if (!fs.existsSync(script)) return [];
	const args = [script, '--root', root, '--mode', 'shadow'];
	if (base && /^[0-9a-f]{40}$/i.test(base)) args.push('--base', base);
	const r = spawnSync(process.execPath, args, { cwd: root, encoding: 'utf8', timeout: FORWARD_WALK_MS, windowsHide: true, maxBuffer: 1 << 22 });
	if (r.status === 0) return [];
	const first = String(r.stderr || r.stdout || '').split('\n').find(Boolean) || (r.error ? r.error.message : `exit ${r.status}`);
	return [`forward-walk (${FORWARD_WALK.join('/')}) failed: ${first.slice(0, 180)}`];
}

// R2 P1 (v2.4.2) portable C7. A release from 2.4.2 on has one signed row in kit-release-checks.jsonl, written by
// release-check.mjs: { at, tag, sha, ciRunId, carvedOut, wouldBlock, full, hmac }, HMAC-SHA256 over the first seven
// fields (fixed order) with the key in <commonDir>/kit-guard/hmac.key. This reader holds the same rules as state.mjs and
// fails closed: a bad HMAC, a line over 400 bytes or not plain ASCII, a log or key with more than one name or a link,
// or a row whose run is not a green release-tag-install.yml run on the tag's commit. The version floor is a code
// constant: no env override, no latch.
export const C7_WORKFLOW_PATH = '.github/workflows/release-tag-install.yml';
const C7_FIELDS = ['at', 'tag', 'sha', 'ciRunId', 'carvedOut', 'wouldBlock', 'full'];
const C7_ROW_MAX = 400;
export const c7Required = (version) => {
	const p = /^(\d+)\.(\d+)\.(\d+)$/.exec(String(version));
	return p !== null && (Number(p[1]) > 2 || (Number(p[1]) === 2 && (Number(p[2]) > 4 || (Number(p[2]) === 4 && Number(p[3]) >= 2))));
};

// The HMAC key's bytes, or null (fail closed): a plain file with one name under a plain folder, 0600 off Windows.
function c7Key(common) {
	try {
		const folder = fs.lstatSync(path.join(common, 'kit-guard'));
		if (folder.isSymbolicLink() || !folder.isDirectory()) return null;
		const keyFile = path.join(common, 'kit-guard', 'hmac.key');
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

// True when the row is exactly the eight fields, well formed, and its HMAC matches.
function c7RowSigned(r, key) {
	const keys = Object.keys(r);
	if (keys.length !== C7_FIELDS.length + 1 || !C7_FIELDS.every((k) => Object.hasOwn(r, k)) || typeof r.hmac !== 'string' || !/^[0-9a-f]{64}$/.test(r.hmac)) return false;
	if (typeof r.at !== 'string' || !/^v\d+\.\d+\.\d+$/.test(String(r.tag)) || !/^[0-9a-f]{40}$/.test(String(r.sha)) || !/^\d{1,15}$/.test(String(r.ciRunId))) return false;
	if ((r.carvedOut !== null && typeof r.carvedOut !== 'string') || typeof r.wouldBlock !== 'boolean' || typeof r.full !== 'boolean') return false;
	const body = {};
	for (const k of C7_FIELDS) body[k] = r[k];
	return crypto.timingSafeEqual(crypto.createHmac('sha256', key).update(JSON.stringify(body)).digest(), Buffer.from(r.hmac, 'hex'));
}

// The log of the git folder `common`, read only as a plain file with one name: { text } or { why }.
function c7ReadLog(common) {
	if (common === null) return { text: '' };
	const file = path.join(common, RELEASE_CHECKS);
	let st;
	try { st = fs.lstatSync(file); } catch (e) { return e && e.code === 'ENOENT' ? { text: '' } : { why: `${RELEASE_CHECKS} cannot be read` }; }
	if (st.isSymbolicLink() || !st.isFile() || st.nlink !== 1) return { why: `${RELEASE_CHECKS} is a link, not a plain file, or has more than one name` };
	try { return { text: fs.readFileSync(file, 'utf8') }; } catch { return { why: `${RELEASE_CHECKS} cannot be read` }; }
}

// The signed row of `version` and the first fault, over the whole log: every line is held to the rules, not only the one
// asked for, so a bad line anywhere stops the reader. Returns { row } or { why }.
function c7SignedRow(text, version, common) {
	let key;
	let found = null;
	for (const raw of String(text).split('\n')) {
		if (!raw.trim()) continue;
		const line = raw.endsWith('\r') ? raw.slice(0, -1) : raw;
		if (Buffer.byteLength(line) > C7_ROW_MAX || /[^\x20-\x7e]/.test(line)) return { why: `${RELEASE_CHECKS} has a line over ${C7_ROW_MAX} bytes or not plain ASCII` };
		let r = null;
		try { r = JSON.parse(line); } catch { /* refused below */ }
		if (r === null || typeof r !== 'object' || Array.isArray(r)) return { why: `${RELEASE_CHECKS} has a line that is not a row` };
		if (!Object.hasOwn(r, 'hmac')) continue;
		if (key === undefined) key = common === null ? null : c7Key(common);
		if (!key) return { why: `${RELEASE_CHECKS} holds a signed row, but ${'kit-guard/hmac.key'} is missing or not a plain 0600 file` };
		if (!c7RowSigned(r, key)) return { why: `${RELEASE_CHECKS} has a row with a bad HMAC or the wrong fields` };
		if (r.tag === `v${version}` && r.full === true && r.carvedOut === null && r.wouldBlock === false) found = r;
	}
	// missing: the whole log passed every rule and simply holds no row for this version (never set on tampering).
	return found === null ? { why: `${RELEASE_CHECKS} has no signed complete release check row for v${version}: run the release check first`, missing: true } : { row: found };
}

// R1 P1-1: with no signed row, the post-tag run on the tag's commit is read from GitHub, so a failed tag install still
// reaches the hotfix lane (release-check never writes a row for it). Only the newest completed run of the workflow on
// that commit counts, and only when its path and head_sha are the expected ones. GitHub's run, not the row's HMAC, is the
// authority here. { failed, why } or null when no such run ended in failure.
function c7NoRowRun(root, commit, held, mocked) {
	let runs;
	if (mocked) runs = held && Array.isArray(held.ciRuns) ? held.ciRuns : null;
	else {
		const slug = originSlug(root);
		if (slug === null) return null;
		const r = safeSpawn.tool('gh', ['api', `repos/${slug}/actions/workflows/release-tag-install.yml/runs?head_sha=${commit}&event=push&status=completed&per_page=30`], { encoding: 'utf8' });
		try { runs = r.status === 0 ? JSON.parse(r.stdout).workflow_runs : null; } catch { runs = null; }
	}
	if (!Array.isArray(runs)) return null;
	const good = runs.filter((x) => x && typeof x === 'object' && x.path === C7_WORKFLOW_PATH && x.head_sha === commit && x.status === 'completed' && (!x.event || x.event === 'push') && /^\d{1,15}$/.test(String(x.id)));
	if (!good.length) return null;
	const newest = good.reduce((a, b) => (Number(b.id) > Number(a.id) ? b : a));
	return newest.conclusion !== 'success' ? { failed: true, why: `post-tag C7 failed: run ${newest.id} of release-tag-install.yml ended ${String(newest.conclusion).slice(0, 20)} (no signed row was written)` } : null;
}

// The run a signed row names must be a green run of release-tag-install.yml on the tag's commit: { ok } or { why, failed }.
// `held` is the --gh-mock entry of the tag, whose ciRun is the run as `gh api repos/<slug>/actions/runs/<id>` returns it.
function c7RunFault(root, row, commit, held, mocked) {
	let run;
	if (mocked) run = held && typeof held.ciRun === 'object' ? held.ciRun : null;
	else {
		const slug = originSlug(root);
		if (slug === null) return { why: 'origin is no GitHub repository, so the tag-install run cannot be read' };
		const r = safeSpawn.tool('gh', ['api', `repos/${slug}/actions/runs/${row.ciRunId}`], { encoding: 'utf8' });
		try { run = r.status === 0 ? JSON.parse(r.stdout) : null; } catch { run = null; }
	}
	if (run === null || typeof run !== 'object' || Array.isArray(run)) return { why: `run ${row.ciRunId} could not be read from GitHub` };
	if (String(run.id) !== row.ciRunId) return { why: `run ${row.ciRunId} is not the run GitHub returned (${String(run.id).slice(0, 20)})` };
	if (run.path !== C7_WORKFLOW_PATH) return { why: `run ${row.ciRunId} is not a run of release-tag-install.yml` };
	if (run.head_sha !== row.sha || (commit !== null && run.head_sha !== commit)) return { why: `run ${row.ciRunId} did not run on the tag's commit` };
	if (run.status !== 'completed') return { why: `run ${row.ciRunId} of release-tag-install.yml is not finished` };
	if (run.conclusion !== 'success') return { why: `post-tag C7 failed: run ${row.ciRunId} of release-tag-install.yml ended ${String(run.conclusion).slice(0, 20)}`, failed: true };
	return { ok: true };
}

const GITHUB_ORIGIN = /^(?:https:\/\/(?:[^@/]+@)?|git@|ssh:\/\/git@)github\.com[:/]([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+?)(?:\.git)?\/?$/;
// owner/name of origin when it is a GitHub repository, else null.
function originSlug(root) {
	const origin = safeSpawn.gitRead(root, ['remote', 'get-url', 'origin'], { encoding: 'utf8' });
	const m = origin.status === 0 ? GITHUB_ORIGIN.exec(origin.stdout.trim()) : null;
	return m === null ? null : m[1];
}

// The GitHub release of a tag: { published, draft, mergeCommitSha } or { why }. With --gh-mock the answers come from that
// file, keyed by tag; without it gh reads the release and the merged pull request that holds the tag's commit.
function githubRelease(root, tag, commit, mockFile) {
	if (mockFile !== null) {
		const got = readJsonObject(mockFile);
		if (got.why) return { why: `the --gh-mock file is ${got.why}` };
		const held = got.doc[tag];
		return held && typeof held === 'object' ? held : { why: `the --gh-mock file has no release ${tag}` };
	}
	const origin = safeSpawn.gitRead(root, ['remote', 'get-url', 'origin'], { encoding: 'utf8' });
	const slug = origin.status === 0 ? GITHUB_ORIGIN.exec(origin.stdout.trim()) : null;
	if (slug === null) return { why: `origin is no GitHub repository, so the release ${tag} cannot be read` };
	const ask = (args) => {
		const r = safeSpawn.tool('gh', args, { encoding: 'utf8' });
		if (r.status !== 0) return null;
		try { return JSON.parse(r.stdout); } catch { return null; }
	};
	const release = ask(['release', 'view', tag, '-R', slug[1], '--json', 'isDraft,publishedAt']);
	if (release === null) return { why: `gh cannot read the GitHub release ${tag}` };
	const pulls = commit === null ? null : ask(['api', `repos/${slug[1]}/commits/${commit}/pulls`]);
	const merged = Array.isArray(pulls) ? pulls.find((p) => p && p.merged_at && p.merge_commit_sha) : null;
	return { published: Boolean(release.publishedAt), draft: release.isDraft, mergeCommitSha: merged ? merged.merge_commit_sha : '' };
}

// The last release, whole: the tag, the complete release check row, the published GitHub release whose merge commit holds
// the tag's tree, and each deferred sweep row of its build record decided in the plan. Every fault names the version.
function priorReleaseFaults(args, text, root, base, common) {
	const version = args.priorVersion;
	const tag = `v${version}`;
	const found = [];
	const revParse = (spec) => {
		const r = safeSpawn.gitRead(root, ['rev-parse', '--verify', '--quiet', spec], { encoding: 'utf8' });
		return r.status === 0 ? r.stdout.trim() : null;
	};
	const commit = revParse(`refs/tags/${tag}^{commit}`);
	if (commit === null) found.push(`there is no tag ${tag}`);
	const release = githubRelease(root, tag, commit, args.ghMock);
	let c7Failed = false;
	if (c7Required(version)) {
		// R2 P1: a signed row bound to a green release-tag-install.yml run on the tag's commit; no unsigned row counts.
		const log = c7ReadLog(common);
		const got = log.why ? { why: log.why } : c7SignedRow(log.text, version, common);
		if (got.why) {
			// Only a clean log with no row for the tag reads GitHub; tampering (bad HMAC, link, nlink, size, non-ASCII) never does.
			const failedRun = got.missing === true && commit !== null ? c7NoRowRun(root, commit, release, args.ghMock !== null) : null;
			if (failedRun) { found.push(failedRun.why); c7Failed = true; } else found.push(got.why);
		} else if (commit !== null && got.row.sha !== commit) found.push(`the signed row of ${tag} holds ${got.row.sha.slice(0, 12)}, not the tag's commit ${commit.slice(0, 12)}`);
		else {
			const run = c7RunFault(root, got.row, commit, release, args.ghMock !== null);
			if (!run.ok) found.push(run.why);
			c7Failed = run.failed === true;
		}
	} else {
		let rows = '';
		if (common !== null) {
			const file = path.join(common, RELEASE_CHECKS);
			try {
				if (fs.lstatSync(file).isFile()) rows = fs.readFileSync(file, 'utf8');
			} catch { /* no file: no row, faulted below */ }
		}
		if (releaseRow(rows, version) === null) found.push(`${RELEASE_CHECKS} has no complete release check row for ${tag}: run the release check first`);
	}
	if (release.why) found.push(release.why);
	else if (release.draft !== false || release.published !== true) found.push(`the GitHub release ${tag} is a draft or is not published`);
	else if (commit !== null) {
		const sha40 = /^[0-9a-f]{40}$/i.test(String(release.mergeCommitSha));
		const merged = sha40 ? revParse(`${release.mergeCommitSha}^{tree}`) : null;
		if (merged === null) found.push(`the merge commit of ${tag} cannot be read`);
		else if (merged !== revParse(`refs/tags/${tag}^{tree}`)) found.push(`the tree of tag ${tag} is not the tree of its merge commit`);
	}
	let rollover = null;
	const recordPath = `docs/builds/${version}.json`;
	let record = null;
	try { record = JSON.parse(showAt(root, base, recordPath)); } catch { /* faulted below */ }
	const deferred = record === null || typeof record !== 'object' ? null : (record.sweep?.deferred ?? []);
	if (!Array.isArray(deferred)) found.push(`${recordPath} cannot be read at ${base.slice(0, 12)}, so its deferred rows are unknown`);
	else {
		const { total, accounted, faults: open } = rolloverAccounting(text, deferred);
		found.push(...open);
		rollover = { version, total, accounted };
	}
	return { found: found.map((f) => `prior release ${version}: ${f}`), release: { version, tag, ok: found.length === 0 }, rollover, c7Failed };
}

// The repo's own round zero, run where the repo has one.
function roundZeroFaults(root) {
	const script = path.join(root, ...ROUND_ZERO);
	if (!fs.existsSync(script)) return [];
	const r = spawnSync(process.execPath, [script, '--root', root], { cwd: root, encoding: 'utf8', timeout: ROUND_ZERO_MS, windowsHide: true, maxBuffer: 1 << 26 });
	if (r.status === 0) return [];
	const first = String(r.stdout || r.stderr || '').split('\n').find(Boolean) || (r.error ? r.error.message : `exit ${r.status}`);
	return [`round zero (${ROUND_ZERO.join('/')}) does not pass: ${first.slice(0, 160)}`];
}

const SELF_HOST_VERIFY_MS = 120000;
const isKitTree = (root) => fs.existsSync(path.join(root, 'kit.config.json')) && fs.existsSync(path.join(root, 'scripts', 'kit.mjs')) && fs.existsSync(path.join(root, 'rules'));

// Intake #225-C5: on a kit tree, run the INSTALLED quick verify at S0, the way the sweep will, so an installed kit that is
// older than this tree fails here and not 26 minutes later in the sweep. The script is the one the install record hashes
// (trusted-verify.mjs, SPOF-04): never the branch's own scripts/verify.mjs. No kit tree, or an install record that names no
// verify script (CI, an adopter), is no check. A record that names one the disk does not match fails closed.
function selfHostVerifyPreflight(root, text, notes) {
	if (!root || !isKitTree(root)) return [];
	const home = defaultClaudeHome();
	const record = installRecord(home);
	if (!hasVerifyRecord(record)) return [];
	let treeVersion = '';
	try { treeVersion = fs.readFileSync(path.join(root, 'VERSION'), 'utf8').trim(); } catch { /* no VERSION file: no version note */ }
	if (typeof record.version === 'string' && compareSemver(record.version, treeVersion) === -1) {
		notes.push(`self-host verify: the installed kit ${record.version} is older than this tree ${treeVersion}; its verify may reject the new files`);
	}
	const coupled = selfHostSkewFiles(unitFileRows(text).flatMap((u) => fileMarks(u.files).map((f) => f.file)));
	if (coupled.length) notes.push(`self-host verify: this plan touches files the installed verify reads: ${coupled.join(', ')}`);
	const script = resolveTrustedVerify({ repoRoot: root, home });
	if (!script) return ['self-host verify: the installed verify script does not match its install record, so it was not run: run install user again from a released kit'];
	const ran = spawnSync(process.execPath, [script, '--quick'], { cwd: root, encoding: 'utf8', timeout: SELF_HOST_VERIFY_MS, windowsHide: true, maxBuffer: 1 << 24 });
	if (ran.status === 0) return [];
	const detail = formatUntrustedVerifyDetail(ran.stdout, ran.stderr || (ran.error ? ran.error.message : ''));
	return [`self-host verify: the installed kit's quick verify fails on this tree: run node ${script.split(path.sep).join('/')} --quick from the checkout and fix what it names${detail ? ` (${detail})` : ''}`];
}

// The checks --preflight makes beside the unit checks: the base, the Contracts section, the unit cap, the last release and
// round zero. Returns the faults and the parts of the lock they fill.
function lifecycleFaults(args, text, base) {
	const root = repoRootOf(args.plan);
	const { common } = gateLockFiles(args.plan);
	const found = [];
	const notes = [];
	if (safeSpawn.gitRead(root, ['merge-base', '--is-ancestor', base, 'HEAD'], { encoding: 'utf8' }).status !== 0) {
		found.push(`the base ${base.slice(0, 12)} is not an ancestor of HEAD (git merge-base --is-ancestor): build on a commit of this branch`);
	}
	found.push(...contractFaults(text));
	let receipt;
	if (args.p0Receipt !== null) {
		const got = readJsonObject(args.p0Receipt);
		if (got.why) found.push(`the P0 receipt is ${got.why}`);
		else receipt = got.doc;
	}
	const cap = p0Faults({ unitIds: [...new Set((planGraph(text) || []).map((u) => u.id))], receipt });
	found.push(...cap.faults);
	let priorRelease = null;
	let priorRollover = null;
	if (args.priorVersion !== null) {
		const prior = priorReleaseFaults(args, text, root, base, common);
		if (prior.c7Failed) {
			// R2 P1: a failed post-tag C7 freezes the next plan; only a hotfix of at most 5 explicit files (no trailing-slash dirs) goes on.
			const files = new Set(unitFileRows(text).flatMap((u) => fileMarks(u.files).map((f) => f.file)));
			const hasDir = [...files].some((f) => f.endsWith('/'));
			const failed = prior.found.filter((f) => f.includes('post-tag C7 failed'));
			if (!hasDir && files.size <= HOTFIX_MAX_FILES) {
				prior.found = prior.found.filter((f) => !failed.includes(f));
				// The hotfix lane lets the plan go on; it never says the prior release is ok.
				prior.release = { ...prior.release, ok: false, hotfix: true, c7Failed: true };
				notes.push(`hotfix lane: ${failed.join('; ')} (this plan touches ${files.size} file(s), at most ${HOTFIX_MAX_FILES}); fix the tag install first`);
			} else {
				prior.found = prior.found.map((f) => (failed.includes(f) ? `${f}; the next plan is frozen: only a hotfix plan of at most ${HOTFIX_MAX_FILES} files may go on (this one has ${files.size})` : f));
			}
		}
		found.push(...prior.found);
		priorRelease = prior.release;
		priorRollover = prior.rollover;
	}
	// Intake #190 S2: live-base check gated ONLY on --check-live-base OR Bedrock (scripts/kit.mjs + VERSION >= 2.5.1).
	const live = checkLiveBase({
		root,
		baseRef: base,
		planText: text,
		explicit: Boolean(args.checkLiveBase),
		rollbackPath: common ? path.join(common, 'spof01-recall-neutral-rollback.json') : null,
	});
	if (!live.skipped) {
		found.push(...live.faults);
		notes.push(...live.notes, ...live.hints);
	}
	// Intake #196 Inc 0: forward-walk runs on all plans including C7 hotfix escapes (zero size exemptions).
	found.push(...forwardWalkFaults(root, base));
	const gatePlan = gateApprovalPlanFaults(text, gateRowsOfPlan(text));
	found.push(...gatePlan.faults);
	notes.push(...gatePlan.notes);
	for (const gf of [...new Set(gatePlan.hits.flatMap((h) => h.files))]) {
		const baseSrc = showAt(root, base, gf);
		if (baseSrc !== null) {
			const cnt = baseSrc.replace(/\r\n/g, '\n').split('\n').map((l) => gateLine(gf, l)).filter(Boolean).length;
			notes.push(`gate-yes baseline: ${gf} holds ${cnt} active cap/floor gate line(s) at ${base.slice(0, 12)}`);
		}
	}
	found.push(...selfHostVerifyPreflight(root, text, notes));
	if (!args.skipLocalGate) found.push(...roundZeroFaults(root));
	return { found, notes, priorRelease, priorRollover, p0Overrides: cap.overrides, plannedGateFiles: gatePlan.hits };
}

// The sha256 of each unit's row, and the unit ids of each layer the Units table names.
function unitLockParts(text) {
	const table = unitsTable(text);
	const idAt = table.head.findIndex((h) => h.startsWith('id'));
	const layerAt = table.head.findIndex((h) => h.startsWith('layer'));
	const unitShas = {};
	const layerSummary = {};
	table.rows.forEach((row, n) => {
		const id = (row[idAt] || '').replace(/[*_`]/g, '').trim();
		if (!id) return;
		unitShas[id] = sha(table.raws[n]);
		const layer = layerAt < 0 ? '' : (row[layerAt] || '').replace(/[*_`]/g, '').trim().toUpperCase();
		if (layer) (layerSummary[layer] ||= []).push(id);
	});
	return { unitShas, layerSummary };
}

// The dashboard's name for this build: the branch, or the plan file's name on main or a detached HEAD,
// normalized to match board.mjs strict --build-key regex /^[A-Za-z0-9._-]{1,64}$/.
export function buildKeyOf(plan) {
	const slug = (s) => String(s)
		.replace(/[^A-Za-z0-9._-]+/g, '-')
		.replace(/\.{2,}/g, '.')
		.replace(/^-+/, '')
		.slice(0, 64)
		.replace(/-+$/, '');
	const valid = (k) => Boolean(k) && /^[A-Za-z0-9._-]{1,64}$/.test(k) && !k.includes('..') && !k.startsWith('-') && !['__proto__', 'constructor', 'prototype'].includes(k);
	const branch = branchOf(plan);
	const named = branch && !/^(?:main|master)$/.test(branch) ? slug(branch) : '';
	if (valid(named)) return named;
	const fromFile = slug(path.basename(plan).replace(/\.md$/i, ''));
	return valid(fromFile) ? fromFile : 'build';
}

// Wave 0 of a build of two or more units: the dashboard starts and its ready line is passed on. A one-unit fix, a CI or
// test run and KIT_NO_DASHBOARD=1 start nothing, and no failure here touches the rows lock.
function startWave0Board(plan, unitCount) {
	const env = process.env;
	if (unitCount < 2 || env.CI || env.GITHUB_ACTIONS || env.NODE_TEST_CONTEXT || env.KIT_NO_DASHBOARD === '1') return '';
	try {
		const board = fileURLToPath(new URL('./board.mjs', import.meta.url));
		// #162: the key every tool shares for this build (any worktree, any branch of it), so one build opens one page.
		const root = repoRootOf(plan);
		const common = gateLockFiles(plan).common;
		const key = common ? resolveBuildKey({ root, branch: branchOf(plan), fallback: buildKeyOf(plan), common }).key : buildKeyOf(plan);
		const r = spawnSync(process.execPath, [board, 'ensure', '--wave0', '--build-key', key, '--root', root], { encoding: 'utf8', timeout: BOARD_MS, windowsHide: true });
		return r.status === 0 ? r.stdout : '';
	} catch {
		return '';
	}
}

// --check-coverage: each id the plan's "- **Must-cover:**" line lists must sit in a test title (test( or it( ) of a file in the
// repo's tests folder. An id named only in a comment, or in a test body, covers nothing.
// F3.8: a skipped or todo test covers nothing, by its modifier (test.skip, it.todo) or its options ({ skip: true }).
const TITLE_LINE = /^\s*(?:await\s+)?(?:test|it)(?:\.([A-Za-z]+))?\s*\(\s*(['"`])((?:\\.|(?!\2).)*)\2(.*)$/;
const SKIPPED_OPTIONS = /^\s*,\s*\{[^}]*\b(?:skip|todo)\s*:\s*(?:true\b|['"`])/;
const MUST_COVER = /^\s*-\s*\*\*Must-cover(?::\*\*|\*\*:)/;
const PLAIN_ID = /^[A-Za-z][A-Za-z0-9._-]*$/;

// A test source with its comments blanked: // to the line end and /* ... */, outside quotes. Quotes are tracked per line
// (a template literal that spans lines is read line by line), and a character after a backslash outside quotes is a
// regular-expression escape, never a comment start. Line breaks are kept, so each title stays on its own line.
function withoutComments(source) {
	let out = '';
	let block = false;
	for (const line of source.split(/\r?\n/)) {
		let quote = null;
		let kept = '';
		for (let i = 0; i < line.length; i++) {
			const c = line[i];
			if (block) {
				if (c === '*' && line[i + 1] === '/') { block = false; i++; }
				continue;
			}
			if (quote) {
				kept += c;
				if (c === '\\') { kept += line[i + 1] ?? ''; i++; } else if (c === quote) quote = null;
				continue;
			}
			if (c === '\\') { kept += c + (line[i + 1] ?? ''); i++; continue; }
			if (c === '/' && line[i + 1] === '/') break;
			if (c === '/' && line[i + 1] === '*') { block = true; i++; continue; }
			if (c === "'" || c === '"' || c === '`') quote = c;
			kept += c;
		}
		out += `${kept}\n`;
	}
	return out;
}

function coverageFaults(plan, text) {
	const lines = text.split(/\r?\n/).filter((l) => MUST_COVER.test(l));
	if (!lines.length) return { ids: [], found: ['the plan has no "- **Must-cover:**" line to check'] };
	// F3.8: every Must-cover line counts, each entry split at a comma or a semicolon; an entry that is no plain id is a fault,
	// never dropped, so an annotated id ("K1 (the cache)") is not passed over in silence.
	const entries = lines.flatMap((l) => l.replace(MUST_COVER, '').replace(/[*_`]/g, '').split(/[,;]/)).map((s) => s.trim()).filter(Boolean);
	const found = entries.filter((s) => !PLAIN_ID.test(s)).map((s) => `the Must-cover entry "${s}" is not a plain id (letters, digits, ".", "_" or "-"): write the id alone`);
	const ids = [...new Set(entries.filter((s) => PLAIN_ID.test(s)))];
	const folder = path.join(repoRootOf(plan), 'tests');
	let titles = [];
	try {
		for (const name of fs.readdirSync(folder).filter((n) => n.endsWith('.test.mjs'))) {
			const source = withoutComments(fs.readFileSync(path.join(folder, name), 'utf8'));
			titles = titles.concat(source.split('\n').map((l) => TITLE_LINE.exec(l)).filter((m) => m && !/^(?:skip|todo)$/i.test(m[1] || '') && !SKIPPED_OPTIONS.test(m[4])).map((m) => m[3]));
		}
	} catch (e) {
		if (e.code !== 'ENOENT') throw new Unreadable(`cannot read ${folder}: ${e.code || e.message}`);
	}
	// An id matches whole: no id character (letter, digit, ".", "_" or "-") on either side, so MC-3 is not MC-3-99.
	found.push(...ids.filter((id) => !titles.some((t) => new RegExp(`(?<![A-Za-z0-9._-])${id.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?![A-Za-z0-9._-])`).test(t))).map((id) => `Must-cover ${id} is in no test title under tests/*.test.mjs`));
	if (ids.length === 0) found.push('the Must-cover line lists no id');
	return { ids, found };
}

function parseArgs(argv) {
	const pos = [];
	const opt = {};
	let whys = false;
	let lockRows = false;
	let unlockGate = false;
	let predictRetests = false;
	let preflight = false;
	let checkCoverage = false;
	let degraded = false;
	let readyQueueFlag = false;
	let skipLocalGate = false;
	let checkLiveBaseFlag = false;
	for (let i = 0; i < argv.length; i++) {
		if (['--records', '--lock', '--brief', '--role', '--list', '--base', '--merged', '--prior-version', '--p0-receipt', '--gh-mock'].includes(argv[i])) {
			if (i + 1 >= argv.length) return null;
			opt[argv[i].slice(2)] = argv[++i];
		} else if (argv[i] === '--whys') {
			whys = true;
		} else if (argv[i] === '--lock-rows') {
			lockRows = true;
		} else if (argv[i] === '--unlock-gate') {
			unlockGate = true;
		} else if (argv[i] === '--predict-retests') {
			predictRetests = true;
		} else if (argv[i] === '--preflight') {
			preflight = true;
		} else if (argv[i] === '--check-coverage') {
			checkCoverage = true;
		} else if (argv[i] === '--degraded-deliberation') {
			degraded = true;
		} else if (argv[i] === '--ready-queue') {
			readyQueueFlag = true;
		} else if (argv[i] === '--skip-local-gate') {
			skipLocalGate = true;
		} else if (argv[i] === '--check-live-base') {
			checkLiveBaseFlag = true;
		} else if (argv[i].startsWith('--')) {
			return null;
		} else {
			pos.push(argv[i]);
		}
	}
	const brief = opt.brief ?? null;
	const records = opt.records ?? null;
	const lock = opt.lock ?? null;
	const list = opt.list ?? null;
	// --whys and --brief print and stop: they take no --records, --list, --lock or --lock-rows, and --role goes with --brief only.
	// --lock and --lock-rows each write the locks file, so they are not given together.
	if (pos.length !== 1 || (whys && brief !== null) || ((whys || brief !== null) && (records !== null || list !== null || lock !== null || lockRows))) return null;
	if (lockRows && lock !== null) return null;
	if ((opt.role !== undefined) !== (brief !== null)) return null;
	// --unlock-gate and --predict-retests each print and stop, and take no other flag.
	const alone = [whys, brief !== null, unlockGate, predictRetests, readyQueueFlag].filter(Boolean).length;
	if ((unlockGate || predictRetests || readyQueueFlag) && (alone > 1 || records !== null || list !== null || lock !== null || lockRows)) return null;
	// --preflight (with its --base) and --check-coverage print and stop, alone. The degraded flag belongs to --lock-rows.
	const base = opt.base ?? null;
	const mergedRaw = opt.merged ?? null;
	if ((preflight || checkCoverage) && (preflight === checkCoverage || whys || brief !== null || unlockGate || predictRetests || readyQueueFlag || records !== null || list !== null || lock !== null || lockRows || degraded)) return null;
	if (preflight && base !== null && (base === '' || base.startsWith('-'))) return null;
	if (base !== null && !preflight) return null;
	if (mergedRaw !== null && !readyQueueFlag) return null;
	let merged = [];
	if (mergedRaw !== null) {
		if (mergedRaw.trim() === '' || mergedRaw.startsWith('-')) return null;
		const parts = mergedRaw.split(',').map((s) => s.trim());
		if (parts.some((p) => !/^[A-Za-z][A-Za-z0-9._-]*$/.test(p))) return null;
		merged = parts;
	}
	if (degraded && !lockRows) return null;
	const priorVersion = opt['prior-version'] ?? null;
	const p0Receipt = opt['p0-receipt'] ?? null;
	const ghMock = opt['gh-mock'] ?? null;
	if (!preflight && (priorVersion !== null || p0Receipt !== null || ghMock !== null || skipLocalGate || checkLiveBaseFlag)) return null;
	if (priorVersion !== null && !/^\d+\.\d+\.\d+$/.test(priorVersion)) return null;
	if (ghMock !== null && priorVersion === null) return null;
	return { plan: pos[0], records, list, lock, lockRows, whys, brief, role: opt.role ?? null, unlockGate, predictRetests, preflight, checkCoverage, degraded, base, readyQueue: readyQueueFlag, merged, priorVersion, p0Receipt, ghMock, skipLocalGate, checkLiveBase: checkLiveBaseFlag };
}

function main(argv) {
	const args = parseArgs(argv);
	if (!args) {
		process.stderr.write('plan-check: usage: node plan-check.mjs <plan.md> [--records <folder>] [--list <tracking list>] [--lock <unit> | --lock-rows [--degraded-deliberation]] | <plan.md> --whys | <plan.md> --brief <unit> --role tester|builder | <plan.md> --unlock-gate | <plan.md> --predict-retests | <plan.md> --preflight [--base <sha>] [--prior-version <x.y.z> [--gh-mock <json>]] [--p0-receipt <json>] [--skip-local-gate] [--check-live-base] | <plan.md> --check-coverage | <plan.md> --ready-queue [--merged <ids>]\n');
		return 2;
	}
	try {
		let text;
		try {
			text = fs.readFileSync(args.plan, 'utf8');
		} catch (e) {
			throw new Unreadable(`cannot read plan ${args.plan}: ${e.code || e.message}`);
		}
		if (args.readyQueue) {
			const table = unitsTable(text);
			const graph = planGraph(text);
			if (table === null || graph === null) {
				process.stdout.write('fault: the plan has no ## Units table\n');
				return 1;
			}
			if (graph.length === 0) {
				process.stdout.write('fault: the Units table has no units\n');
				return 1;
			}
			const qFaults = graphFaults(text, graph).filter((f) => !/may run at once and both touch/.test(f));
			const idAt = table.head.findIndex((h) => h.startsWith('id'));
			const raw = new Map();
			if (idAt >= 0) {
				table.rows.forEach((row, n) => {
					const id = (row[idAt] || '').replace(/[*_`]/g, '').trim();
					if (id) raw.set(id, table.raws[n]);
				});
			}
			const locks = readLocks(`${args.plan}.locks.json`);
			qFaults.push(...lockFaults(locks, raw, rowsLineOf(text), lockedRowsOf(args.plan, locks)));
			const { common } = gateLockFiles(args.plan);
			if (common !== null && fs.lstatSync(path.join(common, PLAN_LOCK), { throwIfNoEntry: false })) {
				qFaults.push(...planLockFaults(args.plan, text, Math.max(graph.length, 2), false).found);
			}
			if (qFaults.length) {
				for (const f of qFaults) process.stdout.write(`fault: ${f}\n`);
				return 1;
			}
			const ids = readyQueue(text, { merged: args.merged });
			if (ids.length) process.stdout.write(`${ids.join('\n')}\n`);
			return 0;
		}
		if (args.whys) {
			const all = planUnits(text);
			process.stdout.write(whysText(all));
			const shorts = all.flatMap(shortWhys);
			for (const f of shorts) process.stdout.write(`fault: ${f}\n`);
			return shorts.length ? 1 : 0;
		}
		if (args.brief !== null) {
			const unit = planUnits(text).find((u) => u.id === args.brief);
			if (!['tester', 'builder'].includes(args.role)) {
				process.stderr.write(`plan-check: role ${args.role} is not tester or builder\n`);
				return 1;
			}
			if (!unit) {
				process.stderr.write(`plan-check: unit ${args.brief} is not in the Units table\n`);
				return 1;
			}
			const shorts = shortWhys(unit);
			if (shorts.length) {
				for (const f of shorts) process.stderr.write(`plan-check: fault: ${f}\n`);
				return 1;
			}
			const lane = laneOf(text, unit.id);
			if (lane === null) {
				process.stderr.write(`plan-check: fault: unit ${unit.id} is in no Lanes row's Units cell, so its brief has no lane\n`);
				return 1;
			}
			process.stdout.write(briefText(unit, args.role, args.plan, lane));
			return 0;
		}
		if (args.checkCoverage) {
			const cover = coverageFaults(args.plan, text);
			for (const f of cover.found) process.stdout.write(`fault: ${f}\n`);
			process.stdout.write(`coverage check: ${cover.ids.length} must-cover id(s), ${cover.found.length} fault(s)\n`);
			return cover.found.length ? 1 : 0;
		}
		if (args.preflight) {
			// No --base builds on HEAD, the commit the batch is about to start from.
			const baseArg = args.base ?? 'HEAD';
			const resolved = safeSpawn.gitRead(repoRootOf(args.plan), ['rev-parse', '--verify', '--quiet', `${baseArg}^{commit}`], { encoding: 'utf8' });
			if (resolved.status !== 0 || !/^[0-9a-f]{40}$/i.test(resolved.stdout.trim())) throw new Unreadable(`--base ${baseArg} is not a commit of the plan's repo`);
			const baseSha = resolved.stdout.trim().toLowerCase();
			const pre = preflightFaults(args.plan, text, baseSha);
			const life = lifecycleFaults(args, text, baseSha);
			const found = [...pre.found, ...life.found];
			for (const f of found) process.stdout.write(`fault: ${f}\n`);
			for (const n of life.notes) process.stdout.write(`note: ${n}\n`);
			if (args.ghMock !== null) process.stdout.write('note: the GitHub release was read from the --gh-mock file, not from GitHub\n');
			if (found.length === 0) {
				const lock = {
					schemaVersion: 1,
					ok: true,
					mode: 'preflight-lock',
					branch: branchOf(args.plan),
					baseSha,
					baselineHeadSha: pre.baseline.baselineHeadSha,
					planPath: path.resolve(args.plan).replace(/\\/g, '/'),
					planSha256: planSha(text),
					...unitLockParts(text),
					priorRelease: life.priorRelease,
					priorRollover: life.priorRollover,
					p0Overrides: life.p0Overrides,
					plannedGateFiles: life.plannedGateFiles,
					skipLocalGate: Boolean(args.skipLocalGate),
					ghMock: args.ghMock !== null,
					checkedAt: new Date().toISOString(),
				};
				// The lock is written over a plain file or none: a link or a folder in its place stops the run before "locked:".
				const lockPath = path.join(pre.common, PREFLIGHT_LOCK);
				const held = fs.lstatSync(lockPath, { throwIfNoEntry: false });
				if (held && (held.isSymbolicLink() || !held.isFile())) throw new Unreadable(`${PREFLIGHT_LOCK} at ${lockPath} is a link or not a plain file: remove it, then run the preflight again`);
				try {
					fs.writeFileSync(lockPath, `${JSON.stringify(lock, null, 2)}\n`);
				} catch (e) {
					throw new Unreadable(`cannot write ${PREFLIGHT_LOCK}: ${e.code || e.message}`);
				}
				process.stdout.write(`locked: preflight in ${path.join(pre.common, PREFLIGHT_LOCK)}\n`);
				const sharedKey = pre.common ? resolveBuildKey({ root: repoRootOf(args.plan), branch: branchOf(args.plan), fallback: buildKeyOf(args.plan), common: pre.common }).key : buildKeyOf(args.plan);
				appendEventBestEffort(pre.common, { kind: 'build-stage', buildKey: sharedKey, stage: 'S0', src: 'wave0', head: baseSha, detail: 'plan-check preflight' });
			}
			process.stdout.write(`preflight: ${found.length} fault(s)\n`);
			return found.length ? 1 : 0;
		}
		if (args.predictRetests) {
			for (const u of planUnits(text)) {
				for (const l of testLines(u.tests)) {
					if (/^retest:/i.test(l)) process.stdout.write(`retest: ${u.id}: ${testOf(l).name.replace(/^retest:\s*/i, '')}\n`);
				}
			}
			return 0;
		}
		if (args.unlockGate) {
			// Only a lock this tool writes comes off: a plain file that reads {plan:'none'} (and the branch). A real gate's lock
			// (another plan, a started commit), a corrupt one or a folder is a guard the tool does not own, so it stays.
			const gone = [];
			const kept = [];
			const branch = branchOf(args.plan);
			for (const file of gateLockFiles(args.plan).files) {
				const st = fs.lstatSync(file, { throwIfNoEntry: false });
				if (!st) continue;
				let held = null;
				try {
					held = JSON.parse(fs.readFileSync(file, 'utf8'));
				} catch { /* corrupt: kept below */ }
				if (!isOwnGateLock(held, branch)) {
					kept.push(file);
					continue;
				}
				try {
					fs.unlinkSync(file);
				} catch (e) {
					throw new Unreadable(`cannot remove the gate lock ${file}: ${e.code || e.message}`);
				}
				gone.push(file);
			}
			for (const file of gone) process.stdout.write(`unlocked: ${file}\n`);
			for (const file of kept) process.stdout.write(`not unlocked: ${file}\n`);
			if (gone.length === 0 && kept.length === 0) process.stdout.write('no gate lock\n');
			return kept.length ? 1 : 0;
		}
		const plan = checkPlan(text, mapOf(args.plan), repoRootOf(args.plan));
		const lockFile = `${args.plan}.locks.json`;
		const locks = readLocks(lockFile);
		const rec = args.records === null ? { found: [], warnings: [], read: 0 } : checkRecords(args.records, plan.ids);
		const rowsLine = rowsLineOf(text);
		const listed = args.list === null ? [] : listFaults(args.plan, args.list, rowsLine);
		const lines = [...plan.faults, ...lockFaults(locks, plan.raw, rowsLine, lockedRowsOf(args.plan, locks)), ...rec.found, ...gateLockFaults(args.plan), ...listed];
		if (args.lockRows && rowsLine === null) lines.push('the plan has no Rows line to lock');
		let lockNotice = null;
		if (args.lockRows) {
			// F3.3: the unit count is the rows, so two rows under one id still need the plan lock.
			const gate = planLockFaults(args.plan, text, plan.rowCount, args.degraded);
			lines.push(...gate.found);
			lockNotice = gate.notice;
		}
		if (args.lockRows && lines.length === 0) {
			fs.writeFileSync(lockFile, `${JSON.stringify({ ...locks, [ROWS_KEY]: sha(rowsLine) }, null, 2)}\n`);
			fs.writeFileSync(`${args.plan}.rows.txt`, rowsLine);
			process.stdout.write(`locked: ${ROWS_KEY} in ${lockFile}\n`);
			if (lockNotice) process.stdout.write(`${lockNotice}\n`);
			// A plan that says "Score gate: none" holds graded writes from this lock on, until --unlock-gate removes it.
			if (/^\s*(?:-\s+)?Score gate: none\b/m.test(text)) process.stdout.write(writeGateLock(args.plan));
			process.stdout.write(startWave0Board(args.plan, plan.rowCount));
			const lockCommon = gateLockFiles(args.plan).common;
			const sharedKey = lockCommon ? resolveBuildKey({ root: repoRootOf(args.plan), branch: branchOf(args.plan), fallback: buildKeyOf(args.plan), common: lockCommon }).key : buildKeyOf(args.plan);
			appendEventBestEffort(lockCommon, { kind: 'build-stage', buildKey: sharedKey, stage: 'S0', src: 'wave0', detail: 'plan-check lock-rows' });
		} else if (args.lockRows) {
			process.stdout.write('not locked: rows, the plan has faults\n');
		}
		if (args.lock !== null) {
			if (!plan.raw.has(args.lock)) throw new Unreadable(`--lock: the Units table has no row for unit ${args.lock}`);
			if (lines.length === 0) {
				fs.writeFileSync(lockFile, `${JSON.stringify({ ...locks, [args.lock]: sha(plan.raw.get(args.lock)) }, null, 2)}\n`);
				process.stdout.write(`locked: ${args.lock} in ${lockFile}\n`);
			} else {
				process.stdout.write(`not locked: ${args.lock}, the plan has faults\n`);
			}
		}
		for (const w of rec.warnings) process.stdout.write(`${w}\n`);
		for (const f of lines) process.stdout.write(`fault: ${f}\n`);
		const notice = scoredNotice(args.plan, text);
		if (notice !== null) process.stdout.write(`${notice}\n`);
		for (const gn of gateApprovalPlanFaults(text, gateRowsOfPlan(text)).notes) process.stdout.write(`note: ${gn}\n`);
		process.stdout.write(`plan check: ${plan.ids.size} units, ${rec.read} records, ${lines.length} fault(s)\n`);
		// A plan with any fault is never dispatched as a swarm, whatever its Units table alone says.
		process.stdout.write(`${lines.length === 0 ? dispatchSummary(text).line : 'DISPATCH_MODE: DIRECT_SERIAL'}\n`);
		return lines.length ? 1 : 0;
	} catch (e) {
		if (!(e instanceof Unreadable)) throw e;
		process.stderr.write(`plan-check: ${e.message}\n`);
		return 2;
	}
}

// Runs only when started directly: unit-check imports unitGate from this file.
if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) process.exitCode = main(process.argv.slice(2));
