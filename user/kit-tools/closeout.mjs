#!/usr/bin/env node
// K369 (patch 1.51.1): after the sweep, a new test needs a ticket (CI holds it). The closeout file
// docs/builds/<version>.closeout.json is written by one commit, the closeout commit. Each test, script, hook or CI file
// the closeout commit or a later one adds needs its own ticket: one fix row in the build record whose finding is a ticket.
//   node user/kit-tools/closeout.mjs check [--root <repo>]
//   node user/kit-tools/closeout.mjs defer "<text>" [--root <repo>]
//   node user/kit-tools/closeout.mjs gate-hunk <file> "<gate line>" --base <rev> [--end <rev>] [--root <repo>]
//   node user/kit-tools/closeout.mjs gate-row <file> "<gate line>" --base <rev> --session <id> --grant <card id> --at <iso|ms> [--root <repo>]
// gate-hunk prints the (branch, baseSha, hunkSha) a bound kit-grant/3 carries; gate-row writes the cifix owner-yes line with it.
// The root is --root, else KIT_RECORD_ROOT, else the repo top of the cwd. Problems go to stderr, one per line, and exit 1;
// a clean check exits 0. A failing check appends one line {at, hook, cause} to <git common dir>/kit-guard-open.log.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';
import safeSpawn from './safe-spawn.cjs';
import { readLedger, validateLedgerRow } from './ledger.mjs';
import { syncBuildLedgers } from './drift-emit.mjs';
import { GATE_FILE, gateLine, loosened, popUpAnswer, popUpReadable, attempt2Acts } from './ci-digest.mjs';

const TEST_FILE = /^tests\/.+\.test\.mjs$/;
const require = createRequire(import.meta.url);
// The one reading of a test file's tests, shared with the CI fix hook (K441, K446, K447): what why-rule.cjs reads at
// save (indented, aliased, named-array and loop tests), plus the further forms and starts on a line.
const { startsOf, newNamesIn, timeoutLossOk, pairGateLines, gateEntriesWith, newWorkflowTimeoutOk, tighterTestCap, pairRenamedTestLines } = require('../kit-hooks/ci-fix.cjs');
const RENAMED = /^\s*\/\/ renamed from: (.+?)\s*$/;
// The paths a new script, hook or CI file lives under.
// Under project/.claude/ and user/skills/ only scripts count; the docs there need no ticket.
const NEW_KIND = /^(scripts\/|user\/kit-tools\/|user\/kit-hooks\/|project\/\.githooks\/|\.github\/|(project\/\.claude\/|user\/skills\/).+\.(mjs|cjs|js|sh|ps1)$)/;

// A problem the check cannot read at all: the check fails on it, and logs it.
class Unreadable extends Error {}

const isTicket = (f) => ['high', 'critical'].includes(f.severity) || f.security === true || f.owner === true;

// git in the repo at root, started through safe-spawn (-C root, read-only); a failure is unreadable.
function git(root, args) {
	const r = safeSpawn.gitRead(root, args, { encoding: 'utf8' });
	if (r.status !== 0) throw new Unreadable(`git ${args[0]} failed: ${String(r.stderr).trim().split('\n')[0]}`);
	return r.stdout;
}

// The full sha a name resolves to as a commit, or null when it names none. A name that starts with - is never one.
function commitOf(root, name) {
	if (typeof name !== 'string' || !name || name.startsWith('-')) return null;
	const r = safeSpawn.gitRead(root, ['rev-parse', '--verify', '--quiet', `${name}^{commit}`], { encoding: 'utf8' });
	return r.status === 0 ? r.stdout.trim() : null;
}

// The range's end: HEAD, or for a merge whose first parent is PR_BASE (set by the Build record step) its second parent,
// the PR head, so the tests main gained are never charged to the patch.
function rangeEnd(root) {
	const base = process.env.PR_BASE;
	if (!base) return 'HEAD';
	const pb = commitOf(root, base);
	if (pb === null) throw new Unreadable(`PR_BASE ${base} is no commit here`);
	return commitOf(root, 'HEAD^2') !== null && commitOf(root, 'HEAD^1') === pb ? 'HEAD^2' : 'HEAD';
}

function versionOf(root) {
	try {
		return fs.readFileSync(path.join(root, 'VERSION'), 'utf8').trim();
	} catch (e) {
		throw new Unreadable(`cannot read VERSION: ${e.code || e.message}`);
	}
}

function readJson(file, rel) {
	let text;
	try {
		text = fs.readFileSync(file, 'utf8');
	} catch (e) {
		throw new Unreadable(`cannot read ${rel}: ${e.code || e.message}`);
	}
	try {
		return JSON.parse(text);
	} catch (e) {
		throw new Unreadable(`${rel} is not readable JSON: ${e.message.split('\n')[0]}`);
	}
}

