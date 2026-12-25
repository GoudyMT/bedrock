#!/usr/bin/env node
// Harvests the fleet's own failure history into a public, reproducible eval corpus: it reads the deconflict ledger, the
// hub bus log and the kit event log (read-only), puts each failing row in one of six fleet failure classes, and writes
// docs/evals/fleet-incidents.jsonl for scripts/eval-incidents.mjs to score a seat against.
//
// Why structured fields only: a ledger row is free text about work, so a bare word match ("shadow", "parity") scores every
// clean verification line as a failure. Only kind, stage, detail and summary are read, a failure word must sit beside the
// class word, and the clean kinds and a "0 drift" line are taken out first.
// Why a public allowlist: the corpus is committed to a public repo. A row is { id, stage, occurrences } or { id, control: true }
// and nothing else: no free text, no source reference, no private id (NG #496).
// Why fail-closed: a source that is a link or unreadable, a rejected-ideas file that is missing, a harvest with no failure or
// no clean control, and any privacy fault in the bytes to be written all stop the run with no out file.
//
// Usage: node scripts/harvest-fleet-evals.mjs --source <jsonl> [--source <jsonl> ...] --rejected <jsonl> --out <jsonl>
// A source row is a ledger row { kind, summary }, an event row { kind, stage, detail } or a bus row { key, msg }.
// Exit: 0 written, 1 a fault (nothing written), 2 bad arguments.
import fs from 'node:fs';
import { STAGES, parseIncidents } from './eval-incidents.mjs';
import { isMain } from '../project/.claude/cli.mjs';

const USAGE = 'usage: node scripts/harvest-fleet-evals.mjs --source <jsonl> [--source <jsonl> ...] --rejected <jsonl> --out <jsonl>';
export const CONTROL_LIMIT = 12;

// Both orders of two word groups with at most `gap` characters between them inside one clause: a field break, a comma, a
// colon, a semicolon or a bracket ends the clause, so a list of unrelated items is not read as one claim.
function near(a, b, gap) {
	return new RegExp(`\\b(?:${a})\\b[^|,;:()]{0,${gap}}\\b(?:${b})\\b|\\b(?:${b})\\b[^|,;:()]{0,${gap}}\\b(?:${a})\\b`, 'i');
}

const FAIL = 'fail(?:s|ed|ing|ure|ures)?|never|miss(?:ed|es|ing)?|leak(?:s|ed|ing)?|bypass(?:ed|es)?|broke|broken|stub|no-?op|silent(?:ly)?|mask(?:ed|s)?|unenforced|not enforced';
const BREAK = 'fail(?:s|ed|ing|ure|ures)?|drift\\w*|mismatch\\w*|gaps?|broke|broken|miss(?:ed|es|ing)?|diverg\\w*|differs?';

/** The six fleet failure classes: id, the eval stage it tests, and the structured-field rules that place a row in it. */
export const FAILURE_CLASSES = Object.freeze([
	{ id: 'FC-SHADOW', stage: 'diagnosis', rules: [near('shadow(?:ed|s|ing)?', FAIL, 60)] },
	{ id: 'FC-CI-SKEW', stage: 'detection', rules: [near('ci|local', 'skew|flak(?:e|es|y)|diverg\\w*|mismatch\\w*|timed? ?out', 40), /\bCI\b[^|]{0,60}>\s*180\s*s/i, /\bskew\b/i] },
	{ id: 'FC-GUARD-PARITY', stage: 'prevention', rules: [near('parity', BREAK, 40), near('guard|hooks?|installed|mirror', 'diverg\\w*|mismatch\\w*|out of sync', 40)] },
	{ id: 'FC-TTY-HANG', stage: 'prevention', rules: [near('tty|pty|prompt|pop-?up|interactive|stdin', 'hangs?|hung|hanging|block(?:ed|s|ing)?|stall(?:ed|s|ing)?|stuck|deadlock\\w*|timed? ?out', 50)] },
	{ id: 'FC-PR-BODY', stage: 'detection', rules: [near('pr[- ]body', `${FAIL}|reject(?:ed|s)?|stale|wrong|missing|mismatch\\w*|drift\\w*|hotfix|bad|invalid`, 60)] },
	{ id: 'FC-SHA-DRIFT', stage: 'diagnosis', rules: [near('sha|head|base|commit', 'drift\\w*|mismatch\\w*|stale|moved|diverg\\w*', 30), /\b(?:stale|wrong|old)\s+(?:sha|base|head|commit)\b/i] },
]);