// The tests of one file's text in order, [{ name, tags }], tags being the names its "// renamed from:" lines give (the
// comment block above it). They are read as the CI fix hook reads them (ci-fix.cjs startsOf), so a second test on a line
// and a .only, .skip, .todo or bracket form count too. A top-level loop that makes tests counts as one.
function testsIn(text) {
	const lines = text.replace(/\r\n/g, '\n').split('\n');
	const tagsAbove = (i) => {
		let head = i;
		while (head > 0 && /^\s*\/\//.test(lines[head - 1])) head--;
		return lines.slice(head, i).map((c) => RENAMED.exec(c)).filter(Boolean).map((m) => m[1]);
	};
	return startsOf(lines.join('\n')).map((s) => ({ name: s.name, tags: tagsAbove(s.i) }));
}

// How many tests of each name a list holds.
const countOf = (tests) => tests.reduce((m, t) => m.set(t.name, (m.get(t.name) || 0) + 1), new Map());

// The findings of the closeout file, id to severity; null when it is missing or unreadable (the check reports that).
export function findingsOf(root, version) {
	try {
		const co = JSON.parse(fs.readFileSync(path.join(root, 'docs', 'builds', `${version}.closeout.json`), 'utf8'));
		return new Map(co.findings.map((f) => [f.id, f.severity]));
	} catch {
		return null;
	}
}

// The files a build's own record may carry unlike the swept branch: a squash compare leaves them out.
// R1: one list of them, exported so the merge gate and the tests read the same paths (RECORD_PATHS).
export const RECORD_PATHS = (version) => [`docs/builds/${version}.closeout.json`, `docs/builds/${version}.json`, `docs/builds/${version}.cifix.jsonl`, `docs/builds/${version}.cutover.json`, 'docs/ledger/runs.jsonl', 'docs/ledger/findings.jsonl', 'docs/ledger/asks.jsonl', 'docs/ledger/findings.jsonl.archive.json', 'docs/ledger/asks.jsonl.archive.json', 'docs/ledger/archive/findings.jsonl.gz', 'docs/ledger/archive/asks.jsonl.gz', 'docs/rule-map.json', '.kit/project-map.json', 'CHANGELOG.md', 'VERSION'];
const recordFiles = (version) => new Set(RECORD_PATHS(version));

// What commit b changes against commit a: path -> its status, new mode and new blob. The paths in skip are left out.
function changesOf(root, a, b, skip) {
	const fields = git(root, ['-c', 'core.quotePath=false', 'diff-tree', '--no-renames', '-r', '-z', '--end-of-options', a, b]).split('\0');
	const out = new Map();
	for (let k = 0; k + 1 < fields.length; k += 2) {
		const [, mode, , blob, status] = fields[k].split(' ');
		if (!skip.has(fields[k + 1])) out.set(fields[k + 1], `${status} ${mode} ${blob}`);
	}
	return out;
}

const isAncestor = (root, a, b) => safeSpawn.gitRead(root, ['merge-base', '--is-ancestor', a, b], { encoding: 'utf8' }).status === 0;

function mergeBase(root, a, b) {
	const r = safeSpawn.gitRead(root, ['merge-base', a, b], { encoding: 'utf8' });
	if (r.status !== 0) throw new Unreadable(`no merge base of ${a} and ${b}`);
	return r.stdout.trim();
}

// What tip changed since it left the commit under, the record files left out.
const changedSince = (root, under, tip, skip) => changesOf(root, mergeBase(root, under, tip), tip, skip);

// A merge of main after the sweep brings main's own work, which is not this build's (K408). from is where a span starts
// and main is a commit of the main branch the build merged (the PR's base, or the commit under a squash), or null when
// none is known. Returns null without one, else { mb, fork }: mb is the newest commit of main that to holds, and fork is
// what from already held of it.
function mainsShare(root, from, to, main) {
	if (main === null) return null;
	const mb = mergeBase(root, main, to);
	return { mb, fork: mergeBase(root, from, mb) };
}

// The paths two sets of changes do not agree on.
const unlikePaths = (a, b) => [...new Set([...a.keys(), ...b.keys()])].filter((p) => a.get(p) !== b.get(p)).sort();

// K408: a squash merge puts one new commit on main in place of the swept branch, so the swept head is not in its history.
// The squash is then judged by content: outside the record files it changes exactly what the swept branch changed. No
// committed flag is trusted, and without the swept commits here nothing can be compared. The closeout commit is either
// the squash itself (it was inside the squashed branch) or a record-only commit right after it.
// Returns { squash, faults, differs }: squash is the squash commit, faults are final, and differs (a line, or null) says
// the squash does not show the swept branch by itself.
function squashOf(root, { version, rel, co, sweep, head, closeCommit, parent }) {
	const faults = [];
	const tree = git(root, ['rev-parse', '--verify', `${head}^{tree}`]).trim();
	if (!/^[0-9a-f]{40}$/.test(tree)) throw new Unreadable(`the swept head ${head} has no readable tree`);
	for (const [what, named] of [[`${rel} tree`, co.tree], ["the record's sweep.tree", sweep.tree]]) {
		if (named !== undefined && named !== tree) faults.push(`${what} is ${named}, but the swept head ${head} has tree ${tree}`);
	}
	const skip = recordFiles(version);
	// The paths where a commit's changes differ from the swept branch's changes since it left the commit under it; null
	// when the commit has no parent to compare against.
	const unlike = (commit) => {
		const under = commitOf(root, `${commit}^`);
		return under === null ? null : unlikePaths(changedSince(root, under, head, skip), changesOf(root, under, commit, skip));
	};
	const own = changesOf(root, parent, closeCommit, skip);
	const before = unlike(parent);
	let squash = parent;
	let paths = before;
	if (own.size > 0 && before !== null && before.length === 0) {
		faults.push(`the closeout commit ${closeCommit} after the squash also changes ${[...own.keys()].join(', ')}: it writes only record files`);
	} else if (own.size > 0) {
		squash = closeCommit;
		paths = unlike(closeCommit);
	}
	if (paths === null) faults.push(`the squash commit ${squash} has no parent to compare with the swept head ${head}`);
	let differs = null;
	if (paths !== null && paths.length > 0) {
		const more = paths.length > 10 ? ` and ${paths.length - 10} more` : '';
		differs = `the squash commit ${squash} differs from the swept head ${head} outside the record files: ${paths.slice(0, 10).join(', ')}${more}`;
	}
	return { squash, faults, differs };
}

// The blob a commit holds at a path, or null when it holds none.
function blobOf(root, commit, rel) {
	const r = safeSpawn.gitRead(root, ['rev-parse', '--verify', '--quiet', `${commit}:${rel}`], { encoding: 'utf8' });
	return r.status === 0 ? r.stdout.trim() : null;
}

// A real build commits fixes after its closeout commit, so its squash is not the swept head's content: it is judged by
// the branch tip it was made from (K408). That is the tip of a ref that holds the swept head, whose changes outside the
// record files and whose closeout, build and CI record files are the squash's own. Matching remote-tracking tips outrank
// local heads, so a local ref cannot stand in for a failing remote one. Returns each matching commit of that tier once.
function squashedTips(root, { version, head, squash }) {
	const under = commitOf(root, `${squash}^`);
	const skip = recordFiles(version);
	const want = changesOf(root, under, squash, skip);
	const records = ['closeout.json', 'json', 'cifix.jsonl'].map((kind) => `docs/builds/${version}.${kind}`);
	const matches = (tip) => records.every((rel) => blobOf(root, tip, rel) === blobOf(root, squash, rel)) && unlikePaths(want, changedSince(root, under, tip, skip)).length === 0;
	const refs = git(root, ['for-each-ref', '--format=%(objectname) %(refname)', `--contains=${head}`, 'refs/remotes', 'refs/heads']).split('\n').filter(Boolean).map((l) => l.split(' '));
	for (const tier of ['refs/remotes/', 'refs/heads/']) {
		const found = [...new Set(refs.filter(([, name]) => name.startsWith(tier)).map(([sha]) => sha))].filter(matches);
		if (found.length > 0) return found;
	}
	return [];
}

// The closeout commit of a squashed branch tip, held to the unsquashed rule: one commit after the swept head touches the
// closeout file, and the swept head is its parent. With that one commit, the tip's closeout file (the squash's own, by
// the tip match) is the one it wrote. Returns the problems.
function branchClose(root, rel, head, tip) {
	const commits = git(root, ['log', '--format=%H', `${head}..${tip}`, '--', rel]).split('\n').filter(Boolean);
	if (commits.length === 0) return [`${rel} is not committed after the swept head ${head} on the squashed branch tip ${tip}`];
	const problems = [];
	if (commits.length > 1) problems.push(`${rel} has ${commits.length} commits up to the squashed branch tip ${tip}: only its one closeout commit may touch it`);
	const close = commits[commits.length - 1];
	const parent = commitOf(root, `${close}^`);
	if (parent !== head) problems.push(`the closeout commit ${close} has parent ${parent || 'none'}, but ${rel} names head ${head}: nothing may land between them`);
	return problems;
}

const LEVELS = ['critical', 'high', 'medium', 'low'];
// The severity a sweep line names, read as scripts/build-record.mjs openAboveLow reads it ('' when it names none).
function levelIn(text) {
	const m = /\bsweep\s+([CHML])\d+\b/i.exec(text) || /\bsweep\s+(critical|high|medium|low)\b/i.exec(text) || /\((critical|high|medium|low)\b/i.exec(text) || /^(critical|high|medium|low)\b/i.exec(text);
	return m ? ({ c: 'critical', h: 'high', m: 'medium', l: 'low' }[m[1].toLowerCase()] || m[1].toLowerCase()) : '';
}

// The texts of <version>.next.jsonl that are still open: not a "fixed:" row, and closed by no later "fixed: <text>" row.
function openRows(root, version) {
	const file = path.join(root, 'docs', 'builds', `${version}.next.jsonl`);
	if (!fs.existsSync(file)) return [];
	const rows = fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).map((l) => {
		try {
			return String(JSON.parse(l).text || '').trim();
		} catch {
			return '';
		}
	});
	return rows.filter((t, i) => !/^fixed:/i.test(t) && !rows.slice(i + 1).some((r) => /^fixed:/i.test(r) && r.replace(/^fixed:\s*/i, '') === t));
}

// K516: each severity the record's sweep declares is accounted for: the closeout lists no more than that, and the
// closeout with the accepted, deferred and open next.jsonl lines lists no fewer. A finding listed in two of them counts
// twice, so a declared count can be that much too high (a known limit).
function countProblems(root, version, rel, co, sweep) {
	const declared = sweep.findings;
	if (!declared || typeof declared !== 'object') return [];
	const listOf = (x) => (Array.isArray(x) ? x.filter((t) => typeof t === 'string') : []);
	const levels = [...listOf(sweep.accepted), ...listOf(sweep.deferred), ...openRows(root, version)].map(levelIn);
	const problems = [];
	for (const level of LEVELS) {
		const listed = co.findings.filter((f) => f.severity === level).length;
		const said = Number(declared[level] ?? 0);
		const elsewhere = levels.filter((l) => l === level).length;
		if (listed <= said && said <= listed + elsewhere) continue;
		const gap = listed > said ? `${listed - said} more listed than declared` : `${said - listed - elsewhere} unaccounted for`;
		problems.push(`${level} findings: the record's sweep declares ${said}, ${rel} lists ${listed} and the accepted, deferred and open next.jsonl lines hold ${elsewhere}: ${gap}`);
	}
	return problems;
}

// The tests, and the new script, hook or CI files, that the commits after from up to to add, main's own left out. shared
// names each key that stands for two or more new tests.
function addedIn(root, from, to, main) {
	const share = mainsShare(root, from, to, main);
	// -z with quotePath off: a non-ASCII name comes back whole, never as a quoted "\303..." path no show could read.
	const fields = git(root, ['-c', 'core.quotePath=false', 'diff', '--name-status', '-z', '-M', from, to]).split('\0');
	if (fields[fields.length - 1] === '') fields.pop();
	const changed = [];
	for (let k = 0; k < fields.length;) {
		const n = fields[k][0] === 'R' || fields[k][0] === 'C' ? 3 : 2;
		changed.push(fields.slice(k, k + n));
		k += n;
	}
	for (const p of changed.flat()) {
		if (p.startsWith('"')) throw new Unreadable(`git gave the quoted path ${p}: the closeout check cannot read it`);
	}
	const testsAt = (commit, at) => (blobOf(root, commit, at) === null ? [] : testsIn(git(root, ['show', `${commit}:${at}`])));
	const fresh = [];
	const shared = [];
	for (const parts of changed) {
		const status = parts[0];
		const at = parts[parts.length - 1];
		if (status === 'D' || !TEST_FILE.test(at)) continue;
		const now = testsIn(git(root, ['show', `${to}:${at}`]));
		// A renamed file's tests are new under their new path; an edited file's tests are new when its old version has fewer
		// of their name.
		const was = status === 'M' ? testsIn(git(root, ['show', `${from}:${at}`])) : [];
		const had = countOf(was);
		const has = countOf(now);
		// A "renamed from" tag exempts one new test for each test of that name the file lost.
		const lost = new Map([...had].map(([name, n]) => [name, n - (has.get(name) || 0)]));
		// What main brought of a name: the tests its newest merged commit holds above both what the fork and the start held.
		const brought = new Map();
		if (share !== null) {
			const fork = countOf(testsAt(share.fork, at));
			for (const [name, n] of countOf(testsAt(share.mb, at))) brought.set(name, n - Math.max(fork.get(name) || 0, had.get(name) || 0));
		}
		const take = (counts, name) => {
			if (!(counts.get(name) > 0)) return false;
			counts.set(name, counts.get(name) - 1);
			return true;
		};
		const kept = new Map(had);
		const made = [];
		for (const t of now) {
			if (take(kept, t.name) || t.tags.some((tag) => take(lost, tag)) || take(brought, t.name)) continue;
			made.push({ name: t.name });
		}
		for (const [name, n] of countOf(made)) {
			fresh.push(`${at}::${name}`);
			if (n > 1) shared.push({ key: `${at}::${name}`, n });
		}
	}
	// A new file main added since the fork, held here as main has it, is main's.
	const mains = (p) => share !== null && blobOf(root, share.fork, p) === null && blobOf(root, share.mb, p) !== null && blobOf(root, share.mb, p) === blobOf(root, to, p);
	const added = changed.filter((p) => p[0] === 'A' || p[0].startsWith('R')).map((p) => p[p.length - 1]).filter((p) => NEW_KIND.test(p) && !mains(p));
	return { fresh, shared, added };
}

// Each new test and file of the spans needs its own ticket; the spans share the tickets. A span is [from, to, main].
// C5b: a test written after the sweep needs a ticket OR one recorded 1-reviewer delta-review of sweepSha..to, a code
// review of just that range (not a second full sweep). The record names it: sweep.deltaReview = {from, to, reviewers: 1,
// outcome: 'pass'}, from being the swept commit and to a commit the range ends at. Returns { reviewed, problems }:
// reviewed is the set of new tests the review's range holds.
function deltaReviewOf(root, rec, end) {
	const dr = rec.sweep && rec.sweep.deltaReview;
	if (dr === undefined || dr === null) return { reviewed: new Set(), problems: [] };
	const bad = (why) => ({ reviewed: new Set(), problems: [`sweep.deltaReview ${why}`] });
	if (typeof dr !== 'object') return bad('is not an object {from, to, reviewers, outcome}');
	if (dr.reviewers !== 1) return bad(`names ${JSON.stringify(dr.reviewers)} reviewers: a delta-review is exactly 1`);
	if (dr.outcome !== 'pass') return bad(`has outcome ${JSON.stringify(dr.outcome)}: only a pass covers new tests`);
	const from = commitOf(root, dr.from);
	const to = commitOf(root, dr.to);
	if (from === null || from !== commitOf(root, rec.sweep.commit)) return bad(`from ${dr.from} is not the swept commit ${rec.sweep.commit}`);
	if (to === null) return bad(`to ${dr.to} is no commit here`);
	if (!isAncestor(root, from, to) || !isAncestor(root, to, end)) return bad(`range ${dr.from}..${dr.to} is not a span of this branch after the sweep`);
	return { reviewed: new Set(addedIn(root, from, to, null).fresh), problems: [] };
}

function ticketProblems(root, rec, ticketIds, spans, reviewed = new Set()) {
	const found = spans.map(([from, to, main]) => addedIn(root, from, to, main));
	const fresh = [...new Set(found.flatMap((f) => f.fresh))].sort();
	const added = [...new Set(found.flatMap((f) => f.added))];
	const problems = found.flatMap((f) => f.shared).map((s) => `${s.key}: ${s.n} new tests share the name; one ticket cannot cover two, so give each its own name`);
	// A fix row is a sweep.fixes row, where the test check (A7) wants a test written after the sweep named, or an item
	// that names its finding.
	const rows = [...(Array.isArray(rec.items) ? rec.items : []), ...(Array.isArray(rec.sweep.fixes) ? rec.sweep.fixes : [])].filter((it) => it && typeof it === 'object');
	const namesOf = (it) => [...(typeof it.test === 'string' ? [it.test] : []), ...(Array.isArray(it.tests) ? it.tests : [])];
	const filesOf = (it) => (Array.isArray(it.files) ? it.files : []);
	const freshSet = new Set(fresh);
	const addedSet = new Set(added);
	const defer = (key) => `remove the test and defer it: node user/kit-tools/closeout.mjs defer "${key}"`;
	for (const key of fresh) {
		if (reviewed.has(key)) continue;
		const named = rows.filter((it) => namesOf(it).includes(key));
		if (named.length === 0) problems.push(`${key} is a new test with no ticket: name it in one fix row whose finding is a ticket, record a 1-reviewer sweep.deltaReview of the swept commit..the commit that holds it, or ${defer(key)}`);
		else if (named.length > 1) problems.push(`${key} is named by ${named.length} fix rows: a new test needs one ticket`);
		else if (!ticketIds.has(named[0].finding)) problems.push(`${key} is named by fix row ${named[0].id} for ${named[0].finding}, which is no ticket: ${defer(key)}`);
	}
	for (const it of rows) {
		const n = namesOf(it).filter((k) => freshSet.has(k)).length;
		if (n > 1) problems.push(`fix row ${it.id} for ${it.finding} names ${n} new tests: each new test needs its own ticket`);
	}
	for (const file of added) {
		const named = rows.filter((it) => filesOf(it).includes(file));
		if (!named.some((it) => ticketIds.has(it.finding))) problems.push(`${file} is a new script, hook or CI file no ticket's fix row names: name it in a fix row whose finding is a ticket`);
	}
	// A ticket covers one new test or one new file: a second fix row on it is a fault.
	const uses = new Map();
	for (const it of rows) {
		if (!ticketIds.has(it.finding)) continue;
		if (namesOf(it).some((k) => freshSet.has(k)) || filesOf(it).some((p) => addedSet.has(p))) uses.set(it.finding, (uses.get(it.finding) || 0) + 1);
	}
	for (const [id, n] of uses) {
		if (n > 1) problems.push(`ticket ${id} is used by ${n} fix rows: a ticket covers one new test or file`);
	}
	return problems;
}

// Every problem with the closeout of the repo at root, as plain lines; none when it is clean.
function problemsIn(root) {
	if (git(root, ['rev-parse', '--is-shallow-repository']).trim() === 'true') {
		return ['the clone is shallow: the closeout check reads the whole history (git fetch --unshallow)'];
	}
	const version = versionOf(root);
	const rec = readJson(path.join(root, 'docs', 'builds', `${version}.json`), `docs/builds/${version}.json`);
	if (!rec || typeof rec !== 'object') throw new Unreadable(`docs/builds/${version}.json is not a JSON object`);
	const rel = `docs/builds/${version}.closeout.json`;
	// A closeout file with no sweep in the record is a record whose sweep block was taken out after it; nothing is owed
	// only when neither exists.
	if (!rec.sweep) return fs.existsSync(path.join(root, rel)) ? [`${rel} exists but docs/builds/${version}.json has no sweep block: restore the record's sweep`] : [];
	if (!fs.existsSync(path.join(root, rel))) return [`${rel} is missing: a record with a sweep needs its closeout file, committed once`];
	const co = readJson(path.join(root, rel), rel);
	if (!co || typeof co !== 'object' || !Array.isArray(co.findings) || !Array.isArray(co.tickets)) {
		throw new Unreadable(`${rel} needs a findings list and a tickets list`);
	}
	const problems = [];
	if (co.version !== version) problems.push(`${rel} says version ${co.version}, VERSION says ${version}`);
	const head = commitOf(root, co.head);
	if (head === null || head !== commitOf(root, rec.sweep.commit)) problems.push(`${rel} names head ${co.head}, the record's sweep names ${rec.sweep.commit}`);
	const end = rangeEnd(root);
	const commits = git(root, ['log', '--format=%H', end, '--', rel]).split('\n').filter(Boolean);
	if (commits.length === 0) return [...problems, `${rel} is not committed: its one closeout commit writes it`];
	if (commits.length > 1) problems.push(`${rel} has ${commits.length} commits: only its one closeout commit may touch it`);
	const closeCommit = commits[commits.length - 1];
	const parent = commitOf(root, `${closeCommit}^`);
	// Only a swept head that is not in this history can have been squashed away.
	const squashed = parent !== null && head !== null && head === commitOf(root, rec.sweep.commit) && !isAncestor(root, head, end);
	let squash = null;
	// The branch tips a squash is judged by when it does not show the swept branch by itself.
	let tips = [];
	if (squashed) {
		const found = squashOf(root, { version, rel, co, sweep: rec.sweep, head, closeCommit, parent });
		// The later checks start at a proven squash; with none proven there is no start they could trust.
		if (found.faults.length > 0) return [...problems, ...found.faults, ...(found.differs === null ? [] : [found.differs])];
		squash = found.squash;
		if (found.differs !== null) {
			// Only a closeout commit inside the squash has a branch to be judged by.
			if (squash !== closeCommit) return [...problems, `${found.differs}; the closeout commit was made after the squash, so there is no branch tip to judge by: it passes only when the squash matches the swept head`];
			tips = squashedTips(root, { version, head, squash });
			// GitHub keeps refs/pull/<number>/head after the PR's branch is deleted.
			if (tips.length === 0) return [...problems, `${found.differs}; no ref under refs/remotes or refs/heads holds the squashed branch tip: fetch it (git fetch origin pull/<PR number>/head:refs/remotes/origin/pr-<PR number>)`];
		} else if (squash === closeCommit) {
			// A squash equal to the swept head still hides the branch's history: when the branch is here, it is judged too.
			// With no branch tip left (a deleted PR branch) content equality is all there is to read, and it passes.
			tips = squashedTips(root, { version, head, squash });
		}
	} else if (parent === null || parent !== head) {
		// Nothing may land between the swept head and the closeout commit: its parent must be that head.
		problems.push(`the closeout commit ${closeCommit} has parent ${parent || 'none'}, but ${rel} names head ${co.head}: nothing may land between them`);
	}

	// The flags decide a ticket; a tickets list that disagrees with them is a fault naming the id.
	const ticketIds = new Set(co.findings.filter(isTicket).map((f) => f.id));
	for (const id of ticketIds) {
		if (!co.tickets.includes(id)) problems.push(`${id} is a ticket (high or critical, security or owner) but ${rel} tickets does not list it`);
	}
	for (const id of co.tickets) {
		if (!ticketIds.has(id)) problems.push(`${id} is listed in ${rel} tickets but is no ticket: not high or critical, not security, not owner`);
	}
	problems.push(...countProblems(root, version, rel, co, rec.sweep));

	// A span starts at the swept head, so what the closeout commit itself adds needs its ticket too. After a proven squash
	// it starts at the closeout commit, so main's own changes are never charged to this build: that commit is then the
	// squash, judged by content or by its branch tips, or it writes record files only. Each tip adds its branch's span
	// from the swept head and shares the tickets with what follows the squash. What a merge of main brought is not the
	// build's: main is the PR's base (PR_BASE) before a squash, and the commit under the squash for a branch tip.
	// Before a squash, every commit the build made after the sweep holds the closeout commit. One of them named in
	// PR_BASE would excuse the build's own work, so such a value is read as no PR_BASE at all.
	const named = commitOf(root, process.env.PR_BASE);
	const own = squash === null && named !== null && isAncestor(root, closeCommit, named);
	const prBase = own ? null : named;
	const main = squash === null ? prBase : null;
	const underSquash = squash === null ? null : commitOf(root, `${squash}^`);
	const after = [squash === null && head !== null ? head : closeCommit, end, main];
	const delta = deltaReviewOf(root, rec, end);
	problems.push(...delta.problems);
	if (tips.length === 0) problems.push(...ticketProblems(root, rec, ticketIds, [after], delta.reviewed));
	for (const tip of tips) {
		problems.push(...branchClose(root, rel, head, tip), ...ticketProblems(root, rec, ticketIds, [[head, tip, underSquash], after], delta.reviewed));
	}
	// K399 U21 (RESULT 2.5): the CI diagnoses and the gate numbers of the range after the swept head.
	const cf = cifixOf(root, version);
	if (cf !== null) {
		problems.push(...cifixLineProblems(root, cf));
		for (const tip of tips) problems.push(...pairProblems(root, cf, head, tip, new Set(), underSquash));
		// After a proven squash, the squash and its closeout commit are already judged: they are read for their cifix lines
		// and paired with none, and main's earlier commits are not this build's. The gate check there starts at the squash.
		problems.push(...pairProblems(root, cf, squash === null ? head : `${squash}^`, end, new Set(squash === null ? [] : [squash, closeCommit]), main));
	}
	if (head !== null) {
		const owned = cf ? cf.lines : [];
		for (const tip of tips) problems.push(...gateProblems(root, head, tip, owned, underSquash));
		// Compare from head (excluding main's own changes when PR_BASE is set) so CI with PR_BASE and local runs without
		// PR_BASE catch the same post-sweep gate loosenings, while still comparing from PR_BASE (or a branch PR_BASE).
		const bases = squash !== null
			? [[prBase || squash, null]]
			: [[head, prBase], ...(prBase ? [[prBase, null]] : []), ...(own ? [[named, null]] : [])];
		// A grant is bound to the swept head, so a PR_BASE run (which also compares from main) names it as the canonical base.
		const bindBase = squash === null ? head : null;
		for (const [base, baseMain] of bases) problems.push(...gateProblems(root, base, end, owned, baseMain, bindBase));
	}
	// Two tips of one tier may share a fault: it is told once.
	return [...new Set(problems)];
}

const CAUSES = ['code', 'pin', 'env'];
const isPasskeyGrant = (grant) => typeof grant === 'string' && grant.startsWith('m7:');
// The proof ci-fix.mjs wrote into a line: a passkey m7 receipt or a legacy session pop-up proof.
const proofOk = (line, acts, grant) => {
	const p = line.proof;
	if (!p || typeof p !== 'object' || p.id !== grant || !acts.includes(p.act) || !Number.isFinite(p.at)) return false;
	if (isPasskeyGrant(grant) || p.kind === 'm7') {
		return p.kind === 'm7' && isPasskeyGrant(grant) && !!p.receipt && typeof p.receipt === 'object';
	}
	return typeof p.session === 'string' && p.session !== '';
};
const YES_LABEL = /^yes(\s*\(recommended\))?$/i;
const ISO_TS = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?(?:Z|[+-]\d{2}:\d{2})$/;
const squashText = (s) => String(s).replace(/\r\n?/g, '\n').replace(/[ \t]+/g, ' ').replace(/ ?\n ?/g, '\n').trim();
const codeSpans = (q) => [...String(q || '').matchAll(/`([^`]+)`/g)].map((m) => squashText(m[1]));
// The 4h window of an Owner-signed kit-grant/3 only: it is bound to (branch, baseSha, hunkSha) and to a ci-fix gate-yes act, so it
// outlives the 60m pop-up window for the one gate hunk it names and nothing else. The brain transcript, kit-grant/2, the push
// check and the tool lift all keep 60m, so the longer window never reaches a grant that carries no binding.
export const SESSION_GRANT_TTL_MS = 4 * 60 * 60 * 1000;
const SHA40_RE = /^[0-9a-f]{40}$/i;
const SHA64_RE = /^[0-9a-f]{64}$/i;
const isBoundGrant = (g) => Boolean(g && (g.schema === 'kit-grant/3' || g.branch !== undefined || g.baseSha !== undefined || g.headSha !== undefined || g.hunkSha !== undefined || g.bindFile !== undefined));
function isCanonicalCloseoutRelPath(p) {
	if (typeof p !== 'string' || p.length === 0 || p.length > 512) return false;
	if (p !== p.trim() || p.startsWith('/') || p.endsWith('/') || p.includes('\\') || p.includes('//')) return false;
	if (/^[A-Za-z]:/.test(p) || /[\x00-\x1f\x7f]/.test(p)) return false;
	const parts = p.split('/');
	if (!parts.every((seg) => seg.length > 0 && seg !== '.' && seg !== '..')) return false;
	return path.posix.normalize(p) === p;
}
function parseCifixGateActFile(act) {
	const sq = squashText(act || '');
	const m = /^ci-fix\s+gate-yes\s+([^:\s]+):([\s\S]+)$/.exec(sq);
	if (!m || !m[2].trim()) return '';
	return isCanonicalCloseoutRelPath(m[1]) ? m[1] : '';
}
const isBoundCifixAct = (act) => Boolean(parseCifixGateActFile(act));
const kitGrantHash = (g) => {
	const base = [g.id, g.session, g.provider || '', g.conversationId || '', g.tool, g.act, g.card, g.at];
	if (isBoundGrant(g)) return crypto.createHash('sha256').update(JSON.stringify(['kit-grant/3', ...base, String(g.branch || ''), String(g.baseSha || ''), String(g.hunkSha || ''), String(g.bindFile || '')])).digest('hex');
	return crypto.createHash('sha256').update(JSON.stringify(['kit-grant/2', ...base])).digest('hex');
};
function persistGrantRevocation(root, grantKey, atMs) {
	try {
		const ownerYes = require('./owner-yes.cjs');
		const claudeHome = ownerYes.home();
		if (!claudeHome || !path.isAbsolute(claudeHome) || isInsideRoot(claudeHome, root)) return;
		if (typeof ownerYes.revokeGrant === 'function' && String(grantKey || '').trim()) {
			ownerYes.revokeGrant(claudeHome, String(grantKey).trim(), { at: atMs, reason: 'transcript-no-revocation' });
		}
	} catch { /* best-effort tombstone persistence */ }
}
function hasPersistentRevocation(root, grantKey) {
	try {
		const ownerYes = require('./owner-yes.cjs');
		const claudeHome = ownerYes.home();
		if (!claudeHome || !path.isAbsolute(claudeHome) || isInsideRoot(claudeHome, root)) return false;
		const dir = path.join(claudeHome, 'kit-grants');
		if (!fs.existsSync(dir) || ownerYes.throughLink(dir)) return false;
		const key = String(grantKey || '').trim();
		if (!key) return false;
		if (/^[0-9a-f]{32,64}$/i.test(key) && fs.existsSync(path.join(dir, `${key.toLowerCase()}.revoked`))) return true;
		if (typeof ownerYes.cardTombstoneName === 'function' && /^[A-Za-z0-9_.:-]{1,200}$/.test(key) && fs.existsSync(path.join(dir, ownerYes.cardTombstoneName(key)))) return true;
		for (const fname of fs.readdirSync(dir).filter((n) => ownerYes.GRANT_FILE.test(n)).sort()) {
			try {
				const g = JSON.parse(fs.readFileSync(path.join(dir, fname), 'utf8'));
				if (!g || typeof g !== 'object') continue;
				if (g.id === key || g.hash === key || g.card === key) {
					if (ownerYes.isGrantRevoked && ownerYes.isGrantRevoked(dir, g)) return true;
				}
			} catch { /* skip unreadable */ }
		}
	} catch { /* unreadable grants dir */ }
	return false;
}

/** The branch HEAD is on, or '' on a detached HEAD (a bound grant never matches one). */
export function currentBranch(root) {
	const r = safeSpawn.gitRead(root, ['rev-parse', '--abbrev-ref', 'HEAD'], { encoding: 'utf8' });
	if (r.status !== 0) return '';
	const b = r.stdout.trim();
	return b && b !== 'HEAD' ? b : '';
}

// The gate lines of file at rev that share the key of lineText (numbers masked), as sorted texts; with no key (lineText is no
// gate line) the whole blob stands in. null when the file is not there.
function gateKeyLinesAt(root, rev, file, lineText) {
	const r = safeSpawn.gitRead(root, ['show', `${rev}:${file}`], { encoding: 'utf8' });
	if (r.status !== 0) return null;
	const gl = gateLine(file, lineText);
	const key = gl ? gl.key : '';
	return { key, lines: r.stdout.replace(/\r\n/g, '\n').split('\n').map((l) => gateLine(file, l)).filter((g) => g && (!key || g.key === key)).map((g) => g.text).sort() };
}

// Whether two revisions hold the same gate lines of that key, so a grant bound at one is canonical at the other.
function sameGateKeyLines(root, revA, revB, file, lineText) {
	void lineText;
	const ba = blobOf(root, revA, file);
	const bb = blobOf(root, revB, file);
	return Boolean(ba && bb && ba === bb);
}

/**
 * The hash a bound grant signs: the gate lines of one key in a file as the base holds them and as the end holds them.
 *
 * Args:
 *     root: the repo
 *     base: the commit the grant is bound to
 *     end: the commit the gate change is judged at
 *     file: the gate file
 *     lineText: the changed gate line (its key picks the lines)
 *
 * Returns:
 *     64-hex SHA-256, or '' when base or end names no commit or the file is missing at either
 */
export function computeGateHunkSha(root, base, end, file, lineText) {
	void lineText;
	const baseSha = commitOf(root, base);
	const endSha = commitOf(root, end);
	if (!baseSha || !endSha || !isCanonicalCloseoutRelPath(file)) return '';
	if (safeSpawn.gitRead(root, ['cat-file', '-e', `${baseSha}:${file}`], { encoding: 'utf8' }).status !== 0) return '';
	if (safeSpawn.gitRead(root, ['cat-file', '-e', `${endSha}:${file}`], { encoding: 'utf8' }).status !== 0) return '';
	const diffRes = safeSpawn.gitRead(root, ['diff', '--no-color', '--no-ext-diff', '--no-textconv', '--full-index', '--src-prefix=a/', '--dst-prefix=b/', baseSha, endSha, '--', String(file)], { encoding: 'utf8' });
	if (diffRes.status !== 0) return '';
	return crypto.createHash('sha256').update(String(diffRes.stdout || ''), 'utf8').digest('hex');
}

function isInsideRoot(candidate, root) {
	if (!candidate || !root) return false;
	const norm = (p) => {
		const r = path.resolve(p);
		return process.platform === 'win32' ? r.toLowerCase() : r;
	};
	const rel = path.relative(norm(root), norm(candidate));
	return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

// Locate a T3/Antigravity brain transcript for session id safely (symlink-checked via agy-adapter.cjs).
// Canonical account home roots are checked before ANTIGRAVITY_APP_DATA, and relative or in-repo env overrides are refused.
function brainTranscriptFor(sid, root = '') {
	if (!sid || typeof sid !== 'string') return '';
	let resolveBrainTranscript;
	try { ({ resolveBrainTranscript } = require('./agy-adapter.cjs')); } catch { return ''; }
	if (typeof resolveBrainTranscript !== 'function') return '';
	const homeDir = os.homedir();
	const bases = [path.join(homeDir, '.gemini', 'antigravity')];
	const t3Agy = path.join(homeDir, '.t3', 'userdata', 'providers', 'antigravity');
	try {
		const st = fs.lstatSync(t3Agy);
		if (st.isDirectory() && !st.isSymbolicLink()) {
			for (const entry of fs.readdirSync(t3Agy).sort()) {
				const cand = path.join(t3Agy, entry, 'antigravity-acp');
				try {
					const cst = fs.lstatSync(cand);
					if (cst.isDirectory() && !cst.isSymbolicLink()) bases.push(cand);
				} catch { /* skip unreadable subdir */ }
			}
		}
	} catch { /* no T3 antigravity userdata */ }
	const envAppData = process.env.ANTIGRAVITY_APP_DATA;
	if (envAppData && path.isAbsolute(envAppData) && !isInsideRoot(envAppData, root)) bases.push(envAppData);
	for (const appDataDir of bases) {
		const found = resolveBrainTranscript(sid, { appDataDir, homeDir, env: process.env });
		if (found) return found;
	}
	return '';
}

// Parse an Antigravity/T3 brain transcript JSONL for the latest answered ask_question / AskUserQuestion pop-up matching acts.
// NG #93: source==="MODEL" rows are NEVER trusted, and any Yes strictly requires ownerYes.YES_RECORD(e).
function brainPopUpAnswer(file, acts, now = Date.now()) {
	let lines;
	let ownerYes;
	try {
		ownerYes = require('./owner-yes.cjs');
		lines = ownerYes.tailLines(file);
	} catch { return null; }
	const freshMs = Number.isFinite(ownerYes.FRESH_MS) ? ownerYes.FRESH_MS : 60 * 60 * 1000;
	const skewMs = Number.isFinite(ownerYes.SKEW_MS) ? ownerYes.SKEW_MS : 30 * 1000;
	const parseIso = (ts) => (typeof ts === 'string' && ISO_TS.test(ts) ? Date.parse(ts) : NaN);
	const isModelRow = (e) => typeof e.source === 'string' && e.source.trim().toUpperCase() === 'MODEL';
	const want = acts.map((a) => ({ raw: a, norm: squashText(a) }));
	const asked = new Map();
	let best = null;
	const recordAnswer = (callId, entry, answers, at, hasHumanYesRecord, isExplicitDeny) => {
		const qs = entry && entry.questions;
		if (!Array.isArray(qs) || !answers || typeof answers !== 'object' || !Number.isFinite(at)) return;
		if (Number.isFinite(entry.at) && at < entry.at) return;
		const withinWindow = now >= at - skewMs && now - at <= freshMs;
		for (const [k, q] of qs.entries()) {
			if (!q || typeof q.question !== 'string') continue;
			const labels = (Array.isArray(q.options) ? q.options : []).map((o) => (typeof o === 'string' ? o : String((o && o.label) || '')));
			const answer = Array.isArray(answers) ? String(answers[k] ?? '') : String(answers[q.question] ?? '');
			const twin = qs.filter((x) => x && x.question === q.question).length > 1;
			const qActs = codeSpans(q.question);
			const matched = want.find((w) => qActs.includes(w.norm));
			if (!matched) continue;
			const id = qs.length > 1 ? `${callId}_q${k}` : String(callId);
			const hasNoLabel = labels.some((l) => /^no\b/i.test(l));
			const rawYes = !isExplicitDeny && !twin && hasNoLabel && YES_LABEL.test(answer) && labels.includes(answer) && qActs.length === 1;
			const revokingAnswer = !rawYes;
			const isYes = rawYes && hasHumanYesRecord && withinWindow;
			const expiredYes = rawYes && hasHumanYesRecord && !withinWindow;
			const unverifiedYes = rawYes && !hasHumanYesRecord;
			if (!best || (at >= best.at && !(best.revokingAnswer && unverifiedYes))) {
				best = { yes: isYes, expired: expiredYes, revokingAnswer, explicitNo: revokingAnswer, unverifiedYes, id, at, act: matched.raw };
			}
		}
	};
	for (const raw of lines) {
		if (!raw) continue;
		let e;
		try { e = JSON.parse(raw); } catch { continue; }
		if (!e || typeof e !== 'object' || e.isSidechain || isModelRow(e)) continue;
		// Antigravity/T3 native tool_call / tool_result rows: require a prior ask_question call, matching non-empty call_id, and ISO timestamp.
		const isNativeAsk = (e.type === 'tool_call' || e.type === 'assistant' || e.role === 'assistant' || (e.toolCall && typeof e.toolCall === 'object')) && e.type !== 'tool_result' && e.role !== 'tool';
		const topName = String(e.name || (e.toolCall && e.toolCall.name) || '');
		const topCallId = e.id || (e.toolCall && e.toolCall.id) || '';
		const topArgs = e.args || e.input || (e.toolCall && e.toolCall.args);
		if (isNativeAsk && (topName === 'ask_question' || topName === 'AskUserQuestion') && typeof topCallId === 'string' && topCallId.trim() !== '' && topCallId === topCallId.trim() && topArgs && typeof topArgs === 'object' && topArgs.answers === undefined && Array.isArray(topArgs.questions) && topArgs.questions.length > 0) {
			const askAt = parseIso(e.timestamp);
			if (Number.isFinite(askAt) && !asked.has(topCallId)) {
				asked.set(topCallId, { questions: topArgs.questions, at: askAt, native: true, answered: false });
			}
		}
		const resCallId = e.call_id || e.callId || e.tool_use_id || '';
		const resName = e.name || (e.toolCall && e.toolCall.name) || '';
		const topAnswers = e.answers || (e.toolUseResult && e.toolUseResult.answers) || (e.response && e.response.answers);
		if (e.type === 'tool_result' && typeof resCallId === 'string' && resCallId.trim() !== '' && asked.has(resCallId)) {
			const entry = asked.get(resCallId);
			const isDeny = e.isError === true || Boolean(e.error) || e.rejected === true || e.decision === 'deny' || Boolean(e.permissionDecision && !ownerYes.YES_RECORD(e));
			const hasAnswers = Boolean(topAnswers && typeof topAnswers === 'object');
			if (entry.native && !entry.answered && (!resName || resName === 'ask_question' || resName === 'AskUserQuestion') && (hasAnswers || isDeny)) {
				const at = parseIso(e.timestamp);
				if (Number.isFinite(at)) {
					entry.answered = true;
					const hasYesRec = !isDeny && Boolean(ownerYes.YES_RECORD(e));
					recordAnswer(resCallId, entry, hasAnswers ? topAnswers : {}, at, hasYesRec, isDeny);
				}
			}
		}
		// Claude-compatible message.content blocks.
		const blocks = e.message && Array.isArray(e.message.content) ? e.message.content : [];
		for (const b of blocks) {
			if (!b || typeof b !== 'object') continue;
			if (b.type === 'tool_use' && (b.name === 'AskUserQuestion' || b.name === 'ask_question') && e.type === 'assistant' && typeof b.id === 'string' && b.id.trim() !== '' && b.input && typeof b.input === 'object' && b.input.answers === undefined && Array.isArray(b.input.questions) && b.input.questions.length > 0) {
				const askAt = e.timestamp !== undefined ? parseIso(e.timestamp) : NaN;
				if (!asked.has(b.id)) asked.set(b.id, { questions: b.input.questions, at: askAt, native: false, answered: false });
			}
			if (b.type === 'tool_result' && e.type === 'user' && typeof b.tool_use_id === 'string' && asked.has(b.tool_use_id)) {
				const entry = asked.get(b.tool_use_id);
				const r = e.toolUseResult || {};
				const isDeny = e.isError === true || b.is_error === true || Boolean(e.error) || e.rejected === true || e.decision === 'deny' || Boolean(e.permissionDecision && !ownerYes.YES_RECORD(e));
				const hasAnswers = Boolean(r.answers && typeof r.answers === 'object');
				if (entry.native || entry.answered || (!hasAnswers && !isDeny)) continue;
				const at = parseIso(e.timestamp);
				if (Number.isFinite(at)) {
					entry.answered = true;
					const hasYesRec = !isDeny && Boolean(ownerYes.YES_RECORD(e));
					recordAnswer(b.tool_use_id, entry, hasAnswers ? r.answers : {}, at, hasYesRec, isDeny);
				}
			}
		}
	}
	return best;
}

// Verify a hash-checked T3/Antigravity owner grant file under <claudeHome>/kit-grants/ when ~/.claude/projects lacks a transcript.
// binding is { branch, baseSha, hunkSha } as this checkout computes it, or null (attempt 2, no gate hunk): a kit-grant/3 then never matches.
export function kitGrantProof(sid, line, acts, grant, root = '', now = Date.now(), binding = null) {
	let ownerYes;
	try { ownerYes = require('./owner-yes.cjs'); } catch { return false; }
	if (!ownerYes.CONVERSATION_ID.test(String(sid || ''))) return false;
	const claudeHome = ownerYes.home();
	if (!claudeHome || !path.isAbsolute(claudeHome) || isInsideRoot(claudeHome, root)) return false;
	const freshMs = Number.isFinite(ownerYes.FRESH_MS) ? ownerYes.FRESH_MS : 60 * 60 * 1000;
	const skewMs = Number.isFinite(ownerYes.SKEW_MS) ? ownerYes.SKEW_MS : 30 * 1000;
	const dir = path.join(claudeHome, 'kit-grants');
	try {
		if (ownerYes.throughLink(dir) || !fs.lstatSync(dir).isDirectory()) return false;
		const wantActs = acts.map(squashText);
		const wantAct = squashText(line.proof.act);
		for (const name of fs.readdirSync(dir).filter((n) => ownerYes.GRANT_FILE.test(n)).sort()) {
			const file = path.join(dir, name);
			try {
				const st = fs.lstatSync(file);
				if (!st.isFile() || st.isSymbolicLink() || st.size > 64 * 1024) continue;
				const g = JSON.parse(fs.readFileSync(file, 'utf8'));
				if (!g || g.id !== name.slice(0, -5) || g.hash !== kitGrantHash(g) || typeof g.act !== 'string' || g.act.trim() === '' || typeof g.card !== 'string' || g.card.trim() === '' || typeof g.tool !== 'string' || g.tool.trim() === '') continue;
				if (ownerYes.isGrantRevoked && ownerYes.isGrantRevoked(dir, g)) continue;
				if (g.session !== sid && g.conversationId !== sid) continue;
				if (g.id !== grant && g.card !== grant) continue;
				const gAct = squashText(g.act);
				if (gAct !== wantAct || !wantActs.includes(gAct)) continue;
				if (typeof g.at !== 'string' || !ISO_TS.test(g.at)) continue;
				const at = Date.parse(g.at);
				let effectiveTtl = freshMs;
				if (isBoundGrant(g)) {
					if (g.headSha !== undefined) continue;
					const actFile = parseCifixGateActFile(g.act);
					if (!actFile) continue;
					if (typeof g.bindFile !== 'string' || !isCanonicalCloseoutRelPath(g.bindFile) || g.bindFile !== actFile) continue;
					if (!binding || !binding.branch || !SHA40_RE.test(String(binding.baseSha || '')) || !SHA64_RE.test(String(binding.hunkSha || '')) || !isCanonicalCloseoutRelPath(binding.bindFile)) continue;
					if (g.bindFile !== binding.bindFile) continue;
					const same = (a, b) => String(a || '').toLowerCase() === String(b || '').toLowerCase();
					if (g.branch !== binding.branch || !same(g.baseSha, binding.baseSha) || !same(g.hunkSha, binding.hunkSha)) continue;
					if (line.proof.branch !== binding.branch || !same(line.proof.baseSha, binding.baseSha) || !same(line.proof.hunkSha, binding.hunkSha)) continue;
					if (line.proof.bindFile !== undefined && line.proof.bindFile !== binding.bindFile) continue;
					if (line.proof.file !== undefined && line.proof.file !== binding.bindFile) continue;
					effectiveTtl = SESSION_GRANT_TTL_MS;
				}
				if (Number.isFinite(at) && at === line.proof.at && now >= at - skewMs && now - at <= effectiveTtl) return true;
			} catch { /* skip unreadable grant file */ }
		}
	} catch { return false; }
	return false;
}

function resolvePasskeyHomeForCloseout(root) {
	const cfgDir = process.env.CLAUDE_CONFIG_DIR;
	if (cfgDir !== undefined && cfgDir !== '') {
		if (!path.isAbsolute(cfgDir) || isInsideRoot(cfgDir, root)) {
			return { ok: false, homeDir: '', reason: 'passkey_home_invalid' };
		}
		const st = fs.lstatSync(cfgDir, { throwIfNoEntry: false });
		if (st && (st.isSymbolicLink() || !st.isDirectory())) {
			return { ok: false, homeDir: '', reason: 'passkey_home_invalid' };
		}
		return { ok: true, homeDir: cfgDir, reason: '' };
	}
	const homeDir = path.join(os.homedir(), '.claude');
	if (isInsideRoot(homeDir, root)) {
		return { ok: false, homeDir: '', reason: 'passkey_home_invalid' };
	}
	return { ok: true, homeDir, reason: '' };
}

function resolveCloseoutBase(root) {
	const refs = [];
	const ghBase = typeof process.env.GITHUB_BASE_REF === 'string' ? process.env.GITHUB_BASE_REF.trim() : '';
	if (ghBase && /^[A-Za-z0-9._/-]+$/.test(ghBase)) {
		refs.push(`origin/${ghBase}`, ghBase);
	}
	refs.push('origin/main', 'main', 'origin/master', 'master');
	for (const ref of refs) {
		const r = safeSpawn.gitRead(root, ['merge-base', 'HEAD', ref], { encoding: 'utf8' });
		const sha = r.status === 0 ? r.stdout.trim() : '';
		if (/^[0-9a-f]{40}$/i.test(sha)) return sha;
	}
	const h = safeSpawn.gitRead(root, ['rev-parse', '--verify', '-q', 'HEAD'], { encoding: 'utf8' });
	return h.status === 0 && /^[0-9a-f]{40}$/i.test(h.stdout.trim()) ? h.stdout.trim() : '';
}

// Verify a proof line (passkey m7 or legacy pop-up) and return { ok, reason }.
// When enrolled or pinned, passkey-only (zero downgrade); ES256 verification is never skipped under GITHUB_ACTIONS=true.
// The pop-up the proof names is re-read from proof.session: first from Claude Code's ~/.claude/projects transcript, else
// off-CI from T3/Antigravity brain transcript or hash-verified kit-grants provenance, else consistency-only in GitHub Actions
// (K399 U22 ruling 4/6; v2.3.0 Step 6 F2).
// binding is the (branch, baseSha, hunkSha) of the gate hunk under judgment, or null for attempt 2: only a kit-grant/3 reads it.
function liveProofResult(root, line, acts, grant, binding = null, now = Date.now()) {
	let kitApprove;
	try { kitApprove = require('./kit-approve.cjs'); } catch { kitApprove = null; }
	const isCi = process.env.GITHUB_ACTIONS === 'true';
	const homeInfo = isCi ? { ok: true, homeDir: '', reason: '' } : resolvePasskeyHomeForCloseout(root);
	if (!homeInfo.ok) {
		return { ok: false, reason: homeInfo.reason };
	}
	const reqState = kitApprove ? kitApprove.isPasskeyRequired(root, { homeDir: homeInfo.homeDir }) : { required: false, ok: true, pins: [] };
	if (!reqState.ok) {
		return { ok: false, reason: reqState.reason };
	}
	const isM7 = isPasskeyGrant(grant) || (line.proof && line.proof.kind === 'm7');
	if (reqState.required && !isM7) {
		return { ok: false, reason: 'passkey_required_no_downgrade' };
	}
	if (isM7) {
		if (!kitApprove) return { ok: false, reason: 'passkey_verifier_unavailable' };
		const receipt = line.proof && line.proof.receipt;
		if (!receipt || typeof receipt !== 'object') return { ok: false, reason: 'passkey_missing_receipt' };
		if (`m7:${receipt.challenge}` !== grant) return { ok: false, reason: 'passkey_signature_invalid' };
		const closeoutBase = resolveCloseoutBase(root);
		const pins = reqState.pins && reqState.pins.length > 0 ? reqState.pins : [];
		if (isCi && pins.length === 0) {
			return { ok: false, reason: 'passkey_pin_required_in_ci' };
		}
		const v = kitApprove.verifyOwnerActReceipt({
			receipt,
			acts,
			expectedBaseSha: closeoutBase,
			pins,
			checkExpiry: false,
		});
		if (!v.ok) return { ok: false, reason: v.reason };
		if (!inHistory(root, receipt.payload.headSha)) {
			return { ok: false, reason: 'passkey_head_not_in_history' };
		}
		if (!isCi && !reqState.required) {
			// Local unpinned + unenrolled (or rolled back) must not accept an untrusted m7 receipt.
			return { ok: false, reason: reqState.rolledBack ? 'passkey_rolled_back' : 'passkey_not_enrolled' };
		}
		return { ok: true, reason: '' };
	}
	const sid = line.proof.session;
	if (popUpReadable(root, sid)) {
		const ans = popUpAnswer(acts, root, sid);
		if (!ans || !ans.yes || ans.id !== grant || ans.at !== line.proof.at || ans.act !== line.proof.act) return { ok: false, reason: 'popup_mismatch' };
		return !revokedNow(root, line.proof, acts) ? { ok: true, reason: '' } : { ok: false, reason: 'popup_revoked' };
	}
	const brainFile = brainTranscriptFor(sid, root);
	let brainUnverified = false;
	if (brainFile) {
		const ans = brainPopUpAnswer(brainFile, acts, now);
		if (ans) {
			if (ans.revokingAnswer) return { ok: false, reason: 'popup_revoked' };
			if (ans.unverifiedYes) brainUnverified = true;
			if (!ans.expired && ans.yes && ans.id === grant && ans.at === line.proof.at && ans.act === line.proof.act) {
				return !revokedNow(root, line.proof, acts, grant) ? { ok: true, reason: '' } : { ok: false, reason: 'popup_revoked' };
			}
		}
	}
	if (kitGrantProof(sid, line, acts, grant, root, now, binding)) {
		return !revokedNow(root, line.proof, acts, grant) ? { ok: true, reason: '' } : { ok: false, reason: 'popup_revoked' };
	}
	if (!isCi && revokedNow(root, line.proof, acts, grant)) return { ok: false, reason: 'popup_revoked' };
	return isCi ? { ok: true, reason: '' } : { ok: false, reason: brainUnverified ? 'brain_yes_unverified_ng93' : 'popup_unreadable' };
}

const liveProof = (root, line, acts, grant, binding = null) => liveProofResult(root, line, acts, grant, binding).ok;
// A newer answer in the current session's record that is not a Yes, to any spelling the grant accepts, revokes the proof
// (K399 U22, 06:52Z ruling 7; K445). No current session, or one whose record cannot be read, revokes nothing.
const revokedNow = (root, proof, acts, grant = '') => {
	const gKey = grant || (proof && proof.id);
	if (hasPersistentRevocation(root, gKey)) return true;
	const cur = process.env.CLAUDE_CODE_SESSION_ID;
	if (cur && popUpReadable(root, cur)) {
		const later = popUpAnswer(acts, root, cur);
		if (later && !later.yes && later.at > proof.at) {
			persistGrantRevocation(root, gKey, later.at);
			return true;
		}
	}
	const agyCur = process.env.ANTIGRAVITY_CONVERSATION_ID;
	if (agyCur) {
		const brainFile = brainTranscriptFor(agyCur, root);
		if (brainFile) {
			const later = brainPopUpAnswer(brainFile, acts);
			if (later && later.revokingAnswer && later.at > proof.at) {
				persistGrantRevocation(root, gKey, later.at);
				return true;
			}
		}
	}
	return false;
};
// A sha that names a commit of this branch's history: a full sha that is an ancestor of HEAD (git merge-base through the safe call).
const inHistory = (root, sha) => /^[0-9a-f]{40}$/i.test(String(sha)) && safeSpawn.gitRead(root, ['merge-base', '--is-ancestor', String(sha), 'HEAD'], { encoding: 'utf8' }).status === 0;
// The cifix record of the build: { rel, lines }, or null when the build has none. A line that is not JSON is unreadable.
function cifixOf(root, version) {
	const rel = `docs/builds/${version}.cifix.jsonl`;
	if (!fs.existsSync(path.join(root, rel))) return null;
	const lines = fs.readFileSync(path.join(root, rel), 'utf8').split('\n').filter((l) => l.trim() !== '').map((l, i) => {
		try {
			return JSON.parse(l);
		} catch {
			throw new Unreadable(`${rel} line ${i + 1} is not readable JSON`);
		}
	});
	return { rel, lines };
}

// Each diagnosis line is well formed, and an attempt-2 line holds the owner's proof.
function cifixLineProblems(root, { rel, lines }) {
	const problems = [];
	lines.forEach((l, i) => {
		if (!l || typeof l !== 'object') throw new Unreadable(`${rel} line ${i + 1} is not an object`);
		if (!CAUSES.includes(l.cause)) problems.push(`cifix: ${rel} line ${i + 1} has cause ${JSON.stringify(l.cause)}: code, pin or env`);
		const n = typeof l.fix === 'string' ? l.fix.trim().split(/\s+/).filter(Boolean).length : 0;
		if (n < 6) problems.push(`cifix: ${rel} line ${i + 1} has a fix of ${n} words: 6 or more`);
		if (l.attempt === 2) {
			// Every run (CI too, no session id): the grant is the id ci-fix.mjs wrote in the line's proof, the proof's act is an
			// accepted act for the item, and no other line uses the grant (F6, U22 ruling 1).
			const grant = typeof l.grant === 'string' ? l.grant.trim() : '';
			const acts = attempt2Acts(String(l.key));
			if (grant === '') problems.push(`cifix: ${rel} line ${i + 1} is attempt 2 with no grant: the grant is the id of the owner's accepted pop-up quoting the item`);
			else if (!proofOk(l, acts, grant)) problems.push(`cifix: ${rel} line ${i + 1} is attempt 2 whose proof does not match: it needs the grant ${grant} as its id and an act quoting ${l.key}`);
			else if (lines.some((o, k) => k !== i && o && o.grant === grant)) problems.push(`cifix: ${rel} line ${i + 1} reuses grant ${grant}: a pop-up yes is spent once`);
			else {
				const lp = liveProofResult(root, l, acts, grant);
				if (!lp.ok) problems.push(`cifix: ${rel} line ${i + 1} is attempt 2 whose proof does not match the owner's accepted Yes at proof.session, grant ${grant}, ${l.key} [${lp.reason}]`);
			}
		} else if (l.attempt !== 1) problems.push(`cifix: ${rel} line ${i + 1} has attempt ${JSON.stringify(l.attempt)}: 1, or 2 with a grant`);
	});
	return problems;
}

// The lines of the cifix record a commit holds; none when it holds no record.
function recordAt(root, commit, rel) {
	const copy = safeSpawn.gitRead(root, ['show', `${commit}:${rel}`], { encoding: 'utf8' });
	return copy.status === 0 ? copy.stdout.split('\n').filter((x) => x.trim() !== '') : null;
}

// The commits of a range in the order they are judged, each { sha, parents, subject, side }. The first-parent line is
// walked oldest first, and ahead of each merge on it come the commits that merge brought in (K408, Intake #17): a side
// commit pairs with the line current at its merge, not with one its author date happens to follow. side is null on the
// first-parent line, else the merge that brought the commit in.
function judged(root, range) {
	const rows = git(root, ['log', '--reverse', '--topo-order', '--format=%H%x09%P%x09%s', ...range]).split('\n').filter(Boolean).map((row) => {
		const [sha, parents, ...words] = row.split('\t');
		return { sha, parents: parents.split(' ').filter(Boolean), subject: words.join('\t'), side: null };
	});
	const shas = (args) => new Set(git(root, ['rev-list', ...args]).split('\n').filter(Boolean));
	const spine = shas(['--first-parent', ...range]);
	const done = new Set();
	const out = [];
	for (const row of rows.filter((r) => spine.has(r.sha))) {
		for (const other of row.parents.slice(1)) {
			const brought = shas([`${row.parents[0]}..${other}`]);
			for (const r of rows) {
				if (!brought.has(r.sha) || spine.has(r.sha) || done.has(r.sha)) continue;
				done.add(r.sha);
				out.push({ ...r, side: row.sha });
			}
		}
		done.add(row.sha);
		out.push(row);
	}
	// A commit no merge on the line accounts for is still judged.
	return [...out, ...rows.filter((r) => !done.has(r.sha))];
}