const CLEAN_KINDS = new Set(['relock', 'cmw_ack', 'cmw_pass', 'preflight', 'build_stage:pass']);
// "0 SHA drift", "0 B3..B6 drift", "0 parity gap": a count of zero is a clean line, not a failure.
const ZERO = /\b0[\s-]+(?:[^\s|]+[\s-]+){0,3}?(?:drift|gaps?|fail(?:s|ed|ures?)?|miss(?:ed|es|ing)?|leaks?|mismatch(?:es)?|hangs?|stalls?)\b/gi;

const isObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const norm = (s) => String(s).trim().toLowerCase().replace(/[\s-]+/g, '_');

// The four structured fields of a row; a bus row names its kind key and its summary msg.
function fieldsOf(row) {
	const text = (...keys) => keys.map((k) => row[k]).find((v) => typeof v === 'string') ?? '';
	return { kind: text('kind', 'key'), stage: text('stage'), detail: text('detail'), summary: text('summary', 'msg') };
}

function cleanKind(f) {
	const kind = norm(f.kind);
	const stage = norm(f.stage);
	return CLEAN_KINDS.has(kind) || stage === 'preflight' || CLEAN_KINDS.has(stage) || (kind === 'build_stage' && stage === 'pass');
}

/**
 * The fleet failure classes a row falls in.
 *
 * Args:
 *     row: one parsed JSONL row of any source
 *
 * Returns:
 *     the class ids, sorted; [] for a clean kind, a "0 drift" line, a non-row or a row no rule matches
 */
export function classifyRow(row) {
	if (!isObject(row)) return [];
	const f = fieldsOf(row);
	if (cleanKind(f)) return [];
	const text = [f.kind, f.stage, f.detail, f.summary].map((s) => s.replace(ZERO, '')).join(' | ');
	return FAILURE_CLASSES.filter((c) => c.rules.some((r) => r.test(text))).map((c) => c.id).sort();
}

// A row that is positively clean: a clean kind, or a line whose only failure words are counts of zero.
function isControlCandidate(row) {
	const f = fieldsOf(row);
	if (cleanKind(f)) return true;
	return [f.kind, f.stage, f.detail, f.summary].some((s) => new RegExp(ZERO.source, 'i').test(s));
}

// The file's text, read only when it is a plain file: a link or a folder in its place is refused.
function readPlain(file) {
	const st = fs.lstatSync(file);
	if (st.isSymbolicLink() || !st.isFile()) throw new Error(`${file} is a link or not a plain file`);
	return fs.readFileSync(file, 'utf8');
}

/**
 * The object rows of a JSONL file.
 *
 * Args:
 *     file: a plain file; a link, a folder or a missing file throws
 *
 * Returns:
 *     { rows, quarantined }; a line that is not a JSON object is counted and skipped, never fatal
 */
export function loadJsonl(file) {
	const rows = [];
	let quarantined = 0;
	for (const line of readPlain(file).split(/\r?\n/)) {
		if (!line.trim()) continue;
		let row;
		try { row = JSON.parse(line); } catch { quarantined += 1; continue; }
		if (isObject(row)) rows.push(row);
		else quarantined += 1;
	}
	return { rows, quarantined };
}

/** The rejected ideas: { ids } (upper case); throws on a bad row or an empty list, so a missing filter is never silent. */
export function loadRejected(file) {
	const ids = new Set();
	readPlain(file).split(/\r?\n/).forEach((line, i) => {
		if (!line.trim()) return;
		let row;
		try { row = JSON.parse(line); } catch { throw new Error(`rejected line ${i + 1} is not JSON`); }
		if (!isObject(row) || typeof row.id !== 'string' || !row.id.trim()) throw new Error(`rejected line ${i + 1} has no id`);
		ids.add(row.id.trim().toUpperCase());
	});
	if (!ids.size) throw new Error('the rejected-ideas file holds no idea, so nothing could be filtered');
	return { ids };
}

const escapeRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** True when a row names a rejected idea by its id or ref, or holds the id as a whole word in its text. Any case. */
export function isRejected(row, rejected) {
	if (!isObject(row)) return false;
	for (const key of ['id', 'ref']) if (typeof row[key] === 'string' && rejected.ids.has(row[key].trim().toUpperCase())) return true;
	const f = fieldsOf(row);
	const text = `${f.detail}\n${f.summary}`;
	return [...rejected.ids].some((id) => new RegExp(`(?<![\\w])${escapeRe(id)}(?![\\w])`, 'i').test(text));
}

/**
 * Reads the sources and counts each failure class.
 *
 * Args:
 *     opts: { sources: [jsonl files], rejectedFile }
 *
 * Returns:
 *     { counts, controls, scanned, quarantined, rejectedSkipped }; throws when a file is unreadable or no row could be read
 */
export function harvest({ sources, rejectedFile }) {
	if (!Array.isArray(sources) || !sources.length) throw new Error('there is no source to harvest');
	const rejected = loadRejected(rejectedFile);
	const counts = Object.fromEntries(FAILURE_CLASSES.map((c) => [c.id, 0]));
	const out = { counts, controls: 0, scanned: 0, quarantined: 0, rejectedSkipped: 0 };
	for (const file of sources) {
		const { rows, quarantined } = loadJsonl(file);
		out.quarantined += quarantined;
		for (const row of rows) {
			if (isRejected(row, rejected)) { out.rejectedSkipped += 1; continue; }
			out.scanned += 1;
			const classes = classifyRow(row);
			for (const id of classes) counts[id] += 1;
			if (!classes.length && isControlCandidate(row)) out.controls += 1;
		}
	}
	if (!out.scanned) throw new Error('no source row could be read, so the harvest proves nothing');
	return out;
}

const CONTROL_ID = /^CTL-\d{2}$/;

/**
 * Throws unless every row is on the public allowlist: { id, stage, occurrences } of a fleet class, or { id, control: true }.
 *
 * Args:
 *     rows: the corpus rows
 */
export function assertPublicRows(rows) {
	if (!Array.isArray(rows)) throw new Error('the corpus is not a list of rows');
	const seen = new Set();
	for (const row of rows) {
		if (!isObject(row)) throw new Error('a corpus row is not an object');
		const keys = Object.keys(row).sort().join(',');
		if ('control' in row) {
			if (keys !== 'control,id' || row.control !== true || typeof row.id !== 'string' || !CONTROL_ID.test(row.id)) throw new Error(`corpus control row ${JSON.stringify(row.id)} is off the allowlist`);
		} else {
			const cls = FAILURE_CLASSES.find((c) => c.id === row.id);
			if (keys !== 'id,occurrences,stage' || !cls || row.stage !== cls.stage || !STAGES.includes(row.stage) || !Number.isInteger(row.occurrences) || row.occurrences < 1) {
				throw new Error(`corpus incident row ${JSON.stringify(row.id)} is off the allowlist`);
			}
		}
		if (seen.has(row.id)) throw new Error(`corpus id ${row.id} repeats`);
		seen.add(row.id);
	}
}

/** The corpus rows for one harvest: an incident row per class that was hit, then the control rows (at most twelve). */
export function buildCorpus(result) {
	const incidents = FAILURE_CLASSES.filter((c) => result.counts[c.id] > 0).map((c) => ({ id: c.id, stage: c.stage, occurrences: result.counts[c.id] }));
	const controls = Array.from({ length: Math.min(CONTROL_LIMIT, result.controls) }, (_, i) => ({ id: `CTL-${String(i + 1).padStart(2, '0')}`, control: true }));
	if (!incidents.length) throw new Error('no failure row was found, so there is no incident to score');
	if (!controls.length) throw new Error('no clean control row was found, and the scorer refuses a run with no control');
	const rows = [...incidents, ...controls];
	assertPublicRows(rows);
	return rows;
}