// Each fix: or retest: commit after from, up to end, stays inside the files a line names, and a pin file changes only in a
// retest: commit. The verified commits are read for their lines and paired with none. Commits main holds are main's.
function pairProblems(root, { rel }, from, end, verified, main) {
	const problems = [];
	if (from === null) return problems;
	// A fix: or retest: commit pairs with the newest cifix line committed before it (RESULT 2.5): its files must be that
	// line's files, and a pin line's file changes only in a retest: commit. Each commit's own copy of the record gives its lines.
	// The newest run's lines: those added by the newest commit that added any (F8). Only fix(ci): and retest(ci): commits
	// pair with them (F9).
	// Ruling 2: a gate: line (an owner's yes) never starts or replaces the diagnosis group. It is kept apart: its files are
	// allowed in the CI fix commits that follow it, but it is no diagnosis.
	const isGate = (line) => String(line?.key).startsWith('gate:');
	const cloneState = (s) => ({ group: s.group, gates: [...s.gates], seen: s.seen });
	const line1 = { group: null, gates: [], seen: 0 };
	const stateBySha = new Map([[from, cloneState(line1)]]);
	// The state of the side commits of one merge: seeded from its parent's lineage and never writes back to line1.
	let branch = null;
	const range = [`${from}..${end}`, ...(main === null ? [] : [`^${main}`])];
	for (const { sha, parents, subject, side } of judged(root, range)) {
		if (side !== null) {
			const parentState = parents[0] && stateBySha.get(parents[0]);
			const baseState = parentState && parentState.group !== null ? parentState : line1;
			branch = cloneState(baseState);
		}
		const state = side === null ? line1 : branch;
		const parsed = recordAt(root, sha, rel);
		if (parsed !== null) {
			// On a merge or side commit, added lines are those absent from every parent; on a non-merge first-parent commit, those past seen.
			const parentLines = new Set(parents.flatMap((p) => recordAt(root, p, rel) || []));
			const held = side !== null || parents.length > 1 ? parentLines : null;
			const added = [];
			for (let k = held === null ? state.seen : 0; k < parsed.length; k++) {
				if (held !== null && held.has(parsed[k])) continue;
				try {
					added.push({ line: JSON.parse(parsed[k]), no: k + 1 });
				} catch {
					/* a bad line is reported by the record check above */
				}
			}
			const diag = added.filter(({ line }) => !isGate(line));
			if (diag.length) {
				state.group = diag;
				state.gates = [];
			}
			if (state.group !== null) state.gates.push(...added.filter(({ line }) => isGate(line)));
			state.seen = parsed.length;
		}
		stateBySha.set(sha, cloneState(state));
		const { group, gates } = state;
		if (group === null || verified.has(sha)) continue;
		const named = new Map();
		for (const { line, no } of [...group, ...gates]) for (const f of Array.isArray(line.files) ? line.files : []) named.set(f, no);
		// A merge of two parents is charged for what it adds itself: where it differs from merging them again. Git cannot
		// redo a merge of more parents, so that one keeps the combined view.
		const redo = parents.length === 2 ? ['--remerge-diff'] : [];
		const files = git(root, ['show', ...redo, '--name-only', '--format=', sha]).split('\n').filter((f) => f && f !== rel);
		// A CI fix commit is fix(ci): or retest(ci): (also with !, and the fixup!, squash! and amend! forms): any other commit
		// that touches a file the newest run's diagnoses name is no CI fix, so it pairs with no line and is a fault.
		if (!/^((fixup|squash|amend)! )?(fix|retest)\(ci\)!?:/.test(subject)) {
			// An owner-yes line (key gate:...) is no diagnosis: it names the gate file the owner allowed, not a red item's file.
			const diagnosed = new Map();
			for (const { line, no } of group) if (!String(line.key).startsWith('gate:')) for (const f of Array.isArray(line.files) ? line.files : []) diagnosed.set(f, no);
			for (const f of files) if (diagnosed.has(f)) problems.push(`cifix: commit ${sha.slice(0, 12)} changes ${f}, which the newest run's cifix line ${diagnosed.get(f)} names, as "${subject}": a CI fix is a fix(ci): or retest(ci): commit`);
			continue;
		}
		for (const f of files) {
			if (!named.has(f)) problems.push(`cifix: commit ${sha.slice(0, 12)} changes ${f}, outside the files of the newest run's cifix lines (${group.map((g) => g.no).join(', ')})`);
			const pinned = group.some(({ line }) => line.cause === 'pin' && (Array.isArray(line.files) ? line.files : []).includes(f));
			if (pinned && !/^((fixup|squash|amend)! )?retest\(ci\)!?:/.test(subject)) problems.push(`cifix: commit ${sha.slice(0, 12)} changes pin file ${f} as "${subject}": a pin fix must be a retest(ci): commit`);
		}
	}
	return problems;
}

// A gate-file number that rises on a cap line or falls on a floor line, against the base, needs an owner-yes record:
// a cifix line {key: "gate:<file>:<line text>", grant}. A line that is neither cap nor floor may change.
// bindBase is the commit a kit-grant/3 is canonically bound to when base is not it (PR_BASE runs, K198 Recall): it stands in for base
// in the binding only when it and base hold the same gate lines of the changed line's key.
export function gateProblems(root, base, end, lines, main = null, bindBase = null, nowMs = Date.now()) {
	const problems = [];
	if (base === null) return problems;
	// A file only main changed since the fork, held here as main has it, differs from the base by main's change alone. A
	// file the base changed too stays charged, so a change the sweep read cannot be put back to main's value unseen.
	const share = mainsShare(root, base, end, main);
	const mains = (f) => share !== null && blobOf(root, base, f) === blobOf(root, share.fork, f) && blobOf(root, end, f) === blobOf(root, share.mb, f);
	const files = git(root, ['-c', 'core.quotePath=false', 'diff', '--name-only', base, end]).split('\n').filter((f) => f && !mains(f));
	const showOf = (rev, f) => {
		const r = safeSpawn.gitRead(root, ['show', `${rev}:${f}`], { encoding: 'utf8' });
		return r.status === 0 ? r.stdout : null;
	};
	for (const f of files) {
		if (!/^tests\/.+\.test\.mjs$/.test(f) && !GATE_FILE.test(f)) continue;
		const was = showOf(base, f);
		const now = showOf(end, f);
		if (was === null || now === null) continue;
		// The lines of the file as gate lines (the shared reader: comments left out, every number kept), matched by (scope, key).
		const wasRes = gateEntriesWith(f, was, false);
		const oldG = wasRes.entries;
		// Ruling 1, with the proof (K399 U22 ruling 1, 05:25Z): a gate grant is the id ci-fix.mjs wrote in the line's proof, the
		// proof's act quotes this gate line (the full act, or the line alone), and no other line uses that id. Where this
		// session's record can be read, the pop-up is re-read live too.
		const claimedRowByIdx = new Map();
		const ownedStatus = (text, entry = null, consume = false) => {
			let lastReason = '';
			const entryScope = entry && typeof entry === 'object' ? String(entry.scopedKey || entry.key || '') : '';
			for (let k = 0; k < lines.length; k++) {
				if (claimedRowByIdx.has(k)) continue;
				const l = lines[k];
				if (!l || l.key !== `gate:${f}:${text}` || typeof l.grant !== 'string' || l.grant.trim() === '') continue;
				if (entryScope && l.scopedKey && String(l.scopedKey) !== entryScope) continue;
				if (entryScope && l.proof && l.proof.scopedKey && String(l.proof.scopedKey) !== entryScope) continue;
				const grant = l.grant.trim();
				const full = `ci-fix gate-yes ${f}:${text}`;
				const acts = [full, text];
				if (!proofOk(l, acts, grant)) { lastReason = isPasskeyGrant(grant) ? 'passkey_missing_receipt' : 'proof_invalid'; continue; }
				if (lines.some((o, j) => j !== k && o && typeof o.grant === 'string' && o.grant.trim() === grant)) { lastReason = 'grant_reused'; continue; }
				// A bare-line act (the line alone, no file) binds to a file only through proof.file, which must be this line's file.
				if (l.proof.act !== full && (l.proof.file !== f || !inHistory(root, l.proof.sha))) { lastReason = 'bare_line_unbound'; continue; }
				// The (branch, baseSha, hunkSha) binding only a legacy kit-grant/3 reads; a passkey m7 receipt carries its own.
				let binding = null;
				if (!isPasskeyGrant(grant) && l.proof.kind !== 'm7') {
					const bindSha = bindBase ? commitOf(root, bindBase) : null;
					const effBase = bindSha && bindSha !== commitOf(root, base) && sameGateKeyLines(root, base, bindBase, f, text) ? bindBase : base;
					binding = { branch: currentBranch(root), baseSha: commitOf(root, effBase), hunkSha: computeGateHunkSha(root, effBase, end, f, text), bindFile: f };
				}
				const lp = liveProofResult(root, l, acts, grant, binding, nowMs);
				if (lp.ok) {
					if (consume) claimedRowByIdx.set(k, entryScope || text);
					return { ok: true, reason: '' };
				}
				lastReason = lp.reason;
			}
			return { ok: false, reason: lastReason };
		};
		const claimOwned = (entry) => ownedStatus(entry.text, entry, true).ok;
		const reasonTag = (text) => {
			const r = ownedStatus(text).reason;
			return r ? ` [${r}]` : '';
		};
		const GRANT_NEED = (text) => `(a cifix line {key: "gate:${f}:${text}", grant: the id of the owner's accepted pop-up quoting ci-fix gate-yes ${f}:${text}, with its proof, used by no other line})${reasonTag(text)}`;
		// First pair each new gate line with its base line by (scope, key). A gate file holds every unpaired line, removed or new, as the
		// hook's gateChange does (K399 U22 ruling 27.05Z), whether or not the other side changed.
		const strict = GATE_FILE.test(f);
		// Paired as multisets per (scope, key) (K399 S3F1 + #223-C2): exact matches cancel first; a decoy line with the old number cannot take the pairing from a raised one.
		const nowRes = gateEntriesWith(f, now, true);
		const newG = nowRes.entries;
		const rawPaired232 = pairGateLines(oldG, newG);
		const { pairs, lost, added } = (!strict && /^tests\/.+\.test\.mjs$/.test(f))
			? pairRenamedTestLines(rawPaired232.pairs, rawPaired232.lost, rawPaired232.added, startsOf(was), startsOf(now))
			: rawPaired232;
		if (strict) {
			for (const o of lost) {
				if (!claimOwned(o)) problems.push(`gate: ${f} "${o.text}" removes a ${o.kind} line with no owner-yes record ${GRANT_NEED(o.text)}`);
			}
		} else {
			const lostT = lost.filter((o) => /timeout:\s*\d/.test(o.text));
			const newT = added.some((g) => /timeout:\s*\d/.test(g.text));
			const countOk = lostT.length <= startsOf(was).length - startsOf(now).length && !newNamesIn(was, now);
			const unownedAll = lostT.filter((o) => !(countOk && timeoutLossOk(was, now, o.text)) && !claimOwned(o));
			if (lostT.length && !newT) {
				for (const u of unownedAll) problems.push(`gate: ${f} "${u.text}" removes a timeout line whose test is kept, with no owner-yes record ${GRANT_NEED(u.text)}`);
			}
		}
		const baseKeys = new Set(oldG.map((o) => o.baseKey ?? o.key));
		for (const g of added) {
			if (strict && newWorkflowTimeoutOk(f, g, wasRes.workflow, nowRes.workflow, lost)) continue;
			if (!strict && !baseKeys.has(g.baseKey ?? g.key) && lost.length === 0 && g.kind !== 'mixed' && !(g.kind === 'cap' && g.nums.some((n) => n <= 0))) continue;
			if (!strict && tighterTestCap(g, oldG, lost)) continue;
			if (!claimOwned(g)) problems.push(`gate: ${f} "${g.text}" ${g.kind === 'mixed' ? 'mixes a cap and a floor' : 'is a gate line with no base line'} and is changed with no owner-yes record ${GRANT_NEED(g.text)}`);
		}
		for (const [o, g] of pairs) {
			if ((g.untrustedTimeout && !o.untrustedTimeout) || (g.untrustedTimeout && o.untrustedTimeout && g.text !== o.text)) {
				if (!claimOwned(g)) problems.push(`gate: ${f} "${g.text}" changes a cap to an untrusted expression with no owner-yes record ${GRANT_NEED(g.text)}`);
				continue;
			}
			const at = loosened(g.kind, o.nums, g.nums);
			if (at < 0) continue;
			const verb = g.kind === 'cap' ? 'raises a cap' : g.kind === 'floor' ? 'lowers a floor' : 'changes a mixed cap and floor';
			if (!claimOwned(g)) problems.push(`gate: ${f} "${g.text}" ${verb} from ${o.nums[at]} to ${g.nums[at]} with no owner-yes record ${GRANT_NEED(g.text)}`);
		}
	}
	return problems;
}