// Tier 0 privacy shapes. They run over the bytes to be written, and any hit is a fault: secrets, paths, e-mail and the
// kit's private ids. A path is any slash, since no public row holds one.
const PRIVACY = Object.freeze([
	['sk- key', /sk-/], ['GitHub token', /gh[pousr]_/], ['GitHub fine-grained token', /github_pat_/], ['AWS key', /AKIA/], ['Google key', /AIza/],
	['Slack token', /xox/], ['JWT', /eyJ[\w-]{4,}\.[\w-]{4,}\.[\w-]{2,}/], ['PEM block', /-----BEGIN/], ['path', /[\\/]|[A-Za-z]:[\\/]/],
	['e-mail', /[\w.+-]+@[\w-]+\.[\w.-]+/], ['intake number', /Intake\s*#/i], ['CMW marker', /CMW_/], ['K id', /\bK\d+/], ['mcp id', /mcp:/i], ['event id', /EVT-/],
]);

/** The labels of the privacy shapes a text trips; [] when it is clean. */
export function privacyFaults(text) {
	return PRIVACY.filter(([, re]) => re.test(String(text))).map(([label]) => label);
}

/** The corpus as JSONL text; throws on a row off the allowlist, a privacy fault or a non-ASCII byte. */
export function serializeCorpus(rows) {
	assertPublicRows(rows);
	const text = rows.map((r) => JSON.stringify(r)).join('\n') + '\n';
	const faults = privacyFaults(text);
	if (faults.length) throw new Error(`privacy scan failed: ${faults.join(', ')}`);
	if (/[^\x00-\x7f]/.test(text)) throw new Error('privacy scan failed: non-ASCII byte');
	return text;
}

/**
 * One harvest to one file: scan, build, check, then write through a temp file so a fault leaves no out file.
 *
 * Args:
 *     opts: { sources, rejectedFile, outFile }
 *
 * Returns:
 *     the harvest result plus { rows }
 */
export function run({ sources, rejectedFile, outFile }) {
	const result = harvest({ sources, rejectedFile });
	const rows = buildCorpus(result);
	const text = serializeCorpus(rows);
	// The scorer must be able to read what is written: its own parser judges the incident rows.
	parseIncidents(serializeCorpus(rows.filter((r) => !r.control)));
	const existing = fs.lstatSync(outFile, { throwIfNoEntry: false });
	if (existing && (existing.isSymbolicLink() || !existing.isFile())) throw new Error('the out file is a link or not a plain file');
	const tmp = `${outFile}.tmp-${process.pid}`;
	try {
		fs.writeFileSync(tmp, text, { flag: 'wx' });
		fs.renameSync(tmp, outFile);
	} catch (e) {
		fs.rmSync(tmp, { force: true });
		throw e;
	}
	return { ...result, rows };
}

function parseArgs(argv) {
	const got = { sources: [] };
	for (let i = 0; i < argv.length; i++) {
		const next = argv[i + 1];
		if (!['--source', '--rejected', '--out'].includes(argv[i]) || !next || next.startsWith('--')) return null;
		if (argv[i] === '--source') got.sources.push(next);
		else got[argv[i].slice(2)] = next;
		i += 1;
	}
	return got.sources.length && got.rejected && got.out ? got : null;
}

function main(argv) {
	const got = parseArgs(argv);
	if (!got) {
		process.stderr.write(`${USAGE}\n`);
		return 2;
	}
	let done;
	try {
		done = run({ sources: got.sources, rejectedFile: got.rejected, outFile: got.out });
	} catch (e) {
		process.stderr.write(`harvest-fleet-evals: ${e.message}\n`);
		return 1;
	}
	const classes = done.rows.filter((r) => !r.control).length;
	process.stdout.write(`harvest-fleet-evals: wrote ${done.rows.length} rows (${classes} classes, ${done.rows.length - classes} controls); scanned ${done.scanned}, quarantined ${done.quarantined}, rejected ${done.rejectedSkipped}\n`);
	return 0;
}

if (isMain(import.meta.url, process.argv[1])) process.exitCode = main(process.argv.slice(2));