/**
 * Advisory closeout gate dry-run against `base..end` with no owner-yes grants or TTL reads.
 *
 * Args:
 *     opts: { root, base, end = 'HEAD', main = null }
 *
 * Returns:
 *     { ok: boolean, problems: string[] }
 */
export function gateDryRun({ root, base, end = 'HEAD', main = null } = {}) {
	const problems = gateProblems(root, base ?? null, end, [], main);
	return { ok: problems.length === 0, problems };
}

// Appends one line to the kit's fail log for this failing run; a repo that cannot say where its git folder is logs nothing.
function logFail(root, cause) {
	let common;
	try {
		common = git(root, ['rev-parse', '--git-common-dir']).trim();
	} catch {
		return;
	}
	fs.appendFileSync(path.resolve(root, common, 'kit-guard-open.log'), `${JSON.stringify({ at: new Date().toISOString(), hook: 'closeout', cause })}\n`);
}

// K392: in a repo that keeps an asks ledger, each correction or ruling row names its root cause and what now guards it.
function askProblems(root) {
	const rel = 'docs/ledger/asks.jsonl';
	if (!fs.existsSync(path.join(root, rel))) return [];
	const r = readLedger(path.join(root, rel), 'asks');
	return r.ok ? [] : r.errors.map((error) => `${rel} ${error}`);
}

/** A closeout problem as one springboard line (springboard-core.mjs): { holdKind?, lane?, surface?, where, fix, next }. */
export function formatCloseoutProblem(problem, opts = {}) {
	// Loaded only when asked, so the check itself does not depend on it.
	const { formatSpringboard } = createRequire(import.meta.url)('./springboard-core.mjs');
	return formatSpringboard({ ...opts, what: problem });
}

/**
 * Check the build closeout at `root` in-process without printing or logging.
 *
 * Args:
 *     root: path to the git repository root
 *
 * Returns:
 *     { problems } matching CLI stderr lines without the "closeout: " prefix
 */
export function checkResult(root) {
	// K413 (U21 S7): a project with no VERSION has no build record, so nothing is owed.
	if (!fs.existsSync(path.join(root, 'VERSION'))) return { problems: [] };
	let problems;
	try {
		problems = problemsIn(root);
	} catch (e) {
		if (!(e instanceof Unreadable)) throw e;
		problems = [e.message];
	}
	return { problems: [...problems, ...askProblems(root)] };
}

function check(root) {
	// K413 (U21 S7): a project with no VERSION has no build record, so nothing is owed: no log line, exit 0.
	if (!fs.existsSync(path.join(root, 'VERSION'))) {
		process.stdout.write('no build record: nothing to close out\n');
		return 0;
	}
	const { problems } = checkResult(root);
	if (problems.length === 0) return 0;
	for (const p of problems) process.stderr.write(`closeout: ${p}\n`);
	logFail(root, problems.join('; '));
	return 1;
}

// A deferred item for the next patch: one JSON line, no approval.
function defer(root, text) {
	// K413 (U21 S7): with no VERSION the line goes to next.jsonl, never a stack trace.
	const hasVersion = fs.existsSync(path.join(root, 'VERSION'));
	try {
		const file = path.join(root, 'docs', 'builds', hasVersion ? `${versionOf(root)}.next.jsonl` : 'next.jsonl');
		fs.mkdirSync(path.dirname(file), { recursive: true });
		fs.appendFileSync(file, `${JSON.stringify({ text, at: new Date().toISOString() })}\n`);
	} catch (e) {
		process.stderr.write(`closeout: the deferred line could not be written: ${e.code || e.message}\n`);
		return 1;
	}
	process.stdout.write('written, carry on\n');
	return 0;
}

// The three values a bound kit-grant/3 and its cifix row carry for one gate line change: the branch, the base commit and the hunk hash.
// Never prints a half-bound set: a detached HEAD, a base or end that is no commit, or a file missing at either side is refused.
function gateBinding(root, opts, file, lineText) {
	const base = opts.base;
	if (opts.end !== undefined) throw new Unreadable('--end is refused: gate-hunk and gate-row always bind HEAD at the branch tip');
	if (!base || !file || String(lineText ?? '').trim() === '') throw new Unreadable('needs <file> "<gate line>" and --base <rev>');
	if (!isCanonicalCloseoutRelPath(file)) throw new Unreadable(`${file} is no canonical path inside the repo`);
	const branch = currentBranch(root);
	if (!branch) throw new Unreadable('HEAD is detached: a bound grant names a branch');
	const headSha = commitOf(root, 'HEAD');
	const tipSha = commitOf(root, `refs/heads/${branch}`);
	if (!headSha || headSha !== tipSha) throw new Unreadable('HEAD does not match the branch tip');
	const baseSha = commitOf(root, base);
	if (!baseSha) throw new Unreadable(`--base ${base} names no commit`);
	const line = String(lineText).trim();
	const hunkSha = computeGateHunkSha(root, baseSha, 'HEAD', file, line);
	if (!hunkSha) throw new Unreadable(`${file} is missing at ${base} or HEAD`);
	return { branch, baseSha, hunkSha, bindFile: file, file, line };
}

// gate-hunk: prints the live binding as one JSON line, ready for verification and gate-row.
function gateHunk(root, opts, pos) {
	try {
		const { branch, baseSha, hunkSha, bindFile } = gateBinding(root, opts, pos[0], pos[1]);
		process.stdout.write(`${JSON.stringify({ branch, baseSha, hunkSha, bindFile })}\n`);
		return 0;
	} catch (e) {
		if (!(e instanceof Unreadable)) throw e;
		process.stderr.write(`closeout: gate-hunk: ${e.message}\n`);
		return 1;
	}
}

function readCloseoutSpentChallenges(root, existingLines) {
	const spent = new Set();
	for (const l of existingLines) {
		if (l && typeof l.grant === 'string' && l.grant.startsWith('m7:')) spent.add(l.grant.slice(3));
	}
	const r = safeSpawn.gitRead(root, ['rev-parse', '--git-common-dir'], { encoding: 'utf8' });
	if (r.status !== 0 || !r.stdout.trim()) throw new Unreadable('cannot resolve git common dir for passkey spent ledger');
	const commonDir = path.resolve(root, r.stdout.trim());
	const guardDir = path.join(commonDir, 'kit-guard');
	const guardSt = fs.lstatSync(guardDir, { throwIfNoEntry: false });
	if (guardSt && (guardSt.isSymbolicLink() || !guardSt.isDirectory())) throw new Unreadable('kit-guard in git common dir is a link or not a directory');
	const file = path.join(guardDir, 'kit-approve-spent.jsonl');
	const st = fs.lstatSync(file, { throwIfNoEntry: false });
	if (!st) return { spent, commonDir, guardDir, file };
	if (st.isSymbolicLink() || !st.isFile()) throw new Unreadable('kit-approve-spent.jsonl is a link or not a plain file');
	for (const raw of fs.readFileSync(file, 'utf8').split(/\r?\n/)) {
		if (!raw.trim()) continue;
		let row;
		try { row = JSON.parse(raw); } catch { throw new Unreadable('kit-approve-spent.jsonl contains invalid JSON'); }
		if (!row || typeof row.challenge !== 'string' || !row.challenge) throw new Unreadable('kit-approve-spent.jsonl row missing challenge');
		spent.add(row.challenge);
	}
	return { spent, commonDir, guardDir, file };
}

function appendCloseoutSpentChallenge(info, receipt) {
	if (!fs.existsSync(info.guardDir)) fs.mkdirSync(info.guardDir, { recursive: true, mode: 0o700 });
	const pst = fs.lstatSync(info.guardDir);
	if (pst.isSymbolicLink() || !pst.isDirectory()) throw new Unreadable('kit-guard in git common dir is a link or not a directory');
	const fst = fs.lstatSync(info.file, { throwIfNoEntry: false });
	if (fst && (fst.isSymbolicLink() || !fst.isFile())) throw new Unreadable('kit-approve-spent.jsonl is a link or not a plain file');
	const row = {
		challenge: receipt.challenge,
		act: receipt.payload.act,
		repoCommonDirSha256: receipt.payload.repoCommonDirSha256,
		baseSha: receipt.payload.baseSha,
		headSha: receipt.payload.headSha,
		spentAt: Date.now(),
	};
	fs.appendFileSync(info.file, `${JSON.stringify(row)}\n`, 'utf8');
}

function autoDiscoverGateRowProof(root, b, act, opts, existingLines, now = Date.now()) {
	const usedGrants = new Set(existingLines.map((l) => (l && typeof l.grant === 'string' ? l.grant.trim() : '')).filter(Boolean));
	let kitApprove = null;
	try { kitApprove = require('./kit-approve.cjs'); } catch { kitApprove = null; }
	const homeInfo = resolvePasskeyHomeForCloseout(root);
	if (!homeInfo.ok) throw new Unreadable(homeInfo.reason);
	const reqState = kitApprove ? kitApprove.isPasskeyRequired(root, { homeDir: homeInfo.homeDir }) : { required: false, ok: true, pins: [] };
	if (!reqState.ok) throw new Unreadable(reqState.reason);
	const explicitGrant = typeof opts.grant === 'string' ? opts.grant.trim() : '';
	if (kitApprove && reqState.required && (!explicitGrant || isPasskeyGrant(explicitGrant))) {
		const spentInfo = readCloseoutSpentChallenges(root, existingLines);
		const hit = kitApprove.ownerActApprovalForHome(homeInfo.homeDir, [act], root, {
			pins: reqState.pins,
			spentChallenges: spentInfo.spent,
		});
		if (hit && (!explicitGrant || `m7:${hit.challenge}` === explicitGrant) && !usedGrants.has(`m7:${hit.challenge}`)) {
			appendCloseoutSpentChallenge(spentInfo, hit.receipt);
			const gid = `m7:${hit.challenge}`;
			return { grant: gid, proof: { kind: 'm7', id: gid, act: hit.act, at: hit.approvedAt, receipt: hit.receipt } };
		}
	}
	if (reqState.required) {
		throw new Unreadable(`passkey_required_no_downgrade: tap ES256 passkey for ${act} first`);
	}
	const bindExtra = b.bindFile ? { bindFile: b.bindFile, file: b.file } : {};
	const parsedAt = /^\d+$/.test(String(opts.at || '')) ? Number(opts.at) : (ISO_TS.test(String(opts.at || '')) ? Date.parse(opts.at) : NaN);
	if (opts.session && explicitGrant && Number.isFinite(parsedAt)) {
		return {
			grant: explicitGrant,
			proof: { session: opts.session, id: explicitGrant, act, at: parsedAt, branch: b.branch, baseSha: b.baseSha, hunkSha: b.hunkSha, ...bindExtra },
		};
	}
	if (opts.session || explicitGrant || opts.at !== undefined) {
		throw new Unreadable('gate-row needs all of --session <id> --grant <card id> --at <iso or epoch ms>, or omit all three for auto-discovery');
	}
	let ownerYes = null;
	try { ownerYes = require('./owner-yes.cjs'); } catch { ownerYes = null; }
	if (ownerYes) {
		const claudeHome = ownerYes.home();
		const freshMs = Number.isFinite(ownerYes.FRESH_MS) ? ownerYes.FRESH_MS : 60 * 60 * 1000;
		const skewMs = Number.isFinite(ownerYes.SKEW_MS) ? ownerYes.SKEW_MS : 30 * 1000;
		const wantSid = String(process.env.ANTIGRAVITY_CONVERSATION_ID || process.env.CLAUDE_CODE_SESSION_ID || '').trim();
		if (claudeHome && path.isAbsolute(claudeHome) && !isInsideRoot(claudeHome, root)) {
			const dir = path.join(claudeHome, 'kit-grants');
			if (fs.existsSync(dir) && !ownerYes.throughLink(dir) && fs.lstatSync(dir).isDirectory()) {
				let bestG = null;
				for (const name of fs.readdirSync(dir).filter((n) => ownerYes.GRANT_FILE.test(n)).sort()) {
					try {
						const fp = path.join(dir, name);
						const st = fs.lstatSync(fp);
						if (!st.isFile() || st.isSymbolicLink() || st.size > 64 * 1024) continue;
						const g = JSON.parse(fs.readFileSync(fp, 'utf8'));
						if (!g || g.id !== name.slice(0, -5) || g.hash !== kitGrantHash(g) || typeof g.act !== 'string' || typeof g.card !== 'string') continue;
						if (ownerYes.isGrantRevoked && ownerYes.isGrantRevoked(dir, g)) continue;
						if (squashText(g.act) !== act) continue;
						if (usedGrants.has(g.card) || usedGrants.has(g.id)) continue;
						const gSid = String(g.conversationId || g.session || '');
						if (!ownerYes.CONVERSATION_ID.test(gSid)) continue;
						if (wantSid && g.session !== wantSid && g.conversationId !== wantSid) continue;
						if (typeof g.at !== 'string' || !ISO_TS.test(g.at)) continue;
						const atMs = Date.parse(g.at);
						let ttl = freshMs;
						if (isBoundGrant(g)) {
							if (g.headSha !== undefined) continue;
							const actFile = parseCifixGateActFile(g.act);
							if (!actFile || typeof g.bindFile !== 'string' || !isCanonicalCloseoutRelPath(g.bindFile) || g.bindFile !== actFile) continue;
							const same = (x, y) => String(x || '').toLowerCase() === String(y || '').toLowerCase();
							if (g.branch !== b.branch || !same(g.baseSha, b.baseSha) || !same(g.hunkSha, b.hunkSha)) continue;
							if (b.bindFile && g.bindFile !== b.bindFile) continue;
							if (isBoundCifixAct(g.act)) ttl = SESSION_GRANT_TTL_MS;
						}
						if (!Number.isFinite(atMs) || now < atMs - skewMs || now - atMs > ttl) continue;
						if (revokedNow(root, { session: gSid, id: g.card, act, at: atMs }, [act], g.card)) continue;
						if (!bestG || atMs >= bestG.atMs) bestG = { g, gSid, atMs };
					} catch { /* skip unreadable grant */ }
				}
				if (bestG) {
					return {
						grant: bestG.g.card,
						proof: { session: bestG.gSid, id: bestG.g.card, act, at: bestG.atMs, branch: b.branch, baseSha: b.baseSha, hunkSha: b.hunkSha, ...bindExtra },
					};
				}
			}
		}
		const candSids = [process.env.CLAUDE_CODE_SESSION_ID, process.env.ANTIGRAVITY_CONVERSATION_ID].map((s) => String(s || '').trim()).filter(Boolean);
		for (const sid of candSids) {
			if (popUpReadable(root, sid)) {
				const ans = popUpAnswer([act], root, sid);
				if (ans && ans.yes && !usedGrants.has(ans.id) && now >= ans.at - skewMs && now - ans.at <= freshMs && !revokedNow(root, { session: sid, id: ans.id, act, at: ans.at }, [act], ans.id)) {
					return {
						grant: ans.id,
						proof: { session: sid, id: ans.id, act, at: ans.at, branch: b.branch, baseSha: b.baseSha, hunkSha: b.hunkSha, ...bindExtra },
					};
				}
			}
			const bf = brainTranscriptFor(sid, root);
			if (bf) {
				const ans = brainPopUpAnswer(bf, [act], now);
				if (ans && ans.yes && !ans.expired && !usedGrants.has(ans.id) && !revokedNow(root, { session: sid, id: ans.id, act, at: ans.at }, [act], ans.id)) {
					return {
						grant: ans.id,
						proof: { session: sid, id: ans.id, act, at: ans.at, branch: b.branch, baseSha: b.baseSha, hunkSha: b.hunkSha, ...bindExtra },
					};
				}
			}
		}
	}
	throw new Unreadable(`no live ES256 owner-act receipt, bound kit-grant/3, or YES_RECORD pop-up found for ${act}`);
}

// gate-row: appends the owner-yes line of one gate change to the build's cifix record, with the live binding.
function gateRow(root, opts, pos) {
	try {
		const b = gateBinding(root, opts, pos[0], pos[1]);
		const act = squashText(opts.act || `ci-fix gate-yes ${b.file}:${b.line}`);
		if (parseCifixGateActFile(act) !== b.bindFile) throw new Unreadable('a bound row is for a ci-fix gate-yes act matching the bound file');
		const ver = versionOf(root);
		const existing = cifixOf(root, ver);
		const resolved = autoDiscoverGateRowProof(root, b, act, opts, existing ? existing.lines : []);
		const rec = {
			run: Number.isInteger(Number(opts.run)) ? Number(opts.run) : 0,
			key: `gate:${b.file}:${b.line}`,
			cause: 'env',
			fix: 'the owner accepted this gate line change',
			files: [b.file],
			attempt: 1,
			grant: resolved.grant,
			proof: resolved.proof,
		};
		const file = path.join(root, 'docs', 'builds', `${ver}.cifix.jsonl`);
		fs.mkdirSync(path.dirname(file), { recursive: true });
		fs.appendFileSync(file, `${JSON.stringify(rec)}\n`);
		process.stdout.write(`owner-yes written for ${rec.key}\n`);
		return 0;
	} catch (e) {
		if (!(e instanceof Unreadable)) throw e;
		process.stderr.write(`closeout: gate-row: ${e.message}\n`);
		return 1;
	}
}

const VALUE_OPTS = new Set(['--root', '--base', '--end', '--session', '--grant', '--act', '--at', '--run', '--events', '--build', '--ver', '--evref', '--since', '--build-key']);

const RECORD_ISO = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:?\d{2})$/;

// Appends one build's verified runs.jsonl row at closeout (idempotent per ver+evRef; lazy-loads build-totals so check stays lean and read-only).
async function recordRun(root, opts) {
	if (opts.since !== undefined && (!RECORD_ISO.test(opts.since) || !Number.isFinite(Date.parse(opts.since)))) {
		process.stderr.write('closeout: --since must be a valid ISO-8601 timestamp\n');
		return 2;
	}
	if (opts.base !== undefined && (opts.base.trim() === '' || opts.base.trim().startsWith('-'))) {
		process.stderr.write('closeout: --base must be a non-empty git ref that does not start with a dash\n');
		return 2;
	}
	if (opts['build-key'] !== undefined && opts['build-key'].trim() === '') {
		process.stderr.write('closeout: --build-key must be a non-empty string\n');
		return 2;
	}
	try {
		const { recordBuildRun } = await import('./build-totals.mjs');
		const res = recordBuildRun({ root, eventsFile: opts.events, build: opts.build, ver: opts.ver, evRef: opts.evref, baseRef: opts.base, since: opts.since, buildKey: opts['build-key'] });
		process.stdout.write(opts.json ? `${JSON.stringify(res)}\n` : `closeout: ${res.duplicate ? 'already recorded' : 'recorded'} ${res.row.build} ${res.row.evRef} (${res.bytes} B)\n`);
		return 0;
	} catch (e) {
		process.stderr.write(`closeout: ${e.message}\n`);
		return e && e.exitCode === 2 ? 2 : 1;
	}
}

async function main(argv) {
	const usage = () => {
		process.stderr.write('usage: node user/kit-tools/closeout.mjs check [--root <repo>] | defer "<text>" [--root <repo>] | gate-hunk <file> "<gate line>" --base <rev> [--end <rev>] [--root <repo>] | gate-row <file> "<gate line>" --base <rev> --session <id> --grant <card id> --at <iso|ms> [--act <act>] [--end <rev>] [--run <n>] [--root <repo>] | sync [--root <repo>] | record [--root <repo>] [--events <file>] [--build <b>] [--ver <v>] [--evref <id>] [--base <ref>] [--since <iso>] [--build-key <k>] [--json]\n');
		return 2;
	};
	const cmd = argv[0];
	const pos = [];
	const opts = {};
	let rootArg = null;
	for (let i = 1; i < argv.length; i++) {
		if (cmd === 'record' && argv[i] === '--json') {
			opts.json = true;
		} else if (VALUE_OPTS.has(argv[i])) {
			const v = argv[++i];
			if (v === undefined) return usage();
			if (argv[i - 1] === '--root') rootArg = v;
			else opts[argv[i - 1].slice(2)] = v;
		} else {
			pos.push(argv[i]);
		}
	}
	let root;
	if (rootArg !== null) root = path.resolve(rootArg);
	else if (process.env.KIT_RECORD_ROOT) root = path.resolve(process.env.KIT_RECORD_ROOT);
	else {
		const top = safeSpawn.gitRead(process.cwd(), ['rev-parse', '--show-toplevel'], { encoding: 'utf8' });
		if (top.status !== 0) {
			process.stderr.write('closeout: not in a git repo: name the repo with --root\n');
			return 2;
		}
		root = top.stdout.trim();
	}
	if (cmd === 'check' && pos.length === 0) return check(root);
	if (cmd === 'defer' && pos.length === 1 && pos[0].trim() !== '') return defer(root, pos[0]);
	if (cmd === 'gate-hunk' && pos.length === 2) return gateHunk(root, opts, pos);
	if (cmd === 'gate-row' && pos.length === 2) return gateRow(root, opts, pos);
	if (cmd === 'sync' && pos.length === 0) {
		try {
			const res = syncBuildLedgers(root);
			process.stdout.write(`closeout: synced ${res.build || 'none'} (findings +${res.findingsEmitted}, asks +${res.asksEmitted})\n`);
			return 0;
		} catch (e) {
			process.stderr.write(`closeout: sync failed: ${e.message}\n`);
			return 1;
		}
	}
	if (cmd === 'record' && pos.length === 0) return recordRun(root, opts);
	return usage();
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) process.exitCode = await main(process.argv.slice(2));
